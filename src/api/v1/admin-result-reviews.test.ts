import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import Ajv from "ajv";
import YAML from "yaml";
import { AdminResultReviewsService } from "../../application/admin-result-reviews.js";
import { AdminRole, AdminStatus } from "../../domain/enums.js";
import type { ResultReview } from "../../domain/types.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import {
  getAdminResultReviews,
  postAdminResolveResultReview,
  validateAdminResultReviewsQuery,
} from "./admin-result-reviews.js";
import { InMemoryRateLimiter } from "./rate-limit.js";

const NOW = new Date("2026-08-09T12:00:00.000Z");
const REVIEW_ID = "00000000-0000-4000-8000-000000000401";

function makeReview(overrides: Partial<ResultReview> = {}): ResultReview {
  return {
    schema_version: 1,
    review_id: REVIEW_ID,
    kind: "second_confirm_mismatch",
    match_id: "00000000-0000-4000-8000-000000000301",
    league_id: "premier_league",
    season_id: "2026_2027",
    frozen_score: {
      home: 2,
      away: 1,
      frozen_at: new Date("2026-08-09T00:00:00.000Z"),
      provider: "5dollar",
    },
    observed_score: {
      home: 3,
      away: 1,
      status: "finished",
      observed_at: new Date("2026-08-09T00:30:00.000Z"),
      provider: "bsd",
    },
    raw_payloads: { primary: { fixture: 39 } },
    status: "open",
    resolved_by: null,
    resolved_at: null,
    resolution: null,
    created_at: new Date("2026-08-09T01:00:00.000Z"),
    ...overrides,
  };
}

function makeFakeService(review: ResultReview = makeReview()) {
  return {
    authorizeAdmin: vi.fn(async () => undefined),
    list: vi.fn(async () => [review]),
    resolve: vi.fn(async () => ({
      admin_id: "00000000-0000-4000-8000-000000000001",
      review: {
        ...review,
        status: "resolved" as const,
        resolved_by: "00000000-0000-4000-8000-000000000001",
        resolved_at: NOW,
        resolution: "已确认",
      },
      audit_log: {} as never,
    })),
  };
}

