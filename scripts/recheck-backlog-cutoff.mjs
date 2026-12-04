/**
 * D1 一次性处置：把 kickoff 早于截止日、仍处于 recheck_status=pending 的历史场次判为 missed。
 *
 * 默认只做 dry-run，打印将影响的场次数与按联赛分布；加 --apply 才写库。
 * 写库前会在同 schema 下建一张带时间戳的备份表，保留被选中行的完整原始文档。
 *
 * 用法：
 *   FOOTBALL_DATABASE_URL=... FOOTBALL_RESOURCE_NAMESPACE=football_prod \
 *   FOOTBALL_DATABASE_SCHEMA=football_prod \
 *   node scripts/recheck-backlog-cutoff.mjs --dry-run
 *
 *   ... node scripts/recheck-backlog-cutoff.mjs --apply --allow-prod
 *
 * 说明：判定为 missed 时必须同时把 next_poll_at 置空。否则这些 finished 场次会
 * 从复查分支掉进普通轮询分支（due-match-poll-run），继续每分钟打 5d，违背 D1 的目的。
 * 比分字段 regular_* 一律不动。
 */

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const DEFAULT_CUTOFF = "2026-12-01T00:00:00.000Z";
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const ANOMALY_TYPE = "PROVIDER_DATA_INVALID";
const ANOMALY_REASON = "recheck_abandoned_backlog";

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

function parseCutoff(value) {
  const cutoff = new Date(value);
  if (!Number.isFinite(cutoff.getTime())) throw new Error(`invalid --before value: ${value}`);
  return cutoff;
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

function backupTableName(namespace, schema) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${namespace}_matches_recheck_backlog_bk_${stamp}`.slice(0, 63);
}

function buildSelectionSql(matchesTable) {
  return `SELECT _id,
                 document->>'match_id' AS match_id,
                 document->>'league_id' AS league_id,
                 document->>'kickoff_at' AS kickoff_at,
                 document->>'recheck_at' AS recheck_at
            FROM ${matchesTable}
           WHERE document->>'recheck_status' = 'pending'
             AND document->>'kickoff_at' IS NOT NULL
             AND (document->>'kickoff_at')::timestamptz < $1::timestamptz
             AND (document->>'superseded_by') IS NULL
           ORDER BY document->>'league_id', (document->>'kickoff_at')::timestamptz`;
}

function summarize(rows, cutoff) {
  const byLeague = new Map();
  let earliestKickoff = null;
  let latestKickoff = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const league = row.league_id ?? "(unknown)";
    byLeague.set(league, (byLeague.get(league) ?? 0) + 1);
    const kickoffMs = Date.parse(row.kickoff_at);
    if (!Number.isFinite(kickoffMs)) continue;
    if (kickoffMs < earliestMs) {
      earliestMs = kickoffMs;
      earliestKickoff = row.kickoff_at;
    }
    if (kickoffMs > latestMs) {
      latestMs = kickoffMs;
      latestKickoff = row.kickoff_at;
    }
  }
  return {
    cutoff: cutoff.toISOString(),
    total: rows.length,
    by_league: [...byLeague.entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([league_id, count]) => ({ league_id, count })),
    earliest_kickoff: earliestKickoff,
    latest_kickoff: latestKickoff,
  };
}

async function applyRows(client, { matchesTable, anomaliesTable, rows, now }) {
  const nowIso = now.toISOString();
  let updated = 0;
  let anomalies = 0;
  let skipped = 0;

  for (const row of rows) {
    await client.query("BEGIN");
    try {
      const result = await client.query(
        `UPDATE ${matchesTable}
            SET document = document || $2::jsonb
          WHERE _id = $1
            AND document->>'recheck_status' = 'pending'`,
        [
          row._id,
          JSON.stringify({
            recheck_status: "missed",
            next_poll_at: null,
            updated_at: nowIso,
          }),
        ],
      );
      if (result.rowCount === 0) {
        skipped += 1;
        await client.query("ROLLBACK");
        continue;
      }
      updated += 1;

      const anomalyId = randomUUID();
      const anomalyKey = `${row.match_id}:${ANOMALY_TYPE}`;
      const exists = await client.query(
        `SELECT 1 FROM ${anomaliesTable} WHERE document->>'anomaly_key' = $1 LIMIT 1`,
        [anomalyKey],
      );
      if (exists.rowCount === 0) {
        await client.query(
          `INSERT INTO ${anomaliesTable} (_id, document) VALUES ($1, $2::jsonb)`,
          [
            anomalyId,
            JSON.stringify({
              schema_version: 1,
              anomaly_id: anomalyId,
              anomaly_key: anomalyKey,
              match_id: row.match_id,
              type: ANOMALY_TYPE,
              blocking: false,
              status: "open",
              first_seen_at: nowIso,
              last_seen_at: nowIso,
              occurrence_count: 1,
              details: {
                reason: ANOMALY_REASON,
                recheck_at: row.recheck_at,
                kickoff_at: row.kickoff_at,
              },
              resolved_at: null,
              resolution: null,
            }),
          ],
        );
        anomalies += 1;
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  return { updated, anomalies, skipped };
}

export async function main(args = process.argv.slice(2), env = process.env) {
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

  const cutoff = parseCutoff(argValue(args, "--before") ?? DEFAULT_CUTOFF);
  const url = required(
    argValue(args, "--database-url") ?? env.FOOTBALL_DATABASE_URL,
    "FOOTBALL_DATABASE_URL or --database-url is required",
  );
  assertPostgresDatabaseUrl(url);

  const matchesTable = qualified(schema, `${namespace}_matches`);
  const anomaliesTable = qualified(schema, `${namespace}_anomalies`);
  const now = new Date();

  const client = await loadClient(url);
  try {
    const selected = await client.query(buildSelectionSql(matchesTable), [cutoff.toISOString()]);
    const rows = selected.rows;
    const report = summarize(rows, cutoff);

    if (!apply) {
      console.log(JSON.stringify({ mode: "dry-run", ...report }, null, 2));
      return report;
    }

    const backupName = backupTableName(namespace, schema);
    await client.query(
      `CREATE TABLE ${qualified(schema, backupName)} AS
       SELECT * FROM ${matchesTable}
        WHERE document->>'recheck_status' = 'pending'
          AND document->>'kickoff_at' IS NOT NULL
          AND (document->>'kickoff_at')::timestamptz < $1::timestamptz
          AND (document->>'superseded_by') IS NULL`,
      [cutoff.toISOString()],
    );

    const result = await applyRows(client, { matchesTable, anomaliesTable, rows, now });
    console.log(JSON.stringify({ mode: "apply", ...report, backup_table: backupName, ...result }, null, 2));
    return { ...report, backup_table: backupName, ...result };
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
