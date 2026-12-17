import { activeLeagueSeason, FIXED_CONFIG_V1, findSupportedLeagueByProviderId, type ProviderLeagueRefs } from "../domain/config.js";
import {
  AnomalyType,
  MatchStatus,
  Provider,
  SCHEMA_VERSION,
  SettlementStatus,
  TeamStatus,
} from "../domain/enums.js";
import { internalError, validationError } from "../domain/errors.js";
import { isCupMatchEligibleByTier } from "../domain/cup-tier-policy.js";
import { newUuid, deterministicUuid } from "../domain/ids.js";
import { deriveMatchStage } from "../domain/match-stage.js";
import { decidePredictionClosedAt } from "../domain/prediction-deadline.js";
import { computePredictionDeadline } from "../domain/time.js";
import type { Match, ProviderSnapshot } from "../domain/types.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import { ProviderDataError } from "../provider/http.js";
import type { NormalizedFixture as ProviderFixture } from "../provider/fixture-mapper.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { activeCollectedRepository } from "./collected-apply.js";
import { filterByTeamPair, roundIdMatches } from "./match-identity.js";
import { teamIdentityReviewAnomalyMatchId } from "./provider-team-sync.js";

const warnedMatchIdentities = new Set<string>();

export type ProviderScheduleSyncOutcome =
  | {
      kind: "applied";
      match_id: string;
      match_status: typeof MatchStatus.Scheduled;
    }
  | {
      kind: "skipped";
      match_id: null;
      reason:
        | "team_mapping_missing"
        | "inactive_team_mapped"
        | "stale_non_terminal_fixture"
        | "cup_team_tier_excluded";
      provider_match_id: string;
    };

type ScheduleSyncUnitOfWork = UnitOfWork & {
  teams: NonNullable<UnitOfWork["teams"]>;
  teamProviderMappings: NonNullable<UnitOfWork["teamProviderMappings"]>;
  matchProviderMappings: NonNullable<UnitOfWork["matchProviderMappings"]>;
  providerSnapshots: NonNullable<UnitOfWork["providerSnapshots"]>;
};

function requirePorts(tx: UnitOfWork): asserts tx is ScheduleSyncUnitOfWork {
  if (
    tx.teams === undefined ||
    tx.teamProviderMappings === undefined ||
    tx.matchProviderMappings === undefined ||
    tx.providerSnapshots === undefined
  ) {
    throw internalError("Provider 赛程发现缺少 teams/mapping/snapshot repository port");
  }
}

function assertValidServerNow(serverNow: Date): void {
  if (!(serverNow instanceof Date) || Number.isNaN(serverNow.getTime())) {
    throw validationError("server_now 必须是有效时间", { field: "server_now" });
  }
}

/** 解析 Provider round 为 01..roundMax；无法解析时返回 null（不抛错）。 */
function buildMatch(
  fixture: ProviderFixture,
  homeTeamId: string,
  awayTeamId: string,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  seasonId?: string,
): Match {
  if (fixture.kickoffAt === null || fixture.roundId == null) {
    throw internalError("Provider 赛程发现只接受 mapper 已验证的 kickoff 和 round");
  }

  const provider = fixture.provider ?? Provider.ApiFootball;
  const league = findSupportedLeagueByProviderId(fixture.leagueProviderId, provider, providerLeagueRefs);
  if (league === undefined) {
    throw new ProviderDataError("provider fixture league is not in SUPPORTED_LEAGUES");
  }

  const predictionDeadlineAt = computePredictionDeadline(
    fixture.kickoffAt,
    fixture.kickoffConfirmed,
  );
  const predictionClosedAt = decidePredictionClosedAt(
    {
      prediction_closed_at: null,
      prediction_deadline_at: predictionDeadlineAt,
      match_status: MatchStatus.Scheduled,
    },
    MatchStatus.Scheduled,
    serverNow,
  );
  const matchId = newUuid();

  return {
    schema_version: SCHEMA_VERSION,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
    league_id: league.league_id,
    season_id: seasonId ?? activeLeagueSeason(league, serverNow).season_id,
    round_id: fixture.roundId,
    round_name: fixture.round,
    stage: fixture.stage ?? deriveMatchStage(fixture.round),
    home_team_id: homeTeamId,
    away_team_id: awayTeamId,
    kickoff_at: fixture.kickoffAt,
    kickoff_confirmed: fixture.kickoffConfirmed,
    // 到期比赛轮询的入口：开球前 3 分钟进入单场轮询窗口。
    next_poll_at: fixture.kickoffAt === null ? null : new Date(fixture.kickoffAt.getTime() - 3 * 60_000),
    prediction_deadline_at: predictionDeadlineAt,
    prediction_closed_at: predictionClosedAt,
    period_anchor_at: null,
    match_status: MatchStatus.Scheduled,
    settlement_status: SettlementStatus.Pending,
    regular_home_score: null,
    regular_away_score: null,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    result_version: 0,
    settled_result_version: 0,
    result_source: null,
    scoring_rule_version: FIXED_CONFIG_V1.SCORING_RULE_VERSION,
    finish_detected_at: null,
    settled_at: null,
    created_at: serverNow,
    updated_at: serverNow,
  };
}

