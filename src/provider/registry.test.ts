import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncJobType } from "../domain/enums.js";
import type { Match, MatchProviderMapping } from "../domain/types.js";
import { createDueMatchObserver } from "../application/due-match-observer.js";
import { InMemoryProviderUsageStore, ProviderBudget, ProviderBudgetDeferredError, ProviderBudgetDeniedError } from "./budget.js";
import { InMemoryProviderKeyStateStore } from "./key-pool.js";
import { InMemoryProviderLeagueStateStore } from "./league-state.js";
import { FiveDollarAdapter } from "./fivedollar-adapter.js";
import { OpenFootAdapter } from "./openfoot-adapter.js";
import { ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "./http.js";
import { RemoteCollectorClient } from "./remote-client.js";
import { loadProviderSources as loadProviderSourcesBase, type ProviderSourcesConfig } from "./sources.js";

function loadProviderSources(env: Record<string, string | undefined>): ProviderSourcesConfig {
  const config = loadProviderSourcesBase(env);
  return {
    ...config,
    sources: config.sources.map((source) => source.source_id === "fd"
      ? { ...source, leagues: source.leagues.map((league) => ({
          ...league,
          roles: { schedule: "primary", kickoff: "primary", live: "secondary", result: "primary", reconcile: "reconcile" },
        })) }
      : source),
  };
}
import { ProviderRegistry } from "./registry.js";

function createResultComparisonRegistry() {
  const config = loadProviderSources({
    FOOTBALL_PROVIDER_SOURCES: "fd,of",
    FOOTBALL_PROVIDER_KEY_FD_1: "fd-key-only",
    FOOTBALL_PROVIDER_KEY_OF: "of-key-only",
  });
  const requests: URL[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    requests.push(url);
    const body = url.hostname === "openfootapi.com"
      ? { data: [], meta: { pagination: { next_cursor: null } } }
      : { matches: [] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    registry: new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }),
    requests,
  };
}

