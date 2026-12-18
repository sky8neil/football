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
