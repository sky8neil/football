import { describe, expect, it, vi } from "vitest";
import { RankingBoard } from "../domain/enums.js";
import { cloudBaseCollectionName, type CloudBaseDb, type CloudBaseDocument } from "../infrastructure/cloudbase-db.js";
import { createCountingDb } from "../infrastructure/db-op-counter.js";
import type { AuthSessionStore } from "../infrastructure/postgres-auth-sessions.js";
import {
  MAINTENANCE_CLEANUP_DEFAULTS,
  MaintenanceCleanupService,
} from "./maintenance-cleanup.js";

const NS = "ft";
const NOW = new Date("2026-10-01T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

interface StoredRow extends CloudBaseDocument {
  [key: string]: unknown;
}

function makeCleanupFakeDb(initial: Record<string, StoredRow[]>) {
  const store = new Map<string, StoredRow[]>(
    Object.entries(initial).map(([logical, rows]) => [
      cloudBaseCollectionName(NS, logical),
      rows.map((r) => ({ ...r })),
    ]),
  );

  const matches = (row: StoredRow, filter: Record<string, unknown>): boolean => {
    for (const [field, cond] of Object.entries(filter)) {
      const value = row[field];
      if (cond !== null && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
        const op = cond as { __lt?: Date; __in?: readonly string[] };
        if (op.__lt !== undefined) {
          const rowMs = value instanceof Date ? value.getTime() : Date.parse(String(value));
          if (!(rowMs < op.__lt.getTime())) return false;
        }
        if (op.__in !== undefined) {
          if (!op.__in.includes(String(value))) return false;
        }
      } else if (value !== cond) {
        return false;
      }
    }
    return true;
  };

  const db: CloudBaseDb = {
    get: async (col, id) => store.get(col)?.find((r) => r._id === id) ?? null,
    add: async (col, id, doc) => {
      const list = store.get(col) ?? [];
      list.push({ ...doc, _id: id });
      store.set(col, list);
    },
    update: async () => undefined,
    query: async (col, filter = {}) =>
      (store.get(col) ?? []).filter((r) => matches(r, filter)),
    count: async (col, filter = {}) =>
      (store.get(col) ?? []).filter((r) => matches(r, filter)).length,
    distinctQuery: async (col, fields, filter = {}) => {
      const rows = (store.get(col) ?? []).filter((r) => matches(r, filter));
      const seen = new Set<string>();
      const out: Record<string, string>[] = [];
      for (const row of rows) {
        const rec: Record<string, string> = {};
        for (const f of fields) {
          const val = row[f];
          rec[f] = val instanceof Date ? val.toISOString() : String(val ?? "");
        }
        const key = JSON.stringify(rec);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(rec);
        }
      }
      return out;
    },
    inFilter: (field, values) => ({ [field]: { __in: values } }),
    ltFilter: (field, value) => ({ [field]: { __lt: value } }),
    deleteWhere: async (col, filter, options) => {
      const list = store.get(col) ?? [];
      const limit = options?.limit ?? Number.POSITIVE_INFINITY;
      const kept: StoredRow[] = [];
      let deleted = 0;
      for (const row of list) {
        if (deleted < limit && matches(row, filter)) {
          deleted += 1;
        } else {
          kept.push(row);
        }
      }
      store.set(col, kept);
      return deleted;
    },
    transaction: async (work) => work(db),
  };

  return { db, store };
}

