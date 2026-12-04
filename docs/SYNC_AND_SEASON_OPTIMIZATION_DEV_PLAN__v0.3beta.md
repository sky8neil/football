# 一起猜球吧 · 数据源调度、杯赛接入与赛季收官开发文档（v0.3beta）

- **版本**：`v0.3beta`
- **日期**：2026-12-01
- **对应需求文档**：`docs/SYNC_AND_SEASON_OPTIMIZATION_PRD__v0.3beta.md`
- **目标架构**：TypeScript（ESM）+ PostgreSQL JSONB 文档存储 + systemd 定时器 + 原生 Web 管理台 + 微信小程序

---

## 一、总体架构与模块改动清单

| 层级 | 改动 / 新增文件 | 核心职责 |
| :--- | :--- | :--- |
| **Domain & Schema** | `src/domain/enums.ts`、`src/domain/types.ts`、`src/domain/config.ts`、`src/schema/collections.ts` | 扩展 `LivePhase`、`Match` 调度与加时/点球可选字段、`LeagueSeason` 封冠轮询字段、国内杯赛配置与母联赛映射 |
| **Provider 适配器** | `src/provider/sources.ts`、`src/provider/fivedollar-adapter.ts`、`src/provider/bsd-adapter.ts`、`src/provider/sportapi-adapter.ts`、`src/provider/wikidata-champion-client.ts`（新增） | 5d 300/h 24h 窗口合并拉取；BSD 补齐五大联赛/欧冠/杯赛与 `/incidents/`；sp 月底熔断；fd 15 天纯留档；Wikidata SPARQL 冠军查询客户端 |
| **Application 调度与同步** | `src/application/match-poll-scheduler.ts`（新增）、`src/application/provider-result-sync.ts`、`src/application/provider-result-adoption.ts`、`src/application/result-recheck-service.ts`（新增）、`src/application/league-season-maintenance.ts` | 单场阶段时间线与 `next_poll_at` 计算；合并请求分发；5 分钟二次确认与 BSD 兜底；1 小时复查差异入库；真收官判定与 Wikidata 每 10 分钟封冠轮询 |
| **Runtime & Ops** | `src/runtime/scheduled-jobs.ts`、`ops/vps/football-jobs.timer`、`src/application/maintenance-cleanup.ts` | 调度周期从 3 分钟改 1 分钟（锁防重入）；新增 `fd` 15 天原始快照自动清理 |
| **API & Gateway** | `src/api/v1/matches.ts`、`src/api/v1/admin-result-reviews.ts`（新增）、`src/api/v1/admin-league-seasons.ts`、`src/gateway/assemble.ts`、`src/api/v1/openapi.yaml` | `/v1/matches` 混排同国国内杯赛并透出 `live_phase` 与加时/点球比分；管理端新增赛果复查/双源差异接口与赛季封冠状态透出 |
| **Admin 前端** | `admin/index.html`、`admin/api.js`、`admin/state.js`、`admin/app.js` | 新增「赛果复查与双源差异」Tab；增强「赛季收官与冠军」Tab 展示自动封冠状态与 Wikidata 来源 |
| **小程序端** | `miniprogram/utils/match-card-state.js`、`miniprogram/utils/match-presentation.js`、`miniprogram/pages/matches/*`、`miniprogram/pages/match-detail/*` | 展示杯赛名与轮次、细分阶段文案（上下半场/补时/中场/加时/点球）、加时/点球比分及 90 分钟常规结算提示 |

---

## 二、数据模型与 Schema 变更设计

> PostgreSQL 底层采用 JSONB 文档存储（`document` 列），所有新增字段均设为**可选/可空**，零停机兼容历史文档与现有 3,300+ 单测。

### 1. `matches` 集合新增字段（`src/domain/types.ts` & `src/schema/collections.ts`）
保留 `match_status` 6 态不变，新增以下可选字段：
```ts
export type MatchLivePhase =
  | "pre_match"
  | "first_half"
  | "first_half_stoppage"
  | "halftime"
  | "second_half"
  | "second_half_stoppage"
  | "et_first_half"
  | "et_first_half_stoppage"
  | "et_halftime"
  | "et_second_half"
  | "et_second_half_stoppage"
  | "penalties"
  | "ft"
  | "aet"
  | "pen_ft";
```
- `live_phase?: MatchLivePhase | null`：展示与调度用细分阶段。
- `display_minute?: number | null`、`stoppage_time?: number | null`：当前分钟与补时分钟（如 `45 + 2`、`105 + 1`）。
- `next_poll_at?: Date | null`：下一次到期轮询时间。
- `halftime_first_seen_at?: Date | null`：系统首次观察到中场休息的时间（用于等待 12 分钟）。
- `finish_first_seen_at?: Date | null`：首次观察到完赛的时间（用于 5 分钟二次确认）。
- `finish_first_snapshot?: { provider: string; home_score: number; away_score: number; seen_at: Date } | null`：首次完赛快照，用于第二次确认比对比分是否变化。
- `recheck_at?: Date | null`：冻结结算后 `+ 60 分钟` 的复查时刻。
- `recheck_status?: "pending" | "passed" | "changed" | null`：1 小时复查状态；为 `"passed"` 后彻底停止该场轮询。
- `result_provider_used?: string | null`：记录最终采信赛果的数据源（如 `"5dollar"` / `"bsd"` / `"sportapi"`）。
- `extra_home_score` / `extra_away_score` / `penalty_home_score` / `penalty_away_score`（均已存在于 `Match` 类型中，确保 `extra_*` 统一存加时净增或明确口径，前端按 `regular + extra` 展示 120 分钟总比分）。

### 2. `league_seasons` 集合新增字段
- `season_phase_state?: "open" | "playoff_pending" | "completed"`：支持意甲榜首同分附加赛待定态。
- `champion_status?: "none" | "polling" | "confirmed" | "needs_review"`：自动封冠状态。
- `champion_source?: "wikidata" | "manual" | null`：冠军来源。
- `champion_wikidata_qid?: string | null`：命中的 Wikidata 冠军实体 QID。
- `champion_poll_started_at?: Date | null`、`champion_next_poll_at?: Date | null`、`champion_poll_attempts?: number`：控制每 10 分钟重试与 72 小时超时转 `needs_review`。

### 3. 新增 `result_reviews` 集合（用于管理后台展示双源差异与 1 小时复查变更）
- 主键 `review_id`（UUID v4），索引 `(status, created_at desc)`、`(match_id)`。
- 核心字段：
  - `kind`: `"second_confirm_mismatch"`（5 分钟确认时 `5d` 与 `BSD` 不一致）| `"one_hour_recheck_changed"`（1 小时复查主源变化）
  - `match_id`、`league_id`、`season_id`
  - `frozen_score`: `{ home: number; away: number; frozen_at: Date; provider: string }`
  - `observed_score`: `{ home: number | null; away: number | null; status: string; observed_at: Date; provider: string }`
  - `raw_payloads`: `{ primary?: unknown; secondary?: unknown }`（截断或引用快照 ID）
  - `status`: `"open" | "resolved"`、`resolved_by`、`resolved_at`、`resolution`

### 4. `provider_league_state` / `provider_key_state` 月底熔断字段
- 在 `sp` 的 `provider_key_state`（或 `provider_source_state`）新增 `disabled_until?: Date | null`：当 `sp` 返回 `429` 或 `x-ratelimit-month-remaining === 0` 时，置为下月 1 日 `00:00:00Z`（优先取响应头 `x-ratelimit-month-reset`），期间杯赛/欧冠完全跳过 `sp`、直走 `BSD`。

---

## 三、Phase 1：数据源路由重构与分钟级分阶段合并调度

### 1. 数据源配额与路由配置（`src/domain/config.ts`、`src/provider/sources.ts`）
- **`5d`**：
  - `hourly_prod` 从 `40` 调至 **`280`**（真实限额 300 次/小时，保留 20 次安全缓冲），`per_minute` 设为 `15`。
  - 五大联赛角色调整：`schedule: "disabled"`（赛程由 BSD 承担）、`kickoff: "primary"`、`live: "primary"`、`result: "primary"`。
  - 中超补充 `provider_refs["5d"] = "627772670"`（作为辅助校验）。
- **`BSD`**：
  - 补齐 `provider_refs.bsd`：英超 `"1"`、西甲 `"3"`、意甲 `"4"`、德甲 `"5"`、法甲 `"6"`、欧冠 `"7"`、中超 `"52"`。
  - 五大联赛角色：`schedule: "primary"`、`result: "secondary"`、`reconcile: "reconcile"`。
  - 欧冠角色：`schedule: "primary"`、`kickoff: "primary"`、`live: "primary"`、`result: "primary"`。
- **`fd`**：
  - 全部赛事标记为 `archive_only` 角色：定时采集原始 JSON 存入 `provider_snapshots`（带 `expires_at = now + 15d`），**严禁写入或修改 `matches` 业务状态和触发阻塞异常**。
