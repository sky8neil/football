import { describe, expect, it, vi } from "vitest";
import { RemoteCollectorClient, buildCollectorRequest } from "../provider/remote-client.js";
import { KeyPool, InMemoryProviderKeyStateStore } from "../provider/key-pool.js";
import { InMemoryProviderUsageStore, ProviderBudget } from "../provider/budget.js";
import { ProviderRegistry } from "../provider/registry.js";
import { computeFreshness } from "../domain/freshness.js";
import { ALLOWED_REMOTE_ERROR_BY_STATUS, type CollectorRequest } from "../shared/collector-contract.js";
import type { ProviderSource, ProviderSourcesConfig } from "../provider/sources.js";
import { applyProbeOutcome, canReassignUnknown, evaluateBusinessTimeouts, selectRouteNode, shouldExitSlowMode, type NodeHealth, type RouteState } from "../ops/route.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import { LocalRouteSelector } from "../ops/route-selector.js";
import { OpsDaemon } from "../ops/main.js";
import { OpsStore } from "../ops/store.js";
import type { CollectorLedger, CollectorTaskHandle } from "../provider/collector-ledger.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { applyMatchPollSchedule } from "../application/match-poll-apply.js";
import { MatchStatus, Provider, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");

function request(job: "fixtures" | "live" = "fixtures") {
  return buildCollectorRequest({
    node: "B",
    provider: "bsd",
    keyRef: "bsd#1",
    job,
    query: {
      league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      mode: "range",
      from: "2026-12-15",
      to: "2026-12-16",
    },
  });
}

describe("dual collector state machine acceptance", () => {
  it("远程改派重新调用 selectNode 并尊重禁用节点，C 收到 0 次请求", async () => {
    const calls: string[] = [];
    const selectNode = vi.fn(async (_provider?: string, _job?: string, options?: { excludeNodes?: string[] }) => {
      if (options?.excludeNodes?.includes("B")) return null;
      return "B" as const;
    });
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url);
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    });
    const client = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      selectNode,
      now: () => NOW,
    });
    await expect(client.collect("B", "/internal/v1/fixtures", request(), 25_000)).rejects.toThrow();
    expect(selectNode).toHaveBeenCalledWith("bsd", "fixtures", expect.objectContaining({
      excludeNodes: ["B"],
      taskRemainingMs: expect.any(Number),
      dispatch: { trialId: null },
    }));
    expect(calls.some((url) => url.includes("collector-c"))).toBe(false);
  });

  it("KeyPool 跨实例共享 429 冷却 60 秒，迟到成功不解除冷却", async () => {
    const store = new InMemoryProviderKeyStateStore();
    const source = {
      source_id: "bsd",
      provider: "bsd",
      adapter: "bsd",
      base_url: "https://x",
      api_key: "k",
      api_keys: [{ key_id: "bsd#1", api_key: "k", env_name: "K", max_per_minute: 30 }],
      auth: { header: "Authorization", scheme: "token" },
      max_per_minute: 30,
      daily_cap: 100,
      hourly_cap: null,
      monthly_cap: null,
      day_boundary: "utc",
      pool_strategy: "least_used",
      leagues: [],
    } as unknown as ProviderSource;
    const first = new KeyPool(source, store);
    const second = new KeyPool(source, store);
    await first.markFailure("bsd#1", { kind: "rate_limit", resetAt: new Date(NOW.getTime() + 60_000) }, NOW);
    expect(await second.candidates(new Date(NOW.getTime() + 30_000))).toEqual([]);
    await second.markSuccess("bsd#1", new Date(NOW.getTime() + 30_000));
    expect(await second.candidates(new Date(NOW.getTime() + 31_000))).toEqual([]);
    expect(await second.candidates(new Date(NOW.getTime() + 61_000))).toEqual(["bsd#1"]);
  });

  it("HTTP 状态码与 error.code 白名单拒绝非法组合", async () => {
    expect(ALLOWED_REMOTE_ERROR_BY_STATUS[429]).toEqual(["COLLECTOR_BUSY"]);
    expect(ALLOWED_REMOTE_ERROR_BY_STATUS[502]).toContain("P_RATE_LIMIT");
    expect(ALLOWED_REMOTE_ERROR_BY_STATUS[502]).not.toContain("N_INVALID_ENVELOPE");
    const req = request();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      protocol: 1,
      request_id: req.request_id,
      attempt_id: req.attempt_id,
      node: req.node,
      provider: req.provider,
      ok: false,
      execution: "none",
      calls: 0,
      observed_at: NOW.toISOString(),
      elapsed_ms: 1,
      upstream_ms: 0,
      complete: false,
      data: null,
      error: { code: "P_RATE_LIMIT", stage: "upstream", upstream_status: 429, retry_after_ms: null },
      next_cursor: null,
      rate_limit: null,
      cache_status: null,
    }), { status: 429 }));
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => NOW,
    });
    await expect(client.collect("B", "/internal/v1/fixtures", req, 25_000)).rejects.toThrow(/N_INVALID_ENVELOPE|invalid/);
  });

  it("freshness_since 固定不重置时依次触发延迟提示与管理员告警", () => {
    const since = new Date(NOW.getTime() - 185_000);
    const delayed = computeFreshness({
      in_progress: true,
      last_valid_observed_at: null,
      server_now: NOW,
      freshness_since: since,
    });
    expect(delayed.freshness).toBe("no_observation");
    expect(delayed.freshness_since).toBe(since.toISOString());
    expect(delayed.show_delayed_notice).toBe(true);
    expect(delayed.upgrade_admin_alert).toBe(false);
    const critical = computeFreshness({
      in_progress: true,
      last_valid_observed_at: null,
      server_now: new Date(since.getTime() + 305_000),
      freshness_since: since,
    });
    expect(critical.show_delayed_notice).toBe(true);
    expect(critical.upgrade_admin_alert).toBe(true);
  });

  it("慢速失败未隔离时清掉 verified，三次探测成功仍不退出慢速", () => {
    let health: NodeHealth = {
      node: "B", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
      trial_id: null, last_success: NOW, observed_at: NOW, slow_mode: true, slow_success_count: 2, slow_task_verified: true,
    };
    health = applyProbeOutcome({ health, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(health.state).not.toBe("isolated");
    expect(health.slow_success_count).toBe(0);
    expect(health.slow_task_verified).toBe(false);
    expect(health.slow_mode).toBe(true);
    health = { ...health, state: "healthy", slow_mode: true, slow_success_count: 2, slow_task_verified: false };
    health = applyProbeOutcome({ health, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(health.slow_mode).toBe(true);
    expect(health.state).toBe("healthy");
    health = { ...health, slow_success_count: 3, slow_task_verified: true };
    health = applyProbeOutcome({ health, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(health.slow_mode).toBe(false);
  });

  it("空 result_class 不算业务假死，两次超时只隔离 60 秒", () => {
    const empty = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true, result_class: "" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 5_000), timeout: true, result_class: "" },
    ], NOW);
    expect(empty.pauseSource).toEqual([]);
    const hang = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true, result_class: "COLLECTOR_TIMEOUT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 5_000), timeout: true, result_class: "unknown" },
    ], NOW);
    expect(hang.pauseSource).toHaveLength(1);
    const paused = hang.pauseSource[0];
    expect((paused?.until.getTime() ?? 0) - NOW.getTime()).toBe(60_000);
    expect(hang.isolateNode).toEqual([]);
  });

  it("剩余不足 12 秒或 Wikidata 不足 40 秒不再改派", () => {
    expect(canReassignUnknown("unknown", "live", 11_000, 12_000)).toBe(false);
    expect(canReassignUnknown("unknown", "fixtures", 39_000, 40_000)).toBe(false);
    expect(canReassignUnknown("none", "fixtures", 25_000, 12_000)).toBe(true);
  });

  it("已经是 live 且 live_observed_since 为空时成功轮询不改 freshness 起点", async () => {
    const repo = new InMemoryRepository();
    const kickoff = new Date("2026-12-15T11:00:00.000Z");
    const match: Match = {
      schema_version: 1,
      match_id: "00000000-0000-4000-8000-000000000811",
      canonical_match_id: "00000000-0000-4000-8000-000000000811",
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000302",
      away_team_id: "00000000-0000-4000-8000-000000000303",
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: kickoff,
      prediction_closed_at: kickoff,
      period_anchor_at: kickoff,
      match_status: MatchStatus.Live,
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      live_observed_since: null,
      actual_kickoff_at: kickoff,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matches.insert(match);
    await applyMatchPollSchedule(repo, match, { live_phase: "first_half", display_minute: 10 }, NOW, async ({ match: current }) => current);
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.live_observed_since ?? null).toBeNull();
    const freshness = computeFreshness({
      in_progress: true,
      last_valid_observed_at: null,
      server_now: NOW,
      freshness_since: stored?.actual_kickoff_at ?? stored?.kickoff_at ?? NOW,
    });
    expect(freshness.freshness_since).toBe(kickoff.toISOString());
  });

  it("已经是 live 且 live_observed_since 为空时失败轮询也不改 freshness 起点", async () => {
    const repo = new InMemoryRepository();
    const kickoff = new Date("2026-12-15T11:00:00.000Z");
    const match: Match = {
      schema_version: 1,
      match_id: "00000000-0000-4000-8000-000000000812",
      canonical_match_id: "00000000-0000-4000-8000-000000000812",
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000302",
      away_team_id: "00000000-0000-4000-8000-000000000303",
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: kickoff,
      prediction_closed_at: kickoff,
      period_anchor_at: kickoff,
      match_status: MatchStatus.Live,
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      live_observed_since: null,
      actual_kickoff_at: kickoff,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matches.insert(match);
    await applyMatchPollSchedule(repo, match, { primary_failure: "http_error", provider: "bsd" }, NOW, async ({ match: current }) => current);
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.live_observed_since ?? null).toBeNull();
    expect(stored?.last_request_at instanceof Date).toBe(true);
    const freshness = computeFreshness({
      in_progress: true,
      last_valid_observed_at: null,
      server_now: new Date(kickoff.getTime() + 185_000),
      freshness_since: stored?.actual_kickoff_at ?? stored?.kickoff_at ?? NOW,
    });
    expect(freshness.freshness_since).toBe(kickoff.toISOString());
    expect(freshness.show_delayed_notice).toBe(true);
  });

  it("90 秒窗口内两个源各两次超时只隔离 60 秒，窗口外的超时不计数", () => {
    const hang = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 100_000), timeout: true, result_class: "P_TIMEOUT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 20_000), timeout: true, result_class: "P_TIMEOUT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true, result_class: "unknown" },
      { node: "B", source: "fd", at: new Date(NOW.getTime() - 15_000), timeout: true, result_class: "COLLECTOR_TIMEOUT" },
      { node: "B", source: "fd", at: new Date(NOW.getTime() - 5_000), timeout: true, result_class: "COLLECTOR_TIMEOUT" },
    ], NOW);
    expect(hang.pauseSource).toHaveLength(2);
    expect(hang.isolateNode).toEqual([{ node: "B", until: new Date(NOW.getTime() + 60_000) }]);
  });

  it("有健康节点时恰好一个任务进入试用节点，过期回调不改健康", async () => {
    let nowMs = NOW.getTime();
    const trialUntil = new Date(nowMs + 45_000);
    const health: NodeHealth[] = [
      {
        node: "B", state: "isolated", failure_count: 3, healthy_since: null, blocked_until: null,
        trial_id: "trial-1", last_success: null, observed_at: NOW, trial_lease_until: null, trial_lease_owner: null,
      },
      {
        node: "C", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: NOW, observed_at: NOW,
      },
    ];
    let acquires = 0;
    const settled: Array<{ ok: boolean; now: Date; applied: boolean }> = [];
    const route: RouteState = {
      config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW,
      lease_owner: "ops", lease_until: new Date(nowMs + 60_000), drill_state: null,
    };
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => route,
      listHealthAll: async () => health,
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(nowMs) }],
      acquireTrialLease: async () => {
        acquires += 1;
        if (acquires === 1) {
          health[0] = { ...health[0]!, trial_lease_until: trialUntil, trial_lease_owner: "holder" };
          return true;
        }
        return false;
      },
      settleTrial: async (_node: string, _trialId: string, _owner: string, ok: boolean, _emergency: boolean, at: Date) => {
        const applied = health[0]?.trial_lease_until instanceof Date && at.getTime() < health[0].trial_lease_until.getTime();
        settled.push({ ok, now: at, applied });
        if (applied && ok) health[0] = { ...health[0]!, state: "healthy", trial_id: null };
        return applied;
      },
      claimCValidation: async () => false,
    };
    const selector = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => new Date(nowMs) });
    expect(await selector.selectNode("bsd", "fixtures")).toBe("B");
    expect(await selector.selectNode("bsd", "fixtures")).toBe("C");
    nowMs = trialUntil.getTime() + 1_000;
    await selector.releaseDispatch("B", true, "trial-1");
    expect(settled).toEqual([expect.objectContaining({ ok: true, applied: false })]);
    expect(health[0]?.state).toBe("isolated");
    expect(health[0]?.trial_id).toBe("trial-1");
  });

  it("C 验证把原任务交给 C，不复制赛季请求，也不把 fd 送去验证", async () => {
    const claims: string[] = [];
    const nowMs = NOW.getTime();
    const health: NodeHealth[] = [
      {
        node: "B", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: NOW, observed_at: NOW,
      },
      {
        node: "C", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: null, observed_at: NOW,
      },
    ];
    const route: RouteState = {
      config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW,
      lease_owner: "ops", lease_until: new Date(nowMs + 60_000), drill_state: null,
    };
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => route,
      listHealthAll: async () => health,
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(nowMs) }],
      claimCValidation: async (provider: string) => {
        claims.push(provider);
        return provider === "bsd";
      },
    };
    const selector = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    expect(await selector.selectNode("bsd", "fixtures")).toBe("C");
    expect(await selector.selectNode("fd", "fixtures")).toBe("B");
    expect(await selector.selectNode("bsd", "teams")).toBe("B");
    expect(claims).toEqual(["bsd"]);
  });

  it("剩余不足 12 秒时选路直接返回空，不把任务交给健康节点", async () => {
    const nowMs = NOW.getTime();
    const health: NodeHealth[] = [
      {
        node: "B", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: NOW, observed_at: NOW,
      },
      {
        node: "C", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: NOW, observed_at: NOW,
      },
    ];
    const route: RouteState = {
      config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW,
      lease_owner: "ops", lease_until: new Date(nowMs + 60_000), drill_state: null,
    };
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => route,
      listHealthAll: async () => health,
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(nowMs) }],
      claimCValidation: async () => false,
    };
    const selector = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    expect(await selector.selectNode("bsd", "live", { taskRemainingMs: 11_000 })).toBeNull();
    expect(await selector.selectNode("wikidata", "fixtures", { taskRemainingMs: 39_000 })).toBeNull();
    expect(await selector.selectNode("bsd", "fixtures", { taskRemainingMs: 20_000 })).not.toBeNull();
  });

  it("慢速模式在 probe_failures 次失败后进入隔离", () => {
    let health: NodeHealth = {
      node: "B", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
      trial_id: null, last_success: NOW, observed_at: NOW,
      slow_mode: true, slow_trial_ok: true, slow_success_count: 2, slow_task_verified: true,
    };
    for (let i = 0; i < OPS_CONFIG_DEFAULTS.probe_failures; i += 1) {
      health = applyProbeOutcome({ health, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    }
    expect(health.state).toBe("isolated");
    expect(health.failure_count).toBe(OPS_CONFIG_DEFAULTS.probe_failures);
    expect(health.slow_mode).toBe(true);
    expect(health.slow_success_count).toBe(0);
    expect(health.slow_task_verified).toBe(false);
    expect(shouldExitSlowMode(health)).toBe(false);
  });

  it("慢速模式领取真实任务，三次常规成功加真实任务后退出", async () => {
    const health: NodeHealth = {
      node: "B", state: "suspect", failure_count: 1, healthy_since: null, blocked_until: null,
      trial_id: null, last_success: null, observed_at: NOW,
      slow_mode: true, slow_trial_ok: true, slow_success_count: 0, slow_task_verified: false,
    };
    const slowRead = applyProbeOutcome({
      health, success: true, slow: true, now: NOW, config: OPS_CONFIG_DEFAULTS,
    });
    expect(slowRead.state).toBe("suspect");
    expect(slowRead.slow_mode).toBe(true);
    expect(slowRead.slow_success_count ?? 0).toBe(0);
    let held: string | null = null;
    const verified: string[] = [];
    const leaseSpans: number[] = [];
    const route: RouteState = {
      config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW,
      lease_owner: "ops", lease_until: new Date(NOW.getTime() + 60_000), drill_state: null,
    };
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => route,
      listHealthAll: async () => [health],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
      acquireSlowLease: async (_node: string, owner: string, until: Date, at: Date) => {
        leaseSpans.push(until.getTime() - at.getTime());
        if (held !== null) return false;
        held = owner;
        return true;
      },
      releaseSlowLease: async (_node: string, owner: string) => {
        if (held === owner) held = null;
      },
      markSlowTaskVerified: async (_node: string, owner: string) => {
        verified.push(owner);
        health.slow_task_verified = true;
      },
    };
    const left = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    const right = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    const liveDispatch = { trialId: null as string | null };
    const otherDispatch = { trialId: null as string | null };
    expect(await left.selectNode("bsd", "live", { dispatch: liveDispatch })).toBe("B");
    expect(liveDispatch.trialId).toEqual(expect.any(String));
    expect(await right.selectNode("bsd", "live", { dispatch: otherDispatch })).toBeNull();
    expect(otherDispatch.trialId).toBeNull();
    await right.releaseDispatch("B", true, null);
    expect(verified).toEqual([]);
    expect(health.slow_task_verified).toBe(false);
    await left.releaseDispatch("B", true, liveDispatch.trialId);
    expect(verified).toEqual([liveDispatch.trialId]);
    expect(health.slow_task_verified).toBe(true);
    expect(leaseSpans[0]).toBe(Math.min(25_000, 45_000));
    const ordinary = { trialId: null as string | null };
    expect(selectRouteNode({
      route, nodes: [{ node: "B", health }], now: NOW, job: "fixtures",
    }).node).toBeNull();
    expect(await left.selectNode("bsd", "fixtures", { dispatch: ordinary })).toBe("B");
    expect(ordinary.trialId).toEqual(expect.any(String));
    await left.releaseDispatch("B", true, ordinary.trialId);
    let exited = health;
    for (let i = 0; i < 3; i += 1) {
      exited = applyProbeOutcome({ health: exited, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
      if (i < 2) expect(exited.slow_mode).toBe(true);
    }
    expect(exited.state).toBe("healthy");
    expect(exited.slow_success_count).toBe(0);
    expect(exited.slow_mode).toBe(false);
    expect(shouldExitSlowMode({ state: "healthy", slow_success_count: 3, slow_task_verified: true })).toBe(true);
    expect(shouldExitSlowMode({ state: "suspect", slow_success_count: 3, slow_task_verified: true })).toBe(false);
  });

  it("两个进程抢同一个 trial_id 只有一个成功", async () => {
    const owners: string[] = [];
    const spans: number[] = [];
    const health: NodeHealth[] = [
      {
        node: "B", state: "isolated", failure_count: 3, healthy_since: null, blocked_until: null,
        trial_id: "trial-1", last_success: null, observed_at: NOW,
      },
      {
        node: "C", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: NOW, observed_at: NOW,
      },
    ];
    const route: RouteState = {
      config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW,
      lease_owner: "ops", lease_until: new Date(NOW.getTime() + 60_000), drill_state: null,
    };
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => route,
      listHealthAll: async () => health,
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
      acquireTrialLease: async (_node: string, _trialId: string, owner: string, until: Date, at: Date) => {
        owners.push(owner);
        spans.push(until.getTime() - at.getTime());
        return owners.length === 1;
      },
    };
    const left = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    const right = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    const results = await Promise.all([
      left.selectNode("bsd", "fixtures"),
      right.selectNode("bsd", "fixtures"),
    ]);
    expect(results.filter((node) => node === "B")).toHaveLength(1);
    expect(results.filter((node) => node === "C")).toHaveLength(1);
    expect(owners).toHaveLength(2);
    expect(new Set(owners).size).toBe(2);
    expect(owners.every((owner) => /^[0-9a-f-]{36}$/i.test(owner))).toBe(true);
    expect(spans.every((span) => span === Math.max(45_000, 25_000 + 5_000))).toBe(true);
  });

  it("非假死尝试打断两次超时的连续性", () => {
    const broken = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 30_000), timeout: true, result_class: "COLLECTOR_TIMEOUT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 20_000), timeout: false, result_class: "ok" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true, result_class: "P_TIMEOUT" },
    ], NOW);
    expect(broken.pauseSource).toEqual([]);
    expect(broken.isolateNode).toEqual([]);
    const wrongClass = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 30_000), timeout: true, result_class: "P_TIMEOUT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 15_000), timeout: true, result_class: "P_RATE_LIMIT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 5_000), timeout: true, result_class: "unknown" },
    ], NOW);
    expect(wrongClass.pauseSource).toEqual([]);
    const stillHung = evaluateBusinessTimeouts([
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 40_000), timeout: false, result_class: "ok" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 20_000), timeout: true, result_class: "P_TIMEOUT" },
      { node: "B", source: "bsd", at: new Date(NOW.getTime() - 10_000), timeout: true, result_class: "unknown" },
    ], NOW);
    expect(stillHung.pauseSource).toHaveLength(1);
  });

  it("无关任务结束不会结算同节点的 C 验证", async () => {
    const marked: string[] = [];
    const nowMs = NOW.getTime();
    const health: NodeHealth[] = [
      {
        node: "B", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: NOW, observed_at: NOW,
      },
      {
        node: "C", state: "healthy", failure_count: 0, healthy_since: NOW, blocked_until: null,
        trial_id: null, last_success: null, observed_at: NOW,
      },
    ];
    const route: RouteState = {
      config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW,
      lease_owner: "ops", lease_until: new Date(nowMs + 60_000), drill_state: null,
    };
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => route,
      listHealthAll: async () => health,
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(nowMs) }],
      claimCValidation: async () => true,
      markCValidationSuccess: async (provider: string) => {
        marked.push(provider);
      },
    };
    const selector = new LocalRouteSelector(store as unknown as OpsStore, {}, { now: () => NOW });
    const validation = { trialId: null as string | null };
    const unrelated = { trialId: null as string | null };
    expect(await selector.selectNode("bsd", "fixtures", { dispatch: validation })).toBe("C");
    expect(validation.trialId).toEqual(expect.any(String));
    expect(await selector.selectNode("fd", "fixtures", { dispatch: unrelated })).toBe("B");
    await selector.releaseDispatch("C", true, unrelated.trialId);
    await selector.releaseDispatch("C", true, null);
    expect(marked).toEqual([]);
    await selector.releaseDispatch("C", true, validation.trialId);
    expect(marked).toEqual(["bsd"]);
  });


  it("[R4-16] 中间成功打断连续两次超时的假死判定", () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const at = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    const base = { node: "B" as const, source: "bsd", result_class: "P_TIMEOUT" };
    const decision = evaluateBusinessTimeouts([
      { ...base, at: at(30), timeout: true, attempt_id: "a1" },
      { ...base, at: at(20), timeout: false, attempt_id: "a2", result_class: "collected" },
      { ...base, at: at(10), timeout: true, attempt_id: "a3" },
    ], now);
    expect(decision.pauseSource).toEqual([]);
    expect(decision.isolateNode).toEqual([]);
  });

  it("[R4-04/R4-06/R4-12/R4-14] 贯穿 Registry→RouteSelector→RemoteCollectorClient 验证 B/C 密钥交叉约束、改派减量预留与错误响应按响应时钟冷却", async () => {
    let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const route: RouteState = {
      config_version: 1,
      epoch: 1,
      active_node: "B",
      mode: "auto",
      switched_at: new Date(nowMs),
      lease_owner: "ops",
      lease_until: new Date(nowMs + 60_000),
      drill_state: null,
    };
    const healthRows: Array<NodeHealth & { scope?: string }> = [
      { node: "B", scope: "node", state: "isolated", failure_count: 3, healthy_since: null, blocked_until: null, trial_id: "trial-e2e", last_success: null, observed_at: new Date(nowMs) },
      { node: "C", scope: "node", state: "healthy", failure_count: 0, healthy_since: new Date(nowMs), blocked_until: null, trial_id: null, last_success: new Date(nowMs), observed_at: new Date(nowMs) },
      { node: "B", scope: "key:fd#1", state: "disabled", failure_count: 1, healthy_since: null, blocked_until: null, trial_id: null, last_success: null, observed_at: new Date(nowMs) },
      { node: "B", scope: "key:fd#2", state: "healthy", failure_count: 0, healthy_since: new Date(nowMs), blocked_until: null, trial_id: null, last_success: new Date(nowMs), observed_at: new Date(nowMs) },
      { node: "C", scope: "key:fd#1", state: "healthy", failure_count: 0, healthy_since: new Date(nowMs), blocked_until: null, trial_id: null, last_success: new Date(nowMs), observed_at: new Date(nowMs) },
      { node: "C", scope: "key:fd#2", state: "config_mismatch", failure_count: 1, healthy_since: null, blocked_until: null, trial_id: null, last_success: null, observed_at: new Date(nowMs) },
    ];
    const trials: Array<{ ok: boolean; emergency: boolean }> = [];
    const selectorStore = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: new Date(nowMs) }),
      getRoute: async () => route,
      listHealthAll: async () => healthRows,
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(nowMs) }],
      getKeyBindings: async () => [
        { key_ref: "fd#1", active: true, expected_fingerprint: "fp1" },
        { key_ref: "fd#2", active: true, expected_fingerprint: "fp2" },
      ],
      acquireTrialLease: async () => true,
      settleTrial: async (_n: string, _id: string, _o: string, ok: boolean, emergency: boolean) => {
        trials.push({ ok, emergency });
        return true;
      },
      releaseTrial: async () => true,
    } as unknown as OpsStore;
    const fdRemoteSource = {
      source_id: "fd" as const,
      provider: Provider.FootballData,
      adapter: "football_data" as const,
      remote: true,
      base_url: "https://api.football-data.org/v4",
      api_key: "",
      api_keys: [
        { key_id: "fd#1", api_key: "", env_name: "FD_1", max_per_minute: 30, approved_fingerprint: "fp1" },
        { key_id: "fd#2", api_key: "", env_name: "FD_2", max_per_minute: 30, approved_fingerprint: "fp2" },
      ],
      auth: { header: "X-Auth-Token", scheme: "raw" },
      max_per_minute: 60,
      daily_cap: 100,
      hourly_cap: null,
      monthly_cap: null,
      day_boundary: "utc" as const,
      pool_strategy: "failover" as const,
      leagues: [{
        league_id: "premier_league" as const,
        source_league_ref: "PL",
        season_ref: "2026",
        roles: { schedule: "primary" as const, kickoff: "primary" as const, live: "primary" as const, result: "primary" as const, reconcile: "reconcile" as const },
      }],
    } as unknown as ProviderSource;
    const sourcesCfg: ProviderSourcesConfig = {
      remote: true,
      sources: [fdRemoteSource],
      sync_profile: "test",
      sync_leagues: new Set(["premier_league"]),
    };
    const selector = new LocalRouteSelector(selectorStore, {}, {
      now: () => new Date(nowMs),
      keyRefsByProvider: { fd: ["fd#1", "fd#2"] },
    });
    const usageStore = new InMemoryProviderUsageStore();
    const budget = new ProviderBudget(sourcesCfg.sources, usageStore);
    const keyStore = new InMemoryProviderKeyStateStore();
    // 让 C 唯一的 key fd#1 在当前分钟只剩 2 次余量（B 的 fd#2 有 30 次余量）。
    for (let i = 0; i < 28; i += 1) {
      await budget.acquire("fd", SyncJobType.FutureSchedule, new Date(nowMs), "fd#1");
    }

    const envelopes: Array<{ node: string; keyRef: string | null; maxCalls: number }> = [];
    const remoteClient = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      now: () => new Date(nowMs),
      selectRoute: (p, j, o) => selector.selectRoute(p, j, o),
      onDispatchSettled: (node, tok, outcome) => selector.releaseDispatch(node, outcome ?? "success", tok),
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        envelopes.push({ node: body.node, keyRef: body.key_ref, maxCalls: body.max_calls });
        if (body.node === "B") {
          throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        }
        nowMs += 20_000; // 第 20 秒在 C 上完成，且 fd#1 返回 429 但上游未知或先返回成功
        return new Response(JSON.stringify({
          protocol: 1,
          request_id: body.request_id,
          attempt_id: body.attempt_id,
          node: "C",
          provider: body.provider,
          ok: true,
          execution: "complete",
          calls: 1,
          observed_at: new Date(nowMs).toISOString(),
          elapsed_ms: 10,
          upstream_ms: 5,
          complete: true,
          data: [],
          error: null,
          next_cursor: null,
          rate_limit: null,
          cache_status: "miss",
        }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const registry = new ProviderRegistry({
      config: sourcesCfg,
      budget,
      keyStateStore: keyStore,
      remoteClient,
      now: () => new Date(nowMs),
      minimumGapMs: 0,
    });
    await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    });
    // R4-12 + R4-06：首派 B 仅用 fd#2 (maxCalls=10)，ECONNREFUSED 后 B 试用先计 failure；改派 C 仅用 fd#1 且剩余 2 次仍按 max_calls=2 预留，C(miss) 成功。
    expect(envelopes).toEqual([
      { node: "B", keyRef: "fd#2", maxCalls: 10 },
      { node: "C", keyRef: "fd#1", maxCalls: 2 },
    ]);
    expect(trials).toEqual([{ ok: false, emergency: false }]);
    // C 上 fd#1 只用了 1 次，剩余 9/10 + 1 未用部分释放后：fd#1 当分钟总用量为 28 + 1 = 29（不是 30）。
    expect(await budget.usageForKey("fd", new Date(nowMs), "fd#1")).toBe(29);
  });

  it("[R4-07] C 验证使用带过期租约的 token：失败可重试、迟到成功绝不清除 manual_state='disabled'", async () => {
    const nowMs = NOW.getTime();
    let row = {
      node: "C" as const,
      scope: "source:bsd",
      state: "unknown",
      manual_state: null as string | null,
      manual_blocked_until: null as Date | null,
      blocked_until: null as Date | null,
      last_success: null as Date | null,
      observed_at: new Date(nowMs),
      c_validation_due: true,
      c_validation_claimed_at: null as Date | null,
      c_validation_token: null as string | null,
      c_validation_lease_until: null as Date | null,
      seq: 1,
    };
    const fakeQuery = (async (sql: string, params?: unknown[]) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("SET c_validation_due = false, c_validation_claimed_at")) {
        const at = params![2] as Date;
        if (row.state === "disabled" || row.manual_state === "disabled") return { rows: [] };
        const canClaim = (row.c_validation_due && (!row.c_validation_lease_until || row.c_validation_lease_until <= at))
          || (row.c_validation_token !== null && row.c_validation_lease_until !== null && row.c_validation_lease_until <= at);
        if (!canClaim) return { rows: [] };
        row = {
          ...row,
          c_validation_due: false,
          c_validation_claimed_at: at,
          c_validation_token: String(params![3]),
          c_validation_lease_until: params![4] as Date,
          seq: row.seq + 1,
        };
        return { rows: [{ c_validation_token: row.c_validation_token }] };
      }
      if (s.includes("SET c_validation_due = true, c_validation_token = NULL")) {
        if (row.c_validation_token !== params![1]) return { rows: [] };
        row = { ...row, c_validation_due: true, c_validation_token: null, c_validation_lease_until: null, seq: row.seq + 1 };
        return { rows: [{ node: "C" }] };
      }
      if (s.includes("SET last_success = $2, c_validation_token = NULL")) {
        const at = params![1] as Date;
        if (row.c_validation_token !== params![2] || row.c_validation_lease_until === null || row.c_validation_lease_until <= at) {
          return { rows: [] };
        }
        // 只写 last_success 与清理 token，绝不改 manual_state / state。
        row = { ...row, last_success: at, c_validation_token: null, c_validation_lease_until: null, c_validation_due: false, seq: row.seq + 1 };
        return { rows: [{ node: "C" }] };
      }
      return { rows: [] };
    }) as unknown as PostgresQueryFn;
    const store = new OpsStore(fakeQuery, "public", "ns");
    const tok1 = await store.claimCValidation("bsd", new Date(nowMs), new Date(nowMs - 86_400_000));
    expect(tok1).toBeTruthy();
    expect(await store.claimCValidation("bsd", new Date(nowMs + 10_000), new Date(nowMs - 86_400_000))).toBeNull();
    // 首次未派发/失败释放后，下一个到期任务立即重试拿到新 token。
    expect(await store.releaseCValidation("bsd", tok1!, new Date(nowMs + 11_000))).toBe(true);
    const tok2 = await store.claimCValidation("bsd", new Date(nowMs + 12_000), new Date(nowMs - 86_400_000));
    expect(tok2).toBeTruthy();
    expect(tok2).not.toBe(tok1);
    // 在途期间管理员人工禁用该源：迟到成功仅更新 last_success，绝不解除 manual_state='disabled'。
    row = { ...row, state: "disabled", manual_state: "disabled", manual_blocked_until: new Date(nowMs + 3600_000) };
    expect(await store.markCValidationSuccess("bsd", new Date(nowMs + 15_000), tok2)).toBe(true);
    expect(row.manual_state).toBe("disabled");
    expect(row.state).toBe("disabled");
  });

  it("[R4-16] 从 RemoteCollectorClient 注入两次 504 started 触发隔离，两次 N_INVALID_ENVELOPE 与中间成功均不触发", async () => {
    const baseMs = NOW.getTime();
    let clockMs = baseMs;
    const recorded: Array<{
      attempt_id: string;
      node: "B" | "C";
      provider: string;
      finished_at: Date;
      result_class: string;
      execution: string | null;
      end_reason: string | null;
      timed_out: boolean;
    }> = [];
    let attemptSeq = 0;
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000999",
      queryHash: () => "q-hang",
      recordStart: async (reqItem: CollectorRequest): Promise<CollectorTaskHandle> => {
        attemptSeq += 1;
        return {
          request_id: reqItem.request_id,
          batch_id: "00000000-0000-4000-8000-000000000999",
          start_page: 1,
          ordinal: attemptSeq,
          attempt_id: reqItem.attempt_id,
        };
      },
      markPageInFlight: async () => undefined,
      recordFinish: async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => {
        const resultClass = input.ok && input.complete
          ? "collected"
          : input.execution === "unknown"
            ? "unknown"
            : "failed";
        recorded.push({
          attempt_id: input.handle.attempt_id,
          node: "B",
          provider: input.endReason === "COLLECTOR_TIMEOUT" ? "fd" : input.resultPayload ? "5d" : input.endReason === "N_INVALID_ENVELOPE" ? "of" : "bsd",
          finished_at: input.now ?? new Date(clockMs),
          result_class: resultClass,
          execution: input.execution,
          end_reason: input.endReason ?? null,
          timed_out: input.timedOut === true,
        });
        return input.ok ? "collected" as const : input.deferred ? "deferred" as const : "failed" as const;
      },
    } as unknown as CollectorLedger;

    const makeClient = (responder: (req: CollectorRequest) => Response) => new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      now: () => new Date(clockMs),
      ledger,
      fetchImpl: (async (_u: string, init?: RequestInit) => responder(JSON.parse(String(init?.body)) as CollectorRequest)) as unknown as typeof fetch,
    });
    const runWith = async (provider: "bsd" | "fd" | "of" | "5d", responder: (req: CollectorRequest) => Response, expectThrow: boolean) => {
      const req = buildCollectorRequest({
        node: "B", provider, keyRef: `${provider}#1`, job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
      });
      // 用 provider 映射写回真实 recorded.provider，避免闭包歧义
      const p = makeClient(responder).collect("B", "/internal/v1/fixtures", req, 25_000);
      if (expectThrow) await p.catch(() => undefined);
      else await p;
      recorded[recorded.length - 1]!.provider = provider;
    };

    const errJson = (body: CollectorRequest, code: string) => JSON.stringify({
      protocol: 1, request_id: body.request_id, attempt_id: body.attempt_id, node: "B", provider: body.provider,
      ok: false, execution: "started", calls: 1, observed_at: new Date(clockMs).toISOString(), elapsed_ms: 5000, upstream_ms: 5000,
      complete: false, data: null, error: { code, stage: "upstream", upstream_status: 504, retry_after_ms: null },
      next_cursor: null, rate_limit: null, cache_status: null,
    });
    const okJson = (body: CollectorRequest) => JSON.stringify({
      protocol: 1, request_id: body.request_id, attempt_id: body.attempt_id, node: "B", provider: body.provider,
      ok: true, execution: "complete", calls: 1, observed_at: new Date(clockMs).toISOString(), elapsed_ms: 50, upstream_ms: 40,
      complete: true, data: [], error: null, next_cursor: null, rate_limit: null, cache_status: "fresh",
    });

    // bsd 两次 504 P_TIMEOUT execution="started" + fd 两次 504 COLLECTOR_TIMEOUT -> 触发隔离 B
    clockMs = baseMs + 10_000;
    await runWith("bsd", (b) => new Response(errJson(b, "P_TIMEOUT"), { status: 504 }), true);
    clockMs = baseMs + 20_000;
    await runWith("bsd", (b) => new Response(errJson(b, "P_TIMEOUT"), { status: 504 }), true);
    clockMs = baseMs + 25_000;
    await runWith("fd", (b) => new Response(errJson(b, "COLLECTOR_TIMEOUT"), { status: 504 }), true);
    clockMs = baseMs + 30_000;
    await runWith("fd", (b) => new Response(errJson(b, "COLLECTOR_TIMEOUT"), { status: 504 }), true);
    // of 两次非法信封 -> 不触发
    clockMs = baseMs + 35_000;
    await runWith("of", () => new Response("<html>bad</html>", { status: 502 }), true);
    clockMs = baseMs + 40_000;
    await runWith("of", () => new Response("<html>bad</html>", { status: 502 }), true);
    // 5d 超时 -> 成功 -> 超时 -> 不触发
    clockMs = baseMs + 45_000;
    await runWith("5d", (b) => new Response(errJson(b, "P_TIMEOUT"), { status: 504 }), true);
    clockMs = baseMs + 50_000;
    await runWith("5d", (b) => new Response(okJson(b), { status: 200 }), false);
    clockMs = baseMs + 55_000;
    await runWith("5d", (b) => new Response(errJson(b, "P_TIMEOUT"), { status: 504 }), true);

    const pausedSources: string[] = [];
    const isolatedNodes: string[] = [];
    const daemonStore = {
      listRecentAttemptOutcomes: async () => recorded,
      listHealthAll: async () => [],
      applyBusinessTimeoutPause: async (input: { source: string }) => { pausedSources.push(input.source); return true; },
      applyBusinessTimeoutIsolate: async (input: { node: string }) => { isolatedNodes.push(input.node); return true; },
      createEventWithDeliveries: async () => ({}),
    } as unknown as OpsStore;
    const daemon = new OpsDaemon({ store: daemonStore, env: {}, now: () => new Date(baseMs + 60_000) });
    await (daemon as unknown as { evaluateBusinessTimeouts(at: Date): Promise<void> }).evaluateBusinessTimeouts(new Date(baseMs + 60_000));
    expect(pausedSources.sort()).toEqual(["bsd", "fd"]);
    expect(isolatedNodes).toEqual(["B"]);
  });

  it("[R4-17/R4-22] runDeliveryOnce 逐条领取并按发送完成时刻算重试；runAgeScan 全量分页且 delayed<->critical 不发恢复", async () => {
    // 1) R4-17：claimDeliveries(..., 1) 逐条领取、恢复后旧故障停止重试、失败重试按发送完成时刻计算 next_at。
    const claimedLimits: number[] = [];
    const finishes: Array<{ status: string; next_at?: Date; lease_token: string }> = [];
    let nowMs = NOW.getTime();
    let deliverCount = 0;
    const deliveries = [
      {
        event_id: "evt-fail", phase_seq: 1, channel: "email" as const, delivery_id: "del-1", destination_ref: "ops@example.com",
        status: "leased" as const, lease_owner: "d1", lease_until: new Date(nowMs + 30_000), lease_token: "ltok-1",
        next_at: NOW, tries: 0, accepted_at: null, redacted_error: null,
      },
      {
        event_id: "evt-recovered", phase_seq: 1, channel: "email" as const, delivery_id: "del-2", destination_ref: "ops@example.com",
        status: "leased" as const, lease_owner: "d1", lease_until: new Date(nowMs + 30_000), lease_token: "ltok-2",
        next_at: NOW, tries: 1, accepted_at: null, redacted_error: null,
      },
    ];
    const deliveryStore = {
      claimDeliveries: async (_owner: string, _now: Date, limit: number) => {
        claimedLimits.push(limit);
        const next = deliveries.shift();
        return next ? [next] : [];
      },
      recheckDeliveryBeforeSend: async (input: { event_id: string; phase_seq: number }) => {
        if (input.event_id === "evt-recovered") {
          return {
            ok: false,
            reason: "superseded_by_recovery",
            event: {
              event_id: "evt-recovered", kind: "data_delayed", target: "m2", phase: "recovered",
              phase_seq: 2, severity: "warning", opened_at: NOW, resolved_at: NOW, summary: {},
            },
          };
        }
        return {
          ok: true,
          event: {
            event_id: "evt-fail", kind: "node_isolated", target: "B", phase: "isolated",
            phase_seq: 1, severity: "error", opened_at: NOW, resolved_at: null, summary: { node: "B", reason: "probe_failures" },
          },
        };
      },
      getEvent: async () => ({
        event_id: "evt-fail", kind: "node_isolated", target: "B", phase: "isolated",
        phase_seq: 1, severity: "error", opened_at: NOW, resolved_at: null, summary: {},
      }),
      finishDelivery: async (input: { status: string; next_at?: Date; lease_token: string }) => {
        finishes.push(input);
        return true;
      },
    } as unknown as OpsStore;
    const delDaemon = new OpsDaemon({
      store: deliveryStore,
      env: {},
      now: () => new Date(nowMs),
      instanceId: "d1",
      sendEmail: async () => {
        deliverCount += 1;
        nowMs += 8_000; // 模拟单渠道 8 秒慢发送失败
        throw new Error("smtp temporary error");
      },
    });
    await delDaemon.runDeliveryOnce();
    expect(claimedLimits.every((l) => l === 1)).toBe(true);
    expect(deliverCount).toBe(1);
    expect(finishes[0]?.status).toBe("failed");
    expect(finishes[0]?.lease_token).toBe("ltok-1");
    // 第一次重试延迟 30s，基准必须是发送完成时刻 (NOW + 8_000) -> NOW + 38_000。
    expect(finishes[0]?.next_at?.getTime()).toBe(NOW.getTime() + 38_000);
    expect(finishes[1]?.status).toBe("exhausted");

    // 2) R4-22：501 场直播分页扫描（500 + 1）、delayed->critical->delayed->fresh 仅恢复发 1 次、完赛离开 live 以 closeEvent 关闭。
    const matches501 = Array.from({ length: 501 }, (_, idx) => ({
      _id: `doc-${String(idx + 1).padStart(4, "0")}`,
      match_id: `match-${String(idx + 1).padStart(4, "0")}`,
      last_valid_observed_at: idx === 500 ? new Date(NOW.getTime() - 200_000) : NOW,
      freshness_since: NOW,
    }));
    const openEvents = new Map<string, { event_id: string; kind: string; target: string; phase: string; phase_seq: number; severity: string; resolved_at: Date | null }>();
    const recoveryCalls: string[] = [];
    const closeCalls: Array<{ target: string; phase: string; reason: unknown }> = [];
    let scanNow = NOW;
    const ageStore = {
      listLiveMatchesPage: async (afterId: string | null, limit: number) => {
        const start = afterId === null ? 0 : matches501.findIndex((m) => m._id === afterId) + 1;
        return matches501.slice(start, start + limit);
      },
      createEventWithDeliveries: async (input: { kind: string; target: string; phase: string; severity: string }) => {
        const key = `${input.kind}|${input.target}`;
        const prev = openEvents.get(key);
        const nextSeq = prev ? prev.phase_seq + 1 : 1;
        const evt = { event_id: prev?.event_id ?? `e-${input.target}`, kind: input.kind, target: input.target, phase: input.phase, phase_seq: nextSeq, severity: input.severity, resolved_at: null };
        openEvents.set(key, evt);
        return evt;
      },
      resolveEvent: async (kind: string, target: string) => {
        const key = `${kind}|${target}`;
        if (!openEvents.has(key)) return null;
        openEvents.delete(key);
        recoveryCalls.push(`${kind}:${target}`);
        return { event_id: `e-${target}`, kind, target, phase: "recovered", phase_seq: 4, severity: "warning", opened_at: NOW, resolved_at: scanNow, summary: {} };
      },
      closeEvent: async (kind: string, target: string, phase: string, summary: Record<string, unknown>) => {
        const key = `${kind}|${target}`;
        if (!openEvents.has(key)) return null;
        openEvents.delete(key);
        closeCalls.push({ target, phase, reason: summary.reason });
        return { event_id: `e-${target}`, kind, target, phase, phase_seq: 2, severity: "warning", opened_at: NOW, resolved_at: scanNow, summary };
      },
      listOpenEventsByKinds: async () => [...openEvents.values()].map((e) => ({ ...e, opened_at: NOW, summary: {} })),
      getMatchStatusesByIds: async () => new Map([["match-0500", "finished"]]),
    } as unknown as OpsStore;
    const ageDaemon = new OpsDaemon({ store: ageStore, env: {}, now: () => scanNow });
    const runScan = (at: Date) => {
      scanNow = at;
      return (ageDaemon as unknown as { runAgeScan(t: Date): Promise<void> }).runAgeScan(at);
    };
    await runScan(NOW); // delayed (age 200s) on match-0501
    expect(openEvents.get("data_delayed|match-0501")?.phase).toBe("delayed");
    expect(recoveryCalls).toEqual([]);
    await runScan(new Date(NOW.getTime() + 120_000)); // critical (age 320s) on match-0501
    expect(openEvents.get("data_delayed|match-0501")?.phase).toBe("critical");
    expect(recoveryCalls).toEqual([]);
    matches501[500]!.last_valid_observed_at = new Date(NOW.getTime() + 120_000 - 210_000);
    await runScan(new Date(NOW.getTime() + 120_000)); // back to delayed (age 210s)
    expect(openEvents.get("data_delayed|match-0501")?.phase).toBe("delayed");
    expect(recoveryCalls).toEqual([]);
    matches501[500]!.last_valid_observed_at = new Date(NOW.getTime() + 120_000);
    await runScan(new Date(NOW.getTime() + 120_000)); // fresh -> 仅发一次恢复
    expect(recoveryCalls).toEqual(["data_delayed:match-0501"]);

    // 开另一条滞后赛事并完赛退出 live：用 closeEvent('closed', match_finished) 收尾，零恢复。
    matches501[499]!.last_valid_observed_at = new Date(NOW.getTime() + 130_000 - 200_000);
    await runScan(new Date(NOW.getTime() + 130_000));
    expect(openEvents.get("data_delayed|match-0500")?.phase).toBe("delayed");
    matches501.splice(499, 1);
    await runScan(new Date(NOW.getTime() + 140_000));
    expect(closeCalls).toEqual([{ target: "match-0500", phase: "closed", reason: "match_finished" }]);
    expect(recoveryCalls).toEqual(["data_delayed:match-0501"]);
  });
});
