import { ProviderDataError } from "./http.js";
import type { ProviderAdapter, ProviderAdapterCallOptions, ProviderAdapterLeague, ProviderHttpClient } from "./adapter.js";
import { asArray, asIdentifier, asRecord, asText } from "./adapter.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";

function mapStatus(status: unknown): string {
  switch (status) {
    case "SCHEDULED":
    case "TIMED": return "NS";
    case "IN_PLAY": return "LIVE";
    case "PAUSED": return "HT";
    case "FINISHED": return "FT";
    case "POSTPONED": return "PST";
    case "CANCELLED": return "CANC";
    case "SUSPENDED": return "SUSP";
    case "AWARDED": return "AWARDED";
    default: return typeof status === "string" ? status : "";
  }
}

const CHAMPIONS_LEAGUE_STAGE_OFFSET: Readonly<Record<string, number>> = {
  LEAGUE_STAGE: 0,
  PLAYOFFS: 8,
  LAST_16: 10,
  QUARTER_FINALS: 12,
  SEMI_FINALS: 14,
  FINAL: 16,
};

function mapRound(match: Record<string, unknown>, league: ProviderAdapterLeague): string {
  const matchday = match.matchday;
  if (league.league_id === "champions_league") {
    const stage = typeof match.stage === "string" ? match.stage : "";
    const offset = CHAMPIONS_LEAGUE_STAGE_OFFSET[stage];
    if (offset === undefined) return "";
    if (stage === "FINAL") return "Matchday 17";
    const leg = typeof matchday === "number" && Number.isInteger(matchday) && matchday >= 1
      ? matchday
      : 1;
    return `Matchday ${offset + leg}`;
  }
  return typeof matchday === "number" ? `Matchday ${matchday}` : "";
}

function mapMatch(value: unknown, league: ProviderAdapterLeague): ApiFootballFixture {
  const match = asRecord(value);
  if (match === null) return {} as ApiFootballFixture;
  const competition = asRecord(match.competition);
  const home = asRecord(match.homeTeam);
  const away = asRecord(match.awayTeam);
  const season = asRecord(match.season);
  const score = asRecord(match.score);
  const duration = score?.duration;
  const scoreIsRegular = duration === "REGULAR";
  const scoreIsExtraOrPen = duration === "EXTRA_TIME" || duration === "PENALTY_SHOOTOUT";
  const rawRegularTime = asRecord(score?.regularTime);
  const hasExplicitRegularTime =
    rawRegularTime !== null &&
    typeof rawRegularTime.home === "number" &&
    typeof rawRegularTime.away === "number";
  const finalScoreIsUsable =
    match.status !== "FINISHED" ||
    scoreIsRegular ||
    (scoreIsExtraOrPen && hasExplicitRegularTime);
  const regularTime = scoreIsRegular || scoreIsExtraOrPen ? rawRegularTime : null;
  const fullTime = asRecord(scoreIsRegular ? score?.fullTime : null);
  const finalScore = regularTime ?? fullTime;
  const kickoff = typeof match.utcDate === "string" ? match.utcDate : "";

  return {
    provider: "football_data",
    fixture: {
      id: asIdentifier(match.id) ?? "",
      date: kickoff,
      timestamp: Number.isFinite(Date.parse(kickoff)) ? Math.floor(Date.parse(kickoff) / 1000) : 0,
      status: { short: finalScoreIsUsable ? mapStatus(match.status) : "AWARDED" },
    },
    league: {
      id: asIdentifier(competition?.code) ?? league.source_league_ref,
      ...(asText(competition?.name) ? { name: asText(competition?.name)! } : {}),
      season: typeof season?.startDate === "string" ? season.startDate.slice(0, 4) : "",
      round: mapRound(match, league),
    },
    teams: {
      home: { id: asIdentifier(home?.id) ?? "", ...(asText(home?.name) ? { name: asText(home?.name)! } : {}) },
      away: { id: asIdentifier(away?.id) ?? "", ...(asText(away?.name) ? { name: asText(away?.name)! } : {}) },
    },
    score: {
      fulltime: {
        home: typeof finalScore?.home === "number" ? finalScore.home : null,
        away: typeof finalScore?.away === "number" ? finalScore.away : null,
      },
      halftime: { home: null, away: null },
    },
  };
}

