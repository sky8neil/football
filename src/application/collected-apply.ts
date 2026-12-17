import { AsyncLocalStorage } from "node:async_hooks";
import { internalError } from "../domain/errors.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import {
  CollectorResultExpiredError,
  activeCollectorContext,
  attachCollectorReceiptToArray,
  buildChildCollectorContext,
  readCollectorReceiptFromList,
  recordEmptyCollectorReceipt,
  recordSkippedCollectorTarget,
  runWithCollectorContext,
  type CollectorDispatchContext,
  type CollectorDuePollPair,
  type CollectorLedger,
  type CollectorReceiptRef,
  type CollectorSkippedTargetRef,
  type CollectorSyncContext,
  type CollectorSyncSourcePurpose,
  type CollectorSyncWindow,
  type ConsumptionItemOutcome,
  type DuePollGroupTarget,
} from "../provider/collector-ledger.js";
import type { ApiFootballFixture } from "../provider/types.js";

export {
  CollectorResultExpiredError,
  activeCollectorContext,
  attachCollectorReceiptToArray,
  buildChildCollectorContext,
  readCollectorReceiptFromList,
  recordEmptyCollectorReceipt,
  recordSkippedCollectorTarget,
  runWithCollectorContext,
  type CollectorDispatchContext,
  type CollectorDuePollPair,
  type CollectorReceiptRef,
  type CollectorSkippedTargetRef,
  type CollectorSyncContext,
  type CollectorSyncSourcePurpose,
  type CollectorSyncWindow,
  type DuePollGroupTarget,
};

export interface CollectorReceipt {
  sync_context?: CollectorSyncContext;
  request_id: string;
  attempt_id: string;
  job: string;
  observed_at?: string;
  cache_state?: "collected" | "applied";
}

interface CollectedTxState {
  repo: AppRepository;
  afterCommit: Array<() => Promise<void>>;
}

const collectedRepository = new AsyncLocalStorage<CollectedTxState>();
let installedLedger: CollectorLedger | null = null;

export function installCollectedResultLedger(ledger: CollectorLedger | null): void {
  installedLedger = ledger;
}

export function installedCollectedResultLedger(): CollectorLedger | null {
  return installedLedger;
}

/** 采集事务内返回同一会话上的仓储，否则返回服务自己的仓储。 */
export function activeCollectedRepository(fallback: AppRepository): AppRepository {
  return collectedRepository.getStore()?.repo ?? fallback;
}

export function insideCollectedTransaction(): boolean {
  return collectedRepository.getStore() !== undefined;
}

/**
 * 登记提交后动作：在当前外层事务提交后再执行（如 7B follow-up 消费与通知）。
 * 若外层事务回滚，已登记的动作绝不执行；若不在事务中则立即执行。
 */
export async function scheduleAfterCollectedCommit(fn: () => Promise<void>): Promise<void> {
  const store = collectedRepository.getStore();
  if (store !== undefined) {
    store.afterCommit.push(fn);
    return;
  }
  await fn();
}

/**
 * 在单一事务边界内执行工作，并在事务成功提交后才运行 afterCommit 回调。
 */
export async function runWithTransactionScope<T>(
  repo: Pick<AppRepository, "withTransaction">,
  work: (txRepo: AppRepository) => Promise<T>,
): Promise<T> {
  const existing = collectedRepository.getStore();
  if (existing !== undefined) {
    return work(existing.repo);
  }
  const afterCommit: Array<() => Promise<void>> = [];
  const value = await repo.withTransaction(async (tx) => {
    const txRepo = tx as AppRepository;
    return collectedRepository.run({ repo: txRepo, afterCommit }, () => work(txRepo));
  });
  for (const hook of afterCommit) {
    await hook();
  }
  return value;
}

export function readCollectorReceipt(value: unknown): CollectorReceipt | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const receipt = (value as { collector_receipt?: unknown }).collector_receipt;
  if (receipt === null || typeof receipt !== "object") return undefined;
  const row = receipt as {
    request_id?: unknown;
    attempt_id?: unknown;
    job?: unknown;
    observed_at?: unknown;
    cache_state?: unknown;
    sync_context?: CollectorSyncContext;
  };
  if (typeof row.request_id !== "string" || row.request_id.length === 0) return undefined;
  if (typeof row.attempt_id !== "string" || row.attempt_id.length === 0) return undefined;
  if (typeof row.job !== "string" || row.job.length === 0) return undefined;
  return {
    ...(row.sync_context === undefined ? {} : { sync_context: row.sync_context }),
    request_id: row.request_id,
    attempt_id: row.attempt_id,
    job: row.job,
    ...(typeof row.observed_at === "string" && row.observed_at.length > 0 ? { observed_at: row.observed_at } : {}),
    ...(row.cache_state === "collected" || row.cache_state === "applied" ? { cache_state: row.cache_state } : {}),
  };
}

export function repositoryTransactionQuery(repo: UnitOfWork): import("../infrastructure/postgres-schema.js").PostgresQueryFn | null {
  const candidate = repo as { transactionQuery?: () => import("../infrastructure/postgres-schema.js").PostgresQueryFn | null };
  return typeof candidate.transactionQuery === "function" ? candidate.transactionQuery() : null;
}

/**
 * 在业务事务开头锁定采集结果。过期或作废时不执行 work，并提交状态更新。
 * 缺少回执或查询器时拒绝写入。提交前若 clock_timestamp() 超限则回滚业务并以独立短事务 CAS 同步过期。
 */
