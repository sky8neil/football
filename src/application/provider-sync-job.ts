import { FIXED_CONFIG_V1 } from "../domain/config.js";
import { DomainError, internalError } from "../domain/errors.js";
import { Provider, SCHEMA_VERSION, SyncJobStatus, SyncJobType } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import type { SyncLog } from "../domain/types.js";
import {
  ProviderDataError,
  ProviderHttpError,
  ProviderError,
  ProviderPartialProgressError,
  isBatchExpiredError,
  isPartialProgressError,
  isStaleAttemptError,
} from "../provider/http.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import { fixtureManifestTargetId, type CollectorLedger } from "../provider/collector-ledger.js";
import type { ApiFootballFixture } from "../provider/types.js";
import {
  installedCollectedResultLedger,
  readCollectorReceipt,
  runWithCollectorContext,
  type CollectorDispatchContext,
} from "./collected-apply.js";
import {
  applyJitter,
  isQuotaExceededError,
  jobLockKey,
  nextRetryDelayMinutes,
  SYNC_RETRY_V1,
} from "../sync/config.js";
export { jobLockKey };
import type { AppRepository, SyncLogRepository } from "../infrastructure/repositories.js";
import type {
  ProviderFixtureSyncOutcome,
  ProviderFixtureSyncService,
} from "./provider-fixture-sync.js";
import { assertValidServerNow } from "./period-finalize.js";

export interface ProviderFixtureBatchItem {
  fixture: ApiFootballFixture;
  payload: Record<string, unknown>;
  seasonId?: string;
}

export type ProviderFixtureBatchLoader = (
  serverNow: Date,
) => AsyncIterable<readonly ProviderFixtureBatchItem[]>;

export interface ProviderFixtureSyncRetryOptions {
  /** @deprecated 已改为写 deferred 日志并返回，不再在函数内等待。 */
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
}

export interface ProviderFixtureSyncLockOptions {
  /** RP08：锁内二次资格确认的周期间隔；不传则不做二次确认（保持旧行为）。 */
  dueIntervalMs?: number;
  /** RP08-2：续租/围栏参数；生产用默认值，测试注入时钟与校验窗口。 */
  renewal?: JobLockRenewalOptions;
  /** 16.2：用于计算 finished_at 与退避起点的完成时钟；显式注入，不再使用 5 分钟启发式回退。 */
  completionClock?: () => Date;
  /** T2：实际调度触发规则（不硬编码 VPS 周期），返回不早于 earliest 的首个可派发时刻。 */
  nextScheduledTriggerAt?: (earliest: Date) => Date;
  /** T2：续传所需的最小执行窗口（毫秒）。 */
  resumeMinWindowMs?: number;
  /** T2：续传的安全余量（毫秒）。 */
  resumeSafetyMarginMs?: number;
}

export interface BatchResumeDecisionInput {
  now: Date;
  backoffAt: Date;
  explicitRetryAt?: Date | null;
  quotaResetAt?: Date | null;
  cooldownUntil?: Date | null;
  pageExpiresAt: Date | null;
  minExecutionWindowMs?: number;
  safetyMarginMs?: number;
  nextScheduledTriggerAt?: (earliest: Date) => Date;
}

export type BatchResumeDecision =
  | {
      decision: "RESUME";
      reason: "ready";
      nextEligibleAt: Date;
      nextDispatchAt: Date;
      keepOldBatch: true;
    }
  | {
      decision: "DEFER";
      reason: "waiting_eligibility";
      nextEligibleAt: Date;
      nextDispatchAt: Date;
      keepOldBatch: true;
    }
  | {
      decision: "RESTART";
      reason: "resume_expired";
      nextEligibleAt: Date;
      nextDispatchAt: Date;
      keepOldBatch: false;
    };

export function decideBatchResume(input: BatchResumeDecisionInput): BatchResumeDecision {
  const candidates: number[] = [input.backoffAt.getTime()];
  for (const dt of [input.explicitRetryAt, input.quotaResetAt, input.cooldownUntil]) {
    if (dt instanceof Date && Number.isFinite(dt.getTime())) {
      candidates.push(dt.getTime());
    }
  }
  const earliestEligibleAt = new Date(Math.max(...candidates));
  const firstDispatchAt = input.nextScheduledTriggerAt
    ? input.nextScheduledTriggerAt(earliestEligibleAt)
    : earliestEligibleAt;
  const minWindow = Math.max(0, input.minExecutionWindowMs ?? 0);
  const safetyMargin = Math.max(0, input.safetyMarginMs ?? 0);
  if (
    input.pageExpiresAt !== null
    && Number.isFinite(input.pageExpiresAt.getTime())
    && firstDispatchAt.getTime() + minWindow + safetyMargin >= input.pageExpiresAt.getTime()
  ) {
    return {
      decision: "RESTART",
      reason: "resume_expired",
      nextEligibleAt: earliestEligibleAt,
      nextDispatchAt: firstDispatchAt,
      keepOldBatch: false,
    };
  }
  if (firstDispatchAt.getTime() <= input.now.getTime()) {
    return {
      decision: "RESUME",
      reason: "ready",
      nextEligibleAt: earliestEligibleAt,
      nextDispatchAt: firstDispatchAt,
      keepOldBatch: true,
    };
  }
  return {
    decision: "DEFER",
    reason: "waiting_eligibility",
    nextEligibleAt: earliestEligibleAt,
    nextDispatchAt: firstDispatchAt,
    keepOldBatch: true,
  };
}

