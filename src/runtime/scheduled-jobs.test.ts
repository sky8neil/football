import { describe, expect, it, vi } from "vitest";
import { MatchLivePhase, PeriodType, Provider, RankingBoard, SCHEMA_VERSION, SettlementStatus, SyncJobType } from "../domain/enums.js";
import { conflictError } from "../domain/errors.js";
import { defaultLevelState, type Match, type RankingEntry, type User, type UserSeasonStats } from "../domain/types.js";
import { InMemorySchedulerStateStore } from "../infrastructure/cloudbase-scheduler-state.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import { ProviderRegistry } from "../provider/registry.js";
import { loadProviderSources } from "../provider/sources.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { BoardSnapshotService } from "../application/board-snapshot.js";
import { LeagueSeasonMaintenanceService } from "../application/league-season-maintenance.js";
import { PeriodFinalizeService } from "../application/period-finalize-service.js";
import { rankingPeriodLockKey } from "../application/settlement-item-application-service.js";
import { weeklyEvalAsOf, WeeklyLevelEvalService } from "../application/weekly-level-eval.js";
import {
  LEAGUE_SEASONS_CYCLE_KEY,
  LEAGUE_SEASONS_LOCK_KEY,
  MAINTENANCE_CLEANUP_CYCLE_KEY,
  MAINTENANCE_CLEANUP_LOCK_KEY,
  TIMER_TASK_TYPES,
  UNWIRED_PERIODIC_TASKS,
  WIRED_PERIODIC_TASKS,
  dueMatchPollDidWork,
  planScheduledJobs,
  planDuePeriodicJobs,
  planDueProviderJobs,
  runDuePeriodicJobs,
  runDueProviderJobs,
  runScheduledJobs,
} from "./scheduled-jobs.js";
import type { ApplicationRuntime } from "./application-runtime.js";
import { SYNC_TASKS_V1 } from "../sync/config.js";

const NOW = new Date("2026-08-09T00:00:00.000Z");

it("恢复任务按 60 分钟间隔调度", async () => {
  const input = {
    cloudDb: { query: vi.fn(async () => [recentSuccess("stale_recovery")]) } as unknown as Parameters<typeof planDueProviderJobs>[0]["cloudDb"],
    namespace: "test", providerRegistry: { dueLeagues: vi.fn(async () => []) },
    syncLeagueIds: [], sourceIds: ["fd"] as const, profile: "test" as const,
  };
  const decision = async (minutes: number) => (await planDueProviderJobs({ ...input, serverNow: new Date(NOW.getTime() + minutes * 60_000) })).find((row) => row.task === SyncJobType.StaleRecovery);
  expect(await decision(59)).toMatchObject({ action: "skip", reason: "interval_not_due" });
  expect(await decision(60)).toMatchObject({ action: "run", reason: "due" });
});

it("恢复任务延期到期后仍须等待一小时", async () => {
  const input = {
    cloudDb: { query: vi.fn(async () => [{ status: "deferred", started_at: NOW, next_attempt_at: new Date(NOW.getTime() + 60_000) }]) } as unknown as Parameters<typeof planDueProviderJobs>[0]["cloudDb"],
    namespace: "test", providerRegistry: { dueLeagues: vi.fn(async () => []) },
    syncLeagueIds: [], sourceIds: ["fd"] as const, profile: "test" as const,
    serverNow: new Date(NOW.getTime() + 15 * 60_000),
  };
  expect((await planDueProviderJobs(input)).find((row) => row.task === SyncJobType.StaleRecovery)).toMatchObject({ action: "skip", reason: "interval_not_due" });
});

it.each([
  [{ kind: "completed", items_failed: 0 }, "jobs_run", SyncJobType.StaleRecovery],
  [{ kind: "skipped", reason: "lock_held" }, "skipped", { task: SyncJobType.StaleRecovery, reason: "lock_held" }],
] as const)("恢复任务执行结果计入 %s", async (outcome, bucket, expected) => {
  const result = await runDueProviderJobs({
    cloudDb: { query: vi.fn(async (_collection: string, filter: { job_type?: string }) => filter.job_type === SyncJobType.StaleRecovery ? [] : [recentSuccess(filter.job_type ?? "")]) } as never,
    namespace: "test", dispatcher: { run: vi.fn() } as never,
    providerRegistry: { dueLeagues: vi.fn(async () => []) } as never,
    syncLeagueIds: [], sourceIds: ["fd"], profile: "test",
    reconcile: { run: vi.fn() } as never, staleRecovery: { run: vi.fn(async () => outcome) } as never,
    serverNow: NOW, log: vi.fn(),
  });
  expect(result[bucket]).toEqual(expect.arrayContaining([expected]));
});

function recentSuccess(jobType: string) {
  return { job_type: jobType, status: "success", started_at: NOW };
}

async function runDueLiveMatch(outcome: unknown) {
  const dispatchRun = vi.fn(async () => outcome);
  const querySpy = vi.fn(async (_collection: string, filter: { job_type?: string }) => {
    if (filter.job_type === SyncJobType.LiveMatch) return [];
    return [recentSuccess(filter.job_type ?? "")];
  });
  const result = await runDueProviderJobs({
    cloudDb: { query: querySpy } as unknown as Parameters<typeof runDueProviderJobs>[0]["cloudDb"],
    namespace: "football_test",
    dispatcher: { run: dispatchRun } as unknown as Parameters<typeof runDueProviderJobs>[0]["dispatcher"],
    providerRegistry: { dueLeagues: vi.fn(async () => []) } as unknown as Parameters<typeof runDueProviderJobs>[0]["providerRegistry"],
    syncLeagueIds: ["premier_league"],
    sourceIds: ["fd"],
    profile: "test",
    reconcile: { run: vi.fn(async () => ({ kind: "completed" })) } as unknown as Parameters<typeof runDueProviderJobs>[0]["reconcile"],
    staleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) } as unknown as Parameters<typeof runDueProviderJobs>[0]["staleRecovery"],
    serverNow: NOW,
    log: vi.fn(),
  });
  return { result, dispatchRun };
}

function runtimeStub(overrides: Record<string, unknown> = {}): ApplicationRuntime {
  return {
    db: { query: vi.fn(async () => []) },
    namespace: "football_test",
    repo: {
      matches: { findSettlementTodos: vi.fn(async () => []) },
      settlements: { findByStatus: vi.fn(async () => []) },
      rankings: { findAll: vi.fn(async () => []) },
    },
    log: vi.fn(),
    providerSources: { sources: [], sync_leagues: new Set(), sync_profile: "test" },
    providerRegistry: { beginTickCache: vi.fn(), endTickCache: vi.fn(), dueLeagues: vi.fn(async () => []) },
    providerDispatcher: { run: vi.fn() },
    providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
    leagueSeasons: { run: vi.fn(async () => ({ seasons_checked: 0, completed: 0, reopened: 0 })) },
    providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
    schedulerState: {
      getSettlementFallback: vi.fn(async () => null),
      upsertSettlementFallback: vi.fn(async () => undefined),
      getPeriodicJobCycle: vi.fn(async () => null),
      upsertPeriodicJobCycle: vi.fn(async () => undefined),
    },
    periodFinalize: {
      finalize: vi.fn(async () => ({
        period_type: "week",
        period_key: "2026-W32",
        due: true,
        skipped: false,
        finalized_count: 0,
        skipped_count: 0,
      })),
    },
    dailyConsistency: {
      run: vi.fn(async () => ({
        kind: "completed",
        checked_at: NOW,
        differences: [],
        skipped_active_settlement: [],
      })),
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
}

describe("TIMER_TASK_TYPES", () => {
  it("keeps the original seven timer tasks including independent settlement", () => {
    expect(TIMER_TASK_TYPES).toEqual([
      SyncJobType.PostFinishVerify,
      SyncJobType.LiveMatch,
      SyncJobType.NearMatch,
      SyncJobType.FutureSchedule,
      SyncJobType.FullScheduleVerify,
      SyncJobType.ProviderReconcile,
      SyncJobType.StaleRecovery,
      "settlement",
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotStrength,
      SyncJobType.BoardSnapshotSeason,
      SyncJobType.BoardSnapshotSeasonFinal,
    ]);
  });
});

describe("UNWIRED_PERIODIC_TASKS", () => {
  it("lists all §7.3 periodic jobs as wired and claims fifteen items complete", () => {
    expect(WIRED_PERIODIC_TASKS.map((row) => row.task)).toEqual([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
      SyncJobType.WeeklyLevelEval,
      SyncJobType.LevelCorrectionReeval,
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotStrength,
      SyncJobType.BoardSnapshotSeason,
      SyncJobType.BoardSnapshotSeasonFinal,
    ]);
    expect(WIRED_PERIODIC_TASKS.every((row) => row.status === "wired")).toBe(true);
    expect(UNWIRED_PERIODIC_TASKS).toEqual([]);
  });

  it("展示用间隔与 SYNC_TASKS_V1 不漂移（本列表只是文案，数值必须一致）", () => {
    const minutes = (row: Record<string, unknown>): number => (
      typeof row.intervalMinutes === "number"
        ? row.intervalMinutes
        : typeof row.intervalHours === "number"
          ? (row.intervalHours as number) * 60
          : Number.NaN
    );
    for (const row of WIRED_PERIODIC_TASKS) {
      const declared = SYNC_TASKS_V1[row.task]?.intervalMinutes;
      if (row.task === SyncJobType.WeeklyLevelEval || row.task === SyncJobType.BoardSnapshotSeasonFinal) {
        // cron 驱动 / 事件驱动，没有常规间隔
        expect(declared).toBeUndefined();
        continue;
      }
      expect(declared).toBeDefined();
      expect(minutes(row as unknown as Record<string, unknown>)).toBe(declared);
    }
  });
});

describe("runScheduledJobs", () => {
  it("runs league maintenance after settlement and continues periodic jobs on failure", async () => {
    const settlement = vi.fn(async () => []);
    const maintenance = vi.fn(async () => { throw new Error("maintenance failed"); });
    const runtime = runtimeStub({
      repo: { matches: { findSettlementTodos: settlement }, settlements: { findByStatus: vi.fn(async () => []) }, rankings: { findAll: vi.fn(async () => []) } },
      leagueSeasons: { run: maintenance },
    });
    const result = await runScheduledJobs({ runtime, serverNow: NOW });
    expect(settlement.mock.invocationCallOrder[0]!).toBeLessThan(maintenance.mock.invocationCallOrder[0]!);
    expect(result.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.DailyConsistency]));
    expect(result.leagueSeasons).toBeNull();
    expect(result.errors).toContainEqual(new Error("maintenance failed"));
  });
  it("runs settlement after provider jobs and always ends the tick cache", async () => {
    const beginTickCache = vi.fn();
    const endTickCache = vi.fn();
    const query = vi.fn(async () => []);
    const reconcileRun = vi.fn(async () => ({ kind: "completed" }));
    const findSettlementTodos = vi.fn(async () => []);
    const findByStatus = vi.fn(async () => []);
    const runtime = runtimeStub({
      db: { query },
      repo: { matches: { findSettlementTodos }, settlements: { findByStatus }, rankings: { findAll: vi.fn(async () => []) } },
      providerRegistry: { beginTickCache, endTickCache, dueLeagues: vi.fn() },
      providerReconcile: { run: reconcileRun },
    });

    const result = await runScheduledJobs({
      runtime,
      serverNow: new Date("2026-08-09T00:00:00.000Z"),
    });

    expect(beginTickCache).toHaveBeenCalledTimes(1);
    expect(endTickCache).toHaveBeenCalledTimes(1);
    expect(reconcileRun).not.toHaveBeenCalled();
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(result.providerData).toEqual(expect.objectContaining({
      outcome: "completed",
      reason: "no_provider_sources",
      jobs_run: expect.arrayContaining([SyncJobType.PeriodFinalize, SyncJobType.DailyConsistency]),
    }));
    expect(result.settlements).toEqual([]);
    expect(result.leagueSeasons).toEqual({ seasons_checked: 0, completed: 0, reopened: 0 });
    expect(result.errors).toEqual([]);
  });

  it("still runs settlement and ends the tick cache when provider jobs throw", async () => {
    const beginTickCache = vi.fn();
    const endTickCache = vi.fn();
    const findSettlementTodos = vi.fn(async () => []);
    const findByStatus = vi.fn(async () => []);
    const runtime = runtimeStub({
      repo: { matches: { findSettlementTodos }, settlements: { findByStatus }, rankings: { findAll: vi.fn(async () => []) } },
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache,
        endTickCache,
        dueLeagues: vi.fn(async () => []),
      },
      providerDispatcher: { run: vi.fn(async () => { throw new Error("due league failed"); }) },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
    });

    const result = await runScheduledJobs({
      runtime,
      serverNow: new Date("2026-08-09T00:00:00.000Z"),
    });
    expect(result.errors.map((error) => error instanceof Error ? error.message : error)).toEqual(
      expect.arrayContaining(["due league failed"]),
    );
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(beginTickCache).toHaveBeenCalledTimes(1);
    expect(endTickCache).toHaveBeenCalledTimes(1);
  });

  it("still runs settlement when dispatcher returns items_failed without throwing", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const findByStatus = vi.fn(async () => []);
    const runtime = runtimeStub({
      repo: { matches: { findSettlementTodos }, settlements: { findByStatus }, rankings: { findAll: vi.fn(async () => []) } },
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.LiveMatch) return [];
          return [recentSuccess(filter.job_type ?? "")];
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
    });

    const result = await runScheduledJobs({ runtime, serverNow: NOW });
    expect(result.providerData).toEqual(expect.objectContaining({
      outcome: "failed",
      jobs_run: expect.arrayContaining([SyncJobType.PeriodFinalize, SyncJobType.DailyConsistency]),
      failed: [expect.objectContaining({ task: SyncJobType.LiveMatch, reason: "items_failed", items_failed: 1 })],
    }));
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });

  it("still runs settlement when dispatcher defers or skips without treating them as ran", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const nextAttemptAt = new Date(NOW.getTime() + 60_000);
    const runtime = runtimeStub({
      repo: { matches: { findSettlementTodos }, settlements: { findByStatus: vi.fn(async () => []) }, rankings: { findAll: vi.fn(async () => []) } },
      providerSources: { sources: [{ source_id: "fd" }], sync_leagues: new Set(["premier_league"]), sync_profile: "test" },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
      },
      db: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => {
          if (filter.job_type === SyncJobType.LiveMatch || filter.job_type === SyncJobType.NearMatch) return [];
          return [recentSuccess(filter.job_type ?? "")];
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
    });

    const result = await runScheduledJobs({ runtime, serverNow: NOW });
    expect(result.providerData).toEqual(expect.objectContaining({
      outcome: "completed",
      jobs_run: expect.arrayContaining([SyncJobType.PeriodFinalize, SyncJobType.DailyConsistency]),
    }));
    expect(result.providerData.deferred).toEqual([
      {
        task: SyncJobType.LiveMatch,
        next_attempt_at: nextAttemptAt.toISOString(),
        retry_attempt: 0,
        last_error_code: "ECONNRESET",
      },
    ]);
    expect(result.providerData.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.NearMatch, reason: "lock_held" },
    ]));
    expect(findSettlementTodos).toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });
});

