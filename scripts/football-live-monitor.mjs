#!/usr/bin/env node
/**
 * football 全链路监控（只读）
 *
 * 合并旧的两个监控：
 *  - backend-watch.py：服务/日志/资源/PG 健康；
 *  - bsd-match-monitor.mjs：单场 BSD/内部/公开 API 状态对比。
 *
 * 新能力：
 *  - 自动发现未来 N 小时（默认 48h）全部比赛；
 *  - 赛前/赛中/赛后自适应轮询 BSD 原始事件、内部库、公开 API；
 *  - 持续读取 gateway/worker/periodic 日志，记录任何 error/failed/timeout/异常；
 *  - 校验公开 API 是否包含最新直播字段，并检查内外部状态一致性；
 *  - 输出 report.md/json、timeline、jsonl 原始数据。
 *
 * 只读：不写业务库、不重启服务、不修改服务端代码。
 *
 * 用法：
 *   node scripts/football-live-monitor.mjs --hours 48
 *   node scripts/football-live-monitor.mjs --once --limit-matches 5 --out /tmp/monitor-smoke
 *   node scripts/football-live-monitor.mjs --self-test
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import pg from "pg";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ENV_FILE = "/etc/football/gateway.env";
const MINUTE_MS = 60_000;
const PASSIVE_DB_INTERVAL_MS = 10_000;
const PASSIVE_SAMPLE_INTERVAL_MS = 60_000;
const PASSIVE_REPORT_INTERVAL_MS = 5 * MINUTE_MS;
const PASSIVE_STABLE_MS = 30 * MINUTE_MS;
const PASSIVE_MANUAL_RETRY_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIVE_STATUSES = new Set([
  "1st_half", "halftime", "2nd_half", "inprogress", "extratime", "penalties", "live",
  "first_half", "second_half", "et_first_half", "et_second_half",
]);
const FINAL_STATUSES = new Set(["finished", "aet", "canceled", "cancelled", "abandoned", "walkover", "awarded"]);
const DISRUPTED_STATUSES = new Set(["postponed", "canceled", "cancelled", "abandoned", "suspended", "interrupted", "awarded", "walkover", "unresolved"]);

const SERVICES = {
  "football-gateway.service": "gateway(HTTP API)",
  "football-worker.service": "worker(实时任务)",
  "football-periodic.service": "periodic(15min 定时)",
  "football.target": "target(聚合单元)",
};

const ONESHOT_SERVICES = new Set(["football-periodic.service"]);

const LOG_FILES = [
  "/var/log/football/gateway.log",
  "/var/log/football/worker.log",
  "/var/log/football/periodic.log",
];

const ERROR_EVENT_RE = /(error|fail|timeout|exception|conflict|unavailable|alert|fatal|crash|panic|denied|exhausted|mismatch|stale)/i;
const NON_ERROR_EVENTS = new Set([
  "stale_scheduled_swept",
  "log_suppressed",
  "provider_comparison_skipped",
]);
const ERROR_TEXT_RE = /(error|exception|traceback|unhandled|econn|etimedout|econnrefused|57p01|failed|timeout|fatal|panic)/i;
const REQUIRED_PUBLIC_FIELDS = [
  "match_status",
  "regular_home_score",
  "regular_away_score",
  "live_home_score",
  "live_away_score",
  "display_minute",
  "stage",
  "settlement_status",
];

export function parseArgs(args = []) {
  const options = {
    hours: 48,
    postMinutes: 30,
    intervalMs: 15_000,
    refreshMs: 5 * MINUTE_MS,
    reportMs: 5 * MINUTE_MS,
    sampleMs: 30_000,
    out: null,
    envFile: DEFAULT_ENV_FILE,
    once: false,
    limitMatches: 0,
    selfTest: false,
    passive: false,
    matchId: null,
    bsdEventId: null,
    manualPostponeAt: null,
    maxUntil: null,
    changesSince: null,
    keepManual: false,
  };
  const parseDateArg = (raw, label) => {
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) throw new Error(`${label} 必须是有效 ISO 时间`);
    return new Date(parsed);
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = () => args[++index];
    if (arg === "--hours") options.hours = Number(value());
    else if (arg === "--post-minutes") options.postMinutes = Number(value());
    else if (arg === "--interval-ms") options.intervalMs = Number(value());
    else if (arg === "--out") options.out = value();
    else if (arg === "--env-file") options.envFile = value();
    else if (arg === "--limit-matches") options.limitMatches = Number(value());
    else if (arg === "--once") options.once = true;
    else if (arg === "--self-test") options.selfTest = true;
    else if (arg === "--passive") options.passive = true;
    else if (arg === "--match-id") options.matchId = value();
    else if (arg === "--bsd-event-id") options.bsdEventId = value();
    else if (arg === "--manual-postpone-at") options.manualPostponeAt = parseDateArg(value(), "--manual-postpone-at");
    else if (arg === "--max-until") options.maxUntil = parseDateArg(value(), "--max-until");
    else if (arg === "--changes-since") options.changesSince = parseDateArg(value(), "--changes-since");
    else if (arg === "--keep-manual") options.keepManual = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (options.passive) {
    if (typeof options.matchId !== "string" || !UUID_RE.test(options.matchId)) {
      throw new Error("--passive 需要合法的 --match-id UUID");
    }
    if (!(options.manualPostponeAt instanceof Date)) {
      throw new Error("--passive 需要 --manual-postpone-at");
    }
    if (!(options.maxUntil instanceof Date)) {
      throw new Error("--passive 需要 --max-until");
    }
    if (options.maxUntil.getTime() <= options.manualPostponeAt.getTime()) {
      throw new Error("--max-until 必须晚于 --manual-postpone-at");
    }
  }
  if (!Number.isFinite(options.hours) || options.hours <= 0 || options.hours > 72) {
    throw new Error("--hours 必须是 0-72 之间的数字");
  }
  if (!Number.isInteger(options.postMinutes) || options.postMinutes < 0 || options.postMinutes > 180) {
    throw new Error("--post-minutes 必须是 0-180 的整数");
  }
  if (!Number.isInteger(options.limitMatches) || options.limitMatches < 0) {
    throw new Error("--limit-matches 必须是非负整数");
  }
  return options;
}

export function parseEnvFile(path) {
  if (!existsSync(path)) return {};
  const result = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function extractEventSummary(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    status: raw.status ?? null,
    period: raw.period ?? null,
    current_minute: raw.current_minute ?? null,
    home_score: raw.home_score ?? null,
    away_score: raw.away_score ?? null,
    home_score_ht: raw.home_score_ht ?? null,
    away_score_ht: raw.away_score_ht ?? null,
    penalty_shootout: raw.penalty_shootout ?? null,
    extra_time_score: raw.extra_time_score ?? null,
    event_date: raw.event_date ?? null,
    stage: raw.stage ?? null,
    round_number: raw.round_number ?? null,
  };
}

export function statusKey(summary) {
  if (!summary) return "unknown";
  return [
    summary.status ?? "",
    summary.period ?? "",
    summary.current_minute ?? "",
    summary.home_score ?? "",
    summary.away_score ?? "",
    JSON.stringify(summary.penalty_shootout ?? null),
    JSON.stringify(summary.extra_time_score ?? null),
  ].join("|");
}

export function diffSummary(previous, current) {
  if (!previous || !current) return [];
  const changes = [];
  for (const key of ["status", "period", "current_minute", "home_score", "away_score", "home_score_ht", "away_score_ht"]) {
    if (previous[key] !== current[key]) changes.push({ field: key, from: previous[key], to: current[key] });
  }
  if (JSON.stringify(previous.penalty_shootout ?? null) !== JSON.stringify(current.penalty_shootout ?? null)) {
    changes.push({ field: "penalty_shootout", from: previous.penalty_shootout, to: current.penalty_shootout });
  }
  if (JSON.stringify(previous.extra_time_score ?? null) !== JSON.stringify(current.extra_time_score ?? null)) {
    changes.push({ field: "extra_time_score", from: previous.extra_time_score, to: current.extra_time_score });
  }
  return changes;
}

export function classifyLogLine(line) {
  const text = String(line ?? "").trim();
  if (!text) return null;
  try {
    const doc = JSON.parse(text);
    const event = typeof doc.event === "string" ? doc.event : (typeof doc.msg === "string" ? doc.msg : "json");
    const level = typeof doc.level === "string" ? doc.level.toLowerCase() : "";
    const errorCategories = doc.error_categories && typeof doc.error_categories === "object"
      ? Object.keys(doc.error_categories)
      : [];
    const hardError =
      level === "error" || level === "alert" || level === "fatal" ||
      (typeof doc.status === "number" && doc.status >= 500) ||
      (typeof doc.outcome === "string" && ["failed", "partial"].includes(doc.outcome)) ||
      errorCategories.length > 0 ||
      (Array.isArray(doc.failed) && doc.failed.length > 0) ||
      doc.stack_trace !== undefined;
    const eventError = !NON_ERROR_EVENTS.has(event) && ERROR_EVENT_RE.test(event);
    const errorish = hardError || eventError;
    return { kind: "json", event, level, errorish, doc };
  } catch {
    return { kind: "text", event: "non_json", level: "", errorish: ERROR_TEXT_RE.test(text), doc: { line: text.slice(0, 2000) } };
  }
}

export function choosePollDelayMs(now, kickoffAt, statuses, finishedAt, postMinutes = 30) {
  const nowMs = now.getTime();
  const kickoffMs = kickoffAt instanceof Date ? kickoffAt.getTime() : Number.NaN;
  const list = [...statuses].filter((status) => typeof status === "string" && status.length > 0);
  if (list.some((status) => LIVE_STATUSES.has(status))) return 30_000;
  if (list.some((status) => FINAL_STATUSES.has(status))) {
    if (finishedAt instanceof Date && nowMs > finishedAt.getTime() + postMinutes * MINUTE_MS) return null;
    return 5 * MINUTE_MS;
  }
  if (list.some((status) => DISRUPTED_STATUSES.has(status))) return 5 * MINUTE_MS;
  if (Number.isFinite(kickoffMs) && nowMs >= kickoffMs - 30 * MINUTE_MS) return 60_000;
  return 15 * MINUTE_MS;
}

export function readNewLines(file, state, maxBytes = 512 * 1024) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return [];
  }
  if (size < state.offset) state.offset = 0;
  if (size === state.offset) return [];
  const start = state.offset;
  const length = Math.min(size - start, maxBytes);
  const fd = openSync(file, "r");
  const buffer = Buffer.alloc(length);
  let read = 0;
  try {
    read = readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  if (read <= 0) return [];
  const lastNewline = buffer.lastIndexOf(0x0a, read - 1);
  if (lastNewline < 0) {
    if (start + read >= size) {
      state.offset = start + read;
      return [buffer.subarray(0, read).toString("utf8")];
    }
    return [];
  }
  state.offset = start + lastNewline + 1;
  return buffer.subarray(0, lastNewline).toString("utf8").split("\n");
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : value;
}

function appendJsonl(path, entry) {
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

function writeAtomic(path, content) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

function escapeMarkdown(value) {
  return String(value ?? "—").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function validateIdentifier(value, label) {
  if (typeof value !== "string" || !/^[a-z0-9_]+$/.test(value)) {
    throw new Error(`${label} 非法: ${value}`);
  }
  return value;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { Accept: "application/json", ...(options.headers ?? {}) },
    });
    const text = await response.text();
    let body = null;
    try {
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timeout);
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function runCommand(command, args, execFn = execFileSync) {
  try {
    const stdout = execFn(command, args, { encoding: "utf8", timeout: 10_000 }).trim();
    return { ok: true, stdout };
  } catch (error) {
    return {
      ok: false,
      stdout: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function readService(unit, execFn = execFileSync) {
  const result = runCommand(
    "systemctl",
    ["show", unit, "-p", "ActiveState", "-p", "SubState", "-p", "MainPID", "-p", "NRestarts", "--no-pager"],
    execFn,
  );
  if (!result.ok) {
    return {
      unit,
      sample_error: true,
      error: result.error ?? "systemctl_failed",
      active_state: null,
      sub_state: null,
      main_pid: null,
      restarts: null,
      rss_kb: null,
      memory_current: null,
      cpu_usage_usec: null,
    };
  }
  const fields = {};
  for (const line of result.stdout.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1);
  }
  const mainPid = Number(fields.MainPID ?? 0);
  let rssKb = null;
  if (mainPid > 0 && existsSync(`/proc/${mainPid}/status`)) {
    const match = /VmRSS:\s+(\d+)\s+kB/.exec(readFileSync(`/proc/${mainPid}/status`, "utf8"));
    if (match) rssKb = Number(match[1]);
  }
  const cgroup = `/sys/fs/cgroup/system.slice/${unit}`;
  let memoryCurrent = null;
  let cpuUsageUsec = null;
  try { memoryCurrent = Number(readFileSync(join(cgroup, "memory.current"), "utf8").trim()); } catch { /* optional */ }
  try {
    const stat = readFileSync(join(cgroup, "cpu.stat"), "utf8");
    const match = /usage_usec\s+(\d+)/.exec(stat);
    if (match) cpuUsageUsec = Number(match[1]);
  } catch { /* optional */ }
  return {
    unit,
    sample_error: false,
    active_state: fields.ActiveState ?? "unknown",
    sub_state: fields.SubState ?? "unknown",
    main_pid: mainPid,
    restarts: Number(fields.NRestarts ?? 0),
    rss_kb: rssKb,
    memory_current: memoryCurrent,
    cpu_usage_usec: cpuUsageUsec,
  };
}

