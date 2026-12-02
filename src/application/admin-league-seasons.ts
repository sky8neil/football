import {
  activeLeagueSeason,
  findSupportedLeagueById,
  leagueSeasonFormat,
  SUPPORTED_LEAGUES,
  type SupportedLeague,
} from "../domain/config.js";
import {
  AdminAuditAction,
  ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION,
  SCHEMA_VERSION,
} from "../domain/enums.js";
import { conflictError, internalError, validationError } from "../domain/errors.js";
import { newUuid } from "../domain/ids.js";
import {
  evaluateLeagueSeason,
  isTerminalSeasonMatch,
  markPostponedPastSeasonDeadline,
} from "../domain/league-season-status.js";
import type { AdminAuditLog, LeagueSeason, Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { AdminAuthorizationService, type AdminWriteAuthorizer } from "./admin.js";
import { assertValidServerNow } from "./period-finalize.js";

export interface AdminLeagueSeasonItem {
  league_id: string;
  league_name: string;
  season_id: string;
  schedule_status: LeagueSeason["schedule_status"];
  completion_status: LeagueSeason["completion_status"];
  manual_override: {
    confirmed_by: string;
    confirmed_at: string;
    evidence: string;
  } | null;
  champion_team_name: string | null;
  season_phase_state: LeagueSeason["season_phase_state"] | "open";
  champion_status: LeagueSeason["champion_status"] | "none";
  champion_source: LeagueSeason["champion_source"] | null;
  champion_next_poll_at: string | null;
  ended_at: string | null;
  updated_at: string | null;
  persisted: boolean;
}

export interface AdminLeagueSeasonsListQuery {
  league_id: string | null;
}

export interface AdminUpdateLeagueSeasonInput {
  manual_completed?: boolean;
  champion_team_name?: string | null;
  reason: string;
}

export interface AdminUpdateLeagueSeasonOutcome {
  admin_id: string;
  league_season: LeagueSeason;
  audit_log: AdminAuditLog;
}

const SEASON_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function assertLeague(leagueId: unknown): SupportedLeague {
  if (typeof leagueId !== "string") {
    throw validationError("league_id 无效", { field: "league_id" });
  }
  const league = findSupportedLeagueById(leagueId);
  if (league === undefined) {
    throw validationError("league_id 无效", { field: "league_id" });
  }
  return league;
}

function assertSeasonId(seasonId: unknown): string {
  if (typeof seasonId !== "string" || !SEASON_ID_PATTERN.test(seasonId.trim())) {
    throw validationError("season_id 无效", { field: "season_id" });
  }
  return seasonId.trim();
}

function assertReason(reason: unknown): string {
  if (typeof reason !== "string" || reason.trim().length < 1 || reason.length > 500) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
  return reason.trim();
}

function normalizeChampionTeamName(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw validationError("champion_team_name 必须为字符串或 null", { field: "champion_team_name" });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 80) {
    throw validationError("champion_team_name 长度不能超过 80", { field: "champion_team_name" });
  }
  return trimmed;
}

function computeSeasonEndedAt(matches: readonly Match[]): Date | null {
  let latest: Date | null = null;
  for (const match of matches) {
    if (match.superseded_by != null || !isTerminalSeasonMatch(match)) continue;
    const at = match.finish_detected_at ?? match.kickoff_at;
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) continue;
    if (latest === null || at.getTime() > latest.getTime()) {
      latest = at;
    }
  }
  return latest;
}

function leagueSeasonAuditSnapshot(season: LeagueSeason): Record<string, unknown> {
  return {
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
    ended_at: season.ended_at ? season.ended_at.toISOString() : null,
  };
}

function presentLeagueSeason(
  league: SupportedLeague,
  season: LeagueSeason,
  persisted: boolean,
): AdminLeagueSeasonItem {
  return {
    league_id: season.league_id,
    league_name: league.name,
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
    updated_at: persisted ? season.updated_at.toISOString() : null,
    persisted,
  };
}

export class AdminLeagueSeasonsService implements AdminWriteAuthorizer {
  private readonly authorization = new AdminAuthorizationService();

  constructor(private readonly repo: AppRepository) {}

  authorizeAdmin(trustedOpenid: string): Promise<void> {
    return this.authorization.authorizeAdmin(this.repo, trustedOpenid);
  }

