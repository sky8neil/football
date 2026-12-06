import type { AdminTeamsService } from "../../application/admin-teams.js";
import { getCupTierFilterConfig } from "../../domain/cup-tier-policy.js";
import { conflictError } from "../../domain/errors.js";
import { assertUnknownFields } from "./validation.js";
import { defaultApiRateLimiter, type RateLimiter } from "./rate-limit.js";

export interface AdminCupTierFilterData {
  enabled: boolean;
  max_team_tier: number | null;
  mode: "either" | "both";
  source: "env" | "default";
  env_keys: string[];
  readonly: true;
}

export interface GetAdminCupTierFilterInput {
  trusted_openid?: string | null;
  query?: Record<string, unknown>;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
  /** 可选：显式注入环境变量快照，便于测试；缺省读取 process.env。 */
  env?: Record<string, string | undefined>;
}

export interface GetAdminCupTierFilterSuccessResponse {
  status: 200;
  body: {
    data: AdminCupTierFilterData;
    request_id: string;
  };
}

const CUP_TIER_ENV_KEYS = ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"] as const;

/**
 * GET /v1/admin/cup-tier-filter：复用管理员会话鉴权，只读返回当前生效的杯赛级别过滤配置。
 * 不提供任何写入口；调整只能通过环境变量 + 重启生效。
 */
export async function getAdminCupTierFilter(
  service: Pick<AdminTeamsService, "authorizeAdmin">,
  input: GetAdminCupTierFilterInput,
): Promise<GetAdminCupTierFilterSuccessResponse> {
  if (input.query !== undefined) {
    assertUnknownFields(input.query, new Set());
  }
  if (typeof input.trusted_openid !== "string" || input.trusted_openid.trim().length === 0) {
    throw conflictError("UNAUTHORIZED", "需要可信管理员身份");
  }
  const trustedOpenid = input.trusted_openid;
  await service.authorizeAdmin(trustedOpenid);
  await (input.rate_limiter ?? defaultApiRateLimiter).check(
    "admin_apis",
    trustedOpenid,
    input.server_now,
  );

  const config = getCupTierFilterConfig(input.env);
  const enabled = config.max_team_tier !== null && config.max_team_tier > 0;
  return {
    status: 200,
    body: {
      data: {
        enabled,
        max_team_tier: enabled ? config.max_team_tier : null,
        mode: config.mode,
        source: config.source,
        env_keys: [...CUP_TIER_ENV_KEYS],
        readonly: true,
      },
      request_id: input.request_id,
    },
  };
}
