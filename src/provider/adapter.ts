import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";
import type { ProviderBudgetJob } from "./budget.js";

export interface ProviderAdapterCallOptions {
  jobType: ProviderBudgetJob;
  serverNow: Date;
  beforeRequest?: () => Promise<string | { keyId: string; reserved: number } | void>;
  /** 远程模式：一次尝试预留 N 次后的实际消耗回传，用于释放 N-k。 */
  onRemoteResult?: (calls: number | null, execution: "none" | "started" | "complete" | "unknown") => Promise<void> | void;
  /** 远程模式：结果未知改派前追加一次预留预算。 */
  reserveExtraAttempt?: () => Promise<boolean>;
  /** 跳过传输层瞬时故障重试（用于 8 秒同步预算的接口）。 */
  disableTransientRetry?: boolean;
}

/** 传输层单次请求选项；目前仅用于按调用跳过瞬时故障重试。 */
export interface ProviderHttpRequestOptions {
  disableTransientRetry?: boolean;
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
