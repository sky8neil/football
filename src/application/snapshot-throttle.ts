/**
 * `provider_snapshots` 错误流水进程内节流。
 *
 * 生产环境未映射/解析失败场次会在每轮定时同步重复 insert `event_type=provider_error`，
 * 单场每小时最多写 1 条即可满足诊断，且不需要任何数据库查询。
 */

export const SNAPSHOT_THROTTLE_WINDOW_MS = 60 * 60_000;
export const SNAPSHOT_THROTTLE_MAX_ENTRIES = 10_000;

export interface SnapshotThrottle {
  /** 返回 true 表示本次允许写快照；同一 key 在窗口内只放行一次。 */
  shouldWrite(key: string, now: Date): boolean;
  reset(): void;
  size(): number;
}

export function createSnapshotThrottle(options?: {
  windowMs?: number;
  maxEntries?: number;
}): SnapshotThrottle {
  const windowMs = options?.windowMs ?? SNAPSHOT_THROTTLE_WINDOW_MS;
  const maxEntries = options?.maxEntries ?? SNAPSHOT_THROTTLE_MAX_ENTRIES;
  const lastWrittenAt = new Map<string, number>();

  const evictExpired = (nowMs: number): void => {
    for (const [key, at] of lastWrittenAt) {
      if (nowMs - at >= windowMs) lastWrittenAt.delete(key);
    }
  };

  return {
    shouldWrite(key, now) {
      const nowMs = now.getTime();
      const previous = lastWrittenAt.get(key);
      if (previous !== undefined && nowMs - previous < windowMs) {
        return false;
      }
      if (lastWrittenAt.size >= maxEntries) {
        evictExpired(nowMs);
        while (lastWrittenAt.size >= maxEntries) {
          const oldest = lastWrittenAt.keys().next().value;
          if (oldest === undefined) break;
          lastWrittenAt.delete(oldest);
        }
      }
      lastWrittenAt.set(key, nowMs);
      return true;
    },
    reset() {
      lastWrittenAt.clear();
    },
    size() {
      return lastWrittenAt.size;
    },
  };
}

/** recordUnlinked（未映射/无法对齐比赛）错误快照节流。 */
export const unlinkedSnapshotThrottle = createSnapshotThrottle();

/** mapper fail-closed 错误快照节流。 */
export const mapperFailureSnapshotThrottle = createSnapshotThrottle();

/** 单测隔离用：清空所有进程内节流状态。 */
export function resetSnapshotThrottles(): void {
  unlinkedSnapshotThrottle.reset();
  mapperFailureSnapshotThrottle.reset();
}
