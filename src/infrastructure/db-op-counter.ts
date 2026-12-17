/**
 * 这是本地调用次数计数，不等于平台账单口径，不能直接换算资源点。
 */
import type {
  CloudBaseDb,
  CloudBaseDocument,
  CloudBaseQueryOptions,
  TransactionOptions,
} from "./cloudbase-db.js";

export interface DbOpCollectionCount {
  collection: string;
  read: number;
  write: number;
}

export interface DbOpSnapshot {
  read: number;
  write: number;
  /** 按 read+write 降序，最多 topN 条；用于定位「读写落在哪个集合」。 */
  by_collection: DbOpCollectionCount[];
}

export interface DbOpCounter {
  begin(): void;
  end(limit?: number): DbOpSnapshot;
  readonly active: boolean;
}

export function createCountingDb(db: CloudBaseDb): { db: CloudBaseDb; counter: DbOpCounter } {
  const state = {
    active: false,
    read: 0,
    write: 0,
    byCollection: new Map<string, { read: number; write: number }>(),
  };
  const counter: DbOpCounter = {
    begin() {
      state.active = true;
      state.read = 0;
      state.write = 0;
      state.byCollection.clear();
    },
    end(limit = 15) {
      const by_collection = [...state.byCollection.entries()]
        .map(([collection, counts]) => ({ collection, read: counts.read, write: counts.write }))
        .sort((a, b) => (b.read + b.write) - (a.read + a.write))
        .slice(0, limit);
      const snapshot = { read: state.read, write: state.write, by_collection };
      state.active = false;
      return snapshot;
    },
    get active() {
      return state.active;
    },
  };

  function bump(kind: "read" | "write", collection: string): void {
    if (!state.active) return;
    state[kind] += 1;
    let row = state.byCollection.get(collection);
    if (!row) {
      row = { read: 0, write: 0 };
      state.byCollection.set(collection, row);
    }
    row[kind] += 1;
  }

  function wrap(inner: CloudBaseDb): CloudBaseDb {
    const wrapped: CloudBaseDb = {
      async get(collection: string, id: string) {
        bump("read", collection);
        return inner.get(collection, id);
      },
      async add(collection: string, id: string, document: CloudBaseDocument) {
        bump("write", collection);
        return inner.add(collection, id, document);
      },
      async update(collection: string, id: string, document: CloudBaseDocument) {
        bump("write", collection);
        return inner.update(collection, id, document);
      },
      async query(collection: string, filter?: Record<string, unknown>, options?: CloudBaseQueryOptions) {
        bump("read", collection);
        return inner.query(collection, filter, options);
      },
      async count(collection: string, filter?: Record<string, unknown>) {
        bump("read", collection);
        return inner.count(collection, filter);
      },
      transaction<T>(
        work: (transactionDb: CloudBaseDb) => Promise<T>,
        options?: TransactionOptions,
      ) {
        const wrappedWork = (transactionDb: CloudBaseDb) => work(wrap(transactionDb));
        return options === undefined
          ? inner.transaction(wrappedWork)
          : inner.transaction(wrappedWork, options);
      },
    };
    if (inner.transactionQuery) {
      wrapped.transactionQuery = () => inner.transactionQuery!();
    }
    if (inner.getForUpdate) {
      wrapped.getForUpdate = async (collection, id) => {
        bump("read", collection);
        return inner.getForUpdate!(collection, id);
      };
    }
    if (inner.patch) {
      wrapped.patch = async (collection, id, fields) => {
        bump("write", collection);
        return inner.patch!(collection, id, fields);
      };
    }
    if (inner.getCounter) {
      wrapped.getCounter = async (collection, id, field) => {
        bump("read", collection);
        return inner.getCounter!(collection, id, field);
      };
    }
    if (inner.adjustCounter) {
      wrapped.adjustCounter = async (collection, id, field, delta) => {
        bump("write", collection);
        return inner.adjustCounter!(collection, id, field, delta);
      };
    }
    if (inner.reserveCounter) {
      wrapped.reserveCounter = async (collection, id, field, limit, initial) => {
        bump("write", collection);
        return inner.reserveCounter!(collection, id, field, limit, initial);
      };
    }
    if (inner.acquireJobLock) {
      wrapped.acquireJobLock = async (collection, lockKey, document, now) => {
        bump("write", collection);
        return inner.acquireJobLock!(collection, lockKey, document, now);
      };
    }
    if (inner.renewJobLock) {
      wrapped.renewJobLock = async (collection, lockKey, ownerId, leaseUntil, now) => {
        bump("write", collection);
        return inner.renewJobLock!(collection, lockKey, ownerId, leaseUntil, now);
      };
    }
    if (inner.releaseJobLock) {
      wrapped.releaseJobLock = async (collection, lockKey, ownerId) => {
        bump("write", collection);
        return inner.releaseJobLock!(collection, lockKey, ownerId);
      };
    }
    if (inner.inFilter) {
      wrapped.inFilter = (field, values) => inner.inFilter!(field, values);
    }
    if (inner.neFilter) {
      wrapped.neFilter = (field, value) => inner.neFilter!(field, value);
    }
    if (inner.ltFilter) {
      wrapped.ltFilter = (field, value) => inner.ltFilter!(field, value);
    }
    if (inner.lteFilter) {
      wrapped.lteFilter = (field, value) => inner.lteFilter!(field, value);
    }
    if (inner.gteFilter) {
      wrapped.gteFilter = (field, value) => inner.gteFilter!(field, value);
    }
    if (inner.deleteWhere) {
      wrapped.deleteWhere = async (collection, filter, options) => {
        bump("write", collection);
        return inner.deleteWhere!(collection, filter, options);
      };
    }
    if (inner.distinctQuery) {
      wrapped.distinctQuery = async (collection, fields, filter) => {
        bump("read", collection);
        return inner.distinctQuery!(collection, fields, filter);
      };
    }
    if (inner.findPredictionHistoryPage) {
      wrapped.findPredictionHistoryPage = async (params) => {
        bump("read", params.predictions_collection);
        bump("read", params.matches_collection);
        return inner.findPredictionHistoryPage!(params);
      };
    }
    if (inner.findLatestRegularBoardSnapshot) {
      wrapped.findLatestRegularBoardSnapshot = async (params) => {
        bump("read", params.collection);
        return inner.findLatestRegularBoardSnapshot!(params);
      };
    }
    if (inner.findSettlementFallbackPage) {
      wrapped.findSettlementFallbackPage = async (params) => {
        bump("read", params.collection);
        return inner.findSettlementFallbackPage!(params);
      };
    }
    if (inner.findDueMatchesByNextPollAt) {
      wrapped.findDueMatchesByNextPollAt = async (params) => {
        bump("read", params.collection);
        return inner.findDueMatchesByNextPollAt!(params);
      };
    }
    if (inner.findEarliestNextPollAt) {
      wrapped.findEarliestNextPollAt = async (params) => {
        bump("read", params.collection);
        return inner.findEarliestNextPollAt!(params);
      };
    }
    if (inner.findEarliestChampionPollAt) {
      wrapped.findEarliestChampionPollAt = async (params) => {
        bump("read", params.collection);
        return inner.findEarliestChampionPollAt!(params);
      };
    }
    if (inner.findAnomalyPage) {
      wrapped.findAnomalyPage = async (params) => {
        bump("read", params.collection);
        return inner.findAnomalyPage!(params);
      };
    }
    if (inner.countPredictionsByMatchGroupedByResult) {
      wrapped.countPredictionsByMatchGroupedByResult = async (params) => {
        bump("read", params.collection);
        return inner.countPredictionsByMatchGroupedByResult!(params);
      };
    }
    return wrapped;
  }

  return { db: wrap(db), counter };
}
