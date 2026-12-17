import { newUuid } from "../domain/ids.js";
import { CanonicalGroupMoved } from "../application/canonical-lock.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { qualifiedTable } from "../infrastructure/postgres-schema.js";
import { OPS_CONFIG_DEFAULTS, validateOpsConfigPatch, type OpsConfig } from "./config-defaults.js";
import type { DrillState, NodeHealth, NodeHealthState, RouteMode, RouteState } from "./route.js";
import type { CollectorNode } from "../shared/collector-contract.js";

export interface OpsConfigRow {
  version: number;
  body: OpsConfig;
  actor: string;
  reason: string;
  created_at: Date;
}

export interface OpsCommandRow {
  command_id: string;
  actor: string;
  payload_hash: string;
  action: string;
  reason: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  status: "pending" | "running" | "succeeded" | "failed" | "rolled_back";
  lease_owner?: string | null;
  lease_until?: Date | null;
  claim_token?: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export interface OpsEventRow {
  event_id: string;
  kind: string;
  target: string;
  phase: string;
  phase_seq: number;
  severity: string;
  opened_at: Date;
  resolved_at: Date | null;
  summary: Record<string, unknown>;
}

export interface OpsDeliveryRow {
  event_id: string;
  phase_seq: number;
  channel: "email" | "telegram";
  delivery_id: string;
  destination_ref: string;
  status: "pending" | "leased" | "sent" | "failed" | "accepted" | "exhausted";
  lease_owner: string | null;
  lease_until: Date | null;
  lease_token?: string | null;
  next_at: Date;
  tries: number;
  accepted_at: Date | null;
  redacted_error: Record<string, unknown> | null;
}

export interface AtomicCommandResult {
  committed: boolean;
  leaseLost?: boolean;
  routeLeaseLost?: boolean;
  status?: "succeeded" | "failed";
  errorCode?: string;
  httpStatus?: number;
  after?: Record<string, unknown>;
  route?: RouteState;
  configVersion?: number;
}

export interface OpsProcessRow {
  node: string;
  role: string;
  instance_id: string;
  boot_id: string;
  heartbeat_at: Date;
  applied_version: number | null;
  next_wake_at: Date | null;
  tick_started_at: Date | null;
  build: string | null;
  protocol: number | null;
  config_digest: string | null;
  clock_offset_ms: number | null;
}

export interface BackupStatusRow {
  target: "local" | "cn" | "overseas";
  enabled: boolean;
  base_id: string | null;
  timeline: number | null;
  wal_end_lsn: string | null;
  recoverable_at: Date | null;
  verified_at: Date | null;
  last_error: Record<string, unknown> | null;
  stage_errors?: Record<string, unknown> | null;
  manifest_snapshot_id?: string | null;
  verified_manifest_snapshot_id?: string | null;
  base_snapshot_id?: string | null;
  wal_snapshot_id?: string | null;
  index_export_pending?: boolean;
  verifying_manifest_snapshot_id?: string | null;
  verifying_started_at?: Date | null;
  bytes: number | null;
  updated_at: Date;
  db_now?: Date;
}

export interface KickoffFollowupJobRow {
  canonical_match_id: string;
  evidence_version: number;
  match_id: string;
  actual_start_at: Date;
  actor: string;
  source: string;
  timezone: string;
  reason: string;
  status: "pending" | "running" | "completed" | "superseded" | "failed";
  lease_owner: string | null;
  lease_until: Date | null;
  last_error: string | null;
  cancelled_count?: number;
  affected_user_ids?: string[];
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function asDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = asDate(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

export class OpsStore {
  private readonly writeGate: { closed: boolean };
  /** 测试钩子：每批预测提交后调用。生产路径保持 null。 */
  predictionBatchHook: ((offset: number) => Promise<void>) | null = null;

  closeWrites(): void {
    this.writeGate.closed = true;
  }
  constructor(
    private readonly query: PostgresQueryFn,
    private readonly schema: string,
    private readonly namespace?: string,
    writeGate?: { closed: boolean },
    private readonly inTransaction = false,
  ) {
    this.writeGate = writeGate ?? { closed: false };
  }

  private get writesClosed(): boolean {
    return this.writeGate.closed;
  }

  get queryFn(): PostgresQueryFn {
    return this.query;
  }

  get schemaName(): string {
    return this.schema;
  }

  private table(name: string): string {
    return qualifiedTable(this.schema, name);
  }

  private collectionTable(collection: string): string {
    const ns = this.namespace ?? this.schema;
    return qualifiedTable(this.schema, `${ns}_${collection}`);
  }

  async withTransaction<T>(fn: (store: OpsStore) => Promise<T>): Promise<T> {
    if (this.inTransaction || this.query.withSession === undefined) return fn(this);
    return this.query.withSession(async (sessionQuery) => {
      await sessionQuery("BEGIN");
      try {
        const child = new OpsStore(sessionQuery, this.schema, this.namespace, this.writeGate, true);
        child.predictionBatchHook = this.predictionBatchHook;
        const result = await fn(child);
        await sessionQuery("COMMIT");
        return result;
      } catch (error) {
        await sessionQuery("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  async getLatestRawConfig(): Promise<{ version: number; body: unknown; actor: string; reason: string; created_at: Date }> {
    const result = await this.query(
      `SELECT version, body, actor, reason, created_at FROM ${this.table("ops_config")} ORDER BY version DESC LIMIT 1`,
    );
    const row = result.rows[0];
    if (row === undefined) {
      return { version: 0, body: { ...OPS_CONFIG_DEFAULTS }, actor: "system", reason: "default", created_at: new Date(0) };
    }
    let body: unknown = row.body;
    if (typeof row.body === "string") {
      try {
        body = JSON.parse(row.body);
      } catch {
        body = null;
      }
    }
    return {
      version: Number(row.version),
      body,
      actor: String(row.actor),
      reason: String(row.reason),
      created_at: asDate(row.created_at),
    };
  }

  async getLatestConfig(): Promise<OpsConfigRow> {
    const result = await this.query(
      `SELECT version, body, actor, reason, created_at FROM ${this.table("ops_config")} ORDER BY version DESC LIMIT 1`,
    );
    const row = result.rows[0];
    if (row === undefined) {
      return { version: 0, body: { ...OPS_CONFIG_DEFAULTS }, actor: "system", reason: "default", created_at: new Date(0) };
    }
    const parsed = validateOpsConfigPatch(parseJson<Record<string, unknown>>(row.body, {}), { ...OPS_CONFIG_DEFAULTS });
    return {
      version: Number(row.version),
      body: parsed.ok ? parsed.value : { ...OPS_CONFIG_DEFAULTS },
      actor: String(row.actor),
      reason: String(row.reason),
      created_at: asDate(row.created_at),
    };
  }

  async appendConfig(body: OpsConfig, actor: string, reason: string): Promise<OpsConfigRow> {
    const validated = validateOpsConfigPatch(body);
    if (!validated.ok) throw new Error(`invalid ops config: ${validated.errors.join("; ")}`);
    const result = await this.query(
      `INSERT INTO ${this.table("ops_config")} (version, body, actor, reason)
       SELECT COALESCE(MAX(version), 0) + 1, $1::jsonb, $2, $3 FROM ${this.table("ops_config")}
       RETURNING version, body, actor, reason, created_at`,
      [JSON.stringify(validated.value), actor, reason],
    );
    const row = result.rows[0]!;
    return {
      version: Number(row.version),
      body: validated.value,
      actor: String(row.actor),
      reason: String(row.reason),
      created_at: asDate(row.created_at),
    };
  }

  async ensureRoute(configVersion = 0): Promise<RouteState> {
    await this.query(
      `INSERT INTO ${this.table("ops_route")} (singleton, config_version, epoch, active_node, mode, switched_at)
       VALUES (1, $1, 1, 'B', 'auto', now())
       ON CONFLICT (singleton) DO NOTHING`,
      [configVersion],
    );
    return this.getRoute();
  }

  async getRoute(): Promise<RouteState> {
    const result = await this.query(
      `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state
       FROM ${this.table("ops_route")} WHERE singleton = 1`,
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("ops_route row missing");
    return {
      config_version: Number(row.config_version),
      epoch: Number(row.epoch),
      active_node: row.active_node === "C" ? "C" : "B",
      mode: row.mode === "prefer_b" || row.mode === "prefer_c" ? row.mode : "auto",
      switched_at: asDate(row.switched_at),
      lease_owner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      drill_state: row.drill_state === null || row.drill_state === undefined ? null : parseJson<DrillState | null>(row.drill_state, null),
    };
  }

  async acquireRouteLease(owner: string, now: Date, until: Date): Promise<boolean> {
    const result = await this.query(
      `UPDATE ${this.table("ops_route")}
       SET lease_owner = $1, lease_until = $2
       WHERE singleton = 1 AND (lease_owner IS NULL OR lease_owner = $1 OR lease_until IS NULL OR lease_until < $3)
       RETURNING lease_owner`,
      [owner, until, now],
    );
    return result.rows.length > 0;
  }

  async releaseRouteLease(owner: string): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_route")} SET lease_owner = NULL, lease_until = NULL
       WHERE singleton = 1 AND lease_owner = $1`,
      [owner],
    );
  }

  async updateRoute(
    expected: { epoch: number; lease_owner: string; now: Date },
    patch: {
      active_node?: CollectorNode;
      mode?: RouteMode;
      config_version?: number;
      drill_state?: DrillState | null;
      bump_epoch?: boolean;
      switched_at?: Date;
    },
  ): Promise<RouteState | null> {
    if (this.writesClosed) return null;
    const result = await this.query(
      `UPDATE ${this.table("ops_route")}
       SET active_node = COALESCE($4, active_node),
           mode = COALESCE($5, mode),
           config_version = COALESCE($6, config_version),
           drill_state = CASE WHEN $7::boolean THEN $8::jsonb ELSE drill_state END,
           epoch = CASE WHEN $9::boolean THEN epoch + 1 ELSE epoch END,
           switched_at = COALESCE($10, switched_at)
       WHERE singleton = 1 AND epoch = $1 AND lease_owner = $2 AND lease_until > $3
       RETURNING config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state`,
      [
        expected.epoch,
        expected.lease_owner,
        expected.now,
        patch.active_node ?? null,
        patch.mode ?? null,
        patch.config_version ?? null,
        patch.drill_state !== undefined,
        patch.drill_state === undefined || patch.drill_state === null ? null : JSON.stringify(patch.drill_state),
        patch.bump_epoch === true,
        patch.switched_at ?? null,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      config_version: Number(row.config_version),
      epoch: Number(row.epoch),
      active_node: row.active_node === "C" ? "C" : "B",
      mode: row.mode === "prefer_b" || row.mode === "prefer_c" ? row.mode : "auto",
      switched_at: asDate(row.switched_at),
      lease_owner: row.lease_owner === null ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      drill_state: row.drill_state === null || row.drill_state === undefined ? null : parseJson<DrillState | null>(row.drill_state, null),
    };
  }

  private mapHealth(row: Record<string, unknown>, includeScope: boolean): NodeHealth {
    return {
      node: row.node === "C" ? "C" : "B",
      ...(includeScope ? { scope: String(row.scope) } : {}),
      state: String(row.state) as NodeHealthState,
      seq: Number(row.seq ?? 0),
      manual_state: row.manual_state === null || row.manual_state === undefined ? null : String(row.manual_state),
      manual_blocked_until: asDateOrNull(row.manual_blocked_until),
      failure_count: Number(row.failure_count ?? 0),
      consecutive_successes: Number(row.consecutive_successes ?? 0),
      healthy_since: asDateOrNull(row.healthy_since),
      blocked_until: asDateOrNull(row.blocked_until),
      trial_id: row.trial_id === null || row.trial_id === undefined ? null : String(row.trial_id),
      last_success: asDateOrNull(row.last_success),
      observed_at: asDateOrNull(row.observed_at),
      last_error: row.last_error === null || row.last_error === undefined ? null : parseJson<Record<string, unknown>>(row.last_error, {}),
      slow_mode: row.slow_mode === true,
      slow_trial_ok: row.slow_trial_ok === true,
      slow_success_count: Number(row.slow_success_count ?? 0),
      slow_task_verified: row.slow_task_verified === true,
      trial_lease_until: asDateOrNull(row.trial_lease_until),
      trial_lease_owner: row.trial_lease_owner === null || row.trial_lease_owner === undefined ? null : String(row.trial_lease_owner),
      slow_lease_until: asDateOrNull(row.slow_lease_until),
      slow_lease_owner: row.slow_lease_owner === null || row.slow_lease_owner === undefined ? null : String(row.slow_lease_owner),
      c_validation_due: row.c_validation_due === true,
      c_validation_claimed_at: asDateOrNull(row.c_validation_claimed_at),
      c_validation_token: row.c_validation_token === null || row.c_validation_token === undefined ? null : String(row.c_validation_token),
      c_validation_lease_until: asDateOrNull(row.c_validation_lease_until),
      last_isolated_at: asDateOrNull(row.last_isolated_at),
      last_hang_attempt_id: row.last_hang_attempt_id === null || row.last_hang_attempt_id === undefined ? null : String(row.last_hang_attempt_id),
    };
  }

  async listHealthAll(node?: CollectorNode): Promise<NodeHealth[]> {
    const result = await this.query(
      `SELECT node, scope, state, seq, manual_state, manual_blocked_until, observed_at, healthy_since, failure_count, consecutive_successes,
              blocked_until, trial_id, last_success, last_error, slow_mode, slow_trial_ok, slow_success_count, slow_task_verified,
              trial_lease_until, trial_lease_owner, slow_lease_until, slow_lease_owner,
              c_validation_due, c_validation_claimed_at, c_validation_token, c_validation_lease_until, last_isolated_at, last_hang_attempt_id
       FROM ${this.table("ops_health")}
       ${node === undefined ? "" : "WHERE node = $1"}
       ORDER BY node, scope`,
      node === undefined ? [] : [node],
    );
    return result.rows.map((row) => this.mapHealth(row, true));
  }

  async getAllHealth(node?: CollectorNode): Promise<NodeHealth[]> {
    return this.listHealthAll(node);
  }

  async getHealth(node?: CollectorNode): Promise<NodeHealth[]> {
    const result = await this.query(
      `SELECT node, scope, state, seq, manual_state, manual_blocked_until, observed_at, healthy_since, failure_count, consecutive_successes,
              blocked_until, trial_id, last_success, last_error, slow_mode, slow_trial_ok, slow_success_count, slow_task_verified,
              trial_lease_until, trial_lease_owner, slow_lease_until, slow_lease_owner,
              c_validation_due, c_validation_claimed_at, c_validation_token, c_validation_lease_until, last_isolated_at, last_hang_attempt_id
       FROM ${this.table("ops_health")}
       WHERE scope = 'node' ${node === undefined ? "" : "AND node = $1"}
       ORDER BY node`,
      node === undefined ? [] : [node],
    );
    return result.rows.map((row) => this.mapHealth(row, false));
  }

  /**
   * R4-07：探测仅以发送前捕获的 seq 做 CAS 并只更新探测自有列，绝不覆盖 manual_state/manual_blocked_until/trial/slow/c_validation 租约。
   */
  async updateProbeHealth(input: {
    node: CollectorNode;
    scope?: string;
    expectedSeq: number;
    health: NodeHealth;
    now: Date;
    last_error?: Record<string, unknown> | null;
  }): Promise<{ updated: boolean; current: NodeHealth | null }> {
    const scope = input.scope ?? "node";
    if (this.writesClosed) {
      const current = (await this.listHealthAll(input.node)).find((row) => row.scope === scope) ?? null;
      return { updated: false, current };
    }
    const tbl = this.table("ops_health");
    const observedAt = input.health.observed_at ?? input.now;
    const errorJson = input.last_error === undefined || input.last_error === null ? null : JSON.stringify(input.last_error);
    let updatedRows = 0;
    if (input.expectedSeq === 0) {
      const result = await this.query(
        `INSERT INTO ${tbl}
           (node, scope, state, seq, observed_at, healthy_since, failure_count, consecutive_successes,
            last_success, last_error, slow_mode, slow_trial_ok, slow_success_count, slow_task_verified, last_isolated_at)
         VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9::jsonb, $10, false, $11, $12, $13)
         ON CONFLICT (node, scope) DO UPDATE SET
           state = CASE
             WHEN ${tbl}.manual_state = 'disabled' AND (${tbl}.manual_blocked_until IS NULL OR ${tbl}.manual_blocked_until > $14)
             THEN ${tbl}.state
             ELSE EXCLUDED.state
           END,
           seq = ${tbl}.seq + 1,
           observed_at = EXCLUDED.observed_at,
           healthy_since = EXCLUDED.healthy_since,
           failure_count = EXCLUDED.failure_count,
           consecutive_successes = EXCLUDED.consecutive_successes,
           last_success = EXCLUDED.last_success,
           last_error = EXCLUDED.last_error,
           slow_mode = EXCLUDED.slow_mode,
           slow_trial_ok = CASE WHEN EXCLUDED.slow_mode THEN ${tbl}.slow_trial_ok ELSE false END,
           slow_success_count = EXCLUDED.slow_success_count,
           slow_task_verified = EXCLUDED.slow_task_verified,
           last_isolated_at = COALESCE(EXCLUDED.last_isolated_at, ${tbl}.last_isolated_at)
         WHERE ${tbl}.seq = 0
         RETURNING seq`,
        [
          input.node,
          scope,
          input.health.state,
          observedAt,
          input.health.healthy_since,
          input.health.failure_count,
          input.health.consecutive_successes ?? 0,
          input.health.last_success,
          errorJson,
          input.health.slow_mode === true,
          input.health.slow_success_count ?? 0,
          input.health.slow_task_verified === true,
          input.health.last_isolated_at ?? null,
          input.now,
        ],
      );
      updatedRows = result.rows.length;
    } else {
      const result = await this.query(
        `UPDATE ${tbl}
         SET state = CASE
               WHEN manual_state = 'disabled' AND (manual_blocked_until IS NULL OR manual_blocked_until > $14)
               THEN state
               ELSE $3
             END,
             seq = seq + 1,
             observed_at = $4,
             healthy_since = $5,
             failure_count = $6,
             consecutive_successes = $7,
             last_success = $8,
             last_error = $9::jsonb,
             slow_mode = $10,
             slow_trial_ok = CASE WHEN $10 THEN slow_trial_ok ELSE false END,
             slow_success_count = $11,
             slow_task_verified = $12,
             last_isolated_at = COALESCE($13, last_isolated_at)
         WHERE node = $1 AND scope = $2 AND seq = $15
         RETURNING seq`,
        [
          input.node,
          scope,
          input.health.state,
          observedAt,
          input.health.healthy_since,
          input.health.failure_count,
          input.health.consecutive_successes ?? 0,
          input.health.last_success,
          errorJson,
          input.health.slow_mode === true,
          input.health.slow_success_count ?? 0,
          input.health.slow_task_verified === true,
          input.health.last_isolated_at ?? null,
          input.now,
          input.expectedSeq,
        ],
      );
      updatedRows = result.rows.length;
    }
    const current = (await this.listHealthAll(input.node)).find((row) => row.scope === scope) ?? null;
    return { updated: updatedRows > 0, current };
  }

  async updateSlowProbeHealth(node: CollectorNode, expectedSeq: number, now: Date): Promise<boolean> {
    if (this.writesClosed) return false;
    const tbl = this.table("ops_health");
    const lastError = JSON.stringify({ reason: "slow_probe_success" });
    if (expectedSeq === 0) {
      const result = await this.query(
        `INSERT INTO ${tbl} (node, scope, state, seq, observed_at, failure_count, slow_mode, slow_trial_ok, last_error)
         VALUES ($1, 'node', 'unknown', 1, $2, 0, true, true, $3::jsonb)
         ON CONFLICT (node, scope) DO UPDATE SET
           slow_mode = true,
           slow_trial_ok = true,
           observed_at = $2,
           last_error = $3::jsonb,
           seq = ${tbl}.seq + 1
         WHERE ${tbl}.seq = 0
           AND (${tbl}.manual_state IS DISTINCT FROM 'disabled' OR (${tbl}.manual_blocked_until IS NOT NULL AND ${tbl}.manual_blocked_until <= $2))
         RETURNING seq`,
        [node, now, lastError],
      );
      return result.rows.length > 0;
    }
    const result = await this.query(
      `UPDATE ${tbl}
       SET slow_mode = true,
           slow_trial_ok = true,
           observed_at = $3,
           last_error = $4::jsonb,
           seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND seq = $2
         AND state <> 'disabled'
         AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $3))
       RETURNING seq`,
      [node, expectedSeq, now, lastError],
    );
    return result.rows.length > 0;
  }

  async grantRecoveryTrial(node: CollectorNode, expectedSeq: number, trialId: string, now: Date): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET trial_id = $2,
           blocked_until = NULL,
           slow_trial_ok = false,
           observed_at = $4,
           seq = seq + 1,
           last_error = '{"reason":"recovery_trial_claimed"}'::jsonb
       WHERE node = $1 AND scope = 'node' AND seq = $3
         AND state = 'isolated' AND trial_id IS NULL
         AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $4))
       RETURNING seq`,
      [node, trialId, expectedSeq, now],
    );
    return result.rows.length > 0;
  }

  async applyBusinessTimeoutPause(input: {
    node: CollectorNode;
    source: string;
    until: Date;
    now: Date;
    lastHangAttemptId: string | null;
  }): Promise<boolean> {
    if (this.writesClosed) return false;
    const tbl = this.table("ops_health");
    const lastError = JSON.stringify({
      reason: "business_timeout_pause",
      source: input.source,
      last_hang_attempt_id: input.lastHangAttemptId,
      isolated_at: input.now.toISOString(),
    });
    const result = await this.query(
      `INSERT INTO ${tbl}
         (node, scope, state, seq, observed_at, failure_count, blocked_until, last_isolated_at, last_hang_attempt_id, last_error)
       VALUES ($1, $2, 'cooldown', 1, $3, 1, $4, $3, $5, $6::jsonb)
       ON CONFLICT (node, scope) DO UPDATE SET
         state = 'cooldown',
         seq = ${tbl}.seq + 1,
         observed_at = $3,
         failure_count = 1,
         healthy_since = NULL,
         blocked_until = $4,
         last_isolated_at = $3,
         last_hang_attempt_id = COALESCE($5, ${tbl}.last_hang_attempt_id),
         last_error = $6::jsonb
       WHERE (${tbl}.manual_state IS DISTINCT FROM 'disabled' OR (${tbl}.manual_blocked_until IS NOT NULL AND ${tbl}.manual_blocked_until <= $3))
         AND ${tbl}.state <> 'disabled'
         AND (${tbl}.blocked_until IS NULL OR ${tbl}.blocked_until <= $3)
       RETURNING seq`,
      [input.node, `source:${input.source}`, input.now, input.until, input.lastHangAttemptId, lastError],
    );
    return result.rows.length > 0;
  }

  async applyBusinessTimeoutIsolate(input: {
    node: CollectorNode;
    until: Date;
    now: Date;
    lastHangAttemptId: string | null;
  }): Promise<boolean> {
    if (this.writesClosed) return false;
    const tbl = this.table("ops_health");
    const lastError = JSON.stringify({
      reason: "business_timeout_isolate",
      last_hang_attempt_id: input.lastHangAttemptId,
      isolated_at: input.now.toISOString(),
    });
    const result = await this.query(
      `INSERT INTO ${tbl}
         (node, scope, state, seq, observed_at, failure_count, consecutive_successes, blocked_until, trial_id, last_isolated_at, last_hang_attempt_id, last_error)
       VALUES ($1, 'node', 'isolated', 1, $2, 1, 0, $3, NULL, $2, $4, $5::jsonb)
       ON CONFLICT (node, scope) DO UPDATE SET
         state = 'isolated',
         seq = ${tbl}.seq + 1,
         observed_at = $2,
         failure_count = 1,
         healthy_since = NULL,
         consecutive_successes = 0,
         blocked_until = $3,
         trial_id = NULL,
         last_isolated_at = $2,
         last_hang_attempt_id = COALESCE($4, ${tbl}.last_hang_attempt_id),
         last_error = $5::jsonb
       WHERE (${tbl}.manual_state IS DISTINCT FROM 'disabled' OR (${tbl}.manual_blocked_until IS NOT NULL AND ${tbl}.manual_blocked_until <= $2))
         AND ${tbl}.state <> 'disabled'
         AND NOT (${tbl}.state = 'isolated' AND ${tbl}.blocked_until IS NOT NULL AND ${tbl}.blocked_until > $2)
       RETURNING seq`,
      [input.node, input.now, input.until, input.lastHangAttemptId, lastError],
    );
    return result.rows.length > 0;
  }

  async upsertHealth(input: {
    node: CollectorNode;
    scope?: string;
    health: NodeHealth;
    seq: number;
    last_error?: Record<string, unknown> | null;
  }): Promise<boolean> {
    if (this.writesClosed) return false;
    const scope = input.scope ?? "node";
    const result = await this.query(
      `INSERT INTO ${this.table("ops_health")}
         (node, scope, state, seq, observed_at, healthy_since, failure_count, consecutive_successes, blocked_until, trial_id, last_success, last_error, slow_mode, slow_trial_ok,
          slow_success_count, slow_task_verified, trial_lease_until, trial_lease_owner, slow_lease_until, slow_lease_owner,
          c_validation_due, c_validation_claimed_at, last_isolated_at, last_hang_attempt_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
       ON CONFLICT (node, scope) DO UPDATE SET
         state = EXCLUDED.state,
         seq = EXCLUDED.seq,
         observed_at = EXCLUDED.observed_at,
         healthy_since = EXCLUDED.healthy_since,
         failure_count = EXCLUDED.failure_count,
         consecutive_successes = EXCLUDED.consecutive_successes,
         blocked_until = EXCLUDED.blocked_until,
         trial_id = EXCLUDED.trial_id,
         last_success = EXCLUDED.last_success,
         last_error = EXCLUDED.last_error,
         slow_mode = EXCLUDED.slow_mode,
         slow_trial_ok = EXCLUDED.slow_trial_ok,
         slow_success_count = EXCLUDED.slow_success_count,
         slow_task_verified = EXCLUDED.slow_task_verified,
         trial_lease_until = EXCLUDED.trial_lease_until,
         trial_lease_owner = EXCLUDED.trial_lease_owner,
         slow_lease_until = EXCLUDED.slow_lease_until,
         slow_lease_owner = EXCLUDED.slow_lease_owner,
         c_validation_due = EXCLUDED.c_validation_due,
         c_validation_claimed_at = EXCLUDED.c_validation_claimed_at,
         last_isolated_at = EXCLUDED.last_isolated_at,
         last_hang_attempt_id = EXCLUDED.last_hang_attempt_id
       WHERE EXCLUDED.seq > ${this.table("ops_health")}.seq
       RETURNING seq`,
      [
        input.node,
        scope,
        input.health.state,
        input.seq,
        input.health.observed_at ?? new Date(),
        input.health.healthy_since,
        input.health.failure_count,
        input.health.consecutive_successes ?? 0,
        input.health.blocked_until,
        input.health.trial_id,
        input.health.last_success,
        input.last_error === undefined || input.last_error === null ? null : JSON.stringify(input.last_error),
        input.health.slow_mode === true,
        input.health.slow_trial_ok === true,
        input.health.slow_success_count ?? 0,
        input.health.slow_task_verified === true,
        input.health.trial_lease_until ?? null,
        input.health.trial_lease_owner ?? null,
        input.health.slow_lease_until ?? null,
        input.health.slow_lease_owner ?? null,
        input.health.c_validation_due === true,
        input.health.c_validation_claimed_at ?? null,
        input.health.last_isolated_at ?? null,
        input.health.last_hang_attempt_id ?? null,
      ],
    );
    return result.rows.length > 0;
  }

  async getHealthSeq(node: CollectorNode, scope = "node"): Promise<number> {
    const result = await this.query(
      `SELECT seq FROM ${this.table("ops_health")} WHERE node = $1 AND scope = $2`,
      [node, scope],
    );
    return result.rows[0] === undefined ? 0 : Number(result.rows[0].seq);
  }

  async upsertProcess(row: OpsProcessRow): Promise<void> {
    if (this.writesClosed) return;
    await this.query(
      `INSERT INTO ${this.table("ops_process")}
         (node, role, instance_id, boot_id, heartbeat_at, applied_version, next_wake_at, tick_started_at, build, protocol, config_digest, clock_offset_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (node, role, instance_id) DO UPDATE SET
         boot_id = EXCLUDED.boot_id,
         heartbeat_at = EXCLUDED.heartbeat_at,
         applied_version = EXCLUDED.applied_version,
         next_wake_at = EXCLUDED.next_wake_at,
         tick_started_at = EXCLUDED.tick_started_at,
         build = EXCLUDED.build,
         protocol = EXCLUDED.protocol,
         config_digest = EXCLUDED.config_digest,
         clock_offset_ms = EXCLUDED.clock_offset_ms`,
      [
        row.node, row.role, row.instance_id, row.boot_id, row.heartbeat_at, row.applied_version,
        row.next_wake_at, row.tick_started_at, row.build, row.protocol, row.config_digest, row.clock_offset_ms,
      ],
    );
  }

  async listLatestProcesses(): Promise<OpsProcessRow[]> {
    const result = await this.query(
      `SELECT DISTINCT ON (node, role) node, role, instance_id, boot_id, heartbeat_at, applied_version, next_wake_at, tick_started_at, build, protocol, config_digest, clock_offset_ms
       FROM ${this.table("ops_process")} ORDER BY node, role, heartbeat_at DESC`,
    );
    return result.rows.map((row) => ({
      node: String(row.node),
      role: String(row.role),
      instance_id: String(row.instance_id),
      boot_id: String(row.boot_id),
      heartbeat_at: asDate(row.heartbeat_at),
      applied_version: row.applied_version === null ? null : Number(row.applied_version),
      next_wake_at: asDateOrNull(row.next_wake_at),
      tick_started_at: asDateOrNull(row.tick_started_at),
      build: row.build === null ? null : String(row.build),
      protocol: row.protocol === null ? null : Number(row.protocol),
      config_digest: row.config_digest === null ? null : String(row.config_digest),
      clock_offset_ms: row.clock_offset_ms === null ? null : Number(row.clock_offset_ms),
    }));
  }

  async listProcesses(): Promise<OpsProcessRow[]> {
    return this.listLatestProcesses();
  }

  async pruneStaleProcesses(cutoff: Date): Promise<number> {
    const result = await this.query(
      `WITH latest AS (
         SELECT DISTINCT ON (node, role) node, role, instance_id
         FROM ${this.table("ops_process")}
         ORDER BY node, role, heartbeat_at DESC
       )
       DELETE FROM ${this.table("ops_process")} p
       WHERE p.heartbeat_at < $1
         AND NOT EXISTS (
           SELECT 1 FROM latest l
           WHERE l.node = p.node AND l.role = p.role AND l.instance_id = p.instance_id
         )`,
      [cutoff],
    );
    return result.rowCount ?? 0;
  }

  async openEvent(input: {
    kind: string;
    target: string;
    phase: string;
    severity: "info" | "warning" | "error" | "critical";
    summary: Record<string, unknown>;
    now?: Date;
  }): Promise<OpsEventRow> {
    const now = input.now ?? new Date();
    const existing = await this.query(
      `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
       FROM ${this.table("ops_event")} WHERE kind = $1 AND target = $2 AND resolved_at IS NULL
       ORDER BY phase_seq DESC LIMIT 1`,
      [input.kind, input.target],
    );
    const prev = existing.rows[0];
    if (prev !== undefined) {
      if (String(prev.phase) === input.phase && String(prev.severity) === input.severity) {
        return this.mapEvent(prev);
      }
      const updated = await this.query(
        `UPDATE ${this.table("ops_event")}
         SET phase = $2, phase_seq = phase_seq + 1, severity = $3, summary = $4::jsonb
         WHERE event_id = $1
         RETURNING event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary`,
        [prev.event_id, input.phase, input.severity, JSON.stringify(input.summary)],
      );
      return this.mapEvent(updated.rows[0]!);
    }
    const inserted = await this.query(
      `INSERT INTO ${this.table("ops_event")}
         (event_id, kind, target, phase, phase_seq, severity, opened_at, summary)
       VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, $5, $6::jsonb)
       RETURNING event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary`,
      [input.kind, input.target, input.phase, input.severity, now, JSON.stringify(input.summary)],
    );
    return this.mapEvent(inserted.rows[0]!);
  }

  private mapEvent(row: Record<string, unknown>): OpsEventRow {
    return {
      event_id: String(row.event_id),
      kind: String(row.kind),
      target: String(row.target),
      phase: String(row.phase),
      phase_seq: Number(row.phase_seq),
      severity: String(row.severity),
      opened_at: asDate(row.opened_at),
      resolved_at: asDateOrNull(row.resolved_at),
      summary: parseJson<Record<string, unknown>>(row.summary, {}),
    };
  }

  async resolveEvent(kind: string, target: string, summary: Record<string, unknown>, now = new Date()): Promise<OpsEventRow | null> {
    return this.withTransaction(async (tx) => {
      const result = await tx.query(
        `UPDATE ${tx.table("ops_event")}
         SET phase = 'recovered', phase_seq = phase_seq + 1, resolved_at = $3, summary = $4::jsonb
         WHERE kind = $1 AND target = $2 AND resolved_at IS NULL
         RETURNING event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary`,
        [kind, target, now, JSON.stringify(summary)],
      );
      if (result.rows[0] === undefined) return null;
      const event = tx.mapEvent(result.rows[0]);
      await tx.createDeliveries(event, ["email", "telegram"], { email: "email", telegram: "telegram" }, now);
      return event;
    });
  }

  /** R4-22：退出 live 终态（完赛/取消/纠错）时以明确原因关闭事件，不再误发恢复通知。 */
  async closeEvent(kind: string, target: string, phase: string, summary: Record<string, unknown>, now = new Date()): Promise<OpsEventRow | null> {
    if (this.writesClosed) return null;
    const result = await this.query(
      `UPDATE ${this.table("ops_event")}
       SET phase = $3, phase_seq = phase_seq + 1, resolved_at = $4, summary = $5::jsonb
       WHERE kind = $1 AND target = $2 AND resolved_at IS NULL
       RETURNING event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary`,
      [kind, target, phase, now, JSON.stringify(summary)],
    );
    return result.rows[0] === undefined ? null : this.mapEvent(result.rows[0]);
  }

  async listOpenEventsByKinds(kinds: readonly string[]): Promise<OpsEventRow[]> {
    if (kinds.length === 0) return [];
    const result = await this.query(
      `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
       FROM ${this.table("ops_event")}
       WHERE kind = ANY($1::text[]) AND resolved_at IS NULL
       ORDER BY opened_at ASC, event_id ASC`,
      [kinds],
    );
    return result.rows.map((row) => this.mapEvent(row));
  }

  async createDeliveries(event: OpsEventRow, channels: readonly ("email" | "telegram")[], destinations: Partial<Record<"email" | "telegram", string>>, now = new Date()): Promise<void> {
    for (const channel of channels) {
      await this.query(
        `INSERT INTO ${this.table("ops_delivery")}
           (event_id, phase_seq, channel, destination_ref, status, next_at, tries)
         VALUES ($1, $2, $3, $4, 'pending', $5, 0)
         ON CONFLICT (event_id, phase_seq, channel) DO NOTHING`,
        [event.event_id, event.phase_seq, channel, destinations[channel] ?? channel, now],
      );
    }
  }

  private mapDelivery(row: Record<string, unknown>): OpsDeliveryRow {
    return {
      event_id: String(row.event_id),
      phase_seq: Number(row.phase_seq),
      channel: row.channel === "email" ? "email" : "telegram",
      delivery_id: String(row.delivery_id),
      destination_ref: String(row.destination_ref),
      status: String(row.status) as OpsDeliveryRow["status"],
      lease_owner: row.lease_owner === null ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      lease_token: row.lease_token === null || row.lease_token === undefined ? null : String(row.lease_token),
      next_at: asDate(row.next_at),
      tries: Number(row.tries),
      accepted_at: asDateOrNull(row.accepted_at),
      redacted_error: row.redacted_error === null ? null : parseJson<Record<string, unknown>>(row.redacted_error, {}),
    };
  }

  async claimDeliveries(owner: string, now: Date, limit = 1): Promise<OpsDeliveryRow[]> {
    const result = await this.query(
      `WITH due AS (
         SELECT event_id, phase_seq, channel FROM ${this.table("ops_delivery")}
         WHERE (status IN ('pending', 'failed') AND next_at <= $2)
            OR (status = 'leased' AND (lease_until IS NULL OR lease_until <= GREATEST(now(), $2)))
         ORDER BY next_at ASC, event_id ASC, phase_seq ASC, channel ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE ${this.table("ops_delivery")} d
       SET status = 'leased',
           lease_owner = $1,
           lease_until = GREATEST(now(), $2) + interval '30 seconds',
           lease_token = gen_random_uuid()::text
       FROM due
       WHERE d.event_id = due.event_id AND d.phase_seq = due.phase_seq AND d.channel = due.channel
       RETURNING d.event_id, d.phase_seq, d.channel, d.delivery_id, d.destination_ref, d.status, d.lease_owner, d.lease_until, d.lease_token, d.next_at, d.tries, d.accepted_at, d.redacted_error`,
      [owner, now, limit],
    );
    return result.rows.map((row) => this.mapDelivery(row));
  }

  async recheckDeliveryBeforeSend(input: {
    event_id: string;
    phase_seq: number;
    channel: string;
    owner: string;
    lease_token: string;
    minSendBudgetMs: number;
  }): Promise<{ ok: boolean; reason?: string; event: OpsEventRow | null }> {
    const result = await this.query(
      `SELECT d.status, d.lease_owner, d.lease_token, d.lease_until, now() AS db_now,
              e.event_id, e.kind, e.target, e.phase, e.phase_seq AS event_phase_seq, e.severity, e.opened_at, e.resolved_at, e.summary
       FROM ${this.table("ops_delivery")} d
       LEFT JOIN ${this.table("ops_event")} e ON e.event_id = d.event_id
       WHERE d.event_id = $1 AND d.phase_seq = $2 AND d.channel = $3`,
      [input.event_id, input.phase_seq, input.channel],
    );
    const row = result.rows[0];
    if (row === undefined) return { ok: false, reason: "delivery_missing", event: null };
    const event = row.event_id === null || row.event_id === undefined ? null : this.mapEvent({
      ...row,
      phase_seq: row.event_phase_seq,
    });
    if (event === null) return { ok: false, reason: "event_missing", event: null };
    const dbNow = asDate(row.db_now);
    const leaseUntil = asDateOrNull(row.lease_until);
    const rowOwner = row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner);
    const rowToken = row.lease_token === null || row.lease_token === undefined ? null : String(row.lease_token);
    if (String(row.status) !== "leased" || rowOwner !== input.owner || rowToken !== input.lease_token || leaseUntil === null) {
      return { ok: false, reason: "lease_lost", event };
    }
    if (leaseUntil.getTime() <= dbNow.getTime() + input.minSendBudgetMs) {
      return { ok: false, reason: "lease_budget_insufficient", event };
    }
    if (event.resolved_at !== null && input.phase_seq < event.phase_seq) {
      return { ok: false, reason: "superseded_by_recovery", event };
    }
    return { ok: true, event };
  }

  async finishDelivery(input: {
    event_id: string;
    phase_seq: number;
    channel: string;
    owner: string;
    lease_token: string;
    expected_tries?: number;
    status: "sent" | "accepted" | "failed" | "pending" | "exhausted";
    next_at?: Date;
    error?: Record<string, unknown> | null;
  }): Promise<boolean> {
    if (this.writesClosed) return false;
    if (!input.owner || !input.lease_token) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_delivery")}
       SET status = $4,
           tries = tries + 1,
           next_at = COALESCE($5, next_at),
           accepted_at = CASE WHEN $4 IN ('sent','accepted') THEN now() ELSE accepted_at END,
           redacted_error = $6::jsonb,
           lease_owner = NULL,
           lease_until = NULL,
           lease_token = NULL
       WHERE event_id = $1 AND phase_seq = $2 AND channel = $3
         AND lease_owner = $7 AND lease_token = $8 AND lease_until > now()
         AND ($9::int IS NULL OR tries = $9::int)`,
      [
        input.event_id, input.phase_seq, input.channel, input.status,
        input.next_at ?? null,
        input.error === undefined || input.error === null ? null : JSON.stringify(input.error),
        input.owner,
        input.lease_token,
        input.expected_tries ?? null,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async claimCommands(now: Date = new Date(), limit = 10, owner = "ops"): Promise<OpsCommandRow[]> {
    const until = new Date(now.getTime() + 60_000);
    const result = await this.query(
      `WITH due AS (
         SELECT command_id FROM ${this.table("ops_command")}
         WHERE status = 'pending'
            OR (status = 'running' AND (lease_until IS NULL OR lease_until < $1))
            OR (status = 'running' AND lease_until <= now())
         ORDER BY created_at ASC, command_id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE ${this.table("ops_command")} c
       SET status = 'running',
           lease_owner = $3,
           lease_until = GREATEST($4, now() + interval '60 seconds'),
           claim_token = gen_random_uuid()::text
       FROM due WHERE c.command_id = due.command_id
       RETURNING c.command_id, c.actor, c.payload_hash, c.action, c.reason, c.before, c.after, c.status, c.lease_owner, c.lease_until, c.claim_token, c.created_at, c.finished_at`,
      [now, limit, owner, until],
    );
    return result.rows.map((row) => this.mapCommand(row));
  }

  private mapCommand(row: Record<string, unknown>): OpsCommandRow {
    return {
      command_id: String(row.command_id),
      actor: String(row.actor),
      payload_hash: String(row.payload_hash),
      action: String(row.action),
      reason: String(row.reason),
      before: row.before === null || row.before === undefined ? null : parseJson<Record<string, unknown>>(row.before, {}),
      after: row.after === null || row.after === undefined ? null : parseJson<Record<string, unknown>>(row.after, {}),
      status: String(row.status) as OpsCommandRow["status"],
      lease_owner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      claim_token: row.claim_token === null || row.claim_token === undefined ? null : String(row.claim_token),
      created_at: asDate(row.created_at),
      finished_at: asDateOrNull(row.finished_at),
    };
  }

  async extendCommandLease(commandId: string, owner: string, until: Date, claimToken?: string | null): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_command")}
       SET lease_until = $3
       WHERE command_id = $1
         AND lease_owner = $2
         AND status = 'running'
         AND lease_until > now()
         AND ($4::text IS NULL OR claim_token = $4)`,
      [commandId, owner, until, claimToken ?? null],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async finishCommand(
    commandId: string,
    status: "succeeded" | "failed" | "rolled_back",
    after?: Record<string, unknown>,
    lease?: { owner: string; claimToken: string },
  ): Promise<boolean> {
    if (this.writesClosed) return false;
    if (!lease?.owner || !lease?.claimToken) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_command")}
       SET status = $2, finished_at = now(), after = COALESCE($3::jsonb, after), lease_owner = NULL, lease_until = NULL, claim_token = NULL
       WHERE command_id = $1
         AND status IN ('pending','running')
         AND lease_owner = $4
         AND claim_token = $5
         AND lease_until > now()`,
      [commandId, status, after === undefined ? null : JSON.stringify(after), lease.owner, lease.claimToken],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async insertDaily(reportDate: string, eventId: string, snapshot: Record<string, unknown>): Promise<boolean> {
    const result = await this.query(
      `INSERT INTO ${this.table("ops_daily")} (report_date, event_id, snapshot)
       VALUES ($1::date, $2, $3::jsonb)
       ON CONFLICT (report_date) DO NOTHING
       RETURNING report_date`,
      [reportDate, eventId, JSON.stringify(snapshot)],
    );
    return result.rows.length > 0;
  }

  async syncBackupTargets(
    targets: ReadonlyArray<{ target: "local" | "cn" | "overseas"; enabled: boolean }>,
    now: Date,
  ): Promise<void> {
    if (this.writesClosed) return;
    const tbl = this.table("backup_status");
    for (const item of targets) {
      await this.query(
        `INSERT INTO ${tbl} (target, enabled, stage_errors, updated_at)
         VALUES ($1, $2, '{}'::jsonb, $3)
         ON CONFLICT (target) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           updated_at = CASE WHEN ${tbl}.enabled IS DISTINCT FROM EXCLUDED.enabled THEN EXCLUDED.updated_at ELSE ${tbl}.updated_at END`,
        [item.target, item.enabled, now],
      );
    }
  }

  async getBackupStatuses(): Promise<BackupStatusRow[]> {
    const result = await this.query(
      `SELECT target, enabled, base_id, timeline, wal_end_lsn, recoverable_at, verified_at, last_error,
              stage_errors, manifest_snapshot_id, verified_manifest_snapshot_id,
              base_snapshot_id, wal_snapshot_id, index_export_pending,
              verifying_manifest_snapshot_id, verifying_started_at,
              bytes, updated_at, now() AS db_now
       FROM ${this.table("backup_status")} ORDER BY target`,
    );
    return result.rows.map((row) => ({
      target: row.target === "overseas" ? "overseas" : row.target === "local" ? "local" : "cn",
      enabled: row.enabled === true,
      base_id: row.base_id === null ? null : String(row.base_id),
      timeline: row.timeline === null ? null : Number(row.timeline),
      wal_end_lsn: row.wal_end_lsn === null ? null : String(row.wal_end_lsn),
      recoverable_at: asDateOrNull(row.recoverable_at),
      verified_at: asDateOrNull(row.verified_at),
      last_error: row.last_error === null ? null : parseJson<Record<string, unknown>>(row.last_error, {}),
      stage_errors: row.stage_errors === null || row.stage_errors === undefined ? {} : parseJson<Record<string, unknown>>(row.stage_errors, {}),
      manifest_snapshot_id: row.manifest_snapshot_id === null || row.manifest_snapshot_id === undefined ? null : String(row.manifest_snapshot_id),
      verified_manifest_snapshot_id: row.verified_manifest_snapshot_id === null || row.verified_manifest_snapshot_id === undefined ? null : String(row.verified_manifest_snapshot_id),
      base_snapshot_id: row.base_snapshot_id === null || row.base_snapshot_id === undefined ? null : String(row.base_snapshot_id),
      wal_snapshot_id: row.wal_snapshot_id === null || row.wal_snapshot_id === undefined ? null : String(row.wal_snapshot_id),
      index_export_pending: row.index_export_pending === true,
      verifying_manifest_snapshot_id: row.verifying_manifest_snapshot_id === null || row.verifying_manifest_snapshot_id === undefined ? null : String(row.verifying_manifest_snapshot_id),
      verifying_started_at: asDateOrNull(row.verifying_started_at),
      bytes: row.bytes === null ? null : Number(row.bytes),
      updated_at: asDate(row.updated_at),
      ...(row.db_now === undefined || row.db_now === null ? {} : { db_now: asDate(row.db_now) }),
    }));
  }

  async getKeyBindings(): Promise<Array<{ key_ref: string; revision: number; expected_fingerprint: string; active: boolean }>> {
    const result = await this.query(
      `SELECT key_ref, revision, expected_fingerprint, active FROM ${this.table("ops_key_binding")} ORDER BY key_ref, revision DESC`,
    );
    return result.rows.map((row) => ({
      key_ref: String(row.key_ref),
      revision: Number(row.revision),
      expected_fingerprint: String(row.expected_fingerprint),
      active: row.active === true,
    }));
  }

  async listOpenRisks(now: Date): Promise<Array<{ match_id: string; window_id: string; opened_at: Date; original_deadline_at: Date }>> {
    const result = await this.query(
      `SELECT match_id, window_id, opened_at, original_deadline_at FROM ${this.table("prediction_risk")}
       WHERE closed_at IS NULL ORDER BY original_deadline_at`,
    );
    return result.rows.map((row) => ({
      match_id: String(row.match_id),
      window_id: String(row.window_id),
      opened_at: asDate(row.opened_at),
      original_deadline_at: asDate(row.original_deadline_at),
    }));
  }

  async getConfigVersion(version: number): Promise<OpsConfigRow | null> {
    const result = await this.query(
      `SELECT version, body, actor, reason, created_at FROM ${this.table("ops_config")} WHERE version = $1`,
      [version],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      version: Number(row.version),
      body: parseJson<OpsConfig>(row.body, { ...OPS_CONFIG_DEFAULTS }),
      actor: String(row.actor),
      reason: String(row.reason),
      created_at: asDate(row.created_at),
    };
  }

  async listConfigHistory(limit = 20): Promise<OpsConfigRow[]> {
    const result = await this.query(
      `SELECT version, body, actor, reason, created_at FROM ${this.table("ops_config")} ORDER BY version DESC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      version: Number(row.version),
      body: parseJson<OpsConfig>(row.body, { ...OPS_CONFIG_DEFAULTS }),
      actor: String(row.actor),
      reason: String(row.reason),
      created_at: asDate(row.created_at),
    }));
  }