export function createServiceTracker() {
  return {
    lastValid: new Map(),
    inactiveCounts: new Map(),
  };
}

export function evaluateServiceSample(tracker, unit, current, { log, pushAlert }) {
  if (current.sample_error) {
    log?.({ event: "monitor_sample_error", unit, error: current.error ?? "systemctl_failed" });
    return;
  }
  const prevValid = tracker.lastValid.get(unit) ?? null;
  const isOneshot = ONESHOT_SERVICES.has(unit);
  const failed = isOneshot ? current.active_state === "failed" : current.active_state !== "active";

  if (failed) {
    const count = (tracker.inactiveCounts.get(unit) ?? 0) + 1;
    tracker.inactiveCounts.set(unit, count);
    if (isOneshot || count >= 2) {
      pushAlert("service_inactive", "critical", `${unit} 状态为 ${current.active_state}/${current.sub_state}`, { unit });
    }
  } else {
    tracker.inactiveCounts.set(unit, 0);
  }

  if (
    !isOneshot &&
    prevValid &&
    !prevValid.sample_error &&
    typeof prevValid.main_pid === "number" &&
    prevValid.main_pid > 0 &&
    typeof current.main_pid === "number" &&
    current.main_pid > 0 &&
    prevValid.main_pid !== current.main_pid
  ) {
    pushAlert("service_pid_change", "warning", `${unit} 主 PID 变化 ${prevValid.main_pid} -> ${current.main_pid}`, { unit });
  }

  tracker.lastValid.set(unit, current);
}

function computeCpuPercent(previous, current, elapsedMs) {
  if (!previous || !current || previous.sample_error || current.sample_error || previous.cpu_usage_usec == null || current.cpu_usage_usec == null || elapsedMs <= 0) return null;
  return ((current.cpu_usage_usec - previous.cpu_usage_usec) / 1000) / elapsedMs * 100;
}

async function createPool(databaseUrl) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 2,
    application_name: "football-live-monitor",
    connectionTimeoutMillis: 5_000,
    statement_timeout: 30_000,
  });
  pool.on("error", (error) => {
    console.error(JSON.stringify({ event: "monitor_pg_pool_error", message: error.message }));
  });
  return pool;
}

async function discoverMatches(pool, { schema, namespace, now, hours, limit }) {
  const table = `"${schema}"."${namespace}_matches"`;
  const map = `"${schema}"."${namespace}_match_src_map"`;
  const fn = `"${schema}"."jsonb_utc_timestamptz"`;
  const query = `
    SELECT m._id,
           m.document->>'match_id' AS match_id,
           m.document->>'league_id' AS league_id,
           m.document->>'season_id' AS season_id,
           m.document->>'round_id' AS round_id,
           m.document->>'stage' AS stage,
           m.document->>'match_status' AS match_status,
           m.document->>'kickoff_at' AS kickoff_at,
           m.document->>'regular_home_score' AS regular_home_score,
           m.document->>'regular_away_score' AS regular_away_score,
           m.document->>'live_home_score' AS live_home_score,
           m.document->>'live_away_score' AS live_away_score,
           m.document->>'next_poll_at' AS next_poll_at,
           sm.document->>'provider_match_id' AS bsd_event_id
    FROM ${table} m
    LEFT JOIN LATERAL (
      SELECT document FROM ${map}
      WHERE document->>'match_id' = m.document->>'match_id'
        AND document->>'provider' = 'bsd'
      LIMIT 1
    ) sm ON true
    WHERE m.document->>'superseded_by' IS NULL
      AND m.document->>'kickoff_at' ~ '^\\d{4}-\\d{2}-\\d{2}'
      AND ${fn}(m.document->>'kickoff_at') BETWEEN ${fn}($1) AND ${fn}($2)
    ORDER BY ${fn}(m.document->>'kickoff_at') ASC, m.document->>'match_id' ASC
    ${limit > 0 ? `LIMIT ${Number(limit)}` : ""}
  `;
  const from = new Date(now.getTime() - 3 * 60 * MINUTE_MS).toISOString();
  const to = new Date(now.getTime() + hours * 60 * MINUTE_MS).toISOString();
  const result = await pool.query(query, [from, to]);
  return result.rows;
}

async function loadInternalDocument(pool, { schema, namespace, matchId }) {
  const table = `"${schema}"."${namespace}_matches"`;
  const result = await pool.query(
    `SELECT document FROM ${table} WHERE document->>'match_id' = $1 LIMIT 1`,
    [matchId],
  );
  return result.rows[0]?.document ?? null;
}

