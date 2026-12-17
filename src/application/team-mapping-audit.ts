import { MatchStatus, type Provider } from "../domain/enums.js";
import { activeLeagueSeason, findSupportedLeagueById, SUPPORTED_LEAGUES } from "../domain/config.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { ProviderSource, ProviderSourcesConfig } from "../provider/sources.js";

export const TEAM_MAPPING_AUDIT_DEFAULT_WINDOW_HOURS = 48;
const MAX_MATCHES_PER_AUDIT = 2000;

/** 会影响比赛观测/赛果的排期角色；只要任一角色启用就要求球队映射齐全。 */
const OBSERVATION_ROLES = ["schedule", "kickoff", "live", "result"] as const;

export interface TeamMappingAuditMissingSource {
  source_id: string;
  provider: Provider;
  missing_team_ids: string[];
}

export interface TeamMappingAuditItem {
  match_id: string;
  league_id: string;
  kickoff_at: string;
  missing_sources: TeamMappingAuditMissingSource[];
}

export interface TeamMappingAuditResult {
  window_hours: number;
  missing_match_count: number;
  items: TeamMappingAuditItem[];
}

export interface TeamMappingAuditRepo {
  matches: Pick<AppRepository["matches"], "findByKickoffWindow" | "findBySeason">;
  teamProviderMappings?: Pick<
    NonNullable<AppRepository["teamProviderMappings"]>,
    "findAll" | "findByTeamId"
  >;
}

