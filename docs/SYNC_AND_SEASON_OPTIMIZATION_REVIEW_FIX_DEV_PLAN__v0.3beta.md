# 一起猜球吧 · v0.3beta Worktree Code Review 与修复开发文档

- **审查对象**：`/home/neilxu/football-sync-season-v03-xil5HM/worktree`（基线 `ae345c3`，88 个已修改文件 + 34 个新增文件）
- **对照基线**：`docs/SYNC_AND_SEASON_OPTIMIZATION_PRD__v0.3beta.md`、`docs/SYNC_AND_SEASON_OPTIMIZATION_DEV_PLAN__v0.3beta.md`
- **审查范围**：功能性、逻辑性问题及 Bug（忽略安全性与防御性加固问题）
- **审查日期**：2026-12-02

---

## 一、测试与静态检查结果

在 worktree 内直接执行类型检查与全量测试（不修改 worktree 文件、不生成 `dist/`）：

| 检查项 | 命令 | 结果 | 说明 |
| :--- | :--- | :--- | :--- |
| TypeScript 类型检查 | `npm run typecheck` | **通过（0 错误）** | 无编译/类型报错 |
| 全量自动化测试 | `npm test`（`vitest run`） | **3730 通过 / 3 失败 / 52 跳过**（共 3785） | 失败的 3 项（`scripts/vps-db.test.mjs`、`scripts/cloudbase-provision.test.mjs` ×2、`scripts/deploy-preflight.test.mjs` ×1）均为未执行 `npm run build` 缺少 `dist/` 产物所致，非业务代码报错 |

> 注：按 `docs/SYNC_AND_SEASON_OPTIMIZATION_IMPL_STATUS.md` 记录，以下两项为用户本轮明确跳过、不计入本次缺陷清单：
> 1. 意甲榜首同分附加赛特判（`season_phase_state = "playoff_pending"`，条件 C）；
> 2. 依赖 BSD 积分榜的收官判定（条件 A，`played === round_max`）。

---

## 二、问题总览

共发现 **16 项** 功能性 / 逻辑性问题与 Bug（**P0 阻断级 6 项**、**P1 高优先级 7 项**、**P2 中优先级 3 项**）：

| 编号 | 级别 | 模块 | 问题摘要 |
| :--- | :--- | :--- | :--- |
| **CR-V03-01** | **P0** | 1 小时复查接线 | `runScheduledJobs` 漏传 `getPrimaryResultSource`，1 小时复查在生产永远不发请求且每分钟死循环 |
| **CR-V03-02** | **P0** | 到期轮询查询与状态同步 | 延期/取消/腰斩及 `superseded_by` 比赛不清理 `next_poll_at`，导致每分钟无限轮询死循环 |
| **CR-V03-03** | **P0** | 分钟级轮询落库 | `pollDueMatches` / `applyMatchPollSchedule` 不更新比赛状态、细分阶段、分钟数和加时/点球实时比分 |
| **CR-V03-04** | **P0** | `5d` 实时拉取 | `LiveMatch` 仍调用 `GET /fixtures?status=live`，未切到 24 小时合并窗口 |
| **CR-V03-05** | **P0** | 赛果采纳与异常 | `applyAdoptableResult` 对已冻结比赛持续打开永不关闭的 `PROVIDER_RESULT_PENDING` 异常 |
| **CR-V03-06** | **P0** | BSD 杯赛/欧冠过滤 | `BsdAdapter.stageAllowed` 白名单过窄，静默丢弃国内杯赛早期轮次与欧冠联赛阶段/附加赛 |
| **CR-V03-07** | **P1** | 跨源观察器匹配 | `due-match-observer` / `secondary-score-observer` / `one-hour-recheck-run` 仅查已有 mapping，新赛程会误判 `not_found` |
| **CR-V03-08** | **P1** | 兜底源路由 | `createDueMatchFallbackObserver` 硬编码兜底源为 `bsd`，杯赛/欧冠/中超主源 `bsd` 失败时会重复查 `bsd` |
| **CR-V03-09** | **P1** | 5 分钟二次确认与结算顺序 | `result_provider_used` 从未写入、`primary.raw` 丢失、兜底路径 `bsd` 与 `bsd` 自比、结算排在冻结之前延迟 1 tick |
| **CR-V03-10** | **P1** | BSD 加时/点球状态推导 | BSD `finished+AET/PEN` 被映成 `FT` 覆盖 `live_phase`；`status=aet` 优先级错；漏处理 `period=ET` 及加时中场/补时；`sp` 保护正则漏 `pen_ft` |
| **CR-V03-11** | **P1** | Wikidata 封冠与收官 | 队名归一未匹配本地英文名；SPARQL 缺语言过滤和 `DISTINCT` 叠加 `LIMIT 20` 截断中文标签；未写 `champion_wikidata_qid` 与 `season_phase_state`；意大利杯 QID 与 PRD 不一致；后台取消手动收官漏传 `final_decides_season`；决赛收官强依赖 `recheck_status` 阻断人工终果 |
| **CR-V03-12** | **P1** | `sp` 月底熔断 | 429 响应同时带 `retry-after` / `x-ratelimit-reset` 与 `x-ratelimit-month-reset` 时，月底熔断被短冷却覆盖 |
| **CR-V03-13** | **P1** | `5d` 联赛配置 | `sources.ts` 中 `5d.default_leagues` 漏配中超（`627772670`） |
| **CR-V03-14** | **P2** | 小程序卡片与详情页 | 首页卡片未展示加时/点球完场文案与辅助比分行；详情页 `live_phase` 会错误覆盖延期/取消/腰斩状态文案 |
| **CR-V03-15** | **P2** | Web 管理后台 | 人工冠军显示“已自动确认 · 人工”矛盾文案；复查表缺少对阵、时间、数据源、状态及原始报文查看 |
| **CR-V03-16** | **P2** | API 契约 | `src/api/v1/openapi.yaml` 未同步 v0.3beta 新增接口与返回字段 |

