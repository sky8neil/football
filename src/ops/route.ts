/**
 * 选路与健康状态机（开发文档 4.3 / 需求 10、11）。
 * 纯函数实现，便于单测覆盖所有边界；数据库读写由 ops store 完成。
 */
import type { CollectorNode } from "../shared/collector-contract.js";
import type { OpsConfig } from "./config-defaults.js";

export type RouteMode = "auto" | "prefer_b" | "prefer_c";

export type NodeHealthState =
  | "healthy"
  | "suspect"
  | "isolated"
  | "unknown"
  | "disabled"
  | "config_mismatch"
  | "cooldown";

export interface NodeHealth {
  node: CollectorNode;
  state: NodeHealthState;
  failure_count: number;
  healthy_since: Date | null;
  blocked_until: Date | null;
  trial_id: string | null;
  last_success: Date | null;
  observed_at: Date | null;
  last_error?: Record<string, unknown> | null;
  slow_mode?: boolean;
  slow_trial_ok?: boolean;
  consecutive_successes?: number;
}

export interface RouteState {
  config_version: number;
  epoch: number;
  active_node: CollectorNode;
  mode: RouteMode;
  switched_at: Date;
  lease_owner: string | null;
  lease_until: Date | null;
  drill_state: DrillState | null;
}

export interface DrillState {
  command_id: string;
  actor: string;
  prev_mode: RouteMode;
  prev_node: CollectorNode;
  prev_epoch: number;
  drill_epoch: number;
  started_at: string;
  until: string;
}

export interface NodeCandidate {
  node: CollectorNode;
  health: NodeHealth;
  disabled?: boolean;
  config_ok?: boolean;
  quota_ok?: boolean;
  capability_ok?: boolean;
  cooldown_until?: Date | null;
}

export interface RouteSelectionInput {
  route: Pick<RouteState, "active_node" | "mode" | "epoch" | "drill_state">;
  nodes: readonly NodeCandidate[];
  now: Date;
  allow_trial?: boolean;
  job?: "live" | "verify" | "fixtures" | "teams" | "champion" | "search";
}

export interface RouteSelectionResult {
  node: CollectorNode | null;
  reason: string;
  trial: boolean;
  ignored_drill: boolean;
}

function isUsable(node: NodeCandidate, now: Date, allowTrial: boolean): boolean {
  if (node.disabled === true || node.config_ok === false || node.quota_ok === false || node.capability_ok === false) {
    return false;
  }
  if (node.cooldown_until && now < node.cooldown_until) return false;
  if (node.health.blocked_until && now < node.health.blocked_until) return false;
  if (node.health.slow_mode === true) {
    if (node.health.slow_trial_ok !== true) return false;
  }
  if (node.health.state === "healthy") return true;
  if (node.health.state === "suspect") return false;
  if (node.health.state === "isolated" && allowTrial) return true;
  return false;
}

