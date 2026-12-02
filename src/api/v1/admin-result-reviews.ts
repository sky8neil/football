import { conflictError, internalError, validationError } from "../../domain/errors.js";
import { isValidUuid } from "../../domain/ids.js";
import type { ResultReview, ResultReviewKind, ResultReviewStatus } from "../../domain/types.js";
import type { ResultReviewListQuery } from "../../infrastructure/repositories.js";
import type {
  AdminResultReviewMatchSummary,
  AdminResultReviewsService,
} from "../../application/admin-result-reviews.js";
import { assertUnknownFields } from "./validation.js";
import {
  defaultApiRateLimiter,
  type RateLimiter,
} from "./rate-limit.js";

const ADMIN_RESULT_REVIEWS_QUERY_FIELDS = new Set(["status", "kind"]);
const ADMIN_RESULT_REVIEW_RESOLVE_FIELDS = new Set(["reason"]);

const RESULT_REVIEW_STATUSES: readonly ResultReviewStatus[] = ["open", "resolved"];
const RESULT_REVIEW_KINDS: readonly ResultReviewKind[] = [
  "second_confirm_mismatch",
  "one_hour_recheck_changed",
];

export interface AdminResultReviewResponse {
  review_id: string;
  kind: ResultReviewKind;
  match_id: string;
  match_summary?: AdminResultReviewMatchSummary;
  league_id: string;
  season_id: string;
  frozen_score: {
    home: number;
    away: number;
    frozen_at: string;
    provider: string;
  };
  observed_score: {
    home: number | null;
    away: number | null;
    status: string;
    observed_at: string;
    provider: string;
  };
  raw_payloads: ResultReview["raw_payloads"];
  status: ResultReviewStatus;
  resolved_by: string | null;
  resolved_at: string | null;
  resolution: string | null;
  created_at: string;
}

export interface GetAdminResultReviewsInput {
  trusted_openid?: string | null;
  query: Record<string, unknown>;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
}

export interface GetAdminResultReviewsSuccessResponse {
  status: 200;
  body: {
    data: {
      items: AdminResultReviewResponse[];
    };
    request_id: string;
  };
}

export interface PostAdminResolveResultReviewInput {
  trusted_openid?: string | null;
  review_id: unknown;
  query?: unknown;
  body: unknown;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
}

export interface PostAdminResolveResultReviewSuccessResponse {
  status: 200;
  body: {
    data: {
      review_id: string;
      status: "resolved";
      resolved_at: string;
      resolution: string;
    };
    request_id: string;
  };
}

export function validateAdminResultReviewsQuery(
  query: Record<string, unknown>,
): ResultReviewListQuery {
  assertUnknownFields(query, ADMIN_RESULT_REVIEWS_QUERY_FIELDS);

  const status = query.status;
  if (
    status !== undefined &&
    (typeof status !== "string" ||
      !RESULT_REVIEW_STATUSES.includes(status as ResultReviewStatus))
  ) {
    throw validationError("status 必须是 open 或 resolved", { field: "status" });
  }

  const kind = query.kind;
  if (
    kind !== undefined &&
    (typeof kind !== "string" ||
      !RESULT_REVIEW_KINDS.includes(kind as ResultReviewKind))
  ) {
    throw validationError(
      "kind 必须是 second_confirm_mismatch 或 one_hour_recheck_changed",
      { field: "kind" },
    );
  }

  return {
    status: status === undefined ? null : (status as ResultReviewStatus),
    kind: kind === undefined ? null : (kind as ResultReviewKind),
  };
}

function validateEmptyQuery(query: unknown): void {
  if (query === undefined) {
    return;
  }
  assertUnknownFields(query as Record<string, unknown>, new Set());
}

function validateResolveReviewId(value: unknown): string {
  if (typeof value !== "string" || !isValidUuid(value)) {
    throw validationError("review_id 必须为 UUID v4", { field: "review_id" });
  }
  return value;
}

