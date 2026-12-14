/**
 * “我的预测”待刷新标记的公共读写。
 *
 * 持久格式：`{ entries: { [userId]: version } }`，按账号独立保存，互不覆盖。
 * 兼容旧格式：`true` / 数字（账号无关的提示）、`{ userId, version }`（单账号）、
 * `{ userId: null, version }`（历史无归属对象）。版本单调递增
 * （Math.max(now, lastVersion + 1)），清除标记时保留 `my_predictions_dirty_last_version`。
 * 账号 ID 未知时的提交只记在会话内存，不落盘，避免重启后被其他账号继承。
 */
const DIRTY_KEY = "my_predictions_dirty";
const LAST_VERSION_KEY = "my_predictions_dirty_last_version";

/** 账号 ID 尚未补齐时按会话保存在内存里的待刷新版本。 */
let sessionPending = null;

function safeGet(key) {
  try {
    if (typeof wx === "undefined" || typeof wx.getStorageSync !== "function") return undefined;
    return wx.getStorageSync(key);
  } catch (_error) {
    return undefined;
  }
}

function safeSet(key, value) {
  try {
    if (typeof wx === "undefined" || typeof wx.setStorageSync !== "function") return false;
    wx.setStorageSync(key, value);
    return true;
  } catch (_error) {
    return false;
  }
}

function safeRemove(key) {
  try {
    if (typeof wx === "undefined" || typeof wx.removeStorageSync !== "function") return false;
    wx.removeStorageSync(key);
    return true;
  } catch (_error) {
    return false;
  }
}

function readLastVersion() {
  const value = Number(safeGet(LAST_VERSION_KEY));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function nextVersion() {
  const version = Math.max(Date.now(), readLastVersion() + 1);
  safeSet(LAST_VERSION_KEY, version);
  return version;
}

/** 解析持久标记：entries（多账号）/ legacy（布尔或数字）/ ownerless（无归属对象）。 */
function readState() {
  const raw = safeGet(DIRTY_KEY);
  if (raw === null || raw === undefined || raw === false || raw === "") {
    return { kind: "none", entries: {}, legacyVersion: null };
  }
  if (raw === true) {
    return { kind: "legacy", entries: {}, legacyVersion: null };
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { kind: "legacy", entries: {}, legacyVersion: raw };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.entries && typeof raw.entries === "object") {
      const entries = {};
      for (const [key, value] of Object.entries(raw.entries)) {
        const ownerId = typeof key === "string" ? key.trim() : "";
        const version = Number(value);
        if (ownerId && Number.isFinite(version) && version > 0) entries[ownerId] = version;
      }
      return { kind: Object.keys(entries).length > 0 ? "entries" : "none", entries, legacyVersion: null };
    }
    const ownerId = typeof raw.userId === "string" && raw.userId.trim() ? raw.userId.trim() : "";
    const version = Number(raw.version);
    const safeVersion = Number.isFinite(version) && version > 0 ? version : null;
    if (!ownerId) return { kind: "ownerless", entries: {}, legacyVersion: safeVersion };
    if (safeVersion === null) return { kind: "legacy", entries: {}, legacyVersion: null };
    return { kind: "entries", entries: { [ownerId]: safeVersion }, legacyVersion: null };
  }
  return { kind: "legacy", entries: {}, legacyVersion: null };
}

function writeEntries(entries) {
  const keys = Object.keys(entries);
  if (keys.length === 0) {
    safeRemove(DIRTY_KEY);
    return;
  }
  safeSet(DIRTY_KEY, { entries });
}

function persistOwnedVersion(ownerId, version) {
  const state = readState();
  const entries = state.kind === "entries" ? { ...state.entries } : {};
  entries[ownerId] = Math.max(version, entries[ownerId] ?? 0);
  writeEntries(entries);
  return entries[ownerId];
}

/** 提交成功后写标记；账号已知时按账号独立落盘，未知时只记在会话内存里等待绑定。 */
function markPredictionsDirty(options = {}) {
  const userId = typeof options.userId === "string" && options.userId.trim() ? options.userId.trim() : "";
  const version = nextVersion();
  if (userId) {
    // 新的明确提交会取代账号无关的旧提示（legacy / ownerless），但不影响其他账号的条目。
    const persisted = persistOwnedVersion(userId, version);
    sessionPending = null;
    return { userId, version: persisted, scope: "owned" };
  }
  const pendingVersion = sessionPending && sessionPending.version > version
    ? sessionPending.version
    : version;
  sessionPending = { version: pendingVersion, consumed: false, ownerId: null };
  return { userId: null, version: pendingVersion, scope: "session" };
}

