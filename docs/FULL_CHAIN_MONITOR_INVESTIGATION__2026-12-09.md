# 18 小时全链路监控排查报告

- 日期：2026-12-09
- 代码基线：`/home/football`（main，`0bd8dbd`）
- 监控数据：`/home/neilxu/football-watch-18h-20261206/`
- 监控窗口：2026-12-06T08:20:54Z → 2026-12-07T02:55:15Z（24 场，6078 次轮询）
- 排查方式：**只读**。未修改线上代码与业务数据；数据库仅执行 `SELECT`。
- 结论置信度：所有结论均已结合监控原始数据、生产库记录及 `/home/football` 源码逐行核验，关键查询见文末附录。

---

## 总览

| 编号 | 优先级 | 问题 | 结论 | 是否存在线上正确性问题 |
|---|---|---|---|---|
| 1 | P0 | 杯赛 AET 比分写错 + 结算延迟 | BSD 返回 120′ 总分，生产主冻结链路当 90′ 常规比分落库；`LIVE_TOO_LONG` 150′ 误阻塞且未随冻结关闭导致 worker 空闲 30′ | 是（当前 0 名用户受影响，属潜在高危） |
| 2 | P0 | 五大联赛提前 10~13′ 切 live | 5dollar 上游提前报 live，下游两处入口无开球闸门 | 是（封盘提前约 3 分钟） |
| 3 | P0 | 每日一致性 13 处差异 | 演示/种子数据与账本不一致，非线上统计算错 | 否（告警噪音 + 榜单缺人） |
| 4 | P1 | live_phase 乱跳 / 分钟倒流 | BSD period 别名未归一 + 非 ET 源把补时当加时 + 无单调状态机 | 是（展示/体验） |
| 5 | P1 | 完赛/进球延迟、公开与内部短暂不一致 | 确认机制 + 轮询/唤醒周期 + 异常阻塞；不一致是监控批量采样时序差 | 否（延迟 + 监控假告警） |
| 6 | P2 | 未知路径 422 + 非 JSON 日志 | 路由兜底误用 validationError；网关请求/错误日志为纯文本 | 否（语义/安全/日志规范） |
| 7 | P2 | 复核 fixture_not_found + 超时/非 JSON 日志 | 复核用联赛主源（5d），该场无 5d 映射且跨源自动对齐未命中；多处 `console.warn` 展开对象 | 否（赛后复核缺失） |
| 8 | P3 | 监控脚本误报 | systemctl 读取失败被当作服务挂掉；stale 事件被当错误 | 否 |

---

## P0-1 杯赛加时赛（AET）结算卡死 + 常规时间比分被加时比分覆盖

### 1. 现象复核

数据库现状**不是永久 waiting**，而是延迟约 29 分钟后结算。监控最后一次采样早于结算落库，所以报告里看起来“卡到结束”。

| 比赛 | 开球 | 90′ | 加时后 | 入库 regular | 入库 extra | finish_detected | 结算完成 | 阻塞异常 |
|---|---|---|---|---|---|---|---|---|
| `353f6163-579c-491e-a04d-234794017291` | 17:30Z | 0:0 | 0:1 | **0:1** | null | 20:10Z | 20:39Z | `LIVE_TOO_LONG`，20:12 解除 |
| `15305f07-5b02-42f4-ad52-cbbc3f2a52ed` | 15:15Z | 2:2 | 3:2 | **3:2** | null | 17:57Z | 18:18Z | `LIVE_TOO_LONG`，18:01 解除 |

监控数据证据：

- `internal-matches.jsonl` 中 `353f6163` 最后一条（20:35:56Z）仍为 `settlement_status=waiting`，regular=0:1。
- `periodic.log` 的 `settlement_health_alert`（17:46Z、20:01Z）中 `open_blocking_anomalies=1`，正是这两场的 `LIVE_TOO_LONG`。
- 生产库 `anomalies` 显示 `353f6163` 的 `LIVE_TOO_LONG` 于 20:08Z 打开、20:12Z 解除。

### 2. 根因定位

#### A. 比分口径错误（真正的 P0）

BSD 在 `status=finished, period=AET` 时返回的是 **120 分钟总分**，`extra_time_score=null`，没有“90 分钟比分”字段。原始数据（`bsd-event-654276/654277.jsonl`）：

```json
{"status":"finished","period":"AET","current_minute":120,
 "home_score":0,"away_score":1,"extra_time_score":null}
```

代码链路：

| 位置 | 行为 |
|---|---|
| `src/provider/bsd-adapter.ts:107-117, 171-179` | `finished` + `period=ET` 设为 `"AET"`；`score.fulltime = home_score/away_score`（总分）；`score.extratime = extra_time_score`（null） |
| `src/provider/fixture-mapper.ts:385-412`（核心 `393-401`，`extraScore` 在 `460`） | `fulltime` 原样作为常规比分（按 API-Football 语义假设 `fulltime` 仅含 90′ 比分） |
| `src/application/due-match-poll-run.ts:409-431`（在 `218, 247` 调用）→ `src/application/match-poll-apply.ts:293-319` → `src/runtime/scheduled-jobs.ts:1412-1438` | **生产赛果冻结主路径**（`due-match-poll` 链路）：`guardSportApiObservation` 仅守卫 SportApi，未覆盖 BSD |
| `src/application/provider-fixture-sync.ts:730-761` | 另一处 SportApi `AET/PEN` 守卫（仅在 `ResultSource.Admin` 或 `applyAdoptableResult` 快照路径生效，非普通比赛冻结主路径），同样未覆盖 BSD |
| `src/application/provider-result-sync.ts:276-311, 471-472` | `providerResultFields` 与落库逻辑把 `fixture.fulltime` 直接写入 `MatchResult.regular_*`，**无“总分减加时”逻辑**；另 `62-74` 行的 `assertResultLedger` 严格断言：`result_version === 0` 时必须满足 `regular_home_score === null && regular_away_score === null && result_source === null` |

即：项目已知 SportApi 的 120′ 总分坑，但在两处守卫路径（尤其是 `due-match-poll` 主冻结路径）均漏了对 BSD 的拦截。

#### B. 结算延迟

