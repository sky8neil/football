import { activeLeagueSeason, targetProviderSeasonRef, SUPPORTED_LEAGUES, type SupportedLeague } from "../domain/config.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import type { ApiFootballFixturesQuery, ApiFootballSeasonFixturesQuery, ApiFootballTeamQuery, ProviderHttpClient as LegacyProviderHttpClient } from "./http.js";
import {
  ApiFootballClient,
  isBatchExpiredError,
  isPartialProgressError,
  isStaleAttemptError,
  ProviderDataError,
  ProviderHttpError,
  ProviderQuotaExceededError,
} from "./http.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";
import type { ProviderAdapter, ProviderAdapterLeague, ProviderHttpClient, ProviderHttpRequestOptions, ProviderHttpResponse } from "./adapter.js";
import { BsdAdapter } from "./bsd-adapter.js";
import { FiveDollarAdapter } from "./fivedollar-adapter.js";
import { FootballDataAdapter } from "./football-data-adapter.js";
import { OpenFootAdapter } from "./openfoot-adapter.js";
import { SportApiAdapter } from "./sportapi-adapter.js";
import type { ProviderSource, ProviderSourceId, ProviderSourcesConfig } from "./sources.js";
import type { ProviderResponseMetadata } from "./transport.js";
import { FetchProviderHttpClient, parseProviderQuotaHeaders, parseProviderQuotaRemaining, parseResetHeader } from "./transport.js";
import { ProviderBudget, ProviderBudgetDeferredError, ProviderBudgetDeniedError, type ProviderBudgetJob, type ProviderUsageBucket } from "./budget.js";
import { quotaSettlementPlan } from "./collector-ledger.js";
import { KeyPool, InMemoryProviderKeyStateStore, ProviderStatePersistenceError, type ProviderKeyStateStore } from "./key-pool.js";
import { InMemoryProviderLeagueStateStore, type ProviderLeagueState, type ProviderLeagueStateStore } from "./league-state.js";
import { SyncJobType } from "../domain/enums.js";
import { planRequests } from "./strategy.js";
import { RemoteAdapter, type RemoteCollectorClient } from "./remote-client.js";
import { newUuid } from "../domain/ids.js";

