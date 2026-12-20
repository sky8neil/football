import { CloudBaseAppRepository } from "../infrastructure/cloudbase-app-repository.js";
import { cloudBaseCollectionName, type CloudBaseDb } from "../infrastructure/cloudbase-db.js";
import { createCountingDb, type DbOpCounter } from "../infrastructure/db-op-counter.js";
import { loadGatewayRuntimeConfig, type GatewayRuntimeConfig } from "../gateway/config.js";
import { buildTimerSummary } from "../cloud-function/timer-summary.js";
import {
  createApplicationRuntime,
  nextVpsPeriodicTriggerAt,
  VPS_RESUME_MIN_WINDOW_MS,
  VPS_RESUME_SAFETY_MARGIN_MS,
  type ApplicationRuntime,
} from "../runtime/application-runtime.js";
import {
  planScheduledJobs,
  providerScheduleSummary,
  runScheduledJobs,
  SETTLEMENT_ORCHESTRATION_TASKS,
  TICK_MODES,
  TIMER_TASK_TYPES,
  UNWIRED_PERIODIC_TASKS,
  WIRED_PERIODIC_TASKS,
  type SettlementCheckPolicy,
  type TickMode,
} from "../runtime/scheduled-jobs.js";
import { createVpsRuntime } from "../runtime/vps-runtime.js";
import { AnomalyStatus, SyncJobType } from "../domain/enums.js";
import { buildSettlementHealth } from "../application/settlement-health.js";
import { effectiveRefreshMinutes, schedulerTickMinutes } from "../sync/deploy-target.js";
import { taskIntervalMinutes, type ProviderJobProfile } from "../sync/config.js";
import { createDedupLog } from "./log-dedup.js";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  MAIN_LOG_QUEUE_LIMITS,
  closeMainLoggerBounded,
  createMainLogger,
  formatMainLogConfigError,
  resolveConfiguredMainLogService,
  type MainLogger,
} from "../shared/main-logging.js";
import { isMainModule, writeSafeStartupFailure } from "../shared/service-logging.js";

export interface GroupAlertEventRecord {
  event_id: string;
  kind: "open" | "recovered";
  payload: Record<string, unknown>;
}

export interface PersistedGroupAlertEntry {
  last_invocation_id: string | null;
  last_round_seq: number;
  consecutive_all_deferred: number;
  unrecovered_tasks: string[];
  alert_open: boolean;
  last_completed_at: string | null;
  pending_events?: GroupAlertEventRecord[];
}

export type PersistedGroupAlertState = Record<string, PersistedGroupAlertEntry>;

export interface GroupAlertStore {
  load(): Promise<PersistedGroupAlertState>;
  save(state: PersistedGroupAlertState): Promise<void>;
  /** Atomically reads latest state, computes next state via updater, and commits (FOR UPDATE / transaction). */
  mutate?(updater: (prev: PersistedGroupAlertState) => PersistedGroupAlertState): Promise<PersistedGroupAlertState>;
  /** Atomically removes ONLY the specified delivered event IDs from pending_events without overwriting concurrent updates. */
  acknowledgeEvents?(eventIdsByGroup: ReadonlyMap<string, ReadonlySet<string>>): Promise<void>;
}

const SCHEDULER_GROUP_ALERTS_STATE_ID = "scheduler_group_alerts";
const GROUP_ALERT_MUTATE_MAX_RETRIES = 5;