---

## 三、P0 阻断级问题详述与修复方案

### CR-V03-01：1 小时复查在生产接线中漏传 `getPrimaryResultSource`，导致复查永久失效且每分钟死循环

- **代码位置**：
  - `src/runtime/scheduled-jobs.ts`（第 1178–1193 行）
  - `src/application/one-hour-recheck-run.ts`（第 193–199 行）
- **问题分析**：
  `runScheduledJobs` 组装 `createOneHourRecheckObserver` 时，传入的 `client` 仅包含 `getFixtures`、`getFixturesFromSource`、`getResultComparisonSources`，**漏传了 `getPrimaryResultSource`**。
  而在 `one-hour-recheck-run.ts:193` 中：
  ```ts
  const sourceId = deps.client.getPrimaryResultSource?.(match.league_id) ?? null;
  if (sourceId === null || deps.client.getFixturesFromSource === undefined) {
    ...
    return Promise.resolve([]);
  }
  ```
  生产环境中 `sourceId` 永远为 `null`，导致 1 小时复查永远返回 `primary_unavailable`，既不标记 `recheck_status = "passed" | "changed"`，也不清空 `next_poll_at`，所有完赛场次在结算 1 小时后会每分钟被 `pollDueMatches` 无限重复扫描。
- **修复方案**：
  1. 在 `src/runtime/scheduled-jobs.ts` 的 `createOneHourRecheckObserver` 接线中补传：
     ```ts
     getPrimaryResultSource: (leagueId) =>
       (providerClient ?? (providerClient = runtime.providerRegistry.asClient())).getPrimaryResultSource?.(leagueId) ?? null,
     ```
  2. 将 `OneHourRecheckObserverDeps["client"]["getPrimaryResultSource"]` 改为必填，避免编译期漏传。
  3. 补充针对 `runScheduledJobs` 端到端触发 1 小时复查的集成测试（验证能真实调用主源并将 `recheck_status` 推进为 `passed`/`changed` 且清空 `next_poll_at`）。

---

### CR-V03-02：延期 / 取消 / 腰斩及被取代（`superseded_by`）的比赛未清理 `next_poll_at`，导致每分钟无限轮询死循环

- **代码位置**：
  - `src/infrastructure/cloudbase-app-repository.ts`（第 175–180 行）
  - `src/infrastructure/repositories.ts`（`isDueByNextPollAt` 同名逻辑）
  - `src/application/provider-status-sync.ts`（第 654–662、947–951、1045–1049 行）
  - `src/application/provider-schedule-sync.ts`（第 295–301 行）
  - `src/application/match-poll-scheduler.ts`（第 72 行）
- **问题分析**：
  1. `isDueByNextPollAt` 未排除 `match.superseded_by != null` 的旧场次；`ProviderScheduleSyncService.discover` 合并改期比赛时只给旧场次写了 `superseded_by`，未把旧场次的 `next_poll_at` 置 `null`。
  2. `applyPostponedFixture`、`applyCancelledFixture`、`applyAbandonedFixture` 更新状态时均未将 `next_poll_at` 置 `null`。
  3. `computeNextPollAt` 对 `postponed / cancelled / abandoned` 返回 `{}`（`kind === "defer"`），`applyMatchPollSchedule` 见无变更字段直接返回而不写库。
  结果：一旦某场已建档比赛发生延期、取消、腰斩或改期取代，其原 `next_poll_at` 永远停留在过去，每分钟都会被 `pollDueMatches` 捞出并请求外部数据源。
