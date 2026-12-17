import { describe, expect, it } from "vitest";
import { newUuid } from "../domain/ids.js";
import type { PostgresQueryFn, PostgresQueryResult } from "../infrastructure/postgres-schema.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { OpsStore, type OpsDeliveryRow, type OpsEventRow } from "../ops/store.js";
import {
  createActualStartOps,
  drainKickoffFollowupJobs,
  executeKickoffFollowupJob,
  type ActualStartRuntime,
} from "./actual-start-ops.js";

interface FakeState {
  matches: Map<string, Record<string, unknown>>;
  predictions: Map<string, Record<string, unknown>>;
  predictionAdjustments: Map<string, Record<string, unknown>>;
  kickoffEvidences: Map<string, Record<string, unknown>>;
  kickoffFollowupJobs: Map<string, Record<string, unknown>>;
  opsEvents: Map<string, OpsEventRow>;
  opsDeliveries: Map<string, OpsDeliveryRow>;
}

function cloneState(state: FakeState): FakeState {
  return {
    matches: new Map([...state.matches.entries()].map(([k, v]) => [k, structuredClone(v)])),
    predictions: new Map([...state.predictions.entries()].map(([k, v]) => [k, structuredClone(v)])),
    predictionAdjustments: new Map([...state.predictionAdjustments.entries()].map(([k, v]) => [k, structuredClone(v)])),
    kickoffEvidences: new Map([...state.kickoffEvidences.entries()].map(([k, v]) => [k, structuredClone(v)])),
    kickoffFollowupJobs: new Map([...state.kickoffFollowupJobs.entries()].map(([k, v]) => [k, structuredClone(v)])),
    opsEvents: new Map([...state.opsEvents.entries()].map(([k, v]) => [k, structuredClone(v)])),
    opsDeliveries: new Map([...state.opsDeliveries.entries()].map(([k, v]) => [k, structuredClone(v)])),
  };
}

class Fake7BPostgresHarness {
  state: FakeState = {
    matches: new Map(),
    predictions: new Map(),
    predictionAdjustments: new Map(),
    kickoffEvidences: new Map(),
    kickoffFollowupJobs: new Map(),
    opsEvents: new Map(),
    opsDeliveries: new Map(),
  };

  onQuery: ((sql: string, params: unknown[]) => void) | null = null;
  private txSnapshot: FakeState | null = null;
  private inTx = false;

  private activeState(): FakeState {
    return this.state;
  }

  private toDate(v: unknown): Date {
    return v instanceof Date ? v : new Date(String(v));
  }

