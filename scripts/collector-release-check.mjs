#!/usr/bin/env node
/**
 * 发布检查：分别确认 football-collector 与 football-relay 实际健康，而不是只看 football.target active。
 * 任一项失败返回非 0，并在输出中明确服务名；检查过程只读，不会停止健康进程。
 */
import net from "node:net";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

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

async function defaultFetchReady(url, token) {
  const response = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error",
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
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
  const fetchReady = options.fetchReady ?? defaultFetchReady;
  const tcpConnect = options.tcpConnect ?? defaultTcpConnect;
  const readStateFile = options.readStateFile ?? ((path) => readFile(path, "utf8"));
  const now = options.now ?? (() => new Date());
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
    const result = await fetchReady(readyUrl, collectorToken);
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
    const result = await fetchReady(aReadyUrl, aReadyToken);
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
    const raw = await readStateFile(stateFile);
    const state = JSON.parse(raw);
    const lastChecked = typeof state.last_checked_at === "string" ? state.last_checked_at : null;
    const lastMs = lastChecked !== null && TIMESTAMP_RE.test(lastChecked) ? Date.parse(lastChecked) : NaN;
    const intervalMs = positiveNumber(envValue(env, "RELAY_INTERVAL_MS", "15000"), 15000);
    const freshMs = Math.max(60_000, intervalMs * 3);
    const fresh = Number.isFinite(lastMs) && now().getTime() - lastMs <= freshMs && now().getTime() - lastMs >= -60_000;
    checks.push({
      name: "relay:reverse-probe-state",
      service: "football-relay.service",
      ok: fresh,
      detail: fresh ? `last_checked_at=${lastChecked} stage=${String(state.stage ?? "unknown")}` : "state stale or invalid",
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
  void argv;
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

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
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
