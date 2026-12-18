import { createReadStream, createWriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { chmod, lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

export type LogServiceKey = "collector" | "relay";
export type LogMode = "info" | "debug";
export type LogLevel = "debug" | "info" | "warn" | "error";

export const LOG_SERVICE_PREFIX: Readonly<Record<LogServiceKey, string>> = {
  collector: "football-collector",
  relay: "football-relay",
};

export const LOG_SERVICE_DIR: Readonly<Record<LogServiceKey, string>> = {
  collector: "/var/log/football/collector",
  relay: "/var/log/football/relay",
};

export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_RETENTION_HOURS = 240;
export const LOG_MAX_RECORD_BYTES = 64 * 1024;
export const LOG_QUEUE_MAX_BYTES = 64 * 1024 * 1024;
export const LOG_QUEUE_MAX_RECORDS = 200_000;
export const LOG_DIR_MODE = 0o750;
export const LOG_FILE_MODE = 0o640;

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const TIMESTAMP_RE = /^(\d{8})T(\d{9})Z$/;
const ACTIVE_FILE_RE = /^(football-(?:collector|relay))_(\d{8}T\d{9}Z)_(\d{6})\.log$/;
const PENDING_FILE_RE = /^(football-(?:collector|relay))_(\d{8}T\d{9}Z)_(\d{6})_end-(\d{8}T\d{9}Z)\.log$/;
const ARCHIVE_FILE_RE = /^(football-(?:collector|relay))_(\d{8}T\d{9}Z)_(\d{6})_end-(\d{8}T\d{9}Z)\.log\.gz$/;

const ERROR_EVENTS = new Set([
  "collector_startup_error",
  "relay_startup_error",
  "relay_probe_error",
  "relay_delivery_failed",
  "log_archive_failed",
  "log_cleanup_error",
  "log_init_failed",
  "log_write_failed",
  "provider_source_state_persist_failed",
  "provider_key_state_persist_failed",
  "collector_quota_recovery_failed",
  "remote_response_observe_failed",
  "collector_finish_ledger_failed",
  "provider_source_month_exhausted",
]);

const WARN_EVENTS = new Set([
  "relay_a_unreachable",
  "relay_tls_error",
  "logging_level_invalid",
  "log_gap",
  "log_residual_isolated",
  "log_queue_dropped",
  "collector_shutdown_timeout",
  "relay_shutdown_timeout",
  "collector_auth_failure",
  "relay_notify_rejected",
  "provider_fixture_ignored",
  "provider_key_failover",
  "provider_key_waf_cooldown",
  "skipped_budget",
  "fallback_used",
  "DIAG_PROVIDER_QUOTA_WARN",
  "DIAG_PROVIDER_KEY_INVALID",
  "DIAG_PROVIDER_NO_DATA",
  "DIAG_PROVIDER_QUOTA",
]);

const DEBUG_EVENTS = new Set([
  "collector_route",
  "collector_request_phase",
  "collector_cache",
  "provider_http_attempt",
  "provider_request",
  "provider_transient_retry",
  "provider_quota_observed",
  "provider_fixture_ignored",
  "provider_comparison_skipped",
  "relay_probe",
  "log_archived",
]);

const ALLOWED_FIELDS = new Set([
  "request_id",
  "attempt_id",
  "delivery_id",
  "handle_id",
  "observer",
  "notify_port",
  "notify_host",
  "host",
  "port",
  "protocol",
  "method",
  "path",
  "route",
  "stage",
  "phase",
  "reason",
  "result",
  "action",
  "state",
  "status",
  "status_code",
  "provider",
  "source_id",
  "source",
  "failed_source_id",
  "key_id",
  "key_ref",
  "from_key_id",
  "to_key_id",
  "job",
  "job_type",
  "league_id",
  "season_ref",
  "calls",
  "rows",
  "records",
  "items",
  "bytes",
  "size",
  "ok",
  "complete",
  "execution",
  "cache_status",
  "failures",
  "failure_count",
  "channels",
  "attempt",
  "attempts",
  "retry",
  "count",
  "limit",
  "remaining",
  "remaining_requests",
  "quota_remaining",
  "quota_reset_at",
  "daily_used",
  "daily_cap",
  "wait_minutes",
  "provider_code",
  "month_remaining",
  "resets_at",
  "reset_at",
  "disabled_until",
  "elapsed_ms",
  "duration_ms",
  "upstream_ms",
  "total_ms",
  "remaining_ms",
  "delay_ms",
  "wait_ms",
  "timeout_ms",
  "offset_ms",
  "days_left",
  "severity",
  "consecutive_failures",
  "consecutive_successes",
  "target",
  "message",
  "error_message",
  "error_code",
  "error",
  "code",
  "diag_code",
  "hint",
  "stack",
  "truncated",
  "truncated_fields",
  "original_bytes",
  "dropped_total",
  "dropped_debug",
  "dropped_other",
  "dropped_bytes",
  "dropped_records",
  "queue_bytes",
  "queue_records",
  "archived",
  "removed",
  "kept",
  "skipped",
  "configured",
  "file",
  "write_failures",
  "signal",
  "exit_code",
  "inflight",
  "delivered",
  "reported",
  "should_report",
  "recovered",
  "at",
  "observed_at",
]);

const PROTECTED_FIELDS = new Set([
  "timestamp",
  "level",
  "service",
  "node",
  "build",
  "event",
  "request_id",
  "attempt_id",
  "error_code",
  "truncated",
]);

function isLogLevel(value: unknown): value is LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/i.test(code)) return code;
  }
  return "UNKNOWN_ERROR";
}

export function formatLogTimestamp(date: Date): string {
  return date.toISOString();
}

/** 2026-12-18T08:30:45.123Z -> 20261218T083045123Z */
export function compactLogTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, "");
}