  async insertCommand(input: {
    command_id: string;
    actor: string;
    payload_hash: string;
    action: string;
    reason: string;
    before: Record<string, unknown> | null;
  }): Promise<{ inserted: boolean; conflict: boolean; row: OpsCommandRow }> {
    const inserted = await this.query(
      `INSERT INTO ${this.table("ops_command")}
         (command_id, actor, payload_hash, action, reason, before, status)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending')
       ON CONFLICT (command_id) DO NOTHING
       RETURNING command_id, actor, payload_hash, action, reason, before, after, status, lease_owner, lease_until, claim_token, created_at, finished_at`,
      [input.command_id, input.actor, input.payload_hash, input.action, input.reason, input.before === null ? null : JSON.stringify(input.before)],
    );
    if (inserted.rows[0] !== undefined) {
      return { inserted: true, conflict: false, row: this.mapCommand(inserted.rows[0]) };
    }
    const existing = await this.query(
      `SELECT command_id, actor, payload_hash, action, reason, before, after, status, lease_owner, lease_until, claim_token, created_at, finished_at
       FROM ${this.table("ops_command")} WHERE command_id = $1`,
      [input.command_id],
    );
    const prev = existing.rows[0];
    if (prev === undefined) throw new Error("command insert conflict but row missing");
    const same = String(prev.actor) === input.actor && String(prev.payload_hash) === input.payload_hash;
    return { inserted: false, conflict: !same, row: this.mapCommand(prev) };
  }

