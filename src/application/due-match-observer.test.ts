import { describe, expect, it, vi } from "vitest";
import { MatchStatus, Provider, SCHEMA_VERSION, SettlementStatus, SyncJobType } from "../domain/enums.js";
import type { Match, MatchProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import { ProviderHttpError, type ApiFootballFixturesQuery } from "../provider/http.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { createDueMatchFallbackObserver, createDueMatchObserver } from "./due-match-observer.js";
import { computeNextPollAt } from "./match-poll-scheduler.js";

const NOW = new Date("2026-08-09T01:00:00.000Z");
const KICKOFF = new Date("2026-08-08T14:00:00.000Z");

function makeMatch(matchId: string, kickoffAt = KICKOFF): Match {
  return {
    match_id: matchId,
    league_id: "premier_league",
    season_id: "2026_2027",
    kickoff_at: kickoffAt,
  } as Match;
}

function mapping(matchId: string, providerMatchId: string): MatchProviderMapping {
  return {
    match_id: matchId,
    provider: "api_football",
    provider_match_id: providerMatchId,
  } as MatchProviderMapping;
}

function liveFixture(id: number): ApiFootballFixture {
  return {
    ...makeApiFixture({ fixtureId: id, statusShort: "1H" }),
    live_phase: "first_half",
    display_minute: 30,
  };
}

describe("createDueMatchObserver", () => {
  it("正常 live 比赛返回 first_half / 1H / live", async () => {
    const client = { getFixtures: vi.fn(async () => [liveFixture(1100001)]) };
    const observe = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "1100001")] } },
      client,
      serverNow: NOW,
    });

    const observation = await observe(makeMatch("m1"));

    expect(observation).toMatchObject({
      live_phase: "first_half",
      display_minute: 30,
      stoppage_time: null,
      status_code: "1H",
      match_status: "live",
      live_home_score: 2,
      live_away_score: 1,
      primary_failure: null,
    });
    expect(client.getFixtures).toHaveBeenCalledWith({
      leagueId: "39",
      leagueKey: "premier_league",
      season: "2026",
      seasonId: "2026_2027",
      dateFrom: "2026-08-08",
      dateTo: "2026-08-08",
      jobType: "post_finish_verify",
      serverNow: NOW,
    });
  });

  it("透传补时分钟与停表补时到 MatchPollObservation", async () => {
    const observe = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "1100001")] } },
      client: {
        getFixtures: async () => [{
          ...makeApiFixture({ fixtureId: 1100001, statusShort: "2H" }),
          live_phase: "second_half_stoppage",
          display_minute: 90,
          stoppage_time: 4,
        }],
      },
      serverNow: NOW,
    });

    await expect(observe(makeMatch("m1"))).resolves.toMatchObject({
      live_phase: "second_half_stoppage",
      display_minute: 90,
      stoppage_time: 4,
      match_status: "live",
    });
  });

  it("已完赛返回正式比分和 finished", async () => {
    const observe = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "1100001")] } },
      client: {
        getFixtures: async () => [makeApiFixture({ fixtureId: 1100001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 })],
      },
      serverNow: NOW,
    });

    const observation = await observe(makeMatch("m1"));

    expect(observation).toMatchObject({
      regular_home_score: 2,
      regular_away_score: 1,
      match_status: "finished",
    });
  });

  it("registry 自动返回 bsd 且联赛权威源不是 bsd 时标记 fallback_source", async () => {
    const observe = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m1", provider: "bsd", provider_match_id: "1100001" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixtures: async () => [{
          ...makeApiFixture({ fixtureId: 1100001, statusShort: "FT", fulltimeHome: 1, fulltimeAway: 0 }),
          provider: "bsd",
          league: { id: "1", season: "2026", round: "01" },
        }],
      },
      serverNow: NOW,
    });

    const observation = await observe(makeMatch("m1"));

    expect(observation).toMatchObject({
      provider: "bsd",
      fallback_source: true,
    });
  });

  it("正常返回 5dollar fixture 时 fallback_source 为 false", async () => {
    const observe = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m1", provider: "5dollar", provider_match_id: "1100001" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixtures: async () => [{
          ...makeApiFixture({
            fixtureId: 1100001,
            statusShort: "PEN",
            fulltimeHome: 1,
            fulltimeAway: 1,
            extratimeHome: 1,
            extratimeAway: 1,
            penaltyHome: 4,
            penaltyAway: 3,
          }),
          provider: "5dollar",
          league: { id: "4160026622", season: "2026", round: "01" },
        }],
      },
      serverNow: NOW,
    });

    const observation = await observe(makeMatch("m1"));

    expect(observation).toMatchObject({
      provider: "5dollar",
      fallback_source: false,
      extra_home_score: 1,
      extra_away_score: 1,
      penalty_home_score: 4,
      penalty_away_score: 3,
    });
  });

  it("client 返回空数组时 primary_failure 为 not_found", async () => {
    const observe = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "1100001")] } },
      client: { getFixtures: async () => [] },
      serverNow: NOW,
    });

    await expect(observe(makeMatch("m1"))).resolves.toEqual({
      primary_failure: "not_found",
      provider: null,
      fallback_source: false,
    });
  });

  it("同联赛同一天只请求一次", async () => {
    const client = {
      getFixtures: vi.fn(async (_query: ApiFootballFixturesQuery) => [liveFixture(1), liveFixture(2)]),
    };
    const observe = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async (matchId: string) => [mapping(matchId, matchId === "m1" ? "1" : "2")],
        },
      },
      client,
      serverNow: NOW,
    });

    await observe(makeMatch("m1", new Date("2026-08-08T12:00:00.000Z")));
    await observe(makeMatch("m2", new Date("2026-08-08T20:00:00.000Z")));

    expect(client.getFixtures).toHaveBeenCalledTimes(1);
    const query = client.getFixtures.mock.calls[0]![0];
    expect(query.dateFrom).toBe("2026-08-08");
    expect(query.dateTo).toBe("2026-08-08");
    expect(query.dateFrom).toBe(query.dateTo);
  });

  it("同一批 scheduled/live/finished 分别得到对应 match_status 与完赛比分", async () => {
    const fixtures = [
      makeApiFixture({ fixtureId: 1, statusShort: "NS" }),
      { ...makeApiFixture({ fixtureId: 2, statusShort: "1H" }), live_phase: "first_half" as const },
      makeApiFixture({ fixtureId: 3, statusShort: "FT", fulltimeHome: 3, fulltimeAway: 2 }),
    ];
    const mappings: Record<string, MatchProviderMapping> = {
      scheduled: mapping("scheduled", "1"),
      live: mapping("live", "2"),
      finished: mapping("finished", "3"),
    };
    const observe = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async (matchId: string) => [mappings[matchId]!] } },
      client: { getFixtures: async () => fixtures },
      serverNow: NOW,
    });

    await expect(observe(makeMatch("scheduled"))).resolves.toMatchObject({ match_status: "scheduled" });
    await expect(observe(makeMatch("live"))).resolves.toMatchObject({ match_status: "live" });
    await expect(observe(makeMatch("finished"))).resolves.toMatchObject({
      match_status: "finished",
      regular_home_score: 3,
      regular_away_score: 2,
    });
  });

  it("client 抛可重试 HTTP 错误时返回 http_error 并写 log", async () => {
    const log = vi.fn();
    const observe = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "1100001")] } },
      client: { getFixtures: async () => { throw new ProviderHttpError(503, "down"); } },
      serverNow: NOW,
      log,
    });

    await expect(observe(makeMatch("m1"))).resolves.toMatchObject({ primary_failure: "http_error" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "due_match_poll_observe_failed",
      source_id: "unknown",
      job: SyncJobType.LiveMatch,
    }));
  });

  it("仅存 bsd 建档映射时，5d 到期观察可通过 team_provider_mappings + kickoff 回退匹配并回写映射 (CR-V03-07)", async () => {
    const repo = new InMemoryRepository();
    const match: Match = {
      schema_version: SCHEMA_VERSION,
      match_id: "00000000-0000-4000-8000-000000000901",
      canonical_match_id: "00000000-0000-4000-8000-000000000901",
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000911",
      away_team_id: "00000000-0000-4000-8000-000000000912",
      kickoff_at: KICKOFF,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date(KICKOFF.getTime() - 600_000),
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
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matches.insert(match);
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: match.match_id,
      provider: Provider.Bsd,
      provider_match_id: "bsd-only-1",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.home_team_id,
      provider: Provider.FiveDollar,
      provider_team_id: "5d-home-1",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.away_team_id,
      provider: Provider.FiveDollar,
      provider_team_id: "5d-away-1",
      created_at: NOW,
      updated_at: NOW,
    });

    const rawFixture: ApiFootballFixture = {
      ...makeApiFixture({
        fixtureId: 5500001,
        statusShort: "FT",
        fulltimeHome: 2,
        fulltimeAway: 1,
        date: KICKOFF.toISOString(),
        timestamp: Math.floor(KICKOFF.getTime() / 1000),
        leagueId: 4160026622,
        homeTeamId: 5_000,
        awayTeamId: 5_001,
      }),
      provider: "5dollar",
      league: { id: "4160026622", season: "2026", round: "01" },
      teams: { home: { id: "5d-home-1", name: "Home" }, away: { id: "5d-away-1", name: "Away" } },
    };

    const observe = createDueMatchObserver({
      repo,
      client: { getFixtures: async () => [rawFixture] },
      serverNow: NOW,
    });

    const observation = await observe(match);

    expect(observation).toMatchObject({
      provider: "5dollar",
      match_status: "finished",
      regular_home_score: 2,
      regular_away_score: 1,
      fallback_source: false,
      raw: rawFixture,
    });
    expect(await repo.matchProviderMappings.findByMatchId(match.match_id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "5dollar", provider_match_id: "5500001" }),
      ]),
    );
  });

  it("欧冠主源 bsd 降级返回 sportapi 时标记 fallback_source === true，并在已有 bsd 快照满 5 分钟时重建等待 (CR-MAIN-04)", async () => {
    const spFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 88001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 }),
      provider: "sportapi",
      league: { id: "85", season: "2026", round: "" },
    };
    const observe = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-ucl", provider: "sportapi", provider_match_id: "88001" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixtures: async () => [spFixture],
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: NOW,
    });

    const uclMatch = { ...makeMatch("m-ucl"), league_id: "champions_league" as Match["league_id"] };
    const observation = await observe(uclMatch);

    expect(observation).toMatchObject({
      provider: "sportapi",
      fallback_source: true,
      match_status: "finished",
      regular_home_score: 2,
      regular_away_score: 1,
    });

    const seenAt = new Date(NOW.getTime() - 5 * 60_000);
    const scheduleChange = computeNextPollAt(
      {
        kickoff_at: KICKOFF,
        match_status: MatchStatus.Live,
        finish_first_seen_at: seenAt,
        finish_first_snapshot: {
          provider: "bsd",
          home_score: 2,
          away_score: 1,
          seen_at: seenAt,
        },
      },
      observation,
      NOW,
    );
    expect(scheduleChange).toMatchObject({
      finish_confirmation: "waiting",
      finish_first_snapshot: {
        provider: "sportapi",
        home_score: 2,
        away_score: 1,
      },
    });
  });

  it("中超主源 bsd 降级返回 5dollar 或 sportapi 时标记 fallback_source === true，返回 bsd 时为 false (CR-MAIN-04)", async () => {
    const cslMatch = {
      ...makeMatch("m-csl"),
      league_id: "chinese_super_league" as Match["league_id"],
      season_id: "2026",
    };
    const fiveDFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 99001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 0 }),
      provider: "5dollar",
      league: { id: "627772670", season: "2026", round: "01" },
    };
    const observe5d = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-csl", provider: "5dollar", provider_match_id: "99001" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixtures: async () => [fiveDFixture],
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: NOW,
    });

    await expect(observe5d(cslMatch)).resolves.toMatchObject({
      provider: "5dollar",
      fallback_source: true,
    });

    const spFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 99002, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 0 }),
      provider: "sportapi",
      league: { id: "85", season: "2026", round: "" },
    };
    const observeSpWithoutHook = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-csl", provider: "sportapi", provider_match_id: "99002" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixtures: async () => [spFixture],
      },
      serverNow: NOW,
    });

    await expect(observeSpWithoutHook(cslMatch)).resolves.toMatchObject({
      provider: "sportapi",
      fallback_source: true,
    });

    const bsdFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 99003, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 0 }),
      provider: "bsd",
      league: { id: "52", season: "2026", round: "01" },
    };
    const observeBsd = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-csl", provider: "bsd", provider_match_id: "99003" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixtures: async () => [bsdFixture],
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: NOW,
    });

    await expect(observeBsd(cslMatch)).resolves.toMatchObject({
      provider: "bsd",
      fallback_source: false,
    });
  });
});

