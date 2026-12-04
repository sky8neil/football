# 夜间定时任务高频错误排查报告 v1.0 — 评审意见

> **评审对象**：`docs/NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md`
> **评审方式**：对照 `src/` 源码及 `/var/log/football/*.log` 实证核查（只评审、未改动任何业务代码或数据库）

---

## 一、§3 逐条根因核查

### E1：`one_hour_recheck_primary_unavailable`（122,032 次）
- **结论**：**采纳**
- **理由**：与工作区既有 5D 治理未提交改动（`one-hour-recheck-run.ts`、`registry.ts`、`sources.ts` 等）一致；`worker.log` 最新 12h 已收敛至 9 条，无需本轮重复开发。
- **建议改法**：维持“本轮不重写”，仅在合并/部署既有改动时跑通相关单测。

### E2：欧冠 `full_schedule_verify` 恒定 46/318 失败（1,806 次）
- **结论**：**采纳**
- **理由**：核查 `src/provider/fixture-mapper.ts:306-320`、`src/domain/config.ts:262-288,459` 与 `src/application/provider-status-sync.ts:173-203` 完全吻合：
  1. `champions_league` 配置 `round_max: 17, is_cup: false`，`tryParseProviderRoundId` 用 `/(\d{1,2})$/` 截取末两位并与 `round_max` 比较，`636→36`、`27/28/29` 均 > 17 返回 `null`，在 `hasScheduleAuthority`（包含 `bsd`）下触发 `entityFailed = true`（`PROVIDER_DATA_INVALID`）。
  2. `LEVEL_ELIGIBLE_LEAGUES`（`src/domain/config.ts:459`）与 `leagueSeasonFormat`（`src/domain/config.ts:461-477`）均依赖 `!league.is_cup`，确实不能直接把欧冠改成 `is_cup: true`。
  3. `src/provider/bsd-adapter.ts:76` 已采用 `supported?.is_cup === true || league.league_id === "champions_league"` 的特判模式，报告给出的“不改 `is_cup`、在 mapper 层特判”方向与现有代码风格一致。
  4. `src/application/provider-status-sync.ts:177` 的 `recordImmutableRoundConflict` 确实同样直接调用 `tryParseProviderRoundId(fixture.round, league.round_max)`，必须同步。
- **建议改法**：见下节 R1（需额外补上 `share-card.ts` 兼容说明，见 §9 问题 3）。

### E3：`UNEXPECTED_PROVIDER_STATUS` — BSD `unresolved` 未识别（209 次）
- **结论**：**采纳**
- **理由**：核查 `src/provider/bsd-adapter.ts:32-33`（`case "unresolved": return "UNRESOLVED";`）与 `src/provider/status.ts:23-56`（`STATUS_MAP` 无 `"UNRESOLVED"` 键，`mapProviderStatus` 返回 `{ kind: "unexpected", raw: "UNRESOLVED" }`）及 `src/provider/fixture-mapper.ts:377-383`（设 `blocking: true` 与 `entityFailed = true`），根因链完全成立。
- **建议改法**：见下节 R2。

### E4：`serie_a` 状态冲突导致每轮阻塞告警（38 次）
- **结论**：**采纳（需补充一条漏记的放大链路）**
- **理由**：核查 `src/application/provider-status-sync.ts:327-350` 与 `src/application/settlement-health.ts:105-107`，根因链成立。但报告遗漏了一个关键事实：在 `src/application/provider-sync-job.ts:208-212` 中，`isFailed(outcome)` 同时匹配 `outcome.kind === "failed" || outcome.kind === "conflict"`。实查 `/var/log/football/periodic.log`（第 156–157 行、第 367–369 行），`serie_a` 的这 1 条 `PROVIDER_STATE_CONFLICT` **同样导致 `full_schedule_verify:serie_a` 每 15 分钟进入 `deferred`（`retry_attempt=0..4`）→ `failed` 重试循环**，并非只产生 `settlement_health_alert` 告警。
- **建议改法**：见下节 R4 与 R3。

