# 5d Provider 限流治理方案 v1.0

> **文档状态**：待评审（未动代码）
> **目标**：消除 `one_hour_recheck_primary_unavailable` 日志刷屏与 5d 请求被本地限流全量拒绝的问题
> **依据**：2026-12-03 生产日志实测 + 生产库查数 + 5d API 实测响应头

## 0. 已定案的决策（评审时不再讨论）

| # | 决策 | 日期 |
|---|---|---|
| D1 | 历史积压中 kickoff 早于 2026-12-01 的场次，**直接判 `missed`**，不进入退避表 | 2026-12-03 |
| D2 | 5d 日配额上限**暂不处理**，按 300 次/小时运行，上线后观察第一天实际表现 | 2026-12-03 |

---

## 1. 问题陈述

2026-12-03 07:03–11:05 UTC 的 `worker.log`（156,717 行）中：

| event | 行数 | 占比 |
|---|---|---|
| `one_hour_recheck_primary_unavailable` | 115,177 | 73.5% |
| `provider_request`（source=5d, status=0） | 38,703 | 24.7% |

两者合计 **98.2%**。每轮（每分钟）固定产生 **1208 条** `one_hour_recheck_primary_unavailable`（采样 12 轮全部为 1208），涉及 1140–1208 场已结束比赛，重复 96 轮。

同时 `provider_request` 中 5d 失败行呈现固定指纹：`status=0`、`duration_ms` 1–6ms、无 `quota_remaining` 字段（成功行才有）。

---

## 2. 实测证据

### 2.1 5d API 本身健康

| 验证 | 结果 |
|---|---|
| 直连 `GET /v1/fixtures?start_time&end_time`（3 个联赛各 1 次） | 全部 **HTTP 200**，返回真实赛程，耗时 870–2706ms |
| 一次窗口请求（2026-11-07 全天，per_page=100） | 返回 **27 场 / 6 个联赛**（英超、西甲、意甲、德甲、法甲、中甲），`has_more=false` |
| 响应头 | `x-ratelimit-limit: 300`、`x-ratelimit-remaining: 234`、`x-ratelimit-reset: 2026-12-03T12:00:00Z` |

**结论：5d 远端额度为 300 次/小时滚动窗口，当前 API、网络、数据格式全部正常。**

### 2.2 失败发生在本地，请求未发出

| 证据 | 数值 |
|---|---|
| 失败行 `duration_ms` | 1–6ms（占 99.6%），网络请求最短 870ms |
| 失败行 `quota_remaining` | 缺失（`registry.ts:949` 仅在拿到响应头时写入） |
| 本地分钟桶 | 07–09 点 75 个有记录分钟中 **30 个精确等于 15**（= `per_minute` 上限） |
| 本地小时桶 | 07 点、08 点 **均为 238**（= `floor(280 × 0.85)`，`PRIORITY_SHARE[PostFinishVerify]`） |
| 代码路径复现 | 分钟桶填满 15 → `{allowed:false, reason:"minute_limit"}` → `registry.ts:775` 抛 `ProviderBudgetDeferredError` |

### 2.3 供需缺口

| 项 | 数值 |
|---|---|
| 5d 供给 | 300 次/小时（远端硬上限） |
| 当前需求（理论分片） | **158 个日分片/轮** —— 1140 场待复查比赛跨 158 个比赛日，每轮全量请求 |
| 当前需求（失败放大后） | 失败删缓存导致单日最多 5 个联赛各试一次 → 上限 790 次/轮 |
| 当前需求（实测） | **388 条 `status=0`/分钟**（≈158 × 平均 2.5 个联赛） |
| 缺口 | 约 **26–50 倍**（按实测 388 次/分钟 vs 5 次/分钟） |

> 说明：`(league_id, kickoff_date)` 去重为 419 个组合，但同一天的多个联赛共享同一次窗口请求，因此真实分片数是 158，419 不是请求数。


---

## 3. 根因分析

### 根因 A：158 个比赛日远超配额，且失败删缓存导致同日重复撞限流

> **订正记录（2026-12-03）**：本文初稿判断为"recheck 传 `season` 绕开窗口批量分支"，经 agy 回查源码 + 本人复核，**该归因不成立**，已重写本节。

`registry.ts:443-447` 的 `getFixturesFromSource` 调用 `this.fetchQuery(query, sourceId)` 时**只传 2 个参数**；第 3 个形参 `fetchQuery(..., season = false)`（`registry.ts:463-466`）**恒为 `false`**。因此 `registry.ts:553` 的 `!season` 恒为 `true` —— **线上 recheck 早已进入窗口批量分支**，`one-hour-recheck-run.ts:207` 传入的 `query.season` 根本不参与这个判断。

