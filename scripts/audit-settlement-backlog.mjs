#!/usr/bin/env node
/**
 * R5-02 / RV-02 只读结算积压审计工具。
 *
 * 按有效 match_id 对 finished+waiting 集合 W 与 open+blocking 异常集合 B 做全外连接，
 * 产出 W∩B、仅 W、仅 B、无法映射与异常坏记录明细 JSON 到 stdout。
 * 严格只读：不初始化定时器、不调用任何写接口。
 */

const MINUTE_MS = 60_000;
const OVER_30M_MINUTES = 30;
const DEFAULT_PAGE_SIZE = 200;
const DEFAULT_MAX_PAGES = 100;

function toDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return null;
}

function resolveAnomalyType(anomaly) {
  if (typeof anomaly?.type === "string" && anomaly.type.length > 0) return anomaly.type;
  if (typeof anomaly?.anomaly_type === "string" && anomaly.anomaly_type.length > 0) return anomaly.anomaly_type;
  return null;
}

function resolveEffectiveMatchId(rawMatchId, matchesById) {
  if (typeof rawMatchId !== "string" || rawMatchId.length === 0) return { matchId: null, reason: "missing_match_id" };
  let current = rawMatchId;
  const visited = new Set([current]);
  for (let hop = 0; hop < 16; hop += 1) {
    const row = matchesById.get(current);
    if (!row) return { matchId: null, reason: "match_not_found" };
    const next = row.superseded_by;
    if (next == null || next === "") return { matchId: current, reason: null };
    if (visited.has(next)) return { matchId: null, reason: "superseded_cycle" };
    visited.add(next);
    current = next;
  }
  return { matchId: null, reason: "superseded_depth_exceeded" };
}

function waitingAge(match, asOfMs) {
  const finishDetected = toDate(match.finish_detected_at);
  if (finishDetected !== null) {
    return {
      minutes: Math.max(0, Math.floor((asOfMs - finishDetected.getTime()) / MINUTE_MS)),
      source: "finish_detected_at",
    };
  }
  const updatedAt = toDate(match.updated_at);
  if (updatedAt !== null) {
    return {
      minutes: Math.max(0, Math.floor((asOfMs - updatedAt.getTime()) / MINUTE_MS)),
      source: "updated_at_fallback",
    };
  }
  return { minutes: null, source: null };
}

