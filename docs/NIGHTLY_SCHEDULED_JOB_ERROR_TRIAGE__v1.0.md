# 夜间定时任务高频错误排查报告 v1.0

> **文档性质**：生产日志取证 + 根因分析 + 修复建议（本轮开发输入）
> **排查时间**：2026-12-04 09:40–10:30 CST
> **覆盖窗口**：2026-12-03 14:57 CST ~ 2026-12-04 09:46 CST（含 logrotate 轮转与 gz 归档）
> **数据来源**：`/var/log/football/{worker,periodic,gateway}.log` + 轮转归档、`football_prod` 生产库、BSD API 实测
> **前端影响结论**：本轮建议的全部修复均在后端 `src/` 内，**不需要改小程序 UI**。

---

## 0. 结论摘要

| # | 高频错误 | 次数（窗口内） | 是否新问题 | 处置 |
|---|---|---|---|---|
| E1 | `one_hour_recheck_primary_unavailable` | **122,032**（1,208 场 × 约 101 轮） | 否，已有方案未部署 | 引用既有 5D 方案，本轮不重做 |
| E2 | `provider_fixture_failure / PROVIDER_DATA_INVALID` | **1,806**（欧冠 43 fixture × 96 轮） | **是** | 本轮修复 |
| E3 | `provider_fixture_failure / UNEXPECTED_PROVIDER_STATUS` | **209**（欧冠 3 fixture + 各联赛 1 fixture × 重试） | **是** | 本轮修复 |
| E4 | `settlement_health_alert`（open_blocking_anomalies=1） | **38** | **是** | 本轮处置 |
| E5 | `provider budget denied: minute_limit`（BSD） | **8**（+`skipped_budget` 3） | 部分新 | 本轮轻量修 |
| E6 | `champion_poll_failed`（Wikidata 超时） | **23** | 否，已有方案未部署 | 引用既有方案 |
| E7 | gateway `Connection terminated due to connection timeout` | **6** | **是**（低优先） | 记录，本轮不改 |
| E8 | `daily_consistency_mismatch`（13 项） | 1 | 否 | 记录，单独处理 |

**一句话根因**：E2/E3/E4 的共同放大器是「**单个 fixture 校验失败 → 整个 `full_schedule_verify` 判 failed/deferred → 15 分钟后整批重跑**」，以及「**本地终态与 provider 状态冲突被记为 blocking 且每轮重复告警**」。

---

## 1. 排查方法与口径

1. 统计口径：按日志行 `event` 字段计数；gz 归档先解压再统计，避免 `zgrep` 截断。
2. 生产库佐证：`football_prod_sync_logs`（每次 job 的 `items_read/items_failed/failure_diagnostics`）、`football_prod_anomalies`（`occurrence_count/first_seen_at/last_seen_at`）。
3. 上游复核：用 `/etc/football/gateway.env` 中的 BSD key 直连 `sports.bzzoiro.com`，逐个复核失败 fixture 的原始字段（`league_id/status/period/stage/round_number`）。
4. 只看持续性错误；单次、无复现的零星错误列在 §7，不作为本轮修复对象。

---

## 2. 日志原文样例

### E1 `one_hour_recheck_primary_unavailable`（worker.log-20261203-201701.gz）

```json
{"event":"one_hour_recheck_primary_unavailable","match_id":"28ee50d2-910e-4de3-80e3-0877d83b30d9","reason":"primary_request_failed"}
{"event":"provider_request","source_id":"5d","status":0,"duration_ms":2,"at":"2026-12-03T07:03:00.151Z"}
```

### E2 欧冠 `PROVIDER_DATA_INVALID`（periodic.log）

```json
{"event":"provider_fixture_failure","job_type":"full_schedule_verify","sync_job_id":"08cbce46-1fd5-4d8b-938c-a900636df27b","provider":"bsd","provider_fixture_id":"587710","stage":"apply_fixture","outcome":"failed","error_code":"PROVIDER_DATA_INVALID","error_message":"fixture sync returned failed","reason_codes":["PROVIDER_DATA_INVALID"],"match_id":null}
```

