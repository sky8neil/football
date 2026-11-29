import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const source = new URL("./matches-default-league.js", import.meta.url);
const moduleShim = { exports: {} };
runInNewContext(readFileSync(source, "utf8"), { module: moduleShim, exports: moduleShim.exports });
const { resolveDefaultLeagueFromStatus } = moduleShim.exports;

describe("default match league", () => {
  it("always defaults to the Premier League even when another league is live", () => {
    const items = [
      { league_id: "la_liga", phase: "in_season", next_kickoff_at: "2026-08-12T00:00:00Z" },
      { league_id: "serie_a", phase: "break", next_kickoff_at: "2026-08-11T00:00:00Z" },
      { league_id: "bundesliga", phase: "in_season", has_live_match: true },
    ];
    expect(resolveDefaultLeagueFromStatus(items).leagueId).toBe("premier_league");
  });

  it("always defaults to the Premier League regardless of earliest next kickoff", () => {
    const items = [
      { league_id: "la_liga", phase: "in_season", next_kickoff_at: "2026-08-12T00:00:00Z" },
      { league_id: "serie_a", phase: "break", next_kickoff_at: "2026-08-11T00:00:00Z" },
      { league_id: "bundesliga", phase: "in_season", has_live_match: false },
    ];
    expect(resolveDefaultLeagueFromStatus(items).leagueId).toBe("premier_league");
  });

  it("collects active leagues from in-season and break phases only", () => {
    const items = [
      { league_id: "premier_league", phase: "completed" },
      { league_id: "la_liga", phase: "in_season", next_kickoff_at: "2026-08-12T00:00:00Z" },
      { league_id: "serie_a", phase: "break" },
      { league_id: "chinese_super_league", phase: "between_seasons" },
    ];
    expect(resolveDefaultLeagueFromStatus(items).activeLeagueIds).toEqual(["la_liga", "serie_a"]);
  });

  it("keeps the Premier League when no league reports an active phase or next kickoff", () => {
    expect(resolveDefaultLeagueFromStatus([{ league_id: "la_liga", phase: "completed" }])).toEqual({
      leagueId: "premier_league",
      activeLeagueIds: [],
    });
  });

  it("keeps the Premier League when the status list is empty or missing", () => {
    expect(resolveDefaultLeagueFromStatus([]).leagueId).toBe("premier_league");
    expect(resolveDefaultLeagueFromStatus(undefined).leagueId).toBe("premier_league");
  });

  it("[A-S7-11] keeps Premier League default while collecting active leagues from in_season/break only", () => {
    const withOffseasonLiveAndKickoff = [
      { league_id: "premier_league", phase: "completed", has_live_match: true, next_kickoff_at: "2026-08-01T00:00:00Z" },
      { league_id: "serie_a", phase: "between_seasons", next_kickoff_at: "2026-08-02T00:00:00Z" },
      { league_id: "chinese_super_league", phase: "break" },
      { league_id: "bundesliga", phase: "in_season" },
    ];
    expect(resolveDefaultLeagueFromStatus(withOffseasonLiveAndKickoff)).toEqual({
      leagueId: "premier_league",
      activeLeagueIds: ["chinese_super_league", "bundesliga"],
    });

    const withLaterActiveKickoff = [
      { league_id: "premier_league", phase: "completed", next_kickoff_at: "2026-08-01T00:00:00Z" },
      { league_id: "la_liga", phase: "in_season", next_kickoff_at: "2026-08-10T00:00:00Z" },
    ];
    expect(resolveDefaultLeagueFromStatus(withLaterActiveKickoff).leagueId).toBe("premier_league");
  });
});