describe("runDueProviderJobs outcomes", () => {
  it("records completed items_failed as failed, not ran", async () => {
    const { result, dispatchRun } = await runDueLiveMatch({
      kind: "completed",
      fixtures: {
        kind: "completed",
        job_type: SyncJobType.LiveMatch,
        items_read: 2,
        items_changed: 1,
        items_failed: 1,
      },
    });
    expect(dispatchRun).toHaveBeenCalledWith(SyncJobType.LiveMatch, NOW);
    expect(result).toEqual(expect.objectContaining({
      outcome: "failed",
      jobs_run: [],
      failed: [{ task: SyncJobType.LiveMatch, reason: "items_failed", items_failed: 1 }],
      errors: [],
    }));
  });

  it("records dispatcher skipped and deferred separately from ran", async () => {
    const nextAttemptAt = new Date(NOW.getTime() + 120_000);
    const { result } = await runDueLiveMatch({
      kind: "deferred",
      fixtures: {
        kind: "deferred",
        job_type: SyncJobType.LiveMatch,
        next_attempt_at: nextAttemptAt,
        retry_attempt: 1,
        last_error_code: null,
      },
    });
    expect(result).toEqual(expect.objectContaining({
      outcome: "completed",
      jobs_run: [],
      deferred: [{
        task: SyncJobType.LiveMatch,
        next_attempt_at: nextAttemptAt.toISOString(),
        retry_attempt: 1,
        last_error_code: null,
      }],
    }));

    const skipped = await runDueLiveMatch({
      kind: "skipped",
      fixtures: { kind: "skipped", job_type: SyncJobType.LiveMatch, reason: "lock_held" },
    });
    expect(skipped.result).toEqual(expect.objectContaining({
      outcome: "completed",
      jobs_run: [],
      skipped: expect.arrayContaining([{ task: SyncJobType.LiveMatch, reason: "lock_held" }]),
    }));
  });
});

describe("planScheduledJobs", () => {
  it("[Slice 2] weekly due 超过 1 小时宽限后恢复独立 Strength 与 SeasonFinal 调度", async () => {
    const runtime = runtimeStub();
    const within = await planScheduledJobs({
      runtime,
      serverNow: new Date(WEEKLY_AS_OF.getTime() + 30 * 60_000),
    });
    expect(within.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotStrength, action: "skip", reason: "inline_weekly_refresh" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "inline_weekly_refresh" },
    ]));

    const beyond = await planScheduledJobs({
      runtime,
      serverNow: new Date(WEEKLY_AS_OF.getTime() + 61 * 60_000),
    });
    expect(beyond.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotStrength, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
  });

  it("prints due/skip decisions without dispatching provider work", async () => {
    const dispatcherRun = vi.fn();
    const reconcileRun = vi.fn();
    const planned = await planScheduledJobs({
      runtime: runtimeStub({
        providerDispatcher: { run: dispatcherRun },
        providerReconcile: { run: reconcileRun },
      }),
      serverNow: new Date("2026-08-09T00:00:00.000Z"),
    });
    expect(dispatcherRun).not.toHaveBeenCalled();
    expect(reconcileRun).not.toHaveBeenCalled();
    expect(planned.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.LiveMatch, action: "skip", reason: "no_provider_sources" },
      { task: SyncJobType.ProviderReconcile, action: "skip", reason: "no_provider_sources" },
    ]));
    expect(planned.settlement).toEqual({ task: "settlement", action: "run", reason: "due" });
    expect(planned.fifteen_items_complete).toBe(true);
    expect(planned.wired_periodic_tasks).toBe(WIRED_PERIODIC_TASKS);
    expect(planned.unwired_periodic_tasks).toBe(UNWIRED_PERIODIC_TASKS);
    expect(planned.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.PeriodFinalize, action: "run", reason: "due" },
      { task: SyncJobType.DailyConsistency, action: "run", reason: "due" },
      {
        task: SyncJobType.WeeklyLevelEval,
        action: "run",
        reason: "due",
        as_of: weeklyEvalAsOf(new Date("2026-08-09T00:00:00.000Z")).toISOString(),
      },
      { task: SyncJobType.BoardSnapshotCareer, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
  });
});

describe("快慢任务分离", () => {
  const SLOW_TASKS = [
    SyncJobType.FutureSchedule,
    SyncJobType.FullScheduleVerify,
    SyncJobType.ProviderReconcile,
    SyncJobType.StaleRecovery,
  ] as const;

  function splitRuntime() {
    const dueLeagues = vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) => (
      jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
        ? ["premier_league"]
        : []
    ));
    const runtime = runtimeStub({
      db: { query: vi.fn(async () => []) },
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues,
      },
    });
    return { runtime, dueLeagues };
  }

  it("realtime 不规划慢任务，periodic 规划慢任务，all 每项只出现一次", async () => {
    const realtimeRuntime = splitRuntime();
    const realtime = await planScheduledJobs({ runtime: realtimeRuntime.runtime, serverNow: NOW, mode: "realtime" });
    for (const task of SLOW_TASKS) {
      expect(realtime.tasks.some((decision) => decision.task === task)).toBe(false);
    }
    expect(realtime.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ task: SyncJobType.LiveMatch }),
      expect.objectContaining({ task: SyncJobType.NearMatch }),
      expect.objectContaining({ task: SyncJobType.PostFinishVerify }),
    ]));
    expect(realtimeRuntime.dueLeagues).not.toHaveBeenCalled();

    const periodic = await planScheduledJobs({ runtime: splitRuntime().runtime, serverNow: NOW, mode: "periodic" });
    for (const task of SLOW_TASKS) {
      expect(periodic.tasks.filter((decision) => decision.task === task)).toHaveLength(1);
    }

    const all = await planScheduledJobs({ runtime: splitRuntime().runtime, serverNow: NOW });
    for (const task of [...SLOW_TASKS, SyncJobType.LiveMatch, SyncJobType.NearMatch, SyncJobType.PostFinishVerify]) {
      expect(all.tasks.filter((decision) => decision.task === task)).toHaveLength(1);
    }
  });

  it("realtime 不执行慢任务，periodic 正常执行慢任务", async () => {
    const dispatchRun = vi.fn(async (..._args: unknown[]) => ({ kind: "completed" }));
    const reconcileRun = vi.fn(async () => ({ kind: "completed" }));
    const staleRun = vi.fn(async () => ({ kind: "completed", items_failed: 0 }));
    const runtime = runtimeStub({
      db: { query: vi.fn(async () => []) },
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) => (
          jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
            ? ["premier_league"]
            : []
        )),
      },
      providerDispatcher: { run: dispatchRun },
      providerReconcile: { run: reconcileRun },
      providerStaleRecovery: { run: staleRun },
    });

    await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });
    for (const task of SLOW_TASKS) {
      expect(dispatchRun.mock.calls.some(([job]) => job === task)).toBe(false);
    }
    expect(reconcileRun).not.toHaveBeenCalled();
    expect(staleRun).not.toHaveBeenCalled();

    await runScheduledJobs({ runtime, serverNow: NOW, mode: "periodic" });
    expect(dispatchRun).toHaveBeenCalledWith(SyncJobType.FutureSchedule, NOW, "premier_league");
    expect(dispatchRun).toHaveBeenCalledWith(SyncJobType.FullScheduleVerify, NOW, "premier_league");
    expect(reconcileRun).toHaveBeenCalledTimes(1);
    expect(staleRun).toHaveBeenCalledTimes(1);
  });

  it("mode all 同时执行实时与慢任务且不重复", async () => {
    const dispatchRun = vi.fn(async (..._args: unknown[]) => ({ kind: "completed" }));
    const reconcileRun = vi.fn(async () => ({ kind: "completed" }));
    const staleRun = vi.fn(async () => ({ kind: "completed", items_failed: 0 }));
    const runtime = runtimeStub({
      db: { query: vi.fn(async () => []) },
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) => (
          jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
            ? ["premier_league"]
            : []
        )),
      },
      providerDispatcher: { run: dispatchRun },
      providerReconcile: { run: reconcileRun },
      providerStaleRecovery: { run: staleRun },
    });

    await runScheduledJobs({ runtime, serverNow: NOW });
    expect(dispatchRun.mock.calls.filter(([job]) => job === SyncJobType.LiveMatch)).toHaveLength(1);
    expect(dispatchRun.mock.calls.filter(([job]) => job === SyncJobType.FutureSchedule)).toHaveLength(1);
    expect(dispatchRun.mock.calls.filter(([job]) => job === SyncJobType.FullScheduleVerify)).toHaveLength(1);
    expect(reconcileRun).toHaveBeenCalledTimes(1);
    expect(staleRun).toHaveBeenCalledTimes(1);
  });

  it("慢任务规划失败不阻断核心周期任务，核心规划失败也不阻断慢任务", async () => {
    const periodFinalize = vi.fn(async () => ({
      period_type: "week",
      period_key: "2026-W32",
      due: true,
      skipped: false,
      finalized_count: 0,
      skipped_count: 0,
    }));
    const slowPlanningFailure = runtimeStub({
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => { throw new Error("slow planning failed"); }),
      },
      periodFinalize: { finalize: periodFinalize },
    });
    const periodic = await runScheduledJobs({
      runtime: slowPlanningFailure,
      serverNow: NOW,
      mode: "periodic",
    });
    expect(periodic.providerData.jobs_run).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
    ]));
    expect(periodic.errors).toContainEqual(new Error("slow planning failed"));

    const dispatchRun = vi.fn(async () => ({ kind: "completed" }));
    const corePlanningFailure = runtimeStub({
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) => (
          jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
            ? ["premier_league"]
            : []
        )),
      },
      providerDispatcher: { run: dispatchRun },
      schedulerState: {
        getPeriodicJobCycle: vi.fn(async () => { throw new Error("core planning failed"); }),
        upsertPeriodicJobCycle: vi.fn(async () => undefined),
      },
    });
    const coreFailed = await runScheduledJobs({
      runtime: corePlanningFailure,
      serverNow: NOW,
      mode: "periodic",
    });
    expect(dispatchRun).toHaveBeenCalledWith(SyncJobType.FutureSchedule, NOW, "premier_league");
    expect(coreFailed.providerData.jobs_run).toEqual(expect.arrayContaining([
      `${SyncJobType.FutureSchedule}:premier_league`,
    ]));
    expect(coreFailed.errors).toContainEqual(new Error("core planning failed"));
  });

  it("周期合并保留慢任务 deferred 输出", async () => {
    const nextAttemptAt = new Date(NOW.getTime() + 60_000);
    const expectedDeferred = {
      task: `${SyncJobType.FutureSchedule}:premier_league`,
      next_attempt_at: nextAttemptAt.toISOString(),
      retry_attempt: 2,
      last_error_code: "ECONNRESET",
    };
    const makeRuntime = () => runtimeStub({
      db: { query: vi.fn(async () => []) },
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) => (
          jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
            ? ["premier_league"]
            : []
        )),
      },
      providerDispatcher: {
        run: vi.fn(async (jobType: string) => (
          jobType === SyncJobType.FutureSchedule
            ? {
                kind: "deferred",
                fixtures: {
                  kind: "deferred",
                  job_type: SyncJobType.FutureSchedule,
                  next_attempt_at: nextAttemptAt,
                  retry_attempt: 2,
                  last_error_code: "ECONNRESET",
                },
              }
            : { kind: "completed" }
        )),
      },
    });

    const all = await runScheduledJobs({ runtime: makeRuntime(), serverNow: NOW, mode: "all" });
    expect(all.providerData.deferred).toEqual(expect.arrayContaining([expectedDeferred]));

    const periodic = await runScheduledJobs({ runtime: makeRuntime(), serverNow: NOW, mode: "periodic" });
    expect(periodic.providerData.deferred).toEqual(expect.arrayContaining([expectedDeferred]));
  });

  it("mode all 慢速同步先于 due poll 与结算执行且不重复", async () => {
    const repo = new InMemoryRepository();
    const baseMatches = repo.matches;
    const duePoll = vi.fn((now: Date) => baseMatches.findDueByNextPollAt(now));
    const settlement = vi.fn((query: Parameters<typeof baseMatches.findSettlementTodos>[0]) => (
      baseMatches.findSettlementTodos(query)
    ));
    const trackedRepo = Object.create(repo, {
      matches: {
        value: {
          ...baseMatches,
          findDueByNextPollAt: duePoll,
          findSettlementTodos: settlement,
        },
      },
    });
    const dispatchRun = vi.fn(async (..._args: unknown[]) => ({ kind: "completed" }));
    const reconcileRun = vi.fn(async () => ({ kind: "completed" }));
    const staleRun = vi.fn(async () => ({ kind: "completed", items_failed: 0 }));
    const runtime = runtimeStub({
      repo: trackedRepo,
      db: { query: vi.fn(async () => []) },
      providerSources: {
        sources: [{ source_id: "fd" }],
        sync_leagues: new Set(["premier_league"]),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) => (
          jobType === SyncJobType.FutureSchedule || jobType === SyncJobType.FullScheduleVerify
            ? ["premier_league"]
            : []
        )),
      },
      providerDispatcher: { run: dispatchRun },
      providerReconcile: { run: reconcileRun },
      providerStaleRecovery: { run: staleRun },
    });

    const result = await runScheduledJobs({ runtime, serverNow: NOW, mode: "all" });
    expect(result.errors).toEqual([]);

    const futureScheduleCall = dispatchRun.mock.calls.findIndex(([job]) => job === SyncJobType.FutureSchedule);
    expect(futureScheduleCall).toBeGreaterThanOrEqual(0);
    const slowSyncOrder = dispatchRun.mock.invocationCallOrder[futureScheduleCall]!;
    expect(slowSyncOrder).toBeLessThan(duePoll.mock.invocationCallOrder[0]!);
    expect(reconcileRun.mock.invocationCallOrder[0]!).toBeLessThan(duePoll.mock.invocationCallOrder[0]!);
    expect(staleRun.mock.invocationCallOrder[0]!).toBeLessThan(duePoll.mock.invocationCallOrder[0]!);
    expect(duePoll.mock.invocationCallOrder[0]!).toBeLessThan(settlement.mock.invocationCallOrder[0]!);

    expect(dispatchRun.mock.calls.filter(([job]) => job === SyncJobType.FutureSchedule)).toHaveLength(1);
    expect(dispatchRun.mock.calls.filter(([job]) => job === SyncJobType.FullScheduleVerify)).toHaveLength(1);
    expect(reconcileRun).toHaveBeenCalledTimes(1);
    expect(staleRun).toHaveBeenCalledTimes(1);
  });
});


describe("结算按需降频", () => {
  it("realtime 无冻结且未到期时不查结算，到期后才查", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const runtime = runtimeStub({
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });

    const skipped = await runScheduledJobs({
      runtime,
      serverNow: NOW,
      mode: "realtime",
      settlementCheck: { policy: "on_demand", due: false },
    });
    expect(findSettlementTodos).not.toHaveBeenCalled();
    expect(skipped.settlementCheck).toEqual({ checked: false, hadWork: false });

    const checked = await runScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 60_000),
      mode: "realtime",
      settlementCheck: { policy: "on_demand", due: true },
    });
    expect(findSettlementTodos).toHaveBeenCalledTimes(1);
    expect(checked.settlementCheck).toEqual({ checked: true, hadWork: false });
  });

  it("mode all 与单轮 CLI 无策略时始终检查结算", async () => {
    const findSettlementTodos = vi.fn(async () => []);
    const runtime = runtimeStub({
      repo: {
        matches: { findSettlementTodos, findById: vi.fn() },
        settlements: { findByStatus: vi.fn(async () => []), findByMatch: vi.fn(async () => []) },
        rankings: { findAll: vi.fn(async () => []) },
      },
    });
    await runScheduledJobs({ runtime, serverNow: NOW, mode: "all" });
    expect(findSettlementTodos).toHaveBeenCalledTimes(1);
  });
});

const FINALIZE_NOW = new Date("2026-08-09T16:00:00.000Z");

function makeWeekRanking(overrides: Partial<RankingEntry> = {}): RankingEntry {
  return {
    schema_version: 1,
    period_type: PeriodType.Week,
    period_key: "2026-W32",
    user_id: "00000000-0000-4000-8000-000000000091",
    period_score: 12,
    valid_predictions: 1,
    wdl_hits: 1,
    exact_hits: 1,
    last_scoring_match_at: new Date("2026-08-08T06:00:00.000Z"),
    global_rank: null,
    is_final: false,
    created_at: new Date("2026-08-08T06:00:00.000Z"),
    updated_at: new Date("2026-08-08T06:00:00.000Z"),
    ...overrides,
  };
}

