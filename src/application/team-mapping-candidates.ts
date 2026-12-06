import type { Provider } from "../domain/enums.js";
import { activeLeagueSeason, findSupportedLeagueById } from "../domain/config.js";
import type { Team, TeamProviderMapping } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { ApiFootballTeam } from "../provider/types.js";
import type { ProviderSourceId, ProviderSourcesConfig } from "../provider/sources.js";
import {
  auditUpcomingMatchTeamMappings,
  type TeamMappingAuditRepo,
} from "./team-mapping-audit.js";

export type TeamMappingConfidence = "high" | "medium" | "low";

export interface TeamMappingCandidate {
  provider_team_id: string;
  provider_team_name: string;
  confidence: TeamMappingConfidence;
  score: number;
}

export interface TeamMappingCandidateItem {
  team_id: string;
  league_id: string;
  name: string;
  name_zh: string | null;
  upcoming_kickoff_at: string;
  source_id: ProviderSourceId;
  provider: Provider;
  recommended: TeamMappingCandidate | null;
  candidates: TeamMappingCandidate[];
}

export interface TeamMappingCandidatesResult {
  generated_at: string;
  window_hours: number;
  items: TeamMappingCandidateItem[];
  cache_cooldown_seconds?: number;
}

export type TeamMappingFetchTeams = (
  sourceId: ProviderSourceId,
  leagueId: string,
  seasonId: string,
) => Promise<readonly ApiFootballTeam[]>;

export interface TeamMappingCandidatesRepo extends TeamMappingAuditRepo {
  teams?: Pick<NonNullable<AppRepository["teams"]>, "findAll" | "findById">;
  teamProviderMappings?: Pick<
    NonNullable<AppRepository["teamProviderMappings"]>,
    "findAll" | "findByTeamId"
  >;
}

export interface SuggestTeamMappingCandidatesDeps {
  repo: TeamMappingCandidatesRepo;
  sourcesConfig: ProviderSourcesConfig;
  serverNow: Date;
  windowHours?: number;
  leagueId?: string;
  refresh?: boolean;
  fetchTeams: TeamMappingFetchTeams;
  log?: (entry: Record<string, unknown>) => void;
}

const CACHE_TTL_MS = 24 * 3_600_000;
const REFRESH_COOLDOWN_MS = 10 * 60_000;
const TOP_CANDIDATES = 5;
const MIN_CANDIDATE_SCORE = 0.3;

interface TeamListCacheEntry {
  teams: readonly ApiFootballTeam[];
  fetched_at_ms: number;
}

const teamListCache = new Map<string, TeamListCacheEntry>();

/** 测试用：清空模块级 24 小时球队列表缓存。 */
export function resetTeamMappingCandidatesCache(): void {
  teamListCache.clear();
}

export function cacheKeyFor(leagueId: string, sourceId: string): string {
  return `${leagueId}:${sourceId}`;
}

/**
 * 队名归一化：去重音、小写、去 fc/afc/football club、去标点。
 * 与 scripts/providers-map-teams.mjs 的 normalize() 保持同一口径。
 */