export function parseCompactLogTimestamp(value: string): number | null {
  const match = TIMESTAMP_RE.exec(value);
  if (match === null) return null;
  const yyyy = match[1]!.slice(0, 4);
  const mo = match[1]!.slice(4, 6);
  const dd = match[1]!.slice(6, 8);
  const hh = match[2]!.slice(0, 2);
  const mi = match[2]!.slice(2, 4);
  const ss = match[2]!.slice(4, 6);
  const ms = match[2]!.slice(6, 9);
  const timestamp = Date.UTC(
    Number(yyyy),
    Number(mo) - 1,
    Number(dd),
    Number(hh),
    Number(mi),
    Number(ss),
    Number(ms),
  );
  if (!Number.isFinite(timestamp)) return null;
  return compactLogTimestamp(new Date(timestamp)) === value ? timestamp : null;
}

export function parseLogMode(env: Record<string, string | undefined>): { mode: LogMode; invalidRaw: string | null } {
  const raw = env.FOOTBALL_LOG_LEVEL;
  if (raw === undefined || raw.trim().length === 0) return { mode: "info", invalidRaw: null };
  const normalized = raw.trim().toLowerCase();
  if (normalized === "info" || normalized === "debug") return { mode: normalized, invalidRaw: null };
  return { mode: "info", invalidRaw: raw.trim().slice(0, 64) };
}

function collectEnvSecrets(env: Record<string, string | undefined>): string[] {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < 4) continue;
    if (/KEY_REF/i.test(key) || /LOG_LEVEL/i.test(key)) continue;
    if (/(TOKEN|SECRET|PASSWORD|PASS$|_PASS|API_KEY|PROVIDER_KEY)/i.test(key)) {
      secrets.add(value);
      const trimmed = value.trim();
      if (trimmed.length >= 4) secrets.add(trimmed);
    }
  }
  return [...secrets];
}

function redactString(value: string, secrets: readonly string[], maxLength: number): string {
  let out = value;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (raw) => {
    try {
      const parsed = new URL(raw);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return "[URL_REDACTED]";
    }
  });
  out = out.replace(/\b(Bearer|Token)\s+[A-Za-z0-9._~+\-/=]+/gi, "$1 [REDACTED]");
  out = out.replace(/\bbot\d+:[A-Za-z0-9_-]+\b/gi, "bot[REDACTED]");
  out = out.replace(
    /("?(?:token|secret|password|pass|api[_-]?key|authorization|cookie|session)[^"=:\s]*"?\s*[:=]\s*"?)([^"\s,;}]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL_REDACTED]");
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (out.length > maxLength) out = `${out.slice(0, maxLength)}...[truncated]`;
  return out;
}

function sanitizeArray(value: readonly unknown[], secrets: readonly string[], maxLength: number): unknown[] {
  return value.slice(0, maxLength).map((item) => {
    if (typeof item === "string") return redactString(item, secrets, 512);
    if (typeof item === "number" || typeof item === "boolean" || item === null) return item;
    return redactString(String(item), secrets, 512);
  });
}

function sanitizeFieldValue(key: string, value: unknown, secrets: readonly string[]): unknown {
  if (value === null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const maxLength = key === "stack" ? 2048 : key === "path" ? 256 : 1024;
    return redactString(value, secrets, maxLength);
  }
  if (Array.isArray(value)) return sanitizeArray(value, secrets, 32);
  if (value instanceof Error) {
    return redactString(value.message, secrets, 1024);
  }
  return undefined;
}

function inferLevel(event: string, explicitLevel: unknown): LogLevel {
  if (isLogLevel(explicitLevel)) return explicitLevel;
  if (ERROR_EVENTS.has(event)) return "error";
  if (DEBUG_EVENTS.has(event)) return "debug";
  if (WARN_EVENTS.has(event)) return "warn";
  if (/(_error|_failed|_failure)$/i.test(event)) return "error";
  if (/(warn|invalid|denied|timeout|unreachable|retry|cooldown|exhausted|skipped|fallback)/i.test(event)) return "warn";
  return "info";
}

function normalizeEventName(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length === 0) return "log";
  return raw.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 128);
}

function makeRecord(
  service: LogServiceKey,
  node: string,
  build: string,
  entry: Record<string, unknown>,
  now: Date,
  secrets: readonly string[],
): Record<string, unknown> {
  const rawEvent = entry.event ?? entry.diag_code;
  const event = normalizeEventName(rawEvent);
  const level = inferLevel(event, entry.level);
  const record: Record<string, unknown> = {
    timestamp: formatLogTimestamp(now),
    level,
    service: LOG_SERVICE_PREFIX[service],
    node: redactString(node, secrets, 64),
    build: redactString(build, secrets, 128),
    event,
  };
  for (const [key, value] of Object.entries(entry)) {
    if (key === "timestamp" || key === "level" || key === "service" || key === "node" || key === "build" || key === "event") continue;
    if (!ALLOWED_FIELDS.has(key) || value === undefined) continue;
    const sanitized = sanitizeFieldValue(key, value, secrets);
    if (sanitized !== undefined) {
      record[key] = sanitized;
      if (typeof sanitized === "string" && sanitized.endsWith("...[truncated]")) record.truncated = true;
    }
  }
  return record;
}

