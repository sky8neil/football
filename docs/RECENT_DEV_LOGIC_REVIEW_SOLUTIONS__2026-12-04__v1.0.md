# 近五日开发逻辑复核与修复方案 v1.0

- 日期：2026-12-04
- 范围：2026-11-29 至 2026-12-04 的开发文档，对照当前 `main` 代码
- 只看逻辑和功能是否按文档落地，不看安全与防御性问题
- 对照文档：
  - `docs/MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md`
  - `docs/MATCH_LIVE_STATE_LATENCY_IMPLEMENTATION_NOTES__v1.0.md`
  - `docs/NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md`
  - `docs/v0.34beta.md`

## 0. 结论与任务分拣

### 0.1 需要开发工作的清单（改代码）

| 编号 | 优先级 | 对应章节 | 开发内容 | 涉及文件 |
|---|---|---|---|---|
| **D1** | P0 | §1 | `mapErrorToHttp` 统一识别连接超时并返回 `503 + Retry-After: 1`；`assemble.ts` 补 503 日志；`cloud-function/index.ts` 去重；补 gateway 测试 | `src/api/v1/validation.ts`、`src/gateway/assemble.ts`、`src/cloud-function/index.ts` |
| **D2** | P0 | §2 | **治本**：`bsd-adapter.ts` 的 `seasonUtcBounds` 对跨年赛季复用 `seasonBounds()`（`YYYY-07-01` 至 `ZZZZ-06-30`），从源头阻断上赛季春季淘汰赛混入本赛季（若生产已误入 2025/26 脏记录则同步清理） | `src/provider/bsd-adapter.ts` |
| **D3** | P0 | §2 | **纵深防御**：`evaluateLeagueSeason` 在 `final_decides_season` 判定收官时，校验决赛 `kickoff_at` 不早于同赛季任一未终态比赛，并补单测 | `src/domain/league-season-status.ts` |
| **D4** | P1 | §2 | 欧冠 `playoff-round` / `"636"` 映射为「附加赛」展示（不破坏 `deriveMatchStage` 对 `final` 的排他保护） | `src/domain/match-stage.ts` 或 `miniprogram/utils/match-presentation.js` |
| **D5** | P2 | §2 | 放宽 `share-card.ts` 的 `ROUND_ID_PATTERN`，允许欧冠/杯赛合法非两位数 `round_id`（继续复用动态目录白名单） | `src/application/share-card.ts` |

### 0.2 不需要开发工作的清单（检查确认代码无问题）

- **已按文档正确落地、代码无问题（不动）**：
  - 开球窗口加密轮询（60s）、完赛 `confirm_ms`（主源 60s / 备源 5min）、直播比分写入与离开直播清空、结算冷却 5 分钟、tick 45 秒预算 + 90s 看门狗、手动控制隔离、夜间排查 R2–R5；
  - **半场探针调度代码**（§4：`src/application/match-poll-scheduler.ts` 的 `+6 / +9 / +12` 行为正确，无需改代码）；
  - **分享卡轮次目录聚合逻辑**（`src/infrastructure/repositories.ts:364` 的 `catalogEntry.round_ids` 为按实际比赛动态聚合，并非写死 `01–17`，`"27"/"28"/"29"` 不会被目录拒绝，无需改目录代码）。
- **仅需修订旧文档、不改代码**：
  - §3：在 `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md`（E7/明确不做）和 `v0.34beta.md`（BSD 未知状态）中标注已被后写文档覆盖；
  - §4：修正 `MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md` §4.8 表格口径（注明 `+12 分钟仍是原等待终点`）。

### 0.3 问题总览

| # | 问题 | 性质 | 建议 |
|---|---|---|---|
| 1 | 连接失败的 503 只做在云函数，VPS 网关仍回 500 | 功能未落地 | 改代码（D1） |
| 2 | 欧冠历史决赛入库后会把本赛季提前收官（及附带展示/分享卡问题） | 功能缺陷 | 改代码（D2–D5） |
| 3 | 夜间排查 E7、v0.34 与后写文档冲突 | 文档冲突 | 只改旧文档，不改代码 |
| 4 | 半场探针次数两份文档不一致 | 文档口径 | 只改方案表格，不改代码 |

---

## 1. 对外 503 没有接到正在跑的网关

### 现象

时延方案 §4.4 要求：数据库取连接失败或连接中断时，对外返回 `503 SERVICE_UNAVAILABLE`，并带 `Retry-After: 1`。实施记录把这一项标成已落地。

判断只写在云函数入口 `src/cloud-function/index.ts`。2026-12-03 那次 8 分 41 秒对外故障走的是 VPS `football-gateway`（`gateway.log`），请求进入 `src/gateway/assemble.ts` 的 catch 后直接调用 `mapErrorToHttp`。

`src/api/v1/validation.ts` 的 `mapErrorToHttp` 只认 `DomainError`。连接超时是 node-postgres 的普通异常，不是 `DomainError`，因此固定返回：

