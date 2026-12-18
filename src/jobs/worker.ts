import { loadGatewayRuntimeConfig, type GatewayRuntimeConfig } from "../gateway/config.js";
import {
  createJobsTickHandle,
  executeJobsTick,
  type JobsTickHandle,
  type JobsTickResult,
} from "./tick.js";
import { createDedupLog } from "./log-dedup.js";
import { randomUUID } from "node:crypto";
import {
  MAIN_LOG_QUEUE_LIMITS,
  closeMainLoggerBounded,
  createMainLogger,
  formatMainLogConfigError,
  resolveConfiguredMainLogService,
  type MainLogger,
} from "../shared/main-logging.js";
import { formatSafeStartupFailure, isMainModule } from "../shared/service-logging.js";

const MINUTE_MS = 60_000;
const MINUTE_BOUNDARY_GUARD_MS = 1_000;
const MINUTE_BOUNDARY_OFFSET_MS = 50;
export const JOBS_WORKER_TICK_TIMEOUT_MS = 90_000;
export const WORKER_ACTIVE_INTERVAL_MS = MINUTE_MS;
export const WORKER_MAX_IDLE_SLEEP_MS = 30 * MINUTE_MS;
export const WORKER_PRE_MATCH_WINDOW_MS = 30 * MINUTE_MS;

/**
 * 结算检查是否到期：自动唤醒会先对齐到整分再 +50ms，可能比上次检查后的
 * 30 分钟阈值提前最多约 1 分钟。这里提前一个活跃间隔判断，确保下一次唤醒
 * 不会跨过 30 分钟阈值后又睡满 30 分钟。
 */
export function settlementCheckDue(
  lastSettlementCheckAt: number | null,
  serverNowMs: number,
  settlementPending = false,
): boolean {
  if (lastSettlementCheckAt === null || settlementPending) return true;
  if (!Number.isFinite(lastSettlementCheckAt) || !Number.isFinite(serverNowMs)) return true;
  return serverNowMs - lastSettlementCheckAt >= WORKER_MAX_IDLE_SLEEP_MS - WORKER_ACTIVE_INTERVAL_MS;
}

type JobsWorkerLog = (entry: Record<string, unknown>) => void;
type JobsWorkerFatal = (error: Error) => void;

export interface JobsWorkerOptions {
  env?: Record<string, string | undefined>;
  now?: () => Date;
  log?: JobsWorkerLog;
  assemble?: (config: GatewayRuntimeConfig) => Promise<JobsTickHandle>;
  runTick?: (handle: JobsTickHandle, serverNow: Date) => Promise<JobsTickResult>;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  tickTimeoutMs?: number;
  setTickTimeout?: (callback: () => void, delayMs: number) => unknown;
  clearTickTimeout?: (timer: unknown) => void;
  onFatal?: JobsWorkerFatal;
  stopTimeoutMs?: number;
}

export interface JobsWorkerHandle {
  runOnce(serverNow?: Date): Promise<JobsTickResult | undefined>;
  stop(): Promise<void>;
}

function stdoutLog(entry: Record<string, unknown>): void {
  const safe = { ...entry };
  delete safe.message;
  delete safe.stack;
  delete safe.error_message;
  delete safe.error;
  console.log(JSON.stringify(safe));
}

/**
 * 计算距下一分钟 tick 的等待毫秒数：
 * - 调度目标略跨过整分边界（+50ms），避免 Node `setTimeout` 提前 1–2ms 唤醒落在 `:59.999` 漏掉整分到期比赛；
 * - 若距下一分钟边界不足 1000ms（如被唤醒在 `:59.999`），顺延到下个完整分钟，防止 1ms 重复调度。
 */
