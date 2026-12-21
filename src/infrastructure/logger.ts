import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { format as utilFormat } from "node:util";
import { createGzip } from "node:zlib";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogConfigLevel = "info" | "debug";

export const DEFAULT_LOG_LEVEL: LogConfigLevel = "info";
export const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024; // 20MB
export const MIN_LOG_MAX_BYTES = 1024;
export const DEFAULT_LOG_RETENTION_DAYS = 10;
export const MIN_LOG_RETENTION_DAYS = 1;

const BEIJING_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_STRING_LENGTH = 4096;
const MAX_SANITIZE_DEPTH = 8;
const SERVICE_NAME_PATTERN = /^[a-z0-9_-]+$/;

const SENSITIVE_EXACT_KEYS = new Set([
  "authorization",
  "xfootballproxytoken",
  "xauthtoken",
  "xapikey",
  "xapisportskey",
  "footballproviderkeyaf",
  "cookie",
  "setcookie",
  "password",
  "passwd",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "passcode",
  "apikey",
  "appsecret",
  "databaseurl",
]);

const SENSITIVE_KEY_SUFFIXES = ["secret", "token", "password", "apikey"] as const;

const PG_URL_PATTERN = /postgres(?:ql)?:\/\/[^:@\s]+:[^@\s]+@/gi;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const HEADER_SECRET_PATTERN = /(X-Football-Proxy-Token|X-Auth-Token|X-Api-Key|X-Apisports-Key)\s*[:=]\s*[^\s,;]+/gi;
const TELEGRAM_BOT_PATH_PATTERN = /\/bot[^/?#\s]+/gi;
const URL_QUERY_SECRET_PATTERN =
  /([?&](?:token|api_key|apikey|key|secret|password|code)=)[^&\s]+/gi;

export interface LogConfigInvalidWarning {
  key: string;
  value: string;
  fallback: string | number;
}

export interface LogConfig {
  level: LogConfigLevel;
  logDir: string | null;
  service: string;
  maxBytes: number;
  retentionDays: number;
  invalidWarnings: LogConfigInvalidWarning[];
}

export interface AppLogger {
  readonly level: LogConfigLevel;
  isDebugEnabled(): boolean;
  debug(entry: Record<string, unknown> | string): void;
  info(entry: Record<string, unknown> | string): void;
  warn(entry: Record<string, unknown> | string): void;
  error(entry: Record<string, unknown> | string): void;
  emit(level: LogLevel, entry: Record<string, unknown> | string): void;
  close(): Promise<void>;
}

export interface CreateAppLoggerOptions {
  level?: LogConfigLevel;
  logDir?: string | null;
  service?: string;
  maxBytes?: number;
  retentionDays?: number;
  env?: Record<string, string | undefined>;
  defaultService?: string;
  now?: () => Date;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

/** 固定 UTC+8 北京时间格式：YYYY-MM-DDTHH:mm:ss.SSS+08:00 */
export function formatBeijingTimestamp(date: Date = new Date()): string {
  const bj = new Date(date.getTime() + BEIJING_OFFSET_MS);
  const year = bj.getUTCFullYear();
  const month = pad2(bj.getUTCMonth() + 1);
  const day = pad2(bj.getUTCDate());
  const hour = pad2(bj.getUTCHours());
  const minute = pad2(bj.getUTCMinutes());
  const second = pad2(bj.getUTCSeconds());
  const ms = pad3(bj.getUTCMilliseconds());
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}+08:00`;
}

/** 固定 UTC+8 归档文件名时间戳：YYYYMMDD-HHmmss */
export function formatBeijingFileTimestamp(date: Date = new Date()): string {
  const bj = new Date(date.getTime() + BEIJING_OFFSET_MS);
  const year = bj.getUTCFullYear();
  const month = pad2(bj.getUTCMonth() + 1);
  const day = pad2(bj.getUTCDate());
  const hour = pad2(bj.getUTCHours());
  const minute = pad2(bj.getUTCMinutes());
  const second = pad2(bj.getUTCSeconds());
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

function sanitizeString(raw: string): string {
  const redacted = raw
    .replace(PG_URL_PATTERN, "postgresql://[REDACTED]@")
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(HEADER_SECRET_PATTERN, "$1=[REDACTED]")
    .replace(TELEGRAM_BOT_PATH_PATTERN, "/bot[REDACTED]")
    .replace(URL_QUERY_SECRET_PATTERN, "$1[REDACTED]");
  if (redacted.length > MAX_STRING_LENGTH) {
    return `${redacted.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
  }
  return redacted;
}

function isSensitiveKey(key: string, value: unknown): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, "");
  if (SENSITIVE_EXACT_KEYS.has(normalized)) {
    return true;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return false;
  }
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function sanitizeRecursive(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  keepStack: boolean,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol" || typeof value === "function") return String(value);

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: sanitizeString(value.message),
    };
    if (keepStack && typeof value.stack === "string") {
      out.stack = sanitizeString(value.stack);
    }
    return out;
  }

  if (typeof value === "object") {
    if (ancestors.has(value)) {
      return "[Circular]";
    }
    if (depth > MAX_SANITIZE_DEPTH) {
      return "[MaxDepth]";
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => {
          if (item === undefined) return null;
          return sanitizeRecursive(item, depth + 1, ancestors, keepStack);
        });
      }
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (item === undefined) continue;
        if (isSensitiveKey(key, item)) {
          result[key] = "[REDACTED]";
        } else {
          result[key] = sanitizeRecursive(item, depth + 1, ancestors, keepStack);
        }
      }
      return result;
    } finally {
      ancestors.delete(value);
    }
  }

  return String(value);
}

