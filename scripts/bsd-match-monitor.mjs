#!/usr/bin/env node
/**
 * BSD 单场/多场完整监控。
 *
 * 设计原则：
 * - 只按 provider event_id / internal match_id 配置，不写死任何球队英文名；
 * - 每次轮询同时记录 BSD 原始 event、内部比赛文档、公开 API 返回；
 * - 每个数据源单独写 JSONL，README/timeline 只做汇总；
 * - 轮询间隔按赛前 / 临近开球 / 直播 / 完赛自适应，避免浪费 provider 配额。
 *
 * 用法：
 *   node scripts/bsd-match-monitor.mjs \
 *     --events 655555,655556 \
 *     --matches <internal-match-id-1>,<internal-match-id-2> \
 *     --out docs/monitoring/2026-12-03-copa-del-rey \
 *     --until 2026-12-04T02:00:00Z
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ENV_FILE = "/etc/football/gateway.env";
const LIVE_STATUSES = new Set(["1st_half", "halftime", "2nd_half", "inprogress", "extratime", "penalties", "live"]);
const FINAL_STATUSES = new Set(["finished", "aet", "canceled", "cancelled", "abandoned", "walkover", "awarded"]);
const DISRUPTED_STATUSES = new Set(["postponed", "canceled", "cancelled", "abandoned", "suspended", "interrupted", "awarded", "walkover", "unresolved"]);

export function parseArgs(args) {
  const options = {
    events: [],
    matches: [],
    out: null,
    until: null,
    kickoff: "2026-12-03T18:00:00Z",
    envFile: DEFAULT_ENV_FILE,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--events") options.events = splitIds(args[++index]);
    else if (arg === "--matches") options.matches = splitIds(args[++index]);
    else if (arg === "--out") options.out = args[++index];
    else if (arg === "--until") options.until = args[++index];
    else if (arg === "--kickoff") options.kickoff = args[++index];
    else if (arg === "--env-file") options.envFile = args[++index];
    else throw new Error(`未知参数: ${arg}`);
  }
  if (options.events.length === 0) throw new Error("--events 不能为空");
  if (options.matches.length !== options.events.length) {
    throw new Error("--matches 数量必须与 --events 一致");
  }
  if (!options.out) throw new Error("--out 不能为空");
  if (!options.until || Number.isNaN(Date.parse(options.until))) throw new Error("--until 必须是有效 ISO 时间");
  if (Number.isNaN(Date.parse(options.kickoff))) throw new Error("--kickoff 必须是有效 ISO 时间");
  return options;
}

function splitIds(value) {
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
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
    replaced_by: raw.replaced_by ?? null,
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
    summary.home_score ?? "",
    summary.away_score ?? "",
    summary.home_score_ht ?? "",
    summary.away_score_ht ?? "",
    JSON.stringify(summary.penalty_shootout ?? null),
    JSON.stringify(summary.extra_time_score ?? null),
  ].join("|");
}

export function collectFieldPaths(value, prefix = "", out = new Set()) {
  if (value === null || value === undefined) {
    if (prefix) out.add(prefix);
    return out;
  }
  if (Array.isArray(value)) {
    if (value.length === 0 && prefix) out.add(prefix);
    value.forEach((item) => collectFieldPaths(item, `${prefix}[]`, out));
    return out;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      collectFieldPaths(child, prefix ? `${prefix}.${key}` : key, out);
    }
    return out;
  }
  if (prefix) out.add(prefix);
  return out;
}

export function choosePollDelayMs(now, kickoffAt, statuses) {
  const nowMs = now.getTime();
  const kickoffMs = kickoffAt.getTime();
  const list = [...statuses];
  if (list.some((status) => LIVE_STATUSES.has(status))) return 30_000;
  if (list.length > 0 && list.every((status) => FINAL_STATUSES.has(status))) return 300_000;
  if (list.some((status) => DISRUPTED_STATUSES.has(status))) return 300_000;
  if (nowMs >= kickoffMs - 30 * 60_000) return 60_000;
  return 15 * 60_000;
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

export function renderReadme(input) {
  const {
    events,
    matches,
    kickoffIso,
    startIso,
    endIso,
    latest,
    observedStatuses,
    observedPeriods,
    fieldPaths,
    transitionCount,
    pollCount,
    files,
    lastError,
  } = input;
  const rows = events.map((eventId, index) => {
    const summary = latest[eventId]?.summary;
    const internal = latest[eventId]?.internal;
    return [
      eventId,
      matches[index],
      escapeMarkdown(summary?.status),
      escapeMarkdown(summary?.period),
      escapeMarkdown(summary?.current_minute),
      `${summary?.home_score ?? "—"}:${summary?.away_score ?? "—"}`,
      escapeMarkdown(internal?.match_status),
      escapeMarkdown(internal?.settlement_status),
    ].join(" | ");
  });
  return `# BSD 比赛完整监控文档

> 本文件由 \`scripts/bsd-match-monitor.mjs\` 自动生成。球队名称以 BSD 实时字段为准，本监控配置只使用 event_id / match_id，不写死任何英文队名。
> 中文简写映射完成后，可在分析 JSONL 时按 provider event_id / team_id 关联，不需要改监控脚本。

## 监控对象

| BSD event_id | 内部 match_id | 最新 status | period | minute | 比分 | 内部状态 | 结算状态 |
|---|---|---|---:|---:|---|---|---|
${rows.map((row) => `| ${row} |`).join("\n")}

- 开球时间：${kickoffIso}
- 监控开始：${startIso}
- 监控结束：${endIso ?? "运行中"}
- 轮询次数：${pollCount}
- 状态/比分变化次数：${transitionCount}

## 轮询策略

- 赛前 30 分钟以上：15 分钟一次
- 开球前 30 分钟：1 分钟一次
- 直播中（1st_half / halftime / 2nd_half / inprogress / extratime / penalties）：30 秒一次
- 完赛或延期/取消/终止：5 分钟一次
- 同时每 5 分钟拉取 BSD status change feed，补捉轮询间隙的状态迁移

## 已观测到的状态与 period

- status：${observedStatuses.length > 0 ? observedStatuses.join("、") : "尚未观测"}
- period：${observedPeriods.length > 0 ? observedPeriods.join("、") : "尚未观测"}

## 数据文件

| 文件 | 内容 |
|---|---|
${files.map(([name, description]) => `| \`${name}\` | ${description} |`).join("\n")}

## BSD event 字段目录

以下字段来自真实 BSD event JSON，后续优化可直接按字段名取数：

${fieldPaths.length > 0 ? fieldPaths.map((path) => `- \`${path}\``).join("\n") : "- 尚未采集到字段"}

## 备注

${lastError ? `- 最近一次错误：${escapeMarkdown(lastError)}` : "- 最近一次轮询无错误"}
- 本监控只读 BSD API、内部数据库和公开 API，不修改任何业务数据。
- 完整原始数据在 JSONL 文件中；本 README 只做索引和摘要。
`;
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

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function validateIdentifier(value, label) {
  if (typeof value !== "string" || !/^[a-z0-9_]+$/.test(value)) {
    throw new Error(`${label} 非法: ${value}`);
  }
  return value;
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseArgs(args);
  const fileEnv = parseEnvFile(options.envFile);
  const merged = { ...fileEnv, ...env };
  const bsdKey = merged.FOOTBALL_PROVIDER_KEY_BSD;
  if (!bsdKey) throw new Error("FOOTBALL_PROVIDER_KEY_BSD 未配置");
  const databaseUrl = merged.FOOTBALL_DATABASE_URL;
  if (!databaseUrl) throw new Error("FOOTBALL_DATABASE_URL 未配置");
  const schema = validateIdentifier(merged.FOOTBALL_DATABASE_SCHEMA ?? "football_prod", "FOOTBALL_DATABASE_SCHEMA");
  const namespace = validateIdentifier(merged.FOOTBALL_RESOURCE_NAMESPACE ?? "football_prod", "FOOTBALL_RESOURCE_NAMESPACE");
  const bsdBase = (merged.FOOTBALL_PROVIDER_URL_BSD ?? "https://sports.bzzoiro.com/api/v2").replace(/\/+$/, "");
  const publicBase = (merged.FOOTBALL_MONITOR_PUBLIC_BASE ?? "http://172.18.0.1:8787").replace(/\/+$/, "");
  const outDir = resolve(ROOT, options.out);
  mkdirSync(outDir, { recursive: true });
  const until = new Date(options.until);
  const kickoff = new Date(options.kickoff);
  const start = new Date();
  const matchIds = options.matches;
  const eventIds = options.events;
  const table = `${schema}.${namespace}_matches`;
  for (const eventId of eventIds) {
    appendFileSync(join(outDir, `bsd-event-${eventId}.jsonl`), "");
  }
  appendFileSync(join(outDir, "transitions.jsonl"), "");
  appendFileSync(join(outDir, "status-changes.jsonl"), "");
  writeAtomic(join(outDir, "timeline.md"), renderTimeline([]));

  const files = [
    ...eventIds.map((eventId) => [`bsd-event-${eventId}.jsonl`, `BSD event ${eventId} 每次轮询的完整原始 JSON`]),
    ["internal-matches.jsonl", "内部数据库匹配文档（按 match_id）"],
    ["public-api.jsonl", "公开 API 返回（按 match_id）"],
    ["status-changes.jsonl", "BSD status change feed 原始记录"],
    ["transitions.jsonl", "脚本对比前后轮询得到的字段变化"],
    ["timeline.md", "状态变化时间线"],
    ["README.md", "本索引与摘要"],
  ].map(([name, description]) => [name, description]);

  let lastError = null;
  const client = new pg.Client({ connectionString: databaseUrl });
  client.on("error", (error) => {
    // 空闲连接被上游/PG 断开时 pg 会 emit error；不监听会变成未捕获异常直接退出。
    lastError = `pg: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`[bsd-match-monitor] pg client error: ${lastError}`);
  });
  await client.connect();

  let pollCount = 0;
  let transitionCount = 0;
  let lastSummary = {};
  let lastInternal = {};
  let lastStatusKey = {};
  let changeSince = start.toISOString();
  let lastChangePollAt = 0;
  const observedStatuses = new Set();
  const observedPeriods = new Set();
  const fieldPaths = new Set();
  const transitions = [];

  const appendTransition = (entry) => {
    transitions.push(entry);
    transitionCount += 1;
    appendJsonl(join(outDir, "transitions.jsonl"), entry);
    writeAtomic(join(outDir, "timeline.md"), renderTimeline(transitions));
  };

  try {
    while (new Date() < until) {
      const observedAt = new Date();
      pollCount += 1;
      lastError = null;
      const bsdResults = await Promise.all(eventIds.map(async (eventId) => {
        try {
          const result = await fetchJson(`${bsdBase}/events/${encodeURIComponent(eventId)}/`, {
            headers: { Authorization: `Token ${bsdKey}` },
          });
          return { eventId, ...result, error: null };
        } catch (error) {
          return { eventId, status: 0, body: null, error: error instanceof Error ? error.message : String(error) };
        }
      }));

      let internalDocs = [];
      let internalError = null;
      try {
        const result = await client.query(`SELECT _id, document FROM ${table} WHERE _id = ANY($1::text[])`, [matchIds]);
        internalDocs = result.rows.map((row) => ({ _id: row._id, document: row.document }));
      } catch (error) {
        internalError = error instanceof Error ? error.message : String(error);
      }

      const publicResults = await Promise.all(matchIds.map(async (matchId) => {
        try {
          const result = await fetchJson(`${publicBase}/v1/matches/${encodeURIComponent(matchId)}`);
          return { matchId, ...result, error: null };
        } catch (error) {
          return { matchId, status: 0, body: null, error: error instanceof Error ? error.message : String(error) };
        }
      }));

      for (const result of bsdResults) {
        const summary = extractEventSummary(result.body);
        appendJsonl(join(outDir, `bsd-event-${result.eventId}.jsonl`), {
          observed_at: observedAt.toISOString(),
          poll: pollCount,
          event_id: result.eventId,
          http_status: result.status,
          error: result.error,
          summary,
          raw: result.body,
        });
        if (summary) {
          lastSummary[result.eventId] = summary;
          if (summary.status) {
            observedStatuses.add(summary.status);
            if (summary.period) observedPeriods.add(summary.period);
          }
          for (const path of collectFieldPaths(result.body)) fieldPaths.add(path);
          const key = statusKey(summary);
          if (lastStatusKey[result.eventId] !== undefined && lastStatusKey[result.eventId] !== key) {
            appendTransition({
              observed_at: observedAt.toISOString(),
              event_id: result.eventId,
              previous: lastStatusKey[result.eventId],
              current: key,
              summary,
            });
          }
          lastStatusKey[result.eventId] = key;
        }
        if (result.error) lastError = `event ${result.eventId}: ${result.error}`;
      }

      if (internalDocs.length > 0) {
        appendJsonl(join(outDir, "internal-matches.jsonl"), {
          observed_at: observedAt.toISOString(),
          poll: pollCount,
          matches: internalDocs,
          error: internalError,
        });
        for (const doc of internalDocs) {
          lastInternal[doc._id] = doc.document;
        }
      }
      if (internalError) lastError = `internal: ${internalError}`;

      for (const result of publicResults) {
        appendJsonl(join(outDir, "public-api.jsonl"), {
          observed_at: observedAt.toISOString(),
          poll: pollCount,
          match_id: result.matchId,
          http_status: result.status,
          error: result.error,
          body: result.body,
        });
        if (result.error) lastError = `public ${result.matchId}: ${result.error}`;
      }

      const now = new Date();
      if (now.getTime() - lastChangePollAt >= 5 * 60_000) {
        lastChangePollAt = now.getTime();
        try {
          const result = await fetchJson(
            `${bsdBase}/fixtures/changes/?since=${encodeURIComponent(changeSince)}&change=status&limit=100`,
            { headers: { Authorization: `Token ${bsdKey}` } },
          );
          if (result.status === 200 && result.body && typeof result.body === "object") {
            const wanted = new Set(eventIds);
            const rows = Array.isArray(result.body.changes) ? result.body.changes : [];
            for (const change of rows) {
              if (wanted.has(String(change.event_id))) {
                appendJsonl(join(outDir, "status-changes.jsonl"), {
                  observed_at: observedAt.toISOString(),
                  event_id: String(change.event_id),
                  change,
                });
              }
            }
            if (typeof result.body.until === "string") changeSince = result.body.until;
          }
        } catch (error) {
          lastError = `changes: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      const statuses = bsdResults
        .map((result) => extractEventSummary(result.body)?.status)
        .filter((status) => typeof status === "string");
      writeAtomic(join(outDir, "README.md"), renderReadme({
        events: eventIds,
        matches: matchIds,
        kickoffIso: kickoff.toISOString(),
        startIso: start.toISOString(),
        endIso: null,
        latest: Object.fromEntries(eventIds.map((eventId, index) => [eventId, {
          summary: lastSummary[eventId],
          internal: lastInternal[matchIds[index]],
        }])),
        observedStatuses: [...observedStatuses].sort(),
        observedPeriods: [...observedPeriods].sort(),
        fieldPaths: [...fieldPaths].sort(),
        transitionCount,
        pollCount,
        files,
        lastError,
      }));

      const delay = choosePollDelayMs(now, kickoff, statuses);
      await sleep(Math.min(delay, Math.max(1_000, until.getTime() - now.getTime())));
    }
  } finally {
    writeAtomic(join(outDir, "README.md"), renderReadme({
      events: eventIds,
      matches: matchIds,
      kickoffIso: kickoff.toISOString(),
      startIso: start.toISOString(),
      endIso: new Date().toISOString(),
      latest: Object.fromEntries(eventIds.map((eventId, index) => [eventId, {
        summary: lastSummary[eventId],
        internal: lastInternal[matchIds[index]],
      }])),
      observedStatuses: [...observedStatuses].sort(),
      observedPeriods: [...observedPeriods].sort(),
      fieldPaths: [...fieldPaths].sort(),
      transitionCount,
      pollCount,
      files,
      lastError,
    }));
    await client.end();
  }
}

export function renderTimeline(transitions) {
  const lines = ["# 状态变化时间线", "", "| 时间 | event_id | 关键变化 |", "|---|---|---|"];
  for (const entry of transitions) {
    const current = entry.summary ?? {};
    lines.push(`| ${entry.observed_at} | ${entry.event_id} | ${escapeMarkdown(current.status)} / ${escapeMarkdown(current.period)} / ${current.home_score ?? "—"}:${current.away_score ?? "—"} / ${current.current_minute ?? "—"} |`);
  }
  return `${lines.join("\n")}\n`;
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  process.on("unhandledRejection", (reason) => {
    console.error(`[bsd-match-monitor] unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : reason}`);
  });
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exitCode = 1;
  });
}
