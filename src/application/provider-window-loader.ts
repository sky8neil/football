import { SUPPORTED_LEAGUES, findSupportedLeagueById, type ProviderLeagueRefs } from "../domain/config.js";
import { MatchStatus, type Provider, type SyncJobType } from "../domain/enums.js";
import type { Match, MatchProviderMapping } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { MatchAlertNotifier } from "../infrastructure/telegram-alert.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { mapProviderStatus } from "../provider/status.js";
import {
  canActivelyTriggerAf,
  canAttemptSpFallback,
  clearSpFallbackWatch,
  defaultAfFallbackWatchState,
  readAfFallbackWatch,
  readSpFallbackWatch,
  recordSpFallbackAttempt,
  runAfPiggybackSweep,
  writeAfFallbackWatch,
} from "./af-piggyback-sweep.js";
import { resolveEffectiveMatchesByIds } from "./match-identity.js";
import { isInvalidFinalScoreAutoRetryPaused } from "./provider-fixture-sync.js";
import type { ProviderFixtureBatchItem } from "./provider-sync-job.js";
import {
  ensureCrossSourceMatchMapping,
  findFixtureForMatch,
  type MatchFixtureObserverRepo,
} from "./provider-cross-source.js";
import { isWithinApiFootballFreeWindow } from "../provider/api-football-adapter.js";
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
  getFixturesByDateFromSource?(
    sourceId: ProviderSourceId,
    date: string,
    serverNow: Date,
    jobType?: SyncJobType,
  ): Promise<readonly ApiFootballFixture[]>;
  getResultComparisonSources?(leagueId: string): readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
  recordComparisonSkipped?(sourceId: ProviderSourceId, leagueId: string, error: unknown): void;
}

async function loadMappingsByExternalId(
  mappings: NonNullable<AppRepository["matchProviderMappings"]>,
  fixtures: readonly ApiFootballFixture[],
): Promise<Map<string, MatchProviderMapping> | null> {
  const findBatch = (mappings as Partial<typeof mappings>).findByProviderAndExternalIds;
  if (findBatch === undefined) return null;
  const byProvider = new Map<Provider, string[]>();
  for (const fixture of fixtures) {
    const fixtureId = fixture.fixture?.id;
    if (fixtureId === undefined || String(fixtureId).length === 0) continue;
    const provider = (fixture.provider ?? "api_football") as Provider;
    const ids = byProvider.get(provider) ?? [];
    ids.push(String(fixtureId));
    byProvider.set(provider, ids);
  }
  const mappingByExternalId = new Map<string, MatchProviderMapping>();
  for (const [provider, externalIds] of byProvider) {
    const batch = await findBatch(provider, externalIds);
    for (const [id, mapping] of batch) mappingByExternalId.set(id, mapping);
  }
  return mappingByExternalId;
}

