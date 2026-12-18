import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeWatchdogLogTransitions,
  loadWatchdogLoggingState,
  loadWatchdogMainLogger,
  logWatchdogTransition,
  redactLogMessage,
  runWatchdogEntrypoint,
  saveWatchdogLoggingState,
  watchdogLoggingStatePath,
} from "./ops-watchdog.mjs";

const DIRS = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "football-watchdog-"));
  DIRS.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("ops watchdog unified logging (MA-02/MA-03/MA-04)", () => {
  it("computes per node+role stale/recovered transitions and persists state atomically", () => {
    const first = computeWatchdogLogTransitions([], [
      { node: "A", role: "api" },
      { node: "A", role: "ops" },
    ]);
    expect(first.newAlerts).toEqual(["A:api", "A:ops"]);
    expect(first.recovered).toEqual([]);
    const second = computeWatchdogLogTransitions(first.currentKeys, [
      { node: "A", role: "ops" },
      { node: "A", role: "worker" },
    ]);
    expect(second.newAlerts).toEqual(["A:worker"]);
    expect(second.recovered).toEqual(["A:api"]);
  });

  it("logs stale/recovered once, throttles summary to 60 minutes and rebuilds corrupt/missing state", async () => {
    const dir = tempDir();
    const statePath = join(dir, "logging-state.json");
    const logs = [];
    const logger = { log: (entry) => logs.push(entry), flush: async () => {}, close: async () => {}, getStats: () => ({}) };
    const t0 = new Date("2026-12-18T08:00:00.000Z");
    await logWatchdogTransition({}, logger, [{ node: "A", role: "ops" }], t0, { loggingStatePath: statePath, checked: 4, noted: 0 });
    expect(logs.map((entry) => entry.event)).toEqual(["watchdog_stale", "watchdog_summary"]);
    expect(logs[0]).toMatchObject({ level: "warn", count: 1, stale: ["A:ops"] });
    expect(logs[1]).toMatchObject({ level: "info", checked: 4, count: 1 });
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ last_stale: ["A:ops"], last_summary_at: t0.toISOString() });

    logs.length = 0;
    await logWatchdogTransition({}, logger, [{ node: "A", role: "ops" }], new Date("2026-12-18T08:00:15.000Z"), { loggingStatePath: statePath });
    expect(logs).toEqual([]);

    logs.length = 0;
    await logWatchdogTransition({}, logger, [], new Date("2026-12-18T08:01:00.000Z"), { loggingStatePath: statePath });
    expect(logs.map((entry) => entry.event)).toEqual(["watchdog_recovered"]);
    expect(logs[0]).toMatchObject({ level: "info", recovered_alerts: ["A:ops"] });

    logs.length = 0;
    await logWatchdogTransition({}, logger, [], new Date("2026-12-18T09:00:00.000Z"), { loggingStatePath: statePath });
    expect(logs.map((entry) => entry.event)).toEqual(["watchdog_summary"]);

    writeFileSync(statePath, "{corrupt");
    expect(await loadWatchdogLoggingState(statePath)).toEqual({ last_stale: [], last_summary_at: null });
    logs.length = 0;
    await logWatchdogTransition({}, logger, [{ node: "B", role: "collector" }], new Date("2026-12-18T09:01:00.000Z"), { loggingStatePath: statePath });
    expect(logs.map((entry) => entry.event)).toEqual(["watchdog_stale", "watchdog_summary"]);
    await saveWatchdogLoggingState(statePath, { last_stale: ["B:collector"], last_summary_at: null });
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({ last_stale: ["B:collector"], last_summary_at: null });
  });

  it("derives logging-state.json from existing state directory and redacts messages", () => {
    expect(watchdogLoggingStatePath({ WATCHDOG_STATE_FILE: "/var/lib/football-watchdog/alert.json" }))
      .toBe("/var/lib/football-watchdog/logging-state.json");
    const redacted = redactLogMessage(
      { FOOTBALL_DATABASE_URL: "postgres://user:secret@db/football", FOOTBALL_SMTP_PASS: "smtp-secret" },
      "connect postgres://user:secret@db/football token Bearer abc123 smtp-secret mail ops@example.com https://api.example.com/x?token=1",
    );
    expect(redacted).not.toContain("secret@db");
    expect(redacted).not.toContain("smtp-secret");
    expect(redacted).not.toContain("abc123");
    expect(redacted).not.toContain("ops@example.com");
    expect(redacted).not.toContain("token=1");
  });

  it("keeps manual CLI without FOOTBALL_LOG_SERVICE, rejects role mismatch and continues when dist import fails", async () => {
    expect(await loadWatchdogMainLogger({})).toEqual({ logger: null, configError: null });
    const mismatch = await loadWatchdogMainLogger({ FOOTBALL_LOG_SERVICE: "worker" });
    expect(mismatch.logger).toBeNull();
    expect(mismatch.configError).toMatchObject({ event: "watchdog_startup_error", error_code: "INVALID_LOG_SERVICE" });
    expect(mismatch.configError.message).not.toContain("worker");
    const importFailed = await loadWatchdogMainLogger({ FOOTBALL_LOG_SERVICE: "watchdog" }, { dir: tempDir() });
    // 单元测试环境未构建 dist 时走降级；构建后也仍是合法对象，不抛异常且隔离到临时目录。
    expect(importFailed.configError).toBeNull();
    expect(importFailed.logger === null || typeof importFailed.logger.log === "function").toBe(true);
    await importFailed.logger?.close();
  });

  it("exits non-zero on role mismatch without touching database and keeps stderr sanitized", async () => {
    const writes = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const exit = vi.fn();
    await runWatchdogEntrypoint({
      env: { FOOTBALL_LOG_SERVICE: "api", FOOTBALL_DATABASE_URL: "postgres://user:secret@db/f", FOOTBALL_DATABASE_SCHEMA: "s" },
      exit,
      now: () => new Date("2026-12-18T08:00:00.000Z"),
    });
    expect(exit).toHaveBeenCalledWith(1);
    const record = JSON.parse(writes[0].trim());
    expect(record).toMatchObject({ level: "error", service: "football-watchdog", event: "watchdog_startup_error", error_code: "INVALID_LOG_SERVICE" });
    expect(writes.join("")).not.toContain("secret");
  });

  it("MA-R15 ignores historical periodic heartbeat before first scheduled execution in current timer activation and alerts on overdue/failure or ops stale", async () => {
    const { evaluateWatchdog } = await import("./ops-watchdog.mjs");
    const env = { FOOTBALL_PERIODIC_ENABLED: "true", FOOTBALL_WATCHDOG_COLLECTOR_NODES: "B" };
    const bootAtMs = Date.parse("2026-12-18T08:00:00.000Z");
    const now121s = Date.parse("2026-12-18T08:02:01.000Z");
    const healthyBaseRows = [
      { node: "A", role: "api", heartbeat_at: "2026-12-18T08:02:00.000Z" },
      { node: "A", role: "worker", heartbeat_at: "2026-12-18T08:02:00.000Z" },
      { node: "A", role: "ops", heartbeat_at: "2026-12-18T08:02:00.000Z" },
      { node: "B", role: "collector", heartbeat_at: "2026-12-18T08:02:00.000Z" },
      // 历史上一轮陈旧心跳，不应在当前 timer 首次计划未到期前误报
      { node: "A", role: "periodic", heartbeat_at: "2026-12-18T07:45:00.000Z", next_wake_at: "2026-12-18T08:00:00.000Z", tick_started_at: null },
    ];
    const waiting = evaluateWatchdog(healthyBaseRows, now121s, env, {
      bootAtMs,
      periodicSchedule: {
        timerProps: { ActiveState: "active", ActiveEnterTimestamp: "2026-12-18T08:00:00.000Z", NextElapseUSecRealtime: "2026-12-18T08:16:00.000Z" },
        serviceProps: { ActiveState: "inactive", Result: "success", ExecMainStatus: "0", ExecMainExitTimestamp: "2026-12-18T07:45:05.000Z" },
      },
    });
    expect(waiting.alerts).toEqual([]);
    expect(waiting.notes.some((item) => item.role === "periodic")).toBe(true);

    // 首次已逾期（触发时间 + 610s 已过）应明确告警
    const overdue = evaluateWatchdog(healthyBaseRows, Date.parse("2026-12-18T08:27:00.000Z"), env, {
      bootAtMs,
      periodicSchedule: {
        timerProps: { ActiveState: "active", ActiveEnterTimestamp: "2026-12-18T08:00:00.000Z", NextElapseUSecRealtime: "2026-12-18T08:16:00.000Z" },
        serviceProps: {},
      },
    });
    expect(overdue.alerts.some((item) => item.role === "periodic")).toBe(true);

    // periodic 正常等待期间 ops 失联仍独立告警
    const opsDown = evaluateWatchdog(
      healthyBaseRows.map((row) => (row.role === "ops" ? { ...row, heartbeat_at: "2026-12-18T08:00:00.000Z" } : row)),
      now121s,
      env,
      {
        bootAtMs,
        periodicSchedule: {
          timerProps: { ActiveState: "active", ActiveEnterTimestamp: "2026-12-18T08:00:00.000Z", NextElapseUSecRealtime: "2026-12-18T08:16:00.000Z" },
          serviceProps: {},
        },
      },
    );
    expect(opsDown.alerts.map((item) => item.role)).toEqual(["ops"]);
  });

  it("MA-R07 bounds hung watchdog logger close within 1s and sets non-zero exit when close fails", async () => {
    const { closeWatchdogLoggerBounded } = await import("./ops-watchdog.mjs");
    const hungLogger = {
      flush: () => new Promise(() => undefined),
      close: () => new Promise(() => undefined),
    };
    const started = Date.now();
    const res = await closeWatchdogLoggerBounded(hungLogger, 50);
    expect(Date.now() - started).toBeLessThan(500);
    expect(res.ok).toBe(false);
  });

  it("preserves actual stale alert reason (exec_nonzero / periodic_tick_stale / multiple) in watchdog_stale logs", async () => {
    const dir = tempDir();
    const statePath = join(dir, "logging-reason-state.json");
    const logs = [];
    const logger = { log: (entry) => logs.push(entry), flush: async () => {}, close: async () => {}, getStats: () => ({}) };

    await logWatchdogTransition(
      {},
      logger,
      [{ node: "A", role: "periodic", reason: "exec_nonzero" }],
      new Date("2026-12-18T16:01:30.000Z"),
      { loggingStatePath: statePath, checked: 5, noted: 0 },
    );
    expect(logs[0]).toMatchObject({
      level: "warn",
      event: "watchdog_stale",
      stale: ["A:periodic"],
      reason: "exec_nonzero",
      reasons: ["exec_nonzero"],
    });

    logs.length = 0;
    await logWatchdogTransition(
      {},
      logger,
      [
        { node: "A", role: "periodic", reason: "periodic_tick_stale" },
        { node: "A", role: "worker", reason: "heartbeat_stale" },
      ],
      new Date("2026-12-18T16:02:00.000Z"),
      { loggingStatePath: statePath, checked: 5, noted: 0 },
    );
    expect(logs[0]).toMatchObject({
      level: "warn",
      event: "watchdog_stale",
      stale: ["A:worker"],
      reason: "heartbeat_stale",
      reasons: ["heartbeat_stale"],
    });
  });
});
