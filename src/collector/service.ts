import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderAdapter, ProviderAdapterLeague, ProviderHttpClient, ProviderHttpRequestOptions, ProviderHttpResponse } from "../provider/adapter.js";
import { BsdAdapter } from "../provider/bsd-adapter.js";
import { FiveDollarAdapter } from "../provider/fivedollar-adapter.js";
import { FootballDataAdapter } from "../provider/football-data-adapter.js";
import { OpenFootAdapter } from "../provider/openfoot-adapter.js";
import { SportApiAdapter } from "../provider/sportapi-adapter.js";
import { ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "../provider/http.js";
import { normalizeTeamName, fetchWikidataChampion, type WikidataChampionResult } from "../provider/wikidata-champion-client.js";
import type { ApiFootballFixture, ApiFootballTeam } from "../provider/types.js";
import type { ProviderSource } from "../provider/sources.js";
import { keyFingerprint } from "../provider/key-pool.js";
import { findSupportedLeagueById } from "../domain/config.js";
import {
  COLLECTOR_IDEMPOTENCY_MAX_BYTES,
  COLLECTOR_IDEMPOTENCY_MAX_ENTRIES,
  COLLECTOR_IDEMPOTENCY_TTL_MS,
  COLLECTOR_PROTOCOL_VERSION,
  emptyQueryFromRequest,
  errorDetail,
  isCollectorJob,
  isCollectorProvider,
  isUuidV4,
  sanitizeCollectorIssuePaths,
  validateCollectorRequest,
  validateCollectorResponse,
  type CollectorErrorCode,
  type CollectorExecution,
  type CollectorJob,
  type CollectorRequest,
  type CollectorResponse,
} from "../shared/collector-contract.js";
import type { CollectorConfig } from "./config.js";
import { collectorKeyFingerprints, collectorLeagueMappingDigest, COLLECTOR_PARSER_VERSION } from "./config.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import {
  CollectorCallGate,
  CollectorCallLimitError,
  CountingProviderHttpClient,
  RateLimitTracker,
} from "./transport.js";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveHostBootId(): string {
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (UUID_RE.test(raw)) return raw.toLowerCase();
  } catch {
    // 非 Linux 环境回退为进程内稳定随机 boot_id。
  }
  return randomUUID();
}

const PROCESS_BOOT_ID = resolveHostBootId();

interface ProviderStatusEntry {
  provider: string;
  key_ref: string | null;
  last_success_at: string | null;
  last_error: { code: string; at: string } | null;
  last_elapsed_ms: number | null;
  calls: number;
}

interface IdempotencyEntry {
  digest: string;
  response: CollectorResponse;
  status: number;
  expiresAt: number;
  bytes: number;
}

interface ContextStore {
  clients: Map<string, CountingProviderHttpClient>;
}

const contextStorage = new AsyncLocalStorage<ContextStore>();

class ContextualHttpClient implements ProviderHttpClient {
  constructor(private readonly keyId: string) {}

  private client(): CountingProviderHttpClient {
    const store = contextStorage.getStore();
    const client = store?.clients.get(this.keyId);
    if (client === undefined) throw new Error("collector request context missing");
    return client;
  }

  getJson(path: string, query: Record<string, string>, options?: ProviderHttpRequestOptions): Promise<unknown> {
    return this.client().getJson(path, query, options);
  }