function sessionSnapshot(scope, ownerId) {
  return { pending: true, scope, userId: ownerId, version: sessionPending.version };
}

/**
 * 会话版本能否合并到该账号：属于其他账号或“已归属且已消费”的版本不再分配。
 * 返回可合并版本，必要时清理会话状态。
 */
function takeSessionVersionFor(ownerId) {
  if (!sessionPending) return null;
  const session = sessionPending;
  if (session.ownerId !== null && session.ownerId !== ownerId) return null;
  if (session.consumed && session.ownerId !== null) {
    sessionPending = null;
    return null;
  }
  const version = session.version;
  sessionPending = null;
  return version;
}
/**
 * 读取当前账号是否还有待刷新标记。
 * 已归属标记只在账号非空且相同时才算待刷新；账号未知时只暴露本会话内存版本，
 * 不消费也不清除其他账号的持久记录。
 */
function readPredictionsDirty(userId) {
  const ownerId = typeof userId === "string" ? userId.trim() : "";
  const state = readState();

  if (!ownerId) {
    if (sessionPending && !sessionPending.consumed) return sessionSnapshot("session", null);
    if (state.kind === "entries") {
      const anyOwner = Object.keys(state.entries)[0];
      return { pending: false, scope: "unconfirmed", userId: anyOwner, version: state.entries[anyOwner] };
    }
    if (state.kind === "legacy") {
      return { pending: true, scope: "legacy", userId: null, version: state.legacyVersion, sessionVersion: null };
    }
    if (state.kind === "ownerless") {
      const sessionVersion = sessionPending && !sessionPending.consumed ? sessionPending.version : null;
      return {
        pending: true,
        scope: "ownerless",
        userId: null,
        version: state.legacyVersion,
        sessionVersion,
      };
    }
    return { pending: false, scope: "none", userId: null, version: null };
  }

  if (state.kind === "legacy") {
    // 旧布尔/数字标记：单独记录原值和请求开始时的会话版本，供应用与清理前比较。
    const sessionVersion = sessionPending && !sessionPending.consumed ? sessionPending.version : null;
    return {
      pending: true,
      scope: "legacy",
      userId: null,
      version: state.legacyVersion,
      sessionVersion,
    };
  }

  // entries / none / ownerless 三种状态：已知账号只取自己的条目，丢弃无归属的旧对象。
  if (state.kind === "ownerless") safeRemove(DIRTY_KEY);
  let version = state.kind === "entries" ? state.entries[ownerId] ?? null : null;
  const sessionVersion = takeSessionVersionFor(ownerId);
  if (sessionVersion !== null) {
    version = persistOwnedVersion(ownerId, Math.max(sessionVersion, version ?? 0));
  }
  if (version !== null) return { pending: true, scope: "owned", userId: ownerId, version };
  if (state.kind === "entries") {
    const anyOwner = Object.keys(state.entries)[0];
    return { pending: false, scope: "unconfirmed", userId: anyOwner, version: state.entries[anyOwner] };
  }
  return { pending: false, scope: "none", userId: null, version: null };
}

function isPredictionsDirtyUnchanged(snapshot) {
  if (!snapshot || !snapshot.pending) return false;
  if (snapshot.scope === "session") {
    return sessionPending !== null
      && !sessionPending.consumed
      && sessionPending.version === snapshot.version;
  }
  if (snapshot.scope === "legacy") {
    const state = readState();
    if (state.kind !== "legacy") return false;
    if (state.legacyVersion !== snapshot.version) return false;
    const currentSessionVersion = sessionPending ? sessionPending.version : null;
    return currentSessionVersion === (snapshot.sessionVersion ?? null);
  }
  const state = readState();
  if (snapshot.scope === "owned") {
    if (state.kind !== "entries" || state.entries[snapshot.userId] !== snapshot.version) return false;
    if (sessionPending && sessionPending.version > snapshot.version) return false;
    return true;
  }
  if (snapshot.scope === "ownerless") {
    if (state.kind !== "ownerless" || state.legacyVersion !== snapshot.version) return false;
    const currentSessionVersion = sessionPending && !sessionPending.consumed
      ? sessionPending.version
      : null;
    return currentSessionVersion === (snapshot.sessionVersion ?? null);
  }
  return false;
}

