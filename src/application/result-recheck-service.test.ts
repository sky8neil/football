import { describe, expect, it } from "vitest";
import type { Match, ResultReview } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import {
  applyOneHourRecheck,
  evaluateOneHourRecheck,
  type OneHourRecheckInput,
  type OneHourRecheckPrimary,
} from "./result-recheck-service.js";

const RECHECK_AT = new Date("2026-08-09T01:00:00.000Z");
const DUE = new Date("2026-08-09T01:00:00.000Z");
const FROZEN_AT = new Date("2026-08-09T00:00:00.000Z");

const FROZEN = {
  home: 2,
  away: 1,
  provider: "5dollar",
  frozen_at: FROZEN_AT,
};

function makePrimary(overrides: Partial<OneHourRecheckPrimary> = {}): OneHourRecheckPrimary {
  return {
    provider: "5dollar",
    match_status: "finished",
    regular_home_score: 2,
    regular_away_score: 1,
    raw: { source: "primary" },
    ...overrides,
  };
}

function makeInput(overrides: Partial<OneHourRecheckInput> = {}): OneHourRecheckInput {
  return {
    now: DUE,
    recheck_at: RECHECK_AT,
    frozen: FROZEN,
    primary: makePrimary(),
    secondary: null,
    ...overrides,
  };
}

describe("evaluateOneHourRecheck - 结算后 1 小时复查", () => {
  it("recheck_at 为 null 时返回 not_due", () => {
    expect(evaluateOneHourRecheck(makeInput({ recheck_at: null }))).toEqual({
      action: "not_due",
    });
  });

  it("now 早于 recheck_at 时返回 not_due", () => {
    expect(
      evaluateOneHourRecheck(
        makeInput({ now: new Date(RECHECK_AT.getTime() - 1) }),
      ),
    ).toEqual({ action: "not_due" });
  });

  it("主源完赛且比分与冻结一致时通过，即使 secondary 比分不同", () => {
    expect(
      evaluateOneHourRecheck(
        makeInput({
          now: new Date(RECHECK_AT.getTime() + 60_000),
          secondary: {
            provider: "bsd",
            raw: { source: "secondary", home: 9, away: 9, status: "finished" },
          },
        }),
      ),
    ).toEqual({
      action: "passed",
      recheck_status: "passed",
      next_poll_at: null,
    });
  });

  it("主源比分变化时返回 changed 并记录原始数据", () => {
    const primaryRaw = { source: "primary", home: 3, away: 1 };
    const secondaryRaw = { source: "secondary", home: 2, away: 1 };

    expect(
      evaluateOneHourRecheck(
        makeInput({
          now: new Date(RECHECK_AT.getTime() + 60_000),
          primary: makePrimary({
            regular_home_score: 3,
            regular_away_score: 1,
            raw: primaryRaw,
          }),
          secondary: { provider: "bsd", raw: secondaryRaw },
        }),
      ),
    ).toEqual({
      action: "changed",
      recheck_status: "changed",
      next_poll_at: null,
      review: {
        kind: "one_hour_recheck_changed",
        frozen_score: {
          home: 2,
          away: 1,
          frozen_at: FROZEN_AT,
          provider: "5dollar",
        },
        observed_score: {
          home: 3,
          away: 1,
          status: "finished",
          observed_at: new Date(RECHECK_AT.getTime() + 60_000),
          provider: "5dollar",
        },
        raw_payloads: {
          primary: primaryRaw,
          secondary: secondaryRaw,
        },
      },
    });
  });

  it("主源状态不再是 finished 但比分相同时返回 changed", () => {
    const primaryRaw = { source: "primary", status: "live" };

    expect(
      evaluateOneHourRecheck(
        makeInput({
          primary: makePrimary({ match_status: "live", raw: primaryRaw }),
        }),
      ),
    ).toEqual({
      action: "changed",
      recheck_status: "changed",
      next_poll_at: null,
      review: {
        kind: "one_hour_recheck_changed",
        frozen_score: {
          home: 2,
          away: 1,
          frozen_at: FROZEN_AT,
          provider: "5dollar",
        },
        observed_score: {
          home: 2,
          away: 1,
          status: "live",
          observed_at: DUE,
          provider: "5dollar",
        },
        raw_payloads: {
          primary: primaryRaw,
          secondary: undefined,
        },
      },
    });
  });

  it("主源缺失时返回 primary_unavailable", () => {
    expect(evaluateOneHourRecheck(makeInput({ primary: null }))).toEqual({
      action: "primary_unavailable",
    });
  });

  it.each([
    ["主队比分缺失", null, 1],
    ["客队比分缺失", 2, null],
    ["双方比分均缺失", null, null],
  ])("主源 finished 但%s时返回 primary_unavailable", (_label, home, away) => {
    expect(
      evaluateOneHourRecheck(
        makeInput({
          primary: makePrimary({
            regular_home_score: home,
            regular_away_score: away,
          }),
        }),
      ),
    ).toEqual({ action: "primary_unavailable" });
  });
});

