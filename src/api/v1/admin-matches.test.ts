import { describe, expect, it, vi } from "vitest";
import {
  AdminRole,
  AdminStatus,
  MatchStatus,
  SettlementStatus,
} from "../../domain/enums.js";
import type { Admin, Match } from "../../domain/types.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import { AdminMatchesService } from "../../application/admin-matches.js";
import { AdminManualMatchControlService } from "../../application/manual-match-control.js";
import { InMemoryRateLimiter } from "./rate-limit.js";
import {
  getAdminMatches,
  patchAdminManualMatchControl,
  postAdminResumeMatchAuto,
} from "./admin-matches.js";

const NOW = new Date("2026-12-03T14:49:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000010";
const ADMIN_OPENID = "admin-openid";

function makeAdmin(): Admin {
  return {
    schema_version: 1,
    admin_id: "00000000-0000-4000-8000-000000000001",
    openid: ADMIN_OPENID,
    status: AdminStatus.Active,
    role: AdminRole.Admin,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeMatch(): Match {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "14",
    round_name: "Regular Season - 14",
    home_team_id: "00000000-0000-4000-8000-000000000011",
    away_team_id: "00000000-0000-4000-8000-000000000012",
    kickoff_at: new Date("2026-12-03T15:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-12-03T14:50:00.000Z"),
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
    created_at: NOW,
    updated_at: NOW,
  };
}

async function seed(): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  await repo.admins.insert(makeAdmin());
  await repo.matches.insert(makeMatch());
  return repo;
}

describe("admin matches HTTP handlers", () => {
  it("GET /v1/admin/matches 鉴权、查询白名单与返回列表", async () => {
    const repo = await seed();
    const service = new AdminMatchesService(repo);
    const rateLimiter = new InMemoryRateLimiter();

    await expect(
      getAdminMatches(service, {
        trusted_openid: "not-an-admin",
        query: {},
        server_now: NOW,
        request_id: "r1",
        rate_limiter: rateLimiter,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      getAdminMatches(service, {
        trusted_openid: ADMIN_OPENID,
        query: { unexpected: "x" },
        server_now: NOW,
        request_id: "r2",
        rate_limiter: rateLimiter,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const res = await getAdminMatches(service, {
      trusted_openid: ADMIN_OPENID,
      query: { control_mode: "auto", limit: "50" },
      server_now: NOW,
      request_id: "r3",
      rate_limiter: rateLimiter,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0]).toMatchObject({
      match_id: MATCH_ID,
      control_mode: "auto",
      match_status: MatchStatus.Scheduled,
      manual_control: null,
      provider_last_observed: null,
      open_blocking_anomaly_count: 0,
    });
  });

  it("列表查询把 status / control_mode 下推到仓储窗口查询", async () => {
    const repo = await seed();
    const spy = vi.spyOn(
      InMemoryRepository.prototype as unknown as { findByKickoffWindow: (...args: unknown[]) => unknown },
      "findByKickoffWindow",
    );
    const service = new AdminMatchesService(repo);
    await service.listMatches(ADMIN_OPENID, {
      status: "scheduled",
      control_mode: "manual",
      limit: "50",
    }, NOW);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "scheduled",
        control_mode: "manual",
      }),
    );
  });

  it("PATCH manual-control 拒绝未知字段与 finished，成功时返回 manual 摘要", async () => {
    const repo = await seed();
    const service = new AdminManualMatchControlService(repo);
    const rateLimiter = new InMemoryRateLimiter();

    await expect(
      patchAdminManualMatchControl(service, {
        trusted_openid: ADMIN_OPENID,
        match_id: MATCH_ID,
        body: { match_status: "live", reason: "x", extra: 1 },
        server_now: NOW,
        request_id: "r1",
        rate_limiter: rateLimiter,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      patchAdminManualMatchControl(service, {
        trusted_openid: ADMIN_OPENID,
        match_id: MATCH_ID,
        body: { match_status: "finished", reason: "x" },
        server_now: NOW,
        request_id: "r2",
        rate_limiter: rateLimiter,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const res = await patchAdminManualMatchControl(service, {
      trusted_openid: ADMIN_OPENID,
      match_id: MATCH_ID,
      body: {
        match_status: "scheduled",
        kickoff_at: "2026-12-03T15:30:00.000Z",
        reason: "官方推迟 30 分钟",
      },
      server_now: NOW,
      request_id: "r3",
      rate_limiter: rateLimiter,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      match_id: MATCH_ID,
      control_mode: "manual",
      match_status: MatchStatus.Scheduled,
      kickoff_at: "2026-12-03T15:30:00.000Z",
      prediction_deadline_at: "2026-12-03T15:20:00.000Z",
      audit_id: expect.any(String),
    });
  });

  it("POST auto-mode 校验原因并返回 deferred 即时同步结果", async () => {
    const repo = await seed();
    await repo.matches.update({
      ...(await repo.matches.findById(MATCH_ID))!,
      control_mode: "manual",
    });
    const service = new AdminManualMatchControlService(repo);
    const rateLimiter = new InMemoryRateLimiter();

    await expect(
      postAdminResumeMatchAuto(service, {
        trusted_openid: ADMIN_OPENID,
        match_id: MATCH_ID,
        body: { reason: "" },
        server_now: NOW,
        request_id: "r1",
        rate_limiter: rateLimiter,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const res = await postAdminResumeMatchAuto(service, {
      trusted_openid: ADMIN_OPENID,
      match_id: MATCH_ID,
      body: { reason: "API 已恢复更新" },
      server_now: NOW,
      request_id: "r2",
      rate_limiter: rateLimiter,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      match_id: MATCH_ID,
      control_mode: "auto",
      immediate_sync: { status: "deferred" },
      audit_id: expect.any(String),
    });
  });
});