- **前置数据迁移**：执行 `scripts/providers-map-teams.mjs` 补齐五大联赛和欧冠球队的 `bsd` 映射（`team_src_map`）。

### 2. `5d` 合并请求改造（`src/provider/fivedollar-adapter.ts`）
- 新增 `fetchMergedWindowFixtures(windowStart, windowEnd, options)`：
  - 严格限制 `windowEnd - windowStart <= 24h`（防止 400 `invalid_time_window`）；
  - 调用 `GET /fixtures?start_time=...&end_time=...`（**不传 `status=live`**），自动翻页并累加记录实际请求次数 `request_count`；
  - 将返回结果按 `league.id` 路由分发给五大联赛到期比赛，同一场比赛的状态、分钟（`status_code`）、比分（`goals`）全部取自同一次返回。

### 3. 单场阶段时间线与调度器（`src/application/match-poll-scheduler.ts`）
实现纯函数 `computeNextPollAt(match, observed, now)`，按规则推进每场 `next_poll_at`：
1. **未开赛**：
   - `now < kickoff - 3m` → `next_poll_at = kickoff - 3m`；
   - 赛前首次拉取后若仍未开赛 → `next_poll_at = now + 3m`；
   - 开球后进入上半场 → `next_poll_at = now + 1m`。
2. **中场休息**：
   - 首次观察到 `HT` / `status_code === "half"` → 记录 `halftime_first_seen_at = now`，设 `next_poll_at = now + 12m`；
   - 12 分钟后首次拉取仍未开下半场 → `next_poll_at = now + 3m`；
   - 进入下半场（或第二次拉取后）→ `next_poll_at = now + 1m`。
3. **下半场 / 加时 / 点球**：保持 `next_poll_at = now + 1m`。
4. **首次完赛**：记录 `finish_first_seen_at = now` 与 `finish_first_snapshot`，设 `next_poll_at = now + 5m`。
5. **5 分钟二次确认**：
   - 主源正常且与首次完赛比分一致 → 冻结赛果、触发结算、设 `recheck_at = now + 60m`、`next_poll_at = recheck_at`；
   - 主源完赛但比分变化 → 更新 `finish_first_seen_at = now` 与新快照，重置 `next_poll_at = now + 5m`；
   - 主源无有效数据（区分 `http_error | rate_limited | not_found | unknown_status | missing_score`）→ 调用 `BSD`，`BSD` 首次完赛后同样设 `next_poll_at = now + 5m`，5 分钟后再同时查 `BSD + 主源`。
6. **1 小时复查**：
   - `now >= recheck_at` 时同时查 `5d` 与 `BSD`（`fd` 仅留档）；
   - 无变化 → `recheck_status = "passed"`，`next_poll_at = null`（彻底停止轮询）；
   - 有变化 → `recheck_status = "changed"`，写入 `result_reviews`（`kind: "one_hour_recheck_changed"`），**不自动重算结算**，`next_poll_at = null`。

### 4. systemd 1 分钟触发与 15 天留档清理
- `ops/vps/football-jobs.timer`：`OnCalendar=*-*-* *:*:00`（每分钟触发），`AccuracySec=5s`。
- `src/runtime/scheduled-jobs.ts`：每分钟 tick 获取分布式锁（租约 90s，若上一轮仍在运行则直接跳过并记日志）；每轮只查询 `next_poll_at <= serverNow` 的到期场次。
- `src/application/maintenance-cleanup.ts`：每日清理 `provider_snapshots` 中 `provider === "football_data"` 且 `fetched_at < now - 15 天` 的旧文档。

---

## 四、Phase 2：五大联赛国内杯赛接入与细分阶段展示

### 1. 杯赛配置与查询融合
- 实施前先通过 `BSD` `GET /leagues/` 锁定英格兰足总杯、英格兰联赛杯、西班牙国王杯、意大利杯、德国杯、法国杯的真实 `league_id` 与赛季 ID。
- 在 `src/domain/config.ts` 中为杯赛定义 `is_cup: true` 与 `parent_league_id`（如足总杯 `parent_league_id: "premier_league"`），**不加入小程序顶部 `LEAGUES` 数组**。
- `src/application/match-query.ts`：当 `GET /v1/matches?league_id=premier_league` 查询某联赛时，自动扩展查询 `league_id IN [premier_league, ...childCupIds]`，按 `kickoff_at` 排序混排返回；返回字段补充 `competition_name`（如 `"足总杯"`）、`is_cup`、`live_phase`、`display_minute`、`stoppage_time`、`extra_home_score`、`extra_away_score`、`penalty_home_score`、`penalty_away_score`。

### 2. 杯赛与欧冠主备源解析（`BSD` 主 + `sp` 兜底）
- **`BSD` 解析（`src/provider/bsd-adapter.ts`）**：
  - `home_score / away_score` → 严格写入 `regular_home_score / regular_away_score`（结算唯一依据）；
  - `extra_time_score: { home, away }` → 写入 `extra_home_score / extra_away_score`；
  - `penalty_shootout: { home, away }` → 写入 `penalty_home_score / penalty_away_score`；
  - `live_phase` 推导：结合 `status`、`period`（`1H / HT / 2H / AET / PEN`）、`current_minute`（45'+ / 90'+ / 91'~105' / 106'~120'）以及 `penalty_shootout !== null`（首次非空即判定进入 `penalties`）；必要时仅对进行中/加时场次调用 `/events/{id}/incidents/` 获取精确 `injuryTime` 补时。
- **`sp` 异常兜底（`src/provider/sportapi-adapter.ts`）**：
  - 仅在 `BSD` 异常且 `sp` 未熔断时调用；
  - 每次响应检查 `x-ratelimit-month-remaining` 与 HTTP `429`，一旦触发限流或月额耗尽，立即写库熔断 `sp` 至次月 1 日 `00:00Z`；
  - **90 分钟比分保护**：当 `sp` 返回 `status === "AET"` 或 `"PENS"` 时，由于 `sp` 的 `home_score / away_score` 为 120 分钟总分，若库中已锁定 90 分钟常规比分则严禁被 `sp` 的 120 分钟总分覆盖；若无常规比分则记录告警等待 `BSD` 恢复或人工核实。

### 3. 小程序端展示改造
- `miniprogram/utils/match-presentation.js`：`metaText` 优先使用 `item.competition_name`（杯赛显示 `足总杯 · 第 5 轮`，联赛仍显示 `英超 · 第 14 轮`）。
- `miniprogram/utils/match-card-state.js` & `matches.wxml` & `match-detail.wxml`：
  - 根据 `live_phase` 和 `display_minute / stoppage_time` 渲染精确状态标签（如 `上半场 38'`、`上半场 45'+2`、`中场休息`、`下半场 72'`、`加时上 98'`、`点球大战`、`加时完场`、`点球完场`）；
  - 加时/点球场次在比分块下方展示辅助行（如 `90分钟 2:2 · 加时 2:2 · 点球 3:2`），并在预测区明确提示「预测按 90 分钟常规比分结算」。

---

## 五、Phase 3：真收官状态机、Wikidata 自动封冠与后台复查台

### 1. 真收官联合判定（`src/domain/league-season-status.ts` & `src/application/league-season-maintenance.ts`）
- **常规联赛**：
  - 条件 A：拉取 `BSD` 积分榜（`GET /leagues/{id}/standings/`），校验全部球队 `played === league.round_max`；
  - 条件 B：查询本地 `matches` 表该赛季 `superseded_by IS NULL`，要求 `scheduled` 与 `live` 场次为 0；对于 `postponed` 场次，若同 `(round_id, home_team_id, away_team_id)` 已存在终态 `finished` 场次，或该场有 `replaced_by`，或当前日期已超过赛季末日 + 7 天，则忽略不阻塞；
  - 条件 C（意甲特判）：`league_id === "serie_a"` 且积分榜 `table[0].points === table[1].points` 时，设置 `season_phase_state = "playoff_pending"`，暂不封冠，待附加赛完赛再进入 `completed`。
    > **本次不开发（2026-12-01 用户指定跳过）**：条件 C 与依赖积分榜的条件 A 均不在本轮实现范围。原因见 `docs/SYNC_AND_SEASON_OPTIMIZATION_IMPL_STATUS.md` 第 6 节。
- **欧冠与杯赛**：检测到决赛（`stage === "final"` / `round_name` 命中 Final）已 `finished` 且完成二次确认，即进入 `completed`。

### 2. Wikidata SPARQL 冠军查询服务（`src/provider/wikidata-champion-client.ts`）
- **请求规范**：`GET https://query.wikidata.org/sparql?format=json&query=...`，Header 必带 `User-Agent: FootballPredictorBot/0.3 (https://football.803866.xyz)` 与 `Accept: application/sparql-results+json`，超时 15 秒。
- **两套查询模板（避开实测坑点）**：
  - **六大联赛 & 欧冠**：按母体 QID + `P3450` 查当届赛季，**将 `?winner` 的中英文 `rdfs:label` 嵌套在 `OPTIONAL { ?season wdt:P1346 ?winner . OPTIONAL { ... } }` 内部**（避免无冠军时 45 秒超时）。
  - **六项国内杯赛**：优先通过英文维基百科赛季标题（如 `<https://en.wikipedia.org/wiki/2026–27_FA_Cup> schema:about ?season`）精确定位赛季实体再取 `P1346`（彻底规避杯赛缺 `P580`/`P582` 日期属性导致漏查的问题）。
