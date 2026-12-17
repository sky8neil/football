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
import { sourceIdForProvider } from "../provider/sources.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { ProviderBudgetDeniedError } from "../provider/budget.js";
import { ProviderDataError, ProviderHttpError } from "../provider/http.js";
import { buildChildCollectorContext, runWithCollectorContext } from "./collected-apply.js";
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

const DAY_MS = 86_400_000;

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

  const sources = candidateRecheckSources(deps, match, league.league_id);
  if (sources.length === 0) {
    deps.log?.({
      event: "one_hour_recheck_primary_source_unknown",
      match_id: match.match_id,
      league_id: match.league_id,
    });
    return { primary: null, secondary: null };
  }

  let firstError: unknown;
  let failureReason: string | null = null;
  for (const sourceId of sources) {
    let fixtures: readonly ApiFootballFixture[];
    try {
      fixtures = await loadLeagueDayFixtures(
        deps,
        fixturesByLeagueDay,
        match,
        league.api_football_league_id,
        sourceId,
      );
    } catch (error) {
      if (firstError === undefined) firstError = error;
      continue;
    }
    const raw = await findFixtureForMatch({
      repo: deps.repo,
      match,
      fixtures,
      serverNow: deps.serverNow,
    });
    if (raw === undefined) continue;

    const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
    if (normalized.entityFailed) {
      failureReason = "entity_failed";
      continue;
    }

    const matchStatus = recheckMatchStatus(normalized.fixture.status.kind);
    if (matchStatus === null) {
      failureReason = "unexpected_status";
      continue;
    }

    const home = normalized.fixture.fulltime?.home;
    const away = normalized.fixture.fulltime?.away;
    if (matchStatus === "finished" && (typeof home !== "number" || typeof away !== "number")) {
      failureReason = "missing_score";
      continue;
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

  if (firstError !== undefined) throw firstError;
  return unavailable(deps, match.match_id, failureReason ?? "fixture_not_found");
}

/**
 * 复核源优先级：先冻结赛果实际来源，再联赛 result 主源，最后有映射的 secondary/fallback。
 * 绝不用 fd：它在 sources.ts 中是 archive_only（6 req/min）。
 */
function candidateRecheckSources(
  deps: OneHourRecheckObserverDeps,
  match: Match,
  leagueId: string,
): ProviderSourceId[] {
  const ids: ProviderSourceId[] = [];
  const frozen = sourceIdForProvider(match.result_provider_used ?? match.result_provider ?? null);
  if (frozen !== null) ids.push(frozen);
  const primary = deps.client.getPrimaryResultSource(leagueId);
  if (primary !== null) ids.push(primary);
  for (const entry of deps.client.getResultComparisonSources?.(leagueId) ?? []) {
    if ((entry.role === "secondary" || entry.role === "fallback") && entry.sourceId !== "fd") {
      ids.push(entry.sourceId);
    }
  }
  return [...new Set(ids)];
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
  sourceId: ProviderSourceId,
): Promise<readonly ApiFootballFixture[]> {
  // 跨 UTC 零点场次按需扩窗，避免 5d 等按天请求的源把复核配额翻 3 倍。
  const range = recheckDateRange(match.kickoff_at);
  const cacheKey = `${sourceId}|${match.league_id}|${range.from}|${range.to}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  if (deps.client.getFixturesFromSource === undefined) {
    const empty: readonly ApiFootballFixture[] = [];
    fixturesByLeagueDay.set(cacheKey, Promise.resolve(empty));
    return Promise.resolve(empty);
  }

  const [season = match.season_id] = match.season_id.split("_");
  const pending = runWithCollectorContext(
    buildChildCollectorContext({
      consumer: "query",
      jobType: SyncJobType.PostFinishVerify,
      seasonId: match.season_id,
      syncContext: {
        season_id: match.season_id,
        window: {
          mode: "date_range",
          league_id: match.league_id,
          from: range.from,
          to: range.to,
        },
        target_match_ids: [match.match_id],
        filter_mode: "non_replayable",
        source_purpose: "recheck",
      },
    }),
    () => deps.client.getFixturesFromSource!(sourceId, {
      leagueId,
      leagueKey: match.league_id,
      season,
      seasonId: match.season_id,
      dateFrom: range.from,
      dateTo: range.to,
      jobType: SyncJobType.PostFinishVerify,
      serverNow: deps.serverNow,
    }),
  );
  fixturesByLeagueDay.set(cacheKey, pending);
  return pending;
}

/**
 * 复核查询窗口：UTC 凌晨场次向前补 1 天、深夜场次向后补 1 天，
 * 其余时段只查当天，兼顾跨零点匹配与 5dollar 的按天配额。
 */
function recheckDateRange(kickoffAt: Date): { from: string; to: string } {
  const day = formatUtcDate(kickoffAt);
  const hour = kickoffAt.getUTCHours();
  if (hour < 3) {
    return { from: formatUtcDate(new Date(kickoffAt.getTime() - DAY_MS)), to: day };
  }
  if (hour >= 21) {
    return { from: day, to: formatUtcDate(new Date(kickoffAt.getTime() + DAY_MS)) };
  }
  return { from: day, to: day };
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
