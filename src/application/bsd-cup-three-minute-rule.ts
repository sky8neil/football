import { createHash } from "node:crypto";
import { findSupportedLeagueById } from "../domain/config.js";
import { MatchStatus, SettlementStatus, type MatchStatus as MatchStatusName, type SettlementStatus as SettlementStatusName } from "../domain/enums.js";
import { classifyScoreDiagnosticReason } from "../provider/bsd-adapter.js";
import type { BsdMatchStageKind } from "../provider/bsd-period.js";
import type { ScoreDiagnosticReason } from "../provider/types.js";

export type BsdCupThreeMinuteRuleMode = "off" | "shadow" | "on";

export const BSD_CUP_STALL_THRESHOLD_MS = 180_000;
export const BSD_CUP_FINISH_LABEL = "已完赛";
export const BSD_CUP_REGULAR_ANNOTATION = "90 分钟含补时";
export const BSD_CUP_PENDING_VERIFY_LABEL = "已完赛，比分待核实";

/** 显示完赛后的后台复查节奏：5m、15m、60m，之后转日常核对（24h）。 */
export const BSD_CUP_POST_FINISH_RECHECK_OFFSETS_MS: readonly number[] = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
];
export const BSD_CUP_DAILY_RECHECK_MS = 24 * 60 * 60_000;

export interface BsdCupThreeMinuteRuleConfig {
  mode: BsdCupThreeMinuteRuleMode;
  allowedLeagues: ReadonlySet<string> | null;
}

export function resolveBsdCupThreeMinuteRuleConfig(
  env: Record<string, string | undefined> = process.env,
): BsdCupThreeMinuteRuleConfig {
  const rawMode = (env.FOOTBALL_BSD_CUP_3M_RULE ?? "off").trim().toLowerCase();
  const mode: BsdCupThreeMinuteRuleMode =
    rawMode === "on" || rawMode === "shadow" ? rawMode : "off";
  const rawLeagues = (env.FOOTBALL_BSD_CUP_3M_RULE_LEAGUES ?? "").trim();
  const allowedLeagues = rawLeagues.length > 0
    ? new Set(
        rawLeagues
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      )
    : null;
  return { mode, allowedLeagues };
}

export function isBsdCupLeague(leagueId: string): boolean {
  const supported = findSupportedLeagueById(leagueId);
  return supported?.is_cup === true || leagueId === "champions_league";
}

export interface BsdCupScoreSegment {
  home: number;
  away: number;
  source: string;
  recorded_at: string;
}

export interface BsdCupStallState {
  stage_kind: BsdMatchStageKind;
  anchor_at: string;
  last_progress_at: string;
  last_progress_fingerprint: string;
  regular_score: BsdCupScoreSegment | null;
  extra_score: BsdCupScoreSegment | null;
  penalty_score: BsdCupScoreSegment | null;
  triggered_at: string | null;
  pending_verification: boolean;
  recheck_stage: number;
  next_recheck_at: string | null;
}

export interface BsdCupObservationInput {
  provider: string | null | undefined;
  league_id: string;
  match_status: MatchStatusName;
  settlement_status: SettlementStatusName;
  manual_control_active: boolean;
  /** 本次是否为针对该场次的成功复查响应（超时/冷却/无路由/部分响应缺场必须为 false）。 */
  is_successful_confirmation: boolean;
  /** 是否为明确的 FT 且比分有效（走正常立即完赛）。 */
  is_explicit_valid_ft: boolean;
  stage_kind: BsdMatchStageKind;
  /** 当前比赛时钟/补时（用于判定有效阶段进展）。 */
  display_minute: number | null;
  stoppage_time: number | null;
  /** 可信的常规 90′+补时比分（不得传入直播临时分、120′总分或点球分）。 */
  trusted_regular_score: { home: number; away: number; source: string } | null;
  /** 可选：已收到的加时净比分。 */
  extra_score: { home: number; away: number; source: string } | null;
  /** 可选：已收到的点球比分。 */
  penalty_score: { home: number; away: number; source: string } | null;
  /** 可选：上游比分诊断原因。 */
  score_diagnostic_reason: ScoreDiagnosticReason | null;
  /** 当前是否已有可确认的后续阶段缺失（例如 AET/PEN 缺加时/点球）。 */
  missing_subsequent_phase_data: boolean;
}