export function normalizeTeamName(name: string | null | undefined): string {
  return String(name ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\b(football club|fc|afc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

const ABBREVIATIONS: Readonly<Record<string, string>> = {
  utd: "united",
  man: "manchester",
  st: "saint",
  ath: "athletic",
  intl: "international",
  wanderers: "wanderers",
};

function expandAbbreviations(normalized: string): string {
  return normalized.split(" ").map((token) => ABBREVIATIONS[token] ?? token).join(" ");
}

function levenshtein(left: string, right: string): number {
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (current[j - 1] ?? 0) + 1,
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    previous = current;
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

export function classifyTeamNameScore(score: number): TeamMappingConfidence {
  if (score >= 0.999) return "high";
  if (score >= 0.7) return "medium";
  return "low";
}

/**
 * 队名相似度打分：
 * - 归一化后完全相等 → 1.0（high）
 * - 缩写展开后相等、词集包含、前缀命中 → 0.7~0.9（medium）
 * - 编辑距离 / 词交集兜底 → < 0.7（low）
 */
export function scoreTeamNameCandidate(localName: string, providerName: string): number {
  const left = normalizeTeamName(localName);
  const right = normalizeTeamName(providerName);
  if (left.length === 0 || right.length === 0) return 0;
  if (left === right) return 1;

  const expandedLeft = expandAbbreviations(left);
  const expandedRight = expandAbbreviations(right);
  if (expandedLeft === expandedRight) return 0.9;

  const leftTokens = expandedLeft.split(" ").filter(Boolean);
  const rightTokens = expandedRight.split(" ").filter(Boolean);
  const leftSet = new Set(leftTokens);
  const rightSet = new Set(rightTokens);
  const intersection = [...leftSet].filter((token) => rightSet.has(token)).length;
  const union = new Set([...leftSet, ...rightSet]).size;

  if (intersection > 0 && (intersection === leftSet.size || intersection === rightSet.size)) {
    const ratio = intersection / Math.max(leftSet.size, rightSet.size);
    return 0.8 + 0.1 * ratio;
  }
  if (
    expandedLeft.startsWith(`${expandedRight} `)
    || expandedRight.startsWith(`${expandedLeft} `)
  ) {
    const ratio = Math.min(expandedLeft.length, expandedRight.length)
      / Math.max(expandedLeft.length, expandedRight.length);
    return 0.72 + 0.08 * ratio;
  }

  const distance = levenshtein(expandedLeft, expandedRight);
  const similarity = 1 - distance / Math.max(expandedLeft.length, expandedRight.length);
  const jaccard = union === 0 ? 0 : intersection / union;
  return Math.min(0.69, Math.max(similarity * 0.68, jaccard * 0.65));
}

export function rankTeamNameCandidates(
  localName: string,
  providerTeams: readonly ApiFootballTeam[],
  occupied?: ReadonlySet<string>,
): TeamMappingCandidate[] {
  const scored = providerTeams
    .map((team) => ({
      provider_team_id: String(team.team.id),
      provider_team_name: team.team.name,
      score: scoreTeamNameCandidate(localName, team.team.name),
    }))
    .filter((candidate) => candidate.score >= MIN_CANDIDATE_SCORE)
    .filter((candidate) => occupied?.has(candidate.provider_team_id) !== true)
    .sort(
      (left, right) =>
        right.score - left.score
        || left.provider_team_name.localeCompare(right.provider_team_name)
        || left.provider_team_id.localeCompare(right.provider_team_id),
    )
    .slice(0, TOP_CANDIDATES);
  return scored.map((candidate) => ({
    provider_team_id: candidate.provider_team_id,
    provider_team_name: candidate.provider_team_name,
    confidence: classifyTeamNameScore(candidate.score),
    score: Number(candidate.score.toFixed(3)),
  }));
}

async function loadTeamIndex(
  repo: TeamMappingCandidatesRepo,
  requiredTeamIds: readonly string[],
): Promise<Map<string, Team>> {
  const index = new Map<string, Team>();
  const teams = repo.teams;
  if (teams === undefined) return index;
  if (typeof teams.findAll === "function") {
    for (const team of await teams.findAll()) index.set(team.team_id, team);
    return index;
  }
  if (typeof teams.findById === "function") {
    await Promise.all([...new Set(requiredTeamIds)].map(async (teamId) => {
      const team = await teams.findById!(teamId);
      if (team !== null) index.set(team.team_id, team);
    }));
  }
  return index;
}

async function loadAllMappings(
  repo: TeamMappingCandidatesRepo,
  teamIndex: Map<string, Team>,
): Promise<TeamProviderMapping[]> {
  const mappings = repo.teamProviderMappings;
  if (mappings === undefined) return [];
  if (typeof mappings.findAll === "function") return mappings.findAll();
  if (typeof mappings.findByTeamId === "function") {
    const rows: TeamProviderMapping[] = [];
    for (const teamId of teamIndex.keys()) {
      rows.push(...await mappings.findByTeamId(teamId));
    }
    return rows;
  }
  return [];
}

interface ProviderTeamsLoadResult {
  teams: readonly ApiFootballTeam[];
  cooldownSeconds?: number;
  failed: boolean;
}

async function loadProviderTeams(
  deps: SuggestTeamMappingCandidatesDeps,
  leagueId: string,
  sourceId: ProviderSourceId,
  sourceProvider: Provider,
  seasonId: string,
): Promise<ProviderTeamsLoadResult> {
  const key = cacheKeyFor(leagueId, sourceId);
  const nowMs = deps.serverNow.getTime();
  const cached = teamListCache.get(key);
  if (cached !== undefined && nowMs - cached.fetched_at_ms < CACHE_TTL_MS) {
    if (deps.refresh !== true) {
      return { teams: cached.teams, failed: false };
    }
    const age = nowMs - cached.fetched_at_ms;
    if (age < REFRESH_COOLDOWN_MS) {
      return {
        teams: cached.teams,
        cooldownSeconds: Math.max(1, Math.ceil((REFRESH_COOLDOWN_MS - age) / 1000)),
        failed: false,
      };
    }
  }
  try {
    const teams = await deps.fetchTeams(sourceId, leagueId, seasonId);
    teamListCache.set(key, { teams, fetched_at_ms: nowMs });
    return { teams, failed: false };
  } catch (error) {
    deps.log?.({
      event: "team_mapping_candidate_fetch_failed",
      severity: "warn",
      source_id: sourceId,
      provider: sourceProvider,
      league_id: leagueId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { teams: [], failed: true };
  }
}

export async function suggestTeamMappingCandidates(
  deps: SuggestTeamMappingCandidatesDeps,
): Promise<TeamMappingCandidatesResult> {
  const windowHours = deps.windowHours ?? 48;
  const audit = await auditUpcomingMatchTeamMappings({
    repo: deps.repo,
    sourcesConfig: deps.sourcesConfig,
    serverNow: deps.serverNow,
    windowHours,
    ...(deps.leagueId === undefined ? {} : { leagueId: deps.leagueId }),
  });

  const requiredTeamIds = [...new Set(audit.items.flatMap((item) =>
    item.missing_sources.flatMap((source) => source.missing_team_ids)))];
  const teamIndex = await loadTeamIndex(deps.repo, requiredTeamIds);
  const allMappings = await loadAllMappings(deps.repo, teamIndex);

  const requirements = new Map<string, {
    teamId: string;
    leagueId: string;
    sourceId: ProviderSourceId;
    provider: Provider;
    kickoffMs: number;
  }>();
  for (const item of audit.items) {
    const kickoffMs = new Date(item.kickoff_at).getTime();
    for (const source of item.missing_sources) {
      for (const teamId of source.missing_team_ids) {
        const key = `${item.league_id}:${source.source_id}:${teamId}`;
        const existing = requirements.get(key);
        if (existing === undefined || kickoffMs < existing.kickoffMs) {
          requirements.set(key, {
            teamId,
            leagueId: item.league_id,
            sourceId: source.source_id as ProviderSourceId,
            provider: source.provider,
            kickoffMs,
          });
        }
      }
    }
  }

  const providerTeamsByKey = new Map<string, readonly ApiFootballTeam[]>();
  const fetchedByLeagueSource = new Map<string, { sourceId: ProviderSourceId; provider: Provider; leagueId: string }>();
  for (const requirement of requirements.values()) {
    const key = cacheKeyFor(requirement.leagueId, requirement.sourceId);
    if (fetchedByLeagueSource.has(key)) continue;
    fetchedByLeagueSource.set(key, {
      sourceId: requirement.sourceId,
      provider: requirement.provider,
      leagueId: requirement.leagueId,
    });
  }

  let cacheCooldownSeconds: number | undefined;
  for (const [key, entry] of fetchedByLeagueSource) {
    const league = findSupportedLeagueById(entry.leagueId);
    const seasonId = league === undefined
      ? ""
      : activeLeagueSeason(league, deps.serverNow).season_id;
    const loaded = await loadProviderTeams(
      deps,
      entry.leagueId,
      entry.sourceId,
      entry.provider,
      seasonId,
    );
    providerTeamsByKey.set(key, loaded.teams);
    if (loaded.cooldownSeconds !== undefined) {
      cacheCooldownSeconds = Math.max(cacheCooldownSeconds ?? 0, loaded.cooldownSeconds);
    }
  }

  const items: TeamMappingCandidateItem[] = [];
  for (const requirement of requirements.values()) {
    const team = teamIndex.get(requirement.teamId);
    const localName = team?.name ?? requirement.teamId;
    const key = cacheKeyFor(requirement.leagueId, requirement.sourceId);
    const providerTeams = providerTeamsByKey.get(key) ?? [];
    const occupied = new Set(
      allMappings
        .filter((mapping) => mapping.provider === requirement.provider)
        .filter((mapping) => mapping.team_id !== requirement.teamId)
        // findAll 路径能拿到全量球队，按联赛收窄；findById 降级路径只加载了缺映射球队，
        // 其余球队无法判断联赛，只能按同一 provider 全局判重，避免漏掉已占用编号。
        .filter((mapping) => {
          const mappedTeam = teamIndex.get(mapping.team_id);
          return mappedTeam === undefined || mappedTeam.league_id === requirement.leagueId;
        })
        .map((mapping) => mapping.provider_team_id),
    );
    const candidates = rankTeamNameCandidates(localName, providerTeams, occupied);
    items.push({
      team_id: requirement.teamId,
      league_id: requirement.leagueId,
      name: localName,
      name_zh: team?.name_zh ?? null,
      upcoming_kickoff_at: new Date(requirement.kickoffMs).toISOString(),
      source_id: requirement.sourceId,
      provider: requirement.provider,
      recommended: candidates[0] ?? null,
      candidates,
    });
  }

  items.sort(
    (left, right) =>
      left.upcoming_kickoff_at.localeCompare(right.upcoming_kickoff_at)
      || left.league_id.localeCompare(right.league_id)
      || left.source_id.localeCompare(right.source_id)
      || left.name.localeCompare(right.name),
  );

  return {
    generated_at: deps.serverNow.toISOString(),
    window_hours: windowHours,
    items,
    ...(cacheCooldownSeconds === undefined ? {} : { cache_cooldown_seconds: cacheCooldownSeconds }),
  };
}
