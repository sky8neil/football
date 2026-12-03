import { describe, expect, it } from "vitest";
import {
  createSnapshotThrottle,
  SNAPSHOT_THROTTLE_MAX_ENTRIES,
  SNAPSHOT_THROTTLE_WINDOW_MS,
} from "./snapshot-throttle.js";

const NOW = new Date("2026-12-03T12:00:00.000Z");

describe("snapshot throttle", () => {
  it("同一 key 在窗口内只放行一次，超过窗口后放行", () => {
    const throttle = createSnapshotThrottle();
    expect(throttle.shouldWrite("a", NOW)).toBe(true);
    expect(throttle.shouldWrite("a", new Date(NOW.getTime() + 59 * 60_000))).toBe(false);
    expect(throttle.shouldWrite("a", new Date(NOW.getTime() + SNAPSHOT_THROTTLE_WINDOW_MS))).toBe(true);
  });

  it("key 变化立即放行", () => {
    const throttle = createSnapshotThrottle();
    expect(throttle.shouldWrite("a", NOW)).toBe(true);
    expect(throttle.shouldWrite("b", new Date(NOW.getTime() + 1000))).toBe(true);
    expect(throttle.size()).toBe(2);
  });

  it("超过容量上限时淘汰最旧项", () => {
    const throttle = createSnapshotThrottle({ maxEntries: 2, windowMs: SNAPSHOT_THROTTLE_WINDOW_MS });
    expect(throttle.shouldWrite("a", NOW)).toBe(true);
    expect(throttle.shouldWrite("b", new Date(NOW.getTime() + 1))).toBe(true);
    expect(throttle.shouldWrite("c", new Date(NOW.getTime() + 2))).toBe(true);
    expect(throttle.size()).toBe(2);
    expect(throttle.shouldWrite("a", new Date(NOW.getTime() + 3))).toBe(true);
  });

  it("容量常量为 10000", () => {
    expect(SNAPSHOT_THROTTLE_MAX_ENTRIES).toBe(10_000);
  });
});
