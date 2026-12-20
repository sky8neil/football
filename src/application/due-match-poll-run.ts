import { AnomalyType, MatchStatus, SyncJobType, type Provider } from "../domain/enums.js";

function buildPreservedFallbackFailure(
  observation: MatchPollObservation | null | undefined,
  primaryFailureOverride?: "http_error" | "not_found",
): MatchPollObservation {
  const primaryFailure = primaryFailureOverride
    ?? (observation?.primary_failure === "http_error" ? "http_error" : "not_found");
  const retryAt =
    observation?.retry_at instanceof Date && Number.isFinite(observation.retry_at.getTime())
      ? observation.retry_at
      : undefined;
  const failureOrigin =
    typeof observation?.failure_origin === "string" && observation.failure_origin.length > 0
      ? observation.failure_origin
      : undefined;
  return {
    primary_failure: primaryFailure,
    fallback_source: true,
    ...(retryAt === undefined ? {} : { retry_at: retryAt }),
    ...(failureOrigin === undefined ? {} : { failure_origin: failureOrigin }),
  };
}
import { newUuid } from "../domain/ids.js";
import type { Match } from "../domain/types.js";
import type {
  AnomalyRepository,
  AppRepository,
  JobLockRepository,
  ResultReviewRepository,
  UnitOfWork,
} from "../infrastructure/repositories.js";
import type { ApiFootballFixture } from "../provider/types.js";
import type {
  ApplicableCollectedResult,
  CollectorDuePollPair,
  CollectorLedger,
  ConsumptionItemOutcome,
  ConsumptionManifestItem,
  DuePollGroupTarget,
} from "../provider/collector-ledger.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import {
  activeCollectedRepository,
  attachCollectorReceiptToArray,
  attachObservedReceiptMeta,
  insideCollectedTransaction,
  installedCollectedResultLedger,
  readObservedReceiptMeta,
  repositoryTransactionQuery,
  runCollectedGroup,
  runCollectedItemTransaction,
  runWithCollectorContext,
  runWithTransactionScope,
  type CollectorReceipt,
} from "./collected-apply.js";
import { ProviderResultSyncService } from "./provider-result-sync.js";
import { acquireDueMatchPollLease, runDueMatchPoll, type DueMatchPollLease } from "./due-match-poll.js";
import {
  derivePollObservationFromFixtures,
  type DueMatchFallbackObserverFn,
} from "./due-match-observer.js";
import { providerForSourceId, type ProviderSourceId } from "../provider/sources.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import { ProviderError } from "../provider/http.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";
import {
  applyMatchPollSchedule,
  needsBsdFallbackForMatch,
  type MatchPollActualStartHooks,
  type MatchPollApplyRepository,
  type MatchPollFreeze,
} from "./match-poll-apply.js";
import type { ActualStartOps } from "./actual-start-gate.js";

