import { CloudBaseAppRepository } from "../infrastructure/cloudbase-app-repository.js";
import { createCountingDb, type DbOpCounter } from "../infrastructure/db-op-counter.js";
import { loadGatewayRuntimeConfig, type GatewayRuntimeConfig } from "../gateway/config.js";
import { buildTimerSummary } from "../cloud-function/timer-summary.js";
import { createApplicationRuntime, type ApplicationRuntime } from "../runtime/application-runtime.js";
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
import { randomUUID } from "node:crypto";
import { createMainLogger, formatMainLogConfigError, resolveConfiguredMainLogService, type MainLogger } from "../shared/main-logging.js";
import { isMainModule, writeSafeStartupFailure } from "../shared/service-logging.js";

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
    }),
    counter: counted.counter,
    heartbeatProcess: (input) => vps.heartbeatProcess(input),
    replayCollectedResults: () => vps.replayCollectedResults(),
    periodic_instance_id: periodicInstanceId,
    periodic_boot_id: periodicBootId,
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

export async function executeJobsTick(
  handle: JobsTickHandle,
  options: JobsTickExecutionOptions,
): Promise<JobsTickResult> {
  const { mode, serverNow, log } = options;
  if (options.dryRun !== true) {
    await handle.replayCollectedResults?.().catch(() => undefined);
  }
  const periodicHeartbeat = mode === "periodic" && options.dryRun !== true
    ? handle.heartbeatProcess
    : undefined;
  if (periodicHeartbeat !== undefined) {
    await periodicHeartbeat({
      role: "periodic",
      instance_id: handle.periodic_instance_id ?? "periodic",
      boot_id: handle.periodic_boot_id ?? "periodic",
      heartbeat_at: serverNow,
      tick_started_at: serverNow,
      next_wake_at: new Date(serverNow.getTime() + 15 * 60_000),
      build: process.env.FOOTBALL_BUILD ?? null,
      protocol: 1,
    }).catch(() => undefined);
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
    const timerSummary = buildTimerSummary({
      taskTypes: TIMER_TASK_TYPES,
      provider: providerScheduleSummary(scheduled.providerData),
      settlements: scheduled.settlements,
      dbOps,
      durationMs: Date.now() - startedAt,
      errors: [...scheduled.errors, ...duePollErrors, ...recheckErrors, ...secondConfirmErrors],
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
    if (options.quietWhenIdle !== true || scheduled.didWork || dueMatchErrorCount > 0) {
      log({ event: "timer_summary", ...summary });
    }
    if (dueMatchErrorCount > 0) {
      log({
        event: "jobs_tick_due_match_errors",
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
      || dueMatchErrorCount > 0;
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
    if (periodicHeartbeat !== undefined) {
      const finishNow = new Date();
      await periodicHeartbeat({
        role: "periodic",
        instance_id: handle.periodic_instance_id ?? "periodic",
        boot_id: handle.periodic_boot_id ?? "periodic",
        heartbeat_at: finishNow,
        tick_started_at: null,
        next_wake_at: new Date(finishNow.getTime() + 15 * 60_000),
        build: process.env.FOOTBALL_BUILD ?? null,
        protocol: 1,
      }).catch(() => undefined);
    }
  }
}

export async function runJobsTick(options: JobsTickOptions = {}): Promise<JobsTickResult> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const logger = options.logger;
  const dedupLog = createDedupLog(options.log ?? (logger !== undefined ? logger.log : stdoutLog));
  const log = dedupLog;
  const tickTaskId = randomUUID();
  const startedAtMs = Date.now();
  const dryRun = hasFlag(argv, "--dry-run");
  const serverNow = (options.now ?? (() => new Date()))();
  let handle: JobsTickHandle | undefined;
  let result: JobsTickResult = { exitCode: 1 };
  let failureCode: string | null = null;
  let mode: TickMode = "all";
  if (logger !== undefined) {
    logger.log({ level: "info", event: "periodic_started", task_id: tickTaskId, instance_id: env.INVOCATION_ID?.trim() || tickTaskId });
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
    result = await executeJobsTick(handle, { mode, serverNow, log, dryRun });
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
      message: error instanceof Error ? error.message : String(error),
    });
    result = { exitCode: 1 };
    return result;
  } finally {
    let closeFailure: unknown = null;
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (error) {
        closeFailure = error;
      }
    }
    dedupLog.flush();
    if (logger !== undefined) {
      if (failureCode !== null || closeFailure !== null) {
        logger.log({
          level: "error",
          event: "periodic_failed",
          task_id: tickTaskId,
          error_code: failureCode ?? "CLOSE_FAILED",
          duration_ms: Math.max(0, Date.now() - startedAtMs),
        });
      } else {
        logger.log({
          level: result.exitCode === 0 ? "info" : "error",
          event: "periodic_completed",
          task_id: tickTaskId,
          exit_code: result.exitCode,
          duration_ms: Math.max(0, Date.now() - startedAtMs),
        });
      }
      await logger.flush().catch(() => undefined);
      await logger.close().catch(() => undefined);
    }
    if (closeFailure !== null) {
      throw closeFailure instanceof Error ? closeFailure : new Error("jobs tick close failed");
    }
  }
}

export interface JobsTickEntrypoint {
  start: () => Promise<JobsTickResult>;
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
  const finish = (code: number): void => {
    if (exitStarted) return;
    exitStarted = true;
    if (forceTimer !== undefined) clearTimeout(forceTimer);
    deps.exit(code);
  };
  deps.onceSignal("SIGTERM", () => {
    if (stopRequested) return;
    stopRequested = true;
    const timeoutMs = deps.shutdownTimeoutMs ?? 114_000;
    forceTimer = setTimeout(() => {
      if (finished) return;
      deps.logError("periodic shutdown timed out");
      finish(1);
    }, timeoutMs);
    if (typeof forceTimer.unref === "function") forceTimer.unref();
  });
  deps.onceSignal("SIGINT", () => {
    if (stopRequested) return;
    stopRequested = true;
    const timeoutMs = deps.shutdownTimeoutMs ?? 114_000;
    forceTimer = setTimeout(() => {
      if (finished) return;
      deps.logError("periodic shutdown timed out");
      finish(1);
    }, timeoutMs);
    if (typeof forceTimer.unref === "function") forceTimer.unref();
  });
  void deps.start().then((result) => {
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
      start: () => runJobsTick({
        env,
        ...(logger === null ? {} : { logger }),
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
