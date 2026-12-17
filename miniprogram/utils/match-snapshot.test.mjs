import { describe, expect, it } from "vitest";
import {
  createMatchSnapshotStore,
  isNewerSnapshotVersion,
  isSnapshotRegression,
  mergeMatchSnapshot,
  resolveMatchSnapshot,
  shouldKeepPreviousSnapshot,
  snapshotOf,
} from "./match-snapshot.js";

function liveMatch(overrides = {}) {
  return {
    match_id: "match-1",
    match_status: "live",
    live_phase: "second_half",
    display_minute: 70,
    stoppage_time: 0,
    live_home_score: 2,
    live_away_score: 1,
    regular_home_score: null,
    regular_away_score: null,
    live_score_updated_at: "2026-12-15T11:57:00.000Z",
    last_valid_observed_at: "2026-12-15T11:58:00.000Z",
    server_now: "2026-12-15T12:00:00.000Z",
    freshness: "fresh",
    freshness_thresholds_s: [90, 180, 300],
    freshness_since: "2026-12-15T11:30:00.000Z",
    can_predict: false,
    can_predict_reason: "CLOSED",
    is_prediction_closed: true,
    settlement_status: "pending",
    ...overrides,
  };
}

describe("比赛快照合并（R4-23）", () => {
  it("server_now 或观测时间倒退时整组保留比分、阶段、分钟与观测时间", () => {
    const previous = snapshotOf(liveMatch());
    const incoming = liveMatch({
      display_minute: 65,
      live_phase: "first_half",
      live_home_score: 1,
      live_away_score: 1,
      live_score_updated_at: "2026-12-15T11:40:00.000Z",
      last_valid_observed_at: "2026-12-15T11:50:00.000Z",
      server_now: "2026-12-15T11:55:00.000Z",
    });

    expect(isSnapshotRegression(previous, incoming)).toBe(true);
    const merged = mergeMatchSnapshot(previous, incoming);
    expect(merged.live_home_score).toBe(2);
    expect(merged.live_away_score).toBe(1);
    expect(merged.display_minute).toBe(70);
    expect(merged.live_phase).toBe("second_half");
    expect(merged.last_valid_observed_at).toBe("2026-12-15T11:58:00.000Z");
    expect(merged.server_now).toBe("2026-12-15T12:00:00.000Z");
  });

  it("直播观测从有效变缺失时保留整组旧快照", () => {
    const previous = snapshotOf(liveMatch());
    const incoming = liveMatch({
      live_home_score: null,
      live_away_score: null,
      last_valid_observed_at: null,
      server_now: "2026-12-15T12:00:30.000Z",
    });

    expect(isSnapshotRegression(previous, incoming)).toBe(true);
    const merged = mergeMatchSnapshot(previous, incoming);
    expect(merged.live_home_score).toBe(2);
    expect(merged.last_valid_observed_at).toBe("2026-12-15T11:58:00.000Z");
  });

  it("资格、取消提示与封盘字段独立按新响应更新", () => {
    const previous = snapshotOf(liveMatch());
    const incoming = liveMatch({
      live_home_score: 1,
      live_away_score: 1,
      last_valid_observed_at: "2026-12-15T11:50:00.000Z",
      server_now: "2026-12-15T11:55:00.000Z",
      can_predict: true,
      can_predict_reason: null,
      is_prediction_closed: false,
      settlement_status: "voided",
      my_prediction: { pred_home_score: 1, pred_away_score: 0, eligibility: "cancelled_early_start" },
    });

    const merged = mergeMatchSnapshot(previous, incoming);
    expect(merged.live_home_score).toBe(2);
    expect(merged.can_predict).toBe(true);
    expect(merged.can_predict_reason).toBe(null);
    expect(merged.is_prediction_closed).toBe(false);
    expect(merged.settlement_status).toBe("voided");
    expect(merged.my_prediction.eligibility).toBe("cancelled_early_start");
  });

  it("明确更新的正式纠错与合法终态按新版本处理", () => {
    const previous = snapshotOf(liveMatch());

    const corrected = liveMatch({
      live_home_score: 1,
      live_away_score: 1,
      live_score_updated_at: "2026-12-15T12:05:00.000Z",
      last_valid_observed_at: "2026-12-15T11:50:00.000Z",
      server_now: "2026-12-15T11:55:00.000Z",
    });
    expect(isNewerSnapshotVersion(previous, corrected)).toBe(true);
    expect(mergeMatchSnapshot(previous, corrected).live_home_score).toBe(1);

    const finished = liveMatch({
      match_status: "finished",
      live_phase: "full_time",
      display_minute: 90,
      regular_home_score: 1,
      regular_away_score: 1,
      last_valid_observed_at: null,
      server_now: "2026-12-15T11:55:00.000Z",
    });
    expect(isNewerSnapshotVersion(previous, finished)).toBe(true);
    expect(mergeMatchSnapshot(previous, finished).match_status).toBe("finished");
  });

  it("快照按查询条件、比赛 ID 与请求代次隔离，旧代次不能回填", () => {
    const store = createMatchSnapshotStore();
    const premier = "premier_league:2026-12-15";
    const laLiga = "la_liga:2026-12-15";

    store.save(premier, "match-1", { snapshot: snapshotOf(liveMatch()), serial: 5, offset: 1000 });
    store.save(laLiga, "match-1", {
      snapshot: snapshotOf(liveMatch({ live_home_score: 0, live_away_score: 0 })),
      serial: 2,
      offset: 0,
    });

    expect(store.get(premier, "match-1").snapshot.live_home_score).toBe(2);
    expect(store.get(laLiga, "match-1").snapshot.live_home_score).toBe(0);
    expect(store.hasNewer(premier, "match-1", 4)).toBe(true);
    expect(store.hasNewer(premier, "match-1", 5)).toBe(false);
    expect(store.hasNewer(laLiga, "match-1", 3)).toBe(false);

    store.clear(laLiga);
    expect(store.get(laLiga, "match-1")).toBe(null);
    expect(store.get(premier, "match-1")).not.toBe(null);
    store.clearAll();
    expect(store.get(premier, "match-1")).toBe(null);
  });

  it("R5-10: 响应时间前进但同场非终态比分版本倒退时整组保留，支持正式纠错与合法终态", () => {
    const previous = snapshotOf(liveMatch({
      live_home_score: 2,
      live_away_score: 0,
      live_score_updated_at: "2026-12-15T10:00:00.000Z",
      last_valid_observed_at: "2026-12-15T10:00:00.000Z",
      server_now: "2026-12-15T10:01:00.000Z",
    }));
    const regressedVersion = liveMatch({
      live_home_score: 1,
      live_away_score: 0,
      display_minute: 66,
      live_phase: "first_half",
      live_score_updated_at: "2026-12-15T09:59:00.000Z",
      last_valid_observed_at: "2026-12-15T10:00:00.000Z",
      server_now: "2026-12-15T10:02:00.000Z",
      can_predict: true,
      can_predict_reason: null,
      is_prediction_closed: false,
      settlement_status: "voided",
      my_prediction: { pred_home_score: 1, pred_away_score: 0, eligibility: "cancelled_early_start" },
    });

    expect(isSnapshotRegression(previous, regressedVersion)).toBe(true);
    expect(isNewerSnapshotVersion(previous, regressedVersion)).toBe(false);
    expect(shouldKeepPreviousSnapshot(previous, regressedVersion)).toBe(true);
    const resolved = resolveMatchSnapshot(previous, regressedVersion);
    expect(resolved.regressed).toBe(true);
    expect(resolved.item.live_home_score).toBe(2);
    expect(resolved.item.live_score_updated_at).toBe("2026-12-15T10:00:00.000Z");
    expect(resolved.item.server_now).toBe("2026-12-15T10:01:00.000Z");
    expect(resolved.item.display_minute).toBe(70);
    expect(resolved.item.live_phase).toBe("second_half");
    expect(resolved.item.can_predict).toBe(true);
    expect(resolved.item.can_predict_reason).toBe(null);
    expect(resolved.item.is_prediction_closed).toBe(false);
    expect(resolved.item.settlement_status).toBe("voided");
    expect(resolved.item.my_prediction.eligibility).toBe("cancelled_early_start");
    expect(mergeMatchSnapshot(previous, regressedVersion).live_home_score).toBe(2);

    // 10:03 正式纠错为 1 应接受
    const corrected = liveMatch({
      live_home_score: 1,
      live_away_score: 0,
      live_score_updated_at: "2026-12-15T10:03:00.000Z",
      last_valid_observed_at: "2026-12-15T10:00:00.000Z",
      server_now: "2026-12-15T10:03:00.000Z",
    });
    const acceptedCorrection = resolveMatchSnapshot(previous, corrected);
    expect(acceptedCorrection.regressed).toBe(false);
    expect(acceptedCorrection.item.live_home_score).toBe(1);
    expect(acceptedCorrection.item.live_score_updated_at).toBe("2026-12-15T10:03:00.000Z");

    // 任一侧缺少有效版本时间戳时不按版本倒退拦截
    const missingVersion = liveMatch({
      live_home_score: 1,
      live_score_updated_at: null,
      last_valid_observed_at: "2026-12-15T10:00:00.000Z",
      server_now: "2026-12-15T10:02:00.000Z",
    });
    expect(resolveMatchSnapshot(previous, missingVersion).regressed).toBe(false);

    // 合法终态（finished/cancelled/abandoned/postponed）即使版本更小或缺失也应接受
    for (const status of ["finished", "cancelled", "abandoned", "postponed"]) {
      const terminal = liveMatch({
        match_status: status,
        live_phase: status === "finished" ? "full_time" : null,
        regular_home_score: status === "finished" ? 1 : null,
        regular_away_score: status === "finished" ? 0 : null,
        live_score_updated_at: "2026-12-15T09:59:00.000Z",
        last_valid_observed_at: null,
        server_now: "2026-12-15T10:02:00.000Z",
      });
      const terminalResolved = resolveMatchSnapshot(previous, terminal);
      expect(terminalResolved.regressed).toBe(false);
      expect(terminalResolved.item.match_status).toBe(status);
    }

    // 终态不被更早版本的直播响应覆盖
    const finishedSnapshot = snapshotOf(liveMatch({
      match_status: "finished",
      live_phase: "full_time",
      regular_home_score: 2,
      regular_away_score: 0,
      live_score_updated_at: "2026-12-15T10:00:00.000Z",
      last_valid_observed_at: null,
      server_now: "2026-12-15T10:01:00.000Z",
    }));
    const staleLive = liveMatch({
      match_status: "live",
      live_home_score: 1,
      live_score_updated_at: "2026-12-15T09:59:00.000Z",
      last_valid_observed_at: "2026-12-15T09:59:00.000Z",
      server_now: "2026-12-15T10:02:00.000Z",
    });
    expect(resolveMatchSnapshot(finishedSnapshot, staleLive).regressed).toBe(true);
    expect(resolveMatchSnapshot(finishedSnapshot, staleLive).item.match_status).toBe("finished");

    // 换场（不同 match_id）互不比较或覆盖
    const otherMatch = liveMatch({
      match_id: "match-2",
      live_home_score: 0,
      live_away_score: 0,
      live_score_updated_at: "2026-12-15T09:50:00.000Z",
      last_valid_observed_at: "2026-12-15T09:50:00.000Z",
      server_now: "2026-12-15T09:51:00.000Z",
    });
    const crossMatch = resolveMatchSnapshot(previous, otherMatch);
    expect(crossMatch.regressed).toBe(false);
    expect(crossMatch.item.match_id).toBe("match-2");
    expect(crossMatch.item.live_home_score).toBe(0);
  });
});
