import { describe, expect, it } from "vitest";
import {
  ADMIN_LOGIN_CONSUMED_JTIS_TABLE,
  AUTH_SESSIONS_TABLE,
  applyPostgresSchema,
  buildPostgresSchemaPlan,
  diffPostgresSchema,
} from "../dist/infrastructure/postgres-schema.js";
import { COLLECTION_DEFINITIONS } from "../dist/schema/collections.js";
import { QUERY_INDEXES, UNIQUE_INDEXES } from "../dist/schema/indexes.js";
import { main as vpsDbMain } from "./vps-db.mjs";

const NAMESPACE = "football_test";
const SCHEMA = "football_test";

function splitFakeBodyParts(body) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let current = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < body.length) {
        const inner = body[i];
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

function maskFakeParens(sql) {
  let out = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      out += " ";
      i += 1;
      while (i < sql.length) {
        out += " ";
        if (sql[i] === "'" && sql[i + 1] === "'") { out += " "; i += 2; continue; }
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

function createFakePgTarget() {
  const schemas = new Set();
  const tables = new Map();
  const indexes = new Map();
  const indexDefs = new Map();
  const functions = new Map();
  const constraints = new Map();
  const constraintDefs = new Map();
  const columns = new Map();
  const notNullColumns = new Map();
  const queries = [];

  const applyStatement = (statement) => {
    const schemaMatch = statement.match(/^CREATE SCHEMA IF NOT EXISTS "([^"]+)"$/);
    if (schemaMatch) {
      schemas.add(schemaMatch[1]);
      return;
    }
    const tableMatch = statement.match(/^CREATE TABLE IF NOT EXISTS "([^"]+)"\."([^"]+)"/);
    if (tableMatch) {
      const schema = tableMatch[1];
      const table = tableMatch[2];
      schemas.add(schema);
      const tSet = tables.get(schema) ?? new Set();
      tSet.add(table);
      tables.set(schema, tSet);
      const body = statement.slice(statement.indexOf("(") + 1, statement.lastIndexOf(")"));
      const byTable = columns.get(schema) ?? new Map();
      const cols = byTable.get(table) ?? new Set();
      const nn = notNullColumns.get(schema) ?? new Set();
      const cons = constraints.get(schema) ?? new Set();
      const defs = constraintDefs.get(schema) ?? new Map();
      const pkCols = [];
      for (const part of splitFakeBodyParts(body)) {
        const tablePk = part.match(/^(?:CONSTRAINT\s+"([^"]+)"\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)$/i);
        if (tablePk) {
          for (const raw of tablePk[2].split(",")) {
            const col = raw.trim().replaceAll('"', "");
            if (col) pkCols.push(col);
          }
          continue;
        }
        const named = part.match(/^CONSTRAINT "([^"]+)" (CHECK .*|UNIQUE .*|PRIMARY KEY .*)$/);
        if (named) {
          cons.add(named[1]);
          defs.set(named[1], named[2]);
          continue;
        }
        if (/^(CHECK |UNIQUE |PRIMARY KEY )/i.test(part)) continue;
        const colMatch = part.match(/^"?([A-Za-z_][A-Za-z0-9_-]*)"?\s+([\s\S]+)$/);
        if (!colMatch) continue;
        cols.add(colMatch[1]);
        const top = maskFakeParens(colMatch[2]);
        if (/\bNOT\s+NULL\b/i.test(top) || /\bPRIMARY\s+KEY\b/i.test(top)) {
          nn.add(`${table}.${colMatch[1]}`);
        }
        const checkMatch = /\bCHECK\b/i.exec(top);
        if (checkMatch !== null && checkMatch.index !== undefined) {
          const afterCheck = colMatch[2].slice(checkMatch.index + checkMatch[0].length);
          const parenMatch = afterCheck.match(/^\s*\(/);
          if (parenMatch !== null) {
            const open = checkMatch.index + checkMatch[0].length + parenMatch[0].length - 1;
            let depth = 0;
            for (let i = open; i < colMatch[2].length; i += 1) {
              if (colMatch[2][i] === "'") {
                i += 1;
                while (i < colMatch[2].length) {
                  if (colMatch[2][i] === "'" && colMatch[2][i + 1] === "'") { i += 2; continue; }
                  if (colMatch[2][i] === "'") break;
                  i += 1;
                }
                continue;
              }
              if (colMatch[2][i] === "(") depth += 1;
              else if (colMatch[2][i] === ")") {
                depth -= 1;
                if (depth === 0) {
                  cons.add(`${table}_${colMatch[1]}_check`);
                  defs.set(`${table}_${colMatch[1]}_check`, `CHECK ${colMatch[2].slice(open, i + 1)}`);
                  break;
                }
              }
            }
          }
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
    const indexMatch = statement.match(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([^"]+)" ON "([^"]+)"/);
    if (indexMatch) {
      const schema = indexMatch[2];
      const iSet = indexes.get(schema) ?? new Set();
      iSet.add(indexMatch[1]);
      indexes.set(schema, iSet);
      const iDefs = indexDefs.get(schema) ?? new Map();
      iDefs.set(indexMatch[1], statement);
      indexDefs.set(schema, iDefs);
      return;
    }
    const fnMatch = statement.match(/^CREATE OR REPLACE FUNCTION "([^"]+)"\."([^"]+)"/);
    if (fnMatch) {
      const fSet = functions.get(fnMatch[1]) ?? new Set();
      fSet.add(fnMatch[2]);
      functions.set(fnMatch[1], fSet);
    }
  };

  const query = async (sql, params) => {
    queries.push(sql);
    if (sql.includes("FROM pg_catalog.pg_namespace")) {
      return { rows: schemas.has(String(params?.[0])) ? [{ ok: 1 }] : [] };
    }
    if (sql.includes("pg_catalog.pg_tables")) {
      return { rows: [...(tables.get(String(params?.[0])) ?? [])].map((tablename) => ({ tablename })) };
    }
    if (sql.includes("pg_catalog.pg_indexes")) {
      const defs = indexDefs.get(String(params?.[0])) ?? new Map();
      return {
        rows: [...(indexes.get(String(params?.[0])) ?? [])].map((indexname) => ({
          indexname,
          indexdef: defs.get(indexname),
        })),
      };
    }
    if (sql.includes("pg_catalog.pg_proc")) {
      return { rows: [...(functions.get(String(params?.[0])) ?? [])].map((proname) => ({ proname })) };
    }
    if (sql.includes("information_schema.columns")) {
      const schema = String(params?.[0]);
      const onlyNotNull = sql.includes("is_nullable");
      const nn = notNullColumns.get(schema) ?? new Set();
      const rows = [];
      for (const [table, cols] of columns.get(schema) ?? new Map()) {
        for (const column of cols) {
          if (onlyNotNull && !nn.has(`${table}.${column}`)) continue;
          rows.push({ table_name: table, column_name: column });
        }
      }
      return { rows };
    }
    if (sql.includes("pg_catalog.pg_constraint")) {
      const schema = String(params?.[0]);
      const defs = constraintDefs.get(schema) ?? new Map();
      return {
        rows: [...(constraints.get(schema) ?? [])].map((conname) => ({
          conname,
          condef: defs.get(conname),
        })),
      };
    }
    throw new Error(`unexpected query: ${sql}`);
  };

  const sessionQuery = Object.assign(
    async (sql, params) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("SELECT pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      if (/^(CREATE|ALTER) /.test(sql)) {
        applyStatement(sql);
        return { rows: [] };
      }
      return query(sql, params);
    },
    { withSession: async (fn) => fn(sessionQuery) },
  );

  const connectClient = async () => ({
    query: async (sql, params) => query(sql, params),
    end: async () => undefined,
  });

  return {
    schemas, tables, indexes, indexDefs, functions, constraints, constraintDefs, columns, notNullColumns,
    queries, sessionQuery, connectClient,
  };
}

describe("vps-db CLI plan", () => {
  it("prints expected vs pending objects without connecting when URL is absent", async () => {
    const logs = [];
    const original = console.log;
    console.log = (...args) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      await vpsDbMain(["--namespace", NAMESPACE, "--schema", SCHEMA], {});
    } finally {
      console.log = original;
    }
    const report = JSON.parse(logs[0]);
    const plan = buildPostgresSchemaPlan(NAMESPACE, SCHEMA);
    const expected = diffPostgresSchema(plan, null).expected;
    expect(report.inspected).toBe(false);
    expect(report.expected.tables).toEqual(expected.tables);
    expect(report.expected.indexes).toEqual(expected.indexes);
    expect(report.pending.tables).toEqual(expected.tables);
    expect(report.counts.expected_tables).toBe(COLLECTION_DEFINITIONS.length + 2 + plan.opsTables.length);
    expect(report.counts.expected_indexes).toBe(UNIQUE_INDEXES.length + QUERY_INDEXES.length + 3 + plan.opsIndexes.length);
    expect(report.driftedIndexes).toEqual([]);
    expect(report.counts.drifted_indexes).toBe(0);
    expect(report.expected.tables).toContain(AUTH_SESSIONS_TABLE);
    expect(report.expected.tables).toContain(ADMIN_LOGIN_CONSUMED_JTIS_TABLE);
    expect(logs.some((line) => line.startsWith("pending_sql:"))).toBe(true);
    expect(logs.join("\n")).toContain("CREATE SCHEMA IF NOT EXISTS");
  });

  it("[R4-21] validate without a database URL reports offline-only and never claims the target DB passed", async () => {
    const logs = [];
    const original = console.log;
    console.log = (...args) => logs.push(args.map(String).join(" "));
    try {
      await vpsDbMain(["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA], {});
    } finally {
      console.log = original;
    }
    const report = JSON.parse(logs[0]);
    expect(report.valid).toBe(true);
    expect(report.offline_only).toBe(true);
    expect(report.target_database_checked).toBe(false);
  });

  it("requires apply credentials and does not invent migration tools", async () => {
    await expect(vpsDbMain(["--namespace", NAMESPACE, "--schema", SCHEMA, "--apply"], {})).rejects.toThrow(
      "FOOTBALL_DATABASE_URL or --database-url is required for --apply",
    );
  });

  it("rejects combining plan and apply", async () => {
    await expect(vpsDbMain(["--plan", "--apply", "--namespace", NAMESPACE, "--schema", SCHEMA], {})).rejects.toThrow(
      "Use either --plan/--dry-run or --apply, not both",
    );
  });

  it("refuses --apply against a production target unless --allow-prod is set, and does not connect", async () => {
    const prodUrl = "postgres://football:must-not-leak@127.0.0.1:1/football";
    await expect(
      vpsDbMain(
        ["--apply", "--namespace", "football_prod", "--schema", "football_prod", "--database-url", prodUrl],
        { FOOTBALL_ENVIRONMENT: "prod" },
      ),
    ).rejects.toThrow("Refusing to --apply a production database target without --allow-prod");
    await expect(
      vpsDbMain(
        ["--apply", "--namespace", "ft", "--schema", "Football_PROD", "--database-url", prodUrl],
        {},
      ),
    ).rejects.toThrow("Refusing to --apply a production database target without --allow-prod");
    await expect(
      vpsDbMain(
        ["--apply", "--namespace", "football_app", "--schema", "football_app"],
        { FOOTBALL_ENVIRONMENT: "prod" },
      ),
    ).rejects.toThrow("Refusing to --apply a production database target without --allow-prod");
    await expect(
      vpsDbMain(
        ["--apply", "--allow-prod", "--namespace", "football_prod", "--schema", "football_prod"],
        { FOOTBALL_ENVIRONMENT: "prod" },
      ),
    ).rejects.toThrow("FOOTBALL_DATABASE_URL or --database-url is required for --apply");
  });

  it("rejects cross-environment schema or namespace even when --allow-prod is set", async () => {
    await expect(
      vpsDbMain(
        ["--apply", "--allow-prod", "--namespace", "football_dev", "--schema", "football_prod"],
        { FOOTBALL_ENVIRONMENT: "dev" },
      ),
    ).rejects.toThrow("FOOTBALL_DATABASE_SCHEMA must not contain prod when FOOTBALL_ENVIRONMENT=dev");
    await expect(
      vpsDbMain(
        ["--namespace", "football_dev", "--schema", "football_test"],
        { FOOTBALL_ENVIRONMENT: "dev" },
      ),
    ).rejects.toThrow("FOOTBALL_DATABASE_SCHEMA must not contain test when FOOTBALL_ENVIRONMENT=dev");
    await expect(
      vpsDbMain(
        ["--namespace", "football_dev", "--schema", "football_test"],
        { FOOTBALL_ENVIRONMENT: "test" },
      ),
    ).rejects.toThrow("FOOTBALL_RESOURCE_NAMESPACE must not contain dev when FOOTBALL_ENVIRONMENT=test");
    await expect(
      vpsDbMain(
        ["--namespace", "football_test", "--schema", "football_prod"],
        { FOOTBALL_ENVIRONMENT: "prod" },
      ),
    ).rejects.toThrow("FOOTBALL_RESOURCE_NAMESPACE must not contain test when FOOTBALL_ENVIRONMENT=prod");
    await expect(
      vpsDbMain(
        ["--namespace", "football_test", "--schema", "football_test"],
        { FOOTBALL_ENVIRONMENT: "staging" },
      ),
    ).rejects.toThrow("FOOTBALL_ENVIRONMENT must be one of: dev, test, prod");
  });

  it("rejects a non-postgres URL or illegal identifier before connecting", async () => {
    const secret = "must-not-leak-db-password";
    try {
      await vpsDbMain(
        [
          "--apply",
          "--namespace",
          "football_test",
          "--schema",
          "football_test",
          "--database-url",
          `mysql://football:${secret}@127.0.0.1:3306/football`,
        ],
        {},
      );
      throw new Error("expected Fail Closed");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe("FOOTBALL_DATABASE_URL must use the postgres or postgresql protocol");
      expect(message).not.toContain(secret);
    }
    await expect(
      vpsDbMain(["--namespace", "football_test", "--schema", "football test"], {}),
    ).rejects.toThrow("FOOTBALL_DATABASE_SCHEMA must be a valid SQL identifier");
  });

  it("allows a matching dev schema plan without --allow-prod", async () => {
    const logs = [];
    const original = console.log;
    console.log = (...args) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      await vpsDbMain(
        ["--namespace", "football_dev", "--schema", "football_dev"],
        { FOOTBALL_ENVIRONMENT: "dev" },
      );
    } finally {
      console.log = original;
    }
    expect(JSON.parse(logs[0]).inspected).toBe(false);
    expect(JSON.parse(logs[0]).schema).toBe("football_dev");
  });

  it("[R4-21] --validate with DB URL inspects real schema read-only and exits non-zero on drift", async () => {
    const dbUrl = "postgres://football:secret@127.0.0.1:5432/football_test";
    const plan = buildPostgresSchemaPlan(NAMESPACE, SCHEMA);

    // 1. 完整无漂移库：--validate 通过且只读（零变更 SQL）
    const clean = createFakePgTarget();
    await applyPostgresSchema(clean.sessionQuery, plan);
    clean.queries.length = 0;
    const okLogs = [];
    const origLog = console.log;
    console.log = (...args) => okLogs.push(args.map(String).join(" "));
    try {
      await vpsDbMain(
        ["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA, "--database-url", dbUrl],
        {},
        { connectClient: clean.connectClient },
      );
    } finally {
      console.log = origLog;
    }
    const okReport = JSON.parse(okLogs[0]);
    expect(okReport.valid).toBe(true);
    expect(okReport.target_database_checked).toBe(true);
    expect(okReport.offline_only).toBe(false);
    expect(okReport.missingColumns).toEqual([]);
    expect(okReport.driftedNotNull).toEqual([]);
    expect(okReport.driftedConstraints).toEqual([]);
    expect(clean.queries.every((sql) => sql.trimStart().startsWith("SELECT"))).toBe(true);

    // 2. 空库：--validate 非零退出且不写库
    const empty = createFakePgTarget();
    const emptyLogs = [];
    console.log = (...args) => emptyLogs.push(args.map(String).join(" "));
    try {
      await expect(
        vpsDbMain(
          ["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA, "--database-url", dbUrl],
          {},
          { connectClient: empty.connectClient },
        ),
      ).rejects.toThrow("schema validate failed");
    } finally {
      console.log = origLog;
    }
    expect(JSON.parse(emptyLogs[0]).valid).toBe(false);
    expect(empty.queries.every((sql) => sql.trimStart().startsWith("SELECT"))).toBe(true);

    // 3. 故意缺失核心列（auth_sessions.openid）
    const missingCol = createFakePgTarget();
    await applyPostgresSchema(missingCol.sessionQuery, plan);
    missingCol.columns.get(SCHEMA).get(AUTH_SESSIONS_TABLE).delete("openid");
    missingCol.queries.length = 0;
    const missingLogs = [];
    console.log = (...args) => missingLogs.push(args.map(String).join(" "));
    try {
      await expect(
        vpsDbMain(
          ["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA, "--database-url", dbUrl],
          {},
          { connectClient: missingCol.connectClient },
        ),
      ).rejects.toThrow("schema validate failed");
    } finally {
      console.log = origLog;
    }
    const missingReport = JSON.parse(missingLogs[0]);
    expect(missingReport.valid).toBe(false);
    expect(missingReport.missingColumns).toEqual([{ table: AUTH_SESSIONS_TABLE, column: "openid" }]);
    expect(missingCol.queries.every((sql) => sql.trimStart().startsWith("SELECT"))).toBe(true);

    // 4. NOT NULL 漂移（auth_sessions.openid 变可空 + ops_health.manual_state 变 NOT NULL）
    const driftedNn = createFakePgTarget();
    await applyPostgresSchema(driftedNn.sessionQuery, plan);
    driftedNn.notNullColumns.get(SCHEMA).delete(`${AUTH_SESSIONS_TABLE}.openid`);
    driftedNn.notNullColumns.get(SCHEMA).add("ops_health.manual_state");
    driftedNn.queries.length = 0;
    const nnLogs = [];
    console.log = (...args) => nnLogs.push(args.map(String).join(" "));
    try {
      await expect(
        vpsDbMain(
          ["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA, "--database-url", dbUrl],
          {},
          { connectClient: driftedNn.connectClient },
        ),
      ).rejects.toThrow("schema validate failed");
    } finally {
      console.log = origLog;
    }
    const nnReport = JSON.parse(nnLogs[0]);
    expect(nnReport.valid).toBe(false);
    expect(nnReport.driftedNotNull).toEqual(
      expect.arrayContaining([
        { table: AUTH_SESSIONS_TABLE, column: "openid", expectedNotNull: true, actualNotNull: false },
        { table: "ops_health", column: "manual_state", expectedNotNull: false, actualNotNull: true },
      ]),
    );
    expect(driftedNn.queries.every((sql) => sql.trimStart().startsWith("SELECT"))).toBe(true);

    // 5. 同名旧 CHECK + 缺失新表（2f8fcd7 场景）
    const oldCheck = createFakePgTarget();
    await applyPostgresSchema(oldCheck.sessionQuery, plan);
    oldCheck.constraintDefs.get(SCHEMA).set(
      "backup_status_target_check",
      "CHECK ((target = ANY (ARRAY['cn'::text, 'overseas'::text])))",
    );
    oldCheck.tables.get(SCHEMA).delete("collector_consumption_item");
    oldCheck.queries.length = 0;
    const checkLogs = [];
    console.log = (...args) => checkLogs.push(args.map(String).join(" "));
    try {
      await expect(
        vpsDbMain(
          ["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA, "--database-url", dbUrl],
          {},
          { connectClient: oldCheck.connectClient },
        ),
      ).rejects.toThrow("schema validate failed");
    } finally {
      console.log = origLog;
    }
    const checkReport = JSON.parse(checkLogs[0]);
    expect(checkReport.valid).toBe(false);
    expect(checkReport.pending.tables).toContain("collector_consumption_item");
    expect(checkReport.driftedConstraints.map((item) => item.name)).toContain("backup_status_target_check");
    expect(oldCheck.queries.every((sql) => sql.trimStart().startsWith("SELECT"))).toBe(true);

    // 6. 目录查询出错时 --validate 必须抛出，不能静默降级为通过
    const failingClient = async () => {
      const base = await clean.connectClient();
      return {
        query: async (sql, params) => {
          if (sql.includes("information_schema.columns")) {
            throw new Error("permission denied for table columns");
          }
          return base.query(sql, params);
        },
        end: base.end,
      };
    };
    await expect(
      vpsDbMain(
        ["--validate", "--namespace", NAMESPACE, "--schema", SCHEMA, "--database-url", dbUrl],
        {},
        { connectClient: failingClient },
      ),
    ).rejects.toThrow("permission denied for table columns");
  });
});

const DATABASE_URL = process.env.FOOTBALL_TEST_DATABASE_URL ?? "";

describe.skipIf(DATABASE_URL.length === 0)("vps-db CLI isolated postgres", () => {
  it("plan then apply twice leaves extra objects and reports no pending SQL", async () => {
    const schema = "football_vps08_cli";
    const namespace = "ft";
    const { quoteIdent } = await import("../dist/infrastructure/postgres-schema.js");
    const pg = await import("pg");
    const Pg = pg.default ?? pg;
    const pool = new Pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const logs = [];
    const original = console.log;
    console.log = (...args) => logs.push(args.map(String).join(" "));
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
      logs.length = 0;
      await vpsDbMain(["--plan", "--namespace", namespace, "--schema", schema, "--database-url", DATABASE_URL], {});
      expect(JSON.parse(logs[0]).pending.schema).toBe(true);
      logs.length = 0;
      await vpsDbMain(["--apply", "--namespace", namespace, "--schema", schema, "--database-url", DATABASE_URL], {});
      const first = JSON.parse(logs[0]);
      expect(first.created.schema).toBe(true);
      await pool.query(`CREATE TABLE ${quoteIdent(schema)}.${quoteIdent("keep_me")} (id int)`);
      logs.length = 0;
      await vpsDbMain(["--apply", "--namespace", namespace, "--schema", schema, "--database-url", DATABASE_URL], {});
      const second = JSON.parse(logs[0]);
      expect(second.created).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
      expect(second.existing.tables).toContain("keep_me");
      logs.length = 0;
      await vpsDbMain(["--plan", "--namespace", namespace, "--schema", schema, "--database-url", DATABASE_URL], {});
      expect(logs.at(-1)).toBe("pending_sql: none");
      logs.length = 0;
      await vpsDbMain(["--validate", "--namespace", namespace, "--schema", schema, "--database-url", DATABASE_URL], {});
      expect(JSON.parse(logs[0]).valid).toBe(true);
      await pool.query(`ALTER TABLE ${quoteIdent(schema)}.${quoteIdent("auth_sessions")} ALTER COLUMN openid DROP NOT NULL`);
      logs.length = 0;
      await expect(
        vpsDbMain(["--validate", "--namespace", namespace, "--schema", schema, "--database-url", DATABASE_URL], {}),
      ).rejects.toThrow("schema validate failed");
      expect(JSON.parse(logs[0]).driftedNotNull).toEqual([
        { table: "auth_sessions", column: "openid", expectedNotNull: true, actualNotNull: false },
      ]);
    } finally {
      console.log = original;
      await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
      await pool.end();
    }
  });
});
