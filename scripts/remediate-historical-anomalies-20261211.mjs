/**
 * 一次性生产存量异常清理（2026-12-11）。
 *
 * 处置两件事：
 *   1. 清理已结算历史比赛（finished + settled + result_version > 0）上误开的
 *      INVALID_FINAL_SCORE 阻塞异常；
 *   2. 处置卡死的国王杯历史延期比赛 15740181-252d-4b48-9b17-78f1e83df1c4
 *      （0 预测，延后作废 + 关闭 3 条阻塞异常 + 删除已作废旧场次映射）。
 *
 * 安全规范：
 *   - 默认只读 dry-run，必须显式 --apply 才写库；
 *   - --apply 遇到生产目标需同时 --allow-prod；
 *   - 所有写入包裹在单个 PostgreSQL 事务中，写前备份受影响行，支持幂等重跑。
 *
 * 用法：
 *   FOOTBALL_DATABASE_URL=... FOOTBALL_DATABASE_SCHEMA=football_prod \
 *   FOOTBALL_RESOURCE_NAMESPACE=football_prod \
 *   node scripts/remediate-historical-anomalies-20261211.mjs --dry-run
 *
 *   ... node scripts/remediate-historical-anomalies-20261211.mjs --apply --allow-prod
 */

import { pathToFileURL } from "node:url";

export const STUCK_MATCH_ID = "15740181-252d-4b48-9b17-78f1e83df1c4";
export const STUCK_PROVIDER_MATCH_ID = "606004";
export const STUCK_PROVIDER = "bsd";
export const STUCK_ANOMALY_TYPES = [
  "INVALID_FINAL_SCORE",
  "FINISHED_NO_SCORE",
  "PROVIDER_STATE_CONFLICT",
];
export const SETTLED_ANOMALY_RESOLUTION = "auto_resolved_historical_settled_aet_pen";
export const STUCK_ANOMALY_RESOLUTION = "remediated_historical_postponed_zero_pred";

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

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

function isProductionDbTarget(environment, schema, namespace) {
  if (environment === "prod") return true;
  return `${schema}\n${namespace}`.toLowerCase().includes("prod");
}

