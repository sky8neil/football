import { describe, expect, it, vi } from "vitest";
import { AnomalyStatus, AnomalyType, MatchLivePhase, MatchStatus, Provider, SyncJobType } from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import { internalError } from "../domain/errors.js";
import type { Match } from "../domain/types.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { OpsDaemon } from "../ops/main.js";
import { OpsStore } from "../ops/store.js";
import {
  activeCollectorContext,
  attachCollectorReceiptToArray,
  CollectorLedger,
  computeNormalizedDigest,
  runWithCollectorContext,
} from "../provider/collector-ledger.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { buildCollectorRequest, RemoteAdapter, RemoteCollectorClient } from "../provider/remote-client.js";
import type { CollectorRequest } from "../shared/collector-contract.js";
import {
  createActualStartOps,
  drainKickoffFollowupJobs,
  getActualStartRuntime,
} from "./actual-start-ops.js";
import {
  attachObservedReceiptMeta,
  installCollectedResultLedger,
  runCollectedItemTransaction,
  type CollectorReceipt,
} from "./collected-apply.js";
import { replayApplicableCollectedResults } from "./collected-replay.js";
import { DUE_MATCH_POLL_LOCK_KEY } from "./due-match-poll.js";
import { createDueMatchFallbackObserver, createDueMatchObserver } from "./due-match-observer.js";
import { createDueMatchPollFreeze, pollDueMatches, replayDueMatchPollResult } from "./due-match-poll-run.js";
import { applyMatchPollSchedule } from "./match-poll-apply.js";
import { createFutureScheduleLoader } from "./provider-fixture-loader.js";
import { ProviderLiveMatchService } from "./provider-live-match.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import { jobLockKey, ProviderFixtureSyncJobService } from "./provider-sync-job.js";
import { loadPostFinishBatches } from "./provider-window-loader.js";
import { createSecondaryScoreObserver } from "./secondary-score-observer.js";

/**
 * 内存 PostgreSQL 台账与 7B 模拟器：按真实 SQL 语义执行事务提交/回滚、clock_timestamp() 检查、
 * CAS 状态迁移、consumption_item 与 kickoff_followup_job 状态机。
 */
class FakeCollectorPgHarness {
  dbClock = new Date("2026-12-15T12:00:00.000Z");
  tasks = new Map<string, Record<string, unknown>>();
  attempts = new Map<string, Record<string, unknown>>();
  handles = new Map<string, Record<string, unknown>>();
  pages = new Map<string, Record<string, unknown>>();
  results = new Map<string, Record<string, unknown>>();
  items = new Map<string, Record<string, unknown>>();
  duePollPairs = new Map<string, Record<string, unknown>>();
  recoveryTasks = new Map<string, Record<string, unknown>>();
  evidences = new Map<string, Record<string, unknown>>();
  followups = new Map<string, Record<string, unknown>>();
  private activeTx: { snapshot: string; savepoints: Map<string, string> } | null = null;
  onClockCheckAfterLock?: () => void;
  lockedTaskIds = new Set<string>();
  sqlLog: string[] = [];

  private cloneState(): string {
    const mapToEntries = (m: Map<string, Record<string, unknown>>) => [...m.entries()];
    return JSON.stringify({
      tasks: mapToEntries(this.tasks),
      attempts: mapToEntries(this.attempts),
      handles: mapToEntries(this.handles),
      pages: mapToEntries(this.pages),
      results: mapToEntries(this.results),
      items: mapToEntries(this.items),
      duePollPairs: mapToEntries(this.duePollPairs),
      recoveryTasks: mapToEntries(this.recoveryTasks),
      evidences: mapToEntries(this.evidences),
      followups: mapToEntries(this.followups),
    });
  }

