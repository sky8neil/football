import { describe, expect, it, vi } from "vitest";
import { SyncJobType, Provider } from "../domain/enums.js";
import { InMemoryProviderUsageStore, ProviderBudget, ProviderBudgetDeferredError } from "./budget.js";
import { InMemoryProviderKeyStateStore, KeyPool, keyFingerprint, ProviderStatePersistenceError } from "./key-pool.js";
import { InMemoryProviderLeagueStateStore } from "./league-state.js";
import { ProviderRegistry } from "./registry.js";
import { RemoteCollectorClient } from "./remote-client.js";
import type { CollectorLedger } from "./collector-ledger.js";
import { planRequests } from "./strategy.js";
import type { ProviderRole, ProviderSource, ProviderSourceId, ProviderSourcesConfig } from "./sources.js";

const NOW = new Date("2026-10-12T12:30:00.000Z");

const leagueRefs: Record<string, { league_id: "premier_league" | "la_liga" | "serie_a" | "chinese_super_league"; source_league_ref: string; season_ref: string }> = {
  premier_league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" },
  la_liga: { league_id: "la_liga", source_league_ref: "PD", season_ref: "2026" },
  serie_a: { league_id: "serie_a", source_league_ref: "SA", season_ref: "2026" },
  chinese_super_league: { league_id: "chinese_super_league", source_league_ref: "85", season_ref: "2026" },
};

function source(
  sourceId: ProviderSourceId,
  leagues: Array<{ league_id: keyof typeof leagueRefs; source_league_ref?: string; schedule?: ProviderRole; kickoff?: ProviderRole; live?: ProviderRole; result?: ProviderRole; reconcile?: ProviderRole }>,
  keys = [{ key_id: `${sourceId}#1`, api_key: "fake-provider-key-1", env_name: "TEST_KEY_1", max_per_minute: 6 }],
): ProviderSource {
  const provider = { fd: Provider.FootballData, bsd: Provider.Bsd, "5d": Provider.FiveDollar, of: Provider.OpenFoot, sp: Provider.SportApi }[sourceId];
  const adapter = { fd: "football_data", bsd: "bsd", "5d": "fivedollar", of: "openfoot", sp: "sportapi" }[sourceId] as ProviderSource["adapter"];
  const roles = (entry: typeof leagues[number]) => ({
    schedule: entry.schedule ?? "primary",
    kickoff: entry.kickoff ?? "primary",
    live: entry.live ?? "primary",
    result: entry.result ?? "primary",
    reconcile: entry.reconcile ?? "reconcile",
  });
  return {
    source_id: sourceId,
    provider,
    adapter,
    base_url: { fd: "https://api.football-data.org/v4", bsd: "https://sports.bzzoiro.com/api/v2", "5d": "https://api.5dollarfootballapi.com/v1", of: "https://openfootapi.com/v1", sp: "https://sportapi.ai/api" }[sourceId],
    api_key: keys[0]!.api_key,
    api_keys: keys,
    auth: { header: "Authorization", scheme: "bearer" },
    max_per_minute: keys.reduce((sum, key) => sum + key.max_per_minute, 0),
    daily_cap: sourceId === "5d" ? 0 : 100,
    hourly_cap: sourceId === "5d" ? 12 : null,
    monthly_cap: sourceId === "of" ? 1000 : null,
    day_boundary: "utc",
    pool_strategy: sourceId === "fd" ? "least_used" : "failover",
    leagues: leagues.map((entry) => ({ ...leagueRefs[entry.league_id]!, ...entry, roles: roles(entry) })),
  } as ProviderSource;
}

function config(...sources: ProviderSource[]): ProviderSourcesConfig {
  return { sources, sync_profile: "test", sync_leagues: new Set(sources.flatMap((item) => item.leagues.map((league) => league.league_id))) };
}

