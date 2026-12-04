import { describe, expect, it, vi } from "vitest";
import { AnomalyType, MatchStatus, SettlementStatus } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import {
  STALE_SCHEDULED_GRACE_MS,
  STALE_SCHEDULED_SWEEP_LIMIT,
  sweepStaleScheduledMatches,
} from "./stale-scheduled-sweep.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeMatch(
  matchId: string,
  kickoffAt: Date,
  overrides: Partial<Match> = {},
): Match {
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: "home-team",
    away_team_id: "away-team",
    kickoff_at: kickoffAt,
    kickoff_confirmed: true,
    prediction_deadline_at: new Date(kickoffAt.getTime() - 600_000),
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: MatchStatus.Scheduled,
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
    created_at: kickoffAt,
    updated_at: kickoffAt,
    ...overrides,
  };
}

function sweepAnomalyKey(matchId: string): string {
  return `${matchId}:${AnomalyType.ProviderDataInvalid}`;
}

describe("stale scheduled sweep", () => {
  it("过期 1 天不扫", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch("match-1d", new Date(NOW.getTime() - DAY_MS)));
    const result = await sweepStaleScheduledMatches(repo, NOW);
    expect(result).toEqual({ scanned: 0, updated: 0, skipped: 0 });
    expect(await repo.matches.findById("match-1d")).toMatchObject({
      match_status: MatchStatus.Scheduled,
    });
  });

  it("恰好 7 天不扫，超过 7 天扫并落终态", async () => {
    const repo = new InMemoryRepository();
    const exactly = new Date(NOW.getTime() - STALE_SCHEDULED_GRACE_MS);
    const over = new Date(exactly.getTime() - 1);
    await repo.matches.insert(makeMatch("match-exactly-7d", exactly));
    await repo.matches.insert(makeMatch("match-over-7d", over));

    const result = await sweepStaleScheduledMatches(repo, NOW);
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0 });
    expect(await repo.matches.findById("match-exactly-7d")).toMatchObject({
      match_status: MatchStatus.Scheduled,
    });
    expect(await repo.matches.findById("match-over-7d")).toMatchObject({
      match_status: MatchStatus.Cancelled,
      recheck_status: "missed",
      next_poll_at: null,
      updated_at: NOW,
    });
    expect(await repo.anomalies.findByKey(sweepAnomalyKey("match-over-7d"))).toMatchObject({
      blocking: false,
      status: "open",
      details: expect.objectContaining({
        reason: "stale_scheduled_swept",
        match_id: "match-over-7d",
        league_id: "premier_league",
        kickoff_at: over,
        last_status: MatchStatus.Scheduled,
      }),
    });
  });

  it("已 cancelled / 已有 recheck_status 的场次跳过", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch(
      "match-cancelled",
      new Date(NOW.getTime() - 8 * DAY_MS),
      { match_status: MatchStatus.Cancelled, recheck_status: "missed" },
    ));
    await repo.matches.insert(makeMatch(
      "match-rechecked",
      new Date(NOW.getTime() - 8 * DAY_MS),
      { recheck_status: "pending" },
    ));

    const result = await sweepStaleScheduledMatches(repo, NOW);
    // cancelled 不在 scheduled 扫描条件内；recheck_status 非空的 scheduled 被识别为 skipped。
    expect(result).toEqual({ scanned: 1, updated: 0, skipped: 1 });
    expect(await repo.matches.findById("match-cancelled")).toMatchObject({
      match_status: MatchStatus.Cancelled,
      recheck_status: "missed",
    });
    expect(await repo.matches.findById("match-rechecked")).toMatchObject({
      match_status: MatchStatus.Scheduled,
      recheck_status: "pending",
    });
  });

  it("manual 控制场次即使超期也跳过，不落终态", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch(
      "match-manual",
      new Date(NOW.getTime() - 8 * DAY_MS),
      { control_mode: "manual" },
    ));
    await repo.matches.insert(makeMatch(
      "match-auto",
      new Date(NOW.getTime() - 8 * DAY_MS),
    ));

    const result = await sweepStaleScheduledMatches(repo, NOW);

    expect(result).toEqual({ scanned: 2, updated: 1, skipped: 1 });
    expect(await repo.matches.findById("match-manual")).toMatchObject({
      match_status: MatchStatus.Scheduled,
      control_mode: "manual",
    });
    expect(await repo.matches.findById("match-auto")).toMatchObject({
      match_status: MatchStatus.Cancelled,
    });
  });

  it("单次最多处理 200 场", async () => {
    const repo = new InMemoryRepository();
    const total = STALE_SCHEDULED_SWEEP_LIMIT + 5;
    for (let index = 0; index < total; index += 1) {
      await repo.matches.insert(makeMatch(
        `match-bulk-${String(index).padStart(3, "0")}`,
        new Date(NOW.getTime() - 8 * DAY_MS - index * 60_000),
      ));
    }

    const result = await sweepStaleScheduledMatches(repo, NOW);
    expect(result).toEqual({
      scanned: STALE_SCHEDULED_SWEEP_LIMIT,
      updated: STALE_SCHEDULED_SWEEP_LIMIT,
      skipped: 0,
    });
    const remaining = await repo.matches.findByKickoffWindow!({
      from: new Date(0),
      to: new Date(NOW.getTime() - STALE_SCHEDULED_GRACE_MS),
      status: MatchStatus.Scheduled,
      limit: total,
    });
    expect(remaining).toHaveLength(5);
  });

  it("异常幂等：同场次跑两次只插一条", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch(
      "match-idempotent",
      new Date(NOW.getTime() - 8 * DAY_MS),
    ));

    const first = await sweepStaleScheduledMatches(repo, NOW);
    const second = await sweepStaleScheduledMatches(repo, NOW);
    expect(first).toEqual({ scanned: 1, updated: 1, skipped: 0 });
    expect(second).toEqual({ scanned: 0, updated: 0, skipped: 0 });

    const page = await repo.anomalies.findPage({
      status: "open",
      blocking: false,
      after: null,
      limit: 10,
    });
    const swept = page.items.filter(
      (anomaly) => anomaly.details.reason === "stale_scheduled_swept",
    );
    expect(swept).toHaveLength(1);
    expect(swept[0]?.anomaly_key).toBe(sweepAnomalyKey("match-idempotent"));
  });

  it("每次运行打一条 stale_scheduled_swept 日志", async () => {
    const repo = new InMemoryRepository();
    await repo.matches.insert(makeMatch(
      "match-log",
      new Date(NOW.getTime() - 8 * DAY_MS),
    ));
    const log = vi.fn();
    await sweepStaleScheduledMatches(repo, NOW, { log });
    expect(log).toHaveBeenCalledWith({
      event: "stale_scheduled_swept",
      scanned: 1,
      updated: 1,
      skipped: 0,
      limit: 200,
    });
  });
});
