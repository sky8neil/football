#!/usr/bin/env node
/**
 * PG 连接数巡检。
 *
 * 用法：
 *   FOOTBALL_DATABASE_URL=postgres://... node scripts/pg-connection-health.mjs
 *
 * 输出一行 JSON；使用率 >= 70% 时 exit 1，可直接挂到现有定时巡检/告警。
 */
import pg from "pg";
import { pathToFileURL } from "node:url";

export const CONNECTION_ALERT_RATIO = 0.7;

export function connectionUsage(used, max, threshold = CONNECTION_ALERT_RATIO) {
  const usedCount = Number(used);
  const maxCount = Number(max);
  if (!Number.isFinite(usedCount) || !Number.isFinite(maxCount) || maxCount <= 0) {
    return { used: usedCount, max: maxCount, ratio: null, alert: true };
  }
  const ratio = usedCount / maxCount;
  return { used: usedCount, max: maxCount, ratio, alert: ratio >= threshold };
}

async function main() {
  const connectionString = process.env.FOOTBALL_DATABASE_URL ?? process.env.DATABASE_URL;
  if (typeof connectionString !== "string" || connectionString.trim().length === 0) {
    throw new Error("缺少 FOOTBALL_DATABASE_URL");
  }
  const client = new pg.Client({
    connectionString,
    application_name: "football-conn-health",
    connectionTimeoutMillis: 5_000,
  });
  client.on("error", (error) => {
    console.error(JSON.stringify({ event: "pg_connection_health_error", message: error.message }));
  });
  await client.connect();
  try {
    const maxResult = await client.query("SHOW max_connections");
    const countResult = await client.query(
      "SELECT count(*)::int AS used FROM pg_stat_activity WHERE datname IS NOT NULL",
    );
    const max = Number(maxResult.rows[0]?.max_connections);
    const used = Number(countResult.rows[0]?.used);
    const usage = connectionUsage(used, max);
    console.log(JSON.stringify({ event: "pg_connection_health", ...usage }));
    if (usage.alert) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

const invoked = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(JSON.stringify({
      event: "pg_connection_health_failed",
      message: error instanceof Error ? error.message : String(error),
    }));
    process.exitCode = 1;
  });
}
