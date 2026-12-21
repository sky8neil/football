import { ProviderError } from "./http.js";
import type { ProviderSourceId } from "./sources.js";

/** 代理全部节点不可用（快速熔断，不发起 HTTP / 不重试）。 */
export const PROXY_ALL_DOWN = "PROXY_ALL_DOWN" as const;

/** 单源网络短熔断开启（熔断窗口内快速失败，到期后半开单探测）。 */
export const PROVIDER_SHORT_CIRCUIT_OPEN = "PROVIDER_SHORT_CIRCUIT_OPEN" as const;

/** 本地预算拒绝（与 ProviderBudgetDeniedError.code 对齐）。 */
export const PROVIDER_BUDGET_DENIED = "PROVIDER_BUDGET_DENIED" as const;

export type ProviderOperationalErrorCode =
  | typeof PROXY_ALL_DOWN
  | typeof PROVIDER_SHORT_CIRCUIT_OPEN
  | typeof PROVIDER_BUDGET_DENIED;

export class ProviderProxyUnavailableError extends ProviderError {
  readonly retryable = false;
  readonly sourceId: ProviderSourceId | undefined;
  readonly allDownSince: string | null;

  constructor(sourceId?: ProviderSourceId, allDownSince: string | null = null) {
    super(
      PROXY_ALL_DOWN,
      sourceId
        ? `proxy all down for source ${sourceId}`
        : "proxy all down",
    );
    this.name = "ProviderProxyUnavailableError";
    this.sourceId = sourceId;
    this.allDownSince = allDownSince;
  }
}

export class ProviderShortCircuitOpenError extends ProviderError {
  readonly retryable = true;
  readonly sourceId: ProviderSourceId;
  readonly openUntil: Date;

  constructor(sourceId: ProviderSourceId, openUntil: Date) {
    super(
      PROVIDER_SHORT_CIRCUIT_OPEN,
      `provider short circuit open for source ${sourceId} until ${openUntil.toISOString()}`,
    );
    this.name = "ProviderShortCircuitOpenError";
    this.sourceId = sourceId;
    this.openUntil = new Date(openUntil.getTime());
  }
}

export function getOperationalErrorCode(error: unknown): ProviderOperationalErrorCode | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  if (
    code === PROXY_ALL_DOWN ||
    code === PROVIDER_SHORT_CIRCUIT_OPEN ||
    code === PROVIDER_BUDGET_DENIED
  ) {
    return code;
  }
  return null;
}

export function isProxyOrCircuitError(error: unknown): boolean {
  const code = getOperationalErrorCode(error);
  return code === PROXY_ALL_DOWN || code === PROVIDER_SHORT_CIRCUIT_OPEN;
}

/** 本地预算拒绝或代理/单源熔断短路（未实际发出远端 HTTP 请求）。 */
export function isLocalShortCircuitError(error: unknown): boolean {
  return getOperationalErrorCode(error) !== null;
}
