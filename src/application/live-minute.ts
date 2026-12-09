import { MatchLivePhase, MatchStatus } from "../domain/enums.js";

/**
 * 直播分钟数本地推算。
 *
 * 上游每分钟只给一次 `display_minute`，直接展示会固定滞后 0–60s。
 * 轮询时按 `(now - 已过分钟数)` 反推 `period_started_at`，读接口时再用
 * `now - period_started_at` 推算当前分钟，从而消除轮询间隔带来的整分钟滞后。
 */
const PHASE_BASE_MINUTE: Partial<Record<MatchLivePhase, number>> = {
  [MatchLivePhase.FirstHalf]: 1,
  [MatchLivePhase.SecondHalf]: 46,
  [MatchLivePhase.EtFirstHalf]: 91,
  [MatchLivePhase.EtSecondHalf]: 106,
};

const PHASE_END_MINUTE: Partial<Record<MatchLivePhase, number>> = {
  [MatchLivePhase.FirstHalf]: 45,
  [MatchLivePhase.SecondHalf]: 90,
  [MatchLivePhase.EtFirstHalf]: 105,
  [MatchLivePhase.EtSecondHalf]: 120,
};

export interface LiveMinuteState {
  match_status?: MatchStatus | null;
  live_phase?: MatchLivePhase | null;
  display_minute?: number | null;
  period_started_at?: Date | null;
}

/** 直播期间 period_started_at 的允许抖动；小于该值不重复写库。 */
export const PERIOD_START_REWRITE_THRESHOLD_MS = 90_000;

/**
 * 阶段顺序：只允许前进或停在同态，防止上游 `halftime→first_half`、
 * `et_first_half→et_halftime` 之类的倒退把展示打回上一阶段。
 */
const PHASE_ORDER: Partial<Record<MatchLivePhase, number>> = {
  [MatchLivePhase.PreMatch]: 0,
  [MatchLivePhase.FirstHalf]: 1,
  [MatchLivePhase.FirstHalfStoppage]: 2,
  [MatchLivePhase.Halftime]: 3,
  [MatchLivePhase.SecondHalf]: 4,
  [MatchLivePhase.SecondHalfStoppage]: 5,
  [MatchLivePhase.EtFirstHalf]: 6,
  [MatchLivePhase.EtFirstHalfStoppage]: 7,
  [MatchLivePhase.EtHalftime]: 8,
  [MatchLivePhase.EtSecondHalf]: 9,
  [MatchLivePhase.EtSecondHalfStoppage]: 10,
  [MatchLivePhase.Penalties]: 11,
  [MatchLivePhase.Ft]: 12,
  [MatchLivePhase.Aet]: 12,
  [MatchLivePhase.PenFt]: 12,
};

/** 开球前允许放行 live 的容忍窗口：2 分钟（真实早开球或时钟偏差）。 */
export const LIVE_KICKOFF_GRACE_MS = 2 * 60_000;

export interface LiveStateAdvance {
  live_phase: MatchLivePhase | null;
  display_minute: number | null;
}

/** scheduled → live 的硬闸门：开球前 2 分钟之外一律拒绝上游假 live。 */
export function isLiveKickoffAllowed(kickoffAt: Date, now: Date): boolean {
  return now.getTime() >= kickoffAt.getTime() - LIVE_KICKOFF_GRACE_MS;
}

/**
 * 单调状态机：null 不得覆盖已有阶段；已有阶段不得倒退；
 * 同一阶段内分钟不允许回退（例如 et_first_half 内 105→92），
 * 但在阶段切换（含补时口径切换）时允许合法跳变。
 */
