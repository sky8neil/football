import { SUPPORTED_LEAGUES, findSupportedLeagueById, type ProviderLeagueRefs } from "../domain/config.js";
import { SyncJobType } from "../domain/enums.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import type { ApiFootballFixture } from "../provider/types.js";
import {
  buildChildCollectorContext,
  recordSkippedCollectorTarget,
  runWithCollectorContext,
  type CollectorSyncContext,
} from "./collected-apply.js";
import { filterAndClassifySyncFixtures } from "./provider-sync-filter.js";
import type { ProviderFixtureBatchItem } from "./provider-sync-job.js";
import { providerForSourceId, type ProviderSourceId } from "../provider/sources.js";
import { isMatchReviewEligible } from "./anomaly-persistence.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { resolveEffectiveMatch } from "./match-identity.js";
import type { Match } from "../domain/types.js";

/**
 * 单轮候选上限。三种窗口任务每轮真正要处理的比赛是几十场量级；设上限是为了在
 * 异常数据（大量滞留待结算）时不会把整表拉进内存。超出的部分由后续轮次补齐。
 */
const WINDOW_CANDIDATE_LIMIT = 500;
const DAY_MS = 24 * 60 * 60_000;

type ProviderWindowJob = typeof import("../domain/enums.js").SyncJobType.NearMatch |
  typeof import("../domain/enums.js").SyncJobType.LiveMatch |
  typeof import("../domain/enums.js").SyncJobType.PostFinishVerify;

