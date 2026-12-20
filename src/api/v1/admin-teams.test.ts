import { describe, expect, it, vi } from "vitest";
import {
  AdminRole,
  AdminStatus,
  LeagueId,
  MatchStatus,
  Provider,
  SettlementStatus,
  TeamStatus,
} from "../../domain/enums.js";
import type { Admin, Match, Team } from "../../domain/types.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import type { ProviderSource, ProviderSourceId, ProviderSourcesConfig } from "../../provider/sources.js";
import type { ApiFootballTeam } from "../../provider/types.js";
import {
  getAdminTeamMappingCandidates,
  validateAdminTeamMappingCandidatesQuery,
} from "./admin-teams.js";
import { AdminTeamsService } from "../../application/admin-teams.js";
import { resetTeamMappingCandidatesCache } from "../../application/team-mapping-candidates.js";

const NOW = new Date("2026-12-06T00:00:00.000Z");
const ADMIN_OPENID = "admin-mapping-candidates-openid";
const ADMIN_ID = "00000000-0000-4000-8000-000000000901";
const TEAM_ID = "00000000-0000-4000-8000-000000000902";
const OPPONENT_ID = "00000000-0000-4000-8000-000000000903";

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

async function seedRepo(): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  const admin: Admin = {
    schema_version: 1,
    admin_id: ADMIN_ID,
    openid: ADMIN_OPENID,
    status: AdminStatus.Active,
    role: AdminRole.Admin,
    created_at: NOW,
    updated_at: NOW,
  };
  await repo.admins.insert(admin);
  const team: Team = {
    schema_version: 1,
    team_id: TEAM_ID,
    league_id: LeagueId.PremierLeague,
    name: "Coventry City FC",
    name_zh: "考文垂",
    logo_url: null,
    short_name: null,
    primary_color: null,
    secondary_color: null,
    status: TeamStatus.Active,
    created_at: NOW,
    updated_at: NOW,
  };
  await repo.teams.insert(team);
  await repo.teams.insert({ ...team, team_id: OPPONENT_ID, name: "Arsenal FC", name_zh: "阿森纳" });
  const match: Match = {
    schema_version: 1,
    match_id: "00000000-0000-4000-8000-000000000904",
    canonical_match_id: "00000000-0000-4000-8000-000000000904",
    superseded_by: null,
    league_id: LeagueId.PremierLeague,
    season_id: "2026_2027",
    round_id: "15",
    home_team_id: TEAM_ID,
    away_team_id: OPPONENT_ID,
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
  };
  await repo.matches.insert(match);
  return repo;
}

const PROVIDER_TEAMS: readonly ApiFootballTeam[] = [
  { team: { id: "119", name: "Coventry" } },
  { team: { id: "57", name: "Arsenal" } },
];

function expectValidationError(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toMatchObject({ code: "VALIDATION_ERROR" });
    return;
  }
  throw new Error("expected validation error");
}

describe("GET /v1/admin/teams/mapping-candidates", () => {
  it("参数校验：league_id/window_hours/refresh 白名单与范围", () => {
    expect(validateAdminTeamMappingCandidatesQuery({})).toEqual({
      league_id: null,
      window_hours: 48,
      refresh: false,
    });
    expect(validateAdminTeamMappingCandidatesQuery({
      league_id: "premier_league",
      window_hours: "72",
      refresh: "true",
    })).toEqual({ league_id: "premier_league", window_hours: 72, refresh: true });

    expectValidationError(() => validateAdminTeamMappingCandidatesQuery({ league_id: "unknown" }));
    expectValidationError(() => validateAdminTeamMappingCandidatesQuery({ window_hours: "0" }));
    expectValidationError(() => validateAdminTeamMappingCandidatesQuery({ window_hours: "337" }));
    expectValidationError(() => validateAdminTeamMappingCandidatesQuery({ window_hours: "abc" }));
    expectValidationError(() => validateAdminTeamMappingCandidatesQuery({ refresh: "yes" }));
    expectValidationError(() => validateAdminTeamMappingCandidatesQuery({ foo: "bar" }));
  });

  it("鉴权失败时拒绝未登录管理员", async () => {
    const repo = await seedRepo();
    await expect(getAdminTeamMappingCandidates(new AdminTeamsService(repo), {
      query: {},
      server_now: NOW,
      request_id: "req-1",
      sources_config: makeSources(),
      fetch_teams: async () => PROVIDER_TEAMS,
    })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("返回文档结构，并在未注入 sources/registry 时降级为空列表 + warning", async () => {
    resetTeamMappingCandidatesCache();
    const repo = await seedRepo();
    const service = new AdminTeamsService(repo);
    const result = await getAdminTeamMappingCandidates(service, {
      trusted_openid: ADMIN_OPENID,
      query: { league_id: "premier_league", window_hours: "48" },
      server_now: NOW,
      request_id: "req-2",
      sources_config: makeSources(),
      fetch_teams: async () => PROVIDER_TEAMS,
    });

    expect(result.status).toBe(200);
    expect(result.body.request_id).toBe("req-2");
    expect(result.body.data.window_hours).toBe(48);
    expect(result.body.data.generated_at).toBe(NOW.toISOString());
    expect(result.body.data.items).toHaveLength(2);
    const coventryItem = result.body.data.items.find((item) => item.team_id === TEAM_ID);
    expect(coventryItem).toMatchObject({
      team_id: TEAM_ID,
      league_id: "premier_league",
      name: "Coventry City FC",
      name_zh: "考文垂",
      upcoming_kickoff_at: "2026-12-06T12:00:00.000Z",
      source_id: "5d",
      provider: "5dollar",
      recommended: {
        provider_team_id: "119",
        provider_team_name: "Coventry",
        confidence: "medium",
      },
    });
    expect(Array.isArray(coventryItem?.candidates)).toBe(true);

    const degraded = await getAdminTeamMappingCandidates(service, {
      trusted_openid: ADMIN_OPENID,
      query: {},
      server_now: NOW,
      request_id: "req-3",
    });
    expect(degraded.status).toBe(200);
    expect(degraded.body.data.items).toEqual([]);
    expect(degraded.body.data.warning).toContain("未注入");

    resetTeamMappingCandidatesCache();
    const noRegistry = await getAdminTeamMappingCandidates(service, {      trusted_openid: ADMIN_OPENID,
      query: {},
      server_now: NOW,
      request_id: "req-3b",
      sources_config: makeSources(),
    });
    expect(noRegistry.body.data.items).toHaveLength(2);
    expect(noRegistry.body.data.items.every((item) => item.candidates.length === 0)).toBe(true);
    expect(noRegistry.body.data.warning).toContain("registry");
  });

  it("refresh=true 时返回缓存冷却秒数", async () => {
    resetTeamMappingCandidatesCache();
    const repo = await seedRepo();
    const fetchTeams = vi.fn(async () => PROVIDER_TEAMS);
    const service = new AdminTeamsService(repo);
    const base = {
      trusted_openid: ADMIN_OPENID,
      query: { refresh: "false" },
      server_now: NOW,
      request_id: "req-4",
      sources_config: makeSources(),
      fetch_teams: fetchTeams,
    };
    await getAdminTeamMappingCandidates(service, base);
    const refreshed = await getAdminTeamMappingCandidates(service, {
      ...base,
      query: { refresh: "true" },
      server_now: new Date(NOW.getTime() + 60_000),
      request_id: "req-5",
    });

    expect(fetchTeams).toHaveBeenCalledTimes(1);
    expect(refreshed.body.data.cache_cooldown_seconds).toBeGreaterThan(0);
  });
});