function parseTimestampMs(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isSnapshotSkewNewerPublic(internal, data) {
  const internalTs = parseTimestampMs(internal?.live_score_updated_at);
  const publicTs = parseTimestampMs(data?.live_score_updated_at);
  if (internalTs === publicTs) return false;
  if (publicTs !== null && internalTs !== null) {
    return publicTs > internalTs;
  }
  if (internalTs === null && publicTs !== null) {
    return !FINAL_STATUSES.has(internal?.match_status);
  }
  if (internalTs !== null && publicTs === null) {
    return internal?.match_status === "live" && FINAL_STATUSES.has(data?.match_status);
  }
  return false;
}

export function comparePublicAndInternal(internal, data) {
  if (!internal || !data) {
    return { snapshotSkew: false, mismatches: [], displayMinuteRegression: false };
  }
  if (isSnapshotSkewNewerPublic(internal, data)) {
    return { snapshotSkew: true, mismatches: [], displayMinuteRegression: false };
  }
  const pairs = [
    ["match_status", internal.match_status, data.match_status],
    ["regular_home_score", internal.regular_home_score, data.regular_home_score],
    ["regular_away_score", internal.regular_away_score, data.regular_away_score],
    ["live_home_score", internal.live_home_score ?? null, data.live_home_score ?? null],
    ["live_away_score", internal.live_away_score ?? null, data.live_away_score ?? null],
  ];
  const mismatches = pairs.filter(([, left, right]) => left !== right);
  const displayMinuteRegression =
    typeof internal.display_minute === "number" &&
    typeof data.display_minute === "number" &&
    data.display_minute < internal.display_minute;
  return { snapshotSkew: false, mismatches, displayMinuteRegression };
}

async function readPgStats(pool) {
  const maxResult = await pool.query("SHOW max_connections");
  const activity = await pool.query(`
    SELECT coalesce(nullif(application_name, ''), '(empty)') AS app, count(*)::int AS n
    FROM pg_stat_activity WHERE datname IS NOT NULL GROUP BY 1 ORDER BY 2 DESC
  `);
  const max = Number(maxResult.rows[0]?.max_connections ?? 0);
  const used = activity.rows.reduce((sum, row) => sum + row.n, 0);
  return { max_connections: max, used, ratio: max > 0 ? used / max : null, by_app: activity.rows };
}

function publicData(body) {
  if (!body || typeof body !== "object") return null;
  return body.data && typeof body.data === "object" ? body.data : body;
}

function publicValue(data, key) {
  return data && Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
}

function serviceAlertKey(unit, kind) {
  return `service:${unit}:${kind}`;
}

function createMatchState(row, now) {
  return {
    matchId: row.match_id,
    bsdEventId: row.bsd_event_id ?? null,
    leagueId: row.league_id ?? null,
    seasonId: row.season_id ?? null,
    roundId: row.round_id ?? null,
    stage: row.stage ?? null,
    kickoffAt: new Date(row.kickoff_at),
    internalStatus: row.match_status ?? null,
    bsdSummary: null,
    bsdStatusKey: null,
    lastInternal: null,
    lastPublic: null,
    lastObservedAt: null,
    finishedAt: null,
    nextAt: now,
    polls: 0,
    transitions: 0,
    lastError: null,
    apiStatuses: [],
    fieldWarnings: new Set(),
    active: true,
    discoveredAt: now,
  };
}

export function buildCsvRows(states) {
  return [...states.values()].map((state) => ({
    match_id: state.matchId,
    league_id: state.leagueId,
    kickoff_at: iso(state.kickoffAt),
    bsd_event_id: state.bsdEventId,
    bsd_status: state.bsdSummary?.status ?? null,
    internal_status: state.lastInternal?.match_status ?? state.internalStatus ?? null,
    public_status: state.lastPublic?.match_status ?? null,
    score: state.lastPublic
      ? `${state.lastPublic.regular_home_score ?? "—"}:${state.lastPublic.regular_away_score ?? "—"}`
      : null,
    live_score: state.lastPublic
      ? `${state.lastPublic.live_home_score ?? "—"}:${state.lastPublic.live_away_score ?? "—"}`
      : null,
    display_minute: state.lastPublic?.display_minute ?? null,
    polls: state.polls,
    transitions: state.transitions,
    last_error: state.lastError,
  }));
}

function formatServiceActiveState(service) {
  if (!service) return "unknown";
  if (service.sample_error) return "sample_error";
  if (ONESHOT_SERVICES.has(service.unit)) {
    return service.active_state === "inactive"
      ? "oneshot (inactive 正常)"
      : `oneshot (${service.active_state ?? "unknown"})`;
  }
  return service.active_state ?? "unknown";
}

export function renderReport(input) {
  const { start, now, deadline, states, alerts, logErrorCounts, samples, pgStats, services, logGrowth } = input;
  const rows = buildCsvRows(states);
  const recentAlerts = alerts.slice(-80).reverse();
  const topLogErrors = Object.entries(logErrorCounts).sort((a, b) => b[1] - a[1]).slice(0, 30);
  const serviceRows = Object.values(services).map((service) => [
    service.unit,
    formatServiceActiveState(service),
    service.sample_error ? "—" : (service.sub_state ?? "unknown"),
    service.main_pid || "—",
    service.rss_kb == null ? "—" : `${(service.rss_kb / 1024).toFixed(1)}MB`,
    computeCpuPercent(samples.at(-2)?.services?.[service.unit], service, 30_000)?.toFixed(1) ?? "—",
  ]);
  return `# football 全链路监控报告

- 生成时间：${iso(now)}
- 监控窗口：${iso(start)} → ${iso(deadline)}
- 已发现比赛：${states.size} 场
- 告警：${alerts.length} 条
- 日志错误事件：${Object.values(logErrorCounts).reduce((sum, n) => sum + n, 0)} 条

## 1. 服务与数据库

| 服务 | Active | Sub | PID | RSS | CPU% |
|---|---|---|---|---:|---:|
${serviceRows.map((row) => `| ${row.join(" | ")} |`).join("\n")}

- PG 连接：${pgStats ? `${pgStats.used}/${pgStats.max_connections}（${pgStats.ratio == null ? "—" : `${(pgStats.ratio * 100).toFixed(1)}%`}）` : "未采集"}
- PG 按应用：${pgStats ? pgStats.by_app.map((row) => `${row.app}=${row.n}`).join("，") : "—"}

## 2. 比赛状态

| match_id | 联赛 | 开球 | BSD | 内部 | 公开 | 正式比分 | 直播比分 | 分钟 | 轮询 | 变化 |
|---|---|---|---|---|---|---:|---:|
${rows.map((row) => `| ${escapeMarkdown(row.match_id)} | ${escapeMarkdown(row.league_id)} | ${escapeMarkdown(row.kickoff_at)} | ${escapeMarkdown(row.bsd_status)} | ${escapeMarkdown(row.internal_status)} | ${escapeMarkdown(row.public_status)} | ${escapeMarkdown(row.score)} | ${escapeMarkdown(row.live_score)} | ${escapeMarkdown(row.display_minute)} | ${row.polls} | ${row.transitions} |`).join("\n")}

## 3. 日志错误 Top 30

| 事件 | 次数 |
|---|---:|
${topLogErrors.length === 0 ? "| — | 0 |" : topLogErrors.map(([event, count]) => `| \`${escapeMarkdown(event)}\` | ${count} |`).join("\n")}

## 4. 日志增长

| 文件 | 起始 | 当前 | 增量 |
|---|---:|---:|---:|
${Object.entries(logGrowth).map(([file, row]) => `| \`${escapeMarkdown(file)}\` | ${row.start} | ${row.current} | ${row.current - row.start} |`).join("\n")}

## 5. 最近告警

| 时间 | 级别 | 规则 | 说明 |
|---|---|---|---|
${recentAlerts.length === 0 ? "| — | — | — | 暂无 |" : recentAlerts.map((alert) => `| ${escapeMarkdown(alert.at)} | ${escapeMarkdown(alert.severity)} | ${escapeMarkdown(alert.rule)} | ${escapeMarkdown(alert.message)} |`).join("\n")}

## 6. 优化提示

${buildHints(input).map((hint) => `- ${hint}`).join("\n") || "- 暂无明显异常"}
`;
}

function buildHints(input) {
  const hints = [];
  const { alerts, logErrorCounts, pgStats, states } = input;
  const rules = new Set(alerts.map((alert) => alert.rule));
  const hasResidentInactiveAlert = alerts.some(
    (alert) => alert.rule === "service_inactive" && !ONESHOT_SERVICES.has(alert.evidence?.unit),
  );
  const hasOneshotFailedAlert = alerts.some(
    (alert) => alert.rule === "service_inactive" && ONESHOT_SERVICES.has(alert.evidence?.unit),
  );
  if (hasResidentInactiveAlert) hints.push("有服务不处于 active，先看 systemctl status 与最近日志。");
  if (hasOneshotFailedAlert) hints.push("oneshot 定时任务执行失败，先看 periodic 日志。");
  if (rules.has("health_not_200")) hints.push("gateway /health 非 200，优先检查 PG 连接与 worker tick。");
  if (logErrorCounts.jobs_worker_tick_timeout) hints.push("出现 worker tick 超时，检查慢上游与 tick 预算。");
  if (logErrorCounts.provider_fixture_failure) hints.push("provider_fixture_failure 较多，检查 BSD/5d 配额与映射缺失。");
  if (pgStats && pgStats.ratio != null && pgStats.ratio >= 0.7) hints.push("PG 连接使用率超过 70%，检查连接泄漏或扩容。");
  if (rules.has("api_contract_missing_field")) hints.push("公开 API 缺少最新直播字段，检查网关是否已部署最新代码。");
  if (rules.has("public_internal_mismatch")) hints.push("内部库与公开 API 状态/比分不一致，检查 gateway 缓存或读取路径。");
  if ([...states.values()].some((state) => state.bsdEventId == null)) hints.push("部分比赛没有 BSD 映射，只能监控内部/公开 API。");
  return hints;
}

export function renderTimeline(transitions) {
  const lines = ["# 状态变化时间线", "", "| 时间 | match_id | 变化 |", "|---|---|---|"];
  for (const entry of transitions.slice(-2000)) {
    const changes = entry.changes.map((change) => `${change.field}: ${JSON.stringify(change.from)} → ${JSON.stringify(change.to)}`).join("; ");
    lines.push(`| ${entry.observed_at} | ${entry.match_id} | ${escapeMarkdown(changes)} |`);
  }
  return `${lines.join("\n")}\n`;
}

export function extractPassiveSummary(document) {
  const doc = document && typeof document === "object" ? document : {};
  return {
    match_status: doc.match_status ?? null,
    kickoff_at: doc.kickoff_at ?? null,
    updated_at: doc.updated_at ?? null,
    next_poll_at: doc.next_poll_at ?? null,
    control_mode: doc.control_mode === "manual" ? "manual" : "auto",
    manual_control: doc.manual_control ?? null,
    provider_last_observed: doc.provider_last_observed ?? null,
    settlement_status: doc.settlement_status ?? null,
    regular_home_score: doc.regular_home_score ?? null,
    regular_away_score: doc.regular_away_score ?? null,
    prediction_closed_at: doc.prediction_closed_at ?? null,
    superseded_by: doc.superseded_by ?? null,
  };
}

export function diffPassiveSummary(previous, current) {
  if (!previous || !current) return [];
  const fields = [
    "match_status", "kickoff_at", "updated_at", "next_poll_at", "control_mode",
    "settlement_status", "regular_home_score", "regular_away_score", "prediction_closed_at",
  ];
  const changes = [];
  for (const field of fields) {
    if (previous[field] !== current[field]) changes.push({ field, from: previous[field], to: current[field] });
  }
  const left = previous.provider_last_observed ?? null;
  const right = current.provider_last_observed ?? null;
  if ((left?.match_status ?? null) !== (right?.match_status ?? null)) {
    changes.push({ field: "provider_last_observed.match_status", from: left?.match_status ?? null, to: right?.match_status ?? null });
  }
  if ((left?.observed_at ?? null) !== (right?.observed_at ?? null)) {
    changes.push({ field: "provider_last_observed.observed_at", from: left?.observed_at ?? null, to: right?.observed_at ?? null });
  }
  return changes;
}

export function decidePostponeAction(summary) {
  const internalStatus = summary?.match_status ?? null;
  const observedStatus = summary?.provider_last_observed?.match_status ?? null;
  if (internalStatus === "postponed") {
    return { kind: "already_recognized", upstream_postponed: true, internal_status: internalStatus, observed_status: observedStatus };
  }
  if (observedStatus === "postponed") {
    return { kind: "recognition_failed", upstream_postponed: true, internal_status: internalStatus, observed_status: observedStatus };
  }
  return { kind: "upstream_not_postponed", upstream_postponed: false, internal_status: internalStatus, observed_status: observedStatus };
}

export function changeStatus(row) {
  if (!row || typeof row !== "object") return null;
  for (const key of ["status", "new_status", "to", "match_status"]) {
    if (typeof row[key] === "string") return row[key];
  }
  return null;
}

export function pickChangeRow(body, eventId) {
  const rows = body && Array.isArray(body.changes) ? body.changes : [];
  const wanted = String(eventId);
  const matching = rows.filter((row) => String(row?.event_id) === wanted);
  if (matching.length === 0) return null;
  const byNewest = [...matching].sort((left, right) => {
    const leftTime = Date.parse(changeTimestamp(left) ?? "") || 0;
    const rightTime = Date.parse(changeTimestamp(right) ?? "") || 0;
    return rightTime - leftTime;
  });
  return byNewest.find((row) => changeStatus(row) === "postponed") ?? byNewest[0];
}

export function changeTimestamp(row) {
  if (!row || typeof row !== "object") return null;
  for (const key of ["changed_at", "observed_at", "updated_at", "created_at", "timestamp", "at"]) {
    const value = row[key];
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString();
  }
  return null;
}

function formatDelay(ms) {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const sign = ms < 0 ? "-" : "";
  const totalSeconds = Math.round(Math.abs(ms) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const human = hours > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${minutes}m ${seconds}s`;
  return `${sign}${human}（${sign}${Math.round(ms / 1000)} 秒）`;
}

