import { conflictError, validationError } from "../../domain/errors.js";
import { isValidUuid } from "../../domain/ids.js";
import type { MatchStatus } from "../../domain/enums.js";
import type {
  AdminMatchListItem,
  AdminMatchesService,
  AdminMatchListQuery,
} from "../../application/admin-matches.js";
import {
  MANUAL_CONTROL_TARGET_STATUSES,
  type AdminManualControlInput,
  type AdminManualMatchControlService,
  type ImmediateMatchSyncResult,
  type ManualControlTargetStatus,
} from "../../application/manual-match-control.js";
import type { Match, MatchControlMode, MatchManualControl, MatchProviderLastObserved, Team } from "../../domain/types.js";
import { assertUnknownFields } from "./validation.js";
import { defaultApiRateLimiter, type RateLimiter } from "./rate-limit.js";

export interface GetAdminMatchesInput {
  trusted_openid?: string | null;
  query?: unknown;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
}

export interface AdminMatchManualControlInput extends Omit<GetAdminMatchesInput, "query"> {
  match_id: unknown;
  body: unknown;
}

export interface AdminMatchAutoModeInput extends AdminMatchManualControlInput {}

export interface AdminMatchTeamResponse {
  team_id: string;
  name: string;
  name_zh: string | null;
  logo_url: string | null;
}

export interface AdminMatchManualControlResponse {
  updated_by: string;
  updated_at: string;
  reason: string;
  previous_match_status: MatchStatus | null;
  previous_kickoff_at: string | null;
}

export interface AdminProviderLastObservedResponse {
  provider: string;
  match_status: MatchStatus;
  raw_status: string | null;
  kickoff_at: string | null;
  live_phase: string | null;
  display_minute: number | null;
  regular_home_score: number | null;
  regular_away_score: number | null;
  observed_at: string;
}

export interface AdminMatchListItemResponse {
  match_id: string;
  league_id: string;
  season_id: string;
  round_id: string;
  round_name: string | null;
  home_team: AdminMatchTeamResponse;
  away_team: AdminMatchTeamResponse;
  kickoff_at: string;
  kickoff_confirmed: boolean;
  prediction_deadline_at: string | null;
  prediction_closed_at: string | null;
  match_status: MatchStatus;
  settlement_status: Match["settlement_status"];
  result_version: number;
  regular_home_score: number | null;
  regular_away_score: number | null;
  control_mode: MatchControlMode;
  manual_control: AdminMatchManualControlResponse | null;
  provider_last_observed: AdminProviderLastObservedResponse | null;
  next_poll_at: string | null;
  open_blocking_anomaly_count: number;
}

export interface GetAdminMatchesSuccessResponse {
  status: 200;
  body: { data: { items: AdminMatchListItemResponse[] }; request_id: string };
}

export interface AdminManualControlSuccessResponse {
  status: 200;
  body: {
    data: {
      match_id: string;
      control_mode: "manual";
      match_status: MatchStatus;
      kickoff_at: string;
      prediction_deadline_at: string | null;
      prediction_closed_at: string | null;
      settlement_status: Match["settlement_status"];
      manual_control: AdminMatchManualControlResponse | null;
      audit_id: string;
    };
    request_id: string;
  };
}

export interface AdminResumeAutoSuccessResponse {
  status: 200;
  body: {
    data: {
      match_id: string;
      control_mode: "auto";
      match_status: MatchStatus;
      kickoff_at: string;
      next_poll_at: string | null;
      audit_id: string | null;
      immediate_sync: ImmediateMatchSyncResult;
    };
    request_id: string;
  };
}

const MANUAL_CONTROL_FIELDS = new Set(["match_status", "kickoff_at", "kickoff_confirmed", "reopen_prediction", "reason"]);
const AUTO_MODE_FIELDS = new Set(["reason"]);
const MATCH_LIST_FIELDS = new Set([
  "league_id",
  "status",
  "control_mode",
  "from",
  "to",
  "q",
  "limit",
]);

function teamResponse(teamId: string, team: Team | null): AdminMatchTeamResponse {
  return {
    team_id: teamId,
    name: team?.name ?? teamId,
    name_zh: team?.name_zh ?? null,
    logo_url: team?.logo_url ?? null,
  };
}

