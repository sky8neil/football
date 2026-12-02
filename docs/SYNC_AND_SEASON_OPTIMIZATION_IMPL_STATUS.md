# 数据源调度、杯赛接入与赛季收官 —— 实现状态（v0.3beta 开发文档对照）

> 本文档按**当前代码实际状态**重写，不是对原开发计划的补充。原计划见
> `docs/SYNC_AND_SEASON_OPTIMIZATION_DEV_PLAN__v0.3beta.md`。
> 最后更新：2026-12-02 07:05（轮次 4 评审修复完成）。工作区：隔离 worktree，未构建、未部署、未提交。

## 一、总体状态

| 指标 | 值 |
|---|---|
| 全量测试 | **3729 通过 / 3 失败 / 52 跳过**（共 3784） |
| 失败项 | 全部为 `scripts/*` 需要 `dist/` 构建产物（`vps-db` 整文件、`cloudbase-provision` 2 项、`deploy-preflight` 1 项），隔离工作区不 build 的预期结果 |
| 类型检查 | `npx tsc -p tsconfig.json --noEmit` 无输出 |
| 生产影响 | 无。未 build、未连生产库、未部署、未提交 |
| 定时器 | `ops/vps/football-jobs.timer` = `OnCalendar=*-*-* *:*:00`（每分钟），周期任务仍是 `*:01/15:00` |
| 备份 | `backup/slice-09…slice-54`（51 个目录）；日志 `logs/*-grok47.log`、`logs/full-final.log` |

## 二、已落地

### Phase 1-1 数据源配额与路由（`src/provider/sources.ts`、`registry.ts`）

- `ProviderRole` 新增 `"archive_only"`；`5d` 调整为 `per_minute: 15`、`hourly_prod: 280`；五大联赛 `schedule: disabled`、`kickoff/live/result: primary`；`bsd` 承担赛程主源；`fd` 全角色 `archive_only`（15 天纯留档）。
- 路由只认 `primary/secondary/fallback`，`archive_only` 天然不参与。

### Phase 1-2 5d 合并窗口（`src/provider/fivedollar-adapter.ts`）

- `fetchMergedWindowFixtures`：24 小时窗口上限、分页、请求计数、分钟数映射；定向测试 12 项。

### Phase 1-3 分钟级调度

- `ops/vps/football-jobs.timer` 改为每分钟；`live_match` 仍按自身 3 分钟节流。
- tick 改为只跑到期比赛：`runDueMatchPoll`（`sync:due_match_poll` lease 90s）→ `pollDueMatches`。
- `next_poll_at` 的写入与历史回填已补齐（此前全仓库无人写该字段，轮询会空转）。

### Phase 2-1 杯赛与联赛编号

- BSD 国内杯赛 ID：足总杯 **39**、联赛杯 **40**、国王杯 **41**、意大利杯 **42**、德国杯 **43**、法国杯 **44**。
- 杯赛进入同步集（13 个联赛），展示层 `LEVEL_ELIGIBLE_LEAGUES` 仍只返回 7 个。
- `LeagueId`、schema 枚举、子杯赛查询（20 项）全部对齐。

### Phase 2-2 `sp` 兜底与熔断

- **月底熔断**：`transport.ts` 采集 `x-ratelimit-month-remaining` / `x-ratelimit-month-reset`；`registry.ts` 对 `sp` 的 429 回落改为**次月 1 日 00:00:00Z**（优先用响应头），并在**成功响应**中发现月额 0 时也立即冷却该 key 至次月，数据仍正常返回。冷却写入 `provider_key_state.cooldown_until`，`KeyPool.candidates()` 不再返回该 key，路由自动落到 BSD。
- **90 分钟比分保护**：`sp` 的 `AET` / `PEN` 在结果采纳入口（`provider-fixture-sync.applyAdoptableResult`）直接早退，**不写 observation ledger、不覆盖已冻结常规比分**，只落一条非阻塞 `DIAG_PROVIDER_RESULT_PENDING`，等 BSD 恢复或人工核实。
- **联赛加时保护**：五大联赛/中超出现 `AET`/`PEN` 视为数据异常，落**阻塞** `UNEXPECTED_PROVIDER_STATUS` 且不自动结算（保留 44-G 验收口径）；杯赛与欧冠不受影响。

