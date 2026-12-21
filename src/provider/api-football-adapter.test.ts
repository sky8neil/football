import { describe, expect, it, vi } from "vitest";
import {
  API_FOOTBALL_DEFAULT_CACHE_TTL_MS,
  ApiFootballFallbackAdapter,
  isWithinApiFootballFreeWindow,
} from "./api-football-adapter.js";
import type { ProviderAdapterLeague, ProviderHttpClient } from "./adapter.js";
import { ProviderDataError, ProviderQuotaExceededError } from "./http.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");

const FA_CUP: ProviderAdapterLeague = {
  league_id: "fa_cup",
  source_league_ref: "45",
  season_ref: "2026",
};

const COPPA_ITALIA: ProviderAdapterLeague = {
  league_id: "coppa_italia",
  source_league_ref: "137",
  season_ref: "2026",
};

function makeClient(responseFactory: (path: string, query: Record<string, string>) => unknown): {
  client: ProviderHttpClient;
  calls: Array<{ path: string; query: Record<string, string> }>;
} {
  const calls: Array<{ path: string; query: Record<string, string> }> = [];
  const client: ProviderHttpClient = {
    getJson: async () => {
      throw new Error("getJsonResponse should be used");
    },
    getJsonResponse: async (path, query) => {
      calls.push({ path, query });
      return {
        status: 200,
        headers: new Headers({ "x-ratelimit-requests-remaining": "88" }),
        data: responseFactory(path, query),
      };
    },
  };
  return { client, calls };
}

describe("isWithinApiFootballFreeWindow", () => {
  it("allows only [yesterday, today, tomorrow] in UTC", () => {
    expect(isWithinApiFootballFreeWindow("2026-12-19", NOW)).toBe(false);
    expect(isWithinApiFootballFreeWindow("2026-12-20", NOW)).toBe(true);
    expect(isWithinApiFootballFreeWindow("2026-12-21", NOW)).toBe(true);
    expect(isWithinApiFootballFreeWindow("2026-12-22", NOW)).toBe(true);
    expect(isWithinApiFootballFreeWindow("2026-12-23", NOW)).toBe(false);
    expect(isWithinApiFootballFreeWindow("invalid-date", NOW)).toBe(false);
  });
});