对应入库结果（`sync_logs`，每 15 分钟一条，恒定不变）：

```text
league_id=champions_league  items_read=318  items_failed=46  status=deferred  retry_attempt=0..4
```

### E3 `UNEXPECTED_PROVIDER_STATUS`

```json
{"event":"provider_fixture_failure","job_type":"full_schedule_verify","provider":"bsd","provider_fixture_id":"223225","error_code":"UNEXPECTED_PROVIDER_STATUS","reason_codes":["UNEXPECTED_PROVIDER_STATUS"],"match_id":null}
```

### E4 结算健康告警（periodic.log，每 15 分钟一条）

```json
{"event":"settlement_health_alert","severity":"error","open_blocking_anomalies":1,"alert_reasons":["open_blocking_anomalies=1"]}
```

### E5 BSD 预算拒绝

```text
[provider_team_sync_league_failed] { job_type: 'full_schedule_verify', league_id: 'serie_a', season_id: '2026_2027', error: 'provider budget denied: minute_limit' }
{"event":"provider_schedule","job_type":"full_schedule_verify","league_id":"serie_a","outcome":"failed"}
```

### E7 gateway 500

```text
{ request_id: '6e39eecc-...', path: '/v1/matches/34787944-...', message: 'Connection terminated due to connection timeout', details: null }
6e39eecc-... /v1/matches/34787944-... 500 INTERNAL_ERROR
```

---

## 3. 逐项根因

### E1 5d 主源不可用导致 recheck 刷屏 122,032 行（已有方案，未部署）

**事实**

| 指标 | 数值 |
|---|---|
| 时间窗 | 2026-12-03 07:03–11:45 UTC（15:03–19:45 CST，4h42m） |
| `one_hour_recheck_primary_unavailable` | 122,032 行（其中 `primary_request_failed` 115,123 / `fixture_not_found` 6,909） |
| 涉及比赛 | 1,208 场，单场最多 105 次 |
| `provider_request` source=5d | 41,909 次：status=0 共 41,021，status=200 仅 888 |
| status=0 的 `duration_ms` | 中位 **2ms**，最大 93ms（成功请求中位 2,968ms） |
| 当前状态 | 已恢复：`worker.log` 近 12h 的 5d 请求 185 次全部 200，`one_hour_recheck` 事件 9 条 |

**根因**：本地预算/额度拒绝使请求根本没发出，`registry.withRequest` 的 catch 把非 HTTP 异常记为 `status=0`；`one_hour_recheck` 对 1,208 场逐场重试且失败不推进状态，形成每分钟全量重放。需求 158 个比赛日/轮远超 5d 的 15 次/分钟、300 次/小时上限（该结论已由 `docs/PROVIDER_5D_RATE_LIMIT_REMEDIATION_PLAN__v1.0.md` §2–§3 用流量数据与代码路径证明）。

**处置**：既有方案（D1 历史积压判 `missed` + A 同轮熔断 + B 每轮 3 个比赛日 + C 退避/判死）已在主工作区**实现但未提交、未构建、未部署**（见 §5）。本轮不重复开发。

---

### E2 欧冠 `full_schedule_verify` 恒定 46/318 失败（本轮新增问题）

**事实**

- 欧冠本赛季（BSD league 7，2026/27）共 **318** 场，与每次 job 的 `items_read=318` 完全一致。
- 失败 46 条 = **43 条 `PROVIDER_DATA_INVALID` + 3 条 `UNEXPECTED_PROVIDER_STATUS`**，每次重试完全同一批 fixture。
- 43 条失败 fixture 的 BSD 原始 `round_number` 分布：`636`（附加赛 playoff-round）、`27`（1/4 决赛）、`28`（半决赛）、`29`（决赛），**全部 > 配置 `champions_league.round_max = 17`**。
- 逐条核对：43 条 `stage` 为 `playoff-round/quarterfinals/semifinals/final`，均为已完赛（`finished`）的淘汰赛。

