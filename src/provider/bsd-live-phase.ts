import {
  MatchLivePhase as LivePhase,
  type MatchLivePhase,
} from "../domain/enums.js";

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

function normalizePeriod(period: string | null | undefined): string | null {
  if (typeof period !== "string") return null;
  const normalized = period.trim().toUpperCase();
  return normalized === "" ? null : normalized;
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
  const period = normalizePeriod(input.period);
  const minute = normalizeMinute(input.current_minute);
  const injury = normalizeMinute(input.injury_time);

  if (status === "finished" || status === "aet") {
    if (input.has_penalty_shootout || period === "PEN" || period === "PENALTIES") {
      return result(LivePhase.PenFt, minute);
    }
    if (
      status === "aet" ||
      period === "AET" ||
      period === "EXTRATIME" ||
      input.has_extra_time_score === true
    ) {
      return result(LivePhase.Aet, minute);
    }
    return result(LivePhase.Ft, minute);
  }
  if (status === "penalties" || input.has_penalty_shootout || period === "PEN" || period === "PENALTIES") {
    return result(LivePhase.Penalties, minute);
  }
  if (status === "notstarted" || status === "upcoming") {
    return result(LivePhase.PreMatch);
  }

  if (period === "1H") {
    if (minute !== null && minute > 45) return result(LivePhase.FirstHalfStoppage, 45, minute - 45);
    if (minute === 45 && injury !== null && injury > 0) return result(LivePhase.FirstHalfStoppage, 45, injury);
    return result(LivePhase.FirstHalf, minute);
  }
  if (period === "ET_HT" || period === "ETHT") {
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
  if (status === "extratime" || period === "ET" || period === "AET" || period === "EXTRATIME") {
    if (minute === null) return result(LivePhase.EtFirstHalf, null);
    if (minute >= 91 && minute <= 105) {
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
