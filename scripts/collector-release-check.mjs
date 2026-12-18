#!/usr/bin/env node
/**
 * 发布检查：分别确认 football-collector 与 football-relay 实际健康，而不是只看 football.target active。
 * 任一项失败返回非 0，并在输出中明确服务名；检查过程只读，不会停止健康进程。
 */
import net from "node:net";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HTTP_CHECK_TIMEOUT_MS = 5000;
const HEALTHY_RELAY_STAGES = new Set(["monitoring", "recovered"]);

function envValue(env, key, fallback = "") {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function defaultSystemctlState(unit) {
  try {
    const result = await exec("systemctl", ["is-active", unit], { timeout: 5000 });
    return String(result.stdout ?? "").trim() || "unknown";
  } catch (error) {
    const stdout = typeof error === "object" && error !== null && "stdout" in error ? String(error.stdout ?? "").trim() : "";
    return stdout || "inactive";
  }
}

async function defaultSystemctlInvocationId(unit) {
  try {
    const result = await exec("systemctl", ["show", unit, "--property=InvocationID", "--value"], { timeout: 5000 });
    const value = String(result.stdout ?? "").trim().replace(/^InvocationID=/, "");
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function defaultFetchReady(url, token, timeoutMs = HTTP_CHECK_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: controller.signal,
      redirect: "error",
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithTotalTimeout(fetchReady, url, token, timeoutMs) {
  let timer = null;
  const callPromise = Promise.resolve().then(() => fetchReady(url, token, timeoutMs));
  callPromise.catch(() => undefined);
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([callPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function defaultTcpConnect(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function runCollectorReleaseCheck(options = {}) {
  const env = options.env ?? process.env;
  const systemctlState = options.systemctlState ?? defaultSystemctlState;
  const systemctlInvocationId = options.systemctlInvocationId ?? defaultSystemctlInvocationId;
  const fetchReady = options.fetchReady ?? defaultFetchReady;
  const tcpConnect = options.tcpConnect ?? defaultTcpConnect;
  const readStateFile = options.readStateFile ?? ((path) => readFile(path, "utf8"));
  const now = options.now ?? (() => new Date());
  const httpTimeoutMs = positiveNumber(options.httpTimeoutMs, HTTP_CHECK_TIMEOUT_MS);
  const checks = [];

  for (const service of ["football-collector.service", "football-relay.service"]) {
    try {
      const state = await systemctlState(service);
      checks.push({
        name: `systemd:${service}`,
        service,
        ok: state === "active",
        detail: state === "active" ? "active" : `state=${state}`,
      });
    } catch {
      checks.push({ name: `systemd:${service}`, service, ok: false, detail: "state=unknown" });
    }
  }

  const collectorHost = envValue(env, "COLLECTOR_HOST", "127.0.0.1");
  const collectorPort = positiveNumber(envValue(env, "COLLECTOR_PORT", "8790"), 8790);
  const readyUrl = envValue(env, "COLLECTOR_READY_URL", `http://${collectorHost}:${collectorPort}/readyz`);
  const collectorToken = envValue(env, "COLLECTOR_AUTH_TOKEN");
  const expectedNode = envValue(env, "NODE_ID", envValue(env, "COLLECTOR_NODE_ID", ""));
  try {
    if (collectorToken.length === 0) throw new Error("missing token");
    const result = await fetchWithTotalTimeout(fetchReady, readyUrl, collectorToken, httpTimeoutMs);
    const body = result.body;
    const ready = result.status === 200 && body !== null && body.ready === true;
    const nodeOk = expectedNode.length === 0 || (body !== null && body.node === expectedNode);
    checks.push({
      name: "collector:readyz",
      service: "football-collector.service",
      ok: ready && nodeOk,
      detail: ready && nodeOk
        ? `ready node=${body?.node ?? "unknown"}`
        : `status=${result.status} ready=${String(body?.ready ?? null)} node=${String(body?.node ?? null)}`,
    });
  } catch {
    checks.push({ name: "collector:readyz", service: "football-collector.service", ok: false, detail: "readyz request failed" });
  }

  const relayHost = envValue(env, "RELAY_NOTIFY_HOST", "127.0.0.1");
  const relayPort = positiveNumber(envValue(env, "RELAY_NOTIFY_PORT", "8791"), 8791);
  const relayListening = await tcpConnect(relayHost, relayPort).catch(() => false);
  checks.push({
    name: "relay:notify-listener",
    service: "football-relay.service",
    ok: relayListening === true,
    detail: relayListening === true ? `${relayHost}:${relayPort} listening` : `${relayHost}:${relayPort} not listening`,
  });

  const aReadyUrl = envValue(env, "A_READY_URL");
  const aReadyToken = envValue(env, "A_READY_TOKEN");
  try {
    if (aReadyUrl.length === 0 || aReadyToken.length === 0) throw new Error("missing A ready config");
    const result = await fetchWithTotalTimeout(fetchReady, aReadyUrl, aReadyToken, httpTimeoutMs);
    const body = result.body;
    const ok = result.status === 200 && body !== null && body.ready === true && body.node === "A";
    checks.push({
      name: "relay:reverse-probe",
      service: "football-relay.service",
      ok,
      detail: ok ? "A ready" : `status=${result.status} ready=${String(body?.ready ?? null)} node=${String(body?.node ?? null)}`,
    });
  } catch {
    checks.push({ name: "relay:reverse-probe", service: "football-relay.service", ok: false, detail: "A ready request failed" });
  }

  const stateFile = envValue(env, "RELAY_STATE_FILE", "/var/lib/football-relay/state.json");
  try {
    const [raw, expectedInvocationRaw] = await Promise.all([
      readStateFile(stateFile),
      Promise.resolve().then(() => systemctlInvocationId("football-relay.service")).catch(() => null),
    ]);
    const state = JSON.parse(raw);
    if (state === null || typeof state !== "object" || Array.isArray(state)) {
      throw new Error("invalid state shape");
    }
    const lastChecked = typeof state.last_checked_at === "string" ? state.last_checked_at : null;
    const lastMs = lastChecked !== null && TIMESTAMP_RE.test(lastChecked) ? Date.parse(lastChecked) : NaN;
    const intervalMs = positiveNumber(envValue(env, "RELAY_INTERVAL_MS", "15000"), 15000);
    const freshMs = Math.max(60_000, intervalMs * 3);
    const nowMs = now().getTime();
    const fresh = Number.isFinite(lastMs) && nowMs - lastMs <= freshMs && nowMs - lastMs >= -60_000;
    const stageOk = typeof state.stage === "string" && HEALTHY_RELAY_STAGES.has(state.stage);
    const failuresOk = Number.isInteger(state.consecutive_failures) && state.consecutive_failures === 0;
    const successesOk = Number.isInteger(state.consecutive_successes) && state.consecutive_successes > 0;
    const expectedInvocation = typeof expectedInvocationRaw === "string" ? expectedInvocationRaw.trim() : "";
    const stateInvocation = typeof state.invocation_id === "string" ? state.invocation_id.trim() : "";
    const invocationOk = expectedInvocation.length > 0 && stateInvocation.length > 0 && stateInvocation === expectedInvocation;
    const stateHealthy = fresh && stageOk && failuresOk && successesOk && invocationOk;
    checks.push({
      name: "relay:reverse-probe-state",
      service: "football-relay.service",
      ok: stateHealthy,
      detail: stateHealthy
        ? `last_checked_at=${lastChecked} stage=${state.stage} consecutive_successes=${state.consecutive_successes} invocation_id=${stateInvocation}`
        : `fresh=${String(fresh)} stage=${String(state.stage ?? "unknown")} failures=${String(state.consecutive_failures ?? "missing")} successes=${String(state.consecutive_successes ?? "missing")} invocation_match=${String(invocationOk)}`,
    });
  } catch {
    checks.push({ name: "relay:reverse-probe-state", service: "football-relay.service", ok: false, detail: "state file unreadable" });
  }

  return { ok: checks.every((check) => check.ok), checks };
}

export function formatReleaseCheckReport(result) {
  const lines = [];
  for (const check of result.checks) {
    lines.push(`${check.ok ? "PASS" : "FAIL"} ${check.service} ${check.name} ${check.detail}`);
  }
  lines.push(result.ok ? "RESULT PASS" : "RESULT FAIL");
  return lines.join("\n");
}

async function main(argv = process.argv.slice(2)) {
  if (argv.length > 0) {
    throw new Error(`unexpected arguments: ${argv.join(" ")}`);
  }
  const fileEnv = {};
  for (const file of ["/etc/football/logging.env", "/etc/football/collector.env", "/etc/football/relay.env"]) {
    try {
      const raw = await readFile(file, "utf8");
      for (const line of raw.split("\n")) {
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
        if (match === null) continue;
        let value = match[2];
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        fileEnv[match[1]] = value;
      }
    } catch {
      // 文件不存在或不可读时回退到调用方环境变量。
    }
  }
  const result = await runCollectorReleaseCheck({ env: { ...fileEnv, ...process.env } });
  process.stdout.write(`${formatReleaseCheckReport(result)}\n`);
  return result.ok ? 0 : 1;
}

function isMainEntry(metaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || argv1.trim().length === 0) return false;
  const modulePath = realpathSync(fileURLToPath(metaUrl));
  let entryPath;
  try {
    entryPath = realpathSync(resolve(argv1));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  return modulePath === entryPath;
}

let invoked = false;
try {
  invoked = isMainEntry(import.meta.url);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    service: "football-release-check",
    event: "release_check_error",
    message: error instanceof Error ? error.message : String(error),
  })}\n`);
  process.exitCode = 1;
}
if (invoked) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        service: "football-release-check",
        event: "release_check_error",
        message: error instanceof Error ? error.message : String(error),
      })}\n`);
      process.exitCode = 1;
    });
}
