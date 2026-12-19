/**
 * Fixture normalize mapper（阶段 3，规范 31.2-31.5）。
 *
 * 把原始 API-Football fixture 归一化为可信领域结构；任何关键字段缺失、
 * 状态异常（未知/BT）或正式比分非法时 fail-closed：
 * - 不产出可用 kickoff / 状态 / 比分（调用方不得更新数据库可信值）；
 * - 返回相应 blocking 或数据异常 anomaly。
 */
import { AnomalyType, type MatchLivePhase } from "../domain/enums.js";
import {
  activeLeagueSeason,
  activeLeagueSeasonBounds,
  findSupportedLeagueByProviderId,
  leagueSeasonBounds,
  seasonStartYear,
  seasonBounds,
  type ProviderLeagueRefs,
} from "../domain/config.js";
import { deriveMatchStage, type MatchStage } from "../domain/match-stage.js";
import { parseKickoff, KICKOFF_TOLERANCE_MS } from "./kickoff.js";
import { mapProviderStatus, type ProviderFixtureStatus } from "./status.js";
import type { ApiFootballFixture } from "./types.js";

export interface MapperAnomaly {
  type: AnomalyType;
  blocking: boolean;
  details: Record<string, unknown>;
}

export interface NormalizedFixture {
  provider?: "api_football" | "football_data" | "bsd" | "5dollar" | "openfoot" | "sportapi";
  providerMatchId: string;
  leagueProviderId: string;
  season: string | null;
  round: string | null;
  stage?: MatchStage | null;
  roundId?: string | null;
  homeTeamProviderId: string;
  homeTeamName?: string | null;
  awayTeamProviderId: string;
  awayTeamName?: string | null;
  kickoffAt: Date | null;
  kickoffConfirmed: boolean;
  kickoffDeltaMs: number | null;
  status: ProviderFixtureStatus;
  /** 仅 rawStatus 为 FT/AET/PEN 且 fulltime 合法整数 0..99 时非 null（31.4）。 */
  fulltime: { home: number; away: number } | null;
  /** 直播中的当前比分；仅 status.kind === live 且上游 fulltime 为合法整数时非 null。 */
  liveScore?: { home: number; away: number } | null;
  rawStatus: string | null;
  livePhase?: MatchLivePhase | null;
  displayMinute?: number | null;
  stoppageTime?: number | null;
  extraScore?: { home: number | null; away: number | null } | null;
  penaltyScore?: { home: number | null; away: number | null } | null;
  actualStartEvidence?: import("./types.js").ActualStartEvidence | null;
}

export interface NormalizeFixtureResult {
  fixture: NormalizedFixture;
  anomalies: MapperAnomaly[];
  entityFailed: boolean;
}

export const FINAL_SCORE_MIN = 0;
export const FINAL_SCORE_MAX = 99;

export function tryParseProviderRoundId(
  round: string | null,
  roundMax: number,
): string | null {
  if (typeof round !== "string") {
    return null;
  }
  const match = /(\d{1,2})$/.exec(round.trim());
  if (match === null) {
    return null;
  }
  const number = Number(match[1]);
  if (!Number.isInteger(number) || number < 1 || number > roundMax) {
    return null;
  }
  return String(number).padStart(2, "0");
}

function cupRoundId(round: string): string | null {
  const trimmed = round.trim();
  if (/^\d{1,2}$/.test(trimmed)) {
    return trimmed.padStart(2, "0");
  }
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : null;
}

export function resolveProviderRoundId(
  league: { is_cup: boolean; league_id: string; round_max: number },
  round: string,
): string | null {
  return league.is_cup === true || league.league_id === "champions_league"
    ? cupRoundId(round)
    : tryParseProviderRoundId(round, league.round_max);
}

function isIntegerScore(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isValidFinalScore(home: unknown, away: unknown): boolean {
  return (
    isIntegerScore(home) &&
    isIntegerScore(away) &&
    home >= FINAL_SCORE_MIN &&
    home <= FINAL_SCORE_MAX &&
    away >= FINAL_SCORE_MIN &&
    away <= FINAL_SCORE_MAX
  );
}

function dataInvalid(details: Record<string, unknown>): MapperAnomaly {
  return { type: AnomalyType.ProviderDataInvalid, blocking: false, details };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readScorePeriod(
  value: unknown,
): { home: number | null; away: number | null } | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    home: typeof value.home === "number" ? value.home : null,
    away: typeof value.away === "number" ? value.away : null,
  };
}