export interface ProviderRegistryClient {
  getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getSeasonFixtures(query: ApiFootballSeasonFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getTeams(query: ApiFootballTeamQuery): Promise<readonly ApiFootballTeam[]>;
  getFixturesFromSource(sourceId: ProviderSourceId, query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getFixtureBySourceId?(
    sourceId: ProviderSourceId,
    externalId: string,
    leagueId: string,
    seasonId: string,
    serverNow: Date,
    options?: { disableTransientRetry?: boolean },
  ): Promise<ApiFootballFixture | null>;
  getResultComparisonSources(leagueId: string): readonly { sourceId: ProviderSourceId; role: "secondary" | "fallback" }[];
  getPrimaryResultSource?(leagueId: string): ProviderSourceId | null;
  recordComparisonSkipped(sourceId: ProviderSourceId, leagueId: string, error: unknown): void;
  orderLeagues?(leagueIds: readonly string[], jobType: ProviderBudgetJob, now: Date): Promise<string[]>;
}

export interface ProviderRegistryOptions {
  config: ProviderSourcesConfig;
  fetchImpl?: typeof fetch;
  legacyClient?: ApiFootballClient;
  budget?: ProviderBudget;
  keyStateStore?: ProviderKeyStateStore;
  leagueStateStore?: ProviderLeagueStateStore;
  minimumGapMs?: number;
  log?: (entry: Record<string, unknown>) => void;
  /** 测试可注入瞬时故障重试等待函数；生产默认 setTimeout。 */
  sleepImpl?: (ms: number) => Promise<void>;
  /** 远程模式采集客户端；仅 remote sources 使用。 */
  remoteClient?: RemoteCollectorClient;
  /** 收到响应时的时钟：冷却与冷却截止时间按接收时刻计算，不用任务开始时间。 */
  now?: () => Date;
  /** 恢复或持久化重试延迟（毫秒，默认 5000）。 */
  recoveryRetryDelayMs?: number;
}

class PooledProviderHttpClient implements ProviderHttpClient {
  private selectedKeyId: string;
  private retrySelector: ((excluded: readonly string[]) => Promise<string | null>) | undefined;
  private context: { jobType: ProviderBudgetJob; serverNow: Date; windowEndsAt?: Date; reservedAtWallMs: number } | undefined;

  constructor(
    private readonly source: ProviderSource,
    private readonly clients: Map<string, FetchProviderHttpClient>,
    private readonly pool: KeyPool,
    private readonly nowFn: () => Date,
    private readonly log?: (entry: Record<string, unknown>) => void,
    private readonly beforeSend?: () => Promise<void>,
    private readonly hasCustomNow = false,
  ) {
    this.selectedKeyId = source.api_keys[0]!.key_id;
  }

  setContext(
    jobType: ProviderBudgetJob,
    serverNow: Date,
    selectRetryKey: (excluded: readonly string[]) => Promise<string | null>,
    windowEndsAt?: Date,
  ): void {
    const reservedAtWallMs = Date.now();
    this.context = windowEndsAt === undefined
      ? { jobType, serverNow, reservedAtWallMs }
      : { jobType, serverNow, windowEndsAt, reservedAtWallMs };
    this.retrySelector = selectRetryKey;
  }

  selectKey(keyId: string): void {
    this.selectedKeyId = keyId;
  }

  async getJson(
    path: string,
    query: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<unknown> {
    return (await this.getJsonResponse(path, query, undefined, options)).data;
  }

  responseNow(): Date {
    if (this.hasCustomNow) return this.nowFn();
    if (this.context !== undefined && Math.abs(this.context.reservedAtWallMs - this.context.serverNow.getTime()) >= 5 * 60_000) {
      const elapsed = Math.max(0, Date.now() - this.context.reservedAtWallMs);
      return new Date(this.context.serverNow.getTime() + (elapsed < 20 ? 0 : elapsed));
    }
    return this.nowFn();
  }

  async getJsonResponse(
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse> {
    if (this.pool.isPersistencePaused()) {
      throw new ProviderStatePersistenceError("provider key pool paused due to persistence outage", {
        sourceId: this.source.source_id,
      });
    }
    const firstKey = this.selectedKeyId;
    const firstHandleId = newUuid();
    try {
      const response = await this.request(firstKey, firstHandleId, path, query, headers, options);
      const now = this.responseNow();
      if (!await this.enforceSpMonthQuota(firstKey, response, now, firstHandleId)) {
        await this.pool.markSuccess(firstKey, now, firstHandleId);
      }
      return response;
    } catch (error) {
      if (error instanceof ProviderStatePersistenceError || error instanceof ProviderBudgetDeniedError) throw error;
      if (!(error instanceof ProviderDataError)) {
        const failureNow = this.responseNow();
        const status = providerErrorStatus(error);
        const resetAt = error instanceof ProviderQuotaExceededError
          ? quotaResetAt(this.source.source_id, failureNow, error)
          : null;
        const code = error instanceof ProviderQuotaExceededError || error instanceof ProviderHttpError
          ? (error.providerCode ?? (status ? String(status) : null))
          : (status ? String(status) : null);
        await this.pool.markFailure(firstKey, status, code, failureNow, resetAt, firstHandleId);
      }
      if (this.pool.isPersistencePaused()) {
        throw error;
      }
      if (!isRetryable(error) || this.retrySelector === undefined) throw error;
      const secondKey = await this.retrySelector([firstKey]);
      if (secondKey === null) throw error;
      const retryMetaStatus = providerErrorStatus(error);
      this.log?.({ event: "provider_key_failover", source_id: this.source.source_id, from_key_id: firstKey, to_key_id: secondKey, status: retryMetaStatus });
      const secondHandleId = newUuid();
      try {
        // 传输层重试已在首把 Key 上消耗过一次；failover 到第二把 Key 时不再叠加 5 秒重试，
        // 避免多 Key 源把最坏耗时放大到 4 次请求、超掉 45 秒 tick 预算。
        const response = await this.request(secondKey, secondHandleId, path, query, headers, {
          ...options,
          disableTransientRetry: true,
        });
        const retryNow = this.responseNow();
        if (!await this.enforceSpMonthQuota(secondKey, response, retryNow, secondHandleId)) {
          await this.pool.markSuccess(secondKey, retryNow, secondHandleId);
        }
        return response;
      } catch (retryError) {
        if (retryError instanceof ProviderStatePersistenceError || retryError instanceof ProviderBudgetDeniedError) throw retryError;
        if (!(retryError instanceof ProviderDataError)) {
          const retryNow = this.responseNow();
          const retryStatus = providerErrorStatus(retryError);
          const retryResetAt = retryError instanceof ProviderQuotaExceededError
            ? quotaResetAt(this.source.source_id, retryNow, retryError)
            : null;
          const retryCode = retryError instanceof ProviderQuotaExceededError || retryError instanceof ProviderHttpError
            ? (retryError.providerCode ?? (retryStatus ? String(retryStatus) : null))
            : (retryStatus ? String(retryStatus) : null);
          await this.pool.markFailure(secondKey, retryStatus, retryCode, retryNow, retryResetAt, secondHandleId);
        }
        throw retryError;
      } finally {
        this.pool.endDispatch(secondKey, secondHandleId);
      }
    } finally {
      this.pool.endDispatch(firstKey, firstHandleId);
    }
  }

  private async enforceSpMonthQuota(keyId: string, response: ProviderHttpResponse, now: Date, handleId?: string): Promise<boolean> {
    if (this.source.source_id !== "sp") return false;
    const raw = response.headers.get("x-ratelimit-month-remaining");
    if (raw === null || !Number.isFinite(Number(raw)) || Number(raw) > 0) return false;
    const header = response.headers.get("x-ratelimit-month-reset");
    const resetAt = parseResetHeader("x-ratelimit-month-reset", header ?? "") ?? monthStartAfter(now);
    await this.pool.markFailure(keyId, 429, "month_remaining_0", now, resetAt, handleId);
    this.log?.({
      event: "provider_source_month_exhausted",
      source_id: "sp",
      key_id: keyId,
      disabled_until: resetAt.toISOString(),
      month_remaining: Number(raw),
    });
    return true;
  }

  private async request(
    keyId: string,
    handleId: string,
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse> {
    const client = this.clients.get(keyId);
    if (client === undefined) throw new Error("provider key client is not configured");
    await this.pool.observeDispatch(keyId, handleId);
    await this.beforeSend?.();
    if (this.context?.windowEndsAt !== undefined) {
      const checkMs = this.hasCustomNow || Math.abs(this.context.reservedAtWallMs - this.context.serverNow.getTime()) < 5 * 60_000
        ? this.nowFn().getTime()
        : this.context.serverNow.getTime() + Math.max(0, Date.now() - this.context.reservedAtWallMs);
      if (checkMs >= this.context.windowEndsAt.getTime()) {
        throw new ProviderBudgetDeferredError("quota_window_crossed", this.context.windowEndsAt);
      }
    }
    return client.getJsonResponse(path, query, headers, options);
  }
}

function providerErrorStatus(error: unknown): number {
  if (error instanceof ProviderQuotaExceededError) return 429;
  return error instanceof ProviderHttpError ? error.status : 0;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof ProviderDataError) return false;
  if (error instanceof ProviderQuotaExceededError) return true;
  if (error instanceof ProviderHttpError) {
    return error.status >= 500 || error.status === 401 || error.status === 403;
  }
  return error instanceof Error;
}

function adapterForSource(
  source: ProviderSource,
  http: ProviderHttpClient,
  log?: (entry: Record<string, unknown>) => void,
  onOpenFootQuota?: (remaining: number, resetAt: Date, now: Date) => void,
  providerLeagueRefs?: ProviderSourcesConfig["league_refs"],
): ProviderAdapter {
  switch (source.adapter) {
    case "football_data": return new FootballDataAdapter(http, log);
    case "bsd": return new BsdAdapter(http, log, source.base_url);
    case "fivedollar": return new FiveDollarAdapter(http, providerLeagueRefs);
    case "openfoot": return new OpenFootAdapter(http, onOpenFootQuota);
    case "sportapi": return new SportApiAdapter(http);
  }
}

function isInvalidCollectorQuery(error: unknown): boolean {
  return error instanceof ProviderDataError
    && error.message.startsWith("INVALID_COLLECTOR_QUERY");
}

interface SourceLeagueEntry {
  source: ProviderSource;
  adapter: ProviderAdapter;
  league: ProviderAdapterLeague;
  roles: ProviderSource["leagues"][number]["roles"];
}

interface ProviderLastRequest {
  status: number;
  duration_ms: number;
  at: string;
  provider_code?: string;
  quota_remaining?: number;
  quota_reset_at?: string;
}

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderSourceId, ProviderAdapter>();
  private readonly httpBySource = new Map<ProviderSourceId, PooledProviderHttpClient>();
  private readonly sources = new Map<ProviderSourceId, ProviderSource>();
  private readonly sourceLeagues = new Map<string, SourceLeagueEntry[]>();
  private readonly lastRequestsByJob = new Map<string, number>();
  private readonly legacyClient: ApiFootballClient | undefined;
  private readonly budget: ProviderBudget | undefined;
  private readonly remoteClient: RemoteCollectorClient | undefined;
  private readonly providerConfig: ProviderSourcesConfig;
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;
  private readonly lastRequests = new Map<string, ProviderLastRequest>();
  private readonly lastResponseMetadata = new Map<string, ProviderResponseMetadata>();
  private readonly keyResponseMetadata = new Map<string, ProviderResponseMetadata>();
  private readonly activeRequestContext = new Map<string, { key_id: string; now: number }>();
  private readonly lastSentAt = new Map<string, number>();
  private readonly requestTails = new Map<string, Promise<void>>();
  private readonly pools = new Map<ProviderSourceId, KeyPool>();
  private readonly syncProfile: ProviderSourcesConfig["sync_profile"];
  private readonly minimumGapMs: number;
  private readonly leagueStateStore: ProviderLeagueStateStore;
  private liveRequestCache: { key: string; value: Promise<readonly ApiFootballFixture[]> } | null = null;
  private windowRequestCache = new Map<string, Promise<{ fixtures: readonly ApiFootballFixture[]; request_count: number }>>();
  private windowRequestCacheAt: number | null = null;
  /** RP06：按轮（tick）缓存联赛状态，仅在 beginTickCache()..endTickCache() 之间生效。 */
  private tickStateCache: Map<string, ProviderLeagueState | null> | null = null;
  /** 按轮记录已失败或配额耗尽的源，防止同一 tick 内后续联赛被节流键阻断降级。 */
  private tickUnavailableByJob: Map<ProviderBudgetJob, Map<ProviderSourceId, { reason: string; error?: unknown }>> | null = null;
  private readonly slotUnavailableByJob = new Map<string, Map<ProviderSourceId, { reason: string; error?: unknown }>>();
  /** 跨 tick 熔断：仅 5xx 服务端故障后 60s 内不再优先选中该源。 */
  private readonly crossTickUnavailable = new Map<string, { reason: string; untilMs: number; status?: number; failureOrigin?: string }>();
  /** 跨 tick 熔断窗口。 */
  private static readonly CROSS_TICK_UNAVAILABLE_MS = 60_000;
  /** 请求成功只登记候选；批次满足完成条件后由 commitPendingLeagueSuccess 推进业务完成时间。 */
  private readonly pendingLeagueSuccess = new Map<string, {
    sourceId: ProviderSourceId;
    leagueId: string;
    jobType: ProviderBudgetJob;
    at: Date;
  }>();

  private readonly nowOption: (() => Date) | undefined;
  private readonly recoveryRetryDelayMs: number;
  private recoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ProviderRegistryOptions) {
    this.nowOption = options.now;
    this.recoveryRetryDelayMs = Math.max(10, options.recoveryRetryDelayMs ?? 5_000);
    this.legacyClient = options.legacyClient;
    this.budget = options.budget;
    this.remoteClient = options.remoteClient;
    this.providerConfig = options.config;
    this.log = options.log;
    this.syncProfile = options.config.sync_profile;
    this.minimumGapMs = options.minimumGapMs ?? 3000;
    this.leagueStateStore = options.leagueStateStore ?? new InMemoryProviderLeagueStateStore();
    const keyStateStore = options.keyStateStore ?? new InMemoryProviderKeyStateStore();
    for (const source of options.config.sources) {
      this.sources.set(source.source_id, source);
      const pool = new KeyPool(source, keyStateStore, this.log, { retryDelayMs: this.recoveryRetryDelayMs });
      this.pools.set(source.source_id, pool);
      let adapter: ProviderAdapter;
      if (source.remote === true) {
        if (options.remoteClient === undefined) {
          throw new ProviderDataError(`remote collector client missing for source ${source.source_id}`);
        }
        adapter = new RemoteAdapter(options.remoteClient, source);
      } else {
        const transports = new Map<string, FetchProviderHttpClient>();
        let pooledClient: PooledProviderHttpClient | undefined;
        for (const key of source.api_keys) {
          transports.set(key.key_id, new FetchProviderHttpClient({
            apiKey: key.api_key,
            sourceId: source.source_id,
            now: () => pooledClient?.responseNow() ?? this.nowOption?.() ?? new Date(),
            baseUrl: source.base_url,
            authHeaderName: source.auth.header,
            authScheme: source.auth.scheme,
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
            onResponse: (metadata) => this.observeProviderResponse(source.source_id, key.key_id, metadata),
            onRetry: (info) => this.log?.({
              event: "provider_transient_retry",
              source_id: source.source_id,
              key_id: key.key_id,
              ...info,
            }),
          }));
        }
        const http = new PooledProviderHttpClient(
          source,
          transports,
          pool,
          () => this.nowOption?.() ?? new Date(),
          this.log,
          () => this.waitForSourceGap(source.source_id),
          options.now !== undefined,
        );
        pooledClient = http;
        this.httpBySource.set(source.source_id, http);
        adapter = adapterForSource(source, http, this.log, (remaining, resetAt, now) => {
          this.budget?.observeRemoteQuota("of", remaining, resetAt, now);
        }, options.config.league_refs);
      }
      this.adapters.set(source.source_id, adapter);
      for (const league of source.leagues) {
        const entries = this.sourceLeagues.get(league.league_id) ?? [];
        entries.push({ source, adapter, league: {
          league_id: league.league_id,
          source_league_ref: league.source_league_ref,
          season_ref: league.season_ref,
        }, roles: league.roles });
        this.sourceLeagues.set(league.league_id, entries);
      }
    }
    if (options.remoteClient !== undefined && this.budget !== undefined) {
      this.runStartupQuotaRecovery(0);
    }
  }

  private runStartupQuotaRecovery(attempt: number): void {
    const remoteClient = this.remoteClient;
    const budget = this.budget;
    if (remoteClient === undefined || budget === undefined) return;
    void remoteClient.recoverUnsettledQuota(async (tx, buckets, units) => {
      if (!Array.isArray(buckets) || units <= 0) return;
      await budget.releaseBucketsInTx(tx, buckets as readonly ProviderUsageBucket[], units);
    }).catch((error) => {
      this.log?.({
        level: "error",
        event: "collector_quota_recovery_failed",
        diag_code: "DIAG_COLLECTOR_QUOTA_RECOVERY_FAILED",
        attempt,
        message: error instanceof Error ? error.message : String(error),
      });
      if (attempt >= 10 || this.recoveryRetryTimer !== null) return;
      const delay = Math.min(30_000, this.recoveryRetryDelayMs * 2 ** Math.min(4, attempt));
      const timer = setTimeout(() => {
        this.recoveryRetryTimer = null;
        this.runStartupQuotaRecovery(attempt + 1);
      }, delay);
      if (typeof timer.unref === "function") timer.unref();
      this.recoveryRetryTimer = timer;
    });
  }

  private isSourcePersistencePaused(sourceId: ProviderSourceId): boolean {
    return (this.pools.get(sourceId)?.isPersistencePaused() ?? false)
      || (this.budget?.isSourcePersistencePaused(sourceId) ?? false);
  }

  forLeague(leagueId: string): ProviderAdapter | null {
    const entry = this.primaryEntry(leagueId, "schedule") ?? this.primaryEntry(leagueId, "live");
    return entry?.adapter ?? null;
  }

  lastRequest(sourceId: ProviderSourceId): ProviderLastRequest | null {
    return this.lastRequests.get(sourceId) ?? null;
  }

  /**
   * P1-1：按外部 ID 单场直查（目前仅 BSD 支持，GET events/{id}/）。
   * 走既有配额/日志封装；短超时同步接口可传 disableTransientRetry:true。
   */
  async getFixtureBySourceId(
    sourceId: ProviderSourceId,
    externalId: string,
    leagueId: string,
    seasonId: string,
    serverNow: Date,
    options?: { disableTransientRetry?: boolean },
  ): Promise<ApiFootballFixture | null> {
    const entry = this.entryForSource(sourceId, leagueId);
    if (entry === null || entry.adapter.fetchFixtureById === undefined) return null;
    const league = SUPPORTED_LEAGUES.find((row) => row.league_id === leagueId);
    if (league === undefined) return null;
    const jobType = SyncJobType.FutureSchedule;
    const requestLeague = this.buildRequestLeague(league, entry, seasonId);
    const callOptions = {
      ...this.callOptions(entry, jobType, serverNow, true, false, 1),
      ...(options?.disableTransientRetry === true ? { disableTransientRetry: true } : {}),
    };
    return this.withRequest(
      sourceId,
      jobType,
      serverNow,
      () => entry.adapter.fetchFixtureById!(externalId, requestLeague, callOptions),
      leagueId,
    );
  }

  /** P0-3：按源+联赛+赛季拉取球队列表（供映射候选功能使用）。 */
  async fetchTeamsFromSource(
    sourceId: ProviderSourceId,
    leagueId: string,
    seasonId: string,
    serverNow: Date,
  ): Promise<readonly ApiFootballTeam[]> {
    const entry = this.entryForSource(sourceId, leagueId);
    if (entry === null) return [];
    const league = SUPPORTED_LEAGUES.find((row) => row.league_id === leagueId);
    if (league === undefined) return [];
    const jobType = SyncJobType.FutureSchedule;
    const requestLeague = this.buildRequestLeague(league, entry, seasonId);
    return this.withRequest(
      sourceId,
      jobType,
      serverNow,
      () => entry.adapter.fetchTeams(requestLeague, this.callOptions(entry, jobType, serverNow, true, false, 1)),
      leagueId,
    );
  }

  async keyDiagnostics(sourceId: ProviderSourceId, now: Date): Promise<unknown[]> {
    const source = this.source(sourceId);
    const pool = this.pools.get(sourceId);
    if (!source || !pool) return [];
    const states = await pool.snapshot(now);
    const [usage, sourceUsage] = await Promise.all([Promise.all(source.api_keys.map(async (key) => ({
      key_id: key.key_id,
      minute_used: this.budget ? await this.budget.usageForKey(sourceId, now, key.key_id) : null,
      minute_limit: key.max_per_minute,
      remote_remaining: this.budget?.readRemoteQuota(sourceId, key.key_id, now).remaining ?? null,
      daily_used: null as number | null,
      daily_limit: source.daily_cap,
    }))), this.budget?.usageSnapshot(now)]);
    return states.map((state) => ({
      ...state,
      ...(usage.find((item) => item.key_id === state.key_id) ?? {}),
      daily_used: sourceUsage?.[sourceId]?.used ?? null,
    }));
  }

  beginTickCache(): void {
    this.tickStateCache = new Map();
    this.tickUnavailableByJob = new Map();
    this.slotUnavailableByJob.clear();
    this.pendingLeagueSuccess.clear();
  }
  endTickCache(): void {
    this.tickStateCache = null;
    this.tickUnavailableByJob = null;
    this.slotUnavailableByJob.clear();
    this.pendingLeagueSuccess.clear();
  }
  get tickCacheActive(): boolean { return this.tickStateCache !== null; }

  /** 批次满足完成条件后推进联赛业务完成时间；请求成功本身不再直接推进。 */
  async commitPendingLeagueSuccess(jobType: ProviderBudgetJob, at: Date): Promise<void> {
    for (const [key, entry] of [...this.pendingLeagueSuccess]) {
      if (entry.jobType !== jobType) continue;
      await this.leagueStateStore.markSuccess(entry.sourceId, entry.leagueId, entry.jobType, at);
      this.tickStateCache?.delete(`${entry.sourceId}|${entry.leagueId}|${entry.jobType}`);
      this.pendingLeagueSuccess.delete(key);
    }
  }

  /** 批次失败/延后/跳过时丢弃本轮候选，避免球队请求等单次成功被当作业务完成。 */
  discardPendingLeagueSuccess(jobType: ProviderBudgetJob): void {
    for (const [key, entry] of [...this.pendingLeagueSuccess]) {
      if (entry.jobType === jobType) this.pendingLeagueSuccess.delete(key);
    }
  }

  /** 唯一的状态读取入口：缓存生效时复用本轮已读结果，未生效时直连数据库且不缓存。 */
  private async loadLeagueStates(
    leagueId: string,
    jobType: ProviderBudgetJob,
  ): Promise<Array<ProviderLeagueState | null>> {
    const role = roleForJob(jobType);
    const entries = (this.sourceLeagues.get(leagueId) ?? []).filter((entry) =>
      entry.roles[role] === "primary" || entry.roles[role] === "secondary" || entry.roles[role] === "fallback",
    );
    const cache = this.tickStateCache;
    if (cache === null) {
      return Promise.all(entries.map((entry) => this.leagueStateStore.get(entry.source.source_id, leagueId, jobType)));
    }
    return Promise.all(entries.map(async (entry) => {
      const key = `${entry.source.source_id}|${leagueId}|${jobType}`;
      if (cache.has(key)) return cache.get(key) ?? null;
      const state = await this.leagueStateStore.get(entry.source.source_id, leagueId, jobType);
      cache.set(key, state); // null 也回填，表示"确认无记录"
      return state;
    }));
  }

  async orderLeagues(leagueIds: readonly string[], jobType: ProviderBudgetJob, now: Date): Promise<string[]> {
    const records = await Promise.all(leagueIds.map(async (leagueId, index) => {
      const role = roleForJob(jobType);
      const entries = (this.sourceLeagues.get(leagueId) ?? []).filter((entry) =>
        entry.roles[role] === "primary" || entry.roles[role] === "secondary" || entry.roles[role] === "fallback",
      );
      const primary = entries.find((entry) => entry.roles[role] === "primary") ?? entries[0];
      const states = await this.loadLeagueStates(leagueId, jobType);
      const lastSuccess = states.reduce((latest, state) => Math.max(latest, state?.last_success_at.getTime() ?? Number.NEGATIVE_INFINITY), Number.NEGATIVE_INFINITY);
      return { leagueId, index, sourceId: primary?.source.source_id ?? "", lastSuccess };
    }));
    const sourceOrder = new Map<string, number>();
    for (const record of records) if (!sourceOrder.has(record.sourceId)) sourceOrder.set(record.sourceId, sourceOrder.size);
    return records.sort((left, right) =>
      (sourceOrder.get(left.sourceId) ?? 0) - (sourceOrder.get(right.sourceId) ?? 0) ||
      left.lastSuccess - right.lastSuccess || left.index - right.index,
    ).map((record) => record.leagueId);
  }

  async dueLeagues(
    leagueIds: readonly string[],
    jobType: ProviderBudgetJob,
    now: Date,
    intervalMs: number,
  ): Promise<string[]> {
    const ordered = await this.orderLeagues(leagueIds, jobType, now);
    const due: string[] = [];
    for (const leagueId of ordered) {
      const states = await this.loadLeagueStates(leagueId, jobType);
      const lastSuccess = states.reduce(
        (latest, state) => Math.max(latest, state?.last_success_at.getTime() ?? Number.NEGATIVE_INFINITY),
        Number.NEGATIVE_INFINITY,
      );
      if (!Number.isFinite(lastSuccess) || now.getTime() - lastSuccess >= intervalMs) due.push(leagueId);
    }
    return due;
  }

  async leagueDiagnostics(
    sourceId: ProviderSourceId,
    jobTypes: readonly ProviderBudgetJob[],
    now = new Date(),
  ): Promise<Array<Record<string, unknown>>> {
    const source = this.source(sourceId);
    if (!source) return [];
    const rows: Array<Record<string, unknown>> = [];
    for (const league of source.leagues) {
      const lastSuccess: Partial<Record<ProviderBudgetJob, string | null>> = {};
      for (const jobType of jobTypes) {
        const state = await this.leagueStateStore.get(sourceId, league.league_id, jobType);
        lastSuccess[jobType] = state?.last_success_at.toISOString() ?? null;
      }
      rows.push({
        league_id: league.league_id,
        source_league_ref: league.source_league_ref,
        season_ref: league.season_ref,
        roles: league.roles,
        last_success_at: lastSuccess,
        daily_request_count: this.budget ? await this.budget.leagueDailyUsage(sourceId, league.league_id, now) : null,
      });
    }
    return rows;
  }

  private resolveLeague(key: { leagueId: string; leagueKey?: string }) {
    const byKey = key.leagueKey === undefined
      ? undefined
      : SUPPORTED_LEAGUES.find((row) => row.league_id === key.leagueKey);
    if (byKey !== undefined) return byKey;
    const byInternal = SUPPORTED_LEAGUES.find((row) => row.league_id === key.leagueId);
    if (byInternal !== undefined) return byInternal;
    if (key.leagueId === "0" || key.leagueId.trim().length === 0) return undefined;
    return SUPPORTED_LEAGUES.find((row) => row.api_football_league_id === key.leagueId);
  }

  private resolveTargetSeasonId(
    league: SupportedLeague,
    query: { seasonId?: string; season?: string },
    now: Date,
  ): string {
    const explicit = query.seasonId?.trim();
    if (explicit) {
      if (/^\d{4}$/.test(explicit) && /^\d{4}_\d{4}$/.test(league.season_id)) {
        return `${explicit}_${Number(explicit) + 1}`;
      }
      return explicit;
    }
    const rawSeason = query.season?.trim();
    if (rawSeason) {
      if (/^\d{4}$/.test(rawSeason) && /^\d{4}_\d{4}$/.test(league.season_id)) {
        return `${rawSeason}_${Number(rawSeason) + 1}`;
      }
      return rawSeason;
    }
    return activeLeagueSeason(league, now).season_id;
  }

  private buildRequestLeague(
    league: SupportedLeague,
    entry: SourceLeagueEntry,
    targetSeasonId: string,
  ): ProviderAdapterLeague {
    return {
      ...entry.league,
      target_season_id: targetSeasonId,
      season_ref: targetProviderSeasonRef(league, entry.source.source_id, targetSeasonId),
    };
  }

  asClient(): ProviderRegistryClient {
    return {
      getFixtures: (query) => this.fetchQuery(query),
      getSeasonFixtures: (query) => this.fetchQuery(query, undefined, true),
      getTeams: async (query) => {
        const league = this.resolveLeague(query);
        if (!league) return this.legacyClient?.getTeams(query) ?? [];
        const entry = this.primaryEntry(league.league_id, "schedule");
        if (entry === null || entry === undefined) return this.legacyClient?.getTeams(query) ?? [];
        const now = query.serverNow ?? new Date();
        const jobType = asBudgetJob(query.jobType);
        if (jobType !== SyncJobType.StaleRecovery) {
          const unavailable = this.unavailableSourcesForSlot(jobType, now);
          if (unavailable.has(entry.source.source_id)) {
            throw await this.unavailableSourceError(entry.source.source_id, jobType, now);
          }
        }
        const target = this.resolveTargetSeasonId(league, query, now);
        const requestLeague = this.buildRequestLeague(league, entry, target);
        try {
          return await this.withRequest(entry.source.source_id, jobType, now, () => entry.adapter.fetchTeams(requestLeague, this.callOptions(entry, jobType, now)), league.league_id);
        } catch (error) {
          if (
            !(error instanceof ProviderStatePersistenceError) &&
            !this.isSourcePersistencePaused(entry.source.source_id) &&
            !isInvalidCollectorQuery(error) &&
            !isPartialProgressError(error) &&
            !isBatchExpiredError(error) &&
            !isStaleAttemptError(error) &&
            jobType !== SyncJobType.StaleRecovery
          ) {
            await this.recordSourceFailureIfUnavailable(entry.source.source_id, jobType, now, error);
          }
          throw error;
        }
      },
      getFixturesFromSource: async (sourceId, query) => {
        const league = this.resolveLeague(query);
        if (!league || !this.source(sourceId) || !this.entryForSource(sourceId, league.league_id)) {
          throw new ProviderDataError(`DIAG_PROVIDER_UNSUPPORTED_SOURCE source_id=${sourceId} league_id=${league?.league_id ?? query.leagueKey ?? query.leagueId}`);
        }
        return this.fetchQuery(query, sourceId);
      },
      getFixtureBySourceId: (sourceId, externalId, leagueId, seasonId, serverNow, options) =>
        this.getFixtureBySourceId(sourceId, externalId, leagueId, seasonId, serverNow, options),
      getResultComparisonSources: (leagueId) => (this.sourceLeagues.get(leagueId) ?? []).flatMap((entry) =>
        entry.roles.result === "secondary" || entry.roles.result === "fallback"
          ? [{ sourceId: entry.source.source_id, role: entry.roles.result }] : [])
        .sort((left, right) => Number(left.role === "fallback") - Number(right.role === "fallback") ||
          Number(right.sourceId === "5d") - Number(left.sourceId === "5d")),
      getPrimaryResultSource: (leagueId) => this.primaryEntry(leagueId, "result")?.source.source_id ?? null,
      recordComparisonSkipped: (sourceId, leagueId, error) => this.log?.({
        event: "provider_comparison_skipped", diag_code: "DIAG_PROVIDER_FALLBACK_ACTIVE",
        source_id: sourceId, league_id: leagueId,
        reason: error instanceof ProviderBudgetDeniedError ? error.reason : "provider_unavailable",
      }),
      orderLeagues: (leagueIds, jobType, now) => this.orderLeagues(leagueIds, jobType, now),
    };
  }

  private async fetchQuery(
    query: ApiFootballFixturesQuery | ApiFootballSeasonFixturesQuery,
    explicitSourceId?: ProviderSourceId,
    season = false,
  ): Promise<readonly ApiFootballFixture[]> {
    const league = this.resolveLeague(query);
    if (league === undefined) return [];
    const jobType = asBudgetJob(query.jobType);
    const now = query.serverNow ?? new Date();
    const unavailable = explicitSourceId ? undefined : this.unavailableSourcesForSlot(jobType, now);
    const selectedPlan = explicitSourceId ? null : this.requestPlan(league.league_id, jobType, now, unavailable);
    const selected = explicitSourceId
      ? this.entryForSource(explicitSourceId, league.league_id)
      : jobType === SyncJobType.StaleRecovery
        ? this.primaryEntry(league.league_id, "result")
        : jobType === SyncJobType.PostFinishVerify
          ? (this.primaryEntry(league.league_id, "result")
            ? (selectedPlan ? this.entryForSource(selectedPlan.source_id, league.league_id) : null)
            : null)
          : selectedPlan ? this.entryForSource(selectedPlan.source_id, league.league_id) : null;
    if (selected === null || selected === undefined) {
      if (explicitSourceId) {
        throw new ProviderDataError(`DIAG_PROVIDER_UNSUPPORTED_SOURCE source_id=${explicitSourceId} league_id=${league.league_id}`);
      }
      if (
        !explicitSourceId &&
        jobType !== SyncJobType.StaleRecovery &&
        (jobType !== SyncJobType.PostFinishVerify || this.primaryEntry(league.league_id, "result") !== null)
      ) {
        const unmaskedPlan = this.requestPlan(league.league_id, jobType, now);
        if (unmaskedPlan !== null) {
          throw await this.unavailableSourceError(unmaskedPlan.source_id, jobType, now);
        }
      }
      if ((jobType === SyncJobType.PostFinishVerify || jobType === SyncJobType.StaleRecovery) && (this.sourceLeagues.get(league.league_id)?.length ?? 0) > 0) return [];
      return this.legacyFetch(query, season);
    }
    if (
      jobType === SyncJobType.LiveMatch &&
      selected.source.source_id !== "5d" &&
      !this.liveRequestDue(selected.source.source_id, now, league.league_id)
    ) {
      return [];
    }
    const trackLeagueInBudget = !(jobType === SyncJobType.LiveMatch && selected.source.source_id === "5d");
    const disableTransientRetry = query.disableTransientRetry === true;
    const isDateRange = !season && "dateFrom" in query && query.dateFrom !== undefined && query.dateTo !== undefined;
    const rangeRemoteMaxUnits = isDateRange
      ? Math.min(50, Math.max(10, inclusiveRangeDayCount(query.dateFrom!, query.dateTo!) + 2))
      : 10;
    const callOptions = this.callOptions(selected, jobType, now, trackLeagueInBudget, disableTransientRetry, rangeRemoteMaxUnits);
    const target = this.resolveTargetSeasonId(league, query, now);
    const requestLeague = this.buildRequestLeague(league, selected, target);
    const fetch = async (): Promise<readonly ApiFootballFixture[]> => {
      if (season || !("dateFrom" in query) || query.dateFrom === undefined || query.dateTo === undefined) {
        return selected.adapter.fetchSeasonFixtures(requestLeague, callOptions);
      }
      return selected.adapter.fetchFixturesByDateRange(requestLeague, query.dateFrom, query.dateTo, callOptions);
    };
    try {
      let primaryFixtures: readonly ApiFootballFixture[];
      if (jobType === SyncJobType.LiveMatch && selected.source.source_id === "5d" && selected.adapter instanceof FiveDollarAdapter) {
        const cacheKey = `${jobType}:${now.getTime()}`;
        if (this.liveRequestCache?.key !== cacheKey) {
          if (!this.liveRequestDue(selected.source.source_id, now)) return [];
          const liveAdapter = selected.adapter as FiveDollarAdapter;
          const windowStart = new Date(now.getTime() - 6 * 3_600_000);
          const windowEnd = new Date(now.getTime() + 18 * 3_600_000);
          this.liveRequestCache = {
            key: cacheKey,
            value: this.withRequest(
              selected.source.source_id,
              jobType,
              now,
              async () => (await liveAdapter.fetchMergedWindowFixtures(windowStart, windowEnd, callOptions)).fixtures,
              league.league_id,
            ),
          };
        }
        let allLive: readonly ApiFootballFixture[];
        try {
          allLive = await this.liveRequestCache.value;
        } catch (error) {
          // 与 PostFinishVerify 窗口缓存一致：预算拒绝应在同 tick 内复用，
          // 避免多联赛依次重复撞限流并刷出 status=0；其它异常仍清缓存重试。
          if (
            !(error instanceof ProviderBudgetDeniedError) &&
            this.liveRequestCache?.key === cacheKey
          ) {
            this.liveRequestCache = null;
          }
          throw error;
        }
        this.pendingLeagueSuccess.set(`${selected.source.source_id}|${league.league_id}|${jobType}`, {
          sourceId: selected.source.source_id,
          leagueId: league.league_id,
          jobType,
          at: now,
        });
        primaryFixtures = allLive.filter((fixture) => String(fixture.league.id) === selected.league.source_league_ref);
        if (this.budget) await this.budget.recordLeagueRequest(selected.source.source_id, league.league_id, now);
      } else if (
        jobType === SyncJobType.PostFinishVerify &&
        selected.source.source_id === "5d" &&
        selected.adapter instanceof FiveDollarAdapter &&
        !season &&
        "dateFrom" in query &&
        query.dateFrom !== undefined &&
        query.dateTo !== undefined
      ) {
        const dayMs = 86_400_000;
        const maxShards = 3;
        const firstDay = new Date(`${query.dateFrom}T00:00:00.000Z`).getTime();
        const lastDay = new Date(`${query.dateTo}T00:00:00.000Z`).getTime();
        const shardStarts: Date[] = [];
        for (let start = firstDay; start <= lastDay && shardStarts.length < maxShards; start += dayMs) {
          shardStarts.push(new Date(start));
        }
        if (shardStarts.length === 0) shardStarts.push(new Date(firstDay));
        if (this.windowRequestCacheAt !== now.getTime()) {
          this.windowRequestCache.clear();
          this.windowRequestCacheAt = now.getTime();
        }
        const shardResults = await Promise.all(shardStarts.map(async (shardStart) => {
          const shardEnd = new Date(shardStart.getTime() + dayMs);
          const cacheKey = `${jobType}:${now.getTime()}:${shardStart.toISOString()}`;
          let pendingWindow = this.windowRequestCache.get(cacheKey);
          if (pendingWindow === undefined) {
            pendingWindow = this.withRequest("5d", jobType, now, () => (selected.adapter as FiveDollarAdapter).fetchMergedWindowFixtures(shardStart, shardEnd, callOptions), league.league_id);
            this.windowRequestCache.set(cacheKey, pendingWindow);
          }
          try {
            return await pendingWindow;
          } catch (error) {
            // 同轮预算拒绝不是“这一天没数据”：保留缓存键，让同 tick 的后续分片/联赛
            // 直接复用拒绝结果，避免每个联赛重复撞限流并刷出 status=0 日志。
            if (
              !(error instanceof ProviderBudgetDeniedError) &&
              this.windowRequestCache.get(cacheKey) === pendingWindow
            ) {
              this.windowRequestCache.delete(cacheKey);
            }
            throw error;
          }
        }));
        primaryFixtures = shardResults
          .flatMap((merged) => merged.fixtures)
          .filter((fixture) => String(fixture.league.id) === selected.league.source_league_ref);
        this.pendingLeagueSuccess.set(`${selected.source.source_id}|${league.league_id}|${jobType}`, {
          sourceId: selected.source.source_id,
          leagueId: league.league_id,
          jobType,
          at: now,
        });
        if (this.budget) await this.budget.recordLeagueRequest(selected.source.source_id, league.league_id, now);
      } else {
        primaryFixtures = await this.withRequest(selected.source.source_id, jobType, now, fetch, league.league_id);
      }
      if (season && primaryFixtures.length === 0) {
        this.log?.({
          diag_code: "DIAG_PROVIDER_NO_DATA",
          source_id: selected.source.source_id,
          league_id: league.league_id,
          season_ref: requestLeague.season_ref,
          job_type: jobType,
          hint: "检查联赛赛季参数是否已过期",
        });
      }
      return primaryFixtures;
    } catch (error) {
      if (error instanceof ProviderStatePersistenceError || this.isSourcePersistencePaused(selected.source.source_id)) {
        // 持久化故障期间禁止换出口重试。
        throw error;
      }
      if (isInvalidCollectorQuery(error) || isPartialProgressError(error) || isBatchExpiredError(error) || isStaleAttemptError(error)) {
        throw error;
      }
      if (explicitSourceId) throw error;
      if (jobType === SyncJobType.StaleRecovery) throw error;
      if (error instanceof ProviderBudgetDeniedError) {
        this.log?.({
          event: "skipped_budget",
          source_id: selected.source.source_id,
          league_id: league.league_id,
          reason: error.reason,
        });
      }
      const fallbackReason = await this.recordSourceFailureIfUnavailable(selected.source.source_id, jobType, now, error);
      const unavailable = this.unavailableSourcesForSlot(jobType, now);
      unavailable.set(selected.source.source_id, fallbackReason);

      for (;;) {
        const fallbackPlan = this.requestPlan(league.league_id, jobType, now, unavailable);
        const fallback = fallbackPlan ? this.entryForSource(fallbackPlan.source_id, league.league_id) : null;
        if (fallback === null || fallback === undefined) throw error;
        if (
          jobType === SyncJobType.LiveMatch &&
          fallback.source.source_id !== "5d" &&
          !this.liveRequestDue(fallback.source.source_id, now, league.league_id)
        ) {
          unavailable.set(fallback.source.source_id, "live_throttle");
          continue;
        }
        this.log?.({
          event: "fallback_used",
          diag_code: "DIAG_PROVIDER_FALLBACK_ACTIVE",
          source_id: fallback.source.source_id,
          failed_source_id: selected.source.source_id,
          league_id: league.league_id,
          job_type: jobType,
          reason: fallbackReason,
        });
        const fallbackOptions = this.callOptions(fallback, jobType, now, true, disableTransientRetry, rangeRemoteMaxUnits);
        const fallbackLeague = this.buildRequestLeague(league, fallback, target);
        try {
          const fallbackFixtures = await this.withRequest(fallback.source.source_id, jobType, now, () =>
            season || !("dateFrom" in query) || query.dateFrom === undefined || query.dateTo === undefined
              ? fallback.adapter.fetchSeasonFixtures(fallbackLeague, fallbackOptions)
              : fallback.adapter.fetchFixturesByDateRange(fallbackLeague, query.dateFrom, query.dateTo, fallbackOptions), league.league_id);
          if (season && fallbackFixtures.length === 0) {
            this.log?.({
              diag_code: "DIAG_PROVIDER_NO_DATA",
              source_id: fallback.source.source_id,
              league_id: league.league_id,
              season_ref: fallbackLeague.season_ref,
              job_type: jobType,
              hint: "检查联赛赛季参数是否已过期",
            });
          }
          return fallbackFixtures;
        } catch (fallbackError) {
          if (fallbackError instanceof ProviderStatePersistenceError || this.isSourcePersistencePaused(fallback.source.source_id)) {
            throw fallbackError;
          }
          if (isInvalidCollectorQuery(fallbackError) || isPartialProgressError(fallbackError) || isBatchExpiredError(fallbackError) || isStaleAttemptError(fallbackError)) {
            throw fallbackError;
          }
          const reason = fallbackError instanceof ProviderBudgetDeniedError ? fallbackError.reason : "provider_unavailable";
          this.markSourceUnavailable(jobType, now, fallback.source.source_id, reason, fallbackError);
          unavailable.set(fallback.source.source_id, reason);
          if (this.requestPlan(league.league_id, jobType, now, unavailable) === null) {
            throw error instanceof ProviderBudgetDeferredError && !(fallbackError instanceof ProviderBudgetDeferredError)
              ? error
              : fallbackError;
          }
        }
      }
    }
  }

  private async legacyFetch(
    query: ApiFootballFixturesQuery | ApiFootballSeasonFixturesQuery,
    season: boolean,
  ): Promise<readonly ApiFootballFixture[]> {
    if (season) return this.legacyClient?.getSeasonFixtures(query as ApiFootballSeasonFixturesQuery) ?? [];
    return this.legacyClient?.getFixtures(query as ApiFootballFixturesQuery) ?? [];
  }

  private entryForSource(sourceId: ProviderSourceId, leagueId: string): SourceLeagueEntry | null {
    return this.sourceLeagues.get(leagueId)?.find((entry) => entry.source.source_id === sourceId) ?? null;
  }

  private primaryEntry(leagueId: string, role: keyof SourceLeagueEntry["roles"]): SourceLeagueEntry | null {
    return this.sourceLeagues.get(leagueId)?.find((entry) => entry.roles[role] === "primary") ?? null;
  }

  private source(sourceId: ProviderSourceId): ProviderSource | null {
    return this.sources.get(sourceId) ?? null;
  }

  private callOptions(
    entry: SourceLeagueEntry,
    jobType: ProviderBudgetJob,
    serverNow: Date,
    trackLeagueUsage = true,
    disableTransientRetry = false,
    remoteMaxUnits = 10,
  ) {
    type StoredAttempt = { reserved: number; buckets: import("./budget.js").ProviderUsageBucket[]; keyId: string };
    const attempts = new Map<string, StoredAttempt>();
    const settledHandles = new Set<string>();
    const sourceId = entry.source.source_id;
    const pool = this.pools.get(sourceId);
    const cleanupHandleDispatch = (handleId: string): void => {
      const stored = attempts.get(handleId);
      if (stored !== undefined) {
        pool?.endDispatch(stored.keyId, handleId);
        this.budget?.endSourceDispatch(sourceId, handleId);
      }
    };
    type InitialAttempt = { handleId: string; reserved: number; keyId: string; buckets: import("./budget.js").ProviderUsageBucket[]; windowEndsAt?: Date; reservedAt?: Date };
    let initialAttempt: InitialAttempt | undefined;
    const reserveAttempt = async (units: number, allowedKeyRefs?: readonly string[] | null, at?: Date) => {
      if (this.budget === undefined || pool === undefined) return null;
      if (pool.isPersistencePaused() || this.isSourcePersistencePaused(sourceId)) {
        throw new ProviderStatePersistenceError("provider source paused due to persistence outage", { sourceId });
      }
      const requested = Math.max(1, Math.min(50, Math.floor(units)));
      const currentNow = at ?? this.nowOption?.() ?? serverNow;
      const preferred = await this.budget.candidateKeys(sourceId, currentNow);
      const rawCandidates = await pool.candidates(currentNow, preferred);
      const candidates = allowedKeyRefs == null
        ? rawCandidates
        : rawCandidates.filter((id) => allowedKeyRefs.includes(id));
      for (const keyId of candidates) {
        const plan = await this.budget.remoteReservationPlan(
          sourceId,
          jobType,
          currentNow,
          keyId,
          trackLeagueUsage ? entry.league.league_id : undefined,
          requested,
        );
        // R4-12：改派有正余量时按 min(plan.units, requested) 预留，不因小于首次预留数直接拒绝。
        if (plan.units <= 0) continue;
        const targetUnits = Math.min(plan.units, requested);
        const leagueId = trackLeagueUsage ? entry.league.league_id : undefined;
        const windowEndsAt = this.budget.remoteWindowEndsAt(sourceId, jobType, currentNow);
        const handleId = newUuid();
        if (this.remoteClient?.usesLedger() === true) {
          const buckets = this.budget.bucketsForRemote(sourceId, jobType, currentNow, keyId, leagueId);
          await this.noteDispatch(sourceId, keyId, handleId);
          attempts.set(handleId, { reserved: targetUnits, buckets, keyId });
          return { handleId, keyId, reserved: targetUnits, buckets, windowEndsAt, reservedAt: currentNow };
        }
        const decision = await this.budget.acquireRemote(
          sourceId,
          jobType,
          currentNow,
          keyId,
          leagueId,
          targetUnits,
        );
        if (!decision.allowed) continue;
        if (decision.reserved <= 0) {
          await this.budget.releaseRemote(decision.buckets, decision.reserved);
          continue;
        }
        await this.noteDispatch(sourceId, keyId, handleId);
        attempts.set(handleId, { reserved: decision.reserved, buckets: decision.buckets, keyId });
        return { handleId, keyId, reserved: decision.reserved, buckets: decision.buckets, windowEndsAt, reservedAt: currentNow };
      }
      return null;
    };
    const onAttemptSettled = (handleId: string): void => {
      cleanupHandleDispatch(handleId);
      attempts.delete(handleId);
    };
    const settleAttempt = async (
      handleId: string,
      outcome: { execution: "none" | "started" | "complete" | "unknown"; calls: number | null },
    ) => {
      cleanupHandleDispatch(handleId);
      if (settledHandles.has(handleId)) return;
      const stored = attempts.get(handleId);
      if (stored === undefined) return;
      settledHandles.add(handleId);
      if (this.remoteClient?.usesLedger() !== true) {
        const pageKnown = outcome.execution === "none" ? outcome.calls : null;
        const plan = quotaSettlementPlan(stored.reserved, pageKnown, outcome);
        if (plan.releaseUnits > 0) await this.budget?.releaseRemote(stored.buckets, plan.releaseUnits);
      }
      attempts.delete(handleId);
    };
    return {
      jobType,
      serverNow,
      ...(disableTransientRetry ? { disableTransientRetry: true } : {}),
      beforeRequest: async (route?: { node?: string; allowedKeyRefs?: readonly string[] | null }) => {
        const requestNow = this.nowOption?.() ?? serverNow;
        initialAttempt = undefined;
        const keyId = await this.prepareRequest(
          entry.source.source_id,
          jobType,
          requestNow,
          [],
          trackLeagueUsage ? entry.league.league_id : undefined,
          (value) => {
            attempts.set(value.handleId, { reserved: value.reserved, buckets: value.buckets, keyId: value.keyId });
            initialAttempt = {
              handleId: value.handleId,
              reserved: value.reserved,
              keyId: value.keyId,
              buckets: value.buckets,
              ...(value.windowEndsAt === undefined ? {} : { windowEndsAt: value.windowEndsAt }),
              ...(value.reservedAt === undefined ? {} : { reservedAt: value.reservedAt }),
            };
          },
          remoteMaxUnits,
          route?.allowedKeyRefs,
        );
        const captured = initialAttempt as InitialAttempt | undefined;
        if (captured !== undefined) {
          return {
            keyId,
            reserved: captured.reserved,
            handleId: captured.handleId,
            buckets: captured.buckets,
            ...(captured.windowEndsAt === undefined ? {} : { windowEndsAt: captured.windowEndsAt }),
            ...(captured.reservedAt === undefined ? {} : { reservedAt: captured.reservedAt }),
          };
        }
        return { keyId, reserved: remoteMaxUnits };
      },
      ...(entry.source.remote === true
        ? {
            reserveAttempt,
            settleAttempt,
            onAttemptSettled,
            ...(this.budget === undefined ? {} : {
              reserveBucketsInTx: (tx: PostgresQueryFn, buckets: readonly unknown[], units: number) =>
                this.budget!.reserveBucketsInTx(tx, buckets as readonly ProviderUsageBucket[], units),
              releaseBucketsInTx: (tx: PostgresQueryFn, buckets: unknown, units: number) =>
                this.budget!.releaseBucketsInTx(tx, Array.isArray(buckets) ? buckets as ProviderUsageBucket[] : [], units),
            }),
            onRemoteResponse: async (observation: {
              keyId: string | null;
              handleId?: string | null;
              status: number;
              success: boolean;
              rateLimit?: { limit?: number | null; remaining: number | null; reset_at: string | null; scope: string | null } | null;
              errorCode?: string | null;
              retryAfterMs?: number | null;
              resetAt?: string | null;
              execution: "none" | "started" | "complete" | "unknown";
              calls: number | null;
            }) => {
              // 冷却按“收到响应”时刻计算；任务开始时间只用于预算窗口。
              const observedAt = this.nowOption?.() ?? new Date();
              const keyId = observation.keyId;
              const handleId = observation.handleId ?? undefined;
              if (observation.success) {
                if (keyId !== null && pool !== undefined) await pool.markSuccess(keyId, observedAt, handleId);
                if (observation.rateLimit !== null && observation.rateLimit !== undefined) {
                  this.budget?.observeRemoteQuotaSnapshot(sourceId, keyId, observation.rateLimit, observedAt);
                }
                return;
              }
              const code = observation.errorCode ?? null;
              if (
                code === null
                || code === "COLLECTOR_BUSY"
                || code === "COLLECTOR_NOT_READY"
                || code === "COLLECTOR_TIMEOUT"
                || code === "INVALID_REQUEST"
                || code === "AUTH_REQUIRED"
                || code === "ACCESS_DENIED"
                || code === "PROTOCOL_CONFLICT"
                || code === "ATTEMPT_CONFLICT"
                || code === "CURSOR_INVALID"
                || code === "PAYLOAD_LIMIT"
                || code === "UNSUPPORTED_CAPABILITY"
                || code === "COLLECTOR_CONFIG_ERROR"
                || code === "N_INVALID_ENVELOPE"
              ) {
                return;
              }
              if (code === "P_RATE_LIMIT") {
                const retryAfterMs = observation.retryAfterMs !== null && observation.retryAfterMs !== undefined
                  ? Math.max(0, observation.retryAfterMs)
                  : null;
                const observationResetAt = observation.resetAt !== null && observation.resetAt !== undefined
                  && Number.isFinite(Date.parse(observation.resetAt))
                  ? new Date(Date.parse(observation.resetAt))
                  : null;
                const rawResetAt = parseResetAtString(observation.rateLimit?.reset_at ?? null);
                const resolvedResetAt = observationResetAt
                  ?? rawResetAt
                  ?? (retryAfterMs !== null ? new Date(observedAt.getTime() + retryAfterMs) : new Date(observedAt.getTime() + 60_000));
                // 已到期按当前可恢复处理。
                const resetAt = resolvedResetAt.getTime() < observedAt.getTime()
                  ? new Date(observedAt.getTime())
                  : resolvedResetAt;
                let persistErr: unknown = null;
                if (keyId !== null && pool !== undefined) {
                  try {
                    await pool.markFailure(keyId, { kind: "rate_limit", resetAt, ...(handleId === undefined ? {} : { handleId }) }, observedAt);
                  } catch (error) {
                    persistErr = error;
                  }
                }
                const scope = observation.rateLimit?.scope ?? null;
                let zeroSourceQuota = false;
                if (sourceId === "bsd") {
                  const raw = observation.rateLimit ?? null;
                  const trackerResetAt = parseResetAtString(raw?.reset_at ?? null);
                  let effectiveRateLimit: { limit: number | null; remaining: number | null; reset_at: string | null; scope: string | null } | null = null;
                  if (raw !== null || retryAfterMs !== null) {
                    const hasExplicitReset = trackerResetAt !== null || retryAfterMs !== null;
                    const effectiveResetAt = trackerResetAt ?? observationResetAt
                      ?? (retryAfterMs !== null ? new Date(observedAt.getTime() + retryAfterMs) : null)
                      ?? new Date(observedAt.getTime() + 60_000);
                    const clampedResetAt = effectiveResetAt.getTime() < observedAt.getTime() ? new Date(observedAt.getTime()) : effectiveResetAt;
                    // 仅 t 时余额保持未知；只有相对时间时补齐等价绝对时间并记录零余额。
                    const onlyRelative = trackerResetAt === null && retryAfterMs !== null;
                    effectiveRateLimit = {
                      limit: raw?.limit ?? null,
                      remaining: raw?.remaining !== undefined && raw?.remaining !== null
                        ? raw.remaining
                        : onlyRelative ? 0 : null,
                      reset_at: clampedResetAt.toISOString(),
                      scope: raw?.scope ?? null,
                    };
                    // R2-01：只有上游明确时间才标记 upstream；缺头补齐的 60 秒为 estimated。
                    this.budget?.observeRemoteQuotaSnapshot(
                      sourceId,
                      keyId,
                      effectiveRateLimit,
                      observedAt,
                      hasExplicitReset ? "upstream" : "estimated",
                    );
                    zeroSourceQuota = effectiveRateLimit.remaining !== null && effectiveRateLimit.remaining <= 0
                      && effectiveRateLimit.reset_at !== null;
                  }
                }
                if (scope === "account" || scope === "source" || zeroSourceQuota) {
                  try {
                    await this.budget?.blockSource(sourceId, resetAt, code, keyId ?? undefined, observedAt, handleId);
                  } catch (error) {
                    if (persistErr === null) persistErr = error;
                  }
                }
                if (persistErr !== null) throw persistErr;
                return;
              }
              if (code === "P_UNAUTHORIZED") {
                if (keyId !== null && pool !== undefined) {
                  await pool.markFailure(keyId, { kind: "unauthorized", ...(handleId === undefined ? {} : { handleId }) }, observedAt);
                }
                return;
              }
              if (code === "P_SERVER_ERROR" || code === "P_TIMEOUT") {
                if (keyId !== null && pool !== undefined) {
                  await pool.markFailure(keyId, { kind: "server_error", ...(handleId === undefined ? {} : { handleId }) }, observedAt);
                }
              }
            },
          }
        : {}),
    };
  }

  private requestPlan(
    leagueId: string,
    jobType: ProviderBudgetJob,
    now: Date,
    unavailableSources: ReadonlyMap<ProviderSourceId, string> = new Map(),
  ) {
    return planRequests(now, [{ league_id: leagueId, job_type: jobType }], {
      unavailable_sources: unavailableSources,
    }, { sources: this.providerConfig.sources })[0] ?? null;
  }

  private async prepareRequest(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    excluded: readonly string[] = [],
    leagueId?: string,
    onRemoteReservation?: (reservation: { handleId: string; keyId: string; reserved: number; buckets: import("./budget.js").ProviderUsageBucket[]; windowEndsAt?: Date; reservedAt?: Date }) => void,
    remoteMaxUnits = 10,
    allowedKeyRefs?: readonly string[] | null,
  ): Promise<string> {
    const pool = this.pools.get(sourceId)!;
    if (pool.isPersistencePaused() || this.isSourcePersistencePaused(sourceId)) {
      throw new ProviderStatePersistenceError("provider source paused due to persistence outage", { sourceId });
    }
    const http = this.httpBySource.get(sourceId);
    const localWindowEnd = this.budget?.remoteWindowEndsAt(sourceId, jobType, now);
    http?.setContext(
      jobType,
      now,
      (retryExcluded) => this.chooseKey(sourceId, jobType, this.nowOption?.() ?? now, retryExcluded, leagueId),
      localWindowEnd,
    );
    if (this.sources.get(sourceId)?.remote === true) {
      const preferred = this.budget
        ? await this.budget.candidateKeys(sourceId, now, excluded)
        : (this.sources.get(sourceId)?.api_keys.map((key) => key.key_id).filter((id) => !excluded.includes(id)) ?? []);
      const eligibleKeys = await this.eligibleCandidateKeys(sourceId, excluded, allowedKeyRefs, pool);
      const eligibleSet = new Set(eligibleKeys);
      const rawCandidates = (await pool.candidates(now, preferred)).filter((id) => !excluded.includes(id));
      const candidates = (allowedKeyRefs == null
        ? rawCandidates
        : rawCandidates.filter((id) => allowedKeyRefs.includes(id))
      ).filter((id) => eligibleSet.has(id));
      for (const keyId of candidates) {
        if (this.budget === undefined) {
          this.activeRequestContext.set(sourceId, { key_id: keyId, now: now.getTime() });
          await this.noteDispatch(sourceId, keyId);
          return keyId;
        }
        const plan = await this.budget.remoteReservationPlan(sourceId, jobType, now, keyId, leagueId, remoteMaxUnits);
        if (plan.units <= 0) continue;
        const windowEndsAt = this.budget.remoteWindowEndsAt(sourceId, jobType, now);
        const handleId = newUuid();
        if (this.remoteClient?.usesLedger() === true) {
          const buckets = this.budget.bucketsForRemote(sourceId, jobType, now, keyId, leagueId);
          await this.noteDispatch(sourceId, keyId, handleId);
          onRemoteReservation?.({ handleId, keyId, reserved: plan.units, buckets, windowEndsAt, reservedAt: now });
          this.activeRequestContext.set(sourceId, { key_id: keyId, now: now.getTime() });
          return keyId;
        }
        const decision = await this.budget.acquireRemote(sourceId, jobType, now, keyId, leagueId, plan.units);
        if (decision.allowed) {
          await this.noteDispatch(sourceId, keyId, handleId);
          onRemoteReservation?.({ handleId, keyId, reserved: decision.reserved, buckets: decision.buckets, windowEndsAt, reservedAt: now });
          this.activeRequestContext.set(sourceId, { key_id: keyId, now: now.getTime() });
          return keyId;
        }
      }
      const failures = await this.collectCandidateFailures(sourceId, jobType, now, eligibleKeys, leagueId, pool);
      const bestFailure = pickEarliestCandidateFailure(failures);
      if (bestFailure !== undefined) throw new ProviderBudgetDeferredError(bestFailure.reason, bestFailure.retryAt);
      throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(now.getTime() + 60_000));
    }
    const preferred = this.budget
      ? await this.budget.candidateKeys(sourceId, now, excluded)
      : (this.source(sourceId)?.api_keys.map((key) => key.key_id).filter((id) => !excluded.includes(id)) ?? []);
    const eligibleKeys = await this.eligibleCandidateKeys(sourceId, excluded, null, pool);
    const eligibleSet = new Set(eligibleKeys);
    const candidates = (await pool.candidates(now, preferred))
      .filter((id) => !excluded.includes(id))
      .filter((id) => eligibleSet.has(id));
    for (const keyId of candidates) {
      const decision = this.budget ? await this.budget.acquire(sourceId, jobType, now, keyId, leagueId) : { allowed: true as const, key_id: keyId, minute_used: 0, daily_used: 0, daily_limit: 0 };
      if (decision.allowed) {
        http?.selectKey(keyId);
        this.activeRequestContext.set(sourceId, { key_id: keyId, now: now.getTime() });
        await this.noteDispatch(sourceId, keyId);
        return keyId;
      }
    }
    const failures = await this.collectCandidateFailures(sourceId, jobType, now, eligibleKeys, leagueId, pool);
    const bestFailure = pickEarliestCandidateFailure(failures);
    if (bestFailure !== undefined) throw new ProviderBudgetDeferredError(bestFailure.reason, bestFailure.retryAt);
    throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(now.getTime() + 60_000));
  }

