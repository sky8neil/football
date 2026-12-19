import { COLLECTION_DEFINITIONS, type FieldType } from "../schema/collections.js";
import { QUERY_INDEXES, UNIQUE_INDEXES } from "../schema/indexes.js";
import { cloudBaseCollectionName } from "./cloudbase-db.js";

export const AUTH_SESSIONS_TABLE = "auth_sessions" as const;
export const ADMIN_LOGIN_CONSUMED_JTIS_TABLE = "admin_login_consumed_jtis" as const;
export const JSONB_UTC_TIMESTAMPTZ_FUNCTION = "jsonb_utc_timestamptz" as const;

const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function quoteIdent(value: string): string {
  if (!IDENT.test(value)) throw new Error(`invalid SQL identifier: ${value}`);
  return `"${value.replaceAll('"', '""')}"`;
}

export function qualifiedTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function fieldType(collection: string, field: string): FieldType | undefined {
  return COLLECTION_DEFINITIONS.find((item) => item.collection === collection)?.fields[field]?.type;
}

function jsonText(field: string, alias = "document"): string {
  return `(${alias} ->> ${literal(field)})`;
}

function utcTimestamptzCall(schema: string, text: string): string {
  return `${qualifiedTable(schema, JSONB_UTC_TIMESTAMPTZ_FUNCTION)}(${text})`;
}

export function postgresDocumentFieldExpr(
  schema: string,
  collection: string,
  field: string,
  alias = "document",
): string {
  if ((collection === "predictions" || collection === "matches") && field === "canonical_match_id") {
    return `COALESCE(${jsonText(field, alias)}, ${jsonText("match_id", alias)})`;
  }
  const type = fieldType(collection, field);
  const text = jsonText(field, alias);
  if (type === "date") return utcTimestamptzCall(schema, text);
  if (type === "int") return `(${text})::numeric`;
  if (type === "bool") return `(${text})::boolean`;
  return text;
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function parseIndexField(raw: string): { field: string; desc: boolean } {
  if (raw.endsWith(":desc")) return { field: raw.slice(0, -":desc".length), desc: true };
  return { field: raw, desc: false };
}

export interface PostgresIndexPlan {
  logical: string;
  table: string;
  name: string;
  unique: boolean;
  sql: string;
}

export interface PostgresTablePlan {
  logical: string;
  table: string;
  sql: string;
}

export interface PostgresColumnExpectation {
  name: string;
  notNull: boolean;
}

export interface PostgresCheckExpectation {
  table: string;
  name: string;
  definition: string;
}

export interface PostgresColumnMigration {
  table: string;
  column: string;
  sql: string;
  repair?: "constraint" | "drop_not_null";
  constraint?: string;
}

export interface PostgresFunctionPlan {
  name: string;
  sql: string;
}

export interface PostgresSchemaPlan {
  schema: string;
  namespace: string;
  functions: PostgresFunctionPlan[];
  tables: PostgresTablePlan[];
  indexes: PostgresIndexPlan[];
  authSessions: {
    table: string;
    sql: string;
    indexes: PostgresIndexPlan[];
  };
  adminLoginConsumedJtis: {
    table: string;
    sql: string;
    indexes: PostgresIndexPlan[];
  };
  opsTables: PostgresTablePlan[];
  opsIndexes: PostgresIndexPlan[];
  opsMigrations: PostgresColumnMigration[];
}

function collectionTableSql(schema: string, table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${qualifiedTable(schema, table)} (_id text PRIMARY KEY, document jsonb NOT NULL)`;
}

function utcTimestamptzFunctionSql(schema: string): string {
  return [
    `CREATE OR REPLACE FUNCTION ${qualifiedTable(schema, JSONB_UTC_TIMESTAMPTZ_FUNCTION)}(value text)`,
    "RETURNS timestamptz",
    "LANGUAGE sql",
    "IMMUTABLE",
    "STRICT",
    "PARALLEL SAFE",
    "SET timezone TO 'UTC'",
    `AS $jsonb_utc_timestamptz$ SELECT $1::timestamptz $jsonb_utc_timestamptz$`,
  ].join(" ");
}

function indexSql(
  schema: string,
  table: string,
  collection: string,
  name: string,
  fields: readonly string[],
  unique: boolean,
): string {
  const expressions = fields.map((raw) => {
    const parsed = parseIndexField(raw);
    if (fieldType(collection, parsed.field) === undefined) {
      throw new Error(`index field not in collection schema: ${collection}.${parsed.field}`);
    }
    const expr = `(${postgresDocumentFieldExpr(schema, collection, parsed.field)})`;
    return parsed.desc ? `${expr} DESC` : expr;
  });
  const uniqueSql = unique ? "UNIQUE " : "";
  return `CREATE ${uniqueSql}INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${qualifiedTable(schema, table)} (${expressions.join(", ")})`;
}

export function buildPostgresSchemaPlan(namespace: string, schema: string): PostgresSchemaPlan {
  const tables = COLLECTION_DEFINITIONS.map((definition) => {
    const table = cloudBaseCollectionName(namespace, definition.collection);
    return {
      logical: definition.collection,
      table,
      sql: collectionTableSql(schema, table),
    };
  });
  const indexes = [...UNIQUE_INDEXES, ...QUERY_INDEXES].map((index) => {
    const table = cloudBaseCollectionName(namespace, index.collection);
    return {
      logical: index.collection,
      table,
      name: index.name,
      unique: index.unique,
      sql: indexSql(schema, table, index.collection, index.name, index.fields, index.unique),
    };
  });
  const authTable = AUTH_SESSIONS_TABLE;
  const authIndexes: PostgresIndexPlan[] = [
    {
      logical: AUTH_SESSIONS_TABLE,
      table: authTable,
      name: "ix_auth_sessions_expires_at",
      unique: false,
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent("ix_auth_sessions_expires_at")} ON ${qualifiedTable(schema, authTable)} (expires_at)`,
    },
    {
      logical: AUTH_SESSIONS_TABLE,
      table: authTable,
      name: "ix_auth_sessions_openid",
      unique: false,
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent("ix_auth_sessions_openid")} ON ${qualifiedTable(schema, authTable)} (openid)`,
    },
  ];
  const opsTables = buildOpsTablePlans(schema);
  const opsIndexes = buildOpsIndexPlans(schema);
  const opsMigrations = buildOpsColumnMigrations(schema);
  const jtiTable = ADMIN_LOGIN_CONSUMED_JTIS_TABLE;
  const jtiIndexes: PostgresIndexPlan[] = [
    {
      logical: ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
      table: jtiTable,
      name: "ix_admin_login_consumed_jtis_expires_at",
      unique: false,
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdent("ix_admin_login_consumed_jtis_expires_at")} ON ${qualifiedTable(schema, jtiTable)} (expires_at)`,
    },
  ];
  return {
    schema,
    namespace,
    functions: [
      {
        name: JSONB_UTC_TIMESTAMPTZ_FUNCTION,
        sql: utcTimestamptzFunctionSql(schema),
      },
    ],
    tables,
    indexes,
    authSessions: {
      table: authTable,
      sql: `CREATE TABLE IF NOT EXISTS ${qualifiedTable(schema, authTable)} (token text PRIMARY KEY, openid text NOT NULL, expires_at timestamptz NOT NULL)`,
      indexes: authIndexes,
    },
    adminLoginConsumedJtis: {
      table: jtiTable,
      sql: `CREATE TABLE IF NOT EXISTS ${qualifiedTable(schema, jtiTable)} (jti text PRIMARY KEY, expires_at timestamptz NOT NULL)`,
      indexes: jtiIndexes,
    },
    opsTables,
    opsIndexes,
    opsMigrations,
  };
}