describe("MaintenanceCleanupService [Slice 5.4]", () => {
  it("cleans expired sessions, old usage/logs/snapshots and excess non-final board snapshots while preserving final boards and core ledger", async () => {
    const d = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY_MS);

    const boardRows: StoredRow[] = [];
    // 26 non-final career snapshots across 2 users (52 rows); latest 24 timestamps must stay.
    for (let i = 0; i < 26; i += 1) {
      const snapAt = new Date(NOW.getTime() - i * 60 * 60_000);
      boardRows.push(
        { _id: `c-${i}-u1`, board: RankingBoard.Career, is_final: false, snapshot_at: snapAt, user_id: "u1" },
        { _id: `c-${i}-u2`, board: RankingBoard.Career, is_final: false, snapshot_at: snapAt, user_id: "u2" },
      );
    }
    // Old final season snapshot must NEVER be deleted regardless of age.
    boardRows.push({
      _id: "final-2024",
      board: RankingBoard.Season,
      is_final: true,
      snapshot_at: d(400),
      user_id: "u1",
    });

    const { db, store } = makeCleanupFakeDb({
      provider_usage: [
        { _id: "u-min-old", bucket_type: "minute", bucket_start: d(8) },
        { _id: "u-hr-old", bucket_type: "hour", bucket_start: d(7.1) },
        { _id: "u-min-new", bucket_type: "minute", bucket_start: d(2) },
        { _id: "u-day-100d", bucket_type: "day", bucket_start: d(100) },
        { _id: "u-day-400d", bucket_type: "day", bucket_start: d(400) },
      ],
      sync_logs: [
        { _id: "sl-old", started_at: d(61) },
        { _id: "sl-new", started_at: d(10) },
      ],
      provider_snapshots: [
        { _id: "ps-old", created_at: d(65) },
        { _id: "ps-new", created_at: d(59) },
      ],
      board_snapshots: boardRows,
      users: [{ _id: "u1", career_points: 100 }],
      settlement_items: [{ _id: "si1", status: "applied", applied_at: d(500) }],
    });

    const authSessions: AuthSessionStore = {
      create: vi.fn(),
      findActiveByToken: vi.fn(),
      deleteByOpenid: vi.fn(async () => 0),
      deleteExpiredBefore: vi.fn(async () => 4),
    };
    const counted = createCountingDb(db);
    const log = vi.fn();

    const service = new MaintenanceCleanupService({
      db: counted.db,
      namespace: NS,
      authSessions,
      log,
    });

    counted.counter.begin();
    const result = await service.run(NOW);
    const ops = counted.counter.end();

    expect(authSessions.deleteExpiredBefore).toHaveBeenCalledWith(
      new Date(NOW.getTime() - MAINTENANCE_CLEANUP_DEFAULTS.authSessionsRetentionDays * DAY_MS),
      { limit: MAINTENANCE_CLEANUP_DEFAULTS.deleteBatchSize },
    );
    expect(result.deleted).toEqual({
      auth_sessions: 4,
      provider_usage: 3, // min-old, hr-old, day-400d
      sync_logs: 1,
      provider_snapshots: 0,
      board_snapshots: 4, // 2 oldest timestamps (index 24, 25) * 2 users
    });
    expect(ops.write).toBeGreaterThan(0);

    expect(store.get(cloudBaseCollectionName(NS, "provider_usage"))?.map((r) => r._id)).toEqual([
      "u-min-new",
      "u-day-100d",
    ]);
    expect(store.get(cloudBaseCollectionName(NS, "sync_logs"))?.map((r) => r._id)).toEqual(["sl-new"]);
    expect(store.get(cloudBaseCollectionName(NS, "provider_snapshots"))?.map((r) => r._id)).toEqual([
      "ps-old",
      "ps-new",
    ]);
    const remainingBoards = store.get(cloudBaseCollectionName(NS, "board_snapshots")) ?? [];
    expect(remainingBoards.some((r) => r._id === "final-2024")).toBe(true);
    expect(remainingBoards.filter((r) => r.board === RankingBoard.Career)).toHaveLength(48);

    // Core ledger tables remain untouched.
    expect(store.get(cloudBaseCollectionName(NS, "users"))).toHaveLength(1);
    expect(store.get(cloudBaseCollectionName(NS, "settlement_items"))).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "maintenance_cleanup",
      deleted: result.deleted,
    }));
  });

  it("[Slice 2] 按 level_season_id 分组滚动清理赛季快照，未终榜赛季同样保留最近 24 份", async () => {
    const boardRows: StoredRow[] = [];
    const oldSeason = "2025_2026";
    const currentSeason = "2026_2027";
    const finalizedSeason = "2024_2025";
    for (let i = 0; i < 30; i += 1) {
      boardRows.push({
        _id: `old-${i}`,
        board: RankingBoard.Season,
        is_final: false,
        level_season_id: oldSeason,
        snapshot_at: new Date(NOW.getTime() - (i + 1) * DAY_MS),
        user_id: "u1",
      });
    }
    for (let i = 0; i < 25; i += 1) {
      boardRows.push({
        _id: `current-${i}`,
        board: RankingBoard.Season,
        is_final: false,
        level_season_id: currentSeason,
        snapshot_at: new Date(NOW.getTime() - i * 60 * 60_000),
        user_id: "u1",
      });
    }
    for (let i = 0; i < 30; i += 1) {
      boardRows.push({
        _id: `finalized-${i}`,
        board: RankingBoard.Season,
        is_final: false,
        level_season_id: finalizedSeason,
        snapshot_at: new Date(NOW.getTime() - (i + 10) * DAY_MS),
        user_id: "u1",
      });
    }
    boardRows.push({
      _id: "finalized-head",
      board: RankingBoard.Season,
      is_final: true,
      level_season_id: finalizedSeason,
      snapshot_at: new Date(NOW.getTime() - 400 * DAY_MS),
      user_id: "u1",
    });

    const { db, store } = makeCleanupFakeDb({ board_snapshots: boardRows });
    const service = new MaintenanceCleanupService({ db, namespace: NS });
    const result = await service.run(NOW);

    expect(result.truncated).toBe(false);
    const remaining = store.get(cloudBaseCollectionName(NS, "board_snapshots")) ?? [];
    expect(remaining.filter((row) => row.level_season_id === oldSeason && row.is_final === false))
      .toHaveLength(24);
    expect(remaining.filter((row) => row.level_season_id === currentSeason && row.is_final === false))
      .toHaveLength(24);
    expect(remaining.filter((row) => row.level_season_id === finalizedSeason && row.is_final === false))
      .toHaveLength(24);
    expect(remaining.some((row) => row._id === "finalized-head")).toBe(true);
  });

  it("[Slice 3.2] batches deleteWhere calls with bounded limit and enforces maxBatchesPerTarget budget", async () => {
    const d = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY_MS);
    const oldLogs = Array.from({ length: 10 }, (_, idx) => ({
      _id: `sl-old-${idx}`,
      started_at: d(65),
    }));
    const { db, store } = makeCleanupFakeDb({
      sync_logs: [...oldLogs, { _id: "sl-new", started_at: d(10) }],
    });
    const deleteSpy = vi.fn(db.deleteWhere!);
    db.deleteWhere = deleteSpy;
    const log = vi.fn();

    const service = new MaintenanceCleanupService({
      db,
      namespace: NS,
      batchSize: 3,
      maxBatchesPerTarget: 10,
      log,
    });
    const res1 = await service.run(NOW);
    expect(res1.deleted.sync_logs).toBe(10);
    expect(store.get(cloudBaseCollectionName(NS, "sync_logs"))?.map((r) => r._id)).toEqual(["sl-new"]);
    const syncLogCalls = deleteSpy.mock.calls.filter(([col]) => col === cloudBaseCollectionName(NS, "sync_logs"));
    expect(syncLogCalls).toHaveLength(4); // 3 + 3 + 3 + 1 (< batchSize stops)
    expect(syncLogCalls.every(([, , opts]) => opts?.limit === 3)).toBe(true);

    // Budget cap: 7 rows with batchSize=2, maxBatchesPerTarget=2 stops at 4 rows + logs cap warning
    const cappedDb = makeCleanupFakeDb({
      sync_logs: Array.from({ length: 7 }, (_, idx) => ({ _id: `cap-${idx}`, started_at: d(90) })),
    });
    const cappedLog = vi.fn();
    const cappedService = new MaintenanceCleanupService({
      db: cappedDb.db,
      namespace: NS,
      batchSize: 2,
      maxBatchesPerTarget: 2,
      log: cappedLog,
    });
    const res2 = await cappedService.run(NOW);
    expect(res2.deleted.sync_logs).toBe(4);
    expect(res2.truncated).toBe(true);
    expect(cappedDb.store.get(cloudBaseCollectionName(NS, "sync_logs"))).toHaveLength(3);
    expect(cappedLog).toHaveBeenCalledWith(expect.objectContaining({
      event: "maintenance_cleanup_batch_cap_reached",
      collection: cloudBaseCollectionName(NS, "sync_logs"),
      batch_size: 2,
      max_batches_per_target: 2,
      deleted_so_far: 4,
    }));
  });

  it("关键审计 event_type 不豁免 180 天清理：早于截止删除，179 天与恰在截止保留 (A-S3-11)", async () => {
    const cutoff = new Date(
      NOW.getTime() - MAINTENANCE_CLEANUP_DEFAULTS.providerSnapshotsRetentionDays * DAY_MS,
    );
    const eventTypes = [
      "discovered",
      "kickoff_changed",
      "status_changed",
      "result_observed",
      "result_changed",
      "provider_conflict",
      "admin_conflict",
    ] as const;
    const rows: StoredRow[] = [];
    for (const [idx, eventType] of eventTypes.entries()) {
      rows.push(
        { _id: `old-${idx}`, event_type: eventType, created_at: new Date(cutoff.getTime() - 1) },
        { _id: `exact-${idx}`, event_type: eventType, created_at: cutoff },
        { _id: `keep-${idx}`, event_type: eventType, created_at: new Date(NOW.getTime() - 179 * DAY_MS) },
      );
    }
    const { db, store } = makeCleanupFakeDb({ provider_snapshots: rows });
    const res = await new MaintenanceCleanupService({ db, namespace: NS }).run(NOW);
    expect(res.deleted.provider_snapshots).toBe(eventTypes.length);
    expect(res.truncated).toBe(false);
    expect(store.get(cloudBaseCollectionName(NS, "provider_snapshots"))?.map((row) => row._id)).toEqual(
      eventTypes.flatMap((_, idx) => [`exact-${idx}`, `keep-${idx}`]),
    );
  });

  it("provider_error 快照超过 14 天删除，14–180 天内的非错误快照保留", async () => {
    const { db, store } = makeCleanupFakeDb({
      provider_snapshots: [
        {
          _id: "err-15d",
          event_type: "provider_error",
          created_at: new Date(NOW.getTime() - 15 * DAY_MS),
        },
        {
          _id: "err-13d",
          event_type: "provider_error",
          created_at: new Date(NOW.getTime() - 13 * DAY_MS),
        },
        {
          _id: "result-40d",
          event_type: "result_observed",
          created_at: new Date(NOW.getTime() - 40 * DAY_MS),
        },
        {
          _id: "discovered-179d",
          event_type: "discovered",
          created_at: new Date(NOW.getTime() - 179 * DAY_MS),
        },
      ],
    });
    const res = await new MaintenanceCleanupService({ db, namespace: NS }).run(NOW);
    expect(res.deleted.provider_snapshots).toBe(1);
    expect(store.get(cloudBaseCollectionName(NS, "provider_snapshots"))?.map((row) => row._id)).toEqual([
      "err-13d",
      "result-40d",
      "discovered-179d",
    ]);
  });

  it("只清理超过 15 天的 football_data 快照，其他 provider_snapshots 保留", async () => {
    const cutoff = new Date(
      NOW.getTime() - MAINTENANCE_CLEANUP_DEFAULTS.footballDataSnapshotsRetentionDays * DAY_MS,
    );
    const { db, store } = makeCleanupFakeDb({
      provider_snapshots: [
        { _id: "fd-just-past", provider: "football_data", created_at: new Date(cutoff.getTime() - 1) },
        { _id: "fd-exact", provider: "football_data", created_at: cutoff },
        { _id: "fd-14d", provider: "football_data", created_at: new Date(NOW.getTime() - 14 * DAY_MS) },
        { _id: "bsd-40d", provider: "bsd", created_at: new Date(NOW.getTime() - 40 * DAY_MS) },
        { _id: "no-provider-40d", created_at: new Date(NOW.getTime() - 40 * DAY_MS) },
      ],
    });
    const res = await new MaintenanceCleanupService({ db, namespace: NS }).run(NOW);
    expect(res.deleted.provider_snapshots).toBe(1);
    expect(store.get(cloudBaseCollectionName(NS, "provider_snapshots"))?.map((r) => r._id)).toEqual([
      "fd-exact",
      "fd-14d",
      "bsd-40d",
      "no-provider-40d",
    ]);
  });

  it("football_data 超过 15 天删除、14 天保留；非 football_data 超过 180 天删除，179 天与恰在截止保留", async () => {
    const fdCutoff = new Date(
      NOW.getTime() - MAINTENANCE_CLEANUP_DEFAULTS.footballDataSnapshotsRetentionDays * DAY_MS,
    );
    const allCutoff = new Date(
      NOW.getTime() - MAINTENANCE_CLEANUP_DEFAULTS.providerSnapshotsRetentionDays * DAY_MS,
    );
    const otherProviders = ["5dollar", "bsd", "openfoot", "sportapi", "api_football"] as const;
    const rows: StoredRow[] = [
      { _id: "fd-before-15", provider: "football_data", created_at: new Date(fdCutoff.getTime() - 1) },
      { _id: "fd-16d", provider: "football_data", created_at: new Date(NOW.getTime() - 16 * DAY_MS) },
      { _id: "fd-exact-15", provider: "football_data", created_at: fdCutoff },
      { _id: "fd-14d", provider: "football_data", created_at: new Date(NOW.getTime() - 14 * DAY_MS) },
      { _id: "fd-200d", provider: "football_data", created_at: new Date(NOW.getTime() - 200 * DAY_MS) },
    ];
    for (const provider of otherProviders) {
      rows.push(
        { _id: `${provider}-before-180`, provider, created_at: new Date(allCutoff.getTime() - 1) },
        { _id: `${provider}-181d`, provider, created_at: new Date(NOW.getTime() - 181 * DAY_MS) },
        { _id: `${provider}-exact-180`, provider, created_at: allCutoff },
        { _id: `${provider}-179d`, provider, created_at: new Date(NOW.getTime() - 179 * DAY_MS) },
      );
    }
    rows.push(
      { _id: "anon-before-180", created_at: new Date(allCutoff.getTime() - 1) },
      { _id: "anon-exact-180", created_at: allCutoff },
      { _id: "anon-179d", created_at: new Date(NOW.getTime() - 179 * DAY_MS) },
      { _id: "bsd-16d", provider: "bsd", created_at: new Date(NOW.getTime() - 16 * DAY_MS) },
    );

    const { db, store } = makeCleanupFakeDb({
      provider_snapshots: rows,
      users: [{ _id: "u1", career_points: 100 }],
      predictions: [{ _id: "p1", user_id: "u1" }],
      matches: [{ _id: "m1", status: "finished" }],
      settlements: [{ _id: "s1", status: "applied" }],
    });
    const result = await new MaintenanceCleanupService({ db, namespace: NS }).run(NOW);

    expect(result.truncated).toBe(false);
    expect(result.deleted).toEqual({
      auth_sessions: 0,
      provider_usage: 0,
      sync_logs: 0,
      provider_snapshots: 3 + otherProviders.length * 2 + 1,
      board_snapshots: 0,
    });
    expect(store.get(cloudBaseCollectionName(NS, "provider_snapshots"))?.map((row) => row._id)).toEqual([
      "fd-exact-15",
      "fd-14d",
      ...otherProviders.flatMap((provider) => [`${provider}-exact-180`, `${provider}-179d`]),
      "anon-exact-180",
      "anon-179d",
      "bsd-16d",
    ]);
    expect(store.get(cloudBaseCollectionName(NS, "users"))).toHaveLength(1);
    expect(store.get(cloudBaseCollectionName(NS, "predictions"))).toHaveLength(1);
    expect(store.get(cloudBaseCollectionName(NS, "matches"))).toHaveLength(1);
    expect(store.get(cloudBaseCollectionName(NS, "settlements"))).toHaveLength(1);
  });

  it("provider_snapshots 多批次累计删除数，且每批完成后续租", async () => {
    const d = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY_MS);
    const rows: StoredRow[] = [
      ...Array.from({ length: 5 }, (_, idx) => ({
        _id: `fd-16-${idx}`,
        provider: "football_data",
        created_at: d(16),
      })),
      ...Array.from({ length: 4 }, (_, idx) => ({
        _id: `bsd-181-${idx}`,
        provider: "bsd",
        created_at: d(181),
      })),
      { _id: "fd-14d", provider: "football_data", created_at: d(14) },
      { _id: "bsd-179d", provider: "bsd", created_at: d(179) },
      { _id: "openfoot-exact-180", provider: "openfoot", created_at: d(180) },
    ];
    const { db, store } = makeCleanupFakeDb({ provider_snapshots: rows });
    const table = cloudBaseCollectionName(NS, "provider_snapshots");
    const snapshotRemoved: number[] = [];
    const originalDeleteWhere = db.deleteWhere!;
    db.deleteWhere = async (col, filter, options) => {
      const removed = await originalDeleteWhere(col, filter, options);
      if (col === table) snapshotRemoved.push(removed);
      return removed;
    };
    const seenSizes: number[] = [];
    const onProgress = vi.fn(async () => {
      seenSizes.push(store.get(table)?.length ?? 0);
    });

    const service = new MaintenanceCleanupService({
      db,
      namespace: NS,
      batchSize: 2,
      maxBatchesPerTarget: 10,
    });
    const result = await service.run(NOW, onProgress);

    // 5 条 football_data：2+2+1；provider_error 目标空删一批；4 条超 180 天：2+2 后补一次 0 才停。
    expect(snapshotRemoved).toEqual([2, 2, 1, 0, 2, 2, 0]);
    expect(result.deleted.provider_snapshots).toBe(9);
    expect(result.truncated).toBe(false);
    expect(onProgress).toHaveBeenCalledTimes(seenSizes.length);
    // usage 两组 + sync_logs 各空删一批，然后才是快照批次。
    expect(seenSizes).toEqual([12, 12, 12, 10, 8, 7, 7, 5, 3, 3]);
    expect(store.get(table)?.map((row) => row._id)).toEqual([
      "fd-14d",
      "bsd-179d",
      "openfoot-exact-180",
    ]);
  });

  it("provider_snapshots 达到批次上限时截断，未扫到的行与边界行保留，删除数按批累加", async () => {
    const d = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY_MS);
    const rows: StoredRow[] = [
      ...Array.from({ length: 5 }, (_, idx) => ({
        _id: `fd-20-${idx}`,
        provider: "football_data",
        created_at: d(20),
      })),
      ...Array.from({ length: 3 }, (_, idx) => ({
        _id: `fd-200-${idx}`,
        provider: "football_data",
        created_at: d(200),
      })),
      ...Array.from({ length: 5 }, (_, idx) => ({
        _id: `bsd-200-${idx}`,
        provider: "bsd",
        created_at: d(200),
      })),
      { _id: "fd-14d", provider: "football_data", created_at: d(14) },
      { _id: "bsd-179d", provider: "bsd", created_at: d(179) },
      { _id: "sportapi-exact-180", provider: "sportapi", created_at: d(180) },
    ];
    const { db, store } = makeCleanupFakeDb({ provider_snapshots: rows });
    const table = cloudBaseCollectionName(NS, "provider_snapshots");
    const log = vi.fn();
    const onProgress = vi.fn(async () => undefined);
    const service = new MaintenanceCleanupService({
      db,
      namespace: NS,
      batchSize: 2,
      maxBatchesPerTarget: 2,
      log,
      onProgress,
    });
    const result = await service.run(NOW);

    // 15 天批次先删 4 条后截断；180 天批次再删剩余的 3 条 football_data 和 1 条 bsd，不重复计数。
    expect(result.deleted.provider_snapshots).toBe(8);
    expect(result.truncated).toBe(true);
    expect(store.get(table)?.map((row) => row._id)).toEqual([
      "fd-20-4",
      "bsd-200-1",
      "bsd-200-2",
      "bsd-200-3",
      "bsd-200-4",
      "fd-14d",
      "bsd-179d",
      "sportapi-exact-180",
    ]);
    const capLogs = log.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((entry) => entry.event === "maintenance_cleanup_batch_cap_reached");
    expect(capLogs).toEqual([
      expect.objectContaining({
        collection: table,
        batch_size: 2,
        max_batches_per_target: 2,
        deleted_so_far: 4,
      }),
      expect.objectContaining({
        collection: table,
        batch_size: 2,
        max_batches_per_target: 2,
        deleted_so_far: 4,
      }),
    ]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "maintenance_cleanup",
      truncated: true,
      deleted: expect.objectContaining({ provider_snapshots: 8 }),
    }));
    // usage 两组 + sync_logs + 三个快照目标（football_data / provider_error / 180天全量）各最多 2 批。
    expect(onProgress).toHaveBeenCalledTimes(8);
  });

  it("续租回调抛错时立即中止，后续批次不再删除", async () => {
    const d = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY_MS);
    const { db, store } = makeCleanupFakeDb({
      provider_snapshots: [
        ...Array.from({ length: 6 }, (_, idx) => ({
          _id: `fd-20-${idx}`,
          provider: "football_data",
          created_at: d(20),
        })),
        ...Array.from({ length: 2 }, (_, idx) => ({
          _id: `bsd-200-${idx}`,
          provider: "bsd",
          created_at: d(200),
        })),
      ],
    });
    const log = vi.fn();
    let calls = 0;
    const onProgress = vi.fn(async () => {
      calls += 1;
      if (calls === 4) throw new Error("lease lost");
    });
    const service = new MaintenanceCleanupService({
      db,
      namespace: NS,
      batchSize: 2,
      maxBatchesPerTarget: 10,
      log,
    });

    await expect(service.run(NOW, onProgress)).rejects.toThrow("lease lost");
    expect(store.get(cloudBaseCollectionName(NS, "provider_snapshots"))?.map((row) => row._id)).toEqual([
      "fd-20-2",
      "fd-20-3",
      "fd-20-4",
      "fd-20-5",
      "bsd-200-0",
      "bsd-200-1",
    ]);
    expect(log).not.toHaveBeenCalled();
  });
});