- **队名归一化**：
  1. 先用 Wikidata 英文名或中文名去重匹配本地 `teams` 表的 `name_zh`（如 `Dalian Yingbo F.C.` → `大连英博`，`Arsenal F.C.` → `阿森纳`）；
  2. 本地未命中时，取 Wikidata `zh-hans`/`zh` 标签并自动去掉末尾 `足球俱乐部` / `FC`；
  3. 仅当匹配或清洗出非空有效队名时视为成功。
- **轮询与超时兜底**：
  - 赛季刚进入 `completed` 且 `champion_status === "none"`（且未人工覆盖）时：**立即执行首次查询**；
  - 首次未拿到有效队名 → 置 `champion_status = "polling"`、`champion_poll_started_at = now`、`champion_next_poll_at = now + 10m`；
  - 周期任务每到 `champion_next_poll_at` 重试一次；拿到即置 `champion_status = "confirmed"`、写入 `champion_team_name` 并调用 `leagueStatus.invalidate()`；
  - 超过 **72 小时**仍未拿到 → 置 `champion_status = "needs_review"`、`champion_next_poll_at = null`，停止轮询并在后台标红提醒人工处理。

### 3. 管理后台升级（`src/api/v1/admin-result-reviews.ts` & `admin/*`）
- 新增接口：
  - `GET /v1/admin/result-reviews?status=open&kind=...`
  - `POST /v1/admin/result-reviews/:review_id/resolve`（记录审计日志 `resolve_result_review`）
- 新增「赛果复查与双源差异」Tab：表格展示大白话差异类型（「5 分钟交叉校验不一致」/「结算 1 小时后比分变动」）、比赛对阵、原冻结比分与时间、复查比分与时间，支持一键「去修正赛果」或「确认无误并关闭」。
- 升级「赛季收官与冠军」Tab：展示 `season_phase_state`、`champion_status`（轮询中 / 已自动确认 / 待人工复核）、`champion_source`（Wikidata / 人工），管理员仍可随时手动覆盖。

---

## 六、测试与灰度上线计划

1. **自动化单测覆盖**：
   - `match-poll-scheduler.test.ts`：覆盖全部 12 个时间线节点、5 分钟比分变动重置、主源无数据切换 BSD、1 小时复查一致停询与变化入库。
   - `fivedollar-adapter.test.ts` / `bsd-adapter.test.ts` / `sportapi-adapter.test.ts`：24h 窗口分页、BSD 90 分钟与加时/点球分离、`sp` 429/月额归零熔断至次月 1 日。
   - `wikidata-champion-client.test.ts` & `league-season-maintenance.test.ts`：mock SPARQL 响应，覆盖 6 大联赛 + 欧冠 + 6 项国内杯赛、无冠军 10 分钟重试、72 小时转 `needs_review`、意甲同分附加赛特判、脏 `postponed` 不阻塞收官。
   - `admin-frontend.test.mjs` & `matches.*.test.mjs`：后台复查 Tab、小程序杯赛混排与加时/点球文案。
2. **线上灰度与观测指标**：
   - Phase 1 上线后连续观测 1 个周末比赛日：`5d` 峰值小时请求数（目标 < 120/h，远低于 300/h 上限）、`BSD` 日请求数（目标 < 1,500/天）、`fd` 15 天留档体积、结算阻塞异常数（目标归零）。
   - **回滚预案**：保留原环境变量开关，可在 `/etc/football/gateway.env` 一键调整数据源列表并回退 timer 频率。

---

## 七、Codex 功能评审与修复清单（2026-12-02 轮次 1）

> 评审模型：gpt-6.1-sol（dai-codex，reasoning=high）；评审对象：HEAD `ae345c3` 之上的未提交改动（74 个修改文件 + 37 个新增文件，+3733/-130 行）。
> 评审输入：`review/codex-findings-20261202-0036.md`（只读快照 + `review-diff.patch`）。
> 只列功能性与逻辑性问题，不含安全/防御性/性能/风格。共 12 条，编号 F1..F12 本轮内不复用。

