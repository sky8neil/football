import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { CloudBaseAppRepository } from "../infrastructure/cloudbase-app-repository.js";
import { createCountingDb, type DbOpCounter } from "../infrastructure/db-op-counter.js";
import { loadGatewayRuntimeConfig, type GatewayRuntimeConfig } from "../gateway/config.js";
import { buildTimerSummary } from "../cloud-function/timer-summary.js";
import { createApplicationRuntime, type ApplicationRuntime } from "../runtime/application-runtime.js";
import type { ProxyRouter, ProxyRouterRole } from "../provider/proxy-router.js";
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
import { resolveMatchDisplayLabel } from "../infrastructure/telegram-alert.js";
import { effectiveRefreshMinutes, schedulerTickMinutes } from "../sync/deploy-target.js";
import { taskIntervalMinutes, type ProviderJobProfile } from "../sync/config.js";
import { createDedupLog } from "./log-dedup.js";
import {
  getProcessLogger,
  initProcessLogging,
  parseLogConfig,
} from "../infrastructure/logger.js";
import {
  PROVIDER_SHORT_CIRCUIT_OPEN,
  PROXY_ALL_DOWN,
  getOperationalErrorCode,
  isProxyOrCircuitError,
} from "../provider/operational-errors.js";

export interface JobsTickHandle {
  application: ApplicationRuntime;
  counter: DbOpCounter;
  proxyRouter?: ProxyRouter;
  close(): Promise<void>;
}

export interface JobsTickOptions {
  env?: Record<string, string | undefined>;
  argv?: string[];
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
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
  console.log(JSON.stringify(entry));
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
  options: { proxyRole?: ProxyRouterRole } = {},
): JobsTickHandle {
  if (config.repository_backend !== "postgres" || config.postgres_repository === null) {
    throw new Error("jobs:tick requires FOOTBALL_REPOSITORY_BACKEND=postgres");
  }
  const postgres = config.postgres_repository;
  const vps = createVpsRuntime({ postgres, env, proxyRole: options.proxyRole ?? "reader" });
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
      proxyRouter: vps.proxyRouter,
    }),
    counter: counted.counter,
    proxyRouter: vps.proxyRouter,
    close: () => vps.close(),
  };
}

export interface JobsTickExecutionOptions {
  mode: TickMode;
  serverNow: Date;
  log: (entry: Record<string, unknown>) => void;
  dryRun?: boolean;
  quietWhenIdle?: boolean;
  settlementCheck?: SettlementCheckPolicy;
}

function aggregateSkipped(
  skipped: unknown,
): { count: number; by_reason: Record<string, number> } {
  const rows = Array.isArray(skipped) ? skipped : [];
  const byReason: Record<string, number> = {};
  for (const row of rows) {
    const reason =
      typeof row === "object" && row !== null && typeof (row as { reason?: unknown }).reason === "string"
        ? (row as { reason: string }).reason
        : "unknown";
    byReason[reason] = (byReason[reason] ?? 0) + 1;
  }
  return { count: rows.length, by_reason: byReason };
}

const DB_OPS_COLLECTION_DETAIL_THRESHOLD = 50;