describe("wired period_finalize and daily_consistency", () => {
  it("enumerates ended unfinalized weeks, persists scheduler_state, and skips the next hour", async () => {
    const repo = new InMemoryRepository();
    await repo.rankings.insert(makeWeekRanking());
    await repo.rankings.insert(makeWeekRanking({
      user_id: "00000000-0000-4000-8000-000000000092",
      period_key: "2026-W31",
      is_final: false,
    }));
    await repo.rankings.insert(makeWeekRanking({
      user_id: "00000000-0000-4000-8000-000000000093",
      period_key: "2026-W33",
    }));
    const schedulerState = new InMemorySchedulerStateStore();
    const runtime = runtimeStub({
      repo,
      schedulerState,
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: FINALIZE_NOW,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const planned = await planScheduledJobs({ runtime, serverNow: FINALIZE_NOW });
    expect(planned.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        task: SyncJobType.PeriodFinalize,
        action: "run",
        due_period_keys: ["2026-W31", "2026-W32"],
      }),
    ]));

    const first = await runScheduledJobs({ runtime, serverNow: FINALIZE_NOW });
    expect(first.providerData.jobs_run).toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
    ]));
    const week32 = await repo.rankings.findByPeriod(PeriodType.Week, "2026-W32");
    const week31 = await repo.rankings.findByPeriod(PeriodType.Week, "2026-W31");
    const week33 = await repo.rankings.findByPeriod(PeriodType.Week, "2026-W33");
    expect(week32).toHaveLength(1);
    expect(week31).toHaveLength(1);
    expect(week33).toHaveLength(1);
    expect(week32).toEqual([expect.objectContaining({
      user_id: "00000000-0000-4000-8000-000000000091",
      period_key: "2026-W32",
      is_final: true,
    })]);
    expect(week31).toEqual([expect.objectContaining({
      user_id: "00000000-0000-4000-8000-000000000092",
      period_key: "2026-W31",
      is_final: true,
    })]);
    expect(week33).toEqual([expect.objectContaining({
      user_id: "00000000-0000-4000-8000-000000000093",
      period_key: "2026-W33",
      is_final: false,
    })]);
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.PeriodFinalize)).toEqual(
      expect.objectContaining({ completed_cycle_at: FINALIZE_NOW }),
    );

    const laterSameHour = new Date(FINALIZE_NOW.getTime() + 30 * 60_000);
    const secondPlan = await planScheduledJobs({ runtime, serverNow: laterSameHour });
    expect(secondPlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.PeriodFinalize, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.DailyConsistency, action: "skip", reason: "interval_not_due" },
    ]));
    const second = await runScheduledJobs({ runtime, serverNow: laterSameHour });
    expect(second.providerData.jobs_run).not.toEqual(expect.arrayContaining([
      SyncJobType.PeriodFinalize,
      SyncJobType.DailyConsistency,
    ]));
    expect(await repo.rankings.findByPeriod(PeriodType.Week, "2026-W33")).toEqual(week33);
  });

  it("[A-S5-12] does not advance the period_finalize cycle when any due week is lock-held", async () => {
    const repo = new InMemoryRepository();
    await repo.rankings.insert(makeWeekRanking());
    await repo.rankings.insert(makeWeekRanking({
      user_id: "00000000-0000-4000-8000-000000000095",
      period_key: "2026-W31",
      is_final: false,
    }));
    const schedulerState = new InMemorySchedulerStateStore();
    const runtime = runtimeStub({
      repo,
      schedulerState,
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: FINALIZE_NOW,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });
    const blockedPeriodKey = "2026-W32";
    const blockedLockKey = rankingPeriodLockKey(PeriodType.Week, blockedPeriodKey);
    await repo.jobLocks.acquire(
      blockedLockKey,
      "other-owner",
      new Date(Date.now() + 60 * 60_000),
    );

    try {
      const first = await runScheduledJobs({ runtime, serverNow: FINALIZE_NOW });
      expect(first.providerData.jobs_run ?? []).not.toContain(SyncJobType.PeriodFinalize);
      expect(first.providerData.skipped).toEqual(expect.arrayContaining([
        { task: SyncJobType.PeriodFinalize, reason: "lock_held" },
      ]));
      expect(await repo.rankings.findByPeriod(PeriodType.Week, "2026-W31")).toEqual([
        expect.objectContaining({ is_final: true }),
      ]);
      expect(await repo.rankings.findByPeriod(PeriodType.Week, blockedPeriodKey)).toEqual([
        expect.objectContaining({ is_final: false }),
      ]);
      expect(await schedulerState.getPeriodicJobCycle(SyncJobType.PeriodFinalize)).toBeNull();
    } finally {
      await repo.jobLocks.release(blockedLockKey, "other-owner");
    }

    const retryAt = new Date(FINALIZE_NOW.getTime() + 15 * 60_000);
    const retry = await runScheduledJobs({ runtime, serverNow: retryAt });
    expect(retry.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.PeriodFinalize]));
    expect(await repo.rankings.findByPeriod(PeriodType.Week, blockedPeriodKey)).toEqual([
      expect.objectContaining({ is_final: true }),
    ]);
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.PeriodFinalize)).toEqual(
      expect.objectContaining({ completed_cycle_at: retryAt }),
    );
  });

  it("alerts daily_consistency mismatches without rewriting caches", async () => {
    const repo = new InMemoryRepository();
    const userId = "00000000-0000-4000-8000-000000000094";
    const schedulerState = new InMemorySchedulerStateStore();
    const dailyRun = vi.fn(async () => ({
      kind: "completed" as const,
      checked_at: FINALIZE_NOW,
      differences: [{
        scope: "career" as const,
        key: userId,
        fields: ["career_points"],
        actual: { career_points: 0 },
        expected: { career_points: 3 },
      }],
      skipped_active_settlement: [],
    }));
    const log = vi.fn();
    const runtime = runtimeStub({
      repo,
      log,
      schedulerState,
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: { run: dailyRun },
    });
    const result = await runScheduledJobs({ runtime, serverNow: FINALIZE_NOW });
    expect(dailyRun).toHaveBeenCalledWith(FINALIZE_NOW);
    expect(result.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.DailyConsistency]));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "daily_consistency_mismatch",
      code: "DAILY_CONSISTENCY_MISMATCH",
      difference_count: 1,
    }));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.DailyConsistency)).toEqual(
      expect.objectContaining({ completed_cycle_at: FINALIZE_NOW }),
    );
  });
});

const WEEKLY_AS_OF = new Date("2026-08-10T02:00:00.000Z");
const WEEKLY_START = new Date("2026-08-10T02:10:00.000Z");
const BEFORE_WEEKLY_START = new Date("2026-08-10T02:09:00.000Z");
const PREV_WEEKLY_AS_OF = new Date("2026-08-03T02:00:00.000Z");
const WEEKLY_REPEAT = new Date("2026-08-10T02:20:00.000Z");
const WEEKLY_DELAYED = new Date("2026-08-10T05:00:00.000Z");

describe("wired weekly_level_eval and inline strength snapshot", () => {
  it("waits until Monday 02:10 UTC, uses as_of 02:00 UTC, refreshes strength once, and skips repeat ticks", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.WeeklyLevelEval,
      completed_cycle_at: PREV_WEEKLY_AS_OF,
      updated_at: PREV_WEEKLY_AS_OF,
    });
    const weeklyRun = vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow));
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.BoardSnapshotStrength,
      completed_cycle_at: new Date("2026-08-09T03:00:00.000Z"),
      updated_at: new Date("2026-08-09T03:00:00.000Z"),
    });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      weeklyLevelEval: { run: weeklyRun },
      boardSnapshot: new BoardSnapshotService(repo),
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: WEEKLY_START,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    expect(weeklyEvalAsOf(BEFORE_WEEKLY_START).toISOString()).toBe(PREV_WEEKLY_AS_OF.toISOString());
    expect(weeklyEvalAsOf(WEEKLY_START).toISOString()).toBe(WEEKLY_AS_OF.toISOString());
    const earlyPlan = await planScheduledJobs({ runtime, serverNow: BEFORE_WEEKLY_START });
    expect(earlyPlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
    ]));
    const early = await runScheduledJobs({ runtime, serverNow: BEFORE_WEEKLY_START });
    expect(weeklyRun).not.toHaveBeenCalled();
    expect(early.providerData.jobs_run ?? []).not.toContain(SyncJobType.WeeklyLevelEval);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, BEFORE_WEEKLY_START)).toEqual([]);

    const duePlan = await planScheduledJobs({ runtime, serverNow: WEEKLY_START });
    expect(duePlan.tasks).toEqual(expect.arrayContaining([
      {
        task: SyncJobType.WeeklyLevelEval,
        action: "run",
        reason: "due",
        as_of: WEEKLY_AS_OF.toISOString(),
      },
    ]));
    expect(duePlan.wired_periodic_tasks.map((row) => row.task)).toContain(SyncJobType.BoardSnapshotStrength);
    expect(duePlan.wired_periodic_tasks.map((row) => row.task)).toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(duePlan.unwired_periodic_tasks).toEqual([]);
    expect(duePlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotStrength, action: "skip", reason: "inline_weekly_refresh" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "inline_weekly_refresh" },
    ]));
    const first = await runScheduledJobs({ runtime, serverNow: WEEKLY_START });
    expect(weeklyRun).toHaveBeenCalledTimes(1);
    expect(weeklyRun).toHaveBeenCalledWith(WEEKLY_START);
    expect(first.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.WeeklyLevelEval]));
    expect(first.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotStrength);
    expect(first.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, WEEKLY_START)).toEqual([
      expect.objectContaining({ snapshot_kind: "head", snapshot_at: WEEKLY_START }),
    ]);
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_AS_OF, updated_at: WEEKLY_START }),
    );
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotStrength)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_START, updated_at: WEEKLY_START }),
    );

    const repeatPlan = await planScheduledJobs({ runtime, serverNow: WEEKLY_REPEAT });
    expect(repeatPlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
    const repeat = await runScheduledJobs({ runtime, serverNow: WEEKLY_REPEAT });
    expect(weeklyRun).toHaveBeenCalledTimes(1);
    expect(repeat.providerData.jobs_run ?? []).not.toContain(SyncJobType.WeeklyLevelEval);
    expect(repeat.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotStrength);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, WEEKLY_REPEAT)).toEqual([]);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, WEEKLY_START)).toHaveLength(1);
  });

  it("keeps delayed ticks on the Monday 02:00 UTC as_of and does not mark a skipped lock", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const lockHeld = vi.fn(async () => ({
      kind: "skipped" as const,
      as_of: WEEKLY_AS_OF,
      evaluated_count: 0,
      changed_count: 0,
      skipped_count: 0,
    }));
    const lockedRuntime = runtimeStub({
      repo,
      schedulerState,
      weeklyLevelEval: { run: lockHeld },
    });
    const locked = await runScheduledJobs({ runtime: lockedRuntime, serverNow: WEEKLY_DELAYED });
    expect(lockHeld).toHaveBeenCalledWith(WEEKLY_DELAYED);
    expect(locked.providerData.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, reason: "lock_held" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toBeNull();

    const weeklyRun = vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow));
    const runtime = runtimeStub({
      repo,
      schedulerState,
      weeklyLevelEval: { run: weeklyRun },
      boardSnapshot: new BoardSnapshotService(repo),
    });
    const delayedPlan = await planScheduledJobs({ runtime, serverNow: WEEKLY_DELAYED });
    expect(delayedPlan.tasks).toEqual(expect.arrayContaining([
      {
        task: SyncJobType.WeeklyLevelEval,
        action: "run",
        reason: "due",
        as_of: WEEKLY_AS_OF.toISOString(),
      },
    ]));
    const delayed = await runScheduledJobs({ runtime, serverNow: WEEKLY_DELAYED });
    expect(weeklyRun).toHaveBeenCalledWith(WEEKLY_DELAYED);
    expect(delayed.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.WeeklyLevelEval]));
    expect(delayed.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotStrength);
    expect(delayed.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, WEEKLY_DELAYED)).toEqual([
      expect.objectContaining({ snapshot_kind: "head", snapshot_at: WEEKLY_DELAYED }),
    ]);
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_AS_OF, updated_at: WEEKLY_DELAYED }),
    );
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotStrength)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_DELAYED, updated_at: WEEKLY_DELAYED }),
    );
  });

  it("does not mark WeeklyLevelEval cycle completed when users are skipped due to SETTLEMENT_ALREADY_RUNNING or failed, and retries on next tick", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const partialRun = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "completed" as const,
        as_of: WEEKLY_AS_OF,
        evaluated_count: 1,
        changed_count: 1,
        skipped_count: 1,
        settlement_skipped_count: 1,
        failed_count: 0,
      })
      .mockResolvedValueOnce({
        kind: "completed" as const,
        as_of: WEEKLY_AS_OF,
        evaluated_count: 1,
        changed_count: 0,
        skipped_count: 1,
        settlement_skipped_count: 0,
        failed_count: 0,
      });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      weeklyLevelEval: { run: partialRun },
      boardSnapshot: new BoardSnapshotService(repo),
    });

    const firstTick = await runScheduledJobs({ runtime, serverNow: WEEKLY_START });
    expect(partialRun).toHaveBeenCalledTimes(1);
    expect(firstTick.providerData.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, reason: "settlement_already_running" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toBeNull();

    // Next tick retries and completes the cycle once settlement_skipped_count === 0 && failed_count === 0
    const secondTick = await runScheduledJobs({ runtime, serverNow: WEEKLY_REPEAT });
    expect(partialRun).toHaveBeenCalledTimes(2);
    expect(secondTick.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.WeeklyLevelEval]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_AS_OF, updated_at: WEEKLY_REPEAT }),
    );
  });

  it("does not mark WeeklyLevelEval cycle completed when a user lock is held (deferred), and retries after the lock is released", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const deferredRun = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "completed" as const,
        as_of: WEEKLY_AS_OF,
        evaluated_count: 0,
        changed_count: 0,
        skipped_count: 0,
        settlement_skipped_count: 0,
        failed_count: 0,
        deferred_count: 1,
      })
      .mockResolvedValueOnce({
        kind: "completed" as const,
        as_of: WEEKLY_AS_OF,
        evaluated_count: 1,
        changed_count: 1,
        skipped_count: 0,
        settlement_skipped_count: 0,
        failed_count: 0,
        deferred_count: 0,
      });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      weeklyLevelEval: { run: deferredRun },
      boardSnapshot: new BoardSnapshotService(repo),
    });

    const firstTick = await runScheduledJobs({ runtime, serverNow: WEEKLY_START });
    expect(deferredRun).toHaveBeenCalledTimes(1);
    expect(firstTick.providerData.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, reason: "user_lock_held" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toBeNull();

    const secondTick = await runScheduledJobs({ runtime, serverNow: WEEKLY_REPEAT });
    expect(deferredRun).toHaveBeenCalledTimes(2);
    expect(secondTick.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.WeeklyLevelEval]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_AS_OF, updated_at: WEEKLY_REPEAT }),
    );
  });

  it("marks WeeklyLevelEval cycle completed when users are only skipped because they were already evaluated", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const idempotentRun = vi.fn().mockResolvedValue({
      kind: "completed" as const,
      as_of: WEEKLY_AS_OF,
      evaluated_count: 0,
      changed_count: 0,
      skipped_count: 2,
      settlement_skipped_count: 0,
      failed_count: 0,
      deferred_count: 0,
    });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      weeklyLevelEval: { run: idempotentRun },
      boardSnapshot: new BoardSnapshotService(repo),
    });

    const firstTick = await runScheduledJobs({ runtime, serverNow: WEEKLY_START });
    expect(idempotentRun).toHaveBeenCalledTimes(1);
    expect(firstTick.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.WeeklyLevelEval]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toEqual(
      expect.objectContaining({ completed_cycle_at: WEEKLY_AS_OF, updated_at: WEEKLY_START }),
    );
  });

  it("[Slice 4] listDuePeriodKeys 优先调用 rankings.findUnfinalizedWeeks 而非全表 findAll", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    await repo.rankings.insert({
      schema_version: 1,
      period_type: PeriodType.Week,
      period_key: "2026-W31",
      user_id: "u1",
      period_score: 12,
      valid_predictions: 1,
      wdl_hits: 1,
      exact_hits: 1,
      last_scoring_match_at: new Date("2026-08-01T12:00:00.000Z"),
      global_rank: 1,
      is_final: false,
      created_at: new Date("2026-08-01T12:00:00.000Z"),
      updated_at: new Date("2026-08-01T12:00:00.000Z"),
    });
    const baseRankings = repo.rankings;
    const findAllSpy = vi.fn(() => baseRankings.findAll());
    const findUnfinalizedSpy = vi.fn(() => baseRankings.findUnfinalizedWeeks!());
    const trackedRepo = Object.create(repo, {
      rankings: {
        value: {
          ...baseRankings,
          findAll: findAllSpy,
          findUnfinalizedWeeks: findUnfinalizedSpy,
        },
      },
    });
    const runtime = runtimeStub({ repo: trackedRepo, schedulerState });
    const plan = await planScheduledJobs({ runtime, serverNow: WEEKLY_START });
    expect(plan.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        task: SyncJobType.PeriodFinalize,
        action: "run",
        due_period_keys: ["2026-W31"],
      }),
    ]));
    expect(findUnfinalizedSpy).toHaveBeenCalledTimes(1);
    expect(findAllSpy).not.toHaveBeenCalled();
  });
});