### E5：BSD 本地预算拒绝 `minute_limit`（8 次 + `skipped_budget` 3 次）
- **结论**：**待定（根因定位需修正）**
- **理由**：核查 `src/provider/budget.ts:24-31,253-263` 与 `src/application/provider-sync-job.ts:214-217,481-515`：
  1. `minute_limit` 抛出的是 `ProviderBudgetDeferredError`（继承 `ProviderBudgetDeniedError`），其 `isRetryableLoaderError` 返回 `true`，正常情况会在 `ProviderFixtureSyncJobService.executeHeldByCaller` 内转成 `deferred`。
  2. 实查 `/var/log/football/periodic.log`（第 596–611 行）：同一 tick 内 `coppa_italia` 的 `minute_limit` 确实记为 `deferred`（`retry_attempt=3, last_error_code="PROVIDER_BUDGET_DENIED"`），而紧随其后的 `serie_a` 之所以记为 `failed`（`reason: "exception"`），是因为 `serie_a` 此前因 E4 冲突已耗尽 `retry_attempt`（`nextRetryDelayMinutes(retryAttempt) === null`），触发 `provider-sync-job.ts:486` 抛出 `DomainError("PROVIDER_RETRY_EXHAUSTED")`，被 `scheduled-jobs.ts:728` 的 `catch` 捕获为 `failed`。
  3. 也就是说，**并非 `scheduled-jobs.ts` 对 `ProviderBudgetDeferredError` 判定不一致，而是 `ProviderFixtureSyncJobService` 在重试耗尽时把 `ProviderBudgetDeferredError` 升级成了 `PROVIDER_RETRY_EXHAUSTED` 异常**。
- **建议改法**：见下节 R5。

### E6 / E7 / E8
- **结论**：**采纳**
- **理由**：`periodic.log` 与 `gateway.log` 日志计数与报告一致，E6 已在未提交改动中处理，E7/E8 暂不改符合本轮收敛边界。

---

## 二、§6 修复清单 R1–R5 逐条评审

### R1（P0）：欧冠轮次编码不再套用联赛 `round_max`
- **结论**：**采纳**
- **理由**：
  1. 抽取公共 `resolveProviderRoundId(league, round)` 给 `fixture-mapper.ts` 和 `provider-status-sync.ts` 共用，符合单源原则，不改 `is_cup` / `round_max` / `LEVEL_ELIGIBLE_LEAGUES`。
  2. **副作用/风险提醒**：`cupRoundId("636")` 会返回 `"636"`（见 `fixture-mapper.ts:83-93`：`^\d{1,2}$` 不匹配 `636`，走小写规范化分支得 `"636"`），而 `src/application/share-card.ts:97,118` 存在硬编码校验 `ROUND_ID_PATTERN = /^\d{2}$/`，若后续为欧冠淘汰赛生成分享卡会触发 `422 VALIDATION_ERROR`；其他模块（`match-identity.ts`、`match-query.ts`、`league-season-status.ts`）无两位数限制。
- **建议改法**：按报告方案实施 `resolveProviderRoundId`；`share-card.ts` 的 `ROUND_ID_PATTERN` 暂可单列待办（若近期不开放欧冠 `636` 轮分享卡则不阻塞本轮）。

### R2（P0）：`unresolved` 状态改为非阻塞
- **结论**：**采纳（需注意映射值对赛程的副作用）**
- **理由**：在 `src/provider/bsd-adapter.ts:32-33` 将 `unresolved` 映射为 `"TBD"`，改动仅 1 行，复用既有 `STATUS_MAP["TBD"]`（`scheduled`, `kickoffConfirmed: false`），不改白名单与领域状态，风险最小。
- **副作用/风险**：如报告待确认点所述，这 5 场已过开球时间 2–4 个月的资格赛若保留为 `scheduled`，会被 `stale_recovery`（`src/infrastructure/active-window-query.ts:93-104`：扫所有 `kickoff_at <= now - 6h` 且 `status in (scheduled, live)` 的场次）每 60 分钟持续捞出重试，直到被人工或规则终结。
- **建议改法**：先按 R2 将 `unresolved` 映射为 `"TBD"` 止血；关于超期幽灵赛程的清理策略见下文 §9 问题 1。

