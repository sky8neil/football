import {
  createPostgresAdminConsumedJtiStore,
  createPostgresAuthSessionStore,
  type AdminConsumedJtiStore,
  type AuthSessionStore,
} from "../infrastructure/postgres-auth-sessions.js";
import type { CloudBaseDb } from "../infrastructure/cloudbase-db.js";
import { createPostgresQueryFn } from "../infrastructure/postgres-document-db.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { PostgresRepositoryConfig } from "../gateway/config.js";
import {
  createPostgresAppRepository,
  createPostgresDocumentDbFromPool,
  createPostgresPool,
} from "../gateway/repository-factory.js";
import { createWechatCode2SessionHttp } from "../gateway/wechat-http.js";
import type { WechatCode2SessionHttp } from "../gateway/wechat-login.js";
import { ProviderRegistry } from "../provider/registry.js";
import type { ProviderSourcesConfig } from "../provider/sources.js";
import { createProviderFactory, type ProviderFactoryResult } from "../provider/provider-factory.js";
import { CollectorLedger } from "../provider/collector-ledger.js";
import { LocalRouteSelector } from "../ops/route-selector.js";
import { createImmediateMatchSync } from "../application/manual-match-sync.js";
import { AdminOpsService } from "../application/admin-ops.js";
import { OpsStore } from "../ops/store.js";
import { qualifiedTable } from "../infrastructure/postgres-schema.js";
import type { ImmediateMatchSync } from "../application/manual-match-control.js";
import { createActualStartOps, type ActualStartRuntime } from "../application/actual-start-ops.js";
import type { ActualStartOps } from "../application/actual-start-gate.js";
import { RebuildUserStatsService } from "../application/stats-rebuild-service.js";
import { RebuildPeriodRankingsService } from "../application/ranking-rebuild-service.js";
import { PeriodType } from "../domain/enums.js";

export interface VpsRuntime {
  db: CloudBaseDb;
  repo: AppRepository;
  sessions: AuthSessionStore;
  adminConsumedJtis: AdminConsumedJtiStore;
  wechatHttp: WechatCode2SessionHttp;
  services: { sync_match_now: ImmediateMatchSync };
  providerSources: ProviderSourcesConfig;
  providerRegistry: ProviderRegistry;
  providerFactory: ProviderFactoryResult;
  ops: AdminOpsService;
  actualStartOps: ActualStartOps;
  heartbeatProcess(input: {
    role: "api" | "worker" | "periodic";
    instance_id: string;
    boot_id: string;
    heartbeat_at: Date;
    next_wake_at?: Date | null;
    tick_started_at?: Date | null;
    applied_version?: number | null;
    build?: string | null;
    protocol?: number | null;
    config_digest?: string | null;
    clock_offset_ms?: number | null;
  }): Promise<void>;
  businessReady(): Promise<Record<string, unknown>>;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}

export interface CreateVpsRuntimeInput {
  postgres: PostgresRepositoryConfig;
  wechatHttp?: WechatCode2SessionHttp;
  env?: Record<string, string | undefined>;
}

const HEALTH_CHECK_TTL_MS = 1_500;

