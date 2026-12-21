import { describe, expect, it, vi } from "vitest";
import { MatchLivePhase, Provider, SCHEMA_VERSION, SyncJobType } from "../domain/enums.js";
import type { Match, MatchProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import { pollDueMatches } from "./due-match-poll-run.js";
import {
  createOneHourRecheckObserver,
  isOneHourRecheckDue,
  runOneHourRecheckForMatch,
  type OneHourRecheckSources,
} from "./one-hour-recheck-run.js";

const NOW = new Date("2026-08-09T01:00:00.000Z");
const FROZEN_AT = new Date("2026-08-08T08:00:00.000Z");
const KICKOFF = new Date("2026-08-08T14:00:00.000Z");
const REVIEW_ID = "00000000-0000-4000-8000-000000000401";
const LEAGUE_ID = "premier_league";
const SEASON_ID = "2026_2027";
const IN_PLAY = { live_phase: MatchLivePhase.FirstHalf };

function dueShape(overrides: Partial<Match> = {}): Match {
  return {
    recheck_at: NOW,
    recheck_status: "pending",
    regular_home_score: 2,
    regular_away_score: 1,
    match_status: "finished",
    ...overrides,
  } as Match;
}

function makeMatch(matchId: string, overrides: Partial<Match> = {}): Match {
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
    league_id: LEAGUE_ID,
    season_id: SEASON_ID,
    round_id: "01",
    home_team_id: "00000000-0000-4000-8000-000000000302",
    away_team_id: "00000000-0000-4000-8000-000000000303",
    kickoff_at: KICKOFF,
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-08-08T05:50:00.000Z"),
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
    next_poll_at: new Date(NOW.getTime() - 60_000),
    recheck_at: NOW,
    recheck_status: "pending",
    result_provider_used: "5dollar",
    result_provider: "api_football",
    result_version: 1,
    settled_result_version: 1,
    result_source: "provider",
    scoring_rule_version: "scoring_v1",
    finish_detected_at: FROZEN_AT,
    settled_at: new Date("2026-08-09T00:00:00.000Z"),
    created_at: new Date("2026-08-01T00:00:00.000Z"),
    updated_at: new Date("2026-08-09T00:00:00.000Z"),
    ...overrides,
  } as Match;
}

function sources(home: number, away: number, raw: unknown): OneHourRecheckSources {
  return {
    primary: {
      provider: "api_football",
      match_status: "finished",
      regular_home_score: home,
      regular_away_score: away,
      raw,
    },
    secondary: null,
  };
}

function mapping(matchId: string, providerMatchId: string): MatchProviderMapping {
  return {
    match_id: matchId,
    provider: "api_football",
    provider_match_id: providerMatchId,
  } as MatchProviderMapping;
}

describe("isOneHourRecheckDue", () => {
  it("recheck_at 未到或为空时返回 false", () => {
    expect(isOneHourRecheckDue(dueShape({ recheck_at: new Date(NOW.getTime() + 1) }), NOW)).toBe(false);
    expect(isOneHourRecheckDue(dueShape({ recheck_at: null }), NOW)).toBe(false);
  });

  it("已到且 pending 时返回 true", () => {
    expect(isOneHourRecheckDue(dueShape(), NOW)).toBe(true);
    expect(isOneHourRecheckDue(dueShape({ recheck_at: new Date(NOW.getTime() - 1) }), NOW)).toBe(true);
    expect(isOneHourRecheckDue(dueShape({ recheck_status: null }), NOW)).toBe(true);
  });

  it("recheck_status 为 passed 时返回 false", () => {
    expect(isOneHourRecheckDue(dueShape({ recheck_status: "passed" }), NOW)).toBe(false);
    expect(isOneHourRecheckDue(dueShape({ recheck_status: "changed" }), NOW)).toBe(false);
  });

  it("常规比分缺失时返回 false", () => {
    expect(isOneHourRecheckDue(dueShape({ regular_home_score: null }), NOW)).toBe(false);
    expect(isOneHourRecheckDue(dueShape({ regular_away_score: null }), NOW)).toBe(false);
  });

  it("match_status 不是 finished 时返回 false", () => {
    expect(isOneHourRecheckDue(dueShape({ match_status: "live" }), NOW)).toBe(false);
  });
});

