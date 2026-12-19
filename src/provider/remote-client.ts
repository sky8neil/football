/**
 * 国内 A 的远程采集客户端与 RemoteAdapter。
 *
 * A 不读取任何数据源真实密钥，只把任务信封发送给 B/C 采集节点。
 * 只接受结构验证通过、身份与编号一致、complete=true 的 HTTP 200 结果。
 */
import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { newUuid } from "../domain/ids.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import type { ProviderAdapter, ProviderAdapterCallOptions, ProviderAdapterLeague, RemoteAttemptReservation, RemoteResponseObservation } from "./adapter.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";
import { ProviderBatchExpiredError, ProviderDataError, ProviderHttpError, ProviderPartialProgressError, ProviderQuotaExceededError, ProviderStaleAttemptError } from "./http.js";
import { ProviderBudgetDeferredError, ProviderQuotaConflictError } from "./budget.js";
import {
  ALLOWED_REMOTE_ERROR_BY_STATUS,
  COLLECTOR_MAX_RESPONSE_BYTES,
  COLLECTOR_PROTOCOL_VERSION,
  isFinalCollectorResult,
  isPartialCollectorResult,
  sanitizeCollectorIssuePaths,
  validateCollectorEnvelope,
  validateCollectorQuery,
  validateCollectorRequest,
  validateCollectorResponse,
  type CollectorJob,
  type CollectorNode,
  type CollectorProvider,
  type CollectorQuery,
  type CollectorRateLimit,
  type CollectorRequest,
  type CollectorResponse,
} from "../shared/collector-contract.js";
import { fetchWikidataChampion, type WikidataChampionResult } from "./wikidata-champion-client.js";

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableJsonStringify(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(record[k])}`).join(",")}}`;
}

function pageRowsDigest(rows: readonly unknown[]): string {
  return createHash("sha256").update(stableJsonStringify(rows)).digest("hex");
}
import { SyncJobType } from "../domain/enums.js";
import { SUPPORTED_LEAGUES, activeLeagueSeason, findSupportedLeagueById } from "../domain/config.js";
import type { ProviderSourceId } from "./sources.js";
import {
  activeCollectorContext,
  attachCollectorReceiptToArray,
  computeNormalizedDigest,
  extractFixtureManifestTargets,
  isPureQueryJob,
  normalizeConsumptionManifestItems,
  recordEmptyCollectorReceipt,
  type CollectorFinishOutcome,
  type CollectorLedger,
  type CollectorSyncContext,
  type CollectorTaskHandle,
  type DuePollGroupTarget,
} from "./collector-ledger.js";
import { canReassignUnknown } from "../ops/route.js";
import { OPS_CONFIG_DEFAULTS, type OpsConfig } from "../ops/config-defaults.js";
import type { OpsConfigSnapshot, RouteDispatchSink, RouteSelectionResult } from "../ops/route-selector.js";

const RECONCILE_TX_TIMEOUT_MS = 3_000;

export interface RemoteNodeEndpoint {
  node: CollectorNode;
  baseUrl: string;
  token: string;
}

export interface SelectNodeOptions {
  excludeNodes?: CollectorNode[];
  taskRemainingMs?: number;
  /** 本次若领到试用/慢速/C验证/普通选路，写入真实 token 与 trialId。 */
  dispatch?: RouteDispatchSink;
  /** 配置版本冲突重选时强制旁路 15 秒缓存读取最新有效配置。 */
  forceConfigRefresh?: boolean;
}

export type SelectNodeFn = (
  provider?: string,
  job?: string,
  options?: SelectNodeOptions,
) => Promise<CollectorNode | null> | CollectorNode | null;

export type SelectRouteFn = (
  provider?: string,
  job?: string,
  options?: SelectNodeOptions,
) => Promise<RouteSelectionResult | null> | RouteSelectionResult | null;

export interface RemoteCollectorClientOptions {
  nodes: readonly RemoteNodeEndpoint[];
  fetchImpl?: typeof fetch;
  /** 返回当前应使用的节点；默认按 B 优先。 */
  selectNode?: SelectNodeFn;
  /** 优先使用完整选路器（返回 node + allowed_key_refs + route_epoch + config_version + token）。 */
  selectRoute?: SelectRouteFn;
  /** 测试时钟。 */
  now?: () => Date;
  defaultBudgetMs?: number;
  connectTimeoutMs?: number;
  ledger?: CollectorLedger;
  configVersionProvider?: () => Promise<number> | number;
  configSnapshotProvider?: (force?: boolean) => Promise<OpsConfigSnapshot> | OpsConfigSnapshot;
  reserveExtraAttempt?: () => Promise<boolean> | boolean;
  /** 来源到默认 key_ref 的映射，用于 search 等不经过 Registry 的调用。 */
  keyRefs?: Partial<Record<CollectorProvider, string | null>>;
  /** 采集结束（成功或失败）后释放选中节点的 slow/trial/selection 槽位。 */
  onDispatchSettled?: (node: CollectorNode, tokenOrTrialId?: string | null, outcome?: DispatchOutcome) => Promise<void> | void;
  /** 当前联赛/源映射版本摘要，写入 collector_result 供重放校验。 */
  mappingVersion?: string | (() => string);
  log?: (entry: Record<string, unknown>) => void;
}

export type DispatchOutcome = "success" | "failure" | "not_executed";

export interface RemoteCollectCallOptions {
  initialAttempt?: RemoteAttemptReservation;
  reserveAttempt?: (units: number, allowedKeyRefs?: readonly string[] | null, at?: Date) => Promise<RemoteAttemptReservation | null> | RemoteAttemptReservation | null;
  settleAttempt?: (handleId: string, outcome: { execution: "none" | "started" | "complete" | "unknown"; calls: number | null }) => Promise<void> | void;
  onAttemptSettled?: (handleId: string) => void;
  onRemoteResponse?: (observation: RemoteResponseObservation) => Promise<void> | void;
  reserveExtraAttempt?: () => Promise<boolean>;
  /** 任务被接受的时刻。selectNode / 等待 / 预留 / 206 之后不得重算。 */
  startedAtMs?: number;
  /** 已写死的截止时刻。 */
  deadlineMs?: number;
  /** resolveNode 本次领到的试用租约。没有试用时为 null，不得省略后改传别的任务的租约。 */
  trialId?: string | null;
  /** 选路返回的唯一领取令牌。 */
  dispatchToken?: string | null;
  /** 选路约束的可用 key_ref 集合。 */
  allowedKeyRefs?: readonly string[] | null;
  routeEpoch?: number | null;
  expectedConfigVersion?: number | null;
  /** 任务开始时绑定的不可变配置快照。 */
  configSnapshot?: OpsConfigSnapshot;
  /** 与 recordStart 同一 PG 事务预留窗口。 */
  reserveBucketsInTx?: (txQuery: PostgresQueryFn, buckets: readonly unknown[], units: number) => Promise<boolean>;
  /** 与 settle / recover 同一 PG 事务释放窗口。 */
  releaseBucketsInTx?: (txQuery: PostgresQueryFn, buckets: unknown, units: number) => Promise<void>;
  /** 业务消费上下文，写入 collector_result 供重放与清单消费。 */
  consumer?: "due_match_poll" | "fixture_sync" | "query";
  jobType?: string | null;
  seasonId?: string | null;
  syncContext?: CollectorSyncContext | null;
  mappingVersion?: string | null;
  matchVersion?: number | null;
  duePollBatchId?: string | null;
  duePollRole?: "primary" | "fallback" | null;
  duePollTargets?: readonly DuePollGroupTarget[] | null;
  duePollAwaitFallback?: boolean;
  duePollDeadlineAt?: string | null;
  duePollFallbackSourceId?: string | null;
  duePollFallbackSourcePriority?: number | null;
  duePollNextFallbackSources?: readonly string[] | null;
}

export interface RemotePostOptions {
  path: string;
  request: CollectorRequest;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  node?: CollectorNode;
}

export interface RemotePostResult {
  status: number;
  response: CollectorResponse | null;
  raw: unknown;
}

function validateBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new ProviderDataError("collector base URL must use https");
  }
  return raw.replace(/\/$/, "");
}

function parseCollectorResetAt(value: string | null | undefined): Date | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** MR-01：接收端只解析一次恢复时间，绝对时间优先，其次相对等待，最后默认 60 秒；已到期按当前可恢复。 */
function resolveRemoteRateLimitResetAt(
  rateLimit: CollectorRateLimit | null | undefined,
  retryAfterMs: number | null | undefined,
  receivedAt: Date,
): Date {
  let recoveryAt: Date;
  const absolute = parseCollectorResetAt(rateLimit?.reset_at);
  if (absolute !== null) {
    recoveryAt = absolute;
  } else if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
    recoveryAt = new Date(receivedAt.getTime() + Math.max(0, retryAfterMs));
  } else {
    recoveryAt = new Date(receivedAt.getTime() + 60_000);
  }
  return recoveryAt.getTime() < receivedAt.getTime() ? new Date(receivedAt.getTime()) : recoveryAt;
}

function defaultMappingVersion(): string {
  const signature = SUPPORTED_LEAGUES
    .map((league) => `${league.league_id}:${league.api_football_league_id}`)
    .sort()
    .join("|");
  return createHash("sha256")
    .update(`p${COLLECTOR_PROTOCOL_VERSION}|${signature}`)
    .digest("hex")
    .slice(0, 16);
}

function defaultJobTypeForJob(job: CollectorJob): string | null {
  switch (job) {
    case "live": return SyncJobType.LiveMatch;
    case "verify": return SyncJobType.PostFinishVerify;
    case "fixtures": return SyncJobType.FutureSchedule;
    default: return null;
  }
}

function inferSeasonIdFromQuery(query: CollectorQuery, at: Date): string | null {
  if (query !== null && typeof query === "object") {
    const q = query as {
      season_id?: unknown;
      league?: { league_id?: unknown; season_ref?: unknown };
    };
    if (typeof q.season_id === "string" && q.season_id.trim().length > 0) return q.season_id.trim();
    const leagueId = typeof q.league?.league_id === "string" ? q.league.league_id.trim() : null;
    const seasonRef = typeof q.league?.season_ref === "string" ? q.league.season_ref.trim() : null;
    if (leagueId !== null && leagueId.length > 0) {
      const league = findSupportedLeagueById(leagueId);
      if (league !== undefined) {
        if (seasonRef !== null && /^\d{4}$/.test(seasonRef)) {
          return /^\d{4}_\d{4}$/.test(league.season_id)
            ? `${seasonRef}_${Number(seasonRef) + 1}`
            : seasonRef;
        }
        if (seasonRef !== null && seasonRef.length > 0) {
          const active = activeLeagueSeason(league, at);
          if (active.season_id === seasonRef || active.season_id.startsWith(`${seasonRef}_`)) {
            return active.season_id;
          }
          return seasonRef;
        }
        return activeLeagueSeason(league, at).season_id;
      }
      return seasonRef && seasonRef.length > 0 ? seasonRef : null;
    }
  }
  return null;
}

function buildLeagueCollectorQuery(
  provider: CollectorProvider,
  league: ProviderAdapterLeague,
  extras: {
    mode?: "season" | "range";
    from?: string | undefined;
    to?: string | undefined;
    event_id?: string | undefined;
    type?: "team";
    name?: string | undefined;
  } = {},
): CollectorQuery {
  const explicitTarget = typeof league.target_season_id === "string" && league.target_season_id.trim().length > 0
    ? league.target_season_id.trim()
    : null;
  let seasonId = explicitTarget;
  if (provider === "bsd" && seasonId === null) {
    const ref = league.season_ref.trim();
    const cfg = findSupportedLeagueById(league.league_id);
    if (cfg !== undefined && /^\d{4}$/.test(ref)) {
      seasonId = /^\d{4}_\d{4}$/.test(cfg.season_id) ? `${ref}_${Number(ref) + 1}` : ref;
    }
  }
  return {
    league: {
      league_id: league.league_id,
      source_league_ref: league.source_league_ref,
      season_ref: league.season_ref,
    },
    ...(provider === "bsd" && seasonId !== null ? { season_id: seasonId } : {}),
    ...(extras.mode === undefined ? {} : { mode: extras.mode }),
    ...(extras.from === undefined ? {} : { from: extras.from }),
    ...(extras.to === undefined ? {} : { to: extras.to }),
    ...(extras.event_id === undefined ? {} : { event_id: extras.event_id }),
    ...(extras.type === undefined ? {} : { type: extras.type }),
    ...(extras.name === undefined ? {} : { name: extras.name }),
  };
}

function logAndThrowInvalidCollectorQuery(
  log: ((entry: Record<string, unknown>) => void) | undefined,
  provider: CollectorProvider,
  job: CollectorJob,
  query: CollectorQuery,
  issuePaths: readonly string[],
  ids?: { request_id?: string; attempt_id?: string },
): never {
  const invalidFields = sanitizeCollectorIssuePaths(issuePaths);
  const leagueId = query.league?.league_id ?? query.league_id ?? null;
  const seasonId = query.season_id ?? null;
  log?.({
    level: "warn",
    event: "collector_query_rejected",
    source_id: provider,
    job,
    ...(leagueId === null ? {} : { league_id: leagueId }),
    ...(seasonId === null ? {} : { season_id: seasonId }),
    invalid_fields: invalidFields,
    ...(ids?.request_id === undefined ? {} : { request_id: ids.request_id }),
    ...(ids?.attempt_id === undefined ? {} : { attempt_id: ids.attempt_id }),
  });
  throw new ProviderDataError(`INVALID_COLLECTOR_QUERY fields=${invalidFields}`);
}

interface DispatchSelection {
  node: CollectorNode;
  token: string | null;
  actuallyDispatched: boolean;
  settled: boolean;
}

class ReselectRollbackSignal extends Error {
  constructor(readonly reason: string) {
    super(`reselect required: ${reason}`);
    this.name = "ReselectRollbackSignal";
  }
}

export class RemoteCollectorClient {
  private readonly nodes: Map<CollectorNode, RemoteNodeEndpoint>;
  private readonly fetchImpl: typeof fetch;
  private readonly customFetchProvided: boolean;
  private readonly selectNode: SelectNodeFn;
  private readonly selectRouteFn: SelectRouteFn | undefined;
  private readonly now: () => Date;
  private readonly hasCustomNow: boolean;
  private readonly defaultBudgetMs: number | undefined;
  private readonly explicitConnectTimeoutMs: number | undefined;
  private readonly ledger: CollectorLedger | undefined;
  private readonly configVersionProvider: (() => Promise<number> | number) | undefined;
  private readonly configSnapshotProvider: ((force?: boolean) => Promise<OpsConfigSnapshot> | OpsConfigSnapshot) | undefined;
  private readonly reserveExtraAttempt: (() => Promise<boolean> | boolean) | undefined;
  private readonly keyRefs: Partial<Record<CollectorProvider, string | null>>;
  private readonly onDispatchSettled: ((node: CollectorNode, tokenOrTrialId?: string | null, outcome?: DispatchOutcome) => Promise<void> | void) | undefined;
  private readonly mappingVersionProvider: () => string;
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;
  private inFlightTasks = 0;
  private readonly concurrencyWaiters: Array<() => void> = [];