/** 强制脱敏与长度/深度/循环引用保护（info 与 debug 两档统一生效）。 */
export function sanitizeLogValue(
  value: unknown,
  options?: { keepStack?: boolean },
): unknown {
  return sanitizeRecursive(value, 0, new Set<object>(), options?.keepStack === true);
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
): { value: number; invalid: boolean } {
  if (raw === undefined || raw.trim().length === 0) {
    return { value: fallback, invalid: false };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { value: fallback, invalid: true };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    return { value: fallback, invalid: true };
  }
  return { value: parsed, invalid: false };
}

export function parseLogConfig(
  env: Record<string, string | undefined>,
  defaultService: string,
): LogConfig {
  const invalidWarnings: LogConfigInvalidWarning[] = [];

  let level: LogConfigLevel = DEFAULT_LOG_LEVEL;
  const rawLevel = env.FOOTBALL_LOG_LEVEL?.trim();
  if (rawLevel !== undefined && rawLevel.length > 0) {
    const normalized = rawLevel.toLowerCase();
    if (normalized === "info" || normalized === "debug") {
      level = normalized;
    } else {
      invalidWarnings.push({
        key: "FOOTBALL_LOG_LEVEL",
        value: rawLevel,
        fallback: DEFAULT_LOG_LEVEL,
      });
    }
  }

  const rawDir = env.FOOTBALL_LOG_DIR?.trim();
  const logDir = rawDir !== undefined && rawDir.length > 0 ? rawDir : null;

  const fallbackService = SERVICE_NAME_PATTERN.test(defaultService) ? defaultService : "football";
  let service = fallbackService;
  const rawService = env.FOOTBALL_LOG_SERVICE?.trim();
  if (rawService !== undefined && rawService.length > 0) {
    if (SERVICE_NAME_PATTERN.test(rawService)) {
      service = rawService;
    } else {
      invalidWarnings.push({
        key: "FOOTBALL_LOG_SERVICE",
        value: rawService,
        fallback: fallbackService,
      });
    }
  }

  const maxBytesParsed = parsePositiveInt(
    env.FOOTBALL_LOG_MAX_BYTES,
    DEFAULT_LOG_MAX_BYTES,
    MIN_LOG_MAX_BYTES,
  );
  if (maxBytesParsed.invalid) {
    invalidWarnings.push({
      key: "FOOTBALL_LOG_MAX_BYTES",
      value: env.FOOTBALL_LOG_MAX_BYTES?.trim() ?? "",
      fallback: DEFAULT_LOG_MAX_BYTES,
    });
  }

  const retentionParsed = parsePositiveInt(
    env.FOOTBALL_LOG_RETENTION_DAYS,
    DEFAULT_LOG_RETENTION_DAYS,
    MIN_LOG_RETENTION_DAYS,
  );
  if (retentionParsed.invalid) {
    invalidWarnings.push({
      key: "FOOTBALL_LOG_RETENTION_DAYS",
      value: env.FOOTBALL_LOG_RETENTION_DAYS?.trim() ?? "",
      fallback: DEFAULT_LOG_RETENTION_DAYS,
    });
  }

  return {
    level,
    logDir,
    service,
    maxBytes: maxBytesParsed.value,
    retentionDays: retentionParsed.value,
    invalidWarnings,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanupExpiredArchives(
  logDir: string,
  service: string,
  retentionDays: number,
  nowMs: number,
): void {
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return;
  }
  const pattern = new RegExp(
    `^${escapeRegExp(service)}-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})(?:-\\d+)?\\.log(?:\\.gz(?:\\.tmp)?)?$`,
  );
  const maxAgeMs = retentionDays * DAY_MS;
  for (const name of names) {
    const match = pattern.exec(name);
    if (match === null) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const fileTsMs = Date.UTC(year, month - 1, day, hour, minute, second) - BEIJING_OFFSET_MS;
    if (nowMs - fileTsMs > maxAgeMs) {
      try {
        unlinkSync(join(logDir, name));
      } catch {
        // 单个文件删除失败不影响主流程
      }
    }
  }
}

function allocateRotationPaths(
  logDir: string,
  service: string,
  timestamp: string,
): { rotatedLogPath: string; gzTmpPath: string; gzFinalPath: string } {
  const basePrefix = `${service}-${timestamp}`;
  for (let seq = 0; seq < 10_000; seq += 1) {
    const stem = seq === 0 ? basePrefix : `${basePrefix}-${seq}`;
    const rotatedLogPath = join(logDir, `${stem}.log`);
    const gzFinalPath = join(logDir, `${stem}.log.gz`);
    const gzTmpPath = join(logDir, `${stem}.log.gz.tmp`);
    if (!existsSync(rotatedLogPath) && !existsSync(gzFinalPath) && !existsSync(gzTmpPath)) {
      return { rotatedLogPath, gzTmpPath, gzFinalPath };
    }
  }
  const fallbackStem = `${basePrefix}-${Date.now()}`;
  return {
    rotatedLogPath: join(logDir, `${fallbackStem}.log`),
    gzTmpPath: join(logDir, `${fallbackStem}.log.gz.tmp`),
    gzFinalPath: join(logDir, `${fallbackStem}.log.gz`),
  };
}

function formatLine(
  level: LogLevel,
  service: string,
  entry: Record<string, unknown> | string,
  nowDate: Date,
  configLevel: LogConfigLevel,
): string {
  const keepStack = level === "error" || configLevel === "debug";
  const rawPayload: Record<string, unknown> =
    typeof entry === "string" ? { message: entry } : entry;
  const sanitized = sanitizeLogValue(rawPayload, { keepStack });
  const payloadObj =
    typeof sanitized === "object" && sanitized !== null && !Array.isArray(sanitized)
      ? (sanitized as Record<string, unknown>)
      : { message: String(sanitized) };

  const output: Record<string, unknown> = {
    ts: formatBeijingTimestamp(nowDate),
    level,
    service,
  };
  for (const [key, value] of Object.entries(payloadObj)) {
    if (key === "ts" || key === "level" || key === "service") continue;
    output[key] = value;
  }
  return `${JSON.stringify(output)}\n`;
}

export function createAppLogger(options: CreateAppLoggerOptions = {}): AppLogger {
  const parsed =
    options.env !== undefined
      ? parseLogConfig(options.env, options.defaultService ?? options.service ?? "football")
      : {
          level: DEFAULT_LOG_LEVEL,
          logDir: null,
          service: options.service ?? options.defaultService ?? "football",
          maxBytes: DEFAULT_LOG_MAX_BYTES,
          retentionDays: DEFAULT_LOG_RETENTION_DAYS,
          invalidWarnings: [] as LogConfigInvalidWarning[],
        };

  const level: LogConfigLevel = options.level ?? parsed.level;
  const logDir: string | null = options.logDir !== undefined ? options.logDir : parsed.logDir;
  const service: string = options.service ?? parsed.service;
  const maxBytes: number =
    options.maxBytes !== undefined && Number.isSafeInteger(options.maxBytes) && options.maxBytes >= MIN_LOG_MAX_BYTES
      ? options.maxBytes
      : parsed.maxBytes;
  const retentionDays: number =
    options.retentionDays !== undefined &&
    Number.isSafeInteger(options.retentionDays) &&
    options.retentionDays >= MIN_LOG_RETENTION_DAYS
      ? options.retentionDays
      : parsed.retentionDays;
  const now = options.now ?? (() => new Date());
  const stdout = options.stdout ?? ((line: string) => {
    process.stdout.write(line);
  });
  const stderr = options.stderr ?? ((line: string) => {
    process.stderr.write(line);
  });

  let fileMode = false;
  let activePath: string | null = null;
  let fd: number | null = null;
  let currentBytes = 0;
  let closed = false;
  const pendingCompressions = new Set<Promise<void>>();
  const pendingCleanups = new Set<Promise<void>>();

  const scheduleCleanup = (dir: string): void => {
    const task = Promise.resolve().then(() => {
      cleanupExpiredArchives(dir, service, retentionDays, now().getTime());
    });
    pendingCleanups.add(task);
    void task.finally(() => {
      pendingCleanups.delete(task);
    });
  };

  if (logDir !== null) {
    try {
      mkdirSync(logDir, { recursive: true });
      const targetPath = join(logDir, `${service}.log`);
      const openedFd = openSync(targetPath, "a");
      const stats = fstatSync(openedFd);
      activePath = targetPath;
      fd = openedFd;
      currentBytes = stats.size;
      fileMode = true;
      scheduleCleanup(logDir);
    } catch (error) {
      fileMode = false;
      activePath = null;
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        fd = null;
      }
      const errLine = formatLine(
        "error",
        service,
        {
          event: "log_file_init_failed",
          log_dir: logDir,
          message: error instanceof Error ? error.message : String(error),
        },
        now(),
        level,
      );
      stderr(errLine);
    }
  }

  const startCompression = (
    dir: string,
    rotatedLogPath: string,
    gzTmpPath: string,
    gzFinalPath: string,
  ): void => {
    const job = (async () => {
      try {
        await pipeline(
          createReadStream(rotatedLogPath),
          createGzip(),
          createWriteStream(gzTmpPath),
        );
        renameSync(gzTmpPath, gzFinalPath);
        try {
          unlinkSync(rotatedLogPath);
        } catch {
          // ignore unlink error
        }
        cleanupExpiredArchives(dir, service, retentionDays, now().getTime());
      } catch {
        try {
          if (existsSync(gzTmpPath)) unlinkSync(gzTmpPath);
        } catch {
          // ignore
        }
      }
    })();
    pendingCompressions.add(job);
    void job.finally(() => {
      pendingCompressions.delete(job);
    });
  };

  const rotateActiveFile = (nowDate: Date): void => {
    if (!fileMode || logDir === null || activePath === null || fd === null) return;
    try {
      closeSync(fd);
      fd = null;
      const timestamp = formatBeijingFileTimestamp(nowDate);
      const { rotatedLogPath, gzTmpPath, gzFinalPath } = allocateRotationPaths(
        logDir,
        service,
        timestamp,
      );
      renameSync(activePath, rotatedLogPath);
      fd = openSync(activePath, "a");
      currentBytes = 0;
      startCompression(logDir, rotatedLogPath, gzTmpPath, gzFinalPath);
    } catch {
      // If rotation fails, try to ensure active fd is still open for writing
      if (fd === null && activePath !== null) {
        try {
          fd = openSync(activePath, "a");
          currentBytes = fstatSync(fd).size;
        } catch {
          fileMode = false;
        }
      }
    }
  };

  const writeLine = (emitLevel: LogLevel, line: string, nowDate: Date): void => {
    if (fileMode && fd !== null && !closed) {
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (currentBytes > 0 && currentBytes + lineBytes > maxBytes) {
        rotateActiveFile(nowDate);
      }
      if (fileMode && fd !== null) {
        try {
          writeSync(fd, line);
          currentBytes += lineBytes;
          return;
        } catch {
          // fall through to console stderr on unexpected write failure
        }
      }
    }
    if (emitLevel === "warn" || emitLevel === "error") {
      stderr(line);
    } else {
      stdout(line);
    }
  };

  const emit = (emitLevel: LogLevel, entry: Record<string, unknown> | string): void => {
    if (emitLevel === "debug" && level !== "debug") return;
    const nowDate = now();
    const line = formatLine(emitLevel, service, entry, nowDate, level);
    writeLine(emitLevel, line, nowDate);
  };

  for (const warning of parsed.invalidWarnings) {
    emit("warn", {
      event: "log_config_invalid",
      key: warning.key,
      value: warning.value,
      fallback: warning.fallback,
    });
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    const allTasks = [...pendingCompressions, ...pendingCleanups];
    if (allTasks.length > 0) {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, CLOSE_TIMEOUT_MS);
        if (typeof timeoutHandle.unref === "function") {
          timeoutHandle.unref();
        }
      });
      await Promise.race([
        Promise.allSettled(allTasks).then(() => undefined),
        timeoutPromise,
      ]);
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      fd = null;
    }
  };

  return {
    get level(): LogConfigLevel {
      return level;
    },
    isDebugEnabled(): boolean {
      return level === "debug";
    },
    debug(entry) {
      emit("debug", entry);
    },
    info(entry) {
      emit("info", entry);
    },
    warn(entry) {
      emit("warn", entry);
    },
    error(entry) {
      emit("error", entry);
    },
    emit,
    close,
  };
}

