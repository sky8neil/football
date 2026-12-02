import { describe, expect, it } from "vitest";
import {
  AdminAuditAction,
  AdminAuditEntityType,
  AdminRole,
  AdminStatus,
} from "../domain/enums.js";
import type { Admin, ResultReview } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { AdminResultReviewsService } from "./admin-result-reviews.js";

const NOW = new Date("2026-08-09T12:00:00.000Z");
const ADMIN_OPENID = "admin-result-reviews-openid";
const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const MATCH_ID = "00000000-0000-4000-8000-000000000301";
const REVIEW_ID = "00000000-0000-4000-8000-000000000401";
const OTHER_REVIEW_ID = "00000000-0000-4000-8000-000000000402";
const MISSING_REVIEW_ID = "00000000-0000-4000-8000-000000000999";
const CREATED_AT = new Date("2026-08-09T00:00:00.000Z");

function makeAdmin(overrides: Partial<Admin> = {}): Admin {
  return {
    schema_version: 1,
    admin_id: ADMIN_ID,
    openid: ADMIN_OPENID,
    status: AdminStatus.Active,
    role: AdminRole.Admin,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeReview(overrides: Partial<ResultReview> = {}): ResultReview {
  return {
    schema_version: 1,
    review_id: REVIEW_ID,
    kind: "second_confirm_mismatch",
    match_id: MATCH_ID,
    league_id: "premier_league",
    season_id: "2026_2027",
    frozen_score: {
      home: 2,
      away: 1,
      frozen_at: CREATED_AT,
      provider: "5dollar",
    },
    observed_score: {
      home: 3,
      away: 1,
      status: "finished",
      observed_at: CREATED_AT,
      provider: "bsd",
    },
    raw_payloads: {},
    status: "open",
    resolved_by: null,
    resolved_at: null,
    resolution: null,
    created_at: CREATED_AT,
    ...overrides,
  };
}

describe("AdminResultReviewsService", () => {
  it("按 status/kind 筛选并保持仓储返回顺序", async () => {
    const repo = new InMemoryRepository();
    const olderOpen = makeReview({
      review_id: "00000000-0000-4000-8000-000000000411",
      created_at: new Date("2026-08-09T01:00:00.000Z"),
    });
    const newerOpen = makeReview({
      review_id: "00000000-0000-4000-8000-000000000413",
      created_at: new Date("2026-08-09T03:00:00.000Z"),
    });
    const openRecheck = makeReview({
      review_id: "00000000-0000-4000-8000-000000000412",
      kind: "one_hour_recheck_changed",
      created_at: new Date("2026-08-09T02:00:00.000Z"),
    });
    const resolved = makeReview({
      review_id: "00000000-0000-4000-8000-000000000414",
      status: "resolved",
      created_at: new Date("2026-08-09T04:00:00.000Z"),
    });
    await repo.resultReviews.insert(olderOpen);
    await repo.resultReviews.insert(openRecheck);
    await repo.resultReviews.insert(newerOpen);
    await repo.resultReviews.insert(resolved);
    const service = new AdminResultReviewsService(repo);

    expect(
      await service.list({ status: "open", kind: "second_confirm_mismatch" }),
    ).toEqual([newerOpen, olderOpen]);
    expect(
      await service.list({ status: null, kind: "one_hour_recheck_changed" }),
    ).toEqual([openRecheck]);
    expect(await service.list({ status: null, kind: null })).toEqual([
      resolved,
      newerOpen,
      openRecheck,
      olderOpen,
    ]);
  });

  it("成功关闭复查并写入一条审计日志", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert(makeAdmin());
    await repo.resultReviews.insert(makeReview());
    const service = new AdminResultReviewsService(repo);

    const outcome = await service.resolve(
      ADMIN_OPENID,
      REVIEW_ID,
      { reason: "  已人工确认赛果无误  " },
      NOW,
    );

    expect(outcome.review).toMatchObject({
      review_id: REVIEW_ID,
      status: "resolved",
      resolved_by: ADMIN_ID,
      resolved_at: NOW,
      resolution: "已人工确认赛果无误",
    });
    expect(outcome.audit_log).toMatchObject({
      admin_id: ADMIN_ID,
      action: AdminAuditAction.ResolveResultReview,
      entity_type: AdminAuditEntityType.ResultReview,
      entity_id: REVIEW_ID,
      reason: "已人工确认赛果无误",
    });

    expect(await repo.resultReviews.findById(REVIEW_ID)).toEqual(outcome.review);
    expect(await repo.adminAuditLogs.findByEntity("result_review", REVIEW_ID)).toEqual([
      outcome.audit_log,
    ]);
  });

  it("复查记录不存在时返回 RESULT_REVIEW_NOT_FOUND", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert(makeAdmin());
    const service = new AdminResultReviewsService(repo);

    await expect(
      service.resolve(ADMIN_OPENID, MISSING_REVIEW_ID, { reason: "missing" }, NOW),
    ).rejects.toMatchObject({ code: "RESULT_REVIEW_NOT_FOUND" });
  });

  it("已关闭的复查记录返回冲突且不重复写审计", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert(makeAdmin());
    const resolved = makeReview({
      status: "resolved",
      resolved_by: ADMIN_ID,
      resolved_at: CREATED_AT,
      resolution: "already_done",
    });
    await repo.resultReviews.insert(resolved);
    const service = new AdminResultReviewsService(repo);

    await expect(
      service.resolve(ADMIN_OPENID, REVIEW_ID, { reason: "duplicate" }, NOW),
    ).rejects.toMatchObject({ code: "RESULT_REVIEW_ALREADY_RESOLVED" });

    expect(await repo.resultReviews.findById(REVIEW_ID)).toEqual(resolved);
    expect(await repo.adminAuditLogs.findByEntity("result_review", REVIEW_ID)).toEqual([]);
  });

  it("空白 reason 不写库", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert(makeAdmin());
    const open = makeReview({ review_id: OTHER_REVIEW_ID });
    await repo.resultReviews.insert(open);
    const service = new AdminResultReviewsService(repo);

    await expect(
      service.resolve(ADMIN_OPENID, OTHER_REVIEW_ID, { reason: "   \n\t  " }, NOW),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(await repo.resultReviews.findById(OTHER_REVIEW_ID)).toEqual(open);
    expect(await repo.adminAuditLogs.findByEntity("result_review", OTHER_REVIEW_ID)).toEqual([]);
  });

  it("resolveMatchSummaries 返回对应比赛的主客队名与开球时间 (CR-V03-15)", async () => {
    const repo = new InMemoryRepository();
    const homeTeamId = "00000000-0000-4000-8000-000000000501";
    const awayTeamId = "00000000-0000-4000-8000-000000000502";
    await repo.teams.insert({
      schema_version: 1,
      team_id: homeTeamId,
      league_id: "premier_league",
      name: "Arsenal",
      name_zh: "阿森纳",
      short_name: "ARS",
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teams.insert({
      schema_version: 1,
      team_id: awayTeamId,
      league_id: "premier_league",
      name: "Chelsea FC",
      name_zh: null,
      short_name: "CHE",
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.matches.insert({
      schema_version: 1,
      match_id: MATCH_ID,
      canonical_match_id: MATCH_ID,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: homeTeamId,
      away_team_id: awayTeamId,
      kickoff_at: CREATED_AT,
      kickoff_confirmed: true,
      prediction_deadline_at: CREATED_AT,
      prediction_closed_at: CREATED_AT,
      period_anchor_at: CREATED_AT,
      match_status: "finished",
      settlement_status: "settled",
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      result_version: 1,
      settled_result_version: 1,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: CREATED_AT,
      settled_at: CREATED_AT,
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
    });

    const service = new AdminResultReviewsService(repo);
    const summaries = await service.resolveMatchSummaries([MATCH_ID, MATCH_ID]);
    expect(summaries.get(MATCH_ID)).toEqual({
      home_team_name: "阿森纳",
      away_team_name: "Chelsea FC",
      kickoff_at: CREATED_AT.toISOString(),
    });
  });
});
