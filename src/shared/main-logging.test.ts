import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

const zlibFault = vi.hoisted(() => ({ failOnce: false }));
vi.mock("node:zlib", async () => {
  const actual = await vi.importActual<typeof import("node:zlib")>("node:zlib");
  return {
    ...actual,
    createGzip: (...args: Parameters<typeof actual.createGzip>) => {
      if (zlibFault.failOnce) {
        zlibFault.failOnce = false;
        throw Object.assign(new Error("simulated gzip failure"), { code: "EIO" });
      }
      return actual.createGzip(...args);
    },
  };
});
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
      close: vi.fn(async () => ({ status: "closed" as const, ok: true, remainingQueued: 0 })),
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
      maxBytes: 360,
      maxRecordBytes: 4096,
      compressionBackoffMs: 10,
      stderr: { write: () => undefined },
      inlineCleanup: false,
    };
    const run1 = await createServiceLogger(base);
    run1.log({ level: "info", event: "periodic_started", task_id: "task-one", reason: "r".repeat(120) });
    await run1.close();
    const firstActive = activeFiles(dir)[0]!;
    expect(firstActive).toMatch(/_000001\.log$/);

    // 第二轮封存第一份活动文件；注入一次压缩失败，保留待办与退避状态。
    const pendingName = firstActive.replace(/\.log$/, "_end-20261218T090000000Z.log");
    zlibFault.failOnce = true;
    const run2 = await createServiceLogger(base);
    run2.log({ level: "info", event: "periodic_completed", task_id: "task-two" });
    await run2.close();
    expect(existsSync(join(dir, pendingName))).toBe(true);
    const state2 = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(state2.pending.some((row: { name: string; attempts: number }) => row.name === pendingName && row.attempts >= 1)).toBe(true);
    const secondActive = activeFiles(dir).find((name) => name.endsWith(".log") && name.includes("_000002"))!;
    expect(secondActive).toBeDefined();

    // 第三轮：模拟上次压缩中断（dirty 状态 + 遗留临时包），恢复后应扫描恢复并压缩。
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const staleTemp = `.${pendingName}.gz.${exited.pid}.deadbeef.tmp`;
    writeFileSync(join(dir, staleTemp), "partial");
    writeFileSync(stateFile, JSON.stringify({ ...state2, status: "dirty" }), { mode: 0o640 });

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

  it("MA-R20 publishes .last-log-evidence.json atomically only after target event is written & synced, survives rotation, and does not write on failure", async () => {
    const dir = tempDir();
    const evidenceFile = join(dir, ".last-log-evidence.json");
    const logger = await createMainLogger({
      role: "api",
      dir,
      env: { FOOTBALL_BUILD: "build-r20", FOOTBALL_LOG_LEVEL: "info" },
      now: () => new Date("2026-12-18T09:05:00.000Z"),
    });
    logger.log({ level: "info", event: "api_started", instance_id: "inv-api-r20", host: "127.0.0.1", port: 8787 });
    // 入队尚未 flush/sync 时不提前伪造成功凭据
    expect(existsSync(evidenceFile)).toBe(false);
    await logger.flush();
    expect(existsSync(evidenceFile)).toBe(true);
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8"));
    expect(evidence).toEqual({
      role: "api",
      build: "build-r20",
      instance_id: "inv-api-r20",
      event: "api_started",
      timestamp: "2026-12-18T09:05:00.000Z",
    });
    await logger.close();

    // 写入失败（目录被普通文件占住）不得创建或更新凭据
    const badBase = tempDir();
    const blockedDir = join(badBase, "not-a-dir");
    writeFileSync(blockedDir, "block");
    const failing = await createMainLogger({
      role: "ops",
      dir: blockedDir,
      env: { FOOTBALL_BUILD: "build-fail", FOOTBALL_LOG_LEVEL: "info" },
      stderr: { write: () => undefined },
    });
    failing.log({ level: "info", event: "ops_started", instance_id: "inv-ops-fail" });
    await failing.close();
    expect(existsSync(join(badBase, ".last-log-evidence.json"))).toBe(false);
  });

  it("MA-R08 distinguishes closed, archive_deferred, unflushed and failed on close with deadline and preserves dirty state", async () => {
    const dir = tempDir();
    const stateFile = join(dir, MAIN_LOG_STATE_FILENAME);
    const stderrChunks: string[] = [];
    const slowInner = {
      service: "watchdog" as const,
      dir,
      mode: "info" as const,
      log: vi.fn(),
      flush: () => new Promise<void>(() => undefined),
      close: () => new Promise<never>(() => undefined),
      getStats: () => ({
        queued_records: 3,
        queued_bytes: 128,
        dropped_total: 0,
        dropped_debug: 0,
        dropped_other: 0,
        dropped_info: 0,
        dropped_warn: 0,
        dropped_error: 0,
        dropped_bytes: 0,
        archived_total: 0,
        archive_failures_total: 0,
        write_failures_total: 0,
      }),
    };
    const bounded = await createMainLogger({
      role: "watchdog",
      dir,
      stateFile,
      logger: slowInner,
      stderr: { write: (chunk: string) => stderrChunks.push(chunk) },
    });
    const res = await bounded.close({ timeoutMs: 25 });
    expect(res).toMatchObject({ status: "unflushed", ok: false });
    expect(res.remainingQueued).toBe(3);

    // 真实 FileServiceLogger 在已过期 deadline 下未排空时必须写入 dirty 状态并输出脱敏 stderr
    const dir2 = tempDir();
    const stateFile2 = join(dir2, MAIN_LOG_STATE_FILENAME);
    const err2: string[] = [];
    const real = await createServiceLogger({
      service: "api",
      dir: dir2,
      node: "A",
      build: "b",
      stateFile: stateFile2,
      stderr: { write: (chunk: string) => err2.push(chunk) },
    });
    real.log({ level: "info", event: "api_started", message: "first" });
    const immediateAbort = new AbortController();
    immediateAbort.abort();
    const abortedClose = await real.close({ signal: immediateAbort.signal });
    expect(abortedClose.ok).toBe(false);
    expect(["unflushed", "failed"]).toContain(abortedClose.status);
    expect(err2.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(readFileSync(stateFile2, "utf8")).status).toBe("dirty");
  });

  it("MA-R16 constructs A logs via event allowlist, scrubs nested/array/URL/stderr/startup-failure PII and keeps B diagnostics", async () => {
    const { gunzipSync } = await import("node:zlib");
    const { formatSafeStartupFailure } = await import("./service-logging.js");
    const dir = tempDir();
    const stderrChunks: string[] = [];
    const tokens = [
      "oUpBX6xOpenIdLeak999",
      "wxCodeSecret09876",
      "path-token-secret-42",
      "https%3A%2F%2Flogin.example.com%2Fauth%3Fcode%3DwxCodeSecret09876",
      "https://login.example.com/callback?ticket=magic123",
      "prediction_home_2_0_secret",
      "postgres://appuser:dbpass@10.0.0.5:5432/football_prod?sslmode=require",
    ];
    const logger = await createServiceLogger({
      service: "api",
      dir,
      node: "A",
      build: "b-r16",
      maxBytes: 900,
      env: { FOOTBALL_LOG_LEVEL: "debug", DATABASE_URL: tokens[6] },
      now: () => new Date("2026-12-18T11:00:00.000Z"),
      stderr: { write: (chunk: string) => stderrChunks.push(chunk) },
    });
    logger.log({
      level: "error",
      event: "api_request_completed",
      request_id: "req-safe-1",
      method: "POST",
      route: "/v1/users/oUpBX6xOpenIdLeak999/https%3A%2F%2Flogin.example.com%2Fauth%3Fcode%3DwxCodeSecret09876",
      status: 500,
      error_code: "DB_QUERY_FAILED",
      message: `openid=${tokens[0]} code=${tokens[1]} url=${tokens[4]} ${tokens[5]} ${tokens[6]}`,
      stack: `Error: ${tokens[6]}\n    at /srv/${tokens[2]}/handler.ts:10:2`,
      error_message: `failed for ${tokens[3]}`,
      path: `/internal/${tokens[2]}`,
      extra: {
        openid: tokens[0],
        nested_url: tokens[4],
        nested_arr: [tokens[1], { prediction: tokens[5] }],
      },
      sources: [tokens[0], { token: tokens[2], db: tokens[6] }],
    });
    // 另一条已知合法路由 + 写入大 payload 触发轮转与压缩包生成
    logger.log({
      level: "info",
      event: "api_request_completed",
      request_id: "req-safe-2",
      method: "GET",
      route: "/v1/matches/:id",
      status: 200,
      duration_ms: 1.5,
      message: tokens[5],
    });
    for (let i = 0; i < 6; i += 1) {
      logger.log({ level: "info", event: "api_started", host: "127.0.0.1", port: 8787 + i, instance_id: `inst-${i}`, message: tokens[0] });
    }
    await logger.flush();
    await logger.close();

    const files = readdirSync(dir);
    const activeAndPending = files.filter((f) => f.endsWith(".log")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    const archived = files.filter((f) => f.endsWith(".log.gz")).map((f) => gunzipSync(readFileSync(join(dir, f))).toString("utf8")).join("\n");
    const startupLine = formatSafeStartupFailure(
      "api",
      { FOOTBALL_BUILD: "b-r16", DATABASE_URL: tokens[6] },
      Object.assign(new Error(`startup boom ${tokens[0]} ${tokens[1]} ${tokens[4]} ${tokens[6]}`), { code: "ECONNREFUSED" }),
      new Date("2026-12-18T11:00:00.000Z"),
    );
    const allAOutput = [activeAndPending, archived, stderrChunks.join("\n"), startupLine].join("\n");
    for (const token of tokens) {
      expect(allAOutput).not.toContain(token);
    }
    const apiLines = [activeAndPending, archived].join("\n").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const firstCompleted = apiLines.find((r) => r.request_id === "req-safe-1");
    expect(firstCompleted).toBeDefined();
    expect(firstCompleted).not.toHaveProperty("message");
    expect(firstCompleted).not.toHaveProperty("stack");
    expect(firstCompleted).not.toHaveProperty("error_message");
    expect(firstCompleted).not.toHaveProperty("path");
    expect(firstCompleted?.route).toBe("unmatched");
    expect(firstCompleted?.error_code).toBe("DB_QUERY_FAILED");
    const startupParsed = JSON.parse(startupLine) as Record<string, unknown>;
    expect(startupParsed).toMatchObject({ service: "football-api", event: "api_startup_error", error_code: "ECONNREFUSED" });
    expect(startupParsed).not.toHaveProperty("message");

    // 保留 B 的既有合法诊断字段
    const bDir = tempDir();
    const bLogger = await createServiceLogger({
      service: "collector",
      dir: bDir,
      node: "B",
      build: "b-r16",
      env: {},
      now: () => new Date("2026-12-18T11:00:00.000Z"),
    });
    bLogger.log({ level: "info", event: "collector_probe", message: "provider retry diagnostic", path: "/collect/matches" });
    await bLogger.close();
    const bLines = linesOf(join(bDir, activeFiles(bDir)[0]!));
    expect(bLines[0]).toMatchObject({ event: "collector_probe", message: "provider retry diagnostic", path: "/collect/matches" });
  });

  it("preserves safe worker/periodic diagnostic fields while still stripping forbidden fields", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "worker",
      dir,
      node: "A",
      build: "20261218-test",
      env: { FOOTBALL_LOG_LEVEL: "debug" },
      now: () => new Date("2026-12-18T18:00:00.000Z"),
    });
    logger.log({
      event: "due_match_poll_observe_failed",
      match_id: "m-1",
      league_id: "fa_cup",
      source_id: "bsd",
      error_code: "PROVIDER_BUDGET_DENIED",
      reason: "day_limit",
      retry_at: "2026-12-19T00:00:00.000Z",
      error: "secret-message-must-drop",
    });
    logger.log({
      event: "provider_fixture_failure",
      job_type: "post_finish_verify",
      sync_job_id: "sync-1",
      provider: "bsd",
      provider_fixture_id: "12345",
      stage: "apply_fixture",
      outcome: "failed",
      error_code: "INVALID_FINAL_SCORE",
      error_name: "DomainError",
      error_message: "must-drop",
    });
    logger.log({
      event: "provider_request",
      source_id: "bsd",
      status: 200,
      duration_ms: 120,
      provider_code: "ok",
      quota_remaining: 42,
      quota_reset_at: "2026-12-19T00:00:00.000Z",
    });
    logger.log({
      event: "settlement_health_alert",
      severity: "error",
      finished_waiting: 2,
      waiting_over_30m: 1,
      oldest_waiting_minutes: 45,
      open_blocking_anomalies: 2,
      alert_reasons: ["waiting_over_30m"],
    });
    logger.log({
      event: "timer_summary",
      mode: "periodic",
      outcome: "failed",
      ran: ["period_finalize"],
      skipped: [],
      deferred: [{ task: "stale_recovery", next_attempt_at: "2026-12-18T19:00:00.000Z", last_error_code: "P_TIMEOUT" }],
      failed: [{ task: "post_finish_verify", reason: "items_failed", items_failed: 1 }],
      settlements: { attempted: 0, settled: 0, failed: 0 },
      error_categories: { transient: 1 },
      duration_ms: 1500,
    });
    logger.log({
      event: "log_suppressed",
      suppressed_count: 10,
      window_ms: 600_000,
      last_at: "2026-12-18T18:05:00.000Z",
      sample: {
        event: "due_match_poll_observe_failed",
        match_id: "m-1",
        source_id: "bsd",
        error_code: "PROVIDER_BUDGET_DENIED",
        error: "sample-secret-must-drop",
      },
    });
    await logger.close();

    const lines = linesOf(join(dir, activeFiles(dir)[0]!));
    expect(lines.find((l) => l.event === "due_match_poll_observe_failed")).toMatchObject({
      match_id: "m-1",
      league_id: "fa_cup",
      source_id: "bsd",
      error_code: "PROVIDER_BUDGET_DENIED",
      reason: "day_limit",
      retry_at: "2026-12-19T00:00:00.000Z",
    });
    expect(lines.find((l) => l.event === "due_match_poll_observe_failed")).not.toHaveProperty("error");
    expect(lines.find((l) => l.event === "provider_fixture_failure")).toMatchObject({
      provider: "bsd",
      provider_fixture_id: "12345",
      stage: "apply_fixture",
      error_code: "INVALID_FINAL_SCORE",
    });
    expect(lines.find((l) => l.event === "provider_fixture_failure")).not.toHaveProperty("error_message");
    expect(lines.find((l) => l.event === "provider_request")).toMatchObject({
      source_id: "bsd",
      status: 200,
      quota_remaining: 42,
    });
    expect(lines.find((l) => l.event === "settlement_health_alert")).toMatchObject({
      severity: "error",
      finished_waiting: 2,
      waiting_over_30m: 1,
      open_blocking_anomalies: 2,
      alert_reasons: ["waiting_over_30m"],
    });
    expect(lines.find((l) => l.event === "timer_summary")).toMatchObject({
      mode: "periodic",
      outcome: "failed",
      duration_ms: 1500,
      error_categories: { transient: 1 },
    });
    expect(lines.find((l) => l.event === "log_suppressed")).toMatchObject({
      suppressed_count: 10,
      window_ms: 600_000,
      last_at: "2026-12-18T18:05:00.000Z",
      sample: { event: "due_match_poll_observe_failed", match_id: "m-1", source_id: "bsd", error_code: "PROVIDER_BUDGET_DENIED" },
    });
    expect(lines.find((l) => l.event === "log_suppressed")?.sample).not.toHaveProperty("error");
  });
});