function fitRecordLine(record: Record<string, unknown>, maxBytes: number): string {
  let line = JSON.stringify(record);
  if (Buffer.byteLength(line, "utf8") + 1 <= maxBytes) return line;

  const originalBytes = Buffer.byteLength(line, "utf8");
  const working: Record<string, unknown> = { ...record, truncated: true, original_bytes: originalBytes };
  const dropped: string[] = [];
  for (;;) {
    line = JSON.stringify(working);
    if (Buffer.byteLength(line, "utf8") + 1 <= maxBytes) break;
    const removable = Object.keys(working)
      .filter((key) => !PROTECTED_FIELDS.has(key) && key !== "original_bytes" && key !== "truncated_fields")
      .sort((a, b) => Buffer.byteLength(JSON.stringify(working[b]), "utf8") - Buffer.byteLength(JSON.stringify(working[a]), "utf8"));
    const key = removable[0];
    if (key === undefined) break;
    delete working[key];
    dropped.push(key);
  }
  if (dropped.length > 0) working.truncated_fields = dropped.slice(0, 12);
  line = JSON.stringify(working);
  if (Buffer.byteLength(line, "utf8") + 1 <= maxBytes) return line;

  // Required/common fields are already length-capped, but keep the contract even if
  // an injected option produced unexpectedly large common fields.
  for (const key of Object.keys(working)) {
    if (key === "truncated") continue;
    const value = working[key];
    if (typeof value === "string" && value.length > 128) {
      working[key] = `${value.slice(0, 128)}...[truncated]`;
      line = JSON.stringify(working);
      if (Buffer.byteLength(line, "utf8") + 1 <= maxBytes) return line;
    }
  }
  delete working.original_bytes;
  delete working.truncated_fields;
  const minimal: Record<string, unknown> = {
    timestamp: record.timestamp,
    level: record.level,
    service: record.service,
    node: typeof record.node === "string" ? record.node.slice(0, 32) : "unknown",
    build: typeof record.build === "string" ? record.build.slice(0, 48) : "dev",
    event: record.event,
    truncated: true,
  };
  return JSON.stringify(minimal);
}

export type ArchiveCleanupError = { file: string; error_code: string };

export interface ArchiveCleanupResult {
  removed: string[];
  kept: number;
  skipped: number;
  errors: ArchiveCleanupError[];
}

export interface ArchiveCleanupOptions {
  dir: string;
  service?: LogServiceKey;
  onlyPrefixes?: readonly string[];
  now?: Date;
  retentionHours?: number;
}

