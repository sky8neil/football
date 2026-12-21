import { AnomalyStatus, AnomalyType, SCHEMA_VERSION } from "../domain/enums.js";
import { deterministicUuid, newUuid } from "../domain/ids.js";
import type { Provider } from "../domain/enums.js";
import type { Anomaly, Match, MatchProviderMapping } from "../domain/types.js";
import { activeLeagueSeason, findSupportedLeagueByProviderId, type ProviderLeagueRefs } from "../domain/config.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { normalizeFixture, type NormalizedFixture } from "../provider/fixture-mapper.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { resolveEffectiveMatch } from "./match-identity.js";
import { unlinkedSnapshotThrottle } from "./snapshot-throttle.js";

const CROSS_SOURCE_PROVIDERS = new Set<Provider>(["5dollar", "openfoot", "sportapi", "bsd", "api_football"]);
const warnedMissingTeamMappings = new Set<string>();

export function missingTeamMappingAnomalyMatchId(provider: Provider, providerTeamId: string): string {
  return deterministicUuid(`team_mapping_missing:${provider}:${providerTeamId}`);
}

export function missingTeamMappingAnomalyKey(provider: Provider, providerTeamId: string): string {
  return `${missingTeamMappingAnomalyMatchId(provider, providerTeamId)}:${AnomalyType.ProviderDataInvalid}`;
}

/**
 * 交叉核对时用于对齐本地比赛与 provider fixture 的 kickoff 容忍度（毫秒）。
 *
 * 中超单独放宽到 90 分钟：openfoot 对**不实行夏令时**的联赛（中国）错误地套用了
 * 欧洲夏令时，导致其 kickoff 在 DST 窗口内比主源 bsd 晚整 60 分钟。
 * 实测 2026 中超赛季：208/240 场偏移 +60 分钟且全部落在欧洲 DST 窗口内，
 * 32/240 场零偏移且全部在窗口外；同期 EPL 380/380 场零偏移（欧洲夏令时本身合法）。
 * 上游 provider 修复后可把中超收紧回 5 分钟。
 *
 * 放宽不引入歧义：同一赛季内同一 (主队, 客队) 对只可能因延期出现两条记录，
 * 实测最短间隔 3 天，远超 90 分钟。
 */
const CROSS_SOURCE_KICKOFF_TOLERANCE_MS: Readonly<Record<string, number>> = {
  chinese_super_league: 90 * 60_000,
};

const DEFAULT_CROSS_SOURCE_KICKOFF_TOLERANCE_MS = 30 * 60_000;
const MAX_CROSS_SOURCE_KICKOFF_DELTA_MS = Math.max(
  DEFAULT_CROSS_SOURCE_KICKOFF_TOLERANCE_MS,
  ...Object.values(CROSS_SOURCE_KICKOFF_TOLERANCE_MS),
);

export interface MatchFixtureObserverRepo {
  matchProviderMappings: {
    findByMatchId(matchId: string): Promise<MatchProviderMapping[]>;
    findByProviderAndExternalId?: NonNullable<AppRepository["matchProviderMappings"]>["findByProviderAndExternalId"];
    insert?: NonNullable<AppRepository["matchProviderMappings"]>["insert"];
  };
  teamProviderMappings?: AppRepository["teamProviderMappings"];
  matches?: {
    findBySeason?: AppRepository["matches"]["findBySeason"];
    findById?: AppRepository["matches"]["findById"];
  };
  providerSnapshots?: AppRepository["providerSnapshots"];
  anomalies?: AppRepository["anomalies"];
  withTransaction?: AppRepository["withTransaction"];
}

export interface FindFixtureForMatchParams {
  repo: MatchFixtureObserverRepo;
  match: Match;
  fixtures: readonly ApiFootballFixture[];
  serverNow: Date;
  expectedProvider?: Provider;
  providerLeagueRefs?: ProviderLeagueRefs;
}

function fixtureMatchesMapping(raw: ApiFootballFixture, mapping: MatchProviderMapping): boolean {
  return String(raw.fixture?.id) === mapping.provider_match_id
    && (raw.provider ?? "api_football") === mapping.provider;
}

/**
 * 公共跨源 fixture 匹配：先按既有 match_provider_mappings 精确命中；
 * 未命中且仓储具备 team_provider_mappings 等端口时，复用 ensureCrossSourceMatchMapping 回退对齐并回写映射。
 */
