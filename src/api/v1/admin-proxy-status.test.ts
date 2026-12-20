import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import yaml from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryRateLimiter } from "./rate-limit.js";
import { getAdminProxyStatus } from "./admin-proxy-status.js";
import { MatchQueryService } from "../../application/match-query.js";
import { SessionService } from "../../application/session.js";
import { AdminRole, AdminStatus } from "../../domain/enums.js";
import type { Admin } from "../../domain/types.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import { handleGatewayRequest, type GatewayRequestInput } from "../../gateway/assemble.js";
import { LOCAL_PUBLIC_SOURCE, type GatewayRuntimeConfig } from "../../gateway/config.js";
import { createProxyRouter, type ProxyRouter } from "../../provider/proxy-router.js";

const NOW = new Date("2026-12-20T01:30:00.000Z");
const ADMIN_OPENID = "proxy-admin-openid";
const B1_URL = "https://b1-secret-host.example.com";
const B2_URL = "https://b2-secret-host.example.com";
const PROXY_TOKEN = "super-secret-proxy-token-9999";
const BOT_TOKEN = "123456:super-secret-bot-token";
const PROVIDER_KEY = "super-secret-provider-api-key";
const tempDirs: string[] = [];

function makeTempStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-admin-proxy-test-"));
  tempDirs.push(dir);
  return join(dir, "proxy-router-state.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeAdmin(overrides: Partial<Admin> = {}): Admin {
  return {
    schema_version: 1,
    admin_id: "00000000-0000-4000-8000-000000000902",
    openid: ADMIN_OPENID,
    status: AdminStatus.Active,
    role: AdminRole.Admin,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<GatewayRuntimeConfig> = {}): GatewayRuntimeConfig {
  return {
    environment: "dev",
    mock_trusted_openid: null,
    match_cursor_secret: "proxy-status-test-secret",
    public_source: LOCAL_PUBLIC_SOURCE,
    repository_backend: "memory",
    cloudbase_repository: null,
    postgres_repository: null,
    vps_auth: null,
    deploy_target: "vps",
    ranking_first_period_key: "2026-W31",
    ...overrides,
  };
}

function normalizeOpenApiNullable(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeOpenApiNullable);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "nullable") continue;
    out[key] = normalizeOpenApiNullable(value);
  }
  if ((node as Record<string, unknown>).nullable === true) {
    if (typeof out.type === "string") out.type = [out.type, "null"];
    if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
  }
  return out;
}

function compileEnvelopeValidator() {
  const rawSpec = yaml.parse(readFileSync(new URL("./openapi.yaml", import.meta.url), "utf8")) as Record<string, unknown>;
  const spec = normalizeOpenApiNullable(rawSpec) as Record<string, unknown>;
  const ajv = new Ajv({ schemaId: "auto", allErrors: true, unknownFormats: "ignore" });
  ajv.addSchema(spec, "openapi.yaml");
  const validate = ajv.getSchema("openapi.yaml#/components/schemas/AdminProxyStatusEnvelope");
  if (!validate) throw new Error("AdminProxyStatusEnvelope schema not found");
  return validate;
}

const validateOpenApiEnvelope = compileEnvelopeValidator();

function makeHarness(
  config: GatewayRuntimeConfig = makeConfig(),
  proxyRouter?: Pick<ProxyRouter, "getStatusSnapshot">,
) {
  const repo = new InMemoryRepository();
  const rateLimiter = new InMemoryRateLimiter();
  return {
    repo,
    async request(input: Partial<GatewayRequestInput> & Pick<GatewayRequestInput, "method" | "path">) {
      return handleGatewayRequest({
        method: input.method,
        path: input.path,
        query: input.query ?? {},
        body: input.body,
        server_now: input.server_now ?? NOW,
        config,
        services: {
          session: new SessionService(repo),
          matches: new MatchQueryService(repo, config.match_cursor_secret),
        },
        repo,
        rate_limiter: rateLimiter,
        ...(proxyRouter === undefined ? {} : { proxy_router: proxyRouter }),
        ...(input.trusted_openid !== undefined ? { trusted_openid: input.trusted_openid } : {}),
      });
    },
  };
}