真正的放大机制有两条：

1. **分片数超配额**：1140 场跨 **158 个比赛日**，每轮请求 158 个日分片。`windowRequestCache` 的 key 是 `jobType:now:shardStart`（`registry.ts:571-577`，**不含 league**），同一天跨联赛可共享，但 158 次/轮仍远超 5d 的 15 次/分钟上限，第 16 个分片起全部抛 `ProviderBudgetDeferredError`。
2. **失败删缓存放大**：`registry.ts:580-583` 请求失败时执行 `windowRequestCache.delete(cacheKey)`，把"-本轮已经失败过的这一天"从缓存摘掉。同一天另外 4 个联赛随后各自重新发起、再次被拒、再删一次 —— 单日失败请求从 1 次放大到最多 5 次。实测 388 条/分钟 ≈ 158 天 × 平均 2.5 个联赛，与该机制吻合。

**因此改动 A 的正确目标不是"启用窗口批量"，而是"让同一轮内的预算拒绝状态被记住"**（见 §5 改动 A）。

### 根因 B：每轮全量重试，无批大小上限

`src/application/due-match-poll-run.ts:152-174` 对 `findDueByNextPollAt` 返回的**全部**比赛逐场处理。1140 场的 `next_poll_at` 停留在 2026-12-02 17:59–18:26（已过期），因此每分钟全部被选出。

### 根因 C：失败静默返回，状态永不推进（死循环）

`src/application/result-recheck-service.ts:142-144`：

```ts
if (result.action === "not_due" || result.action === "primary_unavailable") {
  return result;      // 不写库、不改 recheck_at、不改 next_poll_at、不记次数
}
```

`one-hour-recheck-run.ts:78-84` 同时把观察异常整个吞掉：

```ts
try {
  observed = await observeOneHourRecheck(deps, fixturesByLeagueDay, match);
} catch {
  return unavailable(deps, match.match_id, "primary_request_failed");  // 无 error 详情
}
```

**后果**：任何一次失败都不会改变比赛状态，下一分钟 `isOneHourRecheckDue` 仍为 `true`，无限重试；日志也无法定位原因。

---

## 4. 目标与非目标

**目标（必须达成）**
1. 5d 请求 ≤ 150 次/小时（为 live 比分留一半额度）
2. `worker.log` 中 5d 失败日志 = 0
3. 1140 场积压 24 小时内清零或明确转为 `missed`
4. 小程序比赛页比分实时性不变

**非目标（明确不做）**
- 不升级 5d 付费套餐（请求数优化已足够，无需加钱）
- 不改 fallback 源（bsd/of）的现有角色配置
- 不做通用日志节流框架（只修本次涉及的 3 处打点）
- 不改 `fixture_not_found`（6464 次）的映射逻辑，另案处理

---

## 5. 方案设计

### 改动 A：同轮预算拒绝熔断（消除同日重复撞限流的放大）

**位置**：`src/provider/registry.ts:565-584`（窗口分片请求与 catch 块）

**改法**：`windowRequestCache` 命中失败时，**不要删除缓存键**，而是把该 `now` slot 的 5d 标记为"本轮不可用"，后续分片与联赛直接复用拒绝结果，不再发起请求。

```ts
// 同轮熔断：ProviderBudgetDeferredError 不应被当作"这一天没数据"而删缓存
} catch (error) {
  if (!(error instanceof ProviderBudgetDeniedError)) {
    if (this.windowRequestCache.get(cacheKey) === pendingWindow) this.windowRequestCache.delete(cacheKey);
  }
  throw error;
}
```

更彻底的做法（agy 建议，二者取一即可）：在 `fetchQuery` 入口用 `unavailableSourcesForSlot(jobType, now)` 记住"本轮 5d 已被预算拒绝"，后续联赛在 `requestPlan` 阶段就跳过 5d，不进入 `withRequest`。

**不改的部分**：`one-hour-recheck-run.ts:207` 的 `query.season` **保持原样**。它不参与分支判断（见 §3 订正），删掉没有收益，改动面反而变大。

**预期**：单日失败请求从最多 5 次降到 1 次；`status=0` 日志量约降 60%。**但仍不能单独解决超配额问题**，必须配合改动 B（限制分片数）。

### 改动 B：每轮最多处理 3 个比赛日（消 50 倍）

**位置**：`src/application/due-match-poll-run.ts:152-174` recheck 分支

