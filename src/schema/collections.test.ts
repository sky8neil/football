import { describe, expect, it } from "vitest";
import { MatchLivePhase } from "../domain/enums.js";
import { COLLECTION_DEFINITIONS } from "./collections.js";

const MATCH_LIVE_PHASES = [
  "pre_match",
  "first_half",
  "first_half_stoppage",
  "halftime",
  "second_half",
  "second_half_stoppage",
  "et_first_half",
  "et_first_half_stoppage",
  "et_halftime",
  "et_second_half",
  "et_second_half_stoppage",
  "penalties",
  "ft",
  "aet",
  "pen_ft",
] as const;

function collection(name: string) {
  const found = COLLECTION_DEFINITIONS.find((item) => item.collection === name);
  expect(found).toBeDefined();
  return found!;
}

describe("S0 Collection schema（规范 §21）", () => {
  it("users 等级 1..6，并含生涯榜键与 level_state", () => {
    const fields = collection("users").fields;
    expect(fields.career_level?.min).toBe(1);
    expect(fields.career_level?.max).toBe(6);
    expect(fields.career_best_level?.max).toBe(6);
    expect(fields.career_last_scoring_match_at?.type).toBe("date");
    expect(fields.career_last_scoring_match_at?.nullable).toBe(true);
    expect(fields.career_level_state?.type).toBe("object");
    expect(fields.career_level_state?.fields?.below_count).toMatchObject({
      type: "int",
      min: 0,
      max: 1,
      default: 0,
    });
    expect(fields.career_level_state?.fields?.last_eval_n).toMatchObject({
      min: 0,
      max: 300,
      default: 0,
    });
    expect(fields.career_level_state?.fields?.last_eval_score_sum).toMatchObject({
      min: 0,
      default: 0,
    });
  });

  it("user_season_stats 使用 level_season_id，等级 1..6", () => {
    const def = collection("user_season_stats");
    expect(def.fields.season_id).toBeUndefined();
    expect(def.fields.level_season_id?.type).toBe("string");
    expect(def.fields.level?.max).toBe(6);
    expect(def.fields.best_level?.max).toBe(6);
    expect(def.fields.last_scoring_match_at).toMatchObject({ type: "date", nullable: true });
    expect(def.fields.level_state?.type).toBe("object");
    expect(def.fields.is_level_frozen?.type).toBe("bool");
  });

  it("board_snapshots 支持 season 快照与终榜", () => {
    const fields = collection("board_snapshots").fields;
    expect(fields.board?.enum).toEqual(["career", "strength", "season"]);
    expect(fields.level_season_id).toMatchObject({ type: "string", nullable: true });
    expect(fields.is_final).toMatchObject({ type: "bool", required: true, default: false });
    expect(fields.season_points).toMatchObject({ type: "int", nullable: true });
  });

  it("teams.league_id 与 matches.league_id 为联赛加杯赛封闭枚举", () => {
    const leagues = [
      "premier_league",
      "la_liga",
      "serie_a",
      "bundesliga",
      "ligue_1",
      "chinese_super_league",
      "fa_cup",
      "efl_cup",
      "copa_del_rey",
      "coppa_italia",
      "dfb_pokal",
      "coupe_de_france",
    ];
    expect(collection("teams").fields.league_id?.enum).toEqual(leagues);
    expect(collection("matches").fields.league_id?.enum).toEqual(leagues);
    expect(collection("matches").fields.league_id?.immutable).toBe(true);
    expect(collection("matches").fields.season_id?.immutable).toBe(true);
    expect(collection("matches").fields.season_id?.default).toBeUndefined();
  });

  it("matches 与 predictions 存储逻辑比赛身份字段", () => {
    expect(collection("matches").fields.canonical_match_id).toMatchObject({
      type: "string",
      required: true,
    });
    expect(collection("matches").fields.superseded_by).toMatchObject({
      type: "string",
      nullable: true,
    });
    expect(collection("predictions").fields.canonical_match_id).toMatchObject({
      type: "string",
      required: true,
      immutable: true,
    });
  });

  it("rankings.period_type 仅 week，含 is_final", () => {
    expect(collection("rankings").fields.period_type?.enum).toEqual(["week"]);
    expect(collection("rankings").fields.is_final).toMatchObject({
      type: "bool",
      required: true,
      default: false,
    });
  });

  it("level_history 改为 v3 截面字段，reason 三值", () => {
    const fields = collection("level_history").fields;
    expect(fields.season_id).toBeUndefined();
    expect(fields.wdl_hits).toBeUndefined();
    expect(fields.valid_predictions).toBeUndefined();
    expect(fields.level_season_id?.nullable).toBe(true);
    expect(fields.level_season_id?.required).toBe(true);
    expect(fields.eval_as_of?.type).toBe("date");
    expect(fields.window_n?.type).toBe("int");
    expect(fields.window_score_sum?.type).toBe("int");
    expect(fields.b_points?.type).toBe("int");
    expect(fields.level_rule_version?.type).toBe("string");
    expect(fields.settlement_id?.nullable).toBe(true);
    expect(fields.settlement_id?.required).toBe(true);
    expect(fields.from_level?.max).toBe(6);
    expect(fields.to_level?.max).toBe(6);
    expect(fields.reason?.enum).toEqual(["weekly_eval", "correction_reeval", "rebuild"]);
  });

  it("新增 board_snapshots / groups / group_members，sync_logs 包含赛季快照任务", () => {
    expect(collection("board_snapshots").fields.board?.enum).toEqual([
      "career",
      "strength",
      "season",
    ]);
    expect(collection("board_snapshots").fields.snapshot_kind?.enum).toEqual(["head"]);
    expect(collection("groups").fields.invite_code?.unique).toBe(true);
    expect(collection("groups").fields.status?.enum).toEqual(["active", "dissolved"]);
    expect(collection("group_members").fields.status?.enum).toEqual(["active", "left"]);
    expect(collection("sync_logs").fields.job_type?.enum).toEqual([
      "future_schedule",
      "full_schedule_verify",
      "near_match",
      "live_match",
      "post_finish_verify",
      "provider_reconcile",
      "period_finalize",
      "daily_consistency",
      "weekly_level_eval",
      "level_correction_reeval",
      "board_snapshot_career",
      "board_snapshot_strength",
      "board_snapshot_season",
      "board_snapshot_season_final",
    ]);
  });

  it("matches 保留 6 态并增加可选调度、阶段与完赛快照字段", () => {
    const fields = collection("matches").fields;
    expect(fields.match_status?.enum).toEqual([
      "scheduled",
      "live",
      "finished",
      "postponed",
      "cancelled",
      "abandoned",
    ]);
    expect(Object.values(MatchLivePhase)).toEqual([...MATCH_LIVE_PHASES]);
    expect(fields.live_phase).toMatchObject({
      type: "string",
      nullable: true,
      enum: [...MATCH_LIVE_PHASES],
    });
    expect(fields.live_phase?.required).not.toBe(true);
    expect(fields.display_minute).toMatchObject({ type: "int", nullable: true });
    expect(fields.display_minute?.required).not.toBe(true);
    expect(fields.stoppage_time).toMatchObject({ type: "int", nullable: true });
    expect(fields.stoppage_time?.required).not.toBe(true);
    expect(fields.next_poll_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.next_poll_at?.required).not.toBe(true);
    expect(fields.halftime_first_seen_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.finish_first_seen_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.finish_first_snapshot).toMatchObject({ type: "object", nullable: true });
    expect(fields.finish_first_snapshot?.required).not.toBe(true);
    expect(fields.finish_first_snapshot?.fields?.provider).toMatchObject({
      type: "string",
      required: true,
    });
    expect(fields.finish_first_snapshot?.fields?.home_score).toMatchObject({
      type: "int",
      required: true,
    });
    expect(fields.finish_first_snapshot?.fields?.away_score).toMatchObject({
      type: "int",
      required: true,
    });
    expect(fields.finish_first_snapshot?.fields?.seen_at).toMatchObject({
      type: "date",
      required: true,
    });
    expect(fields.recheck_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.recheck_at?.required).not.toBe(true);
    expect(fields.recheck_status).toMatchObject({
      type: "string",
      nullable: true,
      enum: ["pending", "passed", "changed", "missed"],
    });
    expect(fields.recheck_status?.required).not.toBe(true);
    expect(fields.recheck_attempts).toMatchObject({ type: "int", min: 0 });
    expect(fields.recheck_attempts?.required).not.toBe(true);
    expect(fields.result_provider_used).toMatchObject({ type: "string", nullable: true });
    expect(fields.result_provider_used?.required).not.toBe(true);
    expect(fields.extra_home_score).toMatchObject({ type: "int", nullable: true });
    expect(fields.extra_away_score).toMatchObject({ type: "int", nullable: true });
    expect(fields.penalty_home_score).toMatchObject({ type: "int", nullable: true });
    expect(fields.penalty_away_score).toMatchObject({ type: "int", nullable: true });
    expect(String(fields.extra_home_score?.note ?? "")).toMatch(/加时净增/);
    expect(String(fields.extra_away_score?.note ?? "")).toMatch(/加时净增/);
  });

  it("league_seasons 增加可选封冠状态与轮询日期，旧必填字段不变", () => {
    const fields = collection("league_seasons").fields;
    expect(fields.completion_status).toMatchObject({
      type: "string",
      required: true,
      enum: ["open", "completed"],
    });
    expect(fields.season_phase_state).toMatchObject({
      type: "string",
      enum: ["open", "playoff_pending", "completed"],
    });
    expect(fields.season_phase_state?.required).not.toBe(true);
    expect(fields.season_phase_state?.nullable).not.toBe(true);
    expect(fields.champion_status).toMatchObject({
      type: "string",
      enum: ["none", "polling", "confirmed", "needs_review"],
    });
    expect(fields.champion_status?.required).not.toBe(true);
    expect(fields.champion_status?.nullable).not.toBe(true);
    expect(fields.champion_source).toMatchObject({
      type: "string",
      nullable: true,
      enum: ["wikidata", "manual"],
    });
    expect(fields.champion_source?.required).not.toBe(true);
    expect(fields.champion_wikidata_qid).toMatchObject({ type: "string", nullable: true });
    expect(fields.champion_wikidata_qid?.required).not.toBe(true);
    expect(fields.champion_poll_started_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.champion_poll_started_at?.required).not.toBe(true);
    expect(fields.champion_next_poll_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.champion_next_poll_at?.required).not.toBe(true);
    expect(fields.champion_poll_attempts).toMatchObject({ type: "int" });
    expect(fields.champion_poll_attempts?.required).not.toBe(true);
    expect(fields.champion_poll_attempts?.nullable).not.toBe(true);
    expect(fields.ended_at).toMatchObject({ type: "date", required: true, nullable: true });
  });

  it("scheduler_state 覆盖结算兜底游标与周期任务完成点", () => {
    const fields = collection("scheduler_state").fields;
    expect(fields.cursor_kickoff_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.cursor_match_id).toMatchObject({ type: "string", nullable: true });
    expect(fields.job_type).toMatchObject({ type: "string", nullable: true });
    expect(fields.completed_cycle_at).toMatchObject({ type: "date", nullable: true });
    expect(fields.updated_at).toMatchObject({ type: "date", required: true });
  });
});