| 编号 | 严重度 | 位置 | 问题 | 修复方案 | 验收 |
|---|---|---|---|---|---|
| F1 | 阻断 | `src/application/match-poll-apply.ts:36`（`applyMatchPollSchedule`） | 二次确认成功（`ready_to_freeze`）时只更新 `matches` 的 `regular_*`，不建 `match_results`、不推进 `result_version`/`result_source`/结算状态。此后 `provider-result-sync.assertResultLedger` 见 `result_version===0` 但比分非空，抛 `match 初始结果与 match_results 账本不一致`，该场永远无法结算。 | 冻结改为走现有正式赛果事务入口（`ResultSyncService.applyFinishedFixture`，provider/providerMatchId 取自 mapping），由它写账本、版本、来源、结算状态；随后再写 `recheck_at`/`next_poll_at`/`recheck_status`。禁止只写比分。`match-poll-apply.test.ts:155` 的「冻结后仍 pending」断言随实现更新。 | 无赛果比赛两次一致观察后：存在 `result_version===1` 的 `match_results` 记录，`matches.result_version===1` 且与账本一致，结算任务能完成首次结算；`assertResultLedger` 不再抛错。 |
| F2 | 阻断 | `src/application/provider-result-adoption.ts:42`（`decideProviderResultAdoption`） | 采信规则硬编码「中超=bsd，其余=football_data」，与本轮源路由（五大联赛 5d 主赛果、欧冠/杯赛 BSD 主赛果、fd archive_only）冲突；5d 单源英超、BSD 单源欧冠都返回 `non_authoritative_single_source`。同时第 23 行对所有 `AET/PEN` 一律判 `unknown_status`，杯赛合法加时点球无法采信。 | 主源改从 `SUPPORTED_LEAGUES` 的 result 角色或已配置源推导（五大联赛用 `5dollar`、中超用 `bsd`、欧冠与六项杯赛用 `bsd`），fd 永不作为采信源；仅联赛保留 AET/PEN 异常，杯赛/欧冠放行 AET/PEN，交由下游 90 分钟比分保护处理。 | 单测：5d 英超、BSD 欧冠各一条 finished 观察均返回 `adopt`；BSD 杯赛 `AET` 不返回 `unknown_status`；fd 观察不能成为 `adopt`；联赛 `AET` 仍为异常。 |
| F3 | 阻断 | `src/provider/registry.ts:504`（`fetchQuery` 的 `LiveMatch`+`5d` 分支）；`src/application/due-match-observer.ts:89`（`jobType: LiveMatch`） | 到期轮询用 `LiveMatch`，5d 走 `fetchLiveFixtures`（带 `status=live`），完赛/未开赛比赛从直播列表消失，观察结果为 `not_found`，二次确认永远建不起来；新增的 `fetchMergedWindowFixtures`（不带 `status=live`、不超过 24h）没有生产调用方。 | 到期轮询改用合并窗口：`due-match-observer` 改走 `PostFinishVerify`（或新增窗口查询），命中 `fetchMergedWindowFixtures`；registry 对该路径不再套 `liveRequestDue` 节流，按 league 过滤同一次返回。 | registry 单测：到期轮询发出的查询不含 `status=live`；同一批返回能同时命中 scheduled/live/finished 三种比赛；相邻一分钟的两轮不会被直播节流吞成空数组。 |
| F4 | 阻断 | `src/provider/sources.ts:184`（`loadProviderSources`） | `FOOTBALL_SYNC_LEAGUES` 白名单只有 7 个联赛 id，六项杯赛即使显式配置也被过滤掉；BSD 默认赛事列表也无杯赛，sp 默认只有中超。杯赛永远进不了同步集合。 | 白名单加入六项杯赛 id；BSD 默认赛事补六项杯赛（schedule/result 主源，`source_league_ref` 走配置项而非硬编码）；sp 兜底补杯赛与欧冠；启用母联赛时按 `parent_league_id` 带入子杯赛。 | 单测：传入含 `fa_cup` 的同步联赛列表，`sync_leagues` 含 `fa_cup`；六项杯赛各有 BSD 主源 + sp 兜底；`chinese_super_league` 角色不被破坏。 |
| F5 | 阻断 | `src/provider/fixture-mapper.ts:267`（`normalizeFixture`） | 六项杯赛 `round_max: 0`，`tryParseProviderRoundId` 要求 1 到 round_max，任何数字轮次（如 `"01"`）都解析失败；bsd 属赛程权威源，于是 `entityFailed`，整场被拒。杯赛建档全部失败。 | 杯赛（`is_cup`）分支不走联赛 round_max 范围判断，直接由轮次文本生成稳定 `round_id`（保留原始 `round_name`，`stage` 仍由 `deriveMatchStage` 推导）；决赛/半决赛等文本轮次同样可建档。 | 单测：六项杯赛分别用 `"01"`、`"Group Stage - 1"`、`"Final"` 归一化，`entityFailed===false` 且 `round_name`/`stage` 正确。 |
| F6 | 阻断 | `src/provider/bsd-adapter.ts:171`（`fetchFixturesByDateRange`） | 硬过滤 `event.stage !== "regular-season"` 直接丢弃，杯赛/欧冠淘汰赛（group/semi-final/final）全部丢弃，杯赛无法入库、决赛识别不到。 | 按赛事类型放行：联赛仅保留 regular-season；杯赛与欧冠接受 regular-season、group 和淘汰赛各阶段，并把 stage/轮次原样传给 mapper。 | 单测：混合返回 regular-season/group/semi-final/final，联赛只留常规赛；杯赛与欧冠记录全保留且 `stage==="final"` 可识别。 |
| F7 | 错误 | `src/application/due-match-poll-run.ts:96`（`pollDueMatches`） | 到期观察直接进 `applyMatchPollSchedule`，绕过 sp 的 AET/PEN 90 分钟保护；sp 两次一致的 120 分钟总分会被写进 `regular_*`。 | 冻结前对 sp 的 AET/PENS 观察套用与 `applyAdoptableResult` 相同的保护：无常规比分则保持待确认并记异常，有常规比分则保留原值不覆盖。 | 单测：连续两次 sp AET/PENS 观察，`regular_*` 不变、不产生 `result_version` 增长；已有锁定常规比分时同样不被覆盖。 |
| F8 | 错误 | `src/application/provider-fixture-sync.ts:695`（`applyAdoptableResult`） | 旧同步链每个 tick 仍与到期轮询并行：首次完赛即直接发布正式赛果（跳过 5 分钟确认），已冻结/已结算比赛再次改分会自动升版本并置 `correcting`。 | 自动路径统一收敛：首次完赛只落观察/快照，进入二次确认；已冻结（`recheck_status` 非空或已有账本）后收到改分只写 `result_reviews`，禁止自动升版本。管理员显式修正入口不变。 | 单测：旧入口首次完赛不写账本；已冻结比赛收到改分后 `result_version` 与结算记录不变且产生一条复查记录。 |
| F9 | 错误 | `src/application/match-poll-scheduler.ts:67`；`src/application/due-match-poll-run.ts:97` | `needs_bsd_fallback` 在生产代码里无人消费，主源 not_found、缺比分、未知状态时流程直接停住，不会去查 BSD，也没有 BSD 首次观察与 5 分钟双源确认。 | `pollDueMatches` 消费该信号：定向查 BSD，观察标记 `fallback_source: true` 后重新走调度；BSD 首次完赛 5 分钟后同时查 BSD 和主源。observer 增加按源查询能力。 | 单测：五类主源失败分别断言触发了 BSD 查询、建立 `finish_first_snapshot.provider==="bsd"`，并在 5 分钟后执行双源确认。 |
| F10 | 错误 | `src/application/due-match-poll.ts:40`（`runDueMatchPoll`） | 分布式锁只包住「查找到期 id」，`try/finally` 在返回前就 release；真正的网络请求和写入在 `pollDueMatches` 循环里，第二个 tick 可并发处理同一场，造成重复冻结或重复复查记录。 | 锁的持有时长覆盖整轮（查询、观察、冻结、复查），结束时释放；租约不足时按剩余场次续租或提前停止后续写入。 | 单测：阻塞第一轮 observer 再起第二轮，第二轮返回 `lock_held`；同一场只产生一次业务更新与一次复查记录。 |
| F11 | 错误 | `src/domain/league-season-status.ts:98`（`evaluateLeagueSeason`） | 杯赛/欧冠除决赛分支外还能从「全部终态」普通分支收官（team_count 为 0 时）；决赛分支用 `isTerminalSeasonMatch`（含 cancelled），取消决赛也会 `final_finished` 收官并触发封冠；且不校验二次确认事实。 | 杯赛/欧冠（`final_decides_season`）只走独立分支：必须存在 `isFinalMatch`、`match_status==="finished"`、常规比分非空且已二次确认，才 `completed`；不再回落到普通完整度分支，cancelled 决赛不收官。 | 单测：仅首轮完赛、取消决赛、首次观察完赛均 `open`；决赛二次确认完成才 `completed` 且 `reason==="final_finished"`。 |
| F12 | 逻辑 | `src/domain/league-season-status.ts:83`（`evaluateLeagueSeason`） | `ignorablePostponed` 只作用于 `nonTerminal`；`identities` 先把延期旧记录算进重复判定（83-90 行），因此「同轮次同对阵、不同 canonical id 的延期记录 + 已完赛记录」被判 `unconfirmed_duplicate`，违背条件 B 豁免规则。现有测试用同 canonical id 规避了该分支。 | 先算 `ignorablePostponed` 集合，重复判定与终态判定都排除这些记录；真实重复（两条均不可豁免）仍阻塞。 | 单测：不同 canonical id 的延期旧记录 + 同槽位完赛可以收官；两条都不可豁免的重复仍 `unconfirmed_duplicate`。 |

### 不修项（判定为非功能性问题）

- 无。F1-F12 全部为功能性/逻辑性缺陷，本轮全部进入修复清单。

### 已知限制（不在本轮修复，来自实现状态文档第四节）

- `sp` 的 AET/PEN 语义、`sp` 429 与月额度真实报文字段：待用户确认真实报文后再校准。
- BSD 积分榜条件 A、意甲条件 C：用户指定本次不开发。
- `round_name` 历史数据回填：需要补数据脚本，非代码缺陷。

## 七、Codex 功能评审与修复清单（2026-12-02 轮次 2）

> 评审模型：gpt-6.1-sol（dai-codex，reasoning=high）；评审输入 `review/codex-findings-20261202-0237-r2.md`，对象为 HEAD `ae345c3` 之上全部未提交改动（113 文件，36 个新增）。
> 编号接续轮次 1，使用 F13..F22。只列功能性/逻辑性问题，不含安全/防御性/性能/风格。
> 另：`npx vitest run` 现有 18 条失败（`scripts/*` 4 条需 dist 属预期），全部为修复后语义与旧断言不一致，集中在 F21。