function parsePersistedGroupAlertState(row: Record<string, unknown> | null): PersistedGroupAlertState {
  if (row === null || typeof row.groups !== "object" || row.groups === null || Array.isArray(row.groups)) {
    return {};
  }
  const out: PersistedGroupAlertState = {};
  for (const [key, value] of Object.entries(row.groups as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    const pendingEvents = Array.isArray(rec.pending_events)
      ? rec.pending_events.flatMap((ev): GroupAlertEventRecord[] => {
          if (typeof ev !== "object" || ev === null || Array.isArray(ev)) return [];
          const r = ev as Record<string, unknown>;
          if (
            typeof r.event_id === "string" &&
            (r.kind === "open" || r.kind === "recovered") &&
            typeof r.payload === "object" && r.payload !== null && !Array.isArray(r.payload)
          ) {
            return [{
              event_id: r.event_id,
              kind: r.kind,
              payload: r.payload as Record<string, unknown>,
            }];
          }
          return [];
        })
      : undefined;
    out[key] = {
      last_invocation_id: typeof rec.last_invocation_id === "string" ? rec.last_invocation_id : null,
      last_round_seq: typeof rec.last_round_seq === "number" && Number.isFinite(rec.last_round_seq)
        ? rec.last_round_seq
        : 0,
      consecutive_all_deferred: typeof rec.consecutive_all_deferred === "number" && Number.isFinite(rec.consecutive_all_deferred)
        ? Math.max(0, Math.floor(rec.consecutive_all_deferred))
        : 0,
      unrecovered_tasks: Array.isArray(rec.unrecovered_tasks)
        ? rec.unrecovered_tasks.filter((t): t is string => typeof t === "string")
        : [],
      alert_open: typeof rec.alert_open === "boolean" ? rec.alert_open : false,
      last_completed_at: typeof rec.last_completed_at === "string" ? rec.last_completed_at : null,
      ...(pendingEvents !== undefined && pendingEvents.length > 0 ? { pending_events: pendingEvents } : {}),
    };
  }
  return out;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (code === "23505" || code === "E11000" || code === "DOCUMENT_EXISTS") return true;
  const message = error instanceof Error ? error.message : "";
  return /duplicate key|already exists|unique constraint/i.test(message);
}

type GroupAlertDb = Pick<CloudBaseDb, "get" | "add" | "update"> & {
  getForUpdate?: (collection: string, id: string) => Promise<Record<string, unknown> | null>;
  transaction?: <T>(work: (tx: GroupAlertDb) => Promise<T>) => Promise<T>;
};

export function createSchedulerStateGroupAlertStore(
  db: GroupAlertDb,
  namespace: string,
): GroupAlertStore {
  const collection = cloudBaseCollectionName(namespace, "scheduler_state");
  const readRow = async (target: GroupAlertDb): Promise<Record<string, unknown> | null> => {
    if (typeof target.getForUpdate === "function") {
      return await target.getForUpdate(collection, SCHEDULER_GROUP_ALERTS_STATE_ID);
    }
    return await target.get(collection, SCHEDULER_GROUP_ALERTS_STATE_ID);
  };
  const writeRow = async (
    target: GroupAlertDb,
    existing: Record<string, unknown> | null,
    state: PersistedGroupAlertState,
  ): Promise<void> => {
    const document = {
      _id: SCHEDULER_GROUP_ALERTS_STATE_ID,
      groups: state,
      version: (typeof existing?.version === "number" && Number.isFinite(existing.version) ? existing.version : 0) + 1,
      updated_at: new Date(),
    };
    if (existing !== null) {
      await target.update(collection, SCHEDULER_GROUP_ALERTS_STATE_ID, document);
    } else {
      await target.add(collection, SCHEDULER_GROUP_ALERTS_STATE_ID, document);
    }
  };
  const mutateInternal = async (
    updater: (prev: PersistedGroupAlertState) => PersistedGroupAlertState,
  ): Promise<PersistedGroupAlertState> => {
    for (let attempt = 0; attempt < GROUP_ALERT_MUTATE_MAX_RETRIES; attempt += 1) {
      try {
        if (typeof db.transaction === "function") {
          return await db.transaction(async (tx) => {
            const existing = await readRow(tx);
            const prev = parsePersistedGroupAlertState(existing);
            const next = updater(prev);
            if (next !== prev) {
              await writeRow(tx, existing, next);
            }
            return next;
          });
        }
        const existing = await db.get(collection, SCHEDULER_GROUP_ALERTS_STATE_ID);
        const prev = parsePersistedGroupAlertState(existing);
        const next = updater(prev);
        if (next !== prev) {
          await writeRow(db, existing, next);
        }
        return next;
      } catch (error) {
        if (attempt + 1 < GROUP_ALERT_MUTATE_MAX_RETRIES && isDuplicateKeyError(error)) {
          continue;
        }
        throw error;
      }
    }
    throw new Error("scheduler group alerts mutate exceeded retry limit");
  };
  return {
    async load(): Promise<PersistedGroupAlertState> {
      const row = await db.get(collection, SCHEDULER_GROUP_ALERTS_STATE_ID);
      return parsePersistedGroupAlertState(row);
    },
    async save(state: PersistedGroupAlertState): Promise<void> {
      const existing = await db.get(collection, SCHEDULER_GROUP_ALERTS_STATE_ID);
      await writeRow(db, existing, state);
    },
    async mutate(updater: (prev: PersistedGroupAlertState) => PersistedGroupAlertState): Promise<PersistedGroupAlertState> {
      return mutateInternal(updater);
    },
    async acknowledgeEvents(eventIdsByGroup: ReadonlyMap<string, ReadonlySet<string>>): Promise<void> {
      if (eventIdsByGroup.size === 0) return;
      await mutateInternal((prev) => {
        let modified = false;
        const next: PersistedGroupAlertState = {};
        for (const [groupKey, entry] of Object.entries(prev)) {
          const ackSet = eventIdsByGroup.get(groupKey);
          const pending = entry.pending_events ?? [];
          if (ackSet === undefined || ackSet.size === 0 || pending.length === 0) {
            next[groupKey] = entry;
            continue;
          }
          const remaining = pending.filter((ev) => !ackSet.has(ev.event_id));
          if (remaining.length === pending.length) {
            next[groupKey] = entry;
            continue;
          }
          modified = true;
          const { pending_events: _old, ...rest } = entry;
          next[groupKey] = remaining.length > 0 ? { ...rest, pending_events: remaining } : rest;
        }
        return modified ? next : prev;
      });
    },
  };
}

export interface GroupAlertEvaluationResult {
  nextState: PersistedGroupAlertState;
  changed: boolean;
  alerts: Array<{
    event_id: string;
    group: string;
    invocation_id: string | null;
    round_seq: number;
    consecutive_all_deferred: number;
    unrecovered_tasks: string[];
    deferred_count: number;
    last_completed_at: string | null;
    progress: string;
  }>;
  recoveries: Array<{
    event_id: string;
    group: string;
    invocation_id: string | null;
    round_seq: number;
    unrecovered_tasks: string[];
    last_completed_at: string;
    progress: string;
  }>;
}

function clonePendingEvents(events: readonly GroupAlertEventRecord[] | undefined): GroupAlertEventRecord[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  return events.map((ev) => ({ event_id: ev.event_id, kind: ev.kind, payload: { ...ev.payload } }));
}

function appendPendingEvent(
  events: GroupAlertEventRecord[],
  next: GroupAlertEventRecord,
): GroupAlertEventRecord[] {
  if (events.some((ev) => ev.event_id === next.event_id)) return events;
  return [...events, next];
}

interface GroupDeferralDetails {
  defer_reason: string | null;
  http_failure_count: number | null;
  entity_failure_count: number | null;
}

export function evaluateGroupAlerts(input: {
  detailsByGroup?: ReadonlyMap<string, GroupDeferralDetails>;
  prevState: PersistedGroupAlertState;
  groups: Record<string, { ran: number; failed: number; deferred: number; skipped: number; progress: string }>;
  deferredTasksByGroup: ReadonlyMap<string, readonly string[]>;
  succeededTasksByGroup?: ReadonlyMap<string, readonly string[]>;
  invocationId: string | null;
  roundSeq?: number;
  serverNow: Date;
}): GroupAlertEvaluationResult {
  const nextState: PersistedGroupAlertState = {};
  for (const [key, entry] of Object.entries(input.prevState)) {
    const pending = clonePendingEvents(entry.pending_events);
    nextState[key] = {
      last_invocation_id: entry.last_invocation_id,
      last_round_seq: typeof entry.last_round_seq === "number" && Number.isFinite(entry.last_round_seq)
        ? entry.last_round_seq
        : 0,
      consecutive_all_deferred: entry.consecutive_all_deferred,
      unrecovered_tasks: [...entry.unrecovered_tasks],
      alert_open: Boolean(entry.alert_open),
      last_completed_at: entry.last_completed_at,
      ...(pending.length > 0 ? { pending_events: pending } : {}),
    };
  }
  const alerts: GroupAlertEvaluationResult["alerts"] = [];
  const recoveries: GroupAlertEvaluationResult["recoveries"] = [];
  let changed = false;
  const incomingRoundSeq = typeof input.roundSeq === "number" && Number.isFinite(input.roundSeq)
    ? input.roundSeq
    : input.serverNow.getTime();

  for (const [groupKey, group] of Object.entries(input.groups)) {
    const prev: PersistedGroupAlertEntry = nextState[groupKey] ?? {
      last_invocation_id: null,
      last_round_seq: 0,
      consecutive_all_deferred: 0,
      unrecovered_tasks: [],
      alert_open: false,
      last_completed_at: null,
    };
    // T4/14.5：按 invocation_id 幂等，重放同一轮不得重复累加或重复告警。
    if (input.invocationId !== null && prev.last_invocation_id === input.invocationId) {
      continue;
    }
    // T4/14.5：按逻辑轮次单调递增保护，乱序重放 (1 -> 2 -> 1) 不得倒退状态。
    if (incomingRoundSeq < prev.last_round_seq) {
      continue;
    }

    const deferredSet = new Set(input.deferredTasksByGroup.get(groupKey) ?? []);
    const succeededSet = new Set(input.succeededTasksByGroup?.get(groupKey) ?? []);
    // 精确任务集恢复规则：nextUnrecovered = (prev ∪ thisRoundDeferred) \ thisRoundCleanlySucceeded
    // skipped / failed / 本轮未到期任务均不得从 unrecovered_tasks 移除。
    const nextUnrecoveredSet = new Set<string>(prev.unrecovered_tasks);
    for (const task of deferredSet) {
      nextUnrecoveredSet.add(task);
    }
    for (const task of succeededSet) {
      if (!deferredSet.has(task)) {
        nextUnrecoveredSet.delete(task);
      }
    }
    const nextUnrecovered = [...nextUnrecoveredSet].sort();
    let pendingEvents = clonePendingEvents(prev.pending_events);
    let entry: PersistedGroupAlertEntry;

    if (group.progress === "all_deferred") {
      const consecutive = prev.consecutive_all_deferred + 1;
      let alertOpen = prev.alert_open;
      if (consecutive >= 2 && !prev.alert_open) {
        alertOpen = true;
        const eventId = `${groupKey}:open:${input.invocationId ?? incomingRoundSeq}`;
        const alertPayload = {
          ...input.detailsByGroup?.get(groupKey),
          event_id: eventId,
          group: groupKey,
          invocation_id: input.invocationId,
          round_seq: incomingRoundSeq,
          consecutive_all_deferred: consecutive,
          unrecovered_tasks: nextUnrecovered,
          deferred_count: group.deferred,
          last_completed_at: prev.last_completed_at,
          progress: group.progress,
        };
        alerts.push(alertPayload);
        pendingEvents = appendPendingEvent(pendingEvents, {
          event_id: eventId,
          kind: "open",
          payload: alertPayload,
        });
      }
      entry = {
        last_invocation_id: input.invocationId,
        last_round_seq: incomingRoundSeq,
        consecutive_all_deferred: consecutive,
        unrecovered_tasks: nextUnrecovered,
        alert_open: alertOpen,
        last_completed_at: prev.last_completed_at,
        ...(pendingEvents.length > 0 ? { pending_events: pendingEvents } : {}),
      };
    } else if (group.progress === "idle") {
      // idle 轮保持连续全延期次数、未恢复集合、告警开启状态与上次完成时间。
      entry = {
        last_invocation_id: input.invocationId,
        last_round_seq: incomingRoundSeq,
        consecutive_all_deferred: prev.consecutive_all_deferred,
        unrecovered_tasks: [...prev.unrecovered_tasks],
        alert_open: prev.alert_open,
        last_completed_at: prev.last_completed_at,
        ...(pendingEvents.length > 0 ? { pending_events: pendingEvents } : {}),
      };
    } else if (group.ran > 0 || group.failed > 0) {
      // 非全延期且发生实际执行的轮次中断 consecutive_all_deferred。
      if (nextUnrecovered.length === 0 && group.failed === 0) {
        const completedAt = input.serverNow.toISOString();
        if (prev.alert_open) {
          const eventId = `${groupKey}:recovered:${input.invocationId ?? incomingRoundSeq}`;
          const recoveryPayload = {
            event_id: eventId,
            group: groupKey,
            invocation_id: input.invocationId,
            round_seq: incomingRoundSeq,
            unrecovered_tasks: [],
            last_completed_at: completedAt,
            progress: group.progress,
          };
          recoveries.push(recoveryPayload);
          pendingEvents = appendPendingEvent(pendingEvents, {
            event_id: eventId,
            kind: "recovered",
            payload: recoveryPayload,
          });
        }
        entry = {
          last_invocation_id: input.invocationId,
          last_round_seq: incomingRoundSeq,
          consecutive_all_deferred: 0,
          unrecovered_tasks: [],
          alert_open: false,
          last_completed_at: completedAt,
          ...(pendingEvents.length > 0 ? { pending_events: pendingEvents } : {}),
        };
      } else {
        // 部分恢复或仍有未恢复/失败项：保留 alert_open 与 last_completed_at。
        entry = {
          last_invocation_id: input.invocationId,
          last_round_seq: incomingRoundSeq,
          consecutive_all_deferred: 0,
          unrecovered_tasks: nextUnrecovered,
          alert_open: prev.alert_open,
          last_completed_at: prev.last_completed_at,
          ...(pendingEvents.length > 0 ? { pending_events: pendingEvents } : {}),
        };
      }
    } else {
      entry = {
        last_invocation_id: input.invocationId,
        last_round_seq: incomingRoundSeq,
        consecutive_all_deferred: prev.consecutive_all_deferred,
        unrecovered_tasks: nextUnrecovered,
        alert_open: prev.alert_open,
        last_completed_at: prev.last_completed_at,
        ...(pendingEvents.length > 0 ? { pending_events: pendingEvents } : {}),
      };
    }
    nextState[groupKey] = entry;
    changed = true;
  }

  return { nextState, changed, alerts, recoveries };
}

export interface JobsTickHandle {
  application: ApplicationRuntime;
  counter: DbOpCounter;
  heartbeatProcess?: (input: {
    role: "api" | "worker" | "periodic";
    instance_id: string;
    boot_id: string;
    heartbeat_at: Date;
    next_wake_at?: Date | null;
    tick_started_at?: Date | null;
    applied_version?: number | null;
    build?: string | null;
    protocol?: number | null;
    config_digest?: string | null;
    clock_offset_ms?: number | null;
  }) => Promise<void>;
  periodic_instance_id?: string;
  periodic_boot_id?: string;
  groupAlertStore?: GroupAlertStore;
  replayCollectedResults?: () => Promise<void>;
  close(): Promise<void>;
}

export interface JobsTickOptions {
  env?: Record<string, string | undefined>;
  argv?: string[];
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
  logger?: MainLogger;
  assemble?: (config: GatewayRuntimeConfig) => Promise<JobsTickHandle>;
}

export interface JobsTickWorkerMetadata {
  didWork: boolean;
  settlementChecked: boolean;
  settlementHadWork: boolean;
  dueMatchPoll?: {
    bucket: string;
    due: number;
    polled: number;
    updated: number;
    frozen: number;
    deferred: number;
    recheckChecked: number;
    recheckErrors?: number;
    secondConfirmChecked?: number;
    secondConfirmErrors?: number;
    errors: number;
  };
}

export interface JobsTickResult {
  exitCode: number;
  plan?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  worker?: JobsTickWorkerMetadata;
}

function stdoutLog(entry: Record<string, unknown>): void {
  const safe = { ...entry };
  delete safe.message;
  delete safe.stack;
  delete safe.error_message;
  delete safe.error;
  console.log(JSON.stringify(safe));
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseTickMode(argv: readonly string[]): TickMode {
  let rawMode: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--mode") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`Missing value for --mode (expected ${TICK_MODES.join(" | ")})`);
      }
      rawMode = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      rawMode = arg.slice("--mode=".length);
    }
  }
  if (rawMode === undefined) return "all";
  if ((TICK_MODES as readonly string[]).includes(rawMode)) {
    return rawMode as TickMode;
  }
  throw new Error(`Invalid --mode value: ${rawMode} (expected ${TICK_MODES.join(" | ")})`);
}