function extractDuePollErrorCode(error: unknown): string {
  if (error instanceof ProviderError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name : "UNKNOWN_ERROR";
}
import { bindActualStartRuntime } from "./actual-start-ops.js";
import { isManualControlActive } from "./manual-match-control.js";
import {
  isKickoffTightWindow,
  type MatchPollObservation,
  type MatchPollScheduleChange,
} from "./match-poll-scheduler.js";
import {
  isOneHourRecheckDue,
  runOneHourRecheckForMatch,
  type OneHourRecheckRunDeps,
} from "./one-hour-recheck-run.js";
import {
  recordSecondConfirmMismatch,
  type SecondConfirmProviderScore,
} from "./second-confirm-review.js";
import {
  evaluateBsdCupThreeMinuteRule,
  isBsdCupLeague,
  reconcileBsdCupLateData,
  resolveBsdCupThreeMinuteRuleConfig,
  type BsdCupStallState,
  type BsdCupThreeMinuteRuleConfig,
} from "./bsd-cup-three-minute-rule.js";
import { classifyBsdStage } from "../provider/bsd-period.js";

export interface DueMatchPollRecheckCounts {
  checked: number;
  passed: number;
  changed: number;
  errors: unknown[];
}

export interface DueMatchPollSecondConfirmCounts {
  checked: number;
  errors: unknown[];
}

export interface DueMatchPollRunDeps {
  repo: {
    matches: {
      findDueByNextPollAt(now: Date): Promise<Match[]>;
      findById(matchId: string): Promise<Match | null>;
      update(match: Match): Promise<void>;
      patchFields?(matchId: string, fields: Partial<Match>): Promise<void>;
      lockByCanonicalMatchId?(canonicalMatchId: string): Promise<Match[]>;
    };
    jobLocks?: JobLockRepository;
    anomalies?: AnomalyRepository;
    withTransaction?: AppRepository["withTransaction"];
    predictions?: {
      findByCanonicalMatch(canonicalMatchId: string): Promise<readonly { submitted_at: Date; eligibility?: string | null }[]>;
    };
  };
  actualStart?: ActualStartOps;
  observe(match: Match): Promise<MatchPollObservation | null>;
  observeFallback?: DueMatchFallbackObserverFn | undefined;
  freeze: MatchPollFreeze;
  serverNow: Date;
  log?: (entry: Record<string, unknown>) => void;
  oneHourRecheck?: {
    repo: AppRepository;
    observe: OneHourRecheckRunDeps["observe"];
    newReviewId?: () => string;
  };
  secondConfirm?: {
    observeSecondary(
      match: Match,
      options?: { excludeProvider?: string | null },
    ): Promise<SecondConfirmProviderScore | null>;
    repo: { resultReviews?: Pick<ResultReviewRepository, "insert"> | undefined };
    newReviewId?: () => string;
  };
  /** tick 级时间预算（毫秒），默认 45s；超时后剩余比赛顺延到下一 tick。 */
  tickBudgetMs?: number;
  /** 可注入时钟（epoch ms），用于测试 deadline 行为；默认 Date.now。 */
  clockMs?: () => number;
  /** 可选：BSD 杯赛三分钟规则开关与范围（默认读环境变量 FOOTBALL_BSD_CUP_3M_RULE）。 */
  bsdCupRuleConfig?: BsdCupThreeMinuteRuleConfig;
}

type DueMatchPollRunDepsCompatible = Omit<DueMatchPollRunDeps, "freeze"> & {
  freeze?: MatchPollFreeze;
};

/** 每轮最多处理的复查比赛日数量（同一天跨联赛共享一次窗口请求）。 */
export const MAX_RECHECK_DAYS_PER_TICK = 3;

/** 单个 tick 内处理 due 比赛的时间预算，超出后剩余比赛顺延到下一 tick。 */
export const DUE_MATCH_POLL_TICK_BUDGET_MS = 45_000;

export function pollDueMatches(deps: DueMatchPollRunDeps): Promise<{
  bucket: "ran" | "skipped" | "unavailable";
  due: number;
  polled: number;
  updated: number;
  frozen: number;
  deferred: number;
  errors: unknown[];
  recheck: DueMatchPollRecheckCounts;
  second_confirm: DueMatchPollSecondConfirmCounts;
}>;
export function pollDueMatches(deps: DueMatchPollRunDepsCompatible): Promise<{
  bucket: "ran" | "skipped" | "unavailable";
  due: number;
  polled: number;
  updated: number;
  frozen: number;
  deferred: number;
  errors: unknown[];
  recheck: DueMatchPollRecheckCounts;
  second_confirm: DueMatchPollSecondConfirmCounts;
}>;
export async function pollDueMatches(deps: DueMatchPollRunDepsCompatible): Promise<{
  bucket: "ran" | "skipped" | "unavailable";
  due: number;
  polled: number;
  updated: number;
  frozen: number;
  deferred: number;
  errors: unknown[];
  recheck: DueMatchPollRecheckCounts;
  second_confirm: DueMatchPollSecondConfirmCounts;
}> {
  const freeze: MatchPollFreeze = deps.freeze ?? (async ({ match }) => match);
  if (!deps.repo.jobLocks) {
    return {
      bucket: "unavailable",
      due: 0,
      polled: 0,
      updated: 0,
      frozen: 0,
      deferred: 0,
      errors: [],
      recheck: emptyRecheckCounts(),
      second_confirm: emptySecondConfirmCounts(),
    };
  }

  const predictions = deps.repo.predictions;
  const pollHooks: MatchPollActualStartHooks | undefined = deps.actualStart !== undefined && predictions?.findByCanonicalMatch !== undefined
    ? bindActualStartRuntime<MatchPollActualStartHooks>({
        ...deps.actualStart,
        findPredictions: (canonicalMatchId) => predictions.findByCanonicalMatch(canonicalMatchId),
      }, deps.actualStart)
    : undefined;
  const lease = await acquireDueMatchPollLease(deps.repo, deps.serverNow, deps.log);
  if (lease === null) {
    return {
      bucket: "skipped",
      due: 0,
      polled: 0,
      updated: 0,
      frozen: 0,
      deferred: 0,
      errors: [],
      recheck: emptyRecheckCounts(),
      second_confirm: emptySecondConfirmCounts(),
    };
  }

  try {
    const result = await runDueMatchPoll(deps.repo, deps.serverNow, deps.log, true);
    if (result.bucket === "skipped" || result.bucket === "unavailable") {
      return {
        bucket: result.bucket,
        due: 0,
        polled: 0,
        updated: 0,
        frozen: 0,
        deferred: 0,
        errors: [],
        recheck: emptyRecheckCounts(),
        second_confirm: emptySecondConfirmCounts(),
      };
    }

    let polled = 0;
    let updated = 0;
    let frozen = 0;
    let deferred = 0;
    const errors: unknown[] = [];
    const recheck = emptyRecheckCounts();
    const secondConfirmCounts = emptySecondConfirmCounts();
    const matches: Match[] = [];
    for (const matchId of result.match_ids) {
      const match = await deps.repo.matches.findById(matchId);
      if (match !== null) matches.push(match);
    }
    const allowedRecheckIds = selectRecheckMatchesForTick(matches, deps);
    const clockMs = deps.clockMs ?? (() => Date.now());
    const deadlineMs = clockMs() + (deps.tickBudgetMs ?? DUE_MATCH_POLL_TICK_BUDGET_MS);
    const orderedMatches = orderMatchesForTick(matches, deps.serverNow);
    const leadingRechecks: Match[] = [];
    const trailingRechecks: Match[] = [];
    const primaryGroupsByKey = new Map<string, { key: string; matches: Match[] }>();
    let enteredPrimaryObserve = false;

    for (const match of orderedMatches) {
      const recheckDue =
        !isManualControlActive(match) &&
        deps.oneHourRecheck !== undefined &&
        isOneHourRecheckDue(match, deps.serverNow);
      if (recheckDue) {
        if (enteredPrimaryObserve) trailingRechecks.push(match);
        else leadingRechecks.push(match);
        continue;
      }
      enteredPrimaryObserve = true;
      const groupKey = matchPrimaryQueryKey(match);
      let group = primaryGroupsByKey.get(groupKey);
      if (group === undefined) {
        group = { key: groupKey, matches: [] };
        primaryGroupsByKey.set(groupKey, group);
      }
      group.matches.push(match);
    }

    const runOneRecheckItem = async (match: Match): Promise<void> => {
      if (!allowedRecheckIds.has(match.match_id)) return;
      recheck.checked += 1;
      try {
        const action = await runOneHourRecheckForMatch(
          recheckRunDeps(deps, () => assertLeaseHeld(lease)),
          match,
        );
        if (action === "passed") recheck.passed += 1;
        else if (action === "changed") recheck.changed += 1;
      } catch (error) {
        if (isLeaseLostError(error)) throw error;
        recheck.errors.push(error);
      }
    };

    for (const match of leadingRechecks) {
      await assertLeaseHeld(lease);
      if (clockMs() >= deadlineMs) {
        deferred += 1;
        deps.log?.({
          event: "due_match_poll_deferred_by_deadline",
          match_id: match.match_id,
          deadline_ms: deadlineMs,
        });
        continue;
      }
      await runOneRecheckItem(match);
    }

    const ledger = installedCollectedResultLedger();
    const hasFullLedger = ledger !== null
      && typeof (ledger as Partial<CollectorLedger>).registerConsumptionManifest === "function"
      && typeof (ledger as Partial<CollectorLedger>).applyCollectedItemsTransaction === "function"
      && typeof (ledger as Partial<CollectorLedger>).completeEmptyCollectedResult === "function"
      && deps.repo.withTransaction !== undefined
      && !insideCollectedTransaction();

    // R5-01 / R5-02：按查询分组，固定目标与主备角色，每组完成主备决策、登记与消费提交后再启动下一无关组。
    for (const group of primaryGroupsByKey.values()) {
      const pollBatchId = newUuid();
      const groupTargets: DuePollGroupTarget[] = group.matches.map(toDuePollGroupTarget);
      const groupEntries: Array<{
        match: Match;
        observation: MatchPollObservation | null;
        fallbackObservation: MatchPollObservation | null;
        fallbackSourceId?: string;
        fallbackSourcePriority?: number;
      }> = [];

      for (const match of group.matches) {
        await assertLeaseHeld(lease);
        if (clockMs() >= deadlineMs) {
          deferred += 1;
          deps.log?.({
            event: "due_match_poll_deferred_by_deadline",
            match_id: match.match_id,
            deadline_ms: deadlineMs,
          });
          continue;
        }
        polled += 1;
        let observation: MatchPollObservation | null;
        try {
          const rawObs = await runWithCollectorContext(
            {
              consumer: "due_match_poll",
              jobType: SyncJobType.PostFinishVerify,
              seasonId: match.season_id,
              businessLockKey: lease.lock_key,
              producerLeaseOwner: lease.owner_id,
              producerLeaseGeneration: lease.lease_generation,
              duePollBatchId: pollBatchId,
              duePollRole: "primary",
              duePollTargets: groupTargets,
              duePollAwaitFallback: deps.observeFallback !== undefined,
              duePollDeadlineAt: new Date(deadlineMs).toISOString(),
            },
            () => deps.observe(match),
          );
          observation = guardExtraTimeObservation(match, rawObs);
          await assertLeaseHeld(lease);
        } catch (error) {
          if (isLeaseLostError(error)) throw error;
          errors.push(error);
          continue;
        }
        groupEntries.push({ match, observation, fallbackObservation: null });
      }

      if (groupEntries.length === 0) continue;

      if (deps.observeFallback !== undefined) {
        const fallbackCandidates = groupEntries.filter(
          (entry) => needsBsdFallbackForMatch(entry.match, entry.observation, deps.serverNow) !== null,
        );
        const abortedEntries = new Set<typeof groupEntries[number]>();
        const hasSourceAwareFallback =
          typeof deps.observeFallback.listFallbackSources === "function"
          && typeof deps.observeFallback.observeFromSource === "function";

        if (hasSourceAwareFallback && fallbackCandidates.length > 0) {
          const candidatesByLeague = new Map<string, typeof fallbackCandidates>();
          for (const entry of fallbackCandidates) {
            const arr = candidatesByLeague.get(entry.match.league_id) ?? [];
            arr.push(entry);
            candidatesByLeague.set(entry.match.league_id, arr);
          }

          for (const [leagueId, leagueCandidates] of candidatesByLeague.entries()) {
            const candidateSources = deps.observeFallback.listFallbackSources!(leagueId);
            if (candidateSources.length === 0) {
              for (const entry of leagueCandidates) {
                entry.fallbackObservation = entry.observation?.budget_retry_at != null
                  ? {
                      primary_failure: "rate_limited",
                      fallback_source: true,
                      budget_retry_at: entry.observation.budget_retry_at,
                      budget_reason: entry.observation.budget_reason ?? null,
                    }
                  : buildPreservedFallbackFailure(entry.observation);
              }
              continue;
            }
            let remaining = [...leagueCandidates];
            let anySourceError = false;
            let nonBudgetSourceError = false;
            let budgetDeferredRetryAt: Date | null = null;
            let budgetDeferredReason: string | null = null;
            for (let sourceIdx = 0; sourceIdx < candidateSources.length && remaining.length > 0; sourceIdx += 1) {
              await assertLeaseHeld(lease);
              if (clockMs() >= deadlineMs) {
                for (const entry of remaining) {
                  deferred += 1;
                  deps.log?.({
                    event: "due_match_poll_deferred_by_deadline",
                    match_id: entry.match.match_id,
                    deadline_ms: deadlineMs,
                  });
                  const abortedReceipt = readObservedReceiptMeta(entry.observation).receipt;
                  if (abortedReceipt !== undefined && ledger !== null && typeof ledger.closeRecoveryTask === "function") {
                    await ledger.closeRecoveryTask({
                      sourceRequestId: abortedReceipt.request_id,
                      sourceAttemptId: abortedReceipt.attempt_id,
                      consumer: "due_match_poll",
                      reason: "online_tick_deadline_expired",
                      status: "closed",
                      now: deps.serverNow,
                    }).catch(() => undefined);
                  }
                  await rescheduleDueMatchOnOnlineTimeout(deps.repo, entry.match.match_id, deps.serverNow);
                  abortedEntries.add(entry);
                }
                remaining = [];
                break;
              }

              const sourceId = candidateSources[sourceIdx]!;
              const nextSources = candidateSources.slice(sourceIdx + 1);
              const remainingTargets = remaining.map((entry) => toDuePollGroupTarget(entry.match));
              const hits: Array<DuePollGroupTarget & { observedAt?: Date | null }> = [];
              const misses: Array<DuePollGroupTarget & { skipReason?: string }> = [];
              const nextRemaining: typeof remaining = [];
              let sourceReceipt: CollectorReceipt | undefined;
              let sourceEmptyPayload = false;
              let sourceFailed = false;

              for (let entryIdx = 0; entryIdx < remaining.length; entryIdx += 1) {
                const entry = remaining[entryIdx]!;
                await assertLeaseHeld(lease);
                try {
                  const res = await runWithCollectorContext(
                    {
                      consumer: "due_match_poll",
                      jobType: SyncJobType.PostFinishVerify,
                      seasonId: entry.match.season_id,
                      businessLockKey: lease.lock_key,
                      producerLeaseOwner: lease.owner_id,
                      producerLeaseGeneration: lease.lease_generation,
                      duePollBatchId: pollBatchId,
                      duePollRole: "fallback",
                      duePollTargets: remainingTargets,
                      duePollAwaitFallback: nextSources.length > 0,
                      duePollFallbackSourceId: sourceId,
                      duePollFallbackSourcePriority: sourceIdx,
                      duePollNextFallbackSources: nextSources,
                      duePollDeadlineAt: new Date(deadlineMs).toISOString(),
                    },
                    () => deps.observeFallback!.observeFromSource!(sourceId, entry.match),
                  );
                  await assertLeaseHeld(lease);
                  if (res.receipt !== undefined && sourceReceipt === undefined) {
                    sourceReceipt = res.receipt;
                  }
                  if (res.emptyPayload) sourceEmptyPayload = true;
                  if (res.hit && res.observation !== null) {
                    entry.fallbackObservation = guardExtraTimeObservation(entry.match, res.observation);
                    entry.fallbackSourceId = sourceId;
                    entry.fallbackSourcePriority = sourceIdx;
                    hits.push({
                      ...toDuePollGroupTarget(entry.match),
                      observedAt: res.receipt !== undefined ? receiptObservedAtOrNow(res.receipt, deps.serverNow) : deps.serverNow,
                    });
                  } else {
                    misses.push({
                      ...toDuePollGroupTarget(entry.match),
                      skipReason: "fallback_source_miss",
                    });
                    nextRemaining.push(entry);
                  }
                } catch (error) {
                  if (isLeaseLostError(error)) throw error;
                  sourceFailed = true;
                  anySourceError = true;
                  if (error instanceof ProviderBudgetDeferredError) {
                    const retryAt = error.retry_at;
                    if (budgetDeferredRetryAt === null || retryAt.getTime() < budgetDeferredRetryAt.getTime()) {
                      budgetDeferredRetryAt = retryAt;
                      budgetDeferredReason = error.reason;
                    }
                    deps.log?.({
                      level: "warn",
                      event: "due_match_poll_fallback_observe_failed",
                      match_id: entry.match.match_id,
                      league_id: entry.match.league_id,
                      source_id: sourceId,
                      error_code: error.code,
                      reason: error.reason,
                      retry_at: retryAt.toISOString(),
                    });
                    // 同备源已触发配额延迟时，直接短路本批剩余场次，避免重复打同源配额判断与日志风暴。
                    for (let restIdx = entryIdx; restIdx < remaining.length; restIdx += 1) {
                      const skippedEntry = remaining[restIdx]!;
                      misses.push({
                        ...toDuePollGroupTarget(skippedEntry.match),
                        skipReason: restIdx === entryIdx ? "fallback_source_failed" : "fallback_budget_deferred",
                      });
                      nextRemaining.push(skippedEntry);
                    }
                    break;
                  }
                  nonBudgetSourceError = true;
                  deps.log?.({
                    event: "due_match_poll_fallback_observe_failed",
                    match_id: entry.match.match_id,
                    league_id: entry.match.league_id,
                    source_id: sourceId,
                    error_code: extractDuePollErrorCode(error),
                    error: error instanceof Error ? error.message : String(error),
                  });
                  misses.push({
                    ...toDuePollGroupTarget(entry.match),
                    skipReason: "fallback_source_failed",
                  });
                  nextRemaining.push(entry);
                }
              }

              if (
                hasFullLedger
                && ledger !== null
                && typeof ledger.recordFallbackSourceClassification === "function"
                && (hits.length > 0 || misses.length > 0)
              ) {
                await ledger.recordFallbackSourceClassification({
                  pollBatchId,
                  sourceId,
                  sourcePriority: sourceIdx,
                  requestId: sourceReceipt?.request_id ?? null,
                  attemptId: sourceReceipt?.attempt_id ?? null,
                  nextFallbackSources: nextSources,
                  hits,
                  misses,
                  emptyPayload: sourceEmptyPayload && hits.length === 0,
                  failed: sourceFailed && hits.length === 0,
                  deadlineAt: new Date(deadlineMs),
                  now: deps.serverNow,
                });
              }

              remaining = nextRemaining;
            }

            if (remaining.length > 0 && (!anySourceError || !nonBudgetSourceError)) {
              for (const entry of remaining) {
                if (entry.fallbackObservation !== null) continue;
                const effectiveRetryAt = budgetDeferredRetryAt ?? entry.observation?.budget_retry_at ?? null;
                if (effectiveRetryAt !== null) {
                  entry.fallbackObservation = {
                    primary_failure: anySourceError ? "rate_limited" : "not_found",
                    fallback_source: true,
                    budget_retry_at: effectiveRetryAt,
                    budget_reason: budgetDeferredReason ?? entry.observation?.budget_reason ?? null,
                  };
                } else if (!anySourceError) {
                  entry.fallbackObservation = buildPreservedFallbackFailure(entry.observation);
                } else if (entry.observation?.primary_failure === "http_error") {
                  entry.fallbackObservation = buildPreservedFallbackFailure(entry.observation, "http_error");
                }
              }
            }
          }
        } else {
          const fallbackTargets = fallbackCandidates.map((entry) => toDuePollGroupTarget(entry.match));
          for (const entry of fallbackCandidates) {
            await assertLeaseHeld(lease);
            if (clockMs() >= deadlineMs) {
              deferred += 1;
              deps.log?.({
                event: "due_match_poll_deferred_by_deadline",
                match_id: entry.match.match_id,
                deadline_ms: deadlineMs,
              });
              const abortedReceipt = readObservedReceiptMeta(entry.observation).receipt;
              if (abortedReceipt !== undefined && ledger !== null && typeof ledger.closeRecoveryTask === "function") {
                await ledger.closeRecoveryTask({
                  sourceRequestId: abortedReceipt.request_id,
                  sourceAttemptId: abortedReceipt.attempt_id,
                  consumer: "due_match_poll",
                  reason: "online_tick_deadline_expired",
                  status: "closed",
                  now: deps.serverNow,
                }).catch(() => undefined);
              }
              await rescheduleDueMatchOnOnlineTimeout(deps.repo, entry.match.match_id, deps.serverNow);
              abortedEntries.add(entry);
              continue;
            }
            const manualControlActive = isManualControlActive(entry.match);
            try {
              const rawFallback = await runWithCollectorContext(
                {
                  consumer: "due_match_poll",
                  jobType: SyncJobType.PostFinishVerify,
                  seasonId: entry.match.season_id,
                  businessLockKey: lease.lock_key,
                  producerLeaseOwner: lease.owner_id,
                  producerLeaseGeneration: lease.lease_generation,
                  duePollBatchId: pollBatchId,
                  duePollRole: "fallback",
                  duePollTargets: fallbackTargets,
                  duePollAwaitFallback: false,
                  duePollDeadlineAt: new Date(deadlineMs).toISOString(),
                },
                () => deps.observeFallback!(entry.match),
              );
              entry.fallbackObservation = guardExtraTimeObservation(entry.match, rawFallback);
              await assertLeaseHeld(lease);
            } catch (error) {
              if (isLeaseLostError(error)) throw error;
              errors.push(error);
              if (!manualControlActive) {
                abortedEntries.add(entry);
              }
            }
          }
        }
        if (abortedEntries.size > 0) {
          for (let idx = groupEntries.length - 1; idx >= 0; idx -= 1) {
            if (abortedEntries.has(groupEntries[idx]!)) groupEntries.splice(idx, 1);
          }
        }
      }

      if (groupEntries.length === 0) continue;

      const prepared = hasFullLedger && ledger !== null
        ? await prepareGroupReceiptsForConsumption({
            ledger,
            entries: groupEntries,
            pollBatchId,
            now: deps.serverNow,
            deadlineMs,
            producerLeaseOwner: lease?.owner_id ?? null,
            producerLeaseGeneration: lease?.lease_generation ?? null,
            hasFallbackConfigured: deps.observeFallback !== undefined,
          })
        : {
            manifestStates: new Map<string, ManifestRegistrationState>(),
            emptyReceiptKeys: new Set<string>(),
            alreadyConsumedKeys: new Set<string>(),
            receiptRemap: new Map<string, CollectorReceipt>(),
          };

      const seenTargetsByReceipt = new Map<string, Set<string>>();
      for (const entry of groupEntries) {
        const { match, observation, fallbackObservation } = entry;
        await assertLeaseHeld(lease);
        try {
          const applied = await consumeDueMatchEntry({
            deps,
            match,
            observation,
            fallbackObservation,
            freeze,
            ...(pollHooks === undefined ? {} : { pollHooks }),
            ledger,
            hasFullLedger,
            manifestStates: prepared.manifestStates,
            emptyReceiptKeys: prepared.emptyReceiptKeys,
            seenTargetsByReceipt,
            alreadyConsumedKeys: prepared.alreadyConsumedKeys,
            receiptRemap: prepared.receiptRemap,
            pollBatchId,
          });
          if (applied === null) continue;
          const { change, effectiveObservation, resolvedAnomalyInTx } = applied;
          const storedAfter = await deps.repo.matches.findById(match.match_id);
          const snapshot = storedAfter?.finish_first_snapshot ?? match.finish_first_snapshot;
          const frozenByProvider =
            change.finish_confirmation === "ready_to_freeze" &&
            change.frozen !== false &&
            snapshot != null;
          if (frozenByProvider) {
            frozen += 1;
            await assertLeaseHeld(lease);
            if (!resolvedAnomalyInTx) {
              await resolvePendingResultAnomaly(deps.repo, match.match_id, deps.serverNow);
            }
          }
          const secondConfirm = deps.secondConfirm;
          const resultReviews = secondConfirm?.repo.resultReviews;
          if (
            secondConfirm !== undefined &&
            resultReviews !== undefined &&
            frozenByProvider &&
            snapshot != null
          ) {
            try {
              const frozenProvider = snapshot.provider || effectiveObservation?.provider || "unknown";
              const secondary = await secondConfirm.observeSecondary(match, {
                excludeProvider: snapshot.provider,
              });
              await assertLeaseHeld(lease);
              if (secondary !== null) {
                await recordSecondConfirmMismatch(
                  { resultReviews },
                  {
                    now: deps.serverNow,
                    match_id: match.match_id,
                    league_id: match.league_id,
                    season_id: match.season_id,
                    primary: {
                      provider: frozenProvider,
                      regular_home_score: snapshot.home_score,
                      regular_away_score: snapshot.away_score,
                      match_status: "finished",
                      raw: effectiveObservation?.raw,
                    },
                    secondary,
                  },
                  (secondConfirm.newReviewId ?? newUuid)(),
                );
                secondConfirmCounts.checked += 1;
              }
            } catch (error) {
              if (isLeaseLostError(error)) throw error;
              secondConfirmCounts.errors.push(error);
            }
          }
          if (scheduleWasWritten(change, match)) updated += 1;
          const bsdCupRuleConfig = deps.bsdCupRuleConfig ?? resolveBsdCupThreeMinuteRuleConfig();
          if (
            bsdCupRuleConfig.mode !== "off" &&
            effectiveObservation?.provider === "bsd" &&
            isBsdCupLeague(match.league_id)
          ) {
            await applyBsdCupThreeMinuteRuleStep({
              deps,
              config: bsdCupRuleConfig,
              match: storedAfter ?? match,
              observation: effectiveObservation,
            });
          }
        } catch (error) {
          if (isLeaseLostError(error)) throw error;
          errors.push(error);
        }
      }
    }

    for (const match of trailingRechecks) {
      await assertLeaseHeld(lease);
      if (clockMs() >= deadlineMs) {
        deferred += 1;
        deps.log?.({
          event: "due_match_poll_deferred_by_deadline",
          match_id: match.match_id,
          deadline_ms: deadlineMs,
        });
        continue;
      }
      await runOneRecheckItem(match);
    }

    return {
      bucket: "ran",
      due: result.match_ids.length,
      polled,
      updated,
      frozen,
      deferred,
      errors,
      recheck,
      second_confirm: secondConfirmCounts,
    };
  } finally {
    await lease.release();
  }
}

type ManifestRegistrationState = Awaited<ReturnType<CollectorLedger["registerConsumptionManifest"]>>;

function matchPrimaryQueryKey(match: Match): string {
  const day = match.kickoff_at.toISOString().slice(0, 10);
  return `${match.league_id}|${match.season_id}|${day}`;
}

function toDuePollGroupTarget(match: Match): DuePollGroupTarget {
  const canonicalId = match.canonical_match_id ?? match.match_id;
  return {
    target_id: canonicalId,
    canonical_match_id: canonicalId,
    match_id: match.match_id,
    league_id: match.league_id,
    kickoff_at: match.kickoff_at.toISOString(),
    match_basis: {
      match_id: match.match_id,
      league_id: match.league_id,
      season_id: match.season_id,
      kickoff_at: match.kickoff_at.toISOString(),
      result_version: match.result_version,
    },
  };
}

function receiptObservedAtOrNow(receipt: CollectorReceipt, fallbackNow: Date): Date {
  if (typeof receipt.observed_at === "string" && receipt.observed_at.length > 0) {
    const parsed = new Date(receipt.observed_at);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return fallbackNow;
}

async function prepareGroupReceiptsForConsumption(input: {
  ledger: CollectorLedger;
  entries: ReadonlyArray<{
    match: Match;
    observation: MatchPollObservation | null;
    fallbackObservation: MatchPollObservation | null;
    fallbackSourceId?: string;
    fallbackSourcePriority?: number;
  }>;
  pollBatchId: string;
  now: Date;
  deadlineMs: number;
  producerLeaseOwner?: string | null;
  producerLeaseGeneration?: string | null;
  hasFallbackConfigured?: boolean;
}): Promise<{
  manifestStates: Map<string, ManifestRegistrationState>;
  emptyReceiptKeys: Set<string>;
  alreadyConsumedKeys: Set<string>;
  receiptRemap: Map<string, CollectorReceipt>;
}> {
  const {
    ledger,
    entries,
    pollBatchId,
    now,
    deadlineMs,
    producerLeaseOwner,
    producerLeaseGeneration,
    hasFallbackConfigured = false,
  } = input;
  const manifestStates = new Map<string, ManifestRegistrationState>();
  const emptyReceiptKeys = new Set<string>();
  const alreadyConsumedKeys = new Set<string>();
  const receiptRemap = new Map<string, CollectorReceipt>();
  const entryByCanonicalId = new Map<string, typeof entries[number]>();
  for (const entry of entries) {
    entryByCanonicalId.set(entry.match.canonical_match_id ?? entry.match.match_id, entry);
  }
  const atomicPairSyncedRoles = new Set<string>();

  type ReceiptGroupEntry = {
    role: "primary" | "fallback";
    receipt: CollectorReceipt;
    empty: boolean;
    targets: Map<string, { match: Match; item: ConsumptionManifestItem }>;
  };

  const receiptGroups = new Map<string, ReceiptGroupEntry>();
  const addReceiptTarget = (
    role: "primary" | "fallback",
    meta: { receipt?: CollectorReceipt; empty_payload?: boolean },
    match: Match,
  ): void => {
    const receipt = meta.receipt;
    if (receipt === undefined) return;
    const key = `${receipt.request_id}|${receipt.attempt_id}`;
    const canonicalId = match.canonical_match_id ?? match.match_id;
    let group = receiptGroups.get(key);
    if (group === undefined) {
      group = {
        role,
        receipt,
        empty: meta.empty_payload === true,
        targets: new Map(),
      };
      receiptGroups.set(key, group);
    } else if (meta.empty_payload === false) {
      group.empty = false;
    }
    if (!group.targets.has(canonicalId)) {
      group.targets.set(canonicalId, {
        match,
        item: {
          target_id: canonicalId,
          canonical_match_id: canonicalId,
          match_basis: {
            match_id: match.match_id,
            league_id: match.league_id,
            season_id: match.season_id,
            kickoff_at: match.kickoff_at.toISOString(),
            result_version: match.result_version,
            fallback: role === "fallback",
          },
        },
      });
    }
  };

  for (const entry of entries) {
    addReceiptTarget("primary", readObservedReceiptMeta(entry.observation), entry.match);
    addReceiptTarget("fallback", readObservedReceiptMeta(entry.fallbackObservation), entry.match);
  }

  for (const [origKey, group] of receiptGroups.entries()) {
    const { receipt, empty, targets } = group;
    if (empty) {
      emptyReceiptKeys.add(origKey);
      if (typeof ledger.completeEmptyCollectedResult === "function") {
        await ledger.completeEmptyCollectedResult(
          receipt.request_id,
          receipt.attempt_id,
          "due_match_poll",
          receiptObservedAtOrNow(receipt, now),
        );
      }
      continue;
    }

    const targetEntries = [...targets.values()];
    if (targetEntries.length === 0) continue;

    // 按 season_id 分桶查询该消费方/任务类型/赛季对各目标的已完成状态（R5-05）。
    const completedTargetIds = new Set<string>();
    if (typeof ledger.findCompletedConsumptionTargets === "function") {
      const targetsBySeason = new Map<string, Array<{ targetId: string; canonicalMatchId: string | null }>>();
      for (const t of targetEntries) {
        const sKey = t.match.season_id;
        const arr = targetsBySeason.get(sKey) ?? [];
        arr.push({ targetId: t.item.target_id, canonicalMatchId: t.item.canonical_match_id });
        targetsBySeason.set(sKey, arr);
      }
      for (const [seasonId, seasonTargets] of targetsBySeason.entries()) {
        const done = await ledger.findCompletedConsumptionTargets({
          requestId: receipt.request_id,
          attemptId: receipt.attempt_id,
          consumer: "due_match_poll",
          jobType: SyncJobType.PostFinishVerify,
          seasonId,
          targets: seasonTargets,
        });
        for (const tid of done) completedTargetIds.add(tid);
      }
    }

    const uncovered: typeof targetEntries = [];
    for (const t of targetEntries) {
      const canonicalId = t.item.canonical_match_id ?? t.item.target_id;
      if (completedTargetIds.has(t.item.target_id)) {
        alreadyConsumedKeys.add(`${origKey}|${canonicalId}`);
      } else {
        uncovered.push(t);
      }
    }

    if (uncovered.length === 0) {
      continue;
    }

    const resultMeta = typeof ledger.getCollectedResultMeta === "function"
      ? await ledger.getCollectedResultMeta(receipt.request_id, receipt.attempt_id)
      : null;

    const needsSeparateBatch =
      receipt.cache_state === "applied"
      || (resultMeta !== null && (
        resultMeta.state === "applied"
        || (resultMeta.consumer !== null && resultMeta.consumer !== "due_match_poll")
        || (receipt.cache_state === "collected" && (
          resultMeta.consumer !== "due_match_poll" || resultMeta.jobType !== SyncJobType.PostFinishVerify
          || uncovered.some(({ match }) => match.season_id !== resultMeta.seasonId)
        ))
      ));

    if (needsSeparateBatch && typeof ledger.createCachedConsumptionBatch === "function") {
      const uncoveredBySeason = new Map<string, typeof uncovered>();
      for (const t of uncovered) {
        const arr = uncoveredBySeason.get(t.match.season_id) ?? [];
        arr.push(t);
        uncoveredBySeason.set(t.match.season_id, arr);
      }
      for (const [seasonId, seasonEntries] of uncoveredBySeason.entries()) {
        const items = seasonEntries.map((s) => s.item);
        const seasonTargets = seasonEntries.map((s) => toDuePollGroupTarget(s.match));
        const awaitFallbackByTarget = new Map<string, boolean>();
        let fallbackSourceId: string | undefined;
        let fallbackSourcePriority: number | undefined;
        if (group.role === "primary") {
          const primaryObsAt = receiptObservedAtOrNow(receipt, now);
          for (const s of seasonEntries) {
            const canonicalId = s.item.canonical_match_id ?? s.item.target_id;
            const entry = entryByCanonicalId.get(canonicalId);
            const needsFb = hasFallbackConfigured
              && entry !== undefined
              && needsBsdFallbackForMatch(s.match, entry.observation, primaryObsAt) !== null;
            awaitFallbackByTarget.set(canonicalId, needsFb);
          }
        } else {
          for (const s of seasonEntries) {
            const canonicalId = s.item.canonical_match_id ?? s.item.target_id;
            const entry = entryByCanonicalId.get(canonicalId);
            if (entry?.fallbackSourceId !== undefined && fallbackSourceId === undefined) {
              fallbackSourceId = entry.fallbackSourceId;
            }
            if (entry?.fallbackSourcePriority !== undefined && fallbackSourcePriority === undefined) {
              fallbackSourcePriority = entry.fallbackSourcePriority;
            }
          }
        }
        const child = await ledger.createCachedConsumptionBatch({
          sourceRequestId: receipt.request_id,
          sourceAttemptId: receipt.attempt_id,
          consumer: "due_match_poll",
          jobType: SyncJobType.PostFinishVerify,
          seasonId,
          items,
          duePollBatchId: pollBatchId,
          duePollRole: group.role,
          duePollTargets: seasonTargets,
          producerLeaseOwner: producerLeaseOwner ?? null,
          producerLeaseGeneration: producerLeaseGeneration ?? null,
          ...(group.role === "primary"
            ? {
                duePollAwaitFallback: [...awaitFallbackByTarget.values()].some(Boolean),
                duePollAwaitFallbackByTarget: awaitFallbackByTarget,
              }
            : {
                ...(fallbackSourceId === undefined ? {} : { duePollFallbackSourceId: fallbackSourceId }),
                ...(fallbackSourcePriority === undefined ? {} : { duePollFallbackSourcePriority: fallbackSourcePriority }),
              }),
          now,
          deadline: new Date(deadlineMs),
        });
        if (child.status === "collected") {
          const childReceipt: CollectorReceipt = {
            request_id: child.requestId,
            attempt_id: child.attemptId,
            job: receipt.job,
            ...(child.observedAt !== null
              ? { observed_at: child.observedAt.toISOString() }
              : receipt.observed_at !== undefined
                ? { observed_at: receipt.observed_at }
                : {}),
            cache_state: "collected",
          };
          const childKey = `${child.requestId}|${child.attemptId}`;
          manifestStates.set(childKey, {
            status: "collected",
            items,
            itemStatuses: child.itemStatuses,
            observedAt: child.observedAt,
          });
          for (const s of seasonEntries) {
            const canonicalId = s.item.canonical_match_id ?? s.item.target_id;
            receiptRemap.set(`${origKey}|${canonicalId}`, childReceipt);
            atomicPairSyncedRoles.add(`${group.role}|${canonicalId}`);
          }
        } else {
          manifestStates.set(origKey, {
            status: child.status,
            items: [],
            itemStatuses: new Map(),
            observedAt: null,
          });
        }
      }
      continue;
    }

    if (needsSeparateBatch) {
      // 没有完整 ledger（单元测试 mock）且原回执 cache_state = applied：退回原跳过行为。
      continue;
    }

    const uncoveredItems = uncovered.map((u) => u.item);
    const uniformSeasonId = new Set(uncovered.map((u) => u.match.season_id)).size === 1
      ? uncovered[0]!.match.season_id
      : null;
    const reg = await ledger.registerConsumptionManifest({
      requestId: receipt.request_id,
      attemptId: receipt.attempt_id,
      consumer: "due_match_poll",
      items: uncoveredItems,
      complete: true,
      jobType: SyncJobType.PostFinishVerify,
      seasonId: uniformSeasonId,
      now,
    });
    manifestStates.set(origKey, reg);
  }

  // R6-05：缓存子批次已在 createCachedConsumptionBatch 同事务写入主备关联；此处仅补齐未切分批次的缓存命中回执。
  if (typeof ledger.upsertDuePollPairs === "function") {
    const pairTargets: Parameters<CollectorLedger["upsertDuePollPairs"]>[0]["targets"][number][] = [];
    for (const entry of entries) {
      const canonicalId = entry.match.canonical_match_id ?? entry.match.match_id;
      const pMeta = readObservedReceiptMeta(entry.observation);
      const fMeta = readObservedReceiptMeta(entry.fallbackObservation);
      const origP = pMeta.receipt;
      const origF = fMeta.receipt;
      const origPKey = origP === undefined ? null : `${origP.request_id}|${origP.attempt_id}`;
      const origFKey = origF === undefined ? null : `${origF.request_id}|${origF.attempt_id}`;
      const effP = origPKey === null ? undefined : (receiptRemap.get(`${origPKey}|${canonicalId}`) ?? origP);
      const effF = origFKey === null ? undefined : (receiptRemap.get(`${origFKey}|${canonicalId}`) ?? origF);
      const pAlreadyDone = origPKey !== null && alreadyConsumedKeys.has(`${origPKey}|${canonicalId}`);
      const fAlreadyDone = origFKey !== null && alreadyConsumedKeys.has(`${origFKey}|${canonicalId}`);
      const pAlreadySynced = atomicPairSyncedRoles.has(`primary|${canonicalId}`);
      const fAlreadySynced = atomicPairSyncedRoles.has(`fallback|${canonicalId}`);
      const syncP = effP !== undefined && !pAlreadyDone && !pAlreadySynced && origP?.cache_state !== undefined;
      const syncF = effF !== undefined && !fAlreadyDone && !fAlreadySynced && origF?.cache_state !== undefined;
      if (!syncP && !syncF) continue;
      const baseTarget = toDuePollGroupTarget(entry.match);
      const pObsAt = effP !== undefined ? receiptObservedAtOrNow(effP, now) : null;
      const fObsAt = effF !== undefined ? receiptObservedAtOrNow(effF, now) : null;
      const needsFb = hasFallbackConfigured
        && effF === undefined
        && needsBsdFallbackForMatch(entry.match, entry.observation, pObsAt ?? now) !== null;
      pairTargets.push({
        ...baseTarget,
        ...(syncP && effP !== undefined ? {
          primaryRequestId: effP.request_id,
          primaryAttemptId: effP.attempt_id,
          primaryStatus: pMeta.empty_payload === true ? "empty" : "succeeded",
        } : {}),
        ...(syncF && effF !== undefined ? {
          fallbackRequestId: effF.request_id,
          fallbackAttemptId: effF.attempt_id,
          fallbackStatus: fMeta.empty_payload === true ? "empty" : "succeeded",
          ...(entry.fallbackSourceId === undefined ? {} : { fallbackSourceId: entry.fallbackSourceId }),
          ...(entry.fallbackSourcePriority === undefined ? {} : { fallbackSourcePriority: entry.fallbackSourcePriority }),
        } : {}),
        awaitingFallback: needsFb,
        deadlineAt: new Date(deadlineMs),
        observedAt: pObsAt ?? fObsAt,
      });
    }
    if (pairTargets.length > 0) {
      await ledger.upsertDuePollPairs({ pollBatchId, targets: pairTargets, now });
    }
  }

  return { manifestStates, emptyReceiptKeys, alreadyConsumedKeys, receiptRemap };
}

function buildApplyRepoFromBase(baseRepo: AppRepository): MatchPollApplyRepository {
  const matches = baseRepo.matches as unknown as DueMatchPollRunDeps["repo"]["matches"];
  return {
    matches: {
      update: matches.update,
      findById: matches.findById,
      ...(matches.patchFields === undefined ? {} : { patchFields: matches.patchFields }),
      ...(matches.lockByCanonicalMatchId === undefined
        ? {}
        : { lockByCanonicalMatchId: matches.lockByCanonicalMatchId.bind(matches) }),
    },
    ...(baseRepo.anomalies === undefined ? {} : { anomalies: baseRepo.anomalies }),
    ...(baseRepo.predictions === undefined ? {} : { predictions: baseRepo.predictions }),
    ...(baseRepo.withTransaction === undefined
      ? {}
      : { withTransaction: baseRepo.withTransaction.bind(baseRepo) }),
  };
}

async function executePrimaryAndFallbackApply(params: {
  deps: Pick<DueMatchPollRunDepsCompatible, "repo" | "serverNow" | "log">;
  primaryServerNow?: Date;
  fallbackServerNow?: Date;
  match: Match;
  observation: MatchPollObservation | null;
  fallbackObservation: MatchPollObservation | null;
  canUsePrimary: boolean;
  canUseFallback: boolean;
  primaryInvalidated?: boolean;
  hasFallbackReceipt: boolean;
  freeze: MatchPollFreeze;
  pollHooks?: MatchPollActualStartHooks;
}): Promise<{
  change: MatchPollScheduleChange | null;
  effectiveObservation: MatchPollObservation | null;
  fallbackApplied: boolean;
  resolvedAnomalyInTx: boolean;
}> {
  const {
    deps,
    match,
    observation,
    fallbackObservation,
    canUsePrimary,
    canUseFallback,
    primaryInvalidated = false,
    hasFallbackReceipt,
    freeze,
    pollHooks,
  } = params;
  const primaryNow = params.primaryServerNow ?? deps.serverNow;
  const fallbackNow = params.fallbackServerNow ?? deps.serverNow;
  const baseRepo = activeCollectedRepository(deps.repo as AppRepository);
  const applyRepo = buildApplyRepoFromBase(baseRepo);
  const currentMatch = (await applyRepo.matches.findById?.(match.match_id)) ?? match;

  let change: MatchPollScheduleChange | null = null;
  let effectiveObservation: MatchPollObservation | null = null;
  let fallbackApplied = false;

  if (canUsePrimary) {
    await persistBsdExtraTimePendingInTx(baseRepo, currentMatch, observation, primaryNow, deps.log);
    change = await applyMatchPollSchedule(
      applyRepo,
      currentMatch,
      observation,
      primaryNow,
      freeze,
      deps.log,
      pollHooks,
    );
    effectiveObservation = observation;
    if (change.needs_bsd_fallback !== undefined) {
      const latestMatch = (await applyRepo.matches.findById?.(match.match_id)) ?? currentMatch;
      const stillNeeds = needsBsdFallbackForMatch(latestMatch, observation, primaryNow);
      if (stillNeeds !== null) {
        if (fallbackObservation !== null && canUseFallback) {
          const effectiveFallbackObservation =
            fallbackObservation.primary_failure != null
            && fallbackObservation.budget_retry_at == null
            && observation?.budget_retry_at != null
              ? {
                  ...fallbackObservation,
                  budget_retry_at: observation.budget_retry_at,
                  ...(observation.budget_reason === undefined ? {} : { budget_reason: observation.budget_reason }),
                }
              : fallbackObservation;
          await persistBsdExtraTimePendingInTx(baseRepo, latestMatch, effectiveFallbackObservation, fallbackNow, deps.log);
          const fallbackChange = await applyMatchPollSchedule(
            applyRepo,
            latestMatch,
            effectiveFallbackObservation,
            fallbackNow,
            freeze,
            deps.log,
            pollHooks,
          );
          fallbackApplied = true;
          if (fallbackChange.needs_bsd_fallback === undefined) {
            change = fallbackChange;
            effectiveObservation = effectiveFallbackObservation;
          }
        } else if (fallbackObservation === null && !hasFallbackReceipt && isManualControlActive(latestMatch)) {
          change = await applyMatchPollSchedule(
            applyRepo,
            latestMatch,
            {
              primary_failure: stillNeeds,
              fallback_source: true,
              ...(observation?.budget_retry_at == null ? {} : {
                budget_retry_at: observation.budget_retry_at,
                budget_reason: observation.budget_reason ?? null,
              }),
            },
            primaryNow,
            freeze,
            deps.log,
            pollHooks,
          );
        } else if (fallbackObservation === null && !hasFallbackReceipt && observation?.budget_retry_at != null) {
          change = await applyMatchPollSchedule(
            applyRepo,
            latestMatch,
            {
              primary_failure: "rate_limited",
              fallback_source: true,
              budget_retry_at: observation.budget_retry_at,
              budget_reason: observation.budget_reason ?? null,
            },
            primaryNow,
            freeze,
            deps.log,
            pollHooks,
          );
        } else if (fallbackObservation === null && !hasFallbackReceipt && stillNeeds === "http_error") {
          change = await applyMatchPollSchedule(
            applyRepo,
            latestMatch,
            buildPreservedFallbackFailure(observation, "http_error"),
            primaryNow,
            freeze,
            deps.log,
            pollHooks,
          );
        }
      }
    }
  } else if (!primaryInvalidated && fallbackObservation !== null && canUseFallback && fallbackObservation.primary_failure == null) {
    await persistBsdExtraTimePendingInTx(baseRepo, currentMatch, fallbackObservation, fallbackNow, deps.log);
    change = await applyMatchPollSchedule(
      applyRepo,
      currentMatch,
      fallbackObservation,
      fallbackNow,
      freeze,
      deps.log,
      pollHooks,
    );
    effectiveObservation = fallbackObservation;
    fallbackApplied = true;
  }

  let resolvedAnomalyInTx = false;
  if (change !== null) {
    const postMatch = (await applyRepo.matches.findById?.(match.match_id)) ?? currentMatch;
    const frozenByProvider =
      change.finish_confirmation === "ready_to_freeze" &&
      change.frozen !== false &&
      (postMatch.finish_first_snapshot ?? match.finish_first_snapshot) != null;
    if (frozenByProvider && baseRepo.anomalies !== undefined) {
      const anomalyNow = fallbackApplied ? fallbackNow : primaryNow;
      await persistAnomalyInTransaction(
        { anomalies: baseRepo.anomalies },
        match.match_id,
        AnomalyType.ProviderResultPending,
        {
          open: false,
          blocking: false,
          resolve: { resolution: "provider_result_adopted", resolvedAt: anomalyNow },
        },
        {},
        anomalyNow,
      );
      resolvedAnomalyInTx = true;
    }
  }

  return { change, effectiveObservation, fallbackApplied, resolvedAnomalyInTx };
}

async function consumeDueMatchEntry(input: {
  deps: Pick<DueMatchPollRunDepsCompatible, "repo" | "serverNow" | "log">;
  match: Match;
  observation: MatchPollObservation | null;
  fallbackObservation: MatchPollObservation | null;
  freeze: MatchPollFreeze;
  pollHooks?: MatchPollActualStartHooks;
  ledger: CollectorLedger | null;
  hasFullLedger: boolean;
  manifestStates: Map<string, ManifestRegistrationState>;
  emptyReceiptKeys: Set<string>;
  seenTargetsByReceipt?: Map<string, Set<string>>;
  alreadyConsumedKeys?: Set<string>;
  receiptRemap?: Map<string, CollectorReceipt>;
  pollBatchId?: string;
  commitNow?: Date;
}): Promise<{
  change: MatchPollScheduleChange;
  effectiveObservation: MatchPollObservation | null;
  resolvedAnomalyInTx: boolean;
} | null> {
  const {
    deps,
    match,
    observation,
    fallbackObservation,
    freeze,
    pollHooks,
    ledger,
    hasFullLedger,
    manifestStates,
    emptyReceiptKeys,
    seenTargetsByReceipt,
    alreadyConsumedKeys,
    receiptRemap,
    pollBatchId,
    commitNow,
  } = input;
  const canonicalId = match.canonical_match_id ?? match.match_id;
  const pMeta = readObservedReceiptMeta(observation);
  const fMeta = readObservedReceiptMeta(fallbackObservation);
  const origPReceipt = pMeta.receipt;
  const origFReceipt = fMeta.receipt;
  const origPKey = origPReceipt === undefined ? null : `${origPReceipt.request_id}|${origPReceipt.attempt_id}`;
  const origFKey = origFReceipt === undefined ? null : `${origFReceipt.request_id}|${origFReceipt.attempt_id}`;
  const pReceipt = origPKey === null ? undefined : (receiptRemap?.get(`${origPKey}|${canonicalId}`) ?? origPReceipt);
  const fReceipt = origFKey === null ? undefined : (receiptRemap?.get(`${origFKey}|${canonicalId}`) ?? origFReceipt);
  const pKey = pReceipt === undefined ? null : `${pReceipt.request_id}|${pReceipt.attempt_id}`;
  const fKey = fReceipt === undefined ? null : `${fReceipt.request_id}|${fReceipt.attempt_id}`;
  const pEmpty = pMeta.empty_payload === true
    || (origPKey !== null && emptyReceiptKeys.has(origPKey))
    || (pKey !== null && emptyReceiptKeys.has(pKey));
  const fEmpty = fMeta.empty_payload === true
    || (origFKey !== null && emptyReceiptKeys.has(origFKey))
    || (fKey !== null && emptyReceiptKeys.has(fKey));
  const isTargetSeen = (key: string | null): boolean =>
    key !== null && (seenTargetsByReceipt?.get(key)?.has(canonicalId) ?? false);
  const markTargetSeen = (key: string): void => {
    if (seenTargetsByReceipt === undefined) return;
    let seen = seenTargetsByReceipt.get(key);
    if (seen === undefined) {
      seen = new Set<string>();
      seenTargetsByReceipt.set(key, seen);
    }
    seen.add(canonicalId);
  };

  const runDirectWrite = async (): Promise<{
    change: MatchPollScheduleChange;
    effectiveObservation: MatchPollObservation | null;
    resolvedAnomalyInTx: boolean;
  } | null> => {
    const applied = await executePrimaryAndFallbackApply({
      deps,
      match,
      observation,
      fallbackObservation,
      canUsePrimary: true,
      canUseFallback: true,
      hasFallbackReceipt: fReceipt !== undefined,
      freeze,
      ...(pollHooks === undefined ? {} : { pollHooks }),
    });
    if (applied.change === null) return null;
    return {
      change: applied.change,
      effectiveObservation: applied.effectiveObservation,
      resolvedAnomalyInTx: applied.resolvedAnomalyInTx,
    };
  };

  if (!hasFullLedger || ledger === null) {
    if (pReceipt !== undefined && ledger !== null && !insideCollectedTransaction() && deps.repo.withTransaction !== undefined) {
      const group = await runCollectedGroup(
        deps.repo as AppRepository,
        ledger,
        pReceipt,
        deps.serverNow,
        runDirectWrite,
      );
      if (!("value" in group)) {
        deps.log?.({
          event: "due_match_poll_collected_skipped",
          match_id: match.match_id,
          status: group.status,
        });
        return null;
      }
      return group.value;
    }
    if (deps.repo.withTransaction !== undefined && !insideCollectedTransaction()) {
      return runWithTransactionScope(deps.repo as Pick<AppRepository, "withTransaction">, runDirectWrite);
    }
    return runDirectWrite();
  }

  if (pEmpty && fallbackObservation === null) {
    return null;
  }

  const pReg = pKey === null || pEmpty ? undefined : manifestStates.get(pKey);
  const fReg = fKey === null || fEmpty ? undefined : manifestStates.get(fKey);
  const pItemStatus = pReg?.itemStatuses.get(canonicalId);
  const fItemStatus = fReg?.itemStatuses.get(canonicalId);
  const pSeen = isTargetSeen(pKey);
  const fSeen = isTargetSeen(fKey);
  const pPreConsumed = origPKey !== null && (alreadyConsumedKeys?.has(`${origPKey}|${canonicalId}`) ?? false);
  const fPreConsumed = origFKey !== null && (alreadyConsumedKeys?.has(`${origFKey}|${canonicalId}`) ?? false);
  const pConsumed = pSeen
    || pPreConsumed
    || pReceipt?.cache_state === "applied"
    || (pReg !== undefined && (pReg.status === "applied" || pItemStatus === "applied" || pItemStatus === "skipped"));
  const fConsumed = fSeen
    || fPreConsumed
    || fReceipt?.cache_state === "applied"
    || (fReg !== undefined && (fReg.status === "applied" || fItemStatus === "applied" || fItemStatus === "skipped"));
  const pPreInvalid = pReg !== undefined && pReg.status !== "collected" && !pConsumed;
  const fPreInvalid = fReg !== undefined && fReg.status !== "collected" && !fConsumed;

  if (
    pReceipt !== undefined &&
    (pEmpty || pConsumed) &&
    (fReceipt === undefined || fEmpty || fConsumed)
  ) {
    deps.log?.({
      event: "due_match_poll_collected_skipped",
      match_id: match.match_id,
      status: "applied",
    });
    return null;
  }

  const receiptInputs: Array<{
    requestId: string;
    attemptId: string;
    consumer: "due_match_poll";
    targetId: string;
    canonicalMatchId: string;
  }> = [];
  if (pReceipt !== undefined && !pEmpty && !pConsumed && !pPreInvalid) {
    receiptInputs.push({
      requestId: pReceipt.request_id,
      attemptId: pReceipt.attempt_id,
      consumer: "due_match_poll",
      targetId: canonicalId,
      canonicalMatchId: canonicalId,
    });
  }
  if (fReceipt !== undefined && !fEmpty && !fConsumed && !fPreInvalid) {
    receiptInputs.push({
      requestId: fReceipt.request_id,
      attemptId: fReceipt.attempt_id,
      consumer: "due_match_poll",
      targetId: canonicalId,
      canonicalMatchId: canonicalId,
    });
  }

  if (receiptInputs.length === 0) {
    if (pReceipt === undefined && fReceipt === undefined) {
      return runWithTransactionScope(deps.repo as Pick<AppRepository, "withTransaction">, runDirectWrite);
    }
    const skipStatus = pReg?.status ?? fReg?.status ?? "expired";
    if (commitNow === undefined && skipStatus === "expired") {
      if (typeof ledger.closeRecoveryTask === "function") {
        if (pReceipt !== undefined) {
          await ledger.closeRecoveryTask({
            sourceRequestId: pReceipt.request_id,
            sourceAttemptId: pReceipt.attempt_id,
            consumer: "due_match_poll",
            reason: "online_deadline_expired",
            status: "closed",
            now: deps.serverNow,
          }).catch(() => undefined);
        }
        if (fReceipt !== undefined) {
          await ledger.closeRecoveryTask({
            sourceRequestId: fReceipt.request_id,
            sourceAttemptId: fReceipt.attempt_id,
            consumer: "due_match_poll",
            reason: "online_deadline_expired",
            status: "closed",
            now: deps.serverNow,
          }).catch(() => undefined);
        }
      }
      await rescheduleDueMatchOnOnlineTimeout(deps.repo, match.match_id, deps.serverNow);
    }
    deps.log?.({
      event: "due_match_poll_collected_skipped",
      match_id: match.match_id,
      status: skipStatus,
    });
    return null;
  }

  const effectiveCommitNow = commitNow ?? deps.serverNow;
  const duePollPairs: CollectorDuePollPair[] | undefined = pollBatchId === undefined
    ? undefined
    : [{
        poll_batch_id: pollBatchId,
        canonical_match_id: canonicalId,
        match_id: match.match_id,
        league_id: match.league_id,
        kickoff_at: match.kickoff_at,
        primary_request_id: pReceipt?.request_id ?? null,
        primary_attempt_id: pReceipt?.attempt_id ?? null,
        primary_role: "primary",
        primary_status: pEmpty ? "empty" : pReceipt ? "succeeded" : "not_requested",
        fallback_request_id: fReceipt?.request_id ?? null,
        fallback_attempt_id: fReceipt?.attempt_id ?? null,
        fallback_role: "fallback",
        fallback_status: fEmpty ? "empty" : fReceipt ? "succeeded" : "not_requested",
        awaiting_fallback: false,
        consumed: true,
        deadline_at: null,
        observed_at: null,
      }];
  const duePollPairRefs = duePollPairs?.map((pair) => ({
    pollBatchId: pair.poll_batch_id,
    canonicalMatchId: pair.canonical_match_id,
  }));

  const txResult = await runCollectedItemTransaction(
    deps.repo as AppRepository,
    ledger,
    receiptInputs,
    effectiveCommitNow,
    async (validated) => {
      const pStatus = pKey !== null && !pEmpty && !pConsumed
        ? (pPreInvalid ? pReg!.status : (validated.get(pKey)?.status ?? "rejected"))
        : (pConsumed || pEmpty ? "skipped" : "no_receipt");
      const fStatus = fKey !== null && !fEmpty && !fConsumed
        ? (fPreInvalid ? fReg!.status : (validated.get(fKey)?.status ?? "rejected"))
        : (fConsumed || fEmpty ? "skipped" : "no_receipt");

      const primaryInvalidated = pStatus === "expired" || pStatus === "discarded" || pStatus === "rejected";
      const canUsePrimary = !pEmpty && !pConsumed && (pStatus === "collected" || pStatus === "no_receipt");
      const canUseFallback = !primaryInvalidated && !fEmpty && !fConsumed && (fStatus === "collected" || fStatus === "no_receipt");

      const resolveCacheObservedAt = (
        receipt: CollectorReceipt | undefined,
        reg: ManifestRegistrationState | undefined,
        validatedEntry: { observedAt: Date | null } | undefined,
      ): Date | null => {
        if (receipt?.cache_state !== "collected") return null;
        if (typeof receipt.observed_at === "string" && receipt.observed_at.length > 0) {
          const parsed = new Date(receipt.observed_at);
          if (Number.isFinite(parsed.getTime())) return parsed;
        }
        return validatedEntry?.observedAt ?? reg?.observedAt ?? null;
      };

      const primaryObservedAt = canUsePrimary
        ? resolveCacheObservedAt(pReceipt, pReg, pKey !== null ? validated.get(pKey) : undefined)
        : null;
      const fallbackObservedAt = canUseFallback
        ? resolveCacheObservedAt(fReceipt, fReg, fKey !== null ? validated.get(fKey) : undefined)
        : null;

      if (primaryInvalidated) {
        const outcomes = new Map<string, ConsumptionItemOutcome>();
        if (fKey !== null && fStatus === "collected") {
          outcomes.set(fKey, {
            status: "skipped",
            skipReason: "primary_invalidated_no_promotion",
            canonicalMatchId: canonicalId,
          });
        }
        return { value: null, outcomes };
      }

      const applied = await executePrimaryAndFallbackApply({
        deps,
        primaryServerNow: primaryObservedAt ?? deps.serverNow,
        fallbackServerNow: fallbackObservedAt ?? deps.serverNow,
        match,
        observation,
        fallbackObservation,
        canUsePrimary,
        canUseFallback,
        primaryInvalidated,
        hasFallbackReceipt: fReceipt !== undefined,
        freeze,
        ...(pollHooks === undefined ? {} : { pollHooks }),
      });

      const outcomes = new Map<string, ConsumptionItemOutcome>();
      if (pKey !== null && pStatus === "collected") {
        outcomes.set(pKey, { status: "applied", canonicalMatchId: canonicalId });
      }
      if (fKey !== null && fStatus === "collected") {
        outcomes.set(
          fKey,
          applied.fallbackApplied
            ? { status: "applied", canonicalMatchId: canonicalId }
            : { status: "skipped", skipReason: "fallback_not_needed", canonicalMatchId: canonicalId },
        );
      }
      return {
        value: applied.change === null
          ? null
          : {
              change: applied.change,
              effectiveObservation: applied.effectiveObservation,
              resolvedAnomalyInTx: applied.resolvedAnomalyInTx,
            },
        outcomes,
      };
    },
    duePollPairRefs,
  );

  const pTxStatus = pKey === null ? undefined : txResult.statuses.get(pKey);
  if (pKey !== null && (pTxStatus === "collected" || pTxStatus === "applied")) {
    markTargetSeen(pKey);
  }
  const fTxStatus = fKey === null ? undefined : txResult.statuses.get(fKey);
  if (fKey !== null && (fTxStatus === "collected" || fTxStatus === "applied")) {
    markTargetSeen(fKey);
  }

  if (txResult.value === undefined || txResult.value === null) {
    const firstStatus = (pKey !== null ? txResult.statuses.get(pKey) : undefined)
      ?? (fKey !== null ? txResult.statuses.get(fKey) : undefined)
      ?? "skipped";
    if (commitNow === undefined && (pTxStatus === "expired" || fTxStatus === "expired" || firstStatus === "expired")) {
      if (typeof ledger.closeRecoveryTask === "function") {
        if (pReceipt !== undefined && (pTxStatus === "expired" || firstStatus === "expired")) {
          await ledger.closeRecoveryTask({
            sourceRequestId: pReceipt.request_id,
            sourceAttemptId: pReceipt.attempt_id,
            consumer: "due_match_poll",
            reason: "online_deadline_expired",
            status: "closed",
            now: effectiveCommitNow,
          }).catch(() => undefined);
        }
        if (fReceipt !== undefined && fTxStatus === "expired") {
          await ledger.closeRecoveryTask({
            sourceRequestId: fReceipt.request_id,
            sourceAttemptId: fReceipt.attempt_id,
            consumer: "due_match_poll",
            reason: "online_deadline_expired",
            status: "closed",
            now: effectiveCommitNow,
          }).catch(() => undefined);
        }
      }
      await rescheduleDueMatchOnOnlineTimeout(deps.repo, match.match_id, effectiveCommitNow);
    }
    deps.log?.({
      event: "due_match_poll_collected_skipped",
      match_id: match.match_id,
      status: firstStatus,
    });
    return null;
  }
  return txResult.value;
}

async function rescheduleDueMatchOnOnlineTimeout(
  repo: Pick<DueMatchPollRunDeps["repo"], "matches">,
  matchId: string,
  now: Date,
): Promise<void> {
  const latest = await repo.matches.findById(matchId).catch(() => null);
  if (latest === null) return;
  if (latest.match_status === MatchStatus.Cancelled || latest.match_status === MatchStatus.Abandoned) return;
  if (latest.match_status === MatchStatus.Finished && latest.result_version > 0 && latest.recheck_status !== "pending") return;
  if (latest.next_poll_at !== null && latest.next_poll_at !== undefined && latest.next_poll_at.getTime() <= now.getTime()) return;
  if (repo.matches.patchFields !== undefined) {
    await repo.matches.patchFields(latest.match_id, { next_poll_at: now, updated_at: now }).catch(() => undefined);
  } else {
    await repo.matches.update({ ...latest, next_poll_at: now, updated_at: now }).catch(() => undefined);
  }
}

function normalizeFinishRawStatus(
  statusCode: string | null | undefined,
): "FT" | "AET" | "PEN" {
  const normalized = typeof statusCode === "string" ? statusCode.trim().toUpperCase() : "";
  if (normalized === "PEN" || normalized === "PENS") return "PEN";
  if (normalized === "AET") return "AET";
  return "FT";
}

function finishRawStatus(
  observation: { live_phase?: string | null; status_code?: string | null } | null | undefined,
): "FT" | "AET" | "PEN" {
  if (observation?.live_phase === "pen_ft") return "PEN";
  if (observation?.live_phase === "aet") return "AET";
  return normalizeFinishRawStatus(observation?.status_code);
}

/** 构造与 worker `pollDueMatches` 一致的赛果冻结回调，供重放与调度共享。 */
export function createDueMatchPollFreeze(repo: AppRepository): MatchPollFreeze {
  return async ({ match, snapshot, observation, now }) => {
    const activeRepo = activeCollectedRepository(repo);
    const hasOwnMappings = Object.prototype.hasOwnProperty.call(repo, "matchProviderMappings");
    const matchProviderMappings = hasOwnMappings
      ? repo.matchProviderMappings
      : (activeRepo.matchProviderMappings ?? repo.matchProviderMappings);
    if (matchProviderMappings === undefined) {
      return (await activeRepo.matches.findById(match.match_id)) ?? match;
    }
    const mappings = await matchProviderMappings.findByMatchId(match.match_id);
    const mapping = mappings.find((row) => row.provider === snapshot.provider) ?? mappings[0];
    if (mapping === undefined) {
      return (await activeRepo.matches.findById(match.match_id)) ?? match;
    }
    const sameSource = observation?.provider === snapshot.provider;
    const rawStatus = finishRawStatus(observation);
    await new ProviderResultSyncService(repo).applyFinishedFixture({
      provider: mapping.provider,
      providerMatchId: mapping.provider_match_id,
      status: { kind: "finished" },
      fulltime: { home: snapshot.home_score, away: snapshot.away_score },
      extraScore: sameSource ? {
        home: observation?.extra_home_score ?? null,
        away: observation?.extra_away_score ?? null,
      } : null,
      penaltyScore: sameSource ? {
        home: observation?.penalty_home_score ?? null,
        away: observation?.penalty_away_score ?? null,
      } : null,
      rawStatus,
      resultProvider: snapshot.provider as Provider,
      comparedProviders: [snapshot.provider as Provider],
    }, { reason: "due_match_poll_freeze" }, now);
    return (await activeRepo.matches.findById(match.match_id)) ?? match;
  };
}

function buildObserverRepo(repo: AppRepository): MatchFixtureObserverRepo {
  return repo.matchProviderMappings === undefined
    ? {
        matches: repo.matches,
        matchProviderMappings: {
          findByMatchId: async () => [],
          findByProviderAndExternalId: async () => null,
        },
      }
    : (repo as MatchFixtureObserverRepo);
}

function buildStampedFixturesFromRow(
  row: { request_id: string; attempt_id: string; job: string; payload: unknown },
  observedAt: Date,
  cacheState: "collected" | "applied",
): { receipt: CollectorReceipt; stampedFixtures: ApiFootballFixture[]; isEmpty: boolean } {
  const receipt: CollectorReceipt = {
    request_id: row.request_id,
    attempt_id: row.attempt_id,
    job: row.job,
    observed_at: observedAt.toISOString(),
    cache_state: cacheState,
  };
  const rawRows = Array.isArray(row.payload)
    ? row.payload
    : row.payload === null || row.payload === undefined
      ? []
      : [row.payload];
  const stampedFixtures: ApiFootballFixture[] = [];
  for (const item of rawRows) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    stampedFixtures.push({ ...(item as ApiFootballFixture), collector_receipt: receipt });
  }
  attachCollectorReceiptToArray(stampedFixtures, receipt);
  return {
    receipt,
    stampedFixtures,
    isEmpty: Array.isArray(row.payload) && row.payload.length === 0,
  };
}

async function rescheduleDueMatchToNow(repo: AppRepository, match: Match, now: Date): Promise<void> {
  if (match.match_status === MatchStatus.Cancelled || match.match_status === MatchStatus.Abandoned) return;
  if (match.match_status === MatchStatus.Finished && match.result_version > 0 && match.recheck_status !== "pending") return;
  if (match.next_poll_at !== null && match.next_poll_at !== undefined && match.next_poll_at.getTime() <= now.getTime()) return;
  if (repo.matches.patchFields !== undefined) {
    await repo.matches.patchFields(match.match_id, { next_poll_at: now, updated_at: now });
  } else {
    await repo.matches.update({ ...match, next_poll_at: now, updated_at: now });
  }
}

async function skipCollectedItemInTx(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  requestId: string;
  attemptId: string;
  targetId: string;
  canonicalMatchId: string;
  skipReason: string;
  now: Date;
}): Promise<void> {
  const key = `${input.requestId}|${input.attemptId}`;
  await runCollectedItemTransaction(
    input.repo,
    input.ledger,
    [{
      requestId: input.requestId,
      attemptId: input.attemptId,
      consumer: "due_match_poll",
      targetId: input.targetId,
      canonicalMatchId: input.canonicalMatchId,
    }],
    input.now,
    async () => ({
      value: null,
      outcomes: new Map<string, ConsumptionItemOutcome>([[key, {
        status: "skipped",
        skipReason: input.skipReason,
        canonicalMatchId: input.canonicalMatchId,
      }]]),
    }),
  );
}