**改法**：
1. 循环内维护 `Set<string>` 记录本轮的 `kickoff_at` 日期，超过 3 个时 `continue` 跳过剩余 recheck 场次（不更新任何字段，下一分钟自然重新进入候选）
2. 进入循环前先按 `recheck_at ASC` 对 recheck 候选排序，避免最早到期的顽固失败场次长期占满 3 天配额（agy 提出，采纳）
3. D1 清完历史积压后，冗余的 `findById` 读放大自然消失，无需额外优化

```ts
const MAX_RECHECK_DAYS_PER_TICK = 3;
const tickDays = new Set<string>();
...
if (isOneHourRecheckDue(match, deps.serverNow)) {
  const day = match.kickoff_at.toISOString().slice(0, 10);
  if (!tickDays.has(day) && tickDays.size >= MAX_RECHECK_DAYS_PER_TICK) continue;
  tickDays.add(day);
  ...
}
```

**为什么按天不按场**：一次窗口请求覆盖某一天全部联赛，同一天的场次共享缓存；按场限制会造成同一天被反复拉取，浪费额度。

**与 live_match 的兼容性**：不冲突。`isOneHourRecheckDue` 要求 `match_status === "finished"` 且 `recheck_status === "pending"`，live/scheduled 场次不会进入该分支（agy 核实）。

**预期**：每轮 ≤ 3 次 5d 请求。D1 执行后剩余积压约 240 场 / 2–3 个比赛日，1 轮即可补完。

**代价**：单场比赛复查完成时间最晚推迟约 1 小时（在 24 小时的可接受窗口内）。

### 改动 C：失败退避 + 判死（治死循环）

**新增字段**（`Match` 类型 + **schema 校验表**，两处都要改）：

| 文件:行号 | 当前 | 需改为 |
|---|---|---|
| `src/domain/types.ts:280` | `recheck_status?: "pending" \| "passed" \| "changed" \| null` | 枚举补 `"missed"` |
| `src/domain/types.ts:279` 附近 | — | 新增 `recheck_attempts?: number` |
| **`src/schema/collections.ts:348-354`** | `enum: ["pending","passed","changed"]` | 枚举补 `"missed"`；新增 `recheck_attempts: { type: "int", required: false, min: 0 }` |
| `src/domain/league-season-status.ts:25` | 同类型声明 | 补 `"missed"`（第 80 行 `recheck_status != null` 判断已兼容，不用改） |

> **agy 补充（重要，原稿遗漏）**：`recheck_status` 在 `src/schema/collections.ts:348-354` 有枚举白名单校验。只改 TS 类型不改 schema，写入 `"missed"` 会被拒。

**退避规则**（失败时更新，`result-recheck-service.ts` primary_unavailable 分支）：

| 累计次数 | 下次复查 |
|---|---|
| 1 | now + 5min |
| 2 | now + 15min |
| 3 | now + 1h |
| 4 | now + 6h |
| 5 | now + 24h |
| ≥6 | `recheck_status = "missed"`，写 `anomalies` 一条（reason=`recheck_abandoned`） |

实现方式：失败时 `recheck_at = now + backoff`、`recheck_attempts += 1`，`next_poll_at = recheck_at`。`isOneHourRecheckDue` 无需改动（仍以 `recheck_at` 判断）。**成功时（`passed`/`changed`）把 `recheck_attempts` 清零。**

**实现注意（agy 提出，采纳）**：
- `result-recheck-service.ts:143` 必须保持 `not_due` 直接返回，**只有 `primary_unavailable` 才写退避字段**，否则会把正常到期的比赛误推
- `result-recheck-service.ts:150` 的 `tx.matches.findById` 无行锁，建议改 `findByIdForUpdate` + `patchFields`，避免与后台人工操作并发覆盖
- `anomalies` 写入用 `AnomalyType.ProviderDataInvalid`、`blocking: false`

**后台影响（agy 排查结果）**：`admin-matches` 目前不展示 `recheck_status`，无需强制改；但 `src/application/admin-result-correction.ts:45-54` 的异常白名单不含 `ProviderDataInvalid`，人工改赛果后不会自动消掉 `recheck_abandoned` 异常，需走 `AdminResolveAnomalyService` 手动解除。是否加入白名单留待实施时决定。

**日志**：`one-hour-recheck-run.ts:82` 的 `catch` 补记 `error_name` / `error_message` / `error_code`，reason 细分（`budget_denied` / `network_error` / `provider_format`）。

**预期**：失败重试从每分钟 1 次降为按退避表，最坏 6 次后终结；日志带根因。