export async function executeJobsTick(
  handle: JobsTickHandle,
  options: JobsTickExecutionOptions,
): Promise<JobsTickResult> {
  const { mode, serverNow, log } = options;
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
  const allErrors = [...scheduled.errors, ...duePollErrors, ...recheckErrors, ...secondConfirmErrors];
  const registrySkipped = handle.application.providerRegistry.getTickSkippedCounters?.() ?? {
    skipped_budget: 0,
    skipped_circuit_open: 0,
    skipped_proxy_all_down: 0,
  };
  let errorProxyAllDown = 0;
  let errorCircuitOpen = 0;
  for (const err of allErrors) {
    const code = getOperationalErrorCode(err);
    if (code === PROXY_ALL_DOWN) errorProxyAllDown += 1;
    else if (code === PROVIDER_SHORT_CIRCUIT_OPEN) errorCircuitOpen += 1;
  }
  const skippedProxyAllDown = Math.max(registrySkipped.skipped_proxy_all_down, errorProxyAllDown);
  const skippedCircuitOpen = Math.max(registrySkipped.skipped_circuit_open, errorCircuitOpen);
  const degradedByCircuit = skippedProxyAllDown > 0 || skippedCircuitOpen > 0;
  const nonCircuitErrors = allErrors.filter((err) => !isProxyOrCircuitError(err));

  const timerSummary = buildTimerSummary({
    taskTypes: TIMER_TASK_TYPES,
    provider: providerScheduleSummary(scheduled.providerData),
    settlements: scheduled.settlements,
    dbOps,
    durationMs: Date.now() - startedAt,
    errors: allErrors,
  });

  const debugEnabled = getProcessLogger().isDebugEnabled();
  const totalDbOps = dbOps.read + dbOps.write;
  const summary: Record<string, unknown> = {
    ...timerSummary,
    mode,
  };
  if (debugEnabled) {
    summary.wired_periodic_tasks = WIRED_PERIODIC_TASKS;
    summary.unwired_periodic_tasks = UNWIRED_PERIODIC_TASKS;
    summary.settlement_orchestration_tasks = SETTLEMENT_ORCHESTRATION_TASKS;
    summary.fifteen_items_complete = true;
  } else {
    delete summary.task_types;
    summary.skipped = aggregateSkipped(timerSummary.skipped);
    if (totalDbOps < DB_OPS_COLLECTION_DETAIL_THRESHOLD) {
      delete summary.db_ops_by_collection;
    }
  }
  if (skippedCircuitOpen > 0) {
    summary.skipped_circuit_open = skippedCircuitOpen;
  }
  if (skippedProxyAllDown > 0) {
    summary.skipped_proxy_all_down = skippedProxyAllDown;
  }
  if (registrySkipped.skipped_budget > 0) {
    summary.skipped_budget = registrySkipped.skipped_budget;
  }

  const hasSettlementFailure = settlementFailed(scheduled.settlements);
  const providerFailedList = Array.isArray(timerSummary.failed) ? timerSummary.failed : [];
  if (degradedByCircuit && !hasSettlementFailure && nonCircuitErrors.length === 0 && providerFailedList.length === 0) {
    summary.outcome = "degraded";
  } else if (dueMatchErrorCount > 0 && summary.outcome === "ok") {
    summary.outcome = "failed";
  }
  if (options.quietWhenIdle !== true || scheduled.didWork || dueMatchErrorCount > 0 || degradedByCircuit) {
    log({ event: "timer_summary", ...summary });
  }
  if (dueMatchErrorCount > 0) {
    log({
      event: "jobs_tick_due_match_errors",
      severity: "error",
      due_match_poll_errors: duePollErrors.map(errorDetail),
      due_match_recheck_errors: recheckErrors.map(errorDetail),
      due_match_second_confirm_errors: secondConfirmErrors.map(errorDetail),
    });
  }
  if (mode === "periodic" && handle.application.repo.anomalies !== undefined) {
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
        log({ event: "settlement_health_alert", severity: "error", ...health });
      }
      const telegramAlert = handle.application.telegramAlert;
      if (telegramAlert?.isEnabled() === true) {
        const blockingItems = anomalyPage?.items ?? [];
        const blockingMatchIds = [...new Set(blockingItems.map((item) => item.match_id))];
        const matchLabels: Record<string, string> = {};
        if (health.alert && blockingMatchIds.length > 0 && typeof repo.matches.findById === "function") {
          for (const matchId of blockingMatchIds.slice(0, 10)) {
            const match = await repo.matches.findById(matchId);
            if (match !== null) {
              matchLabels[matchId] = await resolveMatchDisplayLabel(repo, match);
            }
          }
        }
        await telegramAlert.notifySettlementHealth({
          waitingOver30m: health.waiting_over_30m,
          openBlockingAnomalies: health.open_blocking_anomalies,
          blockingMatchIds,
          matchLabels,
          oldestWaitingMinutes: health.oldest_waiting_minutes,
          alert: health.alert,
          serverNow,
        });
      }
    } catch (error) {
      log({
        event: "settlement_health_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const telegramAlert = handle.application.telegramAlert;
  if (telegramAlert?.isEnabled() === true) {
    try {
      await telegramAlert.maybeSendDailyMatchReminders(serverNow);
    } catch (error) {
      log({
        event: "telegram_alert_daily_reminder_error",
        level: "warn",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const failed = summary.outcome !== "degraded" && (
    scheduled.errors.length > 0
    || hasSettlementFailure
    || timerSummary.outcome === "failed"
    || timerSummary.outcome === "partial"
    || dueMatchErrorCount > 0
  );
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
}

export async function runJobsTick(options: JobsTickOptions = {}): Promise<JobsTickResult> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const logConfig = parseLogConfig(env, "football-jobs");
  const dedupLog =
    options.log === undefined && logConfig.level !== "debug"
      ? createDedupLog(stdoutLog, {
        shouldDrop: (entry) => entry.level === "debug" && !getProcessLogger().isDebugEnabled(),
      })
      : undefined;
  const log = options.log ?? dedupLog ?? stdoutLog;
  const dryRun = hasFlag(argv, "--dry-run");
  const serverNow = (options.now ?? (() => new Date()))();
  const startedAt = Date.now();
  let resolvedMode: TickMode | "unknown" = "unknown";
  let exitCode = 1;
  let handle: JobsTickHandle | undefined;
  try {
    const mode = parseTickMode(argv);
    resolvedMode = mode;
    const config = loadGatewayRuntimeConfig(env);
    handle = options.assemble === undefined
      ? createJobsTickHandle(config, env, log)
      : await options.assemble(config);
    const policy = schedulerPolicy(config, handle.application.providerSources.sync_profile);
    log({ ...policy, mode });
    const result = await executeJobsTick(handle, { mode, serverNow, log, dryRun });
    exitCode = result.exitCode;
    return result;
  } catch (error) {
    log({
      event: "jobs_tick_error",
      message: error instanceof Error ? error.message : String(error),
    });
    exitCode = 1;
    return { exitCode: 1 };
  } finally {
    const processLogger = getProcessLogger();
    if (processLogger.isDebugEnabled()) {
      processLogger.debug({
        event: "tick_step_debug",
        mode: resolvedMode,
        dry_run: dryRun,
        duration_ms: Math.max(0, Date.now() - startedAt),
        exit_code: exitCode,
      });
    }
    if (handle !== undefined) await handle.close();
    dedupLog?.flush();
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const realpathOrSelf = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return realpathOrSelf(fileURLToPath(import.meta.url)) === realpathOrSelf(resolve(entry));
}

if (isDirectRun()) {
  const processLogger = initProcessLogging({ defaultService: "football-jobs" });
  void runJobsTick()
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .finally(() => processLogger.close());
}
