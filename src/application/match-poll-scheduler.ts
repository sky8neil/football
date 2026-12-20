import {
  MatchLivePhase,
  MatchStatus,
  type MatchLivePhase as MatchLivePhaseName,
  type MatchStatus as MatchStatusName,
} from "../domain/enums.js";
import type { MatchFinishFirstSnapshot } from "../domain/types.js";

const MINUTE_MS = 60_000;
export const PRE_MATCH_LEAD_MS = 3 * MINUTE_MS;
const NOT_STARTED_GAP_MS = 3 * MINUTE_MS;
/** 开球窗口（开球前 3min 至开球后 10min）内的加密轮询间隔。 */
export const KICKOFF_TIGHT_GAP_MS = MINUTE_MS;
export const KICKOFF_TIGHT_AFTER_MS = 10 * MINUTE_MS;
const LIVE_GAP_MS = MINUTE_MS;
const HALFTIME_PROBE_MS = 6 * MINUTE_MS;
const HALFTIME_SECOND_PROBE_MS = 9 * MINUTE_MS;
const HALFTIME_WAIT_MS = 12 * MINUTE_MS;
const HALFTIME_FOLLOWUP_MS = 3 * MINUTE_MS;
/** 主源（BSD/5d 直连）完赛二次确认等待：60s。 */
export const FINISH_CONFIRM_MS = MINUTE_MS;
/** 备源/非主源完赛二次确认等待：维持 5min。 */
export const FINISH_CONFIRM_FALLBACK_MS = 5 * MINUTE_MS;
const MAIN_FINISH_PROVIDERS: ReadonlySet<string> = new Set(["bsd", "5dollar"]);
const REGULAR_SCORE_MIN = 0;
const REGULAR_SCORE_MAX = 99;
export const BUDGET_BACKOFF_MIN_MS = MINUTE_MS;
export const BUDGET_BACKOFF_MAX_MS = 15 * MINUTE_MS;
/** 上游 5xx/超时且备源无结果/失败时的保护性退避间隔：3min，避免每分钟固定打满熔断。 */
export const HTTP_ERROR_BACKOFF_MS = 3 * MINUTE_MS;

export function computeBudgetBackoffNextPollAt(
  now: Date,
  retryAt: Date | null | undefined,
): Date {
  const minAt = now.getTime() + BUDGET_BACKOFF_MIN_MS;
  const maxAt = now.getTime() + BUDGET_BACKOFF_MAX_MS;
  const target = retryAt instanceof Date && Number.isFinite(retryAt.getTime())
    ? retryAt.getTime()
    : maxAt;
  return new Date(Math.max(minAt, Math.min(maxAt, target)));
}

export type MatchFinishConfirmation = "waiting" | "ready_to_freeze";

export type MatchPrimarySourceFailure =
  | "http_error"
  | "rate_limited"
  | "not_found"
  | "unknown_status"
  | "missing_score";

export interface MatchPollScheduleState {
  kickoff_at: Date;
  match_status: MatchStatusName;
  live_phase?: MatchLivePhaseName | null;
  next_poll_at?: Date | null;
  halftime_first_seen_at?: Date | null;
  finish_first_seen_at?: Date | null;
  finish_first_snapshot?: MatchFinishFirstSnapshot | null;
}

