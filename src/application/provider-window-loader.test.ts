import { describe, expect, it, vi } from "vitest";
import { newUuid } from "../domain/ids.js";
import { SUPPORTED_LEAGUES } from "../domain/config.js";
import { AnomalyStatus, AnomalyType, MatchStatus, Provider, SettlementStatus, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import { loadActiveWindowFixtures, loadPostFinishBatches } from "./provider-window-loader.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { SettlementOrchestrationService } from "./settlement-orchestration-service.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import { ProviderResultSyncService } from "./provider-result-sync.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import type { ApiFootballFixture, ScoreDiagnosticReason } from "../provider/types.js";

const NOW = new Date("2026-10-11T12:00:00.000Z");

function mappedMatch(leagueId: string, kickoffAt: Date, overrides: Partial<Match> = {}): Match {
  return {
    league_id: leagueId,
    season_id: leagueId === "chinese_super_league" ? "2026" : "2026_2027",
    match_id: "match-id",
    kickoff_at: kickoffAt,
    match_status: MatchStatus.Scheduled,
    settlement_status: SettlementStatus.Pending,
    finish_detected_at: null,
    ...overrides,
  } as Match;
}

function repository(match: Match | null, provider: Provider, providerMatchId: string): AppRepository {
  const matchId = "match-id";
  return {
    matches: { findActiveWindow: async () => (match ? [match] : []) },
    matchProviderMappings: {
      findByMatchId: async () => match ? [{ match_id: matchId, provider, provider_match_id: providerMatchId }] : [],
      findByProviderAndExternalId: async () => match ? { match_id: matchId } : null,
    },
  } as unknown as AppRepository;
}

describe("loadActiveWindowFixtures", () => {
  it("同一联赛的不同赛季分别请求各自的目标季", async () => {
    const matches = [
      mappedMatch("premier_league", NOW, { match_id: "old", season_id: "2025_2026" }),
      mappedMatch("premier_league", NOW, { match_id: "new", season_id: "2026_2027" }),
    ];
    const repo = { matches: { findActiveWindow: async () => matches }, matchProviderMappings: {} } as unknown as AppRepository;
    const client = { getFixtures: vi.fn(async (_query: ApiFootballFixturesQuery) => []) };
    await loadActiveWindowFixtures(repo, client, SyncJobType.LiveMatch, NOW);
    expect(client.getFixtures.mock.calls.map(([query]) => query)).toEqual([
      expect.objectContaining({ season: "2025", seasonId: "2025_2026" }),
      expect.objectContaining({ season: "2026", seasonId: "2026_2027" }),
    ]);
  });
  it("makes zero provider calls when the local league has no active match", async () => {
    const client = { getFixtures: vi.fn(async () => []) };
    const repo = repository(null, Provider.FootballData, "fd-1");
    await expect(loadActiveWindowFixtures(repo, client, SyncJobType.LiveMatch, NOW)).resolves.toEqual([]);
    expect(client.getFixtures).not.toHaveBeenCalled();
  });

  it("不再整赛季读取，改为 findActiveWindow", async () => {
    const localMatch = mappedMatch("premier_league", new Date(NOW.getTime() - 60 * 60_000));
    const findBySeason = vi.fn(async () => [localMatch]);
    const findActiveWindow = vi.fn(async () => [localMatch]);
    const repo = {
      matches: { findBySeason, findActiveWindow },
      matchProviderMappings: {
        findByMatchId: async () => [{ match_id: "match-id", provider: Provider.FootballData, provider_match_id: "external-1" }],
        findByProviderAndExternalId: async () => ({ match_id: "match-id" }),
      },
    } as unknown as AppRepository;
    const client = { getFixtures: vi.fn(async () => [{ fixture: { id: "external-1" } } as any]) };

    await loadActiveWindowFixtures(repo, client, SyncJobType.LiveMatch, NOW);

    expect(findBySeason).toHaveBeenCalledTimes(0);
    expect(findActiveWindow).toHaveBeenCalledTimes(1);
    expect(findActiveWindow).toHaveBeenCalledWith({
      jobType: SyncJobType.LiveMatch,
      now: NOW,
      limit: 500,
    });
  });

  it.each([
    ["premier_league", Provider.FootballData, SUPPORTED_LEAGUES[0]!.api_football_league_id],
    ["chinese_super_league", Provider.Bsd, SUPPORTED_LEAGUES[5]!.api_football_league_id],
  ] as const)("batches one date range request for %s", async (leagueId, provider, requestLeagueId) => {
    const localMatch = mappedMatch(leagueId, new Date(NOW.getTime() - 60 * 60_000));
    const repo = repository(localMatch, provider, "external-1");
    const fixture = { fixture: { id: "external-1" } } as any;
    const client = { getFixtures: vi.fn(async () => [fixture]) };

    await expect(loadActiveWindowFixtures(repo, client, SyncJobType.LiveMatch, NOW)).resolves.toEqual([
      { fixture, payload: { fixture }, seasonId: leagueId === "chinese_super_league" ? "2026" : "2026_2027" },
    ]);
    expect(client.getFixtures).toHaveBeenCalledTimes(1);
    expect(client.getFixtures).toHaveBeenCalledWith(expect.objectContaining({
      leagueId: requestLeagueId,
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.LiveMatch,
      serverNow: NOW,
    }));
  });

  it("computes fixture date ranges independently for each league", async () => {
    const historicalKickoff = new Date(NOW.getTime() - 90 * 24 * 60 * 60_000);
    const leagueAMatch = mappedMatch("premier_league", historicalKickoff, { match_id: "league-a" });
    const leagueBMatch = mappedMatch("la_liga", new Date(NOW.getTime() - 60 * 60_000), { match_id: "league-b-first" });
    const leagueBNextMatch = mappedMatch("la_liga", new Date(NOW.getTime() + 30 * 60 * 60_000), { match_id: "league-b-last" });
    const repo = {
      matches: { findActiveWindow: async () => [leagueAMatch, leagueBNextMatch, leagueBMatch] },
      matchProviderMappings: { findByProviderAndExternalId: async () => null },
    } as unknown as AppRepository;
    const requests: ApiFootballFixturesQuery[] = [];
    const client = {
      getFixtures: vi.fn(async (query: ApiFootballFixturesQuery) => {
        requests.push(query);
        return [];
      }),
    };

    await loadActiveWindowFixtures(repo, client, SyncJobType.LiveMatch, NOW);

    const requestA = requests.find((query) => query.leagueId === SUPPORTED_LEAGUES[0]!.api_football_league_id);
    const requestB = requests.find((query) => query.leagueId === SUPPORTED_LEAGUES[1]!.api_football_league_id);
    expect(requestA?.dateFrom).toBe(historicalKickoff.toISOString().slice(0, 10));
    expect(requestA?.dateTo).toBe(historicalKickoff.toISOString().slice(0, 10));
    expect(requestB?.dateFrom).toBe(leagueBMatch.kickoff_at.toISOString().slice(0, 10));
    expect(requestB?.dateTo).toBe(leagueBNextMatch.kickoff_at.toISOString().slice(0, 10));
  });

  it("requests fixture ranges for post-finish days and their next days", async () => {
    const requests: ApiFootballFixturesQuery[] = [];
    const repo = {
      matches: { findActiveWindow: async () => [mappedMatch("premier_league", new Date("2026-10-10T23:30:00.000Z"))] },
      matchProviderMappings: { findByProviderAndExternalId: async () => null },
    } as unknown as AppRepository;
    await loadActiveWindowFixtures(repo, {
      getFixtures: async (query) => { requests.push(query); return []; },
    }, SyncJobType.PostFinishVerify, NOW);

    expect(requests[0]?.dateFrom).toBe("2026-10-10");
    expect(requests[0]?.dateTo).toBe("2026-10-10");
    expect(requests[0]).not.toHaveProperty("secondaryDates");
  });

  it("单联赛异常时按联赛隔离，保留健康联赛数据并仅在全败时上抛 (A-S3-05)", async () => {
    const matches = [
      mappedMatch("premier_league", new Date(NOW.getTime() - 60_000), { match_id: "m-pl" }),
      mappedMatch("la_liga", new Date(NOW.getTime() - 60_000), { match_id: "m-pd" }),
    ];
    const mappings: Record<string, string> = { "ext-pl": "m-pl", "ext-pd": "m-pd" };
    const repo = {
      matches: { findActiveWindow: async () => matches },
      matchProviderMappings: {
        findByProviderAndExternalId: async (_provider: Provider, extId: string) =>
          mappings[extId] ? { match_id: mappings[extId]! } : null,
      },
    } as unknown as AppRepository;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const items = await loadActiveWindowFixtures(repo, {
        getFixtures: async (query) => {
          if (query.leagueId === "140") throw new Error("la liga timeout");
          return [{ fixture: { id: "ext-pl" } } as any];
        },
      }, SyncJobType.LiveMatch, NOW);
      expect(items.map((item) => item.fixture.fixture.id)).toEqual(["ext-pl"]);

      await expect(loadActiveWindowFixtures(repo, {
        getFixtures: async () => { throw new Error("all down"); },
      }, SyncJobType.LiveMatch, NOW)).rejects.toThrow("all down");
    } finally {
      warn.mockRestore();
    }
  });

  it("fixturesToItems 对命中 M_old 的已有映射经 resolveEffectiveMatchesByIds 解析到有效 M_new (A-S3-04)", async () => {
    const oldMatch = mappedMatch("premier_league", NOW, { match_id: "m-old", superseded_by: "m-new" } as Partial<Match>);
    const newMatch = mappedMatch("premier_league", NOW, { match_id: "m-new", superseded_by: null } as Partial<Match>);
    const byId = new Map([["m-old", oldMatch], ["m-new", newMatch]]);
    const repo = {
      matches: {
        findActiveWindow: async () => [newMatch],
        findById: async (id: string) => byId.get(id) ?? null,
      },
      matchProviderMappings: {
        findByProviderAndExternalId: async (_provider: Provider, extId: string) =>
          extId === "of-old" ? { match_id: "m-old" } : null,
      },
    } as unknown as AppRepository;
    const ofFixture = { fixture: { id: "of-old" }, provider: Provider.OpenFoot } as any;
    const items = await loadActiveWindowFixtures(repo, {
      getFixtures: async () => [ofFixture],
    }, SyncJobType.PostFinishVerify, NOW);
    expect(items).toHaveLength(1);
    expect(items[0]?.fixture.fixture.id).toBe("of-old");
  });

  it("T3/A07 A08 defers bad matches for 15m after 2nd identical failure, keeps healthy match running, passes same-day opportunistic valid score, resets on reason change, and returns cleanly when all deferred", async () => {
    const t0 = new Date("2026-12-19T01:38:00.000Z");
    const t1 = new Date("2026-12-19T01:42:00.000Z");
    const t2 = new Date("2026-12-19T01:46:00.000Z");
    const tAfterCooldown = new Date("2026-12-19T01:57:00.000Z");
    const repo = new InMemoryRepository();
    const homeTeam = { schema_version: 1, team_id: newUuid(), league_id: "fa_cup" as const, name: "H", short_name: null, primary_color: null, secondary_color: null, status: "active" as const, created_at: t0, updated_at: t0 };
    const awayTeam = { schema_version: 1, team_id: newUuid(), league_id: "fa_cup" as const, name: "A", short_name: null, primary_color: null, secondary_color: null, status: "active" as const, created_at: t0, updated_at: t0 };
    await repo.teams.insert(homeTeam);
    await repo.teams.insert(awayTeam);

    const makeMatch = (id: string, kickoff: Date): Match => ({
      schema_version: 1,
      match_id: id,
      canonical_match_id: id,
      superseded_by: null,
      league_id: "fa_cup",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: homeTeam.team_id,
      away_team_id: awayTeam.team_id,
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: null,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Waiting,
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
      finish_detected_at: t0,
      settled_at: null,
      created_at: t0,
      updated_at: t0,
    });

    const bad1 = makeMatch("m-bad-1", new Date("2026-12-19T00:00:00.000Z"));
    const bad2 = makeMatch("m-bad-2", new Date("2026-12-19T00:00:00.000Z"));
    const good = makeMatch("m-good", new Date("2026-12-19T00:00:00.000Z"));
    for (const m of [bad1, bad2, good]) await repo.matches.insert(m);
    for (const [matchId, extId] of [["m-bad-1", "656600"], ["m-bad-2", "656579"], ["m-good", "656999"]] as const) {
      await repo.matchProviderMappings.insert({
        schema_version: 1,
        match_id: matchId,
        provider: Provider.Bsd,
        provider_match_id: extId,
        created_at: t0,
        updated_at: t0,
      });
    }

    const syncA = new ProviderFixtureSyncService(repo);
    const syncB = new ProviderFixtureSyncService(repo, undefined, undefined, undefined, undefined, () => t1);
    const invalidFixture = (extId: string, reason: ScoreDiagnosticReason): ApiFootballFixture => ({
      provider: Provider.Bsd,
      fixture: { id: extId, date: "2026-12-19T00:00:00.000Z", timestamp: Math.floor(new Date("2026-12-19T00:00:00.000Z").getTime() / 1000), status: { short: "AET" } },
      league: { id: "39", season: 2026, round: "1" },
      teams: { home: { id: "1", name: "H" }, away: { id: "2", name: "A" } },
      score: { fulltime: { home: null, away: null } },
      score_diagnostic: { score_reason: reason, raw_status: "AET" },
    });
    const validFixture = (extId: string): ApiFootballFixture => ({
      provider: Provider.Bsd,
      fixture: { id: extId, date: "2026-12-19T00:00:00.000Z", timestamp: Math.floor(new Date("2026-12-19T00:00:00.000Z").getTime() / 1000), status: { short: "FT" } },
      league: { id: "39", season: 2026, round: "1" },
      teams: { home: { id: "1", name: "H" }, away: { id: "2", name: "A" } },
      score: { fulltime: { home: 2, away: 1 } },
    });

    // Instance A round 1 (t0): first failure for bad1 & bad2 -> still eligible (next_review_at = null)
    await syncA.applyFixtureForJob(invalidFixture("656600", "missing_extra_time"), {}, t0, "2026_2027", SyncJobType.PostFinishVerify);
    await syncA.applyFixtureForJob(invalidFixture("656579", "missing_extra_time"), {}, t0, "2026_2027", SyncJobType.PostFinishVerify);
    const a1AfterR1 = await repo.anomalies.findByKey(`m-bad-1:${AnomalyType.InvalidFinalScore}`);
    expect(a1AfterR1?.consecutive_same_reason).toBe(1);
    expect(a1AfterR1?.next_review_at).toBeNull();

    // Instance B round 2 (t1): second identical failure -> 15m cooldown (01:57:00Z)
    await syncB.applyFixtureForJob(invalidFixture("656600", "missing_extra_time"), {}, new Date(t1.getTime() - 90_000), "2026_2027", SyncJobType.PostFinishVerify);
    await syncB.applyFixtureForJob(invalidFixture("656579", "missing_extra_time"), {}, new Date(t1.getTime() - 90_000), "2026_2027", SyncJobType.PostFinishVerify);
    const a1AfterR2 = await repo.anomalies.findByKey(`m-bad-1:${AnomalyType.InvalidFinalScore}`);
    expect(a1AfterR2?.consecutive_same_reason).toBe(2);
    expect(a1AfterR2?.next_review_at).toEqual(tAfterCooldown);

    expect(await repo.settlements.findByMatch("m-bad-1")).toHaveLength(0);
    expect(await repo.matches.findById("m-bad-1")).toMatchObject({ result_version: 0, regular_home_score: null });
    // At t2 (during cooldown): loader still queries for m-good, ignores bad2 (still invalid),
    // and opportunistically accepts bad1 because upstream returned a valid FT score on the same day!
    const items = await loadActiveWindowFixtures(
      repo,
      {
        getFixtures: async () => [
          validFixture("656600"),
          invalidFixture("656579", "missing_extra_time"),
          validFixture("656999"),
        ],
      },
      SyncJobType.PostFinishVerify,
      t2,
    );
    expect(items.map((item) => item.fixture.fixture.id).sort()).toEqual(["656600", "656999"]);

    // Applying bad1's valid score: 1st observation records finish_first_snapshot (pending confirmation);
    // confirmation via ProviderResultSyncService resolves INVALID_FINAL_SCORE and clears cooldown.
    const tConfirm = new Date("2026-12-19T01:52:00.000Z");
    const recovered = items.find(item => item.fixture.fixture.id === "656600")!;
    const res1 = await syncA.applyFixtureForJob(recovered.fixture, recovered.payload, t2, "2026_2027", SyncJobType.PostFinishVerify);
    expect(res1.kind).toBe("pending");
    const snapMatch = await repo.matches.findById("m-bad-1");
    expect(snapMatch?.finish_first_snapshot).toMatchObject({ home_score: 2, away_score: 1 });
    const normalizedValid = normalizeFixture(validFixture("656600"), undefined, tConfirm, "2026_2027");
    const resultSync = new ProviderResultSyncService(repo);
    const confirmRes = await resultSync.applyFinishedFixture(normalizedValid.fixture, {}, tConfirm);
    expect(confirmRes.kind).not.toBe("conflict");
    const a1Resolved = await repo.anomalies.findByKey(`m-bad-1:${AnomalyType.InvalidFinalScore}`);
    expect(a1Resolved?.status).toBe(AnomalyStatus.Resolved);
    expect(a1Resolved?.next_review_at).toBeNull();
    expect(a1Resolved?.consecutive_same_reason).toBe(0);

    // When only bad2 remains and is still in cooldown: loader returns [] cleanly without error and logs next_review_at
    const settledGood = await repo.matches.findById("m-good");
    await repo.matches.update({ ...settledGood!, settlement_status: SettlementStatus.Settled });
    const settlement = new SettlementOrchestrationService(repo);
    const settledAt = new Date(tConfirm.getTime() + 60_000);
    await settlement.startFirst("m-bad-1", settledAt, false);
    await syncA.applyFixtureForJob(recovered.fixture, recovered.payload, settledAt, "2026_2027", SyncJobType.PostFinishVerify);
    await settlement.startFirst("m-bad-1", settledAt, false);
    expect(await repo.matches.findById("m-bad-1")).toMatchObject({
      regular_home_score: 2, regular_away_score: 1, result_version: 1,
      settlement_status: SettlementStatus.Settled, settled_result_version: 1,
    });
    expect(await repo.settlements.findByMatch("m-bad-1")).toHaveLength(1);
    const logs: Array<Record<string, unknown>> = [];
    const getFixtures = vi.fn(async () => []);
    const allDeferredItems = await loadActiveWindowFixtures(
      repo,
      { getFixtures },
      SyncJobType.PostFinishVerify,
      t2,
      undefined,
      { log: (entry) => logs.push(entry) },
    );
    expect(allDeferredItems).toEqual([]);
    const comparison = vi.fn(async (_source: string) => []);
    for await (const batch of loadPostFinishBatches(repo, {
      getFixtures,
      getFixturesFromSource: comparison,
      getResultComparisonSources: league => league === "fa_cup"
        ? [{ sourceId: "bsd", role: "secondary" }, { sourceId: "5d", role: "fallback" }] : [],
    }, t2)) expect(batch).toEqual([]);
    expect(comparison.mock.calls.map(([id]) => id)).toEqual(["5d", "5d"]);
    expect(getFixtures).not.toHaveBeenCalled();
    expect(logs).toEqual([
      expect.objectContaining({
        event: "post_finish_verify_all_matches_review_deferred",
        deferred_match_count: 1,
        next_review_at: tAfterCooldown.toISOString(),
      }),
    ]);

    // Reason change on bad2 resets consecutive_same_reason to 1 and clears cooldown
    await syncB.applyFixtureForJob(invalidFixture("656579", "inconsistent_periods"), {}, t2, "2026_2027", SyncJobType.PostFinishVerify);
    const a2Reset = await repo.anomalies.findByKey(`m-bad-2:${AnomalyType.InvalidFinalScore}`);
    expect(a2Reset?.consecutive_same_reason).toBe(1);
    expect(a2Reset?.next_review_at).toBeNull();
  });
});
