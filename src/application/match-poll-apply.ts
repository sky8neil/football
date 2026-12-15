import { MatchStatus, ResultSource } from "../domain/enums.js";
import { decidePredictionClosedAt } from "../domain/prediction-deadline.js";
import type { Match, MatchProviderLastObserved } from "../domain/types.js";
import {
  computeNextPollAt,
  isExtraOrPenaltyLivePhase,
  isLivePollObservation,
  type MatchPollObservation,
  type MatchPollScheduleChange,
} from "./match-poll-scheduler.js";
import { advanceLiveState, derivePeriodStartedAt, isLiveKickoffAllowed, shouldReplacePeriodStartedAt } from "./live-minute.js";
import { isManualControlActive } from "./manual-match-control.js";
import { planActualStartFields, type ActualStartOps, type ActualStartPredictionRef } from "./actual-start-gate.js";

const FINISH_RECHECK_MS = 60 * 60_000;
const MANUAL_OBSERVATION_POLL_MS = 3 * 60_000;
const MINUTE_MS = 60_000;
/** 自动模式下上游开球时间偏差达到该阈值才视为改期/推迟。 */
const AUTO_KICKOFF_SYNC_THRESHOLD_MS = 5 * MINUTE_MS;

/** 手动模式阶梯退避：前 3 次维持 3 分钟，之后 10/15/20/25/30 分钟封顶。 */
export function computeManualObservationPollDelayMs(consecutiveUnchanged: number): number {
  if (consecutiveUnchanged <= 3) return MANUAL_OBSERVATION_POLL_MS;
  const minutes = Math.min(30, 10 + (consecutiveUnchanged - 4) * 5);
  return minutes * MINUTE_MS;
}

interface ManualObservationComparable {
  provider: string | null;
  match_status: string | null;
  raw_status: string | null;
  kickoff_at: string | null;
  live_phase: string | null;
  display_minute: number | null;
  regular_home_score: number | null;
  regular_away_score: number | null;
}

function comparableFromSnapshot(snapshot: MatchProviderLastObserved): ManualObservationComparable {
  return {
    provider: snapshot.provider,
    match_status: snapshot.match_status ?? null,
    raw_status: snapshot.raw_status ?? null,
    kickoff_at: snapshot.kickoff_at instanceof Date ? snapshot.kickoff_at.toISOString() : null,
    live_phase: snapshot.live_phase ?? null,
    display_minute: snapshot.display_minute ?? null,
    regular_home_score: snapshot.regular_home_score ?? null,
    regular_away_score: snapshot.regular_away_score ?? null,
  };
}

function comparableFromObservation(
  observed: MatchPollObservation,
  providerFallback: string | null,
): ManualObservationComparable {
  return {
    provider: observed.provider ?? providerFallback ?? null,
    match_status: observed.match_status ?? null,
    raw_status: observed.status_code ?? null,
    kickoff_at: observed.kickoff_at instanceof Date ? observed.kickoff_at.toISOString() : null,
    live_phase: observed.live_phase ?? null,
    display_minute: observed.display_minute ?? null,
    regular_home_score: observed.regular_home_score ?? null,
    regular_away_score: observed.regular_away_score ?? null,
  };
}

/** 手动模式判定上游观测是否发生变化；任一项不同即视为有变化。 */
export function hasManualObservationChanged(
  prev: MatchProviderLastObserved | null | undefined,
  next: MatchPollObservation | null,
): boolean {
  if (next === null || prev == null) return true;
  const before = comparableFromSnapshot(prev);
  const after = comparableFromObservation(next, prev.provider);
  return (
    before.provider !== after.provider
    || before.match_status !== after.match_status
    || before.raw_status !== after.raw_status
    || before.kickoff_at !== after.kickoff_at
    || before.live_phase !== after.live_phase
    || before.display_minute !== after.display_minute
    || before.regular_home_score !== after.regular_home_score
    || before.regular_away_score !== after.regular_away_score
  );
}

function buildProviderLastObserved(
  match: Match,
  observed: MatchPollObservation,
  now: Date,
): MatchProviderLastObserved {
  return {
    provider:
      observed.provider ??
      match.provider_last_observed?.provider ??
      "unknown",
    match_status: observed.match_status ?? match.match_status,
    raw_status: observed.status_code ?? null,
    kickoff_at: observed.kickoff_at ?? null,
    live_phase: observed.live_phase ?? null,
    display_minute: observed.display_minute ?? null,
    regular_home_score: observed.regular_home_score ?? null,
    regular_away_score: observed.regular_away_score ?? null,
    observed_at: now,
  };
}