  async insertFailedCommand(input: {
    command_id: string;
    actor: string;
    payload_hash: string;
    action: string;
    reason: string;
    before: Record<string, unknown> | null;
    error: Record<string, unknown>;
  }): Promise<void> {
    await this.query(
      `INSERT INTO ${this.table("ops_command")}
         (command_id, actor, payload_hash, action, reason, before, after, status, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, 'failed', now())
       ON CONFLICT (command_id) DO NOTHING`,
      [input.command_id, input.actor, input.payload_hash, input.action, input.reason,
        input.before === null ? null : JSON.stringify(input.before), JSON.stringify(input.error)],
    );
  }

  async hasRecentTestDelivery(actor: string, since: Date, excludeCommandId?: string): Promise<boolean> {
    const result = await this.query(
      `SELECT 1 FROM ${this.table("ops_command")}
       WHERE action = 'test_delivery' AND actor = $1 AND created_at >= $2
         AND ($3::uuid IS NULL OR command_id <> $3::uuid)
       LIMIT 1`,
      [actor, since, excludeCommandId ?? null],
    );
    return result.rows.length > 0;
  }

  async getEvent(eventId: string): Promise<OpsEventRow | null> {
    const result = await this.query(
      `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
       FROM ${this.table("ops_event")} WHERE event_id = $1`,
      [eventId],
    );
    return result.rows[0] === undefined ? null : this.mapEvent(result.rows[0]);
  }

  async createEventWithDeliveries(input: {
    kind: string;
    target: string;
    phase: string;
    severity: "info" | "warning" | "error" | "critical";
    summary: Record<string, unknown>;
    channels: readonly ("email" | "telegram")[];
    destinations: Partial<Record<"email" | "telegram", string>>;
    now?: Date;
  }): Promise<OpsEventRow> {
    const now = input.now ?? new Date();
    return this.withTransaction(async (tx) => {
      const event = await tx.openEvent({ ...input, now });
      await tx.createDeliveries(event, input.channels, input.destinations, now);
      return event;
    });
  }

