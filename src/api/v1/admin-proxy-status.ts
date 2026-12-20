import type { AdminTeamsService } from "../../application/admin-teams.js";
import { conflictError, internalError } from "../../domain/errors.js";
import type { ProxyRouter, ProxyStatusSnapshot } from "../../provider/proxy-router.js";
import { assertUnknownFields } from "./validation.js";
import { defaultApiRateLimiter, type RateLimiter } from "./rate-limit.js";

export interface GetAdminProxyStatusInput {
  trusted_openid?: string | null;
  query?: Record<string, unknown>;
  server_now: Date;
  request_id: string;
  rate_limiter?: RateLimiter;
  proxy_router?: Pick<ProxyRouter, "getStatusSnapshot">;
  log?: (entry: Record<string, unknown>) => void;
}

export interface GetAdminProxyStatusSuccessResponse {
  status: 200;
  body: {
    data: ProxyStatusSnapshot;
    request_id: string;
  };
}

/**
 * GET /v1/admin/proxy-status：复用管理员会话鉴权，只读返回 ProxyRouter 当前状态快照。
 * 不发起任何 B 端探活请求，不返回 base_url、Token、Telegram 或任何认证信息。
 * 缺失 proxy_router 时必须记录错误并返回 500，严禁静默伪装成直连模式。
 */
export async function getAdminProxyStatus(
  service: Pick<AdminTeamsService, "authorizeAdmin">,
  input: GetAdminProxyStatusInput,
): Promise<GetAdminProxyStatusSuccessResponse> {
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

  if (input.proxy_router === undefined) {
    const logger = input.log ?? ((entry: Record<string, unknown>) => console.error(JSON.stringify(entry)));
    logger({
      event: "admin_proxy_status_router_missing",
      request_id: input.request_id,
      message: "ProxyRouter 未初始化或未注入运行时",
    });
    throw internalError("ProxyRouter 未初始化或未注入运行时");
  }

  return {
    status: 200,
    body: {
      data: input.proxy_router.getStatusSnapshot(input.server_now),
      request_id: input.request_id,
    },
  };
}
