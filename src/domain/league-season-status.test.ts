import { describe, expect, it } from "vitest";
import { evaluateLeagueSeason, type EvaluateInput, type StatusMatchInput } from "./league-season-status.js";

const now = new Date("2026-05-01T00:00:00Z");
const match = (
  id: string,
  home: string,
  away: string,
  status: StatusMatchInput["match_status"] = "finished",
  scores: { home: number | null; away: number | null } = status === "finished"
    ? { home: 1, away: 0 }
    : { home: null, away: null },
): StatusMatchInput => ({
  match_id: id,
  canonical_match_id: id,
  superseded_by: null,
  round_id: id,
  home_team_id: home,
  away_team_id: away,
  match_status: status,
  regular_home_score: scores.home,
  regular_away_score: scores.away,
});
const games = [match("1", "a", "b"), match("2", "b", "a")];
const input = (overrides: Partial<EvaluateInput> = {}): EvaluateInput => ({
  format: { kind: "double_round_robin", team_count: 2, round_count: 2 }, teamIds: ["a", "b"], matches: games, previous: null, now, ...overrides,
});

describe("league season status", () => {
  it("keeps incomplete team and pair sets open", () => {
    expect(evaluateLeagueSeason(input({ teamIds: [], matches: [] }))).toMatchObject({ schedule_status: "uninitialized", completion_status: "open", reason: "uninitialized" });
    expect(evaluateLeagueSeason(input({ format: { kind: "double_round_robin", team_count: 3, round_count: 4 } }))).toMatchObject({ schedule_status: "partial", reason: "missing_teams" });
    expect(evaluateLeagueSeason(input({ matches: games.slice(0, 1) }))).toMatchObject({ schedule_status: "partial", completion_status: "open", reason: "missing_pairs" });
  });
  it.each(["scheduled", "live", "postponed", "abandoned"] as const)("keeps %s matches open (A-S7-03)", (status) => {
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, { ...games[1]!, match_status: status, regular_home_score: null, regular_away_score: null }] }))).toMatchObject({ schedule_status: "locked", completion_status: "open", reason: "non_terminal" });
  });
  it("keeps finished matches without regular scores open (A-S7-03)", () => {
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, { ...games[1]!, regular_home_score: null }] }))).toMatchObject({ schedule_status: "locked", completion_status: "open", reason: "non_terminal" });
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, { ...games[1]!, regular_away_score: null }] }))).toMatchObject({ schedule_status: "locked", completion_status: "open", reason: "non_terminal" });
  });
  it("ignores superseded postponed matches and accepts terminal cancellations", () => {
    const ignored = { ...match("old", "a", "b", "postponed"), superseded_by: "1" };
    expect(evaluateLeagueSeason(input({ matches: [{ ...games[0]!, match_status: "cancelled", regular_home_score: null, regular_away_score: null }, games[1]!, ignored] }))).toMatchObject({ completion_status: "completed", completion_confirmed_at: now });
  });
  it("blocks unconfirmed duplicates even when terminal", () => {
    const duplicate = { ...games[0]!, match_id: "duplicate", canonical_match_id: "duplicate" };
    expect(evaluateLeagueSeason(input({ matches: [...games, duplicate] }))).toMatchObject({ completion_status: "open", reason: "unconfirmed_duplicate" });
    expect(evaluateLeagueSeason(input({ matches: [...games, { ...duplicate, canonical_match_id: "1" }] })).completion_status).toBe("completed");
  });
  it("reopens on an additional unfinished match and preserves the first confirmation through recompletion", () => {
    const first = evaluateLeagueSeason(input());
    const later = new Date(now.getTime() + 1000);
    const extra = match("3", "a", "b", "scheduled");
    const reopened = evaluateLeagueSeason(input({ matches: [...games, extra], previous: first, now: later }));
    expect(reopened).toMatchObject({ completion_status: "open", completion_confirmed_at: now, reopened_at: later, reopen_count: 1, reason: "reopened" });
    const finished = evaluateLeagueSeason(input({ matches: [...games, { ...extra, match_status: "finished", regular_home_score: 2, regular_away_score: 1 }], previous: reopened, now: new Date(later.getTime() + 1000) }));
    expect(finished).toMatchObject({ completion_status: "completed", completion_confirmed_at: now, reopened_at: later, reopen_count: 1 });
  });
  it("supports unordered single round robin pairs and custom schedules", () => {
    expect(evaluateLeagueSeason(input({ format: { kind: "single_round_robin", team_count: 2, round_count: 1 }, matches: [games[1]!] })).completion_status).toBe("completed");
    expect(evaluateLeagueSeason(input({ format: { kind: "custom", team_count: 2, round_count: 5 }, matches: [games[0]!] })).completion_status).toBe("completed");
  });
  it("ignores a postponed match when the same slot already has a terminal finished match", () => {
    const postponed = { ...match("old", "a", "b", "postponed"), round_id: "1", canonical_match_id: "1" };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, games[1]!, postponed] }))).toMatchObject({ completion_status: "completed", season_phase_state: "completed", reason: "completed" });
  });
  it("does not count an exempt postponed match with a different canonical id as a duplicate", () => {
    const postponed = { ...match("old", "a", "b", "postponed"), round_id: "1", canonical_match_id: "old-canonical" };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, games[1]!, postponed] }))).toMatchObject({
      completion_status: "completed", season_phase_state: "completed", reason: "completed",
    });
  });
  it("still blocks duplicates when both records cannot be exempted", () => {
    const first = { ...games[0]!, match_id: "dup-a", canonical_match_id: "dup-a" };
    const second = { ...games[0]!, match_id: "dup-b", canonical_match_id: "dup-b" };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, games[1]!, first, second] }))).toMatchObject({
      completion_status: "open", reason: "unconfirmed_duplicate",
    });
  });
  it("keeps a non-exempt postponed match with a different canonical id open", () => {
    const postponed = { ...match("old", "a", "b", "postponed"), round_id: "3", canonical_match_id: "old-canonical" };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, games[1]!, postponed] }))).toMatchObject({
      completion_status: "open", reason: "non_terminal",
    });
  });
  it("ignores a postponed match with a non-empty replaced_by", () => {
    const postponed = { ...games[1]!, match_status: "postponed" as const, regular_home_score: null, regular_away_score: null, replaced_by: "replacement" };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, postponed] }))).toMatchObject({ completion_status: "completed", season_phase_state: "completed" });
  });
  it("ignores a postponed match once the season deadline is exceeded", () => {
    const postponed = { ...games[1]!, match_status: "postponed" as const, regular_home_score: null, regular_away_score: null, season_deadline_exceeded: true };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, postponed] }))).toMatchObject({ completion_status: "completed", season_phase_state: "completed" });
  });
  it("keeps a postponed match open when no exemption applies", () => {
    const postponed = { ...games[1]!, match_status: "postponed" as const, regular_home_score: null, regular_away_score: null, replaced_by: null, season_deadline_exceeded: false };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, postponed] }))).toMatchObject({ completion_status: "open", season_phase_state: "open", reason: "non_terminal" });
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, { ...postponed, replaced_by: "" }] }))).toMatchObject({ completion_status: "open", season_phase_state: "open", reason: "non_terminal" });
  });
  it("always blocks on a scheduled match", () => {
    const scheduled = { ...games[0]!, match_id: "scheduled", match_status: "scheduled" as const, regular_home_score: null, regular_away_score: null, replaced_by: "1", season_deadline_exceeded: true };
    expect(evaluateLeagueSeason(input({ matches: [games[0]!, games[1]!, scheduled] }))).toMatchObject({ completion_status: "open", season_phase_state: "open", reason: "non_terminal" });
  });
  it("mirrors completion_status onto season_phase_state", () => {
    expect(evaluateLeagueSeason(input())).toMatchObject({ completion_status: "completed", season_phase_state: "completed" });
    expect(evaluateLeagueSeason(input({ matches: games.slice(0, 1) }))).toMatchObject({ completion_status: "open", season_phase_state: "open" });
  });

  const cup = (matches: StatusMatchInput[], overrides: Partial<EvaluateInput> = {}) => input({
    final_decides_season: true,
    format: { kind: "custom", team_count: 8, round_count: 0 },
    teamIds: ["a", "b"],
    matches,
    ...overrides,
  });
  const finalMatch = (
    status: StatusMatchInput["match_status"] = "finished",
    scores?: { home: number | null; away: number | null },
  ): StatusMatchInput => ({
    ...match("final", "a", "c", status, scores),
    stage: "final",
    recheck_status: "pending",
  });

  it("completes a partial cup schedule when the final is finished with scores", () => {
    const result = evaluateLeagueSeason(cup([match("group", "a", "b", "scheduled"), finalMatch()]));
    expect(result.schedule_status).toBe("partial");
    expect(result).toMatchObject({ completion_status: "completed", reason: "final_finished", season_phase_state: "completed" });
  });
  it("keeps a cup open when the final is finished without scores", () => {
    const result = evaluateLeagueSeason(cup([
      match("group", "a", "b", "scheduled"),
      finalMatch("finished", { home: null, away: null }),
    ]));
    expect(result).toMatchObject({ completion_status: "open", season_phase_state: "open" });
    expect(result.reason).not.toBe("final_finished");
  });
  it("keeps a cup open when the final is still scheduled", () => {
    const result = evaluateLeagueSeason(cup([match("group", "a", "b", "scheduled"), finalMatch("scheduled")]));
    expect(result).toMatchObject({ completion_status: "open", season_phase_state: "open" });
    expect(result.reason).not.toBe("final_finished");
  });
  it("keeps the original result when final_decides_season is set but no final exists", () => {
    expect(evaluateLeagueSeason(input({ final_decides_season: true, matches: games.slice(0, 1) }))).toMatchObject({
      schedule_status: "partial", completion_status: "open", reason: "missing_pairs",
    });
  });
  it("does not treat a finished semi-final as the final", () => {
    const semi = { ...match("sf", "a", "b"), round_name: "Semi-finals" };
    expect(evaluateLeagueSeason(input({ final_decides_season: true, matches: [semi] }))).toMatchObject({
      schedule_status: "partial", completion_status: "open", reason: "missing_pairs",
    });
  });
  it("keeps a partial league schedule open when final_decides_season is omitted", () => {
    expect(evaluateLeagueSeason(input({ matches: games.slice(0, 1) }))).toMatchObject({
      schedule_status: "partial", completion_status: "open", reason: "missing_pairs",
    });
  });
  it("completes from round_name Final and reopens when that final is no longer terminal", () => {
    const byName = { ...match("final", "c", "d"), round_name: "Final", recheck_status: "pending" as const };
    const completed = evaluateLeagueSeason(cup([match("group", "a", "b", "scheduled"), byName]));
    expect(completed).toMatchObject({ completion_status: "completed", reason: "final_finished", season_phase_state: "completed" });
    const later = new Date(now.getTime() + 1000);
    const reopened = evaluateLeagueSeason(cup(
      [match("group", "a", "b", "scheduled"), { ...byName, match_status: "scheduled", regular_home_score: null, regular_away_score: null }],
      { previous: completed, now: later },
    ));
    expect(reopened).toMatchObject({
      completion_status: "open", reason: "reopened", completion_confirmed_at: now, reopened_at: later, reopen_count: 1,
    });
  });
  it("keeps a cup open when only the first round is finished", () => {
    expect(evaluateLeagueSeason(cup([match("group", "a", "b", "finished")]))).toMatchObject({
      completion_status: "open", season_phase_state: "open",
    });
  });
  it("keeps a cup open when the final is cancelled", () => {
    expect(evaluateLeagueSeason(cup([
      match("group", "a", "b", "scheduled"),
      finalMatch("cancelled"),
    ], { format: { kind: "custom", team_count: 2, round_count: 0 } }))).toMatchObject({
      completion_status: "open", season_phase_state: "open", reason: "cup_final_pending",
    });
  });
  it("keeps a cup open when the final has scores but is not rechecked", () => {
    const result = evaluateLeagueSeason(cup([
      match("group", "a", "b", "scheduled"),
      { ...finalMatch(), recheck_status: null },
    ], { format: { kind: "custom", team_count: 2, round_count: 0 } }));
    expect(result).toMatchObject({ completion_status: "open", season_phase_state: "open", reason: "cup_final_pending" });
  });
  it("completes a cup only when the final is finished, scored and rechecked", () => {
    expect(evaluateLeagueSeason(cup([
      match("group", "a", "b", "scheduled"),
      finalMatch("finished", { home: 2, away: 1 }),
    ]))).toMatchObject({ completion_status: "completed", reason: "final_finished", season_phase_state: "completed" });
  });

  it("completes a cup when the final has result_source admin even without recheck_status (CR-V03-11)", () => {
    expect(evaluateLeagueSeason(cup([
      match("group", "a", "b", "scheduled"),
      { ...finalMatch("finished", { home: 2, away: 1 }), recheck_status: null, result_source: "admin" },
    ], { format: { kind: "custom", team_count: 2, round_count: 0 } }))).toMatchObject({
      completion_status: "completed",
      reason: "final_finished",
      season_phase_state: "completed",
    });
  });
});