function settlementFailed(settlements: readonly { match_id: string; outcome: unknown }[]): boolean {
  return settlements.some((row) => {
    if (typeof row.outcome !== "object" || row.outcome === null) return false;
    return (row.outcome as { kind?: unknown }).kind === "failed";
  });
}

/**
 * 调度策略快照：部署目标决定 tick 粒度，tick 粒度决定"实时"到底有多实时。
 *
 * 每轮打一条日志。线上排查"比分为什么十几分钟才动"时先看这条：
 * `live_match_effective_minutes` 才是真正生效的刷新间隔。
 */
function schedulerPolicy(
  config: GatewayRuntimeConfig,
  profile: ProviderJobProfile,
): Record<string, unknown> {
  const target = config.deploy_target;
  const tickMinutes = schedulerTickMinutes(target);
  const liveConfigured = taskIntervalMinutes(SyncJobType.LiveMatch, profile);
  const liveEffective = effectiveRefreshMinutes(SyncJobType.LiveMatch, profile, target);
  return {
    event: "scheduler_policy",
    deploy_target: target,
    sync_profile: profile,
    tick_minutes: tickMinutes,
    live_match_configured_minutes: liveConfigured,
    live_match_effective_minutes: liveEffective,
    ...(liveConfigured < tickMinutes
      ? {
        degraded_to_tick: true,
        note: `调度粒度 ${tickMinutes} 分钟 > live_match 配置 ${liveConfigured} 分钟，实时刷新实际按 ${liveEffective} 分钟生效`,
      }
      : {}),
  };
}

