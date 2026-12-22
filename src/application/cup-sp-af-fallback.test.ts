import { describe, expect, it, vi } from "vitest";
import {
  AnomalyStatus,
  AnomalyType,
  MatchStatus,
  Provider,
  SCHEMA_VERSION,
  SettlementStatus,
} from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { ApiFootballFixture } from "../provider/types.js";
import {
  AF_ACTIVE_MAX_ATTEMPTS,
  AF_ACTIVE_RETRY_INTERVAL_MS,
  SP_FALLBACK_MAX_ATTEMPTS,
  SP_FALLBACK_RETRY_INTERVAL_MS,
  canActivelyTriggerAf,
  canAttemptSpFallback,
  defaultAfFallbackWatchState,
  readAfFallbackWatch,
  readSpFallbackWatch,
  recordAfActiveAttemptFailure,
  runAfPiggybackSweep,
  writeAfFallbackWatch,
} from "./af-piggyback-sweep.js";
import { createDueMatchFallbackObserver } from "./due-match-observer.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import { loadPostFinishBatches } from "./provider-window-loader.js";
import {
  STALE_RECOVERY_MAX_ATTEMPTS,
  isStaleRecoveryPaused,
  loadStaleRecoveryBatches,
} from "./provider-stale-recovery.js";
import { decideProviderResultAdoption } from "./provider-result-adoption.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");

function makeMatch(overrides: Partial<Match> & { match_id: string }): Match {
  const kickoff = overrides.kickoff_at ?? new Date("2026-12-21T08:00:00.000Z");
  return {
    schema_version: SCHEMA_VERSION,
    canonical_match_id: overrides.match_id,
    superseded_by: null,
    league_id: "fa_cup",
    season_id: "2026_2027",
    round_id: "3rd-round",
    home_team_id: "team-home",
    away_team_id: "team-away",
    kickoff_at: kickoff,
    kickoff_confirmed: true,
    prediction_deadline_at: new Date(kickoff.getTime() - 600_000),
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
    created_at: kickoff,
    updated_at: kickoff,
    ...overrides,
  };
}

function makeFixture(
  provider: ApiFootballFixture["provider"],
  id: string | number,
  leagueRef: string,
  statusShort: string,
  kickoffIso: string,
  home: number,
  away: number,
  penalty?: { home: number; away: number },
): ApiFootballFixture {
  return {
    ...(provider !== undefined ? { provider } : {}),
    fixture: {
      id,
      date: kickoffIso,
      timestamp: Math.floor(Date.parse(kickoffIso) / 1000),
      status: { short: statusShort },
    },
    league: { id: leagueRef, season: "2026", round: "3rd Round" },
    teams: {
      home: { id: 101, name: "Home FC" },
      away: { id: 102, name: "Away FC" },
    },
    score: {
      fulltime: { home, away },
      ...(penalty ? { penalty } : {}),
    },
  };
}

async function seedMapping(
  repo: InMemoryRepository,
  matchId: string,
  provider: Provider,
  externalId: string,
): Promise<void> {
  await repo.matchProviderMappings.insert({
    schema_version: SCHEMA_VERSION,
    match_id: matchId,
    provider,
    provider_match_id: externalId,
    created_at: NOW,
    updated_at: NOW,
  });
}