export async function fixturesToItems(
  repo: AppRepository,
  fixtures: readonly ApiFootballFixture[],
  ids: Set<string>,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  seasonId?: string,
): Promise<ProviderFixtureBatchItem[]> {
  const mappings = repo.matchProviderMappings;
  if (!mappings) return [];
  const result: ProviderFixtureBatchItem[] = [];
  const mappingByExternalId = await loadMappingsByExternalId(mappings, fixtures);
  const resolvedFixtures = new Array<MatchProviderMapping | null>(fixtures.length);
  const unresolvedMatchIds: string[] = [];
  for (let index = 0; index < fixtures.length; index += 1) {
    const fixture = fixtures[index]!;
    const fixtureId = fixture.fixture?.id;
    if (fixtureId === undefined || String(fixtureId).length === 0) {
      resolvedFixtures[index] = null;
      continue;
    }
    const provider = (fixture.provider ?? "api_football") as Provider;
    const mapping = mappingByExternalId === null
      ? await mappings.findByProviderAndExternalId(provider, String(fixtureId))
      : mappingByExternalId.get(String(fixtureId)) ?? null;
    resolvedFixtures[index] = mapping;
    if (mapping !== null && !ids.has(mapping.match_id)) {
      unresolvedMatchIds.push(mapping.match_id);
    }
  }
  const effectiveMatches = unresolvedMatchIds.length > 0 && typeof repo.matches?.findById === "function"
    ? await resolveEffectiveMatchesByIds(repo.matches, unresolvedMatchIds)
    : new Map();
  for (let index = 0; index < fixtures.length; index += 1) {
    const fixture = fixtures[index]!;
    const fixtureId = fixture.fixture?.id;
    if (fixtureId === undefined || String(fixtureId).length === 0) {
      result.push({ fixture, payload: { fixture }, ...(seasonId === undefined ? {} : { seasonId }) });
      continue;
    }
    const provider = (fixture.provider ?? "api_football") as Provider;
    const mapping = resolvedFixtures[index] ?? null;
    if (mapping !== null) {
      const targetMatchId = ids.has(mapping.match_id)
        ? mapping.match_id
        : effectiveMatches.get(mapping.match_id)?.match_id ?? null;
      if (targetMatchId !== null && ids.has(targetMatchId)) {
        result.push({ fixture, payload: { fixture }, ...(seasonId === undefined ? {} : { seasonId }) });
      }
      continue;
    }
    if (provider !== "5dollar" && provider !== "openfoot" && provider !== "sportapi" && provider !== "api_football") continue;
    const normalized = normalizeFixture(fixture, providerLeagueRefs, serverNow, seasonId);
    if (normalized.entityFailed) continue;
    const crossMatch = await ensureCrossSourceMatchMapping(repo, normalized.fixture, serverNow, ids, providerLeagueRefs, seasonId);
    if (crossMatch.match_id !== null && ids.has(crossMatch.match_id)) result.push({ fixture, payload: { fixture }, ...(seasonId === undefined ? {} : { seasonId }) });
  }
  return result;
}

export interface ActiveWindowLoadOptions {
  includeOverdueDailyFallback?: boolean;
  overdueStatus?: { allOverdueLeaguesSucceeded: boolean };
  telegramAlert?: MatchAlertNotifier | undefined;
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
  const matches = jobType === "post_finish_verify"
    ? (await Promise.all(
        rawMatches.map(async (match) =>
          (await isInvalidFinalScoreAutoRetryPaused(repo, match.match_id)) ? null : match,
        ),
      )).filter((match): match is NonNullable<typeof match> => match !== null)
    : rawMatches;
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
        const fixtures = await client.getFixtures({
          dateFrom: new Date(earliestKickoffMs).toISOString().slice(0, 10),
          dateTo: new Date(latestKickoffMs).toISOString().slice(0, 10),
          leagueId: league.api_football_league_id,
          leagueKey: league.league_id,
          season: seasonId.split("_")[0]!,
          seasonId,
          jobType,
          serverNow,
        });
        leagueItems.push(...await fixturesToItems(repo, fixtures, ids, serverNow, providerLeagueRefs, seasonId));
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
  const afActiveTriggerIds = new Set<string>();
  const afSweptMatchIds = new Set<string>();
  const afDayCache = new Map<string, readonly ApiFootballFixture[]>();
  const fetchAfByDate = async (date: string): Promise<readonly ApiFootballFixture[]> => {
    const cached = afDayCache.get(date);
    if (cached !== undefined) return cached;
    if (client.getFixturesByDateFromSource) {
      const rows = await client.getFixturesByDateFromSource("af", date, serverNow);
      afDayCache.set(date, rows);
      return rows;
    }
    return [];
  };

