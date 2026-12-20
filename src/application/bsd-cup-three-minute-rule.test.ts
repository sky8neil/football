import { describe, expect, it } from "vitest";
import { MatchStatus, SettlementStatus } from "../domain/enums.js";
import { classifyScoreDiagnosticReason } from "../provider/bsd-adapter.js";
import { classifyBsdStage } from "../provider/bsd-period.js";
import {
  BSD_CUP_FINISH_LABEL,
  BSD_CUP_PENDING_VERIFY_LABEL,
  BSD_CUP_REGULAR_ANNOTATION,
  BSD_CUP_STALL_THRESHOLD_MS,
  evaluateBsdCupThreeMinuteRule,
  nextBsdCupRecheckAt,
  reconcileBsdCupLateData,
  resolveBsdCupThreeMinuteRuleConfig,
  type BsdCupObservationInput,
  type BsdCupThreeMinuteRuleConfig,
} from "./bsd-cup-three-minute-rule.js";

const ON_CONFIG: BsdCupThreeMinuteRuleConfig = { mode: "on", allowedLeagues: null };
const SHADOW_CONFIG: BsdCupThreeMinuteRuleConfig = { mode: "shadow", allowedLeagues: null };
const OFF_CONFIG: BsdCupThreeMinuteRuleConfig = { mode: "off", allowedLeagues: null };

function baseInput(overrides: Partial<BsdCupObservationInput> = {}): BsdCupObservationInput {
  return {
    provider: "bsd",
    league_id: "copa_del_rey",
    match_status: MatchStatus.Live,
    settlement_status: SettlementStatus.Waiting,
    manual_control_active: false,
    is_successful_confirmation: true,
    is_explicit_valid_ft: false,
    stage_kind: "penalties_in_play",
    display_minute: 120,
    stoppage_time: null,
    trusted_regular_score: { home: 1, away: 1, source: "bsd" },
    extra_score: null,
    penalty_score: { home: 4, away: 3, source: "bsd" },
    score_diagnostic_reason: "missing_extra_time",
    missing_subsequent_phase_data: true,
    ...overrides,
  };
}

describe("classifyBsdStage", () => {
  it("never classifies 90', stoppage, paused, or interrupted as regular_ended", () => {
    expect(classifyBsdStage({ status: "2nd_half", period: "2H", current_minute: 90 })).toBe("regular_in_play");
    expect(classifyBsdStage({ status: "2nd_half", period: "2H", current_minute: 94, injury_time: 4 })).toBe("regular_in_play");
    expect(classifyBsdStage({ status: "paused", period: "2H", current_minute: 90 })).toBe("paused_or_interrupted");
    expect(classifyBsdStage({ status: "interrupted", period: "ET", current_minute: 100 })).toBe("paused_or_interrupted");
  });

  it("distinguishes regular_ended, extra_time_in_play, penalties_in_play, and final", () => {
    expect(classifyBsdStage({ status: "inprogress", period: "after_90" })).toBe("regular_ended");
    expect(classifyBsdStage({ status: "inprogress", regular_time_ended: true })).toBe("regular_ended");
    expect(classifyBsdStage({ status: "extratime", period: "ET", current_minute: 95 })).toBe("extra_time_in_play");
    expect(classifyBsdStage({ status: "penalties", period: "PEN", has_penalty_shootout: true })).toBe("penalties_in_play");
    expect(classifyBsdStage({ status: "finished", period: "FT" })).toBe("final");
    expect(classifyBsdStage({ status: "aet", period: "ET" })).toBe("final");
  });
});

describe("classifyScoreDiagnosticReason", () => {
  it("separates missing fields from contradictions", () => {
    expect(classifyScoreDiagnosticReason("missing_extra_time")).toBe("missing_field");
    expect(classifyScoreDiagnosticReason("missing_total")).toBe("missing_field");
    expect(classifyScoreDiagnosticReason("inconsistent_periods")).toBe("contradiction");
    expect(classifyScoreDiagnosticReason("invalid_component")).toBe("contradiction");
    expect(classifyScoreDiagnosticReason("invalid_fulltime")).toBe("contradiction");
    expect(classifyScoreDiagnosticReason("unknown")).toBe("unknown");
  });
});