### R3（P0）：单条 fixture 失败不再拖垮整批 job
- **结论**：**反对原方案 A（不改 schema 写 `completed_with_failures` 不可行），建议采纳更小改动的方案 C（复用现有 `suppressEntityOnlyBackoff` 模式）**
- **理由**：
  1. **原方案 A 存在事实错误**：核查 `src/domain/enums.ts:207-214`，`SyncJobStatus` 枚举只有 `"running" | "success" | "failed" | "deferred"`，没有 `"completed_with_failures"`；若新增状态值需改 domain enum、可能波及 `sync_logs` 查询/前端展示。
  2. **原方案 B（重试次数改 1）**：改动 `SYNC_RETRY_V1` 会影响所有同步任务，且每次仍会多跑 1 轮无效重试，不是最小改动。
  3. **更小改动**：`src/application/provider-sync-job.ts:575-584` 已经存在 `suppressEntityOnlyBackoff` 机制（目前仅对 `LiveMatch` / `PostFinishVerify` 在 `leagueId === undefined && nonEntityFailed === 0` 时跳过 `deferred` 退避，直接落 `SyncJobStatus.Failed` 并返回 `kind: "completed"`）。更值得注意的是，即便落了 `SyncJobStatus.Failed`，`isStillDue`（`provider-sync-job.ts:383-385`）也会按 `Math.min(dueIntervalMs, exhaustedRetryMinutes * 60_000)` **每 60 分钟重跑一次**，而不是每 15 分钟重跑。
- **建议改法**：
  - 将 `full_schedule_verify`（以及按联赛拆分的 `leagueId !== undefined` 场景）中“单条 fixture 校验失败/冲突，但 `items_read > 0` 且本批其余场次已正常处理”的情况，直接走 `suppressEntityOnlyBackoff = true`（不写 `deferred`，不触发 15 分钟整批退避重跑）；
  - 或者进一步在 `full_schedule_verify` 对**已知非阻塞/单条异常**保留 `SyncJobStatus.Success`（或保持 `Failed` 走 60 分钟冷却，至少比 15 分钟退避减少 75% 无效拉取），同时完整保留 `items_failed`、`failure_diagnostics` 与 anomaly 记录。

### R4（P1）：状态冲突告警一次性化
- **结论**：**待定（代码落点与去重方式需修正，否则在 `periodic` 模式下不生效）**
- **理由**：
  1. **快照跳过顺序问题**：在 `src/application/provider-status-sync.ts:328-343`，`saveSnapshot` 在 `persistAnomalyInTransaction` **之前**调用。若要做到“同一 `anomaly_key` 已 open 且 `details` 未变化时不重复写快照”，需要调整为先查/先持久化 anomaly（或复用 `mapperFailureSnapshotThrottle` 思路），仅在新建或 `details` 变更时写 `provider_conflict` 快照。
  2. **告警时间窗去重失效风险**：`settlement_health_alert` 在 `src/jobs/tick.ts:279` 输出。由于 `football-periodic.timer` 是定时触发（非常驻进程），**如果 6 小时去重只做在进程内存中，每次 timer 启动都会重置，无法达到去重效果**；若写入 `sched_state` 持久化去重，又增加了状态字段复杂度。
  3. **更本质的问题**：对于 E4 这种已确认“本地正确”或“provider 永久卡死”的冲突，若把 anomaly 保持为 `open + blocking=true`，即使隐藏了告警，`open_blocking_anomalies=1` 仍长期挂在健康摘要里，且 `serie_a` 仍会每轮报 `outcome: "conflict"`。