function logDelayedKickoffObserved(
  match: Match,
  observed: MatchPollObservation | null,
  now: Date,
  log: ((entry: Record<string, unknown>) => void) | undefined,
): void {
  if (log === undefined) return;
  if (observed?.status_code !== "DELAYED") return;
  if (match.provider_last_observed?.raw_status === "DELAYED") return;
  log({
    event: "match_kickoff_delayed_observed",
    match_id: match.match_id,
    provider: observed.provider ?? null,
    current_kickoff_at: match.kickoff_at.toISOString(),
    observed_kickoff_at:
      observed.kickoff_at instanceof Date ? observed.kickoff_at.toISOString() : null,
    observed_at: now.toISOString(),
  });
}

function clampNextPollAtForFutureKickoff(
  now: Date,
  delayMs: number,
  kickoffAt: Date | null | undefined,
): Date {
  const nextPollAt = new Date(now.getTime() + delayMs);
  if (!(kickoffAt instanceof Date)) return nextPollAt;
  const kickoffMs = kickoffAt.getTime();
  if (!Number.isFinite(kickoffMs) || kickoffMs <= now.getTime()) return nextPollAt;
  return new Date(
    Math.min(
      now.getTime() + delayMs,
      Math.max(now.getTime() + MANUAL_OBSERVATION_POLL_MS, kickoffMs - MANUAL_OBSERVATION_POLL_MS),
    ),
  );
}

export interface MatchPollApplyRepository {
  matches: {
    update(match: Match): Promise<void>;
    patchFields?(matchId: string, fields: Partial<Match>): Promise<void>;
  };
}

export interface MatchPollFreezeInput {
  match: Match;
  snapshot: { provider: string; home_score: number; away_score: number };
  observation?: MatchPollObservation | null;
  now: Date;
}

export type MatchPollFreeze = (input: MatchPollFreezeInput) => Promise<Match>;

async function persistMatchFields(
  repo: MatchPollApplyRepository,
  matchId: string,
  baseMatch: Match,
  fields: Partial<Match>,
  now: Date,
  touchUpdatedAt = true,
): Promise<void> {
  if (touchUpdatedAt) {
    fields.updated_at = now;
  } else {
    delete fields.updated_at;
  }
  if (repo.matches.patchFields !== undefined) {
    await repo.matches.patchFields(matchId, fields);
  } else {
    await repo.matches.update({ ...baseMatch, ...fields });
  }
}

/**
 * 手动模式轮询：终态停轮询；活跃状态只读记录观测并做阶梯退避，
 * 严禁 freeze、状态推进或业务时间字段覆盖。
 */
async function applyManualControlObservation(
  repo: MatchPollApplyRepository,
  match: Match,
  observed: MatchPollObservation | null,
  now: Date,
): Promise<MatchPollScheduleChange> {
  if (
    match.match_status === MatchStatus.Cancelled ||
    match.match_status === MatchStatus.Abandoned
  ) {
    const fields: Partial<Match> = { next_poll_at: null };
    await persistMatchFields(repo, match.match_id, match, fields, now);
    return { next_poll_at: null };
  }

  const primaryFailed = observed === null || observed.primary_failure != null;
  if (primaryFailed && observed?.fallback_source !== true) {
    // 主源失败：本轮不写库，交由 due-match-poll-run 触发备用源查询。
    return { needs_bsd_fallback: observed?.primary_failure ?? "not_found" };
  }

  const previous = match.provider_last_observed ?? null;
  const success = observed !== null && observed.primary_failure == null;

  const fields: Partial<Match> = {};
  let snapshot: MatchProviderLastObserved | null = null;
  let unchangedCount: number;
  let delayMs: number;
  let touchUpdatedAt = true;

  if (success) {
    // 备源成功同样只读记录；但数据与上次快照一致时仍要进入退避，不能每次都重置为 3 分钟。
    const changed = hasManualObservationChanged(previous, observed);
    if (changed) {
      snapshot = buildProviderLastObserved(match, observed, now);
      fields.provider_last_observed = snapshot;
      unchangedCount = 0;
      delayMs = MANUAL_OBSERVATION_POLL_MS;
    } else {
      unchangedCount = (match.manual_poll_unchanged_count ?? 0) + 1;
      delayMs = computeManualObservationPollDelayMs(unchangedCount);
      touchUpdatedAt = false;
    }
  } else {
    // 主源与备源均失败：不覆盖既有快照，只递增退避计数并推进调度。
    unchangedCount = (match.manual_poll_unchanged_count ?? 0) + 1;
    delayMs = computeManualObservationPollDelayMs(unchangedCount);
    touchUpdatedAt = false;
  }

  fields.manual_poll_unchanged_count = unchangedCount;
  const mono = (previous: Date | null | undefined): Date =>
    previous !== null && previous !== undefined && previous.getTime() > now.getTime() ? previous : now;
  fields.last_request_at = mono(match.last_request_at);
  if (success) {
    fields.last_success_at = mono(match.last_success_at);
    fields.last_valid_observed_at = mono(match.last_valid_observed_at);
    if (snapshot !== null) fields.last_data_changed_at = mono(match.last_data_changed_at);
  }
  const kickoffForClamp = snapshot?.kickoff_at ?? previous?.kickoff_at ?? null;
  const nextPollAt = clampNextPollAtForFutureKickoff(now, delayMs, kickoffForClamp);
  fields.next_poll_at = nextPollAt;
  fields.last_polled_at = now;
  // 无变化/失败退避只推进调度字段，不覆写业务 updated_at，便于审计区分。
  await persistMatchFields(repo, match.match_id, match, fields, now, touchUpdatedAt);
  return { next_poll_at: nextPollAt };
}

