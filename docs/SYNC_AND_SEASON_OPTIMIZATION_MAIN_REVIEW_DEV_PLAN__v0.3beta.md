# 一起猜球吧 · `main` 仓库 v0.3beta Code Review 与修复开发文档

- **审查对象**：本地 `main` 分支 `HEAD`（`e952079`，领先 `origin/main` `ae345c3` 共 2 个未 push 提交，134 个文件变更）
- **对照基线**：`docs/SYNC_AND_SEASON_OPTIMIZATION_DEV_PLAN__v0.3beta.md`（及 `docs/SYNC_AND_SEASON_OPTIMIZATION_IMPL_STATUS.md`）
- **审查重点**：功能性问题、逻辑性缺陷与 Bug（不含纯代码风格/防御性加固项）
- **审查日期**：2026-12-02

---

## 一、静态检查与测试基线

在当前 `main` 工作区实测结果：

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 类型检查 | `npm run typecheck` | **通过（0 错误）** |
| 全量自动化测试 | `npx vitest run` | **3807 通过 / 0 失败 / 47 跳过**（295 个测试文件通过，12 个跳过） |

> 说明：
> 1. 此前 `docs/SYNC_AND_SEASON_OPTIMIZATION_REVIEW_FIX_DEV_PLAN__v0.3beta.md` 中的大部分问题（如 `CR-V03-01` 复查接线、`CR-V03-02` 延期/取消清理 `next_poll_at`、`CR-V03-03` 分钟轮询写入阶段/分钟、`CR-V03-06` BSD 阶段过滤、`CR-V03-11` 意大利杯 QID 与 `champion_wikidata_qid`、`CR-V03-12` `sp` 月底熔断、`CR-V03-13` `5d` 中超配置等）已在提交 `1ff96be` 中落地修复。
> 2. 按 `docs/SYNC_AND_SEASON_OPTIMIZATION_IMPL_STATUS.md` 约定，以下两项为用户明确指定本轮跳过，不计入缺陷：
>    - 意甲榜首同分附加赛特判（条件 C，`season_phase_state = "playoff_pending"`）；
>    - 依赖 BSD 积分榜的收官判定（条件 A，`played === round_max`）。

---

## 二、问题总览

本次对当前 `main` 分支全量代码核验，共发现 **11 项** 仍存在的功能性 / 逻辑性 Bug 与未闭环缺口（**P0 阻断级 3 项**、**P1 高优先级 5 项**、**P2 中优先级 / 待补齐项 3 项**）：

| 编号 | 级别 | 模块 | 问题摘要 |
| :--- | :--- | :--- | :--- |
| **CR-MAIN-01** | **P0** | 赛季维护与自动封冠 | 人工标记收官但未设人工冠军的赛季，Wikidata 查询结果被误判丢弃，形成永久重复查询死循环 |
| **CR-MAIN-02** | **P0** | 淘汰赛阶段推导 | `deriveMatchStage` 误将 `1/4-finals`、`1/2-finals`、`1/16-finals`、`eighth-finals` 等判为 `final`，导致杯赛/欧冠提前收官并误封冠 |
| **CR-MAIN-03** | **P0** | 5 分钟二次确认冻结 | `applyMatchPollSchedule` 在 `freeze` 未实际冻结或管理员已人工定果时仍无条件写 `recheck_status="pending"`，导致状态毒化或误报复查 |
| **CR-MAIN-04** | **P1** | 到期轮询观察器 | `due-match-observer` 硬编码仅把 `bsd` 识别为兜底源，欧冠/杯赛/中超降级到 `sp`/`5d` 时 `fallback_source` 误为 `false`，跳过 5 分钟确认直接冻结 |
| **CR-MAIN-05** | **P1** | Wikidata 队名归一 | `resolveChampionSelection` 在本地球队缺 `name_zh` 时收录了英文 `name`，导致 Wikidata 简体中文名被降级覆盖为英文 |
| **CR-MAIN-06** | **P1** | 后台赛季管理 | 管理员清空冠军（`champion_team_name: null`）漏重置 `champion_poll_started_at` 与 `champion_poll_attempts`，导致重新轮询首次失败即刻超时转 `needs_review` |
| **CR-MAIN-07** | **P1** | `sp` 90 分钟比分保护 | `applyAdoptableResult` 中 `sp` 的 `AET/PEN` 早退位于已冻结判断之前，会在已结算比赛上反复打开永不关闭的 `ProviderResultPending` 异常 |
| **CR-MAIN-08** | **P1** | BSD 细分阶段推导 | `deriveBsdLivePhase` 未识别 `status: "extratime" \| "penalties"`，当 `period` 为空时丢失加时/点球进行中阶段 |
| **CR-MAIN-09** | **P2** | 小程序加时/点球展示 | `formatScoreLine` 强依赖 `regular_*` 非空，加时赛与点球大战进行中（`regular_*` 为 `null`）无法展示实时加时/点球比分 |
| **CR-MAIN-10** | **P2** | 小程序杯赛轮次展示 | `/v1/matches` 未透出 `round_name` / `stage`，小程序直接展示 slug 化英文 `round_id`（如 `足总杯 · semi-finals`） |
| **CR-MAIN-11** | **P2** | 开发计划未闭环项 | `fd` 15 天纯留档采集任务缺失、`sp` 杯赛/欧冠 refs 待补齐、BSD `/incidents/` 补时采集未接入 |

