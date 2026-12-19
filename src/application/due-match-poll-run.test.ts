import { describe, expect, it, vi } from "vitest";
import { AnomalyStatus, AnomalyType, MatchLivePhase } from "../domain/enums.js";
import type { Match, MatchProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import type { ApiFootballFixture } from "../provider/types.js";
import type { ApplicationRuntime } from "../runtime/application-runtime.js";
import { runScheduledJobs } from "../runtime/scheduled-jobs.js";
import { DUE_MATCH_POLL_LOCK_KEY } from "./due-match-poll.js";
import { pollDueMatches } from "./due-match-poll-run.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import {
  attachObservedReceiptMeta,
  installCollectedResultLedger,
  type CollectorReceipt,
} from "./collected-apply.js";
import type { CollectorLedger } from "../provider/collector-ledger.js";
import type { MatchPollFreeze } from "./match-poll-apply.js";
import type { MatchPollObservation } from "./match-poll-scheduler.js";

const NOW = new Date("2026-08-09T01:00:00.000Z");
const NEXT_POLL_AT = new Date("2026-08-09T01:01:00.000Z");
const LEAGUE_ID = "premier_league";
const SEASON_ID = "2026_2027";
const IN_PLAY = { live_phase: MatchLivePhase.FirstHalf };
const noopFreeze: MatchPollFreeze = async ({ match }) => match;

function withPollTransaction<T extends { matches: InMemoryRepository["matches"] }>(
  repo: InMemoryRepository,
  stub: T,
): T & { withTransaction: InMemoryRepository["withTransaction"] } {
  return {
    ...stub,
    withTransaction: (fn) => repo.withTransaction(async (tx) => fn({
      ...tx,
      matches: {
        ...tx.matches,
        update: stub.matches.update.bind(stub.matches),
        ...(stub.matches.patchFields === undefined ? {} : { patchFields: stub.matches.patchFields.bind(stub.matches) }),
        findById: tx.matches.findById.bind(tx.matches),
        lockByCanonicalMatchId: tx.matches.lockByCanonicalMatchId!.bind(tx.matches),
      },
    } as never)),
  };
}

function makeMatch(
  matchId: string,
  nextPollAt: Date | null | undefined,
): Match {
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
    league_id: LEAGUE_ID,
    season_id: SEASON_ID,
    round_id: "01",
    home_team_id: "00000000-0000-4000-8000-000000000302",
    away_team_id: "00000000-0000-4000-8000-000000000303",
    kickoff_at: new Date("2026-08-08T06:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-08-08T05:50:00.000Z"),
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: "finished",
    settlement_status: "settled",
    regular_home_score: 2,
    regular_away_score: 1,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    next_poll_at: nextPollAt,
    recheck_at: new Date("2026-08-09T01:00:00.000Z"),
    recheck_status: "pending",
    result_version: 1,
    settled_result_version: 1,
    result_source: "provider",
    scoring_rule_version: "scoring_v1",
    finish_detected_at: new Date("2026-08-08T08:00:00.000Z"),
    settled_at: new Date("2026-08-09T00:00:00.000Z"),
    created_at: new Date("2026-08-01T00:00:00.000Z"),
    updated_at: new Date("2026-08-09T00:00:00.000Z"),
  } as Match;
}

