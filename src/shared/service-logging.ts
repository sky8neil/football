import { constants, createWriteStream, realpathSync, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { chmod, link, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip, createGzip } from "node:zlib";

export function isMainModule(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (typeof argv1 !== "string" || argv1.trim().length === 0) return false;
  const modulePath = realpathSync(fileURLToPath(metaUrl));
  let entryPath: string;
  try {
    entryPath = realpathSync(resolve(argv1));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  return modulePath === entryPath;
}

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
const ARCHIVE_TEMP_FILE_RE = /^\.(football-(?:collector|relay))_(\d{8}T\d{9}Z)_(\d{6})_end-(\d{8}T\d{9}Z)\.log\.gz\.([1-9]\d*)\.([0-9a-f]{8})\.tmp$/;

export interface ParsedArchiveTempFilename {
  prefix: string;
  archiveName: string;
  createdTimestamp: string;
  sequence: string;
  endTimestamp: string;
  pid: number;
  nonce: string;
}

export function buildArchiveTempFilename(
  archiveName: string,
  pid: number = process.pid,
  nonce: string = randomBytes(4).toString("hex"),
): string {
  return `.${archiveName}.${pid}.${nonce}.tmp`;
}

export function parseArchiveTempFilename(name: string): ParsedArchiveTempFilename | null {
  const match = ARCHIVE_TEMP_FILE_RE.exec(name);
  if (match === null) return null;
  const createdTimestamp = match[2]!;
  const endTimestamp = match[4]!;
  if (parseCompactLogTimestamp(createdTimestamp) === null) return null;
  if (parseCompactLogTimestamp(endTimestamp) === null) return null;
  const pid = Number(match[5]!);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const prefix = match[1]!;
  const sequence = match[3]!;
  return {
    prefix,
    archiveName: `${prefix}_${createdTimestamp}_${sequence}_end-${endTimestamp}.log.gz`,
    createdTimestamp,
    sequence,
    endTimestamp,
    pid,
    nonce: match[6]!,
  };
}

const ACTIVE_ARCHIVE_TEMP_PATHS = new Set<string>();

function isProcessCertainlyDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

const ERROR_EVENTS = new Set([
  "collector_startup_error",
  "relay_startup_error",
  "relay_probe_error",
  "relay_delivery_failed",
  "log_archive_failed",
  "log_archive_conflict",
  "log_residual_isolate_failed",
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
  "log_archive_skipped",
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

interface FileDigest {
  bytes: number;
  sha256: string;
}

type GzipVerifyOutcome =
  | { status: "match" }
  | { status: "mismatch"; actualBytes: number; actualSha256: string }
  | { status: "corrupt"; error: unknown }
  | { status: "read_error"; error: unknown };

function isNonRegularError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENONREGULAR" || code === "ELOOP" || code === "EISDIR";
}

async function openRegularFileNoFollow(
  filePath: string,
  mode: "read" | "readwrite",
): Promise<{ handle: FileHandle; lstatInfo: Stats; fdStat: Stats }> {
  const lstatInfo = await lstat(filePath);
  if (lstatInfo.isSymbolicLink() || !lstatInfo.isFile()) {
    throw Object.assign(new Error(`non-regular file: ${basename(filePath)}`), { code: "ENONREGULAR" });
  }
  const baseFlags = mode === "read" ? constants.O_RDONLY : constants.O_RDWR;
  const noFollowFlag = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const nonBlockFlag = mode === "read" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
  const handle = await open(filePath, baseFlags | noFollowFlag | nonBlockFlag, LOG_FILE_MODE);
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.dev !== lstatInfo.dev || fdStat.ino !== lstatInfo.ino) {
      throw Object.assign(new Error(`non-regular or replaced file: ${basename(filePath)}`), { code: "ENONREGULAR" });
    }
    return { handle, lstatInfo, fdStat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function writeAll(handle: FileHandle, buffer: Buffer, startOffset: number): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const result = await handle.write(buffer, written, buffer.length - written, startOffset + written);
    if (result.bytesWritten <= 0) throw new Error("short write");
    written += result.bytesWritten;
  }
}

async function computeHandleDigest(handle: FileHandle): Promise<FileDigest> {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
    if (bytesRead === 0) break;
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { bytes: offset, sha256: hash.digest("hex") };
}

async function* readHandleChunks(handle: FileHandle): AsyncGenerator<Buffer> {
  const buf = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
    yield Buffer.from(buf.subarray(0, bytesRead));
  }
}

function isZlibError(error: unknown): boolean {
  const code = errorCode(error);
  if (code.startsWith("Z_") || code.startsWith("ERR_ZLIB")) return true;
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    msg.includes("incorrect header check") ||
    msg.includes("unknown compression method") ||
    msg.includes("invalid block type") ||
    msg.includes("invalid stored block") ||
    msg.includes("invalid distance") ||
    msg.includes("invalid literal") ||
    msg.includes("incorrect data check") ||
    msg.includes("incorrect length check") ||
    msg.includes("unexpected end of file")
  );
}

