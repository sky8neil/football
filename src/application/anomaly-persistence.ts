import { AnomalyStatus, SCHEMA_VERSION, type AnomalyType } from "../domain/enums.js";
import { internalError } from "../domain/errors.js";
import { newUuid } from "../domain/ids.js";
import type { Anomaly, AnomalyReviewState } from "../domain/types.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import { assertValidServerNow } from "./period-finalize.js";

export const MATCH_REVIEW_COOLDOWN_MS = 15 * 60_000;
const MAX_RECENT_REVIEW_EVENTS = 32;

export interface MatchReviewUpdateInput {
  reason: string;
  checkedAt: Date;
  eventId?: string | null;
  provider?: string | null;
}

export interface MatchReviewUpdateResult {
  first_seen_at: Date;
  last_checked_at: Date;
  next_review_at: Date | null;
  consecutive_same_reason: number;
  last_review_reason: string;
  last_review_event_id: string | null;
  recent_review_event_ids: string[];
  review_by_provider?: Record<string, AnomalyReviewState>;
  duplicate: boolean;
  out_of_order?: boolean;
}

export interface MatchReviewEligibility {
  eligible: boolean;
  nextReviewAt: Date | null;
}

function toValidDate(value: unknown): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return null;
}

function appendEventId(existing: readonly string[] | undefined, eventId: string | null): string[] {
  const base = Array.isArray(existing) ? existing.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
  if (eventId === null) return base.slice(-MAX_RECENT_REVIEW_EVENTS);
  const filtered = base.filter((id) => id !== eventId);
  filtered.push(eventId);
  return filtered.slice(-MAX_RECENT_REVIEW_EVENTS);
}

/**
 * 纯函数：计算单场阻塞异常的复核状态更新。
 * - first_seen_at 在重复/持续事件中保持不可变。
 * - 按 eventId 幂等（保留最近 32 条事件 ID）：重复事件不递增计数、不刷新时间戳。
 * - 乱序旧事件（checkedAt < existing.last_checked_at）不覆盖更新状态。
 * - 指定 provider 时按 review_by_provider[provider] 独立隔离计数和冷却。
 * - 原因变化时重置 consecutive_same_reason = 1 且 next_review_at = null。
 * - 同原因连续第 1 次保持正常节奏 (next_review_at = null)。
 * - 同原因连续 >= 2 次从实际完成时间起冷却 15 分钟；冷却期内重复失败不滚动延期。
 * - 配额延期 / 网络错误 / 未执行不得调用此函数。
 */
