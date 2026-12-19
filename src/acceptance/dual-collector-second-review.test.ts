import { describe, expect, it, vi } from "vitest";
import { resolveActualStartFields } from "../domain/actual-start.js";
import { ProviderBudget } from "../provider/budget.js";
import { RemoteCollectorClient, RemoteAdapter, buildCollectorRequest } from "../provider/remote-client.js";
import { collectClockOffset, parseTimedatectl } from "../ops/clock.js";
import {
  applyProbeOutcome,
  evaluateBusinessTimeouts,
  claimRecoveryTrial,
  selectCValidationTask,
  type NodeHealth,
} from "../ops/route.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import type { CollectorRequest } from "../shared/collector-contract.js";
import { createAtomicSettlementItemWorker } from "../application/settlement-item-application-service.js";
import { nextWalSegment } from "../../ops/backup/wal-segment.mjs";

const NOW = new Date("2026-12-15T12:00:00.000Z");

describe("复审 11.2/11.3/11.4 回归", () => {
  it("actual_start 确认不会留下 applying，映射不符进入 pending", () => {
    const evidence = {
      utc: "2026-12-15T11:59:00.000Z",
      source: "bsd",
      event_id: "12345",
      field: "event.first_half_started_at",
      precision: "second" as const,
      observed_at: NOW.toISOString(),
      payload_digest: "a".repeat(64),
    };
    const confirmed = resolveActualStartFields({}, evidence, NOW, { source: "bsd", event_id: "12345" });
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.fields.eligibility_state).toBeUndefined();
    expect(confirmed.fields.actual_kickoff_at?.toISOString()).toBe("2026-12-15T11:59:00.000Z");
    const mismatch = resolveActualStartFields({}, evidence, NOW, { source: "bsd", event_id: "other" });
    expect(mismatch.status).toBe("pending");
    expect(mismatch.fields.eligibility_state).toBe("pending");
    const conflict = resolveActualStartFields({ actual_kickoff_at: new Date("2026-12-15T11:58:00.000Z"), evidence_version: 1 }, evidence, NOW, { source: "bsd", event_id: "12345" });
    expect(conflict.status).toBe("pending");
  });

  it("Skipped 明细 worker 返回已处理且不被编排层覆盖", async () => {
    const worker = createAtomicSettlementItemWorker({
      applyInTransaction: async () => ({ kind: "skipped", item: { status: "skipped" } }),
    } as never);
    const outcome = await worker({} as never, {} as never, { tx: {} as never, server_now: NOW });
    expect(outcome?.item_applied).toBe(true);
  });

  it("slow_mode 节点需要 3 次常规成功且真实任务成功才退出", () => {
    let health: NodeHealth = {
      node: "B",
      state: "healthy",
      failure_count: 0,
      healthy_since: NOW,
      blocked_until: null,
      trial_id: null,
      last_success: NOW,
      observed_at: NOW,
      slow_mode: true,
      slow_trial_ok: true,
      slow_success_count: 0,
      slow_task_verified: false,
    };
    health = applyProbeOutcome({ health, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    health = applyProbeOutcome({ health, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    health = applyProbeOutcome({ health, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(health.slow_mode).toBe(true);
    expect(health.slow_success_count).toBe(3);
    health = { ...health, slow_task_verified: true };
    health = applyProbeOutcome({ health, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(health.slow_mode).toBe(false);
    expect(health.slow_success_count).toBe(0);
  });

  it("RemoteAdapter 使用总预算 25s 与单次 12s 信封预算", async () => {
    const bodies: CollectorRequest[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      bodies.push(req);
      return new Response(JSON.stringify({
        protocol: 1, request_id: req.request_id, attempt_id: req.attempt_id, node: req.node, provider: req.provider,
        ok: true, execution: "complete", calls: 1, observed_at: NOW.toISOString(), elapsed_ms: 1, upstream_ms: 1,
        complete: true, data: [], error: null, next_cursor: null, rate_limit: null, cache_status: "fresh",
      }), { status: 200 });
    });
    const client = new RemoteCollectorClient({ nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "t" }], fetchImpl: fetchMock as unknown as typeof fetch });
    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1"] });
    await adapter.fetchFixturesByDateRange(
      { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      "2026-12-15", "2026-12-15",
      { jobType: "live_match" as never, serverNow: NOW, beforeRequest: async () => ({ keyId: "bsd#2", reserved: 2 }) },
    );
    expect(bodies[0]?.budget_ms).toBe(12_000);
    expect(bodies[0]?.max_calls).toBe(2);
    expect(bodies[0]?.key_ref).toBe("bsd#2");
  });

  it("OpenFoot 预留计划区分总量与池上限", async () => {
    const source = {
      source_id: "of" as const, provider: "openfoot" as const, adapter: "openfoot" as const, base_url: "https://x", api_key: "k",
      api_keys: [{ key_id: "of#1", api_key: "k", env_name: "K", max_per_minute: 60 }],
      auth: { header: "Authorization", scheme: "bearer" as const }, max_per_minute: 60,
      daily_cap: 120, hourly_cap: null, monthly_cap: 4000, day_boundary: "utc" as const, pool_strategy: "least_used" as const, leagues: [],
    };
    const reads: Record<string, number> = {};
    const store = {
      async reserve() { return true; },
      async release() {},
      async read(bucket: { bucket_type: string; pool?: string }) {
        const key = `${bucket.bucket_type}:${bucket.pool ?? "total"}`;
        return reads[key] ?? 0;
      },
      async reserveBucketsInTx() { return true; },
      async releaseBucketsInTx() {},
    };
    reads["day:total"] = 100;
    reads["day:live_match"] = 0;
    const budget = new ProviderBudget([source], store);
    const plan = await budget.remoteReservationPlan("of", "post_finish_verify" as never, NOW, "of#1", undefined, 10);
    expect(plan.units).toBe(10);
  });

  it("timedatectl、未同步时钟、业务假死、试用与 C 24 小时验证辅助逻辑", async () => {
    expect(parseTimedatectl("NTPSynchronized=yes\nTimezone=UTC")).toBeNull();
    const unsynced = await collectClockOffset(async (cmd) => {
      if (cmd === "chronyc") throw new Error("missing");
      return "NTPSynchronized=no\nTimezone=UTC";
    });
    expect(unsynced.synced).toBe(false);
    const decision = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true, result_class: "unknown" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 5_000), timeout: true, result_class: "P_TIMEOUT" },
      { node: "B", source: "fd", at: new Date(NOW.getTime() - 4_000), timeout: true, result_class: "COLLECTOR_TIMEOUT" },
      { node: "B", source: "fd", at: new Date(NOW.getTime() - 2_000), timeout: true, result_class: "unknown" },
    ], NOW);
    expect(decision.pauseSource.length).toBe(2);
    expect(decision.isolateNode[0]?.node).toBe("B");
    const health: NodeHealth = { node: "C", state: "isolated", failure_count: 0, healthy_since: null, blocked_until: null, trial_id: null, last_success: null, observed_at: NOW, consecutive_successes: 5 };
    expect(claimRecoveryTrial(health, "trial-1", true, NOW).granted).toBe(true);
    const task = selectCValidationTask([{ source: "sp", due_at: NOW }], { sp: new Date(NOW.getTime() - 25 * 3600_000) }, NOW);
    expect(task?.source).toBe("sp");
  });

  it("WAL 段名进位处理 0xFF 与时间线递增", () => {
    expect(nextWalSegment("0000000100000000000000FF")).toBe("000000010000000100000000");
    expect(nextWalSegment("000000010000000000000001")).toBe("000000010000000000000002");
    expect(nextWalSegment("00000001FFFFFFFF000000FF")).toBe("000000020000000000000000");
  });

  it("第 2 页 COLLECTOR_BUSY 改派使用新 request_id 且不冲突", async () => {
    const requestIds = new Set<string>();
    const ledger = {
      queryHash: () => "h",
      batchIdFor: () => "00000000-0000-4000-8000-000000000099",
      getPages: async () => [],
      recordPage: async () => undefined,
      recordFinish: async (input?: { ok?: boolean; deferred?: boolean }) =>
        input?.ok ? "collected" as const : input?.deferred ? "deferred" as const : "failed" as const,
      deletePages: async () => undefined,
      recordStart: vi.fn(async (req: CollectorRequest) => {
        if (requestIds.has(req.request_id)) throw new Error("duplicate key on collector_task_pkey");
        requestIds.add(req.request_id);
        return { request_id: req.request_id, batch_id: "00000000-0000-4000-8000-000000000099", start_page: 1, ordinal: 1, attempt_id: req.attempt_id };
      }),
    };
    let calls = 0;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      calls += 1;
      if (url.includes("collector-b") && calls === 1) {
        return new Response(JSON.stringify({
          protocol: 1, request_id: req.request_id, attempt_id: req.attempt_id, node: req.node, provider: req.provider,
          ok: true, execution: "started", calls: 1, observed_at: NOW.toISOString(), elapsed_ms: 1, upstream_ms: 1,
          complete: false, data: [1], error: null, next_cursor: "opaque", rate_limit: null, cache_status: "fresh",
        }), { status: 206 });
      }
      if (url.includes("collector-b")) {
        return new Response(JSON.stringify({
          protocol: 1, request_id: req.request_id, attempt_id: req.attempt_id, node: req.node, provider: req.provider,
          ok: false, execution: "none", calls: 0, observed_at: NOW.toISOString(), elapsed_ms: 1, upstream_ms: 0,
          complete: false, data: null, error: { code: "COLLECTOR_BUSY", stage: "queue", upstream_status: null, retry_after_ms: null },
          next_cursor: null, rate_limit: null, cache_status: null,
        }), { status: 429 });
      }
      return new Response(JSON.stringify({
        protocol: 1, request_id: req.request_id, attempt_id: req.attempt_id, node: req.node, provider: req.provider,
        ok: true, execution: "complete", calls: 1, observed_at: NOW.toISOString(), elapsed_ms: 1, upstream_ms: 1,
        complete: true, data: [2], error: null, next_cursor: null, rate_limit: null, cache_status: "fresh",
      }), { status: 200 });
    });
    const client = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      ledger: ledger as never,
      now: () => NOW,
    });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" } });
    const result = await client.collect("B", "/internal/v1/fixtures", req, 25_000);
    expect(result.complete).toBe(true);
    expect(result.data).toEqual([2]);
    expect(requestIds.size).toBeGreaterThanOrEqual(2);
  });
});
