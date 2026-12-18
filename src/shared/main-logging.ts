import { join } from "node:path";
import {
  LOG_MAX_BYTES,
  LOG_MAX_RECORD_BYTES,
  LOG_RETENTION_HOURS,
  LOG_SERVICE_DIR,
  isMainLogServiceKey,
  createServiceLogger,
  formatSafeStartupFailure,
  type LoggerCloseOptions,
  type LoggerCloseResult,
  type LogMode,
  type MainLogServiceKey,
  type ServiceLogger,
  type ServiceLoggerStats,
} from "./service-logging.js";

export const MAIN_LOG_QUEUE_LIMITS: Readonly<Record<MainLogServiceKey, {
  timeoutStopSec: number;
  queueMaxBytes: number;
  queueMaxRecords: number;
  closeBudgetMs: number;
}>> = {
  api: { timeoutStopSec: 30, queueMaxBytes: 8 * 1024 * 1024, queueMaxRecords: 8192, closeBudgetMs: 3_000 },
  worker: { timeoutStopSec: 20, queueMaxBytes: 4 * 1024 * 1024, queueMaxRecords: 4096, closeBudgetMs: 3_000 },
  ops: { timeoutStopSec: 30, queueMaxBytes: 2 * 1024 * 1024, queueMaxRecords: 2048, closeBudgetMs: 3_000 },
  periodic: { timeoutStopSec: 120, queueMaxBytes: 4 * 1024 * 1024, queueMaxRecords: 4096, closeBudgetMs: 5_000 },
  watchdog: { timeoutStopSec: 10, queueMaxBytes: 512 * 1024, queueMaxRecords: 512, closeBudgetMs: 1_000 },
};

export const MAIN_LOG_STATE_FILENAME = ".football-log-state.json";
export const MAIN_LOG_EVIDENCE_FILENAME = ".last-log-evidence.json";
export const MAIN_ROLE_EVIDENCE_EVENTS: Readonly<Record<MainLogServiceKey, readonly string[]>> = {
  api: ["api_started"],
  worker: ["jobs_worker_started"],
  ops: ["ops_started"],
  periodic: ["periodic_completed"],
  watchdog: [],
};

export class MainLogConfigError extends Error {
  readonly code = "INVALID_LOG_SERVICE";
  constructor(readonly role: MainLogServiceKey, readonly configured: string) {
    super(`FOOTBALL_LOG_SERVICE does not match entry role ${role}`);
    this.name = "MainLogConfigError";
  }
}

export interface MainLogger {
  readonly role: MainLogServiceKey;
  readonly dir: string;
  readonly mode: LogMode;
  log(entry: Record<string, unknown>): void;
  flush(): Promise<void>;
  close(options?: LoggerCloseOptions): Promise<LoggerCloseResult>;
  getStats(): ServiceLoggerStats;
}

export interface CreateMainLoggerOptions {
  role: MainLogServiceKey;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  dir?: string;
    stateFile?: string;
  evidenceFile?: string;
  inlineCleanup?: boolean;
  stderr?: { write(chunk: string): unknown };
  /** 测试可注入既有日志器；保留其 log/flush/close/getStats 行为。 */
  logger?: ServiceLogger;
}

/** 读取 FOOTBALL_LOG_SERVICE：缺失返回 null（保持手工 CLI 行为），非法或不匹配抛配置错误。 */
export function resolveConfiguredMainLogService(
  role: MainLogServiceKey,
  env: Record<string, string | undefined> = process.env,
): MainLogServiceKey | null {
  const raw = typeof env.FOOTBALL_LOG_SERVICE === "string" ? env.FOOTBALL_LOG_SERVICE.trim() : "";
  if (raw.length === 0) return null;
  if (!isMainLogServiceKey(raw) || raw !== role) {
    throw new MainLogConfigError(role, raw.slice(0, 32));
  }
  return role;
}

export function formatMainLogConfigError(role: MainLogServiceKey, error: unknown, env: Record<string, string | undefined> = process.env): string {
  const code = typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "INVALID_LOG_CONFIG";
  const message = error instanceof Error ? error.message : String(error);
  return formatSafeStartupFailure(role, env, Object.assign(new Error(message), { code }), new Date());
}