export interface MatchPollObservation {
  live_phase?: MatchLivePhaseName | null;
  display_minute?: number | null;
  stoppage_time?: number | null;
  status_code?: string | null;
  match_status?: MatchStatusName | null;
  provider?: string | null;
  /** 上游 fixture 的开球时间（只读观测，不代表本地已生效时间）。 */
  kickoff_at?: Date | null;
  regular_home_score?: number | null;
  regular_away_score?: number | null;
  /** 直播中的当前比分（来自 fixture.liveScore）；仅展示用途。 */
  live_home_score?: number | null;
  live_away_score?: number | null;
  extra_home_score?: number | null;
  extra_away_score?: number | null;
  penalty_home_score?: number | null;
  penalty_away_score?: number | null;
  primary_failure?: MatchPrimarySourceFailure | null;
  fallback_source?: boolean | null;
  budget_retry_at?: Date | null;
  budget_reason?: string | null;
  failure_origin?: string | null;
  retry_at?: Date | null;
  actual_start_evidence?: import("../provider/types.js").ActualStartEvidence | null;
  provider_match_id?: string | null;
  /** 可选：BSD 阶段分类与比分诊断原因（供杯赛三分钟规则与日志分级使用）。 */
  bsd_stage_kind?: import("../provider/bsd-period.js").BsdMatchStageKind | null;
  score_diagnostic_reason?: import("../provider/types.js").ScoreDiagnosticReason | null;
  raw?: unknown;
}

const EXTRA_OR_PENALTY_LIVE_PHASES: ReadonlySet<MatchLivePhaseName> = new Set([
  MatchLivePhase.EtFirstHalf,
  MatchLivePhase.EtFirstHalfStoppage,
  MatchLivePhase.EtHalftime,
  MatchLivePhase.EtSecondHalf,
  MatchLivePhase.EtSecondHalfStoppage,
  MatchLivePhase.Penalties,
]);

const LIVE_STATUS_CODES: ReadonlySet<string> = new Set([
  "1h",
  "ht",
  "half",
  "2h",
  "et",
  "p",
  "live",
  "int",
  "susp",
]);

export function isExtraOrPenaltyLivePhase(
  phase: MatchLivePhaseName | null | undefined,
  statusCode?: string | null,
): boolean {
  if (phase != null) return EXTRA_OR_PENALTY_LIVE_PHASES.has(phase);
  if (typeof statusCode !== "string") return false;
  return /^(et|extratime|p|pen|pens|penalties)$/i.test(statusCode.trim());
}

export function isLivePollObservation(observed: MatchPollObservation | null): boolean {
  if (observed == null) return false;
  if (observed.match_status != null) return observed.match_status === MatchStatus.Live;
  const phaseKind = kindFromPhase(observed.live_phase);
  if (phaseKind !== null) return phaseKind === "in_play" || phaseKind === "halftime";
  if (typeof observed.status_code === "string") {
    return LIVE_STATUS_CODES.has(observed.status_code.trim().toLowerCase());
  }
  return false;
}

export interface MatchPollScheduleChange {
  next_poll_at?: Date | null;
  halftime_first_seen_at?: Date;
  finish_first_seen_at?: Date | null;
  finish_first_snapshot?: MatchFinishFirstSnapshot | null;
  finish_confirmation?: MatchFinishConfirmation;
  frozen?: boolean;
  needs_bsd_fallback?: MatchPrimarySourceFailure;
}

type PhaseKind = "not_started" | "in_play" | "halftime" | "finished" | "defer";

export function computeNextPollAt(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
  now: Date,
): MatchPollScheduleChange {
  const failure = finishFallbackFailure(match, observed);
  if (failure !== null) return { needs_bsd_fallback: failure };
  if (observed?.budget_retry_at != null) {
    return { next_poll_at: computeBudgetBackoffNextPollAt(now, observed.budget_retry_at) };
  }
  if (observed?.fallback_source === true && observed.primary_failure === "http_error") {
    const floorMs = now.getTime() + HTTP_ERROR_BACKOFF_MS;
    const retryMs = observed.retry_at instanceof Date && Number.isFinite(observed.retry_at.getTime())
      ? observed.retry_at.getTime()
      : floorMs;
    return { next_poll_at: new Date(Math.max(floorMs, retryMs)) };
  }
  const kind = resolveKind(match, observed);
  if (kind === "finished") return scheduleFinishConfirmation(match, observed, now);
  return withClearedFinishSnapshot(match, computeNonFinishedPollAt(match, observed, kind, now));
}

