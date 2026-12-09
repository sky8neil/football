# Code Review 报告：服务端延期监控优化（Commit `5e50c28`）

> Review 对象：
> - Worktree：`/root/.local/share/opencode/worktree/0dd671/server-delay-optimization`
> - 分支：`feat/server-delay-optimization`
> - 提交：`5e50c287b9a13d7e589c1fd59d61811890753d99`
> - 对照文档：[SERVER_OPTIMIZATION_FROM_DELAY_MONITOR__2026-12-06.md](file:///home/football/docs/SERVER_OPTIMIZATION_FROM_DELAY_MONITOR__2026-12-06.md)
> - Review 时间：2026-12-06

---

## 一、总体评价

- **完成度与质量**：P0-1、P0-2、P0-3（含半自动候选引擎、CLI 与 Web 后台确认清单）、P1-1、P1-2、P1-3 全部 6 项均已落地，未改动范围外的历史遗留告警。
- **验证结果**：在 worktree 中实测 `npx tsc --noEmit` 零报错；11 个后端单测文件（210 tests）与前端 `admin/admin-frontend.test.mjs`（20 tests）**全部通过**。
- **亮点**：
  - `due-match-poll-run.ts` 妥善处理了手动模式下备源抛异常或返回 `null` 的兜底推进，避免每分钟死循环；
  - `team-mapping-audit.ts` 按 `schedule / kickoff / live / result` 四个观测角色检查缺失源，避免漏掉 `schedule=disabled` 的 `5d`/`of`；
  - 前端严格用 DOM API 渲染（无 `innerHTML` 注入风险），写入完全复用现有 `upsertTeamMapping` 接口（自带审计与异常关闭）。

以下列出本次 Review 发现的 **7 个具体问题（3 个 P1、3 个 P2、1 个 P3）** 及对应的修复方案。

---

## 二、问题清单与解决方案

### 【P1-1】切回自动同步的 1 天 / ±1 天回退窗口未禁用 5 秒瞬时重试，仍可能顶爆 8 秒超时

- **位置**：`src/application/manual-match-sync.ts` 第 105–118 行（`fetchWindow`）及第 135–162 行
- **问题描述**：
  - 步骤 1（单场直查 `getFixtureBySourceId`）正确传入了 `{ disableTransientRetry: true }`；
  - 但步骤 2（当天 1 天窗口）和步骤 3（±1 天窗口）调用的 `deps.client.getFixtures(...)` **未传入禁用重试标记**。当单场直查未命中而列表请求超时（10s）时，传输层会在 5 秒后再重试 10 秒，直接触发 `IMMEDIATE_SYNC_TIMEOUT_MS = 8_000` 超时退化，且被 `Promise.race` 放弃的异步请求仍会在后台多发一次无意义重试、白白消耗配额。
- **解决方案**：
  1. 在 `src/provider/http.ts` 的 `ApiFootballFixturesQuery` 中新增可选字段 `disableTransientRetry?: boolean`。
  2. 在 `src/provider/registry.ts` 的 `fetchQuery` / `callOptions` 中透传 `disableTransientRetry` 到各 adapter 的 `getJson` / `getJsonResponse` 请求选项。
  3. 在 `src/application/manual-match-sync.ts` 的 `fetchWindow` 中显式传入 `disableTransientRetry: true`。

---

### 【P1-2】`ProviderRegistry` 构造传输客户端时漏接 `onRetry` 日志回调，且多 Key 源可能叠加重试导致超时

- **位置**：`src/provider/registry.ts` 第 271–279 行、第 147–156 行
- **问题描述**：
  1. `FetchProviderHttpClient` 提供了 `onRetry` 回调，但 `ProviderRegistry` 创建客户端时只传了 `onResponse`，**漏传 `onRetry`**，导致线上触发 5 秒重试时完全没有 `provider_transient_retry` 日志可排查。
  2. 对多 Key 源（如 `fd`），第一把 Key 失败会先在传输层等 5 秒重试 1 次（最坏 25s），失败后 `PooledProviderHttpClient` 切第二把 Key 又会再等 5 秒重试 1 次（累计最坏 50s），可能直接超掉 45 秒 tick 预算。
- **解决方案**：
  1. 在 `src/provider/registry.ts:271-279` 补充：
     ```ts
     onRetry: (info) => this.log?.({
       event: "provider_transient_retry",
       source_id: source.source_id,
       key_id: key.key_id,
       ...info,
     }),
     ```
  2. 在 `PooledProviderHttpClient` 切第二把 Key failover 重试时，传入 `{ ...options, disableTransientRetry: true }`，避免“单 Key 5s 重试 × 多 Key failover”叠加成 4 次请求。

---

### 【P1-3】候选匹配引擎的两处过滤缺陷：截断 Top 5 在排除已占用之前，且无 `teams.findAll` 时判重失效

- **位置**：`src/application/team-mapping-candidates.ts` 第 177–212 行、第 369–376 行
- **问题描述**：
  1. **过滤顺序倒置**：`rankTeamNameCandidates` 第 188 行先 `.slice(0, TOP_CANDIDATES)` 截取前 5 名，第 375 行才过滤 `!occupied.has(...)`。若前 5 名中有多个编号已被同联赛其他球队占用，最终返回条数会少于 5，极端情况下可能把排第 6 但真正未占用的正确球队截掉。
  2. **`findById` 路径下 `occupied` 失效**：当仓储未实现 `teams.findAll` 而回退到 `teams.findById` 时，`loadTeamIndex` 仅加载了缺映射的 `requiredTeamIds`，未加载已映射球队。此时第 372 行 `teamIndex.get(mapping.team_id)?.league_id === requirement.leagueId` 对所有已映射球队均为 `undefined`，导致 `occupied` 为空，已占用编号无法被排除。
- **解决方案**：
  1. 为 `rankTeamNameCandidates` 增加可选参数 `occupied?: ReadonlySet<string>`，在 `.filter(candidate => candidate.score >= MIN_CANDIDATE_SCORE)` 阶段同步过滤 `!occupied?.has(candidate.provider_team_id)`，之后再 `.slice(0, TOP_CANDIDATES)`。
  2. 构造 `occupied` 时，若 `teamIndex` 未覆盖 `mapping.team_id`（即 `findById` 降级路径），可直接按同一 `provider` 判重（`mapping.provider === requirement.provider && mapping.team_id !== requirement.teamId`），或在 `loadTeamIndex` 中补查 `allMappings` 里的 `team_id`。

---

### 【P2-1】手动模式无变化/失败轮询时仍无条件刷新 `updated_at`

- **位置**：`src/application/match-poll-apply.ts` 第 163–174 行、第 217–225 行
- **问题描述**：
  - 虽然手动模式已按 `3/3/3/10/15/20/25/30` 分钟做了阶梯退避并记录了 `last_polled_at`，但 `persistMatchFields` 第 169 行依然无条件执行 `fields.updated_at = now`。
  - 这会导致每次无变化或失败的空轮询仍然覆写 `updated_at`，后续监控脚本或审计排查无法仅靠 `updated_at` 区分“业务/观测快照真正更新了”还是“仅仅推进了 `next_poll_at`”。
- **解决方案**：
  - 为 `persistMatchFields` 增加可选参数 `touchUpdatedAt = true`；
  - 在 `applyManualControlObservation` 中，只有 `changed === true`（观测快照发生实质变化）或终态停轮询时才传 `touchUpdatedAt = true`，其余无变化/失败退避仅写入 `next_poll_at`、`last_polled_at`、`manual_poll_unchanged_count`，不覆写 `updated_at`。

---

### 【P2-2】自动模式观测到 `DELAYED` 但开球时间尚未改期时，日志会每分钟重复刷屏且未落库 `raw_status`

- **位置**：`src/application/match-poll-apply.ts` 第 110–125 行、第 240–275 行
- **问题描述**：
  - `logDelayedKickoffObserved` 通过 `match.provider_last_observed?.raw_status === "DELAYED"` 去重；
  - 但在 `auto` 模式下，如果上游先发出了 `status_code: "DELAYED"`、但尚未公布新的开球时间（例如昨晚 BSD 在 `14:57Z` 先报 `delayed`，直到 `16:20Z` 才改 `kickoff_at`），`applyAutoKickoffSync` 因时间差 `< 5` 分钟返回 `false`，导致 `fields.provider_last_observed` **不会被写入数据库**。
  - 结果：一方面后台看不到 `raw_status: "DELAYED"`，另一方面每轮轮询都会重复打印 `match_kickoff_delayed_observed` 日志。
- **解决方案**：
  - 在 `applyMatchPollSchedule` 的 `auto` 分支中，若 `observed?.status_code === "DELAYED"` 且 `match.provider_last_observed?.raw_status !== "DELAYED"`，即使 `kickoff_at` 尚未变动，也写入：
    ```ts
    fields.provider_last_observed = buildProviderLastObserved(match, observed, now);
    fields.kickoff_confirmed = false;
    ```
  - 既能让后台立即看到“上游已报推迟”，也能让日志去重真正生效。

---

### 【P2-3】48 小时巡检漏掉 `Postponed` 比赛 & 前端“刷新候选”按钮缺防连点

- **位置**：`src/application/team-mapping-audit.ts` 第 91–125 行、`admin/app.js` 第 730–752 行
- **问题描述**：
  1. `listUpcomingScheduledMatches` 仅过滤 `MatchStatus.Scheduled`。若某场未来 48 小时内的比赛已被人工或上游标成 `Postponed`（待同日/近期恢复），巡检会漏掉这场比赛的映射缺失。
  2. 前端点击“刷新候选”按钮（`team-candidates-refresh-btn`）时未将按钮置为 `disabled` / `"刷新中…"`，用户连续点两次会导致第二次立即触发 10 分钟冷却提示。
- **解决方案**：
  1. `listUpcomingScheduledMatches` 放宽为包含 `MatchStatus.Scheduled` 与 `MatchStatus.Postponed`（只要 `kickoff_at` 落在未来窗口内且 `superseded_by == null`）。
  2. `loadTeamMappingCandidates(refresh)` 在 `refresh === true` 时禁用 `team-candidates-refresh-btn` 并显示 `"刷新中…"`，在 `finally` 中恢复。

---

### 【P3-1】`openapi.yaml` 尚未同步新增接口与字段

- **位置**：`src/api/v1/openapi.yaml`
- **问题描述**：本次提交未在 OpenAPI 规范中补充 `GET /v1/admin/teams/mapping-candidates` 路径以及 `Match` 模型新增的 `manual_poll_unchanged_count`、`last_polled_at` 字段。
- **解决方案**：补齐 `src/api/v1/openapi.yaml` 中的路径和字段定义，确保接口契约文档与实现一致。

---

## 三、二轮复审结论（Commit `41b18d3`）

- **复审时间**：2026-12-06
- **复审提交**：`41b18d3928babe399b0dae0c01b701792e2eefa8`（`fix(server): 按 code review 修复 7 项问题`）
- **逐项核验结果**：
  - P1-1（切回自动列表窗口禁用 5 秒重试，全链路透传 `disableTransientRetry`）：**已修复**
  - P1-2（补接 `provider_transient_retry` 日志 + 多 Key failover 不叠加 5 秒重试）：**已修复**
  - P1-3（先排除已占用编号再截断 Top 5 + `findById` 降级路径判重生效）：**已修复**
  - P2-1（手动模式无变化/失败退避不再覆写 `updated_at`）：**已修复**
  - P2-2（自动模式观测到 `DELAYED` 但未改期时落库 `raw_status` 与 `kickoff_confirmed=false`，日志去重生效）：**已修复**
  - P2-3（48 小时巡检纳入 `Postponed` + 前端“刷新候选”按钮防连点）：**已修复**
  - P3-1（`openapi.yaml` 补齐候选接口与 `Match` 新字段）：**已修复**
- **实测验证**：`npx tsc --noEmit` 零报错；12 个测试文件共 **235 个用例**（含新增回归测试与前端测试）全部通过。
- **结论**：**通过（LGTM），可合入主分支。**
