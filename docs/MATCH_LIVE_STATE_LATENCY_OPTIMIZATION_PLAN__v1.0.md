# 比赛状态链路时延与直播数据优化方案 v1.0

- 日期：2026-12-04
- 数据来源：`docs/monitoring/2026-12-03-copa-del-rey/`（已合并进 `scripts/football-live-monitor.mjs`，旧采样数据已清理）、`/var/log/football/worker.log`、`/var/log/football/gateway.log`
- 关联文档：
  - `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md`（夜间任务报错排查；其中 E7 由本文档 §2.3 补充实证，并以 §4.5 作为正式运维解法）
  - `PROVIDER_5D_RATE_LIMIT_REMEDIATION_PLAN__v1.0.md`、`WORKER_LOG_DEDUP_AND_POLL_HARDENING_DEV_PLAN__v1.0.md`（主工作区已有 19 个未提交文件落地上述两份方案，本文档 §4.3 / §4.6 与其存在重叠文件，须在其基线上增量开发，见 §7）
- 结论摘要：**直播全程无比分**、**完赛识别慢 7 分钟**、**开球识别最坏 3 分钟**、**单次上游抖动造成 8 分 41 秒对外 500**。前两项是产品可感知缺陷，后两项是可靠性缺陷。

---

## 1. 样本与数据工具

| 项 | 内容 |
|---|---|
| 监控脚本 | `scripts/football-live-monitor.mjs` |
| 监控窗口 | 2026-12-03T07:53:59Z ～ 2026-12-04T01:55:54Z |
| 采样轮次 | 每场 344 轮（赛前 15min、开球前 1min、直播中 30s、完赛后 5min） |
| 比赛 1 | BSD 655555，CD Atlético Paso 1:8 Sevilla，内部 `34787944-12ef-4333-b9ff-f430df9e895d` |
| 比赛 2 | BSD 655556，Real Ávila 1:0 Getafe，内部 `3d8cbcb1-a076-4c0c-b3ee-77d49b88ca85` |
| 数据文件 | `bsd-event-*.jsonl`（上游原始）、`internal-matches.jsonl`（内部文档）、`public-api.jsonl`（对外 API） |

本文所有时间均为 UTC；内部文档时间为 `updated_at` 真实落库时间，不是监控采样时间。

---

## 2. 观测结果

### 2.1 状态链路时延

| 环节 | 比赛 1 | 比赛 2 | 判定 |
|---|---|---|---|
| BSD 开球 → 内部 `live` | 18:02:03 → 18:04:00（**117s**） | 18:03:33 → 18:04:00（27s） | 不可接受 |
| BSD 半场 → 内部 `halftime` | 3s | 5s | 正常 |
| BSD 下半场 → 内部 `second_half` | 0s | 59s | 正常 |
| BSD 完赛 → 内部 `finished` | 19:55:28 → 20:03:00（**452s**） | 19:52:57 → 20:00:00（**423s**） | 不可接受 |
| 内部 `finished` → `settled` | 10 min | 11 min | 偏长（配置） |
| 直播中比分 | 全程 `null` | 全程 `null` | **功能缺失** |
| 分钟显示滞后（中位/最大） | 1 min / 7 min | 1 min / 4 min | 可接受（最大值为断线窗口） |

### 2.2 直播数据缺口（实证）

内部文档与对外 API 在 live 阶段从未出现比分：

```
20:00:28  public  {"match_status":"live","display_minute":90,
                   "regular_home_score":null,"regular_away_score":null}
20:05:29  public  {"match_status":"finished","regular_home_score":1,"regular_away_score":8}
```

全仓库检索 `live_home_score` / `liveScore` / `inplay_score` 均无命中，说明不是"没写进去"，而是**字段从未存在**。前端 `miniprogram/pages/matches/matches.js:659` 的逻辑是：

```js
scoreText: hasScore ? `${item.regular_home_score} : ${item.regular_away_score}` : "VS"
```

因此直播期间用户看到的是 `63′ VS`，直到完赛后第 7 分钟才出现 `1 : 8`。

