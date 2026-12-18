/**
 * 国内 A 与海外采集节点 B/C 共享的协议契约。
 *
 * 运行时校验与类型定义放在同一文件，A/B/C 使用同一构建产物，避免两端协议漂移。
 * 所有时刻均为带 Z 的 ISO 8601 毫秒值。
 */

import { findSupportedLeagueById, targetProviderSeasonRef } from "../domain/config.js";

export const COLLECTOR_PROTOCOL_VERSION = 1 as const;
export const COLLECTOR_MAX_REQUEST_BYTES = 64 * 1024;
export const COLLECTOR_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const COLLECTOR_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
export const COLLECTOR_IDEMPOTENCY_MAX_ENTRIES = 1000;
export const COLLECTOR_IDEMPOTENCY_MAX_BYTES = 16 * 1024 * 1024;

export const COLLECTOR_PROVIDERS = ["fd", "bsd", "5d", "of", "sp", "wikidata"] as const;
export type CollectorProvider = typeof COLLECTOR_PROVIDERS[number];

export const COLLECTOR_NODES = ["B", "C"] as const;
export type CollectorNode = typeof COLLECTOR_NODES[number];

export const COLLECTOR_JOBS = ["live", "verify", "fixtures", "teams", "champion", "search"] as const;
export type CollectorJob = typeof COLLECTOR_JOBS[number];

export const COLLECTOR_EXECUTIONS = ["none", "started", "complete", "unknown"] as const;
export type CollectorExecution = typeof COLLECTOR_EXECUTIONS[number];

export const COLLECTOR_ERROR_CODES = [
  "INVALID_REQUEST",
  "AUTH_REQUIRED",
  "ACCESS_DENIED",
  "PROTOCOL_CONFLICT",
  "ATTEMPT_CONFLICT",
  "CURSOR_INVALID",
  "PAYLOAD_LIMIT",
  "UNSUPPORTED_CAPABILITY",
  "COLLECTOR_BUSY",
  "P_RATE_LIMIT",
  "P_UNAUTHORIZED",
  "P_SERVER_ERROR",
  "P_INVALID_DATA",
  "COLLECTOR_PARSE_ERROR",
  "CACHE_MISS",
  "COLLECTOR_NOT_READY",
  "COLLECTOR_CONFIG_ERROR",
  "P_TIMEOUT",
  "COLLECTOR_TIMEOUT",
  "N_INVALID_ENVELOPE",
] as const;
export type CollectorErrorCode = typeof COLLECTOR_ERROR_CODES[number];

export const COLLECTOR_INTERNAL_ERROR_CODES = new Set<CollectorErrorCode>([
  "INVALID_REQUEST",
  "AUTH_REQUIRED",
  "ACCESS_DENIED",
  "PROTOCOL_CONFLICT",
  "ATTEMPT_CONFLICT",
  "CURSOR_INVALID",
  "PAYLOAD_LIMIT",
  "UNSUPPORTED_CAPABILITY",
  "COLLECTOR_BUSY",
  "COLLECTOR_NOT_READY",
  "COLLECTOR_CONFIG_ERROR",
]);

/** 主规范 3.2：A 端只接受下列 HTTP 状态码与 error.code 组合；N_INVALID_ENVELOPE、A_ 前缀与 N_ 前缀不在此表。 */
export const ALLOWED_REMOTE_ERROR_BY_STATUS: Readonly<Record<number, readonly CollectorErrorCode[]>> = Object.freeze({
  400: ["INVALID_REQUEST"],
  401: ["AUTH_REQUIRED"],
  403: ["ACCESS_DENIED"],
  409: ["PROTOCOL_CONFLICT", "ATTEMPT_CONFLICT", "CURSOR_INVALID"],
  413: ["PAYLOAD_LIMIT"],
  422: ["UNSUPPORTED_CAPABILITY"],
  429: ["COLLECTOR_BUSY"],
  502: [
    "P_RATE_LIMIT",
    "P_UNAUTHORIZED",
    "P_SERVER_ERROR",
    "P_INVALID_DATA",
    "COLLECTOR_PARSE_ERROR",
    "CACHE_MISS",
    "PAYLOAD_LIMIT",
  ],
  503: ["COLLECTOR_NOT_READY", "COLLECTOR_CONFIG_ERROR"],
  504: ["P_TIMEOUT", "COLLECTOR_TIMEOUT"],
});