function mapTeam(value: unknown): ApiFootballTeam | null {
  const team = asRecord(value);
  if (team === null) return null;
  const id = asIdentifier(team.id);
  const name = asText(team.name);
  if (id === undefined || name === undefined) return null;
  return { team: { id, name } };
}

function parseMatches(value: unknown): unknown[] {
  const response = asRecord(value);
  if (response === null || !Array.isArray(response.matches)) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=fd field=matches");
  }
  return response.matches;
}

function dateChunks(dateFrom: string, dateTo: string): Array<{ from: string; to: string }> {
  const from = new Date(`${dateFrom}T00:00:00.000Z`);
  const to = new Date(`${dateTo}T00:00:00.000Z`);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) {
    throw new ProviderDataError("invalid provider date range");
  }
  return [{ from: dateFrom, to: dateTo }];
}

export class FootballDataAdapter implements ProviderAdapter {
  readonly sourceId = "fd" as const;
  readonly provider = "football_data" as const;

  constructor(
    private readonly http: ProviderHttpClient,
    private readonly log?: (entry: Record<string, unknown>) => void,
  ) {}

  private filterRegularSeasonMatches(matches: unknown[], league: ProviderAdapterLeague): ApiFootballFixture[] {
    const regular: ApiFootballFixture[] = [];
    const isChampionsLeague = league.league_id === "champions_league";
    for (const item of matches) {
      const record = asRecord(item);
      const stage = record?.stage;
      if (isChampionsLeague) {
        if (typeof stage !== "string" || !(stage in CHAMPIONS_LEAGUE_STAGE_OFFSET)) {
          this.log?.({
            event: "provider_fixture_ignored",
            source_id: this.sourceId,
            league_id: league.league_id,
            reason: "unsupported_cl_stage",
            stage,
          });
          continue;
        }
      } else if (stage !== undefined && stage !== null && stage !== "" && stage !== "REGULAR_SEASON") {
        this.log?.({
          event: "provider_fixture_ignored",
          source_id: this.sourceId,
          league_id: league.league_id,
          reason: "non_regular_stage",
          stage,
        });
        continue;
      }
      regular.push(mapMatch(item, league));
    }
    return regular;
  }

  async fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    await options?.beforeRequest?.();
    const query: Record<string, string> = { season: league.season_ref };
    if (league.league_id !== "champions_league") {
      query.stage = "REGULAR_SEASON";
    }
    const path = `competitions/${encodeURIComponent(league.source_league_ref)}/matches`;
    const payload = options?.disableTransientRetry === true
      ? await this.http.getJson(path, query, { disableTransientRetry: true })
      : await this.http.getJson(path, query);
    const matches = parseMatches(payload);
    return this.filterRegularSeasonMatches(matches, league);
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const output: ApiFootballFixture[] = [];
    for (const chunk of dateChunks(dateFrom, dateTo)) {
      await options?.beforeRequest?.();
      const path = `competitions/${encodeURIComponent(league.source_league_ref)}/matches`;
      const query = { dateFrom: chunk.from, dateTo: chunk.to };
      const payload = options?.disableTransientRetry === true
        ? await this.http.getJson(path, query, { disableTransientRetry: true })
        : await this.http.getJson(path, query);
      const matches = parseMatches(payload);
      output.push(...this.filterRegularSeasonMatches(matches, league));
    }
    return output;
  }

  async fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]> {
    const fixtures = await this.fetchSeasonFixtures(league, options);
    const teams = new Map<string, ApiFootballTeam>();
    for (const fixture of fixtures) {
      for (const side of [fixture.teams?.home, fixture.teams?.away]) {
        const id = asIdentifier(side?.id);
        const name = asText(side?.name);
        if (id !== undefined && name !== undefined) teams.set(String(id), {
          provider: this.provider,
          team: { id, name },
        });
      }
    }
    return [...teams.values()];
  }
}
