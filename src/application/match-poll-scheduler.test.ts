import { describe, expect, it } from "vitest";
import { MatchLivePhase, MatchStatus } from "../domain/enums.js";
import {
  computeNextPollAt,
  type MatchPollObservation,
  type MatchPollScheduleState,
} from "./match-poll-scheduler.js";

const KICKOFF = new Date("2026-12-01T20:00:00.000Z");

function scheduledMatch(
  overrides: Partial<MatchPollScheduleState> = {},
): MatchPollScheduleState {
  return {
    kickoff_at: KICKOFF,
    match_status: MatchStatus.Scheduled,
    ...overrides,
  };
}

describe("computeNextPollAt", () => {
  it("schedules the first poll 3 minutes before kickoff for a legacy match", () => {
    const legacy = scheduledMatch();
    expect(computeNextPollAt(legacy, null, new Date("2026-12-01T18:00:00.000Z")))
      .toEqual({ next_poll_at: new Date("2026-12-01T19:57:00.000Z") });

    const due = new Date("2026-12-01T19:58:00.000Z");
    expect(computeNextPollAt(legacy, null, due)).toEqual({ next_poll_at: due });
  });

  it("polls every 60s inside the kickoff window when a pre-match poll still sees not started", () => {
    const now = new Date("2026-12-01T19:57:00.000Z");
    expect(computeNextPollAt(scheduledMatch(), { live_phase: MatchLivePhase.PreMatch }, now))
      .toEqual({ next_poll_at: new Date("2026-12-01T19:58:00.000Z") });
    expect(computeNextPollAt(scheduledMatch(), { match_status: MatchStatus.Scheduled }, now))
      .toEqual({ next_poll_at: new Date("2026-12-01T19:58:00.000Z") });

    const early = new Date("2026-12-01T18:00:00.000Z");
    expect(computeNextPollAt(scheduledMatch(), { match_status: MatchStatus.Scheduled }, early))
      .toEqual({ next_poll_at: new Date("2026-12-01T19:57:00.000Z") });
  });

  it("keeps 60s cadence until 10 minutes after kickoff, then falls back to 3 minutes", () => {
    const justAfterWindow = new Date("2026-12-01T20:10:00.001Z");
    expect(computeNextPollAt(
      scheduledMatch({ match_status: MatchStatus.Scheduled }),
      { match_status: MatchStatus.Scheduled },
      justAfterWindow,
    )).toEqual({ next_poll_at: new Date("2026-12-01T20:13:00.001Z") });

    const atWindowEdge = new Date("2026-12-01T20:10:00.000Z");
    expect(computeNextPollAt(
      scheduledMatch({ match_status: MatchStatus.Scheduled }),
      { match_status: MatchStatus.Scheduled },
      atWindowEdge,
    )).toEqual({ next_poll_at: new Date("2026-12-01T20:11:00.000Z") });
  });

  it.each([
    { live_phase: MatchLivePhase.FirstHalf },
    { live_phase: MatchLivePhase.FirstHalfStoppage },
    { live_phase: MatchLivePhase.SecondHalf },
    { live_phase: MatchLivePhase.SecondHalfStoppage },
    { live_phase: MatchLivePhase.EtFirstHalf },
    { live_phase: MatchLivePhase.EtHalftime },
    { live_phase: MatchLivePhase.EtSecondHalf },
    { live_phase: MatchLivePhase.Penalties },
    { match_status: MatchStatus.Live },
  ])("polls one minute later while in play %#", (observed) => {
    const now = new Date("2026-12-01T20:10:00.000Z");
    expect(computeNextPollAt(
      scheduledMatch({ match_status: MatchStatus.Live }),
      observed,
      now,
    )).toEqual({ next_poll_at: new Date("2026-12-01T20:11:00.000Z") });
  });

  it("asks for BSD fallback when the primary source fails during play", () => {
    const now = new Date("2026-12-01T20:10:00.000Z");
    expect(computeNextPollAt(scheduledMatch({
      match_status: MatchStatus.Live,
      live_phase: MatchLivePhase.SecondHalf,
    }), {
      live_phase: MatchLivePhase.SecondHalf,
      primary_failure: "http_error",
    }, now)).toEqual({ needs_bsd_fallback: "http_error" });
  });

  it("probes 6, 9 and 12 minutes after the first halftime observation", () => {
    const now = new Date("2026-12-01T20:47:00.000Z");
    const legacy = scheduledMatch({ match_status: MatchStatus.Live });
    const expected = {
      next_poll_at: new Date("2026-12-01T20:53:00.000Z"),
      halftime_first_seen_at: now,
    };
    expect(computeNextPollAt(legacy, { live_phase: MatchLivePhase.Halftime }, now)).toEqual(expected);
    expect(computeNextPollAt(legacy, { status_code: "half" }, now)).toEqual(expected);
    expect(computeNextPollAt(legacy, { status_code: "HT" }, now)).toEqual(expected);

    const seen = now;
    expect(computeNextPollAt(scheduledMatch({
      match_status: MatchStatus.Live,
      halftime_first_seen_at: seen,
      next_poll_at: new Date("2026-12-01T20:53:00.000Z"),
    }), { live_phase: MatchLivePhase.Halftime }, new Date("2026-12-01T20:53:00.000Z"))).toEqual({
      next_poll_at: new Date("2026-12-01T20:56:00.000Z"),
    });
    expect(computeNextPollAt(scheduledMatch({
      match_status: MatchStatus.Live,
      halftime_first_seen_at: seen,
      next_poll_at: new Date("2026-12-01T20:56:00.000Z"),
    }), { live_phase: MatchLivePhase.Halftime }, new Date("2026-12-01T20:56:00.000Z"))).toEqual({
      next_poll_at: new Date("2026-12-01T20:59:00.000Z"),
    });
  });

  it("waits 3 minutes when the post-halftime poll is still not in the second half", () => {
    const seen = new Date("2026-12-01T20:45:00.000Z");
    const now = new Date("2026-12-01T20:57:00.000Z");
    expect(computeNextPollAt(scheduledMatch({
      match_status: MatchStatus.Live,
      halftime_first_seen_at: seen,
      next_poll_at: now,
    }), { live_phase: MatchLivePhase.Halftime }, now)).toEqual({
      next_poll_at: new Date("2026-12-01T21:00:00.000Z"),
    });
  });

  it("returns to 1 minute after the halftime follow-up or once the second half starts", () => {
    const seen = new Date("2026-12-01T20:45:00.000Z");
    const stillHalf = new Date("2026-12-01T21:00:00.000Z");
    expect(computeNextPollAt(scheduledMatch({
      match_status: MatchStatus.Live,
      halftime_first_seen_at: seen,
      next_poll_at: stillHalf,
    }), { status_code: "half" }, stillHalf)).toEqual({
      next_poll_at: new Date("2026-12-01T21:01:00.000Z"),
    });

    const kickoffSecondHalf = new Date("2026-12-01T20:57:00.000Z");
    expect(computeNextPollAt(scheduledMatch({
      match_status: MatchStatus.Live,
      halftime_first_seen_at: seen,
      next_poll_at: kickoffSecondHalf,
    }), { live_phase: MatchLivePhase.SecondHalf }, kickoffSecondHalf)).toEqual({
      next_poll_at: new Date("2026-12-01T20:58:00.000Z"),
    });
  });

  const firstSeen = new Date("2026-12-01T21:40:00.000Z");
  const confirmAt = new Date("2026-12-01T21:41:00.000Z");
  const fallbackConfirmAt = new Date("2026-12-01T21:45:00.000Z");

  function finishState(
    overrides: Partial<MatchPollScheduleState> = {},
  ): MatchPollScheduleState {
    return scheduledMatch({ match_status: MatchStatus.Finished, ...overrides });
  }

  function observedFinish(
    overrides: Partial<MatchPollObservation> = {},
  ): MatchPollObservation {
    return {
      live_phase: MatchLivePhase.Ft,
      match_status: MatchStatus.Finished,
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 0,
      ...overrides,
    };
  }

  function snapshot(
    home = 1,
    away = 0,
    provider = "5dollar",
    seen = firstSeen,
    confirmMs = 60_000,
  ) {
    return {
      provider,
      home_score: home,
      away_score: away,
      seen_at: seen,
      confirm_ms: confirmMs,
    };
  }

  it.each([
    MatchLivePhase.Ft,
    MatchLivePhase.Aet,
    MatchLivePhase.PenFt,
  ])("records source, regular score, and time on the first valid %s finish", (live_phase) => {
    expect(computeNextPollAt(
      scheduledMatch({ match_status: MatchStatus.Live }),
      observedFinish({ live_phase, regular_home_score: 2, regular_away_score: 1 }),
      firstSeen,
    )).toEqual({
      next_poll_at: confirmAt,
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(2, 1),
      finish_confirmation: "waiting",
    });
  });

  it("records a finish reported only by match status or a final status code", () => {
    const expected = {
      next_poll_at: confirmAt,
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(2, 1, "5dollar"),
      finish_confirmation: "waiting",
    };
    expect(computeNextPollAt(finishState(), {
      match_status: MatchStatus.Finished,
      provider: " 5dollar ",
      regular_home_score: 2,
      regular_away_score: 1,
    }, firstSeen)).toEqual({
      ...expected,
      finish_first_snapshot: snapshot(2, 1),
    });
    expect(computeNextPollAt(scheduledMatch({ match_status: MatchStatus.Live }), {
      status_code: "full",
      provider: "5dollar",
      regular_home_score: 2,
      regular_away_score: 1,
    }, firstSeen)).toEqual(expected);
    expect(computeNextPollAt(finishState(), observedFinish({
      regular_home_score: 0,
      regular_away_score: 0,
    }), firstSeen).finish_first_snapshot).toEqual(snapshot(0, 0));
  });

  it("keeps waiting until one minute has passed with the same source and score", () => {
    const state = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(state, observedFinish(), new Date("2026-12-01T21:40:59.999Z")))
      .toEqual({ next_poll_at: confirmAt, finish_confirmation: "waiting" });
    expect(computeNextPollAt(state, observedFinish(), confirmAt))
      .toEqual({ finish_confirmation: "ready_to_freeze" });
    expect(computeNextPollAt(state, observedFinish(), new Date("2026-12-01T21:50:00.000Z")))
      .toEqual({ finish_confirmation: "ready_to_freeze" });
    expect(computeNextPollAt(finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(0, 0),
    }), observedFinish({ regular_home_score: 0, regular_away_score: 0 }), confirmAt))
      .toEqual({ finish_confirmation: "ready_to_freeze" });
  });

  it("uses the persisted confirm_ms so next_poll_at and the due check stay consistent", () => {
    const state = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(1, 0, "5dollar", firstSeen, 300_000),
      next_poll_at: fallbackConfirmAt,
    });
    expect(computeNextPollAt(state, observedFinish(), new Date("2026-12-01T21:42:00.000Z")))
      .toEqual({ next_poll_at: fallbackConfirmAt, finish_confirmation: "waiting" });
    expect(computeNextPollAt(state, observedFinish(), fallbackConfirmAt))
      .toEqual({ finish_confirmation: "ready_to_freeze" });
  });

  it("keeps the five-minute confirm for a non-main provider even without the fallback flag", () => {
    expect(computeNextPollAt(
      scheduledMatch({ match_status: MatchStatus.Live }),
      observedFinish({ provider: "sportapi" }),
      firstSeen,
    )).toEqual({
      next_poll_at: fallbackConfirmAt,
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(1, 0, "sportapi", firstSeen, 300_000),
      finish_confirmation: "waiting",
    });
  });

  it("resets the snapshot and waits another minute when the same source score changes", () => {
    const early = new Date("2026-12-01T21:40:30.000Z");
    const changedAt = confirmAt;
    const state = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(state, observedFinish({
      regular_home_score: 1,
      regular_away_score: 1,
    }), early)).toEqual({
      next_poll_at: new Date("2026-12-01T21:41:30.000Z"),
      finish_first_seen_at: early,
      finish_first_snapshot: snapshot(1, 1, "5dollar", early),
      finish_confirmation: "waiting",
    });
    expect(computeNextPollAt(state, observedFinish({
      regular_home_score: 2,
      regular_away_score: 0,
    }), changedAt)).toEqual({
      next_poll_at: new Date("2026-12-01T21:42:00.000Z"),
      finish_first_seen_at: changedAt,
      finish_first_snapshot: snapshot(2, 0, "5dollar", changedAt),
      finish_confirmation: "waiting",
    });
    expect(computeNextPollAt(finishState({
      finish_first_seen_at: changedAt,
      finish_first_snapshot: snapshot(2, 0, "5dollar", changedAt),
    }), observedFinish({ regular_home_score: 2, regular_away_score: 0 }), new Date("2026-12-01T21:41:59.999Z")))
      .toEqual({
        next_poll_at: new Date("2026-12-01T21:42:00.000Z"),
        finish_confirmation: "waiting",
      });
  });

  it.each([
    { regular_home_score: null, regular_away_score: null },
    { regular_home_score: 1, regular_away_score: null },
    { regular_home_score: null, regular_away_score: 0 },
  ])("asks for BSD fallback when a finished regular score is missing %#", (overrides) => {
    const pending = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(finishState(), observedFinish(overrides), firstSeen))
      .toEqual({ needs_bsd_fallback: "missing_score" });
    expect(computeNextPollAt(pending, observedFinish(overrides), confirmAt))
      .toEqual({ needs_bsd_fallback: "missing_score" });
  });

  it.each([
    "http_error",
    "rate_limited",
    "not_found",
    "unknown_status",
    "missing_score",
  ] as const)("asks for BSD fallback when the primary finish source is %s", (reason) => {
    const pending = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(pending, { primary_failure: reason }, confirmAt))
      .toEqual({ needs_bsd_fallback: reason });
    expect(computeNextPollAt(pending, observedFinish({ primary_failure: reason }), confirmAt))
      .toEqual({ needs_bsd_fallback: reason });
    expect(computeNextPollAt(scheduledMatch({ match_status: MatchStatus.Live }), {
      live_phase: MatchLivePhase.Ft,
      primary_failure: reason,
    }, firstSeen)).toEqual({ needs_bsd_fallback: reason });
  });

  it("restarts the five-minute wait when an explicit BSD fallback first finishes over a 5d snapshot", () => {
    const pending = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(pending, observedFinish({
      provider: "bsd",
      fallback_source: true,
    }), confirmAt)).toEqual({
      next_poll_at: new Date("2026-12-01T21:46:00.000Z"),
      finish_first_seen_at: confirmAt,
      finish_first_snapshot: snapshot(1, 0, "bsd", confirmAt, 300_000),
      finish_confirmation: "waiting",
    });
    expect(computeNextPollAt(pending, observedFinish({
      provider: "bsd",
      fallback_source: true,
      regular_home_score: 3,
      regular_away_score: 2,
    }), confirmAt).finish_confirmation).toBe("waiting");
  });

  it("freezes fallback BSD only when the second finish repeats the same score after five minutes", () => {
    const bsdSeen = confirmAt;
    const bsdConfirm = new Date("2026-12-01T21:46:00.000Z");
    const state = finishState({
      finish_first_seen_at: bsdSeen,
      finish_first_snapshot: snapshot(1, 0, "bsd", bsdSeen, 300_000),
      next_poll_at: bsdConfirm,
    });
    const fallback = observedFinish({ provider: "bsd", fallback_source: true });
    expect(computeNextPollAt(state, fallback, new Date("2026-12-01T21:45:00.000Z")))
      .toEqual({ next_poll_at: bsdConfirm, finish_confirmation: "waiting" });
    expect(computeNextPollAt(state, fallback, bsdConfirm))
      .toEqual({ finish_confirmation: "ready_to_freeze" });
    expect(computeNextPollAt(state, observedFinish({
      provider: "bsd",
      fallback_source: true,
      regular_home_score: 3,
      regular_away_score: 2,
    }), bsdConfirm)).toEqual({
      next_poll_at: new Date("2026-12-01T21:51:00.000Z"),
      finish_first_seen_at: bsdConfirm,
      finish_first_snapshot: snapshot(3, 2, "bsd", bsdConfirm, 300_000),
      finish_confirmation: "waiting",
    });
  });

  it("does not freeze from a live score", () => {
    const pending = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(pending, {
      live_phase: MatchLivePhase.SecondHalf,
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 0,
    }, confirmAt)).toEqual({
      next_poll_at: new Date("2026-12-01T21:42:00.000Z"),
      finish_first_seen_at: null,
      finish_first_snapshot: null,
    });
  });

  it("freezes a cross-source finish when the score matches and the wait has elapsed", () => {
    const now = new Date("2026-12-01T21:46:00.000Z");
    const state = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(1, 0, "bsd", firstSeen),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(state, observedFinish({
      provider: "5dollar",
      fallback_source: false,
    }), now)).toEqual({ finish_confirmation: "ready_to_freeze" });
  });

  it("restarts the finish wait from the new source when a cross-source score differs", () => {
    const now = new Date("2026-12-01T21:46:00.000Z");
    const state = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(1, 0, "bsd", firstSeen),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(state, observedFinish({
      provider: "5dollar",
      fallback_source: false,
      regular_home_score: 2,
      regular_away_score: 1,
    }), now)).toEqual({
      next_poll_at: new Date("2026-12-01T21:47:00.000Z"),
      finish_first_seen_at: now,
      finish_first_snapshot: snapshot(2, 1, "5dollar", now),
      finish_confirmation: "waiting",
    });
  });

  it("keeps the original due time on a cross-source finish before one minute", () => {
    const now = new Date("2026-12-01T21:40:30.000Z");
    const state = finishState({
      finish_first_seen_at: firstSeen,
      finish_first_snapshot: snapshot(1, 0, "bsd", firstSeen),
      next_poll_at: confirmAt,
    });
    expect(computeNextPollAt(state, observedFinish({
      provider: "5dollar",
      fallback_source: false,
    }), now)).toEqual({
      next_poll_at: confirmAt,
      finish_confirmation: "waiting",
    });
  });

  it.each([
    MatchStatus.Postponed,
    MatchStatus.Cancelled,
    MatchStatus.Abandoned,
  ])("does not confirm %s or schedule the one-hour recheck", (match_status) => {
    expect(computeNextPollAt(scheduledMatch({ match_status }), {
      match_status,
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 0,
    }, confirmAt)).toEqual({});

    expect(computeNextPollAt(scheduledMatch({ match_status, next_poll_at: confirmAt }), {
      match_status,
      provider: "5dollar",
    }, confirmAt)).toEqual({ next_poll_at: null });
  });

  describe("finish snapshot clearing when leaving finish confirmation", () => {
    const withdrawnAt = new Date("2026-12-01T21:46:00.000Z");
    const staleSeen = new Date("2026-12-01T21:40:00.000Z");

    function pendingWithStaleSnapshot(
      overrides: Partial<MatchPollScheduleState> = {},
    ): MatchPollScheduleState {
      return scheduledMatch({
        match_status: MatchStatus.Live,
        finish_first_seen_at: staleSeen,
        finish_first_snapshot: snapshot(1, 0, "5dollar", staleSeen),
        next_poll_at: new Date("2026-12-01T21:45:00.000Z"),
        ...overrides,
      });
    }

    it.each([
      { live_phase: MatchLivePhase.SecondHalf, provider: "5dollar", regular_home_score: 1, regular_away_score: 0 },
      { match_status: MatchStatus.Live, provider: "5dollar", regular_home_score: 1, regular_away_score: 0 },
    ])("1. clears snapshot and delays by 1 minute when withdrawn to in-play %#", (observed) => {
      const change = computeNextPollAt(pendingWithStaleSnapshot(), observed, withdrawnAt);
      expect(change).toEqual({
        next_poll_at: new Date("2026-12-01T21:47:00.000Z"),
        finish_first_seen_at: null,
        finish_first_snapshot: null,
      });
      expect(change.finish_confirmation).toBeUndefined();
    });

    it("2 & 3. restarts a full 1-minute wait after withdrawal and only freezes once 60s elapse from the new anchor", () => {
      const clearedState = scheduledMatch({
        match_status: MatchStatus.Live,
        finish_first_seen_at: null,
        finish_first_snapshot: null,
        next_poll_at: new Date("2026-12-01T21:47:00.000Z"),
      });
      const reFinishAt = new Date("2026-12-01T21:47:00.000Z");
      const restarted = computeNextPollAt(clearedState, observedFinish(), reFinishAt);
      expect(restarted).toEqual({
        next_poll_at: new Date("2026-12-01T21:48:00.000Z"),
        finish_first_seen_at: reFinishAt,
        finish_first_snapshot: snapshot(1, 0, "5dollar", reFinishAt),
        finish_confirmation: "waiting",
      });

      const beforeDue = new Date("2026-12-01T21:47:59.999Z");
      const waitingState = scheduledMatch({
        match_status: MatchStatus.Live,
        finish_first_seen_at: restarted.finish_first_seen_at!,
        finish_first_snapshot: restarted.finish_first_snapshot!,
        next_poll_at: restarted.next_poll_at!,
      });
      expect(computeNextPollAt(waitingState, observedFinish(), beforeDue)).toEqual({
        next_poll_at: new Date("2026-12-01T21:48:00.000Z"),
        finish_confirmation: "waiting",
      });

      const newConfirmAt = new Date("2026-12-01T21:48:00.000Z");
      expect(computeNextPollAt(waitingState, observedFinish(), newConfirmAt)).toEqual({
        finish_confirmation: "ready_to_freeze",
      });
    });

    it.each([
      { match_status: MatchStatus.Scheduled },
      { live_phase: MatchLivePhase.PreMatch },
    ])("4. clears snapshot while keeping not-started interval %#", (observed) => {
      expect(computeNextPollAt(pendingWithStaleSnapshot(), observed, withdrawnAt)).toEqual({
        next_poll_at: new Date("2026-12-01T21:49:00.000Z"),
        finish_first_seen_at: null,
        finish_first_snapshot: null,
      });
    });

    it("5. clears snapshot while preserving the initial halftime probe", () => {
      expect(computeNextPollAt(
        pendingWithStaleSnapshot({ halftime_first_seen_at: null }),
        { live_phase: MatchLivePhase.Halftime },
        withdrawnAt,
      )).toEqual({
        next_poll_at: new Date("2026-12-01T21:52:00.000Z"),
        halftime_first_seen_at: withdrawnAt,
        finish_first_seen_at: null,
        finish_first_snapshot: null,
      });
    });

    it.each([
      MatchStatus.Postponed,
      MatchStatus.Cancelled,
      MatchStatus.Abandoned,
    ])("6. clears snapshot and stops polling when withdrawn to %s", (match_status) => {
      expect(computeNextPollAt(pendingWithStaleSnapshot(), { match_status }, withdrawnAt)).toEqual({
        next_poll_at: null,
        finish_first_seen_at: null,
        finish_first_snapshot: null,
      });
      expect(computeNextPollAt(
        pendingWithStaleSnapshot({ next_poll_at: null }),
        { match_status },
        withdrawnAt,
      )).toEqual({
        finish_first_seen_at: null,
        finish_first_snapshot: null,
      });
    });

    it("7. keeps finish confirmation and refreshes snapshot when finished score changes", () => {
      expect(computeNextPollAt(
        pendingWithStaleSnapshot(),
        observedFinish({ regular_home_score: 2, regular_away_score: 0 }),
        withdrawnAt,
      )).toEqual({
        next_poll_at: new Date("2026-12-01T21:47:00.000Z"),
        finish_first_seen_at: withdrawnAt,
        finish_first_snapshot: snapshot(2, 0, "5dollar", withdrawnAt),
        finish_confirmation: "waiting",
      });
    });

    it("8. omits snapshot keys on ordinary in-play observations without a snapshot", () => {
      const change = computeNextPollAt(
        scheduledMatch({ match_status: MatchStatus.Live, finish_first_seen_at: null, finish_first_snapshot: null }),
        { live_phase: MatchLivePhase.SecondHalf },
        withdrawnAt,
      );
      expect(change).toEqual({
        next_poll_at: new Date("2026-12-01T21:47:00.000Z"),
      });
      expect("finish_first_seen_at" in change).toBe(false);
      expect("finish_first_snapshot" in change).toBe(false);
    });
  });

  describe("finished-without-score fallback & budget deferral backoff", () => {
    const baseNow = new Date("2026-12-18T18:00:00.000Z");

    it("backs off 5m on finished match when fallback returns not_found or missing score", () => {
      const finishedWaiting = scheduledMatch({
        match_status: MatchStatus.Finished,
        finish_first_seen_at: null,
        finish_first_snapshot: null,
        next_poll_at: new Date("2026-12-18T17:59:00.000Z"),
      });
      expect(computeNextPollAt(finishedWaiting, {
        primary_failure: "not_found",
        fallback_source: true,
      }, baseNow)).toEqual({
        next_poll_at: new Date("2026-12-18T18:05:00.000Z"),
      });
      expect(computeNextPollAt(finishedWaiting, {
        provider: "sportapi",
        fallback_source: true,
        match_status: MatchStatus.Finished,
        regular_home_score: null,
        regular_away_score: null,
      }, baseNow)).toEqual({
        next_poll_at: new Date("2026-12-18T18:05:00.000Z"),
      });
    });

    it("backs off up to 15m on budget_retry_at without clearing finish_first_snapshot", () => {
      const liveWaiting = scheduledMatch({
        match_status: MatchStatus.Live,
        finish_first_seen_at: baseNow,
        finish_first_snapshot: snapshot(1, 0, "5dollar", baseNow),
      });
      const midnight = new Date("2026-12-19T00:00:00.000Z");
      const change = computeNextPollAt(liveWaiting, {
        primary_failure: "rate_limited",
        fallback_source: true,
        budget_retry_at: midnight,
        budget_reason: "day_limit",
      }, baseNow);
      expect(change).toEqual({
        next_poll_at: new Date("2026-12-18T18:15:00.000Z"),
      });
      expect("finish_first_snapshot" in change).toBe(false);
    });

    it("backs off 3m on fallback http_error without clearing finish_first_snapshot", () => {
      const liveWaiting = scheduledMatch({
        match_status: MatchStatus.Live,
        finish_first_seen_at: baseNow,
        finish_first_snapshot: snapshot(1, 0, "5dollar", baseNow),
      });
      const change = computeNextPollAt(liveWaiting, {
        primary_failure: "http_error",
        fallback_source: true,
      }, baseNow);
      expect(change).toEqual({
        next_poll_at: new Date("2026-12-18T18:03:00.000Z"),
      });
      expect("finish_first_snapshot" in change).toBe(false);
    });

    it("uses max(now + 3m, retry_at) on fallback http_error with retry_at", () => {
      const liveWaiting = scheduledMatch({ match_status: MatchStatus.Live });
      const laterRetry = new Date("2026-12-18T18:05:30.000Z");
      expect(computeNextPollAt(liveWaiting, {
        primary_failure: "http_error",
        fallback_source: true,
        retry_at: laterRetry,
      }, baseNow)).toEqual({
        next_poll_at: laterRetry,
      });
    });
  });
});