export interface MatchPollActualStartHooks extends ActualStartOps {
  findPredictions(canonicalMatchId: string): Promise<readonly ActualStartPredictionRef[]>;
}

export async function applyMatchPollSchedule(
  repo: MatchPollApplyRepository,
  match: Match,
  observed: MatchPollObservation | null,
  now: Date,
  freeze: MatchPollFreeze,
  log?: (entry: Record<string, unknown>) => void,
  actualStart?: MatchPollActualStartHooks,
): Promise<MatchPollScheduleChange> {
  logDelayedKickoffObserved(match, observed, now, log);

  if (isManualControlActive(match)) {
    return applyManualControlObservation(repo, match, observed, now);
  }
  const change = computeNextPollAt(match, observed, now);
  const fields: Partial<Match> = {};

  if ("next_poll_at" in change) fields.next_poll_at = change.next_poll_at;
  if ("halftime_first_seen_at" in change) {
    fields.halftime_first_seen_at = change.halftime_first_seen_at;
  }
  if ("finish_first_seen_at" in change) {
    fields.finish_first_seen_at = change.finish_first_seen_at;
  }
  if ("finish_first_snapshot" in change) {
    fields.finish_first_snapshot = change.finish_first_snapshot;
  }

  let actualFollowup: (() => Promise<void>) | null = null;
  const persistPoll = async (base: Match, extra: Partial<Match>, touchUpdatedAt = true): Promise<void> => {
    await persistMatchFields(repo, match.match_id, base, extra, now, touchUpdatedAt);
    if (actualFollowup === null) return;
    const followup = actualFollowup;
    actualFollowup = null;
    await followup();
  };

  if (observed?.actual_start_evidence != null && actualStart !== undefined) {
    const predictions = await actualStart.findPredictions(match.canonical_match_id ?? match.match_id);
    const plan = planActualStartFields(match, observed.actual_start_evidence, now, {
      source: observed.provider ?? observed.actual_start_evidence.source,
      event_id: observed.provider_match_id ?? observed.actual_start_evidence.event_id,
    }, predictions);
    if (plan.kind === "clear" || plan.kind === "pending") {
      Object.assign(fields, plan.fields);
    } else if (plan.kind === "needs_7b") {
      const captured = plan;
      actualFollowup = () => actualStart.runFullCancel({
        match_id: match.match_id,
        actual_start_at: captured.actual_start_at,
        timezone: captured.timezone,
        source: captured.source,
        evidence_ref: captured.evidence_ref,
        reason: captured.reason,
        operator: "system",
        expected_version: captured.expected_version,
        now,
      });
    }
    if (plan.kind === "pending") {
      const reason = plan.reason;
      const cancelFollowup = actualFollowup;
      actualFollowup = async () => {
        if (cancelFollowup !== null) await cancelFollowup();
        await actualStart.alertPending({
          match_id: match.match_id,
          reason,
          provider: observed.provider ?? null,
          now,
        });
      };
    }
  }

  if (applyAutoKickoffSync(match, observed, now, fields)) {
    // 用同步后的新开球时间重新计算轮询窗口，覆盖旧 kickoff 得出的 next_poll_at。
    const recalced = computeNextPollAt(
      { ...match, kickoff_at: (fields.kickoff_at as Date) },
      observed,
      now,
    );
    if ("next_poll_at" in recalced) fields.next_poll_at = recalced.next_poll_at;
  }

  if (
    observed !== null
    && observed.status_code === "DELAYED"
    && match.provider_last_observed?.raw_status !== "DELAYED"
  ) {
    // 上游先报 delayed、新开球时间尚未公布时也要落库，既让后台可见，
    // 也让日志去重生效，避免每轮重复刷 match_kickoff_delayed_observed。
    fields.kickoff_confirmed = false;
    fields.provider_last_observed ??= buildProviderLastObserved(match, observed, now);
  }

  if (change.finish_confirmation === "ready_to_freeze") {
    const snapshot = match.finish_first_snapshot;
    if (snapshot != null) {
      const latest = await freeze({ match, snapshot, observation: observed, now });
      const { finish_confirmation: _ignoredConfirmation, ...unfrozenChange } = change;
      if (latest.result_source === ResultSource.Admin) {
        fields.next_poll_at = null;
        await persistPoll(latest, fields);
        return { ...unfrozenChange, next_poll_at: null, frozen: false };
      }
      if (
        latest.match_status !== MatchStatus.Finished ||
        latest.result_version <= 0 ||
        latest.result_source !== ResultSource.Provider
      ) {
        if (Object.keys(fields).length > 0) {
          await persistPoll(latest, fields);
        } else if (actualFollowup !== null) {
          const followup = actualFollowup;
          actualFollowup = null;
          await followup();
        }
        return { ...unfrozenChange, frozen: false };
      }
      const recheckAt = new Date(now.getTime() + FINISH_RECHECK_MS);
      fields.recheck_at = recheckAt;
      fields.next_poll_at = recheckAt;
      fields.recheck_status = "pending";
      await persistPoll(latest, fields);
      return change;
    }
  }

  if (
    observed !== null &&
    change.needs_bsd_fallback === undefined &&
    observed.primary_failure == null &&
    (match.match_status === MatchStatus.Scheduled || match.match_status === MatchStatus.Live) &&
    isLivePollObservation(observed)
  ) {
    if (match.match_status !== MatchStatus.Live && !isLiveKickoffAllowed(
      fields.kickoff_at instanceof Date ? fields.kickoff_at : match.kickoff_at,
      now,
    )) {
      // 上游假 live：只记录观测，不切 live、不提前封盘。
      fields.provider_last_observed ??= buildProviderLastObserved(match, observed, now);
      log?.({
        event: "live_before_kickoff",
        match_id: match.match_id,
        provider: observed.provider ?? null,
        kickoff_at: match.kickoff_at.toISOString(),
        observed_at: now.toISOString(),
        display_minute: observed.display_minute ?? null,
      });
    } else {
      applyLivePollFields(match, observed, now, fields);
    }
  }

  const mono = (previous: Date | null | undefined): Date =>
    previous !== null && previous !== undefined && previous.getTime() > now.getTime() ? previous : now;
  fields.last_request_at = mono(match.last_request_at);
  if (observed !== null && observed.primary_failure == null) {
    fields.last_success_at = mono(match.last_success_at);
    fields.last_valid_observed_at = mono(match.last_valid_observed_at);
  }
  if (Object.keys(fields).length === 0) {
    if (actualFollowup !== null) await actualFollowup();
    return change;
  }

  const businessFieldsChanged = Object.keys(fields).some((key) =>
    !["last_request_at", "last_success_at", "last_valid_observed_at", "last_data_changed_at", "last_polled_at", "next_poll_at"].includes(key));
  if (observed !== null && observed.primary_failure == null && businessFieldsChanged) {
    fields.last_data_changed_at = mono(match.last_data_changed_at);
  }
  await persistPoll(match, fields);
  return change;
}