describe("runOneHourRecheckForMatch", () => {
  it("主源比分与冻结比分一致时通过且不写复查记录", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000411");
    await repo.matches.insert(before);
    const raw = { source: "primary", home: 2, away: 1 };

    const action = await runOneHourRecheckForMatch({
      repo,
      observe: async () => sources(2, 1, raw),
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("passed");
    expect(await repo.matches.findById(before.match_id)).toEqual({
      ...before,
      recheck_status: "passed",
      next_poll_at: null,
      updated_at: NOW,
    });
    expect(await repo.resultReviews.findByMatchId(before.match_id)).toEqual([]);
  });

  it("主源比分不同时标记 changed 并写入复查记录", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000412");
    await repo.matches.insert(before);
    const raw = { source: "primary", home: 3, away: 1 };

    const action = await runOneHourRecheckForMatch({
      repo,
      observe: async () => sources(3, 1, raw),
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    expect((await repo.matches.findById(before.match_id))?.recheck_status).toBe("changed");
    expect(await repo.resultReviews.findByMatchId(before.match_id)).toEqual([
      {
        schema_version: 1,
        review_id: REVIEW_ID,
        kind: "one_hour_recheck_changed",
        match_id: before.match_id,
        league_id: LEAGUE_ID,
        season_id: SEASON_ID,
        frozen_score: {
          home: 2,
          away: 1,
          provider: "5dollar",
          frozen_at: FROZEN_AT,
        },
        observed_score: {
          home: 3,
          away: 1,
          status: "finished",
          observed_at: NOW,
          provider: "api_football",
        },
        raw_payloads: {
          primary: raw,
          secondary: undefined,
        },
        status: "open",
        resolved_by: null,
        resolved_at: null,
        resolution: null,
        created_at: NOW,
      },
    ]);
  });

  it("主源不可用时不写复查记录、不抛错，并按退避表后推", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000413");
    await repo.matches.insert(before);

    const action = await runOneHourRecheckForMatch({
      repo,
      observe: async () => ({ primary: null, secondary: null }),
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    const retryAt = new Date(NOW.getTime() + 5 * 60_000);
    expect(action).toBe("primary_unavailable");
    expect(await repo.matches.findById(before.match_id)).toEqual({
      ...before,
      recheck_at: retryAt,
      recheck_attempts: 1,
      next_poll_at: retryAt,
      updated_at: NOW,
    });
    expect(await repo.resultReviews.findByMatchId(before.match_id)).toEqual([]);
  });
});

describe("createOneHourRecheckObserver", () => {
  it("完赛 fixture 的原始对象进入 primary，secondary 固定为 null", async () => {
    const fixture = makeApiFixture({
      fixtureId: 1100001,
      statusShort: "FT",
      fulltimeHome: 2,
      fulltimeAway: 1,
    });
    const client = {
      getFixtures: vi.fn(async () => []),
      getFixturesFromSource: vi.fn(async () => [fixture]),
      getPrimaryResultSource: () => "5d" as const,
    };
    const log = vi.fn();
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m1", "1100001")] } },
      client,
      serverNow: NOW,
      log,
    });

    const observed = await observe(makeMatch("m1"));

    expect(observed.secondary).toBeNull();
    expect(observed.primary).toEqual({
      provider: "api_football",
      match_status: "finished",
      regular_home_score: 2,
      regular_away_score: 1,
      raw: fixture,
    });
    expect(observed.primary?.raw).toBe(fixture);
    expect(client.getFixturesFromSource).toHaveBeenCalledWith("5d", {
      leagueId: "39",
      leagueKey: LEAGUE_ID,
      season: "2026",
      seasonId: SEASON_ID,
      dateFrom: "2026-08-08",
      dateTo: "2026-08-08",
      jobType: SyncJobType.PostFinishVerify,
      serverNow: NOW,
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("找不到联赛、fixture 或归一化失败时 primary 为 null；非完赛状态允许无比分", async () => {
    const log = vi.fn();
    const client = {
      getFixtures: vi.fn(async () => []),
      getFixturesFromSource: vi.fn(async (_sourceId: string, query: { leagueId: string }) => {
        if (query.leagueId !== "39") return [];
        return [
          makeApiFixture({ fixtureId: 1100001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 }),
          makeApiFixture({ fixtureId: 1100002, statusShort: "BT", fulltimeHome: 2, fulltimeAway: 1 }),
          makeApiFixture({ fixtureId: 1100003, statusShort: "1H", fulltimeHome: 1, fulltimeAway: 0 }),
        ];
      }),
      getPrimaryResultSource: () => "5d" as const,
    };
    const observe = createOneHourRecheckObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async (matchId: string) => {
            const ids: Record<string, string> = {
              found: "1100001",
              broken: "1100002",
              live: "1100003",
              missing: "999",
            };
            const providerMatchId = ids[matchId];
            return providerMatchId === undefined ? [] : [mapping(matchId, providerMatchId)];
          },
        },
      },
      client,
      serverNow: NOW,
      log,
    });

    await expect(observe(makeMatch("unknown", { league_id: "not_a_league" as Match["league_id"] }))).resolves.toEqual({
      primary: null,
      secondary: null,
    });
    await expect(observe(makeMatch("missing"))).resolves.toEqual({ primary: null, secondary: null });
    await expect(observe(makeMatch("broken"))).resolves.toEqual({ primary: null, secondary: null });
    await expect(observe(makeMatch("live"))).resolves.toMatchObject({
      primary: { match_status: "live", regular_home_score: null, regular_away_score: null },
      secondary: null,
    });
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      { event: "one_hour_recheck_primary_unavailable", match_id: "unknown", reason: "league_unknown" },
      { event: "one_hour_recheck_primary_unavailable", match_id: "missing", reason: "fixture_not_found" },
      { event: "one_hour_recheck_primary_unavailable", match_id: "broken", reason: "entity_failed" },
    ]);
  });

  it("复核窗口按 UTC 时刻按需扩窗，避免 5d 配额翻 3 倍", async () => {
    const calls: Array<[string, string]> = [];
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [] } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource: async (_sourceId, query) => {
          calls.push([query.dateFrom ?? "", query.dateTo ?? ""]);
          return [];
        },
      },
      serverNow: NOW,
    });

    await observe(makeMatch("m-early", {
      kickoff_at: new Date("2026-08-08T02:00:00.000Z"),
      result_provider_used: null,
    }));
    await observe(makeMatch("m-midday", {
      kickoff_at: new Date("2026-08-09T14:00:00.000Z"),
      result_provider_used: null,
    }));
    await observe(makeMatch("m-night", {
      kickoff_at: new Date("2026-08-10T22:00:00.000Z"),
      result_provider_used: null,
    }));

    expect(calls).toEqual([
      ["2026-08-07", "2026-08-08"],
      ["2026-08-09", "2026-08-09"],
      ["2026-08-10", "2026-08-11"],
    ]);
  });

  it("同联赛同一天只请求一次", async () => {
    const client = {
      getFixtures: vi.fn(async () => []),
      getFixturesFromSource: vi.fn(async () => [
        makeApiFixture({ fixtureId: 1, statusShort: "FT", fulltimeHome: 1, fulltimeAway: 0 }),
        makeApiFixture({ fixtureId: 2, statusShort: "FT", fulltimeHome: 0, fulltimeAway: 0 }),
      ]),
      getPrimaryResultSource: () => "5d" as const,
    };
    const observe = createOneHourRecheckObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async (matchId: string) => [mapping(matchId, matchId === "m1" ? "1" : "2")],
        },
      },
      client,
      serverNow: NOW,
    });

    await observe(makeMatch("m1", { kickoff_at: new Date("2026-08-08T12:00:00.000Z") }));
    await observe(makeMatch("m2", { kickoff_at: new Date("2026-08-08T20:00:00.000Z") }));

    expect(client.getFixturesFromSource).toHaveBeenCalledTimes(1);
  });

  it("同联赛同 UTC 日不同扩窗（15:00Z 与 22:00Z）不共享缓存，后者查 [day, day+1]", async () => {
    const calls: Array<[string, string]> = [];
    const getFixturesFromSource = vi.fn(async (_sourceId: string, query: { dateFrom?: string; dateTo?: string }) => {
      calls.push([query.dateFrom ?? "", query.dateTo ?? ""]);
      return [
        makeApiFixture({ fixtureId: 1, statusShort: "FT", fulltimeHome: 1, fulltimeAway: 0 }),
        makeApiFixture({ fixtureId: 2, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 }),
      ];
    });
    const observe = createOneHourRecheckObserver({
      repo: {
        matchProviderMappings: {
          findByMatchId: async (matchId: string) => [mapping(matchId, matchId === "m-day" ? "1" : "2")],
        },
      },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource,
      },
      serverNow: NOW,
    });

    await observe(makeMatch("m-day", { kickoff_at: new Date("2026-08-08T15:00:00.000Z") }));
    await observe(makeMatch("m-night", { kickoff_at: new Date("2026-08-08T22:00:00.000Z") }));

    expect(getFixturesFromSource).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([
      ["2026-08-08", "2026-08-08"],
      ["2026-08-08", "2026-08-09"],
    ]);
  });
});

