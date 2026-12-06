import {
  activeLeagueSeason,
  findSupportedLeagueById,
  findSupportedLeagueByProviderId,
  type ProviderLeagueRefs,
} from "../domain/config.js";
import { ProviderDataError } from "./http.js";
import type { ProviderAdapter, ProviderAdapterCallOptions, ProviderAdapterLeague, ProviderHttpClient } from "./adapter.js";
import { asArray, asIdentifier, asRecord, asText, getProviderResponse } from "./adapter.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";

function fixturePath(path: string): string {
  if (!/^(fixtures|leagues\/\d+\/fixtures)$/.test(path) || /(odds|corners|cards|events|lineups|xg|context)/i.test(path)) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=5d field=path");
  }
  return path;
}

function mappedStatus(status: unknown, statusCode: unknown): string {
  switch (status) {
    case "scheduled": return "NS";
    case "in_play":
    case "live": return statusCode === "half" ? "HT" : "LIVE";
    case "finished": return statusCode === "full" ? "FT" : "UNKNOWN_FINISH";
    case "unknown": return "UNKNOWN";
    case "postponed": return "PST";
    case "cancelled": return "CANC";
    default: return typeof status === "string" ? status : "";
  }
}

function elapsedMinute(statusCode: unknown): number | undefined {
  const value = typeof statusCode === "number"
    ? statusCode
    : typeof statusCode === "string" && /^\d+$/.test(statusCode) ? Number(statusCode) : undefined;
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function resolveSeason(
  row: Record<string, unknown>,
  sourceLeague: Record<string, unknown> | null,
  league: ProviderAdapterLeague,
  sourceLeagueId: string,
  providerLeagueRefs?: ProviderLeagueRefs,
  serverNow?: Date,
): string {
  const explicit =
    asText(row.season) ??
    asIdentifier(row.season) ??
    asText(sourceLeague?.season) ??
    asIdentifier(sourceLeague?.season);
  if (explicit !== undefined) return String(explicit);

  if (league.season_ref) return league.season_ref;

  const registered =
    (league.league_id ? findSupportedLeagueById(league.league_id) : undefined) ??
    (sourceLeagueId ? findSupportedLeagueByProviderId(sourceLeagueId, "5dollar", providerLeagueRefs) : undefined);
  if (registered === undefined) return "";

  return activeLeagueSeason(registered, serverNow ?? new Date()).source_season_ref;
}

function mapFixture(
  value: unknown,
  league: ProviderAdapterLeague,
  providerLeagueRefs?: ProviderLeagueRefs,
  serverNow?: Date,
): ApiFootballFixture {
  const row = asRecord(value);
  if (row === null) return {} as ApiFootballFixture;
  const sourceLeague = asRecord(row.league);
  const teams = asRecord(row.teams);
  const home = asRecord(teams?.home);
  const away = asRecord(teams?.away);
  const goals = asRecord(row.goals);
  const kickoff = asText(row.kickoff_utc) ?? "";
  const timestamp = typeof row.kickoff_ts === "number"
    ? row.kickoff_ts
    : Number.isFinite(Date.parse(kickoff)) ? Math.floor(Date.parse(kickoff) / 1000) : 0;
  const id = asIdentifier(row.id) ?? "";
  const sourceLeagueId = String(asIdentifier(sourceLeague?.id) ?? league.source_league_ref);
  const elapsed = elapsedMinute(row.status_code);
  return {
    provider: "5dollar",
    ...(league.season_ref === "" && row.season == null && sourceLeague?.season == null ? { season_inferred: true } : {}),
    fixture: { id, date: kickoff, timestamp, status: { short: mappedStatus(row.status, row.status_code), ...(elapsed === undefined ? {} : { elapsed }) } },
    league: {
      id: sourceLeagueId,
      ...(asText(sourceLeague?.name) ? { name: asText(sourceLeague?.name)! } : {}),
      season: resolveSeason(row, sourceLeague, league, sourceLeagueId, providerLeagueRefs, serverNow),
      round: typeof row.round === "number" || typeof row.round === "string" ? String(row.round) : "",
    },
    teams: {
      home: { id: asIdentifier(home?.id) ?? "", ...(asText(home?.name) ? { name: asText(home?.name)! } : {}) },
      away: { id: asIdentifier(away?.id) ?? "", ...(asText(away?.name) ? { name: asText(away?.name)! } : {}) },
    },
    score: {
      fulltime: { home: typeof goals?.home === "number" ? goals.home : null, away: typeof goals?.away === "number" ? goals.away : null },
      halftime: { home: null, away: null },
    },
  };
}

function parseData(value: unknown): { rows: unknown[]; hasMore: boolean } {
  const body = asRecord(value);
  const pagination = asRecord(body?.pagination);
  if (body === null || !Array.isArray(body.data)) throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=5d field=data");
  return { rows: body.data, hasMore: pagination?.has_more === true };
}

function dateInstants(dateFrom: string, dateTo: string): Array<{ start_time: string; end_time: string }> {
  const from = new Date(`${dateFrom}T00:00:00.000Z`);
  const to = new Date(`${dateTo}T00:00:00.000Z`);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to < from) throw new ProviderDataError("invalid provider date range");
  const result: Array<{ start_time: string; end_time: string }> = [];
  for (let start = from; start <= to;) {
    const end = new Date(start.getTime() + 86_400_000);
    result.push({ start_time: String(Math.floor(start.getTime() / 1000)), end_time: String(Math.floor(end.getTime() / 1000)) });
    start = end;
  }
  return result;
}

