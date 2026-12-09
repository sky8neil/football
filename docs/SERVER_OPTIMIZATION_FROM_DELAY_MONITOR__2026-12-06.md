# 服务端优化开发方案（详细实现规范）

> 文档版本：v1.1（开发落地版）  
> 整理时间：2026-12-06  
> 适用范围：`football` 服务端（`src/provider/`、`src/application/`、`src/domain/`、`src/runtime/`、`scripts/`）  
> 依据数据：
> - 主动全量监控（64 场）：`/home/neilxu/football-monitor-2026-12-04T07-05-13/`
> - 被动延期监控（曼联 vs 考文垂 `93ca6b2d-3c4f-4ad9-9c00-b579dd202867`）：`/home/neilxu/football-postponed-watch-20261205/`
> - 比赛延期实况与 5 个上游 API 核对记录：[MAN_UTD_VS_COVENTRY_DELAY_ANALYSIS__2026-12-05.md](file:///home/football/docs/MAN_UTD_VS_COVENTRY_DELAY_ANALYSIS__2026-12-05.md)

---

## 零、范围说明

本文档面向研发直接按章落地，覆盖 **6 项确定实施的优化**（含具体文件、函数签名、状态流转、边界条件与测试用例）：

1. **P0-1**：手动接管模式下主源失败自动降级查备用源（BSD）
2. **P0-2**：BSD `delayed` 状态独立保留与推迟后新开球时间感知
3. **P0-3**：球队映射缺失数据修复 + 赛前 48 小时自动巡检告警 + **半自动候选匹配（CLI & Web 管理后台确认/修改）**
4. **P1-1**：切回自动模式时的单场即时同步提速（单场 ID 精准查 + 缩窄回退窗口）
5. **P1-2**：手动模式无变化/失败时的阶梯退避写库（`3m → 3m → 3m → 10m → 15m → 20m → 25m → 30m`）
6. **P1-3**：上游超时/断连/5xx 瞬时故障每 5 秒重试 1 次

> **明确不做（暂不处理）**：历史遗留的 `daily_consistency_mismatch`（13 条生涯统计不一致）与 `settlement_health_alert`（`open_blocking_anomalies=1`）本次不在改动范围内。

---

## 一、P0-1：手动接管模式下主源失败自动降级查备用源

### 1.1 现状与根因
- [match-poll-apply.ts](file:///home/football/src/application/match-poll-apply.ts#L52-L99)：`applyMatchPollSchedule` 检测到 `isManualControlActive(match)` 为真时，直接进入 `applyManualControlObservation` 并只返回 `{ next_poll_at }`，**从未返回 `needs_bsd_fallback`**。
- [due-match-poll-run.ts](file:///home/football/src/application/due-match-poll-run.ts#L241-L263)：只有当 `change.needs_bsd_fallback !== undefined` 时才会调用 `deps.observeFallback(match)`。
- 结果：当英超主源 `5d` 因球队映射缺失或超时返回 `primary_failure` 时，手动模式永远不会降级去查已绑定的 `bsd`，导致 `provider_last_observed` 长期停滞。

### 1.2 具体改动点

#### (1) `src/application/match-poll-apply.ts`
修改 `applyManualControlObservation(repo, match, observed, now)`：
1. 若 `match.match_status` 为终态（`Cancelled` / `Abandoned`），保持原逻辑：`next_poll_at = null` 并落库返回。
2. **新增主源失败降级判断**（放在写库之前）：
   ```ts
   const primaryFailed =
     observed === null || observed.primary_failure != null;
   if (primaryFailed && observed?.fallback_source !== true) {
     // 不在本轮提前写库，交由 due-match-poll-run 触发 observeFallback
     return {
       needs_bsd_fallback: observed?.primary_failure ?? "not_found",
     };
   }
   ```
3. 当 `observed !== null && observed.primary_failure == null` 时（包含主源成功，或降级备源 `fallback_source === true` 成功）：
   - 构造最新的 `provider_last_observed` 快照（字段与现有逻辑一致，绝不修改 `match_status`、`kickoff_at`、`settlement_status`、不触发 `freeze`）。
   - 结合**优化项 P1-2** 的退避规则计算 `next_poll_at` 与 `manual_poll_unchanged_count`，一次性调用 `persistMatchFields` 落库。
4. 当降级备源也失败时（即 `observed?.fallback_source === true && (observed.primary_failure != null)`）：
   - 不再返回 `needs_bsd_fallback`（防止死循环）；
   - 不覆盖已有的 `provider_last_observed`；
   - 按 **P1-2** 递增 `manual_poll_unchanged_count` 并计算退避后的 `next_poll_at` 落库。

#### (2) `src/application/due-match-poll-run.ts`
修改第 241–263 行的降级分支：
- 当前若 `deps.observeFallback` 返回 `null`（例如备用源也查不到或超时），代码直接跳过第二次 `applyMatchPollSchedule`，在手动模式下会导致本次不写 `next_poll_at`、下一分钟立刻重新进入 due 队列。
- **修改**：当 `change.needs_bsd_fallback !== undefined` 时：
  - 若 `deps.observeFallback === undefined`，或 `fallbackObservation === null`，在手动模式下需显式传入兜底失败观测：
    ```ts
    const effectiveFallback: MatchPollObservation = fallbackObservation ?? {
      primary_failure: change.needs_bsd_fallback,
      fallback_source: true,
    };
    ```
    再调用一次 `applyMatchPollSchedule(applyRepo, match, effectiveFallback, deps.serverNow, freeze)`，确保推进 `next_poll_at` 并更新退避计数。

### 1.3 单元测试
- 在 `src/application/match-poll-apply.test.ts` 新增：
  - 手动模式下主源返回 `{ primary_failure: "not_found", fallback_source: false }` 时，不写库且返回 `{ needs_bsd_fallback: "not_found" }`；
  - 手动模式下备源返回 `{ provider: "bsd", status_code: "FT", match_status: "finished", regular_home_score: 3, regular_away_score: 1, fallback_source: true, primary_failure: null }` 时，只更新 `provider_last_observed` 与 `next_poll_at`，不改 `match_status`、不触发 `freeze`。
- 在 `src/application/due-match-poll-run.test.ts` 新增：
  - 手动模式下主源返回 `not_found` → 自动调用 `observeFallback` → 写入 BSD 观测快照；
  - 手动模式下主源和备源都失败（备源返回 `null`）→ 依然正确推进 `next_poll_at`，不产生死循环。

---

## 二、P0-2：BSD `delayed` 状态独立保留与推迟后新开球时间感知

### 2.1 现状与根因
- [bsd-adapter.ts](file:///home/football/src/provider/bsd-adapter.ts#L12-L15)：`case "delayed": return "NS";`，上游发出的 `delayed` 被吞成普通未开赛。
- [status.ts](file:///home/football/src/provider/status.ts#L23-L45)：`STATUS_MAP` 未包含 `"DELAYED"`。
- 当比赛在原定开球前临时推迟并公布新开球时间（如 `15:00Z → 16:35Z`）时，自动轮询仍按旧 `kickoff_at` 计算窗口，未跟随新开球时间校准。

### 2.2 具体改动点

#### (1) `src/provider/bsd-adapter.ts`
在 `mapStatus(status: unknown)` 中拆分 `"delayed"`：
```ts
case "upcoming":
case "notstarted":
  return "NS";
case "delayed":
  return "DELAYED";
```

#### (2) `src/provider/status.ts`
在 `STATUS_MAP` 中新增：
```ts
["DELAYED", { kind: "scheduled", kickoffConfirmed: false }],
```
- **设计原因**：同日临场推迟（如推迟 30–95 分钟）不等于改期到其他日期的 `PST`（`postponed`）。映射为 `{ kind: "scheduled", kickoffConfirmed: false }` 既不会错误把比赛标成 `postponed` 误导前端用户，也不会触发 `UNEXPECTED_PROVIDER_STATUS` 阻塞异常，同时完整保留了 `rawStatus = "DELAYED"` 与 `kickoffConfirmed = false` 语义。

#### (3) `src/application/match-poll-apply.ts` 与 `src/application/match-poll-scheduler.ts`
1. **记录延期观测告警日志**（`auto` 与 `manual` 模式均适用）：
   - 当 `observed?.status_code === "DELAYED"` 且此前 `match.provider_last_observed?.raw_status !== "DELAYED"` 时，通过可选 `log` 输出结构化事件：
     ```json
     {
       "event": "match_kickoff_delayed_observed",
       "match_id": "...",
       "provider": "bsd",
       "current_kickoff_at": "2026-12-05T15:00:00.000Z",
       "observed_kickoff_at": "2026-12-05T16:35:00.000Z",
       "observed_at": "2026-12-05T14:57:01.000Z"
     }
     ```
2. **自动模式下同步推迟后的新开球时间**：
   - 在 `applyMatchPollSchedule`（仅 `!isManualControlActive(match)` 分支）中，若满足全部条件：
     - `match.match_status === MatchStatus.Scheduled`
     - `match.period_anchor_at === null`（尚未进入开赛锚定）
     - `observed !== null && observed.primary_failure == null && observed.kickoff_at != null`
     - `Math.abs(observed.kickoff_at.getTime() - match.kickoff_at.getTime()) >= 5 * 60_000`（偏差 ≥ 5 分钟）
     - `observed.kickoff_at.getTime() > match.kickoff_at.getTime()`（推迟）或 `observed.match_status === MatchStatus.Scheduled`
   - 执行：
     - `fields.kickoff_at = observed.kickoff_at`；
     - `fields.kickoff_confirmed = observed.status_code !== "DELAYED" && observed.status_code !== "TBD"`；
     - **保护预测截止时间**：若 `match.prediction_closed_at !== null` 或 `now >= match.prediction_deadline_at`，**严禁**修改 `prediction_deadline_at` 或重新打开预测；
     - 使用 `{ ...match, kickoff_at: observed.kickoff_at }` 重新调用 `computeNextPollAt`，使 `next_poll_at` 精准对齐新开球窗口（新开球前 3 分钟～后 10 分钟）。
     - 同时更新 `fields.provider_last_observed`（记录 `raw_status: "DELAYED"` 等）。

### 2.3 单元测试
- `src/provider/bsd-adapter.test.ts`：`status: "delayed"` 映射为 `fixture.status.short === "DELAYED"`。
- `src/provider/status.test.ts`：`mapProviderStatus("DELAYED")` 返回 `{ kind: "scheduled", kickoffConfirmed: false }`。
- `src/application/match-poll-apply.test.ts`：
  - 自动模式下 `observed.kickoff_at` 从 `15:00Z` 变为 `16:35Z` 时，更新 `kickoff_at` 且重算 `next_poll_at` 到 `16:32Z`，且已截止的 `prediction_deadline_at` 保持不变；
  - 首次观测到 `status_code: "DELAYED"` 时触发 `match_kickoff_delayed_observed` 日志，重复观测不重复刷日志。

---

## 三、P0-3：球队映射缺失数据修复 + 赛前 48 小时自动巡检告警

### 3.1 现状与根因
- 监控中 `one_hour_recheck_primary_unavailable`（67 次）和 `secondary_source_unavailable`（46 次）均源于 `5d` / `of` 缺少部分球队（如考文垂 `Coventry City`）的 `team_src_map` 映射。
- 目前 `provider-cross-source.ts` 仅打印 `console.warn("[team_mapping_missing]")` 并写一条快照，缺乏赛前汇总巡检与告警。

### 3.2 具体改动点

#### (1) 立即数据修复（运维脚本）
- 使用现有工具 `scripts/providers-map-teams.mjs` 扫描五大联赛 2026/27 赛季全部球队，补齐考文垂（`Coventry City`）以及监控日志里出现 `fixture_not_found` 的所有未映射球队在 `5d`、`of` 中的 `team_src_map` 记录。

#### (2) 新增赛前 48 小时映射巡检：`src/application/team-mapping-audit.ts`
新建函数 `auditUpcomingMatchTeamMappings(deps)`：
- **输入**：
  - `repo`（需读取 `matches`、`teamProviderMappings`）
  - `sourcesConfig: ProviderSourcesConfig`（来自 `src/provider/sources.ts`）
  - `serverNow: Date`
  - `windowHours?: number`（默认 `48`）
  - `log?: (entry: Record<string, unknown>) => void`
- **执行逻辑**：
  1. 查询 `kickoff_at` 落在 `[serverNow, serverNow + windowHours * 3600_000]` 且 `match_status === MatchStatus.Scheduled`、`superseded_by === null` 的全部比赛。
  2. 对每场比赛，根据 `sourcesConfig.sources` 找出该比赛所属 `league_id` 上角色非 `disabled` 且非 `archive_only` 的数据源列表（例如英超为 `bsd`、`5d`、`of`）。
  3. 对每个数据源对应的 `provider`，查询 `teamProviderMappings` 是否存在 `home_team_id` 和 `away_team_id` 的映射。
  4. 汇总所有缺失项；若 `missing_items.length > 0`，输出一条结构化告警日志：
     ```json
     {
       "event": "upcoming_match_team_mapping_missing",
       "severity": "warn",
       "window_hours": 48,
       "missing_match_count": 1,
       "items": [
         {
           "match_id": "93ca6b2d-...",
           "league_id": "premier_league",
           "kickoff_at": "2026-12-05T15:00:00.000Z",
           "missing_sources": [
             { "source_id": "5d", "provider": "5dollar", "missing_team_ids": ["775b8cbe-..."] },
             { "source_id": "of", "provider": "openfoot", "missing_team_ids": ["e2770bd1-...", "775b8cbe-..."] }
           ]
         }
       ]
     }
     ```
- **调度接入**：在 `src/runtime/scheduled-jobs.ts` 的每日定期任务（与 `DailyConsistency` 同频，24 小时一次，通过 `sched_state` 去重确保每天只报一次）中调用 `auditUpcomingMatchTeamMappings`。

#### (3) 新增半自动候选匹配引擎：`src/application/team-mapping-candidates.ts`（同时供 CLI 脚本与 Web 后台复用）
- **核心原则**：**只生成推荐候选，绝不自动写库**；必须经人工在 CLI 或 Web 后台点“确认”后，才通过既有绑定接口写入 `team_src_map`。
- **匹配算法 `suggestTeamMappingCandidates(deps)`**：
  1. 先调用 `auditUpcomingMatchTeamMappings`（或根据指定 `league_id` 扫描缺映射球队）得到待补齐清单 `{ team_id, league_id, name, name_zh, missing_sources }`。
  2. 对每个涉及的 `(league_id, source_id)`，通过 `ProviderRegistry.fetchTeams` 拉取该数据源当季的球队列表 `{ provider_team_id, name }`。
     - **配额保护与缓存**：按 `(league_id, source_id)` 缓存上游球队列表 **24 小时**（可放内存缓存或 `provider_snaps`）；仅当显式传入 `refresh: true` 且距上次拉取 ≥ 10 分钟（冷却期）时才重新请求第三方 API，防止页面反复刷新打爆 `5d`/`of` 配额。
  3. 队名归一化与打分（复用 [providers-map-teams.mjs](file:///home/football/scripts/providers-map-teams.mjs#L25-L29) 的归一化逻辑：去重音、转小写、去 `fc/afc/football club`、去标点）：
     - 精确相等（如 `coventry city` === `coventry city`）→ 置信度 `"high"`（1.0）
     - 包含/前缀词集命中（如 `coventry` ⊂ `coventry city`、`man utd` vs `manchester united` 结合常见缩写词典 `utd↔united`, `city`, `st↔saint`, `ath↔athletic`）→ 置信度 `"medium"`（0.7–0.9）
     - 编辑距离 / 词交集兜底 → 置信度 `"low"`（< 0.7）
     - 排除已绑定到本联赛其他球队的 `provider_team_id`（避免推荐冲突编号）。
  4. 每个 `(team_id, source_id)` 返回按分数降序排列的 **Top 5 候选列表** `candidates: [{ provider_team_id, provider_team_name, confidence: "high" | "medium" | "low", score }]` 及默认首选 `recommended`。
- **CLI 辅助脚本**：新建 `scripts/providers-suggest-team-mappings.mjs`，调用上述引擎输出 JSON 清单（兼容 `providers-map-teams.mjs --input` 格式），方便命令行快速批量核对导入。

#### (4) 接入 Web 管理后台（查看清单、一键确认、手动修改）
复用现有的 `admin/` 页面与 `src/api/v1/admin-teams.ts` 体系，改动集中且低风险：

1. **新增后端只读接口**：
   - 路由：`GET /v1/admin/teams/mapping-candidates`（注册在 `src/gateway/http.ts`，处理函数放在 `src/api/v1/admin-teams.ts`）。
   - 查询参数白名单：`league_id`（可选）、`window_hours`（默认 `48`，范围 `1..336`）、`refresh`（`"true" | "false"`，默认 `"false"`）。
   - 鉴权与限流：复用现有管理员会话校验与 `defaultApiRateLimiter`；当 `refresh=true` 处于 10 分钟冷却期时，直接返回缓存并附带 `cache_cooldown_seconds`。
   - 返回结构：
     ```json
     {
       "data": {
         "generated_at": "2026-12-06T03:00:00.000Z",
         "window_hours": 48,
         "items": [
           {
             "team_id": "775b8cbe-56ec-48b5-9bcf-88335f9ebec9",
             "league_id": "premier_league",
             "name": "Coventry City FC",
             "name_zh": "考文垂",
             "upcoming_kickoff_at": "2026-12-05T15:00:00.000Z",
             "source_id": "5d",
             "provider": "5dollar",
             "recommended": {
               "provider_team_id": "1193753576",
               "provider_team_name": "Coventry",
               "confidence": "high",
               "score": 0.95
             },
             "candidates": [
               { "provider_team_id": "1193753576", "provider_team_name": "Coventry", "confidence": "high", "score": 0.95 }
             ]
           }
         ]
       }
     }
     ```
2. **确认/修改写入接口（零新增，直接复用现有接口）**：
   - 前端点击“确认绑定”或“修改后保存”时，直接调用现有 `POST /v1/admin/teams/:team_id/mappings`（`admin/api.js` 里的 `api.upsertTeamMapping`），传入 `{ provider, provider_team_id, reason: "后台候选清单确认绑定" }`。
   - 自动复用既有的**防冲突检查**、**审计日志记录**以及**自动关闭对应 `team_mapping_missing` 异常**能力。
3. **Web 管理后台前端改动**：
   - `admin/api.js`：新增 `listTeamMappingCandidates(params = {})` 调用 `GET /admin/teams/mapping-candidates`。
   - `admin/index.html`：在 `tab-teams`（球队管理页签）顶部新增一个可折叠卡片 **“缺失映射待确认清单”**，包含：
     - 顶部操作栏：未处理条数徽标、联赛筛选（联动现有 `teams-league-filter`）、“刷新候选”按钮（带冷却提示）；
     - 清单表格：球队（中文名 + 英文名）、最近开球时间、缺失数据源、**推荐候选下拉框**（默认选中 `recommended`，显示队名 + 外部编号 + 匹配度标签 `高/中/低`）、**手动编号输入框**（选“手动输入”或直接修改编号时可用）、操作列（**“确认绑定”**按钮）。
   - `admin/app.js`：
     - 切到 `teams` 页签时并行加载 `loadTeams()` 与 `loadTeamMappingCandidates()`；
     - 点击“确认绑定”后，按钮置为 loading，调用 `api.upsertTeamMapping(...)`，成功后从清单移除该行并刷新下方球队映射列表；若后端返回冲突错误（409），弹窗提示是否覆盖（`overwrite: true`）。

### 3.3 单元测试
- 新建 `src/application/team-mapping-audit.test.ts`：
  - 48 小时内某场英超缺少 `5d` 客队映射时，精准报出 `source_id: "5d"` 和缺失的 `team_id`；
  - 映射齐全时返回 `missing_match_count: 0` 且不发告警；
  - 超过 48 小时或已完赛的比赛不计入本次巡检。
- 新建 `src/application/team-mapping-candidates.test.ts`：
  - 精确匹配/缩写匹配（如 `Coventry City FC` ↔ `Coventry`、`Manchester United FC` ↔ `Man Utd`）返回 `high`/`medium` 候选并正确排序；
  - 已被其他球队占用的 `provider_team_id` 不会出现在推荐候选里；
  - 24 小时缓存命中时不重复调用上游 `fetchTeams`，`refresh: true` 在 10 分钟冷却期内直接走缓存。
- 扩展 `src/api/v1/admin-teams.test.ts` 与 `admin/admin-frontend.test.mjs`：
  - 验证 `GET /v1/admin/teams/mapping-candidates` 参数校验、鉴权与返回结构；
  - 验证前端点击“确认绑定”和手动改编号保存后正确调用 `upsertTeamMapping` 并刷新列表。

---

## 四、P1-1：切回自动模式时的单场即时同步提速

### 4.1 现状与根因
- [manual-match-sync.ts](file:///home/football/src/application/manual-match-sync.ts#L79-L95)：切回自动时用 `dateFrom: dayBefore, dateTo: dayAfter`（3 天全联赛列表）拉取 BSD，单次返回大量冗余字段（含 `head_to_head` 等），易触发 [manual-match-control.ts](file:///home/football/src/application/manual-match-control.ts#L164) 中 `IMMEDIATE_SYNC_TIMEOUT_MS = 8_000` 超时退化为 `deferred`。

### 4.2 具体改动点

#### (1) `src/provider/bsd-adapter.ts` 与 `src/provider/registry.ts`
- 在 `BsdAdapter` 新增方法：
  ```ts
  async fetchFixtureById(
    eventId: string,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
  ): Promise<ApiFootballFixture | null>
  ```
  直接请求 `GET events/${encodeURIComponent(eventId)}/`（经 `mapEvent` 归一化；404 返回 `null`）。实测该单场接口响应约 250ms。
- 在 `ProviderRegistry` 暴露可选方法 `getFixtureBySourceId(sourceId, externalId, leagueId, seasonId, serverNow)`，走既有配额/日志封装，并允许透传 `disableTransientRetry: true`（见 P1-3，避免短超时同步接口被 5s 重试拖慢）。

#### (2) `src/application/manual-match-sync.ts`
修改 `createImmediateMatchSync` 拉取顺序：
1. **第一优先（单场直查）**：查询 `repo.matchProviderMappings` 中本场已绑定的 `bsd` 外部 ID；若存在且 `deps.client.getFixtureBySourceId` 可用，直接单场拉取 `events/{id}/`。
2. **第二优先（当天 1 天窗口）**：若无单场直查结果，则用 `dateFrom: day, dateTo: day`（仅当天 1 天，不再默认拉 3 天）调用 `deps.client.getFixtures`（`jobType: SyncJobType.FutureSchedule`）。
3. **第三优先（±1 天兜底）**：仅当当天 1 天列表未命中（例如跨 UTC 零点改期）时，再回退到 `dayBefore ~ dayAfter`。

### 4.3 单元测试
- `src/application/manual-match-sync.test.ts`：
  - 已绑定 BSD 外部 ID 时优先走单场直查，不再请求 3 天列表；
  - 单场直查返回 `null` 时自动回退当天 1 天列表；
  - 当天未命中时回退 ±1 天列表。

---

## 五、P1-2：手动模式无变化/失败时的阶梯退避写库

### 5.1 退避规则（严格按确认需求）
在手动接管模式（`control_mode === "manual"`）下，记录连续“上游无变化或主/备源均失败”的轮询次数 `n`（从 `1` 开始）：

| 连续无变化/失败次数 `n` | 下次轮询间隔 |
| :---: | :---: |
| 第 1 次（`n = 1`） | **3 分钟** |
| 第 2 次（`n = 2`） | **3 分钟** |
| 第 3 次（`n = 3`） | **3 分钟** |
| 第 4 次（`n = 4`） | **10 分钟** |
| 第 5 次（`n = 5`） | **15 分钟** |
| 第 6 次（`n = 6`） | **20 分钟** |
| 第 7 次（`n = 7`） | **25 分钟** |
| 第 8 次及以上（`n >= 8`） | **30 分钟（封顶）** |

### 5.2 具体改动点

#### (1) `src/domain/types.ts` 与 `src/schema/collections.ts`
在 `Match` 接口与 schema 中新增可选字段（兼容旧文档，缺省视为 `0` / `null`）：
```ts
/** 手动模式下连续无变化/失败的观测次数，用于阶梯退避。 */
manual_poll_unchanged_count?: number | null;
/** 最近一次轮询执行时间（用于与业务 updated_at 区分）。 */
last_polled_at?: Date | null;
```

#### (2) `src/application/match-poll-apply.ts`
1. 新增纯函数 `computeManualObservationPollDelayMs(consecutiveUnchanged: number): number`：
   ```ts
   export function computeManualObservationPollDelayMs(consecutiveUnchanged: number): number {
     if (consecutiveUnchanged <= 3) return 3 * 60_000;
     const minutes = Math.min(30, 10 + (consecutiveUnchanged - 4) * 5);
     return minutes * 60_000;
   }
   ```
2. 新增变化比较函数 `hasManualObservationChanged(prev, next): boolean`：
   - 对比 `provider`、`match_status`、`raw_status`、`kickoff_at`（ISO 字符串）、`live_phase`、`display_minute`、`regular_home_score`、`regular_away_score`。
   - 任意一项不同即视为**有变化**。
3. 在 `applyManualControlObservation` 中应用退避：
   - **有变化**（且为有效观测）：
     - `fields.provider_last_observed = nextSnapshot`；
     - `fields.manual_poll_unchanged_count = 0`；
     - `delayMs = 3 * 60_000`；
     - 更新 `fields.updated_at = now` 与 `fields.last_polled_at = now`。
   - **无变化或主/备源均失败**：
     - `const nextCount = (match.manual_poll_unchanged_count ?? 0) + 1;`
     - `fields.manual_poll_unchanged_count = nextCount`；
     - `delayMs = computeManualObservationPollDelayMs(nextCount)`；
     - 写入 `fields.next_poll_at` 与 `fields.last_polled_at = now`（**注意**：仅推进调度时间时不主动刷新 `provider_last_observed`）。
   - **新开球时间防漏钳制**：若最新或已记录的 `provider_last_observed?.kickoff_at` 在未来（`kickoffMs > now.getTime()`），则 `nextPollAt = new Date(Math.min(now.getTime() + delayMs, Math.max(now.getTime() + 3 * 60_000, kickoffMs - 3 * 60_000)))`，确保临近上游新开球前 3 分钟准时恢复监测。

#### (3) `src/application/manual-match-control.ts`
- 在 `applyManualControl`（管理员每次手动操作）与 `resumeAutoMode`（切回自动）时，将 `manual_poll_unchanged_count` 重置为 `0`。

### 5.3 单元测试
- `src/application/match-poll-apply.test.ts`：
  - 验证 `computeManualObservationPollDelayMs` 对 `n = 1..10` 的精确返回值：`3m, 3m, 3m, 10m, 15m, 20m, 25m, 30m, 30m, 30m`；
  - 验证连续无变化退避到 20 分钟后，一旦观测到比分或状态变化，`manual_poll_unchanged_count` 归零且下次间隔立刻恢复为 3 分钟；
  - 验证存在未来新开球时间时，`next_poll_at` 被钳制在 `newKickoffAt - 3min`。

---

## 六、P1-3：上游超时/断连每 5 秒重试 1 次

### 6.1 现状与根因
- [registry.ts](file:///home/football/src/provider/registry.ts#L95-L107) 目前只有在存在第二把 API Key 时才做 failover 重试；单 Key 数据源（`bsd`、`5d`、`of`、`sp`）遇到网络超时、断连或 Cloudflare 525/502 时直接失败，导致整轮轮询丢数据。

### 6.2 具体改动点

#### (1) `src/provider/transport.ts`
在 `FetchProviderHttpClientOptions` 中新增可选配置：
```ts
/** 瞬时故障（超时/断连/408/502/503/504/525）最大重试次数，默认 1。 */
transientRetryMaxAttempts?: number;
/** 瞬时故障重试等待时间（毫秒），默认 5_000（5 秒）。 */
transientRetryDelayMs?: number;
/** 可注入等待函数，供测试 mock；默认 setTimeout。 */
sleepImpl?: (ms: number) => Promise<void>;
/** 重试日志回调（不得输出 apiKey）。 */
onRetry?: (info: { attempt: number; delay_ms: number; error: string; path: string }) => void;
```
在 `FetchProviderHttpClient.getJsonResponse` 中包裹重试循环：
1. **可重试错误判定函数 `isTransientTransportError(error: unknown): boolean`**：
   - `error instanceof ProviderQuotaExceededError` → `false`（429 严禁重试）
   - `error instanceof ProviderDataError` → `false`（数据格式错严禁重试）
   - `error instanceof ProviderHttpError` → 仅当 `error.status` 属于 `408 | 502 | 503 | 504 | 525` 时返回 `true`（其余 4xx/5xx 如 401/403/404 返回 `false`）
   - 其他普通 `Error`（即 `wrapTransportFailure` 产出的 `provider timeout error`、`fetch failed`、`ECONNRESET`、`ETIMEDOUT` 等网络/断连异常）→ 返回 `true`
2. **重试行为**：
   - 当捕获错误满足 `isTransientTransportError(error)` 且 `attempt < this.transientRetryMaxAttempts` 时：
     - 调用 `this.onRetry?.({ attempt: attempt + 1, delay_ms: this.transientRetryDelayMs, error: message, path })`；
     - `await this.sleepImpl(this.transientRetryDelayMs)`（默认等待 **5000ms**）；
     - 发起第 2 次请求；若仍失败则直接抛出错误给上层。
3. **短超时接口豁免（防止阻塞同步 HTTP 接口）**：
   - `getJsonResponse` 支持通过可选请求参数 `{ disableTransientRetry?: boolean }` 跳过 5 秒重试；
   - 在 **P1-1** 的 `manual-match-sync.ts`（8 秒同步接口）中传入 `disableTransientRetry: true`；
   - 在后台 worker（`due-match-poll-run.ts`、45 秒 tick 预算）和 `periodic` 定时任务中默认开启（每 5 秒重试 1 次）。

### 6.3 单元测试
- `src/provider/transport.test.ts`：
  - 第 1 次抛超时错误（`AbortError`）或返回 `525`/`502`，验证调用 `sleepImpl(5000)` 后发起第 2 次请求并成功返回；
  - 连续 2 次超时后直接抛出异常（不无限重试）；
  - 返回 `429`、`404`、`401` 或非法 JSON 时**不重试**，直接抛出；
  - 传入 `disableTransientRetry: true` 时即使超时也不重试。

---

## 七、建议实施顺序

1. **第一批（直接消除昨晚同类盲区）**：P0-1（手动模式降级查备源） + P1-2（手动模式阶梯退避写库） + P0-2（BSD `delayed` 与新开球时间感知）。
2. **第二批（数据修复与防复发）**：P0-3（补全考文垂等球队映射 + 48 小时赛前巡检）。
3. **第三批（体验与抗抖动）**：P1-1（切回自动单场直查提速） + P1-3（超时/断连每 5 秒重试 1 次）。
