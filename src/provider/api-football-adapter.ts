import { ProviderDataError, ProviderQuotaExceededError } from "./http.js";
import type {
  ProviderAdapter,
  ProviderAdapterCallOptions,
  ProviderAdapterLeague,
  ProviderHttpClient,
} from "./adapter.js";
import { asArray, asIdentifier, asRecord, asText, getProviderResponse } from "./adapter.js";
import type { ApiFootballFixture, ApiFootballScorePeriod, ApiFootballTeam } from "./types.js";

const DAY_MS = 86_400_000;
export const API_FOOTBALL_DEFAULT_CACHE_TTL_MS = 10 * 60_000;

export interface ApiFootballFallbackAdapterOptions {
  cacheTtlMs?: number;
  log?: (entry: Record<string, unknown>) => void;
}

/** 免费套餐滚动 3 天窗口门控：仅允许 [昨天, 今天, 明天]（按 UTC 日期计算）。 */
export function isWithinApiFootballFreeWindow(dateStr: string, serverNow: Date): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const targetMs = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(targetMs) || !Number.isFinite(serverNow.getTime())) return false;
  const todayUtcStart = Date.UTC(
    serverNow.getUTCFullYear(),
    serverNow.getUTCMonth(),
    serverNow.getUTCDate(),
  );
  const diffDays = Math.round((targetMs - todayUtcStart) / DAY_MS);
  return diffDays >= -1 && diffDays <= 1;
}

export function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  ));
}

function dates(dateFrom: string, dateTo: string): string[] {
  const from = new Date(`${dateFrom}T00:00:00.000Z`);
  const to = new Date(`${dateTo}T00:00:00.000Z`);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to < from) {
    throw new ProviderDataError("invalid provider date range");
  }
  const result: string[] = [];
  for (let day = from; day <= to; day = new Date(day.getTime() + DAY_MS)) {
    result.push(day.toISOString().slice(0, 10));
  }
  return result;
}

function readScorePeriod(value: unknown): ApiFootballScorePeriod {
  const record = asRecord(value);
  return {
    home: typeof record?.home === "number" && Number.isFinite(record.home) ? record.home : null,
    away: typeof record?.away === "number" && Number.isFinite(record.away) ? record.away : null,
  };
}

function readOptionalWinner(value: unknown): boolean | null | undefined {
  if (typeof value === "boolean") return value;
  if (value === null) return null;
  return undefined;
}

function mapFixture(value: unknown): ApiFootballFixture | null {
  const row = asRecord(value);
  if (row === null) return null;
  const fixture = asRecord(row.fixture);
  const league = asRecord(row.league);
  const teams = asRecord(row.teams);
  if (fixture === null || league === null || teams === null) return null;

  const status = asRecord(fixture.status);
  const home = asRecord(teams.home);
  const away = asRecord(teams.away);
  if (status === null || home === null || away === null) return null;

  const fixtureId = asIdentifier(fixture.id);
  const leagueId = asIdentifier(league.id);
  const homeId = asIdentifier(home.id);
  const awayId = asIdentifier(away.id);
  if (fixtureId === undefined || leagueId === undefined || homeId === undefined || awayId === undefined) {
    return null;
  }

  const date = asText(fixture.date) ?? "";
  const parsedTs = typeof fixture.timestamp === "number" && Number.isFinite(fixture.timestamp)
    ? fixture.timestamp
    : (Number.isFinite(Date.parse(date)) ? Math.floor(Date.parse(date) / 1000) : 0);
  const seasonVal = asIdentifier(league.season);
  const homeName = asText(home.name);
  const awayName = asText(away.name);
  const homeWinner = readOptionalWinner(home.winner);
  const awayWinner = readOptionalWinner(away.winner);
  const elapsed = typeof status.elapsed === "number" && Number.isFinite(status.elapsed)
    ? status.elapsed
    : null;
  const score = asRecord(row.score);
  const goals = asRecord(row.goals);

  return {
    provider: "api_football",
    fixture: {
      id: String(fixtureId),
      date,
      timestamp: parsedTs,
      status: {
        short: asText(status.short) ?? "",
        ...(asText(status.long) ? { long: asText(status.long)! } : {}),
        ...(elapsed !== null ? { elapsed } : {}),
      },
    },
    league: {
      id: String(leagueId),
      ...(asText(league.name) ? { name: asText(league.name)! } : {}),
      ...(seasonVal !== undefined ? { season: String(seasonVal) } : {}),
      round: asText(league.round) ?? "",
    },
    teams: {
      home: {
        id: homeId,
        ...(homeName ? { name: homeName } : {}),
        ...(homeWinner !== undefined ? { winner: homeWinner } : {}),
      },
      away: {
        id: awayId,
        ...(awayName ? { name: awayName } : {}),
        ...(awayWinner !== undefined ? { winner: awayWinner } : {}),
      },
    },
    ...(goals !== null ? { goals: readScorePeriod(goals) } : {}),
    score: {
      halftime: readScorePeriod(score?.halftime),
      fulltime: readScorePeriod(score?.fulltime),
      extratime: readScorePeriod(score?.extratime),
      penalty: readScorePeriod(score?.penalty),
    },
  };
}

