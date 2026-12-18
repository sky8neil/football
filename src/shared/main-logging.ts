import { join } from "node:path";
import {
  LOG_MAX_BYTES,
  LOG_MAX_RECORD_BYTES,
  LOG_RETENTION_HOURS,
  LOG_SERVICE_DIR,
  isMainLogServiceKey,
  createServiceLogger,
  formatSafeStartupFailure,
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
  close(): Promise<void>;
  getStats(): ServiceLoggerStats;
}

export interface CreateMainLoggerOptions {
  role: MainLogServiceKey;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  dir?: string;
  stateFile?: string;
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
    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise !== null) return closePromise;
      closePromise = closeWithBudget(() => injected.close(), limits.closeBudgetMs);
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
    inlineCleanup: options.inlineCleanup ?? (role !== "periodic" && role !== "watchdog"),
    warnMissingLevel: true,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
  });
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closePromise = closeWithBudget(() => logger.close(), limits.closeBudgetMs);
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

function closeWithBudget(operation: () => Promise<void>, budgetMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 归档/排空超出收尾预算时保留源文件，下一次启动继续恢复；不阻塞进程退出。
      resolve();
    }, Math.max(1, budgetMs));
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve().then(operation).then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