| 编号 | 严重度 | 位置 | 问题 | 修复方案 | 验收 |
|---|---|---|---|---|---|
| F13 | 阻断 | `src/application/match-poll-scheduler.ts:114`（`scheduleFinishConfirmation`）；`src/application/due-match-observer.ts:58` | 完赛快照来源与本次观察来源不同时直接 `return {}`，不推进也不给兜底信号：BSD 先建快照后主源恢复即永久卡死。registry 自动切 BSD 时 observer 仍填 `fallback_source:false`。 | ① 观察来源与快照来源不同时：比分一致且已过 5 分钟 → `ready_to_freeze`；未到点 → `waiting` 并保持 `next_poll_at`；比分不一致 → 用新来源重新 `beginFinishWait`。② observer 在 `fixture.provider` 不等于主源时置 `fallback_source=true`。 | 单测：主源失败→BSD 建快照→5 分钟后主源恢复且比分一致 → 冻结；比分不同 → 重置 5 分钟等待；observer 自动切源时 `fallback_source===true`。 |
| F14 | 阻断 | `src/application/provider-fixture-sync.ts:675`（`applyAdoptableResult`） | 已冻结比赛先命中 `decision.kind === "anomaly"`（双源差异）分支，打开**阻塞性** `ProviderResultConflict`；随后到期轮询写账本也不会关闭它，结算被永久阻塞。 | 把「`result_version>0 || recheck_status != null`」判断前移到 wait/anomaly 分派之前；已冻结时只记非阻塞 `ProviderResultPending`（reason `result_already_frozen`）并原样返回，不改账本、不写阻塞异常。 | 单测：已冻结比赛收到不一致双源观察 → 返回 pending、`result_version` 不变、无阻塞 `ProviderResultConflict`，且能正常结算。 |
| F15 | 阻断 | `src/provider/bsd-live-phase.ts:38`（`deriveBsdLivePhase`） | 终态判断在 `has_penalty_shootout` / `period` 之后：`finished + penalty_shootout` 得 `penalties`，`finished + period:"2H"/"AET"` 得进行中阶段；调度器按 `live_phase` 判活，永远进不了完赛确认。 | 先处理 `status === "finished"`：有点球比分或 `period` 为 `PEN`/`AET` → `pen_ft`，`status === "aet"` → `aet`，其余 → `ft`；仅非终态才用 `period`/`has_penalty_shootout` 推导进行中阶段。 | 单测：`finished`+点球、`finished`+`period:2H`、`finished`+`period:AET` 均为终态；`live`+`2H` 仍为进行中。 |
| F16 | 错误 | `src/runtime/scheduled-jobs.ts:1119`（freeze 回调）；`src/application/match-poll-apply.ts:17` | 冻结固定 `rawStatus:"FT"`，不传 `extraScore`/`penaltyScore`；杯赛经二次确认冻结后加时/点球比分丢失，而 F8 之后旧链也不再补齐。 | `MatchPollFreezeInput` 增加可选 `observation`；`applyMatchPollSchedule` 调 freeze 时传本次 observation。freeze 按 observation 的 `status_code` 选 `FT/AET/PEN`，并把 `extra_*`/`penalty_*` 传给 `applyFinishedFixture`。observation 增加 `extra_home_score`/`extra_away_score`/`penalty_home_score`/`penalty_away_score`，observer 从 normalized fixture 填充。 | 单测：BSD 常规 1:1、加时 1:1、点球 4:3 冻结后 `regular_*` 仍 1:1 且 `extra_*`/`penalty_*` 完整，`rawStatus` 为 `PEN`。 |
| F17 | 错误 | `src/application/due-match-observer.ts:96`；`src/provider/registry.ts:496`（`fetchQuery`） | 到期轮询仍按「联赛 × 开球日前后各 1 天」（48h 窗口）逐联赛请求，`fetchMergedWindowFixtures` 无生产调用方；五大联赛同分钟到期即 15 次/分钟 ≈ 900/h，超 280/h 配额。 | observer 改为单日窗口（`dateFrom=dateTo=开球 UTC 日`，≤24h）；registry 对 `jobType === PostFinishVerify`、源为 `5d` 且带日期区间时调用 `fetchMergedWindowFixtures`，按窗口在 tick 内缓存共享响应，再按 `league.id` 分发。 | 单测：五个联赛同日到期 → 只发 1 组共享合并请求、无 `status=live`、窗口 ≤24h，返回可同时命中 scheduled/live/finished；相邻 tick 不复用旧缓存。 |
| F18 | 错误 | `src/application/due-match-poll.ts:31`（`acquireDueMatchPollLease`） | 租约 90 秒且无续租；一轮网络请求超过 90s 后新 tick 可拿到锁，两轮并发冻结/写复查。 | 复用 `startJobLockRenewal` 在整轮期间续租；每次网络返回后、业务写入前检查锁仍有效，失锁则终止本轮后续写入；finally 停止续租并释放。 | 单测：假时钟让 observer 阻塞超 90s，第二轮返回 `lock_held`；模拟续租失败后旧轮不再冻结、不写复查记录。 |
| F19 | 错误 | `src/provider/bsd-adapter.ts:104`（`mapEvent`） | `round_number` 存在时 `round` 只用数字，`stage:"final"` 被丢弃；建档 `round_name="07"`、`stage` 空，决赛不可识别，赛季永不收官。 | `stage` 独立保留（如 `round_stage`），`fixture-mapper` 建档时优先用 provider stage 推导 `stage`，`round_name` 仍保留原始文本。 | 单测：BSD 返回 `round_number:7, stage:"final"` → 落库 `stage==="final"`；维护任务随后能识别决赛。 |
| F20 | 逻辑 | `src/domain/league-season-status.ts:93`；`src/application/league-season-maintenance.ts:61` | `season_deadline_exceeded` 生产代码从不计算，超过赛季末日 +7 天的历史延期仍永久阻塞收官。 | 维护服务按赛季取 `max(kickoff_at)` 作为赛季末日，`now > 末日 + 7 天` 的 `postponed` 置 `season_deadline_exceeded=true` 后传入评估（复用同一豁免集合）。 | 单测：边界前 1 天仍阻塞、超过 7 天后不阻塞；重复判定也排除该记录。 |
| F21 | 次要 | 18 个测试文件（见下） | 旧断言仍要求「fd 为主源」「旧链首次完赛即发布 v1」「未二次确认即收官」，与新设计冲突。 | 按清单逐条改断言、换主源 fixture；不得恢复旧链立即发布。新增「首次观察 → 5 分钟到期确认 → 账本 → 结算」集成用例。 | 18 条恢复通过且保留原有游标、预算、幂等、日期断言。 |
| F22 | 逻辑 | `src/runtime/scheduled-jobs.ts:402`（`planDuePeriodicJobs`） | 冠军 10 分钟重试只在每小时一次的 `LeagueSeasonMaintenanceService.run` 内发生，实际间隔约 1 小时。 | 分钟 tick 增加冠军到期检查：存在 `champion_next_poll_at <= now` 的赛季时，本轮强制执行 league_seasons 维护（不受小时 cycle 限制）；新增仓库查询 `findChampionPollDue`（内存与持久化实现）。 | 单测：首查失败写 now+10m 后，第 9 分钟不跑、第 10 分钟跑；72 小时到期转 `needs_review`。 |

### 不修项（判定为非功能性 / 超出本轮范围）

- **原评审 F4（分钟轮询不写展示字段）**：展示字段由既有 `LiveMatch` 链路每 3 分钟写入（`provider-status-sync.ts`），文档 3.3 对 `computeNextPollAt` 只规定 `next_poll_at`；在轮询链重复写 `match_status`/`live_phase` 会与确认、冻结语义冲突，判为非本轮功能缺陷。
- **原评审 F2 后半（冻结后改分写 `result_reviews`）**：需要新增 `ResultReviewKind` 枚举与后台、小程序文案，属设计变更并触及 schema 语义，本轮不做；当前以非阻塞 `ProviderResultPending(result_already_frozen)` 异常留痕。

### F21 失败测试清单（判定：全部为断言过时）

| # | 测试 | 调整 |
|---|---|---|
| 1 | `acceptance-44-g-provider-data.test.ts` G43 | 换 5d fixture 与 mapping；首次断言 pending/v0，5 分钟确认后 v1 |
| 2 | `league-season-maintenance.test.ts:278` | 决赛无 `recheck_status` 应为 open；另建已确认 fixture 验 completed |
| 3 | `provider-cross-source.test.ts:322` | 期望采信源改 `5dollar` |
| 4-8 | `provider-post-finish.test.ts` 共 5 条 | fd 主源改 5d；首次仅观察 v0；保留每日补跑、委托、去重断言 |
| 9-16 | `provider-stale-recovery.test.ts` 共 8 条 | fd 改 5d；首次观察写 `next_poll_at`，确认后断言终态；保留游标、预算、日期断言 |
| 17-18 | `provider-sync-job.test.ts` 共 2 条 | 完赛观察不计 `items_changed`；修复比分改走确认链再验版本与幂等 |

## 七、Codex 功能评审与修复清单（2026-12-02 轮次 3）

> 评审模型：gpt-6.1-sol（dai-codex，reasoning=high）；评审输入 `review/codex-findings-r3b.md`，对象为 HEAD `ae345c3` 之上全部未提交改动（82 修改文件 / 37 新增文件，+5101/-354 行）。
> 本轮任务：核验轮次 2 的 F13..F22 修复。结论：**F13 / F20 / F21 修复正确**；F14、F15、F16、F17、F18、F19、F22 只修了一半（adapter/纯函数层修好，调用链未接完），另发现 1 条新缺陷 F28。编号接续，使用 F23..F30。
> 只列功能性/逻辑性问题，不含安全/防御性/性能/风格。