### Phase 2-3 小程序展示（`miniprogram/**`）

- `formatLiveLabel`：按 `live_phase` 生成「上半场 38'」「中场休息」「加时上 98'」「点球大战」等文案，补时非数字时退回 `45'`/`90'`/`105'`/`120'`。
- `formatScoreLine`：加时/点球辅助行 `90分钟 2:2 · 加时 2:2 · 点球 3:2`（加时按净增换算回展示口径）。
- 列表与详情页优先用 `competition_name`；进行中状态用阶段文案覆盖；详情页比分块下多一行 `scoreLine`。

### Phase 3-1 赛季收官

- `Match` 新增 `round_name`（provider 原始轮次名）与 `stage`（`group / round_of_16 / quarter_final / semi_final / final`，由 `src/domain/match-stage.ts` 的 `deriveMatchStage` 推导）。
- `evaluateLeagueSeason` 新增 `final_decides_season`：杯赛/欧冠**决赛已终态**（`finished` 且常规比分非空）即 `completed`，`reason = "final_finished"`，不再要求赛程装满；决赛被改判回非终态时仍能 `reopened`。
- 联赛仍走原口径：赛程 `locked` + 无非终态场次 + 无重复对（条件 B）。
- 冠军轮询：Wikidata SPARQL 客户端 + `planChampionPoll` / `applyChampionPollResult`，查询失败落 `polling` 并在 10 分钟后重试，72 小时转 `needs_review`；人工冠军（`champion_source = manual`）不会被自动封冠覆盖。
- 杯赛 Wikidata 定位改用 **P3450 + 母体 QID**，实测 QID：足总杯 Q11151、联赛杯 Q11152、国王杯 Q483794、意大利杯 Q169918、德国杯 Q150880、法国杯 Q212412；联赛母体 Q9448 / Q324867 / Q15804 / Q82595 / Q13394 / Q18756 / 中超 Q209318。
- 赛季过滤规则：label「含起始年且不含上一年」。

### 赛果复查体系

- 冻结流程：两次快照比分一致 → `ready_to_freeze` → 写 `regular_*`、`recheck_at = now + 1h`、`next_poll_at = recheck_at`、`recheck_status = "pending"`。
- **1 小时复查**：`pollDueMatches` 每分钟发现到期场次，`isOneHourRecheckDue` 命中后走 `applyOneHourRecheck`：
  - 主源比分一致 → `passed`，不写复查记录；
  - 主源比分变化 → `changed`，写 `kind = "one_hour_recheck_changed"`；
  - 主源不可用 → `primary_unavailable`，不改比赛、不写记录。
  - 副源（`secondary`，缺失时 `fallback`）经 `secondary-score-observer.ts` 直连查询，**只留档**进 `raw_payloads.secondary`，不参与是否变化的判断；查询失败不影响复查。
- **5 分钟双源交叉校验**：冻结那一刻比较副源比分，不一致写 `kind = "second_confirm_mismatch"`；副源不可用或抛错不落库、不中断轮询。
- **后台接口**：`GET /v1/admin/result-reviews?status=&kind=`、`POST /v1/admin/result-reviews/:review_id/resolve`（写审计日志）。
- **后台页面**：`admin/` 新增「赛果复查与双源差异」Tab（状态/类型筛选、冻结与复查比分、填原因关闭），「赛季收官与冠军」表新增「阶段状态」「冠军状态」两列；复查行提供「去修正赛果」（跳转结算 Tab 并带入 match_id）与「确认无误并关闭」，已关闭行操作列显示 `—`。

### 其他

- `result_reviews` 集合、索引、日期编解码；内存仓储与 CloudBase 仓储（`cloudbase-app-repository.ts`）双实现。
- fd 快照 15 天清理（`maintenance-cleanup.ts`）。
- 加时/点球字段：`extra_home_score` / `extra_away_score` / `penalty_home_score` / `penalty_away_score`；结算始终只用 90 分钟 `regular_*`。

## 三、本次不开发（用户 2026-12-01 指定跳过）

