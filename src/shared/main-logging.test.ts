import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOG_SERVICE_DIR,
  LOG_SERVICE_PREFIX,
  cleanupArchiveLogs,
  createServiceLogger,
  isLogServiceKey,
  isMainLogServiceKey,
  type ServiceLogger,
} from "./service-logging.js";
import {
  MAIN_LOG_QUEUE_LIMITS,
  MAIN_LOG_STATE_FILENAME,
  MainLogConfigError,
  createMainLogger,
  resolveConfiguredMainLogService,
} from "./main-logging.js";

const DIRS: string[] = [];
function tempDir(prefix = "football-main-log-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  DIRS.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function linesOf(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function activeFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => /\.log$/.test(name) && !name.includes("_end-"));
}

describe("main logging registry and wrapper (MA-02/MA-03)", () => {
  it("registers all five A roles with matching directories, prefixes and queue/timeout limits", () => {
    expect(isLogServiceKey("api")).toBe(true);
    expect(isLogServiceKey("watchdog")).toBe(true);
    expect(isLogServiceKey("unknown")).toBe(false);
    for (const role of ["api", "worker", "ops", "periodic", "watchdog"] as const) {
      expect(isMainLogServiceKey(role)).toBe(true);
      expect(LOG_SERVICE_PREFIX[role]).toBe(`football-${role}`);
      expect(LOG_SERVICE_DIR[role]).toBe(`/var/log/football/${role}`);
    }
    // 既有 B 角色保持兼容
    expect(LOG_SERVICE_PREFIX.collector).toBe("football-collector");
    expect(LOG_SERVICE_DIR.relay).toBe("/var/log/football/relay");
    expect(MAIN_LOG_QUEUE_LIMITS).toEqual({
      api: { timeoutStopSec: 30, queueMaxBytes: 8 * 1024 * 1024, queueMaxRecords: 8192, closeBudgetMs: 3_000 },
      worker: { timeoutStopSec: 20, queueMaxBytes: 4 * 1024 * 1024, queueMaxRecords: 4096, closeBudgetMs: 3_000 },
      ops: { timeoutStopSec: 30, queueMaxBytes: 2 * 1024 * 1024, queueMaxRecords: 2048, closeBudgetMs: 3_000 },
      periodic: { timeoutStopSec: 120, queueMaxBytes: 4 * 1024 * 1024, queueMaxRecords: 4096, closeBudgetMs: 5_000 },
      watchdog: { timeoutStopSec: 10, queueMaxBytes: 512 * 1024, queueMaxRecords: 512, closeBudgetMs: 1_000 },
    });
  });

  it("reads FOOTBALL_LOG_SERVICE: missing disables file logging, mismatched/invalid role is a config error", () => {
    expect(resolveConfiguredMainLogService("api", {})).toBeNull();
    expect(resolveConfiguredMainLogService("api", { FOOTBALL_LOG_SERVICE: "api" })).toBe("api");
    expect(() => resolveConfiguredMainLogService("api", { FOOTBALL_LOG_SERVICE: "worker" })).toThrow(MainLogConfigError);
    expect(() => resolveConfiguredMainLogService("api", { FOOTBALL_LOG_SERVICE: "bogus" })).toThrow(MainLogConfigError);
  });

  it("writes node A, service role, build and whitelisted fields; drops unknown fields and secrets", async () => {
    const dir = tempDir();
    const logger = await createMainLogger({
      role: "api",
      dir,
      env: { FOOTBALL_BUILD: "build-42", FOOTBALL_LOG_LEVEL: "debug", FOOTBALL_WATCHTOKEN: "very-secret-token" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    logger.log({
      level: "info",
      event: "api_request_completed",
      request_id: "req-1",
      method: "GET",
      route: "/v1/matches/:id",
      status: 200,
      duration_ms: 12.5,
      raw_url: "/v1/matches/123?code=secret",
      authorization: "Bearer very-secret-token",
      message: "Bearer very-secret-token postgres://user:pass@db/football",
    });
    logger.log({ level: "debug", event: "api_request_stage", request_id: "req-1", stage: "route", route: "/v1/matches/:id" });
    await logger.close();
    const files = activeFiles(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^football-api_\d{8}T\d{9}Z_000001\.log$/);
    const lines = linesOf(join(dir, files[0]!));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      timestamp: "2026-12-18T08:30:45.123Z",
      level: "info",
      service: "football-api",
      node: "A",
      build: "build-42",
      event: "api_request_completed",
      request_id: "req-1",
      method: "GET",
      route: "/v1/matches/:id",
      status: 200,
      duration_ms: 12.5,
    });
    expect(lines[0]).not.toHaveProperty("raw_url");
    expect(lines[0]).not.toHaveProperty("authorization");
    expect(String(lines[0]?.message)).not.toContain("very-secret-token");
    expect(String(lines[0]?.message)).not.toContain("user:pass");
    expect(lines[1]).toMatchObject({ level: "debug", event: "api_request_stage", route: "/v1/matches/:id" });
    expect(logger.getStats().dropped_total).toBe(0);
  });

  it("keeps an injected test logger", async () => {
    const stats = {
      queued_records: 0, queued_bytes: 0, dropped_total: 0, dropped_debug: 0, dropped_other: 0,
      dropped_info: 0, dropped_warn: 0, dropped_error: 0, dropped_bytes: 0,
      archived_total: 0, archive_failures_total: 0, write_failures_total: 0,
    };
    const injected: ServiceLogger = {
      service: "ops",
      dir: "/tmp/injected",
      mode: "debug",
      log: vi.fn(),
      flush: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      getStats: vi.fn(() => stats),
    };
    const logger = await createMainLogger({ role: "ops", env: {}, logger: injected });
    logger.log({ event: "ops_started" });
    expect(injected.log).toHaveBeenCalledWith({ event: "ops_started" });
    expect(logger.getStats()).toBe(stats);
    await logger.flush();
    await logger.close();
    await logger.close();
    expect(injected.flush).toHaveBeenCalledTimes(1);
    expect(injected.close).toHaveBeenCalledTimes(1);
  });

  it("supports all A event names and fields in info/debug mode snapshot", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "periodic",
      dir,
      node: "A",
      build: "b",
      env: { FOOTBALL_LOG_LEVEL: "debug" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const entries = [
      { level: "info", event: "api_started", host: "127.0.0.1", port: 8787 },
      { level: "info", event: "api_request_completed", request_id: "r", method: "GET", route: "/v1/matches", status: 200, duration_ms: 1 },
      { level: "warn", event: "api_request_aborted", request_id: "r2", method: "GET", route: "unmatched", status: 499, reason: "client_disconnected" },
      { level: "info", event: "api_stopped", signal: "SIGTERM", exit_code: 0 },
      { level: "debug", event: "api_request_stage", request_id: "r", stage: "route" },
      { level: "info", event: "worker_tick_summary", task_id: "t1", status: "ok", exit_code: 0, duration_ms: 5 },
      { level: "debug", event: "worker_schedule_decision", mode: "active", delay_ms: 1000, reason: "scheduled" },
      { level: "info", event: "ops_state_changed", from: "B", to: "C", reason: "probe_failed" },
      { level: "debug", event: "ops_probe_summary", count: 2, status: "complete" },
      { level: "info", event: "periodic_completed", task_id: "t2", exit_code: 0, duration_ms: 20 },
      { level: "error", event: "periodic_failed", task_id: "t2", error_code: "DB_DOWN" },
      { level: "debug", event: "periodic_task_stage", task_id: "t2", stage: "execute" },
      { level: "warn", event: "watchdog_stale", count: 1, stale: ["A:ops"], reason: "heartbeat_stale" },
      { level: "info", event: "watchdog_recovered", count: 1, recovered_alerts: ["A:ops"], reason: "heartbeat_recovered" },
      { level: "info", event: "watchdog_summary", checked: 4, count: 0, noted: 0, fallback_email_sent: false },
      { level: "debug", event: "watchdog_checked", checked: 4, count: 0, status: "healthy" },
      { level: "info", event: "api_request_completed", request_id: "r3", route: "/v1/matches", status: 500, dropped_count: 2, unknown_field: "DROP_ME" },
    ];
    for (const entry of entries) logger.log(entry);
    await logger.close();
    const lines = linesOf(join(dir, activeFiles(dir)[0]!));
    const events = lines.map((line) => line.event);
    for (const event of [
      "api_started", "api_request_completed", "api_request_aborted", "api_stopped", "api_request_stage",
      "worker_tick_summary", "worker_schedule_decision", "ops_state_changed", "ops_probe_summary",
      "periodic_completed", "periodic_failed", "periodic_task_stage", "watchdog_stale",
      "watchdog_recovered", "watchdog_summary", "watchdog_checked",
    ]) {
      expect(events).toContain(event);
    }
    expect(lines.find((line) => line.event === "watchdog_stale")).toMatchObject({ level: "warn", count: 1, reason: "heartbeat_stale" });
    expect(lines.find((line) => line.event === "watchdog_checked")).toMatchObject({ level: "debug", checked: 4 });
    expect(lines.find((line) => line.request_id === "r3")).not.toHaveProperty("unknown_field");
    expect(lines.find((line) => line.request_id === "r3")).toMatchObject({ dropped_count: 2 });
  });
});


  it("defaults to info and warns once when FOOTBALL_LOG_LEVEL is missing", async () => {
    const dir = tempDir();
    const logger = await createMainLogger({
      role: "ops",
      dir,
      env: { FOOTBALL_BUILD: "b" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    logger.log({ level: "debug", event: "ops_probe_summary", count: 2 });
    logger.log({ level: "info", event: "ops_started" });
    await logger.close();
    const lines = linesOf(join(dir, activeFiles(dir)[0]!));
    expect(lines.map((line) => line.event)).toEqual(["logging_level_missing", "ops_started"]);
    expect(lines[0]).toMatchObject({ level: "warn", service: "football-ops", node: "A" });
  });

describe("per-role archive cleanup isolation (MA-04)", () => {
  it("only deletes matching role archives in its own directory", async () => {
    const apiDir = tempDir();
    const workerDir = tempDir();
    const now = new Date("2026-12-29T08:30:45.123Z");
    const old = "football-api_20261218T083045123Z_000001_end-20261218T090001456Z.log.gz";
    const oldWorker = "football-worker_20261218T083045123Z_000001_end-20261218T090001456Z.log.gz";
    writeFileSync(join(apiDir, old), "x");
    writeFileSync(join(workerDir, oldWorker), "x");
    writeFileSync(join(apiDir, oldWorker), "foreign");
    const result = await cleanupArchiveLogs({ dir: apiDir, service: "api", now });
    expect(result.removed).toEqual([old]);
    expect(existsSync(join(apiDir, old))).toBe(false);
    expect(existsSync(join(apiDir, oldWorker))).toBe(true);
    expect(existsSync(join(workerDir, oldWorker))).toBe(true);
  });
});

describe("short task state fast path and recovery (MA-04)", () => {
  it("keeps a hidden atomic state file and resumes the active file across short runs without scanning history", async () => {
    const dir = tempDir();
    const env = { FOOTBALL_BUILD: "build-1", FOOTBALL_LOG_LEVEL: "info" };
    const now = () => new Date("2026-12-18T09:00:00.000Z");
    const first = await createMainLogger({ role: "periodic", dir, env, now });
    first.log({ level: "info", event: "periodic_started", task_id: "1" });
    await first.close();
    const statePath = join(dir, MAIN_LOG_STATE_FILENAME);
    expect(existsSync(statePath)).toBe(true);
    const state1 = JSON.parse(readFileSync(statePath, "utf8"));
    expect(state1).toMatchObject({ version: 1, status: "clean", pending: [] });
    expect(state1.active).toMatch(/^football-periodic_.*\.log$/);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const second = await createMainLogger({ role: "periodic", dir, env, now });
    second.log({ level: "info", event: "periodic_completed", task_id: "2" });
    await second.close();
    expect(activeFiles(dir)).toHaveLength(1);
    const lines = linesOf(join(dir, activeFiles(dir)[0]!));
    expect(lines.map((line) => line.task_id)).toEqual(["1", "2"]);
    expect(JSON.parse(readFileSync(statePath, "utf8")).active).toBe(activeFiles(dir)[0]);
  });

  it("three short tasks: second seals and third recovers interrupted compression and stale temp", async () => {
    const dir = tempDir();
    const now = () => new Date("2026-12-18T09:00:00.000Z");
    const stateFile = join(dir, MAIN_LOG_STATE_FILENAME);
    const base = {
      service: "periodic" as const,
      dir,
      node: "A",
      build: "b",
      stateFile,
      now,
      maxBytes: 750,
      maxRecordBytes: 4096,
      compressionBackoffMs: 10,
      stderr: { write: () => undefined },
      inlineCleanup: false,
    };
    const run1 = await createServiceLogger(base);
    run1.log({ level: "info", event: "periodic_started", task_id: "task-one", message: "a".repeat(450) });
    await run1.close();
    const firstActive = activeFiles(dir)[0]!;
    expect(firstActive).toMatch(/_000001\.log$/);

    // 第二轮封存第一份活动文件；目标 gzip 路径被目录占住，压缩失败保留待办与退避状态。
    const pendingName = firstActive.replace(/\.log$/, "_end-20261218T090000000Z.log");
    mkdirSync(`${join(dir, pendingName)}.gz`);
    const run2 = await createServiceLogger(base);
    run2.log({ level: "info", event: "periodic_completed", task_id: "task-two" });
    await run2.close();
    expect(existsSync(join(dir, pendingName))).toBe(true);
    const state2 = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state2.pending.some((row: { name: string; attempts: number }) => row.name === pendingName && row.attempts >= 1)).toBe(true);
    const secondActive = activeFiles(dir).find((name) => name.endsWith(".log") && name.includes("_000002"))!;
    expect(secondActive).toBeDefined();

    // 第三轮：模拟上次压缩中断（dirty 状态 + 遗留临时包），移除障碍后应扫描恢复并压缩。
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const staleTemp = `.${pendingName}.gz.${exited.pid}.deadbeef.tmp`;
    writeFileSync(join(dir, staleTemp), "partial");
    writeFileSync(stateFile, JSON.stringify({ ...state2, status: "dirty" }), { mode: 0o640 });
    rmSync(`${join(dir, pendingName)}.gz`, { recursive: true });

    const run3 = await createServiceLogger(base);
    run3.log({ level: "info", event: "periodic_started", task_id: "task-three" });
    await run3.close();
    expect(existsSync(join(dir, pendingName))).toBe(false);
    expect(existsSync(join(dir, staleTemp))).toBe(false);
    const archive = `${join(dir, pendingName)}.gz`;
    expect(existsSync(archive)).toBe(true);
    const archived = gunzipSync(readFileSync(archive)).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(archived.map((line) => line.task_id)).toEqual(["task-one"]);
    const remainingActive = linesOf(join(dir, secondActive));
    expect(remainingActive.filter((line) => line.task_id !== undefined).map((line) => line.task_id)).toEqual(["task-two", "task-three"]);
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({ status: "clean", pending: [] });
  });
});