export interface ProviderFixtureFailureDiagnostic {
  sync_job_id: string;
  provider: string;
  provider_fixture_id: string | null;
  stage: "apply_fixture";
  outcome: "failed" | "conflict" | "exception";
  error_code: string;
  error_name: string | null;
  error_message: string;
  reason_codes: string[];
  match_id: string | null;
  score_reason?: string | null;
  raw_status?: string | null;
  league_id?: string | null;
}

const MAX_FAILURE_DIAGNOSTICS = 100;
const MAX_DIAGNOSTIC_TEXT_LENGTH = 240;
const PROVIDER_FIXTURE_FAILED = "PROVIDER_FIXTURE_FAILED";

export type ProviderFixtureSyncJobOutcome =
  | {
      kind: "completed";
      job_type: SyncJobType;
      items_read: number;
      items_changed: number;
      items_failed: number;
      failure_diagnostics?: ProviderFixtureFailureDiagnostic[];
      failure_diagnostics_omitted?: number;
    }
  | {
      kind: "skipped";
      job_type: SyncJobType;
      reason: "lock_held" | "not_due_after_lock";
    }
  | {
      kind: "deferred";
      job_type: SyncJobType;
      next_attempt_at: Date;
      retry_attempt: number;
      last_error_code: string | null;
      defer_reason?: string | null;
      http_failure_count?: number | null;
      entity_failure_count?: number | null;
      items_read?: number;
      items_changed?: number;
      items_failed?: number;
      failure_diagnostics?: ProviderFixtureFailureDiagnostic[];
      failure_diagnostics_omitted?: number;
    };

function requireSyncLogs(
  repo: Pick<AppRepository, "syncLogs">,
): SyncLogRepository {
  if (repo.syncLogs === undefined) {
    throw internalError("Provider 同步缺少 sync_logs repository port");
  }
  return repo.syncLogs;
}

function errorCode(error: unknown): string {
  if (error instanceof DomainError) {
    return error.code;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return "INTERNAL_ERROR";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "provider sync failed";
}

function safeDiagnosticText(value: string, maxLength = MAX_DIAGNOSTIC_TEXT_LENGTH): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/\b(Bearer)\s+[^\s,;]+/gi, "$1 [REDACTED]")
    .replace(/((?:authorization|cookie|set-cookie|x-api-key|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret(?:key)?|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, maxLength);
}

function safeErrorCode(error: unknown): string {
  return safeDiagnosticText(errorCode(error), 80).replace(/[^A-Za-z0-9_.:-]/g, "_");
}

function providerFixtureId(item: ProviderFixtureBatchItem): string | null {
  const id = item.fixture?.fixture?.id;
  if (typeof id !== "string" && typeof id !== "number") return null;
  const value = String(id);
  // UUIDs are valid provider fixture identifiers and must remain actionable in diagnostics.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return value;
  }
  return safeDiagnosticText(value, 100);
}

function failureReasonCodes(outcome: ProviderFixtureSyncOutcome): string[] {
  if (outcome.kind === "failed") {
    return outcome.anomaly_types.map((value) => safeDiagnosticText(value, 80));
  }
  if (outcome.kind === "conflict") {
    return [safeDiagnosticText(outcome.anomaly_type, 80)];
  }
  return [];
}

function diagnosticBase(
  syncJobId: string,
  item: ProviderFixtureBatchItem,
): Pick<ProviderFixtureFailureDiagnostic, "sync_job_id" | "provider" | "provider_fixture_id" | "stage"> {
  return {
    sync_job_id: syncJobId,
    provider: safeDiagnosticText(item.fixture?.provider ?? "api_football", 40),
    provider_fixture_id: providerFixtureId(item),
    stage: "apply_fixture",
  };
}

function outcomeFailureDiagnostic(
  syncJobId: string,
  item: ProviderFixtureBatchItem,
  outcome: ProviderFixtureSyncOutcome,
  leagueId?: string,
): ProviderFixtureFailureDiagnostic | null {
  if (!isFailed(outcome)) return null;
  const reasonCodes = failureReasonCodes(outcome);
  const scoreReason = outcome.kind === "failed" && "score_reason" in outcome && typeof outcome.score_reason === "string"
    ? safeDiagnosticText(outcome.score_reason, 40)
    : null;
  const rawStatus = outcome.kind === "failed" && "raw_status" in outcome && typeof outcome.raw_status === "string"
    ? safeDiagnosticText(outcome.raw_status, 24)
    : null;
  const resolvedLeagueId = leagueId
    ?? (typeof item.payload?.league_id === "string" && item.payload.league_id.length > 0 ? item.payload.league_id : undefined)
    ?? (item.fixture?.league?.id !== undefined && String(item.fixture.league.id).length > 0 ? String(item.fixture.league.id) : undefined);
  return {
    ...diagnosticBase(syncJobId, item),
    outcome: outcome.kind,
    error_code: reasonCodes[0] ?? outcome.kind.toUpperCase(),
    error_name: null,
    error_message: `fixture sync returned ${outcome.kind}`,
    reason_codes: reasonCodes,
    match_id: outcome.match_id,
    ...(scoreReason === null ? {} : { score_reason: scoreReason }),
    ...(rawStatus === null ? {} : { raw_status: rawStatus }),
    ...(resolvedLeagueId === undefined ? {} : { league_id: resolvedLeagueId }),
  };
}