| 编号 | 严重度 | 位置 | 问题 | 修复方案 | 验收 |
|---|---|---|---|---|---|
| F23 | 阻断 | `src/application/provider-fixture-sync.ts:699`（`applyAdoptableResult` anomaly 分支）；`src/application/provider-result-sync.ts:286`（`applyFinishedFixture` 只关 `InvalidFinalScore`） | 二次确认**前**双源比分不一致会打开阻塞性 `ProviderResultConflict`；随后到期轮询二次确认成功、账本写入 v1，该阻塞异常仍 open，`settlement-timer` 见 open blocking 异常即拒结算 → 该场永久卡住。（F14 只挡住了「冻结后新建冲突」，没管「冻结前已建的冲突」） | anomaly 分支对 `result_version===0 && recheck_status==null` 的比赛不建阻塞冲突，改为非阻塞 `ProviderResultPending(reason:"second_confirm_mismatch")` 并交由 `second_confirm_review` 记录；`applyFinishedFixture` 在写入账本时顺手 resolve 遗留的 `ProviderResultConflict`（`resolution:"provider_result_adopted"`），其他阻塞异常不动。 | 主源首次 2:1、副源 3:1，5 分钟后主源仍 2:1：账本 v1、有差异复查记录、无 open blocking `ProviderResultConflict`、首次结算成功。 |
| F24 | 错误 | `src/provider/registry.ts:538`（`fetchQuery` 5d+`PostFinishVerify` 分支忽略 `dateTo`）；`src/application/one-hour-recheck-run.ts:193` | 一小时复查传 `kickoff-1d ~ kickoff+1d`，新 registry 分支只查 `dateFrom` 当天（= 开球前一天 0 点~24 点），窗口里根本没有目标比赛 → 观察恒为 `not_found`，复查永远 pending。 | `one-hour-recheck-run` 的 `loadLeagueDayFixtures` 改成与到期 observer 一致的单日窗口（`dateFrom = dateTo = 开球 UTC 日`）；registry 对 `dateFrom !== dateTo` 的调用不要静默截断，按日拆分多个 ≤24h 窗口累加（或直接按 `dateTo` 计算总窗口再分片）。 | 串起 observer + registry：断言实际 HTTP 窗口包含目标开球时间；主源一致时写 `passed` 且 `next_poll_at=null`。 |
| F25 | 错误 | `src/application/provider-schedule-sync.ts:95`（`buildMatch`） | 建档仍写 `stage: deriveMatchStage(fixture.round)`，`fixture.stage`（BSD 已解析的 `round_stage`）被丢弃：`round_number:7 + stage:"final"` 落库成 `round_name:"07"`、`stage:null`，决赛识别不到，赛季永不收官。 | `stage: fixture.stage ?? deriveMatchStage(fixture.round)`，`round_name` 仍保留原始文本。 | `round_number:7, stage:"final"` 建档后 `stage==="final"`；决赛二次确认后赛季 `completed`。 |
| F26 | 错误 | `src/provider/bsd-adapter.ts:14`（`mapStatus`） | `aet/extratime/penalties` 一律映射成 `AWARDED`，mapper 判为未知状态 `entityFailed:true`：加时/点球场次（含 `status:"aet"` 终态）整场被拒，observer 建不起完赛确认。F15 只修了纯函数 `deriveBsdLivePhase`。 | `aet → "AET"`（终态），`extratime → "ET"`、`penalties → "P"`（进行中），与 `live_phase` 推导保持一致；不要再用 `AWARDED`。 | 用 BSD 原始 `status:"aet"` 报文串 adapter+mapper：归一化成功且 `status.kind==="finished"`；`live+extratime` 不判失败。 |
| F27 | 错误 | `src/application/due-match-poll-run.ts:139`（一小时复查）、`:199`（副源二次确认） | 只在场次循环开头和普通观察后 `assertHeld`；`runOneHourRecheckForMatch` 内部观察+落库、`observeSecondary` 后 `recordSecondConfirmMismatch` 都没再校验租约 → 续租失败后仍会写 `recheck_status` 和复查记录（F18 只修了一半）。 | 给 `runOneHourRecheckForMatch`/`recheckRunDeps` 增加 `assertHeld` 回调，在观察返回后、写入前调用；副源观察返回后、`recordSecondConfirmMismatch` 前调用同一个检查；失锁直接终止整轮（不继续后续场次）。 | 假时钟让复查/副源观察卡住并令续租返回 false：恢复响应后断言无 `recheck_status` 更新、无新增复查记录、后续场次不再处理。 |
| F28 | 错误 | `src/application/admin-league-seasons.ts:268`（`updateLeagueSeason`） | 管理员设置人工冠军只写 `champion_team_name`，不写 `champion_source:"manual"`；`planChampionPoll` 靠该字段识别人工覆盖 → 后续自动查询把人工冠军覆盖成 wikidata 结果。 | 管理员显式给出非空 `champion_team_name` 时同时写 `champion_source:"manual"`、`champion_status:"confirmed"`、`champion_next_poll_at:null`；清空冠军时把 `champion_source` 归 null 并按原逻辑重置状态。 | 自动查询前 / polling 期间各设一次人工冠军：后续维护不再查 Wikidata，队名与来源保持 `manual`。 |
| F29 | 错误 | `src/runtime/scheduled-jobs.ts:1139`（freeze 回调 `normalizeFinishRawStatus`） | BSD `status:"finished"` 加点球/加时，`status_code` 仍是短码 `FT`（`live_phase` 才是 `pen_ft`/`aet`），freeze 只按短码选终态 → 点球完场被写成 `FT`，`live_phase` 退化成 `ft`，加时/点球信息丢。F16 只补了 `extra/penalty` 比分透传。 | `rawStatus` 优先按 `observation.live_phase` 判：`pen_ft → PEN`、`aet → AET`，其余回退 `normalizeFinishRawStatus(status_code)`；`extra/penalty` 比分透传逻辑不变。 | BSD `finished+penalty_shootout`、`finished+period:AET` 两次确认后账本 `rawStatus` 分别 `PEN`/`AET`，展示阶段 `pen_ft`/`aet`，比分完整。 |
| F30 | 逻辑 | `src/runtime/scheduled-jobs.ts:1209`（`runScheduledJobs` 只在 `runPeriodic` 分支里跑 `planDuePeriodicJobs`） | 生产分钟 tick 是 `--mode=realtime`（`ops/vps/football-jobs.service`），冠军到期检查挂在 periodic 决策里 → 10 分钟重试实际要等 15 分钟 periodic timer，且 realtime 单跑时完全不触发。 | realtime 分支加一条冠军到期检查：`repo.leagueSeasons.findChampionPollDue(serverNow)` 有结果时，走既有带锁的赛季维护入口（只跑 league_seasons 维护，不连带其他周期任务）；小时周期逻辑不变。 | `runScheduledJobs({mode:"realtime"})`：首查失败后第 9 分钟不查、第 10 分钟查一次；其他周期任务不被额外执行。 |

### 不修项（判定为非功能性 / 超出本轮范围）

- 无新增不修项。F23..F30 全部为功能性/逻辑性问题，本轮全部进入修复清单。

### 轮次 3 核验结论（复评前）

- F13 / F20 / F21：修复正确，未发现功能性缺陷（`due-match-poll-run.test.ts`、`scheduled-jobs.test.ts`、`league-season-maintenance.test.ts` 断言与实现一致）。
- F14 / F15 / F16 / F17 / F18 / F19 / F22：见 F23..F30，属「只修了纯函数层、调用链未接完」，需继续修。


## 七、Codex 功能评审与修复清单（2026-12-02 轮次 4）

> 评审模型：gpt-6.1-sol（dai-codex，reasoning=high）；评审输入 `review/codex-findings-r4.md`，对象为 HEAD `ae345c3` 之上全部未提交改动（82 修改文件 / 37 新增文件，+5697/-361 行）。
> 本轮任务：复核轮次 3 的 F23..F30 修复，并对全量改动做功能回归。结论：**F23/F24/F25/F26/F27/F29/F30 已确认修复**；F28 仅修了字段写入，并发覆盖与同名确认仍有缺陷（F33、F42）；另发现新缺陷 F31、F32、F34..F39。
> 编号接续，使用 F31..F43。只列功能性/逻辑性问题，不含安全/防御性/性能/风格。

