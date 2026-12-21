import { AnomalyType, MatchStatus } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import type { Match } from "../domain/types.js";
import type {
  AnomalyRepository,
  AppRepository,
  JobLockRepository,
  ResultReviewRepository,
} from "../infrastructure/repositories.js";
import { isSpAetPenFallbackAllowed, readAfFallbackWatch } from "./af-piggyback-sweep.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { acquireDueMatchPollLease, runDueMatchPoll } from "./due-match-poll.js";
import { applyMatchPollSchedule, type MatchPollFreeze } from "./match-poll-apply.js";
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
    };
    jobLocks?: JobLockRepository;
    anomalies?: AnomalyRepository;
    withTransaction?: AppRepository["withTransaction"];
  };
  observe(match: Match): Promise<MatchPollObservation | null>;
  observeFallback?: ((match: Match) => Promise<MatchPollObservation | null>) | undefined;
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
  /** 可选：af 兜底启用与配额状态，用于决定是否放行 sp 的 AET/PEN 补录结果。 */
  afFallback?: {
    enabled?: boolean;
    isQuotaExhausted?: (serverNow: Date) => boolean;
  };
  /** tick 级时间预算（毫秒），默认 45s；超时后剩余比赛顺延到下一 tick。 */
  tickBudgetMs?: number;
  /** 可注入时钟（epoch ms），用于测试 deadline 行为；默认 Date.now。 */
  clockMs?: () => number;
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
    for (const match of orderedMatches) {
      await lease.assertHeld();
      if (clockMs() >= deadlineMs) {
        // tick 预算用尽：不写任何字段，比赛保持 due 状态，下一个 tick 重新进入候选。
        deferred += 1;
        deps.log?.({
          event: "due_match_poll_deferred_by_deadline",
          match_id: match.match_id,
          deadline_ms: deadlineMs,
        });
        continue;
      }
      const recheckDue =
        !isManualControlActive(match) &&
        deps.oneHourRecheck !== undefined &&
        isOneHourRecheckDue(match, deps.serverNow);
      if (recheckDue) {
        // 本轮比赛日配额已满：不写任何字段，下一分钟重新进入候选。
        if (!allowedRecheckIds.has(match.match_id)) continue;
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
        continue;
      }
      polled += 1;
      let observation: MatchPollObservation | null;
      try {
        const watch = await readAfFallbackWatch(deps.repo, match.match_id);
        const allowSpAetPenFallback = isSpAetPenFallbackAllowed({
          match,
          serverNow: deps.serverNow,
          watch,
          afEnabled: deps.afFallback?.enabled,
          afQuotaExhausted: deps.afFallback?.isQuotaExhausted?.(deps.serverNow),
        });
        observation = guardExtraTimeObservation(match, await deps.observe(match), { allowSpAetPenFallback });
        await persistBsdExtraTimePending(deps, match, observation);
      } catch (error) {
        errors.push(error);
        continue;
      }
      await lease.assertHeld();
      try {
        const applyRepo = {
          matches: {
            update: deps.repo.matches.update,
            ...(deps.repo.matches.patchFields === undefined
              ? {}
              : { patchFields: deps.repo.matches.patchFields }),
          },
        };
        let change = await applyMatchPollSchedule(
          applyRepo,
          match,
          observation,
          deps.serverNow,
          freeze,
          deps.log,
        );
        let effectiveObservation = observation;
        if (change.needs_bsd_fallback !== undefined) {
          const manualControlActive = isManualControlActive(match);
          let fallbackObservation: MatchPollObservation | null = null;
          if (deps.observeFallback !== undefined) {
            try {
              const fallbackWatch = await readAfFallbackWatch(deps.repo, match.match_id);
              const allowSpAetPenFallback = isSpAetPenFallbackAllowed({
                match,
                serverNow: deps.serverNow,
                watch: fallbackWatch,
                afEnabled: deps.afFallback?.enabled,
                afQuotaExhausted: deps.afFallback?.isQuotaExhausted?.(deps.serverNow),
              });
              fallbackObservation = guardExtraTimeObservation(
                match,
                await deps.observeFallback(match),
                { allowSpAetPenFallback },
              );
              await persistBsdExtraTimePending(deps, match, fallbackObservation);
            } catch (error) {
              // 手动模式不中断：稍后按备源失败兜底推进调度，避免每分钟死循环。
              errors.push(error);
              if (!manualControlActive) continue;
            }
            await assertLeaseHeld(lease);
          }
          if (fallbackObservation !== null) {
            const fallbackChange = await applyMatchPollSchedule(
              applyRepo,
              match,
              fallbackObservation,
              deps.serverNow,
              freeze,
              deps.log,
            );
            if (fallbackChange.needs_bsd_fallback === undefined) {
              change = fallbackChange;
              effectiveObservation = fallbackObservation;
            }
          } else if (isManualControlActive(match)) {
            // 手动模式下备源不可用或返回 null：显式补一条兜底失败观测，
            // 确保推进 next_poll_at 与退避计数，避免每分钟重复 due。
            const effectiveFallback: MatchPollObservation = {
              primary_failure: change.needs_bsd_fallback,
              fallback_source: true,
            };
            change = await applyMatchPollSchedule(
              applyRepo,
              match,
              effectiveFallback,
              deps.serverNow,
              freeze,
              deps.log,
            );
          }
        }
        const frozenByProvider =
          change.finish_confirmation === "ready_to_freeze" &&
          change.frozen !== false &&
          match.finish_first_snapshot != null;
        if (frozenByProvider) {
          frozen += 1;
          await assertLeaseHeld(lease);
          await resolvePendingResultAnomaly(deps.repo, match.match_id, deps.serverNow);
        }
        const secondConfirm = deps.secondConfirm;
        const snapshot = match.finish_first_snapshot;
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
      } catch (error) {
        if (isLeaseLostError(error)) throw error;
        errors.push(error);
      }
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

async function persistBsdExtraTimePending(
  deps: DueMatchPollRunDepsCompatible,
  match: Match,
  observed: MatchPollObservation | null,
): Promise<void> {
  if (observed === null || observed.provider !== "bsd") return;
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
    if (deps.repo.withTransaction === undefined) return;
    await deps.repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderResultPending,
        { open: true, blocking: false },
        {
          reason: "bsd_extra_time_score_not_regular",
          provider: "bsd",
          raw_status: observed.status_code ?? null,
          regular_score: null,
        },
        deps.serverNow,
      );
    });
  } catch (error) {
    deps.log?.({
      event: "bsd_extra_time_pending_persist_failed",
      match_id: match.match_id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function guardExtraTimeObservation(
  match: Match,
  observed: MatchPollObservation | null,
  options: { allowSpAetPenFallback?: boolean } = {},
): MatchPollObservation | null {
  if (observed?.provider !== "sportapi" && observed?.provider !== "bsd") return observed;
  const aetPen = [observed.status_code, observed.live_phase].some(
    (value) => typeof value === "string" && /^(AET|PENS|PEN|PEN_FT|PENALTIES)$/i.test(value),
  );
  if (!aetPen) return observed;
  if (
    observed.provider === "bsd" &&
    typeof observed.regular_home_score === "number" &&
    typeof observed.regular_away_score === "number"
  ) {
    // BSD adapter 已把 120′ 总分换算为 90′ 常规比分，可直接采用。
    return observed;
  }
  if (
    observed.provider === "sportapi" &&
    options.allowSpAetPenFallback === true &&
    typeof observed.regular_home_score === "number" &&
    typeof observed.regular_away_score === "number"
  ) {
    // 超 3 天窗口、af 未启用/配额耗尽、或 af 2 次主动未命中时放行 sp 补录比分供冻结与结算。
    return observed;
  }
  if (typeof match.regular_home_score === "number" && typeof match.regular_away_score === "number") {
    return {
      ...observed,
      regular_home_score: match.regular_home_score,
      regular_away_score: match.regular_away_score,
    };
  }
  return {
    ...observed,
    regular_home_score: null,
    regular_away_score: null,
    primary_failure: "missing_score",
  };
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
