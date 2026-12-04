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
