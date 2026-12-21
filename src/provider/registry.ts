import { targetProviderSeasonRef, SUPPORTED_LEAGUES } from "../domain/config.js";
import type { ApiFootballFixturesQuery, ApiFootballSeasonFixturesQuery, ApiFootballTeamQuery, ProviderHttpClient as LegacyProviderHttpClient } from "./http.js";
import { ApiFootballClient, ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "./http.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";
import type { ProviderAdapter, ProviderAdapterLeague, ProviderHttpClient, ProviderHttpRequestOptions, ProviderHttpResponse } from "./adapter.js";
import { ApiFootballFallbackAdapter, nextUtcMidnight } from "./api-football-adapter.js";
import { BsdAdapter } from "./bsd-adapter.js";
import { FiveDollarAdapter } from "./fivedollar-adapter.js";
import { FootballDataAdapter } from "./football-data-adapter.js";
import { OpenFootAdapter } from "./openfoot-adapter.js";
import { SportApiAdapter } from "./sportapi-adapter.js";
import type { ProviderSource, ProviderSourceId, ProviderSourcesConfig } from "./sources.js";
import type { ProxyRouter } from "./proxy-router.js";
import type { ProviderResponseMetadata } from "./transport.js";
import { FetchProviderHttpClient, parseResetHeader } from "./transport.js";
import { ProviderBudget, ProviderBudgetDeferredError, ProviderBudgetDeniedError, type ProviderBudgetJob } from "./budget.js";
import {
  PROVIDER_SHORT_CIRCUIT_OPEN,
  PROXY_ALL_DOWN,
  ProviderProxyUnavailableError,
  ProviderShortCircuitOpenError,
  isLocalShortCircuitError,
} from "./operational-errors.js";
import { KeyPool, InMemoryProviderKeyStateStore, type ProviderKeyStateStore } from "./key-pool.js";
import { InMemoryProviderLeagueStateStore, type ProviderLeagueState, type ProviderLeagueStateStore } from "./league-state.js";
import { SyncJobType } from "../domain/enums.js";
import { getProcessLogger } from "../infrastructure/logger.js";
import { planRequests } from "./strategy.js";

export interface ProviderRegistryClient {
  getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getSeasonFixtures(query: ApiFootballSeasonFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getTeams(query: ApiFootballTeamQuery): Promise<readonly ApiFootballTeam[]>;
  getFixturesFromSource(sourceId: ProviderSourceId, query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
  getFixturesByDateFromSource?(
    sourceId: ProviderSourceId,
    date: string,
    serverNow: Date,
    jobType?: ProviderBudgetJob,
  ): Promise<readonly ApiFootballFixture[]>;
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
  /** 可选：进程内 B 端反向代理路由器。仅对 base_url_source === "default" 的源生效。 */
  proxyRouter?: ProxyRouter;
}

class PooledProviderHttpClient implements ProviderHttpClient {
  private selectedKeyId: string;
  private retrySelector: ((excluded: readonly string[]) => Promise<string | null>) | undefined;
  private context: { jobType: ProviderBudgetJob; serverNow: Date } | undefined;

  constructor(
    private readonly source: ProviderSource,
    private readonly clients: Map<string, FetchProviderHttpClient>,
    private readonly pool: KeyPool,
    private readonly log?: (entry: Record<string, unknown>) => void,
    private readonly beforeSend?: () => Promise<void>,
  ) {
    this.selectedKeyId = source.api_keys[0]!.key_id;
  }

  setContext(
    jobType: ProviderBudgetJob,
    serverNow: Date,
    selectRetryKey: (excluded: readonly string[]) => Promise<string | null>,
  ): void {
    this.context = { jobType, serverNow };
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

  async getJsonResponse(
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse> {
    const firstKey = this.selectedKeyId;
    try {
      const response = await this.request(firstKey, path, query, headers, options);
      const now = this.context?.serverNow ?? new Date();
      if (!await this.enforceSpMonthQuota(firstKey, response, now)) {
        await this.pool.markSuccess(firstKey, now);
      }
      return response;
    } catch (error) {
      if (!(error instanceof ProviderDataError)) {
        const failureNow = this.context?.serverNow ?? new Date();
        const status = providerErrorStatus(error);
        const resetAt = error instanceof ProviderQuotaExceededError
          ? quotaResetAt(this.source.source_id, failureNow, error)
          : null;
        const code = error instanceof ProviderQuotaExceededError || error instanceof ProviderHttpError
          ? (error.providerCode ?? (status ? String(status) : null))
          : (status ? String(status) : null);
        await this.pool.markFailure(firstKey, status, code, failureNow, resetAt);
      }
      if (!isRetryable(error) || this.retrySelector === undefined) throw error;
      const secondKey = await this.retrySelector([firstKey]);
      if (secondKey === null) throw error;
      const retryMetaStatus = providerErrorStatus(error);
      this.log?.({ event: "provider_key_failover", source_id: this.source.source_id, from_key_id: firstKey, to_key_id: secondKey, status: retryMetaStatus });
      try {
        // 传输层重试已在首把 Key 上消耗过一次；failover 到第二把 Key 时不再叠加 5 秒重试，
        // 避免多 Key 源把最坏耗时放大到 4 次请求、超掉 45 秒 tick 预算。
        const response = await this.request(secondKey, path, query, headers, {
          ...options,
          disableTransientRetry: true,
        });
        const retryNow = this.context?.serverNow ?? new Date();
        if (!await this.enforceSpMonthQuota(secondKey, response, retryNow)) {
          await this.pool.markSuccess(secondKey, retryNow);
        }
        return response;
      } catch (retryError) {
        if (!(retryError instanceof ProviderDataError)) {
          const retryNow = this.context?.serverNow ?? new Date();
          const retryStatus = providerErrorStatus(retryError);
          const retryResetAt = retryError instanceof ProviderQuotaExceededError
            ? quotaResetAt(this.source.source_id, retryNow, retryError)
            : null;
          const retryCode = retryError instanceof ProviderQuotaExceededError || retryError instanceof ProviderHttpError
            ? (retryError.providerCode ?? (retryStatus ? String(retryStatus) : null))
            : (retryStatus ? String(retryStatus) : null);
          await this.pool.markFailure(secondKey, retryStatus, retryCode, retryNow, retryResetAt);
        }
        throw retryError;
      }
    }
  }

  private async enforceSpMonthQuota(keyId: string, response: ProviderHttpResponse, now: Date): Promise<boolean> {
    if (this.source.source_id !== "sp") return false;
    const raw = response.headers.get("x-ratelimit-month-remaining");
    if (raw === null || !Number.isFinite(Number(raw)) || Number(raw) > 0) return false;
    const header = response.headers.get("x-ratelimit-month-reset");
    const resetAt = parseResetHeader("x-ratelimit-month-reset", header ?? "") ?? monthStartAfter(now);
    await this.pool.markFailure(keyId, 429, "month_remaining_0", now, resetAt);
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
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse> {
    const client = this.clients.get(keyId);
    if (client === undefined) throw new Error("provider key client is not configured");
    await this.beforeSend?.();
    return client.getJsonResponse(path, query, headers, options);
  }
}

function providerErrorStatus(error: unknown): number {
  if (error instanceof ProviderQuotaExceededError) return 429;
  return error instanceof ProviderHttpError ? error.status : 0;
}

function isRetryable(error: unknown): boolean {
  if (isLocalShortCircuitError(error)) return false;
  if (error instanceof ProviderDataError) return false;
  if (error instanceof ProviderQuotaExceededError) return true;
  if (error instanceof ProviderHttpError) {
    return error.status >= 500 || error.status === 401 || error.status === 403;
  }
  return error instanceof Error;
}

function isShortCircuitCountableFailure(error: unknown): boolean {
  if (error instanceof ProviderProxyUnavailableError) return true;
  if (error instanceof ProviderShortCircuitOpenError) return false;
  if (error instanceof ProviderBudgetDeniedError) return false;
  if (error instanceof ProviderQuotaExceededError) return false;
  if (error instanceof ProviderDataError) return false;
  if (error instanceof ProviderHttpError) return false;
  return error instanceof Error;
}

export type SourceCircuitStatus = "closed" | "open" | "half_open";

export interface SourceCircuitState {
  status: SourceCircuitStatus;
  failure_count: number;
  opened_at: number | null;
  open_until: number | null;
  probe_in_flight: boolean;
}

export interface TickSkippedCounters {
  skipped_budget: number;
  skipped_circuit_open: number;
  skipped_proxy_all_down: number;
}

function adapterForSource(
  source: ProviderSource,
  http: ProviderHttpClient,
  log?: (entry: Record<string, unknown>) => void,
  onOpenFootQuota?: (remaining: number, resetAt: Date, now: Date) => void,
  providerLeagueRefs?: ProviderSourcesConfig["league_refs"],
  bsdBaseUrl?: string | (() => string),
): ProviderAdapter {
  switch (source.adapter) {
    case "football_data": return new FootballDataAdapter(http, log);
    case "bsd": return new BsdAdapter(http, log, bsdBaseUrl ?? source.base_url);
    case "fivedollar": return new FiveDollarAdapter(http, providerLeagueRefs);
    case "openfoot": return new OpenFootAdapter(http, onOpenFootQuota);
    case "sportapi": return new SportApiAdapter(http);
    case "api_football": return new ApiFootballFallbackAdapter(http, { ...(log ? { log } : {}) });
  }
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
  private readonly providerConfig: ProviderSourcesConfig;
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;
  private readonly proxyRouter: ProxyRouter | undefined;
  private readonly sourceViaProxy = new Map<ProviderSourceId, boolean>();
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
  private readonly crossTickUnavailable = new Map<string, { reason: string; untilMs: number }>();
  /** 跨 tick 熔断窗口。 */
  private static readonly CROSS_TICK_UNAVAILABLE_MS = 60_000;
  /** 单源短熔断阈值与窗口（连续 3 次网络超时/连接失败/代理不可用开启 60s 短熔断）。 */
  private static readonly SHORT_CIRCUIT_FAILURE_THRESHOLD = 3;
  private static readonly SHORT_CIRCUIT_OPEN_MS = 60_000;
  private readonly sourceCircuits = new Map<ProviderSourceId, SourceCircuitState>();
  private tickSkippedCounters: TickSkippedCounters = {
    skipped_budget: 0,
    skipped_circuit_open: 0,
    skipped_proxy_all_down: 0,
  };
  /** 请求成功只登记候选；批次满足完成条件后由 commitPendingLeagueSuccess 推进业务完成时间。 */
  private readonly pendingLeagueSuccess = new Map<string, {
    sourceId: ProviderSourceId;
    leagueId: string;
    jobType: ProviderBudgetJob;
    at: Date;
  }>();

  constructor(options: ProviderRegistryOptions) {
    this.legacyClient = options.legacyClient;
    this.budget = options.budget;
    this.providerConfig = options.config;
    this.log = options.log;
    this.proxyRouter = options.proxyRouter;
    this.syncProfile = options.config.sync_profile;
    this.minimumGapMs = options.minimumGapMs ?? 3000;
    this.leagueStateStore = options.leagueStateStore ?? new InMemoryProviderLeagueStateStore();
    const keyStateStore = options.keyStateStore ?? new InMemoryProviderKeyStateStore();
    for (const source of options.config.sources) {
      this.sources.set(source.source_id, source);
      const useProxy = Boolean(this.proxyRouter?.isEnabled() && source.base_url_source === "default");
      this.sourceViaProxy.set(source.source_id, useProxy);
      const resolveBaseUrl = useProxy
        ? () => this.proxyRouter!.resolveBaseUrl(source.source_id)
        : source.base_url;
      const pool = new KeyPool(source, keyStateStore, this.log);
      this.pools.set(source.source_id, pool);
      const transports = new Map<string, FetchProviderHttpClient>();
      for (const key of source.api_keys) {
        transports.set(key.key_id, new FetchProviderHttpClient({
          apiKey: key.api_key,
          baseUrl: resolveBaseUrl,
          ...(useProxy ? { resolveDefaultHeaders: () => this.proxyRouter!.proxyHeaders() } : {}),
          authHeaderName: source.auth.header,
          authScheme: source.auth.scheme,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
          onResponse: (metadata) => this.observeProviderResponse(source.source_id, key.key_id, metadata),
          onRetry: (info) => this.log?.({
            event: "provider_transient_retry",
            source_id: source.source_id,
            key_id: key.key_id,
            via_proxy: useProxy,
            proxy_node: useProxy ? (this.proxyRouter?.getActiveNodeId() ?? null) : null,
            ...info,
          }),
          shouldRetry: (error) => {
            if (useProxy && this.proxyRouter?.isAllDown() === true) return false;
            if (isLocalShortCircuitError(error)) return false;
            return true;
          },
        }));
      }
      const http = new PooledProviderHttpClient(source, transports, pool, this.log, () => this.waitForSourceGap(source.source_id));
      this.httpBySource.set(source.source_id, http);
      const adapter = adapterForSource(source, http, this.log, (remaining, resetAt, now) => {
        this.budget?.observeRemoteQuota("of", remaining, resetAt, now);
      }, options.config.league_refs, source.adapter === "bsd" ? resolveBaseUrl : undefined);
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
  }

  forLeague(leagueId: string): ProviderAdapter | null {
    const entry = this.primaryEntry(leagueId, "schedule") ?? this.primaryEntry(leagueId, "live");
    return entry?.adapter ?? null;
  }

  isSourceEnabled(sourceId: ProviderSourceId): boolean {
    return this.sources.has(sourceId);
  }

  isSourceQuotaBlocked(sourceId: ProviderSourceId, now: Date): boolean {
    return this.budget?.isSourceBlocked(sourceId, now) ?? false;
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
    const requestLeague = {
      ...entry.league,
      target_season_id: seasonId,
      season_ref: targetProviderSeasonRef(league, sourceId, seasonId),
    };
    const callOptions = {
      ...this.callOptions(entry, jobType, serverNow),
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
    const requestLeague = {
      ...entry.league,
      target_season_id: seasonId,
      season_ref: targetProviderSeasonRef(league, sourceId, seasonId),
    };
    return this.withRequest(
      sourceId,
      jobType,
      serverNow,
      () => entry.adapter.fetchTeams(requestLeague, this.callOptions(entry, jobType, serverNow)),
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
      remote_remaining: parseNumber(this.keyResponseMetadata.get(`${sourceId}:${key.key_id}`)?.requests_available_minute ?? null),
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
    this.tickSkippedCounters = {
      skipped_budget: 0,
      skipped_circuit_open: 0,
      skipped_proxy_all_down: 0,
    };
  }
  endTickCache(): void {
    this.tickStateCache = null;
    this.tickUnavailableByJob = null;
    this.slotUnavailableByJob.clear();
    this.pendingLeagueSuccess.clear();
  }
  get tickCacheActive(): boolean { return this.tickStateCache !== null; }

  getTickSkippedCounters(): TickSkippedCounters {
    return { ...this.tickSkippedCounters };
  }

  getSourceCircuitState(sourceId: ProviderSourceId): Readonly<SourceCircuitState> {
    const state = this.sourceCircuits.get(sourceId);
    if (state === undefined) {
      return {
        status: "closed",
        failure_count: 0,
        opened_at: null,
        open_until: null,
        probe_in_flight: false,
      };
    }
    return { ...state };
  }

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
    return byKey
      ?? SUPPORTED_LEAGUES.find((row) => row.league_id === key.leagueId)
      ?? SUPPORTED_LEAGUES.find((row) => row.api_football_league_id === key.leagueId);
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
        const target = query.seasonId ?? (/^\d{4}$/.test(query.season) && /^\d{4}_\d{4}$/.test(league.season_id) ? `${query.season}_${Number(query.season) + 1}` : query.season);
        const requestLeague = { ...entry.league, target_season_id: target, season_ref: targetProviderSeasonRef(league, entry.source.source_id, target) };
        return this.withRequest(entry.source.source_id, jobType, now, () => entry.adapter.fetchTeams(requestLeague, this.callOptions(entry, jobType, now)), league.league_id);
      },
      getFixturesFromSource: async (sourceId, query) => {
        const league = this.resolveLeague(query);
        if (!league || !this.source(sourceId)) return [];
        return this.fetchQuery(query, sourceId);
      },
      getFixturesByDateFromSource: async (sourceId, date, serverNow, jobType = SyncJobType.PostFinishVerify) => {
        const adapter = this.adapters.get(sourceId);
        if (!(adapter instanceof ApiFootballFallbackAdapter)) return [];
        const callOptions = {
          jobType,
          serverNow,
          beforeRequest: async () => {
            await this.prepareRequest(sourceId, jobType, serverNow, []);
          },
        };
        return this.withRequest(sourceId, jobType, serverNow, () => adapter.fetchByDate(date, callOptions));
      },
      getFixtureBySourceId: (sourceId, externalId, leagueId, seasonId, serverNow, options) =>
        this.getFixtureBySourceId(sourceId, externalId, leagueId, seasonId, serverNow, options),
      getResultComparisonSources: (leagueId) => (this.sourceLeagues.get(leagueId) ?? []).flatMap((entry) =>
        entry.roles.result === "secondary" || entry.roles.result === "fallback"
          ? [{ sourceId: entry.source.source_id, role: entry.roles.result }] : [])
        .sort((left, right) => Number(left.role === "fallback") - Number(right.role === "fallback") ||
          Number(right.sourceId === "5d") - Number(left.sourceId === "5d") ||
          Number(right.sourceId === "sp") - Number(left.sourceId === "sp")),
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
    const callOptions = this.callOptions(selected, jobType, now, trackLeagueInBudget, disableTransientRetry);
    const target = query.seasonId ?? (/^\d{4}$/.test(query.season) && /^\d{4}_\d{4}$/.test(league.season_id)
      ? `${query.season}_${Number(query.season) + 1}` : query.season);
    const requestLeague = { ...selected.league, target_season_id: target, season_ref: targetProviderSeasonRef(league, selected.source.source_id, target) };
    const fetch = async (): Promise<readonly ApiFootballFixture[]> => {
      if (season || !("dateFrom" in query) || query.dateFrom === undefined || query.dateTo === undefined) {
        return selected.adapter.fetchSeasonFixtures(requestLeague, callOptions);
      }
      return selected.adapter.fetchFixturesByDateRange(requestLeague, query.dateFrom, query.dateTo, callOptions);
    };
    try {
      let primaryFixtures: readonly ApiFootballFixture[];
      if (jobType === SyncJobType.LiveMatch && selected.source.source_id === "5d") {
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
          season_ref: selected.league.season_ref,
          job_type: jobType,
          hint: "检查联赛赛季参数是否已过期",
        });
      }
      return primaryFixtures;
    } catch (error) {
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
      const fallbackReason = error instanceof ProviderBudgetDeniedError ? error.reason : "provider_unavailable";
      const hasSpareKey =
        error instanceof ProviderHttpError && (error.status === 401 || error.status === 403)
          ? ((await this.pools.get(selected.source.source_id)?.candidates(now))?.length ?? 0) > 0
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
        this.markSourceUnavailable(jobType, now, selected.source.source_id, fallbackReason, error);
        this.markCrossTickUnavailable(jobType, now, selected.source.source_id, fallbackReason, error);
      }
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
        const fallbackOptions = this.callOptions(fallback, jobType, now, true, disableTransientRetry);
        const fallbackLeague = {
          ...fallback.league,
          target_season_id: target,
          season_ref: targetProviderSeasonRef(league, fallback.source.source_id, target),
        };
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
              season_ref: fallback.league.season_ref,
              job_type: jobType,
              hint: "检查联赛赛季参数是否已过期",
            });
          }
          return fallbackFixtures;
        } catch (fallbackError) {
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
  ) {
    return {
      jobType,
      serverNow,
      ...(disableTransientRetry ? { disableTransientRetry: true } : {}),
      beforeRequest: async () => {
        await this.prepareRequest(
          entry.source.source_id,
          jobType,
          serverNow,
          [],
          trackLeagueUsage ? entry.league.league_id : undefined,
        );
      },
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
  ): Promise<string> {
    const pool = this.pools.get(sourceId)!;
    const http = this.httpBySource.get(sourceId)!;
    http.setContext(jobType, now, (retryExcluded) => this.chooseKey(sourceId, jobType, now, retryExcluded, leagueId));
    const preferred = this.budget
      ? await this.budget.candidateKeys(sourceId, now, excluded)
      : (this.source(sourceId)?.api_keys.map((key) => key.key_id).filter((id) => !excluded.includes(id)) ?? []);
    const candidates = (await pool.candidates(now, preferred)).filter((id) => !excluded.includes(id));
    if (candidates.length === 0) {
      const recoveryAt = await pool.nextRecoveryAt(now);
      if (recoveryAt !== null) throw new ProviderBudgetDeferredError("provider_cooldown", recoveryAt);
      throw new ProviderBudgetDeniedError("provider_cooldown");
    }
    let lastReason = "provider_cooldown";
    let lastRetryAt: Date | undefined;
    for (const keyId of candidates) {
      const decision = this.budget ? await this.budget.acquire(sourceId, jobType, now, keyId, leagueId) : { allowed: true as const, key_id: keyId, minute_used: 0, daily_used: 0, daily_limit: 0 };
      if (decision.allowed) {
        http.selectKey(keyId);
        this.activeRequestContext.set(sourceId, { key_id: keyId, now: now.getTime() });
        return keyId;
      }
      lastReason = decision.reason;
      lastRetryAt = decision.retry_at;
    }
    if (lastRetryAt !== undefined) throw new ProviderBudgetDeferredError(lastReason, lastRetryAt);
    throw new ProviderBudgetDeniedError(lastReason);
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

  private getOrCreateCircuit(sourceId: ProviderSourceId): SourceCircuitState {
    let state = this.sourceCircuits.get(sourceId);
    if (state === undefined) {
      state = {
        status: "closed",
        failure_count: 0,
        opened_at: null,
        open_until: null,
        probe_in_flight: false,
      };
      this.sourceCircuits.set(sourceId, state);
    }
    return state;
  }

  private async withRequest<T>(sourceId: ProviderSourceId, jobType: ProviderBudgetJob, now: Date, fn: () => Promise<T>, leagueId?: string): Promise<T> {
    const viaProxy = this.sourceViaProxy.get(sourceId) === true;
    if (viaProxy && this.proxyRouter?.isAllDown() === true) {
      const error = new ProviderProxyUnavailableError(sourceId, this.proxyRouter.getAllDownSince());
      this.tickSkippedCounters.skipped_proxy_all_down += 1;
      this.markSourceUnavailable(jobType, now, sourceId, PROXY_ALL_DOWN, error);
      throw error;
    }

    const nowMs = now.getTime();
    const circuit = this.getOrCreateCircuit(sourceId);
    let enteredAsHalfOpenProbe = false;
    if (circuit.status === "open") {
      if (circuit.open_until !== null && nowMs < circuit.open_until) {
        const error = new ProviderShortCircuitOpenError(sourceId, new Date(circuit.open_until));
        this.tickSkippedCounters.skipped_circuit_open += 1;
        this.markSourceUnavailable(jobType, now, sourceId, PROVIDER_SHORT_CIRCUIT_OPEN, error);
        throw error;
      }
      circuit.status = "half_open";
      circuit.probe_in_flight = true;
      enteredAsHalfOpenProbe = true;
    } else if (circuit.status === "half_open") {
      if (circuit.probe_in_flight) {
        const openUntil = new Date(circuit.open_until ?? nowMs + ProviderRegistry.SHORT_CIRCUIT_OPEN_MS);
        const error = new ProviderShortCircuitOpenError(sourceId, openUntil);
        this.tickSkippedCounters.skipped_circuit_open += 1;
        this.markSourceUnavailable(jobType, now, sourceId, PROVIDER_SHORT_CIRCUIT_OPEN, error);
        throw error;
      }
      circuit.probe_in_flight = true;
      enteredAsHalfOpenProbe = true;
    }

    try {
      return await this.serializeSourceRequest(sourceId, async () => {
        // 排队等待期间代理可能变为全挂，再次检查避免发出注定超时的请求。
        if (viaProxy && this.proxyRouter?.isAllDown() === true) {
          const error = new ProviderProxyUnavailableError(sourceId, this.proxyRouter.getAllDownSince());
          this.tickSkippedCounters.skipped_proxy_all_down += 1;
          this.markSourceUnavailable(jobType, now, sourceId, PROXY_ALL_DOWN, error);
          throw error;
        }
        const startedAt = Date.now();
        this.lastResponseMetadata.delete(sourceId);
        try {
          const value = await fn();
          circuit.status = "closed";
          circuit.failure_count = 0;
          circuit.opened_at = null;
          circuit.open_until = null;
          circuit.probe_in_flight = false;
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
          this.log?.({
            event: "provider_request",
            source_id: sourceId,
            via_proxy: viaProxy,
            proxy_node: viaProxy ? (this.proxyRouter?.getActiveNodeId() ?? null) : null,
            ...this.lastRequests.get(sourceId),
          });
          return value;
        } catch (error) {
          if (isShortCircuitCountableFailure(error)) {
            circuit.failure_count += 1;
            if (enteredAsHalfOpenProbe || circuit.failure_count >= ProviderRegistry.SHORT_CIRCUIT_FAILURE_THRESHOLD) {
              circuit.status = "open";
              circuit.opened_at = nowMs;
              circuit.open_until = nowMs + ProviderRegistry.SHORT_CIRCUIT_OPEN_MS;
              circuit.probe_in_flight = false;
            }
          } else if (enteredAsHalfOpenProbe) {
            circuit.probe_in_flight = false;
            if (!(error instanceof ProviderBudgetDeniedError)) {
              circuit.status = "closed";
              circuit.failure_count = 0;
              circuit.opened_at = null;
              circuit.open_until = null;
            }
          }
          if (error instanceof ProviderQuotaExceededError) {
            const resetAt = quotaResetAt(sourceId, now, error);
            const keyId = this.activeRequestContext.get(sourceId)?.key_id;
            this.budget?.pauseSource(sourceId, resetAt, error.providerCode, keyId);
          }
          if (error instanceof ProviderBudgetDeniedError) {
            this.tickSkippedCounters.skipped_budget += 1;
          }
          // 本地预算拒绝或熔断短路未发出远端 HTTP，不再打印伪 provider_request 日志。
          if (!isLocalShortCircuitError(error)) {
            const status = providerErrorStatus(error);
            this.lastRequests.set(sourceId, this.requestInfo(sourceId, status, Date.now() - startedAt, now, error instanceof ProviderHttpError ? error.providerCode : undefined));
            this.log?.({
              event: "provider_request",
              source_id: sourceId,
              via_proxy: viaProxy,
              proxy_node: viaProxy ? (this.proxyRouter?.getActiveNodeId() ?? null) : null,
              ...this.lastRequests.get(sourceId),
            });
          }
          throw error;
        }
      });
    } finally {
      if (enteredAsHalfOpenProbe && circuit.probe_in_flight) {
        circuit.probe_in_flight = false;
      }
    }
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

  private markCrossTickUnavailable(
    jobType: ProviderBudgetJob,
    now: Date,
    sourceId: ProviderSourceId,
    reason: string,
    error?: unknown,
  ): void {
    // 仅对服务端级故障熔断；4xx/数据格式错误属于上游数据问题，重试意义不同。
    if (!(error instanceof ProviderHttpError) || error.status < 500) return;
    this.crossTickUnavailable.set(`${jobType}:${sourceId}`, {
      reason,
      untilMs: now.getTime() + ProviderRegistry.CROSS_TICK_UNAVAILABLE_MS,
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
    if (recorded?.error instanceof ProviderProxyUnavailableError) {
      this.tickSkippedCounters.skipped_proxy_all_down += 1;
      return recorded.error;
    }
    if (recorded?.error instanceof ProviderShortCircuitOpenError) {
      this.tickSkippedCounters.skipped_circuit_open += 1;
      return recorded.error;
    }
    const poolRecovery = await this.pools.get(sourceId)?.nextRecoveryAt(now) ?? null;
    if (recorded?.error instanceof ProviderBudgetDeferredError) {
      this.tickSkippedCounters.skipped_budget += 1;
      return recorded.error;
    }
    if (recorded?.error instanceof ProviderQuotaExceededError) {
      return new ProviderBudgetDeferredError("provider_cooldown", quotaResetAt(sourceId, now, recorded.error));
    }
    if (poolRecovery !== null) {
      return new ProviderBudgetDeferredError(recorded?.reason ?? "provider_cooldown", poolRecovery);
    }
    if (recorded?.error !== undefined) {
      if (recorded.error instanceof ProviderBudgetDeniedError) {
        this.tickSkippedCounters.skipped_budget += 1;
      }
      return recorded.error;
    }
    this.tickSkippedCounters.skipped_budget += 1;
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
    const logger = getProcessLogger();
    if (logger.isDebugEnabled()) {
      const viaProxy = this.sourceViaProxy.get(sourceId) === true;
      logger.debug({
        event: "provider_http_debug",
        provider: sourceId,
        method: metadata.method ?? "GET",
        url: metadata.url ?? null,
        status: metadata.status,
        duration_ms: metadata.duration_ms ?? null,
        proxy_node: viaProxy ? (this.proxyRouter?.getActiveNodeId() ?? null) : null,
      });
    }
    const active = this.activeRequestContext.get(sourceId);
    const now = new Date(active?.now ?? Date.now());
    const remaining = sourceId === "fd"
      ? parseNumber(metadata.requests_available_minute)
      : sourceId === "bsd"
        ? parseParameter(metadata.rate_limit, "r")
        : sourceId === "af"
          ? parseNumber(metadata.rate_limit_requests_remaining ?? null)
          : parseNumber(metadata.rate_limit_remaining);
    if (remaining === null) return;
    const resetAt = sourceId === "fd"
      ? secondsFromNow(metadata.request_counter_reset, now)
      : sourceId === "bsd"
        ? secondsFromNow(parseParameter(metadata.rate_limit, "t")?.toString() ?? null, now)
        : sourceId === "af"
          ? nextUtcMidnight(now)
          : sourceId === "5d" || sourceId === "of" || sourceId === "sp"
            ? parseReset(metadata.rate_limit_reset, now)
            : null;
    this.budget?.observeRemoteQuota(
      sourceId,
      remaining,
      resetAt,
      now,
      sourceId === "fd" || sourceId === "af" ? keyId : undefined,
    );
  }

  private requestInfo(sourceId: ProviderSourceId, status: number, durationMs: number, now: Date, providerCode?: string | null): ProviderLastRequest {
    const metadata = this.lastResponseMetadata.get(sourceId);
    const remaining = metadata === undefined ? null : sourceId === "fd"
      ? parseNumber(metadata.requests_available_minute)
      : sourceId === "bsd"
        ? parseParameter(metadata.rate_limit, "r")
        : sourceId === "af"
          ? parseNumber(metadata.rate_limit_requests_remaining ?? null)
          : parseNumber(metadata.rate_limit_remaining);
    const resetAt = metadata === undefined ? null : sourceId === "fd"
      ? secondsFromNow(metadata.request_counter_reset, now)
      : sourceId === "bsd"
        ? secondsFromNow(parseParameter(metadata.rate_limit, "t")?.toString() ?? null, now)
        : sourceId === "af"
          ? nextUtcMidnight(now)
          : parseReset(metadata.rate_limit_reset, now);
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

function parseNumber(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseParameter(value: string | null, name: string): number | null {
  if (value === null) return null;
  return parseNumber(new RegExp(`(?:^|[;,\\s])${name}\\s*=\\s*([0-9]+)`, "i").exec(value)?.[1] ?? null);
}

function secondsFromNow(value: string | null, now: Date): Date | null {
  const seconds = parseNumber(value);
  return seconds === null ? null : new Date(now.getTime() + seconds * 1000);
}

function parseReset(value: string | null, now: Date): Date | null {
  if (!value) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return parsed > 1_000_000_000_000 ? new Date(parsed) : parsed > 1_000_000_000 ? new Date(parsed * 1000) : new Date(now.getTime() + parsed * 1000);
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
  if (sourceId === "af") return error.resetAt ?? nextUtcMidnight(now);
  if (sourceId === "of") return monthStartAfter(now);
  return nextMinute(now);
}

export function createProviderRegistry(
  config: ProviderSourcesConfig,
  legacyHttp?: LegacyProviderHttpClient,
  fetchImpl?: typeof fetch,
): ProviderRegistry {
  const legacyClient = legacyHttp === undefined ? undefined : new ApiFootballClient(legacyHttp);
  return new ProviderRegistry({ config, ...(fetchImpl ? { fetchImpl } : {}), ...(legacyClient ? { legacyClient } : {}) });
}
