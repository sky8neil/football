import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { buildPostgresSchemaPlan, postgresSchemaStatements } from "../infrastructure/postgres-schema.js";
import { OpsStore } from "../ops/store.js";
import { loadCollectorConfig } from "../collector/config.js";
import { createCollectorServer } from "../collector/http.js";
import { ProviderBudget, type ProviderUsageBucket } from "../provider/budget.js";
import { RemoteCollectorClient, buildCollectorRequest } from "../provider/remote-client.js";
import { applyProbeOutcome, selectRouteNode, type NodeHealth } from "../ops/route.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import { evaluateClockOffset, parseChronycTracking } from "../ops/clock.js";
import { evaluateTlsExpiry } from "../ops/tls-check.js";
import { mapErrorToHttp } from "../api/v1/validation.js";
import { conflictError } from "../domain/errors.js";
import { COLLECTOR_PROTOCOL_VERSION, type CollectorRequest, type CollectorResponse } from "../shared/collector-contract.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");

function collectorEnv(): Record<string, string | undefined> {
  return {
    NODE_ID: "B",
    COLLECTOR_AUTH_TOKEN: "secret",
    FOOTBALL_PROVIDER_SOURCES: "fd",
    FOOTBALL_SYNC_LEAGUES: "premier_league",
    FOOTBALL_PROVIDER_KEY_FD_1: "real-key",
  };
}

