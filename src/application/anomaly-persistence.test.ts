import { describe, expect, it } from "vitest";
import { AnomalyStatus, AnomalyType } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import {
  AnomalyPersistenceService,
  MATCH_REVIEW_COOLDOWN_MS,
  computeMatchReviewUpdate,
  isMatchReviewEligible,
} from "./anomaly-persistence.js";

const MATCH_ID = newUuid();
const FIRST_SEEN = new Date("2026-08-09T00:00:00.000Z");
const SECOND_SEEN = new Date("2026-08-09T00:10:00.000Z");

function anomalyOf(result: Awaited<ReturnType<AnomalyPersistenceService["persist"]>>) {
  if (result.anomaly === null) {
    throw new Error("expected persisted anomaly");
  }
  return result.anomaly;
}

describe("AnomalyPersistenceService", () => {
  it("按 match_id:type 创建 anomaly，并重复 open 时更新同一记录", async () => {
    const repo = new InMemoryRepository();
    const service = new AnomalyPersistenceService(repo);

    const first = await service.persist(
      MATCH_ID,
      AnomalyType.LiveSyncStale,
      { open: true, blocking: false },
      { last_successful_sync_at: null },
      FIRST_SEEN,
    );
    const second = await service.persist(
      MATCH_ID,
      AnomalyType.LiveSyncStale,
      { open: true, blocking: false },
      { last_successful_sync_at: "2026-08-09T00:00:01.000Z" },
      SECOND_SEEN,
    );

    expect(first.kind).toBe("created");
    expect(second.kind).toBe("updated");
    expect(anomalyOf(second).anomaly_id).toBe(anomalyOf(first).anomaly_id);
    expect(anomalyOf(second)).toMatchObject({
      anomaly_key: `${MATCH_ID}:${AnomalyType.LiveSyncStale}`,
      match_id: MATCH_ID,
      type: AnomalyType.LiveSyncStale,
      blocking: false,
      status: AnomalyStatus.Open,
      first_seen_at: FIRST_SEEN,
      last_seen_at: SECOND_SEEN,
      occurrence_count: 2,
      details: { last_successful_sync_at: "2026-08-09T00:00:01.000Z" },
      resolved_at: null,
      resolution: null,
    });
  });

  it("仅按确定性 resolve 规则关闭已有 anomaly，恢复后再次 open 可重开", async () => {
    const repo = new InMemoryRepository();
    const service = new AnomalyPersistenceService(repo);

    const opened = await service.persist(
      MATCH_ID,
      AnomalyType.LiveSyncStale,
      { open: true, blocking: false },
      { source: "provider" },
      FIRST_SEEN,
    );
    const resolved = await service.persist(
      MATCH_ID,
      AnomalyType.LiveSyncStale,
      {
        open: false,
        blocking: false,
        resolve: { resolution: "sync recovered", resolvedAt: SECOND_SEEN },
      },
      { source: "provider" },
      SECOND_SEEN,
    );

    expect(resolved.kind).toBe("resolved");
    expect(anomalyOf(resolved)).toMatchObject({
      anomaly_id: anomalyOf(opened).anomaly_id,
      status: AnomalyStatus.Resolved,
      occurrence_count: 1,
      first_seen_at: FIRST_SEEN,
      last_seen_at: FIRST_SEEN,
      resolved_at: SECOND_SEEN,
      resolution: "sync recovered",
    });

    const reopened = await service.persist(
      MATCH_ID,
      AnomalyType.LiveSyncStale,
      { open: true, blocking: false },
      { source: "provider", retry: 2 },
      new Date("2026-08-09T00:20:00.000Z"),
    );
    expect(reopened.kind).toBe("updated");
    expect(anomalyOf(reopened)).toMatchObject({
      anomaly_id: anomalyOf(opened).anomaly_id,
      status: AnomalyStatus.Open,
      occurrence_count: 2,
      resolved_at: null,
      resolution: null,
      details: { source: "provider", retry: 2 },
    });
  });

  it("没有既有记录时不会凭空创建 resolved anomaly", async () => {
    const repo = new InMemoryRepository();
    const service = new AnomalyPersistenceService(repo);

    const result = await service.persist(
      MATCH_ID,
      AnomalyType.LiveSyncStale,
      {
        open: false,
        blocking: false,
        resolve: { resolution: "not applicable", resolvedAt: FIRST_SEEN },
      },
      {},
      FIRST_SEEN,
    );

    expect(result).toEqual({ kind: "unchanged", anomaly: null });
    expect(
      await repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.LiveSyncStale}`),
    ).toBeNull();
  });

  it("无效 server_now 时在 anomaly 读写前 Fail Closed", async () => {
    const repo = new InMemoryRepository();
    const service = new AnomalyPersistenceService(repo);

    await expect(
      service.persist(
        MATCH_ID,
        AnomalyType.LiveSyncStale,
        { open: true, blocking: false },
        { source: "provider" },
        new Date("invalid"),
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { field: "server_now" },
    });

    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.LiveSyncStale}`),
    ).resolves.toBeNull();
  });
});