/** 方案二运维与采集专用关系表（同 schema 命名空间）。 */
function buildOpsTablePlans(schema: string): PostgresTablePlan[] {
  const defs: Array<{ logical: string; columns: string; extra?: string }> = [
    { logical: "ops_config", columns: `version bigint PRIMARY KEY, body jsonb NOT NULL, actor text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()` },
    { logical: "ops_route", columns: `singleton smallint PRIMARY KEY DEFAULT 1 CHECK (singleton = 1), config_version bigint NOT NULL, epoch bigint NOT NULL, active_node text NOT NULL CHECK (active_node IN ('B','C')), mode text NOT NULL CHECK (mode IN ('auto','prefer_b','prefer_c')), switched_at timestamptz NOT NULL, lease_owner text, lease_until timestamptz, drill_state jsonb CHECK (drill_state IS NULL OR (jsonb_typeof(drill_state) = 'object' AND drill_state ?& ARRAY['command_id','actor','prev_mode','prev_node','prev_epoch','drill_epoch','started_at','until']))` },
    { logical: "ops_health", columns: `node text NOT NULL, scope text NOT NULL, state text NOT NULL CHECK (state IN ('healthy','suspect','isolated','unknown','disabled','config_mismatch','cooldown')), seq bigint NOT NULL DEFAULT 0, observed_at timestamptz NOT NULL, healthy_since timestamptz, failure_count integer NOT NULL DEFAULT 0, consecutive_successes integer NOT NULL DEFAULT 0, blocked_until timestamptz, trial_id text, trial_lease_until timestamptz, trial_lease_owner text, last_success timestamptz, last_error jsonb, slow_mode boolean NOT NULL DEFAULT false, slow_trial_ok boolean NOT NULL DEFAULT false, slow_success_count integer NOT NULL DEFAULT 0, slow_task_verified boolean NOT NULL DEFAULT false, slow_lease_until timestamptz, slow_lease_owner text, c_validation_due boolean NOT NULL DEFAULT false, c_validation_claimed_at timestamptz, last_isolated_at timestamptz, last_hang_attempt_id uuid, manual_state text, manual_blocked_until timestamptz, c_validation_token text, c_validation_lease_until timestamptz, PRIMARY KEY (node, scope)` },
    { logical: "collector_task", columns: `request_id uuid PRIMARY KEY, job text NOT NULL, provider text NOT NULL, query_hash text NOT NULL, scheduled_at timestamptz NOT NULL, batch_id uuid NOT NULL, start_page integer NOT NULL DEFAULT 1, config_version bigint NOT NULL, deadline timestamptz NOT NULL, active_attempt uuid, state text NOT NULL CHECK (state IN ('queued','dispatched','collected','applied','deferred','expired','failed')), result_digest text, result_payload jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (job, provider, query_hash, scheduled_at, batch_id, start_page)` },
    { logical: "collector_attempt", columns: `request_id uuid NOT NULL REFERENCES ${qualifiedTable(schema, "collector_task")}(request_id) ON DELETE CASCADE, ordinal integer NOT NULL CHECK (ordinal IN (1,2)), attempt_id uuid NOT NULL UNIQUE, node text NOT NULL, key_ref text, quota_window jsonb, reserved integer NOT NULL DEFAULT 0, known_used integer, result_class text, execution text, end_reason text, timed_out boolean NOT NULL DEFAULT false, started_at timestamptz NOT NULL, finished_at timestamptz, reconciled_at timestamptz, current_page_no integer NOT NULL DEFAULT 1, page_in_flight boolean NOT NULL DEFAULT false, page_sent_at timestamptz, PRIMARY KEY (request_id, ordinal)` },
    { logical: "ops_event", columns: `event_id uuid PRIMARY KEY, kind text NOT NULL, target text NOT NULL, phase text NOT NULL, phase_seq integer NOT NULL DEFAULT 1, severity text NOT NULL CHECK (severity IN ('info','warning','error','critical')), opened_at timestamptz NOT NULL, resolved_at timestamptz, summary jsonb NOT NULL` },
    { logical: "ops_delivery", columns: `event_id uuid NOT NULL REFERENCES ${qualifiedTable(schema, "ops_event")}(event_id) ON DELETE CASCADE, phase_seq integer NOT NULL, channel text NOT NULL CHECK (channel IN ('email','telegram')), delivery_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), destination_ref text NOT NULL, status text NOT NULL CHECK (status IN ('pending','leased','sent','failed','accepted','exhausted')), lease_owner text, lease_until timestamptz, lease_token text, next_at timestamptz NOT NULL, tries integer NOT NULL DEFAULT 0, accepted_at timestamptz, redacted_error jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (event_id, phase_seq, channel)` },
    { logical: "ops_command", columns: `command_id uuid PRIMARY KEY, actor text NOT NULL, payload_hash text NOT NULL, action text NOT NULL, reason text NOT NULL, before jsonb, after jsonb, status text NOT NULL CHECK (status IN ('pending','running','succeeded','failed','rolled_back')), created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, lease_owner text, lease_until timestamptz, claim_token text` },
    { logical: "collector_page", columns: `batch_id uuid NOT NULL, page_no integer NOT NULL, request_id uuid NOT NULL, query_hash text NOT NULL, node text NOT NULL, key_ref text, cursor_scope text, next_cursor text, verified_rows jsonb NOT NULL, digest text NOT NULL, expires_at timestamptz NOT NULL, mapping_version text, PRIMARY KEY (batch_id, page_no)` },
    { logical: "ops_process", columns: `node text NOT NULL, role text NOT NULL, instance_id text NOT NULL, boot_id uuid NOT NULL, heartbeat_at timestamptz NOT NULL, applied_version bigint, next_wake_at timestamptz, tick_started_at timestamptz, build text, protocol integer, config_digest text, clock_offset_ms integer, PRIMARY KEY (node, role, instance_id)` },
    { logical: "ops_key_binding", columns: `key_ref text NOT NULL, revision integer NOT NULL, expected_fingerprint text NOT NULL, activated_at timestamptz NOT NULL, operator text NOT NULL, active boolean NOT NULL DEFAULT true, PRIMARY KEY (key_ref, revision)` },
    { logical: "prediction_risk", columns: `match_id uuid NOT NULL, window_id uuid NOT NULL, opened_at timestamptz NOT NULL, original_deadline_at timestamptz NOT NULL, closed_at timestamptz, PRIMARY KEY (match_id, window_id)` },
    { logical: "ops_daily", columns: `report_date date PRIMARY KEY, event_id uuid NOT NULL UNIQUE REFERENCES ${qualifiedTable(schema, "ops_event")}(event_id), snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()` },
    { logical: "backup_status", columns: `target text PRIMARY KEY CHECK (target IN ('local','cn','overseas')), enabled boolean NOT NULL DEFAULT false, base_id text, timeline integer, wal_end_lsn text, recoverable_at timestamptz, verified_at timestamptz, last_error jsonb, bytes bigint, manifest_snapshot_id text, verified_manifest_snapshot_id text, candidate_base_id text, candidate_base_snapshot_id text, candidate_timeline integer, candidate_bytes bigint, stage_errors jsonb NOT NULL DEFAULT '{}'::jsonb, published_marker_id bigint, previous_base_id text, previous_manifest_snapshot_id text, previous_wal_snapshot_id text, previous_marker_id bigint, previous_timeline integer, base_snapshot_id text, wal_snapshot_id text, published_index_json jsonb, index_export_pending boolean NOT NULL DEFAULT false, verifying_manifest_snapshot_id text, verifying_started_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()` },
    { logical: "kickoff_evidence", columns: `match_id uuid NOT NULL, version integer NOT NULL, actual_start_at timestamptz NOT NULL, timezone text NOT NULL, source text NOT NULL, evidence_ref text NOT NULL, reason text NOT NULL, operator text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (match_id, version)` },
    { logical: "backup_wal_marker", columns: `id bigserial PRIMARY KEY, committed_at timestamptz NOT NULL, lsn text, restore_point_name text, recovery_target_type text, recovery_target_value text, published_at timestamptz` },
    { logical: "collector_result", columns: `result_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL, attempt_id uuid NOT NULL, job text NOT NULL, provider text NOT NULL, query_hash text NOT NULL, payload jsonb NOT NULL, digest text NOT NULL, config_version bigint NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL, state text NOT NULL CHECK (state IN ('collected','applied','expired','discarded')), collected_at timestamptz NOT NULL DEFAULT now(), applied_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), consumer text, observed_at timestamptz, job_type text, season_id text, mapping_version text, match_version integer, manifest jsonb, normalized_digest text, replayable boolean NOT NULL DEFAULT true, UNIQUE (request_id, attempt_id)` },
    { logical: "collector_quota_handle", columns: `handle_id uuid PRIMARY KEY, attempt_id uuid, source_id text NOT NULL, key_ref text, job text, buckets jsonb NOT NULL DEFAULT '[]'::jsonb, reserved integer NOT NULL, known_used integer, settled boolean NOT NULL DEFAULT false, settlement_state text, created_at timestamptz NOT NULL DEFAULT now(), settled_at timestamptz` },
    { logical: "prediction_adjustment", columns: `prediction_id uuid NOT NULL, evidence_version integer NOT NULL, before_eligibility text NOT NULL, after_eligibility text NOT NULL, applied_result_version integer, old_score integer NOT NULL DEFAULT 0, hit_delta integer NOT NULL DEFAULT 0, valid_delta integer NOT NULL DEFAULT 0, points_delta integer NOT NULL DEFAULT 0, operator text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (prediction_id, evidence_version)` },
    { logical: "collector_consumption_item", columns: `request_id uuid NOT NULL, attempt_id uuid NOT NULL, consumer text NOT NULL, target_id text NOT NULL, canonical_match_id text, match_basis jsonb, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','skipped')), skip_reason text, job_type text, season_id text, source_request_id uuid, source_attempt_id uuid, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, PRIMARY KEY (request_id, attempt_id, consumer, target_id)` },
    { logical: "kickoff_followup_job", columns: `canonical_match_id text NOT NULL, evidence_version integer NOT NULL, match_id text NOT NULL, actual_start_at timestamptz NOT NULL, actor text NOT NULL, source text NOT NULL, timezone text NOT NULL, reason text NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','completed','superseded','failed')), lease_owner text, lease_until timestamptz, last_error text, cancelled_count integer NOT NULL DEFAULT 0, affected_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, PRIMARY KEY (canonical_match_id, evidence_version)` },
    { logical: "collector_due_poll_pair", columns: `poll_batch_id uuid NOT NULL, canonical_match_id text NOT NULL, match_id text NOT NULL, league_id text NOT NULL, kickoff_at timestamptz NOT NULL, primary_request_id uuid, primary_attempt_id uuid, primary_role text NOT NULL DEFAULT 'primary', primary_status text NOT NULL DEFAULT 'not_requested' CHECK (primary_status IN ('not_requested','pending','empty','failed','succeeded')), fallback_request_id uuid, fallback_attempt_id uuid, fallback_role text NOT NULL DEFAULT 'fallback', fallback_status text NOT NULL DEFAULT 'not_requested' CHECK (fallback_status IN ('not_requested','pending','empty','failed','succeeded')), fallback_source_id text, fallback_source_priority integer, next_fallback_sources jsonb NOT NULL DEFAULT '[]'::jsonb, fallback_attempts jsonb NOT NULL DEFAULT '[]'::jsonb, awaiting_fallback boolean NOT NULL DEFAULT false, consumed boolean NOT NULL DEFAULT false, deadline_at timestamptz, observed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (poll_batch_id, canonical_match_id)` },
    { logical: "collector_recovery_task", columns: `recovery_id uuid PRIMARY KEY, source_request_id uuid NOT NULL, source_attempt_id uuid NOT NULL, consumer text NOT NULL, business_lock_key text NOT NULL, producer_lease_owner text, producer_lease_generation text, observed_at timestamptz NOT NULL, payload_expires_at timestamptz NOT NULL, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','recovered','closed','expired')), close_reason text, recovery_request_id uuid, recovery_attempt_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz, UNIQUE (source_request_id, source_attempt_id, consumer)` },
  ];
  return defs.map((item) => ({
    logical: item.logical,
    table: item.logical,
    sql: `CREATE TABLE IF NOT EXISTS ${qualifiedTable(schema, item.logical)} (${item.columns})`,
  }));
}

