import { describe, expect, it, vi } from "vitest";
import { SUPPORTED_LEAGUES } from "../src/domain/config.ts";
import {
  getCupTierFilterConfig,
  isCupMatchEligibleByTier,
  resolveTeamCompetitionTier,
} from "../src/domain/cup-tier-policy.ts";
import { main, planTeamBackfill, runBackfill } from "./cup-tier-backfill.mjs";

const NOW = new Date("2026-12-06T10:00:00.000Z");

const policy = {
  supportedLeagues: SUPPORTED_LEAGUES,
  resolveTeamCompetitionTier,
  isCupMatchEligibleByTier,
  getCupTierFilterConfig,
};

function team(teamId, leagueId, name, competitionTier = undefined) {
  return {
    team_id: teamId,
    league_id: leagueId,
    name,
    name_zh: null,
    competition_tier: competitionTier,
    status: "active",
  };
}

function match({
  matchId,
  leagueId = "fa_cup",
  homeTeamId,
  awayTeamId,
  canonicalMatchId = `${matchId}-canonical`,
  status = "scheduled",
  nextPollAt = new Date("2026-12-07T10:00:00.000Z"),
  supersededBy = null,
}) {
  return {
    match_id: matchId,
    canonical_match_id: canonicalMatchId,
    superseded_by: supersededBy,
    league_id: leagueId,
    season_id: "2026_2027",
    round_id: "round_3",
    home_team_id: homeTeamId,
    away_team_id: awayTeamId,
    kickoff_at: new Date("2026-12-08T19:45:00.000Z"),
    match_status: status,
    next_poll_at: nextPollAt,
  };
}

function makeRepo({ teams, matchesByLeague = {}, predictionsByCanonical = {} }) {
  const teamState = new Map(teams.map((item) => [item.team_id, { ...item }]));
  const matchState = new Map();
  for (const [leagueId, matches] of Object.entries(matchesByLeague)) {
    for (const item of matches) matchState.set(`${leagueId}:${item.match_id}`, { ...item });
  }

  const patchTeamCalls = [];
  const patchMatchCalls = [];

  return {
    patchTeamCalls,
    patchMatchCalls,
    repo: {
      teams: {
        findAll: async () => [...teamState.values()].map((item) => ({ ...item })),
        patchFields: async (teamId, fields) => {
          patchTeamCalls.push({ team_id: teamId, fields });
          const current = teamState.get(teamId);
          if (current === undefined) throw new Error(`team not found: ${teamId}`);
          Object.assign(current, fields);
        },
      },
      matches: {
        findByLeague: async (leagueId) => [...matchState.values()]
          .filter((item) => item.league_id === leagueId)
          .map((item) => ({ ...item })),
        patchFields: async (matchId, fields) => {
          patchMatchCalls.push({ match_id: matchId, fields });
          const entry = [...matchState.values()].find((item) => item.match_id === matchId);
          if (entry === undefined) throw new Error(`match not found: ${matchId}`);
          Object.assign(entry, fields);
        },
      },
      predictions: {
        findByCanonicalMatch: async (canonicalMatchId) => predictionsByCanonical[canonicalMatchId] ?? [],
      },
    },
  };
}

function fixture() {
  const teams = [
    team("t-epl", "premier_league", "Arsenal"),
    team("t-champ", "fa_cup", "Burnley"),
    team("t-low-1", "fa_cup", "Accrington Stanley"),
    team("t-low-2", "fa_cup", "Morecambe"),
  ];
  const matches = [
    match({ matchId: "m-clear", homeTeamId: "t-low-1", awayTeamId: "t-low-2", canonicalMatchId: "c-clear" }),
    match({ matchId: "m-keep", homeTeamId: "t-champ", awayTeamId: "t-low-1", canonicalMatchId: "c-keep" }),
    match({ matchId: "m-protected", homeTeamId: "t-low-1", awayTeamId: "t-low-2", canonicalMatchId: "c-protected" }),
    match({
      matchId: "m-already-null",
      homeTeamId: "t-low-1",
      awayTeamId: "t-low-2",
      canonicalMatchId: "c-null",
      nextPollAt: null,
    }),
    match({
      matchId: "m-superseded",
      homeTeamId: "t-low-1",
      awayTeamId: "t-low-2",
      canonicalMatchId: "c-superseded",
      supersededBy: "m-keep",
    }),
    match({
      matchId: "m-finished",
      homeTeamId: "t-low-1",
      awayTeamId: "t-low-2",
      canonicalMatchId: "c-finished",
      status: "finished",
    }),
  ];
  return makeRepo({
    teams,
    matchesByLeague: { fa_cup: matches },
    predictionsByCanonical: { "c-protected": [{ prediction_id: "p-1" }] },
  });
}