const MATCH_ID = "00000000-0000-4000-8000-000000000301";
const REVIEW_ID = "00000000-0000-4000-8000-000000000401";
const LEAGUE_ID = "premier_league";
const SEASON_ID = "2026_2027";
const OLD_UPDATED_AT = new Date("2026-08-09T00:00:00.000Z");
const OLD_NEXT_POLL_AT = new Date("2026-08-09T02:00:00.000Z");

function makeStoredMatch(overrides: Partial<Match> = {}): Match {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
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
    next_poll_at: OLD_NEXT_POLL_AT,
    recheck_at: RECHECK_AT,
    recheck_status: "pending",
    result_version: 1,
    settled_result_version: 1,
    result_source: "primary",
    scoring_rule_version: "scoring_v1",
    finish_detected_at: new Date("2026-08-08T08:00:00.000Z"),
    settled_at: new Date("2026-08-09T00:00:00.000Z"),
    created_at: new Date("2026-08-01T00:00:00.000Z"),
    updated_at: OLD_UPDATED_AT,
    ...overrides,
  } as Match;
}

function makeExistingReview(overrides: Partial<ResultReview> = {}): ResultReview {
  return {
    schema_version: 1,
    review_id: REVIEW_ID,
    kind: "second_confirm_mismatch",
    match_id: "00000000-0000-4000-8000-000000000399",
    league_id: LEAGUE_ID,
    season_id: SEASON_ID,
    frozen_score: FROZEN,
    observed_score: {
      home: 2,
      away: 1,
      status: "finished",
      observed_at: OLD_UPDATED_AT,
      provider: "5dollar",
    },
    raw_payloads: {},
    status: "open",
    resolved_by: null,
    resolved_at: null,
    resolution: null,
    created_at: OLD_UPDATED_AT,
    ...overrides,
  };
}

const APPLY_MATCH = {
  match_id: MATCH_ID,
  league_id: LEAGUE_ID,
  season_id: SEASON_ID,
} as const;

describe("applyOneHourRecheck - 复查结果落库", () => {
  it("通过时只更新比赛且不写复查记录", async () => {
    const repo = new InMemoryRepository();
    const before = makeStoredMatch();
    await repo.matches.insert(before);

    const result = await applyOneHourRecheck(repo, {
      input: makeInput(),
      reviewId: REVIEW_ID,
      match: APPLY_MATCH,
    });

    expect(result).toEqual({
      action: "passed",
      recheck_status: "passed",
      next_poll_at: null,
    });
    expect(await repo.matches.findById(MATCH_ID)).toEqual({
      ...before,
      recheck_status: "passed",
      next_poll_at: null,
      updated_at: DUE,
    });
    expect(await repo.resultReviews.findByMatchId(MATCH_ID)).toEqual([]);
  });

  it("变化时比赛和一条 open 复查记录一起写入", async () => {
    const repo = new InMemoryRepository();
    const before = makeStoredMatch();
    await repo.matches.insert(before);
    const primaryRaw = { source: "primary", home: 3, away: 1 };
    const secondaryRaw = { source: "secondary", home: 2, away: 1 };

    const result = await applyOneHourRecheck(repo, {
      input: makeInput({
        primary: makePrimary({
          regular_home_score: 3,
          regular_away_score: 1,
          raw: primaryRaw,
        }),
        secondary: { provider: "bsd", raw: secondaryRaw },
      }),
      reviewId: REVIEW_ID,
      match: APPLY_MATCH,
    });

    expect(result).toEqual({
      action: "changed",
      recheck_status: "changed",
      next_poll_at: null,
      review: {
        kind: "one_hour_recheck_changed",
        frozen_score: FROZEN,
        observed_score: {
          home: 3,
          away: 1,
          status: "finished",
          observed_at: DUE,
          provider: "5dollar",
        },
        raw_payloads: {
          primary: primaryRaw,
          secondary: secondaryRaw,
        },
      },
    });
    expect(await repo.matches.findById(MATCH_ID)).toEqual({
      ...before,
      recheck_status: "changed",
      next_poll_at: null,
      updated_at: DUE,
    });
    expect(await repo.resultReviews.findByMatchId(MATCH_ID)).toEqual([
      {
        schema_version: 1,
        review_id: REVIEW_ID,
        kind: "one_hour_recheck_changed",
        match_id: MATCH_ID,
        league_id: LEAGUE_ID,
        season_id: SEASON_ID,
        frozen_score: FROZEN,
        observed_score: {
          home: 3,
          away: 1,
          status: "finished",
          observed_at: DUE,
          provider: "5dollar",
        },
        raw_payloads: {
          primary: primaryRaw,
          secondary: secondaryRaw,
        },
        status: "open",
        resolved_by: null,
        resolved_at: null,
        resolution: null,
        created_at: DUE,
      },
    ]);
  });

  it("未到期时不写库", async () => {
    const repo = new InMemoryRepository();
    const before = makeStoredMatch();
    await repo.matches.insert(before);

    const result = await applyOneHourRecheck(repo, {
      input: makeInput({ now: new Date(RECHECK_AT.getTime() - 1) }),
      reviewId: REVIEW_ID,
      match: APPLY_MATCH,
    });

    expect(result).toEqual({ action: "not_due" });
    expect(await repo.matches.findById(MATCH_ID)).toEqual(before);
    expect(await repo.resultReviews.findByMatchId(MATCH_ID)).toEqual([]);
  });

  it("review_id 已存在导致插入失败时比赛更新也回滚", async () => {
    const repo = new InMemoryRepository();
    const before = makeStoredMatch();
    await repo.matches.insert(before);
    const existing = makeExistingReview();
    await repo.resultReviews.insert(existing);

    await expect(
      applyOneHourRecheck(repo, {
        input: makeInput({
          primary: makePrimary({ regular_home_score: 3, regular_away_score: 1 }),
        }),
        reviewId: REVIEW_ID,
        match: APPLY_MATCH,
      }),
    ).rejects.toThrow();

    expect(await repo.matches.findById(MATCH_ID)).toEqual(before);
    expect(await repo.resultReviews.findByMatchId(MATCH_ID)).toEqual([]);
    expect(await repo.resultReviews.findById(REVIEW_ID)).toEqual(existing);
  });
});