### 改动 D（可选）：recheck 轮询降到每 5 分钟

> **agy 评估后降级为可选**：做完 D1 + B + C 后，稳态每天只有 ~10–15 场完场比赛满 1 小时到期，每分钟扫一次实际也只触发 10–15 次/天，**不会出现 60 次/小时**。本改动收益很小，优先级低于 D1/A/B/C。

**若仍要实现**：没有现成 `lastAttempt` 可复用（`oneHourRecheck` 挂在 `due_match_poll` 内，不是独立 `SyncJobType`，`sync_logs` 里没有它的记录）。可行路径是在 `src/infrastructure/cloudbase-scheduler-state.ts:40-52` 的 `PERIODIC_JOB_STATE_IDS` 增加 `"one_hour_recheck"`，复用 `getPeriodicJobCycle("one_hour_recheck")` 做 5 分钟门控。

> ⚠️ **agy 指出的陷阱（必须遵守）**：**绝不能**用"传 `oneHourRecheck: undefined`"来跳过。看 `due-match-poll-run.ts:156-175`：`deps.oneHourRecheck === undefined` 时，`finished` 且已到期的待复查比赛会掉进下面的 `polled += 1` 分支，转而调用 `createDueMatchObserver` —— **同样打 5d，反而更糟**。必须显式传 `recheckEnabled: false` 之类的标记，让待复查场次仍然走 `continue`。


### 改动 E：本地 cap 对齐远端

**位置**：`src/provider/sources.ts:121-130` 5d 定义

| 参数 | 当前 | 建议 | 理由 |
|---|---|---|---|
| `per_minute` | 15 | 15（保持） | 远端按小时窗口计，允许突发 |
| `hourly_prod` | 280 | **300** | 与实测 `x-ratelimit-limit: 300` 对齐 |

> 说明：此改动是"擦干净边界"，不是解决手段。真正的解法是 A/B/C/D 降低需求。

---

## 6. 1140 场积压处置

按 **D1（先砍历史）+ A + B + C** 组合，积压会自动消化：

| 阶段 | 行为 |
|---|---|
| 第 0 步 | D1 一次性把 kickoff < 2026-12-01 的约 900 场判 `missed`，写异常留痕；积压 1140 → ~240 场 / 2–3 个比赛日 |
| 第 1 轮 | 剩余 2–3 个比赛日一次窗口拉完，成功者在 `provider_snaps` 留档后离开 pending |
| 补不到的场次 | 按 C 的退避表逐步后推，6 次后转 `missed` 并写异常 |
| 稳态 | 只处理最近 1–2 天的复查，每轮 1–2 次请求 |

**不采用**：对全部 1140 场一律判 `missed` —— 12 月内的正常积压仍走 A/B/C 补完，判死只适用于历史部分（D1）。

**一次性动作（已定案 D1）**：kickoff 早于 2026-12-01 且仍 `pending` 的历史场次（当前 1140 场中约 900 场），**直接判 `missed`**，不进入退避表。

实施要求：
1. 每条写一条 `anomalies` 记录，`reason = "recheck_abandoned_backlog"`，保留 `recheck_at` 与 `kickoff_at` 供审计
2. 脚本先 `--dry-run` 输出将影响的场次数与按联赛分布，确认后再执行
3. 不修改 `regular_home_score` / `regular_away_score`，只改 `recheck_status`
4. 执行前备份 `football_prod_matches` 中被选中的行

---

## 7. 验收标准与验证方法

```bash
# 1. 5d 请求量（每小时）
docker exec postgres-hotsearch psql -U admin -d football -c "
select document->>'bucket_start', document->>'request_count'
from football_prod.football_prod_provider_usage
where document->>'source_id'='5d' and document->>'bucket_type'='hour'
order by 1 desc limit 6;"
# 期望：≤150

# 2. 失败日志归零
grep -c '"source_id":"5d","status":0' /var/log/football/worker.log
# 期望：0

# 3. 每轮 recheck 日志量
grep -c one_hour_recheck_primary_unavailable /var/log/football/worker.log
# 期望：失败时才出现，且带 error 字段

# 4. 积压
docker exec postgres-hotsearch psql -U admin -d football -c "
select document->>'recheck_status', count(*) from football_prod.football_prod_matches
where document->>'recheck_status' in ('pending','missed') group by 1;"
# 期望：pending 在 24h 内降到 <100

# 5. 小程序实时性
# 手动核对：直播中比赛页面比分刷新间隔 ≤ 1 分钟
```

定向测试（不跑全量）：

