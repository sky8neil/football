import { type ProviderLeagueRefs } from "../domain/config.js";
import { MatchStatus, Provider, SCHEMA_VERSION, SyncJobStatus, SyncJobType } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import {
  fixtureManifestTargetId,
  isPureQueryJob,
  type ApplicableCollectedResult,
  type CollectorLedger,
  type CollectorDuePollPair,
  type CollectorRecoveryTask,
  type ConsumptionManifestItem,
} from "../provider/collector-ledger.js";
import type { ApiFootballFixture } from "../provider/types.js";
import type { ActualStartOps } from "./actual-start-gate.js";
import { installedCollectedResultLedger, type CollectorReceipt } from "./collected-apply.js";
import { acquireDueMatchPollLease, DUE_MATCH_POLL_LOCK_KEY } from "./due-match-poll.js";
import { isBatchOrFallbackTaggedDueRow, replayDueMatchPollResult } from "./due-match-poll-run.js";
import type { DueMatchFallbackObserverFn } from "./due-match-observer.js";
import type { MatchPollFreeze } from "./match-poll-apply.js";
import type { MatchPollObservation } from "./match-poll-scheduler.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import {
  filterAndClassifySyncFixtures,
  hasSufficientSyncContext,
  isComparisonOnlySyncContext,
} from "./provider-sync-filter.js";
import {
  COLLECTOR_SYNC_LEASE_MS,
  COLLECTOR_SYNC_RENEW_INTERVAL_MS,
  jobLockKey,
  startJobLockRenewal,
} from "./provider-sync-job.js";

const DEFAULT_RECOVERY_TASK_BUDGET_MS = 25_000;

export interface ReplayCollectedOptions {
  actualStartOps?: ActualStartOps;
  providerLeagueRefs?: ProviderLeagueRefs;
  freeze?: MatchPollFreeze;
  observeFallback?: DueMatchFallbackObserverFn | undefined;
  log?: (entry: Record<string, unknown>) => void;
  leaseOwnerId?: string;
  leaseTtlMs?: number;
  proofTtlMs?: number;
  /** 独立恢复批次的任务预算（毫秒），默认 25s；deadline = min(now + budget, payload_expires_at)。 */
  recoveryTaskBudgetMs?: number;
}

export interface ReplayCollectedSummary {
  replayed: number;
  nonReplayable: number;
  emptyCompleted: number;
  busySkipped: number;
}

function fixturesFromPayload(payload: unknown, receipt: CollectorReceipt): ApiFootballFixture[] {
  const rows = Array.isArray(payload) ? payload : payload === null || payload === undefined ? [] : [payload];
  const fixtures: ApiFootballFixture[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
    fixtures.push({ ...(row as ApiFootballFixture), collector_receipt: receipt });
  }
  return fixtures;
}

// 子批次共享源 payload，只有自己的待处理明细可以参与筛选和版本判断。
async function scopedSyncFixtures(
  ledger: CollectorLedger,
  row: ApplicableCollectedResult,
  fixtures: ApiFootballFixture[],
): Promise<ApiFootballFixture[]> {
  if (!row.manifest?.complete || !row.manifest.source_request_id) return fixtures;
  const pending = await ledger.pendingFixtureTargets(row.request_id, row.attempt_id);
  const scope = new Set((row.manifest.items ?? []).filter((item) => pending.has(item.target_id)).map((item) => item.target_id));
  return fixtures.filter((fixture) => scope.has(fixtureManifestTargetId(fixture) ?? ""));
}

function validSyncJobType(value: string | null): SyncJobType | null {
  if (value === null) return null;
  return (Object.values(SyncJobType) as string[]).includes(value) ? (value as SyncJobType) : null;
}

function inferSyncJobType(row: ApplicableCollectedResult): SyncJobType | null {
  const explicit = validSyncJobType(row.job_type);
  if (explicit !== null) return explicit;
  switch (row.job) {
    case "live": return SyncJobType.LiveMatch;
    case "verify": return SyncJobType.PostFinishVerify;
    case "fixtures": return SyncJobType.FutureSchedule;
    default: return null;
  }
}