/**
 * 自动模式下同步上游推迟后的新开球时间（P0-2）。
 * 仅未开赛、未锚定且偏差 ≥5 分钟的场次生效；绝不重开预测。
 */
function applyAutoKickoffSync(
  match: Match,
  observed: MatchPollObservation | null,
  now: Date,
  fields: Partial<Match>,
): boolean {
  if (observed === null || observed.primary_failure != null) return false;
  if (!(observed.kickoff_at instanceof Date)) return false;
  if (match.match_status !== MatchStatus.Scheduled) return false;
  if ((match.period_anchor_at ?? null) !== null) return false;
  const observedMs = observed.kickoff_at.getTime();
  if (!Number.isFinite(observedMs)) return false;
  const currentMs = match.kickoff_at.getTime();
  if (Math.abs(observedMs - currentMs) < AUTO_KICKOFF_SYNC_THRESHOLD_MS) return false;
  const postponed = observedMs > currentMs;
  if (!postponed && observed.match_status !== MatchStatus.Scheduled) return false;

  fields.kickoff_at = new Date(observedMs);
  fields.kickoff_confirmed =
    observed.status_code !== "DELAYED" && observed.status_code !== "TBD";
  fields.provider_last_observed = buildProviderLastObserved(match, observed, now);
  // prediction_deadline_at / prediction_closed_at 一律保持不变，不重开预测。
  return true;
}

