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

const LOG_FILES = [
  "/var/log/football/gateway.log",
  "/var/log/football/worker.log",
  "/var/log/football/periodic.log",
];

const ERROR_EVENT_RE = /(error|fail|timeout|exception|conflict|unavailable|alert|fatal|crash|panic|denied|exhausted|mismatch|stale)/i;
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
    else throw new Error(`未知参数: ${arg}`);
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
    const errorish =
      ERROR_EVENT_RE.test(event) ||
      level === "error" || level === "alert" || level === "fatal" ||
      (typeof doc.status === "number" && doc.status >= 500) ||
      (typeof doc.outcome === "string" && ["failed", "partial"].includes(doc.outcome)) ||
      errorCategories.length > 0 ||
      (Array.isArray(doc.failed) && doc.failed.length > 0) ||
      doc.stack_trace !== undefined;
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

function runCommand(command, args) {
  try {
    return execFileSync(command, args, { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

function readService(unit) {
  const output = runCommand("systemctl", ["show", unit, "-p", "ActiveState", "-p", "SubState", "-p", "MainPID", "-p", "NRestarts", "--no-pager"]);
  const fields = {};
  for (const line of output.split("\n")) {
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
    active_state: fields.ActiveState ?? "unknown",
    sub_state: fields.SubState ?? "unknown",
    main_pid: mainPid,
    restarts: Number(fields.NRestarts ?? 0),
    rss_kb: rssKb,
    memory_current: memoryCurrent,
    cpu_usage_usec: cpuUsageUsec,
  };
}

function computeCpuPercent(previous, current, elapsedMs) {
  if (!previous || !current || previous.cpu_usage_usec == null || current.cpu_usage_usec == null || elapsedMs <= 0) return null;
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

async function loadInternalDocuments(pool, { schema, namespace, matchIds }) {
  if (matchIds.length === 0) return new Map();
  const table = `"${schema}"."${namespace}_matches"`;
  const result = await pool.query(
    `SELECT document FROM ${table} WHERE document->>'match_id' = ANY($1::text[])`,
    [matchIds],
  );
  return new Map(result.rows.map((row) => [row.document.match_id, row.document]));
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

export function renderReport(input) {
  const { start, now, deadline, states, alerts, logErrorCounts, samples, pgStats, services, logGrowth } = input;
  const rows = buildCsvRows(states);
  const recentAlerts = alerts.slice(-80).reverse();
  const topLogErrors = Object.entries(logErrorCounts).sort((a, b) => b[1] - a[1]).slice(0, 30);
  const serviceRows = Object.values(services).map((service) => [
    service.unit,
    service.active_state,
    service.sub_state,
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
  if (rules.has("service_inactive")) hints.push("有服务不处于 active，先看 systemctl status 与最近日志。");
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

export async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  if (options.selfTest) {
    const summary = extractEventSummary({ status: "1st_half", home_score: 1, away_score: 0 });
    if (!summary || statusKey(summary) === "unknown") throw new Error("self-test failed");
    console.log(JSON.stringify({ event: "self_test_ok", summary }));
    return;
  }

  const merged = { ...parseEnvFile(options.envFile), ...env };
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

  const sampleServices = async () => {
    const previous = samples.at(-1);
    for (const unit of Object.keys(SERVICES)) {
      const current = readService(unit);
      const cpuPercent = computeCpuPercent(previous?.services?.[unit], current, previous ? Date.now() - previous.at : 0);
      current.cpu_percent = cpuPercent;
      services[unit] = current;
      const periodicOneshot = unit === "football-periodic.service";
      if ((!periodicOneshot && current.active_state !== "active") || (periodicOneshot && current.active_state === "failed")) {
        pushAlert("service_inactive", "critical", `${unit} 状态为 ${current.active_state}/${current.sub_state}`, { unit });
      }
      if (unit !== "football-periodic.service" && previous?.services?.[unit]?.main_pid && previous.services[unit].main_pid !== current.main_pid) {
        pushAlert("service_pid_change", "warning", `${unit} 主 PID 变化 ${previous.services[unit].main_pid} -> ${current.main_pid}`, { unit });
      }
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
    const internalIds = due.map((state) => state.matchId);
    let internalMap = new Map();
    try {
      internalMap = await loadInternalDocuments(pool, { schema, namespace, matchIds: internalIds });
    } catch (error) {
      pushAlert("internal_query_failed", "critical", `读取内部比赛失败: ${error instanceof Error ? error.message : String(error)}`);
    }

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

      const internal = internalMap.get(state.matchId) ?? null;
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
          const pairs = [
            ["match_status", internal.match_status, data.match_status],
            ["regular_home_score", internal.regular_home_score, data.regular_home_score],
            ["regular_away_score", internal.regular_away_score, data.regular_away_score],
            ["live_home_score", internal.live_home_score ?? null, data.live_home_score ?? null],
            ["live_away_score", internal.live_away_score ?? null, data.live_away_score ?? null],
          ];
          const mismatches = pairs.filter(([, left, right]) => left !== right);
          if (mismatches.length > 0) {
            state.lastError = `internal/public mismatch: ${mismatches.map(([field]) => field).join(",")}`;
            pushAlert("public_internal_mismatch", "warning", `内部/公开不一致: ${mismatches.map(([field, left, right]) => `${field}=${left}->${right}`).join(", ")}`, { match_id: state.matchId });
          }
          if (typeof internal.display_minute === "number" && typeof data.display_minute === "number" && data.display_minute < internal.display_minute) {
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