describe("ApiFootballFallbackAdapter", () => {
  it("skips out-of-window dates with zero HTTP calls and without calling beforeRequest", async () => {
    const { client, calls } = makeClient(() => ({ errors: [], response: [] }));
    const beforeRequest = vi.fn(async () => undefined);
    const adapter = new ApiFootballFallbackAdapter(client);

    const rows = await adapter.fetchFixturesByDateRange(
      FA_CUP,
      "2026-12-18",
      "2026-12-19",
      { jobType: "post_finish_verify", serverNow: NOW, beforeRequest },
    );

    expect(rows).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(beforeRequest).not.toHaveBeenCalled();
  });

  it("queries GET /fixtures?date= only (no league/season) and reuses the 10-minute cache across leagues", async () => {
    const { client, calls } = makeClient(() => ({
      errors: [],
      response: [
        {
          fixture: { id: 1001, date: "2026-12-21T15:00:00+00:00", timestamp: 1797865200, status: { short: "PEN", elapsed: 120 } },
          league: { id: 45, name: "FA Cup", season: 2026, round: "3rd Round" },
          teams: {
            home: { id: 10, name: "Arsenal", winner: false },
            away: { id: 20, name: "Liverpool", winner: true },
          },
          goals: { home: 2, away: 2 },
          score: {
            halftime: { home: 1, away: 0 },
            fulltime: { home: 1, away: 1 },
            extratime: { home: 1, away: 1 },
            penalty: { home: 4, away: 5 },
          },
        },
        {
          fixture: { id: 1002, date: "2026-12-21T17:00:00+00:00", timestamp: 1797872400, status: { short: "FT" } },
          league: { id: 137, name: "Coppa Italia", season: 2026, round: "Round of 16" },
          teams: {
            home: { id: 30, name: "Inter", winner: true },
            away: { id: 40, name: "Roma", winner: false },
          },
          score: {
            halftime: { home: 1, away: 0 },
            fulltime: { home: 2, away: 0 },
            extratime: { home: null, away: null },
            penalty: { home: null, away: null },
          },
        },
      ],
    }));

    const adapter = new ApiFootballFallbackAdapter(client);
    const faRows = await adapter.fetchFixturesByDateRange(
      FA_CUP,
      "2026-12-21",
      "2026-12-21",
      { jobType: "post_finish_verify", serverNow: NOW },
    );
    const coppaRows = await adapter.fetchFixturesByDateRange(
      COPPA_ITALIA,
      "2026-12-21",
      "2026-12-21",
      { jobType: "post_finish_verify", serverNow: new Date(NOW.getTime() + API_FOOTBALL_DEFAULT_CACHE_TTL_MS - 1_000) },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ path: "fixtures", query: { date: "2026-12-21" } });
    expect(calls[0]?.query).not.toHaveProperty("league");
    expect(calls[0]?.query).not.toHaveProperty("season");

    expect(faRows).toHaveLength(1);
    expect(faRows[0]).toMatchObject({
      provider: "api_football",
      fixture: { id: "1001", status: { short: "PEN", elapsed: 120 } },
      league: { id: "45", season: "2026", round: "3rd Round" },
      teams: {
        home: { id: 10, name: "Arsenal", winner: false },
        away: { id: 20, name: "Liverpool", winner: true },
      },
      score: {
        halftime: { home: 1, away: 0 },
        fulltime: { home: 1, away: 1 },
        extratime: { home: 1, away: 1 },
        penalty: { home: 4, away: 5 },
      },
    });
    expect(coppaRows).toHaveLength(1);
    expect(coppaRows[0]).toMatchObject({
      provider: "api_football",
      fixture: { id: "1002", status: { short: "FT" } },
      league: { id: "137", season: "2026", round: "Round of 16" },
    });

    // Cache expires after 10 minutes
    await adapter.fetchFixturesByDateRange(
      FA_CUP,
      "2026-12-21",
      "2026-12-21",
      { jobType: "post_finish_verify", serverNow: new Date(NOW.getTime() + API_FOOTBALL_DEFAULT_CACHE_TTL_MS + 1_000) },
    );
    expect(calls).toHaveLength(2);
  });

  it("throws ProviderQuotaExceededError on errors.requests / errors.rateLimit", async () => {
    const { client } = makeClient(() => ({
      errors: { requests: "You have reached the request limit for the day" },
      response: [],
    }));
    const adapter = new ApiFootballFallbackAdapter(client);

    await expect(
      adapter.fetchFixturesByDateRange(FA_CUP, "2026-12-21", "2026-12-21", {
        jobType: "post_finish_verify",
        serverNow: NOW,
      }),
    ).rejects.toBeInstanceOf(ProviderQuotaExceededError);
  });

  it("logs warn and returns [] on errors.plan without throwing", async () => {
    const log = vi.fn();
    const { client } = makeClient(() => ({
      errors: { plan: "Free plans do not have access to this date" },
      response: [],
    }));
    const adapter = new ApiFootballFallbackAdapter(client, { log });

    const rows = await adapter.fetchFixturesByDateRange(FA_CUP, "2026-12-21", "2026-12-21", {
      jobType: "post_finish_verify",
      serverNow: NOW,
    });

    expect(rows).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "api_football_plan_restricted",
      level: "warn",
      date: "2026-12-21",
    }));
  });

  it("forbids full-season fixture fetches", async () => {
    const { client } = makeClient(() => ({ errors: [], response: [] }));
    const adapter = new ApiFootballFallbackAdapter(client);

    await expect(adapter.fetchSeasonFixtures(FA_CUP)).rejects.toBeInstanceOf(ProviderDataError);
  });
});