export type BsdCupThreeMinuteRuleDecision =
  | { action: "none"; reason: string }
  | { action: "review_contradiction"; reason: ScoreDiagnosticReason; nextState: BsdCupStallState | null }
  | { action: "track_progress"; elapsedMs: 0; nextState: BsdCupStallState }
  | { action: "waiting"; elapsedMs: number; nextState: BsdCupStallState }
  | {
      action: "shadow_trigger";
      elapsedMs: number;
      hasTrustedRegularScore: boolean;
      displayLabel: string;
      annotation: string | null;
      nextState: BsdCupStallState;
    }
  | {
      action: "finish_with_regular_score";
      elapsedMs: number;
      regularScore: BsdCupScoreSegment;
      extraScore: BsdCupScoreSegment | null;
      penaltyScore: BsdCupScoreSegment | null;
      displayLabel: typeof BSD_CUP_FINISH_LABEL;
      annotation: typeof BSD_CUP_REGULAR_ANNOTATION;
      nextRecheckAt: Date;
      nextState: BsdCupStallState;
    }
  | {
      action: "finish_pending_verification";
      elapsedMs: number;
      extraScore: BsdCupScoreSegment | null;
      penaltyScore: BsdCupScoreSegment | null;
      displayLabel: typeof BSD_CUP_PENDING_VERIFY_LABEL;
      annotation: null;
      nextRecheckAt: Date;
      nextState: BsdCupStallState;
    };