function buildOpsColumnMigrations(schema: string): PostgresColumnMigration[] {
  const defs: Array<{ table: string; column: string; definition: string }> = [
    { table: "ops_health", column: "trial_lease_until", definition: "timestamptz" },
    { table: "ops_health", column: "trial_lease_owner", definition: "text" },
    { table: "ops_health", column: "slow_success_count", definition: "integer NOT NULL DEFAULT 0" },
    { table: "ops_health", column: "slow_task_verified", definition: "boolean NOT NULL DEFAULT false" },
    { table: "ops_health", column: "slow_lease_until", definition: "timestamptz" },
    { table: "ops_health", column: "slow_lease_owner", definition: "text" },
    { table: "ops_health", column: "c_validation_due", definition: "boolean NOT NULL DEFAULT false" },
    { table: "ops_health", column: "c_validation_claimed_at", definition: "timestamptz" },
    { table: "ops_health", column: "last_isolated_at", definition: "timestamptz" },
    { table: "ops_health", column: "last_hang_attempt_id", definition: "uuid" },
    { table: "ops_health", column: "manual_state", definition: "text" },
    { table: "ops_health", column: "manual_blocked_until", definition: "timestamptz" },
    { table: "ops_health", column: "c_validation_token", definition: "text" },
    { table: "ops_health", column: "c_validation_lease_until", definition: "timestamptz" },
    { table: "backup_status", column: "manifest_snapshot_id", definition: "text" },
    { table: "backup_status", column: "verified_manifest_snapshot_id", definition: "text" },
    { table: "backup_status", column: "candidate_base_id", definition: "text" },
    { table: "backup_status", column: "candidate_base_snapshot_id", definition: "text" },
    { table: "backup_status", column: "candidate_timeline", definition: "integer" },
    { table: "backup_status", column: "candidate_bytes", definition: "bigint" },
    { table: "backup_status", column: "stage_errors", definition: "jsonb NOT NULL DEFAULT '{}'::jsonb" },
    { table: "backup_wal_marker", column: "restore_point_name", definition: "text" },
    { table: "backup_wal_marker", column: "recovery_target_type", definition: "text" },
    { table: "backup_wal_marker", column: "recovery_target_value", definition: "text" },
    { table: "backup_wal_marker", column: "published_at", definition: "timestamptz" },
    { table: "collector_task", column: "result_payload", definition: "jsonb" },
    { table: "collector_attempt", column: "execution", definition: "text" },
    { table: "collector_attempt", column: "end_reason", definition: "text" },
    { table: "collector_attempt", column: "timed_out", definition: "boolean NOT NULL DEFAULT false" },
    { table: "collector_attempt", column: "current_page_no", definition: "integer NOT NULL DEFAULT 1" },
    { table: "collector_attempt", column: "page_in_flight", definition: "boolean NOT NULL DEFAULT false" },
    { table: "collector_attempt", column: "page_sent_at", definition: "timestamptz" },
    { table: "collector_page", column: "mapping_version", definition: "text" },
    { table: "backup_status", column: "published_marker_id", definition: "bigint" },
    { table: "backup_status", column: "previous_base_id", definition: "text" },
    { table: "backup_status", column: "previous_manifest_snapshot_id", definition: "text" },
    { table: "backup_status", column: "previous_wal_snapshot_id", definition: "text" },
    { table: "backup_status", column: "previous_marker_id", definition: "bigint" },
    { table: "backup_status", column: "previous_timeline", definition: "integer" },
    { table: "backup_status", column: "base_snapshot_id", definition: "text" },
    { table: "backup_status", column: "wal_snapshot_id", definition: "text" },
    { table: "backup_status", column: "published_index_json", definition: "jsonb" },
    { table: "backup_status", column: "index_export_pending", definition: "boolean NOT NULL DEFAULT false" },
    { table: "backup_status", column: "verifying_manifest_snapshot_id", definition: "text" },
    { table: "backup_status", column: "verifying_started_at", definition: "timestamptz" },
    { table: "ops_delivery", column: "created_at", definition: "timestamptz NOT NULL DEFAULT now()" },
    { table: "ops_delivery", column: "lease_token", definition: "text" },
    { table: "ops_command", column: "claim_token", definition: "text" },
    { table: "collector_result", column: "consumer", definition: "text" },
    { table: "collector_result", column: "observed_at", definition: "timestamptz" },
    { table: "collector_result", column: "job_type", definition: "text" },
    { table: "collector_result", column: "season_id", definition: "text" },
    { table: "collector_result", column: "mapping_version", definition: "text" },
    { table: "collector_result", column: "match_version", definition: "integer" },
    { table: "collector_result", column: "manifest", definition: "jsonb" },
    { table: "collector_result", column: "normalized_digest", definition: "text" },
    { table: "collector_result", column: "replayable", definition: "boolean NOT NULL DEFAULT true" },
    { table: "kickoff_followup_job", column: "cancelled_count", definition: "integer NOT NULL DEFAULT 0" },
    { table: "kickoff_followup_job", column: "affected_user_ids", definition: "jsonb NOT NULL DEFAULT '[]'::jsonb" },
    { table: "collector_consumption_item", column: "job_type", definition: "text" },
    { table: "collector_consumption_item", column: "season_id", definition: "text" },
    { table: "collector_consumption_item", column: "source_request_id", definition: "uuid" },
    { table: "collector_consumption_item", column: "source_attempt_id", definition: "uuid" },
    { table: "collector_due_poll_pair", column: "fallback_source_id", definition: "text" },
    { table: "collector_due_poll_pair", column: "fallback_source_priority", definition: "integer" },
    { table: "collector_due_poll_pair", column: "next_fallback_sources", definition: "jsonb NOT NULL DEFAULT '[]'::jsonb" },
    { table: "collector_due_poll_pair", column: "fallback_attempts", definition: "jsonb NOT NULL DEFAULT '[]'::jsonb" },
  ];
  const migrations: PostgresColumnMigration[] = defs.map((item) => ({
    table: item.table,
    column: item.column,
    sql: `ALTER TABLE ${qualifiedTable(schema, item.table)} ADD COLUMN IF NOT EXISTS ${quoteIdent(item.column)} ${item.definition}`,
  }));
  const backup = qualifiedTable(schema, "backup_status");
  const task = qualifiedTable(schema, "collector_task");
  const marker = qualifiedTable(schema, "backup_wal_marker");
  migrations.push(
    {
      table: "backup_status",
      column: "backup_status_target_check",
      repair: "constraint",
      constraint: "backup_status_target_check",
      sql: `ALTER TABLE ${backup} DROP CONSTRAINT IF EXISTS backup_status_target_check`,
    },
    {
      table: "backup_status",
      column: "backup_status_target_check_add",
      repair: "constraint",
      constraint: "backup_status_target_check",
      sql: `ALTER TABLE ${backup} ADD CONSTRAINT backup_status_target_check CHECK (target IN ('local','cn','overseas'))`,
    },
    {
      table: "collector_task",
      column: "collector_task_state_check",
      repair: "constraint",
      constraint: "collector_task_state_check",
      sql: `ALTER TABLE ${task} DROP CONSTRAINT IF EXISTS collector_task_state_check`,
    },
    {
      table: "collector_task",
      column: "collector_task_state_check_add",
      repair: "constraint",
      constraint: "collector_task_state_check",
      sql: `ALTER TABLE ${task} ADD CONSTRAINT collector_task_state_check CHECK (state IN ('queued','dispatched','collected','applied','deferred','expired','failed'))`,
    },
    {
      table: "backup_wal_marker",
      column: "lsn",
      repair: "drop_not_null",
      sql: `ALTER TABLE ${marker} ALTER COLUMN lsn DROP NOT NULL`,
    },
  );
  return migrations;
}

