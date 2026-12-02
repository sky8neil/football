import { describe, expect, it, vi } from "vitest";
import { LeagueSeasonMaintenanceService } from "./league-season-maintenance.js";
import * as leagueSeasonStatus from "../domain/league-season-status.js";
import { ProviderTeamSyncService } from "./provider-team-sync.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { MatchStatus, SettlementStatus, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";

const now = new Date("2026-05-01T00:00:00Z");
const later = new Date(now.getTime() + 60_000);
const makeMatch = (
  id: string,
  home: string,
  away: string,
  status: Match["match_status"] = MatchStatus.Finished,
  overrides: Partial<Match> = {},
): Match => ({
  schema_version: 1, match_id: id, canonical_match_id: id, superseded_by: null,
  league_id: "chinese_super_league", season_id: "2026", round_id: id, home_team_id: home, away_team_id: away,
  kickoff_at: now, kickoff_confirmed: true, prediction_deadline_at: now, prediction_closed_at: null, period_anchor_at: null,
  match_status: status, settlement_status: SettlementStatus.Pending,
  regular_home_score: status === MatchStatus.Finished ? 1 : null,
  regular_away_score: status === MatchStatus.Finished ? 0 : null,
  extra_home_score: null, extra_away_score: null, penalty_home_score: null, penalty_away_score: null,
  result_version: 0, settled_result_version: 0, result_source: null, scoring_rule_version: "scoring_v1",
  finish_detected_at: null, settled_at: null, created_at: now, updated_at: now,
  ...overrides,
});

const teamIds = Array.from({ length: 16 }, (_, index) => `team${index}`);

async function seedRoster(repo: InMemoryRepository) {
  await repo.seasonTeams.upsertMany(teamIds.map((teamId) => ({
    schema_version: 1, league_id: "chinese_super_league", season_id: "2026", team_id: teamId,
    source: "manual" as const, provider: null, provider_team_id: null, created_at: now, updated_at: now,
  })));
}

async function seedMatches(repo: InMemoryRepository, ids: string[], omit?: (home: string, away: string) => boolean) {
  for (const home of ids) {
    for (const away of ids) {
      if (home !== away && !omit?.(home, away)) await repo.matches.insert(makeMatch(`${home}-${away}`, home, away));
    }
  }
}