const SNAPSHOT_T0 = new Date("2026-08-11T12:00:00.000Z");
const SNAPSHOT_PLUS_30M = new Date(SNAPSHOT_T0.getTime() + 30 * 60_000);
const SNAPSHOT_PLUS_60M = new Date(SNAPSHOT_T0.getTime() + 60 * 60_000);
const SNAPSHOT_PLUS_24H = new Date(SNAPSHOT_T0.getTime() + 24 * 60 * 60_000);

describe("wired career/season hourly and strength daily snapshots", () => {
  it("runs career and season hourly, strength daily, and does not refresh strength again in the weekly tick", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.WeeklyLevelEval,
      completed_cycle_at: weeklyEvalAsOf(SNAPSHOT_T0),
      updated_at: SNAPSHOT_T0,
    });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot: new BoardSnapshotService(repo),
      weeklyLevelEval: { run: vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow)) },
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: SNAPSHOT_T0,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const firstPlan = await planScheduledJobs({ runtime, serverNow: SNAPSHOT_T0 });
    expect(firstPlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotCareer, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "run", reason: "due" },
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
    ]));
    expect(firstPlan.unwired_periodic_tasks).toEqual([]);
    expect(firstPlan.fifteen_items_complete).toBe(true);
    expect(firstPlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
    const first = await runScheduledJobs({ runtime, serverNow: SNAPSHOT_T0 });
    expect(first.providerData.jobs_run).toEqual(expect.arrayContaining([
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotSeason,
      SyncJobType.BoardSnapshotStrength,
    ]));
    expect(first.providerData.jobs_run ?? []).not.toContain(SyncJobType.WeeklyLevelEval);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Career, SNAPSHOT_T0)).toEqual([
      expect.objectContaining({ snapshot_kind: "head", snapshot_at: SNAPSHOT_T0 }),
    ]);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Season, SNAPSHOT_T0)).toEqual([
      expect.objectContaining({ snapshot_kind: "head", snapshot_at: SNAPSHOT_T0 }),
    ]);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, SNAPSHOT_T0)).toEqual([
      expect.objectContaining({ snapshot_kind: "head", snapshot_at: SNAPSHOT_T0 }),
    ]);

    const plus30Plan = await planScheduledJobs({ runtime, serverNow: SNAPSHOT_PLUS_30M });
    expect(plus30Plan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotCareer, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotSeason, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "skip", reason: "interval_not_due" },
    ]));
    const plus30 = await runScheduledJobs({ runtime, serverNow: SNAPSHOT_PLUS_30M });
    expect(plus30.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotCareer);
    expect(plus30.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeason);
    expect(plus30.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotStrength);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Career, SNAPSHOT_PLUS_30M)).toEqual([]);

    const plus60Plan = await planScheduledJobs({ runtime, serverNow: SNAPSHOT_PLUS_60M });
    expect(plus60Plan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotCareer, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "skip", reason: "interval_not_due" },
    ]));
    const plus60 = await runScheduledJobs({ runtime, serverNow: SNAPSHOT_PLUS_60M });
    expect(plus60.providerData.jobs_run).toEqual(expect.arrayContaining([
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotSeason,
    ]));
    expect(plus60.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotStrength);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Career, SNAPSHOT_PLUS_60M)).toHaveLength(1);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Season, SNAPSHOT_PLUS_60M)).toHaveLength(1);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, SNAPSHOT_PLUS_60M)).toEqual([]);

    const plus24Plan = await planScheduledJobs({ runtime, serverNow: SNAPSHOT_PLUS_24H });
    expect(plus24Plan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotCareer, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
      { task: SyncJobType.BoardSnapshotStrength, action: "run", reason: "due" },
    ]));
    const plus24 = await runScheduledJobs({ runtime, serverNow: SNAPSHOT_PLUS_24H });
    expect(plus24.providerData.jobs_run).toEqual(expect.arrayContaining([
      SyncJobType.BoardSnapshotCareer,
      SyncJobType.BoardSnapshotSeason,
      SyncJobType.BoardSnapshotStrength,
    ]));
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Strength, SNAPSHOT_PLUS_24H)).toHaveLength(1);
  });
});

const SEASON_FINAL_BEFORE = new Date("2026-06-29T02:20:00.000Z");
const SEASON_FINAL_START = new Date("2026-07-06T02:10:00.000Z");
const SEASON_FINAL_AS_OF = new Date("2026-07-06T02:00:00.000Z");
const SEASON_FINAL_REPEAT = new Date("2026-07-06T02:20:00.000Z");
const SEASON_FINAL_CATCHUP = new Date("2026-08-10T12:00:00.000Z");

function makeSnapshotUser(userId: string): User {
  return {
    schema_version: 1,
    user_id: userId,
    openid: `openid_${userId}`,
    unionid: null,
    nickname: userId,
    favorite_team_id: null,
    status: "active",
    career_points: 0,
    career_valid_predictions: 0,
    career_wdl_hits: 0,
    career_exact_hits: 0,
    career_last_scoring_match_at: null,
    career_level: 1,
    career_best_level: 1,
    career_level_state: defaultLevelState(),
    deleted_at: null,
    created_at: SEASON_FINAL_BEFORE,
    updated_at: SEASON_FINAL_BEFORE,
  };
}

function makeSnapshotSeasonStats(userId: string, overrides: Partial<UserSeasonStats> = {}): UserSeasonStats {
  return {
    schema_version: 1,
    user_id: userId,
    level_season_id: "2025_2026",
    points: 48,
    valid_predictions: 4,
    wdl_hits: 3,
    exact_hits: 2,
    last_scoring_match_at: new Date("2026-06-28T10:00:00.000Z"),
    level: 1,
    best_level: 1,
    level_state: defaultLevelState(),
    is_level_frozen: false,
    created_at: SEASON_FINAL_BEFORE,
    updated_at: SEASON_FINAL_BEFORE,
    ...overrides,
  };
}