function buildOpsIndexPlans(schema: string): PostgresIndexPlan[] {
  const mk = (logical: string, name: string, unique: boolean, columns: string, where?: string): PostgresIndexPlan => ({
    logical,
    table: logical,
    name,
    unique,
    sql: `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${qualifiedTable(schema, logical)} (${columns})${where === undefined ? "" : ` WHERE ${where}`}`,
  });
  return [
    mk("collector_task", "ix_collector_task_state_deadline", false, "state, deadline"),
    mk("collector_attempt", "ix_collector_attempt_node_started", false, "node, started_at DESC"),
    mk("ops_health", "ix_ops_health_state", false, "state, observed_at DESC"),
    mk("ops_event", "ix_ops_event_kind_target_open", true, "kind, target", "resolved_at IS NULL"),
    mk("ops_delivery", "ix_ops_delivery_due", false, "next_at", "status IN ('pending','leased','failed')"),
    mk("ops_command", "ix_ops_command_created", false, "created_at DESC, command_id DESC"),
    mk("collector_page", "ix_collector_page_expires", false, "expires_at"),
    mk("ops_process", "ix_ops_process_heartbeat", false, "heartbeat_at DESC"),
    mk("ops_key_binding", "ix_ops_key_binding_active", true, "key_ref", "active"),
    mk("prediction_risk", "ix_prediction_risk_open", true, "match_id", "closed_at IS NULL"),
    mk("kickoff_evidence", "ix_kickoff_evidence_match_version", false, "match_id, version DESC"),
    mk("collector_result", "ix_collector_result_state_expires", false, "state, expires_at"),
    mk("collector_consumption_item", "ix_collector_consumption_item_request_attempt_status", false, "request_id, attempt_id, status"),
    mk("collector_consumption_item", "ix_collector_consumption_item_source_lookup", false, "source_request_id, source_attempt_id, consumer"),
    mk("kickoff_followup_job", "ix_kickoff_followup_job_status_lease", false, "status, lease_until", "status IN ('pending','running')"),
    mk("collector_due_poll_pair", "ix_collector_due_poll_pair_primary", false, "primary_request_id, primary_attempt_id"),
    mk("collector_due_poll_pair", "ix_collector_due_poll_pair_fallback", false, "fallback_request_id, fallback_attempt_id"),
    mk("collector_due_poll_pair", "ix_collector_due_poll_pair_pending", false, "consumed, deadline_at", "consumed = false"),
    mk("collector_recovery_task", "ix_collector_recovery_task_status_expires", false, "status, payload_expires_at"),
    mk("collector_recovery_task", "ix_collector_recovery_task_source", false, "source_request_id, source_attempt_id"),
  ];
}

