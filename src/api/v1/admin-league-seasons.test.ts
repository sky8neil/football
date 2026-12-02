import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import Ajv from "ajv";
import YAML from "yaml";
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

  it("returns phase and champion poll fields on PATCH, with next poll time as an ISO string", async () => {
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
    const pollAt = new Date("2026-11-20T08:30:00.000Z");
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: "chinese_super_league",
      season_id: "2025",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "partial",
      completion_status: "open",
      completion_confirmed_at: null,
      reopened_at: null,
      reopen_count: 0,
      ended_at: null,
      manual_override: null,
      champion_team_name: null,
      season_phase_state: "playoff_pending",
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: pollAt,
      created_at: NOW,
      updated_at: NOW,
    });
    const config = loadGatewayRuntimeConfig({
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
      FOOTBALL_MATCH_CURSOR_SECRET: "admin-league-seasons-phase-test-secret",
    });
    const services = {
      session: new SessionService(repo),
      matches: new MatchQueryService(repo, config.match_cursor_secret),
    };
    const rateLimiter = new InMemoryRateLimiter();

    const patchRes = await handleGatewayRequest({
      method: "PATCH",
      path: "/v1/admin/league-seasons/chinese_super_league/2025",
      query: {},
      body: {
        champion_team_name: "上海海港",
        reason: "补记冠军轮询状态",
      },
      trusted_openid: ADMIN_OPENID,
      server_now: NOW,
      config,
      services,
      repo,
      rate_limiter: rateLimiter,
    });

    expect(patchRes.status).toBe(200);
    const data = (patchRes.body as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      season_phase_state: "playoff_pending",
      champion_status: "confirmed",
      champion_source: "manual",
      champion_next_poll_at: null,
    });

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

    const spec = YAML.parse(await readFile(new URL("./openapi.yaml", import.meta.url), "utf8")) as {
      components: { schemas: Record<string, unknown> };
    };
    const ajv = new Ajv({ nullable: false, allErrors: true });
    ajv.addSchema({ $id: "https://football.local/openapi.json", components: spec.components });
    const validateList = ajv.compile({
      $ref: "https://football.local/openapi.json#/components/schemas/AdminLeagueSeasonsEnvelope",
    });
    const validatePatch = ajv.compile({
      $ref: "https://football.local/openapi.json#/components/schemas/AdminUpdateLeagueSeasonEnvelope",
    });

    expect(validateList(listRes.body), JSON.stringify(validateList.errors)).toBe(true);
    expect(validatePatch(patchRes.body), JSON.stringify(validatePatch.errors)).toBe(true);
  });
});