describe("planTeamBackfill", () => {
  it("非杯赛标 1，杯赛白名单标 2，其余标 3，并按国家分组", () => {
    const { repo } = fixture();
    return repo.teams.findAll().then((teams) => {
      const { summary, updates } = planTeamBackfill(teams, {
        supportedLeagues: SUPPORTED_LEAGUES,
        resolveTeamCompetitionTier,
        force: false,
      });

      expect(summary.scanned).toBe(4);
      expect(summary.non_cup_teams).toBe(1);
      expect(summary.tier_1_non_cup.by_league.premier_league).toBe(1);
      expect(summary.cup_teams).toBe(3);
      expect(summary.by_country.England.tier_2.count).toBe(1);
      expect(summary.by_country.England.tier_2.teams.map((item) => item.name)).toEqual(["Burnley"]);
      expect(summary.by_country.England.tier_3.count).toBe(2);
      expect(summary.planned_updates).toBe(4);
      expect(updates).toEqual(expect.arrayContaining([
        { team_id: "t-epl", competition_tier: 1 },
        { team_id: "t-champ", competition_tier: 2 },
        { team_id: "t-low-1", competition_tier: 3 },
        { team_id: "t-low-2", competition_tier: 3 },
      ]));
    });
  });

  it("已有值且未传 --force 时保护人工覆盖；--force 才重算", async () => {
    const teams = [team("t-champ", "fa_cup", "Burnley", 3)];
    const withoutForce = planTeamBackfill(teams, {
      supportedLeagues: SUPPORTED_LEAGUES,
      resolveTeamCompetitionTier,
      force: false,
    });
    expect(withoutForce.summary.planned_updates).toBe(0);
    expect(withoutForce.summary.protected_existing).toBe(1);
    expect(withoutForce.summary.protected_samples[0]).toMatchObject({
      team_id: "t-champ",
      existing_tier: 3,
      computed_tier: 2,
      action: "protected",
    });

    const withForce = planTeamBackfill(teams, {
      supportedLeagues: SUPPORTED_LEAGUES,
      resolveTeamCompetitionTier,
      force: true,
    });
    expect(withForce.summary.planned_updates).toBe(1);
    expect(withForce.updates).toEqual([{ team_id: "t-champ", competition_tier: 2 }]);
  });
});