function emptyFixture(): NormalizedFixture {
  return {
    providerMatchId: "",
    provider: "api_football",
    leagueProviderId: "",
    season: null,
    round: null,
    stage: null,
    roundId: null,
    homeTeamProviderId: "",
    homeTeamName: null,
    awayTeamProviderId: "",
    awayTeamName: null,
    kickoffAt: null,
    kickoffConfirmed: false,
    kickoffDeltaMs: null,
    status: { kind: "missing" },
    fulltime: null,
    rawStatus: null,
    livePhase: null,
    displayMinute: null,
    stoppageTime: null,
    extraScore: null,
    penaltyScore: null,
  };
}

// 显式目标赛季要求起始年相同；来源提供跨年结束年时也必须一致。
function matchesExplicitTargetSeason(season: string, seasonId: string, actualYear: number | null, expectedYear: number | null): boolean {
  const explicitSeason = /^(\d{4})[\/_](\d{2}|\d{4})$/.exec(season);
  const targetEnd = seasonId.match(/^\d{4}_(\d{4})$/)?.[1];
  const endMatches = explicitSeason === null || (targetEnd !== undefined &&
    (explicitSeason[2] === targetEnd || explicitSeason[2] === targetEnd.slice(-2)));
  return Number(explicitSeason?.[1] ?? actualYear) === expectedYear && endMatches;
}

// 日历口径有当前时间时允许起始年相差一年；否则严格比较静态配置。
function matchesCalendricSeason(season: string, expectedSeasonRef: string | null, actualYear: number | null, expectedYear: number | null, now?: Date): boolean {
  return now === undefined
    ? season === expectedSeasonRef
    : actualYear !== null && expectedYear !== null
      ? Math.abs(actualYear - expectedYear) <= 1
      : season === expectedSeasonRef;
}

function deriveLiveDisplay(
  kind: ProviderFixtureStatus["kind"],
  short: string | null,
  elapsed: number | null,
  isKnockout: boolean,
): { live_phase: MatchLivePhase | null; display_minute: number | null; stoppage_time: number | null } {
  if (kind !== "live") return { live_phase: null, display_minute: null, stoppage_time: null };
  const upper = (short ?? "").toUpperCase();
  const minute = typeof elapsed === "number" && Number.isFinite(elapsed) ? elapsed : null;
  if (upper === "HT") return { live_phase: "halftime", display_minute: null, stoppage_time: null };
  if (upper === "P") return { live_phase: "penalties", display_minute: minute, stoppage_time: null };
  if (upper === "1H") {
    if (minute !== null && minute > 45) {
      return { live_phase: "first_half_stoppage", display_minute: 45, stoppage_time: minute - 45 };
    }
    return { live_phase: "first_half", display_minute: minute, stoppage_time: null };
  }
  if (upper === "2H") {
    if (minute !== null && minute > 90) {
      return { live_phase: "second_half_stoppage", display_minute: 90, stoppage_time: minute - 90 };
    }
    return { live_phase: "second_half", display_minute: minute, stoppage_time: null };
  }
  if (upper === "ET") {
    return {
      live_phase: minute !== null && minute > 105 ? "et_second_half" : "et_first_half",
      display_minute: minute,
      stoppage_time: null,
    };
  }
  if (minute === null) return { live_phase: null, display_minute: null, stoppage_time: null };
  if (minute <= 45) return { live_phase: "first_half", display_minute: minute, stoppage_time: null };
  if (minute <= 90) return { live_phase: "second_half", display_minute: minute, stoppage_time: null };
  // 非淘汰赛的 90+ 分钟一律是下半场补时（5dollar 联赛直播会返回 91~95）。
  // 淘汰赛保留加时分支，兼容上游未来用 5dollar 覆盖杯赛加时。
  if (!isKnockout) {
    return { live_phase: "second_half_stoppage", display_minute: 90, stoppage_time: minute - 90 };
  }
  return {
    live_phase: minute <= 105 ? "et_first_half" : "et_second_half",
    display_minute: minute,
    stoppage_time: null,
  };
}