describe("pollDueMatches", () => {
  it("两场到期进行中观测都写回 next_poll_at", async () => {
    const repo = new InMemoryRepository();
    const first = makeMatch(
      "00000000-0000-4000-8000-000000000311",
      new Date(NOW.getTime() - 120_000),
    );
    const second = makeMatch(
      "00000000-0000-4000-8000-000000000312",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(first);
    await repo.matches.insert(second);
    const observe = vi.fn(async () => IN_PLAY);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
    });

    expect(result).toEqual({
      bucket: "ran",
      due: 2,
      polled: 2,
      updated: 2,
      frozen: 0,
      deferred: 0,
      errors: [],
      recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
      second_confirm: { checked: 0, errors: [] },
    });
    expect((await repo.matches.findById(first.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
    expect((await repo.matches.findById(second.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
  });

  it("observe 返回 null 时不写库", async () => {
    const repo = new InMemoryRepository();
    const first = makeMatch(
      "00000000-0000-4000-8000-000000000321",
      new Date(NOW.getTime() - 120_000),
    );
    const second = makeMatch(
      "00000000-0000-4000-8000-000000000322",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(first);
    await repo.matches.insert(second);
    const observe = vi.fn(async () => null);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
    });

    expect(result).toEqual({
      bucket: "ran",
      due: 2,
      polled: 2,
      updated: 0,
      frozen: 0,
      deferred: 0,
      errors: [],
      recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
      second_confirm: { checked: 0, errors: [] },
    });
    expect(await repo.matches.findById(first.match_id)).toEqual({ ...first, last_request_at: NOW, updated_at: NOW });
    expect(await repo.matches.findById(second.match_id)).toEqual({ ...second, last_request_at: NOW, updated_at: NOW });
  });

  it("第一场 observe 抛错时继续写回第二场", async () => {
    const repo = new InMemoryRepository();
    const first = makeMatch(
      "00000000-0000-4000-8000-000000000331",
      new Date(NOW.getTime() - 120_000),
    );
    const second = makeMatch(
      "00000000-0000-4000-8000-000000000332",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(first);
    await repo.matches.insert(second);
    const failure = new Error("observe failed");
    const observe = vi.fn(async (match: Match) => {
      if (match.match_id === first.match_id) throw failure;
      return IN_PLAY;
    });

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
    });

    expect(result.bucket).toBe("ran");
    expect(result.due).toBe(2);
    expect(result.polled).toBe(2);
    expect(result.updated).toBe(1);
    expect(result.errors).toEqual([failure]);
    expect(await repo.matches.findById(first.match_id)).toEqual(first);
    expect((await repo.matches.findById(second.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
  });

  it("锁被其他 owner 占用时跳过且不调用 observe", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000341",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    await repo.jobLocks.acquire(
      DUE_MATCH_POLL_LOCK_KEY,
      "other-owner",
      new Date(Date.now() + 60_000),
    );
    const observe = vi.fn(async () => IN_PLAY);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
    });

    expect(result).toEqual({
      bucket: "skipped",
      due: 0,
      polled: 0,
      updated: 0,
      frozen: 0,
      deferred: 0,
      errors: [],
      recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
      second_confirm: { checked: 0, errors: [] },
    });
    expect(observe).not.toHaveBeenCalled();
    expect(await repo.matches.findById(due.match_id)).toEqual(due);
  });

  it("整轮持锁：第一轮阻塞时第二轮跳过，第一轮结束释放后第三轮可运行", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000342",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const observe = vi.fn(async () => {
      firstStarted();
      await gate;
      return IN_PLAY;
    });

    const firstRun = pollDueMatches({ repo, observe, freeze: noopFreeze, serverNow: NOW });
    await started;

    const second = await pollDueMatches({ repo, observe, freeze: noopFreeze, serverNow: NOW });
    expect(second.bucket).toBe("skipped");
    expect(second.due).toBe(0);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(await repo.jobLocks.isHeld(DUE_MATCH_POLL_LOCK_KEY, NOW)).toBe(true);

    releaseFirst();
    const firstResult = await firstRun;
    expect(firstResult.bucket).toBe("ran");
    expect(observe).toHaveBeenCalledTimes(1);
    expect(await repo.jobLocks.isHeld(DUE_MATCH_POLL_LOCK_KEY, new Date(NOW.getTime() + 1000))).toBe(false);

    const stored = await repo.matches.findById(due.match_id);
    await repo.matches.update({ ...stored!, next_poll_at: new Date(NOW.getTime() - 60_000) });
    const third = await pollDueMatches({ repo, observe, freeze: noopFreeze, serverNow: NOW });
    expect(third.bucket).toBe("ran");
    expect(third.due).toBe(1);
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it("observer 阻塞超过 90s 时续租保锁，第二轮 skipped 且同一场只更新一次", async () => {
    vi.useFakeTimers();
    const base = new Date("2026-12-20T10:00:00.000Z");
    vi.setSystemTime(base);
    try {
      const repo = new InMemoryRepository();
      const due = makeMatch(
        "00000000-0000-4000-8000-000000000343",
        new Date(base.getTime() - 60_000),
      );
      await repo.matches.insert(due);
      const matches = repo.matches;
      const patchFields = vi.fn((matchId: string, fields: Partial<Match>) =>
        matches.patchFields!(matchId, fields));
      const repoStub = withPollTransaction(repo, {
        matches: { ...matches, patchFields },
        jobLocks: repo.jobLocks,
      });
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const observe = vi.fn(async () => {
        await gate;
        return IN_PLAY;
      });

      const firstRun = pollDueMatches({ repo: repoStub, observe, freeze: noopFreeze, serverNow: base });
      await vi.advanceTimersByTimeAsync(100_000);

      const second = await pollDueMatches({
        repo: repoStub,
        observe,
        freeze: noopFreeze,
        serverNow: new Date(base.getTime() + 100_000),
      });
      expect(second.bucket).toBe("skipped");
      expect(second.due).toBe(0);
      expect(patchFields).not.toHaveBeenCalled();

      releaseFirst();
      const firstResult = await firstRun;
      expect(firstResult).toMatchObject({ bucket: "ran", due: 1, updated: 1 });
      expect(patchFields).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("续租失败时在 assertHeld 终止后续场次且 finally 释放锁", async () => {
    vi.useFakeTimers();
    const base = new Date("2026-12-20T10:00:00.000Z");
    vi.setSystemTime(base);
    try {
      const repo = new InMemoryRepository();
      const first = makeMatch(
        "00000000-0000-4000-8000-000000000344",
        new Date(base.getTime() - 60_000),
      );
      const second = makeMatch(
        "00000000-0000-4000-8000-000000000345",
        new Date(base.getTime() - 30_000),
      );
      await repo.matches.insert(first);
      await repo.matches.insert(second);
      const baseLocks = repo.jobLocks;
      const renew = vi.fn(async () => false);
      const repoStub = {
        matches: repo.matches,
        jobLocks: {
          acquire: baseLocks.acquire,
          isHeld: baseLocks.isHeld,
          isHeldBy: baseLocks.isHeldBy,
          renew,
          release: baseLocks.release,
        },
      };
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const observe = vi.fn(async (match: Match) => {
        if (match.match_id === first.match_id) await gate;
        return IN_PLAY;
      });
      const freeze = vi.fn<MatchPollFreeze>(async ({ match }) => match);

      const run = pollDueMatches({ repo: repoStub, observe, freeze, serverNow: base });
      const failure = expect(run).rejects.toMatchObject({ name: "DomainError" });
      await vi.advanceTimersByTimeAsync(50_000);
      releaseFirst();
      await failure;

      expect(renew).toHaveBeenCalled();
      expect(observe).toHaveBeenCalledTimes(1);
      expect(freeze).not.toHaveBeenCalled();
      expect(await repo.matches.findById(second.match_id)).toEqual(second);
      expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
      expect(await repo.jobLocks.isHeld(
        DUE_MATCH_POLL_LOCK_KEY,
        new Date(base.getTime() + 50_000),
      )).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("正常路径下写之前完成续租", async () => {
    vi.useFakeTimers();
    const base = new Date("2026-12-20T10:00:00.000Z");
    vi.setSystemTime(base);
    try {
      const repo = new InMemoryRepository();
      const due = makeMatch(
        "00000000-0000-4000-8000-000000000346",
        new Date(base.getTime() - 60_000),
      );
      await repo.matches.insert(due);
      const events: string[] = [];
      const baseLocks = repo.jobLocks;
      const renew = vi.fn((lockKey: string, ownerId: string, leaseUntil: Date) => {
        events.push("renew");
        return baseLocks.renew(lockKey, ownerId, leaseUntil);
      });
      const matches = repo.matches;
      const patchFields = vi.fn((matchId: string, fields: Partial<Match>) => {
        events.push("update");
        return matches.patchFields!(matchId, fields);
      });
      const repoStub = withPollTransaction(repo, {
        matches: { ...matches, patchFields },
        jobLocks: {
          acquire: baseLocks.acquire,
          isHeld: baseLocks.isHeld,
          isHeldBy: baseLocks.isHeldBy,
          renew,
          release: baseLocks.release,
        },
      });
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const observe = vi.fn(async () => {
        await gate;
        return IN_PLAY;
      });

      const run = pollDueMatches({ repo: repoStub, observe, freeze: noopFreeze, serverNow: base });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(renew).toHaveBeenCalled();
      releaseFirst();
      const result = await run;

      expect(result).toMatchObject({ bucket: "ran", due: 1, updated: 1 });
      expect(events).toContain("renew");
      expect(events.indexOf("renew")).toBeLessThan(events.indexOf("update"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("没有到期比赛时 bucket 为 ran 且 due 为 0", async () => {
    const repo = new InMemoryRepository();
    const observe = vi.fn(async () => IN_PLAY);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
    });

    expect(result).toEqual({
      bucket: "ran",
      due: 0,
      polled: 0,
      updated: 0,
      frozen: 0,
      deferred: 0,
      errors: [],
      recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
      second_confirm: { checked: 0, errors: [] },
    });
    expect(observe).not.toHaveBeenCalled();
  });

  it("不传 oneHourRecheck 时 recheck 计数全为零", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000351",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    const observe = vi.fn(async () => IN_PLAY);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
    });

    expect(result.recheck).toEqual({ checked: 0, passed: 0, changed: 0, errors: [] });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("传了 oneHourRecheck 但未到复查时间时仍走原 observe", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000361",
      new Date(NOW.getTime() - 60_000),
    );
    due.recheck_at = new Date(NOW.getTime() + 60_000);
    await repo.matches.insert(due);
    const observe = vi.fn(async () => IN_PLAY);
    const recheckObserve = vi.fn(async () => ({ primary: null, secondary: null }));

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
      oneHourRecheck: { repo, observe: recheckObserve },
    });

    expect(recheckObserve).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(result.recheck).toEqual({ checked: 0, passed: 0, changed: 0, errors: [] });
    expect((await repo.matches.findById(due.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
  });

  it("一小时复查观察后失锁时不写复查结果且终止后续场次", async () => {
    vi.useFakeTimers();
    const base = new Date("2026-12-20T10:00:00.000Z");
    vi.setSystemTime(base);
    try {
      const repo = new InMemoryRepository();
      const first = makeMatch(
        "00000000-0000-4000-8000-000000000362",
        new Date(base.getTime() - 60_000),
      );
      const second = makeMatch(
        "00000000-0000-4000-8000-000000000363",
        new Date(base.getTime() - 30_000),
      );
      second.recheck_at = new Date(base.getTime() + 60 * 60_000);
      await repo.matches.insert(first);
      await repo.matches.insert(second);
      const baseLocks = repo.jobLocks;
      const renew = vi.fn(async () => false);
      const repoStub = {
        matches: repo.matches,
        jobLocks: {
          acquire: baseLocks.acquire,
          isHeld: baseLocks.isHeld,
          isHeldBy: baseLocks.isHeldBy,
          renew,
          release: baseLocks.release,
        },
      };
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let recheckStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        recheckStarted = resolve;
      });
      const recheckObserve = vi.fn(async () => {
        recheckStarted();
        await gate;
        return {
          primary: {
            provider: "5dollar",
            match_status: "finished" as const,
            regular_home_score: 2,
            regular_away_score: 1,
            raw: {},
          },
          secondary: null,
        };
      });
      const observe = vi.fn(async () => IN_PLAY);

      const run = pollDueMatches({
        repo: repoStub,
        freeze: noopFreeze,
        observe,
        serverNow: base,
        oneHourRecheck: { repo, observe: recheckObserve },
      });
      const failure = expect(run).rejects.toMatchObject({ name: "DomainError" });
      await started;
      await vi.advanceTimersByTimeAsync(50_000);
      releaseFirst();
      await failure;

      expect(renew).toHaveBeenCalled();
      expect(recheckObserve).toHaveBeenCalledTimes(1);
      expect(observe).not.toHaveBeenCalled();
      expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
      const stored = await repo.matches.findById(first.match_id);
      expect(stored?.recheck_status).toBe("pending");
      expect(stored?.recheck_at).toEqual(first.recheck_at);
      expect(await repo.matches.findById(second.match_id)).toEqual(second);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pollDueMatches 5 分钟双源交叉校验", () => {
  const FIVE_MINUTES_MS = 5 * 60_000;
  const RECHECK_AT = new Date(NOW.getTime() + 60 * 60_000);

  function freezableMatch(matchId: string): Match {
    const seenAt = new Date(NOW.getTime() - FIVE_MINUTES_MS);
    const match = makeMatch(matchId, seenAt);
    match.finish_first_seen_at = seenAt;
    match.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    match.result_provider_used = "5dollar";
    return match;
  }

  function freezeObservation() {
    return {
      live_phase: MatchLivePhase.Ft,
      match_status: "finished" as const,
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 0,
    };
  }

  function secondaryScore(home: number, away: number) {
    return {
      provider: "bsd",
      regular_home_score: home,
      regular_away_score: away,
      match_status: "finished",
      raw: { source: "secondary" },
    };
  }

  it("第 5 分钟冻结且副源比分不同时写入 second_confirm_mismatch", async () => {
    const repo = new InMemoryRepository();
    const match = freezableMatch("00000000-0000-4000-8000-000000000371");
    await repo.matches.insert(match);
    const observe = vi.fn(async () => freezeObservation());

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
      secondConfirm: {
        observeSecondary: async () => secondaryScore(2, 0),
        repo: { resultReviews: repo.resultReviews },
        newReviewId: () => "review-mismatch",
      },
    });

    const review = await repo.resultReviews.findById("review-mismatch");
    expect(result.second_confirm).toEqual({ checked: 1, errors: [] });
    expect(review).toMatchObject({
      kind: "second_confirm_mismatch",
      match_id: match.match_id,
      frozen_score: { home: 1, away: 0, provider: "5dollar", frozen_at: NOW },
      observed_score: { home: 2, away: 0, provider: "bsd", status: "finished", observed_at: NOW },
    });
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.regular_home_score).toBe(2);
    expect(stored?.regular_away_score).toBe(1);
    expect(stored?.recheck_status).toBe("pending");
    expect(stored?.recheck_at).toEqual(RECHECK_AT);
  });

  it("主源失败由兜底源冻结时传递 excludeProvider、snapshot.provider 与兜底 raw (CR-V03-09)", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - FIVE_MINUTES_MS);
    const match = makeMatch("00000000-0000-4000-8000-000000000378", seenAt);
    match.finish_first_seen_at = seenAt;
    match.finish_first_snapshot = {
      provider: "bsd",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    match.result_provider_used = null;
    await repo.matches.insert(match);

    const fallbackRaw = { source: "bsd-fallback-raw" };
    const observeSecondary = vi.fn(async () => ({
      provider: "5dollar",
      regular_home_score: 2,
      regular_away_score: 0,
      match_status: "finished",
      raw: { source: "5d-reverse" },
    }));

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "http_error", provider: null, fallback_source: false }),
      observeFallback: async () => ({
        live_phase: MatchLivePhase.Ft,
        match_status: "finished" as const,
        provider: "bsd",
        regular_home_score: 1,
        regular_away_score: 0,
        fallback_source: true,
        raw: fallbackRaw,
      }),
      serverNow: NOW,
      secondConfirm: {
        observeSecondary,
        repo: { resultReviews: repo.resultReviews },
        newReviewId: () => "review-fallback-raw",
      },
    });

    expect(result.second_confirm).toEqual({ checked: 1, errors: [] });
    expect(observeSecondary).toHaveBeenCalledWith(expect.objectContaining({ match_id: match.match_id }), {
      excludeProvider: "bsd",
    });
    expect(await repo.resultReviews.findById("review-fallback-raw")).toMatchObject({
      frozen_score: { home: 1, away: 0, provider: "bsd", frozen_at: NOW },
      observed_score: { home: 2, away: 0, provider: "5dollar", status: "finished", observed_at: NOW },
      raw_payloads: {
        primary: fallbackRaw,
        secondary: { source: "5d-reverse" },
      },
    });
  });

  it("第 5 分钟冻结且副源比分一致时不写复查记录", async () => {
    const repo = new InMemoryRepository();
    const match = freezableMatch("00000000-0000-4000-8000-000000000372");
    await repo.matches.insert(match);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => freezeObservation(),
      serverNow: NOW,
      secondConfirm: {
        observeSecondary: async () => secondaryScore(1, 0),
        repo: { resultReviews: repo.resultReviews },
        newReviewId: () => "review-same",
      },
    });

    expect(result.second_confirm).toEqual({ checked: 1, errors: [] });
    expect(await repo.resultReviews.findById("review-same")).toBeNull();
    expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
    expect((await repo.matches.findById(match.match_id))?.recheck_at).toEqual(RECHECK_AT);
  });

  it("副源观察抛错时不中断冻结", async () => {
    const repo = new InMemoryRepository();
    const match = freezableMatch("00000000-0000-4000-8000-000000000373");
    await repo.matches.insert(match);
    const failure = new Error("secondary failed");

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => freezeObservation(),
      serverNow: NOW,
      secondConfirm: {
        observeSecondary: async () => {
          throw failure;
        },
        repo: { resultReviews: repo.resultReviews },
      },
    });

    expect(result.bucket).toBe("ran");
    expect(result.errors).toEqual([]);
    expect(result.second_confirm.errors).toEqual([failure]);
    expect(result.second_confirm.checked).toBe(0);
    expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.regular_home_score).toBe(2);
    expect(stored?.regular_away_score).toBe(1);
    expect(stored?.recheck_status).toBe("pending");
    expect(stored?.recheck_at).toEqual(RECHECK_AT);
  });

  it("副源观察后失锁时不写入第二确认记录且终止本轮", async () => {
    vi.useFakeTimers();
    const base = new Date("2026-12-20T10:00:00.000Z");
    vi.setSystemTime(base);
    try {
      const repo = new InMemoryRepository();
      const match = freezableMatch("00000000-0000-4000-8000-000000000376");
      await repo.matches.insert(match);
      const baseLocks = repo.jobLocks;
      const renew = vi.fn(async () => false);
      const repoStub = withPollTransaction(repo, {
        matches: repo.matches,
        jobLocks: {
          acquire: baseLocks.acquire,
          isHeld: baseLocks.isHeld,
          isHeldBy: baseLocks.isHeldBy,
          renew,
          release: baseLocks.release,
        },
      });
      let releaseSecondary!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseSecondary = resolve;
      });
      let secondaryStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        secondaryStarted = resolve;
      });
      const observeSecondary = vi.fn(async () => {
        secondaryStarted();
        await gate;
        return secondaryScore(2, 0);
      });
      const insert = vi.fn(async () => undefined);

      const run = pollDueMatches({
        repo: repoStub,
        freeze: noopFreeze,
        observe: async () => freezeObservation(),
        serverNow: base,
        secondConfirm: {
          observeSecondary,
          repo: { resultReviews: { insert } },
        },
      });
      const failure = expect(run).rejects.toMatchObject({ name: "DomainError" });
      await started;
      await vi.advanceTimersByTimeAsync(50_000);
      releaseSecondary();
      await failure;

      expect(renew).toHaveBeenCalled();
      expect(observeSecondary).toHaveBeenCalledTimes(1);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("不传 secondConfirm 时行为与改动前一致", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000374",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => IN_PLAY,
      serverNow: NOW,
    });

    expect(result).toMatchObject({
      bucket: "ran",
      due: 1,
      polled: 1,
      updated: 1,
      errors: [],
      recheck: { checked: 0, passed: 0, changed: 0, errors: [] },
      second_confirm: { checked: 0, errors: [] },
    });
    expect((await repo.matches.findById(due.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
    expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
  });

  it("冻结时把 status_code 与点球比分传给 freeze", async () => {
    const repo = new InMemoryRepository();
    const match = freezableMatch("00000000-0000-4000-8000-000000000375");
    match.finish_first_snapshot = {
      ...match.finish_first_snapshot!,
      home_score: 1,
      away_score: 1,
    };
    await repo.matches.insert(match);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match: current }) => current);

    await pollDueMatches({
      repo,
      freeze,
      observe: async () => ({
        ...freezeObservation(),
        live_phase: MatchLivePhase.PenFt,
        status_code: "PEN",
        regular_home_score: 1,
        regular_away_score: 1,
        extra_home_score: 1,
        extra_away_score: 1,
        penalty_home_score: 4,
        penalty_away_score: 3,
      }),
      serverNow: NOW,
    });

    expect(freeze).toHaveBeenCalledTimes(1);
    const input = freeze.mock.calls[0]![0];
    expect(input.observation?.status_code).toBe("PEN");
    expect(input.observation?.penalty_home_score).toBe(4);
    expect(input.observation?.penalty_away_score).toBe(3);
  });

  it("冻结成功后关闭遗留的 ProviderResultPending 异常", async () => {
    const repo = new InMemoryRepository();
    const match = freezableMatch("00000000-0000-4000-8000-000000000377");
    await repo.matches.insert(match);
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderResultPending,
        { open: true, blocking: false },
        { reason: "second_confirm_mismatch" },
        new Date(NOW.getTime() - FIVE_MINUTES_MS),
      );
    });

    await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => freezeObservation(),
      serverNow: NOW,
    });

    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      blocking: false,
      resolution: "provider_result_adopted",
      resolved_at: NOW,
    });
  });

  it("freeze 返回未冻结（result_version === 0）时不写 recheck_status、不关闭 ProviderResultPending、不触发二次交叉校验 (CR-MAIN-03)", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - FIVE_MINUTES_MS);
    const match = makeMatch("00000000-0000-4000-8000-000000000379", seenAt);
    match.match_status = "live";
    match.settlement_status = "pending";
    match.regular_home_score = null;
    match.regular_away_score = null;
    match.result_version = 0;
    match.settled_result_version = 0;
    match.result_source = null;
    match.recheck_at = null;
    match.recheck_status = null;
    match.finish_first_seen_at = seenAt;
    match.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    await repo.matches.insert(match);
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderResultPending,
        { open: true, blocking: false },
        { reason: "waiting_freeze" },
        seenAt,
      );
    });
    const observeSecondary = vi.fn(async () => secondaryScore(2, 0));

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => freezeObservation(),
      serverNow: NOW,
      secondConfirm: {
        observeSecondary,
        repo: { resultReviews: repo.resultReviews },
      },
    });

    expect(result).toMatchObject({
      bucket: "ran",
      due: 1,
      polled: 1,
      updated: 0,
      errors: [],
      second_confirm: { checked: 0, errors: [] },
    });
    expect(observeSecondary).not.toHaveBeenCalled();
    expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.recheck_at).toBeNull();
    expect(stored?.recheck_status).toBeNull();
    expect(stored?.next_poll_at).toEqual(seenAt);
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
    });
  });

  it("管理员已定果（result_source === admin）时清空 next_poll_at、不写 recheck_status、不关闭异常且不触发二次交叉校验 (CR-MAIN-03)", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - FIVE_MINUTES_MS);
    const match = makeMatch("00000000-0000-4000-8000-000000000380", seenAt);
    match.match_status = "finished";
    match.settlement_status = "waiting";
    match.regular_home_score = 2;
    match.regular_away_score = 1;
    match.result_version = 1;
    match.settled_result_version = 0;
    match.result_source = "admin";
    match.recheck_at = null;
    match.recheck_status = null;
    match.finish_first_seen_at = seenAt;
    match.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    await repo.matches.insert(match);
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderResultPending,
        { open: true, blocking: false },
        { reason: "waiting_freeze" },
        seenAt,
      );
    });
    const observeSecondary = vi.fn(async () => secondaryScore(2, 0));

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => freezeObservation(),
      serverNow: NOW,
      secondConfirm: {
        observeSecondary,
        repo: { resultReviews: repo.resultReviews },
      },
    });

    expect(result).toMatchObject({
      bucket: "ran",
      due: 1,
      polled: 1,
      updated: 1,
      errors: [],
      second_confirm: { checked: 0, errors: [] },
    });
    expect(observeSecondary).not.toHaveBeenCalled();
    expect(await repo.resultReviews.list({ status: null, kind: null })).toEqual([]);
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.next_poll_at).toBeNull();
    expect(stored?.recheck_at).toBeNull();
    expect(stored?.recheck_status).toBeNull();
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
    });
  });

  it("真正冻结时返回 frozen: 1；未冻结（frozen: false / 管理员定果）时返回 frozen: 0", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - FIVE_MINUTES_MS);
    const freezingMatch = makeMatch("00000000-0000-4000-8000-000000000381", seenAt);
    freezingMatch.match_status = "live";
    freezingMatch.settlement_status = "pending";
    freezingMatch.regular_home_score = null;
    freezingMatch.regular_away_score = null;
    freezingMatch.result_version = 0;
    freezingMatch.settled_result_version = 0;
    freezingMatch.result_source = null;
    freezingMatch.finish_detected_at = null;
    freezingMatch.settled_at = null;
    freezingMatch.recheck_at = null;
    freezingMatch.recheck_status = null;
    freezingMatch.finish_first_seen_at = seenAt;
    freezingMatch.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    await repo.matches.insert(freezingMatch);

    const frozenResult = await pollDueMatches({
      repo,
      observe: async () => freezeObservation(),
      freeze: async ({ match, snapshot, now }) => {
        const updatedMatch: Match = {
          ...match,
          match_status: "finished",
          settlement_status: "waiting",
          regular_home_score: snapshot.home_score,
          regular_away_score: snapshot.away_score,
          result_version: 1,
          result_source: "provider",
          finish_detected_at: now,
          updated_at: now,
        };
        await repo.matches.update(updatedMatch);
        return updatedMatch;
      },
      serverNow: NOW,
    });
    expect(frozenResult).toMatchObject({
      bucket: "ran",
      due: 1,
      polled: 1,
      updated: 1,
      frozen: 1,
      errors: [],
    });

    const unfrozenRepo = new InMemoryRepository();
    const unfrozenMatch = makeMatch("00000000-0000-4000-8000-000000000382", seenAt);
    unfrozenMatch.match_status = "live";
    unfrozenMatch.settlement_status = "pending";
    unfrozenMatch.regular_home_score = null;
    unfrozenMatch.regular_away_score = null;
    unfrozenMatch.result_version = 0;
    unfrozenMatch.settled_result_version = 0;
    unfrozenMatch.result_source = null;
    unfrozenMatch.recheck_at = null;
    unfrozenMatch.recheck_status = null;
    unfrozenMatch.finish_first_seen_at = seenAt;
    unfrozenMatch.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    await unfrozenRepo.matches.insert(unfrozenMatch);

    const adminMatch = makeMatch("00000000-0000-4000-8000-000000000383", seenAt);
    adminMatch.match_status = "finished";
    adminMatch.settlement_status = "waiting";
    adminMatch.regular_home_score = 2;
    adminMatch.regular_away_score = 1;
    adminMatch.result_version = 1;
    adminMatch.settled_result_version = 0;
    adminMatch.result_source = "admin";
    adminMatch.recheck_at = null;
    adminMatch.recheck_status = null;
    adminMatch.finish_first_seen_at = seenAt;
    adminMatch.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 0,
      seen_at: new Date(seenAt.getTime()),
    };
    await unfrozenRepo.matches.insert(adminMatch);

    const notFrozenResult = await pollDueMatches({
      repo: unfrozenRepo,
      freeze: noopFreeze,
      observe: async () => freezeObservation(),
      serverNow: NOW,
    });
    expect(notFrozenResult).toMatchObject({
      bucket: "ran",
      due: 2,
      polled: 2,
      frozen: 0,
      errors: [],
    });
  });
});

