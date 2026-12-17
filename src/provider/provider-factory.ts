import type { CloudBaseDb } from "../infrastructure/cloudbase-db.js";
import { CloudBaseProviderUsageStore } from "../infrastructure/cloudbase-provider-usage.js";
import { CloudBaseProviderKeyStateStore } from "../infrastructure/cloudbase-provider-key-state.js";
import { CloudBaseProviderLeagueStateStore } from "../infrastructure/cloudbase-provider-league-state.js";
import { ProviderBudget } from "./budget.js";
import { ProviderRegistry, type ProviderRegistryClient } from "./registry.js";
import { loadProviderSources, type ProviderSourcesConfig } from "./sources.js";
import { RemoteCollectorClient, type DispatchOutcome, type SelectNodeFn, type SelectRouteFn } from "./remote-client.js";
import type { CollectorLedger } from "./collector-ledger.js";
import type { CollectorNode } from "../shared/collector-contract.js";
import type { OpsConfigSnapshot } from "../ops/route-selector.js";

export interface ProviderFactoryInput {
  env: Record<string, string | undefined>;
  db: CloudBaseDb;
  namespace: string;
  log?: (entry: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  selectNode?: SelectNodeFn;
  selectRoute?: SelectRouteFn;
  ledger?: CollectorLedger;
  /** 与采集账本同一 Postgres schema，窗口计数才能进调用方事务。 */
  databaseSchema?: string;
  approvedKeyFingerprints?: Readonly<Record<string, string>>;
  configVersionProvider?: () => Promise<number> | number;
  configSnapshotProvider?: (force?: boolean) => Promise<OpsConfigSnapshot> | OpsConfigSnapshot;
  onDispatchSettled?: (node: CollectorNode, tokenOrTrialId?: string | null, outcome?: DispatchOutcome) => Promise<void> | void;
  /** 收到响应时的时钟，用于冷却截止时间。 */
  now?: () => Date;
}

export interface ProviderFactoryResult {
  providerSources: ProviderSourcesConfig;
  providerBudget: ProviderBudget;
  providerRegistry: ProviderRegistry;
  providerClient: ProviderRegistryClient;
  remoteClient: RemoteCollectorClient | null;
}

/**
 * A 的唯一 provider 装配入口：application-runtime 与 vps-runtime 共用。
 * remote 模式由 FOOTBALL_COLLECTOR_MODE=remote 显式开启，仅构建 RemoteAdapter。
 */
export function createProviderFactory(input: ProviderFactoryInput): ProviderFactoryResult {
  const logger = input.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify(entry)));
  const providerSources = loadProviderSources(input.env);
  if (providerSources.remote === true && input.approvedKeyFingerprints !== undefined) {
    for (const source of providerSources.sources) {
      for (const key of source.api_keys) {
        const approved = input.approvedKeyFingerprints[key.key_id];
        if (approved !== undefined) key.approved_fingerprint = approved;
      }
    }
  }
  const providerKeyStateStore = new CloudBaseProviderKeyStateStore(input.db, input.namespace);
  const providerBudget = new ProviderBudget(
    providerSources.sources,
    new CloudBaseProviderUsageStore(input.db, input.namespace, input.databaseSchema),
    logger,
    { keyStateStore: providerKeyStateStore },
  );
  const remoteClient = providerSources.remote === true
    ? RemoteCollectorClient.fromEnv(input.env, {
        log: logger,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        ...(input.selectNode ? { selectNode: input.selectNode } : {}),
        ...(input.selectRoute ? { selectRoute: input.selectRoute } : {}),
        ...(input.ledger ? { ledger: input.ledger } : {}),
        ...(input.configVersionProvider ? { configVersionProvider: input.configVersionProvider } : {}),
        ...(input.configSnapshotProvider ? { configSnapshotProvider: input.configSnapshotProvider } : {}),
        ...(input.onDispatchSettled ? { onDispatchSettled: input.onDispatchSettled } : {}),
        ...(input.now ? { now: input.now } : {}),
      })
    : null;
  const providerRegistry = new ProviderRegistry({
    config: providerSources,
    budget: providerBudget,
    keyStateStore: providerKeyStateStore,
    leagueStateStore: new CloudBaseProviderLeagueStateStore(input.db, input.namespace),
    minimumGapMs: Number(input.env.FOOTBALL_PROVIDER_MIN_GAP_SECONDS ?? "3") * 1000,
    log: logger,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(remoteClient ? { remoteClient } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  return {
    providerSources,
    providerBudget,
    providerRegistry,
    providerClient: providerRegistry.asClient(),
    remoteClient,
  };
}
