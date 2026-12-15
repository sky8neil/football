import { createHash } from "node:crypto";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { qualifiedTable } from "../infrastructure/postgres-schema.js";
import { emptyQueryFromRequest, type CollectorRequest } from "../shared/collector-contract.js";

function deterministicUuid(seed: string): string {
  const bytes = createHash("sha256").update(seed, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface CollectorTaskHandle {
  request_id: string;
  batch_id: string;
  start_page: number;
  ordinal: number;
  attempt_id: string;
}

export interface CollectorLedgerStartInput {
  scheduled_at: Date;
  start_page: number;
  config_version: number;
  deadline: Date;
  reserved: number;
}

/**
 * A 端采集任务/尝试/分页账本（collector_task / collector_attempt / collector_page）。
 * 所有写入在单条 SQL 或短事务内完成，避免外部 I/O 期间持有事务。
 */
export class CollectorLedger {
  constructor(
    private readonly query: PostgresQueryFn,
    private readonly schema: string,
  ) {}

  private table(name: string): string {
    return qualifiedTable(this.schema, name);
  }

  queryHash(request: CollectorRequest): string {
    return createHash("sha256").update(emptyQueryFromRequest(request)).digest("hex");
  }

  batchIdFor(request: CollectorRequest, scheduledAt: Date): string {
    const minute = new Date(Math.floor(scheduledAt.getTime() / 60_000) * 60_000).toISOString();
    return deterministicUuid(`${request.job}|${request.provider}|${this.queryHash(request)}|${minute}`);
  }

  private async inTransaction<T>(fn: (query: PostgresQueryFn) => Promise<T>): Promise<T> {
    if (this.query.withSession === undefined) return fn(this.query);
    return this.query.withSession(async (sessionQuery) => {
      await sessionQuery("BEGIN");
      try {
        const result = await fn(sessionQuery);
        await sessionQuery("COMMIT");
        return result;
      } catch (error) {
        await sessionQuery("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  async recordStart(request: CollectorRequest, input: CollectorLedgerStartInput): Promise<CollectorTaskHandle> {
    const queryHash = this.queryHash(request);
    const batchId = this.batchIdFor(request, input.scheduled_at);
    const table = this.table.bind(this);
    return this.inTransaction(async (q) => {
      const inserted = await q(
        `INSERT INTO ${table("collector_task")}
           (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'dispatched')
         ON CONFLICT (job, provider, query_hash, scheduled_at, batch_id, start_page) DO NOTHING
         RETURNING request_id, batch_id, start_page`,
        [
          request.request_id, request.job, request.provider, queryHash, input.scheduled_at,
          batchId, input.start_page, input.config_version, input.deadline, request.attempt_id,
        ],
      );
      let task = inserted.rows[0];
      if (task === undefined) {
        const selected = await q(
          `SELECT request_id, batch_id, start_page, state FROM ${table("collector_task")}
           WHERE job = $1 AND provider = $2 AND query_hash = $3 AND scheduled_at = $4 AND batch_id = $5 AND start_page = $6
           FOR UPDATE`,
          [request.job, request.provider, queryHash, input.scheduled_at, batchId, input.start_page],
        );
        task = selected.rows[0];
        if (task === undefined) throw new Error("collector task lock failed");
        if (String(task.state) === "applied") {
          return {
            request_id: String(task.request_id),
            batch_id: String(task.batch_id),
            start_page: Number(task.start_page),
            ordinal: 1,
            attempt_id: request.attempt_id,
          };
        }
      }
      const effectiveRequestId = String(task.request_id);
      const sameAttempt = await q(
        `SELECT ordinal FROM ${table("collector_attempt")} WHERE attempt_id = $1`,
        [request.attempt_id],
      );
      if (sameAttempt.rows[0] !== undefined) {
        const ordinal = Number(sameAttempt.rows[0].ordinal);
        await q(
          `UPDATE ${table("collector_task")}
           SET deadline = $2, config_version = $3, active_attempt = $4, state = 'dispatched', updated_at = now()
           WHERE request_id = $1 AND state <> 'applied'`,
          [effectiveRequestId, input.deadline, input.config_version, request.attempt_id],
        );
        return {
          request_id: effectiveRequestId,
          batch_id: String(task.batch_id),
          start_page: Number(task.start_page),
          ordinal,
          attempt_id: request.attempt_id,
        };
      }
      const attempts = await q(
        `SELECT ordinal FROM ${table("collector_attempt")} WHERE request_id = $1 ORDER BY ordinal DESC LIMIT 1`,
        [effectiveRequestId],
      );
      const previousOrdinal = attempts.rows[0] === undefined ? 0 : Number(attempts.rows[0].ordinal);
      if (previousOrdinal >= 2) {
        throw new Error("COLLECTOR_ATTEMPT_LIMIT: logical task already dispatched twice");
      }
      const ordinal = previousOrdinal + 1;
      await q(
        `INSERT INTO ${table("collector_attempt")}
           (request_id, ordinal, attempt_id, node, key_ref, quota_window, reserved, known_used, result_class, started_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, NULL, NULL, $8)`,
        [
          effectiveRequestId, ordinal, request.attempt_id, request.node, request.key_ref,
          JSON.stringify({ source: request.provider, key_ref: request.key_ref, budget_ms: request.budget_ms, max_calls: request.max_calls }),
          input.reserved, input.scheduled_at,
        ],
      );
      await q(
        `UPDATE ${table("collector_task")}
         SET active_attempt = $2, state = 'dispatched', config_version = $3, deadline = $4, updated_at = now()
         WHERE request_id = $1 AND state <> 'applied'`,
        [effectiveRequestId, request.attempt_id, input.config_version, input.deadline],
      );
      return {
        request_id: effectiveRequestId,
        batch_id: String(task.batch_id),
        start_page: Number(task.start_page),
        ordinal,
        attempt_id: request.attempt_id,
      };
    });
  }

  async getPages(batchId: string): Promise<Array<{ page_no: number; request_id: string; next_cursor: string | null; verified_rows: unknown; digest: string; expires_at: Date; cursor_scope: string | null; node: string | null; key_ref: string | null }>> {
    const result = await this.query(
      `SELECT page_no, request_id, next_cursor, verified_rows, digest, expires_at, cursor_scope, node, key_ref
       FROM ${this.table("collector_page")} WHERE batch_id = $1 ORDER BY page_no ASC`,
      [batchId],
    );
    return result.rows.map((row) => ({
      page_no: Number(row.page_no),
      request_id: String(row.request_id),
      next_cursor: row.next_cursor === null ? null : String(row.next_cursor),
      verified_rows: row.verified_rows,
      digest: String(row.digest),
      expires_at: new Date(String(row.expires_at)),
      cursor_scope: row.cursor_scope === null ? null : String(row.cursor_scope),
      node: row.node === null || row.node === undefined ? null : String(row.node),
      key_ref: row.key_ref === null || row.key_ref === undefined ? null : String(row.key_ref),
    }));
  }

  async recordPage(input: {
    batch_id: string;
    page_no: number;
    request: CollectorRequest;
    next_cursor: string;
    verified_rows: unknown;
    expires_at: Date;
    digest: string;
  }): Promise<void> {
    const queryHash = this.queryHash(input.request);
    await this.query(
      `INSERT INTO ${this.table("collector_page")}
         (batch_id, page_no, request_id, query_hash, node, key_ref, cursor_scope, next_cursor, verified_rows, digest, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
       ON CONFLICT (batch_id, page_no) DO UPDATE SET
         request_id = EXCLUDED.request_id,
         next_cursor = EXCLUDED.next_cursor,
         verified_rows = EXCLUDED.verified_rows,
         digest = EXCLUDED.digest,
         expires_at = EXCLUDED.expires_at`,
      [
        input.batch_id, input.page_no, input.request.request_id, queryHash, input.request.node,
        input.request.key_ref, "node_session", input.next_cursor, JSON.stringify(input.verified_rows),
        input.digest, input.expires_at,
      ],
    );
  }

  async deletePages(batchId: string): Promise<void> {
    await this.query(`DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1`, [batchId]);
  }

  async recordFinish(input: {
    handle: CollectorTaskHandle;
    calls: number | null;
    execution: "none" | "started" | "complete" | "unknown";
    ok: boolean;
    complete: boolean;
    resultDigest?: string | null;
  }): Promise<void> {
    const now = new Date();
    const resultClass = input.ok && input.complete
      ? "applied"
      : input.execution === "none"
        ? "not_executed"
        : input.ok
          ? "partial"
          : input.execution === "unknown"
            ? "unknown"
            : "failed";
    await this.query(
      `UPDATE ${this.table("collector_attempt")}
       SET known_used = $2, result_class = $3, finished_at = $4,
           reconciled_at = CASE WHEN $5::boolean THEN $4 ELSE reconciled_at END
       WHERE attempt_id = $1`,
      [
        input.handle.attempt_id,
        input.calls,
        resultClass,
        now,
        resultClass !== "unknown",
      ],
    );
    const state = resultClass === "applied"
      ? "applied"
      : resultClass === "partial"
        ? "deferred"
        : resultClass === "not_executed"
          ? "queued"
          : resultClass === "unknown"
            ? "dispatched"
            : "failed";
    await this.query(
      `UPDATE ${this.table("collector_task")}
       SET state = $2, result_digest = COALESCE($3, result_digest), updated_at = now()
       WHERE request_id = $1 AND state <> 'applied'`,
      [input.handle.request_id, state, input.resultDigest ?? null],
    );
    if (state === "applied") await this.deletePages(input.handle.batch_id);
  }

  async reconcileExpiredAttempts(now: Date): Promise<number> {
    const result = await this.query(
      `UPDATE ${this.table("collector_attempt")} a
       SET finished_at = $1, result_class = COALESCE(a.result_class, 'unknown'), reconciled_at = $1
       FROM ${this.table("collector_task")} t
       WHERE a.request_id = t.request_id AND a.finished_at IS NULL AND t.deadline < $1`,
      [now],
    );
    await this.query(
      `UPDATE ${this.table("collector_task")}
       SET state = CASE WHEN state = 'dispatched' THEN 'expired' ELSE state END, updated_at = $1
       WHERE deadline < $1 AND state IN ('queued','dispatched','deferred')`,
      [now],
    );
    return result.rowCount ?? 0;
  }
}
