import { findSupportedLeagueById, seasonBounds } from "../domain/config.js";
import { createHash } from "node:crypto";
import { REGISTERED_ACTUAL_START_FIELDS } from "../domain/actual-start.js";
import type { ActualStartEvidence } from "./types.js";
import { ProviderDataError, ProviderHttpError } from "./http.js";
import type { ProviderAdapter, ProviderAdapterCallOptions, ProviderAdapterLeague, ProviderHttpClient } from "./adapter.js";
import { asArray, asIdentifier, asRecord, asText } from "./adapter.js";
import { deriveBsdLivePhase } from "./bsd-live-phase.js";
import { normalizeBsdPeriod } from "./bsd-period.js";
import type { ApiFootballFixture, ApiFootballScorePeriod, ApiFootballTeam, ScoreDiagnostic, ScoreDiagnosticReason } from "./types.js";

function mapStatus(status: unknown): string {
  const normalized = typeof status === "string" ? status.trim().toLowerCase() : "";
  switch (normalized) {
    case "upcoming":
    case "notstarted":
      return "NS";
    case "delayed":
      return "DELAYED";
    case "live":
    case "inprogress":
      return "LIVE";
    case "1st_half":
      return "1H";
    case "halftime":
      return "HT";
    case "2nd_half":
      return "2H";
    case "finished":
      return "FT";
    case "cancelled":
    case "canceled":
      return "CANC";
    case "postponed":
      return "PST";
    case "unresolved":
      return "TBD";
    case "aet":
      return "AET";
    case "extratime":
      return "ET";
    case "penalties":
      return "P";
    default:
      return typeof status === "string" ? status.trim() : "";
  }
}

function eventIdentifier(value: unknown): string | number | undefined {
  return asIdentifier(value);
}

function actualStartFromEvent(event: Record<string, unknown>): ActualStartEvidence | null {
  const registered = REGISTERED_ACTUAL_START_FIELDS.find((item) => item.source === "bsd" && item.field === "event.first_half_started_at");
  if (registered === undefined) return null;
  const extracted = registered.extract(event);
  if (extracted === null) return null;
  return {
    utc: extracted.utc,
    source: "bsd",
    event_id: extracted.event_id,
    field: registered.field,
    precision: extracted.precision,
    observed_at: new Date().toISOString(),
    payload_digest: createHash("sha256").update(JSON.stringify(event)).digest("hex"),
  };
}

function mapScorePeriod(value: unknown): ApiFootballScorePeriod {
  const record = asRecord(value);
  if (record === null) return { home: null, away: null };
  return {
    home: typeof record.home === "number" ? record.home : null,
    away: typeof record.away === "number" ? record.away : null,
  };
}

const DEFAULT_BSD_BASE_URL = "https://sports.bzzoiro.com/api/v2";
const MAX_PAGES = 100;
const EXCLUDED_KNOCKOUT_STAGES = new Set([
  "friendly",
  "friendlies",
  "club-friendlies",
  "exhibition",
]);

function normalizeStage(value: unknown): string {
  return typeof value === "string"
    ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    : "";
}

function stageAllowed(value: unknown, league: ProviderAdapterLeague): boolean {
  const stage = normalizeStage(value);
  const supported = findSupportedLeagueById(league.league_id);
  const knockoutCompetition = supported?.is_cup === true || league.league_id === "champions_league";
  return knockoutCompetition ? !EXCLUDED_KNOCKOUT_STAGES.has(stage) : stage === "regular-season";
}

function nextEventsUrl(value: string, baseUrl: string): string {
  const base = new URL(baseUrl.endsWith("/") ? `${baseUrl}events/` : `${baseUrl}/events/`);
  const url = new URL(value, base);
  if (url.origin !== base.origin) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=bsd field=next");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (!/(^|\/)events(?:\/\d+)?$/.test(path) || /(odds|bookmaker|bet|predict|market)/i.test(path)) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=bsd field=next");
  }
  return url.toString();
}

const KNOWN_RAW_STATUSES = new Set([
  "NS", "DELAYED", "LIVE", "1H", "HT", "2H", "FT", "CANC", "PST", "TBD", "AET", "ET", "P", "PEN",
]);

const MIN_BSD_SCORE = 0;
const MAX_BSD_SCORE = 99;

function isValidBsdScoreInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_BSD_SCORE && value <= MAX_BSD_SCORE;
}