**根因链**（`src/provider/fixture-mapper.ts:301-318`）：

```ts
roundId = registeredLeague.is_cup === true
  ? cupRoundId(round)
  : tryParseProviderRoundId(round, registeredLeague.round_max);   // 欧冠走这里
if (roundId === null && hasScheduleAuthority) { entityFailed = true; }   // bsd 是权威源
```

`champions_league` 在 `src/domain/config.ts:285` 配置 `round_max: 17`、`is_cup: false`；`tryParseProviderRoundId` 取轮次文本末两位并与 `round_max` 比较，`"636"→"36"`、`"27"/"28"/"29"` 全部越界 → 返回 `null` → 整场 fail-closed 成 `PROVIDER_DATA_INVALID`。

同一逻辑还在 `src/application/provider-status-sync.ts:180-200`（`recordImmutableRoundConflict`）复用了 `tryParseProviderRoundId`，修复时必须同步，否则会转成另一种异常。

**为什么不能直接改 `is_cup: true`**：`src/domain/config.ts:459` 的 `LEVEL_ELIGIBLE_LEAGUES = SUPPORTED_LEAGUES.filter(l => !l.is_cup)`，欧冠一旦标成 cup 会掉出等级/排行榜资格；`src/domain/league-season-status.ts` 的收官分支也依赖 `final_decides_season` 显式传参。因此修复应走「**mapper 层按 league_id 特判（与 sources.ts / config.ts 现有 `champions_league` 特判风格一致）**」，不动 `is_cup` 语义。

**放大机制**：单场校验失败被计为 `items_failed`，`provider-sync-job` 因此把整批 job 判 failed/deferred；`sync_logs` 显示每 15 分钟重跑一次（00:31/00:46/01:01/01:16/01:31…），`retry_attempt` 0→4 后置 failed，下一轮重新开始。近 24h：**45 deferred + 8 failed**，等于每小时白读 318 条 × 4 次并写 46 条错误日志。

---

### E3 `UNEXPECTED_PROVIDER_STATUS`：BSD `unresolved` 状态未识别（本轮新增问题）

**事实**

| fixture | league | 原始 status | stage | event_date |
|---|---|---|---|---|
| 216504 / 216509 / 223225 | 欧冠 | `unresolved` | qualification-round-2/3 | 2026-07~08 |
| 588045 | coppa_italia | `unresolved` | round-of-32 | 2026-09-02 |
| 601436 | fa_cup | `unresolved` | qualification-round-1 | 2026-09-05 |

- 近 24h `coppa_italia` 44 deferred + 9 failed、`fa_cup` 45 deferred + 9 failed，均只由这 **1 个 fixture** 引起（`items_failed=1`，`last_error_code=PROVIDER_RETRY_EXHAUSTED`）。
- `coupe_de_france`（656576）、`la_liga`（213595）历史上各 1 条，当前该 fixture 已是 `canceled`，属 provider 数据已修正的残留。

**根因**：`src/provider/bsd-adapter.ts:32-33` 把 `unresolved` 映射为字符串 `"UNRESOLVED"`，而 `src/provider/status.ts` 的 `STATUS_MAP` 无此键 → `mapProviderStatus` 返回 `{kind:"unexpected"}` → `fixture-mapper.ts:377-382` 记 `blocking: true` 的 `UNEXPECTED_PROVIDER_STATUS` 并 `entityFailed`。

这些资格赛日期已过去 2–4 个月，provider 仍停留在 `unresolved`（既没完赛也没取消），继续 fail-closed 只会让整批 job 永久重试。

---

### E4 `serie_a` 状态冲突导致每轮阻塞告警（本轮新增问题）

**事实**

```text
anomaly: PROVIDER_STATE_CONFLICT  status=open  blocking=true
details: {provider_status:"NS", provider_match_id:"210279", current_match_status:"cancelled"}
match:   721fc611-a9d9-4780-9f85-1cd0451586f0  serie_a  kickoff 2026-02-01
first_seen_at: 2026-12-03T16:46:04Z   last_seen_at: 2026-12-04T01:31:05Z   occurrence_count: 19
```