/** 判断 due_match_poll 结果是否带有批次标记或备源标记（R6-02 / R6-05：无配对时禁止进入历史单源消费）。 */
export function isBatchOrFallbackTaggedDueRow(row: ApplicableCollectedResult): boolean {
  const manifest = row.manifest;
  if (manifest === null || manifest === undefined) return false;
  if (typeof manifest.poll_batch_id === "string" && manifest.poll_batch_id.length > 0) return true;
  if (manifest.role === "fallback" || manifest.role === "primary") return true;
  if (Array.isArray(manifest.items) && manifest.items.some((item) => item.match_basis?.fallback === true)) return true;
  return false;
}

async function tryReconstructDuePollPairsFromBatch(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  freshRow: ApplicableCollectedResult;
  pollBatchId: string;
  now: Date;
}): Promise<{ pollBatchId: string; pairs: CollectorDuePollPair[] } | null> {
  const { repo, ledger, freshRow, pollBatchId, now } = input;
  if (typeof ledger.findDuePollPairsByBatchId === "function") {
    const existing = await ledger.findDuePollPairsByBatchId(pollBatchId);
    if (existing !== null && existing.pairs.length > 0) {
      return existing;
    }
  }
  if (
    typeof ledger.findCollectedResultsByPollBatchId !== "function"
    || typeof ledger.upsertDuePollPairs !== "function"
  ) {
    return null;
  }
  const siblings = await ledger.findCollectedResultsByPollBatchId(pollBatchId, now);
  if (siblings.length === 0) return null;
  const primaryRows = siblings
    .filter((s) => s.manifest?.role === "primary")
    .sort((l, r) => {
      const rank = (row: ApplicableCollectedResult & { state: string }): number => {
        if (row.request_id === freshRow.request_id && row.attempt_id === freshRow.attempt_id) return 0;
        if (row.state === "collected") return 1;
        if (row.state === "applied") return 2;
        return 3;
      };
      return rank(l) - rank(r) || r.collected_at.getTime() - l.collected_at.getTime();
    });
  if (primaryRows.length === 0) return null;

  const fallbackRows = siblings
    .filter((s) => s.manifest?.role === "fallback" && (s.state === "collected" || s.state === "applied"))
    .sort((l, r) =>
      (l.manifest?.fallback_source_priority ?? Number.MAX_SAFE_INTEGER)
      - (r.manifest?.fallback_source_priority ?? Number.MAX_SAFE_INTEGER)
      || l.collected_at.getTime() - r.collected_at.getTime());

  const primaryRow = primaryRows[0]!;
  if (primaryRow.state !== "collected" && primaryRow.state !== "applied") return null;
  const primaryItems = primaryRow.manifest?.items ?? [];
  if (primaryItems.length === 0) return null;

  const targetsToUpsert: Parameters<CollectorLedger["upsertDuePollPairs"]>[0]["targets"][number][] = [];
  for (const item of primaryItems) {
    const basis = item.match_basis ?? {};
    const matchId = typeof basis.match_id === "string" && basis.match_id.length > 0
      ? basis.match_id
      : (item.canonical_match_id ?? item.target_id);
    const match = await repo.matches.findById(matchId).catch(() => null);
    const canonicalId = match?.canonical_match_id ?? item.canonical_match_id ?? item.target_id;
    const leagueId = match?.league_id ?? (typeof basis.league_id === "string" ? basis.league_id : "");
    const kickoffAt = match?.kickoff_at.toISOString()
      ?? (typeof basis.kickoff_at === "string" && basis.kickoff_at.length > 0 ? basis.kickoff_at : now.toISOString());
    const primaryEmpty = Array.isArray(primaryRow.payload) && primaryRow.payload.length === 0;
    targetsToUpsert.push({
      target_id: canonicalId,
      canonical_match_id: canonicalId,
      match_id: match?.match_id ?? matchId,
      league_id: leagueId,
      kickoff_at: kickoffAt,
      match_basis: basis,
      primaryRequestId: primaryRow.request_id,
      primaryAttemptId: primaryRow.attempt_id,
      primaryStatus: primaryEmpty ? "empty" : "succeeded",
      awaitingFallback: primaryRow.manifest?.awaiting_fallback ?? false,
      deadlineAt: primaryRow.deadline,
      observedAt: primaryRow.observed_at ?? freshRow.observed_at ?? now,
    });
  }
  if (targetsToUpsert.length === 0) return null;
  await ledger.upsertDuePollPairs({ pollBatchId, targets: targetsToUpsert, now });

  // 按优先级把同批次的备源回执登记为待分类或直接绑定，供后续关联重放统一按优先级分类。
  for (const fbRow of fallbackRows) {
    const fbItems = fbRow.manifest?.items ?? [];
    const fbEmpty = Array.isArray(fbRow.payload) && fbRow.payload.length === 0;
    const fbSourceId = fbRow.manifest?.fallback_source_id ?? fbRow.provider;
    const fbPriority = fbRow.manifest?.fallback_source_priority ?? 0;
    const fbNext = fbRow.manifest?.next_fallback_sources ?? [];
    const matchedTargets = targetsToUpsert.filter((t) =>
      fbItems.length === 0 || fbItems.some((item) => (item.canonical_match_id ?? item.target_id) === t.canonical_match_id));
    if (matchedTargets.length === 0) continue;
    await ledger.upsertDuePollPairs({
      pollBatchId,
      targets: matchedTargets.map((t) => ({
        target_id: t.target_id,
        canonical_match_id: t.canonical_match_id,
        match_id: t.match_id,
        league_id: t.league_id,
        kickoff_at: t.kickoff_at,
        match_basis: t.match_basis,
        fallbackRequestId: fbRow.request_id,
        fallbackAttemptId: fbRow.attempt_id,
        fallbackStatus: fbEmpty ? "empty" : "succeeded",
        fallbackSourceId: fbSourceId,
        fallbackSourcePriority: fbPriority,
        nextFallbackSources: fbNext,
        deadlineAt: fbRow.deadline,
        observedAt: fbRow.observed_at ?? now,
      })),
      now,
    });
  }

  return typeof ledger.findDuePollPairsByBatchId === "function"
    ? await ledger.findDuePollPairsByBatchId(pollBatchId)
    : await ledger.findDuePollPairsByResult(freshRow.request_id, freshRow.attempt_id);
}

