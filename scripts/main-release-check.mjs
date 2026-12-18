#!/usr/bin/env node
/**
 * A 主业务服务器发布检查（只读）。
 * 默认 production 模式；--mode=rehearsal 检查预上线状态；--json 输出结构化结果。
 * 输出不包含原始环境变量、数据库连接串或凭据。
 */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const DEFAULT_ITEM_TIMEOUT_MS = 5_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 30_000;
const HEARTBEAT_STALE_MS = 45_000;
const STARTUP_GRACE_MS = 120_000;
const PERIODIC_ALLOWANCE_MS = 610_000;
const WATCHDOG_ALLOWANCE_MS = 15_000;
const CLEANUP_MAX_AGE_MS = 65 * 60_000;
const MIN_PROPAGATES_STOP_TO_VERSION = 236;

export const MAIN_LOG_DIRS = Object.freeze({
  api: "/var/log/football/api",
  worker: "/var/log/football/worker",
  ops: "/var/log/football/ops",
  periodic: "/var/log/football/periodic",
  watchdog: "/var/log/football/watchdog",
});
export const MAIN_SERVICE_ROLES = Object.freeze(["api", "worker", "ops", "periodic", "watchdog"]);

export function parseMainReleaseCheckArgs(argv = process.argv.slice(2)) {
  let mode = "production";
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--mode=production" || arg === "--mode=rehearsal") {
      mode = arg.slice("--mode=".length);
      continue;
    }
    if (arg === "--mode") {
      const next = argv[index + 1];
      if (next === "production" || next === "rehearsal") {
        mode = next;
        index += 1;
        continue;
      }
      throw Object.assign(new Error("invalid --mode value"), { code: "INVALID_ARGUMENTS" });
    }
    throw Object.assign(new Error("unexpected arguments"), { code: "INVALID_ARGUMENTS" });
  }
  return { mode, json };
}

function parseEnvFile(raw) {
  const env = {};
  for (const line of String(raw).split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[match[1]] = value;
  }
  return env;
}

function envValue(env, key, fallback = "") {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function parseTimeMs(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "n/a" || trimmed === "0") return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function errorReason(error, fallback = "unavailable") {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = String(error.code ?? "");
    if (/^EACCES$|^EPERM$/.test(code)) return "permission_denied";
    if (/^ENOENT$/.test(code)) return "not_found";
    if (/^ETIMEDOUT$/.test(code)) return "timeout";
  }
  if (error instanceof Error && /timeout|timed out|abort/i.test(error.message)) return "timeout";
  return fallback;
}

function withCheckTimeout(promiseFactory, timeoutMs, onTimeout) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // ignore cancellation failure
      }
      resolvePromise({ timedOut: true });
    }, Math.max(1, timeoutMs));
    Promise.resolve().then(promiseFactory).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

async function defaultSystemctlState(unit) {
  try {
    const result = await exec("systemctl", ["is-active", unit], { timeout: 4_000 });
    return String(result.stdout ?? "").trim() || "unknown";
  } catch (error) {
    const stdout = typeof error === "object" && error !== null && "stdout" in error ? String(error.stdout ?? "").trim() : "";
    return stdout || "inactive";
  }
}

async function defaultSystemctlEnabled(unit) {
  try {
    const result = await exec("systemctl", ["is-enabled", unit], { timeout: 4_000 });
    return String(result.stdout ?? "").trim() || "unknown";
  } catch (error) {
    const stdout = typeof error === "object" && error !== null && "stdout" in error ? String(error.stdout ?? "").trim() : "";
    if (["enabled", "enabled-runtime", "disabled", "static", "indirect", "masked", "not-found"].includes(stdout)) return stdout;
    const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr ?? "") : "";
    if (/not-found|No such file/i.test(stderr)) return "not-found";
    return "disabled";
  }
}

async function defaultSystemctlProps(unit) {
  const result = await exec("systemctl", ["show", unit, "--no-pager"], { timeout: 4_000, maxBuffer: 1024 * 1024 });
  const props = {};
  for (const line of String(result.stdout ?? "").split("\n")) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    props[line.slice(0, index)] = line.slice(index + 1);
  }
  return props;
}

async function defaultSystemdVersion() {
  const result = await exec("systemctl", ["--version"], { timeout: 4_000 });
  const match = /systemd\s+(\d+)/i.exec(String(result.stdout ?? ""));
  return match === null ? null : match[1];
}

