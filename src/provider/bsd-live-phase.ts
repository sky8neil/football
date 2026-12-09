import {
  MatchLivePhase as LivePhase,
  type MatchLivePhase,
} from "../domain/enums.js";
import { bsdPeriodFromStatus, normalizeBsdPeriod, type BsdCanonicalPeriod } from "./bsd-period.js";

export interface BsdLivePhaseInput {
  status: string;
  period?: string | null;
  current_minute?: number | null;
  injury_time?: number | null;
  has_penalty_shootout: boolean;
  has_extra_time_score?: boolean;
}

export interface BsdLivePhaseResult {
  live_phase: MatchLivePhase | null;
  display_minute: number | null;
  stoppage_time: number | null;
}

function normalizeMinute(minute: number | null | undefined): number | null {
  if (typeof minute !== "number" || !Number.isFinite(minute) || minute < 0) return null;
  return minute;
}

function result(
  live_phase: MatchLivePhase | null,
  display_minute: number | null = null,
  stoppage_time: number | null = null,
): BsdLivePhaseResult {
  return { live_phase, display_minute, stoppage_time };
}

export function deriveBsdLivePhase(input: BsdLivePhaseInput): BsdLivePhaseResult {
  const status = input.status.trim().toLowerCase();
  const period: BsdCanonicalPeriod | null =
    normalizeBsdPeriod(input.period) ?? bsdPeriodFromStatus(status);
  const minute = normalizeMinute(input.current_minute);
  const injury = normalizeMinute(input.injury_time);

  if (status === "finished" || status === "aet") {
    if (input.has_penalty_shootout || period === "PEN") {
      return result(LivePhase.PenFt, minute);
    }
    if (
      status === "aet" ||
      period === "ET" ||
      input.has_extra_time_score === true
    ) {
      return result(LivePhase.Aet, minute);
    }
    return result(LivePhase.Ft, minute);
  }
  if (status === "penalties" || input.has_penalty_shootout || period === "PEN") {
    return result(LivePhase.Penalties, minute);
  }
  if (status === "notstarted" || status === "upcoming" || status === "delayed") {
    return result(LivePhase.PreMatch);
  }

  if (period === null) {
    // 仅对真正的进行中状态做分钟兜底；postponed/cancelled/abandoned 等即使带
    // 残留 current_minute 也不得推断出直播阶段。
    const inProgress =
      status === "live" ||
      status === "inprogress" ||
      status === "in_play" ||
      status === "playing";
    if (!inProgress || minute === null) return result(null);
    // <=45 → 1H，46-90 → 2H，91-105 → ET1，>105 → ET2。
    if (minute <= 45) return result(LivePhase.FirstHalf, minute);
    if (minute <= 90) return result(LivePhase.SecondHalf, minute);
    if (minute <= 105) return result(LivePhase.EtFirstHalf, minute);
    return result(LivePhase.EtSecondHalf, minute);
  }
  if (period === "1H") {
    if (minute !== null && minute > 45) return result(LivePhase.FirstHalfStoppage, 45, minute - 45);
    if (minute === 45 && injury !== null && injury > 0) return result(LivePhase.FirstHalfStoppage, 45, injury);
    return result(LivePhase.FirstHalf, minute);
  }
  if (period === "ET_HT") {
    return result(LivePhase.EtHalftime);
  }
  if (period === "HT") {
    if (status === "extratime" || (minute !== null && minute >= 91) || input.has_extra_time_score === true) {
      return result(LivePhase.EtHalftime);
    }
    return result(LivePhase.Halftime);
  }
  if (period === "2H") {
    if (minute !== null && minute > 90) return result(LivePhase.SecondHalfStoppage, 90, minute - 90);
    if (minute === 90 && injury !== null && injury > 0) return result(LivePhase.SecondHalfStoppage, 90, injury);
    return result(LivePhase.SecondHalf, minute);
  }
  if (status === "extratime" || period === "ET") {
    if (minute === null) return result(LivePhase.EtFirstHalf, null);
    if (minute >= 90 && minute <= 105) {
      if (minute === 105 && injury !== null && injury > 0) {
        return result(LivePhase.EtFirstHalfStoppage, 105, injury);
      }
      return result(LivePhase.EtFirstHalf, minute);
    }
    if (minute >= 106 && minute <= 120) {
      if (minute === 120 && injury !== null && injury > 0) {
        return result(LivePhase.EtSecondHalfStoppage, 120, injury);
      }
      return result(LivePhase.EtSecondHalf, minute);
    }
    if (minute > 120) return result(LivePhase.EtSecondHalfStoppage, 120, minute - 120);
    return result(null);
  }
  return result(null);
}
