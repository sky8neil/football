import { describe, expect, it } from "vitest";
import { defaultLevelState } from "../domain/types.js";
import { cloudBaseCollectionName, type CloudBaseDocument } from "./cloudbase-db.js";
import { decodeDocument, encodeDocument, encodeQueryValue } from "./document-codec.js";
import { buildPostgresSchemaPlan, JSONB_UTC_TIMESTAMPTZ_FUNCTION } from "./postgres-schema.js";

const NOW = new Date("2026-08-09T12:00:00.000Z");
const KICKOFF = new Date("2026-08-08T14:00:00.000Z");
const EVAL_AT = new Date("2026-08-04T02:00:00.000Z");

function userDoc(): CloudBaseDocument {
  return {
    _id: "u1",
    openid: "2026-08-09T12:00:00.000Z",
    unionid: null,
    nickname: "Sky",
    favorite_team_id: null,
    status: "active",
    career_points: 0,
    career_valid_predictions: 0,
    career_wdl_hits: 0,
    career_exact_hits: 0,
    career_last_scoring_match_at: null,
    career_level: 1,
    career_best_level: 1,
    career_level_state: {
      ...defaultLevelState(),
      week_base_as_of: NOW,
      last_eval_as_of: EVAL_AT,
    },
    deleted_at: null,
    created_at: NOW,
    updated_at: NOW,
    schema_version: 1,
  };
}

