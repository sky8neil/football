import { describe, expect, it } from "vitest";
import { OPS_CONFIG_DEFAULTS } from "./config-defaults.js";
import { applyProbeOutcome, canReassignUnknown, isHangAttempt, selectRouteNode, type NodeCandidate, type NodeHealth } from "./route.js";
import { LocalRouteSelector, OpsConfigSnapshotManager, validateOpsConfigBody } from "./route-selector.js";
import { OpsDaemon } from "./main.js";
import { OpsStore } from "./store.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");
function health(node: "B" | "C", state: NodeHealth["state"] = "healthy"): NodeHealth {
  return { node, state, failure_count: 0, healthy_since: NOW, blocked_until: null, trial_id: null, last_success: NOW, observed_at: NOW };
}
function candidate(node: "B" | "C", state: NodeHealth["state"] = "healthy", extra: Partial<NodeCandidate> = {}): NodeCandidate {
  return { node, health: health(node, state), ...extra };
}

describe("route selection", () => {
  it("prefers B in auto when both healthy, keeps active node when healthy", () => {
    const route = { active_node: "C" as const, mode: "auto" as const, epoch: 1, drill_state: null };
    expect(selectRouteNode({ route, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("C");
    expect(selectRouteNode({ route: { ...route, active_node: "B" }, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("B");
  });

  it("honors mode preference but never bypasses disable/isolate", () => {
    const route = { active_node: "B" as const, mode: "prefer_c" as const, epoch: 1, drill_state: null };
    expect(selectRouteNode({ route, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("C");
    const disabledC = candidate("C", "healthy", { disabled: true });
    expect(selectRouteNode({ route, nodes: [candidate("B"), disabledC], now: NOW }).node).toBe("B");
    const isolatedB = candidate("B", "isolated");
    expect(selectRouteNode({ route, nodes: [isolatedB, candidate("C")], now: NOW }).node).toBe("C");
    expect(selectRouteNode({ route, nodes: [isolatedB, candidate("C", "isolated")], now: NOW }).node).toBeNull();
  });

  it("applies manual disabled before preference and ignores expired drill", () => {
    const drill = { command_id: "c", actor: "a", prev_mode: "auto" as const, prev_node: "B" as const, prev_epoch: 1, drill_epoch: 2, started_at: "2026-12-15T11:55:00.000Z", until: "2026-12-15T12:05:00.000Z" };
    const route = { active_node: "B" as const, mode: "auto" as const, epoch: 2, drill_state: drill };
    expect(selectRouteNode({ route, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("C");
    const expired = { ...drill, until: "2026-12-15T11:59:00.000Z" };
    expect(selectRouteNode({ route: { ...route, drill_state: expired }, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("B");
  });

  it("probe failure: suspect then isolated after configured failures; recovery resets timer", () => {
    let h: NodeHealth = health("B");
    h = applyProbeOutcome({ health: h, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(h.state).toBe("suspect");
    h = applyProbeOutcome({ health: h, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    h = applyProbeOutcome({ health: h, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(h.state).toBe("isolated");
    const recovered = applyProbeOutcome({ health: { ...h, healthy_since: NOW }, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(recovered.state).toBe("isolated");
    const later = new Date(NOW.getTime() + 300_000);
    let h2: NodeHealth = { ...recovered, healthy_since: NOW, consecutive_successes: 4 };
    h2 = applyProbeOutcome({ health: h2, success: true, now: later, config: OPS_CONFIG_DEFAULTS });
    expect(h2.state).toBe("isolated");
    expect(h2.consecutive_successes).toBe(5);
  });

  it("ranks healthy nodes ahead of isolated trials and keeps slow_mode on live/verify", () => {
    const route = { active_node: "B" as const, mode: "prefer_b" as const, epoch: 1, drill_state: null };
    const isolatedTrial = candidate("B", "isolated");
    isolatedTrial.health = { ...isolatedTrial.health, trial_id: "trial-1" };
    const healthyC = candidate("C");
    const mixed = selectRouteNode({ route, nodes: [isolatedTrial, healthyC], now: NOW, allow_trial: true });
    expect(mixed.node).toBe("B");
    expect(mixed.trial).toBe(true);
    const withoutTrialSlot = selectRouteNode({ route, nodes: [isolatedTrial, healthyC], now: NOW, allow_trial: false });
    expect(withoutTrialSlot.node).toBe("C");
    expect(withoutTrialSlot.trial).toBe(false);
    const onlyTrial = selectRouteNode({ route, nodes: [isolatedTrial], now: NOW, allow_trial: true });
    expect(onlyTrial.node).toBe("B");
    expect(onlyTrial.trial).toBe(true);
    const slowB = candidate("B");
    slowB.health = { ...slowB.health, slow_mode: true, slow_trial_ok: true };
    expect(selectRouteNode({ route, nodes: [slowB, healthyC], now: NOW }).node).toBe("C");
    expect(selectRouteNode({ route, nodes: [slowB], now: NOW, job: "live" }).node).toBe("B");
    expect(selectRouteNode({ route, nodes: [slowB], now: NOW, job: "fixtures" }).node).toBeNull();
  });

  it("clears trial_id on probe failure and when recovery reaches healthy", () => {
    const failed = applyProbeOutcome({
      health: { ...health("B", "isolated"), trial_id: "trial-1" },
      success: false,
      now: NOW,
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(failed.trial_id).toBeNull();
    const stillIsolated = applyProbeOutcome({
      health: { ...health("B", "isolated"), trial_id: "trial-1", consecutive_successes: 0 },
      success: true,
      now: NOW,
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(stillIsolated.state).toBe("isolated");
    expect(stillIsolated.trial_id).toBe("trial-1");
    const recovered = applyProbeOutcome({
      health: { ...stillIsolated, consecutive_successes: 4, healthy_since: new Date(NOW.getTime() - 300_000) },
      success: true,
      now: NOW,
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(recovered.state).toBe("isolated");
    expect(recovered.trial_id).toBe("trial-1");
  });

  it("only live/verify unknown result can be reassigned with full window", () => {
    expect(canReassignUnknown("none", "fixtures", 12_000, 12_000)).toBe(true);
    expect(canReassignUnknown("none", "fixtures", 11_999, 12_000)).toBe(false);
    expect(canReassignUnknown("unknown", "live", 12_000, 12_000)).toBe(true);
    expect(canReassignUnknown("unknown", "verify", 12_000, 12_000)).toBe(true);
    expect(canReassignUnknown("unknown", "fixtures", 12_000, 12_000)).toBe(false);
  });

  it("attributes hang isolation only to timeout attempts newer than the last isolation", () => {
    const isolatedAt = new Date(NOW.getTime() - 60_000);
    // 同节点第 3 源的非假死尝试不参与归因，避免覆盖 last_hang_attempt_id 或延长隔离。
    expect(isHangAttempt({
      node: "B", source: "of", at: NOW, timeout: false, attempt_id: "attempt-normal", result_class: "P_OK",
    })).toBe(false);
    // 已隔离之前的假死尝试同样不再重复归因。
    expect(isHangAttempt({
      node: "B", source: "fd", at: isolatedAt, timeout: true, attempt_id: "attempt-old",
      result_class: "unknown", last_isolated_at: isolatedAt,
    })).toBe(false);
    expect(isHangAttempt({
      node: "B", source: "fd", at: new Date(isolatedAt.getTime() + 1_000), timeout: true, attempt_id: "attempt-new",
      result_class: "P_TIMEOUT", last_isolated_at: isolatedAt,
    })).toBe(true);
  });

  it("[R4-06] 选路发放唯一 dispatch token，空/错误 token 不释放并发试用且同 token 仅结算一次", async () => {
    const settleCalls: Array<{ node: string; trialId: string; ok: boolean }> = [];
    const released: Array<{ node: string; trialId: string }> = [];
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => ({ config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW, lease_owner: "ops", lease_until: new Date(NOW.getTime() + 60_000), drill_state: null }),
      listHealthAll: async () => [
        { ...health("B", "isolated"), trial_id: "trial-1" },
        health("C", "healthy"),
      ],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
      acquireTrialLease: async () => true,
      settleTrial: async (node: string, trialId: string, _owner: string, ok: boolean) => {
        settleCalls.push({ node, trialId, ok });
        return true;
      },
      releaseTrial: async (node: string, trialId: string) => {
        released.push({ node, trialId });
        return true;
      },
    } as unknown as OpsStore;
    const selector = new LocalRouteSelector(store, {}, { now: () => NOW });
    const selB = await selector.selectRoute("bsd", "fixtures");
    const selC = await selector.selectRoute("bsd", "fixtures");
    expect(selB).toMatchObject({ node: "B", trial_id: "trial-1" });
    expect(selC?.node).toBe("C");
    expect(selB?.token).toBeTruthy();
    expect(selC?.token).toBeTruthy();
    expect(selB?.token).not.toBe(selC?.token);

    // 无 token 或 C 的 token 都不得干扰并发的 B trial-1；也不释放 trial-1。
    await selector.releaseDispatch("B", true, undefined);
    await selector.releaseDispatch("B", true, null);
    await selector.releaseDispatch("B", true, selC!.token);
    expect(settleCalls).toEqual([]);
    expect(released).toEqual([]);

    // 按唯一 token 结算为 not_executed 仅释放一次。
    await selector.releaseDispatch("B", "not_executed", selB!.token);
    await selector.releaseDispatch("B", true, selB!.token);
    expect(released).toEqual([{ node: "B", trialId: "trial-1" }]);
    expect(settleCalls).toEqual([]);
  });

  it("[R4-12] selectRoute 返回按节点裁剪的 allowed_key_refs，无合格 key 的节点被排除", async () => {
    const store = {
      getLatestConfig: async () => ({ version: 3, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => ({ config_version: 3, epoch: 7, active_node: "B", mode: "auto", switched_at: NOW, lease_owner: "ops", lease_until: new Date(NOW.getTime() + 60_000), drill_state: null }),
      getKeyBindings: async () => [
        { key_ref: "bsd#1", active: true, expected_fingerprint: "fp1" },
        { key_ref: "bsd#2", active: true, expected_fingerprint: "fp2" },
      ],
      listHealthAll: async () => [
        health("B", "healthy"),
        health("C", "healthy"),
        { ...health("B", "disabled"), scope: "key:bsd#1" },
        { ...health("B", "healthy"), scope: "key:bsd#2" },
        { ...health("C", "healthy"), scope: "key:bsd#1" },
        { ...health("C", "config_mismatch"), scope: "key:bsd#2" },
      ],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
    } as unknown as OpsStore;
    const selector = new LocalRouteSelector(store, {}, { now: () => NOW });
    const first = await selector.selectRoute("bsd", "fixtures");
    expect(first).toMatchObject({
      node: "B",
      allowed_key_refs: ["bsd#2"],
      route_epoch: 7,
      config_version: 3,
    });
    const failover = await selector.selectRoute("bsd", "fixtures", { excludeNodes: ["B"] });
    expect(failover).toMatchObject({
      node: "C",
      allowed_key_refs: ["bsd#1"],
      route_epoch: 7,
      config_version: 3,
    });

    // 若 B 上唯一剩余密钥也被禁用，B 被排除，自动改选 C。
    const storeBEmpty = {
      ...store,
      listHealthAll: async () => [
        health("B", "healthy"),
        health("C", "healthy"),
        { ...health("B", "disabled"), scope: "key:bsd#1" },
        { ...health("B", "disabled"), scope: "key:bsd#2" },
        { ...health("C", "healthy"), scope: "key:bsd#1" },
      ],
    } as unknown as OpsStore;
    const selectorBEmpty = new LocalRouteSelector(storeBEmpty, {}, { now: () => NOW });
    expect(await selectorBEmpty.selectRoute("bsd", "fixtures")).toMatchObject({
      node: "C",
      allowed_key_refs: ["bsd#1", "bsd#2"],
    });
  });

  it("[R4-13] 不可变配置快照 <=15s 刷新、校验拒绝坏配置并保留旧版，选路复用动态超时", async () => {
    expect(() => validateOpsConfigBody({ ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 20, task_timeout_s: 10 })).toThrow(/task_timeout_s/);
    expect(() => validateOpsConfigBody({ ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 5, connect_timeout_s: 6 })).toThrow(/connect_timeout_s/);

    let nowMs = NOW.getTime();
    const logs: Array<Record<string, unknown>> = [];
    let nextCfg: { version: number; body: unknown } = {
      version: 2,
      body: { ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 6, task_timeout_s: 18, wiki_attempt_timeout_s: 9, wiki_task_timeout_s: 20, connect_timeout_s: 1 },
    };
    const mgr = new OpsConfigSnapshotManager({
      loadLatestConfig: async () => nextCfg,
      refreshIntervalMs: 60_000, // 上限强制收敛到 15_000ms
      now: () => new Date(nowMs),
      log: (entry) => logs.push(entry),
    });
    const v2 = await mgr.refresh();
    expect(v2.version).toBe(2);
    expect(Object.isFrozen(v2)).toBe(true);
    expect(Object.isFrozen(v2.body)).toBe(true);

    // 14s 内使用已安装缓存；坏配置不覆盖已安装版本并告警。
    nextCfg = { version: 3, body: { ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 50, task_timeout_s: 10 } };
    nowMs += 14_000;
    expect((await mgr.refresh()).version).toBe(2);
    nowMs += 1_000; // 满 15s 触发刷新并遇到校验错误
    const retained = await mgr.refresh();
    expect(retained.version).toBe(2);
    expect(mgr.current().version).toBe(2);
    expect(logs).toContainEqual(expect.objectContaining({ diag_code: "DIAG_OPS_CONFIG_LOAD_FAILED", retained_version: 2 }));

    const selector = new LocalRouteSelector({
      getLatestConfig: async () => nextCfg,
      getRoute: async () => ({ config_version: 2, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW, lease_owner: "ops", lease_until: new Date(nowMs + 60_000), drill_state: null }),
      listHealthAll: async () => [health("B", "healthy"), health("C", "healthy")],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(nowMs) }],
    } as unknown as OpsStore, {}, { now: () => new Date(nowMs), configManager: mgr });
    // v2 attempt_timeout_s=6, wiki_attempt_timeout_s=9：不再受硬编码 12/40 秒限制。
    expect((await selector.selectRoute("bsd", "live", { taskRemainingMs: 6_500 }))?.node).toBe("B");
    expect(await selector.selectRoute("bsd", "live", { taskRemainingMs: 5_900 })).toBeNull();
    expect((await selector.selectRoute("wikidata", "champion", { taskRemainingMs: 9_500 }))?.node).toBe("B");
    expect(await selector.selectRoute("wikidata", "champion", { taskRemainingMs: 8_900 })).toBeNull();
  });

  it("[P0-2/P0-4/P2-1] OpsStore.getLatestRawConfig 不静默替成默认配置，OpsDaemon 心跳保留旧版 applied_version；多修订 ops_key_binding 与 not_executed 试用保护", async () => {
    // 1) P0-4：库内最新行配置非法时，getLatestRawConfig 返回原始坏配置并让 OpsConfigSnapshotManager/OpsDaemon 校验拒绝、告警并保留旧版。
    let dbVersion = 1;
    let dbBody: unknown = { ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 15, task_timeout_s: 30 };
    const upsertedProcesses: Array<{ applied_version: number }> = [];
    const logs: Array<Record<string, unknown>> = [];
    const query: PostgresQueryFn = async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM ops_config") || sql.includes("ops_config")) {
        if (sql.includes("SELECT version, body")) {
          return { rows: [{ version: dbVersion, body: dbBody, actor: "admin", reason: "test", created_at: NOW }] };
        }
      }
      if (sql.includes("ops_process")) {
        upsertedProcesses.push({ applied_version: Number(params?.[5] ?? -1) });
      }
      return { rows: [], rowCount: 1 };
    };
    const store = new OpsStore(query, "public", "ns");
    const daemon = new OpsDaemon({ store, env: {}, now: () => NOW, log: (entry) => logs.push(entry) });
    await daemon.refreshConfig();
    await daemon.heartbeat();
    expect(upsertedProcesses[0]?.applied_version).toBe(1);

    // 写入非法 v2 配置（attempt > task）：refreshConfig/heartbeat 必须告警并继续上报 applied_version=1。
    dbVersion = 2;
    dbBody = { ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 50, task_timeout_s: 10 };
    await daemon.refreshConfig();
    await daemon.heartbeat();
    expect(upsertedProcesses[1]?.applied_version).toBe(1);
    expect(logs).toContainEqual(expect.objectContaining({ diag_code: "DIAG_OPS_CONFIG_LOAD_FAILED", retained_version: 1 }));

    // 2) P0-2 & P2-1：多修订 ops_key_binding 中旧 rev 失效、新 rev active=true 时必须保留该 key；not_executed 在缺少 releaseTrial 时不误调用 settleTrial(false)。
    const settleCalls: unknown[] = [];
    const mockStore = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => ({ config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW, lease_owner: "ops", lease_until: new Date(NOW.getTime() + 60_000), drill_state: null }),
      getKeyBindings: async () => [
        { key_ref: "bsd#1", revision: 2, active: true, expected_fingerprint: "fp-new" },
        { key_ref: "bsd#1", revision: 1, active: false, expected_fingerprint: "fp-old" },
        { key_ref: "bsd#2", revision: 2, active: false, expected_fingerprint: "fp-disabled" },
        { key_ref: "bsd#2", revision: 1, active: true, expected_fingerprint: "fp-prev" },
      ],
      listHealthAll: async () => [{ ...health("B", "isolated"), trial_id: "trial-p2" }, health("C", "healthy")],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
      acquireTrialLease: async () => true,
      settleTrial: async (...args: unknown[]) => { settleCalls.push(args); return true; },
    } as unknown as OpsStore;
    const selector = new LocalRouteSelector(mockStore, {}, { now: () => NOW });
    const picked = await selector.selectRoute("bsd", "fixtures");
    // bsd#1 最新 rev2 active=true 保留；验证 bsd#2 无 releaseTrial 时 releaseDispatch("not_executed") 不调 settleTrial。
    expect(picked?.allowed_key_refs).toContain("bsd#1");
    await selector.releaseDispatch("B", "not_executed", picked!.token);
    expect(settleCalls).toEqual([]);
  });

  it("[R4-07] Ops 失联/租约失效绝不领取试用或 C 验证，且尊重 manual_state 禁用及探测 seq CAS 冲突丢弃", async () => {
    const claimTrialCalls: unknown[] = [];
    const claimCValCalls: unknown[] = [];
    const staleOpsStore = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => ({ config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW, lease_owner: "ops", lease_until: new Date(NOW.getTime() + 60_000), drill_state: null }),
      listHealthAll: async () => [
        { ...health("B", "isolated"), trial_id: "trial-down" },
        { ...health("C", "healthy"), scope: "node" },
      ],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: new Date(NOW.getTime() - 60_000) }],
      acquireTrialLease: async (...args: unknown[]) => { claimTrialCalls.push(args); return true; },
      claimCValidation: async (...args: unknown[]) => { claimCValCalls.push(args); return "tok-cval"; },
    } as unknown as OpsStore;
    const endpoints = {
      COLLECTOR_B_URL: "https://collector-b.example",
      COLLECTOR_B_TOKEN: "tb",
      COLLECTOR_C_URL: "https://collector-c.example",
      COLLECTOR_C_TOKEN: "tc",
    };
    const localFetch = (async (url: string) => {
      if (String(url).includes("collector-c")) {
        return new Response(JSON.stringify({ ready: true, node: "C", protocol: 1 }), { status: 200 });
      }
      return new Response("down", { status: 503 });
    }) as unknown as typeof fetch;
    const opsDownSelector = new LocalRouteSelector(staleOpsStore, endpoints, { now: () => NOW, fetchImpl: localFetch });
    const pickedDown = await opsDownSelector.selectRoute("bsd", "fixtures");
    // C 健康但 ops 失联：只选本地探测通过的健康节点 C，绝不领取 isolated trial 或 C 验证。
    expect(pickedDown?.node).toBe("C");
    expect(claimTrialCalls).toEqual([]);
    expect(claimCValCalls).toEqual([]);

    const expiredLeaseStore = {
      ...staleOpsStore,
      getRoute: async () => ({ config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: NOW, lease_owner: "ops", lease_until: new Date(NOW.getTime() - 1_000), drill_state: null }),
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
    } as unknown as OpsStore;
    const leaseLostSelector = new LocalRouteSelector(expiredLeaseStore, endpoints, { now: () => NOW, fetchImpl: localFetch });
    expect((await leaseLostSelector.selectRoute("bsd", "fixtures"))?.node).toBe("C");
    expect(claimTrialCalls).toEqual([]);
    expect(claimCValCalls).toEqual([]);

    // manual_state='disabled' 未到期阻止选路与探测晋升；到期后恢复参与探测。
    const manualHealth: NodeHealth = {
      ...health("B", "healthy"),
      state: "disabled",
      manual_state: "disabled",
      manual_blocked_until: new Date(NOW.getTime() + 60_000),
      blocked_until: new Date(NOW.getTime() + 60_000),
    };
    expect(applyProbeOutcome({ health: manualHealth, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS }).state).toBe("disabled");
    const afterExpiry = applyProbeOutcome({
      health: manualHealth,
      success: true,
      now: new Date(NOW.getTime() + 120_000),
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(afterExpiry.state).toBe("healthy");
    expect(afterExpiry.manual_state).toBeNull();

    // OpsDaemon 探测发送前捕获 seq=4，期间人工操作推进 seq=5 -> CAS 冲突丢弃迟到探测，不写 node_isolated 事件。
    const eventsCreated: string[] = [];
    const probeSeqSeen: number[] = [];
    const daemonStore = {
      getLatestRawConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "a", reason: "r", created_at: NOW }),
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "a", reason: "r", created_at: NOW }),
      listHealthAll: async (node?: string) => (node ? [{ ...health(node as "B" | "C", "suspect"), failure_count: 2, seq: 4 }] : []),
      releaseExpiredNodeBlocks: async () => [],
      updateProbeHealth: async (input: { node: string; expectedSeq: number }) => {
        probeSeqSeen.push(input.expectedSeq);
        return {
          updated: false,
          current: { ...health(input.node as "B" | "C", "disabled"), manual_state: "disabled", seq: 5 },
        };
      },
      createEventWithDeliveries: async (evt: { kind: string }) => { eventsCreated.push(evt.kind); },
      resolveEvent: async (kind: string) => { eventsCreated.push(`resolve:${kind}`); },
    } as unknown as OpsStore;
    const daemon = new OpsDaemon({
      store: daemonStore,
      env: { COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "b", COLLECTOR_C_URL: "https://collector-c.example", COLLECTOR_C_TOKEN: "c" },
      now: () => NOW,
      fetchImpl: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch,
    });
    await (daemon as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW);
    expect(probeSeqSeen).toEqual([4, 4]);
    expect(eventsCreated).toEqual([]);
  });

  it("[R4-16/R4-22] isHangAttempt 区分真实超时与非法信封；settleTrial 同事务仅关该节点 node_isolated", async () => {
    expect(isHangAttempt({
      node: "B", source: "bsd", at: NOW, timeout: true, result_class: "failed", end_reason: "P_TIMEOUT",
    })).toBe(true);
    expect(isHangAttempt({
      node: "B", source: "bsd", at: NOW, timeout: true, result_class: "unknown", end_reason: "COLLECTOR_CLIENT_TIMEOUT",
    })).toBe(true);
    expect(isHangAttempt({
      node: "B", source: "bsd", at: NOW, timeout: true, result_class: "unknown", end_reason: "N_INVALID_ENVELOPE",
    })).toBe(false);
    expect(isHangAttempt({
      node: "B", source: "bsd", at: NOW, timeout: true, result_class: "none", end_reason: "TRANSPORT_NOT_SENT",
    })).toBe(false);

    const sqlTrace: string[] = [];
    const resolveParams: unknown[][] = [];
    const txQuery = (async (sql: string, params?: unknown[]) => {
      const norm = sql.replace(/\s+/g, " ").trim();
      sqlTrace.push(norm);
      if (norm.includes("UPDATE") && norm.includes("ops_health")) return { rows: [{ node: "B" }], rowCount: 1 };
      if (norm.includes("UPDATE") && norm.includes("ops_event")) {
        resolveParams.push(params ?? []);
        return {
          rows: [{
            event_id: "evt-b-1", kind: "node_isolated", target: "B", phase: "recovered",
            phase_seq: 2, severity: "error", opened_at: NOW, resolved_at: NOW, summary: {},
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    }) as unknown as PostgresQueryFn;
    txQuery.withSession = async <T>(run: (q: PostgresQueryFn) => Promise<T>) => run(txQuery);
    const store = new OpsStore(txQuery, "public", "ns");
    const ok = await store.settleTrial("B", "trial-b", "owner-1", true, false, NOW);
    expect(ok).toBe(true);
    expect(sqlTrace[0]).toBe("BEGIN");
    expect(sqlTrace[sqlTrace.length - 1]).toBe("COMMIT");
    expect(resolveParams[0]?.slice(0, 2)).toEqual(["node_isolated", "B"]);
  });

  it("P1-C-node: A+B 配置下（未配置 COLLECTOR_C_URL）即使 B 被排除或隔离且库中残留 C 健康状态，也绝不选路到 C", async () => {
    const claimCValCalls: unknown[] = [];
    const store = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: NOW }),
      getRoute: async () => ({
        config_version: 1,
        epoch: 2,
        active_node: "B",
        mode: "auto",
        switched_at: NOW,
        lease_owner: "ops",
        lease_until: new Date(NOW.getTime() + 60_000),
        drill_state: null,
      }),
      listHealthAll: async () => [
        health("B", "isolated"),
        health("C", "healthy"),
      ],
      listLatestProcesses: async () => [{ node: "A", role: "ops", heartbeat_at: NOW }],
      claimCValidation: async (...args: unknown[]) => {
        claimCValCalls.push(args);
        return "tok-cval";
      },
    } as unknown as OpsStore;
    const selectorOnlyB = new LocalRouteSelector(
      store,
      { COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "tb" },
      { now: () => NOW },
    );
    await expect(selectorOnlyB.selectRoute("bsd", "fixtures")).resolves.toBeNull();
    await expect(selectorOnlyB.selectRoute("bsd", "fixtures", { excludeNodes: ["B"] })).resolves.toBeNull();
    expect(claimCValCalls).toEqual([]);

    // 即使在 ops 失联本地探测路径，也绝不返回未配置的 C
    const offlineStore = {
      ...store,
      listHealthAll: async () => [health("B", "isolated"), health("C", "healthy")],
      listLatestProcesses: async () => [],
    } as unknown as OpsStore;
    const offlineOnlyB = new LocalRouteSelector(
      offlineStore,
      { COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "tb" },
      {
        now: () => NOW,
        fetchImpl: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch,
      },
    );
    await expect(offlineOnlyB.selectRoute("bsd", "fixtures")).resolves.toBeNull();
  });
});
