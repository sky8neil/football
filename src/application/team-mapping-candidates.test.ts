import { beforeEach, describe, expect, it, vi } from "vitest";
import { LeagueId, MatchStatus, Provider, SettlementStatus, TeamStatus } from "../domain/enums.js";
import type { Match, Team } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { ApiFootballTeam } from "../provider/types.js";
import type { ProviderSource, ProviderSourceId, ProviderSourcesConfig } from "../provider/sources.js";
import {
  normalizeTeamName,
  rankTeamNameCandidates,
  resetTeamMappingCandidatesCache,
  scoreTeamNameCandidate,
  suggestTeamMappingCandidates,
} from "./team-mapping-candidates.js";

const NOW = new Date("2026-12-06T00:00:00.000Z");
const COVENTRY_ID = "00000000-0000-4000-8000-000000000701";
const MAN_UTD_ID = "00000000-0000-4000-8000-000000000702";
const MAN_CITY_ID = "00000000-0000-4000-8000-000000000703";

function makeSource(sourceId: ProviderSourceId, provider: Provider): ProviderSource {
  return {
    source_id: sourceId,
    provider: provider as ProviderSource["provider"],
    adapter: "football_data",
    base_url: "https://provider.example.com",
    base_url_source: "default",
    api_key: "key",
    api_keys: [],
    auth: { header: "Authorization", scheme: "raw" },
    max_per_minute: 10,
    daily_cap: 100,
    hourly_cap: null,
    monthly_cap: null,
    day_boundary: "utc",
    pool_strategy: "least_used",
    leagues: [{
      league_id: "premier_league",
      source_league_ref: "1",
      season_ref: "2026",
      roles: {
        schedule: "primary",
        kickoff: "disabled",
        live: "disabled",
        result: "disabled",
        reconcile: "disabled",
      },
    }],
  };
}

function makeSources(): ProviderSourcesConfig {
  return {
    sources: [makeSource("5d", Provider.FiveDollar)],
    sync_profile: "prod",
    sync_leagues: new Set(["premier_league"]),
  };
}

function makeTeam(teamId: string, name: string, nameZh: string | null = null): Team {
  return {
    schema_version: 1,
    team_id: teamId,
    league_id: LeagueId.PremierLeague,
    name,
    name_zh: nameZh,
    logo_url: null,
    short_name: null,
    primary_color: null,
    secondary_color: null,
    status: TeamStatus.Active,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeMatch(overrides: Partial<Match> = {}): Match {
  const matchId = overrides.match_id ?? "00000000-0000-4000-8000-000000000801";
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
    league_id: LeagueId.PremierLeague,
    season_id: "2026_2027",
    round_id: "15",
    home_team_id: COVENTRY_ID,
    away_team_id: MAN_UTD_ID,
    kickoff_at: new Date("2026-12-06T12:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-12-06T11:50:00.000Z"),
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
    ...overrides,
  };
}

const PROVIDER_TEAMS: readonly ApiFootballTeam[] = [
  { team: { id: "119", name: "Coventry" } },
  { team: { id: "57", name: "Man Utd" } },
  { team: { id: "999", name: "Manchester City" } },
];

async function seedRepo(): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  await repo.teams.insert(makeTeam(COVENTRY_ID, "Coventry City FC", "考文垂"));
  await repo.teams.insert(makeTeam(MAN_UTD_ID, "Manchester United FC", "曼联"));
  await repo.teams.insert(makeTeam(MAN_CITY_ID, "Manchester City FC", "曼城"));
  await repo.matches.insert(makeMatch());
  // 999 已绑定到本联赛另一支球队，必须从候选中排除。
  await repo.teamProviderMappings.insert({
    schema_version: 1,
    team_id: MAN_CITY_ID,
    provider: Provider.FiveDollar,
    provider_team_id: "999",
    created_at: NOW,
    updated_at: NOW,
  });
  return repo;
}