  constructor(options: RemoteCollectorClientOptions) {
    this.nodes = new Map();
    for (const endpoint of options.nodes) {
      if (!endpoint.token) throw new ProviderDataError(`collector token missing for node ${endpoint.node}`);
      this.nodes.set(endpoint.node, { ...endpoint, baseUrl: validateBaseUrl(endpoint.baseUrl) });
    }
    if (this.nodes.size === 0) throw new ProviderDataError("no collector nodes configured");
    this.customFetchProvided = options.fetchImpl !== undefined && options.fetchImpl !== fetch;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.selectRouteFn = options.selectRoute;
    this.selectNode = options.selectNode ?? (options.selectRoute !== undefined
      ? async (provider, job, selectOptions) => {
          const res = await options.selectRoute!(provider, job, selectOptions);
          if (res === null) return null;
          if (selectOptions?.dispatch !== undefined) {
            selectOptions.dispatch.token = res.token;
            selectOptions.dispatch.trialId = res.trial_id ?? selectOptions.dispatch.trialId ?? res.token;
            selectOptions.dispatch.allowedKeyRefs = res.allowed_key_refs;
            selectOptions.dispatch.routeEpoch = res.route_epoch;
            selectOptions.dispatch.configVersion = res.config_version;
          }
          return res.node;
        }
      : (_provider, _job, selectOptions) => {
          const excluded = new Set(selectOptions?.excludeNodes ?? []);
          for (const candidate of this.nodes.keys()) {
            if (!excluded.has(candidate)) return candidate;
          }
          return null;
        });
    this.now = options.now ?? (() => new Date());
    this.hasCustomNow = options.now !== undefined;
    this.defaultBudgetMs = options.defaultBudgetMs;
    this.explicitConnectTimeoutMs = options.connectTimeoutMs;
    this.ledger = options.ledger;
    this.configVersionProvider = options.configVersionProvider;
    this.configSnapshotProvider = options.configSnapshotProvider;
    this.reserveExtraAttempt = options.reserveExtraAttempt;
    this.keyRefs = options.keyRefs ?? {};
    this.onDispatchSettled = options.onDispatchSettled;
    this.log = options.log;
    const fallbackMapping = defaultMappingVersion();
    const mappingOption = options.mappingVersion;
    this.mappingVersionProvider = typeof mappingOption === "function"
      ? mappingOption
      : () => mappingOption ?? fallbackMapping;
  }