let activeProcessLogger: AppLogger | null = null;

function createFallbackProcessLogger(): AppLogger {
  const currentLevel = (): LogConfigLevel => {
    const raw = process.env.FOOTBALL_LOG_LEVEL?.trim().toLowerCase();
    return raw === "debug" ? "debug" : "info";
  };
  const emit = (emitLevel: LogLevel, entry: Record<string, unknown> | string): void => {
    const cfgLevel = currentLevel();
    if (emitLevel === "debug" && cfgLevel !== "debug") return;
    const service = process.env.FOOTBALL_LOG_SERVICE?.trim() || "football";
    const line = formatLine(emitLevel, service, entry, new Date(), cfgLevel);
    if (emitLevel === "warn" || emitLevel === "error") {
      process.stderr.write(line);
    } else {
      process.stdout.write(line);
    }
  };
  return {
    get level(): LogConfigLevel {
      return currentLevel();
    },
    isDebugEnabled(): boolean {
      return currentLevel() === "debug";
    },
    debug(entry) {
      emit("debug", entry);
    },
    info(entry) {
      emit("info", entry);
    },
    warn(entry) {
      emit("warn", entry);
    },
    error(entry) {
      emit("error", entry);
    },
    emit,
    async close(): Promise<void> {
      // no-op for fallback console logger
    },
  };
}

