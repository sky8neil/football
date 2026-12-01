import { describe, expect, it } from "vitest";
import { InMemoryRateLimiter } from "./rate-limit.js";
import { AdminRole, AdminStatus, LeagueId, SCHEMA_VERSION } from "../../domain/enums.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import { SessionService } from "../../application/session.js";
import { MatchQueryService } from "../../application/match-query.js";
import { LeagueStatusService } from "../../application/league-status-service.js";
import { handleGatewayRequest } from "../../gateway/assemble.js";
import { loadGatewayRuntimeConfig } from "../../gateway/config.js";

const NOW = new Date("2026-12-01T02:00:00Z");
const ADMIN_OPENID = "wx-admin-openid";

describe("admin league seasons gateway endpoints", () => {
  it("lists, updates league season + champion, and invalidates cached /v1/leagues/status", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert({
      schema_version: SCHEMA_VERSION,
      admin_id: "00000000-0000-4000-8000-000000000001",
      openid: ADMIN_OPENID,
      role: AdminRole.Admin,
      status: AdminStatus.Active,
      created_at: NOW,
      updated_at: NOW,
    });
    const config = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
      FOOTBALL_MATCH_CURSOR_SECRET: "admin-league-seasons-test-secret",
    });
    const leagueStatus = new LeagueStatusService(repo, { cacheTtlMs: 60_000 });
    const services = {
      session: new SessionService(repo),
      matches: new MatchQueryService(repo, config.match_cursor_secret),
      league_status: leagueStatus,
    };
    const rateLimiter = new InMemoryRateLimiter();

    const beforeStatus = await handleGatewayRequest({
      method: "GET",
      path: "/v1/leagues/status",
      query: {},
      body: undefined,
      server_now: NOW,
      config,
      services,
      repo,
      rate_limiter: rateLimiter,
    });
    expect(beforeStatus.status).toBe(200);
    const beforeCsl = (beforeStatus.body as { data: { items: Array<{ league_id: string; phase: string; champion_team_name: string | null }> } }).data.items
      .find((item) => item.league_id === LeagueId.ChineseSuperLeague);
    expect(beforeCsl).toMatchObject({ phase: "break", champion_team_name: null });

    const listRes = await handleGatewayRequest({
      method: "GET",
      path: "/v1/admin/league-seasons",
      query: { league_id: "chinese_super_league" },
      body: undefined,
      trusted_openid: ADMIN_OPENID,
      server_now: NOW,
      config,
      services,
      repo,
      rate_limiter: rateLimiter,
    });
    expect(listRes.status).toBe(200);
    expect((listRes.body as { data: { items: unknown[] } }).data.items).toHaveLength(1);

    const patchRes = await handleGatewayRequest({
      method: "PATCH",
      path: "/v1/admin/league-seasons/chinese_super_league/2026",
      query: {},
      body: {
        manual_completed: true,
        champion_team_name: "上海海港",
        reason: "2026 中超人工收官",
      },
      trusted_openid: ADMIN_OPENID,
      server_now: NOW,
      config,
      services,
      repo,
      rate_limiter: rateLimiter,
    });
    expect(patchRes.status).toBe(200);
    expect((patchRes.body as { data: Record<string, unknown> }).data).toMatchObject({
      league_id: "chinese_super_league",
      season_id: "2026",
      completion_status: "completed",
      champion_team_name: "上海海港",
      audit_id: expect.any(String),
    });

    const afterStatus = await handleGatewayRequest({
      method: "GET",
      path: "/v1/leagues/status",
      query: {},
      body: undefined,
      server_now: new Date(NOW.getTime() + 1_000),
      config,
      services,
      repo,
      rate_limiter: rateLimiter,
    });
    expect(afterStatus.status).toBe(200);
    const afterCsl = (afterStatus.body as { data: { items: Array<{ league_id: string; phase: string; active_season_id: string; champion_team_name: string | null }> } }).data.items
      .find((item) => item.league_id === LeagueId.ChineseSuperLeague);
    expect(afterCsl).toMatchObject({
      phase: "completed",
      active_season_id: "2026",
      champion_team_name: "上海海港",
    });
  });
});
