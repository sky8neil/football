import { describe, expect, it } from "vitest";
import { AnomalyStatus, AnomalyType, MatchStatus, SettlementStatus, SyncJobType } from "../domain/enums.js";
import type { Anomaly, Match } from "../domain/types.js";
import { activeWindow } from "./provider-active-window.js";

const NOW = new Date("2026-10-11T12:00:00.000Z");

function match(kickoffAt: Date, status: Match["match_status"] = MatchStatus.Scheduled): Match {
  return {
    kickoff_at: kickoffAt,
    match_status: status,
    settlement_status: SettlementStatus.Pending,
    finish_detected_at: null,
  } as Match;
}

describe("activeWindow", () => {
  it("selects scheduled fixtures between T-24h and T-2h", () => {
    const twoHourCheckpoint = match(new Date(NOW.getTime() + 2 * 60 * 60_000));
    const twoHourCheckpointTail = match(new Date(NOW.getTime() + 2 * 60 * 60_000 + 59_999));
    const outsideTwoHourCheckpoint = match(new Date(NOW.getTime() + 2 * 60 * 60_000 + 60_000));
    const thirtyMinuteCheckpoint = match(new Date(NOW.getTime() + 30 * 60_000));
    const outsideThirtyMinuteCheckpoint = match(new Date(NOW.getTime() + 30 * 60_000 + 60_000));

    expect(activeWindow([
      twoHourCheckpoint,
      twoHourCheckpointTail,
      outsideTwoHourCheckpoint,
      thirtyMinuteCheckpoint,
      outsideThirtyMinuteCheckpoint,
    ], NOW, SyncJobType.NearMatch)).toEqual([
      twoHourCheckpointTail,
      outsideTwoHourCheckpoint,
    ]);
  });

  it("includes live and scheduled matches only from kickoff T-6h through T+2h", () => {
    const scheduledSevenHoursAgo = match(new Date(NOW.getTime() - 7 * 60 * 60_000));
    const scheduledFiveHoursAgo = match(new Date(NOW.getTime() - 5 * 60 * 60_000));
    const liveSevenHoursAgo = match(new Date(NOW.getTime() - 7 * 60 * 60_000), MatchStatus.Live);
    const liveThreeHoursAgo = match(new Date(NOW.getTime() - 3 * 60 * 60_000), MatchStatus.Live);
    const lowerBoundary = match(new Date(NOW.getTime() - 6 * 60 * 60_000));
    const upperBoundary = match(new Date(NOW.getTime() + 2 * 60 * 60_000));
    const outsideUpperBoundary = match(new Date(NOW.getTime() + 2 * 60 * 60_000 + 60_000));

    expect(activeWindow([
      scheduledSevenHoursAgo,
      scheduledFiveHoursAgo,
      liveSevenHoursAgo,
      liveThreeHoursAgo,
      lowerBoundary,
      upperBoundary,
      outsideUpperBoundary,
    ], NOW, SyncJobType.LiveMatch)).toEqual([
      scheduledFiveHoursAgo,
      liveThreeHoursAgo,
      lowerBoundary,
      upperBoundary,
    ]);
  });

  it("keeps near_match selection independent of the live window cutoff", () => {
    const staleScheduled = match(new Date(NOW.getTime() - 7 * 60 * 60_000));
    expect(activeWindow([staleScheduled], NOW, SyncJobType.NearMatch)).toEqual([]);
  });

  it("selects unsettled finished matches and only the daily tick after 24 hours", () => {
    const finished = match(new Date(NOW.getTime() - 2 * 60 * 60_000), MatchStatus.Finished);
    finished.finish_detected_at = NOW;
    const overdue = match(new Date(NOW.getTime() - 25 * 60 * 60_000), MatchStatus.Finished);
    overdue.finish_detected_at = NOW;
    expect(activeWindow([finished, overdue], NOW, SyncJobType.PostFinishVerify)).toEqual([finished]);
    const staleLive = match(new Date(NOW.getTime() - 7 * 60 * 60_000), MatchStatus.Live);
    expect(activeWindow([staleLive], NOW, SyncJobType.PostFinishVerify)).toEqual([]);
    expect(activeWindow([overdue], new Date("2026-10-12T00:00:00.000Z"), SyncJobType.PostFinishVerify)).toEqual([overdue]);
    overdue.settlement_status = SettlementStatus.Settled;
    expect(activeWindow([overdue], new Date("2026-10-12T00:00:00.000Z"), SyncJobType.PostFinishVerify)).toEqual([]);
  });

  it.each([MatchStatus.Scheduled, MatchStatus.Live])("将超时 %s 独占交给恢复任务", (status) => {
    const now = new Date("2026-10-12T00:00:00.000Z");
    const stale = { ...match(new Date(now.getTime() - 25 * 3600_000), status), canonical_match_id: "group" };
    const boundary = match(new Date(now.getTime() - 6 * 3600_000), status);
    const superseded = { ...stale, superseded_by: "replacement" };
    expect(activeWindow([stale], now, SyncJobType.LiveMatch)).toEqual([]);
    expect(activeWindow([stale], now, SyncJobType.PostFinishVerify)).toEqual([]);
    expect(activeWindow([stale, boundary, superseded], now, SyncJobType.StaleRecovery)).toEqual([stale]);
  });

  it("includeOverdueDailyFallback 覆盖 00:00 单分钟限制以支持持久化补跑 (A-S3-09)", () => {
    const offMidnight = new Date("2026-10-12T00:03:00.000Z");
    const overdue = match(new Date(offMidnight.getTime() - 30 * 60 * 60_000), MatchStatus.Finished);
    overdue.finish_detected_at = new Date(offMidnight.getTime() - 28 * 60 * 60_000);
    expect(activeWindow([overdue], offMidnight, SyncJobType.PostFinishVerify)).toEqual([]);
    expect(activeWindow([overdue], offMidnight, SyncJobType.PostFinishVerify, { includeOverdueDailyFallback: true })).toEqual([overdue]);
    expect(activeWindow([overdue], offMidnight, SyncJobType.PostFinishVerify, { includeOverdueDailyFallback: false })).toEqual([]);
  });

  it("T3/A07 filters only matches with open blocking anomaly next_review_at > now while healthy and legacy matches remain eligible", () => {
    const bad = { ...match(new Date(NOW.getTime() - 2 * 60 * 60_000), MatchStatus.Finished), match_id: "m-bad", finish_detected_at: NOW };
    const good = { ...match(new Date(NOW.getTime() - 2 * 60 * 60_000), MatchStatus.Finished), match_id: "m-good", finish_detected_at: NOW };
    const legacy = { ...match(new Date(NOW.getTime() - 2 * 60 * 60_000), MatchStatus.Finished), match_id: "m-legacy", finish_detected_at: NOW };
    const futureReview = new Date(NOW.getTime() + 15 * 60_000);
    const map = new Map<string, Anomaly[]>([
      ["m-bad", [{
        schema_version: 1,
        anomaly_id: "a-bad",
        anomaly_key: "m-bad:INVALID_FINAL_SCORE",
        match_id: "m-bad",
        type: AnomalyType.InvalidFinalScore,
        blocking: true,
        status: AnomalyStatus.Open,
        first_seen_at: NOW,
        last_seen_at: NOW,
        occurrence_count: 2,
        details: {},
        resolved_at: null,
        resolution: null,
        next_review_at: futureReview,
      }]],
      ["m-legacy", [{
        schema_version: 1,
        anomaly_id: "a-legacy",
        anomaly_key: "m-legacy:INVALID_FINAL_SCORE",
        match_id: "m-legacy",
        type: AnomalyType.InvalidFinalScore,
        blocking: true,
        status: AnomalyStatus.Open,
        first_seen_at: NOW,
        last_seen_at: NOW,
        occurrence_count: 2,
        details: {},
        resolved_at: null,
        resolution: null,
      }]],
    ]);
    expect(activeWindow([bad, good, legacy], NOW, SyncJobType.PostFinishVerify, { openBlockingAnomaliesByMatch: map }))
      .toEqual([good, legacy]);
    expect(activeWindow([bad, good, legacy], futureReview, SyncJobType.PostFinishVerify, { openBlockingAnomaliesByMatch: map }))
      .toEqual([bad, good, legacy]);
  });
});
