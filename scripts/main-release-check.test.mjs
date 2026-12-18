import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  formatMainReleaseCheckText,
  parseMainReleaseCheckArgs,
  runMainReleaseCheck,
} from "./main-release-check.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-18T09:00:00.000Z");
const BUILD = "build-123";
const LOG_DIRS = {
  api: "/tmp/football-check/api",
  worker: "/tmp/football-check/worker",
  ops: "/tmp/football-check/ops",
  periodic: "/tmp/football-check/periodic",
  watchdog: "/tmp/football-check/watchdog",
};

function baseEnv(mode = "production") {
  return {
    FOOTBALL_MAIN_MODE: mode,
    FOOTBALL_BUILD: BUILD,
    FOOTBALL_WATCHDOG_COLLECTOR_NODES: "B",
    FOOTBALL_GATEWAY_HOST: "127.0.0.1",
    FOOTBALL_LOG_LEVEL: "info",
  };
}

function productionFixture(overrides = {}) {
  const props = {
    "football-api.service": { InvocationID: "inv-api", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" },
    "football-worker.service": { InvocationID: "inv-worker", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" },
    "football-ops.service": { InvocationID: "inv-ops", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" },
    "football-periodic.timer": {
      ActiveEnterTimestamp: "2026-12-18T08:30:00.000Z",
      NextElapseUSecRealtime: "2026-12-18T09:01:00.000Z",
      LastTriggerUSec: "2026-12-18T08:45:00.000Z",
    },
    "football-periodic.service": {
      InvocationID: "inv-periodic",
      Result: "success",
      ExecMainStatus: "0",
      ExecMainExitTimestamp: "2026-12-18T08:45:05.000Z",
    },
    "football-watchdog.timer": {
      ActiveEnterTimestamp: "2026-12-18T08:30:00.000Z",
      NextElapseUSecRealtime: "2026-12-18T09:00:05.000Z",
      LastTriggerUSec: "2026-12-18T08:59:50.000Z",
    },
    "football-watchdog.service": {
      Result: "success",
      ExecMainStatus: "0",
      ExecMainExitTimestamp: "2026-12-18T08:59:51.000Z",
    },
    "football-log-cleanup.service": {
      Result: "success",
      ExecMainStatus: "0",
      ExecMainExitTimestamp: "2026-12-18T08:50:00.000Z",
    },
  };
  const rows = [
    { node: "A", role: "api", instance_id: "inv-api", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
    { node: "A", role: "worker", instance_id: "inv-worker", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:30.000Z" },
    { node: "A", role: "ops", instance_id: "inv-ops", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
    { node: "A", role: "periodic", instance_id: "inv-periodic", build: BUILD, heartbeat_at: "2026-12-18T08:45:05.000Z", next_wake_at: "2026-12-18T09:00:05.000Z", tick_started_at: null },
    { node: "B", role: "collector", instance_id: "inv-b", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z" },
  ];
  const states = {
    "football.target": "active",
    "football-api.service": "active",
    "football-worker.service": "active",
    "football-ops.service": "active",
    "football-periodic.timer": "active",
    "football-watchdog.timer": "active",
    "football-log-cleanup.timer": "active",
    "football-jobs.timer": "inactive",
  };
  const enabled = {
    "football.target": "enabled",
    "football-api.service": "static",
    "football-worker.service": "static",
    "football-ops.service": "static",
    "football-periodic.service": "static",
    "football-periodic.timer": "disabled",
    "football-watchdog.service": "static",
    "football-watchdog.timer": "disabled",
    "football-log-cleanup.timer": "enabled",
    "football-jobs.timer": "disabled",
  };
  return {
    mode: "production",
    env: baseEnv("production"),
    envFiles: [],
    now: () => NOW,
    unitDir: join(ROOT, "ops/vps"),
    logDirs: LOG_DIRS,
    systemdVersion: async () => "249",
    systemctlState: async (unit) => states[unit] ?? "inactive",
    systemctlEnabled: async (unit) => enabled[unit] ?? "disabled",
    systemctlProps: async (unit) => props[unit] ?? {},
    fetchHealth: async () => ({ status: 200, bodyOk: true }),
    loadOpsProcesses: async () => rows,
    resolveUserIds: async () => ({ uid: 1000, gid: 1000, groups: [] }),
    statPath: async () => ({ isDirectory: true, isFile: false, uid: 1000, gid: 1000, mode: 0o750 }),
    readDir: async (dir) => [`football-${basename(dir)}_20261218T083045123Z_000001.log`],
    readTail: async (path) => {
      const match = /football-([a-z]+)_/.exec(path);
      return `${JSON.stringify({ service: `football-${match?.[1] ?? "api"}`, build: BUILD, event: "started" })}\n`;
    },
    ...overrides,
  };
}

function rehearsalFixture(overrides = {}) {
  const props = {
    "football-api.service": { InvocationID: "inv-api", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" },
    "football-ops.service": { InvocationID: "inv-ops", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" },
    "football-log-cleanup.service": {
      Result: "success",
      ExecMainStatus: "0",
      ExecMainExitTimestamp: "2026-12-18T08:50:00.000Z",
    },
  };
  const rows = [
    { node: "A", role: "api", instance_id: "inv-api", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
    { node: "A", role: "ops", instance_id: "inv-ops", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
  ];
  const states = {
    "football.target": "inactive",
    "football-api.service": "active",
    "football-ops.service": "active",
    "football-worker.service": "inactive",
    "football-periodic.timer": "inactive",
    "football-watchdog.timer": "inactive",
    "football-periodic.service": "inactive",
    "football-watchdog.service": "inactive",
    "football-jobs.timer": "inactive",
    "football-log-cleanup.timer": "active",
  };
  const enabled = {
    "football.target": "disabled",
    "football-api.service": "static",
    "football-worker.service": "static",
    "football-ops.service": "static",
    "football-periodic.service": "static",
    "football-periodic.timer": "disabled",
    "football-watchdog.service": "static",
    "football-watchdog.timer": "disabled",
    "football-log-cleanup.timer": "enabled",
    "football-jobs.timer": "disabled",
  };
  return {
    mode: "rehearsal",
    env: baseEnv("rehearsal"),
    envFiles: [],
    now: () => NOW,
    unitDir: join(ROOT, "ops/vps"),
    logDirs: LOG_DIRS,
    systemdVersion: async () => "249",
    systemctlState: async (unit) => states[unit] ?? "inactive",
    systemctlEnabled: async (unit) => enabled[unit] ?? "disabled",
    systemctlProps: async (unit) => props[unit] ?? {},
    fetchHealth: async () => ({ status: 200, bodyOk: true }),
    pingDatabase: async () => true,
    loadOpsProcesses: async () => rows,
    resolveUserIds: async () => ({ uid: 1000, gid: 1000, groups: [] }),
    statPath: async () => ({ isDirectory: true, isFile: false, uid: 1000, gid: 1000, mode: 0o750 }),
    readDir: async (dir) => [`football-${basename(dir)}_20261218T083045123Z_000001.log`],
    readTail: async (path) => {
      const match = /football-([a-z]+)_/.exec(path);
      return `${JSON.stringify({ service: `football-${match?.[1] ?? "api"}`, build: BUILD, event: "started" })}\n`;
    },
    ...overrides,
  };
}

function byName(result, name) {
  return result.checks.find((check) => check.name === name);
}

describe("main release check arguments", () => {
  it("parses mode/json defaults and rejects unknown arguments", () => {
    expect(parseMainReleaseCheckArgs([])).toEqual({ mode: "production", json: false });
    expect(parseMainReleaseCheckArgs(["--mode=rehearsal", "--json"])).toEqual({ mode: "rehearsal", json: true });
    expect(() => parseMainReleaseCheckArgs(["--bogus"])).toThrow();
    expect(() => parseMainReleaseCheckArgs(["--mode=prod"])).toThrow();
  });

  it("returns exit code 2 for unknown arguments without running checks", async () => {
    const stdout = { write: vi.fn() };
    const stderr = { write: vi.fn() };
    const { main } = await import("./main-release-check.mjs");
    const code = await main(["--unknown"], {}, stdout, stderr);
    expect(code).toBe(2);
    expect(stdout.write).not.toHaveBeenCalled();
    expect(stderr.write.mock.calls[0]?.[0]).toContain("INVALID_ARGUMENTS");
  });
});

describe("main release check production", () => {
  it("passes only when target, services, timers, health, heartbeats, schedules, cleanup and logs all match", async () => {
    const result = await runMainReleaseCheck(productionFixture());
    expect(result.result, JSON.stringify(result.checks.filter((c) => c.status !== "PASS"), null, 2)).toBe("PASS");
    expect(byName(result, "config:env")?.status).toBe("PASS");
    expect(byName(result, "units:installed")?.status).toBe("PASS");
    expect(byName(result, "heartbeat:api")?.status).toBe("PASS");
    expect(byName(result, "collector:B")?.status).toBe("PASS");
    expect(byName(result, "schedule:football-periodic")?.status).toBe("PASS");
    expect(byName(result, "schedule:football-watchdog")?.status).toBe("PASS");
    expect(byName(result, "cleanup:recent_success")?.status).toBe("PASS");
    expect(byName(result, "logs:permissions")?.status).toBe("PASS");
    expect(byName(result, "logs:evidence:worker")?.status).toBe("PASS");
    const report = formatMainReleaseCheckText(result);
    expect(report).toContain("PASS config:env");
    expect(report.split("\n").at(-1)).toBe("RESULT PASS");
  });

  it("returns PENDING for first heartbeat and first execution inside grace windows, then FAIL after grace", async () => {
    const rows = [
      { node: "A", role: "ops", instance_id: "inv-ops", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
      { node: "A", role: "worker", instance_id: "inv-worker", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:30.000Z" },
      { node: "B", role: "collector", instance_id: "inv-b", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z" },
    ];
    const pending = await runMainReleaseCheck(productionFixture({
      loadOpsProcesses: async () => rows,
      systemctlProps: async (unit) => {
        if (unit === "football-api.service") return { InvocationID: "inv-api", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-periodic.timer") return { ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z", NextElapseUSecRealtime: "2026-12-18T09:01:00.000Z" };
        if (unit === "football-periodic.service") return { InvocationID: "inv-periodic" };
        if (unit === "football-watchdog.timer") return { ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z", NextElapseUSecRealtime: "2026-12-18T09:00:10.000Z" };
        if (unit === "football-watchdog.service") return {};
        if (unit === "football-worker.service") return { InvocationID: "inv-worker", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-ops.service") return { InvocationID: "inv-ops", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-log-cleanup.service") return { Result: "success", ExecMainStatus: "0", ExecMainExitTimestamp: "2026-12-18T08:50:00.000Z" };
        return {};
      },
    }));
    expect(pending.result).toBe("PENDING");
    expect(byName(pending, "heartbeat:api")?.status).toBe("PENDING");
    expect(byName(pending, "schedule:football-periodic")?.status).toBe("PENDING");
    expect(byName(pending, "schedule:football-watchdog")?.status).toBe("PENDING");

    const expired = await runMainReleaseCheck(productionFixture({
      loadOpsProcesses: async () => rows,
      now: () => new Date("2026-12-18T09:02:00.000Z"),
      systemctlProps: async (unit) => {
        if (unit === "football-log-cleanup.service") return { Result: "success", ExecMainStatus: "0", ExecMainExitTimestamp: "2026-12-18T08:50:00.000Z" };
        if (unit === "football-api.service") return { InvocationID: "inv-api", ActiveEnterTimestamp: "2026-12-18T08:55:00.000Z" };
        if (unit === "football-periodic.timer") return { ActiveEnterTimestamp: "2026-12-18T08:30:00.000Z", NextElapseUSecRealtime: "2026-12-18T08:40:00.000Z" };
        if (unit === "football-periodic.service") return { InvocationID: "inv-periodic" };
        if (unit === "football-watchdog.timer") return { ActiveEnterTimestamp: "2026-12-18T08:55:00.000Z", NextElapseUSecRealtime: "2026-12-18T08:56:00.000Z" };
        if (unit === "football-watchdog.service") return {};
        if (unit === "football-worker.service") return { InvocationID: "inv-worker", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-ops.service") return { InvocationID: "inv-ops", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        return {};
      },
    }));
    expect(expired.result).toBe("FAIL");
    expect(byName(expired, "heartbeat:api")?.status).toBe("FAIL");
  });

  it("fails on stale heartbeat, missing build/mode, legacy timer enabled, collector degradation and unreadable log dirs", async () => {
    const stale = await runMainReleaseCheck(productionFixture({
      loadOpsProcesses: async () => [
        { node: "A", role: "api", instance_id: "inv-api", build: BUILD, heartbeat_at: "2026-12-18T08:55:00.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
        { node: "A", role: "worker", instance_id: "inv-worker", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:30.000Z" },
        { node: "A", role: "ops", instance_id: "inv-ops", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
      ],
    }));
    expect(byName(stale, "heartbeat:api")?.reason).toBe("heartbeat_stale");
    expect(byName(stale, "collector:B")?.status).toBe("FAIL");
    expect(byName(stale, "collector:B")?.reason).toContain("collector_degraded");

    const noBuild = await runMainReleaseCheck(productionFixture({ env: { ...baseEnv("production"), FOOTBALL_BUILD: "" } }));
    expect(byName(noBuild, "config:env")?.reason).toBe("build_missing");

    const legacy = await runMainReleaseCheck(productionFixture({
      systemctlEnabled: async (unit) => (unit === "football-jobs.timer" ? "enabled" : unit === "football.target" || unit === "football-log-cleanup.timer" ? "enabled" : "static"),
    }));
    expect(byName(legacy, "systemd:football-jobs.timer:enabled")?.status).toBe("FAIL");

    const badLog = await runMainReleaseCheck(productionFixture({
      statPath: async () => ({ isDirectory: true, isFile: false, uid: 1000, gid: 1000, mode: 0o700 }),
    }));
    expect(byName(badLog, "logs:permissions")?.status).toBe("PASS");
    const badLog2 = await runMainReleaseCheck(productionFixture({
      statPath: async () => ({ isDirectory: true, isFile: false, uid: 2000, gid: 2000, mode: 0o750 }),
    }));
    expect(byName(badLog2, "logs:permissions")?.status).toBe("FAIL");
    expect(byName(badLog2, "logs:permissions")?.reason).toBe("log_dir_not_writable:api");
  });

  it("fails when cleanup is stale or logs lack current build evidence", async () => {
    const staleCleanup = await runMainReleaseCheck(productionFixture({
      systemctlProps: async (unit) => {
        if (unit === "football-log-cleanup.service") return { Result: "success", ExecMainStatus: "0", ExecMainExitTimestamp: "2026-12-18T07:30:00.000Z" };
        if (unit === "football-api.service") return { InvocationID: "inv-api", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-worker.service") return { InvocationID: "inv-worker", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-ops.service") return { InvocationID: "inv-ops", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z" };
        if (unit === "football-periodic.timer") return { ActiveEnterTimestamp: "2026-12-18T08:30:00.000Z", NextElapseUSecRealtime: "2026-12-18T09:01:00.000Z", LastTriggerUSec: "2026-12-18T08:45:00.000Z" };
        if (unit === "football-periodic.service") return { InvocationID: "inv-periodic", Result: "success", ExecMainStatus: "0", ExecMainExitTimestamp: "2026-12-18T08:45:05.000Z" };
        if (unit === "football-watchdog.timer") return { ActiveEnterTimestamp: "2026-12-18T08:30:00.000Z", NextElapseUSecRealtime: "2026-12-18T09:00:05.000Z", LastTriggerUSec: "2026-12-18T08:59:50.000Z" };
        if (unit === "football-watchdog.service") return { Result: "success", ExecMainStatus: "0", ExecMainExitTimestamp: "2026-12-18T08:59:51.000Z" };
        return {};
      },
    }));
    expect(byName(staleCleanup, "cleanup:recent_success")?.reason).toBe("cleanup_stale");

    const oldBuild = await runMainReleaseCheck(productionFixture({
      readTail: async (path) => {
        const match = /football-([a-z]+)_/.exec(path);
        return `${JSON.stringify({ service: `football-${match?.[1] ?? "api"}`, build: "old-build", event: "started" })}\n`;
      },
    }));
    expect(byName(oldBuild, "logs:evidence:api")?.reason).toBe("build_evidence_missing");
  });

  it("fails explicitly when config or unit files are unreadable/permission denied", async () => {
    const unreadable = await runMainReleaseCheck(productionFixture({
      envFiles: ["/home/neilxu/football/shared/football.env"],
      readTextFile: async () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
    }));
    expect(byName(unreadable, "config:env")?.status).toBe("FAIL");
    expect(byName(unreadable, "config:env")?.reason).toContain("permission_denied");

    const badUnit = await runMainReleaseCheck(productionFixture({
      unitDir: "/nonexistent/units",
    }));
    expect(byName(badUnit, "units:installed")?.status).toBe("FAIL");
  });
});

describe("main release check rehearsal", () => {
  it("passes only when target/worker/timers/oneshot/legacy are stopped and API/ops/cleanup are healthy", async () => {
    const result = await runMainReleaseCheck(rehearsalFixture());
    expect(result.result, JSON.stringify(result.checks.filter((c) => c.status !== "PASS"), null, 2)).toBe("PASS");
    expect(byName(result, "heartbeat:worker")).toBeUndefined();
    expect(byName(result, "collector:B")).toBeUndefined();
    expect(byName(result, "logs:evidence:periodic")).toBeUndefined();
  });

  it("fails if target is misstarted or an independent boot link remains", async () => {
    const targetUp = await runMainReleaseCheck(rehearsalFixture({
      systemctlState: async (unit) => (unit === "football.target" ? "active" : unit === "football-api.service" || unit === "football-ops.service" || unit === "football-log-cleanup.timer" ? "active" : "inactive"),
    }));
    expect(targetUp.result).toBe("FAIL");
    expect(byName(targetUp, "systemd:football.target")?.reason).toBe("rehearsal_target_active");

    const independentLink = await runMainReleaseCheck(rehearsalFixture({
      systemctlEnabled: async (unit) => {
        if (unit === "football-worker.service") return "enabled";
        if (unit === "football.target" || unit === "football-periodic.timer" || unit === "football-watchdog.timer" || unit === "football-jobs.timer") return "disabled";
        if (unit === "football-log-cleanup.timer") return "enabled";
        return "static";
      },
    }));
    expect(byName(independentLink, "systemd:football-worker.service:independent_boot")?.status).toBe("FAIL");
  });

  it("reports JSON result and maps PASS/PENDING/FAIL to exit codes", async () => {
    const { main } = await import("./main-release-check.mjs");
    const stdout = { write: vi.fn() };
    const stderr = { write: vi.fn() };
    const code = await main(["--mode=rehearsal", "--json"], rehearsalFixture(), stdout, stderr);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout.write.mock.calls[0][0]);
    expect(parsed.mode).toBe("rehearsal");
    expect(parsed.result).toBe("PASS");
    expect(parsed.checks.every((check) => typeof check.name === "string" && typeof check.reason === "string" && typeof check.duration_ms === "number")).toBe(true);
  });
});
