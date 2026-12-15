/**
 * 自动 7B：confirmKickoff → 补算未入账恢复预测 → 重建 → clear，并投递告警。
 */
import type { AppRepository } from "../infrastructure/repositories.js";
import type { OpsStore } from "../ops/store.js";
import {
  type ActualStartOps,
  type KickoffCancelInput,
} from "./actual-start-gate.js";
import { settleRestoredUnbookedPredictions } from "./kickoff-supplemental-settlement.js";

export interface ActualStartRuntime {
  store: OpsStore;
  repo: AppRepository;
  env: Record<string, string | undefined>;
  rebuildAfterKickoff?: (input: { match_id: string; affected_user_ids: string[]; period_key: string | null }) => Promise<void>;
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

export function createActualStartOps(runtime: ActualStartRuntime): ActualStartOps {
  return {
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
      const supplemental = result.supplemental_prediction_ids ?? [];
      if (supplemental.length > 0) {
        await settleRestoredUnbookedPredictions(runtime.repo, {
          match_id: input.match_id,
          prediction_ids: supplemental,
          now: input.now,
        });
      }
      if (runtime.rebuildAfterKickoff !== undefined) {
        await runtime.rebuildAfterKickoff({
          match_id: input.match_id,
          affected_user_ids: result.affected_user_ids ?? [],
          period_key: result.period_key ?? null,
        });
      }
      await runtime.store.setEligibilityState(input.match_id, "clear", result.evidence_version);
      await runtime.store.createEventWithDeliveries({
        kind: "early_start_cancelled",
        target: input.match_id,
        phase: "cancelled",
        severity: "warning",
        summary: {
          match_id: input.match_id,
          cancelled_count: result.cancelled_count ?? 0,
          actual_start_at: input.actual_start_at.toISOString(),
          incident_id: input.match_id,
        },
        channels: ["email", "telegram"],
        destinations: {
          email: runtime.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        },
        now: input.now,
      });
    },
  };
}