export const COLLECTOR_UPSTREAM_ERROR_CODES = new Set<CollectorErrorCode>([
  "P_RATE_LIMIT",
  "P_UNAUTHORIZED",
  "P_SERVER_ERROR",
  "P_INVALID_DATA",
  "COLLECTOR_PARSE_ERROR",
  "CACHE_MISS",
  "P_TIMEOUT",
  "COLLECTOR_TIMEOUT",
]);

export interface CollectorLeagueRef {
  league_id: string;
  source_league_ref: string;
  season_ref: string;
}

export interface CollectorQuery {
  league?: CollectorLeagueRef;
  mode?: "season" | "range";
  from?: string;
  to?: string;
  event_id?: string;
  league_id?: string;
  season_id?: string;
  type?: "team";
  name?: string;
}

export interface CollectorRequest {
  protocol: 1;
  request_id: string;
  attempt_id: string;
  node: CollectorNode;
  provider: CollectorProvider;
  key_ref: string | null;
  cursor: string | null;
  budget_ms: number;
  max_calls: number;
  job: CollectorJob;
  query: CollectorQuery;
}

export interface CollectorRateLimit {
  limit: number | null;
  remaining: number | null;
  reset_at: string | null;
  scope: "account" | "key" | "source" | null;
}

export interface CollectorErrorDetail {
  code: CollectorErrorCode;
  stage: string;
  upstream_status: number | null;
  retry_after_ms: number | null;
}

export interface CollectorResponse<T = unknown> {
  protocol: 1;
  request_id: string;
  attempt_id: string;
  node: CollectorNode;
  provider: CollectorProvider;
  ok: boolean;
  execution: CollectorExecution;
  calls: number | null;
  observed_at: string;
  elapsed_ms: number;
  upstream_ms: number;
  complete: boolean;
  data: T | null;
  error: CollectorErrorDetail | null;
  next_cursor: string | null;
  rate_limit: CollectorRateLimit | null;
  cache_status: "fresh" | "validated_304" | "miss" | null;
}

export interface CollectorValidationIssue {
  path: string;
  message: string;
}

export type CollectorValidation<T> =
  | { ok: true; value: T }
  | { ok: false; issues: CollectorValidationIssue[] };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const UTC_ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const KEY_REF = /^[a-z0-9]+#\d+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isUtcIsoMs(value: unknown): value is string {
  return typeof value === "string" && UTC_ISO_MS.test(value) && Number.isFinite(Date.parse(value));
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

export function isCollectorProvider(value: unknown): value is CollectorProvider {
  return typeof value === "string" && (COLLECTOR_PROVIDERS as readonly string[]).includes(value);
}

export function isCollectorJob(value: unknown): value is CollectorJob {
  return typeof value === "string" && (COLLECTOR_JOBS as readonly string[]).includes(value);
}

export function isCollectorErrorCode(value: unknown): value is CollectorErrorCode {
  return typeof value === "string" && (COLLECTOR_ERROR_CODES as readonly string[]).includes(value);
}

const KNOWN_COLLECTOR_ISSUE_PATHS = new Set([
  "$",
  "protocol",
  "request_id",
  "attempt_id",
  "node",
  "provider",
  "key_ref",
  "cursor",
  "budget_ms",
  "max_calls",
  "job",
  "query",
  "query.league",
  "query.league.league_id",
  "query.league.source_league_ref",
  "query.league.season_ref",
  "query.mode",
  "query.from",
  "query.to",
  "query.event_id",
  "query.league_id",
  "query.season_id",
  "query.type",
  "query.name",
]);

export function sanitizeCollectorIssuePaths(paths: readonly string[]): string {
  const unique = new Set<string>();
  for (const rawPath of paths) {
    unique.add(KNOWN_COLLECTOR_ISSUE_PATHS.has(rawPath) ? rawPath : "unknown");
  }
  return [...unique].sort().slice(0, 8).join(",");
}