describe("wired board_snapshot_season_final event", () => {
  it("does not freeze before the first weekly eval after season end, then writes is_final rows and stays idempotent", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const user = makeSnapshotUser("00000000-0000-4000-8000-000000000201");
    await repo.users.insert(user);
    await repo.userSeasonStats.insert(makeSnapshotSeasonStats(user.user_id));
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.WeeklyLevelEval,
      completed_cycle_at: weeklyEvalAsOf(SEASON_FINAL_BEFORE),
      updated_at: SEASON_FINAL_BEFORE,
    });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot: new BoardSnapshotService(repo),
      weeklyLevelEval: { run: vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow)) },
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: SEASON_FINAL_BEFORE,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const beforePlan = await planScheduledJobs({ runtime, serverNow: SEASON_FINAL_BEFORE });
    expect(beforePlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
    ]));
    const before = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_BEFORE });
    expect(before.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(before.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.BoardSnapshotSeason]));
    expect(await repo.boardSnapshots.findFinalBySeason("2025_2026")).toEqual([]);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Season, SEASON_FINAL_BEFORE)).toEqual([
      expect.objectContaining({ is_final: false, snapshot_at: SEASON_FINAL_BEFORE, level_season_id: "2025_2026" }),
    ]);

    const duePlan = await planScheduledJobs({ runtime, serverNow: SEASON_FINAL_START });
    expect(duePlan.tasks).toEqual(expect.arrayContaining([
      {
        task: SyncJobType.WeeklyLevelEval,
        action: "run",
        reason: "due",
        as_of: SEASON_FINAL_AS_OF.toISOString(),
      },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "inline_weekly_refresh" },
      { task: SyncJobType.BoardSnapshotSeason, action: "run", reason: "due" },
    ]));
    const first = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_START });
    expect(first.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.WeeklyLevelEval]));
    expect(first.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    const finals = await repo.boardSnapshots.findFinalBySeason("2025_2026");
    expect(finals).toEqual([
      expect.objectContaining({
        is_final: true,
        level_season_id: "2025_2026",
        user_id: user.user_id,
        season_points: 48,
        snapshot_at: SEASON_FINAL_AS_OF,
      }),
    ]);
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotSeasonFinal)).toEqual(
      expect.objectContaining({ completed_cycle_at: SEASON_FINAL_START }),
    );

    await repo.userSeasonStats.update({
      ...(await repo.userSeasonStats.findByUserAndSeason(user.user_id, "2025_2026"))!,
      points: 60,
      updated_at: SEASON_FINAL_REPEAT,
    });
    const repeatPlan = await planScheduledJobs({ runtime, serverNow: SEASON_FINAL_REPEAT });
    expect(repeatPlan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
    const repeat = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_REPEAT });
    expect(repeat.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(await repo.boardSnapshots.findFinalBySeason("2025_2026")).toEqual(finals);
  });

  it("catch-up generates a missed season final without using a regular season snapshot", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const user = makeSnapshotUser("00000000-0000-4000-8000-000000000202");
    await repo.users.insert(user);
    await repo.userSeasonStats.insert(makeSnapshotSeasonStats(user.user_id, { is_level_frozen: true }));
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.WeeklyLevelEval,
      completed_cycle_at: weeklyEvalAsOf(SEASON_FINAL_CATCHUP),
      updated_at: SEASON_FINAL_CATCHUP,
    });
    const generate = vi.fn(async () => []);
    const generateSeasonFinal = vi.fn(async (levelSeasonId: string, serverNow: Date) =>
      new BoardSnapshotService(repo).generateSeasonFinal(levelSeasonId, serverNow),
    );
    const runtime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot: { generate, generateSeasonFinal },
      weeklyLevelEval: { run: vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow)) },
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: SEASON_FINAL_CATCHUP,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const plan = await planScheduledJobs({ runtime, serverNow: SEASON_FINAL_CATCHUP });
    expect(plan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
      {
        task: SyncJobType.BoardSnapshotSeasonFinal,
        action: "run",
        reason: "due",
        due_level_season_ids: ["2025_2026"],
      },
    ]));
    const result = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_CATCHUP });
    expect(result.providerData.jobs_run).toEqual(expect.arrayContaining([SyncJobType.BoardSnapshotSeasonFinal]));
    expect(generateSeasonFinal).toHaveBeenCalledWith("2025_2026", SEASON_FINAL_CATCHUP);
    expect(generate).not.toHaveBeenCalledWith("2025_2026", SEASON_FINAL_CATCHUP);
    expect(await repo.boardSnapshots.findFinalBySeason("2025_2026")).toEqual([
      expect.objectContaining({
        is_final: true,
        level_season_id: "2025_2026",
        season_points: 48,
        snapshot_at: SEASON_FINAL_AS_OF,
      }),
    ]);
    expect(await repo.boardSnapshots.findByBoardAndSnapshotAt(RankingBoard.Season, SEASON_FINAL_AS_OF)).toEqual([]);
  });

  it("[A-S5-12] does not advance the season-final cycle when any due season is lock-held", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const user = makeSnapshotUser("00000000-0000-4000-8000-000000000205");
    await repo.users.insert(user);
    await repo.userSeasonStats.insert(makeSnapshotSeasonStats(user.user_id, {
      level_season_id: "2024_2025",
      is_level_frozen: true,
    }));
    await repo.userSeasonStats.insert(makeSnapshotSeasonStats(user.user_id, {
      level_season_id: "2025_2026",
      is_level_frozen: true,
    }));
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.WeeklyLevelEval,
      completed_cycle_at: weeklyEvalAsOf(SEASON_FINAL_CATCHUP),
      updated_at: SEASON_FINAL_CATCHUP,
    });
    const generateSeasonFinal = vi.fn(async (levelSeasonId: string) => {
      if (levelSeasonId === "2025_2026") {
        throw conflictError("SETTLEMENT_ALREADY_RUNNING", "season final lock held");
      }
      return [];
    });
    const runtime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot: { generate: vi.fn(async () => []), generateSeasonFinal },
      weeklyLevelEval: { run: vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow)) },
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: SEASON_FINAL_CATCHUP,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const first = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_CATCHUP });
    expect(generateSeasonFinal).toHaveBeenCalledWith("2024_2025", SEASON_FINAL_CATCHUP);
    expect(generateSeasonFinal).toHaveBeenCalledWith("2025_2026", SEASON_FINAL_CATCHUP);
    expect(first.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(first.providerData.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.BoardSnapshotSeasonFinal, reason: "lock_held" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotSeasonFinal)).toBeNull();

    generateSeasonFinal.mockImplementation(async () => []);
    const retryAt = new Date(SEASON_FINAL_CATCHUP.getTime() + 15 * 60_000);
    const retry = await runScheduledJobs({ runtime, serverNow: retryAt });
    expect(retry.providerData.jobs_run).toEqual(expect.arrayContaining([
      SyncJobType.BoardSnapshotSeasonFinal,
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotSeasonFinal)).toEqual(
      expect.objectContaining({ completed_cycle_at: retryAt }),
    );
  });

  it("does not catch-up an immutable season final when that season's final eval has not frozen levels", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const user = makeSnapshotUser("00000000-0000-4000-8000-000000000203");
    await repo.users.insert(user);
    await repo.userSeasonStats.insert(makeSnapshotSeasonStats(user.user_id, { is_level_frozen: false }));
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.WeeklyLevelEval,
      completed_cycle_at: weeklyEvalAsOf(SEASON_FINAL_CATCHUP),
      updated_at: SEASON_FINAL_CATCHUP,
    });
    const generateSeasonFinal = vi.fn(async (levelSeasonId: string, serverNow: Date) =>
      new BoardSnapshotService(repo).generateSeasonFinal(levelSeasonId, serverNow),
    );
    const runtime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot: { generate: vi.fn(async () => []), generateSeasonFinal },
      weeklyLevelEval: { run: vi.fn(async (serverNow: Date) => new WeeklyLevelEvalService(repo).run(serverNow)) },
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: SEASON_FINAL_CATCHUP,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const plan = await planScheduledJobs({ runtime, serverNow: SEASON_FINAL_CATCHUP });
    expect(plan.tasks).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, action: "skip", reason: "interval_not_due" },
      { task: SyncJobType.BoardSnapshotSeasonFinal, action: "skip", reason: "no_due_season" },
    ]));
    const result = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_CATCHUP });
    expect(result.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(generateSeasonFinal).not.toHaveBeenCalled();
    expect(await repo.boardSnapshots.findFinalBySeason("2025_2026")).toEqual([]);
  });

  it("does not generate a season final when weekly eval is lock-skipped across a season boundary", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const user = makeSnapshotUser("00000000-0000-4000-8000-000000000204");
    await repo.users.insert(user);
    await repo.userSeasonStats.insert(makeSnapshotSeasonStats(user.user_id, { is_level_frozen: false }));
    const generateSeasonFinal = vi.fn(async (levelSeasonId: string, serverNow: Date) =>
      new BoardSnapshotService(repo).generateSeasonFinal(levelSeasonId, serverNow),
    );
    const lockHeld = vi.fn(async () => ({
      kind: "skipped" as const,
      as_of: SEASON_FINAL_AS_OF,
      evaluated_count: 0,
      changed_count: 0,
      skipped_count: 0,
    }));
    const runtime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot: { generate: vi.fn(async () => []), generateSeasonFinal },
      weeklyLevelEval: { run: lockHeld },
      periodFinalize: new PeriodFinalizeService(repo),
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: SEASON_FINAL_START,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
    });

    const result = await runScheduledJobs({ runtime, serverNow: SEASON_FINAL_START });
    expect(lockHeld).toHaveBeenCalledWith(SEASON_FINAL_START);
    expect(result.providerData.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, reason: "lock_held" },
    ]));
    expect(result.providerData.jobs_run ?? []).not.toContain(SyncJobType.BoardSnapshotSeasonFinal);
    expect(generateSeasonFinal).not.toHaveBeenCalled();
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toBeNull();
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotSeasonFinal)).toBeNull();
    expect(await repo.boardSnapshots.findFinalBySeason("2025_2026")).toEqual([]);
  });

  it("[Slice 5.4] runs maintenanceCleanup once per 24h in periodic jobs and skips within 24h", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const cleanupRun = vi.fn(async (now: Date) => ({
      ran_at: now.toISOString(),
      deleted: {
        auth_sessions: 2,
        provider_usage: 5,
        sync_logs: 3,
        provider_snapshots: 1,
        board_snapshots: 0,
      },
    }));
    const runtime = runtimeStub({
      repo,
      schedulerState,
      periodFinalize: new PeriodFinalizeService(repo),
      boardSnapshot: { generate: vi.fn(async () => []), generateSeasonFinal: vi.fn(async () => []) },
      weeklyLevelEval: {
        run: vi.fn(async (now: Date) => ({
          kind: "completed" as const,
          as_of: weeklyEvalAsOf(now),
          evaluated_count: 0,
          changed_count: 0,
          skipped_count: 0,
        })),
      },
      dailyConsistency: {
        run: vi.fn(async (now: Date) => ({
          kind: "completed" as const,
          checked_at: now,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
      maintenanceCleanup: { run: cleanupRun },
    });

    const first = await runScheduledJobs({ runtime, serverNow: NOW });
    expect(cleanupRun).toHaveBeenCalledTimes(1);
    expect(first.providerData.jobs_run).toContain("maintenance_cleanup");
    expect((await schedulerState.getPeriodicJobCycle("maintenance_cleanup"))?.completed_cycle_at).toEqual(NOW);

    const second = await runScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 60 * 60_000),
    });
    expect(cleanupRun).toHaveBeenCalledTimes(1);
    expect(second.providerData.skipped).toEqual(expect.arrayContaining([
      { task: "maintenance_cleanup", reason: "interval_not_due" },
    ]));
  });

  it("[Slice 2] truncated maintenance cleanup 不推进周期，留待下一 tick 继续清理", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const cleanupRun = vi.fn(async (now: Date) => ({
      ran_at: now.toISOString(),
      deleted: {
        auth_sessions: 0,
        provider_usage: 0,
        sync_logs: 0,
        provider_snapshots: 0,
        board_snapshots: 0,
      },
      truncated: true,
    }));
    const runtime = runtimeStub({
      repo,
      schedulerState,
      maintenanceCleanup: { run: cleanupRun },
    });

    const result = await runDuePeriodicJobs({ runtime, serverNow: NOW });
    expect(result.jobs_run).toContain(MAINTENANCE_CLEANUP_CYCLE_KEY);
    expect(cleanupRun).toHaveBeenCalledTimes(1);
    expect(await schedulerState.getPeriodicJobCycle(MAINTENANCE_CLEANUP_CYCLE_KEY)).toBeNull();
  });

  it("[Slice 3.2] planScheduledJobs observes due maintenance_cleanup and runScheduledJobs respects sync:maintenance_cleanup lock", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const cleanupRun = vi.fn(async (now: Date) => ({
      ran_at: now.toISOString(),
      deleted: {
        auth_sessions: 0,
        provider_usage: 0,
        sync_logs: 0,
        provider_snapshots: 0,
        board_snapshots: 0,
      },
    }));
    const runtime = runtimeStub({
      repo,
      schedulerState,
      periodFinalize: new PeriodFinalizeService(repo),
      boardSnapshot: { generate: vi.fn(async () => []), generateSeasonFinal: vi.fn(async () => []) },
      weeklyLevelEval: {
        run: vi.fn(async (now: Date) => ({
          kind: "completed" as const,
          as_of: weeklyEvalAsOf(now),
          evaluated_count: 0,
          changed_count: 0,
          skipped_count: 0,
        })),
      },
      dailyConsistency: {
        run: vi.fn(async (now: Date) => ({
          kind: "completed" as const,
          checked_at: now,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
      maintenanceCleanup: { run: cleanupRun },
    });

    const dryPlan = await planScheduledJobs({ runtime, serverNow: NOW, mode: "periodic" });
    expect(dryPlan.tasks).toEqual(expect.arrayContaining([
      { task: MAINTENANCE_CLEANUP_CYCLE_KEY, action: "run", reason: "due" },
    ]));

    // Hold distributed lock -> cleanup must skip with lock_held and NOT advance cycle
    const lockLease = new Date(Math.max(Date.now(), NOW.getTime()) + 10 * 60_000);
    await repo.jobLocks.acquire(MAINTENANCE_CLEANUP_LOCK_KEY, "other-worker", lockLease);
    const blocked = await runDuePeriodicJobs({ runtime, serverNow: NOW });
    expect(cleanupRun).not.toHaveBeenCalled();
    expect(blocked.skipped).toEqual(expect.arrayContaining([
      { task: MAINTENANCE_CLEANUP_CYCLE_KEY, reason: "lock_held" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(MAINTENANCE_CLEANUP_CYCLE_KEY)).toBeNull();

    // Release lock -> cleanup runs and releases lock on completion
    await repo.jobLocks.release(MAINTENANCE_CLEANUP_LOCK_KEY, "other-worker");
    const ranRes = await runDuePeriodicJobs({ runtime, serverNow: NOW });
    expect(cleanupRun).toHaveBeenCalledTimes(1);
    expect(ranRes.jobs_run).toContain(MAINTENANCE_CLEANUP_CYCLE_KEY);
    const nextPlan = await planScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 60 * 60_000),
      mode: "periodic",
    });
    expect(nextPlan.tasks).toEqual(expect.arrayContaining([
      { task: MAINTENANCE_CLEANUP_CYCLE_KEY, action: "skip", reason: "interval_not_due" },
    ]));
  });

  it("[Slice 2] runDuePeriodicJobs 在 WeeklyLevelEval failed_count>0 时返回 failed、不推进周期且不刷爆 Strength 快照；user_lock_held 仍按 skipped 处理", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    const boardSnapshot = new BoardSnapshotService(repo);
    const generateSpy = vi.spyOn(boardSnapshot, "generate");
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.PeriodFinalize,
      completed_cycle_at: WEEKLY_START,
      updated_at: WEEKLY_START,
    });
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.DailyConsistency,
      completed_cycle_at: WEEKLY_START,
      updated_at: WEEKLY_START,
    });
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.BoardSnapshotCareer,
      completed_cycle_at: WEEKLY_START,
      updated_at: WEEKLY_START,
    });
    await schedulerState.upsertPeriodicJobCycle({
      job_type: SyncJobType.BoardSnapshotSeason,
      completed_cycle_at: WEEKLY_START,
      updated_at: WEEKLY_START,
    });

    // Case 1: failed_count = 1 (如 INVALID_LEDGER) -> outcome="failed", errors 非空, 无 Strength 快照, 不推进周期
    const log = vi.fn();
    const failedWeekly = new WeeklyLevelEvalService(repo);
    const failedSpy = vi.spyOn(failedWeekly, "run").mockResolvedValue({
      kind: "completed",
      as_of: WEEKLY_AS_OF,
      evaluated_count: 1,
      changed_count: 0,
      skipped_count: 0,
      settlement_skipped_count: 0,
      failed_count: 1,
      deferred_count: 0,
    });
    const failedRuntime = runtimeStub({
      repo,
      schedulerState,
      boardSnapshot,
      weeklyLevelEval: failedWeekly,
      log,
    });
    const failedTick = await runDuePeriodicJobs({ runtime: failedRuntime, serverNow: WEEKLY_START });
    expect(failedTick.outcome).toBe("failed");
    expect(failedTick.failed).toEqual([
      { task: SyncJobType.WeeklyLevelEval, reason: "user_eval_failed", items_failed: 1 },
    ]);
    expect((failedTick.errors as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "weekly_level_eval_job_failed",
      failed_count: 1,
    }));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.WeeklyLevelEval)).toBeNull();
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.BoardSnapshotStrength)).toBeNull();
    expect(generateSpy).not.toHaveBeenCalled();

    // Case 2: 仅 user_lock_held (deferred_count = 1, failed_count = 0) -> 保持 skipped, 不误报 failed
    failedSpy.mockResolvedValueOnce({
      kind: "completed",
      as_of: WEEKLY_AS_OF,
      evaluated_count: 0,
      changed_count: 0,
      skipped_count: 0,
      settlement_skipped_count: 0,
      failed_count: 0,
      deferred_count: 1,
    });
    const deferredTick = await runDuePeriodicJobs({ runtime: failedRuntime, serverNow: WEEKLY_REPEAT });
    expect(deferredTick.outcome).toBe("completed");
    expect(deferredTick.failed).toEqual([]);
    expect(deferredTick.errors).toEqual([]);
    expect(deferredTick.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.WeeklyLevelEval, reason: "user_lock_held" },
    ]));
    expect(generateSpy).not.toHaveBeenCalled();
  });

  it("[Slice 3] 周期补偿扫描 pending 改判重评，撞锁不推进周期", async () => {
    const schedulerState = new InMemorySchedulerStateStore();
    const runPendingCompensation = vi.fn(
      async (
        _serverNow: Date,
        _completedWeeklyAsOf: Date | null,
      ): Promise<{
        kind: "completed" | "skipped" | "deferred";
        scanned_count: number;
        completed_count: number;
        pending_count: number;
      }> => ({
        kind: "completed",
        scanned_count: 1,
        completed_count: 1,
        pending_count: 0,
      }),
    );
    const runtime = runtimeStub({
      schedulerState,
      levelCorrectionReeval: { runPendingCompensation },
    });

    const first = await runDuePeriodicJobs({ runtime, serverNow: NOW });

    expect(runPendingCompensation).toHaveBeenCalledTimes(1);
    expect(runPendingCompensation.mock.calls[0]?.[0]).toBe(NOW);
    expect(first.jobs_run).toContain(SyncJobType.LevelCorrectionReeval);
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.LevelCorrectionReeval))
      .toMatchObject({ completed_cycle_at: NOW });

    const withinInterval = await runDuePeriodicJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 10 * 60_000),
    });
    expect(withinInterval.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.LevelCorrectionReeval, reason: "interval_not_due" },
    ]));
    expect(runPendingCompensation).toHaveBeenCalledTimes(1);

    runPendingCompensation.mockResolvedValueOnce({
      kind: "skipped",
      scanned_count: 1,
      completed_count: 0,
      pending_count: 1,
    });
    const blocked = await runDuePeriodicJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 20 * 60_000),
    });
    expect(blocked.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.LevelCorrectionReeval, reason: "lock_held" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.LevelCorrectionReeval))
      .toMatchObject({ completed_cycle_at: NOW });
  });

  it("[Slice 3] 周期补偿 deferred 按实际原因上报，不误报 weekly_eval_incomplete", async () => {
    const schedulerState = new InMemorySchedulerStateStore();
    let reason: "user_lock_held" | "weekly_eval_incomplete" = "user_lock_held";
    const runPendingCompensation = vi.fn(async () => ({
      kind: "deferred" as const,
      scanned_count: 1,
      completed_count: 0,
      pending_count: 1,
      deferred_reason: reason,
    }));
    const runtime = runtimeStub({
      schedulerState,
      levelCorrectionReeval: { runPendingCompensation },
    });

    const userLocked = await runDuePeriodicJobs({ runtime, serverNow: NOW });

    expect(userLocked.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.LevelCorrectionReeval, reason: "user_lock_held" },
    ]));
    expect(userLocked.skipped).not.toEqual(expect.arrayContaining([
      { task: SyncJobType.LevelCorrectionReeval, reason: "weekly_eval_incomplete" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.LevelCorrectionReeval)).toBeNull();

    reason = "weekly_eval_incomplete";
    const weeklyIncomplete = await runDuePeriodicJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 60_000),
    });

    expect(weeklyIncomplete.skipped).toEqual(expect.arrayContaining([
      { task: SyncJobType.LevelCorrectionReeval, reason: "weekly_eval_incomplete" },
    ]));
    expect(await schedulerState.getPeriodicJobCycle(SyncJobType.LevelCorrectionReeval)).toBeNull();
  });

  it("僵死 running 日志超出租约按失败冷却收敛；provider_reconcile 享 60m 短冷却；leagueSeasons 受分布式锁保护 (A-S3-10)", async () => {
    const query = vi.fn(async (_col: string, filter: { job_type?: string }) => {
      if (filter.job_type === SyncJobType.ProviderReconcile) {
        return [{ job_type: SyncJobType.ProviderReconcile, status: "running", started_at: new Date(NOW.getTime() - 15 * 60_000) }];
      }
      if (filter.job_type === SyncJobType.StaleRecovery) {
        return [{ job_type: SyncJobType.StaleRecovery, status: "running", started_at: new Date(NOW.getTime() - 60 * 60_000) }];
      }
      if (filter.job_type === SyncJobType.LiveMatch) {
        return [{ job_type: SyncJobType.LiveMatch, status: "running", started_at: new Date(NOW.getTime() - 1 * 60_000) }];
      }
      return [{ job_type: filter.job_type, status: "success", started_at: NOW }];
    });
    const decisions = await planDueProviderJobs({
      cloudDb: { query } as never,
      namespace: "ft",
      providerRegistry: { dueLeagues: vi.fn(async () => []) } as never,
      syncLeagueIds: [],
      sourceIds: ["fd"],
      profile: "prod",
      serverNow: NOW,
    });
    expect(decisions.find((d) => d.task === SyncJobType.ProviderReconcile)).toEqual({
      task: SyncJobType.ProviderReconcile,
      action: "skip",
      reason: "failed_cooldown",
    });
    expect(decisions.find((d) => d.task === SyncJobType.StaleRecovery)).toEqual({
      task: SyncJobType.StaleRecovery,
      action: "run",
      reason: "due",
    });
    expect(decisions.find((d) => d.task === SyncJobType.LiveMatch)).toEqual({
      task: SyncJobType.LiveMatch,
      action: "skip",
      reason: "interval_not_due",
    });

    // 超 60m 后 provider_reconcile 从 failed/僵死 running 恢复放行
    const afterCooldown = await planDueProviderJobs({
      cloudDb: {
        query: vi.fn(async (_col: string, filter: { job_type?: string }) => (
          filter.job_type === SyncJobType.ProviderReconcile
            ? [{ job_type: SyncJobType.ProviderReconcile, status: "failed", started_at: new Date(NOW.getTime() - 60 * 60_000) }]
            : [{ job_type: filter.job_type, status: "success", started_at: NOW }]
        )),
      } as never,
      namespace: "ft",
      providerRegistry: { dueLeagues: vi.fn(async () => []) } as never,
      syncLeagueIds: [],
      sourceIds: ["fd"],
      profile: "prod",
      serverNow: NOW,
    });
    expect(afterCooldown.find((d) => d.task === SyncJobType.ProviderReconcile)).toEqual({
      task: SyncJobType.ProviderReconcile,
      action: "run",
      reason: "due",
    });

    // leagueSeasons 受 sync:league_seasons 分布式锁保护
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    await schedulerState.upsertPeriodicJobCycle({ job_type: SyncJobType.PeriodFinalize, completed_cycle_at: NOW, updated_at: NOW });
    await schedulerState.upsertPeriodicJobCycle({ job_type: SyncJobType.DailyConsistency, completed_cycle_at: NOW, updated_at: NOW });
    await schedulerState.upsertPeriodicJobCycle({ job_type: SyncJobType.LevelCorrectionReeval, completed_cycle_at: NOW, updated_at: NOW });
    await schedulerState.upsertPeriodicJobCycle({ job_type: SyncJobType.BoardSnapshotCareer, completed_cycle_at: NOW, updated_at: NOW });
    await schedulerState.upsertPeriodicJobCycle({ job_type: SyncJobType.BoardSnapshotStrength, completed_cycle_at: NOW, updated_at: NOW });
    await schedulerState.upsertPeriodicJobCycle({ job_type: SyncJobType.BoardSnapshotSeason, completed_cycle_at: NOW, updated_at: NOW });

    const leagueSeasonsRun = vi.fn(async () => ({ seasons_checked: 6, completed: 0, reopened: 0 }));
    const log = vi.fn();
    const runtime = runtimeStub({
      repo,
      schedulerState,
      leagueSeasons: { run: leagueSeasonsRun },
      weeklyLevelEval: { run: vi.fn(async (now: Date) => ({ kind: "skipped" as const, as_of: weeklyEvalAsOf(now), evaluated_count: 0, changed_count: 0, skipped_count: 0 })) },
      log,
    });
    await repo.jobLocks.acquire(LEAGUE_SEASONS_LOCK_KEY, "other-worker", new Date(Math.max(Date.now(), NOW.getTime()) + 60_000));
    const lockedRes = await runScheduledJobs({ runtime, serverNow: NOW, mode: "periodic" });
    expect(leagueSeasonsRun).not.toHaveBeenCalled();
    expect(lockedRes.leagueSeasons).toBeNull();
    expect(lockedRes.errors).toEqual([]);
    expect(log).toHaveBeenCalledWith({ event: "league_seasons_maintenance_skipped", reason: "lock_held" });

    await repo.jobLocks.release(LEAGUE_SEASONS_LOCK_KEY, "other-worker");
    const freeRes = await runScheduledJobs({ runtime, serverNow: NOW, mode: "periodic" });
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(freeRes.leagueSeasons).toEqual({ seasons_checked: 6, completed: 0, reopened: 0 });
    expect(await repo.jobLocks.isHeld(LEAGUE_SEASONS_LOCK_KEY, new Date())).toBe(false);
    expect(await schedulerState.getPeriodicJobCycle(LEAGUE_SEASONS_CYCLE_KEY)).toMatchObject({
      completed_cycle_at: NOW,
    });

    // 30 分钟内再次执行应命中周期门控跳过，60 分钟后重新执行
    const withinIntervalPlan = await planScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 30 * 60_000),
      mode: "periodic",
    });
    expect(withinIntervalPlan.tasks).toEqual(expect.arrayContaining([
      { task: LEAGUE_SEASONS_CYCLE_KEY, action: "skip", reason: "interval_not_due" },
    ]));
    const skippedRes = await runScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 30 * 60_000),
      mode: "periodic",
    });
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(skippedRes.leagueSeasons).toBeNull();

    const afterIntervalRes = await runScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 60 * 60_000),
      mode: "periodic",
    });
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(2);
    expect(afterIntervalRes.leagueSeasons).toEqual({ seasons_checked: 6, completed: 0, reopened: 0 });
  });

  it("F22 runs league_seasons for a due champion retry even when the hourly cycle is not due", async () => {
    const repo = new InMemoryRepository();
    const schedulerState = new InMemorySchedulerStateStore();
    await repo.leagueSeasons.insert({
      schema_version: 1,
      league_id: "chinese_super_league",
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: NOW,
      reopened_at: null,
      reopen_count: 0,
      ended_at: NOW,
      manual_override: null,
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: new Date(NOW.getTime() + 10 * 60_000),
      champion_poll_attempts: 1,
      created_at: NOW,
      updated_at: NOW,
    });
    await schedulerState.upsertPeriodicJobCycle({
      job_type: LEAGUE_SEASONS_CYCLE_KEY,
      completed_cycle_at: NOW,
      updated_at: NOW,
    });
    const runtime = runtimeStub({ repo, schedulerState });
    const atNine = await planDuePeriodicJobs({ runtime, serverNow: new Date(NOW.getTime() + 9 * 60_000) });
    expect(atNine.find((row) => row.task === LEAGUE_SEASONS_CYCLE_KEY)).toEqual({
      task: LEAGUE_SEASONS_CYCLE_KEY,
      action: "skip",
      reason: "interval_not_due",
    });
    const atTen = await planDuePeriodicJobs({ runtime, serverNow: new Date(NOW.getTime() + 10 * 60_000) });
    expect(atTen.find((row) => row.task === LEAGUE_SEASONS_CYCLE_KEY)).toEqual({
      task: LEAGUE_SEASONS_CYCLE_KEY,
      action: "run",
      reason: "champion_poll_due",
    });
  });

  it("F30 realtime tick 在冠军复查到期时只跑 league_seasons 维护", async () => {
    const repo = new InMemoryRepository();
    await repo.leagueSeasons.insert({
      schema_version: 1,
      league_id: "chinese_super_league",
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: NOW,
      reopened_at: null,
      reopen_count: 0,
      ended_at: NOW,
      manual_override: null,
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: NOW,
      champion_poll_attempts: 1,
      created_at: NOW,
      updated_at: NOW,
    });
    const leagueSeasonsRun = vi.fn(async () => ({ seasons_checked: 1, completed: 0, reopened: 0 }));
    const periodFinalize = vi.fn();
    const dailyConsistencyRun = vi.fn();
    const runtime = runtimeStub({
      repo,
      leagueSeasons: { run: leagueSeasonsRun },
      periodFinalize: { finalize: periodFinalize },
      dailyConsistency: { run: dailyConsistencyRun },
    });

    const result = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(result.leagueSeasons).toEqual({ seasons_checked: 1, completed: 0, reopened: 0 });
    expect(periodFinalize).not.toHaveBeenCalled();
    expect(dailyConsistencyRun).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });

  it("F30 realtime tick 在冠军复查未到期时不跑 league_seasons", async () => {
    const repo = new InMemoryRepository();
    const leagueSeasonsRun = vi.fn(async () => ({ seasons_checked: 0, completed: 0, reopened: 0 }));
    const runtime = runtimeStub({
      repo,
      leagueSeasons: { run: leagueSeasonsRun },
    });

    const result = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(leagueSeasonsRun).not.toHaveBeenCalled();
    expect(result.leagueSeasons).toBeNull();
    expect(result.errors).toEqual([]);
  });

  it("触发 B：completed 且 champion_next_poll_at 为 null 在 realtime tick 立即触发 league_seasons；next_poll_at 在未来时不触发", async () => {
    const repo = new InMemoryRepository();
    await repo.leagueSeasons.insert({
      schema_version: 1,
      league_id: "chinese_super_league",
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: NOW,
      reopened_at: null,
      reopen_count: 0,
      ended_at: NOW,
      manual_override: null,
      champion_status: "none",
      champion_source: null,
      champion_next_poll_at: null,
      champion_poll_attempts: 0,
      created_at: NOW,
      updated_at: NOW,
    });
    const schedulerState = new InMemorySchedulerStateStore();
    await schedulerState.upsertPeriodicJobCycle({
      job_type: LEAGUE_SEASONS_CYCLE_KEY,
      completed_cycle_at: NOW,
      updated_at: NOW,
    });
    const leagueSeasonsRun = vi.fn(async () => ({ seasons_checked: 1, completed: 0, reopened: 0 }));
    const periodFinalize = vi.fn();
    const dailyConsistencyRun = vi.fn();
    const runtime = runtimeStub({
      repo,
      schedulerState,
      leagueSeasons: { run: leagueSeasonsRun },
      periodFinalize: { finalize: periodFinalize },
      dailyConsistency: { run: dailyConsistencyRun },
    });

    const dueResult = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(dueResult.errors).toEqual([]);
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(dueResult.leagueSeasons).toEqual({ seasons_checked: 1, completed: 0, reopened: 0 });
    expect(periodFinalize).not.toHaveBeenCalled();
    expect(dailyConsistencyRun).not.toHaveBeenCalled();

    const stored = await repo.leagueSeasons.findByKey("chinese_super_league", "2026");
    await repo.leagueSeasons.update({
      ...stored!,
      champion_status: "polling",
      champion_next_poll_at: new Date(NOW.getTime() + 10 * 60_000),
      champion_poll_attempts: 1,
      updated_at: NOW,
    });

    const futureResult = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(futureResult.errors).toEqual([]);
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(futureResult.leagueSeasons).toBeNull();
  });

  it("触发 A：realtime tick 本分钟有比赛真正冻结时即使 championPollDue 为 false 也立刻触发一次 league_seasons；下一分钟无冻结且未到 10 分钟重试时不再触发", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - 6 * 60_000);
    const finalMatchId = "00000000-0000-4000-8000-000000000831";
    await repo.matches.insert({
      schema_version: 1,
      match_id: finalMatchId,
      canonical_match_id: finalMatchId,
      superseded_by: null,
      league_id: "fa_cup",
      season_id: "2026_2027",
      round_id: "Final",
      round_name: "Final",
      stage: "final",
      home_team_id: "00000000-0000-4000-8000-000000000832",
      away_team_id: "00000000-0000-4000-8000-000000000833",
      kickoff_at: new Date("2026-08-08T14:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-08T13:50:00.000Z"),
      prediction_closed_at: new Date("2026-08-08T13:50:00.000Z"),
      period_anchor_at: new Date("2026-08-08T14:00:00.000Z"),
      match_status: "live",
      settlement_status: SettlementStatus.Pending,
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(NOW.getTime() - 60_000),
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "bsd",
        home_score: 2,
        away_score: 1,
        seen_at: seenAt,
      },
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-01T00:00:00.000Z"),
    } as Match);
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: finalMatchId,
      provider: Provider.Bsd,
      provider_match_id: "900831",
      created_at: seenAt,
      updated_at: seenAt,
    });
    const championFetcher = vi.fn(async () => null);
    const maintenance = new LeagueSeasonMaintenanceService(repo, undefined, championFetcher);
    const leagueSeasonsRun = vi.fn((now: Date) => maintenance.run(now));
    const client = {
      getFixtures: vi.fn(async () => [{
        ...makeApiFixture({
          fixtureId: 900831,
          statusShort: "FT",
          fulltimeHome: 2,
          fulltimeAway: 1,
        }),
        provider: "bsd",
        league: { id: "39", season: "2026", round: "Final" },
      }]),
      getFixturesFromSource: vi.fn(async () => []),
      getResultComparisonSources: vi.fn(() => []),
      getPrimaryResultSource: vi.fn(() => "bsd" as const),
    };
    const runtime = runtimeStub({
      repo,
      leagueSeasons: { run: leagueSeasonsRun },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        asClient: () => client,
      },
    });

    expect(await repo.leagueSeasons.findChampionPollDue(NOW)).toEqual([]);

    const first = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(first.errors).toEqual([]);
    expect(first.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 1,
      frozen: 1,
    });
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(championFetcher).toHaveBeenCalledTimes(1);
    expect(await repo.leagueSeasons.findByKey("fa_cup", "2026_2027")).toMatchObject({
      completion_status: "completed",
      champion_status: "polling",
      champion_next_poll_at: new Date(NOW.getTime() + 10 * 60_000),
      champion_poll_attempts: 1,
    });

    const nextMinute = new Date(NOW.getTime() + 60_000);
    const second = await runScheduledJobs({ runtime, serverNow: nextMinute, mode: "realtime" });

    expect(second.errors).toEqual([]);
    expect(second.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 0,
      frozen: 0,
      deferred: 0,
    });
    expect(leagueSeasonsRun).toHaveBeenCalledTimes(1);
    expect(championFetcher).toHaveBeenCalledTimes(1);
    expect(second.leagueSeasons).toBeNull();
  });
});

