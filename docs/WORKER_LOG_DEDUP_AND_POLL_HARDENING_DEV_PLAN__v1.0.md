# 后台日志去重折叠与轮询防放大优化开发文档 v1.0

> **文档状态**：待实施  
> **目标**：消除后台 Worker 持续故障时的重复日志刷屏，补齐 `5d` `LiveMatch` 缓存限流复用，并降低冠军轮询失败重试频率  
> **前端影响评估**：**完全只动后端服务，不影响前端小程序（`miniprogram/`）、云函数与任何对外 HTTP 接口返回结构，也无需修改数据库 Schema。**

---

## 1. 背景与问题清单

基于对 `/var/log/football/worker.log`、`periodic.log` 及后台代码路径的联合排查，当前虽已解决 `one_hour_recheck_primary_unavailable` 死循环，但代码里仍存在三类可预见的“同内容日志连续刷屏 / 重复重试”风险：

1. **所有后台循环日志缺少出口去重保护**
   - `src/jobs/worker.ts`（如 `jobs_worker_tick_error`、`jobs_worker_wake_query_error`、`jobs_worker_tick_skipped`）
   - `src/application/due-match-observer.ts`（`due_match_poll_observe_failed`、`due_match_poll_fallback_observe_failed`）
   - `src/application/provider-window-loader.ts`（`[provider_window_league_failed]`）
   - `src/infrastructure/postgres-document-db.ts`（`pg_savepoint_recovery_failed`、`pg_rollback_failed`）
   - 一旦数据库短时抖动、上游持续超时或单个 tick 卡死，每分钟都会连续打印仅时间戳 / `duration_ms` 不同的重复日志。
2. **`5d` `LiveMatch` 缓存遇预算拒绝仍会清空（与 `PostFinishVerify` 不一致）**
   - `src/provider/registry.ts:584-589` 已针对 `PostFinishVerify` 的 `windowRequestCache` 保留 `ProviderBudgetDeniedError` 缓存；
   - 但 `src/provider/registry.ts:538-541` 的 `liveRequestCache` 在 `catch` 中仍无条件置 `null`，高峰期多联赛同时开赛且撞 5d 限流时，同 tick 后续联赛会重复撞限流并输出多条 `provider_request(status=0)`。
3. **冠军轮询失败固定 10 分钟高频重试**
   - `src/application/champion-poll.ts:8-9` 固定 `CHAMPION_POLL_INTERVAL_MS = 10 * 60 * 1000`，`CHAMPION_POLL_TIMEOUT_MS = 72 * 60 * 60 * 1000`。
   - 当 Wikidata 超时或 429 时（如 `champion_poll_failed`），72 小时内每 10 分钟打一次，最多连续重试 432 次。

---

## 2. 边界与前端零影响声明

| 维度 | 是否修改 | 说明 |
|---|---|---|
| 小程序端（`miniprogram/`） | **不改** | 不涉及页面、分享、接口入参或展示逻辑 |
| 网关 / 云函数对外 API | **不改** | 不改任何路由、响应体、状态码与字段 |
| PostgreSQL 表结构与历史数据 | **不改** | 不新增集合/列，不执行数据库迁移脚本 |
| 后端改动范围 | **仅 `src/jobs/`、`src/provider/`、`src/application/`** | 仅影响后台 Worker / Tick 调度与日志输出 |

> 若后续实施中发现任何需要改动接口字段或小程序逻辑的情况，必须先暂停并单独确认；按当前方案 **100% 可做到仅动后端服务，不影响小程序**。

---

## 3. 详细改动方案

### 改动一：Worker / Tick 日志出口连续重复折叠（兜底所有循环报错）

#### 3.1 新增轻量工具 `src/jobs/log-dedup.ts`

设计一个纯内存日志包装器 `createDedupLog(emit, options)`：

- **签名计算（`logSignature(entry)`）**：
  - 对 `entry` 做浅拷贝并剥离易变字段：`at`、`ts`、`time`、`timestamp`、`now`、`server_now`、`date`、`duration_ms`、`next_wake_at`、`next_wake_in_ms`。
  - 序列化为稳定字符串作为签名（键名排序或固定 `JSON.stringify`）。
- **折叠策略**：
  - 维护 `lastSignature`、`consecutiveCount`、`suppressedCount`、`windowStartedAt`、`lastSample`。
  - 同一签名连续出现第 `1`、`2` 次：直接透传调用 `emit(entry)`，保留首尾现场。
  - 同一签名连续出现第 `>= 3` 次：不再逐条调用 `emit`，仅累加 `suppressedCount += 1` 并更新 `lastSample = entry`。
  - 当发生以下任一条件且 `suppressedCount > 0` 时，先补发一条汇总日志，再输出当前新日志：
    1. 来了不同签名的日志；
    2. 距离 `windowStartedAt` 已满汇总窗口（默认 `10 * 60_000` ms，即 10 分钟）；
    3. 外部显式调用 `flush()`（在 worker 优雅退出 `stop()` 或单次 `executeJobsTick` 结束时调用）。
- **汇总日志格式**：
  ```json
  {
    "event": "log_suppressed",
    "suppressed_count": 12,
    "window_ms": 600000,
    "last_at": "2026-12-03T12:10:00.081Z",
    "sample": { "event": "jobs_worker_tick_error", "message": "..." }
  }
  ```
- **生命周期事件豁免**：
  - `jobs_worker_started`、`jobs_worker_stopped` 不参与抑制计数（遇到时直接 `flush()` 后原样输出）。

#### 3.2 接线位置

