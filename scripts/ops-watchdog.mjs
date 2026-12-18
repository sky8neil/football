#!/usr/bin/env node
/**
 * 本机 watchdog：每 15 秒检查 ops_process 心跳；超过 45 秒缺失输出告警。
 * 不调用外部数据源，不修改路由，只报告；ops 失联时直接发兜底邮件。
 */
import { execFile } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFile, writeFile, mkdir, rename, chmod, unlink } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { evaluateOneshotSchedule, parseSystemdTimeMs } from "./periodic-schedule.mjs";

const exec = promisify(execFile);
export const PERIODIC_ALLOWANCE_MS = 610_000;

export const HEARTBEAT_STALE_MS = 45_000;
export const STARTUP_GRACE_MS = 120_000;
export const WATCHDOG_RUN_BUDGET_MS = 12_000;
export const WATCHDOG_SUMMARY_INTERVAL_MS = 60 * 60_000;
export const WATCHDOG_LOG_STATE_FILENAME = "logging-state.json";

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

function parseSystemctlShow(stdout) {
  const props = {};
  for (const line of String(stdout ?? "").split("\n")) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    props[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return props;
}

async function defaultLoadPeriodicSchedule({ timeoutMs = 4_000, signal } = {}) {
  const [timerRes, serviceRes] = await Promise.all([
    exec("systemctl", ["show", "football-periodic.timer", "--no-pager"], { timeout: timeoutMs, signal, maxBuffer: 512 * 1024 }),
    exec("systemctl", ["show", "football-periodic.service", "--no-pager"], { timeout: timeoutMs, signal, maxBuffer: 512 * 1024 }),
  ]);
  return {
    timerProps: parseSystemctlShow(timerRes.stdout),
    serviceProps: parseSystemctlShow(serviceRes.stdout),
  };
}

export function evaluateWatchdog(rows, nowMs, env = process.env, options = {}) {
  const staleMs = options.staleMs ?? HEARTBEAT_STALE_MS;
  const graceMs = options.graceMs ?? STARTUP_GRACE_MS;
  const bootAt = options.bootAtMs ?? null;
  const inGrace = bootAt !== null && nowMs - bootAt < graceMs;
  const periodicSchedule = options.periodicSchedule;
  const alerts = [];
  const notes = [];
  for (const expected of expectedProcessRoles(env)) {
    if (expected.role === "periodic" && periodicSchedule !== undefined) {
      if (periodicSchedule.error !== undefined && periodicSchedule.error !== null) {
        alerts.push({ ...expected, heartbeat_at: null, reason: "periodic_schedule_unavailable" });
        continue;
      }
      const timerProps = periodicSchedule.timerProps ?? {};
      const serviceProps = periodicSchedule.serviceProps ?? {};
      const verdict = evaluateOneshotSchedule(timerProps, serviceProps, nowMs, PERIODIC_ALLOWANCE_MS);
      const activeSince = parseSystemdTimeMs(timerProps.ActiveEnterTimestamp)
        ?? parseSystemdTimeMs(timerProps.ActivatedTimestamp)
        ?? parseSystemdTimeMs(timerProps.UnitFileStateChangeTimestamp);
      const serviceInv = typeof serviceProps.InvocationID === "string" ? serviceProps.InvocationID.trim() : "";
      const row = rows.find((item) => {
        if (item.node !== expected.node || item.role !== "periodic") return false;
        if (serviceInv.length > 0 && item.instance_id === serviceInv) return true;
        if (activeSince !== null) {
          const hbMs = new Date(item.heartbeat_at).getTime();
          return Number.isFinite(hbMs) && hbMs >= activeSince - 1_000;
        }
        return serviceInv.length === 0;
      });
      if (verdict.status === "FAIL") {
        alerts.push({ ...expected, heartbeat_at: row?.heartbeat_at ?? null, reason: verdict.reason });
        continue;
      }
      if (verdict.status === "PENDING") {
        if (verdict.reason === "first_execution_pending") {
          notes.push({ ...expected, heartbeat_at: null, reason: "first_periodic_execution_pending" });
          continue;
        }
        if (row !== undefined && row.tick_started_at != null) {
          const hb = new Date(row.heartbeat_at).getTime();
          if (!Number.isFinite(hb) || nowMs - hb >= staleMs) {
            alerts.push({ ...expected, heartbeat_at: row.heartbeat_at, reason: "periodic_tick_stale" });
            continue;
          }
        }
        notes.push({ ...expected, heartbeat_at: row?.heartbeat_at ?? null, reason: verdict.reason });
        continue;
      }
      if (row === undefined) {
        alerts.push({ ...expected, heartbeat_at: null, reason: "periodic_heartbeat_missing" });
        continue;
      }
      const wake = row.next_wake_at == null ? null : new Date(row.next_wake_at).getTime();
      const sleeping = wake !== null && Number.isFinite(wake) && wake > nowMs && row.tick_started_at == null;
      if (sleeping) continue;
      const hb = new Date(row.heartbeat_at).getTime();
      if (!Number.isFinite(hb) || nowMs - hb >= staleMs) {
        const reason = row.tick_started_at != null ? "periodic_tick_stale" : "stale";
        alerts.push({ ...expected, heartbeat_at: row.heartbeat_at, reason });
      }
      continue;
    }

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

export function redactLogMessage(env, message) {
  let output = String(message ?? "");
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value !== "string" || value.length < 4) continue;
    if (!/(TOKEN|SECRET|PASSWORD|PASS$|_PASS|API_KEY|PROVIDER_KEY|DATABASE_URL)/i.test(key)) continue;
    output = output.split(value).join("[REDACTED]");
  }
  output = output.replace(/\b(postgres(?:ql)?:\/\/)[^\s"'<>]+/gi, "$1[REDACTED]");
  output = output.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (raw) => {
    try {
      const parsed = new URL(raw);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return "[URL_REDACTED]";
    }
  });
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+\-/=]+/gi, "Bearer [REDACTED]");
  output = output.replace(/\bToken\s+[A-Za-z0-9._~+\-/=]+/gi, "Token [REDACTED]");
  output = output.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL_REDACTED]");
  return output.length > 256 ? `${output.slice(0, 256)}...[truncated]` : output;
}

