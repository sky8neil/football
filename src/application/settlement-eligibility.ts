import { conflictError } from "../domain/errors.js";
import type { Match, Prediction } from "../domain/types.js";

/** 5.2(2)：资格状态 pending/applying 时阻断结算/更正/重试；证据版本冲突回滚重读。 */
export function assertMatchEligibleForSettlement(match: Match, prediction?: Prediction | null): void {
  if (match.eligibility_state === "pending" || match.eligibility_state === "applying") {
    throw conflictError("MATCH_ELIGIBILITY_PENDING", "比赛实际开球资格待核实或正在应用取消", {
      match_id: match.match_id,
      eligibility_state: match.eligibility_state,
    });
  }
  if (
    prediction !== undefined && prediction !== null &&
    prediction.evidence_version !== undefined &&
    match.evidence_version !== undefined &&
    prediction.evidence_version !== match.evidence_version &&
    prediction.eligibility === "cancelled_early_start"
  ) {
    throw conflictError("ELIGIBILITY_VERSION_CONFLICT", "预测资格版本与比赛证据版本冲突", {
      match_id: match.match_id,
      prediction_id: prediction.prediction_id,
    });
  }
}