export async function findFixtureForMatch(
  params: FindFixtureForMatchParams,
): Promise<ApiFootballFixture | undefined> {
  const { repo, match, fixtures, serverNow, expectedProvider, providerLeagueRefs } = params;
  const allMappings = await repo.matchProviderMappings.findByMatchId(match.match_id);
  const mappings = expectedProvider === undefined
    ? allMappings
    : allMappings.filter((mapping) => mapping.provider === expectedProvider);
  const exact = fixtures.find((item) => mappings.some((mapping) => fixtureMatchesMapping(item, mapping)));
  if (exact !== undefined) return exact;

  const mappingPort = repo.matchProviderMappings;
  if (
    repo.teamProviderMappings === undefined ||
    repo.matches?.findBySeason === undefined ||
    mappingPort.findByProviderAndExternalId === undefined ||
    mappingPort.insert === undefined
  ) {
    return undefined;
  }

  const crossRepo = repo as AppRepository;
  const candidateIds = new Set([match.match_id]);
  for (const raw of fixtures) {
    if (expectedProvider !== undefined && (raw.provider ?? "api_football") !== expectedProvider) {
      continue;
    }
    const normalized = normalizeFixture(raw, providerLeagueRefs, serverNow, match.season_id);
    if (normalized.entityFailed || normalized.fixture.kickoffAt === null) continue;
    if (
      Math.abs(match.kickoff_at.getTime() - normalized.fixture.kickoffAt.getTime()) >
      MAX_CROSS_SOURCE_KICKOFF_DELTA_MS
    ) {
      continue;
    }
    const crossMatch = await ensureCrossSourceMatchMapping(
      crossRepo,
      normalized.fixture,
      serverNow,
      candidateIds,
      providerLeagueRefs,
      match.season_id,
    );
    if (crossMatch.match_id === match.match_id) {
      return raw;
    }
  }
  return undefined;
}

export async function ensureCrossSourceMatchMapping(
  repo: AppRepository,
  fixture: NormalizedFixture,
  now: Date,
  candidateMatchIds?: ReadonlySet<string>,
  providerLeagueRefs?: ProviderLeagueRefs,
  seasonId?: string,
): Promise<{
  match_id: string | null;
  reason: "mapped" | "unlinked" | "ambiguous" | "not_secondary";
  /** 数据库映射里记录的原 match_id（合并前编号），供重核授权按原编号判定。 */
  originalMatchId?: string;
}> {
  const provider = fixture.provider as Provider | undefined;
  if (!provider || !CROSS_SOURCE_PROVIDERS.has(provider)) return { match_id: null, reason: "not_secondary" };
  const mappings = repo.matchProviderMappings;
  const teams = repo.teamProviderMappings;
  if (!mappings || !teams || fixture.kickoffAt === null) return { match_id: null, reason: "unlinked" };
  const external = await mappings.findByProviderAndExternalId(provider, fixture.providerMatchId);
  if (external) {
    if (typeof repo.matches?.findById === "function") {
      const effective = await resolveEffectiveMatch(repo, external.match_id);
      return effective
        ? { match_id: effective.match_id, reason: "mapped", originalMatchId: external.match_id }
        : { match_id: null, reason: "unlinked" };
    }
    return { match_id: external.match_id, reason: "mapped", originalMatchId: external.match_id };
  }
  const supportedLeague = findSupportedLeagueByProviderId(fixture.leagueProviderId, provider, providerLeagueRefs);
  if (!supportedLeague) return { match_id: null, reason: "unlinked" };
  const [home, away] = await Promise.all([
    teams.findByProviderAndExternalId(provider, fixture.homeTeamProviderId),
    teams.findByProviderAndExternalId(provider, fixture.awayTeamProviderId),
  ]);
  if (!home || !away) {
    if (!home) {
      const outcome = await persistMissingTeamMappingAnomaly(repo, provider, supportedLeague.league_id, fixture, "home", now);
      warnMissingTeamMapping(provider, fixture, "home", outcome);
    }
    if (!away) {
      const outcome = await persistMissingTeamMappingAnomaly(repo, provider, supportedLeague.league_id, fixture, "away", now);
      warnMissingTeamMapping(provider, fixture, "away", outcome);
    }
    await recordUnlinked(repo, provider, fixture, now, "team_mapping_missing");
    return { match_id: null, reason: "unlinked" };
  }
  const candidates = (await repo.matches.findBySeason(seasonId ?? activeLeagueSeason(supportedLeague, now).season_id)).filter((match) => {
    if (match.superseded_by != null) return false;
    if (match.league_id !== supportedLeague.league_id || match.home_team_id !== home.team_id || match.away_team_id !== away.team_id) return false;
    if (candidateMatchIds && !candidateMatchIds.has(match.match_id)) return false;
    const tolerance = CROSS_SOURCE_KICKOFF_TOLERANCE_MS[match.league_id]
      ?? DEFAULT_CROSS_SOURCE_KICKOFF_TOLERANCE_MS;
    return Math.abs(match.kickoff_at.getTime() - fixture.kickoffAt!.getTime()) <= tolerance;
  });
  if (candidates.length !== 1) {
    if (candidates.length > 1 || candidateMatchIds === undefined) {
      await recordUnlinked(repo, provider, fixture, now, candidates.length > 1 ? "ambiguous" : "no_match");
    }
    return { match_id: null, reason: candidates.length > 1 ? "ambiguous" : "unlinked" };
  }
  const match = candidates[0]!;
  const mapping: MatchProviderMapping = {
    schema_version: SCHEMA_VERSION,
    match_id: match.match_id,
    provider,
    provider_match_id: fixture.providerMatchId,
    created_at: now,
    updated_at: now,
  };
  await mappings.insert(mapping);
  return { match_id: match.match_id, reason: "mapped", originalMatchId: match.match_id };
}