describe("T3/A07 match review eligibility & cooldown", () => {
  it("tracks consecutive_same_reason, keeps first_seen_at immutable, is idempotent by event_id, resets on reason change, does not roll cooldown, and clears on resolve", async () => {
    const repo = new InMemoryRepository();
    const service = new AnomalyPersistenceService(repo);
    const t0 = new Date("2026-12-19T01:00:00.000Z");
    const t1 = new Date("2026-12-19T01:03:00.000Z");
    const t2 = new Date("2026-12-19T01:05:00.000Z");
    const t3 = new Date("2026-12-19T01:06:00.000Z");
    const t4 = new Date("2026-12-19T01:10:00.000Z");
    const t5 = new Date("2026-12-19T01:26:00.000Z");

    // 1st failure: normal cadence (next_review_at = null)
    const r1 = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { reason: "missing_extra_time", checkedAt: t0, eventId: "ev-1" } },
      { score_reason: "missing_extra_time" },
      t0,
    );
    expect(anomalyOf(r1)).toMatchObject({
      first_seen_at: t0,
      last_checked_at: t0,
      next_review_at: null,
      consecutive_same_reason: 1,
      last_review_reason: "missing_extra_time",
      last_review_event_id: "ev-1",
      occurrence_count: 1,
    });
    expect(isMatchReviewEligible([anomalyOf(r1)], t1)).toEqual({ eligible: true, nextReviewAt: null });

    // Duplicate event_id replay: idempotent, no increment
    const r1Dup = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { reason: "missing_extra_time", checkedAt: t1, eventId: "ev-1" } },
      { score_reason: "missing_extra_time" },
      t1,
    );
    expect(r1Dup.kind).toBe("unchanged");
    expect(anomalyOf(r1Dup)).toMatchObject({
      first_seen_at: t0,
      consecutive_same_reason: 1,
      next_review_at: null,
      occurrence_count: 1,
    });

    // 2nd identical failure: triggers 15m cooldown from actual completion (t1)
    const r2 = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { reason: "missing_extra_time", checkedAt: t1, eventId: "ev-2" } },
      { score_reason: "missing_extra_time" },
      t1,
    );
    const expectedCooldownUntil = new Date(t1.getTime() + MATCH_REVIEW_COOLDOWN_MS);
    expect(anomalyOf(r2)).toMatchObject({
      first_seen_at: t0,
      last_checked_at: t1,
      next_review_at: expectedCooldownUntil,
      consecutive_same_reason: 2,
      last_review_reason: "missing_extra_time",
      last_review_event_id: "ev-2",
      occurrence_count: 2,
    });
    expect(isMatchReviewEligible([anomalyOf(r2)], t2)).toEqual({
      eligible: false,
      nextReviewAt: expectedCooldownUntil,
    });

    // Repeat identical failure while still in cooldown: must NOT roll forward next_review_at
    const r2Early = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { reason: "missing_extra_time", checkedAt: t2, eventId: "ev-3" } },
      { score_reason: "missing_extra_time" },
      t2,
    );
    expect(anomalyOf(r2Early).first_seen_at).toEqual(t0);
    expect(anomalyOf(r2Early).consecutive_same_reason).toBe(3);
    expect(anomalyOf(r2Early).next_review_at).toEqual(expectedCooldownUntil);

    // Reason changed: resets counter to 1 and clears cooldown (normal cadence)
    const rChange = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { reason: "invalid_fulltime", checkedAt: t3, eventId: "ev-4" } },
      { score_reason: "invalid_fulltime" },
      t3,
    );
    expect(anomalyOf(rChange)).toMatchObject({
      first_seen_at: t0,
      last_checked_at: t3,
      next_review_at: null,
      consecutive_same_reason: 1,
      last_review_reason: "invalid_fulltime",
      last_review_event_id: "ev-4",
    });
    expect(isMatchReviewEligible([anomalyOf(rChange)], t4)).toEqual({ eligible: true, nextReviewAt: null });

    // Resolve clears cooldown fields completely
    const resolved = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: false, blocking: true, resolve: { resolution: "provider_valid_final_score", resolvedAt: t5 } },
      {},
      t5,
    );
    expect(anomalyOf(resolved)).toMatchObject({
      status: AnomalyStatus.Resolved,
      last_checked_at: t5,
      next_review_at: null,
      consecutive_same_reason: 0,
      last_review_reason: null,
      last_review_event_id: null,
    });
    expect(isMatchReviewEligible([anomalyOf(resolved)], t4)).toEqual({ eligible: true, nextReviewAt: null });
  });

  it("treats legacy anomalies without next_review_at as eligible", () => {
    const legacy = {
      schema_version: 1,
      anomaly_id: newUuid(),
      anomaly_key: `${MATCH_ID}:${AnomalyType.InvalidFinalScore}`,
      match_id: MATCH_ID,
      type: AnomalyType.InvalidFinalScore,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: FIRST_SEEN,
      last_seen_at: FIRST_SEEN,
      occurrence_count: 3,
      details: {},
      resolved_at: null,
      resolution: null,
    };
    expect(isMatchReviewEligible([legacy], SECOND_SEEN)).toEqual({ eligible: true, nextReviewAt: null });
    const update = computeMatchReviewUpdate(legacy, { reason: "missing_total", checkedAt: SECOND_SEEN });
    expect(update.first_seen_at).toEqual(FIRST_SEEN);
    expect(update.consecutive_same_reason).toBe(1);
    expect(update.next_review_at).toBeNull();
  });

  it("[A07] isolates review counts and cooldown per provider, deduplicates older event IDs, and rejects out-of-order events", async () => {
    const repo = new InMemoryRepository();
    const service = new AnomalyPersistenceService(repo);
    const t0 = new Date("2026-12-19T02:00:00.000Z");
    const t1 = new Date("2026-12-19T02:03:00.000Z");
    const t2 = new Date("2026-12-19T02:04:00.000Z");
    const tOld = new Date("2026-12-19T02:01:00.000Z");

    await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { provider: "bsd", reason: "missing_extra_time", checkedAt: t0, eventId: "ev-bsd-1" } },
      { score_reason: "missing_extra_time" },
      t0,
    );
    const secondBsd = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { provider: "bsd", reason: "missing_extra_time", checkedAt: t1, eventId: "ev-bsd-2" } },
      { score_reason: "missing_extra_time" },
      t1,
    );
    const a2 = anomalyOf(secondBsd);
    expect(isMatchReviewEligible([a2], t2, "bsd")).toEqual({
      eligible: false,
      nextReviewAt: new Date(t1.getTime() + MATCH_REVIEW_COOLDOWN_MS),
    });
    // Another source (5dollar) MUST NOT be blocked by bsd cooldown
    expect(isMatchReviewEligible([a2], t2, "5dollar")).toEqual({ eligible: true, nextReviewAt: null });

    // Replaying older eventId ev-bsd-1 after ev-bsd-2 MUST be deduplicated
    const replayOldId = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { provider: "bsd", reason: "missing_extra_time", checkedAt: t2, eventId: "ev-bsd-1" } },
      { score_reason: "missing_extra_time" },
      t2,
    );
    expect(replayOldId.kind).toBe("unchanged");
    expect(anomalyOf(replayOldId).review_by_provider?.bsd?.consecutive_same_reason).toBe(2);

    // Out-of-order older timestamp MUST NOT overwrite newer review state
    const outOfOrder = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { provider: "bsd", reason: "invalid_component", checkedAt: tOld, eventId: "ev-bsd-old" } },
      { score_reason: "invalid_component" },
      tOld,
    );
    expect(outOfOrder.kind).toBe("unchanged");
    expect(anomalyOf(outOfOrder).review_by_provider?.bsd?.last_review_reason).toBe("missing_extra_time");
    expect(anomalyOf(outOfOrder).review_by_provider?.bsd?.last_checked_at).toEqual(t1);

    // Single failure on 5dollar keeps 5dollar eligible AND keeps bsd cooled down
    const after5d = await service.persist(
      MATCH_ID,
      AnomalyType.InvalidFinalScore,
      { open: true, blocking: true, review: { provider: "5dollar", reason: "missing_total", checkedAt: t2, eventId: "ev-5d-1" } },
      { score_reason: "missing_total" },
      t2,
    );
    const a5d = anomalyOf(after5d);
    expect(isMatchReviewEligible([a5d], t2, "bsd").eligible).toBe(false);
    expect(isMatchReviewEligible([a5d], t2, "5dollar").eligible).toBe(true);
    expect(a5d.next_review_at).toBeNull();
  });
});
