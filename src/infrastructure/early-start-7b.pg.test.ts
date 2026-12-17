import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { createPostgresQueryFn } from "./postgres-document-db.js";
import {
  applyPostgresSchema,
  buildPostgresSchemaPlan,
  qualifiedTable,
  quoteIdent,
} from "./postgres-schema.js";
import { OpsStore } from "../ops/store.js";
import { createPostgresAppRepository, createPostgresDocumentDbFromPool } from "../gateway/repository-factory.js";
import { createActualStartOps, drainKickoffFollowupJobs } from "../application/actual-start-ops.js";
import { PredictionService } from "../application/predictions.js";
import { ProviderStatusSyncService } from "../application/provider-status-sync.js";
import type { UnitOfWork } from "./repositories.js";
import type { NormalizedFixture } from "../provider/fixture-mapper.js";
import { settleRestoredUnbookedPredictions } from "../application/kickoff-supplemental-settlement.js";
import { RebuildUserStatsService } from "../application/stats-rebuild-service.js";
import { RebuildPeriodRankingsService } from "../application/ranking-rebuild-service.js";
import { calculateMatchScore } from "../domain/scoring.js";
import { defaultLevelState, type Match, type MatchResult, type Prediction, type SettlementDoc, type SettlementItem, type User } from "../domain/types.js";
import {
  MatchScoreValue,
  MatchStatus,
  PeriodType,
  Result,
  SettlementDocStatus,
  SettlementItemStatus,
  SettlementPhase,
  SettlementStatus,
} from "../domain/enums.js";

const DATABASE_URL = process.env.FOOTBALL_TEST_DATABASE_URL ?? "";
const ENABLED = DATABASE_URL.length > 0;
const SCHEMA = "football_early_start_7b_test";
const NAMESPACE = "early_7b";
const MATCH_ID = "00000000-0000-4000-8000-000000000501";
const CANONICAL_ID = "00000000-0000-4000-8000-000000000500";
const USER_ID = "00000000-0000-4000-8000-000000000001";
const PREDICTION_ID = "00000000-0000-4000-8000-000000000601";
const NOW = new Date("2026-12-15T12:00:00.000Z");