  async listLeagueSeasons(
    trustedOpenid: string | null | undefined,
    query: AdminLeagueSeasonsListQuery,
    serverNow: Date,
  ): Promise<AdminLeagueSeasonItem[]> {
    assertValidServerNow(serverNow);
    const leagues = query.league_id !== null
      ? [assertLeague(query.league_id)]
      : [...SUPPORTED_LEAGUES];
    await this.authorization.requireActiveAdmin(this.repo, trustedOpenid);
    if (this.repo.leagueSeasons === undefined) {
      throw internalError("league_seasons repository port 未配置");
    }

    const items: AdminLeagueSeasonItem[] = [];
    for (const league of leagues) {
      const persistedRows = await this.repo.leagueSeasons.findByLeague(league.league_id);
      const bySeasonId = new Map<string, AdminLeagueSeasonItem>();
      for (const row of persistedRows) {
        bySeasonId.set(row.season_id, presentLeagueSeason(league, row, true));
      }
      const activeSeasonId = activeLeagueSeason(league, serverNow).season_id;
      if (!bySeasonId.has(activeSeasonId)) {
        const placeholder: LeagueSeason = {
          schema_version: SCHEMA_VERSION,
          league_id: league.league_id,
          season_id: activeSeasonId,
          format: leagueSeasonFormat(league),
          schedule_status: "uninitialized",
          completion_status: "open",
          completion_confirmed_at: null,
          reopened_at: null,
          reopen_count: 0,
          ended_at: null,
          manual_override: null,
          champion_team_name: null,
          created_at: serverNow,
          updated_at: serverNow,
        };
        bySeasonId.set(activeSeasonId, presentLeagueSeason(league, placeholder, false));
      }
      const sorted = [...bySeasonId.values()].sort((a, b) => b.season_id.localeCompare(a.season_id));
      items.push(...sorted);
    }
    return items;
  }