function extractExternalIds(match, extraExternalIds) {
  const fromExtra = extraExternalIds && match?.match_id ? extraExternalIds.get(match.match_id) : undefined;
  if (Array.isArray(fromExtra) && fromExtra.length > 0) return fromExtra;
  const ids = [];
  if (typeof match?.provider_match_id === "string" && match.provider_match_id.length > 0) {
    ids.push(match.provider_match_id);
  }
  if (Array.isArray(match?.external_ids)) {
    for (const id of match.external_ids) {
      if (typeof id === "string" && id.length > 0 && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/**
 * 纯函数审计入口，供单测与 CLI 复用。
 * @param {{
 *   matches: Iterable<Record<string, any>>;
 *   anomalies: Iterable<Record<string, any>>;
 *   asOf: Date;
 *   externalIds?: Map<string, string[]>;
 *   mappingDetails?: Map<string, Array<{ raw_match_id: string; effective_match_id: string; provider: string | null; provider_match_id: string }>>;
 *   waitingTruncated?: boolean;
 *   anomaliesTruncated?: boolean;
 *   snapshotMode?: string;
 * }} input
 */
export function auditSettlementBacklog(input) {
  const asOfDate = toDate(input.asOf) ?? new Date();
  const asOfMs = asOfDate.getTime();
  const externalIdsMap = input.externalIds instanceof Map ? input.externalIds : null;
  const mappingDetailsMap = input.mappingDetails instanceof Map ? input.mappingDetails : null;

  const matchesById = new Map();
  for (const row of input.matches ?? []) {
    if (row && typeof row.match_id === "string" && !matchesById.has(row.match_id)) {
      matchesById.set(row.match_id, row);
    }
  }

  const waitingByEffectiveId = new Map();
  for (const row of matchesById.values()) {
    if (row.superseded_by != null && row.superseded_by !== "") continue;
    if (row.match_status === "finished" && row.settlement_status === "waiting") {
      waitingByEffectiveId.set(row.match_id, row);
    }
  }

  const anomaliesById = new Map();
  const badRecords = [];
  const unmapped = [];
  for (const anomaly of input.anomalies ?? []) {
    if (!anomaly || anomaly.status !== "open" || anomaly.blocking !== true) continue;
    const anomalyType = resolveAnomalyType(anomaly);
    if (typeof anomaly.anomaly_id !== "string" || anomaly.anomaly_id.length === 0) {
      badRecords.push({
        anomaly_id: null,
        raw_match_id: anomaly.match_id ?? null,
        anomaly_type: anomalyType,
        reason: "missing_anomaly_id",
        first_seen_at: toDate(anomaly.first_seen_at ?? anomaly.created_at)?.toISOString() ?? null,
        last_seen_at: toDate(anomaly.last_seen_at ?? anomaly.updated_at)?.toISOString() ?? null,
      });
      continue;
    }
    if (anomaliesById.has(anomaly.anomaly_id)) continue;
    anomaliesById.set(anomaly.anomaly_id, anomaly);
  }

  const blockingByEffectiveId = new Map();
  for (const anomaly of anomaliesById.values()) {
    const anomalyType = resolveAnomalyType(anomaly);
    const resolved = resolveEffectiveMatchId(anomaly.match_id, matchesById);
    if (resolved.matchId === null) {
      unmapped.push({
        anomaly_id: anomaly.anomaly_id,
        raw_match_id: anomaly.match_id ?? null,
        anomaly_type: anomalyType,
        reason: resolved.reason,
        first_seen_at: toDate(anomaly.first_seen_at ?? anomaly.created_at)?.toISOString() ?? null,
        last_seen_at: toDate(anomaly.last_seen_at ?? anomaly.updated_at)?.toISOString() ?? null,
      });
      continue;
    }
    const list = blockingByEffectiveId.get(resolved.matchId) ?? [];
    list.push({
      anomaly_id: anomaly.anomaly_id,
      anomaly_type: anomalyType,
      occurrence_count: typeof anomaly.occurrence_count === "number" ? anomaly.occurrence_count : null,
      first_seen_at: toDate(anomaly.first_seen_at ?? anomaly.created_at)?.toISOString() ?? null,
      last_seen_at: toDate(anomaly.last_seen_at ?? anomaly.updated_at)?.toISOString() ?? null,
      last_checked_at: toDate(anomaly.last_checked_at)?.toISOString() ?? null,
      next_review_at: toDate(anomaly.next_review_at)?.toISOString() ?? null,
      consecutive_same_reason: typeof anomaly.consecutive_same_reason === "number" ? anomaly.consecutive_same_reason : null,
      last_review_reason: typeof anomaly.last_review_reason === "string" ? anomaly.last_review_reason : null,
      last_review_event_id: typeof anomaly.last_review_event_id === "string" ? anomaly.last_review_event_id : null,
      ...(anomaly.review_by_provider && typeof anomaly.review_by_provider === "object"
        ? {
            review_by_provider: Object.fromEntries(
              Object.entries(anomaly.review_by_provider).map(([prov, st]) => [
                prov,
                {
                  provider: prov,
                  first_seen_at: toDate(st?.first_seen_at)?.toISOString() ?? null,
                  last_checked_at: toDate(st?.last_checked_at)?.toISOString() ?? null,
                  next_review_at: toDate(st?.next_review_at)?.toISOString() ?? null,
                  consecutive_same_reason: typeof st?.consecutive_same_reason === "number" ? st.consecutive_same_reason : null,
                  last_review_reason: typeof st?.last_review_reason === "string" ? st.last_review_reason : null,
                  last_review_event_id: typeof st?.last_review_event_id === "string" ? st.last_review_event_id : null,
                },
              ]),
            ),
          }
        : {}),
    });
    blockingByEffectiveId.set(resolved.matchId, list);
  }

  const pickLatestDate = (dates) => {
    let latest = null;
    for (const candidate of dates) {
      if (candidate !== null && (latest === null || candidate.getTime() > latest.getTime())) {
        latest = candidate;
      }
    }
    return latest;
  };

  const formatMatch = (match, anomalies, isWaiting) => {
    const age = isWaiting && match ? waitingAge(match, asOfMs) : { minutes: null, source: null };
    // T3/14.4：优先从该 match 的 open blocking 异常记录读取复核事实，其次回退到 match 字段；
    // 绝不从 last_observed_at 或 next_poll_at 推断 last_checked_at / next_review_at。
    const anomalyLastChecked = pickLatestDate(anomalies.map((a) => toDate(a.last_checked_at)));
    const matchLastChecked = toDate(match?.last_checked_at);
    const lastCheckedAt = anomalyLastChecked ?? matchLastChecked;
    const lastCheckedSource = anomalyLastChecked !== null
      ? "anomaly_review"
      : matchLastChecked !== null
        ? "match_field"
        : "unavailable";
    const anomalyNextReview = pickLatestDate(anomalies.map((a) => toDate(a.next_review_at)));
    const matchNextReview = toDate(match?.next_review_at);
    const nextReviewAt = anomalyNextReview ?? matchNextReview;
    const nextReviewSource = anomalyNextReview !== null
      ? "anomaly_review"
      : matchNextReview !== null
        ? "match_field"
        : "unavailable";
    const lastObservedAt = toDate(match?.last_observed_at ?? match?.provider_last_observed?.observed_at);
    const mappingDetails = match?.match_id && mappingDetailsMap
      ? (mappingDetailsMap.get(match.match_id) ?? [])
      : [];
    return {
      match_id: match?.match_id ?? null,
      league_id: match?.league_id ?? null,
      external_ids: extractExternalIds(match, externalIdsMap),
      mapping_details: mappingDetails,
      match_status: match?.match_status ?? null,
      settlement_status: match?.settlement_status ?? null,
      result_version: typeof match?.result_version === "number" ? match.result_version : null,
      finish_detected_at: toDate(match?.finish_detected_at)?.toISOString() ?? null,
      waiting_minutes: age.minutes,
      waiting_age_source: age.source,
      waiting_over_30m: isWaiting && age.minutes !== null && age.minutes >= OVER_30M_MINUTES,
      last_checked_at: lastCheckedAt?.toISOString() ?? null,
      last_checked_source: lastCheckedSource,
      next_review_at: nextReviewAt?.toISOString() ?? null,
      next_review_source: nextReviewSource,
      last_observed_at: lastObservedAt?.toISOString() ?? null,
      next_poll_at: toDate(match?.next_poll_at)?.toISOString() ?? null,
      control_mode: match?.control_mode ?? null,
      anomalies,
    };
  };

  const wAndB = [];
  const wOnly = [];
  const bOnly = [];
  let waitingOver30m = 0;
  let oldestWaitingMinutes = null;

  for (const [matchId, match] of waitingByEffectiveId.entries()) {
    const age = waitingAge(match, asOfMs);
    if (age.minutes !== null) {
      if (age.minutes >= OVER_30M_MINUTES) waitingOver30m += 1;
      if (oldestWaitingMinutes === null || age.minutes > oldestWaitingMinutes) {
        oldestWaitingMinutes = age.minutes;
      }
    }
    const anomalies = blockingByEffectiveId.get(matchId);
    if (anomalies && anomalies.length > 0) {
      wAndB.push(formatMatch(match, anomalies, true));
    } else {
      wOnly.push(formatMatch(match, [], true));
    }
  }

  for (const [matchId, anomalies] of blockingByEffectiveId.entries()) {
    if (waitingByEffectiveId.has(matchId)) continue;
    const match = matchesById.get(matchId) ?? null;
    bOnly.push(formatMatch(match, anomalies, false));
  }

  const fallbackRow = input.dailyFallbackState ?? null;
  const fallbackCompletedAt = toDate(fallbackRow?.completed_cycle_at);
  const fallbackScheduledAt = toDate(fallbackRow?.scheduled_at);
  const fallbackExecutedAt = toDate(fallbackRow?.last_executed_at) ?? fallbackCompletedAt;
  const asOfDay = asOfDate.toISOString().slice(0, 10);
  const completedDay = fallbackCompletedAt?.toISOString().slice(0, 10) ?? null;
  const dailyFallback = fallbackRow === null
    ? {
        status: "unavailable",
        scheduled_at: null,
        executed_at: null,
        completed_cycle_at: null,
        defer_reason: null,
        reason: "no_scheduler_state_evidence",
      }
    : {
        status: completedDay === asOfDay
          ? "completed"
          : (typeof fallbackRow.defer_reason === "string" && fallbackRow.defer_reason.length > 0
            ? "deferred"
            : fallbackExecutedAt !== null && fallbackExecutedAt.toISOString().slice(0, 10) === asOfDay
              ? "attempted"
              : "pending"),
        scheduled_at: fallbackScheduledAt?.toISOString() ?? null,
        executed_at: fallbackExecutedAt?.toISOString() ?? null,
        completed_cycle_at: fallbackCompletedAt?.toISOString() ?? null,
        defer_reason: typeof fallbackRow.defer_reason === "string" ? fallbackRow.defer_reason : null,
        reason: null,
      };

  const reasonCategoryCounts = {
    missing_field: 0,
    contradiction: 0,
    unknown: 0,
  };
  for (const anomaly of anomaliesById.values()) {
    const reason = typeof anomaly.last_review_reason === "string" ? anomaly.last_review_reason : "";
    if (reason === "missing_total" || reason === "missing_extra_time") {
      reasonCategoryCounts.missing_field += 1;
    } else if (
      reason === "inconsistent_periods" ||
      reason === "invalid_component" ||
      reason === "invalid_fulltime"
    ) {
      reasonCategoryCounts.contradiction += 1;
    } else {
      reasonCategoryCounts.unknown += 1;
    }
  }

  return {
    as_of: asOfDate.toISOString(),
    snapshot_mode: input.snapshotMode ?? "in_memory",
    note: "Read-only snapshot audit using provided records; does not reconstruct historical DB state.",
    daily_fallback: dailyFallback,
    counts: {
      finished_waiting: waitingByEffectiveId.size,
      waiting_over_30m: waitingOver30m,
      oldest_waiting_minutes: oldestWaitingMinutes,
      open_blocking_anomalies: anomaliesById.size,
      bad_anomaly_records: badRecords.length,
      w_and_b_matches: wAndB.length,
      w_only_matches: wOnly.length,
      b_only_matches: bOnly.length,
      unmapped_anomalies: unmapped.length,
    },
    reason_category_counts: reasonCategoryCounts,
    waiting_truncated: Boolean(input.waitingTruncated),
    open_blocking_anomalies_truncated: Boolean(input.anomaliesTruncated),
    w_and_b: wAndB,
    w_only: wOnly,
    b_only: bOnly,
    unmapped,
    bad_records: badRecords,
  };
}

async function paginateCollection(reader, collection, filter, options) {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const idFn = options.idFn ?? ((row) => (row && typeof row[options.idField] === "string" ? row[options.idField] : null));
  const rows = [];
  const seenIds = new Set();

  for (let page = 0; page < maxPages; page += 1) {
    const offset = page * pageSize;
    const batch = await reader.queryPage(collection, filter, {
      limit: pageSize,
      offset,
      orderBy: options.orderBy,
    });
    if (!Array.isArray(batch)) {
      throw new Error(`audit reader returned non-array page for ${collection} at offset ${offset}`);
    }
    if (batch.length === 0) {
      return { rows, truncated: false, pages: page };
    }
    let newlyAdded = 0;
    for (const row of batch) {
      const id = idFn(row);
      if (id !== null) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      rows.push(row);
      newlyAdded += 1;
    }
    if (newlyAdded === 0) {
      throw new Error(`stalled cursor while paginating ${collection} at offset ${offset}`);
    }
    if (batch.length < pageSize) {
      return { rows, truncated: false, pages: page + 1 };
    }
  }
  throw new Error(`pagination truncated for ${collection} after ${maxPages} pages`);
}

/**
 * 可注入的只读快照读取器。
 * 分页读取 W（finished+waiting）与 B（open+blocking），补查仅 B 涉及的比赛及 superseded_by 链。
 * 若发生读失败、游标停滞或分页截断，立即抛出错误，绝不返回虚假零报告。
 * @param {{
 *   queryPage: (collection: string, filter: Record<string, unknown>, options: { limit: number; offset: number; orderBy?: Array<{ field: string; direction: "asc" | "desc" }> }) => Promise<Array<Record<string, any>>>;
 *   getById: (collection: string, id: string) => Promise<Record<string, any> | null>;
 * }} reader
 * @param {Date} asOf
 * @param {{ pageSize?: number; maxPages?: number }} [options]
 */
export async function readBacklogSnapshot(reader, asOf, options = {}) {
  const waitingPage = await paginateCollection(
    reader,
    "matches",
    { match_status: "finished", settlement_status: "waiting" },
    { ...options, idField: "match_id", orderBy: [{ field: "match_id", direction: "asc" }] },
  );
  const anomaliesPage = await paginateCollection(
    reader,
    "anomalies",
    { status: "open", blocking: true },
    { ...options, idField: "anomaly_id", orderBy: [{ field: "anomaly_id", direction: "asc" }] },
  );

  const matchesById = new Map();
  for (const row of waitingPage.rows) {
    if (row && typeof row.match_id === "string" && !matchesById.has(row.match_id)) {
      matchesById.set(row.match_id, row);
    }
  }

  // 补查仅 B 涉及的比赛以及 superseded_by 链条
  const toFetch = new Set();
  for (const anomaly of anomaliesPage.rows) {
    if (anomaly && typeof anomaly.match_id === "string" && anomaly.match_id.length > 0 && !matchesById.has(anomaly.match_id)) {
      toFetch.add(anomaly.match_id);
    }
  }
  const fetchedIds = new Set();
  while (toFetch.size > 0) {
    const batch = [...toFetch];
    toFetch.clear();
    for (const id of batch) {
      if (fetchedIds.has(id) || matchesById.has(id)) continue;
      fetchedIds.add(id);
      const row = await reader.getById("matches", id);
      if (row && typeof row.match_id === "string") {
        matchesById.set(row.match_id, row);
        const next = row.superseded_by;
        if (typeof next === "string" && next.length > 0 && !matchesById.has(next) && !fetchedIds.has(next)) {
          toFetch.add(next);
        }
      }
    }
  }

  // 对 waiting 集合中的 superseded_by 链同样补查
  for (const row of waitingPage.rows) {
    let next = row?.superseded_by;
    let hops = 0;
    while (typeof next === "string" && next.length > 0 && !matchesById.has(next) && !fetchedIds.has(next) && hops < 16) {
      fetchedIds.add(next);
      const parent = await reader.getById("matches", next);
      if (!parent || typeof parent.match_id !== "string") break;
      matchesById.set(parent.match_id, parent);
      next = parent.superseded_by;
      hops += 1;
    }
  }

  // 批量分页读取有效及合并前 match_id 对应的外部映射（match_provider_mappings）
  // 任意读失败、非数组页、游标停滞或截断一律抛出，禁止吞错返回空 external_ids
  const externalIds = new Map();
  const mappingDetails = new Map();
  const seenMappingDetailKeys = new Set();
  const effectiveIds = [...matchesById.keys()];
  if (effectiveIds.length > 0) {
    const chunkSize = 100;
    for (let i = 0; i < effectiveIds.length; i += chunkSize) {
      const chunk = effectiveIds.slice(i, i + chunkSize);
      const mappingsPage = await paginateCollection(
        reader,
        "match_provider_mappings",
        { match_id: { __in: chunk } },
        {
          ...options,
          orderBy: [
            { field: "provider", direction: "asc" },
            { field: "provider_match_id", direction: "asc" },
          ],
          idFn: (row) => {
            const provider = row?.provider;
            const extId = row?.provider_match_id;
            return typeof provider === "string" && provider.length > 0 && typeof extId === "string" && extId.length > 0
              ? `${provider}:${extId}`
              : null;
          },
        },
      );
      for (const mapping of mappingsPage.rows) {
        const rawMatchId = mapping?.match_id;
        const extId = mapping?.provider_match_id;
        const provider = mapping?.provider;
        if (typeof rawMatchId !== "string" || typeof extId !== "string" || extId.length === 0) continue;
        const normalizedProvider = typeof provider === "string" && provider.length > 0 ? provider : null;
        const label = normalizedProvider !== null ? `${normalizedProvider}:${extId}` : extId;
        const resolved = resolveEffectiveMatchId(rawMatchId, matchesById);
        const targetId = resolved.matchId ?? rawMatchId;
        const list = externalIds.get(targetId) ?? [];
        if (!list.includes(label)) list.push(label);
        externalIds.set(targetId, list);
        const detailKey = `${targetId}|${rawMatchId}|${normalizedProvider ?? ""}|${extId}`;
        if (!seenMappingDetailKeys.has(detailKey)) {
          seenMappingDetailKeys.add(detailKey);
          const details = mappingDetails.get(targetId) ?? [];
          details.push({
            raw_match_id: rawMatchId,
            effective_match_id: targetId,
            provider: normalizedProvider,
            provider_match_id: extId,
          });
          mappingDetails.set(targetId, details);
        }
      }
    }
  }

  let dailyFallbackState = await reader.getById("scheduler_state", "post_finish_daily_fallback");
  const deferred = await reader.getById("scheduler_state", "post_finish_daily_fallback_deferral");
  const day = asOf.toISOString().slice(0, 10);
  if (toDate(deferred?.scheduled_at)?.toISOString().slice(0, 10) === day &&
      toDate(dailyFallbackState?.completed_cycle_at)?.toISOString().slice(0, 10) !== day &&
      toDate(deferred?.last_executed_at)?.getTime() <= asOf.getTime()) {
    dailyFallbackState = { ...dailyFallbackState, ...deferred };
  }

  return {
    matches: [...matchesById.values()],
    anomalies: anomaliesPage.rows,
    externalIds,
    mappingDetails,
    dailyFallbackState: dailyFallbackState ?? null,
    asOf,
    waitingTruncated: waitingPage.truncated,
    anomaliesTruncated: anomaliesPage.truncated,
    snapshotMode: "repeatable_read_readonly",
  };
}

export function parseAsOfArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--as-of") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("missing value for --as-of");
      }
      const parsed = new Date(next);
      if (!Number.isFinite(parsed.getTime())) throw new Error(`invalid --as-of value: ${next}`);
      return parsed;
    }
    if (arg.startsWith("--as-of=")) {
      const raw = arg.slice("--as-of=".length);
      if (!raw) throw new Error("missing value for --as-of");
      const parsed = new Date(raw);
      if (!Number.isFinite(parsed.getTime())) throw new Error(`invalid --as-of value: ${raw}`);
      return parsed;
    }
  }
  return new Date();
}