describe("pollDueMatches BSD 兜底消费 needs_bsd_fallback", () => {
  const FIVE_MINUTES_MS = 5 * 60_000;

  function fallbackFinished(home = 1, away = 0) {
    return {
      live_phase: MatchLivePhase.Ft,
      match_status: "finished" as const,
      provider: "bsd",
      regular_home_score: home,
      regular_away_score: away,
      primary_failure: null,
      fallback_source: true,
    };
  }

  it("主源 not_found 时调用兜底并用 bsd 建立首次完赛快照", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000381",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    const observeFallback = vi.fn(async () => fallbackFinished());

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(observeFallback).toHaveBeenCalledTimes(1);
    expect(observeFallback).toHaveBeenCalledWith(expect.objectContaining({ match_id: due.match_id }));
    expect(result.errors).toEqual([]);
    const stored = await repo.matches.findById(due.match_id);
    expect(stored?.finish_first_snapshot).toMatchObject({
      provider: "bsd",
      home_score: 1,
      away_score: 0,
    });
    expect(stored?.next_poll_at).toEqual(new Date(NOW.getTime() + FIVE_MINUTES_MS));
  });

  it("五类主源失败都会触发兜底查询", async () => {
    const failures = ["missing_score", "http_error", "rate_limited", "unknown_status", "not_found"] as const;
    for (const failure of failures) {
      const repo = new InMemoryRepository();
      const due = makeMatch(
        `00000000-0000-4000-8000-00000000039${failures.indexOf(failure)}`,
        new Date(NOW.getTime() - 60_000),
      );
      await repo.matches.insert(due);
      const observeFallback = vi.fn(async () => null);

      const result = await pollDueMatches({
        repo,
        freeze: noopFreeze,
        observe: async () => ({ primary_failure: failure }),
        observeFallback,
        serverNow: NOW,
      });

      expect(observeFallback, failure).toHaveBeenCalledTimes(1);
      expect(result.errors, failure).toEqual([]);
    }
  });

  it("主源正常时不调用兜底观察", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000397",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    const observeFallback = vi.fn(async () => fallbackFinished());

    await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => IN_PLAY,
      observeFallback,
      serverNow: NOW,
    });

    expect(observeFallback).not.toHaveBeenCalled();
    expect((await repo.matches.findById(due.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
  });

  it("兜底返回 null 时保留首次 change、不写 regular_* 且不抛错", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000398",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    const observeFallback = vi.fn(async () => null);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(result.errors).toEqual([]);
    expect(observeFallback).toHaveBeenCalledTimes(1);
    const stored = await repo.matches.findById(due.match_id);
    expect(stored).toEqual({ ...due, last_request_at: NOW, updated_at: NOW });
    expect(stored?.regular_home_score).toBe(2);
    expect(stored?.regular_away_score).toBe(1);
  });
});