describe("league season maintenance", () => {
  it("does nothing on an empty database and requires the repositories", async () => {
    const repo = new InMemoryRepository();
    expect(await new LeagueSeasonMaintenanceService(repo).run(now)).toEqual({ seasons_checked: 13, completed: 0, reopened: 0 });
    await expect(new LeagueSeasonMaintenanceService({ ...repo, matches: repo.matches } as never).run(now)).rejects.toThrow("league season repositories unavailable");
  });
  it("leaves an empty roster uninitialized and logs the number of effective matches without writing teams", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch("1", "a", "b", MatchStatus.Scheduled));
    const matchesPort = repo.matches;
    const findBySeasonSpy = vi.spyOn(matchesPort, "findBySeason");
    const findByLeagueSeason = matchesPort.findByLeagueSeason.bind(matchesPort);
    vi.spyOn(matchesPort, "findByLeagueSeason").mockImplementation(async (leagueId, seasonId) => [
      ...await findByLeagueSeason(leagueId, seasonId),
      ...(leagueId === "chinese_super_league" && seasonId === "2026" ? [{ ...makeMatch("old", "c", "d"), superseded_by: "1" }] : []),
    ]);
    vi.spyOn(repo, "matches", "get").mockReturnValue(matchesPort);
    const writeTeams = vi.spyOn(repo.seasonTeams, "upsertMany");
    const log = vi.fn();
    const service = new LeagueSeasonMaintenanceService(repo, log);
    expect(await service.run(now)).toEqual({ seasons_checked: 13, completed: 0, reopened: 0 });
    expect(findBySeasonSpy).not.toHaveBeenCalled();
    const season = await repo.leagueSeasons.findByKey("chinese_super_league", "2026");
    expect(season).toMatchObject({ format: { team_count: 16, round_count: 30 }, schedule_status: "uninitialized", completion_status: "open", ended_at: null, updated_at: now });
    expect(writeTeams).not.toHaveBeenCalled();
    expect(await repo.seasonTeams.findByLeagueSeason("chinese_super_league", "2026")).toEqual([]);
    expect(log.mock.calls.filter(([event]) => event.event === "league_season_roster_missing" && event.league_id === "chinese_super_league")).toEqual([
      [{ event: "league_season_roster_missing", league_id: "chinese_super_league", season_id: "2026", matches: 1 }],
    ]);
    expect(await service.run(later)).toEqual({ seasons_checked: 13, completed: 0, reopened: 0 });
    expect((await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))?.updated_at).toEqual(now);
  });
  it("locks and completes a complete roster with all matches finished", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const writeTeams = vi.spyOn(repo.seasonTeams, "upsertMany");
    expect((await new LeagueSeasonMaintenanceService(repo).run(now)).completed).toBe(1);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ schedule_status: "locked", completion_status: "completed", completion_confirmed_at: now });
    expect(writeTeams).not.toHaveBeenCalled();
  });
  it("keeps a complete roster partial and open when a fixture is missing", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds, (home, away) => home === "team0" && away === "team1");
    await new LeagueSeasonMaintenanceService(repo).run(now);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ schedule_status: "partial", completion_status: "open" });
  });
  it("keeps a roster partial when one team has no matches all season", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, [...teamIds.slice(0, 15), "outside-roster"]);
    const writeTeams = vi.spyOn(repo.seasonTeams, "upsertMany");
    await new LeagueSeasonMaintenanceService(repo).run(now);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ schedule_status: "partial", completion_status: "open" });
    expect(writeTeams).not.toHaveBeenCalled();
    expect(await repo.seasonTeams.findByLeagueSeason("chinese_super_league", "2026")).toHaveLength(16);
  });
  it("locks using the target season roster written by team sync", async () => {
    const repo = new InMemoryRepository();
    const getTeams = vi.fn(async () => teamIds.map((teamId, index) => ({ team: { id: index + 1, name: teamId } })));
    await new ProviderTeamSyncService(repo, { getTeams }).sync(now, SyncJobType.FutureSchedule, ["chinese_super_league"], { chinese_super_league: "2026" });
    const roster = await repo.seasonTeams.findByLeagueSeason("chinese_super_league", "2026");
    expect(roster).toHaveLength(16);
    expect(roster.every((team) => team.source === "map_teams" && team.season_id === "2026")).toBe(true);
    await seedMatches(repo, roster.map((team) => team.team_id));
    const writeTeams = vi.spyOn(repo.seasonTeams, "upsertMany");
    await new LeagueSeasonMaintenanceService(repo).run(now);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ schedule_status: "locked", completion_status: "completed", completion_confirmed_at: now });
    expect(writeTeams).not.toHaveBeenCalled();
  });
  it("reopens a completed season for an additional match and completes it again", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    for (let home = 0; home < 16; home++) {
      for (let away = 0; away < 16; away++) {
        if (home !== away) await repo.matches.insert(makeMatch(`${home}-${away}`, `team${home}`, `team${away}`));
      }
    }
    const log = vi.fn();
    const service = new LeagueSeasonMaintenanceService(repo, log);
    expect((await service.run(now)).completed).toBe(1);
    const extra = makeMatch("extra", "team0", "team1", MatchStatus.Postponed);
    await repo.matches.insert(extra);
    expect((await service.run(later)).reopened).toBe(1);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ completion_status: "open", completion_confirmed_at: now, reopened_at: later, reopen_count: 1, ended_at: null });
    await repo.matches.update({ ...extra, match_status: MatchStatus.Finished, regular_home_score: 2, regular_away_score: 1, finish_detected_at: later });
    expect((await service.run(new Date(later.getTime() + 60_000))).completed).toBe(1);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ completion_status: "completed", completion_confirmed_at: now, reopened_at: later, reopen_count: 1, ended_at: later });
    expect(log.mock.calls.filter(([event]) => event.event === "league_season_transition").map(([event]) => [event.from, event.to])).toEqual([["open", "completed"], ["completed", "open"], ["open", "completed"]]);
  });
  it("[A-S7-03 / A-S7-09] rejects abandoned or scoreless finished matches from completion, populates ended_at from latest finish_detected_at ?? kickoff_at, and backfills null ended_at", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    const finishT1 = new Date("2026-05-01T15:00:00Z");
    const finishT2 = new Date("2026-05-02T18:30:00Z");
    for (let home = 0; home < 16; home++) {
      for (let away = 0; away < 16; away++) {
        if (home === away) continue;
        const isLast = home === 15 && away === 14;
        await repo.matches.insert(makeMatch(
          `${home}-${away}`,
          `team${home}`,
          `team${away}`,
          isLast ? MatchStatus.Abandoned : MatchStatus.Finished,
          isLast ? {} : { finish_detected_at: home === 15 ? finishT2 : finishT1 },
        ));
      }
    }
    const service = new LeagueSeasonMaintenanceService(repo);
    await service.run(now);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "open",
      ended_at: null,
    });

    // Finished without score still keeps open
    const target = (await repo.matches.findById("15-14"))!;
    await repo.matches.update({ ...target, match_status: MatchStatus.Finished, regular_home_score: null, regular_away_score: null });
    await service.run(now);
    expect((await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))?.completion_status).toBe("open");

    // Once regular score arrives, season completes with latest terminal finish_detected_at ?? kickoff_at
    const finalEnd = new Date("2026-05-03T20:00:00Z");
    await repo.matches.update({ ...target, match_status: MatchStatus.Finished, regular_home_score: 2, regular_away_score: 1, finish_detected_at: finalEnd });
    expect((await service.run(now)).completed).toBe(1);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "completed",
      ended_at: finalEnd,
    });

    // Backfills already completed doc whose ended_at is null
    const existing = (await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))!;
    await repo.leagueSeasons.update({ ...existing, ended_at: null });
    await service.run(later);
    expect((await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))?.ended_at).toEqual(finalEnd);
  });
  it("honors manual confirmation without reopening or changing the actual end date", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch("1", "a", "b", MatchStatus.Scheduled));
    const service = new LeagueSeasonMaintenanceService(repo);
    await service.run(now);
    const previous = (await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))!;
    await repo.leagueSeasons.update({ ...previous, ended_at: now, manual_override: { confirmed_by: "admin", confirmed_at: now, evidence: "official" } });
    expect((await service.run(later)).completed).toBe(1);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({ completion_status: "completed", completion_confirmed_at: now, ended_at: now, reopen_count: 0, reopened_at: null });
    expect((await service.run(new Date(later.getTime() + 60_000))).reopened).toBe(0);
  });
  it("confirms the champion when the injected fetcher returns a team name", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const championFetcher = vi.fn(async () => "阿森纳");
    await new LeagueSeasonMaintenanceService(repo, undefined, championFetcher).run(now);
    expect(championFetcher).toHaveBeenCalledWith("chinese_super_league", "2026");
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      champion_status: "confirmed",
      champion_team_name: "阿森纳",
      champion_source: "wikidata",
      champion_next_poll_at: null,
    });
  });
  it("keeps polling ten minutes later when the injected fetcher returns null", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const championFetcher = vi.fn(async () => null);
    await new LeagueSeasonMaintenanceService(repo, undefined, championFetcher).run(now);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      champion_status: "polling",
      champion_next_poll_at: new Date(now.getTime() + 10 * 60 * 1000),
      champion_poll_attempts: 1,
    });
  });
  it("logs champion_poll_failed and still polls when the injected fetcher throws", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const log = vi.fn();
    const championFetcher = vi.fn(async () => {
      throw new Error("wikidata down");
    });
    await new LeagueSeasonMaintenanceService(repo, log, championFetcher).run(now);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      champion_status: "polling",
      champion_next_poll_at: new Date(now.getTime() + 10 * 60 * 1000),
      champion_poll_attempts: 1,
    });
    expect(log.mock.calls.filter(([event]) => event.event === "champion_poll_failed")).toEqual([
      [{ event: "champion_poll_failed", league_id: "chinese_super_league", season_id: "2026", error: "wikidata down" }],
    ]);
  });
  it("leaves champion fields unchanged and does not fetch when no fetcher is injected", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const championFetcher = vi.fn(async () => "阿森纳");
    await new LeagueSeasonMaintenanceService(repo).run(now);
    expect(championFetcher).not.toHaveBeenCalled();
    const season = await repo.leagueSeasons.findByKey("chinese_super_league", "2026");
    expect(season).toMatchObject({ completion_status: "completed", champion_team_name: null });
    expect(season?.champion_status).toBeUndefined();
    expect(season?.champion_source).toBeUndefined();
    expect(season?.champion_next_poll_at).toBeUndefined();
    expect(season?.champion_poll_attempts).toBeUndefined();
  });
  it("F20 keeps a postponed match open until the season deadline plus 7 days, then completes through the normal completeness branch", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const postponedKickoff = new Date(now.getTime() + 6 * 24 * 60 * 60 * 1000);
    await repo.matches.insert(makeMatch("postponed-late", "team0", "team1", MatchStatus.Postponed, {
      kickoff_at: postponedKickoff,
    }));
    const evaluate = vi.spyOn(leagueSeasonStatus, "evaluateLeagueSeason");
    const service = new LeagueSeasonMaintenanceService(repo);
    const evaluationFor = (matchId: string) => {
      const calls = evaluate.mock.calls.map((call, index) => ({ call, result: evaluate.mock.results[index]?.value }));
      const matched = calls.filter(({ call }) => call[0].matches.some((row) => row.match_id === matchId));
      return matched[matched.length - 1];
    };
    try {
      await service.run(new Date(postponedKickoff.getTime() + 6 * 24 * 60 * 60 * 1000));
      expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
        schedule_status: "locked",
        completion_status: "open",
      });
      const before = evaluationFor("postponed-late");
      expect(before?.call[0].matches.find((row) => row.match_id === "postponed-late")?.season_deadline_exceeded).toBeFalsy();
      expect(before?.result).toMatchObject({ completion_status: "open", reason: "non_terminal" });

      expect((await service.run(new Date(postponedKickoff.getTime() + 8 * 24 * 60 * 60 * 1000))).completed).toBe(1);
      expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
        schedule_status: "locked",
        completion_status: "completed",
      });
      const after = evaluationFor("postponed-late");
      expect(after?.call[0].matches.find((row) => row.match_id === "postponed-late")?.season_deadline_exceeded).toBe(true);
      expect(after?.result).toMatchObject({ completion_status: "completed", reason: "completed" });
    } finally {
      evaluate.mockRestore();
    }
  });
  it("F20 still ignores a postponed match with a non-empty replaced_by before the deadline", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    await repo.matches.insert(makeMatch("postponed-replaced", "team0", "team1", MatchStatus.Postponed, {
      replaced_by: "replacement",
    } as Partial<Match>));
    expect((await new LeagueSeasonMaintenanceService(repo).run(now)).completed).toBe(1);
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      schedule_status: "locked",
      completion_status: "completed",
    });
  });
  it("completes a cup when its final is finished and passes final_decides_season for champions league", async () => {
    const evaluate = vi.spyOn(leagueSeasonStatus, "evaluateLeagueSeason");
    const repo = new InMemoryRepository();
    const seasonId = "2025_2026";
    const seedTeams = async (leagueId: Match["league_id"]) => {
      await repo.seasonTeams.upsertMany(["home", "away"].map((teamId) => ({
        schema_version: 1, league_id: leagueId, season_id: seasonId, team_id: teamId,
        source: "manual" as const, provider: null, provider_team_id: null, created_at: now, updated_at: now,
      })));
    };
    await seedTeams("fa_cup");
    await seedTeams("champions_league");
    await repo.matches.insert(makeMatch("fa-semi", "home", "away", MatchStatus.Scheduled, {
      league_id: "fa_cup", season_id: seasonId, stage: "semi_final", round_name: "Semi-finals",
    }));
    await repo.matches.insert(makeMatch("fa-final", "home", "away", MatchStatus.Finished, {
      league_id: "fa_cup", season_id: seasonId, stage: "final", round_name: "Final",
    }));
    await repo.matches.insert(makeMatch("ucl-group", "home", "away", MatchStatus.Scheduled, {
      league_id: "champions_league", season_id: seasonId, stage: "group", round_name: "Group Stage",
    }));
    await repo.matches.insert(makeMatch("ucl-final", "home", "away", MatchStatus.Finished, {
      league_id: "champions_league", season_id: seasonId, stage: "final", round_name: "Final",
    }));
    const service = new LeagueSeasonMaintenanceService(repo);
    await service.run(now);
    expect(await repo.leagueSeasons.findByKey("fa_cup", seasonId)).toMatchObject({ completion_status: "open" });
    const evaluationForLeague = (leagueId: string) => {
      const calls = evaluate.mock.calls
        .map((call, index) => ({ call, result: evaluate.mock.results[index]?.value }))
        .filter(({ call }) => call[0].matches.some((row) => (
          "league_id" in row && (row as { league_id?: string }).league_id === leagueId
        )));
      return calls[calls.length - 1];
    };
    expect(evaluationForLeague("fa_cup")?.result).toMatchObject({
      completion_status: "open",
      reason: "cup_final_pending",
    });

    // 未二次确认的决赛不收官；只有已二次确认（recheck_status 非空）的决赛才允许收官。
    await repo.matches.insert(makeMatch("fa-final-confirmed", "home", "away", MatchStatus.Finished, {
      league_id: "fa_cup", season_id: seasonId, stage: "final", round_name: "Final", recheck_status: "passed",
    }));
    await service.run(later);
    expect(await repo.leagueSeasons.findByKey("fa_cup", seasonId)).toMatchObject({ completion_status: "completed" });
    expect(evaluationForLeague("fa_cup")?.result).toMatchObject({
      completion_status: "completed",
      reason: "final_finished",
    });
    const championsCall = evaluate.mock.calls.find(([callInput]) => callInput.matches.some((row) => (
      "league_id" in row && (row as { league_id?: string }).league_id === "champions_league"
    )));
    expect(championsCall?.[0].final_decides_season).toBe(true);
    evaluate.mockRestore();
  });

  it("落库 season_phase_state、champion_wikidata_qid、触发确认回调并在重开时清理自动封冠状态 (CR-V03-11)", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const onChampionConfirmed = vi.fn();
    const championFetcher = vi.fn(async () => ({ team_name: "阿森纳", qid: "Q9617" }));
    const service = new LeagueSeasonMaintenanceService(repo, undefined, championFetcher, onChampionConfirmed);

    await service.run(now);

    expect(onChampionConfirmed).toHaveBeenCalledWith("chinese_super_league", "2026");
    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "completed",
      season_phase_state: "completed",
      champion_status: "confirmed",
      champion_team_name: "阿森纳",
      champion_source: "wikidata",
      champion_wikidata_qid: "Q9617",
    });

    await repo.matches.insert(makeMatch("reopen-extra", "team0", "team1", MatchStatus.Scheduled));
    await service.run(later);

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "open",
      season_phase_state: "open",
      champion_status: "none",
      champion_team_name: null,
      champion_source: null,
      champion_wikidata_qid: null,
      champion_poll_started_at: null,
      champion_next_poll_at: null,
      champion_poll_attempts: 0,
    });
  });

  it("重开赛季时保留人工确认冠军 (CR-V03-11)", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const service = new LeagueSeasonMaintenanceService(repo);
    await service.run(now);
    const current = (await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))!;
    await repo.leagueSeasons.update({
      ...current,
      champion_team_name: "上海海港",
      champion_source: "manual",
      champion_status: "confirmed",
    });

    await repo.matches.insert(makeMatch("reopen-manual", "team0", "team1", MatchStatus.Scheduled));
    await service.run(later);

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "open",
      season_phase_state: "open",
      champion_team_name: "上海海港",
      champion_source: "manual",
      champion_status: "confirmed",
    });
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForFetcher(fetcher: ReturnType<typeof vi.fn>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (fetcher.mock.calls.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("championFetcher was not called");
}

describe("F33 champion poll concurrency", () => {
  it("丢弃查询返回时已被保存的人工冠军", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const gate = deferred<string | null>();
    const championFetcher = vi.fn(() => gate.promise);
    const log = vi.fn();
    const running = new LeagueSeasonMaintenanceService(repo, log, championFetcher).run(now);

    await waitForFetcher(championFetcher);
    const adminEndedAt = new Date("2026-04-30T00:00:00Z");
    const manualOverride = { confirmed_by: "admin", confirmed_at: now, evidence: "official" };
    const current = (await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))!;
    await repo.leagueSeasons.update({
      ...current,
      champion_source: "manual",
      champion_status: "confirmed",
      champion_team_name: "阿森纳",
      manual_override: manualOverride,
      completion_status: "completed",
      ended_at: adminEndedAt,
    });
    gate.resolve("Arsenal");
    await running;

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      champion_team_name: "阿森纳",
      champion_source: "manual",
      champion_status: "confirmed",
      manual_override: manualOverride,
      completion_status: "completed",
      ended_at: adminEndedAt,
    });
    expect(log).toHaveBeenCalledWith({
      event: "champion_poll_discarded_manual",
      league_id: "chinese_super_league",
      season_id: "2026",
    });
  });

  it("fetcher 抛错时同样保持查询期间保存的人工冠军", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const gate = deferred<string | null>();
    const championFetcher = vi.fn(() => gate.promise);
    const running = new LeagueSeasonMaintenanceService(repo, undefined, championFetcher).run(now);

    await waitForFetcher(championFetcher);
    const adminEndedAt = new Date("2026-04-30T00:00:00Z");
    const manualOverride = { confirmed_by: "admin", confirmed_at: now, evidence: "official" };
    const current = (await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))!;
    await repo.leagueSeasons.update({
      ...current,
      champion_source: "manual",
      champion_status: "confirmed",
      champion_team_name: "阿森纳",
      manual_override: manualOverride,
      completion_status: "completed",
      ended_at: adminEndedAt,
    });
    gate.reject(new Error("wikidata down"));
    await running;

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      champion_team_name: "阿森纳",
      champion_source: "manual",
      champion_status: "confirmed",
      manual_override: manualOverride,
      completion_status: "completed",
      ended_at: adminEndedAt,
    });
  });

  it("没有并发写入时自动冠军仍按 wikidata 确认", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const championFetcher = vi.fn(async () => "阿森纳");
    await new LeagueSeasonMaintenanceService(repo, undefined, championFetcher).run(now);

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      champion_team_name: "阿森纳",
      champion_source: "wikidata",
      champion_status: "confirmed",
    });
  });

  it("已手动标记收官但未设人工冠军时，能正常写入 Wikidata 冠军 (CR-MAIN-01)", async () => {
    const repo = new InMemoryRepository();
    const manualOverride = { confirmed_by: "admin", confirmed_at: now, evidence: "official" };
    await repo.leagueSeasons.insert({
      schema_version: 1,
      league_id: "chinese_super_league",
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "partial",
      completion_status: "completed",
      completion_confirmed_at: now,
      reopened_at: null,
      reopen_count: 0,
      ended_at: now,
      manual_override: manualOverride,
      champion_team_name: null,
      champion_source: null,
      champion_status: "none",
      champion_next_poll_at: null,
      created_at: now,
      updated_at: now,
    });
    const log = vi.fn();
    const onChampionConfirmed = vi.fn();
    const championFetcher = vi.fn(async (leagueId: string) => (
      leagueId === "chinese_super_league" ? { team_name: "上海海港", qid: "Q12345" } : null
    ));

    await new LeagueSeasonMaintenanceService(repo, log, championFetcher, onChampionConfirmed).run(later);

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "completed",
      manual_override: manualOverride,
      champion_team_name: "上海海港",
      champion_source: "wikidata",
      champion_status: "confirmed",
      champion_wikidata_qid: "Q12345",
      champion_next_poll_at: null,
    });
    expect(onChampionConfirmed).toHaveBeenCalledWith("chinese_super_league", "2026");
    expect(log.mock.calls.filter(([event]) => event.event === "champion_poll_discarded_manual")).toEqual([]);
  });

  it("已手动标记收官且未设人工冠军时，Wikidata 暂无结果能正常进入 polling (CR-MAIN-01)", async () => {
    const repo = new InMemoryRepository();
    const manualOverride = { confirmed_by: "admin", confirmed_at: now, evidence: "official" };
    await repo.leagueSeasons.insert({
      schema_version: 1,
      league_id: "chinese_super_league",
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "partial",
      completion_status: "completed",
      completion_confirmed_at: now,
      reopened_at: null,
      reopen_count: 0,
      ended_at: now,
      manual_override: manualOverride,
      champion_team_name: null,
      champion_source: null,
      champion_status: "none",
      champion_next_poll_at: null,
      created_at: now,
      updated_at: now,
    });
    const log = vi.fn();
    const championFetcher = vi.fn(async () => null);

    await new LeagueSeasonMaintenanceService(repo, log, championFetcher).run(later);

    expect(await repo.leagueSeasons.findByKey("chinese_super_league", "2026")).toMatchObject({
      completion_status: "completed",
      manual_override: manualOverride,
      champion_team_name: null,
      champion_status: "polling",
      champion_poll_attempts: 1,
      champion_poll_started_at: later,
      champion_next_poll_at: new Date(later.getTime() + 10 * 60 * 1000),
    });
    expect(log.mock.calls.filter(([event]) => event.event === "champion_poll_discarded_manual")).toEqual([]);
  });

  it("查询期间管理员仅新增手动收官标记（未填人工冠军）时仍丢弃本次自动查询结果 (CR-MAIN-01)", async () => {
    const repo = new InMemoryRepository();
    await seedRoster(repo);
    await seedMatches(repo, teamIds);
    const gate = deferred<string | null>();
    const championFetcher = vi.fn(() => gate.promise);
    const log = vi.fn();
    const running = new LeagueSeasonMaintenanceService(repo, log, championFetcher).run(now);

    await waitForFetcher(championFetcher);
    const manualOverride = { confirmed_by: "admin", confirmed_at: later, evidence: "official" };
    const current = (await repo.leagueSeasons.findByKey("chinese_super_league", "2026"))!;
    await repo.leagueSeasons.update({
      ...current,
      manual_override: manualOverride,
      completion_status: "completed",
      updated_at: later,
    });
    gate.resolve("上海海港");
    await running;

    const stored = await repo.leagueSeasons.findByKey("chinese_super_league", "2026");
    expect(stored).toMatchObject({
      manual_override: manualOverride,
      champion_team_name: null,
    });
    expect(stored?.champion_source ?? null).toBeNull();
    expect(log).toHaveBeenCalledWith({
      event: "champion_poll_discarded_manual",
      league_id: "chinese_super_league",
      season_id: "2026",
    });
  });
});