- **修复方案**：
  1. 在 `isDueByNextPollAt` 入口直接过滤：`if (match.superseded_by != null) return false;`。
  2. 在 `ProviderScheduleSyncService.discover` 标记旧场次 `superseded_by` 时同步写入 `next_poll_at: null`。
  3. 在 `applyPostponedFixture`、`applyCancelledFixture`、`applyAbandonedFixture` 落库时同步写入 `next_poll_at: null`（延期比赛重新定档转回 `scheduled` 时，`applyScheduledFixture` 会重新计算 `next_poll_at`）。
  4. 在 `computeNextPollAt` 中，若 `kind === "defer"` 且 `match.next_poll_at != null`，返回 `{ next_poll_at: null }`，作为兜底收敛。

---

### CR-V03-03：分钟级轮询（`pollDueMatches` / `applyMatchPollSchedule`）只更新调度时间，不写比赛状态、细分阶段、分钟数和实时比分

- **代码位置**：
  - `src/application/due-match-observer.ts`（第 61–75、215–228 行）
  - `src/application/match-poll-scheduler.ts`（第 38–51 行）
  - `src/application/match-poll-apply.ts`（第 33–76 行）
  - `src/application/provider-status-sync.ts`（第 817–829 行）
- **问题分析**：
  1. `MatchPollObservation` 与 `due-match-observer.ts` 未携带 `display_minute`、`stoppage_time`。
  2. `applyMatchPollSchedule` 只把 `next_poll_at`、`halftime_first_seen_at`、`finish_first_seen_at`、`finish_first_snapshot` 写库，完全不更新 `match_status`（如开球时 `scheduled -> live`）、`live_phase`、`display_minute`、`stoppage_time`，也不写入进行中的加时/点球比分。
  3. 即便退回旧的 3 分钟 `LiveMatch` 任务，`ProviderStatusSyncService.applyLiveFixture`（第 817–829 行）也只写了 `live_phase / display_minute / stoppage_time`，同样没有写入进行中的 `extra_home_score / extra_away_score / penalty_home_score / penalty_away_score`。
  结果：分钟级调度对用户端不生效；且杯赛/欧冠在加时赛和点球大战进行中无法实时展示加时与点球比分（违背 PRD 第四节第 3 条）。
- **修复方案**：
  1. 在 `MatchPollObservation` 补充 `display_minute?: number | null`、`stoppage_time?: number | null` 并在 `due-match-observer.ts` 中透传。
  2. 在 `applyMatchPollSchedule` 中：
     - 当观察到 `match_status === "live"` 且当前比赛为 `scheduled` 或 `live` 时，推进 `match_status: "live"`（并按状态机规则补写 `prediction_closed_at` / `period_anchor_at`），同步写入 `live_phase`、`display_minute`、`stoppage_time`。
     - 当观察到 `extra_home_score / extra_away_score / penalty_home_score / penalty_away_score` 非空时（仅限加时/点球阶段），同步写入对应展示字段（严禁在未完赛冻结前写入 `regular_*` 作为终果或修改 `result_version`）。
  3. 在 `ProviderStatusSyncService.applyLiveFixture` 中同样补充 `extra_* / penalty_*` 实时写入。

---

### CR-V03-04：`5d` 在 `LiveMatch` 仍调用 `GET /fixtures?status=live`，未切至 24 小时合并窗口

- **代码位置**：
  - `src/provider/registry.ts`（第 517–541 行）
  - `src/provider/fivedollar-adapter.ts`（第 170–177 行）
- **问题分析**：
  `FiveDollarAdapter.fetchMergedWindowFixtures` 目前只在 `registry.ts:543` 的 `PostFinishVerify` 分支被调用；而 `LiveMatch` 分支（`registry.ts:517-526`）仍然调用 `liveAdapter.fetchLiveFixtures(callOptions)`，底层仍请求 `GET /fixtures?status=live`。
  PRD 第二节与开发文档 Phase 1-2 明确要求：**禁用会丢失刚完赛场次的 `status=live`**，改为 24 小时窗口 `/fixtures?start_time=...&end_time=...` 合并拉取。
- **修复方案**：
  1. 将 `registry.ts` 中 `5d` 的 `LiveMatch` 分支改为复用 `fetchMergedWindowFixtures`（以 `[now - 6h, now + 18h]` 或当日 24h 窗口拉取并按 tick 缓存，单次拉取覆盖全部五大联赛进行中与刚完赛场次）。
  2. 废弃或停止在生产路由中调用 `fetchLiveFixtures`（`status=live`）。