type MissingTeamMappingAnomalyOutcome = "created" | "existing_open" | "no_repo";

function warnMissingTeamMapping(
  provider: Provider,
  fixture: NormalizedFixture,
  side: "home" | "away",
  anomalyOutcome: MissingTeamMappingAnomalyOutcome,
): void {
  const providerTeamId = side === "home" ? fixture.homeTeamProviderId : fixture.awayTeamProviderId;
  const payload = {
    event: "team_mapping_missing",
    league_id: fixture.leagueProviderId,
    provider,
    provider_team_id: providerTeamId,
    team_name: side === "home" ? fixture.homeTeamName ?? null : fixture.awayTeamName ?? null,
    side,
    provider_match_id: fixture.providerMatchId,
    season: fixture.season,
  };
  if (anomalyOutcome === "existing_open") {
    console.debug(JSON.stringify({ ...payload, level: "debug" }));
    return;
  }
  const key = `${provider}:${providerTeamId}`;
  if (anomalyOutcome === "no_repo") {
    if (warnedMissingTeamMappings.has(key)) return;
    warnedMissingTeamMappings.add(key);
  }
  console.warn(JSON.stringify(payload));
}

async function persistMissingTeamMappingAnomaly(
  repo: AppRepository,
  provider: Provider,
  leagueId: string,
  fixture: NormalizedFixture,
  side: "home" | "away",
  now: Date,
): Promise<MissingTeamMappingAnomalyOutcome> {
  if (repo.anomalies === undefined) return "no_repo";
  const providerTeamId = side === "home" ? fixture.homeTeamProviderId : fixture.awayTeamProviderId;
  const providerName = side === "home" ? fixture.homeTeamName ?? null : fixture.awayTeamName ?? null;
  const syntheticMatchId = missingTeamMappingAnomalyMatchId(provider, providerTeamId);
  const anomalyKey = missingTeamMappingAnomalyKey(provider, providerTeamId);
  const details: Record<string, unknown> = {
    entity_type: "team",
    reason: "team_mapping_missing",
    provider,
    provider_team_id: providerTeamId,
    league_id: leagueId,
    source_league_id: fixture.leagueProviderId,
    provider_name: providerName,
    side,
    provider_match_id: fixture.providerMatchId,
    season: fixture.season,
  };
  const existing = await repo.anomalies.findByKey(anomalyKey);
  const alreadyOpen = existing !== null && existing.status === AnomalyStatus.Open;
  if (
    alreadyOpen &&
    existing.last_seen_at.getTime() === now.getTime()
  ) {
    return "existing_open";
  }
  if (typeof repo.withTransaction === "function") {
    await repo.withTransaction((tx) =>
      persistAnomalyInTransaction(
        tx,
        syntheticMatchId,
        AnomalyType.ProviderDataInvalid,
        { open: true, blocking: false },
        details,
        now,
      ),
    );
    return alreadyOpen ? "existing_open" : "created";
  }
  if (existing === null) {
    const created: Anomaly = {
      schema_version: SCHEMA_VERSION,
      anomaly_id: newUuid(),
      anomaly_key: anomalyKey,
      match_id: syntheticMatchId,
      type: AnomalyType.ProviderDataInvalid,
      blocking: false,
      status: AnomalyStatus.Open,
      first_seen_at: now,
      last_seen_at: now,
      occurrence_count: 1,
      details,
      resolved_at: null,
      resolution: null,
    };
    await repo.anomalies.insert(created);
    return "created";
  }
  await repo.anomalies.update({
    ...existing,
    blocking: false,
    status: AnomalyStatus.Open,
    last_seen_at: now,
    occurrence_count: existing.occurrence_count + 1,
    details,
    resolved_at: null,
    resolution: null,
  });
  return alreadyOpen ? "existing_open" : "created";
}

async function recordUnlinked(repo: AppRepository, provider: Provider, fixture: NormalizedFixture, now: Date, reason: string): Promise<void> {
  const snapshots = repo.providerSnapshots;
  if (!snapshots) return;
  if (!unlinkedSnapshotThrottle.shouldWrite(`${provider}:${fixture.providerMatchId}:${reason}`, now)) {
    return;
  }
  await snapshots.insert({
    schema_version: SCHEMA_VERSION,
    snapshot_id: newUuid(),
    provider,
    entity_type: "match",
    entity_id: null,
    provider_entity_id: fixture.providerMatchId,
    event_type: "provider_error",
    payload: { diag_code: "DIAG_PROVIDER_MATCH_UNLINKED", league_id: fixture.leagueProviderId, reason },
    created_at: now,
  });
}