describe.skipIf(!ENABLED)("early start 7B pg acceptance", () => {
  let pool!: pg.Pool;
  const plan = buildPostgresSchemaPlan(NAMESPACE, SCHEMA);
  const tableFor = (logical: string) => qualifiedTable(SCHEMA, plan.tables.find((item) => item.logical === logical)!.table);

  beforeAll(async () => {
    const database = new URL(DATABASE_URL).pathname.replace(/^\//, "");
    if (database !== "football_test") throw new Error(`refusing database ${database}`);
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
  });

  beforeEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(SCHEMA)} CASCADE`);
    await applyPostgresSchema(createPostgresQueryFn(pool), plan);
    await pool.query(
      `INSERT INTO ${tableFor("matches")} (_id, document) VALUES ($1, $2::jsonb), ($3, $4::jsonb)`,
      [
        MATCH_ID,
        JSON.stringify({
          schema_version: 1,
          match_id: MATCH_ID,
          canonical_match_id: CANONICAL_ID,
          superseded_by: null,
          kickoff_at: "2026-12-15T11:00:00.000Z",
          match_status: "live",
          settlement_status: "pending",
          result_version: 0,
          settled_result_version: 0,
          evidence_version: 0,
          eligibility_state: "clear",
          prediction_closed_at: null,
          finish_detected_at: null,
          period_anchor_at: "2026-12-15T11:00:00.000Z",
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
        CANONICAL_ID,
        JSON.stringify({
          schema_version: 1,
          match_id: CANONICAL_ID,
          canonical_match_id: CANONICAL_ID,
          superseded_by: null,
          kickoff_at: "2026-12-15T11:00:00.000Z",
          match_status: "live",
          settlement_status: "pending",
          result_version: 0,
          settled_result_version: 0,
          evidence_version: 0,
          eligibility_state: "clear",
          prediction_closed_at: null,
          finish_detected_at: null,
          period_anchor_at: "2026-12-15T11:00:00.000Z",
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
      ],
    );
    await pool.query(
      `INSERT INTO ${tableFor("predictions")} (_id, document) VALUES ($1, $2::jsonb)`,
      [
        PREDICTION_ID,
        JSON.stringify({
          schema_version: 1,
          prediction_id: PREDICTION_ID,
          user_id: USER_ID,
          match_id: MATCH_ID,
          canonical_match_id: CANONICAL_ID,
          idempotency_key: "00000000-0000-4000-8000-000000000701",
          pred_home_score: 1,
          pred_away_score: 0,
          derived_result: "HOME",
          submitted_at: "2026-12-15T11:30:00.000Z",
          scoring_rule_version: "scoring_v1",
          match_score: null,
          wdl_hit: null,
          exact_hit: null,
          applied_result_version: 0,
          eligibility: "valid",
          cancelled_at: null,
          evidence_version: 0,
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
      ],
    );
    await pool.query(
      `INSERT INTO ${tableFor("users")} (_id, document) VALUES ($1, $2::jsonb)`,
      [
        USER_ID,
        JSON.stringify({
          schema_version: 1,
          user_id: USER_ID,
          openid: "openid-early-start",
          unionid: null,
          nickname: "tester",
          favorite_team_id: null,
          status: "active",
          career_points: 0,
          career_valid_predictions: 0,
          career_wdl_hits: 0,
          career_exact_hits: 0,
          career_level: 1,
          career_best_level: 1,
          career_last_scoring_match_at: null,
          career_level_state: {
            below_count: 0, week_base_level: 1, week_base_below_count: 0,
            week_base_as_of: null, last_eval_as_of: null, last_eval_n: null,
            last_eval_score_sum: null, last_eval_b_points: null, last_eval_rule_version: "level_v1",
          },
          deleted_at: null,
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
      ],
    );
  });

  afterAll(async () => {
    if (pool === undefined) return;
    await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(SCHEMA)} CASCADE`);
    await pool.end();
  });

  it("confirmKickoff cancels late prediction, retry keeps affected users and CAS clear protects version", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const input = {
      match_id: MATCH_ID,
      actual_start_at: new Date("2026-12-15T11:20:00.000Z"),
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "test",
      reason: "test",
      operator: "tester",
      expected_version: 0,
      now: NOW,
    };
    const first = await store.confirmKickoff(input);
    expect(first.ok).toBe(true);
    expect(first.evidence_version).toBe(1);
    expect(first.cancelled_count).toBe(1);
    expect(first.affected_user_ids).toContain(USER_ID);
    const retry = await store.confirmKickoff(input);
    expect(retry.ok).toBe(true);
    expect(retry.cancelled_count).toBe(1);
    expect(retry.affected_user_ids).toContain(USER_ID);
    expect(await store.setEligibilityState(MATCH_ID, "clear", 0)).toBe(false);
    expect(await store.setEligibilityState(MATCH_ID, "clear", 1)).toBe(true);
    const cleared = await pool.query(
      `SELECT document->>'eligibility_state' AS state FROM ${tableFor("matches")} WHERE document->>'match_id' = $1`,
      [MATCH_ID],
    );
    expect(cleared.rows[0]?.state).toBe("clear");
    const user = await pool.query(
      `SELECT document->>'career_points' AS points FROM ${tableFor("users")} WHERE document->>'user_id' = $1`,
      [USER_ID],
    );
    expect(user.rows[0]?.points).toBe("0");
  });

  it("201 predictions let V2 finish the paused V1 batch and keep one adjustment row each", async () => {
    const matchId = "00000000-0000-4000-8000-000000000551";
    const otherMatch = "00000000-0000-4000-8000-000000000552";
    const otherUser = "00000000-0000-4000-8000-000000000033";
    const batchUsers = Array.from({ length: 201 }, (_, index) => `00000000-0000-4000-8001-${(index + 1).toString(16).padStart(12, "0")}`);
    const earlyAt = "2026-12-15T11:00:00.000Z";
    const lateAt = "2026-12-15T11:30:00.000Z";
    const pid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
    const insertUsers = async () => {
      for (const id of [...batchUsers, otherUser]) {
        await pool.query(
          `INSERT INTO ${tableFor("users")} (_id, document) VALUES ($1, $2::jsonb)`,
          [id, JSON.stringify({
            schema_version: 1, user_id: id, openid: id, unionid: null, nickname: id,
            favorite_team_id: null, status: "active", career_points: 0, career_valid_predictions: 0,
            career_wdl_hits: 0, career_exact_hits: 0, career_level: 1, career_best_level: 1,
            career_last_scoring_match_at: null, career_level_state: { below_count: 0 },
            deleted_at: null, created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
          })],
        );
      }
    };
    const insertSet = async () => {
      await pool.query(
        `INSERT INTO ${tableFor("matches")} (_id, document) VALUES ($1, $2::jsonb), ($3, $4::jsonb)`,
        [
          matchId,
          JSON.stringify({
            schema_version: 1, match_id: matchId, canonical_match_id: matchId, superseded_by: null,
            kickoff_at: earlyAt, period_anchor_at: earlyAt, match_status: "live", settlement_status: "pending",
            result_version: 0, settled_result_version: 0, evidence_version: 0, eligibility_state: "clear",
            created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
          }),
          otherMatch,
          JSON.stringify({
            schema_version: 1, match_id: otherMatch, canonical_match_id: otherMatch, superseded_by: null,
            kickoff_at: earlyAt, period_anchor_at: earlyAt, match_status: "live", settlement_status: "pending",
            result_version: 0, settled_result_version: 0, evidence_version: 0, eligibility_state: "clear",
            created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
          }),
        ],
      );
      for (let n = 1; n <= 201; n += 1) {
        const id = pid(n);
        const late = n <= 101;
        await pool.query(
          `INSERT INTO ${tableFor("predictions")} (_id, document) VALUES ($1, $2::jsonb)`,
          [id, JSON.stringify({
            schema_version: 1, prediction_id: id, user_id: batchUsers[n - 1],
            match_id: matchId, canonical_match_id: matchId, idempotency_key: id,
            pred_home_score: 1, pred_away_score: 0, derived_result: "HOME",
            submitted_at: late ? lateAt : earlyAt, scoring_rule_version: "scoring_v1",
            match_score: null, wdl_hit: null, exact_hit: null, applied_result_version: 0,
            eligibility: "valid", cancelled_at: null, evidence_version: 0,
            created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
          })],
        );
      }
      await pool.query(
        `INSERT INTO ${tableFor("predictions")} (_id, document) VALUES ($1, $2::jsonb)`,
        ["00000000-0000-4000-8000-0000000009a1", JSON.stringify({
          schema_version: 1, prediction_id: "00000000-0000-4000-8000-0000000009a1", user_id: otherUser,
          match_id: otherMatch, canonical_match_id: otherMatch, idempotency_key: "00000000-0000-4000-8000-0000000009a2",
          pred_home_score: 1, pred_away_score: 0, derived_result: "HOME", submitted_at: lateAt,
          scoring_rule_version: "scoring_v1", match_score: null, applied_result_version: 0,
          eligibility: "valid", evidence_version: 0, created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
        })],
      );
    };
    const clearSet = async () => {
      await pool.query(`DELETE FROM ${qualifiedTable(SCHEMA, "prediction_adjustment")}`);
      await pool.query(`DELETE FROM ${qualifiedTable(SCHEMA, "kickoff_evidence")} WHERE match_id = $1`, [matchId]);
      await pool.query(
        `DELETE FROM ${tableFor("predictions")} WHERE document->>'match_id' = ANY($1::text[])`,
        [[matchId, otherMatch]],
      );
      await pool.query(
        `DELETE FROM ${tableFor("matches")} WHERE document->>'match_id' = ANY($1::text[])`,
        [[matchId, otherMatch]],
      );
      await pool.query(
        `DELETE FROM ${tableFor("users")} WHERE document->>'user_id' = ANY($1::text[])`,
        [[...batchUsers, otherUser]],
      );
    };
    const baseInput = {
      match_id: matchId,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "batch",
      reason: "batch",
      operator: "tester",
      now: NOW,
    };
    const t1 = new Date("2026-12-15T11:20:00.000Z");
    const t2 = new Date("2026-12-15T11:40:00.000Z");
    const v1Input = { ...baseInput, actual_start_at: t1, expected_version: 0 };
    const v2Input = { ...baseInput, actual_start_at: t2, expected_version: 1 };
    const snapshot = async () => {
      const rows = await pool.query(
        `SELECT document->>'eligibility' AS eligibility, count(*)::int AS n
         FROM ${tableFor("predictions")} WHERE document->>'match_id' = $1
         GROUP BY 1 ORDER BY 1`,
        [matchId],
      );
      const adjustments = await pool.query(
        `SELECT count(*)::int AS n, count(DISTINCT prediction_id)::int AS distinct_n
         FROM ${qualifiedTable(SCHEMA, "prediction_adjustment")} WHERE evidence_version = 1`,
      );
      const points = await pool.query(
        `SELECT document->>'user_id' AS user_id, document->>'career_points' AS points
         FROM ${tableFor("users")} WHERE document->>'user_id' = ANY($1::text[]) ORDER BY 1`,
        [[...batchUsers, otherUser]],
      );
      const other = await pool.query(
        `SELECT document->>'eligibility' AS eligibility FROM ${tableFor("predictions")} WHERE document->>'user_id' = $1`,
        [otherUser],
      );
      return {
        rows: rows.rows,
        adjustments: adjustments.rows[0],
        points: points.rows,
        other: other.rows[0]?.eligibility,
      };
    };
    await insertUsers();
    await insertSet();
    const leader = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const follower = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    leader.predictionBatchHook = async (offset) => {
      if (offset !== 0) return;
      leader.predictionBatchHook = null;
      const taken = await follower.confirmKickoff(v2Input);
      expect(taken.ok).toBe(true);
      expect(taken.evidence_version).toBe(2);
      expect(taken.cancelled_count).toBe(0);
    };
    const first = await leader.confirmKickoff(v1Input);
    expect(first.ok).toBe(false);
    expect(first.error).toBe("EVIDENCE_VERSION_CONFLICT");
    const v1Adjustments = await pool.query(
      `SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "prediction_adjustment")} WHERE evidence_version = 1`,
    );
    expect(v1Adjustments.rows[0]?.n).toBe(100);
    const interleaved = await snapshot();
    await clearSet();
    await insertUsers();
    await insertSet();
    const solo = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const only = await solo.confirmKickoff({ ...baseInput, actual_start_at: t2, expected_version: 0 });
    expect(only.ok).toBe(true);
    expect(only.cancelled_count).toBe(0);
    const soloSnap = await snapshot();
    expect(interleaved.rows).toEqual(soloSnap.rows);
    expect(interleaved.points).toEqual(soloSnap.points);
    expect(interleaved.other).toBe("valid");
    expect(soloSnap.other).toBe("valid");
    expect(interleaved.points.every((row: { points: string }) => row.points === "0")).toBe(true);
  });

  it("cancels settled 0/3/12 predictions and books the v1=3 to v2=12 delta before rebuild", async () => {
    const anchor = new Date("2026-08-05T12:00:00.000Z");
    const actual = new Date("2026-08-05T12:10:00.000Z");
    const matchId = "00000000-0000-4000-8000-000000000561";
    const userId = "00000000-0000-4000-8000-000000000041";
    const missUser = "00000000-0000-4000-8000-000000000042";
    const wdlUser = "00000000-0000-4000-8000-000000000043";
    const exactUser = "00000000-0000-4000-8000-000000000044";
    const keepId = "00000000-0000-4000-8000-000000000661";
    const missId = "00000000-0000-4000-8000-000000000662";
    const wdlId = "00000000-0000-4000-8000-000000000663";
    const exactId = "00000000-0000-4000-8000-000000000664";
    const settlementV1 = "00000000-0000-4000-8000-000000000761";
    const settlementV2 = "00000000-0000-4000-8000-000000000762";
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    const user: User = {
      schema_version: 1, user_id: userId, openid: "openid-delta", unionid: null, nickname: "delta",
      favorite_team_id: null, status: "active", career_points: 99, career_valid_predictions: 9,
      career_wdl_hits: 9, career_exact_hits: 9, career_level: 1, career_best_level: 1,
      career_last_scoring_match_at: null, career_level_state: defaultLevelState(),
      deleted_at: null, created_at: NOW, updated_at: NOW,
    };
    const match: Match = {
      schema_version: 1, match_id: matchId, canonical_match_id: matchId, superseded_by: null,
      league_id: "premier_league", season_id: "2026_2027", round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000302",
      away_team_id: "00000000-0000-4000-8000-000000000303",
      kickoff_at: anchor, kickoff_confirmed: true, prediction_deadline_at: anchor, prediction_closed_at: anchor,
      period_anchor_at: anchor, match_status: MatchStatus.Finished, settlement_status: SettlementStatus.Settled,
      regular_home_score: 1, regular_away_score: 0, extra_home_score: null, extra_away_score: null,
      penalty_home_score: null, penalty_away_score: null, live_observed_since: null, actual_kickoff_at: null,
      result_version: 2, settled_result_version: 2, result_source: "provider", scoring_rule_version: "scoring_v1",
      finish_detected_at: NOW, settled_at: NOW, evidence_version: 0, eligibility_state: "clear",
      created_at: NOW, updated_at: NOW,
    };
    const prediction = (
      id: string,
      home: number,
      away: number,
      submittedAt: Date,
      eligibility: "valid" | "cancelled_early_start",
      owner: string,
    ): Prediction => ({
      schema_version: 1, prediction_id: id, user_id: owner, match_id: matchId, canonical_match_id: matchId,
      idempotency_key: id, pred_home_score: home, pred_away_score: away,
      derived_result: home > away ? Result.Home : home < away ? Result.Away : Result.Draw,
      submitted_at: submittedAt, scoring_rule_version: "scoring_v1", match_score: null, wdl_hit: null, exact_hit: null,
      applied_result_version: 1, eligibility, cancelled_at: eligibility === "cancelled_early_start" ? anchor : null,
      evidence_version: 0, created_at: NOW, updated_at: NOW,
    });
    const result = (version: number, home: number, away: number): MatchResult => ({
      schema_version: 1, match_id: matchId, result_version: version, regular_home_score: home, regular_away_score: away,
      source: "provider", provider_status: "FT", admin_id: null, reason: null, created_at: NOW,
    });
    const settlement = (id: string, version: number): SettlementDoc => ({
      schema_version: 1, settlement_id: id, match_id: matchId, result_version: version, rule_version: "scoring_v1",
      status: SettlementDocStatus.Settled, phase: SettlementPhase.Done, is_correction: version > 1,
      started_at: NOW, settled_at: NOW, attempt_count: 1, last_error_code: null, last_error_message: null,
      created_at: NOW, updated_at: NOW,
    });
    const itemFor = (settlementId: string, pred: Prediction, version: number, scoreHome: number, scoreAway: number): SettlementItem => {
      const scored = calculateMatchScore(pred, { regular_home_score: scoreHome, regular_away_score: scoreAway }, "scoring_v1");
      return {
        schema_version: 1, settlement_id: settlementId, prediction_id: pred.prediction_id, user_id: pred.user_id,
        old_score: MatchScoreValue.Miss, new_score: scored.match_score, score_delta: scored.match_score,
        old_wdl_hit: false, new_wdl_hit: scored.wdl_hit, old_exact_hit: false, new_exact_hit: scored.exact_hit,
        valid_prediction_delta: 1, source_result_version: version, status: SettlementItemStatus.Applied,
        applied_at: NOW, attempt_count: 1, last_error_code: null, last_error_message: null,
        created_at: NOW, updated_at: NOW,
      };
    };
    const keep = prediction(keepId, 1, 0, new Date("2026-08-05T12:00:00.000Z"), "cancelled_early_start", userId);
    const miss = prediction(missId, 0, 0, new Date("2026-08-05T12:20:00.000Z"), "valid", missUser);
    const wdl = prediction(wdlId, 3, 0, new Date("2026-08-05T12:21:00.000Z"), "valid", wdlUser);
    const exact = prediction(exactId, 2, 0, new Date("2026-08-05T12:22:00.000Z"), "valid", exactUser);
    await repo.users.insert(user);
    for (const id of [missUser, wdlUser, exactUser]) {
      await repo.users.insert({ ...user, user_id: id, openid: `openid-${id}`, nickname: id });
    }
    await repo.matches.insert(match);
    await repo.predictions.insert(keep);
    await repo.predictions.insert(miss);
    await repo.predictions.insert(wdl);
    await repo.predictions.insert(exact);
    await repo.matchResults.insert(result(1, 2, 0));
    await repo.matchResults.insert(result(2, 1, 0));
    await repo.settlements.insert(settlement(settlementV1, 1));
    await repo.settlements.insert(settlement(settlementV2, 2));
    for (const pred of [keep, miss, wdl, exact]) {
      await repo.settlementItems.insert(itemFor(settlementV1, pred, 1, 2, 0));
    }
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const confirmed = await store.confirmKickoff({
      match_id: matchId, actual_start_at: actual, timezone: "UTC", source: "bsd", evidence_ref: "delta",
      reason: "delta", operator: "tester", expected_version: 0, now: NOW,
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.supplemental_prediction_ids).toEqual([keepId]);
    await settleRestoredUnbookedPredictions(repo, {
      match_id: matchId,
      prediction_ids: confirmed.supplemental_prediction_ids ?? [],
      now: NOW,
      ...(confirmed.evidence_version !== undefined ? { evidence_version: confirmed.evidence_version } : {}),
    });
    const v1 = await repo.settlementItems.findBySettlementAndPrediction(settlementV1, keepId);
    const v2 = await repo.settlementItems.findBySettlementAndPrediction(settlementV2, keepId);
    expect(v1).toMatchObject({ new_score: MatchScoreValue.WdlHit, valid_prediction_delta: 1, source_result_version: 1, status: SettlementItemStatus.Applied });
    expect(v2).toMatchObject({
      old_score: MatchScoreValue.WdlHit, new_score: MatchScoreValue.ExactHit, score_delta: 9,
      valid_prediction_delta: 0, source_result_version: 2, status: SettlementItemStatus.Applied,
    });
    const stats = new RebuildUserStatsService(repo);
    const ranking = new RebuildPeriodRankingsService(repo);
    const guard = { match_id: matchId, evidence_version: confirmed.evidence_version ?? 0 };
    for (const id of [userId, missUser, wdlUser, exactUser]) {
      await stats.rebuildUserStats(id, NOW, guard);
    }
    const periodKey = confirmed.period_key;
    expect(periodKey).toBeTruthy();
    const rankings = await ranking.rebuildPeriodRankings(PeriodType.Week, periodKey ?? "", NOW, guard);
    const season = await ranking.rebuildBoardSnapshot("season", NOW, guard);
    expect(await store.setEligibilityState(matchId, "clear", confirmed.evidence_version)).toBe(true);
    const rebuilt = await repo.users.findById(userId);
    expect(rebuilt?.career_points).toBe(12);
    expect(rebuilt?.career_valid_predictions).toBe(1);
    expect(rebuilt?.career_exact_hits).toBe(1);
    const board = rankings.rankings.find((entry) => entry.user_id === userId);
    expect(board?.period_score).toBe(12);
    expect(board?.valid_predictions).toBe(1);
    for (const id of [missUser, wdlUser, exactUser]) {
      const cancelled = await repo.users.findById(id);
      expect(cancelled?.career_points).toBe(0);
      expect(cancelled?.career_valid_predictions).toBe(0);
      expect(cancelled?.career_wdl_hits).toBe(0);
      expect(cancelled?.career_exact_hits).toBe(0);
      expect(rankings.rankings.find((entry) => entry.user_id === id)).toBeUndefined();
      expect(season.snapshots.filter((entry) => entry.user_id === id)).toEqual([]);
    }
    const cleared = await repo.matches.findById(matchId);
    expect(cleared?.eligibility_state).toBe("clear");
  });

  it("[R4-02] 真库短 lock_timeout 下携带开赛证据无自锁，提交写 kickoff_followup_job 且崩溃后可恢复完成 7B", async () => {
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const stats = new RebuildUserStatsService(repo);
    const rankings = new RebuildPeriodRankingsService(repo);
    const actualStartRuntime = {
      store,
      repo,
      env: {},
      rebuildAfterKickoff: async ({ match_id, affected_user_ids, period_key, evidence_version }: {
        match_id: string;
        affected_user_ids: string[];
        period_key: string | null;
        evidence_version?: number | null;
      }) => {
        const guard = evidence_version == null ? null : { match_id, evidence_version };
        for (const uid of affected_user_ids) await stats.rebuildUserStats(uid, NOW, guard);
        if (period_key !== null) await rankings.rebuildPeriodRankings(PeriodType.Week, period_key, NOW, guard);
      },
    };
    const actualStartOps = createActualStartOps(actualStartRuntime);
    await repo.matchProviderMappings!.insert({
      schema_version: 1,
      provider: "bsd" as never,
      provider_match_id: "bsd-777",
      match_id: MATCH_ID,
      created_at: NOW,
      updated_at: NOW,
    });
    // 会话级短 lock_timeout：若 7B 在持锁事务内重开 OpsStore 事务，立刻锁等待超限失败；完成后自动随事务结束恢复。
    const actualStartAt = new Date("2026-12-15T10:50:00.000Z");
    const earlyUserId = "00000000-0000-4000-8000-000000000002";
    await pool.query(
      `INSERT INTO ${tableFor("users")} (_id, document) VALUES ($1, $2::jsonb)`,
      [
        earlyUserId,
        JSON.stringify({
          schema_version: 1,
          user_id: earlyUserId,
          openid: "openid-early-start-2",
          unionid: null,
          nickname: "tester-2",
          favorite_team_id: null,
          status: "active",
          career_points: 0,
          career_valid_predictions: 0,
          career_wdl_hits: 0,
          career_exact_hits: 0,
          career_level: 1,
          career_best_level: 1,
          career_last_scoring_match_at: null,
          career_level_state: {
            below_count: 0, week_base_level: 1, week_base_below_count: 0,
            week_base_as_of: null, last_eval_as_of: null, last_eval_n: null,
            last_eval_score_sum: null, last_eval_b_points: null, last_eval_rule_version: "level_v1",
          },
          deleted_at: null,
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
      ],
    );
    const earlyPredId = "00000000-0000-4000-8000-000000000778";
    await pool.query(
      `INSERT INTO ${tableFor("predictions")} (_id, document) VALUES ($1, $2::jsonb)`,
      [
        earlyPredId,
        JSON.stringify({
          schema_version: 1,
          prediction_id: earlyPredId,
          user_id: earlyUserId,
          match_id: MATCH_ID,
          canonical_match_id: CANONICAL_ID,
          idempotency_key: earlyPredId,
          pred_home_score: 1,
          pred_away_score: 0,
          derived_result: "HOME",
          submitted_at: "2026-12-15T10:55:00.000Z",
          scoring_rule_version: "scoring_v1",
          match_score: null,
          wdl_hit: null,
          exact_hit: null,
          applied_result_version: 0,
          eligibility: "valid",
          cancelled_at: null,
          evidence_version: 0,
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
      ],
    );
    const fixture: NormalizedFixture = {
      provider: "bsd" as never,
      providerMatchId: "bsd-777",
      leagueProviderId: "1",
      season: "2026",
      round: "1",
      kickoffAt: new Date("2026-12-15T11:00:00.000Z"),
      kickoffConfirmed: true,
      kickoffDeltaMs: null,
      homeTeamProviderId: "1",
      awayTeamProviderId: "2",
      homeTeamName: "H",
      awayTeamName: "A",
      rawStatus: "1H",
      status: { kind: MatchStatus.Live },
      livePhase: "first_half" as never,
      displayMinute: 35,
      stoppageTime: null,
      liveScore: { home: 0, away: 0 },
      fulltime: null,
      extraScore: null,
      penaltyScore: null,
      actualStartEvidence: {
        utc: actualStartAt.toISOString(),
        source: "bsd",
        field: "event.first_half_started_at",
        event_id: "bsd-777",
        precision: "second",
        observed_at: NOW.toISOString(),
        payload_digest: "a".repeat(64),
      },
    };
    const origWithTx = repo.withTransaction.bind(repo);
    const shortLockRepo = Object.assign(Object.create(repo), {
      withTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        origWithTx(async (tx) => {
          const q = (tx as { transactionQuery?: () => ((sql: string, params?: unknown[]) => Promise<unknown>) | null }).transactionQuery?.();
          if (q) await q("SELECT set_config('lock_timeout', '150ms', true)");
          return fn(tx);
        }),
    });
    const syncWithShortLock = new ProviderStatusSyncService(shortLockRepo as typeof repo, actualStartOps);
    const outcome = await syncWithShortLock.applyLiveFixture(fixture, {}, NOW, { enforce_kickoff_gate: false });
    expect(outcome.kind).toBe("applied");

    // 手动模拟崩溃后漏执行：若将 completed 改回 pending 并重放 drainKickoffFollowupJobs，应可幂等完成 7B。
    const jobs = await pool.query(
      `SELECT canonical_match_id, evidence_version, status FROM ${qualifiedTable(SCHEMA, "kickoff_followup_job")} WHERE canonical_match_id = $1`,
      [CANONICAL_ID],
    );
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0]?.status).toBe("completed");

    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "kickoff_followup_job")} SET status = 'pending', finished_at = NULL WHERE canonical_match_id = $1`,
      [CANONICAL_ID],
    );
    expect(await drainKickoffFollowupJobs(actualStartRuntime, NOW)).toBe(1);
    const cleared = await repo.matches.findById(MATCH_ID);
    expect(cleared?.eligibility_state).toBe("clear");
    expect(cleared?.evidence_version).toBe(1);
  });

  it("Section 4.1 barrier concurrency: PredictionService.submit vs OpsStore.confirmKickoff on two PG connections (both lock orders)", async () => {
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const waitForLockWaiter = async (): Promise<void> => {
      for (let i = 0; i < 60; i += 1) {
        const res = await pool.query(
          `SELECT count(*)::int AS n
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> pg_backend_pid()
             AND wait_event_type = 'Lock'
             AND state = 'active'
             AND query ILIKE '%FOR UPDATE%'`,
        );
        if (Number(res.rows[0]?.n ?? 0) > 0) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const insertScheduledMatch = async (matchId: string) => {
      await pool.query(
        `INSERT INTO ${tableFor("matches")} (_id, document) VALUES ($1, $2::jsonb)`,
        [
          matchId,
          JSON.stringify({
            schema_version: 1,
            match_id: matchId,
            canonical_match_id: matchId,
            superseded_by: null,
            kickoff_at: "2026-12-15T12:30:00.000Z",
            kickoff_confirmed: true,
            prediction_deadline_at: "2026-12-15T12:25:00.000Z",
            prediction_closed_at: null,
            actual_kickoff_at: null,
            match_status: MatchStatus.Scheduled,
            settlement_status: "pending",
            result_version: 0,
            settled_result_version: 0,
            evidence_version: 0,
            eligibility_state: "clear",
            period_anchor_at: "2026-12-15T12:30:00.000Z",
            created_at: NOW.toISOString(),
            updated_at: NOW.toISOString(),
          }),
        ],
      );
    };
    const insertActiveUser = async (userId: string) => {
      await pool.query(
        `INSERT INTO ${tableFor("users")} (_id, document) VALUES ($1, $2::jsonb)`,
        [
          userId,
          JSON.stringify({
            schema_version: 1,
            user_id: userId,
            openid: `openid-${userId}`,
            unionid: null,
            nickname: `user-${userId.slice(-4)}`,
            favorite_team_id: null,
            status: "active",
            career_points: 0,
            career_valid_predictions: 0,
            career_wdl_hits: 0,
            career_exact_hits: 0,
            career_level: 1,
            career_best_level: 1,
            career_last_scoring_match_at: null,
            career_level_state: defaultLevelState(),
            deleted_at: null,
            created_at: NOW.toISOString(),
            updated_at: NOW.toISOString(),
          }),
        ],
      );
    };

    const actualStartAt = new Date("2026-12-15T11:50:00.000Z");
    const submitNow = new Date("2026-12-15T11:55:00.000Z");

    // Order A: submit acquires match FOR UPDATE lock first, then confirmKickoff runs concurrently on a 2nd PG connection.
    {
      const matchA = "00000000-0000-4000-8000-00000000a401";
      const userA = "00000000-0000-4000-8000-00000000b401";
      const keyA = "00000000-0000-4000-8000-00000000c401";
      await insertScheduledMatch(matchA);
      await insertActiveUser(userA);

      const dbA = createPostgresDocumentDbFromPool(pool, pgConfig);
      const repoA = createPostgresAppRepository(pool, pgConfig, dbA);
      const submitAcquiredLock = deferred();
      const releaseSubmit = deferred();
      const origRepoTx = repoA.withTransaction.bind(repoA);
      const barrierRepoA = Object.assign(Object.create(repoA), {
        withTransaction: async <T>(fn: (tx: UnitOfWork) => Promise<T>, options?: unknown) =>
          origRepoTx(async (tx) => {
            const wrappedTx = new Proxy(tx, {
              get(txTarget, txProp, txReceiver) {
                if (txProp === "matches") {
                  const origMatches = Reflect.get(txTarget, txProp, txReceiver);
                  return new Proxy(origMatches, {
                    get(mTarget, mProp, mReceiver) {
                      if (mProp === "lockByCanonicalMatchId") {
                        const rawLock = Reflect.get(mTarget, mProp, mReceiver) as ((canonicalId: string) => Promise<unknown>) | undefined;
                        if (typeof rawLock === "function") {
                          const origLock = rawLock.bind(mTarget);
                          return async (canonicalId: string) => {
                            const locked = await origLock(canonicalId);
                            submitAcquiredLock.resolve();
                            await releaseSubmit.promise;
                            return locked;
                          };
                        }
                      }
                      const val = Reflect.get(mTarget, mProp, mReceiver);
                      return typeof val === "function" ? val.bind(mTarget) : val;
                    },
                  });
                }
                const val = Reflect.get(txTarget, txProp, txReceiver);
                return typeof val === "function" ? val.bind(txTarget) : val;
              },
            });
            return fn(wrappedTx);
          }, options as never),
      });

      const predictionServiceA = new PredictionService(barrierRepoA as typeof repoA);
      const storeA = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);

      const submitPromise = predictionServiceA.submit(
        userA,
        { idempotency_key: keyA, match_id: matchA, home_score: 2, away_score: 1 },
        submitNow,
      );
      await submitAcquiredLock.promise;

      const confirmPromise = storeA.confirmKickoff({
        match_id: matchA,
        actual_start_at: actualStartAt,
        timezone: "UTC",
        source: "bsd",
        evidence_ref: "barrier-order-a",
        reason: "barrier-order-a",
        operator: "tester",
        expected_version: 0,
        now: NOW,
      });
      await waitForLockWaiter();
      releaseSubmit.resolve();

      const [submitRes, confirmRes] = await Promise.all([submitPromise, confirmPromise]);
      expect(submitRes.created).toBe(true);
      expect(confirmRes.ok).toBe(true);

      const validPostKickoff = await pool.query(
        `SELECT _id FROM ${tableFor("predictions")}
         WHERE document->>'match_id' = $1
           AND (document->>'submitted_at')::timestamptz >= $2::timestamptz
           AND COALESCE(document->>'eligibility', 'valid') = 'valid'`,
        [matchA, actualStartAt.toISOString()],
      );
      expect(validPostKickoff.rows).toHaveLength(0);

      const cancelledRow = await pool.query(
        `SELECT document->>'eligibility' AS eligibility FROM ${tableFor("predictions")} WHERE _id = $1`,
        [submitRes.prediction.prediction_id],
      );
      expect(cancelledRow.rows[0]?.eligibility).toBe("cancelled_early_start");
      expect(await storeA.setEligibilityState(matchA, "clear", 1)).toBe(true);
    }

    // Order B: confirmKickoff acquires match FOR UPDATE lock first, then submit hits the locked match on a 2nd PG connection.
    {
      const matchB = "00000000-0000-4000-8000-00000000a402";
      const userB = "00000000-0000-4000-8000-00000000b402";
      const keyB = "00000000-0000-4000-8000-00000000c402";
      await insertScheduledMatch(matchB);
      await insertActiveUser(userB);

      const dbB = createPostgresDocumentDbFromPool(pool, pgConfig);
      const repoB = createPostgresAppRepository(pool, pgConfig, dbB);
      const predictionServiceB = new PredictionService(repoB);
      const storeB = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);

      const confirmAcquiredLock = deferred();
      const releaseConfirmHeader = deferred();
      const origStoreWithTx = storeB.withTransaction.bind(storeB);
      let txSeq = 0;
      storeB.withTransaction = async <T>(fn: (s: OpsStore) => Promise<T>): Promise<T> => {
        txSeq += 1;
        const isHeaderTx = txSeq === 1;
        return origStoreWithTx(async (txStore) => {
          const res = await fn(txStore);
          if (isHeaderTx) {
            confirmAcquiredLock.resolve();
            await releaseConfirmHeader.promise;
          }
          return res;
        });
      };

      const confirmPromise = storeB.confirmKickoff({
        match_id: matchB,
        actual_start_at: actualStartAt,
        timezone: "UTC",
        source: "bsd",
        evidence_ref: "barrier-order-b",
        reason: "barrier-order-b",
        operator: "tester",
        expected_version: 0,
        now: NOW,
      });
      await confirmAcquiredLock.promise;

      const submitPromise = predictionServiceB
        .submit(
          userB,
          { idempotency_key: keyB, match_id: matchB, home_score: 1, away_score: 1 },
          submitNow,
        )
        .then(
          (res) => ({ ok: true as const, res }),
          (err: unknown) => ({ ok: false as const, err }),
        );
      await waitForLockWaiter();
      releaseConfirmHeader.resolve();

      const [confirmRes, submitOutcome] = await Promise.all([confirmPromise, submitPromise]);
      expect(confirmRes.ok).toBe(true);
      expect(submitOutcome.ok).toBe(false);
      if (!submitOutcome.ok) {
        expect((submitOutcome.err as { code?: string }).code).toBe("PREDICTION_LOCKED");
      }

      const validPostKickoff = await pool.query(
        `SELECT _id FROM ${tableFor("predictions")}
         WHERE document->>'match_id' = $1
           AND (document->>'submitted_at')::timestamptz >= $2::timestamptz
           AND COALESCE(document->>'eligibility', 'valid') = 'valid'`,
        [matchB, actualStartAt.toISOString()],
      );
      expect(validPostKickoff.rows).toHaveLength(0);

      const matchRow = await pool.query(
        `SELECT document FROM ${tableFor("matches")} WHERE _id = $1`,
        [matchB],
      );
      const matchDoc = matchRow.rows[0]?.document as Record<string, unknown>;
      expect(matchDoc.prediction_closed_at).not.toBeNull();
      expect(matchDoc.actual_kickoff_at).toBe(actualStartAt.toISOString());
      expect(matchDoc.evidence_version).toBe(1);
      expect(matchDoc.eligibility_state).toBe("applying");
      expect(await storeB.setEligibilityState(matchB, "clear", 1)).toBe(true);
      const clearedMatch = await repoB.matches.findById(matchB);
      expect(clearedMatch?.eligibility_state).toBe("clear");
      expect(clearedMatch?.prediction_closed_at).not.toBeNull();
    }
  });

  it("[R5-07] 调整提交后/建事件失败/already_clear 回填与版本隔离均保持累计取消数 3、每渠道 1 条且不重置已有投递", async () => {
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    const baseQuery = createPostgresQueryFn(pool);

    const matchId = "00000000-0000-4000-8000-00000000e701";
    const canonicalId = "00000000-0000-4000-8000-00000000e700";
    const users = [
      "00000000-0000-4000-8000-00000000e801",
      "00000000-0000-4000-8000-00000000e802",
      "00000000-0000-4000-8000-00000000e803",
    ];
    const actualV1 = new Date("2026-12-15T11:20:00.000Z");
    const actualV2 = new Date("2026-12-15T11:10:00.000Z");

    await pool.query(
      `INSERT INTO ${tableFor("matches")} (_id, document) VALUES ($1, $2::jsonb)`,
      [
        matchId,
        JSON.stringify({
          schema_version: 1,
          match_id: matchId,
          canonical_match_id: canonicalId,
          superseded_by: null,
          kickoff_at: "2026-12-15T11:00:00.000Z",
          match_status: "live",
          settlement_status: "pending",
          result_version: 0,
          settled_result_version: 0,
          evidence_version: 1,
          eligibility_state: "applying",
          actual_kickoff_at: actualV1.toISOString(),
          prediction_closed_at: NOW.toISOString(),
          period_anchor_at: "2026-12-15T11:00:00.000Z",
          created_at: NOW.toISOString(),
          updated_at: NOW.toISOString(),
        }),
      ],
    );
    for (let i = 0; i < users.length; i += 1) {
      const uid = users[i]!;
      const pid = `00000000-0000-4000-8000-00000000e90${i + 1}`;
      await pool.query(
        `INSERT INTO ${tableFor("users")} (_id, document) VALUES ($1, $2::jsonb)`,
        [
          uid,
          JSON.stringify({
            schema_version: 1, user_id: uid, openid: `openid-${uid}`, unionid: null, nickname: `u-${i}`,
            favorite_team_id: null, status: "active", career_points: 0, career_valid_predictions: 0,
            career_wdl_hits: 0, career_exact_hits: 0, career_level: 1, career_best_level: 1,
            career_last_scoring_match_at: null, career_level_state: defaultLevelState(),
            deleted_at: null, created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
          }),
        ],
      );
      await pool.query(
        `INSERT INTO ${tableFor("predictions")} (_id, document) VALUES ($1, $2::jsonb)`,
        [
          pid,
          JSON.stringify({
            schema_version: 1, prediction_id: pid, user_id: uid, match_id: matchId, canonical_match_id: canonicalId,
            idempotency_key: pid, pred_home_score: 1, pred_away_score: 0, derived_result: "HOME",
            submitted_at: "2026-12-15T11:30:00.000Z", scoring_rule_version: "scoring_v1",
            match_score: null, wdl_hit: null, exact_hit: null, applied_result_version: 0,
            eligibility: "valid", cancelled_at: null, evidence_version: 0,
            created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
          }),
        ],
      );
    }

    const store = new OpsStore(baseQuery, SCHEMA, NAMESPACE);
    await store.recordKickoffHeaderAndFollowupInTx(baseQuery, {
      canonical_match_id: canonicalId,
      evidence_version: 1,
      match_id: matchId,
      actual_start_at: actualV1,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "r5-07-v1",
      reason: "early_actual_start",
      operator: "system",
      now: NOW,
    });

    // 1) 调整提交后在 rebuild 失败，重试后摘要仍为 3
    let failRebuild = true;
    const runtime = {
      store,
      repo,
      env: {},
      rebuildAfterKickoff: async () => {
        if (failRebuild) throw new Error("rebuild_boom");
      },
    };
    expect(await drainKickoffFollowupJobs(runtime, NOW)).toBe(0);
    const jobAfterRebuildFail = await pool.query(
      `SELECT status, cancelled_count, affected_user_ids FROM ${qualifiedTable(SCHEMA, "kickoff_followup_job")} WHERE canonical_match_id = $1 AND evidence_version = 1`,
      [canonicalId],
    );
    expect(jobAfterRebuildFail.rows[0]?.status).toBe("failed");
    expect(Number(jobAfterRebuildFail.rows[0]?.cancelled_count)).toBe(3);
    expect((jobAfterRebuildFail.rows[0]?.affected_user_ids as string[]).sort()).toEqual([...users].sort());

    // 2) 创建事件阶段失败，整事务回滚（matches 仍为 applying），再次重试成功
    failRebuild = false;
    let failEventInsert = true;
    const faultQuery = Object.assign(
      async (sql: string, params?: unknown[]) => baseQuery(sql, params),
      baseQuery.withSession === undefined
        ? {}
        : {
            withSession: async <T>(fn: (q: typeof baseQuery) => Promise<T>) =>
              baseQuery.withSession!(async (sessionQ) =>
                fn(async (sql: string, params?: unknown[]) => {
                  if (failEventInsert && sql.includes("INSERT INTO") && sql.includes("ops_event")) {
                    throw new Error("event_insert_boom");
                  }
                  return sessionQ(sql, params);
                }),
              ),
          },
    );
    const faultStore = new OpsStore(faultQuery, SCHEMA, NAMESPACE);
    expect(await drainKickoffFollowupJobs({ ...runtime, store: faultStore }, new Date(NOW.getTime() + 1_000))).toBe(0);
    const matchAfterEventFail = await repo.matches.findById(matchId);
    expect(matchAfterEventFail?.eligibility_state).toBe("applying");
    const evtsAfterFail = await pool.query(
      `SELECT event_id FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE kind = 'early_start_cancelled' AND target = $1`,
      [`${canonicalId}:v1`],
    );
    expect(evtsAfterFail.rows).toHaveLength(0);

    failEventInsert = false;
    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 2_000))).toBe(1);
    const evtsV1 = await pool.query(
      `SELECT event_id, summary FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE kind = 'early_start_cancelled' AND target = $1`,
      [`${canonicalId}:v1`],
    );
    expect(evtsV1.rows).toHaveLength(1);
    expect((evtsV1.rows[0]?.summary as { cancelled_count: number }).cancelled_count).toBe(3);

    // 3) 完成提交后将 email 置为 accepted 并删除 telegram 模拟缺失投递，重置任务走 already_clear 补齐，已有投递不重置
    const eventIdV1 = String(evtsV1.rows[0]!.event_id);
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "ops_delivery")}
       SET status = 'accepted', tries = 1, accepted_at = $2
       WHERE event_id = $1 AND channel = 'email'`,
      [eventIdV1, NOW],
    );
    await pool.query(
      `DELETE FROM ${qualifiedTable(SCHEMA, "ops_delivery")} WHERE event_id = $1 AND channel = 'telegram'`,
      [eventIdV1],
    );
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "kickoff_followup_job")}
       SET status = 'pending', finished_at = NULL
       WHERE canonical_match_id = $1 AND evidence_version = 1`,
      [canonicalId],
    );
    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 3_000))).toBe(1);
    const delsV1 = await pool.query(
      `SELECT channel, status, tries FROM ${qualifiedTable(SCHEMA, "ops_delivery")} WHERE event_id = $1 ORDER BY channel`,
      [eventIdV1],
    );
    expect(delsV1.rows).toEqual([
      { channel: "email", status: "accepted", tries: 1 },
      { channel: "telegram", status: "pending", tries: 0 },
    ]);

    // 4) 升版至 v2 后，过期 v1 任务不得影响 v2 或补发
    await pool.query(
      `UPDATE ${tableFor("matches")}
       SET document = document || jsonb_build_object('evidence_version', 2, 'actual_kickoff_at', $2::text, 'eligibility_state', 'applying')
       WHERE _id = $1`,
      [matchId, actualV2.toISOString()],
    );
    await store.recordKickoffHeaderAndFollowupInTx(baseQuery, {
      canonical_match_id: canonicalId,
      evidence_version: 2,
      match_id: matchId,
      actual_start_at: actualV2,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "r5-07-v2",
      reason: "early_actual_start",
      operator: "system",
      now: new Date(NOW.getTime() + 4_000),
    });
    // 强行把 v1 改回 failed 模拟过期旧任务
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "kickoff_followup_job")}
       SET status = 'failed', finished_at = NULL
       WHERE canonical_match_id = $1 AND evidence_version = 1`,
      [canonicalId],
    );
    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 5_000))).toBe(2);
    const v1JobFinal = await pool.query(
      `SELECT status FROM ${qualifiedTable(SCHEMA, "kickoff_followup_job")} WHERE canonical_match_id = $1 AND evidence_version = 1`,
      [canonicalId],
    );
    expect(v1JobFinal.rows[0]?.status).toBe("superseded");
    const evtsV2 = await pool.query(
      `SELECT event_id, summary FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE kind = 'early_start_cancelled' AND target = $1`,
      [`${canonicalId}:v2`],
    );
    expect(evtsV2.rows).toHaveLength(1);
    const delsV2 = await pool.query(
      `SELECT channel, status FROM ${qualifiedTable(SCHEMA, "ops_delivery")} WHERE event_id = $1 ORDER BY channel`,
      [String(evtsV2.rows[0]!.event_id)],
    );
    expect(delsV2.rows).toEqual([
      { channel: "email", status: "pending" },
      { channel: "telegram", status: "pending" },
    ]);
  });
});