- HTTP 500
- `code: INTERNAL_ERROR`
- 无 `Retry-After`

`src/gateway/http.ts` 能把 `result.headers` 写出，但组装层在这之前已经把连接错误收成 500，头也没有。`isConnectionUnavailableError` 已经写好，云函数用了，VPS 网关没有用。

### 方案

1. 把连接错误判断收进 `src/api/v1/validation.ts` 的 `mapErrorToHttp`：命中 `isConnectionUnavailableError` 时返回 `status: 503`、`code: "SERVICE_UNAVAILABLE"`、`message: "服务暂时不可用，请稍后重试"`、`headers: { "Retry-After": "1" }`。
2. `src/gateway/assemble.ts:1241`：除 `mapped.status === 500` 打 `console.error` 外，对 `mapped.status === 503` 同步输出结构化警告日志（包含 `request_id`、`path`、`message`），避免 `gateway.log` 丢失底层 PG 连接超时的具体报错信息。
3. `src/cloud-function/index.ts:221-244`：改为复用 `mapErrorToHttp(err, requestId)`，删掉手写拼 503 的重复分支，但保留 `isConnectionUnavailableError(err)` 命中时记录 `diagnostic`（`diag_code` / `layer` / `hint` / `sdk_code`）并直接返回 `{ result: mapped }`（不再 `throw err`）。
4. 补测试：从 `handleGatewayRequest` 抛出 pg 连接超时，断言响应为 503 且带 `Retry-After: 1`（不能是 500）。

不改连接池大小，不改成功路径。

---

## 2. 欧冠已完赛的决赛会把本赛季提前收官

### 现象

夜间排查 R1 让欧冠轮次不再套 `round_max: 17`。`27` / `28` / `29` / `636` 可以首次建档。该文档写的是「联赛阶段既有档案不受影响」，没有提收官。

欧冠在 `src/domain/config.ts` 仍是 `is_cup: false`，但收官显式打开了决赛决定赛季：

```ts
// src/application/league-season-maintenance.ts
final_decides_season: league.is_cup === true || league.league_id === "champions_league"
```

`isConfirmedFinal`（`src/domain/league-season-status.ts`）的条件是：`stage === "final"`（或轮次名能推导成决赛）、比赛已完赛、有常规比分，并且 `recheck_status` 已有值或赛果来自管理员。

BSD 淘汰赛原始字段是数字 `round_number` 加 `stage`。适配器在有 `round_number` 时用数字当轮次，阶段仍来自 `stage`。`stage=final` 会写成 `match.stage = "final"`。

夜间排查核实：这 43 场淘汰赛（附加赛 `636`、四分之一决赛 `27`、半决赛 `28`、决赛 `29`）都已经 finished，而且之前全部建档失败。R1 之后决赛会第一次入库。历史场次的复查时间在过去，下一轮 tick 就会写上 `recheck_status`。今天是 2026-12-04，欧冠联赛阶段还在进行，这场历史决赛一旦满足 `isConfirmedFinal`，整个 2026/27 赛季会被收成 `completed`。

**更深层根因（为什么 2026/27 赛季里会出现已完赛的历史决赛）**：

核查 `src/provider/bsd-adapter.ts:200-212` 的 `seasonUtcBounds()`，对跨年赛季 `2026_2027` 硬编码查询 `2026-01-01` 至 `2027-12-31`（未复用 `src/domain/config.ts:728` 的 `seasonBounds`，即 `2026-07-01` 至 `2027-07-01`），导致把 **2025/26 赛季春季淘汰赛（含 2026 年 5 月决赛）** 全部拉回；且 BSD 事件不含 `event.season` 字段，`bsd-adapter.ts:99` 回落写入 `league.season_ref`（`"2026"`），于是上赛季淘汰赛被错误贴上 `2026_2027` 标签入库。同一缺陷也会波及其他通过 BSD 拉取的跨年杯赛（足总杯、国王杯、意大利杯等）。

R1 之前这些场次因 `round_max: 17` 进不了库，所以这条路径没有被触发。

### 附带展示问题

前端 `CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS` 只认轮次 9–17。附加赛入库后的 `round_id` 是 `"636"`，`playoff-round` 被 `deriveMatchStage` 排除，`stage` 为空，列表会显示成「第 636 轮」。四分之一决赛及以后靠 `stage` 仍能显示「1/4 决赛」等文案。

分享卡 `src/application/share-card.ts:97,118` 仍要求 `round_id` 匹配 `/^\d{2}$/`。核查 `src/infrastructure/repositories.ts:364`，`catalogEntry.round_ids` 是按库里实际比赛动态聚合的，**并不写死 `01–17`**，因此 `"27"` / `"28"` / `"29"` 入库后能通过格式与目录校验，但 `"636"`（及杯赛非两位数 `round_id`）会直接 422。明年春季真正进入 2026/27 淘汰赛后，这些轮次会被选到。