export function watchdogLoggingStatePath(env = process.env) {
  const stateFile = typeof env.WATCHDOG_STATE_FILE === "string" && env.WATCHDOG_STATE_FILE.trim().length > 0
    ? env.WATCHDOG_STATE_FILE.trim()
    : "/var/lib/football-watchdog/alert.json";
  return join(dirname(stateFile), WATCHDOG_LOG_STATE_FILENAME);
}

export async function loadWatchdogLoggingState(path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    const lastStale = Array.isArray(parsed?.last_stale)
      ? parsed.last_stale.filter((item) => typeof item === "string" && item.length > 0)
      : [];
    const lastSummary = typeof parsed?.last_summary_at === "string" && Number.isFinite(Date.parse(parsed.last_summary_at))
      ? parsed.last_summary_at
      : null;
    return { last_stale: [...new Set(lastStale)], last_summary_at: lastSummary };
  } catch {
    return { last_stale: [], last_summary_at: null };
  }
}

export async function saveWatchdogLoggingState(path, state) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({
      last_stale: [...new Set(state.last_stale)].sort(),
      last_summary_at: state.last_summary_at,
    }), { mode: 0o600 });
    await chmod(temp, 0o600).catch(() => undefined);
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export function computeWatchdogLogTransitions(previousKeys, staleRows) {
  const current = staleRows.map((row) => `${row.node}:${row.role}`);
  const currentSet = new Set(current);
  const previousSet = new Set(previousKeys);
  return {
    currentKeys: [...currentSet].sort(),
    newAlerts: [...currentSet].filter((key) => !previousSet.has(key)).sort(),
    recovered: [...previousSet].filter((key) => !currentSet.has(key)).sort(),
  };
}

