import { FIXED_CONFIG_V1 } from "../domain/config.js";
import {
  MatchScoreValue,
  SettlementDocStatus,
  SettlementItemStatus,
} from "../domain/enums.js";
import { conflictError, DomainError } from "../domain/errors.js";
import { calculateMatchScore } from "../domain/scoring.js";
import type {
  Match,
  MatchResult,
  Prediction,
  SettlementDoc,
  SettlementItem,
} from "../domain/types.js";
import type {
  LevelAppliedItemFact,
  LevelPredictionFact,
} from "../domain/levels.js";
import type { UnitOfWork } from "../infrastructure/repositories.js";
import { fetchByIds } from "./match-identity.js";

export interface AppliedSettlementFact {
  item: SettlementItem;
  prediction: Prediction;
  settlement: SettlementDoc;
  match: Match;
  result: MatchResult;
}

export function invalidLedger(message: string): DomainError {
  return new DomainError("INVALID_LEDGER", message);
}

export function activeSettlement(match: Match): boolean {
  return match.settlement_status === "settling" || match.settlement_status === "correcting";
}

function sameItemValue(item: SettlementItem, fact: ReturnType<typeof calculateMatchScore>): boolean {
  return (
    item.new_score === fact.match_score &&
    item.new_wdl_hit === fact.wdl_hit &&
    item.new_exact_hit === fact.exact_hit
  );
}

function validIntegerRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * 读取并校验目标范围内的 applied ledger。预测上的当前结算字段只用于身份/原始比分，
 * 不参与聚合；每个 item 的新值由 immutable match_results 重新校验。
 */