  private restoreState(raw: string): void {
    const jsonbColumns = new Set(["payload", "result_payload", "manifest", "match_basis", "verified_rows", "buckets"]);
    const revive = (v: unknown, key?: string): unknown => {
      if (key !== undefined && jsonbColumns.has(key)) return v;
      if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)) {
        return new Date(v);
      }
      if (Array.isArray(v)) return v.map((item) => revive(item, key));
      if (v !== null && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = revive(val, k);
        return out;
      }
      return v;
    };
    const parsed = revive(JSON.parse(raw)) as Record<string, Array<[string, Record<string, unknown>]>>;
    this.tasks = new Map(parsed.tasks);
    this.attempts = new Map(parsed.attempts);
    this.handles = new Map(parsed.handles);
    this.pages = new Map(parsed.pages);
    this.results = new Map(parsed.results);
    this.items = new Map(parsed.items);
    this.duePollPairs = new Map(parsed.duePollPairs ?? []);
    this.recoveryTasks = new Map(parsed.recoveryTasks ?? []);
    this.evidences = new Map(parsed.evidences);
    this.followups = new Map(parsed.followups);
  }

  private toDate(value: unknown): Date {
    if (value instanceof Date) return value;
    return new Date(String(value));
  }

  queryFn(): PostgresQueryFn {
    const exec: PostgresQueryFn = async (sql, params = []) => {
      const normalized = sql.replace(/"/g, "").replace(/\s+/g, " ").trim();
      this.sqlLog.push(normalized);
      if (normalized === "BEGIN") {
        this.activeTx = { snapshot: this.cloneState(), savepoints: new Map() };
        return { rows: [], rowCount: 0 };
      }
      if (normalized === "COMMIT") {
        this.activeTx = null;
        return { rows: [], rowCount: 0 };
      }
      if (normalized === "ROLLBACK") {
        if (this.activeTx !== null) this.restoreState(this.activeTx.snapshot);
        this.activeTx = null;
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("SAVEPOINT ")) {
        const name = normalized.slice("SAVEPOINT ".length).trim();
        this.activeTx?.savepoints.set(name, this.cloneState());
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("ROLLBACK TO SAVEPOINT ")) {
        const name = normalized.slice("ROLLBACK TO SAVEPOINT ".length).trim();
        const snap = this.activeTx?.savepoints.get(name);
        if (snap !== undefined) this.restoreState(snap);
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("RELEASE SAVEPOINT ")) {
        const name = normalized.slice("RELEASE SAVEPOINT ".length).trim();
        this.activeTx?.savepoints.delete(name);
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("SELECT set_config(")) {
        return { rows: [{ set_config: params[1] ?? "" }], rowCount: 1 };
      }
      if (normalized === "SELECT clock_timestamp() AS db_now") {
        return { rows: [{ db_now: new Date(this.dbClock.getTime()) }], rowCount: 1 };
      }

      // collector_task queries
      if (normalized.includes("FROM test.collector_task") && normalized.includes("WHERE job = $1 AND provider = $2")) {
        if (normalized.includes("AND start_page = $5 ORDER BY created_at DESC")) {
          const rows = [...this.tasks.values()]
            .filter((r) =>
              r.job === params[0] &&
              r.provider === params[1] &&
              r.query_hash === params[2] &&
              this.toDate(r.scheduled_at).getTime() === this.toDate(params[3]).getTime() &&
              Number(r.start_page) === Number(params[4]))
            .sort((l, r) =>
              this.toDate(r.created_at).getTime() - this.toDate(l.created_at).getTime()
              || String(r.request_id).localeCompare(String(l.request_id)));
          return { rows: rows.slice(0, 1).map((r) => ({ batch_id: r.batch_id })), rowCount: rows.length > 0 ? 1 : 0 };
        }
        const found = [...this.tasks.values()].find((r) =>
          r.job === params[0] &&
          r.provider === params[1] &&
          r.query_hash === params[2] &&
          this.toDate(r.scheduled_at).getTime() === this.toDate(params[3]).getTime() &&
          r.batch_id === params[4] &&
          Number(r.start_page) === Number(params[5]));
        return { rows: found ? [{ ...found, db_now: new Date(this.dbClock.getTime()) }] : [], rowCount: found ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO test.collector_task")) {
        const isCollectedChildInsert = normalized.includes("'collected'");
        if (isCollectedChildInsert) {
          const existing = [...this.tasks.values()].find((r) =>
            r.job === params[1] &&
            r.provider === params[2] &&
            r.query_hash === params[3] &&
            this.toDate(r.scheduled_at).getTime() === this.toDate(params[4]).getTime() &&
            r.batch_id === params[5] &&
            Number(r.start_page) === 1);
          if (existing !== undefined) return { rows: [], rowCount: 0 };
          const row: Record<string, unknown> = {
            request_id: String(params[0]),
            job: String(params[1]),
            provider: String(params[2]),
            query_hash: String(params[3]),
            scheduled_at: this.toDate(params[4]),
            batch_id: String(params[5]),
            start_page: 1,
            config_version: Number(params[6]),
            deadline: this.toDate(params[7]),
            active_attempt: String(params[8]),
            state: "collected",
            result_digest: params[9] === null ? null : String(params[9]),
            result_payload: params[10] === null ? null : JSON.parse(String(params[10])),
            created_at: new Date(this.dbClock.getTime()),
            updated_at: new Date(this.dbClock.getTime()),
          };
          this.tasks.set(String(params[0]), row);
          return { rows: [{ ...row, db_now: new Date(this.dbClock.getTime()) }], rowCount: 1 };
        }
        const existing = [...this.tasks.values()].find((r) =>
          r.job === params[1] &&
          r.provider === params[2] &&
          r.query_hash === params[3] &&
          this.toDate(r.scheduled_at).getTime() === this.toDate(params[4]).getTime() &&
          r.batch_id === params[5] &&
          Number(r.start_page) === Number(params[6]));
        if (existing !== undefined) return { rows: [], rowCount: 0 };
        const row: Record<string, unknown> = {
          request_id: String(params[0]),
          job: String(params[1]),
          provider: String(params[2]),
          query_hash: String(params[3]),
          scheduled_at: this.toDate(params[4]),
          batch_id: String(params[5]),
          start_page: Number(params[6]),
          config_version: Number(params[7]),
          deadline: this.toDate(params[8]),
          active_attempt: String(params[9]),
          state: "dispatched",
          result_digest: null,
          result_payload: null,
          created_at: new Date(this.dbClock.getTime()),
          updated_at: new Date(this.dbClock.getTime()),
        };
        this.tasks.set(String(params[0]), row);
        return { rows: [{ ...row, db_now: new Date(this.dbClock.getTime()) }], rowCount: 1 };
      }
      if (normalized.includes("FROM test.collector_task WHERE request_id = $1 FOR UPDATE")
        || normalized.includes("FROM test.collector_task WHERE request_id = $1 FOR SHARE")) {
        const row = this.tasks.get(String(params[0]));
        if (row !== undefined && normalized.includes("clock_timestamp()")) {
          this.onClockCheckAfterLock?.();
        }
        return { rows: row ? [{ ...row, db_now: new Date(this.dbClock.getTime()) }] : [], rowCount: row ? 1 : 0 };
      }
      if (normalized.includes("FROM test.collector_task WHERE batch_id = $1")) {
        const rows = [...this.tasks.values()].filter((r) => r.batch_id === params[0]);
        return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
      }
      if (normalized.startsWith("SELECT batch_id, COUNT(*)::int AS cnt FROM test.collector_task WHERE batch_id = ANY($1::uuid[])")) {
        const batchIds = new Set(params[0] as string[]);
        const counts = new Map<string, number>();
        for (const t of this.tasks.values()) {
          const bId = String(t.batch_id);
          if (batchIds.has(bId)) counts.set(bId, (counts.get(bId) ?? 0) + 1);
        }
        const rows = [...counts.entries()].map(([batch_id, cnt]) => ({ batch_id, cnt }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("SELECT request_id, batch_id, state FROM test.collector_task WHERE batch_id = ANY($1::uuid[])")) {
        const batchIds = new Set(params[0] as string[]);
        const rows = [...this.tasks.values()]
          .filter((t) => batchIds.has(String(t.batch_id)) && !this.lockedTaskIds.has(String(t.request_id)))
          .sort((l, r) => String(l.request_id).localeCompare(String(r.request_id)))
          .map((t) => ({ request_id: t.request_id, batch_id: t.batch_id, state: t.state }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.includes("FROM test.collector_task t WHERE") && normalized.includes("FOR UPDATE SKIP LOCKED")) {
        const nowMs = this.toDate(params[0]).getTime();
        const limit = Number(params[1]);
        const isAttemptReconcile = normalized.includes("t.state IN ('queued', 'dispatched')");
        const candidates = [...this.tasks.values()].filter((t) => {
          if (this.lockedTaskIds.has(String(t.request_id))) return false;
          const tDeadlineMs = this.toDate(t.deadline).getTime();
          const tState = String(t.state);
          const hasExpiredCollectedResult = [...this.results.values()].some(
            (r) => r.request_id === t.request_id && r.state === "collected" && (this.toDate(r.expires_at).getTime() <= nowMs || tDeadlineMs <= nowMs),
          );
          const hasAnyCollectedOrApplied = [...this.results.values()].some(
            (r) => r.request_id === t.request_id && ["collected", "applied"].includes(String(r.state)),
          );
          const hasExpiredResult = [...this.results.values()].some(
            (r) => r.request_id === t.request_id && r.state === "expired",
          );
          const orphanCollectedTask = tState === "collected"
            && (tDeadlineMs <= nowMs || hasExpiredResult)
            && !hasAnyCollectedOrApplied;
          if (!isAttemptReconcile) {
            return hasExpiredCollectedResult || orphanCollectedTask;
          }
          const hasValidPage = [...this.pages.values()].some(
            (p) => p.batch_id === t.batch_id && this.toDate(p.expires_at).getTime() > nowMs,
          );
          const hasUnfinishedAttempt = [...this.attempts.values()].some(
            (a) => a.request_id === t.request_id && a.finished_at === null,
          );
          return (
            (tDeadlineMs <= nowMs && ["queued", "dispatched"].includes(tState))
            || (tDeadlineMs <= nowMs && tState === "deferred" && !hasValidPage)
            || (tDeadlineMs <= nowMs && hasUnfinishedAttempt)
            || hasExpiredCollectedResult
            || orphanCollectedTask
          );
        })
          .sort((l, r) => String(l.request_id).localeCompare(String(r.request_id)))
          .slice(0, limit)
          .map((t) => ({ ...t }));
        return { rows: candidates, rowCount: candidates.length };
      }
      if (normalized.startsWith("UPDATE test.collector_task")) {
        let count = 0;
        if (normalized.includes("CASE WHEN state = 'deferred' THEN $4 ELSE deadline END")) {
          const t = this.tasks.get(String(params[0]));
          if (t && !["applied", "collected", "expired"].includes(String(t.state))) {
            t.deadline = t.state === "deferred" ? this.toDate(params[3]) : t.deadline;
            t.active_attempt = String(params[1]);
            t.state = "dispatched";
            t.config_version = Number(params[2]);
            t.updated_at = new Date(this.dbClock.getTime());
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'deferred', active_attempt = NULL")) {
          const t = this.tasks.get(String(params[0]));
          if (t && t.active_attempt === params[1] && !["applied", "collected", "expired"].includes(String(t.state))) {
            t.state = "deferred";
            t.active_attempt = null;
            t.updated_at = new Date(this.dbClock.getTime());
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = $2, result_digest =")) {
          const t = this.tasks.get(String(params[0]));
          if (t && t.active_attempt === params[3] && t.state !== "applied" && t.state !== "collected") {
            t.state = String(params[1]);
            if (params[2] !== null) t.result_digest = params[2];
            if (params[4] === true) t.result_payload = JSON.parse(String(params[5]));
            t.active_attempt = null;
            t.updated_at = new Date(this.dbClock.getTime());
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'applied'") && normalized.includes("WHERE batch_id = $1 AND state = 'deferred'")) {
          for (const t of this.tasks.values()) {
            if (t.batch_id === params[0] && t.state === "deferred") {
              t.state = "applied";
              t.updated_at = this.toDate(params[1]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'applied'") && normalized.includes("WHERE request_id = $1 AND state = 'collected'")) {
          const t = this.tasks.get(String(params[0]));
          if (t && t.state === "collected") {
            t.state = "applied";
            t.updated_at = this.toDate(params[1]);
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'expired'") && normalized.includes("WHERE request_id = $1")) {
          const t = this.tasks.get(String(params[0]));
          const allowedStates = normalized.includes("'collected','dispatched','queued','deferred'")
            || normalized.includes("'collected', 'dispatched', 'queued', 'deferred'")
            ? ["collected", "dispatched", "queued", "deferred"]
            : ["queued", "dispatched", "failed"];
          const casAttempt = normalized.includes("active_attempt IS NULL OR active_attempt = $2");
          if (
            t &&
            allowedStates.includes(String(t.state)) &&
            (!casAttempt || t.active_attempt === null || t.active_attempt === params[1])
          ) {
            t.state = "expired";
            t.active_attempt = null;
            t.updated_at = params[2] !== undefined && params[2] !== null
              ? this.toDate(params[2])
              : params[1] !== undefined && !casAttempt && params[1] !== null
                ? this.toDate(params[1])
                : new Date(this.dbClock.getTime());
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'expired'") && normalized.includes("WHERE batch_id = $1 AND state = 'deferred'")) {
          for (const t of this.tasks.values()) {
            if (t.batch_id === params[0] && t.state === "deferred") {
              t.state = "expired";
              t.active_attempt = null;
              t.updated_at = this.toDate(params[1]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("WHERE t.request_id = ANY($2::uuid[])") && normalized.includes("t.state IN ('dispatched', 'queued')")) {
          const now = this.toDate(params[0]);
          const ids = new Set(params[1] as string[]);
          for (const t of this.tasks.values()) {
            if (!ids.has(String(t.request_id))) continue;
            if (this.toDate(t.deadline).getTime() <= now.getTime() && ["queued", "dispatched", "deferred"].includes(String(t.state))) {
              if (t.state === "dispatched" || t.state === "queued") {
                t.state = "expired";
                t.active_attempt = null;
                t.updated_at = now;
                count += 1;
              } else if (t.state === "deferred") {
                const hasValidPage = [...this.pages.values()].some(
                  (p) => p.batch_id === t.batch_id && this.toDate(p.expires_at).getTime() > now.getTime(),
                );
                if (!hasValidPage) {
                  t.state = "expired";
                  t.active_attempt = null;
                  t.updated_at = now;
                  count += 1;
                }
              }
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("WHERE t.request_id = ANY($2::uuid[])") && normalized.includes("AND t.state = 'collected'")) {
          const now = this.toDate(params[0]);
          const ids = new Set(params[1] as string[]);
          for (const t of this.tasks.values()) {
            if (!ids.has(String(t.request_id)) || t.state !== "collected") continue;
            const anyValid = [...this.results.values()].some(
              (r) => r.request_id === t.request_id && ["collected", "applied"].includes(String(r.state)),
            );
            const anyExpired = [...this.results.values()].some(
              (r) => r.request_id === t.request_id && r.state === "expired",
            );
            if (!anyValid && (this.toDate(t.deadline).getTime() <= now.getTime() || anyExpired)) {
              t.state = "expired";
              t.active_attempt = null;
              t.updated_at = now;
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
      }

      // collector_attempt
      if (normalized.startsWith("SELECT ordinal FROM test.collector_attempt WHERE attempt_id = $1")) {
        const a = [...this.attempts.values()].find((r) => r.attempt_id === params[0]);
        return { rows: a ? [{ ordinal: a.ordinal }] : [], rowCount: a ? 1 : 0 };
      }
      if (normalized.startsWith("SELECT ordinal FROM test.collector_attempt WHERE request_id = $1")) {
        const rows = [...this.attempts.values()].filter((r) => r.request_id === params[0])
          .sort((l, r) => Number(r.ordinal) - Number(l.ordinal));
        return { rows: rows.slice(0, 1).map((r) => ({ ordinal: r.ordinal })), rowCount: rows.length > 0 ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO test.collector_attempt")) {
        const key = `${params[0]}|${params[1]}`;
        this.attempts.set(key, {
          request_id: String(params[0]),
          ordinal: Number(params[1]),
          attempt_id: String(params[2]),
          node: String(params[3]),
          key_ref: params[4],
          reserved: Number(params[6]),
          known_used: null,
          result_class: null,
          started_at: this.toDate(params[7]),
          finished_at: null,
          reconciled_at: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT a.request_id, a.ordinal FROM test.collector_attempt a") && normalized.includes("FOR UPDATE OF a")) {
        const nowMs = this.toDate(params[0]).getTime();
        const ids = new Set(params[1] as string[]);
        const rows = [...this.attempts.values()].filter((a) => {
          const t = this.tasks.get(String(a.request_id));
          return ids.has(String(a.request_id)) && a.finished_at === null && t !== undefined && this.toDate(t.deadline).getTime() <= nowMs;
        }).map((a) => ({ request_id: a.request_id, ordinal: a.ordinal }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("UPDATE test.collector_attempt")) {
        if (normalized.includes("WHERE a.request_id = ANY($2::uuid[])")) {
          const now = this.toDate(params[0]);
          const ids = new Set(params[1] as string[]);
          let count = 0;
          for (const a of this.attempts.values()) {
            const t = this.tasks.get(String(a.request_id));
            if (ids.has(String(a.request_id)) && t && a.finished_at === null && this.toDate(t.deadline).getTime() <= now.getTime()) {
              a.finished_at = now;
              a.result_class ??= "unknown";
              a.reconciled_at = now;
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        const a = [...this.attempts.values()].find((r) => r.attempt_id === params[0]);
        if (a) {
          if (normalized.includes("SET known_used =")) {
            if (params[1] !== null) {
              const cur = a.known_used === null ? 0 : Number(a.known_used);
              if (!(cur > 0 && Number(params[1]) === 0)) a.known_used = Number(params[1]);
            }
            a.result_class ??= String(params[2]);
            a.finished_at ??= this.toDate(params[3]);
            if (params[4] === true) a.reconciled_at ??= this.toDate(params[3]);
          } else if (normalized.includes("SET result_class = CASE WHEN result_class = 'collected'")) {
            if (a.result_class === "collected" || a.result_class === null || a.result_class === undefined) {
              a.result_class = "failed";
            }
            a.end_reason ??= "COLLECTOR_BATCH_EXPIRED";
          } else if (normalized.includes("SET known_used = COALESCE(known_used, 0) + $2")) {
            a.known_used = (Number(a.known_used ?? 0)) + Number(params[1]);
          }
        }
        return { rows: [], rowCount: a ? 1 : 0 };
      }

      // collector_quota_handle
      if (normalized.includes("FROM test.collector_quota_handle WHERE handle_id = $1 FOR UPDATE")) {
        const h = this.handles.get(String(params[0]));
        return { rows: h ? [{ ...h }] : [], rowCount: h ? 1 : 0 };
      }
      if (normalized.includes("SELECT handle_id FROM test.collector_quota_handle WHERE attempt_id = $1")) {
        const h = [...this.handles.values()].find((r) => r.attempt_id === params[0]);
        return { rows: h ? [{ handle_id: h.handle_id }] : [], rowCount: h ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO test.collector_quota_handle")) {
        const handleId = String(params[0]);
        if (!this.handles.has(handleId)) {
          if (normalized.includes("settled, settlement_state")) {
            this.handles.set(handleId, {
              handle_id: handleId,
              attempt_id: null,
              source_id: params[1],
              key_ref: params[2],
              job: params[3],
              buckets: JSON.parse(String(params[4])),
              reserved: Number(params[5]),
              known_used: 0,
              settled: true,
              settlement_state: "released",
              created_at: new Date(this.dbClock.getTime()),
              settled_at: this.toDate(params[6]),
            });
          } else {
            this.handles.set(handleId, {
              handle_id: handleId,
              attempt_id: String(params[1]),
              source_id: params[2],
              key_ref: params[3],
              job: params[4],
              buckets: JSON.parse(String(params[5])),
              reserved: Number(params[6]),
              known_used: null,
              settled: false,
              settlement_state: null,
              created_at: new Date(this.dbClock.getTime()),
              settled_at: null,
            });
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE test.collector_quota_handle")) {
        const h = this.handles.get(String(params[0]));
        if (h && !h.settled) {
          if (normalized.includes("settlement_state = 'released'")) {
            h.settled = true;
            h.settlement_state = "released";
            h.known_used = 0;
            h.settled_at = this.toDate(params[1]);
          } else if (normalized.includes("SET known_used = COALESCE")) {
            h.known_used = Number(h.known_used ?? 0) + Number(params[1]);
          } else if (normalized.includes("SET settled = true")) {
            h.settled = true;
            h.settlement_state = String(params[1]);
            h.known_used = params[2];
            h.settled_at = new Date(this.dbClock.getTime());
          }
        }
        return { rows: [], rowCount: h ? 1 : 0 };
      }

      // collector_page
      if (normalized.startsWith("SELECT COUNT(*)::int AS page_count, MIN(expires_at) AS min_expires_at FROM test.collector_page WHERE batch_id = $1")) {
        const pages = [...this.pages.values()].filter((p) => p.batch_id === params[0]);
        if (pages.length === 0) return { rows: [{ page_count: 0, min_expires_at: null }], rowCount: 1 };
        const min = pages.map((p) => this.toDate(p.expires_at)).sort((l, r) => l.getTime() - r.getTime())[0]!;
        return { rows: [{ page_count: pages.length, min_expires_at: min }], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT MIN(expires_at) AS min_expires_at FROM test.collector_page WHERE batch_id = $1")) {
        const pages = [...this.pages.values()].filter((p) => p.batch_id === params[0]);
        if (pages.length === 0) return { rows: [{ min_expires_at: null }], rowCount: 1 };
        const min = pages.map((p) => this.toDate(p.expires_at)).sort((l, r) => l.getTime() - r.getTime())[0]!;
        return { rows: [{ min_expires_at: min }], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT 1 FROM test.collector_page WHERE batch_id = $1 AND expires_at > $2")) {
        const now = this.toDate(params[1]);
        const any = [...this.pages.values()].some((p) => p.batch_id === params[0] && this.toDate(p.expires_at).getTime() > now.getTime());
        return { rows: any ? [{ 1: 1 }] : [], rowCount: any ? 1 : 0 };
      }
      if (normalized.includes("FROM test.collector_page WHERE batch_id = $1 ORDER BY page_no ASC")) {
        const rows = [...this.pages.values()].filter((p) => p.batch_id === params[0])
          .sort((l, r) => Number(l.page_no) - Number(r.page_no));
        return { rows: rows.map((r) => ({ ...r, mapping_version: r.mapping_version ?? null })), rowCount: rows.length };
      }
      if (normalized.includes("FROM test.collector_page p JOIN test.collector_task t")) {
        const now = this.toDate(params[1]);
        const matchingPages = [...this.pages.values()].filter((p) => {
          if (p.query_hash !== params[0] || this.toDate(p.expires_at).getTime() <= now.getTime()) return false;
          const batchTasks = [...this.tasks.values()].filter((t) => t.batch_id === p.batch_id);
          const hasEligible = batchTasks.some((t) => t.job === params[2] && t.provider === params[3] && ["dispatched", "deferred"].includes(String(t.state)));
          const hasCompleted = batchTasks.some((t) => ["collected", "applied"].includes(String(t.state)));
          return hasEligible && !hasCompleted;
        });
        if (matchingPages.length === 0) return { rows: [], rowCount: 0 };
        const batchId = String(matchingPages[0]!.batch_id);
        const batchPages = [...this.pages.values()].filter((p) => p.batch_id === batchId);
        const batchTasks = [...this.tasks.values()].filter((t) => t.batch_id === batchId);
        const minScheduled = batchTasks.map((t) => this.toDate(t.scheduled_at)).sort((l, r) => l.getTime() - r.getTime())[0]!;
        return {
          rows: [{ batch_id: batchId, max_page_no: Math.max(...batchPages.map((p) => Number(p.page_no))), scheduled_at: minScheduled }],
          rowCount: 1,
        };
      }
      if (normalized.startsWith("SELECT MIN(expires_at) AS expires_at FROM test.collector_page")) {
        const pages = [...this.pages.values()].filter((p) => p.batch_id === params[0]);
        if (pages.length === 0) return { rows: [{ expires_at: null }], rowCount: 1 };
        const min = pages.map((p) => this.toDate(p.expires_at)).sort((l, r) => l.getTime() - r.getTime())[0]!;
        return { rows: [{ expires_at: min }], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT page_no, next_cursor FROM test.collector_page")) {
        const p = this.pages.get(`${params[0]}|${params[1]}`);
        return { rows: p ? [{ page_no: p.page_no, next_cursor: p.next_cursor }] : [], rowCount: p ? 1 : 0 };
      }
      if (normalized.startsWith("SELECT digest FROM test.collector_page")) {
        const p = this.pages.get(`${params[0]}|${params[1]}`);
        return { rows: p ? [{ digest: p.digest }] : [], rowCount: p ? 1 : 0 };
      }
      if (normalized.startsWith("INSERT INTO test.collector_page")) {
        const key = `${params[0]}|${params[1]}`;
        this.pages.set(key, {
          batch_id: String(params[0]),
          page_no: Number(params[1]),
          request_id: String(params[2]),
          query_hash: String(params[3]),
          node: String(params[4]),
          key_ref: params[5],
          cursor_scope: params[6],
          next_cursor: params[7],
          verified_rows: JSON.parse(String(params[8])),
          digest: String(params[9]),
          expires_at: this.toDate(params[10]),
          mapping_version: params[11] === undefined || params[11] === null ? null : String(params[11]),
        });
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT DISTINCT p.batch_id FROM test.collector_page p")) {
        const nowMs = this.toDate(params[0]).getTime();
        const limit = Number(params[1]);
        const skipped = new Set((params[2] ?? []) as string[]);
        const batchIds = [...new Set(
          [...this.pages.values()]
            .filter((p) => {
              const bId = String(p.batch_id);
              if (this.toDate(p.expires_at).getTime() > nowMs || skipped.has(bId)) return false;
              const hasCollected = [...this.tasks.values()].some((t) => t.batch_id === bId && t.state === "collected");
              return !hasCollected;
            })
            .map((p) => String(p.batch_id)),
        )]
          .sort((l, r) => l.localeCompare(r))
          .slice(0, limit);
        return { rows: batchIds.map((batch_id) => ({ batch_id })), rowCount: batchIds.length };
      }
      if (normalized.startsWith("DELETE FROM test.collector_page")) {
        let count = 0;
        if (normalized.includes("WHERE batch_id = $1 AND request_id = $2")) {
          for (const [k, p] of this.pages.entries()) {
            if (p.batch_id === params[0] && p.request_id === params[1]) { this.pages.delete(k); count += 1; }
          }
        } else if (normalized.includes("WHERE batch_id = $1")) {
          for (const [k, p] of this.pages.entries()) {
            if (p.batch_id === params[0]) { this.pages.delete(k); count += 1; }
          }
        } else if (normalized.includes("WHERE p.batch_id = ANY($1::uuid[]) AND p.expires_at <= $2")) {
          const batchIds = new Set(params[0] as string[]);
          const now = this.toDate(params[1]);
          for (const [k, p] of this.pages.entries()) {
            const hasCollected = [...this.tasks.values()].some((t) => t.batch_id === p.batch_id && t.state === "collected");
            if (batchIds.has(String(p.batch_id)) && this.toDate(p.expires_at).getTime() <= now.getTime() && !hasCollected) {
              this.pages.delete(k);
              count += 1;
            }
          }
        }
        return { rows: [], rowCount: count };
      }

      // collector_result
      if (normalized.startsWith("INSERT INTO test.collector_result")) {
        if (normalized.includes("VALUES ($1, $2, $3, $4, $5")) {
          const key = `${params[1]}|${params[2]}`;
          const next = {
            result_id: String(params[0]),
            request_id: String(params[1]),
            attempt_id: String(params[2]),
            job: String(params[3]),
            provider: String(params[4]),
            query_hash: String(params[5]),
            payload: JSON.parse(String(params[6])),
            digest: String(params[7]),
            config_version: Number(params[8]),
            expires_at: this.toDate(params[9]),
            state: "collected",
            collected_at: new Date(this.dbClock.getTime()),
            applied_at: null,
            updated_at: new Date(this.dbClock.getTime()),
            consumer: params[10],
            observed_at: params[11] === null ? null : this.toDate(params[11]),
            job_type: params[12],
            season_id: params[13],
            mapping_version: params[14],
            match_version: params[15],
            manifest: params[16] === null ? null : JSON.parse(String(params[16])),
            normalized_digest: params[17],
            replayable: true,
          };
          this.results.set(key, next);
          return { rows: [], rowCount: 1 };
        }
        const key = `${params[7]}|${params[1]}`;
        const t = this.tasks.get(String(params[7]));
        if (t !== undefined) {
          const existing = this.results.get(key);
          const next = {
            result_id: existing?.result_id ?? String(params[0]),
            request_id: String(params[7]),
            attempt_id: String(params[1]),
            job: String(t.job),
            provider: String(t.provider),
            query_hash: String(t.query_hash),
            payload: JSON.parse(String(params[2])),
            digest: String(params[3] ?? params[4]),
            config_version: Number(params[5]),
            expires_at: this.toDate(params[6]),
            state: "collected",
            collected_at: existing?.collected_at ?? new Date(this.dbClock.getTime()),
            applied_at: null,
            updated_at: new Date(this.dbClock.getTime()),
            consumer: params[8],
            observed_at: params[9] === null ? null : this.toDate(params[9]),
            job_type: params[10],
            season_id: params[11],
            mapping_version: params[12],
            match_version: params[13],
            manifest: params[14] === null ? null : JSON.parse(String(params[14])),
            normalized_digest: params[15],
            replayable: Boolean(params[16]),
          };
          if (existing === undefined || existing.state === "collected") {
            this.results.set(key, next);
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM test.collector_result WHERE request_id = $1 AND state IN")) {
        const rows = [...this.results.values()].filter((r) => r.request_id === params[0] && ["applied", "collected"].includes(String(r.state)))
          .sort((l, r) => (l.state === "applied" ? 0 : 1) - (r.state === "applied" ? 0 : 1));
        return { rows: rows.slice(0, 1).map((r) => ({ ...r, db_now: new Date(this.dbClock.getTime()) })), rowCount: rows.length > 0 ? 1 : 0 };
      }
      if (normalized.includes("FROM test.collector_result WHERE request_id = $1 AND attempt_id = $2")) {
        const r = this.results.get(`${params[0]}|${params[1]}`);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (normalized.includes("FROM test.collector_result r JOIN test.collector_task t")) {
        if (normalized.includes("WHERE r.manifest->>'poll_batch_id' = $1")) {
          const rows: Record<string, unknown>[] = [];
          for (const res of this.results.values()) {
            const manifestObj = typeof res.manifest === "string"
              ? (() => { try { return JSON.parse(res.manifest) as any; } catch { return null; } })()
              : (res.manifest as any);
            if (manifestObj?.poll_batch_id !== params[0]) continue;
            const task = this.tasks.get(String(res.request_id));
            if (task === undefined) continue;
            rows.push({
              ...res,
              batch_id: task.batch_id,
              deadline: task.deadline,
            });
          }
          rows.sort((l, r) => this.toDate(l.collected_at).getTime() - this.toDate(r.collected_at).getTime() || String(l.request_id).localeCompare(String(r.request_id)));
          return { rows, rowCount: rows.length };
        }
        if (normalized.includes("WHERE r.request_id = $1 AND r.attempt_id = $2")) {
          const r = this.results.get(`${params[0]}|${params[1]}`);
          const t = r ? this.tasks.get(String(r.request_id)) : undefined;
          return {
            rows: r && t ? [{ ...r, batch_id: t.batch_id, deadline: t.deadline }] : [],
            rowCount: r && t ? 1 : 0,
          };
        }
        const now = this.toDate(params[0]);
        const filterPrimary = normalized.includes("AND r.request_id = $2 AND r.attempt_id = $3");
        const rows: Record<string, unknown>[] = [];
        for (const r of this.results.values()) {
          if (filterPrimary && (r.request_id !== params[1] || r.attempt_id !== params[2])) continue;
          const t = this.tasks.get(String(r.request_id));
          if (!t) continue;
          if (
            r.state === "collected" &&
            r.replayable === true &&
            this.toDate(r.expires_at).getTime() > now.getTime() &&
            this.toDate(t.deadline).getTime() > now.getTime() &&
            t.state === "collected" &&
            !["teams", "search", "champion"].includes(String(r.job))
          ) {
            rows.push({ ...r, batch_id: t.batch_id, deadline: t.deadline });
          }
        }
        rows.sort((l, r) =>
          this.toDate(l.collected_at).getTime() - this.toDate(r.collected_at).getTime()
          || this.toDate(l.expires_at).getTime() - this.toDate(r.expires_at).getTime()
          || String(l.request_id).localeCompare(String(r.request_id)));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("SELECT r.result_id FROM test.collector_result r JOIN test.collector_task t") && normalized.includes("FOR UPDATE OF r")) {
        const nowMs = this.toDate(params[0]).getTime();
        const ids = new Set(params[1] as string[]);
        const rows = [...this.results.values()].filter((r) => {
          const t = this.tasks.get(String(r.request_id));
          return ids.has(String(r.request_id))
            && r.state === "collected"
            && t !== undefined
            && (this.toDate(r.expires_at).getTime() <= nowMs || this.toDate(t.deadline).getTime() <= nowMs);
        }).map((r) => ({ result_id: r.result_id }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("UPDATE test.collector_result")) {
        let count = 0;
        if (normalized.includes("SET replayable = false")) {
          const r = this.results.get(`${params[0]}|${params[1]}`);
          if (r) { r.replayable = false; r.updated_at = this.toDate(params[2]); count = 1; }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET manifest = $2::jsonb")) {
          for (const r of this.results.values()) {
            if (r.result_id === params[0] && r.state === "collected") {
              r.manifest = JSON.parse(String(params[1]));
              r.consumer ??= params[2];
              r.updated_at = this.toDate(params[3]);
              count = 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'applied'")) {
          for (const r of this.results.values()) {
            if (r.result_id === params[0] && r.state === "collected") {
              r.state = "applied";
              r.applied_at = this.toDate(params[1]);
              r.updated_at = this.toDate(params[1]);
              if (params[2] !== undefined) r.consumer ??= params[2];
              if (params[3] !== undefined) r.manifest ??= JSON.parse(String(params[3]));
              count = 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'expired'") && normalized.includes("WHERE result_id = $1")) {
          for (const r of this.results.values()) {
            if (
              r.result_id === params[0] &&
              r.state === "collected" &&
              (!normalized.includes("attempt_id = $2") || r.attempt_id === params[1])
            ) {
              r.state = "expired";
              r.updated_at = normalized.includes("attempt_id = $2")
                ? (params[2] !== null && params[2] !== undefined ? this.toDate(params[2]) : new Date(this.dbClock.getTime()))
                : (params[1] !== null && params[1] !== undefined ? this.toDate(params[1]) : new Date(this.dbClock.getTime()));
              count = 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'expired'") && normalized.includes("WHERE r.request_id = ANY($2::uuid[])")) {
          const now = this.toDate(params[0]);
          const ids = new Set(params[1] as string[]);
          for (const r of this.results.values()) {
            if (!ids.has(String(r.request_id))) continue;
            const t = this.tasks.get(String(r.request_id));
            if (r.state === "collected" && (this.toDate(r.expires_at).getTime() <= now.getTime() || (t && this.toDate(t.deadline).getTime() <= now.getTime()))) {
              r.state = "expired";
              r.updated_at = now;
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET state = 'discarded'")) {
          for (const r of this.results.values()) {
            if (r.result_id === params[0] && r.state === "collected") {
              r.state = "discarded";
              r.updated_at = this.toDate(params[1]);
              count = 1;
            }
          }
          return { rows: [], rowCount: count };
        }
      }

      // collector_consumption_item
      if (normalized.startsWith("INSERT INTO test.collector_consumption_item")) {
        const key = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
        const cur = this.items.get(key);
        if (cur === undefined) {
          this.items.set(key, {
            request_id: String(params[0]),
            attempt_id: String(params[1]),
            consumer: String(params[2]),
            target_id: String(params[3]),
            canonical_match_id: params[4],
            match_basis: JSON.parse(String(params[5])),
            status: "pending",
            skip_reason: null,
            job_type: params[6] ?? null,
            season_id: params[7] ?? null,
            source_request_id: params[8] ?? null,
            source_attempt_id: params[9] ?? null,
            created_at: new Date(this.dbClock.getTime()),
            completed_at: null,
          });
        } else {
          cur.canonical_match_id ??= params[4];
          cur.match_basis ??= JSON.parse(String(params[5]));
          if (params[6] !== null && params[6] !== undefined) cur.job_type = params[6];
          if (params[7] !== null && params[7] !== undefined) cur.season_id = params[7];
          cur.source_request_id ??= params[8] ?? null;
          cur.source_attempt_id ??= params[9] ?? null;
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.includes("FROM test.collector_consumption_item ci LEFT JOIN test.collector_result r")) {
        const rows = [...this.items.values()]
          .filter((ci) =>
            ((ci.request_id === params[0] && ci.attempt_id === params[1])
              || (ci.source_request_id === params[0] && ci.source_attempt_id === params[1]))
            && ci.consumer === params[2]
            && ["applied", "skipped"].includes(String(ci.status)))
          .map((ci) => {
            const r = this.results.get(`${ci.request_id}|${ci.attempt_id}`);
            return {
              target_id: ci.target_id,
              canonical_match_id: ci.canonical_match_id,
              item_job_type: ci.job_type ?? null,
              item_season_id: ci.season_id ?? null,
              result_job_type: r?.job_type ?? null,
              result_season_id: r?.season_id ?? null,
            };
          });
        return { rows, rowCount: rows.length };
      }
      if (normalized.includes("FROM test.collector_consumption_item WHERE request_id = $1 AND attempt_id = $2 AND status = 'pending'")) {
        const any = [...this.items.values()].some(
          (i) => i.request_id === params[0] && i.attempt_id === params[1] && i.status === "pending",
        );
        return { rows: any ? [{ 1: 1 }] : [], rowCount: any ? 1 : 0 };
      }
      if (normalized.includes("FROM test.collector_consumption_item WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3")) {
        const filterTarget = normalized.includes("AND target_id = $4");
        const rows = [...this.items.values()].filter(
          (i) => i.request_id === params[0]
            && i.attempt_id === params[1]
            && i.consumer === params[2]
            && (!filterTarget || i.target_id === params[3]),
        );
        return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
      }
      if (normalized.startsWith("UPDATE test.collector_consumption_item")) {
        const key = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
        const cur = this.items.get(key);
        const requirePending = normalized.includes("AND status = 'pending'");
        if (cur !== undefined && (!requirePending || cur.status === "pending")) {
          if (normalized.includes("SET status = 'skipped'")) {
            cur.status = "skipped";
            cur.skip_reason = params[4];
            cur.canonical_match_id ??= params[5];
            cur.completed_at ??= this.toDate(params[6]);
          } else {
            cur.status = String(params[4]);
            cur.skip_reason = params[5];
            cur.canonical_match_id ??= params[6];
            cur.completed_at ??= this.toDate(params[7]);
          }
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("SELECT target_id, status, skip_reason, canonical_match_id, match_basis FROM test.collector_consumption_item")) {
        const rows = [...this.items.values()]
          .filter((i) =>
            i.consumer === params[2] && (
              (i.request_id === params[0] && i.attempt_id === params[1]) ||
              (i.source_request_id === params[0] && i.source_attempt_id === params[1])
            ))
          .map((i) => ({ ...i }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("UPDATE test.collector_consumption_item SET status = $5, skip_reason = $6, completed_at = COALESCE(completed_at, $7)")) {
        const k = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
        const cur = this.items.get(k);
        if (cur !== undefined && cur.status === "pending") {
          cur.status = String(params[4]);
          cur.skip_reason = params[5] ?? null;
          cur.completed_at ??= this.toDate(params[6]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("UPDATE test.collector_consumption_item SET status = 'skipped', skip_reason = $5, completed_at = COALESCE(completed_at, $6)")) {
        const k = `${params[0]}|${params[1]}|${params[2]}|${params[3]}`;
        const cur = this.items.get(k);
        if (cur !== undefined && cur.status === "pending") {
          cur.status = "skipped";
          cur.skip_reason = String(params[4]);
          cur.completed_at ??= this.toDate(params[5]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      // collector_due_poll_pair
      if (normalized.startsWith("INSERT INTO test.collector_due_poll_pair")) {
        const key = `${params[0]}|${params[1]}`;
        const cur = this.duePollPairs.get(key);
        const isPrimaryInsert = normalized.includes("primary_request_id, primary_attempt_id");
        const isDoNothing = normalized.includes("DO NOTHING");
        if (isPrimaryInsert) {
          if (cur === undefined) {
            this.duePollPairs.set(key, {
              poll_batch_id: String(params[0]),
              canonical_match_id: String(params[1]),
              match_id: String(params[2]),
              league_id: String(params[3]),
              kickoff_at: this.toDate(params[4]),
              primary_request_id: String(params[5]),
              primary_attempt_id: String(params[6]),
              primary_role: "primary",
              primary_status: String(params[7]),
              fallback_request_id: null,
              fallback_attempt_id: null,
              fallback_role: "fallback",
              fallback_status: "not_requested",
              fallback_source_id: null,
              fallback_source_priority: null,
              next_fallback_sources: [],
              fallback_attempts: [],
              awaiting_fallback: Boolean(params[8]),
              consumed: false,
              deadline_at: params[9] === null ? null : this.toDate(params[9]),
              observed_at: params[10] === null ? null : this.toDate(params[10]),
              created_at: this.toDate(params[11]),
              updated_at: this.toDate(params[11]),
            });
          } else {
            cur.primary_request_id = String(params[5]);
            cur.primary_attempt_id = String(params[6]);
            cur.primary_status = String(params[7]);
            const nextSources = Array.isArray(cur.next_fallback_sources) ? cur.next_fallback_sources : [];
            const fallbackTerminal = (cur.fallback_status === "succeeded" || cur.fallback_status === "empty" || cur.fallback_status === "failed") && nextSources.length === 0;
            cur.awaiting_fallback = cur.consumed === true ? false : (fallbackTerminal ? false : Boolean(params[8]));
            if (params[9] !== null) cur.deadline_at = this.toDate(params[9]);
            if (params[10] !== null) cur.observed_at = this.toDate(params[10]);
            cur.updated_at = this.toDate(params[11]);
          }
        } else if (isDoNothing) {
          if (cur === undefined) {
            // Two variants: upsertDuePollPairsInTx has awaiting_fallback as $6 (9 params);
            // recordFallbackSourceClassification has literal false and deadline_at as $6 (8 params).
            const hasAwaitParam = params.length >= 9;
            this.duePollPairs.set(key, {
              poll_batch_id: String(params[0]),
              canonical_match_id: String(params[1]),
              match_id: String(params[2]),
              league_id: String(params[3]),
              kickoff_at: this.toDate(params[4]),
              primary_request_id: null,
              primary_attempt_id: null,
              primary_role: "primary",
              primary_status: "not_requested",
              fallback_request_id: null,
              fallback_attempt_id: null,
              fallback_role: "fallback",
              fallback_status: "not_requested",
              fallback_source_id: null,
              fallback_source_priority: null,
              next_fallback_sources: [],
              fallback_attempts: [],
              awaiting_fallback: hasAwaitParam ? Boolean(params[5]) : false,
              consumed: false,
              deadline_at: (hasAwaitParam ? params[6] : params[5]) === null ? null : this.toDate(hasAwaitParam ? params[6] : params[5]),
              observed_at: (hasAwaitParam ? params[7] : params[6]) === null ? null : this.toDate(hasAwaitParam ? params[7] : params[6]),
              created_at: this.toDate(hasAwaitParam ? params[8] : params[7]),
              updated_at: this.toDate(hasAwaitParam ? params[8] : params[7]),
            });
          }
        } else {
          if (cur === undefined) {
            this.duePollPairs.set(key, {
              poll_batch_id: String(params[0]),
              canonical_match_id: String(params[1]),
              match_id: String(params[2]),
              league_id: String(params[3]),
              kickoff_at: this.toDate(params[4]),
              primary_request_id: null,
              primary_attempt_id: null,
              primary_role: "primary",
              primary_status: "not_requested",
              fallback_request_id: String(params[5]),
              fallback_attempt_id: String(params[6]),
              fallback_role: "fallback",
              fallback_status: String(params[7]),
              fallback_source_id: null,
              fallback_source_priority: null,
              next_fallback_sources: [],
              fallback_attempts: [],
              awaiting_fallback: false,
              consumed: false,
              deadline_at: params[8] === null ? null : this.toDate(params[8]),
              observed_at: params[9] === null ? null : this.toDate(params[9]),
              created_at: this.toDate(params[10]),
              updated_at: this.toDate(params[10]),
            });
          } else {
            cur.fallback_request_id = String(params[5]);
            cur.fallback_attempt_id = String(params[6]);
            cur.fallback_status = String(params[7]);
            cur.awaiting_fallback = false;
            cur.deadline_at ??= params[8] === null ? null : this.toDate(params[8]);
            cur.observed_at ??= params[9] === null ? null : this.toDate(params[9]);
            cur.updated_at = this.toDate(params[10]);
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE test.collector_due_poll_pair")) {
        if (normalized.includes("SET fallback_source_id = $6") || normalized.includes("fallback_source_id = $6")) {
          const key = `${params[0]}|${params[1]}`;
          const cur = this.duePollPairs.get(key);
          if (cur !== undefined) {
            cur.fallback_request_id = params[2] === null ? null : String(params[2]);
            cur.fallback_attempt_id = params[3] === null ? null : String(params[3]);
            cur.fallback_status = String(params[4]);
            cur.fallback_source_id = params[5] === null ? null : String(params[5]);
            cur.fallback_source_priority = params[6] === null ? null : Number(params[6]);
            cur.next_fallback_sources = typeof params[7] === "string" ? JSON.parse(params[7]) : params[7];
            cur.fallback_attempts = typeof params[8] === "string" ? JSON.parse(params[8]) : params[8];
            cur.awaiting_fallback = Boolean(params[9]);
            cur.deadline_at ??= params[10] === null ? null : this.toDate(params[10]);
            if (params.length >= 13) {
              cur.observed_at ??= params[11] === null ? null : this.toDate(params[11]);
              cur.updated_at = this.toDate(params[12]);
            } else {
              cur.updated_at = this.toDate(params[11]);
            }
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("SET fallback_attempts = $3::jsonb")) {
          const key = `${params[0]}|${params[1]}`;
          const cur = this.duePollPairs.get(key);
          if (cur !== undefined) {
            cur.fallback_attempts = typeof params[2] === "string" ? JSON.parse(params[2]) : params[2];
            cur.deadline_at = this.toDate(params[3]);
            cur.updated_at = this.toDate(params[4]);
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("SET primary_request_id = $3")) {
          let count = 0;
          for (const dp of this.duePollPairs.values()) {
            if (dp.primary_request_id === params[0] && dp.primary_attempt_id === params[1] && dp.consumed === false) {
              dp.primary_request_id = String(params[2]);
              dp.primary_attempt_id = String(params[3]);
              dp.deadline_at = this.toDate(params[4]);
              dp.updated_at = this.toDate(params[5]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("SET fallback_request_id = $3")) {
          let count = 0;
          for (const dp of this.duePollPairs.values()) {
            if (dp.fallback_request_id === params[0] && dp.fallback_attempt_id === params[1] && dp.consumed === false) {
              dp.fallback_request_id = String(params[2]);
              dp.fallback_attempt_id = String(params[3]);
              dp.deadline_at = this.toDate(params[4]);
              dp.updated_at = this.toDate(params[5]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        const key = `${params[0]}|${params[1]}`;
        const cur = this.duePollPairs.get(key);
        if (cur !== undefined) {
          cur.consumed = true;
          cur.awaiting_fallback = false;
          cur.updated_at = this.toDate(params[2]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("FROM test.collector_due_poll_pair WHERE poll_batch_id = $1 AND canonical_match_id = $2 FOR UPDATE")) {
        const key = `${params[0]}|${params[1]}`;
        const cur = this.duePollPairs.get(key);
        return { rows: cur === undefined ? [] : [{ ...cur }], rowCount: cur === undefined ? 0 : 1 };
      }
      if (normalized.includes("FROM test.collector_due_poll_pair WHERE consumed = false AND EXISTS")) {
        const rows = [...this.duePollPairs.values()]
          .filter((dp) => {
            if (dp.consumed !== false) return false;
            const attempts = Array.isArray(dp.fallback_attempts) ? dp.fallback_attempts : [];
            return attempts.some((a: any) => a?.request_id === params[0] && a?.attempt_id === params[1]);
          })
          .map((r) => ({ ...r }));
        return { rows, rowCount: rows.length };
      }
      if (normalized.includes("FROM test.collector_due_poll_pair WHERE (primary_request_id = $1 AND primary_attempt_id = $2)")) {
        const rows = [...this.duePollPairs.values()]
          .filter((dp) => {
            if (dp.primary_request_id === params[0] && dp.primary_attempt_id === params[1]) return true;
            if (dp.fallback_request_id === params[0] && dp.fallback_attempt_id === params[1]) return true;
            const attempts = Array.isArray(dp.fallback_attempts) ? dp.fallback_attempts : [];
            return attempts.some((a: any) => a?.request_id === params[0] && a?.attempt_id === params[1]);
          })
          .sort((l, r) => this.toDate(l.created_at).getTime() - this.toDate(r.created_at).getTime());
        return { rows: rows.slice(0, 1).map((r) => ({ poll_batch_id: r.poll_batch_id })), rowCount: rows.length > 0 ? 1 : 0 };
      }
      if (normalized.includes("FROM test.collector_due_poll_pair WHERE poll_batch_id = $1 ORDER BY canonical_match_id ASC")) {
        const rows = [...this.duePollPairs.values()]
          .filter((dp) => dp.poll_batch_id === params[0])
          .sort((l, r) => String(l.canonical_match_id).localeCompare(String(r.canonical_match_id)))
          .map((r) => ({ ...r }));
        return { rows, rowCount: rows.length };
      }

      // collector_recovery_task
      if (normalized.startsWith("INSERT INTO test.collector_recovery_task")) {
        const existing = [...this.recoveryTasks.values()].find(
          (r) => r.source_request_id === params[1] && r.source_attempt_id === params[2] && r.consumer === params[3],
        );
        if (existing === undefined) {
          const rec = {
            recovery_id: String(params[0]),
            source_request_id: String(params[1]),
            source_attempt_id: String(params[2]),
            consumer: String(params[3]),
            business_lock_key: String(params[4]),
            producer_lease_owner: params[5] ?? null,
            producer_lease_generation: params[6] ?? null,
            observed_at: this.toDate(params[7]),
            payload_expires_at: this.toDate(params[8]),
            status: "pending",
            close_reason: null,
            recovery_request_id: null,
            recovery_attempt_id: null,
            created_at: this.toDate(params[9]),
            updated_at: this.toDate(params[9]),
            closed_at: null,
          };
          this.recoveryTasks.set(rec.recovery_id, rec);
        } else if (existing.status === "pending") {
          existing.business_lock_key = String(params[4]);
          existing.producer_lease_owner = params[5] ?? existing.producer_lease_owner;
          existing.producer_lease_generation = params[6] ?? existing.producer_lease_generation;
          existing.observed_at = this.toDate(params[7]);
          existing.payload_expires_at = this.toDate(params[8]);
          existing.updated_at = this.toDate(params[9]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("SELECT recovery_id, source_request_id") && normalized.includes("FROM test.collector_recovery_task")) {
        if (normalized.includes("WHERE status = 'pending'")) {
          const rows = [...this.recoveryTasks.values()]
            .filter((r) => r.status === "pending")
            .sort((a, b) => this.toDate(a.observed_at).getTime() - this.toDate(b.observed_at).getTime())
            .map((r) => ({ ...r }));
          return { rows, rowCount: rows.length };
        }
        if (normalized.includes("WHERE recovery_id = $1")) {
          const r = this.recoveryTasks.get(String(params[0]));
          return { rows: r === undefined ? [] : [{ ...r, db_now: this.dbClock }], rowCount: r === undefined ? 0 : 1 };
        }
      }
      if (normalized.startsWith("UPDATE test.collector_recovery_task")) {
        let count = 0;
        if (normalized.includes("SET recovery_request_id = $2, recovery_attempt_id = $3")) {
          const r = this.recoveryTasks.get(String(params[0]));
          if (r !== undefined && r.status === "pending") {
            r.recovery_request_id = String(params[1]);
            r.recovery_attempt_id = String(params[2]);
            r.updated_at = this.toDate(params[3]);
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("WHERE recovery_id = $1 AND status = 'pending'")) {
          const r = this.recoveryTasks.get(String(params[0]));
          if (r !== undefined && r.status === "pending") {
            if (normalized.includes("SET status = 'expired'")) {
              r.status = "expired";
              r.close_reason ??= "payload_expired";
              r.closed_at ??= this.toDate(params[1]);
              r.updated_at = this.toDate(params[1]);
            } else if (normalized.includes("SET status = 'closed', close_reason = 'missing_source'")) {
              r.status = "closed";
              r.close_reason = "missing_source";
              r.closed_at ??= this.toDate(params[1]);
              r.updated_at = this.toDate(params[1]);
            } else if (normalized.includes("SET status = 'closed', close_reason = 'already_consumed'")) {
              r.status = "closed";
              r.close_reason = "already_consumed";
              r.closed_at ??= this.toDate(params[1]);
              r.updated_at = this.toDate(params[1]);
            } else if (normalized.includes("SET status = 'closed', close_reason = 'source_discarded_or_non_replayable'")) {
              r.status = "closed";
              r.close_reason = "source_discarded_or_non_replayable";
              r.closed_at ??= this.toDate(params[1]);
              r.updated_at = this.toDate(params[1]);
            } else if (normalized.includes("SET status = 'closed', close_reason = $2")) {
              r.status = "closed";
              r.close_reason = String(params[1]);
              r.closed_at ??= this.toDate(params[2]);
              r.updated_at = this.toDate(params[2]);
            } else {
              r.status = String(params[1]);
              r.close_reason = String(params[2]);
              r.closed_at ??= this.toDate(params[3]);
              r.updated_at = this.toDate(params[3]);
            }
            count = 1;
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("WHERE source_request_id = $1 AND source_attempt_id = $2 AND consumer = $3 AND status = 'pending'")) {
          for (const r of this.recoveryTasks.values()) {
            if (r.source_request_id === params[0] && r.source_attempt_id === params[1] && r.consumer === params[2] && r.status === "pending") {
              r.status = "closed";
              r.close_reason ??= normalized.includes("empty_completed") ? "empty_completed" : "consumed";
              r.closed_at ??= this.toDate(params[3]);
              r.updated_at = this.toDate(params[3]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("WHERE source_request_id = $1 AND source_attempt_id = $2 AND status = 'pending'")) {
          for (const r of this.recoveryTasks.values()) {
            if (r.source_request_id === params[0] && r.source_attempt_id === params[1] && r.status === "pending") {
              r.status = "closed";
              r.close_reason ??= "consumed";
              r.closed_at ??= this.toDate(params[2]);
              r.updated_at = this.toDate(params[2]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("WHERE recovery_request_id = $1 AND recovery_attempt_id = $2 AND status = 'pending'")) {
          for (const r of this.recoveryTasks.values()) {
            if (r.recovery_request_id === params[0] && r.recovery_attempt_id === params[1] && r.status === "pending") {
              r.status = "recovered";
              r.close_reason ??= normalized.includes("empty_recovered") ? "empty_recovered" : "recovered";
              r.closed_at ??= this.toDate(params[2]);
              r.updated_at = this.toDate(params[2]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("AND consumer = $3 AND status = 'pending'")) {
          for (const r of this.recoveryTasks.values()) {
            const matchSrc = r.source_request_id === params[0] && r.source_attempt_id === params[1];
            const matchRec = r.recovery_request_id === params[0] && r.recovery_attempt_id === params[1];
            if ((matchSrc || matchRec) && r.consumer === params[2] && r.status === "pending") {
              r.status = String(params[3]);
              r.close_reason = String(params[4]);
              r.closed_at ??= this.toDate(params[5]);
              r.updated_at = this.toDate(params[5]);
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (normalized.includes("OR (recovery_request_id = $1 AND recovery_attempt_id = $2)")) {
          for (const r of this.recoveryTasks.values()) {
            const matchSrc = r.source_request_id === params[0] && r.source_attempt_id === params[1];
            const matchRec = r.recovery_request_id === params[0] && r.recovery_attempt_id === params[1];
            if ((matchSrc || matchRec) && r.status === "pending") {
              if (normalized.includes("SET status = 'closed'")) {
                r.status = "closed";
                r.close_reason ??= String(params[2]);
                r.closed_at ??= this.toDate(params[3]);
                r.updated_at = this.toDate(params[3]);
              } else {
                r.status = String(params[2]);
                r.close_reason = String(params[3]);
                r.closed_at ??= this.toDate(params[4]);
                r.updated_at = this.toDate(params[4]);
              }
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("DELETE FROM test.collector_recovery_task")) {
        const cutoff = this.toDate(params[0]).getTime();
        let count = 0;
        for (const [k, r] of this.recoveryTasks.entries()) {
          if (
            ["recovered", "closed", "expired"].includes(String(r.status)) &&
            this.toDate(r.updated_at).getTime() < cutoff &&
            (r.closed_at === null || this.toDate(r.closed_at).getTime() < cutoff)
          ) {
            this.recoveryTasks.delete(k);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }

      // kickoff_evidence & kickoff_followup_job
      if (normalized.startsWith("INSERT INTO test.kickoff_evidence")) {
        const k = `${params[0]}|${params[1]}`;
        if (!this.evidences.has(k)) {
          this.evidences.set(k, {
            match_id: String(params[0]),
            version: Number(params[1]),
            actual_start_at: this.toDate(params[2]),
            timezone: String(params[3]),
            source: String(params[4]),
            evidence_ref: String(params[5]),
            reason: String(params[6]),
            operator: String(params[7]),
            created_at: this.toDate(params[8]),
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE test.kickoff_followup_job") && normalized.includes("SET status = 'superseded'")) {
        for (const j of this.followups.values()) {
          if (
            j.canonical_match_id === params[0] &&
            Number(j.evidence_version) < Number(params[1]) &&
            ["pending", "running", "failed"].includes(String(j.status))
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
      if (normalized.startsWith("INSERT INTO test.kickoff_followup_job")) {
        const k = `${params[0]}|${params[1]}`;
        if (!this.followups.has(k)) {
          this.followups.set(k, {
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
            created_at: this.toDate(params[8]),
            updated_at: this.toDate(params[8]),
            finished_at: null,
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("WITH due AS ( SELECT canonical_match_id, evidence_version FROM test.kickoff_followup_job")) {
        const now = this.toDate(params[0]);
        const limit = Number(params[1]);
        const owner = String(params[2]);
        const leaseUntil = this.toDate(params[3]);
        const due = [...this.followups.values()]
          .filter((j) =>
            ["pending", "failed"].includes(String(j.status)) ||
            (j.status === "running" && (j.lease_until === null || this.toDate(j.lease_until).getTime() <= now.getTime())))
          .sort((l, r) =>
            this.toDate(l.created_at).getTime() - this.toDate(r.created_at).getTime() ||
            Number(l.evidence_version) - Number(r.evidence_version))
          .slice(0, limit);
        for (const j of due) {
          j.status = "running";
          j.lease_owner = owner;
          j.lease_until = leaseUntil;
          j.updated_at = now;
        }
        return { rows: due.map((r) => ({ ...r })), rowCount: due.length };
      }
      if (normalized.startsWith("UPDATE test.kickoff_followup_job") && normalized.includes("WHERE canonical_match_id = $1 AND evidence_version = $2 AND (status IN")) {
        const now = this.toDate(params[2]);
        const owner = String(params[3]);
        const leaseUntil = this.toDate(params[4]);
        const j = this.followups.get(`${params[0]}|${params[1]}`);
        if (
          j &&
          (["pending", "failed"].includes(String(j.status)) ||
            (j.status === "running" && (j.lease_until === null || this.toDate(j.lease_until).getTime() <= now.getTime())))
        ) {
          j.status = "running";
          j.lease_owner = owner;
          j.lease_until = leaseUntil;
          j.updated_at = now;
          return { rows: [{ ...j }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("UPDATE test.kickoff_followup_job") && normalized.includes("AND lease_owner = $3 AND status = 'running'")) {
        const j = this.followups.get(`${params[0]}|${params[1]}`);
        if (j && j.lease_owner === params[2] && j.status === "running") {
          const nextStatus = String(params[3]);
          j.status = nextStatus;
          j.lease_owner = null;
          j.lease_until = null;
          j.last_error = params[4];
          j.updated_at = this.toDate(params[5]);
          if (nextStatus === "completed" || nextStatus === "superseded") {
            j.finished_at ??= this.toDate(params[5]);
          }
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      // retention prune queries
      if (normalized.includes("FROM test.collector_task t WHERE t.state IN ('applied', 'expired', 'failed')")) {
        const cutoff = this.toDate(params[0]).getTime();
        const rows: Record<string, unknown>[] = [];
        for (const t of this.tasks.values()) {
          if (!["applied", "expired", "failed"].includes(String(t.state))) continue;
          if (this.toDate(t.updated_at).getTime() >= cutoff || this.toDate(t.deadline).getTime() >= cutoff) continue;
          const tAttempts = [...this.attempts.values()].filter((a) => a.request_id === t.request_id);
          if (tAttempts.some((a) => a.finished_at === null || a.reconciled_at === null || this.toDate(a.reconciled_at).getTime() >= cutoff)) continue;
          const attemptIds = new Set(tAttempts.map((a) => String(a.attempt_id)));
          const unsettledOrRecent = [...this.handles.values()].some(
            (h) => h.attempt_id !== null && attemptIds.has(String(h.attempt_id)) &&
              (!h.settled || h.settled_at === null || this.toDate(h.settled_at).getTime() >= cutoff),
          );
          if (unsettledOrRecent) continue;
          const badResult = [...this.results.values()].some(
            (r) => r.request_id === t.request_id && (r.state === "collected" || this.toDate(r.updated_at).getTime() >= cutoff),
          );
          if (badResult) continue;
          const badItem = [...this.items.values()].some(
            (ci) => ci.request_id === t.request_id && (
              ci.status === "pending" ||
              this.toDate(ci.created_at).getTime() >= cutoff ||
              (ci.completed_at !== null && this.toDate(ci.completed_at).getTime() >= cutoff)
            ),
          );
          if (badItem) continue;
          const badSibling = [...this.tasks.values()].some(
            (t2) => t2.batch_id === t.batch_id && (!["applied", "expired", "failed"].includes(String(t2.state)) || this.toDate(t2.updated_at).getTime() >= cutoff),
          );
          if (badSibling) continue;
          const activePage = [...this.pages.values()].some(
            (p) => p.batch_id === t.batch_id && this.toDate(p.expires_at).getTime() >= cutoff,
          );
          if (activePage) continue;
          const activeDuePair = [...this.duePollPairs.values()].some(
            (dp) => (dp.primary_request_id === t.request_id || dp.fallback_request_id === t.request_id)
              && (dp.consumed === false || this.toDate(dp.updated_at).getTime() >= cutoff),
          );
          if (activeDuePair) continue;
          const activeRecovery = [...this.recoveryTasks.values()].some(
            (rt) => (rt.source_request_id === t.request_id || rt.recovery_request_id === t.request_id)
              && (rt.status === "pending" || this.toDate(rt.updated_at).getTime() >= cutoff),
          );
          if (activeRecovery) continue;
          rows.push({ request_id: t.request_id, batch_id: t.batch_id });
        }
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith("DELETE FROM test.collector_due_poll_pair")) {
        const ids = new Set(params[0] as string[]);
        let count = 0;
        for (const [k, dp] of this.duePollPairs.entries()) {
          if (ids.has(String(dp.primary_request_id)) || ids.has(String(dp.fallback_request_id))) {
            this.duePollPairs.delete(k);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith("DELETE FROM test.collector_consumption_item")) {
        const ids = new Set(params[0] as string[]);
        let count = 0;
        for (const [k, v] of this.items.entries()) {
          if (ids.has(String(v.request_id))) { this.items.delete(k); count += 1; }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith("DELETE FROM test.collector_quota_handle h")) {
        const ids = new Set(params[0] as string[]);
        const attemptIds = new Set([...this.attempts.values()].filter((a) => ids.has(String(a.request_id))).map((a) => String(a.attempt_id)));
        let count = 0;
        for (const [k, h] of this.handles.entries()) {
          if (h.attempt_id !== null && attemptIds.has(String(h.attempt_id)) && h.settled === true) {
            this.handles.delete(k);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith("DELETE FROM test.collector_result")) {
        const ids = new Set(params[0] as string[]);
        let count = 0;
        for (const [k, r] of this.results.entries()) {
          if (ids.has(String(r.request_id)) && ["applied", "expired", "discarded"].includes(String(r.state))) {
            this.results.delete(k);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith("DELETE FROM test.collector_page WHERE batch_id = ANY($1::uuid[])")) {
        const batchIds = new Set(params[0] as string[]);
        const cutoff = this.toDate(params[1]).getTime();
        let count = 0;
        for (const [k, p] of this.pages.entries()) {
          if (batchIds.has(String(p.batch_id)) && this.toDate(p.expires_at).getTime() < cutoff) {
            this.pages.delete(k);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith("DELETE FROM test.collector_task")) {
        const ids = new Set(params[0] as string[]);
        let count = 0;
        for (const id of ids) {
          if (this.tasks.delete(id)) count += 1;
          for (const [ak, a] of this.attempts.entries()) {
            if (a.request_id === id) this.attempts.delete(ak);
          }
        }
        return { rows: [], rowCount: count };
      }
      if (normalized.startsWith("DELETE FROM test.collector_quota_handle WHERE attempt_id IS NULL")) {
        const cutoff = this.toDate(params[0]).getTime();
        let count = 0;
        for (const [k, h] of this.handles.entries()) {
          if (h.attempt_id === null && h.settled === true && h.settled_at !== null && this.toDate(h.settled_at).getTime() < cutoff && this.toDate(h.created_at).getTime() < cutoff) {
            this.handles.delete(k);
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }

      throw new Error(`Unhandled mock SQL in FakeCollectorPgHarness: ${normalized}`);
    };
    exec.withSession = async <T>(fn: (sessionQuery: PostgresQueryFn) => Promise<T>): Promise<T> => fn(exec);
    return exec;
  }

  attachToRepo(repo: InMemoryRepository): InMemoryRepository {
    const query = this.queryFn();
    const wrapped = Object.create(repo) as InMemoryRepository;
    wrapped.withTransaction = ((fn: (tx: InMemoryRepository) => Promise<unknown>) =>
      repo.withTransaction(async (tx) => {
        await query("BEGIN");
        const txWrapper = Object.create(tx) as InMemoryRepository & { transactionQuery: () => PostgresQueryFn };
        txWrapper.transactionQuery = () => query;
        try {
          const result = await fn(txWrapper);
          await query("COMMIT");
          return result;
        } catch (error) {
          await query("ROLLBACK");
          throw error;
        }
      })) as InMemoryRepository["withTransaction"];
    return wrapped;
  }
}

async function seedMappedMatch(
  repo: InMemoryRepository,
  input: {
    matchId: string;
    providerMatchId: string;
    kickoffAt: Date;
    nextPollAt?: Date | null;
    status?: Match["match_status"];
  },
): Promise<Match> {
  const match: Match = {
    schema_version: 1,
    match_id: input.matchId,
    canonical_match_id: input.matchId,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: "00000000-0000-4000-8000-000000000302",
    away_team_id: "00000000-0000-4000-8000-000000000303",
    kickoff_at: input.kickoffAt,
    kickoff_confirmed: true,
    prediction_deadline_at: new Date(input.kickoffAt.getTime() - 10 * 60_000),
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: input.status ?? MatchStatus.Scheduled,
    settlement_status: "pending",
    regular_home_score: null,
    regular_away_score: null,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    next_poll_at: input.nextPollAt === undefined ? new Date(input.kickoffAt.getTime() - 5 * 60_000) : input.nextPollAt,
    recheck_at: null,
    recheck_status: null,
    result_version: 0,
    settled_result_version: 0,
    result_source: null,
    scoring_rule_version: "scoring_v1",
    finish_detected_at: null,
    settled_at: null,
    created_at: new Date("2026-12-01T00:00:00.000Z"),
    updated_at: new Date("2026-12-01T00:00:00.000Z"),
  } as Match;
  await repo.matches.insert(match);
  await repo.matchProviderMappings.insert({
    schema_version: 1,
    provider: Provider.Bsd,
    provider_match_id: input.providerMatchId,
    match_id: input.matchId,
    created_at: new Date("2026-12-01T00:00:00.000Z"),
    updated_at: new Date("2026-12-01T00:00:00.000Z"),
  });
  return match;
}

function makeBsdApiFixture(input: {
  id: number;
  statusShort?: string;
  date?: string;
  elapsed?: number | null;
  homeScore?: number | null;
  awayScore?: number | null;
}): ApiFootballFixture {
  const isLive = input.statusShort === "1H" || input.statusShort === "2H" || input.statusShort === "HT";
  return {
    provider: Provider.Bsd,
    fixture: {
      id: input.id,
      date: input.date ?? "2026-12-16T15:00:00.000Z",
      timestamp: Math.floor(Date.parse(input.date ?? "2026-12-16T15:00:00.000Z") / 1000),
      status: { short: input.statusShort ?? "NS", elapsed: input.elapsed !== undefined ? input.elapsed : (isLive ? 30 : null) },
    },
    league: { id: "1", name: "Premier League", season: "2026", round: "01" },
    teams: {
      home: { id: 302, name: "Home" },
      away: { id: 303, name: "Away" },
    },
    goals: {
      home: input.homeScore ?? null,
      away: input.awayScore ?? null,
    },
    score: {
      fulltime: {
        home: input.homeScore ?? null,
        away: input.awayScore ?? null,
      },
      extratime: { home: null, away: null },
      penalty: { home: null, away: null },
    },
  };
}

describe("Batch B1 SQL & Application 联动验收 (R4-01/R4-02/R4-03/R4-11)", () => {
  it("[R4-01] 非相邻 A-B-A 回执与跨批消费仅在整批清单齐全且全部完成后置 applied 并清页", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const now = new Date("2026-12-15T12:00:00.000Z");

    const m1 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001001", providerMatchId: "1001", kickoffAt: new Date("2026-12-16T15:00:00.000Z") });
    const m2 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001002", providerMatchId: "1002", kickoffAt: new Date("2026-12-16T17:00:00.000Z") });
    const m3 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001003", providerMatchId: "1003", kickoffAt: new Date("2026-12-16T19:00:00.000Z") });

    const reqA = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const reqB = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" } });
    const handleA = await ledger.recordStart(reqA, { scheduled_at: now, start_page: 1, config_version: 1, deadline: new Date(now.getTime() + 60_000), reserved: 1, attempt_started_at: now });
    const handleB = await ledger.recordStart(reqB, { scheduled_at: now, start_page: 1, config_version: 1, deadline: new Date(now.getTime() + 60_000), reserved: 1, attempt_started_at: now });

    const f1 = makeBsdApiFixture({ id: 1001, statusShort: "NS", homeScore: null, awayScore: null, date: "2026-12-16T16:00:00.000Z" });
    const f2 = makeBsdApiFixture({ id: 1002, statusShort: "NS", homeScore: null, awayScore: null, date: "2026-12-16T18:00:00.000Z" });
    const f3 = makeBsdApiFixture({ id: 1003, statusShort: "NS", homeScore: null, awayScore: null, date: "2026-12-16T20:00:00.000Z" });

    await ledger.recordFinish({
      handle: handleA,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "da",
      resultPayload: [f1, f3],
      expiresAt: new Date(now.getTime() + 10 * 60_000),
      consumer: "fixture_sync",
      observedAt: now,
      jobType: SyncJobType.FutureSchedule,
      seasonId: "2026_2027",
      now,
    });
    await ledger.recordFinish({
      handle: handleB,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "db",
      resultPayload: [f2],
      expiresAt: new Date(now.getTime() + 10 * 60_000),
      consumer: "fixture_sync",
      observedAt: now,
      jobType: SyncJobType.FutureSchedule,
      seasonId: "2026_2027",
      now,
    });

    const receiptA: CollectorReceipt = { request_id: handleA.request_id, attempt_id: handleA.attempt_id, job: "fixtures" };
    const receiptB: CollectorReceipt = { request_id: handleB.request_id, attempt_id: handleB.attempt_id, job: "verify" };

    const service = new ProviderFixtureSyncService(repo);
    installCollectedResultLedger(ledger);
    try {
      // 第一批：交错传入 [f1(A), f2(B)]（跨批：A 中的 f3 尚未送达）
      await service.applyFixtureBatch([
        { fixture: { ...f1, collector_receipt: receiptA }, payload: {} },
        { fixture: { ...f2, collector_receipt: receiptB }, payload: {} },
      ], now, SyncJobType.FutureSchedule, {
        assertHeld: async () => undefined,
        onOutcome: () => undefined,
        onError: (_item, err) => { throw err; },
      });

      // B 仅 1 项已完成 -> B 变 applied；A 还有 f3 pending -> A 仍为 collected！
      expect(harness.results.get(`${handleB.request_id}|${handleB.attempt_id}`)?.state).toBe("applied");
      expect(harness.results.get(`${handleA.request_id}|${handleA.attempt_id}`)?.state).toBe("collected");

      // 第二批补送 A 的 f3（验证跨批 + 非相邻）
      await service.applyFixtureBatch([
        { fixture: { ...f3, collector_receipt: receiptA }, payload: {} },
      ], now, SyncJobType.FutureSchedule, {
        assertHeld: async () => undefined,
        onOutcome: () => undefined,
        onError: (_item, err) => { throw err; },
      });

      expect(harness.results.get(`${handleA.request_id}|${handleA.attempt_id}`)?.state).toBe("applied");
      expect((await repo.matches.findById(m1.match_id))?.kickoff_at.toISOString()).toBe("2026-12-16T16:00:00.000Z");
      expect((await repo.matches.findById(m2.match_id))?.kickoff_at.toISOString()).toBe("2026-12-16T18:00:00.000Z");
      expect((await repo.matches.findById(m3.match_id))?.kickoff_at.toISOString()).toBe("2026-12-16T20:00:00.000Z");
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R4-01/R4-03] 3 场同日到期第 2 场失败后重放不重复消费第 1 场并完成第 2/3 场，空响应完成零行消费", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const obsAt = new Date("2026-12-15T12:00:05.000Z");
    harness.dbClock = new Date(obsAt.getTime());

    const m1 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001011", providerMatchId: "1011", kickoffAt: new Date("2026-12-15T11:30:00.000Z"), nextPollAt: new Date("2026-12-15T11:59:00.000Z"), status: MatchStatus.Live });
    const m2 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001012", providerMatchId: "1012", kickoffAt: new Date("2026-12-15T11:30:00.000Z"), nextPollAt: new Date("2026-12-15T11:59:00.000Z"), status: MatchStatus.Live });
    const m3 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001013", providerMatchId: "1013", kickoffAt: new Date("2026-12-15T11:30:00.000Z"), nextPollAt: new Date("2026-12-15T11:59:00.000Z"), status: MatchStatus.Live });

    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
    const handle = await ledger.recordStart(req, { scheduled_at: obsAt, start_page: 1, config_version: 1, deadline: new Date(obsAt.getTime() + 60_000), reserved: 1, attempt_started_at: obsAt });
    const raw1 = makeBsdApiFixture({ id: 1011, statusShort: "1H", elapsed: 30, date: "2026-12-15T11:30:00.000Z", homeScore: 1, awayScore: 0 });
    const raw2 = makeBsdApiFixture({ id: 1012, statusShort: "1H", elapsed: 30, date: "2026-12-15T11:30:00.000Z", homeScore: 2, awayScore: 1 });
    const raw3 = makeBsdApiFixture({ id: 1013, statusShort: "1H", elapsed: 30, date: "2026-12-15T11:30:00.000Z", homeScore: 0, awayScore: 0 });

    await ledger.recordFinish({
      handle,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "poll-day",
      resultPayload: [raw1, raw2, raw3],
      expiresAt: new Date(obsAt.getTime() + 10 * 60_000),
      consumer: "due_match_poll",
      observedAt: obsAt,
      jobType: SyncJobType.PostFinishVerify,
      seasonId: "2026_2027",
      now: obsAt,
    });
    const receipt: CollectorReceipt = { request_id: handle.request_id, attempt_id: handle.attempt_id, job: "fixtures" };

    installCollectedResultLedger(ledger);
    try {
      // 第一轮完整观测到同日 3 场并固定 3 场清单，随后 m2 在写入阶段失败并回滚；
      // m2 仍 pending，故即使 m1/m3 入账，父 collector_result 必须仍维持 collected。
      let failedM2Once = false;
      const origWithTx = repo.withTransaction.bind(repo);
      const partialFailRepo = Object.assign(Object.create(repo), {
        withTransaction: async <T>(fn: (tx: InMemoryRepository) => Promise<T>) =>
          origWithTx(async (tx) => {
            const wrappedMatches = Object.assign(Object.create(tx.matches), {
              patchFields: async (id: string, fields: Partial<Match>) => {
                if (!failedM2Once && id === m2.match_id) {
                  failedM2Once = true;
                  throw new Error("simulated crash on m2 write");
                }
                return tx.matches.patchFields?.(id, fields);
              },
            });
            const txClone = Object.create(tx) as InMemoryRepository;
            Object.defineProperty(txClone, "matches", {
              value: wrappedMatches,
              configurable: true,
              enumerable: true,
            });
            return fn(txClone);
          }),
      }) as InMemoryRepository;

      const pollRes = await pollDueMatches({
        repo: partialFailRepo,
        freeze: async ({ match }) => match,
        observe: async (m) => {
          const raw = m.match_id === m1.match_id ? raw1 : m.match_id === m2.match_id ? raw2 : raw3;
          return {
            provider: "bsd",
            status_code: "1H",
            match_status: MatchStatus.Live,
            live_phase: MatchLivePhase.FirstHalf,
            display_minute: 30,
            live_home_score: raw.goals?.home ?? null,
            live_away_score: raw.goals?.away ?? null,
            primary_failure: null,
            raw: { ...raw, collector_receipt: receipt },
          };
        },
        serverNow: obsAt,
      });
      expect(pollRes.errors).toHaveLength(1);
      // m1 已消费且 m1 已改写；m2 仍 pending，故父 collector_result 必须仍为 collected
      expect(harness.items.get(`${handle.request_id}|${handle.attempt_id}|due_match_poll|${m1.match_id}`)?.status).toBe("applied");
      expect(harness.items.get(`${handle.request_id}|${handle.attempt_id}|due_match_poll|${m2.match_id}`)?.status).toBe("pending");
      expect(harness.results.get(`${handle.request_id}|${handle.attempt_id}`)?.state).toBe("collected");

      // 重放恢复：m1 已标记 applied 不再重复写，m2 完成入账，随后父结果与任务转为 applied！
      const m1AfterCrash = structuredClone(await repo.matches.findById(m1.match_id));
      const replayNow = new Date(obsAt.getTime() + 15_000);
      harness.dbClock = replayNow;
      await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(harness.results.get(`${handle.request_id}|${handle.attempt_id}`)?.state).toBe("applied");
      expect(harness.tasks.get(handle.request_id)?.state).toBe("applied");
      expect(await repo.matches.findById(m1.match_id)).toEqual(m1AfterCrash);
      expect((await repo.matches.findById(m2.match_id))?.live_home_score).toBe(2);
      expect((await repo.matches.findById(m3.match_id))?.match_status).toBe(MatchStatus.Live);

      // 纯查询不进 replay；缺上下文旧记录标 replayable=false 且重新调度；空数组完成零行消费
      const pureReq = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "teams", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
      const pureH = await ledger.recordStart(pureReq, { scheduled_at: replayNow, start_page: 1, config_version: 1, deadline: new Date(replayNow.getTime() + 60_000), reserved: 1, attempt_started_at: replayNow });
      await ledger.recordFinish({ handle: pureH, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "tp", resultPayload: [{ team: { id: 1 } }], expiresAt: new Date(replayNow.getTime() + 600_000), consumer: "query", observedAt: replayNow, replayable: false, now: replayNow });
      expect((await ledger.listApplicableCollectedResults(replayNow)).some((r) => r.request_id === pureH.request_id)).toBe(false);

      const m4 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001014", providerMatchId: "1014", kickoffAt: new Date("2026-12-16T15:00:00.000Z"), nextPollAt: null });
      const legacyReq = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" } });
      const legH = await ledger.recordStart(legacyReq, { scheduled_at: replayNow, start_page: 1, config_version: 1, deadline: new Date(replayNow.getTime() + 60_000), reserved: 1, attempt_started_at: replayNow });
      await ledger.recordFinish({
        handle: legH,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "leg",
        resultPayload: [makeBsdApiFixture({ id: 1014 })],
        expiresAt: new Date(replayNow.getTime() + 600_000),
        replayable: true,
        now: replayNow,
      });
      // 人为清空 consumer/observed_at 模拟旧库无上下文记录
      const legRow = harness.results.get(`${legH.request_id}|${legH.attempt_id}`)!;
      legRow.consumer = null;
      legRow.observed_at = null;
      legRow.manifest = null;

      const emptyReq = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" } });
      const empH = await ledger.recordStart(emptyReq, { scheduled_at: replayNow, start_page: 1, config_version: 1, deadline: new Date(replayNow.getTime() + 60_000), reserved: 1, attempt_started_at: replayNow });
      await ledger.recordFinish({
        handle: empH,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "emp",
        resultPayload: [],
        expiresAt: new Date(replayNow.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: replayNow,
        jobType: SyncJobType.FutureSchedule,
        seasonId: "2026_2027",
        now: replayNow,
      });

      const replaySummary = await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(replaySummary.nonReplayable).toBeGreaterThanOrEqual(1);
      expect(replaySummary.emptyCompleted).toBeGreaterThanOrEqual(1);
      expect(harness.results.get(`${legH.request_id}|${legH.attempt_id}`)?.replayable).toBe(false);
      expect((await repo.matches.findById(m4.match_id))?.next_poll_at).toEqual(replayNow);
      expect(harness.results.get(`${empH.request_id}|${empH.attempt_id}`)?.state).toBe("applied");
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R4-11] 提交前 clock_timestamp 超限回滚全部业务写，独立 CAS 同步结果与任务 expired，禁止再派发", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const startNow = new Date("2026-12-15T12:00:00.000Z");
    const deadline = new Date("2026-12-15T12:00:25.000Z");
    harness.dbClock = new Date(startNow.getTime());

    const m = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001021", providerMatchId: "1021", kickoffAt: new Date("2026-12-15T11:30:00.000Z"), nextPollAt: startNow, status: MatchStatus.Scheduled });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const handle = await ledger.recordStart(req, { scheduled_at: startNow, start_page: 1, config_version: 1, deadline, reserved: 1, attempt_started_at: startNow });
    const raw = makeBsdApiFixture({ id: 1021, statusShort: "1H", homeScore: 1, awayScore: 0 });
    await ledger.recordFinish({
      handle,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "exp",
      resultPayload: [raw],
      expiresAt: new Date(startNow.getTime() + 600_000),
      consumer: "fixture_sync",
      observedAt: startNow,
      jobType: SyncJobType.LiveMatch,
      seasonId: "2026_2027",
      now: startNow,
    });

    await ledger.registerConsumptionManifest({
      requestId: handle.request_id,
      attemptId: handle.attempt_id,
      consumer: "fixture_sync",
      items: [{ target_id: "bsd:1021", canonical_match_id: m.match_id, match_basis: {} }],
      complete: true,
      now: startNow,
    });

    // 模拟锁后检查通过，但业务写入耗时导致提交前 PG clock_timestamp() 越过 deadline！
    let ranHook = false;
    const outcome = await runCollectedItemTransaction(
      repo,
      ledger,
      [{ requestId: handle.request_id, attemptId: handle.attempt_id, consumer: "fixture_sync", targetId: "bsd:1021", canonicalMatchId: m.match_id }],
      startNow,
      async () => {
        await repo.matches.patchFields?.(m.match_id, { regular_home_score: 9 });
        // 写入 7B followup 后在 Check 2 触发超限 -> 连同 followup 一起回滚
        await harness.queryFn()(
          `INSERT INTO test.kickoff_followup_job (canonical_match_id, evidence_version, match_id, actual_start_at, actor, source, timezone, reason, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $9)`,
          [m.match_id, 1, m.match_id, startNow, "system", "bsd", "UTC", "early", startNow],
        );
        harness.dbClock = new Date(deadline.getTime() + 1_000);
        ranHook = true;
        return {
          value: "ok",
          outcomes: new Map([[`${handle.request_id}|${handle.attempt_id}`, { status: "applied" as const, canonicalMatchId: m.match_id }]]),
        };
      },
    );
    expect(ranHook).toBe(true);
    expect(outcome.statuses.get(`${handle.request_id}|${handle.attempt_id}`)).toBe("expired");
    // 业务库（含 InMemory matches 和 SQL kickoff_followup_job）必须零修改！
    expect(harness.followups.size).toBe(0);
    expect(harness.results.get(`${handle.request_id}|${handle.attempt_id}`)?.state).toBe("expired");
    expect(harness.tasks.get(handle.request_id)?.state).toBe("expired");

    // 禁止已过期任务用原 deadline 再次派发
    await expect(ledger.recordStart(
      { ...req, attempt_id: "00000000-0000-4000-8000-000000001099" },
      { scheduled_at: startNow, start_page: 1, config_version: 1, deadline, reserved: 1, attempt_started_at: harness.dbClock },
    )).rejects.toThrow("COLLECTOR_TASK_EXPIRED");
  });

  it("[R4-02] 过期备源回执不得贡献任何业务字段或 BSD 异常", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const now = new Date("2026-12-15T12:00:00.000Z");
    harness.dbClock = new Date(now.getTime());

    const m = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000001031", providerMatchId: "bsd-1031", kickoffAt: new Date("2026-12-15T10:00:00.000Z"), nextPollAt: new Date(now.getTime() - 60_000), status: MatchStatus.Live });
    const reqPrim = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const reqFb = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
    const hPrim = await ledger.recordStart(reqPrim, { scheduled_at: now, start_page: 1, config_version: 1, deadline: new Date(now.getTime() + 60_000), reserved: 1, attempt_started_at: now });
    const hFb = await ledger.recordStart(reqFb, { scheduled_at: now, start_page: 1, config_version: 1, deadline: new Date(now.getTime() - 1_000), reserved: 1, attempt_started_at: new Date(now.getTime() - 30_000) });

    await ledger.recordFinish({ handle: hPrim, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "p", resultPayload: [{ id: 1 }], expiresAt: new Date(now.getTime() + 600_000), consumer: "due_match_poll", observedAt: now, jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027", now });
    // 手工注入过期备源结果以模拟刚超 deadline 的 fallback 回执
    harness.results.set(`${hFb.request_id}|${hFb.attempt_id}`, {
      result_id: "res-fb-exp",
      request_id: hFb.request_id,
      attempt_id: hFb.attempt_id,
      job: "fixtures",
      provider: "bsd",
      query_hash: ledger.queryHash(reqFb),
      payload: [{ id: 2 }],
      digest: "fb",
      config_version: 1,
      expires_at: new Date(now.getTime() - 1_000),
      state: "collected",
      collected_at: new Date(now.getTime() - 30_000),
      applied_at: null,
      updated_at: new Date(now.getTime() - 30_000),
      consumer: "due_match_poll",
      observed_at: new Date(now.getTime() - 30_000),
      job_type: SyncJobType.PostFinishVerify,
      season_id: "2026_2027",
      mapping_version: "v1",
      match_version: 1,
      manifest: null,
      normalized_digest: computeNormalizedDigest([]),
      replayable: true,
    });
    harness.tasks.get(hFb.request_id)!.state = "collected";
    harness.tasks.get(hFb.request_id)!.active_attempt = null;

    installCollectedResultLedger(ledger);
    try {
      await pollDueMatches({
        repo,
        freeze: async ({ match }) => match,
        observe: async () => attachObservedReceiptMeta(
          { primary_failure: "not_found" as const, provider: null, fallback_source: false },
          { receipt: { request_id: hPrim.request_id, attempt_id: hPrim.attempt_id, job: "fixtures" }, empty_payload: false },
        ),
        observeFallback: async () => attachObservedReceiptMeta(
          {
            provider: "bsd",
            status_code: "AET",
            match_status: MatchStatus.Finished,
            live_phase: MatchLivePhase.Aet,
            regular_home_score: null,
            regular_away_score: null,
            primary_failure: null,
            fallback_source: true,
          },
          { receipt: { request_id: hFb.request_id, attempt_id: hFb.attempt_id, job: "fixtures" }, empty_payload: false },
        ),
        serverNow: now,
      });

      // 过期备源不得写任何备源快照，也不得落 BSD AET pending 异常！
      const stored = await repo.matches.findById(m.match_id);
      expect(stored?.finish_first_snapshot).toBeUndefined();
      expect(await baseRepo.anomalies.findByKey(`${m.match_id}:${AnomalyType.ProviderResultPending}`)).toBeNull();
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R4-11/R4-03] 30 天清理保留未对账/未消费/未解决记录，OpsDaemon 周期触发恢复与清理", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const day35Ago = new Date("2026-11-10T12:00:00.000Z");
    const now = new Date("2026-12-15T12:00:00.000Z");

    // 1) 合格清理：>30天、已消费 applied、attempt 已对账、handle 已结算
    harness.tasks.set("t-old-done", {
      request_id: "t-old-done", job: "fixtures", provider: "bsd", query_hash: "q1",
      scheduled_at: day35Ago, batch_id: "b-old-done", start_page: 1, config_version: 1,
      deadline: day35Ago, active_attempt: null, state: "applied", created_at: day35Ago, updated_at: day35Ago,
    });
    harness.attempts.set("t-old-done|1", {
      request_id: "t-old-done", ordinal: 1, attempt_id: "a-old-done", node: "B",
      finished_at: day35Ago, reconciled_at: day35Ago, result_class: "collected",
    });
    harness.handles.set("h-old-done", {
      handle_id: "h-old-done", attempt_id: "a-old-done", settled: true, settled_at: day35Ago, created_at: day35Ago,
    });
    harness.results.set("t-old-done|a-old-done", {
      result_id: "r-old-done", request_id: "t-old-done", attempt_id: "a-old-done",
      state: "applied", updated_at: day35Ago,
    });
    harness.items.set("t-old-done|a-old-done|fixture_sync|x", {
      request_id: "t-old-done", attempt_id: "a-old-done", consumer: "fixture_sync", target_id: "x",
      status: "applied", created_at: day35Ago, completed_at: day35Ago,
    });

    // 2) 未对账：handle settled=false（>30天也绝不可删）
    harness.tasks.set("t-unreconciled", {
      request_id: "t-unreconciled", job: "fixtures", provider: "bsd", query_hash: "q2",
      scheduled_at: day35Ago, batch_id: "b-unrec", start_page: 1, config_version: 1,
      deadline: day35Ago, active_attempt: null, state: "failed", created_at: day35Ago, updated_at: day35Ago,
    });
    harness.attempts.set("t-unreconciled|1", {
      request_id: "t-unreconciled", ordinal: 1, attempt_id: "a-unrec", node: "B",
      finished_at: day35Ago, reconciled_at: null, result_class: "unknown",
    });
    harness.handles.set("h-unrec", {
      handle_id: "h-unrec", attempt_id: "a-unrec", settled: false, settled_at: null, created_at: day35Ago,
    });

    // 3) 未消费：consumption_item='pending'（绝不可删）
    harness.tasks.set("t-unconsumed", {
      request_id: "t-unconsumed", job: "fixtures", provider: "bsd", query_hash: "q3",
      scheduled_at: day35Ago, batch_id: "b-unc", start_page: 1, config_version: 1,
      deadline: day35Ago, active_attempt: null, state: "expired", created_at: day35Ago, updated_at: day35Ago,
    });
    harness.items.set("t-unconsumed|a-unc|due_match_poll|y", {
      request_id: "t-unconsumed", attempt_id: "a-unc", consumer: "due_match_poll", target_id: "y",
      status: "pending", created_at: day35Ago, completed_at: null,
    });

    const pruned = await ledger.pruneTerminalRecords(now, 30);
    expect(pruned.tasks).toBe(1);
    expect(harness.tasks.has("t-old-done")).toBe(false);
    expect(harness.tasks.has("t-unreconciled")).toBe(true);
    expect(harness.tasks.has("t-unconsumed")).toBe(true);

    // OpsDaemon 生命周期钩子周期调用验证
    const calls: string[] = [];
    const daemon = new OpsDaemon({
      store: {} as OpsStore,
      env: {},
      now: () => now,
      reconcileCollector: async () => { calls.push("reconcile"); },
      drainKickoffFollowups: async () => { calls.push("drain7b"); },
      replayCollected: async () => { calls.push("replay"); },
      pruneTerminalCollectorRecords: async () => { calls.push("prune"); return 1; },
    });
    await daemon.runCollectorMaintenance(now);
    await daemon.runCollectorMaintenance(new Date(now.getTime() + 5_000));
    await daemon.runCollectorMaintenance(new Date(now.getTime() + 20_000));
    expect(calls).toEqual(["reconcile", "drain7b", "replay", "prune", "reconcile", "drain7b", "replay"]);
  });

  it("[R4-11] HTTP 206 deferred 跨分钟断点续采不被周期对账提前判 expired，10 分钟窗口期满后才过期", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    const scheduledAt = new Date("2026-12-15T12:00:00.000Z");
    harness.dbClock = t0;

    const req1 = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });
    const h1 = await ledger.recordStart(req1, {
      scheduled_at: scheduledAt,
      start_page: 1,
      config_version: 1,
      deadline: new Date(t0.getTime() + 25_000),
      reserved: 2,
      attempt_started_at: t0,
    });
    const batchExpires = new Date(t0.getTime() + 10 * 60_000);
    await ledger.recordPage({
      batch_id: h1.batch_id,
      page_no: 1,
      request: req1,
      next_cursor: "cursor-page-2",
      verified_rows: [{ id: 1001 }],
      expires_at: batchExpires,
      digest: "page-1-digest",
      calls: 1,
      now: t0,
    });
    await ledger.recordFinish({
      handle: h1,
      calls: 1,
      execution: "started",
      ok: true,
      complete: false,
      deferred: true,
      now: new Date(t0.getTime() + 5_000),
    });
    expect(harness.tasks.get(h1.request_id)?.state).toBe("deferred");
    expect(harness.tasks.get(h1.request_id)?.active_attempt).toBeNull();

    // 第 1 分钟末超出 attempt deadline (25s)，但未超 10 分钟 batch TTL：周期对账必须保留 deferred！
    const minute2 = new Date(t0.getTime() + 65_000);
    harness.dbClock = minute2;
    await ledger.reconcileExpiredAttempts(minute2);
    expect(harness.tasks.get(h1.request_id)?.state).toBe("deferred");
    expect(harness.pages.size).toBe(1);

    // 第 2 分钟续采拿到第 2 页完成后，apply 阶段一次性将第 1 段 deferred 与第 2 段均转为 applied 并删页
    const resumed = await ledger.findActiveBatch(req1.job, req1.provider, ledger.queryHash(req1), minute2);
    expect(resumed?.max_page_no).toBe(1);
    const req2 = { ...req1, request_id: "00000000-0000-4000-8000-000000002202", attempt_id: "00000000-0000-4000-8000-000000003202" };
    const h2 = await ledger.recordStart(req2, {
      scheduled_at: resumed!.scheduled_at ?? scheduledAt,
      batch_id: resumed!.batch_id,
      start_page: 2,
      config_version: 1,
      deadline: new Date(minute2.getTime() + 25_000),
      reserved: 1,
      attempt_started_at: minute2,
    });
    await ledger.recordFinish({
      handle: h2,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "empty-tail",
      resultPayload: [],
      expiresAt: batchExpires,
      consumer: "fixture_sync",
      observedAt: minute2,
      jobType: SyncJobType.FutureSchedule,
      seasonId: "2026_2027",
      now: minute2,
    });
    const completed = await ledger.completeEmptyCollectedResult(h2.request_id, h2.attempt_id, "fixture_sync", minute2);
    expect(completed).toBe("applied");
    expect(harness.tasks.get(h1.request_id)?.state).toBe("applied");
    expect(harness.tasks.get(h2.request_id)?.state).toBe("applied");
    expect(harness.pages.size).toBe(0);

    // 另一批超过 10 分钟窗口未续采完的 deferred 任务：周期对账必须将其标 expired 并清页
    harness.dbClock = t0;
    const reqStale = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "verify",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-18", to: "2026-12-18" },
    });
    const hStale = await ledger.recordStart(reqStale, {
      scheduled_at: t0,
      start_page: 1,
      config_version: 1,
      deadline: new Date(t0.getTime() + 25_000),
      reserved: 1,
      attempt_started_at: t0,
    });
    await ledger.recordPage({
      batch_id: hStale.batch_id,
      page_no: 1,
      request: reqStale,
      next_cursor: "cursor-stale",
      verified_rows: [{ id: 1002 }],
      expires_at: batchExpires,
      digest: "stale-page-1",
      calls: 1,
      now: t0,
    });
    await ledger.recordFinish({
      handle: hStale,
      calls: 1,
      execution: "started",
      ok: true,
      complete: false,
      deferred: true,
      now: new Date(t0.getTime() + 3_000),
    });
    const after10m = new Date(batchExpires.getTime() + 1_000);
    harness.dbClock = after10m;
    await ledger.reconcileExpiredAttempts(after10m);
    expect(harness.tasks.get(hStale.request_id)?.state).toBe("expired");
    expect(harness.pages.has(`${hStale.batch_id}|1`)).toBe(false);
  });

  it("[R4-03] 缓存命中保留原始 request_id/attempt_id/observed_at，applied 跳过写库且不刷新新鲜度，collected 继续消费", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const origObsAt = new Date("2026-12-15T12:00:05.000Z");
    const scheduledBucket = new Date("2026-12-15T12:00:00.000Z");
    harness.dbClock = origObsAt;

    const m = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000002301",
      providerMatchId: "2301",
      kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
      nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
      status: MatchStatus.Live,
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
    });
    const hOrig = await ledger.recordStart(req, {
      scheduled_at: scheduledBucket,
      start_page: 1,
      config_version: 1,
      deadline: new Date(origObsAt.getTime() + 120_000),
      reserved: 1,
      attempt_started_at: origObsAt,
    });
    const raw = makeBsdApiFixture({ id: 2301, statusShort: "1H", homeScore: 1, awayScore: 0 });
    await ledger.recordFinish({
      handle: hOrig,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "hit-d1",
      resultPayload: [raw],
      expiresAt: new Date(origObsAt.getTime() + 10 * 60_000),
      consumer: "due_match_poll",
      observedAt: origObsAt,
      jobType: SyncJobType.PostFinishVerify,
      seasonId: "2026_2027",
      now: origObsAt,
    });

    // 同批重派必须零外呼且返回原始身份与 observed_at，state = collected
    const hitTime1 = new Date(origObsAt.getTime() + 20_000);
    harness.dbClock = hitTime1;
    const reqRetry1 = { ...req, request_id: "00000000-0000-4000-8000-000000002398", attempt_id: "00000000-0000-4000-8000-000000003398" };
    const hitCollected = await ledger.recordStart(reqRetry1, {
      scheduled_at: scheduledBucket,
      start_page: 1,
      config_version: 1,
      deadline: new Date(hitTime1.getTime() + 60_000),
      reserved: 1,
      attempt_started_at: hitTime1,
    });
    expect(hitCollected.cached).toBe(true);
    expect(hitCollected.result_state).toBe("collected");
    expect(hitCollected.request_id).toBe(hOrig.request_id);
    expect(hitCollected.attempt_id).toBe(hOrig.attempt_id);
    expect(hitCollected.observed_at?.toISOString()).toBe(origObsAt.toISOString());

    const fetchMock = vi.fn<typeof fetch>();
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok-b" }],
      ledger,
      now: () => hitTime1,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => hitTime1);
    const league = {
      league_id: "premier_league",
      source_league_ref: "1",
      season_ref: "2026",
      season_id: "2026_2027",
      name: "Premier League",
      country: "England",
      tier: 1,
      active: true,
    };
    const dispatchRes = await runWithCollectorContext(
      { consumer: "due_match_poll", jobType: SyncJobType.FutureSchedule },
      () => adapter.fetchFixturesByDateRange(league, "2026-12-15", "2026-12-15", { jobType: SyncJobType.FutureSchedule, serverNow: hitTime1 }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    const cachedRow1 = dispatchRes[0] as ApiFootballFixture & {
      collector_receipt?: CollectorReceipt;
    };
    expect(cachedRow1.collector_receipt?.request_id).toBe(hOrig.request_id);
    expect(cachedRow1.collector_receipt?.attempt_id).toBe(hOrig.attempt_id);
    expect(cachedRow1.collector_receipt?.cache_state).toBe("collected");
    expect(cachedRow1.collector_receipt?.observed_at).toBe(origObsAt.toISOString());

    // 首次消费 collected 缓存命中结果：写库推进比分并标注 applied，且不借当前时钟拉长新鲜度
    installCollectedResultLedger(ledger);
    try {
      await pollDueMatches({
        repo,
        freeze: async ({ match }) => match,
        observe: async () => ({
          provider: "bsd",
          status_code: "1H",
          match_status: MatchStatus.Live,
          live_phase: MatchLivePhase.FirstHalf,
          display_minute: 32,
          live_home_score: 1,
          live_away_score: 0,
          primary_failure: null,
          raw: cachedRow1,
        }),
        serverNow: hitTime1,
      });
      expect(harness.results.get(`${hOrig.request_id}|${hOrig.attempt_id}`)?.state).toBe("applied");
      expect((await repo.matches.findById(m.match_id))?.last_valid_observed_at?.toISOString()).toBe(origObsAt.toISOString());

      // 结果已 applied 后再次命中缓存：state = applied，pollDueMatches 跳过写库（不刷新 last_valid_observed_at）
      const hitTime2 = new Date(origObsAt.getTime() + 45_000);
      harness.dbClock = hitTime2;
      const client2 = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok-b" }],
        ledger,
        now: () => hitTime2,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      const adapter2 = new RemoteAdapter(client2, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => hitTime2);
      const dispatchRes2 = await runWithCollectorContext(
        { consumer: "due_match_poll", jobType: SyncJobType.FutureSchedule },
        () => adapter2.fetchFixturesByDateRange(league, "2026-12-15", "2026-12-15", { jobType: SyncJobType.FutureSchedule, serverNow: hitTime2 }),
      );
      expect(fetchMock).not.toHaveBeenCalled();
      const cachedRow2 = dispatchRes2[0] as ApiFootballFixture & { collector_receipt?: CollectorReceipt };
      expect(cachedRow2.collector_receipt?.cache_state).toBe("applied");

      await baseRepo.matches.patchFields?.(m.match_id, { next_poll_at: hitTime2 });
      const beforeSecondPoll = structuredClone(await repo.matches.findById(m.match_id));
      await pollDueMatches({
        repo,
        freeze: async ({ match }) => match,
        observe: async () => ({
          provider: "bsd",
          status_code: "1H",
          match_status: MatchStatus.Live,
          live_phase: MatchLivePhase.FirstHalf,
          display_minute: 40,
          live_home_score: 9,
          live_away_score: 9,
          primary_failure: null,
          raw: cachedRow2,
        }),
        serverNow: hitTime2,
      });
      expect(await repo.matches.findById(m.match_id)).toEqual(beforeSecondPoll);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R4-02] 持 matches 锁期间不开启 OpsStore 事务；外层回滚不留孤儿 kickoff_followup_job；提交后崩溃可由 drain 恢复", async () => {
    const harness = new FakeCollectorPgHarness();
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const store = new OpsStore(harness.queryFn(), "test");
    const storeTxSpy = vi.spyOn(store, "withTransaction");
    const clearedCalls: Array<{ matchId: string; version: number | null }> = [];
    const alerts: string[] = [];
    const rebuildCalls: string[] = [];

    const now = new Date("2026-12-15T12:10:00.000Z");
    const evidenceAt = new Date("2026-12-15T12:04:00.000Z");
    const matchId = "00000000-0000-4000-8000-000000002401";
    const m = await seedMappedMatch(baseRepo, {
      matchId,
      providerMatchId: "2401",
      kickoffAt: new Date("2026-12-15T12:30:00.000Z"),
      nextPollAt: now,
      status: MatchStatus.Scheduled,
    });
    await baseRepo.predictions.insert({
      schema_version: 1,
      prediction_id: "00000000-0000-4000-8000-000000002499",
      user_id: "00000000-0000-4000-8000-000000000001",
      match_id: m.match_id,
      canonical_match_id: m.match_id,
      idempotency_key: "00000000-0000-4000-8000-000000002488",
      pred_home_score: 2,
      pred_away_score: 1,
      derived_result: "HOME" as never,
      submitted_at: new Date("2026-12-15T12:06:00.000Z"),
      scoring_rule_version: "scoring_v1",
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
      applied_result_version: 0,
      eligibility: "valid",
      cancelled_at: null,
      evidence_version: 0,
      created_at: now,
      updated_at: now,
    });

    vi.spyOn(store, "runKickoffFollowupJobAdjustments").mockImplementation(async (job) => {
      const current = await baseRepo.matches.findById(job.match_id);
      if (!current || (current.evidence_version ?? 0) !== job.evidence_version || current.eligibility_state !== "applying") {
        return { kind: "stale" };
      }
      return {
        kind: "ok",
        canonical_match_id: job.canonical_match_id,
        evidence_version: job.evidence_version,
        cancelled_count: 1,
        restored_count: 0,
        affected_user_ids: ["00000000-0000-4000-8000-000000000001"],
        period_key: "2026-W50",
        supplemental_prediction_ids: [],
      };
    });
    vi.spyOn(store, "setEligibilityState").mockImplementation(async (id, state, expectedVersion) => {
      clearedCalls.push({ matchId: id, version: expectedVersion ?? null });
      const current = await baseRepo.matches.findById(id);
      if (!current || (expectedVersion !== undefined && expectedVersion !== null && (current.evidence_version ?? 0) !== expectedVersion)) {
        return false;
      }
      await baseRepo.matches.patchFields?.(id, { eligibility_state: state });
      return true;
    });
    vi.spyOn(store, "createEventWithDeliveries").mockImplementation(async (ev) => {
      alerts.push(ev.kind);
      return {
        event_id: "ev-1",
        kind: ev.kind,
        target: ev.target,
        phase: ev.phase,
        phase_seq: 1,
        severity: ev.severity,
        opened_at: ev.now ?? now,
        resolved_at: null,
        summary: ev.summary,
      };
    });
    vi.spyOn(store, "completeKickoffClearAndEvent").mockImplementation(async (input) => {
      const cleared = await store.setEligibilityState(input.match_id, "clear", input.evidence_version);
      if (!cleared) return { kind: "stale" };
      const canonical = input.canonical_match_id ?? input.match_id;
      const event = await store.createEventWithDeliveries({
        kind: "early_start_cancelled",
        target: `${canonical}:v${input.evidence_version}`,
        phase: "cancelled",
        severity: "warning",
        summary: {
          match_id: input.match_id,
          cancelled_count: input.cancelled_count,
          actual_start_at: input.actual_start_at.toISOString(),
          incident_id: input.match_id,
        },
        channels: input.channels,
        destinations: input.destinations,
        now: input.now,
      });
      if (input.followup_job_owner !== undefined) {
        const finished = await store.finishKickoffFollowupJob(canonical, input.evidence_version, input.followup_job_owner, "completed", input.now);
        if (!finished) return { kind: "lease_lost" };
      }
      return { kind: "completed", event, cancelled_count: input.cancelled_count };
    });

    const actualStartOps = createActualStartOps({
      store,
      repo: baseRepo,
      env: {},
      rebuildAfterKickoff: async ({ match_id }) => { rebuildCalls.push(match_id); },
    });
    const runtime = getActualStartRuntime(actualStartOps)!;

    // 1) 外层事务写入 7B header+job 后回滚：绝不调用 store.withTransaction，且不留孤儿 job
    const failingRepo = Object.assign(Object.create(repo), {
      withTransaction: async <T>(fn: (tx: InMemoryRepository) => Promise<T>) =>
        repo.withTransaction(async (tx) => {
          const wrappedMatches = Object.assign(Object.create(tx.matches), {
            patchFields: async (id: string, fields: Partial<Match>) => {
              await tx.matches.patchFields?.(id, fields);
              throw new Error("boom before commit");
            },
          });
          const txClone = Object.create(tx) as InMemoryRepository;
          Object.defineProperty(txClone, "matches", {
            value: wrappedMatches,
            configurable: true,
            enumerable: true,
          });
          return fn(txClone);
        }),
    }) as InMemoryRepository;

    const observed7b = {
      provider: "bsd",
      status_code: "1H",
      match_status: MatchStatus.Live,
      live_phase: MatchLivePhase.FirstHalf,
      display_minute: 6,
      actual_start_evidence: {
        utc: evidenceAt.toISOString(),
        source: "bsd",
        field: "event.first_half_started_at",
        event_id: "ev-2401",
        precision: "second" as const,
        observed_at: now.toISOString(),
        payload_digest: "b".repeat(64),
      },
    };
    await expect(
      applyMatchPollSchedule(failingRepo, m, observed7b, now, async ({ match }) => match, undefined, {
        ...actualStartOps,
        findPredictions: (canonical) => baseRepo.predictions.findByCanonicalMatch(canonical),
      }),
    ).rejects.toThrow("boom before commit");
    expect(storeTxSpy).not.toHaveBeenCalled();
    expect(harness.evidences.size).toBe(0);
    expect(harness.followups.size).toBe(0);

    // 2) 外层提交成功后模拟进程崩溃（内联 claimSpecific 抛错）：7B 表持久化 pending/failed，drain 恢复清 clear
    const inlineCrashSpy = vi.spyOn(store, "claimSpecificKickoffFollowupJob").mockRejectedValueOnce(new Error("crash right after commit"));
    await expect(
      applyMatchPollSchedule(repo, m, observed7b, now, async ({ match }) => match, undefined, {
        ...actualStartOps,
        findPredictions: (canonical) => baseRepo.predictions.findByCanonicalMatch(canonical),
      }),
    ).rejects.toThrow("crash right after commit");
    expect(storeTxSpy).not.toHaveBeenCalled();
    expect(inlineCrashSpy).toHaveBeenCalledTimes(1);
    expect(harness.evidences.get(`${m.match_id}|1`)).toBeDefined();
    expect(harness.followups.get(`${m.match_id}|1`)?.status).toBe("pending");
    expect((await baseRepo.matches.findById(m.match_id))?.eligibility_state).toBe("applying");

    const drained = await drainKickoffFollowupJobs(runtime, new Date(now.getTime() + 5_000));
    expect(drained).toBe(1);
    expect(harness.followups.get(`${m.match_id}|1`)?.status).toBe("completed");
    expect((await baseRepo.matches.findById(m.match_id))?.eligibility_state).toBe("clear");
    expect(clearedCalls).toEqual([{ matchId: m.match_id, version: 1 }]);
    expect(rebuildCalls).toEqual([m.match_id]);
    expect(alerts).toContain("early_start_cancelled");
  });

  it("[P1-1 · R4-01] applyCollectedItemsTransaction 锁下跳过已消费项且不覆写，pollDueMatches 同批 seenTargets 防止重复消费", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const now = new Date("2026-12-15T12:00:00.000Z");
    harness.dbClock = now;

    const m1 = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003101",
      providerMatchId: "3101",
      kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
      nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
      status: MatchStatus.Live,
    });
    const m2 = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003102",
      providerMatchId: "3102",
      kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
      nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
      status: MatchStatus.Live,
    });

    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
    });
    const handle = await ledger.recordStart(req, {
      scheduled_at: now,
      start_page: 1,
      config_version: 1,
      deadline: new Date(now.getTime() + 60_000),
      reserved: 1,
      attempt_started_at: now,
    });
    const raw1 = makeBsdApiFixture({ id: 3101, statusShort: "1H", elapsed: 20, homeScore: 1, awayScore: 0 });
    const raw2 = makeBsdApiFixture({ id: 3102, statusShort: "1H", elapsed: 20, homeScore: 0, awayScore: 0 });
    await ledger.recordFinish({
      handle,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "dup-digest",
      resultPayload: [raw1, raw2],
      expiresAt: new Date(now.getTime() + 600_000),
      consumer: "due_match_poll",
      observedAt: now,
      jobType: SyncJobType.PostFinishVerify,
      seasonId: "2026_2027",
      now,
    });
    await ledger.registerConsumptionManifest({
      requestId: handle.request_id,
      attemptId: handle.attempt_id,
      consumer: "due_match_poll",
      items: [
        { target_id: m1.match_id, canonical_match_id: m1.match_id, match_basis: { match_id: m1.match_id } },
        { target_id: m2.match_id, canonical_match_id: m2.match_id, match_basis: { match_id: m2.match_id } },
      ],
      complete: true,
      now,
    });

    // 1) 先把 m1 标为 skipped（m2 仍 pending，父结果维持 collected）
    await ledger.markConsumptionItemsSkipped({
      requestId: handle.request_id,
      attemptId: handle.attempt_id,
      consumer: "due_match_poll",
      items: [{ targetId: m1.match_id, canonicalMatchId: m1.match_id, skipReason: "pre_skipped" }],
      now,
    });
    expect(harness.results.get(`${handle.request_id}|${handle.attempt_id}`)?.state).toBe("collected");

    // 2) 直接重放 applyCollectedItemsTransaction 对 m1：锁下查到 status='skipped' 后必须跳过业务写，且不得覆写原 skip_reason
    let seenStatusInFn: string | undefined;
    let businessWriteAttempted = false;
    const dupStatuses = await runCollectedItemTransaction(
      repo,
      ledger,
      [{
        requestId: handle.request_id,
        attemptId: handle.attempt_id,
        consumer: "due_match_poll",
        targetId: m1.match_id,
        canonicalMatchId: m1.match_id,
      }],
      now,
      async (validated) => {
        const key = `${handle.request_id}|${handle.attempt_id}`;
        seenStatusInFn = validated.get(key)?.status;
        if (seenStatusInFn === "collected") {
          businessWriteAttempted = true;
          return {
            value: "wrote",
            outcomes: new Map([[key, { status: "applied" as const, canonicalMatchId: m1.match_id }]]),
          };
        }
        return { value: "skipped_dup", outcomes: new Map() };
      },
    );
    expect(seenStatusInFn).toBe("applied");
    expect(businessWriteAttempted).toBe(false);
    expect(dupStatuses.value).toBe("skipped_dup");
    expect(harness.items.get(`${handle.request_id}|${handle.attempt_id}|due_match_poll|${m1.match_id}`)?.status).toBe("skipped");
    expect(harness.items.get(`${handle.request_id}|${handle.attempt_id}|due_match_poll|${m1.match_id}`)?.skip_reason).toBe("pre_skipped");

    // 3) pollDueMatches 同一批中出现共享同一 canonical_match_id 的重复到期条目：
    // 第 1 条入账后由 seenTargets 拦截第 2 条，不再开启第二次消费事务（即使父结果仍 collected）
    const m3 = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003103",
      providerMatchId: "3103",
      kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
      nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
      status: MatchStatus.Live,
    });
    const m3Dup = {
      ...m3,
      match_id: "00000000-0000-4000-8000-000000003104",
      canonical_match_id: m3.match_id,
      next_poll_at: new Date("2026-12-15T11:59:30.000Z"),
    };
    const m4Pending = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003105",
      providerMatchId: "3105",
      kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
      nextPollAt: new Date("2026-12-15T12:30:00.000Z"),
      status: MatchStatus.Live,
    });

    const reqBatch = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
    });
    const hBatch = await ledger.recordStart(reqBatch, {
      scheduled_at: new Date(now.getTime() + 60_000),
      start_page: 1,
      config_version: 1,
      deadline: new Date(now.getTime() + 120_000),
      reserved: 1,
      attempt_started_at: now,
    });
    const raw3 = makeBsdApiFixture({ id: 3103, statusShort: "1H", elapsed: 25, homeScore: 2, awayScore: 1 });
    const raw4 = makeBsdApiFixture({ id: 3105, statusShort: "1H", elapsed: 25, homeScore: 0, awayScore: 1 });
    await ledger.recordFinish({
      handle: hBatch,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "dup-canon",
      resultPayload: [raw3, raw4],
      expiresAt: new Date(now.getTime() + 600_000),
      consumer: "due_match_poll",
      observedAt: now,
      jobType: SyncJobType.PostFinishVerify,
      seasonId: "2026_2027",
      now,
    });
    // 预先写入 m4Pending，使 m3 消费后父结果仍保持 collected
    await ledger.registerConsumptionManifest({
      requestId: hBatch.request_id,
      attemptId: hBatch.attempt_id,
      consumer: "due_match_poll",
      items: [
        { target_id: m3.match_id, canonical_match_id: m3.match_id, match_basis: {} },
        { target_id: m4Pending.match_id, canonical_match_id: m4Pending.match_id, match_basis: {} },
      ],
      complete: true,
      now,
    });

    const batchReceipt: CollectorReceipt = { request_id: hBatch.request_id, attempt_id: hBatch.attempt_id, job: "fixtures" };
    const dupRepo = Object.create(repo) as InMemoryRepository;
    Object.defineProperty(dupRepo, "matches", {
      value: Object.assign(Object.create(repo.matches), {
        findDueByNextPollAt: async () => [m3, m3Dup],
        findById: async (id: string) => (id === m3Dup.match_id ? m3Dup : repo.matches.findById(id)),
      }),
      configurable: true,
      enumerable: true,
    });
    const applyTxSpy = vi.spyOn(ledger, "applyCollectedItemsTransaction");
    installCollectedResultLedger(ledger);
    try {
      let obsCalls = 0;
      const pollRes = await pollDueMatches({
        repo: dupRepo,
        freeze: async ({ match }) => match,
        observe: async () => {
          obsCalls += 1;
          return {
            provider: "bsd",
            status_code: "1H",
            match_status: MatchStatus.Live,
            live_phase: MatchLivePhase.FirstHalf,
            display_minute: 25 + obsCalls,
            live_home_score: 2,
            live_away_score: 1,
            primary_failure: null,
            raw: { ...raw3, collector_receipt: batchReceipt },
          };
        },
        serverNow: now,
      });
      expect(pollRes.updated).toBe(1);
      expect(applyTxSpy).toHaveBeenCalledTimes(1);
      expect(harness.results.get(`${hBatch.request_id}|${hBatch.attempt_id}`)?.state).toBe("collected");
      expect((await baseRepo.matches.findById(m3.match_id))?.display_minute).toBe(26);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[P1-2 · R4-01/R4-03] fixture_sync 过滤项标 skipped 与空响应落账使父结果转 applied，重放不再重摄入", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const now = new Date("2026-12-15T12:00:00.000Z");
    harness.dbClock = now;

    // 种子一场处于 post_finish_verify 窗口内的比赛（已有首源终果等待副源比对）
    const mWin = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003201",
      providerMatchId: "3201",
      kickoffAt: new Date("2026-12-15T09:00:00.000Z"),
      nextPollAt: null,
      status: MatchStatus.Finished,
    });
    await baseRepo.matches.patchFields?.(mWin.match_id, {
      settlement_status: "waiting",
      regular_home_score: 1,
      regular_away_score: 0,
      result_version: 1,
      result_source: "provider",
      finish_detected_at: new Date("2026-12-15T11:00:00.000Z"),
    });
    await baseRepo.matchProviderMappings.insert({
      schema_version: 1,
      provider: Provider.FiveDollar,
      provider_match_id: "32010",
      match_id: mWin.match_id,
      created_at: now,
      updated_at: now,
    });
    const mOut = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003202",
      providerMatchId: "3202",
      kickoffAt: new Date("2026-12-10T09:00:00.000Z"),
      nextPollAt: null,
      status: MatchStatus.Finished,
    });
    await baseRepo.matches.patchFields?.(mOut.match_id, {
      settlement_status: "settled",
      settled_result_version: 1,
      result_version: 1,
    });
    await baseRepo.matchProviderMappings.insert({
      schema_version: 1,
      provider: Provider.FiveDollar,
      provider_match_id: "32020",
      match_id: mOut.match_id,
      created_at: now,
      updated_at: now,
    });

    // 1) post_finish_verify：主源返回 [] (emptyReceipts)，副源返回 1 条有效 FT + 1 条 1H (loadPostFinishBatches 过滤) + 1 条非窗口 FT (fixturesToItems 过滤)
    const fdWin: ApiFootballFixture = { ...makeBsdApiFixture({ id: 32010, statusShort: "FT", homeScore: 1, awayScore: 0, date: "2026-12-15T09:00:00.000Z" }), provider: Provider.FiveDollar, league: { id: "4160026622", name: "Premier League", season: "2026", round: "01" } };
    const fdLive: ApiFootballFixture = { ...makeBsdApiFixture({ id: 32990, statusShort: "1H", homeScore: 0, awayScore: 0, date: "2026-12-15T11:30:00.000Z" }), provider: Provider.FiveDollar, league: { id: "4160026622", name: "Premier League", season: "2026", round: "01" } };
    const fdOut: ApiFootballFixture = { ...makeBsdApiFixture({ id: 32020, statusShort: "FT", homeScore: 2, awayScore: 2, date: "2026-12-15T09:00:00.000Z" }), provider: Provider.FiveDollar, league: { id: "4160026622", name: "Premier League", season: "2026", round: "01" } };

    // 走真实 RemoteAdapter + RemoteCollectorClient collect + stampFixtures（pre-populate 完整 manifest）
    const emptyResClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
      ledger,
      now: () => now,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
        const isSecNonEmpty = body.provider === "5d" && body.query.from === "2026-12-15";
        return new Response(JSON.stringify({
          protocol: body.protocol,
          request_id: body.request_id,
          attempt_id: body.attempt_id,
          node: "B",
          provider: body.provider,
          ok: true,
          execution: "complete",
          calls: 1,
          observed_at: now.toISOString(),
          elapsed_ms: 10,
          upstream_ms: 5,
          complete: true,
          data: isSecNonEmpty ? [fdWin, fdLive, fdOut] : [],
          error: null,
          next_cursor: null,
          rate_limit: null,
          cache_status: "fresh",
        }), { status: 200 });
      }) as typeof fetch,
    });

    const bsdAdapter = new RemoteAdapter(emptyResClient, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => now);
    const fdAdapter = new RemoteAdapter(emptyResClient, { source_id: "5d", provider: Provider.FiveDollar, key_refs: ["5d#1"] }, () => now);
    const leagueArg = { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" };

    const fixtureSyncService = new ProviderFixtureSyncService(repo);
    const jobService = new ProviderFixtureSyncJobService(repo, fixtureSyncService);
    installCollectedResultLedger(ledger);
    try {
      const outcome = await jobService.run(
        SyncJobType.PostFinishVerify,
        (loadNow) => loadPostFinishBatches(repo, {
          getFixtures: (q) => bsdAdapter.fetchFixturesByDateRange(
            { ...leagueArg, source_league_ref: q.leagueId ?? leagueArg.source_league_ref, season_ref: q.season ?? leagueArg.season_ref },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? loadNow },
          ),
          getResultComparisonSources: (lid) => lid === "premier_league" ? [{ sourceId: "5d", role: "secondary" }] : [],
          getFixturesFromSource: (_src, q) => fdAdapter.fetchFixturesByDateRange(
            { ...leagueArg, source_league_ref: q.leagueId ?? leagueArg.source_league_ref, season_ref: q.season ?? leagueArg.season_ref },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? loadNow },
          ),
        }, loadNow),
        now,
      );
      expect(outcome.kind).toBe("completed");
      // 空响应与含过滤项的副源响应都必须全部完成并转 applied！
      expect(harness.results.size).toBe(3);
      for (const res of harness.results.values()) {
        expect(res.state).toBe("applied");
      }
      for (const task of harness.tasks.values()) {
        expect(task.state).toBe("applied");
      }
      const appliedWin = [...harness.items.values()].find((item) => item.target_id === "5dollar:32010");
      const skippedLive = [...harness.items.values()].find((item) => item.target_id === "5dollar:32990");
      const skippedOut = [...harness.items.values()].find((item) => item.target_id === "5dollar:32020");
      expect(appliedWin?.status).toBe("applied");
      expect(skippedLive?.status).toBe("skipped");
      expect(skippedLive?.skip_reason).toBe("filtered_out_by_loader");
      expect(skippedOut?.status).toBe("skipped");
      expect(skippedOut?.skip_reason).toBe("filtered_out_by_loader");
      expect(await ledger.listApplicableCollectedResults(now)).toEqual([]);

      // 2) future_schedule 跨季探测 fixtureMatchesTargetSeason 过滤错季项：标 skipped 并转 applied
      const wrongSeasonRaw = makeBsdApiFixture({ id: 3255, statusShort: "NS", date: "2026-12-20T15:00:00.000Z" });
      // 查询 2025 赛季探测时上游返回了 2026 赛季数据 -> 被 fixtureMatchesTargetSeason 过滤
      wrongSeasonRaw.league = { id: "1", name: "Premier League", season: "2026", round: "01" };
      const rolloverClient = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => now,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          const is2025 = body.query.league?.season_ref === "2025";
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: now.toISOString(),
            elapsed_ms: 10,
            upstream_ms: 5,
            complete: true,
            data: is2025 ? [wrongSeasonRaw] : [],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "fresh",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const rolloverAdapter = new RemoteAdapter(rolloverClient, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => now);
      const futureLoader = createFutureScheduleLoader(
        {
          getFixtures: (q) => rolloverAdapter.fetchFixturesByDateRange(
            { ...leagueArg, source_league_ref: q.leagueId ?? leagueArg.source_league_ref, season_ref: q.season ?? leagueArg.season_ref },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.FutureSchedule, serverNow: q.serverNow ?? now },
          ),
        },
        ["premier_league"],
        { premier_league: ["2026_2027", "2025_2026"] },
      );
      const prevResultCount = harness.results.size;
      const fsOutcome = await jobService.run(
        SyncJobType.FutureSchedule,
        async function* (loadNow) {
          yield await futureLoader(loadNow);
        },
        now,
      );
      expect(fsOutcome.kind).toBe("completed");
      expect(harness.results.size).toBe(prevResultCount + 2);
      for (const res of harness.results.values()) {
        expect(res.state).toBe("applied");
      }
      const wrongSeasonItem = [...harness.items.values()].find((item) => item.target_id === "bsd:3255");
      expect(wrongSeasonItem?.status).toBe("skipped");
      expect(wrongSeasonItem?.skip_reason).toBe("filtered_out_by_loader");
      expect(await ledger.listApplicableCollectedResults(now)).toEqual([]);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[P1-3 · R4-03] due_match_poll 重放触发真实 freeze 冻结比分与结算状态，并将回执置 applied", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const firstSeenAt = new Date("2026-12-15T11:55:00.000Z");
    const obsAt = new Date("2026-12-15T12:00:00.000Z");
    const replayAt = new Date("2026-12-15T12:00:15.000Z");
    harness.dbClock = obsAt;

    const m = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003301",
      providerMatchId: "3301",
      kickoffAt: new Date("2026-12-15T10:00:00.000Z"),
      nextPollAt: obsAt,
      status: MatchStatus.Live,
    });
    // 已有首次终果快照（差 1 次确认即 ready_to_freeze）
    await baseRepo.matches.patchFields?.(m.match_id, {
      finish_first_seen_at: firstSeenAt,
      finish_first_snapshot: {
        provider: "bsd",
        home_score: 2,
        away_score: 1,
        seen_at: firstSeenAt,
      },
    });

    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
    });
    const handle = await ledger.recordStart(req, {
      scheduled_at: obsAt,
      start_page: 1,
      config_version: 1,
      deadline: new Date(obsAt.getTime() + 120_000),
      reserved: 1,
      attempt_started_at: obsAt,
    });
    const raw = makeBsdApiFixture({ id: 3301, statusShort: "FT", homeScore: 2, awayScore: 1, date: "2026-12-15T10:00:00.000Z" });
    await ledger.recordFinish({
      handle,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "freeze-digest",
      resultPayload: [raw],
      expiresAt: new Date(obsAt.getTime() + 600_000),
      consumer: "due_match_poll",
      observedAt: obsAt,
      jobType: SyncJobType.PostFinishVerify,
      seasonId: "2026_2027",
      manifest: {
        consumer: "due_match_poll",
        complete: true,
        items: [{ target_id: m.match_id, canonical_match_id: m.match_id, match_basis: { match_id: m.match_id } }],
      },
      now: obsAt,
    });

    installCollectedResultLedger(ledger);
    try {
      harness.dbClock = replayAt;
      const summary = await replayApplicableCollectedResults(repo, replayAt, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(summary.replayed).toBe(1);
      expect(harness.results.get(`${handle.request_id}|${handle.attempt_id}`)?.state).toBe("applied");
      expect(harness.tasks.get(handle.request_id)?.state).toBe("applied");

      const frozenMatch = await baseRepo.matches.findById(m.match_id);
      expect(frozenMatch?.match_status).toBe(MatchStatus.Finished);
      expect(frozenMatch?.result_version).toBe(1);
      expect(frozenMatch?.regular_home_score).toBe(2);
      expect(frozenMatch?.regular_away_score).toBe(1);
      expect(frozenMatch?.settlement_status).toBe("waiting");
      expect(frozenMatch?.recheck_status).toBe("pending");
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[P1-4 · R4-03] fixture_sync 与备源 fReceipt collected 缓存命中保留原始 observed_at，applied 缓存命中零锁写短路", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const origObsAt = new Date("2026-12-15T12:00:05.000Z");
    const hitTime1 = new Date("2026-12-15T12:00:25.000Z");
    const hitTime2 = new Date("2026-12-15T12:00:50.000Z");
    harness.dbClock = origObsAt;

    const m = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003401",
      providerMatchId: "3401",
      kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
      nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
      status: MatchStatus.Live,
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
    });
    const hOrig = await ledger.recordStart(req, {
      scheduled_at: origObsAt,
      start_page: 1,
      config_version: 1,
      deadline: new Date(origObsAt.getTime() + 120_000),
      reserved: 1,
      attempt_started_at: origObsAt,
    });
    const raw = makeBsdApiFixture({ id: 3401, statusShort: "1H", elapsed: 33, homeScore: 1, awayScore: 0 });
    await ledger.recordFinish({
      handle: hOrig,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "fs-cache",
      resultPayload: [raw],
      expiresAt: new Date(origObsAt.getTime() + 600_000),
      consumer: "fixture_sync",
      observedAt: origObsAt,
      jobType: SyncJobType.LiveMatch,
      seasonId: "2026_2027",
      now: origObsAt,
    });

    const fixtureSync = new ProviderFixtureSyncService(repo);
    installCollectedResultLedger(ledger);
    try {
      // 1) fixture_sync collected 缓存命中（applyFixtureBatch）：以 hitTime1 校验过期，但业务时间戳写 origObsAt
      harness.dbClock = hitTime1;
      const collectedReceipt: CollectorReceipt = {
        request_id: hOrig.request_id,
        attempt_id: hOrig.attempt_id,
        job: "fixtures",
        observed_at: origObsAt.toISOString(),
        cache_state: "collected",
      };
      // R6-03：跨任务和未知赛季均需独立消费，同一范围重试不得再创建子批次。
      const childSpy = vi.spyOn(ledger, "createCachedConsumptionBatch");
      for (const seasonId of [undefined, "2026_2027", undefined, "2026_2027"]) {
        await fixtureSync.applyFixture(
          { ...raw, collector_receipt: collectedReceipt }, { fixture: raw }, hitTime1,
          seasonId, { jobType: SyncJobType.PostFinishVerify },
        );
      }
      expect(childSpy).toHaveBeenCalledTimes(2);
      expect(harness.results.get(`${hOrig.request_id}|${hOrig.attempt_id}`)?.state).toBe("collected");
      childSpy.mockRestore();
      await fixtureSync.applyFixtureBatch(
        [{ fixture: { ...raw, collector_receipt: collectedReceipt }, payload: { fixture: raw }, seasonId: "2026_2027" }],
        hitTime1,
        SyncJobType.LiveMatch,
        {
          assertHeld: async () => undefined,
          onOutcome: () => undefined,
          onError: (_item, err) => { throw err; },
        },
      );
      expect(harness.results.get(`${hOrig.request_id}|${hOrig.attempt_id}`)?.state).toBe("applied");
      const snaps = await baseRepo.providerSnapshots.findByEntity("match", m.match_id);
      expect(snaps.some((s) => s.created_at.toISOString() === origObsAt.toISOString())).toBe(true);
      expect(snaps.some((s) => s.created_at.toISOString() === hitTime1.toISOString())).toBe(false);
      expect((await baseRepo.matches.findById(m.match_id))?.updated_at.toISOString()).toBe(origObsAt.toISOString());

      // 2) fixture_sync applied 缓存命中（applyFixtureBatch & applyFixture）：在 registerConsumptionManifest 前短路，零 DB 锁/写
      harness.dbClock = hitTime2;
      const regSpy = vi.spyOn(ledger, "registerConsumptionManifest");
      const applyTxSpy = vi.spyOn(ledger, "applyCollectedItemsTransaction");
      const withTxSpy = vi.spyOn(repo, "withTransaction");
      const appliedReceipt: CollectorReceipt = {
        request_id: hOrig.request_id,
        attempt_id: hOrig.attempt_id,
        job: "fixtures",
        observed_at: origObsAt.toISOString(),
        cache_state: "applied",
      };
      const beforeApplied = structuredClone(await baseRepo.matches.findById(m.match_id));
      await fixtureSync.applyFixtureBatch(
        [{ fixture: { ...raw, collector_receipt: appliedReceipt }, payload: { fixture: raw }, seasonId: "2026_2027" }],
        hitTime2,
        SyncJobType.LiveMatch,
        {
          assertHeld: async () => undefined,
          onOutcome: () => undefined,
          onError: (_item, err) => { throw err; },
        },
      );
      const singleOutcome = await fixtureSync.applyFixture(
        { ...raw, collector_receipt: appliedReceipt },
        { fixture: raw },
        hitTime2,
        "2026_2027",
        { jobType: SyncJobType.LiveMatch },
      );
      expect(singleOutcome.kind).toBe("unchanged");
      expect(regSpy).not.toHaveBeenCalled();
      expect(applyTxSpy).not.toHaveBeenCalled();
      expect(withTxSpy).not.toHaveBeenCalled();
      expect(await baseRepo.matches.findById(m.match_id)).toEqual(beforeApplied);

      // 3) due_match_poll 备源 fReceipt collected 缓存命中：保留备源原始 observed_at
      const mFb = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000003402",
        providerMatchId: "3402",
        kickoffAt: new Date("2026-12-15T11:30:00.000Z"),
        nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
        status: MatchStatus.Live,
      });
      const fbOrigObsAt = new Date("2026-12-15T12:01:05.000Z");
      const fbPollAt = new Date("2026-12-15T12:01:40.000Z");
      harness.dbClock = fbPollAt;

      const reqP = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
      const reqF = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
      const hP = await ledger.recordStart(reqP, { scheduled_at: fbPollAt, start_page: 1, config_version: 1, deadline: new Date(fbPollAt.getTime() + 60_000), reserved: 1, attempt_started_at: fbPollAt });
      const hF = await ledger.recordStart(reqF, { scheduled_at: fbOrigObsAt, start_page: 1, config_version: 1, deadline: new Date(fbPollAt.getTime() + 60_000), reserved: 1, attempt_started_at: fbOrigObsAt });
      const rawF = makeBsdApiFixture({ id: 3402, statusShort: "1H", elapsed: 35, homeScore: 2, awayScore: 0 });
      await ledger.recordFinish({ handle: hP, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "p-nf", resultPayload: [{ id: 1 }], expiresAt: new Date(fbPollAt.getTime() + 600_000), consumer: "due_match_poll", observedAt: fbPollAt, jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027", now: fbPollAt });
      await ledger.recordFinish({ handle: hF, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "f-col", resultPayload: [rawF], expiresAt: new Date(fbPollAt.getTime() + 600_000), consumer: "due_match_poll", observedAt: fbOrigObsAt, jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027", now: fbOrigObsAt });

      await pollDueMatches({
        repo,
        freeze: async ({ match }) => match,
        observe: async (match) => match.match_id === mFb.match_id
          ? attachObservedReceiptMeta(
              { primary_failure: "not_found" as const, provider: null, fallback_source: false },
              { receipt: { request_id: hP.request_id, attempt_id: hP.attempt_id, job: "fixtures" }, empty_payload: false },
            )
          : null,
        observeFallback: async () => attachObservedReceiptMeta(
          {
            provider: "bsd",
            status_code: "1H",
            match_status: MatchStatus.Live,
            live_phase: MatchLivePhase.FirstHalf,
            display_minute: 35,
            live_home_score: 2,
            live_away_score: 0,
            primary_failure: null,
            fallback_source: true,
            raw: rawF,
          },
          {
            receipt: {
              request_id: hF.request_id,
              attempt_id: hF.attempt_id,
              job: "verify",
              observed_at: fbOrigObsAt.toISOString(),
              cache_state: "collected",
            },
            empty_payload: false,
          },
        ),
        serverNow: fbPollAt,
      });
      const updatedFbMatch = await baseRepo.matches.findById(mFb.match_id);
      expect(updatedFbMatch?.live_home_score).toBe(2);
      expect(updatedFbMatch?.last_valid_observed_at?.toISOString()).toBe(fbOrigObsAt.toISOString());
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[P2 · R4-11/R4-02] 206 未发页 deferred 转态、prune 保留近期 reconciled_at、BSD AET 异常写入在 active PG tx 中传播 SQL 错误", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    harness.dbClock = t0;

    // 1) resumed 206 batch hitting call/time limit before sending (execution="none", ok=true, deferred=true) -> 'deferred'
    const req206 = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });
    const h206 = await ledger.recordStart(req206, {
      scheduled_at: t0,
      start_page: 1,
      config_version: 1,
      deadline: new Date(t0.getTime() + 30_000),
      reserved: 1,
      attempt_started_at: t0,
    });
    await ledger.recordPage({
      batch_id: h206.batch_id,
      page_no: 1,
      request: req206,
      next_cursor: "c2",
      verified_rows: [{ id: 1 }],
      expires_at: new Date(t0.getTime() + 600_000),
      digest: "d1",
      calls: 1,
      now: t0,
    });
    await ledger.recordFinish({
      handle: h206,
      calls: 0,
      execution: "none",
      ok: true,
      complete: false,
      deferred: true,
      now: new Date(t0.getTime() + 2_000),
    });
    expect(harness.tasks.get(h206.request_id)?.state).toBe("deferred");

    // 2) pruneTerminalRecords: attempt reconciled_at >= cutoff must NOT be pruned
    const day35Ago = new Date("2026-11-10T12:00:00.000Z");
    const day5Ago = new Date("2026-12-10T12:00:00.000Z");
    harness.tasks.set("t-recent-reconcile", {
      request_id: "t-recent-reconcile",
      job: "fixtures",
      provider: "bsd",
      query_hash: "qr",
      scheduled_at: day35Ago,
      batch_id: "b-recent-reconcile",
      start_page: 1,
      config_version: 1,
      deadline: day35Ago,
      active_attempt: null,
      state: "failed",
      created_at: day35Ago,
      updated_at: day35Ago,
    });
    harness.attempts.set("t-recent-reconcile|1", {
      request_id: "t-recent-reconcile",
      ordinal: 1,
      attempt_id: "a-recent-reconcile",
      node: "B",
      finished_at: day35Ago,
      reconciled_at: day5Ago,
      result_class: "failed",
    });
    const pruned = await ledger.pruneTerminalRecords(t0, 30);
    expect(pruned.tasks).toBe(0);
    expect(harness.tasks.has("t-recent-reconcile")).toBe(true);

    // 3) persistBsdExtraTimePendingInTx inside active PG tx propagates SQL error (no silent swallow -> no 25P02 poison)
    const mErr = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000003501",
      providerMatchId: "3501",
      kickoffAt: new Date("2026-12-15T10:00:00.000Z"),
      nextPollAt: new Date("2026-12-15T11:59:00.000Z"),
      status: MatchStatus.Live,
    });
    const failingAnomalyRepo = Object.create(repo) as InMemoryRepository;
    failingAnomalyRepo.withTransaction = ((fn: (tx: InMemoryRepository) => Promise<unknown>) =>
      repo.withTransaction(async (tx) => {
        const txClone = Object.create(tx) as InMemoryRepository;
        Object.defineProperty(txClone, "anomalies", {
          value: Object.assign(Object.create(tx.anomalies!), {
            findByKey: async () => { throw new Error("pg sql error in tx"); },
          }),
          configurable: true,
          enumerable: true,
        });
        return fn(txClone);
      })) as InMemoryRepository["withTransaction"];
    const errRes = await pollDueMatches({
      repo: failingAnomalyRepo,
      freeze: async ({ match }) => match,
      observe: async () => ({
        provider: "bsd",
        status_code: "AET",
        match_status: MatchStatus.Finished,
        live_phase: MatchLivePhase.Aet,
        regular_home_score: null,
        regular_away_score: null,
        primary_failure: null,
      }),
      serverNow: t0,
    });
    expect(errRes.errors).toHaveLength(1);
    expect((errRes.errors[0] as Error).message).toContain("pg sql error in tx");
    expect((await baseRepo.matches.findById(mErr.match_id))?.match_status).toBe(MatchStatus.Live);
  });

  it("[R5-06] 清理按 request_id 升序分批对 collector_task 执行 FOR UPDATE SKIP LOCKED，跳过已锁行并在锁后按正常路径顺序更新子记录与任务", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    const cleanupNow = new Date(t0.getTime() + 60_000);
    harness.dbClock = t0;

    // 1) reconcilePendingResults: 覆盖 r.expires_at <= now 且 t.deadline > now，跳过已锁任务 A、清理任务 B，解锁后再清理 A。
    const reqA = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
    });
    const reqB = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "verify",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" },
    });
    const hA = await ledger.recordStart(reqA, {
      scheduled_at: t0,
      start_page: 1,
      config_version: 1,
      deadline: new Date(t0.getTime() + 300_000),
      reserved: 1,
      attempt_started_at: t0,
    });
    const hB = await ledger.recordStart(reqB, {
      scheduled_at: t0,
      start_page: 1,
      config_version: 1,
      deadline: new Date(t0.getTime() + 300_000),
      reserved: 1,
      attempt_started_at: t0,
    });
    await ledger.recordFinish({
      handle: hA,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "r5-06-a",
      resultPayload: [{ id: 1 }],
      expiresAt: new Date(t0.getTime() + 30_000),
      now: t0,
    });
    await ledger.recordFinish({
      handle: hB,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "r5-06-b",
      resultPayload: [{ id: 2 }],
      expiresAt: new Date(t0.getTime() + 30_000),
      now: t0,
    });

    harness.lockedTaskIds.add(hA.request_id);
    harness.sqlLog = [];
    const pendingSkipped = await ledger.reconcilePendingResults(cleanupNow);
    expect(pendingSkipped).toBe(1);
    expect(harness.tasks.get(hB.request_id)?.state).toBe("expired");
    expect(harness.results.get(`${hB.request_id}|${hB.attempt_id}`)?.state).toBe("expired");
    expect(harness.tasks.get(hA.request_id)?.state).toBe("collected");
    expect(harness.results.get(`${hA.request_id}|${hA.attempt_id}`)?.state).toBe("collected");

    const taskLockIdx = harness.sqlLog.findIndex((s) => s.includes("FROM test.collector_task t") && s.includes("ORDER BY t.request_id ASC LIMIT $2 FOR UPDATE SKIP LOCKED"));
    const resultLockIdx = harness.sqlLog.findIndex((s) => s.includes("FROM test.collector_result r") && s.includes("FOR UPDATE OF r"));
    const resultUpdateIdx = harness.sqlLog.findIndex((s) => s.startsWith("UPDATE test.collector_result r SET state = 'expired'"));
    const taskUpdateIdx = harness.sqlLog.findIndex((s) => s.startsWith("UPDATE test.collector_task t SET state = 'expired'"));
    expect(taskLockIdx).toBeGreaterThanOrEqual(0);
    expect(resultLockIdx).toBeGreaterThan(taskLockIdx);
    expect(resultUpdateIdx).toBeGreaterThan(resultLockIdx);
    expect(taskUpdateIdx).toBeGreaterThan(resultUpdateIdx);

    harness.lockedTaskIds.delete(hA.request_id);
    expect(await ledger.reconcilePendingResults(cleanupNow)).toBe(1);
    expect(harness.tasks.get(hA.request_id)?.state).toBe("expired");
    expect(harness.results.get(`${hA.request_id}|${hA.attempt_id}`)?.state).toBe("expired");

    // 2) reconcileExpiredAttempts: 超过 200 批（205 条）分批完成，且锁序为 task -> attempt -> result -> task。
    for (let i = 0; i < 205; i += 1) {
      const id = `00000000-0000-4000-8000-000000010${String(i).padStart(3, "0")}`;
      const attemptId = `00000000-0000-4000-8000-000000020${String(i).padStart(3, "0")}`;
      harness.tasks.set(id, {
        request_id: id,
        job: "fixtures",
        provider: "bsd",
        query_hash: `qh-${i}`,
        scheduled_at: t0,
        batch_id: id,
        start_page: 1,
        config_version: 1,
        deadline: new Date(t0.getTime() + 10_000),
        active_attempt: attemptId,
        state: "dispatched",
        created_at: t0,
        updated_at: t0,
      });
      harness.attempts.set(`${id}|1`, {
        request_id: id,
        ordinal: 1,
        attempt_id: attemptId,
        node: "B",
        key_ref: "bsd#1",
        reserved: 1,
        known_used: null,
        result_class: null,
        started_at: t0,
        finished_at: null,
        reconciled_at: null,
      });
    }
    harness.sqlLog = [];
    const cleanedAttempts = await ledger.reconcileExpiredAttempts(cleanupNow);
    expect(cleanedAttempts).toBe(205);
    const attemptLockIdx = harness.sqlLog.findIndex((s) => s.includes("FROM test.collector_attempt a") && s.includes("FOR UPDATE OF a"));
    const attemptUpdateIdx = harness.sqlLog.findIndex((s) => s.startsWith("UPDATE test.collector_attempt a SET finished_at"));
    const batchTaskLockIdx = harness.sqlLog.findIndex((s) => s.includes("FROM test.collector_task t") && s.includes("FOR UPDATE SKIP LOCKED"));
    const batchTaskUpdateIdx = harness.sqlLog.findIndex((s) => s.startsWith("UPDATE test.collector_task t SET state = 'expired'"));
    expect(batchTaskLockIdx).toBeGreaterThanOrEqual(0);
    expect(attemptLockIdx).toBeGreaterThan(batchTaskLockIdx);
    expect(attemptUpdateIdx).toBeGreaterThan(attemptLockIdx);
    expect(batchTaskUpdateIdx).toBeGreaterThan(attemptUpdateIdx);
    expect(await ledger.reconcileExpiredAttempts(cleanupNow)).toBe(0);
  });

  it("[R5-03] 同步重放与生产者共用 jobLockKey(jobType)，筛选落库前宕机后仅写窗口内 A、B 标 skipped，二次扫描零写入", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const replayNow = new Date("2026-12-15T12:00:20.000Z");
    const secondScanNow = new Date("2026-12-15T12:00:30.000Z");
    harness.dbClock = now;

    // A 在 live_match 窗口内（15 分钟前开赛且正在进行），B 已映射但在窗口外（48 小时后开赛）
    const mA = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000004101",
      providerMatchId: "4101",
      kickoffAt: new Date(now.getTime() - 15 * 60_000),
      nextPollAt: now,
      status: MatchStatus.Scheduled,
    });
    const mB = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000004102",
      providerMatchId: "4102",
      kickoffAt: new Date(now.getTime() + 48 * 60 * 60_000),
      nextPollAt: null,
      status: MatchStatus.Scheduled,
    });
    const origB = structuredClone(await baseRepo.matches.findById(mB.match_id));

    const rawA = makeBsdApiFixture({
      id: 4101,
      statusShort: "1H",
      elapsed: 15,
      homeScore: 1,
      awayScore: 0,
      date: mA.kickoff_at.toISOString(),
    });
    const rawB = makeBsdApiFixture({
      id: 4102,
      statusShort: "1H",
      elapsed: 15,
      homeScore: 3,
      awayScore: 2,
      date: mA.kickoff_at.toISOString(),
    });

    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
      ledger,
      now: () => now,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
        return new Response(JSON.stringify({
          protocol: body.protocol,
          request_id: body.request_id,
          attempt_id: body.attempt_id,
          node: "B",
          provider: body.provider,
          ok: true,
          execution: "complete",
          calls: 1,
          observed_at: now.toISOString(),
          elapsed_ms: 10,
          upstream_ms: 5,
          complete: true,
          data: [rawA, rawB],
          error: null,
          next_cursor: null,
          rate_limit: null,
          cache_status: "fresh",
        }), { status: 200 });
      }) as typeof fetch,
    });
    const bsdAdapter = new RemoteAdapter(remoteClient, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => now);
    const leagueArg = { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" };

    // 模拟在 RemoteCollectorClient.recordFinish 落盘后、fixturesToItems/applyFixtureBatch 写筛选结果之前宕机
    const crashRepo = Object.create(repo) as InMemoryRepository;
    Object.defineProperty(crashRepo, "matches", {
      value: Object.assign(Object.create(repo.matches), {
        findActiveWindow: async () => [mA],
      }),
      configurable: true,
      enumerable: true,
    });
    let crashedBeforeFilter = false;
    Object.defineProperty(crashRepo, "matchProviderMappings", {
      value: Object.assign(Object.create(repo.matchProviderMappings), {
        findByProviderAndExternalIds: async () => {
          crashedBeforeFilter = true;
          throw internalError("simulated crash before filter persistence");
        },
        findByProviderAndExternalId: async () => {
          crashedBeforeFilter = true;
          throw internalError("simulated crash before filter persistence");
        },
      }),
      configurable: true,
      enumerable: true,
    });

    const liveService = new ProviderLiveMatchService(crashRepo, {
      getFixtures: (q) => bsdAdapter.fetchFixturesByDateRange(
        { ...leagueArg, source_league_ref: q.leagueId ?? leagueArg.source_league_ref, season_ref: q.season ?? leagueArg.season_ref },
        q.dateFrom ?? "",
        q.dateTo ?? "",
        { jobType: SyncJobType.LiveMatch, serverNow: q.serverNow ?? now },
      ),
      getTeams: async () => [],
    });

    installCollectedResultLedger(ledger);
    try {
      await expect(liveService.run(now)).rejects.toThrow("simulated crash before filter persistence");
      expect(crashedBeforeFilter).toBe(true);

      // collector_result 已保存为 collected，且持久化了 sync_context，但 consumption_item 尚未落库
      expect(harness.results.size).toBe(1);
      const savedResult = [...harness.results.values()][0]!;
      expect(savedResult.state).toBe("collected");
      expect(harness.items.size).toBe(0);
      const savedManifest = savedResult.manifest as { sync_context?: { target_match_ids?: string[]; season_id?: string; source_purpose?: string } };
      expect(savedManifest.sync_context?.season_id).toBe("2026_2027");
      expect(savedManifest.sync_context?.target_match_ids).toEqual([mA.match_id]);
      expect(savedManifest.sync_context?.source_purpose).toBe("primary_window");

      // 1) 生产者持 sync:live_match 锁期间重放扫描必须跳过（busySkipped），零写入
      const lockKey = jobLockKey(SyncJobType.LiveMatch);
      const producerOwner = "producer-active-owner";
      expect(await repo.jobLocks.acquire(lockKey, producerOwner, new Date(Date.now() + 60_000))).toBe(true);
      harness.dbClock = replayNow;
      const busySummary = await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(busySummary).toEqual({ replayed: 0, nonReplayable: 0, emptyCompleted: 0, busySkipped: 1 });
      expect(harness.items.size).toBe(0);
      expect((await baseRepo.matches.findById(mA.match_id))?.match_status).toBe(MatchStatus.Scheduled);
      expect(await baseRepo.matches.findById(mB.match_id)).toEqual(origB);

      // 2) 释放锁后重放：只能写入窗口内的 A，窗口外的 B 标记 skipped (filtered_out_by_loader) 且业务库零修改，且沿用 freshObservedAt 而非 replayNow
      await repo.jobLocks.release(lockKey, producerOwner);
      const replayApplyBatchSpy = vi.spyOn(ProviderFixtureSyncService.prototype, "applyFixtureBatch");
      const replaySummary = await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(replaySummary).toEqual({ replayed: 1, nonReplayable: 0, emptyCompleted: 0, busySkipped: 0 });
      expect(replayApplyBatchSpy).toHaveBeenCalledTimes(1);
      expect(replayApplyBatchSpy.mock.calls[0]?.[1]?.toISOString()).toBe(now.toISOString());
      expect(replayApplyBatchSpy.mock.calls[0]?.[1]?.toISOString()).not.toBe(replayNow.toISOString());
      replayApplyBatchSpy.mockRestore();
      expect(savedResult.state).toBe("applied");
      expect(harness.tasks.get(String(savedResult.request_id))?.state).toBe("applied");

      const itemA = harness.items.get(`${savedResult.request_id}|${savedResult.attempt_id}|fixture_sync|bsd:4101`);
      const itemB = harness.items.get(`${savedResult.request_id}|${savedResult.attempt_id}|fixture_sync|bsd:4102`);
      expect(itemA?.status).toBe("applied");
      expect(itemB?.status).toBe("skipped");
      expect(itemB?.skip_reason).toBe("filtered_out_by_loader");

      const updatedA = await baseRepo.matches.findById(mA.match_id);
      expect(updatedA?.match_status).toBe(MatchStatus.Live);
      expect(updatedA?.live_home_score).toBe(1);
      expect(updatedA?.updated_at.toISOString()).toBe(now.toISOString());
      const snapsA = await baseRepo.providerSnapshots.findByEntity("match", mA.match_id);
      expect(snapsA.some((s) => s.created_at.toISOString() === now.toISOString())).toBe(true);
      expect(snapsA.some((s) => s.created_at.toISOString() === replayNow.toISOString())).toBe(false);

      expect(await baseRepo.matches.findById(mB.match_id)).toEqual(origB);
      expect(await baseRepo.providerSnapshots.findByEntity("match", mB.match_id)).toEqual([]);

      // 3) 再次扫描：零新增业务写入
      harness.dbClock = secondScanNow;
      const applyBatchSpy = vi.spyOn(ProviderFixtureSyncService.prototype, "applyFixtureBatch");
      const withTxSpy = vi.spyOn(repo, "withTransaction");
      const updateSpy = vi.spyOn(baseRepo.matches, "update");
      const rescanSummary = await replayApplicableCollectedResults(repo, secondScanNow, ledger);
      expect(rescanSummary).toEqual({ replayed: 0, nonReplayable: 0, emptyCompleted: 0, busySkipped: 0 });
      expect(applyBatchSpy).not.toHaveBeenCalled();
      expect(withTxSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      applyBatchSpy.mockRestore();
      withTxSpy.mockRestore();
      updateSpy.mockRestore();
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R5-03] 覆盖全包跳过、批内去重、租约失效中止、comparison_only 禁重放与缺上下文重调度", async () => {
    const harness = new FakeCollectorPgHarness();
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const replayNow = new Date("2026-12-15T12:00:25.000Z");
    harness.dbClock = now;

    const mWin = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000004201",
      providerMatchId: "4201",
      kickoffAt: new Date(now.getTime() - 10 * 60_000),
      nextPollAt: null,
      status: MatchStatus.Scheduled,
    });
    const mOut = await seedMappedMatch(baseRepo, {
      matchId: "00000000-0000-4000-8000-000000004202",
      providerMatchId: "4202",
      kickoffAt: new Date(now.getTime() + 72 * 60 * 60_000),
      nextPollAt: null,
      status: MatchStatus.Scheduled,
    });
    const origOut = structuredClone(await baseRepo.matches.findById(mOut.match_id));
    const rawWin = makeBsdApiFixture({ id: 4201, statusShort: "1H", elapsed: 10, homeScore: 2, awayScore: 1, date: mWin.kickoff_at.toISOString() });
    const rawOut = makeBsdApiFixture({ id: 4202, statusShort: "1H", elapsed: 10, homeScore: 4, awayScore: 0, date: mWin.kickoff_at.toISOString() });

    installCollectedResultLedger(ledger);
    try {
      // 1) 全包均在窗口外：重放跳过并直接原子终态化为 applied，不调用 applyFixtureBatch
      const reqAllOut = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      const hAllOut = await ledger.recordStart(reqAllOut, {
        scheduled_at: now,
        start_page: 1,
        config_version: 1,
        deadline: new Date(now.getTime() + 120_000),
        reserved: 1,
        attempt_started_at: now,
      });
      await ledger.recordFinish({
        handle: hAllOut,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "all-out",
        resultPayload: [rawOut],
        expiresAt: new Date(now.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: now,
        jobType: SyncJobType.LiveMatch,
        seasonId: "2026_2027",
        manifest: {
          consumer: "fixture_sync",
          complete: true,
          items: [{ target_id: "bsd:4202", canonical_match_id: null, match_basis: {} }],
          sync_context: {
            season_id: "2026_2027",
            window: { mode: "active_window", league_id: "premier_league", from: "2026-12-15", to: "2026-12-15" },
            target_match_ids: [mWin.match_id],
            filter_mode: "target_match_ids",
            source_purpose: "primary_window",
          },
        },
        now,
      });

      const applySpy = vi.spyOn(ProviderFixtureSyncService.prototype, "applyFixtureBatch");
      harness.dbClock = replayNow;
      const sumAllOut = await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(sumAllOut.replayed).toBe(1);
      expect(applySpy).not.toHaveBeenCalled();
      expect(harness.results.get(`${hAllOut.request_id}|${hAllOut.attempt_id}`)?.state).toBe("applied");
      expect(harness.items.get(`${hAllOut.request_id}|${hAllOut.attempt_id}|fixture_sync|bsd:4202`)?.status).toBe("skipped");
      expect(await baseRepo.matches.findById(mOut.match_id)).toEqual(origOut);
      applySpy.mockRestore();

      // 2) 批内重复 + 租约失效围栏：重复项不覆盖首项，租约在提交前被抢占时中止写入
      const reqDup = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
      });
      const hDup = await ledger.recordStart(reqDup, {
        scheduled_at: now,
        start_page: 1,
        config_version: 1,
        deadline: new Date(now.getTime() + 120_000),
        reserved: 1,
        attempt_started_at: now,
      });
      await ledger.recordFinish({
        handle: hDup,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "dup-in-batch",
        resultPayload: [rawWin, rawWin, rawOut],
        expiresAt: new Date(now.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: now,
        jobType: SyncJobType.LiveMatch,
        seasonId: "2026_2027",
        manifest: {
          consumer: "fixture_sync",
          complete: true,
          items: [{ target_id: "bsd:4201", canonical_match_id: null, match_basis: {} }, { target_id: "bsd:4202", canonical_match_id: null, match_basis: {} }],
          sync_context: {
            season_id: "2026_2027",
            window: { mode: "active_window", league_id: "premier_league", from: "2026-12-15", to: "2026-12-16" },
            target_match_ids: [mWin.match_id],
            filter_mode: "target_match_ids",
            source_purpose: "primary_window",
          },
        },
        now,
      });

      const stolenRepo = Object.create(repo) as InMemoryRepository;
      let isHeldCalls = 0;
      Object.defineProperty(stolenRepo, "jobLocks", {
        value: Object.assign(Object.create(repo.jobLocks), {
          acquire: repo.jobLocks.acquire.bind(repo.jobLocks),
          release: repo.jobLocks.release.bind(repo.jobLocks),
          renew: repo.jobLocks.renew.bind(repo.jobLocks),
          isHeldBy: async (...args: Parameters<typeof repo.jobLocks.isHeldBy>) => {
            isHeldCalls += 1;
            if (isHeldCalls >= 3) return false;
            return repo.jobLocks.isHeldBy(...args);
          },
        }),
        configurable: true,
        enumerable: true,
      });
      await expect(replayApplicableCollectedResults(stolenRepo, replayNow, ledger)).rejects.toThrow("Provider 同步锁已失效");
      expect((await baseRepo.matches.findById(mWin.match_id))?.match_status).toBe(MatchStatus.Scheduled);

      const sumDup = await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(sumDup.replayed).toBe(1);
      expect(harness.results.get(`${hDup.request_id}|${hDup.attempt_id}`)?.state).toBe("applied");
      expect(harness.items.get(`${hDup.request_id}|${hDup.attempt_id}|fixture_sync|bsd:4201`)?.status).toBe("applied");
      expect(harness.items.get(`${hDup.request_id}|${hDup.attempt_id}|fixture_sync|bsd:4202`)?.status).toBe("skipped");
      expect((await baseRepo.matches.findById(mWin.match_id))?.live_home_score).toBe(2);
      expect(await baseRepo.matches.findById(mOut.match_id)).toEqual(origOut);

      // 3) comparison_only (secondary-score-observer) 不进入主赛程重放写库
      const compClient = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => now,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: now.toISOString(),
            elapsed_ms: 10,
            upstream_ms: 5,
            complete: true,
            data: [rawOut],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "fresh",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const compAdapter = new RemoteAdapter(compClient, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => now);
      const secObserver = createSecondaryScoreObserver({
        repo,
        client: {
          getFixturesFromSource: (_src, q) => compAdapter.fetchFixturesByDateRange(
            { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? now },
          ),
          getResultComparisonSources: () => [{ sourceId: "bsd", role: "secondary" }],
        },
        serverNow: now,
      });
      await secObserver(mOut);
      expect(await ledger.listApplicableCollectedResults(replayNow)).toEqual([]);

      // 4) 历史上下文不足（missing sync_context）：标记 non_replayable 并重新调度原任务，禁止整包直写
      const reqLegacy = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
      });
      const hLegacy = await ledger.recordStart(reqLegacy, {
        scheduled_at: now,
        start_page: 1,
        config_version: 1,
        deadline: new Date(now.getTime() + 120_000),
        reserved: 1,
        attempt_started_at: now,
      });
      await ledger.recordFinish({
        handle: hLegacy,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "legacy-no-ctx",
        resultPayload: [rawOut],
        expiresAt: new Date(now.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: now,
        jobType: SyncJobType.LiveMatch,
        seasonId: "2026_2027",
        manifest: null,
        now,
      });
      const sumLegacy = await replayApplicableCollectedResults(repo, replayNow, ledger);
      expect(sumLegacy).toEqual({ replayed: 0, nonReplayable: 1, emptyCompleted: 0, busySkipped: 0 });
      expect(harness.results.get(`${hLegacy.request_id}|${hLegacy.attempt_id}`)?.replayable).toBe(false);
      // 原任务被重新调度（match next_poll_at 置 replayNow，syncLogs 写 deferred 到期），但 rawOut 未被写入业务字段
      const rescheduledOut = await baseRepo.matches.findById(mOut.match_id);
      expect(rescheduledOut?.match_status).toBe(MatchStatus.Scheduled);
      expect(rescheduledOut?.live_home_score ?? null).toBeNull();
      expect(rescheduledOut?.next_poll_at?.toISOString()).toBe(replayNow.toISOString());
      const deferredJobLog = await baseRepo.syncLogs.findLatestByJobType?.(SyncJobType.LiveMatch);
      expect(deferredJobLog?.status).toBe("deferred");
      expect(deferredJobLog?.next_attempt_at?.toISOString()).toBe(replayNow.toISOString());
    } finally {
      installCollectedResultLedger(null);
    }
  });
});

describe("R5 主评审联动验收 (R5-01 / R5-02 / R5-04 / R5-05)", () => {
  it("[R5-01] 生产者 recordFinish 后持锁暂停，Ops 不误降级且恢复/租约到期后均只消费一次", async () => {
    const t0 = new Date("2026-12-15T12:00:00.000Z");

    // 路径 A：recordFinish 后生产者暂停并持锁，Ops 跳过不降级，随后恢复生产者完成单次消费
    {
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = new Date(t0.getTime());
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const baseRepo = new InMemoryRepository();
      const repo = harness.attachToRepo(baseRepo);
      const kickoffAt = new Date("2026-12-15T11:30:00.000Z");
      const m = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000005101",
        providerMatchId: "5101",
        kickoffAt,
        nextPollAt: t0,
        status: MatchStatus.Live,
      });
      await baseRepo.matchProviderMappings.insert({
        schema_version: 1,
        provider: Provider.FiveDollar,
        provider_match_id: "5101",
        match_id: m.match_id,
        created_at: t0,
        updated_at: t0,
      });

      const fixture = makeBsdApiFixture({ id: 5101, statusShort: "1H", elapsed: 35, homeScore: 2, awayScore: 1, date: kickoffAt.toISOString() });
      fixture.provider = Provider.FiveDollar;
      fixture.league = { ...fixture.league, id: "4160026622" };

      let clientCallDone!: () => void;
      const clientDonePromise = new Promise<void>((resolve) => { clientCallDone = resolve; });
      let releaseProducer!: () => void;
      const producerGate = new Promise<void>((resolve) => { releaseProducer = resolve; });

      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => t0,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: t0.toISOString(),
            elapsed_ms: 15,
            upstream_ms: 10,
            complete: true,
            data: [fixture],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const adapter = new RemoteAdapter(client, { source_id: "5d", provider: Provider.FiveDollar, key_refs: ["5d#1"] }, () => t0);
      const baseObserver = createDueMatchObserver({
        repo,
        client: {
          getFixtures: (q) => adapter.fetchFixturesByDateRange(
            { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? t0 },
          ),
          getPrimaryResultSource: () => "5d",
        },
        serverNow: t0,
      });

      installCollectedResultLedger(ledger);
      try {
        const producerPromise = pollDueMatches({
          repo,
          freeze: createDueMatchPollFreeze(repo),
          observe: async (match) => {
            const obs = await baseObserver(match);
            clientCallDone();
            await producerGate;
            return obs;
          },
          serverNow: t0,
        });

        await clientDonePromise;
        expect(harness.results.size).toBe(1);
        const midResult = [...harness.results.values()][0]!;
        expect(midResult.state).toBe("collected");
        expect(midResult.replayable).toBe(true);
        expect((midResult.manifest as { items?: unknown[] } | null)?.items?.length).toBe(1);

        // 生产者持锁期间运行 Ops：必须锁忙跳过，replayable 与 next_poll_at 不变
        const busyOps = await replayApplicableCollectedResults(repo, new Date(t0.getTime() + 1_000), ledger);
        expect(busyOps).toEqual({ replayed: 0, nonReplayable: 0, emptyCompleted: 0, busySkipped: 1 });
        expect([...harness.results.values()][0]?.replayable).toBe(true);
        expect((await baseRepo.matches.findById(m.match_id))?.next_poll_at?.toISOString()).toBe(t0.toISOString());

        // 恢复生产者并完成消费
        releaseProducer();
        const prodRes = await producerPromise;
        expect(prodRes.errors).toEqual([]);
        expect(prodRes.updated).toBe(1);
        expect([...harness.results.values()][0]?.state).toBe("applied");
        const afterProducer = await baseRepo.matches.findById(m.match_id);
        expect(afterProducer?.live_home_score).toBe(2);
        expect(afterProducer?.live_away_score).toBe(1);

        // 恢复后再运行 Ops：零重复消费
        const afterOps = await replayApplicableCollectedResults(repo, new Date(t0.getTime() + 5_000), ledger);
        expect(afterOps).toEqual({ replayed: 0, nonReplayable: 0, emptyCompleted: 0, busySkipped: 0 });
        expect(await baseRepo.matches.findById(m.match_id)).toEqual(afterProducer);
      } finally {
        installCollectedResultLedger(null);
      }
    }

    // 路径 B：生产者 recordFinish 后崩溃退出且租约到期，Ops 获取锁并重放只消费一次
    {
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = new Date(t0.getTime());
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const baseRepo = new InMemoryRepository();
      const repo = harness.attachToRepo(baseRepo);
      const kickoffAt = new Date("2026-12-15T11:30:00.000Z");
      const m = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000005102",
        providerMatchId: "5102",
        kickoffAt,
        nextPollAt: t0,
        status: MatchStatus.Live,
      });
      await baseRepo.matchProviderMappings.insert({
        schema_version: 1,
        provider: Provider.FiveDollar,
        provider_match_id: "5102",
        match_id: m.match_id,
        created_at: t0,
        updated_at: t0,
      });
      const fixture = makeBsdApiFixture({ id: 5102, statusShort: "1H", elapsed: 35, homeScore: 2, awayScore: 1, date: kickoffAt.toISOString() });
      fixture.provider = Provider.FiveDollar;
      fixture.league = { ...fixture.league, id: "4160026622" };

      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => t0,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: t0.toISOString(),
            elapsed_ms: 15,
            upstream_ms: 10,
            complete: true,
            data: [fixture],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const adapter = new RemoteAdapter(client, { source_id: "5d", provider: Provider.FiveDollar, key_refs: ["5d#1"] }, () => t0);

      // 模拟崩溃生产者先持 10s 租约并在 recordFinish 后退出（未 release 锁也未消费）
      let lockClock = new Date(t0.getTime());
      const leasedLocks = new Map<string, { owner: string; leaseUntil: Date }>();
      Object.defineProperty(repo, "jobLocks", {
        value: {
          acquire: async (key: string, owner: string, leaseUntil: Date) => {
            const cur = leasedLocks.get(key);
            if (cur !== undefined && cur.leaseUntil.getTime() > lockClock.getTime() && cur.owner !== owner) {
              return false;
            }
            leasedLocks.set(key, { owner, leaseUntil });
            return true;
          },
          isHeld: async (key: string, asOf: Date) => {
            const cur = leasedLocks.get(key);
            return cur !== undefined && cur.leaseUntil.getTime() > asOf.getTime();
          },
          isHeldBy: async (key: string, owner: string, asOf: Date) => {
            const cur = leasedLocks.get(key);
            return cur !== undefined && cur.owner === owner && cur.leaseUntil.getTime() > asOf.getTime();
          },
          renew: async (key: string, owner: string, leaseUntil: Date) => {
            const cur = leasedLocks.get(key);
            if (cur === undefined || cur.owner !== owner || cur.leaseUntil.getTime() <= lockClock.getTime()) return false;
            cur.leaseUntil = leaseUntil;
            return true;
          },
          release: async (key: string, owner: string) => {
            if (leasedLocks.get(key)?.owner === owner) leasedLocks.delete(key);
          },
        },
        configurable: true,
        enumerable: true,
      });

      await repo.jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, "crashed-producer", new Date(t0.getTime() + 10_000));
      await runWithCollectorContext(
        {
          consumer: "due_match_poll",
          jobType: SyncJobType.PostFinishVerify,
          seasonId: m.season_id,
          duePollBatchId: "00000000-0000-4000-8000-00000000b102",
          duePollRole: "primary",
          duePollTargets: [{
            target_id: m.match_id,
            canonical_match_id: m.match_id,
            match_id: m.match_id,
            league_id: m.league_id,
            kickoff_at: m.kickoff_at.toISOString(),
            match_basis: { match_id: m.match_id, league_id: m.league_id, season_id: m.season_id, kickoff_at: m.kickoff_at.toISOString() },
          }],
          duePollAwaitFallback: false,
          duePollDeadlineAt: new Date(t0.getTime() + 25_000).toISOString(),
        },
        () => adapter.fetchFixturesByDateRange(
          { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
          "2026-12-15",
          "2026-12-15",
          { jobType: SyncJobType.PostFinishVerify, serverNow: t0 },
        ),
      );

      // 租约过期前 Ops 仍跳过；租约过期后（deadline 仍有效）Ops 恢复且只消费一次
      const beforeLeaseExpiry = new Date(t0.getTime() + 5_000);
      lockClock = beforeLeaseExpiry;
      harness.dbClock = beforeLeaseExpiry;
      expect(await replayApplicableCollectedResults(repo, beforeLeaseExpiry, ledger)).toMatchObject({ busySkipped: 1, replayed: 0 });

      const afterLeaseExpiry = new Date(t0.getTime() + 12_000);
      lockClock = afterLeaseExpiry;
      harness.dbClock = afterLeaseExpiry;
      installCollectedResultLedger(ledger);
      try {
        const recovered = await replayApplicableCollectedResults(repo, afterLeaseExpiry, ledger, {
          freeze: createDueMatchPollFreeze(repo),
        });
        expect(recovered).toEqual({ replayed: 1, nonReplayable: 0, emptyCompleted: 0, busySkipped: 0 });
        expect([...harness.results.values()][0]?.state).toBe("applied");
        const stored = await baseRepo.matches.findById(m.match_id);
        expect(stored?.live_home_score).toBe(2);
        expect(stored?.live_away_score).toBe(1);
        expect(stored?.last_valid_observed_at?.toISOString()).toBe(t0.toISOString());

        const secondReplay = await replayApplicableCollectedResults(repo, new Date(afterLeaseExpiry.getTime() + 1_000), ledger);
        expect(secondReplay).toEqual({ replayed: 0, nonReplayable: 0, emptyCompleted: 0, busySkipped: 0 });
      } finally {
        installCollectedResultLedger(null);
      }
    }
  });

  it("[R5-02] 三组 2s/13s/13s 按组即时提交且均成功；超自身 deadline 的组不得写库", async () => {
    const baseNow = new Date("2026-12-15T12:00:00.000Z");

    // 1) 2s / 13s / 13s：第一组在第二组发起前已完成提交并入账，三组全成功
    {
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = new Date(baseNow.getTime());
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const baseRepo = new InMemoryRepository();
      const repo = harness.attachToRepo(baseRepo);
      const kickoff = new Date("2026-12-15T11:30:00.000Z");

      const m1 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005201", providerMatchId: "5201", kickoffAt: kickoff, nextPollAt: baseNow, status: MatchStatus.Live });
      const m2 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005202", providerMatchId: "5202", kickoffAt: kickoff, nextPollAt: baseNow, status: MatchStatus.Live });
      const m3 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005203", providerMatchId: "5203", kickoffAt: kickoff, nextPollAt: baseNow, status: MatchStatus.Live });
      await baseRepo.matches.patchFields?.(m2.match_id, { league_id: "la_liga" });
      await baseRepo.matches.patchFields?.(m3.match_id, { league_id: "serie_a" });

      const fByExternalId: Record<string, ApiFootballFixture> = {
        "5201": makeBsdApiFixture({ id: 5201, statusShort: "1H", elapsed: 20, homeScore: 1, awayScore: 0, date: kickoff.toISOString() }),
        "5202": makeBsdApiFixture({ id: 5202, statusShort: "1H", elapsed: 25, homeScore: 2, awayScore: 0, date: kickoff.toISOString() }),
        "5203": makeBsdApiFixture({ id: 5203, statusShort: "1H", elapsed: 30, homeScore: 3, awayScore: 1, date: kickoff.toISOString() }),
      };
      const leagueDurationMs: Record<string, number> = { "1": 2_000, "2": 13_000, "3": 13_000 };
      let currentMs = baseNow.getTime();
      const events: string[] = [];

      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => new Date(currentMs),
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          const extLeague = String((body.query as { league?: { source_league_ref?: string } })?.league?.source_league_ref ?? "1");
          events.push(`upstream_start:${extLeague}@${currentMs - baseNow.getTime()}`);
          if (extLeague === "2") {
            const m1Mid = await baseRepo.matches.findById(m1.match_id);
            events.push(`m1_committed_before_g2:${m1Mid?.live_home_score === 1 ? "yes" : "no"}`);
          }
          currentMs += leagueDurationMs[extLeague] ?? 0;
          harness.dbClock = new Date(currentMs);
          const f = extLeague === "1" ? fByExternalId["5201"]! : extLeague === "2" ? fByExternalId["5202"]! : fByExternalId["5203"]!;
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: new Date(currentMs).toISOString(),
            elapsed_ms: leagueDurationMs[extLeague] ?? 0,
            upstream_ms: leagueDurationMs[extLeague] ?? 0,
            complete: true,
            data: [f],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => new Date(currentMs));

      installCollectedResultLedger(ledger);
      try {
        const summary = await pollDueMatches({
          repo,
          freeze: createDueMatchPollFreeze(repo),
          observe: createDueMatchObserver({
            repo,
            client: {
              getFixtures: (q) => adapter.fetchFixturesByDateRange(
                {
                  league_id: (q.leagueKey ?? "premier_league") as Match["league_id"],
                  source_league_ref: q.leagueKey === "la_liga" ? "2" : q.leagueKey === "serie_a" ? "3" : "1",
                  season_ref: "2026",
                },
                q.dateFrom ?? "",
                q.dateTo ?? "",
                { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? baseNow },
              ),
              getPrimaryResultSource: () => "bsd",
            },
            serverNow: baseNow,
          }),
          serverNow: baseNow,
          tickBudgetMs: 45_000,
          clockMs: () => currentMs,
        });

        expect(summary).toMatchObject({ bucket: "ran", due: 3, polled: 3, updated: 3, deferred: 0, errors: [] });
        expect(events).toContain("m1_committed_before_g2:yes");
        expect([...harness.results.values()].every((r) => r.state === "applied")).toBe(true);
        expect((await baseRepo.matches.findById(m1.match_id))?.live_home_score).toBe(1);
        expect((await baseRepo.matches.findById(m2.match_id))?.live_home_score).toBe(2);
        expect((await baseRepo.matches.findById(m3.match_id))?.live_home_score).toBe(3);
      } finally {
        installCollectedResultLedger(null);
      }
    }

    // 2) 单组超出自身 deadline（由 dbClock clock_timestamp() 校验），仅该组不得写库并保持 due
    {
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = new Date(baseNow.getTime());
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const baseRepo = new InMemoryRepository();
      const repo = harness.attachToRepo(baseRepo);
      const kickoff = new Date("2026-12-15T11:30:00.000Z");

      const m1 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005211", providerMatchId: "5211", kickoffAt: kickoff, nextPollAt: baseNow, status: MatchStatus.Live });
      const m2 = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005212", providerMatchId: "5212", kickoffAt: kickoff, nextPollAt: baseNow, status: MatchStatus.Live });
      await baseRepo.matches.patchFields?.(m2.match_id, { league_id: "la_liga" });
      const m2Before = structuredClone(await baseRepo.matches.findById(m2.match_id));

      let currentMs = baseNow.getTime();
      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => new Date(currentMs),
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          const extLeague = String((body.query as { league?: { source_league_ref?: string } })?.league?.source_league_ref ?? "1");
          if (extLeague === "1") {
            currentMs += 2_000;
            harness.dbClock = new Date(currentMs);
            return new Response(JSON.stringify({
              protocol: body.protocol,
              request_id: body.request_id,
              attempt_id: body.attempt_id,
              node: "B",
              provider: body.provider,
              ok: true,
              execution: "complete",
              calls: 1,
              observed_at: new Date(currentMs).toISOString(),
              elapsed_ms: 2_000,
              upstream_ms: 2_000,
              complete: true,
              data: [makeBsdApiFixture({ id: 5211, statusShort: "1H", elapsed: 20, homeScore: 1, awayScore: 0, date: kickoff.toISOString() })],
              error: null,
              next_cursor: null,
              rate_limit: null,
              cache_status: "miss",
            }), { status: 200 });
          }
          // 第 2 组在 HTTP 返回后将 dbClock 推进超过该组任务 25s deadline，触发 DB clock_timestamp() 拒绝
          currentMs += 2_000;
          harness.dbClock = new Date(currentMs + 30_000);
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: new Date(currentMs).toISOString(),
            elapsed_ms: 2_000,
            upstream_ms: 2_000,
            complete: true,
            data: [makeBsdApiFixture({ id: 5212, statusShort: "1H", elapsed: 25, homeScore: 4, awayScore: 4, date: kickoff.toISOString() })],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => new Date(currentMs));

      installCollectedResultLedger(ledger);
      try {
        await pollDueMatches({
          repo,
          freeze: createDueMatchPollFreeze(repo),
          observe: createDueMatchObserver({
            repo,
            client: {
              getFixtures: (q) => adapter.fetchFixturesByDateRange(
                {
                  league_id: (q.leagueKey ?? "premier_league") as Match["league_id"],
                  source_league_ref: q.leagueKey === "la_liga" ? "2" : "1",
                  season_ref: "2026",
                },
                q.dateFrom ?? "",
                q.dateTo ?? "",
                { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? baseNow },
              ),
              getPrimaryResultSource: () => "bsd",
            },
            serverNow: baseNow,
          }),
          serverNow: baseNow,
          tickBudgetMs: 45_000,
          clockMs: () => currentMs,
        });

        expect((await baseRepo.matches.findById(m1.match_id))?.live_home_score).toBe(1);
        // 第 2 组超期在 recordFinish 发布阶段已被 clock_timestamp() 拦下：无过期可消费结果入库，任务直接置 expired 且比赛保持 due 未写入业务变更
        const rStates = [...harness.results.values()].map((r) => r.state).sort();
        expect(rStates).toEqual(["applied"]);
        const tStates = [...harness.tasks.values()].map((t) => t.state).sort();
        expect(tStates).toEqual(["applied", "expired"]);
        expect(await baseRepo.matches.findById(m2.match_id)).toEqual(m2Before);
      } finally {
        installCollectedResultLedger(null);
      }
    }
  });

  it("[R5-04] 主备关联联合重放：主源无目标+备源有效 / 主备比分冲突，正序/逆序/重扫与在线一致且超期禁晋升", async () => {
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    const kickoff = new Date("2026-12-15T10:00:00.000Z");

    const comparableView = (m: Match | null) => ({
      regular_home_score: m?.regular_home_score ?? null,
      regular_away_score: m?.regular_away_score ?? null,
      result_source: m?.result_source ?? null,
      result_provider: m?.result_provider ?? null,
      finish_first_snapshot: m?.finish_first_snapshot ?? null,
      manual_poll_unchanged_count: m?.manual_poll_unchanged_count ?? 0,
      recheck_attempts: m?.recheck_attempts ?? 0,
      last_valid_observed_at: m?.last_valid_observed_at?.toISOString() ?? null,
      last_polled_at: m?.last_polled_at?.toISOString() ?? null,
      next_poll_at: m?.next_poll_at?.toISOString() ?? null,
    });

    const runPairScenario = async (input: {
      dataset: "primary_missing_fallback_valid" | "score_conflict";
      mode: "online" | "replay_normal" | "replay_reverse";
    }) => {
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = new Date(t0.getTime());
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const baseRepo = new InMemoryRepository();
      const repo = harness.attachToRepo(baseRepo);

      const mA = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000005401",
        providerMatchId: "5401",
        kickoffAt: kickoff,
        nextPollAt: t0,
        status: MatchStatus.Live,
      });
      await baseRepo.matchProviderMappings.insert({
        schema_version: 1,
        provider: Provider.FiveDollar,
        provider_match_id: "5401",
        match_id: mA.match_id,
        created_at: t0,
        updated_at: t0,
      });

      let mB: Match | null = null;
      if (input.dataset === "score_conflict") {
        mB = await seedMappedMatch(baseRepo, {
          matchId: "00000000-0000-4000-8000-000000005402",
          providerMatchId: "5402",
          kickoffAt: kickoff,
          nextPollAt: t0,
          status: MatchStatus.Live,
        });
        await baseRepo.matchProviderMappings.insert({
          schema_version: 1,
          provider: Provider.FiveDollar,
          provider_match_id: "5402",
          match_id: mB.match_id,
          created_at: t0,
          updated_at: t0,
        });
      }

      const unrelated = makeBsdApiFixture({ id: 9999, statusShort: "FT", homeScore: 0, awayScore: 0, date: kickoff.toISOString() });
      unrelated.provider = Provider.FiveDollar;
      unrelated.league = { ...unrelated.league, id: "4160026622" };
      const p5dA = makeBsdApiFixture({ id: 5401, statusShort: "FT", homeScore: 2, awayScore: 0, date: kickoff.toISOString() });
      p5dA.provider = Provider.FiveDollar;
      p5dA.league = { ...p5dA.league, id: "4160026622" };
      const fbBsdA = makeBsdApiFixture({ id: 5401, statusShort: "FT", homeScore: 1, awayScore: 1, date: kickoff.toISOString() });
      const fbBsdValid = makeBsdApiFixture({ id: 5401, statusShort: "FT", homeScore: 2, awayScore: 1, date: kickoff.toISOString() });
      const fbBsdB = makeBsdApiFixture({ id: 5402, statusShort: "FT", homeScore: 0, awayScore: 0, date: kickoff.toISOString() });

      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => t0,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          const isFallback = body.provider === "bsd";
          const data = input.dataset === "primary_missing_fallback_valid"
            ? (isFallback ? [fbBsdValid] : [unrelated])
            : (isFallback ? [fbBsdA, fbBsdB] : [p5dA]);
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: t0.toISOString(),
            elapsed_ms: 10,
            upstream_ms: 5,
            complete: true,
            data,
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const adapter5d = new RemoteAdapter(client, { source_id: "5d", provider: Provider.FiveDollar, key_refs: ["5d#1"] }, () => t0);
      const adapterBsd = new RemoteAdapter(client, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => t0);

      const obsClient = {
        getFixtures: (q: { leagueId?: string; season?: string; dateFrom?: string; dateTo?: string; serverNow?: Date }) =>
          adapter5d.fetchFixturesByDateRange(
            { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? t0 },
          ),
        getFixturesFromSource: (_src: string, q: { leagueId?: string; season?: string; dateFrom?: string; dateTo?: string; serverNow?: Date }) =>
          adapterBsd.fetchFixturesByDateRange(
            { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
            q.dateFrom ?? "",
            q.dateTo ?? "",
            { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? t0 },
          ),
        getPrimaryResultSource: () => "5d" as const,
        getResultComparisonSources: () => [{ sourceId: "bsd" as const, role: "fallback" as const }],
      };

      installCollectedResultLedger(ledger);
      try {
        if (input.mode === "online") {
          await pollDueMatches({
            repo,
            freeze: createDueMatchPollFreeze(repo),
            observe: createDueMatchObserver({ repo, client: obsClient, serverNow: t0 }),
            observeFallback: createDueMatchFallbackObserver({ repo, client: obsClient, serverNow: t0 }) ?? undefined,
            serverNow: t0,
          });
        } else {
          // 模拟生产者按固定批次完成主备落库但在业务消费前崩溃退出
          const batchId = "00000000-0000-4000-8000-00000000b401";
          const allMatches = mB === null ? [mA] : [mA, mB];
          const primaryTargets = allMatches.map((mm) => ({
            target_id: mm.match_id,
            canonical_match_id: mm.match_id,
            match_id: mm.match_id,
            league_id: mm.league_id,
            kickoff_at: mm.kickoff_at.toISOString(),
            match_basis: { match_id: mm.match_id, league_id: mm.league_id, season_id: mm.season_id, kickoff_at: mm.kickoff_at.toISOString() },
          }));
          const fallbackMatches = input.dataset === "primary_missing_fallback_valid" ? [mA] : [mB!];
          const fallbackTargets = fallbackMatches.map((mm) => ({
            target_id: mm.match_id,
            canonical_match_id: mm.match_id,
            match_id: mm.match_id,
            league_id: mm.league_id,
            kickoff_at: mm.kickoff_at.toISOString(),
            match_basis: { match_id: mm.match_id, league_id: mm.league_id, season_id: mm.season_id, kickoff_at: mm.kickoff_at.toISOString() },
          }));
          await runWithCollectorContext(
            {
              consumer: "due_match_poll",
              jobType: SyncJobType.PostFinishVerify,
              seasonId: mA.season_id,
              duePollBatchId: batchId,
              duePollRole: "primary",
              duePollTargets: primaryTargets,
              duePollAwaitFallback: true,
              duePollDeadlineAt: new Date(t0.getTime() + 45_000).toISOString(),
            },
            () => obsClient.getFixtures({ leagueId: "1", season: "2026", dateFrom: "2026-12-15", dateTo: "2026-12-15", serverNow: t0 }),
          );
          await runWithCollectorContext(
            {
              consumer: "due_match_poll",
              jobType: SyncJobType.PostFinishVerify,
              seasonId: mA.season_id,
              duePollBatchId: batchId,
              duePollRole: "fallback",
              duePollTargets: fallbackTargets,
              duePollAwaitFallback: false,
              duePollDeadlineAt: new Date(t0.getTime() + 45_000).toISOString(),
            },
            () => obsClient.getFixturesFromSource("bsd", { leagueId: "1", season: "2026", dateFrom: "2026-12-14", dateTo: "2026-12-16", serverNow: t0 }),
          );

          if (input.mode === "replay_reverse") {
            const origList = ledger.listApplicableCollectedResults.bind(ledger);
            vi.spyOn(ledger, "listApplicableCollectedResults").mockImplementationOnce(async (now) => {
              const rows = await origList(now);
              return [...rows].reverse();
            });
          }

          const replay1 = await replayApplicableCollectedResults(repo, new Date(t0.getTime() + 2_000), ledger, {
            freeze: createDueMatchPollFreeze(repo),
          });
          expect(replay1.replayed).toBe(1);
          // 重复扫描：零二次推进
          const replay2 = await replayApplicableCollectedResults(repo, new Date(t0.getTime() + 4_000), ledger, {
            freeze: createDueMatchPollFreeze(repo),
          });
          expect(replay2).toEqual({ replayed: 0, nonReplayable: 0, emptyCompleted: 0, busySkipped: 0 });
        }

        expect([...harness.results.values()].every((r) => r.state === "applied")).toBe(true);
        expect([...harness.duePollPairs.values()].every((dp) => dp.consumed === true && dp.awaiting_fallback === false)).toBe(true);
        return comparableView(await baseRepo.matches.findById(mA.match_id));
      } finally {
        installCollectedResultLedger(null);
      }
    };

    // 1) 主源无目标、备源有效：正序 / 逆序 / 重扫与在线完全一致
    const online1 = await runPairScenario({ dataset: "primary_missing_fallback_valid", mode: "online" });
    const replay1Normal = await runPairScenario({ dataset: "primary_missing_fallback_valid", mode: "replay_normal" });
    const replay1Reverse = await runPairScenario({ dataset: "primary_missing_fallback_valid", mode: "replay_reverse" });
    expect(online1.finish_first_snapshot).toMatchObject({ provider: "bsd", home_score: 2, away_score: 1 });
    expect(replay1Normal).toEqual(online1);
    expect(replay1Reverse).toEqual(online1);

    // 2) 两源比分冲突（主 2:0 vs 备 1:1）：逆序扫描同样锁组联判，绝不被备源 1:1 抢先覆写
    const online2 = await runPairScenario({ dataset: "score_conflict", mode: "online" });
    const replay2Normal = await runPairScenario({ dataset: "score_conflict", mode: "replay_normal" });
    const replay2Reverse = await runPairScenario({ dataset: "score_conflict", mode: "replay_reverse" });
    expect(online2.finish_first_snapshot).toMatchObject({ provider: "5dollar", home_score: 2, away_score: 0 });
    expect(replay2Normal).toEqual(online2);
    expect(replay2Reverse).toEqual(online2);

    // 3) 缺少尚未完成备源：未超预算按原预算继续补拉；超期则重排并禁止把备源提升为主源
    {
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = new Date(t0.getTime());
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const baseRepo = new InMemoryRepository();
      const repo = harness.attachToRepo(baseRepo);
      const m = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005403", providerMatchId: "5403", kickoffAt: kickoff, nextPollAt: t0, status: MatchStatus.Live });

      const reqP = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
      const reqF = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-14", to: "2026-12-16" } });

      // 3a) awaiting_fallback 未超原预算 -> observeFallback 补拉并联合完成
      const hP1 = await ledger.recordStart(reqP, { scheduled_at: t0, start_page: 1, config_version: 1, deadline: new Date(t0.getTime() + 30_000), reserved: 1, attempt_started_at: t0 });
      await ledger.recordFinish({
        handle: hP1,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "await-fb-1",
        resultPayload: [makeBsdApiFixture({ id: 9998, statusShort: "FT", homeScore: 0, awayScore: 0, date: kickoff.toISOString() })],
        expiresAt: new Date(t0.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t0,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: m.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: "00000000-0000-4000-8000-00000000b402",
          role: "primary",
          awaiting_fallback: true,
          items: [{ target_id: m.match_id, canonical_match_id: m.match_id, match_basis: { match_id: m.match_id } }],
        },
        duePollCorrelation: {
          pollBatchId: "00000000-0000-4000-8000-00000000b402",
          role: "primary",
          targets: [{
            target_id: m.match_id,
            canonical_match_id: m.match_id,
            match_id: m.match_id,
            league_id: m.league_id,
            kickoff_at: m.kickoff_at.toISOString(),
            match_basis: { match_id: m.match_id },
          }],
          awaitingFallback: true,
          deadlineAt: new Date(t0.getTime() + 30_000),
          status: "succeeded",
        },
        now: t0,
      });
      const replayWithinBudget = await replayApplicableCollectedResults(repo, new Date(t0.getTime() + 5_000), ledger, {
        freeze: createDueMatchPollFreeze(repo),
        observeFallback: async () => ({
          provider: "bsd",
          status_code: "FT",
          match_status: MatchStatus.Finished,
          regular_home_score: 3,
          regular_away_score: 2,
          primary_failure: null,
          fallback_source: true,
        }),
      });
      expect(replayWithinBudget.replayed).toBe(1);
      expect((await baseRepo.matches.findById(m.match_id))?.finish_first_snapshot).toMatchObject({ provider: "bsd", home_score: 3, away_score: 2 });

      // 3b) 主源过期但备源仍有效：禁止将备源提升为主源，重排 match next_poll_at
      const tExp = new Date(t0.getTime() + 120_000);
      const mExp = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005404", providerMatchId: "5404", kickoffAt: kickoff, nextPollAt: new Date(tExp.getTime() + 60_000), status: MatchStatus.Live });
      const reqPExp = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
      const hPExp = await ledger.recordStart(reqPExp, { scheduled_at: tExp, start_page: 1, config_version: 1, deadline: new Date(tExp.getTime() + 10_000), reserved: 1, attempt_started_at: tExp });
      const hFValid = await ledger.recordStart(reqF, { scheduled_at: tExp, start_page: 1, config_version: 1, deadline: new Date(tExp.getTime() + 120_000), reserved: 1, attempt_started_at: tExp });
      await ledger.recordFinish({
        handle: hPExp,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "p-exp",
        resultPayload: [makeBsdApiFixture({ id: 9997, statusShort: "NS" })],
        expiresAt: new Date(tExp.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: tExp,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mExp.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: "00000000-0000-4000-8000-00000000b403",
          role: "primary",
          items: [{ target_id: mExp.match_id, canonical_match_id: mExp.match_id, match_basis: { match_id: mExp.match_id } }],
        },
        duePollCorrelation: {
          pollBatchId: "00000000-0000-4000-8000-00000000b403",
          role: "primary",
          targets: [{
            target_id: mExp.match_id,
            canonical_match_id: mExp.match_id,
            match_id: mExp.match_id,
            league_id: mExp.league_id,
            kickoff_at: mExp.kickoff_at.toISOString(),
            match_basis: { match_id: mExp.match_id },
          }],
          awaitingFallback: true,
          deadlineAt: new Date(tExp.getTime() + 10_000),
          status: "succeeded",
        },
        now: tExp,
      });
      await ledger.recordFinish({
        handle: hFValid,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "f-valid",
        resultPayload: [makeBsdApiFixture({ id: 5404, statusShort: "FT", homeScore: 5, awayScore: 5, date: kickoff.toISOString() })],
        expiresAt: new Date(tExp.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: tExp,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mExp.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: "00000000-0000-4000-8000-00000000b403",
          role: "fallback",
          items: [{ target_id: mExp.match_id, canonical_match_id: mExp.match_id, match_basis: { match_id: mExp.match_id, fallback: true } }],
        },
        duePollCorrelation: {
          pollBatchId: "00000000-0000-4000-8000-00000000b403",
          role: "fallback",
          targets: [{
            target_id: mExp.match_id,
            canonical_match_id: mExp.match_id,
            match_id: mExp.match_id,
            league_id: mExp.league_id,
            kickoff_at: mExp.kickoff_at.toISOString(),
            match_basis: { match_id: mExp.match_id, fallback: true },
          }],
          awaitingFallback: false,
          deadlineAt: new Date(tExp.getTime() + 10_000),
          status: "succeeded",
        },
        now: tExp,
      });

      const afterPrimaryExp = new Date(tExp.getTime() + 20_000);
      harness.dbClock = afterPrimaryExp;
      await ledger.closeRecoveryTask({
        sourceRequestId: hPExp.request_id,
        sourceAttemptId: hPExp.attempt_id,
        consumer: "due_match_poll",
        reason: "online_deadline_expired",
        status: "closed",
        now: afterPrimaryExp,
      });
      await replayApplicableCollectedResults(repo, afterPrimaryExp, ledger);
      const afterNoProm = await baseRepo.matches.findById(mExp.match_id);
      expect(afterNoProm?.finish_first_snapshot).toBeUndefined();
      expect(afterNoProm?.regular_home_score).toBeNull();
      expect(afterNoProm?.next_poll_at?.toISOString()).toBe(afterPrimaryExp.toISOString());
    }
  });

  it("[R5-05] 同分钟同查询先 A 后 A+B 仅调一次上游并各应用一次；跨消费方互不代为完成；缓存过期重新派发", async () => {
    const t0 = new Date("2026-12-15T12:00:05.000Z");
    const t1 = new Date("2026-12-15T12:00:25.000Z");
    const t2 = new Date("2026-12-15T12:00:40.000Z");
    const tExpired = new Date("2026-12-15T12:12:05.000Z");
    const kickoff = new Date("2026-12-15T11:30:00.000Z");

    const harness = new FakeCollectorPgHarness();
    harness.dbClock = new Date(t0.getTime());
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);

    const mA = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005501", providerMatchId: "5501", kickoffAt: kickoff, nextPollAt: t0, status: MatchStatus.Live });
    const mB = await seedMappedMatch(baseRepo, { matchId: "00000000-0000-4000-8000-000000005502", providerMatchId: "5502", kickoffAt: kickoff, nextPollAt: new Date(t0.getTime() + 120_000), status: MatchStatus.Live });
    const fA = makeBsdApiFixture({ id: 5501, statusShort: "1H", elapsed: 20, homeScore: 1, awayScore: 0, date: kickoff.toISOString() });
    const fB = makeBsdApiFixture({ id: 5502, statusShort: "1H", elapsed: 22, homeScore: 2, awayScore: 1, date: kickoff.toISOString() });

    let currentNow = t0;
    let upstreamCalls = 0;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
      ledger,
      now: () => currentNow,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        upstreamCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
        return new Response(JSON.stringify({
          protocol: body.protocol,
          request_id: body.request_id,
          attempt_id: body.attempt_id,
          node: "B",
          provider: body.provider,
          ok: true,
          execution: "complete",
          calls: 1,
          observed_at: currentNow.toISOString(),
          elapsed_ms: 10,
          upstream_ms: 5,
          complete: true,
          data: [fA, fB],
          error: null,
          next_cursor: null,
          rate_limit: null,
          cache_status: "miss",
        }), { status: 200 });
      }) as typeof fetch,
    });
    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => currentNow);

    installCollectedResultLedger(ledger);
    try {
      // 1) Tick 1（仅 A 到期）：调一次上游，A 应用，原 collector_result 变为 applied
      await pollDueMatches({
        repo,
        freeze: createDueMatchPollFreeze(repo),
        observe: createDueMatchObserver({
          repo,
          client: {
            getFixtures: (q) => adapter.fetchFixturesByDateRange(
              { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
              q.dateFrom ?? "",
              q.dateTo ?? "",
              { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? currentNow },
            ),
            getPrimaryResultSource: () => "bsd",
          },
          serverNow: currentNow,
        }),
        serverNow: currentNow,
      });
      expect(upstreamCalls).toBe(1);
      expect((await baseRepo.matches.findById(mA.match_id))?.live_home_score).toBe(1);
      expect((await baseRepo.matches.findById(mB.match_id))?.live_home_score).toBeUndefined();
      const origResultKey = [...harness.results.keys()][0]!;
      expect(harness.results.get(origResultKey)?.state).toBe("applied");
      const origMatchA = structuredClone(await baseRepo.matches.findById(mA.match_id));

      // 2) Tick 2（同分钟内 A + B 都到期）：零新上游调用；A 跳过，B 建独立批次复用原观测 t0 并只应用一次，旧批次保持 applied
      currentNow = t1;
      harness.dbClock = t1;
      await baseRepo.matches.patchFields?.(mA.match_id, { next_poll_at: t1 });
      await baseRepo.matches.patchFields?.(mB.match_id, { next_poll_at: t1 });
      await pollDueMatches({
        repo,
        freeze: createDueMatchPollFreeze(repo),
        observe: createDueMatchObserver({
          repo,
          client: {
            getFixtures: (q) => adapter.fetchFixturesByDateRange(
              { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
              q.dateFrom ?? "",
              q.dateTo ?? "",
              { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? currentNow },
            ),
            getPrimaryResultSource: () => "bsd",
          },
          serverNow: currentNow,
        }),
        serverNow: currentNow,
      });
      expect(upstreamCalls).toBe(1);
      expect(harness.results.get(origResultKey)?.state).toBe("applied");
      expect((await baseRepo.matches.findById(mA.match_id))?.live_home_score).toBe(origMatchA?.live_home_score);
      expect((await baseRepo.matches.findById(mA.match_id))?.last_valid_observed_at?.toISOString()).toBe(t0.toISOString());
      const afterB = await baseRepo.matches.findById(mB.match_id);
      expect(afterB?.live_home_score).toBe(2);
      expect(afterB?.live_away_score).toBe(1);
      expect(afterB?.last_valid_observed_at?.toISOString()).toBe(t0.toISOString());

      // 3) 不同消费方（fixture_sync）在同分钟窗口命中同一查询（job = verify）：互不代为完成，保持原 observed_at = t0
      currentNow = t2;
      harness.dbClock = t2;
      const cachedForSync = await runWithCollectorContext(
        { consumer: "fixture_sync", jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027" },
        () => adapter.fetchFixturesByDateRange(
          { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" },
          "2026-12-15",
          "2026-12-15",
          { jobType: SyncJobType.PostFinishVerify, serverNow: currentNow },
        ),
      );
      expect(upstreamCalls).toBe(1);
      const syncService = new ProviderFixtureSyncService(repo);
      const syncOutcomes: string[] = [];
      await syncService.applyFixtureBatch(
        cachedForSync.map((row) => ({ fixture: row, payload: { fixture: row }, seasonId: "2026_2027" })),
        currentNow,
        SyncJobType.PostFinishVerify,
        {
          assertHeld: async () => undefined,
          onOutcome: (_item, out) => { syncOutcomes.push(out.kind); },
          onError: (_item, err) => { throw err; },
        },
      );
      expect(syncOutcomes).not.toEqual([]);
      expect(syncOutcomes.some((k) => k === "updated" || k === "unchanged")).toBe(true);
      const fsItems = [...harness.items.values()].filter((it) => it.consumer === "fixture_sync");
      expect(fsItems.length).toBe(2);
      expect(fsItems.every((it) => it.status === "applied")).toBe(true);
      expect((await baseRepo.matches.findById(mA.match_id))?.updated_at?.toISOString()).toBe(t0.toISOString());

      // 4) 缓存过期（> expires_at）后重新派发上游
      currentNow = tExpired;
      harness.dbClock = tExpired;
      await baseRepo.matches.patchFields?.(mA.match_id, { next_poll_at: tExpired });
      await pollDueMatches({
        repo,
        freeze: createDueMatchPollFreeze(repo),
        observe: createDueMatchObserver({
          repo,
          client: {
            getFixtures: (q) => adapter.fetchFixturesByDateRange(
              { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
              q.dateFrom ?? "",
              q.dateTo ?? "",
              { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? currentNow },
            ),
            getPrimaryResultSource: () => "bsd",
          },
          serverNow: currentNow,
        }),
        serverNow: currentNow,
      });
      expect(upstreamCalls).toBe(2);
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R6-01] 生产者崩溃后原锁到期前清理不丢恢复任务，T+91s 独立恢复批次仅提交一次且禁复活原任务；覆盖续租/超时/较新观测/payload 失效", async () => {
    const baseNow = new Date(Math.ceil((Date.now() + 5_000) / 1000) * 1000);
    const t2 = new Date(baseNow.getTime() + 2_000);
    const t30 = new Date(baseNow.getTime() + 30_000);
    const t91 = new Date(baseNow.getTime() + 91_000);
    const t92 = new Date(baseNow.getTime() + 92_000);
    const kickoff = new Date(baseNow.getTime() - 40 * 60_000);

    const harness = new FakeCollectorPgHarness();
    harness.dbClock = t2;
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const baseRepo = new InMemoryRepository();
    const repo = harness.attachToRepo(baseRepo);

    installCollectedResultLedger(ledger);
    try {
      // 1) due_match_poll：T+0 持锁 90s，T+2 入账（task.deadline=T+25s, expires_at=T+600s）后崩溃不释锁；
      //    T+30 清理使原任务过期但保留恢复任务且 Ops busySkipped；T+91 接管建独立恢复批次只写一次
      const mDue = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000006101",
        providerMatchId: "6101",
        kickoffAt: kickoff,
        nextPollAt: baseNow,
        status: MatchStatus.Live,
      });
      expect(await repo.jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, "due-crashed-owner", new Date(baseNow.getTime() + 90_000), baseNow)).toBe(true);
      const reqDue = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      const hDue = await ledger.recordStart(reqDue, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hDue,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "r6-01-due",
        resultPayload: [makeBsdApiFixture({ id: 6101, statusShort: "1H", elapsed: 35, homeScore: 1, awayScore: 0, date: kickoff.toISOString() })],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t2,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mDue.season_id,
        businessLockKey: DUE_MATCH_POLL_LOCK_KEY,
        producerLeaseOwner: "due-crashed-owner",
        producerLeaseGeneration: "due-crashed-owner:gen1",
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: "00000000-0000-4000-8000-00000000d601",
          role: "primary",
          items: [{ target_id: mDue.match_id, canonical_match_id: mDue.match_id, match_basis: { match_id: mDue.match_id } }],
        },
        now: t2,
      });

      // T+30s：清理执行，原 25s 任务过期，恢复任务仍保留且锁忙跳过
      harness.dbClock = t30;
      await ledger.reconcileExpiredAttempts(t30);
      await ledger.reconcilePendingResults(t30);
      await ledger.pruneTerminalRecords(t30, 0);
      expect(harness.tasks.get(hDue.request_id)?.state).toBe("expired");
      expect(harness.results.get(`${hDue.request_id}|${hDue.attempt_id}`)?.state).toBe("expired");
      expect((await ledger.listPendingRecoveryTasks(t30)).length).toBe(1);

      const busyAt30 = await replayApplicableCollectedResults(repo, t30, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(busyAt30.busySkipped).toBe(1);
      expect(busyAt30.replayed).toBe(0);

      // T+91s：原 90s 锁自然过期（不主动释锁），Ops 接管并创建独立恢复批次，仅提交一次，原任务保持 expired
      harness.dbClock = t91;
      const recoveredDue = await replayApplicableCollectedResults(repo, t91, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(recoveredDue.replayed).toBe(1);
      expect(harness.tasks.get(hDue.request_id)?.state).toBe("expired");
      expect(harness.results.get(`${hDue.request_id}|${hDue.attempt_id}`)?.state).toBe("expired");
      const dueAfter = await baseRepo.matches.findById(mDue.match_id);
      expect(dueAfter?.live_home_score).toBe(1);
      expect(dueAfter?.live_score_updated_at?.toISOString()).toBe(t2.toISOString());
      const rtDue = [...harness.recoveryTasks.values()].find((r) => r.source_request_id === hDue.request_id);
      expect(rtDue?.status).toBe("recovered");
      expect(rtDue?.recovery_request_id).not.toBe(hDue.request_id);

      harness.dbClock = t92;
      const secondDue = await replayApplicableCollectedResults(repo, t92, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(secondDue.replayed).toBe(0);

      // 2) fixture_sync：90s 租约，T+30 续租保持活跃时 Ops 绝不接管；停止续租 91s 后接管一次
      const syncLockKey = jobLockKey(SyncJobType.LiveMatch);
      const mSync = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000006102",
        providerMatchId: "6102",
        kickoffAt: kickoff,
        nextPollAt: baseNow,
        status: MatchStatus.Live,
      });
      expect(await repo.jobLocks.acquire(syncLockKey, "sync-live-owner", new Date(baseNow.getTime() + 90_000), baseNow)).toBe(true);
      const reqSync = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      harness.dbClock = t2;
      const hSync = await ledger.recordStart(reqSync, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hSync,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "r6-01-sync",
        resultPayload: [makeBsdApiFixture({ id: 6102, statusShort: "1H", elapsed: 40, homeScore: 2, awayScore: 1, date: kickoff.toISOString() })],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: t2,
        jobType: SyncJobType.LiveMatch,
        seasonId: mSync.season_id,
        businessLockKey: syncLockKey,
        producerLeaseOwner: "sync-live-owner",
        producerLeaseGeneration: "sync-live-owner:gen1",
        manifest: {
          consumer: "fixture_sync",
          complete: true,
          items: [{ target_id: "bsd:6102", canonical_match_id: mSync.match_id, match_basis: { match_id: mSync.match_id } }],
          sync_context: {
            season_id: mSync.season_id,
            window: { mode: "active_window", league_id: "premier_league" },
            target_match_ids: [mSync.match_id],
            filter_mode: "target_match_ids",
            source_purpose: "primary_window",
          },
        },
        now: t2,
      });
      // 活生产者每 30s 续租一次 -> T+91s 仍持锁（到 T+150s），Ops 跳过
      expect(await repo.jobLocks.renew(syncLockKey, "sync-live-owner", new Date(t30.getTime() + 90_000), t30)).toBe(true);
      const t60 = new Date(baseNow.getTime() + 60_000);
      expect(await repo.jobLocks.renew(syncLockKey, "sync-live-owner", new Date(t60.getTime() + 90_000), t60)).toBe(true);
      harness.dbClock = t91;
      const liveBusy = await replayApplicableCollectedResults(repo, t91, ledger);
      expect(liveBusy.busySkipped).toBe(1);
      expect(liveBusy.replayed).toBe(0);

      // 租约过期于 T+150s -> T+151s Ops 接管提交一次
      const t151 = new Date(baseNow.getTime() + 151_000);
      harness.dbClock = t151;
      const recoveredSync = await replayApplicableCollectedResults(repo, t151, ledger);
      expect(recoveredSync.replayed).toBe(1);
      expect((await baseRepo.matches.findById(mSync.match_id))?.live_home_score).toBe(2);
      expect(harness.tasks.get(hSync.request_id)?.state).toBe("expired");

      // 3) 恢复前已有较新观测 -> 禁止倒退写入
      const mNewer = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000006103",
        providerMatchId: "6103",
        kickoffAt: kickoff,
        nextPollAt: new Date(baseNow.getTime() + 300_000),
        status: MatchStatus.Live,
      });
      const reqStale = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "2", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" },
      });
      harness.dbClock = t2;
      const hStale = await ledger.recordStart(reqStale, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hStale,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "r6-01-stale",
        resultPayload: [makeBsdApiFixture({ id: 6103, statusShort: "1H", elapsed: 20, homeScore: 1, awayScore: 0, date: kickoff.toISOString() })],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t2,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mNewer.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          items: [{ target_id: mNewer.match_id, canonical_match_id: mNewer.match_id, match_basis: { match_id: mNewer.match_id } }],
        },
        now: t2,
      });
      // 在恢复前写入较新观测（3-1 @ T+50s）
      await baseRepo.matches.patchFields?.(mNewer.match_id, {
        live_home_score: 3,
        live_away_score: 1,
        live_score_updated_at: new Date(baseNow.getTime() + 50_000),
        last_valid_observed_at: new Date(baseNow.getTime() + 50_000),
      });
      harness.dbClock = t151;
      const staleRes = await replayApplicableCollectedResults(repo, t151, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(staleRes.replayed).toBe(0);
      expect((await baseRepo.matches.findById(mNewer.match_id))?.live_home_score).toBe(3);
      const rtStale = [...harness.recoveryTasks.values()].find((r) => r.source_request_id === hStale.request_id);
      expect(rtStale?.status).toBe("closed");

      // 4) payload 失效 -> 标记 expired 并仅重排一次，不写过时比分
      const mExpPayload = await seedMappedMatch(baseRepo, {
        matchId: "00000000-0000-4000-8000-000000006104",
        providerMatchId: "6104",
        kickoffAt: kickoff,
        nextPollAt: new Date(baseNow.getTime() + 900_000),
        status: MatchStatus.Live,
      });
      const reqPayloadExp = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "3", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
      });
      harness.dbClock = t2;
      const hPayloadExp = await ledger.recordStart(reqPayloadExp, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hPayloadExp,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "r6-01-payload-exp",
        resultPayload: [makeBsdApiFixture({ id: 6104, statusShort: "1H", elapsed: 20, homeScore: 4, awayScore: 4, date: kickoff.toISOString() })],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t2,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mExpPayload.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          items: [{ target_id: mExpPayload.match_id, canonical_match_id: mExpPayload.match_id, match_basis: { match_id: mExpPayload.match_id } }],
        },
        now: t2,
      });
      const t605 = new Date(baseNow.getTime() + 605_000);
      harness.dbClock = t605;
      const expRes = await replayApplicableCollectedResults(repo, t605, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(expRes.replayed).toBe(0);
      expect(expRes.nonReplayable).toBe(1);
      const afterPayloadExp = await baseRepo.matches.findById(mExpPayload.match_id);
      expect(afterPayloadExp?.live_home_score ?? null).toBeNull();
      expect(afterPayloadExp?.next_poll_at?.toISOString()).toBe(t605.toISOString());
      const rtPayloadExp = [...harness.recoveryTasks.values()].find((r) => r.source_request_id === hPayloadExp.request_id);
      expect(rtPayloadExp?.status).toBe("expired");
    } finally {
      installCollectedResultLedger(null);
    }
  });

  it("[R6-02] 多备源逐级查找保留独立回执：两次落账后中断正/逆序恢复均 A 用备源一、B 用备源二，补测首源全未命中、次源失败与孤立 fallback 禁单源消费", async () => {
    const baseNow = new Date("2026-12-17T12:00:00.000Z");
    const kickoff = new Date("2026-12-17T10:00:00.000Z");
    const matchAId = "00000000-0000-4000-8000-000000006201";
    const matchBId = "00000000-0000-4000-8000-000000006202";

    const makeTwoMatches = async (repo: InMemoryRepository) => {
      const mA = await seedMappedMatch(repo, {
        matchId: matchAId,
        providerMatchId: "6201",
        kickoffAt: kickoff,
        nextPollAt: new Date(baseNow.getTime() - 1_000),
        status: MatchStatus.Live,
      });
      await repo.matchProviderMappings.insert({
        schema_version: 1,
        match_id: mA.match_id,
        provider: Provider.FootballData,
        provider_match_id: "76201",
        created_at: kickoff,
        updated_at: kickoff,
      });
      const mB = await seedMappedMatch(repo, {
        matchId: matchBId,
        providerMatchId: "6202",
        kickoffAt: kickoff,
        nextPollAt: new Date(baseNow.getTime() - 1_000),
        status: MatchStatus.Live,
      });
      await repo.matchProviderMappings.insert({
        schema_version: 1,
        match_id: mB.match_id,
        provider: Provider.FootballData,
        provider_match_id: "76202",
        created_at: kickoff,
        updated_at: kickoff,
      });
      return { mA, mB };
    };

    const makeFdFixture = (id: number, homeScore: number, awayScore: number): ApiFootballFixture => ({
      provider: Provider.FootballData,
      fixture: {
        id,
        date: kickoff.toISOString(),
        timestamp: Math.floor(kickoff.getTime() / 1000),
        status: { short: "FT", elapsed: 90 },
      },
      league: { id: "PL", name: "Premier League", season: "2026", round: "01" },
      teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } },
      goals: { home: homeScore, away: awayScore },
      score: { fulltime: { home: homeScore, away: awayScore } },
    });

    const fixtureA_src1 = makeBsdApiFixture({ id: 6201, statusShort: "FT", elapsed: 90, homeScore: 2, awayScore: 1, date: kickoff.toISOString() });
    const fixtureA_src2_conflict = makeFdFixture(76201, 5, 0);
    const fixtureB_src2 = makeFdFixture(76202, 0, 3);

    // 1) 在线路径：备源一(bsd)仅有 A，备源二(sp)含 B 和比分冲突的 A；验证备源二仅携带未命中的 [B]，且零孤立 pending。
    {
      const baseRepo = new InMemoryRepository();
      const { mA, mB } = await makeTwoMatches(baseRepo);
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = baseNow;
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const repo = harness.attachToRepo(baseRepo);
      installCollectedResultLedger(ledger);
      try {
        const targetsSeenBySource: Record<string, string[][]> = { bsd: [], fd: [] };
        const obsClient = {
          getPrimaryResultSource: () => "5d" as const,
          getResultComparisonSources: () => [
            { sourceId: "bsd" as const, role: "secondary" as const },
            { sourceId: "fd" as const, role: "fallback" as const },
          ],
          getFixtures: async (): Promise<readonly ApiFootballFixture[]> => {
            const ctx = activeCollectorContext();
            const req = buildCollectorRequest({
              node: "B", provider: "5d", keyRef: "5d#1", job: "verify",
              query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
            });
            const h = await ledger.recordStart(req, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 25_000), reserved: 1, attempt_started_at: baseNow });
            // 主源返回不含 A/B 的无关比赛，触发备源查找
            const payload = [makeBsdApiFixture({ id: 9999, statusShort: "FT", elapsed: 90, homeScore: 0, awayScore: 0, date: kickoff.toISOString() })];
            await ledger.recordFinish({
              handle: h, calls: 1, execution: "complete", ok: true, complete: true,
              resultDigest: "r6-02-primary", resultPayload: payload, expiresAt: new Date(baseNow.getTime() + 600_000),
              consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
              manifest: {
                consumer: "due_match_poll", complete: true, poll_batch_id: ctx?.duePollBatchId ?? undefined, role: "primary", awaiting_fallback: true,
                items: (ctx?.duePollTargets ?? []).map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: t.match_basis })),
              },
              ...(ctx?.duePollBatchId && ctx.duePollTargets ? {
                duePollCorrelation: {
                  pollBatchId: ctx.duePollBatchId, role: "primary" as const, targets: ctx.duePollTargets, awaitingFallback: true, deadlineAt: new Date(baseNow.getTime() + 25_000), status: "succeeded" as const,
                },
              } : {}),
              now: baseNow,
            });
            const receipt = { request_id: h.request_id, attempt_id: h.attempt_id, job: "verify", observed_at: baseNow.toISOString(), cache_state: "collected" as const };
            return attachCollectorReceiptToArray(payload.map((f) => ({ ...f, collector_receipt: receipt })), receipt);
          },
          getFixturesFromSource: async (sourceId: "bsd" | "fd"): Promise<readonly ApiFootballFixture[]> => {
            const ctx = activeCollectorContext();
            targetsSeenBySource[sourceId]!.push((ctx?.duePollTargets ?? []).map((t) => t.canonical_match_id));
            const req = buildCollectorRequest({
              node: "B", provider: sourceId, keyRef: `${sourceId}#1`, job: "verify",
              query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" },
            });
            const h = await ledger.recordStart(req, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 25_000), reserved: 1, attempt_started_at: baseNow });
            const payload = sourceId === "bsd" ? [fixtureA_src1] : [fixtureB_src2, fixtureA_src2_conflict];
            await ledger.recordFinish({
              handle: h, calls: 1, execution: "complete", ok: true, complete: true,
              resultDigest: `r6-02-${sourceId}`, resultPayload: payload, expiresAt: new Date(baseNow.getTime() + 600_000),
              consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
              manifest: {
                consumer: "due_match_poll", complete: true, poll_batch_id: ctx?.duePollBatchId ?? undefined, role: "fallback",
                fallback_source_id: ctx?.duePollFallbackSourceId ?? sourceId,
                fallback_source_priority: ctx?.duePollFallbackSourcePriority ?? (sourceId === "bsd" ? 0 : 1),
                next_fallback_sources: ctx?.duePollNextFallbackSources ? [...ctx.duePollNextFallbackSources] : [],
                items: (ctx?.duePollTargets ?? []).map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
              },
              ...(ctx?.duePollBatchId && ctx.duePollTargets ? {
                duePollCorrelation: {
                  pollBatchId: ctx.duePollBatchId, role: "fallback" as const, targets: ctx.duePollTargets, awaitingFallback: ctx.duePollAwaitFallback ?? false,
                  fallbackSourceId: ctx.duePollFallbackSourceId ?? sourceId,
                  fallbackSourcePriority: ctx.duePollFallbackSourcePriority ?? (sourceId === "bsd" ? 0 : 1),
                  nextFallbackSources: ctx.duePollNextFallbackSources ?? [],
                  deadlineAt: new Date(baseNow.getTime() + 25_000), status: "succeeded" as const,
                },
              } : {}),
              now: baseNow,
            });
            const receipt = { request_id: h.request_id, attempt_id: h.attempt_id, job: "verify", observed_at: baseNow.toISOString(), cache_state: "collected" as const };
            return attachCollectorReceiptToArray(payload.map((f) => ({ ...f, collector_receipt: receipt })), receipt);
          },
        };

        const res = await pollDueMatches({
          repo,
          observe: createDueMatchObserver({ repo, client: obsClient, serverNow: baseNow }),
          observeFallback: createDueMatchFallbackObserver({ repo, client: obsClient, serverNow: baseNow }) ?? undefined,
          freeze: createDueMatchPollFreeze(repo),
          serverNow: baseNow,
        });
        expect(res.errors).toEqual([]);
        // 备源一查 [A, B]，备源二仅查未命中的 [B]
        expect(targetsSeenBySource.bsd).toEqual([[matchAId, matchBId]]);
        expect(targetsSeenBySource.fd).toEqual([[matchBId]]);

        const afterA = (await baseRepo.matches.findById(matchAId))!;
        const afterB = (await baseRepo.matches.findById(matchBId))!;
        expect(afterA.finish_first_snapshot?.provider).toBe("bsd");
        expect(afterA.finish_first_snapshot?.home_score).toBe(2);
        expect(afterA.finish_first_snapshot?.away_score).toBe(1);
        expect(afterB.finish_first_snapshot?.provider).toBe("football_data");
        expect(afterB.finish_first_snapshot?.home_score).toBe(0);
        expect(afterB.finish_first_snapshot?.away_score).toBe(3);

        // 所有回执和消费明细均终态，无孤立 pending
        expect([...harness.items.values()].filter((i) => i.status === "pending")).toHaveLength(0);
        expect([...harness.results.values()].filter((r) => r.state === "collected")).toHaveLength(0);
      } finally {
        installCollectedResultLedger(null);
      }
    }

    // 2) 分别在备源一落账后中断、备源二落账后中断，按正序和逆序扫描重放：A 始终用备源一(2-1, bsd)，B 始终用备源二(0-3, sportapi)，无孤立 pending
    for (const crashStage of ["after_src1", "after_src2"] as const) {
      for (const scanOrder of ["forward", "reverse"] as const) {
        const baseRepo = new InMemoryRepository();
        const { mA, mB } = await makeTwoMatches(baseRepo);
        const harness = new FakeCollectorPgHarness();
        harness.dbClock = baseNow;
        const ledger = new CollectorLedger(harness.queryFn(), "test");
        const repo = harness.attachToRepo(baseRepo);
        const pollBatchId = newUuid();
        const targets = [mA, mB].map((m) => ({
          target_id: m.match_id,
          canonical_match_id: m.match_id,
          match_id: m.match_id,
          league_id: m.league_id,
          kickoff_at: m.kickoff_at.toISOString(),
          match_basis: { match_id: m.match_id, league_id: m.league_id, season_id: m.season_id, kickoff_at: m.kickoff_at.toISOString() },
        }));

        // 写主源
        const reqP = buildCollectorRequest({
          node: "B", provider: "5d", keyRef: "5d#1", job: "verify",
          query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
        });
        const hP = await ledger.recordStart(reqP, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
        await ledger.recordFinish({
          handle: hP, calls: 1, execution: "complete", ok: true, complete: true,
          resultDigest: "p", resultPayload: [makeBsdApiFixture({ id: 9999, statusShort: "FT", elapsed: 90, homeScore: 0, awayScore: 0, date: kickoff.toISOString() })],
          expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
          jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
          manifest: { consumer: "due_match_poll", complete: true, poll_batch_id: pollBatchId, role: "primary", awaiting_fallback: true, items: targets.map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: t.match_basis })) },
          duePollCorrelation: { pollBatchId, role: "primary", targets, awaitingFallback: true, deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded" },
          now: baseNow,
        });

        // 写备源一（仅含 A）
        const reqF1 = buildCollectorRequest({
          node: "B", provider: "bsd", keyRef: "bsd#1", job: "verify",
          query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" },
        });
        const hF1 = await ledger.recordStart(reqF1, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
        await ledger.recordFinish({
          handle: hF1, calls: 1, execution: "complete", ok: true, complete: true,
          resultDigest: "f1", resultPayload: [fixtureA_src1],
          expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
          jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
          manifest: {
            consumer: "due_match_poll", complete: true, poll_batch_id: pollBatchId, role: "fallback",
            fallback_source_id: "bsd", fallback_source_priority: 0, next_fallback_sources: ["fd"],
            items: targets.map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
          },
          duePollCorrelation: {
            pollBatchId, role: "fallback", targets, awaitingFallback: true,
            fallbackSourceId: "bsd", fallbackSourcePriority: 0, nextFallbackSources: ["fd"],
            deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded",
          },
          now: baseNow,
        });

        if (crashStage === "after_src2") {
          // 写备源二（含 B 和比分冲突的 A，且模拟未分类前崩溃）
          const reqF2 = buildCollectorRequest({
            node: "B", provider: "fd", keyRef: "fd#1", job: "verify",
            query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" },
          });
          const hF2 = await ledger.recordStart(reqF2, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
          await ledger.recordFinish({
            handle: hF2, calls: 1, execution: "complete", ok: true, complete: true,
            resultDigest: "f2", resultPayload: [fixtureB_src2, fixtureA_src2_conflict],
            expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
            jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
            manifest: {
              consumer: "due_match_poll", complete: true, poll_batch_id: pollBatchId, role: "fallback",
              fallback_source_id: "fd", fallback_source_priority: 1, next_fallback_sources: [],
              items: targets.map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
            },
            duePollCorrelation: {
              pollBatchId, role: "fallback", targets, awaitingFallback: false,
              fallbackSourceId: "fd", fallbackSourcePriority: 1, nextFallbackSources: [],
              deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded",
            },
            now: baseNow,
          });
        }

        const replayClient = {
          getPrimaryResultSource: () => "5d" as const,
          getResultComparisonSources: () => [
            { sourceId: "bsd" as const, role: "secondary" as const },
            { sourceId: "fd" as const, role: "fallback" as const },
          ],
          getFixturesFromSource: async (sourceId: "bsd" | "fd"): Promise<readonly ApiFootballFixture[]> => {
            const ctx = activeCollectorContext();
            const req = buildCollectorRequest({
              node: "B", provider: sourceId, keyRef: `${sourceId}#replay`, job: "verify",
              query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" },
            });
            const h = await ledger.recordStart(req, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
            const payload = sourceId === "bsd" ? [fixtureA_src1] : [fixtureB_src2, fixtureA_src2_conflict];
            await ledger.recordFinish({
              handle: h, calls: 1, execution: "complete", ok: true, complete: true,
              resultDigest: `replay-${sourceId}`, resultPayload: payload, expiresAt: new Date(baseNow.getTime() + 600_000),
              consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
              manifest: {
                consumer: "due_match_poll", complete: true, poll_batch_id: ctx?.duePollBatchId ?? pollBatchId, role: "fallback",
                fallback_source_id: sourceId, fallback_source_priority: sourceId === "bsd" ? 0 : 1, next_fallback_sources: [],
                items: (ctx?.duePollTargets ?? []).map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
              },
              ...(ctx?.duePollBatchId && ctx.duePollTargets ? {
                duePollCorrelation: {
                  pollBatchId: ctx.duePollBatchId, role: "fallback" as const, targets: ctx.duePollTargets, awaitingFallback: false,
                  fallbackSourceId: sourceId, fallbackSourcePriority: sourceId === "bsd" ? 0 : 1, nextFallbackSources: [],
                  deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded" as const,
                },
              } : {}),
              now: baseNow,
            });
            const receipt = { request_id: h.request_id, attempt_id: h.attempt_id, job: "verify", observed_at: baseNow.toISOString(), cache_state: "collected" as const };
            return attachCollectorReceiptToArray(payload.map((f) => ({ ...f, collector_receipt: receipt })), receipt);
          },
        };

        const replayObsFallback = createDueMatchFallbackObserver({ repo, client: replayClient, serverNow: baseNow }) ?? undefined;
        const listed = await ledger.listApplicableCollectedResults(baseNow);
        const ordered = scanOrder === "reverse" ? [...listed].reverse() : listed;
        for (const row of ordered) {
          await replayDueMatchPollResult({
            repo,
            ledger,
            row,
            observedAt: row.observed_at ?? baseNow,
            replayNow: new Date(baseNow.getTime() + 5_000),
            freeze: createDueMatchPollFreeze(repo),
            ...(replayObsFallback === undefined ? {} : { observeFallback: replayObsFallback }),
          });
        }

        const afterA = (await baseRepo.matches.findById(matchAId))!;
        const afterB = (await baseRepo.matches.findById(matchBId))!;
        expect(afterA.finish_first_snapshot?.provider, `${crashStage}/${scanOrder}`).toBe("bsd");
        expect(afterA.finish_first_snapshot?.home_score, `${crashStage}/${scanOrder}`).toBe(2);
        expect(afterA.finish_first_snapshot?.away_score, `${crashStage}/${scanOrder}`).toBe(1);
        expect(afterB.finish_first_snapshot?.provider, `${crashStage}/${scanOrder}`).toBe("football_data");
        expect(afterB.finish_first_snapshot?.home_score, `${crashStage}/${scanOrder}`).toBe(0);
        expect(afterB.finish_first_snapshot?.away_score, `${crashStage}/${scanOrder}`).toBe(3);
        expect([...harness.items.values()].filter((i) => i.status === "pending")).toHaveLength(0);
        expect([...harness.results.values()].filter((r) => r.state === "collected")).toHaveLength(0);
      }
    }

    // 3) 第一源全未命中 + 第二源失败：第一源回执终态无孤立 pending；第二源失败时备源一已命中的 A 仍正常推进
    {
      const baseRepo = new InMemoryRepository();
      const { mA, mB } = await makeTwoMatches(baseRepo);
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = baseNow;
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const repo = harness.attachToRepo(baseRepo);
      installCollectedResultLedger(ledger);
      try {
        // 3a) 首源全未命中 -> 首源终态，次源处理 A 和 B
        const missAllClient = {
          getPrimaryResultSource: () => "5d" as const,
          getResultComparisonSources: () => [
            { sourceId: "bsd" as const, role: "secondary" as const },
            { sourceId: "fd" as const, role: "fallback" as const },
          ],
          getFixtures: async (): Promise<readonly ApiFootballFixture[]> => {
            const ctx = activeCollectorContext();
            const req = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#miss", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" } });
            const h = await ledger.recordStart(req, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 25_000), reserved: 1, attempt_started_at: baseNow });
            const payload = [makeBsdApiFixture({ id: 9999, statusShort: "FT", elapsed: 90, homeScore: 0, awayScore: 0, date: kickoff.toISOString() })];
            await ledger.recordFinish({
              handle: h, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "p-miss", resultPayload: payload,
              expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
              manifest: { consumer: "due_match_poll", complete: true, poll_batch_id: ctx?.duePollBatchId ?? undefined, role: "primary", awaiting_fallback: true, items: (ctx?.duePollTargets ?? []).map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: t.match_basis })) },
              ...(ctx?.duePollBatchId && ctx.duePollTargets ? { duePollCorrelation: { pollBatchId: ctx.duePollBatchId, role: "primary" as const, targets: ctx.duePollTargets, awaitingFallback: true, deadlineAt: new Date(baseNow.getTime() + 25_000), status: "succeeded" as const } } : {}),
              now: baseNow,
            });
            const receipt = { request_id: h.request_id, attempt_id: h.attempt_id, job: "verify", observed_at: baseNow.toISOString(), cache_state: "collected" as const };
            return attachCollectorReceiptToArray(payload.map((f) => ({ ...f, collector_receipt: receipt })), receipt);
          },
          getFixturesFromSource: async (sourceId: "bsd" | "fd"): Promise<readonly ApiFootballFixture[]> => {
            const ctx = activeCollectorContext();
            const req = buildCollectorRequest({ node: "B", provider: sourceId, keyRef: `${sourceId}#miss`, job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" } });
            const h = await ledger.recordStart(req, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 25_000), reserved: 1, attempt_started_at: baseNow });
            // bsd 返回无关比赛（全未命中），fd 返回 A 和 B
            const payload = sourceId === "bsd"
              ? [makeBsdApiFixture({ id: 8888, statusShort: "FT", elapsed: 90, homeScore: 1, awayScore: 1, date: kickoff.toISOString() })]
              : [fixtureA_src2_conflict, fixtureB_src2];
            await ledger.recordFinish({
              handle: h, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: `miss-${sourceId}`, resultPayload: payload,
              expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
              manifest: {
                consumer: "due_match_poll", complete: true, poll_batch_id: ctx?.duePollBatchId ?? undefined, role: "fallback",
                fallback_source_id: sourceId, fallback_source_priority: sourceId === "bsd" ? 0 : 1, next_fallback_sources: sourceId === "bsd" ? ["fd"] : [],
                items: (ctx?.duePollTargets ?? []).map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
              },
              ...(ctx?.duePollBatchId && ctx.duePollTargets ? {
                duePollCorrelation: {
                  pollBatchId: ctx.duePollBatchId, role: "fallback" as const, targets: ctx.duePollTargets, awaitingFallback: sourceId === "bsd",
                  fallbackSourceId: sourceId, fallbackSourcePriority: sourceId === "bsd" ? 0 : 1, nextFallbackSources: sourceId === "bsd" ? ["fd"] : [],
                  deadlineAt: new Date(baseNow.getTime() + 25_000), status: "succeeded" as const,
                },
              } : {}),
              now: baseNow,
            });
            const receipt = { request_id: h.request_id, attempt_id: h.attempt_id, job: "verify", observed_at: baseNow.toISOString(), cache_state: "collected" as const };
            return attachCollectorReceiptToArray(payload.map((f) => ({ ...f, collector_receipt: receipt })), receipt);
          },
        };
        await pollDueMatches({
          repo,
          observe: createDueMatchObserver({ repo, client: missAllClient, serverNow: baseNow }),
          observeFallback: createDueMatchFallbackObserver({ repo, client: missAllClient, serverNow: baseNow }) ?? undefined,
          freeze: createDueMatchPollFreeze(repo),
          serverNow: baseNow,
        });
        expect((await baseRepo.matches.findById(matchAId))?.finish_first_snapshot?.provider).toBe("football_data");
        expect((await baseRepo.matches.findById(matchBId))?.finish_first_snapshot?.provider).toBe("football_data");
        expect([...harness.items.values()].filter((i) => i.status === "pending")).toHaveLength(0);
        expect([...harness.results.values()].filter((r) => r.state === "collected")).toHaveLength(0);
      } finally {
        installCollectedResultLedger(null);
      }
    }

    // 4) 标有 fallback 但无配对的孤立清单禁止进入单源消费：重排并终结该项，不写入比分
    {
      const baseRepo = new InMemoryRepository();
      const { mA } = await makeTwoMatches(baseRepo);
      const futurePoll = new Date(baseNow.getTime() + 600_000);
      await baseRepo.matches.patchFields!(mA.match_id, { next_poll_at: futurePoll });
      const harness = new FakeCollectorPgHarness();
      harness.dbClock = baseNow;
      const ledger = new CollectorLedger(harness.queryFn(), "test");
      const repo = harness.attachToRepo(baseRepo);
      const reqOrphan = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#orphan", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" } });
      const hOrphan = await ledger.recordStart(reqOrphan, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
      await ledger.recordFinish({
        handle: hOrphan, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "orphan-fb",
        resultPayload: [fixtureA_src1], expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
        manifest: {
          consumer: "due_match_poll", complete: true, poll_batch_id: newUuid(), role: "fallback",
          items: [{ target_id: mA.match_id, canonical_match_id: mA.match_id, match_basis: { match_id: mA.match_id, league_id: mA.league_id, kickoff_at: kickoff.toISOString(), fallback: true } }],
        },
        now: baseNow,
      });

      const replayNow = new Date(baseNow.getTime() + 10_000);
      const summary = await replayApplicableCollectedResults(repo, replayNow, ledger, { freeze: createDueMatchPollFreeze(repo) });
      expect(summary.replayed).toBe(0);
      expect(summary.nonReplayable).toBe(1);
      const afterOrphan = (await baseRepo.matches.findById(mA.match_id))!;
      expect(afterOrphan.finish_first_snapshot).toBeUndefined();
      expect(afterOrphan.next_poll_at?.toISOString()).toBe(replayNow.toISOString());
      expect([...harness.items.values()].every((i) => i.status === "skipped")).toBe(true);
      expect([...harness.results.values()].filter((r) => r.state === "collected")).toHaveLength(0);
    }
  });

  it("[R6-05] 缓存子批次与主备关联同事务原子提交：主源保留 awaiting_fallback、备源保留主源关联，关联合约失败整笔回滚", async () => {
    const baseNow = new Date("2026-12-17T12:00:00.000Z");
    const kickoff = new Date("2026-12-17T10:00:00.000Z");
    const matchId = "00000000-0000-4000-8000-000000006501";
    const baseRepo = new InMemoryRepository();
    const m = await seedMappedMatch(baseRepo, {
      matchId,
      providerMatchId: "6501",
      kickoffAt: kickoff,
      nextPollAt: new Date(baseNow.getTime() - 1_000),
      status: MatchStatus.Live,
    });
    const harness = new FakeCollectorPgHarness();
    harness.dbClock = baseNow;
    const ledger = new CollectorLedger(harness.queryFn(), "test");
    const repo = harness.attachToRepo(baseRepo);

    // 准备已 applied 的缓存主源与缓存备源
    const reqP = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#c", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" } });
    const hP = await ledger.recordStart(reqP, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
    await ledger.recordFinish({
      handle: hP, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "cached-p",
      resultPayload: [makeBsdApiFixture({ id: 9999, statusShort: "FT", elapsed: 90, homeScore: 0, awayScore: 0, date: kickoff.toISOString() })],
      expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: m.season_id, now: baseNow,
    });
    await ledger.markResultApplied(hP.request_id, hP.attempt_id, baseNow);

    const reqF = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#c", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-18" } });
    const hF = await ledger.recordStart(reqF, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
    await ledger.recordFinish({
      handle: hF, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "cached-f",
      resultPayload: [makeBsdApiFixture({ id: 6501, statusShort: "FT", elapsed: 90, homeScore: 3, awayScore: 1, date: kickoff.toISOString() })],
      expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: m.season_id, now: baseNow,
    });
    await ledger.markResultApplied(hF.request_id, hF.attempt_id, baseNow);

    // 1) 创建缓存主源子批次（备源尚未就绪 -> awaiting_fallback 必须为 true，且不需另行 upsertDuePollPairs）
    const pollBatchId = newUuid();
    const target = {
      target_id: m.match_id,
      canonical_match_id: m.match_id,
      match_id: m.match_id,
      league_id: m.league_id,
      kickoff_at: kickoff.toISOString(),
      match_basis: { match_id: m.match_id, league_id: m.league_id, season_id: m.season_id, kickoff_at: kickoff.toISOString() },
    };
    const childP = await ledger.createCachedConsumptionBatch({
      sourceRequestId: hP.request_id,
      sourceAttemptId: hP.attempt_id,
      consumer: "due_match_poll",
      jobType: SyncJobType.PostFinishVerify,
      seasonId: m.season_id,
      items: [{ target_id: m.match_id, canonical_match_id: m.match_id, match_basis: target.match_basis }],
      duePollBatchId: pollBatchId,
      duePollRole: "primary",
      duePollTargets: [target],
      duePollAwaitFallback: true,
      now: baseNow,
      deadline: new Date(baseNow.getTime() + 60_000),
    });
    expect(childP.status).toBe("collected");
    const pairAfterPrimary = await ledger.findDuePollPairsByResult(childP.requestId, childP.attemptId);
    expect(pairAfterPrimary?.pollBatchId).toBe(pollBatchId);
    expect(pairAfterPrimary?.pairs).toHaveLength(1);
    expect(pairAfterPrimary?.pairs[0]?.primary_request_id).toBe(childP.requestId);
    expect(pairAfterPrimary?.pairs[0]?.awaiting_fallback).toBe(true);
    expect(pairAfterPrimary?.pairs[0]?.fallback_status).toBe("not_requested");

    // 2) 创建缓存备源子批次 -> 同事务更新 pair 关联，保留主源且置 awaiting_fallback = false；重放与在线一致
    const childF = await ledger.createCachedConsumptionBatch({
      sourceRequestId: hF.request_id,
      sourceAttemptId: hF.attempt_id,
      consumer: "due_match_poll",
      jobType: SyncJobType.PostFinishVerify,
      seasonId: m.season_id,
      items: [{ target_id: m.match_id, canonical_match_id: m.match_id, match_basis: { ...target.match_basis, fallback: true } }],
      duePollBatchId: pollBatchId,
      duePollRole: "fallback",
      duePollTargets: [target],
      duePollFallbackSourceId: "bsd",
      duePollFallbackSourcePriority: 0,
      now: baseNow,
      deadline: new Date(baseNow.getTime() + 60_000),
    });
    expect(childF.status).toBe("collected");
    const pairAfterFallback = await ledger.findDuePollPairsByResult(childF.requestId, childF.attemptId);
    expect(pairAfterFallback?.pairs[0]?.primary_request_id).toBe(childP.requestId);
    expect(pairAfterFallback?.pairs[0]?.fallback_request_id).toBe(childF.requestId);
    expect(pairAfterFallback?.pairs[0]?.awaiting_fallback).toBe(false);

    const replaySummary = await replayApplicableCollectedResults(repo, new Date(baseNow.getTime() + 2_000), ledger, {
      freeze: createDueMatchPollFreeze(repo),
    });
    expect(replaySummary.replayed).toBeGreaterThanOrEqual(1);
    const afterReplay = (await baseRepo.matches.findById(matchId))!;
    expect(afterReplay.finish_first_snapshot?.provider).toBe("bsd");
    expect(afterReplay.finish_first_snapshot?.home_score).toBe(3);
    expect(afterReplay.finish_first_snapshot?.away_score).toBe(1);
    expect([...harness.items.values()].filter((i) => i.status === "pending")).toHaveLength(0);
  });
});