const fallbackProcessLogger: AppLogger = createFallbackProcessLogger();

export function getProcessLogger(): AppLogger {
  return activeProcessLogger ?? fallbackProcessLogger;
}

export async function flushProcessLogger(): Promise<void> {
  if (activeProcessLogger !== null) {
    await activeProcessLogger.close();
  }
}

let invalidConsoleLevelCount = 0;

export function getInvalidConsoleLevelCount(): number {
  return invalidConsoleLevelCount;
}

function normalizeConsoleLevelCandidate(value: unknown): LogLevel | "invalid" | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error") {
    return normalized;
  }
  if (normalized === "warning") return "warn";
  return "invalid";
}

function resolveConsoleLogLevel(entry: Record<string, unknown>): LogLevel {
  const fromLevel = normalizeConsoleLevelCandidate(entry.level);
  if (fromLevel !== null) {
    if (fromLevel === "invalid") {
      invalidConsoleLevelCount += 1;
      return "info";
    }
    return fromLevel;
  }
  const fromSeverity = normalizeConsoleLevelCandidate(entry.severity);
  if (fromSeverity !== null) {
    if (fromSeverity === "invalid") {
      invalidConsoleLevelCount += 1;
      return "info";
    }
    return fromSeverity;
  }
  return "info";
}