- `LIVE_TOO_LONG` 阈值是开球后 **150 分钟**：`src/domain/config.ts:49`、`src/sync/anomalies.ts:53-77`。杯赛/欧冠 120′ + 中场 + 补时必然超过 150′，属于**必然误报**，且 `blocking=true` 会阻止结算。注意：`src/domain/config.ts:290` 中 `champions_league` 的 `is_cup` 为 `false`，淘汰赛判定须同时覆盖 `league?.is_cup === true || match.league_id === "champions_league"`。
- 阻塞期间导致 worker 休眠 30 分钟的精确机制：
  - 普通 5 分钟冷却期内的 `waiting` 比赛在 `src/application/settlement-timer.ts:148-165` 中会返回 `not_started`（`outcomes.length > 0`，`settlementHadWork = true`），worker 仍保持 1 分钟活跃；
  - 但 `settlement-timer.ts:163` 会**直接跳过存在 `open` 阻塞异常的比赛**，导致返回空结果（`settlementHadWork = false`），触发 `src/jobs/worker.ts:17, 293, 339-350` 休眠 **30 分钟**；
  - `due-match-poll` 冻结 `Finished` 时**不会顺带关闭 `LIVE_TOO_LONG`**，该异常是在几分钟后的 `post_finish_verify` 阶段通过 `ProviderFixtureSyncService.evaluateAfterFixture`（`provider-fixture-sync.ts:626` → `anomaly-evaluation.ts:134-156`）才解除的。于是 `353f6163` 20:10Z 冻结后被阻塞跳过、worker 进入 30 分钟休眠，20:12Z 异常虽已解除，却等到 20:39Z 下次唤醒才结算。
- 冷却时间与配置不一致：`src/application/first-settlement.ts:40` 硬编码 **5 分钟**（`FINISH_TO_SETTLEMENT_DELAY_MS`）；`src/domain/config.ts:26` 配置的 **10 分钟**（`SETTLEMENT_WAIT_MINUTES`）仅被 `src/domain/time.ts:185-190`（`settlementEarliestStart`）在单元测试中使用，未接入实际结算流程。

### 3. 影响范围

- 2 场已结算比赛 regular 比分错误：`353f6163` 应为 0:0（实为 0:1），`15305f07` 应为 2:2（实为 3:2）。
- 已查 `predictions` 与 `settlement_items`：这两场**没有用户预测、没有结算明细**，所以当前没有真实账目损失。
- 但杯赛一旦有预测，就是直接错分；且 `extra_*_score` 永久为 null，前端“加时净增”展示失真。
- 赛后复核、积分榜、等级重算都可能基于错误 regular 比分。

### 4. 修复方案

1. **mapper 层**（`src/provider/bsd-adapter.ts`）：AET/PEN 时保留 `total` 与 `extratime` 语义；`extra_time_score` 非空时 `fulltime = total - extratime`；为空时将 `fulltime` 置 `null`（**不得猜测**，保持与 `fixture-mapper.ts:393-412` 契约一致）。
2. **双路径守卫**：将 SportApi 的 AET/PEN 守卫推广到 BSD，**必须同时覆盖** `src/application/due-match-poll-run.ts:409-431`（生产冻结主路径）与 `src/application/provider-fixture-sync.ts:730-761`，禁止把 AET 总分直接落为 `regular_*`。
3. **常规比分兜底（注意账本不变量）**：
   - **严禁在 `Live` 阶段（`result_version === 0`）提前写入 `regular_home_score / regular_away_score`**，否则完赛冻结调用 `applyFinishedFixture` 时会触发 `provider-result-sync.ts:62-74` 的 `assertResultLedger` 抛出 `InternalError`；
   - 若需暂存进入 ET 前的 90′ 比分，应存独立快照字段；且由于 1 分钟轮询可能漏采 90+′ 绝平进球，应优先采用其他源交叉校验或 `extra_time_score` 反推，无法确认时开 `PROVIDER_RESULT_PENDING` 阻塞异常等人工核实。
4. **`LIVE_TOO_LONG` 阈值与自动解除**：
   - 淘汰赛/杯赛阈值调整为 180 分钟，判定条件须同时覆盖 `league?.is_cup === true || match.league_id === "champions_league"`（同步更新 `liveTooLongDecision` 及 `anomaly-evaluation.ts:134` 传参）；
   - 在 `ProviderResultSyncService.applyFinishedFixture` 冻结 `Finished` 时（或 `due-match-poll` 冻结后）**同步关闭 `LIVE_TOO_LONG`**，避免完赛后仍短暂阻塞结算。
5. **worker 唤醒**：在 `computeNextWakePlan` 中仅对 `settlement_status in (waiting, settling, failed, correcting)` **且无 `open` 阻塞异常**的场次保持 1 分钟唤醒，避免长期未人工处理的阻塞异常导致 worker 永久无法休眠。
6. **冷却统一**：先与产品确认 5 分钟还是 10 分钟规范后再对齐 `first-settlement.ts:40` 与 `config.ts:26`（若由 5 分钟改为 10 分钟，所有比赛首次结算会整体延后 5 分钟并需更新对应单测）。
7. **边界**：点球大战只影响展示，不进 regular；加时腰斩/中止走 abandon；历史数据用管理端赛果更正 + 结算更正回填（需确认管理端更正支持补写 `extra_home_score/away_score`），幂等由 `settled_result_version` 保证。

---

## P0-2 五大联赛在开球前 10~13 分钟提前切 `live`

### 1. 现象复核

15 场五大联赛全部提前 8.6~12.6 分钟进入 `live/first_half`；足总杯（BSD 主源）开球后 1~3 分钟才切。

| 比赛 | 联赛 | 开球 | 首次 live | 提前 | 预测关闭 | 预测截止 |
|---|---|---|---|---:|---|---|
| `7122459c` | serie_a | 11:30Z | 11:17:57Z | 12.0′ | 11:17:00Z | 11:20:00Z |
| `1fda6bcd` | la_liga | 13:00Z | 12:49Z | 11.0′ | — | — |
| `031ed54e` | la_liga | 20:00Z | 19:47:26Z | 12.6′ | 19:47:00Z | 19:50:00Z |
| … | 五大联赛 | — | — | 8.6~12.6′ | — | — |

结论：封盘被提前约 3 分钟（不是 10 分钟）。

### 2. 根因定位

- 五大联赛 `live` 角色主源是 **5dollar**：`src/provider/sources.ts:125-129`（`live: "primary"`，130 行为中超）；六大杯赛为 BSD（`sources.ts:111-116`）。这解释了“只有五大联赛受影响”。
- 5d 适配器把上游 `status=live/in_play` 无条件映射为 `LIVE`：`src/provider/fivedollar-adapter.ts:19-30`（`22-23` 行）；分钟取自 `status_code`（`32-37` 行，写入 `fixture.status.elapsed` 在 `83, 87` 行）。随后 `src/provider/fixture-mapper.ts:186-205`（`deriveLiveDisplay`）把 `minute <= 45`（含 `0`）推导为 `live_phase: "first_half"`。
- 下游两处自动切 `Live` 入口均无“不得早于开球”的闸门：
  - **主入口**：`src/application/provider-status-sync.ts:842-1046`（`applyLiveFixture`，由 5d `LiveMatch` 窗口任务经 `provider-fixture-sync.ts:528-536, 605-606` 调用），直接写 `match_status=live`、`prediction_closed_at=serverNow`（`927-936`）、`period_anchor_at=nextKickoffAt`（`950`）；
  - **次入口**：`src/application/match-poll-apply.ts:322-330, 367-434`（`applyLivePollFields`，受 `match-poll-scheduler.ts:10, 167-168` `PRE_MATCH_LEAD_MS = 3min` 限制，仅在开球前 3 分钟内触发），同样直接切 live；
  - `src/domain/prediction-deadline.ts:34-53`（核心 `42-44`）：目标状态为 `Live`/`Finished` 时立即返回 `serverNow`（属于真实提前开球的兜底语义）。