export function normalizeFixture(
  raw: ApiFootballFixture,
  providerLeagueRefs?: ProviderLeagueRefs,
  now?: Date,
  seasonId?: string,
): NormalizeFixtureResult {
  if (!isRecord(raw) || !isRecord(raw.fixture)) {
    return {
      fixture: emptyFixture(),
      anomalies: [dataInvalid({ field: "fixture" })],
      entityFailed: true,
    };
  }

  const anomalies: MapperAnomaly[] = [];
  let entityFailed = false;
  const provider = raw.provider ?? "api_football";

  const providerMatchId =
    typeof raw.fixture.id === "number" || typeof raw.fixture.id === "string"
      ? String(raw.fixture.id)
      : "";
  if (providerMatchId.length === 0) {
    anomalies.push(dataInvalid({ field: "fixture.id" }));
    entityFailed = true;
  }

  const homeTeamId = raw.teams?.home?.id;
  const awayTeamId = raw.teams?.away?.id;
  const homeTeamName = typeof raw.teams?.home?.name === "string" ? raw.teams.home.name : null;
  const awayTeamName = typeof raw.teams?.away?.name === "string" ? raw.teams.away.name : null;
  const homeTeamProviderId =
    typeof homeTeamId === "number" || typeof homeTeamId === "string" ? String(homeTeamId) : "";
  const awayTeamProviderId =
    typeof awayTeamId === "number" || typeof awayTeamId === "string" ? String(awayTeamId) : "";
  if (homeTeamProviderId.length === 0 || awayTeamProviderId.length === 0) {
    anomalies.push(
      dataInvalid({ field: "teams", home: homeTeamProviderId, away: awayTeamProviderId }),
    );
    entityFailed = true;
  }

  const leagueId = raw.league?.id;
  const leagueProviderId =
    typeof leagueId === "string" && leagueId.length > 0
      ? leagueId
      : typeof leagueId === "number" && Number.isInteger(leagueId) && leagueId > 0
        ? String(leagueId)
        : "";
  const registeredLeague =
    leagueProviderId.length === 0
      ? undefined
      : findSupportedLeagueByProviderId(leagueProviderId, provider, providerLeagueRefs);
  if (leagueProviderId.length === 0) {
    anomalies.push(dataInvalid({ field: "league.id" }));
    entityFailed = true;
  } else if (registeredLeague === undefined) {
    anomalies.push(
      dataInvalid({
        field: "league.id",
        actual: leagueProviderId,
      }),
    );
    entityFailed = true;
  }

  const seasonValue = seasonId !== undefined && raw.season_inferred === true ? undefined : raw.league?.season;
  const season =
    typeof seasonValue === "string" && seasonValue.length > 0
      ? seasonValue
      : typeof seasonValue === "number" && Number.isInteger(seasonValue)
        ? String(seasonValue)
        : null;
  const expectedSeasonRef = seasonId !== undefined ? String(seasonStartYear(seasonId) ?? seasonId) : registeredLeague === undefined
    ? null
    : now === undefined
      ? registeredLeague.source_season_ref
      : activeLeagueSeason(registeredLeague, now).source_season_ref;
  const actualYear = season === null ? null : seasonStartYear(season);
  const expectedYear = expectedSeasonRef === null ? null : seasonStartYear(expectedSeasonRef);
  const matchesExpectedSeason = season !== null && (seasonId !== undefined
    ? matchesExplicitTargetSeason(season, seasonId, actualYear, expectedYear)
    : matchesCalendricSeason(season, expectedSeasonRef, actualYear, expectedYear, now));
  if (season === null && seasonId === undefined) {
    anomalies.push(dataInvalid({ field: "league.season" }));
    entityFailed = true;
  } else if (season !== null && registeredLeague !== undefined && !matchesExpectedSeason) {
    anomalies.push(
      dataInvalid({
        field: "league.season",
        expected: expectedSeasonRef,
        actual: season,
      }),
    );
    entityFailed = true;
  }

  const round =
    (typeof raw.league?.round === "string" || typeof raw.league?.round === "number") && String(raw.league.round).length > 0
      ? String(raw.league.round)
      : null;
  const roundStage = typeof raw.fixture.round_stage === "string" && raw.fixture.round_stage.trim().length > 0
    ? raw.fixture.round_stage
    : round;
  const stage = deriveMatchStage(roundStage);
  let roundId: string | null = null;
  const hasScheduleAuthority = provider === "api_football" || provider === "football_data" || provider === "bsd";
  if (round === null && hasScheduleAuthority) {
    anomalies.push(dataInvalid({ field: "league.round" }));
    entityFailed = true;
  } else if (round !== null && registeredLeague !== undefined) {
    roundId = resolveProviderRoundId(registeredLeague, round);
    if (roundId === null && hasScheduleAuthority) {
      anomalies.push(
        dataInvalid({
          field: "league.round",
          actual: round,
          round_max: registeredLeague.round_max,
        }),
      );
      entityFailed = true;
    }
  }

  const rawStatus = raw.fixture.status?.short;
  const status = mapProviderStatus(rawStatus);
  const elapsedRaw = raw.fixture.status?.elapsed;
  const derivedDisplay = deriveLiveDisplay(
    status.kind,
    typeof rawStatus === "string" ? rawStatus : null,
    typeof elapsedRaw === "number" && Number.isFinite(elapsedRaw) ? elapsedRaw : null,
    registeredLeague?.is_cup === true || registeredLeague?.league_id === "champions_league",
  );

  const kickoff = parseKickoff(
    raw.fixture.timestamp,
    raw.fixture.date,
    KICKOFF_TOLERANCE_MS,
  );

  if (kickoff.missing) {
    anomalies.push(
      dataInvalid({ field: "kickoff", missing: true }),
    );
    entityFailed = true;
  } else if (kickoff.invalid) {
    anomalies.push(
      dataInvalid({ field: "kickoff", invalid: true }),
    );
    entityFailed = true;
  } else if (kickoff.mismatch) {
    anomalies.push(
      dataInvalid({
        field: "kickoff",
        mismatch: true,
        deltaMs: kickoff.deltaMs,
      }),
    );
    entityFailed = true;
  }

  if (provider === "5dollar" && registeredLeague !== undefined && kickoff.kickoffAt !== null) {
    const bounds = seasonId !== undefined ? seasonBounds(seasonId) : now === undefined
      ? leagueSeasonBounds(registeredLeague)
      : activeLeagueSeasonBounds(registeredLeague, now);
    const bufferMs = 180 * 86_400_000;
    if (bounds !== null && (
      kickoff.kickoffAt.getTime() < bounds.start.getTime() - bufferMs ||
      kickoff.kickoffAt.getTime() > bounds.end.getTime() + bufferMs
    )) {
      anomalies.push(dataInvalid({
        field: "league.season.out_of_buffer",
        expected: expectedSeasonRef,
        actual: season,
        kickoff_at: kickoff.kickoffAt.toISOString(),
      }));
    }
  }

  let fulltime: { home: number; away: number } | null = null;
  if (status.kind === "unexpected") {
    anomalies.push({
      type: AnomalyType.UnexpectedProviderStatus,
      blocking: true,
      details: { status: rawStatus },
    });
    entityFailed = true;
  } else if (
    status.kind === "finished" &&
    (rawStatus === "FT" || rawStatus === "AET" || rawStatus === "PEN")
  ) {
    const fulltimeHome = raw.score?.fulltime?.home;
    const fulltimeAway = raw.score?.fulltime?.away;
    if (isValidFinalScore(fulltimeHome, fulltimeAway)) {
      fulltime = { home: fulltimeHome as number, away: fulltimeAway as number };
    } else {
      const diag = raw.score_diagnostic;
      const inferredReason = diag?.score_reason
        ?? (fulltimeHome == null || fulltimeAway == null ? "missing_total" : "invalid_fulltime");
      const diagStatus = diag?.raw_status
        ?? (rawStatus === "FT" || rawStatus === "AET" || rawStatus === "PEN" ? rawStatus : "unknown");
      anomalies.push({
        type: AnomalyType.InvalidFinalScore,
        blocking: true,
        details: {
          fulltimeHome: fulltimeHome ?? null,
          fulltimeAway: fulltimeAway ?? null,
          score_reason: inferredReason,
          raw_status: diagStatus,
        },
      });
      entityFailed = true;
    }
  }

  let liveScore: { home: number; away: number } | null = null;
  if (status.kind === "live") {
    const liveHome = raw.score?.fulltime?.home;
    const liveAway = raw.score?.fulltime?.away;
    if (isValidFinalScore(liveHome, liveAway)) {
      liveScore = { home: liveHome as number, away: liveAway as number };
    }
  }

  if (status.kind === "missing") {
    anomalies.push(dataInvalid({ field: "status" }));
    entityFailed = true;
  }

  const kickoffConfirmed =
    status.kind === "scheduled" ? status.kickoffConfirmed : true;

  return {
    fixture: {
      provider,
      providerMatchId,
      leagueProviderId,
      season,
      round,
      stage,
      roundId,
      homeTeamProviderId,
      homeTeamName,
      awayTeamProviderId,
      awayTeamName,
      kickoffAt: kickoff.kickoffAt,
      kickoffConfirmed,
      kickoffDeltaMs: kickoff.deltaMs,
      status,
      fulltime,
      liveScore,
      rawStatus: typeof rawStatus === "string" ? rawStatus : null,
      livePhase: typeof raw.live_phase === "string" ? raw.live_phase : derivedDisplay.live_phase,
      displayMinute:
        typeof raw.display_minute === "number" && Number.isFinite(raw.display_minute)
          ? raw.display_minute
          : derivedDisplay.display_minute,
      stoppageTime:
        typeof raw.stoppage_time === "number" && Number.isFinite(raw.stoppage_time)
          ? raw.stoppage_time
          : derivedDisplay.stoppage_time,
      extraScore: readScorePeriod(raw.score?.extratime),
      penaltyScore: readScorePeriod(raw.score?.penalty),
      actualStartEvidence: raw.actual_start ?? null,
    },
    anomalies,
    entityFailed,
  };
}