export function createVpsRuntime(input: CreateVpsRuntimeInput): VpsRuntime {
  const pool = createPostgresPool(input.postgres.database_url, input.env);
  const query = createPostgresQueryFn(pool);
  const db = createPostgresDocumentDbFromPool(pool, input.postgres);
  const repo = createPostgresAppRepository(pool, input.postgres, db);
  const sessions = createPostgresAuthSessionStore(query, input.postgres.database_schema);
  const adminConsumedJtis = createPostgresAdminConsumedJtiStore(
    query,
    input.postgres.database_schema,
  );
  const wechatHttp = input.wechatHttp ?? createWechatCode2SessionHttp();
  const env = input.env ?? process.env;
  const logger = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
  const databaseSchema = input.postgres.database_schema;
  const opsStore = new OpsStore(query, databaseSchema, input.postgres.resource_namespace);
  const routeSelector = new LocalRouteSelector(opsStore, env);
  const ledger = new CollectorLedger(query, databaseSchema);
  const factory = createProviderFactory({
    env,
    db,
    namespace: input.postgres.resource_namespace,
    log: logger,
    selectNode: (provider?: string, job?: string) => routeSelector.selectNode(provider, job),
    onDispatchSettled: (node) => routeSelector.releaseDispatch(node),
    ledger,
    configVersionProvider: async () => (await opsStore.getLatestConfig()).version,
  });
  const providerSources = factory.providerSources;
  const providerRegistry = factory.providerRegistry;
  const providerFactory = factory;
  const ops = new AdminOpsService(opsStore);
  let lastBindingsRefresh = 0;
  const refreshKeyBindings = async (force = false): Promise<void> => {
    if (providerSources.remote !== true) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastBindingsRefresh < 15_000) return;
    lastBindingsRefresh = nowMs;
    try {
      const bindings = await opsStore.getKeyBindings();
      const active = new Map(bindings.filter((item) => item.active).map((item) => [item.key_ref, item.expected_fingerprint]));
      for (const source of providerSources.sources) {
        for (const key of source.api_keys) {
          const expected = active.get(key.key_id);
          if (expected !== undefined) key.approved_fingerprint = expected;
        }
      }
    } catch { /* retry next interval */ }
  };
  void refreshKeyBindings(true);
  const statsRebuild = new RebuildUserStatsService(repo, null);
  const rankingRebuild = new RebuildPeriodRankingsService(repo);
  const rebuildAfterKickoff: ActualStartRuntime["rebuildAfterKickoff"] = async ({ affected_user_ids, period_key }) => {
    const now = new Date();
    for (const userId of affected_user_ids) {
      await statsRebuild.rebuildUserStats(userId, now);
    }
    if (period_key !== null) {
      await rankingRebuild.rebuildPeriodRankings(PeriodType.Week, period_key, now);
    }
    for (const board of ["career", "strength", "season"] as const) {
      await rankingRebuild.rebuildBoardSnapshot(board as never, now);
    }
  };
  const actualStartOps = createActualStartOps({
    store: opsStore,
    repo,
    env,
    rebuildAfterKickoff,
  });
  const syncMatchNow = createImmediateMatchSync({
    repo,
    client: factory.providerClient,
    providerLeagueRefs: providerSources.league_refs,
    log: logger,
  });
  let closed = false;
  let healthCache: { ok: boolean; expiresAt: number } | null = null;
  let healthInflight: Promise<boolean> | null = null;

  const readHealth = async (): Promise<boolean> => {
    let ok = false;
    try {
      await pool.query("SELECT 1");
      ok = true;
    } catch {
      ok = false;
    }
    if (closed) return false;
    healthCache = { ok, expiresAt: Date.now() + HEALTH_CHECK_TTL_MS };
    return ok;
  };

  return {
    db,
    repo,
    sessions,
    adminConsumedJtis,
    wechatHttp,
    services: { sync_match_now: syncMatchNow },
    providerSources,
    providerRegistry,
    providerFactory,
    ops,
    actualStartOps,
    async heartbeatProcess(input) {
      await refreshKeyBindings();
      await pool.query(
        `INSERT INTO ${qualifiedTable(databaseSchema, "ops_process")}
           (node, role, instance_id, boot_id, heartbeat_at, applied_version, next_wake_at, tick_started_at, build, protocol, config_digest, clock_offset_ms)
         VALUES ('A', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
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
          input.role, input.instance_id, input.boot_id, input.heartbeat_at,
          input.applied_version ?? null, input.next_wake_at ?? null, input.tick_started_at ?? null,
          input.build ?? null, input.protocol ?? null, input.config_digest ?? null, input.clock_offset_ms ?? null,
        ],
      );
    },
    async businessReady() {
      const now = new Date();
      let pgOk = false;
      try {
        await pool.query("SELECT 1");
        pgOk = true;
      } catch {
        pgOk = false;
      }
      let processes: Array<Record<string, unknown>> = [];
      try {
        const result = await pool.query(
          `SELECT role, heartbeat_at, tick_started_at, applied_version, build FROM ${qualifiedTable(input.postgres.database_schema, "ops_process")}
           WHERE node = 'A' ORDER BY heartbeat_at DESC`,
        );
        processes = result.rows as Array<Record<string, unknown>>;
      } catch {
        processes = [];
      }
      const latest = (role: string) => processes.find((row) => row.role === role)?.heartbeat_at ?? null;
      const fresh = (value: unknown): boolean => {
        if (value === null || value === undefined) return false;
        const hb = value instanceof Date ? value : new Date(String(value));
        return Number.isFinite(hb.getTime()) && now.getTime() - hb.getTime() < 45_000;
      };
      const workerHb = latest("worker");
      const opsHb = latest("ops");
      const apiHb = latest("api");
      const workerFresh = fresh(workerHb);
      const opsFresh = fresh(opsHb);
      const apiFresh = apiHb === null ? true : fresh(apiHb);
      const ready = pgOk && workerFresh && opsFresh && apiFresh;
      const reason = !pgOk ? "A_DB_ERROR" : !workerFresh ? "A_WORKER_HEARTBEAT_STALE" : !opsFresh ? "A_OPS_HEARTBEAT_STALE" : !apiFresh ? "A_API_HEARTBEAT_STALE" : null;
      return {
        node: "A",
        ready,
        reason,
        server_now: now.toISOString(),
        api: { heartbeat_at: apiHb, health: pgOk && apiFresh },
        pg: { ok: pgOk },
        worker: { heartbeat_at: workerHb, fresh: workerFresh },
        ops: { heartbeat_at: opsHb, fresh: opsFresh },
      };
    },
    healthCheck() {
      if (closed) return Promise.resolve(false);
      const now = Date.now();
      if (healthCache !== null && now < healthCache.expiresAt) {
        return Promise.resolve(healthCache.ok);
      }
      if (healthInflight !== null) return healthInflight;
      const pending = readHealth();
      healthInflight = pending;
      void pending.finally(() => {
        if (healthInflight === pending) healthInflight = null;
      }).catch(() => undefined);
      return pending;
    },
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}