| 项 | 文档位置 | 处理 |
|---|---|---|
| 意甲榜首同分附加赛特判（`season_phase_state = "playoff_pending"`，条件 C） | 开发计划 Phase 3-1 条件 C；PRD 第五节条件 C | **本次不开发**。`playoff_pending` 枚举值保留在类型与 schema 中，但代码不会自动写入；需要积分榜数据源后再启用 |
| 依赖 BSD 积分榜的收官判定（条件 A，`played === round_max`） | 开发计划 Phase 3-1 条件 A | **本次不开发**。项目内没有积分榜模块，BSD `/leagues/{id}/standings/` 也没有真实响应样本，字段无法校准。当前收官以本地赛程完整度 + 终态场次为准（条件 B 口径） |

## 四、已知偏差与待校准

1. **`sp` 的 `AET/PEN` 语义**：按「`home_score/away_score` 是 120 分钟总分」处理，直接拒绝写入常规比分。若实测发现 `sp` 的 `home_score` 其实是 90 分钟比分，需要放开这条保护（代码集中在 `applyAdoptableResult` 的 `Provider.SportApi` 早退分支）。
2. **`sp` 错误响应样本**：429 与 `x-ratelimit-month-*` 头按标准语义实现，mock 覆盖了逻辑，但没有真实报文可对照字段名。
3. **BSD 积分榜**：未接入（见第三节）。
4. **`round_name` 只在建档时写入**：已存在的历史比赛该字段为空，`stage` 需要重新建档或补数据脚本才能回填；`isFinalMatch` 在 `stage` 为空时会退回 `round_name` 推导，但两者都空时无法判定决赛。
5. **`provider_key_state` 的熔断是「按 key」粒度**：`sp` 只有一把 key，等价于按源熔断；若将来配多把 key，需要改成源级 `disabled_until`。
6. **轮次 4 评审遗留（2026-12-02）**：`sp` 杯赛/欧冠的真实赛事 refs 待用户提供后才能补兜底（F37）；fd 原始留档周期任务本轮未实现（F38）；小程序列表加时/点球辅助比分属 Phase 2-3 UI（F40）。其余 11 项已在 `backup/fix-41..45` 五批修复并核验，详见开发计划第七节「轮次 4 修复与核验记录」。

## 五、验证命令

```bash
cd <worktree>
npx tsc -p tsconfig.json --noEmit          # 无输出
npx vitest run                             # 3633 通过 / 3 失败（dist 相关）/ 52 跳过
npx vitest run src/application/one-hour-recheck-run.test.ts
npx vitest run src/application/secondary-score-observer.test.ts
npx vitest run src/application/due-match-poll-run.test.ts
npx vitest run src/domain/league-season-status.test.ts
npx vitest run src/provider/registry.test.ts
npx vitest run admin/admin-frontend.test.mjs
```

## 六、切片索引（本轮续做部分）

| 切片 | 内容 | 结果 |
|---|---|---|
| 41 | tick 每分钟 + timer 同步 | 通过 |
| 42 | 小程序杯赛混排与加时/点球文案 | 146 项通过 |
| 43 | 写入 `next_poll_at` 并回填，修轮询空转 | 通过 |
| 44 | 后台赛季接口补自动封冠字段 | 通过 |
| 45 | 后台「赛果复查」Tab + 赛季表两列 | 12 项通过 |
| 46 | 1 小时复查接进每分钟 tick | 33 项通过 |
| 47 | `sp` 月底熔断 | 75 项通过 |
| 48 | `sp` AET/PEN 90 分钟保护 | 53 项通过 |
| 49 | `Match` 补 `round_name` / `stage` | 71 项通过 |
| 50 | 杯赛/欧冠决赛完赛即收官 | 52 项通过 |
| 52 | 1 小时复查副源留档（抽 `secondary-score-observer`） | 42 项通过 |
| 53 | 5 分钟双源不一致写复查记录 | 23 项通过 |
| 54 | 修 G48 联赛加时保护 + timer 断言 | 59 项通过（1 项 dist 失败） |
| 55 | 复查 Tab 补「去修正赛果」按钮（已关闭行显示 —） | 14 项通过 |
| 51 | 意甲同分附加赛特判 | **本次不开发**（用户指定跳过） |