export function postgresSchemaStatements(plan: PostgresSchemaPlan): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(plan.schema)}`,
    ...plan.functions.map((item) => item.sql),
    ...plan.tables.map((item) => item.sql),
    plan.authSessions.sql,
    plan.adminLoginConsumedJtis.sql,
    ...plan.indexes.map((item) => item.sql),
    ...plan.opsTables.map((item) => item.sql),
    ...plan.opsMigrations.map((item) => item.sql),
    ...plan.opsIndexes.map((item) => item.sql),
    ...plan.authSessions.indexes.map((item) => item.sql),
    ...plan.adminLoginConsumedJtis.indexes.map((item) => item.sql),
  ];
}

export interface PostgresQueryResult {
  rows: Array<Record<string, unknown>>;
  /** pg command 标签。自定义适配器可不提供；缺失时无法判定隐式回滚。 */
  command?: string;
  /** 受影响行数（如 DELETE / UPDATE）。 */
  rowCount?: number | null;
}

export type PostgresQueryFn = ((sql: string, params?: unknown[]) => Promise<PostgresQueryResult>) & {
  withSession?: <T>(fn: (query: PostgresQueryFn) => Promise<T>) => Promise<T>;
};

export interface PostgresSchemaInspection {
  schemaExists: boolean;
  tables: string[];
  indexes: string[];
  functions: string[];
  indexDefs?: Readonly<Record<string, string>>;
  columns?: Record<string, string[]>;
  constraints?: string[];
  constraintDefs?: Readonly<Record<string, string>>;
  tableConstraintDefs?: Readonly<Record<string, string>>;
  notNullColumns?: string[];
}

export interface PostgresSchemaObjects {
  schema: boolean;
  tables: string[];
  indexes: string[];
  functions: string[];
}

export interface PostgresIndexDrift {
  name: string;
  expected: string;
  actual: string;
}

export interface PostgresColumnDrift {
  table: string;
  column: string;
}

export interface PostgresNotNullDrift {
  table: string;
  column: string;
  expectedNotNull: boolean;
  actualNotNull: boolean;
}

export interface PostgresConstraintDrift {
  table: string;
  name: string;
  expected: string;
  actual: string | null;
}

export interface PostgresSchemaDiff {
  schema: string;
  namespace: string;
  inspected: boolean;
  expected: PostgresSchemaObjects;
  existing: PostgresSchemaObjects;
  pending: PostgresSchemaObjects;
  pendingMigrations: PostgresColumnMigration[];
  driftedIndexes: PostgresIndexDrift[];
  missingColumns: PostgresColumnDrift[];
  driftedNotNull: PostgresNotNullDrift[];
  driftedConstraints: PostgresConstraintDrift[];
}

export function expectedPostgresSchemaObjects(plan: PostgresSchemaPlan): PostgresSchemaObjects {
  return {
    schema: true,
    tables: [
      ...plan.tables.map((item) => item.table),
      plan.authSessions.table,
      plan.adminLoginConsumedJtis.table,
      ...plan.opsTables.map((item) => item.table),
    ],
    indexes: [
      ...plan.indexes.map((item) => item.name),
      ...plan.authSessions.indexes.map((item) => item.name),
      ...plan.adminLoginConsumedJtis.indexes.map((item) => item.name),
      ...plan.opsIndexes.map((item) => item.name),
    ],
    functions: plan.functions.map((item) => item.name),
  };
}

function subtract(expected: string[], existing: string[]): string[] {
  const have = new Set(existing);
  return expected.filter((item) => !have.has(item));
}

const POSTGRES_SCHEMA_ADVISORY_LOCK_NS = "football_postgres_schema";

function matchingParen(sql: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function isFunctionCall(expr: string): boolean {
  const match = /^[a-z_][a-z0-9_]*\s*\(/i.exec(expr);
  if (match === null) return false;
  return matchingParen(expr, match[0].length - 1) === expr.length - 1;
}

function stripFunctionCallWrappers(sql: string): string {
  let current = sql;
  let previous = "";
  while (current !== previous) {
    previous = current;
    let next = "";
    let i = 0;
    while (i < current.length) {
      if (current[i] === "(") {
        const close = matchingParen(current, i);
        const inner = close === -1 ? "" : current.slice(i + 1, close).trim();
        if (close !== -1 && isFunctionCall(inner)) {
          next += inner;
          i = close + 1;
          continue;
        }
      }
      next += current[i];
      i += 1;
    }
    current = next;
  }
  return current;
}

function unwrapWholeWhere(sql: string): string {
  const match = /\bwhere\s+\((.*)\)\s*$/.exec(sql);
  if (match === null || match.index === undefined) return sql;
  const inner = match[1] ?? "";
  let depth = 0;
  for (const char of inner) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (depth < 0) return sql;
  }
  if (depth !== 0) return sql;
  return `${sql.slice(0, match.index)}where ${inner}`;
}

export function normalizePostgresIndexDef(sql: string, schema?: string): string {
  let normalized = sql.trim().toLowerCase().replace(/"/g, "");
  normalized = normalized.replace(/\s+/g, " ");
  normalized = normalized.replace(/=\s*any\s*\(\s*array\[([^\]]*)\]\s*\)/g, "in ($1)");
  normalized = unwrapWholeWhere(normalized);
  normalized = normalized.replace(/\bif\s+not\s+exists\b/g, "");
  normalized = normalized.replace(/\busing\s+btree\b/g, "");
  normalized = normalized.replace(/::text\b/g, "");
  // PG B-tree defaults: DESC -> NULLS FIRST, ASC/default -> NULLS LAST.
  // Only strip defaults so drifted non-default NULLS FIRST/LAST ordering remains visible.
  normalized = normalized.replace(/\bdesc\s+nulls\s+first\b/g, "desc");
  normalized = normalized.replace(/\basc\s+nulls\s+last\b/g, "");
  normalized = normalized.replace(/(?<!\bdesc )\bnulls\s+last\b/g, "");
  normalized = normalized.replace(/\basc\b/g, "");
  if (schema !== undefined && schema.length > 0) {
    normalized = normalized.replaceAll(`${schema.toLowerCase()}.`, "");
  }
  normalized = stripFunctionCallWrappers(normalized);
  normalized = normalized.replace(/\s+/g, " ").trim();
  normalized = normalized.replace(/\s+\)/g, ")");
  normalized = normalized.replace(/\s*,\s*/g, ", ");
  return normalized;
}

function indexDefinitionDrifted(schema: string, expectedSql: string, actualDef: string | undefined): boolean {
  if (actualDef === undefined || actualDef.length === 0) return false;
  return normalizePostgresIndexDef(actualDef, schema) !== normalizePostgresIndexDef(expectedSql, schema);
}

function plannedIndexes(plan: PostgresSchemaPlan): PostgresIndexPlan[] {
  return [...plan.indexes, ...plan.authSessions.indexes, ...plan.adminLoginConsumedJtis.indexes, ...plan.opsIndexes];
}

function driftedPostgresIndexes(
  plan: PostgresSchemaPlan,
  inspection: PostgresSchemaInspection | null,
): PostgresIndexDrift[] {
  if (inspection?.indexDefs === undefined) return [];
  const present = new Set(inspection.indexes);
  const drifts: PostgresIndexDrift[] = [];
  for (const index of plannedIndexes(plan)) {
    if (!present.has(index.name)) continue;
    const actual = inspection.indexDefs[index.name];
    if (actual === undefined || actual.length === 0) continue;
    if (!indexDefinitionDrifted(plan.schema, index.sql, actual)) continue;
    drifts.push({
      name: index.name,
      expected: normalizePostgresIndexDef(index.sql, plan.schema),
      actual: normalizePostgresIndexDef(actual, plan.schema),
    });
  }
  return drifts;
}

function lowercaseAndCollapseOutsideStrings(sql: string): string {
  let out = "";
  let inString = false;
  let pendingSpace = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (inString) {
      out += ch;
      if (ch === "'" && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else if (ch === "'") {
        inString = false;
      }
      continue;
    }
    if (ch === "'") {
      if (pendingSpace && out.length > 0) out += " ";
      pendingSpace = false;
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') continue;
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length > 0) out += " ";
    pendingSpace = false;
    out += ch.toLowerCase();
  }
  return out.trim();
}

function stripCastOutsideStrings(sql: string, castPattern: RegExp): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "'") {
      const start = i;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }
    const nextQuote = sql.indexOf("'", i);
    const segment = nextQuote === -1 ? sql.slice(i) : sql.slice(i, nextQuote);
    out += segment.replace(castPattern, "");
    i = nextQuote === -1 ? sql.length : nextQuote;
  }
  return out;
}

function normalizeSpacingOutsideStrings(sql: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (inString) {
      out += ch;
      if (ch === "'" && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else if (ch === "'") {
        inString = false;
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      out = out.replace(/\s+$/, "");
      out += ", ";
      while (i + 1 < sql.length && /\s/.test(sql[i + 1]!)) i += 1;
      continue;
    }
    if (ch === "(" || ch === "[") {
      out += ch;
      while (i + 1 < sql.length && /\s/.test(sql[i + 1]!)) i += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      out = out.replace(/\s+$/, "");
      out += ch;
      continue;
    }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

function splitTopLevelKeyword(expr: string, keyword: "or" | "and"): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === "'") {
      i += 1;
      while (i < expr.length) {
        if (expr[i] === "'" && expr[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (expr[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth -= 1;
      i += 1;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && expr.startsWith(keyword, i)) {
      const prev = i === 0 ? " " : expr[i - 1]!;
      const next = i + keyword.length >= expr.length ? " " : expr[i + keyword.length]!;
      if (!/[a-z0-9_]/i.test(prev) && !/[a-z0-9_]/i.test(next)) {
        parts.push(expr.slice(start, i).trim());
        i += keyword.length;
        start = i;
        continue;
      }
    }
    i += 1;
  }
  parts.push(expr.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

function unwrapOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith("(") && matchingParen(current, 0) === current.length - 1) {
    current = current.slice(1, -1).trim();
  }
  return current;
}

function formatNormalizedBoolExpr(expr: string): string {
  const inner = unwrapOuterParens(expr);
  const orParts = splitTopLevelKeyword(inner, "or");
  if (orParts.length > 1) {
    return orParts.map((part) => formatNormalizedBoolExpr(part)).join(" or ");
  }
  const andParts = splitTopLevelKeyword(inner, "and");
  if (andParts.length > 1) {
    return andParts
      .map((part) => {
        const formatted = formatNormalizedBoolExpr(part);
        return splitTopLevelKeyword(formatted, "or").length > 1 ? `(${formatted})` : formatted;
      })
      .join(" and ");
  }
  return normalizeSpacingOutsideStrings(inner);
}

export function normalizePostgresCheckDef(sql: string): string {
  let normalized = lowercaseAndCollapseOutsideStrings(sql);
  normalized = stripCastOutsideStrings(normalized, /::text\b/g);
  normalized = normalized.replace(/=\s*any\s*\(\s*array\s*\[([^\]]*)\]\s*\)/g, "in ($1)");
  normalized = normalizeSpacingOutsideStrings(normalized);
  if (normalized.startsWith("check")) {
    const rest = normalized.slice("check".length).trim();
    if (rest.startsWith("(") && matchingParen(rest, 0) === rest.length - 1) {
      return `check (${formatNormalizedBoolExpr(rest)})`;
    }
  }
  return normalized;
}

function splitTopLevelCommaParts(body: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let current = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < body.length) {
        const inner = body[i]!;
        current += inner;
        if (inner === "'" && body[i + 1] === "'") {
          current += "'";
          i += 2;
          continue;
        }
        if (inner === "'") break;
        i += 1;
      }
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      if (current.trim().length > 0) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

function maskNestedAndLiterals(sql: string): string {
  let out = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (ch === "'") {
      out += " ";
      i += 1;
      while (i < sql.length) {
        out += " ";
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += " ";
          i += 2;
          continue;
        }
        if (sql[i] === "'") break;
        i += 1;
      }
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      out += " ";
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      out += " ";
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      out += " ";
      continue;
    }
    if (ch === "]") {
      bracketDepth -= 1;
      out += " ";
      continue;
    }
    out += parenDepth === 0 && bracketDepth === 0 ? ch : " ";
  }
  return out;
}

function extractInlineCheck(rest: string): string | undefined {
  const masked = maskNestedAndLiterals(rest);
  const match = /\bCHECK\b/i.exec(masked);
  if (match === null || match.index === undefined) return undefined;
  const after = rest.slice(match.index + match[0].length);
  const parenMatch = after.match(/^\s*\(/);
  if (parenMatch === null) return undefined;
  const open = match.index + match[0].length + parenMatch[0].length - 1;
  const close = matchingParen(rest, open);
  if (close === -1) return undefined;
  return `CHECK ${rest.slice(open, close + 1)}`;
}

function parseTableExpectations(
  table: string,
  sql: string,
): { columns: PostgresColumnExpectation[]; checks: PostgresCheckExpectation[] } {
  const open = sql.indexOf("(");
  const close = open === -1 ? -1 : matchingParen(sql, open);
  if (open === -1 || close === -1) return { columns: [], checks: [] };
  const body = sql.slice(open + 1, close);
  const parts = splitTopLevelCommaParts(body);
  const columns: PostgresColumnExpectation[] = [];
  const checks: PostgresCheckExpectation[] = [];
  const primaryKeyCols = new Set<string>();

  for (const part of parts) {
    const tablePk = part.match(/^(?:CONSTRAINT\s+"?([A-Za-z_][A-Za-z0-9_-]*)"?\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)$/i);
    if (tablePk !== null) {
      for (const raw of tablePk[2]!.split(",")) {
        const col = raw.trim().replaceAll('"', "");
        if (col.length > 0) primaryKeyCols.add(col);
      }
      continue;
    }
    const namedCheck = part.match(/^CONSTRAINT\s+"?([A-Za-z_][A-Za-z0-9_-]*)"?\s+(CHECK\s*\([\s\S]*\))$/i);
    if (namedCheck !== null) {
      checks.push({ table, name: namedCheck[1]!, definition: namedCheck[2]! });
      continue;
    }
    if (/^(?:UNIQUE|CHECK|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(part)) continue;

    const colMatch = part.match(/^"?([A-Za-z_][A-Za-z0-9_-]*)"?\s+([\s\S]+)$/);
    if (colMatch === null) continue;
    const colName = colMatch[1]!;
    const rest = colMatch[2]!;
    const topLevel = maskNestedAndLiterals(rest);
    const notNull = /\bNOT\s+NULL\b/i.test(topLevel) || /\bPRIMARY\s+KEY\b/i.test(topLevel);
    columns.push({ name: colName, notNull });
    const inlineCheck = extractInlineCheck(rest);
    if (inlineCheck !== undefined) {
      checks.push({ table, name: `${table}_${colName}_check`, definition: inlineCheck });
    }
  }

  for (const col of columns) {
    if (primaryKeyCols.has(col.name)) col.notNull = true;
  }
  return { columns, checks };
}

function plannedTablePlans(plan: PostgresSchemaPlan): PostgresTablePlan[] {
  return [
    ...plan.tables,
    { logical: plan.authSessions.table, table: plan.authSessions.table, sql: plan.authSessions.sql },
    { logical: plan.adminLoginConsumedJtis.table, table: plan.adminLoginConsumedJtis.table, sql: plan.adminLoginConsumedJtis.sql },
    ...plan.opsTables,
  ];
}

export function expectedPostgresTableColumns(
  plan: PostgresSchemaPlan,
): Readonly<Record<string, PostgresColumnExpectation[]>> {
  const out: Record<string, PostgresColumnExpectation[]> = {};
  for (const table of plannedTablePlans(plan)) {
    out[table.table] = parseTableExpectations(table.table, table.sql).columns;
  }
  return out;
}

export function expectedPostgresCheckConstraints(plan: PostgresSchemaPlan): PostgresCheckExpectation[] {
  const out: PostgresCheckExpectation[] = [];
  for (const table of plannedTablePlans(plan)) {
    out.push(...parseTableExpectations(table.table, table.sql).checks);
  }
  return out;
}

function lookupConstraintDef(
  inspection: PostgresSchemaInspection,
  table: string,
  name: string,
): string | undefined {
  return inspection.tableConstraintDefs?.[`${table}.${name}`] ?? inspection.constraintDefs?.[name];
}

function constraintRepairPending(
  migration: PostgresColumnMigration,
  inspection: PostgresSchemaInspection,
  expectedChecks: Map<string, PostgresCheckExpectation>,
): boolean {
  const name = migration.constraint ?? "";
  const defs = inspection.constraintDefs;
  if (defs === undefined && inspection.tableConstraintDefs === undefined) {
    if (inspection.constraints === undefined) return false;
    return !inspection.constraints.includes(name);
  }
  const def = lookupConstraintDef(inspection, migration.table, name);
  if (def === undefined) return true;
  const expected = expectedChecks.get(`${migration.table}.${name}`);
  if (expected !== undefined) {
    return normalizePostgresCheckDef(def) !== normalizePostgresCheckDef(expected.definition);
  }
  if (name === "backup_status_target_check") return !def.includes("'local'");
  if (name === "collector_task_state_check") return !def.includes("'collected'");
  return false;
}

function pendingColumnMigrations(
  plan: PostgresSchemaPlan,
  inspection: PostgresSchemaInspection | null,
  expectedChecks: Map<string, PostgresCheckExpectation>,
): PostgresColumnMigration[] {
  if (inspection === null || !inspection.schemaExists) return [];
  if (
    inspection.columns === undefined
    && inspection.constraints === undefined
    && inspection.constraintDefs === undefined
    && inspection.tableConstraintDefs === undefined
    && inspection.notNullColumns === undefined
  ) {
    return [];
  }
  const existingTables = new Set(inspection.tables);
  return plan.opsMigrations.filter((migration) => {
    // 缺失整表时 CREATE TABLE IF NOT EXISTS 已创建最新结构，无需再标记或执行增量迁移。
    if (!existingTables.has(migration.table)) return false;
    if (migration.repair === "constraint") return constraintRepairPending(migration, inspection, expectedChecks);
    if (migration.repair === "drop_not_null") {
      if (inspection.notNullColumns === undefined) return false;
      return inspection.notNullColumns.includes(`${migration.table}.${migration.column}`);
    }
    if (inspection.columns === undefined) return false;
    return !(inspection.columns[migration.table] ?? []).includes(migration.column);
  });
}

function emptySchemaObjects(schema: boolean): PostgresSchemaObjects {
  return { schema, tables: [], indexes: [], functions: [] };
}

export function diffPostgresSchema(
  plan: PostgresSchemaPlan,
  inspection: PostgresSchemaInspection | null,
): PostgresSchemaDiff {
  const expected = expectedPostgresSchemaObjects(plan);
  const existing: PostgresSchemaObjects =
    inspection === null
      ? emptySchemaObjects(false)
      : {
          schema: inspection.schemaExists,
          tables: [...inspection.tables],
          indexes: [...inspection.indexes],
          functions: [...inspection.functions],
        };
  const checks = expectedPostgresCheckConstraints(plan);
  const expectedChecks = new Map<string, PostgresCheckExpectation>(
    checks.map((item) => [`${item.table}.${item.name}`, item]),
  );
  const missingColumns: PostgresColumnDrift[] = [];
  const driftedNotNull: PostgresNotNullDrift[] = [];
  const driftedConstraints: PostgresConstraintDrift[] = [];

  if (inspection !== null && inspection.schemaExists) {
    const existingTables = new Set(inspection.tables);
    const tableColumns = expectedPostgresTableColumns(plan);
    const notNullSet = inspection.notNullColumns === undefined ? null : new Set(inspection.notNullColumns);
    for (const [table, expectedCols] of Object.entries(tableColumns)) {
      if (!existingTables.has(table)) continue;
      const actualColSet = inspection.columns === undefined ? null : new Set(inspection.columns[table] ?? []);
      for (const col of expectedCols) {
        if (actualColSet !== null && !actualColSet.has(col.name)) {
          missingColumns.push({ table, column: col.name });
          continue;
        }
        if (notNullSet !== null) {
          const actualNotNull = notNullSet.has(`${table}.${col.name}`);
          if (col.notNull !== actualNotNull) {
            driftedNotNull.push({
              table,
              column: col.name,
              expectedNotNull: col.notNull,
              actualNotNull,
            });
          }
        }
      }
    }
    if (
      inspection.constraintDefs !== undefined
      || inspection.tableConstraintDefs !== undefined
      || inspection.constraints !== undefined
    ) {
      const constraintSet = inspection.constraints === undefined ? null : new Set(inspection.constraints);
      for (const chk of checks) {
        if (!existingTables.has(chk.table)) continue;
        const expectedNorm = normalizePostgresCheckDef(chk.definition);
        if (inspection.constraintDefs !== undefined || inspection.tableConstraintDefs !== undefined) {
          const actualDef = lookupConstraintDef(inspection, chk.table, chk.name);
          if (actualDef === undefined) {
            driftedConstraints.push({ table: chk.table, name: chk.name, expected: expectedNorm, actual: null });
          } else {
            const actualNorm = normalizePostgresCheckDef(actualDef);
            if (actualNorm !== expectedNorm) {
              driftedConstraints.push({ table: chk.table, name: chk.name, expected: expectedNorm, actual: actualNorm });
            }
          }
        } else if (constraintSet !== null && !constraintSet.has(chk.name)) {
          driftedConstraints.push({ table: chk.table, name: chk.name, expected: expectedNorm, actual: null });
        }
      }
    }
  }

  return {
    schema: plan.schema,
    namespace: plan.namespace,
    inspected: inspection !== null,
    expected,
    existing,
    pending: {
      schema: expected.schema && !existing.schema,
      tables: subtract(expected.tables, existing.tables),
      indexes: subtract(expected.indexes, existing.indexes),
      functions: subtract(expected.functions, existing.functions),
    },
    pendingMigrations: pendingColumnMigrations(plan, inspection, expectedChecks),
    driftedIndexes: driftedPostgresIndexes(plan, inspection),
    missingColumns,
    driftedNotNull,
    driftedConstraints,
  };
}

interface PendingSchemaItem {
  sql: string;
  guardSql: string;
}

function sqlExpectedCheckVariants(definition: string): string[] {
  const norm = normalizePostgresCheckDef(definition);
  const compact = norm.replace(/\s+/g, "");
  const variants = new Set<string>([compact]);
  const inMatch = compact.match(/^check\(([a-z_][a-z0-9_]*)in\((.+)\)\)$/);
  if (inMatch !== null) {
    variants.add(`check((${inMatch[1]}=any(array[${inMatch[2]}])))`);
  }
  return [...variants];
}

function migrationGuardSql(
  schema: string,
  migration: PostgresColumnMigration,
  expectedChecks: Map<string, PostgresCheckExpectation>,
): string {
  if (migration.repair === "constraint") {
    const conname = migration.constraint ?? "";
    const isDrop = migration.column === conname;
    if (isDrop) {
      const expected = expectedChecks.get(`${migration.table}.${conname}`);
      const variants = expected === undefined ? [] : sqlExpectedCheckVariants(expected.definition);
      const matchExpr =
        variants.length > 0
          ? `regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[[:space:]]+', '', 'g') IN (${variants.map(literal).join(", ")})`
          : "false";
      return `EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace JOIN pg_catalog.pg_class r ON r.oid = c.conrelid WHERE n.nspname = ${literal(schema)} AND r.relname = ${literal(migration.table)} AND c.conname = ${literal(conname)} AND NOT (${matchExpr}))`;
    }
    return `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace JOIN pg_catalog.pg_class r ON r.oid = c.conrelid WHERE n.nspname = ${literal(schema)} AND r.relname = ${literal(migration.table)} AND c.conname = ${literal(conname)})`;
  }
  if (migration.repair === "drop_not_null") {
    return `EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = ${literal(schema)} AND table_name = ${literal(migration.table)} AND column_name = ${literal(migration.column)} AND is_nullable = 'NO')`;
  }
  return `NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = ${literal(schema)} AND table_name = ${literal(migration.table)} AND column_name = ${literal(migration.column)})`;
}

