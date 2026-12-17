#!/usr/bin/env node
/**
 * 本机 watchdog：每 15 秒检查 ops_process 心跳；超过 45 秒缺失输出告警。
 * 不调用外部数据源，不修改路由，只报告；ops 失联时直接发兜底邮件。
 */
import { pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

export const HEARTBEAT_STALE_MS = 45_000;
export const STARTUP_GRACE_MS = 120_000;

function readLinuxBootId() {
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 解析当前机器稳定的启动时间戳，禁止按 timer 周期重置导致 120 秒宽限永久延后。
 * 优先级：显式 FOOTBALL_WATCHDOG_BOOT_AT -> 按 boot_id 固化的启动时间文件 -> OS uptime 推算。
 */
export async function resolveBootAtMs(env = process.env, nowMs = Date.now(), options = {}) {
  if (typeof env.FOOTBALL_WATCHDOG_BOOT_AT === "string" && env.FOOTBALL_WATCHDOG_BOOT_AT.trim().length > 0) {
    const parsed = Date.parse(env.FOOTBALL_WATCHDOG_BOOT_AT);
    if (Number.isFinite(parsed)) return parsed;
  }
  const uptimeSeconds = typeof options.uptimeSeconds === "number" && Number.isFinite(options.uptimeSeconds)
    ? options.uptimeSeconds
    : os.uptime();
  const osBootAtMs = Math.max(0, Math.round(nowMs - Math.max(0, uptimeSeconds) * 1000));
  const bootId = options.bootId !== undefined ? options.bootId : (readLinuxBootId() ?? "host");
  const bootFile = typeof env.FOOTBALL_WATCHDOG_BOOT_FILE === "string" && env.FOOTBALL_WATCHDOG_BOOT_FILE.trim().length > 0
    ? env.FOOTBALL_WATCHDOG_BOOT_FILE.trim()
    : typeof env.WATCHDOG_STATE_FILE === "string" && env.WATCHDOG_STATE_FILE.trim().length > 0
      ? join(dirname(env.WATCHDOG_STATE_FILE.trim()), "boot.json")
      : null;
  if (bootFile !== null) {
    try {
      const existing = JSON.parse(await readFile(bootFile, "utf8"));
      const existingAt = Number(existing?.boot_at_ms);
      if (Number.isFinite(existingAt) && (existing?.boot_id ?? "host") === bootId) {
        return existingAt;
      }
    } catch { /* first run or unreadable */ }
    try {
      await mkdir(dirname(bootFile), { recursive: true });
      await writeFile(bootFile, JSON.stringify({ boot_id: bootId, boot_at_ms: osBootAtMs }), { mode: 0o600 });
    } catch { /* ignore read-only state path and fall back to osBootAtMs */ }
  }
  return osBootAtMs;
}

export function expectedProcessRoles(env = process.env) {
  const roles = [
    { node: "A", role: "api" },
    { node: "A", role: "worker" },
    { node: "A", role: "ops" },
  ];
  if (env.FOOTBALL_PERIODIC_ENABLED === "true") roles.push({ node: "A", role: "periodic" });
  const nodesRaw = typeof env.FOOTBALL_WATCHDOG_COLLECTOR_NODES === "string"
    ? env.FOOTBALL_WATCHDOG_COLLECTOR_NODES
    : null;
  let collectorNodes;
  if (nodesRaw !== null) {
    collectorNodes = [...new Set(
      nodesRaw
        .split(",")
        .map((item) => item.trim().toUpperCase())
        .filter((item) => item === "B" || item === "C"),
    )];
  } else if (
    (typeof env.COLLECTOR_B_URL === "string" && env.COLLECTOR_B_URL.trim().length > 0)
    || (typeof env.COLLECTOR_C_URL === "string" && env.COLLECTOR_C_URL.trim().length > 0)
  ) {
    collectorNodes = [];
    if (typeof env.COLLECTOR_B_URL === "string" && env.COLLECTOR_B_URL.trim().length > 0) collectorNodes.push("B");
    if (typeof env.COLLECTOR_C_URL === "string" && env.COLLECTOR_C_URL.trim().length > 0) collectorNodes.push("C");
  } else {
    collectorNodes = ["B", "C"];
  }
  for (const node of collectorNodes) {
    roles.push({ node, role: "collector" });
  }
  return roles;
}

export function findStaleProcesses(processes, nowMs, staleMs = HEARTBEAT_STALE_MS) {
  return processes.filter((row) => {
    const hb = new Date(row.heartbeat_at).getTime();
    return !Number.isFinite(hb) || nowMs - hb >= staleMs;
  });
}

export function evaluateWatchdog(rows, nowMs, env = process.env, options = {}) {
  const staleMs = options.staleMs ?? HEARTBEAT_STALE_MS;
  const graceMs = options.graceMs ?? STARTUP_GRACE_MS;
  const bootAt = options.bootAtMs ?? null;
  const inGrace = bootAt !== null && nowMs - bootAt < graceMs;
  const alerts = [];
  const notes = [];
  for (const expected of expectedProcessRoles(env)) {
    const row = rows.find((item) => item.node === expected.node && item.role === expected.role);
    if (row === undefined) {
      const missing = { ...expected, heartbeat_at: null, reason: "missing" };
      if (inGrace) notes.push(missing);
      else alerts.push(missing);
      continue;
    }
    const hb = new Date(row.heartbeat_at).getTime();
    const heartbeatStale = !Number.isFinite(hb) || nowMs - hb >= staleMs;
    if (expected.role === "periodic") {
      const wake = row.next_wake_at == null ? null : new Date(row.next_wake_at).getTime();
      const sleeping = wake !== null && Number.isFinite(wake) && wake > nowMs && row.tick_started_at == null;
      if (sleeping) continue;
      if (heartbeatStale) {
        const reason = row.tick_started_at != null ? "periodic_tick_stale" : "stale";
        alerts.push({ ...expected, heartbeat_at: row.heartbeat_at, reason });
      }
    } else if (heartbeatStale) alerts.push({ ...expected, heartbeat_at: row.heartbeat_at, reason: "stale" });
  }
  return { alerts, notes };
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
      `SELECT DISTINCT ON (node, role) node, role, instance_id, heartbeat_at, next_wake_at, tick_started_at
       FROM "${schema.replaceAll('"', '""')}"."ops_process"
       ORDER BY node, role, heartbeat_at DESC`,
    );
    const bootAtMs = await resolveBootAtMs(env, now.getTime());
    const evaluated = evaluateWatchdog(result.rows, now.getTime(), env, {
      bootAtMs,
    });
    const stale = evaluated.alerts;
    const fallbackEmailSent = stale.some((row) => row.role === "ops") ? await sendFallbackEmail(env, stale) : false;
    console.log(JSON.stringify({
      event: "ops_watchdog",
      checked: result.rows.length,
      stale: stale.length,
      noted: evaluated.notes.length,
      stale_processes: stale,
      noted_processes: evaluated.notes,
      fallback_email_sent: fallbackEmailSent,
    }));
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