```bash
npx vitest run src/application/one-hour-recheck-run.test.ts \
  src/application/due-match-poll-run.test.ts \
  src/application/result-recheck-service.test.ts \
  src/provider/registry.test.ts
```

---

## 8. 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 改动 A 熔断过宽（非预算错误也被缓存） | 真实网络抖动被误当成"本轮不可用"，当天少拉一次 | 只在 `ProviderBudgetDeniedError`（含 Deferred）时不删缓存，网络错误仍删缓存重试 —— 与代码示例一致 |
| 改动 B 每轮 3 天导致复查延迟 | 单场最晚推迟约 1 小时 | 在 24h 可接受窗口内；`MAX_RECHECK_DAYS_PER_TICK` 可调 |
| 改动 C 误判 `missed` | 真实比分差异漏报 | `missed` 写异常表，可人工回捞；阈值可配 |
| D1 一次性判死约 900 场 | 这批历史比分不再核对 | 已定案；`anomalies` 留痕可回捞 |
| 改动 D 与 live 共享 tick | 无 | recheck 有独立间隔判断，不影响 live 分钟级刷新 |

**回滚**：4 个改动互不依赖（A 改参数、B 改循环、C 改状态机、D 改间隔），可单独 revert；C 的字段为可选字段，旧代码读到 `undefined` 等价于 0 次尝试。

---

## 9. 分阶段实施（按 agy 评审重排）

| 阶段 | 内容 | 交付物 / 验收 |
|---|---|---|
| **P0** | **D1 一次性判死**：kickoff < 2026-12-01 且 pending 的场次 → `missed` + 写异常。脚本先 `--dry-run` | 积压从 1140 降到 ~240；`worker.log` 每分钟日志量立即下降 |
| **P1** | 改动 B（每轮最多 3 天 + 按 `recheck_at ASC` 排序）+ 改动 A（同轮预算熔断） | 5d 失败日志 = 0；请求 ≤ 3 次/轮 |
| **P2** | 改动 C（`recheck_attempts` + 退避表 + `missed` + **schema enum** + 异常写入 + 日志补 error 详情） | 重试按退避表；日志带根因 |
| **P3** | 改动 E（`hourly_prod` 280 → 300）+ 文档定稿 | 收尾 |
| P4（可选） | 改动 D（5 分钟门控）；把 `ProviderNearMatchService` 纳入窗口批量（见 §11.5） | 进一步压低稳态消耗 |

> 顺序变化说明：原方案把改动 A（当时理解为"启用窗口批量"）放 P1 且认为能降 5 倍，经 agy 核实该前提不成立。**真正见效的顺序是 D1 → B → A**，D1 一步就能把积压和分片数砍到十分之一。

---

## 10. 未验证项（如实标注）

1. ~~`x-dailylimit-*` 头未返回具体值~~ 已定案 D2：不预先处理，按 300 次/小时运行，**上线后观察第一天**；若出现 429 或 `provider_quota_observed` 剩余量异常下降，再回到本条补充日限策略。
2. ~~窗口返回的 `season_inferred: true` 是否在所有联赛都成立~~ agy 已核实：`season_inferred` 仅在 `league.season_ref === ""` 且响应无 season 字段时打标，`findFixtureForMatch` 按映射表或 `(league, home, away, kickoff±30min)` 匹配，不受影响。**仍需 P1 上线后抽样确认匹配率**。
3. 1140 场积压的真实成因（为何 `next_poll_at` 停在 12-02 18:26）未追溯到源头，只确认了"停住后无限重试"这一放大机制。
4. 本方案未覆盖 `champion_poll_failed`（14 次，`provider timeout error`）与 `provider_fixture_failure`（393 行）两项，属独立的第二、第三优先问题。
5. `ProviderNearMatchService` 每 30 分钟按 5 个联赛逐个请求、未走窗口合并（agy 指出，见 §11.5），本方案暂不处理，列为 P4 可选项。


---

## 11. agy 评审意见（2026-12-03）

> 以下为 agy 的原始评审记录，保留不改。§3 与 §5 已按其结论订正，正文为最终口径。

### 11.1 根因 A 核实与去掉 `season` 的副作用分析

1. **根因 A 的代码归因不成立**：
   - `src/provider/registry.ts:443-447` 中，`getFixturesFromSource(sourceId, query)` 调用 `this.fetchQuery(query, sourceId)`，未传第 3 个参数。
   - `fetchQuery(query, explicitSourceId, season = false)`（`src/provider/registry.ts:463-466`）第 553 行的 `!season` 判断的是**布尔形参 `season = false`**（恒为 `true`），而不是 `query.season`。
   - 因此 `src/application/one-hour-recheck-run.ts:208-217` **当前已经走进了 `registry.ts:550-588` 的 `windowRequestCache` 窗口批量分支**（`FiveDollarAdapter.fetchMergedWindowFixtures`）。