function hasMalformedExtraTimeField(rawExtraTime: unknown, record: Record<string, unknown> | null): boolean {
  if (rawExtraTime === undefined || rawExtraTime === null) return false;
  if (record === null) return true;
  const hasHome = record.home !== undefined && record.home !== null;
  const hasAway = record.away !== undefined && record.away !== null;
  if (!hasHome && !hasAway) return false;
  return !isValidBsdScoreInt(record.home) || !isValidBsdScoreInt(record.away);
}

export type ScoreDiagnosticCategory = "missing_field" | "contradiction" | "unknown";

/** 严格区分「缺字段」与「字段矛盾」，供日志统计与积压分级复用。 */
export function classifyScoreDiagnosticReason(
  reason: ScoreDiagnosticReason | string | null | undefined,
): ScoreDiagnosticCategory {
  switch (reason) {
    case "missing_total":
    case "missing_extra_time":
      return "missing_field";
    case "inconsistent_periods":
    case "invalid_component":
    case "invalid_fulltime":
      return "contradiction";
    default:
      return "unknown";
  }
}

function resolveBsdRegularScore(input: {
  status: string;
  rawHome: unknown;
  rawAway: unknown;
  rawExtraTime: unknown;
  extraTimeScoreRecord: Record<string, unknown> | null;
}): {
  regularHome: number | null;
  regularAway: number | null;
  scoreDiagnostic: ScoreDiagnostic | undefined;
} {
  const { status, rawHome, rawAway, rawExtraTime, extraTimeScoreRecord } = input;
  if (status !== "FT" && status !== "AET" && status !== "PEN") {
    return {
      regularHome: typeof rawHome === "number" ? rawHome : null,
      regularAway: typeof rawAway === "number" ? rawAway : null,
      scoreDiagnostic: undefined,
    };
  }

  const rawStatus = KNOWN_RAW_STATUSES.has(status) ? status : "unknown";
  const fail = (reason: ScoreDiagnosticReason) => ({
    regularHome: null,
    regularAway: null,
    scoreDiagnostic: { score_reason: reason, raw_status: rawStatus },
  });

  // 1. Missing total score
  if (rawHome == null || rawAway == null) {
    return fail("missing_total");
  }
  // 2. Type & bounds (0..99 integer) on total score before any subtraction
  if (!isValidBsdScoreInt(rawHome) || !isValidBsdScoreInt(rawAway)) {
    return fail("invalid_component");
  }
  // Regular FT only depends on total score
  if (status === "FT") {
    return {
      regularHome: rawHome,
      regularAway: rawAway,
      scoreDiagnostic: undefined,
    };
  }

  // 3. AET/PEN: validate extra-time score before any subtraction
  if (rawExtraTime == null) {
    return fail("missing_extra_time");
  }
  if (extraTimeScoreRecord === null) {
    return fail("invalid_component");
  }
  if (extraTimeScoreRecord.home == null && extraTimeScoreRecord.away == null) {
    return fail("missing_extra_time");
  }
  if (extraTimeScoreRecord.home == null || extraTimeScoreRecord.away == null) {
    return fail("invalid_component");
  }
  if (!isValidBsdScoreInt(extraTimeScoreRecord.home) || !isValidBsdScoreInt(extraTimeScoreRecord.away)) {
    return fail("invalid_component");
  }

  // 4. Period relation: extra-time goals cannot exceed total goals
  const extraHome = extraTimeScoreRecord.home;
  const extraAway = extraTimeScoreRecord.away;
  if (rawHome < extraHome || rawAway < extraAway) {
    return fail("inconsistent_periods");
  }

  // 5. Difference check
  const regularHome = rawHome - extraHome;
  const regularAway = rawAway - extraAway;
  if (!isValidBsdScoreInt(regularHome) || !isValidBsdScoreInt(regularAway)) {
    return fail("invalid_fulltime");
  }

  return {
    regularHome,
    regularAway,
    scoreDiagnostic: undefined,
  };
}