export interface ProviderWindowFixtureClient {
  getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  orderLeagues?(leagueIds: readonly string[], jobType: SyncJobType, now: Date): Promise<string[]>;
  getFixturesFromSource?(sourceId: ProviderSourceId, query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  getResultComparisonSources?(leagueId: string): readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
  recordComparisonSkipped?(sourceId: ProviderSourceId, leagueId: string, error: unknown): void;
}

export async function fixturesToItems(
  repo: AppRepository,
  fixtures: readonly ApiFootballFixture[],
  ids: Set<string>,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  seasonId?: string,
  syncContextOverride?: CollectorSyncContext,
): Promise<ProviderFixtureBatchItem[]> {
  const syncContext: CollectorSyncContext = syncContextOverride ?? {
    season_id: seasonId ?? null,
    window: null,
    target_match_ids: [...ids].sort(),
    filter_mode: "target_match_ids",
    source_purpose: "primary_window",
  };
  const classified = await filterAndClassifySyncFixtures({
    repo,
    fixtures,
    syncContext,
    serverNow,
    providerLeagueRefs,
  });
  for (const skipped of classified.skipped) {
    recordSkippedCollectorTarget(skipped.fixture, skipped.skipReason, skipped.seasonId ?? seasonId);
  }
  return classified.accepted.map((item) => ({
    fixture: item.fixture,
    payload: item.payload,
    ...(item.seasonId === undefined ? {} : { seasonId: item.seasonId }),
  }));
}

export interface ActiveWindowLoadOptions {
  includeOverdueDailyFallback?: boolean;
  overdueStatus?: { allOverdueLeaguesSucceeded: boolean };
  log?: (entry: Record<string, unknown>) => void;
}

async function filterMatchesByReviewEligibility(
  repo: AppRepository,
  matches: readonly Match[],
  serverNow: Date,
  sourceForLeague?: (league: string) => ProviderSourceId | null,
): Promise<{
  eligibleMatches: Match[];
  deferredMatches: Match[];
  earliestNextReviewAt: Date | null;
}> {
  const anomaliesRepo = repo.anomalies;
  if (anomaliesRepo === undefined || matches.length === 0) {
    return { eligibleMatches: [...matches], deferredMatches: [], earliestNextReviewAt: null };
  }
  const eligibleMatches: Match[] = [];
  const deferredMatches: Match[] = [];
  let earliestNextReviewMs: number | null = null;
  for (const match of matches) {
    const openBlocking = await anomaliesRepo.findOpenBlockingByMatch(match.match_id);
    const source = sourceForLeague?.(match.league_id);
    const eligibility = isMatchReviewEligible(openBlocking, serverNow, source ? providerForSourceId(source) : null);
    if (eligibility.eligible) {
      eligibleMatches.push(match);
      continue;
    }
    deferredMatches.push(match);
    const nextMs = eligibility.nextReviewAt?.getTime() ?? null;
    if (nextMs !== null && (earliestNextReviewMs === null || nextMs < earliestNextReviewMs)) {
      earliestNextReviewMs = nextMs;
    }
  }
  return {
    eligibleMatches,
    deferredMatches,
    earliestNextReviewAt: earliestNextReviewMs === null ? null : new Date(earliestNextReviewMs),
  };
}

/**
 * 对于因单场复核冷却被跳过的比赛，若同日有其他健康比赛被拉取且顺带返回了合法完赛比分，
 * 仅将这些已具备合法终局比分的记录加入 opportunistic 处理集，立即走确认与幂等结算；
 * 仍然非法的坏比分不会进入处理集，避免冷却期内重复失败或滚动延期。
 */
async function appendOpportunisticValidFixtures(
  repo: AppRepository,
  fixtures: readonly ApiFootballFixture[],
  targetIds: Set<string>,
  deferredMatches: readonly Match[],
  dateFrom: string,
  dateTo: string,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  seasonId?: string,
): Promise<Set<string>> {
  const mappings = repo.matchProviderMappings;
  if (mappings === undefined || deferredMatches.length === 0 || fixtures.length === 0) {
    return targetIds;
  }
  const sameDayDeferredIds = new Set<string>();
  for (const match of deferredMatches) {
    const day = match.kickoff_at.toISOString().slice(0, 10);
    if (day >= dateFrom && day <= dateTo) {
      sameDayDeferredIds.add(match.match_id);
    }
  }
  if (sameDayDeferredIds.size === 0) {
    return targetIds;
  }
  let expanded: Set<string> | null = null;
  for (const fixture of fixtures) {
    const normalized = normalizeFixture(fixture, providerLeagueRefs, serverNow, seasonId);
    if (normalized.entityFailed || normalized.fixture.status.kind !== "finished" || normalized.fixture.fulltime === null) {
      continue;
    }
    const provider = normalized.fixture.provider ?? "api_football";
    const mapping = await mappings.findByProviderAndExternalId(provider, normalized.fixture.providerMatchId);
    if (mapping === null) continue;
    const effective = await resolveEffectiveMatch(repo, mapping.match_id);
    const effectiveMatchId = effective?.match_id ?? mapping.match_id;
    if (sameDayDeferredIds.has(effectiveMatchId)) {
      if (expanded === null) expanded = new Set(targetIds);
      expanded.add(effectiveMatchId);
    }
  }
  return expanded ?? targetIds;
}

export async function loadActiveWindowFixtures(
  repo: AppRepository,
  client: ProviderWindowFixtureClient,
  jobType: ProviderWindowJob,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  options?: ActiveWindowLoadOptions,
): Promise<ProviderFixtureBatchItem[]> {
  const rawMatches = (await repo.matches.findActiveWindow({
    jobType,
    now: serverNow,
    limit: WINDOW_CANDIDATE_LIMIT,
    ...(options?.includeOverdueDailyFallback === undefined
      ? {}
      : { includeOverdueDailyFallback: options.includeOverdueDailyFallback }),
  })).filter((match) => match.superseded_by == null);
  const mappings = repo.matchProviderMappings;
  if (mappings === undefined) return [];

  let matches = rawMatches;
  let deferredMatches: Match[] = [];
  if (jobType === "post_finish_verify" && rawMatches.length > 0) {
    const reviewFiltered = await filterMatchesByReviewEligibility(repo, rawMatches, serverNow, league => client.getPrimaryResultSource?.(league) ?? null);
    matches = reviewFiltered.eligibleMatches;
    deferredMatches = reviewFiltered.deferredMatches;
    if (
      options?.overdueStatus !== undefined &&
      deferredMatches.some((match) => serverNow.getTime() - match.kickoff_at.getTime() > DAY_MS)
    ) {
      options.overdueStatus.allOverdueLeaguesSucceeded = false;
    }
    if (deferredMatches.length > 0 && matches.length === 0) {
      options?.log?.({
        event: "post_finish_verify_all_matches_review_deferred",
        job_type: jobType,
        deferred_match_count: deferredMatches.length,
        ...(reviewFiltered.earliestNextReviewAt === null
          ? {}
          : { next_review_at: reviewFiltered.earliestNextReviewAt.toISOString() }),
      });
      return [];
    }
  }

  const candidateMatchesByLeague = new Map<string, typeof matches>();
  for (const match of matches) {
    const league = findSupportedLeagueById(match.league_id);
    if (league === undefined) continue;
    const leagueMatches = candidateMatchesByLeague.get(league.league_id) ?? [];
    leagueMatches.push(match);
    candidateMatchesByLeague.set(league.league_id, leagueMatches);
  }
  const deferredMatchesByLeagueSeason = new Map<string, Match[]>();
  for (const match of deferredMatches) {
    const league = findSupportedLeagueById(match.league_id);
    if (league === undefined) continue;
    const key = `${league.league_id}:${match.season_id}`;
    const list = deferredMatchesByLeagueSeason.get(key) ?? [];
    list.push(match);
    deferredMatchesByLeagueSeason.set(key, list);
  }

  const result: ProviderFixtureBatchItem[] = [];
  const orderedIds = client.orderLeagues
    ? await client.orderLeagues(SUPPORTED_LEAGUES.map((league) => league.league_id), jobType, serverNow)
    : SUPPORTED_LEAGUES.map((league) => league.league_id);
  let attemptedLeagues = 0;
  let succeededLeagues = 0;
  let firstError: unknown;
  let deferredError: ProviderBudgetDeferredError | undefined;
  for (const leagueId of orderedIds) {
    const league = SUPPORTED_LEAGUES.find((row) => row.league_id === leagueId);
    if (!league) continue;
    const allLeagueMatches = candidateMatchesByLeague.get(league.league_id) ?? [];
    if (allLeagueMatches.length === 0) continue;
    const hasOverdueCandidates = allLeagueMatches.some(
      (match) => serverNow.getTime() - match.kickoff_at.getTime() > DAY_MS,
    );
    attemptedLeagues += 1;
    try {
      const leagueItems: ProviderFixtureBatchItem[] = [];
      for (const seasonId of new Set(allLeagueMatches.map((match) => match.season_id))) {
        const leagueMatches = allLeagueMatches.filter((match) => match.season_id === seasonId);
        const ids = new Set(leagueMatches.map((match) => match.match_id));
        const earliestKickoffMs = leagueMatches.reduce(
          (acc, match) => Math.min(acc, match.kickoff_at.getTime()),
          leagueMatches[0]!.kickoff_at.getTime(),
        );
        const latestKickoffMs = leagueMatches.reduce(
          (acc, match) => Math.max(acc, match.kickoff_at.getTime()),
          leagueMatches[0]!.kickoff_at.getTime(),
        );
        const dateFrom = new Date(earliestKickoffMs).toISOString().slice(0, 10);
        const dateTo = new Date(latestKickoffMs).toISOString().slice(0, 10);
        const syncContext: CollectorSyncContext = {
          season_id: seasonId,
          season_ids: [seasonId],
          window: {
            mode: "active_window",
            league_id: league.league_id,
            from: dateFrom,
            to: dateTo,
          },
          target_match_ids: [...ids].sort(),
          filter_mode: "target_match_ids",
          source_purpose: "primary_window",
        };
        const fixtures = await runWithCollectorContext(
          buildChildCollectorContext({ jobType, seasonId, syncContext }),
          () => client.getFixtures({
            dateFrom,
            dateTo,
            leagueId: league.api_football_league_id,
            leagueKey: league.league_id,
            season: seasonId.split("_")[0]!,
            seasonId,
            jobType,
            serverNow,
          }),
        );
        const effectiveIds = jobType === "post_finish_verify"
          ? await appendOpportunisticValidFixtures(
              repo,
              fixtures,
              ids,
              deferredMatchesByLeagueSeason.get(`${league.league_id}:${seasonId}`) ?? [],
              dateFrom,
              dateTo,
              serverNow,
              providerLeagueRefs,
              seasonId,
            )
          : ids;
        const effectiveSyncContext = effectiveIds === ids
          ? syncContext
          : { ...syncContext, target_match_ids: [...effectiveIds].sort() };
        leagueItems.push(...await fixturesToItems(repo, fixtures, effectiveIds, serverNow, providerLeagueRefs, seasonId, effectiveSyncContext));
      }
      result.push(...leagueItems);
      succeededLeagues += 1;
    } catch (error) {
      if (hasOverdueCandidates && options?.overdueStatus !== undefined) {
        options.overdueStatus.allOverdueLeaguesSucceeded = false;
      }
      if (firstError === undefined) firstError = error;
      if (deferredError === undefined && error instanceof ProviderBudgetDeferredError) deferredError = error;
      console.warn(JSON.stringify({
        event: "provider_window_league_failed",
        job_type: jobType,
        league_id: league.league_id,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }
  if (attemptedLeagues > 0 && succeededLeagues === 0) {
    throw deferredError ?? firstError;
  }
  return result;
}

export async function* loadPostFinishBatches(
  repo: AppRepository,
  client: ProviderWindowFixtureClient,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  options?: ActiveWindowLoadOptions,
): AsyncGenerator<readonly ProviderFixtureBatchItem[]> {
  yield await loadActiveWindowFixtures(repo, client, "post_finish_verify", serverNow, providerLeagueRefs, options);
  if (!client.getFixturesFromSource || !client.getResultComparisonSources) return;

  const orderedIds = client.orderLeagues
    ? await client.orderLeagues(SUPPORTED_LEAGUES.map((league) => league.league_id), "post_finish_verify", serverNow)
    : SUPPORTED_LEAGUES.map((league) => league.league_id);
  for (const leagueId of orderedIds) {
    const league = findSupportedLeagueById(leagueId);
    if (!league) continue;
    const sources = client.getResultComparisonSources(leagueId);
    let secondarySucceeded = false;
    for (const source of [...sources.filter((entry) => entry.role === "secondary"), ...sources.filter((entry) => entry.role === "fallback")]) {
      if (source.role === "fallback" && secondarySucceeded) break;
      const rawComparisonMatches = (await repo.matches.findActiveWindow({
        jobType: "post_finish_verify",
        now: serverNow,
        limit: WINDOW_CANDIDATE_LIMIT,
        ...(options?.includeOverdueDailyFallback === undefined
          ? {}
          : { includeOverdueDailyFallback: options.includeOverdueDailyFallback }),
      }))
        .filter((match) => match.league_id === leagueId && match.superseded_by == null &&
          !(match.result_version > 0 && new Set(match.compared_providers ?? []).size >= 2));
      const { eligibleMatches: matches } = await filterMatchesByReviewEligibility(repo, rawComparisonMatches, serverNow, () => source.sourceId);
      if (matches.length === 0) continue;
      for (const seasonId of new Set(matches.map((match) => match.season_id))) {
        const seasonMatches = matches.filter((match) => match.season_id === seasonId);
        const dates = [...new Set(seasonMatches.flatMap((match) => {
          const date = match.kickoff_at.toISOString().slice(0, 10);
          return [date, new Date(new Date(`${date}T00:00:00.000Z`).getTime() + DAY_MS).toISOString().slice(0, 10)];
        }))].sort();
        const targetIds = new Set(seasonMatches.map((match) => match.match_id));
        const sortedTargetIds = [...targetIds].sort();
        const sourcePurpose = source.role === "secondary" ? "comparison_secondary" : "comparison_fallback";
        const batchItems: ProviderFixtureBatchItem[] = [];
        for (const date of dates) {
          const syncContext: CollectorSyncContext = {
            season_id: seasonId,
            season_ids: [seasonId],
            window: {
              mode: "active_window",
              league_id: league.league_id,
              from: date,
              to: date,
              finished_only: true,
            },
            target_match_ids: sortedTargetIds,
            filter_mode: "target_match_ids",
            source_purpose: sourcePurpose,
          };
          try {
            const rows = await runWithCollectorContext(
              buildChildCollectorContext({
                jobType: SyncJobType.PostFinishVerify,
                seasonId,
                syncContext,
              }),
              () => client.getFixturesFromSource!(source.sourceId, {
                dateFrom: date, dateTo: date, leagueId: league.api_football_league_id,
                leagueKey: league.league_id,
                season: seasonId.split("_")[0]!, seasonId,
                jobType: "post_finish_verify", serverNow,
              }),
            );
            if (source.role === "secondary") secondarySucceeded = true;
            // 副源对比只采集已明确终局（finished）的赛果，忽略滞后 LIVE/NS/取消观测。
            batchItems.push(...await fixturesToItems(repo, rows, targetIds, serverNow, providerLeagueRefs, seasonId, syncContext));
          } catch (error) {
            client.recordComparisonSkipped?.(source.sourceId, leagueId, error);
          }
        }
        yield batchItems;
      }
    }
  }
}