function exceptionFailureDiagnostic(
  syncJobId: string,
  item: ProviderFixtureBatchItem,
  error: unknown,
): ProviderFixtureFailureDiagnostic {
  return {
    ...diagnosticBase(syncJobId, item),
    outcome: "exception",
    error_code: safeErrorCode(error),
    error_name: error instanceof Error ? safeDiagnosticText(error.name, 80) : null,
    error_message: safeDiagnosticText(errorMessage(error)) || "provider fixture sync failed",
    reason_codes: [],
    match_id: null,
  };
}

function isChanged(outcome: ProviderFixtureSyncOutcome): boolean {
  return outcome.kind === "applied";
}

function isFailed(
  outcome: ProviderFixtureSyncOutcome,
): outcome is Extract<ProviderFixtureSyncOutcome, { kind: "failed" | "conflict" }> {
  return outcome.kind === "failed" || outcome.kind === "conflict";
}

interface LoaderErrorClassification {
  retryable: boolean;
  deferReason: string | null;
  nonFailure: boolean;
  retryAt: Date | null;
  expiresAt: Date | null;
}

function classifyLoaderError(error: unknown): LoaderErrorClassification {
  if (isPartialProgressError(error)) {
    return {
      retryable: true,
      deferReason: "partial_progress",
      nonFailure: true,
      retryAt: Number.isFinite(error.retryAt.getTime()) ? error.retryAt : null,
      expiresAt: Number.isFinite(error.expiresAt.getTime()) ? error.expiresAt : null,
    };
  }
  if (isStaleAttemptError(error)) {
    return {
      retryable: true,
      deferReason: "stale_attempt",
      nonFailure: true,
      retryAt: null,
      expiresAt: null,
    };
  }
  if (isBatchExpiredError(error)) {
    return {
      retryable: true,
      deferReason: "batch_expired",
      nonFailure: true,
      retryAt: null,
      expiresAt: null,
    };
  }
  if (error instanceof ProviderBudgetDeferredError) {
    return {
      retryable: true,
      deferReason: "budget_wait",
      nonFailure: true,
      retryAt: error.retry_at instanceof Date && Number.isFinite(error.retry_at.getTime()) ? error.retry_at : null,
      expiresAt: null,
    };
  }
  if (
    error instanceof DomainError ||
    isQuotaExceededError(error) ||
    error instanceof ProviderDataError
  ) {
    return { retryable: false, deferReason: null, nonFailure: false, retryAt: null, expiresAt: null };
  }
  if (error instanceof ProviderHttpError) {
    const retryable = error.status === 408 || error.status >= 500;
    const isVerifiedSourceCooldown =
      retryable
      && (error as { failureOrigin?: unknown }).failureOrigin === "source_cooldown"
      && (error as { deferReason?: unknown }).deferReason === "source_cooldown";
    const explicitRetry = (error as { retryAt?: unknown }).retryAt;
    return {
      retryable,
      deferReason: isVerifiedSourceCooldown ? "source_cooldown" : null,
      nonFailure: isVerifiedSourceCooldown,
      retryAt: explicitRetry instanceof Date && Number.isFinite(explicitRetry.getTime()) ? explicitRetry : null,
      expiresAt: null,
    };
  }
  if (error instanceof ProviderError) {
    return { retryable: false, deferReason: null, nonFailure: false, retryAt: null, expiresAt: null };
  }
  return {
    retryable: error instanceof Error,
    deferReason: null,
    nonFailure: false,
    retryAt: null,
    expiresAt: null,
  };
}

function nextRetryAt(
  classification: LoaderErrorClassification,
  completedAt: Date,
  delayMs: number,
  lockOptions?: ProviderFixtureSyncLockOptions,
): { nextAttemptAt: Date; deferReason: string | null } {
  const backoffAt = new Date(completedAt.getTime() + delayMs);
  if (classification.deferReason === "partial_progress" && classification.expiresAt !== null) {
    const decision = decideBatchResume({
      now: completedAt,
      backoffAt,
      explicitRetryAt: classification.retryAt,
      pageExpiresAt: classification.expiresAt,
      ...(lockOptions?.resumeMinWindowMs !== undefined ? { minExecutionWindowMs: lockOptions.resumeMinWindowMs } : {}),
      ...(lockOptions?.resumeSafetyMarginMs !== undefined ? { safetyMarginMs: lockOptions.resumeSafetyMarginMs } : {}),
      ...(lockOptions?.nextScheduledTriggerAt !== undefined ? { nextScheduledTriggerAt: lockOptions.nextScheduledTriggerAt } : {}),
    });
    if (decision.decision === "RESTART") {
      return {
        nextAttemptAt: decision.nextEligibleAt,
        deferReason: decision.reason,
      };
    }
    return {
      nextAttemptAt: decision.nextEligibleAt,
      deferReason: classification.deferReason,
    };
  }
  const explicit = classification.retryAt;
  const candidate = explicit !== null && explicit.getTime() > backoffAt.getTime() ? explicit : backoffAt;
  return { nextAttemptAt: candidate, deferReason: classification.deferReason };
}

/** R6-01：采集同步执行者租约 90 秒、每 30 秒续租，生产与重放共用。 */
export const COLLECTOR_SYNC_LEASE_MS = 90_000;
export const COLLECTOR_SYNC_RENEW_INTERVAL_MS = 30_000;