- `period_anchor_at` 被设为开球时间（未来），会让 `LIVE_TOO_LONG` 从计划开球起算；但它**不是**阶段乱跳的原因（见 P1-4）。

### 3. 影响范围

- `prediction_closed_at` 早于 `prediction_deadline_at` 约 3 分钟，用户最后 3 分钟无法提交/修改预测。
- 前端显示“已开赛第 1 分钟”，实际还有 13 分钟开球。
- 提前的 live 观测会进入快照，干扰后续对账。

### 4. 修复方案

1. **应用层统一硬闸门**（同时覆盖 `applyLiveFixture` 与 `applyLivePollFields` 两处入口）：
   - 当 `serverNow < match.kickoff_at - 2min` 时，**严格拦截** `scheduled → live` 状态转移（保持 `scheduled`，仅记录观测日志，不触发封盘）。注意：**不能**用“连续 2 次观测放行”绕过此时间窗，因为 5d 在开球前 10~13 分钟会持续返回 `in_play`；
   - 当 `serverNow >= match.kickoff_at - 2min` 时，允许正常切 `live`（容忍 2 分钟内真实早开球或时钟偏差）。
2. **适配器与展示层边界**：保持 `fivedollar-adapter.ts` 如实透传（不在无 `serverNow`/`kickoff_at` 上下文的适配器里强改 `NS`，避免误伤第 0 分钟真实开球）；在 `fixture-mapper.ts` 中可针对 `elapsed === 0` 优化阶段推导。
3. **保留立即封盘语义**：保留 `prediction-deadline.ts:42-44` 的立即封盘逻辑，仅在状态转移入口拦截上游假 `live`。
4. **监控埋点**：新增 `live_before_kickoff` 观测日志/指标，持续观察上游行为。
5. **边界**：改期/推迟后应先更新 `kickoff_at`（注意与 `match-poll-apply.ts:342-365` `applyAutoKickoffSync` 的执行顺序），避免误拦改期提前的比赛。

---

## P0-3 每日一致性对账报错（13 处差异）

### 1. 现象复核

差异**全部集中在 5 个账号**：4 个 `0a000000-0000-4000-8000-000000000001~0004`（演示昵称“差两场的老王 / 满勤老李 / 三季归来的老张 / 刚注册的小陈”）+ `55743ca1`。

当前异常记录（2026-12-08）可还原 12 条；2026-12-06 的 13 条被按天覆盖，仅多一条同类项。

| 范围 | 账号 | 差异字段 | 实际 vs 应得 |
|---|---|---|---|
| career | 0001 | career_level / career_best_level | 5 / 5 vs **2 / 2** |
| career | 0002、0003 | career_level / career_best_level | 4 / 4 vs **2 / 2** |
| season_stats | 0002 | points/valid/wdl/exact/last_scoring | 0/0/0/0/null vs 66/28/16/2/11-28 |
| season_stats | 0003 | 同上 | 0… vs 66/22/13/3 |
| season_stats | 0004 | 同上 | 0… vs 6/3/2 |
| season_stats | 0001 | 同上 | 15/3/2/1 vs 93/28/16/5 |
| ranking W48 | 0001 | 分数/名次等 | 0 分 rank2 vs 78 分 rank1 |
| ranking W48 | 0002/0003/0004 | 整行缺失 | 0 vs 66/66/6 |
| ranking W48 | 55743ca1 | global_rank | 1 vs **5** |

### 2. 根因定位

**不是线上统计算错，是演示/种子数据与账本不一致。**

- 4 个账号的 `users.career_level` 直接写成 4/5，但按 `settlements/settlement_items` 重放只到 2 级；`level_history` 只有 1 条且字段为空。
- `user_season_stats` 只有 0001 一条，其余缺失；而 `settlement_items` 里 4 人分别有 28/28/22/3 条。
- `rankings` 的 W48 只有 2 行（55743ca1 rank1、0001 rank2），说明榜单按“当时只有部分数据”构建后没再重建。
- 对账逻辑本身正确：`src/application/daily-consistency-snapshot.ts:130-200,460-480`（缓存值 vs 账本重放），`src/application/daily-consistency.ts:100-160` 输出差异，`src/application/daily-consistency-service.ts:59-90,265` 落异常和日志。
- 这些账号在代码中无引用（`grep 0a000000` 为空），是手工灌入生产库的演示数据。

### 3. 影响范围

- 每日告警噪音（每 24h 一次）；管理端榜单可能缺人/名次错位。
- 真实用户只有 55743ca1 因“榜单少 4 人”导致 rank 偏差；其自身数据无问题。
- 不影响结算与用户账目（对账只读）。

### 4. 修复方案

1. 首选：**把 4 个演示账号从生产库移除**，或加 `is_demo=true` 并在榜单/对账中排除。
2. 若保留：用管理端重建能力修复，顺序为
   `重建用户统计 → 重建 W48 榜单 → 重建等级/生涯`，再跑一次 daily_consistency 验证为 0。
3. `55743ca1` 只需重建 W48 榜单即可恢复 rank=5。
4. **边界**：重建前确认无 `settling/correcting` 结算；演示数据建议增加 `is_demo` 并在 `daily-consistency-snapshot` 入口过滤。

---

## P1-4 `live_phase` 阶段乱跳 & 分钟倒流

### 1. 现象复核（全部复现）

| 现象 | 实测 |
|---|---|
| 非杯赛下半场补时被标 `et_first_half` | **13 场**（正好是本次全部五大联赛场次） |
| 阶段倒退 | **12 次**，如 `first_half→halftime→first_half`、`second_half→halftime`、`et_first_half→et_second_half→et_halftime` |
| 两场足总杯 `live_phase=null` | **26 次**（353f6163 16 次、15305f07 10 次） |
| 公开 API 分钟倒流 | `15305f07` 17:18:15Z **105→92**，phase=`et_first_half` |

### 2. 根因定位

#### A. BSD period 别名未归一化（26 次 null 的直接原因）