---

## 三、P0 阻断级问题与修复方案

### CR-MAIN-01：人工标记收官的赛季（未填人工冠军）在自动封冠时触发死循环且永远无法落库冠军

- **代码位置**：`src/application/league-season-maintenance.ts:118-141`
- **问题分析**：
  为防止 `await this.championFetcher(...)` 期间管理员并发写入覆盖，第 129–133 行在网络返回后重读 `current`，并判断：
  ```ts
  const current = (await seasons.findByKey(league.league_id, seasonId)) ?? next;
  if (current.champion_source === "manual" || current.manual_override !== null) {
    this.log?.({ event: "champion_poll_discarded_manual", league_id: league.league_id, season_id: seasonId });
    Object.assign(next, current);
  }
  ```
  当管理员此前仅执行了「手动标记收官」（`manual_override !== null`）但**未填写人工冠军**（`champion_source: null`、`champion_status: "none"`）时：
  1. `planChampionPoll(next, serverNow)` 见 `completion_status === "completed"` 且未封冠，返回 `{ action: "query" }`；
  2. 发出 Wikidata SPARQL HTTP 请求；
  3. 请求返回后重读 `current`，因 `current.manual_override !== null` 恒成立，结果被直接丢弃，`champion_status` 仍为 `"none"`、`champion_next_poll_at` 仍为 `null`；
  4. 后续每次维护任务都会重复发请求并丢弃，形成永久死循环，且永远无法自动确认冠军或转入 `polling` / `needs_review`。
- **修复方案**：
  1. 区分「原本就已存在的 `manual_override`」与「`championFetcher` 异步等待期间发生的并发人工修改」：
     ```ts
     const manualModifiedConcurrently =
       current.champion_source === "manual" ||
       (previous.manual_override === null && current.manual_override !== null) ||
       (current.updated_at instanceof Date &&
         previous.updated_at instanceof Date &&
         current.updated_at.getTime() !== previous.updated_at.getTime());
     if (manualModifiedConcurrently) {
       this.log?.({ event: "champion_poll_discarded_manual", league_id: league.league_id, season_id: seasonId });
       Object.assign(next, current);
     } else {
       const pollState = { ...current, completion_status: next.completion_status } as LeagueSeason;
       if (planChampionPoll(pollState, serverNow).action === "query") {
         Object.assign(next, applyChampionPollResult(pollState, fetched, serverNow));
       }
     }
     ```
  2. **验收单测**：构造「已手动标记收官（`manual_override !== null`）且 `champion_team_name: null`」的赛季，验证维护任务调用 Wikidata 后能正常落库 `champion_status: "confirmed"` 或进入 `polling`；同时回归验证并发等待期间管理员新增人工收官/人工冠军仍不会被覆盖。

---

### CR-MAIN-02：`deriveMatchStage` 误将 `1/4-finals`、`1/2-finals`、`1/16-finals`、`eighth-finals` 等判为决赛 `final`