- `settlement_health_alert` 共 38 次：37 次 `open_blocking_anomalies=1`（即这一条），1 次为更早的 22 条批量告警。
- 这是当前库里**唯一**一条 open + blocking 的异常。

**根因**：`src/application/provider-status-sync.ts:323-349`：本地已 `cancelled`，provider 返回 `NS`（未开始），`validateMatchTransition(cancelled → scheduled)` 不通过 → 写 `blocking: true` 的 `PROVIDER_STATE_CONFLICT`。状态机保护本身正确（防终态回退），问题在于：
1. 该冲突每轮重新 persist，`occurrence_count` 持续增长；
2. 只要 anomaly 保持 open，`settlement_health` 每轮都会发 `alert`，9 小时 37 条，属纯噪声；
3. provider 重复报 `NS` 且本地是终态 `cancelled`，二者必有一方是脏数据，需要一次性裁决，而不是永久阻塞。

---

### E5 BSD 本地预算拒绝（`minute_limit`）

**事实**：`provider budget denied: minute_limit` 8 次（coppa_italia/serie_a/fa_cup），`skipped_budget` 3 次；BSd 配置 `per_minute: 30`（`src/provider/sources.ts:102`）。

**根因**：`full_schedule_verify` 对 6 个杯赛/欧冠逐联赛分页拉取（单联赛 2–3 页），叠加 E2/E3 的 15 分钟级重试，在整分窗口内挤爆 30 次/分钟；被拒的联赛直接判 `failed`（serie_a 那次）而不是像 coppa_italia 那样 deferred，扩大了重试面。

---

### E6 `champion_poll_failed`（已有方案，未部署）

23 次 `provider timeout error`（fa_cup / dfb_pokal / coppa_italia / copa_del_rey 等），Wikidata SPARQL 超时，固定 10 分钟重试、最长 72 小时。既有 `docs/WORKER_LOG_DEDUP_AND_POLL_HARDENING_DEV_PLAN__v1.0.md` 改动三（10m→30m→1h→3h 阶梯退避）已在主工作区实现，本轮不重复。

---

### E7 `/v1/matches/{id}` 出现 500（已用比赛监控数据定位）

**事实（`docs/monitoring/2026-12-03-copa-del-rey/` 逐 30 秒采样，344 轮/场）**

- 12-03 19:10:56Z 两场比赛的公开 API **同时返回 500**；19:13:19Z、19:15:56Z 客户端两次 `This operation was aborted`（监控 5s 超时）；19:19:37Z 恢复 200 —— **连续不可用 8 分 41 秒**。
- `gateway.log` 中的 6 次 `500 INTERNAL_ERROR` 全部是这两个 match_id（各 3 次），与监控采样点完全对应。
- 同一时刻 worker 的 BSD 请求 `status=0 duration_ms=21769`（21.7 秒超时）；19:09:56Z 的 worker tick 耗时 **55,121ms**，期间无 heartbeat，直到 19:19 才恢复。
- 该 tick 的 `db_ops` 只有 8，说明卡点是 **上游 BSD 慢请求 + tick 超时重叠**，不是 DB 慢查询本身。

**根因**：worker 的一分钟 tick 被 BSD 慢请求拖到 55 秒以上，tick 重叠期间 gateway 与 worker 共享同一个 `postgres-hotsearch` 连接池，gateway 取连接超过 5 秒超时 → 500。属于「上游抖动放大到对外 API」的链路问题。

**处置**：本轮不调连接池、不改 gateway 超时。R1–R5 落地后 `full_schedule_verify` 不再每 15 分钟整批重跑、单 tick 负载下降，该链路会自然缓解；若后续复发，再单独评估 gateway 与 worker 分池。