function discoveredSnapshot(
  matchId: string,
  fixture: ProviderFixture,
  payload: Record<string, unknown>,
  serverNow: Date,
): ProviderSnapshot {
  return {
    schema_version: SCHEMA_VERSION,
    snapshot_id: newUuid(),
    provider: fixture.provider ?? Provider.ApiFootball,
    entity_type: "match",
    entity_id: matchId,
    provider_entity_id: fixture.providerMatchId,
    event_type: "discovered",
    payload,
    created_at: serverNow,
  };
}

type ScheduleSkipReason =
  | "team_mapping_missing"
  | "inactive_team_mapped"
  | "stale_non_terminal_fixture"
  | "cup_team_tier_excluded";

/** 赛程发现允许建档的最长过期窗口：超过 7 天且上游仍未给出终态的 fixture 不再建档。 */
export const STALE_NON_TERMINAL_FIXTURE_GRACE_MS = 7 * 24 * 3600 * 1000;

const NON_TERMINAL_FIXTURE_STATUS_KINDS: ReadonlySet<ProviderFixture["status"]["kind"]> =
  new Set(["scheduled", "live", "missing", "unexpected"]);

/** 上游未给终态、且开球已过去超过 7 天的 fixture 会变成无法自愈的轮询对象。 */
export function isStaleNonTerminalFixture(
  fixture: ProviderFixture,
  serverNow: Date,
): boolean {
  if (fixture.kickoffAt === null) return false;
  if (!(fixture.kickoffAt.getTime() < serverNow.getTime() - STALE_NON_TERMINAL_FIXTURE_GRACE_MS)) {
    return false;
  }
  return NON_TERMINAL_FIXTURE_STATUS_KINDS.has(fixture.status.kind);
}

/**
 * 赛程发现遇到未映射 / 指向失活球队时写非阻塞异常并单场跳过，不阻断同批其他比赛。
 */
async function persistTeamSkipAnomaly(
  tx: UnitOfWork,
  fixture: ProviderFixture,
  side: "home" | "away",
  reason: ScheduleSkipReason,
  detail: { providerTeamId: string; providerTeamName: string | null; teamId: string | null },
  leagueId: string,
  seasonId: string | null,
  serverNow: Date,
): Promise<void> {
  if (tx.anomalies === undefined) return;
  const provider = fixture.provider ?? Provider.ApiFootball;
  const syntheticMatchId = reason === "team_mapping_missing"
    ? deterministicUuid(`team_mapping_missing:${provider}:${detail.providerTeamId}`)
    : teamIdentityReviewAnomalyMatchId(provider, detail.providerTeamId);
  const anomalyKey = `${syntheticMatchId}:${AnomalyType.ProviderDataInvalid}`;
  const details: Record<string, unknown> = {
    entity_type: "team",
    reason,
    provider,
    provider_team_id: detail.providerTeamId,
    provider_team_name: detail.providerTeamName,
    team_id: detail.teamId,
    league_id: leagueId,
    season_id: seasonId,
    source_league_id: fixture.leagueProviderId,
    side,
    provider_match_id: fixture.providerMatchId,
    season: fixture.season,
  };
  if (reason === "inactive_team_mapped") {
    const existing = await tx.anomalies.findByKey(anomalyKey);
    if (existing !== null && existing.status === "open") {
      if (Array.isArray(existing.details.candidate_team_ids)) {
        details.candidate_team_ids = existing.details.candidate_team_ids;
      }
      if (Array.isArray(existing.details.candidates)) {
        details.candidates = existing.details.candidates;
      }
    }
  }
  await persistAnomalyInTransaction(
    tx,
    syntheticMatchId,
    AnomalyType.ProviderDataInvalid,
    { open: true, blocking: false },
    details,
    serverNow,
  );
}

