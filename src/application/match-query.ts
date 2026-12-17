import { createHmac, timingSafeEqual } from "node:crypto";
import {
  FIXED_CONFIG_V1,
  SUPPORTED_LEAGUES,
  childCupLeagueIds,
  findSupportedLeagueById,
  isSupportedLeagueId,
  windowSeasonIds,
} from "../domain/config.js";
import { fetchByIds, resolveLatestMatchView } from "./match-identity.js";
import { resolveDisplayMinute } from "./live-minute.js";
import { MatchStatus, SettlementStatus, UserStatus, type MatchStatus as MatchStatusValue } from "../domain/enums.js";
import {
  canSubmitPrediction,
  predictRejectReason,
  type PredictRejectReason,
} from "../domain/prediction-policy.js";
import { internalError, notFoundError, validationError } from "../domain/errors.js";
import { getCupTierFilterConfig, isCupMatchEligibleByTier } from "../domain/cup-tier-policy.js";
import { isValidUuid } from "../domain/ids.js";
import { addMinutes } from "../domain/time.js";
import { computeFreshness, type FreshnessThresholds } from "../domain/freshness.js";
import type { Match, Prediction, Team, User } from "../domain/types.js";
import type { AppRepository, MatchRepository, TeamRepository } from "../infrastructure/repositories.js";

const MAX_QUERY_RANGE_MS = 90 * 24 * 60 * 60 * 1000;
const CURSOR_VERSION = 1 as const;

export interface MatchListQuery {
  from: Date | null;
  to: Date | null;
  status: MatchStatusValue | null;
  league_id?: string | null;
  limit: number;
  cursor: string | null;
  server_now: Date;
  authenticated_user_id: string | null | undefined;
}

export type CanPredictReason = PredictRejectReason;

export type PublicSettlementStatus =
  | "not_ready"
  | "waiting"
  | "settling"
  | "settled"
  | "correcting"
  | "voided";

export interface MatchListItem {
  match_id: string;
  league_id: string;
  season_id: string;
  round_id: string;
  round_name: string | null;
  stage: Match["stage"] | null;
  home_team: {
    team_id: string;
    name: string;
    name_zh: string | null;
    logo_url: string | null;
  };
  away_team: {
    team_id: string;
    name: string;
    name_zh: string | null;
    logo_url: string | null;
  };
  kickoff_at: string;
  prediction_deadline_at: string | null;
  prediction_closed_at: string | null;
  match_status: MatchStatusValue;
  regular_home_score: number | null;
  regular_away_score: number | null;
  live_home_score: number | null;
  live_away_score: number | null;
  live_score_updated_at: string | null;
  competition_name: string;
  is_cup: boolean;
  live_phase: Match["live_phase"] | null;
  display_minute: number | null;
  stoppage_time: number | null;
  extra_home_score: number | null;
  extra_away_score: number | null;
  penalty_home_score: number | null;
  penalty_away_score: number | null;
  can_predict: boolean;
  can_predict_reason: CanPredictReason | null;
  settlement_status: PublicSettlementStatus;
  my_prediction: MyMatchPrediction | null;
  is_prediction_closed: boolean;
  last_valid_observed_at: string | null;
  freshness: string;
  freshness_thresholds_s: [number, number, number];
  freshness_since: string | null;
  server_now: string;
}

