/**
 * 提前开赛 7B 闸门：轮询与状态同步共用。
 * 相同开球时间已落库时不写字段；无受影响预测才直接 clear；有则交给 confirmKickoff。
 */
import type { ActualStartEvidence } from "../provider/types.js";
import { resolveActualStartFields } from "../domain/actual-start.js";

export interface ActualStartPredictionRef {
  submitted_at: Date;
  eligibility?: string | null;
}

export interface KickoffCancelInput {
  match_id: string;
  actual_start_at: Date;
  timezone: string;
  source: string;
  evidence_ref: string;
  reason: string;
  operator: string;
  expected_version: number;
  now: Date;
}

export interface ActualStartOps {
  alertPending(input: { match_id: string; reason: string; provider: string | null; now: Date }): Promise<void>;
  runFullCancel(input: KickoffCancelInput): Promise<void>;
}

export type ActualStartPlan =
  | { kind: "none"; fields: Record<string, never> }
  | { kind: "unchanged"; fields: Record<string, never> }
  | { kind: "pending"; reason: string; fields: { eligibility_state: "pending" } }
  | {
      kind: "clear";
      fields: { actual_kickoff_at: Date; evidence_version: number; eligibility_state: "clear" };
    }
  | {
      kind: "needs_7b";
      actual_start_at: Date;
      expected_version: number;
      evidence_ref: string;
      source: string;
      timezone: string;
      reason: string;
      fields: Record<string, never>;
    };

export function planActualStartFields(
  match: { actual_kickoff_at?: Date | null; evidence_version?: number | null },
  evidence: ActualStartEvidence | null | undefined,
  now: Date,
  expected: { source: string; event_id: string },
  predictions: readonly ActualStartPredictionRef[],
): ActualStartPlan {
  const actual = resolveActualStartFields(
    {
      ...(match.actual_kickoff_at === undefined ? {} : { actual_kickoff_at: match.actual_kickoff_at }),
      ...(typeof match.evidence_version === "number" ? { evidence_version: match.evidence_version } : {}),
    },
    evidence,
    now,
    expected,
  );
  if (actual.status === "none") return { kind: "none", fields: {} };
  if (actual.status === "pending") {
    return {
      kind: "pending",
      reason: actual.reason ?? "actual_start_pending",
      fields: { eligibility_state: "pending" },
    };
  }
  if (actual.fields.actual_kickoff_at === undefined) {
    return { kind: "unchanged", fields: {} };
  }
  const actualStart = actual.fields.actual_kickoff_at;
  const affected = predictions.some((prediction) =>
    prediction.eligibility !== "cancelled_early_start"
    && prediction.submitted_at.getTime() >= actualStart.getTime(),
  );
  if (!affected) {
    return {
      kind: "clear",
      fields: {
        actual_kickoff_at: actualStart,
        evidence_version: actual.fields.evidence_version ?? (match.evidence_version ?? 0) + 1,
        eligibility_state: "clear",
      },
    };
  }
  return {
    kind: "needs_7b",
    actual_start_at: actualStart,
    expected_version: match.evidence_version ?? 0,
    evidence_ref: evidence?.payload_digest ?? evidence?.field ?? "actual_start",
    source: expected.source,
    timezone: "UTC",
    reason: "early_actual_start",
    fields: {},
  };
}