/**
 * 过期非终态 fixture 不建档，但保留一条非阻塞异常供人工/后续排查。
 * 使用确定性 UUID 作为合成 match_id，保证同一场比赛反复 sync 只维护一条异常。
 */
async function persistStaleNonTerminalFixtureAnomaly(
  tx: UnitOfWork,
  fixture: ProviderFixture,
  leagueId: string,
  seasonId: string | null,
  serverNow: Date,
): Promise<void> {
  if (tx.anomalies === undefined) return;
  const provider = fixture.provider ?? Provider.ApiFootball;
  const syntheticMatchId = deterministicUuid(
    `stale_non_terminal_fixture:${provider}:${fixture.providerMatchId}`,
  );
  await persistAnomalyInTransaction(
    tx,
    syntheticMatchId,
    AnomalyType.ProviderDataInvalid,
    { open: true, blocking: false },
    {
      entity_type: "fixture",
      reason: "stale_non_terminal_fixture",
      provider,
      provider_match_id: fixture.providerMatchId,
      kickoff_at: fixture.kickoffAt,
      league_id: leagueId,
      season_id: seasonId,
      status_kind: fixture.status.kind,
      source_league_id: fixture.leagueProviderId,
    },
    serverNow,
  );
}

type ScheduleDiscoverWork = {
  cacheKey: string | null;
  seasonMatches: Match[];
  match: Match | null;
  merge: boolean;
  outcome: ProviderScheduleSyncOutcome;
};

/** 首次发现合法 fixture 时建立内部 match 与 Provider mapping；状态由调用方另行应用。 */
export class ProviderScheduleSyncService {
  private readonly seasonMatches = new Map<string, Match[]>();

  constructor(
    private readonly rootRepo: AppRepository,
    private readonly providerLeagueRefs?: ProviderLeagueRefs,
  ) {}

  private get repo(): AppRepository {
    return activeCollectedRepository(this.rootRepo);
  }