async function defaultFetchHealth({ host, port, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const safeHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const response = await fetch(`http://${safeHost}:${port}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
      redirect: "error",
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, bodyOk: body !== null && typeof body === "object" && body.ok === true };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultReadTextFile(path) {
  return await readFile(path, "utf8");
}

async function defaultReadTail(path, maxBytes = 128 * 1024) {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, maxBytes);
    const offset = Math.max(0, info.size - length);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function defaultStat(path) {
  const info = await stat(path);
  return {
    isDirectory: info.isDirectory(),
    isFile: info.isFile(),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode,
  };
}

async function defaultReadDir(path) {
  return await readdir(path);
}

async function defaultResolveUserIds(user) {
  const [uidResult, gidResult, groupsResult] = await Promise.all([
    exec("id", ["-u", user], { timeout: 3_000 }),
    exec("id", ["-g", user], { timeout: 3_000 }),
    exec("id", ["-G", user], { timeout: 3_000 }),
  ]);
  const uid = Number(String(uidResult.stdout ?? "").trim());
  const gid = Number(String(gidResult.stdout ?? "").trim());
  const groups = String(groupsResult.stdout ?? "").trim().split(/\s+/).map(Number).filter(Number.isFinite);
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) throw new Error("user id resolution failed");
  return { uid, gid, groups };
}

async function defaultPingDatabase({ env, timeoutMs }) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !schema) throw new Error("database env missing");
  const { default: pg } = await import("pg");
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: Math.min(timeoutMs, 4_000),
    query_timeout: Math.min(timeoutMs, 4_000),
  });
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      void client.end().catch(() => undefined);
      reject(new Error("database ping timeout"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  timeout.catch(() => undefined);
  try {
    await client.connect();
    await Promise.race([
      client.query(`SELECT 1 AS ok FROM "${schema.replaceAll('"', '""')}"."ops_process" LIMIT 1`),
      timeout,
    ]);
    return true;
  } finally {
    if (timer !== null) clearTimeout(timer);
    await client.end().catch(() => undefined);
  }
}