> **2026-12-04 更新**：本节「本轮不调连接池、不改 gateway 超时」已被后续方案覆盖。完赛确认已改为主源 60s；PG `max_connections` 已作为 E7 的正式运维解法扩容；gateway 连接错误已改为返回 `503 SERVICE_UNAVAILABLE` + `Retry-After: 1`。详见 `MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md` 与 `RECENT_DEV_LOGIC_REVIEW_SOLUTIONS__2026-12-04__v1.0.md` §1。

**附带观测（同一次监控）**：两场比赛内部状态与公开 API 全程一致（比分为 1:8、1:0，结算最终 `settled`）；状态迁移延迟：开球/半场 30–120 秒、下半场 0–91 秒，**完赛→内部 `finished` 延迟 7.5–10 分钟**，结算在完赛后约 17–18 分钟完成。完赛检测延迟属于既有轮询间隔特性，本轮不改。

---

## 4. 影响面

| 问题 | 对用户可见的影响 | 对系统的影响 |
|---|---|---|
| E1 | 无直接可见（recheck 静默失败） | 日志 3MB/5h、CPU/IO 空转、5d 额度耗尽 |
| E2 | **欧冠淘汰赛赛程/比分可能缺失**（43 场建档被拒） | 每 15 分钟白读 318 条，错误日志 1,806 条/窗口 |
| E3 | 上述 5 场资格赛无法建档（历史场次） | 6 个联赛的 job 因 1 条 fixture 永久 deferred，重试耗尽 |
| E4 | 无（比赛已取消） | 每 15 分钟一条 error 级告警，掩盖真实告警 |
| E5 | 无 | 单联赛 job failed，重试链加长 |
| E6 | 无（冠军标注待补） | Wikidata 超时期间每 10 分钟重试 |

---

## 5. 与既有文档、未提交代码的关系（务必先读）

主工作区 `/home/football` 当前 `git status` 有 **19 个改动文件 + 3 个未跟踪文件**，对应两份既有文档的**已实现但未提交**版本：

| 既有文档 | 覆盖改动 | 工作区落点 |
|---|---|---|
| `docs/PROVIDER_5D_RATE_LIMIT_REMEDIATION_PLAN__v1.0.md` | D1 积压判死、A 同轮熔断、B 每轮 3 天、C 退避/判死 + 日志详情 | `one-hour-recheck-run.ts`、`due-match-poll-run.ts`、`result-recheck-service.ts`、`registry.ts`、`sources.ts`、`scripts/recheck-backlog-cutoff.mjs`、schema/类型 |
| `docs/WORKER_LOG_DEDUP_AND_POLL_HARDENING_DEV_PLAN__v1.0.md` | 日志去重折叠、5d LiveMatch 缓存复用、champion 阶梯退避 | `src/jobs/log-dedup.ts`、`worker.ts`、`tick.ts`、`champion-poll.ts`、`registry.ts` |

**结论**：
1. 本轮（E2/E3/E4/E5）是**两份文档都没覆盖的新问题**，必须新开发；
2. E1/E6 已在上述未提交改动里，本轮**只验证、不重写**；
3. 本轮开发基线必须包含上述未提交改动，否则会与它们冲突（尤其 `provider-status-sync.ts` / `fixture-mapper.ts` 与 `registry.ts` 的改动面相邻）。

---

## 6. 本轮建议修复清单（全部只动后端）

### R1（P0）欧冠轮次编码不再套用联赛 `round_max`

- **位置**：`src/provider/fixture-mapper.ts:301-318`、`src/application/provider-status-sync.ts:180-200`
- **改法**：抽出 `resolveProviderRoundId(league, round)`：`league.is_cup === true || league.league_id === "champions_league"` 走 `cupRoundId(round)`，其余走 `tryParseProviderRoundId`。两处共用，禁止各写一份。
- **不变量**：不改 `is_cup`、不改 `round_max`、不改 `LEVEL_ELIGIBLE_LEAGUES`。
- **单测**：`round="636"/27/28/29` + `league_id=champions_league` → `roundId` 非空且等于原文本（`cupRoundId` 语义）；五大联赛 `"38"` 仍正常；`"39"` 仍被拒。
- **风险**：已入库的欧冠淘汰赛若此前从未建档（现状 43 场全被拒），本次是**首次建档**，不触发 `round_id` 不可变冲突；联赛阶段既有档案不受影响（round 01..08 ≤ 17 走原路径）。

