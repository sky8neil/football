import { describe, expect, it } from "vitest";
import { MatchLivePhase, MatchStatus } from "../domain/enums.js";
import {
  PERIOD_START_REWRITE_THRESHOLD_MS,
  advanceLiveState,
  derivePeriodStartedAt,
  resolveDisplayMinute,
  shouldReplacePeriodStartedAt,
} from "./live-minute.js";

const NOW = new Date("2026-12-01T20:10:30.000Z");

describe("advanceLiveState", () => {
  it("阶段只前进、同阶段分钟不回退", () => {
    expect(advanceLiveState(MatchLivePhase.FirstHalf, 45, MatchLivePhase.Halftime, null))
      .toEqual({ live_phase: MatchLivePhase.Halftime, display_minute: null });
    expect(advanceLiveState(MatchLivePhase.Halftime, null, MatchLivePhase.FirstHalf, 46))
      .toEqual({ live_phase: MatchLivePhase.Halftime, display_minute: null });
    expect(advanceLiveState(MatchLivePhase.EtFirstHalf, 105, MatchLivePhase.EtFirstHalf, 92))
      .toEqual({ live_phase: MatchLivePhase.EtFirstHalf, display_minute: 105 });
    expect(advanceLiveState(MatchLivePhase.EtFirstHalf, 105, MatchLivePhase.EtSecondHalf, 106))
      .toEqual({ live_phase: MatchLivePhase.EtSecondHalf, display_minute: 106 });
  });

  it("null 不得覆盖已有阶段", () => {
    expect(advanceLiveState(MatchLivePhase.SecondHalf, 72, null, null))
      .toEqual({ live_phase: MatchLivePhase.SecondHalf, display_minute: 72 });
    expect(advanceLiveState(MatchLivePhase.EtFirstHalf, 105, null, 92))
      .toEqual({ live_phase: MatchLivePhase.EtFirstHalf, display_minute: 105 });
    expect(advanceLiveState(MatchLivePhase.Halftime, null, null, 92))
      .toEqual({ live_phase: MatchLivePhase.Halftime, display_minute: null });
  });

  it("允许补时口径切换（93′ → display 90 + stoppage）", () => {
    expect(advanceLiveState(MatchLivePhase.SecondHalf, 93, MatchLivePhase.SecondHalfStoppage, 90))
      .toEqual({ live_phase: MatchLivePhase.SecondHalfStoppage, display_minute: 90 });
  });
});

describe("derivePeriodStartedAt", () => {
  it("back-computes the period start from the provider minute", () => {
    expect(derivePeriodStartedAt(MatchLivePhase.FirstHalf, 10, NOW)?.toISOString())
      .toBe("2026-12-01T20:01:30.000Z");
    expect(derivePeriodStartedAt(MatchLivePhase.SecondHalf, 60, NOW)?.toISOString())
      .toBe("2026-12-01T19:56:30.000Z");
  });

  it("returns null for halftime, stoppage and invalid minutes", () => {
    expect(derivePeriodStartedAt(MatchLivePhase.Halftime, 45, NOW)).toBeNull();
    expect(derivePeriodStartedAt(MatchLivePhase.FirstHalfStoppage, 47, NOW)).toBeNull();
    expect(derivePeriodStartedAt(MatchLivePhase.FirstHalf, null, NOW)).toBeNull();
    expect(derivePeriodStartedAt(MatchLivePhase.FirstHalf, 0, NOW)).toBeNull();
  });
});

describe("shouldReplacePeriodStartedAt", () => {
  it("writes on first anchor, phase change, or a >= 90s drift", () => {
    const previous = new Date("2026-12-01T20:01:00.000Z");
    expect(shouldReplacePeriodStartedAt(null, previous, false)).toBe(true);
    expect(shouldReplacePeriodStartedAt(previous, previous, true)).toBe(true);
    expect(shouldReplacePeriodStartedAt(
      previous,
      new Date(previous.getTime() + PERIOD_START_REWRITE_THRESHOLD_MS),
      false,
    )).toBe(true);
  });

  it("ignores small poll jitter and a null candidate", () => {
    const previous = new Date("2026-12-01T20:01:00.000Z");
    expect(shouldReplacePeriodStartedAt(
      previous,
      new Date(previous.getTime() + 30_000),
      false,
    )).toBe(false);
    expect(shouldReplacePeriodStartedAt(previous, null, true)).toBe(false);
  });
});

describe("resolveDisplayMinute", () => {
  it("advances the minute locally between polls without exceeding the phase end", () => {
    const started = derivePeriodStartedAt(MatchLivePhase.FirstHalf, 10, NOW);
    expect(resolveDisplayMinute({
      match_status: MatchStatus.Live,
      live_phase: MatchLivePhase.FirstHalf,
      display_minute: 10,
      period_started_at: started,
    }, new Date("2026-12-01T20:12:00.000Z"))).toBe(11);
    expect(resolveDisplayMinute({
      match_status: MatchStatus.Live,
      live_phase: MatchLivePhase.FirstHalf,
      display_minute: 10,
      period_started_at: started,
    }, new Date("2026-12-01T21:30:00.000Z"))).toBe(45);
  });

  it("falls back to the stored minute when there is no anchor", () => {
    expect(resolveDisplayMinute({
      match_status: MatchStatus.Live,
      live_phase: MatchLivePhase.SecondHalf,
      display_minute: 63,
      period_started_at: null,
    }, NOW)).toBe(63);
    expect(resolveDisplayMinute({ match_status: MatchStatus.Live, display_minute: null }, NOW)).toBeNull();
  });

  it("never moves the displayed minute backwards", () => {
    const started = derivePeriodStartedAt(MatchLivePhase.SecondHalf, 60, NOW);
    expect(resolveDisplayMinute({
      match_status: MatchStatus.Live,
      live_phase: MatchLivePhase.SecondHalf,
      display_minute: 75,
      period_started_at: started,
    }, NOW)).toBe(75);
  });

  it("does not advance the minute after leaving live", () => {
    const started = derivePeriodStartedAt(MatchLivePhase.FirstHalf, 10, NOW);
    expect(resolveDisplayMinute({
      match_status: MatchStatus.Postponed,
      live_phase: MatchLivePhase.FirstHalf,
      display_minute: 10,
      period_started_at: started,
    }, new Date("2026-12-01T21:30:00.000Z"))).toBe(10);
  });
});
