import { describe, expect, it } from "vitest";
import {
  MatchScoreValue,
  ResultSource,
  SCHEMA_VERSION,
  SettlementDocStatus,
  SettlementItemStatus,
  SettlementPhase,
  SettlementStatus,
} from "../domain/enums.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { Match, MatchResult, Prediction, SettlementDoc, SettlementItem } from "../domain/types.js";
import { settleRestoredUnbookedPredictions } from "./kickoff-supplemental-settlement.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000501";
const USER_ID = "00000000-0000-4000-8000-000000000001";
const PREDICTION_ID = "00000000-0000-4000-8000-000000000601";

function match(): Match {
  return {
    schema_version: SCHEMA_VERSION,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: "00000000-0000-4000-8000-000000000302",
    away_team_id: "00000000-0000-4000-8000-000000000303",
    kickoff_at: new Date("2026-12-15T11:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-12-15T10:50:00.000Z"),
    prediction_closed_at: new Date("2026-12-15T11:00:00.000Z"),
    period_anchor_at: new Date("2026-12-15T11:00:00.000Z"),
    match_status: "finished",
    settlement_status: SettlementStatus.Settled,
    regular_home_score: 1,
    regular_away_score: 0,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    result_version: 2,
    settled_result_version: 2,
    result_source: ResultSource.Provider,
    scoring_rule_version: "scoring_v1",
    finish_detected_at: NOW,
    settled_at: NOW,
    evidence_version: 2,
    eligibility_state: "applying",
    created_at: NOW,
    updated_at: NOW,
  };
}

function prediction(): Prediction {
  return {
    schema_version: SCHEMA_VERSION,
    prediction_id: PREDICTION_ID,
    user_id: USER_ID,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    idempotency_key: "00000000-0000-4000-8000-000000000701",
    pred_home_score: 1,
    pred_away_score: 0,
    derived_result: "HOME",
    submitted_at: NOW,
    scoring_rule_version: "scoring_v1",
    match_score: MatchScoreValue.Miss,
    wdl_hit: false,
    exact_hit: false,
    applied_result_version: 1,
    eligibility: "valid",
    created_at: NOW,
    updated_at: NOW,
  };
}

function result(version: number, home: number, away: number): MatchResult {
  return {
    schema_version: SCHEMA_VERSION,
    match_id: MATCH_ID,
    result_version: version,
    regular_home_score: home,
    regular_away_score: away,
    source: ResultSource.Provider,
    provider_status: "FT",
    admin_id: null,
    reason: null,
    created_at: NOW,
  };
}

function settlement(id: string, version: number): SettlementDoc {
  return {
    schema_version: SCHEMA_VERSION,
    settlement_id: id,
    match_id: MATCH_ID,
    result_version: version,
    rule_version: "scoring_v1",
    status: SettlementDocStatus.Settled,
    phase: SettlementPhase.Done,
    is_correction: version > 1,
    started_at: NOW,
    settled_at: NOW,
    attempt_count: 1,
    last_error_code: null,
    last_error_message: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

function appliedItem(settlementId: string, version: number, score: 0 | 3 | 12): SettlementItem {
  return {
    schema_version: SCHEMA_VERSION,
    settlement_id: settlementId,
    prediction_id: PREDICTION_ID,
    user_id: USER_ID,
    old_score: MatchScoreValue.Miss,
    new_score: score,
    score_delta: score,
    old_wdl_hit: false,
    new_wdl_hit: score > 0,
    old_exact_hit: false,
    new_exact_hit: score === 12,
    valid_prediction_delta: 1,
    source_result_version: version,
    status: SettlementItemStatus.Applied,
    applied_at: NOW,
    attempt_count: 1,
    last_error_code: null,
    last_error_message: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

describe("settleRestoredUnbookedPredictions", () => {
  it("keeps the v1 applied item and books a +9 correction on v2", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(match());
    await repo.matchResults.insert(result(2, 1, 0));
    await repo.settlements.insert(settlement("s1", 1));
    await repo.settlements.insert(settlement("s2", 2));
    await repo.settlementItems.insert(appliedItem("s1", 1, MatchScoreValue.WdlHit));
    await repo.predictions.insert(prediction());

    await settleRestoredUnbookedPredictions(repo, {
      match_id: MATCH_ID,
      prediction_ids: [PREDICTION_ID],
      now: NOW,
      evidence_version: 2,
    });

    const v1 = await repo.settlementItems.findBySettlementAndPrediction("s1", PREDICTION_ID);
    const v2 = await repo.settlementItems.findBySettlementAndPrediction("s2", PREDICTION_ID);
    const stored = await repo.predictions.findById(PREDICTION_ID);
    expect(v1).toMatchObject({ new_score: 3, valid_prediction_delta: 1, source_result_version: 1, status: "applied" });
    expect(v2).toMatchObject({
      old_score: 3,
      new_score: 12,
      score_delta: 9,
      valid_prediction_delta: 0,
      source_result_version: 2,
      status: "applied",
    });
    expect(stored).toMatchObject({ applied_result_version: 2, match_score: 12 });
  });


  it("throws SUPPLEMENTAL_INCOMPLETE when the settled result is missing", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(match());
    await repo.predictions.insert(prediction());
    await expect(settleRestoredUnbookedPredictions(repo, {
      match_id: MATCH_ID,
      prediction_ids: [PREDICTION_ID],
      now: NOW,
      evidence_version: 2,
    })).rejects.toMatchObject({ code: "SUPPLEMENTAL_INCOMPLETE" });
  });
});