export function serializeManualControl(
  manual: MatchManualControl | null | undefined,
): AdminMatchManualControlResponse | null {
  if (manual === null || manual === undefined) return null;
  return {
    updated_by: manual.updated_by,
    updated_at: manual.updated_at.toISOString(),
    reason: manual.reason,
    previous_match_status: manual.previous_match_status ?? null,
    previous_kickoff_at: manual.previous_kickoff_at?.toISOString() ?? null,
  };
}

export function serializeProviderLastObserved(
  observed: MatchProviderLastObserved | null | undefined,
): AdminProviderLastObservedResponse | null {
  if (observed === null || observed === undefined) return null;
  return {
    provider: observed.provider,
    match_status: observed.match_status,
    raw_status: observed.raw_status,
    kickoff_at: observed.kickoff_at?.toISOString() ?? null,
    live_phase: observed.live_phase ?? null,
    display_minute: observed.display_minute ?? null,
    regular_home_score: observed.regular_home_score ?? null,
    regular_away_score: observed.regular_away_score ?? null,
    observed_at: observed.observed_at.toISOString(),
  };
}

export function serializeMatchListItem(item: AdminMatchListItem): AdminMatchListItemResponse {
  const { match } = item;
  return {
    match_id: match.match_id,
    league_id: match.league_id,
    season_id: match.season_id,
    round_id: match.round_id,
    round_name: match.round_name ?? null,
    home_team: teamResponse(match.home_team_id, item.home_team),
    away_team: teamResponse(match.away_team_id, item.away_team),
    kickoff_at: match.kickoff_at.toISOString(),
    kickoff_confirmed: match.kickoff_confirmed,
    prediction_deadline_at: match.prediction_deadline_at?.toISOString() ?? null,
    prediction_closed_at: match.prediction_closed_at?.toISOString() ?? null,
    match_status: match.match_status,
    settlement_status: match.settlement_status,
    result_version: match.result_version,
    regular_home_score: match.regular_home_score,
    regular_away_score: match.regular_away_score,
    control_mode: match.control_mode === "manual" ? "manual" : "auto",
    manual_control: serializeManualControl(match.manual_control ?? null),
    provider_last_observed: serializeProviderLastObserved(match.provider_last_observed ?? null),
    next_poll_at: match.next_poll_at?.toISOString() ?? null,
    open_blocking_anomaly_count: item.open_blocking_anomaly_count,
  };
}

async function preflightAdmin(
  service: { authorizeAdmin(openid: string): Promise<void> },
  value: string | null | undefined,
): Promise<string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw conflictError("UNAUTHORIZED", "需要可信管理员身份");
  }
  await service.authorizeAdmin(value);
  return value;
}

function assertReason(value: unknown): string {
  if (typeof value !== "string" || value.trim().length < 1 || value.length > 500) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
  return value;
}

export function validateManualControlPayload(payload: unknown): AdminManualControlInput {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw validationError("请求体必须为 JSON 对象");
  }
  const body = payload as Record<string, unknown>;
  assertUnknownFields(body, MANUAL_CONTROL_FIELDS);

  const target = body.match_status;
  if (typeof target !== "string" || target.length === 0) {
    throw validationError("match_status 必填", { field: "match_status" });
  }
  if (target === "finished") {
    throw validationError("完赛场次请使用赛果修正接口", { field: "match_status" });
  }
  if (!MANUAL_CONTROL_TARGET_STATUSES.includes(target as ManualControlTargetStatus)) {
    throw validationError("match_status 不在允许的手动控制范围内", { field: "match_status" });
  }
  const matchStatus = target as ManualControlTargetStatus;

  let kickoffAt: Date | undefined;
  if (body.kickoff_at !== undefined && body.kickoff_at !== null) {
    if (typeof body.kickoff_at !== "string") {
      throw validationError("kickoff_at 必须是 ISO-8601 字符串", { field: "kickoff_at" });
    }
    const parsed = new Date(body.kickoff_at);
    if (Number.isNaN(parsed.getTime())) {
      throw validationError("kickoff_at 必须是有效时间", { field: "kickoff_at" });
    }
    if (matchStatus !== "scheduled" && matchStatus !== "postponed") {
      throw validationError("仅 scheduled / postponed 允许传 kickoff_at", { field: "kickoff_at" });
    }
    kickoffAt = parsed;
  }

  let kickoffConfirmed: boolean | undefined;
  if (body.kickoff_confirmed !== undefined) {
    if (typeof body.kickoff_confirmed !== "boolean") {
      throw validationError("kickoff_confirmed 必须是布尔值", { field: "kickoff_confirmed" });
    }
    kickoffConfirmed = body.kickoff_confirmed;
  }

  let reopenPrediction = false;
  if (body.reopen_prediction !== undefined) {
    if (typeof body.reopen_prediction !== "boolean") {
      throw validationError("reopen_prediction 必须是布尔值", { field: "reopen_prediction" });
    }
    reopenPrediction = body.reopen_prediction;
  }

  return {
    match_status: matchStatus,
    ...(kickoffAt !== undefined ? { kickoff_at: kickoffAt } : {}),
    ...(kickoffConfirmed !== undefined ? { kickoff_confirmed: kickoffConfirmed } : {}),
    ...(reopenPrediction ? { reopen_prediction: true } : {}),
    reason: assertReason(body.reason),
  };
}