describe("ProviderRegistry", () => {
  afterEach(() => vi.restoreAllMocks());

  it("恢复任务的主源预算拒绝直接上报，不自动回退", async () => {
    const config = loadProviderSources({ FOOTBALL_PROVIDER_SOURCES: "fd,of", FOOTBALL_PROVIDER_KEY_FD_1: "fd-key", FOOTBALL_PROVIDER_KEY_OF: "of-key" });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    vi.spyOn(budget, "acquire").mockResolvedValue({ allowed: false, reason: "day_limit" });
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new ProviderRegistry({ config, budget, fetchImpl, minimumGapMs: 0 }).asClient();
    await expect(client.getFixtures({ leagueId: "39", season: "2026", dateFrom: "2026-10-10", dateTo: "2026-10-10", jobType: SyncJobType.StaleRecovery, serverNow: new Date("2026-10-11T12:00:00Z") })).rejects.toBeInstanceOf(ProviderBudgetDeniedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("orders comparison sources by role and reports skipped budget requests", () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "sp,of,5d,bsd,fd",
      FOOTBALL_PROVIDER_KEY_SP: "sp-test",
      FOOTBALL_PROVIDER_KEY_OF: "of-test",
      FOOTBALL_PROVIDER_KEY_5D: "5d-test",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-test",
      FOOTBALL_PROVIDER_KEY_FD: "fd-test",
    });
    const log = vi.fn();
    const client = new ProviderRegistry({ config, log }).asClient();
    expect(client.getResultComparisonSources("premier_league")).toEqual([
      { sourceId: "of", role: "secondary" }, { sourceId: "bsd", role: "secondary" },
    ]);
    expect(client.getResultComparisonSources("chinese_super_league")).toEqual([
      { sourceId: "5d", role: "secondary" }, { sourceId: "of", role: "secondary" }, { sourceId: "sp", role: "fallback" },
    ]);
    client.recordComparisonSkipped("of", "chinese_super_league", new ProviderBudgetDeniedError("day_limit"));
    expect(log).toHaveBeenCalledWith({
      event: "provider_comparison_skipped", diag_code: "DIAG_PROVIDER_FALLBACK_ACTIVE",
      source_id: "of", league_id: "chinese_super_league", reason: "day_limit",
    });
  });

  it("charges each OpenFoot reconcile page to the reconcile pool", async () => {
    const config = loadProviderSources({ FOOTBALL_PROVIDER_SOURCES: "of", FOOTBALL_PROVIDER_KEY_OF: "test-key", FOOTBALL_SYNC_PROFILE: "test" });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const acquire = vi.spyOn(budget, "acquire");
    let pages = 0;
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ data: [], meta: { pagination: { next_cursor: ++pages === 1 ? "next" : null } } }), { status: 200 });
    const client = new ProviderRegistry({ config, budget, fetchImpl, minimumGapMs: 0 }).asClient();
    const now = new Date("2026-10-11T12:00:00.000Z");

    await client.getFixturesFromSource("of", { leagueId: "39", season: "2026", dateFrom: "2026-10-11", dateTo: "2026-10-11", jobType: SyncJobType.ProviderReconcile, serverNow: now });

    expect(pages).toBe(2);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquire).toHaveBeenNthCalledWith(1, "of", SyncJobType.ProviderReconcile, now, expect.any(String), expect.any(String));
    expect(acquire).toHaveBeenNthCalledWith(2, "of", SyncJobType.ProviderReconcile, now, expect.any(String), expect.any(String));
  });

  it("labels historical reconcile observations with their requested season", async () => {
    const config = loadProviderSources({ FOOTBALL_PROVIDER_SOURCES: "of", FOOTBALL_PROVIDER_KEY_OF: "test-key" });
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
      data: [{ id: "old", competitionId: "comp_premier_league_eng", kickoffAt: "2024-10-01T12:00:00Z", status: "finished", homeTeam: { id: "h" }, awayTeam: { id: "a" }, score: { home: 1, away: 0 } }],
      meta: { pagination: { next_cursor: null } },
    }), { status: 200 });
    const client = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }).asClient();
    const fixtures = await client.getFixturesFromSource("of", { leagueId: "39", season: "2024", dateFrom: "2024-10-01", dateTo: "2024-10-01", jobType: SyncJobType.ProviderReconcile, serverNow: new Date("2026-10-01T12:00:00Z") });
    expect(fixtures[0]?.league.season).toBe("2024/25");
  });

  it("旧赛季对账按目标季发送 OpenFoot 日期请求", async () => {
    const { registry, requests } = createResultComparisonRegistry();
    await registry.asClient().getFixturesFromSource("of", { leagueId: "39", season: "2023", seasonId: "2023_2024", dateFrom: "2026-10-01", dateTo: "2026-10-01", jobType: SyncJobType.ProviderReconcile, serverNow: new Date("2026-10-01T12:00:00Z") });
    expect(requests[0]?.searchParams.get("season")).toBe("2023/24");
  });

  it("routes each league to its own adapter and authentication key", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd,bsd",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key-only",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const requests: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, headers: new Headers(init?.headers) });
      return new Response(JSON.stringify(url.includes("events/") ? { count: 0, next: null, results: [] } : { matches: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new ProviderRegistry({ config, fetchImpl }).asClient();

    await client.getFixtures({ leagueId: "39", season: "2026", dateFrom: "2026-10-10", dateTo: "2026-10-12" });
    await client.getFixtures({ leagueId: "169", season: "2026", dateFrom: "2026-10-10", dateTo: "2026-10-12" });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toContain("/competitions/PL/matches?");
    expect(requests[0]?.headers.get("X-Auth-Token")).toBe("fd-key-only");
    expect(requests[0]?.headers.get("Authorization")).toBeNull();
    expect(requests[1]?.url).toContain("/events/?league_id=52");
    expect(requests[1]?.headers.get("Authorization")).toBe("Token bsd-key-only");
    expect(requests[1]?.headers.get("X-Auth-Token")).toBeNull();
  });

  it("returns null for a league without a configured source", () => {
    const config = loadProviderSources({ FOOTBALL_PROVIDER_SOURCES: "" });
    expect(new ProviderRegistry({ config }).forLeague("premier_league")).toBeNull();
  });

  it("applies each live source's configured polling interval", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd,bsd",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key-only",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      return new Response(JSON.stringify(url.includes("events/") ? { count: 0, next: null, results: [] } : { matches: [] }), { status: 200 });
    };
    const client = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }).asClient();
    const start = new Date("2026-10-11T12:00:00.000Z");
    const poll = (leagueId: string, afterMinutes: number) => client.getFixtures({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.LiveMatch,
      serverNow: new Date(start.getTime() + afterMinutes * 60_000),
    });

    await Promise.all([poll("39", 0), poll("169", 0)]);
    await Promise.all([poll("39", 2), poll("169", 2)]);
    await Promise.all([poll("39", 5), poll("169", 5)]);
    await Promise.all([poll("39", 10), poll("169", 10)]);

    expect(requests).toHaveLength(5);
    expect(requests.filter((url) => url.includes("/events/"))).toHaveLength(3);
    expect(requests.filter((url) => url.includes("/competitions/PL/"))).toHaveLength(2);
  });

  it("stops before a request when BSD reports no remaining quota", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    let requestCount = 0;
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json", "RateLimit": "requests; r=0; t=300" },
      });
    };
    const client = new ProviderRegistry({ config, fetchImpl, budget, minimumGapMs: 0 }).asClient();
    const query = {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date("2026-10-11T12:00:00.000Z"),
    };

    await client.getFixtures(query);
    await expect(client.getFixtures(query)).rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    expect(requestCount).toBe(1);
  });

  it("holds BSD requests until UTC midnight after taster_exhausted", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    let requestCount = 0;
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({ code: "taster_exhausted" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new ProviderRegistry({ config, fetchImpl, budget }).asClient();
    const query = {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date("2026-10-11T23:59:00.000Z"),
    };

    await expect(client.getFixtures(query)).rejects.toMatchObject({
      status: 429,
      providerCode: "taster_exhausted",
    });
    await expect(client.getFixtures(query)).rejects.toMatchObject({
      name: "ProviderBudgetDeferredError",
      retry_at: new Date("2026-10-12T00:00:00.000Z"),
    });
    expect(requestCount).toBe(1);
  });

  it("advances league completion only after the batch is committed", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key-only",
    });
    const leagueStateStore = new InMemoryProviderLeagueStateStore();
    const now = new Date("2026-10-11T12:00:00.000Z");
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ matches: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      leagueStateStore,
      minimumGapMs: 0,
    });

    await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    });
    await expect(
      leagueStateStore.get("fd", "premier_league", SyncJobType.FutureSchedule),
    ).resolves.toBeNull();

    await registry.commitPendingLeagueSuccess(SyncJobType.FutureSchedule, now);
    await expect(
      leagueStateStore.get("fd", "premier_league", SyncJobType.FutureSchedule),
    ).resolves.toMatchObject({ last_success_at: now });
  });

  it("does not advance fixture league completion after team success when fixture loading fails", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key-only",
    });
    const leagueStateStore = new InMemoryProviderLeagueStateStore();
    const now = new Date("2026-10-11T12:00:00.000Z");
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return new Response(JSON.stringify({ matches: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("fixture load unavailable");
    };
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      leagueStateStore,
      minimumGapMs: 0,
      sleepImpl: async () => {},
    });
    const client = registry.asClient();

    await client.getTeams({
      leagueId: "39",
      season: "2026",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    });
    await expect(client.getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    })).rejects.toThrow();
    registry.discardPendingLeagueSuccess(SyncJobType.FutureSchedule);
    await expect(
      leagueStateStore.get("fd", "premier_league", SyncJobType.FutureSchedule),
    ).resolves.toBeNull();
  });

  it("holds BSD requests for Retry-After after rate_limited", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    let requestCount = 0;
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({ code: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json", "Retry-After": "60" },
      });
    };
    const client = new ProviderRegistry({ config, fetchImpl, budget }).asClient();
    const query = {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(),
    };

    await expect(client.getFixtures(query)).rejects.toMatchObject({
      status: 429,
      providerCode: "rate_limited",
    });
    await expect(client.getFixtures(query)).rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    expect(requestCount).toBe(1);
  });

  it("5d live request success does not advance league completion before the batch commits", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
    });
    const leagueStateStore = new InMemoryProviderLeagueStateStore();
    const now = new Date("2026-10-11T12:00:00.000Z");
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({
        data: [{
          id: 9001,
          league: { id: "4160026622", name: "Premier League" },
          teams: { home: { id: 1, name: "Home" }, away: { id: 2, name: "Away" } },
          goals: { home: 1, away: 0 },
          status: "live",
          status_code: "first_half",
          kickoff_utc: "2026-10-11T11:00:00.000Z",
          round: 1,
        }],
        pagination: { has_more: false },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      leagueStateStore,
      minimumGapMs: 0,
    });

    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.LiveMatch,
      serverNow: now,
    })).resolves.toHaveLength(1);
    expect(requestCount).toBe(1);
    await expect(
      leagueStateStore.get("5d", "premier_league", SyncJobType.LiveMatch),
    ).resolves.toBeNull();

    await registry.commitPendingLeagueSuccess(SyncJobType.LiveMatch, now);
    await expect(
      leagueStateStore.get("5d", "premier_league", SyncJobType.LiveMatch),
    ).resolves.toMatchObject({ last_success_at: now });
  });

  it("distributes one 5d live response to every league in the same tick", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
    });
    const leagueStateStore = new InMemoryProviderLeagueStateStore();
    const now = new Date("2026-10-11T12:00:00.000Z");
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({
        data: [
          {
            id: 9001,
            league: { id: "4160026622", name: "Premier League" },
            teams: { home: { id: 1, name: "Home" }, away: { id: 2, name: "Away" } },
            goals: { home: 1, away: 0 },
            status: "live",
            status_code: "first_half",
            kickoff_utc: "2026-10-11T11:00:00.000Z",
            round: 1,
          },
          {
            id: 9002,
            league: { id: "4212821298", name: "La Liga" },
            teams: { home: { id: 3, name: "Home 2" }, away: { id: 4, name: "Away 2" } },
            goals: { home: 0, away: 0 },
            status: "live",
            status_code: "first_half",
            kickoff_utc: "2026-10-11T11:30:00.000Z",
            round: 1,
          },
        ],
        pagination: { has_more: false },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      leagueStateStore,
      minimumGapMs: 0,
    });
    const client = registry.asClient();
    const query = (leagueId: string) => ({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.LiveMatch,
      serverNow: now,
    });

    await expect(client.getFixtures(query("39"))).resolves.toHaveLength(1);
    const laLiga = await client.getFixtures(query("140"));
    expect(laLiga).toHaveLength(1);
    expect(String(laLiga[0]?.league.id)).toBe("4212821298");
    expect(requestCount).toBe(1);

    await expect(
      leagueStateStore.get("5d", "premier_league", SyncJobType.LiveMatch),
    ).resolves.toBeNull();
    await expect(
      leagueStateStore.get("5d", "la_liga", SyncJobType.LiveMatch),
    ).resolves.toBeNull();

    await registry.commitPendingLeagueSuccess(SyncJobType.LiveMatch, now);
    await expect(
      leagueStateStore.get("5d", "premier_league", SyncJobType.LiveMatch),
    ).resolves.toMatchObject({ last_success_at: now });
    await expect(
      leagueStateStore.get("5d", "la_liga", SyncJobType.LiveMatch),
    ).resolves.toMatchObject({ last_success_at: now });
  });

  it("5d LiveMatch 改用 24 小时合并窗口（不带 status=live），保留 tick 内缓存与分联赛分发 (CR-V03-04)", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const now = new Date("2026-10-11T12:00:00.000Z");
    const requests: URL[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(new URL(rawUrl));
      return new Response(JSON.stringify({
        data: [
          {
            id: 9001,
            league: { id: "4160026622", name: "Premier League" },
            teams: { home: { id: 1, name: "Home" }, away: { id: 2, name: "Away" } },
            goals: { home: 2, away: 1 },
            status: "finished",
            status_code: "full",
            kickoff_utc: "2026-10-11T09:00:00.000Z",
            round: 1,
          },
          {
            id: 9002,
            league: { id: "4212821298", name: "La Liga" },
            teams: { home: { id: 3, name: "Home 2" }, away: { id: 4, name: "Away 2" } },
            goals: { home: 0, away: 0 },
            status: "in_play",
            status_code: "23",
            kickoff_utc: "2026-10-11T11:30:00.000Z",
            round: 1,
          },
        ],
        pagination: { has_more: false },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const mergedSpy = vi.spyOn(FiveDollarAdapter.prototype, "fetchMergedWindowFixtures");
    const liveSpy = vi.spyOn(FiveDollarAdapter.prototype, "fetchLiveFixtures");
    const client = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }).asClient();
    const query = (leagueId: string, serverNow = now) => ({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.LiveMatch,
      serverNow,
    });

    const epl = await client.getFixtures(query("39"));
    const laLiga = await client.getFixtures(query("140"));

    expect(epl.map((f) => f.fixture.id)).toEqual([9001]);
    expect(laLiga.map((f) => f.fixture.id)).toEqual([9002]);
    expect(mergedSpy).toHaveBeenCalledTimes(1);
    expect(liveSpy).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get("status")).toBeNull();
    expect(requests[0]!.searchParams.get("start_time")).toBe(String(Math.floor((now.getTime() - 6 * 3_600_000) / 1000)));
    expect(requests[0]!.searchParams.get("end_time")).toBe(String(Math.floor((now.getTime() + 18 * 3_600_000) / 1000)));

    await client.getFixtures(query("39", new Date(now.getTime() + 5 * 60_000)));
    expect(mergedSpy).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(2);
  });

  it("isolates live_match cooldown per league for fd when 5d is not configured", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD_1: "fd-key-1",
      FOOTBALL_SYNC_PROFILE: "prod",
    });
    const now = new Date("2026-10-11T12:00:00.000Z");
    let requestCount = 0;
    const fetchImpl: typeof fetch = async (input) => {
      requestCount += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const competition = url.includes("/competitions/PD/") ? "PD" : "PL";
      return new Response(JSON.stringify({
        matches: [{
          id: competition === "PL" ? 1001 : 1002,
          utcDate: "2026-10-11T11:30:00Z",
          status: "IN_PLAY",
          matchday: 8,
          homeTeam: { id: 10, name: "Home" },
          awayTeam: { id: 11, name: "Away" },
          score: { fullTime: { home: 1, away: 0 }, halfTime: { home: 1, away: 0 } },
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const client = registry.asClient();
    const query = (leagueId: string, serverNow = now) => ({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.LiveMatch,
      serverNow,
    });

    const epl = await client.getFixtures(query("39"));
    const laLiga = await client.getFixtures(query("140"));
    expect(epl).toHaveLength(1);
    expect(laLiga).toHaveLength(1);
    expect(requestCount).toBe(2);

    // Same league within the 5-minute prod cooldown is still throttled.
    await expect(client.getFixtures(query("39", new Date(now.getTime() + 60_000)))).resolves.toEqual([]);
    expect(requestCount).toBe(2);
  });

  it("calls the result secondary adapter once per requested date", async () => {
    const adapterCall = vi.spyOn(OpenFootAdapter.prototype, "fetchFixturesByDateRange");
    const { registry, requests } = createResultComparisonRegistry();
    const secondaryDates = ["2026-10-10", "2026-10-12"];

    await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-10",
      dateTo: "2026-10-12",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: new Date("2026-10-13T12:00:00.000Z"),
    });

    expect(adapterCall).not.toHaveBeenCalled();
    for (const date of secondaryDates) {
      await registry.asClient().getFixturesFromSource("of", {
        leagueId: "39", season: "2026", dateFrom: date, dateTo: date,
        jobType: SyncJobType.PostFinishVerify, serverNow: new Date("2026-10-13T12:00:00.000Z"),
      });
    }

    expect(adapterCall.mock.calls.map(([, dateFrom, dateTo]) => [dateFrom, dateTo])).toEqual(
      secondaryDates.map((date) => [date, date]),
    );
    expect(requests.filter((url) => url.hostname === "openfootapi.com").map((url) => url.searchParams.get("date")))
      .toEqual(secondaryDates);
  });

  it("keeps a single result secondary range call per range query", async () => {
    const adapterCall = vi.spyOn(OpenFootAdapter.prototype, "fetchFixturesByDateRange");
    const { registry, requests } = createResultComparisonRegistry();

    await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-10",
      dateTo: "2026-10-12",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: new Date("2026-10-13T12:00:00.000Z"),
    });

    expect(adapterCall).not.toHaveBeenCalled();
    await registry.asClient().getFixturesFromSource("of", {
      leagueId: "39", season: "2026", dateFrom: "2026-10-10", dateTo: "2026-10-12",
      jobType: SyncJobType.PostFinishVerify, serverNow: new Date("2026-10-13T12:00:00.000Z"),
    });

    expect(adapterCall).toHaveBeenCalledTimes(1);
    expect(adapterCall.mock.calls.map(([, dateFrom, dateTo]) => [dateFrom, dateTo])).toEqual([
      ["2026-10-10", "2026-10-12"],
    ]);
    expect(requests.filter((url) => url.hostname === "openfootapi.com").map((url) => url.searchParams.get("date")))
      .toEqual(["2026-10-10", "2026-10-11", "2026-10-12"]);
  });

  it("falls back to fd across all remaining European leagues in the same tick when 5d live fails (A-S3-06)", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd,5d",
      FOOTBALL_PROVIDER_KEY_FD_1: "fd-key-1",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-1",
      FOOTBALL_SYNC_LEAGUES: "premier_league,la_liga",
    });
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      if (url.includes("5dollarfootballapi")) {
        return new Response("upstream error", { status: 500 });
      }
      const matchId = url.includes("/competitions/PL/") ? 101 : 202;
      return new Response(JSON.stringify({
        matches: [{
          id: matchId,
          utcDate: "2026-10-11T11:30:00Z",
          status: "IN_PLAY",
          matchday: 8,
          homeTeam: { id: 10, name: "Home" },
          awayTeam: { id: 11, name: "Away" },
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const now = new Date("2026-10-11T12:00:00.000Z");
    registry.beginTickCache();
    try {
      const client = registry.asClient();
      const epl = await client.getFixtures({
        leagueId: "39", season: "2026", dateFrom: "2026-10-11", dateTo: "2026-10-11",
        jobType: SyncJobType.LiveMatch, serverNow: now,
      });
      const laLiga = await client.getFixtures({
        leagueId: "140", season: "2026", dateFrom: "2026-10-11", dateTo: "2026-10-11",
        jobType: SyncJobType.LiveMatch, serverNow: now,
      });
      expect(epl.map((item) => item.fixture.id)).toEqual([101]);
      expect(laLiga.map((item) => item.fixture.id)).toEqual([202]);
      expect(requests.filter((u) => u.includes("5dollarfootballapi"))).toHaveLength(1);
    } finally {
      registry.endTickCache();
    }
  });

  it("uses fallback on budget denial and throws ProviderBudgetDeferredError when no fallback remains on PostFinishVerify (A-S3-06)", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd,of",
      FOOTBALL_PROVIDER_KEY_FD_1: "fd-key-1",
      FOOTBALL_PROVIDER_KEY_OF: "of-key-1",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");
    const fdReset = new Date("2026-10-11T12:05:00.000Z");
    const ofReset = new Date("2026-10-11T12:15:00.000Z");
    budget.pauseSource("fd", fdReset, "rate_limited");
    const fetchImpl: typeof fetch = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "of-1", competitionId: "comp_premier_league_eng", kickoffAt: "2026-10-11T10:00:00Z", status: "finished", homeTeam: { id: "h" }, awayTeam: { id: "a" }, score: { home: 1, away: 0 } }],
      meta: { pagination: { next_cursor: null } },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new ProviderRegistry({ config, budget, fetchImpl, minimumGapMs: 0 }).asClient();

    // Primary fd in cooldown -> PostFinishVerify falls back to secondary of.
    const fromFallback = await client.getFixtures({
      leagueId: "39", season: "2026", dateFrom: "2026-10-11", dateTo: "2026-10-11",
      jobType: SyncJobType.PostFinishVerify, serverNow: now,
    });
    expect(fromFallback.map((item) => item.fixture.id)).toEqual(["of-1"]);

    // When all fallback sources are also in cooldown -> throws ProviderBudgetDeferredError, never returns [].
    budget.pauseSource("of", ofReset, "rate_limited");
    await expect(client.getFixtures({
      leagueId: "39", season: "2026", dateFrom: "2026-10-11", dateTo: "2026-10-11",
      jobType: SyncJobType.PostFinishVerify, serverNow: now,
    })).rejects.toMatchObject({ name: "ProviderBudgetDeferredError", retry_at: ofReset });
  });

  it("[CR-09] 单联赛 400/404 不标记整个源当前 tick 不可用，同源其他联赛仍正常拉取", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD_1: "fd-key-1",
      FOOTBALL_SYNC_LEAGUES: "premier_league,la_liga",
    });
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/PL/")) {
        return new Response(JSON.stringify({ message: "season not published" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ matches: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    registry.beginTickCache();
    try {
      const client = registry.asClient();
      const now = new Date("2026-06-15T00:00:00.000Z");
      await expect(client.getSeasonFixtures({
        leagueId: "39",
        season: "2026",
        jobType: SyncJobType.FullScheduleVerify,
        serverNow: now,
      })).rejects.toMatchObject({ status: 404 });

      await expect(client.getSeasonFixtures({
        leagueId: "140",
        season: "2026",
        jobType: SyncJobType.FullScheduleVerify,
        serverNow: now,
      })).resolves.toEqual([]);
    } finally {
      registry.endTickCache();
    }
  });

  it("[CR-10] 401/403 触发同源 KeyPool failover，而 ProviderDataError 不重试也不计入 network_errors", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD_1: "fd-key-1",
      FOOTBALL_PROVIDER_KEY_FD_2: "fd-key-2",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    let mode: "failover_401" | "bad_json" = "failover_401";
    const usedTokens: string[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      const headers = new Headers(init?.headers);
      const token = headers.get("X-Auth-Token") ?? "";
      usedTokens.push(token);
      if (mode === "bad_json") {
        return new Response("<html>not json</html>", { status: 200, headers: { "content-type": "application/json" } });
      }
      if (token === "fd-key-1") {
        return new Response(JSON.stringify({ message: "invalid token" }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ matches: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, minimumGapMs: 0 });
    const now = new Date("2026-10-11T12:00:00.000Z");

    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    })).resolves.toEqual([]);
    expect(usedTokens).toEqual(["fd-key-1", "fd-key-2"]);
    expect((await keyStateStore.get("fd#1"))?.status).toBe("invalid");

    usedTokens.length = 0;
    mode = "bad_json";
    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    })).rejects.toMatchObject({ name: "ProviderDataError" });
    expect(usedTokens).toHaveLength(1);
    expect((await keyStateStore.get("fd#2"))?.network_errors).toBe(0);
  });

  it("sp 429 且无 reset 头时冷却到次月 1 日", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "sp",
      FOOTBALL_PROVIDER_KEY_SP: "sp-key-only",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const serverNow = new Date("2026-12-15T10:00:00Z");
    const fetchImpl: typeof fetch = async () => new Response("quota", { status: 429 });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, minimumGapMs: 0 });

    await expect(registry.asClient().getFixturesFromSource("sp", {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow,
    })).rejects.toMatchObject({ status: 429 });

    expect((await keyStateStore.get("sp#1"))?.cooldown_until?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("sp 429 带 x-ratelimit-month-reset 时冷却到响应头时间", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "sp",
      FOOTBALL_PROVIDER_KEY_SP: "sp-key-only",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const resetUnix = 1_798_848_000;
    const fetchImpl: typeof fetch = async () => new Response("quota", {
      status: 429,
      headers: { "x-ratelimit-month-reset": String(resetUnix) },
    });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, minimumGapMs: 0 });

    await expect(registry.asClient().getFixturesFromSource("sp", {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date("2026-12-15T10:00:00Z"),
    })).rejects.toMatchObject({ status: 429 });

    expect((await keyStateStore.get("sp#1"))?.cooldown_until?.toISOString()).toBe("2027-01-02T00:00:00.000Z");
  });

  it("sp 429 同时带短周期 retry-after 与 x-ratelimit-month-reset 时仍按月底熔断 (CR-V03-12)", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "sp",
      FOOTBALL_PROVIDER_KEY_SP: "sp-key-only",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const monthResetUnix = 1_798_848_000;
    const serverNow = new Date("2026-12-15T10:00:00Z");
    const fetchImpl: typeof fetch = async () => new Response("quota", {
      status: 429,
      headers: {
        "retry-after": "60",
        "x-ratelimit-reset": "60",
        "x-ratelimit-month-remaining": "0",
        "x-ratelimit-month-reset": String(monthResetUnix),
      },
    });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, minimumGapMs: 0 });

    await expect(registry.asClient().getFixturesFromSource("sp", {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow,
    })).rejects.toMatchObject({ status: 429 });

    expect((await keyStateStore.get("sp#1"))?.cooldown_until?.toISOString()).toBe("2027-01-02T00:00:00.000Z");
  });

  it("sp 429 仅带短周期 retry-after 无月重置头时至少熔断到次月 1 日 (CR-V03-12)", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "sp",
      FOOTBALL_PROVIDER_KEY_SP: "sp-key-only",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const serverNow = new Date("2026-12-15T10:00:00Z");
    const fetchImpl: typeof fetch = async () => new Response("quota", {
      status: 429,
      headers: { "retry-after": "60" },
    });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, minimumGapMs: 0 });

    await expect(registry.asClient().getFixturesFromSource("sp", {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow,
    })).rejects.toMatchObject({ status: 429 });

    expect((await keyStateStore.get("sp#1"))?.cooldown_until?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("sp 200 且月额剩余为 0 时仍返回数据并冷却到次月", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "sp",
      FOOTBALL_PROVIDER_KEY_SP: "sp-key-only",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const log = vi.fn();
    const serverNow = new Date("2026-12-15T10:00:00Z");
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
      data: [{
        id: 9001,
        league_id: "85",
        kickoff_utc: "2026-12-15T12:00:00Z",
        status: "FT",
        home_team: "Home",
        away_team: "Away",
        home_id: 10,
        away_id: 20,
        home_score: 2,
        away_score: 1,
        season: "2026",
      }],
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-month-remaining": "0",
      },
    });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, log, minimumGapMs: 0 });

    const fixtures = await registry.asClient().getFixturesFromSource("sp", {
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow,
    });

    expect(fixtures).toMatchObject([{ provider: "sportapi", fixture: { id: 9001 } }]);
    expect((await keyStateStore.get("sp#1"))?.cooldown_until?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(log).toHaveBeenCalledWith({
      event: "provider_source_month_exhausted",
      source_id: "sp",
      key_id: "sp#1",
      disabled_until: "2027-01-01T00:00:00.000Z",
      month_remaining: 0,
    });
  });

  it("5d 429 仍冷却到下一分钟", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
    });
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const serverNow = new Date("2026-12-15T10:00:00Z");
    const fetchImpl: typeof fetch = async () => new Response("quota", { status: 429 });
    const registry = new ProviderRegistry({ config, keyStateStore, fetchImpl, minimumGapMs: 0 });

    await expect(registry.asClient().getFixturesFromSource("5d", {
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow,
    })).rejects.toMatchObject({ status: 429 });

    expect((await keyStateStore.get("5d#1"))?.cooldown_until?.toISOString()).toBe("2026-12-15T10:01:00.000Z");
  });
  it("到期轮询以 PostFinishVerify 查询 5d 日期区间且不带 status=live", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const requests: URL[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(new URL(rawUrl));
      return new Response(JSON.stringify({ data: [], pagination: { has_more: false } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const observe = createDueMatchObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async () => [{
            match_id: "00000000-0000-4000-8000-000000000901",
            provider: "5dollar",
            provider_match_id: "9001",
          } as MatchProviderMapping],
        },
      },
      client: new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }).asClient(),
      serverNow: new Date("2026-10-11T12:00:00.000Z"),
    });

    await observe({
      match_id: "00000000-0000-4000-8000-000000000901",
      league_id: "premier_league",
      season_id: "2026_2027",
      kickoff_at: new Date("2026-10-11T11:00:00.000Z"),
    } as Match);

    expect(requests.length).toBeGreaterThan(0);
    for (const url of requests) {
      expect(url.searchParams.get("status")).toBeNull();
      expect(url.searchParams.has("start_time")).toBe(true);
      expect(url.searchParams.has("end_time")).toBe(true);
    }
  });

  it("到期轮询 PostFinishVerify 用 5d 合并窗口且同 tick 只请求一次、下个 tick 重新请求", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const now = new Date("2026-10-11T12:00:00.000Z");
    let requestCount = 0;
    const fetchImpl: typeof fetch = async () => {
      requestCount += 1;
      return new Response(JSON.stringify({
        data: [
          {
            id: 9001,
            league: { id: "4160026622", name: "Premier League" },
            teams: { home: { id: 1, name: "Home" }, away: { id: 2, name: "Away" } },
            goals: { home: 1, away: 0 },
            status: "finished",
            status_code: "FT",
            kickoff_utc: "2026-10-11T11:00:00.000Z",
            round: 1,
          },
          {
            id: 9002,
            league: { id: "4212821298", name: "La Liga" },
            teams: { home: { id: 3, name: "Home 2" }, away: { id: 4, name: "Away 2" } },
            goals: { home: 0, away: 0 },
            status: "finished",
            status_code: "FT",
            kickoff_utc: "2026-10-11T11:30:00.000Z",
            round: 1,
          },
        ],
        pagination: { has_more: false },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const merged = vi.spyOn(FiveDollarAdapter.prototype, "fetchMergedWindowFixtures");
    const byRange = vi.spyOn(FiveDollarAdapter.prototype, "fetchFixturesByDateRange");
    const client = registry.asClient();
    const query = (leagueId: string, serverNow: Date) => ({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.PostFinishVerify,
      serverNow,
    });

    const epl = await client.getFixtures(query("39", now));
    const laLiga = await client.getFixtures(query("140", now));

    expect(epl.map((item) => item.fixture.id)).toEqual([9001]);
    expect(laLiga.map((item) => item.fixture.id)).toEqual([9002]);
    expect(merged).toHaveBeenCalledTimes(1);
    expect(byRange).not.toHaveBeenCalled();
    expect(requestCount).toBe(1);
    expect(merged.mock.calls[0]![0].toISOString()).toBe("2026-10-11T00:00:00.000Z");
    expect(merged.mock.calls[0]![1].toISOString()).toBe("2026-10-12T00:00:00.000Z");

    await client.getFixtures(query("39", new Date(now.getTime() + 60_000)));
    expect(merged).toHaveBeenCalledTimes(2);
    expect(requestCount).toBe(2);
  });

  it("PostFinishVerify 多日窗口按天分片，每个分片不超过 24 小时且覆盖目标日期", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const now = new Date("2026-10-13T12:00:00.000Z");
    const fetchImpl: typeof fetch = async () => new Response(
      JSON.stringify({ data: [], pagination: { has_more: false } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const merged = vi.spyOn(FiveDollarAdapter.prototype, "fetchMergedWindowFixtures")
      .mockResolvedValue({ fixtures: [], request_count: 0 });
    const client = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }).asClient();

    await client.getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-10",
      dateTo: "2026-10-12",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: now,
    });

    const windows = merged.mock.calls.map(([start, end]): [string, string] => [start.toISOString(), end.toISOString()]);
    expect(windows).toEqual([
      ["2026-10-10T00:00:00.000Z", "2026-10-11T00:00:00.000Z"],
      ["2026-10-11T00:00:00.000Z", "2026-10-12T00:00:00.000Z"],
      ["2026-10-12T00:00:00.000Z", "2026-10-13T00:00:00.000Z"],
    ]);
    for (const [start, end] of windows) {
      expect(Date.parse(end) - Date.parse(start)).toBeLessThanOrEqual(86_400_000);
    }
  });

  it("杯赛查询按内部联赛 id 路由到各自的 BSD 联赛", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const requests: URL[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(new URL(rawUrl));
      return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 }).asClient();

    await client.getSeasonFixtures({ leagueId: "0", leagueKey: "efl_cup", season: "2026", seasonId: "2026_2027" });
    expect(requests[0]?.searchParams.get("league_id")).toBe("40");

    await client.getSeasonFixtures({ leagueId: "0", leagueKey: "coupe_de_france", season: "2026", seasonId: "2026_2027" });
    expect(requests[1]?.searchParams.get("league_id")).toBe("44");

    await client.getSeasonFixtures({ leagueId: "39", season: "2026", seasonId: "2026_2027" });
    expect(requests[2]?.searchParams.get("league_id")).toBe("1");
  });

});

