import { describe, expect, it } from "vitest";
import { COLLECTION_DEFINITIONS } from "../schema/collections.js";
import { QUERY_INDEXES, UNIQUE_INDEXES } from "../schema/indexes.js";
import { cloudBaseCollectionName, COLLECTION_ALIASES } from "./cloudbase-db.js";
import {
  ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
  AUTH_SESSIONS_TABLE,
  JSONB_UTC_TIMESTAMPTZ_FUNCTION,
  applyPostgresSchema,
  buildPostgresSchemaPlan,
  diffPostgresSchema,
  expectedPostgresCheckConstraints,
  expectedPostgresTableColumns,
  normalizePostgresCheckDef,
  normalizePostgresIndexDef,
  inspectPostgresSchema,
  pendingPostgresSchemaStatements,
  postgresDocumentFieldExpr,
  postgresSchemaStatements,
  quoteIdent,
  type PostgresQueryFn,
  type PostgresQueryResult,
} from "./postgres-schema.js";

const NAMESPACE = "football_test";
const SCHEMA = "football_test";

function dateIndexFields(): Array<{ collection: string; name: string; field: string }> {
  const items: Array<{ collection: string; name: string; field: string }> = [];
  for (const index of [...UNIQUE_INDEXES, ...QUERY_INDEXES]) {
    const definition = COLLECTION_DEFINITIONS.find((item) => item.collection === index.collection);
    for (const raw of index.fields) {
      const field = raw.endsWith(":desc") ? raw.slice(0, -":desc".length) : raw;
      if (definition?.fields[field]?.type === "date") {
        items.push({ collection: index.collection, name: index.name, field });
      }
    }
  }
  return items;
}

function splitFakeTableParts(body: string): string[] {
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

function fakeTopLevelText(sql: string): string {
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
    if (ch === "(") { parenDepth += 1; out += " "; continue; }
    if (ch === ")") { parenDepth -= 1; out += " "; continue; }
    if (ch === "[") { bracketDepth += 1; out += " "; continue; }
    if (ch === "]") { bracketDepth -= 1; out += " "; continue; }
    out += parenDepth === 0 && bracketDepth === 0 ? ch : " ";
  }
  return out;
}