  async discover(
    fixture: ProviderFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
    seasonId?: string,
  ): Promise<ProviderScheduleSyncOutcome> {
    assertValidServerNow(serverNow);
    const result = await this.repo.withTransaction(async (tx): Promise<ScheduleDiscoverWork> => {
      requirePorts(tx);
      if (fixture.kickoffAt === null) {
        throw internalError("Provider 赛程发现只接受 mapper 已验证的 kickoff");
      }

      const provider = fixture.provider ?? Provider.ApiFootball;
      const providerLeague = findSupportedLeagueByProviderId(
        fixture.leagueProviderId,
        provider,
        this.providerLeagueRefs,
      );
      const resolvedLeagueId = providerLeague?.league_id ?? fixture.leagueProviderId;
      const resolvedSeasonId = seasonId ??
        (providerLeague === undefined ? null : activeLeagueSeason(providerLeague, serverNow).season_id);

      const existing = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? Provider.ApiFootball,
        fixture.providerMatchId,
      );
      if (existing !== null) {
        throw internalError("Provider 赛程发现不应重复处理已有 match mapping");
      }

      const [homeMapping, awayMapping] = await Promise.all([
        tx.teamProviderMappings.findByProviderAndExternalId(
          fixture.provider ?? Provider.ApiFootball,
          fixture.homeTeamProviderId,
        ),
        tx.teamProviderMappings.findByProviderAndExternalId(
          fixture.provider ?? Provider.ApiFootball,
          fixture.awayTeamProviderId,
        ),
      ]);
      if (homeMapping === null || awayMapping === null) {
        if (homeMapping === null) {
          await persistTeamSkipAnomaly(
            tx,
            fixture,
            "home",
            "team_mapping_missing",
            {
              providerTeamId: fixture.homeTeamProviderId,
              providerTeamName: fixture.homeTeamName ?? null,
              teamId: null,
            },
            resolvedLeagueId,
            resolvedSeasonId,
            serverNow,
          );
        }
        if (awayMapping === null) {
          await persistTeamSkipAnomaly(
            tx,
            fixture,
            "away",
            "team_mapping_missing",
            {
              providerTeamId: fixture.awayTeamProviderId,
              providerTeamName: fixture.awayTeamName ?? null,
              teamId: null,
            },
            resolvedLeagueId,
            resolvedSeasonId,
            serverNow,
          );
        }
        return {
          cacheKey: null,
          seasonMatches: [],
          match: null,
          merge: false,
          outcome: {
            kind: "skipped",
            match_id: null,
            reason: "team_mapping_missing",
            provider_match_id: fixture.providerMatchId,
          },
        };
      }

      const [homeTeam, awayTeam] = await Promise.all([
        tx.teams.findById(homeMapping.team_id),
        tx.teams.findById(awayMapping.team_id),
      ]);
      if (
        homeTeam === null ||
        awayTeam === null ||
        homeTeam.status !== TeamStatus.Active ||
        awayTeam.status !== TeamStatus.Active
      ) {
        if (homeTeam === null || homeTeam.status !== TeamStatus.Active) {
          await persistTeamSkipAnomaly(
            tx,
            fixture,
            "home",
            "inactive_team_mapped",
            {
              providerTeamId: fixture.homeTeamProviderId,
              providerTeamName: fixture.homeTeamName ?? null,
              teamId: homeMapping.team_id,
            },
            resolvedLeagueId,
            resolvedSeasonId,
            serverNow,
          );
        }
        if (awayTeam === null || awayTeam.status !== TeamStatus.Active) {
          await persistTeamSkipAnomaly(
            tx,
            fixture,
            "away",
            "inactive_team_mapped",
            {
              providerTeamId: fixture.awayTeamProviderId,
              providerTeamName: fixture.awayTeamName ?? null,
              teamId: awayMapping.team_id,
            },
            resolvedLeagueId,
            resolvedSeasonId,
            serverNow,
          );
        }
        return {
          cacheKey: null,
          seasonMatches: [],
          match: null,
          merge: false,
          outcome: {
            kind: "skipped",
            match_id: null,
            reason: "inactive_team_mapped",
            provider_match_id: fixture.providerMatchId,
          },
        };
      }

      // 国内杯赛级别过滤：只保留至少一方为第 2 级别及以上的比赛。
      // 正常业务过滤，绝不能写 anomalies / persistTeamSkipAnomaly。
      if (!isCupMatchEligibleByTier(resolvedLeagueId, homeTeam, awayTeam)) {
        return {
          cacheKey: null,
          seasonMatches: [],
          match: null,
          merge: false,
          outcome: {
            kind: "skipped",
            match_id: null,
            reason: "cup_team_tier_excluded",
            provider_match_id: fixture.providerMatchId,
          },
        };
      }

      // 上游对早已过去的资格赛长期返回 unresolved/TBD：映射后是 scheduled + 未确认开球，
      // 建档后会被 next_poll_at 兜底无限轮询且永不自愈。这里在入库前直接跳过。
      if (isStaleNonTerminalFixture(fixture, serverNow)) {
        await persistStaleNonTerminalFixtureAnomaly(
          tx,
          fixture,
          resolvedLeagueId,
          resolvedSeasonId,
          serverNow,
        );
        return {
          cacheKey: null,
          seasonMatches: [],
          match: null,
          merge: false,
          outcome: {
            kind: "skipped",
            match_id: null,
            reason: "stale_non_terminal_fixture",
            provider_match_id: fixture.providerMatchId,
          },
        };
      }

      const match = buildMatch(
        fixture,
        homeMapping.team_id,
        awayMapping.team_id,
        serverNow,
        this.providerLeagueRefs,
        seasonId,
      );
      const findMatchForUpdate = tx.matches.findByIdForUpdate;
      const patchMatchFields = tx.matches.patchFields;
      if (findMatchForUpdate === undefined || patchMatchFields === undefined) {
        throw internalError("Provider 赛程发现缺少 matches 行锁与局部更新端口");
      }
      const cacheKey = `${match.league_id}:${match.season_id}`;
      const seasonMatches = this.seasonMatches.get(cacheKey) ??
        await tx.matches.findByLeagueSeason(match.league_id, match.season_id);
      const cachedCandidates = filterByTeamPair(seasonMatches, {
        leagueId: match.league_id,
        seasonId: match.season_id,
        homeTeamId: match.home_team_id,
        awayTeamId: match.away_team_id,
        roundId: match.round_id,
      }).sort((a, b) => a.match_id.localeCompare(b.match_id));
      const lockedCandidates = [];
      for (const item of cachedCandidates) {
        const locked = await findMatchForUpdate(item.match_id);
        if (locked !== null) lockedCandidates.push(locked);
      }
      const candidates = lockedCandidates
        .filter((item): item is Match => item.superseded_by == null &&
          item.league_id === match.league_id && item.season_id === match.season_id &&
          item.home_team_id === match.home_team_id && item.away_team_id === match.away_team_id &&
          roundIdMatches(item.round_id, match.round_id));
      const candidate = candidates[0];
      const liveOrAnchored = candidate !== undefined && (
        candidate.match_status === MatchStatus.Live ||
        candidate.period_anchor_at !== null
      );
      const terminal = candidate !== undefined && (
        candidate.match_status === MatchStatus.Finished ||
        candidate.match_status === MatchStatus.Cancelled ||
        candidate.match_status === MatchStatus.Abandoned
      );
      const merge = candidates.length === 1 && candidate !== undefined && !terminal && !liveOrAnchored;
      let inheritedClosedAt: Date | null = null;
      if (merge) {
        match.canonical_match_id = candidate.canonical_match_id;
        const deadlinePassed = candidate.prediction_deadline_at !== null &&
          serverNow.getTime() >= candidate.prediction_deadline_at.getTime();
        inheritedClosedAt = candidate.prediction_closed_at ??
          (deadlinePassed ? candidate.prediction_deadline_at : null);
        if (inheritedClosedAt !== null) {
          // 已封盘/已过截止期的改期必须继承原关闭状态，禁止重开预测窗口。
          match.prediction_closed_at = inheritedClosedAt;
          match.prediction_deadline_at = candidate.prediction_deadline_at;
        }
      }
      if (candidates.length > 1 || (candidates.length === 1 && (terminal || liveOrAnchored))) {
        const provider = fixture.provider ?? Provider.ApiFootball;
        const key = `${provider}:${fixture.providerMatchId}`;
        if (!warnedMatchIdentities.has(key)) {
          warnedMatchIdentities.add(key);
          console.warn(JSON.stringify({
            event: "match_identity_needs_review",
            league_id: match.league_id,
            season_id: match.season_id,
            round_id: match.round_id,
            provider,
            provider_match_id: fixture.providerMatchId,
            home_team_id: match.home_team_id,
            away_team_id: match.away_team_id,
            candidate_match_ids: candidates.map((item) => item.match_id),
            reason: candidates.length > 1
              ? "ambiguous_candidates"
              : liveOrAnchored
                ? "live_or_anchored_candidate"
                : "terminal_candidate",
          }));
        }
      }
      await tx.matches.insert(match);
      if (merge) {
        const lockedIds = new Set(lockedCandidates.map((item) => item.match_id));
        const incoming = await tx.matches.findByLeagueSeason(match.league_id, match.season_id);
        const previousIds = incoming
          .filter((item) => item.superseded_by === candidate.match_id && item.match_id !== candidate.match_id)
          .map((item) => item.match_id)
          .sort((a, b) => a.localeCompare(b));
        for (const previousId of previousIds) {
          const lockedPrev = lockedIds.has(previousId)
            ? lockedCandidates.find((item) => item.match_id === previousId) ?? null
            : await findMatchForUpdate(previousId);
          if (lockedPrev !== null && lockedPrev.superseded_by === candidate.match_id) {
            await patchMatchFields(previousId, {
              superseded_by: match.match_id,
              next_poll_at: null,
              updated_at: serverNow,
            });
          }
        }
        await patchMatchFields(candidate.match_id, {
          ...(candidate.prediction_closed_at === null && inheritedClosedAt !== null
            ? { prediction_closed_at: inheritedClosedAt }
            : {}),
          superseded_by: match.match_id,
          next_poll_at: null,
          updated_at: serverNow,
        });
      }
      await tx.matchProviderMappings.insert({
        schema_version: SCHEMA_VERSION,
        match_id: match.match_id,
        provider: fixture.provider ?? Provider.ApiFootball,
        provider_match_id: fixture.providerMatchId,
        created_at: serverNow,
        updated_at: serverNow,
      });
      await tx.providerSnapshots.insert(
        discoveredSnapshot(match.match_id, fixture, payload, serverNow),
      );

      return { cacheKey, seasonMatches, match, merge, outcome: {
        kind: "applied" as const,
        match_id: match.match_id,
        match_status: MatchStatus.Scheduled,
      } };
    });
    if (result.cacheKey !== null && result.match !== null) {
      if (result.merge) this.seasonMatches.delete(result.cacheKey);
      else this.seasonMatches.set(result.cacheKey, [...result.seasonMatches, result.match]);
    }
    return result.outcome;
  }
}