describe("pollDueMatches 复查分支", () => {
  it("到期复查与普通轮询同时到期时各走各的观察", async () => {
    const repo = new InMemoryRepository();
    const recheckMatch = makeMatch("00000000-0000-4000-8000-000000000421", {
      next_poll_at: new Date(NOW.getTime() - 120_000),
    });
    const pollMatch = makeMatch("00000000-0000-4000-8000-000000000422", {
      next_poll_at: new Date(NOW.getTime() - 60_000),
      recheck_at: new Date(NOW.getTime() + 60_000),
    });
    await repo.matches.insert(recheckMatch);
    await repo.matches.insert(pollMatch);
    const recheckObserve = vi.fn(async () => sources(2, 1, { source: "primary" }));
    const pollObserve = vi.fn(async () => IN_PLAY);

    const result = await pollDueMatches({
      repo,
      observe: pollObserve,
      serverNow: NOW,
      oneHourRecheck: { repo, observe: recheckObserve },
    });

    expect(recheckObserve).toHaveBeenCalledTimes(1);
    expect(recheckObserve).toHaveBeenCalledWith(recheckMatch);
    expect(pollObserve).toHaveBeenCalledTimes(1);
    expect(pollObserve).toHaveBeenCalledWith(pollMatch);
    expect(result.recheck).toEqual({ checked: 1, passed: 1, changed: 0, errors: [] });
    expect(result.errors).toEqual([]);
    expect((await repo.matches.findById(recheckMatch.match_id))?.recheck_status).toBe("passed");
    expect((await repo.matches.findById(pollMatch.match_id))?.next_poll_at).toEqual(
      new Date(NOW.getTime() + 60_000),
    );
  });

  it("单场复查抛错时记入 recheck.errors 并继续其余场次", async () => {
    const repo = new InMemoryRepository();
    const failing = makeMatch("00000000-0000-4000-8000-000000000431", {
      next_poll_at: new Date(NOW.getTime() - 120_000),
    });
    const following = makeMatch("00000000-0000-4000-8000-000000000432", {
      next_poll_at: new Date(NOW.getTime() - 60_000),
      recheck_at: new Date(NOW.getTime() + 60_000),
    });
    await repo.matches.insert(failing);
    await repo.matches.insert(following);
    const failure = new Error("recheck failed");
    const recheckObserve = vi.fn(async () => {
      throw failure;
    });
    const pollObserve = vi.fn(async () => IN_PLAY);

    const result = await pollDueMatches({
      repo,
      observe: pollObserve,
      serverNow: NOW,
      oneHourRecheck: { repo, observe: recheckObserve },
    });

    expect(result.recheck.errors).toEqual([failure]);
    expect(result.recheck.checked).toBe(1);
    expect(result.errors).toEqual([]);
    expect(pollObserve).toHaveBeenCalledTimes(1);
    expect(await repo.matches.findById(failing.match_id)).toEqual(failing);
    expect((await repo.matches.findById(following.match_id))?.next_poll_at).toEqual(
      new Date(NOW.getTime() + 60_000),
    );
  });
});