describe("admin result reviews query", () => {
  it("缺省筛选绑定为 null", () => {
    expect(validateAdminResultReviewsQuery({})).toEqual({ status: null, kind: null });
    expect(
      validateAdminResultReviewsQuery({
        status: "open",
        kind: "one_hour_recheck_changed",
      }),
    ).toEqual({ status: "open", kind: "one_hour_recheck_changed" });
  });

  it("拒绝非法 status 和未定义参数", () => {
    expect(() => validateAdminResultReviewsQuery({ status: "pending" })).toThrowError(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
    expect(() => validateAdminResultReviewsQuery({ extra: "x" })).toThrowError(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
  });
});

describe("admin result reviews API", () => {
  it("成功列表把 Date 转成 ISO 并传递缺省为 null 的筛选", async () => {
    const service = makeFakeService();

    const response = await getAdminResultReviews(service, {
      trusted_openid: "trusted-admin-openid",
      query: {},
      server_now: NOW,
      request_id: "request-result-reviews-list",
      rate_limiter: new InMemoryRateLimiter(),
    });

    expect(service.list).toHaveBeenCalledWith({ status: null, kind: null });
    expect(response.status).toBe(200);
    expect(response.body.request_id).toBe("request-result-reviews-list");
    expect(response.body.data.items).toEqual([{
      review_id: REVIEW_ID,
      kind: "second_confirm_mismatch",
      match_id: "00000000-0000-4000-8000-000000000301",
      league_id: "premier_league",
      season_id: "2026_2027",
      frozen_score: {
        home: 2,
        away: 1,
        frozen_at: "2026-08-09T00:00:00.000Z",
        provider: "5dollar",
      },
      observed_score: {
        home: 3,
        away: 1,
        status: "finished",
        observed_at: "2026-08-09T00:30:00.000Z",
        provider: "bsd",
      },
      raw_payloads: { primary: { fixture: 39 } },
      status: "open",
      resolved_by: null,
      resolved_at: null,
      resolution: null,
      created_at: "2026-08-09T01:00:00.000Z",
    }]);
  });

  it("成功关闭返回关闭后的摘要", async () => {
    const service = makeFakeService();

    const response = await postAdminResolveResultReview(service, {
      trusted_openid: "trusted-admin-openid",
      review_id: REVIEW_ID,
      query: {},
      body: { reason: "已确认" },
      server_now: NOW,
      request_id: "request-result-reviews-resolve",
      rate_limiter: new InMemoryRateLimiter(),
    });

    expect(service.resolve).toHaveBeenCalledWith(
      "trusted-admin-openid",
      REVIEW_ID,
      { reason: "已确认" },
      NOW,
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        review_id: REVIEW_ID,
        status: "resolved",
        resolved_at: NOW.toISOString(),
        resolution: "已确认",
      },
      request_id: "request-result-reviews-resolve",
    });
  });

  it("仓储存在比赛与球队时列表响应附加 match_summary (CR-V03-15)", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert({
      schema_version: 1,
      admin_id: "00000000-0000-4000-8000-000000000001",
      openid: "trusted-admin-openid",
      role: AdminRole.Admin,
      status: AdminStatus.Active,
      created_at: NOW,
      updated_at: NOW,
    });
    const homeTeamId = "00000000-0000-4000-8000-000000000601";
    const awayTeamId = "00000000-0000-4000-8000-000000000602";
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
      name: "Liverpool",
      name_zh: "利物浦",
      short_name: "LIV",
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    });
    const kickoff = new Date("2026-08-08T14:00:00.000Z");
    await repo.matches.insert({
      schema_version: 1,
      match_id: "00000000-0000-4000-8000-000000000301",
      canonical_match_id: "00000000-0000-4000-8000-000000000301",
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: homeTeamId,
      away_team_id: awayTeamId,
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: kickoff,
      prediction_closed_at: kickoff,
      period_anchor_at: kickoff,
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
      finish_detected_at: kickoff,
      settled_at: kickoff,
      created_at: kickoff,
      updated_at: kickoff,
    });
    await repo.resultReviews.insert(makeReview());

    const response = await getAdminResultReviews(new AdminResultReviewsService(repo), {
      trusted_openid: "trusted-admin-openid",
      query: {},
      server_now: NOW,
      request_id: "request-result-reviews-summary",
      rate_limiter: new InMemoryRateLimiter(),
    });

    expect(response.body.data.items[0]?.match_summary).toEqual({
      home_team_name: "阿森纳",
      away_team_name: "利物浦",
      kickoff_at: kickoff.toISOString(),
    });

    const resolveRes = await postAdminResolveResultReview(new AdminResultReviewsService(repo), {
      trusted_openid: "trusted-admin-openid",
      review_id: REVIEW_ID,
      query: {},
      body: { reason: "已核对官方比分" },
      server_now: NOW,
      request_id: "request-result-reviews-resolve-check",
      rate_limiter: new InMemoryRateLimiter(),
    });

    const rawSpec = await readFile(new URL("./openapi.yaml", import.meta.url), "utf8");
    const spec = YAML.parse(rawSpec) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };
    expect(spec.paths["/admin/result-reviews"]).toBeDefined();
    expect(spec.paths["/admin/result-reviews/{review_id}/resolve"]).toBeDefined();

    const ajv = new Ajv({ nullable: false, allErrors: true });
    ajv.addSchema({ $id: "https://football.local/openapi.json", components: spec.components });
    const validateList = ajv.compile({
      $ref: "https://football.local/openapi.json#/components/schemas/AdminResultReviewsEnvelope",
    });
    const validateResolve = ajv.compile({
      $ref: "https://football.local/openapi.json#/components/schemas/AdminResolveResultReviewEnvelope",
    });
    expect(validateList(response.body), JSON.stringify(validateList.errors)).toBe(true);
    expect(validateResolve(resolveRes.body), JSON.stringify(validateResolve.errors)).toBe(true);
  });
});