function fakeExtractInlineCheck(part: string): string | undefined {
  const masked = fakeTopLevelText(part);
  const match = /\bCHECK\b/i.exec(masked);
  if (match === null || match.index === undefined) return undefined;
  const after = part.slice(match.index + match[0].length);
  const parenMatch = after.match(/^\s*\(/);
  if (parenMatch === null) return undefined;
  const open = match.index + match[0].length + parenMatch[0].length - 1;
  let depth = 0;
  for (let i = open; i < part.length; i += 1) {
    if (part[i] === "'") {
      i += 1;
      while (i < part.length) {
        if (part[i] === "'" && part[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (part[i] === "'") break;
        i += 1;
      }
      continue;
    }
    if (part[i] === "(") depth += 1;
    else if (part[i] === ")") {
      depth -= 1;
      if (depth === 0) return `CHECK ${part.slice(open, i + 1)}`;
    }
  }
  return undefined;
}

function fakeCatalog() {
  const schemas = new Set<string>();
  const tables = new Map<string, Set<string>>();
  const indexes = new Map<string, Set<string>>();
  const indexDefs = new Map<string, Map<string, string>>();
  const functions = new Map<string, Set<string>>();
  const constraints = new Map<string, Set<string>>();
  const constraintDefs = new Map<string, Map<string, string>>();
  const columns = new Map<string, Map<string, Set<string>>>();
  const notNullColumns = new Map<string, Set<string>>();
  const sqlLog: string[] = [];
  const lockedExecutedLog: string[] = [];

  const applyStatement = (statement: string): void => {
    const schemaMatch = statement.match(/^CREATE SCHEMA IF NOT EXISTS "([^"]+)"$/);
    if (schemaMatch) {
      schemas.add(schemaMatch[1]!);
      tables.set(schemaMatch[1]!, tables.get(schemaMatch[1]!) ?? new Set());
      indexes.set(schemaMatch[1]!, indexes.get(schemaMatch[1]!) ?? new Set());
      indexDefs.set(schemaMatch[1]!, indexDefs.get(schemaMatch[1]!) ?? new Map());
      functions.set(schemaMatch[1]!, functions.get(schemaMatch[1]!) ?? new Set());
      constraints.set(schemaMatch[1]!, constraints.get(schemaMatch[1]!) ?? new Set());
      constraintDefs.set(schemaMatch[1]!, constraintDefs.get(schemaMatch[1]!) ?? new Map());
      columns.set(schemaMatch[1]!, columns.get(schemaMatch[1]!) ?? new Map());
      notNullColumns.set(schemaMatch[1]!, notNullColumns.get(schemaMatch[1]!) ?? new Set());
      return;
    }
    const tableMatch = statement.match(/^CREATE TABLE IF NOT EXISTS "([^"]+)"\."([^"]+)"/);
    if (tableMatch) {
      const schema = tableMatch[1]!;
      const table = tableMatch[2]!;
      schemas.add(schema);
      const set = tables.get(schema) ?? new Set();
      set.add(table);
      tables.set(schema, set);
      // 记录表体内的列、非空（含主键）和 CHECK 约束，后续 diff 才能准确校验全部表。
      const body = statement.slice(statement.indexOf("(") + 1, statement.lastIndexOf(")"));
      const byTable = columns.get(schema) ?? new Map<string, Set<string>>();
      const cols = byTable.get(table) ?? new Set<string>();
      const nn = notNullColumns.get(schema) ?? new Set<string>();
      const cons = constraints.get(schema) ?? new Set<string>();
      const defs = constraintDefs.get(schema) ?? new Map<string, string>();
      const pkCols: string[] = [];
      for (const part of splitFakeTableParts(body)) {
        const tablePk = part.match(/^(?:CONSTRAINT\s+"([^"]+)"\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)$/i);
        if (tablePk !== null) {
          for (const raw of tablePk[2]!.split(",")) {
            const col = raw.trim().replaceAll('"', "");
            if (col.length > 0) pkCols.push(col);
          }
          continue;
        }
        const named = part.match(/^CONSTRAINT "([^"]+)" (CHECK .*|UNIQUE .*|PRIMARY KEY .*)$/);
        const checks = part.match(/^(CHECK .*|UNIQUE .*|PRIMARY KEY .*)$/);
        if (named !== null) {
          cons.add(named[1]!);
          defs.set(named[1]!, named[2]!);
          continue;
        }
        if (checks !== null) continue;
        const column = part.match(/^"?([A-Za-z_][A-Za-z0-9_-]*)"?\s+([\s\S]+)$/);
        if (column === null) continue;
        cols.add(column[1]!);
        const topLevel = fakeTopLevelText(column[2]!);
        if (/\bNOT\s+NULL\b/i.test(topLevel) || /\bPRIMARY\s+KEY\b/i.test(topLevel)) {
          nn.add(`${table}.${column[1]!}`);
        }
        const inlineCheck = fakeExtractInlineCheck(column[2]!);
        if (inlineCheck !== undefined) {
          cons.add(`${table}_${column[1]}_check`);
          defs.set(`${table}_${column[1]}_check`, inlineCheck);
        }
      }
      for (const col of pkCols) nn.add(`${table}.${col}`);
      byTable.set(table, cols);
      columns.set(schema, byTable);
      notNullColumns.set(schema, nn);
      constraints.set(schema, cons);
      constraintDefs.set(schema, defs);
      return;
    }
    const alter = statement.match(/^ALTER TABLE "([^"]+)"\."([^"]+)" (ADD COLUMN IF NOT EXISTS|DROP CONSTRAINT IF EXISTS|ADD CONSTRAINT|ALTER COLUMN)(?: (\S+))?(?: (.+))?$/);
    if (alter) {
      const schema = alter[1]!;
      const table = alter[2]!;
      const set = constraints.get(schema) ?? new Set<string>();
      constraints.set(schema, set);
      const ident = alter[4] === undefined ? undefined : alter[4].replaceAll('"', "");
      const tail = alter[5] ?? "";
      if (alter[3] === "DROP CONSTRAINT IF EXISTS" && ident !== undefined) {
        set.delete(ident);
        constraintDefs.get(schema)?.delete(ident);
      }
      if (alter[3] === "ADD CONSTRAINT" && ident !== undefined) {
        set.add(ident);
        const defs = constraintDefs.get(schema) ?? new Map<string, string>();
        defs.set(ident, tail);
        constraintDefs.set(schema, defs);
      }
      if (alter[3] === "ADD COLUMN IF NOT EXISTS" && ident !== undefined) {
        const byTable = columns.get(schema) ?? new Map<string, Set<string>>();
        const cols = byTable.get(table) ?? new Set<string>();
        cols.add(ident);
        byTable.set(table, cols);
        columns.set(schema, byTable);
        if (/\bNOT NULL\b/i.test(tail)) {
          const nn = notNullColumns.get(schema) ?? new Set<string>();
          nn.add(`${table}.${ident}`);
          notNullColumns.set(schema, nn);
        }
      }
      if (alter[3] === "ALTER COLUMN" && ident !== undefined && /\bDROP NOT NULL\b/i.test(tail)) {
        notNullColumns.get(schema)?.delete(`${table}.${ident}`);
      }
      return;
    }
    const dropIndexMatch = statement.match(/^DROP INDEX IF EXISTS "([^"]+)"\."([^"]+)"$/);
    if (dropIndexMatch) {
      indexes.get(dropIndexMatch[1]!)?.delete(dropIndexMatch[2]!);
      indexDefs.get(dropIndexMatch[1]!)?.delete(dropIndexMatch[2]!);
      return;
    }
    const indexMatch = statement.match(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([^"]+)" ON "([^"]+)"/);
    if (indexMatch) {
      const schema = indexMatch[2]!;
      const set = indexes.get(schema) ?? new Set();
      set.add(indexMatch[1]!);
      indexes.set(schema, set);
      const defs = indexDefs.get(schema) ?? new Map();
      defs.set(indexMatch[1]!, statement);
      indexDefs.set(schema, defs);
      return;
    }
    const functionMatch = statement.match(/^CREATE OR REPLACE FUNCTION "([^"]+)"\."([^"]+)"/);
    if (functionMatch) {
      const schema = functionMatch[1]!;
      const set = functions.get(schema) ?? new Set();
      set.add(functionMatch[2]!);
      functions.set(schema, set);
      return;
    }
    throw new Error(`unexpected SQL: ${statement}`);
  };

  const unescapeSql = (value: string): string => value.replaceAll("''", "'");

  const evaluateLockedGuard = (guard: string): boolean => {
    const nsMatch = guard.match(/^NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_namespace WHERE nspname = '((?:[^']|'')*)'\)$/);
    if (nsMatch !== null) return !schemas.has(unescapeSql(nsMatch[1]!));

    const procMatch = guard.match(/pg_catalog\.pg_proc.*n\.nspname = '((?:[^']|'')*)' AND p\.proname = '((?:[^']|'')*)'/);
    if (procMatch !== null) {
      return !(functions.get(unescapeSql(procMatch[1]!))?.has(unescapeSql(procMatch[2]!)) ?? false);
    }

    const tableMatch = guard.match(/pg_catalog\.pg_tables WHERE schemaname = '((?:[^']|'')*)' AND tablename = '((?:[^']|'')*)'/);
    if (tableMatch !== null) {
      return !(tables.get(unescapeSql(tableMatch[1]!))?.has(unescapeSql(tableMatch[2]!)) ?? false);
    }

    const indexMatch = guard.match(/pg_catalog\.pg_indexes WHERE schemaname = '((?:[^']|'')*)' AND indexname = '((?:[^']|'')*)'/);
    if (indexMatch !== null) {
      return !(indexes.get(unescapeSql(indexMatch[1]!))?.has(unescapeSql(indexMatch[2]!)) ?? false);
    }

    const dropNotNullMatch = guard.match(/information_schema\.columns WHERE table_schema = '((?:[^']|'')*)' AND table_name = '((?:[^']|'')*)' AND column_name = '((?:[^']|'')*)' AND is_nullable = 'NO'/);
    if (dropNotNullMatch !== null) {
      const schema = unescapeSql(dropNotNullMatch[1]!);
      const table = unescapeSql(dropNotNullMatch[2]!);
      const col = unescapeSql(dropNotNullMatch[3]!);
      return notNullColumns.get(schema)?.has(`${table}.${col}`) ?? false;
    }

    const addColMatch = guard.match(/information_schema\.columns WHERE table_schema = '((?:[^']|'')*)' AND table_name = '((?:[^']|'')*)' AND column_name = '((?:[^']|'')*)'/);
    if (addColMatch !== null) {
      const schema = unescapeSql(addColMatch[1]!);
      const table = unescapeSql(addColMatch[2]!);
      const col = unescapeSql(addColMatch[3]!);
      return !(columns.get(schema)?.get(table)?.has(col) ?? false);
    }

    const dropConstraintMatch = guard.match(/^EXISTS \(SELECT 1 FROM pg_catalog\.pg_constraint.*n\.nspname = '((?:[^']|'')*)'.*c\.conname = '((?:[^']|'')*)' AND NOT \(/);
    if (dropConstraintMatch !== null) {
      const schema = unescapeSql(dropConstraintMatch[1]!);
      const conname = unescapeSql(dropConstraintMatch[2]!);
      if (!(constraints.get(schema)?.has(conname) ?? false)) return false;
      const def = constraintDefs.get(schema)?.get(conname);
      if (def === undefined) return true;
      const compactDef = def.toLowerCase().replaceAll("::text", "").replace(/\s+/g, "");
      const variants = [...guard.matchAll(/IN \((.+)\)\)\)$/g)][0]?.[1];
      if (variants === undefined) return true;
      const allowed = [...variants.matchAll(/'((?:[^']|'')*)'/g)].map((m) => unescapeSql(m[1]!));
      return !allowed.includes(compactDef);
    }

    const addConstraintMatch = guard.match(/^NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_constraint.*n\.nspname = '((?:[^']|'')*)'.*c\.conname = '((?:[^']|'')*)'\)$/);
    if (addConstraintMatch !== null) {
      const schema = unescapeSql(addConstraintMatch[1]!);
      const conname = unescapeSql(addConstraintMatch[2]!);
      return !(constraints.get(schema)?.has(conname) ?? false);
    }

    throw new Error(`unexpected locked guard: ${guard}`);
  };

  const applyLockedScript = (sql: string): void => {
    let matchedAny = false;
    for (const match of sql.matchAll(/  IF ([\s\S]*?) THEN\n    EXECUTE '((?:[^']|'')*)';\n  END IF;/g)) {
      matchedAny = true;
      const guard = match[1]!;
      const statement = unescapeSql(match[2]!);
      if (!evaluateLockedGuard(guard)) continue;
      lockedExecutedLog.push(statement);
      applyStatement(statement);
    }
    if (!matchedAny) {
      throw new Error(`expected conditional IF/EXECUTE blocks in locked script: ${sql}`);
    }
  };

  const query: PostgresQueryFn = async (sql: string, params?: unknown[]): Promise<PostgresQueryResult> => {
    sqlLog.push(sql);
    if (sql.includes("DO $football_schema_apply$")) {
      applyLockedScript(sql);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
      return { rows: [] };
    }
    if (sql.includes("pg_proc")) {
      const schema = String(params?.[0]);
      return { rows: [...(functions.get(schema) ?? [])].map((proname) => ({ proname })) };
    }
    if (sql.includes("FROM pg_catalog.pg_namespace")) {
      return { rows: schemas.has(String(params?.[0])) ? [{ ok: 1 }] : [] };
    }
    if (sql.includes("pg_tables")) {
      const schema = String(params?.[0]);
      return { rows: [...(tables.get(schema) ?? [])].map((tablename) => ({ tablename })) };
    }
    if (sql.includes("information_schema.columns")) {
      const schema = String(params?.[0]);
      const onlyNotNull = sql.includes("is_nullable");
      const nn = notNullColumns.get(schema) ?? new Set<string>();
      const rows: Array<Record<string, unknown>> = [];
      const byTable = columns.get(schema);
      if (byTable !== undefined) {
        for (const [table, cols] of byTable) {
          for (const column of cols) {
            if (onlyNotNull && !nn.has(`${table}.${column}`)) continue;
            rows.push({ table_name: table, column_name: column });
          }
        }
      }
      return { rows };
    }
    if (sql.includes("pg_get_constraintdef") || sql.includes("pg_constraint")) {
      const schema = String(params?.[0]);
      const defs = constraintDefs.get(schema) ?? new Map<string, string>();
      return {
        rows: [...(constraints.get(schema) ?? [])].map((conname) => {
          const condef = defs.get(conname);
          return condef === undefined ? { conname } : { conname, condef };
        }),
      };
    }
    if (sql.includes("pg_indexes")) {
      const schema = String(params?.[0]);
      const defs = indexDefs.get(schema) ?? new Map();
      return {
        rows: [...(indexes.get(schema) ?? [])].map((indexname) => {
          const indexdef = defs.get(indexname);
          return indexdef === undefined ? { indexname } : { indexname, indexdef };
        }),
      };
    }
    try {
      applyStatement(sql.trim());
    } catch (error) {
      throw new Error(`unexpected SQL: ${sql}`, { cause: error });
    }
    return { rows: [] };
  };

  return { query, sqlLog, lockedExecutedLog, schemas, tables, indexes, indexDefs, functions, constraints, constraintDefs, columns, notNullColumns };
}

