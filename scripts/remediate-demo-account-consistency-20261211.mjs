/**
 * 模块 E（可选独立执行）：演示账号一致性差异重建（2026-W48）。
 *
 * 背景：4 个手工灌入的演示/种子账号（0a000000-...-0001..0004）的缓存统计与
 * 2026-W48 榜单和结算账本不一致，导致 daily_consistency_mismatch 每天报差异。
 * 本脚本用账本重放重建这些账号的 career/season 统计与 W48 榜单，不动任何预测/结算账本。
 *
 * 安全规范：
 *   - 默认只读 dry-run，仅列出目标账号与将执行的重建动作；
 *   - --apply 必须同时带 --allow-prod（生产目标）与 --confirm-demo-accounts-unused
 *     （确认这些演示账号不再需要原始展示数据，同意按账本重建）。
 *
 * 用法（需先 npm run build）：
 *   FOOTBALL_DATABASE_URL=... FOOTBALL_DATABASE_SCHEMA=football_prod \
 *   FOOTBALL_RESOURCE_NAMESPACE=football_prod \
 *   node scripts/remediate-demo-account-consistency-20261211.mjs --dry-run
 *
 *   ... node scripts/remediate-demo-account-consistency-20261211.mjs \
 *     --apply --allow-prod --confirm-demo-accounts-unused
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const DEMO_USER_IDS = [
  "0a000000-0000-4000-8000-000000000001",
  "0a000000-0000-4000-8000-000000000002",
  "0a000000-0000-4000-8000-000000000003",
  "0a000000-0000-4000-8000-000000000004",
];
export const DEMO_PERIOD_KEY = "2026-W48";
export const DEMO_REBUILD_RESOLUTION = "remediated_demo_account_rebuild";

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

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function assertSqlIdentifier(value, key) {
  if (!SQL_IDENTIFIER.test(value)) throw new Error(`${key} must be a valid SQL identifier`);
}

function qualified(schema, table) {
  return `"${schema}"."${table}"`;
}

async function assertNoInFlightSettlement(pool, schema, namespace) {
  const matchesTable = qualified(schema, `${namespace}_matches`);
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count
       FROM ${matchesTable}
      WHERE document->>'settlement_status' IN ('settling', 'correcting')`,
  );
  const count = result.rows[0]?.count ?? 0;
  if (count > 0) {
    throw new Error(`refusing to rebuild while ${count} match(es) are settling/correcting`);
  }
  return count;
}

async function loadRuntimeModules() {
  if (!existsSync(join(ROOT, "dist", "application", "stats-rebuild-service.js"))) {
    throw new Error("dist/ 尚未构建，请先运行 npm run build");
  }
  const [
    { RebuildUserStatsService },
    { RebuildPeriodRankingsService },
    { RepositoryDailyConsistencySnapshotSource },
    { checkDailyConsistency },
    { parseLevelFirstEvalAsOf },
    { PeriodType, AnomalyType, AnomalyStatus },
    { createPostgresAppRepository },
  ] = await Promise.all([
    import(pathToFileURL(join(ROOT, "dist", "application", "stats-rebuild-service.js")).href),
    import(pathToFileURL(join(ROOT, "dist", "application", "ranking-rebuild-service.js")).href),
    import(pathToFileURL(join(ROOT, "dist", "application", "daily-consistency-snapshot.js")).href),
    import(pathToFileURL(join(ROOT, "dist", "application", "daily-consistency.js")).href),
    import(pathToFileURL(join(ROOT, "dist", "gateway", "config.js")).href),
    import(pathToFileURL(join(ROOT, "dist", "domain", "enums.js")).href),
    import(pathToFileURL(join(ROOT, "dist", "gateway", "repository-factory.js")).href),
  ]);
  return {
    RebuildUserStatsService,
    RebuildPeriodRankingsService,
    RepositoryDailyConsistencySnapshotSource,
    checkDailyConsistency,
    parseLevelFirstEvalAsOf,
    PeriodType,
    AnomalyType,
    AnomalyStatus,
    createPostgresAppRepository,
  };
}

async function resolveOpenConsistencyAnomalies(repo, AnomalyType, AnomalyStatus, now) {
  const targets = [];
  let after = null;
  for (let page = 0; page < 100; page += 1) {
    const result = await repo.anomalies.findPage({
      status: AnomalyStatus.Open,
      blocking: null,
      after,
      limit: 200,
    });
    for (const row of result.items) {
      if (row.type === AnomalyType.DailyConsistencyMismatch) targets.push(row);
    }
    if (!result.has_more || result.items.length === 0) break;
    const last = result.items[result.items.length - 1];
    after = { last_seen_at: last.last_seen_at, anomaly_id: last.anomaly_id };
  }
  for (const row of targets) {
    await repo.anomalies.update({
      ...row,
      status: AnomalyStatus.Resolved,
      resolved_at: now,
      resolution: DEMO_REBUILD_RESOLUTION,
    });
  }
  return targets.length;
}

export async function main(args = process.argv.slice(2), env = process.env, deps = {}) {
  const apply = hasFlag(args, "--apply");
  const allowProd = hasFlag(args, "--allow-prod");
  const confirmed = hasFlag(args, "--confirm-demo-accounts-unused");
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
  if (apply && !confirmed) {
    throw new Error("Refusing to --apply without --confirm-demo-accounts-unused");
  }

  const url = required(
    argValue(args, "--database-url") ?? env.FOOTBALL_DATABASE_URL,
    "FOOTBALL_DATABASE_URL or --database-url is required",
  );
  assertPostgresDatabaseUrl(url);

  const now = deps.now ?? new Date();
  const modules = await loadRuntimeModules();
  const pg = await import("pg");
  const Pg = pg.default ?? pg;
  const pool = deps.pool ?? new Pg.Pool({ connectionString: url });

  try {
    const repo = modules.createPostgresAppRepository(pool, {
      database_url: url,
      database_schema: schema,
      resource_namespace: namespace,
    });

    const existing = [];
    for (const userId of DEMO_USER_IDS) {
      const user = await repo.users.findById(userId);
      existing.push({ user_id: userId, found: user !== null });
    }
    const summary = {
      mode: apply ? "apply" : "dry-run",
      period_key: DEMO_PERIOD_KEY,
      users: existing,
      actions: apply
        ? ["rebuild_user_stats", "rebuild_period_rankings", "resolve_open_daily_consistency_anomalies"]
        : ["rebuild_user_stats", "rebuild_period_rankings", "resolve_open_daily_consistency_anomalies"],
    };

    if (!apply) {
      console.log(JSON.stringify(summary, null, 2));
      return { ...summary, applied: null };
    }

    const missing = existing.filter((row) => !row.found).map((row) => row.user_id);
    if (missing.length > 0) {
      throw new Error(`demo users not found: ${missing.join(",")}`);
    }

    await assertNoInFlightSettlement(pool, schema, namespace);

    const statsService = new modules.RebuildUserStatsService(repo);
    const rebuiltUsers = [];
    for (const userId of DEMO_USER_IDS) {
      const outcome = await statsService.rebuildUserStats(userId, now);
      rebuiltUsers.push({
        user_id: userId,
        career_level: outcome.user.career_level,
        career_best_level: outcome.user.career_best_level,
        season_stats_count: outcome.season_stats.length,
        level_state_changed: outcome.level_state_changed,
      });
    }

    const rankingService = new modules.RebuildPeriodRankingsService(repo);
    const rankingOutcome = await rankingService.rebuildPeriodRankings(
      modules.PeriodType.Week,
      DEMO_PERIOD_KEY,
      now,
    );

    const firstEvalAsOf = modules.parseLevelFirstEvalAsOf(env, env.FOOTBALL_ENVIRONMENT);
    const source = new modules.RepositoryDailyConsistencySnapshotSource(repo, firstEvalAsOf);
    const snapshot = await source.load(now, firstEvalAsOf);
    const consistency = modules.checkDailyConsistency(snapshot);
    const differenceCount = consistency.differences.length;
    const resolvedAnomalies = differenceCount === 0
      ? await resolveOpenConsistencyAnomalies(
        repo,
        modules.AnomalyType,
        modules.AnomalyStatus,
        now,
      )
      : 0;

    const result = {
      ...summary,
      applied: {
        users: rebuiltUsers,
        ranking_created_count: rankingOutcome.created_count,
        ranking_updated_count: rankingOutcome.updated_count,
        consistency_difference_count: differenceCount,
        consistency_differences: consistency.differences.slice(0, 50),
        resolved_consistency_anomalies: resolvedAnomalies,
      },
    };
    console.log(JSON.stringify(result, null, 2));
    return result;
  } finally {
    if (deps.pool === undefined) await pool.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
