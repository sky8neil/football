import { describe, expect, it } from "vitest";
import {
  choosePollDelayMs,
  collectFieldPaths,
  extractEventSummary,
  parseArgs,
  renderTimeline,
  statusKey,
} from "./bsd-match-monitor.mjs";

const KICKOFF = new Date("2026-12-03T18:00:00.000Z");

describe("bsd-match-monitor", () => {
  it("parses event and match ids in pairs", () => {
    const options = parseArgs([
      "--events", "655555,655556",
      "--matches", "match-a,match-b",
      "--out", "docs/monitoring/x",
      "--kickoff", "2026-12-03T18:00:00Z",
      "--until", "2026-12-04T02:00:00Z",
    ]);
    expect(options.events).toEqual(["655555", "655556"]);
    expect(options.matches).toEqual(["match-a", "match-b"]);
    expect(options.out).toBe("docs/monitoring/x");
  });

  it("rejects mismatched event/match counts", () => {
    expect(() => parseArgs([
      "--events", "1,2",
      "--matches", "m1",
      "--out", "docs/x",
      "--until", "2026-12-04T02:00:00Z",
    ])).toThrow("数量必须与 --events 一致");
  });

  it("extracts the fields needed for status comparison", () => {
    const summary = extractEventSummary({
      status: "2nd_half",
      period: "2nd_half",
      current_minute: 72,
      home_score: 1,
      away_score: 0,
      home_score_ht: 1,
      away_score_ht: 0,
      penalty_shootout: null,
      extra_time_score: null,
      replaced_by: null,
      event_date: "2026-12-03T18:00:00+00:00",
      stage: "round-2",
      round_number: 2,
    });
    expect(summary).toMatchObject({
      status: "2nd_half",
      period: "2nd_half",
      current_minute: 72,
      home_score: 1,
      away_score: 0,
    });
  });

  it("does not treat minute-only changes as transitions", () => {
    const before = extractEventSummary({
      status: "2nd_half",
      period: "2nd_half",
      current_minute: 60,
      home_score: 1,
      away_score: 0,
    });
    const after = { ...before, current_minute: 61 };
    expect(statusKey(before)).toBe(statusKey(after));
    expect(statusKey({ ...before, home_score: 2 })).not.toBe(statusKey(before));
    expect(statusKey({ ...before, status: "finished" })).not.toBe(statusKey(before));
  });

  it("collects nested and array field paths", () => {
    const paths = collectFieldPaths({
      id: 1,
      score: { home: 2, away: 1 },
      incidents: [{ minute: 10 }],
    });
    expect([...paths].sort()).toEqual([
      "id",
      "incidents[].minute",
      "score.away",
      "score.home",
    ]);
  });

  it("polls fast only near kickoff, live, and slowly after finish", () => {
    expect(choosePollDelayMs(new Date("2026-12-03T10:00:00Z"), KICKOFF, ["notstarted"])).toBe(15 * 60_000);
    expect(choosePollDelayMs(new Date("2026-12-03T17:40:00Z"), KICKOFF, ["notstarted"])).toBe(60_000);
    expect(choosePollDelayMs(new Date("2026-12-03T18:10:00Z"), KICKOFF, ["1st_half"])).toBe(30_000);
    expect(choosePollDelayMs(new Date("2026-12-03T19:00:00Z"), KICKOFF, ["halftime"])).toBe(30_000);
    expect(choosePollDelayMs(new Date("2026-12-03T20:00:00Z"), KICKOFF, ["finished"])).toBe(300_000);
    expect(choosePollDelayMs(new Date("2026-12-03T20:00:00Z"), KICKOFF, ["postponed"])).toBe(300_000);
  });

  it("renders a timeline without embedding team names", () => {
    const markdown = renderTimeline([
      {
        observed_at: "2026-12-03T18:00:00.000Z",
        event_id: "655555",
        summary: { status: "1st_half", period: "1st_half", home_score: 0, away_score: 0, current_minute: 1 },
      },
    ]);
    expect(markdown).toContain("655555");
    expect(markdown).toContain("1st_half");
    expect(markdown).not.toContain("Sevilla");
  });
});