function createDocumentReaderFromDb(db, namespace, resolveCollectionName) {
  const collectionName = typeof resolveCollectionName === "function"
    ? (name) => resolveCollectionName(namespace, name)
    : (name) => `${namespace}_${name}`;
  return {
    async queryPage(collection, filter, options) {
      return db.query(collectionName(collection), filter, {
        limit: options.limit,
        offset: options.offset,
        order_bys: options.orderBy,
      });
    },
    async getById(collection, id) {
      return db.get(collectionName(collection), id);
    },
  };
}

async function main() {
  const asOf = parseAsOfArg(process.argv.slice(2));
  const databaseUrl = process.env.FOOTBALL_DATABASE_URL;
  const schema = process.env.FOOTBALL_DATABASE_SCHEMA;
  const namespace = process.env.FOOTBALL_RESOURCE_NAMESPACE;
  if (!databaseUrl || !schema || !namespace) {
    throw new Error("FOOTBALL_DATABASE_URL, FOOTBALL_DATABASE_SCHEMA, and FOOTBALL_RESOURCE_NAMESPACE are required");
  }

  const factory = await import("../dist/gateway/repository-factory.js").catch(() => {
    throw new Error("audit-settlement-backlog CLI requires built dist/ output (run npm run build first)");
  });
  const cloudbaseDbMod = await import("../dist/infrastructure/cloudbase-db.js").catch(() => {
    throw new Error("audit-settlement-backlog CLI requires built dist/infrastructure/cloudbase-db.js (run npm run build first)");
  });
  const { createPostgresPool, createPostgresDocumentDbFromPool } = factory;
  const { cloudBaseCollectionName } = cloudbaseDbMod;
  if (typeof createPostgresPool !== "function" || typeof createPostgresDocumentDbFromPool !== "function") {
    throw new Error("postgres factory exports unavailable in dist/gateway/repository-factory.js");
  }
  if (typeof cloudBaseCollectionName !== "function") {
    throw new Error("cloudBaseCollectionName export unavailable in dist/infrastructure/cloudbase-db.js");
  }

  const pool = createPostgresPool(databaseUrl, {
    ...process.env,
    FOOTBALL_PG_POOL_MAX: "1",
  });
  try {
    const db = createPostgresDocumentDbFromPool(pool, {
      database_url: databaseUrl,
      database_schema: schema,
      resource_namespace: namespace,
    });
    const snapshot = await db.transaction(
      async (tx) => readBacklogSnapshot(createDocumentReaderFromDb(tx, namespace, cloudBaseCollectionName), asOf),
      { isolationLevel: "repeatable_read", readOnly: true },
    );
    const report = auditSettlementBacklog(snapshot);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