---

### CR-V03-05：`applyAdoptableResult` 对已冻结比赛持续打开永不关闭的 `PROVIDER_RESULT_PENDING` 异常

- **代码位置**：
  - `src/application/provider-fixture-sync.ts`（第 668–677 行、第 712–732 行）
- **问题分析**：
  v0.3beta 将赛果冻结迁移至 `pollDueMatches` 后，`applyAdoptableResult` 在发现 `match.result_version > 0 || match.recheck_status != null`（即已经完成冻结结算的正常完赛比赛）时，执行了：
  ```ts
  await this.persistResultAdoptionAnomaly(
    match.match_id,
    AnomalyType.ProviderResultPending,
    false,
    { reason: "result_already_frozen", ... },
    serverNow,
  );
  ```
  这会在每次 `PostFinishVerify` / `LiveMatch` 扫到已完赛场次时，**持续打开一条 `open: true` 的 `PROVIDER_RESULT_PENDING` 异常**，且非管理员路径已没有任何地方调用 `resolveResultAdoptionAnomaly`。
- **修复方案**：
  1. 当 `match.result_version > 0 || match.recheck_status != null` 时，不再打开 `ProviderResultPending` 异常；若此前存在遗留的 `ProviderResultPending`，应调用 `resolveResultAdoptionAnomaly` 将其关闭，然后返回 `{ kind: "unchanged", match_id: match.match_id, result_version: match.result_version, settlement_status: match.settlement_status }`。
  2. 在 `pollDueMatches` 触发 `freeze` 成功后，也主动关闭该场可能存在的 `ProviderResultPending` 异常。

---

### CR-V03-06：`BsdAdapter.stageAllowed` 白名单过窄，会静默丢弃国内杯赛早期轮次与欧冠联赛阶段/附加赛

- **代码位置**：
  - `src/provider/bsd-adapter.ts`（第 39–59、217–220 行）
- **问题分析**：
  `KNOCKOUT_STAGES` 仅列举了 6 个固定值：`"regular-season"`, `"group"`, `"round-of-16"`, `"quarter-final"`, `"semi-final"`, `"final"`。
  当 `is_cup === true` 或 `league_id === "champions_league"` 时，BSD 实际返回的杯赛/欧冠 `stage`（例如 `"1st-round"`, `"2nd-round"`, `"3rd-round"`, `"4th-round"`, `"5th-round"`, `"round-of-32"`, `"round-of-64"`, `"round-of-128"`, `"preliminary-round"`, `"qualifying"`, `"league-phase"`, `"knockout-phase-play-offs"`, `"play-offs"`，甚至 `stage` 为 `null`/空字符串）都会被 `stageAllowed` 判定为 `false` 并被静默跳过。
- **修复方案**：
  1. 对杯赛（`supported?.is_cup === true`）与欧冠（`champions_league`），`stageAllowed` 不应采用窄白名单，而应改为**默认放行非空或空 `stage`，仅按黑名单排除明确的无关阶段**（如友谊赛/预选赛若不需要时再排除，或全量放行正赛阶段）。
  2. 对常规联赛（五大联赛、中超）保留 `stage === "regular-season"` 约束。

---

## 四、P1 高优先级问题详述与修复方案

### CR-V03-07：跨源观察器强依赖已有 `match_provider_mappings`，新赛程首次轮询/副源校验/复查会误判 `not_found`

- **代码位置**：
  - `src/application/due-match-observer.ts`（第 50–54、202–207 行）
  - `src/application/secondary-score-observer.ts`（第 61–65 行）
  - `src/application/one-hour-recheck-run.ts`（第 136–140 行）
- **问题分析**：
  五大联赛赛程主源是 `bsd`，建档时 `match_provider_mappings` 仅写入 `provider = "bsd"` 的映射，没有 `5dollar` 映射；杯赛/欧冠/中超建档时也只有 `bsd` 映射、没有 `sportapi` 映射。
  但上述三个观察器只按 `matchProviderMappings.findByMatchId(match.match_id)` 精确查找对应 provider 的外部 ID，不触发 `ensureCrossSourceMatchMapping` 或队名/开球时间回退匹配。
  导致：五大联赛新赛程在开球前 3 分钟被 `pollDueMatches` 轮询时，`5d` 虽返回了该场比赛，却因缺 `5dollar` mapping 被误判 `not_found` 并触发 `bsd` 兜底；同理，副源交叉校验与 1 小时复查若缺对应源 mapping 也会直接失效。