function formatConsoleArgs(args: unknown[]): Record<string, unknown> {
  if (args.length === 1 && typeof args[0] === "string") {
    const text = args[0];
    if (text.trimStart().startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Not valid JSON, fall back to message string
      }
    }
  }
  return { message: utilFormat(...args) };
}

export function initProcessLogging(options: {
  defaultService: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}): AppLogger {
  const baseLogger = createAppLogger({
    defaultService: options.defaultService,
    env: options.env ?? process.env,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.stdout !== undefined ? { stdout: options.stdout } : {}),
    ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
  });

  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const origDebug = console.debug;

  let restored = false;
  const restoreConsole = (): void => {
    if (restored) return;
    restored = true;
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
    console.debug = origDebug;
  };

  console.log = (...args: unknown[]) => {
    const entry = formatConsoleArgs(args);
    baseLogger.emit(resolveConsoleLogLevel(entry), entry);
  };
  console.info = (...args: unknown[]) => {
    baseLogger.info(formatConsoleArgs(args));
  };
  console.warn = (...args: unknown[]) => {
    baseLogger.warn(formatConsoleArgs(args));
  };
  console.error = (...args: unknown[]) => {
    baseLogger.error(formatConsoleArgs(args));
  };
  console.debug = (...args: unknown[]) => {
    baseLogger.debug(formatConsoleArgs(args));
  };

  const wrappedLogger: AppLogger = {
    get level(): LogConfigLevel {
      return baseLogger.level;
    },
    isDebugEnabled(): boolean {
      return baseLogger.isDebugEnabled();
    },
    debug(entry) {
      baseLogger.debug(entry);
    },
    info(entry) {
      baseLogger.info(entry);
    },
    warn(entry) {
      baseLogger.warn(entry);
    },
    error(entry) {
      baseLogger.error(entry);
    },
    emit(level, entry) {
      baseLogger.emit(level, entry);
    },
    async close(): Promise<void> {
      restoreConsole();
      if (activeProcessLogger === wrappedLogger) {
        activeProcessLogger = null;
      }
      await baseLogger.close();
    },
  };

  activeProcessLogger = wrappedLogger;
  return wrappedLogger;
}