describe("副源留档", () => {
  function fiveDollarFixture(id: number, home: number, away: number) {
    const fixture = makeApiFixture({
      fixtureId: id,
      statusShort: "FT",
      fulltimeHome: home,
      fulltimeAway: away,
      leagueId: 4160026622,
    });
    fixture.provider = "5dollar";
    return fixture;
  }

  function bothMappings(matchId: string) {
    return [
      mapping(matchId, "1100001"),
      { ...mapping(matchId, "2200001"), provider: "5dollar" as const },
    ];
  }

  it("注入副源方法后，复查记录留下副源原始对象，primary 仍是主源对象", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000441", { result_provider_used: null });
    await repo.matches.insert(before);
    const primaryFixture = makeApiFixture({
      fixtureId: 1100001,
      statusShort: "FT",
      fulltimeHome: 3,
      fulltimeAway: 1,
    });
    const secondaryFixture = fiveDollarFixture(2200001, 0, 4);
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async (matchId) => bothMappings(matchId) } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "fd" as const,
        getFixturesFromSource: async (sourceId) => sourceId === "fd" ? [primaryFixture] : [secondaryFixture],
        getResultComparisonSources: () => [{ sourceId: "5d", role: "secondary" }],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    const reviews = await repo.resultReviews.findByMatchId(before.match_id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.raw_payloads.primary).toBe(primaryFixture);
    expect(reviews[0]?.raw_payloads.secondary).toBe(secondaryFixture);
  });

  it("主源与冻结比分一致、副源不同时仍 passed，且不写复查记录", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000442", { result_provider_used: null });
    await repo.matches.insert(before);
    const primaryFixture = makeApiFixture({
      fixtureId: 1100001,
      statusShort: "FT",
      fulltimeHome: 2,
      fulltimeAway: 1,
    });
    const getFixturesFromSource = vi.fn(async (sourceId: string) => (
      sourceId === "fd" ? [primaryFixture] : [fiveDollarFixture(2200001, 9, 0)]
    ));
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async (matchId) => bothMappings(matchId) } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "fd" as const,
        getFixturesFromSource,
        getResultComparisonSources: () => [{ sourceId: "5d", role: "secondary" }],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("passed");
    expect((await repo.matches.findById(before.match_id))?.recheck_status).toBe("passed");
    expect(await repo.resultReviews.findByMatchId(before.match_id)).toEqual([]);
    expect(getFixturesFromSource).toHaveBeenCalledTimes(2);
  });

  it("未注入副源方法时 secondary 为 null，复查记录行为不变", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000443");
    await repo.matches.insert(before);
    const primaryFixture = makeApiFixture({
      fixtureId: 1100001,
      statusShort: "FT",
      fulltimeHome: 3,
      fulltimeAway: 1,
    });
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping(before.match_id, "1100001")] } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource: async () => [primaryFixture],
      },
      serverNow: NOW,
    });

    await expect(observe(before)).resolves.toMatchObject({ secondary: null, primary: { raw: primaryFixture } });
    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    expect((await repo.resultReviews.findByMatchId(before.match_id))[0]?.raw_payloads).toEqual({
      primary: primaryFixture,
      secondary: undefined,
    });
  });

  it("主源不可用时降级到副源", async () => {
    const getFixturesFromSource = vi.fn(async (sourceId: string) => (
      sourceId === "fd" ? [] : [fiveDollarFixture(2200001, 1, 0)]
    ));
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => bothMappings("m-missing") } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "fd" as const,
        getFixturesFromSource,
        getResultComparisonSources: () => [{ sourceId: "5d", role: "secondary" }],
      },
      serverNow: NOW,
    });

    await expect(observe(makeMatch("m-missing", { result_provider_used: null }))).resolves.toMatchObject({
      primary: { match_status: "finished" },
    });
    expect(getFixturesFromSource).toHaveBeenCalledWith("5d", expect.anything());
  });
});