export async function loadAppliedSettlementFacts(
  tx: UnitOfWork,
  items: readonly SettlementItem[],
  options: { skipActiveSettlement?: boolean } = {},
): Promise<AppliedSettlementFact[]> {
  const facts: AppliedSettlementFact[] = [];
  const settlementCache = new Map<string, SettlementDoc | null>();
  const matchCache = new Map<string, Match | null>();
  const matchResultCache = new Map<string, MatchResult | null>();
  const predictionCache = new Map<string, Prediction | null>();

  if (tx.settlements.findByIds !== undefined) {
    const settlementIds = [...new Set(items.map((item) => item.settlement_id))];
    if (settlementIds.length > 1) {
      const loadedSettlements = await fetchByIds(tx.settlements, settlementIds);
      for (const id of settlementIds) {
        settlementCache.set(id, loadedSettlements.get(id) ?? null);
      }
      if (tx.matches.findByIds !== undefined) {
        const matchIds = [...new Set(
          [...loadedSettlements.values()].map((settlement) => settlement.match_id),
        )];
        if (matchIds.length > 1) {
          const loadedMatches = await fetchByIds(tx.matches, matchIds);
          for (const id of matchIds) {
            matchCache.set(id, loadedMatches.get(id) ?? null);
          }
        }
      }
    }
  }
  if (tx.predictions.findByIds !== undefined) {
    const predictionIds = [...new Set(items.map((item) => item.prediction_id))];
    if (predictionIds.length > 1) {
      const loadedPredictions = await fetchByIds(tx.predictions, predictionIds);
      for (const id of predictionIds) {
        predictionCache.set(id, loadedPredictions.get(id) ?? null);
      }
    }
  }

  const loadSettlement = async (settlementId: string): Promise<SettlementDoc | null> => {
    if (settlementCache.has(settlementId)) {
      return settlementCache.get(settlementId) ?? null;
    }
    const found = await tx.settlements.findById(settlementId);
    settlementCache.set(settlementId, found);
    return found;
  };

  const loadMatch = async (matchId: string): Promise<Match | null> => {
    if (matchCache.has(matchId)) {
      return matchCache.get(matchId) ?? null;
    }
    const found = await tx.matches.findById(matchId);
    matchCache.set(matchId, found);
    return found;
  };

  const loadMatchResult = async (matchId: string, resultVersion: number): Promise<MatchResult | null> => {
    const cacheKey = `${matchId}\u0000${resultVersion}`;
    if (matchResultCache.has(cacheKey)) {
      return matchResultCache.get(cacheKey) ?? null;
    }
    const found = await tx.matchResults.findByMatchAndVersion(matchId, resultVersion);
    matchResultCache.set(cacheKey, found);
    return found;
  };

  const loadPrediction = async (predictionId: string): Promise<Prediction | null> => {
    if (predictionCache.has(predictionId)) {
      return predictionCache.get(predictionId) ?? null;
    }
    const found = await tx.predictions.findById(predictionId);
    predictionCache.set(predictionId, found);
    return found;
  };

  for (const item of items) {
    if (item.status !== SettlementItemStatus.Applied) {
      throw invalidLedger(`rebuild 输入包含非 applied item（prediction_id=${item.prediction_id}）`);
    }
    if (
      item.score_delta !== item.new_score - item.old_score ||
      (item.valid_prediction_delta !== 0 && item.valid_prediction_delta !== 1) ||
      (item.old_exact_hit && !item.old_wdl_hit) ||
      (item.new_exact_hit && !item.new_wdl_hit)
    ) {
      throw invalidLedger(`settlement item invariant 失败（prediction_id=${item.prediction_id}）`);
    }

    const settlement = await loadSettlement(item.settlement_id);
    if (settlement === null) {
      throw invalidLedger(`applied item 缺少 settlement（prediction_id=${item.prediction_id}）`);
    }
    if (settlement.result_version !== item.source_result_version) {
      throw invalidLedger(`item 与 settlement result_version 不一致（prediction_id=${item.prediction_id}）`);
    }

    const match = await loadMatch(settlement.match_id);
    if (match === null) {
      throw invalidLedger(`applied item 缺少 match（prediction_id=${item.prediction_id}）`);
    }
    if (activeSettlement(match)) {
      if (options.skipActiveSettlement === true) {
        continue;
      }
      throw conflictError(
        "SETTLEMENT_ALREADY_RUNNING",
        `applied item 所属比赛正在结算（prediction_id=${item.prediction_id}）`,
        { match_id: match.match_id },
      );
    }
    if (match.scoring_rule_version !== settlement.rule_version) {
      throw invalidLedger(`match 与 settlement rule_version 不一致（prediction_id=${item.prediction_id}）`);
    }
    if (
      !Number.isInteger(match.result_version) ||
      match.result_version < item.source_result_version
    ) {
      throw invalidLedger(`item 超过 match 当前 result_version（prediction_id=${item.prediction_id}）`);
    }

    const result = await loadMatchResult(match.match_id, item.source_result_version);
    if (result === null) {
      throw invalidLedger(`applied item 缺少 match_results 版本（prediction_id=${item.prediction_id}）`);
    }
    if (result.match_id !== match.match_id || result.result_version !== item.source_result_version) {
      throw invalidLedger(`match_results 与 item 版本不一致（prediction_id=${item.prediction_id}）`);
    }
    if (
      !validIntegerRange(
        result.regular_home_score,
        FIXED_CONFIG_V1.FINAL_SCORE_MIN,
        FIXED_CONFIG_V1.FINAL_SCORE_MAX,
      ) ||
      !validIntegerRange(
        result.regular_away_score,
        FIXED_CONFIG_V1.FINAL_SCORE_MIN,
        FIXED_CONFIG_V1.FINAL_SCORE_MAX,
      )
    ) {
      throw invalidLedger(`match_results 正式比分非法（prediction_id=${item.prediction_id}）`);
    }

    const prediction = await loadPrediction(item.prediction_id);
    if (prediction !== null && prediction.eligibility === "cancelled_early_start") {
      // 提前开赛取消资格：重建从有效记录重算，不再叠加历史负差量。
      continue;
    }
    if (
      prediction === null ||
      prediction.user_id !== item.user_id ||
      (prediction.canonical_match_id ?? prediction.match_id) !== (match.canonical_match_id ?? match.match_id) ||
      prediction.scoring_rule_version !== settlement.rule_version
    ) {
      throw invalidLedger(`applied item 与 prediction 不一致（prediction_id=${item.prediction_id}）`);
    }
    if (
      !validIntegerRange(
        prediction.pred_home_score,
        FIXED_CONFIG_V1.PREDICTION_SCORE_MIN,
        FIXED_CONFIG_V1.PREDICTION_SCORE_MAX,
      ) ||
      !validIntegerRange(
        prediction.pred_away_score,
        FIXED_CONFIG_V1.PREDICTION_SCORE_MIN,
        FIXED_CONFIG_V1.PREDICTION_SCORE_MAX,
      )
    ) {
      throw invalidLedger(`prediction 原始比分非法（prediction_id=${item.prediction_id}）`);
    }

    let calculated: ReturnType<typeof calculateMatchScore>;
    try {
      calculated = calculateMatchScore(
        prediction,
        result,
        prediction.scoring_rule_version,
      );
    } catch {
      throw invalidLedger(`prediction 或 match_results 比分非法（prediction_id=${item.prediction_id}）`);
    }
    if (!sameItemValue(item, calculated)) {
      throw invalidLedger(`item new 值与正式赛果不一致（prediction_id=${item.prediction_id}）`);
    }

    facts.push({ item, prediction, settlement, match, result });
  }

  const byPrediction = new Map<string, AppliedSettlementFact[]>();
  for (const fact of facts) {
    const list = byPrediction.get(fact.item.prediction_id) ?? [];
    list.push(fact);
    byPrediction.set(fact.item.prediction_id, list);
  }

  for (const [predictionId, list] of byPrediction) {
    list.sort((a, b) => a.item.source_result_version - b.item.source_result_version);
    let previous: SettlementItem | null = null;
    for (const fact of list) {
      const item = fact.item;
      if (previous === null) {
        if (
          item.old_score !== MatchScoreValue.Miss ||
          item.old_wdl_hit ||
          item.old_exact_hit ||
          item.valid_prediction_delta !== 1
        ) {
          throw invalidLedger(`prediction 的 applied ledger 首笔不合法（prediction_id=${predictionId}）`);
        }
      } else if (
        item.source_result_version === previous.source_result_version ||
        item.old_score !== previous.new_score ||
        item.old_wdl_hit !== previous.new_wdl_hit ||
        item.old_exact_hit !== previous.new_exact_hit ||
        item.valid_prediction_delta !== 0
      ) {
        throw invalidLedger(`prediction 的 applied ledger 版本链断裂（prediction_id=${predictionId}）`);
      }
      previous = item;
    }
  }

  return facts;
}

