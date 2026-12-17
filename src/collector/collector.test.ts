import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadCollectorConfig } from "./config.js";
import { CollectorService } from "./service.js";
import { COLLECTOR_PROTOCOL_VERSION, type CollectorRequest } from "../shared/collector-contract.js";

const REQUEST_ID = "d646dbc6-c225-4600-b971-df621312be7b";
const ATTEMPT_ID = "e8df65ee-d966-4a56-a897-60926c975916";

function env(): Record<string, string | undefined> {
  return {
    NODE_ID: "B",
    COLLECTOR_AUTH_TOKEN: "secret-token",
    FOOTBALL_PROVIDER_SOURCES: "fd",
    FOOTBALL_SYNC_LEAGUES: "premier_league",
    FOOTBALL_SYNC_PROFILE: "test",
    FOOTBALL_PROVIDER_KEY_FD_1: "real-key-1",
  };
}

function fixture(date: string) {
  return {
    id: 1,
    utcDate: `${date}T12:00:00.000Z`,
    status: "SCHEDULED",
    competition: { code: "PL", name: "Premier League" },
    season: { startDate: "2026-08-01" },
    matchday: 1,
    homeTeam: { id: 10, name: "Home" },
    awayTeam: { id: 20, name: "Away" },
    score: { duration: "REGULAR", fullTime: { home: null, away: null } },
  };
}

function request(overrides: Partial<CollectorRequest> = {}): CollectorRequest {
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: REQUEST_ID,
    attempt_id: ATTEMPT_ID,
    node: "B",
    provider: "fd",
    key_ref: "fd#1",
    cursor: null,
    budget_ms: 5000,
    max_calls: 5,
    job: "fixtures",
    query: {
      league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" },
      mode: "range",
      from: "2026-12-15",
      to: "2026-12-15",
    },
    ...overrides,
  };
}

describe("CollectorService", () => {
  it("returns a validated 200 envelope, counts calls and filters search results", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), {
      status: 200,
      headers: { "content-type": "application/json", "x-ratelimit-limit": "10", "x-ratelimit-remaining": "9" },
    })) as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl, now: () => new Date("2026-12-15T10:00:00.000Z") });
    const result = await service.handle("/internal/v1/fixtures", request());
    expect(result.status).toBe(200);
    expect(result.response.ok).toBe(true);
    expect(result.response.complete).toBe(true);
    expect(result.response.calls).toBe(1);
    expect(result.response.rate_limit).toMatchObject({ limit: 10, remaining: 9 });
    expect(Array.isArray(result.response.data)).toBe(true);
  });

  it("returns 206 partial with opaque cursor when max_calls stops date splitting", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl });
    const first = await service.handle("/internal/v1/fixtures", request({
      max_calls: 1,
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(first.status).toBe(206);
    expect(first.response.complete).toBe(false);
    expect(first.response.execution).toBe("started");
    expect(first.response.next_cursor).toBeTruthy();
    const second = await service.handle("/internal/v1/fixtures", request({
      request_id: "d646dbc6-c225-4600-b971-df621312be7c",
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975917",
      cursor: first.response.next_cursor,
      max_calls: 1,
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(second.status).toBe(200);
    expect(second.response.complete).toBe(true);
    expect(second.response.next_cursor).toBeNull();
  });

  it("deduplicates same attempt_id and content, conflicts on different content", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), { status: 200 })) as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl });
    const first = await service.handle("/internal/v1/fixtures", request());
    const second = await service.handle("/internal/v1/fixtures", request());
    expect(second.response).toEqual(first.response);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const conflict = await service.handle("/internal/v1/fixtures", request({ max_calls: 4 }));
    expect(conflict.status).toBe(409);
    expect(conflict.response.error?.code).toBe("ATTEMPT_CONFLICT");
  });

  it("rejects invalid requests and key mismatches before any upstream call", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl });
    const invalid = await service.handle("/internal/v1/fixtures", { bad: true });
    expect(invalid.status).toBe(400);
    expect(invalid.response.error?.code).toBe("INVALID_REQUEST");
    const mismatch = await service.handle("/internal/v1/fixtures", request({ key_ref: "fd#2" }));
    expect(mismatch.status).toBe(503);
    expect(mismatch.response.error?.code).toBe("COLLECTOR_CONFIG_ERROR");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports readyz and status without leaking raw keys", () => {
    const service = new CollectorService(loadCollectorConfig(env()));
    const ready = service.readyz();
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ node: "B", protocol: 1, ready: true });
    const status = JSON.stringify(service.status());
    expect(status).not.toContain("real-key-1");
    expect(service.status().keys[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("[R4-15] status 暴露稳定的 instance_id 与 boot_id；watchdog 启动宽限按 boot_id 固化且不随定时器重置", async () => {
    const first = new CollectorService(loadCollectorConfig(env()));
    const snap1 = first.status();
    const snap2 = first.status();
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    expect(snap1.instance_id).toMatch(uuidRe);
    expect(snap1.boot_id).toMatch(uuidRe);
    expect(snap2.instance_id).toBe(snap1.instance_id);
    expect(snap2.boot_id).toBe(snap1.boot_id);

    const restarted = new CollectorService(loadCollectorConfig(env()));
    expect(restarted.status().instance_id).not.toBe(snap1.instance_id);
    expect(restarted.status().boot_id).toBe(snap1.boot_id);

    // @ts-expect-error ESM script module lacks .d.ts declarations
    const watchdogMod = await import("../../scripts/ops-watchdog.mjs") as unknown as {
      expectedProcessRoles(env?: Record<string, string | undefined>): Array<{ node: string; role: string }>;
      resolveBootAtMs(env?: Record<string, string | undefined>, nowMs?: number, opts?: { uptimeSeconds?: number; bootId?: string }): Promise<number>;
    };
    const rolesDefault = watchdogMod.expectedProcessRoles({ FOOTBALL_PERIODIC_ENABLED: "true", FOOTBALL_WATCHDOG_COLLECTOR_NODES: "B,C" });
    expect(rolesDefault).toEqual(expect.arrayContaining([
      { node: "A", role: "periodic" },
      { node: "B", role: "collector" },
      { node: "C", role: "collector" },
    ]));
    const rolesOnlyB = watchdogMod.expectedProcessRoles({ COLLECTOR_B_URL: "https://b.example" });
    expect(rolesOnlyB.filter((r) => r.role === "collector")).toEqual([{ node: "B", role: "collector" }]);

    const dir = mkdtempSync(join(tmpdir(), "watchdog-boot-"));
    try {
      const bootFile = join(dir, "boot.json");
      const t1 = Date.parse("2026-12-15T12:00:00.000Z");
      const boot1 = await watchdogMod.resolveBootAtMs({ FOOTBALL_WATCHDOG_BOOT_FILE: bootFile }, t1, { uptimeSeconds: 10, bootId: "boot-1" });
      const boot2 = await watchdogMod.resolveBootAtMs({ FOOTBALL_WATCHDOG_BOOT_FILE: bootFile }, t1 + 150_000, { uptimeSeconds: 5, bootId: "boot-1" });
      expect(boot2).toBe(boot1);
      expect(t1 + 150_000 - boot2).toBeGreaterThanOrEqual(120_000);

      const bootNewHost = await watchdogMod.resolveBootAtMs({ FOOTBALL_WATCHDOG_BOOT_FILE: bootFile }, t1 + 200_000, { uptimeSeconds: 5, bootId: "boot-2" });
      expect(bootNewHost).toBe(t1 + 195_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