describe("runBackfill", () => {
  it("dry-run 不写库，只输出统计与样例", async () => {
    const { repo, patchTeamCalls, patchMatchCalls } = fixture();

    const summary = await runBackfill(repo, {
      apply: false,
      force: false,
      now: NOW,
      config: getCupTierFilterConfig({}),
      policy,
    });

    expect(patchTeamCalls).toHaveLength(0);
    expect(patchMatchCalls).toHaveLength(0);
    expect(summary.mode).toBe("dry-run");
    expect(summary.step_a.applied_updates).toBe(0);
    expect(summary.step_a.planned_updates).toBe(4);
    expect(summary.step_b.candidates).toBe(3);
    expect(summary.step_b.eligible_kept).toBe(1);
    expect(summary.step_b.excluded).toBe(2);
    expect(summary.step_b.next_poll_at_cleared).toBe(1);
    expect(summary.step_b.kept_with_predictions).toBe(1);
    expect(summary.step_b.cleared_samples.map((item) => item.match_id)).toEqual(["m-clear"]);
    expect(summary.step_b.kept_with_predictions_samples[0]).toMatchObject({
      match_id: "m-protected",
      prediction_count: 1,
    });
    expect(summary.step_c.active_window_risk_matches).toBe(2);
    expect(summary.step_c.note).toContain("provider-active-window");
  });

  it("--force 降级后的最新 tier 会立即用于 Step B/C（dry-run 与 apply）", async () => {
    const teams = [
      team("t-downgraded", "fa_cup", "Accrington Stanley", 2),
      team("t-low", "fa_cup", "Morecambe", 3),
    ];
    const matches = [
      match({ matchId: "m-downgraded", homeTeamId: "t-downgraded", awayTeamId: "t-low", canonicalMatchId: "c-downgraded" }),
    ];

    for (const apply of [false, true]) {
      const { repo, patchMatchCalls } = makeRepo({
        teams,
        matchesByLeague: { fa_cup: matches },
      });
      const summary = await runBackfill(repo, {
        apply,
        force: true,
        now: NOW,
        config: getCupTierFilterConfig({}),
        policy,
      });

      expect(summary.step_a.planned_updates).toBe(1);
      expect(summary.step_a.by_country.England.tier_3.samples).toEqual(
        expect.arrayContaining([expect.objectContaining({ team_id: "t-downgraded", computed_tier: 3 })]),
      );
      expect(summary.step_b.excluded).toBe(1);
      expect(summary.step_b.next_poll_at_cleared).toBe(1);
      expect(summary.step_c.active_window_risk_matches).toBe(1);
      expect(patchMatchCalls.map((call) => call.match_id)).toEqual(
        apply ? ["m-downgraded"] : [],
      );
    }
  });

  it("过滤关闭（CUP_MAX_TEAM_TIER=0）时不清空任何 next_poll_at", async () => {
    const { repo, patchMatchCalls } = fixture();
    const summary = await runBackfill(repo, {
      apply: true,
      force: false,
      now: NOW,
      config: getCupTierFilterConfig({ CUP_MAX_TEAM_TIER: "0" }),
      policy,
    });

    expect(summary.filter.enabled).toBe(false);
    expect(summary.step_b.excluded).toBe(0);
    expect(summary.step_b.next_poll_at_cleared).toBe(0);
    expect(summary.step_c.active_window_risk_matches).toBe(0);
    expect(patchMatchCalls).toHaveLength(0);
  });

  it("--apply 写入 competition_tier，只清空无预测比赛，重复执行保持幂等", async () => {
    const { repo, patchTeamCalls, patchMatchCalls } = fixture();
    const options = {
      apply: true,
      force: false,
      now: NOW,
      config: getCupTierFilterConfig({}),
      policy,
    };

    const first = await runBackfill(repo, options);
    expect(first.step_a.applied_updates).toBe(4);
    expect(patchTeamCalls).toHaveLength(4);
    expect(patchTeamCalls.every((call) => call.fields.updated_at === NOW)).toBe(true);
    expect(patchMatchCalls.map((call) => call.match_id)).toEqual(["m-clear"]);
    expect(patchMatchCalls.every((call) => call.fields.next_poll_at === null)).toBe(true);
    expect(patchMatchCalls.every((call) => call.fields.updated_at === NOW)).toBe(true);

    const second = await runBackfill(repo, options);
    expect(second.step_a.planned_updates).toBe(0);
    expect(second.step_a.applied_updates).toBe(0);
    expect(patchTeamCalls).toHaveLength(4);
    expect(second.step_b.candidates).toBe(2);
    expect(second.step_b.next_poll_at_cleared).toBe(0);
    expect(patchMatchCalls).toHaveLength(1);
  });
});

describe("main CLI", () => {
  it("默认 dry-run，使用注入 repo 时不要求数据库环境变量", async () => {
    const { repo, patchTeamCalls, patchMatchCalls } = fixture();
    const log = vi.fn();

    const summary = await main([], {
      repo,
      env: {},
      policy,
      log,
      now: NOW,
    });

    expect(summary.mode).toBe("dry-run");
    expect(patchTeamCalls).toHaveLength(0);
    expect(patchMatchCalls).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(summary);
  });

  it("--apply 与 --dry-run 互斥", async () => {
    const { repo } = fixture();
    await expect(main(["--apply", "--dry-run"], { repo, env: {}, policy, now: NOW }))
      .rejects.toThrow("Use either --dry-run or --apply, not both");
  });

  it("没有注入 repo 时要求数据库连接串，且不回显连接串", async () => {
    await expect(main([], {
      env: {
        FOOTBALL_RESOURCE_NAMESPACE: "football",
        FOOTBALL_DATABASE_SCHEMA: "public",
      },
      policy,
    })).rejects.toThrow("FOOTBALL_DATABASE_URL or --database-url is required");
  });
});