2. **线上为何仍出现数百条 `status=0` 请求与 1,208 条失败日志（真实机制）**：
   - 1,140 场分布在 158 个比赛日，每轮全量请求 158 个分片，超过 `5d` 每分钟 15 次 / 每小时 238 次上限后，第 16 个分片起全部抛出 `ProviderBudgetDeferredError`。
   - 关键放大器在 `src/provider/registry.ts:581-583`：当某天分片在 `withRequest` 中因限流抛出异常时，`catch` 块执行了 `this.windowRequestCache.delete(cacheKey)`，把失败缓存清掉。导致同一批里该日期的另外 4 个联赛（西甲/意甲/德甲/法甲）再次调用 `withRequest("5d", ...)` 重复撞限流并各自打出 `status=0` 日志。
3. **去掉 `query.season` 是否有副作用**：
   - **无功能副作用，但也无降请求效果**：`registry.ts:506-508` 在传入 `query.seasonId`（`one-hour-recheck-run.ts:212` 已传）时直接取 `query.seasonId`，不读取 `query.season`；`FiveDollarAdapter.fetchMergedWindowFixtures`（`src/provider/fivedollar-adapter.ts:162-166`）固定构造 `{ league_id: "", source_league_ref: "", season_ref: "" }`，只传 `start_time`/`end_time` 调 `GET /v1/fixtures`，既不走 `fetchSeasonFixtures`，也不依赖 `season` 参数。
   - 5d 响应中的 `season_inferred: true`（`fivedollar-adapter.ts:86`）仅在 `league.season_ref === ""` 且响应未带 `season` 字段时打标；`findFixtureForMatch` 按 `match_provider_mappings` 或 `(league_id, home, away, kickoff±30min)` 匹配，跨年赛季与跨赛季边界均不受影响。
4. **修正建议**：将改动 A 调整为**在 `registry.ts:581-583`（或同 `now` slot 的 `unavailableSources`）保留同轮预算拒绝状态**：一旦 `5d` 在当前 `now` slot 内因 `ProviderBudgetDeferredError`（`minute_limit` / `hour_limit`）被拒，本轮剩余联赛与剩余日期直接复用该拒绝结果，不再重复调 `withRequest` 刷出 `status=0` 日志。

---

### 11.2 改动 B（每轮最多 3 个比赛日）的位置、替代方案与 `live_match` 冲突分析

1. **是否与 `live_match` 的 `next_poll_at` 语义冲突**：**不冲突**。
   - `isOneHourRecheckDue`（`src/application/one-hour-recheck-run.ts:54-62`）要求 `match_status === "finished"` 且 `recheck_status === "pending"`；而 `live_match` 场次处于 `scheduled` / `live`，不会进入 recheck 分支。
   - 但注意性能副作用：当前 `due-match-poll-run.ts:152-174` 中 `findDueByNextPollAt` 把待 `live_match` 与待 `recheck` 场次混在同一份 `result.match_ids` 返回。若积压未清前只在循环内 `continue` 跳过第 4 天以后的场次，每分钟仍会对全量到期场次逐条执行 `tx/findById`（`due-match-poll-run.ts:153`），造成无效 DB 读。
2. **写法与位置优化（防饿死 & 更简等价实现）**：
   - `findDueByNextPollAt`（`src/infrastructure/cloudbase-app-repository.ts:1278-1280`）按 `compareDueByNextPollAt` 升序返回。若前 3 个最早日期全是顽固失败场次，在改动 C 退避生效前会反复占满 3 天配额。
   - **更优做法**：在 `due-match-poll-run.ts:152` 批量读取或先执行 D1 清掉 ~900 场历史积压；对需要进入 `oneHourRecheck` 的场次按 `recheck_at ASC` 排序后，再按 `kickoff_at` 日期截取前 `MAX_RECHECK_DAYS_PER_TICK = 3` 个比赛日执行，保证刚到期的新比赛与退避到期场次公平轮转。

---

### 11.3 改动 C 的退避表评估与 `recheck_status = "missed"` 全量影响清单