function validateCollectorQueryIntoIssues(
  provider: unknown,
  job: unknown,
  queryInput: unknown,
  issues: CollectorValidationIssue[],
): void {
  const push = (path: string, message: string) => issues.push({ path, message });
  if (!isRecord(queryInput)) {
    push("query", "must be an object");
    return;
  }
  const q = queryInput;
  for (const key of Object.keys(q)) {
    if (!["league", "mode", "from", "to", "event_id", "league_id", "season_id", "type", "name"].includes(key)) {
      push(`query.${key}`, "unknown field");
    }
  }
  if (q.league !== undefined) {
    if (!isRecord(q.league)) push("query.league", "must be object");
    else {
      if (typeof q.league.league_id !== "string" || q.league.league_id.trim().length === 0) push("query.league.league_id", "required");
      if (typeof q.league.source_league_ref !== "string" || q.league.source_league_ref.trim().length === 0) push("query.league.source_league_ref", "required");
      if (typeof q.league.season_ref !== "string" || q.league.season_ref.trim().length === 0) push("query.league.season_ref", "required");
    }
  }
  if (q.mode !== undefined && q.mode !== "season" && q.mode !== "range") push("query.mode", "must be season or range");
  if (q.mode === "range") {
    if (typeof q.from !== "string" || !DATE_ONLY.test(q.from)) push("query.from", "YYYY-MM-DD required for range");
    if (typeof q.to !== "string" || !DATE_ONLY.test(q.to)) push("query.to", "YYYY-MM-DD required for range");
    if (typeof q.from === "string" && typeof q.to === "string" && q.from > q.to) push("query", "from must not exceed to");
  }
  if (q.event_id !== undefined && (typeof q.event_id !== "string" || q.event_id.trim().length === 0)) push("query.event_id", "must be non-empty string");
  if (q.league_id !== undefined && (typeof q.league_id !== "string" || q.league_id.trim().length === 0)) push("query.league_id", "must be non-empty string");
  if (q.season_id !== undefined && (typeof q.season_id !== "string" || q.season_id.trim().length === 0)) push("query.season_id", "must be non-empty string");
  if (q.type !== undefined && (typeof q.type !== "string" || q.type.trim().length === 0)) push("query.type", "must be non-empty string");
  if (q.name !== undefined && (typeof q.name !== "string" || q.name.trim().length === 0)) push("query.name", "must be non-empty string");

  if (job === "champion") {
    if (typeof q.league_id !== "string" || q.league_id.trim().length === 0 || typeof q.season_id !== "string" || q.season_id.trim().length === 0) {
      push("query", "league_id and season_id required");
    }
  } else if (job === "search") {
    if (typeof q.type !== "string" || q.type.trim().length === 0 || typeof q.name !== "string" || q.name.trim().length === 0 || !isRecord(q.league)) {
      push("query", "search requires type, name and league");
    }
  } else if (job === "teams") {
    if (!isRecord(q.league)) push("query.league", "required");
  } else if (job === "match") {
    if (!isRecord(q.league) || typeof q.event_id !== "string" || q.event_id.trim().length === 0) push("query", "match requires league and event_id");
  } else if (job === "fixtures" || job === "live" || job === "verify") {
    if (!isRecord(q.league)) push("query.league", "required");
    if (q.event_id !== undefined) {
      if (typeof q.event_id !== "string" || q.event_id.trim().length === 0) push("query.event_id", "must be non-empty string");
    } else if (q.mode !== "season" && q.mode !== "range") {
      push("query.mode", "must be season or range");
    }
  }

  if (provider === "bsd" && isRecord(q.league)) {
    const rawLeagueId = typeof q.league.league_id === "string" ? q.league.league_id.trim() : "";
    const rawSeasonRef = typeof q.league.season_ref === "string" ? q.league.season_ref.trim() : "";
    const supported = rawLeagueId.length > 0 ? findSupportedLeagueById(rawLeagueId) : undefined;
    const refIsFourDigits = /^\d{4}$/.test(rawSeasonRef);
    if (rawSeasonRef.length > 0 && !refIsFourDigits) {
      push("query.league.season_ref", "bsd season_ref must be YYYY");
    }
    if (q.season_id !== undefined) {
      if (typeof q.season_id === "string" && q.season_id.trim().length > 0) {
        const trimmedSeasonId = q.season_id.trim();
        if (supported !== undefined) {
          const isCrossYear = /^\d{4}_\d{4}$/.test(supported.season_id);
          const isNaturalYear = /^\d{4}$/.test(supported.season_id);
          if (isCrossYear) {
            const match = /^(\d{4})_(\d{4})$/.exec(trimmedSeasonId);
            if (match === null || Number(match[2]) !== Number(match[1]) + 1) {
              push("query.season_id", "cross-year league requires YYYY_YYYY with consecutive years");
            } else if (refIsFourDigits && targetProviderSeasonRef(supported, "bsd", trimmedSeasonId) !== rawSeasonRef) {
              push("query.season_id", "season_id conflicts with query.league.season_ref");
            }
          } else if (isNaturalYear) {
            if (!/^\d{4}$/.test(trimmedSeasonId)) {
              push("query.season_id", "natural-year league requires YYYY");
            } else if (refIsFourDigits && targetProviderSeasonRef(supported, "bsd", trimmedSeasonId) !== rawSeasonRef) {
              push("query.season_id", "season_id conflicts with query.league.season_ref");
            }
          }
        } else {
          const match = /^(\d{4})(?:_(\d{4}))?$/.exec(trimmedSeasonId);
          if (match === null || (match[2] !== undefined && Number(match[2]) !== Number(match[1]) + 1)) {
            push("query.season_id", "invalid season_id format");
          } else if (refIsFourDigits && match[1] !== rawSeasonRef) {
            push("query.season_id", "season_id conflicts with query.league.season_ref");
          }
        }
      }
    } else if (supported === undefined || !/^(?:\d{4}_\d{4}|\d{4})$/.test(supported.season_id)) {
      // 旧 A 兼容仅当已知赛事配置且四位 season_ref 可无歧义还原目标赛季时放行；否则要求显式 season_id。
      push("query.season_id", "season_id required when league season shape is unknown");
    }
  }
}