export async function createMainLogger(options: CreateMainLoggerOptions): Promise<MainLogger> {
  const { role } = options;
  const env = options.env ?? process.env;
  const limits = MAIN_LOG_QUEUE_LIMITS[role];
  if (options.logger !== undefined) {
    const injected = options.logger;
    let closePromise: Promise<LoggerCloseResult> | null = null;
    const close = (closeOptions: LoggerCloseOptions = {}): Promise<LoggerCloseResult> => {
      if (closePromise !== null) return closePromise;
      const effectiveDeadline = computeEffectiveDeadline(limits.closeBudgetMs, closeOptions);
      closePromise = closeInjectedWithBudget(
        role,
        injected,
        effectiveDeadline,
        closeOptions.signal,
        options.stderr ?? process.stderr,
        options.env ?? process.env,
      );
      return closePromise;
    };
    return {
      role,
      dir: injected.dir,
      mode: injected.mode,
      log: injected.log,
      flush: () => injected.flush(),
      close,
      getStats: () => injected.getStats(),
    };
  }
  const dir = options.dir ?? LOG_SERVICE_DIR[role];
  const build = env.FOOTBALL_BUILD?.trim() || "dev";
  const logger = await createServiceLogger({
    service: role,
    env,
    node: "A",
    build,
    dir,
    maxBytes: LOG_MAX_BYTES,
    retentionHours: LOG_RETENTION_HOURS,
    maxRecordBytes: LOG_MAX_RECORD_BYTES,
    queueMaxBytes: limits.queueMaxBytes,
    queueMaxRecords: limits.queueMaxRecords,
    stateFile: options.stateFile ?? join(dir, MAIN_LOG_STATE_FILENAME),
    ...(MAIN_ROLE_EVIDENCE_EVENTS[role].length > 0
      ? {
          evidenceFile: options.evidenceFile ?? join(dir, MAIN_LOG_EVIDENCE_FILENAME),
          evidenceEvents: MAIN_ROLE_EVIDENCE_EVENTS[role],
        }
      : {}),
    inlineCleanup: options.inlineCleanup ?? (role !== "periodic" && role !== "watchdog"),
    warnMissingLevel: true,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
  });
  let closePromise: Promise<LoggerCloseResult> | null = null;
  const close = (closeOptions: LoggerCloseOptions = {}): Promise<LoggerCloseResult> => {
    if (closePromise !== null) return closePromise;
    const effectiveDeadline = computeEffectiveDeadline(limits.closeBudgetMs, closeOptions);
    closePromise = logger.close({
      deadlineMs: effectiveDeadline,
      ...(closeOptions.signal === undefined ? {} : { signal: closeOptions.signal }),
    });
    return closePromise;
  };
  return {
    role,
    dir: logger.dir,
    mode: logger.mode,
    log: logger.log,
    flush: () => logger.flush(),
    close,
    getStats: () => logger.getStats(),
  };
}

function computeEffectiveDeadline(roleBudgetMs: number, options: LoggerCloseOptions): number {
  const nowMono = performance.now();
  let deadline = nowMono + roleBudgetMs;
  if (typeof options.deadlineMs === "number" && Number.isFinite(options.deadlineMs)) {
    deadline = Math.min(deadline, options.deadlineMs);
  }
  if (typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)) {
    deadline = Math.min(deadline, nowMono + Math.max(0, options.timeoutMs));
  }
  return deadline;
}

