#!/usr/bin/env node
/**
 * A 主业务服务器发布检查（只读）。
 * 默认 production 模式；--mode=rehearsal 检查预上线状态；--json 输出结构化结果。
 * 输出不包含原始环境变量、数据库连接串或凭据。
 */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { evaluateOneshotSchedule, parseSystemdTimeMs } from "./periodic-schedule.mjs";

const exec = promisify(execFile);
const DEFAULT_RELEASE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ITEM_TIMEOUT_MS = 5_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 30_000;
const HEARTBEAT_STALE_MS = 45_000;
const STARTUP_GRACE_MS = 120_000;
const PERIODIC_ALLOWANCE_MS = 610_000;
const WATCHDOG_ALLOWANCE_MS = 15_000;
const CLEANUP_MAX_AGE_MS = 65 * 60_000;
const MIN_PROPAGATES_STOP_TO_VERSION = 236;
const DEFAULT_REHEARSAL_DB_FILE = "/etc/football/rehearsal-db.json";
const DEFAULT_PERIODIC_STATE_FILE = "/var/lib/football-periodic/last-success.json";
const EVIDENCE_FILENAME = ".last-log-evidence.json";
const EXPECTED_EVIDENCE_EVENTS = Object.freeze({
  api: "api_started",
  worker: "jobs_worker_started",
  ops: "ops_started",
  periodic: "periodic_completed",
});
const DEFAULT_BOOT_LINK_DIRS = Object.freeze([
  "/etc/systemd/system/multi-user.target.wants",
  "/etc/systemd/system/timers.target.wants",
  "/run/systemd/system/multi-user.target.wants",
  "/run/systemd/system/timers.target.wants",
]);
const VALID_ACTIVE_STATES = new Set([
  "active",
  "reloading",
  "inactive",
  "failed",
  "activating",
  "deactivating",
  "maintenance",
  "refreshing",
]);
const VALID_ENABLED_STATES = new Set([
  "enabled",
  "enabled-runtime",
  "linked",
  "linked-runtime",
  "alias",
  "masked",
  "masked-runtime",
  "static",
  "indirect",
  "disabled",
  "generated",
  "transient",
  "bad",
  "not-found",
]);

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

function parseEnvFileStrict(raw, fileLabel = "env") {
  const env = {};
  const lines = String(raw).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (match === null) {
      throw Object.assign(new Error(`invalid env line in ${fileLabel}`), { code: "CONFIG_PARSE_ERROR", fileLabel });
    }
    let value = match[2].trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      if (value.length < 2 || !value.endsWith(quote)) {
        throw Object.assign(new Error(`unclosed quote in ${fileLabel}`), { code: "CONFIG_PARSE_ERROR", fileLabel });
      }
      value = value.slice(1, -1);
    }
    env[match[1]] = value;
  }
  return env;
}

function splitShellWords(raw) {
  const words = [];
  let current = "";
  let quote = null;
  let escaping = false;
  let hasToken = false;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        words.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaping || quote !== null) {
    throw Object.assign(new Error("unterminated token"), { code: "CONFIG_PARSE_ERROR" });
  }
  if (hasToken) words.push(current);
  return words;
}

function parseEnvironmentAssignments(raw) {
  const vars = {};
  for (const token of splitShellWords(raw)) {
    const eqIndex = token.indexOf("=");
    if (eqIndex <= 0) {
      throw Object.assign(new Error("invalid unit Environment assignment"), { code: "CONFIG_PARSE_ERROR" });
    }
    const key = token.slice(0, eqIndex);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw Object.assign(new Error("invalid unit Environment key"), { code: "CONFIG_PARSE_ERROR" });
    }
    vars[key] = token.slice(eqIndex + 1);
  }
  return vars;
}

function parseSystemdUnitFiles(texts) {
  const unit = {
    wants: [],
    partOf: [],
    requisite: [],
    after: [],
    propagatesStopTo: [],
  };
  const service = {
    type: "",
    user: "",
    workingDirectory: "",
    execStart: [],
    execCondition: [],
    envOps: [],
    environmentFiles: [],
    protectHome: "",
    protectSystem: "",
    logsDirectory: [],
    logsDirectoryMode: "",
    uMask: "",
    timeoutStopSec: "",
    noNewPrivileges: "",
    privateTmp: "",
  };
  const timer = {
    onCalendar: "",
    persistent: "",
    accuracySec: "",
    unit: "",
  };
  const install = {
    wantedBy: [],
    requiredBy: [],
  };

  for (const text of texts) {
    const rawLines = String(text).split(/\r?\n/);
    const logicalLines = [];
    for (let index = 0; index < rawLines.length; index += 1) {
      let line = rawLines[index];
      const trimmedHead = line.trimStart();
      if (trimmedHead.startsWith("#") || trimmedHead.startsWith(";")) continue;
      while (line.endsWith("\\") && index + 1 < rawLines.length) {
        index += 1;
        const next = rawLines[index].trimStart();
        if (next.startsWith("#") || next.startsWith(";")) continue;
        line = `${line.slice(0, -1)} ${next}`;
      }
      logicalLines.push(line);
    }

    let section = "";
    for (const rawLine of logicalLines) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      if (line.startsWith("[") && line.endsWith("]")) {
        section = line.slice(1, -1).trim();
        continue;
      }
      const eqIndex = line.indexOf("=");
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim();
      const value = line.slice(eqIndex + 1).trim();

      if (section === "Unit") {
        if (key === "Wants") unit.wants.push(...value.split(/\s+/).filter(Boolean));
        else if (key === "PartOf") {
          if (value === "") unit.partOf.length = 0;
          else unit.partOf.push(...value.split(/\s+/).filter(Boolean));
        } else if (key === "Requisite") {
          if (value === "") unit.requisite.length = 0;
          else unit.requisite.push(...value.split(/\s+/).filter(Boolean));
        } else if (key === "After") {
          if (value === "") unit.after.length = 0;
          else unit.after.push(...value.split(/\s+/).filter(Boolean));
        } else if (key === "PropagatesStopTo") {
          if (value === "") unit.propagatesStopTo.length = 0;
          else unit.propagatesStopTo.push(...value.split(/\s+/).filter(Boolean));
        }
      } else if (section === "Service") {
        if (key === "Type") service.type = value;
        else if (key === "User") service.user = value;
        else if (key === "WorkingDirectory") service.workingDirectory = value;
        else if (key === "ExecStart") {
          if (value === "") service.execStart.length = 0;
          else service.execStart.push(value);
        } else if (key === "ExecCondition") {
          if (value === "") service.execCondition.length = 0;
          else service.execCondition.push(value);
        } else if (key === "Environment") {
          if (value === "") {
            service.envOps = service.envOps.filter((op) => op.kind !== "env");
          } else {
            service.envOps.push({ kind: "env", vars: parseEnvironmentAssignments(value) });
          }
        } else if (key === "EnvironmentFile") {
          if (value === "") {
            service.environmentFiles.length = 0;
            service.envOps = service.envOps.filter((op) => op.kind !== "file");
          } else {
            const optional = value.startsWith("-");
            const filePath = optional ? value.slice(1).trim() : value;
            if (filePath.length > 0) {
              const entry = { kind: "file", path: filePath, optional };
              service.environmentFiles.push(entry);
              service.envOps.push(entry);
            }
          }
        } else if (key === "ProtectHome") service.protectHome = value;
        else if (key === "ProtectSystem") service.protectSystem = value;
        else if (key === "LogsDirectory") {
          if (value === "") service.logsDirectory.length = 0;
          else service.logsDirectory.push(...value.split(/\s+/).filter(Boolean));
        } else if (key === "LogsDirectoryMode") service.logsDirectoryMode = value;
        else if (key === "UMask") service.uMask = value;
        else if (key === "TimeoutStopSec") service.timeoutStopSec = value;
        else if (key === "NoNewPrivileges") service.noNewPrivileges = value;
        else if (key === "PrivateTmp") service.privateTmp = value;
      } else if (section === "Timer") {
        if (key === "OnCalendar") timer.onCalendar = value;
        else if (key === "Persistent") timer.persistent = value;
        else if (key === "AccuracySec") timer.accuracySec = value;
        else if (key === "Unit") timer.unit = value;
      } else if (section === "Install") {
        if (key === "WantedBy") {
          if (value === "") install.wantedBy.length = 0;
          else install.wantedBy.push(...value.split(/\s+/).filter(Boolean));
        } else if (key === "RequiredBy") {
          if (value === "") install.requiredBy.length = 0;
          else install.requiredBy.push(...value.split(/\s+/).filter(Boolean));
        }
      }
    }
  }

  return { unit, service, timer, install };
}