describe("applyOneHourRecheck - 失败退避与判 missed", () => {
  async function applyUnavailable(repo: InMemoryRepository, priorAttempts: number) {
    await repo.matches.insert(makeStoredMatch({ recheck_attempts: priorAttempts }));
    return applyOneHourRecheck(repo, {
      input: makeInput({ primary: null }),
      reviewId: REVIEW_ID,
      match: APPLY_MATCH,
    });
  }

  it("首次失败按 5 分钟后推并累计次数", async () => {
    const repo = new InMemoryRepository();
    const result = await applyUnavailable(repo, 0);

    const retryAt = new Date(DUE.getTime() + 5 * 60_000);
    expect(result).toEqual({ action: "primary_unavailable", retry_at: retryAt, attempts: 1 });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      recheck_status: "pending",
      recheck_at: retryAt,
      recheck_attempts: 1,
      next_poll_at: retryAt,
      updated_at: DUE,
    });
  });

  it("第 5 次失败按 24 小时后推", async () => {
    const repo = new InMemoryRepository();
    const result = await applyUnavailable(repo, 4);

    const retryAt = new Date(DUE.getTime() + 24 * 60 * 60_000);
    expect(result).toEqual({ action: "primary_unavailable", retry_at: retryAt, attempts: 5 });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      recheck_status: "pending",
      recheck_at: retryAt,
      recheck_attempts: 5,
      next_poll_at: retryAt,
    });
  });

  it("第 6 次失败判 missed、清空 next_poll_at 并写异常", async () => {
    const repo = new InMemoryRepository();
    const result = await applyUnavailable(repo, 5);

    expect(result).toEqual({ action: "primary_unavailable", attempts: 6, recheck_status: "missed" });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      recheck_status: "missed",
      recheck_attempts: 6,
      next_poll_at: null,
      recheck_at: RECHECK_AT,
      updated_at: DUE,
    });
    const anomaly = await repo.anomalies.findByKey(`${MATCH_ID}:PROVIDER_DATA_INVALID`);
    expect(anomaly).toMatchObject({
      match_id: MATCH_ID,
      type: "PROVIDER_DATA_INVALID",
      blocking: false,
      status: "open",
      details: {
        reason: "recheck_abandoned",
        recheck_attempts: 6,
      },
    });
  });

  it("复查成功时把累计失败次数清零", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeStoredMatch({ recheck_attempts: 3 }));

    const result = await applyOneHourRecheck(repo, {
      input: makeInput(),
      reviewId: REVIEW_ID,
      match: APPLY_MATCH,
    });

    expect(result.action).toBe("passed");
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      recheck_status: "passed",
      recheck_attempts: 0,
      next_poll_at: null,
    });
  });
});