describe("resolveBsdCupThreeMinuteRuleConfig", () => {
  it("defaults to off and parses shadow/on and league allowlist", () => {
    expect(resolveBsdCupThreeMinuteRuleConfig({})).toEqual({ mode: "off", allowedLeagues: null });
    expect(resolveBsdCupThreeMinuteRuleConfig({ FOOTBALL_BSD_CUP_3M_RULE: "shadow" })).toEqual({
      mode: "shadow",
      allowedLeagues: null,
    });
    const on = resolveBsdCupThreeMinuteRuleConfig({
      FOOTBALL_BSD_CUP_3M_RULE: "on",
      FOOTBALL_BSD_CUP_3M_RULE_LEAGUES: "copa_del_rey, fa_cup",
    });
    expect(on.mode).toBe("on");
    expect(on.allowedLeagues?.has("copa_del_rey")).toBe(true);
    expect(on.allowedLeagues?.has("fa_cup")).toBe(true);
  });
});

describe("evaluateBsdCupThreeMinuteRule", () => {
  const t0 = new Date("2026-12-19T16:00:00.000Z");

  it("does not trigger at exactly 180s and triggers on 181s successful recheck", () => {
    const start = evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput(), t0);
    expect(start.action).toBe("track_progress");
    if (start.action !== "track_progress") return;

    const at180 = new Date(t0.getTime() + BSD_CUP_STALL_THRESHOLD_MS);
    const exact180 = evaluateBsdCupThreeMinuteRule(ON_CONFIG, start.nextState, baseInput(), at180);
    expect(exact180.action).toBe("waiting");
    if (exact180.action !== "waiting") return;
    expect(exact180.elapsedMs).toBe(180_000);

    const at181 = new Date(t0.getTime() + BSD_CUP_STALL_THRESHOLD_MS + 1_000);
    const after181 = evaluateBsdCupThreeMinuteRule(ON_CONFIG, exact180.nextState, baseInput(), at181);
    expect(after181.action).toBe("finish_with_regular_score");
    if (after181.action !== "finish_with_regular_score") return;
    expect(after181.displayLabel).toBe(BSD_CUP_FINISH_LABEL);
    expect(after181.annotation).toBe(BSD_CUP_REGULAR_ANNOTATION);
    expect(after181.regularScore).toMatchObject({ home: 1, away: 1, source: "bsd" });
    expect(after181.penaltyScore).toMatchObject({ home: 4, away: 3, source: "bsd" });
    expect(after181.nextRecheckAt.getTime()).toBe(at181.getTime() + 5 * 60_000);
  });

  it("supports shadow mode without marking match finished", () => {
    const start = evaluateBsdCupThreeMinuteRule(SHADOW_CONFIG, null, baseInput(), t0);
    if (start.action !== "track_progress") throw new Error("expected track_progress");

    const at181 = new Date(t0.getTime() + 181_000);
    const decision = evaluateBsdCupThreeMinuteRule(SHADOW_CONFIG, start.nextState, baseInput(), at181);
    expect(decision.action).toBe("shadow_trigger");
    if (decision.action !== "shadow_trigger") return;
    expect(decision.nextState.triggered_at).toBeNull();
    expect(decision.hasTrustedRegularScore).toBe(true);
  });

  it("stays off for disabled flag, normal leagues, non-BSD, explicit FT, and protected matches", () => {
    expect(evaluateBsdCupThreeMinuteRule(OFF_CONFIG, null, baseInput(), t0).action).toBe("none");
    expect(evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ league_id: "la_liga" }), t0).action).toBe("none");
    expect(evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ provider: "5dollar" }), t0).action).toBe("none");
    expect(evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ is_explicit_valid_ft: true }), t0).action).toBe("none");
    expect(evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ manual_control_active: true }), t0).action).toBe("none");
    expect(
      evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ settlement_status: SettlementStatus.Settled }), t0).action,
    ).toBe("none");
    expect(
      evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ settlement_status: SettlementStatus.Voided }), t0).action,
    ).toBe("none");
  });

  it("routes contradictions to separate review instead of waiting", () => {
    const res = evaluateBsdCupThreeMinuteRule(
      ON_CONFIG,
      null,
      baseInput({ score_diagnostic_reason: "inconsistent_periods", trusted_regular_score: null }),
      t0,
    );
    expect(res.action).toBe("review_contradiction");
    if (res.action !== "review_contradiction") return;
    expect(res.reason).toBe("inconsistent_periods");
  });

  it("resets timer on valid phase progress and ignores unconfirmed responses", () => {
    const start = evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, baseInput({ display_minute: 95, stage_kind: "extra_time_in_play", penalty_score: null }), t0);
    if (start.action !== "track_progress") throw new Error("expected track_progress");

    const tUnconfirmed = new Date(t0.getTime() + 185_000);
    const failed = evaluateBsdCupThreeMinuteRule(
      ON_CONFIG,
      start.nextState,
      baseInput({ is_successful_confirmation: false, display_minute: 95, stage_kind: "extra_time_in_play", penalty_score: null }),
      tUnconfirmed,
    );
    expect(failed.action).toBe("none");

    const tProgress = new Date(t0.getTime() + 100_000);
    const progressed = evaluateBsdCupThreeMinuteRule(
      ON_CONFIG,
      start.nextState,
      baseInput({ display_minute: 98, stage_kind: "extra_time_in_play", penalty_score: null }),
      tProgress,
    );
    expect(progressed.action).toBe("track_progress");
    if (progressed.action !== "track_progress") return;
    expect(progressed.nextState.anchor_at).toBe(tProgress.toISOString());

    const tTooSoon = new Date(tProgress.getTime() + 150_000);
    const stillWaiting = evaluateBsdCupThreeMinuteRule(
      ON_CONFIG,
      progressed.nextState,
      baseInput({ display_minute: 98, stage_kind: "extra_time_in_play", penalty_score: null }),
      tTooSoon,
    );
    expect(stillWaiting.action).toBe("waiting");
  });

  it("marks pending verification without guessing score when trusted regular score is missing", () => {
    const input = baseInput({ trusted_regular_score: null });
    const start = evaluateBsdCupThreeMinuteRule(ON_CONFIG, null, input, t0);
    if (start.action !== "track_progress") throw new Error("expected track_progress");

    const at181 = new Date(t0.getTime() + 181_000);
    const decision = evaluateBsdCupThreeMinuteRule(ON_CONFIG, start.nextState, input, at181);
    expect(decision.action).toBe("finish_pending_verification");
    if (decision.action !== "finish_pending_verification") return;
    expect(decision.displayLabel).toBe(BSD_CUP_PENDING_VERIFY_LABEL);
    expect(decision.annotation).toBeNull();
    expect(decision.nextState.pending_verification).toBe(true);
  });
});