function renderPassiveReport(input) {
  const {
    state, services, health, pgStats, logErrorCounts, logGrowth, samples, timeline,
    matchLogCount, logErrorsSample, start, outDir,
  } = input;
  const latest = state.lastSummary ?? {};
  const manual = state.manual ?? {};
  const changes = state.changes ?? {};
  const publicFinal = state.publicFinal ?? null;
  const autoSwitch = state.autoSwitch ?? null;
  const upstreamChangedAt = changes.changed_at ?? null;
  const upstreamSource = changes.changed_at_source ?? (changes.found ? "changes_feed" : "unavailable");
  const rowStatus = changeStatus(changes.row);
  const upstreamEverPostponed = rowStatus === "postponed"
    || state.upstreamSeenPostponed
    || state.preManualInternalPostponedAt !== null;
  const postponeEvidenceAt = rowStatus === "postponed"
    ? upstreamChangedAt
    : (state.firstProviderPostponedObservedValue?.observed_at ?? state.preManualInternalPostponedUpdatedAt ?? null);
  const backendFirstObservedAt = state.firstProviderPostponedObservedValue?.observed_at
    ?? state.preManualInternalPostponedUpdatedAt
    ?? null;
  const preciseUpstreamTime = upstreamSource === "changes_feed" && upstreamChangedAt !== null;
  const recognitionDelay = preciseUpstreamTime && backendFirstObservedAt
    ? Date.parse(backendFirstObservedAt) - Date.parse(upstreamChangedAt)
    : null;
  const internalUpdatedAt = state.lastInternalUpdatedAt ?? latest.updated_at ?? null;
  const internalDelay = preciseUpstreamTime && internalUpdatedAt
    ? Date.parse(internalUpdatedAt) - Date.parse(upstreamChangedAt)
    : null;
  const delayLabel = (value) => (preciseUpstreamTime ? formatDelay(value) : "—（上游时间为回退值，无法精确计算）");

  let upstreamFinal = "未观测到延期";
  if (upstreamEverPostponed) upstreamFinal = rowStatus === "postponed" || state.upstreamSeenPostponed
    ? "已延期"
    : "曾观测到延期";
  else if (changes.found) upstreamFinal = `未延期（changes 最新状态=${rowStatus ?? "未知"}）`;
  else if (changes.http_status && changes.http_status !== 200) upstreamFinal = "未知（changes 查询失败）";

  let recognitionFinal = "无法判定";
  const manualAt = state.decisionAt ? Date.parse(state.decisionAt) : null;
  if (state.preManualInternalPostponedAt) {
    recognitionFinal = "已识别（手动前内部状态已变为 postponed）";
  } else if (changes.found && rowStatus === "postponed" && manualAt && upstreamChangedAt && Date.parse(upstreamChangedAt) <= manualAt && manual.applied_at) {
    recognitionFinal = "识别失败（上游已延期，内部未跟随，已人工兜底）";
  } else if (!changes.found && state.firstProviderPostponedObservedAt && manual.applied_at) {
    recognitionFinal = "不确定 / 疑似识别失败（changes feed 无该场，按首次后端观测推断）";
  } else if (changes.found && rowStatus === "postponed" && manualAt && upstreamChangedAt && Date.parse(upstreamChangedAt) > manualAt) {
    recognitionFinal = "上游在我们人工兜底之后才延期（人工先行）";
  } else if (!upstreamEverPostponed) {
    recognitionFinal = "上游未延期，本次为人工兜底";
  } else if (manual.applied_at && postponeEvidenceAt && manualAt && Date.parse(postponeEvidenceAt) > manualAt) {
    recognitionFinal = "上游在我们人工兜底之后才延期（人工先行）";
  }

  const serviceRows = Object.values(services ?? {}).map((service) => [
    service.unit,
    formatServiceActiveState(service),
    service.sample_error ? "—" : (service.sub_state ?? "unknown"),
    service.main_pid || "—",
    service.rss_kb == null ? "—" : `${(service.rss_kb / 1024).toFixed(1)}MB`,
  ]);
  const topLogErrors = Object.entries(logErrorCounts ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 30);
  const recentTimeline = timeline.slice(-120).reverse();
  const publicStatus = publicFinal?.data?.match_status ?? "—";
  const publicScore = publicFinal?.data
    ? `${publicFinal.data.regular_home_score ?? "—"}:${publicFinal.data.regular_away_score ?? "—"}`
    : "—";

  return `# 曼联 vs 考文垂 延期监控报告

- 生成时间：${new Date().toISOString()}
- 监控窗口：${start.toISOString()} → ${state.maxUntil ?? "—"}
- 输出目录：\`${outDir}\`
- match_id：\`${state.matchId}\`
- BSD event_id：\`${state.bsdEventId ?? "—"}\`
- 开球：${latest.kickoff_at ?? "—"}
- 结束原因：${state.endReason ?? "运行中"}

## 1. 结论

| 项目 | 结果 |
|---|---|
| 上游是否延期 | ${escapeMarkdown(upstreamFinal)} |
| 上游 changed_at | ${escapeMarkdown(upstreamChangedAt ?? "—")}（来源：${escapeMarkdown(upstreamSource)}） |
| 后端是否识别 | ${escapeMarkdown(recognitionFinal)} |
| 后端首次观测时间 | ${escapeMarkdown(backendFirstObservedAt ?? "—")} |
| 内部 updated_at | ${escapeMarkdown(internalUpdatedAt ?? "—")} |
| 识别延迟 | ${escapeMarkdown(delayLabel(recognitionDelay))} |
| 内部更新延迟 | ${escapeMarkdown(delayLabel(internalDelay))} |
| 是否手动改延期 | ${manual.applied_at ? `是，${manual.applied_at}` : (state.manualNeeded ? "是，但未成功" : "否")} |
| 手动改延期结果 | ${escapeMarkdown(manual.last_result ?? "—")} |
| 公开 API 最终状态 | ${escapeMarkdown(publicStatus)}，比分 ${escapeMarkdown(publicScore)} |
| 是否切回 auto | ${autoSwitch ? escapeMarkdown(autoSwitch.result) : "未执行"} |

## 2. 上游 changes feed（仅最后一次只读查询）

- 查询时间：${changes.requested_at ?? "—"}
- since：${changes.since ?? "—"}，change=status，limit=100
- HTTP：${changes.http_status ?? "—"}
- 返回条数：${changes.count ?? "—"}，是否截断：${changes.truncated ?? "—"}
- 是否命中该场：${changes.found ? "是" : "否"}
${changes.row ? `- 命中行：\`${escapeMarkdown(JSON.stringify(changes.row))}\`` : ""}
${!changes.found ? `- **说明**：changes feed 未返回该场。精确上游时间回退为后端首次 \`provider_last_observed\` 时间：${escapeMarkdown(state.firstProviderPostponedObservedValue?.observed_at ?? "—")}，该回退时间不是上游真实 changed_at。` : ""}
${changes.error ? `- 查询错误：${escapeMarkdown(changes.error)}` : ""}

## 3. 关键时间线

| 时间 | 事件 |
|---|---|
${recentTimeline.length === 0 ? "| — | 暂无 |" : recentTimeline.map((entry) => `| ${escapeMarkdown(entry.at)} | ${escapeMarkdown(entry.event)}${entry.detail ? `：${escapeMarkdown(entry.detail)}` : ""} |`).join("\n")}

## 4. 手动改延期

- 决策时间：${state.decisionAt ?? "—"}
- 决策依据：${escapeMarkdown(state.decision ? JSON.stringify(state.decision) : "—")}
- 尝试次数：${manual.attempts ?? 0}
- 成功时间：${manual.applied_at ?? "—"}
- 最后一次响应：${escapeMarkdown(manual.last_result ?? "—")}
- manual_control：${escapeMarkdown(JSON.stringify(latest.manual_control ?? null))}

## 5. 服务、健康与 PG

| 服务 | Active | Sub | PID | RSS |
|---|---|---|---|---|
${serviceRows.length === 0 ? "| — | — | — | — | — |" : serviceRows.map((row) => `| ${row.join(" | ")} |`).join("\n")}

- /health：${health ? `${health.status} ${escapeMarkdown(JSON.stringify(health.body ?? null))}` : "未采集"}
- PG：${pgStats ? `${pgStats.used}/${pgStats.max_connections}（${pgStats.ratio == null ? "—" : `${(pgStats.ratio * 100).toFixed(1)}%`}）` : "未采集"}
- PG 按应用：${pgStats ? pgStats.by_app.map((row) => `${row.app}=${row.n}`).join("，") : "—"}
- 服务采样次数：${samples.length}

## 6. 日志