describe("createDueMatchFallbackObserver", () => {
  function bsdFixture(id: number): ApiFootballFixture {
    return {
      ...makeApiFixture({ fixtureId: id, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 0 }),
      provider: "bsd",
      league: { id: "1", season: "2026", round: "01" },
    };
  }

  it("按 bsd 源与 PostFinishVerify 查询并返回 fallback 观察", async () => {
    const getFixturesFromSource = vi.fn(async () => [bsdFixture(1100001)]);
    const observe = createDueMatchFallbackObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m1", provider: "5dollar", provider_match_id: "1100001" } as MatchProviderMapping,
            { match_id: "m1", provider: "bsd", provider_match_id: "1100001" } as MatchProviderMapping,
          ],
        },
      },
      client: { getFixturesFromSource },
      serverNow: NOW,
    });

    expect(observe).not.toBeNull();
    const observation = await observe!(makeMatch("m1"));

    expect(getFixturesFromSource).toHaveBeenCalledWith("bsd", {
      leagueId: "39",
      leagueKey: "premier_league",
      season: "2026",
      seasonId: "2026_2027",
      dateFrom: "2026-08-07",
      dateTo: "2026-08-09",
      jobType: "post_finish_verify",
      serverNow: NOW,
    });
    expect(observation).toMatchObject({
      match_status: "finished",
      provider: "bsd",
      fallback_source: true,
      primary_failure: null,
      regular_home_score: 2,
      regular_away_score: 0,
    });
  });

  it("fallback 观察同样透传 display_minute 与 stoppage_time", async () => {
    const observe = createDueMatchFallbackObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m1", provider: "bsd", provider_match_id: "1100001" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixturesFromSource: async () => [{
          ...makeApiFixture({ fixtureId: 1100001, statusShort: "2H" }),
          provider: "bsd",
          league: { id: "1", season: "2026", round: "01" },
          live_phase: "second_half_stoppage",
          display_minute: 90,
          stoppage_time: 3,
        }],
      },
      serverNow: NOW,
    });

    await expect(observe!(makeMatch("m1"))).resolves.toMatchObject({
      live_phase: "second_half_stoppage",
      display_minute: 90,
      stoppage_time: 3,
      provider: "bsd",
      fallback_source: true,
    });
  });

  it("没有 bsd 映射或未命中时返回 not_found fallback 观察", async () => {
    const observe = createDueMatchFallbackObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m1", provider: "5dollar", provider_match_id: "1100001" } as MatchProviderMapping,
          ],
        },
      },
      client: { getFixturesFromSource: async () => [bsdFixture(1100001)] },
      serverNow: NOW,
    });

    await expect(observe!(makeMatch("m1"))).resolves.toEqual({
      primary_failure: "not_found",
      fallback_source: true,
    });
  });

  it("没有 getFixturesFromSource 时返回 null", () => {
    expect(createDueMatchFallbackObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [] } },
      client: {},
      serverNow: NOW,
    })).toBeNull();
  });

  it("五大联赛优先选 bsd（跳过 of）、透传 raw 且不命中时回退匹配 (CR-V03-07/08/09)", async () => {
    const repo = new InMemoryRepository();
    const match: Match = {
      schema_version: SCHEMA_VERSION,
      match_id: "00000000-0000-4000-8000-000000000902",
      canonical_match_id: "00000000-0000-4000-8000-000000000902",
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000921",
      away_team_id: "00000000-0000-4000-8000-000000000922",
      kickoff_at: KICKOFF,
      kickoff_confirmed: true,
      prediction_deadline_at: KICKOFF,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Live,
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
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matches.insert(match);
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.home_team_id,
      provider: Provider.Bsd,
      provider_team_id: "bsd-h",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.away_team_id,
      provider: Provider.Bsd,
      provider_team_id: "bsd-a",
      created_at: NOW,
      updated_at: NOW,
    });
    const rawBsd: ApiFootballFixture = {
      ...makeApiFixture({
        fixtureId: 77001,
        statusShort: "FT",
        fulltimeHome: 3,
        fulltimeAway: 1,
        date: KICKOFF.toISOString(),
        timestamp: Math.floor(KICKOFF.getTime() / 1000),
      }),
      provider: "bsd",
      league: { id: "1", season: "2026", round: "01" },
      teams: { home: { id: "bsd-h", name: "H" }, away: { id: "bsd-a", name: "A" } },
    };
    const getFixturesFromSource = vi.fn(async () => [rawBsd]);
    const observe = createDueMatchFallbackObserver({
      repo,
      client: {
        getFixturesFromSource,
        getPrimaryResultSource: () => "5d",
        getResultComparisonSources: () => [
          { sourceId: "of", role: "secondary" },
          { sourceId: "bsd", role: "secondary" },
        ],
      },
      serverNow: NOW,
    });

    const obs = await observe!(match);

    expect(getFixturesFromSource).toHaveBeenCalledTimes(1);
    expect(getFixturesFromSource).toHaveBeenCalledWith("bsd", expect.objectContaining({ leagueKey: "premier_league" }));
    expect(obs).toMatchObject({
      provider: "bsd",
      fallback_source: true,
      regular_home_score: 3,
      regular_away_score: 1,
      raw: rawBsd,
    });
  });

  it("杯赛/欧冠主源为 bsd 时不再重查 bsd，而是选 sp 并支持无配置兜底时直接返回 not_found (CR-V03-08)", async () => {
    const spFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 88001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 }),
      provider: "sportapi",
      league: { id: "85", season: "2026", round: "" },
    };
    const getFixturesFromSource = vi.fn(async () => [spFixture]);
    const observeWithSp = createDueMatchFallbackObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-cup", provider: "bsd", provider_match_id: "1" } as MatchProviderMapping,
            { match_id: "m-cup", provider: "sportapi", provider_match_id: "88001" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixturesFromSource,
        getPrimaryResultSource: () => "bsd",
        getResultComparisonSources: () => [{ sourceId: "sp", role: "fallback" }],
      },
      serverNow: NOW,
    });

    const cupMatch = { ...makeMatch("m-cup"), league_id: "champions_league" as Match["league_id"] };
    const spObs = await observeWithSp!(cupMatch);
    expect(getFixturesFromSource).toHaveBeenCalledWith("sp", expect.objectContaining({ leagueKey: "champions_league" }));
    expect(spObs).toMatchObject({
      provider: "sportapi",
      fallback_source: true,
      regular_home_score: 2,
      regular_away_score: 1,
      raw: spFixture,
    });

    const getNoDuplicateBsd = vi.fn(async () => []);
    const observeWithoutFallback = createDueMatchFallbackObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [] } },
      client: {
        getFixturesFromSource: getNoDuplicateBsd,
        getPrimaryResultSource: () => "bsd",
        getResultComparisonSources: () => [],
      },
      serverNow: NOW,
    });
    await expect(observeWithoutFallback!(cupMatch)).resolves.toEqual({
      primary_failure: "not_found",
      fallback_source: true,
    });
    expect(getNoDuplicateBsd).not.toHaveBeenCalled();
  });

  it("中超主源为 bsd 时按优先级先选 5d，5d 失败/未命中再降级 sp (CR-V03-08)", async () => {
    const spFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 99002, statusShort: "FT", fulltimeHome: 1, fulltimeAway: 0 }),
      provider: "sportapi",
      league: { id: "85", season: "2026", round: "" },
    };
    const fiveDFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 99001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 0 }),
      provider: "5dollar",
      league: { id: "627772670", season: "2026", round: "01" },
    };
    const cslMatch = {
      ...makeMatch("m-csl"),
      league_id: "chinese_super_league" as Match["league_id"],
      season_id: "2026",
    };

    const callFirst = vi.fn(async (sourceId: string) => (sourceId === "5d" ? [fiveDFixture] : [spFixture]));
    const observe5dFirst = createDueMatchFallbackObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-csl", provider: "5dollar", provider_match_id: "99001" } as MatchProviderMapping,
            { match_id: "m-csl", provider: "sportapi", provider_match_id: "99002" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixturesFromSource: callFirst,
        getPrimaryResultSource: () => "bsd",
        getResultComparisonSources: () => [
          { sourceId: "5d", role: "secondary" },
          { sourceId: "of", role: "secondary" },
          { sourceId: "sp", role: "fallback" },
        ],
      },
      serverNow: NOW,
    });

    await expect(observe5dFirst!(cslMatch)).resolves.toMatchObject({
      provider: "5dollar",
      fallback_source: true,
      regular_home_score: 2,
      regular_away_score: 0,
    });
    expect(callFirst).toHaveBeenCalledTimes(1);
    expect(callFirst).toHaveBeenCalledWith("5d", expect.objectContaining({ leagueKey: "chinese_super_league" }));

    const callFallbackSp = vi.fn(async (sourceId: string) => {
      if (sourceId === "5d") return [];
      return [spFixture];
    });
    const observeSpFallback = createDueMatchFallbackObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [
            { match_id: "m-csl", provider: "sportapi", provider_match_id: "99002" } as MatchProviderMapping,
          ],
        },
      },
      client: {
        getFixturesFromSource: callFallbackSp,
        getPrimaryResultSource: () => "bsd",
        getResultComparisonSources: () => [
          { sourceId: "5d", role: "secondary" },
          { sourceId: "sp", role: "fallback" },
        ],
      },
      serverNow: NOW,
    });

    await expect(observeSpFallback!(cslMatch)).resolves.toMatchObject({
      provider: "sportapi",
      fallback_source: true,
      regular_home_score: 1,
      regular_away_score: 0,
    });
    expect(callFallbackSp.mock.calls.map(([s]) => s)).toEqual(["5d", "sp"]);
  });

  it("captures ProviderBudgetDeferredError into budget_retry_at and structured log fields", async () => {
    const retryAt = new Date("2026-08-10T00:00:00.000Z");
    const primaryLogs: Array<Record<string, unknown>> = [];
    const observePrimary = createDueMatchObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m-budget", "1001")] } },
      client: {
        getFixtures: async () => {
          throw new ProviderBudgetDeferredError("day_limit", retryAt);
        },
      },
      serverNow: NOW,
      log: (entry) => primaryLogs.push(entry),
    });

    await expect(observePrimary(makeMatch("m-budget"))).resolves.toEqual({
      primary_failure: "rate_limited",
      budget_retry_at: retryAt,
      budget_reason: "day_limit",
    });
    expect(primaryLogs[0]).toMatchObject({
      level: "warn",
      event: "due_match_poll_observe_failed",
      match_id: "m-budget",
      league_id: "premier_league",
      error_code: "PROVIDER_BUDGET_DENIED",
      reason: "day_limit",
      retry_at: retryAt.toISOString(),
    });
    // 同联赛同日多场共享同一次配额拒绝时，只输出 1 条 warn，但每场仍拿回 budget_retry_at 退避。
    await expect(observePrimary(makeMatch("m-budget-2"))).resolves.toEqual({
      primary_failure: "rate_limited",
      budget_retry_at: retryAt,
      budget_reason: "day_limit",
    });
    expect(primaryLogs).toHaveLength(1);

    const fallbackLogs: Array<Record<string, unknown>> = [];
    const observeFallback = createDueMatchFallbackObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [] } },
      client: {
        getFixturesFromSource: async () => {
          throw new ProviderBudgetDeferredError("day_limit", retryAt);
        },
        getPrimaryResultSource: () => "5d",
        getResultComparisonSources: () => [{ sourceId: "bsd", role: "secondary" }],
      },
      serverNow: NOW,
      log: (entry) => fallbackLogs.push(entry),
    });
    await expect(observeFallback!(makeMatch("m-budget"))).resolves.toEqual({
      primary_failure: "rate_limited",
      fallback_source: true,
      budget_retry_at: retryAt,
      budget_reason: "day_limit",
    });
    expect(fallbackLogs[0]).toMatchObject({
      event: "due_match_poll_fallback_observe_failed",
      match_id: "m-budget",
      league_id: "premier_league",
      error_code: "PROVIDER_BUDGET_DENIED",
      reason: "day_limit",
      retry_at: retryAt.toISOString(),
    });
  });

  it("同联赛同日多场遭遇同一 504 错误时，仅记录一条 observe_failed / fallback 日志且每场均返回对应降级结果", async () => {
    const repo = new InMemoryRepository();
    const primaryLogs: Array<Record<string, unknown>> = [];
    const observer = createDueMatchObserver({
      repo,
      client: {
        getFixtures: async () => {
          throw new ProviderHttpError(504, "gateway timeout");
        },
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: NOW,
      log: (entry) => primaryLogs.push(entry),
    });

    const m1 = makeMatch("m-504-1");
    const m2 = makeMatch("m-504-2");
    await expect(observer(m1)).resolves.toEqual({ primary_failure: "http_error" });
    await expect(observer(m2)).resolves.toEqual({ primary_failure: "http_error" });
    expect(primaryLogs.filter((entry) => entry.event === "due_match_poll_observe_failed")).toHaveLength(1);
    expect(primaryLogs[0]).toMatchObject({
      event: "due_match_poll_observe_failed",
      match_id: "m-504-1",
      league_id: "premier_league",
      error_code: "PROVIDER_HTTP_504",
    });

    const fallbackLogs: Array<Record<string, unknown>> = [];
    const observeFallback = createDueMatchFallbackObserver({
      repo,
      client: {
        getResultComparisonSources: () => [{ sourceId: "bsd", role: "fallback" }],
        getPrimaryResultSource: () => "5d",
        getFixturesFromSource: async () => {
          throw new ProviderHttpError(504, "gateway timeout");
        },
      },
      serverNow: NOW,
      log: (entry) => fallbackLogs.push(entry),
    });
    await expect(observeFallback!(m1)).resolves.toBeNull();
    await expect(observeFallback!(m2)).resolves.toBeNull();
    expect(fallbackLogs.filter((entry) => entry.event === "due_match_poll_fallback_observe_failed")).toHaveLength(1);
  });

  it("熔断快失败 source_cooldown 在同 tick 跨联赛仅记录一条 warn 日志，真实 503 仍保持 error", async () => {
    const repo = new InMemoryRepository();
    const logs: Array<Record<string, unknown>> = [];
    const cooldownObserver = createDueMatchObserver({
      repo,
      client: {
        getFixtures: async () => {
          throw Object.assign(new ProviderHttpError(503, "collector unavailable"), {
            failureOrigin: "source_cooldown",
            retryAt: new Date(NOW.getTime() + 60_000),
          });
        },
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: NOW,
      log: (entry) => logs.push(entry),
    });

    const m1 = makeMatch("m-503-1");
    const m2 = { ...makeMatch("m-503-2"), league_id: "coupe_de_france" as Match["league_id"] };
    await expect(cooldownObserver(m1)).resolves.toEqual({
      primary_failure: "http_error",
      failure_origin: "source_cooldown",
      retry_at: new Date(NOW.getTime() + 60_000),
    });
    await expect(cooldownObserver(m2)).resolves.toEqual({
      primary_failure: "http_error",
      failure_origin: "source_cooldown",
      retry_at: new Date(NOW.getTime() + 60_000),
    });
    expect(logs.filter((entry) => entry.event === "due_match_poll_observe_failed")).toEqual([
      expect.objectContaining({
        level: "warn",
        event: "due_match_poll_observe_failed",
        error_code: "PROVIDER_HTTP_503",
        failure_origin: "source_cooldown",
      }),
    ]);

    const realLogs: Array<Record<string, unknown>> = [];
    const realObserver = createDueMatchObserver({
      repo,
      client: {
        getFixtures: async () => {
          throw new ProviderHttpError(503, "real upstream 503");
        },
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: NOW,
      log: (entry) => realLogs.push(entry),
    });
    await expect(realObserver(m1)).resolves.toEqual({ primary_failure: "http_error" });
    await expect(realObserver(m2)).resolves.toEqual({ primary_failure: "http_error" });
    expect(realLogs.filter((entry) => entry.event === "due_match_poll_observe_failed")).toHaveLength(2);
    expect(realLogs.every((entry) => entry.level === undefined)).toBe(true);
  });

  it("16.6 allow-list: rethrows plain Error, unknown ProviderError, and TypeError; treats known network codes as transient", async () => {
    const { ProviderError } = await import("../provider/http.js");
    const repo = new InMemoryRepository();
    const m = makeMatch("m-allowlist");

    for (const err of [
      new Error("unexpected plain error"),
      new ProviderError("PROVIDER_WEIRD", "unknown provider error"),
      new TypeError("cannot read property of undefined"),
    ]) {
      const obs = createDueMatchObserver({
        repo,
        client: { getFixtures: async () => { throw err; }, getPrimaryResultSource: () => "bsd" },
        serverNow: NOW,
      });
      await expect(obs(m)).rejects.toBe(err);
    }

    const netErr = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    const netObs = createDueMatchObserver({
      repo,
      client: { getFixtures: async () => { throw netErr; }, getPrimaryResultSource: () => "bsd" },
      serverNow: NOW,
    });
    await expect(netObs(m)).resolves.toMatchObject({ primary_failure: "http_error" });
  });

  it("17.1 does not treat explicit external_abort AbortError as transient retryable http_error", async () => {
    const repo = new InMemoryRepository();
    const m = makeMatch("m-ext-abort");
    const extAbortErr = Object.assign(new DOMException("aborted by caller", "AbortError"), {
      abortSource: "external_abort",
    });
    const obs = createDueMatchObserver({
      repo,
      client: { getFixtures: async () => { throw extAbortErr; }, getPrimaryResultSource: () => "bsd" },
      serverNow: NOW,
    });
    await expect(obs(m)).rejects.toBe(extAbortErr);

    const originAbortErr = Object.assign(new DOMException("aborted by caller", "AbortError"), {
      failureOrigin: "external_abort",
    });
    const obs2 = createDueMatchObserver({
      repo,
      client: { getFixtures: async () => { throw originAbortErr; }, getPrimaryResultSource: () => "bsd" },
      serverNow: NOW,
    });
    await expect(obs2(m)).rejects.toBe(originAbortErr);

    const timeoutErr = new DOMException("timed out", "TimeoutError");
    const obs3 = createDueMatchObserver({
      repo,
      client: { getFixtures: async () => { throw timeoutErr; }, getPrimaryResultSource: () => "bsd" },
      serverNow: NOW,
    });
    await expect(obs3(m)).resolves.toMatchObject({ primary_failure: "http_error" });
  });
});