async function closeOrphanBatchOrFallbackDueRow(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  freshRow: ApplicableCollectedResult;
  now: Date;
}): Promise<void> {
  const { repo, ledger, freshRow, now } = input;
  const manifestItems = freshRow.manifest?.items ?? [];
  const rescheduledIds = new Set<string>();
  for (const item of manifestItems) {
    const matchId = typeof item.match_basis?.match_id === "string" && item.match_basis.match_id.length > 0
      ? item.match_basis.match_id
      : (item.canonical_match_id ?? item.target_id);
    if (!matchId || rescheduledIds.has(matchId)) continue;
    rescheduledIds.add(matchId);
    const match = await repo.matches.findById(matchId).catch(() => null);
    if (match !== null) {
      await rescheduleDueMatchToNow(repo, match, now);
    }
  }
  const isEmpty = Array.isArray(freshRow.payload) && freshRow.payload.length === 0;
  if (isEmpty && typeof ledger.completeEmptyCollectedResult === "function") {
    await ledger.completeEmptyCollectedResult(freshRow.request_id, freshRow.attempt_id, "due_match_poll", now);
  } else if (manifestItems.length > 0 && typeof ledger.registerConsumptionManifest === "function") {
    await ledger.registerConsumptionManifest({
      requestId: freshRow.request_id,
      attemptId: freshRow.attempt_id,
      consumer: "due_match_poll",
      items: manifestItems,
      skippedItems: manifestItems.map((item) => ({
        targetId: item.target_id,
        canonicalMatchId: item.canonical_match_id,
        skipReason: "orphan_batch_or_fallback_result",
        matchBasis: item.match_basis,
      })),
      complete: true,
      jobType: freshRow.job_type ?? SyncJobType.PostFinishVerify,
      seasonId: freshRow.season_id,
      now,
    });
  } else if (typeof ledger.markResultNonReplayable === "function") {
    await ledger.markResultNonReplayable(freshRow.request_id, freshRow.attempt_id, "orphan_batch_or_fallback_result", now);
  }
  if (typeof ledger.closeRecoveryTask === "function") {
    await ledger.closeRecoveryTask({
      sourceRequestId: freshRow.request_id,
      sourceAttemptId: freshRow.attempt_id,
      consumer: "due_match_poll",
      reason: "orphan_batch_or_fallback_result",
      status: "closed",
      now,
    }).catch(() => undefined);
  }
}