export function createJobsTickHandle(
  config: GatewayRuntimeConfig,
  env: Record<string, string | undefined>,
  log: (entry: Record<string, unknown>) => void,
): JobsTickHandle {
  if (config.repository_backend !== "postgres" || config.postgres_repository === null) {
    throw new Error("jobs:tick requires FOOTBALL_REPOSITORY_BACKEND=postgres");
  }
  const postgres = config.postgres_repository;
  const vps = createVpsRuntime({ postgres, env, log });
  const periodicInstanceId = env.INVOCATION_ID?.trim() || randomUUID();
  const periodicBootId = randomUUID();
  const counted = createCountingDb(vps.db);
  const repo = new CloudBaseAppRepository(
    { resource_namespace: postgres.resource_namespace },
    counted.db,
  );
  return {
    application: createApplicationRuntime({
      env,
      db: counted.db,
      namespace: postgres.resource_namespace,
      repo,
      matchCursorSecret: config.match_cursor_secret,
      authSessions: vps.sessions,
      log,
      providerFactory: vps.providerFactory,
      ...(vps.actualStartOps === undefined ? {} : { actualStartOps: vps.actualStartOps }),
      schedulePolicy: {
        futureScheduleNextTriggerAt: nextVpsPeriodicTriggerAt,
        resumeMinWindowMs: VPS_RESUME_MIN_WINDOW_MS,
        resumeSafetyMarginMs: VPS_RESUME_SAFETY_MARGIN_MS,
      },
    }),
    counter: counted.counter,
    heartbeatProcess: (input) => vps.heartbeatProcess(input),
    replayCollectedResults: () => vps.replayCollectedResults(),
    periodic_instance_id: periodicInstanceId,
    periodic_boot_id: periodicBootId,
    close: () => vps.close(),
  };
}

export interface JobsTickStopContext {
  signal: AbortSignal;
  stopRequested: () => boolean;
  deadlineMonoMs: () => number | null;
}

export interface JobsTickExecutionOptions {
  mode: TickMode;
  serverNow: Date;
  log: (entry: Record<string, unknown>) => void;
  dryRun?: boolean;
  quietWhenIdle?: boolean;
  settlementCheck?: SettlementCheckPolicy;
  build?: string | null;
  invocationId?: string | null;
  roundSeq?: number;
  groupAlertStore?: GroupAlertStore;
  stopContext?: JobsTickStopContext;
  onActiveTaskChange?: (taskName: string | null) => void;
  onPeriodicFinishHeartbeat?: (saved: boolean, finishedAt: Date) => void;
}

export const PERIODIC_IN_TICK_HEARTBEAT_INTERVAL_MS = 20_000;