### 2.3 8 分 41 秒对外中断全过程

| 时间（UTC） | 事件 | 证据 |
|---|---|---|
| 19:08:33 | BSD 开始超时（监控侧 5s abort） | `bsd-event-655555.jsonl` http_status=0 |
| 19:09:56 | worker tick 耗时 **55,121ms** 结束，`next_wake_in_ms:3853` 已过点 | `worker.log` heartbeat `duration_ms:55121` |
| 19:10:00 | 下一次 tick 启动；BSD 请求 **21,769ms** 后 `status:0` | `provider_request status:0 duration_ms:21769` |
| 19:10:00 | `due_match_poll_observe_failed: timeout exceeded when trying to connect` | `worker.log` |
| 19:10:56 / 19:13:19 / 19:15:56 | 对外 API 两场各 500 / 监控 abort | `gateway.log` 6 条 `INTERNAL_ERROR`，`public-api.jsonl` |
| 19:12:30 前后 | `jobs_worker_tick_timeout timeout_ms:150000` | `worker.log` |
| 19:19:01 | `jobs_worker_started`，服务恢复 | `worker.log` |
| 19:19:37 | 监控侧首次恢复 200 | `bsd-event-*.jsonl` |

关键数字：

- 对外不可用窗口 **8m41s**（19:10:56 → 19:19:37）。
- gateway 错误统一为 `Connection terminated due to connection timeout`（node-postgres 取连接超时，默认 `FOOTBALL_PG_CONNECTION_TIMEOUT_MILLIS=5000`）。
- 中断时长 ≈ `tick 超时 150s` + `systemd TimeoutStopSec=150s` + node 退出等待，与 `worker.log` 中 timeout 日志到 `jobs_worker_started` 相隔 6.5 分钟吻合。
- 底层余量：PG 跑在 docker 容器 `postgres-hotsearch` 里，`max_connections=30`，同时服务 `weibo_hotsearch`；football 侧 gateway 池 8、worker 池 2。

---

## 3. 问题清单与根因定位

| 编号 | 问题 | 根因 | 代码位置 |
|---|---|---|---|
| N1 | 直播全程无比分 | 数据模型、写入链路、对外 API 均无 live 分数字段 | `src/domain/types.ts:235`、`src/application/due-match-observer.ts:97` |
| N2 | 完赛识别慢 7 分钟 | 首次观测到 finished 后固定等待 5 分钟再确认 | `src/application/match-poll-scheduler.ts:15,177-214` |
| N3 | 开球识别最坏 3 分钟 | 开球前 3 分钟才进入轮询，未开球时固定 3 分钟间隔 | `src/application/match-poll-scheduler.ts:10-11,149-158` |
| N4 | 单次抖动 → 8m41s 中断 | tick 无内部预算 → 撞 150s 看门狗 → 停止超时 150s；gateway 把连接超时映射为 500 | `src/jobs/worker.ts:15,238`、`/etc/systemd/system/football-worker.service`、`src/cloud-function/index.ts:221` |
| N5 | PG 连接余量薄 | 共享实例 `max_connections=30`，三方共用，无 `application_name` 可区分 | 运维（docker 容器参数） |
| N6 | 完赛→结算再等 10 分钟 | `FINISH_TO_SETTLEMENT_DELAY_MS = 10min` | `src/application/first-settlement.ts:40` |

---

## 4. 优化方案

### 4.1 改动一（P0，纯后端）：开球窗口加密轮询

**现状**

```ts
const PRE_MATCH_LEAD_MS = 3 * MINUTE_MS;   // 开球前 3 分钟才开始轮
const NOT_STARTED_GAP_MS = 3 * MINUTE_MS;  // 未开球时每 3 分钟一次
```

开球时刻恰好落在采样最稀的区间，第一场实测晚 117s。

**改法**（`src/application/match-poll-scheduler.ts`）

