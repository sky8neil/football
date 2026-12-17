import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args, name) {
  return args.includes(name);
}

function required(value, message) {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(message);
  return value.trim();
}

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function assertSqlIdentifier(value, key) {
  if (!SQL_IDENTIFIER.test(value)) throw new Error(`${key} must be a valid SQL identifier`);
}

function assertPostgresDatabaseUrl(databaseUrl) {
  let protocol = "";
  try {
    protocol = new URL(databaseUrl).protocol;
  } catch {
    throw new Error("FOOTBALL_DATABASE_URL must use the postgres or postgresql protocol");
  }
  if (protocol !== "postgres:" && protocol !== "postgresql:") {
    throw new Error("FOOTBALL_DATABASE_URL must use the postgres or postgresql protocol");
  }
}

function assertNoEnvironmentMarker(value, key, marker, environment) {
  if (value.toLowerCase().includes(marker)) {
    throw new Error(`${key} must not contain ${marker} when FOOTBALL_ENVIRONMENT=${environment}`);
  }
}

function assertVpsDbEnvironmentIsolation(environment, schema, namespace) {
  if (environment === undefined || environment === "") return;
  if (environment !== "dev" && environment !== "test" && environment !== "prod") {
    throw new Error("FOOTBALL_ENVIRONMENT must be one of: dev, test, prod");
  }
  const fields = [
    ["FOOTBALL_DATABASE_SCHEMA", schema],
    ["FOOTBALL_RESOURCE_NAMESPACE", namespace],
  ];
  const forbiddenByEnv = {
    prod: ["dev", "test"],
    dev: ["test", "prod"],
    test: ["dev", "prod"],
  };
  for (const [key, value] of fields) {
    for (const marker of forbiddenByEnv[environment]) {
      assertNoEnvironmentMarker(value, key, marker, environment);
    }
  }
}

function isProductionDbTarget(environment, schema, namespace) {
  if (environment === "prod") return true;
  const folded = `${schema}\n${namespace}`.toLowerCase();
  return folded.includes("prod");
}

async function loadSchema() {
  const distPath = join(ROOT, "dist", "infrastructure", "postgres-schema.js");
  if (!existsSync(distPath)) {
    throw new Error("dist/ 尚未构建，请先运行 npm run build（或直接用 npm run vps:db）");
  }
  return import("../dist/infrastructure/postgres-schema.js");
}

async function loadClient(url) {
  const mod = await import("pg");
  const Pg = mod.default ?? mod;
  const Client = Pg.Client;
  if (typeof Client !== "function") throw new Error("pg Client export is unavailable");
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}

function schemaDiffHasDrift(diff) {
  return diff.pending.schema
    || diff.pending.tables.length > 0
    || diff.pending.indexes.length > 0
    || diff.pending.functions.length > 0
    || (diff.pendingMigrations?.length ?? 0) > 0
    || diff.driftedIndexes.length > 0
    || (diff.missingColumns?.length ?? 0) > 0
    || (diff.driftedNotNull?.length ?? 0) > 0
    || (diff.driftedConstraints?.length ?? 0) > 0;
}

function printDiff(diff, plan, pendingStatements) {
  const pendingCount =
    (diff.pending.schema ? 1 : 0) +
    diff.pending.tables.length +
    diff.pending.indexes.length +
    diff.pending.functions.length;
  const missingColumns = diff.missingColumns ?? [];
  const driftedNotNull = diff.driftedNotNull ?? [];
  const driftedConstraints = diff.driftedConstraints ?? [];
  console.log(JSON.stringify({
    schema: diff.schema,
    namespace: diff.namespace,
    inspected: diff.inspected,
    expected: {
      schema: diff.expected.schema,
      tables: diff.expected.tables,
      indexes: diff.expected.indexes,
      functions: diff.expected.functions,
    },
    existing: {
      schema: diff.existing.schema,
      tables: diff.existing.tables,
      indexes: diff.existing.indexes,
      functions: diff.existing.functions,
    },
    pending: {
      schema: diff.pending.schema,
      tables: diff.pending.tables,
      indexes: diff.pending.indexes,
      functions: diff.pending.functions,
    },
    driftedIndexes: diff.driftedIndexes,
    pendingMigrations: diff.pendingMigrations,
    missingColumns,
    driftedNotNull,
    driftedConstraints,
    counts: {
      expected_tables: diff.expected.tables.length,
      expected_indexes: diff.expected.indexes.length,
      expected_functions: diff.expected.functions.length,
      existing_tables: diff.existing.tables.length,
      existing_indexes: diff.existing.indexes.length,
      existing_functions: diff.existing.functions.length,
      pending: pendingCount + diff.pendingMigrations.length + missingColumns.length + driftedNotNull.length + driftedConstraints.length,
      drifted_indexes: diff.driftedIndexes.length,
      missing_columns: missingColumns.length,
      drifted_not_null: driftedNotNull.length,
      drifted_constraints: driftedConstraints.length,
      ops_tables: plan.opsTables.length,
      ops_indexes: plan.opsIndexes.length,
    },
  }, null, 2));
  const sql = pendingStatements(plan, diff);
  if (sql.length === 0) {
    console.log("pending_sql: none");
    return;
  }
  console.log("pending_sql:");
  for (const statement of sql) console.log(statement);
}

function expectedTablesCount(plan) {
  return plan.tables.length + 2 + plan.opsTables.length;
}
function expectedIndexesCount(plan) {
  return plan.indexes.length + 3 + plan.opsIndexes.length;
}

