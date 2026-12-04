/**
 * 结算后 1 小时复查的 tick 接线。
 *
 * 判断与落库仍由 result-recheck-service 负责。这里只做到期判断、主源观察和副源留档，
 * 并把观察结果交给 applyOneHourRecheck。副源只留档，不参与是否变化的判断。
 */

import { SUPPORTED_LEAGUES } from "../domain/config.js";
import { SyncJobType } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import { normalizeFixture, type NormalizedFixture } from "../provider/fixture-mapper.js";
import type { ProviderSourceId } from "../provider/sources.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { ProviderBudgetDeniedError } from "../provider/budget.js";
import { ProviderDataError, ProviderHttpError } from "../provider/http.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";
import { createSecondaryScoreObserver } from "./secondary-score-observer.js";
import {
  applyOneHourRecheck,
  type OneHourRecheckInput,
  type OneHourRecheckMatchStatus,
  type OneHourRecheckPrimary,
  type OneHourRecheckResult,
  type OneHourRecheckSecondary,
} from "./result-recheck-service.js";

export interface OneHourRecheckSources {
  primary: OneHourRecheckPrimary | null;
  secondary: OneHourRecheckSecondary | null;
}

export interface OneHourRecheckObserverDeps {
  repo: MatchFixtureObserverRepo;
  client: {
    getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
    getFixturesFromSource?: (sourceId: ProviderSourceId, query: ApiFootballFixturesQuery) => Promise<readonly ApiFootballFixture[]>;
    getPrimaryResultSource: (leagueId: string) => ProviderSourceId | null;
    getResultComparisonSources?: (leagueId: string) => readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
  };
  serverNow: Date;
  log?: (entry: Record<string, unknown>) => void;
}

export interface OneHourRecheckRunDeps {
  repo: AppRepository;
  observe: (match: Match) => Promise<OneHourRecheckSources>;
  serverNow: Date;
  assertHeld?: () => Promise<void>;
  newReviewId?: () => string;
  log?: (entry: Record<string, unknown>) => void;
}

export function isOneHourRecheckDue(match: Match, now: Date): boolean {
  const recheckAt = match.recheck_at;
  if (recheckAt == null || recheckAt.getTime() > now.getTime()) return false;
  if ((match.recheck_status ?? "pending") !== "pending") return false;
  if (typeof match.regular_home_score !== "number" || typeof match.regular_away_score !== "number") {
    return false;
  }
  return match.match_status === "finished";
}

export function createOneHourRecheckObserver(
  deps: OneHourRecheckObserverDeps,
): (match: Match) => Promise<OneHourRecheckSources> {
  const fixturesByLeagueDay = new Map<string, Promise<readonly ApiFootballFixture[]>>();
  const { getFixturesFromSource, getResultComparisonSources } = deps.client;
  const observeSecondary = getFixturesFromSource === undefined || getResultComparisonSources === undefined
    ? null
    : createSecondaryScoreObserver({
        repo: deps.repo,
        client: { getFixturesFromSource, getResultComparisonSources },
        serverNow: deps.serverNow,
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });

  return async (match) => {
    let observed: OneHourRecheckSources;
    try {
      observed = await observeOneHourRecheck(deps, fixturesByLeagueDay, match);
    } catch (error) {
      return unavailable(deps, match.match_id, recheckFailureReason(error), errorDetails(error));
    }
    // 副源只留档，不参与是否变化的判断。主源不可用时不请求副源。
    if (observed.primary === null || observeSecondary === null) return observed;
    const secondary = await observeSecondary(match);
    return {
      primary: observed.primary,
      secondary: secondary === null ? null : { provider: secondary.provider, raw: secondary.raw },
    };
  };
}

