import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolveActualStartFields } from "../domain/actual-start.js";
import { ProviderBudget } from "../provider/budget.js";
import { RemoteCollectorClient, RemoteAdapter, buildCollectorRequest } from "../provider/remote-client.js";
import { parseTimedatectl } from "../ops/clock.js";
import { evaluateBusinessTimeouts, claimRecoveryTrial, selectCValidationTask } from "../ops/route.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import type { NodeHealth } from "../ops/route.js";
import type { CollectorRequest } from "../shared/collector-contract.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");

describe("复审 11.2/11.3/11.4 回归", () => {
  it("Caddy 拒绝规则使用互斥 handle/route 且 admin_tests 在顶层", async () => {
    const a = await readFile("ops/vps/Caddyfile", "utf8");
    const bc = await readFile("ops/collector/Caddyfile", "utf8");
    expect(a).toContain("handle @business_ready {\n\t\troute {\n\t\t\trespond @business_ready_denied 403\n\t\t\treverse_proxy 127.0.0.1:8787");
    expect(a.indexOf("@admin_tests path")).toBeLessThan(a.indexOf("handle @admin {"));
    expect(bc).toContain("handle @healthz {\n\t\troute {\n\t\t\trespond @healthz_denied 404\n\t\t\treverse_proxy 127.0.0.1:8790");
    expect(bc).toContain("handle @notify {\n\t\troute {\n\t\t\trespond @denied 403\n\t\t\treverse_proxy 127.0.0.1:8791");
  });

  it("watchdog 服务可访问 /home 且状态目录持久化", async () => {
    const unit = await readFile("ops/vps/football-watchdog.service", "utf8");
    expect(unit).toContain("ProtectHome=read-only");
    expect(unit).toContain("StateDirectory=football-watchdog");
    expect(unit).toContain("WATCHDOG_STATE_FILE=/var/lib/football-watchdog/alert.json");
    const script = await readFile("scripts/ops-watchdog.mjs", "utf8");
    expect(script).toContain("ops_row_missing");
    expect(script).toContain("ops_watchdog_smtp_error");
  });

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

  it("结算明细取消状态枚举支持 skipped", async () => {
    const enums = await readFile("src/domain/enums.ts", "utf8");
    const apply = await readFile("src/application/settlement-item-application-service.ts", "utf8");
    expect(enums).toContain('Skipped: "skipped"');
    expect(apply).not.toContain('已取消资格预测不得进入结算应用');
    expect(apply).toContain("SettlementItemStatus.Skipped");
  });

  it("RemoteAdapter 使用总预算 25s 和预留 max_calls", async () => {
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
    expect(bodies[0]?.budget_ms).toBe(25_000);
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
    };
    reads["day:total"] = 100;
    reads["day:live_match"] = 0;
    const budget = new ProviderBudget([source], store);
    const plan = await budget.remoteReservationPlan("of", "post_finish_verify" as never, NOW, "of#1", undefined, 10);
    expect(plan.units).toBe(10);
  });

  it("timedatectl、业务假死、试用与 C 24 小时验证辅助逻辑", () => {
    expect(parseTimedatectl("NTPSynchronized=yes\nTimezone=UTC")).toBe(0);
    const decision = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 5_000), timeout: true },
      { node: "B", source: "fd", at: new Date(NOW.getTime() - 4_000), timeout: true },
      { node: "B", source: "fd", at: new Date(NOW.getTime() - 2_000), timeout: true },
    ], NOW);
    expect(decision.pauseSource.length).toBe(2);
    expect(decision.isolateNode[0]?.node).toBe("B");
    const health: NodeHealth = { node: "C", state: "isolated", failure_count: 0, healthy_since: null, blocked_until: null, trial_id: null, last_success: null, observed_at: NOW, consecutive_successes: 5 };
    expect(claimRecoveryTrial(health, "trial-1", true, NOW).granted).toBe(true);
    const task = selectCValidationTask([{ source: "sp", due_at: NOW }], { sp: new Date(NOW.getTime() - 25 * 3600_000) }, NOW);
    expect(task?.source).toBe("sp");
  });

  it("备份脚本与 slice 满足复审要求", async () => {
    const slice = await readFile("ops/backup/football-backup.slice", "utf8");
    expect(slice).toContain("MemoryMax=256M");
    const wal = await readFile("ops/backup/football-backup-wal.sh", "utf8");
    expect(wal).toContain("backup_wal_marker");
    expect(wal).toContain("next_seg");
    expect(wal).toContain("[0-9A-F]{24}");
    const upload = await readFile("ops/backup/football-backup-upload.sh", "utf8");
    expect(upload).toContain("upload-${TARGET}-base.lock");
    expect(upload).toContain("upload-${TARGET}-wal.lock");
    expect(upload).toContain("pg_controldata");
    expect(upload).not.toContain("restic -r \"${REPO}\" forget");
    const verify = await readFile("ops/backup/football-backup-verify.sh", "utf8");
    expect(verify).toContain("recovery_target_time");
    expect(verify).toContain("${TARGET}-wal");
    expect(verify).not.toContain("|| echo 0");
    const logrotate = await readFile("ops/collector/football.logrotate", "utf8");
    expect(logrotate).toContain("/var/log/football/collector.log");
  });
});

import { createAtomicSettlementItemWorker } from "../application/settlement-item-application-service.js";
import { nextWalSegment } from "../../ops/backup/wal-segment.mjs";

describe("三审功能回归", () => {
  it("Skipped 明细 worker 返回已处理且不被编排层覆盖", async () => {
    const worker = createAtomicSettlementItemWorker({
      applyInTransaction: async () => ({ kind: "skipped", item: { status: "skipped" } }),
    } as never);
    const outcome = await worker({} as never, {} as never, { tx: {} as never, server_now: NOW });
    expect(outcome?.item_applied).toBe(true);
    const first = await readFile("src/application/first-settlement-service.ts", "utf8");
    expect(first).toContain("SettlementItemStatus.Skipped");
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
      recordFinish: async () => undefined,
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