async function rescheduleLegacyMatches(
  repo: AppRepository,
  row: ApplicableCollectedResult,
  now: Date,
  explicitJobType?: SyncJobType | null,
): Promise<void> {
  const targetMatchIds = new Set<string>();
  const isDueMatchPollResult = row.consumer === "due_match_poll" || row.manifest?.consumer === "due_match_poll";
  const hasDueTargetList = isDueMatchPollResult && (row.manifest?.items?.length ?? 0) > 0;
  for (const item of row.manifest?.items ?? []) {
    const matchId = typeof item.match_basis?.match_id === "string"
      ? item.match_basis.match_id
      : (item.canonical_match_id ?? item.target_id);
    if (matchId) targetMatchIds.add(matchId);
  }
  const fixtures = fixturesFromPayload(row.payload, {
    request_id: row.request_id,
    attempt_id: row.attempt_id,
    job: row.job,
  });
  if (repo.matchProviderMappings !== undefined && !hasDueTargetList) {
    for (const fixture of fixtures) {
      const provider = String(fixture.provider ?? row.provider);
      const externalId = fixture.fixture?.id === undefined || fixture.fixture?.id === null
        ? ""
        : String(fixture.fixture.id).trim();
      if (!externalId) continue;
      const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(provider as Provider, externalId).catch(() => null);
      if (mapping !== null) targetMatchIds.add(mapping.match_id);
    }
  }
  for (const matchId of targetMatchIds) {
    const match = await repo.matches.findById(matchId).catch(() => null);
    if (match === null) continue;
    if (match.match_status === MatchStatus.Cancelled || match.match_status === MatchStatus.Abandoned) continue;
    if (match.match_status === MatchStatus.Finished && match.result_version > 0 && match.recheck_status !== "pending") continue;
    if (match.next_poll_at !== null && match.next_poll_at !== undefined && match.next_poll_at.getTime() <= now.getTime()) continue;
    if (repo.matches.patchFields !== undefined) {
      await repo.matches.patchFields(match.match_id, { next_poll_at: now, updated_at: now }).catch(() => undefined);
    } else {
      await repo.matches.update({ ...match, next_poll_at: now, updated_at: now }).catch(() => undefined);
    }
  }

  const jobType = explicitJobType ?? inferSyncJobType(row);
  if (!isDueMatchPollResult && jobType !== null && repo.syncLogs !== undefined && typeof repo.syncLogs.insert === "function") {
    const latest = await repo.syncLogs.findLatestByJobType?.(jobType).catch(() => null);
    const alreadyDueDeferred =
      latest?.status === SyncJobStatus.Deferred
      && latest.next_attempt_at !== null
      && latest.next_attempt_at !== undefined
      && latest.next_attempt_at.getTime() <= now.getTime();
    if (latest?.status !== SyncJobStatus.Running && !alreadyDueDeferred) {
      await repo.syncLogs.insert({
        schema_version: SCHEMA_VERSION,
        sync_job_id: newUuid(),
        job_type: jobType,
        status: SyncJobStatus.Deferred,
        started_at: now,
        finished_at: now,
        attempt_count: 1,
        items_read: 0,
        items_changed: 0,
        items_failed: 0,
        retry_attempt: 0,
        next_attempt_at: now,
        last_error_code: "COLLECTED_REPLAY_INSUFFICIENT_CONTEXT",
        last_error_message: "collected result lacked replay context; rescheduled",
        created_at: now,
      }).catch(() => undefined);
    }
  }
}

export function matchVersionFromBasis(matchBasis: unknown): number | null {
  if (typeof matchBasis !== "object" || matchBasis === null || Array.isArray(matchBasis)) return null;
  const version = (matchBasis as Record<string, unknown>).result_version;
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 0
    ? version
    : null;
}

export function isMatchNewerThanRecovery(
  match: Match,
  observedAt: Date,
  dispatchedMatchVersion: number | null,
): boolean {
  if (
    dispatchedMatchVersion !== null &&
    Number.isSafeInteger(dispatchedMatchVersion) &&
    dispatchedMatchVersion >= 0 &&
    match.result_version > dispatchedMatchVersion
  ) {
    return true;
  }
  const obsMs = observedAt.getTime();
  if (match.last_valid_observed_at != null && match.last_valid_observed_at.getTime() > obsMs) {
    return true;
  }
  if (match.live_score_updated_at != null && match.live_score_updated_at.getTime() > obsMs) {
    return true;
  }
  if (match.provider_last_observed?.observed_at != null && match.provider_last_observed.observed_at.getTime() > obsMs) {
    return true;
  }
  if (match.last_data_changed_at != null && match.last_data_changed_at.getTime() > obsMs) {
    return true;
  }
  if (match.finish_detected_at != null && match.finish_detected_at.getTime() > obsMs) {
    return true;
  }
  return false;
}

