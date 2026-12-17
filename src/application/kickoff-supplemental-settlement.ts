/**
 * 纠错把已结算比赛上、原先未入账的取消预测恢复为 valid 后，补记结算明细。
 * 历史 Applied 明细保持原样。修正记在目标版本的结算单上，old_score 取上一笔 Applied 的 new_score。
 */
import { SCHEMA_VERSION, SettlementDocStatus, SettlementItemStatus } from "../domain/enums.js";
import { conflictError, internalError } from "../domain/errors.js";
import type { Prediction, SettlementItem } from "../domain/types.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import { assertCanonicalEvidenceApplying, CanonicalGroupMoved, lockCanonicalGroup } from "./canonical-lock.js";
import { applySettlementItemDelta, computeSettlementItemDelta, type SettlementItemDelta } from "./settlement.js";

function incomplete(message: string): never {
  throw conflictError("SUPPLEMENTAL_INCOMPLETE", message);
}

export async function settleRestoredUnbookedPredictions(
  repo: AppRepository,
  input: {
    match_id: string;
    prediction_ids: readonly string[];
    now: Date;
    evidence_version?: number | null;
  },
): Promise<void> {
  if (input.prediction_ids.length === 0) return;
  for (let canonicalAttempt = 0; canonicalAttempt < 3; canonicalAttempt += 1) {
    try {
      await repo.withTransaction(async (tx) => {
        const { match } = await lockCanonicalGroup(tx, input.match_id);
        if (input.evidence_version != null) {
          await assertCanonicalEvidenceApplying(tx, {
            match_id: input.match_id,
            evidence_version: input.evidence_version,
          });
        }
        if (match.settled_result_version < 1) incomplete("缺少已结算版本");
        const result = await tx.matchResults.findByMatchAndVersion(match.match_id, match.settled_result_version);
        if (result === null) incomplete("缺少赛果");
        const settlements = await tx.settlements.findByMatch(match.match_id);
        const settlement = settlements
          .filter((row) => row.status === SettlementDocStatus.Settled && row.result_version === match.settled_result_version)
          .sort((left, right) => Number(right.is_correction) - Number(left.is_correction))[0];
        if (settlement === undefined) incomplete("缺少结算单");
        const canonical = match.canonical_match_id ?? match.match_id;
        const priorApplied = await loadLatestAppliedItems(tx, settlements.map((row) => row.settlement_id));

        for (const predictionId of input.prediction_ids) {
          const prediction = await tx.predictions.findById(predictionId);
          if (prediction === null) incomplete("缺少预测");
          if ((prediction.canonical_match_id ?? prediction.match_id) !== canonical) incomplete("预测不属于本场");
          if (prediction.eligibility === "cancelled_early_start") incomplete("预测仍为取消");
          if (prediction.scoring_rule_version !== settlement.rule_version) incomplete("计分规则不一致");
          if (prediction.applied_result_version > result.result_version) incomplete("预测版本超前");

          const existing = await tx.settlementItems.findBySettlementAndPrediction(settlement.settlement_id, predictionId);
          if (
            existing !== null
            && existing.status === SettlementItemStatus.Applied
            && existing.source_result_version === result.result_version
            && prediction.applied_result_version === result.result_version
          ) {
            continue;
          }
          if (existing !== null && existing.status === SettlementItemStatus.Applied) {
            incomplete("已有 Applied 明细不能改写");
          }

          const delta = correctionDelta(prediction, result, priorApplied.get(predictionId) ?? null);
          let applied: Prediction;
          try {
            applied = applySettlementItemDelta(prediction, result.result_version, delta);
          } catch {
            incomplete("补不出合法明细");
          }
          await tx.predictions.update({ ...applied, updated_at: input.now });
          if (existing !== null && existing.status === SettlementItemStatus.Skipped) {
            await tx.settlementItems.update({
              ...existing,
              ...delta,
              source_result_version: result.result_version,
              status: SettlementItemStatus.Applied,
              applied_at: input.now,
              attempt_count: existing.attempt_count + 1,
              last_error_code: null,
              last_error_message: null,
              updated_at: input.now,
            });
          } else if (existing === null) {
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
          } else {
            incomplete("补不出合法明细");
          }
        }
      });
      return;
    } catch (error) {
      if (error instanceof CanonicalGroupMoved && canonicalAttempt < 2) continue;
      throw error;
    }
  }
  throw internalError("比赛 canonical 归属异常");
}

function correctionDelta(
  prediction: Prediction,
  result: { result_version: number; regular_home_score: number; regular_away_score: number },
  prior: SettlementItem | null,
): SettlementItemDelta {
  const delta = computeSettlementItemDelta(prediction, result, prediction.scoring_rule_version);
  if (prediction.applied_result_version === 0) {
    return { ...delta, valid_prediction_delta: 1 };
  }
  if (prior === null || prior.status !== SettlementItemStatus.Applied) incomplete("缺少上一笔 Applied 明细");
  if (prior.source_result_version >= result.result_version) incomplete("账本版本不递增");
  const oldScore = prior.new_score;
  return {
    ...delta,
    old_score: oldScore,
    score_delta: Number(delta.new_score) - Number(oldScore),
    old_wdl_hit: prior.new_wdl_hit,
    old_exact_hit: prior.new_exact_hit,
    valid_prediction_delta: 0,
  };
}

async function loadLatestAppliedItems(
  tx: UnitOfWork,
  settlementIds: readonly string[],
): Promise<Map<string, SettlementItem>> {
  const latest = new Map<string, SettlementItem>();
  for (const settlementId of settlementIds) {
    const items = await tx.settlementItems.findBySettlement(settlementId);
    for (const item of items) {
      if (item.status !== SettlementItemStatus.Applied) continue;
      const current = latest.get(item.prediction_id);
      if (current === undefined || item.source_result_version > current.source_result_version) {
        latest.set(item.prediction_id, item);
      }
    }
  }
  return latest;
}