async function closeInjectedWithBudget(
  role: MainLogServiceKey,
  injected: ServiceLogger,
  deadlineMs: number,
  signal: AbortSignal | undefined,
  stderr: { write(chunk: string): unknown },
  env: Record<string, string | undefined>,
): Promise<LoggerCloseResult> {
  const remainingQueued = (): number => {
    try {
      const stats = injected.getStats?.();
      return typeof stats?.queued_records === "number" ? stats.queued_records : 0;
    } catch {
      return 0;
    }
  };
  if (signal?.aborted || performance.now() >= deadlineMs) {
    const queued = remainingQueued();
    try {
      stderr.write(`${formatSafeStartupFailure(role, env, Object.assign(new Error("log close aborted"), { code: "LOG_UNFLUSHED" }), new Date())}\n`);
    } catch {
      // ignore stderr error
    }
    return { status: "unflushed", ok: false, remainingQueued: queued, errorCode: "LOG_UNFLUSHED" };
  }
  return await new Promise<LoggerCloseResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (res: LoggerCloseResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    const onAbort = (): void => {
      const queued = remainingQueued();
      try {
        stderr.write(`${formatSafeStartupFailure(role, env, Object.assign(new Error("log close deadline exceeded"), { code: "LOG_UNFLUSHED" }), new Date())}\n`);
      } catch {
        // ignore stderr error
      }
      finish({ status: "unflushed", ok: false, remainingQueued: queued, errorCode: "LOG_UNFLUSHED" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(onAbort, Math.max(1, Math.ceil(deadlineMs - performance.now())));
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve()
      .then(async () => {
        const res = await injected.close({ deadlineMs, ...(signal === undefined ? {} : { signal }) });
        if (res && typeof res === "object" && "status" in res) return res;
        return { status: "closed" as const, ok: true, remainingQueued: 0 };
      })
      .then(
        (res) => finish(res),
        (error: unknown) => {
          try {
            stderr.write(`${formatSafeStartupFailure(role, env, error, new Date())}\n`);
          } catch {
            // ignore stderr error
          }
          finish({ status: "failed", ok: false, remainingQueued: remainingQueued(), errorCode: "LOG_CLOSE_FAILED" });
        },
      );
  });
}

/** 解析角色环境并在 systemd 配置了 FOOTBALL_LOG_SERVICE 时创建文件日志器；手工运行返回 null。 */
export async function resolveMainLogger(
  role: MainLogServiceKey,
  env: Record<string, string | undefined> = process.env,
  options: Omit<CreateMainLoggerOptions, "role" | "env"> = {},
): Promise<MainLogger | null> {
  const configured = resolveConfiguredMainLogService(role, env);
  if (configured === null) return null;
  return createMainLogger({ ...options, role, env });
}

export async function closeMainLoggerBounded(
  logger: MainLogger | null | undefined,
  role: MainLogServiceKey,
  options: LoggerCloseOptions = {},
  env: Record<string, string | undefined> = process.env,
  stderr: { write(chunk: string): unknown } = process.stderr,
): Promise<LoggerCloseResult> {
  if (logger === null || logger === undefined) {
    return { status: "closed", ok: true, remainingQueued: 0 };
  }
  const budgetMs = MAIN_LOG_QUEUE_LIMITS[role].closeBudgetMs;
  const effectiveDeadline = computeEffectiveDeadline(budgetMs, options);
  const remaining = Math.max(1, Math.ceil(effectiveDeadline - performance.now()));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  return await new Promise<LoggerCloseResult>((resolve) => {
    const finish = (res: LoggerCloseResult) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onTimeout);
      resolve(res);
    };
    const onTimeout = () => {
      let queued = 0;
      try {
        queued = logger.getStats?.()?.queued_records ?? 0;
      } catch {
        queued = 0;
      }
      try {
        stderr.write(`${formatSafeStartupFailure(role, env, Object.assign(new Error("log close timed out"), { code: "LOG_UNFLUSHED" }), new Date())}\n`);
      } catch {
        // ignore
      }
      finish({ status: "unflushed", ok: false, remainingQueued: queued, errorCode: "LOG_UNFLUSHED" });
    };
    if (options.signal?.aborted) {
      onTimeout();
      return;
    }
    options.signal?.addEventListener("abort", onTimeout, { once: true });
    timer = setTimeout(onTimeout, remaining);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve()
      .then(() => logger.close({ deadlineMs: effectiveDeadline, ...(options.signal === undefined ? {} : { signal: options.signal }) }))
      .then(
        (res) => {
          if (res && typeof res === "object" && "ok" in res) {
            finish(res);
          } else {
            finish({ status: "closed", ok: true, remainingQueued: 0 });
          }
        },
        (error: unknown) => {
          try {
            stderr.write(`${formatSafeStartupFailure(role, env, error, new Date())}\n`);
          } catch {
            // ignore
          }
          finish({ status: "failed", ok: false, remainingQueued: 0, errorCode: "LOG_CLOSE_FAILED" });
        },
      );
  });
}