```ts
const KICKOFF_TIGHT_GAP_MS = 60_000;        // 加密窗口内 60s 一次
const KICKOFF_TIGHT_AFTER_MS = 10 * MINUTE_MS; // 开球后 10 分钟仍加密

function scheduleNotStarted(match, observed, now) {
  const kickoffMs = match.kickoff_at.getTime();
  const earliest = kickoffMs - PRE_MATCH_LEAD_MS;
  if (now.getTime() < earliest) return { next_poll_at: new Date(earliest) };
  if (observed === null) return { next_poll_at: new Date(now.getTime()) };
  // 新增：开球窗口内即使 notstarted 也保持 60s 节奏
  if (now.getTime() <= kickoffMs + KICKOFF_TIGHT_AFTER_MS) {
    return { next_poll_at: addMs(now, KICKOFF_TIGHT_GAP_MS) };
  }
  return { next_poll_at: addMs(now, NOT_STARTED_GAP_MS) };
}
```

**预期**：开球识别 ≤ 90s（60s 间隔 + tick 对齐）。
**成本**：
- **BSD 赛事**：每场多 6–8 次请求，当前 BSD 配额余量 7343，可忽略（建议在夜间报错排查 R1–R3 消除 `full_schedule_verify` 15 分钟重跑后再上，避免与 E5 的 `minute_limit=30` 叠加）。
- **5d 赛事（五大联赛主源）**：5d 远端硬上限为 300 次/小时，且既有 5D 治理方案要求稳态压在 ≤ 150 次/小时。开球前 3 分钟至开球后 10 分钟加密至 60s 后，周末多场同时开球会增加分钟级窗口请求，需确保同 tick 内走 `windowRequestCache` 共享（5D 方案改动 A），并在上线后核对 5d 小时桶仍 ≤ 150。
**风险**：低。只影响 scheduled 状态的 `next_poll_at`，不动状态机判定。
**回滚**：常量回退即可，无数据迁移。

---

### 4.2 改动二（P0，纯后端）：完赛确认 5 分钟 → 60 秒

**现状**

```ts
const FINISH_CONFIRM_MS = 5 * MINUTE_MS;
```

首次看到 finished 后，`beginFinishWait()` 把 `next_poll_at` 推到 +5 分钟；`scheduleFinishConfirmation()` 要求两次 provider 一致、比分一致才 `ready_to_freeze`。实测：BSD 19:55:28 已 FT，内部 20:03:00 才 finished。

**改法**

```ts
const FINISH_CONFIRM_MS = 60_000;                 // 主源 60s 二次确认
const FINISH_CONFIRM_FALLBACK_MS = 5 * MINUTE_MS; // 备源/降级源维持 5min
```

- `beginFinishWait()` 与 `scheduleFinishConfirmation()` 的 `dueAt` 判定（`match-poll-scheduler.ts:192,209`）**必须使用同一套 `confirmMs`**（或在 `finish_first_snapshot` 中持久化 `confirm_ms`），避免 `next_poll_at` 按 5min 排期但二次校验仍按 60s 提前冻结备源（或反之导致主源卡在 `waiting`）；
- 主源（`bsd` / `5d` 直连、`fallback_source !== true`）用 60s；
- `fallback_source === true` 或 provider 不是主源时仍用 5min；
- 其余逻辑（比分一致性、`withClearedFinishSnapshot` 回退清理）保持不变。

**预期**：BSD 完赛到内部 `finished` 由 7 分钟降到 **90–120s**。
**风险**：上游 `finished → 2nd_half` 抖动会多一次确认往返，代价是 60s 后重复一次，不会误冻结（比分不一致会重建快照）。
**回滚**：常量改回 5min。

---

### 4.3 改动三（P0，后端 + systemd）：tick 预算与看门狗收敛

**现状**

- `JOBS_WORKER_TICK_TIMEOUT_MS = 150_000`，超过即整进程重启；
- `TimeoutStopSec=150`，重启最多再等 150s；
- `due-match-poll-run.ts` 对 due 比赛串行 `await`，每场最坏 10s×2 次重试 + 备源，两场就能把 tick 拖到 55s，上游再慢就撞 150s。

**改法**