- **修复方案**：
  1. 抽一个公共的跨源 fixture 匹配函数：先按 `matchProviderMappings` 精确匹配；未命中时，复用 `ensureCrossSourceMatchMapping`（通过 `team_provider_mappings` + `league_id` + `kickoff_at` 容差匹配并回写 `match_provider_mappings`）。
  2. 在 `due-match-observer`、`secondary-score-observer`、`one-hour-recheck-run` 中统一使用该匹配函数。

---

### CR-V03-08：`createDueMatchFallbackObserver` 硬编码兜底源为 `bsd`，杯赛/欧冠/中超主源 `bsd` 失败时会重复查 `bsd`

- **代码位置**：
  - `src/application/due-match-observer.ts`（第 182–257 行）
- **问题分析**：
  `observeFallbackMatch` 与 `loadFallbackLeagueDayFixtures` 写死了 `"bsd"`（第 203 行 `.filter(m => m.provider === "bsd")`、第 219 行 `provider: "bsd"`、第 245 行 `getFixturesFromSource("bsd", ...)`）。
  对于欧冠、中超和六项国内杯赛，**主源本身就是 `bsd`**，当 `bsd` 故障触发兜底时，系统会再查一次 `bsd`，完全不会降级到 `sp`（杯赛/欧冠/中超）或 `5d`（中超）。
- **修复方案**：
  1. 在 `createDueMatchFallbackObserver` 注入 `getResultComparisonSources(leagueId)`，根据赛事配置动态选择非主源的第一个可用 `fallback`/`secondary` 源（五大联赛选 `bsd`，杯赛/欧冠选 `sp`，中超按优先级选 `5d`/`sp`）。
  2. 同步将 `mapping` 过滤与返回的 `provider` 改为实际选中的 `sourceId` 对应的 `Provider` 枚举值。

---

### CR-V03-09：5 分钟二次确认双源交叉校验存在 4 处逻辑缺陷

- **代码位置**：
  - `src/application/due-match-poll-run.ts`（第 196–232 行）
  - `src/application/provider-result-sync.ts`（第 225–236 行）
  - `src/application/secondary-score-observer.ts`（第 85–90 行）
  - `src/runtime/scheduled-jobs.ts`（第 1118–1128 行）
- **问题分析**：
  1. **`result_provider_used` 从未落库且读取了冻结前旧对象**：`ProviderResultSyncService.providerResultFields` 只写了 `result_provider`，没有写 `result_provider_used`；同时 `due-match-poll-run.ts:217` 读的是冻结前的旧 `match` 对象，若由 `fallbackObservation` 完成冻结，`primary.provider` 会错误落成 `"unknown"` 或失败的主源名。
  2. **`raw_payloads.primary` 恒为 `undefined`**：`due-match-poll-run.ts:216-221` 构造 `primary` 时未传入原始 fixture 报文 `raw`，导致后台无法查看主源原始响应。
  3. **兜底冻结路径出现 `bsd` 与 `bsd` 自比**：五大联赛若走 `bsd` 兜底完成 5 分钟冻结，`secondConfirm.observeSecondary` 仍调用 `selectComparisonSource` 选中 `role === "secondary"` 的 `bsd`，导致 `bsd` 和自己比对，而非按 PRD 与主源 `5d` 比对。
  4. **结算定时器顺序偏前**：`scheduled-jobs.ts:1119` 中 `runSettlementTimer` 位于 `pollDueMatches`（1128 行）之前，导致刚在 `pollDueMatches` 中冻结的比赛本轮不会立即结算，固定多延迟 1 分钟。
- **修复方案**：
  1. 在 `ProviderResultSyncService.providerResultFields` 中同步写入 `result_provider_used`。
  2. `MatchPollObservation` 补充 `raw?: unknown`；在 `due-match-poll-run.ts` 中记录实际触发 `ready_to_freeze` 的 `effectiveObservation`（主源或兜底源），将 `snapshot.provider` 与 `effectiveObservation.raw` 传入 `recordSecondConfirmMismatch`。
  3. `observeSecondary` 支持传入 `excludeProvider`（当前冻结源），当五大联赛由 `bsd` 冻结时，反向比对主源 `5d`。
  4. 将 `runSettlementTimer` 移至 `pollDueMatches` 之后执行，实现“5 分钟二次确认冻结后当轮立即结算”。

---

### CR-V03-10：BSD 加时/点球完赛状态与阶段推导存在多处错漏

- **代码位置**：
  - `src/provider/bsd-adapter.ts`（第 81–97 行）
  - `src/provider/bsd-live-phase.ts`（第 38–71 行）
  - `src/application/due-match-poll-run.ts`（第 258–280 行）