export async function executeJobsTick(
  handle: JobsTickHandle,
  options: JobsTickExecutionOptions,
): Promise<JobsTickResult> {
  const { mode, serverNow, log } = options;
  // periodic 模式仅负责慢速周期任务，跳过实时 collected replay 以避免与 worker 争抢 sync:due_match_poll 锁。
  if (options.dryRun !== true && mode !== "periodic") {
    await handle.replayCollectedResults?.().catch(() => undefined);
  }
  const periodicHeartbeat = mode === "periodic" && options.dryRun !== true
    ? handle.heartbeatProcess
    : undefined;
  const periodicBuild = options.build !== undefined ? options.build : (process.env.FOOTBALL_BUILD ?? null);
  const periodicHeartbeatIntervalMs = PERIODIC_IN_TICK_HEARTBEAT_INTERVAL_MS;
  const shouldStop = () => Boolean(options.stopContext?.stopRequested() || options.stopContext?.signal.aborted);
  if (periodicHeartbeat !== undefined && !shouldStop()) {
    await periodicHeartbeat({
      role: "periodic",
      instance_id: handle.periodic_instance_id ?? "periodic",
      boot_id: handle.periodic_boot_id ?? "periodic",
      heartbeat_at: serverNow,
      tick_started_at: serverNow,
      next_wake_at: new Date(serverNow.getTime() + 15 * 60_000),
      build: periodicBuild,
      protocol: 1,
    }).catch(() => undefined);
  }
  if (shouldStop()) {
    return { exitCode: 0 };
  }
  if (options.dryRun === true) {
    const planned = await planScheduledJobs({ runtime: handle.application, serverNow, mode });
    const todos = mode === "periodic"
      ? []
      : await handle.application.repo.matches.findSettlementTodos({ limit: 100 });
    const plan = {
      event: "jobs_tick_plan",
      dry_run: true,
      mode,
      server_now: serverNow.toISOString(),
      tasks: planned.tasks,
      settlement: planned.settlement,
      settlement_todo_count: todos.length,
      wired_periodic_tasks: planned.wired_periodic_tasks,
      unwired_periodic_tasks: planned.unwired_periodic_tasks,
      settlement_orchestration_tasks: planned.settlement_orchestration_tasks,
      fifteen_items_complete: planned.fifteen_items_complete,
    };
    log(plan);
    return { exitCode: 0, plan };
  }

  let periodicHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let periodicHeartbeatInFlight: Promise<void> | undefined;
  if (periodicHeartbeat !== undefined) {
    periodicHeartbeatTimer = setInterval(() => {
      if (shouldStop()) return;
      const beatNow = new Date();
      periodicHeartbeatInFlight = periodicHeartbeat({
        role: "periodic",
        instance_id: handle.periodic_instance_id ?? "periodic",
        boot_id: handle.periodic_boot_id ?? "periodic",
        heartbeat_at: beatNow,
        tick_started_at: serverNow,
        next_wake_at: new Date(beatNow.getTime() + 15 * 60_000),
        build: periodicBuild,
        protocol: 1,
      }).catch(() => undefined);
    }, periodicHeartbeatIntervalMs);
    periodicHeartbeatTimer.unref?.();
  }

  try {
    handle.counter.begin();
    const startedAt = Date.now();
    let scheduled: Awaited<ReturnType<typeof runScheduledJobs>>;
    let dbOps: ReturnType<JobsTickHandle["counter"]["end"]>;
    try {
      scheduled = await runScheduledJobs({
        runtime: handle.application,
        serverNow,
        mode,
        ...(options.settlementCheck === undefined ? {} : { settlementCheck: options.settlementCheck }),
        shouldStop,
        ...(options.onActiveTaskChange === undefined ? {} : { onTaskChange: options.onActiveTaskChange }),
      });
    } finally {
      dbOps = handle.counter.end();
    }
    const dueMatchPoll = scheduled.dueMatchPoll;
    const duePollErrors = dueMatchPoll?.errors ?? [];
    const recheckErrors = dueMatchPoll?.recheck.errors ?? [];
    const secondConfirmErrors = dueMatchPoll?.second_confirm.errors ?? [];
    const dueMatchErrorCount =
      duePollErrors.length + recheckErrors.length + secondConfirmErrors.length;
    const isDataAnomalyError = (error: unknown): boolean => {
      if (error instanceof Error && /DIAG_PROVIDER_FORMAT|inconsistent_periods|missing_extra_time|invalid_component|missing_total|invalid_fulltime/.test(error.message)) {
        return true;
      }
      if (typeof error === "object" && error !== null) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string" && (code === "PROVIDER_DATA_ERROR" || code === "INVALID_FINAL_SCORE")) {
          return true;
        }
      }
      return false;
    };
    const allDueErrors = [...duePollErrors, ...recheckErrors, ...secondConfirmErrors];
    const dataAnomalyErrors = allDueErrors.filter(isDataAnomalyError);
    const executionDueErrors = allDueErrors.filter((error) => !isDataAnomalyError(error));
    const timerSummary = buildTimerSummary({
      taskTypes: TIMER_TASK_TYPES,
      provider: providerScheduleSummary(scheduled.providerData),
      settlements: scheduled.settlements,
      dbOps,
      durationMs: Date.now() - startedAt,
      errors: [...scheduled.errors, ...executionDueErrors],
    });
    const summary: Record<string, unknown> = {
      ...timerSummary,
      mode,
      wired_periodic_tasks: WIRED_PERIODIC_TASKS,
      unwired_periodic_tasks: UNWIRED_PERIODIC_TASKS,
      settlement_orchestration_tasks: SETTLEMENT_ORCHESTRATION_TASKS,
      fifteen_items_complete: true,
    };
    if (dueMatchErrorCount > 0 && summary.outcome === "ok") {
      summary.outcome = "failed";
    }
    const ranList = Array.isArray(summary.ran) ? summary.ran : [];
    const failedList = Array.isArray(summary.failed) ? summary.failed : [];
    const deferredList = Array.isArray(summary.deferred) ? summary.deferred : [];
    const skippedList = Array.isArray(summary.skipped) ? summary.skipped : [];
    const ranCount = ranList.length;
    const failedCount = failedList.length;
    const deferredCount = deferredList.length;
    let earliestRetryAtMs: number | null = null;
    for (const item of deferredList) {
      if (item && typeof item === "object" && "next_attempt_at" in item && typeof item.next_attempt_at === "string") {
        const ms = Date.parse(item.next_attempt_at);
        if (Number.isFinite(ms) && (earliestRetryAtMs === null || ms < earliestRetryAtMs)) {
          earliestRetryAtMs = ms;
        }
      }
    }
    const groups: Record<string, { ran: number; failed: number; deferred: number; skipped: number; progress: string }> = {};
    const groupForTask = (task: string) => {
      const colonIdx = task.indexOf(":");
      const key = colonIdx > 0 ? task.slice(0, colonIdx) : task;
      let group = groups[key];
      if (group === undefined) {
        group = { ran: 0, failed: 0, deferred: 0, skipped: 0, progress: "idle" };
        groups[key] = group;
      }
      return group;
    };
    const succeededTasksByGroup = new Map<string, string[]>();
    for (const task of ranList) {
      if (typeof task === "string") {
        const colonIdx = task.indexOf(":");
        const groupKey = colonIdx > 0 ? task.slice(0, colonIdx) : task;
        groupForTask(task).ran += 1;
        const list = succeededTasksByGroup.get(groupKey) ?? [];
        list.push(task);
        succeededTasksByGroup.set(groupKey, list);
      }
    }
    for (const item of failedList) {
      if (item && typeof item === "object" && "task" in item && typeof item.task === "string") {
        groupForTask(item.task).failed += 1;
      }
    }
    const deferredTasksByGroup = new Map<string, string[]>();
    const detailsByGroup = new Map<string, GroupDeferralDetails>();
    for (const item of deferredList) {
      if (item && typeof item === "object" && "task" in item && typeof item.task === "string") {
        const colonIdx = item.task.indexOf(":");
        const groupKey = colonIdx > 0 ? item.task.slice(0, colonIdx) : item.task;
        groupForTask(item.task).deferred += 1;
        const list = deferredTasksByGroup.get(groupKey) ?? [];
        list.push(item.task);
        deferredTasksByGroup.set(groupKey, list);
        // Only publish common counters. Per-league values remain in timer_summary.
        const prev = detailsByGroup.get(groupKey);
        const reason = "defer_reason" in item && typeof item.defer_reason === "string" ? item.defer_reason : null;
        const http = "http_failure_count" in item && typeof item.http_failure_count === "number" ? item.http_failure_count : null;
        const entity = "entity_failure_count" in item && typeof item.entity_failure_count === "number" ? item.entity_failure_count : null;
        detailsByGroup.set(groupKey, {
          defer_reason: prev && prev.defer_reason !== reason ? "mixed" : reason,
          http_failure_count: prev && prev.http_failure_count !== http ? null : http,
          entity_failure_count: prev && prev.entity_failure_count !== entity ? null : entity,
        });
      }
    }
    for (const item of skippedList) {
      if (item && typeof item === "object" && "task" in item && typeof item.task === "string") {
        groupForTask(item.task).skipped += 1;
      }
    }
    for (const group of Object.values(groups)) {
      group.progress = group.failed > 0
        ? "failed"
        : group.deferred > 0 && group.ran > 0
          ? "partial"
          : group.deferred > 0
            ? "all_deferred"
            : group.ran > 0
              ? "completed"
              : "idle";
    }
    const progress: "idle" | "completed" | "partial" | "all_deferred" | "failed" =
      failedCount > 0 || dueMatchErrorCount > 0
        ? "failed"
        : deferredCount > 0 && ranCount > 0
          ? "partial"
          : deferredCount > 0
            ? "all_deferred"
            : ranCount > 0
              ? "completed"
              : "idle";
    const summaryWithProgress = {
      ...summary,
      progress,
      deferred_count: deferredCount,
      groups,
      ...(earliestRetryAtMs === null ? {} : { earliest_retry_at: new Date(earliestRetryAtMs).toISOString() }),
    };
    if (options.quietWhenIdle !== true || scheduled.didWork || dueMatchErrorCount > 0) {
      log({ event: "timer_summary", ...summaryWithProgress });
    }
    const maybeDb = handle.application.db as Partial<Pick<CloudBaseDb, "get" | "add" | "update">> | undefined;
    const resolvedGroupAlertStore = options.groupAlertStore
      ?? handle.groupAlertStore
      ?? (
        mode === "periodic"
        && maybeDb !== undefined
        && typeof maybeDb.get === "function"
        && typeof maybeDb.add === "function"
        && typeof maybeDb.update === "function"
          ? createSchedulerStateGroupAlertStore(maybeDb as Pick<CloudBaseDb, "get" | "add" | "update">, handle.application.namespace)
          : undefined
      );
    if (resolvedGroupAlertStore !== undefined && Object.keys(groups).length > 0) {
      try {
        const invocationId = options.invocationId ?? handle.periodic_instance_id ?? null;
        const roundSeq = options.roundSeq ?? serverNow.getTime();
        let nextState: PersistedGroupAlertState;
        if (typeof resolvedGroupAlertStore.mutate === "function") {
          nextState = await resolvedGroupAlertStore.mutate((prevState) => {
            const evaluated = evaluateGroupAlerts({
              prevState,
              groups,
              deferredTasksByGroup,
              detailsByGroup,
              succeededTasksByGroup,
              invocationId,
              roundSeq,
              serverNow,
            });
            return evaluated.changed ? evaluated.nextState : prevState;
          });
        } else {
          const prevState = await resolvedGroupAlertStore.load();
          const evaluated = evaluateGroupAlerts({
            prevState,
            groups,
            deferredTasksByGroup,
            detailsByGroup,
            succeededTasksByGroup,
            invocationId,
            roundSeq,
            serverNow,
          });
          if (evaluated.changed) {
            await resolvedGroupAlertStore.save(evaluated.nextState);
          }
          nextState = evaluated.nextState;
        }
        // 先在事务内原子持久化状态与 pending_events，再于事务外投递并仅确认对应 event_id。
        const deliveredIdsByGroup = new Map<string, Set<string>>();
        for (const [groupKey, entry] of Object.entries(nextState)) {
          const pending = entry.pending_events ?? [];
          if (pending.length === 0) continue;
          const delivered = new Set<string>();
          for (const ev of pending) {
            if (ev.kind === "open") {
              log({
                level: "error",
                event: "scheduler_group_all_deferred_alert",
                ...ev.payload,
              });
            } else {
              log({
                level: "info",
                event: "scheduler_group_all_deferred_recovered",
                ...ev.payload,
              });
            }
            delivered.add(ev.event_id);
          }
          if (delivered.size > 0) deliveredIdsByGroup.set(groupKey, delivered);
        }
        if (deliveredIdsByGroup.size > 0) {
          if (typeof resolvedGroupAlertStore.acknowledgeEvents === "function") {
            await resolvedGroupAlertStore.acknowledgeEvents(deliveredIdsByGroup);
          } else {
            const latest = await resolvedGroupAlertStore.load();
            const patched: PersistedGroupAlertState = {};
            for (const [groupKey, entry] of Object.entries(latest)) {
              const ackSet = deliveredIdsByGroup.get(groupKey);
              const pending = entry.pending_events ?? [];
              if (ackSet === undefined || pending.length === 0) {
                patched[groupKey] = entry;
                continue;
              }
              const remaining = pending.filter((ev) => !ackSet.has(ev.event_id));
              const { pending_events: _cleared, ...withoutPending } = entry;
              patched[groupKey] = remaining.length > 0 ? { ...withoutPending, pending_events: remaining } : withoutPending;
            }
            await resolvedGroupAlertStore.save(patched);
          }
        }
      } catch (error) {
        log({
          level: "error",
          event: "settlement_health_error",
          stage: "group_alert_state",
          error_code: typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
            ? error.code
            : "GROUP_ALERT_STATE_ERROR",
        });
      }
    }
    if (dueMatchErrorCount > 0) {
      log({
        event: "jobs_tick_due_match_errors",
        due_match_poll_errors: duePollErrors.map(errorDetail),
        due_match_recheck_errors: recheckErrors.map(errorDetail),
        due_match_second_confirm_errors: secondConfirmErrors.map(errorDetail),
      });
    }
    if (dataAnomalyErrors.length > 0) {
      summary.data_anomaly_count = dataAnomalyErrors.length;
    }
    if (mode === "periodic" && !shouldStop() && handle.application.repo.anomalies !== undefined) {
      try {
        const repo = handle.application.repo;
        const anomalyRepo = repo.anomalies;
        if (anomalyRepo === undefined) throw new Error("anomalies repository port 未配置");
        const [todos, anomalyPage] = await Promise.all([
          repo.matches.findSettlementTodos({ limit: 500 }),
          anomalyRepo.findPage({
            status: AnomalyStatus.Open,
            blocking: true,
            after: null,
            limit: 100,
          }),
        ]);
        const health = buildSettlementHealth({
          now: serverNow,
          waiting: todos,
          openBlocking: anomalyPage?.items ?? [],
          openBlockingTruncated: anomalyPage?.has_more ?? false,
          waitingTruncated: todos.length >= 500,
        });
        log({ event: "settlement_health", ...health });
        if (health.alert) {
          log({ event: "settlement_health_alert", level: "error", severity: "error", ...health });
        }
      } catch (error) {
        log({
          event: "settlement_health_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const failed = scheduled.errors.length > 0
      || settlementFailed(scheduled.settlements)
      || timerSummary.outcome === "failed"
      || timerSummary.outcome === "partial"
      || executionDueErrors.length > 0;
    const worker: JobsTickWorkerMetadata = {
      didWork: scheduled.didWork,
      settlementChecked: scheduled.settlementCheck.checked,
      settlementHadWork: scheduled.settlementCheck.hadWork,
      ...(dueMatchPoll === undefined
        ? {}
        : {
            dueMatchPoll: {
              bucket: dueMatchPoll.bucket,
              due: dueMatchPoll.due,
              polled: dueMatchPoll.polled,
              updated: dueMatchPoll.updated,
              frozen: dueMatchPoll.frozen,
              deferred: dueMatchPoll.deferred,
              recheckChecked: dueMatchPoll.recheck.checked,
              recheckErrors: recheckErrors.length,
              secondConfirmChecked: dueMatchPoll.second_confirm.checked,
              secondConfirmErrors: secondConfirmErrors.length,
              errors: duePollErrors.length,
            },
          }),
    };
    return { exitCode: failed ? 1 : 0, summary, worker };
  } finally {
    if (periodicHeartbeatTimer !== undefined) {
      clearInterval(periodicHeartbeatTimer);
      periodicHeartbeatTimer = undefined;
    }
    if (periodicHeartbeatInFlight !== undefined) {
      await periodicHeartbeatInFlight.catch(() => undefined);
    }
    if (periodicHeartbeat !== undefined) {
      const finishNow = new Date();
      let saved = false;
      try {
        await periodicHeartbeat({
          role: "periodic",
          instance_id: handle.periodic_instance_id ?? "periodic",
          boot_id: handle.periodic_boot_id ?? "periodic",
          heartbeat_at: finishNow,
          tick_started_at: null,
          next_wake_at: new Date(finishNow.getTime() + 15 * 60_000),
          build: periodicBuild,
          protocol: 1,
        });
        saved = true;
      } catch {
        saved = false;
      }
      options.onPeriodicFinishHeartbeat?.(saved, finishNow);
    }
  }
}

async function writePeriodicLastSuccess(
  filePath: string,
  payload: { instance_id: string; build: string | null; started_at: string; finished_at: string },
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o750 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const data = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o640);
    let offset = 0;
    while (offset < data.length) {
      const written = await handle.write(data, offset, data.length - offset);
      if (written.bytesWritten <= 0) throw new Error("short write writing last-success.json");
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await chmod(tempPath, 0o640).catch(() => undefined);
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export interface JobsTickOptions {
  env?: Record<string, string | undefined>;
  argv?: string[];
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
  logger?: MainLogger;
  assemble?: (config: GatewayRuntimeConfig) => Promise<JobsTickHandle>;
  stopContext?: JobsTickStopContext;
  periodicStateFile?: string;
  groupAlertStore?: GroupAlertStore;
}

export async function runJobsTick(options: JobsTickOptions = {}): Promise<JobsTickResult> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const logger = options.logger;
  const dedupLog = createDedupLog(options.log ?? (logger !== undefined ? logger.log : stdoutLog));
  const log = dedupLog;
  const tickTaskId = randomUUID();
  const buildValue = env.FOOTBALL_BUILD?.trim() || null;
  const startedAtMs = Date.now();
  const dryRun = hasFlag(argv, "--dry-run");
  const serverNow = (options.now ?? (() => new Date()))();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const periodicStateFile = options.periodicStateFile ?? env.FOOTBALL_PERIODIC_STATE_FILE?.trim() ?? "";
  let handle: JobsTickHandle | undefined;
  let result: JobsTickResult = { exitCode: 1 };
  let failureCode: string | null = null;
  let mode: TickMode = "all";
  let finishHeartbeatSaved = false;
  let finishHeartbeatAt = new Date();
  let activePendingTask: string | null = null;
  const stopContext = options.stopContext;
  const initialInstanceId = env.INVOCATION_ID?.trim() || tickTaskId;
  if (logger !== undefined) {
    logger.log({ level: "info", event: "periodic_started", task_id: tickTaskId, instance_id: initialInstanceId });
    log({ level: "debug", event: "periodic_task_stage", task_id: tickTaskId, stage: "start" });
  }
  try {
    mode = parseTickMode(argv);
    const config = loadGatewayRuntimeConfig(env);
    handle = options.assemble === undefined
      ? createJobsTickHandle(config, env, log)
      : await options.assemble(config);
    const policy = schedulerPolicy(config, handle.application.providerSources.sync_profile);
    log({ ...policy, mode });
    if (logger !== undefined) {
      log({ level: "debug", event: "periodic_task_stage", task_id: tickTaskId, stage: "execute", status: mode });
    }
    const execPromise = executeJobsTick(handle, {
      mode,
      serverNow,
      log,
      dryRun,
      build: buildValue,
      invocationId: env.INVOCATION_ID?.trim() || handle.periodic_instance_id || initialInstanceId,
      ...(options.groupAlertStore === undefined ? {} : { groupAlertStore: options.groupAlertStore }),
      ...(stopContext === undefined ? {} : { stopContext }),
      onActiveTaskChange: (taskName) => {
        activePendingTask = taskName;
      },
      onPeriodicFinishHeartbeat: (saved, finishedAt) => {
        finishHeartbeatSaved = saved;
        finishHeartbeatAt = finishedAt;
      },
    });
    if (stopContext === undefined) {
      result = await execPromise;
    } else {
      result = await new Promise<JobsTickResult>((resolvePromise, rejectPromise) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          rejectPromise(Object.assign(
            new Error(activePendingTask ? `periodic shutdown timed out during ${activePendingTask}` : "periodic shutdown timed out"),
            { code: "SHUTDOWN_TIMEOUT" },
          ));
        };
        if (stopContext.signal.aborted) {
          onAbort();
          return;
        }
        stopContext.signal.addEventListener("abort", onAbort, { once: true });
        execPromise.then(
          (val) => {
            if (settled) return;
            settled = true;
            stopContext.signal.removeEventListener("abort", onAbort);
            resolvePromise(val);
          },
          (err) => {
            if (settled) return;
            settled = true;
            stopContext.signal.removeEventListener("abort", onAbort);
            rejectPromise(err);
          },
        );
      });
    }
    if (logger !== undefined) {
      log({ level: "debug", event: "periodic_task_stage", task_id: tickTaskId, stage: "complete", status: result.exitCode === 0 ? "ok" : "failed" });
    }
    return result;
  } catch (error) {
    failureCode = typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "PERIODIC_FAILED";
    log({
      level: "error",
      event: "jobs_tick_error",
      task_id: tickTaskId,
      error_code: failureCode,
      ...(activePendingTask === null ? {} : { stage: activePendingTask }),
    });
    result = { exitCode: 1 };
    return result;
  } finally {
    let closeFailure: unknown = null;
    if (handle !== undefined) {
      const closeDeadlineMs = stopContext?.deadlineMonoMs();
      const closeTimeoutMs = closeDeadlineMs === null || closeDeadlineMs === undefined
        ? 5_000
        : Math.max(50, Math.min(5_000, Math.round(closeDeadlineMs - performance.now())));
      try {
        await new Promise<void>((resolveClose, rejectClose) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            rejectClose(Object.assign(new Error("periodic handle close timed out"), { code: "CLOSE_TIMEOUT" }));
          }, closeTimeoutMs);
          if (typeof timer.unref === "function") timer.unref();
          handle!.close().then(
            () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolveClose();
            },
            (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              rejectClose(err);
            },
          );
        });
      } catch (error) {
        closeFailure = error;
      }
    }
    const effectiveInstanceId = env.INVOCATION_ID?.trim() || handle?.periodic_instance_id || initialInstanceId;
    if (
      mode === "periodic"
      && !dryRun
      && periodicStateFile.length > 0
      && failureCode === null
      && closeFailure === null
      && result.exitCode === 0
      && finishHeartbeatSaved
    ) {
      try {
        await writePeriodicLastSuccess(periodicStateFile, {
          instance_id: effectiveInstanceId,
          build: buildValue,
          started_at: startedAtIso,
          finished_at: finishHeartbeatAt.toISOString(),
        });
      } catch (error) {
        closeFailure = error;
      }
    }
    dedupLog.flush();
    let loggerCloseFailed = false;
    const isPeriodicFailed = failureCode !== null || closeFailure !== null || result.exitCode !== 0;
    const resolvedErrorCode = failureCode !== null
      ? failureCode
      : result.exitCode !== 0
        ? "PERIODIC_NONZERO"
        : "CLOSE_FAILED";
    if (logger !== undefined) {
      if (isPeriodicFailed) {
        logger.log({
          level: "error",
          event: "periodic_failed",
          task_id: tickTaskId,
          instance_id: effectiveInstanceId,
          error_code: resolvedErrorCode,
          ...(failureCode === null || result.exitCode !== 0 ? { exit_code: result.exitCode } : {}),
          duration_ms: Math.max(0, Date.now() - startedAtMs),
        });
      } else {
        logger.log({
          level: "info",
          event: "periodic_completed",
          task_id: tickTaskId,
          instance_id: effectiveInstanceId,
          exit_code: 0,
          duration_ms: Math.max(0, Date.now() - startedAtMs),
        });
      }
      const closeRes = await closeMainLoggerBounded(
        logger,
        "periodic",
        { timeoutMs: MAIN_LOG_QUEUE_LIMITS.periodic.closeBudgetMs },
        env,
      );
      if (!closeRes.ok) {
        loggerCloseFailed = true;
      }
    }
    if (loggerCloseFailed && result.exitCode === 0 && failureCode === null && closeFailure === null) {
      result.exitCode = 1;
    }
    if (closeFailure !== null && failureCode === null && result.exitCode === 0) {
      throw closeFailure instanceof Error ? closeFailure : new Error("jobs tick close failed");
    }
  }
}