| 错误事件 | 次数 |
|---|---:|
${topLogErrors.length === 0 ? "| — | 0 |" : topLogErrors.map(([event, count]) => `| \`${escapeMarkdown(event)}\` | ${count} |`).join("\n")}

- 本场相关日志行：${matchLogCount}
- 最近错误样本：
${logErrorsSample.length === 0 ? "- 无" : logErrorsSample.slice(-5).map((entry) => `  - ${entry.at} \`${escapeMarkdown(entry.event)}\` ${escapeMarkdown(entry.file)}`).join("\n")}

## 7. 日志增长

| 文件 | 起始 | 当前 | 增量 |
|---|---:|---:|---:|
${Object.entries(logGrowth ?? {}).map(([file, row]) => `| \`${escapeMarkdown(file)}\` | ${row.start} | ${row.current} | ${row.current - row.start} |`).join("\n")}

## 8. 说明与不确定项

- 被动模式：循环内只读数据库、自家 /health、systemd、PG 和日志；不轮询 BSD，不轮询公开比赛 API。
- BSD changes 与公开比赛 API 都只在结束时各查询一次。
- auto 模式下 \`provider_last_observed\` 可能长期为空；此时只能依据内部 \`match_status\` 和日志推断后端识别情况。
- 若 changes feed 没有该场，报告中的“上游 changed_at”是回退值，已明确标注，不能当作精确上游时间。
`;
}

async function resolveAdminOpenid({ merged, pool, schema, namespace }) {
  const configured = merged.FOOTBALL_ADMIN_OPENID;
  if (typeof configured === "string" && configured.trim().length > 0) return configured.trim();
  const result = await pool.query(
    `SELECT document->>'openid' AS openid FROM "${schema}"."${namespace}_admins"
     WHERE document->>'status' = 'active' AND document->>'role' = 'admin'
     ORDER BY document->>'updated_at' DESC NULLS LAST LIMIT 1`,
  );
  const openid = result.rows[0]?.openid;
  if (typeof openid !== "string" || openid.length === 0) throw new Error("找不到可用的管理员 openid");
  return openid;
}