describe("ProviderRegistry 同轮预算拒绝熔断", () => {
  it("5d 分片被预算拒绝后，同 tick 的其它联赛复用拒绝结果而不重复申请额度", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
      FOOTBALL_SYNC_LEAGUES: "premier_league,la_liga",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const acquire = vi.spyOn(budget, "acquire").mockResolvedValue({
      allowed: false,
      reason: "minute_limit",
      retry_at: new Date("2026-10-11T12:01:00.000Z"),
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new ProviderRegistry({ config, budget, fetchImpl, minimumGapMs: 0 }).asClient();
    const now = new Date("2026-10-11T12:00:00.000Z");
    const query = (leagueId: string) => ({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: now,
    });

    await expect(client.getFixtures(query("39"))).rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    // 让首个联赛排队中的分片请求跑完，再发起同 tick 的第二个联赛。
    await new Promise((resolve) => setTimeout(resolve, 10));
    const acquiresAfterFirstLeague = acquire.mock.calls.length;
    await expect(client.getFixtures(query("140"))).rejects.toBeInstanceOf(ProviderBudgetDeferredError);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(acquire.mock.calls.length).toBe(acquiresAfterFirstLeague);
    expect(acquiresAfterFirstLeague).toBeLessThanOrEqual(3);
  });
});

describe("[P1-03] 候选 Key 重试时间取最早恢复", () => {
  const now = new Date("2026-10-11T12:00:00.000Z");

  function remoteConfig(order: readonly string[]): ProviderSourcesConfig {
    const base = loadProviderSources({
      FOOTBALL_COLLECTOR_MODE: "remote",
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_REFS_FD: "fd#1,fd#2",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const source = base.sources[0]!;
    const byId = new Map(source.api_keys.map((key) => [key.key_id, key]));
    return {
      ...base,
      sources: [{ ...source, api_keys: order.map((keyId) => byId.get(keyId)!) }],
    };
  }

  async function failureFor(
    order: readonly string[],
    allowedKeyRefs: readonly string[] | null,
  ): Promise<ProviderBudgetDeferredError> {
    const config = remoteConfig(order);
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    budget.observeRemoteQuotaSnapshot("fd", "fd#1", {
      remaining: 0,
      reset_at: new Date(now.getTime() + 2 * 60_000).toISOString(),
      scope: "key",
    }, now);
    budget.observeRemoteQuotaSnapshot("fd", "fd#2", {
      remaining: 0,
      reset_at: new Date(now.getTime() + 30 * 60_000).toISOString(),
      scope: "key",
    }, now);
    const fetchImpl = vi.fn<typeof fetch>();
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: allowedKeyRefs === null ? null : [...allowedKeyRefs],
        route_epoch: 1,
        config_version: 1,
        token: "tok-route",
        trial_id: null,
      }),
      fetchImpl,
      now: () => now,
    });
    const registry = new ProviderRegistry({
      config,
      budget,
      remoteClient,
      now: () => now,
      minimumGapMs: 0,
    });
    const error = await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderBudgetDeferredError);
    expect(fetchImpl).not.toHaveBeenCalled();
    return error as ProviderBudgetDeferredError;
  }

  it("两 Key 交换顺序均返回 T+2 分钟，路由只允许第二把时返回 T+30 分钟", async () => {
    for (const order of [["fd#1", "fd#2"], ["fd#2", "fd#1"]] as const) {
      const error = await failureFor(order, null);
      expect(error.retry_at.toISOString()).toBe(new Date(now.getTime() + 2 * 60_000).toISOString());
    }
    const restricted = await failureFor(["fd#1", "fd#2"], ["fd#2"]);
    expect(restricted.retry_at.toISOString()).toBe(new Date(now.getTime() + 30 * 60_000).toISOString());
  });
});

