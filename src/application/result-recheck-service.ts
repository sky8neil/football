/**
 * 结算后 1 小时复查纯判断（PRD v0.3beta 第五节第 3 条）。
 *
 * evaluateOneHourRecheck 只做判断。applyOneHourRecheck 按判断结果更新比赛，
 * 变化时写入 result_reviews；两者都不发外部请求、不触发结算、不改调度器。
 * secondary 只作为原始数据留档，不参与变化判断。
 */

import { internalError } from "../domain/errors.js";
import { AnomalyType } from "../domain/enums.js";
import type { Match, ResultReview } from "../domain/types.js";
import type { AppRepository, MatchRepository } from "../infrastructure/repositories.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";

/** 复查失败后的退避梯度：5min → 15min → 1h → 6h → 24h。 */
export const RECHECK_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
] as const;
/** 达到该失败次数后判 `missed` 并停止复查。 */
export const RECHECK_MAX_ATTEMPTS = 6;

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
  | {
      action: "primary_unavailable";
      /** 本次失败后的下次复查时间；判 `missed` 时缺省。 */
      retry_at?: Date;
      /** 累计失败次数（含本次）。 */
      attempts?: number;
      recheck_status?: "missed";
    }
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

  if (result.action === "not_due") {
    return result;
  }

  const now = args.input.now;

  if (result.action === "primary_unavailable") {
    return repo.withTransaction(async (tx) => {
      const match = await findRecheckMatchForUpdate(tx.matches, args.match.match_id);
      const attempts = (match.recheck_attempts ?? 0) + 1;

      if (attempts >= RECHECK_MAX_ATTEMPTS) {
        await patchRecheckMatch(tx.matches, match, {
          recheck_status: "missed",
          recheck_attempts: attempts,
          next_poll_at: null,
          updated_at: now,
        });
        if (tx.anomalies !== undefined) {
          await persistAnomalyInTransaction(
            tx,
            match.match_id,
            AnomalyType.ProviderDataInvalid,
            { open: true, blocking: false },
            {
              reason: "recheck_abandoned",
              recheck_attempts: attempts,
              recheck_at: match.recheck_at?.toISOString() ?? null,
              kickoff_at: match.kickoff_at.toISOString(),
            },
            now,
          );
        }
        return { action: "primary_unavailable", attempts, recheck_status: "missed" };
      }

      const retryAt = new Date(now.getTime() + RECHECK_BACKOFF_MS[attempts - 1]!);
      await patchRecheckMatch(tx.matches, match, {
        recheck_at: retryAt,
        recheck_attempts: attempts,
        next_poll_at: retryAt,
        updated_at: now,
      });
      return { action: "primary_unavailable", retry_at: retryAt, attempts };
    });
  }

  await repo.withTransaction(async (tx) => {
    const match = await findRecheckMatchForUpdate(tx.matches, args.match.match_id);

    await patchRecheckMatch(tx.matches, match, {
      recheck_status: result.recheck_status,
      ...(match.recheck_attempts === undefined ? {} : { recheck_attempts: 0 }),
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

async function findRecheckMatchForUpdate(
  matches: MatchRepository,
  matchId: string,
): Promise<Match> {
  const match = matches.findByIdForUpdate !== undefined
    ? await matches.findByIdForUpdate(matchId)
    : await matches.findById(matchId);
  if (match === null) {
    throw internalError(`match 不存在：${matchId}`);
  }
  return match;
}

async function patchRecheckMatch(
  matches: MatchRepository,
  match: Match,
  fields: Partial<Match>,
): Promise<void> {
  if (matches.patchFields !== undefined) {
    await matches.patchFields(match.match_id, fields);
    return;
  }
  await matches.update({ ...match, ...fields });
}