describe("planRequests", () => {
  it("prioritizes critical jobs and rotates same-priority leagues by oldest success", () => {
    const fd = source("fd", [
      { league_id: "premier_league" }, { league_id: "la_liga" },
    ]);
    const demands = [
      { league_id: "premier_league", job_type: SyncJobType.FutureSchedule },
      { league_id: "premier_league", job_type: SyncJobType.LiveMatch },
      { league_id: "la_liga", job_type: SyncJobType.LiveMatch },
      { league_id: "la_liga", job_type: SyncJobType.LiveMatch },
    ];
    const plans = planRequests(NOW, demands, {
      last_success_at: new Map([
        [`premier_league:${SyncJobType.LiveMatch}`, new Date(NOW.getTime() - 5 * 60_000)],
        [`la_liga:${SyncJobType.LiveMatch}`, new Date(NOW.getTime() - 10 * 60_000)],
      ]),
    }, { sources: [fd] });

    expect(plans.map(({ league_id, job_type }) => [league_id, job_type])).toEqual([
      ["la_liga", SyncJobType.LiveMatch],
      ["premier_league", SyncJobType.LiveMatch],
      ["premier_league", SyncJobType.FutureSchedule],
    ]);
  });

  it("selects an available fallback when the primary is budget-blocked and skips exhausted sources", () => {
    const fd = source("fd", [{ league_id: "premier_league" }]);
    const fiveD = source("5d", [{ league_id: "premier_league", live: "fallback" }]);
    const demand = [{ league_id: "premier_league", job_type: SyncJobType.LiveMatch }];
    expect(planRequests(NOW, demand, { unavailable_sources: new Map([["fd", "hour_limit"]]) }, { sources: [fd, fiveD] }))
      .toMatchObject([{ source_id: "5d", reason: "fallback_budget" }]);
    expect(planRequests(NOW, demand, {
      unavailable_sources: new Map([["fd", "provider_unavailable"], ["5d", "provider_unavailable"]]),
    }, { sources: [fd, fiveD] })).toEqual([]);
  });
});

describe("KeyPool and per-key budget accounting", () => {
  it("invalidates a 401 key, cools a 429 key, and never logs credential values", async () => {
    const keys = [
      { key_id: "fd#1", api_key: "secret-one", env_name: "FD_1", max_per_minute: 2 },
      { key_id: "fd#2", api_key: "secret-two", env_name: "FD_2", max_per_minute: 2 },
    ];
    const configured = source("fd", [{ league_id: "premier_league" }], keys);
    const store = new InMemoryProviderKeyStateStore();
    const log = vi.fn();
    const pool = new KeyPool(configured, store, log);
    await pool.markFailure("fd#1", 401, "401", NOW, null);
    const resetAt = new Date(NOW.getTime() + 60_000);
    await pool.markFailure("fd#2", 429, "429", NOW, resetAt);

    await expect(pool.candidates(NOW)).resolves.toEqual([]);
    await expect(pool.candidates(resetAt)).resolves.toEqual(["fd#2"]);
    expect(await pool.snapshot(NOW)).toMatchObject([
      { key_id: "fd#1", status: "invalid", last_error_code: "401" },
      { key_id: "fd#2", status: "cooldown", cooldown_until: resetAt.toISOString(), last_error_code: "429" },
    ]);
    const logs = JSON.stringify(log.mock.calls);
    expect(logs).not.toContain("secret-one");
    expect(logs).not.toContain("secret-two");
  });

  it("[14.4] advances the attempt dispatch version after a 206 page success so the next page 429 is persisted", async () => {
    const keys = [
      { key_id: "fd#1", api_key: "secret-one", env_name: "FD_1", max_per_minute: 30 },
    ];
    const store = new InMemoryProviderKeyStateStore();
    const pool = new KeyPool(source("fd", [{ league_id: "premier_league" }], keys), store);
    const stale = new KeyPool(source("fd", [{ league_id: "premier_league" }], keys), store);
    const t0 = new Date("2026-10-12T12:00:00.000Z");
    await pool.observeDispatch("fd#1");
    await stale.observeDispatch("fd#1");
    // 第 1 页 206 成功：把库内 updated_at 推进到 t0+1s。
    await pool.markSuccess("fd#1", new Date(t0.getTime() + 1_000));
    expect((await store.get("fd#1"))?.status).toBe("healthy");
    // 第 2 页 429：同一尝试的派发版本已推进到 t0+1s，冷却必须落库。
    const resetAt = new Date(t0.getTime() + 61_000);
    await pool.markFailure("fd#1", 429, "429", new Date(t0.getTime() + 2_000), resetAt);
    expect(await store.get("fd#1")).toMatchObject({ status: "cooldown", cooldown_until: resetAt });
    // 另一个实例在同一次派发上的迟到 401 仍会被条件更新拒绝。
    await stale.markFailure("fd#1", 401, "401", new Date(t0.getTime() + 500), null);
    expect((await store.get("fd#1"))?.status).toBe("cooldown");
  });

  it("keeps the two football-data minute buckets independent and chooses the less-used key", async () => {
    const keys = [
      { key_id: "fd#1", api_key: "secret-one", env_name: "FD_1", max_per_minute: 1 },
      { key_id: "fd#2", api_key: "secret-two", env_name: "FD_2", max_per_minute: 1 },
    ];
    const budget = new ProviderBudget([source("fd", [{ league_id: "premier_league" }], keys)], new InMemoryProviderUsageStore());
    await expect(budget.acquire("fd", SyncJobType.PostFinishVerify, NOW, "fd#1")).resolves.toMatchObject({ allowed: true });
    await expect(budget.acquire("fd", SyncJobType.PostFinishVerify, NOW, "fd#1")).resolves.toMatchObject({ allowed: false, reason: "minute_limit" });
    await expect(budget.acquire("fd", SyncJobType.PostFinishVerify, NOW, "fd#2")).resolves.toMatchObject({ allowed: true });
    await expect(budget.usageForKey("fd", NOW, "fd#1")).resolves.toBe(1);
    await expect(budget.usageForKey("fd", NOW, "fd#2")).resolves.toBe(1);
    await expect(budget.candidateKeys("fd", NOW)).resolves.toEqual(["fd#1", "fd#2"]);
  });
});

