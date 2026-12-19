import { describe, expect, it, vi } from "vitest";
import { AnomalyType, SyncJobType } from "../domain/enums.js";
import { deriveMatchStage } from "../domain/match-stage.js";
import type { ProviderHttpClient } from "./adapter.js";
import { BsdAdapter } from "./bsd-adapter.js";
import { normalizeFixture } from "./fixture-mapper.js";
import { ProviderHttpError } from "./http.js";

const CSL = { league_id: "chinese_super_league", source_league_ref: "52", season_ref: "2026" };
const EPL = { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" };
const UCL = { league_id: "champions_league", source_league_ref: "7", season_ref: "2026" };
const FA_CUP = { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" };

function clientFor(results: unknown[]): ProviderHttpClient {
  return {
    getJson: vi.fn(async () => ({ count: results.length, next: null, results })),
  };
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: "event-1",
    league_id: 52,
    stage: "regular-season",
    event_date: "2026-08-08T14:00:00Z",
    round_number: 1,
    home_team_id: 10,
    away_team_id: 11,
    home_team: "Beijing Guoan",
    away_team: "Shanghai Port",
    home_score: 1,
    away_score: 0,
    ...overrides,
  };
}

describe("BsdAdapter extra scores and live phase", () => {
  it("maps extra-time and penalty shootout scores onto a finished event", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      status: "finished",
      home_score: 4,
      away_score: 3,
      extra_time_score: { home: 3, away: 2 },
      penalty_shootout: { home: 4, away: 3 },
    })])).fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.score?.extratime).toEqual({ home: 3, away: 2 });
    expect(fixture?.score?.penalty).toEqual({ home: 4, away: 3 });
    expect(fixture?.score?.fulltime).toEqual({ home: 1, away: 1 });
    expect(fixture?.fixture.status?.short).toBe("PEN");
    expect(fixture?.live_phase).toBe("pen_ft");
  });

  it("maps finished + AET/extra_time_score to status AET and live_phase aet (CR-V03-10)", async () => {
    const [withExtra] = await new BsdAdapter(clientFor([event({
      league_id: 39,
      stage: "final",
      round_number: 7,
      status: "finished",
      extra_time_score: { home: 1, away: 0 },
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");
    const [withPeriod] = await new BsdAdapter(clientFor([event({
      league_id: 39,
      stage: "final",
      round_number: 7,
      status: "finished",
      period: "AET",
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(withExtra?.fixture.status?.short).toBe("AET");
    expect(withExtra?.live_phase).toBe("aet");
    expect(withPeriod?.fixture.status?.short).toBe("AET");
    expect(withPeriod?.live_phase).toBe("aet");
  });

  it("maps live ET, ET_HT, and ET 105+ injury_time live phases (CR-V03-10)", async () => {
    const fixtures = await new BsdAdapter(clientFor([
      event({ id: "et1", league_id: 39, stage: "final", status: "live", period: "ET", current_minute: 98 }),
      event({ id: "et1stop", league_id: 39, stage: "final", status: "live", period: "ET", current_minute: 105, injury_time: 2 }),
      event({ id: "etht", league_id: 39, stage: "final", status: "live", period: "ET_HT", current_minute: 105 }),
      event({ id: "et2", league_id: 39, stage: "final", status: "live", period: "EXTRATIME", current_minute: 112 }),
    ])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixtures.map((f) => ({
      short: f.fixture.status?.short,
      live_phase: f.live_phase,
      display_minute: f.display_minute,
      stoppage_time: f.stoppage_time,
    }))).toEqual([
      { short: "ET", live_phase: "et_first_half", display_minute: 98, stoppage_time: null },
      { short: "ET", live_phase: "et_first_half_stoppage", display_minute: 105, stoppage_time: 2 },
      { short: "ET", live_phase: "et_halftime", display_minute: null, stoppage_time: null },
      { short: "ET", live_phase: "et_second_half", display_minute: 112, stoppage_time: null },
    ]);
  });

  it("maps aet status to a finished AET fixture with extra and penalty scores", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      league_id: 39,
      stage: "final",
      round_number: 7,
      status: "aet",
      home_score: 4,
      away_score: 3,
      extra_time_score: { home: 2, away: 1 },
      penalty_shootout: { home: 4, away: 3 },
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.status?.short).toBe("AET");
    expect(fixture?.score?.fulltime).toEqual({ home: 2, away: 2 });

    const normalized = normalizeFixture(fixture!, undefined, undefined, "2026_2027");
    expect(normalized.fixture.rawStatus).toBe("AET");
    expect(normalized.fixture.status.kind).toBe("finished");
    expect(normalized.entityFailed).not.toBe(true);
  });

  it("maps live extra-time period to an in-progress ET fixture", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      status: "live",
      period: "extratime",
    })])).fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.status?.short).toBe("ET");

    const normalized = normalizeFixture(fixture!);
    expect(normalized.fixture.rawStatus).toBe("ET");
    expect(normalized.fixture.status.kind).toBe("live");
    expect(normalized.entityFailed).not.toBe(true);
  });

  it("maps second-half stoppage from period and current minute", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      status: "live",
      period: "2H",
      current_minute: 93,
    })])).fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.live_phase).toBe("second_half_stoppage");
    expect(fixture?.display_minute).toBe(90);
    expect(fixture?.stoppage_time).toBe(3);
  });

  it("fills null extra scores and live phase when those fields are absent", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      status: "live",
    })])).fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.score?.extratime).toEqual({ home: null, away: null });
    expect(fixture?.score?.penalty).toEqual({ home: null, away: null });
    expect(fixture?.live_phase).toBeNull();
  });
  it.each([
    ["delayed", "DELAYED", "scheduled"],
    ["1st_half", "1H", "live"],
    ["halftime", "HT", "live"],
    ["2nd_half", "2H", "live"],
    ["inprogress", "LIVE", "live"],
    ["canceled", "CANC", "cancelled"],
    ["cancelled", "CANC", "cancelled"],
    ["postponed", "PST", "postponed"],
  ])("maps BSD status %s to %s", async (rawStatus, short, kind) => {
    const [fixture] = await new BsdAdapter(clientFor([event({ status: rawStatus })]))
      .fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.status?.short).toBe(short);
    const normalized = normalizeFixture(fixture!, undefined, undefined, "2026_2027");
    expect(normalized.fixture.status.kind).toBe(kind);
    expect(normalized.entityFailed).not.toBe(true);
  });

  it("maps BSD live period aliases and status-derived phases", async () => {
    const fixtures = await new BsdAdapter(clientFor([
      event({ id: "p1", status: "1st_half", period: "1st_half", current_minute: 30 }),
      event({ id: "p2", status: "halftime", period: "halftime" }),
      event({ id: "p3", status: "2nd_half", period: "2nd_half", current_minute: 72 }),
      event({ id: "p4", status: "inprogress", period: "extra_time", current_minute: 98 }),
      event({ id: "p5", status: "inprogress", penalty_shootout: { home: 4, away: 3 } }),
      event({ id: "p6", status: "delayed" }),
    ])).fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixtures.map((fixture) => fixture.fixture.status?.short)).toEqual([
      "1H", "HT", "2H", "ET", "P", "DELAYED",
    ]);
    expect(fixtures.map((fixture) => fixture.live_phase)).toEqual([
      "first_half", "halftime", "second_half", "et_first_half", "penalties", "pre_match",
    ]);
    expect(fixtures[0]?.display_minute).toBe(30);
    expect(fixtures[2]?.display_minute).toBe(72);
  });

  it("maps unresolved BSD status to TBD without failing the fixture (R2)", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({ status: "unresolved" })]))
      .fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.status?.short).toBe("TBD");

    const normalized = normalizeFixture(fixture!, undefined, undefined, "2026_2027");
    expect(normalized.fixture.status.kind).toBe("scheduled");
    expect(normalized.fixture.kickoffConfirmed).toBe(false);
    expect(normalized.entityFailed).not.toBe(true);
    expect(normalized.anomalies.some((anomaly) => anomaly.type === "UNEXPECTED_PROVIDER_STATUS")).toBe(false);
  });

  it("maps delayed BSD status to DELAYED with kickoff unconfirmed (P0-2)", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({ status: "delayed" })]))
      .fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.status?.short).toBe("DELAYED");
    const normalized = normalizeFixture(fixture!, undefined, undefined, "2026_2027");
    expect(normalized.fixture.rawStatus).toBe("DELAYED");
    expect(normalized.fixture.status.kind).toBe("scheduled");
    expect(normalized.fixture.kickoffConfirmed).toBe(false);
    expect(normalized.entityFailed).not.toBe(true);
  });

  it("keeps unknown BSD statuses fail-closed", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({ status: "break" })]))
      .fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    const normalized = normalizeFixture(fixture!, undefined, undefined, "2026_2027");
    expect(normalized.fixture.status.kind).toBe("unexpected");
    expect(normalized.entityFailed).toBe(true);
    expect(normalized.anomalies.some((anomaly) => anomaly.type === "UNEXPECTED_PROVIDER_STATUS")).toBe(true);
  });

  it("keeps only regular-season events for league competitions", async () => {
    const results = ["regular-season", "group", "semi-final", "final"].map((stage, index) => event({
      id: `league-${index}`,
      stage,
      round_number: stage === "regular-season" ? 1 : undefined,
    }));

    const fixtures = await new BsdAdapter(clientFor(results))
      .fetchFixturesByDateRange(CSL, "2026-08-08", "2026-08-08");

    expect(fixtures).toHaveLength(1);
    expect(fixtures[0]?.league?.round).toBe("01");
  });

  it("keeps group and knockout stages for cup competitions and maps the final stage", async () => {
    const results = ["regular-season", "group", "semi-final", "final"].map((stage, index) => event({
      id: `cup-${index}`,
      league_id: 39,
      stage,
      round_number: stage === "regular-season" ? 1 : undefined,
      status: "finished",
    }));

    const fixtures = await new BsdAdapter(clientFor(results))
      .fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixtures).toHaveLength(4);
    expect(fixtures.map((fixture) => fixture.league?.round)).toEqual(["01", "group", "semi-final", "final"]);
    const finalFixture = fixtures.find((fixture) => fixture.league?.round === "final")!;
    const normalized = normalizeFixture(finalFixture, undefined, undefined, "2026_2027");
    expect(normalized.entityFailed).toBe(false);
    expect(normalized.fixture.round).toBe("final");
    expect(normalized.fixture.roundId).toBe("final");
    expect(deriveMatchStage(normalized.fixture.round)).toBe("final");
  });

  it("preserves provider stage as round_stage alongside the numeric round", async () => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      league_id: 39,
      stage: "final",
      round_number: 7,
      status: "finished",
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.round_stage).toBe("final");
    expect(fixture?.league?.round).toBe("07");

    const normalized = normalizeFixture(fixture!, undefined, undefined, "2026_2027");
    expect(normalized.entityFailed).toBe(false);
    expect(normalized.fixture.round).toBe("07");
    expect(normalized.fixture.stage).toBe("final");
  });

  it("accepts underscore knockout stage spellings for cups", async () => {
    const fixtures = await new BsdAdapter(clientFor([event({
      league_id: 39,
      stage: "semi_final",
      round_number: undefined,
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixtures).toHaveLength(1);
    expect(fixtures[0]?.league?.round).toBe("semi_final");
  });

  it("allows early cup rounds, play-offs, and empty stage while filtering friendlies (CR-V03-06)", async () => {
    const stages: Array<string | null | undefined> = [
      "1st-round",
      "2nd-round",
      "3rd-round",
      "4th-round",
      "5th-round",
      "round-of-32",
      "round-of-64",
      "round-of-128",
      "preliminary-round",
      "qualifying",
      "play-offs",
      "",
      null,
      undefined,
      "friendly",
    ];
    const results = stages.map((stage, index) => event({
      id: `cup-early-${index}`,
      league_id: 39,
      stage,
      round_number: index + 1,
      status: "upcoming",
    }));

    const fixtures = await new BsdAdapter(clientFor(results))
      .fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixtures).toHaveLength(stages.length - 1);
    expect(fixtures.map((item) => item.fixture.id)).not.toContain(`cup-early-${stages.length - 1}`);
  });

  it("allows Champions League league-phase, knockout play-offs, and empty stage while keeping league regular-season strict", async () => {
    const uclStages = [
      "qualifying",
      "play-offs",
      "league-phase",
      "knockout-phase-play-offs",
      "round-of-16",
      "quarter-final",
      "semi-final",
      "final",
      null,
      "friendly",
    ];
    const uclResults = uclStages.map((stage, index) => event({
      id: `ucl-${index}`,
      league_id: 7,
      stage,
      round_number: index + 1,
      status: "upcoming",
    }));

    const uclFixtures = await new BsdAdapter(clientFor(uclResults))
      .fetchFixturesByDateRange(UCL, "2026-09-15", "2026-09-15");
    expect(uclFixtures).toHaveLength(uclStages.length - 1);

    const eplResults = ["regular-season", "play-offs", "group", null].map((stage, index) => event({
      id: `epl-${index}`,
      league_id: 1,
      stage,
      round_number: 1,
      status: "upcoming",
    }));
    const eplFixtures = await new BsdAdapter(clientFor(eplResults))
      .fetchFixturesByDateRange(EPL, "2026-09-15", "2026-09-15");
    expect(eplFixtures.map((item) => item.fixture.id)).toEqual(["epl-0"]);
  });

  it("queries cross-year season fixtures across both calendar years", async () => {
    const getJson = vi.fn(async () => ({ count: 0, next: null, results: [] }));
    await new BsdAdapter({ getJson }).fetchSeasonFixtures({
      league_id: "premier_league",
      source_league_ref: "PL",
      season_ref: "2026",
      target_season_id: "2026_2027",
    });

    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      date_from: "2026-07-01",
      date_to: "2027-06-30",
    }));
  });

  it("derives season bounds from target season when cup season ref is empty", async () => {
    const getJson = vi.fn(async () => ({ count: 0, next: null, results: [] }));
    await new BsdAdapter({ getJson }).fetchSeasonFixtures({
      league_id: "fa_cup",
      source_league_ref: "39",
      season_ref: "",
      target_season_id: "2026_2027",
    });

    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      date_from: "2026-07-01",
      date_to: "2027-06-30",
    }));
  });

  it("queries single-year season fixtures within one calendar year", async () => {
    const getJson = vi.fn(async () => ({ count: 0, next: null, results: [] }));
    await new BsdAdapter({ getJson }).fetchSeasonFixtures({
      league_id: "chinese_super_league",
      source_league_ref: "52",
      season_ref: "2026",
      target_season_id: "2026",
    });

    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      date_from: "2026-01-01",
      date_to: "2026-12-31",
    }));
  });
});

