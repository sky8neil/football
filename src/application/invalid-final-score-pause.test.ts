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
  INVALID_FINAL_SCORE_AUTO_RETRY_LIMIT,
  ProviderFixtureSyncService,
  isInvalidFinalScoreAutoRetryPaused,
} from "./provider-fixture-sync.js";
import { loadActiveWindowFixtures } from "./provider-window-loader.js";
import {
  DueMatchPollFailureCollector,
  createDueMatchFallbackObserver,
  createDueMatchObserver,
} from "./due-match-observer.js";

const BASE_NOW = new Date("2026-12-21T10:00:00.000Z");

function makeMatch(id: string): Match {
  return {
    schema_version: SCHEMA_VERSION,
    match_id: id,
    canonical_match_id: id,
    superseded_by: null,
    league_id: "coupe_de_france",
    season_id: "2025_2026",
    round_id: "r64",
    home_team_id: "team-home",
    away_team_id: "team-away",
    kickoff_at: new Date("2026-12-21T07:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-12-21T06:55:00.000Z"),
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
    created_at: new Date("2026-12-20T00:00:00.000Z"),
    updated_at: new Date("2026-12-20T00:00:00.000Z"),
  };
}

function invalidFinalScoreFixture(externalId: string): ApiFootballFixture {
  return {
    provider: Provider.ApiFootball,
    fixture: {
      id: Number(externalId),
      date: "2026-12-21T07:00:00.000Z",
      timestamp: Math.floor(Date.parse("2026-12-21T07:00:00.000Z") / 1000),
      status: { short: "FT" },
    },
    league: { id: 66, season: 2025, round: "Round of 64" },
    teams: {
      home: { id: 101, name: "Home FC" },
      away: { id: 102, name: "Away FC" },
    },
    goals: { home: null, away: 1 },
    score: {
      fulltime: { home: null, away: 1 },
      extratime: { home: null, away: null },
      penalty: { home: null, away: null },
    },
  };
}

describe("I-07 INVALID_FINAL_SCORE 3-strike auto-retry pause & resume loop", () => {
  it("pauses post_finish_verify after 3 consecutive INVALID_FINAL_SCORE without writing MatchManualControl and resumes after reset/resolve", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("match-cdf-656587");
    await repo.matches.insert(match);
    await repo.matchProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      match_id: match.match_id,
      provider: Provider.ApiFootball,
      provider_match_id: "656587",
      created_at: BASE_NOW,
      updated_at: BASE_NOW,
    });

    const sync = new ProviderFixtureSyncService(repo);
    const fixture = invalidFinalScoreFixture("656587");

    // 1st and 2nd failure: not paused yet
    for (let i = 1; i <= 2; i += 1) {
      const now = new Date(BASE_NOW.getTime() + i * 60_000);
      const outcome = await sync.applyFixture(fixture, { fixture }, now);
      expect(outcome).toMatchObject({
        kind: "failed",
        anomaly_types: expect.arrayContaining([AnomalyType.InvalidFinalScore]),
      });
      expect(await isInvalidFinalScoreAutoRetryPaused(repo, match.match_id)).toBe(false);
    }

    // 3rd failure: pauses auto retry in open anomaly details, does NOT write manual_control
    const t3 = new Date(BASE_NOW.getTime() + 3 * 60_000);
    await sync.applyFixture(fixture, { fixture }, t3);
    expect(INVALID_FINAL_SCORE_AUTO_RETRY_LIMIT).toBe(3);
    expect(await isInvalidFinalScoreAutoRetryPaused(repo, match.match_id)).toBe(true);

    const savedMatch = await repo.matches.findById(match.match_id);
    expect(savedMatch?.manual_control).toBeUndefined();

    const anomaly = await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`);
    expect(anomaly).not.toBeNull();
    expect(anomaly?.status).toBe(AnomalyStatus.Open);
    expect(anomaly?.details).toMatchObject({
      attempt_count: 3,
      auto_retry_paused: true,
      provider_fixture_id: "656587",
      last_failed_at: t3.toISOString(),
    });

    // post_finish_verify skips this match completely (0 provider calls)
    const getFixtures = vi.fn(async () => []);
    await loadActiveWindowFixtures(repo, { getFixtures }, "post_finish_verify", t3);
    expect(getFixtures).not.toHaveBeenCalled();

    // Operator resets auto_retry_paused: false -> post_finish_verify resumes
    await repo.anomalies.update({
      ...anomaly!,
      details: { ...anomaly!.details, auto_retry_paused: false },
    });
    expect(await isInvalidFinalScoreAutoRetryPaused(repo, match.match_id)).toBe(false);
    await loadActiveWindowFixtures(repo, { getFixtures }, "post_finish_verify", t3);
    expect(getFixtures).toHaveBeenCalledTimes(1);
  });
});

describe("I-04 DueMatchPollFailureCollector & debug per-match failure logs", () => {
  it("logs per-match observe/fallback failures at debug level and emits one aggregated summary", async () => {
    const logs: Record<string, unknown>[] = [];
    const collector = new DueMatchPollFailureCollector();
    const repo = new InMemoryRepository();
    const observe = createDueMatchObserver({
      repo,
      client: {
        getFixtures: async () => { throw new Error("proxy all down"); },
      },
      serverNow: BASE_NOW,
      log: (entry) => logs.push(entry),
      failureCollector: collector,
    });
    const observeFallback = createDueMatchFallbackObserver({
      repo,
      client: {
        getFixturesFromSource: async () => [],
        getResultComparisonSources: () => [],
        getPrimaryResultSource: () => "bsd",
      },
      serverNow: BASE_NOW,
      log: (entry) => logs.push(entry),
      failureCollector: collector,
    })!;

    for (let i = 1; i <= 5; i += 1) {
      const m = makeMatch(`m-${i}`);
      await observe(m);
      await observeFallback(m);
    }

    const perMatchObserve = logs.filter((e) => e.event === "due_match_poll_observe_failed");
    const perMatchNoSource = logs.filter((e) => e.event === "due_match_poll_fallback_no_source");
    expect(perMatchObserve).toHaveLength(5);
    expect(perMatchObserve.every((e) => e.level === "debug")).toBe(true);
    expect(perMatchNoSource).toHaveLength(5);
    expect(perMatchNoSource.every((e) => e.level === "debug")).toBe(true);

    collector.flush((entry) => logs.push(entry));
    const summaries = logs.filter((e) => e.event === "due_match_poll_failures_summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      event: "due_match_poll_failures_summary",
      severity: "warn",
      total_count: 10,
      groups: expect.arrayContaining([
        {
          event: "due_match_poll_observe_failed",
          reason: "proxy all down",
          league_id: "coupe_de_france",
          count: 5,
          sample_match_ids: ["m-1", "m-2", "m-3"],
        },
        {
          event: "due_match_poll_fallback_no_source",
          reason: "no_fallback_source",
          league_id: "coupe_de_france",
          count: 5,
          sample_match_ids: ["m-1", "m-2", "m-3"],
        },
      ]),
    });
  });
});