- **建议改法**：
  1. 快照降噪：在 `provider-status-sync.ts` 中，`persistAnomalyInTransaction` 若发现已存在 `open` 且 `details` 一致的 anomaly，可返回标记或由调用方跳过 `saveSnapshot`；`persistAnomalyInTransaction` 仍保留 `occurrence_count + 1` 和 `last_seen_at` 更新。
  2. 告警去重：若需 6 小时时间窗去重，必须把 `last_alerted_at` 持久化到 `sched_state`（或按 `anomaly_id + last_seen_at / details` 变更触发）；否则建议优先解决 E4 个案本身的裁决（见 §9 问题 4）。

### R5（P2）：BSD 预算拒绝的 job 状态一致性
- **结论**：**待定（需按实际根因调整改法）**
- **理由**：如上文 E5 核查所示，`ProviderBudgetDeferredError` 本身在 `provider-sync-job.ts` 已走 `deferred`，`serie_a` 报 `failed` 是因为先前的 `PROVIDER_FIXTURE_FAILED` 耗尽了 `priorRetryAttempt`，导致 `minute_limit` 撞上了 `nextRetryDelayMinutes(retryAttempt) === null` → 抛 `PROVIDER_RETRY_EXHAUSTED` → `scheduled-jobs.ts:728` 记为 `failed`。
- **建议改法**：在 `src/application/provider-sync-job.ts:483-490` 中，对 `error instanceof ProviderBudgetDeferredError` 不计入 `PROVIDER_RETRY_EXHAUSTED` 熔断（或直接使用 `error.retry_at` 写 `deferred`，不因前序业务失败次数耗尽而把限流转成 `failed`）；或在解决 E2/E3/E4 后重试不再叠加，`minute_limit` 自然不再触发耗尽。

---

## 三、§9 的 5 个问题明确回答

1. **R2 语义：超期 `TBD`（原 `unresolved`）是否由 `stale_recovery` 自动转 `cancelled`？**
   - **当前现状**：核查 `src/application/provider-stale-recovery.ts` 与 `src/infrastructure/active-window-query.ts:93-104`，`stale_recovery` 目前**没有**“kickoff 过 N 天仍 scheduled 自动转 cancelled”的逻辑，它只负责在 `kickoff_at <= now - 6h` 时持续向主/副源拉取最新状态。
   - **建议**：**不要**在 `bsd-adapter.ts` 把 `unresolved` 直接映射成 `cancelled`（会误杀未来真正未定开球时间的赛程）。建议先按 R2 映射为 `TBD` 让 `full_schedule_verify` 建档通过；若这 5 场已过开球 2–4 个月的历史资格赛持续被 `stale_recovery` 扫描，应由人工/一次性脚本核实后标记 `cancelled`（或后续单独给 `stale_recovery` 增加“开球超 30 天且无变更的 cup 资格赛自动转 `cancelled`”规则，不建议混入本轮热修）。

2. **R3 方案选择：A（`completed_with_failures`）还是 B（只重试 1 次）？**
   - **结论**：**两者都不推荐直接照搬**。`SyncJobStatus` 无 `completed_with_failures`，方案 A 改动面超出预期；方案 B 仍会多跑 1 轮。建议采用**复用 `provider-sync-job.ts:575` 的 `suppressEntityOnlyBackoff` 机制**（不走 15 分钟 `deferred` 退避，直接结束本轮并完整保留 `items_failed`、`failure_diagnostics` 和 anomaly）。

3. **R1 的 `round_id` 语义：是否有隐含“必须是两位数字”的假设？**
   - **核查结果**：**有一处明确的硬编码假设**——`src/application/share-card.ts:97,118` 定义了 `ROUND_ID_PATTERN = /^\d{2}$/`，并会在参数校验时抛出 `"round_id 必须是两位数字串"`。此外，`findByLeagueSeasonRound`（仅 `share-card.ts` 与测试使用）、`match-identity.ts`（`roundIdMatches` 已兼容非纯数字字符串）、`match-query.ts`、`league-season-status.ts` 均**没有**两位数限制。
   - **结论**：欧冠淘汰赛用 `636/27/28/29` 不影响赛程入库、预测、结算与榜单；仅影响分享卡按 `round_id="636"` 查询时被 `share-card.ts` 拦截，可评估是否在后续放宽 `share-card.ts` 校验。