function buildProgressFingerprint(input: BsdCupObservationInput): string {
  const payload = {
    stage_kind: input.stage_kind,
    display_minute: input.display_minute ?? null,
    stoppage_time: input.stoppage_time ?? null,
    regular: input.trusted_regular_score
      ? [input.trusted_regular_score.home, input.trusted_regular_score.away]
      : null,
    extra: input.extra_score ? [input.extra_score.home, input.extra_score.away] : null,
    penalty: input.penalty_score ? [input.penalty_score.home, input.penalty_score.away] : null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function mergeScoreSegment(
  existing: BsdCupScoreSegment | null,
  incoming: { home: number; away: number; source: string } | null,
  nowIso: string,
): BsdCupScoreSegment | null {
  if (incoming === null) return existing;
  if (
    existing !== null &&
    existing.home === incoming.home &&
    existing.away === incoming.away &&
    existing.source === incoming.source
  ) {
    return existing;
  }
  return {
    home: incoming.home,
    away: incoming.away,
    source: incoming.source,
    recorded_at: nowIso,
  };
}

export function nextBsdCupRecheckAt(now: Date, stage: number): Date {
  const offset = BSD_CUP_POST_FINISH_RECHECK_OFFSETS_MS[stage] ?? BSD_CUP_DAILY_RECHECK_MS;
  return new Date(now.getTime() + offset);
}

function isProtectedMatch(input: BsdCupObservationInput): boolean {
  if (input.manual_control_active) return true;
  if (
    input.settlement_status === SettlementStatus.Settled ||
    input.settlement_status === SettlementStatus.Voided
  ) {
    return true;
  }
  return false;
}

/**
 * BSD 杯赛三分钟规则纯函数评估。
 * - 180s 整不触发，> 180s（如 181s）的首次成功复查才触发。
 * - 重复返回相同内容、心跳、写库时间不重置计时器。
 * - 仅 90'、补时中、暂停、中断、超时、冷却、无路由、部分响应缺场不触发。
 */
export function evaluateBsdCupThreeMinuteRule(
  config: BsdCupThreeMinuteRuleConfig,
  existing: BsdCupStallState | null,
  input: BsdCupObservationInput,
  now: Date,
): BsdCupThreeMinuteRuleDecision {
  if (config.mode === "off") {
    return { action: "none", reason: "feature_flag_off" };
  }
  if (input.provider !== "bsd") {
    return { action: "none", reason: "non_bsd_provider" };
  }
  if (!isBsdCupLeague(input.league_id)) {
    return { action: "none", reason: "non_cup_league" };
  }
  if (config.allowedLeagues !== null && !config.allowedLeagues.has(input.league_id)) {
    return { action: "none", reason: "league_not_enabled" };
  }
  if (isProtectedMatch(input)) {
    return { action: "none", reason: "protected_match" };
  }
  if (input.is_explicit_valid_ft) {
    return { action: "none", reason: "explicit_valid_ft" };
  }
  if (!input.is_successful_confirmation) {
    return { action: "none", reason: "unconfirmed_response" };
  }

  // 分段矛盾走单独复核，等待不能消除矛盾
  if (
    input.score_diagnostic_reason !== null &&
    classifyScoreDiagnosticReason(input.score_diagnostic_reason) === "contradiction"
  ) {
    return {
      action: "review_contradiction",
      reason: input.score_diagnostic_reason,
      nextState: existing,
    };
  }

  // 暂停/中断/常规进行中（含 90' 与伤停补时）不触发
  if (
    input.stage_kind === "regular_in_play" ||
    input.stage_kind === "paused_or_interrupted" ||
    input.stage_kind === "unknown"
  ) {
    return { action: "none", reason: `stage_${input.stage_kind}` };
  }

  // 若未缺后续阶段数据且已是 final，不走三分钟规则
  if (input.stage_kind === "final" && !input.missing_subsequent_phase_data) {
    return { action: "none", reason: "complete_final" };
  }

  // 已触发过则保持状态，走后台复查补齐逻辑
  if (existing?.triggered_at != null) {
    return { action: "none", reason: "already_triggered" };
  }

  const nowIso = now.toISOString();
  const fingerprint = buildProgressFingerprint(input);
  const regularScore = mergeScoreSegment(existing?.regular_score ?? null, input.trusted_regular_score, nowIso);
  const extraScore = mergeScoreSegment(existing?.extra_score ?? null, input.extra_score, nowIso);
  const penaltyScore = mergeScoreSegment(existing?.penalty_score ?? null, input.penalty_score, nowIso);

  if (existing === null || existing.last_progress_fingerprint !== fingerprint) {
    const nextState: BsdCupStallState = {
      stage_kind: input.stage_kind,
      anchor_at: nowIso,
      last_progress_at: nowIso,
      last_progress_fingerprint: fingerprint,
      regular_score: regularScore,
      extra_score: extraScore,
      penalty_score: penaltyScore,
      triggered_at: null,
      pending_verification: false,
      recheck_stage: 0,
      next_recheck_at: null,
    };
    return { action: "track_progress", elapsedMs: 0, nextState };
  }

  const anchorMs = Date.parse(existing.anchor_at);
  const elapsedMs = Number.isFinite(anchorMs) ? Math.max(0, now.getTime() - anchorMs) : 0;
  const refreshedState: BsdCupStallState = {
    ...existing,
    regular_score: regularScore,
    extra_score: extraScore,
    penalty_score: penaltyScore,
  };

  // 严格大于 180s 才触发：180s 整不触发，181s 触发
  if (elapsedMs <= BSD_CUP_STALL_THRESHOLD_MS) {
    return { action: "waiting", elapsedMs, nextState: refreshedState };
  }

  const hasTrustedRegularScore = regularScore !== null;
  if (config.mode === "shadow") {
    return {
      action: "shadow_trigger",
      elapsedMs,
      hasTrustedRegularScore,
      displayLabel: hasTrustedRegularScore ? BSD_CUP_FINISH_LABEL : BSD_CUP_PENDING_VERIFY_LABEL,
      annotation: hasTrustedRegularScore ? BSD_CUP_REGULAR_ANNOTATION : null,
      nextState: refreshedState,
    };
  }

  const nextRecheckAt = nextBsdCupRecheckAt(now, 0);
  const triggeredState: BsdCupStallState = {
    ...refreshedState,
    triggered_at: nowIso,
    pending_verification: !hasTrustedRegularScore,
    recheck_stage: 0,
    next_recheck_at: nextRecheckAt.toISOString(),
  };

  if (hasTrustedRegularScore && regularScore !== null) {
    return {
      action: "finish_with_regular_score",
      elapsedMs,
      regularScore,
      extraScore,
      penaltyScore,
      displayLabel: BSD_CUP_FINISH_LABEL,
      annotation: BSD_CUP_REGULAR_ANNOTATION,
      nextRecheckAt,
      nextState: triggeredState,
    };
  }

  return {
    action: "finish_pending_verification",
    elapsedMs,
    extraScore,
    penaltyScore,
    displayLabel: BSD_CUP_PENDING_VERIFY_LABEL,
    annotation: null,
    nextRecheckAt,
    nextState: triggeredState,
  };
}

export interface BsdCupLateDataResult {
  kind: "unchanged" | "filled_missing_segments" | "regular_score_conflict";
  nextState: BsdCupStallState;
  nextRecheckAt: Date;
  filledFields: Array<"regular_score" | "extra_score" | "penalty_score">;
}

/**
 * 显示完赛后的后台复查（5/15/60m -> 日常）对账：
 * - 迟到的加时/点球数据一致则补齐
 * - 迟到的常规终场比分与已确认常规比分冲突时告警复核，不覆盖已确认结果
 */
export function reconcileBsdCupLateData(
  state: BsdCupStallState,
  incoming: {
    trusted_regular_score: { home: number; away: number; source: string } | null;
    extra_score: { home: number; away: number; source: string } | null;
    penalty_score: { home: number; away: number; source: string } | null;
  },
  now: Date,
): BsdCupLateDataResult {
  const nowIso = now.toISOString();
  const nextStage = Math.min(state.recheck_stage + 1, BSD_CUP_POST_FINISH_RECHECK_OFFSETS_MS.length);
  const nextRecheckAt = nextBsdCupRecheckAt(now, nextStage);

  if (
    state.regular_score !== null &&
    incoming.trusted_regular_score !== null &&
    (state.regular_score.home !== incoming.trusted_regular_score.home ||
      state.regular_score.away !== incoming.trusted_regular_score.away)
  ) {
    return {
      kind: "regular_score_conflict",
      nextState: {
        ...state,
        recheck_stage: nextStage,
        next_recheck_at: nextRecheckAt.toISOString(),
      },
      nextRecheckAt,
      filledFields: [],
    };
  }

  const filledFields: Array<"regular_score" | "extra_score" | "penalty_score"> = [];
  let nextRegular = state.regular_score;
  let nextExtra = state.extra_score;
  let nextPenalty = state.penalty_score;

  if (nextRegular === null && incoming.trusted_regular_score !== null) {
    nextRegular = { ...incoming.trusted_regular_score, recorded_at: nowIso };
    filledFields.push("regular_score");
  }
  if (nextExtra === null && incoming.extra_score !== null) {
    nextExtra = { ...incoming.extra_score, recorded_at: nowIso };
    filledFields.push("extra_score");
  }
  if (nextPenalty === null && incoming.penalty_score !== null) {
    nextPenalty = { ...incoming.penalty_score, recorded_at: nowIso };
    filledFields.push("penalty_score");
  }

  const nextState: BsdCupStallState = {
    ...state,
    regular_score: nextRegular,
    extra_score: nextExtra,
    penalty_score: nextPenalty,
    pending_verification: nextRegular === null,
    recheck_stage: nextStage,
    next_recheck_at: nextRecheckAt.toISOString(),
  };

  return {
    kind: filledFields.length > 0 ? "filled_missing_segments" : "unchanged",
    nextState,
    nextRecheckAt,
    filledFields,
  };
}
