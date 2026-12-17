/**
 * 副源比分观察。供结算后 1 小时复查留档，以及后续双源交叉校验复用。
 * 只读 secondary，其次 fallback。任何失败都返回 null，不参与比分是否变化的判断。
 */

import { SUPPORTED_LEAGUES } from "../domain/config.js";
import { SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { providerForSourceId, type ProviderSourceId } from "../provider/sources.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { buildChildCollectorContext, runWithCollectorContext } from "./collected-apply.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SecondaryScoreObservation {
  provider: string;
  regular_home_score: number | null;
  regular_away_score: number | null;
  match_status: string;
  raw: unknown;
}

export interface SecondaryScoreObserveOptions {
  excludeProvider?: string | null;
}

export interface SecondaryScoreObserverDeps {
  repo: MatchFixtureObserverRepo;
  client: {
    getFixturesFromSource(sourceId: ProviderSourceId, query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
    getResultComparisonSources(leagueId: string): readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
    getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  };
  serverNow: Date;
  log?: (entry: Record<string, unknown>) => void;
}

export function createSecondaryScoreObserver(
  deps: SecondaryScoreObserverDeps,
): (match: Match, options?: SecondaryScoreObserveOptions) => Promise<SecondaryScoreObservation | null> {
  const fixturesByLeagueDay = new Map<string, Promise<readonly ApiFootballFixture[]>>();

  return async (match, options) => {
    let sourceId: ProviderSourceId | undefined;
    try {
      const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
      if (league === undefined) {
        return unavailable(deps, match.match_id, "league_unknown");
      }

      const excludeProvider = typeof options?.excludeProvider === "string" && options.excludeProvider.trim() !== ""
        ? options.excludeProvider.trim()
        : null;
      const selected = selectComparisonSource(deps.client, match.league_id, excludeProvider);
      if (selected === null) {
        return unavailable(deps, match.match_id, "no_source");
      }
      sourceId = selected;

      const fixtures = await loadLeagueDayFixtures(
        deps,
        fixturesByLeagueDay,
        match,
        league.api_football_league_id,
        league.league_id,
        sourceId,
      );
      const raw = await findFixtureForMatch({
        repo: deps.repo,
        match,
        fixtures,
        serverNow: deps.serverNow,
      });
      if (raw === undefined) {
        return unavailable(deps, match.match_id, "fixture_not_found", sourceId);
      }

      const normalized = normalizeFixture(raw, undefined, deps.serverNow, match.season_id);
      if (normalized.entityFailed) {
        return unavailable(deps, match.match_id, "entity_failed", sourceId);
      }

      return {
        provider: normalized.fixture.provider ?? "api_football",
        regular_home_score: normalized.fixture.fulltime?.home ?? null,
        regular_away_score: normalized.fixture.fulltime?.away ?? null,
        match_status: normalized.fixture.status.kind,
        raw,
      };
    } catch {
      return unavailable(deps, match.match_id, "request_failed", sourceId);
    }
  };
}

function selectComparisonSource(
  client: SecondaryScoreObserverDeps["client"],
  leagueId: string,
  excludeProvider: string | null,
): ProviderSourceId | null {
  const primarySourceId = client.getPrimaryResultSource?.(leagueId) ?? null;
  if (
    excludeProvider !== null &&
    primarySourceId !== null &&
    providerForSourceId(primarySourceId) !== excludeProvider
  ) {
    return primarySourceId;
  }
  const sources = client.getResultComparisonSources(leagueId).filter(
    (entry) => excludeProvider === null || providerForSourceId(entry.sourceId) !== excludeProvider,
  );
  const secondary = sources.filter((entry) => entry.role === "secondary");
  if (secondary.length > 0) {
    return (
      secondary.find((entry) => entry.sourceId === "5d" || entry.sourceId === "bsd")
      ?? secondary[0]
    )?.sourceId ?? null;
  }
  const fallback = sources.filter((entry) => entry.role === "fallback");
  return (
    fallback.find((entry) => entry.sourceId === "5d" || entry.sourceId === "bsd")
    ?? fallback[0]
  )?.sourceId ?? null;
}

function unavailable(
  deps: SecondaryScoreObserverDeps,
  matchId: string,
  reason: string,
  sourceId?: ProviderSourceId,
): null {
  deps.log?.({
    event: "secondary_source_unavailable",
    match_id: matchId,
    ...(sourceId === undefined ? {} : { source_id: sourceId }),
    reason,
  });
  return null;
}

function loadLeagueDayFixtures(
  deps: SecondaryScoreObserverDeps,
  fixturesByLeagueDay: Map<string, Promise<readonly ApiFootballFixture[]>>,
  match: Match,
  leagueId: string,
  leagueKey: string,
  sourceId: ProviderSourceId,
): Promise<readonly ApiFootballFixture[]> {
  const cacheKey = `${sourceId}|${match.league_id}|${formatUtcDate(match.kickoff_at)}`;
  const cached = fixturesByLeagueDay.get(cacheKey);
  if (cached !== undefined) return cached;

  const kickoffMs = match.kickoff_at.getTime();
  const [season = match.season_id] = match.season_id.split("_");
  const dateFrom = formatUtcDate(new Date(kickoffMs - DAY_MS));
  const dateTo = formatUtcDate(new Date(kickoffMs + DAY_MS));
  const pending = runWithCollectorContext(
    buildChildCollectorContext({
      consumer: "query",
      jobType: SyncJobType.PostFinishVerify,
      seasonId: match.season_id,
      syncContext: {
        season_id: match.season_id,
        window: {
          mode: "date_range",
          league_id: leagueKey,
          from: dateFrom,
          to: dateTo,
        },
        target_match_ids: [match.match_id],
        filter_mode: "non_replayable",
        source_purpose: "comparison_only",
      },
    }),
    () => deps.client.getFixturesFromSource(sourceId, {
      leagueId,
      leagueKey,
      season,
      seasonId: match.season_id,
      dateFrom,
      dateTo,
      jobType: SyncJobType.PostFinishVerify,
      serverNow: deps.serverNow,
    }),
  );
  fixturesByLeagueDay.set(cacheKey, pending);
  return pending;
}

function formatUtcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}
