import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryRateLimiter } from "./rate-limit.js";
import { MatchQueryService } from "../../application/match-query.js";
import { SessionService } from "../../application/session.js";
import { AdminRole, AdminStatus } from "../../domain/enums.js";
import { conflictError } from "../../domain/errors.js";
import type { Admin } from "../../domain/types.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import { handleGatewayRequest, type GatewayRequestInput } from "../../gateway/assemble.js";
import { LOCAL_PUBLIC_SOURCE, type GatewayRuntimeConfig } from "../../gateway/config.js";
import { getAdminCupTierFilter } from "./admin-cup-tier.js";

const NOW = new Date("2026-12-06T00:00:00.000Z");
const ADMIN_OPENID = "cup-tier-admin-openid";
const ADMIN_ID = "00000000-0000-4000-8000-000000000901";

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

function makeConfig(overrides: Partial<GatewayRuntimeConfig> = {}): GatewayRuntimeConfig {
  return {
    environment: "dev",
    mock_trusted_openid: null,
    match_cursor_secret: "cup-tier-test-secret",
    public_source: LOCAL_PUBLIC_SOURCE,
    repository_backend: "memory",
    cloudbase_repository: null,
    postgres_repository: null,
    vps_auth: null,
    deploy_target: "vps",
    ranking_first_period_key: "2026-W31",
    ...overrides,
  };
}

function makeHarness(config: GatewayRuntimeConfig = makeConfig()) {
  const repo = new InMemoryRepository();
  const rateLimiter = new InMemoryRateLimiter();
  return {
    repo,
    rateLimiter,
    config,
    async request(input: Partial<GatewayRequestInput> & Pick<GatewayRequestInput, "method" | "path">) {
      return handleGatewayRequest({
        method: input.method,
        path: input.path,
        query: input.query ?? {},
        body: input.body,
        server_now: input.server_now ?? NOW,
        config,
        services: {
          session: new SessionService(repo),
          matches: new MatchQueryService(repo, config.match_cursor_secret),
        },
        repo,
        rate_limiter: rateLimiter,
        ...(input.trusted_openid !== undefined ? { trusted_openid: input.trusted_openid } : {}),
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getAdminCupTierFilter handler", () => {
  const authorizeAdmin = vi.fn(async () => {});

  it("未登录返回 401 UNAUTHORIZED", async () => {
    await expect(
      getAdminCupTierFilter(
        { authorizeAdmin },
        {
          trusted_openid: null,
          server_now: NOW,
          request_id: "req-401",
          rate_limiter: new InMemoryRateLimiter(),
        },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(authorizeAdmin).not.toHaveBeenCalled();
  });

  it("非活跃管理员 403 FORBIDDEN 由鉴权服务抛出", async () => {
    const deny = vi.fn(async () => {
      throw conflictError("FORBIDDEN", "当前身份不是 active 管理员");
    });
    await expect(
      getAdminCupTierFilter(
        { authorizeAdmin: deny },
        {
          trusted_openid: ADMIN_OPENID,
          server_now: NOW,
          request_id: "req-403",
          rate_limiter: new InMemoryRateLimiter(),
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("管理员 200：默认配置返回 enabled=true 与只读字段", async () => {
    const result = await getAdminCupTierFilter(
      { authorizeAdmin },
      {
        trusted_openid: ADMIN_OPENID,
        query: {},
        server_now: NOW,
        request_id: "req-200",
        env: {},
      },
    );
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      data: {
        enabled: true,
        max_team_tier: 2,
        mode: "either",
        source: "default",
        env_keys: ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"],
        readonly: true,
      },
      request_id: "req-200",
    });
  });

  it("关闭过滤时 enabled=false 且 max_team_tier=null，source 标记 env", async () => {
    const result = await getAdminCupTierFilter(
      { authorizeAdmin },
      {
        trusted_openid: ADMIN_OPENID,
        query: {},
        server_now: NOW,
        request_id: "req-off",
        env: { CUP_MAX_TEAM_TIER: "0", CUP_TIER_FILTER_MODE: "both" },
      },
    );
    expect(result.body.data).toEqual({
      enabled: false,
      max_team_tier: null,
      mode: "both",
      source: "env",
      env_keys: ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"],
      readonly: true,
    });
  });
});

describe("GET /v1/admin/cup-tier-filter gateway route", () => {
  it("未登录返回 401", async () => {
    const harness = makeHarness();
    const response = await harness.request({
      method: "GET",
      path: "/v1/admin/cup-tier-filter",
    });
    expect(response.status).toBe(401);
    expect(response.body).toEqual(expect.objectContaining({ code: "UNAUTHORIZED" }));
  });

  it("非活跃管理员返回 403", async () => {
    const harness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }));
    await harness.repo.admins.insert(makeAdmin({ status: AdminStatus.Disabled }));
    const response = await harness.request({
      method: "GET",
      path: "/v1/admin/cup-tier-filter",
    });
    expect(response.status).toBe(403);
    expect(response.body).toEqual(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  it("活跃管理员返回 200 且字段正确", async () => {
    vi.stubEnv("CUP_MAX_TEAM_TIER", "3");
    vi.stubEnv("CUP_TIER_FILTER_MODE", "both");
    const harness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }));
    await harness.repo.admins.insert(makeAdmin());
    const response = await harness.request({
      method: "GET",
      path: "/v1/admin/cup-tier-filter",
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: {
        enabled: true,
        max_team_tier: 3,
        mode: "both",
        source: "env",
        env_keys: ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"],
        readonly: true,
      },
      request_id: expect.any(String),
    });
  });

  it.each(["PUT", "POST", "PATCH", "DELETE"])("只读接口拒绝 %s（405）", async (method) => {
    const harness = makeHarness(makeConfig({ mock_trusted_openid: ADMIN_OPENID }));
    await harness.repo.admins.insert(makeAdmin());
    const response = await harness.request({
      method,
      path: "/v1/admin/cup-tier-filter",
      body: method === "DELETE" ? undefined : {},
    });
    expect(response.status).toBe(405);
    expect(response.body).toEqual(expect.objectContaining({ code: "METHOD_NOT_ALLOWED" }));
  });
});
