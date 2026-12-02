import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { loadGatewayRuntimeConfig, type GatewayRuntimeConfig } from "../gateway/config.js";
import {
  createJobsTickHandle,
  executeJobsTick,
  type JobsTickHandle,
  type JobsTickResult,
} from "./tick.js";

const MINUTE_MS = 60_000;
const MINUTE_BOUNDARY_GUARD_MS = 1_000;
const MINUTE_BOUNDARY_OFFSET_MS = 50;
export const JOBS_WORKER_TICK_TIMEOUT_MS = 150_000;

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
}

export interface JobsWorkerHandle {
  runOnce(serverNow?: Date): Promise<JobsTickResult | undefined>;
  stop(): Promise<void>;
}

function stdoutLog(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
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

export async function startJobsWorker(options: JobsWorkerOptions = {}): Promise<JobsWorkerHandle> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? stdoutLog;
  const setTimer = options.setTimer
    ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer
    ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const tickTimeoutMs = options.tickTimeoutMs ?? JOBS_WORKER_TICK_TIMEOUT_MS;
  const setTickTimeout = options.setTickTimeout
    ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTickTimeout = options.clearTickTimeout
    ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const onFatal = options.onFatal ?? (() => {
    process.exit(1);
  });
  const runTick = options.runTick
    ?? ((handle: JobsTickHandle, serverNow: Date) => executeJobsTick(handle, {
      mode: "realtime",
      serverNow,
      log,
    }));

  let handle: JobsTickHandle | undefined;
  let timer: unknown;
  let stopping = false;
  let active: Promise<JobsTickResult | undefined> | undefined;
  let closePromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  const closeHandle = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closePromise = handle === undefined ? Promise.resolve() : handle.close();
    return closePromise;
  };

  const runOnce = async (serverNow: Date = now()): Promise<JobsTickResult | undefined> => {
    if (stopping) return undefined;
    if (active !== undefined) {
      log({ event: "jobs_worker_tick_skipped", reason: "previous_tick_running" });
      return undefined;
    }
    const tickHandle = handle;
    if (tickHandle === undefined) return undefined;
    const pending = new Promise<JobsTickResult>((resolve) => {
      let settled = false;
      let timeoutTimer: unknown;
      const finish = (result: JobsTickResult): void => {
        if (settled) return;
        settled = true;
        clearTickTimeout(timeoutTimer);
        resolve(result);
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
        onFatal(new Error(`jobs tick timed out after ${tickTimeoutMs}ms`));
        resolve({ exitCode: 1 } satisfies JobsTickResult);
      }, tickTimeoutMs);
      void Promise.resolve()
        .then(() => runTick(tickHandle, serverNow))
        .then(
          (result) => finish(result),
          (error: unknown) => {
            if (settled) return;
            log({ event: "jobs_worker_tick_error", message: errorMessage(error) });
            finish({ exitCode: 1 } satisfies JobsTickResult);
          },
        );
    });
    active = pending;
    try {
      return await pending;
    } finally {
      if (active === pending) active = undefined;
    }
  };

  const scheduleNext = (): void => {
    if (stopping) return;
    timer = setTimer(() => {
      timer = undefined;
      if (stopping) return;
      scheduleNext();
      void runOnce();
    }, minuteDelay(now().getTime()));
  };

  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      if (active !== undefined) {
        await active.catch(() => undefined);
      }
      await closeHandle();
      log({ event: "jobs_worker_stopped" });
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

  scheduleNext();
  log({ event: "jobs_worker_started", mode: "realtime" });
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
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  runJobsWorkerEntrypoint({
    start: () => startJobsWorker(),
    onceSignal: (signal, listener) => {
      process.once(signal, listener);
    },
    exit: (code) => {
      process.exit(code);
    },
    logError: (message) => {
      console.error(message);
    },
  });
}