上游真实返回 `period="2T"`、`"ET1"`、`"ET2"`，而 `src/provider/bsd-period.ts:11-46` 只认 `1H/2H/ET/ET_HT/ETHT/...`（注：`ETHT → ET_HT` 已在 33 行存在），未覆盖 `1T/2T/MT/ET1/ET2`；`bsdPeriodFromStatus`（同文件 `51-62`）仅认 `1st_half/halftime/2nd_half`，不认 `inprogress/extratime`。于是 `src/provider/bsd-live-phase.ts:81-98` 在 `status="extratime"` 且 `minute=90`（line 96）或 `status="inprogress"` 且 period 未识别（line 98）时落到 `return result(null)`。

#### B. 非 BSD 源把“补时分钟”当加时

`src/provider/fixture-mapper.ts:186-205`（`deriveLiveDisplay`）在 `short` 非 `HT/P/1H/2H/ET` 时（5dollar 直播一律映为 `LIVE`）：

```ts
if (minute <= 90) return { live_phase: "second_half", display_minute: minute };
return { live_phase: minute <= 105 ? "et_first_half" : "et_second_half", display_minute: minute };
```

5dollar 下半场补时返回 `minute=91~95` → 被判成 `et_first_half`。这是 13 场误标的唯一来源。此外 `deriveLiveDisplay` 当前仅返回 `{ live_phase, display_minute }`，未返回 `stoppage_time`（`fixture-mapper.ts:456` 仅读 `raw.stoppage_time`）。

#### C. 状态机没有单调性

- `src/application/provider-status-sync.ts:951-953`：`nextLivePhase = fixture.livePhase`，允许 `null` 覆盖已有阶段；
- `src/application/match-poll-apply.ts:391-399`：同上；
- `src/application/live-minute.ts:88`（全文共 89 行）的 `Math.max(stored, computed)` 只能防“推算值变小”，且 `PHASE_BASE_MINUTE` 仅覆盖 `first_half / second_half / et_first_half / et_second_half`，遇 `halftime / et_halftime / *_stoppage / null` 直接回落 `stored`，防不住上游直接写回小分钟；
- 没有任何“阶段只能前进”的校验，`halftime→first_half` 会被原样接受。

#### D. 分钟语义冲突

2H 补时（90+X）与 ET1（90+）共用 90~105 区间；`resolveDisplayMinute` 对 `second_half` 封顶 90，但对 `null`/补时阶段直接回落到原始分钟，于是先显示 100/105，切 ET1 后变成 92。

### 3. 影响范围

- 13 场联赛的直播阶段/分钟展示错误（影响“进行中”筛选与前端文案）。
- 足总杯加时阶段频繁空阶段，公开 API 分钟倒退。
- 不直接改结算字段，但会干扰 `LIVE_TOO_LONG` 与 `period_started_at` 推算。

### 4. 修复方案

1. **补齐别名**（`src/provider/bsd-period.ts`）：新增 `1T→1H`、`2T→2H`、`MT→HT`、`ET1→ET`、`ET2→ET`（`ETHT→ET_HT` 已在 33 行存在）；`bsdPeriodFromStatus` 仅增加 `extratime→ET`，**不要**将 `inprogress` 硬映射为固定半场（`inprogress` 不区分上下半场或加时，交由 `deriveBsdLivePhase` 结合分钟推断）。
2. **分钟区间兜底**（`src/provider/bsd-live-phase.ts`）：period 为空或 `status="inprogress"` 时按分钟推断：`<=45→1H`、`46-90→2H`、`91-105→ET1`、`>105→ET2`；`ET` 且 `minute=90` 按 `et_first_half` 处理而不是 `null`。
3. **修正 `deriveLiveDisplay`**（`src/provider/fixture-mapper.ts`）：
   - 非淘汰赛（`!is_cup && league_id !== "champions_league"`）在 `minute > 90` 时一律归 `second_half_stoppage`，返回 `display_minute = 90` 并**同步输出 `stoppage_time = minute - 90`**（同步接入 `fixture-mapper.ts:456`）；
   - 淘汰赛保留 `ET` 分支（兼容 5dollar 未来覆盖杯赛加时的情况）。
4. **单调状态机**：定义 phase 序（`pre→1H→1H_stoppage→HT→2H→2H_stoppage→ET1→ETHT→ET2→PEN→FT/AET`），只允许前进或同态；`null` 不得覆盖非空。对 `display_minute` 需允许合法跳变（如 `45+3 → halftime(null) → 46`，以及 `93′ → display=90, stoppage=3` 的口径切换），仅拦截**同阶段内**异常回退（如 `et_first_half` 内 `105→92`），并记录 anomaly 便于审计（避免上游误报大分钟后被永久锁死）。
5. **补测试**：`bsd-live-phase.test.ts` 增加 `2T/ET1/inprogress/min=90`；`fixture-mapper.test.ts` 增加 91~95 分钟及 `stoppage_time` 断言；`live-minute.test.ts` 增加 `105→92` 及口径切换场景。

---

## P1-5 完赛与进球同步延迟 + 公开/内部短暂不一致

### 1. 现象复核

BSD 首次 finished → 内部 `finish_detected_at`：

| 联赛 | 延迟 |
|---|---|
| 五大联赛 | 12s ~ 411s，多数 60~120s |
| 足总杯 | 105s / 148s / 435s |

`finish_detected → settled` 主流 300~360s；杯赛两场 465s / 1365s。
足总杯进球（BSD 比分变化 → `live_score_updated_at`）：中位 16s，p75 58s，**p90 91s**，最大 428s。

`b08bed6d` 的 1 vs 2：内部快照 13:26:00.485Z 仍为 1，公开同 tick 已为 2；13:26:30.961Z 内部也变 2，**仅差约 30 秒**。

### 2. 根因定位

- 完赛必须“两次一致确认”：`src/application/match-poll-scheduler.ts:21-24`（主源 60s、备源 5min）、`207-273`（同分同源）。
- 五大联赛 5d 主源失败时走 BSD 备源，`fallback_source=true` → **5 分钟确认**，于是出现 300~411s。
- 足总杯主源本身是 BSD（`due-match-observer.ts:220` 当主源为 BSD 时无备源，走主源 60s 确认）：105s / 148s 来自 60s 轮询周期与 60s 二次确认叠加；435s 需排查上游延迟、请求失败或 `due-match-poll-run.ts:184` 的 45s tick 预算顺延。
- 轮询与唤醒间隔：live 轮询 1 分钟（`match-poll-scheduler.ts:15,143`），`src/jobs/worker.ts:12-16` 活跃唤醒周期为对齐整分的 60s；provider 窗口任务 3 分钟（`src/sync/config.ts:60-63`）；配额/预算会导致部分轮次跳过（监控窗口内 `provider_comparison_skipped` 108 次）。
- 结算延迟的“最后一击”仍是 P0-1 的 `LIVE_TOO_LONG` 未随冻结关闭 + worker 30 分钟空闲（`settlement-timer.ts:163`、`worker.ts:293`）。
- `b08bed6d` 不一致：**监控批量采样时序差，不是 gateway 缓存**。公开 API（`src/gateway/http.ts:124-142` `writeJson` 及 `src/api/v1/matches.ts`）直读 DB、无内存缓存（注：`http.ts:216` 的 `Cache-Control: no-store` 仅位于 `tryServeAdminStatic`，作用于 `/admin/*` 静态文件，公开 API 当前未显式设置该响应头）；监控在 `processDueMatches`（`scripts/football-live-monitor.mjs:1669-1748`）中先一次性批量查全部比赛的内部库，再逐场串行请求 BSD（最高 20s）和公开 API，两次读之间 DB 更新落地。