### R2（P0）`unresolved` 状态改为非阻塞

- **位置**：`src/provider/bsd-adapter.ts:32-33`
- **改法**：`unresolved` 不再输出 `"UNRESOLVED"`，映射为 `"TBD"`（→ `scheduled` + `kickoffConfirmed: false`），与 API-Football 的 TBD 语义一致；不引入新领域状态，不改 `STATUS_MAP` 白名单。
- **单测**：`status:"unresolved"` 的 fixture 不再产生 `UnexpectedProviderStatus`，`kickoffConfirmed===false`，`entityFailed===false`。
- **已决策（agy）**：不自动转 `cancelled`；超期资格赛由人工/一次性脚本核实，避免误杀未来真正未定开球时间的场次。

### R3（P0）单条 fixture 失败不再拖垮整批 job（按 ajy 评审修订）

- **位置**：`src/application/provider-sync-job.ts:575-584`（`suppressEntityOnlyBackoff`）
- **改法**：把该条件从 `(LiveMatch || PostFinishVerify)` 扩展为**同时覆盖 `FullScheduleVerify`**；条件保持 `nonEntityFailed === 0`（即失败都来自单条 fixture 的实体级校验，而非 loader/网络/预算异常）。命中后 `delayMinutes = null` → 本轮直接落 `SyncJobStatus.Failed` + `kind:"completed"`，不写 `deferred/next_attempt_at`，冷却由 `failedJobCooldownMs` 决定（`min(任务间隔, 60min)`，即 15 分钟 → 60 分钟）。
- **明确不做**：不新增 `SyncJobStatus` 枚举值（原方案 A 的 `completed_with_failures` 不存在，agy 已核实 `src/domain/enums.ts:207-214`）；不改全局 `SYNC_RETRY_V1`。
- **保留**：`items_failed`、`failure_diagnostics`、anomaly 留痕全部不丢。
- **单测**：`full_schedule_verify` 注入 1/318 失败 → 状态 `failed`、无 `next_attempt_at`、`failure_diagnostics` 完整；60 分钟内不再 due；非实体异常（loader 抛错）仍走原 deferred。

### R4（P1）终态冲突降噪（按 ajy 评审修订）

- **位置**：`src/application/provider-status-sync.ts:323-350`（scheduled 回退分支）、`:173-203`（快照+异常写入）
- **改法**：
  1. 新增判定 `staleTerminalConflict`：本地 `match_status` 为终态（`cancelled`）**且** `serverNow - kickoff_at > 30 天` **且** provider 返回 `scheduled` → 记 **`blocking: false`** 的 `PROVIDER_STATE_CONFLICT`（details 加 `reason: "stale_terminal_conflict"`），并按 `ProviderFixtureIgnored`（`kind:"unchanged", ignored:true`）返回，**不再计为 conflict 失败、不拖垮 job**；
  2. 同一 `anomaly_key` 已 open 且 `details` 未变化时，跳过重复 `saveSnapshot`（先查 anomaly 再写快照），只更新 `occurrence_count/last_seen_at`；
  3. **保留**其他状态回退的 `blocking: true` 行为（如本地 `live → scheduled`、近期 `cancelled → scheduled`），终态保护不被削弱。
- **不改**：不动 `settlement-health` 的告警逻辑，不做内存时间窗去重（periodic 是 oneshot，进程内去重无效，agy 已指出）。
- **单测**：`cancelled` 且 kickoff 10 个月前 + provider `NS` → non-blocking、job 不失败；`cancelled` 且 kickoff 3 天前 + provider `NS` → 仍 blocking；anomaly 连续 3 轮 details 不变 → 快照只写 1 次。

### R5（P2）预算拒绝不升级为「重试耗尽」