export class ApiFootballFallbackAdapter implements ProviderAdapter {
  readonly sourceId = "af" as const;
  readonly provider = "api_football" as const;
  private readonly cache = new Map<string, { fetchedAtMs: number; rows: readonly ApiFootballFixture[] }>();
  private readonly cacheTtlMs: number;
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;

  constructor(
    private readonly http: ProviderHttpClient,
    options: ApiFootballFallbackAdapterOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? API_FOOTBALL_DEFAULT_CACHE_TTL_MS;
    this.log = options.log;
  }

  async fetchSeasonFixtures(
    _league: ProviderAdapterLeague,
    _options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    throw new ProviderDataError("api_football fallback does not support full-season fetch");
  }

  async fetchTeams(
    _league: ProviderAdapterLeague,
    _options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballTeam[]> {
    throw new ProviderDataError("api_football fallback does not support team fetch");
  }

  /** 按 UTC 日期拉取全量赛程（不传 league / season），自带 3 天窗口门控与 10 分钟内存 TTL 缓存。 */
  async fetchByDate(
    date: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const serverNow = options?.serverNow ?? new Date();
    if (!isWithinApiFootballFreeWindow(date, serverNow)) {
      return [];
    }
    const cached = this.cache.get(date);
    if (cached !== undefined && serverNow.getTime() - cached.fetchedAtMs < this.cacheTtlMs) {
      return cached.rows;
    }

    await options?.beforeRequest?.();
    // 严格遵守 Free 套餐实测口径：只传 date，严禁传 league / season
    const response = await getProviderResponse(this.http, "fixtures", { date });
    const body = asRecord(response.data);
    if (body === null) {
      throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=af field=envelope");
    }

    const errors = body.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      throw new ProviderDataError(`DIAG_PROVIDER_ERRORS source_id=af errors=${JSON.stringify(errors)}`);
    }
    const errorObj = asRecord(errors);
    if (errorObj !== null && Object.keys(errorObj).length > 0) {
      if ("requests" in errorObj || "rateLimit" in errorObj) {
        throw new ProviderQuotaExceededError(nextUtcMidnight(serverNow), "api_football_daily_limit");
      }
      if ("plan" in errorObj) {
        this.log?.({
          event: "api_football_plan_restricted",
          level: "warn",
          date,
          errors: errorObj,
        });
        return [];
      }
      throw new ProviderDataError(`DIAG_PROVIDER_ERRORS source_id=af errors=${JSON.stringify(errorObj)}`);
    }

    const rows = asArray(body.response)
      .map((item) => mapFixture(item))
      .filter((row): row is ApiFootballFixture => row !== null);
    this.cache.set(date, { fetchedAtMs: serverNow.getTime(), rows });
    return rows;
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const serverNow = options?.serverNow ?? new Date();
    const output: ApiFootballFixture[] = [];
    for (const date of dates(dateFrom, dateTo)) {
      if (!isWithinApiFootballFreeWindow(date, serverNow)) continue;
      const dayRows = await this.fetchByDate(date, options);
      output.push(...dayRows.filter((row) => String(row.league.id) === league.source_league_ref));
    }
    return output;
  }
}
