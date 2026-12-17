/**
 * 自动 7B：confirmKickoff → 补算未入账恢复预测 → 重建 → clear，并投递告警。
 */
import { newUuid } from "../domain/ids.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { KickoffFollowupJobRow, OpsStore } from "../ops/store.js";
import {
  type ActualStartOps,
  type KickoffCancelInput,
} from "./actual-start-gate.js";
import { settleRestoredUnbookedPredictions } from "./kickoff-supplemental-settlement.js";

export interface ActualStartRuntime {
  store: OpsStore;
  repo: AppRepository;
  env: Record<string, string | undefined>;
  rebuildAfterKickoff?: (input: { match_id: string; affected_user_ids: string[]; period_key: string | null; evidence_version?: number | null }) => Promise<void>;
}

const actualStartRuntimes = new WeakMap<ActualStartOps, ActualStartRuntime>();
const ACTUAL_START_RUNTIME_SYMBOL = Symbol.for("football.actualStartRuntime");

export function getActualStartRuntime(ops: ActualStartOps | undefined): ActualStartRuntime | undefined {
  if (ops === undefined) return undefined;
  return actualStartRuntimes.get(ops)
    ?? (ops as ActualStartOps & { [ACTUAL_START_RUNTIME_SYMBOL]?: ActualStartRuntime })[ACTUAL_START_RUNTIME_SYMBOL];
}

export function bindActualStartRuntime<T extends ActualStartOps>(target: T, source: ActualStartOps | undefined): T {
  const runtime = getActualStartRuntime(source);
  if (runtime !== undefined) {
    actualStartRuntimes.set(target, runtime);
    Object.defineProperty(target, ACTUAL_START_RUNTIME_SYMBOL, {
      value: runtime,
      enumerable: true,
      configurable: true,
    });
  }
  return target;
}

async function alert(
  store: OpsStore,
  env: Record<string, string | undefined>,
  input: { match_id: string; reason: string; provider: string | null; now: Date },
): Promise<void> {
  await store.createEventWithDeliveries({
    kind: "actual_start_pending",
    target: input.match_id,
    phase: "pending",
    severity: "warning",
    summary: {
      match_id: input.match_id,
      reason: input.reason,
      provider: input.provider,
      incident_id: input.match_id,
    },
    channels: ["email", "telegram"],
    destinations: {
      email: env.FOOTBALL_ALERT_RECIPIENT ?? "email",
      telegram: "telegram",
    },
    now: input.now,
  });
}

async function completeKickoffAfterAdjustments(
  runtime: ActualStartRuntime,
  input: {
    canonical_match_id?: string;
    match_id: string;
    evidence_version: number;
    actual_start_at: Date;
    cancelled_count: number;
    affected_user_ids: string[];
    period_key: string | null;
    supplemental_prediction_ids: string[];
    now: Date;
    followup_job_owner?: string;
    allow_already_clear?: boolean;
  },
): Promise<{ completed: true } | { completed: false; reason: "REBUILD_UNAVAILABLE" | "EVIDENCE_VERSION_CONFLICT" | "SUPERSEDED" | "LEASE_LOST" }> {
  if (!input.allow_already_clear) {
    if (input.supplemental_prediction_ids.length > 0) {
      await settleRestoredUnbookedPredictions(runtime.repo, {
        match_id: input.match_id,
        prediction_ids: input.supplemental_prediction_ids,
        now: input.now,
        evidence_version: input.evidence_version,
      });
    }
    if (input.affected_user_ids.length > 0 && runtime.rebuildAfterKickoff === undefined) {
      return { completed: false, reason: "REBUILD_UNAVAILABLE" };
    }
    if (runtime.rebuildAfterKickoff !== undefined) {
      await runtime.rebuildAfterKickoff({
        match_id: input.match_id,
        affected_user_ids: input.affected_user_ids,
        period_key: input.period_key,
        evidence_version: input.evidence_version,
      });
    }
  }
  const outcome = await runtime.store.completeKickoffClearAndEvent({
    ...(input.canonical_match_id === undefined ? {} : { canonical_match_id: input.canonical_match_id }),
    match_id: input.match_id,
    evidence_version: input.evidence_version,
    actual_start_at: input.actual_start_at,
    cancelled_count: input.cancelled_count,
    channels: ["email", "telegram"],
    destinations: {
      email: runtime.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
      telegram: "telegram",
    },
    now: input.now,
    ...(input.followup_job_owner === undefined ? {} : { followup_job_owner: input.followup_job_owner }),
    ...(input.allow_already_clear === undefined ? {} : { allow_already_clear: input.allow_already_clear }),
  });
  if (outcome.kind === "superseded") return { completed: false, reason: "SUPERSEDED" };
  if (outcome.kind === "stale") return { completed: false, reason: "EVIDENCE_VERSION_CONFLICT" };
  if (outcome.kind === "lease_lost") return { completed: false, reason: "LEASE_LOST" };
  return { completed: true };
}

