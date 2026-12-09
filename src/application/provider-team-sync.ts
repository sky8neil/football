import { activeLeagueSeason, findSupportedLeagueById, SUPPORTED_LEAGUES, type SupportedLeague, type SupportedLeagueId } from "../domain/config.js";
import { AnomalyStatus, AnomalyType, Provider, SCHEMA_VERSION, SyncJobType, TeamStatus } from "../domain/enums.js";
import { internalError, validationError } from "../domain/errors.js";
import { newUuid, deterministicUuid } from "../domain/ids.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import {
  ProviderDataError,
  type ApiFootballTeamQuery,
} from "../provider/http.js";
import type { ApiFootballTeam } from "../provider/types.js";
import { resolveTeamCompetitionTier } from "../domain/cup-tier-policy.js";
import type { Team, TeamProviderMapping } from "../domain/types.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";

export interface ProviderTeamClient {
  getTeams(query: ApiFootballTeamQuery): Promise<readonly ApiFootballTeam[]>;
}

export interface ProviderTeamSyncOutcome {
  kind: "completed";
  teams_read: number;
  teams_created: number;
  teams_unchanged: number;
}

export type ProviderTargetSeasonsInput = Partial<Record<SupportedLeagueId, string | readonly string[]>>;

type TeamSyncUnitOfWork = UnitOfWork & {
  teams: NonNullable<UnitOfWork["teams"]>;
  teamProviderMappings: NonNullable<UnitOfWork["teamProviderMappings"]>;
};

function requireTeamSyncPorts(tx: UnitOfWork): asserts tx is TeamSyncUnitOfWork {
  if (tx.teams === undefined || tx.teamProviderMappings === undefined) {
    throw internalError("Provider 球队同步缺少 teams/team mapping repository port");
  }
}