  getJsonResponse(
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse> {
    return this.client().getJsonResponse(path, query, headers, options);
  }
}

export interface CollectorExecuteResult {
  status: number;
  response: CollectorResponse;
}

export interface CollectorStatusSnapshot {
  node: string;
  instance_id: string;
  boot_id: string;
  build: string;
  protocol: number;
  ready: boolean;
  reason: string | null;
  inflight: number;
  oldest_age_ms: number | null;
  capabilities: string[];
  memory: { rss: number; heap_used: number; heap_total: number };
  queue: { inflight: number; max_concurrent: number };
  providers: ProviderStatusEntry[];
  keys: Array<{ key_ref: string; provider: string; fingerprint: string }>;
  config_digest: string;
  league_mapping_digest: string;
  parser_version: string;
}

function statusForError(code: CollectorErrorCode): number {
  switch (code) {
    case "INVALID_REQUEST": return 400;
    case "AUTH_REQUIRED": return 401;
    case "ACCESS_DENIED": return 403;
    case "PROTOCOL_CONFLICT":
    case "ATTEMPT_CONFLICT":
    case "CURSOR_INVALID": return 409;
    case "PAYLOAD_LIMIT": return 413;
    case "UNSUPPORTED_CAPABILITY": return 422;
    case "COLLECTOR_BUSY": return 429;
    case "COLLECTOR_NOT_READY":
    case "COLLECTOR_CONFIG_ERROR": return 503;
    case "P_TIMEOUT":
    case "COLLECTOR_TIMEOUT": return 504;
    default: return 502;
  }
}

function isoNow(now: Date): string {
  return now.toISOString();
}

function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(raw: string): Record<string, unknown> | null {
  try {
    const text = Buffer.from(raw, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

const COLLECTOR_RESPONSE_RESERVE_MS = 250;
const COLLECTOR_MIN_CALL_WINDOW_MS = 1_000;
const COLLECTOR_MIN_SAFE_REMAINING_MS = COLLECTOR_RESPONSE_RESERVE_MS + COLLECTOR_MIN_CALL_WINDOW_MS;

function splitDates(from: string, to: string): string[] {
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) {
    throw new ProviderDataError("invalid date range");
  }
  const days: string[] = [];
  for (let cursor = start; cursor <= end; cursor = new Date(cursor.getTime() + 86_400_000)) {
    days.push(cursor.toISOString().slice(0, 10));
  }
  return days;
}

function mapError(error: unknown, now: Date): { code: CollectorErrorCode; stage: string; upstreamStatus: number | null; retryAfterMs: number | null; httpStatus: number } {
  if (error instanceof CollectorCallLimitError) {
    if (error.kind === "deadline" || error.kind === "timeout") {
      return { code: "COLLECTOR_TIMEOUT", stage: "budget", upstreamStatus: null, retryAfterMs: null, httpStatus: 504 };
    }
    return { code: "COLLECTOR_BUSY", stage: "budget", upstreamStatus: null, retryAfterMs: null, httpStatus: 429 };
  }
  if (error instanceof ProviderQuotaExceededError) {
    const retryAfterMs = error.resetAt === null ? null : Math.max(0, error.resetAt.getTime() - now.getTime());
    return { code: "P_RATE_LIMIT", stage: "upstream", upstreamStatus: 429, retryAfterMs, httpStatus: 502 };
  }
  if (error instanceof ProviderHttpError) {
    const status = error.status;
    if (status === 429) {
      return { code: "P_RATE_LIMIT", stage: "upstream", upstreamStatus: 429, retryAfterMs: null, httpStatus: 502 };
    }
    if (status === 401 || status === 403) {
      return { code: "P_UNAUTHORIZED", stage: "upstream", upstreamStatus: status, retryAfterMs: null, httpStatus: 502 };
    }
    if (status >= 500) {
      return { code: "P_SERVER_ERROR", stage: "upstream", upstreamStatus: status, retryAfterMs: null, httpStatus: 502 };
    }
    return { code: "P_INVALID_DATA", stage: "upstream", upstreamStatus: status, retryAfterMs: null, httpStatus: 502 };
  }
  if (error instanceof ProviderDataError) {
    const message = error.message;
    if (/CACHE_MISS/.test(message)) {
      return { code: "CACHE_MISS", stage: "cache", upstreamStatus: null, retryAfterMs: null, httpStatus: 502 };
    }
    if (/PAYLOAD_LIMIT/.test(message)) {
      return { code: "PAYLOAD_LIMIT", stage: "upstream", upstreamStatus: null, retryAfterMs: null, httpStatus: 502 };
    }
    if (/DIAG_PROVIDER_FORMAT|invalid provider|not valid JSON|payload|format/i.test(message)) {
      return { code: "COLLECTOR_PARSE_ERROR", stage: "parse", upstreamStatus: null, retryAfterMs: null, httpStatus: 502 };
    }
    return { code: "P_INVALID_DATA", stage: "parse", upstreamStatus: null, retryAfterMs: null, httpStatus: 502 };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|abort/i.test(message)) {
    return { code: "P_TIMEOUT", stage: "upstream", upstreamStatus: null, retryAfterMs: null, httpStatus: 504 };
  }
  if (/collector busy/i.test(message)) {
    return { code: "COLLECTOR_BUSY", stage: "queue", upstreamStatus: null, retryAfterMs: null, httpStatus: 429 };
  }
  return { code: "P_SERVER_ERROR", stage: "upstream", upstreamStatus: null, retryAfterMs: null, httpStatus: 502 };
}

export class CollectorService {
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly sources = new Map<string, ProviderSource>();
  private readonly providerStatus = new Map<string, ProviderStatusEntry>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private readonly pendingAttempts = new Map<string, { digest: string; promise: Promise<CollectorExecuteResult> }>();
  private readonly inflight = new Set<string>();
  private readonly oldestInflight = new Map<string, number>();
  private readonly now: () => Date;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly configDigest: string;
  readonly instanceId: string;
  readonly bootId: string;

  constructor(
    private readonly config: CollectorConfig,
    options: { fetchImpl?: typeof fetch; now?: () => Date; log?: (entry: Record<string, unknown>) => void; instanceId?: string; bootId?: string } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? (() => undefined);
    this.instanceId = options.instanceId ?? randomUUID();
    this.bootId = options.bootId ?? PROCESS_BOOT_ID;
    this.configDigest = createHash("sha256").update(JSON.stringify(collectorKeyFingerprints(config))).digest("hex").slice(0, 16);
    for (const source of config.providerSources.sources) {
      this.sources.set(source.source_id, source);
      for (const key of source.api_keys) {
        const http = new ContextualHttpClient(key.key_id);
        const adapter = this.createAdapter(source, http);
        this.adapters.set(`${source.source_id}|${key.key_id}`, adapter);
        this.providerStatus.set(`${source.source_id}|${key.key_id}`, {
          provider: source.source_id,
          key_ref: key.key_id,
          last_success_at: null,
          last_error: null,
          last_elapsed_ms: null,
          calls: 0,
        });
      }
    }
  }

  private createAdapter(source: ProviderSource, http: ProviderHttpClient): ProviderAdapter {
    switch (source.adapter) {
      case "football_data": return new FootballDataAdapter(http, this.log);
      case "bsd": return new BsdAdapter(http, this.log, source.base_url);
      case "fivedollar": return new FiveDollarAdapter(http, this.config.providerSources.league_refs);
      case "openfoot": return new OpenFootAdapter(http);
      case "sportapi": return new SportApiAdapter(http);
    }
  }

  capabilities(): string[] {
    return [
      ...this.config.providerSources.sources.map((source) => source.source_id),
      "wikidata",
      "search:team",
    ];
  }

  status(): CollectorStatusSnapshot {
    const memory = process.memoryUsage();
    const nowMs = Date.now();
    let oldest: number | null = null;
    for (const startedAt of this.oldestInflight.values()) {
      const age = nowMs - startedAt;
      if (oldest === null || age > oldest) oldest = age;
    }
    const ready = this.inflight.size <= this.config.maxConcurrent;
    return {
      node: this.config.node,
      instance_id: this.instanceId,
      boot_id: this.bootId,
      build: this.config.build,
      protocol: this.config.protocol,
      ready,
      reason: ready ? null : "COLLECTOR_BUSY",
      inflight: this.inflight.size,
      oldest_age_ms: oldest,
      capabilities: this.capabilities(),
      memory: { rss: memory.rss, heap_used: memory.heapUsed, heap_total: memory.heapTotal },
      queue: { inflight: this.inflight.size, max_concurrent: this.config.maxConcurrent },
      providers: [...this.providerStatus.values()],
      keys: collectorKeyFingerprints(this.config),
      config_digest: this.configDigest,
      league_mapping_digest: collectorLeagueMappingDigest(this.config.providerSources),
      parser_version: COLLECTOR_PARSER_VERSION,
    };
  }

  readyz(): { status: number; body: Record<string, unknown> } {
    const snapshot = this.status();
    const localParseOk = this.localParseSimulation();
    const ready = snapshot.ready && localParseOk;
    const reason = !snapshot.ready ? "COLLECTOR_BUSY" : !localParseOk ? "COLLECTOR_CONFIG_ERROR" : null;
    return {
      status: ready ? 200 : 503,
      body: {
        node: snapshot.node,
        build: snapshot.build,
        protocol: snapshot.protocol,
        ready,
        reason,
        inflight: snapshot.inflight,
        oldest_age_ms: snapshot.oldest_age_ms,
        capabilities: snapshot.capabilities,
      },
    };
  }

  /** 本地模拟解析：对无网合成 fixture 执行真实归一化解析，不调用任何上游。 */
  localParseSimulation(): boolean {
    try {
      const source = this.config.providerSources.sources[0];
      const league = source?.leagues[0];
      if (source === undefined || league === undefined) return false;
      const now = this.now();
      const kickoff = new Date(now.getTime() + 3_600_000).toISOString();
      const sample = {
        provider: source.provider,
        fixture: {
          id: "sim-1",
          date: kickoff,
          timestamp: Math.floor(Date.parse(kickoff) / 1000),
          status: { short: "NS" },
        },
        league: { id: league.source_league_ref, season: league.season_ref, round: "1" },
        teams: { home: { id: "h", name: "Home" }, away: { id: "a", name: "Away" } },
        score: { fulltime: { home: null, away: null }, halftime: { home: null, away: null } },
      };
      const result = normalizeFixture(sample, this.config.providerSources.league_refs, now, league.season_ref);
      return !result.entityFailed && result.fixture.providerMatchId === "sim-1";
    } catch {
      return false;
    }
  }

  private pruneIdempotency(nowMs: number): void {
    let totalBytes = 0;
    for (const [key, entry] of this.idempotency) {
      if (entry.expiresAt <= nowMs) this.idempotency.delete(key);
      else totalBytes += entry.bytes;
    }
    while (this.idempotency.size > COLLECTOR_IDEMPOTENCY_MAX_ENTRIES || totalBytes > COLLECTOR_IDEMPOTENCY_MAX_BYTES) {
      const first = this.idempotency.keys().next();
      if (first.done) break;
      const entry = this.idempotency.get(first.value);
      this.idempotency.delete(first.value);
      totalBytes -= entry?.bytes ?? 0;
    }
  }

  private baseResponse(request: CollectorRequest, overrides: Partial<CollectorResponse>): CollectorResponse {
    const now = this.now();
    return {
      protocol: COLLECTOR_PROTOCOL_VERSION,
      request_id: request.request_id,
      attempt_id: request.attempt_id,
      node: this.config.node,
      provider: request.provider,
      ok: false,
      execution: "none",
      calls: 0,
      observed_at: isoNow(now),
      elapsed_ms: 0,
      upstream_ms: 0,
      complete: false,
      data: null,
      error: null,
      next_cursor: null,
      rate_limit: null,
      cache_status: null,
      ...overrides,
    };
  }

  private resolveRequestAdapterLeague(request: CollectorRequest): ProviderAdapterLeague | null {
    const raw = request.query.league;
    if (raw === undefined) return null;
    if (request.provider !== "bsd") {
      return {
        league_id: raw.league_id,
        source_league_ref: raw.source_league_ref,
        season_ref: raw.season_ref,
      };
    }
    const explicitSeasonId = typeof request.query.season_id === "string" ? request.query.season_id.trim() : "";
    let targetSeasonId: string | undefined;
    if (explicitSeasonId.length > 0) {
      targetSeasonId = explicitSeasonId;
    } else {
      const supported = findSupportedLeagueById(raw.league_id.trim());
      const ref = raw.season_ref.trim();
      if (supported !== undefined && /^\d{4}$/.test(ref)) {
        if (/^\d{4}_\d{4}$/.test(supported.season_id)) {
          targetSeasonId = `${ref}_${Number(ref) + 1}`;
        } else if (/^\d{4}$/.test(supported.season_id)) {
          targetSeasonId = ref;
        }
      }
    }
    if (targetSeasonId === undefined) return null;
    return {
      league_id: raw.league_id.trim(),
      source_league_ref: raw.source_league_ref.trim(),
      season_ref: raw.season_ref.trim(),
      target_season_id: targetSeasonId,
    };
  }

  private buildErrorResult(
    request: CollectorRequest,
    code: CollectorErrorCode,
    stage: string,
    startedAt: number,
    extra: {
      upstreamStatus?: number | null;
      retryAfterMs?: number | null;
      calls?: number | null;
      httpStatus?: number;
      execution?: CollectorExecution;
      invalidFields?: string;
      identityFallbackFields?: string;
    } = {},
  ): CollectorExecuteResult {
    const now = this.now();
    const httpStatus = extra.httpStatus ?? statusForError(code);
    const execution: CollectorExecution = extra.execution ?? "none";
    const calls = extra.calls !== undefined ? extra.calls : (execution === "none" ? 0 : null);
    const response = this.baseResponse(request, {
      ok: false,
      execution,
      calls,
      elapsed_ms: Math.max(0, now.getTime() - startedAt),
      upstream_ms: Math.max(0, now.getTime() - startedAt),
      error: errorDetail(code, stage, extra.upstreamStatus ?? null, extra.retryAfterMs ?? null),
      data: null,
      next_cursor: null,
    });
    const validated = validateCollectorResponse(response);
    if (!validated.ok) {
      throw new Error(`invalid collector error response: ${JSON.stringify(validated.issues)}`);
    }
    return { status: httpStatus, response };
  }

  private errorResult(
    request: CollectorRequest,
    code: CollectorErrorCode,
    stage: string,
    startedAt: number,
    extra: {
      upstreamStatus?: number | null;
      retryAfterMs?: number | null;
      calls?: number | null;
      httpStatus?: number;
      execution?: CollectorExecution;
      invalidFields?: string;
      identityFallbackFields?: string;
    } = {},
  ): CollectorExecuteResult {
    const result = this.buildErrorResult(request, code, stage, startedAt, extra);
    const { status: httpStatus, response } = result;
    this.log({
      level: httpStatus >= 500 ? "error" : httpStatus >= 400 ? "warn" : "info",
      event: "collector_request",
      request_id: request.request_id,
      attempt_id: request.attempt_id,
      node: this.config.node,
      provider: request.provider,
      source_id: request.provider,
      job: request.job,
      status: httpStatus,
      result: "error",
      elapsed_ms: response.elapsed_ms,
      calls: response.calls,
      error_code: code,
      stage,
      ...(extra.invalidFields ? { invalid_fields: extra.invalidFields } : {}),
      ...(extra.identityFallbackFields ? { identity_fallback_fields: extra.identityFallbackFields } : {}),
    });
    return result;
  }

  private expectedJobForPath(path: string): readonly CollectorJob[] | null {
    switch (path) {
      case "/internal/v1/fixtures": return ["fixtures", "verify"];
      case "/internal/v1/live": return ["live"];
      case "/internal/v1/match": return ["verify"];
      case "/internal/v1/teams": return ["teams"];
      case "/internal/v1/champion": return ["champion"];
      case "/internal/v1/search": return ["search"];
      default: return null;
    }
  }

  async handle(path: string, body: unknown, options: { signal?: AbortSignal } = {}): Promise<CollectorExecuteResult> {
    const startedAt = this.now().getTime();
    const validated = validateCollectorRequest(body);
    if (!validated.ok) {
      const raw = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
      const fallbackFields: string[] = [];
      const requestId = isUuidV4(raw.request_id)
        ? raw.request_id
        : (fallbackFields.push("request_id"), "00000000-0000-4000-8000-000000000000");
      const attemptId = isUuidV4(raw.attempt_id)
        ? raw.attempt_id
        : (fallbackFields.push("attempt_id"), "00000000-0000-4000-8000-000000000001");
      const provider = isCollectorProvider(raw.provider)
        ? raw.provider
        : (fallbackFields.push("provider"), "fd");
      const job = isCollectorJob(raw.job)
        ? raw.job
        : (fallbackFields.push("job"), "fixtures");
      const fallback: CollectorRequest = {
        protocol: COLLECTOR_PROTOCOL_VERSION,
        request_id: requestId,
        attempt_id: attemptId,
        node: this.config.node,
        provider,
        key_ref: null,
        cursor: null,
        budget_ms: 1000,
        max_calls: 0,
        job,
        query: {},
      };
      const invalidFields = sanitizeCollectorIssuePaths(validated.issues.map((item) => item.path));
      const identityFallbackFields = fallbackFields.length > 0 ? sanitizeCollectorIssuePaths(fallbackFields) : undefined;
      return this.errorResult(fallback, "INVALID_REQUEST", "request", startedAt, {
        httpStatus: 400,
        execution: "none",
        calls: 0,
        invalidFields,
        ...(identityFallbackFields === undefined ? {} : { identityFallbackFields }),
      });
    }
    const request = validated.value;
    this.log({
      level: "debug",
      event: "collector_route",
      phase: "dispatch",
      request_id: request.request_id,
      attempt_id: request.attempt_id,
      provider: request.provider,
      source_id: request.provider,
      job: request.job,
      path,
      node: this.config.node,
    });
    if (request.protocol !== this.config.protocol) {
      return this.errorResult(request, "PROTOCOL_CONFLICT", "protocol", startedAt, { httpStatus: 409 });
    }
    if (request.node !== this.config.node) {
      return this.errorResult(request, "PROTOCOL_CONFLICT", "node", startedAt, { httpStatus: 409 });
    }
    const allowedJobs = this.expectedJobForPath(path);
    if (allowedJobs === null) {
      return this.errorResult(request, "INVALID_REQUEST", "route", startedAt, { httpStatus: 400 });
    }
    if (!allowedJobs.includes(request.job)) {
      return this.errorResult(request, "UNSUPPORTED_CAPABILITY", "job", startedAt, { httpStatus: 422 });
    }
    const nowMs = this.now().getTime();
    const digest = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    this.pruneIdempotency(nowMs);
    const cached = this.idempotency.get(request.attempt_id);
    if (cached !== undefined) {
      if (cached.digest !== digest) {
        this.log({
          level: "debug",
          event: "collector_cache",
          request_id: request.request_id,
          attempt_id: request.attempt_id,
          provider: request.provider,
          job: request.job,
          result: "conflict",
        });
        return this.errorResult(request, "ATTEMPT_CONFLICT", "idempotency", startedAt, { httpStatus: 409 });
      }
      this.log({
        level: "debug",
        event: "collector_cache",
        request_id: request.request_id,
        attempt_id: request.attempt_id,
        provider: request.provider,
        job: request.job,
        result: "hit",
        status: cached.status,
      });
      return { status: cached.status, response: cached.response };
    }
    const pending = this.pendingAttempts.get(request.attempt_id);
    if (pending !== undefined) {
      if (pending.digest !== digest) {
        this.log({
          level: "debug",
          event: "collector_cache",
          request_id: request.request_id,
          attempt_id: request.attempt_id,
          provider: request.provider,
          job: request.job,
          result: "conflict",
        });
        return this.errorResult(request, "ATTEMPT_CONFLICT", "idempotency", startedAt, { httpStatus: 409 });
      }
      this.log({
        level: "debug",
        event: "collector_cache",
        request_id: request.request_id,
        attempt_id: request.attempt_id,
        provider: request.provider,
        job: request.job,
        result: "pending",
      });
      return pending.promise;
    }
    if (request.provider !== "wikidata") {
      const source = this.sources.get(request.provider);
      if (source === undefined) {
        return this.errorResult(request, "UNSUPPORTED_CAPABILITY", "provider", startedAt, { httpStatus: 422 });
      }
      if (request.key_ref !== null && !source.api_keys.some((key) => key.key_id === request.key_ref)) {
        return this.errorResult(request, "COLLECTOR_CONFIG_ERROR", "key", startedAt, { httpStatus: 503 });
      }
      if (request.key_ref === null && source.api_keys.length > 0) {
        return this.errorResult(request, "INVALID_REQUEST", "key", startedAt, { httpStatus: 400 });
      }
    } else if (request.key_ref !== null) {
      return this.errorResult(request, "INVALID_REQUEST", "key", startedAt, { httpStatus: 400 });
    }
    if (request.max_calls === 0) {
      return this.errorResult(request, "INVALID_REQUEST", "budget", startedAt, { httpStatus: 400 });
    }
    if (this.inflight.size >= this.config.maxConcurrent) {
      return this.errorResult(request, "COLLECTOR_BUSY", "queue", startedAt, { httpStatus: 429 });
    }

    this.inflight.add(request.attempt_id);
    this.oldestInflight.set(request.attempt_id, startedAt);
    const executionPromise = (async (): Promise<CollectorExecuteResult> => {
      try {
        const result = await this.execute(path, request, startedAt, options.signal);
        const bytes = Buffer.byteLength(JSON.stringify(result.response), "utf8");
        this.idempotency.set(request.attempt_id, {
          digest,
          response: result.response,
          status: result.status,
          expiresAt: nowMs + COLLECTOR_IDEMPOTENCY_TTL_MS,
          bytes,
        });
        this.pruneIdempotency(nowMs);
        return result;
      } catch (error) {
        const mapped = mapError(error, this.now());
        return this.errorResult(request, mapped.code, mapped.stage, startedAt, {
          upstreamStatus: mapped.upstreamStatus,
          retryAfterMs: mapped.retryAfterMs,
          httpStatus: mapped.httpStatus,
          execution: "unknown",
        });
      } finally {
        this.inflight.delete(request.attempt_id);
        this.oldestInflight.delete(request.attempt_id);
        this.pendingAttempts.delete(request.attempt_id);
      }
    })();
    this.pendingAttempts.set(request.attempt_id, { digest, promise: executionPromise });
    return executionPromise;
  }

  private async execute(path: string, request: CollectorRequest, startedAt: number, signal?: AbortSignal): Promise<CollectorExecuteResult> {
    const deadlineMs = startedAt + Math.max(1, request.budget_ms);
    const meta: {
      partial_reason?: string;
      days_completed?: number;
      error_code?: string;
      stage?: string;
    } = {};
    this.log({
      level: "debug",
      event: "collector_request_phase",
      phase: "execute_start",
      request_id: request.request_id,
      attempt_id: request.attempt_id,
      provider: request.provider,
      source_id: request.provider,
      job: request.job,
      key_ref: request.key_ref,
    });
    let outcome: CollectorExecuteResult;
    try {
      outcome = await this.executeInner(path, request, startedAt, deadlineMs, meta, signal);
    } catch (error) {
      const mapped = mapError(error, this.now());
      outcome = this.buildErrorResult(request, mapped.code, mapped.stage, startedAt, {
        upstreamStatus: mapped.upstreamStatus,
        retryAfterMs: mapped.retryAfterMs,
        httpStatus: mapped.httpStatus,
        execution: "unknown",
        calls: null,
      });
      meta.error_code = mapped.code;
      meta.stage = mapped.stage;
    }
    const { status, response } = outcome;
    const rows = Array.isArray(response.data) ? response.data.length : response.data === null ? 0 : 1;
    const resultKind: "ok" | "partial" | "error" = !response.ok ? "error" : response.complete ? "ok" : "partial";
    const errCode = meta.error_code ?? response.error?.code;
    const errStage = meta.stage ?? response.error?.stage;
    this.logExecuteDone(request, response, {
      status,
      result: resultKind,
      rows,
      ...(errCode === undefined ? {} : { error_code: errCode }),
      ...(errStage === undefined ? {} : { stage: errStage }),
      ...(meta.partial_reason === undefined ? {} : { partial_reason: meta.partial_reason }),
      ...(meta.days_completed === undefined ? {} : { days_completed: meta.days_completed }),
      remaining_ms: Math.max(0, deadlineMs - this.now().getTime()),
    });
    return outcome;
  }

  private async executeInner(
    path: string,
    request: CollectorRequest,
    startedAt: number,
    deadlineMs: number,
    meta: {
      partial_reason?: string;
      days_completed?: number;
      error_code?: string;
      stage?: string;
    },
    signal?: AbortSignal,
  ): Promise<CollectorExecuteResult> {
    const now = this.now();
    const gate = new CollectorCallGate({ maxCalls: request.max_calls, deadlineMs, now: () => this.now().getTime() });
    const tracker = new RateLimitTracker({ sourceId: request.provider, now: () => this.now() });
    const keyId = request.key_ref ?? (request.provider === "wikidata" ? null : this.sources.get(request.provider)?.api_keys[0]?.key_id ?? null);
    const statusKey = `${request.provider}|${keyId ?? ""}`;
    const statusEntry = this.providerStatus.get(statusKey);

    try {
      if (request.provider === "wikidata") {
        if (request.job !== "champion") {
          return this.buildErrorResult(request, "UNSUPPORTED_CAPABILITY", "job", startedAt, { httpStatus: 422 });
        }
        gate.beforeCall();
        const timeoutMs = Math.min(request.budget_ms, gate.remainingMs(), 40_000);
        if (timeoutMs <= 0) throw new CollectorCallLimitError("deadline");
        const champion: WikidataChampionResult = await fetchWikidataChampion({
          league_id: String(request.query.league_id),
          season_id: String(request.query.season_id),
          fetchImpl: this.fetchImpl,
          timeoutMs,
        });
        const observed = this.now();
        const response = this.baseResponse(request, {
          ok: true,
          execution: "complete",
          calls: gate.calls,
          observed_at: isoNow(observed),
          elapsed_ms: Math.max(0, observed.getTime() - startedAt),
          upstream_ms: Math.max(0, observed.getTime() - startedAt),
          complete: true,
          data: champion,
          error: null,
          next_cursor: null,
          rate_limit: null,
          cache_status: null,
        });
        this.markSuccess(statusKey, gate.calls, observed.getTime() - startedAt);
        return { status: 200, response };
      }

      const source = this.sources.get(request.provider);
      if (source === undefined || keyId === null) {
        return this.buildErrorResult(request, "UNSUPPORTED_CAPABILITY", "provider", startedAt, { httpStatus: 422 });
      }
      const key = source.api_keys.find((item) => item.key_id === keyId);
      const adapter = this.adapters.get(`${source.source_id}|${keyId}`);
      if (key === undefined || adapter === undefined) {
        return this.buildErrorResult(request, "COLLECTOR_CONFIG_ERROR", "config", startedAt, { httpStatus: 503 });
      }
      const effectiveUpstreamTimeoutMs = Math.min(this.config.upstreamTimeoutMs, request.budget_ms);
      const counting = new CountingProviderHttpClient({
        source,
        apiKey: key.api_key,
        gate,
        tracker,
        upstreamTimeoutMs: effectiveUpstreamTimeoutMs,
        fetchImpl: this.fetchImpl,
        now: () => this.now(),
        log: this.log,
        ...(signal === undefined ? {} : { signal }),
        requestContext: {
          request_id: request.request_id,
          attempt_id: request.attempt_id,
          job: request.job,
          effective_timeout_ms: effectiveUpstreamTimeoutMs,
        },
      });
      const clients = new Map<string, CountingProviderHttpClient>([[keyId, counting]]);

      const result = await contextStorage.run({ clients }, async () => {
        if (request.job === "champion") {
          return this.buildErrorResult(request, "UNSUPPORTED_CAPABILITY", "job", startedAt, { httpStatus: 422 });
        }
        if (request.job === "search") {
          const searchLeague = this.resolveRequestAdapterLeague(request);
          if (request.query.type !== "team" || typeof request.query.name !== "string" || searchLeague === null) {
            return this.buildErrorResult(request, searchLeague === null ? "INVALID_REQUEST" : "UNSUPPORTED_CAPABILITY", "search", startedAt, {
              httpStatus: searchLeague === null ? 400 : 422,
            });
          }
          const teams = await adapter.fetchTeams(searchLeague, {
            jobType: "future_schedule" as never,
            serverNow: this.now(),
            disableTransientRetry: true,
          });
          const wanted = normalizeTeamName(request.query.name)?.toLowerCase() ?? request.query.name.trim().toLowerCase();
          const filtered = teams.filter((team) => {
            const name = normalizeTeamName(team.team.name)?.toLowerCase() ?? team.team.name.trim().toLowerCase();
            const short = typeof team.team.short_code === "string" ? team.team.short_code.trim().toLowerCase() : "";
            return name === wanted || short === wanted;
          });
          return { kind: "data" as const, data: filtered, complete: true, nextCursor: null as string | null };
        }
        if (request.job === "teams") {
          const teamsLeague = this.resolveRequestAdapterLeague(request);
          if (teamsLeague === null) {
            return this.buildErrorResult(request, "INVALID_REQUEST", "query", startedAt, { httpStatus: 400 });
          }
          const teams = await adapter.fetchTeams(teamsLeague, {
            jobType: "future_schedule" as never,
            serverNow: this.now(),
            disableTransientRetry: true,
          });
          return { kind: "data" as const, data: teams, complete: true, nextCursor: null as string | null };
        }
        if (path === "/internal/v1/match") {
          const matchLeague = this.resolveRequestAdapterLeague(request);
          if (matchLeague === null || typeof request.query.event_id !== "string") {
            return this.buildErrorResult(request, "INVALID_REQUEST", "query", startedAt, { httpStatus: 400 });
          }
          if (adapter.fetchFixtureById === undefined) {
            return this.buildErrorResult(request, "UNSUPPORTED_CAPABILITY", "provider", startedAt, { httpStatus: 422 });
          }
          const fixture = await adapter.fetchFixtureById(request.query.event_id, matchLeague, {
            jobType: "future_schedule" as never,
            serverNow: this.now(),
            disableTransientRetry: true,
          });
          return { kind: "data" as const, data: fixture, complete: true, nextCursor: null as string | null };
        }
        const league = this.resolveRequestAdapterLeague(request);
        if (league === null) {
          return this.buildErrorResult(request, "INVALID_REQUEST", "query", startedAt, { httpStatus: 400 });
        }
        if (request.query.mode === "range") {
          if (typeof request.query.from !== "string" || typeof request.query.to !== "string") {
            return this.buildErrorResult(request, "INVALID_REQUEST", "query", startedAt, { httpStatus: 400 });
          }
          const days = splitDates(request.query.from, request.query.to);
          let startIndex = 0;
          if (request.cursor !== null) {
            const decoded = decodeCursor(request.cursor);
            if (decoded === null || decoded.v !== 1 || !Number.isInteger(decoded.next_day) || (decoded.next_day as number) < 0) {
              return this.buildErrorResult(request, "CURSOR_INVALID", "cursor", startedAt, { httpStatus: 409 });
            }
            startIndex = decoded.next_day as number;
            if (startIndex >= days.length) {
              return this.buildErrorResult(request, "CURSOR_INVALID", "cursor", startedAt, { httpStatus: 409 });
            }
          }
          const rows: ApiFootballFixture[] = [];
          for (let index = startIndex; index < days.length; index += 1) {
            if (gate.calls >= request.max_calls && index > startIndex) {
              return {
                kind: "partial" as const,
                data: rows,
                complete: false,
                nextCursor: encodeCursor({ v: 1, next_day: index }),
                partialReason: "max_calls" as const,
                daysCompleted: index - startIndex,
              };
            }
            const remainingBeforeDay = gate.remainingMs();
            if (remainingBeforeDay < COLLECTOR_MIN_SAFE_REMAINING_MS) {
              if (index > startIndex) {
                return {
                  kind: "partial" as const,
                  data: rows,
                  complete: false,
                  nextCursor: encodeCursor({ v: 1, next_day: index }),
                  partialReason: "budget_remaining_low" as const,
                  daysCompleted: index - startIndex,
                };
              }
              throw new CollectorCallLimitError("deadline");
            }
            const day = days[index]!;
            try {
              const fixtures = await adapter.fetchFixturesByDateRange(league, day, day, {
                jobType: (request.job === "live" ? "live_match" : request.job === "verify" ? "post_finish_verify" : "future_schedule") as never,
                serverNow: this.now(),
                disableTransientRetry: true,
              });
              rows.push(...fixtures);
            } catch (error) {
              // 至少完成当天/本页首日抓取后才允许返回 206 partial，否则首个日切片超时应按 504 COLLECTOR_TIMEOUT 报错。
              if (error instanceof CollectorCallLimitError && index > startIndex) {
                return {
                  kind: "partial" as const,
                  data: rows,
                  complete: false,
                  nextCursor: encodeCursor({ v: 1, next_day: index }),
                  partialReason: "call_limit_error" as const,
                  daysCompleted: index - startIndex,
                };
              }
              throw error;
            }
            if (gate.remainingMs() <= 0 && index + 1 < days.length) {
              return {
                kind: "partial" as const,
                data: rows,
                complete: false,
                nextCursor: encodeCursor({ v: 1, next_day: index + 1 }),
                partialReason: "budget_exhausted" as const,
                daysCompleted: (index - startIndex) + 1,
              };
            }
          }
          return { kind: "data" as const, data: rows, complete: true, nextCursor: null as string | null };
        }
        const fixtures = await adapter.fetchSeasonFixtures(league, {
          jobType: (request.job === "live" ? "live_match" : request.job === "verify" ? "post_finish_verify" : "future_schedule") as never,
          serverNow: this.now(),
          disableTransientRetry: true,
        });
        return { kind: "data" as const, data: fixtures, complete: true, nextCursor: null as string | null };
      });

      if (!("kind" in result)) return result;
      const observed = this.now();
      const response = this.baseResponse(request, {
        ok: true,
        execution: result.complete ? "complete" : "started",
        calls: gate.calls,
        observed_at: isoNow(observed),
        elapsed_ms: Math.max(0, observed.getTime() - startedAt),
        upstream_ms: Math.max(0, observed.getTime() - startedAt),
        complete: result.complete,
        data: result.data,
        error: null,
        next_cursor: result.nextCursor,
        rate_limit: tracker.snapshot(),
        cache_status: gate.saw304 ? "validated_304" : gate.calls > 0 ? "fresh" : null,
      });
      const size = Buffer.byteLength(JSON.stringify(response), "utf8");
      if (size > this.config.maxResponseBytes) {
        throw new ProviderDataError("PAYLOAD_LIMIT response exceeds 8 MiB");
      }
      const validatedResponse = validateCollectorResponse(response);
      if (!validatedResponse.ok) throw new Error(`invalid collector response: ${JSON.stringify(validatedResponse.issues)}`);
      this.markSuccess(statusKey, gate.calls, observed.getTime() - startedAt);
      if ("partialReason" in result && result.partialReason !== undefined) {
        meta.partial_reason = result.partialReason;
      }
      if ("daysCompleted" in result && result.daysCompleted !== undefined) {
        meta.days_completed = result.daysCompleted;
      }
      return { status: result.complete ? 200 : 206, response };
    } catch (error) {
      const errorAt = this.now();
      let mapped = mapError(error, errorAt);
      if (error instanceof CollectorCallLimitError && gate.calls > 0) {
        mapped = { code: "COLLECTOR_TIMEOUT", stage: "budget", upstreamStatus: null, retryAfterMs: null, httpStatus: 504 };
      }
      let rateLimit = tracker.snapshot();
      if (error instanceof ProviderQuotaExceededError && error.resetAt !== null) {
        const resetIso = error.resetAt.toISOString();
        const isTasterExhausted = request.provider === "bsd" && error.providerCode === "taster_exhausted";
        if (isTasterExhausted) {
          rateLimit = {
            limit: rateLimit?.limit ?? null,
            remaining: 0,
            reset_at: resetIso,
            scope: "source",
          };
        } else {
          rateLimit = rateLimit === null
            ? { limit: null, remaining: null, reset_at: resetIso, scope: "key" }
            : { ...rateLimit, reset_at: resetIso };
        }
      }
      const statusEntryNow = this.providerStatus.get(statusKey);
      if (statusEntryNow !== undefined) {
        statusEntryNow.last_error = { code: mapped.code, at: isoNow(errorAt) };
      }
      const response = this.baseResponse(request, {
        ok: false,
        execution: error instanceof CollectorCallLimitError
          ? (gate.calls > 0 ? "started" : "none")
          : (gate.calls > 0 ? "unknown" : "none"),
        calls: gate.calls > 0 ? gate.calls : 0,
        elapsed_ms: Math.max(0, errorAt.getTime() - startedAt),
        upstream_ms: Math.max(0, errorAt.getTime() - startedAt),
        complete: false,
        data: null,
        error: errorDetail(mapped.code, mapped.stage, mapped.upstreamStatus, mapped.retryAfterMs),
        next_cursor: null,
        rate_limit: rateLimit,
        cache_status: mapped.code === "CACHE_MISS" ? "miss" : null,
      });
      void statusEntry;
      meta.error_code = mapped.code;
      meta.stage = mapped.stage;
      return { status: mapped.httpStatus, response };
    }
  }

  private logExecuteDone(
    request: CollectorRequest,
    response: CollectorResponse,
    extra: {
      status: number;
      result: "ok" | "partial" | "error";
      rows: number;
      error_code?: string;
      stage?: string;
      partial_reason?: string;
      days_completed?: number;
      remaining_ms?: number;
    },
  ): void {
    const level = extra.status >= 500 ? "error" : extra.status >= 400 || extra.status === 206 ? "warn" : "info";
    this.log({
      level,
      event: "collector_request",
      request_id: request.request_id,
      attempt_id: request.attempt_id,
      node: this.config.node,
      provider: request.provider,
      source_id: request.provider,
      job: request.job,
      status: extra.status,
      result: extra.result,
      execution: response.execution,
      elapsed_ms: response.elapsed_ms,
      calls: response.calls ?? null,
      rows: extra.rows,
      ...(extra.error_code === undefined ? {} : { error_code: extra.error_code }),
      ...(extra.stage === undefined ? {} : { stage: extra.stage }),
      ...(extra.partial_reason === undefined ? {} : { partial_reason: extra.partial_reason }),
      ...(extra.days_completed === undefined ? {} : { days_completed: extra.days_completed }),
      ...(extra.remaining_ms === undefined ? {} : { remaining_ms: extra.remaining_ms }),
    });
    this.log({
      level: "debug",
      event: "collector_request_phase",
      phase: "execute_done",
      request_id: request.request_id,
      attempt_id: request.attempt_id,
      provider: request.provider,
      source_id: request.provider,
      job: request.job,
      status: extra.status,
      execution: response.execution,
      elapsed_ms: response.elapsed_ms,
      calls: response.calls ?? 0,
      rows: extra.rows,
      ...(extra.error_code === undefined ? {} : { error_code: extra.error_code }),
      ...(extra.stage === undefined ? {} : { stage: extra.stage }),
      ...(extra.partial_reason === undefined ? {} : { partial_reason: extra.partial_reason }),
      ...(extra.days_completed === undefined ? {} : { days_completed: extra.days_completed }),
      ...(extra.remaining_ms === undefined ? {} : { remaining_ms: extra.remaining_ms }),
    });
  }

  private markSuccess(statusKey: string, calls: number, elapsedMs: number): void {
    const entry = this.providerStatus.get(statusKey);
    if (entry === undefined) return;
    entry.last_success_at = isoNow(this.now());
    entry.last_elapsed_ms = elapsedMs;
    entry.calls += calls;
  }
}

export function collectorKeyRefFingerprint(apiKey: string): string {
  return keyFingerprint(apiKey);
}