describe("BsdAdapter.fetchFixtureById", () => {
  it("requests events/{id}/ and normalizes the single event", async () => {
    const getJson = vi.fn(async () => event({ id: "evt-9", status: "delayed" }));
    const fixture = await new BsdAdapter({ getJson }).fetchFixtureById("evt-9", CSL);

    expect(getJson).toHaveBeenCalledWith("events/evt-9/", {});
    expect(fixture?.fixture.id).toBe("evt-9");
    expect(fixture?.fixture.status?.short).toBe("DELAYED");
  });

  it("returns null for a 404 or an empty response", async () => {
    const notFound = vi.fn(async () => {
      throw new ProviderHttpError(404, "provider HTTP 404 Not Found");
    });
    await expect(new BsdAdapter({ getJson: notFound }).fetchFixtureById("missing", CSL)).resolves.toBeNull();

    const empty = vi.fn(async () => ({}));
    await expect(new BsdAdapter({ getJson: empty }).fetchFixtureById("empty", CSL)).resolves.toBeNull();

    const emptyResults = vi.fn(async () => ({ count: 0, next: null, results: [] }));
    await expect(new BsdAdapter({ getJson: emptyResults }).fetchFixtureById("empty", CSL)).resolves.toBeNull();
  });

  it("passes disableTransientRetry through for the 8s sync budget", async () => {
    const getJson = vi.fn(async () => event({ id: "evt-1" }));
    await new BsdAdapter({ getJson }).fetchFixtureById("evt-1", CSL, {
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date("2026-12-05T12:00:00.000Z"),
      disableTransientRetry: true,
    });

    expect(getJson).toHaveBeenCalledWith("events/evt-1/", {}, { disableTransientRetry: true });
  });

  it("T04 fetches exact UTC season bounds for cross-year cups and natural-year CSL without bleed across June 30 / July 1", async () => {
    const getJson = vi.fn(async () => ({ count: 0, next: null, results: [] }));
    const adapter = new BsdAdapter({ getJson });

    await adapter.fetchSeasonFixtures({ ...FA_CUP, target_season_id: "2026_2027" });
    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      league_id: "39",
      date_from: "2026-07-01",
      date_to: "2027-06-30",
    }));

    getJson.mockClear();
    await adapter.fetchSeasonFixtures({ ...FA_CUP, season_ref: "2025", target_season_id: "2025_2026" });
    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      league_id: "39",
      date_from: "2025-07-01",
      date_to: "2026-06-30",
    }));

    getJson.mockClear();
    await adapter.fetchSeasonFixtures({ ...CSL, target_season_id: "2026" });
    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      league_id: "52",
      date_from: "2026-01-01",
      date_to: "2026-12-31",
    }));

    // range 保持精确起止日不扩为整季
    getJson.mockClear();
    await adapter.fetchFixturesByDateRange({ ...FA_CUP, target_season_id: "2026_2027" }, "2026-06-30", "2026-07-01");
    expect(getJson).toHaveBeenCalledWith("events/", expect.objectContaining({
      date_from: "2026-06-30",
      date_to: "2026-07-01",
    }));
  });
});