export interface AuditUpcomingMatchTeamMappingsDeps {
  repo: TeamMappingAuditRepo;
  sourcesConfig: ProviderSourcesConfig;
  serverNow: Date;
  windowHours?: number;
  leagueId?: string;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * 选出某联赛当前仍参与排期/开球/直播/赛果的源。
 *
 * 文档原话是 schedule 角色，但球队映射缺失同时会让 kickoff/live/result 拉取失败
 * （例如英超 5d 的 schedule=disabled、kickoff/live/result=primary）。只看 schedule
 * 会把 5d/of 这类真正会缺队的源漏掉，因此这里按「任一观测角色启用」判断。
 */
export function activeSourcesForLeague(
  sourcesConfig: ProviderSourcesConfig,
  leagueId: string,
): ProviderSource[] {
  return sourcesConfig.sources.filter((source) => {
    const entry = source.leagues?.find((league) => league.league_id === leagueId);
    if (entry === undefined) return false;
    return OBSERVATION_ROLES.some((role) => {
      const value = entry.roles[role];
      return value !== "disabled" && value !== "archive_only";
    });
  });
}

function windowBounds(serverNow: Date, windowHours: number): { from: Date; to: Date; windowHours: number } {
  const hours = Number.isFinite(windowHours) && windowHours > 0
    ? windowHours
    : TEAM_MAPPING_AUDIT_DEFAULT_WINDOW_HOURS;
  return {
    from: serverNow,
    to: new Date(serverNow.getTime() + hours * 3_600_000),
    windowHours: hours,
  };
}

function inWindow(match: Match, from: Date, to: Date): boolean {
  const kickoff = match.kickoff_at.getTime();
  return kickoff >= from.getTime() && kickoff <= to.getTime();
}

/**
 * 查询开球时间落在 [now, now + windowHours] 的 Scheduled 且未被取代的比赛。
 * 优先使用仓储的 findByKickoffWindow；缺失时按联赛当季 findBySeason 回退。
 */
export async function listUpcomingScheduledMatches(
  repo: TeamMappingAuditRepo,
  serverNow: Date,
  windowHours: number,
  leagueId?: string,
): Promise<Match[]> {
  const { from, to } = windowBounds(serverNow, windowHours);
  let matches: Match[];
  if (typeof repo.matches.findByKickoffWindow === "function") {
    matches = await repo.matches.findByKickoffWindow({
      from,
      to,
      // 状态在下方统一过滤：窗口内 Scheduled 与 Postponed 都要纳入巡检。
      ...(leagueId === undefined ? {} : { league_id: leagueId }),
      limit: MAX_MATCHES_PER_AUDIT,
    });
  } else {
    if (typeof repo.matches.findBySeason !== "function") return [];
    const supportedLeagues = leagueId === undefined
      ? SUPPORTED_LEAGUES.map((league) => league.league_id)
      : [leagueId];
    const seasonIds = new Set<string>();
    for (const id of supportedLeagues) {
      const league = findSupportedLeagueById(id);
      if (league === undefined) continue;
      seasonIds.add(activeLeagueSeason(league, serverNow).season_id);
    }
    const collected: Match[] = [];
    for (const seasonId of seasonIds) {
      collected.push(...await repo.matches.findBySeason(seasonId));
    }
    matches = collected;
  }
  const seen = new Set<string>();
  return matches
    .filter((match) => match.superseded_by == null)
    // 未来窗口内被标记 Postponed 但尚未改期的场次同样需要映射，否则恢复后立刻又缺数据。
    .filter((match) =>
      match.match_status === MatchStatus.Scheduled
      || match.match_status === MatchStatus.Postponed)
    .filter((match) => leagueId === undefined || match.league_id === leagueId)
    .filter((match) => inWindow(match, from, to))
    .filter((match) => {
      if (seen.has(match.match_id)) return false;
      seen.add(match.match_id);
      return true;
    })
    .sort(
      (left, right) =>
        left.kickoff_at.getTime() - right.kickoff_at.getTime()
        || left.match_id.localeCompare(right.match_id),
    );
}

async function buildMappedProvidersByTeam(
  repo: TeamMappingAuditRepo,
  teamIds: readonly string[],
): Promise<Map<string, Set<Provider>>> {
  const result = new Map<string, Set<Provider>>();
  const mappings = repo.teamProviderMappings;
  if (mappings === undefined) return result;
  if (typeof mappings.findAll === "function") {
    for (const mapping of await mappings.findAll()) {
      const set = result.get(mapping.team_id) ?? new Set<Provider>();
      set.add(mapping.provider);
      result.set(mapping.team_id, set);
    }
    return result;
  }
  if (typeof mappings.findByTeamId === "function") {
    await Promise.all(teamIds.map(async (teamId) => {
      const rows = await mappings.findByTeamId!(teamId);
      if (rows.length === 0) return;
      result.set(teamId, new Set(rows.map((row) => row.provider)));
    }));
  }
  return result;
}

export async function auditUpcomingMatchTeamMappings(
  deps: AuditUpcomingMatchTeamMappingsDeps,
): Promise<TeamMappingAuditResult> {
  const { windowHours } = windowBounds(
    deps.serverNow,
    deps.windowHours ?? TEAM_MAPPING_AUDIT_DEFAULT_WINDOW_HOURS,
  );
  const matches = await listUpcomingScheduledMatches(
    deps.repo,
    deps.serverNow,
    windowHours,
    deps.leagueId,
  );
  const teamIds = [...new Set(matches.flatMap((match) => [match.home_team_id, match.away_team_id]))];
  const mappedProviders = await buildMappedProvidersByTeam(deps.repo, teamIds);

  const items: TeamMappingAuditItem[] = [];
  for (const match of matches) {
    const sources = activeSourcesForLeague(deps.sourcesConfig, match.league_id);
    if (sources.length === 0) continue;
    const missingSources: TeamMappingAuditMissingSource[] = [];
    for (const source of sources) {
      const missingTeamIds: string[] = [];
      for (const teamId of [match.home_team_id, match.away_team_id]) {
        const providers = mappedProviders.get(teamId);
        if (providers === undefined || !providers.has(source.provider)) {
          if (!missingTeamIds.includes(teamId)) missingTeamIds.push(teamId);
        }
      }
      if (missingTeamIds.length > 0) {
        missingSources.push({
          source_id: source.source_id,
          provider: source.provider,
          missing_team_ids: missingTeamIds,
        });
      }
    }
    if (missingSources.length === 0) continue;
    missingSources.sort((left, right) => left.source_id.localeCompare(right.source_id));
    items.push({
      match_id: match.match_id,
      league_id: match.league_id,
      kickoff_at: match.kickoff_at.toISOString(),
      missing_sources: missingSources,
    });
  }

  const result: TeamMappingAuditResult = {
    window_hours: windowHours,
    missing_match_count: items.length,
    items,
  };
  if (items.length > 0) {
    deps.log?.({
      event: "upcoming_match_team_mapping_missing",
      severity: "warn",
      window_hours: windowHours,
      missing_match_count: items.length,
      items,
    });
  }
  return result;
}