export function validateCollectorQuery(
  provider: CollectorProvider,
  job: CollectorJob,
  queryInput: unknown,
): CollectorValidation<CollectorQuery> {
  const issues: CollectorValidationIssue[] = [];
  validateCollectorQueryIntoIssues(provider, job, queryInput, issues);
  return issues.length === 0
    ? { ok: true, value: queryInput as CollectorQuery }
    : { ok: false, issues };
}

export function validateCollectorRequest(input: unknown): CollectorValidation<CollectorRequest> {
  const issues: CollectorValidationIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: "$", message: "request must be an object" }] };
  const push = (path: string, message: string) => issues.push({ path, message });
  const allowed = new Set([
    "protocol", "request_id", "attempt_id", "node", "provider", "key_ref",
    "cursor", "budget_ms", "max_calls", "job", "query",
  ]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) push(key, "unknown field");
  if (typeof input.protocol !== "number" || !Number.isInteger(input.protocol)) push("protocol", "must be integer");
  if (!isUuidV4(input.request_id)) push("request_id", "must be UUID v4");
  if (!isUuidV4(input.attempt_id)) push("attempt_id", "must be UUID v4");
  if (input.node !== "B" && input.node !== "C") push("node", "must be B or C");
  if (!isCollectorProvider(input.provider)) push("provider", "unsupported provider");
  if (input.key_ref !== null && !(typeof input.key_ref === "string" && KEY_REF.test(input.key_ref))) {
    push("key_ref", "must be null or source#ordinal");
  }
  if (input.cursor !== null && (typeof input.cursor !== "string" || input.cursor.length === 0 || input.cursor.length > 4096)) {
    push("cursor", "must be null or opaque non-empty string");
  }
  if (!isFiniteNumber(input.budget_ms) || input.budget_ms <= 0 || input.budget_ms > 120_000) push("budget_ms", "invalid budget");
  if (!Number.isInteger(input.max_calls) || (input.max_calls as number) < 0 || (input.max_calls as number) > 50) {
    push("max_calls", "must be integer 0..50");
  }
  if (!isCollectorJob(input.job)) push("job", "unsupported job");
  validateCollectorQueryIntoIssues(input.provider, input.job, input.query, issues);
  return issues.length === 0
    ? { ok: true, value: input as unknown as CollectorRequest }
    : { ok: false, issues };
}

