/**
 * API-Football adapter / client contract（阶段 3，规范 31.1）。
 *
 * - Provider 只允许读取：赛程（fixtures）、球队（teams）、round（fixtures/rounds）、status。
 * - 禁止 odds / bookmaker / bet 等任何博彩市场接口（31.1），未知端点一律 fail-closed。
 * - HTTP 客户端可注入（ProviderHttpClient），不直接访问真实 API；默认 base URL 仅作约定。
 * - quota 超限（errors.quota / HTTP 429）抛 ProviderQuotaExceededError，调用方停止高频自动重试（32.8）。
 */
import type {
  ApiFootballEnvelope,
  ApiFootballFixture,
  ApiFootballStatusResult,
  ApiFootballTeam,
} from "./types.js";
import type { SyncJobType } from "../domain/enums.js";

export const API_FOOTBALL_BASE_URL = "https://v3.football.api-sports.io";

export const READ_ONLY_ENDPOINTS: readonly string[] = [
  "fixtures",
  "teams",
  "fixtures/rounds",
  "status",
];

const FORBIDDEN_PATH_PATTERN = /(odds|bookmaker|bet)/i;

export class ProviderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
  }
}

export class ProviderHttpError extends ProviderError {
  readonly status: number;
  readonly providerCode: string | null;
  constructor(status: number, message: string, providerCode: string | null = null) {
    super(`PROVIDER_HTTP_${status}`, message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.providerCode = providerCode;
  }
}

export class ProviderQuotaExceededError extends ProviderError {
  readonly status = 429;
  readonly resetAt: Date | null;
  readonly providerCode: string | null;
  constructor(resetAt: Date | null, providerCode: string | null = null) {
    super("PROVIDER_QUOTA_EXCEEDED", "Provider quota exceeded");
    this.name = "ProviderQuotaExceededError";
    this.resetAt = resetAt;
    this.providerCode = providerCode;
  }
}

export class ProviderDataError extends ProviderError {
  constructor(message: string) {
    super("PROVIDER_DATA_ERROR", message);
    this.name = "ProviderDataError";
  }
}

export class ProviderPartialProgressError extends ProviderError {
  readonly deferReason = "partial_progress" as const;
  readonly collectorExecution = "started" as const;
  readonly collectorCalls: number;
  readonly batchId: string;
  readonly pageNo: number;
  readonly expiresAt: Date;
  readonly retryAt: Date;
  readonly calls: number;
  readonly failureOrigin: "collector_deadline" | "call_limit";

  constructor(params: {
    message: string;
    batchId: string;
    pageNo: number;
    expiresAt: Date;
    retryAt: Date;
    calls: number;
    failureOrigin: "collector_deadline" | "call_limit";
  }) {
    super("PROVIDER_PARTIAL_PROGRESS", params.message);
    this.name = "ProviderPartialProgressError";
    this.collectorCalls = params.calls;
    this.batchId = params.batchId;
    this.pageNo = params.pageNo;
    this.expiresAt = params.expiresAt;
    this.retryAt = params.retryAt;
    this.calls = params.calls;
    this.failureOrigin = params.failureOrigin;
  }
}

export function isPartialProgressError(error: unknown): error is ProviderPartialProgressError {
  return error instanceof ProviderPartialProgressError;
}

export class ProviderBatchExpiredError extends ProviderError {
  readonly deferReason = "batch_expired" as const;
  readonly collectorExecution: "none" | "started" | "complete" | "unknown";
  readonly collectorCalls: number | null;
  readonly batchId: string | null;

  constructor(params: {
    message: string;
    collectorExecution: "none" | "started" | "complete" | "unknown";
    collectorCalls: number | null;
    batchId: string | null;
  }) {
    super("PROVIDER_BATCH_EXPIRED", params.message);
    this.name = "ProviderBatchExpiredError";
    this.collectorExecution = params.collectorExecution;
    this.collectorCalls = params.collectorCalls;
    this.batchId = params.batchId;
  }
}

export function isBatchExpiredError(error: unknown): error is ProviderBatchExpiredError {
  return error instanceof ProviderBatchExpiredError;
}

export class ProviderStaleAttemptError extends ProviderError {
  readonly deferReason = "stale_attempt" as const;
  readonly collectorExecution: "none" | "started" | "complete" | "unknown";
  readonly collectorCalls: number | null;
  readonly batchId: string | null;