async function loadClient(url) {
  const mod = await import("pg");
  const Pg = mod.default ?? mod;
  const client = new Pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

function qualified(schema, table) {
  return `"${schema}"."${table}"`;
}

function backupTableName(namespace, table, stamp) {
  return `${namespace}_${table}_freeze_bk_${stamp}`.slice(0, 63);
}

function buildSettledAnomalySelectionSql(anomaliesTable, matchesTable) {
  return `SELECT a._id,
                 a.document->>'match_id' AS match_id,
                 a.document->>'type' AS type
            FROM ${anomaliesTable} a
            JOIN ${matchesTable} m
              ON m.document->>'match_id' = a.document->>'match_id'
           WHERE a.document->>'status' = 'open'
             AND (a.document->>'blocking')::boolean IS TRUE
             AND a.document->>'type' = 'INVALID_FINAL_SCORE'
             AND m.document->>'match_status' = 'finished'
             AND m.document->>'settlement_status' = 'settled'
             AND COALESCE((m.document->>'result_version')::int, 0) > 0
           ORDER BY a._id`;
}

function buildStuckAnomalySelectionSql(anomaliesTable) {
  return `SELECT a._id, a.document->>'type' AS type
            FROM ${anomaliesTable} a
           WHERE a.document->>'match_id' = $1
             AND a.document->>'status' = 'open'
             AND a.document->>'type' = ANY($2::text[])
           ORDER BY a._id`;
}

async function selectPlan(client, tables) {
  const settled = await client.query(buildSettledAnomalySelectionSql(tables.anomalies, tables.matches));
  const stuckMatch = await client.query(
    `SELECT _id,
            document->>'match_status' AS match_status,
            document->>'settlement_status' AS settlement_status,
            COALESCE((document->>'result_version')::int, 0) AS result_version
       FROM ${tables.matches}
      WHERE document->>'match_id' = $1
      LIMIT 1`,
    [STUCK_MATCH_ID],
  );
  const predictionCount = await client.query(
    `SELECT COUNT(*)::int AS count
       FROM ${tables.predictions}
      WHERE document->>'match_id' = $1`,
    [STUCK_MATCH_ID],
  );
  const stuckAnomalies = await client.query(
    buildStuckAnomalySelectionSql(tables.anomalies),
    [STUCK_MATCH_ID, STUCK_ANOMALY_TYPES],
  );
  const stuckMapping = await client.query(
    `SELECT _id, document->>'match_id' AS match_id
       FROM ${tables.matchSrcMap}
      WHERE document->>'provider' = $1
        AND document->>'provider_match_id' = $2
      ORDER BY _id`,
    [STUCK_PROVIDER, STUCK_PROVIDER_MATCH_ID],
  );

  return {
    settled_anomalies: settled.rows,
    stuck_match: stuckMatch.rows[0] ?? null,
    stuck_prediction_count: predictionCount.rows[0]?.count ?? 0,
    stuck_anomalies: stuckAnomalies.rows,
    stuck_mapping: stuckMapping.rows,
  };
}

async function backupAffectedRows(client, tables, plan, stamp) {
  const created = [];
  const settledIds = plan.settled_anomalies.map((row) => row._id);
  if (settledIds.length > 0) {
    const name = backupTableName(tables.namespace, "anomalies", stamp);
    await client.query(
      `CREATE TABLE ${qualified(tables.schema, name)} AS
       SELECT * FROM ${tables.anomalies} WHERE _id = ANY($1::text[])`,
      [settledIds],
    );
    created.push(name);
  }
  if (plan.stuck_match !== null && plan.stuck_match.settlement_status !== "voided") {
    const name = backupTableName(tables.namespace, "matches", stamp);
    await client.query(
      `CREATE TABLE ${qualified(tables.schema, name)} AS
       SELECT * FROM ${tables.matches} WHERE _id = $1`,
      [plan.stuck_match._id],
    );
    created.push(name);
  }
  const stuckAnomalyIds = plan.stuck_anomalies.map((row) => row._id);
  if (stuckAnomalyIds.length > 0) {
    const name = backupTableName(tables.namespace, "anomalies_stuck", stamp);
    await client.query(
      `CREATE TABLE ${qualified(tables.schema, name)} AS
       SELECT * FROM ${tables.anomalies} WHERE _id = ANY($1::text[])`,
      [stuckAnomalyIds],
    );
    created.push(name);
  }
  const mappingIds = plan.stuck_mapping.map((row) => row._id);
  if (mappingIds.length > 0) {
    const name = backupTableName(tables.namespace, "match_src_map", stamp);
    await client.query(
      `CREATE TABLE ${qualified(tables.schema, name)} AS
       SELECT * FROM ${tables.matchSrcMap} WHERE _id = ANY($1::text[])`,
      [mappingIds],
    );
    created.push(name);
  }
  return created;
}

async function applyPlan(client, tables, plan, now, stamp) {
  await client.query("BEGIN");
  try {
    const backupTables = await backupAffectedRows(client, tables, plan, stamp);
    const nowIso = now.toISOString();

    let resolvedSettled = 0;
    for (const row of plan.settled_anomalies) {
      const result = await client.query(
        `UPDATE ${tables.anomalies}
            SET document = document || jsonb_build_object(
                  'status', 'resolved',
                  'resolved_at', $2::text,
                  'resolution', $3::text
                )
          WHERE _id = $1
            AND document->>'status' = 'open'`,
        [row._id, nowIso, SETTLED_ANOMALY_RESOLUTION],
      );
      resolvedSettled += result.rowCount ?? 0;
    }

    let stuckResolved = 0;
    let stuckMatchUpdated = 0;
    let mappingDeleted = 0;

    if (plan.stuck_match !== null) {
      if (plan.stuck_match.settlement_status !== "voided") {
        // 事务内复查预测数，避免 dry-run 与 apply 之间新增预测。
        const predictionCheck = await client.query(
          `SELECT COUNT(*)::int AS count
             FROM ${tables.predictions}
            WHERE document->>'match_id' = $1`,
          [STUCK_MATCH_ID],
        );
        const liveCount = predictionCheck.rows[0]?.count ?? 0;
        if (liveCount !== 0) {
          throw new Error(
            `refusing to void ${STUCK_MATCH_ID}: predictions=${liveCount} (expected 0)`,
          );
        }
      }
      const matchResult = await client.query(
        `UPDATE ${tables.matches}
            SET document = document || jsonb_build_object(
                  'settlement_status', 'voided',
                  'updated_at', $2::text
                )
          WHERE _id = $1
            AND COALESCE(document->>'settlement_status', '') <> 'voided'`,
        [plan.stuck_match._id, nowIso],
      );
      stuckMatchUpdated = matchResult.rowCount ?? 0;

      const anomalyResult = await client.query(
        `UPDATE ${tables.anomalies}
            SET document = document || jsonb_build_object(
                  'status', 'resolved',
                  'resolved_at', $2::text,
                  'resolution', $3::text
                )
          WHERE document->>'match_id' = $1
            AND document->>'status' = 'open'
            AND document->>'type' = ANY($4::text[])`,
        [STUCK_MATCH_ID, nowIso, STUCK_ANOMALY_RESOLUTION, STUCK_ANOMALY_TYPES],
      );
      stuckResolved = anomalyResult.rowCount ?? 0;

      const mappingResult = await client.query(
        `DELETE FROM ${tables.matchSrcMap}
          WHERE document->>'provider' = $1
            AND document->>'provider_match_id' = $2`,
        [STUCK_PROVIDER, STUCK_PROVIDER_MATCH_ID],
      );
      mappingDeleted = mappingResult.rowCount ?? 0;
    }

    await client.query("COMMIT");
    return {
      resolved_settled_anomalies: resolvedSettled,
      stuck_match_updated: stuckMatchUpdated,
      stuck_anomalies_resolved: stuckResolved,
      stuck_mapping_deleted: mappingDeleted,
      backup_tables: backupTables,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function main(args = process.argv.slice(2), env = process.env, deps = {}) {
  const apply = hasFlag(args, "--apply");
  const allowProd = hasFlag(args, "--allow-prod");
  if (apply && (hasFlag(args, "--dry-run") || hasFlag(args, "--plan"))) {
    throw new Error("Use either --dry-run/--plan or --apply, not both");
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
  if (apply && isProductionDbTarget(env.FOOTBALL_ENVIRONMENT, schema, namespace) && !allowProd) {
    throw new Error("Refusing to --apply a production database target without --allow-prod");
  }

  const url = required(
    argValue(args, "--database-url") ?? env.FOOTBALL_DATABASE_URL,
    "FOOTBALL_DATABASE_URL or --database-url is required",
  );
  assertPostgresDatabaseUrl(url);

  const tables = {
    schema,
    namespace,
    anomalies: qualified(schema, `${namespace}_anomalies`),
    matches: qualified(schema, `${namespace}_matches`),
    predictions: qualified(schema, `${namespace}_predictions`),
    matchSrcMap: qualified(schema, `${namespace}_match_src_map`),
  };
  const now = deps.now ?? new Date();
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);

  const client = deps.client ?? await loadClient(url);
  try {
    const plan = await selectPlan(client, tables);
    const summary = {
      mode: apply ? "apply" : "dry-run",
      settled_anomaly_count: plan.settled_anomalies.length,
      settled_anomaly_matches: [...new Set(plan.settled_anomalies.map((row) => row.match_id))].length,
      stuck_match: plan.stuck_match,
      stuck_prediction_count: plan.stuck_prediction_count,
      stuck_anomaly_count: plan.stuck_anomalies.length,
      stuck_mapping_count: plan.stuck_mapping.length,
    };

    if (!apply) {
      console.log(JSON.stringify({ ...summary, settled_anomalies: plan.settled_anomalies }, null, 2));
      return { ...summary, applied: null };
    }

    if (plan.stuck_match !== null && plan.stuck_prediction_count !== 0) {
      throw new Error(
        `refusing to void ${STUCK_MATCH_ID}: predictions=${plan.stuck_prediction_count} (expected 0)`,
      );
    }

    const applied = await applyPlan(client, tables, plan, now, stamp);
    console.log(JSON.stringify({ ...summary, applied }, null, 2));
    return { ...summary, applied };
  } finally {
    if (deps.client === undefined) await client.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