describe("pollDueMatches 手动模式 P0-1 自动降级备源", () => {
  const THREE_MINUTES_MS = 3 * 60_000;

  function makeManualDue(matchId: string): Match {
    const due = makeMatch(matchId, new Date(NOW.getTime() - 60_000));
    due.control_mode = "manual";
    due.match_status = "scheduled";
    due.settlement_status = "pending";
    due.regular_home_score = null;
    due.regular_away_score = null;
    due.result_version = 0;
    due.settled_result_version = 0;
    due.result_source = null;
    due.finish_detected_at = null;
    due.settled_at = null;
    return due;
  }

  it("主源失败后调用 observeFallback 并写入 BSD 观测快照", async () => {
    const repo = new InMemoryRepository();
    const due = makeManualDue("00000000-0000-4000-8000-000000000701");
    await repo.matches.insert(due);
    const observeFallback = vi.fn(async () => ({
      provider: "bsd",
      status_code: "FT",
      match_status: "finished" as const,
      regular_home_score: 3,
      regular_away_score: 1,
      primary_failure: null,
      fallback_source: true,
    }));

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(result.errors).toEqual([]);
    expect(observeFallback).toHaveBeenCalledTimes(1);
    expect(result.updated).toBe(1);
    const stored = (await repo.matches.findById(due.match_id))!;
    expect(stored.match_status).toBe("scheduled");
    expect(stored.next_poll_at).toEqual(new Date(NOW.getTime() + THREE_MINUTES_MS));
    expect(stored.last_polled_at).toEqual(NOW);
    expect(stored.provider_last_observed).toMatchObject({
      provider: "bsd",
      raw_status: "FT",
      regular_home_score: 3,
      regular_away_score: 1,
    });
  });

  it("主备源均失败（备源返回 null）仍推进 next_poll_at 与退避计数", async () => {
    const repo = new InMemoryRepository();
    const due = makeManualDue("00000000-0000-4000-8000-000000000702");
    await repo.matches.insert(due);
    const observeFallback = vi.fn(async () => null);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(result.errors).toEqual([]);
    expect(observeFallback).toHaveBeenCalledTimes(1);
    const stored = (await repo.matches.findById(due.match_id))!;
    expect(stored.next_poll_at).toEqual(new Date(NOW.getTime() + THREE_MINUTES_MS));
    expect(stored.manual_poll_unchanged_count).toBe(1);
    expect(stored.provider_last_observed).toBeUndefined();
  });

  it("备源查询抛异常时记录错误但仍推进 next_poll_at 与退避计数", async () => {
    const repo = new InMemoryRepository();
    const due = makeManualDue("00000000-0000-4000-8000-000000000704");
    await repo.matches.insert(due);
    const observeFallback = vi.fn(async () => {
      throw new Error("bsd timeout");
    });

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(observeFallback).toHaveBeenCalledTimes(1);
    expect(result.errors).toHaveLength(1);
    const stored = (await repo.matches.findById(due.match_id))!;
    expect(stored.next_poll_at).toEqual(new Date(NOW.getTime() + THREE_MINUTES_MS));
    expect(stored.manual_poll_unchanged_count).toBe(1);
    expect(stored.provider_last_observed).toBeUndefined();
  });

  it("未配置 observeFallback 时手动模式也构造兜底失败观测推进调度", async () => {
    const repo = new InMemoryRepository();
    const due = makeManualDue("00000000-0000-4000-8000-000000000703");
    await repo.matches.insert(due);

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      serverNow: NOW,
    });

    expect(result.errors).toEqual([]);
    const stored = (await repo.matches.findById(due.match_id))!;
    expect(stored.next_poll_at).toEqual(new Date(NOW.getTime() + THREE_MINUTES_MS));
    expect(stored.manual_poll_unchanged_count).toBe(1);
  });
});