1. `src/jobs/worker.ts:15`：`JOBS_WORKER_TICK_TIMEOUT_MS = 90_000`（不一步压到 60s，防止 `due-match-poll-run` 跑到 44s 进入单个 20s 慢请求后叠加 `settlement` 直接撞看门狗）；在 `onFatal` 触发前显式调用 `dedupLog.flush()`，避免看门狗杀进程时丢失日志去重方案缓冲的 `log_suppressed` 汇总。
2. `src/application/due-match-poll-run.ts`：
   - 增加 tick 级 deadline（默认 45s）：每场比赛前检查 `now < deadline`，超时则把剩余比赛 `defer` 到下一 tick，并记录 `due_match_poll_deferred_by_deadline`；
   - **优先级排序**：遍历 `matches` 前，将 `live` / 开球窗口场次排在 `oneHourRecheck` 之前，防止触发 45s deadline 时复查任务挤占直播场次导致队尾饥饿。
3. systemd：`TimeoutStopSec=150` → `20`，并保留 `Restart=on-failure`、`RestartSec=5`。

**预期**：单次上游抖动的对外中断从 8m41s 收敛到 **<2min**；tick 不再触碰看门狗。
**风险**：极端情况下比赛轮询被推迟一个 tick（60s），但状态最终一致，且比整机重启 8 分钟代价小得多。
**回滚**：unit 文件保留备份 `football-worker.service.bak-20261204`，`systemctl daemon-reload` 即回退。

---

### 4.4 改动四（P1，纯后端）：连接类错误返回 503 + Retry-After

**现状**：`src/cloud-function/index.ts:211-230` 对所有非 `DomainError` 异常一律记 500 `INTERNAL_ERROR` 后抛出；客户端拿到 500 只能报错，不会重试。

**改法**

- 在 `src/cloud-function/index.ts:211-230` 的 catch 分支识别"取连接失败"类错误（message 含 `Connection terminated due to connection timeout`、`timeout exceeded when trying to connect`，或 `err.code` 属于 pg 连接类），转换为 `SERVICE_UNAVAILABLE` 并**直接返回 `{ result: mapped }`（不再 `throw err`）**；
- `src/api/v1/validation.ts` 的 `STATUS_BY_CODE` 增加 `SERVICE_UNAVAILABLE: 503`；
- 扩展 `GatewayResponse`（`src/gateway/assemble.ts:136`）支持可选 `headers?: Record<string, string>`，并在 `src/gateway/http.ts` 中透传响应头，使 `Retry-After: 1` 实际下发到 HTTP 响应；
- 日志保留 `diag_code`，便于统计。

**预期**：客户端可自动重试；告警按 503 而非 500 分类，减少噪音。
**风险**：低。仅影响错误映射，不改变成功路径。

---

### 4.5 改动五（P1，运维）：PG 连接上限与可观测性

**现状**：`postgres-hotsearch` 容器 `max_connections=30`，与 `weibo_hotsearch` 共用；football 两个进程共 10 个连接额度，剩余不到 20，且 `application_name` 为空，出问题无法按进程归因。本项作为 `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md` 中 E7 的正式运维解法（不调 `FOOTBALL_PG_POOL_MAX`，先扩容容器上限并补观测）。

**改法**

1. `max_connections` 30 → 100（需重启容器，`shared_buffers` 同步评估；选择低峰窗口，事先通知 weibo 服务）；
2. 两个进程的连接串追加 `application_name=football-gateway` / `football-worker`；
3. 增加连接数巡检：`pg_stat_activity` 超过 70% 时告警（可并入现有 periodic 巡检）。

**预期**：消除"取连接超时"这一层风险，并为后续定位留证据。
**风险**：重启容器影响共用服务，必须单独安排窗口。

---

### 4.6 改动六（P1，后端 + 前端）：直播比分

> ⚠️ 本项**必须改前端**，需产品确认后实施。其余改动均不动小程序 UI。

**数据模型**（`src/schema/collections.ts`、`src/domain/types.ts`）

```ts
live_home_score: number | null;   // 直播中当前比分
live_away_score: number | null;
live_score_updated_at: Date | null;
```