export interface JobLockRenewalOptions {
  /** 墙钟，默认 Date.now；测试注入。 */
  now?: () => number;
  leaseMs?: number;
  /** 续租间隔（毫秒）；不传时默认 leaseMs/2。 */
  renewIntervalMs?: number;
  /**
   * 「所有权仍在」结论的复用窗口，默认 leaseMs/2。窗口内 assertHeld 只查内存标志，
   * 不回查 job_locks，避免逐条 fixture 多一次读；0 表示每次都回查（测试用）。
   */
  proofTtlMs?: number;
}

export function startJobLockRenewal(
  repo: Pick<AppRepository, "jobLocks">,
  lockKey: string,
  ownerId: string,
  options: JobLockRenewalOptions = {},
): {
  /** 同步：内存里已记录的续租失败，立即抛。 */
  assertHealthy: () => void;
  /** 异步围栏：确认数据库里锁仍属于自己；失败或不持有都抛。 */
  assertHeld: () => Promise<void>;
  stop: () => void;
} {
  let renewalFailure: DomainError | undefined;
  let inFlight = false;
  let stopped = false;
  const clock = options.now ?? Date.now;
  const leaseMs = options.leaseMs ?? FIXED_CONFIG_V1.JOB_LEASE_MINUTES * 60_000;
  const renewIntervalMs = options.renewIntervalMs ?? Math.floor(leaseMs / 2);
  /**
   * 最近一次「所有权已证实」的时间点。acquire 成功即视为已证实；此后每次成功续租
   * 也是一次证实（renew 只对 owner 生效）。窗口内不必逐条回查数据库，避免为了围栏
   * 把每处理一条 fixture 就多读一次 job_locks。
   */
  let lastProvenAtMs = clock();
  const proofTtlMs = options.proofTtlMs ?? leaseMs / 2;
  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    inFlight = true;
    void Promise.resolve()
      .then(() => {
        const nowMs = clock();
        const leaseUntil = new Date(nowMs + leaseMs);
        return options.now !== undefined
          ? repo.jobLocks.renew(lockKey, ownerId, leaseUntil, new Date(nowMs))
          : repo.jobLocks.renew(lockKey, ownerId, leaseUntil);
      })
      .then((renewed) => {
        if (stopped) return;
        if (!renewed) {
          renewalFailure ??= internalError("Provider 同步锁续租失败");
          clearInterval(timer);
          return;
        }
        lastProvenAtMs = clock();
      }, () => {
        if (stopped) return;
        renewalFailure ??= internalError("Provider 同步锁续租失败");
        clearInterval(timer);
      })
      .finally(() => {
        inFlight = false;
      });
  }, renewIntervalMs);

  const assertHealthy = () => {
    if (renewalFailure !== undefined) {
      throw renewalFailure;
    }
  };

  return {
    assertHealthy,
    assertHeld: async () => {
      assertHealthy();
      if (clock() - lastProvenAtMs < proofTtlMs) return;
      const held = await repo.jobLocks.isHeldBy(lockKey, ownerId, new Date(clock()));
      if (!held) {
        throw new DomainError(
          "PROVIDER_SYNC_LEASE_LOST",
          "Provider 同步锁已失效，停止写入",
        );
      }
      lastProvenAtMs = clock();
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * 执行一个注入 fixture 批次。Provider client / scheduler 在边界外提供 loader；本服务不
 * 连接外部网络，只协调既有单 fixture 同步、lease 和 sync_logs。
 */
export class ProviderFixtureSyncJobService {
  private readonly random: () => number;
  private readonly lockOptions: ProviderFixtureSyncLockOptions;

  constructor(
    private readonly repo: Pick<AppRepository, "jobLocks" | "syncLogs"> &
      Partial<Pick<AppRepository, "matches" | "matchProviderMappings">>,
    private readonly fixtureSync: Pick<ProviderFixtureSyncService, "applyFixture"> &
      Partial<Pick<ProviderFixtureSyncService, "applyFixtureForJob" | "applyFixtureBatch">>,
    retryOptions: ProviderFixtureSyncRetryOptions = {},
    lockOptions: ProviderFixtureSyncLockOptions = {},
  ) {
    this.random = retryOptions.random ?? Math.random;
    this.lockOptions = lockOptions;
  }

  /** RP08 锁内二次资格确认：锁前判断可能已过期（拿到锁时上一实例刚跑完），这里再核一次。 */
  private async isStillDue(
    jobType: SyncJobType,
    serverNow: Date,
    dueIntervalMs: number,
    leagueId?: string,
  ): Promise<boolean> {
    const latest = await this.repo.syncLogs?.findLatestByJobType?.(
      jobType,
      leagueId === undefined ? undefined : { leagueId },
    );
    if (!latest) return true;
    const startedAt = latest.started_at as Date | string;
    const startedMs = startedAt instanceof Date
      ? startedAt.getTime()
      : typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
    if (!Number.isFinite(startedMs)) return true;
    if (jobType === SyncJobType.StaleRecovery && serverNow.getTime() - startedMs < dueIntervalMs) return false;
    if (latest.status === "deferred") {
      const nextAttemptAt = latest.next_attempt_at as Date | string | null | undefined;
      const nextAtMs = nextAttemptAt instanceof Date
        ? nextAttemptAt.getTime()
        : typeof nextAttemptAt === "string" ? Date.parse(nextAttemptAt) : Number.NaN;
      if (Number.isFinite(nextAtMs) && serverNow.getTime() < nextAtMs) return false;
      return true;
    }
    const staleLeaseMs = this.lockOptions.renewal?.leaseMs ?? COLLECTOR_SYNC_LEASE_MS;
    const leaseExpired =
      latest.status === SyncJobStatus.Running &&
      serverNow.getTime() - startedMs >= staleLeaseMs;
    const effectiveStatus = leaseExpired ? SyncJobStatus.Failed : latest.status;
    // failed / 超租约僵死 running 不再被整个周期锁死：按 min(周期, exhaustedRetryMinutes) 重试。
    const effectiveDueIntervalMs = effectiveStatus === SyncJobStatus.Failed
      ? Math.min(dueIntervalMs, SYNC_RETRY_V1.exhaustedRetryMinutes * 60_000)
      : dueIntervalMs;
    if (serverNow.getTime() - startedMs < effectiveDueIntervalMs) return false;
    return true;
  }

  /** 16.1：读取上一条 deferred 日志的 HTTP 与实体连续失败计数，彼此独立并与非失败延期严格解耦。 */
  private async priorFailureState(
    jobType: SyncJobType,
    excludeSyncJobId: string,
    leagueId?: string,
  ): Promise<{ httpFailureCount: number; entityFailureCount: number }> {
    const latest = await this.repo.syncLogs?.findLatestByJobType?.(jobType, {
      excludeSyncJobId,
      ...(leagueId === undefined ? {} : { leagueId }),
    });
    if (!latest || latest.status !== SyncJobStatus.Deferred) {
      return { httpFailureCount: 0, entityFailureCount: 0 };
    }
    const httpFailureCount =
      typeof latest.http_failure_count === "number"
      && Number.isFinite(latest.http_failure_count)
      && latest.http_failure_count >= 0
        ? Math.floor(latest.http_failure_count)
        : (
            latest.last_error_code === "PROVIDER_BUDGET_DENIED"
            || latest.last_error_code === "PROVIDER_FIXTURE_FAILED"
            || latest.defer_reason === "source_cooldown"
            || latest.defer_reason === "partial_progress"
            || latest.defer_reason === "budget_wait"
            || latest.defer_reason === "resume_expired"
          )
          ? 0
          : (latest.retry_attempt ?? 0) + 1;
    const entityFailureCount =
      typeof latest.entity_failure_count === "number"
      && Number.isFinite(latest.entity_failure_count)
      && latest.entity_failure_count >= 0
        ? Math.floor(latest.entity_failure_count)
        : latest.last_error_code === PROVIDER_FIXTURE_FAILED
          ? (latest.retry_attempt ?? 0) + 1
          : 0;
    return { httpFailureCount, entityFailureCount };
  }

  async run(
    jobType: SyncJobType,
    load: ProviderFixtureBatchLoader,
    serverNow: Date,
    leagueId?: string,
  ): Promise<ProviderFixtureSyncJobOutcome> {
    assertValidServerNow(serverNow);
    const lockKey = jobLockKey(jobType);
    const ownerId = newUuid();
    const leaseMs = this.lockOptions.renewal?.leaseMs ?? COLLECTOR_SYNC_LEASE_MS;
    const leaseNow = this.lockOptions.renewal?.now ?? (() => Math.max(Date.now(), serverNow.getTime()));
    const leaseUntil = new Date(leaseNow() + leaseMs);
    const acquired = await this.repo.jobLocks.acquire(lockKey, ownerId, leaseUntil);
    if (!acquired) {
      return { kind: "skipped", job_type: jobType, reason: "lock_held" };
    }

    try {
      // RP08：锁内二次资格确认在 executeHeldByCaller 内部完成，这里不重复查询。
      return await this.executeHeldByCaller(jobType, load, serverNow, ownerId, leagueId);
    } finally {
      await this.repo.jobLocks.release(lockKey, ownerId);
    }
  }

  /**
   * P1-2（方案 A）无锁批次核心：供已持有 `sync:{job_type}` 锁的调用方（如
   * SchedulerTick runner 接线）复用 loader + apply + sync_logs，不再 acquire/release。
   * ownerId 必须等于持锁方（tick）的 ownerId，保证 lease 续租与 acquire owner 一致。
   */
  async executeHeldByCaller(
    jobType: SyncJobType,
    load: ProviderFixtureBatchLoader,
    serverNow: Date,
    ownerId: string,
    leagueId?: string,
  ): Promise<ProviderFixtureSyncJobOutcome> {
    assertValidServerNow(serverNow);
    const dueIntervalMs = this.lockOptions.dueIntervalMs;
    if (dueIntervalMs !== undefined && !(await this.isStillDue(jobType, serverNow, dueIntervalMs, leagueId))) {
      return { kind: "skipped", job_type: jobType, reason: "not_due_after_lock" };
    }
    const syncLogs = requireSyncLogs(this.repo);
    const lockKey = jobLockKey(jobType);

    const runningLog: SyncLog = {
      schema_version: SCHEMA_VERSION,
      sync_job_id: newUuid(),
      job_type: jobType,
      ...(leagueId === undefined ? {} : { league_id: leagueId }),
      status: SyncJobStatus.Running,
      started_at: serverNow,
      finished_at: null,
      attempt_count: 1,
      items_read: 0,
      items_changed: 0,
      items_failed: 0,
      last_error_code: null,
      last_error_message: null,
      created_at: serverNow,
    };

    const leaseMs = this.lockOptions.renewal?.leaseMs ?? COLLECTOR_SYNC_LEASE_MS;
    const renewIntervalMs = this.lockOptions.renewal?.renewIntervalMs
      ?? Math.min(COLLECTOR_SYNC_RENEW_INTERVAL_MS, Math.max(1, Math.floor(leaseMs / 2)));
    const leaseNow = this.lockOptions.renewal?.now ?? (() => Math.max(Date.now(), serverNow.getTime()));
    const leaseGeneration = `${ownerId}:${serverNow.getTime()}:${newUuid().slice(0, 8)}`;
    const resolveCompletedAt = (): Date => new Date(
      this.lockOptions.renewal?.now !== undefined
        ? Math.max(serverNow.getTime(), this.lockOptions.renewal.now())
        : this.lockOptions.completionClock !== undefined
          ? Math.max(serverNow.getTime(), this.lockOptions.completionClock().getTime())
          : serverNow.getTime(),
    );
    const lockRenewal = startJobLockRenewal(this.repo, lockKey, ownerId, {
      ...this.lockOptions.renewal,
      leaseMs,
      renewIntervalMs,
      now: leaseNow,
    });
    try {
      await lockRenewal.assertHeld();
      await syncLogs.insert(runningLog);
      let attemptCount = 0;
      try {
        let changed = 0;
        let failed = 0;
        let nonEntityFailed = 0;
        let itemsRead = 0;
        const failureDiagnostics: ProviderFixtureFailureDiagnostic[] = [];
        let failureDiagnosticsOmitted = 0;
        const collectorCtx: CollectorDispatchContext = {
          consumer: "fixture_sync",
          jobType,
          businessLockKey: lockKey,
          producerLeaseOwner: ownerId,
          producerLeaseGeneration: leaseGeneration,
          emptyReceipts: [],
          skippedTargets: [],
          flushedSkippedKeys: new Set(),
        };
        const acceptedTargets = new Set<string>();

        const recordFailure = (diagnostic: ProviderFixtureFailureDiagnostic) => {
          if (failureDiagnostics.length < MAX_FAILURE_DIAGNOSTICS) {
            failureDiagnostics.push(diagnostic);
          } else {
            failureDiagnosticsOmitted += 1;
          }
        };

        const tally = (outcome: ProviderFixtureSyncOutcome) => {
          if (isChanged(outcome)) changed += 1;
          if (isFailed(outcome)) {
            failed += 1;
            if (outcome.match_id === null) nonEntityFailed += 1;
          }
        };

        const handleLoaderDeferral = async (error: unknown, afterBatchApply: boolean) => {
          const classification = classifyLoaderError(error);
          if (!classification.retryable) throw error;
          const prior = await this.priorFailureState(
            jobType,
            runningLog.sync_job_id,
            leagueId,
          );
          let retryAttempt: number;
          let nextHttpFailureCount: number;
          const nextEntityFailureCount = prior.entityFailureCount;
          let delayMs: number;
          if (classification.nonFailure) {
            // 非失败延期不消耗真实 HTTP/实体失败计数；source_cooldown/partial_progress 不复用 30m HTTP 延迟
            retryAttempt = prior.httpFailureCount;
            nextHttpFailureCount = prior.httpFailureCount;
            const budgetDelayMinutes = classification.deferReason === "budget_wait" ? nextRetryDelayMinutes(prior.httpFailureCount) : null;
            delayMs = budgetDelayMinutes === null
              ? 60_000
              : applyJitter(budgetDelayMinutes * 60_000, SYNC_RETRY_V1.jitterPercent, this.random);
          } else {
            retryAttempt = prior.httpFailureCount;
            const delayMinutes = nextRetryDelayMinutes(retryAttempt);
            if (delayMinutes === null) {
              throw new DomainError(
                "PROVIDER_RETRY_EXHAUSTED",
                `Provider 同步连续失败 ${attemptCount} 次（重试序号 ${retryAttempt}），已停止自动重试`,
              );
            }
            nextHttpFailureCount = prior.httpFailureCount + 1;
            delayMs = applyJitter(
              delayMinutes * 60_000,
              SYNC_RETRY_V1.jitterPercent,
              this.random,
            );
          }
          if (afterBatchApply) {
            await lockRenewal.assertHeld();
            await flushCollectorContextResults(collectorCtx, acceptedTargets, serverNow, () => lockRenewal.assertHeld());
          }
          const completedAt = resolveCompletedAt();
          const { nextAttemptAt, deferReason } = nextRetryAt(classification, completedAt, delayMs, this.lockOptions);
          if (deferReason === "resume_expired" && isPartialProgressError(error)) {
            const ledger = installedCollectedResultLedger();
            if (ledger !== null && typeof ledger.expireBatchForRestart === "function") {
              await ledger.expireBatchForRestart(error.batchId, completedAt).catch((expireErr) => {
                console.warn(JSON.stringify({
                  event: "collector_batch_restart_isolation_failed",
                  batch_id: error.batchId,
                  message: expireErr instanceof Error ? expireErr.message : String(expireErr),
                }));
              });
            }
          }
          const partialFailureOutput = failureDiagnostics.length > 0 ? {
            failure_diagnostics: failureDiagnostics,
            failure_diagnostics_omitted: failureDiagnosticsOmitted,
          } : {};
          await lockRenewal.assertHeld();
          await syncLogs.update({
            ...runningLog,
            status: SyncJobStatus.Deferred,
            attempt_count: attemptCount,
            finished_at: completedAt,
            items_read: itemsRead,
            items_changed: changed,
            items_failed: failed,
            retry_attempt: retryAttempt,
            http_failure_count: nextHttpFailureCount,
            entity_failure_count: nextEntityFailureCount,
            defer_reason: deferReason,
            next_attempt_at: nextAttemptAt,
            last_error_code: errorCode(error),
            last_error_message: errorMessage(error),
            ...partialFailureOutput,
          });
          return {
            kind: "deferred" as const,
            job_type: jobType,
            next_attempt_at: nextAttemptAt,
            retry_attempt: retryAttempt,
            http_failure_count: nextHttpFailureCount,
            entity_failure_count: nextEntityFailureCount,
            defer_reason: deferReason,
            last_error_code: errorCode(error),
            ...(afterBatchApply ? { items_read: itemsRead, items_changed: changed, items_failed: failed } : {}),
            ...partialFailureOutput,
          };
        };

        const earlyOutcome = await runWithCollectorContext(collectorCtx, async () => {
          let iterator: AsyncIterator<readonly ProviderFixtureBatchItem[]>;
          let batch: IteratorResult<readonly ProviderFixtureBatchItem[]>;
          while (true) {
            await lockRenewal.assertHeld();
            attemptCount += 1;
            try {
              iterator = load(serverNow)[Symbol.asyncIterator]();
              batch = await iterator.next();
              break;
            } catch (error) {
              return handleLoaderDeferral(error, false);
            }
          }

          while (!batch.done) {
            itemsRead += batch.value.length;
            for (const item of batch.value) {
              const receipt = readCollectorReceipt(item.fixture) ?? readCollectorReceipt(item.payload.fixture);
              const targetId = fixtureManifestTargetId(item.fixture);
              if (receipt !== undefined && targetId !== null) {
                acceptedTargets.add(`${receipt.request_id}|${receipt.attempt_id}|${targetId}`);
              }
            }
            if (typeof this.fixtureSync.applyFixtureBatch === "function") {
              await this.fixtureSync.applyFixtureBatch(batch.value, serverNow, jobType, {
                assertHeld: () => lockRenewal.assertHeld(),
                onOutcome: (item, outcome) => {
                  tally(outcome);
                  if (isFailed(outcome)) {
                    const diagnostic = outcomeFailureDiagnostic(runningLog.sync_job_id, item, outcome, leagueId);
                    if (diagnostic !== null) recordFailure(diagnostic);
                  }
                },
                onError: (item, error) => {
                  failed += 1;
                  nonEntityFailed += 1;
                  recordFailure(exceptionFailureDiagnostic(runningLog.sync_job_id, item, error));
                },
              });
            } else {
              for (const item of batch.value) {
                await lockRenewal.assertHeld();
                try {
                  const outcome = typeof this.fixtureSync.applyFixtureForJob === "function"
                    ? await this.fixtureSync.applyFixtureForJob(item.fixture, item.payload, serverNow, item.seasonId, jobType)
                    : item.seasonId === undefined
                      ? await this.fixtureSync.applyFixture(item.fixture, item.payload, serverNow)
                      : await this.fixtureSync.applyFixture(item.fixture, item.payload, serverNow, item.seasonId);
                  tally(outcome);
                  if (isFailed(outcome)) {
                    const diagnostic = outcomeFailureDiagnostic(runningLog.sync_job_id, item, outcome, leagueId);
                    if (diagnostic !== null) recordFailure(diagnostic);
                  }
                } catch (error) {
                  failed += 1;
                  nonEntityFailed += 1;
                  recordFailure(exceptionFailureDiagnostic(runningLog.sync_job_id, item, error));
                }
              }
            }
            await lockRenewal.assertHeld();
            try {
              batch = await iterator.next();
            } catch (error) {
              return handleLoaderDeferral(error, true);
            }
          }

          await lockRenewal.assertHeld();
          await flushCollectorContextResults(collectorCtx, acceptedTargets, serverNow, () => lockRenewal.assertHeld());
          return null;
        });

        if (earlyOutcome !== null) {
          return earlyOutcome;
        }
        const failureOutput = failureDiagnostics.length > 0 ? {
          failure_diagnostics: failureDiagnostics,
          failure_diagnostics_omitted: failureDiagnosticsOmitted,
        } : {};
        if (failed > 0) {
          const suppressEntityOnlyBackoff =
            nonEntityFailed === 0 &&
            (jobType === SyncJobType.FullScheduleVerify ||
              (leagueId === undefined &&
                (jobType === SyncJobType.LiveMatch || jobType === SyncJobType.PostFinishVerify)));
          const prior = await this.priorFailureState(
            jobType,
            runningLog.sync_job_id,
            leagueId,
          );
          const retryAttempt = prior.entityFailureCount;
          const delayMinutes = suppressEntityOnlyBackoff ? null : nextRetryDelayMinutes(retryAttempt);
          const failureMessage = `provider fixture sync failed for ${failed}/${itemsRead} item(s)`;
          const completedAt = resolveCompletedAt();
          if (delayMinutes === null) {
            await syncLogs.update({
              ...runningLog,
              status: SyncJobStatus.Failed,
              attempt_count: attemptCount,
              finished_at: completedAt,
              items_read: itemsRead,
              items_changed: changed,
              items_failed: failed,
              http_failure_count: 0,
              entity_failure_count: retryAttempt,
              last_error_code: PROVIDER_FIXTURE_FAILED,
              last_error_message: failureMessage,
              ...failureOutput,
            });
            return {
              kind: "completed",
              job_type: jobType,
              items_read: itemsRead,
              items_changed: changed,
              items_failed: failed,
              ...failureOutput,
            };
          }
          const delayMs = applyJitter(
            delayMinutes * 60_000,
            SYNC_RETRY_V1.jitterPercent,
            this.random,
          );
          const nextAttemptAt = new Date(completedAt.getTime() + delayMs);
          await syncLogs.update({
            ...runningLog,
            status: SyncJobStatus.Deferred,
            attempt_count: attemptCount,
            finished_at: completedAt,
            items_read: itemsRead,
            items_changed: changed,
            items_failed: failed,
            retry_attempt: retryAttempt,
            http_failure_count: 0,
            entity_failure_count: retryAttempt + 1,
            next_attempt_at: nextAttemptAt,
            last_error_code: PROVIDER_FIXTURE_FAILED,
            last_error_message: failureMessage,
            ...failureOutput,
          });
          return {
            kind: "deferred",
            job_type: jobType,
            next_attempt_at: nextAttemptAt,
            retry_attempt: retryAttempt,
            http_failure_count: 0,
            entity_failure_count: retryAttempt + 1,
            last_error_code: PROVIDER_FIXTURE_FAILED,
            items_read: itemsRead,
            items_changed: changed,
            items_failed: failed,
            ...failureOutput,
          };
        }
        const completedAt = resolveCompletedAt();
        await syncLogs.update({
          ...runningLog,
          status: SyncJobStatus.Success,
          attempt_count: attemptCount,
          finished_at: completedAt,
          items_read: itemsRead,
          items_changed: changed,
          items_failed: failed,
          ...failureOutput,
        });
        return {
          kind: "completed",
          job_type: jobType,
          items_read: itemsRead,
          items_changed: changed,
          items_failed: failed,
          ...failureOutput,
        };
      } catch (error) {
        const stillHeld = await lockRenewal.assertHeld().then(() => true, () => false);
        if (stillHeld) {
          const completedAt = resolveCompletedAt();
          await syncLogs.update({
            ...runningLog,
            status: SyncJobStatus.Failed,
            attempt_count: attemptCount,
            finished_at: completedAt,
            items_failed: 1,
            last_error_code: errorCode(error),
            last_error_message: errorMessage(error),
          });
        }
        throw error;
      }
    } finally {
      lockRenewal.stop();
    }
  }
}

async function flushCollectorContextResults(
  collectorCtx: CollectorDispatchContext,
  acceptedTargets: ReadonlySet<string>,
  serverNow: Date,
  assertHeld: () => Promise<void>,
): Promise<void> {
  const ledger = installedCollectedResultLedger();
  if (ledger === null) return;
  const skippedTargets = collectorCtx.skippedTargets ?? [];
  if (
    typeof (ledger as Partial<CollectorLedger>).markConsumptionItemsSkipped === "function" &&
    skippedTargets.length > 0
  ) {
    const skippedByReceipt = new Map<string, {
      requestId: string;
      attemptId: string;
      items: Map<string, { targetId: string; skipReason: string }>;
    }>();
    for (const entry of skippedTargets) {
      if (entry.receipt.cache_state !== undefined) continue;
      const receiptKey = `${entry.receipt.request_id}|${entry.receipt.attempt_id}`;
      const targetKey = `${receiptKey}|${entry.targetId}`;
      if (acceptedTargets.has(targetKey) || collectorCtx.flushedSkippedKeys?.has(targetKey)) continue;
      let group = skippedByReceipt.get(receiptKey);
      if (group === undefined) {
        group = {
          requestId: entry.receipt.request_id,
          attemptId: entry.receipt.attempt_id,
          items: new Map(),
        };
        skippedByReceipt.set(receiptKey, group);
      }
      if (!group.items.has(entry.targetId)) {
        group.items.set(entry.targetId, {
          targetId: entry.targetId,
          skipReason: entry.reason || "filtered_out_by_loader",
        });
      }
    }
    for (const [, group] of [...skippedByReceipt.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
      if (group.items.size === 0) continue;
      await assertHeld();
      await ledger.markConsumptionItemsSkipped({
        requestId: group.requestId,
        attemptId: group.attemptId,
        consumer: "fixture_sync",
        items: [...group.items.values()],
        now: serverNow,
      });
    }
  }
  const emptyReceipts = collectorCtx.emptyReceipts ?? [];
  if (
    typeof (ledger as Partial<CollectorLedger>).completeEmptyCollectedResult === "function" &&
    emptyReceipts.length > 0
  ) {
    const seenEmpty = new Set<string>();
    for (const receipt of emptyReceipts) {
      if (receipt.cache_state === "applied") continue;
      const key = `${receipt.request_id}|${receipt.attempt_id}`;
      if (seenEmpty.has(key)) continue;
      seenEmpty.add(key);
      await assertHeld();
      await ledger.completeEmptyCollectedResult(
        receipt.request_id,
        receipt.attempt_id,
        "fixture_sync",
        serverNow,
      );
    }
  }
}
