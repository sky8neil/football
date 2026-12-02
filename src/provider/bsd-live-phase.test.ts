import { describe, expect, it } from "vitest";
import { deriveBsdLivePhase, type BsdLivePhaseInput, type BsdLivePhaseResult } from "./bsd-live-phase.js";

function phase(input: Partial<BsdLivePhaseInput> & Pick<BsdLivePhaseInput, "status">): BsdLivePhaseResult {
  return deriveBsdLivePhase({ has_penalty_shootout: false, ...input });
}

describe("deriveBsdLivePhase", () => {
  it.each<[string, Partial<BsdLivePhaseInput> & Pick<BsdLivePhaseInput, "status">, BsdLivePhaseResult]>([
    ["1H 30 → first_half", { status: "live", period: "1H", current_minute: 30 }, { live_phase: "first_half", display_minute: 30, stoppage_time: null }],
    ["1H 45 → first_half", { status: "live", period: "1H", current_minute: 45 }, { live_phase: "first_half", display_minute: 45, stoppage_time: null }],
    ["1H 48 → first_half_stoppage", { status: "live", period: "1H", current_minute: 48 }, { live_phase: "first_half_stoppage", display_minute: 45, stoppage_time: 3 }],
    ["1H minute null → first_half", { status: "live", period: "1H", current_minute: null }, { live_phase: "first_half", display_minute: null, stoppage_time: null }],
    ["HT → halftime", { status: "live", period: "HT" }, { live_phase: "halftime", display_minute: null, stoppage_time: null }],
    ["2H 72 → second_half", { status: "live", period: "2H", current_minute: 72 }, { live_phase: "second_half", display_minute: 72, stoppage_time: null }],
    ["2H 90 → second_half", { status: "live", period: "2H", current_minute: 90 }, { live_phase: "second_half", display_minute: 90, stoppage_time: null }],
    ["2H 93 → second_half_stoppage", { status: "live", period: "2H", current_minute: 93 }, { live_phase: "second_half_stoppage", display_minute: 90, stoppage_time: 3 }],
    ["2H minute null → second_half", { status: "live", period: "2H", current_minute: null }, { live_phase: "second_half", display_minute: null, stoppage_time: null }],
    ["AET 98 → et_first_half", { status: "live", period: "AET", current_minute: 98 }, { live_phase: "et_first_half", display_minute: 98, stoppage_time: null }],
    ["AET 91 → et_first_half", { status: "live", period: "AET", current_minute: 91 }, { live_phase: "et_first_half", display_minute: 91, stoppage_time: null }],
    ["AET 105 → et_first_half", { status: "live", period: "AET", current_minute: 105 }, { live_phase: "et_first_half", display_minute: 105, stoppage_time: null }],
    ["AET minute null → et_first_half", { status: "live", period: "AET", current_minute: null }, { live_phase: "et_first_half", display_minute: null, stoppage_time: null }],
    ["AET 112 → et_second_half", { status: "live", period: "AET", current_minute: 112 }, { live_phase: "et_second_half", display_minute: 112, stoppage_time: null }],
    ["AET 106 → et_second_half", { status: "live", period: "AET", current_minute: 106 }, { live_phase: "et_second_half", display_minute: 106, stoppage_time: null }],
    ["AET 120 → et_second_half", { status: "live", period: "AET", current_minute: 120 }, { live_phase: "et_second_half", display_minute: 120, stoppage_time: null }],
    ["AET 123 → et_second_half_stoppage", { status: "live", period: "AET", current_minute: 123 }, { live_phase: "et_second_half_stoppage", display_minute: 120, stoppage_time: 3 }],
    ["ET 98 → et_first_half", { status: "live", period: "ET", current_minute: 98 }, { live_phase: "et_first_half", display_minute: 98, stoppage_time: null }],
    ["ET 105 + injury_time 2 → et_first_half_stoppage", { status: "live", period: "ET", current_minute: 105, injury_time: 2 }, { live_phase: "et_first_half_stoppage", display_minute: 105, stoppage_time: 2 }],
    ["ET_HT → et_halftime", { status: "live", period: "ET_HT", current_minute: 105 }, { live_phase: "et_halftime", display_minute: null, stoppage_time: null }],
    ["HT at 105 → et_halftime", { status: "live", period: "HT", current_minute: 105 }, { live_phase: "et_halftime", display_minute: null, stoppage_time: null }],
    ["HT with extra_time_score → et_halftime", { status: "live", period: "HT", has_extra_time_score: true }, { live_phase: "et_halftime", display_minute: null, stoppage_time: null }],
    ["EXTRATIME 112 → et_second_half", { status: "live", period: "EXTRATIME", current_minute: 112 }, { live_phase: "et_second_half", display_minute: 112, stoppage_time: null }],
    ["PEN → penalties", { status: "live", period: "PEN", current_minute: 121 }, { live_phase: "penalties", display_minute: 121, stoppage_time: null }],
    ["PEN minute null → penalties", { status: "live", period: "PEN", current_minute: null }, { live_phase: "penalties", display_minute: null, stoppage_time: null }],
    ["status extratime with null period → et_first_half", { status: "extratime", period: null, current_minute: 98 }, { live_phase: "et_first_half", display_minute: 98, stoppage_time: null }],
    ["status extratime 112 with null period → et_second_half", { status: "extratime", period: null, current_minute: 112 }, { live_phase: "et_second_half", display_minute: 112, stoppage_time: null }],
    ["status penalties with null period → penalties", { status: "penalties", period: null, has_penalty_shootout: false }, { live_phase: "penalties", display_minute: null, stoppage_time: null }],
    ["status penalties with minute → penalties", { status: "penalties", period: null, current_minute: 121, has_penalty_shootout: false }, { live_phase: "penalties", display_minute: 121, stoppage_time: null }],
    ["shootout overrides AET", { status: "live", period: "AET", current_minute: 112, has_penalty_shootout: true }, { live_phase: "penalties", display_minute: 112, stoppage_time: null }],
    ["notstarted → pre_match", { status: "notstarted" }, { live_phase: "pre_match", display_minute: null, stoppage_time: null }],
    ["notstarted ignores period", { status: "notstarted", period: "2H", current_minute: 72 }, { live_phase: "pre_match", display_minute: null, stoppage_time: null }],
    ["upcoming → pre_match", { status: "upcoming" }, { live_phase: "pre_match", display_minute: null, stoppage_time: null }],
    ["aet without period → aet", { status: "aet" }, { live_phase: "aet", display_minute: null, stoppage_time: null }],
    ["aet with penalty shootout → pen_ft", { status: "aet", has_penalty_shootout: true }, { live_phase: "pen_ft", display_minute: null, stoppage_time: null }],
    ["finished without period → ft", { status: "finished", period: null }, { live_phase: "ft", display_minute: null, stoppage_time: null }],
    ["finished with penalty shootout → pen_ft", { status: "finished", has_penalty_shootout: true }, { live_phase: "pen_ft", display_minute: null, stoppage_time: null }],
    ["finished with 2H period → ft", { status: "finished", period: "2H", current_minute: 90 }, { live_phase: "ft", display_minute: 90, stoppage_time: null }],
    ["finished with AET period → aet", { status: "finished", period: "AET", current_minute: 120 }, { live_phase: "aet", display_minute: 120, stoppage_time: null }],
    ["finished with EXTRATIME period → aet", { status: "finished", period: "EXTRATIME", current_minute: 120 }, { live_phase: "aet", display_minute: 120, stoppage_time: null }],
    ["finished with extra_time_score → aet", { status: "finished", has_extra_time_score: true, current_minute: 120 }, { live_phase: "aet", display_minute: 120, stoppage_time: null }],
    ["live without period → null", { status: "live", current_minute: 30 }, { live_phase: null, display_minute: null, stoppage_time: null }],
    ["ET before minute 91 → null", { status: "live", period: "ET", current_minute: 70 }, { live_phase: null, display_minute: null, stoppage_time: null }],
    ["unrecognized period → null", { status: "live", period: "FOO", current_minute: 30 }, { live_phase: null, display_minute: null, stoppage_time: null }],
    ["lowercase 1h", { status: "live", period: "1h", current_minute: 30 }, { live_phase: "first_half", display_minute: 30, stoppage_time: null }],
    ["trimmed period", { status: "live", period: "  ht ", current_minute: 50 }, { live_phase: "halftime", display_minute: null, stoppage_time: null }],
    ["negative minute treated as null", { status: "live", period: "1H", current_minute: -1 }, { live_phase: "first_half", display_minute: null, stoppage_time: null }],
    ["NaN minute treated as null", { status: "live", period: "2H", current_minute: Number.NaN }, { live_phase: "second_half", display_minute: null, stoppage_time: null }],
    ["Infinity minute treated as null", { status: "live", period: "1H", current_minute: Number.POSITIVE_INFINITY }, { live_phase: "first_half", display_minute: null, stoppage_time: null }],
  ])("%s", (_name, input, expected) => {
    expect(phase(input)).toEqual(expected);
  });
});
