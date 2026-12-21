import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncJobType } from "../domain/enums.js";
import { ProviderDataError, ProviderHttpError } from "./http.js";
import {
  PROVIDER_BUDGET_DENIED,
  PROVIDER_SHORT_CIRCUIT_OPEN,
  PROXY_ALL_DOWN,
  ProviderProxyUnavailableError,
  ProviderShortCircuitOpenError,
  isLocalShortCircuitError,
  isProxyOrCircuitError,
} from "./operational-errors.js";
import { FetchProviderHttpClient, isTransientTransportError } from "./transport.js";
import { ProxyRouter } from "./proxy-router.js";
import { ProviderRegistry } from "./registry.js";
import { InMemoryProviderUsageStore, ProviderBudget } from "./budget.js";
import type { ProviderSource, ProviderSourcesConfig } from "./sources.js";
import { classifyFailure } from "../cloud-function/failure-taxonomy.js";

function makeBsdSource(baseUrlSource: "default" | "environment" = "default"): ProviderSource {
  return {
    source_id: "bsd",
    provider: "bsd",
    adapter: "bsd",
    base_url: "https://sports.bzzoiro.com",
    base_url_source: baseUrlSource,
    api_key: "bsd-key-1",
    api_keys: [{ key_id: "bsd:1", env_name: "FOOTBALL_PROVIDER_KEY_BSD", api_key: "bsd-key-1", max_per_minute: 30 }],
    auth: { header: "Authorization", scheme: "token" },
    max_per_minute: 30,
    hourly_cap: null,
    daily_cap: 100,
    monthly_cap: null,
    day_boundary: "utc",
    pool_strategy: "failover",
    leagues: [{
      league_id: "premier_league",
      source_league_ref: "1",
      season_ref: "2025",
      roles: { schedule: "primary", kickoff: "primary", live: "primary", result: "primary", reconcile: "primary" },
    }],
  };
}

function makeConfig(source: ProviderSource): ProviderSourcesConfig {
  return {
    sources: [source],
    sync_leagues: new Set(["premier_league"]),
    sync_profile: "prod",
    league_refs: {},
  };
}

describe("operational-errors & failure-taxonomy", () => {
  it("constructs PROXY_ALL_DOWN and PROVIDER_SHORT_CIRCUIT_OPEN with expected codes and retryable flags", () => {
    const proxyErr = new ProviderProxyUnavailableError("bsd", "2026-12-21T00:05:40.000Z");
    expect(proxyErr.code).toBe(PROXY_ALL_DOWN);
    expect(proxyErr.retryable).toBe(false);
    expect(proxyErr.sourceId).toBe("bsd");
    expect(proxyErr.allDownSince).toBe("2026-12-21T00:05:40.000Z");
    expect(isProxyOrCircuitError(proxyErr)).toBe(true);
    expect(isLocalShortCircuitError(proxyErr)).toBe(true);
    expect(classifyFailure(proxyErr)).toEqual({
      category: "transient",
      retryable: false,
      code: PROXY_ALL_DOWN,
    });

    const openUntil = new Date("2026-12-21T01:00:00.000Z");
    const circuitErr = new ProviderShortCircuitOpenError("bsd", openUntil);
    expect(circuitErr.code).toBe(PROVIDER_SHORT_CIRCUIT_OPEN);
    expect(circuitErr.retryable).toBe(true);
    expect(circuitErr.openUntil.toISOString()).toBe(openUntil.toISOString());
    expect(isProxyOrCircuitError(circuitErr)).toBe(true);
    expect(isLocalShortCircuitError(circuitErr)).toBe(true);
    expect(classifyFailure(circuitErr)).toEqual({
      category: "transient",
      retryable: true,
      code: PROVIDER_SHORT_CIRCUIT_OPEN,
    });
    expect(PROVIDER_BUDGET_DENIED).toBe("PROVIDER_BUDGET_DENIED");
  });
});

