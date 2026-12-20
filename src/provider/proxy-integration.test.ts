import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BsdAdapter } from "./bsd-adapter.js";
import { createProxyRouter } from "./proxy-router.js";
import { ProviderRegistry } from "./registry.js";
import { loadProviderSources } from "./sources.js";
import { FetchProviderHttpClient } from "./transport.js";
import { fetchWikidataChampion } from "./wikidata-champion-client.js";
import { startJobsWorker } from "../jobs/worker.js";
import type { JobsTickHandle } from "../jobs/tick.js";

const B1_URL = "https://b1.example.com";
const B2_URL = "https://b2.example.com";
const PROXY_TOKEN = "integration-proxy-token-12345";
const tempDirs: string[] = [];

function makeTempStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-proxy-integration-test-"));
  tempDirs.push(dir);
  return join(dir, "proxy-router-state.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("B-side proxy integration", () => {
  it("tracks base_url_source explicitly even when env URL equals default URL", () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd,bsd",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key",
      FOOTBALL_PROVIDER_URL_FD: "https://api.football-data.org/v4",
    });
    expect(config.sources.find((s) => s.source_id === "fd")?.base_url_source).toBe("environment");
    expect(config.sources.find((s) => s.source_id === "bsd")?.base_url_source).toBe("default");
  });

  it("transport evaluates dynamic baseUrl and headers on every request and retry, and direct mode omits proxy token", async () => {
    let activeBase = `${B1_URL}/sp`;
    const calls: Array<{ url: string; proxyToken: string | null; apiKey: string | null; ifNoneMatch: string | null }> = [];
    const client = new FetchProviderHttpClient({
      apiKey: "sp-secret",
      baseUrl: () => activeBase,
      authHeaderName: "X-Api-Key",
      authScheme: "raw",
      resolveDefaultHeaders: () => ({ "X-Football-Proxy-Token": PROXY_TOKEN }),
      transientRetryMaxAttempts: 1,
      transientRetryDelayMs: 0,
      sleepImpl: async () => {
        activeBase = `${B2_URL}/sp`;
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          proxyToken: headers.get("X-Football-Proxy-Token"),
          apiKey: headers.get("X-Api-Key"),
          ifNoneMatch: headers.get("If-None-Match"),
        });
        if (calls.length === 1) return new Response("bad gateway", { status: 502 });
        return new Response(null, { status: 304, headers: { ETag: "\"v1\"" } });
      }) as typeof fetch,
    });

    const response = await client.getJsonResponse("matches", { date: "2026-12-20" }, { "If-None-Match": "\"v0\"" });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe("\"v1\"");
    expect(calls[0]).toEqual({
      url: `${B1_URL}/sp/matches?date=2026-12-20`,
      proxyToken: PROXY_TOKEN,
      apiKey: "sp-secret",
      ifNoneMatch: "\"v0\"",
    });
    expect(calls[1]).toEqual({
      url: `${B2_URL}/sp/matches?date=2026-12-20`,
      proxyToken: PROXY_TOKEN,
      apiKey: "sp-secret",
      ifNoneMatch: "\"v0\"",
    });

    // Direct mode does not inject proxy token
    const directHeaders: Array<string | null> = [];
    const directClient = new FetchProviderHttpClient({
      apiKey: "fd-secret",
      authHeaderName: "X-Auth-Token",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        directHeaders.push(new Headers(init?.headers).get("X-Football-Proxy-Token"));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    await directClient.getJson("https://api.football-data.org/v4/matches", {});
    expect(directHeaders).toEqual([null]);
  });

  it("registry proxies only base_url_source=default sources and logs via_proxy and proxy_node", async () => {
    const config = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd,bsd",
      FOOTBALL_PROVIDER_KEY_FD: "fd-key",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key",
      FOOTBALL_PROVIDER_URL_FD: "https://custom-fd.example.com/v4",
      FOOTBALL_SYNC_LEAGUES: "premier_league,chinese_super_league",
    });
    const proxyRouter = createProxyRouter({
      role: "writer",
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
      },
    });
    const logs: Array<Record<string, unknown>> = [];
    const requests: Array<{ url: string; proxyToken: string | null }> = [];
    const registry = new ProviderRegistry({
      config,
      proxyRouter,
      minimumGapMs: 0,
      log: (entry) => logs.push(entry),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          proxyToken: new Headers(init?.headers).get("X-Football-Proxy-Token"),
        });
        return new Response(JSON.stringify({ count: 0, next: null, results: [], matches: [] }), { status: 200 });
      }) as typeof fetch,
    });

    await registry.asClient().getFixturesFromSource("bsd", {
      leagueId: "chinese_super_league",
      season: "2026",
      dateFrom: "2026-08-01",
      dateTo: "2026-08-02",
    });
    await registry.asClient().getFixturesFromSource("fd", {
      leagueId: "premier_league",
      season: "2026",
      dateFrom: "2026-08-01",
      dateTo: "2026-08-02",
    });

    expect(requests[0]?.url.startsWith(`${B1_URL}/bsd/events/`)).toBe(true);
    expect(requests[0]?.proxyToken).toBe(PROXY_TOKEN);
    expect(requests[1]?.url.startsWith("https://custom-fd.example.com/v4/")).toBe(true);
    expect(requests[1]?.proxyToken).toBeNull();
    expect(logs.find((l) => l.event === "provider_request" && l.source_id === "bsd")).toMatchObject({
      via_proxy: true,
      proxy_node: "b1",
    });
    expect(logs.find((l) => l.event === "provider_request" && l.source_id === "fd")).toMatchObject({
      via_proxy: false,
      proxy_node: null,
    });
  });

  it("BSD pagination accepts official origin and current proxy origin, preserves query, and rejects foreign origin", async () => {
    const requestedPaths: string[] = [];
    const adapter = new BsdAdapter(
      {
        getJson: vi.fn(async (path: string) => {
          requestedPaths.push(path);
          if (requestedPaths.length === 1) {
            return {
              next: "https://sports.bzzoiro.com/api/v2/events/?league_id=52&limit=200&offset=200",
              results: [],
            };
          }
          if (requestedPaths.length === 2) {
            return {
              next: `${B1_URL}/bsd/events/?league_id=52&limit=200&offset=400`,
              results: [],
            };
          }
          return { next: null, results: [] };
        }),
      },
      undefined,
      () => `${B1_URL}/bsd`,
    );

    await adapter.fetchFixturesByDateRange(
      { league_id: "chinese_super_league", source_league_ref: "52", season_ref: "2026" },
      "2026-08-01",
      "2026-08-02",
    );
    expect(requestedPaths).toEqual([
      "events/",
      "events/?league_id=52&limit=200&offset=200",
      "events/?league_id=52&limit=200&offset=400",
    ]);

    const badAdapter = new BsdAdapter(
      {
        getJson: vi.fn(async () => ({
          next: "https://evil.example.com/api/v2/events/?offset=200",
          results: [],
        })),
      },
      undefined,
      () => `${B1_URL}/bsd`,
    );
    await expect(
      badAdapter.fetchFixturesByDateRange(
        { league_id: "chinese_super_league", source_league_ref: "52", season_ref: "2026" },
        "2026-08-01",
        "2026-08-02",
      ),
    ).rejects.toThrow("DIAG_PROVIDER_FORMAT source_id=bsd field=next");
  });

  it("Wikidata client supports proxy endpoint/headers, keeps Accept/User-Agent, and rejects HTTP", async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    const result = await fetchWikidataChampion({
      league_id: "premier_league",
      season_id: "2026_2027",
      endpoint: () => `${B1_URL}/wikidata`,
      extraHeaders: () => ({ "X-Football-Proxy-Token": PROXY_TOKEN }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        captured.push({ url: String(url), headers: new Headers(init?.headers) });
        return new Response(JSON.stringify({ results: { bindings: [] } }), { status: 200 });
      }) as typeof fetch,
    });
    expect(result.team_name).toBeNull();
    expect(captured[0]?.url.startsWith(`${B1_URL}/wikidata?`)).toBe(true);
    expect(captured[0]?.headers.get("X-Football-Proxy-Token")).toBe(PROXY_TOKEN);
    expect(captured[0]?.headers.get("Accept")).toBe("application/sparql-results+json");
    expect(captured[0]?.headers.get("User-Agent")).toContain("FootballPredictorBot");

    await expect(
      fetchWikidataChampion({
        league_id: "premier_league",
        season_id: "2026_2027",
        endpoint: "http://query.wikidata.org/sparql",
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/https/i);
  });

  it("worker starts proxy heartbeat immediately even when idle and stops cleanly", async () => {
    const startHeartbeat = vi.fn();
    const stop = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const worker = await startJobsWorker({
      env: {
        FOOTBALL_ENVIRONMENT: "test",
        FOOTBALL_MATCH_CURSOR_SECRET: "worker-secret",
        FOOTBALL_REPOSITORY_BACKEND: "postgres",
        FOOTBALL_DATABASE_URL: "postgres://football:secret@127.0.0.1:1/football",
        FOOTBALL_DATABASE_SCHEMA: "football_proxy_worker",
        FOOTBALL_RESOURCE_NAMESPACE: "ft",
        FOOTBALL_WECHAT_APP_ID: "wx-test",
        FOOTBALL_WECHAT_APP_SECRET: "wx-secret",
        FOOTBALL_SESSION_TTL_SECONDS: "60",
      },
      log: vi.fn(),
      setTimer: vi.fn(() => 1),
      clearTimer: vi.fn(),
      assemble: async () => ({
        application: { repo: {} } as unknown as JobsTickHandle["application"],
        counter: { begin: vi.fn(), end: vi.fn(() => ({ read: 0, write: 0, by_collection: [] })), active: false },
        proxyRouter: { isEnabled: () => true, startHeartbeat, stop } as unknown as NonNullable<JobsTickHandle["proxyRouter"]>,
        close,
      }),
    });

    expect(startHeartbeat).toHaveBeenCalledTimes(1);
    await worker.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
