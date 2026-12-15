/**
 * 纠错把已结算比赛上、原先未入账的取消预测恢复为 valid 后，补记一条已应用结算明细。
 * 重建统计只认 applied item，因此必须在 rebuild 之前写入。
 */
import { SCHEMA_VERSION, SettlementDocStatus, SettlementItemStatus } from "../domain/enums.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { applySettlementItemDelta, computeSettlementItemDelta } from "./settlement.js";

export async function settleRestoredUnbookedPredictions(
  repo: AppRepository,
  input: { match_id: string; prediction_ids: readonly string[]; now: Date },
): Promise<void> {
  if (input.prediction_ids.length === 0) return;
  await repo.withTransaction(async (tx) => {
    const match = await tx.matches.findById(input.match_id);
    if (match === null || match.result_version < 1) return;
    const result = await tx.matchResults.findByMatchAndVersion(match.match_id, match.result_version);
    if (result === null) return;
    const settlements = await tx.settlements.findByMatch(match.match_id);
    const settlement = settlements
      .filter((row) => row.status === SettlementDocStatus.Settled && row.result_version === match.result_version)
      .sort((left, right) => Number(right.is_correction) - Number(left.is_correction))[0];
    if (settlement === undefined) return;
    for (const predictionId of input.prediction_ids) {
      const prediction = await tx.predictions.findById(predictionId);
      if (prediction === null) continue;
      if (prediction.eligibility === "cancelled_early_start") continue;
      if (prediction.applied_result_version !== 0) continue;
      if (prediction.scoring_rule_version !== settlement.rule_version) continue;
      const existing = await tx.settlementItems.findBySettlementAndPrediction(settlement.settlement_id, predictionId);
      if (existing !== null) continue;
      const delta = computeSettlementItemDelta(prediction, result, prediction.scoring_rule_version);
      const applied = applySettlementItemDelta(prediction, result.result_version, delta);
      await tx.predictions.update({ ...applied, updated_at: input.now });
      await tx.settlementItems.insert({
        schema_version: SCHEMA_VERSION,
        settlement_id: settlement.settlement_id,
        prediction_id: prediction.prediction_id,
        user_id: prediction.user_id,
        ...delta,
        source_result_version: result.result_version,
        status: SettlementItemStatus.Applied,
        applied_at: input.now,
        attempt_count: 1,
        last_error_code: null,
        last_error_message: null,
        created_at: input.now,
        updated_at: input.now,
      });
    }
  });
}