  constructor(params: {
    message: string;
    collectorExecution: "none" | "started" | "complete" | "unknown";
    collectorCalls: number | null;
    batchId: string | null;
  }) {
    super("PROVIDER_STALE_ATTEMPT", params.message);
    this.name = "ProviderStaleAttemptError";
    this.collectorExecution = params.collectorExecution;
    this.collectorCalls = params.collectorCalls;
    this.batchId = params.batchId;
  }
}

export function isStaleAttemptError(error: unknown): error is ProviderStaleAttemptError {
  return error instanceof ProviderStaleAttemptError;
}

/** 只读端点白名单（31.1）。非白名单或含 odds/bookmaker/bet 一律拒绝。 */
export function assertReadOnlyEndpoint(path: string): void {
  if (!READ_ONLY_ENDPOINTS.includes(path) || FORBIDDEN_PATH_PATTERN.test(path)) {
    throw new ProviderDataError(`forbidden or unknown provider endpoint: ${path}`);
  }
}

export interface ProviderHttpClient {
  getJson(path: string, query: Record<string, string>): Promise<unknown>;
}

export interface ApiFootballFixturesQuery {
  seasonId?: string;
  dateFrom?: string;
  dateTo?: string;
  fixtureId?: string;
  leagueId: string;
  /** 内部联赛 id，用于精确路由；缺省时按 leagueId 回退。 */
  leagueKey?: string;
  season: string;
  round?: string;
  jobType?: SyncJobType;
  serverNow?: Date;
  /** 跳过传输层瞬时故障重试（用于 8 秒同步预算的接口）。 */
  disableTransientRetry?: boolean;
}

export interface ApiFootballSeasonFixturesQuery {
  seasonId?: string;
  leagueId: string;
  /** 内部联赛 id，用于精确路由；缺省时按 leagueId 回退。 */
  leagueKey?: string;
  season: string;
  jobType?: SyncJobType;
  serverNow?: Date;
  /** 跳过传输层瞬时故障重试（用于 8 秒同步预算的接口）。 */
  disableTransientRetry?: boolean;
}

export interface ApiFootballTeamQuery {
  seasonId?: string;
  leagueId: string;
  /** 内部联赛 id，用于精确路由；缺省时按 leagueId 回退。 */
  leagueKey?: string;
  season: string;
  jobType?: SyncJobType;
  serverNow?: Date;
}

function decodeEnvelope<T>(json: unknown): ApiFootballEnvelope<T> {
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new ProviderDataError("invalid provider envelope");
  }
  const env = json as Partial<ApiFootballEnvelope<T>>;
  const errors = env.errors;
  if (Array.isArray(errors)) {
    if (errors.length > 0) {
      throw new ProviderDataError(`provider errors: ${JSON.stringify(errors)}`);
    }
  } else if (typeof errors === "object" && errors !== null) {
    const keys = Object.keys(errors);
    if (keys.length > 0) {
      if ("quota" in errors) {
        throw new ProviderQuotaExceededError(null);
      }
      throw new ProviderDataError(`provider errors: ${JSON.stringify(errors)}`);
    }
  }
  if (!Array.isArray(env.response)) {
    throw new ProviderDataError("provider envelope missing response array");
  }
  return env as ApiFootballEnvelope<T>;
}

function isStatusResult(value: unknown): value is ApiFootballStatusResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const account = (value as Record<string, unknown>).account;
  return typeof account === "object" && account !== null && !Array.isArray(account);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApiFootballTeam(value: unknown): value is ApiFootballTeam {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const team = (value as Record<string, unknown>).team;
  if (typeof team !== "object" || team === null || Array.isArray(team)) {
    return false;
  }
  const fields = team as Record<string, unknown>;
  return (
    typeof fields.id === "number" &&
    Number.isInteger(fields.id) &&
    fields.id > 0 &&
    typeof fields.name === "string" &&
    fields.name.length > 0
  );
}

function isApiFootballRound(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export class ApiFootballClient {
  constructor(
    private readonly http: ProviderHttpClient,
    private readonly baseUrl: string = API_FOOTBALL_BASE_URL,
  ) {}

  private async request<T>(
    endpoint: string,
    query: Record<string, string>,
  ): Promise<ApiFootballEnvelope<T>> {
    assertReadOnlyEndpoint(endpoint);
    let json: unknown;
    try {
      json = await this.http.getJson(`${this.baseUrl}/${endpoint}`, query);
    } catch (err) {
      if (err instanceof ProviderHttpError && err.status === 429) {
        throw new ProviderQuotaExceededError(null);
      }
      throw err;
    }
    return decodeEnvelope<T>(json);
  }

  async getFixtures(query: ApiFootballFixturesQuery): Promise<ApiFootballFixture[]> {
    const env = await this.request<ApiFootballFixture>("fixtures", {
      league: query.leagueId,
      season: query.season,
      timezone: "UTC",
      ...(query.dateFrom !== undefined ? { from: query.dateFrom } : {}),
      ...(query.dateTo !== undefined ? { to: query.dateTo } : {}),
      ...(query.fixtureId !== undefined ? { id: query.fixtureId } : {}),
      ...(query.round !== undefined ? { round: query.round } : {}),
    });
    // 31.5：逐条校验，不因单条非法丢弃整批。非法项原样返回，由 mapper 以
    // 实体级 PROVIDER_DATA_INVALID fail-closed（不使整包成为不可重试错误）。
    return env.response;
  }

  async getSeasonFixtures(
    query: ApiFootballSeasonFixturesQuery,
  ): Promise<ApiFootballFixture[]> {
    const env = await this.request<ApiFootballFixture>("fixtures", {
      league: query.leagueId,
      season: query.season,
      timezone: "UTC",
    });
    // 31.5：逐条校验，非法项交由 mapper 逐实体失败。
    return env.response;
  }

  async getTeams(query: ApiFootballTeamQuery): Promise<ApiFootballTeam[]> {
    const env = await this.request<ApiFootballTeam>("teams", {
      league: query.leagueId,
      season: query.season,
    });
    return env.response.filter(isApiFootballTeam);
  }

  async getFixtureRounds(query: ApiFootballTeamQuery): Promise<string[]> {
    const env = await this.request<string>("fixtures/rounds", {
      league: query.leagueId,
      season: query.season,
    });
    return env.response.filter(isApiFootballRound);
  }

  async getStatus(): Promise<ApiFootballStatusResult> {
    const env = await this.request<ApiFootballStatusResult>("status", {});
    const status = env.response[0];
    if (!isStatusResult(status)) {
      throw new ProviderDataError("provider status response missing account");
    }
    return status;
  }
}