| 编号 | 严重度 | 位置 | 问题 | 修复方案 | 验收 |
|---|---|---|---|---|---|
| F31 | 阻断 | `src/provider/registry.ts:423/434/457`（`asClient` 三处 league 反查）；`src/domain/config.ts:293` 等六项杯赛 | 六项杯赛 `api_football_league_id` 全部为 `"0"`，registry 用 `find(row => row.api_football_league_id === query.leagueId)` 反查，传入 `"0"` 永远命中第一项足总杯 → 联赛杯/国王杯/意大利杯/德国杯/法国杯实际都按 BSD `39` 请求，杯赛赛程、球队、观察全部错源。 | 查询契约 `ApiFootballFixturesQuery` 增加可选 `leagueKey?: string`（内部 `league_id`）；registry 三处反查改为「先按 `leagueKey`/`leagueId` 精确匹配 `league_id`，再回退 `api_football_league_id`」；所有生产调用点（`due-match-observer`、`one-hour-recheck-run`、`provider-fixture-loader`、`provider-team-sync`、`provider-window-loader`、`provider-reconcile`、`provider-stale-recovery`、`secondary-score-observer`）在 query 里同时带 `leagueKey: league.league_id`。 | 从各 loader 串到 registry：六项杯赛分别请求 BSD `39`～`44`；联赛行为不变（仍按 `api_football_league_id` 可用）。 |
| F32 | 错误 | `src/provider/bsd-adapter.ts:159`（`fetchSeasonFixtures`） | 赛季区间用 `${league.season_ref}-01-01 ~ -12-31`：跨年赛季（如 `2026_2027`）漏掉次年，赛季 ref 为空（杯赛）时直接拼出 `-01-01`/`-12-31` 这种非法日期。 | `fetchSeasonFixtures` 改为按 `target_season_id`（缺省回退 `season_ref`）解析起止年：跨年赛季 `YYYY_YYYY` 取 `YYYY-01-01 ~ (YYYY+1)-12-31`，自然年赛季取当年全年，`season_ref` 为空时用 `target_season_id` 首年，绝不产生空年份。 | 单测：英超 `2026_2027` 窗口覆盖 2026-01-01～2027-12-31；足总杯（`season_ref` 空、`target_season_id=2026_2027`）日期年份非空；中超 `2026` 仍为自然年。 |
| F33 | 错误 | `src/application/league-season-maintenance.ts:93`（`LeagueSeasonMaintenanceService.run`） | 冠军查询是 `await` 网络调用：请求前复制的 `next` 在响应返回后整份 `update`，把期间管理员保存的人工冠军（manual/confirmed）覆盖回自动结果。 | 网络返回后、写入前重新读取当前赛季；若当前记录 `champion_source === "manual"` 或 `manual_override` 非空则丢弃本次查询结果（只记日志），否则仅在当前记录仍满足 `planChampionPoll` 时应用补丁。 | 单测：阻塞 championFetcher，期间经管理员服务写入人工冠军，再放行成功/失败响应 → 队名、来源、状态保持 manual/confirmed。 |
| F34 | 错误 | `src/application/one-hour-recheck-run.ts:189`（`loadLeagueDayFixtures`） | 复查走 `client.getFixtures`（允许自动回退到 BSD），随后把任意 provider 的观察当主源：5d 503 时 BSD 一致即判 `passed` 并清空 `next_poll_at`，主源恢复后不再复查。 | `ProviderRegistryClient` 增加 `getPrimaryResultSource?(leagueId): ProviderSourceId | null`；复查用 `getFixturesFromSource(主赛果源, query)` 固定主源，主源缺失/失败→`primary_unavailable` 保持 pending，副源仍走独立留档。 | 单测：5d 失败、BSD 一致或不一致都不得被判 passed/changed；主源可用后按主源结果复查。 |
| F35 | 错误 | `src/application/provider-status-sync.ts:348`（`applyScheduledFixture`） | 开球时间提前后只更新 `kickoff_at`，不重算 `next_poll_at`；`findDueByNextPollAt` 遇到未到期的旧 `next_poll_at` 直接排除，提前开球的比赛要等原开球时间才进轮询。 | 未冻结比赛 `kickoffChanged` 时用现有纯函数 `computeNextPollAt({...match, kickoff_at: 新开球}, null, serverNow).next_poll_at` 一并写入 `next_poll_at`（推迟同样生效）。 | 单测：kickoff 提前一天后 `next_poll_at` = 新开球 − 3 分钟，`findDueByNextPollAt` 能命中；推迟后同步顺延。 |
| F36 | 错误 | `src/application/one-hour-recheck-run.ts:141`（`observeOneHourRecheck`） | 先要求完整比分再判状态：主源把已冻结比赛改成 cancelled/postponed/live 时观察返回 `primary:null`，`changed` 复查记录永远写不出来。 | 先由 `status.kind` 得出 `recheckMatchStatus`；`finished` 仍要求完整常规比分，其他已识别状态允许比分 null（`OneHourRecheckPrimary` 已支持 null），交给 `applyOneHourRecheck` 判状态变化。 | 单测：冻结后主源返回 cancelled/live 且无比分 → 写 changed 复查（带状态）、停轮询、账本与结算不变。 |
| F37 | 错误 | `src/provider/sources.ts:134`（`DEFINITIONS.sp.default_leagues`） | `sp` 只登记中超，六项杯赛与欧冠既无角色也无 provider refs，BSD 失败时回退计划为空，杯赛/欧冠没有兜底源。 | **待用户确认**：sp 对杯赛/欧冠的真实赛事 ref 未提供，无法凭猜测定表。确认后按「BSD 主 + sp fallback」补 refs 与 `live/result` 角色。 | 待 refs 到位后：BSD 正常不请求 sp；BSD 异常请求对应 sp 赛事；熔断生效；AET/PEN 不覆盖常规比分。 |
| F38 | 逻辑 | `src/provider/sources.ts:78`（`DEFINITIONS.fd.default_leagues`） | fd 全角色改 `archive_only` 后不在任何 `requestPlan` 里，仓库内也没有独立的 fd 原始留档任务 → fd 采集与 15 天留档实际停止，只剩清理逻辑。 | 需新增一个周期留档任务（只写 `provider_snapshots`、不进入 fixture 业务链），属新增调度能力，超出本轮「只修缺陷」范围；本轮不实现，列入下轮。 | 触发留档任务后：请求 fd、原始响应与有效期入库，`matches`/账本/阻塞异常不变。 |
| F39 | 逻辑 | `src/provider/fixture-mapper.ts:405`（`normalizeFixture`）；`src/provider/fivedollar-adapter.ts:83` | 5d 只写 `status.elapsed`（如 `status_code:"72"` → 72），mapper 只读顶层 `live_phase/display_minute`，归一化后展示字段为 null，直播分钟与阶段在 5d 主源下全部丢失。 | `normalizeFixture` 在 `raw.live_phase`/`raw.display_minute` 缺失时用 `status.short` + `status.elapsed` 推导：`1H→1h`、`HT→ht`、`2H→2h`、`ET→et`，`displayMinute = elapsed`（仅进行中状态），保留原有显式字段优先。 | 单测：5d 适配器输出 38′/HT/72′ 经 mapper 后分别得到 `1h/38`、`ht`、`2h/72`；显式字段仍优先。 |
| F40 | 逻辑 | `miniprogram/pages/matches/matches.js:495`、`matches.wxml:50` | 列表只渲染常规比分与 FT，`formatScoreLine` 只接在详情页；加时/点球场次在列表看不到分段比分与对应完场标签。 | 属 Phase 2-3 小程序 UI 统一开发范围（用户已明确 UI 后续统一做），本轮不修，记录为待做 UI 项。 | 后续 UI 轮次：列表对 1:1/加时+1/点球 4:3 展示辅助行与正确标签。 |
| F41 | 逻辑 | `src/provider/wikidata-champion-client.ts:130`（`extractChampion`） | SPARQL 只取 `?winnerLabel`，语言由响应顺序决定，常拿到英文标签；`extractChampion` 取第一条即返回，未按 doc 要求优先简体中文。 | 查询改为同时取 `?winner` 与多语言标签（`rdfs:label` + `FILTER(LANG(?label) IN ("zh-hans","zh","en"))`），`extractChampion` 汇总候选后按 `zh-hans > zh > en > 其他` 排序取首个；`raw_label` 保留所选原文。 | 单测：打乱英文/简中/繁中顺序结果一致，简体优先；无中文时回退英文。 |
| F42 | 次要 | `src/application/admin-league-seasons.ts:333`（`updateLeagueSeason`） | 无变化判定只比队名/收官状态/override：已有「阿森纳/wikidata」时管理员再提交同名队名转人工冠军，抛 `LEAGUE_SEASON_UNCHANGED`，无法转 manual。 | 把 `champion_source`、`champion_status`、`champion_next_poll_at`、`champion_poll_started_at` 纳入变化判定；全部业务字段一致才返回 unchanged。 | 单测：同队名 wikidata→manual 成功，来源 manual、状态 confirmed、next_poll_at 空，并写审计。 |
| F43 | 次要 | `src/api/v1/admin-league-seasons.test.ts:177` | F28 改语义后该用例仍断言「PATCH 传 champion_team_name 后仍是 wikidata/polling」，全量跑出 1 条红（非 dist 相关），属断言过时。 | 断言改为 manual/confirmed/next_poll_at=null，并保留 `season_phase_state` 原值断言。 | 该文件 2 条全绿，全量失败集合回到 3 条 dist 预期。 |

### 不修项（判定为非功能性 / 超出本轮范围）

- F37：`sp` 杯赛/欧冠 refs 属外部事实，**待用户确认**。
- F38：fd 原始留档调度任务属新增能力，本轮不实现。
- F40：小程序列表分段比分属 Phase 2-3 UI，用户已指定 UI 后续统一开发。

### 轮次 4 修复与核验记录（2026-12-02）

> 修复执行：opencode + deepseek-v4.1-flash（本机实际可用模型 `opencode/deepseek-v4.1-flash-free`；`dai-deepseek/auto/deepseek-v4.1-flash` 在本机 provider 表中不存在，调用即 unknown server error）。
> 分批：fix-41（F31、F32）→ fix-42（F33、F34、F35、F36）→ fix-43（F39、F41、F42、F43）→ fix-44（R1 回归）→ fix-45（R2、R3 断言）。每批先 `cp --parents` 备份到 `backup/fix-NN/`。