describe("team mapping candidates", () => {
  beforeEach(() => {
    resetTeamMappingCandidatesCache();
  });

  it("归一化与缩写打分符合 high/medium/low 分层", () => {
    expect(normalizeTeamName("Coventry City FC")).toBe("coventry city");
    expect(normalizeTeamName("Café  United!!!")).toBe("cafe united");
    expect(scoreTeamNameCandidate("Coventry City FC", "Coventry City FC")).toBe(1);
    expect(scoreTeamNameCandidate("Coventry City FC", "Coventry")).toBeGreaterThanOrEqual(0.7);
    expect(scoreTeamNameCandidate("Manchester United FC", "Man Utd")).toBeGreaterThanOrEqual(0.7);
    expect(scoreTeamNameCandidate("Arsenal", "Chelsea")).toBeLessThan(0.7);
  });

  it("精确/缩写匹配进入推荐并按分数排序，且排除已被占用编号", async () => {
    const repo = await seedRepo();
    const result = await suggestTeamMappingCandidates({
      repo,
      sourcesConfig: makeSources(),
      serverNow: NOW,
      fetchTeams: async () => PROVIDER_TEAMS,
    });

    const coventry = result.items.find((item) => item.team_id === COVENTRY_ID);
    const manUtd = result.items.find((item) => item.team_id === MAN_UTD_ID);
    expect(coventry?.recommended).toMatchObject({
      provider_team_id: "119",
      provider_team_name: "Coventry",
      confidence: "medium",
    });
    expect(manUtd?.recommended).toMatchObject({
      provider_team_id: "57",
      provider_team_name: "Man Utd",
      confidence: "medium",
    });
    expect(result.items.every((item) =>
      item.candidates.every((candidate) => candidate.provider_team_id !== "999"))).toBe(true);
    expect(coventry?.name_zh).toBe("考文垂");
  });

  it("已占用编号先排除再截断 Top5，避免正确候选被前 5 名挤掉", () => {
    const providerTeams: ApiFootballTeam[] = ["1", "2", "3", "4", "5", "6"].map((id) => ({
      team: { id, name: "Coventry City" },
    }));
    const candidates = rankTeamNameCandidates(
      "Coventry City",
      providerTeams,
      new Set(["1", "2", "3", "4", "5"]),
    );

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      provider_team_id: "6",
      provider_team_name: "Coventry City",
      confidence: "high",
    });
  });

  it("没有 teams.findAll 时仍按 provider 排除已占用编号", async () => {
    const base = await seedRepo();
    const repo = {
      matches: base.matches,
      teamProviderMappings: base.teamProviderMappings,
      teams: { findById: base.teams.findById },
    };
    const result = await suggestTeamMappingCandidates({
      repo,
      sourcesConfig: makeSources(),
      serverNow: NOW,
      fetchTeams: async () => PROVIDER_TEAMS,
    });

    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((item) =>
      item.candidates.every((candidate) => candidate.provider_team_id !== "999"))).toBe(true);
  });

  it("24 小时缓存命中不重复调用上游；refresh 在 10 分钟冷却期内继续走缓存", async () => {
    const repo = await seedRepo();
    const fetchTeams = vi.fn(async () => PROVIDER_TEAMS);
    const deps = {
      repo,
      sourcesConfig: makeSources(),
      fetchTeams,
    };

    await suggestTeamMappingCandidates({ ...deps, serverNow: NOW });
    await suggestTeamMappingCandidates({ ...deps, serverNow: new Date(NOW.getTime() + 60_000) });
    expect(fetchTeams).toHaveBeenCalledTimes(1);

    const cooled = await suggestTeamMappingCandidates({
      ...deps,
      serverNow: new Date(NOW.getTime() + 2 * 60_000),
      refresh: true,
    });
    expect(fetchTeams).toHaveBeenCalledTimes(1);
    expect(cooled.cache_cooldown_seconds).toBeGreaterThan(0);

    await suggestTeamMappingCandidates({
      ...deps,
      serverNow: new Date(NOW.getTime() + 11 * 60_000),
      refresh: true,
    });
    expect(fetchTeams).toHaveBeenCalledTimes(2);
  });

  it("单个源拉取失败时该源候选为空并记日志，不影响整体返回", async () => {
    const repo = await seedRepo();
    const logs: Array<Record<string, unknown>> = [];
    const result = await suggestTeamMappingCandidates({
      repo,
      sourcesConfig: makeSources(),
      serverNow: NOW,
      fetchTeams: async () => {
        throw new Error("provider down");
      },
      log: (entry) => logs.push(entry),
    });

    expect(result.items).toHaveLength(2);
    expect(result.items.every((item) => item.candidates.length === 0 && item.recommended === null)).toBe(true);
    expect(logs).toEqual([
      expect.objectContaining({
        event: "team_mapping_candidate_fetch_failed",
        source_id: "5d",
        league_id: "premier_league",
      }),
    ]);
  });
});
