import { SUPPORTED_LEAGUES, type ProviderLeagueRefs } from "../domain/config.js";
import { AnomalyType, MatchStatus, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { ProviderBudgetJob } from "../provider/budget.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import { providerForSourceId, type ProviderSourceId } from "../provider/sources.js";
import { normalizeFixture, type NormalizedFixture } from "../provider/fixture-mapper.js";
import type { ApiFootballFixture } from "../provider/types.js";
import type { MatchPollObservation, MatchPrimarySourceFailure } from "./match-poll-scheduler.js";
import {
  canActivelyTriggerAf,
  canAttemptSpFallback,
  defaultAfFallbackWatchState,
  readAfFallbackWatch,
  readSpFallbackWatch,
  recordAfActiveAttemptFailure,
  recordSpFallbackAttempt,
  writeAfFallbackWatch,
} from "./af-piggyback-sweep.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SAMPLE_MATCH_IDS = 3;

export type DueMatchPollFailureEvent =
  | "due_match_poll_observe_failed"
  | "due_match_poll_fallback_observe_failed"
  | "due_match_poll_fallback_no_source";

export interface DueMatchPollFailureGroup {
  event: DueMatchPollFailureEvent;
  reason: string;
  league_id: string;
  count: number;
  sample_match_ids: string[];
}

export class DueMatchPollFailureCollector {
  private totalCount = 0;
  private readonly groups = new Map<string, DueMatchPollFailureGroup>();

  record(
    event: DueMatchPollFailureEvent,
    leagueId: string,
    matchId: string,
    reason: string,
  ): void {
    this.totalCount += 1;
    const normalizedReason = reason.trim().length > 0 ? reason : "unknown";
    const key = `${event}|${normalizedReason}|${leagueId}`;
    let group = this.groups.get(key);
    if (group === undefined) {
      group = {
        event,
        reason: normalizedReason,
        league_id: leagueId,
        count: 0,
        sample_match_ids: [],
      };
      this.groups.set(key, group);
    }
    group.count += 1;
    if (
      group.sample_match_ids.length < MAX_SAMPLE_MATCH_IDS &&
      !group.sample_match_ids.includes(matchId)
    ) {
      group.sample_match_ids.push(matchId);
    }
  }

  getTotalCount(): number {
    return this.totalCount;
  }

  flush(log?: (entry: Record<string, unknown>) => void): void {
    if (this.totalCount === 0) return;
    log?.({
      event: "due_match_poll_failures_summary",
      severity: "warn",
      total_count: this.totalCount,
      groups: [...this.groups.values()],
    });
    this.totalCount = 0;
    this.groups.clear();
  }
}

export interface DueMatchObserverDeps {
  repo: MatchFixtureObserverRepo;
  client: {
    getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
    getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  };
  serverNow: Date;
  log?: (entry: Record<string, unknown>) => void;
  failureCollector?: DueMatchPollFailureCollector;
}

export function createDueMatchObserver(
  deps: DueMatchObserverDeps,
): (match: Match) => Promise<MatchPollObservation | null> {
  const fixturesByLeagueDay = new Map<string, Promise<readonly ApiFootballFixture[]>>();

  return async (match) => {
    try {
      return await observeDueMatch(deps, fixturesByLeagueDay, match);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      deps.failureCollector?.record(
        "due_match_poll_observe_failed",
        match.league_id,
        match.match_id,
        errorMessage,
      );
      deps.log?.({
        event: "due_match_poll_observe_failed",
        level: "debug",
        match_id: match.match_id,
        league_id: match.league_id,
        error: errorMessage,
      });
      return { primary_failure: "http_error" };
    }
  };
}

async function observeDueMatch(
  deps: DueMatchObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  match: Match,
): Promise<MatchPollObservation> {
  const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
  if (league === undefined) {
    deps.log?.({ event: "due_match_poll_league_unknown", league_id: match.league_id });
    return { primary_failure: "not_found" };
  }

  const fixtures = await loadLeagueDayFixtures(deps, fixturesByLeagueDay, match, league.api_football_league_id, league.league_id);
  const raw = await findFixtureForMatch({
    repo: deps.repo,
    match,
    fixtures,
    serverNow: deps.serverNow,
  });
  if (raw === undefined) {
    return { primary_failure: "not_found", provider: null, fallback_source: false };
  }

  const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
  if (normalized.entityFailed) {
    return { primary_failure: failureKind(normalized.anomalies) };
  }

  const fixture = normalized.fixture;
  const primarySourceId = deps.client.getPrimaryResultSource?.(league.league_id) ?? null;
  const primaryProvider = primarySourceId !== null
    ? providerForSourceId(primarySourceId)
    : authoritativeResultSourceIsBsd(league) ? "bsd" : "5dollar";
  const isFallback = fixture.provider != null && fixture.provider !== primaryProvider;
  return toPollObservation(
    fixture,
    fixture.provider ?? null,
    isFallback,
    raw,
  );
}

function toPollObservation(
  fixture: NormalizedFixture,
  provider: string | null,
  fallbackSource: boolean,
  raw: ApiFootballFixture,
): MatchPollObservation {
  return {
    live_phase: fixture.livePhase ?? null,
    display_minute: fixture.displayMinute ?? null,
    stoppage_time: fixture.stoppageTime ?? null,
    status_code: fixture.rawStatus,
    match_status: observedMatchStatus(fixture.status.kind),
    provider,
    kickoff_at: fixture.kickoffAt,
    regular_home_score: fixture.fulltime?.home ?? null,
    regular_away_score: fixture.fulltime?.away ?? null,
    live_home_score: fixture.liveScore?.home ?? null,
    live_away_score: fixture.liveScore?.away ?? null,
    extra_home_score: fixture.extraScore?.home ?? null,
    extra_away_score: fixture.extraScore?.away ?? null,
    penalty_home_score: fixture.penaltyScore?.home ?? null,
    penalty_away_score: fixture.penaltyScore?.away ?? null,
    primary_failure: null,
    fallback_source: fallbackSource,
    raw,
  };
}

function authoritativeResultSourceIsBsd(
  league: { is_cup: boolean; league_id: string },
): boolean {
  return league.is_cup === true
    || league.league_id === "champions_league"
    || league.league_id === "chinese_super_league";
}

function loadLeagueDayFixtures(
  deps: DueMatchObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  match: Match,
  leagueId: string,
  leagueKey: string,
): Promise<readonly ApiFootballFixture[]> {
  const cacheKey = `${match.league_id}|${formatUtcDate(match.kickoff_at)}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  const kickoffMs = match.kickoff_at.getTime();
  const [season = match.season_id] = match.season_id.split("_");
  const day = formatUtcDate(new Date(kickoffMs));
  const pending = deps.client.getFixtures({
    leagueId,
    leagueKey,
    season,
    seasonId: match.season_id,
    dateFrom: day,
    dateTo: day,
    jobType: SyncJobType.PostFinishVerify,
    serverNow: deps.serverNow,
  });
  fixturesByLeagueDay.set(cacheKey, pending);
  return pending;
}

function failureKind(anomalies: readonly { type: AnomalyType }[]): MatchPrimarySourceFailure {
  if (anomalies.some((item) => item.type === AnomalyType.InvalidFinalScore)) return "missing_score";
  if (anomalies.some((item) => item.type === AnomalyType.UnexpectedProviderStatus)) return "unknown_status";
  return "not_found";
}

function observedMatchStatus(kind: NormalizedFixture["status"]["kind"]): MatchStatus | null {
  switch (kind) {
    case "scheduled":
    case "live":
    case "finished":
    case "postponed":
    case "cancelled":
    case "abandoned":
      return kind;
    case "missing":
    case "unexpected":
      return null;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function formatUtcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export interface DueMatchFallbackObserverDeps {
  repo: DueMatchObserverDeps["repo"];
  client: {
    getFixtures?(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
    getFixturesFromSource?(
      sourceId: ProviderSourceId,
      query: ApiFootballFixturesQuery,
    ): Promise<readonly ApiFootballFixture[]>;
    getFixturesByDateFromSource?(
      sourceId: ProviderSourceId,
      date: string,
      serverNow: Date,
      jobType?: ProviderBudgetJob,
    ): Promise<readonly ApiFootballFixture[]>;
    getResultComparisonSources?(
      leagueId: string,
    ): readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
    getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  };
  serverNow: Date;
  providerLeagueRefs?: ProviderLeagueRefs | undefined;
  log?: (entry: Record<string, unknown>) => void;
  failureCollector?: DueMatchPollFailureCollector;
}

export function createDueMatchFallbackObserver(
  deps: DueMatchFallbackObserverDeps,
): ((match: Match) => Promise<MatchPollObservation | null>) | null {
  const getFixturesFromSource = deps.client.getFixturesFromSource?.bind(deps.client);
  if (getFixturesFromSource === undefined) return null;
  const fixturesByLeagueDay = new Map<string, Promise<readonly ApiFootballFixture[]>>();

  return async (match) => {
    try {
      return await observeFallbackMatch(deps, fixturesByLeagueDay, getFixturesFromSource, match);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      deps.failureCollector?.record(
        "due_match_poll_fallback_observe_failed",
        match.league_id,
        match.match_id,
        errorMessage,
      );
      deps.log?.({
        event: "due_match_poll_fallback_observe_failed",
        level: "debug",
        match_id: match.match_id,
        league_id: match.league_id,
        error: errorMessage,
      });
      return null;
    }
  };
}

function selectFallbackSources(
  client: DueMatchFallbackObserverDeps["client"],
  leagueId: string,
): ProviderSourceId[] {
  if (client.getResultComparisonSources === undefined) {
    const primarySourceId = client.getPrimaryResultSource?.(leagueId) ?? null;
    return primarySourceId === "bsd" ? [] : ["bsd"];
  }
  const primarySourceId = client.getPrimaryResultSource?.(leagueId) ?? null;
  const nonPrimary = client.getResultComparisonSources(leagueId).filter(
    (entry) => entry.sourceId !== primarySourceId,
  );
  const realtime = nonPrimary.filter((entry) => entry.sourceId !== "of");
  const pool = realtime.length > 0 ? realtime : nonPrimary;
  const secondary = pool.filter((entry) => entry.role === "secondary");
  const fallback = pool.filter((entry) => entry.role === "fallback");
  const preferredSecondary = [
    ...secondary.filter((entry) => entry.sourceId === "5d" || entry.sourceId === "bsd"),
    ...secondary.filter((entry) => entry.sourceId !== "5d" && entry.sourceId !== "bsd"),
  ];
  const preferredFallback = [
    ...fallback.filter((entry) => entry.sourceId === "sp"),
    ...fallback.filter((entry) => entry.sourceId === "af"),
    ...fallback.filter((entry) => entry.sourceId !== "sp" && entry.sourceId !== "af"),
  ];
  return [...preferredSecondary, ...preferredFallback].map((entry) => entry.sourceId);
}

async function observeFallbackMatch(
  deps: DueMatchFallbackObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  getFixturesFromSource: NonNullable<DueMatchFallbackObserverDeps["client"]["getFixturesFromSource"]>,
  match: Match,
): Promise<MatchPollObservation> {
  const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
  if (league === undefined) {
    deps.log?.({ event: "due_match_poll_fallback_league_unknown", league_id: match.league_id });
    return { primary_failure: "not_found", fallback_source: true };
  }

  const fallbackSources = selectFallbackSources(deps.client, league.league_id);
  if (fallbackSources.length === 0) {
    deps.failureCollector?.record(
      "due_match_poll_fallback_no_source",
      league.league_id,
      match.match_id,
      "no_fallback_source",
    );
    deps.log?.({
      event: "due_match_poll_fallback_no_source",
      level: "debug",
      match_id: match.match_id,
      league_id: match.league_id,
    });
    return { primary_failure: "not_found", fallback_source: true };
  }

  let firstError: unknown;
  let firstEntityFailure: MatchPollObservation | null = null;
  let pendingSpAetPenObservation: MatchPollObservation | null = null;
  let pendingUnfinishedSpObservation: MatchPollObservation | null = null;
  for (let index = 0; index < fallbackSources.length; index += 1) {
    const sourceId = fallbackSources[index]!;
    const hasNextAfSource = fallbackSources.slice(index + 1).includes("af");
    const expectedProvider = providerForSourceId(sourceId);

    if (sourceId === "sp") {
      const spWatch = await readSpFallbackWatch(deps.repo, match.match_id);
      if (!canAttemptSpFallback(match, spWatch, deps.serverNow)) {
        continue;
      }
    } else if (sourceId === "af") {
      const afWatch = await readAfFallbackWatch(deps.repo, match.match_id);
      if (!canActivelyTriggerAf(match, afWatch, deps.serverNow)) {
        continue;
      }
    }

    let fixtures: readonly ApiFootballFixture[];
    try {
      fixtures = await loadFallbackLeagueDayFixtures(
        deps,
        fixturesByLeagueDay,
        getFixturesFromSource,
        sourceId,
        match,
        league.api_football_league_id,
        league.league_id,
      );
    } catch (error) {
      if (sourceId === "sp") {
        await recordSpFallbackAttempt(deps.repo, match, deps.serverNow);
      } else if (sourceId === "af") {
        await recordAfActiveAttemptFailure(deps.repo, match, deps.serverNow);
      }
      if (firstError === undefined) firstError = error;
      continue;
    }

    const raw = await findFixtureForMatch({
      repo: deps.repo,
      match,
      fixtures,
      serverNow: deps.serverNow,
      expectedProvider,
      ...(deps.providerLeagueRefs === undefined ? {} : { providerLeagueRefs: deps.providerLeagueRefs }),
    });
    if (raw === undefined) {
      if (sourceId === "sp") {
        await recordSpFallbackAttempt(deps.repo, match, deps.serverNow);
      } else if (sourceId === "af") {
        await recordAfActiveAttemptFailure(deps.repo, match, deps.serverNow);
      }
      continue;
    }

    const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
    if (normalized.entityFailed) {
      if (sourceId === "sp") {
        await recordSpFallbackAttempt(deps.repo, match, deps.serverNow);
      } else if (sourceId === "af") {
        await recordAfActiveAttemptFailure(deps.repo, match, deps.serverNow);
      }
      if (firstEntityFailure === null) {
        firstEntityFailure = { primary_failure: failureKind(normalized.anomalies), fallback_source: true };
      }
      continue;
    }

    const fixture = normalized.fixture;
    const observation = toPollObservation(fixture, fixture.provider ?? expectedProvider, true, raw);

    if (sourceId === "sp" && (fixture.fulltime === null || fixture.status.kind !== MatchStatus.Finished)) {
      await recordSpFallbackAttempt(deps.repo, match, deps.serverNow);
      if (fixture.status.kind !== MatchStatus.Finished) {
        if (pendingUnfinishedSpObservation === null) {
          pendingUnfinishedSpObservation = observation;
        }
      } else if (firstEntityFailure === null) {
        firstEntityFailure = { primary_failure: "missing_score", fallback_source: true };
      }
      continue;
    }

    if (sourceId === "af" && fixture.status.kind === MatchStatus.Finished && fixture.fulltime === null) {
      await recordAfActiveAttemptFailure(deps.repo, match, deps.serverNow);
      if (firstEntityFailure === null) {
        firstEntityFailure = { primary_failure: "missing_score", fallback_source: true };
      }
      continue;
    }

    const isCupAetPenFromSp =
      league.is_cup === true &&
      sourceId === "sp" &&
      (fixture.rawStatus === "AET" || fixture.rawStatus === "PEN");
    if (isCupAetPenFromSp && hasNextAfSource) {
      const watch = await readAfFallbackWatch(deps.repo, match.match_id);
      if (canActivelyTriggerAf(match, watch, deps.serverNow)) {
        pendingSpAetPenObservation = observation;
        await writeAfFallbackWatch(
          deps.repo,
          match.match_id,
          {
            ...(watch ?? defaultAfFallbackWatchState(deps.serverNow)),
            eligible: true,
            sp_aet_pen_pending: true,
          },
          deps.serverNow,
          {
            reason: "sportapi_extra_time_score_not_regular",
            raw_status: fixture.rawStatus,
          },
        );
        continue;
      }
    }

    return observation;
  }

  if (pendingSpAetPenObservation !== null) return pendingSpAetPenObservation;
  if (pendingUnfinishedSpObservation !== null) return pendingUnfinishedSpObservation;
  if (firstEntityFailure !== null) return firstEntityFailure;
  if (firstError !== undefined) throw firstError;
  return { primary_failure: "not_found", fallback_source: true };
}

function loadFallbackLeagueDayFixtures(
  deps: DueMatchFallbackObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  getFixturesFromSource: NonNullable<DueMatchFallbackObserverDeps["client"]["getFixturesFromSource"]>,
  sourceId: ProviderSourceId,
  match: Match,
  leagueId: string,
  leagueKey: string,
): Promise<readonly ApiFootballFixture[]> {
  const cacheKey = `${sourceId}|${match.league_id}|${formatUtcDate(match.kickoff_at)}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  const kickoffMs = match.kickoff_at.getTime();
  const [season = match.season_id] = match.season_id.split("_");
  const singleDayOnly = sourceId === "sp" || sourceId === "af";
  const kickoffDate = formatUtcDate(new Date(kickoffMs));
  const pending = getFixturesFromSource(sourceId, {
    leagueId,
    leagueKey,
    season,
    seasonId: match.season_id,
    dateFrom: singleDayOnly ? kickoffDate : formatUtcDate(new Date(kickoffMs - DAY_MS)),
    dateTo: singleDayOnly ? kickoffDate : formatUtcDate(new Date(kickoffMs + DAY_MS)),
    jobType: SyncJobType.PostFinishVerify,
    serverNow: deps.serverNow,
  });
  fixturesByLeagueDay.set(cacheKey, pending);
  return pending;
}