### 3. 影响范围

- 完赛展示比上游慢 3~7 分钟；结算晚 5~29 分钟。
- 进球提示最多晚约 1.5 分钟（杯赛）。
- 假不一致会污染监控告警。

### 4. 修复方案

1. **完赛确认（保留容错语义）**：`resolveFinishConfirmMs`（`match-poll-scheduler.ts:264-273`）已对主源（含主源 BSD）给 60s；**保留备源降级时的 5 分钟确认窗口**，避免非权威备源误报 finished 导致错误冻结结算。
2. **结算唤醒与异常联动**：见 P0-1 第 4、5 条。
3. **进球加速（注意 worker 唤醒粒度）**：由于 `worker.ts:12-16` 活跃周期为对齐整分的 60s，仅在 `match-poll-scheduler.ts` 排 `next_poll_at = now + 15s` 并不能让 worker 提前醒来；若需缩短杯赛进球延迟，需同步调整活跃唤醒步长并做好 5d 小时配额（12/300 次）保护。
4. **公开 API 响应头**：可在 `src/gateway/http.ts:124-142` `writeJson` 中为动态 API 显式加上 `Cache-Control: no-store`，防止中间代理缓存。
5. **冷却统一**：见 P0-1 第 6 条。
6. **监控侧**：见 P3 第 5 条（按 `live_score_updated_at` 对齐并贴近公开 API 请求前查 DB）。

---

## P2-6 网关未知路径返 422 且打非 JSON 日志

### 1. 现象复核

`/var/log/football/gateway.log` 当前 71 行非 JSON，全部是 `/.env`、`/.git/config`、`/phpinfo.php`、`/`、`/api/status`，状态 422 `VALIDATION_ERROR`；监控窗口内累计 262 行。

### 2. 根因定位

- 路由兜底写成了参数校验错误：`src/gateway/assemble.ts:1292` `throw validationError("不支持的请求")`；`src/api/v1/validation.ts:49` 将其映射为 422。
- 网关多处日志为非 JSON 纯文本：
  - `src/gateway/assemble.ts:423-434`（`logGateway` 空格拼接纯文本）；
  - `src/gateway/assemble.ts:1296`（`console.error({...})` 对象展开为多行文本）；
  - `src/gateway/http.ts:294, 299, 315, 337, 429, 445, 553`（纯文本日志）。
- 反向代理未拦截敏感路径：`ops/vps/Caddyfile:18-19` 仅对 `/health` 返回 404，其余全部 `reverse_proxy`（`Caddyfile:32-40`；注意该文件为 `api.example.com` 模板，改动时需核对线上实际部署配置）。

### 3. 影响范围

- 扫描器把 422 当“参数错误”，会继续探测；语义也不对。
- 日志无法被 JSON 解析器/告警规则统一消费，被监控计为错误事件。

### 4. 修复方案

1. 末尾兜底改为 **`notFoundError("ROUTE")`**（注意 `src/domain/errors.ts:29-31` 会自动拼接 `_NOT_FOUND`，传 `"ROUTE"` 生成 `ROUTE_NOT_FOUND` 并由 `validation.ts:98` 映射为 404；**切勿**传 `"ROUTE_NOT_FOUND"`，否则会拼成 `ROUTE_NOT_FOUND_NOT_FOUND`）。已匹配路由保留 422。
2. `logGateway`、`assemble.ts:1296` 以及 `http.ts` 上述纯文本日志统一改单行 JSON：`console.log(JSON.stringify({event:"gateway_request", request_id, path, status, code}))`。
3. Caddy（同步核对线上实际配置）增加敏感路径拦截：

   ```
   @blocked path /.env /.env.* /.git/* /phpinfo.php /*.php
   respond @blocked 404
   ```

   如需前缀白名单，项目全部公开/管理 API 路由前缀均为 **`/v1/*`**（见 `src/gateway/assemble.ts:300-388`，外加 `/admin/*` 静态资源），**切勿误写成 `/api/*`**。
4. **边界**：`/admin/*` 静态资源保持现有 404；404 也走统一 JSON 信封，避免信息泄露。

---

## P2-7 上游超时、赛后 1 小时复核 `fixture_not_found` 及非 JSON 错误日志

### 1. 现象复核

- `0909d561-bd26-44c7-8c93-9f53bda2b250`（la_liga）`one_hour_recheck_primary_unavailable: fixture_not_found` 共 6 次；当前 `recheck_status="missed"`，`recheck_at` 推到 12-08。
- 该场映射只有 `football_data=564775`、`bsd=215660`，**没有 5dollar 映射**；而 la_liga 的 result 主源是 `5d`（`src/provider/sources.ts:126`、`src/provider/registry.ts:553`）。
- BSD 500 耗时 15124ms；`worker.log` 出现 `[provider_window_league_failed]` 多行文本。

### 2. 根因定位

- 复核按“联赛主源”取数：`src/application/one-hour-recheck-run.ts:219-236`（`getPrimaryResultSource` → `5d`），日期用开球当天 UTC（`232-236`），再调用 `findFixtureForMatch`（位于 **`src/application/provider-cross-source.ts:80-128`**）。
- `findFixtureForMatch`（`91-126` 行）**已内置无映射兜底**：会调用 `ensureCrossSourceMatchMapping`（`115-125` 行）按主客队团队映射 + kickoff 容差自动对齐并回写映射。因此 `0909d561` 报 `fixture_not_found`（`one-hour-recheck-run.ts:146`）的根因是以下三者之一（修复前需先确认）：① 5d 上游当日数据未返回该场；② 缺少 5d 球队映射（`team_mapping_missing`）；③ `one-hour-recheck-run.ts` 注入给 `findFixtureForMatch` 的 `repo` 缺少 `92-96` 行所需的查询端口。
- 复核退避与上限机制**已存在**：`src/application/result-recheck-service.ts:16-24, 174-196` 已实现 `[5min, 15min, 1h, 6h, 24h]` 退避与 `RECHECK_MAX_ATTEMPTS = 6` 转 `missed` + 异常落库（12-08 的 `recheck_at` 与 `missed` 即为此机制结果），并非“无限推迟”。
- 超时与 500 行为：`src/provider/transport.ts:25, 28, 50-52, 125, 172-175, 208` 默认 10s 超时，**仅重试 `408/502/503/504/525` 与网络/超时异常，对 HTTP 500 本来就不重试**；`src/provider/registry.ts:741-751, 983-1006` 已在单 tick/slot 内对 5xx 做了源不可用标记与 fallback，欠缺的是跨 tick 的短时间窗熔断。BSD 500 耗时 15s 更可能来自上游慢响应、排队或多 key 切换。
- 非 JSON 日志：`src/application/provider-window-loader.ts:200` 使用 `console.warn("[provider_window_league_failed]", {...})` 展开成多行文本；同类用法还存在于 `active-window-query.ts:136`、`provider-schedule-sync.ts:536`、`provider-fixture-loader.ts:203`、`provider-fixture-sync.ts:185, 439`、`provider-team-sync.ts:499`、`provider-cross-source.ts:202`。