4. **E4 裁决权：`serie_a / match 721fc611`（2026-02-01）本地 `cancelled` vs provider `NS` 哪边可信？**
   - **判断**：从时间维度（`kickoff 2026-02-01` 已过去近 10 个月，而当前时间为 2026-12-04）和业务常识看，**本地 `cancelled` 更可信，provider `NS` 属于上游脏数据**（不可能存在一场 10 个月前开球的意甲比赛至今仍处于 `NS` 未开始）。
   - **建议处置**：不应修改本地终态，而应核实该场次是否已由管理员或历史逻辑标记为 `cancelled`（或存在同名改期场次取代它）；若是上游长期脏数据，在保留终态保护的前提下，可对该条 `anomaly` 做人工 `resolved` 或在 R4 中对“本地终态且开球已远超窗口”的冲突降级为非阻塞（`blocking: false`）。

5. **R5 是否值得做？**
   - **结论**：**本轮可不做独立改动，或仅在 `provider-sync-job.ts:483` 做 2 行防御**。因为 `minute_limit` 本质是被 E2/E3/E4 的 15 分钟全量重跑放大挤爆的（一次 `full_schedule_verify` 周期 tick 耗时已达 87s–106s，`db_ops.read` 达 1.3w–3.4w）；R1–R3 落地后重跑消失，`minute_limit` 频次会自然归零。

---

## 四、遗漏的高频事件与修复/验收风险补充

1. **漏记的放大源：`serie_a` 同样每 15 分钟重跑 `full_schedule_verify`**
   - **实证**：`periodic.log` 显示 `serie_a` 因 E4 的 `outcome: "conflict"` 在 `provider-sync-job.ts:210` 被计入 `isFailed`，每 15 分钟触发 `deferred -> failed` 全量重跑（380 场），且每次写入大量 `football_prod_provider_snaps`（单 tick 写入峰值 `3,177` 条、`db_ops.read` 峰值 `34,760`、tick 耗时 `87s–106s`）。仅修 R1/R2 而不处理 R3/E4，`serie_a` 仍会继续空转。

2. **`periodic.log` 中另两类高频事件未提及**
   - `provider_fixture_ignored`（`periodic.log` 92 条 + 轮转 23 条，且被 `log_suppressed` 折叠了 90+73 条）：均为 BSD 返回非常规阶段（`final` / `league-phase`）被 `bsd-adapter.ts:73-78` 正常过滤，属预期行为，但提示日志量较大。
   - `log_suppressed`（`periodic.log` 35 条 + `worker.log` 16 条）：说明工作区未提交的日志去重补丁已在当前运行进程或部分日志中生效，评审/验收计数时需注意实际原始事件数可能高于日志行数。

3. **§8.2 验收命令无效项**：
   - `grep -c 'PROVIDER_RETRY_EXHAUSTED' /var/log/football/periodic.log` 当前及修复前在 `periodic.log` 中均返回 `0`（因为 `scheduled-jobs.ts:731` 只记录 `outcome: "failed"`，未把 `PROVIDER_RETRY_EXHAUSTED` 错误码打进 `periodic.log` 文本，该错误码只写入了 `football_prod_sync_logs.last_error_code`）。建议验收改为查询 `football_prod_sync_logs` 表中的 `last_error_code` 与 `status`。

4. **代码冲突提醒（与 19 个未提交文件）**：
   - 核查 `git status`：主工作区已有 `src/jobs/tick.ts`、`src/domain/league-season-status.ts` 等 19 个未修改提交的文件。后续实施 R4 若动到 `src/jobs/tick.ts`，务必在当前未提交基线上增量修改，严禁覆盖或回退既有 5D/日志治理改动。
