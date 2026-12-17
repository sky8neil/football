/**
 * 比赛快照合并：同一场比赛的倒退响应不能覆盖已展示的比分、阶段、分钟和观测时间。
 *
 * - 只按查询条件（联赛 + 日期）、match_id 和请求代次保存最近一次有效快照。
 * - server_now / last_valid_observed_at 倒退，或直播观测从有效变缺失时，整组保留旧快照，
 *   时钟偏移由调用方沿用旧值，延迟秒数继续增长。
 * - 资格、取消提示、封盘等字段不属于观测快照，始终取新响应。
 * - 明确更新的版本（live_score_updated_at 前进）和合法终态（结束/取消/腰斩/延期）按新响应处理。
 */

const SNAPSHOT_FIELDS = [
  "match_id",
  "match_status",
  "live_phase",
  "display_minute",
  "stoppage_time",
  "regular_home_score",
  "regular_away_score",
  "live_home_score",
  "live_away_score",
  "extra_home_score",
  "extra_away_score",
  "penalty_home_score",
  "penalty_away_score",
  "live_score_updated_at",
  "last_valid_observed_at",
  "server_now",
  "freshness",
  "freshness_thresholds_s",
  "freshness_since",
];

const END_STATUSES = ["finished", "cancelled", "abandoned", "postponed"];

function parseMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function isLiveObservation(item) {
  if (!item) return false;
  return item.match_status === "live" || item.live_phase === "halftime";
}

function isEndStatus(status) {
  return END_STATUSES.includes(status);
}

/** 只保留观测相关的字段，资格/取消提示/封盘字段不进入快照。 */
function snapshotOf(item) {
  const snapshot = {};
  if (!item || typeof item !== "object") return snapshot;
  SNAPSHOT_FIELDS.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(item, field)) snapshot[field] = item[field];
  });
  return snapshot;
}

function isSameMatch(previous, incoming) {
  if (!previous || !incoming) return false;
  if (previous.match_id && incoming.match_id && previous.match_id !== incoming.match_id) return false;
  return true;
}

/** server_now 或有效观测时间倒退、直播观测从有效变缺失，或同场非终态比分版本倒退。 */
function isSnapshotRegression(previous, incoming) {
  if (!isSameMatch(previous, incoming)) return false;
  const newServer = parseMs(incoming.server_now);
  const oldServer = parseMs(previous.server_now);
  if (newServer !== null && oldServer !== null && newServer < oldServer) return true;
  const newObserved = parseMs(incoming.last_valid_observed_at);
  const oldObserved = parseMs(previous.last_valid_observed_at);
  if (newObserved !== null && oldObserved !== null && newObserved < oldObserved) return true;
  if (oldObserved !== null && newObserved === null && isLiveObservation(previous)) return true;
  if (!isEndStatus(incoming.match_status)) {
    const newVersion = parseMs(incoming.live_score_updated_at);
    const oldVersion = parseMs(previous.live_score_updated_at);
    if (newVersion !== null && oldVersion !== null && newVersion < oldVersion) return true;
  }
  return false;
}

/** 版本明确更新（正式纠错）或出现合法终态，按新响应处理，即使时间字段倒退。 */
function isNewerSnapshotVersion(previous, incoming) {
  if (!previous || !incoming) return true;
  if (!isSameMatch(previous, incoming)) return true;
  const newVersion = parseMs(incoming.live_score_updated_at);
  const oldVersion = parseMs(previous.live_score_updated_at);
  if (newVersion !== null && (oldVersion === null || newVersion > oldVersion)) return true;
  if (isEndStatus(incoming.match_status) && !isEndStatus(previous.match_status)) return true;
  return false;
}

/** 判定新响应是否应由旧观测快照兜底保留（发生倒退且非明确新版本或合法终态）。 */
function shouldKeepPreviousSnapshot(previous, incoming) {
  if (!previous || typeof previous !== "object" || !incoming || typeof incoming !== "object") {
    return false;
  }
  if (!isSameMatch(previous, incoming)) return false;
  return isSnapshotRegression(previous, incoming) && !isNewerSnapshotVersion(previous, incoming);
}

/** 合并同一场比赛的新旧响应，同时返回是否命中倒退保留。 */
function resolveMatchSnapshot(previous, incoming) {
  if (!incoming || typeof incoming !== "object") {
    return { item: incoming, regressed: false };
  }
  const merged = Object.assign({}, incoming);
  if (!shouldKeepPreviousSnapshot(previous, incoming)) {
    return { item: merged, regressed: false };
  }
  SNAPSHOT_FIELDS.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(previous, field)) merged[field] = previous[field];
  });
  return { item: merged, regressed: true };
}

/** 合并同一场比赛的新旧响应：倒退时整组保留旧观测字段，其余字段用新响应。 */
function mergeMatchSnapshot(previous, incoming) {
  return resolveMatchSnapshot(previous, incoming).item;
}

/** 按查询条件（联赛 + 日期）与比赛 ID 隔离的快照缓存，记录产生快照的请求代次。 */
function createMatchSnapshotStore() {
  const queries = new Map();
  return {
    get(queryKey, matchId) {
      if (!queryKey || !matchId) return null;
      const bucket = queries.get(queryKey);
      if (!bucket) return null;
      return bucket.get(matchId) || null;
    },
    save(queryKey, matchId, entry) {
      if (!queryKey || !matchId || !entry) return;
      let bucket = queries.get(queryKey);
      if (!bucket) {
        bucket = new Map();
        queries.set(queryKey, bucket);
      }
      bucket.set(matchId, entry);
    },
    /** 已有快照来自更新的请求代次时，旧响应不得回填。 */
    hasNewer(queryKey, matchId, requestSerial) {
      const entry = this.get(queryKey, matchId);
      if (!entry) return false;
      if (!Number.isFinite(entry.serial) || !Number.isFinite(requestSerial)) return false;
      return entry.serial > requestSerial;
    },
    clear(queryKey) {
      if (queryKey) queries.delete(queryKey);
    },
    clearAll() {
      queries.clear();
    },
  };
}

module.exports = {
  SNAPSHOT_FIELDS,
  createMatchSnapshotStore,
  isNewerSnapshotVersion,
  isSnapshotRegression,
  mergeMatchSnapshot,
  resolveMatchSnapshot,
  shouldKeepPreviousSnapshot,
  snapshotOf,
};