  async listQueuedTasks(limit = 50): Promise<Array<{ request_id: string; provider: string; due_at: Date }>> {
    const result = await this.query(
      `SELECT request_id, provider, scheduled_at FROM ${this.table("collector_task")}
       WHERE state IN ('queued','deferred') ORDER BY scheduled_at ASC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      request_id: String(row.request_id),
      provider: String(row.provider),
      due_at: asDate(row.scheduled_at),
    }));
  }

  async listRecentAttemptOutcomes(since: Date): Promise<Array<{
    attempt_id: string;
    node: CollectorNode;
    provider: string;
    finished_at: Date;
    result_class: string;
    execution: string | null;
    end_reason: string | null;
    timed_out: boolean;
  }>> {
    const result = await this.query(
      `SELECT a.attempt_id, a.node, t.provider, a.finished_at, a.result_class, a.execution, a.end_reason, a.timed_out
       FROM ${this.table("collector_attempt")} a
       JOIN ${this.table("collector_task")} t ON t.request_id = a.request_id
       WHERE a.finished_at >= $1 AND a.finished_at IS NOT NULL
       ORDER BY a.finished_at ASC, a.attempt_id ASC`,
      [since],
    );
    return result.rows.map((row) => ({
      attempt_id: String(row.attempt_id),
      node: row.node === "C" ? "C" : "B",
      provider: String(row.provider),
      finished_at: asDate(row.finished_at),
      result_class: String(row.result_class ?? ""),
      execution: row.execution === null || row.execution === undefined ? null : String(row.execution),
      end_reason: row.end_reason === null || row.end_reason === undefined ? null : String(row.end_reason),
      timed_out: row.timed_out === true || String(row.timed_out) === "true" || String(row.timed_out) === "t",
    }));
  }

  async getDaily(reportDate: string): Promise<Record<string, unknown> | null> {
    const result = await this.query(
      `SELECT report_date, event_id, snapshot, created_at FROM ${this.table("ops_daily")} WHERE report_date = $1::date`,
      [reportDate],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      report_date: String(row.report_date),
      event_id: String(row.event_id),
      snapshot: parseJson<Record<string, unknown>>(row.snapshot, {}),
      created_at: asDate(row.created_at),
    };
  }

  async dailyTaskStats(start: Date, end: Date): Promise<{ total: number; successful: number; success_rate: number | null }> {
    const result = await this.query(
      `SELECT COUNT(*) FILTER (WHERE state IN ('applied','failed','expired'))::int AS total,
              COUNT(*) FILTER (WHERE state = 'applied')::int AS successful
       FROM ${this.table("collector_task")}
       WHERE updated_at >= $1 AND updated_at < $2`,
      [start, end],
    );
    const row = result.rows[0] ?? {};
    const total = Number(row.total ?? 0);
    const successful = Number(row.successful ?? 0);
    return { total, successful, success_rate: total === 0 ? null : successful / total };
  }

  async setEligibilityState(matchId: string, state: "clear" | "pending" | "applying", evidenceVersion?: number): Promise<boolean> {
    try {
      return await this.withTransaction(async (tx) => {
        const initial = await tx.query(
          `SELECT document->>'canonical_match_id' AS canonical FROM ${tx.collectionTable("matches")} WHERE document->>'match_id' = $1`,
          [matchId],
        );
        const canonical = initial.rows[0]?.canonical ? String(initial.rows[0].canonical) : matchId;
        const locked = await tx.query(
          `SELECT _id, document FROM ${tx.collectionTable("matches")}
           WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
           ORDER BY _id ASC FOR UPDATE`,
          [canonical],
        );
        if (locked.rows.length === 0) return false;
        const lockedDocs = locked.rows.map((row) => parseJson<Record<string, unknown>>(row.document, {}));
        if (!lockedDocs.some((doc) => doc.match_id === matchId)) {
          throw new Error("ELIGIBILITY_VERSION_CONFLICT");
        }
        if (state === "clear") {
          for (const doc of lockedDocs) {
            if (Number(doc.evidence_version ?? 0) !== evidenceVersion || doc.eligibility_state !== "applying") {
              throw new Error("ELIGIBILITY_VERSION_CONFLICT");
            }
          }
        }
        let updatedCount = 0;
        for (const row of locked.rows) {
          const doc = parseJson<Record<string, unknown>>(row.document, {});
          const currentVersion = Number(doc.evidence_version ?? 0);
          if (evidenceVersion !== undefined && currentVersion !== evidenceVersion) {
            throw new Error("ELIGIBILITY_VERSION_CONFLICT");
          }
          const applyingGuard = state === "clear" ? "AND document->>'eligibility_state' = 'applying'" : "";
          const result = await tx.query(
            `UPDATE ${tx.collectionTable("matches")}
             SET document = document || jsonb_build_object(
               'eligibility_state', $2::text,
               'evidence_version', COALESCE($3::int, (document->>'evidence_version')::int),
               'updated_at', now()
             )
             WHERE _id = $1
               AND COALESCE((document->>'evidence_version')::int, 0) = COALESCE($3::int, COALESCE((document->>'evidence_version')::int, 0))
               ${applyingGuard}`,
            [row._id, state, evidenceVersion ?? null],
          );
          if ((result.rowCount ?? 0) !== 1) throw new Error("ELIGIBILITY_VERSION_CONFLICT");
          updatedCount += 1;
        }
        if (updatedCount !== locked.rows.length) throw new Error("ELIGIBILITY_VERSION_CONFLICT");
        return true;
      });
    } catch (error) {
      if (error instanceof Error && error.message === "ELIGIBILITY_VERSION_CONFLICT") return false;
      throw error;
    }
  }

  async getCommand(commandId: string): Promise<OpsCommandRow | null> {
    const result = await this.query(
      `SELECT command_id, actor, payload_hash, action, reason, before, after, status, lease_owner, lease_until, claim_token, created_at, finished_at
       FROM ${this.table("ops_command")} WHERE command_id = $1`,
      [commandId],
    );
    return result.rows[0] === undefined ? null : this.mapCommand(result.rows[0]);
  }

  async listHistory(kind: string, limit: number, cursor?: string | null): Promise<Array<Record<string, unknown>>> {
    const parseCursor = (raw: string | null | undefined): { at: Date; id: string } | null => {
      if (raw === null || raw === undefined || raw.length === 0) return null;
      const separator = raw.indexOf("|");
      const atRaw = separator >= 0 ? raw.slice(0, separator) : raw;
      const id = separator >= 0 ? raw.slice(separator + 1) : "";
      const at = new Date(atRaw);
      if (!Number.isFinite(at.getTime())) return null;
      return { at, id };
    };
    const cursorValue = parseCursor(cursor);
    if (kind === "command") {
      const result = await this.query(
        `SELECT command_id, actor, action, reason, status, created_at, finished_at
         FROM ${this.table("ops_command")}
         ${cursorValue ? "WHERE (created_at, command_id::text) < ($2::timestamptz, $3::text)" : ""}
         ORDER BY created_at DESC, command_id::text DESC LIMIT $1`,
        cursorValue ? [limit, cursorValue.at, cursorValue.id] : [limit],
      );
      return result.rows.map((row) => ({
        id: String(row.command_id),
        actor: String(row.actor),
        action: String(row.action),
        reason: String(row.reason),
        status: String(row.status),
        created_at: asDate(row.created_at).toISOString(),
        finished_at: asDateOrNull(row.finished_at)?.toISOString() ?? null,
      }));
    }
    if (kind === "config") {
      const result = await this.query(
        `SELECT version, actor, reason, created_at, body FROM ${this.table("ops_config")}
         ${cursorValue ? "WHERE (created_at, version::text) < ($2::timestamptz, $3::text)" : ""}
         ORDER BY created_at DESC, version::text DESC LIMIT $1`,
        cursorValue ? [limit, cursorValue.at, cursorValue.id] : [limit],
      );
      return result.rows.map((row) => ({
        id: String(row.version),
        actor: String(row.actor),
        reason: String(row.reason),
        created_at: asDate(row.created_at).toISOString(),
        body: parseJson<Record<string, unknown>>(row.body, {}),
      }));
    }
    if (kind === "event") {
      const result = await this.query(
        `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
         FROM ${this.table("ops_event")}
         ${cursorValue ? "WHERE (opened_at, event_id::text) < ($2::timestamptz, $3::text)" : ""}
         ORDER BY opened_at DESC, event_id::text DESC LIMIT $1`,
        cursorValue ? [limit, cursorValue.at, cursorValue.id] : [limit],
      );
      return result.rows.map((row) => ({
        id: String(row.event_id),
        kind: String(row.kind),
        target: String(row.target),
        phase: String(row.phase),
        phase_seq: Number(row.phase_seq),
        severity: String(row.severity),
        opened_at: asDate(row.opened_at).toISOString(),
        resolved_at: asDateOrNull(row.resolved_at)?.toISOString() ?? null,
        summary: parseJson<Record<string, unknown>>(row.summary, {}),
      }));
    }
    if (kind === "delivery") {
      const result = await this.query(
        `SELECT event_id, phase_seq, channel, delivery_id, status, tries, next_at, created_at, accepted_at, redacted_error
         FROM ${this.table("ops_delivery")}
         ${cursorValue ? "WHERE (created_at, delivery_id::text) < ($2::timestamptz, $3::text)" : ""}
         ORDER BY created_at DESC, delivery_id::text DESC LIMIT $1`,
        cursorValue ? [limit, cursorValue.at, cursorValue.id] : [limit],
      );
      return result.rows.map((row) => ({
        id: String(row.delivery_id),
        event_id: String(row.event_id),
        phase_seq: Number(row.phase_seq),
        channel: String(row.channel),
        status: String(row.status),
        tries: Number(row.tries),
        created_at: asDate(row.created_at).toISOString(),
        next_at: asDate(row.next_at).toISOString(),
        accepted_at: asDateOrNull(row.accepted_at)?.toISOString() ?? null,
        error: row.redacted_error === null ? null : parseJson<Record<string, unknown>>(row.redacted_error, {}),
      }));
    }
    return [];
  }

  async setNodeState(
    node: CollectorNode,
    enabled: boolean,
    until: Date | null,
    actor: string,
    reason: string,
    now?: Date,
  ): Promise<void> {
    if (this.writesClosed) return;
    const tbl = this.table("ops_health");
    const lastError = JSON.stringify({ actor, reason });
    if (enabled) {
      await this.query(
        `INSERT INTO ${tbl}
           (node, scope, state, manual_state, manual_blocked_until, seq, observed_at,
            failure_count, healthy_since, consecutive_successes, blocked_until, trial_id, last_error)
         VALUES ($1, 'node', 'unknown', NULL, NULL, 1, COALESCE($2, now()), 0, NULL, 0, NULL, NULL, $3::jsonb)
         ON CONFLICT (node, scope) DO UPDATE SET
           state = 'unknown',
           manual_state = NULL,
           manual_blocked_until = NULL,
           blocked_until = NULL,
           seq = ${tbl}.seq + 1,
           observed_at = EXCLUDED.observed_at,
           failure_count = 0,
           healthy_since = NULL,
           consecutive_successes = 0,
           trial_id = NULL,
           last_error = EXCLUDED.last_error`,
        [node, now ?? null, lastError],
      );
      return;
    }
    await this.query(
      `INSERT INTO ${tbl}
         (node, scope, state, manual_state, manual_blocked_until, seq, observed_at,
          failure_count, healthy_since, consecutive_successes, blocked_until, trial_id,
          trial_lease_owner, trial_lease_until, slow_lease_owner, slow_lease_until, last_error)
       VALUES ($1, 'node', 'disabled', 'disabled', $2, 1, COALESCE($3, now()), 0, NULL, 0, $2, NULL, NULL, NULL, NULL, NULL, $4::jsonb)
       ON CONFLICT (node, scope) DO UPDATE SET
         state = 'disabled',
         manual_state = 'disabled',
         manual_blocked_until = EXCLUDED.manual_blocked_until,
         blocked_until = EXCLUDED.blocked_until,
         seq = ${tbl}.seq + 1,
         observed_at = EXCLUDED.observed_at,
         failure_count = 0,
         healthy_since = NULL,
         consecutive_successes = 0,
         trial_id = NULL,
         trial_lease_owner = NULL,
         trial_lease_until = NULL,
         slow_lease_owner = NULL,
         slow_lease_until = NULL,
         last_error = EXCLUDED.last_error`,
      [node, until, now ?? null, lastError],
    );
  }

  async setSourceState(
    node: CollectorNode,
    source: string,
    enabled: boolean,
    until: Date | null,
    actor: string,
    reason: string,
    now?: Date,
  ): Promise<void> {
    if (this.writesClosed) return;
    const tbl = this.table("ops_health");
    const state: NodeHealthState = enabled ? "unknown" : "disabled";
    const manualState = enabled ? null : "disabled";
    const effectiveUntil = enabled ? null : until;
    await this.query(
      `INSERT INTO ${tbl}
         (node, scope, state, manual_state, manual_blocked_until, seq, observed_at, failure_count, blocked_until, last_error)
       VALUES ($1, $2, $3, $4, $5, 1, COALESCE($6, now()), 0, $5, $7::jsonb)
       ON CONFLICT (node, scope) DO UPDATE SET
         state = EXCLUDED.state,
         manual_state = EXCLUDED.manual_state,
         manual_blocked_until = EXCLUDED.manual_blocked_until,
         seq = ${tbl}.seq + 1,
         observed_at = EXCLUDED.observed_at,
         failure_count = 0,
         blocked_until = EXCLUDED.blocked_until,
         last_error = EXCLUDED.last_error`,
      [node, `source:${source}`, state, manualState, effectiveUntil, now ?? null, JSON.stringify({ actor, reason })],
    );
  }

  async claimCValidation(provider: string, now: Date, staleBefore: Date, leaseMs = 60_000): Promise<string | null> {
    if (this.writesClosed) return null;
    const token = newUuid();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET c_validation_due = false,
           c_validation_claimed_at = $3,
           c_validation_token = $4,
           c_validation_lease_until = $5,
           observed_at = $3,
           seq = seq + 1
       WHERE node = 'C' AND scope = $1
         AND state NOT IN ('disabled', 'isolated', 'config_mismatch')
         AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $3))
         AND (blocked_until IS NULL OR blocked_until <= $3)
         AND (last_success IS NULL OR last_success <= $2)
         AND (
           (c_validation_due = true AND (c_validation_lease_until IS NULL OR c_validation_lease_until <= $3))
           OR (c_validation_token IS NOT NULL AND c_validation_lease_until IS NOT NULL AND c_validation_lease_until <= $3)
         )
       RETURNING c_validation_token`,
      [`source:${provider}`, staleBefore, now, token, leaseUntil],
    );
    const claimed = result.rows[0]?.c_validation_token;
    return claimed === undefined || claimed === null ? null : String(claimed);
  }

  async markCValidationSuccess(provider: string, now: Date, token?: string | null): Promise<boolean> {
    if (this.writesClosed) return false;
    if (!token) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET last_success = $2,
           c_validation_token = NULL,
           c_validation_lease_until = NULL,
           c_validation_due = false,
           observed_at = $2,
           seq = seq + 1
       WHERE node = 'C' AND scope = $1
         AND c_validation_token = $3
         AND c_validation_lease_until IS NOT NULL
         AND c_validation_lease_until > $2
       RETURNING node`,
      [`source:${provider}`, now, token],
    );
    return result.rows.length > 0;
  }

  async releaseCValidation(provider: string, token: string, now: Date): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET c_validation_due = true,
           c_validation_token = NULL,
           c_validation_lease_until = NULL,
           observed_at = $3,
           seq = seq + 1
       WHERE node = 'C' AND scope = $1
         AND c_validation_token = $2
       RETURNING node`,
      [`source:${provider}`, token, now],
    );
    return result.rows.length > 0;
  }

  async markCValidationDue(provider: string, now: Date): Promise<void> {
    if (this.writesClosed) return;
    const tbl = this.table("ops_health");
    await this.query(
      `INSERT INTO ${tbl}
         (node, scope, state, seq, observed_at, failure_count, healthy_since, blocked_until, trial_id, last_success, slow_mode, slow_trial_ok, c_validation_due)
       VALUES ('C', $1, 'healthy', 1, $2, 0, $2, NULL, NULL, NULL, false, false, true)
       ON CONFLICT (node, scope) DO UPDATE SET
         c_validation_due = true, observed_at = $2, seq = ${tbl}.seq + 1
       WHERE (${tbl}.last_success IS NULL OR ${tbl}.last_success <= $2::timestamptz - interval '24 hours')
         AND (${tbl}.manual_state IS DISTINCT FROM 'disabled' OR (${tbl}.manual_blocked_until IS NOT NULL AND ${tbl}.manual_blocked_until <= $2))
         AND ${tbl}.state <> 'disabled'
         AND (${tbl}.c_validation_lease_until IS NULL OR ${tbl}.c_validation_lease_until <= $2)`,
      [`source:${provider}`, now],
    );
  }