新字段可空，向后兼容，无需回填。

**映射与写入**（`src/provider/fixture-mapper.ts`、`src/application/due-match-observer.ts`、`src/application/match-poll-apply.ts`）

- **映射层补齐**：`fixture-mapper.ts:384-392` 当前仅在 `status.kind === "finished"` 时填充 `fixture.fulltime`，live 期间恒为 `null`。须在 `NormalizedFixture` 新增 `liveScore: { home: number; away: number } | null`，当 `status.kind === "live"` 且 `raw.score?.fulltime` 为合法整数比分时提取，并确认 `bsd` 与 `5d` 两个适配器在 live 态均已填充该字段；
- live 阶段把 `liveScore` 写入 `live_*_score` 与 `live_score_updated_at`；
- 冻结完赛时写 `regular_*_score` 并清空 `live_*`；
- **明确隔离**：`live_*` 不参与 `scoring.ts` 结算、不参与 `league-season-status.ts` 的"已有结果"判定、不进 `crowd-view-model` 的 actualResult。结算链路只读 `regular_*`，因此不会污染战绩统计。

**对外 API**（`src/api/v1/*`、`src/gateway/v1.ts`）

- match 详情与列表返回 `live_home_score` / `live_away_score`；
- 现有字段语义不变，老版本小程序忽略新字段，不会崩。

**前端**（`miniprogram/utils/match-card-state.js`、`match-presentation.js`、`pages/matches/matches.js:617-660`、`pages/match-detail/*`）

- `hasScore` 判定改为：live 且有 `live_*` 时用 live 分，否则用 `regular_*`；
- 详情页 live 时显示实时比分。

**预期**：直播期间可看到 `1 : 8`，不再显示 `VS`。
**风险**：中。涉及小程序发版；需回归"预测未结算时不得泄露最终比分"的旧逻辑（预测在开球前已截止，不冲突）。

---

### 4.7 改动七（P1，配置）：结算延迟 10 分钟 → 5 分钟（稳妥首步）

`src/application/first-settlement.ts:40`：`FINISH_TO_SETTLEMENT_DELAY_MS = 10 * 60 * 1000`。

结合 §4.2 把完赛确认缩至 60s，若此处直接降到 3 分钟，首次结算将提前到真实 FT 后 ~5 分钟，上游 VAR/赛后改分触发"已结算后修正（`correction_settlement` + `level_correction_reeval`）"的概率会明显上升。**建议本期先稳妥改为 `5 * 60 * 1000`（真实 FT 到出结果约 6.5–7 分钟）**，观察 1–2 周赛果修正率后再决定是否进一步降到 3 分钟。晚到的比分修正由 `post_finish_verify` 与 `provider_reconcile` 兜底，两者已实现。

**测试影响面**：`src/application/` 与 `src/jobs/` 下有 10+ 个单测/验收测试文件硬编码了 `10 * 60 * 1000` 冷却窗口（如 `first-settlement.test.ts`、`post-finish-settlement-service.test.ts`、`acceptance-44-g/h/i` 等），修改常量时需同步核查并更新相关断言。
**风险**：低（5 分钟相比 3 分钟显著降低赛后立即改分冲突）。
**回滚**：常量回退。

---

### 4.8 改动八（P2，择期）

| 项 | 说明 |
|---|---|
| 半场盲区 | `HALFTIME_WAIT_MS = 12min` 期间完全不轮询；已在 +6min / +9min 各探一次，+12min 仍是原等待终点；12min 后进入 3 分钟后续间隔 |
| BSD changes feed | 监控里 `status-changes.jsonl` 整场 0 字节、零命中；需单独验证 `/fixtures/changes/?since=…&change=status` 的 since 语义。若可用，可替代 30s 轮询，显著省额度 |
| 监控脚本健壮性 | 旧 `bsd-match-monitor.mjs` 16:17Z 因 PG `57P01` 未捕获退出；已由 `football-live-monitor.mjs` 统一处理 pg client error 与 `unhandledRejection` |
| 分钟数本地推算 | 可存 `period_started_at`，读时按已过秒数推算分钟，消除 60s 轮询带来的 1 分钟显示滞后 |