describe("[R7-01] KeyPool 冷却候选 Key 的最早恢复时间", () => {
  const now = new Date("2026-10-11T12:00:00.000Z");

  function remoteConfig(
    order: readonly string[],
    options: { dailyCap?: string; dayBoundaryUtc?: boolean } = {},
  ): ProviderSourcesConfig {
    const base = loadProviderSources({
      FOOTBALL_COLLECTOR_MODE: "remote",
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_REFS_FD: "fd#1,fd#2",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
      ...(options.dailyCap === undefined ? {} : { FOOTBALL_PROVIDER_DAILY_FD: options.dailyCap }),
    });
    const source = base.sources[0]!;
    const byId = new Map(source.api_keys.map((key) => [key.key_id, key]));
    return {
      ...base,
      sources: [{
        ...source,
        ...(options.dayBoundaryUtc ? { day_boundary: "utc" as const } : {}),
        api_keys: order.map((keyId) => byId.get(keyId)!),
      }],
    };
  }

  async function cooldown(
    store: InMemoryProviderKeyStateStore,
    keyId: string,
    until: Date,
    at: Date,
  ): Promise<void> {
    await store.save({
      key_id: keyId,
      status: "cooldown",
      cooldown_until: until,
      network_errors: 0,
      last_error_code: "429",
      updated_at: at,
    });
  }

  async function failureFor(input: {
    order: readonly string[];
    allowedKeyRefs: readonly string[] | null;
    now?: Date;
    keyCooldowns?: Record<string, Date>;
    observedQuota?: Record<string, { remaining: number; reset_at: Date }>;
    exhaustDaily?: boolean;
    dailyCap?: string;
    dayBoundaryUtc?: boolean;
  }): Promise<ProviderBudgetDeferredError> {
    const at = input.now ?? now;
    const config = remoteConfig(input.order, {
      ...(input.dailyCap === undefined ? {} : { dailyCap: input.dailyCap }),
      ...(input.dayBoundaryUtc === undefined ? {} : { dayBoundaryUtc: input.dayBoundaryUtc }),
    });
    const store = new InMemoryProviderUsageStore();
    const budget = new ProviderBudget(config.sources, store);
    if (input.exhaustDaily) {
      await store.reserve({
        source_id: "fd",
        bucket_type: "day",
        bucket_key: at.toISOString().slice(0, 10),
        bucket_start: new Date(`${at.toISOString().slice(0, 10)}T00:00:00.000Z`),
      }, 1);
    }
    for (const [keyId, quota] of Object.entries(input.observedQuota ?? {})) {
      budget.observeRemoteQuotaSnapshot("fd", keyId, {
        remaining: quota.remaining,
        reset_at: quota.reset_at.toISOString(),
        scope: "key",
      }, at);
    }
    const keyStateStore = new InMemoryProviderKeyStateStore();
    for (const [keyId, until] of Object.entries(input.keyCooldowns ?? {})) {
      await cooldown(keyStateStore, keyId, until, at);
    }
    const fetchImpl = vi.fn<typeof fetch>();
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: input.allowedKeyRefs === null ? null : [...input.allowedKeyRefs],
        route_epoch: 1,
        config_version: 1,
        token: "tok-route",
        trial_id: null,
      }),
      fetchImpl,
      now: () => at,
    });
    const registry = new ProviderRegistry({
      config,
      budget,
      keyStateStore,
      remoteClient,
      now: () => at,
      minimumGapMs: 0,
    });
    const error = await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: at.toISOString().slice(0, 10),
      dateTo: at.toISOString().slice(0, 10),
      jobType: SyncJobType.FutureSchedule,
      serverNow: at,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderBudgetDeferredError);
    expect(fetchImpl).not.toHaveBeenCalled();
    return error as ProviderBudgetDeferredError;
  }

  it("Key 冷却 Key 与远端余额耗尽 Key 交换顺序均返回最早恢复时间 T+2 分钟", async () => {
    for (const order of [["fd#1", "fd#2"], ["fd#2", "fd#1"]] as const) {
      const error = await failureFor({
        order,
        allowedKeyRefs: null,
        keyCooldowns: { "fd#1": new Date(now.getTime() + 2 * 60_000) },
        observedQuota: { "fd#2": { remaining: 0, reset_at: new Date(now.getTime() + 30 * 60_000) } },
      });
      expect(error.retry_at.toISOString()).toBe(new Date(now.getTime() + 2 * 60_000).toISOString());
    }
  });

  it("Key 冷却与日桶同时阻塞且路由只允许该 Key 时返回更晚的日重置时间", async () => {
    const at = new Date("2026-10-11T23:30:00.000Z");
    const dayReset = new Date("2026-10-12T00:00:00.000Z");
    const error = await failureFor({
      order: ["fd#1", "fd#2"],
      allowedKeyRefs: ["fd#1"],
      now: at,
      dailyCap: "2",
      dayBoundaryUtc: true,
      exhaustDaily: true,
      keyCooldowns: { "fd#1": new Date(at.getTime() + 2 * 60_000) },
    });
    expect(error.retry_at.toISOString()).toBe(dayReset.toISOString());
    expect(error.reason).toBe("day_limit");
  });

  it("路由只允许第二把且两把均冷却时返回第二把的 T+30 分钟", async () => {
    const error = await failureFor({
      order: ["fd#1", "fd#2"],
      allowedKeyRefs: ["fd#2"],
      keyCooldowns: {
        "fd#1": new Date(now.getTime() + 2 * 60_000),
        "fd#2": new Date(now.getTime() + 30 * 60_000),
      },
    });
    expect(error.retry_at.toISOString()).toBe(new Date(now.getTime() + 30 * 60_000).toISOString());
  });
});