| 编号 | 状态 | 落地位置 | 验收 |
|---|---|---|---|
| F31 | 已修 | `http.ts` 三个 query 加可选 `leagueKey`；`registry.ts` 新增 `resolveLeague()` 并在 `fetchQuery` / `getTeams` / `getFixturesFromSource` 三处生效；8 个生产调用点补 `leagueKey: league.league_id` | `registry.test.ts` 断言 `efl_cup` 走 BSD `40`、`coupe_de_france` 走 `44`、缺省 `39` 仍命中 `premier_league` |
| F32 | 已修 | `bsd-adapter.ts` 新增 `seasonUtcBounds()`，按 `target_season_id` 取跨年窗口 | `bsd-adapter.test.ts` 3 条（跨年 2026-01-01 至 2027-12-31、空 `season_ref`、单年 2026） |
| F33 | 已修 | `league-season-maintenance.ts` 网络返回后重新 `findByKey`，人工冠军 / `manual_override` 优先，其余按最新记录重算 | `league-season-maintenance.test.ts` 人工并发写入、fetcher 抛错、无并发三态 |
| F34 | 已修 | `registry.ts` 增加 `getPrimaryResultSource()`；`one-hour-recheck-run.ts` 主源改为 `getFixturesFromSource(主赛果源)`，主源未知/抛错一律 `primary_unavailable` | `one-hour-recheck-run.test.ts`：5d 失败时 BSD 一致或不一致均不得判 passed/changed |
| F35 | 已修 | `provider-status-sync.ts` 开球变化时用 `computeNextPollAt` 重算并落库 `next_poll_at` | 提前 → 新开球减 3 分钟可被 due 查询命中；推迟顺延；不变则不动 |
| F36 | 已修 | `one-hour-recheck-run.ts` 先判状态，`finished` 才要求完整常规比分 | cancelled/live 且无比分 → 写 `changed` 复查、停轮询、账本不变 |
| F39 | 已修 | `fixture-mapper.ts` 新增 `deriveLiveDisplay()`，`live_phase` / `display_minute` 缺失时由 `status.short` + `elapsed` 推导，显式字段优先 | 5d 38 分钟 → `first_half/38`、HT → `halftime`、72 分钟 → `second_half/72`、FT → null |
| F41 | 已修 | `wikidata-champion-client.ts` 新增 `championCandidates()` 与 `resolveChampionTeamName()`（zh-hans > zh > en，先匹配本地 `teams.name_zh`）；runtime 冠军 fetcher 接入 | 乱序候选结果一致；有本地「阿森纳」时保存标准名 |
| F42 | 已修 | `admin-league-seasons.ts` 变化判定纳入 `champion_source` / `champion_status` / 轮询时间 | 同队名 wikidata 转 manual 成功且写审计；重复提交同值仍报 UNCHANGED |
| F43 | 已修 | `api/v1/admin-league-seasons.test.ts` 断言改为 manual / confirmed / `next_poll_at=null` | 该文件 2 条全绿 |
| F37 | 待用户确认 | `sp` 杯赛/欧冠 refs 无真实赛事编号，不猜测定表 | 待 refs 到位后补 live/result fallback |
| F38 | 延后 | fd 原始留档需新增周期任务，超出「只修缺陷」范围 | 下轮实现 |
| F40 | 延后 | Phase 2-3 小程序列表分段比分，用户已指定 UI 统一做 | 后续 UI 轮次 |

修复过程自查发现并修掉的两处回归 / 过时断言（不在原始清单内）：

- **R1**（功能回归，已修）：F34 重构主源查询时把 F31 的 `leagueKey` 一起删了，杯赛复查会按 `leagueId="0"` 命中足总杯；已补 `leagueKey: match.league_id` 并加 `efl_cup` 定向用例。
- **R2/R3**（断言过时，已修）：`provider-team-sync.test.ts`、`secondary-score-observer.test.ts` 的期望 query 缺 `leagueKey`，全量各红 1 条；补断言，未改生产代码。

核验（助手独立执行，非 opencode 自述）：

- 逐文件对照 `backup/fix-41..45` 读真实 diff：改动只落在允许文件内，无新增依赖/schema，无 revert/stash。
- 定向 vitest：11 个受影响文件 196 条通过；`npx tsc -p tsconfig.json --noEmit` 无输出。
- RED→GREEN 反向验证（F35）：临时移除 `next_poll_at: nextPollAt` 落库 → `provider-status-sync.test.ts` 精确红 2 条；恢复后 35 条全绿。
- 全量 `npx vitest run`：**3729 通过 / 3 失败 / 52 跳过（3784）**，失败集合与基线一致（`scripts/vps-db` 整文件、`cloudbase-provision` 2 项、`deploy-preflight` 1 项，均为未 build `dist/` 的预期失败）。
- 未 commit / 未 build / 未部署，未触碰生产目录与 systemd。

## 七、Codex 功能评审与修复清单（2026-12-02 轮次 5）

> 评审模型：gpt-6.1-sol（dai-codex，read-only）；评审输入 `review/codex-findings-20261202-0736-r5.md`，对象为 HEAD `ae345c3` 之上全部未提交改动（88 修改文件 / 37 新增文件，+6112/-372 行），补丁快照 `review-diff.patch`。
> 本轮任务：复核轮次 4 的 F31/F32/F33/F34/F35/F36/F39/F41/F42/F43 修复是否真正落地，并检查是否引入新缺陷。
> 复核结论：**F31 / F32 / F34 / F36 / F39 / F42 / F43 已确认修复**；**F33 / F35 / F41 修复不完整**（分别见 F44、F45、F46/F47）。
> 编号接续，使用 F44..F47。只列功能性/逻辑性问题，不含安全/防御性/性能/风格。

| 编号 | 严重度 | 位置 | 问题 | 修复方案 | 验收 |
|---|---|---|---|---|---|
| F44 | 错误 | `src/application/league-season-maintenance.ts:101`（`LeagueSeasonMaintenanceService.run` 人工覆盖分支） | F33 只在网络返回后重读 `current`，但人工分支仅把冠军字段 `Object.assign` 回由**请求前** `previous` 构造的 `next`，随后 `update({...next})` 仍整份写入：期间管理员保存的人工收官（`manual_override`、`completion_status`、`ended_at`、`reopened_at`）被旧值覆盖，人工收官丢失。 | 人工覆盖分支改为以最新记录为准：`Object.assign(next, current)`（等同丢弃本轮基于旧快照的计算结果），不再逐字段抄冠军字段。 | 单测：阻塞 `championFetcher`，期间保存人工冠军 + 人工收官，再分别放行成功/失败响应 → `champion_source==="manual"`、`manual_override` 非空、`completion_status==="completed"`、`ended_at` 均为管理员写入值。 |
| F45 | 错误 | `src/application/provider-status-sync.ts:334`（`applyScheduledFixture` 的 `kickoffChanged` 分支） | 重算 `next_poll_at` 时把旧的 `match_status:"postponed"` 传进 `computeNextPollAt`，`resolveKind` 判为 `defer` 返回空补丁，落到 `nextPollAt = match.next_poll_at`。延期比赛恢复为 scheduled 且开球提前时，轮询时间仍是旧开球前 3 分钟 → 新开球时不会被 `findDueByNextPollAt` 命中。 | 计算时用**本次即将落库的状态**：`computeNextPollAt({ ...match, kickoff_at: fixture.kickoffAt, match_status: MatchStatus.Scheduled, live_phase: null }, null, serverNow)`。 | 单测：延期比赛原开球 9/10、`next_poll_at` 9/10 11:57；主源改为 9/9 12:00 → `next_poll_at` 为 9/9 11:57 且 `findDueByNextPollAt` 在 9/9 11:57 命中。 |
| F46 | 逻辑 | `src/provider/wikidata-champion-client.ts:132`（`resolveChampionTeamName`） | 本地匹配只用 `LocalTeamName.name_zh` 归一化比较；Wikidata 只给英文标签（如 `Arsenal F.C.`）时永远匹配不上本地 `{name:"Arsenal FC", name_zh:"阿森纳"}`，落库英文名，违背文档第五节「先用 Wikidata 英文名或中文名去匹配本地 `name_zh`」。 | 本地匹配表同时收录 `name_zh` 与英文 `name`（`name` 归一化后映射到该队的 `name_zh`，`name_zh` 为空时不收录）；候选归一化后命中即返回对应 `name_zh`；未命中仍按语言优先级回退。 | 单测：候选 `[{label:"Arsenal F.C.",lang:"en"}]` + 本地 `{name:"Arsenal FC",name_zh:"阿森纳"}` → `"阿森纳"`；无本地命中时仍回退英文；中文候选优先级不变。 |
| F47 | 逻辑 | `src/provider/wikidata-champion-client.ts:170`（`competitionQuery`） | `SELECT ?winnerLabel` 与多语言 `?seasonLabel` 连接产生笛卡尔重复行，`LIMIT 20` 作用在行上而非标签上：同一赛季标签语言较多时，20 行可能全被某一语言的冠军标签占满，`zh-hans` 标签被截断，简体优先失效。 | 查询改为 `SELECT DISTINCT ?winnerLabel`（限制条数前先去重），其余不变。 | 单测：`fetchWikidataChampion` 的 mock fetch 断言解码后的 query 含 `SELECT DISTINCT ?winnerLabel`；构造重复行的响应时 `championCandidates` 去重且仍含 `zh-hans` 候选。 |

### 不修项（判定为非功能性 / 超出本轮范围）

- 无新增不修项。F44..F47 全部为功能性/逻辑性问题，本轮全部进入修复清单。
- 轮次 4 遗留项维持原判：F37（`sp` 杯赛/欧冠 refs，**待用户确认**）、F38（fd 原始留档周期任务，延后）、F40（Phase 2-3 小程序列表分段比分，UI 延后）。
