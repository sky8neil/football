import { describe, expect, it, vi } from "vitest";
import { MatchStatus, Provider, SCHEMA_VERSION, SettlementStatus, SyncJobType } from "../domain/enums.js";
import type { Match, MatchProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { createSecondaryScoreObserver } from "./secondary-score-observer.js";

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

function mapping(
  matchId: string,
  providerMatchId: string,
  provider: MatchProviderMapping["provider"] = "5dollar",
): MatchProviderMapping {
  return {
    match_id: matchId,
    provider,
    provider_match_id: providerMatchId,
  } as MatchProviderMapping;
}

function fiveDollarFixture(id: number, home: number, away: number): ApiFootballFixture {
  const fixture = makeApiFixture({
    fixtureId: id,
    statusShort: "FT",
    fulltimeHome: home,
    fulltimeAway: away,
    leagueId: 4160026622,
  });
  fixture.provider = "5dollar";
  return fixture;
}

describe("createSecondaryScoreObserver", () => {
  it("有 secondary 源且 fixture 命中时返回该源比分、provider 和原始对象", async () => {
    const fixture = fiveDollarFixture(2200001, 4, 3);
    const getFixturesFromSource = vi.fn(async () => [fixture]);
    const observe = createSecondaryScoreObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "2200001")] } },
      client: {
        getFixturesFromSource,
        getResultComparisonSources: () => [
          { sourceId: "of", role: "fallback" },
          { sourceId: "5d", role: "secondary" },
        ],
      },
      serverNow: NOW,
    });

    const observation = await observe(makeMatch("m1"));

    expect(observation).toEqual({
      provider: "5dollar",
      regular_home_score: 4,
      regular_away_score: 3,
      match_status: "finished",
      raw: fixture,
    });
    expect(observation?.raw).toBe(fixture);
    expect(getFixturesFromSource).toHaveBeenCalledTimes(1);
    expect(getFixturesFromSource).toHaveBeenCalledWith("5d", {
      leagueId: "39",
      leagueKey: "premier_league",
      season: "2026",
      seasonId: "2026_2027",
      dateFrom: "2026-08-07",
      dateTo: "2026-08-09",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: NOW,
    });
  });

  it("只有 fallback 源时用第一个 fallback", async () => {
    const fixture = fiveDollarFixture(2200002, 1, 1);
    const getFixturesFromSource = vi.fn(async () => [fixture]);
    const observe = createSecondaryScoreObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "2200002")] } },
      client: {
        getFixturesFromSource,
        getResultComparisonSources: () => [
          { sourceId: "of", role: "fallback" },
          { sourceId: "sp", role: "fallback" },
        ],
      },
      serverNow: NOW,
    });

    await expect(observe(makeMatch("m1"))).resolves.toMatchObject({
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 1,
      raw: fixture,
    });
    expect(getFixturesFromSource).toHaveBeenCalledTimes(1);
    expect(getFixturesFromSource).toHaveBeenCalledWith("of", expect.objectContaining({
      leagueId: "39",
      jobType: SyncJobType.PostFinishVerify,
    }));
  });

  it("没有可选源时返回 null", async () => {
    const log = vi.fn();
    const getFixturesFromSource = vi.fn(async () => []);
    const observe = createSecondaryScoreObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "2200001")] } },
      client: {
        getFixturesFromSource,
        getResultComparisonSources: () => [],
      },
      serverNow: NOW,
      log,
    });

    await expect(observe(makeMatch("m1"))).resolves.toBeNull();
    expect(getFixturesFromSource).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith({
      event: "secondary_source_unavailable",
      match_id: "m1",
      reason: "no_source",
    });
  });

  it("请求抛错时返回 null 且不抛，并写 secondary_source_unavailable", async () => {
    const log = vi.fn();
    const observe = createSecondaryScoreObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "2200001")] } },
      client: {
        getFixturesFromSource: async () => {
          throw new Error("down");
        },
        getResultComparisonSources: () => [{ sourceId: "5d", role: "secondary" }],
      },
      serverNow: NOW,
      log,
    });

    await expect(observe(makeMatch("m1"))).resolves.toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: "secondary_source_unavailable",
      match_id: "m1",
      source_id: "5d",
      reason: "request_failed",
    });
  });

  it("同联赛同一天两次调用只发一次请求", async () => {
    const getFixturesFromSource = vi.fn(async () => [
      fiveDollarFixture(1, 1, 0),
      fiveDollarFixture(2, 0, 0),
    ]);
    const observe = createSecondaryScoreObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async (matchId: string) => [mapping(matchId, matchId === "m1" ? "1" : "2")],
        },
      },
      client: {
        getFixturesFromSource,
        getResultComparisonSources: () => [{ sourceId: "5d", role: "secondary" }],
      },
      serverNow: NOW,
    });

    const first = await observe(makeMatch("m1", new Date("2026-08-08T12:00:00.000Z")));
    const second = await observe(makeMatch("m2", new Date("2026-08-08T20:00:00.000Z")));

    expect(first).toMatchObject({ regular_home_score: 1, regular_away_score: 0 });
    expect(second).toMatchObject({ regular_home_score: 0, regular_away_score: 0 });
    expect(getFixturesFromSource).toHaveBeenCalledTimes(1);
  });

  it("五大联赛由 bsd 兜底冻结时，excludeProvider=bsd 反向比对主源 5d 且按 sourceId 分隔缓存 (CR-V03-09)", async () => {
    const bsdFixture: ApiFootballFixture = {
      ...makeApiFixture({ fixtureId: 1001, statusShort: "FT", fulltimeHome: 1, fulltimeAway: 0 }),
      provider: "bsd",
      league: { id: "1", season: "2026", round: "01" },
    };
    const fiveDFixture = fiveDollarFixture(2002, 2, 0);
    const getFixturesFromSource = vi.fn(async (sourceId: string) => (
      sourceId === "bsd" ? [bsdFixture] : [fiveDFixture]
    ));
    const observe = createSecondaryScoreObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async (matchId: string) => (
            matchId === "m-primary"
              ? [mapping("m-primary", "1001", "bsd")]
              : [mapping("m-fallback", "2002", "5dollar")]
          ),
        },
      },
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

    const normalSecondary = await observe(makeMatch("m-primary"), { excludeProvider: "5dollar" });
    const reversePrimary = await observe(makeMatch("m-fallback"), { excludeProvider: "bsd" });

    expect(normalSecondary).toMatchObject({ provider: "bsd", regular_home_score: 1, regular_away_score: 0 });
    expect(reversePrimary).toMatchObject({ provider: "5dollar", regular_home_score: 2, regular_away_score: 0 });
    expect(getFixturesFromSource.mock.calls.map(([sourceId]) => sourceId)).toEqual(["bsd", "5d"]);
  });

  it("缺少副源 match_provider_mappings 时通过 team_provider_mappings + kickoff 回退匹配并回写映射 (CR-V03-07)", async () => {
    const repo = new InMemoryRepository();
    const match: Match = {
      schema_version: SCHEMA_VERSION,
      match_id: "00000000-0000-4000-8000-000000000951",
      canonical_match_id: "00000000-0000-4000-8000-000000000951",
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000961",
      away_team_id: "00000000-0000-4000-8000-000000000962",
      kickoff_at: KICKOFF,
      kickoff_confirmed: true,
      prediction_deadline_at: KICKOFF,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      result_version: 1,
      settled_result_version: 0,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: NOW,
      settled_at: null,
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matches.insert(match);
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: match.match_id,
      provider: Provider.FiveDollar,
      provider_match_id: "5d-only",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.home_team_id,
      provider: Provider.Bsd,
      provider_team_id: "bsd-h-1",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.away_team_id,
      provider: Provider.Bsd,
      provider_team_id: "bsd-a-1",
      created_at: NOW,
      updated_at: NOW,
    });

    const bsdFixture: ApiFootballFixture = {
      ...makeApiFixture({
        fixtureId: 330001,
        statusShort: "FT",
        fulltimeHome: 2,
        fulltimeAway: 1,
        date: KICKOFF.toISOString(),
        timestamp: Math.floor(KICKOFF.getTime() / 1000),
      }),
      provider: "bsd",
      league: { id: "1", season: "2026", round: "01" },
      teams: { home: { id: "bsd-h-1", name: "H" }, away: { id: "bsd-a-1", name: "A" } },
    };

    const observe = createSecondaryScoreObserver({
      repo,
      client: {
        getFixturesFromSource: async () => [bsdFixture],
        getResultComparisonSources: () => [{ sourceId: "bsd", role: "secondary" }],
      },
      serverNow: NOW,
    });

    const obs = await observe(match, { excludeProvider: "5dollar" });

    expect(obs).toMatchObject({
      provider: "bsd",
      regular_home_score: 2,
      regular_away_score: 1,
      match_status: "finished",
      raw: bsdFixture,
    });
    expect(await repo.matchProviderMappings.findByMatchId(match.match_id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "bsd", provider_match_id: "330001" }),
      ]),
    );
  });
});
