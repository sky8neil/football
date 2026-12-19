import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { newUuid } from "../domain/ids.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { qualifiedTable } from "../infrastructure/postgres-schema.js";
import { emptyQueryFromRequest, type CollectorRequest } from "../shared/collector-contract.js";
import { stripBucketLimits, type ProviderUsageBucket } from "./budget.js";

export class CollectorResultExpiredError extends Error {
  readonly receipts: ReadonlyArray<{ requestId: string; attemptId: string }>;
  constructor(
    receipts: ReadonlyArray<{ requestId: string; attemptId: string }>,
    message = "collector result deadline exceeded",
  ) {
    super(message);
    this.name = "CollectorResultExpiredError";
    this.receipts = receipts;
  }
}

export interface CollectorReceiptRef {
  sync_context?: CollectorSyncContext;
  request_id: string;
  attempt_id: string;
  job: string;
  observed_at?: string;
  cache_state?: "collected" | "applied";
}

export interface CollectorSkippedTargetRef {
  receipt: CollectorReceiptRef;
  targetId: string;
  provider?: string;
  providerMatchId?: string;
  reason: string;
  seasonId?: string | null;
}

export type CollectorSyncSourcePurpose =
  | "primary_window"
  | "comparison_secondary"
  | "comparison_fallback"
  | "schedule_sync"
  | "full_season"
  | "comparison_only"
  | "recheck"
  | "reconcile"
  | "manual_sync";

export interface CollectorSyncWindow {
  mode: "active_window" | "kickoff_range" | "season" | "date_range";
  league_id?: string | null;
  from?: string | null;
  to?: string | null;
  min_kickoff_ms?: number | null;
  max_kickoff_ms?: number | null;
  is_secondary_probe?: boolean;
  multi_season_probe?: boolean;
  finished_only?: boolean;
}

export interface CollectorSyncContext {
  season_id: string | null;
  season_ids?: readonly string[] | null;
  window: CollectorSyncWindow | null;
  target_match_ids: readonly string[] | null;
  filter_mode: "target_match_ids" | "kickoff_bounds" | "season_only" | "non_replayable";
  source_purpose: CollectorSyncSourcePurpose;
}

export interface DuePollGroupTarget {
  target_id: string;
  canonical_match_id: string;
  match_id: string;
  league_id: string;
  kickoff_at: string;
  match_basis: Record<string, unknown>;
}

export interface DuePollFallbackAttemptRecord {
  source_id: string;
  priority: number;
  request_id: string | null;
  attempt_id: string | null;
  status: "pending" | "hit" | "miss" | "empty" | "failed";
  observed_at?: string | null;
}

export interface CollectorDuePollPair {
  poll_batch_id: string;
  canonical_match_id: string;
  match_id: string;
  league_id: string;
  kickoff_at: Date;
  primary_request_id: string | null;
  primary_attempt_id: string | null;
  primary_role: string;
  primary_status: "not_requested" | "pending" | "empty" | "failed" | "succeeded";
  fallback_request_id: string | null;
  fallback_attempt_id: string | null;
  fallback_role: string;
  fallback_status: "not_requested" | "pending" | "empty" | "failed" | "succeeded";
  fallback_source_id?: string | null;
  fallback_source_priority?: number | null;
  next_fallback_sources?: string[];
  fallback_attempts?: DuePollFallbackAttemptRecord[];
  awaiting_fallback: boolean;
  consumed: boolean;
  deadline_at: Date | null;
  observed_at: Date | null;
}