/**
 * 经同一 due_match_poll 消费管线重放尚未消费完的 collected 回执：
 * 恢复原 observed_at、re-acquire DUE_MATCH_POLL_LOCK_KEY 业务租约与 actualStart 钩子；
 * 若属于主备关联批次，按组锁定关联记录并调用与在线一致的双观测判定（R5-01 / R5-04 / R6-02 / R6-05）。
 */
export async function replayDueMatchPollResult(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  row: ApplicableCollectedResult;
  observedAt: Date;
  replayNow?: Date;
  existingLease?: DueMatchPollLease;
  actualStart?: ActualStartOps;
  freeze?: MatchPollFreeze;
  observeFallback?: DueMatchFallbackObserverFn;
  log?: (entry: Record<string, unknown>) => void;
}): Promise<{ status: "applied" | "partial" | "skipped" | "expired" | "discarded" | "lease_busy" }> {
  const { repo, ledger, log, actualStart } = input;
  const freeze: MatchPollFreeze = input.freeze ?? createDueMatchPollFreeze(repo);
  const nowForLock = input.replayNow ?? input.observedAt;

  const lease = input.existingLease ?? await acquireDueMatchPollLease(repo, nowForLock, log);
  if (lease === null) {
    return { status: "lease_busy" };
  }

  try {
    await assertLeaseHeld(lease);
    const freshRow = typeof ledger.getApplicableCollectedResult === "function"
      ? await ledger.getApplicableCollectedResult(input.row.request_id, input.row.attempt_id, nowForLock)
      : input.row;
    if (freshRow === null) {
      return { status: "skipped" };
    }
    const baseObservedAt = freshRow.observed_at ?? input.observedAt;

    const pollHooks: MatchPollActualStartHooks | undefined = actualStart !== undefined && repo.predictions !== undefined
      ? bindActualStartRuntime<MatchPollActualStartHooks>({
          ...actualStart,
          findPredictions: (canonicalMatchId) => repo.predictions.findByCanonicalMatch(canonicalMatchId),
        }, actualStart)
      : undefined;

    let pairGroup = typeof ledger.findDuePollPairsByResult === "function"
      ? await ledger.findDuePollPairsByResult(freshRow.request_id, freshRow.attempt_id)
      : null;

    if ((pairGroup === null || pairGroup.pairs.length === 0) && isBatchOrFallbackTaggedDueRow(freshRow)) {
      const manifestPollBatchId = typeof freshRow.manifest?.poll_batch_id === "string" && freshRow.manifest.poll_batch_id.length > 0
        ? freshRow.manifest.poll_batch_id
        : null;
      if (manifestPollBatchId !== null) {
        pairGroup = await tryReconstructDuePollPairsFromBatch({
          repo,
          ledger,
          freshRow,
          pollBatchId: manifestPollBatchId,
          now: nowForLock,
        });
      }
      if (pairGroup === null || pairGroup.pairs.length === 0) {
        await closeOrphanBatchOrFallbackDueRow({
          repo,
          ledger,
          freshRow,
          now: nowForLock,
        });
        return { status: "discarded" };
      }
    }

    if (pairGroup !== null && pairGroup.pairs.length > 0) {
      return await replayCorrelatedDuePollPairs({
        repo,
        ledger,
        freshRow,
        pairGroup,
        nowForLock,
        fallbackObservedAt: baseObservedAt,
        lease,
        freeze,
        ...(pollHooks === undefined ? {} : { pollHooks }),
        ...(input.observeFallback === undefined ? {} : { observeFallback: input.observeFallback }),
        ...(log === undefined ? {} : { log }),
      });
    }

    const manifestItems = freshRow.manifest?.items ?? [];
    if (Array.isArray(freshRow.payload) && freshRow.payload.length === 0) {
      const emptyStatus = await ledger.completeEmptyCollectedResult(
        freshRow.request_id,
        freshRow.attempt_id,
        "due_match_poll",
        baseObservedAt,
      );
      return { status: emptyStatus === "applied" ? "applied" : emptyStatus === "expired" ? "expired" : emptyStatus === "discarded" ? "discarded" : "skipped" };
    }
    if (manifestItems.length === 0) {
      return { status: "skipped" };
    }

    const reg = await ledger.registerConsumptionManifest({
      requestId: freshRow.request_id,
      attemptId: freshRow.attempt_id,
      consumer: "due_match_poll",
      items: manifestItems,
      complete: freshRow.manifest?.complete ?? true,
      now: nowForLock,
    });
    if (reg.status === "applied") return { status: "applied" };
    if (reg.status === "expired") return { status: "expired" };
    if (reg.status === "discarded") return { status: "discarded" };
    if (reg.status !== "collected") return { status: "skipped" };

    const { stampedFixtures } = buildStampedFixturesFromRow(freshRow, baseObservedAt, "collected");
    const pKey = `${freshRow.request_id}|${freshRow.attempt_id}`;
    const manifestStates = new Map<string, ManifestRegistrationState>([[pKey, reg]]);
    const emptyReceiptKeys = new Set<string>();
    const seenTargetsByReceipt = new Map<string, Set<string>>();
    const observerRepo = buildObserverRepo(repo);

    for (const item of reg.items) {
      await assertLeaseHeld(lease);
      const currentItemStatus = reg.itemStatuses.get(item.target_id);
      if (currentItemStatus === "applied" || currentItemStatus === "skipped") continue;

      const basisMatchId = typeof item.match_basis?.match_id === "string" ? item.match_basis.match_id : null;
      let match = basisMatchId !== null ? await repo.matches.findById(basisMatchId) : null;
      if (match === null && item.canonical_match_id !== null) {
        match = await repo.matches.findById(item.canonical_match_id);
      }
      if (match === null) {
        match = await repo.matches.findById(item.target_id);
      }
      if (match === null) {
        await skipCollectedItemInTx({
          repo,
          ledger,
          requestId: freshRow.request_id,
          attemptId: freshRow.attempt_id,
          targetId: item.target_id,
          canonicalMatchId: item.canonical_match_id ?? item.target_id,
          skipReason: "match_not_found",
          now: nowForLock,
        });
        continue;
      }

      const rawObs = await derivePollObservationFromFixtures({
        repo: observerRepo,
        match,
        fixtures: stampedFixtures,
        serverNow: baseObservedAt,
        fallbackSource: item.match_basis?.fallback === true,
      });
      const observation = guardExtraTimeObservation(match, rawObs);
      const applied = await consumeDueMatchEntry({
        deps: { repo, serverNow: baseObservedAt, ...(log === undefined ? {} : { log }) },
        match,
        observation,
        fallbackObservation: null,
        freeze,
        ...(pollHooks === undefined ? {} : { pollHooks }),
        ledger,
        hasFullLedger: true,
        manifestStates,
        emptyReceiptKeys,
        seenTargetsByReceipt,
        commitNow: nowForLock,
      });
      if (applied !== null) {
        const storedAfter = await repo.matches.findById(match.match_id);
        const snapshot = storedAfter?.finish_first_snapshot ?? match.finish_first_snapshot;
        const frozenByProvider =
          applied.change.finish_confirmation === "ready_to_freeze" &&
          applied.change.frozen !== false &&
          snapshot != null;
        if (frozenByProvider && !applied.resolvedAnomalyInTx) {
          await assertLeaseHeld(lease);
          await resolvePendingResultAnomaly(repo, match.match_id, baseObservedAt);
        }
      }
    }

    const after = await ledger.registerConsumptionManifest({
      requestId: freshRow.request_id,
      attemptId: freshRow.attempt_id,
      consumer: "due_match_poll",
      items: [],
      complete: freshRow.manifest?.complete ?? true,
      now: nowForLock,
    });
    if (after.status === "applied") return { status: "applied" };
    if (after.status === "expired") return { status: "expired" };
    if (after.status === "discarded") return { status: "discarded" };
    return { status: "partial" };
  } finally {
    if (input.existingLease === undefined) {
      await lease.release();
    }
  }
}