export function computeMatchReviewUpdate(
  existing: Anomaly | null,
  input: MatchReviewUpdateInput,
): MatchReviewUpdateResult {
  assertValidServerNow(input.checkedAt);
  const eventId = typeof input.eventId === "string" && input.eventId.length > 0
    ? input.eventId
    : null;
  const provider = typeof input.provider === "string" && input.provider.trim().length > 0
    ? input.provider.trim()
    : null;
  const existingMap: Record<string, AnomalyReviewState> = existing?.review_by_provider !== undefined
    ? { ...existing.review_by_provider }
    : {};
  const priorProviderState = provider !== null ? existingMap[provider] ?? null : null;

  const firstSeenAt = existing !== null
    ? (toValidDate(existing.first_seen_at) ?? input.checkedAt)
    : input.checkedAt;
  const scopeFirstSeenAt = priorProviderState !== null
    ? (toValidDate(priorProviderState.first_seen_at) ?? input.checkedAt)
    : (provider !== null ? input.checkedAt : firstSeenAt);
  const scopeLastChecked = priorProviderState !== null
    ? toValidDate(priorProviderState.last_checked_at)
    : (provider !== null ? null : (existing !== null ? toValidDate(existing.last_checked_at) : null));
  const scopeNextReview = priorProviderState !== null
    ? toValidDate(priorProviderState.next_review_at)
    : (provider !== null ? null : (existing !== null ? toValidDate(existing.next_review_at) : null));
  const scopeReason = priorProviderState !== null
    ? priorProviderState.last_review_reason
    : (provider !== null ? null : (existing?.last_review_reason ?? null));
  const scopeLastEventId = priorProviderState !== null
    ? priorProviderState.last_review_event_id
    : (provider !== null ? null : (existing?.last_review_event_id ?? null));
  const scopeRecentIds = priorProviderState !== null
    ? appendEventId(priorProviderState.recent_review_event_ids, priorProviderState.last_review_event_id)
    : (provider !== null ? [] : appendEventId(existing?.recent_review_event_ids, existing?.last_review_event_id ?? null));
  const scopePrevCount = priorProviderState !== null
    ? (Number.isFinite(priorProviderState.consecutive_same_reason) ? Math.max(0, Math.floor(priorProviderState.consecutive_same_reason)) : 0)
    : (provider !== null
      ? 0
      : (typeof existing?.consecutive_same_reason === "number" && Number.isFinite(existing.consecutive_same_reason)
        ? Math.max(0, Math.floor(existing.consecutive_same_reason))
        : 0));

  const isDuplicateEvent = eventId !== null && (
    scopeLastEventId === eventId
    || scopeRecentIds.includes(eventId)
  );
  if (existing !== null && isDuplicateEvent) {
    return {
      first_seen_at: firstSeenAt,
      last_checked_at: scopeLastChecked ?? toValidDate(existing.last_checked_at) ?? toValidDate(existing.last_seen_at) ?? input.checkedAt,
      next_review_at: scopeNextReview,
      consecutive_same_reason: scopePrevCount > 0 ? scopePrevCount : 1,
      last_review_reason: typeof scopeReason === "string" ? scopeReason : input.reason,
      last_review_event_id: scopeLastEventId,
      recent_review_event_ids: scopeRecentIds,
      ...(provider !== null ? { review_by_provider: existingMap } : {}),
      duplicate: true,
    };
  }

  // Reject out-of-order older review events so they never overwrite newer review state.
  if (
    existing !== null
    && existing.status === AnomalyStatus.Open
    && scopeLastChecked !== null
    && input.checkedAt.getTime() < scopeLastChecked.getTime()
  ) {
    return {
      first_seen_at: firstSeenAt,
      last_checked_at: scopeLastChecked,
      next_review_at: scopeNextReview,
      consecutive_same_reason: scopePrevCount > 0 ? scopePrevCount : 1,
      last_review_reason: typeof scopeReason === "string" ? scopeReason : input.reason,
      last_review_event_id: scopeLastEventId,
      recent_review_event_ids: appendEventId(scopeRecentIds, eventId),
      ...(provider !== null ? { review_by_provider: existingMap } : {}),
      duplicate: true,
      out_of_order: true,
    };
  }

  const isOpenSameReason =
    existing !== null &&
    existing.status === AnomalyStatus.Open &&
    scopeReason === input.reason;

  const consecutive = isOpenSameReason ? scopePrevCount + 1 : 1;
  const nextReviewAt = consecutive >= 2
    ? (
        isOpenSameReason && scopeNextReview !== null && scopeNextReview.getTime() > input.checkedAt.getTime()
          ? scopeNextReview
          : new Date(input.checkedAt.getTime() + MATCH_REVIEW_COOLDOWN_MS)
      )
    : null;
  const updatedRecentIds = appendEventId(scopeRecentIds, eventId);

  if (provider !== null) {
    existingMap[provider] = {
      provider,
      first_seen_at: scopeFirstSeenAt,
      last_checked_at: input.checkedAt,
      next_review_at: nextReviewAt,
      consecutive_same_reason: consecutive,
      last_review_reason: input.reason,
      last_review_event_id: eventId,
      recent_review_event_ids: updatedRecentIds,
    };
  }

  const providerStates = Object.values(existingMap);
  const aggregateLastChecked = provider !== null && existing !== null
    ? (() => {
        const prev = toValidDate(existing.last_checked_at);
        return prev !== null && prev.getTime() > input.checkedAt.getTime() ? prev : input.checkedAt;
      })()
    : input.checkedAt;
  const aggregateNextReview = provider !== null && providerStates.length > 1
    ? (providerStates.every((st) => st.next_review_at !== null)
      ? new Date(Math.min(...providerStates.map((st) => toValidDate(st.next_review_at)!.getTime())))
      : null)
    : nextReviewAt;

  return {
    first_seen_at: firstSeenAt,
    last_checked_at: aggregateLastChecked,
    next_review_at: aggregateNextReview,
    consecutive_same_reason: consecutive,
    last_review_reason: input.reason,
    last_review_event_id: eventId,
    recent_review_event_ids: updatedRecentIds,
    ...(provider !== null ? { review_by_provider: existingMap } : {}),
    duplicate: false,
  };
}