function pendingPostgresSchemaItems(plan: PostgresSchemaPlan, diff: PostgresSchemaDiff): PendingSchemaItem[] {
  const items: PendingSchemaItem[] = [];
  const expectedChecks = new Map<string, PostgresCheckExpectation>(
    expectedPostgresCheckConstraints(plan).map((item) => [`${item.table}.${item.name}`, item]),
  );
  if (diff.pending.schema) {
    items.push({
      sql: `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(plan.schema)}`,
      guardSql: `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ${literal(plan.schema)})`,
    });
  }
  for (const fn of plan.functions) {
    if (diff.pending.functions.includes(fn.name)) {
      items.push({
        sql: fn.sql,
        guardSql: `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${literal(plan.schema)} AND p.proname = ${literal(fn.name)})`,
      });
    }
  }
  for (const table of plannedTablePlans(plan)) {
    if (diff.pending.tables.includes(table.table)) {
      items.push({
        sql: table.sql,
        guardSql: `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_tables WHERE schemaname = ${literal(plan.schema)} AND tablename = ${literal(table.table)})`,
      });
    }
  }
  const pendingTables = new Set(diff.pending.tables);
  for (const migration of plan.opsMigrations) {
    // 离线 --plan (inspected=false) 时一并输出幂等迁移，已实检且建新表时则跳过冗余 DROP/ADD。
    if (pendingTables.has(migration.table)) {
      if (!diff.inspected) {
        items.push({
          sql: migration.sql,
          guardSql: migrationGuardSql(plan.schema, migration, expectedChecks),
        });
      }
      continue;
    }
    if (diff.pendingMigrations.some((item) => item.table === migration.table && item.column === migration.column)) {
      items.push({
        sql: migration.sql,
        guardSql: migrationGuardSql(plan.schema, migration, expectedChecks),
      });
    }
  }
  for (const index of plannedIndexes(plan)) {
    if (!diff.pending.indexes.includes(index.name)) continue;
    items.push({
      sql: index.sql,
      guardSql: `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = ${literal(plan.schema)} AND indexname = ${literal(index.name)})`,
    });
  }
  return items;
}