async function defaultLoadOpsProcesses({ env, timeoutMs }) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !schema) throw new Error("database env missing");
  const { default: pg } = await import("pg");
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: Math.min(timeoutMs, 4_000),
    query_timeout: Math.min(timeoutMs, 4_000),
  });
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      void client.end().catch(() => undefined);
      reject(new Error("database query timeout"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  timeout.catch(() => undefined);
  try {
    await client.connect();
    const result = await Promise.race([
      client.query(
        `SELECT node, role, instance_id, boot_id, heartbeat_at, next_wake_at, tick_started_at, build
         FROM "${schema.replaceAll('"', '""')}"."ops_process"
         ORDER BY node, role, heartbeat_at DESC`,
      ),
      timeout,
    ]);
    return result.rows;
  } finally {
    if (timer !== null) clearTimeout(timer);
    await client.end().catch(() => undefined);
  }
}

function expectedCollectorNodes(env) {
  const raw = env.FOOTBALL_WATCHDOG_COLLECTOR_NODES;
  if (typeof raw === "string") {
    return [...new Set(
      raw.split(",").map((item) => item.trim().toUpperCase()).filter((item) => item === "B" || item === "C"),
    )];
  }
  const nodes = [];
  if (envValue(env, "COLLECTOR_B_URL").length > 0) nodes.push("B");
  if (envValue(env, "COLLECTOR_C_URL").length > 0) nodes.push("C");
  if (nodes.length > 0) return nodes;
  return ["B", "C"];
}

function hasRwxPermission(info, user) {
  if (user.uid === 0) return true;
  const owner = (info.mode >> 6) & 7;
  const group = (info.mode >> 3) & 7;
  const other = info.mode & 7;
  if (info.uid === user.uid) return (owner & 7) === 7;
  if (info.gid === user.gid || user.groups.includes(info.gid)) return (group & 7) === 7;
  return (other & 7) === 7;
}

function hasReadPermission(info, user) {
  if (user.uid === 0) return true;
  const owner = (info.mode >> 6) & 7;
  const group = (info.mode >> 3) & 7;
  const other = info.mode & 7;
  if (info.uid === user.uid) return (owner & 4) === 4;
  if (info.gid === user.gid || user.groups.includes(info.gid)) return (group & 4) === 4;
  return (other & 4) === 4;
}

export function formatMainReleaseCheckText(result) {
  const lines = result.checks.map((check) =>
    `${check.status} ${check.name} ${check.reason} (${check.duration_ms}ms)`);
  lines.push(`RESULT ${result.result}`);
  return lines.join("\n");
}

export async function runMainReleaseCheck(options = {}) {
  const env = options.env ?? process.env;
  const mode = options.mode ?? "production";
  if (mode !== "production" && mode !== "rehearsal") {
    throw Object.assign(new Error("invalid mode"), { code: "INVALID_ARGUMENTS" });
  }
  const now = options.now ?? (() => new Date());
  const itemTimeoutMs = options.itemTimeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const releaseRoot = options.releaseRoot ?? "/home/neilxu/football/current";
  const unitDir = options.unitDir ?? "/etc/systemd/system";
  const envFiles = options.envFiles ?? [
    join(dirname(releaseRoot), "shared/football.env"),
    "/etc/football/logging.env",
  ];
  const logDirs = options.logDirs ?? MAIN_LOG_DIRS;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const readTail = options.readTail ?? defaultReadTail;
  const statPath = options.statPath ?? defaultStat;
  const readDir = options.readDir ?? defaultReadDir;
  const resolveUserIds = options.resolveUserIds ?? defaultResolveUserIds;
  const systemctlState = options.systemctlState ?? defaultSystemctlState;
  const systemctlEnabled = options.systemctlEnabled ?? defaultSystemctlEnabled;
  const systemctlProps = options.systemctlProps ?? defaultSystemctlProps;
  const systemdVersion = options.systemdVersion ?? defaultSystemdVersion;
  const fetchHealth = options.fetchHealth ?? defaultFetchHealth;
  const pingDatabase = options.pingDatabase ?? defaultPingDatabase;
  const loadOpsProcesses = options.loadOpsProcesses ?? defaultLoadOpsProcesses;
  const deadlineMs = Date.now() + totalTimeoutMs;
  const checks = [];

  const runCheck = async (name, fn) => {
    const startedAt = Date.now();
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      checks.push({ name, status: "FAIL", reason: "total_timeout", duration_ms: 0 });
      return;
    }
    try {
      const outcome = await withCheckTimeout(fn, Math.min(itemTimeoutMs, remaining));
      if (outcome.timedOut) {
        checks.push({ name, status: "FAIL", reason: "timeout", duration_ms: Date.now() - startedAt });
        return;
      }
      const value = outcome.value;
      const status = value.status === "FAIL" || value.status === "PENDING" ? value.status : "PASS";
      checks.push({
        name,
        status,
        reason: typeof value.reason === "string" && value.reason.length > 0 ? value.reason : status.toLowerCase(),
        duration_ms: Date.now() - startedAt,
      });
    } catch (error) {
      checks.push({
        name,
        status: "FAIL",
        reason: errorReason(error, "check_failed"),
        duration_ms: Date.now() - startedAt,
      });
    }
  };

  // 1) 读取实际配置并校验模式与构建号（不修改任何配置，不输出原始值）。
  const fileRawTexts = new Map();
  const configErrors = [];
  let mergedEnv = {};
  for (const file of envFiles) {
    try {
      const raw = await readTextFile(file);
      fileRawTexts.set(file, raw);
      mergedEnv = { ...mergedEnv, ...parseEnvFile(raw) };
    } catch (error) {
      configErrors.push({ file: dirname(dirname(file)) === dirname(releaseRoot) ? basenameSafe(file) : basenameSafe(file), reason: errorReason(error, "config_unreadable") });
    }
  }
  mergedEnv = { ...mergedEnv, ...env };
  const build = envValue(mergedEnv, "FOOTBALL_BUILD");
  const mainMode = envValue(mergedEnv, "FOOTBALL_MAIN_MODE");

  await runCheck("config:env", async () => {
    if (configErrors.length > 0) {
      return { status: "FAIL", reason: `config_unreadable:${configErrors[0].file}:${configErrors[0].reason}` };
    }
    for (const [file, raw] of fileRawTexts) {
      const name = basenameSafe(file);
      if (name === "football.env" && /^\s*FOOTBALL_LOG_LEVEL\s*=/m.test(raw)) {
        return { status: "FAIL", reason: "config_conflict:FOOTBALL_LOG_LEVEL_in_football_env" };
      }
      if (name === "logging.env") {
        const keys = Object.keys(parseEnvFile(raw));
        if (keys.some((key) => key !== "FOOTBALL_LOG_LEVEL")) {
          return { status: "FAIL", reason: "config_conflict:logging_env_extra_keys" };
        }
      }
    }
    if (build.length === 0 || /^replace-with/i.test(build)) {
      return { status: "FAIL", reason: "build_missing" };
    }
    if (mainMode !== "production" && mainMode !== "rehearsal") {
      return { status: "FAIL", reason: "main_mode_invalid" };
    }
    if (mode === "production" && mainMode !== "production") {
      return { status: "FAIL", reason: "main_mode_not_production" };
    }
    if (mode === "rehearsal" && mainMode !== "rehearsal") {
      return { status: "FAIL", reason: "main_mode_not_rehearsal" };
    }
    return { status: "PASS", reason: "config_valid" };
  });

  // 2) 运行单元模板与预期路径检查。
  const unitTexts = new Map();
  let unitReadError = null;
  const unitNames = [
    "football.target",
    "football-api.service",
    "football-worker.service",
    "football-ops.service",
    "football-periodic.service",
    "football-periodic.timer",
    "football-watchdog.service",
    "football-watchdog.timer",
    "football-log-cleanup.service",
    "football-log-cleanup.timer",
  ];
  for (const unit of unitNames) {
    try {
      unitTexts.set(unit, await readTextFile(join(unitDir, unit)));
    } catch (error) {
      unitReadError = { unit, reason: errorReason(error, "unit_unreadable") };
      break;
    }
  }
  await runCheck("units:installed", async () => {
    if (unitReadError !== null) {
      return { status: "FAIL", reason: `unit_unreadable:${unitReadError.unit}:${unitReadError.reason}` };
    }
    const target = unitTexts.get("football.target");
    if (!/\bWants=.*football-api\.service/.test(target) || !/\bWants=.*football-worker\.service/.test(target)
      || !/\bWants=.*football-periodic\.timer/.test(target) || !/\bWants=.*football-ops\.service/.test(target)
      || !/\bWants=.*football-watchdog\.timer/.test(target)) {
      return { status: "FAIL", reason: "unit_target_wants_missing" };
    }
    if (!/\bPropagatesStopTo=.*football-periodic\.service/.test(target) || !/\bPropagatesStopTo=.*football-watchdog\.service/.test(target)) {
      return { status: "FAIL", reason: "unit_stop_propagation_missing" };
    }
    const versionRaw = await systemdVersion();
    const version = Number(versionRaw);
    if (!Number.isFinite(version) || version < MIN_PROPAGATES_STOP_TO_VERSION) {
      return { status: "FAIL", reason: "systemd_stop_propagation_unsupported" };
    }
    const expectedExec = {
      "football-api.service": `${releaseRoot}/dist/gateway/http.js`,
      "football-worker.service": `${releaseRoot}/dist/jobs/worker.js`,
      "football-ops.service": `${releaseRoot}/dist/ops/main.js`,
      "football-periodic.service": `${releaseRoot}/dist/jobs/tick.js --mode=periodic`,
      "football-watchdog.service": `${releaseRoot}/scripts/ops-watchdog.mjs`,
    };
    const expectedTimeout = {
      "football-api.service": "TimeoutStopSec=30",
      "football-worker.service": "TimeoutStopSec=20",
      "football-ops.service": "TimeoutStopSec=30",
      "football-periodic.service": "TimeoutStopSec=120",
      "football-watchdog.service": "TimeoutStopSec=10",
    };
    const roles = {
      "football-api.service": "api",
      "football-worker.service": "worker",
      "football-ops.service": "ops",
      "football-periodic.service": "periodic",
      "football-watchdog.service": "watchdog",
    };
    for (const unit of Object.keys(expectedExec)) {
      const text = unitTexts.get(unit);
      if (!text.includes(`ExecStart=/usr/bin/node ${expectedExec[unit]}`)) {
        return { status: "FAIL", reason: `unit_execstart_mismatch:${unit}` };
      }
      if (!text.includes(`Environment=FOOTBALL_LOG_SERVICE=${roles[unit]}`)) {
        return { status: "FAIL", reason: `unit_log_service_missing:${unit}` };
      }
      if (!text.includes(expectedTimeout[unit])) {
        return { status: "FAIL", reason: `unit_timeout_mismatch:${unit}` };
      }
      if (!/EnvironmentFile=.*football\.env[\s\S]*EnvironmentFile=.*logging\.env/.test(text)) {
        return { status: "FAIL", reason: `unit_envfile_order_invalid:${unit}` };
      }
      if (!text.includes(`LogsDirectory=football/${roles[unit]}`) || !text.includes("LogsDirectoryMode=0750") || !text.includes("UMask=0027")) {
        return { status: "FAIL", reason: `unit_logsdir_missing:${unit}` };
      }
      if (/^\[Install\]/m.test(text)) {
        return { status: "FAIL", reason: `unit_independent_install_present:${unit}` };
      }
    }
    for (const unit of ["football-api.service", "football-worker.service", "football-ops.service", "football-periodic.timer", "football-watchdog.timer"]) {
      if (!/^PartOf=football\.target/m.test(unitTexts.get(unit))) {
        return { status: "FAIL", reason: `unit_partof_missing:${unit}` };
      }
    }
    for (const unit of ["football-periodic.service", "football-watchdog.service"]) {
      const text = unitTexts.get(unit);
      if (!/^Requisite=football\.target/m.test(text) || !/^After=.*football\.target/m.test(text) || /^PartOf=football\.target/m.test(text)) {
        return { status: "FAIL", reason: `unit_oneshot_dependency_invalid:${unit}` };
      }
      if (!text.includes("ExecCondition=/usr/bin/node /home/neilxu/football/current/scripts/main-mode-check.mjs")
        && !text.includes(`ExecCondition=/usr/bin/node ${releaseRoot}/scripts/main-mode-check.mjs`)) {
        return { status: "FAIL", reason: `unit_mode_check_missing:${unit}` };
      }
    }
    if (!/^PartOf=football\.target/m.test(unitTexts.get("football-worker.service"))) {
      return { status: "FAIL", reason: "unit_partof_missing:football-worker.service" };
    }
    const cleanupService = unitTexts.get("football-log-cleanup.service");
    const cleanupTimer = unitTexts.get("football-log-cleanup.timer");
    if (!cleanupService.includes(`ExecStart=/usr/bin/node ${releaseRoot}/dist/ops/log-cleanup.js --scope=main`)) {
      return { status: "FAIL", reason: "unit_cleanup_execstart_mismatch" };
    }
    for (const role of MAIN_SERVICE_ROLES) {
      if (!cleanupService.includes(`football/${role}`)) {
        return { status: "FAIL", reason: `unit_cleanup_logsdir_missing:${role}` };
      }
    }
    if (!/OnCalendar=hourly/.test(cleanupTimer) || !/Persistent=true/.test(cleanupTimer) || !/AccuracySec=1min/.test(cleanupTimer)
      || !/WantedBy=timers\.target/.test(cleanupTimer)) {
      return { status: "FAIL", reason: "unit_cleanup_timer_invalid" };
    }
    return { status: "PASS", reason: "units_valid" };
  });

  // 3) systemd 运行状态与自启。
  const propsCache = new Map();
  const getProps = async (unit) => {
    if (!propsCache.has(unit)) {
      propsCache.set(unit, Promise.resolve().then(() => systemctlProps(unit)).catch(() => ({})));
    }
    return await propsCache.get(unit);
  };
  const getInvocationId = async (unit) => {
    if (typeof options.systemctlInvocationId === "function") {
      const value = await options.systemctlInvocationId(unit);
      return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
    }
    const props = await getProps(unit);
    const value = typeof props.InvocationID === "string" ? props.InvocationID.trim() : "";
    return value.length > 0 ? value : null;
  };
  const getStartTime = async (unit) => {
    if (typeof options.systemctlStartTime === "function") {
      const value = await options.systemctlStartTime(unit);
      if (value instanceof Date) return value.getTime();
      return parseTimeMs(typeof value === "string" ? value : null);
    }
    const props = await getProps(unit);
    return parseTimeMs(props.ActiveEnterTimestamp) ?? parseTimeMs(props.ExecMainStartTimestamp);
  };
  const stateCheck = async (name, unit, expectedState, expectedReason) => {
    await runCheck(`systemd:${name}`, async () => {
      const state = String(await systemctlState(unit)).trim();
      return state === expectedState
        ? { status: "PASS", reason: `state=${state}` }
        : { status: "FAIL", reason: expectedReason ?? `state=${state}` };
    });
  };
  const enabledCheck = async (name, unit, expectedEnabled, expectedReason) => {
    await runCheck(`systemd:${name}:enabled`, async () => {
      const state = String(await systemctlEnabled(unit)).trim();
      return state === expectedEnabled
        ? { status: "PASS", reason: `enabled=${state}` }
        : { status: "FAIL", reason: expectedReason ?? `enabled=${state}` };
    });
  };

  // 子服务/业务 timer 不得保留独立开机挂载（历史链接残留）。两种模式均检查。
  for (const unit of [
    "football-api.service",
    "football-worker.service",
    "football-ops.service",
    "football-periodic.service",
    "football-periodic.timer",
    "football-watchdog.service",
    "football-watchdog.timer",
  ]) {
    await runCheck(`systemd:${unit}:independent_boot`, async () => {
      const state = String(await systemctlEnabled(unit)).trim();
      return state === "enabled" || state === "enabled-runtime"
        ? { status: "FAIL", reason: "independent_boot_link_present" }
        : { status: "PASS", reason: `enabled=${state || "not-enabled"}` };
    });
  }

  if (mode === "production") {
    await stateCheck("football.target", "football.target", "active");
    await enabledCheck("football.target", "football.target", "enabled");
    for (const service of ["football-api.service", "football-worker.service", "football-ops.service"]) {
      await stateCheck(service, service, "active");
    }
    for (const timer of ["football-periodic.timer", "football-watchdog.timer", "football-log-cleanup.timer"]) {
      await stateCheck(timer, timer, "active");
    }
    await enabledCheck("football-log-cleanup.timer", "football-log-cleanup.timer", "enabled");
    await stateCheck("football-jobs.timer", "football-jobs.timer", "inactive", "legacy_timer_active");
    await enabledCheck("football-jobs.timer", "football-jobs.timer", "disabled", "legacy_timer_enabled");
  } else {
    await stateCheck("football.target", "football.target", "inactive", "rehearsal_target_active");
    await enabledCheck("football.target", "football.target", "disabled", "rehearsal_target_enabled");
    await stateCheck("football-api.service", "football-api.service", "active");
    await stateCheck("football-ops.service", "football-ops.service", "active");
    await stateCheck("football-worker.service", "football-worker.service", "inactive", "rehearsal_worker_active");
    await stateCheck("football-periodic.timer", "football-periodic.timer", "inactive", "rehearsal_periodic_timer_active");
    await enabledCheck("football-periodic.timer", "football-periodic.timer", "disabled", "rehearsal_periodic_timer_enabled");
    await stateCheck("football-watchdog.timer", "football-watchdog.timer", "inactive", "rehearsal_watchdog_timer_active");
    await enabledCheck("football-watchdog.timer", "football-watchdog.timer", "disabled", "rehearsal_watchdog_timer_enabled");
    await stateCheck("football-periodic.service", "football-periodic.service", "inactive", "rehearsal_periodic_running");
    await stateCheck("football-watchdog.service", "football-watchdog.service", "inactive", "rehearsal_watchdog_running");
    await stateCheck("football-jobs.timer", "football-jobs.timer", "inactive", "legacy_timer_active");
    await enabledCheck("football-jobs.timer", "football-jobs.timer", "disabled", "legacy_timer_enabled");
    await stateCheck("football-log-cleanup.timer", "football-log-cleanup.timer", "active");
    await enabledCheck("football-log-cleanup.timer", "football-log-cleanup.timer", "enabled");
  }

  // 4) HTTP /health（实际监听配置，缺省 127.0.0.1:8787）。
  await runCheck("api:health", async () => {
    const host = envValue(mergedEnv, "FOOTBALL_GATEWAY_HOST", "127.0.0.1");
    if (host !== "localhost" && !/^[0-9a-fA-F:.]+$/.test(host)) {
      return { status: "FAIL", reason: "listen_host_invalid" };
    }
    try {
      const health = await fetchHealth({ host, port: 8787, timeoutMs: 4_000 });
      const ok = health.status === 200 && (health.bodyOk === true || health.ok === true || health.body?.ok === true);
      return ok ? { status: "PASS", reason: "health_ok" } : { status: "FAIL", reason: `health_status=${health.status}` };
    } catch (error) {
      return { status: "FAIL", reason: `health_${errorReason(error, "unreachable")}` };
    }
  });

  // 5) 数据库与心跳。
  if (mode === "rehearsal") {
    await runCheck("db:rehearsal", async () => {
      try {
        await pingDatabase({ env: mergedEnv, timeoutMs: 4_000 });
        return { status: "PASS", reason: "db_available" };
      } catch (error) {
        return { status: "FAIL", reason: `db_${errorReason(error, "unavailable")}` };
      }
    });
  } else {
    let rowsCache = null;
    let rowsError = null;
    const loadRows = async () => {
      if (rowsCache !== null) return rowsCache;
      if (rowsError !== null) throw rowsError;
      try {
        rowsCache = await loadOpsProcesses({ env: mergedEnv, timeoutMs: 4_000 });
        return rowsCache;
      } catch (error) {
        rowsError = error;
        throw error;
      }
    };
    const residentRoles = ["api", "worker", "ops"];
    const invocationByRole = new Map();
    for (const role of residentRoles) {
      const unit = `football-${role}.service`;
      invocationByRole.set(role, await getInvocationId(unit));
    }
    for (const role of residentRoles) {
      await runCheck(`heartbeat:${role}`, async () => {
        const unit = `football-${role}.service`;
        const invocationId = invocationByRole.get(role);
        if (!invocationId) return { status: "FAIL", reason: "invocation_id_missing" };
        const startMs = await getStartTime(unit);
        if (startMs === null) return { status: "FAIL", reason: "start_time_unavailable" };
        const nowMs = now().getTime();
        let rows;
        try {
          rows = await loadRows();
        } catch (error) {
          return { status: "FAIL", reason: `db_${errorReason(error, "unavailable")}` };
        }
        const row = rows.find((item) => item.node === "A" && item.role === role
          && String(item.instance_id ?? "") === invocationId
          && String(item.build ?? "") === build);
        if (row === undefined) {
          return nowMs - startMs <= STARTUP_GRACE_MS
            ? { status: "PENDING", reason: "first_heartbeat_pending" }
            : { status: "FAIL", reason: "heartbeat_missing" };
        }
        const hb = Date.parse(String(row.heartbeat_at ?? ""));
        if (!Number.isFinite(hb) || nowMs - hb >= HEARTBEAT_STALE_MS) {
          return { status: "FAIL", reason: "heartbeat_stale" };
        }
        if (role === "worker" || role === "ops") {
          const wakeRaw = row.next_wake_at;
          const wakeMs = wakeRaw instanceof Date ? wakeRaw.getTime() : Date.parse(String(wakeRaw ?? ""));
          if (!Number.isFinite(wakeMs)) {
            return nowMs - startMs <= STARTUP_GRACE_MS
              ? { status: "PENDING", reason: "next_wake_pending" }
              : { status: "FAIL", reason: "next_wake_missing" };
          }
        }
        return { status: "PASS", reason: "heartbeat_ok" };
      });
    }
    const collectorNodes = expectedCollectorNodes(mergedEnv);
    for (const node of collectorNodes) {
      await runCheck(`collector:${node}`, async () => {
        let rows;
        try {
          rows = await loadRows();
        } catch (error) {
          return { status: "FAIL", reason: `db_${errorReason(error, "unavailable")}` };
        }
        const row = rows.find((item) => item.node === node && item.role === "collector" && String(item.build ?? "") === build)
          ?? rows.find((item) => item.node === node && item.role === "collector");
        if (row === undefined) return { status: "FAIL", reason: "collector_degraded:missing" };
        const hb = Date.parse(String(row.heartbeat_at ?? ""));
        if (!Number.isFinite(hb) || now().getTime() - hb >= HEARTBEAT_STALE_MS) {
          return { status: "FAIL", reason: "collector_degraded:stale" };
        }
        return { status: "PASS", reason: "collector_ok" };
      });
    }

    // 周期任务 timer/service。
    await runCheck("schedule:football-periodic", async () => {
      const timerProps = await getProps("football-periodic.timer");
      const serviceProps = await getProps("football-periodic.service");
      const verdict = evaluateOneshotSchedule(timerProps, serviceProps, now().getTime(), PERIODIC_ALLOWANCE_MS);
      if (verdict.status !== "PASS") return verdict;
      const invocationId = typeof serviceProps.InvocationID === "string" ? serviceProps.InvocationID.trim() : "";
      if (invocationId.length > 0) {
        let rows;
        try {
          rows = await loadRows();
        } catch (error) {
          return { status: "FAIL", reason: `db_${errorReason(error, "unavailable")}` };
        }
        const row = rows.find((item) => item.node === "A" && item.role === "periodic"
          && String(item.instance_id ?? "") === invocationId && String(item.build ?? "") === build);
        if (row === undefined) return { status: "FAIL", reason: "periodic_heartbeat_missing" };
        const wakeMs = row.next_wake_at instanceof Date ? row.next_wake_at.getTime() : Date.parse(String(row.next_wake_at ?? ""));
        const tickStarted = row.tick_started_at;
        const sleeping = Number.isFinite(wakeMs) && wakeMs > now().getTime() && (tickStarted === null || tickStarted === undefined);
        if (!sleeping) {
          const hb = Date.parse(String(row.heartbeat_at ?? ""));
          if (!Number.isFinite(hb) || now().getTime() - hb >= HEARTBEAT_STALE_MS) {
            return { status: "FAIL", reason: tickStarted !== null && tickStarted !== undefined ? "periodic_tick_stale" : "heartbeat_stale" };
          }
        }
      }
      return verdict;
    });
  }

  if (mode === "production") {
    await runCheck("schedule:football-watchdog", async () => {
      const timerProps = await getProps("football-watchdog.timer");
      const serviceProps = await getProps("football-watchdog.service");
      return evaluateOneshotSchedule(timerProps, serviceProps, now().getTime(), WATCHDOG_ALLOWANCE_MS);
    });
  }

  // 独立清理 timer 最近成功执行。
  await runCheck("cleanup:recent_success", async () => {
    const serviceProps = await getProps("football-log-cleanup.service");
    const result = typeof serviceProps.Result === "string" ? serviceProps.Result.trim() : "";
    const exitStatus = Number(serviceProps.ExecMainStatus);
    const completedMs = parseTimeMs(serviceProps.ExecMainExitTimestamp) ?? parseTimeMs(serviceProps.ExecMainExitTimestampRealtime);
    if (result !== "success" || !Number.isFinite(exitStatus) || exitStatus !== 0 || completedMs === null) {
      return { status: "FAIL", reason: "cleanup_not_executed" };
    }
    const age = now().getTime() - completedMs;
    if (age > CLEANUP_MAX_AGE_MS) return { status: "FAIL", reason: "cleanup_stale" };
    if (age < -60_000) return { status: "FAIL", reason: "cleanup_timestamp_invalid" };
    return { status: "PASS", reason: "cleanup_recent_success" };
  });

  // 6) 日志目录权限、运行用户与当前构建证据。
  const runUser = options.runUser ?? envValue(mergedEnv, "FOOTBALL_RUN_USER", "neilxu");
  let userIds = null;
  let userIdsError = null;
  try {
    userIds = options.userIds ?? await resolveUserIds(runUser);
  } catch (error) {
    userIdsError = errorReason(error, "user_unresolved");
  }
  const statCache = new Map();
  await runCheck("logs:permissions", async () => {
    if (userIdsError !== null) return { status: "FAIL", reason: `run_user_${userIdsError}` };
    if (userIds === null) return { status: "FAIL", reason: "run_user_unresolved" };
    for (const role of MAIN_SERVICE_ROLES) {
      const dir = logDirs[role];
      let info;
      try {
        info = await statPath(dir);
      } catch (error) {
        return { status: "FAIL", reason: `log_dir_unreadable:${role}:${errorReason(error, "unavailable")}` };
      }
      statCache.set(dir, info);
      if (!info.isDirectory) return { status: "FAIL", reason: `log_dir_not_directory:${role}` };
      if (!hasRwxPermission(info, userIds)) return { status: "FAIL", reason: `log_dir_not_writable:${role}` };
    }
    return { status: "PASS", reason: "log_dirs_writable" };
  });

  const evidenceRoles = mode === "rehearsal" ? ["api", "ops"] : ["api", "worker", "ops", "periodic"];
  for (const role of evidenceRoles) {
    await runCheck(`logs:evidence:${role}`, async () => {
      const dir = logDirs[role];
      let names;
      try {
        names = await readDir(dir);
      } catch (error) {
        return { status: "FAIL", reason: `log_evidence_unreadable:${errorReason(error, "unavailable")}` };
      }
      const prefix = `football-${role}_`;
      const candidates = names
        .filter((name) => name.startsWith(prefix) && (name.endsWith(".log") || name.includes("_end-")))
        .filter((name) => /^football-[a-z]+_\d{8}T\d{9}Z_\d{6}(?:_end-\d{8}T\d{9}Z)?\.log$/.test(name))
        .sort()
        .reverse()
        .slice(0, 4);
      for (const name of candidates) {
        const path = join(dir, name);
        if (userIds !== null && typeof statPath === "function") {
          try {
            const info = await statPath(path);
            if (!hasReadPermission(info, userIds)) {
              return { status: "FAIL", reason: "log_evidence_permission:permission_denied" };
            }
          } catch (error) {
            return { status: "FAIL", reason: `log_evidence_permission:${errorReason(error, "unreadable")}` };
          }
        }
        let tail;
        try {
          tail = await readTail(path, 128 * 1024);
        } catch (error) {
          return { status: "FAIL", reason: `log_evidence_permission:${errorReason(error, "unreadable")}` };
        }
        for (const line of tail.split("\n")) {
          if (line.trim().length === 0) continue;
          try {
            const record = JSON.parse(line);
            if (record !== null && typeof record === "object"
              && record.service === prefix.slice(0, -1)
              && record.build === build) {
              return { status: "PASS", reason: "build_evidence_found" };
            }
          } catch {
            // partial first line or residual record: ignore
          }
        }
      }
      return { status: "FAIL", reason: "build_evidence_missing" };
    });
  }

  const hasFail = checks.some((check) => check.status === "FAIL");
  const hasPending = checks.some((check) => check.status === "PENDING");
  const result = hasFail ? "FAIL" : hasPending ? "PENDING" : "PASS";
  return { mode, result, checks };
}