### 3. 影响范围

- 赛后 1 小时复核无法完成，冻结比分缺少二次验证（本次最终 `missed`）。
- 多行文本日志破坏 JSON 解析，监控把正常/降级告警计成错误事件。
- 多个联赛的 `provider_window_league_failed` 持续产生噪音。

### 4. 修复方案

1. **复核源选择**：优先用 `match.result_provider_used`（冻结来源）；失败再按“有映射的可用 provider”逐个尝试（如 `bsd`），而不是写死联赛 result 主源。注意：**不要**用 `fd`（`football_data`）作为复核兜底，其在 `src/provider/sources.ts:90-95` 为 `archive_only`（限速 6 req/min）。
2. **核查跨源匹配盲区**：检查 `one-hour-recheck-run.ts` 注入的 `repo` 是否满足 `provider-cross-source.ts:92-96` 端口要求，并核对 `0909d561` 双方球队的 5d 映射；确认无法匹配时记 `skipped` 降级，避免反复报 `primary_unavailable`。
3. **跨 UTC 零点查询**：5d/bsd/of/sp 的 `day_boundary` 均为 `"utc"`（仅 `fd` 为 `"local"`），解决跨日场次 `not_found` 应采用 `kickoff ± 1 day` 窗口（参考 `due-match-observer.ts:320-321`）。
4. **日志统一 JSON**：将 `provider-window-loader.ts:200` 及上述 6 个文件中的 `console.warn("[...]", {...})` 全部改为单行 JSON 输出。
5. **跨 tick 熔断与超时调优**：在 `registry.ts` 增加跨 tick 短时间窗熔断（如 5xx 熔断 60s）；保持 `transport.ts` 对 500 快速失败的现有行为，可按需将单次超时由 10s 调至 8s、瞬时重试退避由 5s 缩至 1~2s + jitter。

---

## P3 监控脚本自身降噪

### 1. 现象复核

- 12-07 00:31:43Z：`football-gateway.service` 实际未重启（PID 3967715 前后一致、`restarts=0`、`/health` 200），却报了 `critical service_inactive` + `service_pid_change 3967715→0`。
- `stale_scheduled_swept` 被计成 18 条“日志错误”。
- `football-periodic.service` 在报告中显示 `inactive/dead`。

### 2. 根因定位

- `scripts/football-live-monitor.mjs:342-348` 的 `runCommand` 吞掉 `execFileSync` 异常并返回空字符串；`readService`（`350-382`）得到 `active_state="unknown"`、`main_pid=0`。
- 告警逻辑 `sampleServices`（`1586-1600`）不区分“读取失败”和“服务真的挂了”，直接 `critical`；PID 比较也未区分 `sample_error`。
- 错误事件正则 `ERROR_EVENT_RE`（`59`）包含 `stale`，误计常规清理日志 `stale_scheduled_swept`（`src/application/stale-scheduled-sweep.ts:118`）；422 非 JSON 行因含 `VALIDATION_ERROR` 命中 `ERROR_TEXT_RE`（`60`）中的 `error`。
- `periodic` 是 oneshot：告警判断已排除（`1592`），但 `renderReport`（`529-536`）仍按常驻服务展示 `inactive`。
- 公开/内部比对时序：`processDueMatches`（`1669-1748`）先一次性批量查全部 due 比赛的内部 DB，再逐场串行请求 BSD（最高 20s）和公开 API；且公开 API `MatchListItem`（`src/application/match-query.ts:49-91`）仅含 `live_score_updated_at`，**没有 `updated_at` 字段**。

### 3. 影响范围

- 误报掩盖真故障；300 条“错误”中 262 条 non_json + 18 条 stale 属于噪音。

### 4. 修复方案

1. `runCommand` 区分超时/失败并返回 `{ok:false}`；`readService` 失败时标 `sample_error`，**不参与告警**，只记 `monitor_sample_error`。
2. 仅在 `!ok`（命令读取失败）时跳过 PID/状态告警；若拉取成功且真实出现 `ActiveState=inactive / MainPID=0`，连续 2 次有效采样确认后仍须报 `service_inactive`。
3. `ERROR_EVENT_RE` 增加白名单：`stale_scheduled_swept`、`log_suppressed`、`provider_comparison_skipped` 等；同时保留 `level === "error" || level === "fatal"` 等硬错误判定，避免吞掉真实报错。
4. `renderReport` 将 oneshot 服务标为 `oneshot(inactive 正常)`，不与常驻服务同列。
5. `processDueMatches` 改为在每场比赛请求公开 API 前单独紧贴查询一次内部 DB（取代前置批量查询），并结合 `live_score_updated_at` 过滤不同时刻快照造成的假不一致。

---

## 修复排期建议表

