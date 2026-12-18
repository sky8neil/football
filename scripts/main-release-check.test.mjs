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

const REHEARSAL_MANIFEST = {
  host: "127.0.0.1",
  port: 5432,
  database: "football_rehearsal",
  schema: "football_rehearsal",
  namespace: "rehearsal",
  allowed_server_addrs: ["127.0.0.1"],
};

const EXPECTED_ROLE_EVENTS = {
  api: "api_started",
  worker: "jobs_worker_started",
  ops: "ops_started",
  periodic: "periodic_completed",
};

function defaultFixtureReadTextFile(path) {
  for (const role of ["api", "worker", "ops", "periodic"]) {
    if (path === join(LOG_DIRS[role], ".last-log-evidence.json")) {
      return JSON.stringify({
        role,
        build: BUILD,
        instance_id: `inv-${role}`,
        event: EXPECTED_ROLE_EVENTS[role],
        timestamp: role === "periodic" ? "2026-12-18T08:45:05.000Z" : "2026-12-18T08:59:10.000Z",
      });
    }
  }
  if (path === "/var/lib/football-periodic/last-success.json") {
    return JSON.stringify({
      instance_id: "inv-periodic",
      build: BUILD,
      started_at: "2026-12-18T08:45:00.000Z",
      finished_at: "2026-12-18T08:45:05.000Z",
    });
  }
  if (path === "/etc/football/rehearsal-db.json") {
    return JSON.stringify(REHEARSAL_MANIFEST);
  }
  return readFileSyncLocal(path);
}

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
    releaseRoot: "/home/neilxu/football/current",
    realpathPath: async (p) => p,
    bootLinkDirs: [],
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
    statPath: async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o750 }),
    lstatPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o640 }),
    readTextFile: async (path) => defaultFixtureReadTextFile(path),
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
    env: {
      ...baseEnv("rehearsal"),
      FOOTBALL_DATABASE_URL: "postgres://rehearsal:secret@127.0.0.1:5432/football_rehearsal",
      FOOTBALL_DATABASE_SCHEMA: "football_rehearsal",
      FOOTBALL_RESOURCE_NAMESPACE: "rehearsal",
    },
    envFiles: [],
    releaseRoot: "/home/neilxu/football/current",
    realpathPath: async (p) => p,
    bootLinkDirs: [],
    now: () => NOW,
    unitDir: join(ROOT, "ops/vps"),
    logDirs: LOG_DIRS,
    systemdVersion: async () => "249",
    systemctlState: async (unit) => states[unit] ?? "inactive",
    systemctlEnabled: async (unit) => enabled[unit] ?? "disabled",
    systemctlProps: async (unit) => props[unit] ?? {},
    fetchHealth: async () => ({ status: 200, bodyOk: true }),
    verifyRehearsalDatabase: async () => ({
      current_database: "football_rehearsal",
      server_addr: "127.0.0.1",
      server_port: 5432,
    }),
    loadOpsProcesses: async () => rows,
    resolveUserIds: async () => ({ uid: 1000, gid: 1000, groups: [] }),
    statPath: async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o750 }),
    lstatPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o640 }),
    readTextFile: async (path) => defaultFixtureReadTextFile(path),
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
      readTextFile: async (path) => {
        if (path === join(LOG_DIRS.api, ".last-log-evidence.json")) {
          return JSON.stringify({
            role: "api",
            build: "old-build",
            instance_id: "inv-api",
            event: "api_started",
            timestamp: "2026-12-18T08:59:10.000Z",
          });
        }
        return defaultFixtureReadTextFile(path);
      },
    }));
    expect(byName(oldBuild, "logs:evidence:api")?.reason).toBe("build_evidence_mismatch");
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

