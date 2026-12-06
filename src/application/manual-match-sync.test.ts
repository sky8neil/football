import { describe, expect, it, vi } from "vitest";
import { MatchStatus, Provider, SCHEMA_VERSION, SettlementStatus } from "../domain/enums.js";
import type { Match, Team, TeamProviderMapping, MatchProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import { createImmediateMatchSync } from "./manual-match-sync.js";

const NOW = new Date("2026-12-03T23:00:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000050";

function makeTeam(teamId: string): Team {
  return {
    schema_version: SCHEMA_VERSION,
    team_id: teamId,
    league_id: "premier_league",
    name: `Team ${teamId}`,
    name_zh: null,
    logo_url: null,
    short_name: null,
    primary_color: null,
    secondary_color: null,
    status: "active",
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    schema_version: SCHEMA_VERSION,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "14",
    home_team_id: "00000000-0000-4000-8000-000000000051",
    away_team_id: "00000000-0000-4000-8000-000000000052",
    kickoff_at: new Date("2026-12-03T23:30:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-12-03T23:20:00.000Z"),
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: MatchStatus.Postponed,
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
    ...overrides,
  };
}

async function seed(match: Match, bsdMatchId?: string): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  const home = makeTeam(match.home_team_id);
  const away = makeTeam(match.away_team_id);
  await repo.teams.insert(home);
  await repo.teams.insert(away);
  await repo.matches.insert(match);
  for (const [teamId, providerTeamId] of [
    [match.home_team_id, "40"],
    [match.away_team_id, "41"],
  ] as const) {
    const mapping: TeamProviderMapping = {
      schema_version: SCHEMA_VERSION,
      team_id: teamId,
      provider: Provider.ApiFootball,
      provider_team_id: providerTeamId,
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.teamProviderMappings.insert(mapping);
  }
  const matchMapping: MatchProviderMapping = {
    schema_version: SCHEMA_VERSION,
    match_id: match.match_id,
    provider: Provider.ApiFootball,
    provider_match_id: "1100050",
    created_at: NOW,
    updated_at: NOW,
  };
  await repo.matchProviderMappings.insert(matchMapping);
  if (bsdMatchId !== undefined) {
    const bsdMapping: MatchProviderMapping = {
      schema_version: SCHEMA_VERSION,
      match_id: match.match_id,
      provider: Provider.Bsd,
      provider_match_id: bsdMatchId,
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.matchProviderMappings.insert(bsdMapping);
  }
  return repo;
}

function liveFixture(overrides: Parameters<typeof makeApiFixture>[0] = {}) {
  return makeApiFixture({
    statusShort: "1H",
    date: "2026-12-04T01:00:00.000Z",
    timestamp: Date.parse("2026-12-04T01:00:00.000Z") / 1000,
    ...overrides,
  });
}

describe("createImmediateMatchSync", () => {
  it("用赛程权威源与当天 1 天窗口，并接管 postponed → live", async () => {
    const repo = await seed(makeMatch());
    const getFixtures = vi.fn(async () => [
      makeApiFixture({
        fixtureId: 1100050,
        statusShort: "1H",
        date: "2026-12-04T01:00:00.000Z",
        timestamp: Date.parse("2026-12-04T01:00:00.000Z") / 1000,
      }),
    ]);
    const sync = createImmediateMatchSync({ repo, client: { getFixtures } });

    const result = await sync(MATCH_ID, NOW);

    expect(getFixtures).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: "future_schedule",
        dateFrom: "2026-12-03",
        dateTo: "2026-12-03",
        disableTransientRetry: true,
      }),
    );
    expect(result.status).toBe("applied");
    expect(result.observed_match_status).toBe(MatchStatus.Live);
    const persisted = await repo.matches.findById(MATCH_ID);
    expect(persisted?.match_status).toBe(MatchStatus.Live);
    expect(persisted?.prediction_closed_at).not.toBeNull();
  });

  it("已绑定 BSD 外部 ID 时优先单场直查，不再请求列表且禁用瞬时重试", async () => {
    const repo = await seed(makeMatch(), "1100050");
    const getFixtureBySourceId = vi.fn(async () => ({
      ...liveFixture({ fixtureId: 1100050, leagueId: 1 }),
      provider: "bsd" as const,
    }));
    const getFixtures = vi.fn(async () => []);
    const sync = createImmediateMatchSync({ repo, client: { getFixtures, getFixtureBySourceId } });

    const result = await sync(MATCH_ID, NOW);

    expect(getFixtureBySourceId).toHaveBeenCalledWith(
      "bsd",
      "1100050",
      "premier_league",
      "2026_2027",
      NOW,
      { disableTransientRetry: true },
    );
    expect(getFixtures).not.toHaveBeenCalled();
    expect(result.status).toBe("applied");
    expect(result.observed_match_status).toBe(MatchStatus.Live);
  });

  it("单场直查返回 null 时回退当天 1 天列表", async () => {
    const repo = await seed(makeMatch(), "1100050");
    const getFixtureBySourceId = vi.fn(async () => null);
    const getFixtures = vi.fn(async () => [
      makeApiFixture({
        fixtureId: 1100050,
        statusShort: "1H",
        date: "2026-12-04T01:00:00.000Z",
        timestamp: Date.parse("2026-12-04T01:00:00.000Z") / 1000,
      }),
    ]);
    const sync = createImmediateMatchSync({ repo, client: { getFixtures, getFixtureBySourceId } });

    await sync(MATCH_ID, NOW);

    expect(getFixtures).toHaveBeenCalledTimes(1);
    expect(getFixtures).toHaveBeenCalledWith(
      expect.objectContaining({
        dateFrom: "2026-12-03",
        dateTo: "2026-12-03",
        disableTransientRetry: true,
      }),
    );
  });

  it("当天 1 天列表未命中时回退 ±1 天窗口", async () => {
    const repo = await seed(makeMatch());
    const fixture = makeApiFixture({
      fixtureId: 1100050,
      statusShort: "1H",
      date: "2026-12-04T01:00:00.000Z",
      timestamp: Date.parse("2026-12-04T01:00:00.000Z") / 1000,
    });
    const getFixtures = vi.fn(async (query: { dateFrom?: string }) =>
      query.dateFrom === "2026-12-03" ? [] : [fixture]);
    const sync = createImmediateMatchSync({ repo, client: { getFixtures } });

    const result = await sync(MATCH_ID, NOW);

    expect(getFixtures).toHaveBeenCalledTimes(2);
    expect(getFixtures).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dateFrom: "2026-12-02",
        dateTo: "2026-12-04",
        disableTransientRetry: true,
      }),
    );
    expect(result.status).toBe("applied");
  });

  it("终态 cancelled 场次校准后强制 next_poll_at=null", async () => {
    const repo = await seed(makeMatch({ match_status: MatchStatus.Cancelled }));
    const getFixtures = vi.fn(async () => [
      makeApiFixture({
        fixtureId: 1100050,
        statusShort: "CANC",
        date: "2026-12-03T23:30:00.000Z",
        timestamp: Date.parse("2026-12-03T23:30:00.000Z") / 1000,
        fulltimeHome: null,
        fulltimeAway: null,
      }),
    ]);
    const sync = createImmediateMatchSync({ repo, client: { getFixtures } });

    await sync(MATCH_ID, NOW);

    const persisted = await repo.matches.findById(MATCH_ID);
    expect(persisted?.match_status).toBe(MatchStatus.Cancelled);
    expect(persisted?.next_poll_at).toBeNull();
  });
});
