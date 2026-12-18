import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMainLogger } from "../shared/main-logging.js";
import { shutdownGatewayServer, startGatewayServer } from "./http.js";
import { isKnownRouteTemplate, matchRouteTemplate } from "./route-template.js";

const DIRS: string[] = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENV = {
  FOOTBALL_ENVIRONMENT: "dev",
  FOOTBALL_MATCH_CURSOR_SECRET: "http-logging-test-secret",
  FOOTBALL_REPOSITORY_BACKEND: "memory",
  FOOTBALL_MOCK_TRUSTED_OPENID: "http-logging-test-user",
  FOOTBALL_BUILD: "build-api-1",
  FOOTBALL_LOG_LEVEL: "debug",
};

describe("gateway API access summary logging (MA-03)", () => {
  it("maps paths to finite route templates only", () => {
    expect(matchRouteTemplate("/health")).toBe("/health");
    expect(matchRouteTemplate("/v1/matches")).toBe("/v1/matches");
    expect(matchRouteTemplate("/v1/matches/abc/crowd")).toBe("/v1/matches/:id/crowd");
    expect(matchRouteTemplate("/v1/matches/abc")).toBe("/v1/matches/:id");
    expect(matchRouteTemplate("/v1/profiles/user-123")).toBe("/v1/profiles/:id");
    expect(matchRouteTemplate("/admin/index.html")).toBe("/admin/*");
    expect(matchRouteTemplate("/v1/matches/abc/raw?token=x")).toBe("unmatched");
    expect(matchRouteTemplate("/unknown/secret-code")).toBe("unmatched");
    expect(isKnownRouteTemplate(matchRouteTemplate("/v1/matches/abc/crowd"))).toBe(true);
    expect(isKnownRouteTemplate("unmatched")).toBe(true);
  });

  it("records one access summary with route template and no query, headers or raw identifiers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "football-api-log-"));
    DIRS.push(dir);
    const logger = await createMainLogger({
      role: "api",
      dir,
      env: ENV,
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const server = await startGatewayServer({ port: 0, env: ENV, logger });
    const port = (server.address() as AddressInfo).port;
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health?code=wechat-secret&token=abc`, {
        headers: { Authorization: "Bearer very-secret-token", Cookie: "session=secret" },
      });
      expect(health.status).toBe(200);
      await health.text();
      const detail = await fetch(`http://127.0.0.1:${port}/v1/matches/match-secret-id`, {
        headers: { Authorization: "Bearer very-secret-token" },
      });
      expect(detail.status).toBe(401);
      await detail.text();
      const unknown = await fetch(`http://127.0.0.1:${port}/unknown/secret-code?openid=o-secret`);
      expect(unknown.status).toBe(404);
      await unknown.text();
    } finally {
      await shutdownGatewayServer(server);
    }
    const raw = readdirSync(dir).filter((name) => name.endsWith(".log")).map((name) => readFileSync(join(dir, name), "utf8")).join("");
    const lines = raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.event)).toEqual(expect.arrayContaining([
      "api_started", "api_request_completed", "api_stopped",
    ]));
    const completed = lines.filter((line) => line.event === "api_request_completed");
    expect(completed).toHaveLength(3);
    expect(completed.map((line) => line.route)).toEqual(["/health", "/v1/matches/:id", "unmatched"]);
    for (const line of completed) {
      expect(line).toMatchObject({ service: "football-api", node: "A", build: "build-api-1", method: "GET" });
      expect(typeof line.request_id).toBe("string");
      expect(typeof line.duration_ms).toBe("number");
      expect(line.level).toBe(Number(line.status) >= 400 ? "warn" : "info");
    }
    expect(raw).not.toContain("wechat-secret");
    expect(raw).not.toContain("very-secret-token");
    expect(raw).not.toContain("match-secret-id");
    expect(raw).not.toContain("secret-code");
    expect(raw).not.toContain("o-secret");
    expect(raw).not.toContain("session=secret");
    expect(lines.find((line) => line.event === "gateway_request")).toBeUndefined();
  });

  it("MA-R07 bounds hung logger flush/close during shutdownGatewayServer and rejects instead of exiting 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "football-api-hung-log-"));
    DIRS.push(dir);
    const hungLogger = {
      role: "api" as const,
      dir,
      mode: "info" as const,
      log: () => undefined,
      flush: () => new Promise<void>(() => undefined),
      close: async () => ({ status: "unflushed" as const, ok: false, remainingQueued: 1, errorCode: "LOG_UNFLUSHED" }),
      getStats: () => ({} as never),
    };
    const server = await startGatewayServer({ port: 0, env: ENV, logger: hungLogger });
    const started = Date.now();
    await expect(shutdownGatewayServer(server)).rejects.toThrow(/log/i);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