- **问题分析**：
  1. **`finished + AET/PEN` 被映成 `FT`**：`bsd-adapter.ts:82-87` 仅在 `status === "live"` 时参考 `period`；当 BSD 返回 `status: "finished"` 且 `period: "AET"` 或 `penalty_shootout` 非空时，`fixture.status.short` 仍被映成 `"FT"`。随后 `provider-result-sync.ts:241` 按 `rawStatus === "FT"` 把 `live_phase` 覆盖回 `"ft"`，同时绕过了 `provider-fixture-sync.ts:637` 的联赛加时保护。
  2. **`status === "aet"` 优先级高于 `has_penalty_shootout`**：`bsd-live-phase.ts:45` 先返回 `LivePhase.Aet`，导致 `status: "aet"` 且存在 `penalty_shootout` 时无法识别为 `pen_ft`。
  3. **漏处理进行中加时的 `period === "ET"` / `"EXTRATIME"` 及加时补时/中场**：`bsd-live-phase.ts:63` 只判断 `period === "AET"`，而 BSD 进行中加时的 `period` 常为 `"ET"` 或 `"EXTRATIME"`（`bsd-adapter.ts:84` 自己都判断了 `extratime`），结果返回 `live_phase: null`；此外 `et_first_half_stoppage` 和 `et_halftime` 均未实现。
  4. **`sp` 保护正则漏 `pen_ft`**：`due-match-poll-run.ts:264` 使用 `/^(AET|PENS|PEN)$/i`，不匹配 `MatchLivePhase.PenFt`（`"pen_ft"`）。
- **修复方案**：
  1. 在 `bsd-adapter.ts:mapEvent` 中：当 `event.status === "finished"` 时，若 `hasPenaltyShootout || livePeriod === "pen" || livePeriod === "penalties"` 则 `status = "PEN"`；若 `livePeriod === "aet" || livePeriod === "extratime" || hasExtraTimeScore` 则 `status = "AET"`。
  2. 在 `bsd-live-phase.ts` 中：
     - `status === "finished" || status === "aet"` 合并处理，优先判断 `has_penalty_shootout || period === "PEN"` -> `pen_ft`，再判断 `aet`。
     - 将 `period === "AET"` 扩展为 `period === "ET" || period === "AET" || period === "EXTRATIME"`，并补充 `105+` 补时（若有 `injuryTime` 或 `period === "ET_HT"`）与 `et_halftime` 推导。
  3. 将 `guardSportApiObservation` 正则改为 `/^(AET|PENS|PEN|PEN_FT)$/i`。

---

### CR-V03-11：Wikidata 自动封冠与赛季收官存在 5 处逻辑缺陷

- **代码位置**：
  - `src/provider/wikidata-champion-client.ts`（第 19、128–146、159–177 行）
  - `src/application/league-season-maintenance.ts`（第 83–87、115–120 行）
  - `src/application/admin-league-seasons.ts`（第 295–331 行）
  - `src/domain/league-season-status.ts`（第 41–47 行）
  - `src/runtime/application-runtime.ts`（第 156–161 行）
- **问题分析**：
  1. **`resolveChampionTeamName` 未使用本地英文名 `team.name`**：函数虽然接收了 `LocalTeamName { name_zh?, name? }`，但只拿 `team.name_zh` 建表比对。当 Wikidata 返回英文名（如 `Arsenal F.C.`）或中文译名与本地简称略有差异时，无法匹配到本地 `name_zh`（如 `阿森纳`），会直接返回英文队名。
  2. **SPARQL 查询缺少 `LANG(?seasonLabel)`、`DISTINCT` 与 `?winner`**：单个赛季在 Wikidata 有数十个语言标签，不加 `FILTER(LANG(?seasonLabel) = "en")` 与 `SELECT DISTINCT ?winner ?winnerLabel` 时，20 行上限（`LIMIT 20`）极易被同一赛季的不同语言标签占满，从而截断掉 `zh-hans`/`zh` 的 `?winnerLabel`；同时因未查询 `?winner`，`champion_wikidata_qid` 从未写入数据库。
  3. **意大利杯母体 QID 与 PRD 不一致**：代码中 `coppa_italia: "Q169918"`，PRD 第六节写明为 `Q19184`（实测 `Q19184` 为 Coppa Italia，若 QID 错误将导致意大利杯永远查不到冠军）。
  4. **`season_phase_state` 未落库 & 后台重算漏传 `final_decides_season` & 重开未清理冠军状态**：
     - `league-season-maintenance.ts:83-87` 与 `admin-league-seasons.ts:295-331` 构造 `next` 时均未赋值 `season_phase_state`。
     - `admin-league-seasons.ts:301, 320` 调用 `evaluateLeagueSeason` 漏传 `final_decides_season: league.is_cup === true || league.league_id === "champions_league"`，管理员取消杯赛/欧冠手动收官时会按常规联赛规则误判。
     - 赛季从 `completed` 重开为 `open` 时，未清理此前自动封冠写入的 `champion_status / champion_next_poll_at`（人工覆盖除外）。
  5. **杯赛/欧冠决赛收官强依赖 `recheck_status != null`**：`isConfirmedFinal` 要求 `match.recheck_status != null`。若决赛由管理员手动修正/确认赛果（`result_source === "admin"`），不会写 `recheck_status`，导致该杯赛/欧冠无法自动收官。