export interface CollectorRecoveryTask {
  recovery_id: string;
  source_request_id: string;
  source_attempt_id: string;
  consumer: "due_match_poll" | "fixture_sync";
  business_lock_key: string;
  producer_lease_owner: string | null;
  producer_lease_generation: string | null;
  observed_at: Date;
  payload_expires_at: Date;
  status: "pending" | "recovered" | "closed" | "expired";
  close_reason: string | null;
  recovery_request_id: string | null;
  recovery_attempt_id: string | null;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

export type CreateRecoveryBatchResult =
  | {
      status: "ready";
      recoveryRow: ApplicableCollectedResult;
      recoveryRequestId: string;
      recoveryAttemptId: string;
      recoveryDeadline: Date;
    }
  | {
      status: "expired" | "already_closed" | "already_consumed" | "missing_source";
    };

export interface CollectorDispatchContext {
  consumer: "due_match_poll" | "fixture_sync" | "query";
  jobType?: string | null;
  seasonId?: string | null;
  syncContext?: CollectorSyncContext | null;
  mappingVersion?: string | null;
  matchVersion?: number | null;
  businessLockKey?: string | null;
  producerLeaseOwner?: string | null;
  producerLeaseGeneration?: string | null;
  emptyReceipts?: CollectorReceiptRef[];
  skippedTargets?: CollectorSkippedTargetRef[];
  flushedSkippedKeys?: Set<string>;
  duePollBatchId?: string | null;
  duePollRole?: "primary" | "fallback" | null;
  duePollTargets?: readonly DuePollGroupTarget[] | null;
  duePollAwaitFallback?: boolean;
  duePollDeadlineAt?: string | null;
  duePollFallbackSourceId?: string | null;
  duePollFallbackSourcePriority?: number | null;
  duePollNextFallbackSources?: readonly string[] | null;
}

const collectorDispatchContext = new AsyncLocalStorage<CollectorDispatchContext>();

export function runWithCollectorContext<T>(ctx: CollectorDispatchContext, fn: () => T): T {
  return collectorDispatchContext.run(ctx, fn);
}

export function activeCollectorContext(): CollectorDispatchContext | undefined {
  return collectorDispatchContext.getStore();
}

export function buildChildCollectorContext(
  overrides: Partial<CollectorDispatchContext>,
): CollectorDispatchContext {
  const parent = collectorDispatchContext.getStore();
  return {
    consumer: overrides.consumer ?? parent?.consumer ?? "fixture_sync",
    ...(overrides.jobType !== undefined
      ? { jobType: overrides.jobType }
      : parent?.jobType !== undefined ? { jobType: parent.jobType } : {}),
    ...(overrides.seasonId !== undefined
      ? { seasonId: overrides.seasonId }
      : parent?.seasonId !== undefined ? { seasonId: parent.seasonId } : {}),
    ...(overrides.syncContext !== undefined
      ? { syncContext: overrides.syncContext }
      : parent?.syncContext !== undefined ? { syncContext: parent.syncContext } : {}),
    ...(overrides.mappingVersion !== undefined
      ? { mappingVersion: overrides.mappingVersion }
      : parent?.mappingVersion !== undefined ? { mappingVersion: parent.mappingVersion } : {}),
    ...(overrides.matchVersion !== undefined
      ? { matchVersion: overrides.matchVersion }
      : parent?.matchVersion !== undefined ? { matchVersion: parent.matchVersion } : {}),
    ...(overrides.businessLockKey !== undefined
      ? { businessLockKey: overrides.businessLockKey }
      : parent?.businessLockKey !== undefined ? { businessLockKey: parent.businessLockKey } : {}),
    ...(overrides.producerLeaseOwner !== undefined
      ? { producerLeaseOwner: overrides.producerLeaseOwner }
      : parent?.producerLeaseOwner !== undefined ? { producerLeaseOwner: parent.producerLeaseOwner } : {}),
    ...(overrides.producerLeaseGeneration !== undefined
      ? { producerLeaseGeneration: overrides.producerLeaseGeneration }
      : parent?.producerLeaseGeneration !== undefined ? { producerLeaseGeneration: parent.producerLeaseGeneration } : {}),
    ...(parent?.emptyReceipts !== undefined
      ? { emptyReceipts: parent.emptyReceipts }
      : overrides.emptyReceipts !== undefined ? { emptyReceipts: overrides.emptyReceipts } : {}),
    ...(parent?.skippedTargets !== undefined
      ? { skippedTargets: parent.skippedTargets }
      : overrides.skippedTargets !== undefined ? { skippedTargets: overrides.skippedTargets } : {}),
    ...(parent?.flushedSkippedKeys !== undefined
      ? { flushedSkippedKeys: parent.flushedSkippedKeys }
      : overrides.flushedSkippedKeys !== undefined ? { flushedSkippedKeys: overrides.flushedSkippedKeys } : {}),
    ...(overrides.duePollBatchId !== undefined
      ? { duePollBatchId: overrides.duePollBatchId }
      : parent?.duePollBatchId !== undefined ? { duePollBatchId: parent.duePollBatchId } : {}),
    ...(overrides.duePollRole !== undefined
      ? { duePollRole: overrides.duePollRole }
      : parent?.duePollRole !== undefined ? { duePollRole: parent.duePollRole } : {}),
    ...(overrides.duePollTargets !== undefined
      ? { duePollTargets: overrides.duePollTargets }
      : parent?.duePollTargets !== undefined ? { duePollTargets: parent.duePollTargets } : {}),
    ...(overrides.duePollAwaitFallback !== undefined
      ? { duePollAwaitFallback: overrides.duePollAwaitFallback }
      : parent?.duePollAwaitFallback !== undefined ? { duePollAwaitFallback: parent.duePollAwaitFallback } : {}),
    ...(overrides.duePollDeadlineAt !== undefined
      ? { duePollDeadlineAt: overrides.duePollDeadlineAt }
      : parent?.duePollDeadlineAt !== undefined ? { duePollDeadlineAt: parent.duePollDeadlineAt } : {}),
    ...(overrides.duePollFallbackSourceId !== undefined
      ? { duePollFallbackSourceId: overrides.duePollFallbackSourceId }
      : parent?.duePollFallbackSourceId !== undefined ? { duePollFallbackSourceId: parent.duePollFallbackSourceId } : {}),
    ...(overrides.duePollFallbackSourcePriority !== undefined
      ? { duePollFallbackSourcePriority: overrides.duePollFallbackSourcePriority }
      : parent?.duePollFallbackSourcePriority !== undefined ? { duePollFallbackSourcePriority: parent.duePollFallbackSourcePriority } : {}),
    ...(overrides.duePollNextFallbackSources !== undefined
      ? { duePollNextFallbackSources: overrides.duePollNextFallbackSources }
      : parent?.duePollNextFallbackSources !== undefined ? { duePollNextFallbackSources: parent.duePollNextFallbackSources } : {}),
  };
}

export function recordEmptyCollectorReceipt(receipt: CollectorReceiptRef): void {
  const store = collectorDispatchContext.getStore();
  if (store?.emptyReceipts === undefined) return;
  if (store.emptyReceipts.some((item) => item.request_id === receipt.request_id && item.attempt_id === receipt.attempt_id)) {
    return;
  }
  store.emptyReceipts.push(receipt);
}

export function recordSkippedCollectorTarget(
  fixture: { provider?: unknown; fixture?: { id?: unknown }; collector_receipt?: unknown } | null | undefined,
  reason: string,
  seasonId?: string | null,
): void {
  const store = collectorDispatchContext.getStore();
  if (store?.skippedTargets === undefined || fixture === null || fixture === undefined) return;
  const rawReceipt = fixture.collector_receipt as CollectorReceiptRef | undefined;
  if (
    rawReceipt === undefined ||
    typeof rawReceipt.request_id !== "string" ||
    rawReceipt.request_id.length === 0 ||
    typeof rawReceipt.attempt_id !== "string" ||
    rawReceipt.attempt_id.length === 0 ||
    typeof rawReceipt.job !== "string" ||
    rawReceipt.job.length === 0
  ) {
    return;
  }
  const targetId = fixtureManifestTargetId(fixture);
  if (targetId === null) return;
  const provider = typeof fixture.provider === "string" && fixture.provider.length > 0 ? fixture.provider : undefined;
  const rawId = fixture.fixture?.id;
  const providerMatchId = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : undefined;
  if (store.skippedTargets.some((item) =>
    item.receipt.request_id === rawReceipt.request_id &&
    item.receipt.attempt_id === rawReceipt.attempt_id &&
    item.targetId === targetId)) {
    return;
  }
  store.skippedTargets.push({
    receipt: {
      request_id: rawReceipt.request_id,
      attempt_id: rawReceipt.attempt_id,
      job: rawReceipt.job,
      ...(typeof rawReceipt.observed_at === "string" && rawReceipt.observed_at.length > 0 ? { observed_at: rawReceipt.observed_at } : {}),
      ...(rawReceipt.cache_state !== undefined ? { cache_state: rawReceipt.cache_state } : {}),
    },
    targetId,
    ...(provider === undefined ? {} : { provider }),
    ...(providerMatchId === undefined || providerMatchId.length === 0 ? {} : { providerMatchId }),
    reason,
    ...(seasonId === undefined ? {} : { seasonId }),
  });
}

const COLLECTOR_LIST_RECEIPT = Symbol.for("football.collector_receipt");

export function attachCollectorReceiptToArray<T>(rows: T[], receipt: CollectorReceiptRef): T[] {
  Object.defineProperty(rows, COLLECTOR_LIST_RECEIPT, {
    value: receipt,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return rows;
}

export function readCollectorReceiptFromList(value: unknown): CollectorReceiptRef | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as Record<symbol, unknown>)[COLLECTOR_LIST_RECEIPT];
  if (raw === null || typeof raw !== "object") return undefined;
  const item = raw as {
    request_id?: unknown;
    attempt_id?: unknown;
    job?: unknown;
    observed_at?: unknown;
    cache_state?: unknown;
  };
  if (typeof item.request_id !== "string" || item.request_id.length === 0) return undefined;
  if (typeof item.attempt_id !== "string" || item.attempt_id.length === 0) return undefined;
  if (typeof item.job !== "string" || item.job.length === 0) return undefined;
  return {
    request_id: item.request_id,
    attempt_id: item.attempt_id,
    job: item.job,
    ...(typeof item.observed_at === "string" && item.observed_at.length > 0 ? { observed_at: item.observed_at } : {}),
    ...(item.cache_state === "collected" || item.cache_state === "applied" ? { cache_state: item.cache_state } : {}),
  };
}

export interface ConsumptionManifestItem {
  target_id: string;
  canonical_match_id: string | null;
  match_basis: Record<string, unknown>;
}

export interface ConsumptionItemOutcome {
  status: "applied" | "skipped";
  skipReason?: string | null;
  canonicalMatchId?: string | null;
}

export function normalizeConsumptionManifestItems(
  items: readonly ConsumptionManifestItem[],
  dedupeByCanonical = false,
): ConsumptionManifestItem[] {
  const byTarget = new Map<string, ConsumptionManifestItem>();
  const seenCanonical = new Set<string>();
  const sortedInput = [...items].sort((left, right) => {
    const lc = left.canonical_match_id ?? left.target_id;
    const rc = right.canonical_match_id ?? right.target_id;
    return lc.localeCompare(rc) || left.target_id.localeCompare(right.target_id);
  });
  for (const item of sortedInput) {
    if (!item.target_id) continue;
    if (dedupeByCanonical && item.canonical_match_id !== null) {
      if (seenCanonical.has(item.canonical_match_id)) continue;
      seenCanonical.add(item.canonical_match_id);
    }
    const existing = byTarget.get(item.target_id);
    if (existing === undefined) {
      byTarget.set(item.target_id, {
        target_id: item.target_id,
        canonical_match_id: item.canonical_match_id,
        match_basis: { ...item.match_basis },
      });
    } else {
      byTarget.set(item.target_id, {
        target_id: item.target_id,
        canonical_match_id: existing.canonical_match_id ?? item.canonical_match_id,
        match_basis: { ...existing.match_basis, ...item.match_basis },
      });
    }
  }
  return [...byTarget.values()].sort((left, right) => {
    const lc = left.canonical_match_id ?? left.target_id;
    const rc = right.canonical_match_id ?? right.target_id;
    return lc.localeCompare(rc) || left.target_id.localeCompare(right.target_id);
  });
}

export function extractFixtureManifestTargets(payload: unknown): ConsumptionManifestItem[] {
  const rows = Array.isArray(payload) ? payload : payload !== null && typeof payload === "object" ? [payload] : [];
  const items: ConsumptionManifestItem[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
    const obj = row as {
      provider?: unknown;
      fixture?: { id?: unknown; date?: unknown; status?: { short?: unknown } };
      league?: { id?: unknown; season?: unknown };
    };
    const rawId = obj.fixture?.id;
    if (rawId === undefined || rawId === null || String(rawId).trim().length === 0) continue;
    const provider = typeof obj.provider === "string" && obj.provider.length > 0 ? obj.provider : "api_football";
    const providerMatchId = String(rawId).trim();
    items.push({
      target_id: `${provider}:${providerMatchId}`,
      canonical_match_id: null,
      match_basis: {
        provider,
        provider_match_id: providerMatchId,
        league_provider_id: obj.league?.id ?? null,
        season: obj.league?.season ?? null,
        kickoff_at: obj.fixture?.date ?? null,
        raw_status: obj.fixture?.status?.short ?? null,
      },
    });
  }
  return normalizeConsumptionManifestItems(items);
}

export interface ApplicableCollectedResult {
  request_id: string;
  attempt_id: string;
  job: string;
  provider: string;
  batch_id: string;
  deadline: Date;
  expires_at: Date;
  collected_at: Date;
  payload: unknown;
  digest: string;
  consumer: string | null;
  observed_at: Date | null;
  job_type: string | null;
  season_id: string | null;
  mapping_version: string | null;
  match_version: number | null;
  manifest: {
    consumer?: string;
    complete?: boolean;
    items?: ConsumptionManifestItem[];
    sync_context?: CollectorSyncContext | null;
    poll_batch_id?: string;
    role?: "primary" | "fallback";
    awaiting_fallback?: boolean;
    source_request_id?: string;
    source_attempt_id?: string;
    fallback_source_id?: string;
    fallback_source_priority?: number;
    next_fallback_sources?: string[];
  } | null;
  normalized_digest: string | null;
  replayable: boolean;
}

function canonicalJsonString(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonString(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonString(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computeNormalizedDigest(payload: unknown): string {
  return createHash("sha256").update(canonicalJsonString(payload)).digest("hex");
}

export function fixtureManifestTargetId(fixture: { provider?: unknown; fixture?: { id?: unknown } }): string | null {
  const rawId = fixture.fixture?.id;
  if (rawId === undefined || rawId === null || String(rawId).trim().length === 0) return null;
  const provider = typeof fixture.provider === "string" && fixture.provider.length > 0 ? fixture.provider : "api_football";
  return `${provider}:${String(rawId).trim()}`;
}

export function isPureQueryJob(job: string): boolean {
  return job === "teams" || job === "search" || job === "champion";
}

function deterministicUuid(seed: string): string {
  const bytes = createHash("sha256").update(seed, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export type CollectorFinishOutcome =
  | "collected"
  | "deferred"
  | "partial"
  | "expired"
  | "stale_attempt"
  | "applied"
  | "failed"
  | "unknown"
  | "not_executed";

export interface CollectorTaskHandle {
  request_id: string;
  batch_id: string;
  start_page: number;
  ordinal: number;
  attempt_id: string;
  applied?: boolean;
  collected?: boolean;
  cached?: boolean;
  expired?: boolean;
  result_state?: "collected" | "applied";
  observed_at?: Date | null;
  result_payload?: unknown;
  /** 误预留已在本事务释放，调用方不得再结算一次。 */
  quota_settled?: boolean;
  /** 事务内复查发现路由/配置/节点或密钥已变更，已回滚并要求调用方重新选路。 */
  reselect_required?: boolean;
  reselect_reason?: string;
}

export interface CollectorQuotaHandleInput {
  handle_id: string;
  source_id: string;
  key_ref: string | null;
  job: string;
  buckets: unknown;
  reserved: number;
}

export interface QuotaSettlementOutcome {
  execution: "none" | "started" | "complete" | "unknown";
  calls: number | null;
}

export interface QuotaSettlementPlan {
  releaseUnits: number;
  settlementState: "released" | "settled" | "held";
  knownUsed: number | null;
}

/** 同一 handle 的结算口径。页用量大于 0 时 execution=none 不得全额释放，也不得把 known_used 写成 0。 */
export function quotaSettlementPlan(
  reserved: number,
  knownUsed: number | null,
  outcome: QuotaSettlementOutcome,
): QuotaSettlementPlan {
  const safeReserved = Math.max(0, Math.floor(reserved));
  const recorded = knownUsed === null ? null : Math.max(0, Math.floor(knownUsed));
  const pageSum = recorded ?? 0;
  if (outcome.execution === "unknown" || outcome.calls === null) {
    return { releaseUnits: 0, settlementState: "held", knownUsed: recorded };
  }
  if (pageSum > 0 && outcome.execution === "none") {
    return {
      releaseUnits: Math.max(0, safeReserved - pageSum),
      settlementState: "settled",
      knownUsed: recorded,
    };
  }
  if (outcome.execution === "none" && outcome.calls > 0) {
    return {
      releaseUnits: Math.max(0, safeReserved - outcome.calls),
      settlementState: "settled",
      knownUsed: outcome.calls,
    };
  }
  if (outcome.execution === "none" && outcome.calls === 0 && pageSum === 0) {
    return { releaseUnits: safeReserved, settlementState: "released", knownUsed: 0 };
  }
  if (
    (outcome.execution === "started" || outcome.execution === "complete")
    && Number.isInteger(outcome.calls)
    && outcome.calls >= 0
  ) {
    return {
      releaseUnits: Math.max(0, safeReserved - outcome.calls),
      settlementState: "settled",
      knownUsed: outcome.calls,
    };
  }
  return { releaseUnits: 0, settlementState: "held", knownUsed: recorded };
}

export interface CollectorLedgerStartInput {
  scheduled_at: Date;
  start_page: number;
  config_version: number;
  deadline: Date;
  reserved: number;
  /** 续查时显式沿用原 batch_id，禁止按当前分钟重算。 */
  batch_id?: string;
  /** 本次尝试实际开始时间（与任务计划时间区分）。 */
  attempt_started_at?: Date;
  /** 与 collector_attempt 同一事务写入，settled=false。 */
  quota?: CollectorQuotaHandleInput;
  /** 释放本次误预留的窗口计数。只用于尚未发出的新句柄。 */
  releaseReservation?: (units: number) => Promise<void>;
  /** 与 collector_attempt / quota handle 同一事务预留窗口计数。校验通过后、插入尝试前调用。 */
  reserveInTx?: (txQuery: PostgresQueryFn) => Promise<void>;
  /** 已有事务内 SET LOCAL 的剩余毫秒。 */
  statement_timeout_ms?: number;
  /** 游标不兼容时，与新任务同一事务删除的暂存批次。已结算用量不退。 */
  replace_batch_id?: string;
  /** 同一工作者改派：只替换这个仍在飞的 attempt，其它 attempt 在 deadline 前仍算 in-flight。 */
  supersede_attempt_id?: string;
  supersede_as?: "unknown" | "not_executed";
  /** 事务内复查期望路由 epoch / 配置版本 / 节点与 key_ref 资格。 */
  expected_route_epoch?: number | null;
  expected_config_version?: number | null;
  expected_trial_id?: string | null;
  expected_key_fingerprint?: string | null;
  recheck_eligibility?: boolean;
}

/**
 * A 端采集任务/尝试/分页账本（collector_task / collector_attempt / collector_page）。
 * 所有写入在单条 SQL 或短事务内完成，避免外部 I/O 期间持有事务。
 */
export class CollectorLedger {
  constructor(
    private readonly query: PostgresQueryFn,
    private readonly schema: string,
  ) {}

  private table(name: string): string {
    return qualifiedTable(this.schema, name);
  }

  queryHash(request: CollectorRequest): string {
    return createHash("sha256").update(emptyQueryFromRequest(request)).digest("hex");
  }

  batchIdFor(request: CollectorRequest, scheduledAt: Date): string {
    const minute = new Date(Math.floor(scheduledAt.getTime() / 60_000) * 60_000).toISOString();
    return deterministicUuid(`${request.job}|${request.provider}|${this.queryHash(request)}|${minute}`);
  }

  async findActiveBatch(
    job: string,
    provider: string,
    queryHash: string,
    now: Date,
    query: PostgresQueryFn = this.query,
  ): Promise<{ batch_id: string; max_page_no: number; scheduled_at: Date | null; mapping_version: string | null; pages: Array<{ page_no: number; request_id: string; next_cursor: string | null; verified_rows: unknown; digest: string; expires_at: Date; cursor_scope: string | null; node: string | null; key_ref: string | null; mapping_version: string | null }> } | null> {
    const result = await query(
      `SELECT p.batch_id, MAX(p.page_no)::int AS max_page_no, MIN(t.scheduled_at) AS scheduled_at
       FROM ${this.table("collector_page")} p
       JOIN ${this.table("collector_task")} t
         ON t.batch_id = p.batch_id AND t.job = $3 AND t.provider = $4
        AND t.state IN ('dispatched', 'deferred')
       WHERE p.query_hash = $1 AND p.expires_at > $2
         AND NOT EXISTS (
           SELECT 1 FROM ${this.table("collector_task")} t2
           WHERE t2.batch_id = p.batch_id AND t2.state IN ('collected', 'applied')
         )
       GROUP BY p.batch_id
       HAVING MIN(p.page_no) = 1 AND COUNT(DISTINCT p.page_no) = MAX(p.page_no)::bigint
       ORDER BY MAX(p.page_no) DESC, p.batch_id ASC
       LIMIT 1`,
      [queryHash, now, job, provider],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    const batchId = String(row.batch_id);
    const pages = await this.getPages(batchId, query);
    if (pages.length === 0) return null;
    const contiguous = pages.every((page, index) => page.page_no === index + 1);
    if (!contiguous) return null;
    if (pages.some((page) => page.expires_at.getTime() <= now.getTime())) return null;
    const firstMapping = pages[0]!.mapping_version;
    const mappingVersion = typeof firstMapping === "string"
      && firstMapping.length > 0
      && pages.every((page) => page.mapping_version === firstMapping)
      ? firstMapping
      : null;
    const scheduledAtRaw = row.scheduled_at;
    const scheduledAt = scheduledAtRaw === null || scheduledAtRaw === undefined
      ? null
      : new Date(String(scheduledAtRaw));
    return {
      batch_id: batchId,
      max_page_no: Number(row.max_page_no),
      scheduled_at: scheduledAt !== null && Number.isFinite(scheduledAt.getTime()) ? scheduledAt : null,
      mapping_version: mappingVersion,
      pages,
    };
  }

  /** T2: Isolate an abandoned deferred batch without affecting active dispatched/collected/applied tasks. */
  async expireBatchForRestart(batchId: string, now?: Date, statementTimeoutMs?: number): Promise<number> {
    return this.inTransaction(async (q) => {
      const tasksRes = await q(
        `SELECT request_id, state
         FROM ${this.table("collector_task")}
         WHERE batch_id = $1
         ORDER BY request_id ASC
         FOR UPDATE`,
        [batchId],
      );
      if (tasksRes.rows.length === 0) return 0;
      const hasProtected = tasksRes.rows.some((r) => {
        const state = String(r.state);
        return state === "dispatched" || state === "collected" || state === "applied";
      });
      if (hasProtected) return 0;
      const updated = await q(
        `UPDATE ${this.table("collector_task")}
         SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2::timestamptz)
         WHERE batch_id = $1 AND state = 'deferred'`,
        [batchId, now ?? null],
      );
      await q(`DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1`, [batchId]);
      return updated.rowCount ?? 0;
    }, statementTimeoutMs);
  }

  private async inTransaction<T>(fn: (query: PostgresQueryFn) => Promise<T>, statementTimeoutMs?: number): Promise<T> {
    if (this.query.withSession === undefined) return fn(this.query);
    return this.query.withSession(async (sessionQuery) => {
      await sessionQuery("BEGIN");
      try {
        await this.setLocalTimeouts(sessionQuery, statementTimeoutMs);
        const result = await fn(sessionQuery);
        await sessionQuery("COMMIT");
        return result;
      } catch (error) {
        await sessionQuery("ROLLBACK").catch(() => undefined);
        throw error;
      }
    });
  }

  /** 只在已有事务里设置。没有事务的查询路径不得调用。 */
  private async setLocalTimeouts(query: PostgresQueryFn, statementTimeoutMs?: number): Promise<void> {
    if (statementTimeoutMs === undefined || !Number.isFinite(statementTimeoutMs)) return;
    const ms = Math.max(1, Math.min(120_000, Math.floor(statementTimeoutMs)));
    const value = `${ms}ms`;
    await query("SELECT set_config('lock_timeout', $1, true)", [value]);
    await query("SELECT set_config('statement_timeout', $1, true)", [value]);
  }

  async recordStart(request: CollectorRequest, input: CollectorLedgerStartInput): Promise<CollectorTaskHandle> {
    if (this.query.withSession !== undefined) {
      return this.query.withSession(async (sessionQuery) => {
        await sessionQuery("BEGIN");
        try {
          await this.setLocalTimeouts(sessionQuery, input.statement_timeout_ms);
          const handle = await this.recordStartIn(sessionQuery, request, input);
          if (handle.reselect_required === true) {
            await sessionQuery("ROLLBACK").catch(() => undefined);
            return handle;
          }
          if (handle.expired === true) {
            await sessionQuery("COMMIT");
            throw new Error("COLLECTOR_TASK_EXPIRED");
          }
          await sessionQuery("COMMIT");
          return handle;
        } catch (error) {
          await sessionQuery("ROLLBACK").catch(() => undefined);
          throw error;
        }
      });
    }
    const handle = await this.recordStartIn(this.query, request, input);
    if (handle.expired === true && handle.reselect_required !== true) {
      throw new Error("COLLECTOR_TASK_EXPIRED");
    }
    return handle;
  }

  /** 调用方事务。claim 与 recordStart 必须走这一条，锁才不会在两笔提交之间放开。 */
  async runClaimed<T>(statementTimeoutMs: number | undefined, fn: (query: PostgresQueryFn) => Promise<T>): Promise<T> {
    return this.inTransaction(fn, statementTimeoutMs);
  }

  private dbNowOr(row: Record<string, unknown> | undefined, fallback: Date): Date {
    const raw = row?.db_now;
    if (raw === undefined || raw === null) return fallback;
    const parsed = raw instanceof Date ? raw : new Date(String(raw));
    return Number.isFinite(parsed.getTime()) ? parsed : fallback;
  }

  private async currentClockTimestamp(q: PostgresQueryFn, fallback: Date): Promise<Date> {
    const res = await q("SELECT clock_timestamp() AS db_now");
    return this.dbNowOr(res.rows[0], fallback);
  }

  private async recheckEligibilityInTx(
    q: PostgresQueryFn,
    request: CollectorRequest,
    input: CollectorLedgerStartInput,
    now: Date,
  ): Promise<string | null> {
    const needCheck = input.recheck_eligibility === true
      || input.expected_route_epoch !== undefined && input.expected_route_epoch !== null
      || input.expected_config_version !== undefined && input.expected_config_version !== null;
    if (!needCheck) return null;
    const table = this.table.bind(this);

    if (input.expected_config_version !== undefined && input.expected_config_version !== null) {
      const cfgRes = await q(`SELECT version FROM ${table("ops_config")} ORDER BY version DESC LIMIT 1`);
      const cfgRow = cfgRes.rows[0];
      if (cfgRow !== undefined) {
        if (Number(cfgRow.version) !== input.expected_config_version) return "config_version_changed";
      } else if (input.expected_config_version > 0) {
        return "config_version_changed";
      }
    }

    if (input.expected_route_epoch !== undefined && input.expected_route_epoch !== null) {
      const routeRes = await q(`SELECT epoch FROM ${table("ops_route")} ORDER BY epoch DESC LIMIT 1 FOR SHARE`);
      const routeRow = routeRes.rows[0];
      if (routeRow !== undefined && Number(routeRow.epoch) !== input.expected_route_epoch) {
        return "route_epoch_changed";
      }
    }

    const sourceScope = `source:${request.provider}`;
    const keyScope = request.key_ref !== null ? `key:${request.key_ref}` : "__none__";
    const healthRes = await q(
      `SELECT node, scope, state, blocked_until, manual_state, manual_blocked_until, trial_id, clock_timestamp() AS db_now
       FROM ${table("ops_health")}
       WHERE node = $1 AND scope IN ('node', $2, $3, $4)
       FOR SHARE`,
      [request.node, sourceScope, request.provider, keyScope],
    );
    for (const row of healthRes.rows) {
      const scope = String(row.scope ?? "node");
      const state = String(row.state ?? "unknown");
      const dbNowMs = Math.max(now.getTime(), this.dbNowOr(row, now).getTime());
      const blockedUntilMs = row.blocked_until === null || row.blocked_until === undefined
        ? null
        : new Date(String(row.blocked_until)).getTime();
      const manualState = row.manual_state === null || row.manual_state === undefined ? null : String(row.manual_state);
      const manualBlockedMs = row.manual_blocked_until === null || row.manual_blocked_until === undefined
        ? null
        : new Date(String(row.manual_blocked_until)).getTime();
      if (manualState === "disabled" && (manualBlockedMs === null || dbNowMs < manualBlockedMs)) {
        return `${scope}_manual_disabled`;
      }
      if (state === "disabled" && (blockedUntilMs === null || dbNowMs < blockedUntilMs)) {
        return `${scope}_disabled`;
      }
      if (state === "config_mismatch") {
        return `${scope}_config_mismatch`;
      }
      if (state === "cooldown" && (blockedUntilMs === null || dbNowMs < blockedUntilMs)) {
        return `${scope}_cooldown`;
      }
      if (blockedUntilMs !== null && dbNowMs < blockedUntilMs) {
        return `${scope}_blocked`;
      }
      if (state === "isolated") {
        const trialId = row.trial_id === null || row.trial_id === undefined ? null : String(row.trial_id);
        const allowTrial = scope === "node"
          && input.expected_trial_id !== undefined
          && input.expected_trial_id !== null
          && trialId === input.expected_trial_id;
        if (!allowTrial) return `${scope}_isolated`;
      }
    }

    if (request.key_ref !== null) {
      const bindingRes = await q(
        `SELECT active, expected_fingerprint
         FROM ${table("ops_key_binding")}
         WHERE key_ref = $1
         ORDER BY active DESC, revision DESC
         LIMIT 1
         FOR SHARE`,
        [request.key_ref],
      );
      const binding = bindingRes.rows[0];
      if (binding !== undefined) {
        const active = binding.active === true || String(binding.active) === "true" || String(binding.active) === "t";
        if (!active) return "key_binding_disabled";
        const expectedFp = binding.expected_fingerprint === null || binding.expected_fingerprint === undefined
          ? null
          : String(binding.expected_fingerprint);
        if (
          input.expected_key_fingerprint !== undefined
          && input.expected_key_fingerprint !== null
          && expectedFp !== null
          && expectedFp !== input.expected_key_fingerprint
        ) {
          return "key_fingerprint_mismatch";
        }
      }
    }
    return null;
  }

  async recordStartIn(q: PostgresQueryFn, request: CollectorRequest, input: CollectorLedgerStartInput): Promise<CollectorTaskHandle> {
    const queryHash = this.queryHash(request);
    const defaultBatchId = this.batchIdFor(request, input.scheduled_at);
    let batchId = input.batch_id ?? defaultBatchId;
    const table = this.table.bind(this);
    const now = input.attempt_started_at ?? new Date();
    const reselectReason = await this.recheckEligibilityInTx(q, request, input, now);
    if (reselectReason !== null) {
      return {
        request_id: request.request_id,
        batch_id: batchId,
        start_page: input.start_page,
        ordinal: 0,
        attempt_id: request.attempt_id,
        reselect_required: true,
        reselect_reason: reselectReason,
      };
    }
      if (input.replace_batch_id !== undefined) {
        await q(
          `SELECT request_id FROM ${table("collector_task")} WHERE batch_id = $1 ORDER BY request_id ASC FOR UPDATE`,
          [input.replace_batch_id],
        );
        await q(
          `UPDATE ${table("collector_task")}
           SET state = 'expired', active_attempt = NULL, updated_at = $2
           WHERE batch_id = $1 AND state = 'deferred'`,
          [input.replace_batch_id, now],
        );
        await q(`DELETE FROM ${table("collector_page")} WHERE batch_id = $1`, [input.replace_batch_id]);
        if (request.cursor === null && input.start_page === 1 && batchId === input.replace_batch_id) {
          batchId = newUuid();
        }
      }
      if (
        input.replace_batch_id === undefined
        && request.cursor === null
        && input.start_page === 1
        && (input.batch_id === undefined || input.batch_id === defaultBatchId)
      ) {
        const latestTask = await q(
          `SELECT batch_id
           FROM ${table("collector_task")}
           WHERE job = $1 AND provider = $2 AND query_hash = $3 AND scheduled_at = $4 AND start_page = $5
           ORDER BY created_at DESC, request_id DESC
           LIMIT 1`,
          [request.job, request.provider, queryHash, input.scheduled_at, input.start_page],
        );
        if (latestTask.rows[0]?.batch_id) {
          batchId = String(latestTask.rows[0].batch_id);
        }
      }
      await q(
        `SELECT request_id FROM ${table("collector_task")} WHERE batch_id = $1 FOR UPDATE`,
        [batchId],
      );
      const existing = await q(
        `SELECT request_id, batch_id, start_page, state, active_attempt, deadline, result_payload, clock_timestamp() AS db_now
         FROM ${table("collector_task")}
         WHERE job = $1 AND provider = $2 AND query_hash = $3 AND scheduled_at = $4 AND batch_id = $5 AND start_page = $6
         FOR UPDATE`,
        [request.job, request.provider, queryHash, input.scheduled_at, batchId, input.start_page],
      );
      let task = existing.rows[0];
      let insertedNew = false;
      const insertFreshTask = async (targetBatchId: string): Promise<void> => {
        const inserted = await q(
          `INSERT INTO ${table("collector_task")}
             (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'dispatched')
           ON CONFLICT (job, provider, query_hash, scheduled_at, batch_id, start_page) DO NOTHING
           RETURNING request_id, batch_id, start_page, state, active_attempt, deadline, result_payload, clock_timestamp() AS db_now`,
          [
            request.request_id, request.job, request.provider, queryHash, input.scheduled_at,
            targetBatchId, input.start_page, input.config_version, input.deadline, request.attempt_id,
          ],
        );
        task = inserted.rows[0];
        insertedNew = task !== undefined;
        if (task === undefined) {
          const selected = await q(
            `SELECT request_id, batch_id, start_page, state, active_attempt, deadline, result_payload, clock_timestamp() AS db_now FROM ${table("collector_task")}
             WHERE job = $1 AND provider = $2 AND query_hash = $3 AND scheduled_at = $4 AND batch_id = $5 AND start_page = $6
             FOR UPDATE`,
            [request.job, request.provider, queryHash, input.scheduled_at, targetBatchId, input.start_page],
          );
          task = selected.rows[0];
          if (task === undefined) throw new Error("collector task lock failed");
        }
      };
      if (task === undefined) {
        await insertFreshTask(batchId);
      } else {
        const preState = String(task.state);
        if (preState === "applied" || preState === "collected") {
          const preDbNow = this.dbNowOr(task, now);
          const preEffectiveNowMs = Math.max(now.getTime(), preDbNow.getTime());
          const preDeadlineMs = new Date(String(task.deadline)).getTime();
          const resQuery = await q(
            `SELECT result_id, attempt_id, state, payload, observed_at, collected_at, expires_at, clock_timestamp() AS db_now
             FROM ${table("collector_result")}
             WHERE request_id = $1 AND state IN ('applied', 'collected')
             ORDER BY CASE WHEN state = 'applied' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 1`,
            [String(task.request_id)],
          );
          const resRow = resQuery.rows[0];
          const resultState = resRow?.state ? String(resRow.state) : preState;
          const resDbNow = this.dbNowOr(resRow, preDbNow);
          const checkNowMs = Math.max(preEffectiveNowMs, resDbNow.getTime());
          const expiresAtMs = resRow?.expires_at ? new Date(String(resRow.expires_at)).getTime() : 0;
          const isCollectedExpired = preState === "collected"
            && resultState !== "applied"
            && (resRow === undefined || checkNowMs >= preDeadlineMs || checkNowMs >= expiresAtMs);
          const isAppliedCacheExpired = resultState === "applied"
            && (resRow === undefined || checkNowMs >= expiresAtMs);

          if (isCollectedExpired) {
            if (resRow !== undefined) {
              await q(
                `UPDATE ${table("collector_result")} SET state = 'expired', updated_at = clock_timestamp()
                 WHERE result_id = $1 AND state = 'collected'`,
                [resRow.result_id],
              );
            }
            await q(
              `UPDATE ${table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = clock_timestamp()
               WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
              [String(task.request_id)],
            );
          }

          if (
            (isAppliedCacheExpired || (isCollectedExpired && resRow !== undefined && checkNowMs >= expiresAtMs))
            && input.deadline.getTime() > checkNowMs
            && request.cursor === null
            && input.start_page === 1
          ) {
            // R5-05：缓存结果已超期失效且本次有新有效期限时，开辟新 batch_id 重新派发，不重开旧批次。
            batchId = newUuid();
            await insertFreshTask(batchId);
          } else if (isCollectedExpired || isAppliedCacheExpired) {
            const released = await this.releaseUnusedQuota(q, input, now);
            return {
              request_id: String(task.request_id),
              batch_id: String(task.batch_id),
              start_page: Number(task.start_page),
              ordinal: 1,
              attempt_id: request.attempt_id,
              expired: true,
              quota_settled: released,
            };
          } else {
            const released = await this.releaseUnusedQuota(q, input, now);
            const winningAttemptId = resRow?.attempt_id
              ? String(resRow.attempt_id)
              : String(task.active_attempt ?? request.attempt_id);
            const observedAtRaw = resRow?.observed_at ?? resRow?.collected_at ?? null;
            const observedAt = observedAtRaw === null || observedAtRaw === undefined
              ? null
              : new Date(String(observedAtRaw));
            return {
              request_id: String(task.request_id),
              batch_id: String(task.batch_id),
              start_page: Number(task.start_page),
              ordinal: 1,
              attempt_id: winningAttemptId,
              applied: resultState === "applied",
              collected: resultState === "collected",
              cached: true,
              result_state: resultState === "applied" ? "applied" : "collected",
              observed_at: observedAt !== null && Number.isFinite(observedAt.getTime()) ? observedAt : null,
              result_payload: resRow?.payload ?? task.result_payload ?? null,
              quota_settled: released,
            };
          }
        }
      }
      const effectiveRequestId = String(task!.request_id);
      const batch = String(task!.batch_id);
      const startPage = Number(task!.start_page);
      const taskState = String(task!.state);
      const taskDbNow = this.dbNowOr(task, now);
      const effectiveNowMs = Math.max(now.getTime(), taskDbNow.getTime());
      const deadlineMs = new Date(String(task!.deadline)).getTime();
      if (!insertedNew && (taskState === "expired" || (taskState !== "deferred" && effectiveNowMs >= deadlineMs))) {
        const released = await this.releaseUnusedQuota(q, input, now);
        if (taskState !== "expired") {
          await q(
            `UPDATE ${table("collector_task")}
             SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2)
             WHERE request_id = $1 AND state IN ('queued','dispatched','failed')`,
            [effectiveRequestId, now],
          );
        }
        return {
          request_id: effectiveRequestId,
          batch_id: batch,
          start_page: startPage,
          ordinal: 1,
          attempt_id: request.attempt_id,
          expired: true,
          quota_settled: released,
        };
      }
      const siblings = await q(
        `SELECT request_id, active_attempt, state, deadline FROM ${table("collector_task")}
         WHERE batch_id = $1 FOR UPDATE`,
        [batchId],
      );
      for (const sibling of siblings.rows) {
        if (String(sibling.request_id) === effectiveRequestId) continue;
        const active = sibling.active_attempt === null || sibling.active_attempt === undefined ? null : String(sibling.active_attempt);
        const siblingDeadlineMs = new Date(String(sibling.deadline)).getTime();
        if (
          active !== null
          && active !== request.attempt_id
          && active !== input.supersede_attempt_id
          && String(sibling.state) === "dispatched"
          && siblingDeadlineMs > now.getTime()
        ) {
          throw new Error("COLLECTOR_TASK_IN_FLIGHT");
        }
      }
      const sameAttempt = await q(
        `SELECT ordinal FROM ${table("collector_attempt")} WHERE attempt_id = $1`,
        [request.attempt_id],
      );
      if (sameAttempt.rows[0] !== undefined) {
        const released = await this.releaseDuplicateQuota(q, input, request.attempt_id, now);
        return {
          request_id: effectiveRequestId,
          batch_id: batch,
          start_page: startPage,
          ordinal: Number(sameAttempt.rows[0].ordinal),
          attempt_id: request.attempt_id,
          quota_settled: released,
        };
      }
      const activeAttempt = task!.active_attempt === null || task!.active_attempt === undefined ? null : String(task!.active_attempt);
      if (
        activeAttempt !== null
        && activeAttempt !== request.attempt_id
        && taskState === "dispatched"
        && deadlineMs > now.getTime()
        && input.supersede_attempt_id !== activeAttempt
      ) {
        throw new Error("COLLECTOR_TASK_IN_FLIGHT");
      }
      if (activeAttempt !== null && activeAttempt !== request.attempt_id) {
        const mark = input.supersede_as === "not_executed" ? "not_executed" : "unknown";
        await q(
          `UPDATE ${table("collector_attempt")}
           SET result_class = COALESCE(result_class, $2),
               finished_at = COALESCE(finished_at, $3),
               reconciled_at = COALESCE(reconciled_at, $3)
           WHERE attempt_id = $1`,
          [activeAttempt, mark, now],
        );
        if (mark === "unknown") {
          await q(
            `UPDATE ${table("collector_quota_handle")}
             SET settled = true, settlement_state = 'held', settled_at = COALESCE(settled_at, $2)
             WHERE attempt_id = $1 AND settled = false`,
            [activeAttempt, now],
          );
        }
      }
      const attempts = await q(
        `SELECT ordinal FROM ${table("collector_attempt")} WHERE request_id = $1 ORDER BY ordinal DESC LIMIT 1`,
        [effectiveRequestId],
      );
      const previousOrdinal = attempts.rows[0] === undefined ? 0 : Number(attempts.rows[0].ordinal);
      if (previousOrdinal >= 2) {
        throw new Error("COLLECTOR_ATTEMPT_LIMIT: logical task already dispatched twice");
      }
      const ordinal = previousOrdinal + 1;
      if (input.reserveInTx !== undefined) await input.reserveInTx(q);
      await q(
        `INSERT INTO ${table("collector_attempt")}
           (request_id, ordinal, attempt_id, node, key_ref, quota_window, reserved, known_used, result_class, started_at, current_page_no, page_in_flight)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, NULL, NULL, $8, $9, false)`,
        [
          effectiveRequestId, ordinal, request.attempt_id, request.node, request.key_ref,
          JSON.stringify({ source: request.provider, key_ref: request.key_ref, budget_ms: request.budget_ms, max_calls: request.max_calls }),
          input.quota?.reserved ?? input.reserved, now, input.start_page,
        ],
      );
      await this.insertOpenQuotaHandle(q, input, request.attempt_id);
      if (!insertedNew) {
        await q(
          `UPDATE ${table("collector_task")}
           SET active_attempt = $2,
               state = 'dispatched',
               config_version = $3,
               deadline = CASE WHEN state = 'deferred' THEN $4 ELSE deadline END,
               updated_at = now()
           WHERE request_id = $1 AND state NOT IN ('applied', 'collected', 'expired')`,
          [effectiveRequestId, request.attempt_id, input.config_version, input.deadline],
        );
      }
      return {
        request_id: effectiveRequestId,
        batch_id: batch,
        start_page: startPage,
        ordinal,
        attempt_id: request.attempt_id,
      };
  }

  private async insertOpenQuotaHandle(q: PostgresQueryFn, input: CollectorLedgerStartInput, attemptId: string): Promise<void> {
    const quota = input.quota;
    if (quota === undefined) return;
    const persistableBuckets = stripBucketLimits((quota.buckets ?? []) as readonly ProviderUsageBucket[]);
    await q(
      `INSERT INTO ${this.table("collector_quota_handle")}
         (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled, settlement_state, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, NULL, false, NULL, now())
       ON CONFLICT (handle_id) DO NOTHING`,
      [quota.handle_id, attemptId, quota.source_id, quota.key_ref, quota.job, JSON.stringify(persistableBuckets), quota.reserved],
    );
  }

  /** 只释放尚未发出的误预留。已有页用量或已结算的句柄不动。 */
  private async releaseUnusedQuota(q: PostgresQueryFn, input: CollectorLedgerStartInput, now: Date): Promise<boolean> {
    const quota = input.quota;
    if (quota === undefined) return false;
    const existing = await q(
      `SELECT settled, known_used FROM ${this.table("collector_quota_handle")} WHERE handle_id = $1 FOR UPDATE`,
      [quota.handle_id],
    );
    const row = existing.rows[0];
    if (row !== undefined) {
      const settled = row.settled === true || String(row.settled) === "true" || String(row.settled) === "t";
      const known = row.known_used === null || row.known_used === undefined ? 0 : Number(row.known_used);
      if (settled || known > 0) return settled;
    }
    await input.releaseReservation?.(quota.reserved);
    await q(
      `INSERT INTO ${this.table("collector_quota_handle")}
         (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled, settlement_state, created_at, settled_at)
       VALUES ($1, NULL, $2, $3, $4, $5::jsonb, $6, 0, true, 'released', now(), $7)
       ON CONFLICT (handle_id) DO NOTHING`,
      [quota.handle_id, quota.source_id, quota.key_ref, quota.job, JSON.stringify(quota.buckets ?? []), quota.reserved, now],
    );
    await q(
      `UPDATE ${this.table("collector_quota_handle")}
       SET settled = true, settlement_state = 'released', known_used = 0, settled_at = COALESCE(settled_at, $2)
       WHERE handle_id = $1 AND settled = false AND COALESCE(known_used, 0) = 0`,
      [quota.handle_id, now],
    );
    return true;
  }

  /** @returns 本次传入的新句柄是否已全额释放。原句柄仍打开时返回 false。 */
  private async releaseDuplicateQuota(q: PostgresQueryFn, input: CollectorLedgerStartInput, attemptId: string, now: Date): Promise<boolean> {
    const quota = input.quota;
    if (quota === undefined) return false;
    const existing = await q(
      `SELECT handle_id FROM ${this.table("collector_quota_handle")} WHERE attempt_id = $1 LIMIT 1`,
      [attemptId],
    );
    const bound = existing.rows[0] === undefined ? null : String(existing.rows[0].handle_id);
    if (bound === null) {
      await this.insertOpenQuotaHandle(q, input, attemptId);
      return false;
    }
    if (bound === quota.handle_id) return false;
    await input.releaseReservation?.(quota.reserved);
    await q(
      `INSERT INTO ${this.table("collector_quota_handle")}
         (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled, settlement_state, created_at, settled_at)
       VALUES ($1, NULL, $2, $3, $4, $5::jsonb, $6, 0, true, 'released', now(), $7)
       ON CONFLICT (handle_id) DO NOTHING`,
      [quota.handle_id, quota.source_id, quota.key_ref, quota.job, JSON.stringify(quota.buckets ?? []), quota.reserved, now],
    );
    return true;
  }

  async getPages(batchId: string, query: PostgresQueryFn = this.query): Promise<Array<{ page_no: number; request_id: string; next_cursor: string | null; verified_rows: unknown; digest: string; expires_at: Date; cursor_scope: string | null; node: string | null; key_ref: string | null; mapping_version: string | null }>> {
    const result = await query(
      `SELECT page_no, request_id, next_cursor, verified_rows, digest, expires_at, cursor_scope, node, key_ref, mapping_version
       FROM ${this.table("collector_page")} WHERE batch_id = $1 ORDER BY page_no ASC`,
      [batchId],
    );
    return result.rows.map((row) => ({
      page_no: Number(row.page_no),
      request_id: String(row.request_id),
      next_cursor: row.next_cursor === null ? null : String(row.next_cursor),
      verified_rows: row.verified_rows,
      digest: String(row.digest),
      expires_at: new Date(String(row.expires_at)),
      cursor_scope: row.cursor_scope === null ? null : String(row.cursor_scope),
      node: row.node === null || row.node === undefined ? null : String(row.node),
      key_ref: row.key_ref === null || row.key_ref === undefined ? null : String(row.key_ref),
      mapping_version: row.mapping_version === null || row.mapping_version === undefined ? null : String(row.mapping_version),
    }));
  }

  async markPageInFlight(input: {
    requestId: string;
    attemptId: string;
    pageNo: number;
    now: Date;
    statementTimeoutMs?: number;
  }): Promise<void> {
    await this.inTransaction(async (q) => {
      const taskRes = await q(
        `SELECT request_id, active_attempt, deadline
         FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR UPDATE`,
        [input.requestId],
      );
      const task = taskRes.rows[0];
      if (task === undefined) throw new Error("COLLECTOR_ATTEMPT_STALE");
      const activeAttempt = task!.active_attempt === null || task!.active_attempt === undefined ? null : String(task!.active_attempt);
      if (activeAttempt !== input.attemptId || new Date(String(task.deadline)).getTime() <= input.now.getTime()) {
        throw new Error("COLLECTOR_ATTEMPT_STALE");
      }
      const updated = await q(
        `UPDATE ${this.table("collector_attempt")}
         SET current_page_no = $3,
             page_in_flight = true,
             page_sent_at = $4
         WHERE attempt_id = $1 AND request_id = $2 AND finished_at IS NULL`,
        [input.attemptId, input.requestId, input.pageNo, input.now],
      );
      if ((updated.rowCount ?? 0) === 0) throw new Error("COLLECTOR_ATTEMPT_STALE");
    }, input.statementTimeoutMs);
  }

  async recordPage(input: {
    batch_id: string;
    page_no: number;
    request: CollectorRequest;
    next_cursor: string;
    verified_rows: unknown;
    expires_at: Date;
    digest: string;
    calls?: number | null;
    handle_id?: string | null;
    mapping_version?: string | null;
    now?: Date;
    statement_timeout_ms?: number;
  }): Promise<void> {
    const queryHash = this.queryHash(input.request);
    const now = input.now ?? new Date();
    await this.inTransaction(async (q) => {
      const task = await q(
        `SELECT request_id, batch_id, active_attempt, deadline, state, start_page FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR UPDATE`,
        [input.request.request_id],
      );
      const row = task.rows[0];
      if (row === undefined) throw new Error("COLLECTOR_ATTEMPT_STALE");
      const dbNow = await this.currentClockTimestamp(q, now);
      const effectiveNow = new Date(Math.max(now.getTime(), dbNow.getTime()));
      const currentAttempt = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
      if (currentAttempt !== input.request.attempt_id || String(row.batch_id) !== input.batch_id || new Date(String(row.deadline)).getTime() <= effectiveNow.getTime()) {
        const existing = await q(
          `SELECT digest FROM ${this.table("collector_page")} WHERE batch_id = $1 AND page_no = $2 AND request_id = $3`,
          [input.batch_id, input.page_no, input.request.request_id],
        );
        if (existing.rows[0] !== undefined && String(existing.rows[0].digest) === input.digest) return;
        if (existing.rows[0] !== undefined && String(existing.rows[0].digest) !== input.digest) {
          await q(
            `UPDATE ${this.table("collector_attempt")}
             SET result_class = 'COLLECTOR_PAGE_DIGEST_CONFLICT', finished_at = COALESCE(finished_at, $2)
             WHERE attempt_id = $1`,
            [input.request.attempt_id, now],
          );
          throw new Error("COLLECTOR_PAGE_DIGEST_CONFLICT");
        }
        throw new Error("COLLECTOR_ATTEMPT_STALE");
      }
      if (input.page_no < Number(row.start_page)) throw new Error("COLLECTOR_PAGE_OUT_OF_ORDER");
      if (input.page_no > 1) {
        const previous = await q(
          `SELECT page_no, next_cursor FROM ${this.table("collector_page")} WHERE batch_id = $1 AND page_no = $2`,
          [input.batch_id, input.page_no - 1],
        );
        if (previous.rows[0] === undefined) throw new Error("COLLECTOR_PAGE_OUT_OF_ORDER");
      }
      const existing = await q(
        `SELECT digest FROM ${this.table("collector_page")} WHERE batch_id = $1 AND page_no = $2`,
        [input.batch_id, input.page_no],
      );
      if (existing.rows[0] !== undefined) {
        if (String(existing.rows[0].digest) === input.digest) return;
        await q(
          `UPDATE ${this.table("collector_attempt")}
           SET result_class = 'COLLECTOR_PAGE_DIGEST_CONFLICT', finished_at = COALESCE(finished_at, $2)
           WHERE attempt_id = $1`,
          [input.request.attempt_id, now],
        );
        throw new Error("COLLECTOR_PAGE_DIGEST_CONFLICT");
      }
      const priorExpiry = await q(
        `SELECT MIN(expires_at) AS expires_at FROM ${this.table("collector_page")} WHERE batch_id = $1`,
        [input.batch_id],
      );
      const prior = priorExpiry.rows[0]?.expires_at === undefined || priorExpiry.rows[0]?.expires_at === null
        ? null
        : new Date(String(priorExpiry.rows[0].expires_at));
      const expiresAt = prior !== null && prior.getTime() < input.expires_at.getTime() ? prior : input.expires_at;
      await q(
        `INSERT INTO ${this.table("collector_page")}
           (batch_id, page_no, request_id, query_hash, node, key_ref, cursor_scope, next_cursor, verified_rows, digest, expires_at, mapping_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)`,
        [
          input.batch_id, input.page_no, input.request.request_id, queryHash, input.request.node,
          input.request.key_ref, "node_session", input.next_cursor, JSON.stringify(input.verified_rows),
          input.digest, expiresAt, input.mapping_version ?? null,
        ],
      );
      const validCalls = input.calls !== undefined && input.calls !== null && Number.isInteger(input.calls) && input.calls >= 0
        ? input.calls
        : null;
      await q(
        `UPDATE ${this.table("collector_attempt")}
         SET page_in_flight = false,
             known_used = CASE
               WHEN $2::integer IS NULL THEN known_used
               ELSE COALESCE(known_used, 0) + $2::integer
             END
         WHERE attempt_id = $1`,
        [input.request.attempt_id, validCalls],
      );
      if (validCalls !== null && input.handle_id) {
        await q(
          `UPDATE ${this.table("collector_quota_handle")}
           SET known_used = COALESCE(known_used, 0) + $2
           WHERE handle_id = $1 AND settled = false`,
          [input.handle_id, validCalls],
        );
      }
    }, input.statement_timeout_ms);
  }

  async deletePages(batchId: string, requestId?: string, guard?: { attemptId?: string; now?: Date; statement_timeout_ms?: number }): Promise<void> {
    if (requestId === undefined) return;
    const now = guard?.now ?? new Date();
    await this.inTransaction(async (q) => {
      const task = await q(
        `SELECT request_id, batch_id, active_attempt, deadline, state FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR UPDATE`,
        [requestId],
      );
      const row = task.rows[0];
      if (row === undefined) return;
      if (String(row.batch_id) !== batchId) return;
      const active = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
      if (guard?.attemptId !== undefined && active !== guard.attemptId) return;
      if (new Date(String(row.deadline)).getTime() < now.getTime()) return;
      await q(
        `DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1 AND request_id = $2`,
        [batchId, requestId],
      );
    }, guard?.statement_timeout_ms);
  }

  async recordFinish(input: {
    handle: CollectorTaskHandle;
    calls: number | null;
    execution: "none" | "started" | "complete" | "unknown";
    ok: boolean;
    complete: boolean;
    deferred?: boolean;
    resultDigest?: string | null;
    resultPayload?: unknown;
    expiresAt?: Date;
    configVersion?: number;
    now?: Date;
    statement_timeout_ms?: number;
    /** 结束原因（协议错误码或传输原因），与 result_class 分开存储。 */
    endReason?: string | null;
    /** 上游或客户端真实超时；连接拒绝、协议错误、进程重启未知一律为 false。 */
    timedOut?: boolean;
    consumer?: string | null;
    observedAt?: Date | null;
    jobType?: string | null;
    seasonId?: string | null;
    mappingVersion?: string | null;
    matchVersion?: number | null;
    manifest?: unknown;
    normalizedDigest?: string | null;
    replayable?: boolean;
    businessLockKey?: string | null;
    producerLeaseOwner?: string | null;
    producerLeaseGeneration?: string | null;
    duePollCorrelation?: {
      pollBatchId: string;
      role: "primary" | "fallback";
      targets: readonly DuePollGroupTarget[];
      awaitingFallback: boolean;
      deadlineAt?: Date | null;
      status: "empty" | "failed" | "succeeded";
      fallbackSourceId?: string | null;
      fallbackSourcePriority?: number | null;
      nextFallbackSources?: readonly string[] | null;
    };
  }): Promise<CollectorFinishOutcome> {
    const now = input.now ?? new Date();
    const isResultExpired =
      input.resultPayload !== undefined
      && input.ok
      && input.complete
      && input.expiresAt !== undefined
      && input.expiresAt.getTime() <= now.getTime();
    const isBatchExpiredReason = input.endReason === "COLLECTOR_BATCH_EXPIRED" && !input.ok;
    const resultClass = isResultExpired || isBatchExpiredReason
      ? "failed"
      : input.ok && input.complete
        ? "collected"
        : input.execution === "none"
          ? "not_executed"
          : input.ok
            ? "partial"
            : input.execution === "unknown"
              ? "unknown"
              : "failed";
    const effectiveEndReason = isResultExpired
      ? (input.endReason ?? "COLLECTOR_BATCH_EXPIRED")
      : (input.endReason ?? null);
    return await this.inTransaction(async (q) => {
      const task = await q(
        `SELECT request_id, job, active_attempt, state, batch_id, deadline, start_page FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR UPDATE`,
        [input.handle.request_id],
      );
      await q(
        `UPDATE ${this.table("collector_attempt")}
         SET page_in_flight = false,
             known_used = CASE
               WHEN $2::integer IS NULL THEN known_used
               WHEN COALESCE(known_used, 0) > 0 AND $2::integer = 0 THEN known_used
               ELSE $2::integer
             END,
             result_class = COALESCE(result_class, $3),
             execution = COALESCE($7::text, execution),
             end_reason = COALESCE($8::text, end_reason),
             timed_out = COALESCE($9::boolean, timed_out),
             finished_at = COALESCE(finished_at, $4),
             reconciled_at = CASE WHEN $5::boolean THEN COALESCE(reconciled_at, $4) ELSE reconciled_at END
         WHERE attempt_id = $1 AND request_id = $6`,
        [
          input.handle.attempt_id,
          input.calls,
          resultClass,
          now,
          resultClass !== "unknown",
          input.handle.request_id,
          input.execution,
          effectiveEndReason,
          input.timedOut ?? false,
        ],
      );
      const row = task.rows[0];
      if (row === undefined) return "stale_attempt" as const;
      const currentState = String(row.state);
      if (currentState === "expired") return "expired" as const;
      const inRealTx = this.query.withSession !== undefined;
      const dbNow = await this.currentClockTimestamp(q, now);
      const effectiveNow = new Date(Math.max(now.getTime(), dbNow.getTime()));
      if (currentState === "applied" || currentState === "collected") {
        if (String(row.batch_id) !== input.handle.batch_id || Number(row.start_page) !== input.handle.start_page) {
          return "stale_attempt" as const;
        }
        const resLookup = await q(
          `SELECT attempt_id, state, digest, expires_at FROM ${this.table("collector_result")}
           WHERE request_id = $1 AND state IN ('applied', 'collected')
           ORDER BY CASE WHEN state = 'applied' THEN 0 ELSE 1 END, updated_at DESC
           LIMIT 1`,
          [input.handle.request_id],
        );
        const resRow = resLookup.rows[0];
        if (resRow !== undefined) {
          const winnerAttempt = String(resRow.attempt_id);
          if (winnerAttempt !== input.handle.attempt_id) {
            return "stale_attempt" as const;
          }
          const expectedDigest = input.resultDigest
            ?? (input.resultPayload !== undefined
              ? createHash("sha256").update(JSON.stringify(input.resultPayload ?? null)).digest("hex")
              : null);
          const storedDigest = resRow.digest === null || resRow.digest === undefined ? null : String(resRow.digest);
          if (expectedDigest !== null && storedDigest !== null && expectedDigest !== storedDigest) {
            return "failed" as const;
          }
          if (String(resRow.state) === "applied") {
            return "applied" as const;
          }
          const replayDeadline = row.deadline instanceof Date ? row.deadline : new Date(String(row.deadline));
          if (!Number.isFinite(replayDeadline.getTime()) || replayDeadline <= effectiveNow) return "expired" as const;
          const storedExpiresRaw = resRow.expires_at;
          if (storedExpiresRaw === null || storedExpiresRaw === undefined) {
            return "expired" as const;
          }
          const storedExpiresAt = storedExpiresRaw instanceof Date ? storedExpiresRaw : new Date(String(storedExpiresRaw));
          if (!Number.isFinite(storedExpiresAt.getTime()) || storedExpiresAt.getTime() <= effectiveNow.getTime()) {
            return "expired" as const;
          }
          return "collected" as const;
        }
        if (currentState === "collected") {
          return "failed" as const;
        }
        const anyRes = await q(
          `SELECT attempt_id, state FROM ${this.table("collector_result")}
           WHERE request_id = $1
           ORDER BY updated_at DESC
           LIMIT 1`,
          [input.handle.request_id],
        );
        const anyResRow = anyRes.rows[0];
        if (anyResRow !== undefined && String(anyResRow.attempt_id) !== input.handle.attempt_id) {
          return "stale_attempt" as const;
        }
        return "applied" as const;
      }
      const activeAttempt = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
      if (activeAttempt !== input.handle.attempt_id) return "stale_attempt" as const;
      if (String(row.batch_id) !== input.handle.batch_id) return "stale_attempt" as const;
      if (Number(row.start_page) !== input.handle.start_page) return "stale_attempt" as const;
      if (resultClass === "partial" && input.deferred !== true) return "partial" as const;
      const expireOwnedTask = async (): Promise<void> => {
        await q(
          `UPDATE ${this.table("collector_attempt")}
           SET result_class = CASE WHEN result_class = 'collected' THEN 'failed' ELSE COALESCE(result_class, 'failed') END,
               end_reason = COALESCE(end_reason, 'COLLECTOR_BATCH_EXPIRED')
           WHERE attempt_id = $1 AND request_id = $2`,
          [input.handle.attempt_id, input.handle.request_id],
        );
        await q(
          `UPDATE ${this.table("collector_task")}
           SET state = 'expired',
               active_attempt = NULL,
               updated_at = clock_timestamp()
           WHERE request_id = $1 AND active_attempt = $2 AND state NOT IN ('applied', 'collected', 'expired')`,
          [input.handle.request_id, input.handle.attempt_id],
        );
      };
      if (input.deferred === true && input.ok) {
        const pageExpiryRes = await q(
          `SELECT COUNT(*)::int AS page_count, MIN(expires_at) AS min_expires_at
           FROM ${this.table("collector_page")} WHERE batch_id = $1`,
          [row.batch_id],
        );
        const pageCount = Number(pageExpiryRes.rows[0]?.page_count ?? 0);
        const minPageRaw = pageExpiryRes.rows[0]?.min_expires_at;
        const minPageExpiresAt = minPageRaw === null || minPageRaw === undefined ? null : new Date(String(minPageRaw));
        const pageChainValid = pageCount > 0
          && minPageExpiresAt !== null
          && Number.isFinite(minPageExpiresAt.getTime())
          && minPageExpiresAt.getTime() > effectiveNow.getTime();
        if (!pageChainValid) {
          await expireOwnedTask();
          return "expired" as const;
        }
        const deferUpdate = await q(
          `UPDATE ${this.table("collector_task")}
           SET state = 'deferred',
               active_attempt = NULL,
               updated_at = clock_timestamp()
           WHERE request_id = $1 AND active_attempt = $2 AND state NOT IN ('applied', 'collected', 'expired')
           RETURNING request_id`,
          [input.handle.request_id, input.handle.attempt_id],
        );
        if (deferUpdate.rows.length === 0 && (deferUpdate.rowCount === undefined || deferUpdate.rowCount === 0)) {
          return "stale_attempt" as const;
        }
        return "deferred" as const;
      }
      const hasResultPayload = input.resultPayload !== undefined && resultClass === "collected";
      const taskDeadline = row.deadline instanceof Date ? row.deadline : new Date(String(row.deadline));
      let minPageExpiresAt: Date | null = null;
      if (hasResultPayload) {
        const pageExpiryRes = await q(
          `SELECT MIN(expires_at) AS min_expires_at FROM ${this.table("collector_page")} WHERE batch_id = $1`,
          [row.batch_id],
        );
        const minPageRaw = pageExpiryRes.rows[0]?.min_expires_at;
        if (minPageRaw !== null && minPageRaw !== undefined) {
          const parsed = minPageRaw instanceof Date ? minPageRaw : new Date(String(minPageRaw));
          if (Number.isFinite(parsed.getTime())) minPageExpiresAt = parsed;
        }
      }
      const rawResultExpiresAt = input.expiresAt ?? new Date(effectiveNow.getTime() + 10 * 60_000);
      const effectiveResultExpiresAt = hasResultPayload
        ? new Date(
            Math.min(
              rawResultExpiresAt.getTime(),
              ...(minPageExpiresAt !== null ? [minPageExpiresAt.getTime()] : []),
            ),
          )
        : rawResultExpiresAt;
      const effectiveExpiresAt = hasResultPayload
        ? new Date(
            Math.min(
              effectiveResultExpiresAt.getTime(),
              ...(Number.isFinite(taskDeadline.getTime()) ? [taskDeadline.getTime()] : []),
            ),
          )
        : taskDeadline;
      const isExpiredAtPublish =
        isResultExpired
        || isBatchExpiredReason
        || (hasResultPayload
          ? effectiveExpiresAt.getTime() <= effectiveNow.getTime()
          : (Number.isFinite(taskDeadline.getTime())
            && taskDeadline.getTime() <= effectiveNow.getTime()
            && resultClass !== "not_executed"
            && resultClass !== "unknown"));
      if (isExpiredAtPublish) {
        await expireOwnedTask();
        return "expired" as const;
      }
      const state = hasResultPayload
        ? "collected"
        : resultClass === "not_executed"
          ? "queued"
          : resultClass === "unknown"
            ? "dispatched"
            : "failed";
      if (hasResultPayload && inRealTx) {
        await q("SAVEPOINT sp_publish_result");
      }
      const publishUpdate = await q(
        `UPDATE ${this.table("collector_task")}
         SET state = $2,
             result_digest = COALESCE($3, result_digest),
             result_payload = CASE WHEN $5::boolean THEN $6::jsonb ELSE result_payload END,
             active_attempt = NULL,
             updated_at = clock_timestamp()
         WHERE request_id = $1
           AND active_attempt = $4
           AND state NOT IN ('applied', 'collected', 'expired')
           ${hasResultPayload ? "AND clock_timestamp() < $7::timestamptz" : ""}
         RETURNING request_id`,
        hasResultPayload
          ? [
              input.handle.request_id,
              state,
              input.resultDigest ?? null,
              input.handle.attempt_id,
              hasResultPayload,
              JSON.stringify(input.resultPayload),
              effectiveExpiresAt,
            ]
          : [
              input.handle.request_id,
              state,
              input.resultDigest ?? null,
              input.handle.attempt_id,
              hasResultPayload,
              hasResultPayload ? JSON.stringify(input.resultPayload) : null,
            ],
      );
      if (publishUpdate.rows.length === 0 && (publishUpdate.rowCount === undefined || publishUpdate.rowCount === 0)) {
        if (hasResultPayload && inRealTx) {
          await q("ROLLBACK TO SAVEPOINT sp_publish_result");
          await q("RELEASE SAVEPOINT sp_publish_result");
        }
        const postClock = await this.currentClockTimestamp(q, effectiveNow);
        if (hasResultPayload && effectiveExpiresAt.getTime() <= postClock.getTime()) {
          await expireOwnedTask();
          return "expired" as const;
        }
        return "stale_attempt" as const;
      }
      if (hasResultPayload) {
        const resultId = deterministicUuid(`collector_result|${input.handle.request_id}|${input.handle.attempt_id}`);
        const replayable = input.replayable ?? !isPureQueryJob(String(row.job));
        const normalizedDigest = input.normalizedDigest ?? computeNormalizedDigest(input.resultPayload ?? null);
        const manifestJson = input.manifest === undefined || input.manifest === null ? null : JSON.stringify(input.manifest);
        await q(
          `INSERT INTO ${this.table("collector_result")}
             (result_id, request_id, attempt_id, job, provider, query_hash, payload, digest, config_version, expires_at, state,
              consumer, observed_at, job_type, season_id, mapping_version, match_version, manifest, normalized_digest, replayable)
           SELECT $1, t.request_id, $2, t.job, t.provider, t.query_hash, $3::jsonb, COALESCE($4, $5), $6, $7, 'collected',
                  $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17
           FROM ${this.table("collector_task")} t WHERE t.request_id = $8
           ON CONFLICT (request_id, attempt_id) DO UPDATE SET
             payload = EXCLUDED.payload,
             digest = EXCLUDED.digest,
             expires_at = LEAST(collector_result.expires_at, EXCLUDED.expires_at),
             consumer = COALESCE(EXCLUDED.consumer, collector_result.consumer),
             observed_at = COALESCE(EXCLUDED.observed_at, collector_result.observed_at),
             job_type = COALESCE(EXCLUDED.job_type, collector_result.job_type),
             season_id = COALESCE(EXCLUDED.season_id, collector_result.season_id),
             mapping_version = COALESCE(EXCLUDED.mapping_version, collector_result.mapping_version),
             match_version = COALESCE(EXCLUDED.match_version, collector_result.match_version),
             manifest = COALESCE(EXCLUDED.manifest, collector_result.manifest),
             normalized_digest = COALESCE(EXCLUDED.normalized_digest, collector_result.normalized_digest),
             replayable = EXCLUDED.replayable,
             updated_at = clock_timestamp()
           WHERE collector_result.state = 'collected'`,
          [
            resultId,
            input.handle.attempt_id,
            JSON.stringify(input.resultPayload ?? null),
            input.resultDigest ?? null,
            createHash("sha256").update(JSON.stringify(input.resultPayload ?? null)).digest("hex"),
            input.configVersion ?? 0,
            effectiveResultExpiresAt,
            input.handle.request_id,
            input.consumer ?? null,
            input.observedAt ?? null,
            input.jobType ?? null,
            input.seasonId ?? null,
            input.mappingVersion ?? null,
            input.matchVersion ?? null,
            manifestJson,
            normalizedDigest,
            replayable,
          ],
        );
        if (input.consumer === "due_match_poll") {
          const parsedManifest = this.parseManifest(input.manifest);
          if (parsedManifest?.items !== undefined && parsedManifest.items.length > 0) {
            await this.upsertConsumptionItemsInTx(q, {
              requestId: input.handle.request_id,
              attemptId: input.handle.attempt_id,
              consumer: "due_match_poll",
              items: parsedManifest.items,
              jobType: input.jobType ?? null,
              seasonId: input.seasonId ?? null,
            });
          }
        }
        const isEmptyPayload = Array.isArray(input.resultPayload) && input.resultPayload.length === 0;
        const recoveryConsumer =
          input.consumer === "due_match_poll" || input.consumer === "fixture_sync"
            ? input.consumer
            : null;
        const derivedLockKey = input.businessLockKey
          ?? (recoveryConsumer === "due_match_poll"
            ? "sync:due_match_poll"
            : recoveryConsumer === "fixture_sync" && input.jobType
              ? `sync:${input.jobType}`
              : null);
        if (
          replayable &&
          recoveryConsumer !== null &&
          derivedLockKey !== null &&
          (!isEmptyPayload || input.duePollCorrelation !== undefined)
        ) {
          const recoveryId = deterministicUuid(
            `collector_recovery_task|${input.handle.request_id}|${input.handle.attempt_id}|${recoveryConsumer}`,
          );
          const recoveryObservedAt = input.observedAt ?? effectiveNow;
          await q(
            `INSERT INTO ${this.table("collector_recovery_task")}
               (recovery_id, source_request_id, source_attempt_id, consumer, business_lock_key,
                producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at,
                status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $10)
             ON CONFLICT (source_request_id, source_attempt_id, consumer) DO UPDATE SET
               business_lock_key = EXCLUDED.business_lock_key,
               producer_lease_owner = COALESCE(EXCLUDED.producer_lease_owner, ${this.table("collector_recovery_task")}.producer_lease_owner),
               producer_lease_generation = COALESCE(EXCLUDED.producer_lease_generation, ${this.table("collector_recovery_task")}.producer_lease_generation),
               observed_at = EXCLUDED.observed_at,
               payload_expires_at = EXCLUDED.payload_expires_at,
               updated_at = EXCLUDED.updated_at
             WHERE ${this.table("collector_recovery_task")}.status = 'pending'`,
            [
              recoveryId,
              input.handle.request_id,
              input.handle.attempt_id,
              recoveryConsumer,
              derivedLockKey,
              input.producerLeaseOwner ?? null,
              input.producerLeaseGeneration ?? null,
              recoveryObservedAt,
              effectiveResultExpiresAt,
              effectiveNow,
            ],
          );
        }
      }
      if (input.duePollCorrelation !== undefined && input.duePollCorrelation.targets.length > 0) {
        await this.upsertDuePollPairsInTx(q, {
          pollBatchId: input.duePollCorrelation.pollBatchId,
          role: input.duePollCorrelation.role,
          requestId: input.handle.request_id,
          attemptId: input.handle.attempt_id,
          targets: input.duePollCorrelation.targets,
          status: input.duePollCorrelation.status,
          awaitingFallback: input.duePollCorrelation.awaitingFallback,
          deadlineAt: input.duePollCorrelation.deadlineAt ?? taskDeadline,
          observedAt: input.observedAt ?? null,
          now: effectiveNow,
          ...(input.duePollCorrelation.fallbackSourceId === undefined ? {} : { fallbackSourceId: input.duePollCorrelation.fallbackSourceId }),
          ...(input.duePollCorrelation.fallbackSourcePriority === undefined ? {} : { fallbackSourcePriority: input.duePollCorrelation.fallbackSourcePriority }),
          ...(input.duePollCorrelation.nextFallbackSources === undefined ? {} : { nextFallbackSources: input.duePollCorrelation.nextFallbackSources }),
        });
      }
      if (hasResultPayload) {
        // Final post-write deadline verification so writes crossing effectiveExpiresAt roll back cleanly.
        const finalClock = await this.currentClockTimestamp(q, effectiveNow);
        if (finalClock.getTime() >= effectiveExpiresAt.getTime()) {
          if (inRealTx) {
            await q("ROLLBACK TO SAVEPOINT sp_publish_result");
            await q("RELEASE SAVEPOINT sp_publish_result");
          }
          await expireOwnedTask();
          return "expired" as const;
        }
        if (inRealTx) {
          await q("RELEASE SAVEPOINT sp_publish_result");
        }
      }
      return hasResultPayload
        ? ("collected" as const)
        : resultClass === "not_executed"
          ? ("not_executed" as const)
          : resultClass === "unknown"
            ? ("unknown" as const)
            : ("failed" as const);
    }, input.statement_timeout_ms);
  }

  async markResultApplied(requestId: string, attemptId: string, now: Date): Promise<boolean> {
    try {
      return await this.inTransaction(async (q) => {
        const status = await this.applyCollectedResult(q, { requestId, attemptId, now, publish: true });
        return status === "applied";
      });
    } catch (error) {
      if (error instanceof CollectorResultExpiredError) {
        await this.expireCollectedResult(requestId, attemptId, now);
        return false;
      }
      throw error;
    }
  }

  /**
   * 独立短事务 CAS 同步 collector_result 与 collector_task 为 expired。
   * 仅在锁等待超限导致外层业务事务回滚后调用。
   */
  async expireCollectedResult(requestId: string, attemptId: string, now?: Date): Promise<boolean> {
    return this.inTransaction(async (q) => {
      const taskRes = await q(
        `SELECT request_id, state FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR UPDATE`,
        [requestId],
      );
      if (taskRes.rows[0] === undefined) return false;
      const resultRes = await q(
        `SELECT result_id, state FROM ${this.table("collector_result")}
         WHERE request_id = $1 AND attempt_id = $2 FOR UPDATE`,
        [requestId, attemptId],
      );
      const resRow = resultRes.rows[0];
      if (resRow === undefined) return false;
      if (String(resRow.state) !== "collected") return false;
      const updatedRes = await q(
        `UPDATE ${this.table("collector_result")}
         SET state = 'expired', updated_at = COALESCE(clock_timestamp(), $3::timestamptz)
         WHERE result_id = $1 AND attempt_id = $2 AND state = 'collected'`,
        [resRow.result_id, attemptId, now ?? null],
      );
      if ((updatedRes.rowCount ?? 0) === 0) return false;
      await q(
        `UPDATE ${this.table("collector_task")}
         SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $3::timestamptz)
         WHERE request_id = $1
           AND state IN ('collected', 'dispatched', 'queued', 'deferred')
           AND (active_attempt IS NULL OR active_attempt = $2)`,
        [requestId, attemptId, now ?? null],
      );
      return true;
    });
  }

  private async checkExpiredAgainstClock(
    tx: PostgresQueryFn,
    inputNow: Date,
    deadline: Date,
    expiresAt: Date,
  ): Promise<{ expired: boolean; effectiveNow: Date }> {
    const dbNow = await this.currentClockTimestamp(tx, inputNow);
    const effectiveMs = Math.max(inputNow.getTime(), dbNow.getTime());
    return {
      expired: effectiveMs >= deadline.getTime() || effectiveMs >= expiresAt.getTime(),
      effectiveNow: new Date(effectiveMs),
    };
  }

  private parseSyncContext(raw: unknown): CollectorSyncContext | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.filter_mode !== "string" || typeof obj.source_purpose !== "string") return undefined;
    const rawWindow = obj.window;
    let window: CollectorSyncWindow | null = null;
    if (rawWindow !== null && rawWindow !== undefined && typeof rawWindow === "object" && !Array.isArray(rawWindow)) {
      const w = rawWindow as Record<string, unknown>;
      if (typeof w.mode === "string") {
        window = {
          mode: w.mode as CollectorSyncWindow["mode"],
          ...(w.league_id === undefined ? {} : { league_id: typeof w.league_id === "string" ? w.league_id : null }),
          ...(w.from === undefined ? {} : { from: typeof w.from === "string" ? w.from : null }),
          ...(w.to === undefined ? {} : { to: typeof w.to === "string" ? w.to : null }),
          ...(w.min_kickoff_ms === undefined ? {} : { min_kickoff_ms: typeof w.min_kickoff_ms === "number" ? w.min_kickoff_ms : null }),
          ...(w.max_kickoff_ms === undefined ? {} : { max_kickoff_ms: typeof w.max_kickoff_ms === "number" ? w.max_kickoff_ms : null }),
          ...(typeof w.is_secondary_probe === "boolean" ? { is_secondary_probe: w.is_secondary_probe } : {}),
          ...(typeof w.multi_season_probe === "boolean" ? { multi_season_probe: w.multi_season_probe } : {}),
          ...(typeof w.finished_only === "boolean" ? { finished_only: w.finished_only } : {}),
        };
      }
    }
    return {
      season_id: typeof obj.season_id === "string" ? obj.season_id : null,
      ...(Array.isArray(obj.season_ids)
        ? { season_ids: obj.season_ids.filter((id): id is string => typeof id === "string") }
        : obj.season_ids === null ? { season_ids: null } : {}),
      window,
      target_match_ids: Array.isArray(obj.target_match_ids)
        ? obj.target_match_ids.filter((id): id is string => typeof id === "string")
        : null,
      filter_mode: obj.filter_mode as CollectorSyncContext["filter_mode"],
      source_purpose: obj.source_purpose as CollectorSyncSourcePurpose,
    };
  }

  private parseManifest(raw: unknown): {
    consumer?: string;
    complete?: boolean;
    items?: ConsumptionManifestItem[];
    sync_context?: CollectorSyncContext | null;
    poll_batch_id?: string;
    role?: "primary" | "fallback";
    awaiting_fallback?: boolean;
    source_request_id?: string;
    source_attempt_id?: string;
    fallback_source_id?: string;
    fallback_source_priority?: number;
    next_fallback_sources?: string[];
  } | null {
    if (raw === null || raw === undefined) return null;
    const obj = typeof raw === "string" ? (() => {
      try { return JSON.parse(raw) as unknown; } catch { return null; }
    })() : raw;
    if (obj === null || typeof obj !== "object") return null;
    const record = obj as {
      consumer?: unknown;
      complete?: unknown;
      items?: unknown;
      sync_context?: unknown;
      poll_batch_id?: unknown;
      role?: unknown;
      awaiting_fallback?: unknown;
      source_request_id?: unknown;
      source_attempt_id?: unknown;
      fallback_source_id?: unknown;
      fallback_source_priority?: unknown;
      next_fallback_sources?: unknown;
    };
    const items = Array.isArray(record.items)
      ? record.items.filter((item): item is ConsumptionManifestItem =>
        item !== null && typeof item === "object" && typeof (item as { target_id?: unknown }).target_id === "string")
      : undefined;
    const syncContext = this.parseSyncContext(record.sync_context);
    const nextFallbackSources = Array.isArray(record.next_fallback_sources)
      ? record.next_fallback_sources.filter((item): item is string => typeof item === "string")
      : undefined;
    return {
      ...(typeof record.consumer === "string" ? { consumer: record.consumer } : {}),
      ...(typeof record.complete === "boolean" ? { complete: record.complete } : {}),
      ...(items === undefined ? {} : { items }),
      ...(syncContext === undefined ? {} : { sync_context: syncContext }),
      ...(typeof record.poll_batch_id === "string" ? { poll_batch_id: record.poll_batch_id } : {}),
      ...(record.role === "primary" || record.role === "fallback" ? { role: record.role } : {}),
      ...(typeof record.awaiting_fallback === "boolean" ? { awaiting_fallback: record.awaiting_fallback } : {}),
      ...(typeof record.source_request_id === "string" ? { source_request_id: record.source_request_id } : {}),
      ...(typeof record.source_attempt_id === "string" ? { source_attempt_id: record.source_attempt_id } : {}),
      ...(typeof record.fallback_source_id === "string" ? { fallback_source_id: record.fallback_source_id } : {}),
      ...(typeof record.fallback_source_priority === "number" && Number.isInteger(record.fallback_source_priority)
        ? { fallback_source_priority: record.fallback_source_priority }
        : {}),
      ...(nextFallbackSources === undefined ? {} : { next_fallback_sources: nextFallbackSources }),
    };
  }

  private async upsertConsumptionItemsInTx(
    tx: PostgresQueryFn,
    input: {
      requestId: string;
      attemptId: string;
      consumer: "due_match_poll" | "fixture_sync";
      items: readonly ConsumptionManifestItem[];
      jobType?: string | null;
      seasonId?: string | null;
      sourceRequestId?: string | null;
      sourceAttemptId?: string | null;
    },
  ): Promise<void> {
    for (const item of input.items) {
      await tx(
        `INSERT INTO ${this.table("collector_consumption_item")}
           (request_id, attempt_id, consumer, target_id, canonical_match_id, match_basis, status,
            job_type, season_id, source_request_id, source_attempt_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7, $8, $9, $10)
         ON CONFLICT (request_id, attempt_id, consumer, target_id) DO UPDATE SET
           canonical_match_id = COALESCE(${this.table("collector_consumption_item")}.canonical_match_id, EXCLUDED.canonical_match_id),
           match_basis = COALESCE(${this.table("collector_consumption_item")}.match_basis, EXCLUDED.match_basis),
           source_request_id = COALESCE(${this.table("collector_consumption_item")}.source_request_id, EXCLUDED.source_request_id),
           source_attempt_id = COALESCE(${this.table("collector_consumption_item")}.source_attempt_id, EXCLUDED.source_attempt_id)`,
        [
          input.requestId,
          input.attemptId,
          input.consumer,
          item.target_id,
          item.canonical_match_id,
          JSON.stringify(item.match_basis ?? {}),
          input.jobType ?? null,
          input.seasonId ?? null,
          input.sourceRequestId ?? null,
          input.sourceAttemptId ?? null,
        ],
      );
    }
  }

  private async markConsumptionItemsSkippedInTx(
    tx: PostgresQueryFn,
    input: {
      requestId: string;
      attemptId: string;
      consumer: "due_match_poll" | "fixture_sync";
      skippedItems: ReadonlyArray<{
        targetId: string;
        canonicalMatchId?: string | null;
        skipReason: string;
      }>;
      effectiveNow: Date;
    },
  ): Promise<void> {
    const sortedSkipped = [...input.skippedItems].sort((l, r) => l.targetId.localeCompare(r.targetId));
    for (const item of sortedSkipped) {
      await tx(
        `UPDATE ${this.table("collector_consumption_item")}
         SET status = 'skipped',
             skip_reason = $5,
             canonical_match_id = COALESCE($6, canonical_match_id),
             completed_at = COALESCE(completed_at, $7)
         WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3 AND target_id = $4 AND status = 'pending'`,
        [
          input.requestId,
          input.attemptId,
          input.consumer,
          item.targetId,
          item.skipReason,
          item.canonicalMatchId ?? null,
          input.effectiveNow,
        ],
      );
    }
  }

  /**
   * 首个写事务前固定消费清单并写入 collector_consumption_item('pending')；
   * 可同事务原子写入预跳过的 skippedItems 并在全部完成时终态化父结果。
   * 已完成的项保持 applied/skipped 不被重置。
   */
  async registerConsumptionManifest(input: {
    requestId: string;
    attemptId: string;
    consumer: "due_match_poll" | "fixture_sync";
    items: readonly ConsumptionManifestItem[];
    skippedItems?: ReadonlyArray<{
      targetId: string;
      canonicalMatchId?: string | null;
      skipReason: string;
      matchBasis?: Record<string, unknown>;
    }>;
    complete?: boolean;
    jobType?: string | null;
    seasonId?: string | null;
    sourceRequestId?: string | null;
    sourceAttemptId?: string | null;
    now: Date;
    statementTimeoutMs?: number;
  }): Promise<{
    status: "collected" | "applied" | "expired" | "discarded" | "rejected";
    items: ConsumptionManifestItem[];
    itemStatuses: ReadonlyMap<string, "pending" | "applied" | "skipped">;
    observedAt: Date | null;
  }> {
    try {
      return await this.inTransaction(async (q) => {
        const task = await q(
          `SELECT request_id, batch_id, state, deadline, active_attempt, clock_timestamp() AS db_now
           FROM ${this.table("collector_task")}
           WHERE request_id = $1 FOR UPDATE`,
          [input.requestId],
        );
        const row = task.rows[0];
        if (row === undefined) return { status: "rejected", items: [], itemStatuses: new Map(), observedAt: null };
        const result = await q(
          `SELECT result_id, state, expires_at, attempt_id, payload, manifest, observed_at, collected_at, consumer, job_type, season_id
           FROM ${this.table("collector_result")}
           WHERE request_id = $1 AND attempt_id = $2 FOR UPDATE`,
          [input.requestId, input.attemptId],
        );
        const resultRow = result.rows[0];
        if (resultRow === undefined) return { status: "rejected", items: [], itemStatuses: new Map(), observedAt: null };
        const observedRaw = resultRow.observed_at ?? resultRow.collected_at ?? null;
        const observedAt = observedRaw === null || observedRaw === undefined ? null : new Date(String(observedRaw));
        const validObservedAt = observedAt !== null && Number.isFinite(observedAt.getTime()) ? observedAt : null;
        const resultState = String(resultRow.state);
        if (resultState === "applied") return { status: "applied", items: [], itemStatuses: new Map(), observedAt: validObservedAt };
        if (resultState === "expired") {
          await q(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2)
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [input.requestId, input.now],
          );
          return { status: "expired", items: [], itemStatuses: new Map(), observedAt: validObservedAt };
        }
        if (resultState === "discarded") return { status: "discarded", items: [], itemStatuses: new Map(), observedAt: validObservedAt };
        if (resultState !== "collected") return { status: "rejected", items: [], itemStatuses: new Map(), observedAt: validObservedAt };
        const deadline = new Date(String(row.deadline));
        const expiresAt = new Date(String(resultRow.expires_at));
        const dbNow = this.dbNowOr(row, input.now);
        const effectiveMs = Math.max(input.now.getTime(), dbNow.getTime());
        if (effectiveMs >= deadline.getTime() || effectiveMs >= expiresAt.getTime()) {
          await q(
            `UPDATE ${this.table("collector_result")} SET state = 'expired', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
            [resultRow.result_id, new Date(effectiveMs)],
          );
          await q(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = $2
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [input.requestId, new Date(effectiveMs)],
          );
          return { status: "expired", items: [], itemStatuses: new Map(), observedAt: validObservedAt };
        }
        const activeAttempt = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
        const replaced = activeAttempt !== null && activeAttempt !== input.attemptId;
        if (replaced || String(row.state) !== "collected") {
          await q(
            `UPDATE ${this.table("collector_result")} SET state = 'discarded', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
            [resultRow.result_id, new Date(effectiveMs)],
          );
          return { status: "discarded", items: [], itemStatuses: new Map(), observedAt: validObservedAt };
        }
        const existingManifest = this.parseManifest(resultRow.manifest);
        const fixedFixtureScope = input.consumer === "fixture_sync" && existingManifest?.complete === true
          && existingManifest.source_request_id !== undefined;
        const payloadTargets = input.consumer === "fixture_sync" && existingManifest === null
          ? extractFixtureManifestTargets(resultRow.payload)
          : [];
        const dedupeCanonical = input.consumer === "due_match_poll";
        const skippedAsManifestItems: ConsumptionManifestItem[] = (input.skippedItems ?? []).map((item) => ({
          target_id: item.targetId,
          canonical_match_id: item.canonicalMatchId ?? null,
          match_basis: {
            ...(item.matchBasis ?? {}),
            skip_reason: item.skipReason,
          },
        }));
        const mergedItems = fixedFixtureScope ? (existingManifest.items ?? []) : normalizeConsumptionManifestItems(
          [
            ...(existingManifest?.items ?? []),
            ...payloadTargets,
            ...input.items,
            ...skippedAsManifestItems,
          ],
          dedupeCanonical,
        );
        const complete = (existingManifest?.complete ?? false) || (input.complete ?? true);
        const nextManifest = {
          consumer: input.consumer,
          complete,
          items: mergedItems,
          ...(existingManifest?.sync_context === undefined ? {} : { sync_context: existingManifest.sync_context }),
          ...(existingManifest?.poll_batch_id === undefined ? {} : { poll_batch_id: existingManifest.poll_batch_id }),
          ...(existingManifest?.role === undefined ? {} : { role: existingManifest.role }),
          ...(existingManifest?.awaiting_fallback === undefined ? {} : { awaiting_fallback: existingManifest.awaiting_fallback }),
          ...(existingManifest?.source_request_id === undefined ? {} : { source_request_id: existingManifest.source_request_id }),
          ...(existingManifest?.source_attempt_id === undefined ? {} : { source_attempt_id: existingManifest.source_attempt_id }),
          ...(existingManifest?.fallback_source_id === undefined ? {} : { fallback_source_id: existingManifest.fallback_source_id }),
          ...(existingManifest?.fallback_source_priority === undefined ? {} : { fallback_source_priority: existingManifest.fallback_source_priority }),
          ...(existingManifest?.next_fallback_sources === undefined ? {} : { next_fallback_sources: existingManifest.next_fallback_sources }),
        };
        await q(
          `UPDATE ${this.table("collector_result")}
           SET manifest = $2::jsonb,
               consumer = COALESCE(consumer, $3),
               updated_at = COALESCE(clock_timestamp(), $4)
           WHERE result_id = $1 AND state = 'collected'`,
          [
            resultRow.result_id,
            JSON.stringify(nextManifest),
            input.consumer,
            input.now,
          ],
        );
        if (!fixedFixtureScope) await this.upsertConsumptionItemsInTx(q, {
          requestId: input.requestId,
          attemptId: input.attemptId,
          consumer: input.consumer,
          items: mergedItems,
          jobType: input.jobType ?? (resultRow.job_type === null || resultRow.job_type === undefined ? null : String(resultRow.job_type)),
          seasonId: input.seasonId ?? (resultRow.season_id === null || resultRow.season_id === undefined ? null : String(resultRow.season_id)),
          sourceRequestId: input.sourceRequestId ?? existingManifest?.source_request_id ?? null,
          sourceAttemptId: input.sourceAttemptId ?? existingManifest?.source_attempt_id ?? null,
        });
        let check2Now = new Date(effectiveMs);
        if (input.skippedItems !== undefined && input.skippedItems.length > 0) {
          const check2 = await this.checkExpiredAgainstClock(q, input.now, deadline, expiresAt);
          if (check2.expired) {
            throw new CollectorResultExpiredError([{ requestId: input.requestId, attemptId: input.attemptId }]);
          }
          check2Now = check2.effectiveNow;
          await this.markConsumptionItemsSkippedInTx(q, {
            requestId: input.requestId,
            attemptId: input.attemptId,
            consumer: input.consumer,
            skippedItems: input.skippedItems,
            effectiveNow: check2Now,
          });
        }
        const existingItems = await q(
          `SELECT target_id, status FROM ${this.table("collector_consumption_item")}
           WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3`,
          [input.requestId, input.attemptId, input.consumer],
        );
        const statuses = new Map<string, "pending" | "applied" | "skipped">();
        for (const itemRow of existingItems.rows) {
          const st = String(itemRow.status);
          statuses.set(
            String(itemRow.target_id),
            st === "applied" ? "applied" : st === "skipped" ? "skipped" : "pending",
          );
        }
        let finalized = false;
        if (complete && (mergedItems.length > 0 || (input.skippedItems?.length ?? 0) > 0)) {
          finalized = await this.tryFinalizeCompleteManifestInTx(q, {
            requestId: input.requestId,
            attemptId: input.attemptId,
            consumer: input.consumer,
            resultId: String(resultRow.result_id),
            batchId: String(row.batch_id),
            manifest: nextManifest,
            now: check2Now,
          });
        }
        return {
          status: finalized ? "applied" : "collected",
          items: mergedItems,
          itemStatuses: statuses,
          observedAt: validObservedAt,
        };
      }, input.statementTimeoutMs);
    } catch (error) {
      if (error instanceof CollectorResultExpiredError) {
        await this.expireCollectedResult(input.requestId, input.attemptId, input.now);
        return { status: "expired", items: [], itemStatuses: new Map(), observedAt: null };
      }
      throw error;
    }
  }

  /**
   * 单项消费事务：按确定性 (request_id, attempt_id) 顺序锁定所有用到的回执，
   * 先以 clock_timestamp() 校验未超期，执行业务写入与明细更新，提交前再次校验 clock_timestamp()。
   * 仅当清单完整且所有明细均为 applied/skipped 时才把父结果/任务置 applied 并删页。
   */
  async applyCollectedItemsTransaction(
    tx: PostgresQueryFn,
    input: {
      receipts: ReadonlyArray<{
        requestId: string;
        attemptId: string;
        consumer: "due_match_poll" | "fixture_sync";
        targetId: string;
        canonicalMatchId?: string | null;
      }>;
      duePollPairs?: ReadonlyArray<{ pollBatchId: string; canonicalMatchId: string }>;
      now: Date;
      statementTimeoutMs?: number;
    },
    applyBusinessFn: (
      validated: ReadonlyMap<string, {
        status: "collected" | "applied" | "expired" | "discarded" | "rejected";
        observedAt: Date | null;
      }>,
    ) => Promise<ReadonlyMap<string, ConsumptionItemOutcome>>,
  ): Promise<ReadonlyMap<string, "collected" | "applied" | "expired" | "discarded" | "rejected">> {
    await this.setLocalTimeouts(tx, input.statementTimeoutMs);
    const uniqueReceipts = [...new Map(
      input.receipts.map((item) => [`${item.requestId}|${item.attemptId}|${item.consumer}`, item]),
    ).values()].sort((left, right) =>
      left.requestId.localeCompare(right.requestId)
      || left.attemptId.localeCompare(right.attemptId)
      || left.consumer.localeCompare(right.consumer));

    const lockedMeta = new Map<string, {
      receipt: typeof uniqueReceipts[number];
      resultId: string;
      batchId: string;
      deadline: Date;
      expiresAt: Date;
      observedAt: Date | null;
      manifest: { consumer?: string; complete?: boolean; items?: ConsumptionManifestItem[] } | null;
      initialStatus: "collected" | "applied" | "expired" | "discarded" | "rejected";
    }>();
    const initialStatuses = new Map<string, {
      status: "collected" | "applied" | "expired" | "discarded" | "rejected";
      observedAt: Date | null;
    }>();

    for (const receipt of uniqueReceipts) {
      const key = `${receipt.requestId}|${receipt.attemptId}`;
      const taskRes = await tx(
        `SELECT request_id, batch_id, state, deadline, active_attempt, clock_timestamp() AS db_now
         FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR UPDATE`,
        [receipt.requestId],
      );
      const taskRow = taskRes.rows[0];
      if (taskRow === undefined) {
        initialStatuses.set(key, { status: "rejected", observedAt: null });
        continue;
      }
      const resQuery = await tx(
        `SELECT result_id, state, expires_at, attempt_id, manifest, observed_at, collected_at
         FROM ${this.table("collector_result")}
         WHERE request_id = $1 AND attempt_id = $2 FOR UPDATE`,
        [receipt.requestId, receipt.attemptId],
      );
      const resRow = resQuery.rows[0];
      if (resRow === undefined) {
        initialStatuses.set(key, { status: "rejected", observedAt: null });
        continue;
      }
      const obsRaw = resRow.observed_at ?? resRow.collected_at ?? null;
      const obsParsed = obsRaw === null || obsRaw === undefined ? null : new Date(String(obsRaw));
      const observedAt = obsParsed !== null && Number.isFinite(obsParsed.getTime()) ? obsParsed : null;
      const resState = String(resRow.state);
      if (resState === "applied" || resState === "expired" || resState === "discarded") {
        if (resState === "expired") {
          await tx(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2)
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [receipt.requestId, input.now],
          );
        }
        initialStatuses.set(key, { status: resState, observedAt });
        continue;
      }
      if (resState !== "collected") {
        initialStatuses.set(key, { status: "rejected", observedAt });
        continue;
      }
      const deadline = new Date(String(taskRow.deadline));
      const expiresAt = new Date(String(resRow.expires_at));
      const dbNow = this.dbNowOr(taskRow, input.now);
      const effectiveMs = Math.max(input.now.getTime(), dbNow.getTime());
      if (effectiveMs >= deadline.getTime() || effectiveMs >= expiresAt.getTime()) {
        await tx(
          `UPDATE ${this.table("collector_result")} SET state = 'expired', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
          [resRow.result_id, new Date(effectiveMs)],
        );
        await tx(
          `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = $2
           WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
          [receipt.requestId, new Date(effectiveMs)],
        );
        initialStatuses.set(key, { status: "expired", observedAt });
        continue;
      }
      const activeAttempt = taskRow.active_attempt === null || taskRow.active_attempt === undefined ? null : String(taskRow.active_attempt);
      const replaced = activeAttempt !== null && activeAttempt !== receipt.attemptId;
      if (replaced || String(taskRow.state) !== "collected") {
        await tx(
          `UPDATE ${this.table("collector_result")} SET state = 'discarded', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
          [resRow.result_id, new Date(effectiveMs)],
        );
        initialStatuses.set(key, { status: "discarded", observedAt });
        continue;
      }
      const itemRes = await tx(
        `SELECT status FROM ${this.table("collector_consumption_item")}
         WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3 AND target_id = $4
         FOR UPDATE`,
        [receipt.requestId, receipt.attemptId, receipt.consumer, receipt.targetId],
      );
      const itemStatus = itemRes.rows[0]?.status === undefined || itemRes.rows[0]?.status === null
        ? null
        : String(itemRes.rows[0].status);
      if (itemStatus === "applied" || itemStatus === "skipped") {
        initialStatuses.set(key, { status: "applied", observedAt });
        continue;
      }
      initialStatuses.set(key, { status: "collected", observedAt });
      lockedMeta.set(key, {
        receipt,
        resultId: String(resRow.result_id),
        batchId: String(taskRow.batch_id),
        deadline,
        expiresAt,
        observedAt,
        manifest: this.parseManifest(resRow.manifest),
        initialStatus: "collected",
      });
    }

    const outcomes = await applyBusinessFn(initialStatuses);

    const activeMetaList = [...lockedMeta.entries()].filter(([key]) => outcomes.has(key));
    if (activeMetaList.length > 0) {
      const check2Now = await this.currentClockTimestamp(tx, input.now);
      const check2Ms = Math.max(input.now.getTime(), check2Now.getTime());
      const expiredReceipts: Array<{ requestId: string; attemptId: string }> = [];
      for (const [, meta] of activeMetaList) {
        if (check2Ms >= meta.deadline.getTime() || check2Ms >= meta.expiresAt.getTime()) {
          expiredReceipts.push({ requestId: meta.receipt.requestId, attemptId: meta.receipt.attemptId });
        }
      }
      if (expiredReceipts.length > 0) {
        throw new CollectorResultExpiredError(expiredReceipts);
      }

      for (const [key, meta] of activeMetaList) {
        const outcome = outcomes.get(key)!;
        await tx(
          `UPDATE ${this.table("collector_consumption_item")}
           SET status = $5,
               skip_reason = $6,
               canonical_match_id = COALESCE($7, canonical_match_id),
               completed_at = COALESCE(completed_at, $8)
           WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3 AND target_id = $4 AND status = 'pending'`,
          [
            meta.receipt.requestId,
            meta.receipt.attemptId,
            meta.receipt.consumer,
            meta.receipt.targetId,
            outcome.status,
            outcome.skipReason ?? null,
            outcome.canonicalMatchId ?? meta.receipt.canonicalMatchId ?? null,
            check2Now,
          ],
        );

        const finalized = await this.tryFinalizeCompleteManifestInTx(tx, {
          requestId: meta.receipt.requestId,
          attemptId: meta.receipt.attemptId,
          consumer: meta.receipt.consumer,
          resultId: meta.resultId,
          batchId: meta.batchId,
          manifest: meta.manifest,
          now: check2Now,
        });
        if (finalized) {
          initialStatuses.set(key, { status: "applied", observedAt: meta.observedAt });
        }
      }
      if (input.duePollPairs !== undefined && input.duePollPairs.length > 0) {
        const sortedPairs = [...input.duePollPairs].sort((l, r) =>
          l.pollBatchId.localeCompare(r.pollBatchId) || l.canonicalMatchId.localeCompare(r.canonicalMatchId));
        for (const pair of sortedPairs) {
          await tx(
            `UPDATE ${this.table("collector_due_poll_pair")}
             SET consumed = true,
                 awaiting_fallback = false,
                 updated_at = $3
             WHERE poll_batch_id = $1 AND canonical_match_id = $2`,
            [pair.pollBatchId, pair.canonicalMatchId, check2Now],
          );
        }
      }
    }

    const finalStatuses = new Map<string, "collected" | "applied" | "expired" | "discarded" | "rejected">();
    for (const [key, value] of initialStatuses.entries()) {
      finalStatuses.set(key, value.status);
    }
    return finalStatuses;
  }

  private async tryFinalizeCompleteManifestInTx(
    tx: PostgresQueryFn,
    params: {
      requestId: string;
      attemptId: string;
      consumer: string;
      resultId: string;
      batchId: string;
      manifest: { consumer?: string; complete?: boolean; items?: ConsumptionManifestItem[] } | null;
      now: Date;
    },
  ): Promise<boolean> {
    if (params.manifest === null || params.manifest.complete !== true) return false;
    const manifestItems = params.manifest.items ?? [];
    const itemRows = await tx(
      `SELECT target_id, status FROM ${this.table("collector_consumption_item")}
       WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3`,
      [params.requestId, params.attemptId, params.consumer],
    );
    const statusByTarget = new Map<string, string>(
      itemRows.rows.map((r) => [String(r.target_id), String(r.status)]),
    );
    const anyPending = itemRows.rows.some((r) => String(r.status) === "pending");
    const allManifestDone = manifestItems.every((m) => {
      const st = statusByTarget.get(m.target_id);
      return st === "applied" || st === "skipped";
    });
    const anyOtherPending = (await tx(
      `SELECT 1 FROM ${this.table("collector_consumption_item")}
       WHERE request_id = $1 AND attempt_id = $2 AND status = 'pending' LIMIT 1`,
      [params.requestId, params.attemptId],
    )).rows.length > 0;
    if (anyPending || anyOtherPending || !allManifestDone) return false;
    await tx(
      `UPDATE ${this.table("collector_result")}
       SET state = 'applied', applied_at = $2, updated_at = $2
       WHERE result_id = $1 AND state = 'collected'`,
      [params.resultId, params.now],
    );
    await tx(
      `UPDATE ${this.table("collector_task")}
       SET state = 'applied', updated_at = $2
       WHERE request_id = $1 AND state = 'collected'`,
      [params.requestId, params.now],
    );
    await tx(
      `UPDATE ${this.table("collector_task")}
       SET state = 'applied', updated_at = $2
       WHERE batch_id = $1 AND state = 'deferred'`,
      [params.batchId, params.now],
    );
    await tx(`DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1`, [params.batchId]);
    await this.syncRecoverySourceConsumptionItemsInTx(tx, {
      requestId: params.requestId,
      attemptId: params.attemptId,
      consumer: params.consumer,
      now: params.now,
    });
    await tx(
      `UPDATE ${this.table("collector_recovery_task")}
       SET status = 'closed',
           close_reason = COALESCE(close_reason, 'consumed'),
           closed_at = COALESCE(closed_at, $4),
           updated_at = $4
       WHERE source_request_id = $1 AND source_attempt_id = $2 AND consumer = $3 AND status = 'pending'`,
      [params.requestId, params.attemptId, params.consumer, params.now],
    );
    await tx(
      `UPDATE ${this.table("collector_recovery_task")}
       SET status = 'recovered',
           close_reason = COALESCE(close_reason, 'recovered'),
           closed_at = COALESCE(closed_at, $3),
           updated_at = $3
       WHERE recovery_request_id = $1 AND recovery_attempt_id = $2 AND status = 'pending'`,
      [params.requestId, params.attemptId, params.now],
    );
    return true;
  }

  /**
   * 只把正式 recovery batch 的逐目标终态回写到其原来源清单。
   * cache child 不一定与原来源属于同一业务消费，须由 recovery_task 的显式映射确认。
   */
  private async syncRecoverySourceConsumptionItemsInTx(
    tx: PostgresQueryFn,
    input: { requestId: string; attemptId: string; consumer: string; now: Date },
  ): Promise<void> {
    await tx(
      `UPDATE ${this.table("collector_consumption_item")} AS source_item
       SET status = recovery_item.status,
           skip_reason = recovery_item.skip_reason,
           canonical_match_id = COALESCE(recovery_item.canonical_match_id, source_item.canonical_match_id),
           completed_at = COALESCE(source_item.completed_at, recovery_item.completed_at, $4)
       FROM ${this.table("collector_consumption_item")} AS recovery_item
       JOIN ${this.table("collector_recovery_task")} rt
         ON rt.recovery_request_id = recovery_item.request_id
        AND rt.recovery_attempt_id = recovery_item.attempt_id
        AND rt.source_request_id = recovery_item.source_request_id
        AND rt.source_attempt_id = recovery_item.source_attempt_id
        AND rt.consumer = recovery_item.consumer
        AND rt.status = 'pending'
       WHERE recovery_item.request_id = $1
         AND recovery_item.attempt_id = $2
         AND recovery_item.consumer = $3
         AND recovery_item.status IN ('applied', 'skipped')
         AND recovery_item.source_request_id = source_item.request_id
         AND recovery_item.source_attempt_id = source_item.attempt_id
         AND recovery_item.consumer = source_item.consumer
         AND recovery_item.target_id = source_item.target_id
         AND source_item.status = 'pending'`,
      [input.requestId, input.attemptId, input.consumer, input.now],
    );
  }

  /** 将 loader 过滤剔除的未消费清单项原子标为 skipped；全部项完成后同步置父结果 applied 并删页。 */
  async markConsumptionItemsSkipped(input: {
    requestId: string;
    attemptId: string;
    consumer: "due_match_poll" | "fixture_sync";
    items: ReadonlyArray<{
      targetId: string;
      canonicalMatchId?: string | null;
      skipReason: string;
    }>;
    now: Date;
    statementTimeoutMs?: number;
  }): Promise<"applied" | "collected" | "expired" | "discarded" | "rejected"> {
    if (input.items.length === 0) return "rejected";
    try {
      return await this.inTransaction(async (tx) => {
        await this.setLocalTimeouts(tx, input.statementTimeoutMs);
        const taskRes = await tx(
          `SELECT request_id, batch_id, state, deadline, active_attempt, clock_timestamp() AS db_now
           FROM ${this.table("collector_task")}
           WHERE request_id = $1 FOR UPDATE`,
          [input.requestId],
        );
        const taskRow = taskRes.rows[0];
        if (taskRow === undefined) return "rejected";
        const resQuery = await tx(
          `SELECT result_id, state, expires_at, attempt_id, payload, manifest
           FROM ${this.table("collector_result")}
           WHERE request_id = $1 AND attempt_id = $2 FOR UPDATE`,
          [input.requestId, input.attemptId],
        );
        const resRow = resQuery.rows[0];
        if (resRow === undefined) return "rejected";
        const resState = String(resRow.state);
        if (resState === "applied" || resState === "discarded") return resState;
        if (resState === "expired") {
          await tx(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2)
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [input.requestId, input.now],
          );
          return "expired";
        }
        if (resState !== "collected") return "rejected";
        const deadline = new Date(String(taskRow.deadline));
        const expiresAt = new Date(String(resRow.expires_at));
        const dbNow = this.dbNowOr(taskRow, input.now);
        const effectiveMs = Math.max(input.now.getTime(), dbNow.getTime());
        if (effectiveMs >= deadline.getTime() || effectiveMs >= expiresAt.getTime()) {
          await tx(
            `UPDATE ${this.table("collector_result")} SET state = 'expired', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
            [resRow.result_id, new Date(effectiveMs)],
          );
          await tx(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = $2
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [input.requestId, new Date(effectiveMs)],
          );
          return "expired";
        }
        const activeAttempt = taskRow.active_attempt === null || taskRow.active_attempt === undefined ? null : String(taskRow.active_attempt);
        const replaced = activeAttempt !== null && activeAttempt !== input.attemptId;
        if (replaced || String(taskRow.state) !== "collected") {
          await tx(
            `UPDATE ${this.table("collector_result")} SET state = 'discarded', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
            [resRow.result_id, new Date(effectiveMs)],
          );
          return "discarded";
        }

        const existingManifest = this.parseManifest(resRow.manifest);
        const payloadTargets = input.consumer === "fixture_sync" && existingManifest === null
          ? extractFixtureManifestTargets(resRow.payload)
          : [];
        const manifestItems = normalizeConsumptionManifestItems([
          ...(existingManifest?.items ?? []),
          ...payloadTargets,
          ...input.items.map((item) => ({
            target_id: item.targetId,
            canonical_match_id: item.canonicalMatchId ?? null,
            match_basis: { skip_reason: item.skipReason },
          })),
        ], input.consumer === "due_match_poll");
        const complete = existingManifest?.complete ?? true;
        const nextManifest = {
          consumer: input.consumer,
          complete,
          items: manifestItems,
          ...(existingManifest?.sync_context === undefined ? {} : { sync_context: existingManifest.sync_context }),
        };
        await tx(
          `UPDATE ${this.table("collector_result")}
           SET manifest = $2::jsonb,
               consumer = COALESCE(consumer, $3),
               updated_at = COALESCE(clock_timestamp(), $4)
           WHERE result_id = $1 AND state = 'collected'`,
          [
            resRow.result_id,
            JSON.stringify(nextManifest),
            input.consumer,
            input.now,
          ],
        );
        await this.upsertConsumptionItemsInTx(tx, {
          requestId: input.requestId,
          attemptId: input.attemptId,
          consumer: input.consumer,
          items: manifestItems,
        });

        const check2 = await this.checkExpiredAgainstClock(tx, input.now, deadline, expiresAt);
        if (check2.expired) {
          throw new CollectorResultExpiredError([{ requestId: input.requestId, attemptId: input.attemptId }]);
        }

        await this.markConsumptionItemsSkippedInTx(tx, {
          requestId: input.requestId,
          attemptId: input.attemptId,
          consumer: input.consumer,
          skippedItems: input.items,
          effectiveNow: check2.effectiveNow,
        });

        const finalized = await this.tryFinalizeCompleteManifestInTx(tx, {
          requestId: input.requestId,
          attemptId: input.attemptId,
          consumer: input.consumer,
          resultId: String(resRow.result_id),
          batchId: String(taskRow.batch_id),
          manifest: nextManifest,
          now: check2.effectiveNow,
        });
        return finalized ? "applied" : "collected";
      }, input.statementTimeoutMs);
    } catch (error) {
      if (error instanceof CollectorResultExpiredError) {
        await this.expireCollectedResult(input.requestId, input.attemptId, input.now);
        return "expired";
      }
      throw error;
    }
  }

  /** 合法空响应（[]）：完成零行消费，置 applied 并删页，不写业务也不刷新观测时间。 */
  async completeEmptyCollectedResult(
    requestId: string,
    attemptId: string,
    consumer: string,
    now: Date,
    statementTimeoutMs?: number,
  ): Promise<"applied" | "expired" | "discarded" | "rejected"> {
    try {
      return await this.inTransaction(async (tx) => {
        await this.setLocalTimeouts(tx, statementTimeoutMs);
        const task = await tx(
          `SELECT request_id, batch_id, state, deadline, active_attempt, clock_timestamp() AS db_now
           FROM ${this.table("collector_task")}
           WHERE request_id = $1 FOR UPDATE`,
          [requestId],
        );
        const row = task.rows[0];
        if (row === undefined) return "rejected";
        const result = await tx(
          `SELECT result_id, state, expires_at, payload
           FROM ${this.table("collector_result")}
           WHERE request_id = $1 AND attempt_id = $2 FOR UPDATE`,
          [requestId, attemptId],
        );
        const resultRow = result.rows[0];
        if (resultRow === undefined) return "rejected";
        const resultState = String(resultRow.state);
        if (resultState === "applied") return "applied";
        if (resultState === "expired") {
          await tx(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2)
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [requestId, now],
          );
          return "expired";
        }
        if (resultState === "discarded") return "discarded";
        if (resultState !== "collected") return "rejected";
        const deadline = new Date(String(row.deadline));
        const expiresAt = new Date(String(resultRow.expires_at));
        const dbNow = this.dbNowOr(row, now);
        const effectiveMs = Math.max(now.getTime(), dbNow.getTime());
        if (effectiveMs >= deadline.getTime() || effectiveMs >= expiresAt.getTime()) {
          await tx(
            `UPDATE ${this.table("collector_result")} SET state = 'expired', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
            [resultRow.result_id, new Date(effectiveMs)],
          );
          await tx(
            `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = $2
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [requestId, new Date(effectiveMs)],
          );
          return "expired";
        }
        const activeAttempt = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
        const replaced = activeAttempt !== null && activeAttempt !== attemptId;
        if (replaced || String(row.state) !== "collected") {
          await tx(
            `UPDATE ${this.table("collector_result")} SET state = 'discarded', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
            [resultRow.result_id, new Date(effectiveMs)],
          );
          return "discarded";
        }
        const payload = typeof resultRow.payload === "string" ? (() => {
          try { return JSON.parse(resultRow.payload) as unknown; } catch { return resultRow.payload; }
        })() : resultRow.payload;
        const isEmptyArrayOrNull = payload === null || (Array.isArray(payload) && payload.length === 0);
        if (!isEmptyArrayOrNull) return "rejected";

        const check2 = await this.checkExpiredAgainstClock(tx, now, deadline, expiresAt);
        if (check2.expired) {
          throw new CollectorResultExpiredError([{ requestId, attemptId }]);
        }
        await tx(
          `UPDATE ${this.table("collector_result")}
           SET state = 'applied',
               applied_at = $2,
               updated_at = $2,
               consumer = COALESCE(consumer, $3),
               manifest = COALESCE(manifest, $4::jsonb)
           WHERE result_id = $1 AND state = 'collected'`,
          [resultRow.result_id, check2.effectiveNow, consumer, JSON.stringify({ consumer, complete: true, items: [] })],
        );
        await tx(
          `UPDATE ${this.table("collector_task")}
           SET state = 'applied', updated_at = $2 WHERE request_id = $1 AND state = 'collected'`,
          [requestId, check2.effectiveNow],
        );
        await tx(
          `UPDATE ${this.table("collector_task")}
           SET state = 'applied', updated_at = $2 WHERE batch_id = $1 AND state = 'deferred'`,
          [row.batch_id, check2.effectiveNow],
        );
        await tx(`DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1`, [row.batch_id]);
        await tx(
          `UPDATE ${this.table("collector_recovery_task")}
           SET status = 'closed',
               close_reason = COALESCE(close_reason, 'empty_completed'),
               closed_at = COALESCE(closed_at, $4),
               updated_at = $4
           WHERE source_request_id = $1 AND source_attempt_id = $2 AND consumer = $3 AND status = 'pending'`,
          [requestId, attemptId, consumer, check2.effectiveNow],
        );
        await tx(
          `UPDATE ${this.table("collector_recovery_task")}
           SET status = 'recovered',
               close_reason = COALESCE(close_reason, 'empty_recovered'),
               closed_at = COALESCE(closed_at, $3),
               updated_at = $3
           WHERE recovery_request_id = $1 AND recovery_attempt_id = $2 AND status = 'pending'`,
          [requestId, attemptId, check2.effectiveNow],
        );
        return "applied";
      }, statementTimeoutMs);
    } catch (error) {
      if (error instanceof CollectorResultExpiredError) {
        await this.expireCollectedResult(requestId, attemptId, now);
        return "expired";
      }
      throw error;
    }
  }

  /**
   * 调用方事务末尾调用。禁止在此 BEGIN。
   * 业务已写入且仍可发布时，把结果和任务改为 applied 并删除该 batch 的页。
   * 过期、被新尝试替换或 publish=false 时只改结果状态，不写业务。
   * 若提交前检查 PG clock_timestamp() 超限，抛出 CollectorResultExpiredError 触发回滚。
   */
  async applyCollectedResult(
    tx: PostgresQueryFn,
    input: { requestId: string; attemptId: string; now: Date; publish?: boolean; statementTimeoutMs?: number },
    applyBusinessFn?: () => Promise<void>,
  ): Promise<"applied" | "expired" | "discarded" | "rejected"> {
    await this.setLocalTimeouts(tx, input.statementTimeoutMs);
    const task = await tx(
      `SELECT request_id, batch_id, state, deadline, active_attempt, clock_timestamp() AS db_now FROM ${this.table("collector_task")}
       WHERE request_id = $1 FOR UPDATE`,
      [input.requestId],
    );
    const row = task.rows[0];
    if (row === undefined) return "rejected";
    const result = await tx(
      `SELECT result_id, state, expires_at, attempt_id, manifest FROM ${this.table("collector_result")}
       WHERE request_id = $1 AND attempt_id = $2 FOR UPDATE`,
      [input.requestId, input.attemptId],
    );
    const resultRow = result.rows[0];
    if (resultRow === undefined) return "rejected";
    const resultState = String(resultRow.state);
    if (resultState === "applied") return "applied";
    if (resultState === "expired") {
      await tx(
        `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = COALESCE(clock_timestamp(), $2)
         WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
        [input.requestId, input.now],
      );
      return "expired";
    }
    if (resultState === "discarded") return "discarded";
    if (resultState !== "collected") return "rejected";
    const deadline = new Date(String(row.deadline));
    const expiresAt = new Date(String(resultRow.expires_at));
    const activeAttempt = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
    const replaced = activeAttempt !== null && activeAttempt !== input.attemptId;
    const dbNow1 = this.dbNowOr(row, input.now);
    const check1NowMs = Math.max(input.now.getTime(), dbNow1.getTime());
    const expired = check1NowMs >= deadline.getTime() || check1NowMs >= expiresAt.getTime();
    if (expired) {
      const expAt = new Date(check1NowMs);
      await tx(
        `UPDATE ${this.table("collector_result")} SET state = 'expired', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
        [resultRow.result_id, expAt],
      );
      await tx(
        `UPDATE ${this.table("collector_task")} SET state = 'expired', active_attempt = NULL, updated_at = $2
         WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
        [input.requestId, expAt],
      );
      return "expired";
    }
    if (replaced || input.publish === false || String(row.state) !== "collected") {
      await tx(
        `UPDATE ${this.table("collector_result")} SET state = 'discarded', updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
        [resultRow.result_id, new Date(check1NowMs)],
      );
      return "discarded";
    }
    if (applyBusinessFn !== undefined) await applyBusinessFn();
    const check2 = await this.checkExpiredAgainstClock(tx, input.now, deadline, expiresAt);
    if (check2.expired) {
      throw new CollectorResultExpiredError([{ requestId: input.requestId, attemptId: input.attemptId }]);
    }
    const pendingItems = await tx(
      `SELECT 1 FROM ${this.table("collector_consumption_item")}
       WHERE request_id = $1 AND attempt_id = $2 AND status = 'pending' LIMIT 1`,
      [input.requestId, input.attemptId],
    );
    if (pendingItems.rows.length > 0) {
      return "rejected";
    }
    await tx(
      `UPDATE ${this.table("collector_result")}
       SET state = 'applied', applied_at = $2, updated_at = $2 WHERE result_id = $1 AND state = 'collected'`,
      [resultRow.result_id, check2.effectiveNow],
    );
    await tx(
      `UPDATE ${this.table("collector_task")}
       SET state = 'applied', updated_at = $2 WHERE request_id = $1 AND state = 'collected'`,
      [input.requestId, check2.effectiveNow],
    );
    await tx(
      `UPDATE ${this.table("collector_task")}
       SET state = 'applied', updated_at = $2 WHERE batch_id = $1 AND state = 'deferred'`,
      [row.batch_id, check2.effectiveNow],
    );
    await tx(`DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1`, [row.batch_id]);
    await tx(
      `UPDATE ${this.table("collector_recovery_task")}
       SET status = 'closed',
           close_reason = COALESCE(close_reason, 'consumed'),
           closed_at = COALESCE(closed_at, $3),
           updated_at = $3
       WHERE source_request_id = $1 AND source_attempt_id = $2 AND status = 'pending'`,
      [input.requestId, input.attemptId, check2.effectiveNow],
    );
    await tx(
      `UPDATE ${this.table("collector_recovery_task")}
       SET status = 'recovered',
           close_reason = COALESCE(close_reason, 'recovered'),
           closed_at = COALESCE(closed_at, $3),
           updated_at = $3
       WHERE recovery_request_id = $1 AND recovery_attempt_id = $2 AND status = 'pending'`,
      [input.requestId, input.attemptId, check2.effectiveNow],
    );
    return "applied";
  }

  /** 缺少重放上下文或纯查询结果：标记 replayable = false，避免重复捞取。 */
  async markResultNonReplayable(requestId: string, attemptId: string, reason: string, now: Date): Promise<void> {
    await this.query(
      `UPDATE ${this.table("collector_result")}
       SET replayable = false, updated_at = $3
       WHERE request_id = $1 AND attempt_id = $2`,
      [requestId, attemptId, now],
    );
    await this.query(
      `UPDATE ${this.table("collector_recovery_task")}
       SET status = 'closed',
           close_reason = COALESCE(close_reason, $3),
           closed_at = COALESCE(closed_at, $4),
           updated_at = $4
       WHERE (
         (source_request_id = $1 AND source_attempt_id = $2)
         OR (recovery_request_id = $1 AND recovery_attempt_id = $2)
       ) AND status = 'pending'`,
      [requestId, attemptId, reason || "non_replayable", now],
    );
  }

  private mapApplicableCollectedRow(row: Record<string, unknown>, now: Date): ApplicableCollectedResult {
    const obsRaw = row.observed_at ?? null;
    const obsParsed = obsRaw === null || obsRaw === undefined ? null : new Date(String(obsRaw));
    return {
      request_id: String(row.request_id),
      attempt_id: String(row.attempt_id),
      job: String(row.job),
      provider: String(row.provider),
      batch_id: String(row.batch_id),
      deadline: new Date(String(row.deadline)),
      expires_at: new Date(String(row.expires_at)),
      collected_at: new Date(String(row.collected_at ?? now)),
      payload: row.payload,
      digest: String(row.digest ?? ""),
      consumer: row.consumer === null || row.consumer === undefined ? null : String(row.consumer),
      observed_at: obsParsed !== null && Number.isFinite(obsParsed.getTime()) ? obsParsed : null,
      job_type: row.job_type === null || row.job_type === undefined ? null : String(row.job_type),
      season_id: row.season_id === null || row.season_id === undefined ? null : String(row.season_id),
      mapping_version: row.mapping_version === null || row.mapping_version === undefined ? null : String(row.mapping_version),
      match_version: row.match_version === null || row.match_version === undefined ? null : Number(row.match_version),
      manifest: this.parseManifest(row.manifest),
      normalized_digest: row.normalized_digest === null || row.normalized_digest === undefined ? null : String(row.normalized_digest),
      replayable: row.replayable !== false,
    };
  }

  /** 持锁后按主键重读仍有效且可重放的 collected 结果，避免锁前列表已过期或已被生产者完成。 */
  async getApplicableCollectedResult(
    requestId: string,
    attemptId: string,
    now: Date,
  ): Promise<ApplicableCollectedResult | null> {
    const result = await this.query(
      `SELECT r.request_id, r.attempt_id, r.job, r.provider, r.payload, r.digest, r.expires_at, r.collected_at,
              r.consumer, r.observed_at, r.job_type, r.season_id, r.mapping_version, r.match_version, r.manifest, r.normalized_digest, r.replayable,
              t.batch_id, t.deadline
       FROM ${this.table("collector_result")} r
       JOIN ${this.table("collector_task")} t ON t.request_id = r.request_id
       WHERE r.state = 'collected'
         AND r.replayable = true
         AND r.expires_at > $1
         AND t.deadline > $1
         AND t.state = 'collected'
         AND r.job NOT IN ('teams', 'search', 'champion')
         AND r.request_id = $2
         AND r.attempt_id = $3
       LIMIT 1`,
      [now, requestId, attemptId],
    );
    const matched = result.rows
      .map((row) => this.mapApplicableCollectedRow(row, now))
      .find((row) => row.request_id === requestId && row.attempt_id === attemptId);
    return matched ?? null;
  }

  /** 重启后留给赛程/直播/核对比分的未过期、可重放 collected 结果。不写业务。 */
  async listApplicableCollectedResults(now: Date): Promise<ApplicableCollectedResult[]> {
    const result = await this.query(
      `SELECT r.request_id, r.attempt_id, r.job, r.provider, r.payload, r.digest, r.expires_at, r.collected_at,
              r.consumer, r.observed_at, r.job_type, r.season_id, r.mapping_version, r.match_version, r.manifest, r.normalized_digest, r.replayable,
              t.batch_id, t.deadline
       FROM ${this.table("collector_result")} r
       JOIN ${this.table("collector_task")} t ON t.request_id = r.request_id
       WHERE r.state = 'collected'
         AND r.replayable = true
         AND r.expires_at > $1
         AND t.deadline > $1
         AND t.state = 'collected'
         AND r.job NOT IN ('teams', 'search', 'champion')
       ORDER BY r.collected_at ASC, r.expires_at ASC, r.request_id ASC`,
      [now],
    );
    return result.rows.map((row) => this.mapApplicableCollectedRow(row, now));
  }

  private mapRecoveryTaskRow(row: Record<string, unknown>): CollectorRecoveryTask {
    const consumer = String(row.consumer) === "due_match_poll" ? "due_match_poll" : "fixture_sync";
    const statusRaw = String(row.status);
    const status: CollectorRecoveryTask["status"] =
      statusRaw === "recovered" || statusRaw === "closed" || statusRaw === "expired"
        ? statusRaw
        : "pending";
    return {
      recovery_id: String(row.recovery_id),
      source_request_id: String(row.source_request_id),
      source_attempt_id: String(row.source_attempt_id),
      consumer,
      business_lock_key: String(row.business_lock_key),
      producer_lease_owner: row.producer_lease_owner === null || row.producer_lease_owner === undefined ? null : String(row.producer_lease_owner),
      producer_lease_generation: row.producer_lease_generation === null || row.producer_lease_generation === undefined ? null : String(row.producer_lease_generation),
      observed_at: new Date(String(row.observed_at)),
      payload_expires_at: new Date(String(row.payload_expires_at)),
      status,
      close_reason: row.close_reason === null || row.close_reason === undefined ? null : String(row.close_reason),
      recovery_request_id: row.recovery_request_id === null || row.recovery_request_id === undefined ? null : String(row.recovery_request_id),
      recovery_attempt_id: row.recovery_attempt_id === null || row.recovery_attempt_id === undefined ? null : String(row.recovery_attempt_id),
      created_at: new Date(String(row.created_at)),
      updated_at: new Date(String(row.updated_at)),
      closed_at: row.closed_at === null || row.closed_at === undefined ? null : new Date(String(row.closed_at)),
    };
  }

  async listPendingRecoveryTasks(_now: Date): Promise<CollectorRecoveryTask[]> {
    const result = await this.query(
      `SELECT recovery_id, source_request_id, source_attempt_id, consumer, business_lock_key,
              producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at,
              status, close_reason, recovery_request_id, recovery_attempt_id, created_at, updated_at, closed_at
       FROM ${this.table("collector_recovery_task")}
       WHERE status = 'pending'
       ORDER BY observed_at ASC, payload_expires_at ASC, recovery_id ASC`,
    );
    return result.rows.map((row) => this.mapRecoveryTaskRow(row));
  }

  async getRecoveryTask(recoveryId: string): Promise<CollectorRecoveryTask | null> {
    const result = await this.query(
      `SELECT recovery_id, source_request_id, source_attempt_id, consumer, business_lock_key,
              producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at,
              status, close_reason, recovery_request_id, recovery_attempt_id, created_at, updated_at, closed_at
       FROM ${this.table("collector_recovery_task")}
       WHERE recovery_id = $1
       LIMIT 1`,
      [recoveryId],
    );
    const row = result.rows[0];
    return row === undefined ? null : this.mapRecoveryTaskRow(row);
  }

  /** 显式关闭/过期恢复任务（正常超时组、payload 失效、版本变更或已完成消费时调用）。 */
  async closeRecoveryTask(input: {
    recoveryId?: string;
    sourceRequestId?: string;
    sourceAttemptId?: string;
    consumer?: "due_match_poll" | "fixture_sync";
    reason: string;
    status?: "closed" | "expired" | "recovered";
    now: Date;
  }): Promise<boolean> {
    const targetStatus = input.status ?? "closed";
    if (input.recoveryId !== undefined) {
      const res = await this.query(
        `UPDATE ${this.table("collector_recovery_task")}
         SET status = $2,
             close_reason = $3,
             closed_at = COALESCE(closed_at, $4),
             updated_at = $4
         WHERE recovery_id = $1 AND status = 'pending'`,
        [input.recoveryId, targetStatus, input.reason, input.now],
      );
      return (res.rowCount ?? 0) > 0;
    }
    if (input.sourceRequestId === undefined || input.sourceAttemptId === undefined) return false;
    if (input.consumer !== undefined) {
      const res = await this.query(
        `UPDATE ${this.table("collector_recovery_task")}
         SET status = $4,
             close_reason = $5,
             closed_at = COALESCE(closed_at, $6),
             updated_at = $6
         WHERE (
           (source_request_id = $1 AND source_attempt_id = $2)
           OR (recovery_request_id = $1 AND recovery_attempt_id = $2)
         ) AND consumer = $3 AND status = 'pending'`,
        [input.sourceRequestId, input.sourceAttemptId, input.consumer, targetStatus, input.reason, input.now],
      );
      return (res.rowCount ?? 0) > 0;
    }
    const res = await this.query(
      `UPDATE ${this.table("collector_recovery_task")}
       SET status = $3,
           close_reason = $4,
           closed_at = COALESCE(closed_at, $5),
           updated_at = $5
       WHERE (
         (source_request_id = $1 AND source_attempt_id = $2)
         OR (recovery_request_id = $1 AND recovery_attempt_id = $2)
       ) AND status = 'pending'`,
      [input.sourceRequestId, input.sourceAttemptId, targetStatus, input.reason, input.now],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * 持锁后锁行复查恢复任务并创建独立恢复批次（禁止复活已超时的原任务）。
   * 沿用原消费幂等键 (source_request_id, source_attempt_id, consumer, target_id) 和 observed_at；
   * 恢复批次 deadline = min(now + taskBudgetMs, payload_expires_at)。
   */
  async createRecoveryBatch(input: {
    recoveryId: string;
    now: Date;
    taskBudgetMs: number;
    currentLockOwner?: string | null;
    skipTargetIds?: ReadonlyMap<string, string>;
    statementTimeoutMs?: number;
  }): Promise<CreateRecoveryBatchResult> {
    return this.inTransaction(async (q) => {
      await this.setLocalTimeouts(q, input.statementTimeoutMs);
      const rtRes = await q(
        `SELECT recovery_id, source_request_id, source_attempt_id, consumer, business_lock_key,
                producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at,
                status, close_reason, recovery_request_id, recovery_attempt_id, created_at, updated_at, closed_at,
                clock_timestamp() AS db_now
         FROM ${this.table("collector_recovery_task")}
         WHERE recovery_id = $1
         FOR UPDATE`,
        [input.recoveryId],
      );
      const rtRow = rtRes.rows[0];
      if (rtRow === undefined) return { status: "already_closed" };
      const rt = this.mapRecoveryTaskRow(rtRow);
      if (rt.status !== "pending") return { status: "already_closed" };
      if (
        input.currentLockOwner !== undefined &&
        input.currentLockOwner !== null &&
        rt.producer_lease_owner !== null &&
        rt.producer_lease_owner === input.currentLockOwner
      ) {
        return { status: "already_closed" };
      }

      const dbNow = this.dbNowOr(rtRow, input.now);
      const effectiveMs = Math.max(input.now.getTime(), dbNow.getTime());
      const effectiveNow = new Date(effectiveMs);
      if (effectiveMs >= rt.payload_expires_at.getTime()) {
        await q(
          `UPDATE ${this.table("collector_recovery_task")}
           SET status = 'expired',
               close_reason = COALESCE(close_reason, 'payload_expired'),
               closed_at = COALESCE(closed_at, $2),
               updated_at = $2
           WHERE recovery_id = $1 AND status = 'pending'`,
          [rt.recovery_id, effectiveNow],
        );
        return { status: "expired" };
      }

      const srcTaskRes = await q(
        `SELECT request_id, job, provider, query_hash, batch_id, config_version, deadline, state
         FROM ${this.table("collector_task")}
         WHERE request_id = $1
         FOR UPDATE`,
        [rt.source_request_id],
      );
      const srcTask = srcTaskRes.rows[0];
      const srcResQuery = await q(
        `SELECT result_id, request_id, attempt_id, job, provider, query_hash, payload, digest, config_version,
                expires_at, state, collected_at, consumer, observed_at, job_type, season_id,
                mapping_version, match_version, manifest, normalized_digest, replayable
         FROM ${this.table("collector_result")}
         WHERE request_id = $1 AND attempt_id = $2
         FOR UPDATE`,
        [rt.source_request_id, rt.source_attempt_id],
      );
      const srcRes = srcResQuery.rows[0];
      if (srcTask === undefined || srcRes === undefined) {
        await q(
          `UPDATE ${this.table("collector_recovery_task")}
           SET status = 'closed',
               close_reason = 'missing_source',
               closed_at = COALESCE(closed_at, $2),
               updated_at = $2
           WHERE recovery_id = $1 AND status = 'pending'`,
          [rt.recovery_id, effectiveNow],
        );
        return { status: "missing_source" };
      }
      const srcState = String(srcRes.state);
      if (srcState === "applied") {
        await q(
          `UPDATE ${this.table("collector_recovery_task")}
           SET status = 'closed',
               close_reason = 'already_consumed',
               closed_at = COALESCE(closed_at, $2),
               updated_at = $2
           WHERE recovery_id = $1 AND status = 'pending'`,
          [rt.recovery_id, effectiveNow],
        );
        return { status: "already_consumed" };
      }
      if (srcState === "discarded" || srcRes.replayable === false) {
        await q(
          `UPDATE ${this.table("collector_recovery_task")}
           SET status = 'closed',
               close_reason = 'source_discarded_or_non_replayable',
               closed_at = COALESCE(closed_at, $2),
               updated_at = $2
           WHERE recovery_id = $1 AND status = 'pending'`,
          [rt.recovery_id, effectiveNow],
        );
        return { status: "already_closed" };
      }

      // 若已有未过期的恢复批次，直接复用
      if (rt.recovery_request_id !== null && rt.recovery_attempt_id !== null) {
        const existingRec = await q(
          `SELECT r.request_id, r.attempt_id, r.job, r.provider, r.payload, r.digest, r.expires_at, r.collected_at,
                  r.consumer, r.observed_at, r.job_type, r.season_id, r.mapping_version, r.match_version, r.manifest, r.normalized_digest, r.replayable,
                  r.state, t.batch_id, t.deadline, t.state AS task_state
           FROM ${this.table("collector_result")} r
           JOIN ${this.table("collector_task")} t ON t.request_id = r.request_id
           WHERE r.request_id = $1 AND r.attempt_id = $2
           LIMIT 1`,
          [rt.recovery_request_id, rt.recovery_attempt_id],
        );
        const er = existingRec.rows[0];
        if (
          er !== undefined &&
          String(er.state) === "collected" &&
          String(er.task_state) === "collected" &&
          new Date(String(er.deadline)).getTime() > effectiveMs &&
          new Date(String(er.expires_at)).getTime() > effectiveMs
        ) {
          return {
            status: "ready",
            recoveryRow: this.mapApplicableCollectedRow(er, effectiveNow),
            recoveryRequestId: rt.recovery_request_id,
            recoveryAttemptId: rt.recovery_attempt_id,
            recoveryDeadline: new Date(String(er.deadline)),
          };
        }
      }

      // 汇总原批次与历史恢复批次已完成的消费项（沿用原消费幂等键）
      const doneItemsRes = await q(
        `SELECT target_id, status, skip_reason, canonical_match_id, match_basis
         FROM ${this.table("collector_consumption_item")}
         WHERE consumer = $3
           AND (
             (request_id = $1 AND attempt_id = $2)
             OR (source_request_id = $1 AND source_attempt_id = $2)
           )`,
        [rt.source_request_id, rt.source_attempt_id, rt.consumer],
      );
      const completedByTarget = new Map<string, { status: "applied" | "skipped"; skipReason: string | null }>();
      const existingManifestItems: ConsumptionManifestItem[] = [];
      for (const itemRow of doneItemsRes.rows) {
        const targetId = String(itemRow.target_id);
        const st = String(itemRow.status);
        if (st === "applied" || st === "skipped") {
          if (!completedByTarget.has(targetId) || st === "applied") {
            completedByTarget.set(targetId, {
              status: st,
              skipReason: itemRow.skip_reason === null || itemRow.skip_reason === undefined ? null : String(itemRow.skip_reason),
            });
          }
        }
        existingManifestItems.push({
          target_id: targetId,
          canonical_match_id: itemRow.canonical_match_id === null || itemRow.canonical_match_id === undefined ? null : String(itemRow.canonical_match_id),
          match_basis: itemRow.match_basis !== null && typeof itemRow.match_basis === "object"
            ? (itemRow.match_basis as Record<string, unknown>)
            : {},
        });
      }

      const srcManifest = this.parseManifest(srcRes.manifest);
      const payloadTargets = rt.consumer === "fixture_sync" && (srcManifest?.items === undefined || srcManifest.items.length === 0)
        ? extractFixtureManifestTargets(srcRes.payload)
        : [];
      const mergedItems = normalizeConsumptionManifestItems(
        [...(srcManifest?.items ?? []), ...existingManifestItems, ...payloadTargets],
        rt.consumer === "due_match_poll",
      );

      // 若所有已知项都已完成且原清单完整，直接关闭恢复任务
      if (mergedItems.length > 0 && (srcManifest?.complete === true || rt.consumer === "due_match_poll")) {
        const allDone = mergedItems.every((item) =>
          completedByTarget.has(item.target_id) || (input.skipTargetIds?.has(item.target_id) ?? false));
        if (allDone) {
          const anyFreshlySkipped = mergedItems.some((item) =>
            !completedByTarget.has(item.target_id) && (input.skipTargetIds?.has(item.target_id) ?? false));
          await q(
            `UPDATE ${this.table("collector_recovery_task")}
             SET status = 'closed',
                 close_reason = $2,
                 closed_at = COALESCE(closed_at, $3),
                 updated_at = $3
             WHERE recovery_id = $1 AND status = 'pending'`,
            [rt.recovery_id, anyFreshlySkipped ? "stale_match_version" : "already_consumed", effectiveNow],
          );
          return { status: "already_consumed" };
        }
      }

      // 创建独立恢复批次（禁止修改/复活原 collector_task / collector_result）
      const recoveryRequestId = newUuid();
      const recoveryAttemptId = newUuid();
      const recoveryBatchId = newUuid();
      const recoveryResultId = newUuid();
      const budgetMs = Math.max(1_000, input.taskBudgetMs);
      const recoveryDeadline = new Date(Math.min(effectiveMs + budgetMs, rt.payload_expires_at.getTime()));
      const recoveryManifest = {
        ...(srcManifest ?? {}),
        consumer: rt.consumer,
        complete: srcManifest?.complete ?? (rt.consumer === "due_match_poll"),
        items: mergedItems,
        source_request_id: rt.source_request_id,
        source_attempt_id: rt.source_attempt_id,
        recovery_id: rt.recovery_id,
      };
      const payloadJson = typeof srcRes.payload === "string" ? srcRes.payload : JSON.stringify(srcRes.payload ?? null);

      await q(
        `INSERT INTO ${this.table("collector_task")}
           (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state, result_digest, result_payload)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, 'collected', $10, $11::jsonb)`,
        [
          recoveryRequestId,
          String(srcTask.job),
          String(srcTask.provider),
          String(srcTask.query_hash),
          effectiveNow,
          recoveryBatchId,
          Number(srcTask.config_version ?? 0),
          recoveryDeadline,
          recoveryAttemptId,
          String(srcRes.digest ?? ""),
          payloadJson,
        ],
      );
      await q(
        `INSERT INTO ${this.table("collector_result")}
           (result_id, request_id, attempt_id, job, provider, query_hash, payload, digest, config_version, expires_at, state,
            consumer, observed_at, job_type, season_id, mapping_version, match_version, manifest, normalized_digest, replayable)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, 'collected',
                 $11, $12, $13, $14, $15, $16, $17::jsonb, $18, true)`,
        [
          recoveryResultId,
          recoveryRequestId,
          recoveryAttemptId,
          String(srcRes.job),
          String(srcRes.provider),
          String(srcRes.query_hash),
          payloadJson,
          String(srcRes.digest ?? ""),
          Number(srcRes.config_version ?? 0),
          rt.payload_expires_at,
          rt.consumer,
          rt.observed_at,
          srcRes.job_type === null || srcRes.job_type === undefined ? null : String(srcRes.job_type),
          srcRes.season_id === null || srcRes.season_id === undefined ? null : String(srcRes.season_id),
          srcRes.mapping_version === null || srcRes.mapping_version === undefined ? null : String(srcRes.mapping_version),
          srcRes.match_version === null || srcRes.match_version === undefined ? null : Number(srcRes.match_version),
          JSON.stringify(recoveryManifest),
          srcRes.normalized_digest === null || srcRes.normalized_digest === undefined ? null : String(srcRes.normalized_digest),
        ],
      );
      if (mergedItems.length > 0) {
        await this.upsertConsumptionItemsInTx(q, {
          requestId: recoveryRequestId,
          attemptId: recoveryAttemptId,
          consumer: rt.consumer,
          items: mergedItems,
          jobType: srcRes.job_type === null || srcRes.job_type === undefined ? null : String(srcRes.job_type),
          seasonId: srcRes.season_id === null || srcRes.season_id === undefined ? null : String(srcRes.season_id),
          sourceRequestId: rt.source_request_id,
          sourceAttemptId: rt.source_attempt_id,
        });
        // 将已完成项和过时项直接置终态，保证原消费幂等键不被重复执行
        for (const item of mergedItems) {
          const done = completedByTarget.get(item.target_id);
          const skipReason = done === undefined ? input.skipTargetIds?.get(item.target_id) : undefined;
          if (done !== undefined) {
            await q(
              `UPDATE ${this.table("collector_consumption_item")}
               SET status = $5,
                   skip_reason = $6,
                   completed_at = COALESCE(completed_at, $7)
               WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3 AND target_id = $4 AND status = 'pending'`,
              [recoveryRequestId, recoveryAttemptId, rt.consumer, item.target_id, done.status, done.skipReason, effectiveNow],
            );
          } else if (skipReason !== undefined) {
            await q(
              `UPDATE ${this.table("collector_consumption_item")}
               SET status = 'skipped',
                   skip_reason = $5,
                   completed_at = COALESCE(completed_at, $6)
               WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3 AND target_id = $4 AND status = 'pending'`,
              [recoveryRequestId, recoveryAttemptId, rt.consumer, item.target_id, skipReason, effectiveNow],
            );
          }
        }
      }

      if (rt.consumer === "due_match_poll") {
        await q(
          `UPDATE ${this.table("collector_due_poll_pair")}
           SET primary_request_id = $3,
               primary_attempt_id = $4,
               deadline_at = $5,
               updated_at = $6
           WHERE ((primary_request_id = $1 AND primary_attempt_id = $2)
              OR ($7::uuid IS NOT NULL AND primary_request_id = $7 AND primary_attempt_id = $8))
             AND consumed = false`,
          [rt.source_request_id, rt.source_attempt_id, recoveryRequestId, recoveryAttemptId, recoveryDeadline, effectiveNow, rt.recovery_request_id, rt.recovery_attempt_id],
        );
        await q(
          `UPDATE ${this.table("collector_due_poll_pair")}
           SET fallback_request_id = $3,
               fallback_attempt_id = $4,
               deadline_at = $5,
               updated_at = $6
           WHERE ((fallback_request_id = $1 AND fallback_attempt_id = $2)
              OR ($7::uuid IS NOT NULL AND fallback_request_id = $7 AND fallback_attempt_id = $8))
             AND consumed = false`,
          [rt.source_request_id, rt.source_attempt_id, recoveryRequestId, recoveryAttemptId, recoveryDeadline, effectiveNow, rt.recovery_request_id, rt.recovery_attempt_id],
        );
        const attemptPairsRes = await q(
          `SELECT poll_batch_id, canonical_match_id, fallback_attempts
           FROM ${this.table("collector_due_poll_pair")}
           WHERE consumed = false
             AND EXISTS (
               SELECT 1 FROM jsonb_array_elements(COALESCE(fallback_attempts, '[]'::jsonb)) elem
               WHERE (elem->>'request_id' = $1::text AND elem->>'attempt_id' = $2::text)
                  OR ($3::text IS NOT NULL AND elem->>'request_id' = $3::text AND elem->>'attempt_id' = $4::text)
             )
           ORDER BY poll_batch_id ASC, canonical_match_id ASC
           FOR UPDATE`,
          [rt.source_request_id, rt.source_attempt_id, rt.recovery_request_id, rt.recovery_attempt_id],
        );
        for (const apRow of attemptPairsRes.rows) {
          const attempts = this.parseFallbackAttempts(apRow.fallback_attempts);
          let changed = false;
          const updatedAttempts = attempts.map((entry) => {
            if (
              (entry.request_id === rt.source_request_id && entry.attempt_id === rt.source_attempt_id)
              || (rt.recovery_request_id !== null && rt.recovery_attempt_id !== null
                && entry.request_id === rt.recovery_request_id && entry.attempt_id === rt.recovery_attempt_id)
            ) {
              changed = true;
              return { ...entry, request_id: recoveryRequestId, attempt_id: recoveryAttemptId };
            }
            return entry;
          });
          if (changed) {
            await q(
              `UPDATE ${this.table("collector_due_poll_pair")}
               SET fallback_attempts = $3::jsonb,
                   deadline_at = $4,
                   updated_at = $5
               WHERE poll_batch_id = $1 AND canonical_match_id = $2`,
              [String(apRow.poll_batch_id), String(apRow.canonical_match_id), JSON.stringify(updatedAttempts), recoveryDeadline, effectiveNow],
            );
          }
        }
      }

      await q(
        `UPDATE ${this.table("collector_recovery_task")}
         SET recovery_request_id = $2,
             recovery_attempt_id = $3,
             updated_at = $4
         WHERE recovery_id = $1 AND status = 'pending'`,
        [rt.recovery_id, recoveryRequestId, recoveryAttemptId, effectiveNow],
      );

      const recoveryRow: ApplicableCollectedResult = {
        request_id: recoveryRequestId,
        attempt_id: recoveryAttemptId,
        job: String(srcRes.job),
        provider: String(srcRes.provider),
        batch_id: recoveryBatchId,
        deadline: recoveryDeadline,
        expires_at: rt.payload_expires_at,
        collected_at: new Date(String(srcRes.collected_at ?? effectiveNow)),
        payload: typeof srcRes.payload === "string" ? JSON.parse(srcRes.payload) : srcRes.payload,
        digest: String(srcRes.digest ?? ""),
        consumer: rt.consumer,
        observed_at: rt.observed_at,
        job_type: srcRes.job_type === null || srcRes.job_type === undefined ? null : String(srcRes.job_type),
        season_id: srcRes.season_id === null || srcRes.season_id === undefined ? null : String(srcRes.season_id),
        mapping_version: srcRes.mapping_version === null || srcRes.mapping_version === undefined ? null : String(srcRes.mapping_version),
        match_version: srcRes.match_version === null || srcRes.match_version === undefined ? null : Number(srcRes.match_version),
        manifest: recoveryManifest,
        normalized_digest: srcRes.normalized_digest === null || srcRes.normalized_digest === undefined ? null : String(srcRes.normalized_digest),
        replayable: true,
      };

      return {
        status: "ready",
        recoveryRow,
        recoveryRequestId,
        recoveryAttemptId,
        recoveryDeadline,
      };
    }, input.statementTimeoutMs);
  }

  /** 按主键读取 collector_result（含当前 state），供关联重放读取成对主备结果。 */
  async getCollectedResultWithState(
    requestId: string,
    attemptId: string,
    now: Date,
  ): Promise<(ApplicableCollectedResult & { state: string }) | null> {
    const result = await this.query(
      `SELECT r.request_id, r.attempt_id, r.job, r.provider, r.payload, r.digest, r.expires_at, r.collected_at,
              r.consumer, r.observed_at, r.job_type, r.season_id, r.mapping_version, r.match_version, r.manifest, r.normalized_digest, r.replayable,
              r.state, t.batch_id, t.deadline
       FROM ${this.table("collector_result")} r
       JOIN ${this.table("collector_task")} t ON t.request_id = r.request_id
       WHERE r.request_id = $1 AND r.attempt_id = $2
       LIMIT 1`,
      [requestId, attemptId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      ...this.mapApplicableCollectedRow(row, now),
      state: String(row.state),
    };
  }

  async pendingFixtureTargets(requestId: string, attemptId: string): Promise<Set<string>> {
    const result = await this.query(
      `SELECT target_id, status FROM ${this.table("collector_consumption_item")}
       WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3`,
      [requestId, attemptId, "fixture_sync"],
    );
    return new Set(result.rows.filter((row) => row.status === "pending").map((row) => String(row.target_id)));
  }

  async getCollectedResultMeta(
    requestId: string,
    attemptId: string,
  ): Promise<{ state: string; consumer: string | null; jobType: string | null; seasonId: string | null; expiresAt: Date } | null> {
    const result = await this.query(
      `SELECT state, consumer, job_type, season_id, expires_at
       FROM ${this.table("collector_result")}
       WHERE request_id = $1 AND attempt_id = $2
       LIMIT 1`,
      [requestId, attemptId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      state: String(row.state),
      consumer: row.consumer === null || row.consumer === undefined ? null : String(row.consumer),
      jobType: row.job_type === null || row.job_type === undefined ? null : String(row.job_type),
      seasonId: row.season_id === null || row.season_id === undefined ? null : String(row.season_id),
      expiresAt: new Date(String(row.expires_at)),
    };
  }

  /** R5-05：区分查询结果复用与业务消费，按原结果、消费方、任务类型、赛季与目标查询已完成项。 */
  async findCompletedConsumptionTargets(input: {
    requestId: string;
    attemptId: string;
    consumer: "due_match_poll" | "fixture_sync";
    jobType?: string | null;
    seasonId?: string | null;
    targets: ReadonlyArray<{ targetId: string; canonicalMatchId?: string | null }>;
  }): Promise<Set<string>> {
    const completed = new Set<string>();
    if (input.targets.length === 0) return completed;
    const res = await this.query(
      `SELECT ci.target_id, ci.canonical_match_id, ci.job_type AS item_job_type, ci.season_id AS item_season_id,
              r.job_type AS result_job_type, r.season_id AS result_season_id
       FROM ${this.table("collector_consumption_item")} ci
       LEFT JOIN ${this.table("collector_result")} r
         ON r.request_id = ci.request_id AND r.attempt_id = ci.attempt_id
       WHERE (
         (ci.request_id = $1 AND ci.attempt_id = $2)
         OR (ci.source_request_id = $1 AND ci.source_attempt_id = $2)
       )
         AND ci.consumer = $3
         AND ci.status IN ('applied', 'skipped')`,
      [input.requestId, input.attemptId, input.consumer],
    );
    const targetByCanonical = new Map<string, string[]>();
    const targetIdSet = new Set<string>();
    for (const t of input.targets) {
      targetIdSet.add(t.targetId);
      if (t.canonicalMatchId != null) {
        const list = targetByCanonical.get(t.canonicalMatchId) ?? [];
        list.push(t.targetId);
        targetByCanonical.set(t.canonicalMatchId, list);
      }
    }
    for (const row of res.rows) {
      const rowJobType = row.item_job_type ?? row.result_job_type ?? null;
      const rowSeasonId = row.item_season_id ?? row.result_season_id ?? null;
      const normRowJob = rowJobType === null || rowJobType === undefined ? null : String(rowJobType);
      const normRowSeason = rowSeasonId === null || rowSeasonId === undefined ? null : String(rowSeasonId);
      if (normRowJob !== (input.jobType ?? null)) continue;
      if (normRowSeason !== (input.seasonId ?? null)) continue;
      const tid = String(row.target_id);
      if (targetIdSet.has(tid)) completed.add(tid);
      const cid = row.canonical_match_id === null || row.canonical_match_id === undefined ? null : String(row.canonical_match_id);
      if (cid !== null) {
        for (const mappedTid of targetByCanonical.get(cid) ?? []) {
          completed.add(mappedTid);
        }
      }
    }
    return completed;
  }

  /** R5-05 / R6-05：为未消费目标建立独立消费批次，复用仍有效的原观测与 observed_at，不重开旧批次；due_match_poll 同事务写入主备关联。 */
  async createCachedConsumptionBatch(input: {
    sourceRequestId: string;
    sourceAttemptId: string;
    consumer: "due_match_poll" | "fixture_sync";
    jobType?: string | null;
    seasonId?: string | null;
    items: readonly ConsumptionManifestItem[];
    skippedItems?: ReadonlyArray<{
      targetId: string;
      canonicalMatchId?: string | null;
      skipReason: string;
      matchBasis?: Record<string, unknown>;
    }>;
    syncContext?: CollectorSyncContext | null;
    duePollBatchId?: string | null;
    duePollRole?: "primary" | "fallback" | null;
    duePollTargets?: readonly DuePollGroupTarget[] | null;
    duePollAwaitFallback?: boolean;
    duePollAwaitFallbackByTarget?: ReadonlyMap<string, boolean>;
    duePollFallbackSourceId?: string | null;
    duePollFallbackSourcePriority?: number | null;
    duePollNextFallbackSources?: readonly string[] | null;
    producerLeaseOwner?: string | null;
    producerLeaseGeneration?: string | null;
    now: Date;
    deadline?: Date;
    statementTimeoutMs?: number;
  }): Promise<{
    status: "collected" | "expired" | "rejected";
    requestId: string;
    attemptId: string;
    observedAt: Date | null;
    expiresAt: Date | null;
    itemStatuses: ReadonlyMap<string, "pending" | "applied" | "skipped">;
  }> {
    return this.inTransaction(async (q) => {
      // 严格按 collector_task -> collector_result 锁序读取源缓存。
      const taskRes = await q(
        `SELECT request_id, job, provider, query_hash, config_version, clock_timestamp() AS db_now
         FROM ${this.table("collector_task")}
         WHERE request_id = $1 FOR SHARE`,
        [input.sourceRequestId],
      );
      const srcTask = taskRes.rows[0];
      if (srcTask === undefined) {
        return { status: "rejected", requestId: "", attemptId: "", observedAt: null, expiresAt: null, itemStatuses: new Map() };
      }
      const resQuery = await q(
        `SELECT result_id, state, job, provider, query_hash, payload, digest, config_version, expires_at,
                observed_at, collected_at, job_type, season_id, mapping_version, match_version, normalized_digest
         FROM ${this.table("collector_result")}
         WHERE request_id = $1 AND attempt_id = $2 FOR SHARE`,
        [input.sourceRequestId, input.sourceAttemptId],
      );
      const resRow = resQuery.rows[0];
      if (resRow === undefined) {
        return { status: "rejected", requestId: "", attemptId: "", observedAt: null, expiresAt: null, itemStatuses: new Map() };
      }
      const srcState = String(resRow.state);
      if (srcState !== "collected" && srcState !== "applied") {
        return { status: "rejected", requestId: "", attemptId: "", observedAt: null, expiresAt: null, itemStatuses: new Map() };
      }
      const expiresAt = new Date(String(resRow.expires_at));
      const dbNow = this.dbNowOr(srcTask, input.now);
      const effectiveMs = Math.max(input.now.getTime(), dbNow.getTime());
      if (effectiveMs >= expiresAt.getTime()) {
        return { status: "expired", requestId: "", attemptId: "", observedAt: null, expiresAt, itemStatuses: new Map() };
      }

      const obsRaw = resRow.observed_at ?? resRow.collected_at ?? null;
      const obsParsed = obsRaw === null || obsRaw === undefined ? null : new Date(String(obsRaw));
      const observedAt = obsParsed !== null && Number.isFinite(obsParsed.getTime()) ? obsParsed : null;

      const childRequestId = newUuid();
      const childAttemptId = newUuid();
      const childBatchId = newUuid();
      const childResultId = newUuid();
      const childDeadline = input.deadline !== undefined && input.deadline.getTime() < expiresAt.getTime()
        ? input.deadline
        : expiresAt;

      const skippedAsManifest: ConsumptionManifestItem[] = (input.skippedItems ?? []).map((item) => ({
        target_id: item.targetId,
        canonical_match_id: item.canonicalMatchId ?? null,
        match_basis: { ...(item.matchBasis ?? {}), skip_reason: item.skipReason },
      }));
      const mergedItems = normalizeConsumptionManifestItems(
        [...input.items, ...skippedAsManifest],
        input.consumer === "due_match_poll",
      );
      const anyAwaitFallback = input.duePollRole === "primary"
        ? (input.duePollAwaitFallbackByTarget !== undefined
            ? [...input.duePollAwaitFallbackByTarget.values()].some(Boolean)
            : (input.duePollAwaitFallback ?? false))
        : false;
      const manifest = {
        consumer: input.consumer,
        complete: true,
        items: mergedItems,
        source_request_id: input.sourceRequestId,
        source_attempt_id: input.sourceAttemptId,
        ...(input.syncContext === undefined || input.syncContext === null ? {} : { sync_context: input.syncContext }),
        ...(input.duePollBatchId ? { poll_batch_id: input.duePollBatchId } : {}),
        ...(input.duePollRole ? { role: input.duePollRole } : {}),
        ...(input.duePollRole === "primary" ? { awaiting_fallback: anyAwaitFallback } : {}),
        ...(input.duePollFallbackSourceId ? { fallback_source_id: input.duePollFallbackSourceId } : {}),
        ...(input.duePollFallbackSourcePriority !== undefined && input.duePollFallbackSourcePriority !== null
          ? { fallback_source_priority: input.duePollFallbackSourcePriority }
          : {}),
        ...(input.duePollNextFallbackSources !== undefined && input.duePollNextFallbackSources !== null
          ? { next_fallback_sources: [...input.duePollNextFallbackSources] }
          : {}),
      };
      const payloadJson = typeof resRow.payload === "string" ? resRow.payload : JSON.stringify(resRow.payload ?? null);

      await q(
        `INSERT INTO ${this.table("collector_task")}
           (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state, result_digest, result_payload)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, 'collected', $10, $11::jsonb)`,
        [
          childRequestId,
          String(srcTask.job),
          String(srcTask.provider),
          String(srcTask.query_hash),
          input.now,
          childBatchId,
          Number(srcTask.config_version ?? 0),
          childDeadline,
          childAttemptId,
          String(resRow.digest ?? ""),
          payloadJson,
        ],
      );
      await q(
        `INSERT INTO ${this.table("collector_result")}
           (result_id, request_id, attempt_id, job, provider, query_hash, payload, digest, config_version, expires_at, state,
            consumer, observed_at, job_type, season_id, mapping_version, match_version, manifest, normalized_digest, replayable)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, 'collected',
                 $11, $12, $13, $14, $15, $16, $17::jsonb, $18, true)`,
        [
          childResultId,
          childRequestId,
          childAttemptId,
          String(resRow.job),
          String(resRow.provider),
          String(resRow.query_hash),
          payloadJson,
          String(resRow.digest ?? ""),
          Number(resRow.config_version ?? 0),
          expiresAt,
          input.consumer,
          observedAt,
          input.jobType ?? null,
          input.seasonId ?? null,
          resRow.mapping_version === null || resRow.mapping_version === undefined ? null : String(resRow.mapping_version),
          resRow.match_version === null || resRow.match_version === undefined ? null : Number(resRow.match_version),
          JSON.stringify(manifest),
          resRow.normalized_digest === null || resRow.normalized_digest === undefined ? null : String(resRow.normalized_digest),
        ],
      );
      await this.upsertConsumptionItemsInTx(q, {
        requestId: childRequestId,
        attemptId: childAttemptId,
        consumer: input.consumer,
        items: mergedItems,
        jobType: input.jobType ?? null,
        seasonId: input.seasonId ?? null,
        sourceRequestId: input.sourceRequestId,
        sourceAttemptId: input.sourceAttemptId,
      });
      if (input.skippedItems !== undefined && input.skippedItems.length > 0) {
        await this.markConsumptionItemsSkippedInTx(q, {
          requestId: childRequestId,
          attemptId: childAttemptId,
          consumer: input.consumer,
          skippedItems: input.skippedItems,
          effectiveNow: new Date(effectiveMs),
        });
      }
      if (input.consumer === "due_match_poll") {
        const recoveryId = deterministicUuid(
          `collector_recovery_task|${childRequestId}|${childAttemptId}|due_match_poll`,
        );
        await q(
          `INSERT INTO ${this.table("collector_recovery_task")}
             (recovery_id, source_request_id, source_attempt_id, consumer, business_lock_key,
              producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at,
              status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $10)
           ON CONFLICT (source_request_id, source_attempt_id, consumer) DO UPDATE SET
             business_lock_key = EXCLUDED.business_lock_key,
             producer_lease_owner = COALESCE(EXCLUDED.producer_lease_owner, ${this.table("collector_recovery_task")}.producer_lease_owner),
             producer_lease_generation = COALESCE(EXCLUDED.producer_lease_generation, ${this.table("collector_recovery_task")}.producer_lease_generation),
             observed_at = EXCLUDED.observed_at,
             payload_expires_at = EXCLUDED.payload_expires_at,
             updated_at = EXCLUDED.updated_at
           WHERE ${this.table("collector_recovery_task")}.status = 'pending'`,
          [
            recoveryId,
            childRequestId,
            childAttemptId,
            "due_match_poll",
            "sync:due_match_poll",
            input.producerLeaseOwner ?? null,
            input.producerLeaseGeneration ?? null,
            observedAt ?? input.now,
            expiresAt,
            new Date(effectiveMs),
          ],
        );
      }
      // R6-05：due_match_poll 缓存子批次、恢复任务与主备关联在同一事务内原子提交。
      if (input.consumer === "due_match_poll" && input.duePollBatchId && input.duePollRole) {
        const pairTargets: DuePollGroupTarget[] = input.duePollTargets !== undefined && input.duePollTargets !== null
          ? [...input.duePollTargets]
          : mergedItems
              .map((item): DuePollGroupTarget | null => {
                const basis = item.match_basis ?? {};
                const matchId = typeof basis.match_id === "string" && basis.match_id.length > 0
                  ? basis.match_id
                  : (item.canonical_match_id ?? item.target_id);
                const leagueId = typeof basis.league_id === "string" ? basis.league_id : "";
                const kickoffAt = typeof basis.kickoff_at === "string" && basis.kickoff_at.length > 0
                  ? basis.kickoff_at
                  : input.now.toISOString();
                if (!matchId) return null;
                return {
                  target_id: item.target_id,
                  canonical_match_id: item.canonical_match_id ?? item.target_id,
                  match_id: matchId,
                  league_id: leagueId,
                  kickoff_at: kickoffAt,
                  match_basis: basis,
                };
              })
              .filter((t): t is DuePollGroupTarget => t !== null);
        if (pairTargets.length > 0) {
          const parsedPayload = typeof resRow.payload === "string"
            ? (() => { try { return JSON.parse(resRow.payload) as unknown; } catch { return resRow.payload; } })()
            : resRow.payload;
          const isEmpty = Array.isArray(parsedPayload) && parsedPayload.length === 0;
          const sortedPairTargets = [...pairTargets].sort((l, r) => l.canonical_match_id.localeCompare(r.canonical_match_id));
          for (const target of sortedPairTargets) {
            const targetAwait = input.duePollRole === "primary"
              ? (input.duePollAwaitFallbackByTarget?.get(target.canonical_match_id) ?? input.duePollAwaitFallback ?? false)
              : false;
            await this.upsertDuePollPairsInTx(q, {
              pollBatchId: input.duePollBatchId,
              role: input.duePollRole,
              requestId: childRequestId,
              attemptId: childAttemptId,
              targets: [target],
              status: isEmpty ? "empty" : "succeeded",
              awaitingFallback: targetAwait,
              deadlineAt: childDeadline,
              observedAt,
              now: input.now,
              ...(input.duePollFallbackSourceId === undefined ? {} : { fallbackSourceId: input.duePollFallbackSourceId }),
              ...(input.duePollFallbackSourcePriority === undefined ? {} : { fallbackSourcePriority: input.duePollFallbackSourcePriority }),
              ...(input.duePollNextFallbackSources === undefined ? {} : { nextFallbackSources: input.duePollNextFallbackSources }),
              pinFallback: input.duePollRole === "fallback",
              sourceRequestId: input.sourceRequestId,
              sourceAttemptId: input.sourceAttemptId,
            });
          }
        }
      }
      const existingItems = await q(
        `SELECT target_id, status FROM ${this.table("collector_consumption_item")}
         WHERE request_id = $1 AND attempt_id = $2 AND consumer = $3`,
        [childRequestId, childAttemptId, input.consumer],
      );
      const itemStatuses = new Map<string, "pending" | "applied" | "skipped">();
      for (const itemRow of existingItems.rows) {
        const st = String(itemRow.status);
        itemStatuses.set(
          String(itemRow.target_id),
          st === "applied" ? "applied" : st === "skipped" ? "skipped" : "pending",
        );
      }
      return {
        status: "collected",
        requestId: childRequestId,
        attemptId: childAttemptId,
        observedAt,
        expiresAt,
        itemStatuses,
      };
    }, input.statementTimeoutMs);
  }

  private parseStringList(raw: unknown): string[] {
    if (raw === null || raw === undefined) return [];
    const parsed = typeof raw === "string"
      ? (() => { try { return JSON.parse(raw) as unknown; } catch { return []; } })()
      : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  }

  private parseFallbackAttempts(raw: unknown): DuePollFallbackAttemptRecord[] {
    if (raw === null || raw === undefined) return [];
    const parsed = typeof raw === "string"
      ? (() => { try { return JSON.parse(raw) as unknown; } catch { return []; } })()
      : raw;
    if (!Array.isArray(parsed)) return [];
    const out: DuePollFallbackAttemptRecord[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const sourceId = typeof rec.source_id === "string" ? rec.source_id : "";
      const priority = typeof rec.priority === "number" && Number.isInteger(rec.priority) ? rec.priority : 0;
      const statusRaw = typeof rec.status === "string" ? rec.status : "pending";
      const status: DuePollFallbackAttemptRecord["status"] =
        statusRaw === "hit" || statusRaw === "miss" || statusRaw === "empty" || statusRaw === "failed"
          ? statusRaw
          : "pending";
      if (!sourceId) continue;
      out.push({
        source_id: sourceId,
        priority,
        request_id: typeof rec.request_id === "string" && rec.request_id.length > 0 ? rec.request_id : null,
        attempt_id: typeof rec.attempt_id === "string" && rec.attempt_id.length > 0 ? rec.attempt_id : null,
        status,
        ...(typeof rec.observed_at === "string" ? { observed_at: rec.observed_at } : rec.observed_at === null ? { observed_at: null } : {}),
      });
    }
    return out;
  }

  private mergeFallbackAttempt(
    existing: readonly DuePollFallbackAttemptRecord[],
    next: DuePollFallbackAttemptRecord,
  ): DuePollFallbackAttemptRecord[] {
    const merged = existing.map((item) => ({ ...item }));
    const idx = merged.findIndex((item) =>
      (next.request_id !== null && next.attempt_id !== null
        && item.request_id === next.request_id
        && item.attempt_id === next.attempt_id)
      || (item.source_id === next.source_id && item.priority === next.priority && item.request_id === next.request_id));
    if (idx >= 0) {
      merged[idx] = { ...merged[idx]!, ...next };
    } else {
      merged.push(next);
    }
    merged.sort((l, r) => l.priority - r.priority || l.source_id.localeCompare(r.source_id));
    return merged;
  }

  private async upsertDuePollPairsInTx(
    tx: PostgresQueryFn,
    input: {
      pollBatchId: string;
      role: "primary" | "fallback";
      requestId: string;
      attemptId: string;
      targets: readonly DuePollGroupTarget[];
      status: "empty" | "failed" | "succeeded";
      awaitingFallback: boolean;
      deadlineAt: Date | null;
      observedAt: Date | null;
      now: Date;
      fallbackSourceId?: string | null;
      fallbackSourcePriority?: number | null;
      nextFallbackSources?: readonly string[] | null;
      pinFallback?: boolean;
      sourceRequestId?: string | null;
      sourceAttemptId?: string | null;
    },
  ): Promise<void> {
    const sortedTargets = [...input.targets].sort((l, r) => l.canonical_match_id.localeCompare(r.canonical_match_id));
    for (const target of sortedTargets) {
      if (input.role === "primary") {
        await tx(
          `INSERT INTO ${this.table("collector_due_poll_pair")}
             (poll_batch_id, canonical_match_id, match_id, league_id, kickoff_at,
              primary_request_id, primary_attempt_id, primary_role, primary_status,
              awaiting_fallback, consumed, deadline_at, observed_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'primary', $8, $9, false, $10, $11, $12, $12)
           ON CONFLICT (poll_batch_id, canonical_match_id) DO UPDATE SET
             primary_request_id = EXCLUDED.primary_request_id,
             primary_attempt_id = EXCLUDED.primary_attempt_id,
             primary_status = EXCLUDED.primary_status,
             awaiting_fallback = CASE
               WHEN ${this.table("collector_due_poll_pair")}.consumed = true THEN false
               WHEN ${this.table("collector_due_poll_pair")}.fallback_status IN ('succeeded','empty','failed')
                 AND COALESCE(${this.table("collector_due_poll_pair")}.next_fallback_sources, '[]'::jsonb) = '[]'::jsonb THEN false
               ELSE EXCLUDED.awaiting_fallback
             END,
             deadline_at = COALESCE(EXCLUDED.deadline_at, ${this.table("collector_due_poll_pair")}.deadline_at),
             observed_at = COALESCE(EXCLUDED.observed_at, ${this.table("collector_due_poll_pair")}.observed_at),
             updated_at = EXCLUDED.updated_at`,
          [
            input.pollBatchId,
            target.canonical_match_id,
            target.match_id,
            target.league_id,
            new Date(target.kickoff_at),
            input.requestId,
            input.attemptId,
            input.status,
            input.awaitingFallback,
            input.deadlineAt,
            input.observedAt,
            input.now,
          ],
        );
      } else {
        const sourceId = input.fallbackSourceId ?? null;
        const sourcePriority = input.fallbackSourcePriority ?? null;
        const nextSources = input.nextFallbackSources === undefined || input.nextFallbackSources === null
          ? null
          : [...input.nextFallbackSources];
        const isMultiSourcePending = sourceId !== null && input.pinFallback !== true;

        // 先确保行存在，再锁行按优先级判断是否可写入，杜绝后续备源覆盖已命中场次（R6-02）。
        await tx(
          `INSERT INTO ${this.table("collector_due_poll_pair")}
             (poll_batch_id, canonical_match_id, match_id, league_id, kickoff_at,
              fallback_role, fallback_status, awaiting_fallback, consumed, deadline_at, observed_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'fallback', 'not_requested', $6, false, $7, $8, $9, $9)
           ON CONFLICT (poll_batch_id, canonical_match_id) DO NOTHING`,
          [
            input.pollBatchId,
            target.canonical_match_id,
            target.match_id,
            target.league_id,
            new Date(target.kickoff_at),
            isMultiSourcePending ? true : false,
            input.deadlineAt,
            input.observedAt,
            input.now,
          ],
        );
        const lockedRes = await tx(
          `SELECT poll_batch_id, canonical_match_id, fallback_request_id, fallback_attempt_id, fallback_status,
                  fallback_source_id, fallback_source_priority, next_fallback_sources, fallback_attempts,
                  awaiting_fallback, consumed, deadline_at, observed_at
           FROM ${this.table("collector_due_poll_pair")}
           WHERE poll_batch_id = $1 AND canonical_match_id = $2
           FOR UPDATE`,
          [input.pollBatchId, target.canonical_match_id],
        );
        const cur = lockedRes.rows[0];
        if (cur === undefined) continue;

        const curConsumed = cur.consumed === true || String(cur.consumed) === "true" || String(cur.consumed) === "t";
        const curFallbackStatus = String(cur.fallback_status ?? "not_requested");
        const curFallbackReq = cur.fallback_request_id === null || cur.fallback_request_id === undefined ? null : String(cur.fallback_request_id);
        const curFallbackAtt = cur.fallback_attempt_id === null || cur.fallback_attempt_id === undefined ? null : String(cur.fallback_attempt_id);
        const curSourceId = cur.fallback_source_id === null || cur.fallback_source_id === undefined ? null : String(cur.fallback_source_id);
        const curPriority = cur.fallback_source_priority === null || cur.fallback_source_priority === undefined ? null : Number(cur.fallback_source_priority);
        const curNextSources = this.parseStringList(cur.next_fallback_sources);
        const curAttempts = this.parseFallbackAttempts(cur.fallback_attempts);

        const alreadyPinned = curFallbackStatus === "succeeded" && curFallbackReq !== null;
        const remappingSameCachedParent = alreadyPinned
          && input.sourceRequestId !== undefined
          && input.sourceRequestId !== null
          && curFallbackReq === input.sourceRequestId
          && curFallbackAtt === input.sourceAttemptId;
        const incomingBeatsPinned = alreadyPinned
          && sourcePriority !== null
          && curPriority !== null
          && sourcePriority < curPriority;

        const nextAttempts = sourceId !== null
          ? this.mergeFallbackAttempt(curAttempts, {
              source_id: sourceId,
              priority: sourcePriority ?? 0,
              request_id: input.requestId,
              attempt_id: input.attemptId,
              status: input.pinFallback === true
                ? (input.status === "succeeded" ? "hit" : input.status === "empty" ? "empty" : "failed")
                : (input.status === "failed" ? "failed" : input.status === "empty" ? "empty" : "pending"),
              observed_at: input.observedAt ? input.observedAt.toISOString() : null,
            })
          : curAttempts;

        let newFallbackReq = curFallbackReq;
        let newFallbackAtt = curFallbackAtt;
        let newFallbackStatus = curFallbackStatus;
        let newSourceId = curSourceId;
        let newPriority = curPriority;
        let newNextSources = curNextSources;
        let newAwaitFallback = cur.awaiting_fallback === true || String(cur.awaiting_fallback) === "true" || String(cur.awaiting_fallback) === "t";

        if (isMultiSourcePending) {
          // 多备源刚落账、尚未分类：仅登记回执与下一候选列表，绝不覆盖已命中的高优先级来源。
          if (!alreadyPinned && !curConsumed) {
            if (nextSources !== null) newNextSources = nextSources;
            if (input.status === "failed" && (nextSources === null || nextSources.length === 0)) {
              newFallbackStatus = "failed";
              newAwaitFallback = false;
            } else if (input.status === "empty" && (nextSources === null || nextSources.length === 0)) {
              newFallbackStatus = "empty";
              newAwaitFallback = false;
            } else {
              newAwaitFallback = true;
            }
          }
        } else if (!curConsumed && (!alreadyPinned || incomingBeatsPinned || remappingSameCachedParent || (curFallbackReq === input.requestId && curFallbackAtt === input.attemptId))) {
          newFallbackReq = input.requestId;
          newFallbackAtt = input.attemptId;
          newFallbackStatus = input.status;
          if (sourceId !== null) newSourceId = sourceId;
          if (sourcePriority !== null) newPriority = sourcePriority;
          newNextSources = [];
          newAwaitFallback = false;
        }

        await tx(
          `UPDATE ${this.table("collector_due_poll_pair")}
           SET fallback_request_id = $3,
               fallback_attempt_id = $4,
               fallback_status = $5,
               fallback_source_id = $6,
               fallback_source_priority = $7,
               next_fallback_sources = $8::jsonb,
               fallback_attempts = $9::jsonb,
               awaiting_fallback = $10,
               deadline_at = COALESCE(deadline_at, $11),
               observed_at = COALESCE(observed_at, $12),
               updated_at = $13
           WHERE poll_batch_id = $1 AND canonical_match_id = $2`,
          [
            input.pollBatchId,
            target.canonical_match_id,
            newFallbackReq,
            newFallbackAtt,
            newFallbackStatus,
            newSourceId,
            newPriority,
            JSON.stringify(newNextSources),
            JSON.stringify(nextAttempts),
            curConsumed ? false : newAwaitFallback,
            input.deadlineAt,
            input.observedAt,
            input.now,
          ],
        );
      }
    }
  }

  /**
   * R6-02：单事务完成某候选备源的逐场分类：
   * - 命中场次固定 fallback_request_id / fallback_source_id / priority（高优先级已固定则不覆盖，并将当前回执对应项置 skipped）；
   * - 未命中场次将当前回执对应项置 skipped，并在 pair 中记录 next_fallback_sources 与待查状态；
   * - 若当前回执所有消费项均已终态（或空 payload），同事务终态化该回执并关闭其恢复任务，杜绝孤立 pending。
   */
  async recordFallbackSourceClassification(input: {
    pollBatchId: string;
    sourceId: string;
    sourcePriority: number;
    requestId: string | null;
    attemptId: string | null;
    nextFallbackSources: readonly string[];
    hits: ReadonlyArray<DuePollGroupTarget & { observedAt?: Date | null }>;
    misses: ReadonlyArray<DuePollGroupTarget & { skipReason?: string }>;
    emptyPayload?: boolean;
    failed?: boolean;
    deadlineAt?: Date | null;
    now: Date;
    statementTimeoutMs?: number;
  }): Promise<{ finalizedReceipt: boolean }> {
    return this.inTransaction(async (q) => {
      await this.setLocalTimeouts(q, input.statementTimeoutMs);
      let taskRow: Record<string, unknown> | undefined;
      let resultRow: Record<string, unknown> | undefined;

      if (input.requestId !== null && input.attemptId !== null) {
        const taskRes = await q(
          `SELECT request_id, batch_id, state, deadline, active_attempt
           FROM ${this.table("collector_task")}
           WHERE request_id = $1
           FOR UPDATE`,
          [input.requestId],
        );
        taskRow = taskRes.rows[0];
        const resQuery = await q(
          `SELECT result_id, state, manifest
           FROM ${this.table("collector_result")}
           WHERE request_id = $1 AND attempt_id = $2
           FOR UPDATE`,
          [input.requestId, input.attemptId],
        );
        resultRow = resQuery.rows[0];
      }

      const skippedItems: Array<{ targetId: string; canonicalMatchId: string; skipReason: string }> = [];
      const hitMap = new Map<string, DuePollGroupTarget & { observedAt?: Date | null }>();
      for (const h of input.hits) hitMap.set(h.canonical_match_id, h);
      const missMap = new Map<string, DuePollGroupTarget & { skipReason?: string }>();
      for (const m of input.misses) {
        if (!hitMap.has(m.canonical_match_id)) missMap.set(m.canonical_match_id, m);
      }
      const allCanonicalIds = [...new Set([...hitMap.keys(), ...missMap.keys()])].sort((l, r) => l.localeCompare(r));

      for (const canonicalId of allCanonicalIds) {
        const target = hitMap.get(canonicalId) ?? missMap.get(canonicalId)!;
        const isHit = hitMap.has(canonicalId);
        await q(
          `INSERT INTO ${this.table("collector_due_poll_pair")}
             (poll_batch_id, canonical_match_id, match_id, league_id, kickoff_at,
              fallback_role, fallback_status, awaiting_fallback, consumed, deadline_at, observed_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'fallback', 'not_requested', false, false, $6, $7, $8, $8)
           ON CONFLICT (poll_batch_id, canonical_match_id) DO NOTHING`,
          [
            input.pollBatchId,
            target.canonical_match_id,
            target.match_id,
            target.league_id,
            new Date(target.kickoff_at),
            input.deadlineAt ?? null,
            (isHit ? hitMap.get(canonicalId)?.observedAt : null) ?? null,
            input.now,
          ],
        );
        const lockedRes = await q(
          `SELECT poll_batch_id, canonical_match_id, fallback_request_id, fallback_attempt_id, fallback_status,
                  fallback_source_id, fallback_source_priority, next_fallback_sources, fallback_attempts,
                  awaiting_fallback, consumed, deadline_at, observed_at
           FROM ${this.table("collector_due_poll_pair")}
           WHERE poll_batch_id = $1 AND canonical_match_id = $2
           FOR UPDATE`,
          [input.pollBatchId, canonicalId],
        );
        const cur = lockedRes.rows[0];
        if (cur === undefined) continue;

        const curConsumed = cur.consumed === true || String(cur.consumed) === "true" || String(cur.consumed) === "t";
        const curFallbackStatus = String(cur.fallback_status ?? "not_requested");
        const curFallbackReq = cur.fallback_request_id === null || cur.fallback_request_id === undefined ? null : String(cur.fallback_request_id);
        const curFallbackAtt = cur.fallback_attempt_id === null || cur.fallback_attempt_id === undefined ? null : String(cur.fallback_attempt_id);
        const curSourceId = cur.fallback_source_id === null || cur.fallback_source_id === undefined ? null : String(cur.fallback_source_id);
        const curPriority = cur.fallback_source_priority === null || cur.fallback_source_priority === undefined ? null : Number(cur.fallback_source_priority);
        const curNextSources = this.parseStringList(cur.next_fallback_sources);
        const curAttempts = this.parseFallbackAttempts(cur.fallback_attempts);

        const alreadyPinned = curFallbackStatus === "succeeded" && curFallbackReq !== null;
        const alreadyPinnedHigherOrEqual = alreadyPinned
          && !(curFallbackReq === input.requestId && curFallbackAtt === input.attemptId)
          && (curPriority === null || curPriority <= input.sourcePriority);

        let newFallbackReq = curFallbackReq;
        let newFallbackAtt = curFallbackAtt;
        let newFallbackStatus = curFallbackStatus;
        let newSourceId = curSourceId;
        let newPriority = curPriority;
        let newNextSources = curNextSources;
        let newAwaitFallback = cur.awaiting_fallback === true || String(cur.awaiting_fallback) === "true" || String(cur.awaiting_fallback) === "t";
        let attemptStatus: DuePollFallbackAttemptRecord["status"];

        if (isHit) {
          if (curConsumed || alreadyPinnedHigherOrEqual) {
            attemptStatus = "miss";
            if (input.requestId !== null && input.attemptId !== null && input.emptyPayload !== true) {
              skippedItems.push({
                targetId: canonicalId,
                canonicalMatchId: canonicalId,
                skipReason: "fallback_higher_priority_selected",
              });
            }
          } else {
            attemptStatus = "hit";
            newFallbackReq = input.requestId;
            newFallbackAtt = input.attemptId;
            newFallbackStatus = "succeeded";
            newSourceId = input.sourceId;
            newPriority = input.sourcePriority;
            newNextSources = [];
            newAwaitFallback = false;
          }
        } else {
          const miss = missMap.get(canonicalId)!;
          attemptStatus = input.failed ? "failed" : input.emptyPayload ? "empty" : "miss";
          if (!curConsumed && !alreadyPinned) {
            newNextSources = [...input.nextFallbackSources];
            newAwaitFallback = input.nextFallbackSources.length > 0;
            if (input.nextFallbackSources.length === 0) {
              newFallbackStatus = input.failed ? "failed" : "empty";
            }
          }
          if (input.requestId !== null && input.attemptId !== null && input.emptyPayload !== true) {
            skippedItems.push({
              targetId: canonicalId,
              canonicalMatchId: canonicalId,
              skipReason: miss.skipReason ?? "fallback_source_miss",
            });
          }
        }

        const nextAttempts = this.mergeFallbackAttempt(curAttempts, {
          source_id: input.sourceId,
          priority: input.sourcePriority,
          request_id: input.requestId,
          attempt_id: input.attemptId,
          status: attemptStatus,
          observed_at: (isHit ? hitMap.get(canonicalId)?.observedAt : null)?.toISOString() ?? null,
        });

        await q(
          `UPDATE ${this.table("collector_due_poll_pair")}
           SET fallback_request_id = $3,
               fallback_attempt_id = $4,
               fallback_status = $5,
               fallback_source_id = $6,
               fallback_source_priority = $7,
               next_fallback_sources = $8::jsonb,
               fallback_attempts = $9::jsonb,
               awaiting_fallback = $10,
               deadline_at = COALESCE(deadline_at, $11),
               updated_at = $12
           WHERE poll_batch_id = $1 AND canonical_match_id = $2`,
          [
            input.pollBatchId,
            canonicalId,
            newFallbackReq,
            newFallbackAtt,
            newFallbackStatus,
            newSourceId,
            newPriority,
            JSON.stringify(newNextSources),
            JSON.stringify(nextAttempts),
            curConsumed ? false : newAwaitFallback,
            input.deadlineAt ?? null,
            input.now,
          ],
        );
      }

      let finalizedReceipt = false;
      if (
        input.requestId !== null
        && input.attemptId !== null
        && resultRow !== undefined
        && taskRow !== undefined
        && String(resultRow.state) === "collected"
      ) {
        if (input.emptyPayload === true) {
          await q(
            `UPDATE ${this.table("collector_result")}
             SET state = 'applied',
                 applied_at = COALESCE(applied_at, $2),
                 consumer = COALESCE(consumer, 'due_match_poll'),
                 updated_at = $2
             WHERE result_id = $1 AND state = 'collected'`,
            [resultRow.result_id, input.now],
          );
          await q(
            `UPDATE ${this.table("collector_task")}
             SET state = 'applied', active_attempt = NULL, updated_at = $2
             WHERE request_id = $1 AND state IN ('collected','dispatched','queued','deferred')`,
            [input.requestId, input.now],
          );
          await q(
            `DELETE FROM ${this.table("collector_page")} WHERE batch_id = $1 AND request_id = $2`,
            [taskRow.batch_id, input.requestId],
          );
          await q(
            `UPDATE ${this.table("collector_recovery_task")}
             SET status = 'closed', close_reason = 'empty_payload', closed_at = COALESCE(closed_at, $3), updated_at = $3
             WHERE ((source_request_id = $1 AND source_attempt_id = $2) OR (recovery_request_id = $1 AND recovery_attempt_id = $2))
               AND consumer = 'due_match_poll' AND status = 'pending'`,
            [input.requestId, input.attemptId, input.now],
          );
          finalizedReceipt = true;
        } else {
          if (skippedItems.length > 0) {
            await this.markConsumptionItemsSkippedInTx(q, {
              requestId: input.requestId,
              attemptId: input.attemptId,
              consumer: "due_match_poll",
              skippedItems,
              effectiveNow: input.now,
            });
          }
          const parsedManifest = this.parseManifest(resultRow.manifest);
          if (parsedManifest !== null && parsedManifest.complete === true && (parsedManifest.items?.length ?? 0) > 0) {
            finalizedReceipt = await this.tryFinalizeCompleteManifestInTx(q, {
              requestId: input.requestId,
              attemptId: input.attemptId,
              consumer: "due_match_poll",
              resultId: String(resultRow.result_id),
              batchId: String(taskRow.batch_id),
              manifest: parsedManifest,
              now: input.now,
            });
          }
        }
      }

      return { finalizedReceipt };
    }, input.statementTimeoutMs);
  }

  async upsertDuePollPairs(input: {
    pollBatchId: string;
    targets: ReadonlyArray<DuePollGroupTarget & {
      primaryRequestId?: string | null;
      primaryAttemptId?: string | null;
      primaryStatus?: "not_requested" | "pending" | "empty" | "failed" | "succeeded";
      fallbackRequestId?: string | null;
      fallbackAttemptId?: string | null;
      fallbackStatus?: "not_requested" | "pending" | "empty" | "failed" | "succeeded";
      fallbackSourceId?: string | null;
      fallbackSourcePriority?: number | null;
      nextFallbackSources?: readonly string[] | null;
      awaitingFallback?: boolean;
      deadlineAt?: Date | null;
      observedAt?: Date | null;
    }>;
    now: Date;
  }): Promise<void> {
    if (input.targets.length === 0) return;
    await this.inTransaction(async (q) => {
      for (const t of input.targets) {
        if (t.primaryRequestId && t.primaryAttemptId) {
          await this.upsertDuePollPairsInTx(q, {
            pollBatchId: input.pollBatchId,
            role: "primary",
            requestId: t.primaryRequestId,
            attemptId: t.primaryAttemptId,
            targets: [t],
            status: t.primaryStatus === "empty" ? "empty" : t.primaryStatus === "failed" ? "failed" : "succeeded",
            awaitingFallback: t.awaitingFallback ?? false,
            deadlineAt: t.deadlineAt ?? null,
            observedAt: t.observedAt ?? null,
            now: input.now,
          });
        }
        if (t.fallbackRequestId && t.fallbackAttemptId) {
          await this.upsertDuePollPairsInTx(q, {
            pollBatchId: input.pollBatchId,
            role: "fallback",
            requestId: t.fallbackRequestId,
            attemptId: t.fallbackAttemptId,
            targets: [t],
            status: t.fallbackStatus === "empty" ? "empty" : t.fallbackStatus === "failed" ? "failed" : "succeeded",
            awaitingFallback: false,
            deadlineAt: t.deadlineAt ?? null,
            observedAt: t.observedAt ?? null,
            now: input.now,
            ...(t.fallbackSourceId === undefined ? {} : { fallbackSourceId: t.fallbackSourceId }),
            ...(t.fallbackSourcePriority === undefined ? {} : { fallbackSourcePriority: t.fallbackSourcePriority }),
            ...(t.nextFallbackSources === undefined ? {} : { nextFallbackSources: t.nextFallbackSources }),
            pinFallback: true,
          });
        }
      }
    });
  }

  private mapDuePollPairRow(row: Record<string, unknown>): CollectorDuePollPair {
    const toOptDate = (val: unknown): Date | null => {
      if (val === null || val === undefined) return null;
      const d = new Date(String(val));
      return Number.isFinite(d.getTime()) ? d : null;
    };
    const rawPriority = row.fallback_source_priority;
    const priority = rawPriority === null || rawPriority === undefined ? null : Number(rawPriority);
    return {
      poll_batch_id: String(row.poll_batch_id),
      canonical_match_id: String(row.canonical_match_id),
      match_id: String(row.match_id),
      league_id: String(row.league_id),
      kickoff_at: new Date(String(row.kickoff_at)),
      primary_request_id: row.primary_request_id === null || row.primary_request_id === undefined ? null : String(row.primary_request_id),
      primary_attempt_id: row.primary_attempt_id === null || row.primary_attempt_id === undefined ? null : String(row.primary_attempt_id),
      primary_role: String(row.primary_role ?? "primary"),
      primary_status: String(row.primary_status) as CollectorDuePollPair["primary_status"],
      fallback_request_id: row.fallback_request_id === null || row.fallback_request_id === undefined ? null : String(row.fallback_request_id),
      fallback_attempt_id: row.fallback_attempt_id === null || row.fallback_attempt_id === undefined ? null : String(row.fallback_attempt_id),
      fallback_role: String(row.fallback_role ?? "fallback"),
      fallback_status: String(row.fallback_status) as CollectorDuePollPair["fallback_status"],
      fallback_source_id: row.fallback_source_id === null || row.fallback_source_id === undefined ? null : String(row.fallback_source_id),
      fallback_source_priority: priority !== null && Number.isInteger(priority) ? priority : null,
      next_fallback_sources: this.parseStringList(row.next_fallback_sources),
      fallback_attempts: this.parseFallbackAttempts(row.fallback_attempts),
      awaiting_fallback: row.awaiting_fallback === true || String(row.awaiting_fallback) === "true" || String(row.awaiting_fallback) === "t",
      consumed: row.consumed === true || String(row.consumed) === "true" || String(row.consumed) === "t",
      deadline_at: toOptDate(row.deadline_at),
      observed_at: toOptDate(row.observed_at),
    };
  }

  async findDuePollPairsByBatchId(
    pollBatchId: string,
  ): Promise<{ pollBatchId: string; pairs: CollectorDuePollPair[] } | null> {
    const all = await this.query(
      `SELECT poll_batch_id, canonical_match_id, match_id, league_id, kickoff_at,
              primary_request_id, primary_attempt_id, primary_role, primary_status,
              fallback_request_id, fallback_attempt_id, fallback_role, fallback_status,
              fallback_source_id, fallback_source_priority, next_fallback_sources, fallback_attempts,
              awaiting_fallback, consumed, deadline_at, observed_at
       FROM ${this.table("collector_due_poll_pair")}
       WHERE poll_batch_id = $1
       ORDER BY canonical_match_id ASC`,
      [pollBatchId],
    );
    if (all.rows.length === 0) return null;
    return {
      pollBatchId,
      pairs: all.rows.map((r) => this.mapDuePollPairRow(r)),
    };
  }

  async findDuePollPairsByResult(
    requestId: string,
    attemptId: string,
  ): Promise<{ pollBatchId: string; pairs: CollectorDuePollPair[] } | null> {
    const found = await this.query(
      `SELECT poll_batch_id
       FROM ${this.table("collector_due_poll_pair")}
       WHERE (primary_request_id = $1 AND primary_attempt_id = $2)
          OR (fallback_request_id = $1 AND fallback_attempt_id = $2)
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(fallback_attempts, '[]'::jsonb)) elem
            WHERE elem->>'request_id' = $1::text AND elem->>'attempt_id' = $2::text
          )
       ORDER BY created_at ASC
       LIMIT 1`,
      [requestId, attemptId],
    );
    const batchId = found.rows[0]?.poll_batch_id;
    if (!batchId) return null;
    return this.findDuePollPairsByBatchId(String(batchId));
  }

  /** 按 poll_batch_id 查找同批次的所有 collector_result（用于孤立带批次标记结果的关联重建）。 */
  async findCollectedResultsByPollBatchId(
    pollBatchId: string,
    now: Date,
  ): Promise<Array<ApplicableCollectedResult & { state: string }>> {
    const result = await this.query(
      `SELECT r.request_id, r.attempt_id, r.job, r.provider, r.payload, r.digest, r.expires_at, r.collected_at,
              r.consumer, r.observed_at, r.job_type, r.season_id, r.mapping_version, r.match_version, r.manifest, r.normalized_digest, r.replayable,
              r.state, t.batch_id, t.deadline
       FROM ${this.table("collector_result")} r
       JOIN ${this.table("collector_task")} t ON t.request_id = r.request_id
       WHERE r.manifest->>'poll_batch_id' = $1
       ORDER BY r.collected_at ASC, r.request_id ASC`,
      [pollBatchId],
    );
    return result.rows.map((row) => ({
      ...this.mapApplicableCollectedRow(row, now),
      state: String(row.state),
    }));
  }

  async markDuePollPairExpired(
    pollBatchId: string,
    canonicalMatchId: string,
    now: Date,
  ): Promise<void> {
    await this.query(
      `UPDATE ${this.table("collector_due_poll_pair")}
       SET consumed = true, awaiting_fallback = false, updated_at = $3
       WHERE poll_batch_id = $1 AND canonical_match_id = $2`,
      [pollBatchId, canonicalMatchId, now],
    );
  }

  /**
   * 领取活动批次。FOR UPDATE 后若已有未过 deadline 的其它 attempt，返回 conflict。
   * collected/applied 不会从 findActiveBatch 出来。
   */
  async classifyClaim(
    q: PostgresQueryFn,
    job: string,
    provider: string,
    queryHash: string,
    now: Date,
    attemptId: string,
  ): Promise<{ kind: "none" } | { kind: "conflict" } | { kind: "batch"; batch: NonNullable<Awaited<ReturnType<CollectorLedger["findActiveBatch"]>>> }> {
    const found = await this.findActiveBatch(job, provider, queryHash, now, q);
    if (found === null) return { kind: "none" };
    const locked = await q(
      `SELECT request_id, active_attempt, state, deadline FROM ${this.table("collector_task")}
       WHERE batch_id = $1 AND state IN ('dispatched', 'deferred')
       FOR UPDATE`,
      [found.batch_id],
    );
    if (locked.rows.length === 0) return { kind: "none" };
    for (const row of locked.rows) {
      const active = row.active_attempt === null || row.active_attempt === undefined ? null : String(row.active_attempt);
      const deadline = new Date(String(row.deadline));
      if (active !== null && active !== attemptId && String(row.state) === "dispatched" && deadline.getTime() > now.getTime()) {
        return { kind: "conflict" };
      }
    }
    return { kind: "batch", batch: found };
  }

  async claimActiveBatch(
    job: string,
    provider: string,
    queryHash: string,
    now: Date,
    attemptId: string,
    statementTimeoutMs?: number,
  ): Promise<{ kind: "none" } | { kind: "conflict" } | { kind: "batch"; batch: NonNullable<Awaited<ReturnType<CollectorLedger["findActiveBatch"]>>> }> {
    return this.runClaimed(statementTimeoutMs, (q) => this.classifyClaim(q, job, provider, queryHash, now, attemptId));
  }

  async settleQuotaHandle(
    handleId: string,
    outcome: QuotaSettlementOutcome,
    releaseWindows?: (txQuery: PostgresQueryFn, buckets: unknown, units: number) => Promise<void>,
    statementTimeoutMs?: number,
  ): Promise<{ already: boolean; missing: boolean; settlementState: string; releaseUnits: number }> {
    return this.inTransaction(async (q) => {
      const locked = await q(
        `SELECT handle_id, reserved, known_used, settled, buckets FROM ${this.table("collector_quota_handle")}
         WHERE handle_id = $1 FOR UPDATE`,
        [handleId],
      );
      const row = locked.rows[0];
      if (row === undefined) return { already: false, missing: true, settlementState: "missing", releaseUnits: 0 };
      if (row.settled === true || String(row.settled) === "true" || String(row.settled) === "t") {
        return { already: true, missing: false, settlementState: "settled", releaseUnits: 0 };
      }
      const known = row.known_used === null || row.known_used === undefined ? null : Number(row.known_used);
      const plan = quotaSettlementPlan(Number(row.reserved), Number.isFinite(known) ? known : null, outcome);
      if (plan.releaseUnits > 0) await releaseWindows?.(q, row.buckets, plan.releaseUnits);
      await q(
        `UPDATE ${this.table("collector_quota_handle")}
         SET settled = true, settlement_state = $2, known_used = $3, settled_at = now()
         WHERE handle_id = $1 AND settled = false`,
        [handleId, plan.settlementState, plan.knownUsed],
      );
      return { already: false, missing: false, settlementState: plan.settlementState, releaseUnits: plan.releaseUnits };
    }, statementTimeoutMs);
  }

  /** 启动扫描超期且无有效持有者的 settled=false 句柄。按 task → attempt → handle 固定锁序复查，重复调用不得第二次释放。 */
  async recoverUnsettledQuotaHandles(
    now: Date,
    releaseWindows?: (txQuery: PostgresQueryFn, buckets: unknown, units: number) => Promise<void>,
  ): Promise<number> {
    const listed = await this.query(
      `SELECT h.handle_id, h.attempt_id, a.request_id
       FROM ${this.table("collector_quota_handle")} h
       LEFT JOIN ${this.table("collector_attempt")} a ON a.attempt_id = h.attempt_id
       LEFT JOIN ${this.table("collector_task")} t ON t.request_id = a.request_id
       WHERE h.settled = false
         AND (
           a.attempt_id IS NULL
           OR t.request_id IS NULL
           OR (
             t.deadline < $1
             AND NOT (t.active_attempt IS NOT NULL AND t.state = 'dispatched' AND t.deadline >= $1)
           )
         )
       ORDER BY h.created_at ASC`,
      [now],
    );
    let changed = 0;
    for (const item of listed.rows) {
      const handleId = String(item.handle_id);
      const candidateAttemptId = item.attempt_id === null || item.attempt_id === undefined ? null : String(item.attempt_id);
      const candidateRequestId = item.request_id === null || item.request_id === undefined ? null : String(item.request_id);
      const did = await this.inTransaction(async (q) => {
        // 固定锁序：collector_task -> collector_attempt -> collector_quota_handle。
        const taskRow = candidateRequestId === null
          ? undefined
          : (await q(
              `SELECT request_id, deadline, active_attempt, state
               FROM ${this.table("collector_task")}
               WHERE request_id = $1
               FOR UPDATE`,
              [candidateRequestId],
            )).rows[0];
        const attemptRow = candidateAttemptId === null
          ? undefined
          : (await q(
              `SELECT attempt_id, request_id, result_class, known_used, finished_at, page_in_flight
               FROM ${this.table("collector_attempt")}
               WHERE attempt_id = $1
               FOR UPDATE`,
              [candidateAttemptId],
            )).rows[0];
        const locked = await q(
          `SELECT handle_id, reserved, known_used, settled, buckets, attempt_id
           FROM ${this.table("collector_quota_handle")}
           WHERE handle_id = $1
           FOR UPDATE`,
          [handleId],
        );
        const row = locked.rows[0];
        if (row === undefined) return false;
        if (row.settled === true || String(row.settled) === "true" || String(row.settled) === "t") return false;

        // 缺失关联 collector_attempt 或 collector_task：进入异常对账（held，释放 0），绝不推断为未发出。
        if (
          row.attempt_id === null
          || row.attempt_id === undefined
          || attemptRow === undefined
          || taskRow === undefined
          || String(row.attempt_id) !== String(attemptRow.attempt_id)
          || String(attemptRow.request_id) !== String(taskRow.request_id)
        ) {
          await q(
            `UPDATE ${this.table("collector_quota_handle")}
             SET settled = true, settlement_state = 'held', settled_at = $2
             WHERE handle_id = $1 AND settled = false`,
            [handleId, now],
          );
          return true;
        }

        const deadlineMs = new Date(String(taskRow.deadline)).getTime();
        const activeHolder = taskRow.active_attempt !== null
          && taskRow.active_attempt !== undefined
          && String(taskRow.state) === "dispatched"
          && deadlineMs >= now.getTime();
        if (deadlineMs >= now.getTime() || activeHolder) {
          return false;
        }

        const pageInFlight = attemptRow.page_in_flight === true
          || String(attemptRow.page_in_flight) === "true"
          || String(attemptRow.page_in_flight) === "t";
        const attemptFinished = attemptRow.finished_at !== null && attemptRow.finished_at !== undefined;
        const resultClass = attemptRow.result_class !== null && attemptRow.result_class !== undefined
          ? String(attemptRow.result_class)
          : null;
        const handleKnown = row.known_used === null || row.known_used === undefined ? null : Number(row.known_used);
        const attemptKnown = attemptRow.known_used === null || attemptRow.known_used === undefined
          ? null
          : Number(attemptRow.known_used);
        const validHandleKnown = handleKnown !== null && Number.isInteger(handleKnown) && handleKnown >= 0 ? handleKnown : null;
        const validAttemptKnown = attemptKnown !== null && Number.isInteger(attemptKnown) && attemptKnown >= 0 ? attemptKnown : null;
        const effectiveKnown = validHandleKnown !== null && validAttemptKnown !== null
          ? Math.max(validHandleKnown, validAttemptKnown)
          : (validHandleKnown ?? validAttemptKnown);

        // 下一页仍在途，或尝试未以已知用量结束：一律暂扣不释放。
        if (pageInFlight || !attemptFinished || resultClass === null || resultClass === "unknown") {
          await q(
            `UPDATE ${this.table("collector_quota_handle")}
             SET settled = true, settlement_state = 'held', settled_at = $2
             WHERE handle_id = $1 AND settled = false`,
            [handleId, now],
          );
          return true;
        }

        if (resultClass === "not_executed" && (effectiveKnown === null || effectiveKnown === 0)) {
          const reserved = Number(row.reserved);
          if (reserved > 0) await releaseWindows?.(q, row.buckets, reserved);
          await q(
            `UPDATE ${this.table("collector_quota_handle")}
             SET settled = true, settlement_state = 'released', known_used = 0, settled_at = $2
             WHERE handle_id = $1 AND settled = false`,
            [handleId, now],
          );
          return true;
        }

        if (effectiveKnown === null) {
          await q(
            `UPDATE ${this.table("collector_quota_handle")}
             SET settled = true, settlement_state = 'held', settled_at = $2
             WHERE handle_id = $1 AND settled = false`,
            [handleId, now],
          );
          return true;
        }

        const releaseUnits = Math.max(0, Number(row.reserved) - effectiveKnown);
        if (releaseUnits > 0) await releaseWindows?.(q, row.buckets, releaseUnits);
        await q(
          `UPDATE ${this.table("collector_quota_handle")}
           SET settled = true, settlement_state = 'settled', known_used = $3, settled_at = $2
           WHERE handle_id = $1 AND settled = false`,
          [handleId, now, effectiveKnown],
        );
        return true;
      });
      if (did) changed += 1;
    }
    return changed;
  }

  private static readonly RECONCILE_BATCH_SIZE = 200;

  private async expireCollectedResultsForLockedTasks(
    q: PostgresQueryFn,
    now: Date,
    lockedIds: readonly string[],
  ): Promise<{ updatedResults: number; updatedTasks: number }> {
    if (lockedIds.length === 0) return { updatedResults: 0, updatedTasks: 0 };
    await q(
      `SELECT r.result_id
       FROM ${this.table("collector_result")} r
       JOIN ${this.table("collector_task")} t ON t.request_id = r.request_id
       WHERE r.request_id = ANY($2::uuid[])
         AND r.state = 'collected'
         AND (r.expires_at <= $1 OR t.deadline <= $1)
       ORDER BY r.request_id ASC, r.attempt_id ASC
       FOR UPDATE OF r`,
      [now, lockedIds],
    );
    const updatedResults = await q(
      `UPDATE ${this.table("collector_result")} r
       SET state = 'expired', updated_at = $1
       WHERE r.request_id = ANY($2::uuid[])
         AND r.state = 'collected'
         AND (
           r.expires_at <= $1
           OR EXISTS (
             SELECT 1 FROM ${this.table("collector_task")} t
             WHERE t.request_id = r.request_id AND t.deadline <= $1
           )
         )`,
      [now, lockedIds],
    );
    const updatedTasks = await q(
      `UPDATE ${this.table("collector_task")} t
       SET state = 'expired', active_attempt = NULL, updated_at = $1
       WHERE t.request_id = ANY($2::uuid[])
         AND t.state = 'collected'
         AND (
           t.deadline <= $1
           OR EXISTS (
             SELECT 1 FROM ${this.table("collector_result")} r
             WHERE r.request_id = t.request_id AND r.state = 'expired'
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM ${this.table("collector_result")} r
           WHERE r.request_id = t.request_id AND r.state IN ('collected', 'applied')
         )`,
      [now, lockedIds],
    );
    return {
      updatedResults: updatedResults.rowCount ?? 0,
      updatedTasks: updatedTasks.rowCount ?? 0,
    };
  }

  async reconcilePendingResults(now: Date): Promise<number> {
    let totalUpdated = 0;
    while (true) {
      const batch = await this.inTransaction(async (q) => {
        const lockedTasks = await q(
          `SELECT t.request_id, t.state, t.deadline, t.active_attempt
           FROM ${this.table("collector_task")} t
           WHERE (
             EXISTS (
               SELECT 1 FROM ${this.table("collector_result")} r
               WHERE r.request_id = t.request_id
                 AND r.state = 'collected'
                 AND (r.expires_at <= $1 OR t.deadline <= $1)
             )
             OR (
               t.state = 'collected'
               AND (
                 t.deadline <= $1
                 OR EXISTS (
                   SELECT 1 FROM ${this.table("collector_result")} r
                   WHERE r.request_id = t.request_id AND r.state = 'expired'
                 )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM ${this.table("collector_result")} r
                 WHERE r.request_id = t.request_id AND r.state IN ('collected', 'applied')
               )
             )
           )
           ORDER BY t.request_id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED`,
          [now, CollectorLedger.RECONCILE_BATCH_SIZE],
        );
        const lockedIds = lockedTasks.rows.map((row) => String(row.request_id));
        if (lockedIds.length === 0) {
          return { lockedCount: 0, updatedResults: 0, updatedTasks: 0 };
        }
        const expired = await this.expireCollectedResultsForLockedTasks(q, now, lockedIds);
        return {
          lockedCount: lockedIds.length,
          updatedResults: expired.updatedResults,
          updatedTasks: expired.updatedTasks,
        };
      });
      totalUpdated += batch.updatedResults;
      if (batch.lockedCount < CollectorLedger.RECONCILE_BATCH_SIZE) break;
      if (batch.updatedResults === 0 && batch.updatedTasks === 0) break;
    }
    return totalUpdated;
  }

  async reconcileExpiredAttempts(now: Date): Promise<number> {
    let totalAttempts = 0;
    const nowMs = now.getTime();
    while (true) {
      const batch = await this.inTransaction(async (q) => {
        const lockedTasks = await q(
          `SELECT t.request_id, t.state, t.deadline, t.active_attempt, t.batch_id
           FROM ${this.table("collector_task")} t
           WHERE (
             (t.deadline <= $1 AND t.state IN ('queued', 'dispatched'))
             OR (
               t.deadline <= $1
               AND t.state = 'deferred'
               AND NOT EXISTS (
                 SELECT 1 FROM ${this.table("collector_page")} p
                 WHERE p.batch_id = t.batch_id AND p.expires_at > $1
               )
             )
             OR (
               t.deadline <= $1
               AND EXISTS (
                 SELECT 1 FROM ${this.table("collector_attempt")} a
                 WHERE a.request_id = t.request_id AND a.finished_at IS NULL
               )
             )
             OR EXISTS (
               SELECT 1 FROM ${this.table("collector_result")} r
               WHERE r.request_id = t.request_id
                 AND r.state = 'collected'
                 AND (r.expires_at <= $1 OR t.deadline <= $1)
             )
             OR (
               t.state = 'collected'
               AND (
                 t.deadline <= $1
                 OR EXISTS (
                   SELECT 1 FROM ${this.table("collector_result")} r
                   WHERE r.request_id = t.request_id AND r.state = 'expired'
                 )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM ${this.table("collector_result")} r
                 WHERE r.request_id = t.request_id AND r.state IN ('collected', 'applied')
               )
             )
           )
           ORDER BY t.request_id ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED`,
          [now, CollectorLedger.RECONCILE_BATCH_SIZE],
        );
        const lockedIds = lockedTasks.rows.map((row) => String(row.request_id));
        if (lockedIds.length === 0) {
          return { lockedCount: 0, updatedAttempts: 0, updatedTasks: 0, updatedResults: 0 };
        }

        const expiredTaskIds = lockedTasks.rows
          .filter((row) => new Date(String(row.deadline)).getTime() <= nowMs)
          .map((row) => String(row.request_id));
        let updatedAttemptsCount = 0;
        let updatedNonCollectedTasks = 0;
        if (expiredTaskIds.length > 0) {
          await q(
            `SELECT a.request_id, a.ordinal
             FROM ${this.table("collector_attempt")} a
             JOIN ${this.table("collector_task")} t ON t.request_id = a.request_id
             WHERE a.request_id = ANY($2::uuid[])
               AND a.finished_at IS NULL
               AND t.deadline <= $1
             ORDER BY a.request_id ASC, a.ordinal ASC
             FOR UPDATE OF a`,
            [now, expiredTaskIds],
          );
          const attemptRes = await q(
            `UPDATE ${this.table("collector_attempt")} a
             SET finished_at = $1, result_class = COALESCE(a.result_class, 'unknown'), reconciled_at = $1
             WHERE a.request_id = ANY($2::uuid[])
               AND a.finished_at IS NULL
               AND EXISTS (
                 SELECT 1 FROM ${this.table("collector_task")} t
                 WHERE t.request_id = a.request_id AND t.deadline <= $1
               )`,
            [now, expiredTaskIds],
          );
          updatedAttemptsCount = attemptRes.rowCount ?? 0;
        }

        const collectedRes = await this.expireCollectedResultsForLockedTasks(q, now, lockedIds);

        if (expiredTaskIds.length > 0) {
          const nonCollectedCandidateIds = lockedTasks.rows
            .filter((row) => {
              const st = String(row.state);
              if (new Date(String(row.deadline)).getTime() > nowMs) return false;
              return st === "queued" || st === "dispatched" || st === "deferred";
            })
            .map((row) => String(row.request_id));
          if (nonCollectedCandidateIds.length > 0) {
            const taskRes = await q(
              `UPDATE ${this.table("collector_task")} t
               SET state = 'expired',
                   active_attempt = NULL,
                   updated_at = $1
               WHERE t.request_id = ANY($2::uuid[])
                 AND t.deadline <= $1
                 AND (
                   t.state IN ('dispatched', 'queued')
                   OR (
                     t.state = 'deferred'
                     AND NOT EXISTS (
                       SELECT 1 FROM ${this.table("collector_page")} p
                       WHERE p.batch_id = t.batch_id AND p.expires_at > $1
                     )
                   )
                 )`,
              [now, nonCollectedCandidateIds],
            );
            updatedNonCollectedTasks = taskRes.rowCount ?? 0;
          }
        }

        return {
          lockedCount: lockedIds.length,
          updatedAttempts: updatedAttemptsCount,
          updatedTasks: updatedNonCollectedTasks + collectedRes.updatedTasks,
          updatedResults: collectedRes.updatedResults,
        };
      });
      totalAttempts += batch.updatedAttempts;
      if (batch.lockedCount < CollectorLedger.RECONCILE_BATCH_SIZE) break;
      if (batch.updatedAttempts === 0 && batch.updatedTasks === 0 && batch.updatedResults === 0) break;
    }

    const skippedPageBatches: string[] = [];
    while (true) {
      const pageBatchOutcome = await this.inTransaction(async (q) => {
        const candidatePages = await q(
          `SELECT DISTINCT p.batch_id
           FROM ${this.table("collector_page")} p
           WHERE p.expires_at <= $1
             AND NOT (p.batch_id = ANY($3::uuid[]))
             AND NOT EXISTS (
               SELECT 1 FROM ${this.table("collector_task")} t
               WHERE t.batch_id = p.batch_id AND t.state = 'collected'
             )
           ORDER BY p.batch_id ASC
           LIMIT $2`,
          [now, CollectorLedger.RECONCILE_BATCH_SIZE, skippedPageBatches],
        );
        const candidateBatchIds = candidatePages.rows.map((row) => String(row.batch_id));
        if (candidateBatchIds.length === 0) {
          return { candidateCount: 0, newlySkipped: [] as string[] };
        }
        const totalByBatchRes = await q(
          `SELECT batch_id, COUNT(*)::int AS cnt
           FROM ${this.table("collector_task")}
           WHERE batch_id = ANY($1::uuid[])
           GROUP BY batch_id`,
          [candidateBatchIds],
        );
        const totalByBatch = new Map<string, number>(
          totalByBatchRes.rows.map((row) => [String(row.batch_id), Number(row.cnt)]),
        );
        const lockedBatchTasks = await q(
          `SELECT request_id, batch_id, state
           FROM ${this.table("collector_task")}
           WHERE batch_id = ANY($1::uuid[])
           ORDER BY request_id ASC
           FOR UPDATE SKIP LOCKED`,
          [candidateBatchIds],
        );
        const lockedCountByBatch = new Map<string, number>();
        const collectedBatches = new Set<string>();
        for (const row of lockedBatchTasks.rows) {
          const bId = String(row.batch_id);
          lockedCountByBatch.set(bId, (lockedCountByBatch.get(bId) ?? 0) + 1);
          if (String(row.state) === "collected") collectedBatches.add(bId);
        }
        const safeBatchIds: string[] = [];
        const newlySkipped: string[] = [];
        for (const bId of candidateBatchIds) {
          const total = totalByBatch.get(bId) ?? 0;
          const locked = lockedCountByBatch.get(bId) ?? 0;
          if (locked < total || collectedBatches.has(bId)) {
            newlySkipped.push(bId);
          } else {
            safeBatchIds.push(bId);
          }
        }
        if (safeBatchIds.length > 0) {
          await q(
            `DELETE FROM ${this.table("collector_page")} p
             WHERE p.batch_id = ANY($1::uuid[])
               AND p.expires_at <= $2
               AND NOT EXISTS (
                 SELECT 1 FROM ${this.table("collector_task")} t
                 WHERE t.batch_id = p.batch_id AND t.state = 'collected'
               )`,
            [safeBatchIds, now],
          );
        }
        return { candidateCount: candidateBatchIds.length, newlySkipped };
      });
      if (pageBatchOutcome.candidateCount === 0) break;
      skippedPageBatches.push(...pageBatchOutcome.newlySkipped);
      if (pageBatchOutcome.candidateCount < CollectorLedger.RECONCILE_BATCH_SIZE) break;
    }

    return totalAttempts;
  }

  /**
   * 仅清理 30 天前已完成对账、已消费、已进入终态的历史采集明细。
   * 未对账（finished_at/reconciled_at 为空、额度未结算）、未消费（collected/pending）、未解决（queued/dispatched/deferred）记录一律保留。
   */
  async pruneTerminalRecords(
    now: Date,
    retentionDays = 30,
  ): Promise<{ tasks: number; results: number; items: number; handles: number; pages: number }> {
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
    return this.inTransaction(async (q) => {
      const eligible = await q(
        `SELECT t.request_id, t.batch_id
         FROM ${this.table("collector_task")} t
         WHERE t.state IN ('applied', 'expired', 'failed')
           AND t.updated_at < $1
           AND t.deadline < $1
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_attempt")} a
             WHERE a.request_id = t.request_id
               AND (a.finished_at IS NULL OR a.reconciled_at IS NULL OR a.reconciled_at >= $1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_attempt")} a
             JOIN ${this.table("collector_quota_handle")} h ON h.attempt_id = a.attempt_id
             WHERE a.request_id = t.request_id
               AND (h.settled = false OR h.settled_at IS NULL OR h.settled_at >= $1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_result")} r
             WHERE r.request_id = t.request_id
               AND (r.state = 'collected' OR r.updated_at >= $1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_consumption_item")} ci
             WHERE ci.request_id = t.request_id
               AND (
                 ci.status = 'pending'
                 OR ci.created_at >= $1
                 OR (ci.completed_at IS NOT NULL AND ci.completed_at >= $1)
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_task")} t2
             WHERE t2.batch_id = t.batch_id
               AND (t2.state NOT IN ('applied', 'expired', 'failed') OR t2.updated_at >= $1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_page")} p
             WHERE p.batch_id = t.batch_id AND p.expires_at >= $1
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_due_poll_pair")} dp
             WHERE (dp.primary_request_id = t.request_id OR dp.fallback_request_id = t.request_id)
               AND (dp.consumed = false OR dp.updated_at >= $1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${this.table("collector_recovery_task")} rt
             WHERE (rt.source_request_id = t.request_id OR rt.recovery_request_id = t.request_id)
               AND (rt.status = 'pending' OR rt.updated_at >= $1)
           )`,
        [cutoff],
      );
      const requestIds = eligible.rows.map((row) => String(row.request_id));
      const batchIds = [...new Set(eligible.rows.map((row) => String(row.batch_id)))];
      let items = 0;
      let results = 0;
      let handles = 0;
      let pages = 0;
      let tasks = 0;
      if (requestIds.length > 0) {
        await q(
          `DELETE FROM ${this.table("collector_due_poll_pair")}
           WHERE primary_request_id = ANY($1::uuid[]) OR fallback_request_id = ANY($1::uuid[])`,
          [requestIds],
        );
        const delItems = await q(
          `DELETE FROM ${this.table("collector_consumption_item")} WHERE request_id = ANY($1::uuid[])`,
          [requestIds],
        );
        items = delItems.rowCount ?? 0;
        const delHandles = await q(
          `DELETE FROM ${this.table("collector_quota_handle")} h
           USING ${this.table("collector_attempt")} a
           WHERE h.attempt_id = a.attempt_id
             AND a.request_id = ANY($1::uuid[])
             AND h.settled = true`,
          [requestIds],
        );
        handles = delHandles.rowCount ?? 0;
        const delResults = await q(
          `DELETE FROM ${this.table("collector_result")}
           WHERE request_id = ANY($1::uuid[]) AND state IN ('applied', 'expired', 'discarded')`,
          [requestIds],
        );
        results = delResults.rowCount ?? 0;
        if (batchIds.length > 0) {
          const delPages = await q(
            `DELETE FROM ${this.table("collector_page")}
             WHERE batch_id = ANY($1::uuid[]) AND expires_at < $2`,
            [batchIds, cutoff],
          );
          pages = delPages.rowCount ?? 0;
        }
        const delTasks = await q(
          `DELETE FROM ${this.table("collector_task")} WHERE request_id = ANY($1::uuid[])`,
          [requestIds],
        );
        tasks = delTasks.rowCount ?? 0;
      }
      const delOrphanHandles = await q(
        `DELETE FROM ${this.table("collector_quota_handle")}
         WHERE attempt_id IS NULL AND settled = true AND settled_at < $1 AND created_at < $1`,
        [cutoff],
      );
      handles += delOrphanHandles.rowCount ?? 0;
      await q(
        `DELETE FROM ${this.table("collector_recovery_task")}
         WHERE status IN ('recovered', 'closed', 'expired')
           AND updated_at < $1
           AND (closed_at IS NULL OR closed_at < $1)`,
        [cutoff],
      );
      return { tasks, results, items, handles, pages };
    });
  }
}