- **代码位置**：`src/domain/match-stage.ts:15-43`、`src/domain/league-season-status.ts:38-48`
- **问题分析**：
  `deriveMatchStage` 当前逻辑：
  ```ts
  if (normalized.includes("semi")) return MatchStage.SemiFinal;
  if (normalized.includes("quarter")) return MatchStage.QuarterFinal;
  if (normalized.includes("round of 16") || normalized.includes("last 16") || normalized.includes("1/8")) return MatchStage.RoundOf16;
  if (normalized.includes("group")) return MatchStage.Group;
  if (normalized.includes("final")) return MatchStage.Final;
  ```
  实务中 BSD / UEFA / 各类杯赛常见轮次名包含：
  - `1/2-finals` / `1/2 Final`（半决赛）
  - `1/4-finals` / `1/4 Final`（四分之一决赛）
  - `Eighth-finals`（八分之一决赛）
  - `1/16-finals`、`1/32-finals`、`1/64-finals`、`Round of 32 Finals`、`Play-off Finals`、`Preliminary Final`、`Third Place Final`
  以上文本全部包含 `"final"` 子串且未被前置条件拦截，会被全部误判为 `MatchStage.Final`。一旦其中任意一场完赛并通过二次确认，`evaluateLeagueSeason`（`final_decides_season: true`）会立刻将该杯赛/欧冠赛季误判为 `completed` 并启动 Wikidata 封冠轮询。
- **修复方案**：
  1. 扩充前置淘汰赛分支：
     - `SemiFinal`：增加 `1/2` 匹配；
     - `QuarterFinal`：增加 `1/4` 匹配；
     - `RoundOf16`：增加 `eighth-final` / `eighth final` 匹配。
  2. 收紧 `Final` 判定：显式排除 `1/16`、`1/32`、`1/64`、`1/128`、`round of 32`、`round of 64`、`play-off`、`playoff`、`preliminary`、`qualifying`、`third`、`3rd`、`consolation`，仅在匹配纯决赛语义（如 `/^(?:grand\s+|cup\s+)?finals?(?:\s*-\s*leg\s*[12])?$/` 或独立词 `final` 且不含上述前缀修饰）时返回 `MatchStage.Final`。
  3. **验收单测**：补充针对 `1/4-finals`、`1/2-finals`、`eighth-finals`、`1/16-finals`、`1/32-finals`、`Play-off Final`、`Third Place Final`、`Final`、`Cup Final` 的单元测试，确保仅真正决赛返回 `"final"`。

---

### CR-MAIN-03：`applyMatchPollSchedule` 在 `freeze` 未真正冻结或管理员已人工定果时仍无条件写 `recheck_status="pending"`

- **代码位置**：
  - `src/application/match-poll-apply.ts:51-67`
  - `src/runtime/scheduled-jobs.ts:1146-1170`
  - `src/application/due-match-poll-run.ts:212-256`
- **问题分析**：
  1. `scheduled-jobs.ts:1149` 在找不到 `mapping` 时直接 `return match`；`ProviderResultSyncService.applyFinishedFixture` 遇到状态冲突（`ProviderStateConflict`）或管理员已定果（`AdminProviderResultConflict`）时也正常返回 `conflict` 而不抛错。
  2. 但 `applyMatchPollSchedule` 在 `const latest = await freeze(...)` 之后**未检查 `latest` 是否真的被数据源冻结**，直接无条件写入 `recheck_at = now + 60m`、`next_poll_at = now + 60m`、`recheck_status = "pending"`。
  3. `pollDueMatches` 随后也无条件执行 `resolvePendingResultAnomaly` 和 `secondConfirm` 交叉校验。
  4. 后果：
     - **毒化状态**：若 `freeze` 因缺 mapping 或状态冲突未写入 `result_version = 1`，比赛会变成 `result_version === 0 && recheck_status === "pending"`。此后 `provider-fixture-sync.ts:662` 因 `recheck_status != null` 将其当作已冻结跳过，而 `isOneHourRecheckDue` 又因 `match_status !== "finished"` 跳过，且 `ProviderResultPending` 异常被误关闭。
     - **管理员终果误报**：若管理员已提前人工定果（`result_source === "admin"`），1 小时后复查会用数据源比分与管理员比分对比，凭空生成一条 `one_hour_recheck_changed` 复查单。