function parseExecCommand(raw) {
  const words = splitShellWords(raw.trim());
  if (words.length === 0) return { prefixFlags: "", executable: "", args: [] };
  const head = words[0];
  const flagMatch = /^([@\-:+!]+)(.+)$/.exec(head);
  const prefixFlags = flagMatch ? flagMatch[1] : "";
  const executable = flagMatch ? flagMatch[2] : head;
  return { prefixFlags, executable, args: words.slice(1) };
}

function splitDropInPaths(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  return raw.trim().split(/\s+/).filter(Boolean);
}

function envValue(env, key, fallback = "") {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function parseTimeMs(value) {
  return parseSystemdTimeMs(value);
}

function errorReason(error, fallback = "unavailable") {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = String(error.code ?? "");
    if (/^EACCES$|^EPERM$/.test(code)) return "permission_denied";
    if (/^ENOENT$/.test(code)) return "not_found";
    if (/^ETIMEDOUT$/.test(code)) return "timeout";
    if (code === "TOTAL_TIMEOUT") return "total_timeout";
    if (code === "ABORT_ERR") return "timeout";
    if (code === "COMMAND_NOT_FOUND") return "systemctl_unavailable";
    if (code === "CONFIG_PARSE_ERROR") return "config_parse_error";
  }
  if (error instanceof Error && /total_timeout/i.test(error.message)) return "total_timeout";
  if (error instanceof Error && /timeout|timed out|abort/i.test(error.message)) return "timeout";
  return fallback;
}

function classifySystemctlError(error) {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code ?? "") : "";
  const killed = typeof error === "object" && error !== null && "killed" in error && Boolean(error.killed);
  const signal = typeof error === "object" && error !== null && "signal" in error && error.signal !== null && error.signal !== undefined;
  const stderr = typeof error === "object" && error !== null && "stderr" in error ? String(error.stderr ?? "") : "";
  if (killed || signal || code === "ETIMEDOUT") {
    throw Object.assign(new Error("systemctl query timeout"), { code: "ETIMEDOUT" });
  }
  if (/permission|access denied|not authorized|interactive authentication|failed to connect to bus|dbus/i.test(stderr) || code === "EACCES" || code === "EPERM") {
    throw Object.assign(new Error("systemctl access denied"), { code: "EACCES" });
  }
  if (code === "ENOENT" && stderr.trim().length === 0) {
    throw Object.assign(new Error("systemctl binary missing"), { code: "COMMAND_NOT_FOUND" });
  }
  return {
    stdout: typeof error === "object" && error !== null && "stdout" in error ? String(error.stdout ?? "").trim() : "",
    stderr,
  };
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

async function defaultSystemctlState(unit, { timeoutMs = 4_000, signal } = {}) {
  try {
    const result = await exec("systemctl", ["is-active", unit], { timeout: timeoutMs, signal });
    const state = String(result.stdout ?? "").trim();
    if (!VALID_ACTIVE_STATES.has(state)) {
      throw Object.assign(new Error(`unexpected is-active state for ${unit}`), { code: "SYSTEMCTL_INVALID" });
    }
    return state;
  } catch (error) {
    const { stdout } = classifySystemctlError(error);
    if (!VALID_ACTIVE_STATES.has(stdout)) {
      throw Object.assign(new Error(`systemctl is-active failed for ${unit}`), { code: "SYSTEMCTL_FAILED" });
    }
    return stdout;
  }
}

async function defaultSystemctlEnabled(unit, { timeoutMs = 4_000, signal } = {}) {
  try {
    const result = await exec("systemctl", ["is-enabled", unit], { timeout: timeoutMs, signal });
    const state = String(result.stdout ?? "").trim();
    if (!VALID_ENABLED_STATES.has(state)) {
      throw Object.assign(new Error(`unexpected is-enabled state for ${unit}`), { code: "SYSTEMCTL_INVALID" });
    }
    return state;
  } catch (error) {
    const { stdout, stderr } = classifySystemctlError(error);
    if (VALID_ENABLED_STATES.has(stdout)) return stdout;
    if (stdout === "" && /not-found|no such file/i.test(stderr)) return "not-found";
    throw Object.assign(new Error(`systemctl is-enabled failed for ${unit}`), { code: "SYSTEMCTL_FAILED" });
  }
}

async function defaultSystemctlProps(unit, { timeoutMs = 4_000, signal } = {}) {
  try {
    const result = await exec("systemctl", ["show", unit, "--no-pager"], { timeout: timeoutMs, signal, maxBuffer: 1024 * 1024 });
    const props = {};
    for (const line of String(result.stdout ?? "").split("\n")) {
      const index = line.indexOf("=");
      if (index <= 0) continue;
      props[line.slice(0, index)] = line.slice(index + 1);
    }
    return props;
  } catch (error) {
    classifySystemctlError(error);
    throw error;
  }
}

async function defaultSystemdVersion({ timeoutMs = 4_000, signal } = {}) {
  try {
    const result = await exec("systemctl", ["--version"], { timeout: timeoutMs, signal });
    const match = /systemd\s+(\d+)/i.exec(String(result.stdout ?? ""));
    return match === null ? null : match[1];
  } catch (error) {
    classifySystemctlError(error);
    throw error;
  }
}

async function defaultFetchHealth({ host, port, timeoutMs, signal }) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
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
    signal?.removeEventListener("abort", onAbort);
  }
}

async function defaultReadTextFile(path, signal) {
  return await readFile(path, { encoding: "utf8", ...(signal === undefined ? {} : { signal }) });
}

async function defaultReadTail(path, maxBytes = 128 * 1024, signal) {
  const handle = await open(path, "r");
  const onAbort = () => {
    void handle.close().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, maxBytes);
    const offset = Math.max(0, info.size - length);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await handle.close().catch(() => undefined);
  }
}

async function defaultStat(path) {
  const info = await stat(path);
  return {
    isDirectory: info.isDirectory(),
    isFile: info.isFile(),
    isSymbolicLink: info.isSymbolicLink(),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode,
    mtimeMs: info.mtimeMs,
  };
}

async function defaultLstat(path) {
  const info = await lstat(path);
  return {
    isDirectory: info.isDirectory(),
    isFile: info.isFile(),
    isSymbolicLink: info.isSymbolicLink(),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode,
    mtimeMs: info.mtimeMs,
  };
}

async function defaultRealpath(path) {
  return await realpath(path);
}

async function defaultReadDir(path) {
  return await readdir(path);
}

async function defaultResolveUserIds(user, { timeoutMs = 3_000, signal } = {}) {
  const [uidResult, gidResult, groupsResult] = await Promise.all([
    exec("id", ["-u", user], { timeout: timeoutMs, signal }),
    exec("id", ["-g", user], { timeout: timeoutMs, signal }),
    exec("id", ["-G", user], { timeout: timeoutMs, signal }),
  ]);
  const uid = Number(String(uidResult.stdout ?? "").trim());
  const gid = Number(String(gidResult.stdout ?? "").trim());
  const groups = String(groupsResult.stdout ?? "").trim().split(/\s+/).map(Number).filter(Number.isFinite);
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) throw new Error("user id resolution failed");
  return { uid, gid, groups };
}

async function defaultVerifyRehearsalDatabase({ env, schema, timeoutMs, signal }) {
  const url = env.FOOTBALL_DATABASE_URL;
  const targetSchema = schema ?? env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !targetSchema) throw new Error("database env missing");
  const { default: pg } = await import("pg");
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: Math.min(timeoutMs, 4_000),
    query_timeout: Math.min(timeoutMs, 4_000),
  });
  let timer = null;
  const onAbort = () => {
    void client.end().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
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
    const identityRes = await Promise.race([
      client.query("SELECT current_database() AS current_database, host(inet_server_addr()) AS server_addr, inet_server_port() AS server_port"),
      timeout,
    ]);
    await Promise.race([
      client.query(`SELECT 1 AS ok FROM "${targetSchema.replaceAll('"', '""')}"."ops_process" LIMIT 1`),
      timeout,
    ]);
    return identityRes.rows[0] ?? {};
  } finally {
    if (timer !== null) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    await client.end().catch(() => undefined);
  }
}