| 优先级 | 问题 | 涉及文件（核心） | 改动复杂度 | 主要风险 |
|---|---|---|---|---|
| P0 | AET 比分写成 120′ 总分 | `bsd-adapter.ts`、`fixture-mapper.ts`、`due-match-poll-run.ts`、`provider-fixture-sync.ts`、`provider-result-sync.ts` | 高 | 严禁提前写 `regular_*`（会触发 `assertResultLedger` 报错）；已结算数据回填须幂等；点球/中止边界 |
| P0 | ET 误触 `LIVE_TOO_LONG` + worker 30′ 空转 | `config.ts`、`sync/anomalies.ts`、`anomaly-evaluation.ts`、`provider-result-sync.ts`、`jobs/worker.ts`、`first-settlement.ts` | 中 | 阈值须覆盖 `champions_league`（`is_cup=false`）；唤醒须排除 `open` 阻塞异常防永久空转；冷却期变更需产品确认 |
| P0 | 开球前提前 live | `provider-status-sync.ts`、`match-poll-apply.ts`、`fixture-mapper.ts` | 中 | 开球前 2 分钟外须硬拦截；与改期同步顺序协调；保留 `prediction-deadline.ts` 兜底语义 |
| P0 | 演示数据导致对账失败 | 数据清理 / `admin-rebuild-*`、`daily-consistency-snapshot.ts` | 低 | 删账号前确认无人使用；按统计→榜单→生涯顺序重建 |
| P1 | period 别名缺失 / 阶段乱跳 | `bsd-period.ts`、`bsd-live-phase.ts`、`fixture-mapper.ts`、`live-minute.ts`、`provider-status-sync.ts`、`match-poll-apply.ts` | 中 | `inprogress` 按分钟推断不硬映射；补 `stoppage_time` 输出；允许合法口径切换且防误报大分钟锁死 |
| P1 | 完赛/进球延迟与 API 缓存头 | `match-poll-scheduler.ts`、`jobs/worker.ts`、`gateway/http.ts` | 中 | 保留备源 5 分钟确认防错冻结；调整唤醒步长需配额保护 |
| P2 | 未知路由 422 + 非 JSON 日志 | `gateway/assemble.ts`、`gateway/http.ts`、`ops/vps/Caddyfile` | 低 | `notFoundError("ROUTE")` 勿重复拼 `_NOT_FOUND`；Caddy 白名单为 `/v1/*`（非 `/api/*`） |
| P2 | 复核 `fixture_not_found` + 熔断/日志 | `one-hour-recheck-run.ts`、`application/provider-cross-source.ts`、`provider-window-loader.ts` 等 7 处 warn、`provider/registry.ts`、`provider/transport.ts` | 中 | 勿用 `fd`（`archive_only`）做复核兜底；复用已有退避与 500 不重试逻辑，仅补跨 tick 熔断 |
| P3 | 监控误报与假不一致 | `scripts/football-live-monitor.mjs` | 低 | 仅监控；区分采样失败与真实宕机；用 `live_score_updated_at` 对齐 |

**建议顺序**：先做 P0 的“AET 双路径守卫 + 淘汰赛 `LIVE_TOO_LONG` 阈值与自动解除 + 开球前硬闸门”（互不冲突，可同一迭代）；P0-3 作为数据清理单独执行；P1/P2 排下一迭代；P3 随手修。

---

## 附录 A：关键只读查询

```sql
-- 1. AET 两场的最终状态
SELECT document->>'match_id', document->>'match_status', document->>'live_phase',
       document->>'regular_home_score', document->>'regular_away_score',
       document->>'extra_home_score', document->>'extra_away_score',
       document->>'settlement_status', document->>'finish_detected_at',
       document->>'settled_at'
FROM football_prod.football_prod_matches
WHERE document->>'match_id' IN ('353f6163-…', '15305f07-…');

-- 2. 阻塞异常
SELECT document->>'type', document->>'status', document->>'blocking',
       document->'details', document->>'resolved_at'
FROM football_prod.football_prod_anomalies
WHERE document->>'match_id' IN ('353f6163-…', '15305f07-…');

-- 3. 每日一致性差异明细
SELECT document->'details'->'differences'
FROM football_prod.football_prod_anomalies
WHERE document->>'type' = 'DAILY_CONSISTENCY_MISMATCH'
ORDER BY document->'details'->>'checked_at' DESC LIMIT 1;

-- 4. W48 榜单实际行
SELECT document->>'user_id', document->>'period_score',
       document->>'valid_predictions', document->>'global_rank'
FROM football_prod.football_prod_rankings
WHERE document->>'period_key' = '2026-W48';

-- 5. 0909d561 的映射（确认无 5d）
SELECT document->>'provider', document->>'provider_match_id'
FROM football_prod.football_prod_match_src_map
WHERE document->>'match_id' = '0909d561-…';
```

## 附录 B：监控数据文件

| 文件 | 用途 |
|---|---|
| `report.md` / `report.json` | 最终汇总 |
| `monitor.log` / `runner.out` | 监控自身运行日志 |
| `samples.jsonl` | 服务、PG、资源采样 |
| `internal-matches.jsonl` | 内部库逐次快照（状态/比分/结算） |
| `public-api.jsonl` | 公开 API 逐次快照 |
| `bsd-event-*.jsonl` | 每场上游原始事件流 |
| `transitions.jsonl` / `timeline.md` | 状态变化与时间线 |
| `alerts.jsonl` / `log-errors.jsonl` | 告警与日志错误明细 |

---

## 附录 C：提交 `57fcbf7` Code Review 问题与修复方案

- 审查分支：`fix/full-chain-monitor`（提交 `57fcbf7`，worktree `/root/.local/share/opencode/worktree/0dd671/fix/full-chain-monitor`）
- 总体结论：核心方向正确（AET 换算、双路径守卫、冻结解除 `LIVE_TOO_LONG`、404 `notFoundError("ROUTE")`、Caddy `/v1/*`、单行 JSON 日志等均符合预期），但存在 **3 个明确逻辑 Bug**、**3 个设计与配额隐患** 以及 **2 个小遗留项**，建议合并前修复。

### 1. 【High · Bug】`bsd-live-phase.ts` 对非进行中状态误推断 `live_phase`
- **位置**：`src/provider/bsd-live-phase.ts:62-71`
- **问题**：`deriveBsdLivePhase` 仅在 42~60 行提前处理了 `finished/aet/penalties/notstarted/upcoming/delayed`，随后遇到 `period === null` 就按 `minute` 推断为 `first_half / second_half / et_*`。当 BSD 返回 `postponed / cancelled / abandoned / suspended / interrupted` 且 `period=null`、带有残留 `current_minute` 时，会被错误标成进行中阶段（如 `first_half`）。
- **修复方案**：`if (period === null)` 的分钟兜底分支增加状态守卫，仅当 `status` 属于进行中状态（`live / inprogress / in_play / playing`）时才按分钟推断；其余非进行中或未知状态返回 `result(null)`。同步在 `bsd-live-phase.test.ts` 补 `postponed/cancelled + current_minute=30 → null` 用例。

### 2. 【High · Bug】`advanceLiveState` 在 `nextPhase === null` 时绕过分钟防倒流校验
- **位置**：`src/application/live-minute.ts:189-191`
- **问题**：
  ```ts
  if (next === null) {
    return { live_phase: prevPhase, display_minute: candidateMinute ?? prevMinute };
  }
  ```
  当已有阶段 `prevPhase="et_first_half", prevMinute=105`，若上游传入 `nextPhase=null, nextMinute=92`，代码会在 190 行直接返回 `{ live_phase: "et_first_half", display_minute: 92 }`，完全绕过 200 行的同阶段分钟防回退检查。
- **修复方案**：`next === null` 分支保留 `prevPhase` 时，若 `prevMinute !== null && candidateMinute !== null && candidateMinute < prevMinute`，必须保持 `prevMinute`（或当 `prevPhase` 为 `halftime/et_halftime` 时保持 `null`）。在 `live-minute.test.ts` 补 `("et_first_half", 105, null, 92) → ("et_first_half", 105)` 用例。