1. **退避表评估**：`5min → 15min → 1h → 6h → 24h → missed`（6 次尝试覆盖约 31h20m）**合理**。既能抗住上游短暂维护，又能在 24h 后果断终止死循环。
   - **实现注意点**：
     - `src/application/result-recheck-service.ts:143` 必须保留 `not_due` 直接返回、**仅对 `primary_unavailable` 写退避字段**；
     - `result-recheck-service.ts:150` 当前使用 `tx.matches.findById`（无行锁），建议改为 `findByIdForUpdate` + `patchFields`，防止与后台操作并发覆盖；
     - 复查成功（`passed` / `changed`）时建议同步将 `recheck_attempts` 置 `0`（或保持语义清晰）。
2. **`recheck_status` 新增 `"missed"` 需同步修改的调用点清单**：

| 文件:行号 | 当前代码 / 语义 | 需同步修改内容 |
|---|---|---|
| `src/domain/types.ts:280` | `recheck_status?: "pending" \| "passed" \| "changed" \| null;` | 补充 `"missed"`，并新增 `recheck_attempts?: number;` |
| `src/schema/collections.ts:353` | `recheck_status: { ..., enum: ["pending", "passed", "changed"] }` | 枚举补充 `"missed"`，并补充 `recheck_attempts: { type: "int", required: false, min: 0 }` |
| `src/domain/league-season-status.ts:25` | `recheck_status?: "pending" \| "passed" \| "changed" \| null;` | 补充 `"missed"`；第 80 行 `isConfirmedFinal` 为 `match.recheck_status != null \|\| match.result_source === "admin"`，`"missed"` 满足 `!= null`，**赛季收官逻辑兼容，无需改第 80 行** |
| `src/application/result-recheck-service.ts:65-75, 137-188` | `OneHourRecheckResult` 联合类型与 `applyOneHourRecheck` | 新增退避返回分支与 `missed` 状态落库、`anomalies` 写入（用 `AnomalyType.ProviderDataInvalid`，`blocking: false`） |
| `src/application/one-hour-recheck-run.ts:57` | `(match.recheck_status ?? "pending") !== "pending"` | 逻辑已兼容（`"missed"` 自动跳过），需补充单测验证 |
| `src/api/v1/admin-matches.ts:62-84` / `src/application/admin-matches.ts` / `admin/app.js` | 当前未枚举或展示 `recheck_status` | **无需强制改动**；若需在后台修正赛果后自动消掉 `recheck_abandoned` 异常，注意 `src/application/admin-result-correction.ts:45-54` 的白名单目前不含 `ProviderDataInvalid`，需人工走 `AdminResolveAnomalyService` 解除或按需评估是否加入白名单 |

---

### 11.4 改动 D（recheck 每 5 分钟一轮）与现有 tick 调度的接线方案

1. **现网调度现状**：
   - `oneHourRecheck` 并不是独立的 `SyncJobType`，而是作为回调挂在 `src/runtime/scheduled-jobs.ts:1393-1406` 的 `pollDueMatches` 内部；因此 `sync_logs` 中没有它的记录，无法复用 `scheduled-jobs.ts:193-216` 的 `intervalSkip`。
   - `src/jobs/worker.ts` 每分钟唤醒执行 `realtime` tick，而代码库中**不存在**文档第 218 行所说的 `lastAttempt` 持久化时间戳。
2. **接线建议与避坑指南**：
   - **量化评估**：落地 D1（清理历史积压）+ B（每次最多 3 天）+ C（最小退避 5 分钟）后，稳态下每天仅 ~10–15 场完场满 1 小时的比赛会到期，即使每分钟扫一次 `due_match_poll`，实际也只触发 10–15 次/天（不会 60 次/小时）。因此 **改动 D 属于锦上添花，优先级低于 A/B/C/D1**。
   - **若要实现 5 分钟门控**：在 `src/infrastructure/cloudbase-scheduler-state.ts:40-52` 的 `PERIODIC_JOB_STATE_IDS` 增加 `"one_hour_recheck"`，在 `scheduled-jobs.ts` 复用 `runtime.schedulerState.getPeriodicJobCycle("one_hour_recheck")` 判断距上次运行不足 5 分钟时跳过。
   - ⚠️ **关键逻辑陷阱**：**绝不能**在未到期时给 `pollDueMatches` 传 `oneHourRecheck: undefined` 来跳过！看 `src/application/due-match-poll-run.ts:156-175`：若 `deps.oneHourRecheck === undefined`，`finished` 且 `next_poll_at <= now` 的待复查场次会直接落入下方 `polled += 1` 分支去调 `createDueMatchObserver`（同样打 `5d`）！必须显式传入类似 `recheckEnabled: false` 的标记（或只控制是否执行 `runOneHourRecheckForMatch`），让待复查场次仍走 `continue` 跳过。

