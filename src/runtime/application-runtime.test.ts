import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { CloudBaseDb } from "../infrastructure/cloudbase-db.js";
import { ProviderSyncDispatcher } from "../application/provider-sync-dispatcher.js";
import { createApplicationRuntime } from "./application-runtime.js";

function fakeDb(): CloudBaseDb {
  const impl: CloudBaseDb = {
    async get() { return null; },
    async add() {},
    async update() {},
    async query() { return []; },
    async count() { return 0; },
    async getCounter() { return 0; },
    async adjustCounter() {},
    async reserveCounter() { return true; },
    async transaction(work) { return work(impl); },
  };
  return impl;
}

describe("createApplicationRuntime", () => {
  afterEach(() => vi.restoreAllMocks());
  it("assembles provider dispatcher, settlement options, and gateway services from injected db/repo", () => {
    const log = vi.fn();
    const repo = new InMemoryRepository();
    const runtime = createApplicationRuntime({
      env: {
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_MATCH_CURSOR_SECRET: "cursor-secret",
      },
      db: fakeDb(),
      namespace: "football_test",
      repo,
      matchCursorSecret: "cursor-secret",
      log,
    });
    expect(runtime.repo).toBe(repo);
    expect(runtime.namespace).toBe("football_test");
    expect(runtime.providerDispatcher).toBeInstanceOf(ProviderSyncDispatcher);
    expect(runtime.periodFinalize).toEqual(expect.objectContaining({ finalize: expect.any(Function) }));
    expect(runtime.dailyConsistency).toEqual(expect.objectContaining({ run: expect.any(Function) }));
    expect(runtime.weeklyLevelEval).toEqual(expect.objectContaining({ run: expect.any(Function) }));
    expect(runtime.boardSnapshot).toEqual(expect.objectContaining({ generate: expect.any(Function) }));
    expect(runtime.schedulerState).toEqual(expect.objectContaining({
      getSettlementFallback: expect.any(Function),
      upsertSettlementFallback: expect.any(Function),
      getPeriodicJobCycle: expect.any(Function),
      upsertPeriodicJobCycle: expect.any(Function),
    }));
    expect(runtime.settlementTimerOptions).toEqual(expect.objectContaining({
      env: expect.objectContaining({ FOOTBALL_ENVIRONMENT: "test" }),
      schedulerState: runtime.schedulerState,
    }));
    expect(runtime.services.session).toEqual(expect.objectContaining({ init: expect.any(Function) }));
    expect(runtime.services.matches).toEqual(expect.objectContaining({
      list: expect.any(Function),
      get: expect.any(Function),
    }));
    expect(runtime.providerSources.sources).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "provider_league_unconfigured",
      diag_code: "DIAG_PROVIDER_LEAGUE_UNCONFIGURED",
    }));
  });

  it("injects parsed FOOTBALL_LEVEL_FIRST_EVAL_AS_OF into all 4 level services and rejects missing/invalid in prod", () => {
    const repo = new InMemoryRepository();
    const runtime = createApplicationRuntime({
      env: {
        FOOTBALL_ENVIRONMENT: "prod",
        FOOTBALL_MATCH_CURSOR_SECRET: "cursor-secret",
        FOOTBALL_LEVEL_FIRST_EVAL_AS_OF: "2026-08-03T02:00:00.000Z",
      },
      db: fakeDb(),
      namespace: "football_prod",
      repo,
      matchCursorSecret: "cursor-secret",
      log: vi.fn(),
    });
    expect(runtime.levelFirstEvalAsOf).toEqual(new Date("2026-08-03T02:00:00.000Z"));
    expect(runtime.levelCorrectionReeval).toEqual(expect.objectContaining({ runForSettlement: expect.any(Function) }));
    expect(runtime.statsRebuild).toEqual(expect.objectContaining({ rebuildUserStats: expect.any(Function) }));
    expect(runtime.settlementTimerOptions.levelFirstEvalAsOf).toEqual(new Date("2026-08-03T02:00:00.000Z"));

    expect(() =>
      createApplicationRuntime({
        env: {
          FOOTBALL_ENVIRONMENT: "prod",
          FOOTBALL_MATCH_CURSOR_SECRET: "cursor-secret",
        },
        db: fakeDb(),
        namespace: "football_prod",
        repo,
        matchCursorSecret: "cursor-secret",
        log: vi.fn(),
      }),
    ).toThrow(/FOOTBALL_LEVEL_FIRST_EVAL_AS_OF is required when FOOTBALL_ENVIRONMENT=prod/);
  });

  it("自动确认冠军后立即失效 services.league_status 缓存并回填 champion_wikidata_qid (CR-V03-11)", async () => {
    const now = new Date("2026-08-20T12:00:00.000Z");
    const repo = new InMemoryRepository();
    await repo.teams.insert({
      schema_version: 1,
      team_id: "00000000-0000-4000-8000-000000000001",
      league_id: "premier_league",
      name: "Arsenal FC",
      name_zh: "阿森纳",
      short_name: "Arsenal",
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: now,
      updated_at: now,
    });
    await repo.seasonTeams.upsertMany([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ].map((teamId) => ({
      schema_version: 1,
      league_id: "champions_league",
      season_id: "2026_2027",
      team_id: teamId,
      source: "manual" as const,
      provider: null,
      provider_team_id: null,
      created_at: now,
      updated_at: now,
    })));
    await repo.matches.insert({
      schema_version: 1,
      match_id: "00000000-0000-4000-8000-000000000901",
      canonical_match_id: "00000000-0000-4000-8000-000000000901",
      superseded_by: null,
      league_id: "champions_league",
      season_id: "2026_2027",
      round_id: "final",
      round_name: "Final",
      stage: "final",
      home_team_id: "00000000-0000-4000-8000-000000000001",
      away_team_id: "00000000-0000-4000-8000-000000000002",
      kickoff_at: now,
      kickoff_confirmed: true,
      prediction_deadline_at: now,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: "finished",
      settlement_status: "settled",
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      recheck_status: "passed",
      result_version: 1,
      settled_result_version: 1,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: now,
      settled_at: now,
      created_at: now,
      updated_at: now,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        JSON.stringify({
          head: { vars: ["winner", "winnerLabel"] },
          results: {
            bindings: [
              {
                winner: { type: "uri", value: "http://www.wikidata.org/entity/Q9617" },
                winnerLabel: { type: "literal", value: "Arsenal F.C.", "xml:lang": "en" },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/sparql-results+json" } },
      ),
    );

    const runtime = createApplicationRuntime({
      env: {
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_MATCH_CURSOR_SECRET: "cursor-secret",
      },
      db: fakeDb(),
      namespace: "football_test",
      repo,
      matchCursorSecret: "cursor-secret",
      log: vi.fn(),
    });

    // 先把空结果写入 15 秒缓存
    const before = await runtime.services.league_status!.list(now);
    expect(before.find((item) => item.league_id === "champions_league")?.champion_team_name).toBeNull();

    // 确认冠军后失效缓存
    await runtime.leagueSeasons.run(now);
    const saved = await repo.leagueSeasons.findByKey("champions_league", "2026_2027");
    expect(saved).toMatchObject({
      champion_status: "confirmed",
      champion_team_name: "阿森纳",
      champion_wikidata_qid: "Q9617",
      season_phase_state: "completed",
    });

    // 在缓存 TTL 窗口内仍应能读到新冠军（若未 invalidate 会拿到旧缓存）
    const cachedCheck = await runtime.services.league_status!.list(new Date(now.getTime() + 1_000));
    expect(cachedCheck.find((item) => item.league_id === "champions_league")).toMatchObject({
      phase: "completed",
      champion_team_name: "阿森纳",
    });

    const invalidateSpy = vi.spyOn(runtime.services.league_status!, "invalidate");
    // 再次确认不同赛季也能触发 invalidate
    await repo.seasonTeams.upsertMany([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ].map((teamId) => ({
      schema_version: 1,
      league_id: "fa_cup",
      season_id: "2026_2027",
      team_id: teamId,
      source: "manual" as const,
      provider: null,
      provider_team_id: null,
      created_at: now,
      updated_at: now,
    })));
    await repo.matches.insert({
      schema_version: 1,
      match_id: "00000000-0000-4000-8000-000000000902",
      canonical_match_id: "00000000-0000-4000-8000-000000000902",
      superseded_by: null,
      league_id: "fa_cup",
      season_id: "2026_2027",
      round_id: "final",
      round_name: "Final",
      stage: "final",
      home_team_id: "00000000-0000-4000-8000-000000000001",
      away_team_id: "00000000-0000-4000-8000-000000000002",
      kickoff_at: now,
      kickoff_confirmed: true,
      prediction_deadline_at: now,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: "finished",
      settlement_status: "settled",
      regular_home_score: 1,
      regular_away_score: 0,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      recheck_status: "passed",
      result_version: 1,
      settled_result_version: 1,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: now,
      settled_at: now,
      created_at: now,
      updated_at: now,
    });
    await runtime.leagueSeasons.run(now);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it("[A05] real createApplicationRuntime injects VPS periodic schedule policy into FutureSchedule and marks resume_expired", async () => {
    const startNow = new Date("2026-12-19T02:31:30.000Z");
    const retryAt = new Date("2026-12-19T02:32:30.000Z");
    const pageExpiresAt = new Date("2026-12-19T02:46:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(startNow);
    try {
      const repo = new InMemoryRepository();
      const { ProviderPartialProgressError } = await import("../provider/http.js");
      const { SyncJobType } = await import("../domain/enums.js");
      const runtime = createApplicationRuntime({
        env: {
          FOOTBALL_ENVIRONMENT: "test",
          FOOTBALL_MATCH_CURSOR_SECRET: "cursor-secret",
        },
        db: fakeDb(),
        namespace: "football_test",
        repo,
        matchCursorSecret: "cursor-secret",
        log: vi.fn(),
        providerFactory: {
          providerSources: { sync_profile: "prod", sources: [], league_refs: {} } as never,
          providerBudget: {} as never,
          providerRegistry: {} as never,
          remoteClient: null,
          providerClient: {
            getTeams: async () => {
              throw new ProviderPartialProgressError({
                message: "collector partial task timeout",
                batchId: "00000000-0000-4000-8000-00000000a051",
                pageNo: 2,
                expiresAt: pageExpiresAt,
                retryAt,
                calls: 6,
                failureOrigin: "collector_deadline",
              });
            },
            getFixtures: async () => [],
            getSeasonFixtures: async () => [],
          } as never,
        },
      });
      const outcome = await runtime.providerDispatcher.run(SyncJobType.FutureSchedule, startNow, "fa_cup");
      expect(outcome).toMatchObject({
        kind: "deferred",
        fixtures: {
          defer_reason: "resume_expired",
          next_attempt_at: retryAt,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
