import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SyncJobType } from "../domain/enums.js";
import type { ApplicationRuntime } from "../runtime/application-runtime.js";
import { weeklyEvalAsOf } from "../application/weekly-level-eval.js";
import { UNWIRED_PERIODIC_TASKS, WIRED_PERIODIC_TASKS } from "../runtime/scheduled-jobs.js";
import {
  PERIODIC_IN_TICK_HEARTBEAT_INTERVAL_MS,
  executeJobsTick,
  parseTickMode,
  runJobsTick,
  runJobsTickEntrypoint,
  type JobsTickHandle,
} from "./tick.js";
import { createCountingDb } from "../infrastructure/db-op-counter.js";
import type { CloudBaseDb } from "../infrastructure/cloudbase-db.js";

const ENV = {
  FOOTBALL_ENVIRONMENT: "test",
  FOOTBALL_MATCH_CURSOR_SECRET: "tick-secret",
  FOOTBALL_REPOSITORY_BACKEND: "postgres",
  FOOTBALL_DATABASE_URL: "postgres://football:secret@127.0.0.1:1/football",
  FOOTBALL_DATABASE_SCHEMA: "football_vps07",
  FOOTBALL_RESOURCE_NAMESPACE: "ft",
  FOOTBALL_WECHAT_APP_ID: "wx-test",
  FOOTBALL_WECHAT_APP_SECRET: "wx-secret",
  FOOTBALL_SESSION_TTL_SECONDS: "60",
};

function handleStub(overrides: Record<string, unknown> = {}): JobsTickHandle {
  const close = vi.fn(async () => undefined);
  const begin = vi.fn();
  const end = vi.fn(() => ({ read: 0, write: 0, by_collection: [] }));
  const runtime = {
    db: { query: vi.fn(async () => []) },
    namespace: "ft",
    repo: {
      matches: { findSettlementTodos: vi.fn(async () => []), findById: vi.fn() },
      settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
      rankings: { findAll: vi.fn(async () => []) },
    },
    log: vi.fn(),
    providerSources: { sources: [], sync_leagues: new Set(), sync_profile: "test" },
    providerRegistry: { beginTickCache: vi.fn(), endTickCache: vi.fn(), dueLeagues: vi.fn(async () => []) },
    providerDispatcher: { run: vi.fn() },
    providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
    providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
    leagueSeasons: { run: vi.fn(async () => ({ seasons_checked: 0, completed: 0, reopened: 0 })) },
    schedulerState: {
      getSettlementFallback: vi.fn(async () => null),
      upsertSettlementFallback: vi.fn(async () => undefined),
      getPeriodicJobCycle: vi.fn(async () => null),
      upsertPeriodicJobCycle: vi.fn(async () => undefined),
    },
    periodFinalize: { finalize: vi.fn(async () => ({ skipped: false, finalized_count: 0 })) },
    dailyConsistency: {
      run: vi.fn(async () => ({ kind: "completed", checked_at: new Date("2026-08-09T00:00:00.000Z"), differences: [], skipped_active_settlement: [] })),
    },
    weeklyLevelEval: {
      run: vi.fn(async (serverNow: Date) => ({
        kind: "completed",
        as_of: weeklyEvalAsOf(serverNow),
        evaluated_count: 0,
        changed_count: 0,
        skipped_count: 0,
      })),
    },
    levelCorrectionReeval: {
      runPendingCompensation: vi.fn(async () => ({
        kind: "completed" as const,
        scanned_count: 0,
        completed_count: 0,
        pending_count: 0,
      })),
    },
    boardSnapshot: {
      generate: vi.fn(async () => []),
      generateSeasonFinal: vi.fn(async () => []),
    },
    settlementTimerOptions: { env: {} },
    ...overrides,
  } as unknown as ApplicationRuntime;
  return {
    application: runtime,
    counter: { begin, end, get active() { return false; } },
    close,
  };
}