---

## 5. 前端影响声明

| 改动 | 是否动前端 |
|---|---|
| 4.1 开球加密 | 否 |
| 4.2 完赛确认 | 否 |
| 4.3 tick 预算 / systemd | 否 |
| 4.4 503 映射 | 否 |
| 4.5 PG 参数 | 否 |
| **4.6 直播比分** | **是**（`match-card-state.js`、`match-presentation.js`、`matches.js`、`match-detail`） |
| 4.7 结算延迟 | 否 |
| 4.8 P2 | 否 |

除 4.6 外全部为后端/运维改动；4.6 单独提 PR，合并前需明确告知"修改了前端 UI"。

---

## 6. 测试与验收

### 6.1 单元测试

- `match-poll-scheduler.test.ts` 新增：
  - 开球前 3 分钟至开球后 10 分钟，`next_poll_at - now === 60s`；
  - 开球后 11 分钟起恢复 180s；
  - 主源 finished 首次观测 → `next_poll_at = now + 60s` 且 60s 后可冻结；备源 → `next_poll_at = now + 300s` 且 60s 时仍返回 `waiting`（校验 `dueAt` 与 `confirmMs` 一致）；
  - finished 后比分变化 → 重建快照，不冻结。
- `due-match-poll-run.test.ts` & `worker.test.ts`：
  - tick 超过 45s deadline 时剩余比赛 `defer`，不抛 timeout，且 live/开球场次优先于 `oneHourRecheck`；
  - 90s 看门狗触发 `onFatal` 前调用 `dedupLog.flush()`。
- `cloud-function` & `gateway/http` 错误映射：pg 连接超时 → 503 + HTTP 响应头含 `Retry-After: 1`（不抛出未捕获异常）。
- `fixture-mapper.test.ts` & `due-match-observer.test.ts`：live 态提取 `liveScore` 并写 `live_*_score`，finished 清空并写 `regular_*`。

### 6.2 回归

```bash
npx tsc -p tsconfig.json --noEmit
npm run build
npx vitest run
```

基线：307 files / 4165 passed / 49 skipped（2026-12-04 主工作区实测）。

### 6.3 生产验收标准（部署后 1–2 天）

| 指标 | 目标 |
|---|---|
| 开球 → 内部 live | ≤ 90s |
| BSD 完赛 → 内部 finished | ≤ 120s |
| 内部 finished → settled | ≤ 6min（5min 冷却 + tick 对齐） |
| 上游抖动导致的对外 500 | 0（应为 503 且 <2min 内恢复） |
| worker tick 时长 P95 | ≤ 20s，最大值 < 45s |
| 5d / BSD 请求量 | 5d 保持 ≤ 150 次/小时（不突破 5D 方案目标），BSD 增幅 < 20% |
| PG 连接峰值 | < 70% max_connections |

---

## 7. 分支、灰度与回滚

- **前置基线（必须遵守）**：主工作区现有 **19 个未提交文件**（5D 限流治理 + 日志去重方案），其中 `src/jobs/worker.ts`、`src/application/due-match-poll-run.ts`、`src/domain/types.ts`、`src/schema/collections.ts` 与本方案 §4.3 / §4.6 直接重叠。**严禁从旧 `HEAD` 直接开 worktree 开发**，必须先将这 19 个未提交文件提交并合入基线后再切分支 `feat/match-live-latency`。
- **统筹落地顺序（结合近两日 4 份文档）**：
  1. 先提交并部署主工作区 19 个未提交文件（5D 限流 + 日志去重）；
  2. 落地 `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md` R1–R4（止血 15 分钟重跑与 BSD `minute_limit`）；
  3. 落地本方案 **PR-1**（4.1 + 4.2 + 4.3，纯后端）→ 观察一场直播；
  4. 落地本方案 **PR-2**（4.4 + 4.7，错误映射 + 结算延迟）并在低峰窗口执行运维项 **4.5**（PG `max_connections` 30→100）；
  5. 产品确认后独立实施本方案 **PR-3**（4.6，含 `fixture-mapper.ts` 改造与小程序发版）。