/**
 * 判断比赛在 now 时刻是否具备主动复核资格。
 * - 无 next_review_at 的旧异常视为立即到期（eligible: true）。
 * - 若传入 provider 且存在 review_by_provider，仅检查该来源的冷却状态，避免单源坏分阻塞其他来源。
 * - 任一适用的 open + blocking 异常的 next_review_at > now 时返回 eligible: false 及最晚到期时间。
 */
export function isMatchReviewEligible(
  anomalies: readonly Anomaly[],
  now: Date,
  provider?: string | null,
): MatchReviewEligibility {
  const nowMs = now.getTime();
  const normalizedProvider = typeof provider === "string" && provider.trim().length > 0 ? provider.trim() : null;
  let latestFutureMs: number | null = null;
  for (const anomaly of anomalies) {
    if (anomaly.status !== AnomalyStatus.Open || anomaly.blocking !== true) continue;
    let nextReview: Date | null;
    if (normalizedProvider !== null && anomaly.review_by_provider !== undefined) {
      const providerState = anomaly.review_by_provider[normalizedProvider];
      nextReview = providerState === undefined ? null : toValidDate(providerState.next_review_at);
    } else {
      nextReview = toValidDate(anomaly.next_review_at);
    }
    if (nextReview === null) continue;
    const nextMs = nextReview.getTime();
    if (nextMs > nowMs && (latestFutureMs === null || nextMs > latestFutureMs)) {
      latestFutureMs = nextMs;
    }
  }
  if (latestFutureMs !== null) {
    return { eligible: false, nextReviewAt: new Date(latestFutureMs) };
  }
  return { eligible: true, nextReviewAt: null };
}

export interface PersistableAnomalyDecision {
  open: boolean;
  blocking: boolean;
  review?: MatchReviewUpdateInput;
  resolve?: {
    resolution: string;
    resolvedAt: Date;
  };
}

export type AnomalyPersistenceResult =
  | { kind: "created" | "updated" | "resolved"; anomaly: Anomaly }
  | { kind: "unchanged"; anomaly: Anomaly | null };

function requireAnomalies(repo: Pick<UnitOfWork, "anomalies">): NonNullable<UnitOfWork["anomalies"]> {
  if (repo.anomalies === undefined) {
    throw internalError("anomalies repository port 未配置");
  }
  return repo.anomalies;
}