/** 仅当标记仍是读取时那一版才清除；保留 last_version 计数。 */
function clearPredictionsDirty(snapshot) {
  if (!isPredictionsDirtyUnchanged(snapshot)) return false;
  if (snapshot.scope === "session") {
    const state = readState();
    if (state.kind === "legacy" || state.kind === "ownerless") {
      // 本次刷新已覆盖账号无关的旧提示：连内存版本一起消费，不再分配给某个账号。
      safeRemove(DIRTY_KEY);
      sessionPending = null;
      return true;
    }
    // 保留版本待账号确认后合并，避免续登录期间丢掉更新；消费后不再重复触发刷新。
    if (sessionPending) sessionPending = { ...sessionPending, consumed: true };
    return true;
  }
  if (snapshot.scope === "legacy") {
    sessionPending = null;
    safeRemove(DIRTY_KEY);
    return true;
  }
  if (snapshot.scope === "owned") {
    const state = readState();
    if (state.kind !== "entries") return false;
    const entries = { ...state.entries };
    delete entries[snapshot.userId];
    writeEntries(entries);
    // 已合并的会话版本随条目一起消费，避免下次读取时复活。
    if (sessionPending && sessionPending.version <= snapshot.version) sessionPending = null;
    return true;
  }
  if (snapshot.scope === "ownerless") {
    safeRemove(DIRTY_KEY);
    return true;
  }
  return false;
}

/**
 * 请求明确命中鉴权终态（401 / USER_DELETED / USER_NOT_FOUND）时丢弃待刷新标记。
 * 只有标记仍是读取时那一版才生效：无 pending 或版本已变化直接返回 false，
 * 禁止用回调时新读的快照代替。owned 仅当前非空 ID 与快照相同才按原清理；
 * session 沿用原清理对旧格式的处理，再同步置空会话标记，绝不删除 entries。
 */
function discardPredictionsDirty(snapshot, currentUserId) {
  if (!snapshot || !snapshot.pending) return false;
  if (!isPredictionsDirtyUnchanged(snapshot)) return false;
  const ownerId = typeof currentUserId === "string" ? currentUserId.trim() : "";
  if (snapshot.scope === "owned") {
    if (!ownerId || ownerId !== snapshot.userId) return false;
    return clearPredictionsDirty(snapshot);
  }
  if (snapshot.scope === "legacy" || snapshot.scope === "ownerless") {
    return clearPredictionsDirty(snapshot);
  }
  if (snapshot.scope === "session") {
    const state = readState();
    if (state.kind === "legacy" || state.kind === "ownerless") safeRemove(DIRTY_KEY);
    sessionPending = null;
    return true;
  }
  return false;
}

/** 退出登录/清除会话时按归属清理：只删当前账号的条目，其他账号与旧格式提示一并按下述规则处理。 */
function clearPredictionsDirtyForUser(userId) {
  const ownerId = typeof userId === "string" ? userId.trim() : "";
  const state = readState();
  if (state.kind === "none") return false;
  if (state.kind === "entries") {
    if (!ownerId || state.entries[ownerId] === undefined) return false;
    const entries = { ...state.entries };
    delete entries[ownerId];
    writeEntries(entries);
    return true;
  }
  safeRemove(DIRTY_KEY);
  return true;
}

function resetSessionPredictionsDirty() {
  sessionPending = null;
}

function readSessionPredictionsDirty() {
  return sessionPending;
}

/** 是否存在任意待刷新标记（含未绑定账号的会话内存版本）。 */
function hasPredictionsDirtyMarker() {
  return readState().kind !== "none" || sessionPending !== null;
}

module.exports = {
  DIRTY_KEY,
  LAST_VERSION_KEY,
  markPredictionsDirty,
  readPredictionsDirty,
  isPredictionsDirtyUnchanged,
  clearPredictionsDirty,
  discardPredictionsDirty,
  clearPredictionsDirtyForUser,
  resetSessionPredictionsDirty,
  readSessionPredictionsDirty,
  hasPredictionsDirtyMarker,
};