describe("ProviderRegistry request selection and diagnostics", () => {
  it("rotates schedule work toward the league with the oldest successful request", async () => {
    const store = new InMemoryProviderLeagueStateStore();
    const registry = new ProviderRegistry({ config: config(source("fd", [
      { league_id: "premier_league" }, { league_id: "la_liga" }, { league_id: "serie_a" },
    ])), leagueStateStore: store, minimumGapMs: 0 });
    await store.markSuccess("fd", "premier_league", SyncJobType.FutureSchedule, new Date(NOW.getTime() - 2 * 60_000));
    await store.markSuccess("fd", "la_liga", SyncJobType.FutureSchedule, new Date(NOW.getTime() - 10 * 60_000));

    await expect(registry.orderLeagues(["premier_league", "la_liga", "serie_a"], SyncJobType.FutureSchedule, NOW))
      .resolves.toEqual(["serie_a", "la_liga", "premier_league"]);
    await expect(registry.dueLeagues(["premier_league", "la_liga", "serie_a"], SyncJobType.FutureSchedule, NOW, 60 * 60_000))
      .resolves.toEqual(["serie_a"]);
    await expect(registry.dueLeagues(["premier_league", "la_liga", "serie_a"], SyncJobType.FutureSchedule, NOW, 0))
      .resolves.toEqual(["serie_a", "la_liga", "premier_league"]);
  });

  it.each([
    { sourceId: "fd" as const, league: "premier_league" as const, apiLeague: "39", ref: "PL", headers: { "x-requests-available-minute": "7", "x-requestcounter-reset": "60" }, expectedRemaining: 7 },
    { sourceId: "bsd" as const, league: "chinese_super_league" as const, apiLeague: "169", ref: "52", headers: { ratelimit: "30;r=17;t=45" }, expectedRemaining: 17 },
    { sourceId: "5d" as const, league: "premier_league" as const, apiLeague: "39", ref: "4160026622", headers: { "x-ratelimit-remaining": "88", "x-ratelimit-reset": "60" }, expectedRemaining: 88 },
    { sourceId: "of" as const, league: "premier_league" as const, apiLeague: "39", ref: "comp_premier_league_eng", headers: { "x-ratelimit-remaining": "39", "x-ratelimit-reset": "60" }, expectedRemaining: 39 },
    { sourceId: "sp" as const, league: "chinese_super_league" as const, apiLeague: "169", ref: "85", headers: { "x-ratelimit-remaining": "77", "x-ratelimit-reset": "60" }, expectedRemaining: 77 },
  ])("records quota and role diagnostics for $sourceId", async ({ sourceId, league, apiLeague, ref, headers, expectedRemaining }) => {
    const configured = source(sourceId, [{ league_id: league, source_league_ref: ref }]);
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify(
      sourceId === "fd" ? { matches: [] }
        : sourceId === "bsd" ? { results: [], next: null }
        : sourceId === "5d" ? { data: [], pagination: { has_more: false } }
        : sourceId === "of" ? { data: [], meta: { pagination: { next_cursor: null } } }
        : { data: [] },
    ), { status: 200, headers: { "content-type": "application/json", ...headers } });
    const registry = new ProviderRegistry({ config: config(configured), budget, fetchImpl, minimumGapMs: 0 });
    await registry.asClient().getFixtures({
      leagueId: apiLeague, season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: NOW,
    });

    expect(registry.lastRequest(sourceId)).toMatchObject({ status: 200, quota_remaining: expectedRemaining });
    await registry.commitPendingLeagueSuccess(SyncJobType.FutureSchedule, NOW);
    const leagueRows = await registry.leagueDiagnostics(sourceId, [SyncJobType.FutureSchedule], NOW);
    expect(leagueRows[0]).toMatchObject({
      league_id: league, source_league_ref: ref, roles: { schedule: "primary" },
      last_success_at: { [SyncJobType.FutureSchedule]: NOW.toISOString() }, daily_request_count: 1,
    });
    if (sourceId === "fd") {
      await expect(registry.keyDiagnostics("fd", NOW)).resolves.toEqual([
        expect.objectContaining({ key_id: "fd#1", minute_used: 1, remote_remaining: expectedRemaining, daily_used: 1, daily_limit: 100 }),
      ]);
    }
  });

  it("records sportapi 403/1010 as the signal used by cloudflare_blocked diagnostics", async () => {
    const configured = source("sp", [{ league_id: "chinese_super_league", source_league_ref: "85" }]);
    const registry = new ProviderRegistry({
      config: config(configured), minimumGapMs: 0,
      fetchImpl: async () => new Response(JSON.stringify({ code: 1010 }), { status: 403, headers: { "content-type": "application/json" } }),
    });
    await expect(registry.asClient().getFixtures({
      leagueId: "169", season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: NOW,
    })).rejects.toMatchObject({ status: 403, providerCode: "1010" });

    expect(registry.lastRequest("sp")).toMatchObject({ status: 403, provider_code: "1010" });
    expect(registry.lastRequest("sp")!.status === 403 || registry.lastRequest("sp")!.provider_code === "1010").toBe(true);
  });

  it("uses one all-league 5d live request for simultaneous league reads", async () => {
    const configured = source("5d", [
      { league_id: "premier_league", source_league_ref: "4160026622" },
      { league_id: "la_liga", source_league_ref: "4212821298" },
    ]);
    let fetchCount = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ data: [
        { id: 1, kickoff_utc: "2026-10-12T12:00:00Z", status: "live", league: { id: "4160026622" }, teams: { home: { id: 1 }, away: { id: 2 } } },
        { id: 2, kickoff_utc: "2026-10-12T12:00:00Z", status: "live", league: { id: "4212821298" }, teams: { home: { id: 3 }, away: { id: 4 } } },
      ], pagination: { has_more: false } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const registry = new ProviderRegistry({ config: config(configured), fetchImpl, minimumGapMs: 0 });
    const query = (leagueId: string) => registry.asClient().getFixtures({
      leagueId, season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.LiveMatch, serverNow: NOW,
    });
    const [premier, laLiga] = await Promise.all([query("39"), query("140")]);

    expect(fetchCount).toBe(1);
    expect(premier.map((fixture) => fixture.fixture.id)).toEqual([1]);
    expect(laLiga.map((fixture) => fixture.fixture.id)).toEqual([2]);
  });

  it("persists cross-midnight 429 cooldown across oneshot restarts, auto-resets rotated keys via fingerprint, and cools WAF 403 (A-S3-07)", async () => {
    const keyStore = new InMemoryProviderKeyStateStore();
    const bsdSource = source("bsd", [{ league_id: "chinese_super_league" }], [
      { key_id: "bsd#1", api_key: "bsd-secret-v1", env_name: "FOOTBALL_PROVIDER_KEY_BSD", max_per_minute: 10 },
    ]);
    const t0 = new Date("2026-10-12T23:50:00.000Z");
    let firstProcessCalls = 0;
    const reg1 = new ProviderRegistry({
      config: config(bsdSource),
      keyStateStore: keyStore,
      budget: new ProviderBudget([bsdSource], new InMemoryProviderUsageStore()),
      now: () => t0,
      fetchImpl: async () => {
        firstProcessCalls += 1;
        return new Response(JSON.stringify({ code: "taster_exhausted" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      },
      minimumGapMs: 0,
    });
    await expect(reg1.asClient().getFixtures({
      leagueId: "169", season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: t0,
    })).rejects.toMatchObject({ providerCode: "taster_exhausted" });
    expect(firstProcessCalls).toBe(1);

    // Simulated new oneshot process: empty in-memory budget, shared persistent keyStateStore.
    let secondProcessCalls = 0;
    const reg2 = new ProviderRegistry({
      config: config(bsdSource),
      keyStateStore: keyStore,
      budget: new ProviderBudget([bsdSource], new InMemoryProviderUsageStore()),
      fetchImpl: async () => {
        secondProcessCalls += 1;
        return new Response(JSON.stringify({ results: [], next: null }), { status: 200 });
      },
      minimumGapMs: 0,
    });
    const beforeMidnight = new Date("2026-10-12T23:55:00.000Z");
    const deferred = await reg2.asClient().getFixtures({
      leagueId: "169", season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: beforeMidnight,
    }).catch((err: unknown) => err);
    expect(deferred).toBeInstanceOf(ProviderBudgetDeferredError);
    expect((deferred as ProviderBudgetDeferredError).retry_at).toEqual(new Date("2026-10-13T00:00:00.000Z"));
    expect(secondProcessCalls).toBe(0);

    // Rotating the env key resets invalid/cooldown state automatically; raw key is never persisted.
    const saved = await keyStore.get("bsd#1");
    expect(saved?.key_fingerprint).toBe(keyFingerprint("bsd-secret-v1"));
    expect(JSON.stringify(saved)).not.toContain("bsd-secret-v1");
    const rotatedPool = new KeyPool(source("bsd", [{ league_id: "chinese_super_league" }], [
      { key_id: "bsd#1", api_key: "bsd-secret-v2", env_name: "FOOTBALL_PROVIDER_KEY_BSD", max_per_minute: 10 },
    ]), keyStore);
    await expect(rotatedPool.candidates(beforeMidnight)).resolves.toEqual(["bsd#1"]);

    // WAF 403/1010 and HTML interstitial trigger temporary exponential cooldown instead of permanent invalid.
    const wafStore = new InMemoryProviderKeyStateStore();
    const wafPool = new KeyPool(source("sp", [{ league_id: "chinese_super_league" }], [
      { key_id: "sp#1", api_key: "sp-secret", env_name: "FOOTBALL_PROVIDER_KEY_SP", max_per_minute: 10 },
    ]), wafStore);
    await wafPool.markFailure("sp#1", 403, "waf_403", t0, null);
    expect((await wafStore.get("sp#1"))?.status).toBe("cooldown");
    await expect(wafPool.candidates(new Date(t0.getTime() + 14 * 60_000))).resolves.toEqual([]);
    await expect(wafPool.candidates(new Date(t0.getTime() + 15 * 60_000))).resolves.toEqual(["sp#1"]);
    // Real auth 401 still invalidates permanently until key rotation.
    await wafPool.markFailure("sp#1", 401, "401", t0, null);
    expect((await wafStore.get("sp#1"))?.status).toBe("invalid");
  });

  it("[CR-20] escalates exponential backoff for any WAF 403 code matched by isWaf403Failure", async () => {
    const wafStore = new InMemoryProviderKeyStateStore();
    const wafPool = new KeyPool(source("sp", [{ league_id: "chinese_super_league" }], [
      { key_id: "sp#1", api_key: "sp-secret", env_name: "FOOTBALL_PROVIDER_KEY_SP", max_per_minute: 10 },
    ]), wafStore);
    const t0 = new Date("2026-10-12T10:00:00.000Z");

    await wafPool.markFailure("sp#1", 403, "cloudflare_1020", t0, null);
    const first = await wafStore.get("sp#1");
    expect(first?.network_errors).toBe(1);
    expect(first?.cooldown_until).toEqual(new Date(t0.getTime() + 15 * 60_000));

    const t1 = new Date(t0.getTime() + 16 * 60_000);
    await wafPool.markFailure("sp#1", 403, "cloudflare_1020", t1, null);
    const second = await wafStore.get("sp#1");
    expect(second?.network_errors).toBe(2);
    expect(second?.cooldown_until).toEqual(new Date(t1.getTime() + 30 * 60_000));
  });

  it("[R4-14] 按 handleId 隔离同进程同 key 并发倒序回调，并以响应接收时刻计算 429 冷却", async () => {
    const store = new InMemoryProviderKeyStateStore();
    const keys = [{ key_id: "fd#1", api_key: "sec-1", env_name: "FD_1", max_per_minute: 30 }];
    const pool = new KeyPool(source("fd", [{ league_id: "premier_league" }], keys), store);
    const readerPool = new KeyPool(source("fd", [{ league_id: "premier_league" }], keys), store);
    const t0 = new Date("2026-10-12T10:00:00.000Z");

    // 同一进程同 key 两个并发句柄 h1、h2 分别观测派发前状态版本。
    await pool.observeDispatch("fd#1", "h1");
    await pool.observeDispatch("fd#1", "h2");
    // h2 先在第 20 秒收到 429（无 Retry-After），落库至少 60s 冷却。
    const resetAt = new Date(t0.getTime() + 80_000);
    await pool.markFailure("fd#1", 429, "429", new Date(t0.getTime() + 20_000), resetAt, "h2");
    // 另一实例在第 79 秒仍禁止派发，第 80 秒允许。
    await expect(readerPool.candidates(new Date(t0.getTime() + 79_000))).resolves.toEqual([]);
    // 较早发出但迟到返回的 h1 成功回调带自身 handleId，不得覆盖 h2 的冷却。
    await pool.markSuccess("fd#1", new Date(t0.getTime() + 10_000), "h1");
    await expect(readerPool.candidates(new Date(t0.getTime() + 79_000))).resolves.toEqual([]);
    await expect(readerPool.candidates(new Date(t0.getTime() + 80_000))).resolves.toEqual(["fd#1"]);
    pool.endDispatch("fd#1", "h1");
    pool.endDispatch("fd#1", "h2");
  });

  it("[R4-14] 本地 429 按响应收到时刻+60s冷却，且持久化失败立即暂停并禁止换 key 或换源降级", async () => {
    const startMs = Date.parse("2026-10-12T10:00:00.000Z");
    let clockMs = startMs;
    const keyStore = new InMemoryProviderKeyStateStore();
    const configured = source("bsd", [{ league_id: "premier_league" }], [
      { key_id: "bsd#1", api_key: "k1", env_name: "K1", max_per_minute: 10 },
    ]);
    const registry = new ProviderRegistry({
      config: config(configured),
      keyStateStore: keyStore,
      budget: new ProviderBudget([configured], new InMemoryProviderUsageStore()),
      now: () => new Date(clockMs),
      minimumGapMs: 0,
      fetchImpl: async () => {
        clockMs += 20_000; // 第 20 秒才收到响应
        return new Response(JSON.stringify({ detail: "rate limit" }), { status: 429 });
      },
    });
    await expect(registry.asClient().getFixtures({
      leagueId: "39", season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: new Date(startMs),
    })).rejects.toMatchObject({ status: 429 });

    // 第 79 秒（10:01:19）仍处于冷却；第 80 秒（10:01:20）才恢复。
    expect((await keyStore.get("bsd#1"))?.cooldown_until).toEqual(new Date(startMs + 80_000));
    const at79 = await registry.asClient().getFixtures({
      leagueId: "39", season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: new Date(startMs + 79_000),
    }).catch((err: unknown) => err);
    expect(at79).toBeInstanceOf(ProviderBudgetDeferredError);
    expect((at79 as ProviderBudgetDeferredError).retry_at).toEqual(new Date(startMs + 80_000));

    // keyStateStore.save 失败时：立即暂停、告警、禁止 failover 到 key2，也不降级到 fallback 源。
    const logs: Array<Record<string, unknown>> = [];
    const primary = source("fd", [{ league_id: "premier_league", schedule: "primary" }], [
      { key_id: "fd#1", api_key: "sec-1", env_name: "FD_1", max_per_minute: 10 },
      { key_id: "fd#2", api_key: "sec-2", env_name: "FD_2", max_per_minute: 10 },
    ]);
    const fallback = source("5d", [{ league_id: "premier_league", schedule: "fallback" }], [
      { key_id: "5d#1", api_key: "sec-5d", env_name: "5D_1", max_per_minute: 10 },
    ]);
    let calledKeys = 0;
    let calledFallback = false;
    const outageStore = {
      get: async () => null,
      list: async () => [],
      save: async () => { throw new Error("pg_persist_failed"); },
    };
    const outageReg = new ProviderRegistry({
      config: config(primary, fallback),
      keyStateStore: outageStore,
      budget: new ProviderBudget([primary, fallback], new InMemoryProviderUsageStore()),
      now: () => new Date(startMs),
      minimumGapMs: 0,
      log: (entry) => logs.push(entry),
      fetchImpl: async (url) => {
        if (String(url).includes("5dollar")) calledFallback = true;
        calledKeys += 1;
        return new Response("too many", { status: 429 });
      },
    });
    const outageErr = await outageReg.asClient().getFixtures({
      leagueId: "39", season: "2026", dateFrom: "2026-10-12", dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule, serverNow: new Date(startMs),
    }).catch((err: unknown) => err);
    expect(outageErr).toBeInstanceOf(ProviderStatePersistenceError);
    expect(calledKeys).toBe(1);
    expect(calledFallback).toBe(false);
    expect(logs).toContainEqual(expect.objectContaining({ diag_code: "DIAG_PROVIDER_KEY_STATE_PERSIST_FAILED", source_id: "fd", key_id: "fd#1" }));
  });

  it("[R4-05] Registry 启动恢复失败时记录告警并调度重试而非静默吞错", async () => {
    const logs: Array<Record<string, unknown>> = [];
    let recoverCalls = 0;
    const ledger = {
      recoverUnsettledQuotaHandles: async () => {
        recoverCalls += 1;
        if (recoverCalls === 1) throw new Error("db_temporarily_unavailable");
        return 1;
      },
    } as unknown as CollectorLedger;
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      ledger,
    });
    const bsdRemote = {
      ...source("bsd", [{ league_id: "premier_league" }], [
        { key_id: "bsd#1", api_key: "", env_name: "BSD_1", max_per_minute: 10 },
      ]),
      remote: true,
    };
    new ProviderRegistry({
      config: { ...config(bsdRemote), remote: true },
      budget: new ProviderBudget([bsdRemote], new InMemoryProviderUsageStore()),
      remoteClient,
      log: (entry) => logs.push(entry),
      recoveryRetryDelayMs: 15,
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(recoverCalls).toBeGreaterThanOrEqual(2);
    expect(logs).toContainEqual(expect.objectContaining({
      diag_code: "DIAG_COLLECTOR_QUOTA_RECOVERY_FAILED",
      event: "collector_quota_recovery_failed",
    }));
  });

  it("[P1-6] pool.markFailure 持久化失败时，scope=source 限流仍必须尝试落库 source:<id>", async () => {
    const t0 = new Date("2026-10-12T10:00:00.000Z");
    const savedKeys: string[] = [];
    const mixedStore = {
      get: async () => null,
      list: async () => [],
      save: async (state: { key_id: string }) => {
        savedKeys.push(state.key_id);
        if (state.key_id === "bsd#1") throw new Error("key_row_write_failed");
        return true;
      },
    };
    const bsdRemote = {
      ...source("bsd", [{ league_id: "premier_league" }], [
        { key_id: "bsd#1", api_key: "", env_name: "BSD_1", max_per_minute: 10 },
      ]),
      remote: true,
    };
    const budget = new ProviderBudget([bsdRemote], new InMemoryProviderUsageStore(), undefined, { keyStateStore: mixedStore });
    const fakeRemoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { request_id: string; attempt_id: string; node: "B"; provider: "bsd" };
        return new Response(JSON.stringify({
          protocol: 1,
          request_id: body.request_id,
          attempt_id: body.attempt_id,
          node: "B",
          provider: "bsd",
          ok: false,
          execution: "none",
          calls: 0,
          observed_at: t0.toISOString(),
          elapsed_ms: 1,
          upstream_ms: 1,
          complete: false,
          data: null,
          error: { code: "P_RATE_LIMIT", stage: "upstream", upstream_status: 429, retry_after_ms: 30_000 },
          next_cursor: null,
          rate_limit: { remaining: 0, reset_at: new Date(t0.getTime() + 30_000).toISOString(), scope: "source" },
          cache_status: null,
        }), { status: 502 });
      }) as unknown as typeof fetch,
    });
    const registry = new ProviderRegistry({
      config: { ...config(bsdRemote), remote: true },
      budget,
      keyStateStore: mixedStore,
      remoteClient: fakeRemoteClient,
      now: () => t0,
      minimumGapMs: 0,
    });
    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-12",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: t0,
    })).rejects.toMatchObject({ name: "ProviderStatePersistenceError" });
    expect(savedKeys).toContain("bsd#1");
    expect(savedKeys).toContain("source:bsd");
  });
});