function mapEvent(value: unknown, league: ProviderAdapterLeague): ApiFootballFixture {
  const event = asRecord(value);
  if (event === null) return {} as ApiFootballFixture;
  const kickoff = asText(event.event_date) ?? "";
  const homeName = asText(event.home_team);
  const awayName = asText(event.away_team);
  const dateSeason = asIdentifier(event.season) ?? league.season_ref;
  const period = normalizeBsdPeriod(event.period);
  const rawStatusLower = String(event.status ?? "").trim().toLowerCase();
  const penaltyShootout = asRecord(event.penalty_shootout);
  const hasPenaltyShootout = penaltyShootout !== null
    && typeof penaltyShootout.home === "number"
    && typeof penaltyShootout.away === "number";
  const extraTimeScoreRecord = asRecord(event.extra_time_score);
  const hasExtraTimeScore = extraTimeScoreRecord !== null
    && typeof extraTimeScoreRecord.home === "number"
    && typeof extraTimeScoreRecord.away === "number";
  const malformedExtraTime = hasMalformedExtraTimeField(event.extra_time_score, extraTimeScoreRecord);

  let status: string;
  if (rawStatusLower === "finished") {
    if (hasPenaltyShootout || period === "PEN") {
      status = "PEN";
    } else if (period === "ET" || hasExtraTimeScore || malformedExtraTime) {
      status = "AET";
    } else {
      status = mapStatus(event.status);
    }
  } else if (rawStatusLower === "live" || rawStatusLower === "inprogress") {
    if (period === "PEN" || hasPenaltyShootout) {
      status = "P";
    } else if (
      period === "ET" ||
      period === "ET_HT" ||
      hasExtraTimeScore
    ) {
      status = "ET";
    } else {
      status = mapStatus(event.status);
    }
  } else {
    status = mapStatus(event.status);
  }

  const injuryTime = typeof event.injury_time === "number"
    ? event.injury_time
    : typeof event.injuryTime === "number"
      ? event.injuryTime
      : null;
  // BSD 在 AET/PEN 终局返回的 home_score/away_score 是 120 分钟总分，
  // extra_time_score 才是加时阶段净进球。这里在任何减法前严格校验 0..99 整数，
  // 没有 extra_time_score 或数据非法/畸形时双边置 null 并记录诊断原因。
  const { regularHome, regularAway, scoreDiagnostic } = resolveBsdRegularScore({
    status,
    rawHome: event.home_score,
    rawAway: event.away_score,
    rawExtraTime: event.extra_time_score,
    extraTimeScoreRecord,
  });
  const livePhase = deriveBsdLivePhase({
    status: String(event.status ?? ""),
    period: typeof event.period === "string" ? event.period : null,
    current_minute: typeof event.current_minute === "number" ? event.current_minute : null,
    injury_time: injuryTime,
    has_penalty_shootout: hasPenaltyShootout,
    has_extra_time_score: hasExtraTimeScore,
  });
  return {
    provider: "bsd",
    fixture: {
      id: eventIdentifier(event.id) ?? "",
      date: kickoff,
      timestamp: Number.isFinite(Date.parse(kickoff)) ? Math.floor(Date.parse(kickoff) / 1000) : 0,
      status: { short: status },
      round_stage: asText(event.stage) ?? null,
    },
    league: {
      id: asIdentifier(event.league_id) ?? league.source_league_ref,
      ...(asText(event.league_name) ? { name: asText(event.league_name)! } : {}),
      season: dateSeason,
      round: typeof event.round_number === "number"
        ? String(event.round_number).padStart(2, "0")
        : asText(event.round) ?? asText(event.stage) ?? "",
    },
    teams: {
      home: { id: asIdentifier(event.home_team_id) ?? "", ...(homeName ? { name: homeName } : {}) },
      away: { id: asIdentifier(event.away_team_id) ?? "", ...(awayName ? { name: awayName } : {}) },
    },
    score: {
      fulltime: {
        home: regularHome,
        away: regularAway,
      },
      halftime: { home: null, away: null },
      extratime: mapScorePeriod(event.extra_time_score),
      penalty: mapScorePeriod(event.penalty_shootout),
    },
    live_phase: livePhase.live_phase,
    display_minute: livePhase.display_minute,
    stoppage_time: livePhase.stoppage_time,
    actual_start: actualStartFromEvent(event),
    ...(scoreDiagnostic === undefined ? {} : { score_diagnostic: scoreDiagnostic }),
  };
}

function mapTeamsFromFixtures(fixtures: readonly ApiFootballFixture[]): ApiFootballTeam[] {
  const teams = new Map<string, ApiFootballTeam>();
  for (const fixture of fixtures) {
    for (const side of [fixture.teams?.home, fixture.teams?.away]) {
      const id = asIdentifier(side?.id);
      const name = asText(side?.name);
      if (id !== undefined && name !== undefined) teams.set(String(id), {
        provider: fixture.provider ?? "bsd",
        team: { id, name },
      });
    }
  }
  return [...teams.values()];
}