function isIncompleteCorrection(fact: AppliedSettlementFact): boolean {
  return (
    fact.settlement.is_correction &&
    (fact.settlement.status !== SettlementDocStatus.Settled ||
      fact.settlement.settled_at === null)
  );
}

export function buildReplayFacts(facts: readonly AppliedSettlementFact[]): {
  facts: LevelPredictionFact[];
  correctionSettledAts: Date[];
} {
  const byPrediction = new Map<string, LevelPredictionFact>();
  const corrections = new Map<string, Date>();
  for (const fact of facts) {
    // failed / 未完成修正单的 applied item 已计入统计缓存但尚未完成等级重评，
    // 回放必须隔离其事实，避免 INVALID_LEDGER 并使重试完成后再统一重放。
    if (isIncompleteCorrection(fact)) {
      continue;
    }
    if (fact.match.period_anchor_at === null || fact.item.applied_at === null) {
      throw invalidLedger(`applied item 缺少 applied_at 或 period_anchor_at（prediction_id=${fact.item.prediction_id}）`);
    }
    let prediction = byPrediction.get(fact.item.prediction_id);
    if (prediction === undefined) {
      prediction = {
        prediction_id: fact.item.prediction_id,
        match_id: fact.match.match_id,
        league_id: fact.match.league_id,
        period_anchor_at: fact.match.period_anchor_at,
        applied_items: [],
      };
      byPrediction.set(fact.item.prediction_id, prediction);
    } else if (
      prediction.match_id !== fact.match.match_id ||
      prediction.period_anchor_at.getTime() !== fact.match.period_anchor_at.getTime()
    ) {
      throw invalidLedger(`同一 prediction 的 match 事实不一致（prediction_id=${fact.item.prediction_id}）`);
    }
    (prediction.applied_items as LevelAppliedItemFact[]).push({
      applied_at: fact.item.applied_at,
      valid_prediction_delta: fact.item.valid_prediction_delta,
      source_result_version: fact.item.source_result_version,
      new_score: fact.item.new_score,
      score_delta: fact.item.score_delta,
    });
    if (fact.settlement.is_correction) {
      if (fact.settlement.settled_at === null) {
        throw invalidLedger(`correction settlement 缺少 settled_at（settlement_id=${fact.settlement.settlement_id}）`);
      }
      corrections.set(fact.settlement.settlement_id, fact.settlement.settled_at);
    }
  }
  return {
    facts: [...byPrediction.values()],
    correctionSettledAts: [...corrections.values()],
  };
}

export function assertStatsAggregationPorts(tx: UnitOfWork): asserts tx is UnitOfWork & {
  userSeasonStats: NonNullable<UnitOfWork["userSeasonStats"]>;
  levelHistory: NonNullable<UnitOfWork["levelHistory"]>;
} {
  if (tx.userSeasonStats === undefined || tx.levelHistory === undefined) {
    throw new DomainError("INTERNAL_ERROR", "stats rebuild 缺少聚合 repository ports");
  }
}

export function assertRankingPort(tx: UnitOfWork): asserts tx is UnitOfWork & {
  rankings: NonNullable<UnitOfWork["rankings"]>;
} {
  if (tx.rankings === undefined) {
    throw new DomainError("INTERNAL_ERROR", "ranking rebuild 缺少 rankings repository port");
  }
}
