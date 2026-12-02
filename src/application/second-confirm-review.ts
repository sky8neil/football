import { SCHEMA_VERSION } from "../domain/enums.js";
import { internalError } from "../domain/errors.js";
import type { ResultReview } from "../domain/types.js";
import type { ResultReviewRepository } from "../infrastructure/repositories.js";

export interface SecondConfirmProviderScore {
  provider: string;
  regular_home_score: number | null;
  regular_away_score: number | null;
  match_status: string;
  raw?: unknown;
}

export interface SecondConfirmReviewInput {
  now: Date;
  match_id: string;
  league_id: string;
  season_id: string;
  primary: SecondConfirmProviderScore | null;
  secondary: SecondConfirmProviderScore | null;
}

export interface SecondConfirmReview {
  kind: "second_confirm_mismatch";
  match_id: string;
  league_id: string;
  season_id: string;
  frozen_score: {
    home: number;
    away: number;
    frozen_at: Date;
    provider: string;
  };
  observed_score: {
    home: number;
    away: number;
    status: string;
    observed_at: Date;
    provider: string;
  };
  raw_payloads: {
    primary: unknown;
    secondary: unknown;
  };
  status: "open";
  resolved_by: null;
  resolved_at: null;
  resolution: null;
  created_at: Date;
}

export type SecondConfirmReviewResult =
  | { action: "none" }
  | { action: "record"; review: SecondConfirmReview };

export interface SecondConfirmReviewRepository {
  resultReviews?: Pick<ResultReviewRepository, "insert">;
}

function hasFiniteRegularScore(
  side: SecondConfirmProviderScore,
): side is SecondConfirmProviderScore & {
  regular_home_score: number;
  regular_away_score: number;
} {
  return (
    Number.isFinite(side.regular_home_score) &&
    Number.isFinite(side.regular_away_score)
  );
}

export function evaluateSecondConfirmMismatch(
  input: SecondConfirmReviewInput,
): SecondConfirmReviewResult {
  const { now, match_id, league_id, season_id, primary, secondary } = input;

  if (primary === null || secondary === null) {
    return { action: "none" };
  }

  if (!hasFiniteRegularScore(primary) || !hasFiniteRegularScore(secondary)) {
    return { action: "none" };
  }

  if (
    primary.regular_home_score === secondary.regular_home_score &&
    primary.regular_away_score === secondary.regular_away_score
  ) {
    return { action: "none" };
  }

  return {
    action: "record",
    review: {
      kind: "second_confirm_mismatch",
      match_id,
      league_id,
      season_id,
      frozen_score: {
        home: primary.regular_home_score,
        away: primary.regular_away_score,
        frozen_at: now,
        provider: primary.provider,
      },
      observed_score: {
        home: secondary.regular_home_score,
        away: secondary.regular_away_score,
        status: secondary.match_status,
        observed_at: now,
        provider: secondary.provider,
      },
      raw_payloads: {
        primary: primary.raw,
        secondary: secondary.raw,
      },
      status: "open",
      resolved_by: null,
      resolved_at: null,
      resolution: null,
      created_at: now,
    },
  };
}

export async function recordSecondConfirmMismatch(
  repo: SecondConfirmReviewRepository,
  input: SecondConfirmReviewInput,
  reviewId: string,
): Promise<SecondConfirmReviewResult> {
  const result = evaluateSecondConfirmMismatch(input);

  if (result.action === "none") {
    return result;
  }

  if (repo.resultReviews === undefined) {
    throw internalError("result_reviews repository port 未配置");
  }

  const review: ResultReview = {
    schema_version: SCHEMA_VERSION,
    review_id: reviewId,
    ...result.review,
  };
  await repo.resultReviews.insert(review);

  return result;
}
