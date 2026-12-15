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
  next_at: Date;
  tries: number;
  accepted_at: Date | null;
  redacted_error: Record<string, unknown> | null;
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
  target: "cn" | "overseas";
  enabled: boolean;
  base_id: string | null;
  timeline: number | null;
  wal_end_lsn: string | null;
  recoverable_at: Date | null;
  verified_at: Date | null;
  last_error: Record<string, unknown> | null;
  bytes: number | null;
  updated_at: Date;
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
  constructor(
    private readonly query: PostgresQueryFn,
    private readonly schema: string,
    private readonly namespace?: string,
  ) {}

  private table(name: string): string {
    return qualifiedTable(this.schema, name);
  }

  private collectionTable(collection: string): string {
    const ns = this.namespace ?? this.schema;
    return qualifiedTable(this.schema, `${ns}_${collection}`);
  }

  async withTransaction<T>(fn: (store: OpsStore) => Promise<T>): Promise<T> {
    if (this.query.withSession === undefined) return fn(this);
    return this.query.withSession(async (sessionQuery) => {
      await sessionQuery("BEGIN");
      try {
        const result = await fn(new OpsStore(sessionQuery, this.schema, this.namespace));
        await sessionQuery("COMMIT");
        return result;
      } catch (error) {
        await sessionQuery("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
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

  async listHealthAll(node?: CollectorNode): Promise<NodeHealth[]> {
    const result = await this.query(
      `SELECT node, scope, state, seq, observed_at, healthy_since, failure_count, consecutive_successes, blocked_until, trial_id, last_success, last_error, slow_mode, slow_trial_ok
       FROM ${this.table("ops_health")}
       ${node === undefined ? "" : "WHERE node = $1"}
       ORDER BY node, scope`,
      node === undefined ? [] : [node],
    );
    return result.rows.map((row) => ({
      node: row.node === "C" ? "C" : "B",
      scope: String(row.scope),
      state: String(row.state) as NodeHealthState,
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
    }));
  }

  async getHealth(node?: CollectorNode): Promise<NodeHealth[]> {
    const result = await this.query(
      `SELECT node, scope, state, seq, observed_at, healthy_since, failure_count, consecutive_successes, blocked_until, trial_id, last_success, last_error, slow_mode, slow_trial_ok
       FROM ${this.table("ops_health")}
       WHERE scope = 'node' ${node === undefined ? "" : "AND node = $1"}
       ORDER BY node`,
      node === undefined ? [] : [node],
    );
    return result.rows.map((row) => ({
      node: row.node === "C" ? "C" : "B",
      state: String(row.state) as NodeHealthState,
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
    }));
  }

  async upsertHealth(input: {
    node: CollectorNode;
    scope?: string;
    health: NodeHealth;
    seq: number;
    last_error?: Record<string, unknown> | null;
  }): Promise<boolean> {
    const scope = input.scope ?? "node";
    const result = await this.query(
      `INSERT INTO ${this.table("ops_health")}
         (node, scope, state, seq, observed_at, healthy_since, failure_count, consecutive_successes, blocked_until, trial_id, last_success, last_error, slow_mode, slow_trial_ok)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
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
         slow_trial_ok = EXCLUDED.slow_trial_ok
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

  async listProcesses(): Promise<OpsProcessRow[]> {
    const result = await this.query(
      `SELECT node, role, instance_id, boot_id, heartbeat_at, applied_version, next_wake_at, tick_started_at, build, protocol, config_digest, clock_offset_ms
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
    const result = await this.query(
      `UPDATE ${this.table("ops_event")}
       SET phase = 'recovered', phase_seq = phase_seq + 1, resolved_at = $3, summary = $4::jsonb
       WHERE kind = $1 AND target = $2 AND resolved_at IS NULL
       RETURNING event_id, kind, target, phase, phase_seq, severity, opened_at, resolved_at, summary`,
      [kind, target, now, JSON.stringify(summary)],
    );
    return result.rows[0] === undefined ? null : this.mapEvent(result.rows[0]);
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

  async claimDeliveries(owner: string, now: Date, limit = 20): Promise<OpsDeliveryRow[]> {
    const result = await this.query(
      `WITH due AS (
         SELECT event_id, phase_seq, channel FROM ${this.table("ops_delivery")}
         WHERE status IN ('pending', 'failed') AND next_at <= $2
            OR status = 'leased' AND lease_until < $2
         ORDER BY next_at ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE ${this.table("ops_delivery")} d
       SET status = 'leased', lease_owner = $1, lease_until = $4
       FROM due
       WHERE d.event_id = due.event_id AND d.phase_seq = due.phase_seq AND d.channel = due.channel
       RETURNING d.event_id, d.phase_seq, d.channel, d.delivery_id, d.destination_ref, d.status, d.lease_owner, d.lease_until, d.next_at, d.tries, d.accepted_at, d.redacted_error`,
      [owner, now, limit, new Date(now.getTime() + 30_000)],
    );
    return result.rows.map((row) => ({
      event_id: String(row.event_id),
      phase_seq: Number(row.phase_seq),
      channel: row.channel === "email" ? "email" : "telegram",
      delivery_id: String(row.delivery_id),
      destination_ref: String(row.destination_ref),
      status: String(row.status) as OpsDeliveryRow["status"],
      lease_owner: row.lease_owner === null ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      next_at: asDate(row.next_at),
      tries: Number(row.tries),
      accepted_at: asDateOrNull(row.accepted_at),
      redacted_error: row.redacted_error === null ? null : parseJson<Record<string, unknown>>(row.redacted_error, {}),
    }));
  }

  async finishDelivery(input: {
    event_id: string;
    phase_seq: number;
    channel: string;
    owner: string;
    status: "sent" | "accepted" | "failed" | "pending" | "exhausted";
    next_at?: Date;
    error?: Record<string, unknown> | null;
  }): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_delivery")}
       SET status = $4,
           tries = tries + 1,
           next_at = COALESCE($5, next_at),
           accepted_at = CASE WHEN $4 IN ('sent','accepted') THEN now() ELSE accepted_at END,
           redacted_error = $6::jsonb,
           lease_owner = NULL,
           lease_until = NULL
       WHERE event_id = $1 AND phase_seq = $2 AND channel = $3 AND lease_owner = $7`,
      [
        input.event_id, input.phase_seq, input.channel, input.status,
        input.next_at ?? null,
        input.error === undefined || input.error === null ? null : JSON.stringify(input.error),
        input.owner,
      ],
    );
  }

  async claimCommands(now: Date, limit = 10, owner = "ops"): Promise<OpsCommandRow[]> {
    const result = await this.query(
      `WITH due AS (
         SELECT command_id FROM ${this.table("ops_command")}
         WHERE status = 'pending'
            OR (status = 'running' AND (lease_until IS NULL OR lease_until < $1))
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE ${this.table("ops_command")} c
       SET status = 'running', lease_owner = $3, lease_until = $4
       FROM due WHERE c.command_id = due.command_id
       RETURNING c.command_id, c.actor, c.payload_hash, c.action, c.reason, c.before, c.after, c.status, c.created_at, c.finished_at`,
      [now, limit, owner, new Date(now.getTime() + 60_000)],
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
      created_at: asDate(row.created_at),
      finished_at: asDateOrNull(row.finished_at),
    };
  }

  async extendCommandLease(commandId: string, owner: string, until: Date): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_command")} SET lease_until = $3
       WHERE command_id = $1 AND lease_owner = $2 AND status = 'running'`,
      [commandId, owner, until],
    );
  }

  async finishCommand(commandId: string, status: "succeeded" | "failed" | "rolled_back", after?: Record<string, unknown>): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_command")}
       SET status = $2, finished_at = now(), after = COALESCE($3::jsonb, after), lease_owner = NULL, lease_until = NULL
       WHERE command_id = $1`,
      [commandId, status, after === undefined ? null : JSON.stringify(after)],
    );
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

  async getBackupStatuses(): Promise<BackupStatusRow[]> {
    const result = await this.query(
      `SELECT target, enabled, base_id, timeline, wal_end_lsn, recoverable_at, verified_at, last_error, bytes, updated_at
       FROM ${this.table("backup_status")} ORDER BY target`,
    );
    return result.rows.map((row) => ({
      target: row.target === "overseas" ? "overseas" : "cn",
      enabled: row.enabled === true,
      base_id: row.base_id === null ? null : String(row.base_id),
      timeline: row.timeline === null ? null : Number(row.timeline),
      wal_end_lsn: row.wal_end_lsn === null ? null : String(row.wal_end_lsn),
      recoverable_at: asDateOrNull(row.recoverable_at),
      verified_at: asDateOrNull(row.verified_at),
      last_error: row.last_error === null ? null : parseJson<Record<string, unknown>>(row.last_error, {}),
      bytes: row.bytes === null ? null : Number(row.bytes),
      updated_at: asDate(row.updated_at),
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
  }): Promise<{ conflict: boolean; row: OpsCommandRow }> {
    const inserted = await this.query(
      `INSERT INTO ${this.table("ops_command")}
         (command_id, actor, payload_hash, action, reason, before, status)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending')
       ON CONFLICT (command_id) DO NOTHING
       RETURNING command_id, actor, payload_hash, action, reason, before, after, status, created_at, finished_at`,
      [input.command_id, input.actor, input.payload_hash, input.action, input.reason, input.before === null ? null : JSON.stringify(input.before)],
    );
    if (inserted.rows[0] !== undefined) return { conflict: false, row: this.mapCommand(inserted.rows[0]) };
    const existing = await this.query(
      `SELECT command_id, actor, payload_hash, action, reason, before, after, status, created_at, finished_at
       FROM ${this.table("ops_command")} WHERE command_id = $1`,
      [input.command_id],
    );
    const prev = existing.rows[0];
    if (prev === undefined) throw new Error("command insert conflict but row missing");
    const same = String(prev.actor) === input.actor && String(prev.payload_hash) === input.payload_hash;
    return { conflict: !same, row: this.mapCommand(prev) };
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

  async hasRecentTestDelivery(actor: string, since: Date): Promise<boolean> {
    const result = await this.query(
      `SELECT 1 FROM ${this.table("ops_command")}
       WHERE action = 'test_delivery' AND actor = $1 AND created_at >= $2 LIMIT 1`,
      [actor, since],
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

  async listRecentAttemptOutcomes(since: Date): Promise<Array<{ node: CollectorNode; provider: string; finished_at: Date; result_class: string }>> {
    const result = await this.query(
      `SELECT a.node, t.provider, a.finished_at, a.result_class
       FROM ${this.table("collector_attempt")} a
       JOIN ${this.table("collector_task")} t ON t.request_id = a.request_id
       WHERE a.finished_at >= $1 AND a.finished_at IS NOT NULL`,
      [since],
    );
    return result.rows.map((row) => ({
      node: row.node === "C" ? "C" : "B",
      provider: String(row.provider),
      finished_at: asDate(row.finished_at),
      result_class: String(row.result_class ?? ""),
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

  async setEligibilityState(matchId: string, state: "clear" | "pending" | "applying", evidenceVersion?: number): Promise<void> {
    await this.withTransaction(async (tx) => {
      const initial = await tx.query(
        `SELECT document->>'canonical_match_id' AS canonical FROM ${tx.collectionTable("matches")} WHERE document->>'match_id' = $1`,
        [matchId],
      );
      const canonical = initial.rows[0]?.canonical ? String(initial.rows[0].canonical) : matchId;
      const locked = await tx.query(
        `SELECT _id FROM ${tx.collectionTable("matches")}
         WHERE document->>'match_id' = $1
            OR COALESCE(document->>'canonical_match_id', document->>'match_id') = $2
         ORDER BY _id FOR UPDATE`,
        [matchId, canonical],
      );
      for (const row of locked.rows) {
        await tx.query(
          `UPDATE ${tx.collectionTable("matches")}
           SET document = document || jsonb_build_object(
             'eligibility_state', $2::text,
             'evidence_version', COALESCE($3::int, (document->>'evidence_version')::int),
             'updated_at', now()
           )
           WHERE _id = $1`,
          [row._id, state, evidenceVersion ?? null],
        );
      }
    });
  }

  async getCommand(commandId: string): Promise<OpsCommandRow | null> {
    const result = await this.query(
      `SELECT command_id, actor, payload_hash, action, reason, before, after, status, created_at, finished_at
       FROM ${this.table("ops_command")} WHERE command_id = $1`,
      [commandId],
    );
    return result.rows[0] === undefined ? null : this.mapCommand(result.rows[0]);
  }

  async listHistory(kind: string, limit: number, cursor?: string | null): Promise<Array<Record<string, unknown>>> {
    if (kind === "command") {
      const result = await this.query(
        `SELECT command_id, actor, action, reason, status, created_at, finished_at
         FROM ${this.table("ops_command")}
         ${cursor ? "WHERE created_at < $2" : ""}
         ORDER BY created_at DESC, command_id DESC LIMIT $1`,
        cursor ? [limit, new Date(cursor)] : [limit],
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
         ${cursor ? "WHERE created_at < $2" : ""}
         ORDER BY created_at DESC, version DESC LIMIT $1`,
        cursor ? [limit, new Date(cursor)] : [limit],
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
         ${cursor ? "WHERE opened_at < $2" : ""}
         ORDER BY opened_at DESC, event_id DESC LIMIT $1`,
        cursor ? [limit, new Date(cursor)] : [limit],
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
        `SELECT event_id, phase_seq, channel, status, tries, next_at, accepted_at, redacted_error
         FROM ${this.table("ops_delivery")}
         ${cursor ? "WHERE next_at < $2" : ""}
         ORDER BY next_at DESC LIMIT $1`,
        cursor ? [limit, new Date(cursor)] : [limit],
      );
      return result.rows.map((row) => ({
        id: `${String(row.event_id)}:${Number(row.phase_seq)}:${String(row.channel)}`,
        event_id: String(row.event_id),
        phase_seq: Number(row.phase_seq),
        channel: String(row.channel),
        status: String(row.status),
        tries: Number(row.tries),
        next_at: asDate(row.next_at).toISOString(),
        accepted_at: asDateOrNull(row.accepted_at)?.toISOString() ?? null,
        error: row.redacted_error === null ? null : parseJson<Record<string, unknown>>(row.redacted_error, {}),
      }));
    }
    return [];
  }

  async setSourceState(node: CollectorNode, source: string, enabled: boolean, until: Date | null, actor: string, reason: string): Promise<void> {
    const state: NodeHealthState = enabled ? "unknown" : "disabled";
    await this.query(
      `INSERT INTO ${this.table("ops_health")} (node, scope, state, seq, observed_at, failure_count, blocked_until, last_error)
       VALUES ($1, $2, $3, 1, now(), 0, $4, $5::jsonb)
       ON CONFLICT (node, scope) DO UPDATE SET state = EXCLUDED.state, seq = ${this.table("ops_health")}.seq + 1,
         observed_at = now(), blocked_until = EXCLUDED.blocked_until, last_error = EXCLUDED.last_error`,
      [node, `source:${source}`, state, enabled ? null : until, JSON.stringify({ actor, reason })],
    );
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
      `SELECT event_id, phase_seq, channel, delivery_id, destination_ref, status, lease_owner, lease_until, next_at, tries, accepted_at, redacted_error
       FROM ${this.table("ops_delivery")} ORDER BY next_at DESC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      event_id: String(row.event_id),
      phase_seq: Number(row.phase_seq),
      channel: row.channel === "email" ? "email" : "telegram",
      delivery_id: String(row.delivery_id),
      destination_ref: String(row.destination_ref),
      status: String(row.status) as OpsDeliveryRow["status"],
      lease_owner: row.lease_owner === null ? null : String(row.lease_owner),
      lease_until: asDateOrNull(row.lease_until),
      next_at: asDate(row.next_at),
      tries: Number(row.tries),
      accepted_at: asDateOrNull(row.accepted_at),
      redacted_error: row.redacted_error === null ? null : parseJson<Record<string, unknown>>(row.redacted_error, {}),
    }));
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

  async listStaleLiveMatches(now: Date): Promise<Array<{ match_id: string; last_valid_observed_at: Date | null; freshness_since: Date | null }>> {
    const result = await this.query(
      `SELECT document->>'match_id' AS match_id,
              document->>'last_valid_observed_at' AS last_valid_observed_at,
              document->>'last_request_at' AS last_request_at
       FROM ${this.collectionTable("matches")}
       WHERE document->>'match_status' IN ('live','halftime')
       LIMIT 500`,
    );
    return result.rows.map((row) => ({
      match_id: String(row.match_id),
      last_valid_observed_at: row.last_valid_observed_at === null ? null : asDate(row.last_valid_observed_at),
      freshness_since: row.last_request_at === null ? null : asDate(row.last_request_at),
    }));
  }

  async clearTrial(node: string, trialId: string): Promise<void> {
    await this.query(
      `UPDATE ${this.table("ops_health")} SET trial_id = NULL WHERE node = $1 AND trial_id = $2`,
      [node, trialId],
    );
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
    evidence_version?: number;
    cancelled_count?: number;
    restored_count?: number;
    affected_user_ids?: string[];
    period_key?: string | null;
    supplemental_prediction_ids?: string[];
  }> {
    const header = await this.withTransaction(async (tx) => {
      const initialRows = await tx.query(
        `SELECT _id, document FROM ${tx.collectionTable("matches")} WHERE document->>'match_id' = $1`,
        [input.match_id],
      );
      if (initialRows.rows[0] === undefined) return { ok: false as const, error: "MATCH_NOT_FOUND" };
      const initialDoc = parseJson<Record<string, unknown>>(initialRows.rows[0].document, {});
      const canonicalId = String(initialDoc.canonical_match_id ?? initialDoc.match_id ?? input.match_id);
      const related = await tx.query(
        `SELECT _id, document FROM ${tx.collectionTable("matches")}
         WHERE document->>'match_id' = $1
            OR COALESCE(document->>'canonical_match_id', document->>'match_id') = $2
         ORDER BY _id FOR UPDATE`,
        [input.match_id, canonicalId],
      );
      const matchRow = related.rows.find((row) => parseJson<Record<string, unknown>>(row.document, {}).match_id === input.match_id) ?? related.rows[0];
      if (matchRow === undefined) return { ok: false as const, error: "MATCH_NOT_FOUND" };
      const doc = parseJson<Record<string, unknown>>(matchRow.document, {});
      const currentVersion = Number(doc.evidence_version ?? 0);
      const matchSettled = Number(doc.result_version ?? 0) > 0 || doc.settlement_status === "settled";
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
        return { ok: true as const, nextVersion: currentVersion, canonicalId, matchSettled, periodKey };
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
      return { ok: true as const, nextVersion, canonicalId, matchSettled, periodKey };
    });
    if (!header.ok) return header;

    const predRows = await this.query(
      `SELECT _id, document->>'prediction_id' AS prediction_id
       FROM ${this.collectionTable("predictions")}
       WHERE COALESCE(document->>'canonical_match_id', document->>'match_id') = $1
       ORDER BY document->>'prediction_id'`,
      [header.canonicalId],
    );
    let cancelled = 0;
    let restored = 0;
    const affectedUsers = new Set<string>();
    for (let offset = 0; offset < predRows.rows.length; offset += 100) {
      const batchIds = predRows.rows.slice(offset, offset + 100).map((row) => String(row._id));
      const counts = await this.withTransaction(async (tx) => {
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
          const shouldCancel = submittedAt.getTime() >= input.actual_start_at.getTime();
          const alreadyCancelled = pred.eligibility === "cancelled_early_start";
          const applied = Number(pred.applied_result_version ?? 0) > 0;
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
            if (applied) {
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
            evidence_version: header.nextVersion,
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
              String(pred.prediction_id), header.nextVersion,
              String(pred.eligibility ?? "valid"), nextEligibility,
              pred.applied_result_version === undefined ? null : Number(pred.applied_result_version),
              oldScore, hitDelta, validDelta, pointsDelta, input.operator, input.reason, input.now,
            ],
          );
          if (adjustmentInserted.rows.length === 0) continue;
          if (nextEligibility === "cancelled_early_start") batchCancelled += 1;
          else batchRestored += 1;
          const userId = String(pred.user_id);
          batchUsers.add(userId);
          if (applied) {
            const userRows = await tx.query(
              `SELECT _id, document FROM ${tx.collectionTable("users")} WHERE document->>'user_id' = $1 FOR UPDATE`,
              [userId],
            );
            const userRow = userRows.rows[0];
            if (userRow !== undefined) {
              const userDoc = parseJson<Record<string, unknown>>(userRow.document, {});
              const nextUser = {
                ...userDoc,
                career_points: Math.max(0, Number(userDoc.career_points ?? 0) + pointsDelta),
                career_valid_predictions: Math.max(0, Number(userDoc.career_valid_predictions ?? 0) + validDelta),
                career_wdl_hits: Math.max(0, Number(userDoc.career_wdl_hits ?? 0) + (wdlHit ? (nextEligibility === "cancelled_early_start" ? -1 : 1) : 0)),
                career_exact_hits: Math.max(0, Number(userDoc.career_exact_hits ?? 0) + (exactHit ? (nextEligibility === "cancelled_early_start" ? -1 : 1) : 0)),
                updated_at: input.now.toISOString(),
              };
              await tx.query(
                `UPDATE ${tx.collectionTable("users")} SET document = $2::jsonb WHERE _id = $1`,
                [userRow._id, JSON.stringify(nextUser)],
              );
            }
          }
        }
        return { cancelled: batchCancelled, restored: batchRestored, users: [...batchUsers] };
      });
      cancelled += counts.cancelled;
      restored += counts.restored;
      for (const userId of counts.users) affectedUsers.add(userId);
    }

    let supplemental: string[] = [];
    if (header.matchSettled && predRows.rows.length > 0) {
      const predictionIds = predRows.rows.map((row) => String(row.prediction_id ?? "")).filter((id) => id.length > 0);
      if (predictionIds.length > 0) {
        const found = await this.query(
          `SELECT prediction_id::text AS prediction_id
           FROM ${this.table("prediction_adjustment")}
           WHERE evidence_version = $1
             AND before_eligibility = 'cancelled_early_start'
             AND after_eligibility = 'valid'
             AND COALESCE(applied_result_version, 0) = 0
             AND prediction_id = ANY($2::uuid[])`,
          [header.nextVersion, predictionIds],
        );
        supplemental = found.rows.map((row) => String(row.prediction_id));
      }
    }
    return {
      ok: true,
      evidence_version: header.nextVersion,
      cancelled_count: cancelled,
      restored_count: restored,
      affected_user_ids: [...affectedUsers],
      period_key: header.periodKey,
      supplemental_prediction_ids: supplemental,
    };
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