export async function logWatchdogTransition(env, logger, stale, now, options = {}) {
  if (logger === null || logger === undefined) return;
  const statePath = options.loggingStatePath ?? watchdogLoggingStatePath(env);
  const state = await loadWatchdogLoggingState(statePath);
  const transition = computeWatchdogLogTransitions(state.last_stale, stale);
  if (transition.newAlerts.length > 0) {
    const newAlertSet = new Set(transition.newAlerts);
    const reasons = [...new Set(
      stale
        .filter((row) => newAlertSet.has(`${row.node}:${row.role}`))
        .map((row) => (typeof row.reason === "string" && row.reason.length > 0 ? row.reason : "heartbeat_stale")),
    )];
    logger.log({
      level: "warn",
      event: "watchdog_stale",
      count: transition.newAlerts.length,
      stale: transition.newAlerts,
      reason: reasons.length === 1 ? reasons[0] : reasons.length > 1 ? "multiple" : "heartbeat_stale",
      reasons,
    });
  }
  if (transition.recovered.length > 0) {
    logger.log({
      level: "info",
      event: "watchdog_recovered",
      count: transition.recovered.length,
      recovered_alerts: transition.recovered,
      reason: "heartbeat_recovered",
    });
  }
  const nowMs = now.getTime();
  const lastSummaryMs = state.last_summary_at === null ? null : Date.parse(state.last_summary_at);
  let nextSummaryAt = state.last_summary_at;
  if (lastSummaryMs === null || nowMs - lastSummaryMs >= WATCHDOG_SUMMARY_INTERVAL_MS) {
    logger.log({
      level: "info",
      event: "watchdog_summary",
      checked: typeof options.checked === "number" ? options.checked : 0,
      count: stale.length,
      noted: typeof options.noted === "number" ? options.noted : 0,
      fallback_email_sent: options.fallbackEmailSent === true,
    });
    nextSummaryAt = now.toISOString();
  }
  const signatureChanged = transition.currentKeys.join(",") !== [...state.last_stale].sort().join(",")
    || nextSummaryAt !== state.last_summary_at;
  if (signatureChanged) {
    try {
      await saveWatchdogLoggingState(statePath, {
        last_stale: transition.currentKeys,
        last_summary_at: nextSummaryAt,
      });
    } catch (error) {
      if (!options.stateWriteFailureReported) {
        options.stateWriteFailureReported = true;
        logger.log({
          level: "warn",
          event: "log_state_failed",
          error_code: "STATE_WRITE_FAILED",
          message: redactLogMessage(env, error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }
}

export function writeSafeWatchdogStderr(env, entry) {
  try {
    process.stderr.write(`${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: entry.level ?? "error",
      service: "football-watchdog",
      node: "A",
      event: entry.event,
      ...(entry.error_code === undefined ? {} : { error_code: entry.error_code }),
      ...(entry.stage === undefined ? {} : { stage: entry.stage }),
      ...(entry.reason === undefined ? {} : { reason: redactLogMessage(env, String(entry.reason)) }),
    })}\n`);
  } catch {
    // ignore stderr failure
  }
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
    console.error(JSON.stringify({
      event: "ops_watchdog_smtp_error",
      error_code: "SMTP_FAILED",
      message: redactLogMessage(env, error instanceof Error ? error.message : String(error)),
    }));
    return false;
  }
}

export async function main(env = process.env, now = new Date(), options = {}) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !schema) throw new Error("database env missing");
  const logger = options.logger ?? null;
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
    ? options.timeoutMs
    : WATCHDOG_RUN_BUDGET_MS - 1000;
  const controller = new AbortController();
  const startedMonoMs = performance.now();
  const remainingMs = () => Math.max(1, Math.round(startedMonoMs + timeoutMs - performance.now()));
  const pg = (await import("pg")).default;
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: Math.min(timeoutMs, 4_000),
    query_timeout: Math.min(timeoutMs, 4_000),
  });
  let timer;
  let timedOut = false;
  const budget = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      void client.end().catch(() => undefined);
      reject(new Error(`watchdog run exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  budget.catch(() => undefined);
  const loadSchedule = options.loadPeriodicSchedule ?? defaultLoadPeriodicSchedule;
  try {
    await Promise.race([(async () => {
      const periodicSchedulePromise = env.FOOTBALL_PERIODIC_ENABLED === "true"
        ? Promise.resolve()
            .then(() => loadSchedule({ timeoutMs: Math.min(4_000, remainingMs()), signal: controller.signal }))
            .catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
        : Promise.resolve(undefined);
      await client.connect();
      const [result, periodicSchedule, bootAtMs] = await Promise.all([
        client.query(
          `SELECT DISTINCT ON (node, role) node, role, instance_id, heartbeat_at, next_wake_at, tick_started_at
           FROM "${schema.replaceAll('"', '""')}"."ops_process"
           ORDER BY node, role, heartbeat_at DESC`,
        ),
        periodicSchedulePromise,
        resolveBootAtMs(env, now.getTime()),
      ]);
      const evaluated = evaluateWatchdog(result.rows, now.getTime(), env, {
        bootAtMs,
        ...(periodicSchedule === undefined ? {} : { periodicSchedule }),
      });
      const stale = evaluated.alerts;
      const fallbackEmailSent = stale.some((row) => row.role === "ops") ? await sendFallbackEmail(env, stale) : false;
      if (logger !== null) {
        logger.log({
          level: "debug",
          event: "watchdog_checked",
          checked: result.rows.length,
          count: stale.length,
          noted: evaluated.notes.length,
          status: stale.length > 0 ? "stale" : "healthy",
        });
        await logWatchdogTransition(env, logger, stale, now, {
          checked: result.rows.length,
          noted: evaluated.notes.length,
          fallbackEmailSent,
          ...(options.loggingStatePath === undefined ? {} : { loggingStatePath: options.loggingStatePath }),
        });
      } else {
        console.log(JSON.stringify({
          event: "ops_watchdog",
          checked: result.rows.length,
          stale: stale.length,
          noted: evaluated.notes.length,
          stale_processes: stale,
          noted_processes: evaluated.notes,
          fallback_email_sent: fallbackEmailSent,
        }));
      }
      if (stale.length > 0) process.exitCode = 1;
      return { checked: result.rows.length, stale: stale.length, noted: evaluated.notes.length, fallback_email_sent: fallbackEmailSent };
    })(), budget]);
  } finally {
    clearTimeout(timer);
    if (!timedOut) await client.end().catch(() => undefined);
  }
}

export async function loadWatchdogMainLogger(env, loggerOptions = {}) {
  const raw = typeof env.FOOTBALL_LOG_SERVICE === "string" ? env.FOOTBALL_LOG_SERVICE.trim() : "";
  if (raw.length === 0) return { logger: null, configError: null };
  if (raw !== "watchdog") {
    return {
      logger: null,
      configError: {
        event: "watchdog_startup_error",
        error_code: "INVALID_LOG_SERVICE",
        message: "FOOTBALL_LOG_SERVICE does not match entry role watchdog",
      },
    };
  }
  try {
    const modulePath = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/shared/main-logging.js");
    const mod = await import(pathToFileURL(modulePath).href);
    const logger = await mod.createMainLogger({ ...loggerOptions, role: "watchdog", env });
    return { logger, configError: null };
  } catch (error) {
    return {
      logger: null,
      configError: null,
      importFailed: true,
      importError: error instanceof Error ? error.message : String(error),
    };
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.trim().length === 0) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    return false;
  }
}

export const WATCHDOG_LOG_CLOSE_BUDGET_MS = 1_000;

export async function closeWatchdogLoggerBounded(logger, budgetMs = WATCHDOG_LOG_CLOSE_BUDGET_MS, env = process.env) {
  if (logger === null || logger === undefined) {
    return { status: "closed", ok: true, remainingQueued: 0 };
  }
  const effectiveBudget = Math.max(1, budgetMs);
  const deadlineMs = performance.now() + effectiveBudget;
  return await new Promise((resolvePromise) => {
    let settled = false;
    let timer = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolvePromise(res);
    };
    timer = setTimeout(() => {
      writeSafeWatchdogStderr(env, {
        level: "error",
        event: "log_close_failed",
        error_code: "LOG_UNFLUSHED",
      });
      done({ status: "unflushed", ok: false, remainingQueued: logger.getStats?.()?.queued_records ?? 0, errorCode: "LOG_UNFLUSHED" });
    }, effectiveBudget);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve()
      .then(async () => {
        const res = await logger.close({ deadlineMs, timeoutMs: effectiveBudget });
        if (res && typeof res === "object" && "ok" in res) return res;
        return { status: "closed", ok: true, remainingQueued: 0 };
      })
      .then(
        (res) => done(res),
        () => {
          writeSafeWatchdogStderr(env, {
            level: "error",
            event: "log_close_failed",
            error_code: "LOG_CLOSE_FAILED",
          });
          done({ status: "failed", ok: false, remainingQueued: 0, errorCode: "LOG_CLOSE_FAILED" });
        },
      );
  });
}

export async function runWatchdogEntrypoint(deps = {}) {
  const env = deps.env ?? process.env;
  const exit = deps.exit ?? ((code) => { process.exitCode = code; });
  const now = deps.now ?? (() => new Date());
  const loaded = await loadWatchdogMainLogger(env);
  if (loaded.configError !== null) {
    writeSafeWatchdogStderr(env, loaded.configError);
    exit(1);
    return;
  }
  if (loaded.importFailed === true) {
    writeSafeWatchdogStderr(env, {
      event: "watchdog_logging_init_failed",
      error_code: "LOGGING_IMPORT_FAILED",
      message: loaded.importError,
    });
  }
  const logger = loaded.logger;
  let finalized = false;
  let signalReceived = false;
  let forceTimer;
  const finish = async (code, error) => {
    if (finalized) return;
    finalized = true;
    if (error !== undefined) {
      writeSafeWatchdogStderr(env, {
        event: "watchdog_run_error",
        error_code: "RUN_FAILED",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    let finalCode = code;
    if (logger !== null) {
      const logRes = await closeWatchdogLoggerBounded(logger, WATCHDOG_LOG_CLOSE_BUDGET_MS, env);
      if (!logRes.ok && finalCode === 0) {
        finalCode = 1;
      }
    }
    clearTimeout(forceTimer);
    exit(finalCode);
  };
  const onSignal = () => {
    if (signalReceived || finalized) return;
    signalReceived = true;
    writeSafeWatchdogStderr(env, {
      level: "info",
      event: "watchdog_stopping",
      error_code: "SIGNAL_RECEIVED",
    });
    clearTimeout(forceTimer);
    forceTimer = setTimeout(() => {
      void finish(1, new Error("watchdog stop timed out"));
    }, 9_000);
    if (typeof forceTimer.unref === "function") forceTimer.unref();
  };
  (deps.onSignal ?? ((signal, listener) => process.once(signal, listener)))("SIGTERM", onSignal);
  (deps.onSignal ?? ((signal, listener) => process.once(signal, listener)))("SIGINT", onSignal);
  forceTimer = setTimeout(() => {
    void finish(1, new Error("watchdog execution budget exceeded"));
  }, WATCHDOG_RUN_BUDGET_MS);
  if (typeof forceTimer.unref === "function") forceTimer.unref();
  try {
    process.exitCode = 0;
    await main(env, now(), { logger });
    await finish(process.exitCode ?? 0);
  } catch (error) {
    await finish(1, error);
  }
}

if (isDirectRun()) {
  runWatchdogEntrypoint();
}