1. `src/jobs/worker.ts`：
   - 当 `options.log` 未传入（即生产默认 `stdoutLog`）时，用 `createDedupLog(stdoutLog)` 作为 worker 的默认 `log`；
   - 在 `stop()` 清理前调用 `dedupLog.flush()`，确保进程退出前吐出剩余抑制统计。
2. `src/jobs/tick.ts`：
   - 当独立 CLI（`runJobsTick`）直接运行且未传 `options.log` 时，同样用 `createDedupLog(stdoutLog)`，并在 `finally` 中 `flush()`。
   - 测试中显式传入自定义 `options.log` 时保持原样透传，避免破坏既有单测对日志条数的断言。

---

### 改动二：补齐 `5d` `LiveMatch` 缓存的预算拒绝复用

#### 3.1 修改文件：`src/provider/registry.ts`

定位 `src/provider/registry.ts:535-541`：

```ts
let allLive: readonly ApiFootballFixture[];
try {
  allLive = await this.liveRequestCache.value;
} catch (error) {
  if (
    !(error instanceof ProviderBudgetDeniedError) &&
    this.liveRequestCache?.key === cacheKey
  ) {
    this.liveRequestCache = null;
  }
  throw error;
}
```

#### 3.2 预期效果

- 与同文件 `PostFinishVerify`（`registry.ts:584-589`）语义完全对齐。
- 同一个 tick 内多个 `5d` 联赛依次进入 `LiveMatch` 分支时，如果第 1 个联赛触发本地 `ProviderBudgetDeniedError`（含 `ProviderBudgetDeferredError`），后续联赛直接复用该拒绝结果，不再重复走 `withRequest`、不再重复扣探针并刷出 `provider_request(status=0)`。
- 网络错误、HTTP 5xx/429、格式错误等非预算拒绝异常仍会清空 `liveRequestCache`，不影响正常容错。

---

### 改动三：冠军轮询失败退避阶梯

#### 3.1 修改文件：`src/application/champion-poll.ts`

当前固定间隔：
```ts
export const CHAMPION_POLL_TIMEOUT_MS = 72 * 60 * 60 * 1000;
export const CHAMPION_POLL_INTERVAL_MS = 10 * 60 * 1000;
```

调整为阶梯退避（保留 `CHAMPION_POLL_INTERVAL_MS` 常量导出以兼容现有引用与测试，新增退避表）：

```ts
export const CHAMPION_POLL_BACKOFF_MS = [
  10 * 60 * 1000,      // 第 1 次失败后：10 分钟
  30 * 60 * 1000,      // 第 2 次失败后：30 分钟
  60 * 60 * 1000,      // 第 3 次失败后：1 小时
  3 * 60 * 60 * 1000,  // 第 4 次及以后：3 小时
] as const;

export function nextChampionPollDelayMs(attemptsAfterFailure: number): number {
  const index = Math.min(
    Math.max(0, attemptsAfterFailure - 1),
    CHAMPION_POLL_BACKOFF_MS.length - 1,
  );
  return CHAMPION_POLL_BACKOFF_MS[index]!;
}
```

在 `applyChampionPollResult`（`src/application/champion-poll.ts:120-124`）中使用：
```ts
const nextAttempts = (state.champion_poll_attempts ?? 0) + 1;
const patch: ChampionPollOutcomePatch = {
  champion_status: "polling",
  champion_next_poll_at: new Date(now.getTime() + nextChampionPollDelayMs(nextAttempts)),
  champion_poll_attempts: nextAttempts,
};
```

#### 3.2 兼容与边界检查

- `CHAMPION_POLL_TIMEOUT_MS`（72 小时）上限不变，超时仍转 `needs_review` 并把 `champion_next_poll_at` 置空。
- `champion_source === "manual"` 的人工覆盖优先逻辑不变。
- `league-season-maintenance.ts` 与 `worker.ts` 仅读取 `champion_next_poll_at`，无需改动调用方。

---

## 4. 测试与验收计划

### 4.1 新增 / 更新单元测试

1. **日志去重折叠单测**（建议 `tests/jobs/log-dedup.test.ts` 或对应测试目录）：
   - 连续 5 条仅 `at` / `duration_ms` 不同的报错 → 只输出前 2 条，第 3–5 条被折叠；
   - 插入不同事件或超过 10 分钟窗口 → 自动输出 `log_suppressed(suppressed_count: 3)`；
   - 调用 `flush()` → 立即输出未刷新的 `suppressed_count`；
   - `jobs_worker_started` / `jobs_worker_stopped` 不被折叠。
2. **`LiveMatch` 预算拒绝缓存单测**（更新 `registry` 相关测试）：
   - 同一 `now` 下两个 `5d` 联赛走 `LiveMatch`，第一个抛出 `ProviderBudgetDeniedError` 时，第二个复用同一失败且底层适配器只被调用 1 次。
3. **冠军轮询退避单测**（更新 `champion-poll` 相关测试）：
   - 验证连续失败时 `champion_next_poll_at` 依次为 `+10m`、`+30m`、`+1h`、`+3h`，且达到 72h 后仍正常进入 `needs_review`。

### 4.2 全量回归命令

```bash
npm run typecheck
npm run build
npm test
```

### 4.3 生产验证标准

重启 worker 观察 `/var/log/football/worker.log`：
- 不再出现连续 >2 条仅时间戳/`duration_ms` 不同的重复报错；
- 出现持续异常时每 10 分钟至多看到一条 `log_suppressed` 汇总；
- `champion_poll_failed` 重试间隔逐步拉长至 3 小时。

---

## 5. 回滚方案

三项改动均为纯后端局部逻辑且无库表/配置变更：
- 若需回滚，直接 `git revert` 对应提交后重新 `npm run build` 并重启 `worker` 进程即可，零数据迁移成本。