export async function runCollectedGroup<T>(
  repo: AppRepository,
  ledger: CollectorLedger,
  receipt: CollectorReceipt,
  now: Date,
  work: () => Promise<T>,
): Promise<{ status: "applied"; value: T } | { status: "expired" | "discarded" | "rejected" | "applied" }> {
  let outcome: { status: "applied"; value: T } | { status: "expired" | "discarded" | "rejected" | "applied" } = {
    status: "rejected",
  };
  const afterCommit: Array<() => Promise<void>> = [];
  let ran = false;
  try {
    await repo.withTransaction(async (tx) => {
      const query = repositoryTransactionQuery(tx);
      if (query === null) throw internalError("采集回执缺少同事务查询");
      const txRepo = tx as AppRepository;
      let value!: T;
      const status = await ledger.applyCollectedResult(query, {
        requestId: receipt.request_id,
        attemptId: receipt.attempt_id,
        now,
      }, async () => {
        value = await collectedRepository.run({ repo: txRepo, afterCommit }, work);
        ran = true;
      });
      if (!ran) {
        outcome = { status: status === "applied" ? "applied" : status === "expired" || status === "discarded" ? status : "rejected" };
        return;
      }
      outcome = { status: "applied", value };
    });
  } catch (error) {
    if (error instanceof CollectorResultExpiredError) {
      if (typeof ledger.expireCollectedResult === "function") {
        await ledger.expireCollectedResult(receipt.request_id, receipt.attempt_id, now);
      }
      return { status: "expired" };
    }
    throw error;
  }
  if (ran) {
    for (const hook of afterCommit) {
      await hook();
    }
  }
  return outcome;
}

export async function runCollectedItemTransaction<T>(
  repo: AppRepository,
  ledger: CollectorLedger,
  receipts: ReadonlyArray<{
    requestId: string;
    attemptId: string;
    consumer: "due_match_poll" | "fixture_sync";
    targetId: string;
    canonicalMatchId?: string | null;
  }>,
  now: Date,
  work: (validated: ReadonlyMap<string, {
    status: "collected" | "applied" | "expired" | "discarded" | "rejected";
    observedAt: Date | null;
  }>) => Promise<{
    value: T;
    outcomes: ReadonlyMap<string, ConsumptionItemOutcome>;
  }>,
  duePollPairs?: ReadonlyArray<{ pollBatchId: string; canonicalMatchId: string }>,
): Promise<{
  value?: T;
  statuses: ReadonlyMap<string, "collected" | "applied" | "expired" | "discarded" | "rejected">;
}> {
  const afterCommit: Array<() => Promise<void>> = [];
  let resultValue: T | undefined;
  let statuses: ReadonlyMap<string, "collected" | "applied" | "expired" | "discarded" | "rejected"> = new Map();
  let hadResult = false;
  try {
    await repo.withTransaction(async (tx) => {
      const query = repositoryTransactionQuery(tx);
      if (query === null) throw internalError("采集回执缺少同事务查询");
      const txRepo = tx as AppRepository;
      statuses = await ledger.applyCollectedItemsTransaction(
        query,
        {
          receipts,
          ...(duePollPairs === undefined || duePollPairs.length === 0 ? {} : { duePollPairs }),
          now,
        },
        async (validated) => {
          const ran = await collectedRepository.run({ repo: txRepo, afterCommit }, () => work(validated));
          resultValue = ran.value;
          hadResult = true;
          return ran.outcomes;
        },
      );
    });
  } catch (error) {
    if (error instanceof CollectorResultExpiredError) {
      for (const expired of error.receipts) {
        await ledger.expireCollectedResult(expired.requestId, expired.attemptId, now);
      }
      const expiredMap = new Map<string, "collected" | "applied" | "expired" | "discarded" | "rejected">();
      for (const r of receipts) {
        expiredMap.set(`${r.requestId}|${r.attemptId}`, "expired");
      }
      return { statuses: expiredMap };
    }
    throw error;
  }
  if (hadResult) {
    for (const hook of afterCommit) {
      await hook();
    }
  }
  return hadResult ? { value: resultValue as T, statuses } : { statuses };
}

export function receiptFromFixture(fixture: ApiFootballFixture | null | undefined): CollectorReceipt | undefined {
  return readCollectorReceipt(fixture);
}

const OBSERVED_RECEIPT_META = Symbol.for("football.observed_receipt_meta");

export interface ObservedReceiptMeta {
  receipt?: CollectorReceipt;
  empty_payload?: boolean;
}

export function attachObservedReceiptMeta<T extends object>(value: T, meta: ObservedReceiptMeta): T {
  Object.defineProperty(value, OBSERVED_RECEIPT_META, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return value;
}

export function readObservedReceiptMeta(value: unknown): ObservedReceiptMeta {
  if (value === null || typeof value !== "object") return {};
  const direct = (value as Record<symbol, unknown>)[OBSERVED_RECEIPT_META] as ObservedReceiptMeta | undefined;
  const rawReceipt = readCollectorReceipt((value as { raw?: unknown }).raw) ?? readCollectorReceipt(value);
  if (direct !== undefined) {
    const resolvedReceipt = direct.receipt ?? rawReceipt;
    return {
      ...(resolvedReceipt === undefined ? {} : { receipt: resolvedReceipt }),
      ...(direct.empty_payload === undefined ? {} : { empty_payload: direct.empty_payload }),
    };
  }
  return rawReceipt === undefined ? {} : { receipt: rawReceipt };
}
