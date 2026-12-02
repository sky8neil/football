import { describe, expect, it, vi } from "vitest";
import { MatchLivePhase } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { InMemorySchedulerStateStore } from "../infrastructure/cloudbase-scheduler-state.js";
import { runDuePeriodicJobs } from "../runtime/scheduled-jobs.js";
import type { ApplicationRuntime } from "../runtime/application-runtime.js";
import { runDueMatchPoll } from "./due-match-poll.js";
import { backfillMissingNextPollAt } from "./match-poll-backfill.js";

const NOW = new Date("2026-08-09T01:00:00.000Z");

function makeMatch(matchId: string, overrides: Partial<Match> = {}): Match {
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
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: "scheduled",
    settlement_status: "pending",
    regular_home_score: null,
    regular_away_score: null,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    next_poll_at: null,
    recheck_at: null,
    recheck_status: null,
    result_version: 0,
    settled_result_version: 0,
    result_source: null,
    scoring_rule_version: "scoring_v1",
    finish_detected_at: null,
    settled_at: null,
    created_at: new Date("2026-08-01T00:00:00.000Z"),
    updated_at: new Date("2026-08-09T00:00:00.000Z"),
    ...overrides,
  } as Match;
}

describe("backfillMissingNextPollAt", () => {
  it("回填未来 scheduled 的 kickoff-3m 与已开球 live 的 now，只写 next_poll_at/updated_at", async () => {
    const repo = new InMemoryRepository();
    const scheduled = makeMatch("00000000-0000-4000-8000-000000000401", {
      kickoff_at: new Date(NOW.getTime() + 60 * 60_000),
      recheck_at: new Date(NOW.getTime() + 30 * 60_000),
      recheck_status: "pending",
    });
    const liveSnapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(NOW.getTime() - 6 * 60_000),
    };
    const live = makeMatch("00000000-0000-4000-8000-000000000402", {
      match_status: "live",
      halftime_first_seen_at: new Date(NOW.getTime() - 10 * 60_000),
      finish_first_seen_at: new Date(NOW.getTime() - 6 * 60_000),
      finish_first_snapshot: liveSnapshot,
      recheck_at: new Date(NOW.getTime() + 20 * 60_000),
      recheck_status: "pending",
    });
    const finished = makeMatch("00000000-0000-4000-8000-000000000403", {
      match_status: "finished",
    });
    const alreadyScheduled = makeMatch("00000000-0000-4000-8000-000000000404", {
      kickoff_at: new Date(NOW.getTime() + 2 * 60 * 60_000),
      next_poll_at: new Date(NOW.getTime() + 90 * 60_000),
    });
    for (const match of [scheduled, live, finished, alreadyScheduled]) {
      await repo.matches.insert(match);
    }

    const result = await backfillMissingNextPollAt(repo, NOW);

    expect(result).toEqual({ scanned: 2, backfilled: 2, skipped: 0, errors: [] });
    expect(await repo.matches.findById(scheduled.match_id)).toMatchObject({
      next_poll_at: new Date(NOW.getTime() + 57 * 60_000),
      updated_at: NOW,
      recheck_at: scheduled.recheck_at,
      recheck_status: "pending",
    });
    expect(await repo.matches.findById(live.match_id)).toMatchObject({
      next_poll_at: NOW,
      updated_at: NOW,
      halftime_first_seen_at: live.halftime_first_seen_at,
      finish_first_seen_at: live.finish_first_seen_at,
      finish_first_snapshot: liveSnapshot,
      recheck_at: live.recheck_at,
      recheck_status: "pending",
    });
    expect(await repo.matches.findById(finished.match_id)).toEqual(finished);
    expect(await repo.matches.findById(alreadyScheduled.match_id)).toEqual(alreadyScheduled);
  });

  it("中场 live 历史比赛回填为立即到期，不沿用 12 分钟等待", async () => {
    const repo = new InMemoryRepository();
    const halftime = makeMatch("00000000-0000-4000-8000-000000000431", {
      match_status: "live",
      live_phase: MatchLivePhase.Halftime,
      kickoff_at: new Date(NOW.getTime() - 60 * 60_000),
      halftime_first_seen_at: null,
    });
    await repo.matches.insert(halftime);

    const result = await backfillMissingNextPollAt(repo, NOW);

    expect(result).toEqual({ scanned: 1, backfilled: 1, skipped: 0, errors: [] });
    const stored = await repo.matches.findById(halftime.match_id);
    expect(stored?.next_poll_at).toEqual(NOW);
    expect(stored?.halftime_first_seen_at).toBeNull();
    expect((await repo.matches.findDueByNextPollAt(NOW, { includeMissingNextPollAt: false }))
      .map((match) => match.match_id)).toEqual([halftime.match_id]);
  });

  it("周期回填查询失败时保留缺失记录，realtime 仍能兜底取到该场", async () => {
    const repo = new InMemoryRepository();
    const legacy = makeMatch("00000000-0000-4000-8000-000000000441", {
      kickoff_at: new Date(NOW.getTime() - 60_000),
    });
    await repo.matches.insert(legacy);
    const failingRepo = {
      matches: {
        ...repo.matches,
        findMissingNextPollAt: async () => {
          throw new Error("query failed");
        },
      },
    } as unknown as AppRepository;

    const result = await backfillMissingNextPollAt(failingRepo, NOW);

    expect(result).toEqual({ scanned: 0, backfilled: 0, skipped: 0, errors: [expect.any(Error)] });
    expect(await repo.matches.findById(legacy.match_id)).toMatchObject({ next_poll_at: null });
    expect(await runDueMatchPoll(repo, NOW)).toEqual({
      bucket: "ran",
      match_ids: [legacy.match_id],
    });
  });

  it("行锁重读发现并发写入的 next_poll_at 时跳过，不覆盖新调度", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000411", {
      kickoff_at: new Date(NOW.getTime() - 60_000),
    });
    await repo.matches.insert(match);
    const stale = (await repo.matches.findById(match.match_id))!;
    const concurrentPollAt = new Date(NOW.getTime() + 10 * 60_000);
    const racingRepo = {
      matches: {
        ...repo.matches,
        findMissingNextPollAt: async () => [stale],
      },
      withTransaction: async (fn: (tx: UnitOfWork) => Promise<unknown>) => {
        await repo.matches.patchFields!(match.match_id, {
          next_poll_at: concurrentPollAt,
          updated_at: new Date(NOW.getTime() + 30_000),
        });
        return repo.withTransaction(fn);
      },
    } as unknown as AppRepository;

    const result = await backfillMissingNextPollAt(racingRepo, NOW);

    expect(result).toEqual({ scanned: 1, backfilled: 0, skipped: 1, errors: [] });
    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      next_poll_at: concurrentPollAt,
      updated_at: new Date(NOW.getTime() + 30_000),
    });
  });

  it("已接入 periodic tick：回填后 realtime 的索引到期查询即可取到该场", async () => {
    const repo = new InMemoryRepository();
    const legacy = makeMatch("00000000-0000-4000-8000-000000000421", {
      kickoff_at: new Date(NOW.getTime() - 60_000),
    });
    await repo.matches.insert(legacy);
    const runtime = {
      repo,
      namespace: "football_test",
      schedulerState: new InMemorySchedulerStateStore(),
      log: vi.fn(),
      providerSources: { sources: [], sync_leagues: new Set(), sync_profile: "test" },
      providerRegistry: { dueLeagues: vi.fn(async () => []) },
      providerDispatcher: { run: vi.fn() },
      providerReconcile: { run: vi.fn(async () => ({ kind: "completed" })) },
      providerStaleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) },
      periodFinalize: { finalize: vi.fn(async () => ({ skipped: false })) },
      dailyConsistency: {
        run: vi.fn(async () => ({
          kind: "completed",
          checked_at: NOW,
          differences: [],
          skipped_active_settlement: [],
        })),
      },
      weeklyLevelEval: {
        run: vi.fn(async () => ({
          kind: "completed",
          as_of: NOW,
          evaluated_count: 0,
          changed_count: 0,
          skipped_count: 0,
        })),
      },
      levelCorrectionReeval: {
        runPendingCompensation: vi.fn(async () => ({
          kind: "completed",
          scanned_count: 0,
          completed_count: 0,
          pending_count: 0,
        })),
      },
      boardSnapshot: {
        generate: vi.fn(async () => []),
        generateSeasonFinal: vi.fn(async () => []),
      },
    } as unknown as ApplicationRuntime;

    const result = await runDuePeriodicJobs({ runtime, serverNow: NOW });

    expect(result.errors).toEqual([]);
    expect(await repo.matches.findById(legacy.match_id)).toMatchObject({
      next_poll_at: NOW,
    });
    expect((await repo.matches.findDueByNextPollAt(NOW, { includeMissingNextPollAt: false }))
      .map((match) => match.match_id)).toEqual([legacy.match_id]);
  });
});