function computeNonFinishedPollAt(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
  kind: Exclude<PhaseKind, "finished">,
  now: Date,
): MatchPollScheduleChange {
  if (kind === "defer") return match.next_poll_at != null ? { next_poll_at: null } : {};
  if (kind === "halftime") return scheduleHalftime(match, now);
  if (kind === "in_play") return { next_poll_at: addMs(now, LIVE_GAP_MS) };
  return scheduleNotStarted(match, observed, now);
}

function withClearedFinishSnapshot(
  match: MatchPollScheduleState,
  change: MatchPollScheduleChange,
): MatchPollScheduleChange {
  if (match.finish_first_snapshot == null && match.finish_first_seen_at == null) {
    return change;
  }
  return {
    ...change,
    finish_first_seen_at: null,
    finish_first_snapshot: null,
  };
}

function scheduleNotStarted(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
  now: Date,
): MatchPollScheduleChange {
  const kickoffMs = match.kickoff_at.getTime();
  const earliest = kickoffMs - PRE_MATCH_LEAD_MS;
  if (now.getTime() < earliest) return { next_poll_at: new Date(earliest) };
  if (observed === null) return { next_poll_at: new Date(now.getTime()) };
  // 开球窗口内即使仍为 notstarted 也保持 60s 节奏，避免开球识别被 3min
  // 常规间隔拖慢。
  if (now.getTime() <= kickoffMs + KICKOFF_TIGHT_AFTER_MS) {
    return { next_poll_at: addMs(now, KICKOFF_TIGHT_GAP_MS) };
  }
  return { next_poll_at: addMs(now, NOT_STARTED_GAP_MS) };
}

/** 是否处于开球加密窗口（开球前 3min 至开球后 10min）。 */
export function isKickoffTightWindow(kickoffAt: Date, now: Date): boolean {
  const kickoffMs = kickoffAt.getTime();
  return now.getTime() >= kickoffMs - PRE_MATCH_LEAD_MS
    && now.getTime() <= kickoffMs + KICKOFF_TIGHT_AFTER_MS;
}

function scheduleHalftime(match: MatchPollScheduleState, now: Date): MatchPollScheduleChange {
  const firstSeen = timeOf(match.halftime_first_seen_at);
  if (firstSeen === null) {
    return {
      next_poll_at: addMs(now, HALFTIME_PROBE_MS),
      halftime_first_seen_at: new Date(now.getTime()),
    };
  }
  // 中场休整期间在 +6min / +9min 各探一次，避免下半场提前开球被漏掉。
  const firstProbeAt = firstSeen + HALFTIME_PROBE_MS;
  if (now.getTime() < firstProbeAt) return { next_poll_at: new Date(firstProbeAt) };
  const secondProbeAt = firstSeen + HALFTIME_SECOND_PROBE_MS;
  if (now.getTime() < secondProbeAt) return { next_poll_at: new Date(secondProbeAt) };
  const waitUntil = firstSeen + HALFTIME_WAIT_MS;
  if (now.getTime() < waitUntil) return { next_poll_at: new Date(waitUntil) };
  const scheduled = timeOf(match.next_poll_at);
  if (scheduled === null || scheduled <= waitUntil) {
    return { next_poll_at: addMs(now, HALFTIME_FOLLOWUP_MS) };
  }
  return { next_poll_at: addMs(now, LIVE_GAP_MS) };
}