describe("F34 一小时复查按冻结/主源优先", () => {
  function primaryFixture(home: number, away: number) {
    return makeApiFixture({
      fixtureId: 1100001,
      statusShort: "FT",
      fulltimeHome: home,
      fulltimeAway: away,
    });
  }

  function matchMapping(matchId: string) {
    return { matchProviderMappings: { findByMatchId: async () => [mapping(matchId, "1100001")] } };
  }

  it("5d 失败且 BSD 与冻结比分一致时降级通过（passed）", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000451");
    await repo.matches.insert(before);
    const bsd = primaryFixture(2, 1);
    const getFixturesFromSource = vi.fn(async (sourceId: string) => {
      if (sourceId === "5d") throw new Error("503");
      return [bsd];
    });
    const observe = createOneHourRecheckObserver({
      repo: matchMapping(before.match_id),
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource,
        getResultComparisonSources: () => [{ sourceId: "bsd" as const, role: "secondary" as const }],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("passed");
    expect(await repo.matches.findById(before.match_id)).toMatchObject({
      recheck_status: "passed",
      next_poll_at: null,
    });
    expect(getFixturesFromSource).toHaveBeenCalledWith("bsd", expect.anything());
  });

  it("5d 失败且 BSD 比分不一致时判 changed 并记录复查", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000452");
    await repo.matches.insert(before);
    const getFixturesFromSource = vi.fn(async (sourceId: string) => {
      if (sourceId === "5d") throw new Error("503");
      return [primaryFixture(5, 0)];
    });
    const observe = createOneHourRecheckObserver({
      repo: matchMapping(before.match_id),
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource,
        getResultComparisonSources: () => [{ sourceId: "bsd" as const, role: "secondary" as const }],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    const reviews = await repo.resultReviews.findByMatchId(before.match_id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.raw_payloads.primary).toBeTruthy();
  });

  it("主源 5d 可用且比分一致时判 passed", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000453");
    await repo.matches.insert(before);
    const observe = createOneHourRecheckObserver({
      repo: matchMapping(before.match_id),
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource: async () => [primaryFixture(2, 1)],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("passed");
    expect(await repo.matches.findById(before.match_id)).toMatchObject({
      recheck_status: "passed",
      next_poll_at: null,
    });
  });

  it("主源 5d 可用且比分不一致时判 changed", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000454");
    await repo.matches.insert(before);
    const observe = createOneHourRecheckObserver({
      repo: matchMapping(before.match_id),
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource: async () => [primaryFixture(3, 0)],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    expect(await repo.resultReviews.findByMatchId(before.match_id)).toHaveLength(1);
  });

  it("getPrimaryResultSource 返回 null 时不抛异常，结果为 primary_unavailable", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000455", { result_provider_used: null });
    await repo.matches.insert(before);
    const getFixturesFromSource = vi.fn(async () => [primaryFixture(2, 1)]);
    const log = vi.fn();
    const observe = createOneHourRecheckObserver({
      repo: matchMapping(before.match_id),
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => null,
        getFixturesFromSource,
      },
      serverNow: NOW,
      log,
    });

    await expect(observe(before)).resolves.toEqual({ primary: null, secondary: null });
    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("primary_unavailable");
    const retryAt = new Date(NOW.getTime() + 5 * 60_000);
    expect(await repo.matches.findById(before.match_id)).toEqual({
      ...before,
      recheck_at: retryAt,
      recheck_attempts: 1,
      next_poll_at: retryAt,
      updated_at: NOW,
    });
    expect(getFixturesFromSource).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith({
      event: "one_hour_recheck_primary_source_unknown",
      match_id: before.match_id,
      league_id: LEAGUE_ID,
    });
  });
});

describe("R1 杯赛复查携带 leagueKey", () => {
  it("efl_cup 复查主源查询带 leagueKey 且保留原 leagueId", async () => {
    const fixture = makeApiFixture({
      fixtureId: 1100001,
      statusShort: "FT",
      fulltimeHome: 2,
      fulltimeAway: 1,
    });
    let receivedQuery: { leagueKey?: string; leagueId?: string } | undefined;
    const getFixturesFromSource = vi.fn(async (_sourceId: string, query: { leagueKey?: string; leagueId?: string }) => {
      receivedQuery = query;
      return [fixture];
    });
    const observe = createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping("m-cup", "1100001")] } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource,
      },
      serverNow: NOW,
    });

    await observe(makeMatch("m-cup", { league_id: "efl_cup" as Match["league_id"] }));

    expect(getFixturesFromSource).toHaveBeenCalledTimes(1);
    expect(receivedQuery?.leagueKey).toBe("efl_cup");
    expect(receivedQuery?.leagueId).toBe("48");
  });
});