async function runPassiveMonitor(input) {
  const {
    options, merged, schema, namespace, publicBase, bsdBase, bsdKey, pool, start, outDir,
  } = input;
  const monitorLogPath = join(outDir, "monitor.log");
  const log = (entry) => {
    const line = { ts: new Date().toISOString(), ...entry };
    appendFileSync(monitorLogPath, `${JSON.stringify(line)}\n`);
    console.log(JSON.stringify(line));
  };
  const alerts = [];
  const alertSeen = new Map();
  const pushAlert = (rule, severity, message, evidence = {}) => {
    const key = `${rule}:${JSON.stringify(evidence)}`;
    const last = alertSeen.get(key) ?? 0;
    if (Date.now() - last < 5 * MINUTE_MS) return;
    alertSeen.set(key, Date.now());
    const alert = { at: new Date().toISOString(), rule, severity, message, evidence };
    alerts.push(alert);
    appendJsonl(join(outDir, "alerts.jsonl"), alert);
    log({ event: "passive_alert", ...alert });
  };

  const state = {
    matchId: options.matchId,
    bsdEventId: options.bsdEventId ? String(options.bsdEventId) : null,
    maxUntil: options.maxUntil.toISOString(),
    startedAt: start.toISOString(),
    decisionDone: false,
    decisionAt: null,
    decision: null,
    manualNeeded: false,
    manualAttempts: 0,
    lastManualAttempt: 0,
    manual: { attempts: 0, applied_at: null, last_result: null },
    preManualInternalPostponedAt: null,
    preManualInternalPostponedUpdatedAt: null,
    firstProviderPostponedObservedAt: null,
    firstProviderPostponedObservedValue: null,
    upstreamSeenPostponed: false,
    stabilityStartedAt: null,
    stabilityEligibleFrom: null,
    lastFingerprint: null,
    lastSummary: null,
    lastSnaps: [],
    lastInternalUpdatedAt: null,
    changes: null,
    publicFinal: null,
    autoSwitch: null,
    endReason: null,
    finalized: false,
  };
  const timeline = [];
  const addTimeline = (event, detail = "") => {
    const entry = { at: new Date().toISOString(), event, detail: typeof detail === "string" ? detail : JSON.stringify(detail) };
    timeline.push(entry);
    appendJsonl(join(outDir, "timeline.jsonl"), entry);
  };

  const matchTable = `"${schema}"."${namespace}_matches"`;
  const snapTable = `"${schema}"."${namespace}_provider_snaps"`;
  const mapTable = `"${schema}"."${namespace}_match_src_map"`;

  if (state.bsdEventId === null) {
    const mapping = await pool.query(
      `SELECT document->>'provider_match_id' AS provider_match_id FROM ${mapTable}
       WHERE document->>'match_id' = $1 AND document->>'provider' = 'bsd' LIMIT 1`,
      [options.matchId],
    );
    state.bsdEventId = mapping.rows[0]?.provider_match_id ?? null;
  }

  const logStates = Object.fromEntries(LOG_FILES.map((file) => [file, {
    offset: existsSync(file) ? statSync(file).size : 0,
  }]));
  const logGrowth = Object.fromEntries(LOG_FILES.map((file) => {
    const size = existsSync(file) ? statSync(file).size : 0;
    return [file, { start: size, current: size }];
  }));
  const logErrorCounts = {};
  const logErrorsSample = [];
  let matchLogCount = 0;
  const services = {};
  const samples = [];
  let pgStats = null;
  let health = null;

  const sampleLogs = () => {
    for (const file of LOG_FILES) {
      const logState = logStates[file];
      const lines = readNewLines(file, logState);
      const seen = new Set();
      for (const line of lines) {
        const classified = classifyLogLine(line);
        if (!classified) continue;
        const matchRelated = line.includes(options.matchId) || (state.bsdEventId !== null && line.includes(String(state.bsdEventId)));
        if (matchRelated) {
          matchLogCount += 1;
          appendJsonl(join(outDir, "match-logs.jsonl"), {
            ts: new Date().toISOString(),
            file,
            event: classified.event,
            level: classified.level,
            errorish: classified.errorish,
            doc: classified.doc,
          });
        }
        if (classified.errorish) {
          logErrorCounts[classified.event] = (logErrorCounts[classified.event] ?? 0) + 1;
          const unique = `${classified.event}:${JSON.stringify(classified.doc).slice(0, 300)}`;
          if (!seen.has(unique)) {
            seen.add(unique);
            const entry = {
              at: new Date().toISOString(),
              file,
              event: classified.event,
              level: classified.level,
              doc: classified.doc,
            };
            logErrorsSample.push(entry);
            if (logErrorsSample.length > 200) logErrorsSample.shift();
            appendJsonl(join(outDir, "log-errors.jsonl"), entry);
          }
          if (/tick_timeout|unhandled|fatal|panic|stack_trace/i.test(classified.event)) {
            pushAlert("log_error_critical", "critical", `${classified.event}`, { file, event: classified.event });
          }
        }
      }
    }
  };

  const serviceTracker = createServiceTracker();

  const sampleServices = async () => {
    const previous = samples.at(-1);
    for (const unit of Object.keys(SERVICES)) {
      const current = readService(unit);
      current.cpu_percent = computeCpuPercent(previous?.services?.[unit], current, previous ? Date.now() - previous.at : 0);
      services[unit] = current;
      evaluateServiceSample(serviceTracker, unit, current, { log, pushAlert });
    }
    try {
      health = await fetchJson(`${publicBase}/health`, { timeoutMs: 5_000 });
    } catch (error) {
      health = { status: 0, body: null, error: error instanceof Error ? error.message : String(error) };
    }
    if (health.status !== 200) {
      pushAlert("health_not_200", "critical", `gateway /health 返回 ${health.status}`, { status: health.status, error: health.error ?? null });
    }
    try {
      pgStats = await readPgStats(pool);
      if (pgStats.ratio != null && pgStats.ratio >= 0.7) {
        pushAlert("pg_connections_high", "warning", `PG 连接 ${pgStats.used}/${pgStats.max_connections}`, { used: pgStats.used, max: pgStats.max_connections });
      }
    } catch (error) {
      pushAlert("pg_stats_failed", "warning", `读取 PG 统计失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const file of LOG_FILES) {
      logGrowth[file].current = existsSync(file) ? statSync(file).size : 0;
    }
    samples.push({
      at: Date.now(),
      services: Object.fromEntries(Object.entries(services).map(([unit, value]) => [unit, { ...value }])),
      health,
      pg: pgStats,
    });
    appendJsonl(join(outDir, "samples.jsonl"), samples.at(-1));
  };

  const readDb = async () => {
    const matchResult = await pool.query(`SELECT document FROM ${matchTable} WHERE document->>'match_id' = $1 LIMIT 1`, [options.matchId]);
    const doc = matchResult.rows[0]?.document;
    if (!doc) throw new Error(`内部库找不到 match_id=${options.matchId}`);
    const snapResult = await pool.query(
      `SELECT document FROM ${snapTable} WHERE document->>'entity_id' = $1 ORDER BY document->>'created_at' DESC NULLS LAST LIMIT 5`,
      [options.matchId],
    );
    return {
      doc,
      summary: extractPassiveSummary(doc),
      snaps: snapResult.rows.map((row) => row.document),
    };
  };

  let adminOpenid = null;
  let adminToken = null;
  let adminTokenExpiresAt = 0;
  const getAdminToken = async () => {
    if (adminToken && Date.now() < adminTokenExpiresAt - 60_000) return adminToken;
    if (adminOpenid === null) {
      adminOpenid = await resolveAdminOpenid({ merged, pool, schema, namespace });
    }
    const passcode = merged.FOOTBALL_ADMIN_WEB_PASSCODE;
    if (typeof passcode !== "string" || passcode.length === 0) throw new Error("FOOTBALL_ADMIN_WEB_PASSCODE 未配置");
    const result = await fetchJson(`${publicBase}/v1/admin/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ openid: adminOpenid, passcode }),
      timeoutMs: 10_000,
    });
    const data = publicData(result.body);
    if (result.status !== 200 || typeof data?.access_token !== "string") {
      throw new Error(`管理员登录返回 HTTP ${result.status}`);
    }
    adminToken = data.access_token;
    const expires = Date.parse(data.expires_at ?? "");
    adminTokenExpiresAt = Number.isFinite(expires) ? expires : Date.now() + 5 * MINUTE_MS;
    log({ event: "passive_admin_login_ok", expires_at: data.expires_at ?? null });
    return adminToken;
  };

  const attemptManualPostpone = async () => {
    state.lastManualAttempt = Date.now();
    state.manualAttempts += 1;
    state.manual.attempts = state.manualAttempts;
    const reason = "官方公告比赛延期，API 尚未同步（自动监控）";
    try {
      const token = await getAdminToken();
      const result = await fetchJson(`${publicBase}/v1/admin/matches/${encodeURIComponent(options.matchId)}/manual-control`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ match_status: "postponed", reason }),
        timeoutMs: 15_000,
      });
      const data = publicData(result.body);
      const summary = {
        http_status: result.status,
        match_id: data?.match_id ?? null,
        control_mode: data?.control_mode ?? null,
        match_status: data?.match_status ?? null,
        manual_updated_at: data?.manual_control?.updated_at ?? null,
        audit_id: data?.audit_id ?? null,
      };
      state.manual.last_result = JSON.stringify(summary);
      appendJsonl(join(outDir, "passive-manual.jsonl"), {
        at: new Date().toISOString(),
        attempt: state.manualAttempts,
        request: { method: "PATCH", match_status: "postponed", reason },
        response: summary,
      });
      if (result.status === 200) {
        state.manual.applied_at = new Date().toISOString();
        addTimeline("manual_postpone_success", summary);
        log({ event: "passive_manual_postpone_success", ...summary });
      } else {
        if (result.status === 401) adminToken = null;
        addTimeline("manual_postpone_failed", summary);
        log({ event: "passive_manual_postpone_failed", ...summary });
        pushAlert("manual_postpone_failed", "critical", `手动改延期失败 HTTP ${result.status}`, { status: result.status });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.manual.last_result = `error: ${message}`;
      appendJsonl(join(outDir, "passive-manual.jsonl"), {
        at: new Date().toISOString(),
        attempt: state.manualAttempts,
        request: { method: "PATCH", match_status: "postponed", reason },
        error: message,
      });
      addTimeline("manual_postpone_error", message);
      log({ event: "passive_manual_postpone_error", message });
      pushAlert("manual_postpone_error", "critical", `手动改延期异常: ${message}`);
    }
  };

  const switchAuto = async () => {
    if (!state.manual.applied_at) {
      state.autoSwitch = { result: "跳过（未进入 manual）", at: new Date().toISOString() };
      return;
    }
    if (options.keepManual) {
      state.autoSwitch = { result: "跳过（--keep-manual）", at: new Date().toISOString() };
      return;
    }
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const token = await getAdminToken();
        const result = await fetchJson(`${publicBase}/v1/admin/matches/${encodeURIComponent(options.matchId)}/auto-mode`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "延期监控结束，记录完成后切回自动模式" }),
          timeoutMs: 15_000,
        });
        const data = publicData(result.body);
        const summary = {
          at: new Date().toISOString(),
          attempt,
          http_status: result.status,
          control_mode: data?.control_mode ?? null,
          match_status: data?.match_status ?? null,
          next_poll_at: data?.next_poll_at ?? null,
          immediate_sync: data?.immediate_sync ?? null,
        };
        if (result.status === 200) {
          state.autoSwitch = { ...summary, result: "已切回 auto" };
          appendJsonl(join(outDir, "passive-auto.jsonl"), summary);
          addTimeline("switch_auto", state.autoSwitch.result);
          log({ event: "passive_auto_switch", ...summary });
          return;
        }
        lastError = `HTTP ${result.status}`;
        if (result.status === 401) adminToken = null;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (attempt < 3) await sleep(2_000);
    }
    const message = lastError ?? "未知错误";
    state.autoSwitch = { result: `失败: ${message}`, at: new Date().toISOString() };
    addTimeline("switch_auto_failed", message);
    log({ event: "passive_auto_switch_failed", message });
    pushAlert("auto_switch_failed", "warning", `切回 auto 失败: ${message}`);
  };

  const writeReport = (final = false) => {
    const report = {
      generated_at: new Date().toISOString(),
      passive: true,
      start: start.toISOString(),
      max_until: state.maxUntil,
      end_reason: state.endReason,
      match_id: state.matchId,
      bsd_event_id: state.bsdEventId,
      decision_at: state.decisionAt,
      decision: state.decision,
      manual: state.manual,
      pre_manual_internal_postponed_at: state.preManualInternalPostponedAt,
      pre_manual_internal_postponed_updated_at: state.preManualInternalPostponedUpdatedAt,
      first_provider_postponed_observed_at: state.firstProviderPostponedObservedAt,
      first_provider_postponed_observed_value: state.firstProviderPostponedObservedValue,
      upstream_seen_postponed: state.upstreamSeenPostponed,
      stability_started_at: state.stabilityStartedAt,
      changes: state.changes,
      public_final: state.publicFinal,
      auto_switch: state.autoSwitch,
      latest_internal: state.lastSummary,
      latest_provider_snaps: state.lastSnaps,
      alerts,
      log_error_counts: logErrorCounts,
      log_growth: logGrowth,
      match_log_count: matchLogCount,
      services,
      health,
      pg: pgStats,
      samples: samples.slice(-200),
      timeline,
    };
    writeAtomic(join(outDir, "report.json"), JSON.stringify(report, null, 2));
    writeAtomic(join(outDir, "report.md"), renderPassiveReport({
      state, services, health, pgStats, logErrorCounts, logGrowth, samples, timeline,
      matchLogCount, logErrorsSample, start, outDir,
    }));
    log({
      event: final ? "passive_report_final" : "passive_report_updated",
      matches: 1,
      alerts: alerts.length,
      manual_applied: state.manual.applied_at,
    });
    lastReportAt = Date.now();
  };

  const recordObservation = (summary) => {
    const now = new Date();
    const observedStatus = summary.provider_last_observed?.match_status ?? null;
    state.lastInternalUpdatedAt = summary.updated_at ?? state.lastInternalUpdatedAt;

    if (summary.match_status === "postponed" && state.preManualInternalPostponedAt === null && state.manual.applied_at === null) {
      state.preManualInternalPostponedAt = now.toISOString();
      state.preManualInternalPostponedUpdatedAt = summary.updated_at ?? null;
      addTimeline("internal_postponed_before_manual", summary.updated_at ?? "");
    }

    if (observedStatus === "postponed") {
      state.upstreamSeenPostponed = true;
      if (state.firstProviderPostponedObservedAt === null) {
        state.firstProviderPostponedObservedAt = now.toISOString();
        state.firstProviderPostponedObservedValue = summary.provider_last_observed ?? null;
        addTimeline("provider_last_observed_postponed", summary.provider_last_observed?.observed_at ?? "");
      }
      if (state.lastSummary?.provider_last_observed?.match_status !== "postponed") {
        addTimeline("upstream_postponed_observed", `observed_at=${summary.provider_last_observed?.observed_at ?? "—"}`);
      }
    } else if (observedStatus !== null && state.stabilityStartedAt !== null) {
      // 只在“稳定性起点之后的新观测”明确不是 postponed 时重置；旧快照不能推翻当前稳定判断。
      const observedAtMs = Date.parse(summary.provider_last_observed?.observed_at ?? "");
      const stabilityMs = Date.parse(state.stabilityStartedAt);
      if (Number.isFinite(observedAtMs) && Number.isFinite(stabilityMs) && observedAtMs > stabilityMs) {
        addTimeline("stability_reset", `provider_last_observed=${observedStatus}, observed_at=${summary.provider_last_observed?.observed_at ?? "—"}`);
        state.stabilityStartedAt = null;
        state.stabilityEligibleFrom = null;
      }
    }

    if (summary.match_status === "postponed" && observedStatus === "postponed" && state.stabilityStartedAt === null) {
      state.stabilityStartedAt = state.stabilityEligibleFrom ?? now.toISOString();
      addTimeline("stability_started", `from=${state.stabilityStartedAt}`);
    }
  };

  const finalize = async (reason) => {
    if (state.finalized) return;
    state.finalized = true;
    state.endReason = reason;
    log({ event: "passive_finalizing", reason });

    try {
      const latest = await readDb();
      state.lastSummary = latest.summary;
      state.lastSnaps = latest.snaps;
      state.lastInternalUpdatedAt = latest.summary.updated_at ?? state.lastInternalUpdatedAt;
    } catch (error) {
      log({ event: "passive_final_db_read_failed", message: error instanceof Error ? error.message : String(error) });
    }

    const since = (options.changesSince ?? new Date(start.getTime() - 60 * MINUTE_MS)).toISOString();
    state.changes = {
      requested_at: new Date().toISOString(),
      since,
      found: false,
      http_status: null,
      count: null,
      truncated: null,
      row: null,
      changed_at: null,
      changed_at_source: "unavailable",
      error: null,
    };
    try {
      const result = await fetchJson(
        `${bsdBase}/fixtures/changes/?since=${encodeURIComponent(since)}&change=status&limit=100`,
        { headers: { Authorization: `Token ${bsdKey}` }, timeoutMs: 20_000 },
      );
      const body = result.body;
      const rows = body && Array.isArray(body.changes) ? body.changes : [];
      const row = pickChangeRow(body, state.bsdEventId);
      state.changes.http_status = result.status;
      state.changes.count = typeof body?.count === "number" ? body.count : rows.length;
      state.changes.truncated = body?.truncated === true;
      state.changes.row = row;
      state.changes.found = row !== null;
      if (row) {
        const changedAt = changeTimestamp(row);
        if (changedAt) {
          state.changes.changed_at = changedAt;
          state.changes.changed_at_source = "changes_feed";
        } else {
          const fallback = state.firstProviderPostponedObservedValue?.observed_at ?? null;
          state.changes.changed_at = fallback;
          state.changes.changed_at_source = fallback ? "fallback_provider_last_observed" : "changes_feed_row_without_timestamp";
        }
        if (changeStatus(row) === "postponed") state.upstreamSeenPostponed = true;
      }
      if (!row) {
        const fallback = state.firstProviderPostponedObservedValue?.observed_at ?? null;
        state.changes.changed_at = fallback;
        state.changes.changed_at_source = fallback ? "fallback_provider_last_observed" : "unavailable";
      }
      addTimeline("bsd_changes_final", `http=${result.status}, found=${row !== null}, changed_at=${state.changes.changed_at ?? "—"}`);
    } catch (error) {
      state.changes.error = error instanceof Error ? error.message : String(error);
      addTimeline("bsd_changes_final_error", state.changes.error);
    }

    try {
      const result = await fetchJson(`${publicBase}/v1/matches/${encodeURIComponent(options.matchId)}`, { timeoutMs: 10_000 });
      state.publicFinal = {
        checked_at: new Date().toISOString(),
        http_status: result.status,
        data: publicData(result.body),
        error: result.error ?? null,
      };
      addTimeline("public_api_final", `http=${result.status}, status=${state.publicFinal.data?.match_status ?? "—"}`);
    } catch (error) {
      state.publicFinal = {
        checked_at: new Date().toISOString(),
        http_status: 0,
        data: null,
        error: error instanceof Error ? error.message : String(error),
      };
      addTimeline("public_api_final_error", state.publicFinal.error);
    }

    await switchAuto();
    sampleLogs();
    writeReport(true);
    log({ event: "passive_monitor_stopped", reason, manual_applied: state.manual.applied_at });
  };

  let stopping = false;
  const onSignal = () => { stopping = true; };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  log({
    event: "passive_monitor_started",
    out: outDir,
    match_id: options.matchId,
    bsd_event_id: state.bsdEventId,
    manual_postpone_at: options.manualPostponeAt.toISOString(),
    max_until: options.maxUntil.toISOString(),
    changes_since: options.changesSince?.toISOString() ?? null,
  });
  addTimeline("monitor_started", `manual=${options.manualPostponeAt.toISOString()}, max=${options.maxUntil.toISOString()}`);

  let lastDbAt = 0;
  let lastSampleAt = 0;
  let lastReportAt = 0;

  await sampleServices();
  lastSampleAt = Date.now();
  sampleLogs();
  writeReport();

  while (!stopping) {
    const now = Date.now();
    if (now - lastDbAt >= PASSIVE_DB_INTERVAL_MS) {
      lastDbAt = now;
      try {
        const latest = await readDb();
        const fingerprint = JSON.stringify(latest.summary);
        const changes = diffPassiveSummary(state.lastSummary, latest.summary);
        appendJsonl(join(outDir, "passive-db.jsonl"), {
          observed_at: new Date().toISOString(),
          summary: latest.summary,
          provider_snaps: latest.snaps.map((snap) => ({
            created_at: snap.created_at ?? null,
            event_type: snap.event_type ?? null,
            payload: snap.payload ?? null,
          })),
        });
        if (state.lastFingerprint !== null && fingerprint !== state.lastFingerprint && changes.length > 0) {
          addTimeline("db_state_changed", changes);
          log({ event: "passive_db_state_changed", changes });
        }
        state.lastFingerprint = fingerprint;
        state.lastSummary = latest.summary;
        state.lastSnaps = latest.snaps;
        recordObservation(latest.summary);

        if (!state.decisionDone && now >= options.manualPostponeAt.getTime()) {
          state.decisionDone = true;
          state.decisionAt = new Date().toISOString();
          const decision = decidePostponeAction(latest.summary);
          state.decision = decision;
          if (decision.kind === "already_recognized") {
            state.manualNeeded = false;
            state.stabilityEligibleFrom = state.decisionAt;
            state.stabilityStartedAt = state.stabilityStartedAt ?? state.decisionAt;
            addTimeline("decision_skip_manual", decision);
            addTimeline("stability_started", `from=${state.stabilityStartedAt}, reason=backend_already_postponed`);
            log({ event: "passive_decision", action: "skip_manual", ...decision });
          } else {
            state.manualNeeded = true;
            state.stabilityEligibleFrom = decision.upstream_postponed ? state.decisionAt : null;
            addTimeline("decision_manual_required", decision);
            log({ event: "passive_decision", action: "manual", ...decision });
            if (decision.kind === "recognition_failed") {
              pushAlert(
                "backend_recognition_failed",
                "critical",
                "上游已延期但后端内部状态未变为 postponed，按计划手动改延期",
                { internal_status: decision.internal_status, observed_status: decision.observed_status },
              );
            }
          }
        }

        if (state.manualNeeded && state.manual.applied_at === null && now - state.lastManualAttempt >= PASSIVE_MANUAL_RETRY_MS) {
          await attemptManualPostpone();
          try {
            const refreshed = await readDb();
            state.lastSummary = refreshed.summary;
            state.lastSnaps = refreshed.snaps;
            state.lastInternalUpdatedAt = refreshed.summary.updated_at ?? state.lastInternalUpdatedAt;
            recordObservation(refreshed.summary);
          } catch { /* 下一轮再读 */ }
        }
      } catch (error) {
        pushAlert("passive_db_read_failed", "critical", `读取内部库失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (now - lastSampleAt >= PASSIVE_SAMPLE_INTERVAL_MS) {
      lastSampleAt = now;
      await sampleServices();
    }
    sampleLogs();
    if (now - lastReportAt >= PASSIVE_REPORT_INTERVAL_MS) {
      lastReportAt = now;
      writeReport();
    }

    const stabilityMs = state.stabilityStartedAt ? now - Date.parse(state.stabilityStartedAt) : null;
    const stableDone = stabilityMs !== null && stabilityMs >= PASSIVE_STABLE_MS;
    const capDone = now >= options.maxUntil.getTime() && state.stabilityStartedAt === null;
    const hardDone = now >= options.maxUntil.getTime() + PASSIVE_STABLE_MS;
    if (stableDone || capDone || hardDone) {
      await finalize(stableDone ? "upstream_postponed_stable_30m" : (capDone ? "max_until_reached" : "hard_cap_reached"));
      break;
    }

    await sleep(PASSIVE_DB_INTERVAL_MS);
  }

  if (!state.finalized) await finalize(stopping ? "signal" : "loop_exit");
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  if (options.selfTest) {
    const summary = extractEventSummary({ status: "1st_half", home_score: 1, away_score: 0 });
    if (!summary || statusKey(summary) === "unknown") throw new Error("self-test failed");
    console.log(JSON.stringify({ event: "self_test_ok", summary }));
    return;
  }

  const merged = { ...parseEnvFile(options.envFile), ...env };
  if (merged.FOOTBALL_COLLECTOR_MODE === "remote") {
    throw new Error("football-live-monitor 禁止在国内 remote 模式直连 BSD；请在海外节点运行");
  }
  const bsdKey = merged.FOOTBALL_PROVIDER_KEY_BSD;
  const databaseUrl = merged.FOOTBALL_DATABASE_URL;
  if (!bsdKey) throw new Error("FOOTBALL_PROVIDER_KEY_BSD 未配置");
  if (!databaseUrl) throw new Error("FOOTBALL_DATABASE_URL 未配置");
  const schema = validateIdentifier(merged.FOOTBALL_DATABASE_SCHEMA ?? "football_prod", "FOOTBALL_DATABASE_SCHEMA");
  const namespace = validateIdentifier(merged.FOOTBALL_RESOURCE_NAMESPACE ?? "football_prod", "FOOTBALL_RESOURCE_NAMESPACE");
  const bsdBase = (merged.FOOTBALL_PROVIDER_URL_BSD ?? "https://sports.bzzoiro.com/api/v2").replace(/\/+$/, "");
  const publicBase = (merged.FOOTBALL_MONITOR_PUBLIC_BASE ?? `http://${merged.FOOTBALL_GATEWAY_HOST ?? "172.18.0.1"}:8787`).replace(/\/+$/, "");

  const start = new Date();
  const stamp = start.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const defaultOutBase = existsSync("/home/neilxu") ? "/home/neilxu" : (merged.HOME ?? ROOT);
  const outDir = resolve(options.out ?? join(defaultOutBase, `football-monitor-${stamp}`));
  mkdirSync(outDir, { recursive: true });

  if (options.passive) {
    const pool = await createPool(databaseUrl);
    try {
      await runPassiveMonitor({
        options,
        merged,
        schema,
        namespace,
        publicBase,
        bsdBase,
        bsdKey,
        pool,
        start,
        outDir,
      });
    } finally {
      await pool.end();
    }
    return;
  }

  const deadline = new Date(start.getTime() + options.hours * 3600_000 + options.postMinutes * MINUTE_MS + 10 * MINUTE_MS);

  const monitorLogPath = join(outDir, "monitor.log");
  const log = (entry) => {
    const line = { ts: new Date().toISOString(), ...entry };
    appendFileSync(monitorLogPath, `${JSON.stringify(line)}\n`);
    console.log(JSON.stringify(line));
  };
  log({ event: "monitor_started", out: outDir, hours: options.hours, deadline: deadline.toISOString(), public_base: publicBase });

  const pool = await createPool(databaseUrl);
  const states = new Map();
  const alerts = [];
  const alertSeen = new Map();
  const transitions = [];
  const logStates = Object.fromEntries(LOG_FILES.map((file) => [file, {
    offset: existsSync(file) ? statSync(file).size : 0,
  }]));
  const logGrowth = Object.fromEntries(LOG_FILES.map((file) => {
    const size = existsSync(file) ? statSync(file).size : 0;
    return [file, { start: size, current: size }];
  }));
  const logErrorCounts = {};
  const services = {};
  const samples = [];
  let pgStats = null;
  let lastRefreshAt = 0;
  let lastSampleAt = 0;
  let lastReportAt = 0;
  let pollCount = 0;

  const pushAlert = (rule, severity, message, evidence = {}) => {
    const key = `${rule}:${JSON.stringify(evidence)}`;
    const last = alertSeen.get(key) ?? 0;
    if (Date.now() - last < 5 * MINUTE_MS) return;
    alertSeen.set(key, Date.now());
    const alert = { at: new Date().toISOString(), rule, severity, message, evidence };
    alerts.push(alert);
    appendJsonl(join(outDir, "alerts.jsonl"), alert);
  };

  const refreshMatches = async () => {
    const known = new Set(states.keys());
    const rows = await discoverMatches(pool, {
      schema, namespace, now: new Date(), hours: options.hours, limit: options.limitMatches,
    });
    let added = 0;
    for (const row of rows) {
      if (!states.has(row.match_id)) {
        states.set(row.match_id, createMatchState(row, new Date()));
        added += 1;
      }
    }
    lastRefreshAt = Date.now();
    writeAtomic(join(outDir, "matches.json"), JSON.stringify(buildCsvRows(states), null, 2));
    log({ event: "matches_discovered", total: states.size, new: added, known: known.size });
  };

  const serviceTracker = createServiceTracker();

  const sampleServices = async () => {
    const previous = samples.at(-1);
    for (const unit of Object.keys(SERVICES)) {
      const current = readService(unit);
      const cpuPercent = computeCpuPercent(previous?.services?.[unit], current, previous ? Date.now() - previous.at : 0);
      current.cpu_percent = cpuPercent;
      services[unit] = current;
      evaluateServiceSample(serviceTracker, unit, current, { log, pushAlert });
    }
    let health = null;
    try {
      health = await fetchJson(`${publicBase}/health`, { timeoutMs: 5_000 });
    } catch (error) {
      health = { status: 0, body: null, error: error instanceof Error ? error.message : String(error) };
    }
    if (health.status !== 200) {
      pushAlert("health_not_200", "critical", `gateway /health 返回 ${health.status}`, { status: health.status, error: health.error ?? null });
    }
    try {
      pgStats = await readPgStats(pool);
      if (pgStats.ratio != null && pgStats.ratio >= 0.7) {
        pushAlert("pg_connections_high", "warning", `PG 连接 ${pgStats.used}/${pgStats.max_connections}`, { used: pgStats.used, max: pgStats.max_connections });
      }
    } catch (error) {
      pushAlert("pg_stats_failed", "warning", `读取 PG 统计失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const file of LOG_FILES) {
      logGrowth[file].current = existsSync(file) ? statSync(file).size : 0;
    }
    samples.push({
      at: Date.now(),
      services: Object.fromEntries(Object.entries(services).map(([unit, value]) => [unit, { ...value }])),
      health,
      pg: pgStats,
      log_growth: Object.fromEntries(Object.entries(logGrowth).map(([file, row]) => [file, { ...row }])),
    });
    appendJsonl(join(outDir, "samples.jsonl"), samples.at(-1));
    lastSampleAt = Date.now();
  };

  const sampleLogs = () => {
    for (const file of LOG_FILES) {
      const state = logStates[file];
      const lines = readNewLines(file, state);
      const seen = new Set();
      for (const line of lines) {
        const classified = classifyLogLine(line);
        if (!classified) continue;
        if (classified.errorish) {
          logErrorCounts[classified.event] = (logErrorCounts[classified.event] ?? 0) + 1;
          const unique = `${classified.event}:${JSON.stringify(classified.doc).slice(0, 300)}`;
          if (!seen.has(unique)) {
            seen.add(unique);
            appendJsonl(join(outDir, "log-errors.jsonl"), {
              ts: new Date().toISOString(),
              file,
              event: classified.event,
              level: classified.level,
              kind: classified.kind,
              doc: classified.doc,
            });
          }
          if (/tick_timeout|unhandled|fatal|panic|stack_trace/i.test(classified.event)) {
            pushAlert("log_error_critical", "critical", `${classified.event}`, { file, event: classified.event });
          }
        }
      }
    }
  };

  const processDueMatches = async () => {
    const now = new Date();
    const due = [...states.values()].filter((state) => state.active && state.nextAt <= now);
    if (due.length === 0) return;

    for (const state of due) {
      state.polls += 1;
      pollCount += 1;
      state.lastObservedAt = now;
      if (state.bsdEventId) {
        let result;
        try {
          result = await fetchJson(`${bsdBase}/events/${encodeURIComponent(state.bsdEventId)}/`, {
            headers: { Authorization: `Token ${bsdKey}` },
            timeoutMs: 20_000,
          });
        } catch (error) {
          result = { status: 0, body: null, error: error instanceof Error ? error.message : String(error) };
        }
        const summary = extractEventSummary(result.body);
        appendJsonl(join(outDir, `bsd-event-${state.bsdEventId}.jsonl`), {
          observed_at: now.toISOString(),
          poll: pollCount,
          match_id: state.matchId,
          event_id: state.bsdEventId,
          http_status: result.status,
          error: result.error ?? null,
          summary,
          raw: result.body,
        });
        if (result.status !== 200) {
          state.lastError = `bsd http ${result.status}: ${result.error ?? ""}`;
          pushAlert("bsd_http_error", "warning", `BSD event ${state.bsdEventId} 返回 ${result.status}`, { event_id: state.bsdEventId, status: result.status });
        }
        if (summary) {
          const key = statusKey(summary);
          if (state.bsdStatusKey !== null && state.bsdStatusKey !== key) {
            const changes = diffSummary(state.bsdSummary, summary);
            if (changes.length > 0) {
              state.transitions += 1;
              const entry = { observed_at: now.toISOString(), match_id: state.matchId, event_id: state.bsdEventId, changes, summary };
              transitions.push(entry);
              appendJsonl(join(outDir, "transitions.jsonl"), entry);
              writeAtomic(join(outDir, "timeline.md"), renderTimeline(transitions));
            }
          }
          state.bsdStatusKey = key;
          state.bsdSummary = summary;
          if (summary.status && FINAL_STATUSES.has(summary.status) && state.finishedAt === null) {
            state.finishedAt = now;
          }
        }
      }

      let internal = null;
      try {
        internal = await loadInternalDocument(pool, { schema, namespace, matchId: state.matchId });
      } catch (error) {
        pushAlert("internal_query_failed", "critical", `读取内部比赛失败: ${error instanceof Error ? error.message : String(error)}`, { match_id: state.matchId });
      }
      state.lastInternal = internal;
      if (internal) {
        appendJsonl(join(outDir, "internal-matches.jsonl"), { observed_at: now.toISOString(), match_id: state.matchId, document: internal });
      }

      let publicResult;
      try {
        publicResult = await fetchJson(`${publicBase}/v1/matches/${encodeURIComponent(state.matchId)}`, { timeoutMs: 10_000 });
      } catch (error) {
        publicResult = { status: 0, body: null, error: error instanceof Error ? error.message : String(error) };
      }
      const data = publicData(publicResult.body);
      appendJsonl(join(outDir, "public-api.jsonl"), {
        observed_at: now.toISOString(),
        match_id: state.matchId,
        http_status: publicResult.status,
        error: publicResult.error ?? null,
        body: publicResult.body,
      });
      state.apiStatuses.push(publicResult.status);
      if (state.apiStatuses.length > 20) state.apiStatuses.shift();
      if (publicResult.status !== 200) {
        state.lastError = `public http ${publicResult.status}: ${publicResult.error ?? ""}`;
        pushAlert("public_api_error", "critical", `公开 API ${state.matchId} 返回 ${publicResult.status}`, { match_id: state.matchId, status: publicResult.status });
      } else if (data) {
        state.lastPublic = data;
        const missing = REQUIRED_PUBLIC_FIELDS.filter((field) => !Object.prototype.hasOwnProperty.call(data, field));
        if (missing.length > 0) {
          state.fieldWarnings.add(missing.join(","));
          pushAlert("api_contract_missing_field", "warning", `公开 API 缺少字段: ${missing.join(", ")}`, { match_id: state.matchId, fields: missing });
        }
        if (internal) {
          const comparison = comparePublicAndInternal(internal, data);
          if (comparison.mismatches.length > 0) {
            state.lastError = `internal/public mismatch: ${comparison.mismatches.map(([field]) => field).join(",")}`;
            pushAlert("public_internal_mismatch", "warning", `内部/公开不一致: ${comparison.mismatches.map(([field, left, right]) => `${field}=${left}->${right}`).join(", ")}`, { match_id: state.matchId });
          }
          if (comparison.displayMinuteRegression) {
            pushAlert("display_minute_regression", "warning", `公开分钟 ${data.display_minute} < 内部 ${internal.display_minute}`, { match_id: state.matchId });
          }
        }
      }

      const statuses = new Set([
        state.bsdSummary?.status,
        internal?.match_status,
        data?.match_status,
      ].filter(Boolean));
      if ([...statuses].some((status) => FINAL_STATUSES.has(status)) && state.finishedAt === null) {
        state.finishedAt = now;
      }
      const delay = choosePollDelayMs(now, state.kickoffAt, statuses, state.finishedAt, options.postMinutes);
      if (delay === null) {
        state.active = false;
        state.nextAt = new Date(now.getTime() + 24 * 3600_000);
      } else {
        state.nextAt = new Date(now.getTime() + delay);
      }
    }
  };

  const writeReport = () => {
    const report = {
      generated_at: new Date().toISOString(),
      start: start.toISOString(),
      deadline: deadline.toISOString(),
      matches: buildCsvRows(states),
      alerts,
      log_error_counts: logErrorCounts,
      pg: pgStats,
      services,
      samples: samples.slice(-200),
    };
    writeAtomic(join(outDir, "report.json"), JSON.stringify(report, null, 2));
    writeAtomic(join(outDir, "report.md"), renderReport({
      start, now: new Date(), deadline, states, alerts, logErrorCounts, samples, pgStats, services, logGrowth,
    }));
    writeAtomic(join(outDir, "timeline.md"), renderTimeline(transitions));
    lastReportAt = Date.now();
    log({ event: "report_updated", matches: states.size, alerts: alerts.length, polls: pollCount });
  };

  let stopping = false;
  const onSignal = () => { stopping = true; };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("unhandledRejection", (reason) => {
    log({ event: "monitor_unhandled_rejection", error: reason instanceof Error ? reason.stack ?? reason.message : String(reason) });
  });

  try {
    await refreshMatches();
    await sampleServices();
    sampleLogs();
    writeReport();
    while (!stopping && Date.now() < deadline.getTime()) {
      await processDueMatches();
      const now = Date.now();
      if (now - lastRefreshAt >= options.refreshMs) await refreshMatches();
      if (now - lastSampleAt >= options.sampleMs) await sampleServices();
      sampleLogs();
      if (now - lastReportAt >= options.reportMs) writeReport();
      if (options.once) break;
      await sleep(options.intervalMs);
    }
  } finally {
    sampleLogs();
    writeReport();
    log({ event: "monitor_stopped", matches: states.size, polls: pollCount, alerts: alerts.length });
    await pool.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exitCode = 1;
  });
}