export function minuteDelay(nowMs: number): number {
  const mod = ((nowMs % MINUTE_MS) + MINUTE_MS) % MINUTE_MS;
  const remaining = MINUTE_MS - mod;
  const aligned = remaining <= MINUTE_BOUNDARY_GUARD_MS
    ? remaining + MINUTE_MS
    : remaining;
  return aligned + MINUTE_BOUNDARY_OFFSET_MS;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface WorkerWakePlanInput {
  nowMs?: number;
  exitCode?: number;
  settlementPending?: boolean;
  hasPendingSettlement?: boolean;
  forceActive?: boolean;
  nextMatchPollAt?: Date | null;
  nextChampionPollAt?: Date | null;
  settlementDueAt?: Date | number | null;
}

export interface WorkerWakePlan {
  mode: "active" | "idle";
  delayMs: number;
  wakeAtMs: number;
}

function timestampOf(value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null;
  const ms = value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function timestampValue(value: Date | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return timestampOf(value);
}

function alignedMinuteWakeAt(targetMs: number): number {
  return Math.floor(targetMs / MINUTE_MS) * MINUTE_MS + MINUTE_BOUNDARY_OFFSET_MS;
}

export function computeNextWakePlan(input: WorkerWakePlanInput, nowMsInput?: number): WorkerWakePlan {
  const nowMs = nowMsInput ?? input.nowMs;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new TypeError("computeNextWakePlan requires a finite nowMs");
  }
  const settlementPending = input.settlementPending ?? input.hasPendingSettlement;
  const activeDelay = minuteDelay(nowMs);
  const active = (): WorkerWakePlan => ({
    mode: "active",
    delayMs: activeDelay,
    wakeAtMs: nowMs + activeDelay,
  });

  if ((input.exitCode ?? 0) !== 0 || settlementPending === true || input.forceActive === true) {
    return active();
  }

  const nextMatchMs = timestampOf(input.nextMatchPollAt);
  const nextChampionMs = timestampOf(input.nextChampionPollAt);
  if (nextMatchMs !== null && nextMatchMs - nowMs <= WORKER_PRE_MATCH_WINDOW_MS) {
    return active();
  }
  if (nextChampionMs !== null && nextChampionMs - nowMs <= WORKER_ACTIVE_INTERVAL_MS) {
    return active();
  }

  const candidates = [nowMs + WORKER_MAX_IDLE_SLEEP_MS];
  const settlementDueMs = timestampValue(input.settlementDueAt);
  if (settlementDueMs !== null) candidates.push(settlementDueMs);
  if (nextMatchMs !== null) candidates.push(nextMatchMs - WORKER_PRE_MATCH_WINDOW_MS);
  if (nextChampionMs !== null) candidates.push(nextChampionMs);
  const targetMs = Math.min(...candidates);
  const delayMs = Math.max(activeDelay, alignedMinuteWakeAt(targetMs) - nowMs);
  return { mode: "idle", delayMs, wakeAtMs: nowMs + delayMs };
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function resultDidWork(result: JobsTickResult): boolean {
  if (result.worker !== undefined) return result.worker.didWork;
  if (result.exitCode !== 0) return true;
  const summary = result.summary;
  if (summary === undefined) return false;
  const ran = Array.isArray(summary.ran) ? summary.ran : [];
  const failed = Array.isArray(summary.failed) ? summary.failed : [];
  const settlements = typeof summary.settlements === "object" && summary.settlements !== null
    ? summary.settlements as { attempted?: unknown }
    : undefined;
  const errors = typeof summary.error_categories === "object" && summary.error_categories !== null
    ? Object.values(summary.error_categories as Record<string, unknown>)
        .reduce<number>((sum, value) => sum + numberValue(value), 0)
    : 0;
  return ran.length > 0 || failed.length > 0 || numberValue(settlements?.attempted) > 0 || errors > 0;
}

function summaryDbOps(summary: Record<string, unknown> | undefined): number {
  const dbOps = typeof summary?.db_ops === "object" && summary.db_ops !== null
    ? summary.db_ops as { read?: unknown; write?: unknown }
    : undefined;
  return numberValue(dbOps?.read) + numberValue(dbOps?.write);
}

export async function startJobsWorker(options: JobsWorkerOptions = {}): Promise<JobsWorkerHandle> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const dedupLog = createDedupLog(options.log ?? stdoutLog);
  const log = dedupLog;
  const setTimer = options.setTimer
    ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer
    ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const tickTimeoutMs = options.tickTimeoutMs ?? JOBS_WORKER_TICK_TIMEOUT_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? 16_000;
  const setTickTimeout = options.setTickTimeout
    ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTickTimeout = options.clearTickTimeout
    ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const onFatal = options.onFatal ?? (() => {
    process.exit(1);
  });

  let handle: JobsTickHandle | undefined;
  let timer: unknown;
  let stopping = false;
  let active: Promise<JobsTickResult | undefined> | undefined;
  let closePromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let lastSettlementCheckAt: number | null = null;
  let settlementPending = false;
  let heartbeatTimer: unknown;
  let heartbeatActive = false;
  let heartbeatTickStartedAt: Date | null = null;
  let heartbeatNextWakeAt: Date | null = null;
  const instanceId = env.INVOCATION_ID?.trim() || randomUUID();
  const bootId = randomUUID();

  const runTick = options.runTick
    ?? ((tickHandle: JobsTickHandle, serverNow: Date) => executeJobsTick(tickHandle, {
      mode: "realtime",
      serverNow,
      log,
      quietWhenIdle: true,
      settlementCheck: {
        policy: "on_demand",
        due: settlementCheckDue(lastSettlementCheckAt, serverNow.getTime(), settlementPending),
      },
    }));

  const closeHandle = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closePromise = handle === undefined ? Promise.resolve() : handle.close();
    return closePromise;
  };

  const withTickTimeout = <T>(operation: () => Promise<T>, onTimeout: () => T): Promise<T> =>
    new Promise<T>((resolve) => {
      let settled = false;
      let timeoutTimer: unknown;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        clearTickTimeout(timeoutTimer);
        resolve(value);
      };
      timeoutTimer = setTickTimeout(() => {
        if (settled) return;
        settled = true;
        stopping = true;
        if (timer !== undefined) {
          clearTimer(timer);
          timer = undefined;
        }
        log({ event: "jobs_worker_tick_timeout", timeout_ms: tickTimeoutMs });
        // 看门狗会立即杀进程；先把日志去重缓冲的 log_suppressed 汇总补发出去。
        dedupLog?.flush();
        onFatal(new Error(`jobs tick timed out after ${tickTimeoutMs}ms`));
        resolve(onTimeout());
      }, tickTimeoutMs);
      void Promise.resolve().then(operation).then(
        (value) => finish(value),
        (error: unknown) => {
          // 操作本身应自行处理异常；此处仅兜底，超时后不再重新排程。
          log({ event: "jobs_worker_schedule_error", message: errorMessage(error) });
          finish(onTimeout());
        },
      );
    });

  const runOnce = async (
    serverNow: Date = now(),
    timed = true,
  ): Promise<JobsTickResult | undefined> => {
    if (stopping) return undefined;
    if (active !== undefined) {
      log({ event: "jobs_worker_tick_skipped", reason: "previous_tick_running" });
      return undefined;
    }
    const tickHandle = handle;
    if (tickHandle === undefined) return undefined;
    const execute = (): Promise<JobsTickResult> => Promise.resolve()
      .then(() => runTick(tickHandle, serverNow))
      .then(
        (result) => result,
        (error: unknown) => {
          log({ event: "jobs_worker_tick_error", message: errorMessage(error) });
          return { exitCode: 1 } satisfies JobsTickResult;
        },
      );
    const pending = timed
      ? withTickTimeout(execute, () => ({ exitCode: 1 } satisfies JobsTickResult))
      : execute();
    active = pending;
    const taskId = randomUUID();
    const startedAtMs = Date.now();
    try {
      const result = await pending;
      log({
        level: "info",
        event: "worker_tick_summary",
        task_id: taskId,
        status: result.exitCode === 0 ? "ok" : "failed",
        exit_code: result.exitCode,
        duration_ms: Math.max(0, Date.now() - startedAtMs),
      });
      return result;
    } finally {
      if (active === pending) active = undefined;
      heartbeatTickStartedAt = null;
    }
  };

  const scheduleAfterTick = async (
    result: JobsTickResult,
    tickStartedAt: Date,
  ): Promise<void> => {
    if (result.worker?.settlementChecked === true) {
      // 从 tick 开始计时，而不是整个 tick 结束后再计时，避免长 tick 把下一次
      // 结算检查推过 30 分钟窗口。
      lastSettlementCheckAt = tickStartedAt.getTime();
      settlementPending = result.worker.settlementHadWork;
    }

    const queryNow = now();
    const queryNowMs = queryNow.getTime();
    // 查询下界至少覆盖本轮 tick 开始时间：否则 tick 执行期间到期的比赛会被
    // 严格未来查询排除，导致本应立即活跃却睡满 30 分钟。
    const wakeQueryAfter = new Date(
      Math.min(tickStartedAt.getTime(), queryNowMs) - MINUTE_BOUNDARY_GUARD_MS,
    );
    let nextMatchPollAt: Date | null = null;
    let nextChampionPollAt: Date | null = null;
    let queryFailed = false;
    const matchesRepo = handle?.application?.repo?.matches;
    if (matchesRepo?.findEarliestNextPollAt !== undefined) {
      try {
        nextMatchPollAt = await matchesRepo.findEarliestNextPollAt(wakeQueryAfter);
      } catch (error) {
        queryFailed = true;
        log({ event: "jobs_worker_wake_query_error", target: "matches", message: errorMessage(error) });
      }
    }
    const leagueSeasonsRepo = handle?.application?.repo?.leagueSeasons;
    if (leagueSeasonsRepo?.findEarliestChampionPollAt !== undefined) {
      try {
        nextChampionPollAt = await leagueSeasonsRepo.findEarliestChampionPollAt(wakeQueryAfter);
      } catch (error) {
        queryFailed = true;
        log({ event: "jobs_worker_wake_query_error", target: "league_seasons", message: errorMessage(error) });
      }
    }
    if (stopping) return;

    // 查询是异步的，必须在查询结束后重新读取当前时间，避免把心跳和下次唤醒
    // 建在查询开始前的旧时间上（否则实际定时延迟会比日志晚）。
    const wakeNow = now();
    const nowMs = wakeNow.getTime();
    const poll = result.worker?.dueMatchPoll;
    const unprocessedDue = poll !== undefined && (
      poll.bucket === "skipped" ||
      (poll.deferred ?? 0) > 0 ||
      (poll.due > 0 && poll.polled === 0 && poll.frozen === 0 && poll.recheckChecked === 0) ||
      poll.errors > 0 ||
      (poll.recheckErrors ?? 0) > 0 ||
      (poll.secondConfirmErrors ?? 0) > 0
    );
    const plan = computeNextWakePlan({
      nowMs,
      exitCode: result.exitCode,
      settlementPending,
      forceActive: queryFailed || unprocessedDue,
      nextMatchPollAt,
      nextChampionPollAt,
      settlementDueAt: settlementPending || lastSettlementCheckAt === null
        ? null
        : lastSettlementCheckAt + WORKER_MAX_IDLE_SLEEP_MS,
    });
    heartbeatNextWakeAt = new Date(plan.wakeAtMs);
    log({
      level: "debug",
      event: "worker_schedule_decision",
      mode: plan.mode,
      delay_ms: plan.delayMs,
      next_wake_at: heartbeatNextWakeAt.toISOString(),
      worked: resultDidWork(result),
      reason: queryFailed ? "wake_query_failed" : settlementPending ? "settlement_pending" : "scheduled",
    });
    log({
      event: "jobs_worker_heartbeat",
      at: wakeNow.toISOString(),
      mode: plan.mode,
      worked: resultDidWork(result),
      db_ops: summaryDbOps(result.summary),
      duration_ms: numberValue(result.summary?.duration_ms),
      next_wake_in_ms: plan.delayMs,
      next_wake_at: heartbeatNextWakeAt.toISOString(),
    });
    if (stopping) return;
    timer = setTimer(onTimer, plan.delayMs);
  };

  const onTimer = (): void => {
    timer = undefined;
    if (stopping) return;
    void tickAndSchedule();
  };

  const tickAndSchedule = async (): Promise<void> => {
    const tickStartedAt = now();
    heartbeatTickStartedAt = tickStartedAt;
    await withTickTimeout(async () => {
      try {
        const result = await runOnce(tickStartedAt, false);
        if (stopping) return;
        if (result === undefined) {
          // 公开 runOnce 手工轮次与定时 tick 重叠时本轮会被跳过；必须重新排程，
          // 否则手工轮次结束后自动调度链会中断。
          if (timer === undefined) timer = setTimer(onTimer, minuteDelay(now().getTime()));
          return;
        }
        await scheduleAfterTick(result, tickStartedAt);
      } catch (error) {
        log({ event: "jobs_worker_schedule_error", message: errorMessage(error) });
        if (!stopping) timer = setTimer(onTimer, minuteDelay(now().getTime()));
      }
    }, () => undefined);
  };

  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      const stopStartMonoMs = performance.now();
      const businessDeadlineMs = stopStartMonoMs + stopTimeoutMs;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      if (heartbeatTimer !== undefined) {
        clearTimer(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      let activeTimedOut = false;
      if (active !== undefined) {
        const activeWaitMs = Math.max(1, businessDeadlineMs - performance.now());
        const waitResult = await new Promise<"done" | "timeout">((resolve) => {
          let settled = false;
          const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve("timeout");
          }, activeWaitMs);
          if (typeof timeout.unref === "function") timeout.unref();
          void active!.then(
            () => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              resolve("done");
            },
            () => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              resolve("done");
            },
          );
        });
        if (waitResult === "timeout") {
          activeTimedOut = true;
          log({
            level: "warn",
            event: "worker_shutdown_timeout",
            stage: "wait_active",
            task_id: instanceId,
            timeout_ms: stopTimeoutMs,
          });
        }
      }
      let closeError: unknown = null;
      let closeTimedOut = false;
      const remainingForCloseMs = Math.max(1, businessDeadlineMs - performance.now());
      try {
        await new Promise<void>((resolveClose, rejectClose) => {
          let settled = false;
          const closeTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            closeTimedOut = true;
            resolveClose();
          }, remainingForCloseMs);
          if (typeof closeTimer.unref === "function") closeTimer.unref();
          closeHandle().then(
            () => {
              if (settled) return;
              settled = true;
              clearTimeout(closeTimer);
              resolveClose();
            },
            (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(closeTimer);
              rejectClose(err);
            },
          );
        });
        if (closeTimedOut) {
          log({
            level: "warn",
            event: "worker_shutdown_timeout",
            stage: activeTimedOut ? "wait_active_and_close_handle" : "close_handle",
            task_id: instanceId,
            timeout_ms: stopTimeoutMs,
          });
        }
      } catch (error) {
        closeError = error;
      }
      dedupLog.flush();
      log({ event: "jobs_worker_stopped" });
      if (activeTimedOut || closeTimedOut) {
        throw new Error(`worker shutdown timed out after ${stopTimeoutMs}ms`);
      }
      if (closeError !== null) throw closeError instanceof Error ? closeError : new Error("worker close failed");
    })();
    return stopPromise;
  };

  try {
    const config = loadGatewayRuntimeConfig(env);
    handle = options.assemble === undefined
      ? createJobsTickHandle(config, env, log)
      : await options.assemble(config);
  } catch (error) {
    log({ event: "jobs_worker_start_error", message: errorMessage(error) });
    throw error;
  }

  const sendHeartbeat = (): void => {
    if (heartbeatActive || stopping) return;
    const hb = handle?.heartbeatProcess;
    if (hb === undefined) return;
    heartbeatActive = true;
    void hb({
      role: "worker",
      instance_id: instanceId,
      boot_id: bootId,
      heartbeat_at: now(),
      next_wake_at: heartbeatNextWakeAt,
      tick_started_at: heartbeatTickStartedAt,
      build: env.FOOTBALL_BUILD ?? null,
      protocol: 1,
    }).catch(() => undefined).finally(() => {
      heartbeatActive = false;
      if (!stopping) heartbeatTimer = setTimer(sendHeartbeat, 15_000);
    });
  };
  if (handle?.heartbeatProcess !== undefined) {
    sendHeartbeat();
  }
  timer = setTimer(onTimer, minuteDelay(now().getTime()));
  log({ event: "jobs_worker_started", mode: "realtime", instance_id: instanceId });
  return { runOnce, stop };
}