describe("code review P0/P1/P2 回归", () => {
  it("schema uses valid partial indexes and new columns", () => {
    const plan = buildPostgresSchemaPlan("ft", "ft");
    const sql = postgresSchemaStatements(plan).join("\n");
    expect(sql).not.toContain("(key_ref WHERE");
    expect(sql).toContain("WHERE resolved_at IS NULL");
    expect(sql).toContain("WHERE active");
    expect(sql).toContain("WHERE closed_at IS NULL");
    expect(sql).toContain("consecutive_successes integer NOT NULL DEFAULT 0");
    expect(sql).toContain("delivery_id uuid NOT NULL UNIQUE");
    expect(sql).toContain("lease_owner text, lease_until timestamptz");
    expect(sql).toContain("drill_state ?& ARRAY");
  });

  it("claimCommands binds now and limit correctly", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const query = Object.assign(
      async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [] };
      },
      { withSession: async <T>(fn: (q: typeof query) => Promise<T>) => fn(query) },
    );
    const store = new OpsStore(query as never, "ft", "ft");
    await store.claimCommands(NOW, 5, "owner");
    expect(queries[0]?.sql).toContain("status = 'running' AND (lease_until IS NULL OR lease_until < $1)");
    expect(queries[0]?.sql).toContain("LIMIT $2");
    expect(queries[0]?.params).toEqual([NOW, 5, "owner", new Date(NOW.getTime() + 60_000)]);
  });

  it("collector config parses seconds and multiplies to milliseconds", () => {
    const config = loadCollectorConfig({ ...collectorEnv(), COLLECTOR_UPSTREAM_TIMEOUT_S: "8", COLLECTOR_CONNECT_TIMEOUT_S: "3" });
    expect(config.upstreamTimeoutMs).toBe(8000);
    expect(config.connectTimeoutMs).toBe(3000);
    expect(() => loadCollectorConfig({ ...collectorEnv(), COLLECTOR_UPSTREAM_TIMEOUT_S: "99" })).toThrow();
  });

  it("collector http distinguishes missing and wrong bearer and returns full envelopes", async () => {
    const handle = createCollectorServer(loadCollectorConfig(collectorEnv()));
    await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", () => resolve()));
    const address = handle.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(health.status).toBe(200);
      const missing = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(missing.status).toBe(401);
      const missingBody = await missing.json() as Record<string, unknown>;
      expect(missingBody).toMatchObject({ protocol: 1, ok: false, error: { code: "AUTH_REQUIRED" } });
      expect(missingBody.request_id).toBeTypeOf("string");
      const wrong = await fetch(`http://127.0.0.1:${port}/readyz`, { headers: { Authorization: "Bearer wrong" } });
      expect(wrong.status).toBe(403);
      expect(await wrong.json()).toMatchObject({ error: { code: "ACCESS_DENIED" } });
      const ok = await fetch(`http://127.0.0.1:${port}/readyz`, { headers: { Authorization: "Bearer secret" } });
      expect(ok.status).toBe(200);
      const conflict = await fetch(`http://127.0.0.1:${port}/internal/v1/fixtures`, {
        method: "POST",
        headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
        body: JSON.stringify({ protocol: 2, request_id: "d646dbc6-c225-4600-b971-df621312be7b", attempt_id: "e8df65ee-d966-4a56-a897-60926c975916", node: "B", provider: "fd", key_ref: "fd#1", cursor: null, budget_ms: 1000, max_calls: 1, job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "season" } }),
      });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: "PROTOCOL_CONFLICT" } });
    } finally {
      await handle.close();
    }
  });

  it("budget releases every bucket N times including league day bucket and computes dynamic N", async () => {
    const released: ProviderUsageBucket[] = [];
    const store = {
      async reserve() { return true; },
      async release(bucket: ProviderUsageBucket) { released.push(bucket); },
      async read() { return 0; },
      async reserveBucketsInTx(_tx: unknown, buckets: readonly ProviderUsageBucket[], units: number) {
        for (const bucket of buckets) for (let i = 0; i < units; i += 1) await this.reserve();
        return true;
      },
      async releaseBucketsInTx(_tx: unknown, buckets: readonly ProviderUsageBucket[], units: number) {
        for (const bucket of buckets) for (let i = 0; i < units; i += 1) await this.release(bucket);
      },
    };
    const source = {
      source_id: "bsd" as const, provider: "bsd" as const, adapter: "bsd" as const, base_url: "https://x", api_key: "k", api_keys: [{ key_id: "bsd#1", api_key: "k", env_name: "K", max_per_minute: 30 }],
      auth: { header: "Authorization", scheme: "token" as const }, max_per_minute: 30, daily_cap: 100, hourly_cap: null, monthly_cap: null, day_boundary: "utc" as const, pool_strategy: "least_used" as const, leagues: [],
    };
    const budget = new ProviderBudget([source], store);
    const plan = await budget.remoteReservationPlan("bsd", "live_match" as never, NOW, "bsd#1", undefined, 10);
    expect(plan.units).toBe(10);
    const acquired = await budget.acquireRemote("bsd", "live_match" as never, NOW, "bsd#1", "premier_league", 3);
    expect(acquired.allowed).toBe(true);
    if (!acquired.allowed) return;
    expect(acquired.buckets.length).toBeGreaterThanOrEqual(3);
    await budget.releaseRemote(acquired.buckets, 2);
    expect(released.length).toBe(acquired.buckets.length * 2);
  });

  it("remote client handles 206 pagination, records pages and continues with new request ids", async () => {
    const ledger = {
      queryHash: () => "h",
      batchIdFor: () => "00000000-0000-4000-8000-000000000099",
      recordStart: vi.fn(async (req: CollectorRequest) => ({ request_id: req.request_id, batch_id: "00000000-0000-4000-8000-000000000099", start_page: 1, ordinal: 1, attempt_id: req.attempt_id })),
      getPages: vi.fn(async () => []),
      recordPage: vi.fn(async () => undefined),
      recordFinish: vi.fn(async (input?: { ok?: boolean; deferred?: boolean }) =>
        input?.ok ? "collected" as const : input?.deferred ? "deferred" as const : "failed" as const),
      deletePages: vi.fn(async () => undefined),
    };
    let call = 0;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      call += 1;
      const base = {
        protocol: 1, request_id: req.request_id, attempt_id: req.attempt_id, node: req.node, provider: req.provider,
        ok: true, calls: 1, observed_at: "2026-12-15T10:00:00.000Z", elapsed_ms: 10, upstream_ms: 5,
        data: call === 1 ? [1] : [2], error: null, rate_limit: null, cache_status: "fresh",
      };
      if (call === 1) return new Response(JSON.stringify({ ...base, execution: "started", complete: false, next_cursor: "opaque" }), { status: 206 });
      return new Response(JSON.stringify({ ...base, execution: "complete", complete: true, next_cursor: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      fetchImpl,
      ledger: ledger as never,
      now: () => NOW,
    });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" } });
    const result = await client.collect("B", "/internal/v1/fixtures", req, 12_000);
    expect(result.complete).toBe(true);
    expect(result.calls).toBe(2);
    expect(result.data).toEqual([1, 2]);
    expect(ledger.recordPage).toHaveBeenCalledTimes(1);
    expect(ledger.recordFinish).toHaveBeenCalledTimes(1);
    const firstReq = JSON.parse(String((fetchImpl as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]?.[1]?.body)) as CollectorRequest;
    const secondReq = JSON.parse(String((fetchImpl as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1]?.[1]?.body)) as CollectorRequest;
    expect(secondReq.request_id).not.toBe(firstReq.request_id);
    expect(secondReq.attempt_id).not.toBe(firstReq.attempt_id);
    expect(secondReq.cursor).toBe("opaque");
  });

  it("route rejects unknown, recovers disabled after until and handles probe failures", () => {
    const unknown: NodeHealth = { node: "B", state: "unknown", failure_count: 0, healthy_since: null, blocked_until: null, trial_id: null, last_success: null, observed_at: null };
    const route = { active_node: "B" as const, mode: "auto" as const, epoch: 1, drill_state: null };
    expect(selectRouteNode({ route, nodes: [{ node: "B", health: unknown }], now: NOW }).node).toBeNull();
    const disabled: NodeHealth = { ...unknown, state: "disabled", blocked_until: new Date(NOW.getTime() - 1000) };
    const recovered = applyProbeOutcome({ health: disabled, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(recovered.state).toBe("healthy");
    expect(recovered.consecutive_successes).toBe(1);
  });

  it("clock and TLS expiry helpers follow thresholds", () => {
    expect(parseChronycTracking("System time     : 0.001234 seconds fast")).toBe(1);
    expect(parseChronycTracking("System time     : 2.5 seconds slow")).toBe(-2500);
    expect(evaluateClockOffset(1200, 1).alert).toBe(false);
    expect(evaluateClockOffset(1200, 2).alert).toBe(true);
    expect(evaluateClockOffset(6000, 1)).toMatchObject({ level: "critical", evidence_pending: true });
    expect(evaluateTlsExpiry(new Date(NOW.getTime() + 14 * 86_400_000), NOW).severity).toBe("warning");
    expect(evaluateTlsExpiry(new Date(NOW.getTime() + 7 * 86_400_000), NOW).severity).toBe("critical");
  });

  it("gateway maps ops conflict/unavailable errors to 409/503", () => {
    expect(mapErrorToHttp(conflictError("CONFIG_VERSION_CONFLICT", "x"), "r").status).toBe(409);
    expect(mapErrorToHttp(conflictError("COMMAND_CONFLICT", "x"), "r").status).toBe(409);
    expect(mapErrorToHttp(conflictError("DRILL_ALREADY_ACTIVE", "x"), "r").status).toBe(409);
    expect(mapErrorToHttp(conflictError("OPS_UNAVAILABLE", "x"), "r").status).toBe(503);
  });

  it("Caddy and backup templates follow review constraints", async () => {
    const caddyA = await readFile("ops/vps/Caddyfile", "utf8");
    const caddyBC = await readFile("ops/collector/Caddyfile", "utf8");
    expect(caddyA).not.toContain("not @");
    expect(caddyBC).not.toContain("not @");
    expect(caddyBC).toContain("not remote_ip 127.0.0.1 ::1");
    const wal = await readFile("ops/backup/football-backup-wal.sh", "utf8");
    expect(wal).not.toContain("--synchronous");
    expect(wal).toContain("pg_switch_wal");
    expect(wal).toContain("*.partial");
    const upload = await readFile("ops/backup/football-backup-upload.sh", "utf8");
    expect(upload).toContain("flock");
    expect(upload).toContain("BACKUP_CN_RESTIC_PASSWORD_FILE");
    expect(upload).toContain("BACKUP_C_RESTIC_PASSWORD_FILE");
    expect(upload).toContain("backup_status");
    const verify = await readFile("ops/backup/football-backup-verify.sh", "utf8");
    expect(verify).toContain("PGPORT_RESTORE:=55432");
    expect(verify).toContain("verified_at");
    const slice = await readFile("ops/backup/football-backup.slice", "utf8");
    expect(slice).toContain("MemoryMax=256M");
  });
});
