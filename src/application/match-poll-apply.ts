import { MatchStatus, ResultSource } from "../domain/enums.js";
import { decidePredictionClosedAt } from "../domain/prediction-deadline.js";
import type { Match } from "../domain/types.js";
import {
  computeNextPollAt,
  isExtraOrPenaltyLivePhase,
  isLivePollObservation,
  type MatchPollObservation,
  type MatchPollScheduleChange,
} from "./match-poll-scheduler.js";
import { derivePeriodStartedAt, shouldReplacePeriodStartedAt } from "./live-minute.js";
import { isManualControlActive } from "./manual-match-control.js";

const FINISH_RECHECK_MS = 60 * 60_000;
const MANUAL_OBSERVATION_POLL_MS = 3 * 60_000;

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
): Promise<void> {
  fields.updated_at = now;
  if (repo.matches.patchFields !== undefined) {
    await repo.matches.patchFields(matchId, fields);
  } else {
    await repo.matches.update({ ...baseMatch, ...fields, updated_at: now });
  }
}

/**
 * 手动模式轮询：终态停轮询；活跃状态每 3 分钟只读记录一次观测，
 * 严禁 freeze、状态推进或时间字段覆盖。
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

  const fields: Partial<Match> = {};
  if (observed !== null && observed.primary_failure == null) {
    fields.provider_last_observed = {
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
  const nextPollAt = new Date(now.getTime() + MANUAL_OBSERVATION_POLL_MS);
  fields.next_poll_at = nextPollAt;
  await persistMatchFields(repo, match.match_id, match, fields, now);
  return { next_poll_at: nextPollAt };
}

export async function applyMatchPollSchedule(
  repo: MatchPollApplyRepository,
  match: Match,
  observed: MatchPollObservation | null,
  now: Date,
  freeze: MatchPollFreeze,
): Promise<MatchPollScheduleChange> {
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

  if (change.finish_confirmation === "ready_to_freeze") {
    const snapshot = match.finish_first_snapshot;
    if (snapshot != null) {
      const latest = await freeze({ match, snapshot, observation: observed, now });
      const { finish_confirmation: _ignoredConfirmation, ...unfrozenChange } = change;
      if (latest.result_source === ResultSource.Admin) {
        fields.next_poll_at = null;
        await persistMatchFields(repo, match.match_id, latest, fields, now);
        return { ...unfrozenChange, next_poll_at: null, frozen: false };
      }
      if (
        latest.match_status !== MatchStatus.Finished ||
        latest.result_version <= 0 ||
        latest.result_source !== ResultSource.Provider
      ) {
        if (Object.keys(fields).length > 0) {
          await persistMatchFields(repo, match.match_id, latest, fields, now);
        }
        return { ...unfrozenChange, frozen: false };
      }
      const recheckAt = new Date(now.getTime() + FINISH_RECHECK_MS);
      fields.recheck_at = recheckAt;
      fields.next_poll_at = recheckAt;
      fields.recheck_status = "pending";
      await persistMatchFields(repo, match.match_id, latest, fields, now);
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
    applyLivePollFields(match, observed, now, fields);
  }

  if (Object.keys(fields).length === 0) return change;

  await persistMatchFields(repo, match.match_id, match, fields, now);
  return change;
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
  if (observed.live_phase !== undefined && observed.live_phase !== match.live_phase) {
    fields.live_phase = observed.live_phase;
  }
  if (observed.display_minute !== undefined && observed.display_minute !== match.display_minute) {
    fields.display_minute = observed.display_minute;
  }
  if (observed.stoppage_time !== undefined && observed.stoppage_time !== match.stoppage_time) {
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
  const effectivePhase = observed.live_phase !== undefined ? observed.live_phase : (match.live_phase ?? null);
  const effectiveMinute = observed.display_minute !== undefined ? observed.display_minute : (match.display_minute ?? null);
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
