/**
 * 后台循环日志出口去重折叠（有界 Map / LRU 窗口去重）。
 *
 * 同一签名在窗口内只保留前 2 条现场；第 3 条起折叠计数，即使与其他事件交错出现
 * 也能有效去重。窗口到期、Map 满 256 键按 LRU 淘汰、遇到生命周期事件或显式 flush()
 * 时补发 log_suppressed 汇总。
 * 注意：保留 match_id 等业务键，不同比赛不得互相折叠。
 */

export type DedupLogEntry = Record<string, unknown>;
export type DedupLogEmit = (entry: DedupLogEntry) => void;

export interface DedupLogOptions {
  /** 汇总窗口，默认 10 分钟。 */
  windowMs?: number;
  /** 有界 Map 最大容量，默认 256；超限时按 lastSeenMs 淘汰最旧键。 */
  maxKeys?: number;
  /** 注入时钟，便于测试；默认 Date.now。 */
  now?: () => number;
  /** 可选前置过滤：返回 true 时直接丢弃，不入桶、不占 LRU、不输出。 */
  shouldDrop?: (entry: DedupLogEntry) => boolean;
}

export interface DedupLog {
  (entry: DedupLogEntry): void;
  flush(): void;
}

interface DedupBucket {
  firstSeenMs: number;
  lastSeenMs: number;
  count: number;
  suppressedCount: number;
  sample: DedupLogEntry | null;
  lastSampleAt: string | null;
}

const DEFAULT_WINDOW_MS = 10 * 60_000;
const DEFAULT_MAX_KEYS = 256;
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
  "sync_job_id",
  "request_id",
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

/** 去除易变字段后的稳定签名；仅时间戳/耗时/请求 ID 不同的日志视为同一条，保留 match_id。 */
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
  const maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
  const now = options.now ?? Date.now;
  const shouldDrop = options.shouldDrop;
  const buckets = new Map<string, DedupBucket>();

  const emitBucketSummary = (bucket: DedupBucket, nowMs: number): void => {
    if (bucket.suppressedCount === 0) return;
    emit({
      event: "log_suppressed",
      ...(bucket.sample?.level === "debug" ? { level: "debug" } : {}),
      suppressed_count: bucket.suppressedCount,
      window_ms: windowMs,
      last_at: bucket.lastSampleAt ?? new Date(nowMs).toISOString(),
      ...(bucket.sample === null ? {} : { sample: stripVolatile(bucket.sample) }),
    });
    bucket.suppressedCount = 0;
    bucket.sample = null;
    bucket.lastSampleAt = null;
  };

  const flushAll = (nowMs: number): void => {
    for (const bucket of buckets.values()) {
      emitBucketSummary(bucket, nowMs);
    }
    buckets.clear();
  };

  const evictLruIfNeeded = (nowMs: number): void => {
    if (buckets.size < maxKeys) return;
    let oldestKey: string | null = null;
    let oldestSeenMs = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of buckets) {
      if (bucket.lastSeenMs < oldestSeenMs) {
        oldestSeenMs = bucket.lastSeenMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      const evicted = buckets.get(oldestKey)!;
      emitBucketSummary(evicted, nowMs);
      buckets.delete(oldestKey);
    }
  };

  const log = ((entry: DedupLogEntry): void => {
    if (shouldDrop?.(entry) === true) {
      return;
    }
    const nowMs = now();
    const event = entry.event;
    if (typeof event === "string" && LIFECYCLE_EVENTS.has(event)) {
      flushAll(nowMs);
      emit(entry);
      return;
    }

    const signature = logSignature(entry);
    const existing = buckets.get(signature);
    if (existing !== undefined) {
      if (nowMs - existing.firstSeenMs >= windowMs) {
        emitBucketSummary(existing, nowMs);
        existing.firstSeenMs = nowMs;
        existing.lastSeenMs = nowMs;
        existing.count = 1;
        existing.suppressedCount = 0;
        existing.sample = null;
        existing.lastSampleAt = null;
        emit(entry);
        return;
      }
      existing.lastSeenMs = nowMs;
      existing.count += 1;
      if (existing.count <= 2) {
        emit(entry);
        return;
      }
      existing.suppressedCount += 1;
      existing.sample = entry;
      existing.lastSampleAt = entryTimestamp(entry, nowMs);
      return;
    }

    evictLruIfNeeded(nowMs);
    buckets.set(signature, {
      firstSeenMs: nowMs,
      lastSeenMs: nowMs,
      count: 1,
      suppressedCount: 0,
      sample: null,
      lastSampleAt: null,
    });
    emit(entry);
  }) as DedupLog;

  log.flush = (): void => {
    flushAll(now());
  };

  return log;
}