describe("pollDueMatches SportAPI AET/PEN 保护", () => {
  const FIVE_MINUTES_MS = 5 * 60_000;

  function sportApiObservation(
    statusCode: "AET" | "PEN" | "FT",
    home: number,
    away: number,
  ) {
    return {
      provider: "sportapi",
      status_code: statusCode,
      live_phase: statusCode === "FT" ? MatchLivePhase.Ft : MatchLivePhase.Aet,
      regular_home_score: home,
      regular_away_score: away,
    };
  }

  it("连续两次 sp AET 且无常规比分时不写 regular_* / result_version", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000601",
      new Date(NOW.getTime() - 60_000),
    );
    due.regular_home_score = null;
    due.regular_away_score = null;
    due.result_version = 1;
    await repo.matches.insert(due);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match }) => match);

    for (let round = 0; round < 2; round += 1) {
      await pollDueMatches({
        repo,
        freeze,
        observe: async () => sportApiObservation("AET", 3, 2),
        serverNow: NOW,
      });
      const stored = await repo.matches.findById(due.match_id);
      expect(stored?.regular_home_score).toBeNull();
      expect(stored?.regular_away_score).toBeNull();
      expect(stored?.result_version).toBe(1);
    }
    expect(freeze).not.toHaveBeenCalled();
  });

  it("BSD AET 且常规比分缺失时不采纳总分，并落 ProviderResultPending 异常", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000603",
      new Date(NOW.getTime() - 60_000),
    );
    due.regular_home_score = null;
    due.regular_away_score = null;
    due.result_version = 0;
    due.settled_result_version = 0;
    due.result_source = null;
    due.finish_detected_at = null;
    due.settled_at = null;
    due.settlement_status = "pending";
    due.match_status = "live";
    await repo.matches.insert(due);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match }) => match);

    await pollDueMatches({
      repo,
      freeze,
      observe: async () => ({
        provider: "bsd",
        status_code: "AET",
        live_phase: MatchLivePhase.Aet,
        regular_home_score: null,
        regular_away_score: null,
      }),
      serverNow: NOW,
    });

    const stored = await repo.matches.findById(due.match_id);
    expect(stored?.regular_home_score).toBeNull();
    expect(stored?.regular_away_score).toBeNull();
    expect(freeze).not.toHaveBeenCalled();
    expect(await repo.anomalies.findByKey(`${due.match_id}:${AnomalyType.ProviderResultPending}`))
      .toMatchObject({
        status: AnomalyStatus.Open,
        blocking: false,
        details: { reason: "bsd_extra_time_score_not_regular" },
      });
  });

  it("已有常规比分 2:2 时 sp AET 3:2 冻结仍保留 2:2", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000602",
      new Date(NOW.getTime() - 60_000),
    );
    due.regular_home_score = 2;
    due.regular_away_score = 2;
    due.result_version = 1;
    await repo.matches.insert(due);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match }) => match);

    await pollDueMatches({
      repo,
      freeze,
      observe: async () => sportApiObservation("AET", 3, 2),
      serverNow: NOW,
    });
    const firstStored = await repo.matches.findById(due.match_id);
    expect(firstStored?.finish_first_snapshot?.home_score).toBe(2);
    expect(firstStored?.finish_first_snapshot?.away_score).toBe(2);
    expect(freeze).not.toHaveBeenCalled();

    const later = new Date(NOW.getTime() + FIVE_MINUTES_MS);
    await pollDueMatches({
      repo,
      freeze,
      observe: async () => sportApiObservation("AET", 3, 2),
      serverNow: later,
    });

    expect(freeze).toHaveBeenCalledTimes(1);
    expect(freeze.mock.calls[0]?.[0].snapshot).toMatchObject({
      provider: "sportapi",
      home_score: 2,
      away_score: 2,
    });
    const stored = await repo.matches.findById(due.match_id);
    expect(stored?.regular_home_score).toBe(2);
    expect(stored?.regular_away_score).toBe(2);
  });

  it("sp 普通 FT 观察不受影响", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000603",
      new Date(NOW.getTime() - 60_000),
    );
    due.match_status = "live";
    due.regular_home_score = 0;
    due.regular_away_score = 0;
    due.finish_first_seen_at = null;
    due.finish_first_snapshot = null;
    await repo.matches.insert(due);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match }) => match);

    await pollDueMatches({
      repo,
      freeze,
      observe: async () => sportApiObservation("FT", 4, 2),
      serverNow: NOW,
    });

    const stored = await repo.matches.findById(due.match_id);
    expect(stored?.finish_first_snapshot).toMatchObject({
      provider: "sportapi",
      home_score: 4,
      away_score: 2,
    });
    expect(stored?.regular_home_score).toBe(0);
    expect(stored?.regular_away_score).toBe(0);
    expect(freeze).not.toHaveBeenCalled();
  });

  it("sp 观测携带 live_phase=pen_ft 时同样触发 90 分钟比分保护 (CR-V03-10)", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch("00000000-0000-4000-8000-000000000604", new Date(NOW.getTime() - 60_000));
    due.regular_home_score = 1;
    due.regular_away_score = 1;
    await repo.matches.insert(due);

    await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({
        provider: "sportapi",
        live_phase: MatchLivePhase.PenFt,
        regular_home_score: 5,
        regular_away_score: 4,
      }),
      serverNow: NOW,
    });
    expect((await repo.matches.findById(due.match_id))?.finish_first_snapshot).toMatchObject({
      provider: "sportapi",
      home_score: 1,
      away_score: 1,
    });

    const repo2 = new InMemoryRepository();
    const noScore = makeMatch("00000000-0000-4000-8000-000000000605", new Date(NOW.getTime() - 60_000));
    noScore.regular_home_score = null;
    noScore.regular_away_score = null;
    noScore.result_version = 0;
    noScore.settled_result_version = 0;
    noScore.result_source = null;
    await repo2.matches.insert(noScore);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match }) => match);

    await pollDueMatches({
      repo: repo2,
      freeze,
      observe: async () => ({
        provider: "sportapi",
        live_phase: MatchLivePhase.PenFt,
        regular_home_score: 5,
        regular_away_score: 4,
      }),
      serverNow: NOW,
    });
    expect(freeze).not.toHaveBeenCalled();
    expect((await repo2.matches.findById(noScore.match_id))?.finish_first_snapshot).toBeUndefined();
  });
});

describe("runScheduledJobs 完赛冻结保留加时与点球", () => {
  it("真实 ProviderResultSyncService 冻结后 regular 仍为 1:1 且写入 PEN 点球", async () => {
    const repo = new InMemoryRepository();
    const seenAt = new Date(NOW.getTime() - 6 * 60_000);
    const match = makeMatch(
      "00000000-0000-4000-8000-000000000390",
      new Date(NOW.getTime() - 60_000),
    );
    match.match_status = "scheduled";
    match.settlement_status = "pending";
    match.regular_home_score = null;
    match.regular_away_score = null;
    match.extra_home_score = null;
    match.extra_away_score = null;
    match.penalty_home_score = null;
    match.penalty_away_score = null;
    match.result_version = 0;
    match.settled_result_version = 0;
    match.result_source = null;
    match.finish_first_seen_at = seenAt;
    match.finish_first_snapshot = {
      provider: "5dollar",
      home_score: 1,
      away_score: 1,
      seen_at: new Date(seenAt.getTime()),
    };
    match.recheck_at = new Date(NOW.getTime() + 60 * 60_000);
    match.recheck_status = "pending";
    await repo.matches.insert(match);
    const mapping: MatchProviderMapping = {
      schema_version: 1,
      match_id: match.match_id,
      provider: "5dollar",
      provider_match_id: "1100001",
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matchProviderMappings.insert(mapping);

    const fixture: ApiFootballFixture = {
      ...makeApiFixture({
        fixtureId: 1100001,
        statusShort: "PEN",
        fulltimeHome: 1,
        fulltimeAway: 1,
        extratimeHome: 1,
        extratimeAway: 1,
        penaltyHome: 4,
        penaltyAway: 3,
      }),
      provider: "5dollar",
      league: { id: "4160026622", season: "2026", round: "01" },
    };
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

    const result = await runScheduledJobs({ runtime, serverNow: NOW, mode: "realtime" });

    expect(result.errors).toEqual([]);
    expect(result.providerData.due_match_poll).toMatchObject({
      bucket: "ran",
      due: 1,
      updated: 1,
    });
    const stored = await repo.matches.findById(match.match_id);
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
    const latest = await repo.matchResults.findLatestByMatch(match.match_id);
    expect(latest).toMatchObject({
      regular_home_score: 1,
      regular_away_score: 1,
      provider_status: "PEN",
    });
  });
});

describe("pollDueMatches recheck 每轮比赛日配额", () => {
  function recheckSources() {
    return {
      primary: {
        provider: "5dollar",
        match_status: "finished" as const,
        regular_home_score: 2,
        regular_away_score: 1,
        raw: {},
      },
      secondary: null,
    };
  }

  it("按 recheck_at 升序只取前 3 个比赛日，其余场次保持原样", async () => {
    const repo = new InMemoryRepository();
    const days = [
      { id: "00000000-0000-4000-8000-000000000801", kickoff: "2026-08-01", recheck: 1 },
      { id: "00000000-0000-4000-8000-000000000802", kickoff: "2026-08-02", recheck: 2 },
      { id: "00000000-0000-4000-8000-000000000803", kickoff: "2026-08-03", recheck: 3 },
      { id: "00000000-0000-4000-8000-000000000804", kickoff: "2026-08-04", recheck: 5 },
    ];
    const matches = days.map((entry) => {
      const match = makeMatch(entry.id, new Date(NOW.getTime() - 60_000));
      match.kickoff_at = new Date(`${entry.kickoff}T06:00:00.000Z`);
      match.recheck_at = new Date(NOW.getTime() - entry.recheck * 60_000);
      return match;
    });
    for (const match of matches) await repo.matches.insert(match);
    const observed: string[] = [];
    const recheckObserve = vi.fn(async (match: Match) => {
      observed.push(match.match_id);
      return recheckSources();
    });

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: vi.fn(async () => IN_PLAY),
      serverNow: NOW,
      oneHourRecheck: { repo, observe: recheckObserve },
    });

    expect(result.recheck).toMatchObject({ checked: 3, passed: 3, changed: 0, errors: [] });
    expect(observed).toEqual([
      "00000000-0000-4000-8000-000000000802",
      "00000000-0000-4000-8000-000000000803",
      "00000000-0000-4000-8000-000000000804",
    ]);
    const skipped = await repo.matches.findById("00000000-0000-4000-8000-000000000801");
    expect(skipped).toEqual(matches[0]);
  });
});