export interface MatchListResult {
  items: MatchListItem[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface MyMatchPrediction {
  prediction_id: string;
  pred_home_score: number;
  pred_away_score: number;
  derived_result: Prediction["derived_result"];
  submitted_at: string;
  match_score: Prediction["match_score"];
  wdl_hit: Prediction["wdl_hit"];
  exact_hit: Prediction["exact_hit"];
  eligibility: "valid" | "cancelled_early_start";
  cancelled_at: string | null;
}

export type MatchDetailResult = MatchListItem;

interface MatchCursorPayload {
  version: 1;
  from: string;
  to: string;
  status: MatchStatusValue | null;
  league_id: string | null;
  kickoff_at: string;
  match_id: string;
  sort_tier?: number;
}

function requireTeams(repo: Pick<AppRepository, "teams">): TeamRepository {
  if (repo.teams === undefined) {
    throw internalError("matches query 缺少 teams repository");
  }
  return repo.teams;
}

function requireMatches(repo: Pick<AppRepository, "matches">): MatchRepository {
  return repo.matches;
}

function assertDate(value: Date, field: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw validationError(`${field} 必须是有效时间`, { field });
  }
}

function assertQuery(input: MatchListQuery): void {
  assertDate(input.server_now, "server_now");
  for (const [field, value] of [["from", input.from], ["to", input.to]] as const) {
    if (value !== null) {
      assertDate(value, field);
    }
  }
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > FIXED_CONFIG_V1.API_MAX_LIMIT ||
    (input.status !== null && !Object.values(MatchStatus).includes(input.status)) ||
    (input.league_id != null && !isSupportedLeagueId(input.league_id))
  ) {
    throw validationError("比赛查询参数无效");
  }
}

function isCursorShape(value: unknown): value is string {
  return typeof value === "string" && value.length > 2 && value.split(".").length === 2;
}

function parseCursorDate(value: unknown, field: string): Date {
  if (typeof value !== "string") {
    throw validationError("cursor 内容无效", { field: "cursor" });
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw validationError("cursor 内容无效", { field: "cursor" });
  }
  return date;
}

function parseCursorPayload(value: unknown): MatchCursorPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw validationError("cursor 内容无效", { field: "cursor" });
  }
  const payload = value as Record<string, unknown>;
  const status = payload.status;
  const leagueId = payload.league_id;
  const sortTier = payload.sort_tier;
  if (
    payload.version !== CURSOR_VERSION ||
    (status !== null && !Object.values(MatchStatus).includes(status as MatchStatusValue)) ||
    (leagueId !== null && (typeof leagueId !== "string" || !isSupportedLeagueId(leagueId))) ||
    typeof payload.match_id !== "string" ||
    !isValidUuid(payload.match_id) ||
    typeof payload.kickoff_at !== "string" ||
    (sortTier !== undefined &&
      (typeof sortTier !== "number" || !Number.isInteger(sortTier) || sortTier < 0 || sortTier > 2))
  ) {
    throw validationError("cursor 内容无效", { field: "cursor" });
  }
  const from = parseCursorDate(payload.from, "from");
  const to = parseCursorDate(payload.to, "to");
  const kickoffAt = parseCursorDate(payload.kickoff_at, "kickoff_at");
  if (from.getTime() >= to.getTime()) {
    throw validationError("cursor 内容无效", { field: "cursor" });
  }
  return {
    version: CURSOR_VERSION,
    from: from.toISOString(),
    to: to.toISOString(),
    status: status as MatchStatusValue | null,
    league_id: leagueId as string | null,
    kickoff_at: kickoffAt.toISOString(),
    match_id: payload.match_id,
    ...(sortTier !== undefined ? { sort_tier: sortTier } : {}),
  };
}

export class MatchCursorCodec {
  constructor(private readonly secret: string) {
    if (secret.length === 0) {
      throw new Error("match cursor secret must not be empty");
    }
  }