- **修复方案**：
  1. 在 `applyMatchPollSchedule` 中校验 `freeze` 返回的 `latest`：
     - 若 `latest.result_source === ResultSource.Admin`：仅写 `next_poll_at: null` 停止自动轮询，不写 `recheck_at`/`recheck_status`，返回 `{ ...change, finish_confirmation: undefined }`（或新增 `frozen: false` 标记）。
     - 若 `latest.match_status !== MatchStatus.Finished || latest.result_version <= 0`：不写 `recheck_at`/`recheck_status`，保留重试或交由异常告警，不标记为冻结成功。
     - 仅当 `latest.match_status === MatchStatus.Finished && latest.result_version > 0 && latest.result_source === ResultSource.Provider` 时，才写入 `recheck_at`、`next_poll_at = recheckAt`、`recheck_status = "pending"`。
  2. `pollDueMatches` 仅在实际冻结成功时才调用 `resolvePendingResultAnomaly` 和 `secondConfirm` 交叉校验。
  3. **验收单测**：分别模拟 `freeze` 返回未冻结（`result_version === 0`）与管理员已定果（`result_source === "admin"`），验证不会写入 `recheck_status="pending"`、不会误关 `ProviderResultPending`、也不会触发多余的二次交叉校验。

---

## 四、P1 高优先级问题与修复方案

### CR-MAIN-04：`due-match-observer` 硬编码仅把 `bsd` 识别为兜底源，导致欧冠/杯赛/中超降级到 `sp`/`5d` 时跳过 5 分钟等待直接冻结

- **代码位置**：`src/application/due-match-observer.ts:67-72, 100-106`、`src/runtime/scheduled-jobs.ts:1138-1145`
- **问题分析**：
  第 70 行判定 `fallback_source` 的写法为：
  ```ts
  fixture.provider === "bsd" && !authoritativeResultSourceIsBsd(league)
  ```
  当主源本身就是 `bsd`（欧冠、六项国内杯赛、中超）且 `registry.getFixtures()` 内部发生自动降级（例如降级到 `sportapi` 或中超降级到 `5dollar`）时，上述表达式恒为 `false`。
  若此前 `bsd` 已建好首次完赛快照，5 分钟后 `bsd` 失败并自动降级返回 `sp`/`5d`，`scheduleFinishConfirmation` 看到 `provider !== current.provider` 且 `fallback_source === false`，会误认为「主源恢复」，直接返回 `ready_to_freeze`，违背兜底源首次观察必须等待 5 分钟确认的规则。
- **修复方案**：
  1. 在 `DueMatchObserverDeps["client"]` 增加 `getPrimaryResultSource?: (leagueId: string) => ProviderSourceId | null`（并在 `scheduled-jobs.ts` 传入）。
  2. `isFallbackSource` 改为由主赛果源推导：
     ```ts
     const primarySourceId = deps.client.getPrimaryResultSource?.(league.league_id) ?? null;
     const primaryProvider = primarySourceId !== null
       ? providerForSourceId(primarySourceId)
       : authoritativeResultSourceIsBsd(league) ? "bsd" : "5dollar";
     const isFallback = fixture.provider != null && fixture.provider !== primaryProvider;
     ```
  3. **验收单测**：欧冠/中超主源 `bsd` 失败后 `getFixtures` 返回 `sportapi` / `5dollar` 报文，断言 `observation.fallback_source === true`；在已有 `bsd` 快照且满 5 分钟时触发重新建立 5 分钟等待而非立即冻结。

---

### CR-MAIN-05：Wikidata 队名归一在本地球队缺少 `name_zh` 时会用本地英文名覆盖 Wikidata 的简体中文队名

