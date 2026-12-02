import { describe, expect, it } from "vitest";
import type { ResultReview } from "../domain/types.js";
import { InMemoryRepository } from "./repositories.js";

const NOW = new Date("2026-08-09T00:00:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000201";

function makeReview(overrides: Partial<ResultReview> = {}): ResultReview {
  return {
    schema_version: 1,
    review_id: "00000000-0000-4000-8000-000000000101",
    kind: "second_confirm_mismatch",
    match_id: MATCH_ID,
    league_id: "premier_league",
    season_id: "2026",
    frozen_score: {
      home: 1,
      away: 0,
      frozen_at: NOW,
      provider: "5dollar",
    },
    observed_score: {
      home: 2,
      away: 0,
      status: "finished",
      observed_at: NOW,
      provider: "bsd",
    },
    raw_payloads: { primary: { id: "primary" }, secondary: { id: "secondary" } },
    status: "open",
    resolved_by: null,
    resolved_at: null,
    resolution: null,
    created_at: NOW,
    ...overrides,
  };
}

describe("InMemoryRepository - result_reviews", () => {
  it("新增后可按 ID 读取，并在事务内锁定后更新", async () => {
    const repo = new InMemoryRepository();
    const review = makeReview();
    await repo.resultReviews.insert(review);

    expect(await repo.resultReviews.findById(review.review_id)).toEqual(review);
    expect(await repo.resultReviews.findById("00000000-0000-4000-8000-000000000199")).toBeNull();

    const resolvedAt = new Date("2026-08-09T01:00:00.000Z");
    const resolved = {
      ...review,
      status: "resolved" as const,
      resolved_by: "admin-1",
      resolved_at: resolvedAt,
      resolution: "confirmed",
    };
    await repo.withTransaction(async (tx) => {
      expect(await tx.resultReviews!.findByIdForUpdate(review.review_id)).toEqual(review);
      await tx.resultReviews!.update(resolved);
    });

    expect(await repo.resultReviews.findById(review.review_id)).toEqual(resolved);
  });

  it("按 status/kind 筛选并按 created_at 倒序", async () => {
    const repo = new InMemoryRepository();
    const olderOpen = makeReview({
      review_id: "00000000-0000-4000-8000-000000000101",
      created_at: new Date("2026-08-09T01:00:00.000Z"),
    });
    const newerOpen = makeReview({
      review_id: "00000000-0000-4000-8000-000000000103",
      created_at: new Date("2026-08-09T03:00:00.000Z"),
    });
    const openRecheck = makeReview({
      review_id: "00000000-0000-4000-8000-000000000102",
      kind: "one_hour_recheck_changed",
      created_at: new Date("2026-08-09T02:00:00.000Z"),
    });
    const resolved = makeReview({
      review_id: "00000000-0000-4000-8000-000000000104",
      status: "resolved",
      created_at: new Date("2026-08-09T04:00:00.000Z"),
    });
    await repo.resultReviews.insert(olderOpen);
    await repo.resultReviews.insert(openRecheck);
    await repo.resultReviews.insert(newerOpen);
    await repo.resultReviews.insert(resolved);

    expect(await repo.resultReviews.list({
      status: "open",
      kind: "second_confirm_mismatch",
    })).toEqual([newerOpen, olderOpen]);
    expect(await repo.resultReviews.list({
      status: null,
      kind: "one_hour_recheck_changed",
    })).toEqual([openRecheck]);
  });

  it("按 match_id 查询", async () => {
    const repo = new InMemoryRepository();
    const older = makeReview({
      review_id: "00000000-0000-4000-8000-000000000111",
      created_at: new Date("2026-08-09T01:00:00.000Z"),
    });
    const newer = makeReview({
      review_id: "00000000-0000-4000-8000-000000000112",
      created_at: new Date("2026-08-09T02:00:00.000Z"),
    });
    const other = makeReview({
      review_id: "00000000-0000-4000-8000-000000000113",
      match_id: "00000000-0000-4000-8000-000000000202",
      created_at: new Date("2026-08-09T03:00:00.000Z"),
    });
    await repo.resultReviews.insert(older);
    await repo.resultReviews.insert(other);
    await repo.resultReviews.insert(newer);

    expect(await repo.resultReviews.findByMatchId(MATCH_ID)).toEqual([newer, older]);
  });

  it("新增与更新参与事务回滚", async () => {
    const repo = new InMemoryRepository();
    const existing = makeReview();
    await repo.resultReviews.insert(existing);
    const extra = makeReview({
      review_id: "00000000-0000-4000-8000-000000000120",
    });
    const updated = {
      ...existing,
      status: "resolved" as const,
      resolved_by: "admin-1",
      resolved_at: new Date("2026-08-09T01:00:00.000Z"),
      resolution: "confirmed",
    };

    await expect(
      repo.withTransaction(async (tx) => {
        await tx.resultReviews!.insert(extra);
        await tx.resultReviews!.update(updated);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    expect(await repo.resultReviews.findById(existing.review_id)).toEqual(existing);
    expect(await repo.resultReviews.findById(extra.review_id)).toBeNull();
  });
});
