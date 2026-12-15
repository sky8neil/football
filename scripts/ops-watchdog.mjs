#!/usr/bin/env node
/**
 * 本机 watchdog：每 15 秒检查 ops_process 心跳；超过 45 秒缺失输出告警。
 * 不调用外部数据源，不修改路由，只报告。
 */
import { pathToFileURL } from "node:url";

export const HEARTBEAT_STALE_MS = 45_000;

export function findStaleProcesses(processes, nowMs, staleMs = HEARTBEAT_STALE_MS) {
  return processes.filter((row) => {
    const hb = new Date(row.heartbeat_at).getTime();
    return !Number.isFinite(hb) || nowMs - hb >= staleMs;
  });
}

export async function main(env = process.env, now = new Date()) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !schema) throw new Error("database env missing");
  const pg = (await import("pg")).default;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query(
      `SELECT node, role, heartbeat_at FROM "${schema.replaceAll('"', '""')}"."ops_process" WHERE heartbeat_at >= now() - interval '5 minutes'`,
    );
    const stale = findStaleProcesses(result.rows, now.getTime());
    console.log(JSON.stringify({ event: "ops_watchdog", checked: result.rows.length, stale: stale.length, stale_processes: stale }));
    if (stale.length > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ event: "ops_watchdog_error", message: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  });
}
