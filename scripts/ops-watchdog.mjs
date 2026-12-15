#!/usr/bin/env node
/**
 * 本机 watchdog：每 15 秒检查 ops_process 心跳；超过 45 秒缺失输出告警。
 * 不调用外部数据源，不修改路由，只报告；ops 失联时直接发兜底邮件。
 */
import { pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export const HEARTBEAT_STALE_MS = 45_000;

export function findStaleProcesses(processes, nowMs, staleMs = HEARTBEAT_STALE_MS) {
  return processes.filter((row) => {
    const hb = new Date(row.heartbeat_at).getTime();
    return !Number.isFinite(hb) || nowMs - hb >= staleMs;
  });
}

async function sendFallbackEmail(env, stale) {
  const host = env.FOOTBALL_SMTP_HOST;
  const from = env.FOOTBALL_MAIL_FROM;
  const to = env.FOOTBALL_ALERT_RECIPIENT;
  if (!host || !from || !to) return false;
  const stateFile = env.WATCHDOG_STATE_FILE || "/var/lib/football-watchdog/alert.json";
  const nowMs = Date.now();
  try {
    const prev = JSON.parse(await readFile(stateFile, "utf8"));
    if (nowMs - Number(prev.sent_at ?? 0) < 3_600_000) return false;
  } catch { /* first alert */ }
  try {
    const { sendEmailViaSmtp } = await import("../dist/ops/email.js");
    await sendEmailViaSmtp({
      host,
      port: Number(env.FOOTBALL_SMTP_PORT ?? "587"),
      from,
      user: env.FOOTBALL_SMTP_USER ?? null,
      pass: env.FOOTBALL_SMTP_PASS ?? null,
    }, {
      to,
      subject: "Football ops 心跳失联兜底告警",
      text: JSON.stringify({ event: "ops_watchdog_stale", stale: stale.map((row) => ({ node: row.node, role: row.role, heartbeat_at: row.heartbeat_at })) }),
    }, 8000);
    await mkdir(dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify({ sent_at: nowMs }), { mode: 0o600 });
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: "ops_watchdog_smtp_error", message: error instanceof Error ? error.message : String(error) }));
    return false;
  }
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
      `SELECT node, role, heartbeat_at FROM "${schema.replaceAll('"', '""')}"."ops_process" ORDER BY heartbeat_at DESC`,
    );
    const stale = findStaleProcesses(result.rows, now.getTime());
    if (!result.rows.some((row) => row.role === "ops")) {
      stale.push({ node: "A", role: "ops", heartbeat_at: null, reason: "ops_row_missing" });
    }
    const fallbackEmailSent = stale.some((row) => row.role === "ops") ? await sendFallbackEmail(env, stale) : false;
    console.log(JSON.stringify({ event: "ops_watchdog", checked: result.rows.length, stale: stale.length, stale_processes: stale, fallback_email_sent: fallbackEmailSent }));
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