function evaluateOneshotSchedule(timerProps, serviceProps, nowMs, allowanceMs) {
  const activeSince = parseTimeMs(timerProps.ActiveEnterTimestamp)
    ?? parseTimeMs(timerProps.ActivatedTimestamp)
    ?? parseTimeMs(timerProps.UnitFileStateChangeTimestamp);
  const nextDue = parseTimeMs(timerProps.NextElapseUSecRealtime)
    ?? parseTimeMs(timerProps.NextElapse);
  const lastTrigger = parseTimeMs(timerProps.LastTriggerUSec)
    ?? parseTimeMs(timerProps.LastTrigger);
  const result = typeof serviceProps.Result === "string" ? serviceProps.Result.trim() : "";
  const exitStatus = serviceProps.ExecMainStatus === undefined || serviceProps.ExecMainStatus === ""
    ? null
    : Number(serviceProps.ExecMainStatus);
  const exitAt = parseTimeMs(serviceProps.ExecMainExitTimestamp);
  const startedAt = parseTimeMs(serviceProps.ExecMainStartTimestamp);
  const serviceActive = typeof serviceProps.ActiveState === "string" ? serviceProps.ActiveState.trim() : "";
  if (serviceActive === "failed" || (result !== "" && result !== "success" && (activeSince === null || exitAt === null || exitAt >= activeSince - 1_000))) {
    return { status: "FAIL", reason: "exec_failed" };
  }
  if (exitStatus !== null && Number.isFinite(exitStatus) && exitStatus !== 0 && (activeSince === null || exitAt === null || exitAt >= activeSince - 1_000)) {
    return { status: "FAIL", reason: "exec_nonzero" };
  }
  if (nextDue === null) {
    return { status: "FAIL", reason: "next_elapse_unavailable" };
  }
  if (nowMs > nextDue + allowanceMs) {
    const runSinceEnabled = exitAt !== null && (activeSince === null || exitAt >= activeSince - 1_000);
    return { status: "FAIL", reason: runSinceEnabled ? "timer_overdue" : "first_execution_overdue" };
  }
  const runningStartedAt = startedAt !== null && (activeSince === null || startedAt >= activeSince - 1_000)
    ? startedAt
    : startedAt;
  const hasCompletion = exitAt !== null && (activeSince === null || exitAt >= activeSince - 1_000)
    && result === "success" && (exitStatus === null || exitStatus === 0);
  if (hasCompletion) {
    if (lastTrigger !== null && lastTrigger > exitAt + 5_000) {
      if (nowMs - lastTrigger <= allowanceMs) return { status: "PENDING", reason: "execution_pending" };
      return { status: "FAIL", reason: "execution_timeout" };
    }
    return { status: "PASS", reason: "last_execution_success" };
  }
  if (runningStartedAt !== null && (activeSince === null || runningStartedAt >= activeSince - 1_000)) {
    if (nowMs - runningStartedAt > allowanceMs) return { status: "FAIL", reason: "execution_timeout" };
    return { status: "PENDING", reason: "first_execution_pending" };
  }
  if (serviceActive === "activating") return { status: "PENDING", reason: "execution_pending" };
  if (lastTrigger !== null && nowMs - lastTrigger > allowanceMs) return { status: "FAIL", reason: "execution_timeout" };
  return { status: "PENDING", reason: "first_execution_pending" };
}