async function applyFixtureSyncRowHeld(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  freshRow: ApplicableCollectedResult;
  freshObservedAt: Date;
  freshJobType: SyncJobType;
  now: Date;
  assertHeld: () => Promise<void>;
  options?: ReplayCollectedOptions | undefined;
}): Promise<"replayed" | "non_replayable" | "skipped"> {
  const { repo, ledger, freshRow, freshObservedAt, freshJobType, now, assertHeld, options } = input;
  const syncContext = freshRow.manifest?.sync_context ?? null;
  if (isComparisonOnlySyncContext(syncContext)) {
    await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "comparison_only", now);
    return "non_replayable";
  }
  if (!hasSufficientSyncContext(freshJobType, syncContext)) {
    await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "missing_sync_context", now);
    await rescheduleLegacyMatches(repo, freshRow, now, freshJobType);
    return "non_replayable";
  }

  const receipt: CollectorReceipt = {
    request_id: freshRow.request_id,
    attempt_id: freshRow.attempt_id,
    job: freshRow.job,
    observed_at: freshObservedAt.toISOString(),
  };
  const fixtures = fixturesFromPayload(freshRow.payload, receipt);
  if (fixtures.length === 0) {
    await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "invalid_payload", now);
    return "non_replayable";
  }

  const classified = await filterAndClassifySyncFixtures({
    repo,
    fixtures: await scopedSyncFixtures(ledger, freshRow, fixtures),
    syncContext,
    serverNow: freshObservedAt,
    providerLeagueRefs: options?.providerLeagueRefs,
  });

  const acceptedTargetIds = new Set<string>();
  const pendingManifestItems: ConsumptionManifestItem[] = [];
  for (const entry of classified.accepted) {
    if (entry.targetId === null) continue;
    if (acceptedTargetIds.has(entry.targetId)) continue;
    acceptedTargetIds.add(entry.targetId);
    pendingManifestItems.push({
      target_id: entry.targetId,
      canonical_match_id: entry.canonicalMatchId,
      match_basis: entry.matchBasis,
    });
  }

  const skippedTargetIds = new Set<string>();
  const skippedItems: Array<{
    targetId: string;
    canonicalMatchId?: string | null;
    skipReason: string;
    matchBasis?: Record<string, unknown>;
  }> = [];
  for (const entry of classified.skipped) {
    if (entry.targetId === null) continue;
    if (acceptedTargetIds.has(entry.targetId) || skippedTargetIds.has(entry.targetId)) continue;
    skippedTargetIds.add(entry.targetId);
    skippedItems.push({
      targetId: entry.targetId,
      canonicalMatchId: entry.canonicalMatchId,
      skipReason: entry.skipReason,
      matchBasis: entry.matchBasis,
    });
  }

  let pendingBatchItems = classified.accepted.map((entry) => ({
    fixture: entry.fixture,
    payload: entry.payload,
    ...(entry.seasonId === undefined ? {} : { seasonId: entry.seasonId }),
  }));
  let applicationErrors = 0;
  const finalizeOutcome = async (): Promise<"replayed" | "skipped"> => {
    const readFinalState = (ledger as Partial<CollectorLedger>).getCollectedResultWithState;
    if (typeof readFinalState === "function") {
      const finalRow = await readFinalState.call(ledger, freshRow.request_id, freshRow.attempt_id, now).catch(() => null);
      return finalRow?.state === "applied" ? "replayed" : "skipped";
    }
    return applicationErrors > 0 ? "skipped" : "replayed";
  };

  if (typeof (ledger as Partial<CollectorLedger>).registerConsumptionManifest === "function") {
    await assertHeld();
    const hasNullTargetAccepted = classified.accepted.some((entry) => entry.targetId === null);
    const reg = await ledger.registerConsumptionManifest({
      requestId: freshRow.request_id,
      attemptId: freshRow.attempt_id,
      consumer: "fixture_sync",
      items: pendingManifestItems,
      skippedItems,
      complete: !hasNullTargetAccepted,
      now,
    });
    if (reg.status === "applied") {
      return finalizeOutcome();
    }
    if (reg.status !== "collected") {
      return "skipped";
    }
    pendingBatchItems = classified.accepted
      .filter((entry) => {
        if (entry.targetId === null) return true;
        const status = reg.itemStatuses.get(entry.targetId);
        return status === "pending" || (status === undefined && !(freshRow.manifest?.complete && freshRow.manifest.source_request_id));
      })
      .map((entry) => ({
        fixture: entry.fixture,
        payload: entry.payload,
        ...(entry.seasonId === undefined ? {} : { seasonId: entry.seasonId }),
      }));
  }

  if (pendingBatchItems.length === 0) {
    return finalizeOutcome();
  }

  await assertHeld();
  const service = new ProviderFixtureSyncService(
    repo,
    undefined,
    options?.providerLeagueRefs,
    undefined,
    options?.actualStartOps,
  );
  await service.applyFixtureBatch(
    pendingBatchItems,
    freshObservedAt,
    freshJobType,
    {
      assertHeld,
      onOutcome: () => undefined,
      onError: (item, error) => {
        applicationErrors += 1;
        console.warn(JSON.stringify({
          event: "collected_result_replay_failed",
          request_id: freshRow.request_id,
          attempt_id: freshRow.attempt_id,
          fixture_id: item.fixture.fixture?.id ?? null,
          message: error instanceof Error ? error.message : String(error),
        }));
      },
    },
  );
  return finalizeOutcome();
}

async function acquireSyncReplayLock(
  repo: AppRepository,
  lockKey: string,
  now: Date,
  options?: ReplayCollectedOptions,
): Promise<{ ownerId: string; assertHeld: () => Promise<void>; release: () => Promise<void> } | null> {
  const ownerId = options?.leaseOwnerId ?? `collected-replay-${newUuid()}`;
  const leaseTtlMs = options?.leaseTtlMs ?? COLLECTOR_SYNC_LEASE_MS;
  const renewIntervalMs = Math.min(COLLECTOR_SYNC_RENEW_INTERVAL_MS, Math.max(1, Math.floor(leaseTtlMs / 2)));
  const wallNowMs = Date.now();
  const effectiveNowMs = Math.max(wallNowMs, now.getTime());
  const lockClock = () => Math.max(Date.now(), now.getTime());
  const leaseUntil = new Date(effectiveNowMs + leaseTtlMs);
  const acquired = repo.jobLocks === undefined
    ? true
    : effectiveNowMs > wallNowMs
      ? await repo.jobLocks.acquire(lockKey, ownerId, leaseUntil, new Date(effectiveNowMs))
      : await repo.jobLocks.acquire(lockKey, ownerId, leaseUntil);
  if (!acquired) return null;

  const lockRenewal = repo.jobLocks === undefined
    ? null
    : startJobLockRenewal(repo, lockKey, ownerId, {
        now: lockClock,
        leaseMs: leaseTtlMs,
        renewIntervalMs,
        proofTtlMs: options?.proofTtlMs ?? 0,
      });

  return {
    ownerId,
    assertHeld: async () => {
      if (lockRenewal !== null) {
        await lockRenewal.assertHeld();
      }
    },
    release: async () => {
      lockRenewal?.stop();
      await repo.jobLocks?.release(lockKey, ownerId).catch(() => undefined);
    },
  };
}