- **修复方案**：
  1. `resolveChampionTeamName` 同时用 `normalizeTeamName(team.name_zh)` 与 `normalizeTeamName(team.name)`（大小写不敏感）建立到 `team.name_zh` 的映射，命中任意一个即返回本地 `team.name_zh`。
  2. SPARQL 改为 `SELECT DISTINCT ?winner ?winnerLabel WHERE { ?season wdt:P3450 wd:${parentQid} . ?season rdfs:label ?seasonLabel . FILTER(LANG(?seasonLabel) = "en" && ...) ... } LIMIT 20`，解析 `winner` 的 QID（如 `Q9617`）一并写入 `champion_wikidata_qid`。
  3. 核实并修正 `coppa_italia` 的 Wikidata QID 为 `Q19184`。
  4. `league-season-maintenance.ts` 与 `admin-league-seasons.ts` 补写 `season_phase_state`，`admin-league-seasons.ts` 补传 `final_decides_season`；自动确认冠军后调用 `leagueStatus?.invalidate()`；赛季重开为 `open` 且非人工冠军时重置自动封冠状态为 `none`。
  5. `isConfirmedFinal` 放宽为：`match.recheck_status != null || match.result_source === "admin"`。

---

### CR-V03-12：`sp` 429 月底熔断在响应同时带短周期限流头时会被短冷却覆盖

- **代码位置**：
  - `src/provider/transport.ts`（第 26–32、100–103、258–270 行）
  - `src/provider/registry.ts`（第 994–1006 行）
- **问题分析**：
  `QUOTA_RESET_HEADERS` 中 `x-ratelimit-reset`、`retry-after` 排在 `x-ratelimit-month-reset` 之前。当 `sp` 因月额耗尽返回 429 且响应头同时带 `retry-after`（或 `x-ratelimit-reset`）和 `x-ratelimit-month-reset` 时，`readQuotaResetAt` 会优先命中短周期头；随后 `quotaResetAt` 见 `error.resetAt` 非空直接返回短冷却时间，导致未能熔断到次月 1 日 `00:00:00Z`。
- **修复方案**：
  1. 在 `transport.ts` 处理 429 时，若 `x-ratelimit-month-remaining === "0"` 或存在 `x-ratelimit-month-reset`，优先解析 `x-ratelimit-month-reset` 作为 `resetAt`。
  2. 在 `registry.ts:quotaResetAt` 中对 `sourceId === "sp"` 强制取 `max(error.resetAt, monthStartAfter(now))`（或当 `error.resetAt` 早于次月 1 日时仍按月重置处理）。

---

### CR-V03-13：`sources.ts` 中 `5d` 配置漏配中超（`627772670`）

- **代码位置**：
  - `src/provider/sources.ts`（第 112–118 行）
  - `src/domain/config.ts`（第 245 行）
- **问题分析**：
  `config.ts` 已为中超配置了 `provider_refs["5d"] = "627772670"`，但 `sources.ts` 中 `DEFINITIONS["5d"].default_leagues` 仅注册了五大联赛，遗漏了 `chinese_super_league`，导致中超无法将 `5d` 作为副源/辅助校验。
- **修复方案**：
  在 `DEFINITIONS["5d"].default_leagues` 中补充：
  ```ts
  league("5d", "chinese_super_league", "disabled", "disabled", "disabled", "secondary", "reconcile"),
  ```

---

## 五、P2 中优先级问题详述与修复方案

### CR-V03-14：小程序首页与详情页细分阶段及加时/点球展示缺陷

- **代码位置**：
  - `miniprogram/pages/matches/matches.js`（第 495–498 行）
  - `miniprogram/pages/matches/matches.wxml`
  - `miniprogram/pages/match-detail/match-detail.js`（第 456–458 行）