  async releaseExpiredSourceBlocks(now: Date): Promise<Array<{ node: CollectorNode; scope: string }>> {
    if (this.writesClosed) return [];
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET state = 'unknown',
           blocked_until = NULL,
           manual_state = NULL,
           manual_blocked_until = NULL,
           seq = seq + 1,
           observed_at = $1,
           last_error = NULL
       WHERE scope LIKE 'source:%'
         AND (
           (state = 'disabled' AND blocked_until IS NOT NULL AND blocked_until <= $1)
           OR (manual_state = 'disabled' AND manual_blocked_until IS NOT NULL AND manual_blocked_until <= $1)
         )
       RETURNING node, scope`,
      [now],
    );
    return result.rows.map((row) => ({ node: row.node === "C" ? "C" : "B", scope: String(row.scope) }));
  }

  async releaseExpiredNodeBlocks(now: Date): Promise<Array<{ node: CollectorNode }>> {
    if (this.writesClosed) return [];
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET state = 'unknown',
           blocked_until = NULL,
           manual_state = NULL,
           manual_blocked_until = NULL,
           seq = seq + 1,
           observed_at = $1,
           last_error = NULL
       WHERE scope = 'node'
         AND (
           (state = 'disabled' AND blocked_until IS NOT NULL AND blocked_until <= $1)
           OR (manual_state = 'disabled' AND manual_blocked_until IS NOT NULL AND manual_blocked_until <= $1)
         )
       RETURNING node`,
      [now],
    );
    return result.rows.map((row) => ({ node: row.node === "C" ? "C" : "B" }));
  }

  async acquireSlowLease(node: CollectorNode, owner: string, until: Date, now: Date): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET slow_lease_owner = $2, slow_lease_until = $3, seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND slow_mode = true
         AND state <> 'disabled'
         AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $4))
         AND (slow_lease_owner IS NULL OR slow_lease_until IS NULL OR slow_lease_until <= $4)
       RETURNING node`,
      [node, owner, until, now],
    );
    return result.rows.length > 0;
  }

  async releaseSlowLease(node: CollectorNode, owner: string): Promise<void> {
    if (this.writesClosed) return;
    await this.query(
      `UPDATE ${this.table("ops_health")}
       SET slow_lease_owner = NULL, slow_lease_until = NULL, seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND slow_lease_owner = $2`,
      [node, owner],
    );
  }

  async acquireTrialLease(node: CollectorNode, trialId: string, owner: string, until: Date, now: Date): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET trial_lease_owner = $3, trial_lease_until = $4, seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND trial_id = $2
         AND state <> 'disabled' AND state = 'isolated'
         AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $5))
         AND (
           trial_lease_until IS NULL
           OR trial_lease_until <= $5
           OR (trial_lease_owner = $3 AND trial_lease_until > $5 AND trial_lease_until <= $5::timestamptz + interval '15 seconds')
         )
       RETURNING node`,
      [node, trialId, owner, until, now],
    );
    return result.rows.length > 0;
  }

  async settleTrial(
    node: CollectorNode,
    trialId: string,
    owner: string,
    ok: boolean,
    emergency: boolean,
    now: Date,
  ): Promise<boolean> {
    if (this.writesClosed) return false;
    return this.withTransaction(async (tx) => {
      const result = ok
        ? await tx.query(
            `UPDATE ${tx.table("ops_health")}
             SET state = 'healthy', trial_id = NULL, blocked_until = NULL,
                 trial_lease_owner = NULL, trial_lease_until = NULL,
                 failure_count = 0, consecutive_successes = GREATEST(consecutive_successes, 1),
                 healthy_since = COALESCE(healthy_since, $4), last_success = $4, observed_at = $4, seq = seq + 1
             WHERE node = $1 AND scope = 'node' AND trial_id = $2
               AND trial_lease_owner = $3
               AND trial_lease_until > $4
               AND state = 'isolated' AND state <> 'disabled'
               AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $4))
             RETURNING node`,
            [node, trialId, owner, now],
          )
        : await tx.query(
            `UPDATE ${tx.table("ops_health")}
             SET trial_id = NULL, consecutive_successes = 0, healthy_since = NULL,
                 trial_lease_owner = NULL, trial_lease_until = NULL,
                 blocked_until = CASE WHEN $4::boolean THEN $6::timestamptz ELSE blocked_until END,
                 observed_at = $5, seq = seq + 1
             WHERE node = $1 AND scope = 'node' AND trial_id = $2
               AND trial_lease_owner = $3
               AND trial_lease_until > $5
               AND state = 'isolated' AND state <> 'disabled'
               AND (manual_state IS DISTINCT FROM 'disabled' OR (manual_blocked_until IS NOT NULL AND manual_blocked_until <= $5))
             RETURNING node`,
            [node, trialId, owner, emergency, now, new Date(now.getTime() + 60_000)],
          );
      if (result.rows.length === 0) return false;
      if (ok) {
        await tx.resolveEvent("node_isolated", node, {
          node,
          reason: "recovery_trial_succeeded",
          trial_id: trialId,
          at: now.toISOString(),
        }, now);
      }
      return true;
    });
  }

  /** 未派发或缓存命中：只释放试用槽位，不改健康状态、计数与隔离期限。 */
  async releaseTrial(node: CollectorNode, trialId: string, owner: string, now: Date): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("ops_health")}
       SET trial_id = NULL, trial_lease_owner = NULL, trial_lease_until = NULL, seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND trial_id = $2
         AND trial_lease_owner = $3 AND trial_lease_until > $4
       RETURNING node`,
      [node, trialId, owner, now],
    );
    return result.rows.length > 0;
  }

  async markSlowTaskVerified(node: CollectorNode, owner: string, now: Date): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_health")}
       SET slow_task_verified = true, observed_at = $3, seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND slow_mode = true AND slow_lease_owner = $2`,
      [node, owner, now],
    );
  }

  async clearSlowProgress(node: CollectorNode, owner: string, now: Date): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_health")}
       SET slow_success_count = 0, slow_task_verified = false, observed_at = $3, seq = seq + 1
       WHERE node = $1 AND scope = 'node' AND slow_lease_owner = $2`,
      [node, owner, now],
    );
  }

  private async lockAndVerifyCommandInTx(
    tx: OpsStore,
    commandId: string,
    leaseOwner: string,
    claimToken: string,
  ): Promise<{ ok: false } | { ok: true; dbNow: Date; row: OpsCommandRow }> {
    if (!leaseOwner || !claimToken) return { ok: false };
    const result = await tx.query(
      `SELECT command_id, actor, payload_hash, action, reason, before, after, status, lease_owner, lease_until, claim_token, created_at, finished_at, now() AS db_now
       FROM ${tx.table("ops_command")}
       WHERE command_id = $1
       FOR UPDATE`,
      [commandId],
    );
    const row = result.rows[0];
    if (row === undefined) return { ok: false };
    const dbNow = asDate(row.db_now);
    const status = String(row.status);
    const rowOwner = row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner);
    const rowToken = row.claim_token === null || row.claim_token === undefined ? null : String(row.claim_token);
    const leaseUntil = asDateOrNull(row.lease_until);
    if (
      (status !== "pending" && status !== "running")
      || rowOwner !== leaseOwner
      || rowToken !== claimToken
      || leaseUntil === null
      || leaseUntil.getTime() <= dbNow.getTime()
    ) {
      return { ok: false };
    }
    return { ok: true, dbNow, row: tx.mapCommand(row) };
  }

  private async finishCommandInTx(
    tx: OpsStore,
    commandId: string,
    leaseOwner: string,
    claimToken: string,
    status: "succeeded" | "failed" | "rolled_back",
    after: Record<string, unknown>,
    finishedAt: Date,
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE ${tx.table("ops_command")}
       SET status = $2, finished_at = $3, after = COALESCE($4::jsonb, after), lease_owner = NULL, lease_until = NULL, claim_token = NULL
       WHERE command_id = $1
         AND status IN ('pending','running')
         AND lease_owner = $5
         AND claim_token = $6`,
      [commandId, status, finishedAt, JSON.stringify(after), leaseOwner, claimToken],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private isRowAvailableAt(row: Record<string, unknown> | undefined, dbNow: Date): boolean {
    if (row === undefined) return false;
    if (String(row.state) !== "healthy") return false;
    if (row.manual_state === "disabled") {
      const manualUntil = asDateOrNull(row.manual_blocked_until);
      if (manualUntil === null || dbNow.getTime() < manualUntil.getTime()) return false;
    }
    const blockedUntil = asDateOrNull(row.blocked_until);
    if (blockedUntil !== null && dbNow.getTime() < blockedUntil.getTime()) return false;
    return true;
  }

  async executeSetNodeCommandAtomic(input: {
    commandId: string;
    leaseOwner: string;
    claimToken: string;
    actor: string;
    reason: string;
    target: CollectorNode;
    enabled: boolean;
    until: Date | null;
  }): Promise<AtomicCommandResult> {
    if (this.writesClosed) return { committed: false, leaseLost: true };
    return this.withTransaction(async (tx) => {
      const locked = await tx.lockAndVerifyCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken);
      if (!locked.ok) return { committed: false, leaseLost: true };
      const dbNow = locked.dbNow;
      const routeRes = await tx.query(
        `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state
         FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`,
      );
      const routeRow = routeRes.rows[0];
      const healthRes = await tx.query(
        `SELECT node, scope, state, manual_state, manual_blocked_until, blocked_until
         FROM ${tx.table("ops_health")}
         WHERE scope = 'node' AND node IN ('B', 'C')
         ORDER BY node ASC, scope ASC
         FOR UPDATE`,
      );
      const other: CollectorNode = input.target === "B" ? "C" : "B";
      if (!input.enabled) {
        if (input.until === null || !Number.isFinite(input.until.getTime()) || input.until.getTime() <= dbNow.getTime()) {
          const after = { code: "DISABLE_UNTIL_EXPIRED", http_status: 400, message: "停用截止时间已过期", error: "DISABLE_UNTIL_EXPIRED" };
          await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
          return { committed: true, status: "failed", errorCode: "DISABLE_UNTIL_EXPIRED", httpStatus: 400, after };
        }
        const otherRow = healthRes.rows.find((r) => String(r.node) === other);
        if (!tx.isRowAvailableAt(otherRow, dbNow)) {
          const after = { code: "LAST_NODE_UNAVAILABLE", http_status: 409, message: "最后一个可用节点禁止手工停用", error: "LAST_NODE_UNAVAILABLE" };
          await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
          return { committed: true, status: "failed", errorCode: "LAST_NODE_UNAVAILABLE", httpStatus: 409, after };
        }
      }
      if (routeRow !== undefined) {
        const drillState = routeRow.drill_state === null || routeRow.drill_state === undefined
          ? null
          : parseJson<DrillState | null>(routeRow.drill_state, null);
        const drillActive = drillState !== null && new Date(drillState.until).getTime() > dbNow.getTime();
        const routeNeedsUpdate = drillActive || (!input.enabled && String(routeRow.active_node) === input.target);
        if (routeNeedsUpdate) {
          if (routeRow.lease_owner !== null && String(routeRow.lease_owner) !== input.leaseOwner
            && (routeRow.lease_until === null || asDate(routeRow.lease_until).getTime() > dbNow.getTime())) {
            const after = { code: "ROUTE_LEASE_LOST", http_status: 409, message: "路由租约由其他实例持有", error: "ROUTE_LEASE_LOST" };
            await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
            return { committed: true, status: "failed", errorCode: "ROUTE_LEASE_LOST", httpStatus: 409, after };
          }
          const nextEpoch = Number(routeRow.epoch) + 1;
          const nextActive = !input.enabled && String(routeRow.active_node) === input.target ? other : (routeRow.active_node === "C" ? "C" : "B");
          await tx.query(
            `UPDATE ${tx.table("ops_route")}
             SET active_node = $1, epoch = $2, drill_state = NULL, switched_at = $3
             WHERE singleton = 1`,
            [nextActive, nextEpoch, dbNow],
          );
          if (drillActive && drillState !== null) {
            await tx.query(
              `UPDATE ${tx.table("ops_command")}
               SET status = 'succeeded', finished_at = $2,
                   after = COALESCE(after, '{}'::jsonb) || $3::jsonb,
                   lease_owner = NULL, lease_until = NULL, claim_token = NULL
               WHERE command_id = $1 AND status IN ('pending','running')`,
              [drillState.command_id, dbNow, JSON.stringify({ reason: "preempted_by_manual_route", epoch: nextEpoch, by: input.commandId, actor: input.actor })],
            );
          }
        }
      }
      await tx.setNodeState(input.target, input.enabled, input.until, input.actor, input.reason, dbNow);
      const after = { target: input.target, enabled: input.enabled };
      await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "succeeded", after, dbNow);
      return { committed: true, status: "succeeded", after };
    });
  }

  async executeSetSourceCommandAtomic(input: {
    commandId: string;
    leaseOwner: string;
    claimToken: string;
    actor: string;
    reason: string;
    source: string;
    enabled: boolean;
    until: Date | null;
  }): Promise<AtomicCommandResult> {
    if (this.writesClosed) return { committed: false, leaseLost: true };
    return this.withTransaction(async (tx) => {
      const locked = await tx.lockAndVerifyCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken);
      if (!locked.ok) return { committed: false, leaseLost: true };
      const dbNow = locked.dbNow;
      await tx.query(
        `SELECT node, scope FROM ${tx.table("ops_health")}
         WHERE scope = $1 AND node IN ('B', 'C')
         ORDER BY node ASC, scope ASC
         FOR UPDATE`,
        [`source:${input.source}`],
      );
      if (!input.enabled && (input.until === null || !Number.isFinite(input.until.getTime()) || input.until.getTime() <= dbNow.getTime())) {
        const after = { code: "DISABLE_UNTIL_EXPIRED", http_status: 400, message: "停用截止时间已过期", error: "DISABLE_UNTIL_EXPIRED" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "DISABLE_UNTIL_EXPIRED", httpStatus: 400, after };
      }
      for (const node of ["B", "C"] as const) {
        await tx.setSourceState(node, input.source, input.enabled, input.until, input.actor, input.reason, dbNow);
      }
      const after = { target: input.source, enabled: input.enabled };
      await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "succeeded", after, dbNow);
      return { committed: true, status: "succeeded", after };
    });
  }

  async executePatchConfigCommandAtomic(input: {
    commandId: string;
    leaseOwner: string;
    claimToken: string;
    actor: string;
    reason: string;
    expectedVersion: number | null;
    patch: Record<string, unknown>;
  }): Promise<AtomicCommandResult> {
    if (this.writesClosed) return { committed: false, leaseLost: true };
    return this.withTransaction(async (tx) => {
      const locked = await tx.lockAndVerifyCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken);
      if (!locked.ok) return { committed: false, leaseLost: true };
      const dbNow = locked.dbNow;
      await tx.query(`SELECT singleton FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`);
      const latestRes = await tx.query(
        `SELECT version, body FROM ${tx.table("ops_config")} ORDER BY version DESC LIMIT 1 FOR UPDATE`,
      );
      const latestRow = latestRes.rows[0];
      const currentVersion = latestRow === undefined ? 0 : Number(latestRow.version);
      if (input.expectedVersion !== null && input.expectedVersion !== currentVersion) {
        const after = {
          code: "CONFIG_VERSION_CONFLICT",
          http_status: 409,
          message: "当前配置版本不符",
          error: "CONFIG_VERSION_CONFLICT",
          expected_version: input.expectedVersion,
          actual_version: currentVersion,
        };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "CONFIG_VERSION_CONFLICT", httpStatus: 409, after };
      }
      const currentBody = latestRow === undefined
        ? { ...OPS_CONFIG_DEFAULTS }
        : (() => {
            const parsed = validateOpsConfigPatch(parseJson<Record<string, unknown>>(latestRow.body, {}), { ...OPS_CONFIG_DEFAULTS });
            return parsed.ok ? parsed.value : { ...OPS_CONFIG_DEFAULTS };
          })();
      const validated = validateOpsConfigPatch(input.patch, currentBody);
      if (!validated.ok) {
        const after = {
          code: "VALIDATION_ERROR",
          http_status: 400,
          message: validated.errors.join("; "),
          errors: validated.errors,
          error: "VALIDATION_ERROR",
        };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "VALIDATION_ERROR", httpStatus: 400, after };
      }
      const nextVersion = currentVersion + 1;
      await tx.query(
        `INSERT INTO ${tx.table("ops_config")} (version, body, actor, reason, created_at)
         VALUES ($1, $2::jsonb, $3, $4, $5)`,
        [nextVersion, JSON.stringify(validated.value), input.actor, input.reason, dbNow],
      );
      const after = { version: nextVersion };
      await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "succeeded", after, dbNow);
      return { committed: true, status: "succeeded", configVersion: nextVersion, after };
    });
  }

  async executeRollbackConfigCommandAtomic(input: {
    commandId: string;
    leaseOwner: string;
    claimToken: string;
    actor: string;
    reason: string;
    expectedVersion: number | null;
    targetVersion: number;
  }): Promise<AtomicCommandResult> {
    if (this.writesClosed) return { committed: false, leaseLost: true };
    return this.withTransaction(async (tx) => {
      const locked = await tx.lockAndVerifyCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken);
      if (!locked.ok) return { committed: false, leaseLost: true };
      const dbNow = locked.dbNow;
      await tx.query(`SELECT singleton FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`);
      const latestRes = await tx.query(
        `SELECT version FROM ${tx.table("ops_config")} ORDER BY version DESC LIMIT 1 FOR UPDATE`,
      );
      const currentVersion = latestRes.rows[0] === undefined ? 0 : Number(latestRes.rows[0].version);
      if (input.expectedVersion !== null && input.expectedVersion !== currentVersion) {
        const after = {
          code: "CONFIG_VERSION_CONFLICT",
          http_status: 409,
          message: "当前配置版本不符",
          error: "CONFIG_VERSION_CONFLICT",
          expected_version: input.expectedVersion,
          actual_version: currentVersion,
        };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "CONFIG_VERSION_CONFLICT", httpStatus: 409, after };
      }
      const targetRes = await tx.query(
        `SELECT version, body FROM ${tx.table("ops_config")} WHERE version = $1 FOR UPDATE`,
        [input.targetVersion],
      );
      if (targetRes.rows[0] === undefined) {
        const after = { code: "VERSION_NOT_FOUND", http_status: 404, message: "指定配置版本不存在", error: "VERSION_NOT_FOUND" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "VERSION_NOT_FOUND", httpStatus: 404, after };
      }
      const targetBody = parseJson<OpsConfig>(targetRes.rows[0].body, { ...OPS_CONFIG_DEFAULTS });
      const validated = validateOpsConfigPatch(targetBody);
      if (!validated.ok) {
        const after = { code: "VALIDATION_ERROR", http_status: 400, message: validated.errors.join("; "), errors: validated.errors, error: "VALIDATION_ERROR" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "VALIDATION_ERROR", httpStatus: 400, after };
      }
      const nextVersion = currentVersion + 1;
      await tx.query(
        `INSERT INTO ${tx.table("ops_config")} (version, body, actor, reason, created_at)
         VALUES ($1, $2::jsonb, $3, $4, $5)`,
        [nextVersion, JSON.stringify(validated.value), input.actor, input.reason, dbNow],
      );
      const after = { version: nextVersion, rolled_back_to: input.targetVersion };
      await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "succeeded", after, dbNow);
      return { committed: true, status: "succeeded", configVersion: nextVersion, after };
    });
  }

  async executeSetModeCommandAtomic(input: {
    commandId: string;
    leaseOwner: string;
    claimToken: string;
    actor: string;
    reason: string;
    mode: RouteMode;
  }): Promise<AtomicCommandResult> {
    if (this.writesClosed) return { committed: false, leaseLost: true };
    return this.withTransaction(async (tx) => {
      const locked = await tx.lockAndVerifyCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken);
      if (!locked.ok) return { committed: false, leaseLost: true };
      const dbNow = locked.dbNow;
      const current = await tx.query(
        `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state
         FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`,
      );
      const row = current.rows[0];
      if (row === undefined) {
        const after = { code: "ROUTE_NOT_FOUND", http_status: 404, message: "路由行不存在", error: "ROUTE_NOT_FOUND" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "ROUTE_NOT_FOUND", httpStatus: 404, after };
      }
      const otherHoldingLease = row.lease_owner !== null
        && String(row.lease_owner) !== input.leaseOwner
        && (row.lease_until === null || asDate(row.lease_until).getTime() > dbNow.getTime());
      if (otherHoldingLease) {
        const after = { code: "ROUTE_LEASE_LOST", http_status: 409, epoch: Number(row.epoch), message: "路由租约由其他实例持有", error: "ROUTE_LEASE_LOST" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "ROUTE_LEASE_LOST", httpStatus: 409, after };
      }
      const drillState = row.drill_state === null || row.drill_state === undefined
        ? null
        : parseJson<DrillState | null>(row.drill_state, null);
      const preemptDrill = drillState !== null && new Date(drillState.until).getTime() > dbNow.getTime();
      const nextEpoch = Number(row.epoch) + 1;
      await tx.query(
        `UPDATE ${tx.table("ops_route")}
         SET mode = $1, epoch = $2, drill_state = NULL, switched_at = $3
         WHERE singleton = 1`,
        [input.mode, nextEpoch, dbNow],
      );
      if (preemptDrill && drillState !== null) {
        await tx.query(
          `UPDATE ${tx.table("ops_command")}
           SET status = 'succeeded', finished_at = $2,
               after = COALESCE(after, '{}'::jsonb) || $3::jsonb,
               lease_owner = NULL, lease_until = NULL, claim_token = NULL
           WHERE command_id = $1 AND status IN ('pending','running')`,
          [drillState.command_id, dbNow, JSON.stringify({ reason: "preempted_by_manual_route", epoch: nextEpoch, by: input.commandId, actor: input.actor })],
        );
      }
      const route = await tx.getRoute();
      const after = { epoch: route.epoch, mode: input.mode };
      await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "succeeded", after, dbNow);
      return { committed: true, status: "succeeded", route, after };
    });
  }

  async executeStartDrillCommandAtomic(input: {
    commandId: string;
    leaseOwner: string;
    claimToken: string;
    actor: string;
    expectedEpoch: number;
  }): Promise<AtomicCommandResult> {
    if (this.writesClosed) return { committed: false, leaseLost: true };
    return this.withTransaction(async (tx) => {
      const locked = await tx.lockAndVerifyCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken);
      if (!locked.ok) return { committed: false, leaseLost: true };
      const dbNow = locked.dbNow;
      const current = await tx.query(
        `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state
         FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`,
      );
      const row = current.rows[0];
      if (row === undefined) {
        const after = { code: "ROUTE_NOT_FOUND", http_status: 404, error: "ROUTE_NOT_FOUND" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "ROUTE_NOT_FOUND", httpStatus: 404, after };
      }
      const otherHoldingLease = row.lease_owner !== null
        && String(row.lease_owner) !== input.leaseOwner
        && (row.lease_until === null || asDate(row.lease_until).getTime() > dbNow.getTime());
      if (otherHoldingLease) {
        return { committed: false, routeLeaseLost: true, errorCode: "ROUTE_LEASE_LOST" };
      }
      const health = await tx.query(
        `SELECT node, state, manual_state, manual_blocked_until, blocked_until
         FROM ${tx.table("ops_health")}
         WHERE scope = 'node' AND node IN ('B','C')
         ORDER BY node ASC, scope ASC
         FOR UPDATE`,
      );
      const existingDrill = row.drill_state === null || row.drill_state === undefined
        ? null
        : parseJson<DrillState | null>(row.drill_state, null);
      if (existingDrill !== null && dbNow.getTime() < new Date(existingDrill.until).getTime()) {
        if (existingDrill.command_id === input.commandId) {
          const untilExtend = new Date(new Date(existingDrill.until).getTime() + 60_000);
          await tx.query(
            `UPDATE ${tx.table("ops_command")} SET lease_until = $2 WHERE command_id = $1 AND lease_owner = $3 AND claim_token = $4`,
            [input.commandId, untilExtend, input.leaseOwner, input.claimToken],
          );
          return { committed: true, status: "succeeded", route: await tx.getRoute() };
        }
        const after = { code: "DRILL_ALREADY_ACTIVE", http_status: 409, error: "DRILL_ALREADY_ACTIVE" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "DRILL_ALREADY_ACTIVE", httpStatus: 409, after };
      }
      if (Number(row.epoch) !== input.expectedEpoch) {
        const after = { code: "ROUTE_EPOCH_CONFLICT", http_status: 409, error: "ROUTE_EPOCH_CONFLICT" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "ROUTE_EPOCH_CONFLICT", httpStatus: 409, after };
      }
      if (row.active_node !== "B" || !tx.isRowAvailableAt(health.rows.find((item) => String(item.node) === "B"), dbNow)
        || !tx.isRowAvailableAt(health.rows.find((item) => String(item.node) === "C"), dbNow)) {
        const after = { code: "DRILL_PRECONDITION_FAILED", http_status: 409, error: "DRILL_PRECONDITION_FAILED" };
        await tx.finishCommandInTx(tx, input.commandId, input.leaseOwner, input.claimToken, "failed", after, dbNow);
        return { committed: true, status: "failed", errorCode: "DRILL_PRECONDITION_FAILED", httpStatus: 409, after };
      }
      const drillEpoch = Number(row.epoch) + 1;
      const drillUntil = new Date(dbNow.getTime() + 10 * 60_000);
      const drill = {
        command_id: input.commandId,
        actor: input.actor,
        prev_mode: row.mode === "prefer_b" || row.mode === "prefer_c" ? row.mode : "auto",
        prev_node: "B" as const,
        prev_epoch: Number(row.epoch),
        drill_epoch: drillEpoch,
        started_at: dbNow.toISOString(),
        until: drillUntil.toISOString(),
      };
      await tx.query(
        `UPDATE ${tx.table("ops_route")}
         SET active_node = 'C', drill_state = $1::jsonb, epoch = $2, switched_at = $3
         WHERE singleton = 1`,
        [JSON.stringify(drill), drillEpoch, dbNow],
      );
      await tx.query(
        `UPDATE ${tx.table("ops_command")}
         SET lease_until = $2
         WHERE command_id = $1 AND lease_owner = $3 AND claim_token = $4 AND status = 'running'`,
        [input.commandId, new Date(drillUntil.getTime() + 60_000), input.leaseOwner, input.claimToken],
      );
      return { committed: true, status: "succeeded", route: await tx.getRoute() };
    });
  }

  async applyManualRouteChange(input: {
    commandId: string | null;
    actor: string;
    reason: string;
    mode?: RouteMode;
    activeNode?: CollectorNode;
    leaseOwner: string;
    now: Date;
  }): Promise<RouteState | null> {
    return this.withTransaction(async (tx) => {
      const current = await tx.query(
        `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state
         FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`,
      );
      const row = current.rows[0];
      if (row === undefined) return null;
      if (row.lease_owner !== null && row.lease_owner !== input.leaseOwner) return null;
      if (row.lease_until !== null && asDate(row.lease_until).getTime() <= input.now.getTime()) return null;
      const drillState = row.drill_state === null || row.drill_state === undefined
        ? null
        : parseJson<DrillState | null>(row.drill_state, null);
      const preemptDrill = drillState !== null
        && new Date(drillState.until).getTime() > input.now.getTime();
      const nextEpoch = Number(row.epoch) + 1;
      const nextActive = input.activeNode ?? (row.active_node === "C" ? "C" : "B");
      const nextMode = input.mode ?? (row.mode === "prefer_b" || row.mode === "prefer_c" ? row.mode : "auto");
      await tx.query(
        `UPDATE ${tx.table("ops_route")}
         SET active_node = $1, mode = $2, epoch = $3, drill_state = NULL, switched_at = $4
         WHERE singleton = 1`,
        [nextActive, nextMode, nextEpoch, input.now],
      );
      if (preemptDrill && drillState !== null) {
        await tx.query(
          `UPDATE ${tx.table("ops_command")}
           SET status = 'succeeded', finished_at = $2,
               after = COALESCE(after, '{}'::jsonb) || $3::jsonb,
               lease_owner = NULL, lease_until = NULL, claim_token = NULL
           WHERE command_id = $1 AND status IN ('pending','running')`,
          [drillState.command_id, input.now, JSON.stringify({ reason: "preempted_by_manual_route", epoch: nextEpoch, by: input.commandId, actor: input.actor })],
        );
      }
      const updated = await tx.getRoute();
      return updated;
    });
  }

  async startDrillAtomic(input: {
    commandId: string;
    actor: string;
    expectedEpoch: number;
    leaseOwner: string;
    now: Date;
  }): Promise<{ ok: true; route: RouteState } | { ok: false; error: string }> {
    return this.withTransaction(async (tx) => {
      const current = await tx.query(
        `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state
         FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`,
      );
      const row = current.rows[0];
      if (row === undefined) return { ok: false as const, error: "ROUTE_NOT_FOUND" };
      if (row.lease_owner !== null && row.lease_owner !== input.leaseOwner) return { ok: false as const, error: "ROUTE_LEASE_LOST" };
      if (row.lease_until !== null && asDate(row.lease_until).getTime() <= input.now.getTime()) return { ok: false as const, error: "ROUTE_LEASE_LOST" };
      const existingDrill = row.drill_state === null || row.drill_state === undefined
        ? null
        : parseJson<DrillState | null>(row.drill_state, null);
      if (existingDrill !== null && input.now.getTime() < new Date(existingDrill.until).getTime()) {
        if (existingDrill.command_id === input.commandId) {
          return { ok: true as const, route: await tx.getRoute() };
        }
        return { ok: false as const, error: "DRILL_ALREADY_ACTIVE" };
      }
      if (Number(row.epoch) !== input.expectedEpoch) return { ok: false as const, error: "ROUTE_EPOCH_CONFLICT" };
      if (row.active_node !== "B") return { ok: false as const, error: "DRILL_PRECONDITION_FAILED" };
      const health = await tx.query(
        `SELECT node, state, manual_state, manual_blocked_until, blocked_until FROM ${tx.table("ops_health")}
         WHERE scope = 'node' AND node IN ('B','C') ORDER BY node ASC, scope ASC FOR UPDATE`,
      );
      for (const node of ["B", "C"]) {
        const h = health.rows.find((item) => String(item.node) === node);
        if (!tx.isRowAvailableAt(h, input.now)) {
          return { ok: false as const, error: "DRILL_PRECONDITION_FAILED" };
        }
      }
      const drillEpoch = Number(row.epoch) + 1;
      const drill = {
        command_id: input.commandId,
        actor: input.actor,
        prev_mode: row.mode === "prefer_b" || row.mode === "prefer_c" ? row.mode : "auto",
        prev_node: "B" as const,
        prev_epoch: Number(row.epoch),
        drill_epoch: drillEpoch,
        started_at: input.now.toISOString(),
        until: new Date(input.now.getTime() + 10 * 60_000).toISOString(),
      };
      await tx.query(
        `UPDATE ${tx.table("ops_route")}
         SET active_node = 'C', drill_state = $1::jsonb, epoch = $2, switched_at = $3
         WHERE singleton = 1`,
        [JSON.stringify(drill), drillEpoch, input.now],
      );
      return { ok: true as const, route: await tx.getRoute() };
    });
  }

  async finishDrillAtomic(input: {
    commandId: string;
    restoreActiveNode: CollectorNode;
    restoreMode: RouteMode;
    leaseOwner: string;
    now: Date;
    reason?: string;
  }): Promise<{ updated: RouteState | null; stale: boolean; leaseLost: boolean; drillCommandId: string | null }> {
    return this.withTransaction(async (tx) => {
      await tx.query(
        `SELECT command_id FROM ${tx.table("ops_command")} WHERE command_id = $1 FOR UPDATE`,
        [input.commandId],
      );
      const current = await tx.query(
        `SELECT config_version, epoch, active_node, mode, switched_at, lease_owner, lease_until, drill_state, now() AS db_now
         FROM ${tx.table("ops_route")} WHERE singleton = 1 FOR UPDATE`,
      );
      const row = current.rows[0];
      if (row === undefined) return { updated: null, stale: false, leaseLost: false, drillCommandId: null };
      if (row.lease_owner !== null && row.lease_owner !== input.leaseOwner) {
        return { updated: null, stale: false, leaseLost: true, drillCommandId: input.commandId };
      }
      if (row.lease_until !== null && asDate(row.lease_until).getTime() <= input.now.getTime()) {
        return { updated: null, stale: false, leaseLost: true, drillCommandId: input.commandId };
      }
      const drillState = row.drill_state === null || row.drill_state === undefined
        ? null
        : parseJson<DrillState | null>(row.drill_state, null);
      if (drillState === null) {
        await tx.query(
          `UPDATE ${tx.table("ops_command")}
           SET status = 'succeeded', finished_at = $2, after = $3::jsonb, lease_owner = NULL, lease_until = NULL, claim_token = NULL
           WHERE command_id = $1 AND status IN ('pending','running')`,
          [input.commandId, input.now, JSON.stringify({ reason: "preempted_or_stale" })],
        );
        return { updated: null, stale: true, leaseLost: false, drillCommandId: null };
      }
      if (drillState.command_id !== input.commandId || Number(row.epoch) !== drillState.drill_epoch) {
        await tx.query(
          `UPDATE ${tx.table("ops_command")}
           SET status = 'succeeded', finished_at = $2, after = $3::jsonb, lease_owner = NULL, lease_until = NULL, claim_token = NULL
           WHERE command_id = $1 AND status IN ('pending','running')`,
          [input.commandId, input.now, JSON.stringify({ reason: "preempted_or_stale" })],
        );
        return { updated: null, stale: true, leaseLost: false, drillCommandId: drillState.command_id };
      }
      const healthRows = await tx.query(
        `SELECT node, state, manual_state, manual_blocked_until, blocked_until
         FROM ${tx.table("ops_health")}
         WHERE scope = 'node' AND node IN ('B', 'C')
         ORDER BY node ASC, scope ASC
         FOR UPDATE`,
      );
      const prevRow = healthRows.rows.find((item) => String(item.node) === drillState.prev_node);
      const canRestore = healthRows.rows.length === 0 ? true : tx.isRowAvailableAt(prevRow, input.now);
      const restoreNode = canRestore ? drillState.prev_node : (row.active_node === "C" ? "C" : "B");
      const restoreMode = canRestore ? drillState.prev_mode : (row.mode === "prefer_b" || row.mode === "prefer_c" ? row.mode : "auto");
      const nextEpoch = Number(row.epoch) + 1;
      await tx.query(
        `UPDATE ${tx.table("ops_route")}
         SET active_node = $1, mode = $2, drill_state = NULL, epoch = $3, switched_at = $4
         WHERE singleton = 1`,
        [restoreNode, restoreMode, nextEpoch, input.now],
      );
      await tx.query(
        `UPDATE ${tx.table("ops_command")}
         SET status = $2, finished_at = $3, after = $4::jsonb, lease_owner = NULL, lease_until = NULL, claim_token = NULL
         WHERE command_id = $1 AND status IN ('pending','running')`,
        [
          drillState.command_id,
          canRestore ? "succeeded" : "failed",
          input.now,
          JSON.stringify(
            canRestore
              ? { reason: input.reason ?? "drill_finished", epoch: nextEpoch }
              : { code: "DRILL_RESTORE_UNAVAILABLE", http_status: 409, reason: "previous_node_unavailable", epoch: nextEpoch },
          ),
        ],
      );
      return { updated: await tx.getRoute(), stale: false, leaseLost: false, drillCommandId: drillState.command_id };
    });
  }

  async listEvents(limit = 50): Promise<OpsEventRow[]> {
    const result = await this.query(
      `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
       FROM ${this.table("ops_event")} ORDER BY opened_at DESC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => this.mapEvent(row));
  }

  async listDeliveries(limit = 50): Promise<OpsDeliveryRow[]> {
    const result = await this.query(
      `SELECT event_id, phase_seq, channel, delivery_id, destination_ref, status, lease_owner, lease_until, lease_token, next_at, tries, accepted_at, redacted_error
       FROM ${this.table("ops_delivery")} ORDER BY next_at DESC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => this.mapDelivery(row));
  }

  async findDueRiskMatches(now: Date): Promise<Array<{ match_id: string; canonical_match_id: string; prediction_deadline_at: Date | null; match_status: string }>> {
    const result = await this.query(
      `SELECT document->>'match_id' AS match_id,
              COALESCE(document->>'canonical_match_id', document->>'match_id') AS canonical_match_id,
              document->>'prediction_deadline_at' AS prediction_deadline_at,
              document->>'match_status' AS match_status
       FROM ${this.collectionTable("matches")}
       WHERE document->>'match_status' IN ('scheduled','live')
         AND document->>'prediction_closed_at' IS NULL
       LIMIT 200`,
    );
    return result.rows.map((row) => ({
      match_id: String(row.match_id),
      canonical_match_id: String(row.canonical_match_id),
      prediction_deadline_at: row.prediction_deadline_at === null ? null : asDate(row.prediction_deadline_at),
      match_status: String(row.match_status),
    }));
  }

  async upsertRiskWindow(matchId: string, deadline: Date | null, now: Date): Promise<boolean> {
    const result = await this.query(
      `INSERT INTO ${this.table("prediction_risk")} (match_id, window_id, opened_at, original_deadline_at)
       VALUES ($1, gen_random_uuid(), $2, $3)
       ON CONFLICT (match_id) WHERE closed_at IS NULL DO NOTHING
       RETURNING window_id`,
      [matchId, now, deadline ?? now],
    );
    return result.rows.length > 0;
  }

  async listLiveMatchesPage(afterId: string | null, limit = 500): Promise<Array<{
    _id: string;
    match_id: string;
    last_valid_observed_at: Date | null;
    freshness_since: Date | null;
  }>> {
    const result = await this.query(
      `SELECT _id,
              document->>'match_id' AS match_id,
              document->>'last_valid_observed_at' AS last_valid_observed_at,
              document->>'live_observed_since' AS live_observed_since,
              document->>'actual_kickoff_at' AS actual_kickoff_at,
              document->>'kickoff_at' AS kickoff_at
       FROM ${this.collectionTable("matches")}
       WHERE document->>'match_status' = 'live'
         ${afterId === null ? "" : "AND _id > $2"}
       ORDER BY _id ASC
       LIMIT $1`,
      afterId === null ? [limit] : [limit, afterId],
    );
    return result.rows.map((row) => {
      const raw = row.live_observed_since ?? row.actual_kickoff_at ?? row.kickoff_at;
      return {
        _id: String(row._id),
        match_id: String(row.match_id),
        last_valid_observed_at: row.last_valid_observed_at === null || row.last_valid_observed_at === undefined ? null : asDate(row.last_valid_observed_at),
        freshness_since: raw === null || raw === undefined ? null : asDate(raw),
      };
    });
  }

  async listStaleLiveMatches(_now: Date): Promise<Array<{ match_id: string; last_valid_observed_at: Date | null; freshness_since: Date | null }>> {
    const all: Array<{ match_id: string; last_valid_observed_at: Date | null; freshness_since: Date | null }> = [];
    let afterId: string | null = null;
    const pageSize = 500;
    for (;;) {
      const page = await this.listLiveMatchesPage(afterId, pageSize);
      for (const item of page) {
        all.push({
          match_id: item.match_id,
          last_valid_observed_at: item.last_valid_observed_at,
          freshness_since: item.freshness_since,
        });
      }
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!._id;
    }
    return all;
  }

  async getMatchStatusesByIds(matchIds: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (matchIds.length === 0) return out;
    const result = await this.query(
      `SELECT document->>'match_id' AS match_id, document->>'match_status' AS match_status
       FROM ${this.collectionTable("matches")}
       WHERE document->>'match_id' = ANY($1::text[])`,
      [matchIds],
    );
    for (const row of result.rows) {
      if (row.match_id !== null && row.match_id !== undefined && row.match_status !== null && row.match_status !== undefined) {
        out.set(String(row.match_id), String(row.match_status));
      }
    }
    return out;
  }

  async clearTrial(node: string, trialId: string): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_health")} SET trial_id = NULL WHERE node = $1 AND trial_id = $2`,
      [node, trialId],
    );
  }

  private async confirmKickoffHeader(input: {
    match_id: string;
    actual_start_at: Date;
    timezone: string;
    source: string;
    evidence_ref: string;
    reason: string;
    operator: string;
    expected_version: number;
    now: Date;
  }): Promise<
    | { ok: false; error: string }
    | {
        ok: true;
        nextVersion: number;
        canonicalId: string;
        matchSettled: boolean;
        settledResultVersion: number;
        periodKey: string | null;
      }
  > {
    return this.withTransaction(async (tx) => {
      const initialRows = await tx.query(
        `SELECT _id, document FROM ${tx.collectionTable("matches")} WHERE document->>'match_id' = $1`,
        [input.match_id],
      );
      if (initialRows.rows[0] === undefined) return { ok: false as const, error: "MATCH_NOT_FOUND" };
      const initialDoc = parseJson<Record<string, unknown>>(initialRows.rows[0].document, {});
      const canonicalId = String(initialDoc.canonical_match_id ?? initialDoc.match_id ?? input.match_id);
      const related = await tx.query(
        `SELECT _id, document FROM ${tx.collectionTable("matches")}
         WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
         ORDER BY _id ASC FOR UPDATE`,
        [canonicalId],
      );
      const matchRow = related.rows.find((row) => parseJson<Record<string, unknown>>(row.document, {}).match_id === input.match_id);
      if (matchRow === undefined) {
        const reread = await tx.query(
          `SELECT _id, document FROM ${tx.collectionTable("matches")} WHERE document->>'match_id' = $1`,
          [input.match_id],
        );
        if (reread.rows[0] === undefined) return { ok: false as const, error: "MATCH_NOT_FOUND" };
        const movedDoc = parseJson<Record<string, unknown>>(reread.rows[0].document, {});
        const nextCanonical = String(movedDoc.canonical_match_id ?? movedDoc.match_id ?? input.match_id);
        if (nextCanonical !== canonicalId) throw new CanonicalGroupMoved();
        return { ok: false as const, error: "MATCH_NOT_FOUND" };
      }
      const doc = parseJson<Record<string, unknown>>(matchRow.document, {});
      const currentVersion = Number(doc.evidence_version ?? 0);
      const settledResultVersion = Number(doc.settled_result_version ?? 0);
      const matchSettled = settledResultVersion > 0 || doc.settlement_status === "settled";
      const anchorRaw = doc.period_anchor_at ?? doc.kickoff_at ?? null;
      let periodKey: string | null = null;
      if (typeof anchorRaw === "string") {
        const anchor = new Date(anchorRaw);
        if (Number.isFinite(anchor.getTime())) {
          const { calculatePeriodKey } = await import("../domain/time.js");
          periodKey = calculatePeriodKey("week" as never, anchor);
        }
      }
      if (currentVersion !== input.expected_version) {
        const evidence = await tx.query(
          `SELECT actual_start_at FROM ${tx.table("kickoff_evidence")} WHERE match_id = $1 AND version = $2`,
          [input.match_id, currentVersion],
        );
        const storedStart = evidence.rows[0] === undefined ? null : asDate(evidence.rows[0].actual_start_at);
        const sameStart = storedStart !== null && storedStart.getTime() === input.actual_start_at.getTime();
        if (!sameStart || doc.eligibility_state !== "applying") {
          return { ok: false as const, error: "EVIDENCE_VERSION_CONFLICT" };
        }
        return { ok: true as const, nextVersion: currentVersion, canonicalId, matchSettled, settledResultVersion, periodKey };
      }
      if (input.actual_start_at.getTime() > input.now.getTime()) return { ok: false as const, error: "FUTURE_KICKOFF" };
      const nextVersion = currentVersion + 1;
      for (const row of related.rows) {
        const relatedDoc = parseJson<Record<string, unknown>>(row.document, {});
        const nextDoc = {
          ...relatedDoc,
          actual_kickoff_at: input.actual_start_at.toISOString(),
          evidence_version: nextVersion,
          eligibility_state: "applying",
          prediction_closed_at: relatedDoc.prediction_closed_at ?? input.now.toISOString(),
          updated_at: input.now.toISOString(),
        };
        await tx.query(
          `UPDATE ${tx.collectionTable("matches")} SET document = $2::jsonb WHERE _id = $1`,
          [row._id, JSON.stringify(nextDoc)],
        );
      }
      await tx.query(
        `INSERT INTO ${tx.table("kickoff_evidence")}
           (match_id, version, actual_start_at, timezone, source, evidence_ref, reason, operator, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [input.match_id, nextVersion, input.actual_start_at, input.timezone, input.source, input.evidence_ref, input.reason, input.operator, input.now],
      );
      return { ok: true as const, nextVersion, canonicalId, matchSettled, settledResultVersion, periodKey };
    });
  }

  /**
   * 在已持有 matches 锁的同一事务会话内仅写入 7B 证据头与可恢复后续任务（kickoff_followup_job）。
   * 绝不另开独立 OpsStore 会话锁 matches。
   */
  async recordKickoffHeaderAndFollowupInTx(
    txQuery: PostgresQueryFn,
    input: {
      canonical_match_id: string;
      evidence_version: number;
      match_id: string;
      actual_start_at: Date;
      timezone: string;
      source: string;
      evidence_ref: string;
      reason: string;
      operator: string;
      now: Date;
    },
  ): Promise<void> {
    if (this.writesClosed) return;
    await txQuery(
      `INSERT INTO ${this.table("kickoff_evidence")}
         (match_id, version, actual_start_at, timezone, source, evidence_ref, reason, operator, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (match_id, version) DO NOTHING`,
      [
        input.match_id,
        input.evidence_version,
        input.actual_start_at,
        input.timezone,
        input.source,
        input.evidence_ref,
        input.reason,
        input.operator,
        input.now,
      ],
    );
    await txQuery(
      `UPDATE ${this.table("kickoff_followup_job")}
       SET status = 'superseded',
           lease_owner = NULL,
           lease_until = NULL,
           updated_at = $3,
           finished_at = COALESCE(finished_at, $3)
       WHERE canonical_match_id = $1
         AND evidence_version < $2
         AND status IN ('pending', 'running', 'failed')`,
      [input.canonical_match_id, input.evidence_version, input.now],
    );
    await txQuery(
      `INSERT INTO ${this.table("kickoff_followup_job")}
         (canonical_match_id, evidence_version, match_id, actual_start_at, actor, source, timezone, reason, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $9)
       ON CONFLICT (canonical_match_id, evidence_version) DO NOTHING`,
      [
        input.canonical_match_id,
        input.evidence_version,
        input.match_id,
        input.actual_start_at,
        input.operator,
        input.source,
        input.timezone,
        input.reason,
        input.now,
      ],
    );
  }

  private mapKickoffFollowupJob(row: Record<string, unknown>): KickoffFollowupJobRow {
    return {
      canonical_match_id: String(row.canonical_match_id),
      evidence_version: Number(row.evidence_version),
      match_id: String(row.match_id),
      actual_start_at: asDate(row.actual_start_at),
      actor: String(row.actor),
      source: String(row.source),
      timezone: String(row.timezone),
      reason: String(row.reason),
      status: String(row.status) as KickoffFollowupJobRow["status"],
      lease_owner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      last_error: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
      cancelled_count: Number(row.cancelled_count ?? 0),
      affected_user_ids: parseJson<string[]>(row.affected_user_ids, []),
      created_at: asDate(row.created_at),
      updated_at: asDate(row.updated_at),
      finished_at: asDateOrNull(row.finished_at),
    };
  }

  async claimDueKickoffFollowupJobs(owner: string, now: Date, limit = 10): Promise<KickoffFollowupJobRow[]> {
    if (this.writesClosed) return [];
    const leaseUntil = new Date(now.getTime() + 60_000);
    const result = await this.query(
      `WITH due AS (
         SELECT canonical_match_id, evidence_version
         FROM ${this.table("kickoff_followup_job")}
         WHERE status IN ('pending', 'failed')
            OR (status = 'running' AND (lease_until IS NULL OR lease_until <= $1))
         ORDER BY created_at ASC, evidence_version ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE ${this.table("kickoff_followup_job")} j
       SET status = 'running',
           lease_owner = $3,
           lease_until = $4,
           updated_at = $1
       FROM due
       WHERE j.canonical_match_id = due.canonical_match_id
         AND j.evidence_version = due.evidence_version
       RETURNING j.*`,
      [now, limit, owner, leaseUntil],
    );
    return result.rows.map((row) => this.mapKickoffFollowupJob(row));
  }

  async claimSpecificKickoffFollowupJob(
    canonicalMatchId: string,
    evidenceVersion: number,
    owner: string,
    now: Date,
  ): Promise<KickoffFollowupJobRow | null> {
    if (this.writesClosed) return null;
    const leaseUntil = new Date(now.getTime() + 60_000);
    const result = await this.query(
      `UPDATE ${this.table("kickoff_followup_job")}
       SET status = 'running',
           lease_owner = $4,
           lease_until = $5,
           updated_at = $3
       WHERE canonical_match_id = $1
         AND evidence_version = $2
         AND (status IN ('pending', 'failed') OR (status = 'running' AND (lease_until IS NULL OR lease_until <= $3)))
       RETURNING *`,
      [canonicalMatchId, evidenceVersion, now, owner, leaseUntil],
    );
    const row = result.rows[0];
    return row === undefined ? null : this.mapKickoffFollowupJob(row);
  }

  async finishKickoffFollowupJob(
    canonicalMatchId: string,
    evidenceVersion: number,
    owner: string,
    status: "completed" | "superseded" | "failed",
    now: Date,
    lastError?: string | null,
  ): Promise<boolean> {
    if (this.writesClosed) return false;
    const result = await this.query(
      `UPDATE ${this.table("kickoff_followup_job")}
       SET status = $4,
           lease_owner = NULL,
           lease_until = NULL,
           last_error = $5,
           updated_at = $6,
           finished_at = CASE WHEN $4 IN ('completed', 'superseded') THEN COALESCE(finished_at, $6) ELSE finished_at END
       WHERE canonical_match_id = $1
         AND evidence_version = $2
         AND lease_owner = $3
         AND status = 'running'`,
      [canonicalMatchId, evidenceVersion, owner, status, lastError ?? null, now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private async loadKickoffAdjustmentSummary(
    canonicalId: string,
    evidenceVersion: number,
  ): Promise<{ cancelled_count: number; restored_count: number; adjusted_user_ids: string[] }> {
    const result = await this.query(
      `SELECT
         p.document->>'user_id' AS user_id,
         COUNT(*) FILTER (WHERE a.after_eligibility = 'cancelled_early_start')::int AS cancelled_count,
         COUNT(*) FILTER (WHERE a.after_eligibility = 'valid')::int AS restored_count
       FROM ${this.table("prediction_adjustment")} a
       JOIN ${this.collectionTable("predictions")} p
         ON a.prediction_id::text = p.document->>'prediction_id'
       WHERE COALESCE(p.document->>'canonical_match_id', p.document->>'match_id') = $1
         AND a.evidence_version = $2
       GROUP BY p.document->>'user_id'`,
      [canonicalId, evidenceVersion],
    );
    let cancelledCount = 0;
    let restoredCount = 0;
    const userIds = new Set<string>();
    for (const row of result.rows) {
      cancelledCount += Number(row.cancelled_count ?? 0);
      restoredCount += Number(row.restored_count ?? 0);
      if (row.user_id !== null && row.user_id !== undefined) {
        const uid = String(row.user_id);
        if (uid.length > 0) userIds.add(uid);
      }
    }
    return {
      cancelled_count: cancelledCount,
      restored_count: restoredCount,
      adjusted_user_ids: [...userIds].sort((a, b) => a.localeCompare(b)),
    };
  }

  private async executeKickoffAdjustments(input: {
    canonicalId: string;
    evidenceVersion: number;
    actualStartAt: Date;
    operator: string;
    reason: string;
    now: Date;
    matchSettled: boolean;
    settledResultVersion: number;
    periodKey: string | null;
  }): Promise<
    | { ok: false; error: "EVIDENCE_VERSION_CONFLICT" }
    | {
        ok: true;
        canonical_match_id: string;
        evidence_version: number;
        cancelled_count: number;
        restored_count: number;
        affected_user_ids: string[];
        period_key: string | null;
        supplemental_prediction_ids: string[];
      }
  > {
    const predRows = await this.query(
      `SELECT _id, document->>'prediction_id' AS prediction_id
       FROM ${this.collectionTable("predictions")}
       WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
       ORDER BY document->>'prediction_id'`,
      [input.canonicalId],
    );
    const affectedUsers = new Set<string>();
    for (let offset = 0; offset < predRows.rows.length; offset += 100) {
      const batchIds = predRows.rows.slice(offset, offset + 100).map((row) => String(row._id));
      const counts = await this.withTransaction(async (tx) => {
        const guardRows = await tx.query(
          `SELECT _id, document FROM ${tx.collectionTable("matches")}
           WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
           ORDER BY _id ASC FOR UPDATE`,
          [input.canonicalId],
        );
        if (guardRows.rows.length === 0) {
          return { cancelled: 0, restored: 0, users: [] as string[], stale: true };
        }
        for (const guardRow of guardRows.rows) {
          const guardDoc = parseJson<Record<string, unknown>>(guardRow.document, {});
          if (Number(guardDoc.evidence_version ?? 0) !== input.evidenceVersion
            || guardDoc.eligibility_state !== "applying") {
            return { cancelled: 0, restored: 0, users: [] as string[], stale: true };
          }
        }
        const locked = await tx.query(
          `SELECT _id, document FROM ${tx.collectionTable("predictions")}
           WHERE _id = ANY($1::text[])
           ORDER BY document->>'prediction_id'
           FOR UPDATE`,
          [batchIds],
        );
        let batchCancelled = 0;
        let batchRestored = 0;
        const batchUsers = new Set<string>();
        for (const row of locked.rows) {
          const pred = parseJson<Record<string, unknown>>(row.document, {});
          const submittedAt = new Date(String(pred.submitted_at ?? ""));
          const shouldCancel = submittedAt.getTime() >= input.actualStartAt.getTime();
          const alreadyCancelled = pred.eligibility === "cancelled_early_start";
          const appliedVersion = Number(pred.applied_result_version ?? 0);
          const applied = appliedVersion > 0;
          const oldScore = applied ? Number(pred.match_score ?? 0) : 0;
          const wdlHit = applied && pred.wdl_hit === true;
          const exactHit = applied && pred.exact_hit === true;
          let nextEligibility: "valid" | "cancelled_early_start";
          let hitDelta = 0;
          let validDelta = 0;
          let pointsDelta = 0;
          if (shouldCancel && !alreadyCancelled) {
            nextEligibility = "cancelled_early_start";
            if (applied) {
              hitDelta = -(Number(wdlHit) + Number(exactHit));
              validDelta = -1;
              pointsDelta = -oldScore;
            }
          } else if (!shouldCancel && alreadyCancelled) {
            nextEligibility = "valid";
            const needsSupplemental =
              input.settledResultVersion > 0 && appliedVersion < input.settledResultVersion;
            if (applied && !needsSupplemental) {
              hitDelta = Number(wdlHit) + Number(exactHit);
              validDelta = 1;
              pointsDelta = oldScore;
            }
          } else {
            continue;
          }
          const nextPred = {
            ...pred,
            eligibility: nextEligibility,
            cancelled_at: nextEligibility === "cancelled_early_start" ? input.now.toISOString() : null,
            evidence_version: input.evidenceVersion,
            updated_at: input.now.toISOString(),
          };
          await tx.query(
            `UPDATE ${tx.collectionTable("predictions")} SET document = $2::jsonb WHERE _id = $1`,
            [row._id, JSON.stringify(nextPred)],
          );
          const adjustmentInserted = await tx.query(
            `INSERT INTO ${tx.table("prediction_adjustment")}
               (prediction_id, evidence_version, before_eligibility, after_eligibility, applied_result_version, old_score, hit_delta, valid_delta, points_delta, operator, reason, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (prediction_id, evidence_version) DO NOTHING
             RETURNING 1`,
            [
              String(pred.prediction_id), input.evidenceVersion,
              String(pred.eligibility ?? "valid"), nextEligibility,
              pred.applied_result_version === undefined ? null : Number(pred.applied_result_version),
              oldScore, hitDelta, validDelta, pointsDelta, input.operator, input.reason, input.now,
            ],
          );
          if (adjustmentInserted.rows.length === 0) continue;
          if (nextEligibility === "cancelled_early_start") batchCancelled += 1;
          else batchRestored += 1;
          batchUsers.add(String(pred.user_id));
        }
        if (batchCancelled > 0 || batchRestored > 0) {
          const cumulativeInTx = await tx.loadKickoffAdjustmentSummary(input.canonicalId, input.evidenceVersion);
          await tx.query(
            `UPDATE ${tx.table("kickoff_followup_job")}
             SET cancelled_count = $3,
                 affected_user_ids = $4::jsonb,
                 updated_at = $5
             WHERE canonical_match_id = $1
               AND evidence_version = $2`,
            [
              input.canonicalId,
              input.evidenceVersion,
              cumulativeInTx.cancelled_count,
              JSON.stringify(cumulativeInTx.adjusted_user_ids),
              input.now,
            ],
          );
        }
        return { cancelled: batchCancelled, restored: batchRestored, users: [...batchUsers], stale: false };
      });
      if (counts.stale) {
        return { ok: false, error: "EVIDENCE_VERSION_CONFLICT" };
      }
      for (const userId of counts.users) affectedUsers.add(userId);
      if (this.predictionBatchHook !== null) await this.predictionBatchHook(offset);
    }

    const cumulative = await this.loadKickoffAdjustmentSummary(input.canonicalId, input.evidenceVersion);
    for (const userId of cumulative.adjusted_user_ids) affectedUsers.add(userId);

    let supplemental: string[] = [];
    if (input.matchSettled && predRows.rows.length > 0) {
      const predictionIds = predRows.rows.map((row) => String(row.prediction_id ?? "")).filter((id) => id.length > 0);
      if (predictionIds.length > 0) {
        const found = await this.query(
          `SELECT DISTINCT a.prediction_id::text AS prediction_id
           FROM ${this.table("prediction_adjustment")} a
           JOIN ${this.collectionTable("predictions")} p
             ON a.prediction_id::text = p.document->>'prediction_id'
           WHERE a.evidence_version <= $1
             AND a.before_eligibility = 'cancelled_early_start'
             AND a.after_eligibility = 'valid'
             AND COALESCE(a.applied_result_version, 0) < $3
             AND a.prediction_id = ANY($2::uuid[])
             AND COALESCE(p.document->>'eligibility', 'valid') = 'valid'`,
          [input.evidenceVersion, predictionIds, input.settledResultVersion],
        );
        supplemental = found.rows.map((row) => String(row.prediction_id));
      }
    }
    const groupUsers = await this.query(
      `SELECT DISTINCT document->>'user_id' AS user_id
       FROM ${this.collectionTable("predictions")}
       WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
         AND document->>'user_id' IS NOT NULL`,
      [input.canonicalId],
    );
    for (const row of groupUsers.rows) affectedUsers.add(String(row.user_id));
    return {
      ok: true,
      canonical_match_id: input.canonicalId,
      evidence_version: input.evidenceVersion,
      cancelled_count: cumulative.cancelled_count,
      restored_count: cumulative.restored_count,
      affected_user_ids: [...affectedUsers].filter((id) => id.length > 0).sort((a, b) => a.localeCompare(b)),
      period_key: input.periodKey,
      supplemental_prediction_ids: supplemental,
    };
  }

  async runKickoffFollowupJobAdjustments(
    job: KickoffFollowupJobRow,
    now: Date,
  ): Promise<
    | { kind: "superseded" | "already_clear" | "stale" }
    | {
        kind: "ok";
        canonical_match_id: string;
        evidence_version: number;
        cancelled_count: number;
        restored_count: number;
        affected_user_ids: string[];
        period_key: string | null;
        supplemental_prediction_ids: string[];
      }
  > {
    const related = await this.query(
      `SELECT document FROM ${this.collectionTable("matches")}
       WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1`,
      [job.canonical_match_id],
    );
    if (related.rows.length === 0) return { kind: "stale" };
    const docs = related.rows.map((row) => parseJson<Record<string, unknown>>(row.document, {}));
    if (docs.some((doc) => Number(doc.evidence_version ?? 0) > job.evidence_version)) {
      return { kind: "superseded" };
    }
    if (docs.every((doc) => Number(doc.evidence_version ?? 0) === job.evidence_version && doc.eligibility_state === "clear")) {
      return { kind: "already_clear" };
    }
    if (docs.some((doc) => Number(doc.evidence_version ?? 0) !== job.evidence_version || doc.eligibility_state !== "applying")) {
      return { kind: "stale" };
    }
    const targetDoc = docs.find((doc) => doc.match_id === job.match_id) ?? docs[0]!;
    const settledResultVersion = Number(targetDoc.settled_result_version ?? 0);
    const matchSettled = settledResultVersion > 0 || targetDoc.settlement_status === "settled";
    const anchorRaw = targetDoc.period_anchor_at ?? targetDoc.kickoff_at ?? null;
    let periodKey: string | null = null;
    if (typeof anchorRaw === "string") {
      const anchor = new Date(anchorRaw);
      if (Number.isFinite(anchor.getTime())) {
        const { calculatePeriodKey } = await import("../domain/time.js");
        periodKey = calculatePeriodKey("week" as never, anchor);
      }
    }
    const result = await this.executeKickoffAdjustments({
      canonicalId: job.canonical_match_id,
      evidenceVersion: job.evidence_version,
      actualStartAt: job.actual_start_at,
      operator: job.actor,
      reason: job.reason,
      now,
      matchSettled,
      settledResultVersion,
      periodKey,
    });
    if (!result.ok) {
      const reread = await this.query(
        `SELECT document FROM ${this.collectionTable("matches")}
         WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1`,
        [job.canonical_match_id],
      );
      const rereadDocs = reread.rows.map((row) => parseJson<Record<string, unknown>>(row.document, {}));
      if (rereadDocs.some((doc) => Number(doc.evidence_version ?? 0) > job.evidence_version)) {
        return { kind: "superseded" };
      }
      return { kind: "stale" };
    }
    return {
      kind: "ok",
      canonical_match_id: result.canonical_match_id,
      evidence_version: result.evidence_version,
      cancelled_count: result.cancelled_count,
      restored_count: result.restored_count,
      affected_user_ids: result.affected_user_ids,
      period_key: result.period_key,
      supplemental_prediction_ids: result.supplemental_prediction_ids,
    };
  }

  /**
   * 在单个数据库事务内校验证据版本与任务租约所有者、创建或复用带证据版本去重键的
   * early_start_cancelled 事件及各渠道投递（不重置已有投递）、置比赛为 clear 并完成任务。
   */
  async completeKickoffClearAndEvent(input: {
    canonical_match_id?: string;
    match_id: string;
    evidence_version: number;
    actual_start_at: Date;
    cancelled_count: number;
    channels: readonly ("email" | "telegram")[];
    destinations: Partial<Record<"email" | "telegram", string>>;
    now: Date;
    followup_job_owner?: string;
    allow_already_clear?: boolean;
  }): Promise<
    | { kind: "completed"; event: OpsEventRow; cancelled_count: number }
    | { kind: "superseded" | "stale" | "lease_lost" }
  > {
    if (this.writesClosed) {
      return { kind: input.followup_job_owner !== undefined ? "lease_lost" : "stale" };
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.withTransaction(async (tx) => {
          let canonicalId = input.canonical_match_id;
          if (canonicalId === undefined) {
            const initialRows = await tx.query(
              `SELECT document->>'canonical_match_id' AS canonical, document->>'match_id' AS match_id
               FROM ${tx.collectionTable("matches")}
               WHERE document->>'match_id' = $1`,
              [input.match_id],
            );
            const first = initialRows.rows[0];
            if (first === undefined) return { kind: "stale" as const };
            canonicalId = String(first.canonical ?? first.match_id ?? input.match_id);
          }

          const locked = await tx.query(
            `SELECT _id, document FROM ${tx.collectionTable("matches")}
             WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
             ORDER BY _id ASC FOR UPDATE`,
            [canonicalId],
          );
          if (locked.rows.length === 0) return { kind: "stale" as const };
          const lockedDocs = locked.rows.map((row) => parseJson<Record<string, unknown>>(row.document, {}));
          if (!lockedDocs.some((doc) => doc.match_id === input.match_id)) {
            if (input.canonical_match_id === undefined) {
              const reread = await tx.query(
                `SELECT document->>'canonical_match_id' AS canonical, document->>'match_id' AS match_id
                 FROM ${tx.collectionTable("matches")}
                 WHERE document->>'match_id' = $1`,
                [input.match_id],
              );
              const movedRow = reread.rows[0];
              if (movedRow !== undefined) {
                const nextCanonical = String(movedRow.canonical ?? movedRow.match_id ?? input.match_id);
                if (nextCanonical !== canonicalId) throw new CanonicalGroupMoved();
              }
            }
            return { kind: "stale" as const };
          }
          if (lockedDocs.some((doc) => Number(doc.evidence_version ?? 0) > input.evidence_version)) {
            return { kind: "superseded" as const };
          }
          if (lockedDocs.some((doc) => Number(doc.evidence_version ?? 0) !== input.evidence_version)) {
            return { kind: "stale" as const };
          }
          const allApplying = lockedDocs.every((doc) => doc.eligibility_state === "applying");
          const allClear = lockedDocs.every((doc) => doc.eligibility_state === "clear");
          if (!allApplying && !(input.allow_already_clear === true && allClear)) {
            return { kind: "stale" as const };
          }

          let jobRow: Record<string, unknown> | undefined;
          if (input.followup_job_owner !== undefined) {
            const jobRes = await tx.query(
              `SELECT * FROM ${tx.table("kickoff_followup_job")}
               WHERE canonical_match_id = $1 AND evidence_version = $2
               FOR UPDATE`,
              [canonicalId, input.evidence_version],
            );
            jobRow = jobRes.rows[0];
            if (
              jobRow === undefined
              || String(jobRow.status) !== "running"
              || String(jobRow.lease_owner ?? "") !== input.followup_job_owner
            ) {
              return { kind: "lease_lost" as const };
            }
          }

          const adjSummary = await tx.loadKickoffAdjustmentSummary(canonicalId, input.evidence_version);
          const effectiveCancelledCount = Math.max(
            input.cancelled_count,
            Number(jobRow?.cancelled_count ?? 0),
            adjSummary.cancelled_count,
          );
          const persistedUsers = jobRow === undefined ? [] : parseJson<string[]>(jobRow.affected_user_ids, []);
          const effectiveUsers = adjSummary.adjusted_user_ids.length > 0
            ? adjSummary.adjusted_user_ids
            : persistedUsers;

          const eventKind = "early_start_cancelled";
          const eventTarget = `${canonicalId}:v${input.evidence_version}`;
          const eventSummary = {
            match_id: input.match_id,
            canonical_match_id: canonicalId,
            evidence_version: input.evidence_version,
            cancelled_count: effectiveCancelledCount,
            actual_start_at: input.actual_start_at.toISOString(),
            incident_id: input.match_id,
          };

          const existingEventRes = await tx.query(
            `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
             FROM ${tx.table("ops_event")}
             WHERE kind = $1 AND target = $2
             ORDER BY opened_at DESC, phase_seq DESC
             LIMIT 1
             FOR UPDATE`,
            [eventKind, eventTarget],
          );
          let event: OpsEventRow;
          if (existingEventRes.rows[0] !== undefined) {
            event = tx.mapEvent(existingEventRes.rows[0]);
          } else {
            const inserted = await tx.query(
              `INSERT INTO ${tx.table("ops_event")}
                 (event_id, kind, target, phase, phase_seq, severity, opened_at, summary)
               VALUES (gen_random_uuid(), $1, $2, 'cancelled', 1, 'warning', $3, $4::jsonb)
               ON CONFLICT (kind, target) WHERE resolved_at IS NULL DO NOTHING
               RETURNING event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary`,
              [eventKind, eventTarget, input.now, JSON.stringify(eventSummary)],
            );
            if (inserted.rows[0] !== undefined) {
              event = tx.mapEvent(inserted.rows[0]);
            } else {
              const rereadEvent = await tx.query(
                `SELECT event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary
                 FROM ${tx.table("ops_event")}
                 WHERE kind = $1 AND target = $2
                 ORDER BY opened_at DESC, phase_seq DESC
                 LIMIT 1
                 FOR UPDATE`,
                [eventKind, eventTarget],
              );
              if (rereadEvent.rows[0] === undefined) {
                throw new Error("KICKOFF_EVENT_UPSERT_FAILED");
              }
              event = tx.mapEvent(rereadEvent.rows[0]);
            }
          }

          await tx.createDeliveries(event, input.channels, input.destinations, input.now);

          if (!allClear) {
            for (const row of locked.rows) {
              const updatedMatch = await tx.query(
                `UPDATE ${tx.collectionTable("matches")}
                 SET document = document || jsonb_build_object(
                   'eligibility_state', 'clear'::text,
                   'evidence_version', $2::int,
                   'updated_at', $3::text
                 )
                 WHERE _id = $1
                   AND COALESCE((document->>'evidence_version')::int, 0) = $2
                   AND document->>'eligibility_state' = 'applying'`,
                [row._id, input.evidence_version, input.now.toISOString()],
              );
              if ((updatedMatch.rowCount ?? 0) !== 1) {
                throw new Error("ELIGIBILITY_VERSION_CONFLICT");
              }
            }
          }

          if (input.followup_job_owner !== undefined) {
            const updatedJob = await tx.query(
              `UPDATE ${tx.table("kickoff_followup_job")}
               SET status = 'completed',
                   lease_owner = NULL,
                   lease_until = NULL,
                   last_error = NULL,
                   cancelled_count = GREATEST(cancelled_count, $3),
                   affected_user_ids = CASE
                     WHEN jsonb_array_length(affected_user_ids) = 0 AND jsonb_array_length($4::jsonb) > 0 THEN $4::jsonb
                     ELSE affected_user_ids
                   END,
                   updated_at = $5,
                   finished_at = COALESCE(finished_at, $5)
               WHERE canonical_match_id = $1
                 AND evidence_version = $2
                 AND lease_owner = $6
                 AND status = 'running'`,
              [
                canonicalId,
                input.evidence_version,
                effectiveCancelledCount,
                JSON.stringify(effectiveUsers),
                input.now,
                input.followup_job_owner,
              ],
            );
            if ((updatedJob.rowCount ?? 0) !== 1) {
              throw new Error("KICKOFF_JOB_LEASE_LOST");
            }
          }

          return { kind: "completed" as const, event, cancelled_count: effectiveCancelledCount };
        });
      } catch (error) {
        if (error instanceof CanonicalGroupMoved && attempt < 2) continue;
        throw error;
      }
    }
    return { kind: "stale" };
  }

  async confirmKickoff(input: {
    match_id: string;
    actual_start_at: Date;
    timezone: string;
    source: string;
    evidence_ref: string;
    reason: string;
    operator: string;
    expected_version: number;
    now: Date;
  }): Promise<{
    ok: boolean;
    error?: string;
    canonical_match_id?: string;
    evidence_version?: number;
    cancelled_count?: number;
    restored_count?: number;
    affected_user_ids?: string[];
    period_key?: string | null;
    supplemental_prediction_ids?: string[];
  }> {
    let header: Awaited<ReturnType<OpsStore["confirmKickoffHeader"]>> | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        header = await this.confirmKickoffHeader(input);
        break;
      } catch (error) {
        if (error instanceof CanonicalGroupMoved && attempt < 2) continue;
        throw error;
      }
    }
    if (header === undefined) return { ok: false, error: "MATCH_NOT_FOUND" };
    if (!header.ok) return header;

    return this.executeKickoffAdjustments({
      canonicalId: header.canonicalId,
      evidenceVersion: header.nextVersion,
      actualStartAt: input.actual_start_at,
      operator: input.operator,
      reason: input.reason,
      now: input.now,
      matchSettled: header.matchSettled,
      settledResultVersion: header.settledResultVersion,
      periodKey: header.periodKey,
    });
  }

  async getStatusRaw(): Promise<{
    route: RouteState;
    health: NodeHealth[];
    processes: OpsProcessRow[];
    backups: BackupStatusRow[];
    events: OpsEventRow[];
    deliveries: OpsDeliveryRow[];
    config: OpsConfigRow;
    latestStaleLive: number;
  }> {
    const route = await this.ensureRoute();
    const [health, processes, backups, events, deliveries, config] = await Promise.all([
      this.getHealth(),
      this.listProcesses(),
      this.getBackupStatuses(),
      this.listEvents(20),
      this.listDeliveries(20),
      this.getLatestConfig(),
    ]);
    return { route, health, processes, backups, events, deliveries, config, latestStaleLive: 0 };
  }

  async closeRiskWindows(now: Date): Promise<Array<{ match_id: string; window_id: string; original_deadline_at: Date }>> {
    const result = await this.query(
      `UPDATE ${this.table("prediction_risk")} pr SET closed_at = $1
       WHERE pr.closed_at IS NULL
         AND pr.original_deadline_at <= $1
         AND EXISTS (
           SELECT 1 FROM ${this.collectionTable("matches")} m
           WHERE m.document->>'match_id' = pr.match_id::text
             AND m.document->>'last_valid_observed_at' IS NOT NULL
             AND (m.document->>'last_valid_observed_at')::timestamptz >= pr.opened_at
             AND COALESCE(m.document->>'eligibility_state', 'clear') = 'clear' 
         )
       RETURNING match_id, window_id, original_deadline_at`,
      [now],
    );
    return result.rows.map((row) => ({
      match_id: String(row.match_id),
      window_id: String(row.window_id),
      original_deadline_at: asDate(row.original_deadline_at),
    }));
  }
}
