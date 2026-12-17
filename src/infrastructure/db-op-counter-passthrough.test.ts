import { describe, expect, it } from "vitest";
import { MatchStatus, Provider, SettlementStatus } from "../domain/enums.js";
import type { Match, MatchProviderMapping, ProviderSnapshot } from "../domain/types.js";
import { CloudBaseAppRepository } from "./cloudbase-app-repository.js";
import type {
  CloudBaseDb,
  CloudBaseDocument,
  CloudBaseQueryOptions,
  CloudBaseRepositoryConfig,
} from "./cloudbase-db.js";
import { createCountingDb } from "./db-op-counter.js";
import type { PostgresQueryFn } from "./postgres-schema.js";

const NOW = new Date("2026-08-09T12:00:00.000Z");
const MATCH_ID = "m-1";
const CONFIG: CloudBaseRepositoryConfig = {
  cloud_environment_id: "cloud-test",
  resource_namespace: "ft",
};

function isInOp(value: unknown): value is { __in: readonly string[] } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "__in" in value;
}

function isLteOp(value: unknown): value is { __lte: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "__lte" in value;
}

class FakeDb implements CloudBaseDb {
  documents = new Map<string, CloudBaseDocument>();
  queries: Array<{
    collection: string;
    filter: Record<string, unknown>;
    options?: CloudBaseQueryOptions | undefined;
  }> = [];
  inFilter?: (field: string, values: readonly string[]) => Record<string, unknown> | undefined;
  lteFilter?: (field: string, value: unknown) => Record<string, unknown> | undefined;
  gteFilter?: (field: string, value: unknown) => Record<string, unknown> | undefined;
  neFilter?: (field: string, value: unknown) => Record<string, unknown> | undefined;
  transactionQuery?: () => PostgresQueryFn | null;

  constructor(enableIn: boolean, enableLte: boolean) {
    if (enableIn) {
      this.inFilter = function inFilter(this: FakeDb, field, values) {
        if (this.documents === undefined) throw new Error("inFilter lost this");
        return { [field]: { __in: values } };
      };
      this.neFilter = function neFilter(this: FakeDb, field, value) {
        if (this.documents === undefined) throw new Error("neFilter lost this");
        return { [field]: { __ne: value } };
      };
    }
    if (enableLte) {
      this.gteFilter = function gteFilter(this: FakeDb, field, value) {
        if (this.documents === undefined) throw new Error("gteFilter lost this");
        return { [field]: { __gte: value } };
      };
      this.lteFilter = function lteFilter(this: FakeDb, field, value) {
        if (this.documents === undefined) throw new Error("lteFilter lost this");
        return { [field]: { __lte: value } };
      };
    }
  }

  async get(collection: string, id: string): Promise<CloudBaseDocument | null> {
    return this.documents.get(`${collection}/${id}`) ?? null;
  }

  async add(collection: string, id: string, document: CloudBaseDocument): Promise<void> {
    this.documents.set(`${collection}/${id}`, { ...document, _id: id });
  }

  async update(): Promise<void> {}

  async query(
    collection: string,
    filter: Record<string, unknown> = {},
    options?: CloudBaseQueryOptions,
  ): Promise<CloudBaseDocument[]> {
    this.queries.push({ collection, filter, options });
    const rows = [...this.documents.entries()]
      .filter(([key]) => key.startsWith(`${collection}/`))
      .map(([, document]) => document)
      .filter((document) =>
        Object.entries(filter).every(([field, value]) => {
          if (isInOp(value)) return value.__in.includes(String(document[field] ?? ""));
          if (isLteOp(value)) {
            const left = document[field];
            const right = value.__lte;
            const leftMs = left instanceof Date ? left.getTime() : new Date(String(left)).getTime();
            const rightMs = right instanceof Date ? right.getTime() : new Date(String(right)).getTime();
            const lower = "__gte" in value ? value.__gte : undefined;
            const lowerMs = lower instanceof Date ? lower.getTime() : new Date(String(lower)).getTime();
            return leftMs <= rightMs && (lower === undefined || leftMs >= lowerMs);
          }
          return document[field] === value;
        }),
      );
    if (options?.order_by !== undefined) {
      const field = options.order_by;
      const direction = options.direction ?? "asc";
      rows.sort((a, b) => {
        const left = new Date(a[field] as string | Date).getTime();
        const right = new Date(b[field] as string | Date).getTime();
        return direction === "desc" ? right - left : left - right;
      });
    }
    return options?.limit === undefined ? rows : rows.slice(0, options.limit);
  }