/** 启动/周期恢复：先对账超期结果，再按原 consumer 与完整上下文重放仍可入库的 collected 结果与待恢复任务。 */
export async function replayApplicableCollectedResults(
  repo: AppRepository,
  now: Date,
  ledger: CollectorLedger | null = installedCollectedResultLedger(),
  options?: ReplayCollectedOptions,
): Promise<ReplayCollectedSummary> {
  const summary: ReplayCollectedSummary = {
    replayed: 0,
    nonReplayable: 0,
    emptyCompleted: 0,
    busySkipped: 0,
  };
  if (ledger === null) return summary;
  if (typeof ledger.reconcileExpiredAttempts === "function") {
    await ledger.reconcileExpiredAttempts(now);
  }
  await ledger.reconcilePendingResults(now);
  const pendingRecoveryTasks = typeof (ledger as Partial<CollectorLedger>).listPendingRecoveryTasks === "function"
    ? await ledger.listPendingRecoveryTasks(now)
    : [];
  const rows = await ledger.listApplicableCollectedResults(now);
  const liveResultRefs = new Set(rows.map((row) => `${row.request_id}|${row.attempt_id}`));
  const handledSourceKeys = new Set<string>();

  for (const row of rows) {
    if (row.replayable === false || row.consumer === "query" || isPureQueryJob(row.job)) {
      await ledger.markResultNonReplayable(row.request_id, row.attempt_id, "pure_query_or_non_replayable", now);
      summary.nonReplayable += 1;
      continue;
    }

    const consumer = row.consumer;
    const observedAt = row.observed_at;
    const isEmptyArray = Array.isArray(row.payload) && row.payload.length === 0;
    if (consumer === "due_match_poll" || consumer === "fixture_sync") {
      handledSourceKeys.add(`${row.request_id}|${row.attempt_id}|${consumer}`);
    }

    if (consumer === "due_match_poll") {
      // R5-01：先获取原 due_match_poll 轮询租约，锁忙直接跳过；锁内重读状态后再判缺清单/空结果/关联重放。
      const lease = await acquireDueMatchPollLease(repo, now, options?.log);
      if (lease === null) {
        summary.busySkipped += 1;
        continue;
      }
      try {
        await lease.assertHeld();
        const freshRow = typeof (ledger as Partial<CollectorLedger>).getApplicableCollectedResult === "function"
          ? await ledger.getApplicableCollectedResult(row.request_id, row.attempt_id, now)
          : row;
        if (freshRow === null || freshRow.replayable === false || freshRow.consumer !== "due_match_poll") {
          continue;
        }
        const freshObservedAt = freshRow.observed_at;
        if (freshObservedAt === null) {
          await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "missing_context", now);
          await rescheduleLegacyMatches(repo, freshRow, now);
          summary.nonReplayable += 1;
          continue;
        }
        const pairGroup = typeof (ledger as Partial<CollectorLedger>).findDuePollPairsByResult === "function"
          ? await ledger.findDuePollPairsByResult(freshRow.request_id, freshRow.attempt_id)
          : null;
        const freshEmptyArray = Array.isArray(freshRow.payload) && freshRow.payload.length === 0;
        const hasManifest = freshRow.manifest !== null
          && Array.isArray(freshRow.manifest.items)
          && freshRow.manifest.items.length > 0;
        const isTaggedBatchOrFallback = isBatchOrFallbackTaggedDueRow(freshRow);
        if (pairGroup === null && !freshEmptyArray && !hasManifest && !isTaggedBatchOrFallback) {
          await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "missing_due_manifest", now);
          await rescheduleLegacyMatches(repo, freshRow, now);
          summary.nonReplayable += 1;
          continue;
        }
        if (pairGroup === null && freshEmptyArray && !isTaggedBatchOrFallback) {
          await ledger.completeEmptyCollectedResult(freshRow.request_id, freshRow.attempt_id, "due_match_poll", freshObservedAt);
          summary.emptyCompleted += 1;
          continue;
        }
        const pendingDueRefs = new Set((pairGroup?.pairs ?? []).filter((pair) => !pair.consumed).flatMap(duePairResultRefs));
        const hasPendingGroupRecovery = pendingRecoveryTasks.some((pending) => {
          if (pending.consumer !== "due_match_poll" || pending.business_lock_key !== DUE_MATCH_POLL_LOCK_KEY) return false;
          const sourceRef = `${pending.source_request_id}|${pending.source_attempt_id}`;
          const recoveryRef = pending.recovery_request_id === null || pending.recovery_attempt_id === null
            ? null
            : `${pending.recovery_request_id}|${pending.recovery_attempt_id}`;
          const isLive = liveResultRefs.has(sourceRef) || (recoveryRef !== null && liveResultRefs.has(recoveryRef));
          return !isLive && (pendingDueRefs.has(sourceRef) || (recoveryRef !== null && pendingDueRefs.has(recoveryRef)));
        });
        if (hasPendingGroupRecovery) {
          // 留给恢复任务在同一 due 租约内先重绑整组，再执行关联消费。
          continue;
        }
        const res = await replayDueMatchPollResult({
          repo,
          ledger,
          row: freshRow,
          observedAt: freshObservedAt,
          replayNow: now,
          existingLease: lease,
          ...(options?.actualStartOps === undefined ? {} : { actualStart: options.actualStartOps }),
          ...(options?.freeze === undefined ? {} : { freeze: options.freeze }),
          ...(options?.observeFallback === undefined ? {} : { observeFallback: options.observeFallback }),
          ...(options?.log === undefined ? {} : { log: options.log }),
        });
        if (res.status === "lease_busy") summary.busySkipped += 1;
        else if (res.status === "discarded") summary.nonReplayable += 1;
        else summary.replayed += 1;
      } finally {
        await lease.release();
      }
      continue;
    }

    if (consumer === null || observedAt === null) {
      await ledger.markResultNonReplayable(row.request_id, row.attempt_id, "missing_context", now);
      await rescheduleLegacyMatches(repo, row, now);
      summary.nonReplayable += 1;
      continue;
    }

    if (consumer !== "fixture_sync") {
      await ledger.markResultNonReplayable(row.request_id, row.attempt_id, "unknown_consumer", now);
      await rescheduleLegacyMatches(repo, row, now);
      summary.nonReplayable += 1;
      continue;
    }

    if (isComparisonOnlySyncContext(row.manifest?.sync_context)) {
      await ledger.markResultNonReplayable(row.request_id, row.attempt_id, "comparison_only", now);
      summary.nonReplayable += 1;
      continue;
    }

    const jobType = validSyncJobType(row.job_type);
    if (!isEmptyArray && jobType === null) {
      await ledger.markResultNonReplayable(row.request_id, row.attempt_id, "missing_job_type", now);
      await rescheduleLegacyMatches(repo, row, now);
      summary.nonReplayable += 1;
      continue;
    }

    if (isEmptyArray) {
      await ledger.completeEmptyCollectedResult(row.request_id, row.attempt_id, "fixture_sync", observedAt);
      summary.emptyCompleted += 1;
      continue;
    }

    if (jobType === null) {
      await ledger.markResultNonReplayable(row.request_id, row.attempt_id, "missing_job_type", now);
      await rescheduleLegacyMatches(repo, row, now);
      summary.nonReplayable += 1;
      continue;
    }

    const lockKey = jobLockKey(jobType);
    const syncLease = await acquireSyncReplayLock(repo, lockKey, now, options);
    if (syncLease === null) {
      summary.busySkipped += 1;
      continue;
    }

    try {
      await syncLease.assertHeld();
      const freshRow = typeof (ledger as Partial<CollectorLedger>).getApplicableCollectedResult === "function"
        ? await ledger.getApplicableCollectedResult(row.request_id, row.attempt_id, now)
        : row;
      if (freshRow === null || freshRow.replayable === false || freshRow.consumer !== "fixture_sync") {
        continue;
      }

      const freshObservedAt = freshRow.observed_at;
      const freshJobType = validSyncJobType(freshRow.job_type);
      const freshEmptyArray = Array.isArray(freshRow.payload) && freshRow.payload.length === 0;
      if (freshObservedAt === null || (!freshEmptyArray && freshJobType === null)) {
        await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "missing_context", now);
        await rescheduleLegacyMatches(repo, freshRow, now, freshJobType);
        summary.nonReplayable += 1;
        continue;
      }
      if (freshEmptyArray) {
        await ledger.completeEmptyCollectedResult(freshRow.request_id, freshRow.attempt_id, "fixture_sync", freshObservedAt);
        summary.emptyCompleted += 1;
        continue;
      }

      const outcome = await applyFixtureSyncRowHeld({
        repo,
        ledger,
        freshRow,
        freshObservedAt,
        freshJobType: freshJobType!,
        now,
        assertHeld: syncLease.assertHeld,
        options,
      });
      if (outcome === "replayed") summary.replayed += 1;
      else if (outcome === "non_replayable") summary.nonReplayable += 1;
    } finally {
      await syncLease.release();
    }
  }

  // R6-01：扫描持久化恢复任务（原请求 deadline 已过但 payload 仍在有效期内，且原生产者已崩溃失锁）
  if (typeof (ledger as Partial<CollectorLedger>).createRecoveryBatch === "function") {
    for (const task of pendingRecoveryTasks) {
      const sourceKey = `${task.source_request_id}|${task.source_attempt_id}|${task.consumer}`;
      if (handledSourceKeys.has(sourceKey)) continue;
      handledSourceKeys.add(sourceKey);
      await processPendingRecoveryTask({
        repo,
        ledger,
        task,
        now,
        summary,
        options,
        handledSourceKeys,
        pendingTasks: pendingRecoveryTasks,
        liveResultRefs,
      });
    }
  }

  return summary;
}

