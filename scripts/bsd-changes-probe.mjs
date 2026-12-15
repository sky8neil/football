#!/usr/bin/env node
/**
 * BSD status changes feed 探测工具。
 *
 * 用于验证 `/fixtures/changes/?since=...&change=status` 的 since 语义，
 * 以及某场比赛的状态变化是否会出现在 feed 里。只读，不写业务库。
 *
 * 用法：
 *   FOOTBALL_PROVIDER_KEY_BSD=... node scripts/bsd-changes-probe.mjs \
 *     --since 2026-12-03T00:00:00Z --events 655555,655556 [--limit 100]
 */
import { pathToFileURL } from "node:url";

const DEFAULT_BASE = "https://sports.bzzoiro.com/api/v2";

export function parseProbeArgs(args) {
  const options = { since: null, events: [], limit: 100 };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--since") options.since = args[++index];
    else if (arg === "--events") options.events = String(args[++index] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    else if (arg === "--limit") options.limit = Number(args[++index]);
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!options.since || Number.isNaN(Date.parse(options.since))) {
    throw new Error("--since 必须是有效 ISO 时间");
  }
  if (!Number.isInteger(options.limit) || options.limit <= 0) {
    throw new Error("--limit 必须是正整数");
  }
  return options;
}

export function filterChanges(body, eventIds) {
  const rows = body && Array.isArray(body.changes) ? body.changes : [];
  const wanted = new Set(eventIds.map(String));
  return rows.filter((row) => wanted.size === 0 || wanted.has(String(row.event_id)));
}

async function main() {
  if (process.env.FOOTBALL_COLLECTOR_MODE === "remote") {
    throw new Error("bsd-changes-probe 禁止在国内 remote 模式运行；生产来源探测仅在海外采集节点执行");
  }
  const options = parseProbeArgs(process.argv.slice(2));
  const key = process.env.FOOTBALL_PROVIDER_KEY_BSD;
  if (!key) throw new Error("FOOTBALL_PROVIDER_KEY_BSD 未配置");
  const base = (process.env.FOOTBALL_PROVIDER_URL_BSD ?? DEFAULT_BASE).replace(/\/+$/, "");
  const url = `${base}/fixtures/changes/?since=${encodeURIComponent(options.since)}&change=status&limit=${options.limit}`;
  const response = await fetch(url, { headers: { Authorization: `Token ${key}` } });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const matching = filterChanges(body, options.events);
  console.log(JSON.stringify({
    event: "bsd_changes_probe",
    http_status: response.status,
    since: options.since,
    until: body && typeof body.until === "string" ? body.until : null,
    count: body && typeof body.count === "number" ? body.count : null,
    truncated: body && body.truncated === true,
    matching_count: matching.length,
    matching,
  }, null, 2));
  if (response.status !== 200) process.exitCode = 1;
}

const invoked = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(JSON.stringify({
      event: "bsd_changes_probe_failed",
      message: error instanceof Error ? error.message : String(error),
    }));
    process.exitCode = 1;
  });
}