describe("runJobsTick", () => {
  it("prints due jobs in --dry-run and does not dispatch provider or settlement writes", async () => {
    const dispatcherRun = vi.fn();
    const reconcileRun = vi.fn();
    const findByStatus = vi.fn(async () => []);
    const handle = handleStub({
      providerDispatcher: { run: dispatcherRun },
      providerReconcile: { run: reconcileRun },
      repo: {
        matches: { findSettlementTodos: vi.fn(async () => [{ match_id: "m1" }]) },
        settlements: { findByStatus },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: ["--dry-run"],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log,
      assemble: async () => handle,
    });
    expect(result.exitCode).toBe(0);
    expect(dispatcherRun).not.toHaveBeenCalled();
    expect(reconcileRun).not.toHaveBeenCalled();
    expect(findByStatus).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledTimes(1);
    const plan = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "jobs_tick_plan");
    expect(plan).toEqual(expect.objectContaining({
      dry_run: true,
      settlement_todo_count: 1,
      fifteen_items_complete: true,
      settlement: { task: "settlement", action: "run", reason: "due" },
    }));
    expect(plan?.wired_periodic_tasks).toEqual(WIRED_PERIODIC_TASKS);
    expect(plan?.unwired_periodic_tasks).toEqual(UNWIRED_PERIODIC_TASKS);
    expect(plan?.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.LiveMatch, action: "skip", reason: "no_provider_sources" },
      {
        task: SyncJobType.WeeklyLevelEval,
        action: "run",
        reason: "due",
        as_of: weeklyEvalAsOf(new Date("2026-08-09T00:00:00.000Z")).toISOString(),
      },
      { task: SyncJobType.BoardSnapshotCareer, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
  });

  it("emits timer_summary, keeps skipped distinct from ran, and closes the pool", async () => {
    const handle = handleStub();
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: [],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log,
      assemble: async () => handle,
    });
    expect(result.exitCode).toBe(0);
    expect(handle.counter.begin).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
    const summaries = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .filter((entry) => entry.event === "timer_summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toEqual(expect.objectContaining({
      outcome: "ok",
      fifteen_items_complete: true,
    }));
    expect(summaries[0]?.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.LiveMatch, reason: "no_provider_sources" },
    ]));
    expect(summaries[0]?.ran).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotStrength,
      SyncJobType.BoardSnapshotSeason,
    ]));
    expect(summaries[0]?.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.LiveMatch, reason: "no_provider_sources" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, reason: "no_due_season" },
    ]));
    expect(summaries[0]?.wired_periodic_tasks).toEqual(WIRED_PERIODIC_TASKS);
    expect(summaries[0]?.unwired_periodic_tasks).toEqual(UNWIRED_PERIODIC_TASKS);
  });

  it("still attempts settlement when provider jobs fail and exits non-zero", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const handle = handleStub({
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerDispatcher: { run: vi.fn(async () => { throw new Error("provider down"); }) },
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: [],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log,
      assemble: async () => handle,
    });
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(result.exitCode).toBe(1);
    const summaries = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .filter((entry) => entry.event === "timer_summary");
    expect(summaries).toHaveLength(1);
    expect(["failed", "partial"]).toContain(summaries[0]?.outcome);
  });

  it("exits non-zero for completed items_failed, keeps it out of ran, and still settles", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const now = new Date("2026-08-09T00:00:00.000Z");
    const handle = handleStub({
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.LiveMatch) return [];
          return [{ job_type: filter.job_type, status: "success", started_at: now }];
        }),
      },
      providerDispatcher: {
        run: vi.fn(async () => ({
          kind: "completed",
          fixtures: {
            kind: "completed",
            job_type: SyncJobType.LiveMatch,
            items_read: 2,
            items_changed: 1,
            items_failed: 1,
          },
        })),
      },
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: [],
      now: () => now,
      log,
      assemble: async () => handle,
    });
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(result.exitCode).toBe(1);
    const summary = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(summary?.ran).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotStrength,
      SyncJobType.BoardSnapshotSeason,
    ]));
    expect(summary?.failed).toEqual([
      { task: SyncJobType.LiveMatch, reason: "items_failed", items_failed: 1 },
    ]);
    expect(["failed", "partial"]).toContain(summary?.outcome);
  });

  it("keeps deferred and lock skip out of ran and exits zero after settlement", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const now = new Date("2026-08-09T00:00:00.000Z");
    const nextAttemptAt = new Date(now.getTime() + 60_000);
    const handle = handleStub({
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.LiveMatch || filter.job_type === SyncJobType.NearMatch) return [];
          return [{ job_type: filter.job_type, status: "success", started_at: now }];
        }),
      },
      providerDispatcher: {
        run: vi.fn(async (jobType: string) => {
          if (jobType === SyncJobType.LiveMatch) {
            return {
              kind: "deferred",
              fixtures: {
                kind: "deferred",
                job_type: SyncJobType.LiveMatch,
                next_attempt_at: nextAttemptAt,
                retry_attempt: 0,
                last_error_code: "ECONNRESET",
              },
            };
          }
          return {
            kind: "skipped",
            fixtures: { kind: "skipped", job_type: SyncJobType.NearMatch, reason: "lock_held" },
          };
        }),
      },
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: [],
      now: () => now,
      log,
      assemble: async () => handle,
    });
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    const summary = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(summary?.outcome).toBe("ok");
    expect(summary?.ran).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotStrength,
      SyncJobType.BoardSnapshotSeason,
    ]));
    expect(summary?.deferred).toEqual([
      {
        task: SyncJobType.LiveMatch,
        next_attempt_at: nextAttemptAt.toISOString(),
        retry_attempt: 0,
        last_error_code: "ECONNRESET",
      },
    ]);
    expect(summary?.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.NearMatch, reason: "lock_held" },
    ]));
    expect(summary?.failed).toEqual([]);
  });

  it("[Slice 5.3] --mode=realtime 只执行实时同步与结算，跳过周期任务", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const leagueSeasonsRun = vi.fn(async () => ({ seasons_checked: 0, completed: 0, reopened: 0 }));
    const periodFinalize = vi.fn(async () => ({ skipped: false, finalized_count: 0 }));
    const dailyConsistency = vi.fn(async () => ({
      kind: "completed",
      checked_at: new Date("2026-08-09T00:00:00.000Z"),
      differences: [],
      skipped_active_settlement: [],
    }));
    const weeklyLevelEval = vi.fn();
    const boardSnapshotGenerate = vi.fn(async () => []);
    const handle = handleStub({
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
      leagueSeasons: { run: leagueSeasonsRun },
      periodFinalize: { finalize: periodFinalize },
      dailyConsistency: { run: dailyConsistency },
      weeklyLevelEval: { run: weeklyLevelEval },
      boardSnapshot: { generate: boardSnapshotGenerate, generateSeasonFinal: vi.fn(async () => []) },
    });
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: ["--mode=realtime"],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log,
      assemble: async () => handle,
    });

    expect(result.exitCode).toBe(0);
    expect(findSettlementTodos).toHaveBeenCalledTimes(1);
    expect(leagueSeasonsRun).not.toHaveBeenCalled();
    expect(periodFinalize).not.toHaveBeenCalled();
    expect(dailyConsistency).not.toHaveBeenCalled();
    expect(weeklyLevelEval).not.toHaveBeenCalled();
    expect(boardSnapshotGenerate).not.toHaveBeenCalled();
    const summary = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(summary).toEqual(expect.objectContaining({ outcome: "ok", mode: "realtime", ran: [] }));
  });

  it("[Slice 5.3] --mode=periodic 执行赛季维护、周期与慢速同步任务，跳过实时同步与结算", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const dispatcherRun = vi.fn();
    const reconcileRun = vi.fn(async () => ({ kind: "completed" }));
    const leagueSeasonsRun = vi.fn(async () => ({ seasons_checked: 6, completed: 0, reopened: 0 }));
    const handle = handleStub({
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerDispatcher: { run: dispatcherRun },
      providerReconcile: { run: reconcileRun },
      leagueSeasons: { run: leagueSeasonsRun },
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });
    const log = vi.fn();
    const result = await runJobsTick({
      env: ENV,
      argv: ["--mode", "periodic"],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log,
      assemble: async () => handle,
    });

    expect(result.exitCode).toBe(0);
    expect(dispatcherRun).not.toHaveBeenCalled();
    expect(reconcileRun).toHaveBeenCalledTimes(1);
    expect(findSettlementTodos).not.toHaveBeenCalled();
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    const summary = log.mock.calls.map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(summary?.mode).toBe("periodic");
    expect(summary?.ran).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotSeason,
    ]));
  });

  it("[Slice 5.3] --dry-run 支持 --mode=realtime / --mode=periodic，非法 mode 退出非零", async () => {
    const handle = handleStub();
    const dryPeriodic = await runJobsTick({
      env: ENV,
      argv: ["--dry-run", "--mode=periodic"],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log: vi.fn(),
      assemble: async () => handle,
    });
    expect(dryPeriodic.exitCode).toBe(0);
    expect(dryPeriodic.plan?.mode).toBe("periodic");
    expect(dryPeriodic.plan?.settlement).toEqual({ task: "settlement", action: "skip", reason: "mode_periodic" });
    expect((dryPeriodic.plan?.tasks as Array<{ task: string }>).some((t) => t.task === SyncJobType.LiveMatch)).toBe(false);

    expect(parseTickMode([])).toBe("all");
    expect(parseTickMode(["--mode=realtime"])).toBe("realtime");
    expect(() => parseTickMode(["--mode=unknown"])).toThrow(/Invalid --mode/);

    const bad = await runJobsTick({
      env: ENV,
      argv: ["--mode=unknown"],
      now: () => new Date("2026-08-09T00:00:00.000Z"),
      log: vi.fn(),
      assemble: async () => handle,
    });
    expect(bad.exitCode).toBe(1);
  });

  it("closes db op counter in finally even when runScheduledJobs throws", async () => {
    const innerDb: CloudBaseDb = {
      get: async () => null,
      add: async () => undefined,
      update: async () => undefined,
      query: async () => [],
      count: async () => 0,
      transaction: async (work) => work(innerDb),
    };
    const counted = createCountingDb(innerDb);
    const endSpy = vi.spyOn(counted.counter, "end");
    const beginTickCache = vi.fn().mockImplementationOnce(() => {
      throw new Error("cache boom");
    });
    const base = handleStub({
      providerRegistry: {
        beginTickCache,
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
    });
    const handle: JobsTickHandle = {
      ...base,
      counter: counted.counter,
    };

    await expect(
      executeJobsTick(handle, {
        mode: "realtime",
        serverNow: new Date("2026-08-09T00:00:00.000Z"),
        log: vi.fn(),
      }),
    ).rejects.toThrow("cache boom");

    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(counted.counter.active).toBe(false);

    const next = await executeJobsTick(handle, {
      mode: "realtime",
      serverNow: new Date("2026-08-09T00:01:00.000Z"),
      log: vi.fn(),
    });
    expect(next.exitCode).toBe(0);
    expect(endSpy).toHaveBeenCalledTimes(2);
    expect(counted.counter.active).toBe(false);
  });
  it("quietWhenIdle 空闲轮次只留心跳数据，不打印 timer_summary", async () => {
    const handle = handleStub();
    const log = vi.fn();
    const result = await executeJobsTick(handle, {
      mode: "realtime",
      serverNow: new Date("2026-08-09T00:00:00.000Z"),
      log,
      quietWhenIdle: true,
      settlementCheck: { policy: "on_demand", due: false },
    });

    expect(result.exitCode).toBe(0);
    expect(result.worker?.didWork).toBe(false);
    expect(result.worker?.settlementChecked).toBe(false);
    expect(log.mock.calls.some(([entry]) => (entry as Record<string, unknown>).event === "timer_summary")).toBe(false);
  });

  it("quietWhenIdle 下真干活或报错仍打印 timer_summary", async () => {
    const handle = handleStub({
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerDispatcher: { run: vi.fn(async () => { throw new Error("provider down"); }) },
    });
    const log = vi.fn();
    const result = await executeJobsTick(handle, {
      mode: "realtime",
      serverNow: new Date("2026-08-09T00:00:00.000Z"),
      log,
      quietWhenIdle: true,
      settlementCheck: { policy: "on_demand", due: true },
    });

    expect(result.exitCode).toBe(1);
    expect(result.worker?.didWork).toBe(true);
    const summaries = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .filter((entry) => entry.event === "timer_summary");
    expect(summaries).toHaveLength(1);
    expect(["failed", "partial"]).toContain(summaries[0]?.outcome);
  });

  it("records due-match recheck errors as a failure even when next_poll_at was not updated", async () => {
    vi.resetModules();
    vi.doMock("../runtime/scheduled-jobs.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../runtime/scheduled-jobs.js")>();
      return {
        ...actual,
        runScheduledJobs: vi.fn(async () => ({
          providerData: { outcome: "completed", jobs_run: [], skipped: [], failed: [], errors: [] },
          settlements: [],
          leagueSeasons: null,
          errors: [],
          settlementCheck: { checked: false, hadWork: false },
          didWork: true,
          dueMatchPoll: {
            bucket: "ran",
            due: 1,
            polled: 0,
            updated: 0,
            frozen: 0,
            deferred: 0,
            errors: [],
            recheck: { checked: 1, passed: 0, changed: 0, errors: [new Error("recheck failed")] },
            second_confirm: { checked: 0, errors: [] },
          },
        })),
      };
    });

    try {
      const mockedTick = await import("./tick.js");
      const log = vi.fn();
      const result = await mockedTick.executeJobsTick(handleStub(), {
        mode: "realtime",
        serverNow: new Date("2026-08-09T00:00:00.000Z"),
        log,
      });
      expect(result.exitCode).toBe(1);
      expect(result.summary?.outcome).toBe("failed");
      expect(result.worker?.dueMatchPoll).toMatchObject({
        recheckChecked: 1,
        recheckErrors: 1,
        errors: 0,
      });
      expect(log).toHaveBeenCalledWith({
        event: "jobs_tick_due_match_errors",
        due_match_poll_errors: [],
        due_match_recheck_errors: ["recheck failed"],
        due_match_second_confirm_errors: [],
      });
    } finally {
      vi.doUnmock("../runtime/scheduled-jobs.js");
      vi.resetModules();
    }
  });

  it("records due-match second-confirm errors as a failure and logs the error message", async () => {
    vi.resetModules();
    vi.doMock("../runtime/scheduled-jobs.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../runtime/scheduled-jobs.js")>();
      return {
        ...actual,
        runScheduledJobs: vi.fn(async () => ({
          providerData: { outcome: "completed", jobs_run: [], skipped: [], failed: [], errors: [] },
          settlements: [],
          leagueSeasons: null,
          errors: [],
          settlementCheck: { checked: false, hadWork: false },
          didWork: true,
          dueMatchPoll: {
            bucket: "ran",
            due: 1,
            polled: 1,
            updated: 0,
            frozen: 1,
            deferred: 0,
            errors: [],
            recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
            second_confirm: { checked: 1, errors: [new Error("secondary failed")] },
          },
        })),
      };
    });

    try {
      const mockedTick = await import("./tick.js");
      const log = vi.fn();
      const result = await mockedTick.executeJobsTick(handleStub(), {
        mode: "realtime",
        serverNow: new Date("2026-08-09T00:00:00.000Z"),
        log,
      });
      expect(result.exitCode).toBe(1);
      expect(result.summary?.outcome).toBe("failed");
      expect(result.worker?.dueMatchPoll).toMatchObject({
        secondConfirmChecked: 1,
        secondConfirmErrors: 1,
        errors: 0,
      });
      expect(log).toHaveBeenCalledWith({
        event: "jobs_tick_due_match_errors",
        due_match_poll_errors: [],
        due_match_recheck_errors: [],
        due_match_second_confirm_errors: ["secondary failed"],
      });
    } finally {
      vi.doUnmock("../runtime/scheduled-jobs.js");
      vi.resetModules();
    }
  });

  it("records due-match poll errors as a failure and logs the error message", async () => {
    vi.resetModules();
    vi.doMock("../runtime/scheduled-jobs.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../runtime/scheduled-jobs.js")>();
      return {
        ...actual,
        runScheduledJobs: vi.fn(async () => ({
          providerData: { outcome: "completed", jobs_run: [], skipped: [], failed: [], errors: [] },
          settlements: [],
          leagueSeasons: null,
          errors: [],
          settlementCheck: { checked: false, hadWork: false },
          didWork: true,
          dueMatchPoll: {
            bucket: "ran",
            due: 1,
            polled: 1,
            updated: 0,
            frozen: 0,
            deferred: 0,
            errors: [new Error("poll failed")],
            recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
            second_confirm: { checked: 0, errors: [] },
          },
        })),
      };
    });

    try {
      const mockedTick = await import("./tick.js");
      const log = vi.fn();
      const result = await mockedTick.executeJobsTick(handleStub(), {
        mode: "realtime",
        serverNow: new Date("2026-08-09T00:00:00.000Z"),
        log,
        quietWhenIdle: true,
      });
      expect(result.exitCode).toBe(1);
      expect(result.summary?.outcome).toBe("failed");
      expect(result.worker?.dueMatchPoll).toMatchObject({
        errors: 1,
        recheckErrors: 0,
      });
      expect(log).toHaveBeenCalledWith({
        event: "jobs_tick_due_match_errors",
        due_match_poll_errors: ["poll failed"],
        due_match_recheck_errors: [],
        due_match_second_confirm_errors: [],
      });
      expect(log.mock.calls.some(([entry]) => (
        (entry as Record<string, unknown>).event === "timer_summary"
      ))).toBe(true);
    } finally {
      vi.doUnmock("../runtime/scheduled-jobs.js");
      vi.resetModules();
    }
  });

});