- **问题分析**：
  1. 首页 `matches.js` 仅在 `item.match_status === "live"` 时调用 `formatLiveLabel`，导致 `match_status === "finished"` 且 `live_phase` 为 `"aet"` / `"pen_ft"` 时仍显示“已结束”，未展示“加时完场” / “点球完场”。
  2. 首页卡片未接入 `formatScoreLine(item)`，无法在列表页展示加时/点球辅助比分行（如 `90分钟 2 : 2 · 加时 3 : 2 · 点球 4 : 3`）。
  3. 详情页 `match-detail.js:456-458` 无条件用 `formatLiveLabel(match)` 覆盖 `statusText`，当比赛状态为 `postponed / cancelled / abandoned` 且文档残留 `live_phase`（如 `pre_match`）时，会把“延期/取消/腰斩”错误覆盖为“未开赛”。
- **修复方案**：
  1. 首页 `matches.js` 在 `item.match_status === "live"` 或 `item.match_status === "finished" && (item.live_phase === "aet" || item.live_phase === "pen_ft")` 时应用 `formatLiveLabel(item)`，并在卡片数据中补充 `scoreLine: formatScoreLine(item)` 供 `matches.wxml` 渲染。
  2. 详情页 `match-detail.js` 同样仅在 `live` 或 `finished` 态允许 `formatLiveLabel` 覆盖 `statusText`，避免覆盖 `postponed / cancelled / abandoned`。

---

### CR-V03-15：管理后台「赛果复查」信息缺失 & 「赛季收官」人工冠军文案矛盾

- **代码位置**：
  - `admin/app.js`（第 43–46、68–73、421–475 行）
  - `src/api/v1/admin-result-reviews.ts`
- **问题分析**：
  1. `CHAMPION_STATUS_TEXT.confirmed` 固定为 `"已自动确认"`，管理员手动设置冠军（`champion_source = "manual"`）时，`formatChampionStatus` 拼出 `"已自动确认 · 人工"`，文案矛盾。
  2. 「赛果复查与双源差异」表格中：
     - 仅展示 8 位 `match_id`，未展示比赛对阵（主队 vs 客队）；
     - 冻结比分与复查比分未展示对应时间（`frozen_at` / `observed_at`）、数据源（`provider`）和复查状态（`observed_score.status`，状态回退时比分为 `null` 仅显示 `—`，管理员无法判断原因）；
     - 未提供查看 `raw_payloads` 原始报文摘要的展开/弹窗入口。
- **修复方案**：
  1. `formatChampionStatus` 对 `champion_status === "confirmed"` 按来源区分：`manual` 显示 `"已人工确认"`，`wikidata` 显示 `"已自动确认 · Wikidata"`。
  2. 后台复查接口或前端补充比赛对阵信息，并在表格/详情展开区展示冻结与复查的时间、数据源、复查状态及 `raw_payloads` JSON 摘要。

---

### CR-V03-16：`src/api/v1/openapi.yaml` 未同步新增字段与接口

- **代码位置**：
  - `src/api/v1/openapi.yaml`
- **问题分析**：
  本次改动未更新 `openapi.yaml`，导致 OpenAPI 契约与实现脱节：
  - `/v1/matches` 与 `/v1/matches/{match_id}` 缺少 `competition_name`、`is_cup`、`live_phase`、`display_minute`、`stoppage_time`、`extra_home_score`、`extra_away_score`、`penalty_home_score`、`penalty_away_score`；
  - `/v1/admin/league-seasons` 缺少 `season_phase_state`、`champion_status`、`champion_source`、`champion_next_poll_at`；
  - 缺少 `GET /v1/admin/result-reviews` 与 `POST /v1/admin/result-reviews/{review_id}/resolve` 路径与 schema 定义。
- **修复方案**：
  补齐上述路径与 schema 定义，并在 `admin-result-reviews.test.ts` / `admin-league-seasons.test.ts` / `matches` API 测试中开启 OpenAPI 响应校验。

---

## 六、建议修复顺序与验证清单

1. **第一批（先解 P0 阻断与死循环）**：`CR-V03-01` → `CR-V03-02` → `CR-V03-05` → `CR-V03-03` → `CR-V03-04` → `CR-V03-06`
2. **第二批（修复核心业务正确性）**：`CR-V03-07` → `CR-V03-08` → `CR-V03-09` → `CR-V03-10` → `CR-V03-11` → `CR-V03-12` → `CR-V03-13`
3. **第三批（补齐前端展示与契约）**：`CR-V03-14` → `CR-V03-15` → `CR-V03-16`
4. **最终验收**：
   - `npm run typecheck` 通过；
   - `npm run build && npm test` 全量通过（含原 3 项依赖 `dist/` 的脚本测试）；
   - 新增回归单测覆盖：1 小时复查端到端接线、延期/取消/取代比赛停询、分钟级轮询更新 `live_phase`/实时加时点球比分、BSD 早期杯赛轮次放行、Wikidata 英文队名归一与 SPARQL 中文标签不截断。