### 方案

1. **治本（优先）：收紧 BSD 跨年赛季拉取窗口**。修改 `src/provider/bsd-adapter.ts:200-212` 的 `seasonUtcBounds()`，对 `YYYY_ZZZZ` 跨年赛季复用 `src/domain/config.ts` 的 `seasonBounds()`（`YYYY-07-01` 至 `ZZZZ-06-30`；自然年赛季保持 `YYYY-01-01` 至 `YYYY-12-31`），从源头阻断上赛季春季淘汰赛混入本赛季（同时消除欧冠及其他 BSD 跨年杯赛的赛季污染）。若 R1 已在生产跑过，同步清理已误入 `2026_2027` 且 `kickoff_at < 2026-07-01` 的历史脏记录。
2. **纵深防御：收官条件防历史决赛误触**。在 `src/domain/league-season-status.ts` 的 `evaluateLeagueSeason` 中，`final_decides_season === true` 判定收官时除 `isConfirmedFinal` 外，再要求该决赛 `kickoff_at` 不早于同赛季任一未终态比赛（避免任何上游误标导致提前收官），并补单测验证“联赛阶段仍有 `scheduled` 比赛时历史决赛不能收官”。
3. **展示兼容（为 2026/27 真淘汰赛铺路）**：`playoff-round` 映射成可展示阶段（附加赛），注意不要影响 `src/domain/match-stage.ts:15` 对 `final` 的排他保护（可在 `MatchStage` 扩展 `"playoff"` 或在前端 `formatRound` 对 `playoff` / `"636"` 映射为「附加赛」）。
4. **分享卡轮次校验放宽**：放宽 `src/application/share-card.ts:97` 的 `ROUND_ID_PATTERN`，允许欧冠/杯赛的合法非两位数 `round_id`（如 `"636"` 或规范化阶段标识），同时继续依赖 `catalogEntry.round_ids` 动态白名单防止非法值。不改 `is_cup`，不改 `LEVEL_ELIGIBLE_LEAGUES`。

---

## 3. 文档冲突：代码跟的是后一份，旧文档没作废

两处都是后写的文档覆盖先写的文档。代码已经按后一份实现。不要把代码改回去迁就旧文。

| 先写 | 后写 | 当前代码 |
|---|---|---|
| `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md` E7 与「明确不做」：完赛识别延迟本轮不改；不调连接池；不改 gateway 超时 | 同日 `MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md`：完赛确认改为 60 秒；gateway 连接错误改 503；PG `max_connections` 作为 E7 的正式运维解法 | 完赛确认和结算冷却按后一份改了。503 只改了云函数，见 §1 |
| `v0.34beta.md` 核心约束：BSD 未知状态继续 fail-closed | 夜间排查 R2：`unresolved` 映射为 `TBD`，不再 fail-closed，也不自动改成取消 | `src/provider/bsd-adapter.ts` 把 `unresolved` 映射为 `TBD`。其他未知状态仍 fail-closed |

### 方案

1. 在夜间排查 E7 的「处置 / 明确不做」上注明：完赛延迟、连接池和 gateway 错误映射已被时延方案覆盖；其中 503 的未完成部分以本文 §1 为准。
2. 在 `v0.34beta.md` 的「BSD 未知状态继续 fail-closed」上注明：`unresolved` 已由夜间排查 R2 改为 `TBD`，其余未知状态不变。
3. 不要把完赛确认改回 5 分钟，也不要把 `unresolved` 改回失败。

---

## 4. 半场探针口径不一致，行为没有坏

时延方案 §4.8 表格写的是中场 +6 分钟、+9 分钟各探一次。实施记录写成 +6 / +9 / +12 各探一次。

`src/application/match-poll-scheduler.ts` 的实际排期是：

- 首次进入中场后，下一次在 +6 分钟
- 然后 +9 分钟
- 然后原来的中场等待终点 +12 分钟
- 12 分钟之后才进入 3 分钟的后续间隔

+12 分钟不是多出来的第四次探针，而是原 `HALFTIME_WAIT_MS` 的等待终点。行为与实施记录一致，比方案表格多写了这一次终点轮询。

### 方案

只改 `MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md` §4.8 的表格，写成「+6 分钟、+9 分钟各探一次，+12 分钟仍是原等待终点」。不改调度代码。

---

## 5. 建议落地顺序

1. §1：`mapErrorToHttp` 统一 503、`assemble.ts` 补 503 日志、`cloud-function` 去重并补 gateway 测试。
2. §2：先修 `bsd-adapter.ts` 的 `seasonUtcBounds`（治本）+ `league-season-status` 决赛兜底（防误收官），必要时清理生产误入的 2025/26 脏数据；再补附加赛展示与分享卡 `ROUND_ID_PATTERN`。
3. §3、§4：只改旧文档中的过期句子，不改对应业务代码。