describe("jobs tick entrypoint shutdown semantics", () => {
  it("registers SIGTERM/SIGINT once, preserves business exit code and exits non-zero on stop timeout", async () => {
    vi.useFakeTimers();
    try {
      const signals = new Map();
      const exit = vi.fn();
      const logError = vi.fn();
      let resolveRun: ((value: { exitCode: number }) => void) | undefined;
      const pending = new Promise<{ exitCode: number }>((resolve) => { resolveRun = resolve; });
      runJobsTickEntrypoint({
        start: () => pending,
        onceSignal: (signal, listener) => signals.set(signal, listener),
        exit,
        logError,
        shutdownTimeoutMs: 100,
      });
      expect([...signals.keys()]).toEqual(["SIGTERM", "SIGINT"]);
      signals.get("SIGTERM")?.();
      signals.get("SIGTERM")?.();
      signals.get("SIGINT")?.();
      await vi.advanceTimersByTimeAsync(99);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(logError).toHaveBeenCalledWith("periodic shutdown timed out");
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      resolveRun?.({ exitCode: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("exits with the business result code when the short task finishes normally", async () => {
    const exit = vi.fn();
    const signals = new Map();
    runJobsTickEntrypoint({
      start: async () => ({ exitCode: 1 }),
      onceSignal: (signal, listener) => signals.set(signal, listener),
      exit,
      logError: vi.fn(),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("MA-R13 & MA-R20 records periodic last-success.json atomically and attaches instance_id to periodic_completed only when finish heartbeat succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "football-periodic-state-"));
    try {
      const stateFile = join(dir, "last-success.json");
      const logs: Array<Record<string, unknown>> = [];
      const heartbeatProcess = vi.fn(async () => undefined);
      const handle = { ...handleStub(), periodic_instance_id: "inv-per-r13", heartbeatProcess };
      const res = await runJobsTick({
        env: { ...ENV, FOOTBALL_BUILD: "build-r13", INVOCATION_ID: "inv-per-r13", FOOTBALL_PERIODIC_STATE_FILE: stateFile },
        argv: ["--mode=periodic"],
        now: () => new Date("2026-12-18T08:45:00.000Z"),
        logger: {
          role: "periodic",
          dir,
          mode: "info",
          log: (entry) => logs.push(entry),
          flush: async () => undefined,
          close: async () => ({ status: "closed", ok: true, remainingQueued: 0 }),
          getStats: () => ({} as never),
        },
        assemble: async () => handle,
      });
      expect(res.exitCode).toBe(0);
      expect(existsSync(stateFile)).toBe(true);
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      expect(saved).toMatchObject({ instance_id: "inv-per-r13", build: "build-r13" });
      expect(typeof saved.started_at).toBe("string");
      expect(typeof saved.finished_at).toBe("string");
      const completed = logs.find((entry) => entry.event === "periodic_completed");
      expect(completed).toMatchObject({ instance_id: "inv-per-r13", exit_code: 0 });

      // 若结束心跳失败，绝不能写入 last-success.json
      const failStateFile = join(dir, "should-not-exist.json");
      const failHandle = {
        ...handleStub(),
        periodic_instance_id: "inv-per-fail",
        heartbeatProcess: vi.fn(async () => { throw new Error("db down"); }),
      };
      await runJobsTick({
        env: { ...ENV, FOOTBALL_BUILD: "build-r13", INVOCATION_ID: "inv-per-fail", FOOTBALL_PERIODIC_STATE_FILE: failStateFile },
        argv: ["--mode=periodic"],
        assemble: async () => failHandle,
      });
      expect(existsSync(failStateFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("MA-R05 & MA-R07 stops scheduling next periodic item after SIGTERM while item 1 is running and exits non-zero when logger close fails", async () => {
    let releaseFirstTask: (() => void) | undefined;
    const dailyRun = vi.fn(() => new Promise<{ kind: "completed"; checked_at: Date; differences: never[]; skipped_active_settlement: never[] }>((resolve) => {
      releaseFirstTask = () => resolve({ kind: "completed", checked_at: new Date("2026-12-18T00:05:00.000Z"), differences: [], skipped_active_settlement: [] });
    }));
    const boardGenerate = vi.fn(async () => []);
    const handle = handleStub({
      schedulerState: {
        getSettlementFallback: vi.fn(async () => null),
        upsertSettlementFallback: vi.fn(async () => undefined),
        getPeriodicJobCycle: vi.fn(async () => null),
        upsertPeriodicJobCycle: vi.fn(async () => undefined),
      },
      dailyConsistency: { run: dailyRun },
      boardSnapshot: { generate: boardGenerate, generateSeasonFinal: vi.fn(async () => []) },
    });
    const signals = new Map<string, () => void>();
    const exit = vi.fn();
    const logs: Array<Record<string, unknown>> = [];
    runJobsTickEntrypoint({
      start: (stopCtx) => runJobsTick({
        env: ENV,
        argv: ["--mode=periodic"],
        now: () => new Date("2026-12-18T00:05:00.000Z"),
        assemble: async () => handle,
        ...(stopCtx === undefined ? {} : { stopContext: stopCtx }),
        logger: {
          role: "periodic",
          dir: "/tmp",
          mode: "info",
          log: (entry: Record<string, unknown>) => logs.push(entry),
          flush: async () => undefined,
          close: async () => ({ status: "closed", ok: true, remainingQueued: 0 }),
          getStats: () => ({} as never),
        } as never,
      }),
      onceSignal: (signal, listener) => signals.set(signal, listener),
      exit,
      logError: vi.fn(),
    });
    for (let i = 0; i < 30 && releaseFirstTask === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseFirstTask).toBeDefined();
    signals.get("SIGTERM")?.();
    signals.get("SIGINT")?.();
    releaseFirstTask?.();
    for (let i = 0; i < 30 && exit.mock.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(dailyRun).toHaveBeenCalledTimes(1);
    expect(boardGenerate).not.toHaveBeenCalled();
    expect(logs.filter((entry) => entry.event === "periodic_completed" || entry.event === "periodic_failed")).toHaveLength(1);
    expect(exit).toHaveBeenCalledWith(0);

    // MA-R07: 若 logger.close 返回 ok=false 或超时，tick 必须非零退出而不是吞错
    const failedCloseTick = await runJobsTick({
      env: ENV,
      argv: ["--mode=periodic"],
      assemble: async () => handleStub(),
      logger: {
        role: "periodic",
        dir: "/tmp",
        mode: "info",
        log: () => undefined,
        flush: () => new Promise<void>(() => undefined),
        close: async () => ({ status: "unflushed", ok: false, remainingQueued: 2, errorCode: "LOG_UNFLUSHED" }),
        getStats: () => ({} as never),
      } as never,
    });
    expect(failedCloseTick.exitCode).toBe(1);
  });

  it("MA-R17 emits periodic_failed exclusively on nonzero exit, exception, handle close failure, and dual failure without masking business error", async () => {
    const runCase = async (options: {
      dailyError?: Error;
      dailyMismatch?: boolean;
      closeError?: Error;
    }) => {
      const logs: Array<Record<string, unknown>> = [];
      const handle = handleStub({
        ...(options.dailyError !== undefined || options.dailyMismatch === true
          ? {
              providerRegistry: {
                beginTickCache: () => {
                  if (options.dailyError !== undefined) throw options.dailyError;
                },
                endTickCache: vi.fn(),
                dueLeagues: vi.fn(async () => []),
              },
              boardSnapshot: {
                generate: vi.fn(async () => {
                  throw Object.assign(new Error("board fail"), { code: "BOARD_FAIL" });
                }),
                generateSeasonFinal: vi.fn(async () => []),
              },
              dailyConsistency: {
                run: vi.fn(async () => ({
                  kind: "completed" as const,
                  checked_at: new Date("2026-12-18T00:05:00.000Z"),
                  differences: [],
                  skipped_active_settlement: [],
                })),
              },
            }
          : {}),
      });
      if (options.closeError !== undefined) {
        handle.close = vi.fn(async () => { throw options.closeError; });
      }
      let thrown: unknown = null;
      let res: { exitCode: number } | null = null;
      try {
        res = await runJobsTick({
          env: ENV,
          argv: ["--mode=periodic"],
          now: () => new Date("2026-12-18T00:05:00.000Z"),
          assemble: async () => handle,
          logger: {
            role: "periodic",
            dir: "/tmp",
            mode: "info",
            log: (entry: Record<string, unknown>) => logs.push(entry),
            flush: async () => undefined,
            close: async () => ({ status: "closed", ok: true, remainingQueued: 0 }),
            getStats: () => ({} as never),
          } as never,
        });
      } catch (err) {
        thrown = err;
      }
      const terminal = logs.filter((entry) => entry.event === "periodic_completed" || entry.event === "periodic_failed");
      return { res, thrown, terminal };
    };

    // 1. 正常退出 0 -> 仅 periodic_completed
    const okCase = await runCase({});
    expect(okCase.res?.exitCode).toBe(0);
    expect(okCase.terminal).toHaveLength(1);
    expect(okCase.terminal[0]).toMatchObject({ level: "info", event: "periodic_completed", exit_code: 0 });
    expect(typeof okCase.terminal[0]?.task_id).toBe("string");

    // 2. 业务返回 exitCode 1 (一致性差异) -> 仅 periodic_failed + PERIODIC_NONZERO + exit_code=1
    const nonzeroCase = await runCase({ dailyMismatch: true });
    expect(nonzeroCase.res?.exitCode).toBe(1);
    expect(nonzeroCase.terminal).toHaveLength(1);
    expect(nonzeroCase.terminal[0]).toMatchObject({
      level: "error",
      event: "periodic_failed",
      error_code: "PERIODIC_NONZERO",
      exit_code: 1,
    });
    expect(typeof nonzeroCase.terminal[0]?.task_id).toBe("string");

    // 3. 执行抛错 -> 仅 periodic_failed + 安全错误码
    const throwCase = await runCase({ dailyError: Object.assign(new Error("boom"), { code: "E_DAILY_BOOM" }) });
    expect(throwCase.res?.exitCode).toBe(1);
    expect(throwCase.terminal).toHaveLength(1);
    expect(throwCase.terminal[0]).toMatchObject({
      level: "error",
      event: "periodic_failed",
      error_code: "E_DAILY_BOOM",
      exit_code: 1,
    });

    // 4. 仅 handle.close 失败 -> 仅 periodic_failed + CLOSE_FAILED
    const closeFailCase = await runCase({ closeError: new Error("pool close boom") });
    expect(closeFailCase.thrown).toBeInstanceOf(Error);
    expect(closeFailCase.terminal).toHaveLength(1);
    expect(closeFailCase.terminal[0]).toMatchObject({
      level: "error",
      event: "periodic_failed",
      error_code: "CLOSE_FAILED",
    });

    // 5. 业务异常 + close 失败双重失败 -> 保留业务错误码与返回，不让 finally 覆盖业务错误
    const dualFailCase = await runCase({
      dailyError: Object.assign(new Error("business fail"), { code: "E_BIZ_FAIL" }),
      closeError: new Error("pool close fail"),
    });
    expect(dualFailCase.thrown).toBeNull();
    expect(dualFailCase.res?.exitCode).toBe(1);
    expect(dualFailCase.terminal).toHaveLength(1);
    expect(dualFailCase.terminal[0]).toMatchObject({
      level: "error",
      event: "periodic_failed",
      error_code: "E_BIZ_FAIL",
      exit_code: 1,
    });
  });

  it("T06 covers future_schedule, full_schedule_verify, stale_recovery and post_finish_verify cleanly and exits 1 on real failure", async () => {
    const now = new Date("2026-08-09T00:05:00.000Z");
    const runCalls: string[] = [];
    const staleRuns: number[] = [];
    const okHandle = handleStub({
      providerSources: {
        sources: [{ source_id: "bsd" }, { source_id: "fd" }],
        sync_leagues: new Set(["premier_league", "fa_cup"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagues: unknown, jobType: SyncJobType) =>
          jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
            ? ["fa_cup"]
            : [],
        ),
      },
      providerDispatcher: {
        run: vi.fn(async (jobType: SyncJobType) => {
          runCalls.push(jobType);
          return {
            kind: "completed",
            fixtures: { kind: "completed", job_type: jobType, items_read: 1, items_changed: 1, items_failed: 0 },
          };
        }),
      },
      providerStaleRecovery: {
        run: vi.fn(async () => {
          staleRuns.push(1);
          return { kind: "completed", items_failed: 0 };
        }),
      },
      db: {
        query: vi.fn(async (_col: string, filter: { job_type?: string }) =>
          filter.job_type === SyncJobType.PostFinishVerify ? [] : [],
        ),
      },
    });
    const okTick = await runJobsTick({
      env: ENV,
      argv: [],
      now: () => now,
      assemble: async () => okHandle,
    });
    expect(okTick.exitCode).toBe(0);
    expect(runCalls).toEqual(expect.arrayContaining([
      SyncJobType.FutureSchedule,
      SyncJobType.FullScheduleVerify,
      SyncJobType.PostFinishVerify,
    ]));
    expect(staleRuns.length).toBeGreaterThanOrEqual(1);

    // 真实失败路径（items_failed > 0）必须退出 1
    const failHandle = handleStub({
      providerSources: {
        sources: [{ source_id: "bsd" }],
        sync_leagues: new Set(["fa_cup"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagues: unknown, jobType: SyncJobType) =>
          jobType === SyncJobType.PostFinishVerify ? ["fa_cup"] : [],
        ),
      },
      providerDispatcher: {
        run: vi.fn(async () => ({
          kind: "completed",
          fixtures: { kind: "completed", job_type: SyncJobType.PostFinishVerify, items_read: 1, items_changed: 0, items_failed: 1 },
        })),
      },
      db: { query: vi.fn(async () => []) },
    });
    const failTick = await runJobsTick({
      env: ENV,
      argv: ["--mode=realtime"],
      now: () => now,
      assemble: async () => failHandle,
    });
    expect(failTick.exitCode).toBe(1);
  });

  it("periodic 模式跳过 replayCollectedResults 锁竞争，并在长耗时 tick 期间定期续约心跳", async () => {
    vi.useFakeTimers();
    const startAt = new Date("2026-12-18T00:05:00.000Z");
    vi.setSystemTime(startAt);
    try {
      const replayPeriodic = vi.fn(async () => undefined);
      const replayRealtime = vi.fn(async () => undefined);
      const heartbeatProcess = vi.fn(async (_input: { tick_started_at?: Date | null }) => undefined);
      let finishLongRun!: () => void;
      const longGate = new Promise<void>((resolve) => {
        finishLongRun = resolve;
      });
      let notifyLongStarted!: () => void;
      const longStarted = new Promise<void>((resolve) => {
        notifyLongStarted = resolve;
      });
      const basePeriodic = handleStub({
        dailyConsistency: {
          run: vi.fn(async () => {
            notifyLongStarted();
            await longGate;
            return {
              kind: "completed" as const,
              checked_at: startAt,
              differences: [],
              skipped_active_settlement: [],
            };
          }),
        },
      });
      const periodicHandle: JobsTickHandle = {
        ...basePeriodic,
        periodic_instance_id: "inv-long-per",
        replayCollectedResults: replayPeriodic,
        heartbeatProcess,
      };
      const tickPromise = executeJobsTick(periodicHandle, {
        mode: "periodic",
        serverNow: startAt,
        log: vi.fn(),
        build: "20261218-test",
      });

      await longStarted;
      await vi.advanceTimersByTimeAsync(PERIODIC_IN_TICK_HEARTBEAT_INTERVAL_MS * 2 + 100);
      expect(replayPeriodic).not.toHaveBeenCalled();
      expect(heartbeatProcess.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const [beat] of heartbeatProcess.mock.calls) {
        expect((beat as { tick_started_at: Date | null }).tick_started_at).toEqual(startAt);
      }

      finishLongRun();
      const res = await tickPromise;
      expect(res.exitCode).toBe(0);
      const lastBeat = heartbeatProcess.mock.calls[heartbeatProcess.mock.calls.length - 1]?.[0] as {
        tick_started_at: Date | null;
      };
      expect(lastBeat.tick_started_at).toBeNull();

      const realtimeHandle: JobsTickHandle = {
        ...handleStub(),
        replayCollectedResults: replayRealtime,
      };
      await executeJobsTick(realtimeHandle, {
        mode: "realtime",
        serverNow: startAt,
        log: vi.fn(),
      });
      expect(replayRealtime).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