  encode(position: Omit<MatchCursorPayload, "version">): string {
    const payload: MatchCursorPayload = {
      version: CURSOR_VERSION,
      from: position.from,
      to: position.to,
      status: position.status,
      league_id: position.league_id,
      kickoff_at: position.kickoff_at,
      match_id: position.match_id,
      ...(position.sort_tier !== undefined ? { sort_tier: position.sort_tier } : {}),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signature = createHmac("sha256", this.secret).update(encoded).digest("base64url");
    return `${encoded}.${signature}`;
  }

  decode(cursor: string): MatchCursorPayload {
    if (!isCursorShape(cursor)) {
      throw validationError("cursor 格式无效", { field: "cursor" });
    }
    const [encoded, signature] = cursor.split(".") as [string, string];
    const expected = createHmac("sha256", this.secret).update(encoded).digest("base64url");
    const providedBytes = Buffer.from(signature, "utf8");
    const expectedBytes = Buffer.from(expected, "utf8");
    if (
      providedBytes.length !== expectedBytes.length ||
      !timingSafeEqual(providedBytes, expectedBytes)
    ) {
      throw validationError("cursor 签名无效", { field: "cursor" });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
      throw validationError("cursor 内容无效", { field: "cursor" });
    }
    return parseCursorPayload(parsed);
  }
}

function resolveWindow(
  input: MatchListQuery,
  cursor: MatchCursorPayload | null,
): { from: Date; to: Date; status: MatchStatusValue | null; league_id: string | null } {
  const cursorFrom = cursor === null ? null : new Date(cursor.from);
  const cursorTo = cursor === null ? null : new Date(cursor.to);
  const from = input.from ?? cursorFrom ?? addMinutes(input.server_now, -24 * 60);
  const to = input.to ?? cursorTo ?? addMinutes(input.server_now, 30 * 24 * 60);
  const status = input.status ?? cursor?.status ?? null;
  const leagueId = input.league_id ?? cursor?.league_id ?? null;

  if (cursor !== null) {
    if (input.from !== null && input.from.toISOString() !== cursor.from) {
      throw validationError("cursor 与当前 from 冲突", { field: "cursor" });
    }
    if (input.to !== null && input.to.toISOString() !== cursor.to) {
      throw validationError("cursor 与当前 to 冲突", { field: "cursor" });
    }
    if (input.status !== null && input.status !== cursor.status) {
      throw validationError("cursor 与当前 status 冲突", { field: "cursor" });
    }
    if (input.league_id != null && input.league_id !== cursor.league_id) {
      throw validationError("cursor 与当前 league_id 冲突", { field: "cursor" });
    }
  }
  if (from.getTime() >= to.getTime()) {
    throw validationError("from 必须早于 to", { field: "from" });
  }
  if (to.getTime() - from.getTime() > MAX_QUERY_RANGE_MS) {
    throw validationError("查询区间不得超过 90 天", { field: "to" });
  }
  return { from, to, status, league_id: leagueId };
}

function validScore(value: number | null): boolean {
  return value === null || Number.isInteger(value) && value >= 0 && value <= 99;
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function assertMatch(match: Match): void {
  if (
    !isValidUuid(match.match_id) ||
    !isValidUuid(match.home_team_id) ||
    !isValidUuid(match.away_team_id) ||
    !Object.values(MatchStatus).includes(match.match_status) ||
    !validDate(match.kickoff_at) ||
    (match.prediction_deadline_at !== null && !validDate(match.prediction_deadline_at)) ||
    (match.prediction_closed_at !== null && !validDate(match.prediction_closed_at)) ||
    !validScore(match.regular_home_score) ||
    !validScore(match.regular_away_score) ||
    (match.regular_home_score === null) !== (match.regular_away_score === null)
  ) {
    throw internalError(`match 文档数据非法（match_id=${match.match_id}）`);
  }
}

function mapTeam(
  team: Team | null,
  teamId: string,
  matchId?: string,
): { team_id: string; name: string; name_zh: string | null; logo_url: string | null } {
  if (
    team === null ||
    team.team_id !== teamId ||
    typeof team.name !== "string" ||
    team.name.length === 0
  ) {
    console.warn(JSON.stringify({
      event: "match_query_team_missing",
      match_id: matchId ?? null,
      team_id: teamId,
      reason: team === null ? "missing_team" : team.team_id !== teamId ? "team_id_mismatch" : "empty_name",
    }));
    return { team_id: teamId, name: "", name_zh: null, logo_url: null };
  }
  return {
    team_id: team.team_id,
    name: team.name,
    name_zh: typeof team.name_zh === "string" && team.name_zh.trim().length > 0 ? team.name_zh.trim() : null,
    logo_url: typeof team.logo_url === "string" && team.logo_url.trim().length > 0 ? team.logo_url.trim() : null,
  };
}

export function toPublicSettlementStatus(status: Match["settlement_status"]): PublicSettlementStatus {
  if (status === SettlementStatus.Pending || status === SettlementStatus.Failed) {
    return "not_ready";
  }
  return status;
}

export function isPredictionClosed(match: Match, serverNow: Date): boolean {
  const actualKickoffAt = match.actual_kickoff_at ?? null;
  return match.prediction_closed_at !== null ||
    (match.prediction_deadline_at !== null && serverNow.getTime() >= match.prediction_deadline_at.getTime()) ||
    (actualKickoffAt !== null && serverNow.getTime() >= actualKickoffAt.getTime());
}

function mapMyPrediction(
  prediction: Prediction,
  userId: string,
  match: Match,
): MyMatchPrediction {
  const expectedCanonical = match.canonical_match_id ?? match.match_id;
  const actualCanonical = prediction.canonical_match_id ?? prediction.match_id;
  if (prediction.user_id !== userId || actualCanonical !== expectedCanonical) {
    throw internalError(`prediction 归属不一致（prediction_id=${prediction.prediction_id}）`);
  }
  const cancelled = prediction.eligibility === "cancelled_early_start";
  const settled = !cancelled && match.settlement_status === SettlementStatus.Settled &&
    prediction.applied_result_version === match.result_version;
  return {
    prediction_id: prediction.prediction_id,
    pred_home_score: prediction.pred_home_score,
    pred_away_score: prediction.pred_away_score,
    derived_result: prediction.derived_result,
    submitted_at: prediction.submitted_at.toISOString(),
    match_score: settled ? prediction.match_score : null,
    wdl_hit: settled ? prediction.wdl_hit : null,
    exact_hit: settled ? prediction.exact_hit : null,
    eligibility: cancelled ? "cancelled_early_start" : "valid",
    cancelled_at: prediction.cancelled_at?.toISOString() ?? null,
  };
}

function toItem(
  match: Match,
  homeTeam: Team | null,
  awayTeam: Team | null,
  user: User | null,
  prediction: Prediction | null,
  serverNow: Date,
  thresholds?: Partial<FreshnessThresholds>,
): MatchListItem {
  assertMatch(match);
  const reason = predictRejectReason({ user, match, existingPrediction: prediction, serverNow });
  const canPredict = user !== null && canSubmitPrediction(user, match, prediction, serverNow);
  if ((reason === null) !== canPredict) {
    throw internalError(`match 可预测状态不一致（match_id=${match.match_id}）`);
  }
  const inProgress = match.match_status === MatchStatus.Live;
  const freshnessSince = inProgress
    ? (match.live_observed_since ?? match.actual_kickoff_at ?? match.kickoff_at)
    : null;
  const freshness = computeFreshness({
    in_progress: inProgress,
    archived: match.match_status === MatchStatus.Finished && match.kickoff_at.getTime() < serverNow.getTime() - 48 * 3600_000,
    last_valid_observed_at: match.last_valid_observed_at ?? null,
    server_now: serverNow,
    ...(thresholds === undefined ? {} : { thresholds }),
    freshness_since: freshnessSince,
  });
  return {
    match_id: match.match_id,
    league_id: match.league_id,
    season_id: match.season_id,
    round_id: match.round_id,
    round_name: match.round_name ?? null,
    stage: match.stage ?? null,
    home_team: mapTeam(homeTeam, match.home_team_id, match.match_id),
    away_team: mapTeam(awayTeam, match.away_team_id, match.match_id),
    kickoff_at: match.kickoff_at.toISOString(),
    prediction_deadline_at: match.prediction_deadline_at?.toISOString() ?? null,
    prediction_closed_at: match.prediction_closed_at?.toISOString() ?? null,
    match_status: match.match_status,
    regular_home_score: match.regular_home_score,
    regular_away_score: match.regular_away_score,
    live_home_score: match.live_home_score ?? null,
    live_away_score: match.live_away_score ?? null,
    live_score_updated_at: match.live_score_updated_at?.toISOString() ?? null,
    competition_name: findSupportedLeagueById(match.league_id)?.name ?? match.league_id,
    is_cup: findSupportedLeagueById(match.league_id)?.is_cup ?? false,
    live_phase: match.live_phase ?? null,
    display_minute: resolveDisplayMinute(match, serverNow),
    stoppage_time: match.stoppage_time ?? null,
    extra_home_score: match.extra_home_score,
    extra_away_score: match.extra_away_score,
    penalty_home_score: match.penalty_home_score,
    penalty_away_score: match.penalty_away_score,
    can_predict: canPredict,
    can_predict_reason: reason,
    settlement_status: toPublicSettlementStatus(match.settlement_status),
    my_prediction: prediction === null || user === null ? null : mapMyPrediction(prediction, user.user_id, match),
    is_prediction_closed: isPredictionClosed(match, serverNow),
    last_valid_observed_at: match.last_valid_observed_at?.toISOString() ?? null,
    freshness: freshness.freshness,
    freshness_thresholds_s: freshness.freshness_thresholds_s,
    freshness_since: freshness.freshness_since,
    server_now: serverNow.toISOString(),
  };
}

/** 计算杯赛混排优先级：0=母联赛，1=顶级联赛球队参战的子杯赛，2=低级别球队杯赛内战。 */
function computeCupSortTier(
  match: Match,
  parentLeagueId: string,
  teamsById: ReadonlyMap<string, Team>,
): 0 | 1 | 2 {
  if (match.league_id === parentLeagueId) {
    return 0;
  }
  const homeTeam = teamsById.get(match.home_team_id);
  const awayTeam = teamsById.get(match.away_team_id);
  if (homeTeam?.league_id === parentLeagueId || awayTeam?.league_id === parentLeagueId) {
    return 1;
  }
  return 2;
}

function compareMatches(
  a: Match,
  b: Match,
  sortTiersByMatchId: ReadonlyMap<string, number> | null,
): number {
  if (sortTiersByMatchId !== null) {
    const tierDifference = (sortTiersByMatchId.get(a.match_id) ?? 2) - (sortTiersByMatchId.get(b.match_id) ?? 2);
    if (tierDifference !== 0) {
      return tierDifference;
    }
  }
  const kickoffDifference = a.kickoff_at.getTime() - b.kickoff_at.getTime();
  if (kickoffDifference !== 0) {
    return kickoffDifference;
  }
  return a.match_id < b.match_id ? -1 : a.match_id > b.match_id ? 1 : 0;
}

function isMatchAfterCursor(
  match: Match,
  cursor: MatchCursorPayload,
  sortTiersByMatchId: ReadonlyMap<string, number> | null,
): boolean {
  if (sortTiersByMatchId !== null && cursor.sort_tier !== undefined) {
    const matchTier = sortTiersByMatchId.get(match.match_id) ?? 2;
    const cursorTier = cursor.sort_tier;
    if (matchTier !== cursorTier) {
      return matchTier > cursorTier;
    }
  }
  const kickoffIso = match.kickoff_at.toISOString();
  return (
    kickoffIso > cursor.kickoff_at ||
    (kickoffIso === cursor.kickoff_at && match.match_id > cursor.match_id)
  );
}

export class MatchQueryService {
  private readonly cursorCodec: MatchCursorCodec;

  constructor(
    private readonly repo: Pick<AppRepository, "matches" | "teams" | "users" | "predictions">,
    cursorSecret: string,
    private readonly freshnessThresholdsProvider?: () => Promise<Partial<FreshnessThresholds> | null>,
  ) {
    this.cursorCodec = new MatchCursorCodec(cursorSecret);
  }

  private async loadFreshnessThresholds(): Promise<Partial<FreshnessThresholds> | undefined> {
    if (this.freshnessThresholdsProvider === undefined) return undefined;
    try {
      const value = await this.freshnessThresholdsProvider();
      return value ?? undefined;
    } catch {
      return undefined;
    }
  }

  async list(input: MatchListQuery): Promise<MatchListResult> {
    assertQuery(input);
    const cursor = input.cursor === null ? null : this.cursorCodec.decode(input.cursor);
    const window = resolveWindow(input, cursor);
    const userId = input.authenticated_user_id ?? null;
    let user: User | null = null;
    if (userId !== null) {
      if (!isValidUuid(userId)) {
        throw validationError("authenticated_user_id 必须为 UUID v4", {
          field: "authenticated_user_id",
        });
      }
      user = await this.repo.users.findById(userId);
    }

    const targetLeague = window.league_id === null ? undefined : findSupportedLeagueById(window.league_id);
    const childCupLeagues = window.league_id === null
      ? []
      : childCupLeagueIds(window.league_id).flatMap((leagueId) => {
          const league = findSupportedLeagueById(leagueId);
          return league === undefined ? [] : [league];
        });
    const leaguesToQuery = targetLeague !== undefined ? [targetLeague, ...childCupLeagues] : SUPPORTED_LEAGUES;
    const allowedLeagueIds: Set<string> | null = window.league_id === null
      ? null
      : new Set([window.league_id, ...childCupLeagueIds(window.league_id)]);
    const seasonIds = [
      ...new Set(leaguesToQuery.flatMap((row) => windowSeasonIds(row, window.from, window.to))),
    ];
    const matchesRepo = requireMatches(this.repo);
    const loadedMatches: Match[] = [];
    for (const seasonId of seasonIds) {
      loadedMatches.push(
        ...(matchesRepo.findBySeasonInWindow !== undefined
          ? await matchesRepo.findBySeasonInWindow(seasonId, window.from, window.to)
          : await matchesRepo.findBySeason(seasonId)),
      );
    }
    for (const match of loadedMatches) {
      assertMatch(match);
    }
    const parentLeagueId = window.league_id !== null && childCupLeagues.length > 0
      ? window.league_id
      : null;
    const filteredMatches = loadedMatches
      .filter((match) => match.superseded_by == null)
      .filter((match) => findSupportedLeagueById(match.league_id) !== undefined)
      .filter((match) => allowedLeagueIds === null || allowedLeagueIds.has(match.league_id))
      .filter((match) => window.status === null || match.match_status === window.status)
      .filter((match) => match.kickoff_at.getTime() >= window.from.getTime())
      .filter((match) => match.kickoff_at.getTime() < window.to.getTime());

    const teams = requireTeams(this.repo);
    const teamsById = new Map<string, Team>();
    const fetchedTeamIds = new Set<string>();

    // 杯赛级别过滤：默认开启时，“指定联赛 Tab”与“全部 Tab”都需先批量装入杯赛球队，
    // 供过滤判定与后续分页组装复用，避免逐场/逐页重复查库。
    const cupTierConfig = getCupTierFilterConfig();
    const cupMatches = filteredMatches.filter(
      (match) => findSupportedLeagueById(match.league_id)?.is_cup === true,
    );
    const shouldPreloadCupTeams = parentLeagueId !== null ||
      ((cupTierConfig.max_team_tier !== null && cupTierConfig.max_team_tier > 0) &&
        cupMatches.length > 0);
    if (shouldPreloadCupTeams) {
      const cupTeamIds = [
        ...new Set(
          cupMatches
            .flatMap((match) => [match.home_team_id, match.away_team_id])
            .filter((teamId) => teamId.length > 0),
        ),
      ];
      if (cupTeamIds.length > 0) {
        const cupTeamsById = await fetchByIds(teams, cupTeamIds);
        for (const teamId of cupTeamIds) {
          fetchedTeamIds.add(teamId);
        }
        for (const [teamId, team] of cupTeamsById) {
          teamsById.set(teamId, team);
        }
      }
    }

    // 必须在排序/游标分页之前过滤，保证分页总数与游标连续性完全基于可见比赛。
    const tierFilterEnabled = cupTierConfig.max_team_tier !== null && cupTierConfig.max_team_tier > 0;
    const visibleMatches = tierFilterEnabled
      ? filteredMatches.filter((match) =>
          isCupMatchEligibleByTier(
            match.league_id,
            teamsById.get(match.home_team_id) ?? null,
            teamsById.get(match.away_team_id) ?? null,
            cupTierConfig,
          ),
        )
      : filteredMatches;

    let sortTiersByMatchId: Map<string, number> | null = null;
    if (parentLeagueId !== null) {
      sortTiersByMatchId = new Map<string, number>();
      for (const match of visibleMatches) {
        sortTiersByMatchId.set(
          match.match_id,
          computeCupSortTier(match, parentLeagueId, teamsById),
        );
      }
    }

    const matches = [...visibleMatches].sort((a, b) => compareMatches(a, b, sortTiersByMatchId));
    const remaining = cursor === null
      ? matches
      : matches.filter((match) => isMatchAfterCursor(match, cursor, sortTiersByMatchId));
    const page = remaining.slice(0, input.limit);
    const canonicalIds = page.map((match) => match.canonical_match_id ?? match.match_id);
    const predictionsByCanonical = new Map<string, Prediction>();
    if (user !== null) {
      const predictions = await this.repo.predictions.findByUserAndCanonicalMatchIds(
        user.user_id,
        canonicalIds,
      );
      for (const prediction of predictions) {
        predictionsByCanonical.set(prediction.canonical_match_id, prediction);
      }
    }
    const missingPageTeamIds = page
      .flatMap((match) => [match.home_team_id, match.away_team_id])
      .filter((teamId) => teamId.length > 0 && !fetchedTeamIds.has(teamId));
    if (missingPageTeamIds.length > 0) {
      const pageTeamsById = await fetchByIds(teams, missingPageTeamIds);
      for (const [teamId, team] of pageTeamsById) {
        teamsById.set(teamId, team);
      }
    }
    const thresholds = await this.loadFreshnessThresholds();
    const items: MatchListItem[] = [];
    for (const match of page) {
      const homeTeam = teamsById.get(match.home_team_id) ?? null;
      const awayTeam = teamsById.get(match.away_team_id) ?? null;
      const prediction = user === null
        ? null
        : predictionsByCanonical.get(match.canonical_match_id ?? match.match_id) ?? null;
      items.push(toItem(match, homeTeam, awayTeam, user, prediction, input.server_now, thresholds));
    }

    const hasMore = remaining.length > input.limit;
    const last = page.at(-1);
    return {
      items,
      has_more: hasMore,
      next_cursor: hasMore && last !== undefined
        ? this.cursorCodec.encode({
            from: window.from.toISOString(),
            to: window.to.toISOString(),
            status: window.status,
            league_id: window.league_id,
            kickoff_at: last.kickoff_at.toISOString(),
            match_id: last.match_id,
            ...(sortTiersByMatchId !== null
              ? { sort_tier: sortTiersByMatchId.get(last.match_id) ?? 2 }
              : {}),
          })
        : null,
    };
  }

  async get(
    matchId: string,
    authenticatedUserId: string | null | undefined,
    serverNow: Date,
  ): Promise<MatchDetailResult> {
    if (!isValidUuid(matchId)) {
      throw validationError("match_id 必须为 UUID v4", { field: "match_id" });
    }
    assertDate(serverNow, "server_now");

    const match = await this.repo.matches.findById(matchId);
    if (match === null || findSupportedLeagueById(match.league_id) === undefined) {
      throw notFoundError("MATCH");
    }
    assertMatch(match);
    const effectiveMatch = match.superseded_by == null
      ? match
      : await resolveLatestMatchView(this.repo.matches, match);
    assertMatch(effectiveMatch);
    const viewMatch: Match = effectiveMatch.match_id === match.match_id
      ? effectiveMatch
      : {
          ...effectiveMatch,
          match_id: match.match_id,
          canonical_match_id: effectiveMatch.canonical_match_id ?? match.canonical_match_id,
          superseded_by: match.superseded_by,
        };

    let user: User | null = null;
    if (authenticatedUserId !== null && authenticatedUserId !== undefined) {
      if (!isValidUuid(authenticatedUserId)) {
        throw validationError("authenticated_user_id 必须为 UUID v4", {
          field: "authenticated_user_id",
        });
      }
      user = await this.repo.users.findById(authenticatedUserId);
    }

    const teams = requireTeams(this.repo);
    const teamsById = await fetchByIds(teams, [viewMatch.home_team_id, viewMatch.away_team_id]);
    const homeTeam = teamsById.get(viewMatch.home_team_id) ?? null;
    const awayTeam = teamsById.get(viewMatch.away_team_id) ?? null;
    const prediction =
      user === null
        ? null
        : await this.repo.predictions.findByUserAndCanonicalMatch(
            user.user_id,
            viewMatch.canonical_match_id ?? viewMatch.match_id,
          );

    const thresholds = await this.loadFreshnessThresholds();
    return toItem(viewMatch, homeTeam, awayTeam, user, prediction, serverNow, thresholds);
  }
}