/** 清理指定日志目录中超过保留期的成品归档包；只看文件名结束时间和普通文件属性。 */
export async function cleanupArchiveLogs(options: ArchiveCleanupOptions): Promise<ArchiveCleanupResult> {
  const nowMs = (options.now ?? new Date()).getTime();
  const retentionMs = (options.retentionHours ?? LOG_RETENTION_HOURS) * 3_600_000;
  const allowedPrefixes = new Set<string>(
    options.onlyPrefixes ?? (options.service !== undefined ? [LOG_SERVICE_PREFIX[options.service]] : Object.values(LOG_SERVICE_PREFIX)),
  );
  const result: ArchiveCleanupResult = { removed: [], kept: 0, skipped: 0, errors: [] };
  let names: string[];
  try {
    names = await readdir(options.dir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return result;
    throw error;
  }
  for (const name of names) {
    const match = ARCHIVE_FILE_RE.exec(name);
    if (match === null || !allowedPrefixes.has(match[1]!)) {
      result.skipped += 1;
      continue;
    }
    const endMs = parseCompactLogTimestamp(match[4]!);
    if (endMs === null) {
      result.skipped += 1;
      continue;
    }
    const fullPath = join(options.dir, name);
    try {
      const info = await lstat(fullPath);
      if (!info.isFile() || info.isSymbolicLink()) {
        result.skipped += 1;
        continue;
      }
      if (nowMs - endMs >= retentionMs) {
        await unlink(fullPath);
        result.removed.push(name);
      } else {
        result.kept += 1;
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        result.skipped += 1;
        continue;
      }
      result.errors.push({ file: name, error_code: errorCode(error) });
    }
  }
  return result;
}

async function verifyGzipFile(path: string, expectedBytes?: number): Promise<boolean> {
  try {
    let total = 0;
    const counter = async function* (source: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
      for await (const chunk of source) {
        total += chunk.length;
        yield chunk;
      }
    };
    await pipeline(createReadStream(path), createGunzip(), counter, async function* (source) {
      for await (const _chunk of source) {
        // consume to validate CRC/trailer
      }
    });
    return expectedBytes === undefined || total === expectedBytes;
  } catch {
    return false;
  }
}

type QueuedRecord = {
  line: string;
  bytes: number;
  level: LogLevel;
};

export interface ServiceLoggerStats {
  queued_records: number;
  queued_bytes: number;
  dropped_total: number;
  dropped_debug: number;
  dropped_other: number;
  dropped_bytes: number;
  archived_total: number;
  archive_failures_total: number;
  write_failures_total: number;
}

export interface ServiceLoggerOptions {
  service: LogServiceKey;
  env?: Record<string, string | undefined>;
  node?: string;
  build?: string;
  dir?: string;
  mode?: LogMode;
  now?: () => Date;
  maxBytes?: number;
  retentionHours?: number;
  maxRecordBytes?: number;
  queueMaxBytes?: number;
  queueMaxRecords?: number;
  secrets?: readonly string[];
  stderr?: { write(chunk: string): unknown };
  compressionBackoffMs?: number;
  stderrIntervalMs?: number;
}

export interface ServiceLogger {
  readonly service: LogServiceKey;
  readonly dir: string;
  readonly mode: LogMode;
  log(entry: Record<string, unknown>): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  getStats(): ServiceLoggerStats;
}

class FileServiceLogger implements ServiceLogger {
  readonly service: LogServiceKey;
  readonly dir: string;
  readonly mode: LogMode;
  private readonly now: () => Date;
  private readonly maxBytes: number;
  private readonly retentionHours: number;
  private readonly maxRecordBytes: number;
  private readonly queueMaxBytes: number;
  private readonly queueMaxRecords: number;
  private readonly secrets: readonly string[];
  private readonly stderr: { write(chunk: string): unknown };
  private readonly compressionBackoffMs: number;
  private readonly stderrIntervalMs: number;
  private readonly node: string;
  private readonly build: string;
  private readonly invalidLevelRaw: string | null;
  private readonly prefix: string;

  private activeHandle: FileHandle | null = null;
  private activePath: string | null = null;
  private activeBytes = 0;

  private readonly queue: QueuedRecord[] = [];
  private queueBytes = 0;
  private drainPromise: Promise<void> | null = null;
  private closing = false;
  private ready = false;

  private droppedTotal = 0;
  private droppedDebug = 0;
  private droppedOther = 0;
  private droppedBytes = 0;
  private unreportedDropTotal = 0;
  private unreportedDropDebug = 0;
  private unreportedDropOther = 0;
  private unreportedDropBytes = 0;
  private gapReportPending = false;
  private lastStderrAt = -Infinity;
  private lastStderrKey: string | null = null;

  private writeFailures = 0;
  private writeRetryAt = 0;
  private writeBackoffMs = 1000;
  private writeFailureActive = false;

  private readonly warningsToEmit: Array<Record<string, unknown>> = [];
  private readonly compressionQueue: string[] = [];
  private compressionRunning: Promise<void> | null = null;
  private compressionRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly compressionAttempts = new Map<string, number>();
  private lastArchiveWarningAt = -Infinity;
  private archivedTotal = 0;
  private archiveFailuresTotal = 0;
  private startupRecoveryDone = false;
  private cleanupErrors: Array<{ error: unknown }> = [];

  constructor(options: ServiceLoggerOptions) {
    this.service = options.service;
    this.prefix = LOG_SERVICE_PREFIX[options.service];
    this.dir = options.dir ?? LOG_SERVICE_DIR[options.service];
    this.now = options.now ?? (() => new Date());
    const env = options.env ?? {};
    const parsedMode = options.mode === undefined ? parseLogMode(env) : { mode: options.mode, invalidRaw: null };
    this.mode = parsedMode.mode;
    this.invalidLevelRaw = parsedMode.invalidRaw;
    this.node = options.node?.trim() || env.NODE_ID?.trim() || env.COLLECTOR_NODE_ID?.trim() || "unknown";
    this.build = options.build?.trim() || env.COLLECTOR_BUILD?.trim() || env.FOOTBALL_BUILD?.trim() || "dev";
    this.maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
    this.retentionHours = options.retentionHours ?? LOG_RETENTION_HOURS;
    this.maxRecordBytes = options.maxRecordBytes ?? LOG_MAX_RECORD_BYTES;
    this.queueMaxBytes = options.queueMaxBytes ?? LOG_QUEUE_MAX_BYTES;
    this.queueMaxRecords = options.queueMaxRecords ?? LOG_QUEUE_MAX_RECORDS;
    this.secrets = [...collectEnvSecrets(env), ...(options.secrets ?? []).filter((value) => value.length >= 4)];
    this.stderr = options.stderr ?? process.stderr;
    this.compressionBackoffMs = options.compressionBackoffMs ?? 1000;
    this.stderrIntervalMs = options.stderrIntervalMs ?? 10_000;
  }

  async init(): Promise<void> {
    try {
      await this.ensureDir();
    } catch (error) {
      this.emitStderr({
        level: "error",
        event: "log_init_failed",
        message: error instanceof Error ? error.message : String(error),
        error_code: errorCode(error),
      }, true);
      this.ready = true;
      return;
    }
    try {
      await this.recoverPendingOnStartup();
      await this.openOrResumeActive(false);
      this.startupRecoveryDone = true;
      const cleanupError = await this.runCleanupDuringStartup();
      if (cleanupError !== null) this.cleanupErrors.push({ error: cleanupError });
    } catch (error) {
      this.warningsToEmit.push({
        level: "error",
        event: "log_init_failed",
        message: error instanceof Error ? error.message : String(error),
        error_code: errorCode(error),
      });
      this.emitStderr({
        level: "error",
        event: "log_init_failed",
        message: error instanceof Error ? error.message : String(error),
        error_code: errorCode(error),
      }, true);
    }
    this.ready = true;
    if (this.invalidLevelRaw !== null) {
      this.log({ level: "warn", event: "logging_level_invalid", configured: this.invalidLevelRaw });
    }
    for (const warning of this.warningsToEmit) this.log(warning);
    this.warningsToEmit.length = 0;
    for (const item of this.cleanupErrors) {
      this.log({
        level: "error",
        event: "log_cleanup_error",
        message: item.error instanceof Error ? item.error.message : String(item.error),
        error_code: errorCode(item.error),
      });
    }
    this.cleanupErrors = [];
    this.scheduleCompression();
  }

  log = (entry: Record<string, unknown>): void => {
    try {
      if (this.closing) return;
      const record = makeRecord(this.service, this.node, this.build, entry, this.now(), this.secrets);
      const level = record.level as LogLevel;
      if (this.mode === "info" && level === "debug") return;
      const line = fitRecordLine(record, this.maxRecordBytes);
      const bytes = Buffer.byteLength(line, "utf8") + 1;
      this.enqueue({ line, bytes, level });
    } catch {
      // Logging failures must never break collection or alerting.
    }
  };

  async flush(): Promise<void> {
    while (this.queue.length > 0 || this.drainPromise !== null) {
      if (this.drainPromise === null) this.scheduleDrain();
      await this.drainPromise;
    }
    if (this.activeHandle !== null) {
      try {
        await this.activeHandle.sync();
      } catch {
        // Best-effort flush; write failures are handled by the drain loop.
      }
    }
  }

  async close(): Promise<void> {
    if (this.closing) {
      if (this.drainPromise !== null) await this.drainPromise;
      return;
    }
    await this.flush();
    this.closing = true;
    if (this.compressionRetryTimer !== null) {
      clearTimeout(this.compressionRetryTimer);
      this.compressionRetryTimer = null;
    }
    if (this.compressionRunning !== null) {
      await this.compressionRunning.catch(() => undefined);
    }
    if (this.activeHandle !== null) {
      const handle = this.activeHandle;
      this.activeHandle = null;
      try {
        await handle.close();
      } catch {
        // Ignore close errors on shutdown; next start recovers from disk.
      }
    }
  }

  getStats(): ServiceLoggerStats {
    return {
      queued_records: this.queue.length,
      queued_bytes: this.queueBytes,
      dropped_total: this.droppedTotal,
      dropped_debug: this.droppedDebug,
      dropped_other: this.droppedOther,
      dropped_bytes: this.droppedBytes,
      archived_total: this.archivedTotal,
      archive_failures_total: this.archiveFailuresTotal,
      write_failures_total: this.writeFailures,
    };
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: LOG_DIR_MODE });
    try {
      await chmod(this.dir, LOG_DIR_MODE);
    } catch {
      // Permission on a pre-existing directory may be managed by systemd; writes will surface errors.
    }
  }

  private emitStderr(entry: Record<string, unknown>, force = false): void {
    const now = this.now();
    const nowMs = now.getTime();
    const record = makeRecord(this.service, this.node, this.build, entry, now, this.secrets);
    const key = String(record.event);
    if (!force && nowMs - this.lastStderrAt < this.stderrIntervalMs && key === this.lastStderrKey) return;
    if (!force && nowMs - this.lastStderrAt < this.stderrIntervalMs) return;
    this.lastStderrAt = nowMs;
    this.lastStderrKey = key;
    try {
      this.stderr.write(`${fitRecordLine(record, this.maxRecordBytes)}\n`);
    } catch {
      // Logging must never crash the service.
    }
  }

  private enqueue(item: QueuedRecord): void {
    if (this.queue.length >= this.queueMaxRecords || this.queueBytes + item.bytes > this.queueMaxBytes) {
      this.makeRoom(item);
    }
    if (this.queue.length >= this.queueMaxRecords || this.queueBytes + item.bytes > this.queueMaxBytes) {
      this.recordDrop(item);
      return;
    }
    this.queue.push(item);
    this.queueBytes += item.bytes;
    this.scheduleDrain();
  }

  private makeRoom(incoming: QueuedRecord): void {
    while ((this.queue.length >= this.queueMaxRecords || this.queueBytes + incoming.bytes > this.queueMaxBytes) && this.queue.length > 0) {
      if (incoming.level === "debug") return;
      let victimIndex = -1;
      let victimPriority = LEVEL_PRIORITY[incoming.level];
      for (let index = 0; index < this.queue.length; index += 1) {
        const priority = LEVEL_PRIORITY[this.queue[index]!.level];
        if (priority < victimPriority) {
          victimPriority = priority;
          victimIndex = index;
        }
      }
      if (victimIndex < 0) return;
      const [victim] = this.queue.splice(victimIndex, 1);
      if (victim !== undefined) {
        this.queueBytes -= victim.bytes;
        this.recordDrop(victim);
      }
    }
  }

  private recordDrop(item: QueuedRecord): void {
    this.droppedTotal += 1;
    this.unreportedDropTotal += 1;
    this.droppedBytes += item.bytes;
    this.unreportedDropBytes += item.bytes;
    if (item.level === "debug") {
      this.droppedDebug += 1;
      this.unreportedDropDebug += 1;
    } else {
      this.droppedOther += 1;
      this.unreportedDropOther += 1;
    }
    this.gapReportPending = true;
    this.emitStderr({
      level: "warn",
      event: "log_queue_dropped",
      dropped_total: this.droppedTotal,
      dropped_debug: this.droppedDebug,
      dropped_other: this.droppedOther,
      dropped_bytes: this.droppedBytes,
      queue_bytes: this.queueBytes,
      queue_records: this.queue.length,
    });
  }

  private maybeReportGap(): void {
    if (!this.gapReportPending) return;
    if (this.queueBytes > this.queueMaxBytes / 2 || this.queue.length > this.queueMaxRecords / 2) return;
    this.gapReportPending = false;
    const record = {
      level: "warn",
      event: "log_gap",
      dropped_total: this.unreportedDropTotal,
      dropped_debug: this.unreportedDropDebug,
      dropped_other: this.unreportedDropOther,
      dropped_bytes: this.unreportedDropBytes,
      queue_bytes: this.queueBytes,
      queue_records: this.queue.length,
    };
    this.unreportedDropTotal = 0;
    this.unreportedDropDebug = 0;
    this.unreportedDropOther = 0;
    this.unreportedDropBytes = 0;
    const normalized = makeRecord(this.service, this.node, this.build, record, this.now(), this.secrets);
    const line = fitRecordLine(normalized, this.maxRecordBytes);
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    if (this.queue.length < this.queueMaxRecords && this.queueBytes + bytes <= this.queueMaxBytes) {
      this.queue.push({ line, bytes, level: "warn" });
      this.queueBytes += bytes;
    }
  }

  private scheduleDrain(): void {
    if (this.drainPromise !== null) return;
    this.drainPromise = this.drain().finally(() => {
      this.drainPromise = null;
      if (this.queue.length > 0 && !this.closing) this.scheduleDrain();
    });
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const nowMs = this.now().getTime();
      if (this.writeRetryAt > nowMs) {
        const item = this.queue.shift()!;
        this.queueBytes -= item.bytes;
        this.recordWriteDrop(item);
        continue;
      }
      const item = this.queue.shift()!;
      this.queueBytes -= item.bytes;
      try {
        await this.writeLine(item.line, item.bytes);
        if (this.writeFailureActive) {
          this.writeFailureActive = false;
          this.writeBackoffMs = 1000;
          this.writeRetryAt = 0;
          const record = makeRecord(this.service, this.node, this.build, {
            level: "info",
            event: "log_write_recovered",
            write_failures: this.writeFailures,
          }, this.now(), this.secrets);
          const line = fitRecordLine(record, this.maxRecordBytes);
          const bytes = Buffer.byteLength(line, "utf8") + 1;
          if (this.queue.length < this.queueMaxRecords && this.queueBytes + bytes <= this.queueMaxBytes) {
            this.queue.unshift({ line, bytes, level: "info" });
            this.queueBytes += bytes;
          }
        }
        this.maybeReportGap();
      } catch (error) {
        this.recordWriteDrop(item);
        this.handleWriteFailure(error);
      }
    }
  }

  private recordWriteDrop(item: QueuedRecord): void {
    this.droppedTotal += 1;
    this.unreportedDropTotal += 1;
    this.droppedBytes += item.bytes;
    this.unreportedDropBytes += item.bytes;
    if (item.level === "debug") {
      this.droppedDebug += 1;
      this.unreportedDropDebug += 1;
    } else {
      this.droppedOther += 1;
      this.unreportedDropOther += 1;
    }
    this.gapReportPending = true;
  }

  private handleWriteFailure(error: unknown): void {
    this.writeFailures += 1;
    this.writeFailureActive = true;
    const nowMs = this.now().getTime();
    this.writeRetryAt = nowMs + this.writeBackoffMs;
    this.writeBackoffMs = Math.min(30_000, this.writeBackoffMs * 2);
    this.emitStderr({
      level: "error",
      event: "log_write_failed",
      message: error instanceof Error ? error.message : String(error),
      error_code: errorCode(error),
      dropped_total: this.droppedTotal,
      dropped_debug: this.droppedDebug,
      dropped_other: this.droppedOther,
      dropped_bytes: this.droppedBytes,
      queue_bytes: this.queueBytes,
      queue_records: this.queue.length,
    });
  }

  private async resetActiveAfterFailure(): Promise<void> {
    const handle = this.activeHandle;
    this.activeHandle = null;
    this.activePath = null;
    this.activeBytes = 0;
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
  }

  private async writeLine(line: string, bytes: number): Promise<void> {
    try {
      if (!this.startupRecoveryDone) {
        await this.ensureDir();
        await this.recoverPendingOnStartup();
        this.startupRecoveryDone = true;
      }
      await this.ensureActive();
      if (this.activeBytes > 0 && this.activeBytes + bytes > this.maxBytes) {
        await this.sealActive();
        await this.ensureActive();
      }
      const buffer = Buffer.from(`${line}\n`, "utf8");
      for (;;) {
        const handle = this.activeHandle;
        if (handle === null) throw new Error("active log handle missing");
        const result = await handle.write(buffer, 0, buffer.length, this.activeBytes);
        if (result.bytesWritten <= 0) throw new Error("short write");
        this.activeBytes += result.bytesWritten;
        if (result.bytesWritten >= buffer.length) break;
        // Rare partial write: finish the remaining bytes at the updated offset.
        let offset = result.bytesWritten;
        while (offset < buffer.length) {
          const rest = await handle.write(buffer, offset, buffer.length - offset, this.activeBytes);
          if (rest.bytesWritten <= 0) throw new Error("short write");
          offset += rest.bytesWritten;
          this.activeBytes += rest.bytesWritten;
        }
        break;
      }
      if (this.activeBytes >= this.maxBytes) await this.sealActive();
    } catch (error) {
      await this.resetActiveAfterFailure();
      throw error;
    }
  }

  private async ensureActive(): Promise<void> {
    if (this.activeHandle !== null) return;
    await this.openOrResumeActive(true);
  }

  private async recoverPendingOnStartup(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    const pending = new Map<string, string>();
    const archives = new Map<string, string>();
    for (const name of names) {
      if ((name.startsWith(`.${this.prefix}_`) || name.startsWith(`${this.prefix}_`)) && /\.tmp(?:$|-)/.test(name)) {
        const tempPath = join(this.dir, name);
        try {
          const info = await lstat(tempPath);
          if (info.isFile() && !info.isSymbolicLink()) await unlink(tempPath);
        } catch {
          // Startup temp cleanup is best-effort.
        }
        continue;
      }
      const pendingMatch = PENDING_FILE_RE.exec(name);
      if (pendingMatch !== null && pendingMatch[1] === this.prefix) {
        pending.set(`${pendingMatch[2]}_${pendingMatch[3]}`, join(this.dir, name));
        continue;
      }
      const archiveMatch = ARCHIVE_FILE_RE.exec(name);
      if (archiveMatch !== null && archiveMatch[1] === this.prefix) {
        archives.set(`${archiveMatch[2]}_${archiveMatch[3]}`, join(this.dir, name));
      }
    }
    for (const [key, sourcePath] of pending) {
      const archivePath = archives.get(key);
      if (archivePath !== undefined) {
        let sourceSize: number | null = null;
        try {
          sourceSize = (await stat(sourcePath)).size;
        } catch {
          sourceSize = null;
        }
        const valid = sourceSize !== null && await verifyGzipFile(archivePath, sourceSize);
        if (valid) {
          try {
            await unlink(sourcePath);
            this.archivedTotal += 1;
          } catch {
            // leave for next cleanup/compression retry
          }
          continue;
        }
        try {
          await unlink(archivePath);
        } catch {
          // ignore
        }
      }
      this.queueCompression(sourcePath);
    }
    for (const [key, archivePath] of archives) {
      if (!pending.has(key)) continue;
      // handled in the pending pass
    }
  }

  private async openOrResumeActive(createNewIfMissing: boolean): Promise<void> {
    await this.ensureDir();
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        await this.ensureDir();
        names = [];
      } else {
        throw error;
      }
    }
    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const name of names) {
      const match = ACTIVE_FILE_RE.exec(name);
      if (match === null || match[1] !== this.prefix) continue;
      const filePath = join(this.dir, name);
      try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        candidates.push({ path: filePath, mtimeMs: info.mtimeMs });
      } catch {
        // ignore files disappearing concurrently
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));

    let resumePath: string | null = null;
    let resumeSize = 0;
    for (const candidate of candidates) {
      const prepared = await this.prepareActiveFile(candidate.path);
      if (prepared === null) continue;
      if (resumePath === null && prepared > 0 && prepared < this.maxBytes) {
        resumePath = candidate.path;
        resumeSize = prepared;
        continue;
      }
      if (prepared > 0) await this.sealSpecificActive(candidate.path);
    }

    if (resumePath !== null) {
      const handle = await open(resumePath, "r+", LOG_FILE_MODE);
      try {
        await handle.chmod(LOG_FILE_MODE);
      } catch {
        // best-effort
      }
      this.activeHandle = handle;
      this.activePath = resumePath;
      this.activeBytes = resumeSize;
      return;
    }
    if (!createNewIfMissing) return;
    await this.openNewActive();
  }

  /**
   * Inspect an active file left by a crash or restart. A trailing line without
   * newline is moved to a separate corrupt file and truncated away so the next
   * JSON record can never be concatenated onto a broken line.
   */
  private async prepareActiveFile(path: string): Promise<number | null> {
    const handle = await open(path, "r+", LOG_FILE_MODE);
    try {
      const info = await handle.stat();
      if (info.size === 0) {
        await handle.close();
        await unlink(path).catch(() => undefined);
        return null;
      }
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, info.size - 1);
      if (last[0] !== 0x0a) {
        let completeBytes = 0;
        const chunkSize = 64 * 1024;
        let position = info.size;
        scan: while (position > 0) {
          const start = Math.max(0, position - chunkSize);
          const length = position - start;
          const chunk = Buffer.alloc(length);
          await handle.read(chunk, 0, length, start);
          for (let index = chunk.length - 1; index >= 0; index -= 1) {
            if (chunk[index] === 0x0a) {
              completeBytes = start + index + 1;
              break scan;
            }
          }
          position = start;
        }
        const fragmentLength = info.size - completeBytes;
        const fragment = Buffer.alloc(fragmentLength);
        if (fragmentLength > 0) await handle.read(fragment, 0, fragmentLength, completeBytes);
        const corruptBase = path.replace(/\.log$/, "");
        const corruptStem = join(this.dir, `${basename(corruptBase)}.corrupt-${compactLogTimestamp(this.now())}`);
        for (let attempt = 0; attempt < 1000; attempt += 1) {
          const corruptPath = attempt === 0 ? `${corruptStem}.log` : `${corruptStem}-${attempt}.log`;
          try {
            const corruptHandle = await open(corruptPath, "wx", LOG_FILE_MODE);
            try {
              await corruptHandle.write(fragment, 0, fragment.length, 0);
              await corruptHandle.chmod(LOG_FILE_MODE).catch(() => undefined);
              await corruptHandle.sync().catch(() => undefined);
            } finally {
              await corruptHandle.close();
            }
            break;
          } catch (error) {
            if (errorCode(error) !== "EEXIST") break;
          }
        }
        await handle.truncate(completeBytes);
        await handle.sync().catch(() => undefined);
        this.warningsToEmit.push({
          level: "warn",
          event: "log_residual_isolated",
          file: basename(path),
          bytes: fragmentLength,
        });
        if (completeBytes === 0) {
          await handle.close();
          await unlink(path).catch(() => undefined);
          return null;
        }
        return completeBytes;
      }
      return info.size;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async openNewActive(): Promise<void> {
    const created = compactLogTimestamp(this.now());
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      names = [];
    }
    const base = `${this.prefix}_${created}_`;
    let maxSeq = 0;
    for (const name of names) {
      if (!name.startsWith(base)) continue;
      const match = /^(\d{6})(?:\.log|_end-|\.corrupt-)/.exec(name.slice(base.length));
      if (match !== null) maxSeq = Math.max(maxSeq, Number(match[1]));
    }
    let sequence = maxSeq + 1;
    for (;;) {
      if (sequence > 999_999) throw new Error("log sequence exhausted");
      const path = join(this.dir, `${base}${String(sequence).padStart(6, "0")}.log`);
      try {
        const handle = await open(path, "wx", LOG_FILE_MODE);
        try {
          await handle.chmod(LOG_FILE_MODE);
        } catch {
          // best-effort
        }
        this.activeHandle = handle;
        this.activePath = path;
        this.activeBytes = 0;
        return;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        sequence += 1;
      }
    }
  }

  private async sealActive(): Promise<void> {
    const path = this.activePath;
    const handle = this.activeHandle;
    const bytes = this.activeBytes;
    if (path === null || handle === null) return;
    this.activeHandle = null;
    this.activePath = null;
    this.activeBytes = 0;
    try {
      await handle.close();
    } catch (error) {
      this.activeHandle = handle;
      this.activePath = path;
      this.activeBytes = bytes;
      throw error;
    }
    if (bytes === 0) {
      await unlink(path).catch(() => undefined);
      return;
    }
    const pendingPath = path.replace(/\.log$/, `_end-${compactLogTimestamp(this.now())}.log`);
    try {
      await rename(path, pendingPath);
    } catch (error) {
      const reopened = await open(path, "r+", LOG_FILE_MODE).catch(() => null);
      if (reopened !== null) {
        this.activeHandle = reopened;
        this.activePath = path;
        this.activeBytes = bytes;
      }
      throw error;
    }
    this.queueCompression(pendingPath);
  }

  private async sealSpecificActive(path: string): Promise<void> {
    const info = await stat(path);
    if (info.size === 0) {
      await unlink(path).catch(() => undefined);
      return;
    }
    const pendingPath = path.replace(/\.log$/, `_end-${compactLogTimestamp(this.now())}.log`);
    await rename(path, pendingPath);
    this.queueCompression(pendingPath);
  }

  private queueCompression(sourcePath: string): void {
    if (!this.compressionQueue.includes(sourcePath)) this.compressionQueue.push(sourcePath);
    if (this.ready) this.scheduleCompression();
  }

  private scheduleCompression(delayMs = 0): void {
    if (this.closing || this.compressionRunning !== null || this.compressionRetryTimer !== null) return;
    if (this.compressionQueue.length === 0) return;
    if (delayMs > 0) {
      this.compressionRetryTimer = setTimeout(() => {
        this.compressionRetryTimer = null;
        this.scheduleCompression(0);
      }, delayMs);
      if (typeof this.compressionRetryTimer.unref === "function") this.compressionRetryTimer.unref();
      return;
    }
    this.compressionRunning = this.runNextCompression()
      .catch(() => undefined)
      .finally(() => {
        this.compressionRunning = null;
        if (!this.closing) this.scheduleCompression();
      });
  }

  private async runNextCompression(): Promise<void> {
    const sourcePath = this.compressionQueue.shift();
    if (sourcePath === undefined) return;
    const archivePath = `${sourcePath}.gz`;
    let sourceSize: number;
    try {
      sourceSize = (await stat(sourcePath)).size;
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        this.compressionAttempts.delete(sourcePath);
        return;
      }
      this.scheduleCompressionFailure(sourcePath, error);
      return;
    }
    try {
      const existingArchive = await lstat(archivePath).then(() => true, () => false);
      if (existingArchive) {
        if (await verifyGzipFile(archivePath, sourceSize)) {
          await unlink(sourcePath);
          this.compressionAttempts.delete(sourcePath);
          this.archivedTotal += 1;
          await this.cleanupAfterArchive();
          return;
        }
        await unlink(archivePath).catch(() => undefined);
      }
      const tempPath = join(
        this.dir,
        `.${basename(archivePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
      );
      try {
        await pipeline(
          createReadStream(sourcePath),
          createGzip(),
          createWriteStream(tempPath, { flags: "wx", mode: LOG_FILE_MODE }),
        );
        await chmod(tempPath, LOG_FILE_MODE).catch(() => undefined);
        if (!await verifyGzipFile(tempPath, sourceSize)) {
          throw new Error("archive validation failed");
        }
        await rename(tempPath, archivePath);
        await chmod(archivePath, LOG_FILE_MODE).catch(() => undefined);
        await unlink(sourcePath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      this.compressionAttempts.delete(sourcePath);
      this.archivedTotal += 1;
      const now = this.now();
      this.log({
        level: "debug",
        event: "log_archived",
        file: basename(archivePath),
        size: sourceSize,
      });
      await this.cleanupAfterArchive();
    } catch (error) {
      this.scheduleCompressionFailure(sourcePath, error);
    }
  }

  private scheduleCompressionFailure(sourcePath: string, error: unknown): void {
    this.archiveFailuresTotal += 1;
    const attempts = (this.compressionAttempts.get(sourcePath) ?? 0) + 1;
    this.compressionAttempts.set(sourcePath, attempts);
    if (!this.compressionQueue.includes(sourcePath)) this.compressionQueue.unshift(sourcePath);
    const nowMs = this.now().getTime();
    if (nowMs - this.lastArchiveWarningAt >= 60_000) {
      this.lastArchiveWarningAt = nowMs;
      this.log({
        level: "error",
        event: "log_archive_failed",
        file: basename(sourcePath),
        error_code: errorCode(error),
        message: error instanceof Error ? error.message : String(error),
        attempt: attempts,
        retry: true,
      });
    }
    const delay = Math.min(60_000, this.compressionBackoffMs * 2 ** Math.min(5, attempts - 1));
    this.scheduleCompression(delay);
  }

  private async cleanupAfterArchive(): Promise<void> {
    try {
      const result = await cleanupArchiveLogs({
        dir: this.dir,
        service: this.service,
        now: this.now(),
        retentionHours: this.retentionHours,
      });
      if (result.removed.length > 0) {
        this.log({
          level: "debug",
          event: "log_cleanup",
          removed: result.removed.length,
          kept: result.kept,
          skipped: result.skipped,
        });
      }
    } catch (error) {
      this.log({
        level: "error",
        event: "log_cleanup_error",
        message: error instanceof Error ? error.message : String(error),
        error_code: errorCode(error),
      });
    }
  }

  private async runCleanupDuringStartup(): Promise<unknown> {
    try {
      const result = await cleanupArchiveLogs({
        dir: this.dir,
        service: this.service,
        now: this.now(),
        retentionHours: this.retentionHours,
      });
      if (result.removed.length > 0) {
        this.warningsToEmit.push({
          level: "debug",
          event: "log_cleanup",
          removed: result.removed.length,
          kept: result.kept,
          skipped: result.skipped,
        });
      }
      return null;
    } catch (error) {
      return error;
    }
  }
}

export async function createServiceLogger(options: ServiceLoggerOptions): Promise<ServiceLogger> {
  const logger = new FileServiceLogger(options);
  await logger.init();
  return logger;
}

export function formatSafeStartupFailure(
  service: LogServiceKey,
  env: Record<string, string | undefined>,
  error: unknown,
  now: Date = new Date(),
): string {
  const secrets = collectEnvSecrets(env);
  const message = redactString(error instanceof Error ? error.message : String(error), secrets, 512);
  const node = env.NODE_ID?.trim() || env.COLLECTOR_NODE_ID?.trim() || "unknown";
  const build = env.COLLECTOR_BUILD?.trim() || env.FOOTBALL_BUILD?.trim() || "dev";
  const record = {
    timestamp: formatLogTimestamp(now),
    level: "error",
    service: LOG_SERVICE_PREFIX[service],
    node: redactString(node, secrets, 64),
    build: redactString(build, secrets, 128),
    event: `${service}_startup_error`,
    error_code: errorCode(error),
    message,
  };
  return JSON.stringify(record);
}

export function writeSafeStartupFailure(
  service: LogServiceKey,
  env: Record<string, string | undefined>,
  error: unknown,
  stderr: { write(chunk: string): unknown } = process.stderr,
  now: Date = new Date(),
): void {
  try {
    stderr.write(`${formatSafeStartupFailure(service, env, error, now)}\n`);
  } catch {
    // Nothing else can be done if stderr itself is unavailable.
  }
}