describe("pollDueMatches tick 预算与优先级", () => {
  it("超过 45s deadline 时剩余比赛 defer，不抛错且不写库", async () => {
    const repo = new InMemoryRepository();
    const first = makeMatch("00000000-0000-4000-8000-000000000901", new Date(NOW.getTime() - 60_000));
    const second = makeMatch("00000000-0000-4000-8000-000000000902", new Date(NOW.getTime() - 60_000));
    first.match_status = "live";
    second.match_status = "live";
    await repo.matches.insert(first);
    await repo.matches.insert(second);
    const observed: string[] = [];
    const observe = vi.fn(async (match: Match) => {
      observed.push(match.match_id);
      return IN_PLAY;
    });
    const log = vi.fn();
    let clockCall = 0;
    const clockMs = () => {
      clockCall += 1;
      // deadline 计算 -> 0；第一场检查 -> 1s；第二场检查 -> 已超 45s。
      if (clockCall === 1) return 0;
      if (clockCall === 2) return 1_000;
      return 45_001;
    };

    const result = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
      log,
      tickBudgetMs: 45_000,
      clockMs,
    });

    expect(result).toMatchObject({
      bucket: "ran",
      due: 2,
      polled: 1,
      updated: 1,
      deferred: 1,
      errors: [],
    });
    expect(observed).toEqual(["00000000-0000-4000-8000-000000000901"]);
    expect(await repo.matches.findById(second.match_id)).toEqual(second);
    expect(log).toHaveBeenCalledWith({
      event: "due_match_poll_deferred_by_deadline",
      match_id: second.match_id,
      deadline_ms: 45_000,
    });
  });

  it("直播场次排在 oneHourRecheck 复查场次之前", async () => {
    const repo = new InMemoryRepository();
    const recheckMatch = makeMatch(
      "00000000-0000-4000-8000-000000000911",
      new Date(NOW.getTime() - 60_000),
    );
    recheckMatch.recheck_at = new Date(NOW.getTime() - 60_000);
    const liveMatch = makeMatch(
      "00000000-0000-4000-8000-000000000912",
      new Date(NOW.getTime() - 60_000),
    );
    liveMatch.match_status = "live";
    liveMatch.recheck_at = null;
    // 故意先插入复查场次，验证排序而不是插入顺序。
    await repo.matches.insert(recheckMatch);
    await repo.matches.insert(liveMatch);
    const order: string[] = [];
    const observe = vi.fn(async (match: Match) => {
      order.push(match.match_id);
      return IN_PLAY;
    });
    const recheckObserve = vi.fn(async (match: Match) => {
      order.push(match.match_id);
      return {
        primary: {
          provider: "5dollar",
          match_status: "finished" as const,
          regular_home_score: 2,
          regular_away_score: 1,
          raw: {},
        },
        secondary: null,
      };
    });

    await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe,
      serverNow: NOW,
      oneHourRecheck: { repo, observe: recheckObserve },
    });

    expect(order).toEqual([liveMatch.match_id, recheckMatch.match_id]);
  });
});