describe("runScheduledJobs BSD 完场冻结终态", () => {
  function freezeReadyBsdMatch(matchId: string, regular: [number, number]): Match {
    const seenAt = new Date(NOW.getTime() - 6 * 60_000);
    return {
      schema_version: 1,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000302",
      away_team_id: "00000000-0000-4000-8000-000000000303",
      kickoff_at: new Date("2026-08-08T06:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: null,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: "live",
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(NOW.getTime() - 60_000),
      recheck_at: new Date(NOW.getTime() + 60 * 60_000),
      recheck_status: "pending",
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "bsd",
        home_score: regular[0],
        away_score: regular[1],
        seen_at: new Date(seenAt.getTime()),
      },
      settled_at: null,
      created_at: new Date(NOW.getTime() - 86_400_000),
      updated_at: new Date(NOW.getTime() - 86_400_000),
    } as Match;
  }

  function bsdFinishedFixture(
    livePhase: MatchLivePhase,
    regular: [number, number],
    extra?: [number, number],
    penalty?: [number, number],
  ): ApiFootballFixture {
    return {
      ...makeApiFixture({
        fixtureId: 1200001,
        statusShort: "FT",
        fulltimeHome: regular[0],
        fulltimeAway: regular[1],
        extratimeHome: extra?.[0] ?? null,
        extratimeAway: extra?.[1] ?? null,
        penaltyHome: penalty?.[0] ?? null,
        penaltyAway: penalty?.[1] ?? null,
      }),
      provider: "bsd",
      live_phase: livePhase,
    };
  }

  async function runScheduledFreeze(
    match: Match,
    fixture: ApiFootballFixture,
    settlementCheck?: { policy: "always" | "on_demand"; due?: boolean },
  ) {
    const repo = new InMemoryRepository();
    await repo.matches.insert(match);
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: match.match_id,
      provider: "bsd",
      provider_match_id: String(fixture.fixture.id),
      created_at: NOW,
      updated_at: NOW,
    });
    const client = {
      getFixtures: vi.fn(async () => [fixture]),
      getFixturesFromSource: vi.fn(async () => []),
      getResultComparisonSources: vi.fn(() => []),
    };
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "football_test",
      repo,
      log: vi.fn(),
      providerSources: {
        sources: [],
        sync_leagues: new Set<string>(),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        asClient: () => client,
      },
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as ApplicationRuntime;

    const result = await runScheduledJobs({
      runtime,
      serverNow: NOW,
      mode: "realtime",
      ...(settlementCheck === undefined ? {} : { settlementCheck }),
    });
    return {
      result,
      stored: await repo.matches.findById(match.match_id),
      latest: await repo.matchResults.findLatestByMatch(match.match_id),
    };
  }

  it("BSD pen_ft + status FT 冻结为 PEN 并保留加时/点球比分与 90 分钟常规比分", async () => {
    const match = freezeReadyBsdMatch("00000000-0000-4000-8000-000000000701", [1, 1]);
    const { result, stored, latest } = await runScheduledFreeze(
      match,
      bsdFinishedFixture(MatchLivePhase.PenFt, [1, 1], [1, 1], [4, 3]),
    );

    expect(result.errors).toEqual([]);
    expect(result.providerData.due_match_poll).toMatchObject({ bucket: "ran", due: 1, updated: 1 });
    expect(stored).toMatchObject({
      match_status: "finished",
      regular_home_score: 1,
      regular_away_score: 1,
      extra_home_score: 1,
      extra_away_score: 1,
      penalty_home_score: 4,
      penalty_away_score: 3,
      live_phase: "pen_ft",
    });
    expect(latest).toMatchObject({
      regular_home_score: 1,
      regular_away_score: 1,
      provider_status: "PEN",
    });
  });

  it("按需降频下本轮冻结仍立即结算，即使未到定时检查", async () => {
    const match = freezeReadyBsdMatch("00000000-0000-4000-8000-000000000704", [2, 1]);
    const { result } = await runScheduledFreeze(
      match,
      bsdFinishedFixture(MatchLivePhase.Ft, [2, 1]),
      { policy: "on_demand", due: false },
    );

    expect(result.errors).toEqual([]);
    expect(result.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 1,
      frozen: 1,
    });
    expect(result.settlementCheck).toEqual({ checked: true, hadWork: true });
    expect(result.settlements).toHaveLength(1);
  });

  it("poll 在冻结后失锁抛错时，按需模式保守补跑结算并保留错误", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const repo = new InMemoryRepository();
      const matchId = "00000000-0000-4000-8000-000000000705";
      const match = freezeReadyBsdMatch(matchId, [2, 1]);
      await repo.matches.insert(match);
      await repo.matchProviderMappings.insert({
        schema_version: 1,
        match_id: matchId,
        provider: "bsd",
        provider_match_id: "1200001",
        created_at: NOW,
        updated_at: NOW,
      });

      const baseMatches = repo.matches;
      const findSettlementTodos = vi.fn((query: Parameters<typeof baseMatches.findSettlementTodos>[0]) => (
        baseMatches.findSettlementTodos(query)
      ));
      Object.defineProperty(repo, "matches", {
        value: {
          ...baseMatches,
          findSettlementTodos,
          patchFields: async (id: string, fields: Partial<Match>) => {
            await baseMatches.patchFields!(id, fields);
            // 冻结写入后推进到续租窗口之外，模拟后续租约检查失败。
            await vi.advanceTimersByTimeAsync(50_000);
          },
        },
      });
      const originalWithTransaction = repo.withTransaction.bind(repo);
      repo.withTransaction = (fn) => originalWithTransaction(async (tx) => {
        const target = tx as unknown as { patchMatch: (id: string, fields: Partial<Match>) => Promise<void> };
        const originalPatch = target.patchMatch.bind(target);
        target.patchMatch = (id, fields) => repo.matches.patchFields!(id, fields);
        try {
          return await fn(tx);
        } finally {
          target.patchMatch = originalPatch;
        }
      });
      const baseLocks = repo.jobLocks;
      Object.defineProperty(repo, "jobLocks", {
        value: {
          acquire: baseLocks.acquire,
          isHeld: baseLocks.isHeld,
          isHeldBy: baseLocks.isHeldBy,
          renew: vi.fn(async () => false),
          release: baseLocks.release,
        },
      });

      const fixture = bsdFinishedFixture(MatchLivePhase.Ft, [2, 1]);
      const client = {
        getFixtures: vi.fn(async () => [fixture]),
        getFixturesFromSource: vi.fn(async () => []),
        getResultComparisonSources: vi.fn(() => []),
      };
      const runtime = {
        db: { query: vi.fn(async () => []) },
        namespace: "football_test",
        repo,
        log: vi.fn(),
        providerSources: {
          sources: [],
          sync_leagues: new Set<string>(),
          sync_profile: "test",
        },
        providerRegistry: {
          beginTickCache: vi.fn(),
          endTickCache: vi.fn(),
          dueLeagues: vi.fn(async () => []),
          asClient: () => client,
        },
        providerDispatcher: { run: vi.fn() },
        providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
        providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
        settlementTimerOptions: { env: {} },
      } as unknown as ApplicationRuntime;

      const result = await runScheduledJobs({
        runtime,
        serverNow: NOW,
        mode: "realtime",
        settlementCheck: { policy: "on_demand", due: false },
      });

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatchObject({
        name: "DomainError",
        message: "Provider 同步锁续租失败",
      });
      expect(result.providerData.due_match_poll).toBeUndefined();
      expect(findSettlementTodos).toHaveBeenCalledTimes(1);
      expect(result.settlementCheck).toEqual({ checked: true, hadWork: true });
      expect(result.settlements).toHaveLength(1);
      expect(await repo.matches.findById(matchId)).toMatchObject({
        match_status: "finished",
        regular_home_score: 2,
        regular_away_score: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("BSD aet + status FT 冻结为 AET", async () => {
    const match = freezeReadyBsdMatch("00000000-0000-4000-8000-000000000702", [2, 2]);
    const { result, stored, latest } = await runScheduledFreeze(
      match,
      bsdFinishedFixture(MatchLivePhase.Aet, [2, 2], [1, 0]),
    );

    expect(result.errors).toEqual([]);
    expect(stored).toMatchObject({
      match_status: "finished",
      regular_home_score: 2,
      regular_away_score: 2,
      extra_home_score: 1,
      extra_away_score: 0,
      live_phase: "aet",
    });
    expect(latest).toMatchObject({
      regular_home_score: 2,
      regular_away_score: 2,
      provider_status: "AET",
    });
  });

  it("BSD 普通 ft + status FT 仍冻结为 FT", async () => {
    const match = freezeReadyBsdMatch("00000000-0000-4000-8000-000000000703", [2, 1]);
    const { result, stored, latest } = await runScheduledFreeze(
      match,
      bsdFinishedFixture(MatchLivePhase.Ft, [2, 1]),
    );

    expect(result.errors).toEqual([]);
    expect(stored).toMatchObject({
      match_status: "finished",
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      live_phase: "ft",
    });
    expect(latest).toMatchObject({
      regular_home_score: 2,
      regular_away_score: 1,
      provider_status: "FT",
    });
  });
});

describe("runScheduledJobs 端到端 1 小时复查接线 (CR-V03-01)", () => {
  function recheckDueMatch(matchId: string): Match {
    return {
      schema_version: 1,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000302",
      away_team_id: "00000000-0000-4000-8000-000000000303",
      kickoff_at: new Date("2026-08-08T06:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-08T05:50:00.000Z"),
      prediction_closed_at: new Date("2026-08-08T05:50:00.000Z"),
      period_anchor_at: new Date("2026-08-08T06:00:00.000Z"),
      match_status: "finished",
      settlement_status: "settled",
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: NOW,
      recheck_at: NOW,
      recheck_status: "pending",
      result_provider_used: "5dollar",
      result_provider: "5dollar",
      result_version: 1,
      settled_result_version: 1,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: new Date("2026-08-08T08:00:00.000Z"),
      settled_at: new Date("2026-08-08T08:05:00.000Z"),
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-08T08:05:00.000Z"),
    } as Match;
  }

  async function runRecheckWith5d(matchId: string, homeScore: number, awayScore: number) {
    const repo = new InMemoryRepository();
    const match = recheckDueMatch(matchId);
    await repo.matches.insert(match);
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: match.match_id,
      provider: "5dollar",
      provider_match_id: "1200099",
      created_at: NOW,
      updated_at: NOW,
    });
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({
        data: [{
          id: 1200099,
          league: { id: "4160026622", name: "Premier League" },
          teams: { home: { id: 10, name: "Home" }, away: { id: 11, name: "Away" } },
          goals: { home: homeScore, away: awayScore },
          status: "finished",
          status_code: "full",
          kickoff_utc: "2026-08-08T06:00:00.000Z",
          round: 1,
        }],
        pagination: { has_more: false },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "football_test",
      repo,
      log: vi.fn(),
      providerSources: {
        sources: [],
        sync_leagues: new Set<string>(),
        sync_profile: "test",
      },
      providerRegistry: registry,
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as ApplicationRuntime;

    const first = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });
    const second = await runScheduledJobs({
      runtime,
      serverNow: new Date(NOW.getTime() + 60_000),
      mode: "realtime",
    });
    return {
      first,
      second,
      requestCount,
      stored: await repo.matches.findById(match.match_id),
      reviews: await repo.resultReviews.findByMatchId(match.match_id),
    };
  }

  it("通过真实 ProviderRegistry.getPrimaryResultSource 触发 5d 复查并标记 passed 且清空 next_poll_at", async () => {
    const { first, second, requestCount, stored, reviews } = await runRecheckWith5d(
      "00000000-0000-4000-8000-000000000801",
      2,
      1,
    );

    expect(first.errors).toEqual([]);
    expect(first.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 1,
      recheck: { checked: 1, passed: 1, changed: 0, errors: [] },
    });
    expect(stored).toMatchObject({
      recheck_status: "passed",
      next_poll_at: null,
    });
    expect(reviews).toEqual([]);
    expect(requestCount).toBe(1);
    expect(second.providerData.due_match_poll).toMatchObject({ bucket: "ran", due: 0 });
  });

  it("1 小时复查比分变更时写入 changed 与复查记录且不再重复轮询", async () => {
    const { first, second, requestCount, stored, reviews } = await runRecheckWith5d(
      "00000000-0000-4000-8000-000000000802",
      3,
      1,
    );

    expect(first.errors).toEqual([]);
    expect(first.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 1,
      recheck: { checked: 1, passed: 0, changed: 1, errors: [] },
    });
    expect(stored).toMatchObject({
      recheck_status: "changed",
      next_poll_at: null,
    });
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      kind: "one_hour_recheck_changed",
      observed_score: { home: 3, away: 1, provider: "5dollar", status: "finished" },
    });
    expect(requestCount).toBe(1);
    expect(second.providerData.due_match_poll).toMatchObject({ bucket: "ran", due: 0 });
  });
});

