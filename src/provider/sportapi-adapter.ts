import { ProviderDataError } from "./http.js";
import type { ProviderAdapter, ProviderAdapterCallOptions, ProviderAdapterLeague, ProviderHttpClient } from "./adapter.js";
import { asArray, asIdentifier, asRecord, asText, getProviderResponse } from "./adapter.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";

const BROWSER_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

function statusCode(value: unknown): string {
  switch (value) {
    case "Scheduled": return "NS";
    case "LIVE": return "LIVE";
    case "FT": return "FT";
    case "Postponed": return "PST";
    case "Cancelled": return "CANC";
    case "Suspended": return "SUSPENDED";
    case "AET": return "AET";
    case "PENS": return "PEN";
    default: return typeof value === "string" ? value : "";
  }
}

function fixtureLeagueId(row: Record<string, unknown>): string {
  const nested = asRecord(row.league);
  const value = row.league_id ?? nested?.id;
  return typeof value === "number" || typeof value === "string" ? String(value) : "";
}

function toScoreInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parsePenaltyScore(row: Record<string, unknown>): { home: number; away: number } | null {
  const candidates: Array<[unknown, unknown]> = [
    [row.home_penalty_score, row.away_penalty_score],
    [row.penalty_home, row.penalty_away],
    [row.penalties_home, row.penalties_away],
    [row.home_penalties, row.away_penalties],
  ];
  const nestedPenalty = asRecord(asRecord(row.score)?.penalty);
  if (nestedPenalty !== null) {
    candidates.push([nestedPenalty.home, nestedPenalty.away]);
  }
  for (const [rawHome, rawAway] of candidates) {
    const home = toScoreInt(rawHome);
    const away = toScoreInt(rawAway);
    if (home !== null && away !== null) return { home, away };
  }
  const text = asText(row.penalty_score);
  if (text !== undefined) {
    const match = /^\s*(\d+)\s*[-:]\s*(\d+)\s*$/.exec(text);
    if (match !== null) {
      return { home: Number(match[1]), away: Number(match[2]) };
    }
  }
  return null;
}

function mapFixture(value: unknown, league: ProviderAdapterLeague): ApiFootballFixture | null {
  const row = asRecord(value);
  if (row === null || fixtureLeagueId(row) !== league.source_league_ref) return null;
  const kickoff = asText(row.kickoff_utc) ?? "";
  const homeName = asText(row.home_team);
  const awayName = asText(row.away_team);
  const winnerRaw = typeof row.winner === "string" ? row.winner.trim().toLowerCase() : "";
  const homeWinner = winnerRaw === "home" ? true : winnerRaw === "away" ? false : undefined;
  const awayWinner = winnerRaw === "away" ? true : winnerRaw === "home" ? false : undefined;
  const penalty = parsePenaltyScore(row);
  const round = asText(row.round) ?? asText(row.round_name) ?? asText(row.stage) ?? "";
  return {
    provider: "sportapi",
    fixture: {
      id: asIdentifier(row.id) ?? "",
      date: kickoff,
      timestamp: Number.isFinite(Date.parse(kickoff)) ? Math.floor(Date.parse(kickoff) / 1000) : 0,
      status: { short: statusCode(row.status) },
    },
    league: {
      id: fixtureLeagueId(row),
      ...(asText(row.league_name) ? { name: asText(row.league_name)! } : {}),
      season: asIdentifier(row.season) ?? league.season_ref,
      round,
    },
    teams: {
      home: {
        id: asIdentifier(row.home_id) ?? "",
        ...(homeName ? { name: homeName } : {}),
        ...(homeWinner !== undefined ? { winner: homeWinner } : {}),
      },
      away: {
        id: asIdentifier(row.away_id) ?? "",
        ...(awayName ? { name: awayName } : {}),
        ...(awayWinner !== undefined ? { winner: awayWinner } : {}),
      },
    },
    score: {
      fulltime: {
        home: typeof row.home_score === "number" ? row.home_score : null,
        away: typeof row.away_score === "number" ? row.away_score : null,
      },
      halftime: { home: null, away: null },
      ...(penalty !== null ? { penalty } : {}),
    },
  };
}

function dates(dateFrom: string, dateTo: string): string[] {
  const from = new Date(`${dateFrom}T00:00:00.000Z`);
  const to = new Date(`${dateTo}T00:00:00.000Z`);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to < from) throw new ProviderDataError("invalid provider date range");
  const result: string[] = [];
  for (let day = from; day <= to; day = new Date(day.getTime() + 86_400_000)) result.push(day.toISOString().slice(0, 10));
  return result;
}

function parseFixtures(value: unknown): unknown[] {
  const body = asRecord(value);
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(value)) return value;
  throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=sp field=data");
}

export const SPORTAPI_DEFAULT_CACHE_TTL_MS = 5 * 60_000;

export class SportApiAdapter implements ProviderAdapter {
  readonly sourceId = "sp" as const;
  readonly provider = "sportapi" as const;
  private readonly cache = new Map<string, { etag: string | null; rows: unknown[]; fetchedAtMs: number }>();
  private readonly cacheTtlMs: number;

  constructor(
    private readonly http: ProviderHttpClient,
    options?: { cacheTtlMs?: number },
  ) {
    this.cacheTtlMs = options?.cacheTtlMs ?? SPORTAPI_DEFAULT_CACHE_TTL_MS;
  }

  async fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    return this.fetchFixturesByDateRange(league, `${league.season_ref}-01-01`, `${league.season_ref}-12-31`, options);
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const output: ApiFootballFixture[] = [];
    const nowMs = options?.serverNow ? options.serverNow.getTime() : Date.now();
    for (const date of dates(dateFrom, dateTo)) {
      const cached = this.cache.get(date);
      if (
        cached !== undefined &&
        this.cacheTtlMs > 0 &&
        nowMs - cached.fetchedAtMs < this.cacheTtlMs
      ) {
        output.push(
          ...cached.rows
            .map((row) => mapFixture(row, league))
            .filter((row): row is ApiFootballFixture => row !== null),
        );
        continue;
      }
      await options?.beforeRequest?.();
      const response = await getProviderResponse(
        this.http,
        `fixtures/date/${date}`,
        {},
        {
          "User-Agent": BROWSER_USER_AGENT,
          ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
        },
      );
      if (response.status === 304) {
        const rows = cached?.rows ?? [];
        if (cached !== undefined) {
          this.cache.set(date, {
            etag: response.headers.get("etag") ?? cached.etag,
            rows,
            fetchedAtMs: nowMs,
          });
        }
        output.push(...rows.map((row) => mapFixture(row, league)).filter((row): row is ApiFootballFixture => row !== null));
        continue;
      }
      const rows = parseFixtures(response.data);
      this.cache.set(date, { etag: response.headers.get("etag"), rows, fetchedAtMs: nowMs });
      const fixtures = rows
        .map((row) => mapFixture(row, league))
        .filter((row): row is ApiFootballFixture => row !== null);
      output.push(...fixtures);
    }
    return output;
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
}