describe("document-codec Date/JSONB 编解码", () => {
  it("把 Date 编码为规范 UTC ISO，且不改动入参", () => {
    const document = userDoc();
    const encoded = encodeDocument(document);
    expect(encoded.created_at).toBe("2026-08-09T12:00:00.000Z");
    expect(encoded.updated_at).toBe("2026-08-09T12:00:00.000Z");
    expect(encoded.career_last_scoring_match_at).toBeNull();
    expect((encoded.career_level_state as { week_base_as_of: string }).week_base_as_of).toBe(
      "2026-08-09T12:00:00.000Z",
    );
    expect((encoded.career_level_state as { last_eval_as_of: string }).last_eval_as_of).toBe(
      "2026-08-04T02:00:00.000Z",
    );
    expect(document.created_at).toBeInstanceOf(Date);
  });

  it("按 schema date 路径恢复 Date，含嵌套 level_state 与可空值", () => {
    const decoded = decodeDocument("users", encodeDocument(userDoc()));
    expect(decoded.created_at).toBeInstanceOf(Date);
    expect((decoded.created_at as Date).getTime()).toBe(NOW.getTime());
    expect(decoded.career_last_scoring_match_at).toBeNull();
    expect(decoded.deleted_at).toBeNull();
    const state = decoded.career_level_state as {
      week_base_as_of: Date | null;
      last_eval_as_of: Date | null;
      last_eval_rule_version: string | null;
    };
    expect(state.week_base_as_of).toBeInstanceOf(Date);
    expect(state.week_base_as_of?.getTime()).toBe(NOW.getTime());
    expect(state.last_eval_as_of).toBeInstanceOf(Date);
    expect(state.last_eval_as_of?.getTime()).toBe(EVAL_AT.getTime());
    expect(state.last_eval_rule_version).toBeNull();
  });

  it("不把长得像 ISO 的普通业务字符串变成 Date", () => {
    const decoded = decodeDocument("users", encodeDocument(userDoc()));
    expect(decoded.openid).toBe("2026-08-09T12:00:00.000Z");
    expect(typeof decoded.openid).toBe("string");

    const snapshot: CloudBaseDocument = {
      _id: "s1",
      snapshot_id: "s1",
      event_type: "discovered",
      entity_type: "match",
      entity_id: "m1",
      provider: "football_data",
      payload: { kickoff_at: "2026-08-08T14:00:00.000Z", note: "keep-string" },
      created_at: NOW,
      schema_version: 1,
    };
    const roundtrip = decodeDocument("provider_snapshots", encodeDocument(snapshot));
    expect(roundtrip.created_at).toBeInstanceOf(Date);
    expect((roundtrip.payload as { kickoff_at: string }).kickoff_at).toBe("2026-08-08T14:00:00.000Z");
    expect(typeof (roundtrip.payload as { kickoff_at: string }).kickoff_at).toBe("string");
  });

  it("物理集合名和别名都能找到 date 路径", () => {
    const encoded = encodeDocument({
      _id: "st1",
      user_id: "u1",
      level_season_id: "2026",
      points: 0,
      valid_predictions: 0,
      wdl_hits: 0,
      exact_hits: 0,
      last_scoring_match_at: KICKOFF,
      level: 1,
      best_level: 1,
      level_state: { ...defaultLevelState(), last_eval_as_of: EVAL_AT },
      is_level_frozen: false,
      created_at: NOW,
      updated_at: NOW,
      schema_version: 1,
    });
    const fromAlias = decodeDocument("stats", encoded);
    const fromPhysical = decodeDocument(cloudBaseCollectionName("football_test", "user_season_stats"), encoded);
    for (const decoded of [fromAlias, fromPhysical]) {
      expect(decoded.last_scoring_match_at).toBeInstanceOf(Date);
      expect((decoded.last_scoring_match_at as Date).getTime()).toBe(KICKOFF.getTime());
      expect((decoded.level_state as { last_eval_as_of: Date }).last_eval_as_of).toBeInstanceOf(Date);
    }
  });

  it("历史 Match 与 Prediction 读取时补逻辑身份默认值", () => {
    const match = decodeDocument("matches", { _id: "old-match", match_id: "old-match" });
    const prediction = decodeDocument("predictions", {
      _id: "old-prediction",
      match_id: "old-match",
    });

    expect(match.canonical_match_id).toBe("old-match");
    expect(match.superseded_by).toBeNull();
    expect(prediction.canonical_match_id).toBe("old-match");
  });

  it("历史 User 文档缺少 gender 时规范化为 null，已有值原样保留", () => {
    const legacy = decodeDocument("users", encodeDocument(userDoc()));
    expect(legacy.gender).toBeNull();

    const withGender = decodeDocument("users", encodeDocument({ ...userDoc(), gender: "male" }));
    expect(withGender.gender).toBe("male");
  });

  it("运行态 store 日期字段往返为 Date", () => {
    const usage = decodeDocument(
      "provider_usage",
      encodeDocument({
        _id: "usage1",
        source_id: "fd",
        bucket_type: "day",
        bucket_key: "2026-08-09",
        bucket_start: new Date("2026-08-09T00:00:00.000Z"),
        request_count: 1,
        created_at: NOW,
        updated_at: NOW,
        schema_version: 1,
      }),
    );
    expect(usage.bucket_start).toBeInstanceOf(Date);
    expect(usage.bucket_key).toBe("2026-08-09");

    const keyState = decodeDocument(
      cloudBaseCollectionName("football_test", "provider_key_state"),
      encodeDocument({
        _id: "k1",
        key_id: "fd#1",
        status: "cooldown",
        cooldown_until: NOW,
        network_errors: 0,
        last_error_code: "429",
        updated_at: NOW,
        schema_version: 1,
      }),
    );
    expect(keyState.cooldown_until).toBeInstanceOf(Date);

    const scheduler = decodeDocument("scheduler_state", {
      _id: "settlement_fallback",
      cursor_kickoff_at: KICKOFF.toISOString(),
      cursor_match_id: "m1",
      last_run_at: NOW.getTime(),
      updated_at: NOW.toISOString(),
    });
    expect(scheduler.cursor_kickoff_at).toBeInstanceOf(Date);
    expect((scheduler.cursor_kickoff_at as Date).getTime()).toBe(KICKOFF.getTime());
    expect((scheduler.last_run_at as Date).getTime()).toBe(NOW.getTime());

    const cycle = decodeDocument("scheduler_state", {
      _id: "period_finalize",
      job_type: "period_finalize",
      completed_cycle_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });
    expect(cycle.completed_cycle_at).toBeInstanceOf(Date);
    expect((cycle.completed_cycle_at as Date).getTime()).toBe(NOW.getTime());
  });

  it("未知集合不把 ISO 字符串一律变成 Date", () => {
    const document: CloudBaseDocument = {
      _id: "x",
      created_at: "2026-08-09T12:00:00.000Z",
      note: "2026-08-09T12:00:00.000Z",
    };
    const decoded = decodeDocument("not_a_collection", document);
    expect(decoded.created_at).toBe("2026-08-09T12:00:00.000Z");
    expect(decoded).toBe(document);
  });

  it("无效 Date 在编码时拒绝", () => {
    expect(() => encodeDocument({ _id: "x", created_at: new Date("invalid") })).toThrow("invalid Date");
    expect(() => encodeQueryValue(new Date(Number.NaN))).toThrow("invalid Date");
  });

  it("Match 嵌套完赛快照与调度日期 JSONB 往返，旧文档缺字段仍可解码", () => {
    const seenAt = new Date("2026-08-08T15:55:00.000Z");
    const nextPoll = new Date("2026-08-08T16:00:00.000Z");
    const halftime = new Date("2026-08-08T15:47:00.000Z");
    const finishSeen = new Date("2026-08-08T15:55:00.000Z");
    const recheckAt = new Date("2026-08-08T16:55:00.000Z");
    const encoded = encodeDocument({
      _id: "m1",
      match_id: "m1",
      kickoff_at: KICKOFF,
      live_phase: "ft",
      display_minute: 90,
      stoppage_time: null,
      next_poll_at: nextPoll,
      halftime_first_seen_at: halftime,
      finish_first_seen_at: finishSeen,
      finish_first_snapshot: {
        provider: "2026-08-08T14:00:00.000Z",
        home_score: 1,
        away_score: 0,
        seen_at: seenAt,
      },
      recheck_at: recheckAt,
      recheck_status: "pending",
      result_provider_used: "5dollar",
      created_at: NOW,
      updated_at: NOW,
    });
    expect(encoded.next_poll_at).toBe("2026-08-08T16:00:00.000Z");
    expect(encoded.halftime_first_seen_at).toBe("2026-08-08T15:47:00.000Z");
    expect(encoded.finish_first_seen_at).toBe("2026-08-08T15:55:00.000Z");
    expect(encoded.recheck_at).toBe("2026-08-08T16:55:00.000Z");
    const encodedSnap = encoded.finish_first_snapshot as {
      provider: string;
      home_score: number;
      seen_at: string;
    };
    expect(encodedSnap.seen_at).toBe("2026-08-08T15:55:00.000Z");
    expect(encodedSnap.provider).toBe("2026-08-08T14:00:00.000Z");
    expect(encodedSnap.home_score).toBe(1);

    const decoded = decodeDocument(
      cloudBaseCollectionName("football_test", "matches"),
      encoded,
    );
    expect((decoded.kickoff_at as Date).getTime()).toBe(KICKOFF.getTime());
    expect((decoded.next_poll_at as Date).getTime()).toBe(nextPoll.getTime());
    expect((decoded.halftime_first_seen_at as Date).getTime()).toBe(halftime.getTime());
    expect((decoded.finish_first_seen_at as Date).getTime()).toBe(finishSeen.getTime());
    expect((decoded.recheck_at as Date).getTime()).toBe(recheckAt.getTime());
    expect(decoded.live_phase).toBe("ft");
    expect(decoded.display_minute).toBe(90);
    expect(decoded.stoppage_time).toBeNull();
    expect(decoded.recheck_status).toBe("pending");
    expect(decoded.result_provider_used).toBe("5dollar");
    const snap = decoded.finish_first_snapshot as {
      provider: string;
      home_score: number;
      away_score: number;
      seen_at: Date;
    };
    expect(snap.seen_at).toBeInstanceOf(Date);
    expect(snap.seen_at.getTime()).toBe(seenAt.getTime());
    expect(snap.provider).toBe("2026-08-08T14:00:00.000Z");
    expect(typeof snap.provider).toBe("string");
    expect(snap.home_score).toBe(1);
    expect(snap.away_score).toBe(0);

    const legacy = decodeDocument("matches", {
      _id: "old-match",
      match_id: "old-match",
      kickoff_at: KICKOFF.toISOString(),
      created_at: NOW.toISOString(),
    });
    expect(legacy.canonical_match_id).toBe("old-match");
    expect(legacy.superseded_by).toBeNull();
    expect((legacy.kickoff_at as Date).getTime()).toBe(KICKOFF.getTime());
    expect(legacy.live_phase).toBeUndefined();
    expect(legacy.display_minute).toBeUndefined();
    expect(legacy.stoppage_time).toBeUndefined();
    expect(legacy.next_poll_at).toBeUndefined();
    expect(legacy.halftime_first_seen_at).toBeUndefined();
    expect(legacy.finish_first_seen_at).toBeUndefined();
    expect(legacy.finish_first_snapshot).toBeUndefined();
    expect(legacy.recheck_at).toBeUndefined();
    expect(legacy.recheck_status).toBeUndefined();
    expect(legacy.result_provider_used).toBeUndefined();

    const nulled = decodeDocument("matches", {
      _id: "m-null",
      match_id: "m-null",
      finish_first_snapshot: null,
      next_poll_at: null,
      halftime_first_seen_at: null,
      finish_first_seen_at: null,
      recheck_at: null,
      live_phase: null,
    });
    expect(nulled.finish_first_snapshot).toBeNull();
    expect(nulled.next_poll_at).toBeNull();
    expect(nulled.halftime_first_seen_at).toBeNull();
    expect(nulled.finish_first_seen_at).toBeNull();
    expect(nulled.recheck_at).toBeNull();
    expect(nulled.live_phase).toBeNull();
  });

  it("LeagueSeason 封冠日期 JSONB 往返，旧文档缺字段仍可解码", () => {
    const started = new Date("2026-05-24T18:00:00.000Z");
    const next = new Date("2026-05-24T18:10:00.000Z");
    const ended = new Date("2026-05-24T16:00:00.000Z");
    const confirmedAt = new Date("2026-05-24T17:00:00.000Z");
    const encoded = encodeDocument({
      _id: "premier_league:2025-26",
      league_id: "premier_league",
      season_id: "2025-26",
      ended_at: ended,
      completion_confirmed_at: null,
      reopened_at: null,
      created_at: NOW,
      updated_at: NOW,
      manual_override: {
        confirmed_by: "admin-1",
        confirmed_at: confirmedAt,
        evidence: "manual",
      },
      season_phase_state: "completed",
      champion_status: "polling",
      champion_source: null,
      champion_wikidata_qid: "Q123",
      champion_poll_started_at: started,
      champion_next_poll_at: next,
      champion_poll_attempts: 2,
    });
    expect(encoded.ended_at).toBe("2026-05-24T16:00:00.000Z");
    expect(encoded.champion_poll_started_at).toBe("2026-05-24T18:00:00.000Z");
    expect(encoded.champion_next_poll_at).toBe("2026-05-24T18:10:00.000Z");
    expect((encoded.manual_override as { confirmed_at: string }).confirmed_at).toBe(
      "2026-05-24T17:00:00.000Z",
    );

    const decoded = decodeDocument("league_seasons", encoded);
    expect((decoded.ended_at as Date).getTime()).toBe(ended.getTime());
    expect(decoded.completion_confirmed_at).toBeNull();
    expect(decoded.reopened_at).toBeNull();
    expect((decoded.created_at as Date).getTime()).toBe(NOW.getTime());
    expect((decoded.champion_poll_started_at as Date).getTime()).toBe(started.getTime());
    expect((decoded.champion_next_poll_at as Date).getTime()).toBe(next.getTime());
    expect(
      (decoded.manual_override as { confirmed_at: Date }).confirmed_at,
    ).toBeInstanceOf(Date);
    expect((decoded.manual_override as { confirmed_at: Date }).confirmed_at.getTime()).toBe(
      confirmedAt.getTime(),
    );
    expect(decoded.season_phase_state).toBe("completed");
    expect(decoded.champion_status).toBe("polling");
    expect(decoded.champion_source).toBeNull();
    expect(decoded.champion_wikidata_qid).toBe("Q123");
    expect(decoded.champion_poll_attempts).toBe(2);

    const physical = decodeDocument(
      cloudBaseCollectionName("football_test", "league_seasons"),
      encoded,
    );
    expect(physical.champion_poll_started_at).toBeInstanceOf(Date);
    expect((physical.champion_next_poll_at as Date).getTime()).toBe(next.getTime());

    const legacy = decodeDocument("league_seasons", {
      _id: "old-season",
      league_id: "serie_a",
      season_id: "2024-25",
      ended_at: ended.toISOString(),
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      manual_override: null,
    });
    expect((legacy.ended_at as Date).getTime()).toBe(ended.getTime());
    expect((legacy.created_at as Date).getTime()).toBe(NOW.getTime());
    expect(legacy.manual_override).toBeNull();
    expect(legacy.season_phase_state).toBeUndefined();
    expect(legacy.champion_status).toBeUndefined();
    expect(legacy.champion_source).toBeUndefined();
    expect(legacy.champion_wikidata_qid).toBeUndefined();
    expect(legacy.champion_poll_started_at).toBeUndefined();
    expect(legacy.champion_next_poll_at).toBeUndefined();
    expect(legacy.champion_poll_attempts).toBeUndefined();

    const nulled = decodeDocument("league_seasons", {
      _id: "season-null",
      champion_poll_started_at: null,
      champion_next_poll_at: null,
      champion_source: null,
      champion_wikidata_qid: null,
    });
    expect(nulled.champion_poll_started_at).toBeNull();
    expect(nulled.champion_next_poll_at).toBeNull();
    expect(nulled.champion_source).toBeNull();
    expect(nulled.season_phase_state).toBeUndefined();
  });

  it("result_reviews 嵌套冻结/观察时间 JSONB 往返，原始载荷时间字符串不解码", () => {
    const frozenAt = new Date("2026-08-08T16:00:00.000Z");
    const observedAt = new Date("2026-08-08T17:00:00.000Z");
    const resolvedAt = new Date("2026-08-08T18:00:00.000Z");
    const encoded = encodeDocument({
      _id: "rev-1",
      review_id: "rev-1",
      kind: "second_confirm_mismatch",
      match_id: "m1",
      league_id: "premier_league",
      season_id: "2025-26",
      frozen_score: {
        home: 1,
        away: 0,
        frozen_at: frozenAt,
        provider: "2026-08-08T14:00:00.000Z",
      },
      observed_score: {
        home: null,
        away: 2,
        status: "FT",
        observed_at: observedAt,
        provider: "bsd",
      },
      raw_payloads: {
        primary: { fetched_at: frozenAt.toISOString() },
        secondary: { snapshot_id: "snap-1" },
      },
      status: "resolved",
      resolved_by: "admin-1",
      resolved_at: resolvedAt,
      resolution: "confirmed",
      created_at: NOW,
      schema_version: 1,
    });
    const encodedFrozen = encoded.frozen_score as { frozen_at: string; provider: string; home: number };
    const encodedObserved = encoded.observed_score as { observed_at: string; home: null; away: number };
    expect(encodedFrozen.frozen_at).toBe("2026-08-08T16:00:00.000Z");
    expect(encodedFrozen.provider).toBe("2026-08-08T14:00:00.000Z");
    expect(encodedFrozen.home).toBe(1);
    expect(encodedObserved.observed_at).toBe("2026-08-08T17:00:00.000Z");
    expect(encodedObserved.home).toBeNull();
    expect(encoded.resolved_at).toBe("2026-08-08T18:00:00.000Z");
    expect(encoded.created_at).toBe("2026-08-09T12:00:00.000Z");
    expect((encoded.raw_payloads as { primary: { fetched_at: string } }).primary.fetched_at).toBe(
      "2026-08-08T16:00:00.000Z",
    );

    const decoded = decodeDocument(cloudBaseCollectionName("football_test", "result_reviews"), encoded);
    const frozen = decoded.frozen_score as {
      home: number;
      away: number;
      frozen_at: Date;
      provider: string;
    };
    const observed = decoded.observed_score as {
      home: number | null;
      away: number;
      status: string;
      observed_at: Date;
      provider: string;
    };
    expect(frozen.frozen_at).toBeInstanceOf(Date);
    expect(frozen.frozen_at.getTime()).toBe(frozenAt.getTime());
    expect(frozen.provider).toBe("2026-08-08T14:00:00.000Z");
    expect(typeof frozen.provider).toBe("string");
    expect(frozen.home).toBe(1);
    expect(frozen.away).toBe(0);
    expect(observed.observed_at).toBeInstanceOf(Date);
    expect(observed.observed_at.getTime()).toBe(observedAt.getTime());
    expect(observed.home).toBeNull();
    expect(observed.away).toBe(2);
    expect(observed.status).toBe("FT");
    expect(observed.provider).toBe("bsd");
    expect((decoded.resolved_at as Date).getTime()).toBe(resolvedAt.getTime());
    expect((decoded.created_at as Date).getTime()).toBe(NOW.getTime());
    expect(decoded.kind).toBe("second_confirm_mismatch");
    expect(decoded.status).toBe("resolved");
    const raw = decoded.raw_payloads as { primary: { fetched_at: string }; secondary: { snapshot_id: string } };
    expect(raw.primary.fetched_at).toBe("2026-08-08T16:00:00.000Z");
    expect(typeof raw.primary.fetched_at).toBe("string");
    expect(raw.secondary.snapshot_id).toBe("snap-1");

    const changed = decodeDocument("result_reviews", {
      _id: "rev-2",
      kind: "one_hour_recheck_changed",
      status: "open",
      frozen_score: {
        home: 2,
        away: 2,
        frozen_at: frozenAt.toISOString(),
        provider: "5dollar",
      },
      observed_score: {
        home: 3,
        away: 2,
        status: "FT",
        observed_at: observedAt.toISOString(),
        provider: "5dollar",
      },
      raw_payloads: { primary: { score: "1-1" } },
      resolved_by: null,
      resolved_at: null,
      resolution: null,
      created_at: NOW.toISOString(),
    });
    expect(changed.kind).toBe("one_hour_recheck_changed");
    expect(changed.status).toBe("open");
    expect(changed.resolved_at).toBeNull();
    expect(changed.resolved_by).toBeNull();
    expect(changed.resolution).toBeNull();
    expect((changed.frozen_score as { frozen_at: Date }).frozen_at).toBeInstanceOf(Date);
    expect((changed.frozen_score as { frozen_at: Date }).frozen_at.getTime()).toBe(frozenAt.getTime());
    expect((changed.observed_score as { observed_at: Date; home: number }).observed_at.getTime()).toBe(
      observedAt.getTime(),
    );
    expect((changed.observed_score as { home: number }).home).toBe(3);
    expect((changed.raw_payloads as { secondary?: unknown }).secondary).toBeUndefined();

    const plan = buildPostgresSchemaPlan("football_test", "football_test");
    const table = plan.tables.find((item) => item.logical === "result_reviews");
    expect(table?.table).toBe("football_test_result_reviews");
    expect(table?.sql).toContain("document jsonb NOT NULL");
    const fn = `"football_test"."${JSONB_UTC_TIMESTAMPTZ_FUNCTION}"`;
    const byStatus = plan.indexes.find((item) => item.name === "ix_result_reviews_status_created");
    expect(byStatus?.unique).toBe(false);
    expect(byStatus?.sql).toContain(`(document ->> 'status')`);
    expect(byStatus?.sql).toContain(`${fn}((document ->> 'created_at'))) DESC`);
    expect(byStatus?.sql).not.toContain("::timestamptz");
    const byId = plan.indexes.find((item) => item.name === "uk_result_reviews_review_id");
    expect(byId?.unique).toBe(true);
    expect(byId?.sql).toContain(`((document ->> 'review_id'))`);
    const byMatch = plan.indexes.find((item) => item.name === "ix_result_reviews_match");
    expect(byMatch?.sql).toContain(`((document ->> 'match_id'))`);
  });

  it("matches 手动控制与 Provider 观测内嵌 Date 往返无精度丢失且兼容缺失字段", () => {
    const observedAt = new Date("2026-12-03T22:49:00.000Z");
    const updatedAt = new Date("2026-12-03T22:50:00.000Z");
    const previousKickoff = new Date("2026-12-03T23:00:00.000Z");
    const doc: CloudBaseDocument = {
      _id: "m-manual",
      match_id: "m-manual",
      canonical_match_id: "m-manual",
      superseded_by: null,
      kickoff_at: "2026-12-03T15:00:00.000Z",
      control_mode: "manual",
      manual_control: {
        updated_by: "admin-1",
        updated_at: updatedAt.toISOString(),
        reason: "官方公告推迟",
        previous_match_status: "scheduled",
        previous_kickoff_at: previousKickoff.toISOString(),
      },
      provider_last_observed: {
        provider: "bsd",
        match_status: "scheduled",
        raw_status: "NS",
        kickoff_at: "2026-12-03T15:00:00.000Z",
        live_phase: null,
        display_minute: null,
        regular_home_score: null,
        regular_away_score: null,
        observed_at: observedAt.toISOString(),
      },
    };
    const decoded = decodeDocument("matches", doc);
    const manual = decoded.manual_control as {
      updated_at: Date;
      previous_kickoff_at: Date;
    };
    const observed = decoded.provider_last_observed as {
      kickoff_at: Date;
      observed_at: Date;
    };
    expect(manual.updated_at).toBeInstanceOf(Date);
    expect(manual.updated_at.getTime()).toBe(updatedAt.getTime());
    expect(manual.previous_kickoff_at.getTime()).toBe(previousKickoff.getTime());
    expect(observed.kickoff_at).toBeInstanceOf(Date);
    expect(observed.observed_at.getTime()).toBe(observedAt.getTime());
    expect(decoded.kickoff_at).toBeInstanceOf(Date);

    const roundTrip = decodeDocument("matches", encodeDocument(decoded));
    expect(
      (roundTrip.provider_last_observed as { observed_at: Date }).observed_at.getTime(),
    ).toBe(observedAt.getTime());

    const legacy = decodeDocument("matches", {
      _id: "m-legacy",
      match_id: "m-legacy",
      kickoff_at: NOW.toISOString(),
    });
    expect(legacy.control_mode).toBeUndefined();
    expect(legacy.manual_control).toBeUndefined();
    expect(legacy.provider_last_observed).toBeUndefined();
  });

  it("查询值中的 Date/嵌套条件编码为同一 UTC ISO", () => {
    expect(encodeQueryValue(KICKOFF)).toBe("2026-08-08T14:00:00.000Z");
    expect(encodeQueryValue({ kickoff_at: { __lte: NOW } })).toEqual({
      kickoff_at: { __lte: "2026-08-09T12:00:00.000Z" },
    });
    expect(encodeQueryValue(["a", NOW])).toEqual(["a", "2026-08-09T12:00:00.000Z"]);
    expect(encodeQueryValue(null)).toBeNull();
  });
});