export function advanceLiveState(
  previousPhase: MatchLivePhase | null | undefined,
  previousMinute: number | null | undefined,
  nextPhase: MatchLivePhase | null | undefined,
  nextMinute: number | null | undefined,
): LiveStateAdvance {
  const prevPhase = previousPhase ?? null;
  const next = nextPhase ?? null;
  const prevMinute = typeof previousMinute === "number" && Number.isFinite(previousMinute)
    ? previousMinute
    : null;
  const candidateMinute = typeof nextMinute === "number" && Number.isFinite(nextMinute)
    ? nextMinute
    : null;

  if (next === null) {
    // 阶段不变时也要走分钟防回退：上游把 105→92 与 phase=null 一起发来时，
    // 不能绕过同阶段的单调校验。
    if (prevPhase === MatchLivePhase.Halftime || prevPhase === MatchLivePhase.EtHalftime) {
      return { live_phase: prevPhase, display_minute: prevMinute };
    }
    if (prevMinute !== null && candidateMinute !== null && candidateMinute < prevMinute) {
      return { live_phase: prevPhase, display_minute: prevMinute };
    }
    return { live_phase: prevPhase, display_minute: candidateMinute ?? prevMinute };
  }
  if (prevPhase === null) {
    return { live_phase: next, display_minute: candidateMinute };
  }
  const prevOrder = PHASE_ORDER[prevPhase];
  const nextOrder = PHASE_ORDER[next];
  if (prevOrder !== undefined && nextOrder !== undefined && nextOrder < prevOrder) {
    return { live_phase: prevPhase, display_minute: prevMinute };
  }
  if (next === prevPhase && prevMinute !== null && candidateMinute !== null && candidateMinute < prevMinute) {
    return { live_phase: prevPhase, display_minute: prevMinute };
  }
  return { live_phase: next, display_minute: candidateMinute };
}

/**
 * 是否需要改写 period_started_at：
 * 首次写入、相位切换、或新旧锚点偏差 >= 90s 时才写，避免每分钟无谓更新。
 */
export function shouldReplacePeriodStartedAt(
  previous: Date | null | undefined,
  next: Date | null,
  phaseChanged: boolean,
): boolean {
  if (next === null) return false;
  if (!(previous instanceof Date) || !Number.isFinite(previous.getTime())) return true;
  return phaseChanged ||
    Math.abs(next.getTime() - previous.getTime()) >= PERIOD_START_REWRITE_THRESHOLD_MS;
}

/** 由上游分钟数反推该半场开始时间；相位/分钟不适用时返回 null。 */
export function derivePeriodStartedAt(
  phase: MatchLivePhase | null | undefined,
  displayMinute: number | null | undefined,
  now: Date,
): Date | null {
  if (phase == null || typeof displayMinute !== "number" || !Number.isFinite(displayMinute)) {
    return null;
  }
  const base = PHASE_BASE_MINUTE[phase];
  if (base === undefined || !Number.isInteger(displayMinute) || displayMinute < base) {
    return null;
  }
  return new Date(now.getTime() - (displayMinute - base) * 60_000);
}

/** 读接口时按已过时间推算分钟；无推算依据时回落到落库值。 */
export function resolveDisplayMinute(
  match: LiveMinuteState,
  now: Date,
): number | null {
  const stored = typeof match.display_minute === "number" && Number.isFinite(match.display_minute)
    ? match.display_minute
    : null;
  // 只有直播态才允许按时钟推算；延期/取消/腰斩后继续推算会把分钟推到半场上限。
  if (match.match_status !== MatchStatus.Live) return stored;
  const phase = match.live_phase ?? null;
  const base = phase === null ? undefined : PHASE_BASE_MINUTE[phase];
  const started = match.period_started_at;
  if (
    base === undefined ||
    !(started instanceof Date) ||
    !Number.isFinite(started.getTime())
  ) {
    return stored;
  }
  const elapsed = Math.max(0, Math.floor((now.getTime() - started.getTime()) / 60_000));
  const end = PHASE_END_MINUTE[phase as MatchLivePhase] ?? base + elapsed;
  const computed = Math.min(end, base + elapsed);
  return stored === null ? computed : Math.max(stored, computed);
}