function validateResolvePayload(payload: unknown): { reason: string } {
  const body = payload as Record<string, unknown>;
  assertUnknownFields(body, ADMIN_RESULT_REVIEW_RESOLVE_FIELDS);
  if (
    typeof body.reason !== "string" ||
    body.reason.trim().length < 1 ||
    body.reason.length > 500
  ) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
  return { reason: body.reason.trim() };
}

async function preflightAdmin(
  service: Pick<AdminResultReviewsService, "authorizeAdmin">,
  value: string | null | undefined,
): Promise<string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw conflictError("UNAUTHORIZED", "需要可信管理员身份");
  }
  await service.authorizeAdmin(value);
  return value;
}

async function checkAdminRateLimit(
  trustedOpenid: string,
  serverNow: Date,
  rateLimiter: RateLimiter | undefined,
): Promise<void> {
  await (rateLimiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    serverNow,
  );
}

function mapResultReview(
  review: ResultReview,
  summary?: AdminResultReviewMatchSummary,
): AdminResultReviewResponse {
  return {
    review_id: review.review_id,
    kind: review.kind,
    match_id: review.match_id,
    ...(summary === undefined ? {} : { match_summary: summary }),
    league_id: review.league_id,
    season_id: review.season_id,
    frozen_score: {
      home: review.frozen_score.home,
      away: review.frozen_score.away,
      frozen_at: review.frozen_score.frozen_at.toISOString(),
      provider: review.frozen_score.provider,
    },
    observed_score: {
      home: review.observed_score.home,
      away: review.observed_score.away,
      status: review.observed_score.status,
      observed_at: review.observed_score.observed_at.toISOString(),
      provider: review.observed_score.provider,
    },
    raw_payloads: review.raw_payloads,
    status: review.status,
    resolved_by: review.resolved_by,
    resolved_at: review.resolved_at?.toISOString() ?? null,
    resolution: review.resolution,
    created_at: review.created_at.toISOString(),
  };
}

export async function getAdminResultReviews(
  service: Pick<AdminResultReviewsService, "authorizeAdmin" | "list"> &
    Partial<Pick<AdminResultReviewsService, "resolveMatchSummaries">>,
  input: GetAdminResultReviewsInput,
): Promise<GetAdminResultReviewsSuccessResponse> {
  const query = validateAdminResultReviewsQuery(input.query);
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  await checkAdminRateLimit(trustedOpenid, input.server_now, input.rate_limiter);
  const reviews = await service.list(query);
  const summaries = reviews.length > 0 && typeof service.resolveMatchSummaries === "function"
    ? await service.resolveMatchSummaries(reviews.map((review) => review.match_id))
    : undefined;
  return {
    status: 200,
    body: {
      data: {
        items: reviews.map((review) => mapResultReview(review, summaries?.get(review.match_id))),
      },
      request_id: input.request_id,
    },
  };
}

export async function postAdminResolveResultReview(
  service: Pick<AdminResultReviewsService, "authorizeAdmin" | "resolve">,
  input: PostAdminResolveResultReviewInput,
): Promise<PostAdminResolveResultReviewSuccessResponse> {
  validateEmptyQuery(input.query);
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  const reviewId = validateResolveReviewId(input.review_id);
  const payload = validateResolvePayload(input.body);
  await checkAdminRateLimit(trustedOpenid, input.server_now, input.rate_limiter);
  const outcome = await service.resolve(
    trustedOpenid,
    reviewId,
    payload,
    input.server_now,
  );
  const review = outcome.review;
  if (
    review.review_id !== reviewId ||
    review.status !== "resolved" ||
    review.resolved_at === null ||
    typeof review.resolution !== "string"
  ) {
    throw internalError("管理员 resolve result review 返回的数据无效");
  }
  return {
    status: 200,
    body: {
      data: {
        review_id: review.review_id,
        status: "resolved",
        resolved_at: review.resolved_at.toISOString(),
        resolution: review.resolution,
      },
      request_id: input.request_id,
    },
  };
}

export const postAdminResultReviewResolve = postAdminResolveResultReview;