type DueRecoveryLease = NonNullable<Awaited<ReturnType<typeof acquireDueMatchPollLease>>>;

function duePairResultRefs(pair: CollectorDuePollPair): string[] {
  const refs: string[] = [];
  if (pair.primary_request_id !== null && pair.primary_attempt_id !== null) {
    refs.push(`${pair.primary_request_id}|${pair.primary_attempt_id}`);
  }
  if (pair.fallback_request_id !== null && pair.fallback_attempt_id !== null) {
    refs.push(`${pair.fallback_request_id}|${pair.fallback_attempt_id}`);
  }
  for (const attempt of pair.fallback_attempts ?? []) {
    if (attempt.request_id !== null && attempt.attempt_id !== null) {
      refs.push(`${attempt.request_id}|${attempt.attempt_id}`);
    }
  }
  return refs;
}

async function prepareDueRecoveryBatch(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  task: CollectorRecoveryTask;
  pairs: CollectorDuePollPair[];
  now: Date;
  taskBudgetMs: number;
  lease: DueRecoveryLease;
  summary: ReplayCollectedSummary;
}): Promise<{ task: CollectorRecoveryTask; recoveryRow: ApplicableCollectedResult } | null> {
  const { repo, ledger, task, pairs, now, taskBudgetMs, lease, summary } = input;
  const freshTask = typeof ledger.getRecoveryTask === "function"
    ? await ledger.getRecoveryTask(task.recovery_id)
    : task;
  if (freshTask === null || freshTask.status !== "pending") return null;

  const sourceRow = typeof ledger.getCollectedResultWithState === "function"
    ? await ledger.getCollectedResultWithState(freshTask.source_request_id, freshTask.source_attempt_id, now)
    : null;
  if (freshTask.payload_expires_at.getTime() <= now.getTime()) {
    await ledger.closeRecoveryTask({ recoveryId: freshTask.recovery_id, reason: "payload_expired", status: "expired", now });
    if (sourceRow !== null) await rescheduleLegacyMatches(repo, sourceRow, now);
    summary.nonReplayable += 1;
    return null;
  }
  if (sourceRow === null || sourceRow.replayable === false || sourceRow.state === "applied" || sourceRow.state === "discarded") {
    await ledger.closeRecoveryTask({
      recoveryId: freshTask.recovery_id,
      reason: sourceRow?.state === "applied" ? "already_consumed" : "missing_source",
      status: "closed",
      now,
    });
    if (sourceRow === null) summary.nonReplayable += 1;
    return null;
  }

  const isEmptyPayload = Array.isArray(sourceRow.payload) && sourceRow.payload.length === 0;
  const hasManifest = sourceRow.manifest !== null
    && Array.isArray(sourceRow.manifest.items)
    && sourceRow.manifest.items.length > 0;
  if (pairs.length === 0 && !isEmptyPayload && !hasManifest) {
    await ledger.closeRecoveryTask({ recoveryId: freshTask.recovery_id, reason: "missing_due_manifest", status: "closed", now });
    await rescheduleLegacyMatches(repo, sourceRow, now);
    summary.nonReplayable += 1;
    return null;
  }

  // 锁内逐目标校验 match_basis.result_version 与 observed_at，缺少版本基线时仍保留时间新鲜度校验。
  const skipTargetIds = new Map<string, string>();
  const candidateTargets: Array<{ targetId: string; matchId: string }> = pairs.length > 0
    ? pairs.map((pair) => ({ targetId: pair.canonical_match_id, matchId: pair.match_id }))
    : (sourceRow.manifest?.items ?? []).map((item) => ({
        targetId: item.target_id,
        matchId: typeof item.match_basis?.match_id === "string"
          ? item.match_basis.match_id
          : (item.canonical_match_id ?? item.target_id),
      }));
  let checkedTargets = 0;
  for (const candidate of candidateTargets) {
    const currentMatch = await repo.matches.findById(candidate.matchId).catch(() => null);
    if (currentMatch === null) continue;
    checkedTargets += 1;
    const sourceItem = sourceRow.manifest?.items?.find((item) =>
      item.target_id === candidate.targetId || item.canonical_match_id === candidate.targetId,
    );
    if (isMatchNewerThanRecovery(currentMatch, freshTask.observed_at, matchVersionFromBasis(sourceItem?.match_basis))) {
      skipTargetIds.set(candidate.targetId, "stale_match_version_or_newer_observation");
    }
  }
  if (checkedTargets > 0 && skipTargetIds.size >= checkedTargets && candidateTargets.length === checkedTargets) {
    await ledger.closeRecoveryTask({
      recoveryId: freshTask.recovery_id,
      reason: "stale_match_version_or_newer_observation",
      status: "closed",
      now,
    });
    await rescheduleLegacyMatches(repo, sourceRow, now);
    return null;
  }

  await lease.assertHeld();
  const batch = await ledger.createRecoveryBatch({
    recoveryId: freshTask.recovery_id,
    now,
    taskBudgetMs,
    currentLockOwner: lease.owner_id,
    ...(skipTargetIds.size > 0 ? { skipTargetIds } : {}),
  });
  if (batch.status === "expired") {
    await rescheduleLegacyMatches(repo, sourceRow, now);
    summary.nonReplayable += 1;
    return null;
  }
  if (batch.status !== "ready") return null;
  return { task: freshTask, recoveryRow: batch.recoveryRow };
}