  queryFn(): PostgresQueryFn {
    const run = async (sql: string, params: unknown[] = []): Promise<PostgresQueryResult> => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized === "BEGIN") {
        this.txSnapshot = cloneState(this.state);
        this.inTx = true;
        return { rows: [], rowCount: 0 };
      }
      if (normalized === "COMMIT") {
        this.txSnapshot = null;
        this.inTx = false;
        return { rows: [], rowCount: 0 };
      }
      if (normalized === "ROLLBACK") {
        if (this.txSnapshot !== null) {
          this.state = this.txSnapshot;
          this.txSnapshot = null;
        }
        this.inTx = false;
        return { rows: [], rowCount: 0 };
      }
      if (this.onQuery !== null) {
        this.onQuery(normalized, params);
      }
      return this.executeSql(normalized, params);
    };
    return Object.assign(run, {
      withSession: async <T>(fn: (sessionQuery: PostgresQueryFn) => Promise<T>): Promise<T> => {
        const sessionRun = Object.assign(
          (sql: string, params?: unknown[]) => run(sql, params),
          {},
        ) as PostgresQueryFn;
        return fn(sessionRun);
      },
    });
  }

  private executeSql(sql: string, params: unknown[]): PostgresQueryResult {
    const st = this.activeState();

    // matches SELECT
    if (sql.includes("FROM \"test\".\"test_matches\"") && sql.startsWith("SELECT")) {
      const targetId = String(params[0]);
      const byCanonical = sql.includes("COALESCE(document->>'canonical_match_id', document->>'match_id') = $1");
      const rows = [...st.matches.entries()]
        .filter(([, doc]) =>
          byCanonical
            ? String(doc.canonical_match_id ?? doc.match_id) === targetId
            : String(doc.match_id) === targetId,
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([_id, doc]) => ({
          _id,
          document: structuredClone(doc),
          canonical: doc.canonical_match_id ?? doc.match_id,
          match_id: doc.match_id,
        }));
      return { rows, rowCount: rows.length };
    }

    // matches UPDATE (confirmKickoffHeader or completeKickoffClearAndEvent)
    if (sql.startsWith("UPDATE \"test\".\"test_matches\"")) {
      const id = String(params[0]);
      const doc = st.matches.get(id);
      if (!doc) return { rows: [], rowCount: 0 };
      if (sql.includes("SET document = $2::jsonb WHERE _id = $1")) {
        st.matches.set(id, JSON.parse(String(params[1])) as Record<string, unknown>);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("'eligibility_state', 'clear'::text")) {
        const expectedVersion = Number(params[1]);
        const updatedAt = String(params[2]);
        if (Number(doc.evidence_version ?? 0) !== expectedVersion || doc.eligibility_state !== "applying") {
          return { rows: [], rowCount: 0 };
        }
        st.matches.set(id, { ...doc, eligibility_state: "clear", evidence_version: expectedVersion, updated_at: updatedAt });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("'eligibility_state', $2::text")) {
        const nextState = String(params[1]);
        const expectedVersion = params[2] === null || params[2] === undefined ? null : Number(params[2]);
        if (expectedVersion !== null && Number(doc.evidence_version ?? 0) !== expectedVersion) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("document->>'eligibility_state' = 'applying'") && doc.eligibility_state !== "applying") {
          return { rows: [], rowCount: 0 };
        }
        st.matches.set(id, { ...doc, eligibility_state: nextState });
        return { rows: [], rowCount: 1 };
      }
    }

    // predictions SELECT
    if (sql.includes("FROM \"test\".\"test_predictions\"") && sql.startsWith("SELECT")) {
      if (sql.includes("WHERE _id = ANY($1::text[])")) {
        const ids = new Set((params[0] as string[]).map(String));
        const rows = [...st.predictions.entries()]
          .filter(([id]) => ids.has(id))
          .sort(([, a], [, b]) => String(a.prediction_id).localeCompare(String(b.prediction_id)))
          .map(([_id, doc]) => ({ _id, document: structuredClone(doc) }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("SELECT DISTINCT document->>'user_id' AS user_id")) {
        const canonical = String(params[0]);
        const users = new Set<string>();
        for (const doc of st.predictions.values()) {
          if (String(doc.canonical_match_id ?? doc.match_id) === canonical && doc.user_id) {
            users.add(String(doc.user_id));
          }
        }
        const rows = [...users].map((user_id) => ({ user_id }));
        return { rows, rowCount: rows.length };
      }
      const canonical = String(params[0]);
      const rows = [...st.predictions.entries()]
        .filter(([, doc]) => String(doc.canonical_match_id ?? doc.match_id) === canonical)
        .sort(([, a], [, b]) => String(a.prediction_id).localeCompare(String(b.prediction_id)))
        .map(([_id, doc]) => ({ _id, prediction_id: doc.prediction_id, document: structuredClone(doc) }));
      return { rows, rowCount: rows.length };
    }

    // predictions UPDATE
    if (sql.startsWith("UPDATE \"test\".\"test_predictions\" SET document = $2::jsonb WHERE _id = $1")) {
      const id = String(params[0]);
      if (!st.predictions.has(id)) return { rows: [], rowCount: 0 };
      st.predictions.set(id, JSON.parse(String(params[1])) as Record<string, unknown>);
      return { rows: [], rowCount: 1 };
    }

    // prediction_adjustment INSERT
    if (sql.startsWith("INSERT INTO \"test\".\"prediction_adjustment\"")) {
      const key = `${params[0]}|${params[1]}`;
      if (st.predictionAdjustments.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      st.predictionAdjustments.set(key, {
        prediction_id: String(params[0]),
        evidence_version: Number(params[1]),
        before_eligibility: String(params[2]),
        after_eligibility: String(params[3]),
        applied_result_version: params[4] === null ? null : Number(params[4]),
        old_score: Number(params[5]),
        hit_delta: Number(params[6]),
        valid_delta: Number(params[7]),
        points_delta: Number(params[8]),
        operator: String(params[9]),
        reason: String(params[10]),
        created_at: this.toDate(params[11]),
      });
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }

    // prediction_adjustment cumulative summary GROUP BY user_id
    if (sql.includes("FROM \"test\".\"prediction_adjustment\" a JOIN \"test\".\"test_predictions\" p") && sql.includes("GROUP BY p.document->>'user_id'")) {
      const canonical = String(params[0]);
      const version = Number(params[1]);
      const byUser = new Map<string, { cancelled_count: number; restored_count: number }>();
      for (const adj of st.predictionAdjustments.values()) {
        if (Number(adj.evidence_version) !== version) continue;
        const pred = [...st.predictions.values()].find((p) => String(p.prediction_id) === String(adj.prediction_id));
        if (!pred) continue;
        if (String(pred.canonical_match_id ?? pred.match_id) !== canonical) continue;
        const uid = String(pred.user_id ?? "");
        const bucket = byUser.get(uid) ?? { cancelled_count: 0, restored_count: 0 };
        if (adj.after_eligibility === "cancelled_early_start") bucket.cancelled_count += 1;
        else if (adj.after_eligibility === "valid") bucket.restored_count += 1;
        byUser.set(uid, bucket);
      }
      const rows = [...byUser.entries()].map(([user_id, counts]) => ({
        user_id,
        cancelled_count: counts.cancelled_count,
        restored_count: counts.restored_count,
      }));
      return { rows, rowCount: rows.length };
    }

    // prediction_adjustment supplemental query
    if (sql.includes("FROM \"test\".\"prediction_adjustment\" a JOIN \"test\".\"test_predictions\" p")) {
      return { rows: [], rowCount: 0 };
    }

    // kickoff_evidence
    if (sql.startsWith("INSERT INTO \"test\".\"kickoff_evidence\"")) {
      const key = `${params[0]}|${params[1]}`;
      if (!st.kickoffEvidences.has(key)) {
        st.kickoffEvidences.set(key, {
          match_id: String(params[0]),
          version: Number(params[1]),
          actual_start_at: this.toDate(params[2]),
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM \"test\".\"kickoff_evidence\"")) {
      const ev = st.kickoffEvidences.get(`${params[0]}|${params[1]}`);
      return { rows: ev ? [{ ...ev }] : [], rowCount: ev ? 1 : 0 };
    }

    // kickoff_followup_job
    if (sql.startsWith("INSERT INTO \"test\".\"kickoff_followup_job\"")) {
      const key = `${params[0]}|${params[1]}`;
      if (!st.kickoffFollowupJobs.has(key)) {
        st.kickoffFollowupJobs.set(key, {
          canonical_match_id: String(params[0]),
          evidence_version: Number(params[1]),
          match_id: String(params[2]),
          actual_start_at: this.toDate(params[3]),
          actor: String(params[4]),
          source: String(params[5]),
          timezone: String(params[6]),
          reason: String(params[7]),
          status: "pending",
          lease_owner: null,
          lease_until: null,
          last_error: null,
          cancelled_count: 0,
          affected_user_ids: [],
          created_at: this.toDate(params[8]),
          updated_at: this.toDate(params[8]),
          finished_at: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM \"test\".\"kickoff_followup_job\"") && sql.includes("FOR UPDATE")) {
      if (sql.startsWith("WITH due AS")) {
        const now = this.toDate(params[0]);
        const limit = Number(params[1]);
        const owner = String(params[2]);
        const leaseUntil = this.toDate(params[3]);
        const due = [...st.kickoffFollowupJobs.values()]
          .filter((j) =>
            ["pending", "failed"].includes(String(j.status))
            || (j.status === "running" && (j.lease_until === null || this.toDate(j.lease_until).getTime() <= now.getTime())),
          )
          .sort((l, r) =>
            this.toDate(l.created_at).getTime() - this.toDate(r.created_at).getTime()
            || Number(l.evidence_version) - Number(r.evidence_version),
          )
          .slice(0, limit);
        for (const j of due) {
          j.status = "running";
          j.lease_owner = owner;
          j.lease_until = leaseUntil;
          j.updated_at = now;
        }
        return { rows: due.map((j) => structuredClone(j)), rowCount: due.length };
      }
      const key = `${params[0]}|${params[1]}`;
      const j = st.kickoffFollowupJobs.get(key);
      return { rows: j ? [structuredClone(j)] : [], rowCount: j ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE \"test\".\"kickoff_followup_job\"")) {
      if (sql.includes("SET status = 'superseded'")) {
        for (const j of st.kickoffFollowupJobs.values()) {
          if (
            j.canonical_match_id === params[0]
            && Number(j.evidence_version) < Number(params[1])
            && ["pending", "running", "failed"].includes(String(j.status))
          ) {
            j.status = "superseded";
            j.lease_owner = null;
            j.lease_until = null;
            j.updated_at = this.toDate(params[2]);
            j.finished_at ??= this.toDate(params[2]);
          }
        }
        return { rows: [], rowCount: 1 };
      }
      const key = `${params[0]}|${params[1]}`;
      const j = st.kickoffFollowupJobs.get(key);
      if (!j) return { rows: [], rowCount: 0 };
      if (sql.includes("SET cancelled_count = $3, affected_user_ids = $4::jsonb")) {
        j.cancelled_count = Number(params[2]);
        j.affected_user_ids = JSON.parse(String(params[3]));
        j.updated_at = this.toDate(params[4]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SET status = 'completed'")) {
        if (j.lease_owner !== params[5] || j.status !== "running") {
          return { rows: [], rowCount: 0 };
        }
        j.status = "completed";
        j.lease_owner = null;
        j.lease_until = null;
        j.last_error = null;
        j.cancelled_count = Math.max(Number(j.cancelled_count ?? 0), Number(params[2]));
        const nextUsers = JSON.parse(String(params[3])) as string[];
        if ((j.affected_user_ids as string[]).length === 0 && nextUsers.length > 0) {
          j.affected_user_ids = nextUsers;
        }
        j.updated_at = this.toDate(params[4]);
        j.finished_at ??= this.toDate(params[4]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("AND lease_owner = $3 AND status = 'running'")) {
        if (j.lease_owner !== params[2] || j.status !== "running") {
          return { rows: [], rowCount: 0 };
        }
        j.status = String(params[3]);
        j.lease_owner = null;
        j.lease_until = null;
        j.last_error = params[4];
        j.updated_at = this.toDate(params[5]);
        if (j.status === "completed" || j.status === "superseded") {
          j.finished_at ??= this.toDate(params[5]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("WHERE canonical_match_id = $1 AND evidence_version = $2 AND (status IN")) {
        const now = this.toDate(params[2]);
        if (
          ["pending", "failed"].includes(String(j.status))
          || (j.status === "running" && (j.lease_until === null || this.toDate(j.lease_until).getTime() <= now.getTime()))
        ) {
          j.status = "running";
          j.lease_owner = String(params[3]);
          j.lease_until = this.toDate(params[4]);
          j.updated_at = now;
          return { rows: [structuredClone(j)], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    }

    // ops_event
    if (sql.includes("FROM \"test\".\"ops_event\"") && sql.startsWith("SELECT")) {
      const kind = String(params[0]);
      const target = String(params[1]);
      const matches = [...st.opsEvents.values()]
        .filter((e) => e.kind === kind && e.target === target && (!sql.includes("resolved_at IS NULL") || e.resolved_at === null))
        .sort((l, r) => r.phase_seq - l.phase_seq);
      const first = matches[0];
      return { rows: first ? [structuredClone(first) as unknown as Record<string, unknown>] : [], rowCount: first ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO \"test\".\"ops_event\"")) {
      const kind = String(params[0]);
      const target = String(params[1]);
      const conflictOpen = [...st.opsEvents.values()].find((e) => e.kind === kind && e.target === target && e.resolved_at === null);
      if (conflictOpen !== undefined) {
        return { rows: [], rowCount: 0 };
      }
      const row: OpsEventRow = {
        event_id: newUuid(),
        kind,
        target,
        phase: sql.includes("'cancelled'") ? "cancelled" : String(params[2]),
        phase_seq: 1,
        severity: sql.includes("'warning'") ? "warning" : String(params[3]),
        opened_at: this.toDate(sql.includes("'cancelled'") ? params[2] : params[4]),
        resolved_at: null,
        summary: JSON.parse(String(sql.includes("'cancelled'") ? params[3] : params[5])) as Record<string, unknown>,
      };
      st.opsEvents.set(row.event_id, row);
      return { rows: [structuredClone(row) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    // ops_delivery
    if (sql.startsWith("INSERT INTO \"test\".\"ops_delivery\"")) {
      const eventId = String(params[0]);
      const phaseSeq = Number(params[1]);
      const channel = String(params[2]) as "email" | "telegram";
      const key = `${eventId}|${phaseSeq}|${channel}`;
      if (st.opsDeliveries.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      st.opsDeliveries.set(key, {
        event_id: eventId,
        phase_seq: phaseSeq,
        channel,
        delivery_id: newUuid(),
        destination_ref: String(params[3]),
        status: "pending",
        lease_owner: null,
        lease_until: null,
        lease_token: null,
        next_at: this.toDate(params[4]),
        tries: 0,
        accepted_at: null,
        redacted_error: null,
      });
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unhandled SQL in Fake7BPostgresHarness: ${sql}`);
  }
}

const NOW = new Date("2026-12-15T12:00:00.000Z");
const CANONICAL_ID = "00000000-0000-4000-8000-000000000500";
const MATCH_ID = "00000000-0000-4000-8000-000000000501";
const USERS = [
  "00000000-0000-4000-8000-000000000101",
  "00000000-0000-4000-8000-000000000102",
  "00000000-0000-4000-8000-000000000103",
];
const EARLY_USER = "00000000-0000-4000-8000-000000000104";

function seedThreeCancelledScenario(
  harness: Fake7BPostgresHarness,
  options?: { evidenceVersion?: number; eligibilityState?: "applying" | "clear"; actualStartAt?: Date },
): void {
  const evidenceVersion = options?.evidenceVersion ?? 1;
  const eligibilityState = options?.eligibilityState ?? "applying";
  const actualStartAt = options?.actualStartAt ?? new Date("2026-12-15T11:20:00.000Z");
  harness.state.matches.set(MATCH_ID, {
    schema_version: 1,
    match_id: MATCH_ID,
    canonical_match_id: CANONICAL_ID,
    kickoff_at: "2026-12-15T11:00:00.000Z",
    period_anchor_at: "2026-12-15T11:00:00.000Z",
    match_status: "live",
    settlement_status: "pending",
    settled_result_version: 0,
    evidence_version: evidenceVersion,
    eligibility_state: eligibilityState,
    actual_kickoff_at: actualStartAt.toISOString(),
  });
  for (let i = 0; i < USERS.length; i += 1) {
    const pid = `00000000-0000-4000-8000-00000000060${i + 1}`;
    harness.state.predictions.set(pid, {
      prediction_id: pid,
      user_id: USERS[i],
      match_id: MATCH_ID,
      canonical_match_id: CANONICAL_ID,
      submitted_at: "2026-12-15T11:30:00.000Z",
      applied_result_version: 0,
      eligibility: "valid",
      evidence_version: 0,
    });
  }
  const earlyPid = "00000000-0000-4000-8000-000000000699";
  harness.state.predictions.set(earlyPid, {
    prediction_id: earlyPid,
    user_id: EARLY_USER,
    match_id: MATCH_ID,
    canonical_match_id: CANONICAL_ID,
    submitted_at: "2026-12-15T10:50:00.000Z",
    applied_result_version: 0,
    eligibility: "valid",
    evidence_version: 0,
  });
}

describe("R5-07 kickoff followup atomicity, cumulative summary & backfill", () => {
  it("persists cumulative count=3 on adjustment commit and preserves summary=3 when retrying after rebuild failure", async () => {
    const harness = new Fake7BPostgresHarness();
    const query = harness.queryFn();
    const store = new OpsStore(query, "test", "test");
    const repo = new InMemoryRepository();
    const actualStartAt = new Date("2026-12-15T11:20:00.000Z");
    seedThreeCancelledScenario(harness, { actualStartAt });
    await store.recordKickoffHeaderAndFollowupInTx(query, {
      canonical_match_id: CANONICAL_ID,
      evidence_version: 1,
      match_id: MATCH_ID,
      actual_start_at: actualStartAt,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-1",
      reason: "early_actual_start",
      operator: "system",
      now: NOW,
    });

    let failRebuild = true;
    const runtime: ActualStartRuntime = {
      store,
      repo,
      env: { FOOTBALL_ALERT_RECIPIENT: "ops@example.com" },
      rebuildAfterKickoff: async () => {
        if (failRebuild) throw new Error("rebuild failed");
      },
    };

    expect(await drainKickoffFollowupJobs(runtime, NOW)).toBe(0);
    const job = harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)!;
    expect(job.status).toBe("failed");
    expect(job.cancelled_count).toBe(3);
    expect(job.affected_user_ids).toEqual(USERS);
    expect(harness.state.matches.get(MATCH_ID)?.eligibility_state).toBe("applying");
    expect(harness.state.opsEvents.size).toBe(0);

    failRebuild = false;
    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 1_000))).toBe(1);
    expect(harness.state.matches.get(MATCH_ID)?.eligibility_state).toBe("clear");
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)?.status).toBe("completed");
    const events = [...harness.state.opsEvents.values()];
    expect(events).toHaveLength(1);
    expect(events[0]?.target).toBe(`${CANONICAL_ID}:v1`);
    expect(events[0]?.summary.cancelled_count).toBe(3);
    const deliveries = [...harness.state.opsDeliveries.values()];
    expect(deliveries).toHaveLength(2);
    expect(deliveries.map((d) => d.channel).sort()).toEqual(["email", "telegram"]);
  });

  it("rolls back clear+event+completion atomically when event or delivery creation fails, then succeeds on retry", async () => {
    const harness = new Fake7BPostgresHarness();
    const query = harness.queryFn();
    const store = new OpsStore(query, "test", "test");
    const repo = new InMemoryRepository();
    const actualStartAt = new Date("2026-12-15T11:20:00.000Z");
    seedThreeCancelledScenario(harness, { actualStartAt });
    await store.recordKickoffHeaderAndFollowupInTx(query, {
      canonical_match_id: CANONICAL_ID,
      evidence_version: 1,
      match_id: MATCH_ID,
      actual_start_at: actualStartAt,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-2",
      reason: "early_actual_start",
      operator: "system",
      now: NOW,
    });

    const runtime: ActualStartRuntime = {
      store,
      repo,
      env: {},
      rebuildAfterKickoff: async () => undefined,
    };

    // Fail during ops_event insert -> match MUST stay applying, 0 events/deliveries
    harness.onQuery = (sql) => {
      if (sql.startsWith("INSERT INTO \"test\".\"ops_event\"")) {
        throw new Error("ops_event write error");
      }
    };
    expect(await drainKickoffFollowupJobs(runtime, NOW)).toBe(0);
    expect(harness.state.matches.get(MATCH_ID)?.eligibility_state).toBe("applying");
    expect(harness.state.opsEvents.size).toBe(0);
    expect(harness.state.opsDeliveries.size).toBe(0);
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)?.status).toBe("failed");

    // Fail during ops_delivery insert -> ops_event + match clear MUST roll back together
    harness.onQuery = (sql) => {
      if (sql.startsWith("INSERT INTO \"test\".\"ops_delivery\"")) {
        throw new Error("ops_delivery write error");
      }
    };
    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 1_000))).toBe(0);
    expect(harness.state.matches.get(MATCH_ID)?.eligibility_state).toBe("applying");
    expect(harness.state.opsEvents.size).toBe(0);
    expect(harness.state.opsDeliveries.size).toBe(0);

    // Retry cleanly
    harness.onQuery = null;
    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 2_000))).toBe(1);
    expect(harness.state.matches.get(MATCH_ID)?.eligibility_state).toBe("clear");
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)?.status).toBe("completed");
    const events = [...harness.state.opsEvents.values()];
    expect(events).toHaveLength(1);
    expect(events[0]?.summary.cancelled_count).toBe(3);
    expect([...harness.state.opsDeliveries.values()].map((d) => `${d.channel}:${d.status}`).sort()).toEqual([
      "email:pending",
      "telegram:pending",
    ]);
  });

  it("backfills missing event & deliveries on legacy already_clear without resetting existing deliveries", async () => {
    const harness = new Fake7BPostgresHarness();
    const query = harness.queryFn();
    const store = new OpsStore(query, "test", "test");
    const repo = new InMemoryRepository();
    const actualStartAt = new Date("2026-12-15T11:20:00.000Z");
    seedThreeCancelledScenario(harness, { evidenceVersion: 1, eligibilityState: "clear", actualStartAt });
    for (let i = 0; i < USERS.length; i += 1) {
      const pid = `00000000-0000-4000-8000-00000000060${i + 1}`;
      const pred = harness.state.predictions.get(pid)!;
      pred.eligibility = "cancelled_early_start";
      pred.evidence_version = 1;
      harness.state.predictionAdjustments.set(`${pid}|1`, {
        prediction_id: pid,
        evidence_version: 1,
        before_eligibility: "valid",
        after_eligibility: "cancelled_early_start",
        applied_result_version: 0,
      });
    }
    await store.recordKickoffHeaderAndFollowupInTx(query, {
      canonical_match_id: CANONICAL_ID,
      evidence_version: 1,
      match_id: MATCH_ID,
      actual_start_at: actualStartAt,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-legacy",
      reason: "early_actual_start",
      operator: "system",
      now: NOW,
    });
    // Legacy state: job failed with cancelled_count=0 after match already became clear, and no ops_event yet
    const runtime: ActualStartRuntime = { store, repo, env: {} };
    expect(await drainKickoffFollowupJobs(runtime, NOW)).toBe(1);
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)?.status).toBe("completed");
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)?.cancelled_count).toBe(3);
    const events = [...harness.state.opsEvents.values()];
    expect(events).toHaveLength(1);
    expect(events[0]?.summary.cancelled_count).toBe(3);

    // Simulate post-completion replay where email was already accepted and telegram is missing
    const eventId = events[0]!.event_id;
    const emailDelivery = harness.state.opsDeliveries.get(`${eventId}|1|email`)!;
    emailDelivery.status = "accepted";
    emailDelivery.tries = 1;
    emailDelivery.accepted_at = NOW;
    harness.state.opsDeliveries.delete(`${eventId}|1|telegram`);
    const job = harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)!;
    job.status = "pending";
    job.finished_at = null;

    expect(await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 1_000))).toBe(1);
    expect([...harness.state.opsEvents.values()]).toHaveLength(1);
    expect(harness.state.opsDeliveries.get(`${eventId}|1|email`)).toMatchObject({
      status: "accepted",
      tries: 1,
      accepted_at: NOW,
    });
    expect(harness.state.opsDeliveries.get(`${eventId}|1|telegram`)).toMatchObject({
      status: "pending",
      tries: 0,
    });
  });

  it("refuses backfill for superseded old tasks, isolates newer evidence versions, and checks task lease owner", async () => {
    const harness = new Fake7BPostgresHarness();
    const query = harness.queryFn();
    const store = new OpsStore(query, "test", "test");
    const repo = new InMemoryRepository();
    const tV1 = new Date("2026-12-15T11:20:00.000Z");
    const tV2 = new Date("2026-12-15T10:45:00.000Z");
    seedThreeCancelledScenario(harness, { evidenceVersion: 1, eligibilityState: "applying", actualStartAt: tV1 });
    await store.recordKickoffHeaderAndFollowupInTx(query, {
      canonical_match_id: CANONICAL_ID,
      evidence_version: 1,
      match_id: MATCH_ID,
      actual_start_at: tV1,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-v1",
      reason: "early_actual_start",
      operator: "system",
      now: NOW,
    });

    const runtime: ActualStartRuntime = {
      store,
      repo,
      env: {},
      rebuildAfterKickoff: async () => undefined,
    };

    // v1 completes -> 1 event for v1 with count 3
    expect(await drainKickoffFollowupJobs(runtime, NOW)).toBe(1);
    expect([...harness.state.opsEvents.values()].map((e) => [e.target, e.summary.cancelled_count])).toEqual([
      [`${CANONICAL_ID}:v1`, 3],
    ]);

    // v2 arrives with earlier kickoff, cancelling EARLY_USER too (+1)
    const matchDoc = harness.state.matches.get(MATCH_ID)!;
    matchDoc.evidence_version = 2;
    matchDoc.eligibility_state = "applying";
    matchDoc.actual_kickoff_at = tV2.toISOString();
    await store.recordKickoffHeaderAndFollowupInTx(query, {
      canonical_match_id: CANONICAL_ID,
      evidence_version: 2,
      match_id: MATCH_ID,
      actual_start_at: tV2,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-v2",
      reason: "early_actual_start",
      operator: "system",
      now: new Date(NOW.getTime() + 1_000),
    });

    // Stale v1 task re-queued while match is already at v2 -> marked superseded, zero v1 backfill
    const v1Job = harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)!;
    v1Job.status = "failed";
    v1Job.finished_at = null;
    harness.state.opsEvents.clear();
    harness.state.opsDeliveries.clear();

    await drainKickoffFollowupJobs(runtime, new Date(NOW.getTime() + 2_000));
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|1`)?.status).toBe("superseded");
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|2`)?.status).toBe("completed");
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|2`)?.cancelled_count).toBe(1);
    const eventsAfterV2 = [...harness.state.opsEvents.values()];
    expect(eventsAfterV2).toHaveLength(1);
    expect(eventsAfterV2[0]?.target).toBe(`${CANONICAL_ID}:v2`);
    expect(eventsAfterV2[0]?.summary.cancelled_count).toBe(1);

    // Stale lease owner cannot complete a job claimed by another worker
    const v3Start = new Date("2026-12-15T10:30:00.000Z");
    matchDoc.evidence_version = 3;
    matchDoc.eligibility_state = "applying";
    matchDoc.actual_kickoff_at = v3Start.toISOString();
    await store.recordKickoffHeaderAndFollowupInTx(query, {
      canonical_match_id: CANONICAL_ID,
      evidence_version: 3,
      match_id: MATCH_ID,
      actual_start_at: v3Start,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-v3",
      reason: "early_actual_start",
      operator: "system",
      now: new Date(NOW.getTime() + 3_000),
    });
    const v3Job = await store.claimSpecificKickoffFollowupJob(CANONICAL_ID, 3, "owner-new", new Date(NOW.getTime() + 3_000));
    expect(v3Job).not.toBeNull();
    const staleOwnerResult = await executeKickoffFollowupJob(runtime, v3Job!, "owner-stale", new Date(NOW.getTime() + 3_000));
    expect(staleOwnerResult).toBe(false);
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|3`)?.status).toBe("running");
    expect(harness.state.kickoffFollowupJobs.get(`${CANONICAL_ID}|3`)?.lease_owner).toBe("owner-new");
  });

  it("confirmKickoff + runFullCancel reports cumulative cancelled_count on retry and deduplicates by version", async () => {
    const harness = new Fake7BPostgresHarness();
    const query = harness.queryFn();
    const store = new OpsStore(query, "test", "test");
    const repo = new InMemoryRepository();
    const actualStartAt = new Date("2026-12-15T11:20:00.000Z");
    seedThreeCancelledScenario(harness, { evidenceVersion: 0, eligibilityState: "clear" });

    const confirmInput = {
      match_id: MATCH_ID,
      actual_start_at: actualStartAt,
      timezone: "UTC",
      source: "bsd",
      evidence_ref: "ref-confirm",
      reason: "early_actual_start",
      operator: "system",
      expected_version: 0,
      now: NOW,
    };
    const first = await store.confirmKickoff(confirmInput);
    expect(first.ok).toBe(true);
    expect(first.cancelled_count).toBe(3);

    const retry = await store.confirmKickoff(confirmInput);
    expect(retry.ok).toBe(true);
    expect(retry.cancelled_count).toBe(3);

    const ops = createActualStartOps({
      store,
      repo,
      env: {},
      rebuildAfterKickoff: async () => undefined,
    });
    await ops.runFullCancel(confirmInput);
    expect(harness.state.matches.get(MATCH_ID)?.eligibility_state).toBe("clear");
    const events = [...harness.state.opsEvents.values()];
    expect(events).toHaveLength(1);
    expect(events[0]?.target).toBe(`${CANONICAL_ID}:v1`);
    expect(events[0]?.summary.cancelled_count).toBe(3);
  });
});