  async count(): Promise<number> {
    return 0;
  }

  async transaction<T>(work: (transactionDb: CloudBaseDb) => Promise<T>): Promise<T> {
    return work(this);
  }
}

function makeMapping(index: number): MatchProviderMapping {
  return {
    schema_version: 1,
    match_id: `match-${index}`,
    provider: Provider.ApiFootball,
    provider_match_id: `ext-${index}`,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeSnapshot(snapshotId: string, eventType: ProviderSnapshot["event_type"], createdAt: Date): ProviderSnapshot {
  return {
    schema_version: 1,
    snapshot_id: snapshotId,
    provider: Provider.ApiFootball,
    entity_type: "match",
    entity_id: MATCH_ID,
    provider_entity_id: "123",
    event_type: eventType,
    payload: {},
    created_at: createdAt,
  };
}

function makeMatch(overrides: Partial<Match> = {}): Match {
  const canonicalMatchIdentity = overrides.match_id ?? ("m1");
  return {
    schema_version: 1,
    match_id: canonicalMatchIdentity,
    canonical_match_id: overrides.canonical_match_id ?? canonicalMatchIdentity,
    superseded_by: overrides.superseded_by ?? null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: "home",
    away_team_id: "away",
    kickoff_at: NOW,
    kickoff_confirmed: true,
    prediction_deadline_at: NOW,
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: MatchStatus.Scheduled,
    settlement_status: SettlementStatus.Pending,
    regular_home_score: null,
    regular_away_score: null,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    result_version: 0,
    settled_result_version: 0,
    result_source: null,
    scoring_rule_version: "scoring_v1",
    finish_detected_at: null,
    settled_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Match;
}

function wrapRepo(inner: FakeDb): CloudBaseAppRepository {
  return new CloudBaseAppRepository(CONFIG, createCountingDb(inner).db);
}

describe("createCountingDb passthrough of inFilter/lteFilter", () => {
  it("包装后批量映射仍走 in 查询，filter 含 in 条件", async () => {
    const inner = new FakeDb(true, true);
    const repo = wrapRepo(inner);
    const mappings = Array.from({ length: 3 }, (_, i) => makeMapping(i));
    for (const row of mappings) await repo.matchProviderMappings.insert(row);
    inner.queries = [];

    const found = await repo.matchProviderMappings.findByProviderAndExternalIds(
      Provider.ApiFootball,
      mappings.map((row) => row.provider_match_id),
    );

    expect(inner.queries).toHaveLength(1);
    expect(inner.queries[0]?.collection).toBe("ft_match_src_map");
    expect(isInOp(inner.queries[0]?.filter.provider_match_id)).toBe(true);
    expect((inner.queries[0]?.filter.provider_match_id as { __in: readonly string[] }).__in).toEqual([
      "ext-0",
      "ext-1",
      "ext-2",
    ]);
    expect(found.size).toBe(3);
  });

  it("包装后最近成功快照仍带 event_type in、倒序 created_at、limit 1", async () => {
    const inner = new FakeDb(true, true);
    const repo = wrapRepo(inner);
    await repo.providerSnapshots.insert(makeSnapshot("s-old", "discovered", new Date("2026-08-09T00:00:00.000Z")));
    await repo.providerSnapshots.insert(makeSnapshot("s-new", "result_observed", new Date("2026-08-09T00:02:00.000Z")));
    inner.queries = [];

    const latest = await repo.providerSnapshots.findLatestSuccessByEntity("match", MATCH_ID);

    expect(latest?.snapshot_id).toBe("s-new");
    expect(inner.queries).toHaveLength(1);
    const query = inner.queries[0]!;
    expect(query.collection).toBe("ft_provider_snaps");
    expect(query.filter.entity_type).toBe("match");
    expect(query.filter.entity_id).toBe(MATCH_ID);
    expect(isInOp(query.filter.event_type)).toBe(true);
    expect(query.options).toEqual({ order_by: "created_at", direction: "desc", limit: 1 });
  });

  it("包装后候选窗口查询仍带 kickoff_at 上界", async () => {
    const inner = new FakeDb(true, true);
    const repo = wrapRepo(inner);
    await repo.matches.insert(makeMatch({
      match_id: "sched-12h",
      kickoff_at: new Date(NOW.getTime() + 12 * 60 * 60 * 1000),
    }));
    inner.queries = [];

    await repo.matches.findActiveWindow({ jobType: "near_match", now: NOW, limit: 50 });

    expect(inner.queries.length).toBeGreaterThan(0);
    const query = inner.queries.find((item) => item.collection === "ft_matches");
    expect(query).toBeDefined();
    expect(query?.filter.match_status).toBe(MatchStatus.Scheduled);
    expect(isLteOp(query?.filter.kickoff_at)).toBe(true);
    expect((query?.filter.kickoff_at as { __lte: Date }).__lte).toEqual(new Date(NOW.getTime() + 24 * 60 * 60 * 1000));
  });

  it("事务内拿到的 db 同样具备 inFilter / lteFilter", async () => {
    const inner = new FakeDb(true, true);
    const { db } = createCountingDb(inner);
    await db.transaction(async (tx) => {
      expect(typeof tx.inFilter).toBe("function");
      expect(typeof tx.lteFilter).toBe("function");
      expect(typeof tx.gteFilter).toBe("function");
      expect(typeof tx.neFilter).toBe("function");
      expect(tx.inFilter?.("provider_match_id", ["ext-1"])).toEqual({
        provider_match_id: { __in: ["ext-1"] },
      });
      expect(tx.neFilter?.("level_reeval_status", "completed")).toEqual({
        level_reeval_status: { __ne: "completed" },
      });
      expect(tx.lteFilter?.("kickoff_at", NOW)).toEqual({
        kickoff_at: { __lte: NOW },
      });
      expect(tx.gteFilter?.("kickoff_at", NOW)).toEqual({ kickoff_at: { __gte: NOW } });
    });
  });

  it("底层不支持这两个方法时，包装后也不存在，仓储走退化路径", async () => {
    const inner = new FakeDb(false, false);
    const { db } = createCountingDb(inner);
    expect(db.inFilter).toBeUndefined();
    expect(db.lteFilter).toBeUndefined();
    expect(db.gteFilter).toBeUndefined();
    expect(db.neFilter).toBeUndefined();
    await db.transaction(async (tx) => {
      expect(tx.inFilter).toBeUndefined();
      expect(tx.lteFilter).toBeUndefined();
      expect(tx.gteFilter).toBeUndefined();
      expect(tx.neFilter).toBeUndefined();
    });

    const repo = new CloudBaseAppRepository(CONFIG, db);
    const mappings = Array.from({ length: 2 }, (_, i) => makeMapping(i));
    for (const row of mappings) await repo.matchProviderMappings.insert(row);
    inner.queries = [];

    const found = await repo.matchProviderMappings.findByProviderAndExternalIds(
      Provider.ApiFootball,
      mappings.map((row) => row.provider_match_id),
    );

    expect(inner.queries).toHaveLength(2);
    expect(inner.queries.every((query) => query.filter.provider_match_id !== undefined && !isInOp(query.filter.provider_match_id))).toBe(true);
    expect(found.size).toBe(2);
  });

  it("构造 filter 本身不增加 read 计数", () => {
    const inner = new FakeDb(true, true);
    const { db, counter } = createCountingDb(inner);
    counter.begin();
    expect(db.inFilter?.("provider_match_id", ["ext-1"])).toEqual({
      provider_match_id: { __in: ["ext-1"] },
    });
    expect(db.lteFilter?.("kickoff_at", NOW)).toEqual({
      kickoff_at: { __lte: NOW },
    });
    expect(db.neFilter?.("level_reeval_status", "completed")).toEqual({
      level_reeval_status: { __ne: "completed" },
    });
    expect(counter.end()).toEqual({ read: 0, write: 0, by_collection: [] });
  });

  it("[v0.3beta-opt 1.2] 透传 findDueMatchesByNextPollAt 并只计一次 read", async () => {
    const inner = new FakeDb(true, true) as CloudBaseDb;
    const seen: unknown[] = [];
    inner.findDueMatchesByNextPollAt = async (params) => {
      seen.push(params);
      return [];
    };
    const { db, counter } = createCountingDb(inner);
    const params = { collection: "ft_matches", now: NOW, includeMissingNextPollAt: true };

    counter.begin();
    await expect(db.findDueMatchesByNextPollAt!(params)).resolves.toEqual([]);
    expect(seen).toEqual([params]);
    expect(counter.end()).toEqual({
      read: 1,
      write: 0,
      by_collection: [{ collection: "ft_matches", read: 1, write: 0 }],
    });

    await db.transaction(async (tx) => {
      counter.begin();
      await expect(tx.findDueMatchesByNextPollAt!(params)).resolves.toEqual([]);
      expect(counter.end()).toEqual({
        read: 1,
        write: 0,
        by_collection: [{ collection: "ft_matches", read: 1, write: 0 }],
      });
    });
  });

  it("[v0.3beta-opt2 1.2] 透传 findEarliestNextPollAt / findEarliestChampionPollAt 并各计一次 read", async () => {
    const inner = new FakeDb(true, true) as CloudBaseDb;
    const seenNext: unknown[] = [];
    const seenChampion: unknown[] = [];
    const next = new Date(NOW.getTime() + 5 * 60_000);
    const champion = new Date(NOW.getTime() + 10 * 60_000);
    inner.findEarliestNextPollAt = async (params) => {
      seenNext.push(params);
      return next;
    };
    inner.findEarliestChampionPollAt = async (params) => {
      seenChampion.push(params);
      return champion;
    };
    const { db, counter } = createCountingDb(inner);

    counter.begin();
    await expect(db.findEarliestNextPollAt!({ collection: "ft_matches", after: NOW })).resolves.toEqual(next);
    await expect(db.findEarliestChampionPollAt!({ collection: "ft_league_seasons", after: NOW })).resolves.toEqual(champion);
    expect(counter.end()).toEqual({
      read: 2,
      write: 0,
      by_collection: [
        { collection: "ft_matches", read: 1, write: 0 },
        { collection: "ft_league_seasons", read: 1, write: 0 },
      ],
    });
    expect(seenNext).toEqual([{ collection: "ft_matches", after: NOW }]);
    expect(seenChampion).toEqual([{ collection: "ft_league_seasons", after: NOW }]);

    await db.transaction(async (tx) => {
      counter.begin();
      await expect(tx.findEarliestNextPollAt!({ collection: "ft_matches", after: NOW })).resolves.toEqual(next);
      expect(counter.end()).toEqual({
        read: 1,
        write: 0,
        by_collection: [{ collection: "ft_matches", read: 1, write: 0 }],
      });
    });
  });

  it("[Slice 3.2/3.3] 透传 deleteWhere({ limit })、findLatestRegularBoardSnapshot、findSettlementFallbackPage 与 findAnomalyPage 并准确计数", async () => {
    const inner = new FakeDb(true, true) as CloudBaseDb;
    const seen: Record<string, unknown> = {};
    inner.deleteWhere = async (collection, filter, options) => {
      seen.delete = { collection, filter, options };
      return 3;
    };
    inner.findLatestRegularBoardSnapshot = async (params) => {
      seen.snapshot = params;
      return [];
    };
    inner.findSettlementFallbackPage = async (params) => {
      seen.fallback = params;
      return [];
    };
    inner.findAnomalyPage = async (params) => {
      seen.anomalies = params;
      return [];
    };
    inner.countPredictionsByMatchGroupedByResult = async (params) => {
      seen.grouped = params;
      return { HOME: 1, DRAW: 2, AWAY: 3 };
    };

    const { db, counter } = createCountingDb(inner);
    counter.begin();
    await expect(db.deleteWhere!("ft_sync_logs", { started_at: NOW }, { limit: 1000 })).resolves.toBe(3);
    await expect(db.findLatestRegularBoardSnapshot!({ collection: "ft_board_snapshots", board: "career" })).resolves.toEqual([]);
    await expect(db.findSettlementFallbackPage!({ collection: "ft_matches", limit: 20, after: null })).resolves.toEqual([]);
    const anomalyQuery = { collection: "ft_anomalies", status: null, blocking: null, after: null, limit: 20 };
    await expect(db.findAnomalyPage!(anomalyQuery)).resolves.toEqual([]);
    const groupedQuery = { collection: "ft_predictions", canonical_match_id: "match-1" };
    await expect(db.countPredictionsByMatchGroupedByResult!(groupedQuery)).resolves.toEqual({
      HOME: 1,
      DRAW: 2,
      AWAY: 3,
    });
    const ops = counter.end();

    expect(seen.delete).toEqual({
      collection: "ft_sync_logs",
      filter: { started_at: NOW },
      options: { limit: 1000 },
    });
    expect(seen.snapshot).toEqual({ collection: "ft_board_snapshots", board: "career" });
    expect(seen.fallback).toEqual({ collection: "ft_matches", limit: 20, after: null });
    expect(seen.anomalies).toEqual(anomalyQuery);
    expect(seen.grouped).toEqual(groupedQuery);
    expect(ops).toMatchObject({ read: 4, write: 1 });
  });
});

describe("createCountingDb passthrough of patch", () => {
  it("[Slice 1] 透传 patch 字段并计一次 write", async () => {
    const inner = new FakeDb(true, true) as CloudBaseDb;
    const calls: Array<{ collection: string; id: string; fields: Record<string, unknown> }> = [];
    inner.patch = async (collection, id, fields) => {
      calls.push({ collection, id, fields });
    };
    const { db, counter } = createCountingDb(inner);
    counter.begin();
    await db.patch!("ft_rankings", "week|2026-W32|u1", {
      global_rank: 2,
      updated_at: NOW,
    });
    expect(calls).toEqual([{
      collection: "ft_rankings",
      id: "week|2026-W32|u1",
      fields: { global_rank: 2, updated_at: NOW },
    }]);
    expect(counter.end()).toMatchObject({ read: 0, write: 1 });
  });

  it("[Slice 1] 底层无 patch 时包装后也不暴露该能力", () => {
    const inner = new FakeDb(true, true);
    const { db } = createCountingDb(inner);
    expect(db.patch).toBeUndefined();
  });

  it("[CR42-07] createCountingDb 与 CloudBaseAppRepository 透传 transaction options", async () => {
    const inner = new FakeDb(true, true);
    const seen: unknown[] = [];
    inner.transaction = async <T>(
      work: (transactionDb: CloudBaseDb) => Promise<T>,
      options?: unknown,
    ) => {
      seen.push(options);
      return work(inner);
    };
    const { db } = createCountingDb(inner);
    const repo = new CloudBaseAppRepository(CONFIG, db);

    await repo.withTransaction(async () => "default");
    await repo.withTransaction(async () => "snapshot", {
      isolationLevel: "repeatable_read",
      readOnly: true,
    });

    expect(seen).toEqual([
      undefined,
      { isolationLevel: "repeatable_read", readOnly: true },
    ]);
  });

  it("[14.3] 包装后仍在事务内透传 transactionQuery，采集回执才能与业务写入同事务", async () => {
    const inner = new FakeDb(true, true);
    const query = (() => Promise.resolve({ rows: [{ ok: 1 }] })) as unknown as PostgresQueryFn;
    inner.transactionQuery = () => query;
    inner.transaction = async <T>(work: (transactionDb: CloudBaseDb) => Promise<T>) => work(inner);
    const { db } = createCountingDb(inner);
    const repo = new CloudBaseAppRepository(CONFIG, db);

    await expect(repo.withTransaction(async (tx) => {
      const candidate = tx as { transactionQuery?: () => unknown };
      expect(typeof candidate.transactionQuery).toBe("function");
      return candidate.transactionQuery !== undefined ? candidate.transactionQuery() : null;
    })).resolves.toBe(query);
    expect(db.transactionQuery?.()).toBe(query);
  });
});