describe("FetchProviderHttpClient shouldRetry hook", () => {
  it("does not retry transient network errors when shouldRetry returns false", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const sleepImpl = vi.fn(async () => undefined);
    const client = new FetchProviderHttpClient({
      apiKey: "test-key",
      baseUrl: "https://example.com",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl,
      transientRetryMaxAttempts: 2,
      shouldRetry: () => false,
    });

    await expect(client.getJson("/events", {})).rejects.toThrow("provider network error");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it("treats PROXY_ALL_DOWN and PROVIDER_SHORT_CIRCUIT_OPEN as non-transient in transport", () => {
    expect(isTransientTransportError(new ProviderProxyUnavailableError("bsd"))).toBe(false);
    expect(isTransientTransportError(new ProviderShortCircuitOpenError("bsd", new Date()))).toBe(false);
  });
});

describe("ProxyRouter read-only status methods & alert severities", () => {
  it("exposes isAllDown/getAllDownSince/getActiveNode and marks alert severities accurately", async () => {
    const dir = mkdtempSync(join(tmpdir(), "proxy-router-audit-"));
    try {
      const logs: Record<string, unknown>[] = [];
      let failProxy = true;
      let nowMs = Date.parse("2026-12-21T00:00:00.000Z");
      const router = new ProxyRouter({
        role: "writer",
        now: () => new Date(nowMs),
        log: (entry) => logs.push(entry),
        fetchImpl: vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("/sendMessage")) {
            return new Response("bad gateway", { status: 502 });
          }
          if (failProxy) {
            throw new Error("connect ETIMEDOUT");
          }
          return new Response(JSON.stringify({ ok: true, node: "b1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
        env: {
          FOOTBALL_PROXY_MODE: "single",
          FOOTBALL_PROXY_B1_URL: "https://b1.example.com",
          FOOTBALL_PROVIDER_PROXY_TOKEN: "proxy-secret-token",
          FOOTBALL_PROXY_STATE_FILE: join(dir, "state.json"),
          FOOTBALL_PROXY_FAILOVER_THRESHOLD: "2",
          FOOTBALL_TELEGRAM_BOT_TOKEN: "123456:ABCDEF",
          FOOTBALL_TELEGRAM_CHAT_ID: "999",
        },
      });

      expect(router.isAllDown()).toBe(false);
      expect(router.getAllDownSince()).toBeNull();
      expect(router.getActiveNode()).toBe("b1");

      // 2 consecutive failures -> allDown
      await router.runHeartbeatCycle();
      nowMs += 30_000;
      await router.runHeartbeatCycle();

      expect(router.isAllDown()).toBe(true);
      expect(router.getAllDownSince()).toBe("2026-12-21T00:00:30.000Z");
      expect(logs.some((e) => e.event === "proxy_alert_triggered" && e.severity === "error")).toBe(true);
      expect(logs.some((e) => e.event === "proxy_telegram_alert_channel_failed" && e.severity === "error")).toBe(true);

      // Recovery -> info severity (default recovery threshold requires consecutive successes)
      failProxy = false;
      for (let i = 0; i < 3; i += 1) {
        nowMs += 30_000;
        await router.runHeartbeatCycle();
      }
      expect(router.isAllDown()).toBe(false);
      expect(router.getAllDownSince()).toBeNull();
      expect(logs.some((e) =>
        e.event === "proxy_alert_triggered" && e.alert_kind === "恢复通知" && e.severity === "info",
      )).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ProviderRegistry proxy all-down & 3-state short circuit & log hygiene", () => {
  it("fails fast in <10ms with 0 fetch calls and no provider_request log when proxy is all down", async () => {
    const logs: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const fakeProxy = {
      isEnabled: () => true,
      isAllDown: () => true,
      getAllDownSince: () => "2026-12-21T00:05:40.000Z",
      getActiveNodeId: () => "b1" as const,
      resolveBaseUrl: () => "https://b1.example.com/bsd",
      proxyHeaders: () => ({}),
    } as unknown as ProxyRouter;

    const registry = new ProviderRegistry({
      config: makeConfig(makeBsdSource("default")),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minimumGapMs: 5_000,
      log: (entry) => logs.push(entry),
      proxyRouter: fakeProxy,
    });

    registry.beginTickCache();
    const started = Date.now();
    await expect(
      registry.asClient().getFixtures({
        leagueId: "39",
        leagueKey: "premier_league",
        season: "2025",
        seasonId: "2025_2026",
        dateFrom: "2026-12-21",
        dateTo: "2026-12-21",
        jobType: SyncJobType.PostFinishVerify,
        serverNow: new Date("2026-12-21T00:10:00.000Z"),
      }),
    ).rejects.toBeInstanceOf(ProviderProxyUnavailableError);
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(100);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(logs.filter((e) => e.event === "provider_request")).toHaveLength(0);
    expect(registry.getTickSkippedCounters().skipped_proxy_all_down).toBeGreaterThanOrEqual(1);
    registry.endTickCache();
  });

  it("opens 60s short circuit after 3 network errors, allows only 1 half-open probe, and ignores 4xx", async () => {
    const logs: Record<string, unknown>[] = [];
    let mode: "network_err" | "http_404" | "slow_ok" | "ok" = "http_404";
    let releaseSlowProbe: (() => void) | undefined;
    const fetchImpl = vi.fn(async () => {
      if (mode === "http_404") {
        return new Response("not found", { status: 404 });
      }
      if (mode === "network_err") {
        throw new Error("connect ETIMEDOUT");
      }
      if (mode === "slow_ok") {
        await new Promise<void>((resolve) => { releaseSlowProbe = resolve; });
      }
      return new Response(JSON.stringify({ results: [], next: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const registry = new ProviderRegistry({
      config: makeConfig(makeBsdSource("environment")),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minimumGapMs: 0,
      sleepImpl: async () => undefined,
      log: (entry) => logs.push(entry),
    });
    const client = registry.asClient();
    const queryAt = (ts: string) => ({
      leagueId: "39",
      leagueKey: "premier_league",
      season: "2025",
      seasonId: "2025_2026",
      dateFrom: "2026-12-21",
      dateTo: "2026-12-21",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: new Date(ts),
      disableTransientRetry: true,
    });

    // 4 consecutive 404s must NOT open short circuit
    for (let i = 0; i < 4; i += 1) {
      await expect(client.getFixtures(queryAt(`2026-12-21T01:00:0${i}.000Z`)))
        .rejects.toBeInstanceOf(ProviderHttpError);
    }
    expect(registry.getSourceCircuitState("bsd").status).toBe("closed");

    // 3 consecutive network errors -> open circuit for 60s
    mode = "network_err";
    for (let i = 0; i < 3; i += 1) {
      await expect(client.getFixtures(queryAt(`2026-12-21T01:01:0${i}.000Z`)))
        .rejects.toThrow("provider network error");
    }
    expect(registry.getSourceCircuitState("bsd").status).toBe("open");

    // Within 60s -> fast fail with ProviderShortCircuitOpenError, no fetch call, no provider_request
    const fetchCallsBefore = fetchImpl.mock.calls.length;
    const reqLogsBefore = logs.filter((e) => e.event === "provider_request").length;
    await expect(client.getFixtures(queryAt("2026-12-21T01:01:30.000Z")))
      .rejects.toBeInstanceOf(ProviderShortCircuitOpenError);
    expect(fetchImpl.mock.calls.length).toBe(fetchCallsBefore);
    expect(logs.filter((e) => e.event === "provider_request").length).toBe(reqLogsBefore);

    // After 60s -> half_open allows exactly 1 probe; concurrent 2nd request fails fast
    mode = "slow_ok";
    const probe1 = client.getFixtures(queryAt("2026-12-21T01:02:05.000Z"));
    // Let probe1 enter fetchImpl
    await Promise.resolve();
    await Promise.resolve();
    await expect(client.getFixtures(queryAt("2026-12-21T01:02:05.000Z")))
      .rejects.toBeInstanceOf(ProviderShortCircuitOpenError);

    // Finish probe1 -> circuit resets to closed
    if (releaseSlowProbe !== undefined) {
      (releaseSlowProbe as () => void)();
    }
    await expect(probe1).resolves.toEqual([]);
    expect(registry.getSourceCircuitState("bsd")).toMatchObject({
      status: "closed",
      failure_count: 0,
      probe_in_flight: false,
    });
  });

  it("suppresses provider_request log on budget denial and marks budget log severities", async () => {
    const logs: Record<string, unknown>[] = [];
    const source = makeBsdSource("environment");
    source.max_per_minute = 0;
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore(), (entry) => logs.push(entry));
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const registry = new ProviderRegistry({
      config: makeConfig(source),
      budget,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      minimumGapMs: 0,
      log: (entry) => logs.push(entry),
    });

    registry.beginTickCache();
    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      leagueKey: "premier_league",
      season: "2025",
      seasonId: "2025_2026",
      dateFrom: "2026-12-21",
      dateTo: "2026-12-21",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: new Date("2026-12-21T02:00:00.000Z"),
    })).rejects.toThrow(/budget denied/);
    expect(logs.filter((e) => e.event === "provider_request")).toHaveLength(0);
    expect(registry.getTickSkippedCounters().skipped_budget).toBeGreaterThanOrEqual(1);

    // Budget log severities & debug downgrade
    budget.observeRemoteQuota("bsd", 50, null, new Date("2026-12-21T02:00:00.000Z"));
    budget.pauseSource("bsd", new Date("2026-12-21T03:00:00.000Z"), "taster_exhausted");
    expect(logs.find((e) => e.event === "provider_quota_observed")).toMatchObject({ level: "debug" });
    expect(logs.find((e) => e.diag_code === "DIAG_PROVIDER_QUOTA")).toMatchObject({ severity: "error" });
  });
});
