import { findSupportedLeagueById } from "../../domain/config.js";
import { conflictError, validationError } from "../../domain/errors.js";
import type { LeagueSeason } from "../../domain/types.js";
import type {
  AdminLeagueSeasonItem,
  AdminLeagueSeasonsListQuery,
  AdminLeagueSeasonsService,
  AdminUpdateLeagueSeasonInput,
} from "../../application/admin-league-seasons.js";
import { assertUnknownFields } from "./validation.js";
import { defaultApiRateLimiter, type RateLimiter } from "./rate-limit.js";

const ADMIN_LEAGUE_SEASONS_QUERY_FIELDS = new Set(["league_id"]);
const ADMIN_UPDATE_LEAGUE_SEASON_FIELDS = new Set([
  "manual_completed",
  "champion_team_name",
  "reason",
]);

export interface GetAdminLeagueSeasonsInput {
  trusted_openid?: string | null;
  query: Record<string, unknown>;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
}

export interface GetAdminLeagueSeasonsSuccessResponse {
  status: 200;
  body: {
    data: {
      items: AdminLeagueSeasonItem[];
    };
    request_id: string;
  };
}

export interface PatchAdminLeagueSeasonInput {
  trusted_openid?: string | null;
  league_id: unknown;
  season_id: unknown;
  query?: unknown;
  body: unknown;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
}

export interface PatchAdminLeagueSeasonSuccessResponse {
  status: 200;
  body: {
    data: {
      league_id: string;
      season_id: string;
      schedule_status: string;
      completion_status: string;
      manual_override: {
        confirmed_by: string;
        confirmed_at: string;
        evidence: string;
      } | null;
      champion_team_name: string | null;
      season_phase_state: LeagueSeason["season_phase_state"] | "open";
      champion_status: LeagueSeason["champion_status"] | "none";
      champion_source: "wikidata" | "manual" | null;
      champion_next_poll_at: string | null;
      ended_at: string | null;
      updated_at: string;
      audit_id: string;
    };
    request_id: string;
  };
}

async function preflightAdmin(
  service: Pick<AdminLeagueSeasonsService, "authorizeAdmin">,
  value: string | null | undefined,
): Promise<string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw conflictError("UNAUTHORIZED", "需要可信管理员身份");
  }
  await service.authorizeAdmin(value);
  return value;
}

export function validateAdminLeagueSeasonsQuery(
  query: Record<string, unknown>,
): AdminLeagueSeasonsListQuery {
  assertUnknownFields(query, ADMIN_LEAGUE_SEASONS_QUERY_FIELDS);
  let leagueId: string | null = null;
  if (query.league_id !== undefined) {
    if (typeof query.league_id !== "string" || findSupportedLeagueById(query.league_id) === undefined) {
      throw validationError("league_id 无效", { field: "league_id" });
    }
    leagueId = query.league_id;
  }
  return { league_id: leagueId };
}

export function validateAdminUpdateLeagueSeasonPayload(
  payload: unknown,
): AdminUpdateLeagueSeasonInput {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw validationError("请求体必须为 JSON 对象");
  }
  const body = payload as Record<string, unknown>;
  assertUnknownFields(body, ADMIN_UPDATE_LEAGUE_SEASON_FIELDS);

  const hasManualCompleted = Object.prototype.hasOwnProperty.call(body, "manual_completed");
  const hasChampion = Object.prototype.hasOwnProperty.call(body, "champion_team_name");
  if (!hasManualCompleted && !hasChampion) {
    throw validationError("至少需要提供 manual_completed 或 champion_team_name");
  }
  if (hasManualCompleted && typeof body.manual_completed !== "boolean") {
    throw validationError("manual_completed 必须为布尔值", { field: "manual_completed" });
  }
  if (
    hasChampion &&
    body.champion_team_name !== null &&
    typeof body.champion_team_name !== "string"
  ) {
    throw validationError("champion_team_name 必须为字符串或 null", { field: "champion_team_name" });
  }
  if (
    typeof body.reason !== "string" ||
    body.reason.trim().length < 1 ||
    body.reason.length > 500
  ) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
  return {
    ...(hasManualCompleted ? { manual_completed: body.manual_completed as boolean } : {}),
    ...(hasChampion ? { champion_team_name: body.champion_team_name as string | null } : {}),
    reason: body.reason.trim(),
  };
}

export async function getAdminLeagueSeasons(
  service: Pick<AdminLeagueSeasonsService, "authorizeAdmin" | "listLeagueSeasons">,
  input: GetAdminLeagueSeasonsInput,
): Promise<GetAdminLeagueSeasonsSuccessResponse> {
  const query = validateAdminLeagueSeasonsQuery(input.query);
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  await (input.rate_limiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    input.server_now,
  );
  const items = await service.listLeagueSeasons(trustedOpenid, query, input.server_now);
  return {
    status: 200,
    body: {
      data: { items },
      request_id: input.request_id,
    },
  };
}

export async function patchAdminLeagueSeason(
  service: Pick<AdminLeagueSeasonsService, "authorizeAdmin" | "updateLeagueSeason">,
  input: PatchAdminLeagueSeasonInput,
): Promise<PatchAdminLeagueSeasonSuccessResponse> {
  if (input.query !== undefined) {
    assertUnknownFields(input.query as Record<string, unknown>, new Set());
  }
  if (typeof input.league_id !== "string" || findSupportedLeagueById(input.league_id) === undefined) {
    throw validationError("league_id 无效", { field: "league_id" });
  }
  if (typeof input.season_id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(input.season_id.trim())) {
    throw validationError("season_id 无效", { field: "season_id" });
  }
  const payload = validateAdminUpdateLeagueSeasonPayload(input.body);
  const trustedOpenid = await preflightAdmin(service, input.trusted_openid);
  await (input.rate_limiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    input.server_now,
  );
  const outcome = await service.updateLeagueSeason(
    trustedOpenid,
    input.league_id,
    input.season_id.trim(),
    payload,
    input.server_now,
  );
  const season = outcome.league_season;
  return {
    status: 200,
    body: {
      data: {
        league_id: season.league_id,
        season_id: season.season_id,
        schedule_status: season.schedule_status,
        completion_status: season.completion_status,
        manual_override: season.manual_override
          ? {
              confirmed_by: season.manual_override.confirmed_by,
              confirmed_at: season.manual_override.confirmed_at.toISOString(),
              evidence: season.manual_override.evidence,
            }
          : null,
        champion_team_name: season.champion_team_name ?? null,
        season_phase_state: season.season_phase_state ?? (season.completion_status === "completed" ? "completed" : "open"),
        champion_status: season.champion_status ?? "none",
        champion_source: season.champion_source ?? null,
        champion_next_poll_at: season.champion_next_poll_at instanceof Date
          ? season.champion_next_poll_at.toISOString()
          : null,
        ended_at: season.ended_at ? season.ended_at.toISOString() : null,
        updated_at: season.updated_at.toISOString(),
        audit_id: outcome.audit_log.audit_id,
      },
      request_id: input.request_id,
    },
  };
}
