import { MatchStatus, SettlementStatus, type SyncJobType } from "../domain/enums.js";
import type { Anomaly, Match } from "../domain/types.js";
import { isMatchReviewEligible } from "./anomaly-persistence.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface ActiveWindowOptions {
  /** 仅用于 post_finish_verify 超 24h 每日兜底：由持久化调度状态按 UTC 日决定是否到期。 */
  includeOverdueDailyFallback?: boolean;
  /** 仅用于 post_finish_verify：按有效 match_id 提供的 open blocking 异常，用于单场复核冷却过滤。 */
  openBlockingAnomaliesByMatch?: ReadonlyMap<string, readonly Anomaly[]>;
}

export function activeWindow(
  matches: readonly Match[],
  now: Date,
  jobType: SyncJobType,
  options?: ActiveWindowOptions,
): Match[] {
  const current = now.getTime();
  return matches.filter((match) => {
    if (match.superseded_by != null) return false;
    const kickoff = match.kickoff_at.getTime();
    const elapsed = current - kickoff;
    if (jobType === "near_match") {
      const untilKickoff = kickoff - current;
      return match.match_status === MatchStatus.Scheduled &&
        untilKickoff > 2 * HOUR_MS && untilKickoff <= 24 * HOUR_MS;
    }
    if (jobType === "live_match") {
      const withinLiveWindow = kickoff >= current - 6 * HOUR_MS &&
        kickoff <= current + 2 * HOUR_MS;
      return withinLiveWindow &&
        (match.match_status === MatchStatus.Live || match.match_status === MatchStatus.Scheduled);
    }
    if (jobType === "post_finish_verify") {
      if ((match.match_status === MatchStatus.Scheduled || match.match_status === MatchStatus.Live) && elapsed > 6 * HOUR_MS) return false;
      const awaitingFirstSettlement = match.settlement_status === SettlementStatus.Pending ||
        match.settlement_status === SettlementStatus.Waiting;
      const postFinishDue = match.match_status === MatchStatus.Finished ||
        match.finish_detected_at !== null || elapsed >= 105 * MINUTE_MS;
      const withinHighFrequencyWindow = elapsed <= 24 * HOUR_MS;
      const dailyFallbackDue = options?.includeOverdueDailyFallback ??
        (now.getUTCHours() === 0 && now.getUTCMinutes() === 0);
      const dailyFallbackTick = elapsed > 24 * HOUR_MS && dailyFallbackDue;
      if (!(awaitingFirstSettlement && postFinishDue && (withinHighFrequencyWindow || dailyFallbackTick))) {
        return false;
      }
      const matchAnomalies = options?.openBlockingAnomaliesByMatch?.get(match.match_id);
      if (matchAnomalies !== undefined && !isMatchReviewEligible(matchAnomalies, now).eligible) {
        return false;
      }
      return true;
    }
    if (jobType === "stale_recovery") {
      return (match.match_status === MatchStatus.Scheduled || match.match_status === MatchStatus.Live) && elapsed > 6 * HOUR_MS;
    }
    return false;
  });
}