describe("due match poll collected receipts (14.3)", () => {
  function receipt(attemptId: string): CollectorReceipt {
    return { request_id: "req-1", attempt_id: attemptId, job: "fixtures" };
  }

  /** 采集事务内需要 transactionQuery，才能把业务写入与 applied 放进同一事务。 */
  function withCollectedTransaction(repo: InMemoryRepository): InMemoryRepository {
    // 用原型链保留 jobLocks/matches 等 getter，只覆写事务入口。
    const wrapper = Object.create(repo) as InMemoryRepository;
    wrapper.withTransaction = ((fn: (tx: InMemoryRepository) => Promise<unknown>) =>
      repo.withTransaction(async (tx) => {
        const txWrapper = Object.create(tx) as InMemoryRepository & { transactionQuery: () => unknown };
        txWrapper.transactionQuery = () => async () => ({ rows: [] });
        return fn(txWrapper);
      })) as InMemoryRepository["withTransaction"];
    return wrapper;
  }

  function fakeLedger(accepted: string): CollectorLedger {
    return {
      applyCollectedResult: async (
        _tx: unknown,
        input: { attemptId: string },
        applyBusinessFn?: () => Promise<void>,
      ) => {
        if (input.attemptId !== accepted) return "expired";
        await applyBusinessFn?.();
        return "applied";
      },
    } as unknown as CollectorLedger;
  }

  it("有效回执在同一事务内写比赛", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000321", new Date(NOW.getTime() - 60_000));
    await repo.matches.insert(match);
    const observed: MatchPollObservation = { ...IN_PLAY, raw: { collector_receipt: receipt("attempt-ok") } };
    installCollectedResultLedger(fakeLedger("attempt-ok"));
    try {
      const result = await pollDueMatches({
        repo: withCollectedTransaction(repo),
        freeze: noopFreeze,
        observe: async () => observed,
        serverNow: NOW,
      });
      expect(result.updated).toBe(1);
      expect(result.errors).toEqual([]);
      expect((await repo.matches.findById(match.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("过期回执不修改比赛文档", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000322", new Date(NOW.getTime() - 60_000));
    await repo.matches.insert(match);
    const observed: MatchPollObservation = { ...IN_PLAY, raw: { collector_receipt: receipt("attempt-replaced") } };
    installCollectedResultLedger(fakeLedger("attempt-ok"));
    try {
      const result = await pollDueMatches({
        repo: withCollectedTransaction(repo),
        freeze: noopFreeze,
        observe: async () => observed,
        serverNow: NOW,
      });
      expect(result.updated).toBe(0);
      expect(result.errors).toEqual([]);
      const stored = await repo.matches.findById(match.match_id);
      expect(stored?.next_poll_at).toEqual(match.next_poll_at);
      expect(stored?.updated_at).toEqual(match.updated_at);
    } finally {
      installCollectedResultLedger(null);
    }
  });
});

describe("R4-01 / R4-02 due match poll 事务与观测边界", () => {
  it("[R4-02] observe 与 observeFallback 均在 repo.withTransaction 外执行，并把 BSD 异常落入同一事务", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch("00000000-0000-4000-8000-000000000951", new Date(NOW.getTime() - 60_000));
    due.regular_home_score = null;
    due.regular_away_score = null;
    due.result_version = 0;
    due.settled_result_version = 0;
    due.settlement_status = "pending";
    due.match_status = "live";
    await repo.matches.insert(due);

    const timeline: string[] = [];
    const trackedRepo = Object.create(repo) as InMemoryRepository;
    trackedRepo.withTransaction = ((fn: (tx: InMemoryRepository) => Promise<unknown>) =>
      repo.withTransaction(async (tx) => {
        timeline.push("tx_enter");
        const txWrapper = Object.create(tx) as InMemoryRepository & { transactionQuery: () => unknown };
        txWrapper.transactionQuery = () => async () => ({ rows: [] });
        try {
          return await fn(txWrapper);
        } finally {
          timeline.push("tx_exit");
        }
      })) as InMemoryRepository["withTransaction"];

    await pollDueMatches({
      repo: trackedRepo,
      freeze: noopFreeze,
      observe: async () => {
        timeline.push("observe");
        return { primary_failure: "http_error", fallback_source: false };
      },
      observeFallback: async () => {
        timeline.push("observeFallback");
        return {
          provider: "bsd",
          status_code: "AET",
          live_phase: MatchLivePhase.Aet,
          regular_home_score: null,
          regular_away_score: null,
          primary_failure: null,
          fallback_source: true,
        };
      },
      serverNow: NOW,
    });

    const firstTx = timeline.indexOf("tx_enter");
    expect(timeline.indexOf("observe")).toBeGreaterThan(-1);
    expect(timeline.indexOf("observeFallback")).toBeGreaterThan(timeline.indexOf("observe"));
    expect(timeline.indexOf("observeFallback")).toBeLessThan(firstTx);
    expect(await repo.anomalies.findByKey(`${due.match_id}:${AnomalyType.ProviderResultPending}`)).toMatchObject({
      status: AnomalyStatus.Open,
      details: { reason: "bsd_extra_time_score_not_regular" },
    });
  });

  it("[R4-01] 同日 3 场到期共享同一回执全部更新，非到期比赛不入清单且不被改写", async () => {
    const repo = new InMemoryRepository();
    const m1 = makeMatch("00000000-0000-4000-8000-000000000961", new Date(NOW.getTime() - 60_000));
    const m2 = makeMatch("00000000-0000-4000-8000-000000000962", new Date(NOW.getTime() - 60_000));
    const m3 = makeMatch("00000000-0000-4000-8000-000000000963", new Date(NOW.getTime() - 60_000));
    const notDue = makeMatch("00000000-0000-4000-8000-000000000964", new Date(NOW.getTime() + 600_000));
    for (const m of [m1, m2, m3, notDue]) await repo.matches.insert(m);

    const registeredManifests: Array<{ requestId: string; targets: string[] }> = [];
    const itemOutcomes = new Map<string, string>();
    const ledger = {
      registerConsumptionManifest: vi.fn(async (input: { requestId: string; items: Array<{ target_id: string }> }) => {
        registeredManifests.push({
          requestId: input.requestId,
          targets: input.items.map((item) => item.target_id),
        });
        const statuses = new Map<string, "pending" | "applied" | "skipped">();
        for (const item of input.items) {
          statuses.set(item.target_id, (itemOutcomes.get(item.target_id) as "applied" | "skipped") ?? "pending");
        }
        return { status: "collected" as const, items: input.items, itemStatuses: statuses, observedAt: NOW };
      }),
      applyCollectedItemsTransaction: vi.fn(async (
        _tx: unknown,
        input: { receipts: Array<{ requestId: string; attemptId: string; targetId: string }> },
        fn: (v: Map<string, { status: "collected"; observedAt: Date }>) => Promise<Map<string, { status: string }>>,
      ) => {
        const key = `${input.receipts[0]!.requestId}|${input.receipts[0]!.attemptId}`;
        const validated = new Map([[key, { status: "collected" as const, observedAt: NOW }]]);
        const outcomes = await fn(validated);
        const out = outcomes.get(key);
        if (out !== undefined) itemOutcomes.set(input.receipts[0]!.targetId, out.status);
        return new Map([[key, "collected" as const]]);
      }),
      completeEmptyCollectedResult: vi.fn(async () => "applied" as const),
      expireCollectedResult: vi.fn(async () => true),
    } as unknown as CollectorLedger;

    const sharedTxRepo = Object.create(repo) as InMemoryRepository;
    sharedTxRepo.withTransaction = ((fn: (tx: InMemoryRepository) => Promise<unknown>) =>
      repo.withTransaction(async (tx) => {
        const txWrapper = Object.create(tx) as InMemoryRepository & { transactionQuery: () => unknown };
        txWrapper.transactionQuery = () => async () => ({ rows: [] });
        return fn(txWrapper);
      })) as InMemoryRepository["withTransaction"];

    const sharedReceipt: CollectorReceipt = { request_id: "req-day-1", attempt_id: "att-day-1", job: "fixtures" };
    installCollectedResultLedger(ledger);
    try {
      const result = await pollDueMatches({
        repo: sharedTxRepo,
        freeze: noopFreeze,
        observe: async () => ({ ...IN_PLAY, raw: { collector_receipt: sharedReceipt } }),
        serverNow: NOW,
      });
      expect(result.due).toBe(3);
      expect(result.updated).toBe(3);
      expect(registeredManifests).toEqual([
        {
          requestId: "req-day-1",
          targets: [m1.match_id, m2.match_id, m3.match_id],
        },
      ]);
      expect(registeredManifests[0]!.targets).not.toContain(notDue.match_id);
      for (const m of [m1, m2, m3]) {
        expect((await repo.matches.findById(m.match_id))?.next_poll_at).toEqual(NEXT_POLL_AT);
        expect(itemOutcomes.get(m.match_id)).toBe("applied");
      }
      expect((await repo.matches.findById(notDue.match_id))?.next_poll_at).toEqual(notDue.next_poll_at);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R4-01] 合法空响应完成零行消费，不刷新比赛观测时间戳", async () => {
    const repo = new InMemoryRepository();
    const m1 = makeMatch("00000000-0000-4000-8000-000000000971", new Date(NOW.getTime() - 60_000));
    await repo.matches.insert(m1);
    const before = structuredClone(await repo.matches.findById(m1.match_id));
    const completeEmpty = vi.fn(async () => "applied" as const);
    const applyItems = vi.fn();
    const ledger = {
      registerConsumptionManifest: vi.fn(),
      applyCollectedItemsTransaction: applyItems,
      completeEmptyCollectedResult: completeEmpty,
    } as unknown as CollectorLedger;
    const sharedTxRepo = Object.create(repo) as InMemoryRepository;
    sharedTxRepo.withTransaction = ((fn: (tx: InMemoryRepository) => Promise<unknown>) =>
      repo.withTransaction(async (tx) => {
        const txWrapper = Object.create(tx) as InMemoryRepository & { transactionQuery: () => unknown };
        txWrapper.transactionQuery = () => async () => ({ rows: [] });
        return fn(txWrapper);
      })) as InMemoryRepository["withTransaction"];
    installCollectedResultLedger(ledger);
    try {
      await pollDueMatches({
        repo: sharedTxRepo,
        freeze: noopFreeze,
        observe: async () => attachObservedReceiptMeta(
          { primary_failure: "not_found" as const, provider: null, fallback_source: false },
          { receipt: { request_id: "req-empty-1", attempt_id: "att-empty-1", job: "fixtures" }, empty_payload: true },
        ),
        serverNow: NOW,
      });
      expect(completeEmpty).toHaveBeenCalledWith("req-empty-1", "att-empty-1", "due_match_poll", NOW);
      expect(applyItems).not.toHaveBeenCalled();
      expect(await repo.matches.findById(m1.match_id)).toEqual(before);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R5-02] 三个独立查询组按组即时消费提交，第一组先提交再启动第二组（2s / 13s / 13s 均成功）", async () => {
    const repo = new InMemoryRepository();
    const m1 = makeMatch("00000000-0000-4000-8000-000000000981", new Date(NOW.getTime() - 60_000));
    m1.league_id = "premier_league";
    const m2 = makeMatch("00000000-0000-4000-8000-000000000982", new Date(NOW.getTime() - 60_000));
    m2.league_id = "la_liga";
    const m3 = makeMatch("00000000-0000-4000-8000-000000000983", new Date(NOW.getTime() - 60_000));
    m3.league_id = "serie_a";
    for (const m of [m1, m2, m3]) await repo.matches.insert(m);

    let nowMs = 0;
    const timeline: string[] = [];
    const origUpdate = repo.matches.update.bind(repo.matches);
    const wrappedRepo = withPollTransaction(repo, {
      jobLocks: repo.jobLocks,
      matches: {
        ...repo.matches,
        update: async (match: Match) => {
          timeline.push(`commit:${match.league_id}@${nowMs}`);
          await origUpdate(match);
        },
        ...(repo.matches.patchFields === undefined
          ? {}
          : {
              patchFields: async (id: string, fields: Partial<Match>) => {
                const found = await repo.matches.findById(id);
                timeline.push(`commit:${found?.league_id ?? id}@${nowMs}`);
                await repo.matches.patchFields!(id, fields);
              },
            }),
      },
    });

    const durationsByLeague: Record<string, number> = {
      premier_league: 2_000,
      la_liga: 13_000,
      serie_a: 13_000,
    };

    const res = await pollDueMatches({
      repo: wrappedRepo,
      freeze: noopFreeze,
      observe: async (match) => {
        timeline.push(`observe:${match.league_id}@${nowMs}`);
        nowMs += durationsByLeague[match.league_id] ?? 0;
        return IN_PLAY;
      },
      serverNow: NOW,
      tickBudgetMs: 45_000,
      clockMs: () => nowMs,
    });

    expect(res).toMatchObject({ bucket: "ran", due: 3, polled: 3, updated: 3, deferred: 0, errors: [] });
    expect(timeline).toEqual([
      "observe:premier_league@0",
      "commit:premier_league@2000",
      "observe:la_liga@2000",
      "commit:la_liga@15000",
      "observe:serie_a@15000",
      "commit:serie_a@28000",
    ]);
  });

  it("[R6-02] 多备源逐级查找仅对未命中场次请求下一备源，次源失败不影响首源已命中场次", async () => {
    const repo = new InMemoryRepository();
    const mA = makeMatch("00000000-0000-4000-8000-000000000991", new Date(NOW.getTime() - 100 * 60_000));
    const mB = makeMatch("00000000-0000-4000-8000-000000000992", new Date(NOW.getTime() - 100 * 60_000));
    mA.match_status = "live" as Match["match_status"];
    mB.match_status = "live" as Match["match_status"];
    await repo.matches.insert(mA);
    await repo.matches.insert(mB);

    const calledBySource: Record<string, string[]> = { bsd: [], sp: [] };
    const observeFallback = Object.assign(
      async () => null,
      {
        listFallbackSources: () => ["bsd", "sp"] as const,
        observeFromSource: async (sourceId: "bsd" | "sp", match: Match) => {
          calledBySource[sourceId]!.push(match.match_id);
          if (sourceId === "bsd") {
            if (match.match_id === mA.match_id) {
              return {
                sourceId,
                fixtures: [],
                observation: {
                  match_status: "finished" as Match["match_status"],
                  provider: "bsd",
                  regular_home_score: 2,
                  regular_away_score: 1,
                  fallback_source: true,
                },
                hit: true,
                emptyPayload: false,
              };
            }
            return {
              sourceId,
              fixtures: [],
              observation: null,
              hit: false,
              emptyPayload: false,
            };
          }
          throw new Error("sp upstream timeout");
        },
      },
    );

    const res = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(res.errors).toEqual([]);
    expect(calledBySource.bsd).toEqual([mA.match_id, mB.match_id]);
    expect(calledBySource.sp).toEqual([mB.match_id]);

    const afterA = (await repo.matches.findById(mA.match_id))!;
    const afterB = (await repo.matches.findById(mB.match_id))!;
    expect(afterA.finish_first_snapshot?.provider).toBe("bsd");
    expect(afterA.finish_first_snapshot?.home_score).toBe(2);
    expect(afterA.finish_first_snapshot?.away_score).toBe(1);
    expect(afterB.finish_first_snapshot).toBeUndefined();
    expect(afterB.next_poll_at!.getTime()).toBeLessThanOrEqual(NOW.getTime());
  });

  it("T06 (due_match_poll 固定时钟多轮): 过期 fa_cup 场次首轮推进 next_poll_at、次轮不再重复到期、终局只冻结一次", async () => {
    const repo = new InMemoryRepository();
    const cupMatch: Match = {
      ...makeMatch("00000000-0000-4000-8000-000000000901", new Date(NOW.getTime() - 30_000)),
      league_id: "fa_cup",
      season_id: "2026_2027",
      kickoff_at: new Date(NOW.getTime()),
      next_poll_at: new Date(NOW.getTime() - 30_000),
      match_status: "scheduled",
      settlement_status: "pending",
      result_version: 0,
      settled_result_version: 0,
    };
    await repo.matches.insert(cupMatch);

    let phase: "ns" | "ft" = "ns";
    let freezeCount = 0;
    const observe = vi.fn(async (): Promise<MatchPollObservation> => {
      if (phase === "ns") {
        return {
          live_phase: MatchLivePhase.PreMatch,
          status_code: "NS",
          match_status: "scheduled",
          provider: "bsd",
        };
      }
      return {
        live_phase: MatchLivePhase.Ft,
        status_code: "FT",
        match_status: "finished",
        provider: "bsd",
        regular_home_score: 2,
        regular_away_score: 1,
      };
    });
    const freeze: MatchPollFreeze = async ({ match, snapshot, now }) => {
      freezeCount += 1;
      const frozenMatch: Match = {
        ...match,
        match_status: "finished",
        regular_home_score: snapshot.home_score,
        regular_away_score: snapshot.away_score,
        result_version: match.result_version + 1,
        result_source: "provider",
        updated_at: now,
      };
      await repo.matches.update(frozenMatch);
      return frozenMatch;
    };

    // Round 1 (T0): 推进 next_poll_at 到 T0+60s，不反复滞留过期队列
    const r1 = await pollDueMatches({ repo, freeze, observe, serverNow: NOW });
    expect(r1.errors).toEqual([]);
    expect(r1.due).toBe(1);
    expect(r1.updated).toBe(1);
    const afterR1 = (await repo.matches.findById(cupMatch.match_id))!;
    expect(afterR1.next_poll_at!.getTime()).toBeGreaterThan(NOW.getTime());
    expect(afterR1.next_poll_at).toEqual(new Date(NOW.getTime() + 60_000));

    // Round 2 (T0+30s): 未到新 next_poll_at，due 必须为 0
    const r2 = await pollDueMatches({ repo, freeze, observe, serverNow: new Date(NOW.getTime() + 30_000) });
    expect(r2.due).toBe(0);
    expect(observe).toHaveBeenCalledTimes(1);

    // Round 3 (T0+60s): 首见 FT -> 写 finish_first_snapshot 并推迟到 5m+ 确认窗
    phase = "ft";
    const t3 = new Date(NOW.getTime() + 60_000);
    const r3 = await pollDueMatches({ repo, freeze, observe, serverNow: t3 });
    expect(r3.due).toBe(1);
    expect(r3.frozen).toBe(0);
    const afterR3 = (await repo.matches.findById(cupMatch.match_id))!;
    expect(afterR3.finish_first_snapshot).toMatchObject({ provider: "bsd", home_score: 2, away_score: 1 });
    expect(afterR3.next_poll_at!.getTime()).toBeGreaterThan(t3.getTime());

    // Round 4 (after confirm window): 冻结一次后不再重复冻结
    const t4 = afterR3.next_poll_at!;
    const r4 = await pollDueMatches({ repo, freeze, observe, serverNow: t4 });
    expect(r4.frozen).toBe(1);
    expect(freezeCount).toBe(1);
    const afterR4 = (await repo.matches.findById(cupMatch.match_id))!;
    const r5 = await pollDueMatches({ repo, freeze, observe, serverNow: new Date(afterR4.next_poll_at!.getTime() - 1_000) });
    expect(r5.due).toBe(0);
    expect(freezeCount).toBe(1);
  });

  it("备源触发 ProviderBudgetDeferredError 时同源短路并推迟 next_poll_at（不每 60s 空转）", async () => {
    const repo = new InMemoryRepository();
    const m1 = makeMatch("00000000-0000-4000-8000-000000000971", new Date(NOW.getTime() - 60_000));
    const m2 = makeMatch("00000000-0000-4000-8000-000000000972", new Date(NOW.getTime() - 60_000));
    m1.match_status = "finished" as Match["match_status"];
    m2.match_status = "finished" as Match["match_status"];
    await repo.matches.insert(m1);
    await repo.matches.insert(m2);

    const retryAt = new Date(NOW.getTime() + 4 * 60 * 60_000);
    const logs: Array<Record<string, unknown>> = [];
    const fallbackCalls: string[] = [];
    const observeFallback = Object.assign(
      async () => null,
      {
        listFallbackSources: () => ["bsd"] as const,
        observeFromSource: async (_sourceId: "bsd", match: Match) => {
          fallbackCalls.push(match.match_id);
          throw new ProviderBudgetDeferredError("day_limit", retryAt);
        },
      },
    );

    const res = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "not_found" }),
      observeFallback,
      log: (entry) => logs.push(entry),
      serverNow: NOW,
    });

    expect(res.errors).toEqual([]);
    expect(fallbackCalls).toEqual([m1.match_id]);
    expect(logs.filter((entry) => entry.event === "due_match_poll_fallback_observe_failed")).toEqual([
      expect.objectContaining({
        match_id: m1.match_id,
        league_id: m1.league_id,
        source_id: "bsd",
        error_code: "PROVIDER_BUDGET_DENIED",
        reason: "day_limit",
        retry_at: retryAt.toISOString(),
      }),
    ]);

    const expectedBackoff = new Date(NOW.getTime() + 15 * 60_000);
    expect((await repo.matches.findById(m1.match_id))?.next_poll_at).toEqual(expectedBackoff);
    expect((await repo.matches.findById(m2.match_id))?.next_poll_at).toEqual(expectedBackoff);
  });

  it("杯赛无可用备源或备源 miss 时保留主源 budget_retry_at，live/halftime/finished/manual 均推迟 15m", async () => {
    const repo = new InMemoryRepository();
    const dueAt = new Date(NOW.getTime() - 60_000);
    const liveCup = {
      ...makeMatch("00000000-0000-4000-8000-000000000981", dueAt),
      league_id: "coupe_de_france" as Match["league_id"],
      match_status: "live" as Match["match_status"],
      live_phase: MatchLivePhase.SecondHalf,
    };
    const halftimeCup = {
      ...makeMatch("00000000-0000-4000-8000-000000000982", dueAt),
      league_id: "coupe_de_france" as Match["league_id"],
      match_status: "live" as Match["match_status"],
      live_phase: MatchLivePhase.Halftime,
    };
    const finishedCup = {
      ...makeMatch("00000000-0000-4000-8000-000000000983", dueAt),
      league_id: "fa_cup" as Match["league_id"],
      match_status: "finished" as Match["match_status"],
    };
    const manualCup = {
      ...makeMatch("00000000-0000-4000-8000-000000000984", dueAt),
      league_id: "coupe_de_france" as Match["league_id"],
      match_status: "live" as Match["match_status"],
      manual_control_mode: "manual",
    } as Match;
    const missWithFallback = {
      ...makeMatch("00000000-0000-4000-8000-000000000985", dueAt),
      league_id: "premier_league" as Match["league_id"],
      match_status: "live" as Match["match_status"],
    };

    for (const item of [liveCup, halftimeCup, finishedCup, manualCup, missWithFallback]) {
      await repo.matches.insert(item);
    }

    const retryAt = new Date(NOW.getTime() + 3 * 60 * 60_000);
    const observeFallback = Object.assign(
      async () => ({ primary_failure: "not_found" as const, fallback_source: true }),
      {
        listFallbackSources: (leagueId: string) =>
          leagueId === "premier_league" ? (["sp"] as const) : ([] as const),
        observeFromSource: async (sourceId: "sp") => ({
          sourceId,
          fixtures: [],
          observation: null,
          hit: false,
          emptyPayload: true,
        }),
      },
    );

    const res = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({
        primary_failure: "rate_limited",
        budget_retry_at: retryAt,
        budget_reason: "day_limit",
      }),
      observeFallback,
      serverNow: NOW,
    });

    expect(res.errors).toEqual([]);
    const expectedBackoff = new Date(NOW.getTime() + 15 * 60_000);
    for (const id of [
      liveCup.match_id,
      halftimeCup.match_id,
      finishedCup.match_id,
      manualCup.match_id,
      missWithFallback.match_id,
    ]) {
      expect((await repo.matches.findById(id))?.next_poll_at).toEqual(expectedBackoff);
    }
  });

  it("杯赛主源 http_error 且无备源或兜底返回 null 时退避 3m，避免每分钟重复轮询撞熔断", async () => {
    const repo = new InMemoryRepository();
    const dueAt = new Date(NOW.getTime() - 60_000);
    const liveCupNoFallback = {
      ...makeMatch("00000000-0000-4000-8000-000000000991", dueAt),
      league_id: "coupe_de_france" as Match["league_id"],
      match_status: "live" as Match["match_status"],
      live_phase: MatchLivePhase.SecondHalf,
    };
    const liveCupNullFallback = {
      ...makeMatch("00000000-0000-4000-8000-000000000992", dueAt),
      league_id: "fa_cup" as Match["league_id"],
      match_status: "live" as Match["match_status"],
    };
    await repo.matches.insert(liveCupNoFallback);
    await repo.matches.insert(liveCupNullFallback);

    const observeFallback = Object.assign(
      async () => null,
      {
        listFallbackSources: (leagueId: string) =>
          leagueId === "fa_cup" ? (["sp"] as const) : ([] as const),
        observeFromSource: async () => {
          throw new Error("fallback http failed");
        },
      },
    );

    const res = await pollDueMatches({
      repo,
      freeze: noopFreeze,
      observe: async () => ({ primary_failure: "http_error" }),
      observeFallback,
      serverNow: NOW,
    });

    expect(res.errors).toEqual([]);
    const expected3m = new Date(NOW.getTime() + 3 * 60_000);
    expect((await repo.matches.findById(liveCupNoFallback.match_id))?.next_poll_at).toEqual(expected3m);
    expect((await repo.matches.findById(liveCupNullFallback.match_id))?.next_poll_at).toEqual(expected3m);
  });
});