describe("[R7-02] 本地直连 BSD 纯重置头不误封禁并记录窗口", () => {
  it("RateLimit 仅含 t=120 时记录 count=null 与 reset_at 且计划仍可用", async () => {
    const now = new Date("2026-10-11T12:00:00.000Z");
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
      status: 200,
      headers: { "content-type": "application/json", RateLimit: "requests; t=120" },
    });
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      budget,
      now: () => now,
      minimumGapMs: 0,
    });
    await registry.asClient().getFixtures({
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    });
    const observed = (budget as unknown as {
      observedRemaining: Map<string, { count: number | null; reset_at: number; resetKind: string }>;
    }).observedRemaining.get("bsd");
    expect(observed).toMatchObject({
      count: null,
      reset_at: now.getTime() + 120_000,
      resetKind: "upstream",
    });
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, now, "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: 10 });
  });
});

describe("[R2-03] 本地 BSD 429 冷却使用接收时刻", () => {
  afterEach(() => vi.restoreAllMocks());

  function harness(responseFactory: (nowState: { ms: number }) => Response) {
    const nowState = { ms: new Date("2026-12-17T08:00:00.000Z").getTime() };
    let upstreamCalls = 0;
    const fetchImpl = vi.fn(async () => {
      upstreamCalls += 1;
      if (upstreamCalls === 1) return responseFactory(nowState);
      return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json", RateLimit: "30;r=10;t=120" },
      });
    });
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const blockSpy = vi.spyOn(budget, "blockSource");
    const registry = new ProviderRegistry({
      config,
      budget,
      keyStateStore,
      fetchImpl,
      now: () => new Date(nowState.ms),
      minimumGapMs: 0,
    });
    const query = (serverNow: Date) => ({
      leagueId: "169",
      season: "2026",
      dateFrom: "2026-12-17",
      dateTo: "2026-12-17",
      jobType: SyncJobType.FutureSchedule,
      serverNow,
    });
    return {
      nowState,
      budget,
      keyStateStore,
      blockSpy,
      registry,
      query,
      upstreamCalls: () => upstreamCalls,
    };
  }

  function rateLimit429(nowState: { ms: number }, header: string, advanceMs: number): Response {
    const base = new Response(JSON.stringify({}), {
      status: 429,
      headers: { "content-type": "application/json", RateLimit: header },
    });
    const originalText = base.text.bind(base);
    (base as unknown as { text: () => Promise<string> }).text = async () => {
      nowState.ms += advanceMs;
      return originalText();
    };
    return base;
  }

  it("[R2-03] 体内耗时 2 秒不改写异常/Key/来源恢复点，T+9.999 不外呼、T+10 可派发", async () => {
    const h = harness((nowState) => rateLimit429(nowState, "30;r=0;t=10", 2_000));
    const start = h.nowState.ms;
    const expected = new Date(start + 10_000);
    const error = await h.registry.asClient().getFixtures(h.query(new Date(start))).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderQuotaExceededError);
    expect((error as ProviderQuotaExceededError).resetAt).toEqual(expected);
    expect((await h.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(expected);
    expect(h.blockSpy).toHaveBeenCalled();
    const call = h.blockSpy.mock.calls[0]!;
    expect(call[1]).toEqual(expected);
    expect(call[4]).toEqual(new Date(start + 2_000));
    expect(h.upstreamCalls()).toBe(1);

    h.nowState.ms = expected.getTime() - 1;
    await expect(h.registry.asClient().getFixtures(h.query(new Date(h.nowState.ms))))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    expect(h.upstreamCalls()).toBe(1);

    h.nowState.ms = expected.getTime();
    await expect(h.registry.asClient().getFixtures(h.query(new Date(h.nowState.ms)))).resolves.toEqual([]);
    expect(h.upstreamCalls()).toBe(2);
  });

  it("[R2-03] 体内耗时超过 10 秒不追加等待；t=0 立即恢复", async () => {
    const slow = harness((nowState) => rateLimit429(nowState, "30;r=0;t=10", 12_000));
    const start = slow.nowState.ms;
    const expected = new Date(start + 10_000);
    const slowError = await slow.registry.asClient().getFixtures(slow.query(new Date(start))).catch((caught: unknown) => caught);
    expect((slowError as ProviderQuotaExceededError).resetAt).toEqual(expected);
    expect((await slow.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(expected);
    expect(slow.blockSpy.mock.calls[0]?.[1]).toEqual(expected);
    expect(slow.blockSpy.mock.calls[0]?.[4]).toEqual(new Date(start + 12_000));
    await expect(slow.registry.asClient().getFixtures(slow.query(new Date(slow.nowState.ms)))).resolves.toEqual([]);
    expect(slow.upstreamCalls()).toBe(2);

    const zero = harness((nowState) => rateLimit429(nowState, "30;r=0;t=0", 1_000));
    const zeroStart = zero.nowState.ms;
    const zeroError = await zero.registry.asClient().getFixtures(zero.query(new Date(zeroStart))).catch((caught: unknown) => caught);
    expect((zeroError as ProviderQuotaExceededError).resetAt).toEqual(new Date(zeroStart));
    expect((await zero.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(new Date(zeroStart));
    expect(zero.blockSpy.mock.calls[0]?.[1]).toEqual(new Date(zeroStart));
    expect(zero.budget.readRemoteQuota("bsd", undefined, new Date(zeroStart))).toEqual({ remaining: null, reset_at: null });
    await expect(zero.registry.asClient().getFixtures(zero.query(new Date(zero.nowState.ms)))).resolves.toEqual([]);
    expect(zero.upstreamCalls()).toBe(2);
  });

  it("[R2-03] 仅 t 无 r 只冷却命中 Key；无头 taster_exhausted 走 UTC 午夜", async () => {
    const onlyT = harness((nowState) => rateLimit429(nowState, "30;t=10", 2_000));
    const onlyTStart = onlyT.nowState.ms;
    const onlyTExpected = new Date(onlyTStart + 10_000);
    await expect(onlyT.registry.asClient().getFixtures(onlyT.query(new Date(onlyTStart))))
      .rejects.toBeInstanceOf(ProviderQuotaExceededError);
    expect(onlyT.blockSpy).not.toHaveBeenCalled();
    expect((await onlyT.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(onlyTExpected);
    expect(onlyT.budget.readRemoteQuota("bsd", undefined, new Date(onlyTStart + 2_000))).toEqual({
      remaining: null,
      reset_at: onlyTExpected.toISOString(),
    });
    const onlyTPlan = await onlyT.budget.remoteReservationPlan(
      "bsd",
      SyncJobType.FutureSchedule,
      new Date(onlyTStart + 2_000),
      "bsd#1",
      undefined,
      10,
    );
    expect(onlyTPlan.units).toBeGreaterThan(0);

    const taster = harness((nowState) => {
      const base = new Response(JSON.stringify({ code: "taster_exhausted" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
      const originalText = base.text.bind(base);
      (base as unknown as { text: () => Promise<string> }).text = async () => {
        nowState.ms += 2_000;
        return originalText();
      };
      return base;
    });
    const tasterStart = new Date(taster.nowState.ms);
    const midnight = new Date("2026-12-18T00:00:00.000Z");
    const tasterError = await taster.registry.asClient().getFixtures(taster.query(tasterStart)).catch((caught: unknown) => caught);
    expect(tasterError).toBeInstanceOf(ProviderQuotaExceededError);
    expect((tasterError as ProviderQuotaExceededError).providerCode).toBe("taster_exhausted");
    expect((await taster.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(midnight);
    expect(taster.blockSpy).toHaveBeenCalled();
    expect(taster.blockSpy.mock.calls[0]?.[1]).toEqual(midnight);
    expect(taster.blockSpy.mock.calls[0]?.[4]).toEqual(new Date(tasterStart.getTime() + 2_000));
    await expect(taster.budget.remoteReservationPlan(
      "bsd",
      SyncJobType.FutureSchedule,
      new Date(tasterStart.getTime() + 2_000),
      "bsd#1",
      undefined,
      10,
    )).resolves.toMatchObject({ units: 0, reason: "provider_cooldown", retry_at: midnight });
  });

  it("[R2-03] 已有更长冷却不被 t=10 缩短", async () => {
    const startMs = new Date("2026-12-17T08:00:00.000Z").getTime();
    const startAt = new Date(startMs);
    const longer = new Date(startMs + 180_000);
    const expectedReset = new Date(startMs + 10_000);
    let storeRef: InMemoryProviderKeyStateStore | null = null;
    let budgetRef: ProviderBudget | null = null;
    const h = harness((nowState) => {
      const base = new Response(JSON.stringify({}), {
        status: 429,
        headers: { "content-type": "application/json", RateLimit: "30;r=0;t=10" },
      });
      const originalText = base.text.bind(base);
      (base as unknown as { text: () => Promise<string> }).text = async () => {
        nowState.ms += 2_000;
        storeRef!.save({
          key_id: "bsd#1",
          status: "cooldown",
          cooldown_until: longer,
          network_errors: 0,
          last_error_code: "429",
          updated_at: startAt,
        });
        budgetRef!.pauseSource("bsd", longer, "existing_cooldown");
        return originalText();
      };
      return base;
    });
    storeRef = h.keyStateStore;
    budgetRef = h.budget;
    const error = await h.registry.asClient().getFixtures(h.query(startAt)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderQuotaExceededError);
    expect((await h.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(longer);
    expect(h.blockSpy.mock.calls[0]?.[1]).toEqual(expectedReset);
    await expect(h.budget.remoteReservationPlan(
      "bsd",
      SyncJobType.FutureSchedule,
      expectedReset,
      "bsd#1",
      undefined,
      10,
    )).resolves.toMatchObject({ units: 0, reason: "provider_cooldown", retry_at: longer });
  });
});

describe("[P2-05] 诊断读取当前有效余额", () => {
  it("FD 两 Key 过期后逐 Key 返回 null/7；本地直连响应走同一有效期", async () => {
    const now = new Date("2026-10-11T12:00:00.000Z");
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD_1: "k1",
      FOOTBALL_PROVIDER_KEY_FD_2: "k2",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    budget.observeRemoteQuotaSnapshot("fd", "fd#1", {
      remaining: 0,
      reset_at: new Date(now.getTime() + 60_000).toISOString(),
      scope: "key",
    }, now);
    budget.observeRemoteQuotaSnapshot("fd", "fd#2", {
      remaining: 7,
      reset_at: new Date(now.getTime() + 120_000).toISOString(),
      scope: "key",
    }, now);
    const registry = new ProviderRegistry({
      config,
      budget,
      fetchImpl: vi.fn<typeof fetch>(),
      minimumGapMs: 0,
    });
    await expect(registry.keyDiagnostics("fd", now)).resolves.toEqual([
      expect.objectContaining({ key_id: "fd#1", remote_remaining: 0 }),
      expect.objectContaining({ key_id: "fd#2", remote_remaining: 7 }),
    ]);
    await expect(registry.keyDiagnostics("fd", new Date(now.getTime() + 60_000))).resolves.toEqual([
      expect.objectContaining({ key_id: "fd#1", remote_remaining: null }),
      expect.objectContaining({ key_id: "fd#2", remote_remaining: 7 }),
    ]);

    let nowMs = now.getTime();
    const localBudget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ matches: [] }), {
      status: 200,
      headers: { "content-type": "application/json", "x-requests-available-minute": "0", "x-requestcounter-reset": "60" },
    });
    const localRegistry = new ProviderRegistry({
      config,
      budget: localBudget,
      fetchImpl,
      minimumGapMs: 0,
      now: () => new Date(nowMs),
    });
    await localRegistry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-12",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    });
    await expect(localRegistry.keyDiagnostics("fd", new Date(nowMs))).resolves.toEqual([
      expect.objectContaining({ key_id: "fd#1", remote_remaining: 0 }),
      expect.objectContaining({ key_id: "fd#2", remote_remaining: null }),
    ]);
    await expect(localRegistry.keyDiagnostics("fd", new Date(nowMs + 60_000))).resolves.toEqual([
      expect.objectContaining({ key_id: "fd#1", remote_remaining: null }),
      expect.objectContaining({ key_id: "fd#2", remote_remaining: null }),
    ]);
  });
});

describe("[P1-03] ProviderRegistry 5d LiveMatch 预算拒绝熔断", () => {
  it("同 tick 第一个联赛被预算拒绝后，后续联赛复用拒绝结果而不重复申请额度", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "5d",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key-only",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const acquire = vi.spyOn(budget, "acquire").mockResolvedValue({
      allowed: false,
      reason: "minute_limit",
      retry_at: new Date("2026-10-11T12:01:00.000Z"),
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new ProviderRegistry({ config, budget, fetchImpl, minimumGapMs: 0 }).asClient();
    const now = new Date("2026-10-11T12:00:00.000Z");
    const query = (leagueId: string) => ({
      leagueId,
      season: "2026",
      dateFrom: "2026-10-11",
      dateTo: "2026-10-11",
      jobType: SyncJobType.LiveMatch,
      serverNow: now,
    });

    await expect(client.getFixturesFromSource("5d", query("39")))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    await expect(client.getFixturesFromSource("5d", query("140")))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("ProviderRegistry 单场直查与球队拉取 (P1-1 / P0-3)", () => {
  function bsdEvent(overrides: Record<string, unknown> = {}) {
    return {
      id: "evt-1",
      league_id: 1,
      stage: "regular-season",
      event_date: "2026-12-05T15:00:00Z",
      round_number: 14,
      home_team_id: 10,
      away_team_id: 11,
      home_team: "Home FC",
      away_team: "Away FC",
      home_score: null,
      away_score: null,
      status: "delayed",
      ...overrides,
    };
  }

  it("getFixtureBySourceId 请求 events/{id}/ 并归一化单场", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      return new Response(JSON.stringify(bsdEvent()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });

    const fixture = await registry.getFixtureBySourceId(
      "bsd",
      "evt-1",
      "premier_league",
      "2026_2027",
      new Date("2026-12-05T12:00:00.000Z"),
    );

    expect(fixture?.fixture.id).toBe("evt-1");
    expect(fixture?.fixture.status?.short).toBe("DELAYED");
    expect(fixture?.provider).toBe("bsd");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("/events/evt-1/");
  });

  it("getFixtureBySourceId 源/联赛不存在返回 null", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const now = new Date("2026-12-05T12:00:00.000Z");

    await expect(registry.getFixtureBySourceId("of", "evt-1", "premier_league", "2026_2027", now))
      .resolves.toBeNull();
    await expect(registry.getFixtureBySourceId("bsd", "evt-1", "unknown_league", "2026_2027", now))
      .resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("getFixtureBySourceId 支持 disableTransientRetry 跳过 5 秒重试", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("upstream", { status: 502, statusText: "Bad Gateway" });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });

    await expect(registry.getFixtureBySourceId(
      "bsd",
      "evt-1",
      "premier_league",
      "2026_2027",
      new Date("2026-12-05T12:00:00.000Z"),
      { disableTransientRetry: true },
    )).rejects.toBeInstanceOf(ProviderHttpError);
    expect(calls).toBe(1);
  });

  it("瞬时故障重试输出 provider_transient_retry 日志且不泄露 apiKey", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-secret-key",
    });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("upstream", { status: 502, statusText: "Bad Gateway" });
      }
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const log = vi.fn();
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      minimumGapMs: 0,
      sleepImpl: async () => undefined,
      log,
    });

    await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-05",
      dateTo: "2026-12-05",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date("2026-12-05T12:00:00.000Z"),
    });

    expect(calls).toBe(2);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "provider_transient_retry",
      source_id: "bsd",
      attempt: 1,
      delay_ms: 1_500,
    }));
    expect(JSON.stringify(log.mock.calls)).not.toContain("bsd-secret-key");
  });

  it("fetchTeamsFromSource 聚合赛季 events 的球队", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      return new Response(JSON.stringify({
        count: 2,
        next: null,
        results: [
          bsdEvent({ id: "a", home_team_id: 10, home_team: "Home FC", away_team_id: 11, away_team: "Away FC" }),
          bsdEvent({ id: "b", home_team_id: 12, home_team: "Third FC", away_team_id: 10, away_team: "Home FC" }),
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });

    const teams = await registry.fetchTeamsFromSource(
      "bsd",
      "premier_league",
      "2026_2027",
      new Date("2026-12-05T12:00:00.000Z"),
    );

    expect(teams.map((team) => String(team.team.id))).toEqual(["10", "11", "12"]);
    expect(teams[0]?.provider).toBe("bsd");
    expect(requests[0]).toContain("date_from=2026-07-01");
    expect(requests[0]).toContain("date_to=2027-06-30");
  });

  it("fetchTeamsFromSource 源/联赛不存在返回空数组", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const registry = new ProviderRegistry({ config, fetchImpl, minimumGapMs: 0 });
    const now = new Date("2026-12-05T12:00:00.000Z");

    await expect(registry.fetchTeamsFromSource("of", "premier_league", "2026_2027", now)).resolves.toEqual([]);
    await expect(registry.fetchTeamsFromSource("bsd", "unknown_league", "2026_2027", now)).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("[R3-03] 本地 BSD 响应体明确等待时间替换预算估算值，T+10s 恢复外呼", async () => {
    const makeHarness = (responseFactory: (nowState: { ms: number }) => Response) => {
      const config = loadProviderSources({
        FOOTBALL_PROVIDER_SOURCES: "bsd",
        FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
      });
      const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
      const keyStateStore = new InMemoryProviderKeyStateStore();
      const nowState = { ms: new Date("2026-12-17T08:00:00.000Z").getTime() };
      let calls = 0;
      const fetchImpl: typeof fetch = async () => {
        calls += 1;
        if (calls === 1) return responseFactory(nowState);
        return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const registry = new ProviderRegistry({
        config,
        budget,
        keyStateStore,
        fetchImpl,
        now: () => new Date(nowState.ms),
        minimumGapMs: 0,
      });
      const q = (serverNow: Date) => ({
        leagueId: "39",
        season: "2026",
        dateFrom: "2026-12-17",
        dateTo: "2026-12-17",
        jobType: SyncJobType.FutureSchedule,
        serverNow,
      });
      return { registry, budget, keyStateStore, nowState, q, calls: () => calls };
    };

    const h = makeHarness((nowState) => {
      const base = new Response(JSON.stringify({ message: "wait 10 seconds" }), {
        status: 429,
        headers: { "content-type": "application/json", RateLimit: "30;r=0" },
      });
      const origClone = base.clone.bind(base);
      (base as unknown as { clone: () => Response }).clone = () => {
        nowState.ms += 2_000;
        return origClone();
      };
      return base;
    });
    const t0 = h.nowState.ms;
    const expected = new Date(t0 + 10_000);
    const err = await h.registry.asClient().getFixtures(h.q(new Date(t0))).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect((err as ProviderQuotaExceededError).resetAt).toEqual(expected);
    expect(h.budget.readRemoteQuota("bsd", undefined, new Date(t0 + 2_000))).toEqual({
      remaining: 0,
      reset_at: expected.toISOString(),
    });
    expect((await h.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(expected);

    h.nowState.ms = t0 + 9_999;
    await expect(h.registry.asClient().getFixtures(h.q(new Date(h.nowState.ms))))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    expect(h.calls()).toBe(1);

    h.nowState.ms = t0 + 10_000;
    expect(h.budget.readRemoteQuota("bsd", undefined, new Date(h.nowState.ms))).toEqual({
      remaining: null,
      reset_at: null,
    });
    await expect(h.registry.asClient().getFixtures(h.q(new Date(h.nowState.ms)))).resolves.toEqual([]);
    expect(h.calls()).toBe(2);

    // 已有 T+180s 长冷却时不缩短
    const hLong = makeHarness(() => new Response(JSON.stringify({ message: "wait 10 seconds" }), {
      status: 429,
      headers: { "content-type": "application/json", RateLimit: "30;r=0" },
    }));
    const tLong = hLong.nowState.ms;
    const longUntil = new Date(tLong + 180_000);
    await hLong.budget.blockSource("bsd", longUntil, "429", "bsd#1", new Date(tLong));
    await expect(hLong.registry.asClient().getFixtures(hLong.q(new Date(tLong))))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);
  });

  it("T01 resolves cup leagues by internal key without api_football_league_id=0 collision, preserves target season and rejects unsupported explicit source", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd,fd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league,la_liga,fa_cup,efl_cup,copa_del_rey,coppa_italia,dfb_pokal,coupe_de_france",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const requests: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const registry = new ProviderRegistry({
      config,
      budget,
      log: (entry) => logs.push(entry),
      fetchImpl: (async (input: string | URL | Request) => {
        requests.push(String(input));
        return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
      minimumGapMs: 0,
    });
    const client = registry.asClient();
    const now = new Date("2026-12-18T12:00:00.000Z");

    // 按当前/上一/下一赛季拉取足总杯全赛季与赛程，均不得复用静态空 season_ref 或篡改目标赛季
    await client.getSeasonFixtures({
      leagueId: "0",
      leagueKey: "fa_cup",
      season: "2025",
      seasonId: "2025_2026",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    });
    await client.getSeasonFixtures({
      leagueId: "0",
      leagueKey: "coupe_de_france",
      season: "2027",
      seasonId: "2027_2028",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    });
    const noDataLogs = logs.filter((entry) => entry.diag_code === "DIAG_PROVIDER_NO_DATA");
    expect(noDataLogs.find((entry) => entry.league_id === "fa_cup")?.season_ref).toBe("2025");
    expect(noDataLogs.find((entry) => entry.league_id === "coupe_de_france")?.season_ref).toBe("2027");
    expect(requests.some((u) => u.includes("league_id=39"))).toBe(true);
    expect(requests.some((u) => u.includes("league_id=44"))).toBe(true);

    // 显式指定不支持杯赛的 fd 时直接抛配置错误，不得发请求或伪造空结果
    const reqBefore = requests.length;
    await expect(client.getFixturesFromSource("fd", {
      leagueId: "0",
      leagueKey: "fa_cup",
      season: "2026",
      seasonId: "2026_2027",
      dateFrom: "2026-12-18",
      dateTo: "2026-12-18",
      jobType: SyncJobType.ProviderReconcile,
      serverNow: now,
    })).rejects.toBeInstanceOf(ProviderDataError);
    expect(requests.length).toBe(reqBefore);
  });

  it("T03 skips fallback, source unavailability and budget consumption when INVALID_COLLECTOR_QUERY is raised on A side", async () => {
    const config = loadProviderSourcesBase({
      FOOTBALL_COLLECTOR_MODE: "remote",
      FOOTBALL_PROVIDER_SOURCES: "bsd,sp",
      COLLECTOR_REMOTE_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key",
      FOOTBALL_PROVIDER_KEY_SP: "sp-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league,fa_cup",
    });
    const usageStore = new InMemoryProviderUsageStore();
    const budget = new ProviderBudget(config.sources, usageStore);
    const selectRoute = vi.fn(async () => ({
      node: "B" as const,
      allowed_key_refs: ["bsd#1"],
      route_epoch: 1,
      config_version: 1,
      token: "tok-b",
      trial_id: null,
    }));
    const remoteFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as { request_id: string; attempt_id: string; node: "B" | "C"; provider: string };
      return new Response(JSON.stringify({
        protocol: 1,
        request_id: req.request_id,
        attempt_id: req.attempt_id,
        node: req.node,
        provider: req.provider,
        ok: true,
        execution: "complete",
        calls: 1,
        observed_at: "2026-12-18T12:00:00.000Z",
        elapsed_ms: 10,
        upstream_ms: 5,
        complete: true,
        data: [],
        error: null,
        next_cursor: null,
        rate_limit: null,
        cache_status: "fresh",
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const directFetch = vi.fn(async () => new Response("unexpected fallback call", { status: 500 }));
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      selectRoute,
      fetchImpl: remoteFetch as unknown as typeof fetch,
    });
    const registry = new ProviderRegistry({
      config,
      budget,
      remoteClient,
      fetchImpl: directFetch as unknown as typeof fetch,
      minimumGapMs: 0,
    });
    const now = new Date("2026-12-18T12:00:00.000Z");

    registry.beginTickCache();
    try {
      await expect(registry.asClient().getFixtures({
        leagueId: "39",
        leagueKey: "premier_league",
        season: "invalid-season",
        seasonId: "2026_2028",
        dateFrom: "2026-12-18",
        dateTo: "2026-12-18",
        jobType: SyncJobType.FutureSchedule,
        serverNow: now,
      })).rejects.toSatisfy((err: unknown) =>
        err instanceof ProviderDataError && err.message.startsWith("INVALID_COLLECTOR_QUERY"),
      );
      expect(selectRoute).not.toHaveBeenCalled();
      expect(remoteFetch).not.toHaveBeenCalled();
      expect(directFetch).not.toHaveBeenCalled();
      await expect(budget.usageSnapshot(now)).resolves.toMatchObject({
        bsd: { minute_used: 0, used: 0 },
      });

      // 同一 tick 后续合法查询仍优先走 bsd，说明 bsd 未被标记不可用或熔断
      await expect(registry.asClient().getFixtures({
        leagueId: "0",
        leagueKey: "fa_cup",
        season: "2026",
        seasonId: "2026_2027",
        dateFrom: "2026-12-18",
        dateTo: "2026-12-18",
        jobType: SyncJobType.FutureSchedule,
        serverNow: now,
      })).resolves.toEqual([]);
      expect(selectRoute).toHaveBeenCalledTimes(1);
      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(directFetch).not.toHaveBeenCalled();
    } finally {
      registry.endTickCache();
    }
  });

  it("T03-R1 preserves fallback INVALID_COLLECTOR_QUERY without polluting same-tick BSD route for cups", async () => {
    const config = loadProviderSourcesBase({
      FOOTBALL_COLLECTOR_MODE: "remote",
      FOOTBALL_PROVIDER_SOURCES: "5d,bsd,of",
      FOOTBALL_PROVIDER_KEY_5D: "5d-key",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key",
      FOOTBALL_PROVIDER_KEY_OF: "of-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league,fa_cup",
    });
    const usageStore = new InMemoryProviderUsageStore();
    const budget = new ProviderBudget(config.sources, usageStore);
    const now = new Date("2026-12-18T12:00:00.000Z");
    const cooldownUntil = new Date("2026-12-18T12:01:00.000Z");
    await budget.blockSource("5d", cooldownUntil, "provider_cooldown", "5d#1", now);

    const logs: Array<Record<string, unknown>> = [];
    const sentBodies: Array<{ query: { league?: { source_league_ref?: string }; season_id?: string } }> = [];
    const selectRoute = vi.fn(async (provider?: string) => ({
      node: "B" as const,
      allowed_key_refs: provider === "5d" ? ["5d#1"] : provider === "of" ? ["of#1"] : ["bsd#1"],
      route_epoch: 1,
      config_version: 1,
      token: "tok-b",
      trial_id: null,
    }));
    const remoteFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as {
        request_id: string;
        attempt_id: string;
        node: "B" | "C";
        provider: string;
        query: { league?: { source_league_ref?: string }; season_id?: string };
      };
      sentBodies.push({ query: req.query });
      return new Response(JSON.stringify({
        protocol: 1,
        request_id: req.request_id,
        attempt_id: req.attempt_id,
        node: req.node,
        provider: req.provider,
        ok: true,
        execution: "complete",
        calls: 1,
        observed_at: now.toISOString(),
        elapsed_ms: 10,
        upstream_ms: 5,
        complete: true,
        data: [],
        error: null,
        next_cursor: null,
        rate_limit: null,
        cache_status: "fresh",
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const directFetch = vi.fn(async () => new Response("unexpected direct/3rd-source call", { status: 500 }));
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      selectRoute,
      fetchImpl: remoteFetch as unknown as typeof fetch,
      now: () => now,
    });
    const registry = new ProviderRegistry({
      config,
      budget,
      remoteClient,
      fetchImpl: directFetch as unknown as typeof fetch,
      log: (entry) => logs.push(entry),
      now: () => now,
      minimumGapMs: 0,
    });

    registry.beginTickCache();
    try {
      await expect(budget.usageSnapshot(now)).resolves.toMatchObject({
        bsd: { minute_used: 0, used: 0 },
      });

      // 步骤 2: 5d 冷却后切源进入 BSD，BSD 本地预检拒绝不得污染同轮 BSD 或继续切第三来源 of
      await expect(registry.asClient().getFixtures({
        leagueId: "39",
        leagueKey: "premier_league",
        season: "2026",
        seasonId: "2026_2028",
        dateFrom: "2026-12-18",
        dateTo: "2026-12-18",
        jobType: SyncJobType.PostFinishVerify,
        serverNow: now,
      })).rejects.toSatisfy((err: unknown) =>
        err instanceof ProviderDataError
        && err.message.startsWith("INVALID_COLLECTOR_QUERY")
        && err.message.includes("query.season_id"),
      );
      expect(logs).toContainEqual(expect.objectContaining({
        event: "fallback_used",
        source_id: "bsd",
        failed_source_id: "5d",
        league_id: "premier_league",
        job_type: SyncJobType.PostFinishVerify,
      }));
      const routesBeforeCup = selectRoute.mock.calls.map(([p]) => p);
      expect(routesBeforeCup.filter((p) => p === "bsd")).toHaveLength(0);
      expect(routesBeforeCup.filter((p) => p === "of")).toHaveLength(0);
      expect(remoteFetch).not.toHaveBeenCalled();
      expect(directFetch).not.toHaveBeenCalled();
      await expect(budget.usageSnapshot(now)).resolves.toMatchObject({
        bsd: { minute_used: 0, used: 0 },
      });

      // 步骤 3: 同 tick 同任务同时间发起合法足总杯 PostFinishVerify，BSD 仍可用且仅向 B 发 1 次合法请求；5d 仍保持原冷却
      await expect(registry.asClient().getFixtures({
        leagueId: "0",
        leagueKey: "fa_cup",
        season: "2026",
        seasonId: "2026_2027",
        dateFrom: "2026-12-18",
        dateTo: "2026-12-18",
        jobType: SyncJobType.PostFinishVerify,
        serverNow: now,
      })).resolves.toEqual([]);
      expect(selectRoute.mock.calls.filter(([p]) => p === "bsd")).toHaveLength(1);
      expect(selectRoute.mock.calls.filter(([p]) => p === "of")).toHaveLength(0);
      expect(remoteFetch).toHaveBeenCalledTimes(1);
      expect(directFetch).not.toHaveBeenCalled();
      expect(sentBodies).toEqual([{
        query: expect.objectContaining({
          league: expect.objectContaining({ source_league_ref: "39" }),
          season_id: "2026_2027",
        }),
      }]);
      await expect(registry.asClient().getFixturesFromSource("5d", {
        leagueId: "39",
        leagueKey: "premier_league",
        season: "2026",
        dateFrom: "2026-12-18",
        dateTo: "2026-12-18",
        jobType: SyncJobType.PostFinishVerify,
        serverNow: now,
      })).rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    } finally {
      registry.endTickCache();
    }
  });

  it("getTeams checks unavailableSourcesForSlot and marks 504 unavailable across the slot/tick", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-only",
      FOOTBALL_SYNC_LEAGUES: "chinese_super_league,fa_cup",
    });
    const fetchCalls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push(url);
      return new Response("gateway timeout", { status: 504 });
    };
    const registry = new ProviderRegistry({
      config,
      fetchImpl,
      minimumGapMs: 0,
      sleepImpl: async () => {},
    });
    const client = registry.asClient();
    const now = new Date("2026-12-19T00:01:00.000Z");

    registry.beginTickCache();
    try {
      // Disable transient retries so a single 504 from getFixtures triggers slot unavailability immediately.
      await expect(client.getFixtures({
        leagueId: "169",
        leagueKey: "chinese_super_league",
        season: "2026",
        dateFrom: "2026-12-19",
        dateTo: "2026-12-20",
        jobType: SyncJobType.FutureSchedule,
        disableTransientRetry: true,
        serverNow: now,
      })).rejects.toMatchObject({ status: 504 });
      const callsAfterFixturesFailure = fetchCalls.length;
      expect(callsAfterFixturesFailure).toBe(1);

      // Next league in the same tick calling getTeams must short-circuit with the cached 504 without calling BSD again.
      await expect(client.getTeams({
        leagueId: "45",
        leagueKey: "fa_cup",
        season: "2026",
        jobType: SyncJobType.FutureSchedule,
        serverNow: now,
      })).rejects.toMatchObject({ status: 504 });
      expect(fetchCalls).toHaveLength(callsAfterFixturesFailure);
    } finally {
      registry.endTickCache();
    }
  });

  it("future_schedule 15-day date range reserves >= 15 max_calls and completes 206 continuation without COLLECTOR_CALLS_EXHAUSTED", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-1",
      FOOTBALL_COLLECTOR_MODE: "remote",
      FOOTBALL_COLLECTOR_NODES: "B=https://collector-b.example.com",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const sentRequests: Array<{ max_calls: number; cursor: string | null }> = [];
    const remoteFetch: typeof fetch = async (_input, init) => {
      const req = JSON.parse(String(init?.body)) as {
        request_id: string;
        attempt_id: string;
        node: "B";
        provider: "bsd";
        max_calls: number;
        cursor: string | null;
      };
      sentRequests.push({ max_calls: req.max_calls, cursor: req.cursor });
      if (req.cursor === null) {
        return new Response(JSON.stringify({
          protocol: 1,
          request_id: req.request_id,
          attempt_id: req.attempt_id,
          node: req.node,
          provider: req.provider,
          ok: true,
          execution: "started",
          calls: 10,
          observed_at: "2026-12-19T00:46:15.000Z",
          elapsed_ms: 8900,
          upstream_ms: 8900,
          complete: false,
          data: [],
          error: null,
          next_cursor: "day-10",
          rate_limit: null,
          cache_status: "fresh",
        }), { status: 206, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        protocol: 1,
        request_id: req.request_id,
        attempt_id: req.attempt_id,
        node: req.node,
        provider: req.provider,
        ok: true,
        execution: "complete",
        calls: 5,
        observed_at: "2026-12-19T00:46:19.000Z",
        elapsed_ms: 4000,
        upstream_ms: 4000,
        complete: true,
        data: [],
        error: null,
        next_cursor: null,
        rate_limit: null,
        cache_status: "fresh",
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const now = new Date("2026-12-19T00:46:00.000Z");
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      fetchImpl: remoteFetch,
      now: () => now,
    });
    const registry = new ProviderRegistry({ config, budget, remoteClient, now: () => now });
    await expect(registry.asClient().getFixtures({
      leagueId: "169",
      leagueKey: "chinese_super_league",
      season: "2026",
      dateFrom: "2026-12-19",
      dateTo: "2027-01-02",
      jobType: SyncJobType.FutureSchedule,
      serverNow: now,
    })).resolves.toEqual([]);
    expect(sentRequests).toEqual([
      { max_calls: 17, cursor: null },
      { max_calls: 7, cursor: "day-10" },
    ]);
  });
});