- **代码位置**：`src/provider/wikidata-champion-client.ts:145-161`（`resolveChampionSelection`）
- **问题分析**：
  第 150–160 行构造本地匹配表时：
  ```ts
  const zh = typeof team.name_zh === "string" ? normalizeTeamName(team.name_zh) : null;
  const en = typeof team.name === "string" ? normalizeTeamName(team.name) : null;
  const resolved = zh ?? en;
  if (resolved === null) continue;
  ```
  若本地 `teams` 表中某支球队尚未配置 `name_zh`（如 `{ name: "Arsenal FC", name_zh: null }`），`resolved` 会退化成 `"Arsenal"` 并写入 `localByNormalizedKey.set("arsenal", "Arsenal")`。
  当 Wikidata 同时返回中文 `"阿森纳足球俱乐部"` 和英文 `"Arsenal F.C."` 时，中文未命中映射表、英文命中映射表，最终返回 `"Arsenal"`，把原本可用的 Wikidata 简体中文名降级成了英文（且违背开发文档 F46「`name_zh` 为空时不收录」的设计）。
- **修复方案**：
  1. 仅当 `zh !== null` 时才将 `zh` 和 `en` 写入 `localByNormalizedKey`（值统一为 `zh`）：
     ```ts
     const zh = typeof team.name_zh === "string" ? normalizeTeamName(team.name_zh) : null;
     if (zh === null) continue;
     const en = typeof team.name === "string" ? normalizeTeamName(team.name) : null;
     if (!localByNormalizedKey.has(zh.toLowerCase())) {
       localByNormalizedKey.set(zh.toLowerCase(), zh);
     }
     if (en !== null && !localByNormalizedKey.has(en.toLowerCase())) {
       localByNormalizedKey.set(en.toLowerCase(), zh);
     }
     ```
  2. **验收单测**：本地球队 `{ name: "Arsenal FC", name_zh: null }` + Wikidata 候选 `[{ label: "阿森纳足球俱乐部", lang: "zh-hans" }, { label: "Arsenal F.C.", lang: "en" }]`，断言返回 `"阿森纳"` 而非 `"Arsenal"`。

---

### CR-MAIN-06：管理员清空冠军（`champion_team_name: null`）时漏重置 `champion_poll_started_at` 与 `champion_poll_attempts`

- **代码位置**：`src/application/admin-league-seasons.ts:284-290`
- **问题分析**：
  管理员提交 `champion_team_name: null` 时：
  ```ts
  next.champion_team_name = null;
  next.champion_source = null;
  next.champion_status = "none";
  next.champion_wikidata_qid = null;
  next.champion_next_poll_at = null;
  ```
  未同步重置 `champion_poll_started_at = null` 与 `champion_poll_attempts = 0`。如果该赛季之前已轮询超过 72 小时并进入 `needs_review`，管理员清空冠军希望重新触发自动查询时，只要首次查询暂时失败或无数据，`applyChampionPollResult` 见 `now - champion_poll_started_at >= 72h` 会立刻再次打回 `needs_review`，无法开启新的 72 小时重试窗口。
- **修复方案**：
  1. 在清空分支补写：
     ```ts
     next.champion_poll_started_at = null;
     next.champion_poll_attempts = 0;
     ```
  2. **验收单测**：对已超时（`champion_poll_started_at = now - 80h`, `champion_status = "needs_review"`）的赛季执行 `champion_team_name: null`，断言 `champion_poll_started_at === null`、`champion_poll_attempts === 0`，随后一次失败的 Wikidata 轮询进入 `polling` 而非直接 `needs_review`。

---

### CR-MAIN-07：已冻结杯赛/欧冠比赛收到 `sp` 的 `AET`/`PEN` 同步报文时会反复打开永不关闭的 `ProviderResultPending` 异常

- **代码位置**：`src/application/provider-fixture-sync.ts:617-636, 662-670`
- **问题分析**：
  `Provider.SportApi` 的 `AET/PEN` 90 分钟比分保护位于第 617 行，早于第 662 行的已冻结早退（`if (match.result_version > 0 || match.recheck_status != null)`）。
  当杯赛/欧冠比赛已由主源 `bsd` 正确冻结常规比分并结算（`result_version >= 1`）后，若 `sp` 在后续同步/对账中返回该场的 `AET`/`PEN` 状态，第 621 行仍会打开一条 `ProviderResultPending` 异常。由于比赛早已冻结，不会再走冻结完成后的自动关闭逻辑，该异常会永久滞留在后台异常列表。
