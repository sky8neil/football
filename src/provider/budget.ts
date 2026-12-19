import { SyncJobType } from "../domain/enums.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { ProviderError } from "./http.js";
import type { ProviderSource, ProviderSourceId } from "./sources.js";
import { isManualKeyDisabled, ProviderStatePersistenceError, type ProviderKeyState, type ProviderKeyStateStore } from "./key-pool.js";

export type ProviderBudgetJob =
  | typeof SyncJobType.PostFinishVerify
  | typeof SyncJobType.LiveMatch
  | typeof SyncJobType.NearMatch
  | typeof SyncJobType.FutureSchedule
  | typeof SyncJobType.FullScheduleVerify
  | typeof SyncJobType.ProviderReconcile
  | typeof SyncJobType.StaleRecovery;
type OpenFootPool = typeof SyncJobType.PostFinishVerify | typeof SyncJobType.StaleRecovery | typeof SyncJobType.ProviderReconcile;
type BudgetLimitReason = "hour_limit" | "day_limit" | "month_limit";

export class ProviderBudgetDeniedError extends ProviderError {
  constructor(readonly reason: string) {
    super("PROVIDER_BUDGET_DENIED", `provider budget denied: ${reason}`);
    this.name = "ProviderBudgetDeniedError";
  }
}

/** 本地额度拒绝：携带可实际等待的额度重置时间，供上层写 deferred 而非空数据成功。 */
export class ProviderBudgetDeferredError extends ProviderBudgetDeniedError {
  readonly retry_at: Date;
  constructor(reason: string, retryAt: Date) {
    super(reason);
    this.name = "ProviderBudgetDeferredError";
    this.retry_at = new Date(retryAt);
  }
}

export interface ProviderUsageBucket {
  source_id: ProviderSourceId;
  bucket_type: "minute" | "hour" | "day" | "month";
  bucket_key: string;
  bucket_start: Date;
  key_id?: string;
  league_id?: string;
  pool?: OpenFootPool;
  /** 仅用于事务内上限校验；写入账本句柄时需剥离以保持旧格式兼容。 */
  limit?: number | null;
}

export class ProviderQuotaConflictError extends Error {
  constructor(
    public readonly reason: string = "minute_limit",
    public readonly retryAt?: Date,
  ) {
    super(`collector quota conflict: ${reason}`);
    this.name = "ProviderQuotaConflictError";
  }
}

export function stripBucketLimits(buckets: readonly ProviderUsageBucket[]): ProviderUsageBucket[] {
  return buckets.map((bucket) => ({
    source_id: bucket.source_id,
    bucket_type: bucket.bucket_type,
    bucket_key: bucket.bucket_key,
    bucket_start: bucket.bucket_start instanceof Date ? bucket.bucket_start : new Date(bucket.bucket_start),
    ...(bucket.key_id === undefined ? {} : { key_id: bucket.key_id }),
    ...(bucket.league_id === undefined ? {} : { league_id: bucket.league_id }),
    ...(bucket.pool === undefined ? {} : { pool: bucket.pool }),
  }));
}

export interface ProviderUsageStore {
  reserve(bucket: ProviderUsageBucket, limit: number, now: Date): Promise<boolean>;
  release(bucket: ProviderUsageBucket): Promise<void>;
  read(bucket: ProviderUsageBucket): Promise<number>;
  /** 使用调用方的 PG 事务查询器增减窗口计数，不单独提交。 */
  reserveBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<boolean>;
  releaseBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<void>;
}

export type ProviderBudgetDecision =
  | { allowed: true; minute_used: number; daily_used: number; daily_limit: number; key_id: string }
  | { allowed: false; reason: "source_unconfigured" | "minute_limit" | "hour_limit" | "day_limit" | "month_limit" | "provider_quota" | "provider_cooldown"; key_id?: string; retry_at?: Date };

const PRIORITY_SHARE: Record<ProviderBudgetJob, number> = {
  [SyncJobType.PostFinishVerify]: 0.85,
  [SyncJobType.LiveMatch]: 0.9,
  [SyncJobType.NearMatch]: 0.7,
  [SyncJobType.FutureSchedule]: 0.5,
  [SyncJobType.FullScheduleVerify]: 0.5,
  [SyncJobType.ProviderReconcile]: 0.5,
  [SyncJobType.StaleRecovery]: 0.85,
};

function openFootPool(job: ProviderBudgetJob): OpenFootPool | undefined {
  return job === SyncJobType.PostFinishVerify || job === SyncJobType.StaleRecovery || job === SyncJobType.ProviderReconcile ? job : undefined;
}

function openFootPoolLimit(cap: number, pool: OpenFootPool): number {
  const window = Math.floor(cap * 0.6);
  const recovery = Math.floor(cap * 0.1);
  return pool === SyncJobType.PostFinishVerify ? window : pool === SyncJobType.StaleRecovery ? recovery : cap - window - recovery;
}

function makeBucket(
  sourceId: ProviderSourceId,
  bucketType: ProviderUsageBucket["bucket_type"],
  key: string,
  start: Date,
  keyId?: string,
): ProviderUsageBucket {
  return { source_id: sourceId, bucket_type: bucketType, bucket_key: key, bucket_start: start, ...(keyId ? { key_id: keyId } : {}) };
}

function minuteBucket(sourceId: ProviderSourceId, now: Date, keyId?: string): ProviderUsageBucket {
  const start = new Date(now);
  start.setUTCSeconds(0, 0);
  return makeBucket(sourceId, "minute", start.toISOString().slice(0, 16), start, keyId);
}

function hourBucket(sourceId: ProviderSourceId, now: Date): ProviderUsageBucket {
  const start = new Date(now);
  start.setUTCMinutes(0, 0, 0);
  return makeBucket(sourceId, "hour", start.toISOString().slice(0, 13), start);
}

function dayBucket(source: ProviderSource, now: Date, leagueId?: string): ProviderUsageBucket {
  let key: string;
  if (source.day_boundary === "utc") {
    key = now.toISOString().slice(0, 10);
  } else {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    key = `${fields.year}-${fields.month}-${fields.day}`;
  }
  return {
    ...makeBucket(source.source_id, "day", key, new Date(`${key}T00:00:00.000Z`)),
    ...(leagueId ? { league_id: leagueId } : {}),
  };
}

