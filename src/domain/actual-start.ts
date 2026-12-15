/**
 * 实际开球证据注册与校验（开发文档 5.1 / 需求 7B）。
 * 默认不信任任何未登记字段；每个已登记字段必须随代码提交脱敏样本与语义证明。
 */
import type { ActualStartEvidence } from "../provider/types.js";

export interface RegisteredActualStartField {
  source: string;
  field: string;
  description: string;
  semantic_proof: string;
  sample: {
    payload: Record<string, unknown>;
    expected_utc: string;
  };
  /** 字段读取器：从原始 payload 提取实际开球时间与事件 ID。 */
  extract(payload: Record<string, unknown>): { utc: string; event_id: string; precision: "second" | "millisecond" } | null;
}

/**
 * 首发已登记字段。未列入此表的字段一律视为不可信，必须走后台人工复核。
 * 当前只登记语义明确、时区明确、精度到秒的实际开球字段；预计 kickoff、fixture.timestamp、
 * 首次 LIVE、period_anchor_at、倒推分钟和服务器接收时间都不在此表。
 */
export const REGISTERED_ACTUAL_START_FIELDS: readonly RegisteredActualStartField[] = Object.freeze([
  {
    source: "bsd",
    field: "event.first_half_started_at",
    description: "BSD 比赛事件中记录的第一节实际开球时间",
    semantic_proof: "字段名 first_half_started_at 明确表示第一节已实际开球时间，上游为 UTC ISO8601 秒级精度，非预计开球。",
    sample: {
      payload: { id: 12345, first_half_started_at: "2026-12-15T12:00:00Z" },
      expected_utc: "2026-12-15T12:00:00.000Z",
    },
    extract(payload) {
      const raw = payload.first_half_started_at;
      if (typeof raw !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
      const date = new Date(raw);
      if (!Number.isFinite(date.getTime())) return null;
      const id = payload.id;
      if (typeof id !== "string" && typeof id !== "number") return null;
      return { utc: date.toISOString(), event_id: String(id), precision: "second" };
    },
  },
]);

export function findRegisteredField(source: string, field: string): RegisteredActualStartField | null {
  return REGISTERED_ACTUAL_START_FIELDS.find((item) => item.source === source && item.field === field) ?? null;
}

export function validateActualStartEvidence(
  evidence: unknown,
  expected: { source: string; event_id: string; observed_at?: Date },
): { ok: true; value: ActualStartEvidence } | { ok: false; error: string } {
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) {
    return { ok: false, error: "evidence must be object" };
  }
  const raw = evidence as Record<string, unknown>;
  for (const field of ["utc", "source", "event_id", "field", "precision", "observed_at", "payload_digest"]) {
    if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
      return { ok: false, error: `${field} is required` };
    }
  }
  if (raw.source !== expected.source || raw.event_id !== expected.event_id) {
    return { ok: false, error: "evidence source/event_id does not match match mapping" };
  }
  if (raw.precision !== "second" && raw.precision !== "millisecond") {
    return { ok: false, error: "precision must be second or finer" };
  }
  const registered = findRegisteredField(String(raw.source), String(raw.field));
  if (registered === null) return { ok: false, error: "unregistered actual start field" };
  const utc = new Date(String(raw.utc));
  if (!Number.isFinite(utc.getTime())) return { ok: false, error: "invalid utc" };
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(String(raw.utc))) return { ok: false, error: "timezone must be explicit" };
  const observed = new Date(String(raw.observed_at));
  if (!Number.isFinite(observed.getTime())) return { ok: false, error: "invalid observed_at" };
  if (!/^[0-9a-f]{64}$/i.test(String(raw.payload_digest))) {
    return { ok: false, error: "payload_digest must be sha256 hex" };
  }
  return { ok: true, value: raw as unknown as ActualStartEvidence };
}

/** 多条证据按秒归一后比较；不一致或映射冲突返回 conflict，由后台待核实。 */
export function reconcileActualStartEvidence(
  evidences: readonly ActualStartEvidence[],
): { status: "none" } | { status: "confirmed"; utc: string } | { status: "conflict"; reason: string } {
  if (evidences.length === 0) return { status: "none" };
  const normalized = evidences.map((item) => Math.floor(new Date(item.utc).getTime() / 1000));
  const first = normalized[0]!;
  if (normalized.some((value) => value !== first)) {
    return { status: "conflict", reason: "actual_start_mismatch" };
  }
  return { status: "confirmed", utc: new Date(first * 1000).toISOString() };
}

/** 提交时刻 T 恰好等于实际开球时刻也取消；T 前保留。 */
export function shouldCancelPredictionForEarlyStart(submittedAt: Date, actualStartAt: Date): boolean {
  return submittedAt.getTime() >= actualStartAt.getTime();
}

export interface ActualStartApplyResult {
  status: "none" | "confirmed" | "pending";
  fields: {
    actual_kickoff_at?: Date;
    evidence_version?: number;
    eligibility_state?: "clear" | "pending" | "applying";
  };
  reason?: string;
}

/** 将规范化 fixture 的实际开球证据应用到 match 字段；冲突/未登记置 pending 等待复核。 */
export function resolveActualStartFields(
  match: { actual_kickoff_at?: Date | null; evidence_version?: number },
  evidence: ActualStartEvidence | null | undefined,
  now: Date,
  expected?: { source: string; event_id: string },
): ActualStartApplyResult {
  if (evidence === null || evidence === undefined) return { status: "none", fields: {} };
  const validated = validateActualStartEvidence(evidence, {
    source: expected?.source ?? evidence.source,
    event_id: expected?.event_id ?? evidence.event_id,
    observed_at: now,
  });
  if (!validated.ok) {
    return { status: "pending", fields: { eligibility_state: "pending" }, reason: validated.error };
  }
  const nextStart = new Date(validated.value.utc);
  if (match.actual_kickoff_at != null) {
    const existing = new Date(match.actual_kickoff_at);
    if (Math.floor(existing.getTime() / 1000) !== Math.floor(nextStart.getTime() / 1000)) {
      return { status: "pending", fields: { eligibility_state: "pending" }, reason: "actual_start_conflict" };
    }
    return { status: "confirmed", fields: {} };
  }
  // 资格 clear 由 7B 闸门决定：无受影响预测才写 clear，有则走取消/冲正。
  return {
    status: "confirmed",
    fields: {
      actual_kickoff_at: nextStart,
      evidence_version: (match.evidence_version ?? 0) + 1,
    },
  };
}