export interface JobsTickEntrypoint {
  start: (stopContext?: JobsTickStopContext) => Promise<JobsTickResult>;
  onceSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  exit: (code: number) => void;
  logError: (message: string) => void;
  shutdownTimeoutMs?: number;
}

export function runJobsTickEntrypoint(deps: JobsTickEntrypoint): void {
  let stopRequested = false;
  let finished = false;
  let exitStarted = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineMonoMs: number | null = null;
  const abortController = new AbortController();
  const finish = (code: number): void => {
    if (exitStarted) return;
    exitStarted = true;
    if (forceTimer !== undefined) clearTimeout(forceTimer);
    if (hardTimer !== undefined) clearTimeout(hardTimer);
    deps.exit(code);
  };
  const onStopSignal = (): void => {
    if (stopRequested) return;
    stopRequested = true;
    const timeoutMs = deps.shutdownTimeoutMs ?? 114_000;
    deadlineMonoMs = performance.now() + timeoutMs;
    forceTimer = setTimeout(() => {
      if (finished) return;
      abortController.abort();
      deps.logError("periodic shutdown timed out");
      finish(1);
    }, timeoutMs);
    if (typeof forceTimer.unref === "function") forceTimer.unref();
    // 保留 1s 退出余量：即便日志/关闭异常，整体也在 TimeoutStopSec=120 内硬退。
    hardTimer = setTimeout(() => {
      if (finished) return;
      finish(1);
    }, timeoutMs + MAIN_LOG_QUEUE_LIMITS.periodic.closeBudgetMs);
    if (typeof hardTimer.unref === "function") hardTimer.unref();
  };
  deps.onceSignal("SIGTERM", onStopSignal);
  deps.onceSignal("SIGINT", onStopSignal);
  const stopContext: JobsTickStopContext = {
    signal: abortController.signal,
    stopRequested: () => stopRequested,
    deadlineMonoMs: () => deadlineMonoMs,
  };
  void deps.start(stopContext).then((result) => {
    finished = true;
    finish(result.exitCode);
  }, (error: unknown) => {
    finished = true;
    deps.logError(error instanceof Error ? error.message : String(error));
    finish(1);
  });
}

function isDirectRun(): boolean {
  try {
    return isMainModule(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const env = process.env;
  let logger: MainLogger | null = null;
  try {
    const configured = resolveConfiguredMainLogService("periodic", env);
    if (configured !== null) {
      logger = await createMainLogger({ role: "periodic", env });
    }
  } catch (error) {
    process.stderr.write(`${formatMainLogConfigError("periodic", error, env)}\n`);
    process.exitCode = 1;
  }
  if (process.exitCode !== 1) {
    runJobsTickEntrypoint({
      start: (stopContext) => runJobsTick({
        env,
        ...(logger === null ? {} : { logger }),
        ...(stopContext === undefined ? {} : { stopContext }),
      }),
      onceSignal: (signal, listener) => {
        process.once(signal, listener);
      },
      exit: (code) => {
        process.exit(code);
      },
      logError: (message) => {
        writeSafeStartupFailure("periodic", env, new Error(message), process.stderr, new Date());
      },
    });
  }
}