describe("Batch 1 regression: MA-R02, MA-R09, MA-R10, MA-R12, MA-R19", () => {
  it("MA-R02 allows static timers in rehearsal without independent boot links and rejects enabled/runtime/links/missing/unreadable", async () => {
    const okStatic = await runMainReleaseCheck(rehearsalFixture({
      systemctlEnabled: async (unit) => {
        if (unit === "football.target" || unit === "football-jobs.timer") return "disabled";
        if (unit === "football-log-cleanup.timer") return "enabled";
        return "static";
      },
    }));
    expect(okStatic.result, JSON.stringify(okStatic.checks.filter((c) => c.status !== "PASS"), null, 2)).toBe("PASS");

    for (const badState of ["enabled", "enabled-runtime", "not-found"]) {
      const bad = await runMainReleaseCheck(rehearsalFixture({
        systemctlEnabled: async (unit) => {
          if (unit === "football-periodic.timer") return badState;
          if (unit === "football.target" || unit === "football-jobs.timer") return "disabled";
          if (unit === "football-log-cleanup.timer") return "enabled";
          return "static";
        },
      }));
      expect(bad.result).toBe("FAIL");
      expect(byName(bad, "systemd:football-periodic.timer:independent_boot")?.status).toBe("FAIL");
    }

    const residualLink = await runMainReleaseCheck(rehearsalFixture({
      systemctlEnabled: async (unit) => (unit === "football.target" || unit === "football-jobs.timer" ? "disabled" : unit === "football-log-cleanup.timer" ? "enabled" : "static"),
      bootLinkDirs: ["/etc/systemd/system/timers.target.wants"],
      readDir: async (dir) => {
        if (dir === "/etc/systemd/system/timers.target.wants") return ["football-watchdog.timer"];
        return [`football-${basename(dir)}_20261218T083045123Z_000001.log`];
      },
    }));
    expect(residualLink.result).toBe("FAIL");
    expect(byName(residualLink, "systemd:football-watchdog.timer:independent_boot")?.status).toBe("FAIL");
  });

  it("MA-R09 rejects systemctl failures/timeouts/permission-denied/missing-binary/empty-output instead of treating them as inactive or disabled", async () => {
    const missingBinary = await runMainReleaseCheck(rehearsalFixture({
      systemctlState: async (unit) => {
        if (unit === "football-jobs.timer" || unit === "football-worker.service") {
          throw Object.assign(new Error("spawn systemctl ENOENT"), { code: "ENOENT" });
        }
        return unit === "football-api.service" || unit === "football-ops.service" || unit === "football-log-cleanup.timer" ? "active" : "inactive";
      },
    }));
    expect(missingBinary.result).toBe("FAIL");
    expect(byName(missingBinary, "systemd:football-jobs.timer")?.status).toBe("FAIL");
    expect(byName(missingBinary, "systemd:football-worker.service")?.status).toBe("FAIL");

    const busTimeout = await runMainReleaseCheck(rehearsalFixture({
      systemctlEnabled: async (unit) => {
        if (unit === "football-periodic.timer") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        return unit === "football.target" || unit === "football-jobs.timer" ? "disabled" : unit === "football-log-cleanup.timer" ? "enabled" : "static";
      },
    }));
    expect(busTimeout.result).toBe("FAIL");
    expect(byName(busTimeout, "systemd:football-periodic.timer:independent_boot")?.status).toBe("FAIL");

    const emptyOutput = await runMainReleaseCheck(rehearsalFixture({
      systemctlEnabled: async (unit) => {
        if (unit === "football-watchdog.timer") return "";
        return unit === "football.target" || unit === "football-jobs.timer" ? "disabled" : unit === "football-log-cleanup.timer" ? "enabled" : "static";
      },
    }));
    expect(emptyOutput.result).toBe("FAIL");
    expect(byName(emptyOutput, "systemd:football-watchdog.timer:independent_boot")?.status).toBe("FAIL");
  });

  it("MA-R10 ensures CLI ignores caller process.env overrides, checks per-role config consistency, and rejects post-start env changes without leaking secrets", async () => {
    const originalMode = process.env.FOOTBALL_MAIN_MODE;
    const originalBuild = process.env.FOOTBALL_BUILD;
    const originalDb = process.env.FOOTBALL_DATABASE_URL;
    process.env.FOOTBALL_MAIN_MODE = "rehearsal";
    process.env.FOOTBALL_BUILD = "evil-shell-build";
    process.env.FOOTBALL_DATABASE_URL = "postgres://evil:supersecret@127.0.0.1:5432/wrongdb";
    try {
      const { main } = await import("./main-release-check.mjs");
      const stdout = { write: vi.fn() };
      const stderr = { write: vi.fn() };
      const fixture = productionFixture({
        env: undefined,
        envFiles: undefined,
        readTextFile: async (path) => {
          if (path === "/home/neilxu/football/shared/football.env") {
            return `FOOTBALL_MAIN_MODE=production\nFOOTBALL_BUILD=${BUILD}\nFOOTBALL_WATCHDOG_COLLECTOR_NODES=B\nFOOTBALL_GATEWAY_HOST=127.0.0.1\nFOOTBALL_DATABASE_URL=postgres://user:topsecret@10.0.0.2:5432/prod\nFOOTBALL_DATABASE_SCHEMA=app\n`;
          }
          if (path === "/etc/football/logging.env") {
            return "FOOTBALL_LOG_LEVEL=info\n";
          }
          return defaultFixtureReadTextFile(path);
        },
      });
      const code = await main(["--json"], fixture, stdout, stderr);
      expect(code).toBe(0);
      const out = String(stdout.write.mock.calls[0]?.[0] ?? "");
      expect(out).not.toContain("topsecret");
      expect(out).not.toContain("supersecret");
      expect(JSON.parse(out).result).toBe("PASS");
    } finally {
      if (originalMode === undefined) delete process.env.FOOTBALL_MAIN_MODE;
      else process.env.FOOTBALL_MAIN_MODE = originalMode;
      if (originalBuild === undefined) delete process.env.FOOTBALL_BUILD;
      else process.env.FOOTBALL_BUILD = originalBuild;
      if (originalDb === undefined) delete process.env.FOOTBALL_DATABASE_URL;
      else process.env.FOOTBALL_DATABASE_URL = originalDb;
    }

    const postStartChanged = await runMainReleaseCheck(productionFixture({
      env: undefined,
      envFiles: undefined,
      readTextFile: async (path) => {
        if (path === "/home/neilxu/football/shared/football.env") {
          return `FOOTBALL_MAIN_MODE=production\nFOOTBALL_BUILD=${BUILD}\nFOOTBALL_WATCHDOG_COLLECTOR_NODES=B\nFOOTBALL_GATEWAY_HOST=127.0.0.1\n`;
        }
        if (path === "/etc/football/logging.env") return "FOOTBALL_LOG_LEVEL=info\n";
        return defaultFixtureReadTextFile(path);
      },
      statPath: async (path) => {
        if (path === "/home/neilxu/football/shared/football.env") {
          return { isDirectory: false, isFile: true, uid: 1000, gid: 1000, mode: 0o640, mtimeMs: Date.parse("2026-12-18T08:59:30.000Z") };
        }
        return { isDirectory: true, isFile: false, uid: 1000, gid: 1000, mode: 0o750, mtimeMs: Date.parse("2026-12-18T08:00:00.000Z") };
      },
    }));
    expect(postStartChanged.result).toBe("FAIL");
    expect(byName(postStartChanged, "config:env")?.status).toBe("FAIL");
  });

  it("MA-R12 validates ExecCondition across worker, periodic and watchdog, rejecting missing/reset/commented/old-path/ignore-error rules", async () => {
    const workerMissingCond = await runMainReleaseCheck(productionFixture({
      readTextFile: async (path) => {
        const text = await readFileSyncLocal(path);
        if (path.endsWith("football-worker.service")) {
          return text.replace(/^ExecCondition=.*$/m, "# ExecCondition=/usr/bin/node /home/neilxu/football/current/scripts/main-mode-check.mjs");
        }
        return text;
      },
    }));
    expect(workerMissingCond.result).toBe("FAIL");
    expect(byName(workerMissingCond, "units:installed")?.reason).toContain("football-worker.service");

    const dropInCleared = await runMainReleaseCheck(productionFixture({
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        if (unit === "football-worker.service") {
          return { ...base, FragmentPath: join(ROOT, "ops/vps", unit), DropInPaths: "/etc/systemd/system/football-worker.service.d/override.conf" };
        }
        return base;
      },
      readTextFile: async (path) => {
        if (path === "/etc/systemd/system/football-worker.service.d/override.conf") {
          return "[Service]\nExecCondition=\nExecCondition=-/usr/bin/node /home/neilxu/football/old/scripts/main-mode-check.mjs\n";
        }
        return readFileSyncLocal(path);
      },
    }));
    expect(dropInCleared.result).toBe("FAIL");
    expect(byName(dropInCleared, "units:installed")?.status).toBe("FAIL");
  });

  it("MA-R19 supports custom deploy root, current symlink, custom runUser via unit User=, and rejects NeedDaemonReload or cross-version paths", async () => {
    const customRoot = "/srv/football/current";
    const realTarget = "/srv/football/releases/v20261218";
    const renderCustomUnit = async (path) => {
      const base = await readFileSyncLocal(join(ROOT, "ops/vps", basename(path)));
      return base
        .replaceAll("/home/neilxu/football/current", customRoot)
        .replaceAll("/home/neilxu/football/shared", "/srv/football/shared")
        .replaceAll("User=neilxu", "User=appuser");
    };
    const customOk = await runMainReleaseCheck(productionFixture({
      releaseRoot: customRoot,
      env: undefined,
      envFiles: undefined,
      realpathPath: async (p) => (p.startsWith(customRoot) ? `${realTarget}${p.slice(customRoot.length)}` : p),
      readTextFile: async (path) => {
        if (path === "/srv/football/shared/football.env") {
          return `FOOTBALL_MAIN_MODE=production\nFOOTBALL_BUILD=${BUILD}\nFOOTBALL_WATCHDOG_COLLECTOR_NODES=B\nFOOTBALL_GATEWAY_HOST=127.0.0.1\n`;
        }
        if (path === "/etc/football/logging.env") return "FOOTBALL_LOG_LEVEL=info\n";
        if (path.endsWith(".json")) return defaultFixtureReadTextFile(path);
        return await renderCustomUnit(path);
      },
      resolveUserIds: async (user) => {
        if (user !== "appuser") throw new Error("unexpected user fallback");
        return { uid: 2001, gid: 2001, groups: [] };
      },
      statPath: async () => ({ isDirectory: true, isFile: false, isSymbolicLink: false, uid: 2001, gid: 2001, mode: 0o750, mtimeMs: Date.parse("2026-12-18T08:00:00.000Z") }),
      lstatPath: async () => ({ isDirectory: false, isFile: true, isSymbolicLink: false, uid: 2001, gid: 2001, mode: 0o640 }),
    }));
    expect(customOk.result, JSON.stringify(customOk.checks.filter((c) => c.status !== "PASS"), null, 2)).toBe("PASS");

    const reloadNeeded = await runMainReleaseCheck(productionFixture({
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        return unit === "football-api.service" ? { ...base, NeedDaemonReload: "yes" } : base;
      },
    }));
    expect(reloadNeeded.result).toBe("FAIL");
    expect(byName(reloadNeeded, "units:installed")?.reason).toContain("daemon_reload");
  });
});