- **修复方案**：
  1. 在 `sp` 的 `AET/PEN` 分支中，若 `match.result_version > 0 || match.recheck_status != null || match.result_source === ResultSource.Admin`，说明常规比分已锁定，直接返回 `unchanged`（不再打开 `ProviderResultPending`）；仅在尚未锁定常规比分时记录 `ProviderResultPending`。
  2. **验收单测**：已冻结（`result_version = 1`, `regular = 1:1`）的杯赛比赛收到 `sp` `AET 2:1` 报文，断言返回 `unchanged`、常规比分不变且不打开 `ProviderResultPending`。

---

### CR-MAIN-08：BSD 进行中加时赛/点球大战若 `period` 为空仅传 `status: "extratime" | "penalties"`，阶段推导返回 `null`

- **代码位置**：`src/provider/bsd-live-phase.ts:60-103`
- **问题分析**：
  `bsd-adapter.ts:18-19` 支持将 BSD 的 `status: "extratime"` 映为 `"ET"`、`status: "penalties"` 映为 `"P"`。但 `deriveBsdLivePhase` 仅根据 `period` 和 `has_penalty_shootout` 推导进行中阶段，未检查 `status === "extratime"` 与 `status === "penalties"`。当 BSD 下发 `{ status: "extratime", period: null, current_minute: 95 }` 或 `{ status: "penalties", period: null, penalty_shootout: null }` 时，`deriveBsdLivePhase` 返回 `{ live_phase: null, display_minute: null, stoppage_time: null }`，丢失细分阶段。
- **修复方案**：
  1. 在 `deriveBsdLivePhase` 第 60 行补充 `status === "penalties"`：
     ```ts
     if (status === "penalties" || input.has_penalty_shootout || period === "PEN" || period === "PENALTIES") {
       return result(LivePhase.Penalties, minute);
     }
     ```
  2. 在第 86 行补充 `status === "extratime"`：
     ```ts
     if (status === "extratime" || period === "ET" || period === "AET" || period === "EXTRATIME") { ... }
     ```
  3. **验收单测**：覆盖 `{ status: "extratime", period: null, current_minute: 98 }` → `et_first_half / 98` 与 `{ status: "penalties", period: null, has_penalty_shootout: false }` → `penalties`。

---

## 五、P2 中优先级问题与开发计划未闭环项

### CR-MAIN-09：小程序 `formatScoreLine` 在加时/点球「进行中」阶段因 `regular_*` 为空恒返回 `null`

- **代码位置**：`miniprogram/utils/match-presentation.js:107-133`
- **问题分析**：
  后端为满足 `assertResultLedger` 账本不变量，比赛在 `live` 阶段（`result_version === 0`）不写 `regular_home_score / regular_away_score`，但会在加时与点球进行中实时写入 `extra_*` 与 `penalty_*`（见 `match-poll-apply.ts:129-140` 与 `provider-status-sync.ts:802-813`）。
  然而 `formatScoreLine` 第 111 行直接 `if (!isFiniteNumber(regularHome) || !isFiniteNumber(regularAway)) return null;`，导致整个加时与点球进行中阶段前端都看不到辅助比分行。
- **修复方案**：
  1. 当 `regular_*` 非空时保持现有三段格式 `90分钟 R1 : R2 · 加时 (R1+E1) : (R2+E2) · 点球 P1 : P2`。
  2. 当 `regular_*` 为空但 `hasExtra || hasPenalty` 为真时，按已有字段组装展示（如 `加时 +E1 : +E2`、`点球 P1 : P2`），确保直播点球大战阶段用户能实时看到点球比分。
  3. **验收单测**：`match-presentation.test.mjs` 新增 `regular_* = null` 且 `penalty_* = 3:2` 的用例，断言返回 `"点球 3 : 2"`。

---

### CR-MAIN-10：小程序杯赛淘汰赛轮次直接展示 slug 化英文 `round_id`（如 `semi-finals`）

- **代码位置**：
  - `src/application/match-query.ts:47-84, 373-400`
  - `src/api/v1/openapi.yaml`
  - `miniprogram/utils/match-presentation.js:13-32`
  - `miniprogram/pages/matches/matches.js:516`、`miniprogram/pages/match-detail/match-detail.js:408`