/** 优先级：可写与任务有效 → 人工禁用 → 能力配额 → 就绪隔离 → 管理偏好 → 自动 B 优先。 */
export function selectRouteNode(input: RouteSelectionInput): RouteSelectionResult {
  const now = input.now;
  const drillActive = input.route.drill_state !== null
    && now < new Date(input.route.drill_state.until);
  const drillExpired = input.route.drill_state !== null && !drillActive;
  const allowTrial = input.allow_trial === true;
  const candidates = input.nodes.filter((node) => {
    if (node.health.slow_mode === true && input.job !== "live" && input.job !== "verify") {
      return false;
    }
    return isUsable(node, now, allowTrial);
  });

  if (drillActive && input.route.drill_state !== null) {
    const drillTarget = input.route.drill_state.drill_epoch > 0
      ? inferDrillTarget(input.route)
      : null;
    if (drillTarget !== null) {
      const target = candidates.find((node) => node.node === drillTarget);
      if (target !== undefined) {
        return { node: target.node, reason: "drill_active", trial: false, ignored_drill: false };
      }
    }
  }

  const healthy = candidates.filter((node) => node.health.state !== "isolated");
  const isolatedTrials = candidates.filter((node) => node.health.state === "isolated" && node.health.trial_id !== null);
  const pool = healthy.length > 0 ? healthy : allowTrial ? isolatedTrials : [];
  if (pool.length === 0) {
    return { node: null, reason: "no_available_node", trial: false, ignored_drill: drillExpired };
  }

  const pick = (node: CollectorNode): NodeCandidate | undefined => pool.find((item) => item.node === node);
  if (input.route.mode === "prefer_b") {
    const preferred = pick("B") ?? pick("C");
    return preferred === undefined
      ? { node: null, reason: "no_available_node", trial: false, ignored_drill: drillExpired }
      : { node: preferred.node, reason: "prefer_b", trial: preferred.health.state === "isolated", ignored_drill: drillExpired };
  }
  if (input.route.mode === "prefer_c") {
    const preferred = pick("C") ?? pick("B");
    return preferred === undefined
      ? { node: null, reason: "no_available_node", trial: false, ignored_drill: drillExpired }
      : { node: preferred.node, reason: "prefer_c", trial: preferred.health.state === "isolated", ignored_drill: drillExpired };
  }

  const active = pick(input.route.active_node);
  if (active !== undefined && active.health.state === "healthy") {
    return { node: active.node, reason: "active_healthy", trial: false, ignored_drill: drillExpired };
  }
  const b = pick("B");
  if (b !== undefined) {
    return { node: b.node, reason: "auto_b_preferred", trial: b.health.state === "isolated", ignored_drill: drillExpired };
  }
  const c = pick("C");
  if (c !== undefined) {
    return { node: c.node, reason: "auto_c_fallback", trial: c.health.state === "isolated", ignored_drill: drillExpired };
  }
  return { node: null, reason: "no_available_node", trial: false, ignored_drill: drillExpired };
}

function inferDrillTarget(route: Pick<RouteState, "active_node" | "drill_state">): CollectorNode | null {
  // drill 仅允许切到 C；保存的 prev_node 为 B 时 target=C。
  const prev = route.drill_state?.prev_node;
  if (prev === "B") return "C";
  if (prev === "C") return "B";
  return route.active_node === "B" ? "C" : "B";
}

export interface ProbeOutcomeInput {
  health: NodeHealth;
  success: boolean;
  slow?: boolean;
  now: Date;
  config: OpsConfig;
}

/** 正向探测结果状态机：一次失败 suspect，连续 probe_failures 次 isolated。 */
export function applyProbeOutcome(input: ProbeOutcomeInput): NodeHealth {
  const { success, now, config } = input;
  let health = input.health;
  if (health.state === "disabled") {
    if (health.blocked_until !== null && now >= health.blocked_until) {
      health = { ...health, state: "unknown", blocked_until: null };
    } else {
      return { ...health, observed_at: now };
    }
  }
  if (health.state === "config_mismatch") {
    return { ...health, observed_at: now };
  }
  if (success) {
    const healthySince = health.healthy_since ?? now;
    const consecutive = (health.consecutive_successes ?? 0) + 1;
    const shouldRecover = health.state === "healthy"
      || health.state === "unknown"
      || health.state === "suspect"
      || (health.state === "isolated"
        && consecutive >= 5
        && now.getTime() - healthySince.getTime() >= config.stable_recovery_s * 1000);
    return {
      ...health,
      state: shouldRecover ? "healthy" : health.state,
      failure_count: 0,
      healthy_since: healthySince,
      consecutive_successes: consecutive,
      last_success: now,
      observed_at: now,
      blocked_until: shouldRecover ? null : health.blocked_until,
      trial_id: shouldRecover ? null : health.trial_id,
    };
  }
  if (health.slow_mode === true && health.state === "healthy") {
    return {
      ...health,
      failure_count: health.failure_count,
      observed_at: now,
      trial_id: null,
    };
  }
  const failureCount = health.failure_count + 1;
  const state: NodeHealthState = failureCount >= config.probe_failures ? "isolated" : "suspect";
  return {
    ...health,
    state,
    failure_count: failureCount,
    healthy_since: null,
    consecutive_successes: 0,
    observed_at: now,
    trial_id: null,
  };
}

export function isProbeRecordStale(observedAt: Date | null, now: Date, config: OpsConfig): boolean {
  if (observedAt === null) return true;
  return now.getTime() - observedAt.getTime() >= config.probe_interval_s * 3 * 1000;
}