function basenameSafe(path) {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

export async function main(argv = process.argv.slice(2), options = {}, stdout = process.stdout, stderr = process.stderr) {
  let parsed;
  try {
    parsed = parseMainReleaseCheckArgs(argv);
  } catch {
    stderr.write(`${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      service: "football-main-release-check",
      event: "main_release_check_error",
      error_code: "INVALID_ARGUMENTS",
    })}\n`);
    return 2;
  }
  const result = await runMainReleaseCheck({ ...options, mode: parsed.mode });
  if (parsed.json) {
    stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    stdout.write(`${formatMainReleaseCheckText(result)}\n`);
  }
  return result.result === "PASS" ? 0 : result.result === "PENDING" ? 3 : 1;
}

function isMainEntry(metaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || argv1.trim().length === 0) return false;
  let modulePath;
  let entryPath;
  try {
    modulePath = realpathSync(fileURLToPath(metaUrl));
    entryPath = realpathSync(resolve(argv1));
  } catch {
    return false;
  }
  return modulePath === entryPath;
}

if (isMainEntry(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      service: "football-main-release-check",
      event: "main_release_check_error",
      error_code: "CHECK_FAILED",
      message: error instanceof Error ? error.message.slice(0, 128) : "check failed",
    })}\n`);
    process.exitCode = 1;
  });
}