export function pendingPostgresSchemaStatements(plan: PostgresSchemaPlan, diff: PostgresSchemaDiff): string[] {
  return pendingPostgresSchemaItems(plan, diff).map((item) => item.sql);
}

export async function inspectPostgresSchema(
  query: PostgresQueryFn,
  plan: PostgresSchemaPlan,
): Promise<PostgresSchemaInspection> {
  const schemaRows = await query(
    "SELECT 1 AS ok FROM pg_catalog.pg_namespace WHERE nspname = $1",
    [plan.schema],
  );
  if (schemaRows.rows.length === 0) {
    return { schemaExists: false, tables: [], indexes: [], functions: [] };
  }
  const tableRows = await query(
    "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = $1",
    [plan.schema],
  );
  const indexRows = await query(
    "SELECT indexname, indexdef FROM pg_catalog.pg_indexes WHERE schemaname = $1",
    [plan.schema],
  );
  const functionRows = await query(
    "SELECT p.proname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1",
    [plan.schema],
  );
  const indexDefs: Record<string, string> = {};
  for (const row of indexRows.rows) {
    if (typeof row.indexdef === "string" && row.indexdef.length > 0) {
      indexDefs[String(row.indexname)] = row.indexdef;
    }
  }
  const columnRows = await query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1",
    [plan.schema],
  );
  const columns: Record<string, string[]> = {};
  for (const row of columnRows.rows) {
    const table = String(row.table_name);
    const list = columns[table] ?? [];
    list.push(String(row.column_name));
    columns[table] = list;
  }
  const constraintRows = await query(
    "SELECT r.relname AS table_name, c.conname AS conname, pg_get_constraintdef(c.oid) AS condef FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace JOIN pg_catalog.pg_class r ON r.oid = c.conrelid WHERE n.nspname = $1",
    [plan.schema],
  );
  const constraints: string[] = [];
  const constraintDefs: Record<string, string> = {};
  const tableConstraintDefs: Record<string, string> = {};
  for (const row of constraintRows.rows) {
    const name = String(row.conname);
    constraints.push(name);
    if (typeof row.condef === "string" && row.condef.length > 0) {
      constraintDefs[name] = row.condef;
      if (typeof row.table_name === "string" && row.table_name.length > 0) {
        tableConstraintDefs[`${row.table_name}.${name}`] = row.condef;
      }
    }
  }
  const nullRows = await query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1 AND is_nullable = 'NO'",
    [plan.schema],
  );
  const notNullColumns = nullRows.rows.map((row) => `${String(row.table_name)}.${String(row.column_name)}`);
  return {
    schemaExists: true,
    tables: tableRows.rows.map((row) => String(row.tablename)),
    indexes: indexRows.rows.map((row) => String(row.indexname)),
    functions: functionRows.rows.map((row) => String(row.proname)),
    indexDefs,
    columns,
    constraints,
    constraintDefs,
    ...(Object.keys(tableConstraintDefs).length === 0 ? {} : { tableConstraintDefs }),
    notNullColumns,
  };
}

