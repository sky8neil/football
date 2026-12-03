/**
 * 后台管理台比赛检索（支撑「比赛状态控制」Tab）。
 */
import { MatchStatus, type MatchStatus as MatchStatusType } from "../domain/enums.js";
import { findSupportedLeagueById, SUPPORTED_LEAGUES } from "../domain/config.js";
import { internalError, validationError } from "../domain/errors.js";
import { isValidUuid } from "../domain/ids.js";
import type { Match, Team } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { AdminAuthorizationService } from "./admin.js";
import { resolveControlMode } from "./manual-match-control.js";
import { assertValidServerNow } from "./period-finalize.js";

const DEFAULT_WINDOW_HOUR_MS = 6;
const DEFAULT_WINDOW_FUTURE_HOUR_MS = 48;
const MAX_WINDOW_SPAN_MS = 90 * 24 * 60 * 60_000;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;

export interface AdminMatchListQuery {
  league_id?: unknown;
  status?: unknown;
  control_mode?: unknown;
  from?: unknown;
  to?: unknown;
  q?: unknown;
  limit?: unknown;
}

export interface NormalizedAdminMatchListQuery {
  league_id: string | null;
  status: MatchStatusType | null;
  control_mode: "auto" | "manual" | null;
  from: Date;
  to: Date;
  q: string | null;
  limit: number;
}

export interface AdminMatchListItem {
  match: Match;
  home_team: Team | null;
  away_team: Team | null;
  open_blocking_anomaly_count: number;
}

const MATCH_STATUSES: ReadonlySet<string> = new Set(Object.values(MatchStatus));
const CONTROL_MODES: ReadonlySet<string> = new Set(["auto", "manual"]);

function parseDate(value: unknown, field: string, fallback: Date): Date {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") {
    throw validationError(`${field} 必须是 ISO-8601 时间字符串`, { field });
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw validationError(`${field} 必须是有效时间`, { field });
  }
  return date;
}

export function normalizeAdminMatchListQuery(
  query: AdminMatchListQuery,
  serverNow: Date,
): NormalizedAdminMatchListQuery {
  assertValidServerNow(serverNow);

  let leagueId: string | null = null;
  if (query.league_id !== undefined && query.league_id !== null && query.league_id !== "") {
    if (typeof query.league_id !== "string" || findSupportedLeagueById(query.league_id) === undefined) {
      throw validationError("league_id 不在支持范围内", { field: "league_id" });
    }
    leagueId = query.league_id;
  }

  let status: MatchStatusType | null = null;
  if (query.status !== undefined && query.status !== null && query.status !== "") {
    if (typeof query.status !== "string" || !MATCH_STATUSES.has(query.status)) {
      throw validationError("status 不是合法的比赛状态", { field: "status" });
    }
    status = query.status as MatchStatusType;
  }

  let controlMode: "auto" | "manual" | null = null;
  if (query.control_mode !== undefined && query.control_mode !== null && query.control_mode !== "") {
    if (typeof query.control_mode !== "string" || !CONTROL_MODES.has(query.control_mode)) {
      throw validationError("control_mode 必须为 auto 或 manual", { field: "control_mode" });
    }
    controlMode = query.control_mode as "auto" | "manual";
  }

  const from = parseDate(
    query.from,
    "from",
    new Date(serverNow.getTime() - DEFAULT_WINDOW_HOUR_MS * 60 * 60_000),
  );
  const to = parseDate(
    query.to,
    "to",
    new Date(serverNow.getTime() + DEFAULT_WINDOW_FUTURE_HOUR_MS * 60 * 60_000),
  );
  if (to.getTime() < from.getTime()) {
    throw validationError("to 必须晚于 from", { field: "to" });
  }
  if (to.getTime() - from.getTime() > MAX_WINDOW_SPAN_MS) {
    throw validationError("时间跨度不能超过 90 天", { field: "to" });
  }

  let q: string | null = null;
  if (query.q !== undefined && query.q !== null && query.q !== "") {
    if (typeof query.q !== "string" || query.q.length > 100) {
      throw validationError("q 长度必须为 1..100", { field: "q" });
    }
    q = query.q.trim();
    if (q.length === 0) q = null;
  }

  let limit = DEFAULT_LIMIT;
  if (query.limit !== undefined && query.limit !== null && query.limit !== "") {
    const parsed = typeof query.limit === "number" ? query.limit : Number(query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
      throw validationError("limit 必须是 1..100 的整数", { field: "limit" });
    }
    limit = parsed;
  }

  return {
    league_id: leagueId,
    status,
    control_mode: controlMode,
    from,
    to,
    q,
    limit,
  };
}