- **问题分析**：
  `fixture-mapper.ts:83-93` 对杯赛非数字轮次生成小写 kebab-case slug 存入 `round_id`（如 `"semi-finals"`、`"quarter-finals"`、`"final"`），而 `MatchQueryService` 返回的 `MatchListItem` 未透出 `round_name` 与 `stage`，小程序 `formatRound` 又仅处理了纯数字与欧冠数字轮次，导致杯赛卡片显示 `足总杯 · semi-finals`。
- **修复方案**：
  1. `MatchListItem` 增加 `round_name: string | null`、`stage: MatchStage | null`（同步更新 `openapi.yaml`）。
  2. `formatRound(roundId, leagueId, stage, roundName)` 优先依据 `stage` 映射中文阶段名（`group -> 小组赛`、`round_of_16 -> 1/8 决赛`、`quarter_final -> 1/4 决赛`、`semi_final -> 半决赛`、`final -> 决赛`），无 `stage` 时再按数字轮次或 `round_name` 兜底。

---

### CR-MAIN-11：开发文档已规划但当前 `main` 尚未落地的已知功能项（待排期补齐）

以下 3 项已在开发文档或前置评审中登记，当前 `main` 仍未实现，push / 上线前需明确排期或补齐：

1. **`fd` 15 天纯留档定时采集任务（原 F38）**：
   - `src/provider/sources.ts:89-96` 已将 `fd` 全角色设为 `archive_only`，`maintenance-cleanup.ts:204-218` 已实现 15 天自动清理，但缺少独立的周期采集任务将 `fd` 原始 JSON 写入 `provider_snapshots`。
   - **方案**：在 `scheduled-jobs.ts` 的周期任务中新增 `football_data_archive` 任务，仅拉取 `fd` 当日/近期赛程并原样写入 `provider_snapshots`（`event_type: "archive"`），绝不进入 `provider-fixture-sync` 业务链。
2. **`sp` 杯赛与欧冠兜底 refs（原 F37）**：
   - `src/provider/sources.ts:152-153` 中 `sp.default_leagues` 仍仅配置了中超，六项国内杯赛与欧冠暂无 `sp` 兜底。
   - **方案**：确认 `sp` 平台欧冠及六项国内杯赛真实 `league_id` 后，在 `src/domain/config.ts` 的 `provider_refs.sp` 与 `src/provider/sources.ts` 的 `DEFINITIONS.sp.default_leagues` 中补齐 `live: "fallback", result: "fallback"`。
3. **BSD `/events/{id}/incidents/` 补时采集**：
   - 开发文档第四节第 2 条提及「必要时仅对进行中/加时场次调用 `/events/{id}/incidents/` 获取精确 `injuryTime` 补时」，当前 `src/provider/bsd-adapter.ts:117-121` 仅从 `/events/` 响应读取 `injury_time / injuryTime`。
   - **方案**：线上灰度观测 BSD `/events/` 真实报文是否携带 `injury_time`；若不携带，则在 `BsdAdapter` 中仅对 `status === "live"` 且 `current_minute` 处于 `45 / 90 / 105 / 120` 附近的场次按需补充请求 `/events/{id}/incidents/`（并计入配额）。

---

## 六、建议修复顺序与上线前验收

1. **第一批（P0，建议 push 前必修）**：`CR-MAIN-01` → `CR-MAIN-02` → `CR-MAIN-03`
2. **第二批（P1，建议 push 前必修）**：`CR-MAIN-04` → `CR-MAIN-05` → `CR-MAIN-06` → `CR-MAIN-07` → `CR-MAIN-08`
3. **第三批（P2，可随 UI / 灰度跟进）**：`CR-MAIN-09` → `CR-MAIN-10` → `CR-MAIN-11`

每批修复完成后统一执行：
```bash
npm run typecheck
npx vitest run
```
并在 VPS 上线前执行 `npm run build` 与 `npm run deploy:preflight`。

---

## 七、修复与审核验收记录（2026-12-02）