describe("BsdAdapter RV-01 score validation order and diagnostics", () => {
  it.each([
    {
      name: "negative extra-time score",
      raw: { status: "finished", home_score: 1, away_score: 2, extra_time_score: { home: -1, away: 0 } },
      expectedStatus: "AET",
      expectedReason: "invalid_component",
    },
    {
      name: "fractional values whose difference is an integer",
      raw: { status: "finished", home_score: 2.5, away_score: 1.5, extra_time_score: { home: 0.5, away: 0.5 } },
      expectedStatus: "AET",
      expectedReason: "invalid_component",
    },
    {
      name: "total score above 99 even when difference is <= 99",
      raw: { status: "finished", home_score: 100, away_score: 1, extra_time_score: { home: 1, away: 0 } },
      expectedStatus: "AET",
      expectedReason: "invalid_component",
    },
    {
      name: "string score on FT",
      raw: { status: "finished", home_score: "2", away_score: 1 },
      expectedStatus: "FT",
      expectedReason: "invalid_component",
    },
    {
      name: "one-sided extra-time does not fall back to FT",
      raw: { status: "finished", home_score: 2, away_score: 1, extra_time_score: { home: 1, away: null } },
      expectedStatus: "AET",
      expectedReason: "invalid_component",
    },
    {
      name: "non-object extra-time does not fall back to FT",
      raw: { status: "finished", home_score: 2, away_score: 1, extra_time_score: "bad" },
      expectedStatus: "AET",
      expectedReason: "invalid_component",
    },
    {
      name: "extra-time exceeding total score",
      raw: { status: "finished", home_score: 1, away_score: 1, extra_time_score: { home: 2, away: 0 } },
      expectedStatus: "AET",
      expectedReason: "inconsistent_periods",
    },
    {
      name: "missing extra-time on AET period",
      raw: { status: "finished", period: "ET", home_score: 2, away_score: 1, extra_time_score: { home: null, away: null } },
      expectedStatus: "AET",
      expectedReason: "missing_extra_time",
    },
    {
      name: "missing total score on FT",
      raw: { status: "finished", home_score: null, away_score: 1 },
      expectedStatus: "FT",
      expectedReason: "missing_total",
    },
  ])("rejects $name before subtraction and preserves score_diagnostic", async ({ raw, expectedStatus, expectedReason }) => {
    const [fixture] = await new BsdAdapter(clientFor([event({
      league_id: 39,
      stage: "final",
      round_number: 7,
      ...raw,
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixture?.fixture.status?.short).toBe(expectedStatus);
    expect(fixture?.score?.fulltime).toEqual({ home: null, away: null });
    expect(fixture?.score_diagnostic).toEqual({
      score_reason: expectedReason,
      raw_status: expectedStatus,
    });

    // Remote serialization preserves diagnostic
    const roundTripped = JSON.parse(JSON.stringify(fixture));
    expect(roundTripped.score_diagnostic).toEqual({
      score_reason: expectedReason,
      raw_status: expectedStatus,
    });

    // adapter -> normalizeFixture rejects invalid final score with diagnostic
    const normalized = normalizeFixture(roundTripped, undefined, undefined, "2026_2027");
    expect(normalized.entityFailed).toBe(true);
    expect(normalized.anomalies.some((a) =>
      a.type === AnomalyType.InvalidFinalScore
      && a.details.score_reason === expectedReason
      && a.details.raw_status === expectedStatus
    )).toBe(true);
  });

  it("accepts valid 0 scores for FT, AET, and PEN without score_diagnostic", async () => {
    const fixtures = await new BsdAdapter(clientFor([
      event({ id: "ft0", league_id: 39, stage: "final", status: "finished", home_score: 0, away_score: 0, extra_time_score: { home: null, away: null } }),
      event({ id: "aet0", league_id: 39, stage: "final", status: "finished", period: "ET", home_score: 0, away_score: 0, extra_time_score: { home: 0, away: 0 } }),
      event({ id: "pen0", league_id: 39, stage: "final", status: "finished", period: "PEN", home_score: 0, away_score: 0, extra_time_score: { home: 0, away: 0 }, penalty_shootout: { home: 4, away: 3 } }),
    ])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    expect(fixtures.map((f) => ({
      id: f.fixture.id,
      status: f.fixture.status?.short,
      fulltime: f.score?.fulltime,
      diag: f.score_diagnostic,
    }))).toEqual([
      { id: "ft0", status: "FT", fulltime: { home: 0, away: 0 }, diag: undefined },
      { id: "aet0", status: "AET", fulltime: { home: 0, away: 0 }, diag: undefined },
      { id: "pen0", status: "PEN", fulltime: { home: 0, away: 0 }, diag: undefined },
    ]);
  });

  it("16.9 full apply chain: negative extra-time does not bump result_version or settle; subsequent valid score applies once", async () => {
    const { InMemoryRepository } = await import("../infrastructure/repositories.js");
    const { ProviderFixtureSyncService } = await import("../application/provider-fixture-sync.js");
    const { MatchStatus, Provider, SettlementStatus } = await import("../domain/enums.js");
    const { newUuid } = await import("../domain/ids.js");

    const now = new Date("2026-08-09T00:00:00.000Z");
    const repo = new InMemoryRepository();
    const homeTeamId = newUuid();
    const awayTeamId = newUuid();
    const matchId = newUuid();
    await repo.matches.insert({
      schema_version: 1,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "fa_cup",
      season_id: "2026_2027",
      round_id: "final",
      home_team_id: homeTeamId,
      away_team_id: awayTeamId,
      kickoff_at: new Date("2026-08-08T14:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-08T13:50:00.000Z"),
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: now,
      updated_at: now,
    });
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: matchId,
      provider: Provider.Bsd,
      provider_match_id: "656600",
      created_at: now,
      updated_at: now,
    });

    const fixtureSync = new ProviderFixtureSyncService(repo);
    const [badFixture] = await new BsdAdapter(clientFor([event({
      id: "656600",
      league_id: 39,
      stage: "final",
      round_number: 7,
      status: "finished",
      home_score: 1,
      away_score: 2,
      extra_time_score: { home: -1, away: 0 },
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");
    const badNormalized = normalizeFixture(badFixture!, undefined, now, "2026_2027");
    expect(badNormalized.entityFailed).toBe(true);

    const badOutcome = await fixtureSync.applyFixtureForJob(
      badFixture!,
      { raw: badFixture },
      now,
      "2026_2027",
      SyncJobType.PostFinishVerify,
    );
    expect(badOutcome.kind).toBe("failed");
    const afterBad = await repo.matches.findById(matchId);
    expect(afterBad?.result_version).toBe(0);
    expect(afterBad?.regular_home_score).toBeNull();
    expect(afterBad?.regular_away_score).toBeNull();
    expect(afterBad?.settled_at).toBeNull();

    const later = new Date(now.getTime() + 60_000);
    const [validFixture] = await new BsdAdapter(clientFor([event({
      id: "656600",
      league_id: 39,
      stage: "final",
      round_number: 7,
      status: "finished",
      period: "ET",
      home_score: 2,
      away_score: 1,
      extra_time_score: { home: 1, away: 0 },
    })])).fetchFixturesByDateRange(FA_CUP, "2026-08-08", "2026-08-08");

    const okOutcome = await fixtureSync.applyFixtureForJob(
      validFixture!,
      { raw: validFixture },
      later,
      "2026_2027",
      SyncJobType.PostFinishVerify,
    );
    expect(okOutcome.kind).toBe("pending");
    const confirmAt = new Date(later.getTime() + 5 * 60_000);
    const { pollDueMatches } = await import("../application/due-match-poll-run.js");
    const { ProviderResultSyncService } = await import("../application/provider-result-sync.js");
    const { MatchLivePhase } = await import("../domain/enums.js");
    await pollDueMatches({
      repo,
      serverNow: confirmAt,
      observe: async (match) => {
        const snapshot = match.finish_first_snapshot;
        if (snapshot == null) return null;
        return {
          live_phase: MatchLivePhase.Ft,
          match_status: MatchStatus.Finished,
          provider: snapshot.provider,
          regular_home_score: snapshot.home_score,
          regular_away_score: snapshot.away_score,
        };
      },
      freeze: async ({ match, snapshot, now: freezeNow }) => {
        await new ProviderResultSyncService(repo).applyFinishedFixture({
          provider: snapshot.provider as typeof Provider.Bsd,
          providerMatchId: "656600",
          status: { kind: "finished" },
          fulltime: { home: snapshot.home_score, away: snapshot.away_score },
          rawStatus: "AET",
          resultProvider: snapshot.provider as typeof Provider.Bsd,
          comparedProviders: [snapshot.provider as typeof Provider.Bsd],
        }, { reason: "test_rv01_confirm" }, freezeNow);
        return (await repo.matches.findById(match.match_id)) ?? match;
      },
    });
    const afterConfirm = await repo.matches.findById(matchId);
    expect(afterConfirm?.result_version).toBe(1);
    expect(afterConfirm?.regular_home_score).toBe(1);
    expect(afterConfirm?.regular_away_score).toBe(1);

    // Replaying the same valid score does not bump result_version again
    const replayOutcome = await fixtureSync.applyFixtureForJob(
      validFixture!,
      { raw: validFixture },
      new Date(confirmAt.getTime() + 60_000),
      "2026_2027",
      SyncJobType.PostFinishVerify,
    );
    expect(["unchanged", "applied", "ignored", "pending"]).toContain(replayOutcome.kind);
    const afterReplay = await repo.matches.findById(matchId);
    expect(afterReplay?.result_version).toBe(1);
  });
});