- **位置**：`src/application/provider-sync-job.ts:481-495`
- **改法**：`ProviderBudgetDeferredError` 进入 `delayMinutes === null` 分支时，仍写 `deferred`（用 `error.retry_at`，缺省 `serverNow + 1min`），**不抛 `PROVIDER_RETRY_EXHAUSTED`**。约 2 行防御。
- **背景（agy 订正）**：`serie_a` 那次 `failed` 不是 outcome 判定不一致，而是前序 `PROVIDER_FIXTURE_FAILED` 已耗尽 `retry_attempt`，`minute_limit` 恰好撞上 `nextRetryDelayMinutes() === null` 被升级成异常。
- **单测**：`retry_attempt` 已耗尽时再抛 `ProviderBudgetDeferredError` → 仍 `deferred`，`last_error_code=PROVIDER_BUDGET_DENIED`。

### 明确不做

- 不改小程序、不改对外 API 字段、不改数据库 schema（R1–R5 均不需要迁移）。
- 不重写 E1/E6 的既有实现，只跑其单测确认可用。
- 不调整 `FOOTBALL_PG_POOL_MAX`（E7 只记录；后续时延方案通过扩容 PG `max_connections` 处理 E7，仍未调整 pool max）。
- 不处理 `daily_consistency_mismatch` 的 13 项差异（需单独核账，涉及积分/排行榜口径）。

---

## 7. 记录但不处理的零星项

| 事件 | 次数 | 说明 |
|---|---|---|
| `jobs_worker_tick_timeout` | 1 | 单次 tick 超时，随后自愈 |
| `provider_schedule failed`（serie_a/fa_cup） | 2 | 由 E2/E5 派生 |
| `league_seasons_maintenance_skipped` | 3 | 维护窗口跳过，正常 |
| `provider_comparison_skipped`（of, `day_limit`） | 22 | of 日额度策略，正常降级 |
| `secondary_source_unavailable` | 3 | 副源不可用，主源正常 |
| gateway `VALIDATION_ERROR`（`/application/.env`） | 1 | 探测请求，非业务接口 |

---

## 8. 测试与验收

### 8.1 定向测试（本轮最小集）

```bash
npx vitest run src/provider/fixture-mapper.test.ts \
  src/application/provider-status-sync.test.ts \
  src/application/provider-sync-job.test.ts \
  src/application/settlement-health.test.ts \
  src/runtime/scheduled-jobs.test.ts
npx tsc -p tsconfig.json --noEmit
```

### 8.2 生产验收（部署后观察 2 个 15 分钟周期）

```bash
# 1) 欧冠不再 46/318 恒定失败
docker exec postgres-hotsearch psql -U admin -d football -c "
select document->>'league_id', document->>'status', document->>'items_read',
       document->>'items_failed', document->>'created_at'
from football_prod.football_prod_sync_logs
where document->>'job_type'='full_schedule_verify'
  and document->>'league_id'='champions_league'
order by document->>'created_at' desc limit 5;"
# 期望：items_failed=0，或首次成功后不再 15 分钟循环

# 2) 结算告警不再每轮刷
docker exec postgres-hotsearch psql -U admin -d football -c "
select document->>'type', document->>'blocking', document->>'occurrence_count', document->>'last_seen_at'
from football_prod.football_prod_anomalies
where document->>'status'='open' and document->>'blocking'='true';"

# 3) 单条 fixture 失败不再拖垮整批（错误码只在 sync_logs，不在日志文本）
docker exec postgres-hotsearch psql -U admin -d football -c "
select document->>'league_id', document->>'status', document->>'last_error_code',
       document->>'last_error_message', document->>'created_at'
from football_prod.football_prod_sync_logs
where document->>'job_type'='full_schedule_verify'
  and (document->>'created_at')::timestamptz > now() - interval '6 hours'
order by document->>'created_at' desc limit 20;"
# 期望：失败联赛的 retry_attempt 不再 15 分钟递增；单条失败不再产生 PROVIDER_RETRY_EXHAUSTED
```