async function replayCorrelatedDuePollPairs(input: {
  repo: AppRepository;
  ledger: CollectorLedger;
  freshRow: ApplicableCollectedResult;
  pairGroup: { pollBatchId: string; pairs: CollectorDuePollPair[] };
  nowForLock: Date;
  fallbackObservedAt: Date;
  lease: DueMatchPollLease;
  freeze: MatchPollFreeze;
  pollHooks?: MatchPollActualStartHooks;
  observeFallback?: DueMatchFallbackObserverFn;
  log?: (entry: Record<string, unknown>) => void;
}): Promise<{ status: "applied" | "partial" | "skipped" | "expired" | "discarded" }> {
  const {
    repo,
    ledger,
    freshRow,
    pairGroup,
    nowForLock,
    fallbackObservedAt,
    lease,
    freeze,
    pollHooks,
    observeFallback,
    log,
  } = input;

  type ResultRowWithState = ApplicableCollectedResult & { state: string };
  const resultCache = new Map<string, ResultRowWithState | null>();
  const loadResult = async (reqId: string | null, attId: string | null): Promise<ResultRowWithState | null> => {
    if (reqId === null || attId === null) return null;
    const key = `${reqId}|${attId}`;
    if (resultCache.has(key)) return resultCache.get(key) ?? null;
    const row = typeof ledger.getCollectedResultWithState === "function"
      ? await ledger.getCollectedResultWithState(reqId, attId, nowForLock)
      : (reqId === freshRow.request_id && attId === freshRow.attempt_id ? { ...freshRow, state: "collected" } : null);
    resultCache.set(key, row);
    return row;
  };

  // 按唯一 (request_id, attempt_id) 确定性预加载关联主备结果与消费清单。
  const uniqueRefs = new Map<string, { reqId: string; attId: string }>();
  for (const pair of pairGroup.pairs) {
    if (pair.primary_request_id !== null && pair.primary_attempt_id !== null) {
      uniqueRefs.set(`${pair.primary_request_id}|${pair.primary_attempt_id}`, {
        reqId: pair.primary_request_id,
        attId: pair.primary_attempt_id,
      });
    }
    if (pair.fallback_request_id !== null && pair.fallback_attempt_id !== null) {
      uniqueRefs.set(`${pair.fallback_request_id}|${pair.fallback_attempt_id}`, {
        reqId: pair.fallback_request_id,
        attId: pair.fallback_attempt_id,
      });
    }
  }
  const sortedRefKeys = [...uniqueRefs.keys()].sort();
  for (const key of sortedRefKeys) {
    const ref = uniqueRefs.get(key)!;
    await loadResult(ref.reqId, ref.attId);
  }

  const manifestStates = new Map<string, ManifestRegistrationState>();
  const emptyReceiptKeys = new Set<string>();
  const seenTargetsByReceipt = new Map<string, Set<string>>();
  const observerRepo = buildObserverRepo(repo);

  const ensureManifestRegistered = async (
    resultRow: ResultRowWithState,
    extraItems: readonly ConsumptionManifestItem[],
  ): Promise<ManifestRegistrationState | undefined> => {
    const key = `${resultRow.request_id}|${resultRow.attempt_id}`;
    const existing = manifestStates.get(key);
    if (existing !== undefined) return existing;
    const reg = await ledger.registerConsumptionManifest({
      requestId: resultRow.request_id,
      attemptId: resultRow.attempt_id,
      consumer: "due_match_poll",
      items: resultRow.manifest?.items ?? extraItems,
      complete: resultRow.manifest?.complete ?? true,
      jobType: resultRow.job_type ?? SyncJobType.PostFinishVerify,
      seasonId: resultRow.season_id,
      now: nowForLock,
    });
    manifestStates.set(key, reg);
    return reg;
  };

  const isRowPastDeadline = (row: ResultRowWithState): boolean =>
    nowForLock.getTime() >= row.deadline.getTime() || nowForLock.getTime() >= row.expires_at.getTime();

  let sawPartial = false;
  let sawExpired = false;
  let sawDiscarded = false;

  // R6-02：若存在已落库但尚未完成逐场分类的多备源回执，按配置优先级升序统一分类（命中即固定、未命中置 skipped）。
  let activePairs: CollectorDuePollPair[] = pairGroup.pairs;
  if (typeof ledger.recordFallbackSourceClassification === "function") {
    type PendingAttemptGroup = {
      sourceId: string;
      priority: number;
      requestId: string;
      attemptId: string;
      pairs: CollectorDuePollPair[];
    };
    const pendingByReceipt = new Map<string, PendingAttemptGroup>();
    for (const pair of activePairs) {
      if (pair.consumed) continue;
      for (const att of pair.fallback_attempts ?? []) {
        if (att.status !== "pending" || att.request_id === null || att.attempt_id === null) continue;
        const k = `${att.priority}|${att.source_id}|${att.request_id}|${att.attempt_id}`;
        let grp = pendingByReceipt.get(k);
        if (grp === undefined) {
          grp = {
            sourceId: att.source_id,
            priority: att.priority,
            requestId: att.request_id,
            attemptId: att.attempt_id,
            pairs: [],
          };
          pendingByReceipt.set(k, grp);
        }
        grp.pairs.push(pair);
      }
    }
    const orderedPending = [...pendingByReceipt.values()].sort(
      (l, r) => l.priority - r.priority || l.sourceId.localeCompare(r.sourceId) || l.requestId.localeCompare(r.requestId),
    );
    if (orderedPending.length > 0) {
      for (const grp of orderedPending) {
        await assertLeaseHeld(lease);
        const fbRow = await loadResult(grp.requestId, grp.attemptId);
        const fbEmpty = fbRow !== null && Array.isArray(fbRow.payload) && fbRow.payload.length === 0;
        const fbExpired = fbRow !== null && fbRow.state === "collected" && isRowPastDeadline(fbRow);
        if (fbExpired && fbRow !== null) {
          await ledger.expireCollectedResult(fbRow.request_id, fbRow.attempt_id, nowForLock);
          fbRow.state = "expired";
        }
        const fbUsable = fbRow !== null && (fbRow.state === "collected" || fbRow.state === "applied");
        const fbObsAt = fbRow?.observed_at ?? fallbackObservedAt;
        const fbStamped = fbUsable && fbRow !== null && !fbEmpty
          ? buildStampedFixturesFromRow(fbRow, fbObsAt, fbRow.state === "applied" ? "applied" : "collected")
          : null;
        const nextSourcesFromManifest = fbRow?.manifest?.next_fallback_sources
          ?? grp.pairs[0]?.next_fallback_sources
          ?? [];
        const expectedProvider = (() => {
          try {
            return providerForSourceId(grp.sourceId as ProviderSourceId);
          } catch {
            return undefined;
          }
        })();

        const hits: Array<DuePollGroupTarget & { observedAt?: Date | null }> = [];
        const misses: Array<DuePollGroupTarget & { skipReason?: string }> = [];
        for (const pair of grp.pairs) {
          let match = await repo.matches.findById(pair.match_id);
          if (match === null) match = await repo.matches.findById(pair.canonical_match_id);
          const target: DuePollGroupTarget = match !== null
            ? toDuePollGroupTarget(match)
            : {
                target_id: pair.canonical_match_id,
                canonical_match_id: pair.canonical_match_id,
                match_id: pair.match_id,
                league_id: pair.league_id,
                kickoff_at: pair.kickoff_at.toISOString(),
                match_basis: {
                  match_id: pair.match_id,
                  league_id: pair.league_id,
                  kickoff_at: pair.kickoff_at.toISOString(),
                },
              };
          if (match === null) {
            misses.push({ ...target, skipReason: "match_not_found" });
            continue;
          }
          if (!fbUsable || fbEmpty || fbStamped === null) {
            misses.push({ ...target, skipReason: fbUsable ? "fallback_source_miss" : "fallback_source_failed" });
            continue;
          }
          const matchedFixture = await findFixtureForMatch({
            repo: observerRepo,
            match,
            fixtures: fbStamped.stampedFixtures,
            serverNow: fbObsAt,
            ...(expectedProvider === undefined ? {} : { expectedProvider }),
          });
          if (matchedFixture !== undefined) {
            hits.push({ ...target, observedAt: fbObsAt });
          } else {
            misses.push({ ...target, skipReason: "fallback_source_miss" });
          }
        }
        await ledger.recordFallbackSourceClassification({
          pollBatchId: pairGroup.pollBatchId,
          sourceId: grp.sourceId,
          sourcePriority: grp.priority,
          requestId: grp.requestId,
          attemptId: grp.attemptId,
          nextFallbackSources: nextSourcesFromManifest,
          hits,
          misses,
          emptyPayload: fbEmpty,
          failed: !fbUsable,
          deadlineAt: fbRow?.deadline ?? grp.pairs[0]?.deadline_at ?? null,
          now: nowForLock,
        });
        resultCache.delete(`${grp.requestId}|${grp.attemptId}`);
      }
      if (typeof ledger.findDuePollPairsByBatchId === "function") {
        const refreshed = await ledger.findDuePollPairsByBatchId(pairGroup.pollBatchId);
        if (refreshed !== null) {
          activePairs = refreshed.pairs;
        }
      }
    }
  }

  const sortedPairs = [...activePairs].sort((l, r) => l.canonical_match_id.localeCompare(r.canonical_match_id));
  for (const pair of sortedPairs) {
    await assertLeaseHeld(lease);
    if (pair.consumed) continue;

    const pRow = await loadResult(pair.primary_request_id, pair.primary_attempt_id);
    const fRow = await loadResult(pair.fallback_request_id, pair.fallback_attempt_id);

    let match = await repo.matches.findById(pair.match_id);
    if (match === null) match = await repo.matches.findById(pair.canonical_match_id);

    if (match === null) {
      if (pRow !== null && pRow.state === "collected") {
        if (Array.isArray(pRow.payload) && pRow.payload.length === 0) {
          await ledger.completeEmptyCollectedResult(pRow.request_id, pRow.attempt_id, "due_match_poll", nowForLock);
        } else {
          await skipCollectedItemInTx({
            repo,
            ledger,
            requestId: pRow.request_id,
            attemptId: pRow.attempt_id,
            targetId: pair.canonical_match_id,
            canonicalMatchId: pair.canonical_match_id,
            skipReason: "match_not_found",
            now: nowForLock,
          });
        }
      }
      if (fRow !== null && fRow.state === "collected") {
        if (Array.isArray(fRow.payload) && fRow.payload.length === 0) {
          await ledger.completeEmptyCollectedResult(fRow.request_id, fRow.attempt_id, "due_match_poll", nowForLock);
        } else {
          await skipCollectedItemInTx({
            repo,
            ledger,
            requestId: fRow.request_id,
            attemptId: fRow.attempt_id,
            targetId: pair.canonical_match_id,
            canonicalMatchId: pair.canonical_match_id,
            skipReason: "match_not_found",
            now: nowForLock,
          });
        }
      }
      if (typeof ledger.markDuePollPairExpired === "function") {
        await ledger.markDuePollPairExpired(pair.poll_batch_id, pair.canonical_match_id, nowForLock);
      }
      continue;
    }

    const pairTarget = toDuePollGroupTarget(match);
    const pIsEmpty = pair.primary_status === "empty"
      || (pRow !== null && Array.isArray(pRow.payload) && pRow.payload.length === 0);

    // 校验主源合法性：严禁将备源提升为主源。
    let primaryInvalidated = false;
    if (pair.primary_request_id === null || pair.primary_status === "not_requested" || pair.primary_status === "failed" || pRow === null) {
      primaryInvalidated = true;
    } else if (pRow.state === "expired") {
      primaryInvalidated = true;
      sawExpired = true;
    } else if (pRow.state === "discarded" || pRow.state === "rejected") {
      primaryInvalidated = true;
      sawDiscarded = true;
    } else if (pRow.state === "collected" && isRowPastDeadline(pRow)) {
      await ledger.expireCollectedResult(pRow.request_id, pRow.attempt_id, nowForLock);
      pRow.state = "expired";
      primaryInvalidated = true;
      sawExpired = true;
    }

    if (primaryInvalidated) {
      await rescheduleDueMatchToNow(repo, match, nowForLock);
      if (typeof ledger.markDuePollPairExpired === "function") {
        await ledger.markDuePollPairExpired(pair.poll_batch_id, pair.canonical_match_id, nowForLock);
      }
      if (fRow !== null && fRow.state === "collected") {
        if (isRowPastDeadline(fRow)) {
          await ledger.expireCollectedResult(fRow.request_id, fRow.attempt_id, nowForLock);
          fRow.state = "expired";
        } else if (Array.isArray(fRow.payload) && fRow.payload.length === 0) {
          await ledger.completeEmptyCollectedResult(fRow.request_id, fRow.attempt_id, "due_match_poll", nowForLock);
        } else {
          await ensureManifestRegistered(fRow, [{
            target_id: pair.canonical_match_id,
            canonical_match_id: pair.canonical_match_id,
            match_basis: { ...pairTarget.match_basis, fallback: true },
          }]);
          await skipCollectedItemInTx({
            repo,
            ledger,
            requestId: fRow.request_id,
            attemptId: fRow.attempt_id,
            targetId: pair.canonical_match_id,
            canonicalMatchId: pair.canonical_match_id,
            skipReason: "primary_invalidated_no_promotion",
            now: nowForLock,
          });
        }
      }
      continue;
    }

    // 至此 pRow !== null 且主源非失效状态（collected 或 applied）
    const pObsAt = pRow!.observed_at ?? pair.observed_at ?? fallbackObservedAt;
    const pKey = `${pRow!.request_id}|${pRow!.attempt_id}`;
    const pCacheState: "collected" | "applied" = pRow!.state === "applied" ? "applied" : "collected";
    const pStamped = buildStampedFixturesFromRow(pRow!, pObsAt, pCacheState);
    if (pIsEmpty) {
      emptyReceiptKeys.add(pKey);
    } else if (pRow!.state === "collected") {
      await ensureManifestRegistered(pRow!, [{
        target_id: pair.canonical_match_id,
        canonical_match_id: pair.canonical_match_id,
        match_basis: { ...pairTarget.match_basis, fallback: false },
      }]);
    }

    const rawPrimaryObs = pIsEmpty
      ? attachObservedReceiptMeta(
          { primary_failure: "not_found" as const, provider: null, fallback_source: false },
          { receipt: pStamped.receipt, empty_payload: true },
        )
      : await derivePollObservationFromFixtures({
          repo: observerRepo,
          match,
          fixtures: pStamped.stampedFixtures,
          serverNow: pObsAt,
          fallbackSource: false,
        });
    const primaryObservation = guardExtraTimeObservation(match, rawPrimaryObs);

    let fallbackObservation: MatchPollObservation | null = null;
    if (fRow !== null) {
      const fObsAt = fRow.observed_at ?? pair.observed_at ?? fallbackObservedAt;
      const fKey = `${fRow.request_id}|${fRow.attempt_id}`;
      const fIsEmpty = pair.fallback_status === "empty"
        || (Array.isArray(fRow.payload) && fRow.payload.length === 0);
      if (fRow.state === "collected" && isRowPastDeadline(fRow)) {
        await ledger.expireCollectedResult(fRow.request_id, fRow.attempt_id, nowForLock);
        fRow.state = "expired";
      }
      if (fRow.state === "collected" || fRow.state === "applied") {
        const fCacheState: "collected" | "applied" = fRow.state === "applied" ? "applied" : "collected";
        const fStamped = buildStampedFixturesFromRow(fRow, fObsAt, fCacheState);
        if (fIsEmpty) {
          emptyReceiptKeys.add(fKey);
          if (fRow.state === "collected") {
            await ledger.completeEmptyCollectedResult(fRow.request_id, fRow.attempt_id, "due_match_poll", nowForLock);
            fRow.state = "applied";
          }
          fallbackObservation = attachObservedReceiptMeta(
            { primary_failure: "not_found" as const, fallback_source: true },
            { receipt: fStamped.receipt, empty_payload: true },
          );
        } else {
          if (fRow.state === "collected") {
            await ensureManifestRegistered(fRow, [{
              target_id: pair.canonical_match_id,
              canonical_match_id: pair.canonical_match_id,
              match_basis: { ...pairTarget.match_basis, fallback: true },
            }]);
          }
          const rawFbObs = await derivePollObservationFromFixtures({
            repo: observerRepo,
            match,
            fixtures: fStamped.stampedFixtures,
            serverNow: fObsAt,
            fallbackSource: true,
          });
          fallbackObservation = guardExtraTimeObservation(match, rawFbObs);
        }
      }
    } else if (pair.awaiting_fallback) {
      const needsFb = needsBsdFallbackForMatch(match, primaryObservation, pObsAt);
      if (needsFb !== null) {
        const effectiveDeadline = pair.deadline_at ?? pRow!.deadline ?? pRow!.expires_at;
        if (nowForLock.getTime() >= effectiveDeadline.getTime()) {
          if (pRow!.state === "collected") {
            await ledger.expireCollectedResult(pRow!.request_id, pRow!.attempt_id, nowForLock);
            pRow!.state = "expired";
          }
          await rescheduleDueMatchToNow(repo, match, nowForLock);
          if (typeof ledger.markDuePollPairExpired === "function") {
            await ledger.markDuePollPairExpired(pair.poll_batch_id, pair.canonical_match_id, nowForLock);
          }
          sawExpired = true;
          continue;
        }
        if (observeFallback === undefined) {
          sawPartial = true;
          continue;
        }
        const hasSourceAwareReplayFallback = typeof observeFallback.observeFromSource === "function";
        if (hasSourceAwareReplayFallback) {
          const configuredSources = observeFallback.listFallbackSources?.(match.league_id) ?? [];
          const triedSourceIds = new Set((pair.fallback_attempts ?? []).map((a) => a.source_id));
          const candidateSources: ProviderSourceId[] = (
            pair.next_fallback_sources !== undefined && pair.next_fallback_sources.length > 0
              ? (pair.next_fallback_sources as ProviderSourceId[])
              : [...configuredSources]
          ).filter((src) => !triedSourceIds.has(src));

          let foundFallback: MatchPollObservation | null = null;
          let anyReplayFbError = false;
          for (let i = 0; i < candidateSources.length; i += 1) {
            const sourceId = candidateSources[i]!;
            const nextSources = candidateSources.slice(i + 1);
            const priorityIdx = configuredSources.indexOf(sourceId);
            const sourcePriority = priorityIdx >= 0
              ? priorityIdx
              : ((pair.fallback_attempts ?? []).reduce((max, a) => Math.max(max, a.priority), -1) + 1 + i);
            try {
              const res = await runWithCollectorContext(
                {
                  consumer: "due_match_poll",
                  jobType: SyncJobType.PostFinishVerify,
                  seasonId: match.season_id,
                  businessLockKey: lease.lock_key,
                  producerLeaseOwner: lease.owner_id,
                  producerLeaseGeneration: lease.lease_generation,
                  duePollBatchId: pair.poll_batch_id,
                  duePollRole: "fallback",
                  duePollTargets: [pairTarget],
                  duePollAwaitFallback: nextSources.length > 0,
                  duePollFallbackSourceId: sourceId,
                  duePollFallbackSourcePriority: sourcePriority,
                  duePollNextFallbackSources: nextSources,
                  duePollDeadlineAt: effectiveDeadline.toISOString(),
                },
                () => observeFallback.observeFromSource!(sourceId, match),
              );
              await assertLeaseHeld(lease);
              if (typeof ledger.recordFallbackSourceClassification === "function") {
                await ledger.recordFallbackSourceClassification({
                  pollBatchId: pair.poll_batch_id,
                  sourceId,
                  sourcePriority,
                  requestId: res.receipt?.request_id ?? null,
                  attemptId: res.receipt?.attempt_id ?? null,
                  nextFallbackSources: nextSources,
                  hits: res.hit && res.observation !== null
                    ? [{ ...pairTarget, observedAt: res.receipt !== undefined ? receiptObservedAtOrNow(res.receipt, nowForLock) : nowForLock }]
                    : [],
                  misses: res.hit && res.observation !== null
                    ? []
                    : [{ ...pairTarget, skipReason: "fallback_source_miss" }],
                  emptyPayload: res.emptyPayload,
                  failed: false,
                  deadlineAt: effectiveDeadline,
                  now: nowForLock,
                });
              }
              if (res.hit && res.observation !== null) {
                foundFallback = guardExtraTimeObservation(match, res.observation);
                const rfMeta = readObservedReceiptMeta(foundFallback);
                if (rfMeta.receipt !== undefined && rfMeta.empty_payload !== true) {
                  const rfKey = `${rfMeta.receipt.request_id}|${rfMeta.receipt.attempt_id}`;
                  const rfReg = await ledger.registerConsumptionManifest({
                    requestId: rfMeta.receipt.request_id,
                    attemptId: rfMeta.receipt.attempt_id,
                    consumer: "due_match_poll",
                    items: [{
                      target_id: pair.canonical_match_id,
                      canonical_match_id: pair.canonical_match_id,
                      match_basis: { ...pairTarget.match_basis, fallback: true },
                    }],
                    complete: true,
                    jobType: SyncJobType.PostFinishVerify,
                    seasonId: match.season_id,
                    now: nowForLock,
                  });
                  manifestStates.set(rfKey, rfReg);
                }
                break;
              }
            } catch (error) {
              if (isLeaseLostError(error)) throw error;
              anyReplayFbError = true;
              if (typeof ledger.recordFallbackSourceClassification === "function") {
                await ledger.recordFallbackSourceClassification({
                  pollBatchId: pair.poll_batch_id,
                  sourceId,
                  sourcePriority,
                  requestId: null,
                  attemptId: null,
                  nextFallbackSources: nextSources,
                  hits: [],
                  misses: [{ ...pairTarget, skipReason: "fallback_source_failed" }],
                  emptyPayload: false,
                  failed: true,
                  deadlineAt: effectiveDeadline,
                  now: nowForLock,
                });
              }
            }
          }
          if (foundFallback !== null) {
            fallbackObservation = foundFallback;
          } else if (!anyReplayFbError) {
            fallbackObservation = { primary_failure: "not_found", fallback_source: true };
          }
        } else {
          let resumedFallback: MatchPollObservation | null = null;
          try {
            const rawFb = await runWithCollectorContext(
              {
                consumer: "due_match_poll",
                jobType: SyncJobType.PostFinishVerify,
                seasonId: match.season_id,
                businessLockKey: lease.lock_key,
                producerLeaseOwner: lease.owner_id,
                producerLeaseGeneration: lease.lease_generation,
                duePollBatchId: pair.poll_batch_id,
                duePollRole: "fallback",
                duePollTargets: [pairTarget],
                duePollAwaitFallback: false,
                duePollDeadlineAt: effectiveDeadline.toISOString(),
              },
              () => observeFallback(match),
            );
            resumedFallback = guardExtraTimeObservation(match, rawFb);
            await assertLeaseHeld(lease);
          } catch (error) {
            if (isLeaseLostError(error)) throw error;
            sawPartial = true;
            continue;
          }
          if (resumedFallback === null) {
            sawPartial = true;
            continue;
          }
          fallbackObservation = resumedFallback;
          const rfMeta = readObservedReceiptMeta(resumedFallback);
          if (rfMeta.receipt !== undefined) {
            const rfKey = `${rfMeta.receipt.request_id}|${rfMeta.receipt.attempt_id}`;
            if (rfMeta.empty_payload === true) {
              emptyReceiptKeys.add(rfKey);
              await ledger.completeEmptyCollectedResult(rfMeta.receipt.request_id, rfMeta.receipt.attempt_id, "due_match_poll", nowForLock);
            } else {
              const rfReg = await ledger.registerConsumptionManifest({
                requestId: rfMeta.receipt.request_id,
                attemptId: rfMeta.receipt.attempt_id,
                consumer: "due_match_poll",
                items: [{
                  target_id: pair.canonical_match_id,
                  canonical_match_id: pair.canonical_match_id,
                  match_basis: { ...pairTarget.match_basis, fallback: true },
                }],
                complete: true,
                jobType: SyncJobType.PostFinishVerify,
                seasonId: match.season_id,
                now: nowForLock,
              });
              manifestStates.set(rfKey, rfReg);
            }
          }
        }
      }
    }

    const applied = await consumeDueMatchEntry({
      deps: { repo, serverNow: pObsAt, ...(log === undefined ? {} : { log }) },
      match,
      observation: primaryObservation,
      fallbackObservation,
      freeze,
      ...(pollHooks === undefined ? {} : { pollHooks }),
      ledger,
      hasFullLedger: true,
      manifestStates,
      emptyReceiptKeys,
      seenTargetsByReceipt,
      pollBatchId: pair.poll_batch_id,
      commitNow: nowForLock,
    });

    if (pIsEmpty && pRow!.state === "collected") {
      await ledger.completeEmptyCollectedResult(pRow!.request_id, pRow!.attempt_id, "due_match_poll", nowForLock);
      pRow!.state = "applied";
      if (applied === null && typeof ledger.markDuePollPairExpired === "function") {
        await ledger.markDuePollPairExpired(pair.poll_batch_id, pair.canonical_match_id, nowForLock);
      }
    }

    if (applied !== null) {
      const storedAfter = await repo.matches.findById(match.match_id);
      const snapshot = storedAfter?.finish_first_snapshot ?? match.finish_first_snapshot;
      const frozenByProvider =
        applied.change.finish_confirmation === "ready_to_freeze" &&
        applied.change.frozen !== false &&
        snapshot != null;
      if (frozenByProvider && !applied.resolvedAnomalyInTx) {
        await assertLeaseHeld(lease);
        await resolvePendingResultAnomaly(repo, match.match_id, pObsAt);
      }
    }
  }

  // 验证关联的 freshRow 最终状态（仅在仍有未关闭项且已存在 manifest 时触发终态化 check）。
  const freshAfter = typeof ledger.getCollectedResultWithState === "function"
    ? await ledger.getCollectedResultWithState(freshRow.request_id, freshRow.attempt_id, nowForLock)
    : null;
  if (freshAfter !== null && freshAfter.state === "collected" && Array.isArray(freshAfter.payload) && freshAfter.payload.length === 0 && !sawPartial) {
    await ledger.completeEmptyCollectedResult(freshRow.request_id, freshRow.attempt_id, "due_match_poll", nowForLock);
  }
  const latest = typeof ledger.getCollectedResultWithState === "function"
    ? await ledger.getCollectedResultWithState(freshRow.request_id, freshRow.attempt_id, nowForLock)
    : freshAfter;
  if (latest?.state === "applied") return { status: "applied" };
  if (latest?.state === "expired" || sawExpired) return { status: "expired" };
  if (latest?.state === "discarded" || sawDiscarded) return { status: "discarded" };
  if (sawPartial) return { status: "partial" };
  return { status: "applied" };
}