  /** R7-01：路由允许、未被排除且未禁用/失效的候选 Key（包含仅处于冷却中的 Key）。 */
  private async eligibleCandidateKeys(
    sourceId: ProviderSourceId,
    excluded: readonly string[],
    allowedKeyRefs: readonly string[] | null | undefined,
    pool: KeyPool,
  ): Promise<string[]> {
    const keys = this.source(sourceId)?.api_keys ?? [];
    const allowed = allowedKeyRefs == null ? null : new Set(allowedKeyRefs);
    const eligible: string[] = [];
    for (const key of keys) {
      if (excluded.includes(key.key_id)) continue;
      if (allowed !== null && !allowed.has(key.key_id)) continue;
      if (!(await pool.isKeyUsable(key.key_id))) continue;
      eligible.push(key.key_id);
    }
    return eligible;
  }

  /** R7-01：对所有可参与路由的 Key 收集最晚阻塞条件，供候选间取最早恢复时间。 */
  private async collectCandidateFailures(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    eligibleKeys: readonly string[],
    leagueId: string | undefined,
    pool: KeyPool,
  ): Promise<Array<{ keyId: string; reason: string; retryAt: Date }>> {
    const failures: Array<{ keyId: string; reason: string; retryAt: Date }> = [];
    for (const keyId of eligibleKeys) {
      const keyCooldownUntil = await pool.keyCooldownUntil(keyId, now);
      if (this.budget === undefined) {
        if (keyCooldownUntil !== null) failures.push({ keyId, reason: "provider_cooldown", retryAt: keyCooldownUntil });
        continue;
      }
      const blocking = await this.budget.inspectKeyBlocking(sourceId, jobType, now, keyId, leagueId, keyCooldownUntil);
      if (blocking !== null) failures.push({ keyId, reason: blocking.reason, retryAt: blocking.retry_at });
    }
    return failures;
  }

