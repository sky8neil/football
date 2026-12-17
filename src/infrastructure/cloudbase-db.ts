/** CloudBase SDK 之外的最小数据库端口。生产 SDK 适配器在上线门禁切片实现。 */
export interface CloudBaseDocument extends Record<string, unknown> {
  _id: string;
}

export interface CloudBaseQueryOptions {
  order_by?: string;
  direction?: "asc" | "desc";
  order_bys?: ReadonlyArray<{ field: string; direction: "asc" | "desc" }>;
  limit?: number;
  offset?: number;
}

export type TransactionIsolationLevel = "read_committed" | "repeatable_read";

export interface TransactionOptions {
  isolationLevel?: TransactionIsolationLevel;
  readOnly?: boolean;
}

export interface AuthSessionRevoker {
  deleteByOpenid(openid: string): Promise<number>;
}

export interface CloudBaseAnomalyPageQuery {
  collection: string;
  status: string | null;
  blocking: boolean | null;
  after?: { last_seen_at: Date; anomaly_id: string } | null;
  limit: number;
}

export interface CloudBaseAuditLogPageQuery {
  collection: string;
  action: string | null;
  entity_type: string | null;
  entity_id: string | null;
  after?: { created_at: Date; audit_id: string } | null;
  limit: number;
}

export interface CloudBaseHistoryCursor {
  submitted_at: Date;
  prediction_id: string;
}

export interface CloudBasePredictionHistoryPage {
  documents: CloudBaseDocument[];
  exhausted: boolean;
  resumeCursor: CloudBaseHistoryCursor | null;
}

export interface CloudBaseDb {
  authSessions?: AuthSessionRevoker;
  /** 当前会话的查询器；只在事务内返回，供采集账本与业务写入共用同一连接。 */
  transactionQuery?(): import("./postgres-schema.js").PostgresQueryFn | null;
  get(collection: string, id: string): Promise<CloudBaseDocument | null>;
  /** 事务内行锁读取（SELECT ... FOR UPDATE）。事务外调用必须拒绝。 */
  getForUpdate?(collection: string, id: string): Promise<CloudBaseDocument | null>;
  /** 事务内按 canonical 归属锁定整组比赛（按 _id 升序 FOR UPDATE）。 */
  lockCanonicalMatches?(collection: string, canonicalMatchId: string): Promise<CloudBaseDocument[]>;
  /** 原子新增；主键或唯一索引冲突时拒绝。 */
  add(collection: string, id: string, document: CloudBaseDocument): Promise<void>;
  /** 仅合并传入字段，与 SDK doc.update 一致。 */
  update(collection: string, id: string, document: CloudBaseDocument): Promise<void>;
  /** 原子局部字段更新：底层仅改写传入字段，不读取后整行覆写。 */
  patch?(collection: string, id: string, fields: Record<string, unknown>): Promise<void>;
  query(
    collection: string,
    filter?: Record<string, unknown>,
    options?: CloudBaseQueryOptions,
  ): Promise<CloudBaseDocument[]>;
  count(collection: string, filter?: Record<string, unknown>): Promise<number>;
  distinctQuery?(
    collection: string,
    fields: readonly string[],
    filter?: Record<string, unknown>,
  ): Promise<Record<string, string>[]>;
  findPredictionHistoryPage?(params: {
    predictions_collection: string;
    matches_collection: string;
    user_id: string;
    league_id: string | null;
    season_id: string | null;
    cursor: { submitted_at: Date; prediction_id: string } | null;
    limit: number;
  }): Promise<CloudBasePredictionHistoryPage>;
  /** 专有下推：直接定位最新非终榜 snapshot_at（兼容缺失 is_final 字段）。 */
  findLatestRegularBoardSnapshot?(params: {
    collection: string;
    board: string;
    level_season_id?: string | null;
  }): Promise<CloudBaseDocument[]>;
  /** 专有游标续扫：finished 且非 voided 兜底页，按 (kickoff_at, match_id) 游标续扫。 */
  findSettlementFallbackPage?(params: {
    collection: string;
    limit: number;
    after?: { kickoff_at: Date; match_id: string } | null;
  }): Promise<CloudBaseDocument[]>;
  /**
   * 专有单条查询：已到期，或缺失 next_poll_at 且 scheduled/live 且已开球。
   * 仅 PostgreSQL 实现；未实现时仓储保留原有范围查询 + 缺失兜底。
   */
  findDueMatchesByNextPollAt?(params: {
    collection: string;
    now: Date;
    includeMissingNextPollAt: boolean;
  }): Promise<CloudBaseDocument[]>;
  /** 专有单行查询：严格晚于 after 的最早 next_poll_at；仅 PostgreSQL 实现。 */
  findEarliestNextPollAt?(params: {
    collection: string;
    after: Date;
  }): Promise<Date | null>;
  /** 专有单行查询：下一次封冠轮询时刻，已到期或缺失时间返回 after；仅 PostgreSQL 实现。 */
  findEarliestChampionPollAt?(params: {
    collection: string;
    after: Date;
  }): Promise<Date | null>;
  findAnomalyPage?(params: CloudBaseAnomalyPageQuery): Promise<CloudBaseDocument[]>;
  findAuditLogPage?(params: CloudBaseAuditLogPageQuery): Promise<CloudBaseDocument[]>;
  /** 专有聚合：按 COALESCE(canonical_match_id, match_id) 统计单场胜平负预测分布。 */
  countPredictionsByMatchGroupedByResult?(params: {
    collection: string;
    canonical_match_id: string;
  }): Promise<{ HOME: number; DRAW: number; AWAY: number }>;
  /**
   * 构造「字段 < / <= / >= 值」范围条件，返回可直接并入 query/delete filter 的对象。
   * 适配器不支持范围查询时返回 undefined（调用方退化为不带该条件）。
   */
  ltFilter?(field: string, value: unknown): Record<string, unknown> | undefined;
  lteFilter?(field: string, value: unknown): Record<string, unknown> | undefined;
  gteFilter?(field: string, value: unknown): Record<string, unknown> | undefined;
  /** 按条件删除文档（只允许用于运行日志/快照/临时数据清理），支持单批上限，返回删除条数。 */
  deleteWhere?(
    collection: string,
    filter: Record<string, unknown>,
    options?: { limit?: number },
  ): Promise<number>;
  /**
   * 构造「字段 in 数组」等值集合条件，返回可直接并入 query filter 的对象。
   * 适配器不支持时返回 undefined（调用方退化为逐条查询）。
   */
  inFilter?(field: string, values: readonly string[]): Record<string, unknown> | undefined;
  /** 构造「字段 != 值」条件；必须同时匹配字段缺失/null（legacy 文档按未设置处理）。 */
  neFilter?(field: string, value: unknown): Record<string, unknown> | undefined;
  reserveCounter?(collection: string, id: string, field: string, limit: number, initial: CloudBaseDocument): Promise<boolean>;
  adjustCounter?(collection: string, id: string, field: string, delta: number): Promise<void>;
  getCounter?(collection: string, id: string, field: string): Promise<number>;
  acquireJobLock?(
    collection: string,
    lockKey: string,
    document: CloudBaseDocument,
    now: Date,
  ): Promise<boolean>;
  renewJobLock?(
    collection: string,
    lockKey: string,
    ownerId: string,
    leaseUntil: Date,
    now: Date,
  ): Promise<boolean>;
  releaseJobLock?(
    collection: string,
    lockKey: string,
    ownerId: string,
  ): Promise<void>;
  transaction<T>(
    work: (transactionDb: CloudBaseDb) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
}

export class CloudBaseDuplicateKeyError extends Error {
  constructor(
    readonly collection: string,
    readonly indexName: string,
    readonly key: Record<string, unknown>,
  ) {
    super(`CloudBase duplicate key: ${collection}.${indexName}`);
    this.name = "CloudBaseDuplicateKeyError";
  }
}

export class CloudBaseDocumentNotFoundError extends Error {
  constructor(readonly collection: string, readonly id: string) {
    super(`CloudBase document not found: ${collection}/${id}`);
    this.name = "CloudBaseDocumentNotFoundError";
  }
}

export interface CloudBaseRepositoryConfig {
  cloud_environment_id: string;
  resource_namespace: string;
}

export const CLOUDBASE_REPOSITORY_ENV_KEYS = {
  cloud_environment_id: "FOOTBALL_CLOUD_ENVIRONMENT_ID",
  resource_namespace: "FOOTBALL_RESOURCE_NAMESPACE",
} as const;

export const CLOUDBASE_RUNTIME_COLLECTIONS = ["diag", "rate_limits"] as const;

export const COLLECTION_ALIASES: Readonly<Record<string, string>> = {
  user_season_stats: "stats",
  team_provider_mappings: "team_src_map",
  match_provider_mappings: "match_src_map",
  provider_snapshots: "provider_snaps",
  provider_reconcile_todos: "reconcile_todos",
  provider_key_state: "provider_keys",
  provider_league_state: "provider_leagues",
  deleted_openid_mappings: "deleted_openids",
  scheduler_state: "sched_state",
};

const ALIAS_TO_LOGICAL: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(COLLECTION_ALIASES).map(([logical, alias]) => [alias, logical]),
);