describe("reconcileBsdCupLateData", () => {
  const t0 = new Date("2026-12-19T16:00:00.000Z");

  it("schedules 5m -> 15m -> 60m -> daily rechecks", () => {
    expect(nextBsdCupRecheckAt(t0, 0).getTime() - t0.getTime()).toBe(5 * 60_000);
    expect(nextBsdCupRecheckAt(t0, 1).getTime() - t0.getTime()).toBe(15 * 60_000);
    expect(nextBsdCupRecheckAt(t0, 2).getTime() - t0.getTime()).toBe(60 * 60_000);
    expect(nextBsdCupRecheckAt(t0, 3).getTime() - t0.getTime()).toBe(24 * 60 * 60_000);
  });

  it("fills missing extra-time segment and flags conflicting regular score without overwriting", () => {
    const initial = {
      stage_kind: "penalties_in_play" as const,
      anchor_at: t0.toISOString(),
      last_progress_at: t0.toISOString(),
      last_progress_fingerprint: "abc",
      regular_score: { home: 1, away: 1, source: "bsd", recorded_at: t0.toISOString() },
      extra_score: null,
      penalty_score: { home: 4, away: 3, source: "bsd", recorded_at: t0.toISOString() },
      triggered_at: t0.toISOString(),
      pending_verification: false,
      recheck_stage: 0,
      next_recheck_at: new Date(t0.getTime() + 5 * 60_000).toISOString(),
    };

    const filled = reconcileBsdCupLateData(
      initial,
      {
        trusted_regular_score: { home: 1, away: 1, source: "bsd" },
        extra_score: { home: 0, away: 0, source: "bsd" },
        penalty_score: { home: 4, away: 3, source: "bsd" },
      },
      new Date(t0.getTime() + 5 * 60_000),
    );
    expect(filled.kind).toBe("filled_missing_segments");
    expect(filled.filledFields).toEqual(["extra_score"]);
    expect(filled.nextState.extra_score).toMatchObject({ home: 0, away: 0, source: "bsd" });

    const conflict = reconcileBsdCupLateData(
      filled.nextState,
      {
        trusted_regular_score: { home: 2, away: 1, source: "bsd" },
        extra_score: { home: 0, away: 0, source: "bsd" },
        penalty_score: null,
      },
      new Date(t0.getTime() + 20 * 60_000),
    );
    expect(conflict.kind).toBe("regular_score_conflict");
    expect(conflict.nextState.regular_score).toMatchObject({ home: 1, away: 1 });
  });
});