async function defaultLoadOpsProcesses({ env, timeoutMs, signal }) {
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
  const onAbort = () => {
    void client.end().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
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
    signal?.removeEventListener("abort", onAbort);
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
  const testEnv = options.env;
  const mode = options.mode ?? "production";
  if (mode !== "production" && mode !== "rehearsal") {
    throw Object.assign(new Error("invalid mode"), { code: "INVALID_ARGUMENTS" });
  }
  const now = options.now ?? (() => new Date());
  const itemTimeoutMs = options.itemTimeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const releaseRoot = options.releaseRoot ?? DEFAULT_RELEASE_ROOT;
  const unitDir = options.unitDir ?? "/etc/systemd/system";
  const bootLinkDirs = options.bootLinkDirs ?? DEFAULT_BOOT_LINK_DIRS;
  const explicitEnvFiles = options.envFiles;
  const logDirs = options.logDirs ?? MAIN_LOG_DIRS;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const readTail = options.readTail ?? defaultReadTail;
  const statPath = options.statPath ?? defaultStat;
  const lstatPath = options.lstatPath ?? defaultLstat;
  const readDir = options.readDir ?? defaultReadDir;
  const realpathPath = options.realpathPath ?? defaultRealpath;
  const resolveUserIds = options.resolveUserIds ?? defaultResolveUserIds;
  const systemctlState = options.systemctlState ?? defaultSystemctlState;
  const systemctlEnabled = options.systemctlEnabled ?? defaultSystemctlEnabled;
  const systemctlProps = options.systemctlProps ?? defaultSystemctlProps;
  const systemdVersion = options.systemdVersion ?? defaultSystemdVersion;
  const fetchHealth = options.fetchHealth ?? defaultFetchHealth;
  const verifyRehearsalDatabase = options.verifyRehearsalDatabase ?? defaultVerifyRehearsalDatabase;
  const pingDatabase = options.pingDatabase;
  const loadOpsProcesses = options.loadOpsProcesses ?? defaultLoadOpsProcesses;
  const rehearsalDbFile = options.rehearsalDbFile ?? DEFAULT_REHEARSAL_DB_FILE;
  const periodicStateFile = options.periodicStateFile ?? DEFAULT_PERIODIC_STATE_FILE;

  const rootController = new AbortController();
  const startedMonoMs = performance.now();
  const deadlineMonoMs = startedMonoMs + totalTimeoutMs;
  const remainingMonoMs = () => deadlineMonoMs - performance.now();
  const rootTimer = setTimeout(() => {
    rootController.abort();
  }, Math.max(1, totalTimeoutMs));
  if (typeof rootTimer.unref === "function") rootTimer.unref();

  const checks = [];
  const runBounded = async (fn, limitMs = itemTimeoutMs) => {
    const remaining = remainingMonoMs();
    if (remaining <= 0 || rootController.signal.aborted) {
      throw Object.assign(new Error("total_timeout"), { code: "TOTAL_TIMEOUT" });
    }
    const effectiveMs = Math.max(1, Math.min(limitMs, remaining));
    const stepController = new AbortController();
    const onRootAbort = () => stepController.abort();
    rootController.signal.addEventListener("abort", onRootAbort, { once: true });
    try {
      const outcome = await withCheckTimeout(
        () => fn(stepController.signal, effectiveMs),
        effectiveMs,
        () => stepController.abort(),
      );
      if (outcome.timedOut) {
        if (rootController.signal.aborted || remainingMonoMs() <= 0) {
          throw Object.assign(new Error("total_timeout"), { code: "TOTAL_TIMEOUT" });
        }
        throw Object.assign(new Error("step timeout"), { code: "ETIMEDOUT" });
      }
      return outcome.value;
    } finally {
      rootController.signal.removeEventListener("abort", onRootAbort);
    }
  };

  try {
  const runCheck = async (name, fn) => {
    const startedAt = performance.now();
    const remaining = remainingMonoMs();
    if (remaining <= 0 || rootController.signal.aborted) {
      checks.push({ name, status: "FAIL", reason: "total_timeout", duration_ms: 0 });
      return;
    }
    try {
      const value = await runBounded((signal, budgetMs) => fn(signal, budgetMs), itemTimeoutMs);
      const status = value.status === "FAIL" || value.status === "PENDING" ? value.status : "PASS";
      checks.push({
        name,
        status,
        reason: typeof value.reason === "string" && value.reason.length > 0 ? value.reason : status.toLowerCase(),
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    } catch (error) {
      checks.push({
        name,
        status: "FAIL",
        reason: errorReason(error, "check_failed"),
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    }
  };

  // Pre-query systemd props safely (do not swallow errors into {}) inside root budget.
  const propsCache = new Map();
  const getPropsResult = async (unit) => {
    if (!propsCache.has(unit)) {
      propsCache.set(
        unit,
        runBounded((signal, timeoutMs) => systemctlProps(unit, { signal, timeoutMs })).then(
          (props) => ({ ok: true, props }),
          (error) => ({ ok: false, error }),
        ),
      );
    }
    return await propsCache.get(unit);
  };
  const getProps = async (unit) => {
    const outcome = await getPropsResult(unit);
    if (!outcome.ok) throw outcome.error;
    return outcome.props ?? {};
  };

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
  const roleUnitMap = {
    api: "football-api.service",
    worker: "football-worker.service",
    ops: "football-ops.service",
    periodic: "football-periodic.service",
    watchdog: "football-watchdog.service",
  };

  // Canonicalize candidate package root (supports symlinked `current`).
  let releaseRootReal = null;
  let releaseRootError = null;
  try {
    releaseRootReal = await runBounded(() => realpathPath(releaseRoot));
  } catch (error) {
    releaseRootError = errorReason(error, "release_root_unresolvable");
  }

  // Load installed unit files (FragmentPath + DropInPaths) and parse effective directives.
  const unitFileInfos = new Map();
  let unitReadError = null;
  for (const unit of unitNames) {
    let props = {};
    try {
      props = await getProps(unit);
    } catch (error) {
      unitReadError = { unit, reason: `unit_props_${errorReason(error, "unavailable")}` };
      break;
    }
    if (props.NeedDaemonReload === "yes") {
      unitReadError = { unit, reason: `daemon_reload_needed:${unit}` };
      break;
    }
    if (props.LoadState === "not-found" || props.LoadState === "masked" || props.LoadState === "error") {
      unitReadError = { unit, reason: `unit_load_state_${props.LoadState}:${unit}` };
      break;
    }
    const fragmentPath = typeof props.FragmentPath === "string" && props.FragmentPath.trim().length > 0
      ? props.FragmentPath.trim()
      : join(unitDir, unit);
    const dropIns = splitDropInPaths(props.DropInPaths);
    const filePaths = [fragmentPath, ...dropIns];
    const texts = [];
    const mtimes = [];
    try {
      for (const filePath of filePaths) {
        texts.push(await runBounded((signal) => readTextFile(filePath, signal)));
        const info = await runBounded(() => statPath(filePath)).catch(() => null);
        if (info !== null && typeof info.mtimeMs === "number") mtimes.push({ filePath, mtimeMs: info.mtimeMs });
      }
      unitFileInfos.set(unit, {
        props,
        filePaths,
        mtimes,
        parsed: parseSystemdUnitFiles(texts),
      });
    } catch (error) {
      unitReadError = { unit, reason: `unit_unreadable:${unit}:${errorReason(error, "unit_unreadable")}` };
      break;
    }
  }

  // 1) 按角色独立加载并校验实际配置（绝不读取调用方 process.env 覆盖真实配置）。
  const roleEnvs = new Map();
  const roleLoadedFiles = new Map();
  const configErrors = [];
  const rawFileCache = new Map();
  const statFileCache = new Map();
  const readCachedConfigFile = async (filePath) => {
    if (!rawFileCache.has(filePath)) {
      rawFileCache.set(filePath, await runBounded((signal) => readTextFile(filePath, signal)));
      const info = await runBounded(() => statPath(filePath)).catch(() => null);
      if (info !== null && typeof info.mtimeMs === "number") {
        statFileCache.set(filePath, info.mtimeMs);
      }
    }
    return rawFileCache.get(filePath);
  };

  const rolesForConfig = mode === "rehearsal" ? ["api", "ops"] : MAIN_SERVICE_ROLES;
  for (const role of MAIN_SERVICE_ROLES) {
    const unit = roleUnitMap[role];
    const unitInfo = unitFileInfos.get(unit);
    let effectiveEnv = {};
    const loadedFiles = [];

    if (unitInfo !== undefined) {
      for (const op of unitInfo.parsed.service.envOps) {
        if (op.kind === "env") {
          effectiveEnv = { ...effectiveEnv, ...op.vars };
        } else if (op.kind === "file" && explicitEnvFiles === undefined) {
          try {
            const raw = await readCachedConfigFile(op.path);
            const parsedVars = parseEnvFileStrict(raw, basenameSafe(op.path));
            effectiveEnv = { ...effectiveEnv, ...parsedVars };
            loadedFiles.push({ filePath: op.path, parsedVars, raw });
          } catch (error) {
            const reason = errorReason(error, "config_unreadable");
            if (!(op.optional && reason === "not_found")) {
              configErrors.push(`config_unreadable:${basenameSafe(op.path)}:${reason}`);
            }
          }
        }
      }
      if (explicitEnvFiles === undefined && unitInfo.parsed.service.environmentFiles.length === 0) {
        const defaultShared = join(dirname(releaseRoot), "shared/football.env");
        try {
          const raw = await readCachedConfigFile(defaultShared);
          const parsedVars = parseEnvFileStrict(raw, basenameSafe(defaultShared));
          effectiveEnv = { ...effectiveEnv, ...parsedVars };
          loadedFiles.push({ filePath: defaultShared, parsedVars, raw });
        } catch (error) {
          configErrors.push(`config_unreadable:${basenameSafe(defaultShared)}:${errorReason(error, "config_unreadable")}`);
        }
      }
    }
    if (explicitEnvFiles !== undefined) {
      for (const filePath of explicitEnvFiles) {
        try {
          const raw = await readCachedConfigFile(filePath);
          const parsedVars = parseEnvFileStrict(raw, basenameSafe(filePath));
          effectiveEnv = { ...effectiveEnv, ...parsedVars };
          loadedFiles.push({ filePath, parsedVars, raw });
        } catch (error) {
          configErrors.push(`config_unreadable:${basenameSafe(filePath)}:${errorReason(error, "config_unreadable")}`);
        }
      }
    }

    if (testEnv !== undefined) {
      effectiveEnv = { ...effectiveEnv, ...testEnv };
    }
    roleEnvs.set(role, effectiveEnv);
    roleLoadedFiles.set(role, loadedFiles);
  }

  const mergedEnv = roleEnvs.get("api") ?? testEnv ?? {};
  const build = envValue(mergedEnv, "FOOTBALL_BUILD");
  const mainMode = envValue(mergedEnv, "FOOTBALL_MAIN_MODE");

  const getStartTime = async (unit) => {
    if (typeof options.systemctlStartTime === "function") {
      const value = await options.systemctlStartTime(unit);
      if (value instanceof Date) return value.getTime();
      return parseTimeMs(typeof value === "string" ? value : null);
    }
    const props = await getProps(unit);
    return parseTimeMs(props.ActiveEnterTimestamp) ?? parseTimeMs(props.ExecMainStartTimestamp);
  };

  await runCheck("config:env", async () => {
    if (configErrors.length > 0) {
      return { status: "FAIL", reason: configErrors[0] };
    }
    for (const [filePath, raw] of rawFileCache) {
      const name = basenameSafe(filePath);
      if (name === "football.env" && /^\s*FOOTBALL_LOG_LEVEL\s*=/m.test(raw)) {
        return { status: "FAIL", reason: "config_conflict:FOOTBALL_LOG_LEVEL_in_football_env" };
      }
      if (name === "logging.env") {
        const keys = Object.keys(parseEnvFileStrict(raw, name));
        if (keys.some((key) => key !== "FOOTBALL_LOG_LEVEL")) {
          return { status: "FAIL", reason: "config_conflict:logging_env_extra_keys" };
        }
      }
    }
    for (const key of ["FOOTBALL_BUILD", "FOOTBALL_MAIN_MODE", "FOOTBALL_DATABASE_URL", "FOOTBALL_DATABASE_SCHEMA", "FOOTBALL_RESOURCE_NAMESPACE", "FOOTBALL_LOG_LEVEL"]) {
      const firstVal = envValue(roleEnvs.get(rolesForConfig[0]) ?? {}, key);
      for (const role of rolesForConfig.slice(1)) {
        const roleEnv = roleEnvs.get(role) ?? {};
        if (key.startsWith("FOOTBALL_DATABASE_") && role === "watchdog" && !("FOOTBALL_DATABASE_URL" in roleEnv)) continue;
        if (envValue(roleEnv, key) !== firstVal) {
          return { status: "FAIL", reason: `config_conflict:cross_role_${key.toLowerCase()}` };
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
    // 检查运行中服务加载后配置文件或单元是否被修改。
    const activeResidentRoles = mode === "rehearsal" ? ["api", "ops"] : ["api", "worker", "ops"];
    for (const role of activeResidentRoles) {
      const unit = roleUnitMap[role];
      let startMs = null;
      try {
        startMs = await getStartTime(unit);
      } catch {
        startMs = null;
      }
      if (startMs === null) continue;
      for (const entry of roleLoadedFiles.get(role) ?? []) {
        const mtimeMs = statFileCache.get(entry.filePath);
        if (typeof mtimeMs === "number" && mtimeMs > startMs + 1) {
          return { status: "FAIL", reason: `config_changed_after_start:${role}:${basenameSafe(entry.filePath)}` };
        }
      }
      const uInfo = unitFileInfos.get(unit);
      for (const item of uInfo?.mtimes ?? []) {
        if (item.mtimeMs > startMs + 1) {
          return { status: "FAIL", reason: `unit_changed_after_start:${role}:${basenameSafe(item.filePath)}` };
        }
      }
    }
    return { status: "PASS", reason: "config_valid" };
  });

  // 2) 运行单元模板与预期路径检查（兼容 current 软链接、drop-in 与实际用户）。
  const verifyReleaseTarget = async (configuredPath, relativeTarget) => {
    const expectedLogical = resolve(releaseRoot, relativeTarget);
    const expectedReal = releaseRootReal !== null ? resolve(releaseRootReal, relativeTarget) : expectedLogical;
    const actualReal = await realpathPath(configuredPath).catch(() => null);
    if (actualReal !== null) {
      return actualReal === expectedReal;
    }
    return resolve(configuredPath) === expectedLogical && releaseRootError === null;
  };

  await runCheck("units:installed", async () => {
    if (releaseRootError !== null) {
      return { status: "FAIL", reason: `release_root_${releaseRootError}` };
    }
    if (unitReadError !== null) {
      return { status: "FAIL", reason: unitReadError.reason };
    }
    const targetParsed = unitFileInfos.get("football.target").parsed;
    for (const wanted of ["football-api.service", "football-worker.service", "football-periodic.timer", "football-ops.service", "football-watchdog.timer"]) {
      if (!targetParsed.unit.wants.includes(wanted)) {
        return { status: "FAIL", reason: "unit_target_wants_missing" };
      }
    }
    for (const propagated of ["football-periodic.service", "football-watchdog.service"]) {
      if (!targetParsed.unit.propagatesStopTo.includes(propagated)) {
        return { status: "FAIL", reason: "unit_stop_propagation_missing" };
      }
    }
    const versionRaw = await systemdVersion({ timeoutMs: Math.min(4_000, remainingMonoMs()), signal: rootController.signal });
    const version = Number(versionRaw);
    if (!Number.isFinite(version) || version < MIN_PROPAGATES_STOP_TO_VERSION) {
      return { status: "FAIL", reason: "systemd_stop_propagation_unsupported" };
    }

    const expectedExec = {
      "football-api.service": { script: "dist/gateway/http.js", args: [] },
      "football-worker.service": { script: "dist/jobs/worker.js", args: [] },
      "football-ops.service": { script: "dist/ops/main.js", args: [] },
      "football-periodic.service": { script: "dist/jobs/tick.js", args: ["--mode=periodic"] },
      "football-watchdog.service": { script: "scripts/ops-watchdog.mjs", args: [] },
    };
    const expectedTimeout = {
      "football-api.service": "30",
      "football-worker.service": "20",
      "football-ops.service": "30",
      "football-periodic.service": "120",
      "football-watchdog.service": "10",
    };
    const roles = {
      "football-api.service": "api",
      "football-worker.service": "worker",
      "football-ops.service": "ops",
      "football-periodic.service": "periodic",
      "football-watchdog.service": "watchdog",
    };

    for (const unit of Object.keys(expectedExec)) {
      const info = unitFileInfos.get(unit);
      const { parsed, props } = info;
      const role = roles[unit];
      const execList = parsed.service.execStart;
      if (execList.length === 0) {
        return { status: "FAIL", reason: `unit_execstart_mismatch:${unit}` };
      }
      const parsedExec = parseExecCommand(execList[execList.length - 1]);
      if (parsedExec.prefixFlags.includes("-") || !parsedExec.executable || parsedExec.args.length === 0) {
        return { status: "FAIL", reason: `unit_execstart_mismatch:${unit}` };
      }
      const [scriptPath, ...extraArgs] = parsedExec.args;
      if (!(await verifyReleaseTarget(scriptPath, expectedExec[unit].script))
        || JSON.stringify(extraArgs) !== JSON.stringify(expectedExec[unit].args)) {
        return { status: "FAIL", reason: `unit_execstart_mismatch:${unit}` };
      }
      if (parsed.service.workingDirectory.length > 0 && !(await verifyReleaseTarget(parsed.service.workingDirectory, "."))) {
        return { status: "FAIL", reason: `unit_workdir_mismatch:${unit}` };
      }
      const unitUser = parsed.service.user || (typeof props.User === "string" ? props.User.trim() : "");
      if (!unitUser) {
        return { status: "FAIL", reason: `unit_user_missing:${unit}` };
      }
      if ((roleEnvs.get(role)?.FOOTBALL_LOG_SERVICE ?? "") !== role) {
        return { status: "FAIL", reason: `unit_log_service_missing:${unit}` };
      }
      const timeoutVal = parsed.service.timeoutStopSec.replace(/s$/i, "");
      if (timeoutVal !== expectedTimeout[unit]) {
        return { status: "FAIL", reason: `unit_timeout_mismatch:${unit}` };
      }
      const fileNames = parsed.service.environmentFiles.map((item) => basenameSafe(item.path));
      const footballIdx = fileNames.indexOf("football.env");
      const loggingIdx = fileNames.indexOf("logging.env");
      if (footballIdx < 0 || loggingIdx < 0 || footballIdx > loggingIdx) {
        return { status: "FAIL", reason: `unit_envfile_order_invalid:${unit}` };
      }
      if (!parsed.service.logsDirectory.includes(`football/${role}`)
        || parsed.service.logsDirectoryMode !== "0750"
        || parsed.service.uMask !== "0027") {
        return { status: "FAIL", reason: `unit_logsdir_missing:${unit}` };
      }
      if (parsed.install.wantedBy.length > 0 || parsed.install.requiredBy.length > 0) {
        return { status: "FAIL", reason: `unit_independent_install_present:${unit}` };
      }
    }

    // 独立控制依赖规则：常驻 + 两个业务 timer 必须 PartOf=football.target；oneshot 必须 Requisite/After 且禁止 PartOf。
    for (const unit of ["football-api.service", "football-worker.service", "football-ops.service", "football-periodic.timer", "football-watchdog.timer"]) {
      const parsed = unitFileInfos.get(unit).parsed;
      if (!parsed.unit.partOf.includes("football.target")) {
        return { status: "FAIL", reason: `unit_partof_missing:${unit}` };
      }
    }
    for (const unit of ["football-periodic.service", "football-watchdog.service"]) {
      const parsed = unitFileInfos.get(unit).parsed;
      if (!parsed.unit.requisite.includes("football.target")
        || !parsed.unit.after.includes("football.target")
        || parsed.unit.partOf.includes("football.target")) {
        return { status: "FAIL", reason: `unit_oneshot_dependency_invalid:${unit}` };
      }
    }
    for (const unit of ["football-periodic.timer", "football-watchdog.timer"]) {
      const parsed = unitFileInfos.get(unit).parsed;
      if (parsed.install.wantedBy.length > 0 || parsed.install.requiredBy.length > 0) {
        return { status: "FAIL", reason: `unit_independent_install_present:${unit}` };
      }
    }

    // 模式守卫 ExecCondition 检查（覆盖 worker、periodic、watchdog 三项）。
    for (const unit of ["football-worker.service", "football-periodic.service", "football-watchdog.service"]) {
      const { parsed, props } = unitFileInfos.get(unit);
      if (parsed.service.execCondition.length === 0) {
        return { status: "FAIL", reason: `unit_mode_check_missing:${unit}` };
      }
      let matchedValidModeCheck = false;
      for (const rawCond of parsed.service.execCondition) {
        let condParsed;
        try {
          condParsed = parseExecCommand(rawCond);
        } catch {
          return { status: "FAIL", reason: `unit_mode_check_invalid:${unit}` };
        }
        if (condParsed.prefixFlags.includes("-")) {
          return { status: "FAIL", reason: `unit_mode_check_ignore_error:${unit}` };
        }
        if (!condParsed.executable || condParsed.args.length !== 1) {
          return { status: "FAIL", reason: `unit_mode_check_invalid:${unit}` };
        }
        if (await verifyReleaseTarget(condParsed.args[0], "scripts/main-mode-check.mjs")) {
          matchedValidModeCheck = true;
        } else {
          return { status: "FAIL", reason: `unit_mode_check_mismatch:${unit}` };
        }
      }
      if (!matchedValidModeCheck) {
        return { status: "FAIL", reason: `unit_mode_check_missing:${unit}` };
      }
      if (typeof props.ExecCondition === "string" && /ignore_errors=yes/.test(props.ExecCondition)) {
        return { status: "FAIL", reason: `unit_mode_check_ignore_error:${unit}` };
      }
    }

    // 清理服务 MA-R01：ProtectHome=true/tmpfs 会隐藏 /home 发布目录；核对 ExecStart、LogsDirectory、User 与 timer。
    const cleanupInfo = unitFileInfos.get("football-log-cleanup.service");
    const cleanupParsed = cleanupInfo.parsed;
    const cleanupTimerParsed = unitFileInfos.get("football-log-cleanup.timer").parsed;
    if (cleanupParsed.service.execStart.length === 0) {
      return { status: "FAIL", reason: "unit_cleanup_execstart_mismatch" };
    }
    const cleanupExec = parseExecCommand(cleanupParsed.service.execStart[cleanupParsed.service.execStart.length - 1]);
    if (cleanupExec.prefixFlags.includes("-") || !cleanupExec.executable || cleanupExec.args.length !== 2
      || !(await verifyReleaseTarget(cleanupExec.args[0], "dist/ops/log-cleanup.js"))
      || cleanupExec.args[1] !== "--scope=main") {
      return { status: "FAIL", reason: "unit_cleanup_execstart_mismatch" };
    }
    const cleanupUser = cleanupParsed.service.user || (typeof cleanupInfo.props.User === "string" ? cleanupInfo.props.User.trim() : "");
    if (!cleanupUser) {
      return { status: "FAIL", reason: "unit_user_missing:football-log-cleanup.service" };
    }
    if (cleanupParsed.service.protectSystem !== "strict"
      || cleanupParsed.service.protectHome === "true"
      || cleanupParsed.service.protectHome === "tmpfs") {
      return { status: "FAIL", reason: "unit_cleanup_protect_home_invalid" };
    }
    for (const role of MAIN_SERVICE_ROLES) {
      if (!cleanupParsed.service.logsDirectory.includes(`football/${role}`)) {
        return { status: "FAIL", reason: `unit_cleanup_logsdir_missing:${role}` };
      }
    }
    if (cleanupParsed.service.logsDirectoryMode !== "0750" || cleanupParsed.service.uMask !== "0027") {
      return { status: "FAIL", reason: "unit_cleanup_logsdir_missing:mode" };
    }
    if (cleanupTimerParsed.timer.onCalendar !== "hourly"
      || cleanupTimerParsed.timer.persistent !== "true"
      || cleanupTimerParsed.timer.accuracySec !== "1min"
      || !cleanupTimerParsed.install.wantedBy.includes("timers.target")) {
      return { status: "FAIL", reason: "unit_cleanup_timer_invalid" };
    }
    return { status: "PASS", reason: "units_valid" };
  });

  // 3) systemd 运行状态与自启（禁止将查询异常兜底为 inactive / disabled）。
  const getInvocationId = async (unit) => {
    if (typeof options.systemctlInvocationId === "function") {
      const value = await options.systemctlInvocationId(unit);
      return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
    }
    const props = await getProps(unit);
    const value = typeof props.InvocationID === "string" ? props.InvocationID.trim() : "";
    return value.length > 0 ? value : null;
  };
  const stateCheck = async (name, unit, expectedState, expectedReason) => {
    await runCheck(`systemd:${name}`, async (signal, timeoutMs) => {
      const state = String(await systemctlState(unit, { signal, timeoutMs })).trim();
      if (!VALID_ACTIVE_STATES.has(state)) {
        return { status: "FAIL", reason: `systemctl_invalid_state:${state || "empty"}` };
      }
      return state === expectedState
        ? { status: "PASS", reason: `state=${state}` }
        : { status: "FAIL", reason: expectedReason ?? `state=${state}` };
    });
  };
  const enabledCheck = async (name, unit, expectedStates, expectedReason) => {
    const allowed = Array.isArray(expectedStates) ? new Set(expectedStates) : new Set([expectedStates]);
    await runCheck(`systemd:${name}:enabled`, async (signal, timeoutMs) => {
      const state = String(await systemctlEnabled(unit, { signal, timeoutMs })).trim();
      if (!VALID_ENABLED_STATES.has(state)) {
        return { status: "FAIL", reason: `systemctl_invalid_enabled:${state || "empty"}` };
      }
      return allowed.has(state)
        ? { status: "PASS", reason: `enabled=${state}` }
        : { status: "FAIL", reason: expectedReason ?? `enabled=${state}` };
    });
  };

  // 预先扫描系统 wants 目录下遗留独立自启链接（ENOENT 视为空目录；权限等异常直接失败）。
  const bootLinksFound = new Set();
  let bootLinksError = null;
  for (const dir of bootLinkDirs) {
    try {
      const entries = await runBounded(() => readDir(dir));
      for (const entry of entries) bootLinksFound.add(entry);
    } catch (error) {
      const reason = errorReason(error, "unreadable");
      if (reason !== "not_found") {
        bootLinksError = reason;
        break;
      }
    }
  }

  // 公共检查：所有业务子项（常驻服务 + 单次服务 + 业务 timer）不允许独立自启，仅允许 loaded static/disabled 且无残留挂载链接。
  for (const unit of [
    "football-api.service",
    "football-worker.service",
    "football-ops.service",
    "football-periodic.service",
    "football-periodic.timer",
    "football-watchdog.service",
    "football-watchdog.timer",
  ]) {
    await runCheck(`systemd:${unit}:independent_boot`, async (signal, timeoutMs) => {
      if (bootLinksError !== null) {
        return { status: "FAIL", reason: `boot_links_unreadable:${bootLinksError}` };
      }
      if (bootLinksFound.has(unit)) {
        return { status: "FAIL", reason: "independent_boot_link_present" };
      }
      const state = String(await systemctlEnabled(unit, { signal, timeoutMs })).trim();
      if (!VALID_ENABLED_STATES.has(state)) {
        return { status: "FAIL", reason: `systemctl_invalid_enabled:${state || "empty"}` };
      }
      if (state !== "static" && state !== "disabled") {
        return { status: "FAIL", reason: state === "enabled" || state === "enabled-runtime" ? "independent_boot_link_present" : `enabled=${state}` };
      }
      return { status: "PASS", reason: `enabled=${state}` };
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
    await enabledCheck("football-jobs.timer", "football-jobs.timer", ["disabled", "not-found"], "legacy_timer_enabled");
  } else {
    await stateCheck("football.target", "football.target", "inactive", "rehearsal_target_active");
    await enabledCheck("football.target", "football.target", "disabled", "rehearsal_target_enabled");
    await stateCheck("football-api.service", "football-api.service", "active");
    await stateCheck("football-ops.service", "football-ops.service", "active");
    await stateCheck("football-worker.service", "football-worker.service", "inactive", "rehearsal_worker_active");
    await stateCheck("football-periodic.timer", "football-periodic.timer", "inactive", "rehearsal_periodic_timer_active");
    await stateCheck("football-watchdog.timer", "football-watchdog.timer", "inactive", "rehearsal_watchdog_timer_active");
    await stateCheck("football-periodic.service", "football-periodic.service", "inactive", "rehearsal_periodic_running");
    await stateCheck("football-watchdog.service", "football-watchdog.service", "inactive", "rehearsal_watchdog_running");
    await stateCheck("football-jobs.timer", "football-jobs.timer", "inactive", "legacy_timer_active");
    await enabledCheck("football-jobs.timer", "football-jobs.timer", ["disabled", "not-found"], "legacy_timer_enabled");
    await stateCheck("football-log-cleanup.timer", "football-log-cleanup.timer", "active");
    await enabledCheck("football-log-cleanup.timer", "football-log-cleanup.timer", "enabled");
  }

  // 4) HTTP /health（实际监听配置，缺省 127.0.0.1:8787）。
  await runCheck("api:health", async (signal, timeoutMs) => {
    const host = envValue(mergedEnv, "FOOTBALL_GATEWAY_HOST", "127.0.0.1");
    if (host !== "localhost" && !/^[0-9a-fA-F:.]+$/.test(host)) {
      return { status: "FAIL", reason: "listen_host_invalid" };
    }
    try {
      const health = await fetchHealth({ host, port: 8787, timeoutMs, signal });
      const ok = health.status === 200 && (health.bodyOk === true || health.ok === true || health.body?.ok === true);
      return ok ? { status: "PASS", reason: "health_ok" } : { status: "FAIL", reason: `health_status=${health.status}` };
    } catch (error) {
      return { status: "FAIL", reason: `health_${errorReason(error, "unreachable")}` };
    }
  });

  // 5) 数据库与心跳。
  let periodicScheduleVerdict = null;
  let resolvedPeriodicInstanceId = null;
  let periodicStartedAtMs = null;
  let periodicTimerActiveSinceMs = null;
  const residentRoles = ["api", "worker", "ops"];
  const invocationByRole = new Map();
  const startTimeByRole = new Map();

  if (mode === "rehearsal") {
    for (const role of ["api", "ops"]) {
      const unit = `football-${role}.service`;
      invocationByRole.set(role, await getInvocationId(unit).catch(() => null));
      startTimeByRole.set(role, await getStartTime(unit).catch(() => null));
    }
    await runCheck("db:rehearsal", async (signal, timeoutMs) => {
      // MA-R11：校验受控演练库清单 /etc/football/rehearsal-db.json。
      try {
        const manifestInfo = await lstatPath(rehearsalDbFile);
        if (manifestInfo.isSymbolicLink || !manifestInfo.isFile) {
          return { status: "FAIL", reason: "rehearsal_manifest_not_regular" };
        }
      } catch (error) {
        return { status: "FAIL", reason: `rehearsal_manifest_unreadable:${errorReason(error, "unavailable")}` };
      }
      let manifest;
      try {
        manifest = JSON.parse(await readTextFile(rehearsalDbFile, signal));
      } catch (error) {
        const reason = errorReason(error, "invalid");
        return { status: "FAIL", reason: reason === "unavailable" || reason === "permission_denied" || reason === "timeout" ? `rehearsal_manifest_unreadable:${reason}` : "rehearsal_manifest_invalid" };
      }
      if (
        manifest === null
        || typeof manifest !== "object"
        || typeof manifest.host !== "string"
        || manifest.host.trim().length === 0
        || !Number.isInteger(manifest.port)
        || manifest.port <= 0
        || manifest.port > 65535
        || typeof manifest.database !== "string"
        || manifest.database.trim().length === 0
        || typeof manifest.schema !== "string"
        || manifest.schema.trim().length === 0
        || typeof manifest.namespace !== "string"
        || manifest.namespace.trim().length === 0
      ) {
        return { status: "FAIL", reason: "rehearsal_manifest_invalid" };
      }
      const manifestHost = manifest.host.trim();
      const allowedAddrs = Array.isArray(manifest.allowed_server_addrs)
        ? manifest.allowed_server_addrs.map((item) => String(item).trim()).filter(Boolean)
        : [];
      if (isIP(manifestHost) === 0 && allowedAddrs.length === 0) {
        return { status: "FAIL", reason: "rehearsal_manifest_addrs_required" };
      }
      const expectedAddrs = new Set([
        ...(isIP(manifestHost) !== 0 ? [manifestHost] : []),
        ...allowedAddrs,
      ]);

      for (const role of ["api", "ops"]) {
        const rEnv = roleEnvs.get(role) ?? {};
        const rawUrl = envValue(rEnv, "FOOTBALL_DATABASE_URL");
        const rSchema = envValue(rEnv, "FOOTBALL_DATABASE_SCHEMA");
        const rNs = envValue(rEnv, "FOOTBALL_RESOURCE_NAMESPACE");
        if (!rawUrl || !rSchema || !rNs) {
          return { status: "FAIL", reason: `rehearsal_db_config_missing:${role}` };
        }
        let parsedUrl;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          return { status: "FAIL", reason: `rehearsal_db_url_invalid:${role}` };
        }
        if ((parsedUrl.protocol !== "postgres:" && parsedUrl.protocol !== "postgresql:")
          || !parsedUrl.hostname
          || parsedUrl.hostname.startsWith("/")) {
          return { status: "FAIL", reason: `rehearsal_db_host_mismatch:${role}` };
        }
        const urlPort = parsedUrl.port ? Number(parsedUrl.port) : 5432;
        const urlDb = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ""));
        if (parsedUrl.hostname !== manifestHost
          || urlPort !== manifest.port
          || urlDb !== manifest.database
          || rSchema !== manifest.schema
          || rNs !== manifest.namespace) {
          return { status: "FAIL", reason: `rehearsal_db_identity_mismatch:${role}` };
        }
      }

      try {
        if (typeof pingDatabase === "function" && options.verifyRehearsalDatabase === undefined) {
          await pingDatabase({ env: mergedEnv, schema: manifest.schema, timeoutMs, signal });
          return { status: "PASS", reason: "db_available" };
        }
        const identity = await verifyRehearsalDatabase({ env: mergedEnv, schema: manifest.schema, timeoutMs, signal });
        const dbName = String(identity?.current_database ?? "").trim();
        const serverAddr = String(identity?.server_addr ?? "").trim();
        const serverPort = Number(identity?.server_port);
        if (dbName !== manifest.database
          || !Number.isFinite(serverPort)
          || serverPort !== manifest.port
          || !serverAddr
          || !expectedAddrs.has(serverAddr)) {
          return { status: "FAIL", reason: "rehearsal_db_identity_mismatch:server" };
        }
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
        rowsCache = await runBounded((signal, timeoutMs) => loadOpsProcesses({ env: mergedEnv, timeoutMs, signal }));
        return rowsCache;
      } catch (error) {
        rowsError = error;
        throw error;
      }
    };
    for (const role of residentRoles) {
      const unit = `football-${role}.service`;
      invocationByRole.set(role, await getInvocationId(unit).catch(() => null));
      startTimeByRole.set(role, await getStartTime(unit).catch(() => null));
    }
    for (const role of residentRoles) {
      await runCheck(`heartbeat:${role}`, async () => {
        const invocationId = invocationByRole.get(role);
        if (!invocationId) return { status: "FAIL", reason: "invocation_id_missing" };
        const startMs = startTimeByRole.get(role) ?? null;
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

    // 周期任务 timer/service（先缓存判定供 R03 复用；MA-R13 在 InvocationID 为空时关联 last-success.json）。
    await runCheck("schedule:football-periodic", async (signal) => {
      const timerProps = await getProps("football-periodic.timer");
      const serviceProps = await getProps("football-periodic.service");
      const verdict = evaluateOneshotSchedule(timerProps, serviceProps, now().getTime(), PERIODIC_ALLOWANCE_MS);
      periodicScheduleVerdict = verdict;
      periodicTimerActiveSinceMs = parseTimeMs(timerProps.ActiveEnterTimestamp)
        ?? parseTimeMs(timerProps.ActivatedTimestamp)
        ?? parseTimeMs(timerProps.UnitFileStateChangeTimestamp);
      periodicStartedAtMs = parseTimeMs(serviceProps.ExecMainStartTimestamp);
      const serviceExitAtMs = parseTimeMs(serviceProps.ExecMainExitTimestamp)
        ?? parseTimeMs(serviceProps.ExecMainExitTimestampRealtime);
      if (verdict.status !== "PASS") return verdict;

      let invocationId = typeof serviceProps.InvocationID === "string" ? serviceProps.InvocationID.trim() : "";
      let lastSuccess = null;
      let lastSuccessMissing = false;
      try {
        const info = await lstatPath(periodicStateFile);
        if (info.isSymbolicLink || !info.isFile) {
          return { status: "FAIL", reason: "periodic_last_success_not_regular" };
        }
        lastSuccess = JSON.parse(await readTextFile(periodicStateFile, signal));
      } catch (error) {
        if (errorReason(error, "unavailable") === "not_found") {
          lastSuccessMissing = true;
        } else {
          return { status: "FAIL", reason: `periodic_last_success_${errorReason(error, "unreadable")}` };
        }
      }

      if (invocationId.length === 0) {
        if (lastSuccessMissing || lastSuccess === null || typeof lastSuccess !== "object") {
          return { status: "FAIL", reason: "periodic_last_success_missing" };
        }
        const lsInv = typeof lastSuccess.instance_id === "string" ? lastSuccess.instance_id.trim() : "";
        const lsBuild = typeof lastSuccess.build === "string" ? lastSuccess.build.trim() : "";
        const lsStartMs = parseTimeMs(lastSuccess.started_at);
        const lsFinishMs = parseTimeMs(lastSuccess.finished_at);
        if (!lsInv || lsBuild !== build || lsStartMs === null || lsFinishMs === null) {
          return { status: "FAIL", reason: "periodic_last_success_mismatch" };
        }
        if (periodicTimerActiveSinceMs !== null && lsFinishMs < periodicTimerActiveSinceMs - 1_000) {
          return { status: "FAIL", reason: "periodic_last_success_stale" };
        }
        if (serviceExitAtMs !== null && Math.abs(lsFinishMs - serviceExitAtMs) > 5_000) {
          return { status: "FAIL", reason: "periodic_last_success_mismatch" };
        }
        if (periodicStartedAtMs !== null && Math.abs(lsStartMs - periodicStartedAtMs) > 5_000) {
          return { status: "FAIL", reason: "periodic_last_success_mismatch" };
        }
        invocationId = lsInv;
        if (periodicStartedAtMs === null) periodicStartedAtMs = lsStartMs;
      } else if (lastSuccess !== null && typeof lastSuccess === "object") {
        if (String(lastSuccess.instance_id ?? "") !== invocationId || String(lastSuccess.build ?? "") !== build) {
          return { status: "FAIL", reason: "periodic_last_success_mismatch" };
        }
      }

      resolvedPeriodicInstanceId = invocationId;
      let rows;
      try {
        rows = await loadRows();
      } catch (error) {
        return { status: "FAIL", reason: `db_${errorReason(error, "unavailable")}` };
      }
      const row = rows.find((item) => item.node === "A" && item.role === "periodic"
        && String(item.instance_id ?? "") === invocationId && String(item.build ?? "") === build);
      if (row === undefined) return { status: "FAIL", reason: "periodic_heartbeat_missing" };
      if (row.tick_started_at !== null && row.tick_started_at !== undefined) {
        return { status: "FAIL", reason: "periodic_tick_stale" };
      }
      const wakeMs = row.next_wake_at instanceof Date ? row.next_wake_at.getTime() : Date.parse(String(row.next_wake_at ?? ""));
      const sleeping = Number.isFinite(wakeMs) && wakeMs > now().getTime();
      if (!sleeping) {
        const hb = Date.parse(String(row.heartbeat_at ?? ""));
        if (!Number.isFinite(hb) || now().getTime() - hb >= HEARTBEAT_STALE_MS) {
          return { status: "FAIL", reason: "heartbeat_stale" };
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

  // 6) 日志目录权限、运行用户（按各单元实际 User= 解析，禁止默认回退）与当前实例同步落盘凭据。
  const getUnitUser = (unitName) => {
    if (typeof options.runUser === "string" && options.runUser.trim().length > 0) return options.runUser.trim();
    const uInfo = unitFileInfos.get(unitName);
    const fromParsed = uInfo?.parsed?.service?.user?.trim() ?? "";
    if (fromParsed.length > 0) return fromParsed;
    const fromProps = typeof uInfo?.props?.User === "string" ? uInfo.props.User.trim() : "";
    if (fromProps.length > 0) return fromProps;
    return "";
  };
  const resolvedUserCache = new Map();
  const resolveRoleUserIds = async (user) => {
    if (options.userIds !== undefined) return options.userIds;
    if (!user) throw Object.assign(new Error("unit User missing"), { code: "USER_UNRESOLVED" });
    if (!resolvedUserCache.has(user)) {
      resolvedUserCache.set(user, await runBounded((signal, timeoutMs) => resolveUserIds(user, { signal, timeoutMs })));
    }
    return resolvedUserCache.get(user);
  };
  const statCache = new Map();
  await runCheck("logs:permissions", async () => {
    if (unitReadError !== null) return { status: "FAIL", reason: unitReadError.reason };
    const cleanupUser = getUnitUser("football-log-cleanup.service");
    let cleanupUserIds;
    try {
      cleanupUserIds = await resolveRoleUserIds(cleanupUser);
    } catch (error) {
      return { status: "FAIL", reason: `run_user_${errorReason(error, "user_unresolved")}:cleanup` };
    }
    for (const role of MAIN_SERVICE_ROLES) {
      const roleUser = getUnitUser(roleUnitMap[role]);
      let roleUserIds;
      try {
        roleUserIds = await resolveRoleUserIds(roleUser);
      } catch (error) {
        return { status: "FAIL", reason: `run_user_${errorReason(error, "user_unresolved")}:${role}` };
      }
      const dir = logDirs[role];
      let info;
      try {
        info = await statPath(dir);
      } catch (error) {
        return { status: "FAIL", reason: `log_dir_unreadable:${role}:${errorReason(error, "unavailable")}` };
      }
      statCache.set(dir, info);
      if (!info.isDirectory) return { status: "FAIL", reason: `log_dir_not_directory:${role}` };
      if (!hasRwxPermission(info, roleUserIds) || !hasRwxPermission(info, cleanupUserIds)) {
        return { status: "FAIL", reason: `log_dir_not_writable:${role}` };
      }
    }
    return { status: "PASS", reason: "log_dirs_writable" };
  });

  const evidenceRoles = mode === "rehearsal" ? ["api", "ops"] : ["api", "worker", "ops", "periodic"];
  for (const role of evidenceRoles) {
    await runCheck(`logs:evidence:${role}`, async (signal) => {
      let roleUserIds = null;
      try {
        roleUserIds = await resolveRoleUserIds(getUnitUser(roleUnitMap[role]));
      } catch {
        roleUserIds = null;
      }
      const dir = logDirs[role];
      try {
        await readDir(dir);
      } catch (error) {
        return { status: "FAIL", reason: `log_evidence_unreadable:${errorReason(error, "unavailable")}` };
      }

      const periodicPendingFirst = role === "periodic"
        && periodicScheduleVerdict !== null
        && periodicScheduleVerdict.status === "PENDING"
        && (periodicScheduleVerdict.reason === "first_execution_pending" || periodicScheduleVerdict.reason === "execution_pending");

      const evidencePath = join(dir, EVIDENCE_FILENAME);
      try {
        const info = await lstatPath(evidencePath);
        if (info.isSymbolicLink || !info.isFile) {
          return { status: "FAIL", reason: "log_evidence_not_regular" };
        }
        if (roleUserIds !== null && !hasReadPermission(info, roleUserIds)) {
          return { status: "FAIL", reason: "log_evidence_permission:permission_denied" };
        }
      } catch (error) {
        const reason = errorReason(error, "unreadable");
        if (reason === "not_found" && periodicPendingFirst) {
          return { status: "PENDING", reason: "first_periodic_execution_pending" };
        }
        return { status: "FAIL", reason: reason === "not_found" ? "build_evidence_missing" : `log_evidence_permission:${reason}` };
      }

      let rawEvidence;
      try {
        rawEvidence = await readTextFile(evidencePath, signal);
      } catch (error) {
        const reason = errorReason(error, "unreadable");
        if (reason === "not_found" && periodicPendingFirst) {
          return { status: "PENDING", reason: "first_periodic_execution_pending" };
        }
        return { status: "FAIL", reason: `log_evidence_${reason}` };
      }

      let record;
      try {
        record = JSON.parse(rawEvidence);
      } catch {
        return periodicPendingFirst
          ? { status: "PENDING", reason: "first_periodic_execution_pending" }
          : { status: "FAIL", reason: "log_evidence_malformed" };
      }
      if (record === null || typeof record !== "object") {
        return { status: "FAIL", reason: "log_evidence_malformed" };
      }

      if (record.role !== role
        || record.build !== build
        || record.event !== EXPECTED_EVIDENCE_EVENTS[role]) {
        if (periodicPendingFirst) return { status: "PENDING", reason: "first_periodic_execution_pending" };
        return { status: "FAIL", reason: "build_evidence_mismatch" };
      }
      const evTimestampMs = parseTimeMs(String(record.timestamp ?? ""));
      const evInstance = typeof record.instance_id === "string" ? record.instance_id.trim() : "";
      if (evTimestampMs === null || evInstance.length === 0) {
        if (periodicPendingFirst) return { status: "PENDING", reason: "first_periodic_execution_pending" };
        return { status: "FAIL", reason: "log_evidence_malformed" };
      }

      if (role === "periodic") {
        if (periodicPendingFirst) return { status: "PENDING", reason: "first_periodic_execution_pending" };
        if (!resolvedPeriodicInstanceId || evInstance !== resolvedPeriodicInstanceId) {
          return { status: "FAIL", reason: "log_evidence_instance_mismatch" };
        }
        const minTs = periodicStartedAtMs ?? periodicTimerActiveSinceMs;
        if (minTs !== null && evTimestampMs < minTs - 5_000) {
          return { status: "FAIL", reason: "log_evidence_stale" };
        }
      } else {
        const expectedInv = invocationByRole.get(role) ?? "";
        const expectedStartMs = startTimeByRole.get(role) ?? null;
        if (!expectedInv || evInstance !== expectedInv) {
          return { status: "FAIL", reason: "log_evidence_instance_mismatch" };
        }
        if (expectedStartMs !== null && evTimestampMs < expectedStartMs - 5_000) {
          return { status: "FAIL", reason: "log_evidence_stale" };
        }
      }

      return { status: "PASS", reason: "build_evidence_found" };
    });
  }

  const hasFail = checks.some((check) => check.status === "FAIL");
  const hasPending = checks.some((check) => check.status === "PENDING");
  const result = hasFail ? "FAIL" : hasPending ? "PENDING" : "PASS";
  return { mode, result, checks };
  } finally {
    clearTimeout(rootTimer);
  }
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
  const totalBudget = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  let emitted = false;
  let guardTimer = null;
  const emitOnce = (result) => {
    if (emitted) return result.result === "PASS" ? 0 : result.result === "PENDING" ? 3 : 1;
    emitted = true;
    if (guardTimer !== null) clearTimeout(guardTimer);
    if (parsed.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(`${formatMainReleaseCheckText(result)}\n`);
    }
    return result.result === "PASS" ? 0 : result.result === "PENDING" ? 3 : 1;
  };
  const timeoutPromise = new Promise((resolvePromise) => {
    guardTimer = setTimeout(() => {
      resolvePromise(emitOnce({
        mode: parsed.mode,
        result: "FAIL",
        checks: [{ name: "total_budget", status: "FAIL", reason: "total_timeout", duration_ms: totalBudget }],
      }));
    }, totalBudget + 1_000);
    if (typeof guardTimer.unref === "function") guardTimer.unref();
  });
  return await Promise.race([
    runMainReleaseCheck({ ...options, mode: parsed.mode }).then((result) => emitOnce(result)),
    timeoutPromise,
  ]);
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