  static fromEnv(
    env: Record<string, string | undefined>,
    options: {
      fetchImpl?: typeof fetch;
      selectNode?: SelectNodeFn;
      selectRoute?: SelectRouteFn;
      now?: () => Date;
      connectTimeoutMs?: number;
      ledger?: CollectorLedger;
      configVersionProvider?: () => Promise<number> | number;
      configSnapshotProvider?: (force?: boolean) => Promise<OpsConfigSnapshot> | OpsConfigSnapshot;
      reserveExtraAttempt?: () => Promise<boolean> | boolean;
      onDispatchSettled?: (node: CollectorNode, tokenOrTrialId?: string | null, outcome?: DispatchOutcome) => Promise<void> | void;
      log?: (entry: Record<string, unknown>) => void;
    } = {},
  ): RemoteCollectorClient {
    const nodes: RemoteNodeEndpoint[] = [];
    const bUrl = env.COLLECTOR_B_URL?.trim();
    const cUrl = env.COLLECTOR_C_URL?.trim();
    if (bUrl) {
      nodes.push({ node: "B", baseUrl: bUrl, token: env.COLLECTOR_B_TOKEN?.trim() || env.COLLECTOR_AUTH_TOKEN_B?.trim() || "" });
    }
    if (cUrl) {
      nodes.push({ node: "C", baseUrl: cUrl, token: env.COLLECTOR_C_TOKEN?.trim() || env.COLLECTOR_AUTH_TOKEN_C?.trim() || "" });
    }
    const keyRefs: Partial<Record<CollectorProvider, string | null>> = {};
    const envKeyRefs: Array<[CollectorProvider, string | undefined]> = [
      ["fd", env.FOOTBALL_PROVIDER_KEY_REFS_FD],
      ["bsd", env.FOOTBALL_PROVIDER_KEY_REFS_BSD],
      ["5d", env.FOOTBALL_PROVIDER_KEY_REFS_5D],
      ["of", env.FOOTBALL_PROVIDER_KEY_REFS_OF],
      ["sp", env.FOOTBALL_PROVIDER_KEY_REFS_SP],
    ];
    for (const [provider, raw] of envKeyRefs) {
      const first = raw?.split(",")[0]?.trim();
      if (first) keyRefs[provider] = first;
    }
    const rawConnectS = env.COLLECTOR_CONNECT_TIMEOUT_S;
    const parsedConnectS = rawConnectS === undefined ? Number.NaN : Number(rawConnectS);
    const connectTimeoutMs = options.connectTimeoutMs
      ?? (Number.isFinite(parsedConnectS) && parsedConnectS > 0 ? Math.round(parsedConnectS * 1000) : undefined);
    return new RemoteCollectorClient({
      nodes,
      keyRefs,
      ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.selectNode ? { selectNode: options.selectNode } : {}),
      ...(options.selectRoute ? { selectRoute: options.selectRoute } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.ledger ? { ledger: options.ledger } : {}),
      ...(options.configVersionProvider ? { configVersionProvider: options.configVersionProvider } : {}),
      ...(options.configSnapshotProvider ? { configSnapshotProvider: options.configSnapshotProvider } : {}),
      ...(options.reserveExtraAttempt ? { reserveExtraAttempt: options.reserveExtraAttempt } : {}),
      ...(options.onDispatchSettled ? { onDispatchSettled: options.onDispatchSettled } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
  }

  async resolveConfigSnapshot(force = false): Promise<OpsConfigSnapshot> {
    if (this.configSnapshotProvider !== undefined) {
      return this.configSnapshotProvider(force);
    }
    let version = 0;
    try { version = await this.configVersionProvider?.() ?? 0; } catch { version = 0; }
    return {
      version,
      body: OPS_CONFIG_DEFAULTS,
      loadedAtMs: this.now().getTime(),
      digest: "defaults",
    };
  }

  private effectiveTimeoutMs(snapshot: OpsConfigSnapshot, provider: string): {
    taskMs: number;
    attemptMs: number;
    connectMs: number;
    concurrency: number;
  } {
    const cfg: OpsConfig = snapshot.body;
    const isWiki = provider === "wikidata";
    const taskMs = this.configSnapshotProvider !== undefined || this.defaultBudgetMs === undefined
      ? Math.round((isWiki ? cfg.wiki_task_timeout_s : cfg.task_timeout_s) * 1000)
      : this.defaultBudgetMs;
    const attemptMs = Math.round((isWiki ? cfg.wiki_attempt_timeout_s : cfg.attempt_timeout_s) * 1000);
    const connectMs = this.configSnapshotProvider !== undefined || this.explicitConnectTimeoutMs === undefined
      ? Math.round(cfg.connect_timeout_s * 1000)
      : this.explicitConnectTimeoutMs;
    const concurrency = Math.max(1, Math.floor(cfg.concurrency));
    return { taskMs, attemptMs, connectMs, concurrency };
  }

  private async acquireConcurrencySlot(limit: number, deadlineMs: number): Promise<() => void> {
    while (this.inFlightTasks >= limit) {
      const remaining = deadlineMs - this.now().getTime();
      if (remaining <= 0) {
        throw new ProviderHttpError(504, "collector task timeout waiting for concurrency slot");
      }
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const onWake = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          const idx = this.concurrencyWaiters.indexOf(onWake);
          if (idx >= 0) this.concurrencyWaiters.splice(idx, 1);
          reject(new ProviderHttpError(504, "collector task timeout waiting for concurrency slot"));
        }, remaining);
        if (typeof timer.unref === "function") timer.unref();
        this.concurrencyWaiters.push(onWake);
      });
    }
    this.inFlightTasks += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightTasks = Math.max(0, this.inFlightTasks - 1);
      const next = this.concurrencyWaiters.shift();
      if (next !== undefined) next();
    };
  }

  hasNode(node: CollectorNode): boolean {
    return this.nodes.has(node);
  }

  async resolveRoute(
    provider?: string,
    job?: string,
    options: { excludeNodes?: CollectorNode[]; taskRemainingMs?: number; dispatch?: RouteDispatchSink } = {},
  ): Promise<RouteSelectionResult & { hasSelectorMetadata?: boolean }> {
    if (options.taskRemainingMs !== undefined && options.taskRemainingMs <= 0) {
      throw new ProviderHttpError(504, "collector task timeout");
    }
    if (this.selectRouteFn !== undefined) {
      const res = await this.selectRouteFn(provider, job, options);
      if (res === null || res === undefined) {
        throw Object.assign(new ProviderHttpError(503, "collector unavailable"), { failureOrigin: "no_route" });
      }
      if (!this.nodes.has(res.node)) {
        await this.settleUnenteredDispatch(res.node, res.token, "not_executed").catch(() => undefined);
        throw Object.assign(new ProviderHttpError(503, "collector unavailable"), { failureOrigin: "no_route" });
      }
      if (options.dispatch !== undefined) {
        options.dispatch.token = res.token;
        options.dispatch.trialId = res.trial_id ?? options.dispatch.trialId ?? null;
        options.dispatch.allowedKeyRefs = res.allowed_key_refs;
        options.dispatch.routeEpoch = res.route_epoch;
        options.dispatch.configVersion = res.config_version;
      }
      return { ...res, hasSelectorMetadata: true };
    }
    const dispatch: RouteDispatchSink = options.dispatch ?? { trialId: null };
    const node = await this.selectNode(provider, job, {
      ...(options.excludeNodes ? { excludeNodes: options.excludeNodes } : {}),
      ...(options.taskRemainingMs !== undefined ? { taskRemainingMs: options.taskRemainingMs } : {}),
      dispatch,
    });
    if (node === null || node === undefined) throw new ProviderHttpError(503, "collector unavailable");
    if (!this.nodes.has(node)) {
      await this.settleUnenteredDispatch(node, dispatch.token ?? dispatch.trialId ?? null, "not_executed").catch(() => undefined);
      throw new ProviderHttpError(503, "collector unavailable");
    }
    return {
      node,
      allowed_key_refs: dispatch.allowedKeyRefs ?? null,
      route_epoch: dispatch.routeEpoch ?? 0,
      config_version: dispatch.configVersion ?? 0,
      token: dispatch.token ?? dispatch.trialId ?? newUuid(),
      trial_id: dispatch.trialId ?? null,
      hasSelectorMetadata: dispatch.routeEpoch != null || dispatch.configVersion != null,
    };
  }

  async resolveNode(provider?: string, job?: string, dispatch?: RouteDispatchSink, taskRemainingMs?: number): Promise<CollectorNode> {
    const res = await this.resolveRoute(provider, job, {
      ...(dispatch === undefined ? {} : { dispatch }),
      ...(taskRemainingMs === undefined ? {} : { taskRemainingMs }),
    });
    return res.node;
  }

  async settleUnenteredDispatch(node: CollectorNode, tokenOrTrialId: string | null, outcome: DispatchOutcome = "not_executed"): Promise<void> {
    if (this.onDispatchSettled === undefined) return;
    try {
      await this.onDispatchSettled(node, tokenOrTrialId, outcome);
    } catch {
      // 槽位释放失败不能掩盖主结果。
    }
  }

  defaultKeyRef(provider: CollectorProvider): string | null {
    return this.keyRefs[provider] ?? null;
  }

  /** 任务接受时刻。截止时间必须在 selectNode 之前用这个时钟写死。 */
  clock(): Date {
    return this.now();
  }

  usesLedger(): boolean {
    return this.ledger !== undefined;
  }

  private async postOverNodeHttp(
    endpoint: RemoteNodeEndpoint,
    path: string,
    request: CollectorRequest,
    timeoutMs: number,
    connectTimeoutMs: number,
  ): Promise<RemotePostResult> {
    const targetUrl = new URL(`${endpoint.baseUrl}${path}`);
    const isHttps = targetUrl.protocol === "https:";
    const bodyText = JSON.stringify(request);
    const bodyBytes = Buffer.byteLength(bodyText, "utf8");
    return new Promise<RemotePostResult>((resolve, reject) => {
      let settled = false;
      let attemptTimer: ReturnType<typeof setTimeout> | null = null;
      let connectTimer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (attemptTimer !== null) {
          clearTimeout(attemptTimer);
          attemptTimer = null;
        }
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const reqFn = isHttps ? https.request : http.request;
      const req = reqFn(
        targetUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${endpoint.token}`,
            Accept: "application/json",
            "Accept-Encoding": "identity",
            "Content-Length": String(bodyBytes),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location !== undefined) {
            res.resume();
            req.destroy();
            fail(new ProviderDataError("collector redirect disallowed"));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            totalBytes += buf.length;
            if (totalBytes > COLLECTOR_MAX_RESPONSE_BYTES) {
              res.destroy();
              req.destroy();
              fail(new ProviderDataError("collector response exceeds 8 MiB"));
              return;
            }
            chunks.push(buf);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            cleanup();
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            const validated = validateCollectorResponse(parsed);
            resolve({
              status,
              response: validated.ok ? validated.value : null,
              raw: parsed,
            });
          });
          res.on("close", () => {
            if (!settled && !res.complete) {
              fail(new Error("collector response aborted"));
            }
          });
          res.on("error", fail);
        },
      );

      req.on("socket", (socket) => {
        if (!socket.connecting) return;
        let connectDone = false;
        const finishConnect = () => {
          if (connectDone) return;
          connectDone = true;
          if (connectTimer !== null) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
          socket.off("connect", onTcpConnect);
          socket.off("secureConnect", finishConnect);
          socket.off("error", finishConnect);
          socket.off("close", finishConnect);
        };
        const onTcpConnect = () => {
          if (!isHttps) finishConnect();
        };
        const effectiveConnectMs = Math.max(1, Math.min(timeoutMs, connectTimeoutMs));
        connectTimer = setTimeout(() => {
          if (connectDone || settled) return;
          connectDone = true;
          socket.off("connect", onTcpConnect);
          socket.off("secureConnect", finishConnect);
          socket.off("error", finishConnect);
          socket.off("close", finishConnect);
          const err = Object.assign(new Error("collector connect timeout"), {
            name: "ConnectTimeoutError",
            code: "ERR_CONNECT_TIMEOUT",
            connectTimedOut: true,
          });
          req.destroy(err);
        }, effectiveConnectMs);
        if (typeof connectTimer.unref === "function") connectTimer.unref();
        socket.once("connect", onTcpConnect);
        if (isHttps) socket.once("secureConnect", finishConnect);
        socket.once("error", finishConnect);
        socket.once("close", finishConnect);
      });

      attemptTimer = setTimeout(() => {
        if (settled) return;
        const abortErr = Object.assign(new Error("The operation was aborted due to timeout"), {
          name: "AbortError",
          clientTimedOut: true,
        });
        req.destroy(abortErr);
      }, timeoutMs);
      if (typeof attemptTimer.unref === "function") attemptTimer.unref();

      req.on("error", fail);
      req.end(bodyText);
    });
  }

  async post(options: RemotePostOptions): Promise<RemotePostResult> {
    const node = options.node ?? await this.resolveNode(options.request.provider, options.request.job);
    const endpoint = this.nodes.get(node);
    if (endpoint === undefined) throw new ProviderDataError(`collector node unavailable: ${node}`);
    const defaultTaskMs = this.defaultBudgetMs ?? (options.request.provider === "wikidata" ? OPS_CONFIG_DEFAULTS.wiki_task_timeout_s * 1000 : OPS_CONFIG_DEFAULTS.task_timeout_s * 1000);
    const defaultConnectMs = this.explicitConnectTimeoutMs ?? OPS_CONFIG_DEFAULTS.connect_timeout_s * 1000;
    const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? defaultTaskMs, options.request.budget_ms));
    const connectTimeoutMs = Math.max(1, options.connectTimeoutMs ?? defaultConnectMs);
    if (!this.customFetchProvided) {
      try {
        return await this.postOverNodeHttp(endpoint, options.path, options.request, timeoutMs, connectTimeoutMs);
      } catch (error) {
        if (error instanceof ProviderDataError) throw error;
        throw new ProviderErrorFromTransport(error);
      }
    }
    const controller = new AbortController();
    let clientAborted = false;
    const timer = setTimeout(() => {
      clientAborted = true;
      controller.abort();
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await this.fetchImpl(`${endpoint.baseUrl}${options.path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.token}`,
          Accept: "application/json",
        },
        body: JSON.stringify(options.request),
        signal: controller.signal,
        redirect: "error",
      });
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > COLLECTOR_MAX_RESPONSE_BYTES) {
        throw new ProviderDataError("collector response exceeds 8 MiB");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const validated = validateCollectorResponse(parsed);
      return {
        status: response.status,
        response: validated.ok ? validated.value : null,
        raw: parsed,
      };
    } catch (error) {
      if (error instanceof ProviderDataError) throw error;
      if (clientAborted && error !== null && typeof error === "object" && !(error instanceof ProviderErrorFromTransport)) {
        Object.assign(error, { clientTimedOut: true });
      }
      throw new ProviderErrorFromTransport(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async recoverUnsettledQuota(
    release?: (txQuery: PostgresQueryFn, buckets: unknown, units: number) => Promise<void>,
  ): Promise<number> {
    if (this.ledger === undefined || typeof this.ledger.recoverUnsettledQuotaHandles !== "function") return 0;
    return this.ledger.recoverUnsettledQuotaHandles(this.now(), release);
  }

  async collect(node: CollectorNode, path: string, request: CollectorRequest, timeoutMs?: number, callOptions?: RemoteCollectCallOptions): Promise<CollectorResponse> {
    const startedAtMs = callOptions?.startedAtMs ?? this.now().getTime();
    const selectionState: { current: DispatchSelection } = {
      current: {
        node,
        token: callOptions?.dispatchToken ?? callOptions?.trialId ?? null,
        actuallyDispatched: false,
        settled: false,
      },
    };
    const settleSelection = async (sel: DispatchSelection, outcome: DispatchOutcome): Promise<void> => {
      if (sel.settled) return;
      sel.settled = true;
      if (this.onDispatchSettled === undefined) return;
      try {
        await this.onDispatchSettled(sel.node, sel.token, outcome);
      } catch {
        // 槽位释放失败不能掩盖采集结果。
      }
    };
    let ok = false;
    let releaseSlot: (() => void) | null = null;
    // 取得并发槽位并进入 collectUnlocked 之前，初始预留句柄尚未被接管，失败时必须在这里结清一次。
    let handleTakenOver = false;
    let initialHandleSettled = false;
    try {
      const configSnapshot = callOptions?.configSnapshot ?? await this.resolveConfigSnapshot();
      const timeouts = this.effectiveTimeoutMs(configSnapshot, request.provider);
      const parentEnd = startedAtMs + (timeoutMs ?? timeouts.taskMs);
      const fixed: RemoteCollectCallOptions = {
        ...(callOptions ?? {}),
        startedAtMs,
        deadlineMs: callOptions?.deadlineMs ?? Math.min(startedAtMs + timeouts.taskMs, parentEnd),
        configSnapshot,
      };
      releaseSlot = await this.acquireConcurrencySlot(timeouts.concurrency, fixed.deadlineMs ?? parentEnd);
      handleTakenOver = true;
      const response = await this.collectUnlocked(
        node,
        path,
        request,
        fixed,
        configSnapshot,
        timeouts,
        selectionState,
        settleSelection,
      );
      ok = true;
      return response;
    } catch (error) {
      const initialAttempt = callOptions?.initialAttempt;
      if (!handleTakenOver && initialAttempt !== undefined && !initialHandleSettled && callOptions?.settleAttempt !== undefined) {
        initialHandleSettled = true;
        try {
          await callOptions.settleAttempt(initialAttempt.handleId, { execution: "none", calls: 0 });
        } catch {
          // 幂等结清失败不能掩盖原始错误。
        }
      }
      throw error;
    } finally {
      releaseSlot?.();
      const sel = selectionState.current;
      // 仅根据本次选路是否真正发出到节点判断：本地账本缓存命中未外呼计 not_executed，真实外呼（含上游 304）成功计 success。
      const outcome: DispatchOutcome = !sel.actuallyDispatched
        ? "not_executed"
        : ok
          ? "success"
          : "failure";
      await settleSelection(sel, outcome);
    }
  }

  private async collectUnlocked(
    node: CollectorNode,
    path: string,
    request: CollectorRequest,
    callOptions: RemoteCollectCallOptions,
    configSnapshot: OpsConfigSnapshot,
    timeouts: { taskMs: number; attemptMs: number; connectMs: number; concurrency: number },
    selectionState: { current: DispatchSelection },
    settleSelection: (sel: DispatchSelection, outcome: DispatchOutcome) => Promise<void>,
  ): Promise<CollectorResponse> {
    const attemptWindow = timeouts.attemptMs;
    const connectTimeoutMs = timeouts.connectMs;
    const minContinueWindowMs = Math.min(attemptWindow, Math.max(2_000, connectTimeoutMs + 1_000));
    let configVersion = configSnapshot.version;
    const startedMs = callOptions.startedAtMs ?? this.now().getTime();
    const deadlineMs = callOptions.deadlineMs ?? startedMs;
    const initialReserved = Math.max(1, request.max_calls || 10);
    const triedNodes = new Set<CollectorNode>([node]);
    let currentNode = node;
    let currentAllowedKeyRefs: readonly string[] | null = callOptions.allowedKeyRefs ?? null;
    let currentRouteEpoch: number | null = callOptions.routeEpoch ?? null;
    let currentExpectedConfigVersion: number | null = callOptions.expectedConfigVersion
      ?? (this.configSnapshotProvider !== undefined ? configSnapshot.version : null);
    let currentTrialId: string | null = callOptions.trialId ?? null;
    const recheckEligibility = this.selectRouteFn !== undefined
      || currentRouteEpoch !== null
      || currentExpectedConfigVersion !== null;

    let dispatchCount = 1;
    let pageNo = request.cursor === null ? 1 : 2;
    let cursor: string | null = request.cursor;
    let accumulated: unknown[] | null = null;
    let totalCalls: number | null = 0;
    let attemptCalls: number | null = 0;
    let recordedPageCalls = 0;
    const isResumableFutureScheduleRange =
      request.job === "fixtures"
      && request.query.mode === "range"
      && request.query.from !== undefined
      && request.query.to !== undefined
      && request.query.from !== request.query.to
      && callOptions.jobType === SyncJobType.FutureSchedule;
    const pageTtlMs = isResumableFutureScheduleRange ? 45 * 60_000 : 10 * 60_000;
    let pageExpiresAt = new Date(startedMs + pageTtlMs);
    let replaceBatchId: string | null = null;
    let supersedeAttemptId: string | null = null;
    let supersedeAs: "unknown" | "not_executed" | null = null;
    let attemptExecution: "none" | "started" | "complete" | "unknown" = "none";
    /** 结束原因与真实超时分开记录，供 Ops 假死统计使用。 */
    let attemptEndReason: string | null = null;
    let attemptTimedOut = false;
    let ledgerHandle: CollectorTaskHandle | null = null;
    let ledgerBatchId: string | null = null;
    let lastPersistedPageNo = 0;
    let entryPageNo = 0;
    let earliestPageObservedAt: Date | null = null;
    let batchIdOverride: string | null = null;
    let currentHandle: RemoteAttemptReservation | null = callOptions.initialAttempt ?? null;
    let currentHandleClientMs = this.now().getTime();
    let attemptSettled = false;
    let attemptReserved = currentHandle?.reserved ?? initialReserved;
    let segmentRequest: CollectorRequest = {
      ...request,
      node: currentNode,
      key_ref: currentHandle?.keyId ?? request.key_ref,
      max_calls: attemptReserved,
    };
    const reservedBeforeLookup = currentHandle !== null;
    const initialScheduledAt = new Date(Math.floor(startedMs / 60_000) * 60_000);
    let scheduledAt = initialScheduledAt;
    const visitedCursors = new Set<string>();
    if (request.cursor !== null) visitedCursors.add(request.cursor);
    const resetBatchState = (): void => {
      visitedCursors.clear();
      if (request.cursor !== null) visitedCursors.add(request.cursor);
      accumulated = null;
      cursor = request.cursor;
      pageNo = request.cursor === null ? 1 : 2;
      ledgerBatchId = null;
      lastPersistedPageNo = 0;
      entryPageNo = 0;
      earliestPageObservedAt = null;
      batchIdOverride = null;
      scheduledAt = initialScheduledAt;
      pageExpiresAt = new Date(startedMs + pageTtlMs);
    };
    const dispatchCtx = activeCollectorContext();
    const pureQuery = isPureQueryJob(request.job);
    const effectiveConsumer = pureQuery ? "query" : (callOptions.consumer ?? dispatchCtx?.consumer ?? "fixture_sync");
    const effectiveJobType = callOptions.jobType ?? dispatchCtx?.jobType ?? defaultJobTypeForJob(request.job);
    const effectiveSeasonId = callOptions.seasonId ?? dispatchCtx?.seasonId ?? inferSeasonIdFromQuery(request.query, new Date(startedMs));
    const effectiveSyncContext = callOptions.syncContext ?? dispatchCtx?.syncContext ?? null;
    const effectiveMappingVersion = callOptions.mappingVersion ?? dispatchCtx?.mappingVersion ?? this.mappingVersionProvider();
    const effectiveMatchVersion = callOptions.matchVersion ?? dispatchCtx?.matchVersion ?? null;
    const effectiveBusinessLockKey = dispatchCtx?.businessLockKey ?? null;
    const effectiveProducerLeaseOwner = dispatchCtx?.producerLeaseOwner ?? null;
    const effectiveProducerLeaseGeneration = dispatchCtx?.producerLeaseGeneration ?? null;
    const effectiveDuePollBatchId = callOptions.duePollBatchId ?? dispatchCtx?.duePollBatchId ?? null;
    const effectiveDuePollRole = callOptions.duePollRole ?? dispatchCtx?.duePollRole ?? null;
    const effectiveDuePollTargets = callOptions.duePollTargets ?? dispatchCtx?.duePollTargets ?? null;
    const effectiveDuePollAwaitFallback = callOptions.duePollAwaitFallback ?? dispatchCtx?.duePollAwaitFallback;
    const effectiveDuePollDeadlineAt = callOptions.duePollDeadlineAt ?? dispatchCtx?.duePollDeadlineAt ?? null;
    const effectiveDuePollFallbackSourceId = callOptions.duePollFallbackSourceId ?? dispatchCtx?.duePollFallbackSourceId ?? null;
    const effectiveDuePollFallbackSourcePriority = callOptions.duePollFallbackSourcePriority ?? dispatchCtx?.duePollFallbackSourcePriority ?? null;
    const effectiveDuePollNextFallbackSources = callOptions.duePollNextFallbackSources ?? dispatchCtx?.duePollNextFallbackSources ?? null;
    const nonReplayablePurpose = effectiveSyncContext?.filter_mode === "non_replayable"
      || effectiveSyncContext?.source_purpose === "comparison_only"
      || effectiveSyncContext?.source_purpose === "recheck"
      || effectiveSyncContext?.source_purpose === "reconcile"
      || effectiveSyncContext?.source_purpose === "manual_sync";
    const effectiveReplayable = !pureQuery && effectiveConsumer !== "query" && !nonReplayablePurpose;
    let pendingPersistenceError: unknown = null;

    const attachMeta = (error: unknown, execution: "none" | "started" | "complete" | "unknown", calls: number | null): never => {
      const target = error instanceof Error ? error : new Error(String(error));
      Object.assign(target, { collectorExecution: execution, collectorCalls: calls });
      throw target;
    };
    const observe = async (observation: RemoteResponseObservation): Promise<void> => {
      if (callOptions.onRemoteResponse === undefined) return;
      try {
        await callOptions.onRemoteResponse(observation);
      } catch (error) {
        this.log?.({
          level: "error",
          event: "remote_response_observe_failed",
          diag_code: "DIAG_PROVIDER_KEY_STATE_PERSIST_FAILED",
          node: currentNode,
          provider: segmentRequest.provider,
          key_id: observation.keyId,
          handle_id: observation.handleId ?? null,
          message: error instanceof Error ? error.message : String(error),
        });
        if (pendingPersistenceError === null) pendingPersistenceError = error;
      }
    };
    const settleCurrent = async (
      execution: "none" | "started" | "complete" | "unknown",
      calls: number | null,
    ): Promise<void> => {
      if (currentHandle === null || attemptSettled) return;
      const handle = currentHandle;
      attemptSettled = true;
      let normalizedCalls = calls;
      if (execution === "unknown" || attemptCalls === null && execution !== "none") {
        normalizedCalls = null;
      } else if (execution === "none") {
        normalizedCalls = recordedPageCalls > 0 ? recordedPageCalls : 0;
      }
      const effectiveExec = normalizedCalls === null ? "unknown" : execution;
      const outcome = { execution: effectiveExec, calls: normalizedCalls };
      try {
        if (this.ledger !== undefined && typeof this.ledger.settleQuotaHandle === "function") {
          const result = await this.ledger.settleQuotaHandle(
            handle.handleId,
            outcome,
            async (txQuery, buckets, units) => {
              if (callOptions.releaseBucketsInTx !== undefined) {
                await callOptions.releaseBucketsInTx(txQuery, buckets, units);
                return;
              }
              if (callOptions.settleAttempt === undefined) return;
              const relay = units >= handle.reserved
                ? { execution: "none" as const, calls: 0 }
                : units <= 0
                  ? { execution: "unknown" as const, calls: null }
                  : { execution: "started" as const, calls: Math.max(0, handle.reserved - units) };
              await callOptions.settleAttempt(handle.handleId, relay);
            },
            RECONCILE_TX_TIMEOUT_MS,
          );
          if (!result.missing) return;
        }
        if (callOptions.settleAttempt === undefined) return;
        await callOptions.settleAttempt(handle.handleId, outcome);
      } finally {
        callOptions.onAttemptSettled?.(handle.handleId);
      }
    };
    const finishLedger = async (
      execution: "none" | "started" | "complete" | "unknown",
      ok: boolean,
      complete: boolean,
      data: unknown,
      ledgerCalls: number | null = attemptCalls,
      resultMeta?: { resultPayload: unknown; expiresAt: Date; configVersion: number; observedAt: Date },
      deferred = false,
    ): Promise<CollectorFinishOutcome | undefined> => {
      if (this.ledger === undefined || ledgerHandle === null) return undefined;
      const digest = createHash("sha256").update(JSON.stringify(data ?? null)).digest("hex");
      const isDuePollEmpty = resultMeta !== undefined
        && Array.isArray(resultMeta.resultPayload)
        && resultMeta.resultPayload.length === 0;
      const duePollManifestItems = resultMeta !== undefined
        && effectiveConsumer === "due_match_poll"
        && effectiveDuePollTargets !== null
        && effectiveDuePollTargets.length > 0
        && !isDuePollEmpty
        ? normalizeConsumptionManifestItems(
            effectiveDuePollTargets.map((target) => ({
              target_id: target.target_id,
              canonical_match_id: target.canonical_match_id,
              match_basis: {
                ...target.match_basis,
                ...(effectiveDuePollRole === "fallback" ? { fallback: true } : {}),
              },
            })),
            true,
          )
        : [];
      const initialManifest = resultMeta !== undefined && effectiveConsumer === "fixture_sync"
        ? {
            consumer: "fixture_sync",
            complete: true,
            items: extractFixtureManifestTargets(resultMeta.resultPayload),
            ...(effectiveSyncContext === null ? {} : { sync_context: effectiveSyncContext }),
          }
        : resultMeta !== undefined && effectiveConsumer === "due_match_poll" && effectiveDuePollTargets !== null && effectiveDuePollTargets.length > 0
          ? {
              consumer: "due_match_poll",
              complete: true,
              items: duePollManifestItems,
              ...(effectiveDuePollBatchId ? { poll_batch_id: effectiveDuePollBatchId } : {}),
              ...(effectiveDuePollRole ? { role: effectiveDuePollRole } : {}),
              ...(effectiveDuePollAwaitFallback !== undefined ? { awaiting_fallback: effectiveDuePollAwaitFallback } : {}),
              ...(effectiveDuePollFallbackSourceId ? { fallback_source_id: effectiveDuePollFallbackSourceId } : {}),
              ...(effectiveDuePollFallbackSourcePriority !== null ? { fallback_source_priority: effectiveDuePollFallbackSourcePriority } : {}),
              ...(effectiveDuePollNextFallbackSources !== null ? { next_fallback_sources: [...effectiveDuePollNextFallbackSources] } : {}),
            }
          : null;
      const duePollDeadlineParsed = effectiveDuePollDeadlineAt ? new Date(effectiveDuePollDeadlineAt) : null;
      const duePollDeadlineDate = duePollDeadlineParsed !== null && Number.isFinite(duePollDeadlineParsed.getTime())
        ? duePollDeadlineParsed
        : new Date(deadlineMs);
      const duePollCorrelation = effectiveConsumer === "due_match_poll"
        && effectiveDuePollBatchId !== null
        && effectiveDuePollTargets !== null
        && effectiveDuePollTargets.length > 0
        && deferred !== true
        && (resultMeta !== undefined || (!ok && execution !== "none"))
        ? {
            pollBatchId: effectiveDuePollBatchId,
            role: effectiveDuePollRole ?? "primary",
            targets: effectiveDuePollTargets,
            awaitingFallback: (effectiveDuePollRole ?? "primary") === "primary"
              ? (effectiveDuePollAwaitFallback ?? false)
              : (effectiveDuePollAwaitFallback ?? false),
            deadlineAt: duePollDeadlineDate,
            status: (resultMeta !== undefined
              ? (isDuePollEmpty ? "empty" : "succeeded")
              : "failed") as "empty" | "failed" | "succeeded",
            ...(effectiveDuePollFallbackSourceId !== null ? { fallbackSourceId: effectiveDuePollFallbackSourceId } : {}),
            ...(effectiveDuePollFallbackSourcePriority !== null ? { fallbackSourcePriority: effectiveDuePollFallbackSourcePriority } : {}),
            ...(effectiveDuePollNextFallbackSources !== null ? { nextFallbackSources: effectiveDuePollNextFallbackSources } : {}),
          }
        : undefined;
      return await this.ledger.recordFinish({
        handle: ledgerHandle,
        calls: ledgerCalls,
        execution,
        ok,
        complete,
        deferred,
        resultDigest: digest,
        now: new Date(this.now().getTime()),
        statement_timeout_ms: RECONCILE_TX_TIMEOUT_MS,
        endReason: attemptEndReason,
        timedOut: attemptTimedOut,
        ...(duePollCorrelation === undefined ? {} : { duePollCorrelation }),
        ...(resultMeta === undefined ? {} : {
          resultPayload: resultMeta.resultPayload,
          expiresAt: resultMeta.expiresAt,
          configVersion: resultMeta.configVersion,
          consumer: effectiveConsumer,
          observedAt: resultMeta.observedAt,
          jobType: effectiveJobType,
          seasonId: effectiveSeasonId,
          mappingVersion: effectiveMappingVersion,
          matchVersion: effectiveMatchVersion,
          manifest: initialManifest,
          normalizedDigest: computeNormalizedDigest(resultMeta.resultPayload),
          replayable: effectiveReplayable,
          ...(effectiveBusinessLockKey === null ? {} : { businessLockKey: effectiveBusinessLockKey }),
          ...(effectiveProducerLeaseOwner === null ? {} : { producerLeaseOwner: effectiveProducerLeaseOwner }),
          ...(effectiveProducerLeaseGeneration === null ? {} : { producerLeaseGeneration: effectiveProducerLeaseGeneration }),
        }),
      });
    };
    const addCalls = (calls: number | null, execution: "none" | "started" | "complete" | "unknown") => {
      if (execution === "none") return;
      if (calls === null || calls === undefined) {
        totalCalls = null;
        attemptCalls = null;
        return;
      }
      if (totalCalls !== null) totalCalls += calls;
      if (attemptCalls !== null) attemptCalls += calls;
    };
    const markEnd = (reason: string | null, timedOut: boolean): void => {
      attemptEndReason = reason;
      attemptTimedOut = timedOut;
    };
    const startLedgerSegment = async (q?: PostgresQueryFn): Promise<void> => {
      if (this.ledger === undefined) return;
      const batchId = ledgerBatchId ?? batchIdOverride ?? this.ledger.batchIdFor(segmentRequest, scheduledAt);
      if (ledgerBatchId === null) ledgerBatchId = batchId;
      const timeoutMs = Math.max(1, deadlineMs - this.now().getTime());
      const quota = currentHandle === null ? undefined : {
        handle_id: currentHandle.handleId,
        source_id: segmentRequest.provider,
        key_ref: currentHandle.keyId,
        job: segmentRequest.job,
        buckets: currentHandle.buckets ?? [],
        reserved: currentHandle.reserved,
      };
      try {
        const startInput = {
          scheduled_at: scheduledAt,
          start_page: pageNo,
          config_version: configVersion,
          deadline: new Date(deadlineMs),
          reserved: Math.max(0, attemptReserved - (attemptCalls ?? 0)),
          batch_id: batchId,
          attempt_started_at: new Date(startedMs),
          statement_timeout_ms: timeoutMs,
          ...(recheckEligibility ? {
            recheck_eligibility: true,
            expected_route_epoch: currentRouteEpoch,
            expected_config_version: currentExpectedConfigVersion,
            expected_trial_id: currentTrialId,
          } : {}),
          ...(quota === undefined ? {} : {
            quota,
            releaseReservation: async () => {
              if (currentHandle === null || callOptions.settleAttempt === undefined) return;
              await callOptions.settleAttempt(currentHandle.handleId, { execution: "none", calls: 0 });
            },
          }),
          ...(replaceBatchId === null ? {} : { replace_batch_id: replaceBatchId }),
          ...(callOptions.reserveBucketsInTx === undefined || currentHandle === null ? {} : {
            reserveInTx: async (txQuery: PostgresQueryFn) => {
              const ok = await callOptions.reserveBucketsInTx!(txQuery, currentHandle?.buckets ?? [], currentHandle?.reserved ?? 0);
              if (!ok) {
                throw new ProviderQuotaConflictError(
                  "minute_limit",
                  currentHandle?.windowEndsAt ?? new Date(Math.floor(this.now().getTime() / 60_000) * 60_000 + 60_000),
                );
              }
            },
          }),
          ...(supersedeAttemptId === null ? {} : {
            supersede_attempt_id: supersedeAttemptId,
            supersede_as: supersedeAs ?? "unknown",
          }),
        };
        ledgerHandle = q === undefined
          ? await this.ledger.recordStart(segmentRequest, startInput)
          : await this.ledger.recordStartIn(q, segmentRequest, startInput);
        if (ledgerHandle.reselect_required === true) {
          return;
        }
        if (ledgerHandle.expired === true) {
          if (ledgerHandle.quota_settled === true) attemptSettled = true;
          return;
        }
      } catch (error) {
        if (recordedPageCalls === 0) await settleCurrent("none", 0);
        throw error;
      }
      replaceBatchId = null;
      supersedeAttemptId = null;
      supersedeAs = null;
      ledgerBatchId = ledgerHandle.batch_id;
      segmentRequest = { ...segmentRequest, request_id: ledgerHandle.request_id, attempt_id: ledgerHandle.attempt_id };
    };

    const cachedRows = (
      rows: unknown,
      origRequestId: string,
      origAttemptId: string,
      origObservedAt: Date | null,
      cacheState?: "collected" | "applied",
    ): CollectorResponse => {
      const response: CollectorResponse = {
        protocol: 1,
        request_id: origRequestId,
        attempt_id: origAttemptId,
        node: currentNode,
        provider: request.provider,
        ok: true,
        execution: "complete",
        calls: 0,
        observed_at: (origObservedAt ?? new Date(startedMs)).toISOString(),
        elapsed_ms: 0,
        upstream_ms: 0,
        complete: true,
        data: rows,
        error: null,
        next_cursor: null,
        rate_limit: null,
        cache_status: "validated_304",
      };
      if (cacheState !== undefined) {
        Object.defineProperty(response, "collector_cache_state", {
          value: cacheState,
          enumerable: false,
          configurable: true,
        });
      }
      return response;
    };
    const keyRefNow = (): string | null => currentHandle?.keyId ?? segmentRequest.key_ref ?? null;
    const sessionMismatch = (batch: NonNullable<Awaited<ReturnType<CollectorLedger["findActiveBatch"]>>>): boolean =>
      batch.pages.some((page) =>
        page.cursor_scope === "node_session"
        && (page.node !== currentNode || (page.key_ref ?? null) !== keyRefNow()));
    const compatMismatch = (batch: NonNullable<Awaited<ReturnType<CollectorLedger["findActiveBatch"]>>>): boolean => {
      if (typeof batch.mapping_version !== "string" || batch.mapping_version.length === 0) {
        return true;
      }
      if (batch.mapping_version !== effectiveMappingVersion) {
        return true;
      }
      return batch.pages.some(
        (page) => typeof page.mapping_version !== "string"
          || page.mapping_version.length === 0
          || page.mapping_version !== effectiveMappingVersion,
      );
    };
    let activeBatch: Awaited<ReturnType<CollectorLedger["findActiveBatch"]>> = null;
    const batchRows = (): unknown[] => activeBatch === null
      ? []
      : activeBatch.pages.flatMap((page) => Array.isArray(page.verified_rows) ? page.verified_rows : []);
    const batchIntegrityOk = (batch: NonNullable<Awaited<ReturnType<CollectorLedger["findActiveBatch"]>>>): boolean => {
      for (const page of batch.pages) {
        if (!Array.isArray(page.verified_rows)) {
          this.log?.({
            level: "warn",
            event: "collector_batch_digest_mismatch",
            batch_id: batch.batch_id,
            page_no: page.page_no,
            reason: "verified_rows_not_array",
          });
          return false;
        }
        const expectedDigest = (page as { digest?: unknown }).digest;
        if (typeof expectedDigest !== "string" || expectedDigest.length === 0) {
          this.log?.({
            level: "warn",
            event: "collector_batch_digest_mismatch",
            batch_id: batch.batch_id,
            page_no: page.page_no,
            reason: "digest_missing",
          });
          return false;
        }
        const actual = pageRowsDigest(page.verified_rows);
        if (actual !== expectedDigest) {
          this.log?.({
            level: "warn",
            event: "collector_batch_digest_mismatch",
            batch_id: batch.batch_id,
            page_no: page.page_no,
            reason: "digest_mismatch",
          });
          return false;
        }
      }
      return true;
    };
    const batchIsCompleteCache = (): boolean => {
      if (activeBatch === null || sessionMismatch(activeBatch) || compatMismatch(activeBatch) || !batchIntegrityOk(activeBatch)) return false;
      const last = activeBatch.pages[activeBatch.pages.length - 1];
      return last !== undefined && last.next_cursor === null;
    };
    const finishCached = async (): Promise<CollectorResponse> => {
      const rows = batchRows();
      const origRequestId = activeBatch?.pages[0]?.request_id ?? segmentRequest.request_id;
      const origObservedAt = activeBatch?.scheduled_at ?? null;
      if (!reservedBeforeLookup) return cachedRows(rows, origRequestId, segmentRequest.attempt_id, origObservedAt, "collected");
      if (recordedPageCalls === 0) await settleCurrent("none", 0);
      else await settleCurrent("complete", recordedPageCalls);
      return cachedRows(rows, origRequestId, segmentRequest.attempt_id, origObservedAt, "collected");
    };
    const adoptOpenBatch = (): void => {
      if (activeBatch === null || batchIsCompleteCache()) return;
      if (!sessionMismatch(activeBatch) && !compatMismatch(activeBatch) && batchIntegrityOk(activeBatch)) {
        let earliest = activeBatch.pages[0]!.expires_at.getTime();
        for (const page of activeBatch.pages) {
          if (page.expires_at.getTime() < earliest) earliest = page.expires_at.getTime();
        }
        // Dispatch-time re-check against real clock: if the batch cannot safely finish even one continue window, restart.
        if (this.now().getTime() + minContinueWindowMs >= earliest) {
          replaceBatchId = activeBatch.batch_id;
          return;
        }
        const last = activeBatch.pages[activeBatch.pages.length - 1]!;
        accumulated = batchRows();
        cursor = request.cursor ?? last.next_cursor;
        pageNo = activeBatch.max_page_no + 1;
        ledgerBatchId = activeBatch.batch_id;
        lastPersistedPageNo = activeBatch.max_page_no;
        entryPageNo = activeBatch.max_page_no;
        batchIdOverride = activeBatch.batch_id;
        if (activeBatch.scheduled_at !== null) {
          scheduledAt = activeBatch.scheduled_at;
          earliestPageObservedAt = activeBatch.scheduled_at;
        }
        pageExpiresAt = new Date(earliest);
        for (const page of activeBatch.pages) {
          if (typeof page.next_cursor === "string" && page.next_cursor.length > 0) {
            visitedCursors.add(page.next_cursor);
          }
        }
        if (cursor !== null) visitedCursors.add(cursor);
        segmentRequest = { ...segmentRequest, cursor, request_id: newUuid(), attempt_id: newUuid() };
        return;
      }
      replaceBatchId = activeBatch.batch_id;
    };
    const reserveFreshAttempt = async (): Promise<void> => {
      if (currentHandle !== null) {
        if (
          currentAllowedKeyRefs !== null
          && !currentAllowedKeyRefs.includes(currentHandle.keyId)
        ) {
          throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(this.now().getTime() + 60_000));
        }
        return;
      }
      if (currentAllowedKeyRefs !== null && currentAllowedKeyRefs.length === 0) {
        throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(this.now().getTime() + 60_000));
      }
      if (callOptions.reserveAttempt === undefined) {
        if (
          currentAllowedKeyRefs !== null
          && (segmentRequest.key_ref === null || !currentAllowedKeyRefs.includes(segmentRequest.key_ref))
        ) {
          segmentRequest = { ...segmentRequest, key_ref: currentAllowedKeyRefs[0] ?? null };
        }
        return;
      }
      const reserved = await callOptions.reserveAttempt(initialReserved, currentAllowedKeyRefs, this.now());
      if (reserved === null) {
        throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(this.now().getTime() + 60_000));
      }
      currentHandle = reserved;
      currentHandleClientMs = this.now().getTime();
      attemptReserved = reserved.reserved;
      attemptSettled = false;
      segmentRequest = { ...segmentRequest, key_ref: reserved.keyId, max_calls: reserved.reserved };
      if (activeBatch !== null && replaceBatchId === null && sessionMismatch(activeBatch)) {
        replaceBatchId = activeBatch.batch_id;
        resetBatchState();
        segmentRequest = { ...segmentRequest, cursor, request_id: newUuid(), attempt_id: newUuid() };
      }
    };

    const applyReselectedRoute = (
      nextRoute: RouteSelectionResult,
      reason: string | undefined,
      prevExpectedVersion: number,
      refreshedSnap: OpsConfigSnapshot | null,
    ): void => {
      selectionState.current = {
        node: nextRoute.node,
        token: nextRoute.token,
        actuallyDispatched: false,
        settled: false,
      };
      currentAllowedKeyRefs = nextRoute.allowed_key_refs;
      currentRouteEpoch = nextRoute.route_epoch;
      currentTrialId = nextRoute.trial_id;
      if (reason === "config_version_changed") {
        const nextVersion = this.configSnapshotProvider !== undefined && refreshedSnap !== null
          ? refreshedSnap.version
          : nextRoute.config_version;
        configVersion = nextVersion;
        // 若强刷后仍保留旧版本（说明 DB 最新行校验失败），跳过本轮 config_version_changed 校验以免阻断采集。
        currentExpectedConfigVersion = nextVersion > prevExpectedVersion ? nextVersion : null;
      } else {
        currentExpectedConfigVersion = nextRoute.config_version;
      }
    };

    const reselectRouteForInTxChange = async (reselectAttempt: number, reason?: string): Promise<void> => {
      if (currentHandle !== null) {
        await settleCurrent("none", 0);
        currentHandle = null;
        attemptSettled = false;
      }
      await settleSelection(selectionState.current, "not_executed");
      ledgerHandle = null;
      activeBatch = null;
      if (reselectAttempt >= 3) {
        throw new ProviderBudgetDeferredError("route_reselect_exhausted", new Date(this.now().getTime() + 5_000));
      }
      const remaining = deadlineMs - this.now().getTime();
      if (remaining <= 0) {
        throw new ProviderHttpError(504, "collector task timeout");
      }
      const prevExpectedVersion = currentExpectedConfigVersion ?? configVersion;
      const forceCfg = reason === "config_version_changed";
      const refreshedSnap = forceCfg ? await this.resolveConfigSnapshot(true) : null;
      const nextRoute = await this.resolveRoute(segmentRequest.provider, segmentRequest.job, {
        taskRemainingMs: remaining,
        ...(forceCfg ? { forceConfigRefresh: true } : {}),
      });
      currentNode = nextRoute.node;
      applyReselectedRoute(nextRoute, reason, prevExpectedVersion, refreshedSnap);
      if (currentAllowedKeyRefs !== null && currentAllowedKeyRefs.length === 0) {
        throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(this.now().getTime() + 60_000));
      }
      attemptReserved = initialReserved;
      segmentRequest = {
        ...segmentRequest,
        node: currentNode,
        request_id: newUuid(),
        attempt_id: newUuid(),
        key_ref: currentAllowedKeyRefs !== null
          ? (segmentRequest.key_ref !== null && currentAllowedKeyRefs.includes(segmentRequest.key_ref)
              ? segmentRequest.key_ref
              : currentAllowedKeyRefs[0] ?? null)
          : segmentRequest.key_ref,
        max_calls: initialReserved,
      };
    };

    const ledgerForClaim = this.ledger;
    const shareClaim = ledgerForClaim !== undefined
      && request.cursor === null
      && typeof ledgerForClaim.runClaimed === "function"
      && typeof ledgerForClaim.classifyClaim === "function"
      && typeof ledgerForClaim.recordStartIn === "function";

    let quotaRecalculated = false;
    const handleQuotaConflict = async (error: ProviderQuotaConflictError): Promise<"retry" | "throw"> => {
      currentHandle = null;
      attemptSettled = false;
      ledgerHandle = null;
      activeBatch = null;
      if (!quotaRecalculated && callOptions.reserveAttempt !== undefined) {
        quotaRecalculated = true;
        segmentRequest = {
          ...segmentRequest,
          request_id: request.cursor === null ? newUuid() : segmentRequest.request_id,
          attempt_id: newUuid(),
        };
        return "retry";
      }
      const nextMinute = new Date(Math.floor(this.now().getTime() / 60_000) * 60_000 + 60_000);
      throw new ProviderBudgetDeferredError(error.reason, error.retryAt ?? nextMinute);
    };

    for (let reselectAttempt = 0; ; reselectAttempt += 1) {
      if (deadlineMs - this.now().getTime() <= 0) {
        if (currentHandle !== null) await settleCurrent("none", 0);
        throw new ProviderHttpError(504, "collector task timeout");
      }
      if (shareClaim && ledgerForClaim !== undefined) {
        const now = this.now();
        const timeoutMs = Math.max(1, deadlineMs - now.getTime());
        let cached: CollectorResponse | null = null;
        try {
          await ledgerForClaim.runClaimed(timeoutMs, async (q) => {
            const claim = await ledgerForClaim.classifyClaim(
              q,
              request.job,
              request.provider,
              ledgerForClaim.queryHash(request),
              now,
              segmentRequest.attempt_id,
            );
            if (claim.kind === "conflict") throw new ProviderHttpError(409, "COLLECTOR_TASK_IN_FLIGHT");
            activeBatch = claim.kind === "batch" ? claim.batch : null;
            if (batchIsCompleteCache()) {
              cached = cachedRows(
                batchRows(),
                activeBatch?.pages[0]?.request_id ?? segmentRequest.request_id,
                segmentRequest.attempt_id,
                activeBatch?.scheduled_at ?? null,
                "collected",
              );
              return;
            }
            adoptOpenBatch();
            await reserveFreshAttempt();
            await startLedgerSegment(q);
            if ((ledgerHandle as CollectorTaskHandle | null)?.reselect_required === true) {
              throw new ReselectRollbackSignal((ledgerHandle as CollectorTaskHandle).reselect_reason ?? "eligibility_changed");
            }
          });
        } catch (error) {
          if (error instanceof ReselectRollbackSignal) {
            await reselectRouteForInTxChange(reselectAttempt, error.reason);
            continue;
          }
          if (error instanceof ProviderQuotaConflictError) {
            await handleQuotaConflict(error);
            continue;
          }
          if (error instanceof ProviderHttpError && error.message === "COLLECTOR_TASK_IN_FLIGHT") {
            if (currentHandle !== null && recordedPageCalls === 0) await settleCurrent("none", 0);
          }
          throw error;
        }
        if (cached !== null) return finishCached();
        if (ledgerHandle !== null && (ledgerHandle as CollectorTaskHandle).expired === true) {
          if (currentHandle !== null) {
            if (attemptSettled) callOptions.onAttemptSettled?.(currentHandle.handleId);
            else await settleCurrent("none", 0);
          }
          throw new Error("COLLECTOR_TASK_EXPIRED");
        }
        break;
      }

      if (ledgerForClaim !== undefined && typeof ledgerForClaim.findActiveBatch === "function" && request.cursor === null) {
        const now = this.now();
        const queryHash = ledgerForClaim.queryHash(request);
        if (typeof ledgerForClaim.claimActiveBatch === "function") {
          const claim = await ledgerForClaim.claimActiveBatch(
            request.job,
            request.provider,
            queryHash,
            now,
            segmentRequest.attempt_id,
            Math.max(1, deadlineMs - now.getTime()),
          );
          if (claim.kind === "conflict") {
            if (currentHandle !== null && recordedPageCalls === 0) await settleCurrent("none", 0);
            throw new ProviderHttpError(409, "COLLECTOR_TASK_IN_FLIGHT");
          }
          activeBatch = claim.kind === "batch" ? claim.batch : null;
        } else {
          activeBatch = await ledgerForClaim.findActiveBatch(request.job, request.provider, queryHash, now);
        }
      }
      if (batchIsCompleteCache()) return finishCached();
      adoptOpenBatch();
      try {
        await reserveFreshAttempt();
        await startLedgerSegment();
      } catch (error) {
        if (error instanceof ProviderQuotaConflictError) {
          await handleQuotaConflict(error);
          continue;
        }
        throw error;
      }
      const reselectHandle = ledgerHandle as CollectorTaskHandle | null;
      if (reselectHandle?.reselect_required === true) {
        await reselectRouteForInTxChange(reselectAttempt, reselectHandle.reselect_reason);
        continue;
      }
      break;
    }

    const startedHandle = ledgerHandle as CollectorTaskHandle | null;
    if (startedHandle?.quota_settled === true) attemptSettled = true;
    if (startedHandle?.cached === true || startedHandle?.applied === true) {
      if (currentHandle !== null) {
        if (attemptSettled) callOptions.onAttemptSettled?.(currentHandle.handleId);
        else await settleCurrent("none", 0);
      }
      return cachedRows(
        startedHandle.result_payload ?? accumulated ?? [],
        startedHandle.request_id,
        startedHandle.attempt_id,
        startedHandle.observed_at ?? null,
        startedHandle.result_state ?? (startedHandle.applied ? "applied" : "collected"),
      );
    }
    if (startedHandle?.quota_settled === true) {
      if (currentHandle !== null) callOptions.onAttemptSettled?.(currentHandle.handleId);
      throw new ProviderHttpError(409, "COLLECTOR_ATTEMPT_STALE");
    }

    const pickNextRoute = async (
      excluded: readonly CollectorNode[],
      forceConfigRefresh = false,
    ): Promise<RouteSelectionResult | null> => {
      const remaining = deadlineMs - this.now().getTime();
      if (remaining < attemptWindow) return null;
      try {
        const res = await this.resolveRoute(segmentRequest.provider, segmentRequest.job, {
          excludeNodes: [...excluded],
          taskRemainingMs: remaining,
          ...(forceConfigRefresh ? { forceConfigRefresh: true } : {}),
        });
        if (excluded.includes(res.node) || !this.nodes.has(res.node)) return null;
        return res;
      } catch {
        return null;
      }
    };

    const switchAttempt = async (
      execution: "none" | "started" | "complete" | "unknown",
      calls: number | null,
      reason: "notSent" | "unknown" | "busy",
    ): Promise<boolean> => {
      if (dispatchCount >= 2 || triedNodes.size >= this.nodes.size) return false;
      const remainingAfter = deadlineMs - this.now().getTime();
      if (remainingAfter < attemptWindow) return false;

      // R4-06：切换选路前先按当前节点实际派发结果结算失败（与额度 not_executed 区分）。
      const failedOutcome: DispatchOutcome = selectionState.current.actuallyDispatched ? "failure" : "not_executed";
      await settleSelection(selectionState.current, failedOutcome);
      triedNodes.add(currentNode);

      const previousReserved = attemptReserved;
      const previousAttemptId = ledgerHandle?.attempt_id ?? segmentRequest.attempt_id;
      const previousRequestId = ledgerHandle?.request_id ?? segmentRequest.request_id;
      await settleCurrent(execution, calls);

      let pendingReselectReason: string | undefined;
      for (let reselectIdx = 0; reselectIdx < 3; reselectIdx += 1) {
        const prevExpectedVersion = currentExpectedConfigVersion ?? configVersion;
        const forceCfg = pendingReselectReason === "config_version_changed";
        const refreshedSnap = forceCfg ? await this.resolveConfigSnapshot(true) : null;
        const nextRoute = await pickNextRoute([...triedNodes], forceCfg);
        if (nextRoute === null) return false;

        // 立即登记备用节点为“尚未实际派发”，若预留或建账失败则按 not_executed 释放槽位。
        applyReselectedRoute(nextRoute, pendingReselectReason, prevExpectedVersion, refreshedSnap);
        pendingReselectReason = undefined;

        if (currentAllowedKeyRefs !== null && currentAllowedKeyRefs.length === 0) {
          return false;
        }

        let newHandle: RemoteAttemptReservation | null = null;
        if (callOptions.reserveAttempt !== undefined) {
          newHandle = await callOptions.reserveAttempt(previousReserved, currentAllowedKeyRefs, this.now());
          if (newHandle === null) return false;
        } else if (reason === "unknown") {
          const reserve = callOptions.reserveExtraAttempt ?? this.reserveExtraAttempt;
          if (reserve === undefined || !await reserve()) return false;
        }
        supersedeAttemptId = previousAttemptId;
        supersedeAs = execution === "unknown" || calls === null ? "unknown" : "not_executed";
        const resetPaging = cursor !== null;
        if (resetPaging && ledgerBatchId !== null && this.ledger !== undefined) {
          await this.ledger.deletePages(ledgerBatchId, previousRequestId, {
            attemptId: previousAttemptId,
            now: this.now(),
            statement_timeout_ms: RECONCILE_TX_TIMEOUT_MS,
          });
        }
        if (resetPaging) {
          resetBatchState();
        }
        recordedPageCalls = 0;
        currentNode = nextRoute.node;
        dispatchCount += 1;
        currentHandle = newHandle;
        currentHandleClientMs = this.now().getTime();
        attemptSettled = false;
        attemptReserved = newHandle?.reserved ?? (reason === "unknown" ? 1 : previousReserved);
        attemptCalls = 0;
        attemptExecution = "none";
        ledgerHandle = null;
        const backupKeyRef = newHandle?.keyId
          ?? (currentAllowedKeyRefs !== null
            ? (segmentRequest.key_ref !== null && currentAllowedKeyRefs.includes(segmentRequest.key_ref)
                ? segmentRequest.key_ref
                : currentAllowedKeyRefs[0] ?? null)
            : segmentRequest.key_ref);
        segmentRequest = {
          ...segmentRequest,
          attempt_id: newUuid(),
          request_id: resetPaging ? newUuid() : segmentRequest.request_id,
          node: currentNode,
          key_ref: backupKeyRef,
          cursor,
          max_calls: attemptReserved,
        };
        try {
          await startLedgerSegment();
        } catch (error) {
          if (error instanceof ProviderQuotaConflictError) {
            const nextMinute = new Date(Math.floor(this.now().getTime() / 60_000) * 60_000 + 60_000);
            throw new ProviderBudgetDeferredError(error.reason, error.retryAt ?? nextMinute);
          }
          throw error;
        }
        const switchHandle = ledgerHandle as CollectorTaskHandle | null;
        if (switchHandle?.reselect_required === true) {
          pendingReselectReason = switchHandle.reselect_reason;
          if (currentHandle !== null) {
            await settleCurrent("none", 0);
            currentHandle = null;
            attemptSettled = false;
          }
          await settleSelection(selectionState.current, "not_executed");
          ledgerHandle = null;
          dispatchCount -= 1;
          continue;
        }
        return true;
      }
      return false;
    };

    for (let segmentIndex = 0; segmentIndex < 50; segmentIndex += 1) {
      if (attemptCalls === null) {
        await settleCurrent("unknown", null);
        markEnd("COLLECTOR_PAGE_USAGE_UNKNOWN", false);
        await finishLedger("unknown", false, false, accumulated, null);
        attachMeta(new ProviderHttpError(504, "collector page usage unknown"), "unknown", null);
      }
      const remainingBefore = deadlineMs - this.now().getTime();
      if (remainingBefore <= 0 || (segmentIndex > 0 && remainingBefore < minContinueWindowMs)) {
        const sent = attemptCalls > 0 || recordedPageCalls > 0;
        const execution = sent ? "started" : "none";
        const calls = sent ? attemptCalls : 0;
        const canDefer = cursor !== null && ledgerHandle !== null;
        await settleCurrent(execution, calls);
        markEnd("COLLECTOR_CLIENT_TIMEOUT", true);
        const partialOutcome = await finishLedger(execution, canDefer, false, accumulated, calls, undefined, canDefer);
        if (partialOutcome === "stale_attempt") {
          throw new ProviderStaleAttemptError({
            message: "collector attempt lost ownership before deferral",
            collectorExecution: execution,
            collectorCalls: totalCalls,
            batchId: ledgerBatchId ?? batchIdOverride,
          });
        }
        if (partialOutcome === "expired") {
          throw new ProviderBatchExpiredError({
            message: "collector batch expired before deferral",
            collectorExecution: execution,
            collectorCalls: totalCalls,
            batchId: ledgerBatchId ?? batchIdOverride,
          });
        }
        const nowMs = this.now().getTime();
        if (
          this.ledger !== undefined
          && partialOutcome === "deferred"
          && ledgerBatchId !== null
          && cursor !== null
          && lastPersistedPageNo > entryPageNo
          && attemptCalls !== null
          && totalCalls !== null
          && pendingPersistenceError === null
          && nowMs < pageExpiresAt.getTime()
        ) {
          throw new ProviderPartialProgressError({
            message: "collector partial task timeout",
            batchId: ledgerBatchId,
            pageNo: lastPersistedPageNo,
            expiresAt: pageExpiresAt,
            retryAt: new Date(Math.min(pageExpiresAt.getTime(), nowMs + 60_000)),
            calls: totalCalls,
            failureOrigin: "collector_deadline",
          });
        }
        attachMeta(Object.assign(new ProviderHttpError(504, "collector task timeout"), { failureOrigin: "collector_deadline" }), execution, totalCalls);
      }
      let result: RemotePostResult | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const remainingMs = deadlineMs - this.now().getTime();
        if (remainingMs <= 0 || (segmentIndex > 0 && remainingMs < minContinueWindowMs)) break;
        const attemptTimeout = Math.min(attemptWindow, remainingMs);
        const postTimeoutMs = Math.min(remainingMs, attemptTimeout + 1_000);
        const remainingCalls = attemptCalls === null ? 1 : Math.max(0, attemptReserved - attemptCalls);
        if (remainingCalls <= 0) {
          const execution = attemptCalls !== null && attemptCalls > 0 ? "started" : "none";
          const canDefer = cursor !== null && ledgerHandle !== null;
          await settleCurrent(execution, attemptCalls);
          markEnd("COLLECTOR_CALLS_EXHAUSTED", false);
          const partialOutcome = await finishLedger(execution, canDefer, false, accumulated, attemptCalls, undefined, canDefer);
          if (partialOutcome === "stale_attempt") {
            throw new ProviderStaleAttemptError({
              message: "collector attempt lost ownership before deferral",
              collectorExecution: execution,
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          if (partialOutcome === "expired") {
            throw new ProviderBatchExpiredError({
              message: "collector batch expired before deferral",
              collectorExecution: execution,
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          const nowMs = this.now().getTime();
          if (
            this.ledger !== undefined
            && partialOutcome === "deferred"
            && ledgerBatchId !== null
            && cursor !== null
            && lastPersistedPageNo > entryPageNo
            && attemptCalls !== null
            && totalCalls !== null
            && pendingPersistenceError === null
            && nowMs < pageExpiresAt.getTime()
          ) {
            throw new ProviderPartialProgressError({
              message: "collector reserved calls exhausted",
              batchId: ledgerBatchId,
              pageNo: lastPersistedPageNo,
              expiresAt: pageExpiresAt,
              retryAt: new Date(Math.min(pageExpiresAt.getTime(), nowMs + 60_000)),
              calls: totalCalls,
              failureOrigin: "call_limit",
            });
          }
          attachMeta(Object.assign(new ProviderHttpError(504, "collector reserved calls exhausted"), { failureOrigin: "call_limit" }), execution, totalCalls);
        }
        const windowCrossed = (() => {
          if (currentHandle?.windowEndsAt === undefined) return false;
          const nowMs = this.now().getTime();
          const sameClock = this.hasCustomNow
            || currentHandle.reservedAt === undefined
            || Math.abs(currentHandleClientMs - currentHandle.reservedAt.getTime()) < 5 * 60_000;
          if (sameClock) return nowMs >= currentHandle.windowEndsAt.getTime();
          const remainingAtReserve = Math.max(0, currentHandle.windowEndsAt.getTime() - currentHandle.reservedAt!.getTime());
          return nowMs >= currentHandleClientMs + remainingAtReserve;
        })();
        if (windowCrossed) {
          const sent = (attemptCalls ?? 0) > 0 || recordedPageCalls > 0;
          const execution = attemptCalls === null ? "unknown" : sent ? "started" : "none";
          const calls = attemptCalls === null ? null : sent ? attemptCalls : 0;
          const canDefer = cursor !== null && ledgerHandle !== null;
          await settleCurrent(execution, calls);
          markEnd("QUOTA_WINDOW_CROSSED", false);
          const windowOutcome = await finishLedger(execution, canDefer, false, accumulated, calls, undefined, canDefer);
          if (windowOutcome === "stale_attempt") {
            throw new ProviderStaleAttemptError({
              message: "collector attempt lost ownership before quota window deferral",
              collectorExecution: execution,
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          if (windowOutcome === "expired") {
            throw new ProviderBatchExpiredError({
              message: "collector batch expired before quota window deferral",
              collectorExecution: execution,
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          const err = new ProviderBudgetDeferredError("quota_window_crossed", currentHandle!.windowEndsAt!);
          attachMeta(err, execution, totalCalls);
        }
        segmentRequest = { ...segmentRequest, node: currentNode, budget_ms: attemptTimeout, max_calls: remainingCalls };
        const activePageHandle = ledgerHandle as CollectorTaskHandle | null;
        if (this.ledger !== undefined && activePageHandle !== null && typeof this.ledger.markPageInFlight === "function") {
          try {
            await this.ledger.markPageInFlight({
              requestId: activePageHandle.request_id,
              attemptId: activePageHandle.attempt_id,
              pageNo,
              now: this.now(),
              statementTimeoutMs: attemptTimeout,
            });
          } catch (error) {
            const usageUnknown = attemptCalls === null;
            const sent = !usageUnknown && ((attemptCalls ?? 0) > 0 || recordedPageCalls > 0);
            const execution = usageUnknown ? "unknown" : sent ? "started" : "none";
            const calls = usageUnknown ? null : sent ? attemptCalls : 0;
            await settleCurrent(execution, calls);
            markEnd("COLLECTOR_ATTEMPT_STALE", false);
            await finishLedger(execution, false, false, accumulated, calls).catch((finishErr) => {
              this.log?.({
                level: "warn",
                event: "collector_finish_ledger_failed",
                node: currentNode,
                request_id: segmentRequest.request_id,
                attempt_id: segmentRequest.attempt_id,
                message: finishErr instanceof Error ? finishErr.message : String(finishErr),
              });
            });
            attachMeta(error, execution, totalCalls);
          }
        }
        selectionState.current.actuallyDispatched = true;
        try {
          result = await this.post({
            node: currentNode,
            path,
            request: segmentRequest,
            timeoutMs: postTimeoutMs,
            connectTimeoutMs,
          });
          break;
        } catch (error) {
          const remainingAfter = deadlineMs - this.now().getTime();
          const notSent = error instanceof ProviderErrorFromTransport && !error.unknownSent;
          const connectTimedOut = error instanceof ProviderErrorFromTransport && error.connectTimedOut;
          const sentBefore = attemptCalls !== null && (attemptCalls > 0 || recordedPageCalls > 0);
          const attemptExec: "none" | "started" | "unknown" = notSent && attemptCalls !== null
            ? (sentBefore ? "started" : "none")
            : "unknown";
          const attemptCallCount = attemptExec === "unknown" ? null : attemptExec === "none" ? 0 : attemptCalls;
          const canReassign = !notSent
            ? canReassignUnknown("unknown", segmentRequest.job, remainingAfter, attemptWindow)
            : true;
          const clientTimedOut = error instanceof ProviderErrorFromTransport && error.timedOut;
          markEnd(
            clientTimedOut ? "COLLECTOR_CLIENT_TIMEOUT" : notSent ? "TRANSPORT_NOT_SENT" : "TRANSPORT_UNKNOWN_SENT",
            clientTimedOut,
          );
          await finishLedger(attemptExec, false, false, null, attemptCallCount);
          if (canReassign && remainingAfter >= attemptWindow && await switchAttempt(attemptExec, attemptCallCount, notSent ? "notSent" : "unknown")) {
            continue;
          }
          await settleCurrent(attemptExec, attemptCallCount);
          const execution = resolveEffectiveExecution(attemptExec, totalCalls);
          if (error instanceof ProviderErrorFromTransport) {
            if (connectTimedOut) {
              attachMeta(Object.assign(new ProviderHttpError(504, "collector connect timeout"), { failureOrigin: "connect" }), execution, totalCalls);
            }
            attachMeta(Object.assign(new ProviderHttpError(notSent ? 503 : 504, `collector transport ${notSent ? "unavailable" : "unknown"}`), { failureOrigin: notSent ? "connect" : "unknown" }), execution, totalCalls);
          }
          attachMeta(error, execution, totalCalls);
        }
      }
      if (result === null) {
        const sent = attemptCalls !== null && (attemptCalls > 0 || recordedPageCalls > 0);
        const execution = attemptCalls === null ? "unknown" : sent ? "started" : "none";
        const calls = attemptCalls === null ? null : sent ? attemptCalls : 0;
        await settleCurrent(execution, calls);
        markEnd("COLLECTOR_CLIENT_TIMEOUT", true);
        await finishLedger(execution, false, false, null, calls);
        attachMeta(new ProviderHttpError(504, "collector timeout"), execution, totalCalls);
      }
      const currentResult = result as RemotePostResult;
      const response = currentResult.response;
      if (response === null) {
        await observe({
          keyId: currentHandle?.keyId ?? segmentRequest.key_ref,
          handleId: currentHandle?.handleId ?? null,
          status: currentResult.status,
          success: false,
          errorCode: "N_INVALID_ENVELOPE",
          execution: "unknown",
          calls: null,
        });
        await settleCurrent("unknown", null);
        markEnd("N_INVALID_ENVELOPE", false);
        await finishLedger("unknown", false, false, null, null);
        attachMeta(new ProviderDataError("collector invalid envelope"), "unknown", null);
      }
      const validResponse = response as CollectorResponse;
      if (currentResult.status !== 200 && currentResult.status !== 206) {
        const allowed = ALLOWED_REMOTE_ERROR_BY_STATUS[currentResult.status];
        const code = validResponse.error?.code;
        if (allowed === undefined || code === undefined || !allowed.includes(code)) {
          await observe({
            keyId: currentHandle?.keyId ?? segmentRequest.key_ref,
            handleId: currentHandle?.handleId ?? null,
            status: currentResult.status,
            success: false,
            errorCode: "N_INVALID_ENVELOPE",
            execution: "unknown",
            calls: null,
          });
          await settleCurrent("unknown", null);
          markEnd("N_INVALID_ENVELOPE", false);
          await finishLedger("unknown", false, false, null, null);
          attachMeta(new ProviderDataError("N_INVALID_ENVELOPE"), "unknown", null);
        }
      }
      const identity = {
        request_id: segmentRequest.request_id,
        attempt_id: segmentRequest.attempt_id,
        node: currentNode,
        provider: segmentRequest.provider,
      };
      // 所有响应（含错误）统一核对身份、版本、用量一致性；不通过按未知暂扣且不写密钥状态。
      const envelopeOk = validateCollectorEnvelope(validResponse, {
        ...identity,
        max_calls: segmentRequest.max_calls ?? null,
      }, currentResult.status);
      if (!envelopeOk) {
        await settleCurrent("unknown", null);
        markEnd("N_INVALID_ENVELOPE", false);
        await finishLedger("unknown", false, false, null, null);
        attachMeta(new ProviderDataError("N_INVALID_ENVELOPE"), "unknown", null);
      }
      const partial = currentResult.status === 206 && isPartialCollectorResult(validResponse, identity, 206);
      const final = currentResult.status === 200 && isFinalCollectorResult(validResponse, identity, 200);
      if ((currentResult.status === 200 || currentResult.status === 206) && !partial && !final) {
        await observe({
          keyId: currentHandle?.keyId ?? segmentRequest.key_ref,
          handleId: currentHandle?.handleId ?? null,
          status: currentResult.status,
          success: false,
          errorCode: "N_INVALID_ENVELOPE",
          execution: "unknown",
          calls: null,
        });
        await settleCurrent("unknown", null);
        markEnd("N_INVALID_ENVELOPE", false);
        await finishLedger("unknown", false, false, null, null);
        attachMeta(new ProviderDataError("N_INVALID_ENVELOPE"), "unknown", null);
      }
      const rawCalls = validResponse.calls;
      const pageCalls = rawCalls !== null && Number.isInteger(rawCalls) && rawCalls >= 0 ? rawCalls : null;
      if (pageCalls !== null) recordedPageCalls += pageCalls;
      // 成功和失败都逐段累计一次；未知用量保持 null，不回退为 0 或前页累计。
      addCalls(validResponse.calls, validResponse.execution);
      if (validResponse.execution === "complete") attemptExecution = "complete";
      else if (validResponse.execution === "started") attemptExecution = "started";

      if (partial) {
        const rows = Array.isArray(validResponse.data) ? validResponse.data : [];
        accumulated = [...(accumulated ?? []), ...rows];
        const nextCursor = validResponse.next_cursor as string;
        if (visitedCursors.has(nextCursor)) {
          const exec = attemptCalls === null ? "unknown" : "started";
          await settleCurrent(exec, attemptCalls);
          markEnd("CURSOR_LOOP", false);
          await finishLedger(exec, false, false, rows, attemptCalls);
          attachMeta(new ProviderDataError("collector cursor loop"), exec, totalCalls);
        }
        visitedCursors.add(nextCursor);
        await observe({
          keyId: currentHandle?.keyId ?? segmentRequest.key_ref,
          handleId: currentHandle?.handleId ?? null,
          status: 206,
          success: true,
          rateLimit: validResponse.rate_limit,
          execution: validResponse.execution,
          calls: validResponse.calls,
        });
        const pageHandle = ledgerHandle as CollectorTaskHandle | null;
        let pagePersisted = false;
        if (this.ledger !== undefined && pageHandle !== null && ledgerBatchId !== null) {
          const digest = pageRowsDigest(rows);
          try {
            await this.ledger.recordPage({
              batch_id: ledgerBatchId,
              page_no: pageNo,
              request: {
                ...segmentRequest,
                request_id: pageHandle.request_id,
                attempt_id: pageHandle.attempt_id,
              },
              next_cursor: nextCursor,
              verified_rows: rows,
              expires_at: pageExpiresAt,
              digest,
              mapping_version: effectiveMappingVersion,
              ...(pageCalls === null ? {} : { calls: pageCalls }),
              ...(currentHandle === null ? {} : { handle_id: currentHandle.handleId }),
              now: this.now(),
              statement_timeout_ms: Math.max(1, deadlineMs - this.now().getTime()),
            });
            pagePersisted = true;
            lastPersistedPageNo = pageNo;
            const pageObs = new Date(validResponse.observed_at);
            if (Number.isFinite(pageObs.getTime())) {
              if (earliestPageObservedAt === null || pageObs.getTime() < earliestPageObservedAt.getTime()) {
                earliestPageObservedAt = pageObs;
              }
            }
          } catch (error) {
            // R4-04：一旦当前页 calls=null 或 attemptCalls=null，绝不回退为 recordedPageCalls 或 0。
            const known = attemptCalls === null || pageCalls === null
              ? null
              : (recordedPageCalls > 0 ? recordedPageCalls : attemptCalls);
            const exec = known === null ? "unknown" : "started";
            await settleCurrent(exec, known);
            markEnd(known === null ? "COLLECTOR_PAGE_USAGE_UNKNOWN" : "COLLECTOR_PAGE_PERSIST_FAILED", false);
            await finishLedger(exec, false, false, accumulated, known).catch((finishErr) => {
              this.log?.({
                level: "warn",
                event: "collector_finish_ledger_failed",
                node: currentNode,
                request_id: segmentRequest.request_id,
                attempt_id: segmentRequest.attempt_id,
                message: finishErr instanceof Error ? finishErr.message : String(finishErr),
              });
            });
            attachMeta(error, exec, known);
          }
        }
        if (pageCalls === null || attemptCalls === null) {
          // 用量未知时禁止再用同一笔预留发下一页。
          await settleCurrent("unknown", null);
          markEnd("COLLECTOR_PAGE_USAGE_UNKNOWN", false);
          await finishLedger("unknown", false, false, accumulated, null);
          attachMeta(new ProviderHttpError(504, "collector page usage unknown"), "unknown", null);
        }
        if (pendingPersistenceError !== null) {
          await settleCurrent("started", attemptCalls);
          markEnd("PERSISTENCE_OUTAGE", false);
          const persistOutcome = await finishLedger("started", true, false, accumulated, attemptCalls, undefined, true);
          if (persistOutcome === "stale_attempt") {
            throw new ProviderStaleAttemptError({
              message: "collector attempt lost ownership before persistence deferral",
              collectorExecution: "started",
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          if (persistOutcome === "expired") {
            throw new ProviderBatchExpiredError({
              message: "collector batch expired before persistence deferral",
              collectorExecution: "started",
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          attachMeta(pendingPersistenceError, "started", totalCalls);
        }
        if (attemptCalls >= attemptReserved) {
          await settleCurrent("started", attemptCalls);
          markEnd("COLLECTOR_CALLS_EXHAUSTED", false);
          const partialOutcome = await finishLedger("started", true, false, accumulated, attemptCalls, undefined, true);
          if (partialOutcome === "stale_attempt") {
            throw new ProviderStaleAttemptError({
              message: "collector attempt lost ownership before deferral",
              collectorExecution: "started",
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          if (partialOutcome === "expired") {
            throw new ProviderBatchExpiredError({
              message: "collector batch expired before deferral",
              collectorExecution: "started",
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          const nowMs = this.now().getTime();
          if (
            this.ledger !== undefined
            && partialOutcome === "deferred"
            && pagePersisted
            && ledgerBatchId !== null
            && nextCursor !== null
            && nextCursor !== cursor
            && totalCalls !== null
            && nowMs < pageExpiresAt.getTime()
          ) {
            throw new ProviderPartialProgressError({
              message: "collector reserved calls exhausted",
              batchId: ledgerBatchId,
              pageNo: lastPersistedPageNo,
              expiresAt: pageExpiresAt,
              retryAt: new Date(Math.min(pageExpiresAt.getTime(), nowMs + 60_000)),
              calls: totalCalls,
              failureOrigin: "call_limit",
            });
          }
          attachMeta(Object.assign(new ProviderHttpError(504, "collector reserved calls exhausted"), { failureOrigin: "call_limit" }), "started", totalCalls);
        }
        if (deadlineMs - this.now().getTime() < minContinueWindowMs) {
          await settleCurrent("started", attemptCalls);
          markEnd("COLLECTOR_CLIENT_TIMEOUT", true);
          const partialOutcome = await finishLedger("started", true, false, accumulated, attemptCalls, undefined, true);
          if (partialOutcome === "stale_attempt") {
            throw new ProviderStaleAttemptError({
              message: "collector attempt lost ownership before deferral",
              collectorExecution: "started",
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          if (partialOutcome === "expired") {
            throw new ProviderBatchExpiredError({
              message: "collector batch expired before deferral",
              collectorExecution: "started",
              collectorCalls: totalCalls,
              batchId: ledgerBatchId ?? batchIdOverride,
            });
          }
          const nowMs = this.now().getTime();
          if (
            this.ledger !== undefined
            && partialOutcome === "deferred"
            && pagePersisted
            && ledgerBatchId !== null
            && nextCursor !== null
            && nextCursor !== cursor
            && totalCalls !== null
            && nowMs < pageExpiresAt.getTime()
          ) {
            throw new ProviderPartialProgressError({
              message: "collector partial task timeout",
              batchId: ledgerBatchId,
              pageNo: lastPersistedPageNo,
              expiresAt: pageExpiresAt,
              retryAt: new Date(Math.min(pageExpiresAt.getTime(), nowMs + 60_000)),
              calls: totalCalls,
              failureOrigin: "collector_deadline",
            });
          }
          attachMeta(Object.assign(new ProviderHttpError(504, "collector partial task timeout"), { failureOrigin: "collector_deadline" }), "started", totalCalls);
        }
        pageNo += 1;
        cursor = nextCursor;
        segmentRequest = {
          ...segmentRequest,
          request_id: newUuid(),
          attempt_id: newUuid(),
          cursor,
          max_calls: Math.max(1, attemptReserved - attemptCalls),
        };
        continue;
      }

      if (final) {
        const finalData = accumulated === null
          ? validResponse.data
          : Array.isArray(validResponse.data)
            ? [...accumulated, ...validResponse.data]
            : accumulated;
        const finishedHandle = ledgerHandle as CollectorTaskHandle | null;
        const parsedObs = new Date(validResponse.observed_at);
        const latestObservedAt = Number.isFinite(parsedObs.getTime()) ? parsedObs : new Date(this.now().getTime());
        // RV-05：多页合并时保留最早可信观测时间，避免早期页被伪装成最新数据
        const observedAt =
          accumulated !== null && earliestPageObservedAt !== null && earliestPageObservedAt.getTime() < latestObservedAt.getTime()
            ? earliestPageObservedAt
            : latestObservedAt;
        const usageUnknown = attemptCalls === null || validResponse.calls === null;
        const combined = {
          ...validResponse,
          ...(finishedHandle === null ? {} : {
            request_id: finishedHandle.request_id,
            attempt_id: finishedHandle.attempt_id,
          }),
          observed_at: observedAt.toISOString(),
          data: finalData,
          calls: usageUnknown ? null : totalCalls,
        } as CollectorResponse;
        await observe({
          keyId: currentHandle?.keyId ?? segmentRequest.key_ref,
          handleId: currentHandle?.handleId ?? null,
          status: 200,
          success: true,
          rateLimit: validResponse.rate_limit,
          execution: usageUnknown ? "unknown" : "complete",
          calls: usageUnknown ? null : attemptCalls,
        });
        const completedAt = this.now();
        const throwBatchExpired = async (recordAsExpired: boolean): Promise<never> => {
          const exec = usageUnknown ? "unknown" : "complete";
          const ledgerCalls = usageUnknown ? null : attemptCalls;
          await settleCurrent(exec, ledgerCalls);
          markEnd("COLLECTOR_BATCH_EXPIRED", false);
          if (recordAsExpired) {
            await finishLedger(exec, false, false, finalData, ledgerCalls);
          }
          throw new ProviderBatchExpiredError({
            message: "collector batch expired before completion",
            collectorExecution: exec,
            collectorCalls: usageUnknown ? null : totalCalls,
            batchId: ledgerBatchId ?? batchIdOverride,
          });
        };
        // 16.2 / 17.2：完成时刻若已达或超过批次硬截止，必须结算真实调用量并使旧批次失效，禁止返回过期结果
        if (completedAt.getTime() >= pageExpiresAt.getTime()) {
          await throwBatchExpired(true);
        }
        const finalResultExpiresAt = new Date(
          Math.min(pageExpiresAt.getTime(), completedAt.getTime() + 10 * 60_000),
        );
        // R4-04：calls=null 或 attemptCalls=null 时绝不回退为 0 或 recordedPageCalls，严格按 unknown/null 结算与封账。
        const exec = usageUnknown ? "unknown" : "complete";
        const ledgerCalls = usageUnknown ? null : attemptCalls;
        await settleCurrent(exec, ledgerCalls);
        markEnd(null, false);
        const finishOutcome: CollectorFinishOutcome | undefined = await finishLedger(exec, true, true, finalData, ledgerCalls, {
          resultPayload: finalData,
          expiresAt: finalResultExpiresAt,
          configVersion,
          observedAt,
        });
        if (this.ledger !== undefined) {
          switch (finishOutcome) {
            case "collected":
              break;
            case "applied":
              Object.defineProperty(combined, "collector_cache_state", {
                value: "applied",
                enumerable: false,
                configurable: true,
              });
              if (pendingPersistenceError !== null) {
                throw pendingPersistenceError;
              }
              return combined;
            case "expired":
              await throwBatchExpired(false);
              break;
            case "stale_attempt":
              throw new ProviderStaleAttemptError({
                message: "collector attempt lost ownership before completion",
                collectorExecution: exec,
                collectorCalls: usageUnknown ? null : totalCalls,
                batchId: ledgerBatchId ?? batchIdOverride,
              });
            case "failed":
            case "unknown":
            case "not_executed":
            case "deferred":
            case "partial":
            case undefined:
              attachMeta(
                Object.assign(
                  new ProviderHttpError(504, `collector finish unconfirmed: ${finishOutcome ?? "missing"}`),
                  { failureOrigin: "persistence" },
                ),
                exec,
                usageUnknown ? null : totalCalls,
              );
              break;
            default: {
              const _exhaustive: never = finishOutcome;
              attachMeta(
                Object.assign(
                  new ProviderHttpError(504, `collector finish invalid: ${String(_exhaustive)}`),
                  { failureOrigin: "persistence" },
                ),
                exec,
                usageUnknown ? null : totalCalls,
              );
            }
          }
        }
        // 17.2：若结算/落库期间时钟跨过批次硬截止或结果有效期，禁止交付可消费结果。
        const deliverNow = this.now();
        if (deliverNow.getTime() >= finalResultExpiresAt.getTime()) {
          if (this.ledger !== undefined && finishedHandle !== null && typeof this.ledger.expireCollectedResult === "function") {
            await this.ledger.expireCollectedResult(finishedHandle.request_id, finishedHandle.attempt_id, deliverNow).catch(() => undefined);
            await throwBatchExpired(false);
          }
          await throwBatchExpired(true);
        }
        if (pendingPersistenceError !== null) {
          throw pendingPersistenceError;
        }
        return combined;
      }

      const detail = validResponse.error;
      const execution = validResponse.execution;
      const attemptFinalExecution: "none" | "started" | "complete" | "unknown" =
        execution === "unknown" || attemptCalls === null
          ? "unknown"
          : execution === "none" && attemptCalls === 0
            ? "none"
            : execution === "none" ? "started" : execution;
      const rateLimitRecoveryAt = detail?.code === "P_RATE_LIMIT"
        ? resolveRemoteRateLimitResetAt(validResponse.rate_limit, detail.retry_after_ms ?? null, this.now())
        : null;
      await observe({
        keyId: currentHandle?.keyId ?? segmentRequest.key_ref,
        handleId: currentHandle?.handleId ?? null,
        status: currentResult.status,
        success: false,
        rateLimit: validResponse.rate_limit,
        errorCode: detail?.code ?? "N_INVALID_ENVELOPE",
        retryAfterMs: detail?.retry_after_ms ?? null,
        ...(rateLimitRecoveryAt === null ? {} : { resetAt: rateLimitRecoveryAt.toISOString() }),
        execution,
        calls: attemptCalls === null ? null : totalCalls,
      });
      if (execution === "none" && (detail?.code === "COLLECTOR_BUSY" || detail?.code === "COLLECTOR_NOT_READY")) {
        const usageUnknown = attemptCalls === null;
        const sentPages = !usageUnknown && recordedPageCalls > 0;
        const busyExec: "none" | "started" | "unknown" = usageUnknown ? "unknown" : sentPages ? "started" : "none";
        const quotaCalls = usageUnknown ? null : sentPages ? recordedPageCalls : 0;
        markEnd(detail.code, false);
        await finishLedger(busyExec, false, false, null, quotaCalls);
        if (pendingPersistenceError === null && await switchAttempt(busyExec, quotaCalls, "busy")) {
          continue;
        }
        await settleCurrent(busyExec, quotaCalls);
        if (pendingPersistenceError !== null) {
          attachMeta(pendingPersistenceError, busyExec, totalCalls);
        }
        const error = detail.code === "COLLECTOR_BUSY"
          ? new ProviderDataError("collector busy")
          : new ProviderHttpError(currentResult.status === 200 ? 502 : currentResult.status, "collector not ready");
        attachMeta(error, busyExec, totalCalls);
      }
      const segmentCallsForError = attemptCalls === null ? null : totalCalls;
      const effectiveExecution = attemptFinalExecution;
      await settleCurrent(attemptFinalExecution, attemptCalls);
      if (detail?.code === "P_RATE_LIMIT") {
        const error = new ProviderQuotaExceededError(
          rateLimitRecoveryAt ?? new Date(this.now().getTime() + 60_000),
        );
        markEnd("P_RATE_LIMIT", false);
        await finishLedger(effectiveExecution, false, false, null);
        attachMeta(pendingPersistenceError ?? error, effectiveExecution, segmentCallsForError);
      }
      if (detail?.code === "P_TIMEOUT" || detail?.code === "COLLECTOR_TIMEOUT") {
        const error = new ProviderHttpError(504, "collector upstream timeout");
        markEnd(detail.code, true);
        await finishLedger(effectiveExecution, false, false, null);
        attachMeta(pendingPersistenceError ?? error, effectiveExecution, segmentCallsForError);
      }
      if (detail?.code === "P_SERVER_ERROR") {
        const error = new ProviderHttpError(502, "collector upstream server error");
        markEnd("P_SERVER_ERROR", false);
        await finishLedger(effectiveExecution, false, false, null);
        attachMeta(pendingPersistenceError ?? error, effectiveExecution, segmentCallsForError);
      }
      if (detail?.code === "P_UNAUTHORIZED") {
        const error = new ProviderHttpError(401, "collector upstream unauthorized");
        markEnd("P_UNAUTHORIZED", false);
        await finishLedger(effectiveExecution, false, false, null);
        attachMeta(pendingPersistenceError ?? error, effectiveExecution, segmentCallsForError);
      }
      if (detail?.code === "P_INVALID_DATA" || detail?.code === "COLLECTOR_PARSE_ERROR") {
        const error = new ProviderDataError(`collector upstream data error: ${detail.code}`);
        markEnd(detail.code, false);
        await finishLedger(effectiveExecution, false, false, null);
        attachMeta(pendingPersistenceError ?? error, effectiveExecution, segmentCallsForError);
      }
      const error = detail?.code === "COLLECTOR_BUSY"
        ? new ProviderDataError("collector busy")
        : new ProviderHttpError(currentResult.status === 200 ? 502 : currentResult.status, `collector rejected: ${detail?.code ?? "N_INVALID_ENVELOPE"}`);
      markEnd(detail?.code ?? "N_INVALID_ENVELOPE", false);
      await finishLedger(effectiveExecution, false, false, null);
      attachMeta(pendingPersistenceError ?? error, effectiveExecution, segmentCallsForError);
    }
    const execution = attemptCalls === null ? "unknown" : resolveEffectiveExecution(attemptExecution, totalCalls);
    await settleCurrent(execution === "none" ? "none" : execution, attemptCalls);
    markEnd("COLLECTOR_SEGMENT_LIMIT_EXCEEDED", false);
    await finishLedger(execution, false, false, accumulated);
    attachMeta(new ProviderHttpError(504, "collector segment limit exceeded"), execution, attemptCalls === null ? null : totalCalls);
    throw new ProviderHttpError(504, "collector segment limit exceeded");
  }
}

export function resolveEffectiveExecution(
  execution: "none" | "started" | "complete" | "unknown",
  totalCalls: number | null,
): "none" | "started" | "complete" | "unknown" {
  if (execution === "none" && (totalCalls === null || totalCalls > 0)) {
    return totalCalls === null ? "unknown" : "started";
  }
  return execution;
}

export class ProviderErrorFromTransport extends Error {
  readonly unknownSent: boolean;
  readonly connectTimedOut: boolean;
  readonly timedOut: boolean;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "collector transport error", { cause });
    this.name = "ProviderTransportError";
    const name = cause instanceof Error ? cause.name : "";
    const message = cause instanceof Error ? cause.message : String(cause);
    const causeCode = typeof cause === "object" && cause !== null && "cause" in cause
      ? String((cause as { cause?: { code?: unknown } }).cause?.code ?? "")
      : "";
    const code = typeof cause === "object" && cause !== null && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
    const connectTimedOut = (typeof cause === "object" && cause !== null && (cause as { connectTimedOut?: unknown }).connectTimedOut === true)
      || code === "ERR_CONNECT_TIMEOUT"
      || code === "UND_ERR_CONNECT_TIMEOUT"
      || name === "ConnectTimeoutError";
    const explicitClientTimeout = typeof cause === "object" && cause !== null && (cause as { clientTimedOut?: unknown }).clientTimedOut === true;
    const notSentCodes = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET_CERT|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_|ERR_TLS_|ERR_CONNECT_TIMEOUT)/i;
    const aborted = explicitClientTimeout
      || name === "AbortError"
      || name === "TimeoutError"
      || code === "ABORT_ERR"
      || code === "UND_ERR_HEADERS_TIMEOUT"
      || (!connectTimedOut && /timed?\s*out/i.test(message));
    this.connectTimedOut = connectTimedOut;
    this.timedOut = aborted || connectTimedOut;
    this.unknownSent = connectTimedOut ? false : (this.timedOut || !(notSentCodes.test(code) || notSentCodes.test(causeCode)));
  }
}

export function buildCollectorRequest(input: {
  node: CollectorNode;
  provider: CollectorProvider;
  keyRef: string | null;
  job: CollectorJob;
  query: CollectorQuery;
  cursor?: string | null;
  budgetMs?: number;
  maxCalls?: number;
  requestId?: string;
  attemptId?: string;
}): CollectorRequest {
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: input.requestId ?? newUuid(),
    attempt_id: input.attemptId ?? newUuid(),
    node: input.node,
    provider: input.provider,
    key_ref: input.keyRef,
    cursor: input.cursor ?? null,
    budget_ms: input.budgetMs ?? 25_000,
    max_calls: input.maxCalls ?? 10,
    job: input.job,
    query: input.query,
  };
}

function jobForAdapterCall(jobType: string): CollectorJob {
  switch (jobType) {
    case SyncJobType.LiveMatch: return "live";
    case SyncJobType.PostFinishVerify:
    case SyncJobType.StaleRecovery:
    case SyncJobType.ProviderReconcile:
      return "verify";
    default: return "fixtures";
  }
}

export class RemoteAdapter implements ProviderAdapter {
  readonly sourceId: ProviderAdapter["sourceId"];
  readonly provider: ProviderAdapter["provider"];

  private readonly now: () => Date;

  constructor(
    private readonly client: RemoteCollectorClient,
    private readonly source: { source_id: ProviderSourceId; provider: ProviderAdapter["provider"]; key_refs?: readonly string[] },
    now?: () => Date,
  ) {
    this.sourceId = source.source_id;
    this.provider = source.provider;
    this.now = now ?? (() => this.client.clock());
  }

  private keyRef(): string | null {
    return this.source.key_refs?.[0] ?? null;
  }

  private async send(
    job: CollectorJob,
    query: CollectorQuery,
    options: ProviderAdapterCallOptions | undefined,
    timeoutMs?: number,
    pathOverride?: string,
  ): Promise<CollectorResponse> {
    const preflightQuery = validateCollectorQuery(this.source.source_id, job, query);
    if (!preflightQuery.ok) {
      logAndThrowInvalidCollectorQuery(
        this.client["log"],
        this.source.source_id,
        job,
        query,
        preflightQuery.issues.map((item) => item.path),
      );
    }
    const configSnapshot = await this.client.resolveConfigSnapshot();
    const cfg = configSnapshot.body;
    const wiki = job === "champion";
    const taskCapMs = Math.round((wiki ? cfg.wiki_task_timeout_s : cfg.task_timeout_s) * 1000);
    const effectiveTimeoutMs = timeoutMs ?? taskCapMs;
    const startedAtMs = this.now().getTime();
    const deadlineMs = Math.min(startedAtMs + taskCapMs, startedAtMs + effectiveTimeoutMs);
    let enteredCollect = false;
    let routeSelection: (RouteSelectionResult & { hasSelectorMetadata?: boolean }) | null = null;
    let initialAttempt: RemoteAttemptReservation | undefined;
    try {
      const remainingBeforeSelect = deadlineMs - this.now().getTime();
      if (remainingBeforeSelect <= 0) {
        throw new ProviderHttpError(504, "collector task timeout");
      }
      routeSelection = await this.client.resolveRoute(this.source.source_id, job, {
        taskRemainingMs: remainingBeforeSelect,
      });
      const remainingBeforeReserve = deadlineMs - this.now().getTime();
      if (remainingBeforeReserve <= 0) {
        throw new ProviderHttpError(504, "collector task timeout");
      }
      const selected = await options?.beforeRequest?.({
        node: routeSelection.node,
        allowedKeyRefs: routeSelection.allowed_key_refs,
      });
      const keyRef = typeof selected === "string" && selected.length > 0
        ? selected
        : selected !== null && typeof selected === "object" && "keyId" in selected && typeof selected.keyId === "string"
          ? selected.keyId
          : (routeSelection.allowed_key_refs !== null
            ? (routeSelection.allowed_key_refs[0] ?? null)
            : this.keyRef());
      if (
        routeSelection.allowed_key_refs !== null
        && (keyRef === null || !routeSelection.allowed_key_refs.includes(keyRef))
      ) {
        throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(this.now().getTime() + 60_000));
      }
      const reserved = selected !== null && typeof selected === "object" && "reserved" in selected && typeof selected.reserved === "number"
        ? Math.max(1, selected.reserved)
        : 10;
      initialAttempt = selected !== null && typeof selected === "object" && "handleId" in selected && typeof selected.handleId === "string"
        ? {
            handleId: selected.handleId,
            keyId: typeof selected.keyId === "string" ? selected.keyId : keyRef ?? "",
            reserved,
            ...(Array.isArray(selected.buckets) ? { buckets: selected.buckets } : {}),
            ...("windowEndsAt" in selected && selected.windowEndsAt instanceof Date ? { windowEndsAt: selected.windowEndsAt } : {}),
            ...("reservedAt" in selected && selected.reservedAt instanceof Date ? { reservedAt: selected.reservedAt } : {}),
          }
        : undefined;
      const request = buildCollectorRequest({
        node: routeSelection.node,
        provider: this.source.source_id,
        keyRef,
        job,
        query,
        budgetMs: Math.max(1, deadlineMs - this.now().getTime()),
        maxCalls: reserved,
      });
      const validatedEnvelope = validateCollectorRequest(request);
      if (!validatedEnvelope.ok) {
        logAndThrowInvalidCollectorQuery(
          this.client["log"],
          this.source.source_id,
          job,
          query,
          validatedEnvelope.issues.map((item) => item.path),
          { request_id: request.request_id, attempt_id: request.attempt_id },
        );
      }
      const path = pathOverride ?? (job === "live" ? "/internal/v1/live"
        : job === "verify" || job === "fixtures" ? "/internal/v1/fixtures"
        : job === "teams" ? "/internal/v1/teams"
        : job === "champion" ? "/internal/v1/champion"
        : "/internal/v1/search");
      enteredCollect = true;
      const dispatchCtx = activeCollectorContext();
      const pureQuery = isPureQueryJob(job);
      const consumer = pureQuery ? "query" : (dispatchCtx?.consumer ?? "fixture_sync");
      const jobType = dispatchCtx?.jobType ?? options?.jobType ?? defaultJobTypeForJob(job);
      const seasonId = dispatchCtx?.seasonId ?? inferSeasonIdFromQuery(query, new Date(startedAtMs));
      const response = await this.client.collect(routeSelection.node, path, request, effectiveTimeoutMs, {
        startedAtMs,
        deadlineMs,
        trialId: routeSelection.trial_id,
        dispatchToken: routeSelection.token,
        allowedKeyRefs: routeSelection.allowed_key_refs,
        ...(routeSelection.hasSelectorMetadata ? {
          routeEpoch: routeSelection.route_epoch,
          expectedConfigVersion: routeSelection.config_version,
        } : {}),
        configSnapshot,
        consumer,
        jobType,
        seasonId,
        ...(dispatchCtx?.syncContext === undefined ? {} : { syncContext: dispatchCtx.syncContext }),
        ...(dispatchCtx?.mappingVersion === undefined ? {} : { mappingVersion: dispatchCtx.mappingVersion }),
        matchVersion: dispatchCtx?.matchVersion ?? null,
        ...(dispatchCtx?.duePollBatchId === undefined ? {} : { duePollBatchId: dispatchCtx.duePollBatchId }),
        ...(dispatchCtx?.duePollRole === undefined ? {} : { duePollRole: dispatchCtx.duePollRole }),
        ...(dispatchCtx?.duePollTargets === undefined ? {} : { duePollTargets: dispatchCtx.duePollTargets }),
        ...(dispatchCtx?.duePollAwaitFallback === undefined ? {} : { duePollAwaitFallback: dispatchCtx.duePollAwaitFallback }),
        ...(dispatchCtx?.duePollDeadlineAt === undefined ? {} : { duePollDeadlineAt: dispatchCtx.duePollDeadlineAt }),
        ...(initialAttempt ? { initialAttempt } : {}),
        ...(options?.reserveAttempt ? { reserveAttempt: options.reserveAttempt } : {}),
        ...(options?.settleAttempt ? { settleAttempt: options.settleAttempt } : {}),
        ...(options?.onAttemptSettled ? { onAttemptSettled: options.onAttemptSettled } : {}),
        ...(options?.reserveBucketsInTx ? { reserveBucketsInTx: options.reserveBucketsInTx } : {}),
        ...(options?.releaseBucketsInTx ? { releaseBucketsInTx: options.releaseBucketsInTx } : {}),
        ...(options?.onRemoteResponse ? { onRemoteResponse: options.onRemoteResponse } : {}),
        ...(options?.reserveExtraAttempt ? { reserveExtraAttempt: options.reserveExtraAttempt } : {}),
      });
      if (options?.settleAttempt === undefined) {
        await options?.onRemoteResult?.(response.calls, response.execution);
      }
      return response;
    } catch (error) {
      if (routeSelection !== null && !enteredCollect) {
        await this.client.settleUnenteredDispatch(routeSelection.node, routeSelection.token, "not_executed");
      }
      const execution = typeof error === "object" && error !== null && "collectorExecution" in error
        ? (error as { collectorExecution?: "none" | "started" | "complete" | "unknown" }).collectorExecution ?? "unknown"
        : "none";
      const calls = typeof error === "object" && error !== null && "collectorCalls" in error
        ? (error as { collectorCalls?: number | null }).collectorCalls ?? null
        : null;
      if (options?.settleAttempt === undefined) {
        await options?.onRemoteResult?.(calls, execution);
      } else if (initialAttempt !== undefined && !enteredCollect) {
        try {
          await options.settleAttempt?.(initialAttempt.handleId, { execution: "none", calls: 0 });
        } catch { /* idempotent settle failure ignored */ }
      }
      throw error;
    }
  }

  private leagueQuery(league: ProviderAdapterLeague, mode: "season" | "range", from?: string, to?: string): CollectorQuery {
    return buildLeagueCollectorQuery(this.source.source_id, league, { mode, from, to });
  }

  async fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    const job = jobForAdapterCall(options?.jobType ?? SyncJobType.FutureSchedule);
    const response = await this.send(job, this.leagueQuery(league, "season"), options);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector fixtures data must be array");
    return this.stampFixtures(response.data as ApiFootballFixture[], response, job);
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const job = jobForAdapterCall(options?.jobType ?? SyncJobType.FutureSchedule);
    const response = await this.send(job, this.leagueQuery(league, "range", dateFrom, dateTo), options);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector fixtures data must be array");
    return this.stampFixtures(response.data as ApiFootballFixture[], response, job);
  }

  async fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]> {
    const response = await this.send("teams", this.leagueQuery(league, "season"), options);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector teams data must be array");
    return response.data as ApiFootballTeam[];
  }

  async fetchFixtureById(
    eventId: string,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
  ): Promise<ApiFootballFixture | null> {
    const query = buildLeagueCollectorQuery(this.source.source_id, league, { event_id: eventId });
    const response = await this.send("verify", query, options, undefined, "/internal/v1/match");
    if (response.data === null) {
      this.stampFixtures([], response, "verify");
      return null;
    }
    if (typeof response.data !== "object" || Array.isArray(response.data)) {
      throw new ProviderDataError("collector match data must be object or null");
    }
    return this.stampFixtures([response.data as ApiFootballFixture], response, "verify")[0] ?? null;
  }

  /** 远程账本模式把逻辑尝试回执贴到每条 fixture。本地模式保持原对象。空列表也会挂不可枚举回执。 */
  private stampFixtures(
    rows: readonly ApiFootballFixture[],
    response: CollectorResponse,
    job: CollectorJob,
  ): ApiFootballFixture[] {
    if (!this.client.usesLedger()) return [...rows];
    if (response.request_id.length === 0 || response.attempt_id.length === 0) return [...rows];
    const cacheState = (response as { collector_cache_state?: "collected" | "applied" }).collector_cache_state;
    const syncContext = activeCollectorContext()?.syncContext;
    const collector_receipt = {
      ...(syncContext == null ? {} : { sync_context: syncContext }),
      request_id: response.request_id,
      attempt_id: response.attempt_id,
      job,
      ...(typeof response.observed_at === "string" && response.observed_at.length > 0 ? { observed_at: response.observed_at } : {}),
      ...(cacheState === "collected" || cacheState === "applied" ? { cache_state: cacheState } : {}),
    };
    const stamped = rows.map((row) => ({ ...row, collector_receipt }));
    attachCollectorReceiptToArray(stamped, collector_receipt);
    if (rows.length === 0 && !isPureQueryJob(job)) {
      recordEmptyCollectorReceipt(collector_receipt);
    }
    return stamped;
  }
}

/** 国内冠军查询统一走远程 collector；仅在本地模式直接调用 Wikidata。 */
export async function fetchWikidataChampionViaCollector(
  client: RemoteCollectorClient,
  input: { league_id: string; season_id: string; node?: CollectorNode; timeoutMs?: number },
): Promise<WikidataChampionResult> {
  const query: CollectorQuery = { league_id: input.league_id, season_id: input.season_id };
  const preflightChampion = validateCollectorQuery("wikidata", "champion", query);
  if (!preflightChampion.ok) {
    logAndThrowInvalidCollectorQuery(client["log"], "wikidata", "champion", query, preflightChampion.issues.map((i) => i.path));
  }
  const configSnapshot = await client.resolveConfigSnapshot();
  const taskCapMs = Math.round(configSnapshot.body.wiki_task_timeout_s * 1000);
  const startedAtMs = client.clock().getTime();
  const parentMs = input.timeoutMs ?? taskCapMs;
  const deadlineMs = Math.min(startedAtMs + taskCapMs, startedAtMs + parentMs);
  const routeSelection = input.node === undefined
    ? await client.resolveRoute("wikidata", "champion", {
        taskRemainingMs: Math.max(0, deadlineMs - client.clock().getTime()),
      })
    : null;
  const node = input.node ?? routeSelection!.node;
  let enteredCollect = false;
  try {
    const request = buildCollectorRequest({
      node,
      provider: "wikidata",
      keyRef: null,
      job: "champion",
      query,
      budgetMs: Math.max(1, deadlineMs - client.clock().getTime()),
      maxCalls: 1,
    });
    const validatedEnvelope = validateCollectorRequest(request);
    if (!validatedEnvelope.ok) {
      logAndThrowInvalidCollectorQuery(
        client["log"],
        "wikidata",
        "champion",
        query,
        validatedEnvelope.issues.map((i) => i.path),
        { request_id: request.request_id, attempt_id: request.attempt_id },
      );
    }
    enteredCollect = true;
    const response = await client.collect(node, "/internal/v1/champion", request, parentMs, {
      startedAtMs,
      deadlineMs,
      configSnapshot,
      trialId: routeSelection?.trial_id ?? null,
      dispatchToken: routeSelection?.token ?? null,
      ...(routeSelection ? {
        allowedKeyRefs: routeSelection.allowed_key_refs,
        routeEpoch: routeSelection.route_epoch,
        expectedConfigVersion: routeSelection.config_version,
      } : {}),
    });
    if (response.data === null || typeof response.data !== "object" || Array.isArray(response.data)) {
      throw new ProviderDataError("collector champion data invalid");
    }
    return response.data as WikidataChampionResult;
  } catch (error) {
    if (routeSelection !== null && !enteredCollect) {
      await client.settleUnenteredDispatch(routeSelection.node, routeSelection.token, "not_executed");
    }
    throw error;
  }
}

export async function searchTeamViaCollector(
  client: RemoteCollectorClient,
  input: { node?: CollectorNode; league: ProviderAdapterLeague; name: string; timeoutMs?: number; keyRef?: string | null; provider?: CollectorProvider },
): Promise<readonly ApiFootballTeam[]> {
  const provider = input.provider ?? "bsd";
  const query = buildLeagueCollectorQuery(provider, input.league, { type: "team", name: input.name });
  const preflightSearch = validateCollectorQuery(provider, "search", query);
  if (!preflightSearch.ok) {
    logAndThrowInvalidCollectorQuery(
      client["log"],
      provider,
      "search",
      query,
      preflightSearch.issues.map((item) => item.path),
    );
  }
  const configSnapshot = await client.resolveConfigSnapshot();
  const taskCapMs = Math.round(configSnapshot.body.task_timeout_s * 1000);
  const startedAtMs = client.clock().getTime();
  const parentMs = input.timeoutMs ?? taskCapMs;
  const deadlineMs = Math.min(startedAtMs + taskCapMs, startedAtMs + parentMs);
  const initialKeyRef = input.keyRef ?? client.defaultKeyRef(provider);
  if (initialKeyRef === null) throw new ProviderDataError(`collector key_ref missing for search provider ${provider}`);
  const routeSelection = input.node === undefined
    ? await client.resolveRoute(provider, "search", {
        taskRemainingMs: Math.max(0, deadlineMs - client.clock().getTime()),
      })
    : null;
  const node = input.node ?? routeSelection!.node;
  let enteredCollect = false;
  try {
    let keyRef: string | null = initialKeyRef;
    if (routeSelection !== null && routeSelection.allowed_key_refs !== null) {
      if (input.keyRef !== undefined && input.keyRef !== null) {
        if (!routeSelection.allowed_key_refs.includes(input.keyRef)) {
          throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(client.clock().getTime() + 60_000));
        }
        keyRef = input.keyRef;
      } else {
        keyRef = routeSelection.allowed_key_refs.includes(initialKeyRef)
          ? initialKeyRef
          : (routeSelection.allowed_key_refs[0] ?? null);
        if (keyRef === null) {
          throw new ProviderBudgetDeferredError("provider_key_unavailable", new Date(client.clock().getTime() + 60_000));
        }
      }
    }
    const request = buildCollectorRequest({
      node,
      provider,
      keyRef,
      job: "search",
      query,
      budgetMs: Math.max(1, deadlineMs - client.clock().getTime()),
      maxCalls: 3,
    });
    const validatedSearch = validateCollectorRequest(request);
    if (!validatedSearch.ok) {
      logAndThrowInvalidCollectorQuery(
        client["log"],
        provider,
        "search",
        query,
        validatedSearch.issues.map((item) => item.path),
        { request_id: request.request_id, attempt_id: request.attempt_id },
      );
    }
    enteredCollect = true;
    const response = await client.collect(node, "/internal/v1/search", request, parentMs, {
      startedAtMs,
      deadlineMs,
      configSnapshot,
      trialId: routeSelection?.trial_id ?? null,
      dispatchToken: routeSelection?.token ?? null,
      ...(routeSelection ? {
        allowedKeyRefs: routeSelection.allowed_key_refs,
        routeEpoch: routeSelection.route_epoch,
        expectedConfigVersion: routeSelection.config_version,
      } : {}),
    });
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector search data invalid");
    return response.data as ApiFootballTeam[];
  } catch (error) {
    if (routeSelection !== null && !enteredCollect) {
      await client.settleUnenteredDispatch(routeSelection.node, routeSelection.token, "not_executed");
    }
    throw error;
  }
}

/** 保留本地模式 Wikidata 调用出口，便于 provider-factory 分支。 */
export async function fetchWikidataLocal(input: { league_id: string; season_id: string; timeoutMs?: number }): Promise<WikidataChampionResult> {
  return fetchWikidataChampion(input);
}