export function validateCollectorRateLimit(input: unknown): CollectorRateLimit | null {
  if (input === null || input === undefined) return null;
  if (!isRecord(input)) throw new Error("invalid rate_limit");
  const normalize = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    if (!isFiniteNumber(value) || value < 0) throw new Error("invalid rate_limit number");
    return Math.floor(value);
  };
  const reset = input.reset_at;
  if (reset !== null && reset !== undefined && !isUtcIsoMs(reset)) throw new Error("invalid rate_limit.reset_at");
  const scope = input.scope;
  if (scope !== null && scope !== undefined && scope !== "account" && scope !== "key" && scope !== "source") {
    throw new Error("invalid rate_limit.scope");
  }
  return {
    limit: normalize(input.limit),
    remaining: normalize(input.remaining),
    reset_at: typeof reset === "string" ? reset : null,
    scope: typeof scope === "string" ? scope : null,
  };
}

export function validateCollectorResponse(input: unknown): CollectorValidation<CollectorResponse> {
  const issues: CollectorValidationIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: "$", message: "response must be an object" }] };
  const push = (path: string, message: string) => issues.push({ path, message });
  if (typeof input.protocol !== "number" || !Number.isInteger(input.protocol)) push("protocol", "must be integer");
  if (!isUuidV4(input.request_id)) push("request_id", "must be UUID v4");
  if (!isUuidV4(input.attempt_id)) push("attempt_id", "must be UUID v4");
  if (input.node !== "B" && input.node !== "C") push("node", "must be B or C");
  if (!isCollectorProvider(input.provider)) push("provider", "unsupported provider");
  if (typeof input.ok !== "boolean") push("ok", "must be boolean");
  if (!(COLLECTOR_EXECUTIONS as readonly string[]).includes(String(input.execution))) push("execution", "invalid execution");
  if (input.calls !== null && (!Number.isInteger(input.calls) || (input.calls as number) < 0)) push("calls", "must be null or non-negative integer");
  if (!isUtcIsoMs(input.observed_at)) push("observed_at", "must be UTC ISO ms");
  if (!isFiniteNumber(input.elapsed_ms) || input.elapsed_ms < 0) push("elapsed_ms", "must be non-negative number");
  if (!isFiniteNumber(input.upstream_ms) || input.upstream_ms < 0) push("upstream_ms", "must be non-negative number");
  if (typeof input.complete !== "boolean") push("complete", "must be boolean");
  if (input.data === undefined) push("data", "required (null allowed)");
  if (input.error !== null) {
    if (!isRecord(input.error)) push("error", "must be null or object");
    else {
      if (!isCollectorErrorCode(input.error.code)) push("error.code", "unknown error code");
      if (typeof input.error.stage !== "string" || input.error.stage.length === 0) push("error.stage", "required");
      if (input.error.upstream_status !== null && (!Number.isInteger(input.error.upstream_status) || (input.error.upstream_status as number) < 0)) {
        push("error.upstream_status", "must be null or non-negative integer");
      }
      if (input.error.retry_after_ms !== null && (!isFiniteNumber(input.error.retry_after_ms) || input.error.retry_after_ms < 0)) {
        push("error.retry_after_ms", "must be null or non-negative");
      }
    }
  }
  if (input.ok === true && input.error !== null) push("error", "must be null when ok=true");
  if (input.ok === false && input.error === null) push("error", "required when ok=false");
  if (input.next_cursor !== null && (typeof input.next_cursor !== "string" || input.next_cursor.length === 0)) {
    push("next_cursor", "must be null or non-empty string");
  }
  if (input.cache_status !== null && !["fresh", "validated_304", "miss"].includes(String(input.cache_status))) {
    push("cache_status", "invalid cache_status");
  }
  try {
    validateCollectorRateLimit(input.rate_limit);
  } catch (error) {
    push("rate_limit", error instanceof Error ? error.message : "invalid");
  }
  if (input.ok === true) {
    const isPartial = input.complete === false;
    if (isPartial) {
      if (input.execution !== "started") push("execution", "partial response must be started");
      if (typeof input.next_cursor !== "string" || input.next_cursor.length === 0) push("next_cursor", "partial response requires next_cursor");
    } else {
      if (input.execution !== "complete") push("execution", "complete response must be complete");
      if (input.next_cursor !== null) push("next_cursor", "complete response must be null");
    }
  } else if (input.data !== null || input.next_cursor !== null) {
    push("data", "error response requires data=null and next_cursor=null");
  }
  return issues.length === 0
    ? { ok: true, value: input as unknown as CollectorResponse }
    : { ok: false, issues };
}