---

### 11.5 除 `recheck` 外其余打 `5d` 的请求放大源清单与估算

按 `src/provider/sources.ts:124-131`（`5d` 为五大联赛 `kickoff`/`live`/`result` 主源、中超 `result` 副源），全库排查结果如下：

| 路径 | 位置 | 触发频率与请求模式 | 稳态 / 异常时 5d 请求估算 | 风险等级 |
|---|---|---|---|---|
| **1. `due_match_poll` 主观察者** | `src/application/due-match-observer.ts:117-143`、`src/runtime/scheduled-jobs.ts:1345-1355` | 每 1 分钟；按 `(league_id, kickoff_date)` 缓存调 `getFixtures({ jobType: PostFinishVerify })` | 正常几十次/天；**若有赛果未冻结或阻塞异常卡住多天比赛**，每分钟对所有滞留日发请求（共享 `windowRequestCache`） | **高**（与 recheck 同源放大） |
| **2. `ProviderPostFinishVerifyService`** | `src/application/provider-post-finish.ts:91-111`、`src/application/provider-window-loader.ts:122-211, 220` | 每 3 分钟（`SYNC_TASKS_V1.post_finish_verify.intervalMinutes = 3`）；走 `windowRequestCache`（`maxShards = 3`） | 正常有完场待结算时 1–3 次/3min（约 **20–40 次/小时**）；每日 00:00 UTC 兜底最多多 3 次 | **中**（有 3 分片上限兜底） |
| **3. `ProviderNearMatchService`（遗漏点）** | `src/application/provider-near-match.ts:58-72`、`src/provider/registry.ts:597` | 每 30 分钟；路由到 `kickoff` 主源 = `5d`，**未走 `windowRequestCache`**，按 5 个联赛逐个调 `fetchFixturesByDateRange` | 5 联赛 × 1–2 天 = 5–10 次/30min（**10–20 次/小时**） | **中**（未跨联赛合并窗口） |
| **4. `ProviderLiveMatchService`** | `src/application/provider-live-match.ts`、`src/provider/registry.ts:517-549, 914` | 每 3 分钟；`5d` 单独节流 3 分钟 1 次且 5 联赛共享 `liveRequestCache` | 有比赛窗口时固定 **20 次/小时**，不随场次放大 | **低** |
| **5. `ProviderStaleRecoveryService`** | `src/application/provider-stale-recovery.ts:24, 60-65` | 每 60 分钟；`STALE_RECOVERY_ROUND_CAP = 10` 场，路由到 `result` 主源 = `5d`，逐联赛按日查询 | **1–10 次/小时** | **低** |
| **6. `secondary-score-observer`** | `src/application/secondary-score-observer.ts`、`src/provider/sources.ts:130` | 仅中超比赛冻结/复查时作为 `secondary` 触发 | 仅中超比赛日 **几~十几次/天** | **极低** |
| **7. `ProviderReconcileService`** | `src/application/provider-reconcile.ts:104` | 硬编码中超用 `sp`、其余用 `of` | **0 次** | **无** |

**补充建议**：除修复 `recheck` 外，若希望进一步压低 `5d` 稳态消耗，可把 `ProviderNearMatchService`（每 30 分钟逐联赛发 5–10 次）也纳入 `registry.ts` 的 `windowRequestCache` 跨联赛合并分支（与 `PostFinishVerify` 同理，按日共享 1 次 `GET /v1/fixtures`）。

---

## 12. 修订记录

| 版本 | 日期 | 修订内容 |
|---|---|---|
| v1.0 初稿 | 2026-12-03 | 建立方案，含根因 A/B/C 与改动 A–E |
| v1.1 | 2026-12-03 | 按 agy 评审订正：① 根因 A 原"recheck 传 season 绕开窗口批量"不成立，改为"158 日分片超配额 + 失败删缓存放大"，已回源码逐行核实；② 改动 A 由"去 season"改为"同轮预算拒绝熔断"；③ 改动 C 补充 `src/schema/collections.ts:348-354` 枚举白名单（原稿遗漏，不改会导致 `missed` 写入被拒）；④ 改动 D 降级为可选并补充"不能传 `oneHourRecheck: undefined`"的陷阱；⑤ 改动 B 增加按 `recheck_at ASC` 排序；⑥ 实施顺序改为 D1 → B → A → C；⑦ 新增 `ProviderNearMatchService` 未走窗口合并的观察项 |
| 待定 | — | P1 上线后回填实测请求量与日限观察结果 |