describe("GET /v1/admin/proxy-status", () => {
  it("rejects unauthenticated requests with 401 and disabled admin with 403", async () => {
    const anonHarness = makeHarness();
    const anonRes = await anonHarness.request({ method: "GET", path: "/v1/admin/proxy-status" });
    expect(anonRes.status).toBe(401);
    expect(anonRes.body).toEqual(expect.objectContaining({ code: "UNAUTHORIZED" }));

    const disabledHarness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }));
    await disabledHarness.repo.admins.insert(makeAdmin({ status: AdminStatus.Disabled }));
    const disabledRes = await disabledHarness.request({ method: "GET", path: "/v1/admin/proxy-status" });
    expect(disabledRes.status).toBe(403);
    expect(disabledRes.body).toEqual(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("rejects write method %s with 405", async (method) => {
    const harness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }));
    await harness.repo.admins.insert(makeAdmin());
    const res = await harness.request({
      method,
      path: "/v1/admin/proxy-status",
      body: method === "DELETE" ? undefined : {},
    });
    expect(res.status).toBe(405);
  });

  it("returns 500 INTERNAL_ERROR when proxy_router is missing instead of faking direct mode", async () => {
    const harness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }));
    await harness.repo.admins.insert(makeAdmin());
    const res = await harness.request({ method: "GET", path: "/v1/admin/proxy-status" });
    expect(res.status).toBe(500);
    expect(res.body).toEqual(expect.objectContaining({ code: "INTERNAL_ERROR" }));

    const logged: Array<Record<string, unknown>> = [];
    await expect(
      getAdminProxyStatus(
        { authorizeAdmin: vi.fn(async () => undefined) },
        {
          trusted_openid: ADMIN_OPENID,
          query: {},
          server_now: NOW,
          request_id: "req-missing-router",
          rate_limiter: new InMemoryRateLimiter(),
          log: (entry) => logged.push(entry),
        },
      ),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(logged).toEqual([
      expect.objectContaining({
        event: "admin_proxy_status_router_missing",
        request_id: "req-missing-router",
      }),
    ]);
  });

  it("direct mode returns exact shape and passes OpenAPI validation", async () => {
    const directRouter = createProxyRouter({ env: {}, role: "reader" });
    const harness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }), directRouter);
    await harness.repo.admins.insert(makeAdmin());
    const res = await harness.request({ method: "GET", path: "/v1/admin/proxy-status" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: {
        enabled: false,
        mode: "direct",
        primary_node: null,
        standby_node: null,
        active_node: null,
        checked_at: null,
        state_stale: false,
        stale_after_ms: null,
        nodes: {},
      },
      request_id: expect.any(String),
    });
    expect(validateOpenApiEnvelope(res.body), JSON.stringify(validateOpenApiEnvelope.errors)).toBe(true);
  });

  it("single mode (B1 only and B2 only), unknown/degraded/unhealthy/stale/latency preservation, no secrets, never probes", async () => {
    const runHeartbeatCycle = vi.fn(async () => {
      throw new Error("API must never probe B nodes");
    });

    // B2-only single mode before first probe -> unknown, configured=false for b1
    const singleB2 = createProxyRouter({
      role: "reader",
      env: {
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: "-100",
        FOOTBALL_PROVIDER_KEY_BSD: PROVIDER_KEY,
      },
    });
    Object.assign(singleB2, { runHeartbeatCycle });

    const hSingle = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }), singleB2);
    await hSingle.repo.admins.insert(makeAdmin());
    const singleRes = await hSingle.request({ method: "GET", path: "/v1/admin/proxy-status" });
    expect(singleRes.status).toBe(200);
    expect(singleRes.body).toMatchObject({
      data: {
        enabled: true,
        mode: "single",
        primary_node: "b2",
        standby_node: null,
        active_node: "b2",
        checked_at: null,
        state_stale: false,
        stale_after_ms: 180_000,
        nodes: {
          b1: { configured: false, status: null, is_active: false },
          b2: { configured: true, status: "unknown", is_active: true, latency_ms: null },
        },
      },
    });
    expect(validateOpenApiEnvelope(singleRes.body), JSON.stringify(validateOpenApiEnvelope.errors)).toBe(true);
    const serialized = JSON.stringify(singleRes.body);
    expect(serialized).not.toContain(B2_URL);
    expect(serialized).not.toContain(PROXY_TOKEN);
    expect(serialized).not.toContain(BOT_TOKEN);
    expect(serialized).not.toContain(PROVIDER_KEY);
    expect(runHeartbeatCycle).not.toHaveBeenCalled();

    // Active-standby snapshot validation (degraded, unhealthy, failover, stale)
    let nowMs = NOW.getTime();
    let b1Ok = true;
    const asRouter = createProxyRouter({
      role: "writer",
      now: () => new Date(nowMs),
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes("b1")) {
          nowMs += 111;
          return new Response(JSON.stringify({ ok: b1Ok }), { status: b1Ok ? 200 : 502 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS: "60000",
      },
    });
    await asRouter.runHeartbeatCycle(); // b1 healthy latency 111
    b1Ok = false;
    await asRouter.runHeartbeatCycle(); // b1 degraded, active b1, latency preserved
    const hAs = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }), asRouter);
    await hAs.repo.admins.insert(makeAdmin());
    const degradedRes = await hAs.request({ method: "GET", path: "/v1/admin/proxy-status", server_now: new Date(nowMs) });
    expect(degradedRes.body).toMatchObject({
      data: {
        active_node: "b1",
        nodes: {
          b1: { status: "degraded", latency_ms: 111, consecutive_failures: 1 },
          b2: { status: "healthy", is_active: false },
        },
      },
    });
    expect(validateOpenApiEnvelope(degradedRes.body), JSON.stringify(validateOpenApiEnvelope.errors)).toBe(true);

    await asRouter.runHeartbeatCycle(); // b1 unhealthy -> failover to b2
    const failoverRes = await hAs.request({ method: "GET", path: "/v1/admin/proxy-status", server_now: new Date(nowMs + 180_001) });
    expect(failoverRes.body).toMatchObject({
      data: {
        active_node: "b2",
        state_stale: true,
        nodes: {
          b1: { status: "unhealthy", latency_ms: 111, consecutive_failures: 2, is_active: false },
          b2: { status: "healthy", is_active: true },
        },
      },
    });
    expect(validateOpenApiEnvelope(failoverRes.body), JSON.stringify(validateOpenApiEnvelope.errors)).toBe(true);
    const asRaw = JSON.stringify(failoverRes.body);
    expect(asRaw).not.toContain(B1_URL);
    expect(asRaw).not.toContain(B2_URL);
    expect(asRaw).not.toContain(PROXY_TOKEN);
  });
});