/** 所有响应（含错误）共用同一份身份、版本、用量一致性校验；不通过统一按 N_INVALID_ENVELOPE 处理。 */
export function validateCollectorEnvelope(
  response: CollectorResponse,
  expected: {
    request_id: string;
    attempt_id: string;
    node: CollectorNode;
    provider: CollectorProvider;
    max_calls?: number | null;
  },
  httpStatus: number,
): boolean {
  if (response.protocol !== COLLECTOR_PROTOCOL_VERSION) return false;
  if (response.request_id !== expected.request_id || response.attempt_id !== expected.attempt_id) return false;
  if (response.node !== expected.node || response.provider !== expected.provider) return false;
  if (!validateCollectorResponse(response).ok) return false;
  // 200/206 必须是 ok=true，其它状态必须是 ok=false。
  if (httpStatus === 200 || httpStatus === 206) {
    if (!response.ok) return false;
  } else if (response.ok) {
    return false;
  }
  if (!response.ok && response.execution === "complete") return false;
  // execution=none 必须明确 calls=0；携带 null 或正用量说明身份/用量不一致。
  if (response.execution === "none" && response.calls !== 0) return false;
  if (expected.max_calls !== undefined && expected.max_calls !== null) {
    if (response.calls !== null && response.calls > expected.max_calls) return false;
  }
  return true;
}

/** 只有 HTTP 200、身份与编号完全一致、complete=true 且结构验证通过才允许最终入库。 */
export function isFinalCollectorResult(
  response: CollectorResponse,
  expected: { request_id: string; attempt_id: string; node: CollectorNode; provider: CollectorProvider },
  httpStatus = 200,
): boolean {
  if (httpStatus !== 200) return false;
  if (response.protocol !== COLLECTOR_PROTOCOL_VERSION) return false;
  if (response.request_id !== expected.request_id || response.attempt_id !== expected.attempt_id) return false;
  if (response.node !== expected.node || response.provider !== expected.provider) return false;
  if (!response.ok || !response.complete || response.error !== null) return false;
  return validateCollectorResponse(response).ok;
}

export function isPartialCollectorResult(
  response: CollectorResponse,
  expected: { request_id: string; attempt_id: string; node: CollectorNode; provider: CollectorProvider },
  httpStatus = 206,
): boolean {
  if (httpStatus !== 206) return false;
  if (!response.ok || response.complete || response.execution !== "started") return false;
  if (response.request_id !== expected.request_id || response.attempt_id !== expected.attempt_id) return false;
  if (response.node !== expected.node || response.provider !== expected.provider) return false;
  return typeof response.next_cursor === "string" && response.next_cursor.length > 0 && validateCollectorResponse(response).ok;
}

export function errorDetail(
  code: CollectorErrorCode,
  stage: string,
  upstreamStatus: number | null = null,
  retryAfterMs: number | null = null,
): CollectorErrorDetail {
  return { code, stage, upstream_status: upstreamStatus, retry_after_ms: retryAfterMs };
}

export function emptyQueryFromRequest(request: CollectorRequest): string {
  const q = request.query;
  return JSON.stringify({
    provider: request.provider,
    job: request.job,
    league_id: q.league?.league_id ?? q.league_id ?? null,
    source_league_ref: q.league?.source_league_ref ?? null,
    season_ref: q.league?.season_ref ?? q.season_id ?? null,
    mode: q.mode ?? null,
    from: q.from ?? null,
    to: q.to ?? null,
    event_id: q.event_id ?? null,
    type: q.type ?? null,
    name: q.name ?? null,
  });
}

export function isCollectorInternalErrorCode(code: CollectorErrorCode): boolean {
  return COLLECTOR_INTERNAL_ERROR_CODES.has(code);
}

export function isCollectorUpstreamErrorCode(code: CollectorErrorCode): boolean {
  return COLLECTOR_UPSTREAM_ERROR_CODES.has(code);
}

export function isStringArrayValue(value: unknown): value is readonly string[] {
  return isStringArray(value);
}