describe("F36 一小时复查记录状态撤回", () => {
  function statusFixture(statusShort: string, home: number | null, away: number | null) {
    return makeApiFixture({
      fixtureId: 1100001,
      statusShort,
      fulltimeHome: home,
      fulltimeAway: away,
    });
  }

  function observerFor(matchId: string, fixture: ReturnType<typeof makeApiFixture>) {
    return createOneHourRecheckObserver({
      repo: { matchProviderMappings: { findByMatchId: async () => [mapping(matchId, "1100001")] } },
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d" as const,
        getFixturesFromSource: async () => [fixture],
      },
      serverNow: NOW,
    });
  }

  it("冻结后主源返回 cancelled 且无正式比分时记录 changed 并清空 next_poll_at", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000461");
    await repo.matches.insert(before);
    const fixture = statusFixture("CANC", null, null);
    const observe = observerFor(before.match_id, fixture);

    await expect(observe(before)).resolves.toMatchObject({
      primary: {
        match_status: "cancelled",
        regular_home_score: null,
        regular_away_score: null,
      },
      secondary: null,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    expect(await repo.matches.findById(before.match_id)).toMatchObject({
      recheck_status: "changed",
      next_poll_at: null,
      regular_home_score: 2,
      regular_away_score: 1,
      settlement_status: "settled",
    });
    const reviews = await repo.resultReviews.findByMatchId(before.match_id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      kind: "one_hour_recheck_changed",
      observed_score: {
        home: null,
        away: null,
        status: "cancelled",
        provider: "api_football",
        observed_at: NOW,
      },
    });
  });

  it("主源返回 live 且无比分时同样判 changed", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000462");
    await repo.matches.insert(before);
    const observe = observerFor(before.match_id, statusFixture("1H", null, null));

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("changed");
    expect(await repo.matches.findById(before.match_id)).toMatchObject({
      recheck_status: "changed",
      next_poll_at: null,
    });
    const reviews = await repo.resultReviews.findByMatchId(before.match_id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.observed_score).toMatchObject({
      home: null,
      away: null,
      status: "live",
    });
  });

  it("主源返回 finished 但缺正式比分时仍为 primary_unavailable，不写复查", async () => {
    const repo = new InMemoryRepository();
    const before = makeMatch("00000000-0000-4000-8000-000000000463");
    await repo.matches.insert(before);
    const observe = observerFor(before.match_id, statusFixture("FT", null, null));

    await expect(observe(before)).resolves.toEqual({ primary: null, secondary: null });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, before);

    expect(action).toBe("primary_unavailable");
    const retryAt = new Date(NOW.getTime() + 5 * 60_000);
    expect(await repo.matches.findById(before.match_id)).toEqual({
      ...before,
      recheck_at: retryAt,
      recheck_attempts: 1,
      next_poll_at: retryAt,
      updated_at: NOW,
    });
    expect(await repo.resultReviews.findByMatchId(before.match_id)).toEqual([]);
  });

  it("1 小时复查缺失 5d mapping 时通过 team_provider_mappings + kickoff 回退匹配并回写映射 (CR-V03-07)", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000469", {
      home_team_id: "00000000-0000-4000-8000-000000000491",
      away_team_id: "00000000-0000-4000-8000-000000000492",
    });
    await repo.matches.insert(match);
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: match.match_id,
      provider: Provider.Bsd,
      provider_match_id: "bsd-469",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.home_team_id,
      provider: Provider.FiveDollar,
      provider_team_id: "5d-491",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: match.away_team_id,
      provider: Provider.FiveDollar,
      provider_team_id: "5d-492",
      created_at: NOW,
      updated_at: NOW,
    });

    const primary5dFixture = {
      ...makeApiFixture({
        fixtureId: 660469,
        statusShort: "FT",
        fulltimeHome: 2,
        fulltimeAway: 1,
        date: KICKOFF.toISOString(),
        timestamp: Math.floor(KICKOFF.getTime() / 1000),
      }),
      provider: "5dollar" as const,
      league: { id: "4160026622", season: "2026", round: "01" },
      teams: { home: { id: "5d-491", name: "H" }, away: { id: "5d-492", name: "A" } },
    };

    const observe = createOneHourRecheckObserver({
      repo,
      client: {
        getFixtures: async () => [],
        getPrimaryResultSource: () => "5d",
        getFixturesFromSource: async () => [primary5dFixture],
      },
      serverNow: NOW,
    });

    const action = await runOneHourRecheckForMatch({
      repo,
      observe,
      serverNow: NOW,
      newReviewId: () => REVIEW_ID,
    }, match);

    expect(action).toBe("passed");
    expect((await repo.matches.findById(match.match_id))?.recheck_status).toBe("passed");
    expect(await repo.matchProviderMappings.findByMatchId(match.match_id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "5dollar", provider_match_id: "660469" }),
      ]),
    );
  });
});