export function cloudBaseCollectionName(namespace: string, collection: string): string {
  const name = `${namespace}_${COLLECTION_ALIASES[collection] ?? collection}`;
  if (name.length > 30) throw new Error(`CloudBase collection name exceeds 30 characters: ${name}`);
  return name;
}

export function logicalCollectionFromPhysical(namespace: string, physical: string): string {
  const prefix = `${namespace}_`;
  if (!physical.startsWith(prefix)) return physical;
  const suffix = physical.slice(prefix.length);
  return ALIAS_TO_LOGICAL[suffix] ?? suffix;
}

export function assertCloudBaseRepositoryConfig(config: {
  cloud_environment_id: string | undefined;
  resource_namespace: string | undefined;
}): CloudBaseRepositoryConfig {
  const cloud_environment_id = config.cloud_environment_id?.trim() ?? "";
  if (!cloud_environment_id) throw new Error("FOOTBALL_CLOUD_ENVIRONMENT_ID is required");

  const resource_namespace = config.resource_namespace?.trim() ?? "";
  if (!resource_namespace) throw new Error("FOOTBALL_RESOURCE_NAMESPACE is required");

  return { cloud_environment_id, resource_namespace };
}

export function loadCloudBaseRepositoryConfig(
  env: Record<string, string | undefined>,
): CloudBaseRepositoryConfig {
  return assertCloudBaseRepositoryConfig({
    cloud_environment_id: env[CLOUDBASE_REPOSITORY_ENV_KEYS.cloud_environment_id],
    resource_namespace: env[CLOUDBASE_REPOSITORY_ENV_KEYS.resource_namespace],
  });
}