function scheduleFinishConfirmation(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
  now: Date,
): MatchPollScheduleChange {
  const provider = normalizeProvider(observed?.provider);
  const home = observed?.regular_home_score;
  const away = observed?.regular_away_score;
  if (provider === null || !isValidRegularScore(home) || !isValidRegularScore(away)) {
    if (observed?.budget_retry_at != null) {
      return { next_poll_at: computeBudgetBackoffNextPollAt(now, observed.budget_retry_at) };
    }
    const existing = readFinishSnapshot(match);
    if (existing !== null && now.getTime() < existing.anchor_ms + existing.confirm_ms) {
      return { next_poll_at: new Date(existing.anchor_ms + existing.confirm_ms), finish_confirmation: "waiting" };
    }
    if (observed !== null && (observed.fallback_source === true || match.match_status === MatchStatus.Finished)) {
      return { next_poll_at: addMs(now, FINISH_CONFIRM_FALLBACK_MS) };
    }
    return {};
  }

  const current = readFinishSnapshot(match);
  if (current !== null && provider !== current.provider) {
    if (observed?.fallback_source === true) {
      return beginFinishWait(
        provider,
        home,
        away,
        now,
        resolveFinishConfirmMs(observed),
      );
    }
    const dueAt = current.anchor_ms + current.confirm_ms;
    if (home !== current.home_score || away !== current.away_score) {
      return beginFinishWait(
        provider,
        home,
        away,
        now,
        resolveFinishConfirmMs(observed),
      );
    }
    if (now.getTime() < dueAt) {
      return { next_poll_at: new Date(dueAt), finish_confirmation: "waiting" };
    }
    return { finish_confirmation: "ready_to_freeze" };
  }
  if (
    current === null ||
    home !== current.home_score ||
    away !== current.away_score
  ) {
    return beginFinishWait(
      provider,
      home,
      away,
      now,
      resolveFinishConfirmMs(observed),
    );
  }

  const dueAt = current.anchor_ms + current.confirm_ms;
  if (now.getTime() < dueAt) {
    return { next_poll_at: new Date(dueAt), finish_confirmation: "waiting" };
  }
  return { finish_confirmation: "ready_to_freeze" };
}

function resolveFinishConfirmMs(observed: MatchPollObservation | null): number {
  if (observed === null || observed.fallback_source === true) {
    return FINISH_CONFIRM_FALLBACK_MS;
  }
  const provider = normalizeProvider(observed.provider);
  if (provider === null || !MAIN_FINISH_PROVIDERS.has(provider)) {
    return FINISH_CONFIRM_FALLBACK_MS;
  }
  return FINISH_CONFIRM_MS;
}

function finishFallbackFailure(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
): MatchPrimarySourceFailure | null {
  if (observed == null || observed.fallback_source === true) return null;
  const explicit = readPrimaryFailure(observed.primary_failure);
  if (explicit !== null) return explicit;
  if (!inFinishConfirmation(match, observed)) return null;
  return finishedObservationMissingScore(observed) ? "missing_score" : null;
}

function inFinishConfirmation(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
): boolean {
  if (match.finish_first_snapshot != null || match.finish_first_seen_at != null) return true;
  if (match.match_status === MatchStatus.Finished) return true;
  return observedKind(observed) === "finished";
}

function finishedObservationMissingScore(observed: MatchPollObservation): boolean {
  if (observedKind(observed) !== "finished") return false;
  const home = observed.regular_home_score;
  const away = observed.regular_away_score;
  if (isValidRegularScore(home) && isValidRegularScore(away)) return false;
  return home == null || away == null;
}

function readPrimaryFailure(
  value: MatchPrimarySourceFailure | null | undefined,
): MatchPrimarySourceFailure | null {
  if (
    value === "http_error" ||
    value === "rate_limited" ||
    value === "not_found" ||
    value === "unknown_status" ||
    value === "missing_score"
  ) {
    return value;
  }
  return null;
}

function observedKind(observed: MatchPollObservation | null): PhaseKind | null {
  if (observed == null) return null;
  return kindFromPhase(observed.live_phase)
    ?? kindFromStatusCode(observed.status_code)
    ?? kindFromMatchStatus(observed.match_status);
}

function beginFinishWait(
  provider: string,
  home: number,
  away: number,
  now: Date,
  confirmMs: number,
): MatchPollScheduleChange {
  const seenAt = new Date(now.getTime());
  return {
    next_poll_at: addMs(now, confirmMs),
    finish_first_seen_at: seenAt,
    finish_first_snapshot: {
      provider,
      home_score: home,
      away_score: away,
      seen_at: new Date(seenAt.getTime()),
      confirm_ms: confirmMs,
    },
    finish_confirmation: "waiting",
  };
}