### 3. 【Medium-High · Bug】阶段倒退被拦截后，`stoppage_time` 仍会被错误清空
- **位置**：`src/application/match-poll-apply.ts:270-276`、`src/application/provider-status-sync.ts:769-774`
- **问题**：两处仅用 `advanced.display_minute === proposedMinute` 判断是否被拦截。若比赛处于 `first_half_stoppage`（`display_minute=45, stoppage_time=3`），上游误传回 `first_half`（`display_minute=45, stoppage_time=null`），`advanceLiveState` 会拦截阶段倒退并返回 `first_half_stoppage / 45`，但因为 `45 === 45`，`displayRejected` 为 `false`，导致 `stoppage_time` 被覆盖为 `null`。
- **修复方案**：判定条件改为同时校验阶段与分钟：`const rejected = advanced.live_phase !== proposedPhase || advanced.display_minute !== proposedMinute;`（`match-poll-apply.ts` 要求 `advanced.live_phase === proposedPhase && advanced.display_minute === proposedMinute` 才写入 `stoppage_time`）。补单测覆盖该场景。

### 4. 【Medium-High · 配额隐患】1 小时复核 `kickoff ± 1 day` 使 5dollar 请求量翻 3 倍
- **位置**：`src/application/one-hour-recheck-run.ts:464-476`（联动 `src/provider/fivedollar-adapter.ts:112-120`）
- **问题**：`fivedollar-adapter.ts` 的 `dateInstants(dateFrom, dateTo)` 会把日期区间拆成**每天 1 次 HTTP 请求**。复核无条件传 `[day-1, day+1]` 会让 5d 每次复核消耗 **3 次配额**（5d 限额仅 12 req/h per key），极易打爆配额。
- **修复方案**：按 `kickoff_at` 距离 UTC 零点的位置按需扩窗（例如 UTC `hour < 3` 查 `[day-1, day]`，`hour >= 21` 查 `[day, day+1]`，其余时段仍只查 `[day, day]`），兼顾跨零点场次与 5d 配额消耗。

### 5. 【Medium · 产品确认】首次结算冷却被直接从 5 分钟改为 10 分钟
- **位置**：`src/application/first-settlement.ts:122`
- **问题**：提交将 `FINISH_TO_SETTLEMENT_DELAY_MS` 由 5 分钟直接改为 `FIXED_CONFIG_V1.SETTLEMENT_WAIT_MINUTES`（10 分钟），导致所有比赛首次结算整体延后 5 分钟。
- **修复方案**：合并前与产品确认预期冷却时长——若产品预期为 5 分钟，应将 `src/domain/config.ts:26` 的 `SETTLEMENT_WAIT_MINUTES` 改为 `5`（保留 `first-settlement.ts` 读配置的写法）；若确认 10 分钟则无需改动。

### 6. 【Medium · 闸门范围偏窄】`enforce_kickoff_gate` 仅对 `SyncJobType.LiveMatch` 生效
- **位置**：`src/application/provider-fixture-sync.ts:575, 586`、`src/application/provider-status-sync.ts:722-728`
- **问题**：`enforce_kickoff_gate` 仅在 `options?.jobType === SyncJobType.LiveMatch` 时开启。若 `ScheduleSync` 或其他同步任务在开球前 10~13 分钟拉到 5d/BSD 的提前 `in_play`，仍会绕过闸门切 `live`。
- **修复方案**：对 `fixture.provider === "5dollar" || fixture.provider === "bsd"` 默认开启开球前 2 分钟闸门（除非调用方显式传 `enforce_kickoff_gate: false`，用于历史回放/特定测试）。

### 7. 【Low · 可选完善】
1. **BSD AET 无 `extra_time_score` 时的显式告警**：`due-match-poll-run.ts` 拦截后不会写错分（已安全），但单源杯赛会持续轮询直到超时；建议在 `guardExtraTimeObservation` 检测到 BSD AET 且 `regular_* === null` 时同步记录 `PROVIDER_RESULT_PENDING`（`reason: "bsd_extra_time_score_not_regular"`），与 `provider-fixture-sync.ts` 行为保持一致，方便运营第一时间介入。
2. **跨 tick 熔断注释与实现对齐**：`src/provider/registry.ts:377` 注释写 `5xx/网络级失败后 60s`，但 `420` 行仅拦截 `ProviderHttpError && status >= 500`；建议同步修正注释或按需纳入 `ProviderTimeoutError` / 网络异常。
3. **未包含项提醒**：本次提交覆盖 P0-1/P0-2/P1/P2；**P0-3（生产库 4 个演示账号清理/重建）** 与 **P3（`scripts/football-live-monitor.mjs` 监控脚本降噪）** 仍需单独处理。

### 8. 修复结果（提交 `79bfd4c`）

| 条目 | 结论 | 处理 |
|---|---|---|
| 1. 非进行中状态误推断 phase | 已修复 | `period === null` 时仅 `live/inprogress/in_play/playing` 按分钟推断，其余返回 null；补 postponed/cancelled/abandoned 用例 |
| 2. `nextPhase === null` 绕过分钟防倒流 | 已修复 | null 分支同样执行同阶段分钟防回退；`105→92` 保持 105；半场/加时中场保持原分钟 |
| 3. 阶段倒退后清空 `stoppage_time` | 已修复 | 两处入口改为同时校验 phase 与 minute，被拦截时保留原 `stoppage_time`；补单测 |
| 4. 复核窗口 ×3 配额 | 已修复 | 按 UTC 时刻按需扩窗：`hour<3` 查 `[day-1, day]`，`hour>=21` 查 `[day, day+1]`，其余仅 `[day, day]`；补边界用例 |
| 5. 首次结算冷却 5→10 分钟 | 产品已确认 | 按确认结果保留配置读取（10 分钟），未再调整 |
| 6. 闸门仅 LiveMatch 生效 | 已修复 | 5d/BSD 默认开启开球前 2 分钟闸门，显式 `enforce_kickoff_gate: false` 才跳过；手动“立即同步”显式关闭 |
| 7.1 BSD AET 缺常规比分告警 | 已修复 | `due-match-poll-run` 落非阻塞 `PROVIDER_RESULT_PENDING`（`bsd_extra_time_score_not_regular`） |
| 7.2 熔断注释/实现对齐 | 已修复 | 注释改为“仅 5xx 服务端故障 60s”，实现不变 |
| 7.3 P0-3 / P3 | 不在本次范围 | 仍需单独执行生产库演示数据清理与监控脚本降噪 |

- 验证：`tsc --noEmit` 通过；全量单测 4359 通过、49 跳过。