export interface JobsWorkerEntrypoint {
  start: () => Promise<JobsWorkerHandle>;
  onceSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  exit: (code: number) => void;
  logError: (message: string) => void;
}

export function runJobsWorkerEntrypoint(deps: JobsWorkerEntrypoint): void {
  let worker: JobsWorkerHandle | undefined;
  let stopRequested = false;
  let stopStarted = false;

  const beginStop = (target: JobsWorkerHandle): void => {
    if (stopStarted) return;
    stopStarted = true;
    void target.stop().then(() => {
      deps.exit(0);
    }, (error: unknown) => {
      deps.logError(errorMessage(error));
      deps.exit(1);
    });
  };

  const onSignal = (): void => {
    stopRequested = true;
    if (worker !== undefined) beginStop(worker);
  };
  deps.onceSignal("SIGTERM", onSignal);
  deps.onceSignal("SIGINT", onSignal);

  void deps.start().then((started) => {
    worker = started;
    if (stopRequested) beginStop(started);
  }).catch((error: unknown) => {
    deps.logError(errorMessage(error));
    deps.exit(1);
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
  let configError = false;
  try {
    if (resolveConfiguredMainLogService("worker", env) !== null) {
      logger = await createMainLogger({ role: "worker", env });
    }
  } catch (error) {
    configError = true;
    process.stderr.write(`${formatMainLogConfigError("worker", error, env)}\n`);
    process.exitCode = 1;
  }
  if (!configError) {
    runJobsWorkerEntrypoint({
      start: async () => {
        const worker = logger === null
          ? await startJobsWorker({ env })
          : await startJobsWorker({ env, log: logger.log });
        return {
          runOnce: worker.runOnce,
          stop: async () => {
            let stopError: unknown = null;
            try {
              await worker.stop();
            } catch (error) {
              stopError = error;
            }
            const closeRes = await closeMainLoggerBounded(
              logger,
              "worker",
              { timeoutMs: MAIN_LOG_QUEUE_LIMITS.worker.closeBudgetMs },
              env,
            );
            if (stopError !== null) throw stopError;
            if (!closeRes.ok) {
              throw new Error(`worker log close failed: ${closeRes.status}`);
            }
          },
        };
      },
      onceSignal: (signal, listener) => {
        process.once(signal, listener);
      },
      exit: (code) => {
        process.exit(code);
      },
      logError: (message) => {
        process.stderr.write(`${formatSafeStartupFailure("worker", env, new Error(message), new Date())}\n`);
      },
    });
  }
}