function emptyRecheckCounts(): DueMatchPollRecheckCounts {
  return { checked: 0, passed: 0, changed: 0, errors: [] };
}

/**
 * tick 内处理顺序：直播 / 开球加密窗口场次优先于 oneHourRecheck，
 * 其余场次保持原有顺序。这样触发 45s deadline 时，复查任务不会挤占
 * 直播/开球窗口场次导致队尾饥饿。
 */
function orderMatchesForTick(matches: readonly Match[], now: Date): Match[] {
  return [...matches].sort(
    (left, right) => tickPriority(left, now) - tickPriority(right, now),
  );
}

function tickPriority(match: Match, now: Date): number {
  if (!isManualControlActive(match) && !isOneHourRecheckDue(match, now)) {
    if (match.match_status === MatchStatus.Live) return 0;
    if (isKickoffTightWindow(match.kickoff_at, now)) return 0;
  }
  return 1;
}

/**
 * 按 recheck_at 升序挑选本轮要复查的场次，并只保留前 MAX_RECHECK_DAYS_PER_TICK 个比赛日。
 * 同一天跨联赛共享窗口缓存，因此按“天”限流而不是按“场”。
 */
function selectRecheckMatchesForTick(
  matches: readonly Match[],
  deps: DueMatchPollRunDepsCompatible,
): Set<string> {
  if (deps.oneHourRecheck === undefined) return new Set();
  const candidates = matches
    .filter((match) => !isManualControlActive(match) && isOneHourRecheckDue(match, deps.serverNow))
    .sort((left, right) =>
      (left.recheck_at?.getTime() ?? Number.MAX_SAFE_INTEGER) -
      (right.recheck_at?.getTime() ?? Number.MAX_SAFE_INTEGER));
  const days = new Set<string>();
  const allowed = new Set<string>();
  for (const match of candidates) {
    const day = match.kickoff_at.toISOString().slice(0, 10);
    if (!days.has(day) && days.size >= MAX_RECHECK_DAYS_PER_TICK) continue;
    days.add(day);
    allowed.add(match.match_id);
  }
  return allowed;
}