- 回滚：`dist` 备份 tar + 源文件备份（沿用 `backups/football-deploy-<ts>/` 结构）；systemd unit 保留 `.bak`；PG 参数改回 30 并重启容器。

---

## 8. 工作量估算

| 改动 | 工作量 |
|---|---|
| 4.1 开球加密 | 0.5 人日 |
| 4.2 完赛确认 | 0.5 人日 |
| 4.3 tick 预算 + systemd | 1 人日 |
| 4.4 503 映射 | 0.5 人日 |
| 4.5 PG 参数 | 0.5 人日（含窗口协调） |
| 4.6 直播比分 | 2 人日（后端 1 + 前端 1） |
| 4.7 结算延迟 | 0.5 人日（含同步更新 10+ 处硬编码 10min 测试用例） |
| 4.8 P2 | 1 人日（择期） |

P0（4.1–4.3）合计约 2 人日，可在一场内测前完成。

---

## 9. 待确认事项

1. **直播比分是否本期做**：需要小程序发版，且涉及产品对"直播是否展示比分"的确认。
2. **PG `max_connections` 调整窗口**：容器与 `weibo_hotsearch` 共用，重启会影响该服务。
3. **结算延迟首步 5 分钟是否可接受**：先由 10 分钟降到 5 分钟观察 1–2 周赛后修正率，稳定后再决定是否进一步降到 3 分钟。
4. 4.8 的 changes feed 验证是否排进本期（若可用，可长期省额度）。

---

## 10. 附：复现与取证命令

```bash
# 1. 关键时延（旧采样已清理；新监控输出目录用 MONITOR_OUT 指定）
node -e "
const fs=require('fs');
const rows=fs.readFileSync(process.env.MONITOR_OUT+'/internal-matches.jsonl','utf8')
  .trim().split('\n').map(JSON.parse);
for (const r of rows) {
  const d=r.document;
  if (['finished','live'].includes(d.match_status))
    console.log(r.observed_at, d.match_status, d.live_phase, d.display_minute,
                d.regular_home_score, d.regular_away_score);
}"

# 2. 对外 500 窗口
grep -n "INTERNAL_ERROR" /var/log/football/gateway.log

# 3. tick 超时链
grep -n "jobs_worker_tick_timeout\|jobs_worker_started\|duration_ms\":55\|status\":0" /var/log/football/worker.log

# 4. PG 连接上限
docker exec postgres-hotsearch bash -lc 'psql -U admin -d weibo_hotsearch -tAc "show max_connections"'
```


---

## 11. `feat/nightly-job-triage` 分支 Code Review 补充优化项

> **评审范围**：`042c790..feat/nightly-job-triage`（提交 `a49c33b`、`071806a`、`707bfab`）
> **前端 UI 结论**：本次小程序直播比分改动（`match-presentation.js`、`matches.js`、`match-detail.js/wxml`）直接复用现有 `.score-bug.dark` / `.bug.dark` 设计规范，视觉层级与对比度协调，**无需额外修改 UI**。以下 4 项均为后端修复/优化项，建议在合并前补齐。

### 11.1 [高] `stale-scheduled-sweep.ts` 补齐人工控制模式隔离

- **位置**：`src/application/stale-scheduled-sweep.ts:31-36`（`isSweepable`）
- **问题**：当前 `isSweepable` 未检查 `isManualControlActive(match)`。若管理员将某场异常比赛切到 `control_mode: "manual"` 且暂留 `scheduled`（如待改期或核查），超期后会被定时清扫静默覆写为 `cancelled`，违背手动控制隔离不变量。
- **方案**：
  1. 在 `isSweepable()` 中引入并增加 `!isManualControlActive(match)` 条件（复用 `src/application/manual-match-control.ts`）；
  2. 在 `src/application/stale-scheduled-sweep.test.ts` 补充手动控制场次被跳过的单元测试。