> 执行方式：由 3 个无文件重叠的 Gemini 4 Hydrogen（`pro`）子 Agent 并行修复 `CR-MAIN-01`～`CR-MAIN-10`，主 Agent 逐文件审查 diff 并独立执行全量类型检查与单测回归。

| 编号 | 状态 | 改动文件 | 审核结论 |
| :--- | :--- | :--- | :--- |
| **CR-MAIN-01** | **已修通过** | `src/application/league-season-maintenance.ts` + 单测 | 通过：新增 `sameManualOverride` + `updated_at` 并发变更检测，已手动收官但未设人工冠军的赛季可正常完成 Wikidata 封冠或进入 `polling`，并发人工写入仍优先保留 |
| **CR-MAIN-02** | **已修通过** | `src/domain/match-stage.ts` + 单测 | 通过：`1/2`、`1/4`、`eighth-final` 归入对应阶段，使用非数字边界避免误伤 `2021/22 Final`，并排除 `1/16`、`1/32`、`play-off`、`third-place` 等非决赛轮次 |
| **CR-MAIN-03** | **已修通过** | `src/application/match-poll-apply.ts`、`match-poll-scheduler.ts`、`due-match-poll-run.ts`、`src/runtime/scheduled-jobs.ts` + 单测 | 通过：仅在数据源真正冻结（`finished && result_version > 0 && result_source === "provider"`）时写 `recheck_status="pending"` 并执行异常关闭与二次交叉校验；管理员已定果则清空 `next_poll_at` 停止轮询 |
| **CR-MAIN-04** | **已修通过** | `src/application/due-match-observer.ts`、`src/runtime/scheduled-jobs.ts` + 单测 | 通过：动态按 `getPrimaryResultSource`（缺省回退赛事默认主源）判定 `fallback_source`，欧冠/杯赛/中超降级到 `sp`/`5d` 时不再跳过 5 分钟等待 |
| **CR-MAIN-05** | **已修通过** | `src/provider/wikidata-champion-client.ts` + 单测 | 通过：本地球队缺 `name_zh` 时跳过收录，不再将 Wikidata 简体中文队名降级覆盖为英文 |
| **CR-MAIN-06** | **已修通过** | `src/application/admin-league-seasons.ts` + 单测 | 通过：管理员清空冠军同步重置 `champion_poll_started_at = null` 与 `champion_poll_attempts = 0` |
| **CR-MAIN-07** | **已修通过** | `src/application/provider-fixture-sync.ts` + 单测 | 通过：已冻结或人工定果比赛收到 `sp` `AET/PEN` 报文直接返回 `unchanged`，不再反复打开 `ProviderResultPending` |
| **CR-MAIN-08** | **已修通过** | `src/provider/bsd-live-phase.ts` + 单测 | 通过：`status === "extratime" \| "penalties"` 在 `period` 为空时可正确推导加时与点球阶段 |
| **CR-MAIN-09** | **已修通过** | `miniprogram/utils/match-presentation.js` + 单测 | 通过：`regular_*` 为空（直播进行中）时按已有的加时净增/点球比分组装辅助行；已冻结时维持三段总分格式 |
| **CR-MAIN-10** | **已修通过** | `src/application/match-query.ts`、`src/api/v1/openapi.yaml`、`miniprogram/utils/match-presentation.js`、`miniprogram/pages/matches/matches.js`、`match-detail.js` + 单测 | 通过：API 与 OpenAPI 同步透出 `round_name`/`stage`，小程序优先按 `stage` 与英文淘汰赛规则映射中文轮次 |
| **CR-MAIN-11** | **延后 / 待确认** | — | `sp` 杯赛/欧冠真实 refs 待外部确认；`fd` 15 天留档采集任务与 BSD `/incidents/` 补时采集按灰度计划另行排期 |

### 独立全量回归结果

- **改动统计**：30 个文件变更（`+1359 / -74` 行），未执行 `git commit` / `git push`。
- **TypeScript 类型检查**：`npm run typecheck` — **通过（0 错误）**。
- **全量自动化测试**：`npx vitest run` — **3857 通过 / 0 失败 / 47 跳过**（295 个测试文件通过，较修复前新增 **+50** 条回归用例）。