export function validateAutoModePayload(payload: unknown): { reason: string } {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw validationError("请求体必须为 JSON 对象");
  }
  const body = payload as Record<string, unknown>;
  assertUnknownFields(body, AUTO_MODE_FIELDS);
  return { reason: assertReason(body.reason) };
}

function assertQueryObject(query: unknown): Record<string, unknown> {
  if (query === undefined || query === null) return {};
  if (typeof query !== "object" || Array.isArray(query)) {
    throw validationError("query 必须是对象");
  }
  return query as Record<string, unknown>;
}

export async function getAdminMatches(
  service: AdminMatchesService,
  input: GetAdminMatchesInput,
): Promise<GetAdminMatchesSuccessResponse> {
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  await (input.rate_limiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    input.server_now,
  );
  const query = assertQueryObject(input.query);
  assertUnknownFields(query, MATCH_LIST_FIELDS);
  const items = await service.listMatches(
    trustedOpenid,
    query as AdminMatchListQuery,
    input.server_now,
  );
  return {
    status: 200,
    body: {
      data: { items: items.map(serializeMatchListItem) },
      request_id: input.request_id,
    },
  };
}

export async function patchAdminManualMatchControl(
  service: AdminManualMatchControlService,
  input: AdminMatchManualControlInput,
): Promise<AdminManualControlSuccessResponse> {
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  if (typeof input.match_id !== "string" || !isValidUuid(input.match_id)) {
    throw validationError("match_id 必须为 UUID v4", { field: "match_id" });
  }
  await (input.rate_limiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    input.server_now,
  );
  const payload = validateManualControlPayload(input.body);
  const outcome = await service.setManualControl(
    trustedOpenid,
    input.match_id,
    payload,
    input.server_now,
  );
  const { match } = outcome;
  return {
    status: 200,
    body: {
      data: {
        match_id: match.match_id,
        control_mode: "manual",
        match_status: match.match_status,
        kickoff_at: match.kickoff_at.toISOString(),
        prediction_deadline_at: match.prediction_deadline_at?.toISOString() ?? null,
        prediction_closed_at: match.prediction_closed_at?.toISOString() ?? null,
        settlement_status: match.settlement_status,
        manual_control: serializeManualControl(match.manual_control ?? null),
        audit_id: outcome.audit_id,
      },
      request_id: input.request_id,
    },
  };
}

export async function postAdminResumeMatchAuto(
  service: AdminManualMatchControlService,
  input: AdminMatchAutoModeInput,
): Promise<AdminResumeAutoSuccessResponse> {
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  if (typeof input.match_id !== "string" || !isValidUuid(input.match_id)) {
    throw validationError("match_id 必须为 UUID v4", { field: "match_id" });
  }
  await (input.rate_limiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    input.server_now,
  );
  const { reason } = validateAutoModePayload(input.body);
  const outcome = await service.resumeAuto(
    trustedOpenid,
    input.match_id,
    reason,
    input.server_now,
  );
  const { match } = outcome;
  return {
    status: 200,
    body: {
      data: {
        match_id: match.match_id,
        control_mode: "auto",
        match_status: match.match_status,
        kickoff_at: match.kickoff_at.toISOString(),
        next_poll_at: match.next_poll_at?.toISOString() ?? null,
        audit_id: outcome.audit_id,
        immediate_sync: outcome.immediate_sync,
      },
      request_id: input.request_id,
    },
  };
}
