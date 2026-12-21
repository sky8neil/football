import { describe, expect, it, vi } from "vitest";
import { SyncJobType } from "../domain/enums.js";
import type { ApplicationRuntime } from "../runtime/application-runtime.js";
import { weeklyEvalAsOf } from "../application/weekly-level-eval.js";
import { UNWIRED_PERIODIC_TASKS, WIRED_PERIODIC_TASKS } from "../runtime/scheduled-jobs.js";
import { executeJobsTick, parseTickMode, runJobsTick, type JobsTickHandle } from "./tick.js";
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
    }));
    // info 级别 timer_summary 精简：不重复输出静态任务元数据与低频 db_ops_by_collection，skipped 聚合为 { count, by_reason }
    expect(summaries[0]?.wired_periodic_tasks).toBeUndefined();
    expect(summaries[0]?.unwired_periodic_tasks).toBeUndefined();
    expect(summaries[0]?.task_types).toBeUndefined();
    expect(summaries[0]?.fifteen_items_complete).toBeUndefined();
    expect(summaries[0]?.db_ops_by_collection).toBeUndefined();
    expect(summaries[0]?.skipped).toEqual(expect.objectContaining({
      count: expect.any(Number),
      by_reason: expect.objectContaining({
        no_provider_sources: expect.any(Number),
        no_due_season: 1,
      }),
    }));
    expect(summaries[0]?.ran).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotStrength,
      SyncJobType.BoardSnapshotSeason,
    ]));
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
    expect(summary?.skipped).toEqual(expect.objectContaining({
      count: expect.any(Number),
      by_reason: expect.objectContaining({
        lock_held: 1,
      }),
    }));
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
        severity: "error",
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
        severity: "error",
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
        severity: "error",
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

  it("marks timer_summary.outcome as degraded when proxy/circuit short-circuit occurs and emits db_ops_by_collection at >=50 ops", async () => {
    const handle = handleStub({
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        getTickSkippedCounters: vi.fn(() => ({
          skipped_budget: 2,
          skipped_circuit_open: 1,
          skipped_proxy_all_down: 3,
        })),
      },
    });
    handle.counter.end = vi.fn(() => ({
      read: 40,
      write: 15,
      by_collection: [{ collection: "ft_matches", read: 40, write: 15 }],
    }));

    const log = vi.fn();
    const result = await executeJobsTick(handle, {
      mode: "realtime",
      serverNow: new Date("2026-08-09T00:00:00.000Z"),
      log,
      quietWhenIdle: true,
    });
    expect(result.exitCode).toBe(0);
    const summary = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(summary).toMatchObject({
      outcome: "degraded",
      skipped_proxy_all_down: 3,
      skipped_circuit_open: 1,
      skipped_budget: 2,
      db_ops_by_collection: [{ collection: "ft_matches", read: 40, write: 15 }],
    });
  });

  it("CR-1: ProviderProxyUnavailableError thrown from provider dispatcher yields outcome=degraded and exitCode=0", async () => {
    const { ProviderProxyUnavailableError } = await import("../provider/operational-errors.js");
    const now = new Date("2026-08-09T00:00:00.000Z");
    const handle = handleStub({
      providerSources: { sources: [{ source_id: "bsd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        discardPendingLeagueSuccess: vi.fn(),
        getTickSkippedCounters: vi.fn(() => ({
          skipped_budget: 0,
          skipped_circuit_open: 0,
          skipped_proxy_all_down: 1,
        })),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.LiveMatch) return [];
          return [{ job_type: filter.job_type, status: "success", started_at: now }];
        }),
      },
      providerDispatcher: {
        run: vi.fn(async () => {
          throw new ProviderProxyUnavailableError("bsd", "2026-08-09T00:00:00.000Z");
        }),
      },
    });
    const log = vi.fn();
    const result = await executeJobsTick(handle, {
      mode: "realtime",
      serverNow: now,
      log,
    });
    expect(result.exitCode).toBe(0);
    const summary = log.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(summary).toMatchObject({
      outcome: "degraded",
      skipped_proxy_all_down: 1,
      failed: [],
    });
    expect(summary?.skipped).toEqual(expect.objectContaining({
      by_reason: expect.objectContaining({
        PROXY_ALL_DOWN: expect.any(Number),
      }),
    }));
  });

  it("CR-1: ProviderShortCircuitOpenError in periodic mode yields degraded; mixing a non-circuit error keeps outcome=failed", async () => {
    const { ProviderShortCircuitOpenError, ProviderProxyUnavailableError } = await import("../provider/operational-errors.js");
    const now = new Date("2026-08-09T00:00:00.000Z");

    const periodicHandle = handleStub({
      providerSources: { sources: [{ source_id: "bsd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        discardPendingLeagueSuccess: vi.fn(),
        getTickSkippedCounters: vi.fn(() => ({
          skipped_budget: 0,
          skipped_circuit_open: 0,
          skipped_proxy_all_down: 0,
        })),
      },
      providerStaleRecovery: {
        run: vi.fn(async () => {
          throw new ProviderShortCircuitOpenError("bsd", new Date("2026-08-09T00:01:00.000Z"));
        }),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.StaleRecovery) return [];
          return [{ job_type: filter.job_type, status: "success", started_at: now }];
        }),
      },
    });
    const periodicLog = vi.fn();
    const periodicResult = await executeJobsTick(periodicHandle, {
      mode: "periodic",
      serverNow: now,
      log: periodicLog,
    });
    expect(periodicResult.exitCode).toBe(0);
    const periodicSummary = periodicLog.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(periodicSummary).toMatchObject({
      outcome: "degraded",
      skipped_circuit_open: 1,
      failed: [],
    });

    const mixedHandle = handleStub({
      providerSources: { sources: [{ source_id: "bsd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        discardPendingLeagueSuccess: vi.fn(),
        getTickSkippedCounters: vi.fn(() => ({
          skipped_budget: 0,
          skipped_circuit_open: 0,
          skipped_proxy_all_down: 1,
        })),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.LiveMatch || filter.job_type === SyncJobType.NearMatch) return [];
          return [{ job_type: filter.job_type, status: "success", started_at: now }];
        }),
      },
      providerDispatcher: {
        run: vi.fn(async (jobType: SyncJobType) => {
          if (jobType === SyncJobType.LiveMatch) {
            throw new ProviderProxyUnavailableError("bsd", now.toISOString());
          }
          throw new Error("unexpected boom");
        }),
      },
    });
    const mixedLog = vi.fn();
    const mixedResult = await executeJobsTick(mixedHandle, {
      mode: "realtime",
      serverNow: now,
      log: mixedLog,
    });
    expect(mixedResult.exitCode).toBe(1);
    const mixedSummary = mixedLog.mock.calls
      .map(([entry]) => entry as Record<string, unknown>)
      .find((entry) => entry.event === "timer_summary");
    expect(mixedSummary?.outcome).toBe("failed");
    expect(mixedSummary?.failed).toEqual(expect.arrayContaining([
      expect.objectContaining({ task: SyncJobType.NearMatch, reason: "exception" }),
    ]));
  });

});