export async function runOneHourRecheckForMatch(
  deps: OneHourRecheckRunDeps,
  match: Match,
): Promise<OneHourRecheckResult["action"]> {
  const observed = await deps.observe(match);
  await deps.assertHeld?.();
  const input: OneHourRecheckInput = {
    now: deps.serverNow,
    recheck_at: match.recheck_at ?? null,
    frozen: {
      home: match.regular_home_score!,
      away: match.regular_away_score!,
      provider: match.result_provider_used ?? match.result_provider ?? "unknown",
      frozen_at: match.finish_detected_at ?? match.updated_at,
    },
    primary: observed.primary,
    secondary: observed.secondary,
  };
  const result = await applyOneHourRecheck(deps.repo, {
    input,
    reviewId: (deps.newReviewId ?? newUuid)(),
    match,
  });
  return result.action;
}

async function observeOneHourRecheck(
  deps: OneHourRecheckObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  match: Match,
): Promise<OneHourRecheckSources> {
  const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
  if (league === undefined) {
    return unavailable(deps, match.match_id, "league_unknown");
  }

  const fixtures = await loadLeagueDayFixtures(
    deps,
    fixturesByLeagueDay,
    match,
    league.api_football_league_id,
  );
  const raw = await findFixtureForMatch({
    repo: deps.repo,
    match,
    fixtures,
    serverNow: deps.serverNow,
  });
  if (raw === undefined) {
    return unavailable(deps, match.match_id, "fixture_not_found");
  }

  const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
  if (normalized.entityFailed) {
    return unavailable(deps, match.match_id, "entity_failed");
  }

  const matchStatus = recheckMatchStatus(normalized.fixture.status.kind);
  if (matchStatus === null) {
    return unavailable(deps, match.match_id, "unexpected_status");
  }

  const home = normalized.fixture.fulltime?.home;
  const away = normalized.fixture.fulltime?.away;
  if (matchStatus === "finished" && (typeof home !== "number" || typeof away !== "number")) {
    return unavailable(deps, match.match_id, "missing_score");
  }

  return {
    primary: {
      provider: normalized.fixture.provider ?? "unknown",
      match_status: matchStatus,
      regular_home_score: typeof home === "number" ? home : null,
      regular_away_score: typeof away === "number" ? away : null,
      raw,
    },
    secondary: null,
  };
}

function unavailable(
  deps: OneHourRecheckObserverDeps,
  matchId: string,
  reason: string,
  details: Record<string, unknown> = {},
): OneHourRecheckSources {
  deps.log?.({
    event: "one_hour_recheck_primary_unavailable",
    match_id: matchId,
    reason,
    ...details,
  });
  return { primary: null, secondary: null };
}

function recheckFailureReason(error: unknown): string {
  if (error instanceof ProviderBudgetDeniedError) return "budget_denied";
  if (error instanceof ProviderDataError) return "provider_format";
  if (error instanceof ProviderHttpError) return "network_error";
  return "primary_request_failed";
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error_message: String(error) };
  const code = (error as { code?: unknown }).code;
  return {
    error_name: error.name,
    error_message: error.message,
    ...(typeof code === "string" ? { error_code: code } : {}),
  };
}

function loadLeagueDayFixtures(
  deps: OneHourRecheckObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  match: Match,
  leagueId: string,
): Promise<readonly ApiFootballFixture[]> {
  const cacheKey = `${match.league_id}|${formatUtcDate(match.kickoff_at)}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  const sourceId = deps.client.getPrimaryResultSource(match.league_id) ?? null;
  if (sourceId === null || deps.client.getFixturesFromSource === undefined) {
    deps.log?.({ event: "one_hour_recheck_primary_source_unknown", match_id: match.match_id, league_id: match.league_id });
    const empty: readonly ApiFootballFixture[] = [];
    fixturesByLeagueDay.set(cacheKey, Promise.resolve(empty));
    return Promise.resolve(empty);
  }

  const day = formatUtcDate(match.kickoff_at);
  const [season = match.season_id] = match.season_id.split("_");
  const pending = deps.client.getFixturesFromSource(sourceId, {
    leagueId,
    leagueKey: match.league_id,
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

function recheckMatchStatus(kind: NormalizedFixture["status"]["kind"]): OneHourRecheckMatchStatus | null {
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