async function verifyGzipMatchesDigest(path: string, expected: FileDigest): Promise<GzipVerifyOutcome> {
  const hash = createHash("sha256");
  let bytes = 0;
  let opened: { handle: FileHandle; lstatInfo: Stats; fdStat: Stats };
  try {
    opened = await openRegularFileNoFollow(path, "read");
  } catch (error) {
    return { status: "read_error", error };
  }
  try {
    await pipeline(Readable.from(readHandleChunks(opened.handle)), createGunzip(), async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        hash.update(buf);
      }
    });
  } catch (error) {
    if (isZlibError(error)) {
      return { status: "corrupt", error };
    }
    return { status: "read_error", error };
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
  const sha256 = hash.digest("hex");
  if (bytes === expected.bytes && sha256 === expected.sha256) {
    return { status: "match" };
  }
  return { status: "mismatch", actualBytes: bytes, actualSha256: sha256 };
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
  private readonly compressionRetryState = new Map<string, { attempts: number; nextRetryAtMs: number }>();
  private lastArchiveWarningAt = -Infinity;
  private lastSkipWarningAt = -Infinity;
  private lastResidualAlertAt = -Infinity;
  private readonly skippedArchivePaths = new Set<string>();
  private readonly unisolatedActiveFiles = new Set<string>();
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
      const handle = this.activeHandle;
      if (handle === null) throw new Error("active log handle missing");
      await writeAll(handle, buffer, this.activeBytes);
      this.activeBytes += buffer.length;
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
    const archives = new Set<string>();
    for (const name of names) {
      const parsedTemp = parseArchiveTempFilename(name);
      if (parsedTemp !== null && parsedTemp.prefix === this.prefix) {
        const tempPath = join(this.dir, name);
        try {
          const info = await lstat(tempPath);
          if (
            info.isFile() &&
            !info.isSymbolicLink() &&
            !ACTIVE_ARCHIVE_TEMP_PATHS.has(tempPath) &&
            isProcessCertainlyDead(parsedTemp.pid)
          ) {
            await unlink(tempPath);
          }
        } catch {
          // Startup temp cleanup is best-effort.
        }
        continue;
      }
      const pendingMatch = PENDING_FILE_RE.exec(name);
      if (
        pendingMatch !== null &&
        pendingMatch[1] === this.prefix &&
        parseCompactLogTimestamp(pendingMatch[2]!) !== null &&
        parseCompactLogTimestamp(pendingMatch[4]!) !== null
      ) {
        pending.set(name, join(this.dir, name));
        continue;
      }
      const archiveMatch = ARCHIVE_FILE_RE.exec(name);
      if (
        archiveMatch !== null &&
        archiveMatch[1] === this.prefix &&
        parseCompactLogTimestamp(archiveMatch[2]!) !== null &&
        parseCompactLogTimestamp(archiveMatch[4]!) !== null
      ) {
        archives.add(name);
      }
    }
    for (const [name, sourcePath] of pending) {
      let sourceInfo: Stats;
      try {
        sourceInfo = await lstat(sourcePath);
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        this.recordCompressionFailure(sourcePath, error, true);
        continue;
      }
      if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) {
        this.emitSkippedArchiveAlert(
          sourcePath,
          sourceInfo.isSymbolicLink() ? "non_regular_source_symlink" : "non_regular_source",
          true,
        );
        continue;
      }
      const archiveName = `${name}.gz`;
      if (archives.has(archiveName)) {
        const resolution = await this.reconcileExistingArchive(sourcePath, join(this.dir, archiveName), true);
        if (resolution === "resolved" || resolution === "backoff" || resolution === "skip_non_regular") continue;
      }
      this.queueCompression(sourcePath);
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
    let skipResumingAfterFailure = false;
    for (const candidate of candidates) {
      if (this.unisolatedActiveFiles.has(candidate.path)) {
        skipResumingAfterFailure = true;
        continue;
      }
      const prepared = await this.prepareActiveFile(candidate.path);
      if (prepared.status === "empty") continue;
      if (prepared.status === "skip") {
        skipResumingAfterFailure = true;
        continue;
      }
      if (!skipResumingAfterFailure && resumePath === null && prepared.bytes > 0 && prepared.bytes < this.maxBytes) {
        resumePath = candidate.path;
        resumeSize = prepared.bytes;
        continue;
      }
      if (prepared.bytes > 0) await this.sealSpecificActive(candidate.path);
    }

    if (resumePath !== null) {
      const opened = await openRegularFileNoFollow(resumePath, "readwrite");
      try {
        await opened.handle.chmod(LOG_FILE_MODE);
      } catch {
        // best-effort
      }
      this.activeHandle = opened.handle;
      this.activePath = resumePath;
      this.activeBytes = resumeSize;
      return;
    }
    if (!createNewIfMissing) return;
    await this.openNewActive();
  }

  private emitResidualFailureAlert(alert: Record<string, unknown>): void {
    const nowMs = this.now().getTime();
    if (nowMs - this.lastResidualAlertAt < 60_000) return;
    this.lastResidualAlertAt = nowMs;
    this.emitStderr(alert, false);
    if (!this.ready) {
      this.warningsToEmit.push(alert);
    } else {
      this.log(alert);
    }
  }

  /**
   * Inspect an active file left by a crash or restart. A trailing line without
   * newline is moved to a separate corrupt file and truncated away so the next
   * JSON record can never be concatenated onto a broken line.
   */
  private async prepareActiveFile(
    path: string,
  ): Promise<{ status: "ready"; bytes: number } | { status: "empty" } | { status: "skip" }> {
    let opened: { handle: FileHandle; lstatInfo: Stats; fdStat: Stats };
    try {
      opened = await openRegularFileNoFollow(path, "readwrite");
    } catch (error) {
      if (isNonRegularError(error)) {
        this.unisolatedActiveFiles.add(path);
        this.emitSkippedArchiveAlert(path, "non_regular_active", !this.ready);
        return { status: "skip" };
      }
      throw error;
    }
    const handle = opened.handle;
    try {
      const info = await handle.stat();
      if (info.size === 0) {
        await handle.close();
        await unlink(path).catch(() => undefined);
        return { status: "empty" };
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
        try {
          let isolatedPath: string | null = null;
          for (let attempt = 0; attempt < 1000; attempt += 1) {
            const corruptPath = attempt === 0 ? `${corruptStem}.log` : `${corruptStem}-${attempt}.log`;
            let corruptHandle: FileHandle;
            try {
              corruptHandle = await open(corruptPath, "wx", LOG_FILE_MODE);
            } catch (error) {
              if (errorCode(error) === "EEXIST") continue;
              throw error;
            }
            try {
              if (fragment.length > 0) await writeAll(corruptHandle, fragment, 0);
              await corruptHandle.chmod(LOG_FILE_MODE).catch(() => undefined);
              await corruptHandle.sync();
              await corruptHandle.close();
              isolatedPath = corruptPath;
              break;
            } catch (error) {
              await corruptHandle.close().catch(() => undefined);
              await unlink(corruptPath).catch(() => undefined);
              throw error;
            }
          }
          if (isolatedPath === null) {
            throw Object.assign(new Error("corrupt log sequence exhausted"), { code: "EEXIST" });
          }
          await handle.truncate(completeBytes);
          await handle.sync();
        } catch (error) {
          this.unisolatedActiveFiles.add(path);
          this.emitResidualFailureAlert({
            level: "error",
            event: "log_residual_isolate_failed",
            file: basename(path),
            bytes: fragmentLength,
            error_code: errorCode(error),
            message: error instanceof Error ? error.message : String(error),
          });
          return { status: "skip" };
        }
        this.warningsToEmit.push({
          level: "warn",
          event: "log_residual_isolated",
          file: basename(path),
          bytes: fragmentLength,
        });
        if (completeBytes === 0) {
          await handle.close();
          await unlink(path).catch(() => undefined);
          return { status: "empty" };
        }
        return { status: "ready", bytes: completeBytes };
      }
      return { status: "ready", bytes: info.size };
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
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      this.emitSkippedArchiveAlert(path, info.isSymbolicLink() ? "non_regular_active_symlink" : "non_regular_active", !this.ready);
      return;
    }
    if (info.size === 0) {
      await unlink(path).catch(() => undefined);
      return;
    }
    const pendingPath = path.replace(/\.log$/, `_end-${compactLogTimestamp(this.now())}.log`);
    await rename(path, pendingPath);
    this.queueCompression(pendingPath);
  }

  private queueCompression(sourcePath: string): void {
    if (this.closing || this.skippedArchivePaths.has(sourcePath)) return;
    if (!this.compressionQueue.includes(sourcePath)) this.compressionQueue.push(sourcePath);
    if (this.ready) this.scheduleCompression();
  }

  private scheduleCompression(): void {
    if (this.closing || this.compressionQueue.length === 0) return;
    if (this.compressionRetryTimer !== null) {
      clearTimeout(this.compressionRetryTimer);
      this.compressionRetryTimer = null;
    }
    if (this.compressionRunning !== null) return;
    const nowMs = Date.now();
    let readyIndex = -1;
    let earliestWaitMs = Infinity;
    for (let index = 0; index < this.compressionQueue.length; index += 1) {
      const filePath = this.compressionQueue[index]!;
      const retry = this.compressionRetryState.get(filePath);
      const nextRetryAtMs = retry ? retry.nextRetryAtMs : 0;
      if (nextRetryAtMs <= nowMs) {
        readyIndex = index;
        break;
      }
      earliestWaitMs = Math.min(earliestWaitMs, nextRetryAtMs - nowMs);
    }
    if (readyIndex >= 0) {
      const [sourcePath] = this.compressionQueue.splice(readyIndex, 1);
      if (sourcePath === undefined) return;
      this.compressionRunning = this.runNextCompression(sourcePath)
        .catch(() => undefined)
        .finally(() => {
          this.compressionRunning = null;
          if (!this.closing) this.scheduleCompression();
        });
      return;
    }
    if (Number.isFinite(earliestWaitMs)) {
      const delay = Math.max(1, earliestWaitMs);
      this.compressionRetryTimer = setTimeout(() => {
        this.compressionRetryTimer = null;
        this.scheduleCompression();
      }, delay);
      if (typeof this.compressionRetryTimer.unref === "function") this.compressionRetryTimer.unref();
    }
  }

  private emitCompressionAlert(entry: Record<string, unknown>, duringStartup: boolean): void {
    if (duringStartup) {
      this.warningsToEmit.push(entry);
    } else {
      this.log(entry);
    }
  }

  private emitSkippedArchiveAlert(filePath: string, reason: string, duringStartup: boolean): void {
    this.skippedArchivePaths.add(filePath);
    this.compressionRetryState.delete(filePath);
    const nowMs = this.now().getTime();
    if (nowMs - this.lastSkipWarningAt < 60_000) return;
    this.lastSkipWarningAt = nowMs;
    const entry = {
      level: "warn",
      event: "log_archive_skipped",
      file: basename(filePath),
      reason,
    };
    this.emitStderr(entry, false);
    this.emitCompressionAlert(entry, duringStartup);
  }

  private async unlinkVerifiedSource(sourcePath: string, expectedStat: Stats): Promise<"unlinked" | "changed" | "missing"> {
    let currentInfo: Stats;
    try {
      currentInfo = await lstat(sourcePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "missing";
      throw error;
    }
    if (
      currentInfo.isSymbolicLink() ||
      !currentInfo.isFile() ||
      currentInfo.dev !== expectedStat.dev ||
      currentInfo.ino !== expectedStat.ino
    ) {
      return "changed";
    }
    await unlink(sourcePath);
    return "unlinked";
  }

  private async quarantineConflictingArchive(archivePath: string): Promise<string> {
    const info = await lstat(archivePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw Object.assign(new Error(`non-regular archive target: ${basename(archivePath)}`), { code: "ENONREGULAR" });
    }
    const stamp = compactLogTimestamp(this.now());
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = `${archivePath}.conflict-${stamp}-${randomBytes(4).toString("hex")}`;
      try {
        await link(archivePath, candidate);
        await unlink(archivePath);
        return candidate;
      } catch (error) {
        const code = errorCode(error);
        if (code === "EEXIST") continue;
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") {
          const exists = await lstat(candidate).then(() => true, () => false);
          if (exists) continue;
          await rename(archivePath, candidate);
          return candidate;
        }
        throw error;
      }
    }
    throw new Error("failed to allocate unique conflict archive path");
  }

  private async reconcileExistingArchive(
    sourcePath: string,
    archivePath: string,
    duringStartup: boolean,
    verifiedSource?: { digest: FileDigest; fdStat: Stats },
  ): Promise<"resolved" | "recompress" | "backoff" | "skip_non_regular"> {
    let archiveInfo: Stats;
    try {
      archiveInfo = await lstat(archivePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "recompress";
      this.recordCompressionFailure(sourcePath, error, duringStartup);
      return "backoff";
    }
    if (archiveInfo.isSymbolicLink()) {
      this.emitSkippedArchiveAlert(archivePath, "non_regular_archive_symlink", duringStartup);
      this.skippedArchivePaths.add(sourcePath);
      this.compressionRetryState.delete(sourcePath);
      return "skip_non_regular";
    }
    if (!archiveInfo.isFile()) {
      // Directory or special file blocking target publication: preserve untouched and retry with exponential backoff (UL-03/UL-06).
      this.recordCompressionFailure(
        sourcePath,
        Object.assign(new Error(`archive path is not a regular file: ${basename(archivePath)}`), { code: "ENONREGULAR" }),
        duringStartup,
      );
      return "backoff";
    }

    let sourceDigest: FileDigest;
    let sourceStat: Stats;
    if (verifiedSource !== undefined) {
      sourceDigest = verifiedSource.digest;
      sourceStat = verifiedSource.fdStat;
    } else {
      let opened: { handle: FileHandle; lstatInfo: Stats; fdStat: Stats };
      try {
        opened = await openRegularFileNoFollow(sourcePath, "read");
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") {
          this.compressionRetryState.delete(sourcePath);
          return "resolved";
        }
        if (isNonRegularError(error)) {
          this.emitSkippedArchiveAlert(sourcePath, "non_regular_source", duringStartup);
          return "skip_non_regular";
        }
        this.recordCompressionFailure(sourcePath, error, duringStartup);
        return "backoff";
      }
      try {
        sourceDigest = await computeHandleDigest(opened.handle);
        sourceStat = opened.fdStat;
      } catch (error) {
        this.recordCompressionFailure(sourcePath, error, duringStartup);
        return "backoff";
      } finally {
        await opened.handle.close().catch(() => undefined);
      }
    }

    const outcome = await verifyGzipMatchesDigest(archivePath, sourceDigest);
    if (outcome.status === "match") {
      try {
        const unlinked = await this.unlinkVerifiedSource(sourcePath, sourceStat);
        if (unlinked === "changed") {
          this.emitSkippedArchiveAlert(sourcePath, "source_changed_before_unlink", duringStartup);
          return "skip_non_regular";
        }
      } catch (error) {
        this.recordCompressionFailure(sourcePath, error, duringStartup);
        return "backoff";
      }
      this.compressionRetryState.delete(sourcePath);
      this.archivedTotal += 1;
      if (!duringStartup) await this.cleanupAfterArchive();
      return "resolved";
    }
    if (outcome.status === "read_error") {
      if (isNonRegularError(outcome.error)) {
        this.emitSkippedArchiveAlert(archivePath, "non_regular_archive", duringStartup);
        this.skippedArchivePaths.add(sourcePath);
        this.compressionRetryState.delete(sourcePath);
        return "skip_non_regular";
      }
      this.recordCompressionFailure(sourcePath, outcome.error, duringStartup);
      return "backoff";
    }
    try {
      const quarantined = await this.quarantineConflictingArchive(archivePath);
      this.emitCompressionAlert({
        level: "warn",
        event: "log_archive_conflict",
        file: basename(archivePath),
        quarantined: basename(quarantined),
        reason: outcome.status,
      }, duringStartup);
      return "recompress";
    } catch (error) {
      if (isNonRegularError(error)) {
        this.emitSkippedArchiveAlert(archivePath, "non_regular_archive", duringStartup);
        this.skippedArchivePaths.add(sourcePath);
        this.compressionRetryState.delete(sourcePath);
        return "skip_non_regular";
      }
      this.recordCompressionFailure(sourcePath, error, duringStartup);
      return "backoff";
    }
  }

  private async publishArchiveExclusively(tempPath: string, archivePath: string): Promise<"published" | "exists"> {
    try {
      await link(tempPath, archivePath);
      await unlink(tempPath).catch(() => undefined);
      return "published";
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") return "exists";
      if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") {
        const exists = await lstat(archivePath).then(() => true, (statErr) => errorCode(statErr) !== "ENOENT");
        if (exists) return "exists";
        await rename(tempPath, archivePath);
        return "published";
      }
      throw error;
    }
  }

  private async runNextCompression(sourcePath: string): Promise<void> {
    if (this.skippedArchivePaths.has(sourcePath)) return;
    const archivePath = `${sourcePath}.gz`;
    let opened: { handle: FileHandle; lstatInfo: Stats; fdStat: Stats };
    try {
      opened = await openRegularFileNoFollow(sourcePath, "read");
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        this.compressionRetryState.delete(sourcePath);
        return;
      }
      if (isNonRegularError(error)) {
        this.emitSkippedArchiveAlert(sourcePath, "non_regular_source", false);
        return;
      }
      this.recordCompressionFailure(sourcePath, error, false);
      return;
    }

    try {
      const sourceDigest = await computeHandleDigest(opened.handle);
      const resolution = await this.reconcileExistingArchive(sourcePath, archivePath, false, {
        digest: sourceDigest,
        fdStat: opened.fdStat,
      });
      if (resolution === "resolved" || resolution === "backoff" || resolution === "skip_non_regular") {
        return;
      }
      const tempPath = join(this.dir, buildArchiveTempFilename(basename(archivePath)));
      ACTIVE_ARCHIVE_TEMP_PATHS.add(tempPath);
      try {
        await pipeline(
          Readable.from(readHandleChunks(opened.handle)),
          createGzip(),
          createWriteStream(tempPath, { flags: "wx", mode: LOG_FILE_MODE }),
        );
        await chmod(tempPath, LOG_FILE_MODE).catch(() => undefined);
        const verified = await verifyGzipMatchesDigest(tempPath, sourceDigest);
        if (verified.status !== "match") {
          throw new Error("archive validation failed");
        }
        const pub = await this.publishArchiveExclusively(tempPath, archivePath);
        if (pub === "exists") {
          await unlink(tempPath).catch(() => undefined);
          const rechecked = await this.reconcileExistingArchive(sourcePath, archivePath, false, {
            digest: sourceDigest,
            fdStat: opened.fdStat,
          });
          if (rechecked === "recompress") {
            throw new Error("archive appeared concurrently with conflict");
          }
          return;
        }
        await chmod(archivePath, LOG_FILE_MODE).catch(() => undefined);
        const unlinked = await this.unlinkVerifiedSource(sourcePath, opened.fdStat);
        if (unlinked === "changed") {
          this.emitSkippedArchiveAlert(sourcePath, "source_changed_before_unlink", false);
          return;
        }
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      } finally {
        ACTIVE_ARCHIVE_TEMP_PATHS.delete(tempPath);
      }
      this.compressionRetryState.delete(sourcePath);
      this.archivedTotal += 1;
      this.log({
        level: "debug",
        event: "log_archived",
        file: basename(archivePath),
        size: sourceDigest.bytes,
      });
      await this.cleanupAfterArchive();
    } catch (error) {
      this.recordCompressionFailure(sourcePath, error, false);
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  private recordCompressionFailure(sourcePath: string, error: unknown, duringStartup: boolean): void {
    this.archiveFailuresTotal += 1;
    const prev = this.compressionRetryState.get(sourcePath);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delay = Math.min(60_000, this.compressionBackoffMs * 2 ** Math.min(6, attempts - 1));
    this.compressionRetryState.set(sourcePath, {
      attempts,
      nextRetryAtMs: Date.now() + delay,
    });
    if (!this.compressionQueue.includes(sourcePath)) this.compressionQueue.push(sourcePath);
    const nowMs = this.now().getTime();
    if (nowMs - this.lastArchiveWarningAt >= 60_000) {
      this.lastArchiveWarningAt = nowMs;
      this.emitCompressionAlert({
        level: "error",
        event: "log_archive_failed",
        file: basename(sourcePath),
        error_code: errorCode(error),
        message: error instanceof Error ? error.message : String(error),
        attempt: attempts,
        retry: true,
      }, duringStartup);
    }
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