export async function executeKickoffFollowupJob(
  runtime: ActualStartRuntime,
  job: KickoffFollowupJobRow,
  owner: string,
  now: Date,
): Promise<boolean> {
  try {
    const adjusted = await runtime.store.runKickoffFollowupJobAdjustments(job, now);
    if (adjusted.kind !== "ok") {
      if (adjusted.kind === "superseded") {
        await runtime.store.finishKickoffFollowupJob(job.canonical_match_id, job.evidence_version, owner, "superseded", now);
        return true;
      }
      if (adjusted.kind === "already_clear") {
        const backfilled = await completeKickoffAfterAdjustments(runtime, {
          canonical_match_id: job.canonical_match_id,
          match_id: job.match_id,
          evidence_version: job.evidence_version,
          actual_start_at: job.actual_start_at,
          cancelled_count: job.cancelled_count ?? 0,
          affected_user_ids: job.affected_user_ids ?? [],
          period_key: null,
          supplemental_prediction_ids: [],
          now,
          followup_job_owner: owner,
          allow_already_clear: true,
        });
        if (backfilled.completed) return true;
        if (backfilled.reason === "SUPERSEDED") {
          await runtime.store.finishKickoffFollowupJob(job.canonical_match_id, job.evidence_version, owner, "superseded", now);
        } else if (backfilled.reason !== "LEASE_LOST") {
          await runtime.store.finishKickoffFollowupJob(
            job.canonical_match_id,
            job.evidence_version,
            owner,
            "failed",
            now,
            backfilled.reason,
          );
        }
        return false;
      }
      await runtime.store.finishKickoffFollowupJob(
        job.canonical_match_id,
        job.evidence_version,
        owner,
        "failed",
        now,
        "EVIDENCE_VERSION_CONFLICT",
      );
      return false;
    }
    const done = await completeKickoffAfterAdjustments(runtime, {
      canonical_match_id: adjusted.canonical_match_id,
      match_id: job.match_id,
      evidence_version: adjusted.evidence_version,
      actual_start_at: job.actual_start_at,
      cancelled_count: adjusted.cancelled_count,
      affected_user_ids: adjusted.affected_user_ids,
      period_key: adjusted.period_key,
      supplemental_prediction_ids: adjusted.supplemental_prediction_ids,
      now,
      followup_job_owner: owner,
    });
    if (!done.completed) {
      if (done.reason === "SUPERSEDED") {
        await runtime.store.finishKickoffFollowupJob(job.canonical_match_id, job.evidence_version, owner, "superseded", now);
      } else if (done.reason !== "LEASE_LOST") {
        await runtime.store.finishKickoffFollowupJob(job.canonical_match_id, job.evidence_version, owner, "failed", now, done.reason);
      }
      return false;
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await runtime.store.finishKickoffFollowupJob(job.canonical_match_id, job.evidence_version, owner, "failed", now, message).catch(() => undefined);
    console.warn(JSON.stringify({
      event: "kickoff_followup_job_failed",
      canonical_match_id: job.canonical_match_id,
      evidence_version: job.evidence_version,
      message,
    }));
    return false;
  }
}

export async function processSpecificKickoffFollowupJob(
  runtime: ActualStartRuntime,
  canonicalMatchId: string,
  evidenceVersion: number,
  now: Date,
): Promise<boolean> {
  const owner = `kickoff-inline-${newUuid()}`;
  const job = await runtime.store.claimSpecificKickoffFollowupJob(canonicalMatchId, evidenceVersion, owner, now);
  if (job === null) return false;
  return executeKickoffFollowupJob(runtime, job, owner, now);
}

export async function drainKickoffFollowupJobs(
  runtime: ActualStartRuntime,
  now: Date,
  limit = 20,
  owner = `kickoff-drain-${newUuid()}`,
): Promise<number> {
  const jobs = await runtime.store.claimDueKickoffFollowupJobs(owner, now, limit);
  let completed = 0;
  for (const job of jobs) {
    if (await executeKickoffFollowupJob(runtime, job, owner, now)) {
      completed += 1;
    }
  }
  return completed;
}

export function createActualStartOps(runtime: ActualStartRuntime): ActualStartOps {
  const ops: ActualStartOps = {
    alertPending: (input) => alert(runtime.store, runtime.env, input),
    async runFullCancel(input: KickoffCancelInput): Promise<void> {
      const result = await runtime.store.confirmKickoff({
        match_id: input.match_id,
        actual_start_at: input.actual_start_at,
        timezone: input.timezone,
        source: input.source,
        evidence_ref: input.evidence_ref,
        reason: input.reason,
        operator: input.operator,
        expected_version: input.expected_version,
        now: input.now,
      });
      if (!result.ok) {
        if (result.error !== "EVIDENCE_VERSION_CONFLICT") {
          await alert(runtime.store, runtime.env, {
            match_id: input.match_id,
            reason: result.error ?? "confirm_kickoff_failed",
            provider: input.source,
            now: input.now,
          });
        }
        return;
      }
      await completeKickoffAfterAdjustments(runtime, {
        ...(result.canonical_match_id === undefined ? {} : { canonical_match_id: result.canonical_match_id }),
        match_id: input.match_id,
        evidence_version: result.evidence_version ?? (input.expected_version + 1),
        actual_start_at: input.actual_start_at,
        cancelled_count: result.cancelled_count ?? 0,
        affected_user_ids: result.affected_user_ids ?? [],
        period_key: result.period_key ?? null,
        supplemental_prediction_ids: result.supplemental_prediction_ids ?? [],
        now: input.now,
      });
    },
  };
  actualStartRuntimes.set(ops, runtime);
  Object.defineProperty(ops, ACTUAL_START_RUNTIME_SYMBOL, {
    value: runtime,
    enumerable: true,
    configurable: true,
  });
  return ops;
}
