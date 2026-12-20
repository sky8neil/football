import { describe, expect, it } from "vitest";
import { LeagueId, MatchStatus, Provider, SettlementStatus } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { ProviderRole, ProviderSource, ProviderSourceId, ProviderSourcesConfig } from "../provider/sources.js";
import { auditUpcomingMatchTeamMappings } from "./team-mapping-audit.js";

const NOW = new Date("2026-12-06T00:00:00.000Z");
const HOME_TEAM_ID = "00000000-0000-4000-8000-000000000501";
const AWAY_TEAM_ID = "00000000-0000-4000-8000-000000000502";

function makeSource(
  sourceId: ProviderSourceId,
  provider: Provider,
  role: ProviderRole,
  leagueId = "premier_league",
): ProviderSource {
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
      league_id: leagueId as ProviderSource["leagues"][number]["league_id"],
      source_league_ref: "1",
      season_ref: "2026",
      roles: {
        schedule: role,
        kickoff: "disabled",
        live: "disabled",
        result: "disabled",
        reconcile: "disabled",
      },
    }],
  };
}

function makeSources(sources: ProviderSource[]): ProviderSourcesConfig {
  return {
    sources,
    sync_profile: "prod",
    sync_leagues: new Set(["premier_league"]),
  };
}

function makeMatch(overrides: Partial<Match> = {}): Match {
  const matchId = overrides.match_id ?? "00000000-0000-4000-8000-000000000601";
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: overrides.canonical_match_id ?? matchId,
    superseded_by: null,
    league_id: LeagueId.PremierLeague,
    season_id: "2026_2027",
    round_id: "15",
    home_team_id: HOME_TEAM_ID,
    away_team_id: AWAY_TEAM_ID,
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

async function seedMappings(repo: InMemoryRepository, providers: Provider[]): Promise<void> {
  for (const provider of providers) {
    await repo.teamProviderMappings.insert({
      schema_version: 1,
      team_id: HOME_TEAM_ID,
      provider,
      provider_team_id: `home-${provider}`,
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: 1,
      team_id: AWAY_TEAM_ID,
      provider,
      provider_team_id: `away-${provider}`,
      created_at: NOW,
      updated_at: NOW,
    });
  }
}

describe("auditUpcomingMatchTeamMappings", () => {
  it("48 小时内英超缺少 5d 客队映射时精准报出 source_id 与 team_id", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch());
    await seedMappings(repo, [Provider.Bsd]);
    await repo.teamProviderMappings.insert({
      schema_version: 1,
      team_id: HOME_TEAM_ID,
      provider: Provider.FiveDollar,
      provider_team_id: "home-5d",
      created_at: NOW,
      updated_at: NOW,
    });
    const logs: Array<Record<string, unknown>> = [];
    const config = makeSources([
      makeSource("bsd", Provider.Bsd, "primary"),
      makeSource("5d", Provider.FiveDollar, "primary"),
    ]);

    const result = await auditUpcomingMatchTeamMappings({
      repo,
      sourcesConfig: config,
      serverNow: NOW,
      log: (entry) => logs.push(entry),
    });

    expect(result.missing_match_count).toBe(1);
    expect(result.items[0]).toMatchObject({
      match_id: "00000000-0000-4000-8000-000000000601",
      league_id: "premier_league",
      kickoff_at: "2026-12-06T12:00:00.000Z",
      missing_sources: [{
        source_id: "5d",
        provider: "5dollar",
        missing_team_ids: [AWAY_TEAM_ID],
      }],
    });
    expect(logs).toEqual([
      expect.objectContaining({
        event: "upcoming_match_team_mapping_missing",
        severity: "warn",
        window_hours: 48,
        missing_match_count: 1,
      }),
    ]);
  });

  it("映射齐全时返回 0 条且不输出告警", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch());
    await seedMappings(repo, [Provider.Bsd, Provider.FiveDollar]);
    const logs: Array<Record<string, unknown>> = [];
    const config = makeSources([
      makeSource("bsd", Provider.Bsd, "primary"),
      makeSource("5d", Provider.FiveDollar, "primary"),
    ]);

    const result = await auditUpcomingMatchTeamMappings({
      repo,
      sourcesConfig: config,
      serverNow: NOW,
      log: (entry) => logs.push(entry),
    });

    expect(result).toMatchObject({ window_hours: 48, missing_match_count: 0, items: [] });
    expect(logs).toEqual([]);
  });

  it("未来窗口内被标记 Postponed 的比赛同样纳入巡检", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch({ match_status: MatchStatus.Postponed }));
    const config = makeSources([makeSource("5d", Provider.FiveDollar, "primary")]);

    const result = await auditUpcomingMatchTeamMappings({
      repo,
      sourcesConfig: config,
      serverNow: NOW,
    });

    expect(result.missing_match_count).toBe(1);
    expect(result.items[0]?.missing_sources[0]).toMatchObject({ source_id: "5d" });
  });

  it("超过 48 小时、已完赛或被取代的比赛不计入巡检", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch({
      match_id: "00000000-0000-4000-8000-000000000602",
      kickoff_at: new Date("2026-12-09T12:00:00.000Z"),
    }));
    await repo.matches.insert(makeMatch({
      match_id: "00000000-0000-4000-8000-000000000603",
      match_status: MatchStatus.Finished,
    }));
    const supersededId = "00000000-0000-4000-8000-000000000604";
    const replacementId = "00000000-0000-4000-8000-000000000699";
    const canonicalId = "00000000-0000-4000-8000-000000000690";
    await repo.matches.insert(makeMatch({
      match_id: supersededId,
      canonical_match_id: canonicalId,
    }));
    await repo.matches.insert(makeMatch({
      match_id: replacementId,
      canonical_match_id: canonicalId,
      kickoff_at: new Date("2026-12-20T12:00:00.000Z"),
    }));
    const superseded = await repo.matches.findById(supersededId);
    await repo.matches.update({ ...superseded!, superseded_by: replacementId });
    const config = makeSources([makeSource("5d", Provider.FiveDollar, "primary")]);

    const result = await auditUpcomingMatchTeamMappings({
      repo,
      sourcesConfig: config,
      serverNow: NOW,
    });

    expect(result.missing_match_count).toBe(0);
    expect(result.items).toEqual([]);
  });

  it("忽略 disabled / archive_only 源", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch());
    await seedMappings(repo, [Provider.Bsd]);
    const config = makeSources([
      makeSource("bsd", Provider.Bsd, "primary"),
      makeSource("5d", Provider.FiveDollar, "disabled"),
      makeSource("of", Provider.OpenFoot, "archive_only"),
    ]);

    const result = await auditUpcomingMatchTeamMappings({
      repo,
      sourcesConfig: config,
      serverNow: NOW,
    });

    expect(result.missing_match_count).toBe(0);
  });
});
