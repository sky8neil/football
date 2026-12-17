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
import type { ProviderSourceId } from "../provider/sources.js";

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
}

export async function loadActiveWindowFixtures(
  repo: AppRepository,
  client: ProviderWindowFixtureClient,
  jobType: ProviderWindowJob,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  options?: ActiveWindowLoadOptions,
): Promise<ProviderFixtureBatchItem[]> {
  const matches = (await repo.matches.findActiveWindow({
    jobType,
    now: serverNow,
    limit: WINDOW_CANDIDATE_LIMIT,
    ...(options?.includeOverdueDailyFallback === undefined
      ? {}
      : { includeOverdueDailyFallback: options.includeOverdueDailyFallback }),
  })).filter((match) => match.superseded_by == null);
  const mappings = repo.matchProviderMappings;
  if (mappings === undefined) return [];

  const candidateMatchesByLeague = new Map<string, typeof matches>();
  for (const match of matches) {
    const league = findSupportedLeagueById(match.league_id);
    if (league === undefined) continue;
    const leagueMatches = candidateMatchesByLeague.get(league.league_id) ?? [];
    leagueMatches.push(match);
    candidateMatchesByLeague.set(league.league_id, leagueMatches);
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
        leagueItems.push(...await fixturesToItems(repo, fixtures, ids, serverNow, providerLeagueRefs, seasonId, syncContext));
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
      const matches = (await repo.matches.findActiveWindow({
        jobType: "post_finish_verify",
        now: serverNow,
        limit: WINDOW_CANDIDATE_LIMIT,
        ...(options?.includeOverdueDailyFallback === undefined
          ? {}
          : { includeOverdueDailyFallback: options.includeOverdueDailyFallback }),
      }))
        .filter((match) => match.league_id === leagueId && match.superseded_by == null &&
          !(match.result_version > 0 && new Set(match.compared_providers ?? []).size >= 2));
      if (matches.length === 0) break;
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