export async function main(args = process.argv.slice(2), env = process.env, deps = {}) {
  const connectClient = deps.connectClient ?? loadClient;
  const validateOnly = hasFlag(args, "--validate");
  const apply = hasFlag(args, "--apply");
  const allowProd = hasFlag(args, "--allow-prod");
  if (apply && (hasFlag(args, "--plan") || hasFlag(args, "--dry-run"))) {
    throw new Error("Use either --plan/--dry-run or --apply, not both");
  }
  const namespace = required(
    argValue(args, "--namespace") ?? env.FOOTBALL_RESOURCE_NAMESPACE,
    "Provide --namespace or FOOTBALL_RESOURCE_NAMESPACE",
  );
  const schema = required(
    argValue(args, "--schema") ?? env.FOOTBALL_DATABASE_SCHEMA,
    "Provide --schema or FOOTBALL_DATABASE_SCHEMA",
  );
  assertSqlIdentifier(schema, "FOOTBALL_DATABASE_SCHEMA");
  assertSqlIdentifier(namespace, "FOOTBALL_RESOURCE_NAMESPACE");
  assertVpsDbEnvironmentIsolation(env.FOOTBALL_ENVIRONMENT, schema, namespace);
  if (apply && isProductionDbTarget(env.FOOTBALL_ENVIRONMENT, schema, namespace) && !allowProd) {
    throw new Error("Refusing to --apply a production database target without --allow-prod");
  }
  const url = argValue(args, "--database-url") ?? env.FOOTBALL_DATABASE_URL;
  const trimmedUrl = typeof url === "string" ? url.trim() : "";
  if (trimmedUrl.length > 0) assertPostgresDatabaseUrl(trimmedUrl);
  const {
    applyPostgresSchema,
    buildPostgresSchemaPlan,
    diffPostgresSchema,
    inspectPostgresSchema,
    pendingPostgresSchemaStatements,
  } = await loadSchema();
  const plan = buildPostgresSchemaPlan(namespace, schema);
  if (validateOnly) {
    const requiredOps = [
      "ops_config", "ops_route", "ops_health", "collector_task", "collector_attempt",
      "ops_event", "ops_delivery", "ops_command", "collector_page", "ops_process",
      "ops_key_binding", "prediction_risk", "ops_daily", "backup_status",
      "kickoff_evidence", "prediction_adjustment", "backup_wal_marker",
      "collector_result", "collector_quota_handle",
      "collector_consumption_item", "kickoff_followup_job", "collector_due_poll_pair",
      "collector_recovery_task",
    ];
    const tables = new Set(plan.opsTables.map((item) => item.table));
    const missing = requiredOps.filter((name) => !tables.has(name));
    if (missing.length > 0) throw new Error(`missing ops tables in schema plan: ${missing.join(",")}`);
    const offline = {
      schema,
      namespace,
      ops_tables: plan.opsTables.length,
      ops_indexes: plan.opsIndexes.length,
      expected_tables: expectedTablesCount(plan),
      expected_indexes: expectedIndexesCount(plan),
      migration_order: ["new_tables_and_indexes", "read_compatible_version", "write_new_fields", "feature_flags"],
    };
    if (trimmedUrl.length === 0) {
      // 没有数据库地址只能做离线计划校验，不得声称目标库已通过。
      console.log(JSON.stringify({
        valid: true,
        target_database_checked: false,
        offline_only: true,
        ...offline,
      }, null, 2));
      return;
    }
    const client = await connectClient(trimmedUrl);
    let inspection;
    try {
      inspection = await inspectPostgresSchema(async (sql, params) => client.query(sql, params), plan);
    } finally {
      await client.end();
    }
    if (
      inspection.schemaExists
      && (inspection.columns === undefined || inspection.notNullColumns === undefined || inspection.constraintDefs === undefined)
    ) {
      throw new Error("schema validate failed: catalog column or constraint metadata is unavailable");
    }
    const diff = diffPostgresSchema(plan, inspection);
    const drift = schemaDiffHasDrift(diff);
    console.log(JSON.stringify({
      valid: !drift,
      target_database_checked: true,
      offline_only: false,
      ...offline,
      pending: diff.pending,
      pendingMigrations: diff.pendingMigrations,
      driftedIndexes: diff.driftedIndexes,
      missingColumns: diff.missingColumns,
      driftedNotNull: diff.driftedNotNull,
      driftedConstraints: diff.driftedConstraints,
    }, null, 2));
    printDiff(diff, plan, pendingPostgresSchemaStatements);
    if (drift) {
      throw new Error("schema validate failed: target database has pending or drifted objects");
    }
    return;
  }
  if (!apply) {
    let inspection = null;
    if (trimmedUrl.length > 0) {
      const client = await connectClient(trimmedUrl);
      try {
        inspection = await inspectPostgresSchema(async (sql, params) => client.query(sql, params), plan);
      } finally {
        await client.end();
      }
    }
    printDiff(diffPostgresSchema(plan, inspection), plan, pendingPostgresSchemaStatements);
    return;
  }
  const applyUrl = required(trimmedUrl, "FOOTBALL_DATABASE_URL or --database-url is required for --apply");
  const client = await connectClient(applyUrl);
  try {
    const queryFn = Object.assign(
      async (sql, params) => client.query(sql, params),
      { withSession: async (fn) => fn(async (sql, params) => client.query(sql, params)) },
    );
    const report = await applyPostgresSchema(queryFn, plan);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await client.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
