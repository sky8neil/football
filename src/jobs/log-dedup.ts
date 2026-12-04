/**
 * 后台循环日志出口去重折叠。
 *
 * 同一签名连续出现时只保留前 2 条现场；第 3 条起折叠计数，遇到不同签名、
 * 汇总窗口到期或显式 flush() 时补发一条 log_suppressed 汇总。
 * 仅用于后台 Worker / Tick 的默认 stdout 日志，不改变任何业务行为。
 */

export type DedupLogEntry = Record<string, unknown>;
export type DedupLogEmit = (entry: DedupLogEntry) => void;

export interface DedupLogOptions {
  /** 汇总窗口，默认 10 分钟。 */
  windowMs?: number;
  /** 注入时钟，便于测试；默认 Date.now。 */
  now?: () => number;
}

export interface DedupLog {
  (entry: DedupLogEntry): void;
  flush(): void;
}

const DEFAULT_WINDOW_MS = 10 * 60_000;
const VOLATILE_KEYS = new Set([
  "at",
  "ts",
  "time",
  "timestamp",
  "now",
  "server_now",
  "date",
  "duration_ms",
  "next_wake_at",
  "next_wake_in_ms",
]);
const LIFECYCLE_EVENTS = new Set(["jobs_worker_started", "jobs_worker_stopped"]);

function stripVolatile(entry: DedupLogEntry): DedupLogEntry {
  const output: DedupLogEntry = {};
  for (const [key, value] of Object.entries(entry)) {
    if (VOLATILE_KEYS.has(key)) continue;
    output[key] = value;
  }
  return output;
}

function stableStringify(value: unknown): string {
  if (value === null) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

/** 去除易变字段后的稳定签名；仅时间戳/耗时不同的日志视为同一条。 */
export function logSignature(entry: DedupLogEntry): string {
  return stableStringify(stripVolatile(entry));
}

function entryTimestamp(entry: DedupLogEntry, nowMs: number): string {
  for (const key of ["at", "ts", "time", "timestamp", "now", "server_now"]) {
    const value = entry[key];
    if (typeof value === "string") return value;
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function createDedupLog(
  emit: DedupLogEmit,
  options: DedupLogOptions = {},
): DedupLog {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const now = options.now ?? Date.now;

  let lastSignature: string | null = null;
  let consecutiveCount = 0;
  let suppressedCount = 0;
  let windowStartedAt = 0;
  let lastSample: DedupLogEntry | null = null;
  let lastSampleAt: string | null = null;

  const reset = (): void => {
    lastSignature = null;
    consecutiveCount = 0;
    suppressedCount = 0;
    windowStartedAt = 0;
    lastSample = null;
    lastSampleAt = null;
  };

  const emitSummary = (): void => {
    if (suppressedCount === 0) return;
    emit({
      event: "log_suppressed",
      suppressed_count: suppressedCount,
      window_ms: windowMs,
      last_at: lastSampleAt ?? new Date(now()).toISOString(),
      ...(lastSample === null ? {} : { sample: stripVolatile(lastSample) }),
    });
    suppressedCount = 0;
    lastSample = null;
    lastSampleAt = null;
  };

  const log = ((entry: DedupLogEntry): void => {
    const nowMs = now();
    const event = entry.event;
    if (typeof event === "string" && LIFECYCLE_EVENTS.has(event)) {
      emitSummary();
      reset();
      emit(entry);
      return;
    }

    const signature = logSignature(entry);
    if (signature !== lastSignature) {
      emitSummary();
      lastSignature = signature;
      consecutiveCount = 1;
      windowStartedAt = nowMs;
      emit(entry);
      return;
    }

    consecutiveCount += 1;
    if (consecutiveCount <= 2) {
      emit(entry);
      return;
    }

    suppressedCount += 1;
    lastSample = entry;
    lastSampleAt = entryTimestamp(entry, nowMs);
    if (nowMs - windowStartedAt >= windowMs) {
      emitSummary();
      // 当前这条作为新窗口的第一条现场输出。
      windowStartedAt = nowMs;
      consecutiveCount = 1;
      lastSignature = signature;
      emit(entry);
    }
  }) as DedupLog;

  log.flush = (): void => {
    emitSummary();
    reset();
  };

  return log;
}