/** 将 33.x 的确定性决策写入已有事务；同一 match/type 只维护一条记录。 */
export async function persistAnomalyInTransaction(
  tx: Pick<UnitOfWork, "anomalies">,
  matchId: string,
  type: AnomalyType,
  decision: PersistableAnomalyDecision,
  details: Record<string, unknown>,
  serverNow: Date,
): Promise<AnomalyPersistenceResult> {
  assertValidServerNow(serverNow);
  const anomalyKey = `${matchId}:${type}`;
  const anomalies = requireAnomalies(tx);
  const existing = await anomalies.findByKey(anomalyKey);

  if (decision.open) {
    const review = decision.review !== undefined
      ? computeMatchReviewUpdate(existing, decision.review)
      : null;

    if (existing === null) {
      const created: Anomaly = {
        schema_version: SCHEMA_VERSION,
        anomaly_id: newUuid(),
        anomaly_key: anomalyKey,
        match_id: matchId,
        type,
        blocking: decision.blocking,
        status: AnomalyStatus.Open,
        first_seen_at: review?.first_seen_at ?? serverNow,
        last_seen_at: serverNow,
        occurrence_count: 1,
        details,
        resolved_at: null,
        resolution: null,
        ...(review === null ? {} : {
          last_checked_at: review.last_checked_at,
          next_review_at: review.next_review_at,
          consecutive_same_reason: review.consecutive_same_reason,
          last_review_reason: review.last_review_reason,
          last_review_event_id: review.last_review_event_id,
          recent_review_event_ids: review.recent_review_event_ids,
          ...(review.review_by_provider === undefined ? {} : { review_by_provider: review.review_by_provider }),
        }),
      };
      await anomalies.insert(created);
      return { kind: "created", anomaly: created };
    }

    if (review?.duplicate) {
      return { kind: "unchanged", anomaly: existing };
    }

    const updated: Anomaly = {
      ...existing,
      blocking: decision.blocking,
      status: AnomalyStatus.Open,
      first_seen_at: review?.first_seen_at ?? existing.first_seen_at,
      last_seen_at: serverNow,
      occurrence_count: existing.occurrence_count + 1,
      details,
      resolved_at: null,
      resolution: null,
      ...(review === null ? {} : {
        last_checked_at: review.last_checked_at,
        next_review_at: review.next_review_at,
        consecutive_same_reason: review.consecutive_same_reason,
        last_review_reason: review.last_review_reason,
        last_review_event_id: review.last_review_event_id,
        recent_review_event_ids: review.recent_review_event_ids,
        ...(review.review_by_provider === undefined ? {} : { review_by_provider: review.review_by_provider }),
      }),
    };
    await anomalies.update(updated);
    return { kind: "updated", anomaly: updated };
  }

  if (existing === null || decision.resolve === undefined || existing.status === AnomalyStatus.Resolved) {
    return { kind: "unchanged", anomaly: existing };
  }

  const hasReviewFields =
    existing.last_checked_at !== undefined ||
    existing.next_review_at !== undefined ||
    existing.consecutive_same_reason !== undefined ||
    existing.last_review_reason !== undefined ||
    existing.last_review_event_id !== undefined ||
    existing.review_by_provider !== undefined;

  const resolved: Anomaly = {
    ...existing,
    status: AnomalyStatus.Resolved,
    resolved_at: decision.resolve.resolvedAt,
    resolution: decision.resolve.resolution,
    ...(hasReviewFields ? {
      last_checked_at: decision.resolve.resolvedAt,
      next_review_at: null,
      consecutive_same_reason: 0,
      last_review_reason: null,
      last_review_event_id: null,
      recent_review_event_ids: [],
      ...(existing.review_by_provider === undefined ? {} : { review_by_provider: {} }),
    } : {}),
  };
  await anomalies.update(resolved);
  return { kind: "resolved", anomaly: resolved };
}

/** 将 33.x 的确定性决策写入 anomalies；同一 match/type 只维护一条记录。 */
export class AnomalyPersistenceService {
  constructor(private readonly repo: AppRepository) {}

  async persist(
    matchId: string,
    type: AnomalyType,
    decision: PersistableAnomalyDecision,
    details: Record<string, unknown>,
    serverNow: Date,
  ): Promise<AnomalyPersistenceResult> {
    assertValidServerNow(serverNow);
    return this.repo.withTransaction((tx) =>
      persistAnomalyInTransaction(tx, matchId, type, decision, details, serverNow),
    );
  }
}