function postgresSchemaApplyScript(plan: PostgresSchemaPlan, items: PendingSchemaItem[]): string {
  const lockKey = `${plan.schema}:${plan.namespace}`;
  return [
    "DO $football_schema_apply$",
    "BEGIN",
    `  PERFORM pg_advisory_xact_lock(hashtext(${literal(POSTGRES_SCHEMA_ADVISORY_LOCK_NS)}), hashtext(${literal(lockKey)}));`,
    ...items.flatMap((item) => [
      `  IF ${item.guardSql} THEN`,
      `    EXECUTE ${literal(item.sql)};`,
      "  END IF;",
    ]),
    "END",
    "$football_schema_apply$",
  ].join("\n");
}

export interface PostgresApplyReport {
  schema: string;
  expected: { tables: string[]; indexes: string[]; functions: string[] };
  existing: { tables: string[]; indexes: string[]; functions: string[] };
  created: { schema: boolean; tables: string[]; indexes: string[]; functions: string[] };
  driftedIndexes: PostgresIndexDrift[];
  /** 本次实际执行的 DDL；无差异时为空，用于证明重复 apply 不重建约束。 */
  executed: string[];
}

export async function applyPostgresSchema(
  query: PostgresQueryFn,
  plan: PostgresSchemaPlan,
): Promise<PostgresApplyReport> {
  const expected = expectedPostgresSchemaObjects(plan);
  let before: PostgresSchemaInspection;
  let after: PostgresSchemaInspection;
  let executed: string[] = [];
  if (typeof query.withSession === "function") {
    const lockKey = `${plan.schema}:${plan.namespace}`;
    const snapshot = await query.withSession(async (sessionQuery) => {
      await sessionQuery("BEGIN");
      try {
        await sessionQuery(
          `SELECT pg_advisory_xact_lock(hashtext(${literal(POSTGRES_SCHEMA_ADVISORY_LOCK_NS)}), hashtext(${literal(lockKey)}))`,
        );
        // 持锁后重新检查；无差异不执行任何 DDL，避免每次部署重建约束。
        const lockedBefore = await inspectPostgresSchema(sessionQuery, plan);
        const statements = pendingPostgresSchemaStatements(
          plan,
          diffPostgresSchema(plan, lockedBefore),
        );
        for (const statement of statements) {
          await sessionQuery(statement);
        }
        const lockedAfter = await inspectPostgresSchema(sessionQuery, plan);
        await sessionQuery("COMMIT");
        return { before: lockedBefore, after: lockedAfter, statements };
      } catch (err) {
        await sessionQuery("ROLLBACK").catch(() => undefined);
        throw err;
      }
    });
    before = snapshot.before;
    after = snapshot.after;
    executed = snapshot.statements;
  } else {
    // 无会话路径：先检查待办项，并在锁内逐条按系统目录条件执行，防止并发重复 DROP/ADD。
    before = await inspectPostgresSchema(query, plan);
    const items = pendingPostgresSchemaItems(plan, diffPostgresSchema(plan, before));
    executed = items.map((item) => item.sql);
    if (items.length > 0) await query(postgresSchemaApplyScript(plan, items));
    after = await inspectPostgresSchema(query, plan);
  }
  const created = { schema: false, tables: [] as string[], indexes: [] as string[], functions: [] as string[] };
  if (!before.schemaExists && after.schemaExists) created.schema = true;
  for (const name of expected.functions) {
    if (!before.functions.includes(name) && after.functions.includes(name)) created.functions.push(name);
  }
  for (const name of expected.tables) {
    if (!before.tables.includes(name) && after.tables.includes(name)) created.tables.push(name);
  }
  for (const index of plannedIndexes(plan)) {
    if (before.indexes.includes(index.name) || !after.indexes.includes(index.name)) continue;
    if (indexDefinitionDrifted(plan.schema, index.sql, after.indexDefs?.[index.name])) continue;
    created.indexes.push(index.name);
  }
  return {
    schema: plan.schema,
    expected: { tables: expected.tables, indexes: expected.indexes, functions: expected.functions },
    existing: { tables: after.tables, indexes: after.indexes, functions: after.functions },
    created,
    driftedIndexes: driftedPostgresIndexes(plan, after),
    executed,
  };
}