### 11.2 [高] 统一清扫窗口与入库守卫阈值（2 天 → 7 天），避免误杀改期场次并再生 E4 阻塞告警

- **位置**：`src/application/stale-scheduled-sweep.ts:15`（`STALE_SCHEDULED_GRACE_MS`） vs `src/application/provider-schedule-sync.ts:162`（`STALE_NON_TERMINAL_FIXTURE_GRACE_MS = 7 天`）
- **问题**：清扫阈值（2 天）远小于入库守卫（7 天）。真实比赛若因天气/改期推迟 2–3 天且上游暂未标 `PST`（仍报 `NS`/`TBD`），满 2 天就会被清扫落终态 `cancelled`；此后上游在第 3–7 天继续推 `NS` 或补赛完赛 `FT` 时，走 `provider-status-sync.ts:327` 会因 `validateMatchTransition(cancelled → scheduled/finished)` 失败，**重新触发 `blocking: true` 的 `PROVIDER_STATE_CONFLICT`（E4 告警）**，且无法自动恢复完赛。
- **方案**：
  1. 将 `STALE_SCHEDULED_GRACE_MS` 由 2 天调整为 **7 天**（与 `STALE_NON_TERMINAL_FIXTURE_GRACE_MS` 对齐）；
  2. 同步更新 `src/application/stale-scheduled-sweep.test.ts` 中的时间边界用例。

### 11.3 [中] `resolveDisplayMinute()` 限定仅 `live` 态推算，且离开 `live` 态统一清空 `period_started_at` 与 `live_*_score`

- **位置**：
  - `src/application/live-minute.ts:47-68`
  - `src/application/provider-result-sync.ts:417-425`
  - `src/application/provider-status-sync.ts`（`live → postponed/cancelled/abandoned` 分支）
- **问题**：
  1. `resolveDisplayMinute()` 未校验 `match_status === MatchStatus.Live`，若比赛在直播中途转 `postponed` 或 `abandoned` 且未清 `period_started_at`，读接口会继续按当前时间把分钟数一路推到 `45` 或 `90`；
  2. `provider-result-sync.ts:417-425` 的补清分支清了 `live_home_score / live_away_score / live_score_updated_at`，但漏清了 `period_started_at: null`；`provider-status-sync.ts` 离开 `live` 转 `postponed / cancelled / abandoned` 时也未清 `live_*` 与 `period_started_at`。
- **方案**：
  1. `LiveMinuteState` 增加 `match_status?: MatchStatus | null`，`resolveDisplayMinute()` 仅在 `match.match_status === MatchStatus.Live` 时按 `period_started_at` 推算，非 `live` 状态直接返回 `stored`；
  2. 在 `provider-result-sync.ts:417-425` 补齐 `period_started_at: null`；
  3. 在 `provider-status-sync.ts` 离开 `live` 态（转 `postponed` / `cancelled` / `abandoned`）时统一清空 `live_home_score: null`、`live_away_score: null`、`live_score_updated_at: null`、`period_started_at: null`；
  4. 补充 `live-minute.test.ts` 对非 `live` 态不推算分钟的单元测试。

### 11.4 [低] `period_started_at` 增加更新阈值，消除直播期间每分钟无谓写库

- **位置**：`src/application/match-poll-apply.ts:204-210`、`src/application/provider-status-sync.ts:946-949`
- **问题**：当前每次轮询均重新计算 `now - (displayMinute - base) * 60_000` 并与旧值做毫秒级 `!==` 比较。由于轮询时刻存在几秒抖动，即便相位和比分未变，每分钟仍会触发一次无意义的 `period_started_at` 数据库写入。
- **方案**：
  - 仅在以下任一条件满足时才写入新的 `period_started_at`：
    1. `match.period_started_at == null`；
    2. `live_phase` 发生切换（如 `first_half → second_half`）；
    3. 新旧 `period_started_at` 绝对差值 `>= 90_000ms`（说明存在明显校时或中断偏移）。
  - 补充单测验证小幅秒级抖动时不重复触发 `period_started_at` 更新。
