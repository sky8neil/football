import { findSupportedLeagueById, type ProviderLeagueRefs } from "../domain/config.js";
import { AnomalyStatus, AnomalyType, MatchStatus, Provider, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { ActiveWindowCursor, ActiveWindowQuery } from "../infrastructure/active-window-query.js";
import {
  InMemorySchedulerStateStore,
  type SchedulerStateStore,
  type StaleRecoveryGroupProgress,
} from "../infrastructure/cloudbase-scheduler-state.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { resolveMatchDisplayLabel, type MatchAlertNotifier } from "../infrastructure/telegram-alert.js";
import { isWithinApiFootballFreeWindow } from "../provider/api-football-adapter.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { ProviderBudgetDeniedError } from "../provider/budget.js";
import { ProviderQuotaExceededError } from "../provider/http.js";
import { mapProviderStatus } from "../provider/status.js";
import type { ApiFootballFixture } from "../provider/types.js";
import {
  canActivelyTriggerAf,
  canAttemptSpFallback,
  readAfFallbackWatch,
  readSpFallbackWatch,
  recordSpFallbackAttempt,
  runAfPiggybackSweep,
} from "./af-piggyback-sweep.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";
import { ProviderFixtureSyncService, type AfFallbackPolicyOptions } from "./provider-fixture-sync.js";
import {
  ProviderFixtureSyncJobService,
  type ProviderFixtureBatchItem,
  type ProviderFixtureSyncJobOutcome,
  type ProviderFixtureSyncLockOptions,
  type ProviderFixtureSyncRetryOptions,
} from "./provider-sync-job.js";
import { fixturesToItems, type ProviderWindowFixtureClient } from "./provider-window-loader.js";

export const STALE_RECOVERY_ROUND_CAP = 10;
/** 滞留兜底（stale_recovery）单场连续失败上限。 */
export const STALE_RECOVERY_MAX_ATTEMPTS = 2;
const DAY_MS = 24 * 60 * 60_000;

export async function isStaleRecoveryPaused(
  repo: Pick<AppRepository, "anomalies">,
  matchId: string,
): Promise<boolean> {
  if (repo.anomalies === undefined) return false;
  const keys = [
    `${matchId}:${AnomalyType.ProviderResultPending}`,
    `${matchId}:${AnomalyType.InvalidFinalScore}`,
    `${matchId}:${AnomalyType.FinishedNoScore}`,
  ];
  for (const key of keys) {
    const anomaly = await repo.anomalies.findByKey(key);
    if (anomaly !== null && anomaly.status === AnomalyStatus.Open && anomaly.details?.stale_recovery_paused === true) {
      return true;
    }
  }
  return false;
}

async function recordStaleRecoveryAttempt(
  repo: AppRepository,
  matchId: string,
  serverNow: Date,
): Promise<{ attempts: number; paused: boolean; anomalyType: AnomalyType }> {
  const anomalies = repo.anomalies;
  if (anomalies === undefined) {
    return { attempts: 0, paused: false, anomalyType: AnomalyType.ProviderResultPending };
  }
  const targetAnomalyKey = await (async () => {
    for (const type of [AnomalyType.ProviderResultPending, AnomalyType.InvalidFinalScore, AnomalyType.FinishedNoScore]) {
      const existing = await anomalies.findByKey(`${matchId}:${type}`);
      if (existing !== null && existing.status === AnomalyStatus.Open) {
        return { type, blocking: existing.blocking, existing };
      }
    }
    return { type: AnomalyType.ProviderResultPending, blocking: false, existing: null };
  })();

  const prevAttempts = typeof targetAnomalyKey.existing?.details?.stale_recovery_attempts === "number"
    && Number.isInteger(targetAnomalyKey.existing.details.stale_recovery_attempts)
    ? targetAnomalyKey.existing.details.stale_recovery_attempts
    : 0;
  const nextAttempts = prevAttempts + 1;
  const paused = nextAttempts >= STALE_RECOVERY_MAX_ATTEMPTS;
  const details: Record<string, unknown> = {
    ...(targetAnomalyKey.existing?.details ?? { reason: "stale_recovery_unresolved" }),
    stale_recovery_attempts: nextAttempts,
    stale_recovery_paused: paused,
    last_stale_recovery_at: serverNow.toISOString(),
  };

  if (typeof repo.withTransaction === "function") {
    await repo.withTransaction(async (tx) => {
      if (tx.anomalies === undefined) return;
      await persistAnomalyInTransaction(
        tx,
        matchId,
        targetAnomalyKey.type,
        { open: true, blocking: targetAnomalyKey.blocking },
        details,
        serverNow,
      );
    });
  } else {
    await persistAnomalyInTransaction(
      { anomalies },
      matchId,
      targetAnomalyKey.type,
      { open: true, blocking: targetAnomalyKey.blocking },
      details,
      serverNow,
    );
  }
  return { attempts: nextAttempts, paused, anomalyType: targetAnomalyKey.type };
}

async function notifyStaleRecoveryPaused(
  repo: AppRepository,
  telegramAlert: MatchAlertNotifier | undefined,
  match: Match,
  attempt: { paused: boolean; anomalyType: AnomalyType },
  serverNow: Date,
): Promise<void> {
  if (telegramAlert === undefined || !attempt.paused) return;
  const statusHint = attempt.anomalyType === AnomalyType.FinishedNoScore
    ? "finished_no_score"
    : attempt.anomalyType === AnomalyType.InvalidFinalScore
      ? "invalid_final_score"
      : match.match_status;
  const matchLabel = await resolveMatchDisplayLabel(repo, match);
  await telegramAlert.notifyMatchManualNeeded({
    matchId: match.match_id,
    leagueId: match.league_id,
    matchLabel,
    kickoffAt: match.kickoff_at,
    matchStatus: statusHint,
    reason: "主源与兜底源均无合法比分",
    serverNow,
  });
}

type StaleRecoveryClient = ProviderWindowFixtureClient & { log?: (entry: Record<string, unknown>) => void };

export interface StaleRecoveryBatchOptions {
  after?: ActiveWindowCursor | null;
  groupProgress?: StaleRecoveryGroupProgress | null;
  onCursorAdvance?: (
    nextCursor: ActiveWindowCursor | null,
    nextGroupProgress?: StaleRecoveryGroupProgress | null,
  ) => Promise<void> | void;
  telegramAlert?: MatchAlertNotifier | undefined;
}

function kickoffMs(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  return new Date(value).getTime();
}

function toStaleRecoveryCursor(match: Match): ActiveWindowCursor {
  const kickoff = match.kickoff_at instanceof Date ? match.kickoff_at : new Date(match.kickoff_at);
  return { kickoff_at: kickoff, match_id: match.match_id };
}

function compareStaleCursorOrder(left: Match, right: Match): number {
  const delta = kickoffMs(left.kickoff_at) - kickoffMs(right.kickoff_at);
  if (delta !== 0) return delta;
  if (left.match_id < right.match_id) return -1;
  if (left.match_id > right.match_id) return 1;
  return 0;
}

function matchKickoffDay(match: Match): string {
  return new Date(kickoffMs(match.kickoff_at)).toISOString().slice(0, 10);
}

function candidateDates(matches: readonly Match[]): string[] {
  return [...new Set(matches.flatMap((match) => {
    const day = matchKickoffDay(match);
    return [day, new Date(Date.parse(`${day}T00:00:00.000Z`) + DAY_MS).toISOString().slice(0, 10)];
  }))].sort();
}

interface StaleRecoveryDayGroup {
  leagueId: string;
  seasonId: string;
  kickoffDay: string;
  matches: Match[];
}

function groupStaleCandidates(sortedCandidates: readonly Match[]): StaleRecoveryDayGroup[] {
  const groups: StaleRecoveryDayGroup[] = [];
  for (const match of sortedCandidates) {
    const kickoffDay = matchKickoffDay(match);
    const last = groups[groups.length - 1];
    if (
      last !== undefined &&
      last.leagueId === match.league_id &&
      last.seasonId === match.season_id &&
      last.kickoffDay === kickoffDay
    ) {
      last.matches.push(match);
    } else {
      groups.push({
        leagueId: match.league_id,
        seasonId: match.season_id,
        kickoffDay,
        matches: [match],
      });
    }
  }
  return groups;
}

function dateCacheKey(leagueId: string, seasonId: string, date: string): string {
  return `${leagueId}|${seasonId}|${date}`;
}

function groupProgressKey(group: Pick<StaleRecoveryDayGroup, "leagueId" | "seasonId" | "kickoffDay">): string {
  return `${group.leagueId}|${group.seasonId}|${group.kickoffDay}`;
}

async function fetchCachedDateFixtures(
  dates: readonly string[],
  leagueId: string,
  seasonId: string,
  cache: Map<string, readonly ApiFootballFixture[]>,
  fetcher: (date: string) => Promise<readonly ApiFootballFixture[]>,
): Promise<ApiFootballFixture[]> {
  const fixtures: ApiFootballFixture[] = [];
  for (const date of dates) {
    const key = dateCacheKey(leagueId, seasonId, date);
    let rows = cache.get(key);
    if (rows === undefined) {
      rows = await fetcher(date);
      cache.set(key, rows);
    }
    fixtures.push(...rows);
  }
  return fixtures;
}

function collectCachedFixtures(
  dates: readonly string[],
  leagueId: string,
  seasonId: string,
  cache: ReadonlyMap<string, readonly ApiFootballFixture[]>,
): ApiFootballFixture[] {
  const fixtures: ApiFootballFixture[] = [];
  for (const date of dates) {
    const rows = cache.get(dateCacheKey(leagueId, seasonId, date));
    if (rows !== undefined) fixtures.push(...rows);
  }
  return fixtures;
}

function findContiguousLast(sortedCandidates: readonly Match[], processedIds: ReadonlySet<string>): Match | null {
  let contiguousLast: Match | null = null;
  for (const candidate of sortedCandidates) {
    if (!processedIds.has(candidate.match_id)) break;
    contiguousLast = candidate;
  }
  return contiguousLast;
}

export async function* loadStaleRecoveryBatches(
  repo: AppRepository,
  client: StaleRecoveryClient,
  serverNow: Date,
  providerLeagueRefs?: ProviderLeagueRefs,
  log: ((entry: Record<string, unknown>) => void) | undefined = client.log,
  options?: StaleRecoveryBatchOptions,
): AsyncGenerator<readonly ProviderFixtureBatchItem[]> {
  let activeAfter: ActiveWindowCursor | null = options?.after ?? null;
  let pendingGroupProgress: StaleRecoveryGroupProgress | null = options?.groupProgress ?? null;
  let query: ActiveWindowQuery = {
    jobType: "stale_recovery",
    now: serverNow,
    limit: STALE_RECOVERY_ROUND_CAP,
    ...(activeAfter === null ? {} : { after: activeAfter }),
  };
  let candidates = await repo.matches.findActiveWindow(query);
  if (candidates.length === 0 && activeAfter !== null) {
    // 游标越过队尾时同轮回卷到队首，避免浪费一轮空扫描
    activeAfter = null;
    pendingGroupProgress = null;
    query = { jobType: "stale_recovery", now: serverNow, limit: STALE_RECOVERY_ROUND_CAP };
    candidates = await repo.matches.findActiveWindow(query);
  }
  if (candidates.length === 0) {
    await options?.onCursorAdvance?.(null, null);
    return;
  }
  if (candidates.length === STALE_RECOVERY_ROUND_CAP) log?.({ event: "provider_stale_recovery_capped", cap: STALE_RECOVERY_ROUND_CAP });
  const unpausedCandidates: Match[] = [];
  for (const candidate of candidates) {
    if (await isStaleRecoveryPaused(repo, candidate.match_id)) continue;
    unpausedCandidates.push(candidate);
  }
  const sortedCandidates = [...unpausedCandidates].sort(compareStaleCursorOrder);
  const candidateIds = new Set(unpausedCandidates.map((match) => match.match_id));
  const processedIds = new Set<string>();
  const primaryCache = new Map<string, readonly ApiFootballFixture[]>();
  const secondaryCache = new Map<string, readonly ApiFootballFixture[]>();
  const spCache = new Map<string, readonly ApiFootballFixture[]>();
  const afDayCache = new Map<string, readonly ApiFootballFixture[]>();
  let secondaryExhausted = false;
  const fetchAfByDate = async (date: string): Promise<readonly ApiFootballFixture[]> => {
    const cached = afDayCache.get(date);
    if (cached !== undefined) return cached;
    if (client.getFixturesByDateFromSource) {
      const rows = await client.getFixturesByDateFromSource("af", date, serverNow, SyncJobType.StaleRecovery);
      afDayCache.set(date, rows);
      return rows;
    }
    return [];
  };

  for (const group of groupStaleCandidates(sortedCandidates)) {
    const league = findSupportedLeagueById(group.leagueId);
    if (!league) {
      for (const match of group.matches) processedIds.add(match.match_id);
      continue;
    }
    const season = group.seasonId.split("_")[0]!;
    const groupMatchIds = new Set(group.matches.map((match) => match.match_id));
    const currentGroupKey = groupProgressKey(group);
    const allPrimaryDates = candidateDates(group.matches);
    const priorCompletedPrimaryDates =
      pendingGroupProgress !== null && pendingGroupProgress.group_key === currentGroupKey
        ? new Set(pendingGroupProgress.completed_primary_dates)
        : new Set<string>();
    pendingGroupProgress = null;
    let source: "primary" | "of" = "primary";
    let activePhaseDates = allPrimaryDates.filter((date) => !priorCompletedPrimaryDates.has(date));
    let activeTargetIds = groupMatchIds;
    let fetchingPhase: "primary" | "of" | null = null;
    try {
      fetchingPhase = "primary";
      const primaryFixtures = await fetchCachedDateFixtures(
        activePhaseDates,
        group.leagueId,
        group.seasonId,
        primaryCache,
        (date) => client.getFixtures({
          dateFrom: date,
          dateTo: date,
          leagueId: league.api_football_league_id,
          leagueKey: league.league_id,
          season,
          seasonId: group.seasonId,
          jobType: SyncJobType.StaleRecovery,
          serverNow,
        }),
      );
      fetchingPhase = null;
      const primaryItems = await fixturesToItems(
        repo,
        primaryFixtures,
        groupMatchIds,
        serverNow,
        providerLeagueRefs,
        group.seasonId,
      );
      if (primaryItems.length > 0) {
        yield primaryItems;
      }
      if (!client.getFixturesFromSource || secondaryExhausted) {
        for (const match of group.matches) processedIds.add(match.match_id);
        continue;
      }
      const remaining = (await repo.matches.findActiveWindow(query)).filter((match) =>
        groupMatchIds.has(match.match_id),
      );
      const remainingIds = new Set(remaining.map((match) => match.match_id));
      for (const match of group.matches) {
        if (!remainingIds.has(match.match_id)) processedIds.add(match.match_id);
      }
      if (remaining.length === 0) {
        continue;
      }
      source = "of";
      activePhaseDates = candidateDates(remaining);
      activeTargetIds = remainingIds;
      fetchingPhase = "of";
      const getFromSource = client.getFixturesFromSource.bind(client);
      const secondaryFixtures = await fetchCachedDateFixtures(
        activePhaseDates,
        group.leagueId,
        group.seasonId,
        secondaryCache,
        (date) => getFromSource("of", {
          dateFrom: date,
          dateTo: date,
          leagueId: league.api_football_league_id,
          leagueKey: league.league_id,
          season,
          seasonId: group.seasonId,
          jobType: SyncJobType.StaleRecovery,
          serverNow,
        }),
      );
      fetchingPhase = null;
      const secondaryItems = await fixturesToItems(
        repo,
        secondaryFixtures,
        remainingIds,
        serverNow,
        providerLeagueRefs,
        group.seasonId,
      );
      if (secondaryItems.length > 0) {
        yield secondaryItems;
      }

      // 主源与 of 均未推进完场时，按 sp → af 顺序尝试兜底源。
      const afterOfRemaining = (await repo.matches.findActiveWindow(query)).filter((match) =>
        groupMatchIds.has(match.match_id),
      );
      if (afterOfRemaining.length > 0 && client.getResultComparisonSources) {
        const compSources = client.getResultComparisonSources(group.leagueId);
        const hasSp = compSources.some((entry) => entry.sourceId === "sp");
        const hasAf = compSources.some((entry) => entry.sourceId === "af");
        const getFromSourceLocal = client.getFixturesFromSource.bind(client);

        if (hasSp) {
          const spEligible: Match[] = [];
          for (const match of afterOfRemaining) {
            const spWatch = await readSpFallbackWatch(repo, match.match_id);
            if (canAttemptSpFallback(match, spWatch, serverNow)) {
              spEligible.push(match);
            }
          }
          if (spEligible.length > 0) {
            const spTargetIds = new Set(spEligible.map((match) => match.match_id));
            const spDates = candidateDates(spEligible);
            let spFixtures: ApiFootballFixture[] = [];
            let spFailed = false;
            try {
              spFixtures = await fetchCachedDateFixtures(
                spDates,
                group.leagueId,
                group.seasonId,
                spCache,
                (date) => getFromSourceLocal("sp", {
                  dateFrom: date,
                  dateTo: date,
                  leagueId: league.api_football_league_id,
                  leagueKey: league.league_id,
                  season,
                  seasonId: group.seasonId,
                  jobType: SyncJobType.StaleRecovery,
                  serverNow,
                }),
              );
              const spItems = await fixturesToItems(
                repo,
                spFixtures,
                spTargetIds,
                serverNow,
                providerLeagueRefs,
                group.seasonId,
              );
              if (spItems.length > 0) {
                yield spItems;
              }
            } catch (spError) {
              spFailed = true;
              client.recordComparisonSkipped?.("sp", group.leagueId, spError);
            }

            const afterSpAttemptRemaining = spFailed
              ? spEligible
              : (await repo.matches.findActiveWindow(query)).filter((match) =>
                  spTargetIds.has(match.match_id),
                );
            const spMatchedValidIds = new Set<string>();
            if (
              !spFailed &&
              spFixtures.length > 0 &&
              repo.matchProviderMappings !== undefined &&
              typeof repo.matchProviderMappings.findByMatchId === "function"
            ) {
              const observerRepo: MatchFixtureObserverRepo = {
                ...repo,
                matchProviderMappings: repo.matchProviderMappings,
              };
              for (const match of afterSpAttemptRemaining) {
                const raw = await findFixtureForMatch({
                  repo: observerRepo,
                  match,
                  fixtures: spFixtures,
                  serverNow,
                  expectedProvider: Provider.SportApi,
                  ...(providerLeagueRefs === undefined ? {} : { providerLeagueRefs }),
                });
                if (raw === undefined) continue;
                const normalized = normalizeFixture(raw, providerLeagueRefs, serverNow, match.season_id);
                if (
                  !normalized.entityFailed &&
                  normalized.fixture.status.kind === MatchStatus.Finished &&
                  normalized.fixture.fulltime !== null
                ) {
                  spMatchedValidIds.add(match.match_id);
                }
              }
            }
            for (const match of afterSpAttemptRemaining) {
              if (!spMatchedValidIds.has(match.match_id)) {
                await recordSpFallbackAttempt(repo, match, serverNow);
              }
            }
          }
        }

        const afterSpRemaining = (await repo.matches.findActiveWindow(query)).filter((match) =>
          groupMatchIds.has(match.match_id),
        );
        if (afterSpRemaining.length > 0 && hasAf) {
          const afTriggers: string[] = [];
          for (const match of afterSpRemaining) {
            const kickoffDate = matchKickoffDay(match);
            if (!isWithinApiFootballFreeWindow(kickoffDate, serverNow)) continue;
            const watch = await readAfFallbackWatch(repo, match.match_id);
            if (canActivelyTriggerAf(match, watch, serverNow)) {
              afTriggers.push(match.match_id);
            }
          }
          if (afTriggers.length > 0 && client.getFixturesByDateFromSource) {
            const sweep = await runAfPiggybackSweep({
              repo,
              activeTriggerMatchIds: afTriggers,
              fetchByDate: fetchAfByDate,
              serverNow,
              providerLeagueRefs,
              log,
              ...(options?.telegramAlert === undefined ? {} : { telegramAlert: options.telegramAlert }),
            });
            const allRows = sweep.dates_fetched.flatMap((date) => afDayCache.get(date) ?? []);
            const finishedAfRows = allRows.filter(
              (row) => mapProviderStatus(row.fixture?.status?.short).kind === MatchStatus.Finished,
            );
            const targetIds = new Set(sweep.scanned_match_ids);
            if (finishedAfRows.length > 0 && targetIds.size > 0) {
              const afItems = await fixturesToItems(
                repo,
                finishedAfRows,
                targetIds,
                serverNow,
                providerLeagueRefs,
                group.seasonId,
              );
              if (afItems.length > 0) {
                yield afItems;
              }
            }
          } else if (afTriggers.length > 0) {
            const afTargetIds = new Set(afTriggers);
            const afDates = [...new Set(afterSpRemaining
              .filter((match) => afTargetIds.has(match.match_id))
              .map((match) => matchKickoffDay(match))
              .filter((date) => isWithinApiFootballFreeWindow(date, serverNow)))].sort();
            try {
              const afFixtures: ApiFootballFixture[] = [];
              for (const date of afDates) {
                afFixtures.push(...await getFromSourceLocal("af", {
                  dateFrom: date,
                  dateTo: date,
                  leagueId: league.api_football_league_id,
                  leagueKey: league.league_id,
                  season,
                  seasonId: group.seasonId,
                  jobType: SyncJobType.StaleRecovery,
                  serverNow,
                }));
              }
              const afItems = await fixturesToItems(
                repo,
                afFixtures,
                afTargetIds,
                serverNow,
                providerLeagueRefs,
                group.seasonId,
              );
              if (afItems.length > 0) {
                yield afItems;
              }
            } catch (afError) {
              client.recordComparisonSkipped?.("af", group.leagueId, afError);
            }
          }
        }

        const stillRemaining = (await repo.matches.findActiveWindow(query)).filter((match) =>
          groupMatchIds.has(match.match_id),
        );
        for (const match of stillRemaining) {
          const attempt = await recordStaleRecoveryAttempt(repo, match.match_id, serverNow);
          await notifyStaleRecoveryPaused(repo, options?.telegramAlert, match, attempt, serverNow);
        }
      } else if (afterOfRemaining.length > 0 && repo.anomalies !== undefined && typeof repo.matches.findById === "function") {
        // 仅当调用方传入完整仓储（非简化 stub）时记录单场 stale_recovery 连续失败次数。
        for (const match of afterOfRemaining) {
          const attempt = await recordStaleRecoveryAttempt(repo, match.match_id, serverNow);
          await notifyStaleRecoveryPaused(repo, options?.telegramAlert, match, attempt, serverNow);
        }
      }
      for (const match of group.matches) processedIds.add(match.match_id);
    } catch (error) {
      const partialPhase = fetchingPhase;
      fetchingPhase = null;
      if (partialPhase !== null) {
        const activeCache = partialPhase === "of" ? secondaryCache : primaryCache;
        const partialFixtures = collectCachedFixtures(
          activePhaseDates,
          group.leagueId,
          group.seasonId,
          activeCache,
        );
        if (partialFixtures.length > 0) {
          const partialItems = await fixturesToItems(
            repo,
            partialFixtures,
            activeTargetIds,
            serverNow,
            providerLeagueRefs,
            group.seasonId,
          );
          if (partialItems.length > 0) {
            yield partialItems;
          }
        }
      }
      if (error instanceof ProviderBudgetDeniedError || error instanceof ProviderQuotaExceededError) {
        if (source === "of") {
          secondaryExhausted = true;
          log?.({
            event: "provider_stale_recovery_secondary_exhausted",
            league_id: group.leagueId,
            kickoff_day: group.kickoffDay,
          });
          for (const match of group.matches) processedIds.add(match.match_id);
          continue;
        }
        const activeMatches = await repo.matches.findActiveWindow(query);
        const activeIds = new Set(activeMatches.map((match) => match.match_id));
        for (const matchId of activeTargetIds) {
          if (!activeIds.has(matchId)) processedIds.add(matchId);
        }
        const remaining = activeMatches.filter((match) => candidateIds.has(match.match_id)).length;
        log?.({ event: "provider_stale_recovery_exhausted", remaining });
        const contiguousLast = findContiguousLast(sortedCandidates, processedIds);
        const hasUnprocessedInGroup = group.matches.some((match) => !processedIds.has(match.match_id));
        const shouldPersistGroupProgress =
          hasUnprocessedInGroup &&
          (contiguousLast === null ||
            group.matches.some((match) => match.match_id === contiguousLast.match_id));
        const completedPrimaryDates = shouldPersistGroupProgress
          ? allPrimaryDates.filter(
            (date) =>
              priorCompletedPrimaryDates.has(date) ||
              primaryCache.has(dateCacheKey(group.leagueId, group.seasonId, date)),
          )
          : [];
        const nextGroupProgress: StaleRecoveryGroupProgress | null =
          shouldPersistGroupProgress &&
          completedPrimaryDates.length > 0 &&
          completedPrimaryDates.length < allPrimaryDates.length
            ? { group_key: currentGroupKey, completed_primary_dates: completedPrimaryDates }
            : null;
        if (contiguousLast !== null) {
          await options?.onCursorAdvance?.(toStaleRecoveryCursor(contiguousLast), nextGroupProgress);
        } else if (nextGroupProgress !== null) {
          await options?.onCursorAdvance?.(activeAfter, nextGroupProgress);
        }
        return;
      }
      client.recordComparisonSkipped?.(
        source === "of" ? "of" : group.leagueId === "chinese_super_league" ? "bsd" : "fd",
        group.leagueId,
        error,
      );
      for (const match of group.matches) processedIds.add(match.match_id);
    }
  }
  const rawSortedCandidates = [...candidates].sort(compareStaleCursorOrder);
  const nextCursor = candidates.length >= STALE_RECOVERY_ROUND_CAP
    ? toStaleRecoveryCursor(rawSortedCandidates[rawSortedCandidates.length - 1]!)
    : null;
  await options?.onCursorAdvance?.(nextCursor, null);
}

export class ProviderStaleRecoveryService {
  private readonly fixtureJob: ProviderFixtureSyncJobService;
  private readonly schedulerState: Pick<
    SchedulerStateStore,
    "getStaleRecoveryCursor" | "upsertStaleRecoveryCursor"
  >;

  constructor(
    private readonly repo: AppRepository,
    private readonly client: StaleRecoveryClient,
    retryOptions: ProviderFixtureSyncRetryOptions = {},
    lockOptions: ProviderFixtureSyncLockOptions = {},
    private readonly providerLeagueRefs?: ProviderLeagueRefs,
    private readonly log?: (entry: Record<string, unknown>) => void,
    schedulerState: Pick<
      SchedulerStateStore,
      "getStaleRecoveryCursor" | "upsertStaleRecoveryCursor"
    > = new InMemorySchedulerStateStore(),
    afFallbackPolicy: AfFallbackPolicyOptions = {},
    private readonly telegramAlert?: MatchAlertNotifier,
  ) {
    this.fixtureJob = new ProviderFixtureSyncJobService(repo, new ProviderFixtureSyncService(repo, undefined, providerLeagueRefs, undefined, afFallbackPolicy), retryOptions, lockOptions);
    this.schedulerState = schedulerState;
  }

  async run(serverNow: Date): Promise<ProviderFixtureSyncJobOutcome> {
    let pendingCursor: {
      hasUpdate: boolean;
      cursor: ActiveWindowCursor | null;
      groupProgress: StaleRecoveryGroupProgress | null;
    } = {
      hasUpdate: false,
      cursor: null,
      groupProgress: null,
    };
    const outcome = await this.fixtureJob.run(
      SyncJobType.StaleRecovery,
      (now) => this.loadRoundBatches(now, (nextCursor, nextGroupProgress = null) => {
        pendingCursor = {
          hasUpdate: true,
          cursor: nextCursor,
          groupProgress: nextGroupProgress,
        };
      }),
      serverNow,
    );
    if (outcome.kind === "completed" && pendingCursor.hasUpdate) {
      await this.schedulerState.upsertStaleRecoveryCursor({
        cursor_kickoff_at: pendingCursor.cursor?.kickoff_at ?? null,
        cursor_match_id: pendingCursor.cursor?.match_id ?? null,
        ...(pendingCursor.groupProgress === null ? {} : { group_progress: pendingCursor.groupProgress }),
        last_run_at: serverNow,
        updated_at: serverNow,
      });
    }
    return outcome;
  }

  private async *loadRoundBatches(
    serverNow: Date,
    onCursorAdvance: (
      nextCursor: ActiveWindowCursor | null,
      nextGroupProgress?: StaleRecoveryGroupProgress | null,
    ) => void,
  ): AsyncGenerator<readonly ProviderFixtureBatchItem[]> {
    const saved = await this.schedulerState.getStaleRecoveryCursor();
    const after =
      saved?.cursor_kickoff_at != null && saved.cursor_match_id != null
        ? { kickoff_at: saved.cursor_kickoff_at, match_id: saved.cursor_match_id }
        : null;
    const groupProgress = saved?.group_progress ?? null;
    yield* loadStaleRecoveryBatches(
      this.repo,
      this.client,
      serverNow,
      this.providerLeagueRefs,
      this.log ?? this.client.log,
      {
        after,
        groupProgress,
        onCursorAdvance,
        ...(this.telegramAlert === undefined ? {} : { telegramAlert: this.telegramAlert }),
      },
    );
  }
}
