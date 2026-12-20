import { SUPPORTED_LEAGUES } from "../domain/config.js";
import { AnomalyType, SyncJobType, type MatchStatus, type Provider } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import { ProviderDataError, ProviderError, ProviderHttpError } from "../provider/http.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import { providerForSourceId, type ProviderSourceId } from "../provider/sources.js";
import { normalizeFixture, type NormalizedFixture } from "../provider/fixture-mapper.js";
import type { ApiFootballFixture } from "../provider/types.js";
import {
  attachObservedReceiptMeta,
  buildChildCollectorContext,
  readCollectorReceipt,
  readCollectorReceiptFromList,
  runWithCollectorContext,
  type CollectorReceipt,
} from "./collected-apply.js";
import type { MatchPollObservation, MatchPrimarySourceFailure } from "./match-poll-scheduler.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DueMatchObserverDeps {
  repo: MatchFixtureObserverRepo;
  client: {
    getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
    getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  };
  serverNow: Date;
  log?: (entry: Record<string, unknown>) => void;
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "FETCH_TIMEOUT",
]);

function isTransientObserverError(error: unknown): boolean {
  const abortSource =
    typeof error === "object" && error !== null && "abortSource" in error
      ? (error as { abortSource?: unknown }).abortSource
      : undefined;
  const failureOrigin =
    typeof error === "object" && error !== null && "failureOrigin" in error
      ? (error as { failureOrigin?: unknown }).failureOrigin
      : undefined;
  if (abortSource === "external_abort" || failureOrigin === "external_abort") {
    return false;
  }
  if (error instanceof ProviderHttpError) {
    if (error.status === 408 || error.status === 429 || error.status >= 500) {
      return true;
    }
    return false;
  }
  if (failureOrigin === "source_cooldown") {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return true;
    }
    const code = "code" in error ? (error as { code?: unknown }).code : undefined;
    if (typeof code === "string" && TRANSIENT_NETWORK_ERROR_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

function extractObserverErrorCode(error: unknown): string {
  if (error instanceof ProviderError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name : "UNKNOWN_ERROR";
}

function emitDeduplicatedObserverFailureLog(
  log: ((entry: Record<string, unknown>) => void) | undefined,
  loggedKeys: Set<string>,
  event: "due_match_poll_observe_failed" | "due_match_poll_fallback_observe_failed",
  match: Match,
  error: unknown,
): void {
  if (log === undefined) return;
  if (error instanceof ProviderBudgetDeferredError) {
    const logKey = `${event}|${match.league_id}|${match.season_id}|${formatUtcDate(match.kickoff_at)}|${error.code}|${error.reason}`;
    if (loggedKeys.has(logKey)) return;
    loggedKeys.add(logKey);
    log({
      level: "warn",
      event,
      match_id: match.match_id,
      league_id: match.league_id,
      error_code: error.code,
      reason: error.reason,
      retry_at: error.retry_at.toISOString(),
    });
    return;
  }
  const code = extractObserverErrorCode(error);
  const failureOrigin =
    typeof error === "object" && error !== null && "failureOrigin" in error && typeof error.failureOrigin === "string"
      ? error.failureOrigin
      : undefined;
  const retryAt =
    typeof error === "object" && error !== null && "retryAt" in error && error.retryAt instanceof Date && Number.isFinite(error.retryAt.getTime())
      ? error.retryAt
      : undefined;
  const sourceId =
    typeof error === "object" && error !== null && "sourceId" in error && typeof error.sourceId === "string"
      ? error.sourceId
      : "unknown";
  const job =
    typeof error === "object" && error !== null && "job" in error && typeof error.job === "string"
      ? error.job
      : SyncJobType.LiveMatch;
  const isReusedCooldown = failureOrigin === "source_cooldown";
  const logKey = isReusedCooldown
    ? `${event}|${sourceId}|${job}|${code}|source_cooldown`
    : `${event}|${match.league_id}|${match.season_id}|${formatUtcDate(match.kickoff_at)}|${sourceId}|${job}|${code}`;
  if (loggedKeys.has(logKey)) return;
  loggedKeys.add(logKey);
  log({
    ...(isReusedCooldown ? { level: "warn" } : {}),
    event,
    match_id: match.match_id,
    league_id: match.league_id,
    source_id: sourceId,
    job,
    error_code: code,
    ...(failureOrigin === undefined ? {} : { failure_origin: failureOrigin }),
    ...(retryAt === undefined ? {} : { retry_at: retryAt.toISOString() }),
    error: error instanceof Error ? error.message : String(error),
  });
}

export function createDueMatchObserver(
  deps: DueMatchObserverDeps,
): (match: Match) => Promise<MatchPollObservation | null> {
  const fixturesByLeagueDay = new Map<string, Promise<readonly ApiFootballFixture[]>>();
  const loggedFailureKeys = new Set<string>();

  return async (match) => {
    try {
      return await observeDueMatch(deps, fixturesByLeagueDay, match);
    } catch (error) {
      emitDeduplicatedObserverFailureLog(
        deps.log,
        loggedFailureKeys,
        "due_match_poll_observe_failed",
        match,
        error,
      );
      if (error instanceof ProviderBudgetDeferredError) {
        return {
          primary_failure: "rate_limited",
          budget_retry_at: error.retry_at,
          budget_reason: error.reason,
        };
      }
      if (!isTransientObserverError(error)) {
        throw error;
      }
      const failureOrigin =
        typeof error === "object" && error !== null && "failureOrigin" in error && typeof error.failureOrigin === "string"
          ? error.failureOrigin
          : undefined;
      const retryAt =
        typeof error === "object" && error !== null && "retryAt" in error && error.retryAt instanceof Date && Number.isFinite(error.retryAt.getTime())
          ? error.retryAt
          : undefined;
      return {
        primary_failure: "http_error",
        ...(failureOrigin === undefined ? {} : { failure_origin: failureOrigin }),
        ...(retryAt === undefined ? {} : { retry_at: retryAt }),
      };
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
  const primarySourceId = deps.client.getPrimaryResultSource?.(league.league_id) ?? null;
  const primaryProvider = primarySourceId !== null
    ? providerForSourceId(primarySourceId)
    : authoritativeResultSourceIsBsd(league) ? "bsd" : "5dollar";
  return derivePollObservationFromFixtures({
    repo: deps.repo,
    match,
    fixtures,
    serverNow: deps.serverNow,
    primaryProvider,
  });
}

export async function derivePollObservationFromFixtures(input: {
  repo: MatchFixtureObserverRepo;
  match: Match;
  fixtures: readonly ApiFootballFixture[];
  serverNow: Date;
  primaryProvider?: string | null;
  expectedProvider?: string;
  fallbackSource?: boolean;
}): Promise<MatchPollObservation> {
  const { repo, match, fixtures, serverNow } = input;
  const listReceipt = readCollectorReceiptFromList(fixtures)
    ?? (fixtures.length > 0 ? readCollectorReceipt(fixtures[0]) : undefined);
  const raw = await findFixtureForMatch({
    repo,
    match,
    fixtures,
    serverNow,
    ...(input.expectedProvider === undefined ? {} : { expectedProvider: input.expectedProvider as Provider }),
  });
  const attachMeta = (obs: MatchPollObservation, emptyPayload: boolean, receipt?: CollectorReceipt): MatchPollObservation =>
    receipt === undefined && !emptyPayload
      ? obs
      : attachObservedReceiptMeta(obs, {
          ...(receipt === undefined ? {} : { receipt }),
          empty_payload: emptyPayload,
        });

  if (raw === undefined) {
    return attachMeta(
      { primary_failure: "not_found", provider: null, fallback_source: input.fallbackSource ?? false },
      fixtures.length === 0,
      listReceipt,
    );
  }

  const receipt = readCollectorReceipt(raw) ?? listReceipt;
  const normalized = normalizeFixture(raw, undefined, serverNow, match.season_id);
  if (normalized.entityFailed) {
    return attachMeta(
      {
        primary_failure: failureKind(normalized.anomalies),
        ...(input.fallbackSource ? { fallback_source: true } : {}),
      },
      false,
      receipt,
    );
  }

  const fixture = normalized.fixture;
  const fallbackSource = input.fallbackSource ?? (
    input.primaryProvider != null &&
    fixture.provider != null &&
    fixture.provider !== input.primaryProvider
  );
  return attachMeta(
    toPollObservation(
      fixture,
      fixture.provider ?? input.expectedProvider ?? null,
      fallbackSource,
      raw,
    ),
    false,
    receipt,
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
    actual_start_evidence: fixture.actualStartEvidence ?? null,
    provider_match_id: fixture.providerMatchId,
    ...(raw.score_diagnostic?.score_reason === undefined
      ? {}
      : { score_diagnostic_reason: raw.score_diagnostic.score_reason }),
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
  const cacheKey = `${match.league_id}|${match.season_id}|${formatUtcDate(match.kickoff_at)}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  const kickoffMs = match.kickoff_at.getTime();
  const [season = match.season_id] = match.season_id.split("_");
  const day = formatUtcDate(new Date(kickoffMs));
  const pending = runWithCollectorContext(
    buildChildCollectorContext({
      consumer: "due_match_poll",
      jobType: SyncJobType.PostFinishVerify,
      seasonId: match.season_id,
    }),
    () => deps.client.getFixtures({
      leagueId,
      leagueKey,
      season,
      seasonId: match.season_id,
      dateFrom: day,
      dateTo: day,
      jobType: SyncJobType.PostFinishVerify,
      serverNow: deps.serverNow,
    }),
  );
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
    getResultComparisonSources?(
      leagueId: string,
    ): readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
    getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  };
  serverNow: Date;
  log?: (entry: Record<string, unknown>) => void;
}

export interface DueMatchFallbackSourceObservation {
  sourceId: ProviderSourceId;
  fixtures: readonly ApiFootballFixture[];
  observation: MatchPollObservation | null;
  hit: boolean;
  receipt?: CollectorReceipt;
  emptyPayload: boolean;
}

export interface DueMatchFallbackObserverFn {
  (match: Match): Promise<MatchPollObservation | null>;
  listFallbackSources?(leagueId: string): readonly ProviderSourceId[];
  observeFromSource?(
    sourceId: ProviderSourceId,
    match: Match,
  ): Promise<DueMatchFallbackSourceObservation>;
}

export function createDueMatchFallbackObserver(
  deps: DueMatchFallbackObserverDeps,
): DueMatchFallbackObserverFn | null {
  const getFixturesFromSource = deps.client.getFixturesFromSource?.bind(deps.client);
  if (getFixturesFromSource === undefined) return null;
  const fixturesByLeagueDay = new Map<string, Promise<readonly ApiFootballFixture[]>>();
  const loggedFailureKeys = new Set<string>();

  const fn: DueMatchFallbackObserverFn = async (match) => {
    try {
      return await observeFallbackMatch(deps, fixturesByLeagueDay, getFixturesFromSource, match);
    } catch (error) {
      emitDeduplicatedObserverFailureLog(
        deps.log,
        loggedFailureKeys,
        "due_match_poll_fallback_observe_failed",
        match,
        error,
      );
      if (error instanceof ProviderBudgetDeferredError) {
        return {
          primary_failure: "rate_limited",
          fallback_source: true,
          budget_retry_at: error.retry_at,
          budget_reason: error.reason,
        };
      }
      return null;
    }
  };
  fn.listFallbackSources = (leagueId: string): readonly ProviderSourceId[] =>
    selectFallbackSources(deps.client, leagueId);
  fn.observeFromSource = async (
    sourceId: ProviderSourceId,
    match: Match,
  ): Promise<DueMatchFallbackSourceObservation> => {
    const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
    if (league === undefined) {
      deps.log?.({ event: "due_match_poll_fallback_league_unknown", league_id: match.league_id });
      return {
        sourceId,
        fixtures: [],
        observation: { primary_failure: "not_found", fallback_source: true },
        hit: false,
        emptyPayload: true,
      };
    }
    const expectedProvider = providerForSourceId(sourceId);
    const fixtures = await loadFallbackLeagueDayFixtures(
      deps,
      fixturesByLeagueDay,
      getFixturesFromSource,
      sourceId,
      match,
      league.api_football_league_id,
      league.league_id,
    );
    const listReceipt = readCollectorReceiptFromList(fixtures)
      ?? (fixtures.length > 0 ? readCollectorReceipt(fixtures[0]) : undefined);
    const emptyPayload = fixtures.length === 0;
    const raw = await findFixtureForMatch({
      repo: deps.repo,
      match,
      fixtures,
      serverNow: deps.serverNow,
      expectedProvider,
    });
    if (raw === undefined) {
      return {
        sourceId,
        fixtures,
        observation: null,
        hit: false,
        ...(listReceipt === undefined ? {} : { receipt: listReceipt }),
        emptyPayload,
      };
    }
    const receipt = readCollectorReceipt(raw) ?? listReceipt;
    const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
    if (normalized.entityFailed) {
      const obs: MatchPollObservation = { primary_failure: failureKind(normalized.anomalies), fallback_source: true };
      const attached = receipt === undefined ? obs : attachObservedReceiptMeta(obs, { receipt, empty_payload: false });
      return {
        sourceId,
        fixtures,
        observation: attached,
        hit: true,
        ...(receipt === undefined ? {} : { receipt }),
        emptyPayload: false,
      };
    }
    const fixture = normalized.fixture;
    const obs = toPollObservation(fixture, fixture.provider ?? expectedProvider, true, raw);
    const attached = receipt === undefined ? obs : attachObservedReceiptMeta(obs, { receipt, empty_payload: false });
    return {
      sourceId,
      fixtures,
      observation: attached,
      hit: true,
      ...(receipt === undefined ? {} : { receipt }),
      emptyPayload: false,
    };
  };
  return fn;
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
    ...fallback.filter((entry) => entry.sourceId !== "sp"),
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
    deps.log?.({ event: "due_match_poll_fallback_no_source", match_id: match.match_id, league_id: match.league_id });
    return { primary_failure: "not_found", fallback_source: true };
  }

  let firstError: unknown;
  let lastReceipt: CollectorReceipt | undefined;
  let sawEmptyPayload = false;
  let sawNonEmptyPayload = false;
  for (let idx = 0; idx < fallbackSources.length; idx += 1) {
    const sourceId = fallbackSources[idx]!;
    const nextFallbackSources = fallbackSources.slice(idx + 1);
    const expectedProvider = providerForSourceId(sourceId);
    let fixtures: readonly ApiFootballFixture[];
    try {
      fixtures = await runWithCollectorContext(
        buildChildCollectorContext({
          consumer: "due_match_poll",
          jobType: SyncJobType.PostFinishVerify,
          seasonId: match.season_id,
          duePollRole: "fallback",
          duePollFallbackSourceId: sourceId,
          duePollFallbackSourcePriority: idx,
          duePollNextFallbackSources: nextFallbackSources,
          duePollAwaitFallback: nextFallbackSources.length > 0,
        }),
        () => loadFallbackLeagueDayFixtures(
          deps,
          fixturesByLeagueDay,
          getFixturesFromSource,
          sourceId,
          match,
          league.api_football_league_id,
          league.league_id,
        ),
      );
    } catch (error) {
      if (firstError === undefined) firstError = error;
      continue;
    }

    const listReceipt = readCollectorReceiptFromList(fixtures)
      ?? (fixtures.length > 0 ? readCollectorReceipt(fixtures[0]) : undefined);
    if (listReceipt !== undefined) lastReceipt = listReceipt;
    if (fixtures.length === 0) sawEmptyPayload = true;
    else sawNonEmptyPayload = true;

    const raw = await findFixtureForMatch({
      repo: deps.repo,
      match,
      fixtures,
      serverNow: deps.serverNow,
      expectedProvider,
    });
    if (raw === undefined) continue;

    const receipt = readCollectorReceipt(raw) ?? listReceipt;
    const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
    if (normalized.entityFailed) {
      const obs: MatchPollObservation = { primary_failure: failureKind(normalized.anomalies), fallback_source: true };
      return receipt === undefined ? obs : attachObservedReceiptMeta(obs, { receipt, empty_payload: false });
    }

    const fixture = normalized.fixture;
    const obs = toPollObservation(fixture, fixture.provider ?? expectedProvider, true, raw);
    return receipt === undefined ? obs : attachObservedReceiptMeta(obs, { receipt, empty_payload: false });
  }

  if (firstError !== undefined) throw firstError;
  const notFound: MatchPollObservation = { primary_failure: "not_found", fallback_source: true };
  if (lastReceipt !== undefined) {
    attachObservedReceiptMeta(notFound, { receipt: lastReceipt, empty_payload: !sawNonEmptyPayload && sawEmptyPayload });
  }
  return notFound;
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
  const cacheKey = `${sourceId}|${match.league_id}|${match.season_id}|${formatUtcDate(match.kickoff_at)}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  const kickoffMs = match.kickoff_at.getTime();
  const [season = match.season_id] = match.season_id.split("_");
  const pending = runWithCollectorContext(
    buildChildCollectorContext({
      consumer: "due_match_poll",
      jobType: SyncJobType.PostFinishVerify,
      seasonId: match.season_id,
      duePollRole: "fallback",
    }),
    () => getFixturesFromSource(sourceId, {
      leagueId,
      leagueKey,
      season,
      seasonId: match.season_id,
      dateFrom: formatUtcDate(new Date(kickoffMs - DAY_MS)),
      dateTo: formatUtcDate(new Date(kickoffMs + DAY_MS)),
      jobType: SyncJobType.PostFinishVerify,
      serverNow: deps.serverNow,
    }),
  );
  fixturesByLeagueDay.set(cacheKey, pending);
  return pending;
}