function seasonUtcBounds(league: ProviderAdapterLeague): { from: string; to: string } {
  const years = (league.target_season_id ?? "")
    .split("_")
    .map((part) => part.trim())
    .filter((part) => /^\d{4}$/.test(part));
  const trimmedRef = league.season_ref.trim();
  const start = years[0] ?? (/^\d{4}$/.test(trimmedRef) ? trimmedRef : null);
  if (start === null) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=bsd field=season_ref");
  }
  // 跨年赛季必须按 7 月-次年 6 月查询，否则会把上赛季春季淘汰赛（含决赛）
  // 混进本赛季并错误贴上当前 season 标签。
  const seasonId = years.length >= 2 ? `${years[0]}_${years[1]}` : start;
  const bounds = seasonBounds(seasonId);
  if (bounds === null) {
    throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=bsd field=season_ref");
  }
  const lastDay = new Date(bounds.end.getTime() - 86_400_000);
  return {
    from: bounds.start.toISOString().slice(0, 10),
    to: lastDay.toISOString().slice(0, 10),
  };
}

export class BsdAdapter implements ProviderAdapter {
  readonly sourceId = "bsd" as const;
  readonly provider = "bsd" as const;

  constructor(
    private readonly http: ProviderHttpClient,
    private readonly log?: (entry: Record<string, unknown>) => void,
    private readonly baseUrl: string = DEFAULT_BSD_BASE_URL,
  ) {}

  async fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    const { from, to } = seasonUtcBounds(league);
    return this.fetchFixturesByDateRange(league, from, to, options);
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const all: ApiFootballFixture[] = [];
    const visitedCursors = new Set<string>();
    let offset = 0;
    let next: string | null = null;
    let pageCount = 0;
    do {
      if (pageCount >= MAX_PAGES) {
        throw new ProviderDataError("DIAG_PROVIDER_PAGINATION source_id=bsd reason=max_pages");
      }
      const nextUrl = next === null ? null : nextEventsUrl(next, this.baseUrl);
      if (nextUrl !== null) {
        if (visitedCursors.has(nextUrl)) {
          throw new ProviderDataError("DIAG_PROVIDER_PAGINATION source_id=bsd reason=cursor_loop");
        }
        visitedCursors.add(nextUrl);
      }
      pageCount += 1;
      await options?.beforeRequest?.();
      const path = nextUrl === null ? "events/" : nextUrl;
      const query = nextUrl ? {} : {
        league_id: league.source_league_ref,
        date_from: dateFrom,
        date_to: dateTo,
        limit: "200",
        offset: String(offset),
      };
      const payload = options?.disableTransientRetry === true
        ? await this.http.getJson(path, query, { disableTransientRetry: true })
        : await this.http.getJson(path, query);
      const response = asRecord(payload);
      if (response === null || !Array.isArray(response.results)) {
        throw new ProviderDataError("DIAG_PROVIDER_FORMAT source_id=bsd field=results");
      }
      for (const rawEvent of asArray(response.results)) {
        const event = asRecord(rawEvent);
        if (!stageAllowed(event?.stage, league)) {
          this.log?.({ event: "provider_fixture_ignored", source_id: "bsd", reason: "non_regular_stage", stage: event?.stage ?? null });
          continue;
        }
        all.push(mapEvent(rawEvent, league));
      }
      next = typeof response.next === "string" && response.next.length > 0 ? response.next : null;
      offset += asArray(response.results).length;
    } while (next !== null);
    return all;
  }

  async fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]> {
    return mapTeamsFromFixtures(await this.fetchSeasonFixtures(league, options));
  }

  /**
   * 单场直查：GET events/{eventId}/。
   * 404 或空响应返回 null；实测该接口约 250ms，适合 8 秒同步预算。
   */
  async fetchFixtureById(
    eventId: string,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
  ): Promise<ApiFootballFixture | null> {
    const path = `events/${encodeURIComponent(eventId)}/`;
    let response: unknown;
    try {
      await options?.beforeRequest?.();
      response = options?.disableTransientRetry === true
        ? await this.http.getJson(path, {}, { disableTransientRetry: true })
        : await this.http.getJson(path, {});
    } catch (error) {
      if (error instanceof ProviderHttpError && error.status === 404) return null;
      throw error;
    }
    const event = extractSingleEvent(response);
    return event === null ? null : mapEvent(event, league);
  }
}

function extractSingleEvent(value: unknown): Record<string, unknown> | null {
  const record = asRecord(value);
  if (record === null) return null;
  const nested = asRecord(record.event);
  if (nested !== null) return isEmptyEvent(nested) ? null : nested;
  const results = record.results;
  if (Array.isArray(results)) {
    const first = asRecord(results[0]);
    return first === null || isEmptyEvent(first) ? null : first;
  }
  return isEmptyEvent(record) ? null : record;
}

function isEmptyEvent(event: Record<string, unknown>): boolean {
  return asIdentifier(event.id) === undefined && asText(event.event_date) === undefined;
}