export class FiveDollarAdapter implements ProviderAdapter {
  readonly sourceId = "5d" as const;
  readonly provider = "5dollar" as const;
  private liveCache: readonly ApiFootballFixture[] | null = null;
  private liveCacheKey = "";

  constructor(
    private readonly http: ProviderHttpClient,
    private readonly providerLeagueRefs?: ProviderLeagueRefs,
  ) {}

  async fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    const fixtures = await this.fetchPages(`leagues/${encodeURIComponent(league.source_league_ref)}/fixtures`, {}, league, options);
    return fixtures.filter((fixture) => String(fixture.league.id) === league.source_league_ref);
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const results: ApiFootballFixture[] = [];
    for (const window of dateInstants(dateFrom, dateTo)) {
      results.push(...await this.fetchPages("fixtures", window, league, options));
    }
    return results.filter((fixture) => String(fixture.league.id) === league.source_league_ref);
  }

  async fetchMergedWindowFixtures(
    windowStart: Date,
    windowEnd: Date,
    options?: ProviderAdapterCallOptions,
  ): Promise<{ fixtures: readonly ApiFootballFixture[]; request_count: number }> {
    const span = windowEnd.getTime() - windowStart.getTime();
    if (!(span <= 86_400_000)) throw new ProviderDataError("invalid_time_window");
    const usage = { request_count: 0 };
    const league: ProviderAdapterLeague = { league_id: "", source_league_ref: "", season_ref: "" };
    const fixtures = await this.fetchPages("fixtures", {
      start_time: String(Math.floor(windowStart.getTime() / 1000)),
      end_time: String(Math.floor(windowEnd.getTime() / 1000)),
    }, league, options, usage);
    return { fixtures, request_count: usage.request_count };
  }

  /** @deprecated 生产路由已禁用 status=live，改用 fetchMergedWindowFixtures。 */
  async fetchLiveFixtures(options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    const cacheKey = options?.serverNow ? options.serverNow.toISOString().slice(0, 16) : new Date().toISOString().slice(0, 16);
    if (this.liveCacheKey === cacheKey && this.liveCache !== null) return this.liveCache;
    const league: ProviderAdapterLeague = { league_id: "", source_league_ref: "", season_ref: "" };
    this.liveCache = await this.fetchPages("fixtures", { status: "live" }, league, options);
    this.liveCacheKey = cacheKey;
    return this.liveCache;
  }

  async fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]> {
    const fixtures = await this.fetchSeasonFixtures(league, options);
    const teams = new Map<string, ApiFootballTeam>();
    for (const fixture of fixtures) for (const side of [fixture.teams.home, fixture.teams.away]) {
      const id = asIdentifier(side.id);
      const name = asText(side.name);
      if (id !== undefined && name) teams.set(String(id), { provider: this.provider, team: { id, name } });
    }
    return [...teams.values()];
  }

  private async fetchPages(
    path: string,
    query: Record<string, string>,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
    usage?: { request_count: number },
  ): Promise<ApiFootballFixture[]> {
    const MAX_PAGES = 100;
    const output: ApiFootballFixture[] = [];
    const visitedCursors = new Set<string>();
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      if (visitedCursors.size >= MAX_PAGES) {
        throw new ProviderDataError("DIAG_PROVIDER_PAGINATION source_id=5d reason=max_pages");
      }
      const cursorKey = String(page);
      if (visitedCursors.has(cursorKey)) {
        throw new ProviderDataError("DIAG_PROVIDER_PAGINATION source_id=5d reason=cursor_loop");
      }
      visitedCursors.add(cursorKey);
      await options?.beforeRequest?.();
      if (usage) usage.request_count += 1;
      const pageQuery = { ...query, page: cursorKey, per_page: "100" };
      const body = options?.disableTransientRetry === true
        ? await this.http.getJson(fixturePath(path), pageQuery, { disableTransientRetry: true })
        : await this.http.getJson(fixturePath(path), pageQuery);
      const parsed = parseData(body);
      output.push(...parsed.rows.map((row) => mapFixture(row, league, this.providerLeagueRefs, options?.serverNow)));
      hasMore = parsed.hasMore;
      page += 1;
    }
    return output;
  }
}