  private async chooseKey(sourceId: ProviderSourceId, jobType: ProviderBudgetJob, now: Date, excluded: readonly string[], leagueId?: string): Promise<string | null> {
    try {
      return await this.prepareRequest(sourceId, jobType, now, excluded, leagueId);
    } catch {
      return null;
    }
  }

  private async waitForSourceGap(sourceId: ProviderSourceId): Promise<void> {
    const last = this.lastSentAt.get(sourceId);
    if (last !== undefined) {
      const waitMs = this.minimumGapMs - (Date.now() - last);
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    this.lastSentAt.set(sourceId, Date.now());
  }

  private async withRequest<T>(sourceId: ProviderSourceId, jobType: ProviderBudgetJob, now: Date, fn: () => Promise<T>, leagueId?: string): Promise<T> {
    return this.serializeSourceRequest(sourceId, async () => {
      const startedAt = Date.now();
      this.lastResponseMetadata.delete(sourceId);
      try {
        const value = await fn();
        this.lastRequestsByJob.set(this.jobThrottleKey(sourceId, jobType, leagueId), now.getTime());
        if (leagueId) {
          this.pendingLeagueSuccess.set(`${sourceId}|${leagueId}|${jobType}`, {
            sourceId,
            leagueId,
            jobType,
            at: now,
          });
        }
        this.lastRequests.set(sourceId, this.requestInfo(sourceId, 200, Date.now() - startedAt, now));
        this.log?.({ event: "provider_request", source_id: sourceId, ...this.lastRequests.get(sourceId) });
        return value;
      } catch (error) {
        if (isPartialProgressError(error)) {
          this.lastRequests.set(sourceId, this.requestInfo(sourceId, 206, Date.now() - startedAt, now));
          this.log?.({
            event: "provider_request",
            source_id: sourceId,
            ...this.lastRequests.get(sourceId),
            defer_reason: "partial_progress",
            page_no: error.pageNo,
            batch_id: error.batchId,
          });
          throw error;
        }
        if (isBatchExpiredError(error)) {
          this.lastRequests.set(sourceId, this.requestInfo(sourceId, 0, Date.now() - startedAt, now));
          this.log?.({
            event: "provider_request",
            source_id: sourceId,
            ...this.lastRequests.get(sourceId),
            defer_reason: "batch_expired",
            ...(error.batchId === null ? {} : { batch_id: error.batchId }),
          });
          throw error;
        }
        if (isStaleAttemptError(error)) {
          this.lastRequests.set(sourceId, this.requestInfo(sourceId, 0, Date.now() - startedAt, now));
          this.log?.({
            event: "provider_request",
            source_id: sourceId,
            ...this.lastRequests.get(sourceId),
            defer_reason: "stale_attempt",
            ...(error.batchId === null ? {} : { batch_id: error.batchId }),
          });
          throw error;
        }
        if (error instanceof ProviderQuotaExceededError && this.sources.get(sourceId)?.remote !== true) {
          const responseNow = this.nowOption !== undefined
            ? this.nowOption()
            : Math.abs(startedAt - now.getTime()) < 5 * 60_000
              ? new Date()
              : new Date(now.getTime() + Math.max(0, Date.now() - startedAt));
          const resetAt = quotaResetAt(sourceId, responseNow, error);
          const keyId = this.activeRequestContext.get(sourceId)?.key_id;
          if (sourceId === "bsd") {
            const metadata = this.lastResponseMetadata.get(sourceId);
            // R2-03：仅用本次响应余额判断零余额；重置时间一律使用异常携带的 receivedAt 结果。
            const remaining = metadata === undefined ? null : parseProviderQuotaRemaining("bsd", metadata);
            // R3-03：响应体或异常给出明确重置点且本次余额为 0 时，用 upstream 标记替换估算 60s 观测。
            if (remaining !== null && remaining <= 0 && error.resetAt !== null) {
              this.budget?.observeRemoteQuotaSnapshot(sourceId, null, {
                remaining: 0,
                reset_at: error.resetAt.toISOString(),
                scope: "source",
              }, responseNow, "upstream");
            }
            const zeroQuota = remaining !== null && remaining <= 0 && error.resetAt !== null;
            if (zeroQuota || error.providerCode === "taster_exhausted") {
              await this.budget?.blockSource(sourceId, resetAt, error.providerCode, keyId, responseNow);
            }
          } else {
            await this.budget?.blockSource(sourceId, resetAt, error.providerCode, keyId, responseNow);
          }
        }
        const status = providerErrorStatus(error);
        this.lastRequests.set(sourceId, this.requestInfo(sourceId, status, Date.now() - startedAt, now, error instanceof ProviderHttpError ? error.providerCode : undefined));
        this.log?.({ event: "provider_request", source_id: sourceId, ...this.lastRequests.get(sourceId) });
        throw error;
      } finally {
        this.pools.get(sourceId)?.endDispatch();
        this.budget?.endSourceDispatch(sourceId);
      }
    });
  }

  /** 派发时同时记下 key 与 source 的版本，供本次尝试的条件更新使用。 */
  private async noteDispatch(sourceId: ProviderSourceId, keyId: string, handleId?: string): Promise<void> {
    await this.pools.get(sourceId)?.observeDispatch(keyId, handleId);
    await this.budget?.observeSourceDispatch(sourceId, handleId);
  }

  private async serializeSourceRequest<T>(sourceId: ProviderSourceId, run: () => Promise<T>): Promise<T> {
    const previous = this.requestTails.get(sourceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.requestTails.set(sourceId, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.requestTails.get(sourceId) === tail) this.requestTails.delete(sourceId);
    }
  }

  private jobThrottleKey(sourceId: ProviderSourceId, jobType: ProviderBudgetJob, leagueId?: string): string {
    if (sourceId === "5d" || !leagueId) return `${sourceId}:${jobType}`;
    return `${sourceId}:${jobType}:${leagueId}`;
  }

  private unavailableSourcesForSlot(jobType: ProviderBudgetJob, now: Date): Map<ProviderSourceId, string> {
    const unavailable = new Map<ProviderSourceId, string>();
    const tickMap = this.tickUnavailableByJob?.get(jobType);
    if (tickMap) {
      for (const [sourceId, entry] of tickMap) unavailable.set(sourceId, entry.reason);
    }
    const slotMap = this.slotUnavailableByJob.get(`${jobType}:${now.getTime()}`);
    if (slotMap) {
      for (const [sourceId, entry] of slotMap) unavailable.set(sourceId, entry.reason);
    }
    const nowMs = now.getTime();
    for (const [key, entry] of this.crossTickUnavailable) {
      if (entry.untilMs <= nowMs) {
        this.crossTickUnavailable.delete(key);
        continue;
      }
      const separator = key.indexOf(":");
      const keyJob = key.slice(0, separator);
      const sourceId = key.slice(separator + 1) as ProviderSourceId;
      if (keyJob === jobType && !unavailable.has(sourceId)) {
        unavailable.set(sourceId, entry.reason);
      }
    }
    return unavailable;
  }

  private async recordSourceFailureIfUnavailable(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    error: unknown,
  ): Promise<string> {
    if (isPartialProgressError(error)) return "partial_progress";
    if (isBatchExpiredError(error)) return "batch_expired";
    if (isStaleAttemptError(error)) return "stale_attempt";
    const failureOrigin =
      typeof error === "object" && error !== null && "failureOrigin" in error && typeof error.failureOrigin === "string"
        ? error.failureOrigin
        : undefined;
    if (failureOrigin === "persistence") return "persistence";
    const fallbackReason = error instanceof ProviderBudgetDeniedError ? error.reason : "provider_unavailable";
    const hasSpareKey =
      error instanceof ProviderHttpError && (error.status === 401 || error.status === 403)
        ? ((await this.pools.get(sourceId)?.candidates(now))?.length ?? 0) > 0
        : false;
    const isSourceLevelFailure = !(
      error instanceof ProviderDataError ||
      (error instanceof ProviderHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429 &&
        ((error.status !== 401 && error.status !== 403) || hasSpareKey))
    );
    if (isSourceLevelFailure) {
      this.markSourceUnavailable(jobType, now, sourceId, fallbackReason, error);
      this.markCrossTickUnavailable(jobType, now, sourceId, fallbackReason, error);
    }
    return fallbackReason;
  }

  private markCrossTickUnavailable(
    jobType: ProviderBudgetJob,
    now: Date,
    sourceId: ProviderSourceId,
    reason: string,
    error?: unknown,
  ): void {
    // 仅对服务端级故障熔断；4xx/数据格式错误属于上游数据问题，重试意义不同。
    if (!(error instanceof ProviderHttpError) || error.status < 500) return;
    const observedMs = (this.nowOption?.() ?? now).getTime();
    const existingOrigin =
      typeof error === "object" && error !== null && "failureOrigin" in error && typeof error.failureOrigin === "string"
        ? error.failureOrigin
        : undefined;
    this.crossTickUnavailable.set(`${jobType}:${sourceId}`, {
      reason,
      untilMs: Math.max(now.getTime(), observedMs) + ProviderRegistry.CROSS_TICK_UNAVAILABLE_MS,
      status: error.status,
      ...(existingOrigin === undefined ? {} : { failureOrigin: existingOrigin }),
    });
  }

  private markSourceUnavailable(
    jobType: ProviderBudgetJob,
    now: Date,
    sourceId: ProviderSourceId,
    reason: string,
    error?: unknown,
  ): void {
    const entry = error === undefined ? { reason } : { reason, error };
    if (this.tickUnavailableByJob !== null) {
      let tickMap = this.tickUnavailableByJob.get(jobType);
      if (!tickMap) {
        tickMap = new Map();
        this.tickUnavailableByJob.set(jobType, tickMap);
      }
      tickMap.set(sourceId, entry);
    }
    const slotKey = `${jobType}:${now.getTime()}`;
    let slotMap = this.slotUnavailableByJob.get(slotKey);
    if (!slotMap) {
      slotMap = new Map();
      this.slotUnavailableByJob.set(slotKey, slotMap);
    }
    slotMap.set(sourceId, entry);
  }

  private async unavailableSourceError(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
  ): Promise<unknown> {
    const recorded = this.slotUnavailableByJob.get(`${jobType}:${now.getTime()}`)?.get(sourceId)
      ?? this.tickUnavailableByJob?.get(jobType)?.get(sourceId);
    const crossTick = this.crossTickUnavailable.get(`${jobType}:${sourceId}`);
    const poolRecovery = await this.pools.get(sourceId)?.nextRecoveryAt(now) ?? null;
    if (recorded?.error instanceof ProviderBudgetDeferredError) {
      return recorded.error;
    }
    if (recorded?.error instanceof ProviderQuotaExceededError) {
      return new ProviderBudgetDeferredError("provider_cooldown", quotaResetAt(sourceId, now, recorded.error));
    }
    if (poolRecovery !== null) {
      return new ProviderBudgetDeferredError(recorded?.reason ?? "provider_cooldown", poolRecovery);
    }
    if (recorded?.error instanceof ProviderHttpError) {
      const retryAt = crossTick !== undefined && crossTick.untilMs > now.getTime()
        ? new Date(crossTick.untilMs)
        : undefined;
      return Object.assign(
        new ProviderHttpError(recorded.error.status, recorded.error.message, recorded.error.providerCode),
        {
          failureOrigin: "source_cooldown",
          deferReason: "source_cooldown",
          sourceId,
          job: jobType,
          ...(retryAt === undefined ? {} : { retryAt }),
        },
      );
    }
    if (recorded?.error !== undefined) {
      return recorded.error;
    }
    if (crossTick !== undefined && crossTick.untilMs > now.getTime()) {
      return Object.assign(
        new ProviderHttpError(crossTick.status ?? 503, `source ${sourceId} in cooldown`),
        {
          failureOrigin: "source_cooldown",
          deferReason: "source_cooldown",
          sourceId,
          job: jobType,
          retryAt: new Date(crossTick.untilMs),
        },
      );
    }
    return new ProviderBudgetDeniedError(recorded?.reason ?? "provider_unavailable");
  }

  private liveRequestDue(sourceId: ProviderSourceId, now: Date, leagueId?: string): boolean {
    const last = this.lastRequestsByJob.get(this.jobThrottleKey(sourceId, SyncJobType.LiveMatch, leagueId));
    if (last === undefined) return true;
    const intervalMinutes = sourceId === "bsd" || sourceId === "sp"
      ? this.syncProfile === "test" ? 5 : 2
      : sourceId === "5d" ? this.syncProfile === "test" ? 5 : 3
      : this.syncProfile === "test" ? 10 : 5;
    return now.getTime() - last >= intervalMinutes * 60_000;
  }

  private observeProviderResponse(sourceId: ProviderSourceId, keyId: string, metadata: ProviderResponseMetadata): void {
    this.lastResponseMetadata.set(sourceId, metadata);
    this.keyResponseMetadata.set(`${sourceId}:${keyId}`, metadata);
    const now = this.nowOption?.() ?? new Date();
    const parsed = parseProviderQuotaHeaders(sourceId, metadata, now);
    if (parsed.remaining === null && parsed.reset_at === null) return;
    this.budget?.observeRemoteQuota(sourceId, parsed.remaining, parsed.reset_at, now, sourceId === "fd" ? keyId : undefined);
  }

  private requestInfo(sourceId: ProviderSourceId, status: number, durationMs: number, now: Date, providerCode?: string | null): ProviderLastRequest {
    const metadata = this.lastResponseMetadata.get(sourceId);
    const parsed = metadata === undefined ? null : parseProviderQuotaHeaders(sourceId, metadata, now);
    const remaining = parsed?.remaining ?? null;
    const resetAt = parsed?.reset_at ?? null;
    return { status, duration_ms: durationMs, at: now.toISOString(), ...(providerCode ? { provider_code: providerCode } : {}), ...(remaining === null ? {} : { quota_remaining: remaining }), ...(resetAt === null ? {} : { quota_reset_at: resetAt.toISOString() }) };
  }
}

function roleForJob(job: ProviderBudgetJob): keyof SourceLeagueEntry["roles"] {
  if (job === SyncJobType.FutureSchedule || job === SyncJobType.FullScheduleVerify) return "schedule";
  if (job === SyncJobType.NearMatch) return "kickoff";
  if (job === SyncJobType.LiveMatch) return "live";
  return "result";
}

function asBudgetJob(value: SyncJobType | undefined): ProviderBudgetJob {
  return value === SyncJobType.PostFinishVerify || value === SyncJobType.LiveMatch ||
    value === SyncJobType.NearMatch || value === SyncJobType.FullScheduleVerify ||
    value === SyncJobType.ProviderReconcile || value === SyncJobType.StaleRecovery
    ? value
    : SyncJobType.FutureSchedule;
}

function inclusiveRangeDayCount(dateFrom: string, dateTo: string): number {
  const fromMs = Date.parse(`${dateFrom}T00:00:00.000Z`);
  const toMs = Date.parse(`${dateTo}T00:00:00.000Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return 10;
  return Math.max(1, Math.min(50, Math.floor((toMs - fromMs) / 86_400_000) + 1));
}

function pickEarliestCandidateFailure(
  failures: ReadonlyArray<{ keyId: string; reason: string; retryAt: Date }>,
): { keyId: string; reason: string; retryAt: Date } | undefined {
  let best: { keyId: string; reason: string; retryAt: Date } | undefined;
  for (const failure of failures) {
    if (best === undefined) {
      best = failure;
      continue;
    }
    const diff = failure.retryAt.getTime() - best.retryAt.getTime();
    if (
      diff < 0
      || (diff === 0 && (failure.reason < best.reason || (failure.reason === best.reason && failure.keyId < best.keyId)))
    ) {
      best = failure;
    }
  }
  return best;
}

function nextMinute(now: Date): Date {
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(next.getUTCMinutes() + 1);
  return next;
}

function monthStartAfter(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function quotaResetAt(sourceId: ProviderSourceId, now: Date, error: ProviderQuotaExceededError): Date {
  if (sourceId === "sp") {
    const monthReset = monthStartAfter(now);
    return error.resetAt && error.resetAt.getTime() > monthReset.getTime()
      ? error.resetAt
      : monthReset;
  }
  if (error.resetAt) return error.resetAt;
  if (sourceId === "bsd" && error.providerCode === "taster_exhausted") {
    const midnight = new Date(now);
    midnight.setUTCHours(24, 0, 0, 0);
    return midnight;
  }
  if (sourceId === "of") return monthStartAfter(now);
  return new Date(now.getTime() + 60_000);
}

function parseResetAtString(value: string | null | undefined): Date | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export function createProviderRegistry(
  config: ProviderSourcesConfig,
  legacyHttp?: LegacyProviderHttpClient,
  fetchImpl?: typeof fetch,
  remoteClient?: RemoteCollectorClient,
): ProviderRegistry {
  const legacyClient = legacyHttp === undefined ? undefined : new ApiFootballClient(legacyHttp);
  return new ProviderRegistry({
    config,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(legacyClient ? { legacyClient } : {}),
    ...(remoteClient ? { remoteClient } : {}),
  });
}
