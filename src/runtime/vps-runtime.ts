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
import { ProviderBudget } from "../provider/budget.js";
import { createProxyRouter, type ProxyRouter, type ProxyRouterRole } from "../provider/proxy-router.js";
import { ProviderRegistry } from "../provider/registry.js";
import { loadProviderSources } from "../provider/sources.js";
import { CloudBaseProviderUsageStore } from "../infrastructure/cloudbase-provider-usage.js";
import { CloudBaseProviderKeyStateStore } from "../infrastructure/cloudbase-provider-key-state.js";
import { CloudBaseProviderLeagueStateStore } from "../infrastructure/cloudbase-provider-league-state.js";
import { createImmediateMatchSync } from "../application/manual-match-sync.js";
import type { ImmediateMatchSync } from "../application/manual-match-control.js";

export interface VpsRuntime {
  db: CloudBaseDb;
  repo: AppRepository;
  sessions: AuthSessionStore;
  adminConsumedJtis: AdminConsumedJtiStore;
  wechatHttp: WechatCode2SessionHttp;
  services: { sync_match_now: ImmediateMatchSync };
  providerSources: ReturnType<typeof loadProviderSources>;
  providerRegistry: ProviderRegistry;
  proxyRouter: ProxyRouter;
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}

export interface CreateVpsRuntimeInput {
  postgres: PostgresRepositoryConfig;
  wechatHttp?: WechatCode2SessionHttp;
  env?: Record<string, string | undefined>;
  proxyRole?: ProxyRouterRole;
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
  const providerSources = loadProviderSources(env);
  const proxyRouter = createProxyRouter({
    env,
    role: input.proxyRole ?? "reader",
    log: logger,
  });
  const providerRegistry = new ProviderRegistry({
    config: providerSources,
    budget: new ProviderBudget(
      providerSources.sources,
      new CloudBaseProviderUsageStore(db, input.postgres.resource_namespace),
      logger,
    ),
    keyStateStore: new CloudBaseProviderKeyStateStore(db, input.postgres.resource_namespace),
    leagueStateStore: new CloudBaseProviderLeagueStateStore(db, input.postgres.resource_namespace),
    minimumGapMs: Number(env.FOOTBALL_PROVIDER_MIN_GAP_SECONDS ?? "3") * 1000,
    log: logger,
    proxyRouter,
  });
  const syncMatchNow = createImmediateMatchSync({
    repo,
    client: providerRegistry.asClient(),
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
    proxyRouter,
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