async function processPendingRecoveryTask(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  task: CollectorRecoveryTask;
  now: Date;
  summary: ReplayCollectedSummary;
  options?: ReplayCollectedOptions | undefined;
  handledSourceKeys?: Set<string>;
  pendingTasks: readonly CollectorRecoveryTask[];
  liveResultRefs: ReadonlySet<string>;
}): Promise<void> {
  const { repo, ledger, task, now, summary, options, handledSourceKeys, pendingTasks, liveResultRefs } = input;
  const taskBudgetMs = options?.recoveryTaskBudgetMs ?? DEFAULT_RECOVERY_TASK_BUDGET_MS;

  if (task.consumer === "due_match_poll" && task.business_lock_key === DUE_MATCH_POLL_LOCK_KEY) {
    const lease = await acquireDueMatchPollLease(repo, now, options?.log);
    if (lease === null) {
      summary.busySkipped += 1;
      return;
    }
    try {
      await lease.assertHeld();
      const freshTask = typeof ledger.getRecoveryTask === "function"
        ? await ledger.getRecoveryTask(task.recovery_id)
        : task;
      if (freshTask === null || freshTask.status !== "pending") return;

      const sourceRow = typeof ledger.getCollectedResultWithState === "function"
        ? await ledger.getCollectedResultWithState(freshTask.source_request_id, freshTask.source_attempt_id, now)
        : null;

      if (freshTask.payload_expires_at.getTime() <= now.getTime()) {
        await ledger.closeRecoveryTask({
          recoveryId: freshTask.recovery_id,
          reason: "payload_expired",
          status: "expired",
          now,
        });
        if (sourceRow !== null) {
          await rescheduleLegacyMatches(repo, sourceRow, now);
        }
        summary.nonReplayable += 1;
        return;
      }

      if (sourceRow === null || sourceRow.replayable === false || sourceRow.state === "applied" || sourceRow.state === "discarded") {
        await ledger.closeRecoveryTask({
          recoveryId: freshTask.recovery_id,
          reason: sourceRow?.state === "applied" ? "already_consumed" : "missing_source",
          status: "closed",
          now,
        });
        if (sourceRow === null) {
          summary.nonReplayable += 1;
        }
        return;
      }

      let pairGroup = typeof ledger.findDuePollPairsByResult === "function"
        ? await ledger.findDuePollPairsByResult(sourceRow.request_id, sourceRow.attempt_id)
        : null;
      if (
        (pairGroup === null || pairGroup.pairs.length === 0)
        && freshTask.recovery_request_id !== null
        && freshTask.recovery_attempt_id !== null
        && typeof ledger.findDuePollPairsByResult === "function"
      ) {
        pairGroup = await ledger.findDuePollPairsByResult(freshTask.recovery_request_id, freshTask.recovery_attempt_id);
      }
      if (pairGroup !== null && pairGroup.pairs.length > 0 && pairGroup.pairs.every((pair) => pair.consumed)) {
        await ledger.closeRecoveryTask({
          recoveryId: freshTask.recovery_id,
          reason: "pair_batch_consumed",
          status: "closed",
          now,
        });
        return;
      }
      const isEmptyPayload = Array.isArray(sourceRow.payload) && sourceRow.payload.length === 0;
      const hasManifest = sourceRow.manifest !== null
        && Array.isArray(sourceRow.manifest.items)
        && sourceRow.manifest.items.length > 0;
      if (pairGroup === null && !isEmptyPayload && !hasManifest) {
        await ledger.closeRecoveryTask({
          recoveryId: freshTask.recovery_id,
          reason: "missing_due_manifest",
          status: "closed",
          now,
        });
        await rescheduleLegacyMatches(repo, sourceRow, now);
        summary.nonReplayable += 1;
        return;
      }

      const groupPairs = pairGroup?.pairs.filter((pair) => !pair.consumed) ?? [];
      const groupRefs = new Set(groupPairs.flatMap(duePairResultRefs));
      const candidateTasks = pendingTasks.filter((candidate) => {
        if (candidate.consumer !== "due_match_poll" || candidate.business_lock_key !== DUE_MATCH_POLL_LOCK_KEY) return false;
        const sourceRef = `${candidate.source_request_id}|${candidate.source_attempt_id}`;
        if (liveResultRefs.has(sourceRef)) return false;
        const recoveryRef = candidate.recovery_request_id === null || candidate.recovery_attempt_id === null
          ? null
          : `${candidate.recovery_request_id}|${candidate.recovery_attempt_id}`;
        return groupRefs.has(sourceRef) || (recoveryRef !== null && groupRefs.has(recoveryRef));
      });
      if (
        !liveResultRefs.has(`${freshTask.source_request_id}|${freshTask.source_attempt_id}`)
        && !candidateTasks.some((candidate) => candidate.recovery_id === freshTask.recovery_id)
      ) {
        candidateTasks.push(freshTask);
      }
      candidateTasks.sort((left, right) =>
        `${left.source_request_id}|${left.source_attempt_id}`.localeCompare(`${right.source_request_id}|${right.source_attempt_id}`),
      );

      // 先在 due 租约内为同组所有未完成来源建立/复用恢复批次，再让关联重放看到完整主备关系。
      const prepared: Array<{ task: CollectorRecoveryTask; recoveryRow: ApplicableCollectedResult }> = [];
      for (const candidateTask of candidateTasks) {
        handledSourceKeys?.add(`${candidateTask.source_request_id}|${candidateTask.source_attempt_id}|${candidateTask.consumer}`);
        const candidateRefs = new Set([
          `${candidateTask.source_request_id}|${candidateTask.source_attempt_id}`,
          ...(candidateTask.recovery_request_id !== null && candidateTask.recovery_attempt_id !== null
            ? [`${candidateTask.recovery_request_id}|${candidateTask.recovery_attempt_id}`]
            : []),
        ]);
        const candidatePairs = groupPairs.filter((pair) => duePairResultRefs(pair).some((ref) => candidateRefs.has(ref)));
        const batch = await prepareDueRecoveryBatch({
          repo,
          ledger,
          task: candidateTask,
          pairs: candidatePairs,
          now,
          taskBudgetMs,
          lease,
          summary,
        });
        if (batch !== null) prepared.push(batch);
      }
      if (prepared.length === 0) return;

      // 单次关联重放会加载已重绑的 primary、fallback 与 fallback_attempts 全部回执。
      await lease.assertHeld();
      const selected = prepared.find((item) => item.recoveryRow.manifest?.role === "primary") ?? prepared[0]!;
      const res = await replayDueMatchPollResult({
        repo,
        ledger,
        row: selected.recoveryRow,
        observedAt: selected.task.observed_at,
        replayNow: now,
        existingLease: lease,
        ...(options?.actualStartOps === undefined ? {} : { actualStart: options.actualStartOps }),
        ...(options?.freeze === undefined ? {} : { freeze: options.freeze }),
        ...(options?.observeFallback === undefined ? {} : { observeFallback: options.observeFallback }),
        ...(options?.log === undefined ? {} : { log: options.log }),
      });
      if (res.status === "lease_busy") {
        summary.busySkipped += 1;
      } else if (res.status === "discarded") {
        for (const item of prepared) {
          await ledger.closeRecoveryTask({
            recoveryId: item.task.recovery_id,
            reason: "orphan_batch_or_fallback_result",
            status: "closed",
            now,
          });
        }
        summary.nonReplayable += 1;
      } else if (res.status === "applied") {
        let allPreparedApplied = true;
        for (const item of prepared) {
          const finalRow = await ledger.getCollectedResultWithState(item.recoveryRow.request_id, item.recoveryRow.attempt_id, now);
          if (finalRow?.state !== "applied") {
            allPreparedApplied = false;
            continue;
          }
          await ledger.closeRecoveryTask({ recoveryId: item.task.recovery_id, reason: "recovered", status: "recovered", now });
        }
        if (allPreparedApplied) summary.replayed += 1;
      }
    } finally {
      await lease.release();
    }
    return;
  }

  // fixture_sync 恢复路径：使用 90 秒可续租业务锁
  const syncLease = await acquireSyncReplayLock(repo, task.business_lock_key, now, options);
  if (syncLease === null) {
    summary.busySkipped += 1;
    return;
  }

  try {
    await syncLease.assertHeld();
    const freshTask = typeof ledger.getRecoveryTask === "function"
      ? await ledger.getRecoveryTask(task.recovery_id)
      : task;
    if (freshTask === null || freshTask.status !== "pending") return;

    const sourceRow = typeof ledger.getCollectedResultWithState === "function"
      ? await ledger.getCollectedResultWithState(freshTask.source_request_id, freshTask.source_attempt_id, now)
      : null;
    const freshJobType = sourceRow === null ? null : validSyncJobType(sourceRow.job_type);

    if (freshTask.payload_expires_at.getTime() <= now.getTime()) {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: "payload_expired",
        status: "expired",
        now,
      });
      if (sourceRow !== null) {
        await rescheduleLegacyMatches(repo, sourceRow, now, freshJobType);
      }
      summary.nonReplayable += 1;
      return;
    }

    if (sourceRow === null || sourceRow.replayable === false || sourceRow.state === "applied" || sourceRow.state === "discarded") {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: sourceRow?.state === "applied" ? "already_consumed" : "missing_source",
        status: "closed",
        now,
      });
      if (sourceRow === null) {
        summary.nonReplayable += 1;
      }
      return;
    }

    const syncContext = sourceRow.manifest?.sync_context ?? null;
    if (isComparisonOnlySyncContext(syncContext)) {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: "comparison_only",
        status: "closed",
        now,
      });
      summary.nonReplayable += 1;
      return;
    }
    if (freshJobType === null || !hasSufficientSyncContext(freshJobType, syncContext)) {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: freshJobType === null ? "missing_job_type" : "missing_sync_context",
        status: "closed",
        now,
      });
      await rescheduleLegacyMatches(repo, sourceRow, now, freshJobType);
      summary.nonReplayable += 1;
      return;
    }

    // 锁内复查当前比赛版本与观测新鲜度
    const probeReceipt: CollectorReceipt = {
      request_id: sourceRow.request_id,
      attempt_id: sourceRow.attempt_id,
      job: sourceRow.job,
      observed_at: freshTask.observed_at.toISOString(),
      cache_state: "collected",
    };
    const probeFixtures = fixturesFromPayload(sourceRow.payload, probeReceipt);
    const classified = await filterAndClassifySyncFixtures({
      repo,
      fixtures: await scopedSyncFixtures(ledger, sourceRow, probeFixtures),
      syncContext,
      serverNow: freshTask.observed_at,
      providerLeagueRefs: options?.providerLeagueRefs,
    });
    const skipTargetIds = new Map<string, string>();
    let acceptedWithMatch = 0;
    let staleCount = 0;
    for (const entry of classified.accepted) {
      let matchId = entry.canonicalMatchId;
      if (matchId === null && repo.matchProviderMappings !== undefined) {
        const provider = String(entry.fixture.provider ?? sourceRow.provider);
        const externalId = entry.fixture.fixture?.id === undefined || entry.fixture.fixture?.id === null
          ? ""
          : String(entry.fixture.fixture.id).trim();
        if (externalId) {
          const mapping = await repo.matchProviderMappings
            .findByProviderAndExternalId(provider as Provider, externalId)
            .catch(() => null);
          matchId = mapping?.match_id ?? null;
        }
      }
      if (matchId === null) continue;
      const currentMatch = await repo.matches.findById(matchId).catch(() => null);
      if (currentMatch === null) continue;
      acceptedWithMatch += 1;
      if (isMatchNewerThanRecovery(currentMatch, freshTask.observed_at, matchVersionFromBasis(entry.matchBasis))) {
        staleCount += 1;
        if (entry.targetId !== null) {
          skipTargetIds.set(entry.targetId, "stale_match_version_or_newer_observation");
        }
      }
    }
    if (acceptedWithMatch > 0 && staleCount === classified.accepted.length) {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: "stale_match_version_or_newer_observation",
        status: "closed",
        now,
      });
      await rescheduleLegacyMatches(repo, sourceRow, now, freshJobType);
      return;
    }

    await syncLease.assertHeld();
    const batch = await ledger.createRecoveryBatch({
      recoveryId: freshTask.recovery_id,
      now,
      taskBudgetMs,
      currentLockOwner: syncLease.ownerId,
      ...(skipTargetIds.size > 0 ? { skipTargetIds } : {}),
    });
    if (batch.status === "expired") {
      await rescheduleLegacyMatches(repo, sourceRow, now, freshJobType);
      summary.nonReplayable += 1;
      return;
    }
    if (batch.status !== "ready") return;

    const outcome = await applyFixtureSyncRowHeld({
      repo,
      ledger,
      freshRow: batch.recoveryRow,
      freshObservedAt: freshTask.observed_at,
      freshJobType,
      now,
      assertHeld: syncLease.assertHeld,
      options,
    });
    if (outcome === "replayed") {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: "recovered",
        status: "recovered",
        now,
      });
      summary.replayed += 1;
    } else if (outcome === "non_replayable") {
      await ledger.closeRecoveryTask({
        recoveryId: freshTask.recovery_id,
        reason: "non_replayable",
        status: "closed",
        now,
      });
      summary.nonReplayable += 1;
    }
  } finally {
    await syncLease.release();
  }
}
