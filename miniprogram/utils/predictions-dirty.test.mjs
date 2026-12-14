import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const UTIL_JS = join(HERE, "predictions-dirty.js");

const originalWx = Object.getOwnPropertyDescriptor(globalThis, "wx");

function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

function loadCommonJs(filePath, requireShim) {
  const module = { exports: {} };
  const factory = runInThisContext(`(function (module, exports, require) {\n${readFileSync(filePath, "utf8")}\n})`, {
    filename: filePath,
  });
  factory(module, module.exports, requireShim);
  return module.exports;
}

function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  setGlobal("wx", {
    getStorageSync(key) {
      return store.get(key);
    },
    setStorageSync(key, value) {
      store.set(key, value);
    },
    removeStorageSync(key) {
      store.delete(key);
    },
  });
  return store;
}

function loadUtil() {
  return loadCommonJs(UTIL_JS, () => {
    throw new Error("predictions-dirty should not require other modules");
  });
}

function entriesOf(store) {
  const marker = store.get("my_predictions_dirty");
  expect(marker).toMatchObject({ entries: expect.any(Object) });
  return marker.entries;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-13T00:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  if (originalWx) Object.defineProperty(globalThis, "wx", originalWx);
  else delete globalThis.wx;
});

describe("predictions-dirty", () => {
  it("stores per-account versions and increases them monotonically", () => {
    const store = installStorage();
    const util = loadUtil();
    const first = util.markPredictionsDirty({ userId: "user-a" });
    expect(entriesOf(store)).toEqual({ "user-a": first.version });

    vi.setSystemTime(new Date("2026-12-13T00:00:00.000Z"));
    const second = util.markPredictionsDirty({ userId: "user-a" });
    expect(second.version).toBe(first.version + 1);
    expect(entriesOf(store)).toEqual({ "user-a": second.version });
  });

  it("keeps other accounts' entries when one of them submits", () => {
    const store = installStorage();
    const util = loadUtil();
    util.markPredictionsDirty({ userId: "user-a" });
    const bVersion = util.markPredictionsDirty({ userId: "user-b" }).version;

    expect(entriesOf(store)).toMatchObject({ "user-b": bVersion });
    expect(util.readPredictionsDirty("user-a").pending).toBe(true);
    expect(util.readPredictionsDirty("user-b")).toMatchObject({ pending: true, version: bVersion });
    expect(util.readPredictionsDirty("user-c").pending).toBe(false);
  });

  it("keeps the last-version counter after clearing one account's entry", () => {
    const store = installStorage();
    const util = loadUtil();
    const marker = util.markPredictionsDirty({ userId: "user-a" });
    const snapshot = util.readPredictionsDirty("user-a");
    expect(util.clearPredictionsDirty(snapshot)).toBe(true);
    expect(store.has("my_predictions_dirty")).toBe(false);
    expect(store.get("my_predictions_dirty_last_version")).toBe(marker.version);

    const next = util.markPredictionsDirty({ userId: "user-a" });
    expect(next.version).toBeGreaterThan(marker.version);
  });

  it("does not let an unknown account read or clear another account's marker", () => {
    installStorage();
    const util = loadUtil();
    util.markPredictionsDirty({ userId: "user-b" });

    expect(util.readPredictionsDirty("")).toMatchObject({ pending: false, scope: "unconfirmed" });
    expect(util.readPredictionsDirty("user-a")).toMatchObject({ pending: false, scope: "unconfirmed" });
    expect(util.clearPredictionsDirty({ pending: true, scope: "owned", userId: "user-a", version: 1 })).toBe(false);
    expect(util.readPredictionsDirty("user-b").pending).toBe(true);
  });

  it("does not clear a newer marker written while the refresh was in flight", () => {
    const store = installStorage();
    const util = loadUtil();
    util.markPredictionsDirty({ userId: "user-a" });
    const snapshot = util.readPredictionsDirty("user-a");
    util.markPredictionsDirty({ userId: "user-a" });

    expect(util.isPredictionsDirtyUnchanged(snapshot)).toBe(false);
    expect(util.clearPredictionsDirty(snapshot)).toBe(false);
    expect(store.has("my_predictions_dirty")).toBe(true);
  });

  it("treats legacy booleans as a refresh hint and removes them only when unchanged", () => {
    const store = installStorage({ my_predictions_dirty: true });
    const util = loadUtil();
    const snapshot = util.readPredictionsDirty("user-a");
    expect(snapshot).toMatchObject({ pending: true, scope: "legacy", version: null });

    const newer = util.markPredictionsDirty({ userId: "user-a" });
    expect(util.clearPredictionsDirty(snapshot)).toBe(false);
    expect(entriesOf(store)).toMatchObject({ "user-a": newer.version });

    const ownedSnapshot = util.readPredictionsDirty("user-a");
    expect(util.clearPredictionsDirty(ownedSnapshot)).toBe(true);
    expect(store.has("my_predictions_dirty")).toBe(false);
  });

  it("keeps identity-unknown markers in session memory and merges them into the account later", () => {
    const store = installStorage();
    const util = loadUtil();
    util.resetSessionPredictionsDirty();
    for (const [key] of store) store.delete(key);

    const pending = util.markPredictionsDirty({});
    // 账号未知时只记内存，不落盘，避免重启后其他账号继承这条标记。
    expect(store.has("my_predictions_dirty")).toBe(false);
    expect(util.readSessionPredictionsDirty()).toMatchObject({ version: pending.version });
    expect(util.readPredictionsDirty("")).toMatchObject({ pending: true, scope: "session" });

    const snapshot = util.readPredictionsDirty("user-a");
    expect(snapshot).toMatchObject({ pending: true, scope: "owned", userId: "user-a" });
    expect(entriesOf(store)).toMatchObject({ "user-a": pending.version });
    expect(util.clearPredictionsDirty(snapshot)).toBe(true);
    expect(util.readSessionPredictionsDirty()).toBeNull();
  });

  it("[WT-07] exposes the in-session version while the account is unknown and merges the newer one on return", () => {
    installStorage();
    const util = loadUtil();
    const v1 = util.markPredictionsDirty({ userId: "user-a" });
    const v2 = util.markPredictionsDirty({});
    expect(v2.version).toBeGreaterThan(v1.version);

    // 续登录期间账号 ID 被清空：仍能读到本会话的 V2。
    const snapshot = util.readPredictionsDirty("");
    expect(snapshot).toMatchObject({ pending: true, scope: "session", version: v2.version });

    // V2 刷新成功后不再重复刷新，但版本仍保留给 A 确认后合并。
    expect(util.clearPredictionsDirty(snapshot)).toBe(true);
    expect(util.readPredictionsDirty("")).toMatchObject({ pending: false });
    expect(util.readPredictionsDirty("user-a")).toMatchObject({ pending: true, scope: "owned", version: v2.version });
    expect(util.readPredictionsDirty("user-a").version).toBeGreaterThan(v1.version);
  });

  it("[WT-07/WT-10] persists the session version for the confirmed account and keeps B's version untouched", () => {
    const store = installStorage();
    const util = loadUtil();
    const bVersion = util.markPredictionsDirty({ userId: "user-b" }).version;
    const sessionVersion = util.markPredictionsDirty({}).version;

    // 当前会话（账号未知）仍能触发刷新。
    expect(util.readPredictionsDirty("")).toMatchObject({ pending: true, scope: "session", version: sessionVersion });

    // 确认当前账号是 A：V2 独立落盘到 A，B 保持 V1。
    const snapshot = util.readPredictionsDirty("user-a");
    expect(snapshot).toMatchObject({ pending: true, scope: "owned", userId: "user-a", version: sessionVersion });
    expect(entriesOf(store)).toEqual({ "user-a": sessionVersion, "user-b": bVersion });

    // A 刷新成功后不再待刷新；B 的版本严格不变，连续读取或“重启”都不变。
    expect(util.clearPredictionsDirty(snapshot)).toBe(true);
    expect(util.readPredictionsDirty("user-a").pending).toBe(false);
    expect(util.readPredictionsDirty("user-b")).toMatchObject({ pending: true, version: bVersion });
    const restarted = loadUtil();
    expect(restarted.readPredictionsDirty("user-b")).toMatchObject({ pending: true, version: bVersion });
  });

  it("[WT-09] detects a session version that appears after a legacy marker snapshot", () => {
    const store = installStorage({ my_predictions_dirty: true });
    const util = loadUtil();
    const snapshot = util.readPredictionsDirty("user-a");
    expect(snapshot).toMatchObject({ pending: true, scope: "legacy", version: null, sessionVersion: null });

    const v2 = util.markPredictionsDirty({});
    expect(util.isPredictionsDirtyUnchanged(snapshot)).toBe(false);
    expect(util.clearPredictionsDirty(snapshot)).toBe(false);

    // 账号未知时补刷可消费新版本，并连带清掉已被覆盖的旧布尔提示。
    const sessionSnapshot = util.readPredictionsDirty("");
    expect(sessionSnapshot).toMatchObject({ pending: true, scope: "session", version: v2.version });
    expect(util.clearPredictionsDirty(sessionSnapshot)).toBe(true);
    expect(store.has("my_predictions_dirty")).toBe(false);
    expect(util.readPredictionsDirty("user-a").pending).toBe(false);
  });

  it("still consumes legacy boolean and numeric markers when no new submit appears", () => {
    for (const legacy of [true, 42]) {
      const store = installStorage({ my_predictions_dirty: legacy });
      const util = loadUtil();
      const snapshot = util.readPredictionsDirty("user-a");
      expect(snapshot, String(legacy)).toMatchObject({ pending: true, scope: "legacy" });
      expect(util.clearPredictionsDirty(snapshot), String(legacy)).toBe(true);
      expect(store.has("my_predictions_dirty"), String(legacy)).toBe(false);
    }
  });

  it("drops a persisted ownerless marker instead of handing it to the next account", () => {
    const store = installStorage({ my_predictions_dirty: { userId: null, version: 77 } });
    const util = loadUtil();
    expect(util.readPredictionsDirty("user-b")).toMatchObject({ pending: false, scope: "none" });
    expect(store.has("my_predictions_dirty")).toBe(false);
  });

  it("reads a persisted marker for the same account after a restart without leaking it to others", () => {
    const store = installStorage();
    const first = loadUtil();
    first.markPredictionsDirty({ userId: "user-a" });

    // 重新加载模块等同于小程序重启：内存会话标记清空，只依赖持久化标记。
    const restarted = loadUtil();
    expect(restarted.readSessionPredictionsDirty()).toBeNull();
    expect(restarted.readPredictionsDirty("user-a")).toMatchObject({ pending: true, scope: "owned" });
    expect(restarted.readPredictionsDirty("user-b")).toMatchObject({ pending: false, scope: "unconfirmed" });

    const snapshot = restarted.readPredictionsDirty("user-a");
    expect(restarted.clearPredictionsDirty(snapshot)).toBe(true);
    expect(store.has("my_predictions_dirty")).toBe(false);
  });

  it("clears only the current user's marker when logging out", () => {
    const store = installStorage();
    const util = loadUtil();
    util.markPredictionsDirty({ userId: "user-a" });
    util.markPredictionsDirty({ userId: "user-b" });

    expect(util.clearPredictionsDirtyForUser("user-c")).toBe(false);
    expect(util.clearPredictionsDirtyForUser("user-a")).toBe(true);
    expect(entriesOf(store)).toMatchObject({ "user-b": expect.any(Number) });
    expect(util.readPredictionsDirty("user-b").pending).toBe(true);
  });

  it("[F04] keeps no unreachable owner branch and no session-owned scope", () => {
    const source = readFileSync(UTIL_JS, "utf8");
    expect(source).not.toContain("session-owned");
    // readState 只产出 none/legacy/entries/ownerless，读取函数不得再落到兜底 entries 分支。
    expect(source).not.toContain("持久标记属于其他账号");
  });

  it("[F08] ownerless snapshots notice an in-memory submit made after the read", () => {
    for (const persisted of [{ userId: null, version: 1 }, { userId: null }]) {
      const store = installStorage({ my_predictions_dirty: persisted });
      const util = loadUtil();
      const snapshot = util.readPredictionsDirty("");
      expect(snapshot).toMatchObject({ pending: true, scope: "ownerless", sessionVersion: null });

      util.markPredictionsDirty({});
      expect(util.isPredictionsDirtyUnchanged(snapshot)).toBe(false);
      expect(util.clearPredictionsDirty(snapshot)).toBe(false);
      expect(util.discardPredictionsDirty(snapshot, "")).toBe(false);
      expect(util.readPredictionsDirty("").pending).toBe(true);
    }
  });

  it("[F08] ownerless snapshots still consume normally when no new submit appears", () => {
    const store = installStorage({ my_predictions_dirty: { userId: null, version: 9 } });
    const util = loadUtil();
    const snapshot = util.readPredictionsDirty("");
    expect(util.isPredictionsDirtyUnchanged(snapshot)).toBe(true);
    expect(util.discardPredictionsDirty(snapshot, "")).toBe(true);
    expect(store.has("my_predictions_dirty")).toBe(false);
  });

  it("[F03] discard clears legacy, ownerless and session markers but never siblings", () => {
    const legacyStore = installStorage({ my_predictions_dirty: true });
    const legacyUtil = loadUtil();
    const legacySnapshot = legacyUtil.readPredictionsDirty("user-a");
    expect(legacyUtil.discardPredictionsDirty(legacySnapshot, "user-a")).toBe(true);
    expect(legacyStore.has("my_predictions_dirty")).toBe(false);

    const numericStore = installStorage({ my_predictions_dirty: 42 });
    const numericUtil = loadUtil();
    const numericSnapshot = numericUtil.readPredictionsDirty("user-a");
    expect(numericUtil.discardPredictionsDirty(numericSnapshot, "user-a")).toBe(true);
    expect(numericStore.has("my_predictions_dirty")).toBe(false);

    const sessionStore = installStorage();
    const sessionUtil = loadUtil();
    const aVersion = sessionUtil.markPredictionsDirty({ userId: "user-a" }).version;
    sessionUtil.markPredictionsDirty({});
    const sessionSnapshot = sessionUtil.readPredictionsDirty("");
    expect(sessionSnapshot.scope).toBe("session");
    expect(sessionUtil.discardPredictionsDirty(sessionSnapshot, "user-b")).toBe(true);
    expect(entriesOf(sessionStore)).toEqual({ "user-a": aVersion });
    expect(sessionUtil.readSessionPredictionsDirty()).toBeNull();
    expect(sessionUtil.readPredictionsDirty("user-b").pending).toBe(false);
  });

  it("[F03] discard keeps owned markers whose account is unknown, changed or missing", () => {
    const store = installStorage();
    const util = loadUtil();
    const aVersion = util.markPredictionsDirty({ userId: "user-a" }).version;
    const bVersion = util.markPredictionsDirty({ userId: "user-b" }).version;
    const snapshot = util.readPredictionsDirty("user-a");

    expect(util.discardPredictionsDirty(snapshot, "")).toBe(false);
    expect(util.discardPredictionsDirty(snapshot, "user-b")).toBe(false);
    expect(entriesOf(store)).toEqual({ "user-a": aVersion, "user-b": bVersion });

    // 版本已变化（在途新提交）时也不得清理。
    util.markPredictionsDirty({ userId: "user-a" });
    expect(util.discardPredictionsDirty(snapshot, "user-a")).toBe(false);
    expect(entriesOf(store)["user-a"]).toBeGreaterThan(aVersion);

    const ownerlessSnapshot = util.readPredictionsDirty("");
    expect(ownerlessSnapshot.pending).toBe(false);
    expect(util.discardPredictionsDirty(ownerlessSnapshot, "")).toBe(false);
  });
});