function teamNames(team: Team | null): string[] {
  if (team === null) return [];
  return [team.name, team.name_zh ?? ""].filter((value) => value.length > 0);
}

function matchesQuery(
  match: Match,
  homeTeam: Team | null,
  awayTeam: Team | null,
  q: string | null,
): boolean {
  if (q === null) return true;
  const needle = q.toLowerCase();
  if (match.match_id.toLowerCase().includes(needle)) return true;
  return [...teamNames(homeTeam), ...teamNames(awayTeam)].some((name) =>
    name.toLowerCase().includes(needle),
  );
}

export class AdminMatchesService {
  private readonly authorization = new AdminAuthorizationService();

  constructor(private readonly repo: AppRepository) {}

  authorizeAdmin(trustedOpenid: string): Promise<void> {
    return this.authorization.authorizeAdmin(this.repo, trustedOpenid);
  }

  async listMatches(
    trustedOpenid: string | null | undefined,
    rawQuery: AdminMatchListQuery,
    serverNow: Date,
  ): Promise<AdminMatchListItem[]> {
    if (typeof trustedOpenid === "string" && trustedOpenid.length > 0) {
      // 事务外只读授权（保持与其它只读管理接口一致）。
      await this.authorization.authorizeAdmin(this.repo, trustedOpenid);
    }
    const query = normalizeAdminMatchListQuery(rawQuery, serverNow);

    const fetchLimit = query.q !== null
      ? 2000
      : Math.min(Math.max(query.limit * 5, query.limit), 500);
    let matches: Match[];
    if (this.repo.matches.findByKickoffWindow !== undefined) {
      matches = await this.repo.matches.findByKickoffWindow({
        from: query.from,
        to: query.to,
        league_id: query.league_id,
        status: query.status,
        control_mode: query.control_mode,
        limit: fetchLimit,
      });
    } else {
      const leagues = query.league_id === null
        ? SUPPORTED_LEAGUES.map((league) => league.league_id)
        : [query.league_id];
      const collected = new Map<string, Match>();
      for (const leagueId of leagues) {
        for (const match of await this.repo.matches.findByLeague(leagueId)) {
          collected.set(match.match_id, match);
        }
      }
      matches = [...collected.values()];
    }

    const teamIds = new Set<string>();
    for (const match of matches) {
      teamIds.add(match.home_team_id);
      teamIds.add(match.away_team_id);
    }
    const teams = await this.loadTeams([...teamIds]);

    const filtered = matches
      .filter((match) => match.superseded_by == null)
      .filter((match) => match.kickoff_at.getTime() >= query.from.getTime())
      .filter((match) => match.kickoff_at.getTime() <= query.to.getTime())
      .filter((match) => query.status === null || match.match_status === query.status)
      .filter(
        (match) =>
          query.control_mode === null ||
          resolveControlMode(match) === query.control_mode,
      )
      .filter((match) =>
        matchesQuery(
          match,
          teams.get(match.home_team_id) ?? null,
          teams.get(match.away_team_id) ?? null,
          query.q,
        ),
      )
      .sort((left, right) => right.kickoff_at.getTime() - left.kickoff_at.getTime())
      .slice(0, query.limit);

    return Promise.all(
      filtered.map(async (match) => ({
        match,
        home_team: teams.get(match.home_team_id) ?? null,
        away_team: teams.get(match.away_team_id) ?? null,
        open_blocking_anomaly_count: await this.countBlockingAnomalies(match.match_id),
      })),
    );
  }

  private async loadTeams(teamIds: readonly string[]): Promise<Map<string, Team>> {
    const teams = this.repo.teams;
    if (teams === undefined) {
      throw internalError("teams repository port 未配置");
    }
    if (teamIds.length === 0) return new Map();
    if (teams.findByIds !== undefined) {
      return teams.findByIds(teamIds);
    }
    if (teams.findAll !== undefined) {
      const all = await teams.findAll();
      const wanted = new Set(teamIds);
      return new Map(all.filter((team) => wanted.has(team.team_id)).map((team) => [team.team_id, team]));
    }
    const result = new Map<string, Team>();
    for (const teamId of teamIds) {
      const team = await teams.findById(teamId);
      if (team !== null) result.set(teamId, team);
    }
    return result;
  }

  private async countBlockingAnomalies(matchId: string): Promise<number> {
    const anomalies = this.repo.anomalies;
    if (anomalies === undefined) return 0;
    const open = await anomalies.findOpenBlockingByMatch(matchId);
    return open.filter((anomaly) => anomaly.blocking).length;
  }
}

export function assertAdminMatchId(value: unknown): string {
  if (typeof value !== "string" || !isValidUuid(value)) {
    throw validationError("match_id 必须为 UUID v4", { field: "match_id" });
  }
  return value;
}