  for (const leagueId of orderedIds) {
    const league = findSupportedLeagueById(leagueId);
    if (!league) continue;
    const rawSources: readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[] =
      client.getResultComparisonSources(leagueId);
    const orderedSources = [
      ...rawSources.filter((entry) => entry.role === "secondary"),
      ...rawSources.filter((entry) => entry.role === "fallback" && entry.sourceId === "sp"),
      ...rawSources.filter((entry) => entry.role === "fallback" && entry.sourceId === "af"),
      ...rawSources.filter((entry) => entry.role === "fallback" && entry.sourceId !== "sp" && entry.sourceId !== "af"),
    ];
    const hasAfSource = orderedSources.some((entry) => entry.sourceId === "af");
    const resolvedMatchIds = new Set<string>();
    let secondarySucceeded: boolean = false;

    for (const source of orderedSources) {
      const skipFallbackForResolved: boolean = source.role === "fallback" && secondarySucceeded;
      // 解除 isInvalidFinalScoreAutoRetryPaused 对备源/兜底源的一刀切封杀，确保主源连错暂停后仍由 sp/af 兜底。
      const matches: Match[] = (await repo.matches.findActiveWindow({
        jobType: "post_finish_verify",
        now: serverNow,
        limit: WINDOW_CANDIDATE_LIMIT,
        ...(options?.includeOverdueDailyFallback === undefined
          ? {}
          : { includeOverdueDailyFallback: options.includeOverdueDailyFallback }),
      })).filter((match) =>
        match.league_id === leagueId &&
        match.superseded_by == null &&
        !resolvedMatchIds.has(match.match_id) &&
        !(match.result_version > 0 && new Set(match.compared_providers ?? []).size >= 2) &&
        // 若已有 secondary 正常返回，已有 result_version > 0 的场次不再额外唤醒 fallback（保护 sp/af 配额）；
        // 仍无合法赛果（result_version === 0 或未完场）的场次继续允许进入 fallback 兜底。
        !(skipFallbackForResolved && match.result_version > 0 && match.match_status === MatchStatus.Finished),
      );
      if (matches.length === 0) continue;

      let activeSourceMatches: Match[] = matches;
      if (source.sourceId === "sp") {
        const eligibleForSp: Match[] = [];
        for (const match of matches) {
          const spWatch = await readSpFallbackWatch(repo, match.match_id);
          if (canAttemptSpFallback(match, spWatch, serverNow)) {
            eligibleForSp.push(match);
          }
        }
        if (eligibleForSp.length === 0) continue;
        activeSourceMatches = eligibleForSp;
      }

      if (source.sourceId === "af") {
        const eligibleForAf: Match[] = [];
        for (const match of activeSourceMatches) {
          if (afSweptMatchIds.has(match.match_id)) continue;
          const kickoffDate = match.kickoff_at.toISOString().slice(0, 10);
          if (!isWithinApiFootballFreeWindow(kickoffDate, serverNow)) continue;
          const watch = await readAfFallbackWatch(repo, match.match_id);
          if (canActivelyTriggerAf(match, watch, serverNow)) {
            eligibleForAf.push(match);
            afActiveTriggerIds.add(match.match_id);
          }
        }
        if (eligibleForAf.length === 0) continue;

        if (client.getFixturesByDateFromSource) {
          const sweepItems: ProviderFixtureBatchItem[] = [];
          await runAfPiggybackSweep({
            repo,
            activeTriggerMatchIds: eligibleForAf.map((match) => match.match_id),
            fetchByDate: async (date) => {
              const rows = await fetchAfByDate(date);
              return rows;
            },
            serverNow,
            providerLeagueRefs,
            ...(options?.telegramAlert === undefined ? {} : { telegramAlert: options.telegramAlert }),
          }).then(async (sweep) => {
            for (const id of sweep.scanned_match_ids) afSweptMatchIds.add(id);
            const allRows = sweep.dates_fetched.flatMap((date) => afDayCache.get(date) ?? []);
            const finishedAfRows = allRows.filter(
              (fixture) => mapProviderStatus(fixture.fixture?.status?.short).kind === MatchStatus.Finished,
            );
            const targetIds = new Set(sweep.scanned_match_ids);
            if (finishedAfRows.length > 0 && targetIds.size > 0) {
              sweepItems.push(...await fixturesToItems(repo, finishedAfRows, targetIds, serverNow, providerLeagueRefs));
            }
          }).catch((error) => {
            client.recordComparisonSkipped?.("af", leagueId, error);
          });
          if (sweepItems.length > 0) {
            yield sweepItems;
          }
          continue;
        }
      }

      for (const seasonId of new Set(activeSourceMatches.map((match) => match.season_id))) {
        const seasonMatches = activeSourceMatches.filter((match) => match.season_id === seasonId);
        const dates = [...new Set(seasonMatches.flatMap((match) => {
          const date = match.kickoff_at.toISOString().slice(0, 10);
          if (source.sourceId === "af") {
            return isWithinApiFootballFreeWindow(date, serverNow) ? [date] : [];
          }
          return [date, new Date(new Date(`${date}T00:00:00.000Z`).getTime() + DAY_MS).toISOString().slice(0, 10)];
        }))].sort();
        if (dates.length === 0) continue;

        const fixtures: ApiFootballFixture[] = [];
        for (const date of dates) {
          try {
            const rows = await client.getFixturesFromSource(source.sourceId, {
              dateFrom: date, dateTo: date, leagueId: league.api_football_league_id,
              leagueKey: league.league_id,
              season: seasonId.split("_")[0]!, seasonId,
              jobType: "post_finish_verify", serverNow,
            });
            // 副源对比只采集已明确终局（finished）的赛果，忽略滞后 LIVE/NS/取消观测。
            fixtures.push(...rows.filter((fixture) => mapProviderStatus(fixture.fixture?.status?.short).kind === MatchStatus.Finished));
            if (source.role === "secondary") secondarySucceeded = true;
          } catch (error) {
            client.recordComparisonSkipped?.(source.sourceId, leagueId, error);
          }
        }

        const expectedProvider = source.sourceId === "sp" ? "sportapi"
          : source.sourceId === "af" ? "api_football"
          : source.sourceId === "5d" ? "5dollar"
          : source.sourceId === "of" ? "openfoot"
          : source.sourceId === "bsd" ? "bsd"
          : "football_data";
        const yieldMatches = new Set(seasonMatches.map((match) => match.match_id));
        const matchProviderMappings = repo.matchProviderMappings;
        if (source.sourceId === "sp") {
          const canLookup = matchProviderMappings !== undefined && typeof matchProviderMappings.findByMatchId === "function";
          const observerRepo: MatchFixtureObserverRepo | null = canLookup
            ? { ...repo, matchProviderMappings }
            : null;
          for (const match of seasonMatches) {
            const raw = observerRepo !== null && fixtures.length > 0
              ? await findFixtureForMatch({
                  repo: observerRepo,
                  match,
                  fixtures,
                  serverNow,
                  expectedProvider,
                  ...(providerLeagueRefs === undefined ? {} : { providerLeagueRefs }),
                })
              : undefined;
            if (raw === undefined) {
              await recordSpFallbackAttempt(repo, match, serverNow);
              continue;
            }
            const normalized = normalizeFixture(raw, providerLeagueRefs, serverNow, match.season_id);
            if (
              normalized.entityFailed ||
              normalized.fixture.status.kind !== MatchStatus.Finished ||
              normalized.fixture.fulltime === null
            ) {
              await recordSpFallbackAttempt(repo, match, serverNow);
              continue;
            }
            const rawShort = String(normalized.fixture.rawStatus ?? "").toUpperCase();
            const isAetPen = rawShort === "AET" || rawShort === "PEN";
            if (!isAetPen) {
              // 杯赛普通 FT 由 sp 直接命中结算，加入 resolvedMatchIds，0 消耗 af 额度。
              await clearSpFallbackWatch(repo, match.match_id, serverNow);
              resolvedMatchIds.add(match.match_id);
              continue;
            }
            if (league.is_cup && hasAfSource) {
              const watch = await readAfFallbackWatch(repo, match.match_id);
              if (canActivelyTriggerAf(match, watch, serverNow)) {
                // 杯赛近 3 天 AET/PEN 暂不加入 resolvedMatchIds，交由 af 拿真实 90 分钟比分。
                await writeAfFallbackWatch(
                  repo,
                  match.match_id,
                  {
                    ...(watch ?? defaultAfFallbackWatchState(serverNow)),
                    eligible: true,
                    sp_aet_pen_pending: true,
                  },
                  serverNow,
                  { reason: "sportapi_extra_time_score_not_regular", raw_status: rawShort },
                );
                continue;
              }
            }
            resolvedMatchIds.add(match.match_id);
          }
        } else if (fixtures.length > 0 && matchProviderMappings !== undefined && typeof matchProviderMappings.findByMatchId === "function") {
          const observerRepo: MatchFixtureObserverRepo = { ...repo, matchProviderMappings };
          for (const match of seasonMatches) {
            const raw = await findFixtureForMatch({
              repo: observerRepo,
              match,
              fixtures,
              serverNow,
              expectedProvider,
              ...(providerLeagueRefs === undefined ? {} : { providerLeagueRefs }),
            });
            if (raw !== undefined) {
              resolvedMatchIds.add(match.match_id);
            }
          }
        }

        yield await fixturesToItems(repo, fixtures, yieldMatches, serverNow, providerLeagueRefs, seasonId);
      }
    }
  }
  void afActiveTriggerIds;
}