async function persistBsdExtraTimePendingInTx(
  repo: { anomalies?: AnomalyRepository; transactionQuery?: () => unknown },
  match: Match,
  observed: MatchPollObservation | null,
  serverNow: Date,
  log?: (entry: Record<string, unknown>) => void,
): Promise<void> {
  if (observed === null || observed.provider !== "bsd") return;
  if (repo.anomalies === undefined) return;
  const aetPen = [observed.status_code, observed.live_phase].some(
    (value) => typeof value === "string" && /^(AET|PENS|PEN|PEN_FT|PENALTIES)$/i.test(value),
  );
  if (!aetPen) return;
  if (
    typeof observed.regular_home_score === "number" &&
    typeof observed.regular_away_score === "number"
  ) {
    return;
  }
  try {
    await persistAnomalyInTransaction(
      { anomalies: repo.anomalies },
      match.match_id,
      AnomalyType.ProviderResultPending,
      { open: true, blocking: false },
      {
        reason: "bsd_extra_time_score_not_regular",
        provider: "bsd",
        raw_status: observed.status_code ?? null,
        regular_score: null,
      },
      serverNow,
    );
  } catch (error) {
    log?.({
      event: "bsd_extra_time_pending_persist_failed",
      match_id: match.match_id,
      message: error instanceof Error ? error.message : String(error),
    });
    if (insideCollectedTransaction() || repositoryTransactionQuery(repo as UnitOfWork) !== null) {
      throw error;
    }
  }
}

function guardExtraTimeObservation(
  match: Match,
  observed: MatchPollObservation | null,
): MatchPollObservation | null {
  if (observed?.provider !== "sportapi" && observed?.provider !== "bsd") return observed;
  const aetPen = [observed.status_code, observed.live_phase].some(
    (value) => typeof value === "string" && /^(AET|PENS|PEN|PEN_FT|PENALTIES)$/i.test(value),
  );
  if (!aetPen) return observed;
  const preserveMeta = (next: MatchPollObservation): MatchPollObservation => {
    const meta = readObservedReceiptMeta(observed);
    return meta.receipt !== undefined || meta.empty_payload !== undefined
      ? attachObservedReceiptMeta(next, meta)
      : next;
  };
  if (
    observed.provider === "bsd" &&
    typeof observed.regular_home_score === "number" &&
    typeof observed.regular_away_score === "number"
  ) {
    // BSD adapter 已把 120′ 总分换算为 90′ 常规比分，可直接采用。
    return observed;
  }
  if (typeof match.regular_home_score === "number" && typeof match.regular_away_score === "number") {
    return preserveMeta({
      ...observed,
      regular_home_score: match.regular_home_score,
      regular_away_score: match.regular_away_score,
    });
  }
  return preserveMeta({
    ...observed,
    regular_home_score: null,
    regular_away_score: null,
    primary_failure: "missing_score",
  });
}

function emptySecondConfirmCounts(): DueMatchPollSecondConfirmCounts {
  return { checked: 0, errors: [] };
}

function recheckRunDeps(
  deps: DueMatchPollRunDepsCompatible,
  assertHeld: () => Promise<void>,
): OneHourRecheckRunDeps {
  const recheck = deps.oneHourRecheck;
  if (recheck === undefined) {
    throw new Error("oneHourRecheck is required");
  }
  return {
    repo: recheck.repo,
    observe: recheck.observe,
    serverNow: deps.serverNow,
    assertHeld,
    ...(recheck.newReviewId === undefined ? {} : { newReviewId: recheck.newReviewId }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  };
}

function isLeaseLostError(error: unknown): boolean {
  return typeof error === "object" && error !== null && leaseFailures.has(error);
}

const leaseFailures = new WeakSet<object>();

function isSuccessfulBsdConfirmation(observed: MatchPollObservation | null): boolean {
  if (observed === null) return false;
  if (observed.budget_retry_at != null) return false;
  if (
    observed.primary_failure === "http_error" ||
    observed.primary_failure === "rate_limited" ||
    observed.primary_failure === "not_found"
  ) {
    return false;
  }
  return true;
}

function buildTrustedRegularScore(
  match: Match,
  observed: MatchPollObservation,
): { home: number; away: number; source: string } | null {
  if (
    typeof observed.regular_home_score === "number" &&
    Number.isInteger(observed.regular_home_score) &&
    typeof observed.regular_away_score === "number" &&
    Number.isInteger(observed.regular_away_score)
  ) {
    return {
      home: observed.regular_home_score,
      away: observed.regular_away_score,
      source: observed.provider ?? "bsd",
    };
  }
  if (
    typeof match.regular_home_score === "number" &&
    Number.isInteger(match.regular_home_score) &&
    typeof match.regular_away_score === "number" &&
    Number.isInteger(match.regular_away_score)
  ) {
    return {
      home: match.regular_home_score,
      away: match.regular_away_score,
      source: match.result_provider ?? "persisted_regular",
    };
  }
  return null;
}

function toOptionalScoreSegment(
  home: number | null | undefined,
  away: number | null | undefined,
  source: string,
): { home: number; away: number; source: string } | null {
  if (typeof home !== "number" || !Number.isInteger(home)) return null;
  if (typeof away !== "number" || !Number.isInteger(away)) return null;
  return { home, away, source };
}

async function persistBsdCupPatch(
  repo: DueMatchPollRunDeps["repo"],
  match: Match,
  patch: Partial<Match>,
): Promise<void> {
  if (typeof repo.matches.patchFields === "function") {
    await repo.matches.patchFields(match.match_id, patch);
    return;
  }
  await repo.matches.update({ ...match, ...patch });
}

async function applyBsdCupThreeMinuteRuleStep(input: {
  deps: Pick<DueMatchPollRunDepsCompatible, "repo" | "serverNow" | "log">;
  config: BsdCupThreeMinuteRuleConfig;
  match: Match;
  observation: MatchPollObservation;
}): Promise<void> {
  const { deps, config, match, observation } = input;
  const existingState: BsdCupStallState | null = match.bsd_cup_stall_state ?? null;
  const provider = observation.provider ?? "bsd";
  const trustedRegular = buildTrustedRegularScore(match, observation);
  const extraScore = toOptionalScoreSegment(observation.extra_home_score, observation.extra_away_score, provider);
  const penaltyScore = toOptionalScoreSegment(observation.penalty_home_score, observation.penalty_away_score, provider);

  if (existingState?.triggered_at != null && isSuccessfulBsdConfirmation(observation)) {
    const late = reconcileBsdCupLateData(
      existingState,
      {
        trusted_regular_score: trustedRegular,
        extra_score: extraScore,
        penalty_score: penaltyScore,
      },
      deps.serverNow,
    );
    await persistBsdCupPatch(deps.repo, match, {
      bsd_cup_stall_state: late.nextState,
      next_poll_at: late.nextRecheckAt,
    });
    deps.log?.({
      event: "bsd_cup_three_minute_rule_late_data",
      match_id: match.match_id,
      league_id: match.league_id,
      kind: late.kind,
      filled_fields: late.filledFields,
      next_recheck_at: late.nextRecheckAt.toISOString(),
    });
    return;
  }

  const rawStatus = (observation.status_code ?? "").trim().toUpperCase();
  const isExplicitValidFt =
    rawStatus === "FT" &&
    trustedRegular !== null &&
    observation.score_diagnostic_reason == null;
  const stageKind = observation.bsd_stage_kind ?? classifyBsdStage({
    status: observation.status_code ?? null,
    period: observation.live_phase ?? null,
    current_minute: observation.display_minute ?? null,
    injury_time: observation.stoppage_time ?? null,
    has_extra_time_score: extraScore !== null,
    has_penalty_shootout: penaltyScore !== null,
  });
  const missingSubsequentPhaseData =
    observation.score_diagnostic_reason === "missing_extra_time" ||
    observation.primary_failure === "missing_score";

  const decision = evaluateBsdCupThreeMinuteRule(
    config,
    existingState,
    {
      provider,
      league_id: match.league_id,
      match_status: match.match_status,
      settlement_status: match.settlement_status,
      manual_control_active: isManualControlActive(match),
      is_successful_confirmation: isSuccessfulBsdConfirmation(observation),
      is_explicit_valid_ft: isExplicitValidFt,
      stage_kind: stageKind,
      display_minute: observation.display_minute ?? null,
      stoppage_time: observation.stoppage_time ?? null,
      trusted_regular_score: trustedRegular,
      extra_score: extraScore,
      penalty_score: penaltyScore,
      score_diagnostic_reason: observation.score_diagnostic_reason ?? null,
      missing_subsequent_phase_data: missingSubsequentPhaseData,
    },
    deps.serverNow,
  );

  if (decision.action === "none") return;

  if (decision.action === "review_contradiction") {
    deps.log?.({
      level: "warn",
      event: "bsd_cup_three_minute_rule_contradiction",
      match_id: match.match_id,
      league_id: match.league_id,
      reason: decision.reason,
    });
    return;
  }

  if (decision.action === "track_progress" || decision.action === "waiting") {
    await persistBsdCupPatch(deps.repo, match, { bsd_cup_stall_state: decision.nextState });
    return;
  }

  if (decision.action === "shadow_trigger") {
    await persistBsdCupPatch(deps.repo, match, { bsd_cup_stall_state: decision.nextState });
    deps.log?.({
      event: "bsd_cup_three_minute_rule_shadow",
      match_id: match.match_id,
      league_id: match.league_id,
      elapsed_ms: decision.elapsedMs,
      has_trusted_regular_score: decision.hasTrustedRegularScore,
      display_label: decision.displayLabel,
      annotation: decision.annotation,
    });
    return;
  }

  await persistBsdCupPatch(deps.repo, match, {
    bsd_cup_stall_state: decision.nextState,
    match_status: MatchStatus.Finished,
    next_poll_at: decision.nextRecheckAt,
    ...(decision.action === "finish_with_regular_score"
      ? {
          regular_home_score: decision.regularScore.home,
          regular_away_score: decision.regularScore.away,
        }
      : {}),
    ...(decision.extraScore !== null
      ? {
          extra_home_score: decision.extraScore.home,
          extra_away_score: decision.extraScore.away,
        }
      : {}),
    ...(decision.penaltyScore !== null
      ? {
          penalty_home_score: decision.penaltyScore.home,
          penalty_away_score: decision.penaltyScore.away,
        }
      : {}),
  });
  deps.log?.({
    event: "bsd_cup_three_minute_rule_triggered",
    match_id: match.match_id,
    league_id: match.league_id,
    action: decision.action,
    elapsed_ms: decision.elapsedMs,
    display_label: decision.displayLabel,
    annotation: decision.annotation,
    next_recheck_at: decision.nextRecheckAt.toISOString(),
  });
}

async function assertLeaseHeld(lease: { assertHeld(): Promise<void> }): Promise<void> {
  try {
    await lease.assertHeld();
  } catch (error) {
    if (typeof error === "object" && error !== null) leaseFailures.add(error);
    throw error;
  }
}

async function resolvePendingResultAnomaly(
  repo: DueMatchPollRunDeps["repo"],
  matchId: string,
  serverNow: Date,
): Promise<void> {
  const decision = {
    open: false,
    blocking: false,
    resolve: { resolution: "provider_result_adopted", resolvedAt: serverNow },
  };
  if (repo.withTransaction !== undefined) {
    await repo.withTransaction(async (tx) => {
      if (tx.anomalies === undefined) return;
      await persistAnomalyInTransaction(
        tx,
        matchId,
        AnomalyType.ProviderResultPending,
        decision,
        {},
        serverNow,
      );
    });
    return;
  }
  if (repo.anomalies !== undefined) {
    await persistAnomalyInTransaction(
      { anomalies: repo.anomalies },
      matchId,
      AnomalyType.ProviderResultPending,
      decision,
      {},
      serverNow,
    );
  }
}

function scheduleWasWritten(change: MatchPollScheduleChange, match: Match): boolean {
  return (
    "next_poll_at" in change
    || "halftime_first_seen_at" in change
    || "finish_first_seen_at" in change
    || "finish_first_snapshot" in change
    || (change.finish_confirmation === "ready_to_freeze" && change.frozen !== false && match.finish_first_snapshot != null)
  );
}