function monthBucket(sourceId: ProviderSourceId, now: Date): ProviderUsageBucket {
  const key = now.toISOString().slice(0, 7);
  return makeBucket(sourceId, "month", key, new Date(`${key}-01T00:00:00.000Z`));
}

function nextMinuteStart(now: Date): Date {
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(next.getUTCMinutes() + 1);
  return next;
}

function nextHourStart(now: Date): Date {
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  next.setUTCHours(next.getUTCHours() + 1);
  return next;
}

function nextMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function nextDayStart(source: ProviderSource, now: Date): Date {
  if (source.day_boundary === "utc") {
    const next = new Date(now);
    next.setUTCHours(24, 0, 0, 0);
    return next;
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(Date.UTC(
    Number(fields.year),
    Number(fields.month) - 1,
    Number(fields.day) + 1,
  ) - 8 * 60 * 60 * 1000);
}

function providerStateKey(sourceId: ProviderSourceId, keyId?: string): string {
  return sourceId === "fd" && keyId ? `${sourceId}:${keyId}` : sourceId;
}

type BudgetBlockingReason = BudgetLimitReason | "minute_limit" | "provider_quota" | "provider_cooldown";

function pickLatestBlocking<T extends string>(
  blocks: ReadonlyArray<{ reason: T; retry_at: Date }>,
): { reason: T; retry_at: Date } | undefined {
  let best: { reason: T; retry_at: Date } | undefined;
  for (const block of blocks) {
    if (best === undefined) {
      best = block;
      continue;
    }
    const diff = block.retry_at.getTime() - best.retry_at.getTime();
    if (diff > 0 || (diff === 0 && block.reason < best.reason)) best = block;
  }
  return best;
}

export class InMemoryProviderUsageStore implements ProviderUsageStore {
  private readonly counters = new Map<string, number>();

  async reserve(bucket: ProviderUsageBucket, limit: number): Promise<boolean> {
    const key = usageBucketId(bucket);
    const value = this.counters.get(key) ?? 0;
    if (value >= limit) return false;
    this.counters.set(key, value + 1);
    return true;
  }

  async release(bucket: ProviderUsageBucket): Promise<void> {
    const key = usageBucketId(bucket);
    this.counters.set(key, Math.max(0, (this.counters.get(key) ?? 0) - 1));
  }

  async read(bucket: ProviderUsageBucket): Promise<number> {
    return this.counters.get(usageBucketId(bucket)) ?? 0;
  }

  async reserveBucketsInTx(_txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<boolean> {
    const count = Math.max(0, Math.floor(units));
    if (count === 0) return true;
    const sorted = [...buckets].sort((a, b) => usageBucketId(a).localeCompare(usageBucketId(b)));
    // 先全量校验受限桶余量，任一不足即拒绝，禁止部分递增。
    for (const bucket of sorted) {
      if (bucket.limit === null || bucket.limit === undefined) continue;
      const key = usageBucketId(bucket);
      const used = this.counters.get(key) ?? 0;
      if (used + count > bucket.limit) return false;
    }
    for (const bucket of sorted) {
      const key = usageBucketId(bucket);
      this.counters.set(key, (this.counters.get(key) ?? 0) + count);
    }
    return true;
  }

  async releaseBucketsInTx(_txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<void> {
    const count = Math.max(0, Math.floor(units));
    if (count === 0) return;
    const sorted = [...buckets].sort((a, b) => usageBucketId(a).localeCompare(usageBucketId(b)));
    for (const bucket of sorted) {
      const key = usageBucketId(bucket);
      this.counters.set(key, Math.max(0, (this.counters.get(key) ?? 0) - count));
    }
  }
}

export function usageBucketId(bucket: ProviderUsageBucket): string {
  const keyPart = bucket.key_id ? `_${bucket.key_id.replace(/[^a-zA-Z0-9]/g, "")}` : "";
  const leaguePart = bucket.league_id ? `_league_${bucket.league_id.replace(/[^a-zA-Z0-9]/g, "")}` : "";
  const poolPart = bucket.pool ? `_pool_${bucket.pool}` : "";
  return `provider_usage_${bucket.source_id}_${bucket.bucket_type}${keyPart}${leaguePart}${poolPart}_${bucket.bucket_key.replace(/[^0-9]/g, "")}`;
}

export class ProviderBudget {
  private readonly sources = new Map<ProviderSourceId, ProviderSource>();
  private readonly blockedUntil = new Map<string, number>();
  /**
   * 余额与重置时间独立存储；只有上游明确给出余额时才写 count，缺失不推断为 0。
   * resetKind 区分上游明确重置点与本地无头估算的 60 秒，避免估算时间覆盖明确点。
   */
  private readonly observedRemaining = new Map<string, {
    count: number | null;
    reset_at: number;
    resetKind: "upstream" | "estimated";
  }>();
  /** 派发时读到的 source:<id> updated_at。兼容未传 handleId 的调用方。 */
  private readonly sourceDispatchVersion = new Map<string, Date | null>();
  /** R4-14：每次尝试按 handleId 隔离来源状态版本，互不覆盖。 */
  private readonly sourceDispatchByHandle = new Map<string, { sourceId: ProviderSourceId; observedUpdatedAt: Date | null }>();
  /** 持久化失败后的本地紧急暂停；重试落库成功前拒绝该来源派发。 */
  private readonly persistencePausedSources = new Map<ProviderSourceId, {
    generation: number;
    timer: ReturnType<typeof setTimeout> | null;
    pendingState: ProviderKeyState | null;
    pendingObserved: Date | null;
    handleId?: string;
  }>();
  private persistenceGeneration = 0;
  private readonly retryDelayMs: number;

  private readonly keyStateStore: ProviderKeyStateStore | undefined;

  constructor(
    sources: readonly ProviderSource[],
    private readonly store: ProviderUsageStore,
    private readonly log?: (entry: Record<string, unknown>) => void,
    options: { keyStateStore?: ProviderKeyStateStore; retryDelayMs?: number } = {},
  ) {
    for (const source of sources) this.sources.set(source.source_id, source);
    this.keyStateStore = options.keyStateStore;
    this.retryDelayMs = Math.max(10, options.retryDelayMs ?? 5_000);
  }

  isSourcePersistencePaused(sourceId: ProviderSourceId): boolean {
    return this.persistencePausedSources.has(sourceId);
  }

  pauseSourceForPersistenceFailure(sourceId: ProviderSourceId, reason: string, now = new Date()): void {
    this.pauseSource(sourceId, new Date(now.getTime() + 60_000), reason);
    this.scheduleSourcePersistenceRetry(sourceId, null, null, new Error(reason));
  }

  private scheduleSourcePersistenceRetry(
    sourceId: ProviderSourceId,
    pendingState: ProviderKeyState | null,
    pendingObserved: Date | null,
    error: unknown,
    handleId?: string,
    attempt = 0,
  ): void {
    const existing = this.persistencePausedSources.get(sourceId);
    if (existing?.timer !== null && existing?.timer !== undefined) {
      clearTimeout(existing.timer);
    }
    this.persistenceGeneration += 1;
    const generation = this.persistenceGeneration;
    this.log?.({
      level: "error",
      event: "provider_source_state_persist_failed",
      diag_code: "DIAG_PROVIDER_SOURCE_STATE_PERSIST_FAILED",
      source_id: sourceId,
      attempt,
      message: error instanceof Error ? error.message : String(error),
    });
    const entry = {
      generation,
      timer: null as ReturnType<typeof setTimeout> | null,
      pendingState,
      pendingObserved,
      ...(handleId === undefined ? {} : { handleId }),
    };
    this.persistencePausedSources.set(sourceId, entry);
    if (this.keyStateStore === undefined) return;
    const store = this.keyStateStore;
    const delay = Math.min(30_000, this.retryDelayMs * 2 ** Math.min(4, attempt));
    const timer = setTimeout(() => {
      const current = this.persistencePausedSources.get(sourceId);
      if (current === undefined || current.generation !== generation) return;
      current.timer = null;
      const runRetry = async () => {
        if (current.pendingState !== null) {
          const saved = await store.save(current.pendingState, current.pendingObserved);
          if (saved && current.handleId !== undefined && this.sourceDispatchByHandle.has(current.handleId)) {
            this.sourceDispatchByHandle.set(current.handleId, {
              sourceId,
              observedUpdatedAt: new Date(current.pendingState.updated_at),
            });
          } else if (saved && current.handleId === undefined && this.sourceDispatchVersion.has(sourceId)) {
            this.sourceDispatchVersion.set(sourceId, new Date(current.pendingState.updated_at));
          }
        } else {
          await store.get(`source:${sourceId}`);
        }
      };
      void runRetry().then(() => {
        const latest = this.persistencePausedSources.get(sourceId);
        if (latest !== undefined && latest.generation === generation) {
          this.persistencePausedSources.delete(sourceId);
        }
      }).catch((retryError) => {
        const latest = this.persistencePausedSources.get(sourceId);
        if (latest !== undefined && latest.generation === generation) {
          this.scheduleSourcePersistenceRetry(sourceId, pendingState, pendingObserved, retryError, handleId, attempt + 1);
        }
      });
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
    entry.timer = timer;
  }

  private async persistedSourceBlocked(sourceId: ProviderSourceId, now: Date): Promise<number | undefined> {
    if (this.keyStateStore === undefined) return undefined;
    let state: ProviderKeyState | null;
    try {
      state = await this.keyStateStore.get(`source:${sourceId}`);
    } catch (error) {
      this.pauseSource(sourceId, new Date(now.getTime() + 60_000), "persistence_outage");
      this.scheduleSourcePersistenceRetry(sourceId, null, null, error);
      throw new ProviderStatePersistenceError("failed to read provider source state", {
        sourceId,
        cause: error,
      });
    }
    if (state?.status === "cooldown" && state.cooldown_until !== null && now.getTime() < state.cooldown_until.getTime()) {
      return state.cooldown_until.getTime();
    }
    return undefined;
  }

  /** 仍生效的内存阻塞。过期项删掉并视为不存在，避免短路掉更长的来源冷却。 */
  private activeMemoryBlock(stateKey: string, now: Date): number | undefined {
    const value = this.blockedUntil.get(stateKey);
    if (value === undefined) return undefined;
    if (!(Number.isFinite(value) && value > now.getTime())) {
      this.blockedUntil.delete(stateKey);
      return undefined;
    }
    return value;
  }

  private async effectiveBlockedUntil(
    sourceId: ProviderSourceId,
    keyId: string | undefined,
    now: Date,
  ): Promise<number | undefined> {
    if (this.isSourcePersistencePaused(sourceId)) {
      throw new ProviderStatePersistenceError("provider source paused due to persistence outage", { sourceId });
    }
    const keyMemoryKey = providerStateKey(sourceId, keyId);
    const sourceMemoryKey = providerStateKey(sourceId);
    const memKey = this.activeMemoryBlock(keyMemoryKey, now);
    const memSource = keyMemoryKey === sourceMemoryKey ? memKey : this.activeMemoryBlock(sourceMemoryKey, now);
    const persisted = await this.persistedSourceBlocked(sourceId, now);
    let max: number | undefined;
    for (const value of [memKey, memSource, persisted]) {
      if (value === undefined) continue;
      if (max === undefined || value > max) max = value;
    }
    return max;
  }

  /** 派发时记下 source_state_version。关联 handleId 后只属于本次尝试。 */
  async observeSourceDispatch(sourceId: ProviderSourceId, handleId?: string): Promise<void> {
    if (handleId !== undefined) {
      if (this.sourceDispatchByHandle.has(handleId)) return;
      if (this.keyStateStore === undefined) {
        this.sourceDispatchByHandle.set(handleId, { sourceId, observedUpdatedAt: null });
        return;
      }
      let state: ProviderKeyState | null;
      try {
        state = await this.keyStateStore.get(`source:${sourceId}`);
      } catch (error) {
        this.pauseSourceForPersistenceFailure(sourceId, "persistence_outage");
        throw new ProviderStatePersistenceError("failed to read provider source state", { sourceId, cause: error });
      }
      this.sourceDispatchByHandle.set(handleId, {
        sourceId,
        observedUpdatedAt: state ? new Date(state.updated_at) : null,
      });
      return;
    }
    if (this.sourceDispatchVersion.has(sourceId)) return;
    if (this.keyStateStore === undefined) {
      this.sourceDispatchVersion.set(sourceId, null);
      return;
    }
    let state: ProviderKeyState | null;
    try {
      state = await this.keyStateStore.get(`source:${sourceId}`);
    } catch (error) {
      this.pauseSourceForPersistenceFailure(sourceId, "persistence_outage");
      throw new ProviderStatePersistenceError("failed to read provider source state", { sourceId, cause: error });
    }
    this.sourceDispatchVersion.set(sourceId, state ? new Date(state.updated_at) : null);
  }

  endSourceDispatch(sourceId: ProviderSourceId, handleId?: string): void {
    if (handleId !== undefined) {
      this.sourceDispatchByHandle.delete(handleId);
      return;
    }
    this.sourceDispatchVersion.delete(sourceId);
  }

  async blockSource(
    sourceId: ProviderSourceId,
    until: Date,
    providerCode: string | null,
    keyId: string | undefined,
    now: Date,
    handleId?: string,
  ): Promise<void> {
    this.pauseSource(sourceId, until, providerCode, keyId);
    if (this.keyStateStore === undefined) return;
    const stateKey = `source:${sourceId}`;
    let current: ProviderKeyState | null = null;
    try {
      current = await this.keyStateStore.get(stateKey);
    } catch (error) {
      const fallbackObserved = handleId !== undefined && this.sourceDispatchByHandle.has(handleId)
        ? (this.sourceDispatchByHandle.get(handleId)?.observedUpdatedAt ?? null)
        : this.sourceDispatchVersion.has(sourceId)
          ? (this.sourceDispatchVersion.get(sourceId) ?? null)
          : null;
      const fallbackNext: ProviderKeyState = {
        key_id: stateKey,
        status: "cooldown",
        cooldown_until: until,
        network_errors: 0,
        last_error_code: providerCode ?? "rate_limit",
        updated_at: now,
      };
      this.scheduleSourcePersistenceRetry(sourceId, fallbackNext, fallbackObserved, error, handleId);
      throw new ProviderStatePersistenceError("failed to read provider source state", { sourceId, cause: error });
    }
    if (current?.status === "invalid" || current?.status === "disabled" || (current !== null && isManualKeyDisabled(current))) {
      return;
    }
    let cooldown = until;
    if (current?.cooldown_until && current.cooldown_until.getTime() > cooldown.getTime()) {
      cooldown = current.cooldown_until;
    }
    const observed = handleId !== undefined && this.sourceDispatchByHandle.has(handleId)
      ? (this.sourceDispatchByHandle.get(handleId)?.observedUpdatedAt ?? null)
      : this.sourceDispatchVersion.has(sourceId)
        ? (this.sourceDispatchVersion.get(sourceId) ?? null)
        : (current ? current.updated_at : null);
    const next: ProviderKeyState = {
      key_id: stateKey,
      status: "cooldown",
      cooldown_until: cooldown,
      network_errors: current?.network_errors ?? 0,
      last_error_code: providerCode ?? current?.last_error_code ?? "rate_limit",
      ...(current?.key_fingerprint !== undefined ? { key_fingerprint: current.key_fingerprint } : {}),
      updated_at: now,
    };
    let saved: boolean;
    try {
      saved = await this.keyStateStore.save(next, observed);
    } catch (error) {
      this.scheduleSourcePersistenceRetry(sourceId, next, observed, error, handleId);
      throw new ProviderStatePersistenceError("failed to persist provider source state", { sourceId, cause: error });
    }
    // 同一尝试内本次写入成功后仅推进自身 handleId 的派发版本，避免并发尝试相互覆盖。
    if (saved) {
      if (handleId !== undefined) {
        if (this.sourceDispatchByHandle.has(handleId)) {
          this.sourceDispatchByHandle.set(handleId, {
            sourceId,
            observedUpdatedAt: new Date(next.updated_at),
          });
        }
      } else if (this.sourceDispatchVersion.has(sourceId)) {
        this.sourceDispatchVersion.set(sourceId, new Date(next.updated_at));
      }
    }
  }

  async candidateKeys(sourceId: ProviderSourceId, now: Date, excluded: readonly string[] = []): Promise<string[]> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return [];
    const available = source.api_keys.filter((key) => !excluded.includes(key.key_id));
    if (source.pool_strategy === "failover") return available.map((key) => key.key_id);
    const withUsage = await Promise.all(available.map(async (key, index) => ({
      key_id: key.key_id,
      index,
      used: await this.store.read(minuteBucket(sourceId, now, sourceId === "fd" ? key.key_id : undefined)),
    })));
    return withUsage.sort((a, b) => a.used - b.used || a.index - b.index).map((entry) => entry.key_id);
  }

  async usageForKey(sourceId: ProviderSourceId, now: Date, keyId: string): Promise<number> {
    return this.store.read(minuteBucket(sourceId, now, sourceId === "fd" ? keyId : undefined));
  }

  /** R7-01/R7-02：collector 与本地路径共用的单 Key 阻塞收集器；返回最晚恢复时间与原因。 */
  private async collectKeyBlocking(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId: string | undefined,
    leagueId: string | undefined,
    keyCooldownUntil: Date | null,
  ): Promise<{
    blocking: Array<{ reason: BudgetBlockingReason; retry_at: Date }>;
    checks: Array<{ available: number; reason: BudgetBlockingReason; retry_at: Date }>;
  }> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return { blocking: [], checks: [] };
    const key = source.api_keys.find((candidate) => candidate.key_id === keyId) ?? source.api_keys[0];
    if (key === undefined) return { blocking: [], checks: [] };
    const stateKey = providerStateKey(sourceId, keyId);
    const blocking: Array<{ reason: BudgetBlockingReason; retry_at: Date }> = [];
    const blocked = await this.effectiveBlockedUntil(sourceId, keyId, now);
    if (blocked !== undefined && now.getTime() < blocked) {
      blocking.push({ reason: "provider_cooldown", retry_at: new Date(blocked) });
    }
    if (keyCooldownUntil !== null && now.getTime() < keyCooldownUntil.getTime()) {
      blocking.push({ reason: "provider_cooldown", retry_at: new Date(keyCooldownUntil) });
    }
    const observation = this.observedRemaining.get(stateKey);
    if (observation !== undefined && now.getTime() < observation.reset_at && observation.count !== null && observation.count <= 0) {
      blocking.push({ reason: "provider_quota", retry_at: new Date(observation.reset_at) });
    }
    const checks: Array<{ available: number; reason: BudgetBlockingReason; retry_at: Date }> = [];
    for (const spec of this.buildRemoteBucketSpecs(sourceId, jobType, now, key.key_id, leagueId)) {
      if (spec.bucket.limit === null || spec.bucket.limit === undefined) continue;
      const used = await this.store.read(spec.bucket);
      const available = spec.bucket.limit - used;
      checks.push({ available, reason: spec.reason, retry_at: spec.retry_at });
      if (available <= 0) blocking.push({ reason: spec.reason, retry_at: spec.retry_at });
    }
    return { blocking, checks };
  }

  async inspectKeyBlocking(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId: string,
    leagueId: string | undefined,
    keyCooldownUntil: Date | null,
  ): Promise<{ reason: BudgetBlockingReason; retry_at: Date } | null> {
    const inspection = await this.collectKeyBlocking(sourceId, jobType, now, keyId, leagueId, keyCooldownUntil);
    return pickLatestBlocking(inspection.blocking) ?? null;
  }

  async acquire(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId?: string,
    leagueId?: string,
  ): Promise<ProviderBudgetDecision> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return { allowed: false, reason: "source_unconfigured" };
    const key = source.api_keys.find((candidate) => candidate.key_id === keyId) ?? source.api_keys[0];
    if (key === undefined) return { allowed: false, reason: "source_unconfigured" };
    const stateKey = providerStateKey(sourceId, keyId);
    const inspection = await this.collectKeyBlocking(sourceId, jobType, now, keyId, leagueId, null);
    const latestBlock = pickLatestBlocking(inspection.blocking);
    if (latestBlock !== undefined) {
      return { allowed: false, reason: latestBlock.reason, key_id: key.key_id, retry_at: latestBlock.retry_at };
    }

    const minute = minuteBucket(sourceId, now);
    const keyMinute = sourceId === "fd" ? minuteBucket(sourceId, now, key.key_id) : minute;
    const day = dayBucket(source, now);
    const share = PRIORITY_SHARE[jobType];
    const pool = sourceId === "of" ? openFootPool(jobType) : undefined;
    const dailyLimit = source.daily_cap > 0 ? pool ? openFootPoolLimit(source.daily_cap, pool) : Math.floor(source.daily_cap * share) : 0;
    if (!await this.store.reserve(minute, source.max_per_minute, now)) {
      return { allowed: false, reason: "minute_limit", key_id: key.key_id, retry_at: nextMinuteStart(now) };
    }

    const reserved: ProviderUsageBucket[] = [minute];
    if (keyMinute !== minute) {
      if (!await this.store.reserve(keyMinute, key.max_per_minute, now)) {
        await this.store.release(minute);
        return { allowed: false, reason: "minute_limit", key_id: key.key_id, retry_at: nextMinuteStart(now) };
      }
      reserved.push(keyMinute);
    }
    const reserve = async (bucket: ProviderUsageBucket, cap: number, reason: BudgetLimitReason, retryAt: Date) => {
      if (!await this.store.reserve(bucket, cap, now)) {
        for (const item of reserved) await this.store.release(item);
        return { allowed: false, reason, key_id: key.key_id, retry_at: retryAt } as ProviderBudgetDecision;
      }
      reserved.push(bucket);
      return null;
    };

    if (source.hourly_cap !== null) {
      const denied = await reserve(hourBucket(sourceId, now), Math.floor(source.hourly_cap * share), "hour_limit", nextHourStart(now));
      if (denied) return denied;
    }
    if (dailyLimit > 0 || (pool && source.daily_cap > 0)) {
      const denied = await reserve(day, pool ? source.daily_cap : dailyLimit, "day_limit", nextDayStart(source, now));
      if (denied) return denied;
      if (pool) {
        const poolDenied = await reserve({ ...day, pool }, dailyLimit, "day_limit", nextDayStart(source, now));
        if (poolDenied) return poolDenied;
      }
    }
    if (source.monthly_cap !== null) {
      const month = monthBucket(sourceId, now);
      const denied = await reserve(month, pool ? source.monthly_cap : Math.floor(source.monthly_cap * share), "month_limit", nextMonthStart(now));
      if (denied) return denied;
      if (pool) {
        const poolDenied = await reserve({ ...month, pool }, openFootPoolLimit(source.monthly_cap, pool), "month_limit", nextMonthStart(now));
        if (poolDenied) return poolDenied;
      }
    }

    if (leagueId) {
      await this.store.reserve(dayBucket(source, now, leagueId), Number.MAX_SAFE_INTEGER, now);
    }

    const currentObservation = this.observedRemaining.get(stateKey);
    if (currentObservation && currentObservation.count !== null && now.getTime() < currentObservation.reset_at) {
      currentObservation.count -= 1;
    }

    const [minuteUsed, dailyUsed] = await Promise.all([this.store.read(minute), dailyLimit > 0 ? this.store.read(day) : Promise.resolve(0)]);
    if (dailyLimit > 0 && dailyUsed >= Math.ceil(source.daily_cap * 0.8)) {
      this.log?.({ diag_code: "DIAG_PROVIDER_QUOTA_WARN", source_id: sourceId, daily_used: dailyUsed, daily_cap: source.daily_cap });
    }
    return { allowed: true, minute_used: minuteUsed, daily_used: dailyUsed, daily_limit: dailyLimit, key_id: key.key_id };
  }

  async leagueDailyUsage(sourceId: ProviderSourceId, leagueId: string, now: Date): Promise<number> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return 0;
    return this.store.read(dayBucket(source, now, leagueId));
  }

  async recordLeagueRequest(sourceId: ProviderSourceId, leagueId: string, now: Date): Promise<void> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return;
    await this.store.reserve(dayBucket(source, now, leagueId), Number.MAX_SAFE_INTEGER, now);
  }

  /** R7-02/R2-01：统一入口，剩余余额可为 null；无重置依据时记录为 estimated。 */
  observeRemoteQuota(sourceId: ProviderSourceId, remaining: number | null, resetAt: Date | null, now: Date, keyId?: string): void {
    const scope = keyId === undefined ? "source" : "key";
    this.observeRemoteQuotaSnapshot(sourceId, keyId ?? null, {
      remaining,
      reset_at: resetAt === null ? null : resetAt.toISOString(),
      scope,
    }, now, resetAt === null ? "estimated" : "upstream");
    const stateKey = providerStateKey(sourceId, keyId);
    const stored = this.observedRemaining.get(stateKey);
    this.log?.({
      event: "provider_quota_observed",
      source_id: sourceId,
      ...(keyId ? { key_id: keyId } : {}),
      remaining_requests: stored?.count ?? null,
      resets_at: stored === undefined ? null : new Date(stored.reset_at).toISOString(),
    });
  }

  observeRemoteQuotaSnapshot(
    sourceId: ProviderSourceId,
    keyId: string | null,
    rateLimit: { remaining: number | null; reset_at: string | null; scope: string | null },
    now: Date,
    resetKindOverride?: "upstream" | "estimated",
  ): void {
    if (rateLimit.remaining === null && rateLimit.reset_at === null) return;
    const stateKey = providerStateKey(sourceId, keyId ?? undefined);
    const previous = this.observedRemaining.get(stateKey);
    const validPrevious = previous !== undefined && now.getTime() < previous.reset_at ? previous : undefined;
    const parsedResetMs = rateLimit.reset_at !== null && Number.isFinite(Date.parse(rateLimit.reset_at))
      ? Date.parse(rateLimit.reset_at)
      : null;
    // R2-01：以字段来源判定是否明确时间；补齐后的 ISO 不能自动视为上游明确值。
    const incomingKind: "upstream" | "estimated" = parsedResetMs !== null && resetKindOverride !== "estimated"
      ? "upstream"
      : "estimated";
    const incomingResetMs = parsedResetMs ?? now.getTime() + 60_000;
    let resetMs: number;
    let resetKind: "upstream" | "estimated";
    if (validPrevious === undefined) {
      resetMs = incomingResetMs;
      resetKind = incomingKind;
    } else if (incomingKind === "upstream") {
      if (validPrevious.resetKind === "estimated") {
        // 明确点直接替换本地估算点（允许更早）。
        resetMs = incomingResetMs;
        resetKind = "upstream";
      } else {
        // 同窗明确点不缩短已有更长冷却。
        resetMs = Math.max(validPrevious.reset_at, incomingResetMs);
        resetKind = "upstream";
      }
    } else {
      // 新观测缺少明确时间：保留旧时间与旧来源，连续缺头不向后顺延估算点。
      resetMs = validPrevious.reset_at;
      resetKind = validPrevious.resetKind;
    }
    // 同一有效窗口继续取已知余额最小值；未知余额不得变成零，跨窗才接收新值。
    const count: number | null = rateLimit.remaining === null
      ? validPrevious?.count ?? null
      : validPrevious !== undefined && validPrevious.count !== null
        ? Math.min(validPrevious.count, rateLimit.remaining)
        : rateLimit.remaining;
    this.observedRemaining.set(stateKey, { count, reset_at: resetMs, resetKind });
  }

  pauseSource(sourceId: ProviderSourceId, until: Date, providerCode: string | null, keyId?: string): void {
    const stateKey = providerStateKey(sourceId, keyId);
    const next = until.getTime();
    const current = this.blockedUntil.get(stateKey);
    const kept = current !== undefined && current > next ? current : next;
    this.blockedUntil.set(stateKey, kept);
    this.log?.({ diag_code: "DIAG_PROVIDER_QUOTA", source_id: sourceId, ...(keyId ? { key_id: keyId } : {}), provider_code: providerCode, resets_at: new Date(kept).toISOString() });
  }

  /** 05：统一只读诊断查询；过期返回 null，不修改预算状态。FD 逐 Key，共享来源只在来源级展示。 */
  readRemoteQuota(
    sourceId: ProviderSourceId,
    keyId: string | null | undefined,
    now: Date,
  ): { remaining: number | null; reset_at: string | null } {
    if (sourceId === "fd") {
      if (keyId === null || keyId === undefined || keyId.length === 0) return { remaining: null, reset_at: null };
    } else if (keyId !== null && keyId !== undefined && keyId.length > 0) {
      return { remaining: null, reset_at: null };
    }
    const stateKey = sourceId === "fd" ? providerStateKey(sourceId, keyId ?? undefined) : sourceId;
    const entry = this.observedRemaining.get(stateKey);
    if (entry === undefined || now.getTime() >= entry.reset_at) {
      return { remaining: null, reset_at: null };
    }
    return { remaining: entry.count, reset_at: new Date(entry.reset_at).toISOString() };
  }

  async usageSnapshot(now: Date): Promise<Partial<Record<ProviderSourceId, { used: number; cap: number; warning: boolean; minute_used: number; hour_used: number; month_used: number; remote_remaining: number | null; remote_reset_at: string | null }>>> {
    const result: Partial<Record<ProviderSourceId, { used: number; cap: number; warning: boolean; minute_used: number; hour_used: number; month_used: number; remote_remaining: number | null; remote_reset_at: string | null }>> = {};
    for (const source of this.sources.values()) {
      const day = await this.store.read(dayBucket(source, now));
      const minute = await this.store.read(minuteBucket(source.source_id, now));
      const hour = source.hourly_cap === null ? 0 : await this.store.read(hourBucket(source.source_id, now));
      const month = source.monthly_cap === null ? 0 : await this.store.read(monthBucket(source.source_id, now));
      const remote = this.readRemoteQuota(source.source_id, undefined, now);
      result[source.source_id] = {
        used: day,
        cap: source.daily_cap,
        warning: source.daily_cap > 0 && day >= Math.ceil(source.daily_cap * 0.8),
        minute_used: minute,
        hour_used: hour,
        month_used: month,
        remote_remaining: remote.remaining,
        remote_reset_at: remote.reset_at,
      };
    }
    return result;
  }

  /**
   * 远程模式：一次尝试按 N 次预留（N 由调用方按窗口可用数计算），
   * 同一 PG 事务/计数器内完成；确认未执行释放 N，已知实耗 k 释放 N-k。
   */
  async acquireRemote(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId: string,
    leagueId: string | undefined,
    units: number,
  ): Promise<{ allowed: true; key_id: string; reserved: number; buckets: ProviderUsageBucket[] } | { allowed: false; reason: string; key_id?: string; retry_at?: Date }> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return { allowed: false, reason: "source_unconfigured" };
    const key = source.api_keys.find((candidate) => candidate.key_id === keyId) ?? source.api_keys[0];
    if (key === undefined) return { allowed: false, reason: "source_unconfigured" };
    const n = Math.max(1, Math.min(50, Math.floor(units)));
    const stateKey = providerStateKey(sourceId, keyId);
    const inspection = await this.collectKeyBlocking(sourceId, jobType, now, keyId, leagueId, null);
    const latestBlock = pickLatestBlocking(inspection.blocking);
    if (latestBlock !== undefined) {
      return { allowed: false, reason: latestBlock.reason, key_id: key.key_id, retry_at: latestBlock.retry_at };
    }
    const minute = minuteBucket(sourceId, now);
    const keyMinute = sourceId === "fd" ? minuteBucket(sourceId, now, key.key_id) : minute;
    const day = dayBucket(source, now);
    const share = PRIORITY_SHARE[jobType];
    const pool = sourceId === "of" ? openFootPool(jobType) : undefined;
    const dailyLimit = source.daily_cap > 0 ? pool ? openFootPoolLimit(source.daily_cap, pool) : Math.floor(source.daily_cap * share) : 0;
    const buckets: ProviderUsageBucket[] = [];
    const reservedUnits = new Map<string, number>();
    const releaseAll = async () => {
      for (const [bucketKey, count] of reservedUnits) {
        const bucket = buckets.find((item) => usageBucketId(item) === bucketKey);
        if (bucket === undefined) continue;
        for (let i = 0; i < count; i += 1) await this.store.release(bucket);
      }
    };
    const reserveUnits = async (bucket: ProviderUsageBucket, cap: number, reason: string, retryAt: Date) => {
      let reserved = 0;
      for (let i = 0; i < n; i += 1) {
        if (!await this.store.reserve(bucket, cap, now)) {
          for (let j = 0; j < reserved; j += 1) await this.store.release(bucket);
          await releaseAll();
          return { allowed: false as const, reason, key_id: key.key_id, retry_at: retryAt };
        }
        reserved += 1;
      }
      buckets.push(bucket);
      reservedUnits.set(usageBucketId(bucket), reserved);
      return null;
    };
    const deniedMinute = await reserveUnits(minute, source.max_per_minute, "minute_limit", nextMinuteStart(now));
    if (deniedMinute) return deniedMinute;
    if (keyMinute !== minute) {
      const deniedKeyMinute = await reserveUnits(keyMinute, key.max_per_minute, "minute_limit", nextMinuteStart(now));
      if (deniedKeyMinute) return deniedKeyMinute;
    }
    if (source.hourly_cap !== null) {
      const denied = await reserveUnits(hourBucket(sourceId, now), Math.floor(source.hourly_cap * share), "hour_limit", nextHourStart(now));
      if (denied) return denied;
    }
    if (dailyLimit > 0 || (pool && source.daily_cap > 0)) {
      const denied = await reserveUnits(day, pool ? source.daily_cap : dailyLimit, "day_limit", nextDayStart(source, now));
      if (denied) return denied;
      if (pool) {
        const deniedPool = await reserveUnits({ ...day, pool }, dailyLimit, "day_limit", nextDayStart(source, now));
        if (deniedPool) return deniedPool;
      }
    }
    if (source.monthly_cap !== null) {
      const month = monthBucket(sourceId, now);
      const denied = await reserveUnits(month, pool ? source.monthly_cap : Math.floor(source.monthly_cap * share), "month_limit", nextMonthStart(now));
      if (denied) return denied;
      if (pool) {
        const deniedPool = await reserveUnits({ ...month, pool }, openFootPoolLimit(source.monthly_cap, pool), "month_limit", nextMonthStart(now));
        if (deniedPool) return deniedPool;
      }
    }
    if (leagueId) {
      const leagueDay = dayBucket(source, now, leagueId);
      for (let i = 0; i < n; i += 1) await this.store.reserve(leagueDay, Number.MAX_SAFE_INTEGER, now);
      buckets.push(leagueDay);
    }
    const currentObservation = this.observedRemaining.get(stateKey);
    if (currentObservation && currentObservation.count !== null && now.getTime() < currentObservation.reset_at) {
      currentObservation.count -= n;
    }
    return { allowed: true, key_id: key.key_id, reserved: n, buckets };
  }

  async releaseRemote(buckets: readonly ProviderUsageBucket[], units: number): Promise<void> {
    const count = Math.max(0, Math.floor(units));
    for (const bucket of buckets) {
      for (let i = 0; i < count; i += 1) await this.store.release(bucket);
    }
  }

  /** 计划与账本写入共用的桶定义，每项携带原桶标识与本次适用的绝对上限（联赛统计桶为 null）。 */
  private buildRemoteBucketSpecs(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId: string,
    leagueId?: string,
  ): Array<{ bucket: ProviderUsageBucket; reason: BudgetBlockingReason; retry_at: Date }> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return [];
    const key = source.api_keys.find((candidate) => candidate.key_id === keyId) ?? source.api_keys[0];
    if (key === undefined) return [];
    const minute = minuteBucket(sourceId, now);
    const keyMinute = sourceId === "fd" ? minuteBucket(sourceId, now, key.key_id) : minute;
    const day = dayBucket(source, now);
    const share = PRIORITY_SHARE[jobType];
    const pool = sourceId === "of" ? openFootPool(jobType) : undefined;
    const dailyLimit = source.daily_cap > 0 ? pool ? openFootPoolLimit(source.daily_cap, pool) : Math.floor(source.daily_cap * share) : 0;
    const specs: Array<{ bucket: ProviderUsageBucket; reason: BudgetBlockingReason; retry_at: Date }> = [
      { bucket: { ...minute, limit: source.max_per_minute }, reason: "minute_limit", retry_at: nextMinuteStart(now) },
    ];
    if (keyMinute !== minute) {
      specs.push({ bucket: { ...keyMinute, limit: key.max_per_minute }, reason: "minute_limit", retry_at: nextMinuteStart(now) });
    }
    if (source.hourly_cap !== null) {
      specs.push({
        bucket: { ...hourBucket(sourceId, now), limit: Math.floor(source.hourly_cap * share) },
        reason: "hour_limit",
        retry_at: nextHourStart(now),
      });
    }
    if (dailyLimit > 0 || (pool !== undefined && source.daily_cap > 0)) {
      const totalDayLimit = pool ? source.daily_cap : dailyLimit;
      specs.push({ bucket: { ...day, limit: totalDayLimit }, reason: "day_limit", retry_at: nextDayStart(source, now) });
      if (pool !== undefined) {
        specs.push({ bucket: { ...day, pool, limit: dailyLimit }, reason: "day_limit", retry_at: nextDayStart(source, now) });
      }
    }
    if (source.monthly_cap !== null) {
      const month = monthBucket(sourceId, now);
      const totalMonthLimit = pool ? source.monthly_cap : Math.floor(source.monthly_cap * share);
      specs.push({ bucket: { ...month, limit: totalMonthLimit }, reason: "month_limit", retry_at: nextMonthStart(now) });
      if (pool !== undefined) {
        specs.push({
          bucket: { ...month, pool, limit: openFootPoolLimit(source.monthly_cap, pool) },
          reason: "month_limit",
          retry_at: nextMonthStart(now),
        });
      }
    }
    if (leagueId !== undefined) {
      specs.push({ bucket: { ...dayBucket(source, now, leagueId), limit: null }, reason: "day_limit", retry_at: nextDayStart(source, now) });
    }
    return specs;
  }

  /** 远程预留要写入的窗口（携带绝对上限）。不改计数；真正增减走 reserveBucketsInTx。 */
  bucketsForRemote(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId: string,
    leagueId?: string,
  ): ProviderUsageBucket[] {
    return this.buildRemoteBucketSpecs(sourceId, jobType, now, keyId, leagueId).map((spec) => spec.bucket);
  }

  /** 返回当前这组预算窗口中最早结束的边界时刻，跨界前禁止再发起新外呼。 */
  remoteWindowEndsAt(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
  ): Date {
    const source = this.sources.get(sourceId);
    let earliest = nextMinuteStart(now);
    if (source === undefined) return earliest;
    if (source.hourly_cap !== null) {
      const h = nextHourStart(now);
      if (h.getTime() < earliest.getTime()) earliest = h;
    }
    const share = PRIORITY_SHARE[jobType];
    const pool = sourceId === "of" ? openFootPool(jobType) : undefined;
    const dailyLimit = source.daily_cap > 0 ? pool ? openFootPoolLimit(source.daily_cap, pool) : Math.floor(source.daily_cap * share) : 0;
    if (dailyLimit > 0 || (pool !== undefined && source.daily_cap > 0)) {
      const d = nextDayStart(source, now);
      if (d.getTime() < earliest.getTime()) earliest = d;
    }
    if (source.monthly_cap !== null) {
      const m = nextMonthStart(now);
      if (m.getTime() < earliest.getTime()) earliest = m;
    }
    return earliest;
  }

  async reserveBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<boolean> {
    return this.store.reserveBucketsInTx(txQuery, buckets, units);
  }

  async releaseBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<void> {
    await this.store.releaseBucketsInTx(txQuery, buckets, units);
  }

  /** 计算远程任务当前可预留的 N 与拒绝原因（按窗口剩余额度取最小，上限 10）。 */
  async remoteReservationPlan(
    sourceId: ProviderSourceId,
    jobType: ProviderBudgetJob,
    now: Date,
    keyId: string,
    leagueId: string | undefined,
    maxUnits = 10,
  ): Promise<{ units: number; reason?: string; retry_at?: Date }> {
    const source = this.sources.get(sourceId);
    if (source === undefined) return { units: 0, reason: "source_unconfigured" };
    const key = source.api_keys.find((candidate) => candidate.key_id === keyId) ?? source.api_keys[0];
    if (key === undefined) return { units: 0, reason: "source_unconfigured" };
    const stateKey = providerStateKey(sourceId, keyId);
    const inspection = await this.collectKeyBlocking(sourceId, jobType, now, keyId, leagueId, null);
    const checks = inspection.checks;
    let minAvailable = maxUnits;
    for (const check of checks) {
      if (check.available < minAvailable) minAvailable = check.available;
    }
    const latestBlock = pickLatestBlocking(inspection.blocking);
    if (latestBlock !== undefined) {
      return { units: 0, reason: latestBlock.reason, retry_at: latestBlock.retry_at };
    }
    if (minAvailable <= 0) {
      return { units: 0, reason: "minute_limit", retry_at: nextMinuteStart(now) };
    }
    const observationNow = this.observedRemaining.get(stateKey);
    const observedRemaining = observationNow && now.getTime() < observationNow.reset_at ? observationNow.count : null;
    const units = Math.max(1, Math.min(minAvailable, observedRemaining === null ? maxUnits : observedRemaining));
    return { units };
  }
}
