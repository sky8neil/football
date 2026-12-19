import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";
import type { ProviderBudgetJob } from "./budget.js";
import type { CollectorExecution, CollectorRateLimit } from "../shared/collector-contract.js";

export interface RemoteAttemptReservation {
  handleId: string;
  keyId: string;
  reserved: number;
  buckets?: unknown[];
  windowEndsAt?: Date;
  reservedAt?: Date;
}

export interface RemoteAttemptOutcome {
  execution: CollectorExecution;
  calls: number | null;
}

export interface RemoteResponseObservation {
  keyId: string | null;
  handleId?: string | null;
  status: number;
  success: boolean;
  rateLimit?: CollectorRateLimit | null;
  errorCode?: string | null;
  retryAfterMs?: number | null;
  /** MR-01：P_RATE_LIMIT 解析出的绝对恢复时刻（UTC ISO 毫秒串），回调与抛错共用同一时刻。 */
  resetAt?: string | null;
  execution: CollectorExecution;
  calls: number | null;
}

export interface ProviderAdapterCallOptions {
  jobType: ProviderBudgetJob;
  serverNow: Date;
  beforeRequest?: (route?: { node?: string; allowedKeyRefs?: readonly string[] | null }) => Promise<string | { keyId: string; reserved: number; handleId?: string; buckets?: unknown[]; windowEndsAt?: Date; reservedAt?: Date } | void>;
  /** 远程模式：每次尝试独立预留额度。 */
  reserveAttempt?: (units: number, allowedKeyRefs?: readonly string[] | null, at?: Date) => Promise<RemoteAttemptReservation | null> | RemoteAttemptReservation | null;
  /** 远程模式：每次尝试独立结算额度，同一 handleId 幂等。 */
  settleAttempt?: (handleId: string, outcome: RemoteAttemptOutcome) => Promise<void> | void;
  /** 尝试完成结算后清理该 handleId 的本地派发版本跟踪。 */
  onAttemptSettled?: (handleId: string) => void;
  /** 远程模式：统一回调成功/失败响应，供 KeyPool/Budget 持久化状态。 */
  onRemoteResponse?: (observation: RemoteResponseObservation) => Promise<void> | void;
  /** 兼容旧回调：一次逻辑调用合并回传实际消耗。 */
  onRemoteResult?: (calls: number | null, execution: "none" | "started" | "complete" | "unknown") => Promise<void> | void;
  /** 远程模式：结果未知改派前追加一次预留预算（兼容旧路径）。 */
  reserveExtraAttempt?: () => Promise<boolean>;
  /** 与采集账本同一 PG 事务预留窗口计数。 */
  reserveBucketsInTx?: (txQuery: import("../infrastructure/postgres-schema.js").PostgresQueryFn, buckets: readonly unknown[], units: number) => Promise<boolean>;
  /** 与额度句柄结算同一 PG 事务释放窗口计数。 */
  releaseBucketsInTx?: (txQuery: import("../infrastructure/postgres-schema.js").PostgresQueryFn, buckets: unknown, units: number) => Promise<void>;
  /** 跳过传输层瞬时故障重试（用于 8 秒同步预算的接口）。 */
  disableTransientRetry?: boolean;
}

/** 传输层单次请求选项；支持跳过瞬时故障重试与传入外层生命周期 AbortSignal。 */
export interface ProviderHttpRequestOptions {
  disableTransientRetry?: boolean;
  signal?: AbortSignal;
}

export interface ProviderAdapterLeague {
  league_id: string;
  source_league_ref: string;
  season_ref: string;
  target_season_id?: string;
}

export interface ProviderHttpResponse {
  data: unknown;
  status: number;
  headers: Headers;
}

export interface ProviderAdapter {
  readonly sourceId: "fd" | "bsd" | "5d" | "of" | "sp";
  readonly provider: "football_data" | "bsd" | "5dollar" | "openfoot" | "sportapi";
  fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]>;
  fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]>;
  fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]>;
  /** 可选：按 provider 外部 ID 直查单场（目前仅 BSD 支持）。 */
  fetchFixtureById?(
    eventId: string,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
  ): Promise<ApiFootballFixture | null>;
}

export interface ProviderHttpClient {
  getJson(
    path: string,
    query: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<unknown>;
  getJsonResponse?(
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse>;
}

export async function getProviderResponse(
  http: ProviderHttpClient,
  path: string,
  query: Record<string, string>,
  headers?: Record<string, string>,
): Promise<ProviderHttpResponse> {
  if (http.getJsonResponse) return http.getJsonResponse(path, query, headers);
  return { data: await http.getJson(path, query), status: 200, headers: new Headers() };
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];

}

export function asIdentifier(value: unknown): string | number | undefined {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value))
    ? value
    : undefined;
}

export function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function utcDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}
