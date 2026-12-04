import { AnomalyType } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import type { Match } from "../domain/types.js";
import type {
  AnomalyRepository,
  AppRepository,
  JobLockRepository,
  ResultReviewRepository,
} from "../infrastructure/repositories.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { acquireDueMatchPollLease, runDueMatchPoll } from "./due-match-poll.js";
import { applyMatchPollSchedule, type MatchPollFreeze } from "./match-poll-apply.js";
import { isManualControlActive } from "./manual-match-control.js";
import type { MatchPollObservation, MatchPollScheduleChange } from "./match-poll-scheduler.js";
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
}

type DueMatchPollRunDepsCompatible = Omit<DueMatchPollRunDeps, "freeze"> & {
  freeze?: MatchPollFreeze;
};

/** 每轮最多处理的复查比赛日数量（同一天跨联赛共享一次窗口请求）。 */
export const MAX_RECHECK_DAYS_PER_TICK = 3;

export function pollDueMatches(deps: DueMatchPollRunDeps): Promise<{
  bucket: "ran" | "skipped" | "unavailable";
  due: number;
  polled: number;
  updated: number;
  frozen: number;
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
        errors: [],
        recheck: emptyRecheckCounts(),
        second_confirm: emptySecondConfirmCounts(),
      };
    }

    let polled = 0;
    let updated = 0;
    let frozen = 0;
    const errors: unknown[] = [];
    const recheck = emptyRecheckCounts();
    const secondConfirmCounts = emptySecondConfirmCounts();
    const matches: Match[] = [];
    for (const matchId of result.match_ids) {
      const match = await deps.repo.matches.findById(matchId);
      if (match !== null) matches.push(match);
    }
    const allowedRecheckIds = selectRecheckMatchesForTick(matches, deps);
    for (const match of matches) {
      await lease.assertHeld();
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
        observation = guardSportApiObservation(match, await deps.observe(match));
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
        );
        let effectiveObservation = observation;
        if (change.needs_bsd_fallback !== undefined && deps.observeFallback !== undefined) {
          let fallbackObservation: MatchPollObservation | null;
          try {
            fallbackObservation = guardSportApiObservation(match, await deps.observeFallback(match));
          } catch (error) {
            errors.push(error);
            continue;
          }
          await assertLeaseHeld(lease);
          if (fallbackObservation !== null) {
            const fallbackChange = await applyMatchPollSchedule(
              applyRepo,
              match,
              fallbackObservation,
              deps.serverNow,
              freeze,
            );
            if (fallbackChange.needs_bsd_fallback === undefined) {
              change = fallbackChange;
              effectiveObservation = fallbackObservation;
            }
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

function guardSportApiObservation(
  match: Match,
  observed: MatchPollObservation | null,
): MatchPollObservation | null {
  if (observed?.provider !== "sportapi") return observed;
  const aetPen = [observed.status_code, observed.live_phase].some(
    (value) => typeof value === "string" && /^(AET|PENS|PEN|PEN_FT)$/i.test(value),
  );
  if (!aetPen) return observed;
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