describe("runScheduledJobs 跨源回退匹配 + 5分钟确认 + 当轮立即结算 (CR-V03-07/09)", () => {
  it("仅存 bsd 建档映射的新赛程在 5d 首查自动补写映射、5 分钟确认写 result_provider_used 与 primary.raw 并当轮完成结算", async () => {
    const repo = new InMemoryRepository();
    const kickoff = new Date("2026-08-08T14:00:00.000Z");
    const t0 = new Date("2026-08-08T16:00:00.000Z");
    const t5 = new Date(t0.getTime() + 5 * 60_000);
    const matchId = "00000000-0000-4000-8000-000000000811";
    const homeTeamId = "00000000-0000-4000-8000-000000000812";
    const awayTeamId = "00000000-0000-4000-8000-000000000813";
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: homeTeamId,
      away_team_id: awayTeamId,
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date(kickoff.getTime() - 600_000),
      prediction_closed_at: new Date(kickoff.getTime() - 600_000),
      period_anchor_at: kickoff,
      match_status: "live",
      settlement_status: SettlementStatus.Pending,
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(t0.getTime() - 60_000),
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-01T00:00:00.000Z"),
    } as Match);
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      provider: Provider.Bsd,
      provider_match_id: "900811",
      created_at: t0,
      updated_at: t0,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: homeTeamId,
      provider: Provider.FiveDollar,
      provider_team_id: "5d-812",
      created_at: t0,
      updated_at: t0,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: awayTeamId,
      provider: Provider.FiveDollar,
      provider_team_id: "5d-813",
      created_at: t0,
      updated_at: t0,
    });

    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d,of,bsd",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_PROVIDER_KEY_OF: "of-key-only",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
    });
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      if (url.includes("5dollarfootballapi")) {
        return new Response(JSON.stringify({
          data: [{
            id: 550811,
            league: { id: "4160026622", name: "Premier League" },
            teams: { home: { id: "5d-812", name: "Home" }, away: { id: "5d-813", name: "Away" } },
            goals: { home: 2, away: 1 },
            status: "finished",
            status_code: "full",
            kickoff_utc: kickoff.toISOString(),
            round: 1,
          }],
          pagination: { has_more: false },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("bzzoiro")) {
        return new Response(JSON.stringify({
          count: 1,
          next: null,
          results: [{
            id: 900811,
            league_id: 1,
            stage: "regular-season",
            event_date: kickoff.toISOString(),
            round_number: 1,
            home_team_id: 10,
            away_team_id: 11,
            home_team: "Home",
            away_team: "Away",
            home_score: 3,
            away_score: 1,
            status: "finished",
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected request to ${url}`);
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "football_test",
      repo,
      log: vi.fn(),
      providerSources: {
        sources: [],
        sync_leagues: new Set<string>(),
        sync_profile: "test",
      },
      providerRegistry: registry,
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as ApplicationRuntime;

    const first = await runScheduledJobs({ runtime, serverNow: t0, mode: "realtime" });
    expect(first.errors).toEqual([]);
    expect(first.settlements).toEqual([]);
    expect((await repo.matches.findById(matchId))?.finish_first_snapshot).toMatchObject({
      provider: "5dollar",
      home_score: 2,
      away_score: 1,
    });
    expect(await repo.matchProviderMappings.findByMatchId(matchId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "5dollar", provider_match_id: "550811" }),
      ]),
    );

    const second = await runScheduledJobs({ runtime, serverNow: t5, mode: "realtime" });
    expect(second.errors).toEqual([]);
    // runSettlementTimer 已移到 pollDueMatches 之后，因此在同一 tick 内立即检索到冻结后的待结算比赛
    expect(second.settlements).toEqual([
      {
        match_id: matchId,
        outcome: { kind: "not_started", code: "SETTLEMENT_NOT_READY" },
      },
    ]);
    expect(await repo.matches.findById(matchId)).toMatchObject({
      match_status: "finished",
      settlement_status: SettlementStatus.Waiting,
      result_version: 1,
      settled_result_version: 0,
      result_provider: "5dollar",
      result_provider_used: "5dollar",
      regular_home_score: 2,
      regular_away_score: 1,
      finish_detected_at: t5,
    });
    const reviews = await repo.resultReviews.findByMatchId(matchId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      kind: "second_confirm_mismatch",
      frozen_score: { home: 2, away: 1, provider: "5dollar", frozen_at: t5 },
      observed_score: { home: 3, away: 1, provider: "bsd", status: "finished", observed_at: t5 },
    });
    expect(reviews[0]?.raw_payloads.primary).toMatchObject({ provider: "5dollar", fixture: { id: 550811 } });
    expect(reviews[0]?.raw_payloads.secondary).toMatchObject({ provider: "bsd", fixture: { id: 900811 } });
    expect(requests.some((url) => url.includes("openfootapi"))).toBe(false);

    // 满足 MVP §13.2 finish_detected_at + 10m 冷却后直接完成结算
    const t15 = new Date(t5.getTime() + 10 * 60_000);
    const third = await runScheduledJobs({ runtime, serverNow: t15, mode: "realtime" });
    expect(third.errors).toEqual([]);
    expect(third.settlements).toHaveLength(1);
    expect(await repo.matches.findById(matchId)).toMatchObject({
      settlement_status: SettlementStatus.Settled,
      settled_result_version: 1,
    });
  });

  it("五大联赛走 bsd 兜底冻结时，二次确认反向比对主源 5d 而非 bsd 自比，且满足冷却条件时当轮直接 Settled (CR-V03-09)", async () => {
    const repo = new InMemoryRepository();
    const kickoff = new Date("2026-08-08T14:00:00.000Z");
    const t0 = new Date("2026-08-08T16:00:00.000Z");
    const t5 = new Date(t0.getTime() + 5 * 60_000);
    const t15 = new Date(t0.getTime() + 15 * 60_000);
    const matchId = "00000000-0000-4000-8000-000000000812";
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000814",
      away_team_id: "00000000-0000-4000-8000-000000000815",
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date(kickoff.getTime() - 600_000),
      prediction_closed_at: new Date(kickoff.getTime() - 600_000),
      period_anchor_at: kickoff,
      match_status: "live",
      settlement_status: SettlementStatus.Pending,
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(t15.getTime() - 60_000),
      finish_first_seen_at: t0,
      finish_first_snapshot: {
        provider: "bsd",
        home_score: 1,
        away_score: 0,
        seen_at: t0,
      },
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: t5,
      settled_at: null,
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-01T00:00:00.000Z"),
    } as Match);
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      provider: Provider.Bsd,
      provider_match_id: "900812",
      created_at: t0,
      updated_at: t0,
    });
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      provider: Provider.FiveDollar,
      provider_match_id: "550812",
      created_at: t0,
      updated_at: t0,
    });

    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d,of,bsd",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_PROVIDER_KEY_OF: "of-key-only",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
    });
    let fiveDCall = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("5dollarfootballapi")) {
        fiveDCall += 1;
        // 首次主源到期观察返回空（触发 bsd 兜底）；随后的反向二次确认返回 2:0（与 bsd 1:0 差异入库）
        const data = fiveDCall === 1 ? [] : [{
          id: 550812,
          league: { id: "4160026622", name: "Premier League" },
          teams: { home: { id: "10", name: "Home" }, away: { id: "11", name: "Away" } },
          goals: { home: 2, away: 0 },
          status: "finished",
          status_code: "full",
          kickoff_utc: kickoff.toISOString(),
          round: 1,
        }];
        return new Response(JSON.stringify({ data, pagination: { has_more: false } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        count: 1,
        next: null,
        results: [{
          id: 900812,
          league_id: 1,
          stage: "regular-season",
          event_date: kickoff.toISOString(),
          round_number: 1,
          home_team_id: 10,
          away_team_id: 11,
          home_team: "Home",
          away_team: "Away",
          home_score: 1,
          away_score: 0,
          status: "finished",
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "football_test",
      repo,
      log: vi.fn(),
      providerSources: {
        sources: [],
        sync_leagues: new Set<string>(),
        sync_profile: "test",
      },
      providerRegistry: registry,
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as ApplicationRuntime;

    const res = await runScheduledJobs({ runtime, serverNow: t15, mode: "realtime" });
    expect(res.errors).toEqual([]);
    expect(res.settlements).toHaveLength(1);
    expect(res.settlements[0]?.outcome).toMatchObject({ kind: "started" });
    expect(await repo.matches.findById(matchId)).toMatchObject({
      result_provider: "bsd",
      result_provider_used: "bsd",
      settlement_status: SettlementStatus.Settled,
      settled_result_version: 1,
      regular_home_score: 1,
      regular_away_score: 0,
    });
    const reviews = await repo.resultReviews.findByMatchId(matchId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      kind: "second_confirm_mismatch",
      frozen_score: { home: 1, away: 0, provider: "bsd" },
      observed_score: { home: 2, away: 0, provider: "5dollar" },
    });
    expect(reviews[0]?.raw_payloads.primary).toMatchObject({ provider: "bsd", fixture: { id: 900812 } });
    expect(reviews[0]?.raw_payloads.secondary).toMatchObject({ provider: "5dollar", fixture: { id: 550812 } });
  });

  it("缺 mapping 或管理员已定果时不写 recheck_status 且不触发二次确认 (CR-MAIN-03)", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - 6 * 60_000);
    const unmappedId = "00000000-0000-4000-8000-000000000816";
    const adminId = "00000000-0000-4000-8000-000000000817";
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: unmappedId,
      canonical_match_id: unmappedId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000818",
      away_team_id: "00000000-0000-4000-8000-000000000819",
      kickoff_at: new Date("2026-08-08T14:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-08T13:50:00.000Z"),
      prediction_closed_at: new Date("2026-08-08T13:50:00.000Z"),
      period_anchor_at: new Date("2026-08-08T14:00:00.000Z"),
      match_status: "live",
      settlement_status: SettlementStatus.Pending,
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(NOW.getTime() - 60_000),
      recheck_at: null,
      recheck_status: null,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: seenAt,
      },
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-01T00:00:00.000Z"),
    } as Match);

    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: adminId,
      canonical_match_id: adminId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000820",
      away_team_id: "00000000-0000-4000-8000-000000000821",
      kickoff_at: new Date("2026-08-08T14:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-08T13:50:00.000Z"),
      prediction_closed_at: new Date("2026-08-08T13:50:00.000Z"),
      period_anchor_at: new Date("2026-08-08T14:00:00.000Z"),
      match_status: "finished",
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(NOW.getTime() - 60_000),
      recheck_at: null,
      recheck_status: null,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: seenAt,
      },
      result_version: 1,
      settled_result_version: 0,
      result_source: "admin",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: seenAt,
      settled_at: null,
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-01T00:00:00.000Z"),
    } as Match);
    await repo.matchResults.insert({
      schema_version: 1,
      match_id: adminId,
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 1,
      source: "admin",
      provider_status: null,
      admin_id: "admin-1",
      reason: "manual",
      created_at: seenAt,
    });
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: adminId,
      provider: Provider.FiveDollar,
      provider_match_id: "550817",
      created_at: seenAt,
      updated_at: seenAt,
    });

    const baseMatchMappings = repo.matchProviderMappings;
    let unmappedReads = 0;
    Object.defineProperty(repo, "matchProviderMappings", {
      value: {
        ...baseMatchMappings,
        findByMatchId: async (id: string) => {
          if (id === unmappedId) {
            unmappedReads += 1;
            if (unmappedReads === 1) {
              return [{
                schema_version: 1,
                match_id: unmappedId,
                provider: Provider.FiveDollar,
                provider_match_id: "550817",
                created_at: seenAt,
                updated_at: seenAt,
              }];
            }
            return [];
          }
          return baseMatchMappings.findByMatchId(id);
        },
      },
    });
    const fixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 550817, statusShort: "FT", fulltimeHome: 1, fulltimeAway: 0 }),
      provider: "5dollar",
      league: { id: "4160026622", season: "2026", round: "01" },
    };
    const getFixturesFromSource = vi.fn(async () => []);
    const client = {
      getFixtures: vi.fn(async () => [fixture]),
      getFixturesFromSource,
      getResultComparisonSources: vi.fn(() => [{ sourceId: "bsd" as const, role: "secondary" as const }]),
      getPrimaryResultSource: vi.fn(() => "5d" as const),
    };
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "football_test",
      repo,
      log: vi.fn(),
      providerSources: {
        sources: [],
        sync_leagues: new Set<string>(),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        asClient: () => client,
      },
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as ApplicationRuntime;

    const result = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(result.errors).toEqual([]);
    expect(result.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 2,
      second_confirm: { checked: 0, errors: [] },
    });
    expect(await repo.matches.findById(unmappedId)).toMatchObject({
      recheck_at: null,
      recheck_status: null,
      result_version: 0,
    });
    expect(await repo.matches.findById(adminId)).toMatchObject({
      next_poll_at: null,
      recheck_at: null,
      recheck_status: null,
      result_source: "admin",
    });
    expect(unmappedReads).toBe(2);
    expect(getFixturesFromSource).not.toHaveBeenCalled();
  });

  it("runScheduledJobs 向 createDueMatchObserver 传入 getPrimaryResultSource，中超降级到 5dollar 时重建 5 分钟等待 (CR-MAIN-04)", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - 6 * 60_000);
    const matchId = "00000000-0000-4000-8000-000000000822";
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "chinese_super_league",
      season_id: "2026",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000823",
      away_team_id: "00000000-0000-4000-8000-000000000824",
      kickoff_at: new Date("2026-08-08T12:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-08T11:50:00.000Z"),
      prediction_closed_at: new Date("2026-08-08T11:50:00.000Z"),
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
      match_status: "live",
      settlement_status: SettlementStatus.Pending,
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(NOW.getTime() - 60_000),
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "bsd",
        home_score: 2,
        away_score: 0,
        seen_at: seenAt,
      },
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: new Date("2026-08-01T00:00:00.000Z"),
      updated_at: new Date("2026-08-01T00:00:00.000Z"),
    } as Match);
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: matchId,
      provider: Provider.FiveDollar,
      provider_match_id: "550822",
      created_at: seenAt,
      updated_at: seenAt,
    });

    const degraded5dFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 550822, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 0 }),
      provider: "5dollar",
      league: { id: "627772670", season: "2026", round: "01" },
    };
    const client = {
      getFixtures: vi.fn(async () => [degraded5dFixture]),
      getFixturesFromSource: vi.fn(async () => []),
      getResultComparisonSources: vi.fn(() => []),
      getPrimaryResultSource: vi.fn(() => "bsd" as const),
    };
    const runtime = {
      db: { query: vi.fn(async () => []) },
      namespace: "football_test",
      repo,
      log: vi.fn(),
      providerSources: {
        sources: [],
        sync_leagues: new Set<string>(),
        sync_profile: "test",
      },
      providerRegistry: {
        beginTickCache: vi.fn(),
        endTickCache: vi.fn(),
        dueLeagues: vi.fn(async () => []),
        asClient: () => client,
      },
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      settlementTimerOptions: { env: {} },
    } as unknown as ApplicationRuntime;

    const result = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(result.errors).toEqual([]);
    expect(client.getPrimaryResultSource).toHaveBeenCalledWith("chinese_super_league");
    expect(await repo.matches.findById(matchId)).toMatchObject({
      result_version: 0,
      finish_first_seen_at: NOW,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 2,
        away_score: 0,
        seen_at: NOW,
      },
      next_poll_at: new Date(NOW.getTime() + 5 * 60_000),
    });
  });

  it("dueMatchPollDidWork 计入 recheck.errors 与 second_confirm 活动和错误", () => {
    const empty = {
      bucket: "ran" as const,
      due: 0,
      polled: 0,
      updated: 0,
      frozen: 0,
      deferred: 0,
      errors: [] as unknown[],
      recheck: { checked: 0, passed: 0, changed: 0, errors: [] as unknown[] },
      second_confirm: { checked: 0, errors: [] as unknown[] },
    };
    expect(dueMatchPollDidWork(undefined)).toBe(false);
    expect(dueMatchPollDidWork(empty)).toBe(false);
    expect(dueMatchPollDidWork({
      ...empty,
      recheck: { ...empty.recheck, errors: [new Error("recheck failed")] },
    })).toBe(true);
    expect(dueMatchPollDidWork({
      ...empty,
      second_confirm: { checked: 1, errors: [] },
    })).toBe(true);
    expect(dueMatchPollDidWork({
      ...empty,
      second_confirm: { checked: 0, errors: [new Error("second confirm failed")] },
    })).toBe(true);
  });
});

describe("full_schedule_verify 错峰节流", () => {
  const sevenLeagues = [
    "premier_league",
    "la_liga",
    "serie_a",
    "bundesliga",
    "ligue_1",
    "chinese_super_league",
    "champions_league",
  ];

  function makePlanningInput(due: readonly string[]) {
    return {
      cloudDb: { query: vi.fn(async () => []) } as unknown as Parameters<typeof planDueProviderJobs>[0]["cloudDb"],
      namespace: "test",
      providerRegistry: {
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: string) =>
          jobType === SyncJobType.FullScheduleVerify ? [...due] : []),
      } as unknown as Parameters<typeof planDueProviderJobs>[0]["providerRegistry"],
      syncLeagueIds: sevenLeagues,
      sourceIds: ["fd"] as const,
      profile: "test" as const,
      serverNow: NOW,
      scope: "periodic" as const,
    };
  }

  function makeExecutionInput(
    dispatcherRun: (jobType: string, now: Date, leagueId?: string) => Promise<unknown>,
    due: readonly string[],
  ) {
    return {
      cloudDb: { query: vi.fn(async () => []) } as unknown as Parameters<typeof runDueProviderJobs>[0]["cloudDb"],
      namespace: "test",
      dispatcher: { run: vi.fn(dispatcherRun) } as unknown as Parameters<typeof runDueProviderJobs>[0]["dispatcher"],
      providerRegistry: {
        dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: string) =>
          jobType === SyncJobType.FullScheduleVerify ? [...due] : []),
        commitPendingLeagueSuccess: vi.fn(),
        discardPendingLeagueSuccess: vi.fn(),
      } as unknown as Parameters<typeof runDueProviderJobs>[0]["providerRegistry"],
      syncLeagueIds: sevenLeagues,
      sourceIds: ["fd"] as const,
      profile: "test" as const,
      reconcile: { run: vi.fn(async () => ({ kind: "completed" })) } as unknown as Parameters<typeof runDueProviderJobs>[0]["reconcile"],
      staleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) } as unknown as Parameters<typeof runDueProviderJobs>[0]["staleRecovery"],
      serverNow: NOW,
      log: vi.fn(),
      scope: "periodic" as const,
    };
  }

  function notDueAfterLock() {
    return {
      kind: "skipped",
      fixtures: {
        kind: "skipped",
        job_type: SyncJobType.FullScheduleVerify,
        reason: "not_due_after_lock",
      },
    };
  }

  function completed() {
    return { kind: "completed" };
  }

  it("规划层仍列出全部到期联赛，节流下沉到执行层", async () => {
    const decisions = await planDueProviderJobs(makePlanningInput(sevenLeagues));
    const verify = decisions.filter((row) => row.task === SyncJobType.FullScheduleVerify);
    expect(verify.filter((row) => row.action === "run")).toHaveLength(sevenLeagues.length);
  });

  it("前 3 个联赛被锁跳过时不会饿死后续联赛，第 7 个顺延", async () => {
    const calls: Array<string | undefined> = [];
    const input = makeExecutionInput(async (_jobType, _now, leagueId) => {
      calls.push(leagueId);
      return calls.length <= 3 ? notDueAfterLock() : completed();
    }, sevenLeagues);

    const result = await runDueProviderJobs(input);

    expect(calls).toEqual(sevenLeagues.slice(0, 6));
    expect(result.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({
        task: "full_schedule_verify:champions_league",
        reason: "tick_league_cap_deferred",
      }),
    ]));
    expect(result.jobs_run).toEqual(expect.arrayContaining([
      "full_schedule_verify:bundesliga",
      "full_schedule_verify:ligue_1",
      "full_schedule_verify:chinese_super_league",
    ]));
  });

  it("环境变量可覆盖单 tick 上限", async () => {
    const previous = process.env.FOOTBALL_FULL_SCHEDULE_VERIFY_MAX_LEAGUES_PER_TICK;
    process.env.FOOTBALL_FULL_SCHEDULE_VERIFY_MAX_LEAGUES_PER_TICK = "2";
    try {
      const calls: Array<string | undefined> = [];
      const input = makeExecutionInput(async (_jobType, _now, leagueId) => {
        calls.push(leagueId);
        return calls.length <= 3 ? notDueAfterLock() : completed();
      }, sevenLeagues);

      const result = await runDueProviderJobs(input);

      // 前 3 个锁跳过不占名额，第 4、5 个真正执行后达到上限，第 6、7 个顺延。
      expect(calls).toEqual(sevenLeagues.slice(0, 5));
      const deferred = result.skipped as Array<{ task: string; reason: string }>;
      expect(deferred.filter((row) => row.reason === "tick_league_cap_deferred").map((row) => row.task))
        .toEqual([
          "full_schedule_verify:chinese_super_league",
          "full_schedule_verify:champions_league",
        ]);
    } finally {
      if (previous === undefined) delete process.env.FOOTBALL_FULL_SCHEDULE_VERIFY_MAX_LEAGUES_PER_TICK;
      else process.env.FOOTBALL_FULL_SCHEDULE_VERIFY_MAX_LEAGUES_PER_TICK = previous;
    }
  });

  it("future_schedule 不受单 tick 上限影响", async () => {
    const input = makePlanningInput([]);
    input.providerRegistry = {
      dueLeagues: vi.fn(async (_leagueIds: readonly string[], jobType: string) =>
        jobType === SyncJobType.FutureSchedule ? [...sevenLeagues] : []),
    } as unknown as typeof input.providerRegistry;
    const decisions = await planDueProviderJobs(input);
    const future = decisions.filter((row) => row.task === SyncJobType.FutureSchedule);
    expect(future.filter((row) => row.action === "run")).toHaveLength(sevenLeagues.length);
  });
});
