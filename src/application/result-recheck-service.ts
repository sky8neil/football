/**
 * 结算后 1 小时复查纯判断（PRD v0.3beta 第五节第 3 条）。
 *
 * evaluateOneHourRecheck 只做判断。applyOneHourRecheck 按判断结果更新比赛，
 * 变化时写入 result_reviews；两者都不发外部请求、不触发结算、不改调度器。
 * secondary 只作为原始数据留档，不参与变化判断。
 */

import { internalError } from "../domain/errors.js";
import type { Match, ResultReview } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";

export type OneHourRecheckMatchStatus =
  | "scheduled"
  | "live"
  | "finished"
  | "postponed"
  | "cancelled"
  | "abandoned";

export interface OneHourRecheckFrozen {
  home: number;
  away: number;
  provider: string;
  frozen_at: Date;
}

export interface OneHourRecheckPrimary {
  provider: string;
  match_status: OneHourRecheckMatchStatus;
  regular_home_score: number | null;
  regular_away_score: number | null;
  raw: unknown;
}

export interface OneHourRecheckSecondary {
  provider: string;
  raw: unknown;
}

export interface OneHourRecheckInput {
  now: Date;
  recheck_at: Date | null;
  frozen: OneHourRecheckFrozen;
  primary: OneHourRecheckPrimary | null;
  secondary: OneHourRecheckSecondary | null;
}

export interface OneHourRecheckReview {
  kind: "one_hour_recheck_changed";
  frozen_score: OneHourRecheckFrozen;
  observed_score: {
    home: number | null;
    away: number | null;
    status: OneHourRecheckMatchStatus;
    observed_at: Date;
    provider: string;
  };
  raw_payloads: {
    primary: unknown;
    secondary: unknown | undefined;
  };
}

export type OneHourRecheckResult =
  | { action: "not_due" }
  | { action: "primary_unavailable" }
  | { action: "passed"; recheck_status: "passed"; next_poll_at: null }
  | {
      action: "changed";
      recheck_status: "changed";
      next_poll_at: null;
      review: OneHourRecheckReview;
    };

export function evaluateOneHourRecheck(
  input: OneHourRecheckInput,
): OneHourRecheckResult {
  const { now, recheck_at, frozen, primary, secondary } = input;

  if (recheck_at === null || now.getTime() < recheck_at.getTime()) {
    return { action: "not_due" };
  }

  if (primary === null) {
    return { action: "primary_unavailable" };
  }

  const home = primary.regular_home_score;
  const away = primary.regular_away_score;

  if (primary.match_status === "finished") {
    if (!isNumber(home) || !isNumber(away)) {
      return { action: "primary_unavailable" };
    }
    if (home === frozen.home && away === frozen.away) {
      return {
        action: "passed",
        recheck_status: "passed",
        next_poll_at: null,
      };
    }
  }

  return {
    action: "changed",
    recheck_status: "changed",
    next_poll_at: null,
    review: {
      kind: "one_hour_recheck_changed",
      frozen_score: frozen,
      observed_score: {
        home,
        away,
        status: primary.match_status,
        observed_at: now,
        provider: primary.provider,
      },
      raw_payloads: {
        primary: primary.raw,
        secondary: secondary?.raw,
      },
    },
  };
}

function isNumber(value: number | null): value is number {
  return typeof value === "number";
}

export interface OneHourRecheckApplyArgs {
  input: OneHourRecheckInput;
  reviewId: string;
  match: Pick<Match, "match_id" | "league_id" | "season_id">;
}

export async function applyOneHourRecheck(
  repo: AppRepository,
  args: OneHourRecheckApplyArgs,
): Promise<OneHourRecheckResult> {
  const result = evaluateOneHourRecheck(args.input);

  if (result.action === "not_due" || result.action === "primary_unavailable") {
    return result;
  }

  const now = args.input.now;

  await repo.withTransaction(async (tx) => {
    const match = await tx.matches.findById(args.match.match_id);
    if (match === null) {
      throw internalError(`match 不存在：${args.match.match_id}`);
    }

    await tx.matches.update({
      ...match,
      recheck_status: result.recheck_status,
      next_poll_at: null,
      updated_at: now,
    });

    if (result.action === "changed") {
      const resultReviews = tx.resultReviews;
      if (resultReviews === undefined) {
        throw internalError("resultReviews 仓储未实现");
      }
      const review: ResultReview = {
        schema_version: 1,
        review_id: args.reviewId,
        kind: result.review.kind,
        match_id: args.match.match_id,
        league_id: args.match.league_id,
        season_id: args.match.season_id,
        frozen_score: result.review.frozen_score,
        observed_score: result.review.observed_score,
        raw_payloads: result.review.raw_payloads,
        status: "open",
        resolved_by: null,
        resolved_at: null,
        resolution: null,
        created_at: now,
      };
      await resultReviews.insert(review);
    }
  });

  return result;
}