describe("cup sp → af multi-level fallback & 3-day piggyback sweep", () => {
  it("cup regular FT: sp resolves directly with zero af calls", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({ match_id: "cup-ft-1", league_id: "fa_cup" });
    await repo.matches.insert(match);
    await seedMapping(repo, match.match_id, Provider.SportApi, "sp-1");
    await seedMapping(repo, match.match_id, Provider.ApiFootball, "af-1");

    const spFixture = makeFixture("sportapi", "sp-1", "58", "FT", match.kickoff_at.toISOString(), 2, 1);
    const matchDate = match.kickoff_at.toISOString().slice(0, 10);
    const getFixturesFromSource = vi.fn(async (sourceId: string, query?: { dateFrom?: string }) =>
      sourceId === "sp" && query?.dateFrom === matchDate ? [spFixture] : [],
    );
    const getFixturesByDateFromSource = vi.fn(async () => []);

    const batches: unknown[] = [];
    for await (const batch of loadPostFinishBatches(
      repo,
      {
        getFixtures: async () => [],
        getFixturesFromSource,
        getFixturesByDateFromSource,
        getResultComparisonSources: () => [
          { sourceId: "sp", role: "fallback" },
          { sourceId: "af", role: "fallback" },
        ],
      },
      NOW,
      undefined,
      { includeOverdueDailyFallback: true },
    )) {
      batches.push(...batch);
    }

    expect(batches).toHaveLength(1);
    expect(getFixturesFromSource).toHaveBeenCalledWith("sp", expect.anything());
    expect(getFixturesFromSource).not.toHaveBeenCalledWith("af", expect.anything());
    expect(getFixturesByDateFromSource).not.toHaveBeenCalled();
  });

  it("cup AET within 3-day window: sp hands off to af and adopts real 90-min fulltime score", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({ match_id: "cup-aet-1", league_id: "fa_cup" });
    await repo.matches.insert(match);
    await seedMapping(repo, match.match_id, Provider.SportApi, "sp-aet-1");
    await seedMapping(repo, match.match_id, Provider.ApiFootball, "af-aet-1");

    const spAet = makeFixture("sportapi", "sp-aet-1", "58", "AET", match.kickoff_at.toISOString(), 3, 2);
    const afAet = makeFixture("api_football", "af-aet-1", "45", "AET", match.kickoff_at.toISOString(), 2, 2);

    const observeFallback = createDueMatchFallbackObserver({
      repo,
      client: {
        getFixturesFromSource: async (sourceId) => (sourceId === "sp" ? [spAet] : [afAet]),
        getPrimaryResultSource: () => "bsd",
        getResultComparisonSources: () => [
          { sourceId: "sp", role: "fallback" },
          { sourceId: "af", role: "fallback" },
        ],
      },
      serverNow: NOW,
    })!;

    const obs = await observeFallback(match);
    expect(obs).toMatchObject({
      provider: "api_football",
      fallback_source: true,
      regular_home_score: 2,
      regular_away_score: 2,
    });
  });

  it("enforces af 30-min cooldown and 2-attempt cap, then releases sp AET/PEN with adoption_note", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({ match_id: "cup-cap-1", league_id: "fa_cup" });
    await repo.matches.insert(match);
    await seedMapping(repo, match.match_id, Provider.SportApi, "sp-cap-1");

    const t0 = NOW;
    expect(canActivelyTriggerAf(match, null, t0)).toBe(true);

    const after1 = await recordAfActiveAttemptFailure(repo, match, t0, { spAetPenPending: true });
    expect(after1.active_attempts).toBe(1);
    expect(after1.active_stopped).toBe(false);
    expect(after1.eligible).toBe(true);

    // 29 minutes later: still in cooldown
    expect(canActivelyTriggerAf(match, after1, new Date(t0.getTime() + AF_ACTIVE_RETRY_INTERVAL_MS - 60_000))).toBe(false);
    // 30 minutes later: allowed again
    const t2 = new Date(t0.getTime() + AF_ACTIVE_RETRY_INTERVAL_MS);
    expect(canActivelyTriggerAf(match, after1, t2)).toBe(true);

    // 2nd failure: active_stopped becomes true, eligible remains true for piggyback
    const after2 = await recordAfActiveAttemptFailure(repo, match, t2, { spAetPenPending: true });
    expect(after2.active_attempts).toBe(AF_ACTIVE_MAX_ATTEMPTS);
    expect(after2.active_stopped).toBe(true);
    expect(after2.eligible).toBe(true);

    // Now sp PEN is adopted and settles into waiting with audit note
    const spPen = makeFixture(
      "sportapi",
      "sp-cap-1",
      "58",
      "PEN",
      match.kickoff_at.toISOString(),
      2,
      2,
      { home: 4, away: 5 },
    );
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      spPen,
      { fixture: spPen },
      t2,
    );
    expect(outcome).toMatchObject({
      kind: "applied",
      match_id: match.match_id,
      settlement_status: SettlementStatus.Waiting,
    });
    const saved = await repo.matches.findById(match.match_id);
    expect(saved).toMatchObject({
      regular_home_score: 2,
      regular_away_score: 2,
      penalty_home_score: 4,
      penalty_away_score: 5,
      result_provider: Provider.SportApi,
    });
    const snapshots = await repo.providerSnapshots.findByEntity("match", match.match_id);
    expect(snapshots.some((s) => s.payload.adoption_note === "sp_aet_pen_fallback_adopted")).toBe(true);
  });

  it("piggyback sweep resolves active_stopped match A when match B triggers af, without incrementing A's attempts, and untags expired matches", async () => {
    const repo = new InMemoryRepository();
    const matchA = makeMatch({ match_id: "cup-a", league_id: "fa_cup", kickoff_at: new Date("2026-12-21T06:00:00.000Z") });
    const matchB = makeMatch({ match_id: "cup-b", league_id: "copa_del_rey", kickoff_at: new Date("2026-12-21T07:00:00.000Z") });
    const matchOld = makeMatch({ match_id: "cup-old", league_id: "coppa_italia", kickoff_at: new Date("2026-12-19T15:00:00.000Z") });

    await repo.matches.insert(matchA);
    await repo.matches.insert(matchB);
    await repo.matches.insert(matchOld);
    await seedMapping(repo, matchA.match_id, Provider.ApiFootball, "af-a");
    await seedMapping(repo, matchB.match_id, Provider.ApiFootball, "af-b");

    // Match A already stopped after 2 attempts, retains eligible: true
    await writeAfFallbackWatch(repo, matchA.match_id, {
      ...defaultAfFallbackWatchState(NOW),
      eligible: true,
      active_attempts: 2,
      active_stopped: true,
      last_active_attempt_at: new Date(NOW.getTime() - 3600_000).toISOString(),
    }, NOW);
    // Expired match tagged 2 days ago
    await writeAfFallbackWatch(repo, matchOld.match_id, {
      ...defaultAfFallbackWatchState(NOW),
      eligible: true,
      active_attempts: 1,
      active_stopped: false,
    }, NOW);

    const afA = makeFixture("api_football", "af-a", "45", "FT", matchA.kickoff_at.toISOString(), 1, 0);
    const fetchByDate = vi.fn(async () => [afA]);
    const sync = new ProviderFixtureSyncService(repo);

    const result = await runAfPiggybackSweep({
      repo,
      activeTriggerMatchIds: [matchB.match_id],
      fetchByDate,
      applyFixture: (fixture, payload, now) => sync.applyFixture(fixture, payload, now),
      serverNow: NOW,
    });

    expect(result.triggered).toBe(true);
    expect(fetchByDate).toHaveBeenCalledTimes(1);
    expect(fetchByDate).toHaveBeenCalledWith("2026-12-21");
    expect(result.expired_untagged_match_ids).toContain(matchOld.match_id);
    expect(result.matched_match_ids).toContain(matchA.match_id);
    expect(result.applied_match_ids).toContain(matchA.match_id);

    const watchA = await readAfFallbackWatch(repo, matchA.match_id);
    expect(watchA?.active_attempts).toBe(2);
    expect(watchA?.eligible).toBe(false);

    const watchOld = await readAfFallbackWatch(repo, matchOld.match_id);
    expect(watchOld?.eligible).toBe(false);

    const watchB = await readAfFallbackWatch(repo, matchB.match_id);
    expect(watchB?.active_attempts).toBe(1);
  });

  it("out-of-window cup (12-19): skips af (0 calls) and adopts sp PEN even when primary auto_retry_paused is true", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_id: "cup-1219",
      league_id: "coupe_de_france",
      kickoff_at: new Date("2026-12-19T18:00:00.000Z"),
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Waiting,
    });
    await repo.matches.insert(match);
    await seedMapping(repo, match.match_id, Provider.SportApi, "sp-1219");

    // Primary paused after 2 INVALID_FINAL_SCORE failures
    await repo.anomalies.insert({
      schema_version: SCHEMA_VERSION,
      anomaly_id: "anom-inv-1219",
      anomaly_key: `${match.match_id}:${AnomalyType.InvalidFinalScore}`,
      match_id: match.match_id,
      type: AnomalyType.InvalidFinalScore,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: NOW,
      last_seen_at: NOW,
      occurrence_count: 2,
      details: { auto_retry_paused: true, attempt_count: 2 },
      resolved_at: null,
      resolution: null,
    });
    await repo.anomalies.insert({
      schema_version: SCHEMA_VERSION,
      anomaly_id: "anom-fns-1219",
      anomaly_key: `${match.match_id}:${AnomalyType.FinishedNoScore}`,
      match_id: match.match_id,
      type: AnomalyType.FinishedNoScore,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: NOW,
      last_seen_at: NOW,
      occurrence_count: 1,
      details: {},
      resolved_at: null,
      resolution: null,
    });

    const spPen = makeFixture(
      "sportapi",
      "sp-1219",
      "28",
      "PEN",
      match.kickoff_at.toISOString(),
      1,
      1,
      { home: 3, away: 4 },
    );
    const matchDate = match.kickoff_at.toISOString().slice(0, 10);
    const getFixturesFromSource = vi.fn(async (sourceId: string, query?: { dateFrom?: string }) =>
      sourceId === "sp" && query?.dateFrom === matchDate ? [spPen] : [],
    );
    const getFixturesByDateFromSource = vi.fn(async () => []);

    const collected: ApiFootballFixture[] = [];
    for await (const batch of loadPostFinishBatches(
      repo,
      {
        getFixtures: async () => [],
        getFixturesFromSource,
        getFixturesByDateFromSource,
        getResultComparisonSources: () => [
          { sourceId: "sp", role: "fallback" },
          { sourceId: "af", role: "fallback" },
        ],
      },
      NOW,
      undefined,
      { includeOverdueDailyFallback: true },
    )) {
      for (const item of batch) collected.push(item.fixture);
    }

    expect(getFixturesByDateFromSource).not.toHaveBeenCalled();
    expect(collected).toHaveLength(1);
    expect(collected[0]?.provider).toBe("sportapi");

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      spPen,
      { fixture: spPen },
      NOW,
    );
    expect(outcome).toMatchObject({
      kind: "applied",
      match_id: match.match_id,
      settlement_status: SettlementStatus.Waiting,
    });
    expect((await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`))?.status)
      .toBe(AnomalyStatus.Resolved);
    expect((await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.FinishedNoScore}`))?.status)
      .toBe(AnomalyStatus.Resolved);
  });

  it("stale_recovery pauses a match after 2 consecutive unresolved rounds", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_id: "stale-cap-1",
      league_id: "premier_league",
      kickoff_at: new Date("2026-12-19T12:00:00.000Z"),
    });
    await repo.matches.insert(match);

    const client = {
      getFixtures: vi.fn(async () => []),
      getFixturesFromSource: vi.fn(async () => []),
      getResultComparisonSources: () => [{ sourceId: "of" as const, role: "secondary" as const }],
    };

    for await (const _batch of loadStaleRecoveryBatches(repo, client, NOW)) {}
    expect(STALE_RECOVERY_MAX_ATTEMPTS).toBe(2);
    expect(await isStaleRecoveryPaused(repo, match.match_id)).toBe(false);

    for await (const _batch of loadStaleRecoveryBatches(repo, client, NOW)) {}
    expect(await isStaleRecoveryPaused(repo, match.match_id)).toBe(true);

    const callsAfterPause = client.getFixtures.mock.calls.length;
    for await (const _batch of loadStaleRecoveryBatches(repo, client, NOW)) {}
    expect(client.getFixtures.mock.calls.length).toBe(callsAfterPause);
  });

  it("result adoption prefers af then sp when primary is missing, and secondarySucceeded does not block unmatched fallback", async () => {
    expect(decideProviderResultAdoption("premier_league", [
      { provider: Provider.ApiFootball, status: "finished", score: { home: 2, away: 1 }, raw_status: "FT", observed_at: NOW },
      { provider: Provider.SportApi, status: "finished", score: { home: 2, away: 1 }, raw_status: "FT", observed_at: NOW },
    ], NOW, NOW)).toMatchObject({ kind: "adopt", provider: Provider.ApiFootball });

    expect(decideProviderResultAdoption("fa_cup", [
      { provider: Provider.SportApi, status: "finished", score: { home: 1, away: 0 }, raw_status: "FT", observed_at: NOW },
    ], NOW, NOW)).toMatchObject({ kind: "adopt", provider: Provider.SportApi });

    const repo = new InMemoryRepository();
    const match1 = makeMatch({ match_id: "pl-1", league_id: "premier_league" });
    const match2 = makeMatch({ match_id: "pl-2", league_id: "premier_league" });
    await repo.matches.insert(match1);
    await repo.matches.insert(match2);
    await seedMapping(repo, match1.match_id, Provider.Bsd, "bsd-1");
    await seedMapping(repo, match2.match_id, Provider.ApiFootball, "af-2");

    const bsd1 = makeFixture("bsd", "bsd-1", "1", "FT", match1.kickoff_at.toISOString(), 1, 0);
    const af2 = makeFixture("api_football", "af-2", "39", "FT", match2.kickoff_at.toISOString(), 3, 1);

    const fetched: string[] = [];
    const items: ApiFootballFixture[] = [];
    for await (const batch of loadPostFinishBatches(
      repo,
      {
        getFixtures: async () => [],
        getFixturesFromSource: async (sourceId) => {
          fetched.push(sourceId);
          if (sourceId === "bsd") return [bsd1];
          if (sourceId === "af") return [af2];
          return [];
        },
        getResultComparisonSources: () => [
          { sourceId: "bsd", role: "secondary" },
          { sourceId: "af", role: "fallback" },
        ],
      },
      NOW,
      undefined,
      { includeOverdueDailyFallback: true },
    )) {
      for (const item of batch) items.push(item.fixture);
    }

    expect(fetched).toContain("bsd");
    expect(fetched).toContain("af");
    expect(items.map((f) => String(f.fixture.id))).toEqual(expect.arrayContaining(["bsd-1", "af-2"]));
  });

  it("SP 单场最多查 2 次、间隔 3 分钟，失败/未命中立刻交接 AF；查 SP/AF 仅查开球当天", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_id: "sp-gate-1",
      league_id: "fa_cup",
      kickoff_at: new Date("2026-12-21T08:00:00.000Z"),
    });
    await repo.matches.insert(match);

    const spQueries: Array<{ dateFrom: string | undefined; dateTo: string | undefined }> = [];
    const afQueries: Array<{ dateFrom: string | undefined; dateTo: string | undefined }> = [];
    let afShouldReturn = false;
    const afFixture = makeFixture(
      "api_football",
      "af-gate-1",
      "45",
      "FT",
      match.kickoff_at.toISOString(),
      2,
      1,
    );

    const makeObserver = (now: Date) =>
      createDueMatchFallbackObserver({
        repo,
        client: {
          getFixturesFromSource: async (sourceId, query) => {
            if (sourceId === "sp") {
              spQueries.push({ dateFrom: query.dateFrom, dateTo: query.dateTo });
              return [];
            }
            if (sourceId === "af") {
              afQueries.push({ dateFrom: query.dateFrom, dateTo: query.dateTo });
              if (!afShouldReturn) return [];
              return [afFixture];
            }
            return [];
          },
          getPrimaryResultSource: () => "bsd",
          getResultComparisonSources: () => [
            { sourceId: "sp", role: "fallback" },
            { sourceId: "af", role: "fallback" },
          ],
        },
        serverNow: now,
      })!;

    // t0: SP 第 1 次未命中 -> 记录 attempts=1 并立刻顺延交给 AF（同样只查开球当天）
    const t0 = new Date("2026-12-21T12:00:00.000Z");
    await makeObserver(t0)(match);
    expect(spQueries).toEqual([{ dateFrom: "2026-12-21", dateTo: "2026-12-21" }]);
    expect(afQueries).toEqual([{ dateFrom: "2026-12-21", dateTo: "2026-12-21" }]);
    expect(await readSpFallbackWatch(repo, match.match_id)).toMatchObject({
      attempts: 1,
      stopped: false,
      last_attempt_at: t0.toISOString(),
    });

    // t0 + 2 min: 未满 3 分钟间隔，直接跳过 SP（0 请求）
    const t1 = new Date(t0.getTime() + 2 * 60_000);
    await makeObserver(t1)(match);
    expect(spQueries).toHaveLength(1);
    expect(afQueries).toHaveLength(1); // AF 也未满 30 分钟

    // t0 + 3 min: 满 3 分钟，SP 第 2 次未命中 -> stopped=true
    const t2 = new Date(t0.getTime() + SP_FALLBACK_RETRY_INTERVAL_MS);
    await makeObserver(t2)(match);
    expect(spQueries).toHaveLength(2);
    expect(await readSpFallbackWatch(repo, match.match_id)).toMatchObject({
      attempts: SP_FALLBACK_MAX_ATTEMPTS,
      stopped: true,
      last_attempt_at: t2.toISOString(),
    });
    expect(canAttemptSpFallback(match, await readSpFallbackWatch(repo, match.match_id), new Date(t2.getTime() + 60 * 60_000))).toBe(false);

    // t0 + 30 min: SP 已 stopped 永久跳过（0 请求），AF 冷却已到执行第 2 次并命中返回
    await seedMapping(repo, match.match_id, Provider.ApiFootball, "af-gate-1");
    afShouldReturn = true;
    const t3 = new Date(t0.getTime() + AF_ACTIVE_RETRY_INTERVAL_MS);
    const obs = await makeObserver(t3)(match);
    expect(spQueries).toHaveLength(2);
    expect(afQueries).toHaveLength(2);
    expect(obs).toMatchObject({
      provider: "api_football",
      regular_home_score: 2,
      regular_away_score: 1,
    });
  });

  it("due-match-observer 调 af 严格遵守 30 分钟间隔与 2 次上限（停止后不再无限刷）", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_id: "af-gate-stop",
      league_id: "fa_cup",
      kickoff_at: new Date("2026-12-21T08:00:00.000Z"),
    });
    await repo.matches.insert(match);

    let afCalls = 0;
    const makeObserver = (now: Date) =>
      createDueMatchFallbackObserver({
        repo,
        client: {
          getFixturesFromSource: async (sourceId) => {
            if (sourceId === "af") {
              afCalls += 1;
              throw new Error("af timeout");
            }
            return [];
          },
          getPrimaryResultSource: () => "bsd",
          getResultComparisonSources: () => [{ sourceId: "af", role: "fallback" }],
        },
        serverNow: now,
      })!;

    // 第 1 次失败（createDueMatchFallbackObserver 捕获异常并记日志后返回 null）
    const t0 = new Date("2026-12-21T12:00:00.000Z");
    await expect(makeObserver(t0)(match)).resolves.toBeNull();
    expect(afCalls).toBe(1);
    expect(await readAfFallbackWatch(repo, match.match_id)).toMatchObject({
      active_attempts: 1,
      active_stopped: false,
      last_active_attempt_at: t0.toISOString(),
    });

    // 29 分钟后 -> 跳过（0 请求）
    const t1 = new Date(t0.getTime() + AF_ACTIVE_RETRY_INTERVAL_MS - 60_000);
    await expect(makeObserver(t1)(match)).resolves.toEqual({
      primary_failure: "not_found",
      fallback_source: true,
    });
    expect(afCalls).toBe(1);

    // 30 分钟后 -> 第 2 次失败 -> active_stopped = true
    const t2 = new Date(t0.getTime() + AF_ACTIVE_RETRY_INTERVAL_MS);
    await expect(makeObserver(t2)(match)).resolves.toBeNull();
    expect(afCalls).toBe(2);
    expect(await readAfFallbackWatch(repo, match.match_id)).toMatchObject({
      active_attempts: AF_ACTIVE_MAX_ATTEMPTS,
      active_stopped: true,
      last_active_attempt_at: t2.toISOString(),
    });

    // 再过 30 分钟 / 60 分钟 -> 永久停止主动请求（0 请求）
    const t3 = new Date(t2.getTime() + AF_ACTIVE_RETRY_INTERVAL_MS);
    const t4 = new Date(t2.getTime() + 60 * 60_000);
    await expect(makeObserver(t3)(match)).resolves.toEqual({
      primary_failure: "not_found",
      fallback_source: true,
    });
    await expect(makeObserver(t4)(match)).resolves.toEqual({
      primary_failure: "not_found",
      fallback_source: true,
    });
    expect(afCalls).toBe(2);
  });

  it("loadPostFinishBatches 尊重 SP 2 次/3 分钟门控并在 SP 异常/未命中时立刻交接 AF", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_id: "sp-loader-gate",
      league_id: "fa_cup",
      kickoff_at: new Date("2026-12-21T08:00:00.000Z"),
    });
    await repo.matches.insert(match);

    let spCalls = 0;
    const getFixturesFromSource = vi.fn(async (sourceId: string) => {
      if (sourceId === "sp") {
        spCalls += 1;
        throw new Error("sp 502");
      }
      return [];
    });
    const getFixturesByDateFromSource = vi.fn(async () => []);

    const runAt = async (now: Date) => {
      for await (const _batch of loadPostFinishBatches(
        repo,
        {
          getFixtures: async () => [],
          getFixturesFromSource,
          getFixturesByDateFromSource,
          getResultComparisonSources: () => [
            { sourceId: "sp", role: "fallback" },
            { sourceId: "af", role: "fallback" },
          ],
        },
        now,
        undefined,
        { includeOverdueDailyFallback: true },
      )) {}
    };

    const t0 = NOW;
    await runAt(t0);
    expect(spCalls).toBeGreaterThan(0);
    const callsAfterFirst = spCalls;
    expect(getFixturesByDateFromSource).toHaveBeenCalledTimes(1);
    expect(await readSpFallbackWatch(repo, match.match_id)).toMatchObject({
      attempts: 1,
      stopped: false,
    });

    // 1 分钟后：SP 仍在 3 分钟冷却内，跳过 SP（0 请求）
    await runAt(new Date(t0.getTime() + 60_000));
    expect(spCalls).toBe(callsAfterFirst);

    // 3 分钟后：SP 第 2 次失败 -> stopped = true
    const t2 = new Date(t0.getTime() + SP_FALLBACK_RETRY_INTERVAL_MS);
    await runAt(t2);
    const callsAfterSecond = spCalls;
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst);
    expect(await readSpFallbackWatch(repo, match.match_id)).toMatchObject({
      attempts: 2,
      stopped: true,
    });

    // 10 分钟后：SP 永久跳过（0 请求）
    await runAt(new Date(t2.getTime() + 10 * 60_000));
    expect(spCalls).toBe(callsAfterSecond);
  });
});