function applyLivePollFields(
  match: Match,
  observed: MatchPollObservation,
  now: Date,
  fields: Partial<Match>,
): void {
  if (match.match_status !== MatchStatus.Live) {
    fields.match_status = MatchStatus.Live;
  }
  const closedAt = decidePredictionClosedAt(
    {
      prediction_closed_at: match.prediction_closed_at ?? null,
      prediction_deadline_at: match.prediction_deadline_at ?? null,
      match_status: match.match_status,
    },
    MatchStatus.Live,
    now,
  );
  if (closedAt !== null) {
    fields.prediction_closed_at = closedAt;
  }
  if ((match.period_anchor_at ?? null) === null && match.kickoff_at instanceof Date) {
    fields.period_anchor_at = match.kickoff_at;
  }
  const proposedPhase = observed.live_phase !== undefined ? observed.live_phase : (match.live_phase ?? null);
  const proposedMinute = observed.display_minute !== undefined ? observed.display_minute : (match.display_minute ?? null);
  const advanced = advanceLiveState(
    match.live_phase ?? null,
    match.display_minute ?? null,
    proposedPhase,
    proposedMinute,
  );
  if (observed.live_phase !== undefined && advanced.live_phase !== match.live_phase) {
    fields.live_phase = advanced.live_phase;
  }
  if (observed.display_minute !== undefined && advanced.display_minute !== match.display_minute) {
    fields.display_minute = advanced.display_minute;
  }
  const liveStateAccepted =
    advanced.live_phase === proposedPhase && advanced.display_minute === proposedMinute;
  if (
    observed.stoppage_time !== undefined &&
    liveStateAccepted &&
    observed.stoppage_time !== match.stoppage_time
  ) {
    fields.stoppage_time = observed.stoppage_time;
  }
  if (
    typeof observed.live_home_score === "number" &&
    typeof observed.live_away_score === "number" &&
    (observed.live_home_score !== (match.live_home_score ?? null) ||
      observed.live_away_score !== (match.live_away_score ?? null))
  ) {
    fields.live_home_score = observed.live_home_score;
    fields.live_away_score = observed.live_away_score;
    fields.live_score_updated_at = now;
  }
  const effectivePhase = advanced.live_phase;
  const effectiveMinute = advanced.display_minute;
  const periodStartedAt = derivePeriodStartedAt(effectivePhase, effectiveMinute, now);
  if (shouldReplacePeriodStartedAt(
    match.period_started_at,
    periodStartedAt,
    effectivePhase !== (match.live_phase ?? null),
  )) {
    fields.period_started_at = periodStartedAt;
  }
  if (!isExtraOrPenaltyLivePhase(effectivePhase, observed.status_code)) return;

  if (typeof observed.extra_home_score === "number" && observed.extra_home_score !== (match.extra_home_score ?? null)) {
    fields.extra_home_score = observed.extra_home_score;
  }
  if (typeof observed.extra_away_score === "number" && observed.extra_away_score !== (match.extra_away_score ?? null)) {
    fields.extra_away_score = observed.extra_away_score;
  }
  if (typeof observed.penalty_home_score === "number" && observed.penalty_home_score !== (match.penalty_home_score ?? null)) {
    fields.penalty_home_score = observed.penalty_home_score;
  }
  if (typeof observed.penalty_away_score === "number" && observed.penalty_away_score !== (match.penalty_away_score ?? null)) {
    fields.penalty_away_score = observed.penalty_away_score;
  }
}