### 8.3 回归要求

- 现有 `npm test` 全量必须通过（R1 改动 `roundId` 语义，`league-season-status` 相关用例重点看）；
- 不做数据库迁移；不重启 gateway（只重启 `football-worker` / 等待 `football-periodic.timer` 自然生效）。

---

## 9. 待 ajy 补充的问题（已评审，结论见下）

> 本节原 5 个问题已由 ajy 于 2026-12-04 逐条回答，原文见
> `docs/NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.agy-review.md`。结论已并入 §6 R2–R5：
>
> 1. **`unresolved` 语义** → 采纳「映射 `TBD` 止血，不做自动 `cancelled`」；5 场超期资格赛由人工/一次性脚本核实后处理，`stale_recovery` 保持现状（它只负责拉状态，没有超期转取消逻辑）。
> 2. **R3 方案** → 采纳 ajy 的「复用 `suppressEntityOnlyBackoff`」，否决原 A/B。
> 3. **`round_id` 两位数字假设** → 唯一硬编码在 `src/application/share-card.ts:97,118`（`/^\d{2}$/`）。欧冠淘汰赛 `636/27/28/29` 不影响入库/预测/结算/榜单，仅分享卡按轮次查询会被 422 拦截；**列为后续待办，不阻塞本轮**（当前未开放欧冠淘汰赛轮次分享卡）。
> 4. **`serie_a` 冲突裁决** → 本地 `cancelled` 可信（kickoff 已过 10 个月，provider 仍 `NS` 属上游脏数据），按 R4 降级为非阻塞 + 人工可 resolve。
> 5. **R5 价值** → 保留 2 行防御；`minute_limit` 主要是 E2/E3/E4 的 15 分钟全量重跑挤爆的，R1–R4 落地后自然归零。

---

## 10. ajy 评审修订记录（2026-12-04）

| 评审项 | 结论 | 处理 |
|---|---|---|
| E1 根因 | 采纳 | 维持「不重写，验证既有改动」 |
| E2 根因 | 采纳 | R1 方向不变，补 `share-card.ts` 待办 |
| E3 根因 | 采纳 | R2 映射 TBD |
| E4 根因 | 采纳 + 补漏 | **新增事实**：`serie_a` 的 conflict 也计入 `items_failed`，同样每 15 分钟整批重跑（不止告警） |
| E5 根因 | **订正** | 不是 outcome 判定不一致，而是 `PROVIDER_RETRY_EXHAUSTED` 升级；R5 改为 2 行防御 |
| R3 方案 | **改方案** | 否决 `completed_with_failures`（枚举不存在），改用 `suppressEntityOnlyBackoff` |
| R4 方案 | **改方案** | 否决内存告警去重（periodic 是 oneshot），改为「终态冲突降级 + 快照幂等」 |
| 验收命令 | **订正** | `PROVIDER_RETRY_EXHAUSTED` 只在 `sync_logs.last_error_code`，不在日志文本 |
| 补充观测 | 记录 | `provider_fixture_ignored` 92+23 条、`log_suppressed` 35+16 条属预期/已有补丁，不处理 |

---

## 附：复现命令

```bash
# 高频事件总览
zcat /var/log/football/worker.log-20261203-201701.gz | grep -o '"event":"[^"]*"' | sort | uniq -c | sort -rn | head

# 欧冠失败明细（fixture id 列表）
docker exec postgres-hotsearch psql -U admin -d football -t -A -c "
select document->'failure_diagnostics' from football_prod.football_prod_sync_logs
where document->>'job_type'='full_schedule_verify'
  and document->>'league_id'='champions_league'
order by document->>'created_at' desc limit 1;"

# BSD 原始 fixture（需 key）
set -a; . /etc/football/gateway.env; set +a
curl -s -H "Authorization: Token $FOOTBALL_PROVIDER_KEY_BSD" \
  "https://sports.bzzoiro.com/api/v2/events/587710/" | jq '{id,league_id,status,period,stage,round_number}'
```