function assertValidServerNow(serverNow: Date): void {
  if (!(serverNow instanceof Date) || Number.isNaN(serverNow.getTime())) {
    throw validationError("server_now 必须是有效时间", { field: "server_now" });
  }
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const CANONICAL_CLUB_ALIAS_MAP = new Map<string, string>([
  ["inter", "fc internazionale milano"],
  ["internazionale", "fc internazionale milano"],
  ["fc internazionale", "fc internazionale milano"],
  ["aek athens", "pae aek"],
  ["lask", "lask linz"],
  ["psv eindhoven", "psv"],
  ["sporting cp", "sporting clube de portugal"],
  ["borussia m gladbach", "borussia monchengladbach"],
  ["borussia mgladbach", "borussia monchengladbach"],
  ["atletico madrid", "club atletico de madrid"],
  ["real betis", "real betis balompie"],
  ["real sociedad", "real sociedad de futbol"],
  ["espanyol", "rcd espanyol de barcelona"],
  ["celta vigo", "rc celta de vigo"],
  ["rayo vallecano", "rayo vallecano de madrid"],
  ["deportivo de a coruna", "rc deportivo la coruna"],
  ["real racing club", "real racing club de santander"],
  ["rc strasbourg", "rc strasbourg alsace"],
  ["rc lens", "racing club de lens"],
  ["stade brestois", "stade brestois 29"],
]);

const CLUB_AFFIX_TOKENS = new Set([
  "fc", "afc", "cf", "sc", "acf", "ac", "rc", "rcd", "ca", "ud", "ssc", "ss", "us", "as",
  "fk", "sk", "kv", "sv", "tsg", "osc", "sco", "ogc", "aj", "bc", "cfc", "es",
  "football", "club", "calcio", "pae", "rotterdam",
]);

function normalizeTeamBasic(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ø/gi, "o")
    .replace(/ł/gi, "l")
    .replace(/đ/gi, "d")
    .replace(/ı/gi, "i")
    .replace(/ß/g, "ss")
    .toLowerCase()
    .replace(/['’`]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** 规范化队名（去音标/符号/别名映射），供队名复用与重复球队审计共用。 */
export function canonicalAliasKey(name: string): string {
  const basic = normalizeTeamBasic(name);
  return CANONICAL_CLUB_ALIAS_MAP.get(basic) ?? basic;
}

/** 去掉俱乐部前后缀（FC/SC/CA…）与年份后的核心名，供审计做「疑似同队」二级判定。 */
export function normalizeTeamCore(name: string): string {
  return canonicalAliasKey(name)
    .split(" ")
    .filter((tok) => tok.length > 0 && !/^(18\d{2}|19\d{2})$/.test(tok) && !CLUB_AFFIX_TOKENS.has(tok))
    .join(" ");
}

/** 导出供重复球队审计脚本与单测复用的规范核心名。 */
export function teamCoreKey(name: string): string {
  return normalizeTeamCore(name);
}

/** 球队身份隔离异常（候选并列/误配）的确定性 match_id 与 key。 */
export function teamIdentityReviewAnomalyMatchId(
  provider: Provider,
  providerTeamId: string,
): string {
  return deterministicUuid(`team_identity_review:${provider}:${providerTeamId}`);
}

export function teamIdentityReviewAnomalyKey(
  provider: Provider,
  providerTeamId: string,
): string {
  return `${teamIdentityReviewAnomalyMatchId(provider, providerTeamId)}:${AnomalyType.ProviderDataInvalid}`;
}

async function resolveTeamIdentityReview(
  tx: TeamSyncUnitOfWork,
  provider: Provider,
  providerTeamId: string,
  serverNow: Date,
): Promise<void> {
  if (tx.anomalies === undefined) return;
  const key = teamIdentityReviewAnomalyKey(provider, providerTeamId);
  const existing = await tx.anomalies.findByKey(key);
  if (existing === null || existing.status === AnomalyStatus.Resolved) return;
  await tx.anomalies.update({
    ...existing,
    status: AnomalyStatus.Resolved,
    resolved_at: serverNow,
    resolution: "provider_team_sync_mapped",
  });
}

/** canonicalAliasKey 的词元集合，用于词元子集约束。 */
export function teamNameTokens(name: string): string[] {
  return canonicalAliasKey(name)
    .split(" ")
    .filter((token) => token.length > 0);
}

function tokensSubsetEitherWay(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const rightSet = new Set(right);
  const leftSet = new Set(left);
  return leftSet.size <= rightSet.size
    ? [...leftSet].every((token) => rightSet.has(token))
    : [...rightSet].every((token) => leftSet.has(token));
}

function eligibleLeaguePriority(batchLeague: SupportedLeague, existingLeagueId: string): number | null {
  if (existingLeagueId === batchLeague.league_id) return 0;
  const existingLeague = findSupportedLeagueById(existingLeagueId);
  if (
    (batchLeague.parent_league_id !== null && existingLeagueId === batchLeague.parent_league_id) ||
    existingLeague?.parent_league_id === batchLeague.league_id
  ) {
    return 1;
  }
  if (
    batchLeague.parent_league_id !== null &&
    existingLeague?.parent_league_id === batchLeague.parent_league_id
  ) {
    return 2;
  }
  if (
    batchLeague.league_id === "champions_league" &&
    existingLeague !== undefined &&
    !existingLeague.is_cup &&
    existingLeague.league_id !== "chinese_super_league"
  ) {
    return 2;
  }
  if (
    existingLeagueId === "champions_league" &&
    !batchLeague.is_cup &&
    batchLeague.league_id !== "chinese_super_league"
  ) {
    return 3;
  }
  // 欧冠 ↔ 国内杯赛连通：先在杯赛建档、后续打进欧冠的球队可低优先级复用。
  if (
    batchLeague.league_id === "champions_league" &&
    existingLeague?.is_cup === true &&
    String(existingLeague.parent_league_id) !== "chinese_super_league"
  ) {
    return 3;
  }
  if (
    existingLeagueId === "champions_league" &&
    batchLeague.is_cup === true &&
    String(batchLeague.parent_league_id) !== "chinese_super_league"
  ) {
    return 3;
  }
  return null;
}

export type TeamReuseQuarantineReason =
  | "team_reuse_ambiguous"
  | "inactive_team_matched"
  | "inactive_team_mapped";

export interface TeamReuseCandidateSummary {
  team_id: string;
  name: string;
  name_zh: string | null;
  league_id: string;
  status: Team["status"];
}

export type TeamReuseDecision =
  | { kind: "matched"; team: Team }
  | {
      kind: "quarantined";
      reason: TeamReuseQuarantineReason;
      candidates: TeamReuseCandidateSummary[];
    }
  | { kind: "none" };

function candidateSummary(team: Team): TeamReuseCandidateSummary {
  return {
    team_id: team.team_id,
    name: team.name,
    name_zh: team.name_zh ?? null,
    league_id: team.league_id,
    status: team.status,
  };
}

/**
 * 三态复用判定：
 * - matched：安全命中唯一活跃规范队；
 * - quarantined：候选并列 / 命中失活队 / 高风险近邻，交由人工隔离区确认；
 * - none：无任何近似候选，可安全自动建队。
 */
function findTeamReuse(
  candidateTeams: readonly Team[],
  batchLeague: SupportedLeague,
  providerTeamName: string,
): TeamReuseDecision {
  const targetBasic = normalizeTeamBasic(providerTeamName);
  const targetAlias = canonicalAliasKey(providerTeamName);
  const targetCore = normalizeTeamCore(providerTeamName);
  if (targetBasic.length === 0) return { kind: "none" };

  const targetTokens = teamNameTokens(providerTeamName);
  const targetCoreTokens = targetCore.length > 0 ? targetCore.split(" ") : [];
  const singleCoreToken = targetCoreTokens.length === 1 ? targetCoreTokens[0]! : null;
  const hasOtherTokenMatch = (candidate: Team): boolean => {
    if (singleCoreToken === null) return false;
    return candidateTeams.some(
      (other) =>
        other.team_id !== candidate.team_id &&
        other.status === TeamStatus.Active &&
        eligibleLeaguePriority(batchLeague, other.league_id) !== null &&
        teamNameTokens(other.name).includes(singleCoreToken),
    );
  };

  const scored: Array<{
    team: Team;
    hasNameZhRank: number;
    leagueRank: number;
    nameRank: number;
  }> = [];
  const inactiveMatched: Team[] = [];
  const highRisk: Team[] = [];

  for (const team of candidateTeams) {
    const leagueRank = eligibleLeaguePriority(batchLeague, team.league_id);
    if (leagueRank === null) continue;

    const candBasic = normalizeTeamBasic(team.name);
    const candAlias = canonicalAliasKey(team.name);
    const candCore = normalizeTeamCore(team.name);
    const candTokens = teamNameTokens(team.name);

    const exact = candBasic === targetBasic || candAlias === targetAlias;
    const coreEqual = targetCore.length > 0 && candCore === targetCore;
    const subsetSafe = coreEqual &&
      tokensSubsetEitherWay(targetTokens, candTokens) &&
      !hasOtherTokenMatch(team);

    if (team.status === TeamStatus.Active) {
      if (exact) {
        scored.push({ team, hasNameZhRank: team.name_zh != null ? 0 : 1, leagueRank, nameRank: 0 });
      } else if (subsetSafe) {
        scored.push({ team, hasNameZhRank: team.name_zh != null ? 0 : 1, leagueRank, nameRank: 1 });
      } else if (coreEqual) {
        highRisk.push(team);
      }
      continue;
    }

    // 失活候选同样只在“确实命中”时进入隔离区，避免无差别放大。
    if (exact || coreEqual) {
      inactiveMatched.push(team);
    }
  }

  if (scored.length > 0) {
    scored.sort(
      (left, right) =>
        left.hasNameZhRank - right.hasNameZhRank ||
        left.leagueRank - right.leagueRank ||
        left.nameRank - right.nameRank,
    );
    const best = scored[0]!;
    const tied = scored.filter(
      (entry) =>
        entry.hasNameZhRank === best.hasNameZhRank &&
        entry.leagueRank === best.leagueRank &&
        entry.nameRank === best.nameRank,
    );
    if (tied.length === 1) {
      return { kind: "matched", team: best.team };
    }
    return {
      kind: "quarantined",
      reason: "team_reuse_ambiguous",
      candidates: tied.map((entry) => candidateSummary(entry.team)),
    };
  }

  if (inactiveMatched.length > 0) {
    return {
      kind: "quarantined",
      reason: "inactive_team_matched",
      candidates: inactiveMatched.map(candidateSummary),
    };
  }

  if (highRisk.length > 0) {
    const seen = new Set<string>();
    const candidates = highRisk
      .filter((team) => {
        if (seen.has(team.team_id)) return false;
        seen.add(team.team_id);
        return true;
      })
      .map(candidateSummary);
    return {
      kind: "quarantined",
      reason: "team_reuse_ambiguous",
      candidates,
    };
  }

  return { kind: "none" };
}

async function persistTeamQuarantine(
  tx: TeamSyncUnitOfWork,
  parsed: ReturnType<typeof parseProviderTeam>,
  batch: { league: SupportedLeague; seasonId: string },
  decision: Extract<TeamReuseDecision, { kind: "quarantined" }>,
  serverNow: Date,
): Promise<void> {
  if (tx.anomalies === undefined) return;
  const syntheticMatchId = teamIdentityReviewAnomalyMatchId(
    parsed.provider,
    parsed.provider_team_id,
  );
  await persistAnomalyInTransaction(
    tx,
    syntheticMatchId,
    AnomalyType.ProviderDataInvalid,
    { open: true, blocking: false },
    {
      entity_type: "team",
      reason: decision.reason,
      provider: parsed.provider,
      provider_team_id: parsed.provider_team_id,
      provider_team_name: parsed.name,
      league_id: batch.league.league_id,
      season_id: batch.seasonId,
      candidate_team_ids: decision.candidates.map((candidate) => candidate.team_id),
      candidates: decision.candidates,
    },
    serverNow,
  );
}

function parseProviderTeam(raw: ApiFootballTeam): {
  provider: Provider;
  provider_team_id: string;
  name: string;
  name_zh: string | null;
  logo_url: string | null;
} {
  const team = (raw as unknown as { team?: unknown }).team;
  if (typeof team !== "object" || team === null || Array.isArray(team)) {
    throw new ProviderDataError("provider team response missing team fields");
  }

  const fields = team as Record<string, unknown>;
  const id = fields.id;
  const name = fields.name;
  const shortCode = fields.short_code;
  if (
    !(typeof id === "number" && Number.isInteger(id) && id > 0) &&
      !(typeof id === "string" && id.length > 0) ||
    typeof name !== "string" ||
    name.length === 0 ||
    (shortCode !== undefined && shortCode !== null && typeof shortCode !== "string")
  ) {
    throw new ProviderDataError("provider team response contains invalid team fields");
  }

  return {
    provider: raw.provider ?? Provider.ApiFootball,
    provider_team_id: String(id),
    name,
    name_zh: normalizeOptionalString(fields.name_zh),
    logo_url: normalizeOptionalString(fields.logo_url),
  };
}

function resolveLeagueSeasonRequests(
  league: SupportedLeague,
  serverNow: Date,
  targetSeasons?: ProviderTargetSeasonsInput,
): Array<{ seasonId: string; passSeasonId: boolean; isSecondaryProbe: boolean }> {
  const configured = targetSeasons?.[league.league_id];
  if (configured === undefined) {
    return [{ seasonId: activeLeagueSeason(league, serverNow).season_id, passSeasonId: false, isSecondaryProbe: false }];
  }
  const rawList = typeof configured === "string" ? [configured] : configured;
  const deduped = [...new Set(rawList)];
  return deduped.map((seasonId, index) => ({
    seasonId,
    passSeasonId: true,
    isSecondaryProbe: index > 0,
  }));
}

/** 同步目标赛季的 Provider 球队，只在首次发现时创建内部球队且绝不覆盖已有中文名/队徽。 */
export class ProviderTeamSyncService {
  constructor(
    private readonly repo: AppRepository,
    private readonly client: ProviderTeamClient,
  ) {}

  async sync(
    serverNow: Date,
    jobType: typeof SyncJobType.FutureSchedule | typeof SyncJobType.FullScheduleVerify = SyncJobType.FutureSchedule,
    leagueIds?: readonly string[],
    targetSeasons?: ProviderTargetSeasonsInput,
  ): Promise<ProviderTeamSyncOutcome> {
    assertValidServerNow(serverNow);
    const batches: Array<{
      league: SupportedLeague;
      seasonId: string;
      teams: readonly ApiFootballTeam[];
    }> = [];
    let teamsRead = 0;
    const leagues = leagueIds
      ? SUPPORTED_LEAGUES.filter((league) => leagueIds.includes(league.league_id))
      : SUPPORTED_LEAGUES;
    let firstError: unknown;
    let deferredError: ProviderBudgetDeferredError | undefined;
    for (const league of leagues) {
      const seasonRequests = resolveLeagueSeasonRequests(league, serverNow, targetSeasons);
      for (const req of seasonRequests) {
        try {
          const providerTeams = await this.client.getTeams({
            leagueId: league.api_football_league_id,
            leagueKey: league.league_id,
            season: req.seasonId.split("_")[0]!,
            ...(req.passSeasonId ? { seasonId: req.seasonId } : {}),
            jobType,
            serverNow,
          });
          if (!Array.isArray(providerTeams)) {
            throw new ProviderDataError("provider teams response must be an array");
          }
          batches.push({ league, seasonId: req.seasonId, teams: providerTeams });
          teamsRead += providerTeams.length;
        } catch (error) {
          if (!req.isSecondaryProbe) {
            if (firstError === undefined) firstError = error;
            if (deferredError === undefined && error instanceof ProviderBudgetDeferredError) deferredError = error;
          }
          console.warn(JSON.stringify({
            event: req.isSecondaryProbe
              ? "provider_team_sync_season_probe_failed"
              : "provider_team_sync_league_failed",
            job_type: jobType,
            league_id: league.league_id,
            season_id: req.seasonId,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      }
    }
    if (leagues.length > 0 && batches.length === 0 && firstError !== undefined) {
      throw deferredError ?? firstError;
    }

    return this.repo.withTransaction(async (tx) => {
      requireTeamSyncPorts(tx);
      const candidateTeams: Team[] = (await tx.teams.findAll?.()) ?? [];
      let teamsCreated = 0;
      let teamsUnchanged = 0;

      for (const batch of batches) {
        const seasonTeams = await tx.seasonTeams?.findByLeagueSeason(batch.league.league_id, batch.seasonId) ?? [];
        const seasonTeamIds = new Set(seasonTeams.map((team) => team.team_id));
        const ensureSeasonTeam = async (teamId: string, provider: Provider, providerTeamId: string): Promise<void> => {
          if (tx.seasonTeams === undefined || seasonTeamIds.has(teamId)) return;
          seasonTeamIds.add(teamId);
          await tx.seasonTeams.upsertMany([{
            schema_version: SCHEMA_VERSION,
            league_id: batch.league.league_id,
            season_id: batch.seasonId,
            team_id: teamId,
            source: "map_teams",
            provider,
            provider_team_id: providerTeamId,
            created_at: serverNow,
            updated_at: serverNow,
          }]);
        };
        for (const raw of batch.teams) {
          const parsed = parseProviderTeam(raw);
          const existingMapping =
            await tx.teamProviderMappings.findByProviderAndExternalId(
              parsed.provider,
              parsed.provider_team_id,
            );

          if (existingMapping !== null) {
            const existingTeam = await tx.teams.findById(existingMapping.team_id);
            if (existingTeam === null) {
              throw internalError("Provider team mapping 指向不存在的 team");
            }
            if (existingTeam.status !== TeamStatus.Active) {
              await persistTeamQuarantine(
                tx,
                parsed,
                batch,
                {
                  kind: "quarantined",
                  reason: "inactive_team_mapped",
                  candidates: [candidateSummary(existingTeam)],
                },
                serverNow,
              );
              continue;
            }
            // 存量映射球队缺级别时顺手回填；已有值（含人工修正）绝不覆盖。
            if (existingTeam.competition_tier == null) {
              // 优先按球队自身联赛的母联赛推导，避免杯赛队在跨赛事批次中被误标为 3 级。
              const parentLeagueId =
                findSupportedLeagueById(existingTeam.league_id)?.parent_league_id
                ?? batch.league.parent_league_id;
              const tier = resolveTeamCompetitionTier(existingTeam, parentLeagueId);
              const updatedTeam: Team = {
                ...existingTeam,
                competition_tier: tier,
                updated_at: serverNow,
              };
              if (tx.teams.patchFields !== undefined) {
                await tx.teams.patchFields(existingTeam.team_id, {
                  competition_tier: tier,
                  updated_at: serverNow,
                });
              } else if (tx.teams.update !== undefined) {
                await tx.teams.update(updatedTeam);
              }
              const candidateIndex = candidateTeams.findIndex(
                (candidate) => candidate.team_id === existingTeam.team_id,
              );
              if (candidateIndex >= 0) candidateTeams[candidateIndex] = updatedTeam;
            }
            await ensureSeasonTeam(existingMapping.team_id, parsed.provider, parsed.provider_team_id);
            await resolveTeamIdentityReview(
              tx,
              parsed.provider,
              parsed.provider_team_id,
              serverNow,
            );
            teamsUnchanged += 1;
            continue;
          }

          // 自动建队前先按规范化队名复用既有规范队（优先带 name_zh，支持杯赛父联赛与欧冠跨联赛），
          // 拿不准时进入异常隔离区 fail-closed，绝不静默新建重复队。
          const reuse = findTeamReuse(candidateTeams, batch.league, parsed.name);
          if (reuse.kind === "quarantined") {
            await persistTeamQuarantine(tx, parsed, batch, reuse, serverNow);
            continue;
          }
          if (reuse.kind === "matched") {
            const reusableTeam = reuse.team;
            await tx.teamProviderMappings.insert({
              schema_version: SCHEMA_VERSION,
              team_id: reusableTeam.team_id,
              provider: parsed.provider,
              provider_team_id: parsed.provider_team_id,
              created_at: serverNow,
              updated_at: serverNow,
            });
            await ensureSeasonTeam(reusableTeam.team_id, parsed.provider, parsed.provider_team_id);
            await resolveTeamIdentityReview(
              tx,
              parsed.provider,
              parsed.provider_team_id,
              serverNow,
            );
            teamsUnchanged += 1;
            continue;
          }

          const teamId = newUuid();
          const competitionTier = batch.league.is_cup === false
            ? 1
            : resolveTeamCompetitionTier(
                {
                  league_id: batch.league.league_id,
                  name: parsed.name,
                  name_zh: parsed.name_zh,
                  competition_tier: null,
                },
                batch.league.parent_league_id,
              );
          const team: Team = {
            schema_version: SCHEMA_VERSION,
            team_id: teamId,
            league_id: batch.league.league_id,
            name: parsed.name,
            name_zh: parsed.name_zh,
            logo_url: parsed.logo_url,
            short_name: null,
            primary_color: null,
            secondary_color: null,
            competition_tier: competitionTier,
            status: TeamStatus.Active,
            created_at: serverNow,
            updated_at: serverNow,
          };
          const mapping: TeamProviderMapping = {
            schema_version: SCHEMA_VERSION,
            team_id: teamId,
            provider: parsed.provider,
            provider_team_id: parsed.provider_team_id,
            created_at: serverNow,
            updated_at: serverNow,
          };

          await tx.teams.insert(team);
          candidateTeams.push(team);
          await tx.teamProviderMappings.insert(mapping);
          await ensureSeasonTeam(teamId, parsed.provider, parsed.provider_team_id);
          if (team.name_zh == null && tx.anomalies !== undefined) {
            await persistAnomalyInTransaction(
              tx,
              teamId,
              AnomalyType.ProviderDataInvalid,
              { open: true, blocking: false },
              {
                entity_type: "team",
                reason: "team_name_zh_missing",
                team_id: teamId,
                league_id: batch.league.league_id,
                season_id: batch.seasonId,
                provider: parsed.provider,
                provider_team_id: parsed.provider_team_id,
                team_name: parsed.name,
              },
              serverNow,
            );
          }
          teamsCreated += 1;
        }
      }

      return {
        kind: "completed",
        teams_read: teamsRead,
        teams_created: teamsCreated,
        teams_unchanged: teamsUnchanged,
      };
    });
  }
}