describe("Batch 2 regression: MA-R03, MA-R11, MA-R13, MA-R14, MA-R15, MA-R20", () => {
  it("MA-R03 returns PENDING for logs:evidence:periodic only when first periodic execution is legitimately pending, and FAIL on unreadable dir or failure", async () => {
    const pendingRes = await runMainReleaseCheck(productionFixture({
      loadOpsProcesses: async () => [
        { node: "A", role: "api", instance_id: "inv-api", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z" },
        { node: "A", role: "worker", instance_id: "inv-worker", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:30.000Z" },
        { node: "A", role: "ops", instance_id: "inv-ops", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
        { node: "B", role: "collector", instance_id: "inv-b", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z" },
      ],
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        if (unit === "football-periodic.timer") return { ActiveState: "active", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z", NextElapseUSecRealtime: "2026-12-18T09:01:00.000Z" };
        if (unit === "football-periodic.service") return {};
        return base;
      },
      readTextFile: async (path) => {
        if (path.endsWith(".last-log-evidence.json")) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return defaultFixtureReadTextFile(path);
      },
      readDir: async (dir) => {
        if (dir === LOG_DIRS.periodic) return [];
        return [`football-${basename(dir)}_20261218T083045123Z_000001.log`];
      },
    }));
    expect(byName(pendingRes, "schedule:football-periodic")?.status).toBe("PENDING");
    expect(byName(pendingRes, "logs:evidence:periodic")?.status).toBe("PENDING");
    expect(byName(pendingRes, "logs:evidence:periodic")?.reason).toBe("first_periodic_execution_pending");

    // 即使首轮尚在等待，如果目录不可读依然必须 FAIL
    const badDir = await runMainReleaseCheck(productionFixture({
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        if (unit === "football-periodic.timer") return { ActiveState: "active", ActiveEnterTimestamp: "2026-12-18T08:59:00.000Z", NextElapseUSecRealtime: "2026-12-18T09:01:00.000Z" };
        if (unit === "football-periodic.service") return {};
        return base;
      },
      readDir: async (dir) => {
        if (dir === LOG_DIRS.periodic) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return [`football-${basename(dir)}_20261218T083045123Z_000001.log`];
      },
    }));
    expect(byName(badDir, "logs:evidence:periodic")?.status).toBe("FAIL");
  });

  it("MA-R11 validates rehearsal-db manifest against unit DB config and server query identity", async () => {
    const prodLike = await runMainReleaseCheck(rehearsalFixture({
      env: {
        ...baseEnv("rehearsal"),
        FOOTBALL_DATABASE_URL: "postgres://u:secret@10.0.0.99:5432/football_prod",
        FOOTBALL_DATABASE_SCHEMA: "public",
        FOOTBALL_RESOURCE_NAMESPACE: "prod",
      },
      verifyRehearsalDatabase: async () => ({
        current_database: "football_prod",
        server_addr: "10.0.0.99",
        server_port: 5432,
      }),
    }));
    expect(prodLike.result).toBe("FAIL");
    expect(byName(prodLike, "db:rehearsal")?.status).toBe("FAIL");
  });

  it("MA-R13 uses /var/lib/football-periodic/last-success.json when oneshot InvocationID is empty, rejecting missing/old/mismatch", async () => {
    const emptyInvMissingFile = await runMainReleaseCheck(productionFixture({
      readTextFile: async (path) => {
        if (path === "/var/lib/football-periodic/last-success.json") {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return defaultFixtureReadTextFile(path);
      },
      lstatPath: async (path) => {
        if (path === "/var/lib/football-periodic/last-success.json") {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return { isDirectory: false, isFile: true, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o640 };
      },
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        if (unit === "football-periodic.service") {
          return { Result: "success", ExecMainStatus: "0", ExecMainStartTimestamp: "2026-12-18T08:45:00.000Z", ExecMainExitTimestamp: "2026-12-18T08:45:05.000Z" };
        }
        return base;
      },
    }));
    expect(emptyInvMissingFile.result).toBe("FAIL");
    expect(byName(emptyInvMissingFile, "schedule:football-periodic")?.status).toBe("FAIL");

    const emptyInvMatched = await runMainReleaseCheck(productionFixture({
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        if (unit === "football-periodic.service") {
          return { Result: "success", ExecMainStatus: "0", ExecMainStartTimestamp: "2026-12-18T08:45:00.000Z", ExecMainExitTimestamp: "2026-12-18T08:45:05.000Z" };
        }
        return base;
      },
      readTextFile: async (path) => {
        if (path === "/var/lib/football-periodic/last-success.json") {
          return JSON.stringify({
            instance_id: "inv-periodic",
            build: BUILD,
            started_at: "2026-12-18T08:45:00.000Z",
            finished_at: "2026-12-18T08:45:05.000Z",
          });
        }
        return defaultFixtureReadTextFile(path);
      },
    }));
    expect(byName(emptyInvMatched, "schedule:football-periodic")?.status).toBe("PASS");
  });

  it("MA-R14 bounds preflight reads/id/systemctl/DB calls within monotonic total budget and aborts cleanly", async () => {
    const hungUser = await runMainReleaseCheck(productionFixture({
      itemTimeoutMs: 40,
      totalTimeoutMs: 120,
      resolveUserIds: () => new Promise(() => undefined),
    }));
    expect(hungUser.result).toBe("FAIL");
    expect(byName(hungUser, "logs:permissions")?.reason).toMatch(/timeout/);

    const hungUnit = await runMainReleaseCheck(productionFixture({
      itemTimeoutMs: 40,
      totalTimeoutMs: 120,
      readTextFile: () => new Promise(() => undefined),
    }));
    expect(hungUnit.result).toBe("FAIL");
    expect(hungUnit.checks.some((check) => check.status === "FAIL" && /timeout/.test(check.reason))).toBe(true);
  });

  it("MA-R20 checks regular .last-log-evidence.json against build, role, instance_id and start time, rejecting same-build stale evidence or symlinks", async () => {
    const staleSameBuild = await runMainReleaseCheck(productionFixture({
      readTextFile: async (path) => {
        if (path === join(LOG_DIRS.api, ".last-log-evidence.json")) {
          return JSON.stringify({
            role: "api",
            build: BUILD,
            instance_id: "old-inv-before-restart",
            event: "api_started",
            timestamp: "2026-12-18T08:50:00.000Z",
          });
        }
        return defaultFixtureReadTextFile(path);
      },
    }));
    expect(staleSameBuild.result).toBe("FAIL");
    expect(byName(staleSameBuild, "logs:evidence:api")?.status).toBe("FAIL");

    const symlinkEvidence = await runMainReleaseCheck(productionFixture({
      lstatPath: async (path) => {
        if (path.endsWith(".last-log-evidence.json")) {
          return { isDirectory: false, isFile: false, isSymbolicLink: true, uid: 1000, gid: 1000, mode: 0o777 };
        }
        return { isDirectory: false, isFile: true, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o640 };
      },
    }));
    expect(symlinkEvidence.result).toBe("FAIL");
    expect(byName(symlinkEvidence, "logs:evidence:api")?.status).toBe("FAIL");
  });

  it("T07 fails when build evidence is missing or outdated and passes for current-build B-only evidence", async () => {
    const missingEvidence = await runMainReleaseCheck(productionFixture({
      readTextFile: async (path) => {
        if (path.endsWith(".last-log-evidence.json")) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return defaultFixtureReadTextFile(path);
      },
      lstatPath: async (path) => {
        if (path.endsWith(".last-log-evidence.json")) {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return { isDirectory: false, isFile: true, isSymbolicLink: false, uid: 1000, gid: 1000, mode: 0o640 };
      },
    }));
    expect(missingEvidence.result).toBe("FAIL");
    expect(byName(missingEvidence, "logs:evidence:worker")?.status).toBe("FAIL");

    const wrongBuildHeartbeat = await runMainReleaseCheck(productionFixture({
      systemctlProps: async (unit) => {
        const base = await productionFixture().systemctlProps(unit);
        if (unit === "football-worker.service") {
          return { ...base, ActiveEnterTimestamp: "2026-12-18T08:40:00.000Z" };
        }
        return base;
      },
      loadOpsProcesses: async () => ([
        { node: "A", role: "api", instance_id: "inv-api", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
        { node: "A", role: "worker", instance_id: "inv-worker", build: "old-build-000", heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:30.000Z" },
        { node: "A", role: "ops", instance_id: "inv-ops", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z", next_wake_at: "2026-12-18T09:00:10.000Z" },
        { node: "A", role: "periodic", instance_id: "inv-periodic", build: BUILD, heartbeat_at: "2026-12-18T08:45:05.000Z", next_wake_at: "2026-12-18T09:00:05.000Z", tick_started_at: null },
        { node: "B", role: "collector", instance_id: "inv-b", build: BUILD, heartbeat_at: "2026-12-18T08:59:55.000Z" },
      ]),
    }));
    expect(wrongBuildHeartbeat.result).toBe("FAIL");
    expect(byName(wrongBuildHeartbeat, "heartbeat:worker")?.status).toBe("FAIL");

    const okBOnly = await runMainReleaseCheck(productionFixture());
    expect(okBOnly.result).toBe("PASS");
    expect(byName(okBOnly, "collector:B")?.status).toBe("PASS");
    expect(byName(okBOnly, "collector:C")).toBeUndefined();
  });
});

import { readFileSync as fsReadFileSync } from "node:fs";
function readFileSyncLocal(path) {
  return fsReadFileSync(path, "utf8");
}