describe("postgres schema plan §6.1", () => {
  const plan = buildPostgresSchemaPlan(NAMESPACE, SCHEMA);

  it("uses the match id fallback for the canonical prediction unique index", () => {
    const index = plan.indexes.find((item) => item.name === "uk_user_canonical_match");
    expect(index?.sql).toContain("COALESCE((document ->> 'canonical_match_id'), (document ->> 'match_id'))");
  });

  it("uses the match id fallback for canonical match queries and index", () => {
    expect(postgresDocumentFieldExpr(SCHEMA, "matches", "canonical_match_id"))
      .toBe("COALESCE((document ->> 'canonical_match_id'), (document ->> 'match_id'))");
    const index = plan.indexes.find((item) => item.name === "ix_matches_canonical_match");
    expect(index?.sql).toContain("COALESCE((document ->> 'canonical_match_id'), (document ->> 'match_id'))");
  });

  it("covers every COLLECTION_DEFINITIONS table as _id + jsonb, using physical aliases", () => {
    expect(plan.tables.map((item) => item.logical)).toEqual(
      COLLECTION_DEFINITIONS.map((item) => item.collection),
    );
    for (const table of plan.tables) {
      expect(table.table).toBe(cloudBaseCollectionName(NAMESPACE, table.logical));
      expect(table.sql).toBe(
        `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."${table.table}" (_id text PRIMARY KEY, document jsonb NOT NULL)`,
      );
    }
    expect(plan.tables.some((item) => item.logical === "user_season_stats")).toBe(true);
    expect(plan.tables.find((item) => item.logical === "user_season_stats")?.table).toBe(
      `${NAMESPACE}_${COLLECTION_ALIASES.user_season_stats}`,
    );
    expect(plan.tables.map((item) => item.logical)).toEqual(
      expect.arrayContaining([
        "users",
        "deleted_openid_mappings",
        "teams",
        "league_seasons",
        "season_teams",
        "team_provider_mappings",
        "match_provider_mappings",
        "matches",
        "match_results",
        "predictions",
        "settlements",
        "settlement_items",
        "user_season_stats",
        "rankings",
        "board_snapshots",
        "groups",
        "group_members",
        "unlocks",
        "level_history",
        "admins",
        "admin_audit_logs",
        "anomalies",
        "sync_logs",
        "provider_usage",
        "provider_key_state",
        "provider_league_state",
        "scheduler_state",
        "provider_snapshots",
        "job_locks",
      ]),
    );
    expect(plan.tables.some((item) => item.logical === "rate_limits")).toBe(false);
  });

  it("translates UNIQUE_INDEXES and QUERY_INDEXES with field order, unique, and desc", () => {
    expect(plan.indexes).toHaveLength(UNIQUE_INDEXES.length + QUERY_INDEXES.length);
    for (const index of [...UNIQUE_INDEXES, ...QUERY_INDEXES]) {
      const item = plan.indexes.find((entry) => entry.name === index.name);
      expect(item, index.name).toBeDefined();
      expect(item?.logical).toBe(index.collection);
      expect(item?.table).toBe(cloudBaseCollectionName(NAMESPACE, index.collection));
      expect(item?.unique).toBe(index.unique);
      expect(item?.sql.startsWith(index.unique ? "CREATE UNIQUE INDEX IF NOT EXISTS" : "CREATE INDEX IF NOT EXISTS")).toBe(
        true,
      );
      const expressions = index.fields.map((raw) => {
        const field = raw.endsWith(":desc") ? raw.slice(0, -":desc".length) : raw;
        const expr = `(${postgresDocumentFieldExpr(SCHEMA, index.collection, field)})`;
        return raw.endsWith(":desc") ? `${expr} DESC` : expr;
      });
      expect(item?.sql).toContain(`(${expressions.join(", ")})`);
    }
    const submitted = plan.indexes.find((item) => item.name === "ix_predictions_user_submitted");
    expect(submitted?.sql).toContain(" DESC");
    expect(submitted?.sql).toContain(postgresDocumentFieldExpr(SCHEMA, "predictions", "submitted_at"));
  });

  it("does not use STABLE ::timestamptz casts in date expression indexes", () => {
    const dateFields = dateIndexFields();
    expect(dateFields.length).toBeGreaterThan(0);
    expect(dateFields.map((item) => `${item.name}:${item.field}`).sort()).toEqual([
      "ix_anomalies_status_blocking:last_seen_at",
      "ix_audit_action_created:created_at",
      "ix_audit_created:created_at",
      "ix_audit_entity:created_at",
      "ix_board_snapshots_rank:snapshot_at",
      "ix_board_snapshots_season_final:snapshot_at",
      "ix_board_snapshots_user:snapshot_at",
      "ix_items_user_created:created_at",
      "ix_level_history_user_changed:changed_at",
      "ix_level_history_user_scope_season:changed_at",
      "ix_matches_league_season_kickoff:kickoff_at",
      "ix_matches_next_poll_at:next_poll_at",
      "ix_matches_period_anchor:period_anchor_at",
      "ix_matches_season_kickoff:kickoff_at",
      "ix_matches_settlement_kickoff:kickoff_at",
      "ix_matches_settlement_status_finish:finish_detected_at",
      "ix_matches_status_kickoff:kickoff_at",
      "ix_matches_status_settlement_kickoff:kickoff_at",
      "ix_predictions_user_submitted:submitted_at",
      "ix_predictions_user_submitted_id:submitted_at",
      "ix_provider_league_state_success:last_success_at",
      "ix_provider_usage_bucket_start:bucket_start",
      "ix_provider_usage_source_bucket:bucket_start",
      "ix_reconcile_status_kickoff:kickoff_at",
      "ix_result_reviews_status_created:created_at",
      "ix_scheduler_state_updated:updated_at",
      "ix_settlements_status_updated:updated_at",
      "ix_snapshots_created_at:created_at",
      "ix_snapshots_entity:created_at",
      "ix_sync_logs_started_at:started_at",
      "ix_sync_logs_type_started:started_at",
      "uk_board_snapshot_user:snapshot_at",
    ]);
    const fn = `"${SCHEMA}"."${JSONB_UTC_TIMESTAMPTZ_FUNCTION}"`;
    for (const item of dateFields) {
      const index = plan.indexes.find((entry) => entry.name === item.name)!;
      expect(index.sql).toContain(`${fn}((document ->> '${item.field}'))`);
      expect(index.sql).not.toContain(`(document ->> '${item.field}')::timestamptz`);
    }
    const fnSql = plan.functions[0]!.sql;
    expect(fnSql).toContain("IMMUTABLE");
    expect(fnSql).toContain("SET timezone TO 'UTC'");
    expect(fnSql).toContain("$1::timestamptz");
  });

  it("types int/bool index expressions and leaves strings as jsonb text", () => {
    expect(postgresDocumentFieldExpr(SCHEMA, "match_results", "result_version")).toBe(
      "((document ->> 'result_version'))::numeric",
    );
    expect(postgresDocumentFieldExpr(SCHEMA, "anomalies", "blocking")).toBe(
      "((document ->> 'blocking'))::boolean",
    );
    expect(postgresDocumentFieldExpr(SCHEMA, "users", "openid")).toBe("(document ->> 'openid')");
    expect(plan.indexes.find((item) => item.name === "uk_match_result_version")?.sql).toContain(
      "(((document ->> 'result_version'))::numeric)",
    );
    expect(plan.indexes.find((item) => item.name === "ix_anomalies_status_blocking")?.sql).toContain(
      "(((document ->> 'blocking'))::boolean)",
    );
  });

  it("adds auth_sessions and admin_login_consumed_jtis with lookup indexes", () => {
    expect(plan.authSessions.table).toBe(AUTH_SESSIONS_TABLE);
    expect(plan.authSessions.sql).toBe(
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."${AUTH_SESSIONS_TABLE}" (token text PRIMARY KEY, openid text NOT NULL, expires_at timestamptz NOT NULL)`,
    );
    expect(plan.authSessions.indexes.map((item) => item.name)).toEqual([
      "ix_auth_sessions_expires_at",
      "ix_auth_sessions_openid",
    ]);
    expect(plan.adminLoginConsumedJtis.table).toBe(ADMIN_LOGIN_CONSUMED_JTIS_TABLE);
    expect(plan.adminLoginConsumedJtis.sql).toBe(
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."${ADMIN_LOGIN_CONSUMED_JTIS_TABLE}" (jti text PRIMARY KEY, expires_at timestamptz NOT NULL)`,
    );
    expect(plan.adminLoginConsumedJtis.indexes.map((item) => item.name)).toEqual([
      "ix_admin_login_consumed_jtis_expires_at",
    ]);
  });

  it("emits ordered idempotent SQL and rejects invalid identifiers", () => {
    const statements = postgresSchemaStatements(plan);
    expect(statements[0]).toBe(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
    expect(statements[1]).toBe(plan.functions[0]?.sql);
    expect(statements).toContain(plan.tables[0]?.sql);
    expect(statements).toContain(plan.authSessions.sql);
    expect(statements).toContain(plan.adminLoginConsumedJtis.sql);
    expect(statements.at(-3)).toBe(plan.authSessions.indexes[0]?.sql);
    expect(statements.at(-2)).toBe(plan.authSessions.indexes[1]?.sql);
    expect(statements.at(-1)).toBe(plan.adminLoginConsumedJtis.indexes[0]?.sql);
    expect(quoteIdent("football_prod")).toBe('"football_prod"');
    expect(() => quoteIdent("football prod")).toThrow("invalid SQL identifier");
  });

  it("does not erase parentheses that distinguish index expressions", () => {
    const summed = normalizePostgresIndexDef(
      `CREATE INDEX ix_expr ON ${SCHEMA}.docs ((((document ->> 'a')::numeric + (document ->> 'b')::numeric) * (document ->> 'c')::numeric))`,
      SCHEMA,
    );
    const multiplied = normalizePostgresIndexDef(
      `CREATE INDEX ix_expr ON ${SCHEMA}.docs (((document ->> 'a')::numeric + ((document ->> 'b')::numeric * (document ->> 'c')::numeric)))`,
      SCHEMA,
    );
    expect(summed).not.toBe(multiplied);
    expect(
      normalizePostgresIndexDef(
        `CREATE INDEX ix_expr ON ${SCHEMA}.docs ((COALESCE((document ->> 'a'), (document ->> 'b'))))`,
        SCHEMA,
      ),
    ).toBe(
      normalizePostgresIndexDef(
        `CREATE INDEX ix_expr ON ${SCHEMA}.docs (COALESCE((document ->> 'a'), (document ->> 'b')))`,
        SCHEMA,
      ),
    );
  });

  it("inspect/apply report expected vs existing vs created without destroying extras", async () => {
    const fake = fakeCatalog();
    const missing = await inspectPostgresSchema(fake.query, plan);
    expect(missing).toEqual({ schemaExists: false, tables: [], indexes: [], functions: [] });

    const first = await applyPostgresSchema(fake.query, plan);
    expect(first.created.schema).toBe(true);
    expect(first.created.tables).toEqual([
      ...plan.tables.map((item) => item.table),
      AUTH_SESSIONS_TABLE,
      ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
      ...plan.opsTables.map((item) => item.table),
    ]);
    expect(first.created.indexes).toEqual([
      ...plan.indexes.map((item) => item.name),
      ...plan.authSessions.indexes.map((item) => item.name),
      ...plan.adminLoginConsumedJtis.indexes.map((item) => item.name),
      ...plan.opsIndexes.map((item) => item.name),
    ]);
    expect(first.created.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    expect(first.expected.tables).toEqual(first.created.tables);
    expect(first.expected.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    expect(first.existing.tables.sort()).toEqual([...first.expected.tables].sort());
    expect(first.existing.indexes.sort()).toEqual([...first.expected.indexes].sort());
    expect(first.existing.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    expect(fake.sqlLog.some((sql) => sql.includes("CREATE OR REPLACE FUNCTION"))).toBe(true);

    const second = await applyPostgresSchema(fake.query, plan);
    expect(second.created).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
    expect(second.existing.tables.sort()).toEqual([...second.expected.tables].sort());
    expect(second.existing.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    // 无差异的第二次 apply 不执行任何 DDL（R4-21）。
    expect(second.executed).toEqual([]);
    expect(fake.sqlLog.filter((sql) => sql.includes("CREATE OR REPLACE FUNCTION"))).toHaveLength(1);
  });

  it("plan diff reports expected vs existing vs pending objects", async () => {
    const expectedTables = [
      ...plan.tables.map((item) => item.table),
      AUTH_SESSIONS_TABLE,
      ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
      ...plan.opsTables.map((item) => item.table),
    ];
    const expectedIndexes = [
      ...plan.indexes.map((item) => item.name),
      ...plan.authSessions.indexes.map((item) => item.name),
      ...plan.adminLoginConsumedJtis.indexes.map((item) => item.name),
      ...plan.opsIndexes.map((item) => item.name),
    ];
    const expectedFunctions = [JSONB_UTC_TIMESTAMPTZ_FUNCTION];
    const uninspected = diffPostgresSchema(plan, null);
    expect(uninspected.inspected).toBe(false);
    expect(uninspected.expected.schema).toBe(true);
    expect(uninspected.expected.tables).toEqual(expectedTables);
    expect(uninspected.expected.indexes).toEqual(expectedIndexes);
    expect(uninspected.expected.functions).toEqual(expectedFunctions);
    expect(uninspected.existing).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
    expect(uninspected.pending).toEqual({
      schema: true,
      tables: expectedTables,
      indexes: expectedIndexes,
      functions: expectedFunctions,
    });

    const fake = fakeCatalog();
    fake.schemas.add(SCHEMA);
    fake.tables.set(SCHEMA, new Set([plan.tables[0]!.table]));
    fake.indexes.set(SCHEMA, new Set([plan.indexes[0]!.name]));
    const partial = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(partial.inspected).toBe(true);
    expect(partial.existing.schema).toBe(true);
    expect(partial.existing.tables).toEqual([plan.tables[0]!.table]);
    expect(partial.existing.indexes).toEqual([plan.indexes[0]!.name]);
    expect(partial.existing.functions).toEqual([]);
    expect(partial.pending.schema).toBe(false);
    expect(partial.pending.tables).toEqual(expectedTables.slice(1));
    expect(partial.pending.indexes).toEqual(expectedIndexes.slice(1));
    expect(partial.pending.functions).toEqual(expectedFunctions);
    expect(partial.pending.tables).not.toContain(plan.tables[0]!.table);
    expect(partial.pending.indexes).not.toContain(plan.indexes[0]!.name);

    const applied = await applyPostgresSchema(fake.query, plan);
    expect(applied.created.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    expect(applied.existing.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    const complete = diffPostgresSchema(plan, {
      schemaExists: true,
      tables: applied.existing.tables,
      indexes: applied.existing.indexes,
      functions: applied.existing.functions,
    });
    expect(complete.pending).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
  });

  it("emits jsonb_utc_timestamptz in pending SQL when schema exists but the function is missing", () => {
    const dateIndex = plan.indexes.find((item) => item.sql.includes(JSONB_UTC_TIMESTAMPTZ_FUNCTION))!;
    const tables = [
      ...plan.tables.map((item) => item.table),
      AUTH_SESSIONS_TABLE,
      ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
      ...plan.opsTables.map((item) => item.table),
    ];
    const indexes = [
      ...plan.indexes.map((item) => item.name),
      ...plan.authSessions.indexes.map((item) => item.name),
      ...plan.adminLoginConsumedJtis.indexes.map((item) => item.name),
      ...plan.opsIndexes.map((item) => item.name),
    ];
    const missingFnOnly = diffPostgresSchema(plan, {
      schemaExists: true,
      tables,
      indexes,
      functions: [],
    });
    expect(missingFnOnly.pending).toEqual({
      schema: false,
      tables: [],
      indexes: [],
      functions: [JSONB_UTC_TIMESTAMPTZ_FUNCTION],
    });
    expect(pendingPostgresSchemaStatements(plan, missingFnOnly)).toEqual([plan.functions[0]!.sql]);

    const missingFnAndDateIndex = diffPostgresSchema(plan, {
      schemaExists: true,
      tables,
      indexes: indexes.filter((name) => name !== dateIndex.name),
      functions: [],
    });
    expect(missingFnAndDateIndex.pending.schema).toBe(false);
    expect(missingFnAndDateIndex.pending.functions).toEqual([JSONB_UTC_TIMESTAMPTZ_FUNCTION]);
    expect(missingFnAndDateIndex.pending.indexes).toEqual([dateIndex.name]);
    const sql = pendingPostgresSchemaStatements(plan, missingFnAndDateIndex);
    expect(sql[0]).toBe(plan.functions[0]!.sql);
    expect(sql).toContain(dateIndex.sql);
    expect(sql.indexOf(plan.functions[0]!.sql)).toBeLessThan(sql.indexOf(dateIndex.sql));
  });

  it("keeps pg_advisory_xact_lock and DDL in one query so the transaction stays on one connection", async () => {
    const fake = fakeCatalog();
    let active = 0;
    let maxActive = 0;
    let tail = Promise.resolve();
    const query: PostgresQueryFn = async (sql, params) => {
      const run = async () => {
        if (sql.includes("CREATE OR REPLACE FUNCTION") || sql.includes("CREATE TABLE IF NOT EXISTS")) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
        }
        return fake.query(sql, params);
      };
      if (!sql.includes("pg_advisory_xact_lock")) return run();
      const waitFor = tail;
      let release = () => {};
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await waitFor;
      try {
        return await run();
      } finally {
        release();
      }
    };

    await Promise.all([applyPostgresSchema(query, plan), applyPostgresSchema(query, plan)]);

    expect(maxActive).toBe(1);
    const scripts = fake.sqlLog.filter((sql) => sql.includes("pg_advisory_xact_lock"));
    expect(scripts).toHaveLength(2);
    for (const sql of scripts) {
      const lockAt = sql.indexOf("pg_advisory_xact_lock");
      const ddlAt = sql.indexOf("CREATE ");
      expect(lockAt).toBeGreaterThanOrEqual(0);
      expect(ddlAt).toBeGreaterThan(lockAt);
      expect(sql).toContain("CREATE OR REPLACE FUNCTION");
      expect(sql).toContain("CREATE SCHEMA IF NOT EXISTS");
      expect(sql).toContain("CREATE TABLE IF NOT EXISTS");
      expect(sql).toContain("CREATE INDEX IF NOT EXISTS");
      expect(sql).toContain(`hashtext('football_postgres_schema')`);
      expect(sql).toContain(`hashtext('${SCHEMA}:${NAMESPACE}')`);
      expect(sql).not.toContain("DROP INDEX");
      expect(sql).not.toContain("football_normalize_indexdef");
      expect(sql).not.toMatch(/\bpg_advisory_lock\s*\(/);
      expect(sql.indexOf("pg_advisory_xact_lock")).toBeLessThan(sql.indexOf("CREATE SCHEMA IF NOT EXISTS"));
    }
    expect(fake.sqlLog.some((sql) => sql === "BEGIN" || sql.startsWith("SELECT pg_advisory_xact_lock"))).toBe(false);
  });

  it("reports drifted index definitions and does not drop or recreate them", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);
    const index = plan.indexes.find((item) => item.name === "uk_openid")!;
    const stale = `CREATE UNIQUE INDEX uk_openid ON ${SCHEMA}.${index.table} USING btree (((document ->> 'stale'::text)))`;
    fake.indexDefs.get(SCHEMA)!.set(index.name, stale);

    const drifted = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(drifted.existing.indexes).toContain(index.name);
    expect(drifted.pending.indexes).not.toContain(index.name);
    expect(drifted.driftedIndexes).toEqual([
      {
        name: index.name,
        expected: normalizePostgresIndexDef(index.sql, SCHEMA),
        actual: normalizePostgresIndexDef(stale, SCHEMA),
      },
    ]);
    expect(pendingPostgresSchemaStatements(plan, drifted)).toEqual([]);

    const before = fake.sqlLog.length;
    const reported = await applyPostgresSchema(fake.query, plan);
    expect(reported.created.indexes).not.toContain(index.name);
    expect(reported.driftedIndexes).toEqual(drifted.driftedIndexes);
    // 只有索引定义漂移时不重建、不删除，也不执行任何 DDL。
    expect(reported.executed).toEqual([]);
    expect(fake.sqlLog.slice(before).some((sql) => sql.includes("DROP INDEX"))).toBe(false);
    expect(fake.indexDefs.get(SCHEMA)!.get(index.name)).toBe(stale);
  });

  it("does not report an index created with the wrong definition during the lock wait as fixed", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);
    const index = plan.indexes.find((item) => item.name === "uk_openid")!;
    const stale = `CREATE UNIQUE INDEX uk_openid ON ${SCHEMA}.${index.table} USING btree (((document ->> 'stale'::text)))`;
    fake.indexes.get(SCHEMA)!.delete(index.name);
    fake.indexDefs.get(SCHEMA)!.delete(index.name);

    const query: PostgresQueryFn = async (sql, params) => {
      if (sql.includes("pg_advisory_xact_lock")) {
        fake.indexes.get(SCHEMA)!.add(index.name);
        fake.indexDefs.get(SCHEMA)!.set(index.name, stale);
      }
      return fake.query(sql, params);
    };
    const reported = await applyPostgresSchema(query, plan);
    expect(reported.created.indexes).not.toContain(index.name);
    expect(reported.driftedIndexes.map((item) => item.name)).toEqual([index.name]);
    expect(reported.driftedIndexes[0]?.actual).toContain("stale");
    expect(fake.indexDefs.get(SCHEMA)!.get(index.name)).toBe(stale);
  });

  it("treats a PostgreSQL indexdef as unchanged when it normalizes to the planned statement", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);
    const index = plan.indexes.find((item) => item.name === "uk_openid")!;
    fake.indexDefs.get(SCHEMA)!.set(
      index.name,
      `CREATE UNIQUE INDEX uk_openid ON ${SCHEMA}.${index.table} USING btree (((document ->> 'openid'::text)))`,
    );
    const submitted = plan.indexes.find((item) => item.name === "ix_predictions_user_submitted")!;
    const submittedTable = submitted.table;
    fake.indexDefs.get(SCHEMA)!.set(
      submitted.name,
      `CREATE INDEX ${submitted.name} ON ${SCHEMA}.${submittedTable} USING btree (((document ->> 'user_id'::text)), ${SCHEMA}.${JSONB_UTC_TIMESTAMPTZ_FUNCTION}((document ->> 'submitted_at'::text)) DESC)`,
    );
    const auth = plan.authSessions.indexes[0]!;
    fake.indexDefs.get(SCHEMA)!.set(
      auth.name,
      `CREATE INDEX ${auth.name} ON ${SCHEMA}.${auth.table} USING btree (expires_at)`,
    );

    const diff = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(diff.pending.indexes).not.toContain(index.name);
    expect(diff.pending.indexes).not.toContain(submitted.name);
    expect(diff.pending.indexes).not.toContain(auth.name);
    expect(diff.driftedIndexes).toEqual([]);

    const openidDef = fake.indexDefs.get(SCHEMA)!.get(index.name);
    const submittedDef = fake.indexDefs.get(SCHEMA)!.get(submitted.name);
    const authDef = fake.indexDefs.get(SCHEMA)!.get(auth.name);
    const again = await applyPostgresSchema(fake.query, plan);
    expect(again.created.indexes).not.toContain(index.name);
    expect(again.created.indexes).not.toContain(submitted.name);
    expect(again.created.indexes).not.toContain(auth.name);
    expect(fake.indexDefs.get(SCHEMA)!.get(index.name)).toBe(openidDef);
    expect(fake.indexDefs.get(SCHEMA)!.get(submitted.name)).toBe(submittedDef);
    expect(fake.indexDefs.get(SCHEMA)!.get(auth.name)).toBe(authDef);
  });

  it("[CR-02] preserves non-default NULLS FIRST/LAST ordering while normalizing PG defaults", () => {
    const descPlanned = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')) DESC)`,
      SCHEMA,
    );
    const descNullsFirst = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')) DESC NULLS FIRST)`,
      SCHEMA,
    );
    const descNullsLast = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')) DESC NULLS LAST)`,
      SCHEMA,
    );
    expect(descNullsFirst).toBe(descPlanned);
    expect(descNullsLast).not.toBe(descPlanned);
    expect(descNullsLast).toContain("desc nulls last");

    const ascPlanned = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')))`,
      SCHEMA,
    );
    const ascNullsLast = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')) ASC NULLS LAST)`,
      SCHEMA,
    );
    const implicitNullsLast = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')) NULLS LAST)`,
      SCHEMA,
    );
    const ascNullsFirst = normalizePostgresIndexDef(
      `CREATE INDEX ix_sort ON ${SCHEMA}.docs (((document ->> 'ts')) ASC NULLS FIRST)`,
      SCHEMA,
    );
    expect(ascNullsLast).toBe(ascPlanned);
    expect(implicitNullsLast).toBe(ascPlanned);
    expect(ascNullsFirst).not.toBe(ascPlanned);
    expect(ascNullsFirst).toContain("nulls first");
  });

  it("[CR-13] attributes created objects only to the lock-winning applyPostgresSchema session", async () => {
    const fake = fakeCatalog();
    let lockChain = Promise.resolve();
    const sessionQuery: PostgresQueryFn = Object.assign(
      async (sql: string, params?: unknown[]) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
        return fake.query(sql, params);
      },
      {
        withSession: async <T>(fn: (query: PostgresQueryFn) => Promise<T>): Promise<T> => {
          const prev = lockChain;
          let release = () => {};
          lockChain = new Promise<void>((resolve) => {
            release = resolve;
          });
          await prev;
          try {
            return await fn(sessionQuery);
          } finally {
            release();
          }
        },
      },
    );

    const [first, second] = await Promise.all([
      applyPostgresSchema(sessionQuery, plan),
      applyPostgresSchema(sessionQuery, plan),
    ]);
    expect(first.created.schema).toBe(true);
    expect(first.created.tables).toEqual([
      ...plan.tables.map((t) => t.table),
      AUTH_SESSIONS_TABLE,
      ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
      ...plan.opsTables.map((t) => t.table),
    ]);
    expect(second.created).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
  });

  it("upgrades a 2f8fcd7 library when CHECK constraints omit 'local' and 'collected'", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);
    const defs = fake.constraintDefs.get(SCHEMA);
    if (defs === undefined) throw new Error("missing constraint defs");
    defs.set(
      "backup_status_target_check",
      "CHECK ((target = ANY (ARRAY['cn'::text, 'overseas'::text])))",
    );
    defs.set(
      "collector_task_state_check",
      "CHECK ((state = ANY (ARRAY['queued'::text, 'dispatched'::text, 'applied'::text, 'deferred'::text, 'expired'::text, 'failed'::text])))",
    );

    const before = await inspectPostgresSchema(fake.query, plan);
    expect(before.constraintDefs?.backup_status_target_check).not.toContain("'local'");
    expect(before.constraintDefs?.collector_task_state_check).not.toContain("'collected'");
    const first = pendingPostgresSchemaStatements(plan, diffPostgresSchema(plan, before));
    expect(first).toEqual(plan.opsMigrations.filter((item) => item.repair === "constraint").map((item) => item.sql));
    expect(first.some((sql) => sql.includes("backup_status_target_check") && sql.includes("'local'"))).toBe(true);
    expect(first.some((sql) => sql.includes("collector_task_state_check") && sql.includes("'collected'"))).toBe(true);

    await applyPostgresSchema(fake.query, plan);
    const after = await inspectPostgresSchema(fake.query, plan);
    expect(after.constraintDefs?.backup_status_target_check).toContain("'local'");
    expect(after.constraintDefs?.collector_task_state_check).toContain("'collected'");
    expect(pendingPostgresSchemaStatements(plan, diffPostgresSchema(plan, after))).toEqual([]);
  });

  it("[B0] includes collector_consumption_item, kickoff_followup_job, partial index, and B1-B4 compatible columns", async () => {
    const fake = fakeCatalog();
    const first = await applyPostgresSchema(fake.query, plan);
    expect(first.created.tables).toContain("collector_consumption_item");
    expect(first.created.tables).toContain("kickoff_followup_job");
    expect(first.created.indexes).toContain("ix_collector_consumption_item_request_attempt_status");
    expect(first.created.indexes).toContain("ix_kickoff_followup_job_status_lease");
    // 空库建表时直接以最新定义建表，不应执行冗余 DROP CONSTRAINT。
    expect(first.executed.some((sql) => sql.includes("DROP CONSTRAINT"))).toBe(false);

    const followupIndex = plan.opsIndexes.find((item) => item.name === "ix_kickoff_followup_job_status_lease")!;
    expect(followupIndex.sql).toContain("WHERE status IN ('pending','running')");
    expect(
      normalizePostgresIndexDef(
        `CREATE INDEX ix_kickoff_followup_job_status_lease ON ${SCHEMA}.kickoff_followup_job USING btree (status, lease_until) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text]))`,
        SCHEMA,
      ),
    ).toBe(normalizePostgresIndexDef(followupIndex.sql, SCHEMA));

    const expectedColumns = expectedPostgresTableColumns(plan);
    const colNames = (table: string) => expectedColumns[table]?.map((item) => item.name) ?? [];
    expect(colNames("collector_consumption_item")).toEqual([
      "request_id", "attempt_id", "consumer", "target_id", "canonical_match_id",
      "match_basis", "status", "skip_reason", "job_type", "season_id",
      "source_request_id", "source_attempt_id", "created_at", "completed_at",
    ]);
    expect(colNames("kickoff_followup_job")).toEqual([
      "canonical_match_id", "evidence_version", "match_id", "actual_start_at", "actor",
      "source", "timezone", "reason", "status", "lease_owner", "lease_until",
      "last_error", "cancelled_count", "affected_user_ids", "created_at", "updated_at", "finished_at",
    ]);
    expect(colNames("collector_result")).toEqual(
      expect.arrayContaining([
        "consumer", "observed_at", "job_type", "season_id", "mapping_version",
        "match_version", "manifest", "normalized_digest", "replayable",
      ]),
    );
    expect(colNames("collector_attempt")).toEqual(
      expect.arrayContaining(["current_page_no", "page_in_flight", "page_sent_at"]),
    );
    expect(colNames("ops_health")).toEqual(
      expect.arrayContaining([
        "manual_state", "manual_blocked_until", "c_validation_token", "c_validation_lease_until",
      ]),
    );
    expect(colNames("ops_command")).toContain("claim_token");
    expect(colNames("ops_delivery")).toContain("lease_token");
    expect(colNames("backup_status")).toEqual(
      expect.arrayContaining([
        "base_snapshot_id", "wal_snapshot_id", "published_index_json",
        "index_export_pending", "verifying_manifest_snapshot_id", "verifying_started_at",
      ]),
    );

    const inspection = await inspectPostgresSchema(fake.query, plan);
    const diff = diffPostgresSchema(plan, inspection);
    expect(diff.pending).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
    expect(diff.pendingMigrations).toEqual([]);
    expect(diff.missingColumns).toEqual([]);
    expect(diff.driftedNotNull).toEqual([]);
    expect(diff.driftedConstraints).toEqual([]);
    expect(diff.driftedIndexes).toEqual([]);

    const sqlBefore = fake.sqlLog.length;
    const second = await applyPostgresSchema(fake.query, plan);
    expect(second.executed).toEqual([]);
    const secondQueries = fake.sqlLog.slice(sqlBefore);
    expect(secondQueries.some((sql) => /\b(CREATE|ALTER|DROP)\b/i.test(sql))).toBe(false);
  });

  it("[R4-21/B0] upgrades a 2f8fcd7 legacy DB with old CHECKs, missing columns, and NOT NULL lsn, then 2nd apply executes 0 DDL", async () => {
    const fake = fakeCatalog();
    await fake.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(SCHEMA)}`);
    for (const fn of plan.functions) await fake.query(fn.sql);
    for (const table of plan.tables) await fake.query(table.sql);
    await fake.query(plan.authSessions.sql);
    await fake.query(plan.adminLoginConsumedJtis.sql);

    const legacyOpsSql = [
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_config" (version bigint PRIMARY KEY, body jsonb NOT NULL, actor text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_route" (singleton smallint PRIMARY KEY DEFAULT 1 CHECK (singleton = 1), config_version bigint NOT NULL, epoch bigint NOT NULL, active_node text NOT NULL CHECK (active_node IN ('B','C')), mode text NOT NULL CHECK (mode IN ('auto','prefer_b','prefer_c')), switched_at timestamptz NOT NULL, lease_owner text, lease_until timestamptz, drill_state jsonb CHECK (drill_state IS NULL OR (jsonb_typeof(drill_state) = 'object' AND drill_state ?& ARRAY['command_id','actor','prev_mode','prev_node','prev_epoch','drill_epoch','started_at','until'])))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_health" (node text NOT NULL, scope text NOT NULL, state text NOT NULL CHECK (state IN ('healthy','suspect','isolated','unknown','disabled','config_mismatch','cooldown')), seq bigint NOT NULL DEFAULT 0, observed_at timestamptz NOT NULL, healthy_since timestamptz, failure_count integer NOT NULL DEFAULT 0, consecutive_successes integer NOT NULL DEFAULT 0, blocked_until timestamptz, trial_id text, last_success timestamptz, last_error jsonb, slow_mode boolean NOT NULL DEFAULT false, slow_trial_ok boolean NOT NULL DEFAULT false, PRIMARY KEY (node, scope))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."collector_task" (request_id uuid PRIMARY KEY, job text NOT NULL, provider text NOT NULL, query_hash text NOT NULL, scheduled_at timestamptz NOT NULL, batch_id uuid NOT NULL, start_page integer NOT NULL DEFAULT 1, config_version bigint NOT NULL, deadline timestamptz NOT NULL, active_attempt uuid, state text NOT NULL CHECK (state IN ('queued','dispatched','applied','deferred','expired','failed')), result_digest text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (job, provider, query_hash, scheduled_at, batch_id, start_page))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."collector_attempt" (request_id uuid NOT NULL, ordinal integer NOT NULL CHECK (ordinal IN (1,2)), attempt_id uuid NOT NULL UNIQUE, node text NOT NULL, key_ref text, quota_window jsonb, reserved integer NOT NULL DEFAULT 0, known_used integer, result_class text, started_at timestamptz NOT NULL, finished_at timestamptz, reconciled_at timestamptz, PRIMARY KEY (request_id, ordinal))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_event" (event_id uuid PRIMARY KEY, kind text NOT NULL, target text NOT NULL, phase text NOT NULL, phase_seq integer NOT NULL DEFAULT 1, severity text NOT NULL CHECK (severity IN ('info','warning','error','critical')), opened_at timestamptz NOT NULL, resolved_at timestamptz, summary jsonb NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_delivery" (event_id uuid NOT NULL, phase_seq integer NOT NULL, channel text NOT NULL CHECK (channel IN ('email','telegram')), delivery_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), destination_ref text NOT NULL, status text NOT NULL CHECK (status IN ('pending','leased','sent','failed','accepted','exhausted')), lease_owner text, lease_until timestamptz, next_at timestamptz NOT NULL, tries integer NOT NULL DEFAULT 0, accepted_at timestamptz, redacted_error jsonb, PRIMARY KEY (event_id, phase_seq, channel))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_command" (command_id uuid PRIMARY KEY, actor text NOT NULL, payload_hash text NOT NULL, action text NOT NULL, reason text NOT NULL, before jsonb, after jsonb, status text NOT NULL CHECK (status IN ('pending','running','succeeded','failed','rolled_back')), created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, lease_owner text, lease_until timestamptz)`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."collector_page" (batch_id uuid NOT NULL, page_no integer NOT NULL, request_id uuid NOT NULL, query_hash text NOT NULL, node text NOT NULL, key_ref text, cursor_scope text, next_cursor text, verified_rows jsonb NOT NULL, digest text NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY (batch_id, page_no))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_process" (node text NOT NULL, role text NOT NULL, instance_id text NOT NULL, boot_id uuid NOT NULL, heartbeat_at timestamptz NOT NULL, applied_version bigint, next_wake_at timestamptz, tick_started_at timestamptz, build text, protocol integer, config_digest text, clock_offset_ms integer, PRIMARY KEY (node, role, instance_id))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_key_binding" (key_ref text NOT NULL, revision integer NOT NULL, expected_fingerprint text NOT NULL, activated_at timestamptz NOT NULL, operator text NOT NULL, active boolean NOT NULL DEFAULT true, PRIMARY KEY (key_ref, revision))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."prediction_risk" (match_id uuid NOT NULL, window_id uuid NOT NULL, opened_at timestamptz NOT NULL, original_deadline_at timestamptz NOT NULL, closed_at timestamptz, PRIMARY KEY (match_id, window_id))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."ops_daily" (report_date date PRIMARY KEY, event_id uuid NOT NULL UNIQUE, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."backup_status" (target text PRIMARY KEY CHECK (target IN ('cn','overseas')), enabled boolean NOT NULL DEFAULT false, base_id text, timeline integer, wal_end_lsn text, recoverable_at timestamptz, verified_at timestamptz, last_error jsonb, bytes bigint, updated_at timestamptz NOT NULL DEFAULT now())`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."kickoff_evidence" (match_id uuid NOT NULL, version integer NOT NULL, actual_start_at timestamptz NOT NULL, timezone text NOT NULL, source text NOT NULL, evidence_ref text NOT NULL, reason text NOT NULL, operator text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (match_id, version))`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."backup_wal_marker" (id bigserial PRIMARY KEY, committed_at timestamptz NOT NULL, lsn text NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS "${SCHEMA}"."prediction_adjustment" (prediction_id uuid NOT NULL, evidence_version integer NOT NULL, before_eligibility text NOT NULL, after_eligibility text NOT NULL, applied_result_version integer, old_score integer NOT NULL DEFAULT 0, hit_delta integer NOT NULL DEFAULT 0, valid_delta integer NOT NULL DEFAULT 0, points_delta integer NOT NULL DEFAULT 0, operator text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (prediction_id, evidence_version))`,
    ];
    for (const sql of legacyOpsSql) await fake.query(sql);
    for (const index of [...plan.indexes, ...plan.authSessions.indexes, ...plan.adminLoginConsumedJtis.indexes]) {
      await fake.query(index.sql);
    }
    for (const index of plan.opsIndexes) {
      if (["collector_result", "collector_consumption_item", "kickoff_followup_job", "collector_due_poll_pair", "collector_recovery_task"].includes(index.table)) continue;
      await fake.query(index.sql);
    }

    const beforeDiff = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(beforeDiff.pending.tables.sort()).toEqual([
      "collector_consumption_item",
      "collector_due_poll_pair",
      "collector_quota_handle",
      "collector_recovery_task",
      "collector_result",
      "kickoff_followup_job",
    ]);
    expect(beforeDiff.driftedNotNull).toEqual([
      { table: "backup_wal_marker", column: "lsn", expectedNotNull: false, actualNotNull: true },
    ]);
    expect(beforeDiff.driftedConstraints.map((item) => item.name).sort()).toEqual([
      "backup_status_target_check",
      "collector_task_state_check",
    ]);
    expect(beforeDiff.missingColumns).toEqual(
      expect.arrayContaining([
        { table: "ops_health", column: "manual_state" },
        { table: "ops_command", column: "claim_token" },
        { table: "ops_delivery", column: "lease_token" },
        { table: "collector_attempt", column: "current_page_no" },
        { table: "backup_status", column: "published_index_json" },
      ]),
    );

    await applyPostgresSchema(fake.query, plan);
    const afterDiff = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(afterDiff.pending).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
    expect(afterDiff.pendingMigrations).toEqual([]);
    expect(afterDiff.missingColumns).toEqual([]);
    expect(afterDiff.driftedNotNull).toEqual([]);
    expect(afterDiff.driftedConstraints).toEqual([]);
    expect(pendingPostgresSchemaStatements(plan, afterDiff)).toEqual([]);

    const sqlBefore = fake.sqlLog.length;
    const second = await applyPostgresSchema(fake.query, plan);
    expect(second.executed).toEqual([]);
    expect(fake.sqlLog.slice(sqlBefore).some((sql) => /\b(CREATE|ALTER|DROP)\b/i.test(sql))).toBe(false);
  });

  it("[R4-21] non-withSession concurrent applies guard DROP/ADD CONSTRAINT under advisory lock", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);
    const defs = fake.constraintDefs.get(SCHEMA)!;
    defs.set("backup_status_target_check", "CHECK ((target = ANY (ARRAY['cn'::text, 'overseas'::text])))");
    defs.set("collector_task_state_check", "CHECK ((state = ANY (ARRAY['queued'::text, 'dispatched'::text, 'applied'::text])))");
    fake.lockedExecutedLog.length = 0;

    let tail = Promise.resolve();
    const query: PostgresQueryFn = async (sql, params) => {
      if (!sql.includes("pg_advisory_xact_lock")) return fake.query(sql, params);
      const prev = tail;
      let release = () => {};
      tail = new Promise<void>((resolve) => { release = resolve; });
      await prev;
      try {
        return await fake.query(sql, params);
      } finally {
        release();
      }
    };

    await Promise.all([applyPostgresSchema(query, plan), applyPostgresSchema(query, plan)]);
    expect(fake.lockedExecutedLog.filter((s) => s.includes("DROP CONSTRAINT"))).toHaveLength(2);
    expect(fake.lockedExecutedLog.filter((s) => s.includes("ADD CONSTRAINT"))).toHaveLength(2);
    expect(fake.lockedExecutedLog).toHaveLength(4);
  });

  it("[R4-21] propagates catalog query errors from inspectPostgresSchema instead of returning undefined", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);

    for (const needle of ["information_schema.columns WHERE table_schema = $1\"", "pg_constraint", "is_nullable = 'NO'"]) {
      const failing: PostgresQueryFn = async (sql, params) => {
        if (
          (needle === "pg_constraint" && sql.includes("pg_constraint"))
          || (needle === "is_nullable = 'NO'" && sql.includes("is_nullable = 'NO'"))
          || (needle.startsWith("information_schema.columns") && sql.includes("information_schema.columns") && !sql.includes("is_nullable"))
        ) {
          throw new Error(`catalog failure: ${needle}`);
        }
        return fake.query(sql, params);
      };
      await expect(inspectPostgresSchema(failing, plan)).rejects.toThrow(`catalog failure: ${needle}`);
    }
  });

  it("[R4-21] detects missing core columns, drifted NOT NULL, and drifted CHECK constraints on any planned table", async () => {
    const fake = fakeCatalog();
    await applyPostgresSchema(fake.query, plan);
    const matchesTable = plan.tables.find((item) => item.logical === "matches")!.table;

    // 1. 缺失非 opsMigrations 核心列（auth_sessions.openid、matches.document、ops_config.actor）
    fake.columns.get(SCHEMA)!.get(AUTH_SESSIONS_TABLE)!.delete("openid");
    fake.columns.get(SCHEMA)!.get(matchesTable)!.delete("document");
    fake.columns.get(SCHEMA)!.get("ops_config")!.delete("actor");
    const missingColDiff = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(missingColDiff.missingColumns).toEqual(
      expect.arrayContaining([
        { table: AUTH_SESSIONS_TABLE, column: "openid" },
        { table: matchesTable, column: "document" },
        { table: "ops_config", column: "actor" },
      ]),
    );

    // 2. NOT NULL 双向漂移（必需列被放宽为可空 + 可空列被设为 NOT NULL）
    fake.columns.get(SCHEMA)!.get(AUTH_SESSIONS_TABLE)!.add("openid");
    fake.columns.get(SCHEMA)!.get(matchesTable)!.add("document");
    fake.columns.get(SCHEMA)!.get("ops_config")!.add("actor");
    fake.notNullColumns.get(SCHEMA)!.delete(`${AUTH_SESSIONS_TABLE}.openid`);
    fake.notNullColumns.get(SCHEMA)!.delete(`${matchesTable}._id`);
    fake.notNullColumns.get(SCHEMA)!.add("ops_health.manual_state");
    const notNullDiff = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(notNullDiff.driftedNotNull).toEqual(
      expect.arrayContaining([
        { table: AUTH_SESSIONS_TABLE, column: "openid", expectedNotNull: true, actualNotNull: false },
        { table: matchesTable, column: "_id", expectedNotNull: true, actualNotNull: false },
        { table: "ops_health", column: "manual_state", expectedNotNull: false, actualNotNull: true },
      ]),
    );

    // 3. 非迁移表的 CHECK 约束漂移 + 合法 PG 规范化表达不误报
    fake.notNullColumns.get(SCHEMA)!.add(`${AUTH_SESSIONS_TABLE}.openid`);
    fake.notNullColumns.get(SCHEMA)!.add(`${matchesTable}._id`);
    fake.notNullColumns.get(SCHEMA)!.delete("ops_health.manual_state");
    fake.constraintDefs.get(SCHEMA)!.set(
      "ops_route_drill_state_check",
      "CHECK (((drill_state IS NULL) OR ((jsonb_typeof(drill_state) = 'object'::text) AND (drill_state ?& ARRAY['command_id'::text, 'actor'::text, 'prev_mode'::text, 'prev_node'::text, 'prev_epoch'::text, 'drill_epoch'::text, 'started_at'::text, 'until'::text]))))",
    );
    const pgCheckOk = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(pgCheckOk.driftedConstraints).toEqual([]);

    fake.constraintDefs.get(SCHEMA)!.set(
      "collector_consumption_item_status_check",
      "CHECK ((status = ANY (ARRAY['pending'::text, 'applied'::text])))",
    );
    const driftedCheckDiff = diffPostgresSchema(plan, await inspectPostgresSchema(fake.query, plan));
    expect(driftedCheckDiff.driftedConstraints).toEqual([
      {
        table: "collector_consumption_item",
        name: "collector_consumption_item_status_check",
        expected: normalizePostgresCheckDef("CHECK (status IN ('pending','applied','skipped'))"),
        actual: normalizePostgresCheckDef("CHECK ((status = ANY (ARRAY['pending'::text, 'applied'::text])))"),
      },
    ]);
    expect(expectedPostgresCheckConstraints(plan).length).toBeGreaterThanOrEqual(15);
  });
});