  async updateLeagueSeason(
    trustedOpenid: string | null | undefined,
    leagueId: string,
    seasonId: string,
    input: AdminUpdateLeagueSeasonInput,
    serverNow: Date,
  ): Promise<AdminUpdateLeagueSeasonOutcome> {
    const league = assertLeague(leagueId);
    const normalizedSeasonId = assertSeasonId(seasonId);
    const hasManualCompleted = Object.prototype.hasOwnProperty.call(input, "manual_completed") && input.manual_completed !== undefined;
    const hasChampionTeamName = Object.prototype.hasOwnProperty.call(input, "champion_team_name") && input.champion_team_name !== undefined;
    if (!hasManualCompleted && !hasChampionTeamName) {
      throw validationError("至少需要提供 manual_completed 或 champion_team_name");
    }
    if (hasManualCompleted && typeof input.manual_completed !== "boolean") {
      throw validationError("manual_completed 必须为布尔值", { field: "manual_completed" });
    }
    const nextChampion = normalizeChampionTeamName(input.champion_team_name);
    const reason = assertReason(input.reason);
    assertValidServerNow(serverNow);

    return this.repo.withTransaction(async (tx) => {
      const admin = await this.authorization.requireActiveAdmin(tx, trustedOpenid);
      if (tx.leagueSeasons === undefined || tx.adminAuditLogs === undefined) {
        throw internalError("league_seasons 或 admin_audit_logs repository port 未配置");
      }

      const existing = await tx.leagueSeasons.findByKey(league.league_id, normalizedSeasonId);
      const format = leagueSeasonFormat(league);
      const matches = await tx.matches.findByLeagueSeason(league.league_id, normalizedSeasonId);
      const teamIds = tx.seasonTeams
        ? [...new Set((await tx.seasonTeams.findByLeagueSeason(league.league_id, normalizedSeasonId)).map((t) => t.team_id))].sort()
        : [];

      const base: LeagueSeason = existing ?? {
        schema_version: SCHEMA_VERSION,
        league_id: league.league_id,
        season_id: normalizedSeasonId,
        format,
        schedule_status: "uninitialized",
        completion_status: "open",
        completion_confirmed_at: null,
        reopened_at: null,
        reopen_count: 0,
        ended_at: null,
        manual_override: null,
        champion_team_name: null,
        created_at: serverNow,
        updated_at: serverNow,
      };

      const next: LeagueSeason = {
        ...base,
        updated_at: serverNow,
      };

      if (hasChampionTeamName) {
        if (nextChampion != null) {
          next.champion_team_name = nextChampion;
          next.champion_source = "manual";
          next.champion_status = "confirmed";
          next.champion_wikidata_qid =
            existing?.champion_team_name === nextChampion
              ? (existing.champion_wikidata_qid ?? null)
              : null;
          next.champion_next_poll_at = null;
          next.champion_poll_started_at = null;
        } else {
          next.champion_team_name = null;
          next.champion_source = null;
          next.champion_status = "none";
          next.champion_wikidata_qid = null;
          next.champion_poll_started_at = null;
          next.champion_next_poll_at = null;
          next.champion_poll_attempts = 0;
        }
      }

      const finalDecidesSeason = league.is_cup === true || league.league_id === "champions_league";
      if (hasManualCompleted) {
        if (input.manual_completed === true) {
          next.manual_override = {
            confirmed_by: admin.admin_id,
            confirmed_at: serverNow,
            evidence: reason,
          };
          next.completion_status = "completed";
          next.season_phase_state = "completed";
          next.completion_confirmed_at = base.completion_confirmed_at ?? serverNow;
          next.ended_at = base.ended_at ?? computeSeasonEndedAt(matches);
        } else {
          next.manual_override = null;
          if (tx.seasonTeams !== undefined) {
            const evaluated = evaluateLeagueSeason({
              format,
              teamIds,
              matches: markPostponedPastSeasonDeadline(matches, serverNow),
              previous: base,
              now: serverNow,
              final_decides_season: finalDecidesSeason,
            });
            next.schedule_status = evaluated.schedule_status;
            next.completion_status = evaluated.completion_status;
            next.season_phase_state = evaluated.season_phase_state;
            next.completion_confirmed_at = evaluated.completion_confirmed_at;
            next.reopened_at = evaluated.reopened_at;
            next.reopen_count = evaluated.reopen_count;
            next.ended_at = evaluated.completion_status === "completed" ? computeSeasonEndedAt(matches) : null;
          } else {
            next.completion_status = "open";
            next.season_phase_state = "open";
            next.ended_at = null;
          }
          if (!hasChampionTeamName && next.completion_status === "open" && next.champion_source !== "manual") {
            next.champion_status = "none";
            next.champion_team_name = null;
            next.champion_source = null;
            next.champion_wikidata_qid = null;
            next.champion_poll_started_at = null;
            next.champion_next_poll_at = null;
            next.champion_poll_attempts = 0;
          }
        }
      } else if (existing === null && tx.seasonTeams !== undefined) {
        const evaluated = evaluateLeagueSeason({
          format,
          teamIds,
          matches: markPostponedPastSeasonDeadline(matches, serverNow),
          previous: null,
          now: serverNow,
          final_decides_season: finalDecidesSeason,
        });
        next.schedule_status = evaluated.schedule_status;
        next.completion_status = evaluated.completion_status;
        next.season_phase_state = evaluated.season_phase_state;
        next.completion_confirmed_at = evaluated.completion_confirmed_at;
        next.ended_at = evaluated.completion_status === "completed" ? computeSeasonEndedAt(matches) : null;
      }

      if (existing !== null) {
        const overrideChanged = Boolean(existing.manual_override) !== Boolean(next.manual_override);
        const statusChanged = existing.completion_status !== next.completion_status;
        const phaseStateChanged =
          (existing.season_phase_state ?? (existing.completion_status === "completed" ? "completed" : "open")) !==
          (next.season_phase_state ?? (next.completion_status === "completed" ? "completed" : "open"));
        const championChanged = (existing.champion_team_name ?? null) !== (next.champion_team_name ?? null);
        const championSourceChanged = (existing.champion_source ?? null) !== (next.champion_source ?? null);
        const championStatusChanged = (existing.champion_status ?? "none") !== (next.champion_status ?? "none");
        const championPollChanged =
          (existing.champion_next_poll_at?.getTime() ?? null) !== (next.champion_next_poll_at?.getTime() ?? null) ||
          (existing.champion_poll_started_at?.getTime() ?? null) !== (next.champion_poll_started_at?.getTime() ?? null);
        if (!overrideChanged && !statusChanged && !phaseStateChanged && !championChanged &&
          !championSourceChanged && !championStatusChanged && !championPollChanged) {
          throw conflictError("LEAGUE_SEASON_UNCHANGED", "赛季状态与冠军信息未发生变化", {
            league_id: league.league_id,
            season_id: normalizedSeasonId,
          });
        }
        await tx.leagueSeasons.update(next);
      } else {
        await tx.leagueSeasons.insert(next);
      }

      const auditLog: AdminAuditLog = {
        schema_version: SCHEMA_VERSION,
        audit_id: newUuid(),
        admin_id: admin.admin_id,
        action: AdminAuditAction.UpdateLeagueSeason,
        entity_type: ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION[AdminAuditAction.UpdateLeagueSeason],
        entity_id: `${league.league_id}:${normalizedSeasonId}`,
        old_value: existing ? leagueSeasonAuditSnapshot(existing) : null,
        new_value: leagueSeasonAuditSnapshot(next),
        reason,
        created_at: serverNow,
      };
      await tx.adminAuditLogs.insert(auditLog);

      return {
        admin_id: admin.admin_id,
        league_season: next,
        audit_log: auditLog,
      };
    });
  }
}
