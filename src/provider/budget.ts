import { SyncJobType } from "../domain/enums.js";
import { ProviderError } from "./http.js";
import type { ProviderSource, ProviderSourceId } from "./sources.js";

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
}

export interface ProviderUsageStore {
  reserve(bucket: ProviderUsageBucket, limit: number, now: Date): Promise<boolean>;
  release(bucket: ProviderUsageBucket): Promise<void>;
  read(bucket: ProviderUsageBucket): Promise<number>;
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
}

export function usageBucketId(bucket: ProviderUsageBucket): string {
  const keyPart = bucket.key_id ? `_${bucket.key_id.replace(/[^a-zA-Z0-9]/g, "")}` : "";
  const leaguePart = bucket.league_id ? `_league_${bucket.league_id.replace(/[^a-zA-Z0-9]/g, "")}` : "";
  const poolPart = bucket.pool ? `_pool_${bucket.pool}` : "";
  return `provider_usage_${bucket.source_id}_${bucket.bucket_type}${keyPart}${leaguePart}${poolPart}_${bucket.bucket_key.replace(/[^0-9]/g, "")}`;
}

export interface ProviderBudgetOptions {
  onSourcePaused?: (sourceId: ProviderSourceId, until: Date, providerCode: string | null, keyId?: string) => void;
}

export class ProviderBudget {
  private readonly sources = new Map<ProviderSourceId, ProviderSource>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly observedRemaining = new Map<string, { count: number; reset_at: number }>();

  constructor(
    sources: readonly ProviderSource[],
    private readonly store: ProviderUsageStore,
    private readonly log?: (entry: Record<string, unknown>) => void,
    private readonly options?: ProviderBudgetOptions,
  ) {
    for (const source of sources) this.sources.set(source.source_id, source);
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
    const blocked = this.blockedUntil.get(stateKey);
    if (blocked !== undefined) {
      if (now.getTime() < blocked) {
        return { allowed: false, reason: "provider_cooldown", key_id: key.key_id, retry_at: new Date(blocked) };
      }
      this.blockedUntil.delete(stateKey);
    }
    const observation = this.observedRemaining.get(stateKey);
    if (observation !== undefined) {
      if (now.getTime() < observation.reset_at && observation.count <= 0) {
        return { allowed: false, reason: "provider_quota", key_id: key.key_id, retry_at: new Date(observation.reset_at) };
      }
      if (now.getTime() >= observation.reset_at) this.observedRemaining.delete(stateKey);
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
    if (currentObservation && now.getTime() < currentObservation.reset_at) currentObservation.count -= 1;

    const [minuteUsed, dailyUsed] = await Promise.all([this.store.read(minute), dailyLimit > 0 ? this.store.read(day) : Promise.resolve(0)]);
    if (dailyLimit > 0 && dailyUsed >= Math.ceil(source.daily_cap * 0.8)) {
      this.log?.({ diag_code: "DIAG_PROVIDER_QUOTA_WARN", severity: "warn", source_id: sourceId, daily_used: dailyUsed, daily_cap: source.daily_cap });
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

  observeRemoteQuota(sourceId: ProviderSourceId, remaining: number, resetAt: Date | null, now: Date, keyId?: string): void {
    const reset = resetAt ?? new Date(now.getTime() + 60_000);
    const stateKey = providerStateKey(sourceId, keyId);
    this.observedRemaining.set(stateKey, { count: remaining, reset_at: reset.getTime() });
    this.log?.({ event: "provider_quota_observed", level: "debug", source_id: sourceId, ...(keyId ? { key_id: keyId } : {}), remaining_requests: remaining, resets_at: reset.toISOString() });
  }

  pauseSource(sourceId: ProviderSourceId, until: Date, providerCode: string | null, keyId?: string): void {
    const stateKey = providerStateKey(sourceId, keyId);
    this.blockedUntil.set(stateKey, until.getTime());
    this.log?.({ diag_code: "DIAG_PROVIDER_QUOTA", severity: "error", source_id: sourceId, ...(keyId ? { key_id: keyId } : {}), provider_code: providerCode, resets_at: until.toISOString() });
    try {
      this.options?.onSourcePaused?.(sourceId, until, providerCode, keyId);
    } catch (error) {
      this.log?.({
        event: "provider_source_paused_callback_error",
        level: "warn",
        source_id: sourceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 检查指定源在当前时刻是否因冷却（429/pauseSource）或远端剩余额度归零而不可用。 */
  isSourceBlocked(sourceId: ProviderSourceId, now: Date, keyId?: string): boolean {
    const nowMs = now.getTime();
    const stateKey = providerStateKey(sourceId, keyId);
    const blocked = this.blockedUntil.get(stateKey);
    if (blocked !== undefined && nowMs < blocked) return true;
    const observation = this.observedRemaining.get(stateKey);
    if (observation !== undefined && nowMs < observation.reset_at && observation.count <= 0) {
      return true;
    }
    return false;
  }

  async usageSnapshot(now: Date): Promise<Partial<Record<ProviderSourceId, { used: number; cap: number; warning: boolean; minute_used: number; hour_used: number; month_used: number; remote_remaining: number | null; remote_reset_at: string | null }>>> {
    const result: Partial<Record<ProviderSourceId, { used: number; cap: number; warning: boolean; minute_used: number; hour_used: number; month_used: number; remote_remaining: number | null; remote_reset_at: string | null }>> = {};
    for (const source of this.sources.values()) {
      const day = await this.store.read(dayBucket(source, now));
      const minute = await this.store.read(minuteBucket(source.source_id, now));
      const hour = source.hourly_cap === null ? 0 : await this.store.read(hourBucket(source.source_id, now));
      const month = source.monthly_cap === null ? 0 : await this.store.read(monthBucket(source.source_id, now));
      result[source.source_id] = {
        used: day,
        cap: source.daily_cap,
        warning: source.daily_cap > 0 && day >= Math.ceil(source.daily_cap * 0.8),
        minute_used: minute,
        hour_used: hour,
        month_used: month,
        remote_remaining: this.observedRemaining.get(source.source_id)?.count ?? null,
        remote_reset_at: this.observedRemaining.has(source.source_id)
          ? new Date(this.observedRemaining.get(source.source_id)!.reset_at).toISOString()
          : null,
      };
    }
    return result;
  }
}