export function routeLeaseValid(route: Pick<RouteState, "lease_owner" | "lease_until">, owner: string, now: Date): boolean {
  return route.lease_owner === owner && route.lease_until !== null && now < route.lease_until;
}

export function compareRouteEpoch(currentEpoch: number, expectedEpoch: number): boolean {
  return currentEpoch === expectedEpoch;
}

export function canDispatchAttempt(ordinal: number): boolean {
  return ordinal < 2;
}

export function canReassignUnknown(execution: "none" | "started" | "complete" | "unknown", job: string, remainingMs: number, attemptTimeoutMs: number): boolean {
  if (remainingMs < attemptTimeoutMs) return false;
  if (execution === "none") return true;
  if (execution === "unknown") return job === "live" || job === "verify";
  return false;
}


export interface BusinessTimeoutEvent {
  node: CollectorNode;
  source: string;
  at: Date;
  timeout: boolean;
}

export interface BusinessTimeoutDecision {
  pauseSource: Array<{ node: CollectorNode; source: string; until: Date }>;
  isolateNode: Array<{ node: CollectorNode; until: Date }>;
}

/** 90 秒窗口内同节点同源两次业务超时暂停该源 60 秒；两个不同源达到条件隔离整机。 */
export function evaluateBusinessTimeouts(events: readonly BusinessTimeoutEvent[], now: Date): BusinessTimeoutDecision {
  const windowStart = now.getTime() - 90_000;
  const pauseSource: BusinessTimeoutDecision["pauseSource"] = [];
  const isolateNode: BusinessTimeoutDecision["isolateNode"] = [];
  const byNodeSource = new Map<string, BusinessTimeoutEvent[]>();
  for (const event of events) {
    if (!event.timeout) continue;
    if (event.at.getTime() < windowStart || event.at.getTime() > now.getTime()) continue;
    const key = `${event.node}|${event.source}`;
    const list = byNodeSource.get(key) ?? [];
    list.push(event);
    byNodeSource.set(key, list);
  }
  const pausedSourcesByNode = new Map<CollectorNode, Set<string>>();
  for (const [key, list] of byNodeSource) {
    if (list.length >= 2) {
      const [nodeRaw, source] = key.split("|") as [CollectorNode, string];
      const until = new Date(now.getTime() + 60_000);
      pauseSource.push({ node: nodeRaw, source, until });
      const set = pausedSourcesByNode.get(nodeRaw) ?? new Set<string>();
      set.add(source);
      pausedSourcesByNode.set(nodeRaw, set);
    }
  }
  for (const [node, sources] of pausedSourcesByNode) {
    if (sources.size >= 2) isolateNode.push({ node, until: new Date(now.getTime() + 60_000) });
  }
  return { pauseSource, isolateNode };
}

/** 隔离恢复必须先领取 trial_id 做真实任务试用；无双节点可用时允许一次紧急试用。 */
export function claimRecoveryTrial(health: NodeHealth, trialId: string, otherNodeAvailable: boolean, now: Date): { granted: boolean; health: NodeHealth } {
  if (health.state !== "isolated" && health.state !== "unknown") return { granted: false, health };
  if (health.blocked_until !== null && now < health.blocked_until) return { granted: false, health };
  if (!otherNodeAvailable) {
    return {
      granted: true,
      health: { ...health, trial_id: trialId, slow_trial_ok: false, blocked_until: null, observed_at: now },
    };
  }
  if (health.consecutive_successes !== undefined && health.consecutive_successes < 5) return { granted: false, health };
  return {
    granted: true,
    health: { ...health, trial_id: trialId, blocked_until: null, observed_at: now },
  };
}

/** 每来源距上次验证满 24 小时，选一个普通到期任务给 C 验证，不复制任务。 */
export function selectCValidationTask<T extends { source: string; due_at: Date }>(
  tasks: readonly T[],
  lastValidatedAt: Readonly<Record<string, Date | null | undefined>>,
  now: Date,
): T | null {
  const due = tasks.filter((task) => task.due_at.getTime() <= now.getTime());
  for (const task of due) {
    const last = lastValidatedAt[task.source];
    if (last === null || last === undefined || now.getTime() - last.getTime() >= 86_400_000) {
      return task;
    }
  }
  return null;
}