function readFinishSnapshot(
  match: MatchPollScheduleState,
): {
  provider: string;
  home_score: number;
  away_score: number;
  anchor_ms: number;
  confirm_ms: number;
} | null {
  const snapshot = match.finish_first_snapshot;
  if (snapshot == null) return null;
  const provider = normalizeProvider(snapshot.provider);
  const anchor = timeOf(match.finish_first_seen_at) ?? timeOf(snapshot.seen_at);
  if (
    provider === null ||
    !isValidRegularScore(snapshot.home_score) ||
    !isValidRegularScore(snapshot.away_score) ||
    anchor === null
  ) {
    return null;
  }
  return {
    provider,
    home_score: snapshot.home_score,
    away_score: snapshot.away_score,
    anchor_ms: anchor,
    confirm_ms: isValidConfirmMs(snapshot.confirm_ms)
      ? snapshot.confirm_ms
      // 历史快照都产生于 5 分钟确认期；缺字段时按保守的备源节奏处理。
      : FINISH_CONFIRM_FALLBACK_MS,
  };
}

function isValidConfirmMs(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeProvider(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const provider = value.trim();
  return provider.length === 0 ? null : provider;
}

function isValidRegularScore(value: number | null | undefined): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= REGULAR_SCORE_MIN
    && value <= REGULAR_SCORE_MAX;
}

function resolveKind(
  match: MatchPollScheduleState,
  observed: MatchPollObservation | null,
): PhaseKind {
  if (observed !== null) {
    const observedKind = kindFromPhase(observed.live_phase)
      ?? kindFromStatusCode(observed.status_code)
      ?? kindFromMatchStatus(observed.match_status);
    if (observedKind !== null) return observedKind;
  }
  return kindFromPhase(match.live_phase)
    ?? kindFromMatchStatus(match.match_status)
    ?? "not_started";
}

function kindFromPhase(phase: MatchLivePhaseName | null | undefined): PhaseKind | null {
  if (phase == null) return null;
  switch (phase) {
    case MatchLivePhase.PreMatch:
      return "not_started";
    case MatchLivePhase.Halftime:
      return "halftime";
    case MatchLivePhase.Ft:
    case MatchLivePhase.Aet:
    case MatchLivePhase.PenFt:
      return "finished";
    case MatchLivePhase.FirstHalf:
    case MatchLivePhase.FirstHalfStoppage:
    case MatchLivePhase.SecondHalf:
    case MatchLivePhase.SecondHalfStoppage:
    case MatchLivePhase.EtFirstHalf:
    case MatchLivePhase.EtFirstHalfStoppage:
    case MatchLivePhase.EtHalftime:
    case MatchLivePhase.EtSecondHalf:
    case MatchLivePhase.EtSecondHalfStoppage:
    case MatchLivePhase.Penalties:
      return "in_play";
    default: {
      const unreachable: never = phase;
      return unreachable;
    }
  }
}

function kindFromStatusCode(statusCode: string | null | undefined): PhaseKind | null {
  if (statusCode == null) return null;
  const normalized = statusCode.trim().toLowerCase();
  if (normalized === "half" || normalized === "ht") return "halftime";
  if (
    normalized === "full" ||
    normalized === "ft" ||
    normalized === "aet" ||
    normalized === "pen_ft" ||
    normalized === "finished"
  ) {
    return "finished";
  }
  return null;
}

function kindFromMatchStatus(status: MatchStatusName | null | undefined): PhaseKind | null {
  if (status == null) return null;
  switch (status) {
    case MatchStatus.Scheduled:
      return "not_started";
    case MatchStatus.Live:
      return "in_play";
    case MatchStatus.Finished:
      return "finished";
    case MatchStatus.Postponed:
    case MatchStatus.Cancelled:
    case MatchStatus.Abandoned:
      return "defer";
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

function timeOf(value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null;
  const time = value.getTime();
  return Number.isFinite(time) ? time : null;
}
