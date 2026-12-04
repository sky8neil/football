import { describe, expect, it } from "vitest";
import {
  evaluateLeagueSeason,
  markPostponedPastSeasonDeadline,
  POSTPONED_SEASON_DEADLINE_GRACE_MS,
  type EvaluateInput,
  type StatusMatchInput,
} from "./league-season-status.js";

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
    const result = evaluateLeagueSeason(cup([
      { ...match("group", "a", "b", "scheduled"), kickoff_at: new Date("2026-09-15T00:00:00Z") },
      { ...finalMatch(), kickoff_at: new Date("2027-05-30T00:00:00Z") },
    ]));
    expect(result.schedule_status).toBe("partial");
    expect(result).toMatchObject({ completion_status: "completed", reason: "final_finished", season_phase_state: "completed" });
  });
  it("does not let a historical final predating an unfinished match close the season", () => {
    const historicalFinal = {
      ...finalMatch(),
      kickoff_at: new Date("2026-05-30T00:00:00Z"),
    };
    const upcoming = {
      ...match("group", "a", "b", "scheduled"),
      kickoff_at: new Date("2026-09-15T00:00:00Z"),
    };
    const result = evaluateLeagueSeason(cup([upcoming, historicalFinal]));
    expect(result.completion_status).toBe("open");
    expect(result.reason).toBe("final_before_non_terminal");
  });
  it("keeps the season open when the final kickoff is missing but an unfinished match exists", () => {
    const result = evaluateLeagueSeason(cup([
      { ...match("group", "a", "b", "scheduled"), kickoff_at: new Date("2026-09-15T00:00:00Z") },
      finalMatch(),
    ]));
    expect(result).toMatchObject({ completion_status: "open", reason: "final_kickoff_uncomparable" });
  });
  it("keeps the season open when an unfinished match kickoff is invalid", () => {
    const result = evaluateLeagueSeason(cup([
      { ...match("group", "a", "b", "scheduled"), kickoff_at: new Date(Number.NaN) },
      { ...finalMatch(), kickoff_at: new Date("2027-05-30T00:00:00Z") },
    ]));
    expect(result).toMatchObject({ completion_status: "open", reason: "final_kickoff_uncomparable" });
  });
  it("still completes when only the final exists and its kickoff is missing", () => {
    expect(evaluateLeagueSeason(cup([finalMatch()]))).toMatchObject({
      completion_status: "completed",
      reason: "final_finished",
    });
  });
  it("does not block on two objects sharing the same match_id", () => {
    const final = { ...finalMatch(), kickoff_at: new Date("2027-05-30T00:00:00Z") };
    const sameIdEarlier = { ...final, match_status: "scheduled" as const, kickoff_at: new Date("2026-01-01T00:00:00Z") };
    expect(evaluateLeagueSeason(cup([final, sameIdEarlier]))).toMatchObject({
      completion_status: "completed",
      reason: "final_finished",
    });
  });
  it("still closes when the confirmed final is not earlier than unfinished matches", () => {
    const confirmedFinal = {
      ...finalMatch(),
      kickoff_at: new Date("2027-05-30T00:00:00Z"),
    };
    const upcoming = {
      ...match("group", "a", "b", "scheduled"),
      kickoff_at: new Date("2026-09-15T00:00:00Z"),
    };
    expect(evaluateLeagueSeason(cup([upcoming, confirmedFinal]))).toMatchObject({
      completion_status: "completed",
      reason: "final_finished",
    });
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
    const group = { ...match("group", "a", "b", "scheduled"), kickoff_at: new Date("2026-09-15T00:00:00Z") };
    const byName = { ...match("final", "c", "d"), round_name: "Final", recheck_status: "pending" as const, kickoff_at: new Date("2027-05-30T00:00:00Z") };
    const completed = evaluateLeagueSeason(cup([group, byName]));
    expect(completed).toMatchObject({ completion_status: "completed", reason: "final_finished", season_phase_state: "completed" });
    const later = new Date(now.getTime() + 1000);
    const reopened = evaluateLeagueSeason(cup(
      [group, { ...byName, match_status: "scheduled", regular_home_score: null, regular_away_score: null }],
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
      { ...match("group", "a", "b", "scheduled"), kickoff_at: new Date("2026-09-15T00:00:00Z") },
      { ...finalMatch("finished", { home: 2, away: 1 }), kickoff_at: new Date("2027-05-30T00:00:00Z") },
    ]))).toMatchObject({ completion_status: "completed", reason: "final_finished", season_phase_state: "completed" });
  });

  it("completes a cup when the final has result_source admin even without recheck_status (CR-V03-11)", () => {
    expect(evaluateLeagueSeason(cup([
      { ...match("group", "a", "b", "scheduled"), kickoff_at: new Date("2026-09-15T00:00:00Z") },
      { ...finalMatch("finished", { home: 2, away: 1 }), recheck_status: null, result_source: "admin", kickoff_at: new Date("2027-05-30T00:00:00Z") },
    ], { format: { kind: "custom", team_count: 2, round_count: 0 } }))).toMatchObject({
      completion_status: "completed",
      reason: "final_finished",
      season_phase_state: "completed",
    });
  });

  describe("markPostponedPastSeasonDeadline", () => {
    const baseKickoff = new Date("2026-05-01T12:00:00Z");
    const lateKickoff = new Date("2026-05-05T12:00:00Z");

    it("延期场开球晚于其他场且 now 未过最晚开球 + 7 天时，副本上没有 season_deadline_exceeded", () => {
      const finished = { ...match("f1", "a", "b", "finished"), kickoff_at: baseKickoff };
      const postponed = { ...match("p1", "b", "a", "postponed"), kickoff_at: lateKickoff };
      const inputMatches = [finished, postponed];

      const beforeDeadline = markPostponedPastSeasonDeadline(
        inputMatches,
        new Date(lateKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS - 1),
      );
      expect(beforeDeadline).not.toBe(inputMatches);
      expect(beforeDeadline.every((row) => row.season_deadline_exceeded === undefined)).toBe(true);
      expect(Object.hasOwn(beforeDeadline[1]!, "season_deadline_exceeded")).toBe(false);

      const exactDeadline = markPostponedPastSeasonDeadline(
        inputMatches,
        new Date(lateKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS),
      );
      expect(Object.hasOwn(exactDeadline[1]!, "season_deadline_exceeded")).toBe(false);
    });

    it("now 刚过最晚开球 + 7 天时仅给 postponed 副本置 season_deadline_exceeded: true，不修改原对象", () => {
      const finished = { ...match("f1", "a", "b", "finished"), kickoff_at: baseKickoff };
      const scheduled = { ...match("s1", "a", "b", "scheduled"), kickoff_at: baseKickoff };
      const live = { ...match("l1", "a", "b", "live"), kickoff_at: baseKickoff };
      const cancelled = { ...match("c1", "a", "b", "cancelled"), kickoff_at: baseKickoff };
      const abandoned = { ...match("a1", "a", "b", "abandoned"), kickoff_at: baseKickoff };
      const postponed = { ...match("p1", "b", "a", "postponed"), kickoff_at: lateKickoff };
      const inputMatches = [finished, scheduled, live, cancelled, abandoned, postponed];

      const marked = markPostponedPastSeasonDeadline(
        inputMatches,
        new Date(lateKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS + 1),
      );

      expect(marked.find((row) => row.match_id === "p1")?.season_deadline_exceeded).toBe(true);
      for (const nonPostponedId of ["f1", "s1", "l1", "c1", "a1"]) {
        const row = marked.find((item) => item.match_id === nonPostponedId)!;
        expect(Object.hasOwn(row, "season_deadline_exceeded")).toBe(false);
      }
      expect(Object.hasOwn(postponed, "season_deadline_exceeded")).toBe(false);
    });

    it("被 superseded_by 顶掉的更晚开球不参与最晚开球计算", () => {
      const muchLaterKickoff = new Date("2026-06-01T12:00:00Z");
      const activeFinished = { ...match("f1", "a", "b", "finished"), kickoff_at: baseKickoff };
      const activePostponed = { ...match("p1", "b", "a", "postponed"), kickoff_at: baseKickoff };
      const supersededLate = {
        ...match("old", "a", "b", "scheduled"),
        superseded_by: "f1",
        kickoff_at: muchLaterKickoff,
      };

      const marked = markPostponedPastSeasonDeadline(
        [activeFinished, activePostponed, supersededLate],
        new Date(baseKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS + 1000),
      );
      expect(marked.find((row) => row.match_id === "p1")?.season_deadline_exceeded).toBe(true);
      expect(Object.hasOwn(marked.find((row) => row.match_id === "old")!, "season_deadline_exceeded")).toBe(false);
    });

    it("没有合法 kickoff_at 时不加标记，且无效 Date 不干扰有效比赛最晚开球计算", () => {
      const noKickoffPostponed = match("p-none", "a", "b", "postponed");
      const invalidKickoffMatch = { ...match("s-invalid", "b", "a", "scheduled"), kickoff_at: new Date("invalid") };

      const noneMarked = markPostponedPastSeasonDeadline(
        [noKickoffPostponed, invalidKickoffMatch],
        new Date("2030-01-01T00:00:00Z"),
      );
      expect(Object.hasOwn(noneMarked[0]!, "season_deadline_exceeded")).toBe(false);

      const withValidKickoff = { ...match("f1", "b", "a", "finished"), kickoff_at: baseKickoff };
      const partiallyValid = markPostponedPastSeasonDeadline(
        [withValidKickoff, invalidKickoffMatch, noKickoffPostponed],
        new Date(baseKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS + 1000),
      );
      expect(partiallyValid.find((row) => row.match_id === "p-none")?.season_deadline_exceeded).toBe(true);
    });
  });
});
