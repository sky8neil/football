# 历史比赛冻结兜底与定时同步异常治理开发方案（v1.0）

- **日期**：2026-12-11
- **基线代码**：`/home/football`（`main`，`c7ad805`）
- **关联文档**：
  - [`FULL_CHAIN_MONITOR_INVESTIGATION__2026-12-09.md`](FULL_CHAIN_MONITOR_INVESTIGATION__2026-12-09.md)
  - [`NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md`](NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md)
  - [`MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md`](MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md)
- **适用范围**：后端同步与调度链路（`src/`）+ 一次性生产存量异常清理脚本；**小程序前端零改动、公开 API 合同无破坏性变更**。

---

## 一、背景与现状（2026-12-11 巡检事实）

2026-12-09 15:44 CST 部署 commit `57fcbf7`（修复 P0-P2 全链路监控问题）后，网关（`football-gateway.service`）与实时 Worker（`football-worker.service`）运行稳定，但定时任务 `football-periodic.timer` 自 12-10 起持续触发 `settlement_health_alert` 告警，且日志体积异常膨胀（`periodic.log` 单日超 640KB）。

经只读核查 `/var/log/football/*.log` 与 `football_prod` 生产库，确认存在 **4 项异常**：

| 编号 | 优先级 | 现象（实测数据） | 根因定位 |
|---|---|---|---|
| **I-1** | **P0（回归）** | `open_blocking_anomalies` 飙升至 45，其中 **42 条**为 `INVALID_FINAL_SCORE`（`blocking: true`），全部落在**早已 `finished + settled`** 的历史杯赛/欧冠（`efl_cup`: 16、`copa_del_rey`: 9、`fa_cup`: 5、`coppa_italia`: 5、`coupe_de_france`: 3、`champions_league`: 2、`dfb_pokal`: 2）；每日产生 **559~615 条** `provider_fixture_failure`，7 个赛事 `full_schedule_verify` 每小时 `items_failed` | `57fcbf7` 在 `src/provider/bsd-adapter.ts:149-163` 中将 BSD 缺失 `extra_time_score` 的 `AET/PEN` 比赛 `score.fulltime` 置 `null`；`src/provider/fixture-mapper.ts:418-437` 判为 `entityFailed + InvalidFinalScore`；`src/application/provider-fixture-sync.ts:139-210` 的 `persistMapperFailure` **未跳过已结算/历史终态比赛**，每小时全量核对把历史已结算比赛重新打上阻塞异常 |
| **I-2** | **P0** | 1 场国王杯历史延期比赛 `15740181-252d-4b48-9b17-78f1e83df1c4`（CD Alcoyano vs Mallorca，10-28 原定 / 11-18 补赛，`predictions = 0`）卡在 `finished / waiting` 超 **27 小时（1635 分钟）**，挂有 3 条阻塞异常（`INVALID_FINAL_SCORE`、`FINISHED_NO_SCORE`、`PROVIDER_STATE_CONFLICT`），触发 `worker.log` `post_finish_verify` 冲突及每日 26 次冲突日志 | 库内该对阵存在 3 条关联记录，且补赛 `754ff392`（BSD `654041`，`AET`）的 `superseded_by` 倒置指向了已延期原场次 `15740181`（BSD `606004`，`PST`）。12-10 全量同步拉到 `654041` 触发 `persistMapperFailure` 将 `15740181` 强推为 `finished / waiting`（无比分）→ 20 分钟后开 `FINISHED_NO_SCORE`；同时 `606004` 持续报 `PST`，与 `finished` 冲突持续开 `PROVIDER_STATE_CONFLICT` |
| **I-3** | **P1（复发）** | `periodic.log` 持续报 `provider_team_sync_league_failed: provider budget denied: minute_limit`（集中在 `fa_cup`、`coppa_italia`、`champions_league`、`chinese_super_league`） | 此前 `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md` E5 已发现但未做错峰限流。本次 I-1 导致 7 个 BSD 联赛每小时同时到期重试，在同一 periodic tick 内打穿分钟级配额 |
| **I-4** | **P2（已知）** | `daily_consistency_mismatch` 每日报 12 处差异 | 4 个早期手工灌入的演示/种子账号（`0a000000-...-0001..0004`）及关联 W48 排名缓存不一致（见 12-09 报告 P0-3），不影响真实用户账目 |

---

## 二、核心架构兜底：历史比赛冻结机制（Historical Match Freeze）

### 2.1 设计目标（业务铁律）

> **原则**：任何早于安全冻结线的历史比赛，在**无显式特殊说明**的情况下，自动同步与全量核对任务一律按已完赛/已归档封存处理，**不得因后续新规则上线而重新核对、改写状态、或新开阻塞异常**。

未来无论再次升级比分口径、状态机校验、数据源切换或异常判定规则，只要未显式开启历史重核，历史比赛都不会被“翻旧账”炸出告警。

### 2.2 冻结线定义（为什么采用 48 小时缓冲 + 可选绝对截止线）

欧洲赛事常在 UTC 深夜 / 北京时间凌晨开球并跨自然日完赛，且完赛后还需经历 **5~10 分钟结算冷却 + 1 小时赛后复核（`one_hour_recheck`）**。若直接按自然日 `00:00` 机械截断，可能误伤昨夜刚踢完、尚未完成结算或 1 小时复核的比赛。

因此冻结线采用 **双边界取安全值**：

1. **动态滚动冻结线（默认）**：
   - `rollingFreezeBefore = serverNow - HISTORICAL_FREEZE_BUFFER_HOURS * 3600_000`
   - `HISTORICAL_FREEZE_BUFFER_HOURS` 默认 **`48` 小时**（支持环境变量 `FOOTBALL_HISTORICAL_FREEZE_BUFFER_HOURS` 配置，合法范围 `12 ~ 168` 小时）。
2. **绝对日期冻结线（可选显式钉死）**：
   - 支持环境变量 `FOOTBALL_HISTORY_FREEZE_BEFORE`（ISO 8601 时间戳，如 `2026-12-11T00:00:00.000Z`）。
   - 当某次大版本上线了破坏性规则变更时，运维可显式配置该日期；未配置时不生效。
3. **生效冻结线**：
   - 若仅启用默认模式：`freezeBefore = rollingFreezeBefore`。
   - 若同时配置 `FOOTBALL_HISTORY_FREEZE_BEFORE`：`freezeBefore = max(rollingFreezeBefore, configuredFreezeBefore)`（但为了不误伤刚开赛的实时比赛，**对 `kickoff_at > serverNow - 12h` 的比赛永远不触发历史冻结**）。

### 2.3 分场景判定矩阵（无显式重核开关时）

| 场景 | 比赛状态 / 条件 | 是否触发冻结 | 同步行为 | 返回值（`ProviderFixtureSyncOutcome`） |
|---|---|---|---|---|
| **S1：已完结终态** | 库内存在有效比赛，且 `match_status` 为 `finished`（含 `result_version > 0` 或 `settlement_status ∈ {settled, voided}`），或 `match_status ∈ {cancelled, abandoned}`，且 `kickoff_at < freezeBefore`（或 `settled_at < serverNow - 24h`） | **是（永久封存）** | 跳过所有 mapper/status/result 校验；**不写快照错误、不开异常、不改状态** | `{ kind: "unchanged", match_id, match_status, ignored: true }` |
| **S2：已结算但仍在 48h 内 + mapper 缺失加时分** | `match_status === "finished" && result_version > 0 && settlement_status === "settled"`，且 `persistMapperFailure` 仅因 `INVALID_FINAL_SCORE`（BSD `AET/PEN`）失败 | **是（终态保护）** | 仅保留节流诊断快照（可选），**不开阻塞异常、不计 `failed`** | `{ kind: "unchanged", match_id, match_status: Finished, ignored: true }` |
| **S3：历史遗留未结算且 0 预测** | 库内存在比赛，`kickoff_at < freezeBefore`，尚未 `settled/voided`，且 **`predictions` 计数为 0**（仅在 `full_schedule_verify` / `future_schedule` 等批量核对任务中生效） | **是（按已归档忽略）** | 不再触发 `INVALID_FINAL_SCORE` / `PROVIDER_STATE_CONFLICT`，**禁止将历史未结算场次强行推进为 `finished / waiting`** | `{ kind: "unchanged", match_id, match_status, ignored: true }` |
| **S4：历史未结算但有真实用户预测** | 库内存在比赛，`kickoff_at < freezeBefore`，`settlement_status ∉ {settled, voided}`，且 **`predictions > 0`** | **否（保留人工兜底）** | 正常走原同步与异常链路，确保真实用户下注绝不静默漏结算 | 原逻辑 |
| **S5：上游新出现/未建档的历史赛程** | 库内无映射（`mapping === null`），但上游 fixture 的 `kickoff_at < freezeBefore` | **是（源头跳过）** | 不建新比赛、不报 `INVALID_FINAL_SCORE`、不污染 `full_schedule_verify` 失败数 | `{ kind: "skipped", match_id: null, reason: "historical_match_frozen", provider_match_id }` |
| **S6：实时/近 48h 比赛** | `kickoff_at >= freezeBefore`（含所有即将开赛、进行中、刚完赛待结算、1 小时复核中的比赛） | **否** | 100% 走现有实时/确认/AET 守卫/结算/1h 复核链路 | 原逻辑 |

> **关键不变量**：
> - `isFailed(outcome)`（`src/application/provider-sync-job.ts:208-212`）仅匹配 `failed | conflict`，因此 `unchanged (ignored: true)` 和 `skipped` 均**不会**导致 `full_schedule_verify` 失败或触发 1 小时重试循环。
> - `S3` 检查 `predictions === 0` 时，优先只对 `kickoff_at < freezeBefore && settlement_status ∉ {settled, voided}` 的极少数历史滞留记录查询一次 `predictions` 存在性（99.9% 的历史比赛在 `S1` 阶段已直接放行，**零额外 DB 查询开销**）。

### 2.4 “特殊说明”显式放行入口（Override 机制）

所有后台自动任务默认 `allowHistoricalReverify = false`。仅以下场景显式放行：

1. **管理后台人工操作**：管理员在 `/admin` 执行「赛果修正」「手动接管」「重试结算」「重算榜单」走独立管理服务，不经过定时批量同步冻结拦截，天然可用。
2. **代码/任务显式传参**：`ProviderFixtureSyncService.applyFixture(..., options)` 新增：
   ```ts
   export interface ApplyFixtureOptions {
     jobType?: SyncJobType;
     enforce_kickoff_gate?: boolean;
     /** 显式特殊说明：允许对早于冻结线的历史比赛执行重新核对（默认 false） */
     allowHistoricalReverify?: boolean;
     /** 可选：仅放行指定的 match_id 集合 */
     reverifyMatchIds?: ReadonlySet<string>;
   }
   ```
3. **运维 CLI 显式触发**：后续如需对某历史区间做定向回刷，可通过运维脚本显式传入 `--allow-historical-reverify` 或 `--match-ids=<id1,id2>`，并强制输出审计日志 `historical_reverify_override`。

---

## 三、代码改造详细设计

### 模块 A：历史冻结策略模块（新增）

- **新建文件**：`src/domain/historical-match-freeze.ts`
- **职责**：纯函数，零外部依赖，便于单测全覆盖。
- **核心导出**：
  ```ts
  export const DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS = 48;
  export const MIN_LIVE_PROTECTION_HOURS = 12;

  export interface HistoricalFreezePolicy {
    /** 默认 48h */
    bufferHours: number;
    /** 可选绝对截止时间（来自 FOOTBALL_HISTORY_FREEZE_BEFORE） */
    explicitFreezeBefore: Date | null;
  }

  /** 从环境变量解析冻结策略（非法值 fail-closed 回退默认值并打告警） */
  export function resolveHistoricalFreezePolicy(env: NodeJS.ProcessEnv = process.env): HistoricalFreezePolicy;

  /** 计算当前 serverNow 下的有效冻结截止时间（受 12h 实时保护下限约束） */
  export function computeEffectiveFreezeBefore(serverNow: Date, policy: HistoricalFreezePolicy): Date;

  /** 判断某比赛/fixture 开球时间是否早于冻结线 */
  export function isKickoffBeforeFreezeLine(kickoffAt: Date | null, serverNow: Date, policy: HistoricalFreezePolicy): boolean;

  /** 判断库内比赛是否处于“已终结可永久封存”状态（S1） */
  export function isTerminalMatchFrozen(match: Pick<Match, "match_status" | "settlement_status" | "result_version" | "kickoff_at" | "settled_at">, serverNow: Date, policy: HistoricalFreezePolicy): boolean;
  ```
- **环境变量模板更新**：在 [`ops/vps/football.env.example`](../ops/vps/football.env.example) 补充注释说明 `FOOTBALL_HISTORICAL_FREEZE_BUFFER_HOURS` 与 `FOOTBALL_HISTORY_FREEZE_BEFORE`（均可选，不配即生效默认 48 小时冻结线）。

### 模块 B：同步入口与失败落库拦截（核心修复 I-1 & 预防 I-2）

- **修改文件**：[`src/application/provider-fixture-sync.ts`](../src/application/provider-fixture-sync.ts)
- **改动点 1 — 扩展 `ProviderFixtureSkipped` 原因枚举（L67-76）**：
  - 增加 `"historical_match_frozen"`。
- **改动点 2 — `applyFixture` 前置冻结守卫（L404-438）**：
  - 在调用 `normalizeFixture` 之后、进入 `persistMapperFailure` 或状态/赛果更新**之前**：
  - 若 `options?.allowHistoricalReverify !== true` 且 `matchId` 不在 `options?.reverifyMatchIds` 中：
    1. 先尝试通过 `matchProviderMappings.findByProviderAndExternalId(provider, providerMatchId)` + `resolveEffectiveMatch` 查找既有比赛 `existingMatch`（注意：仅当 `normalized.entityFailed` 或 `kickoffAt < freezeBefore` 时才提前查库，避免对正常实时比赛增加额外读操作）。
    2. **命中 S1（终态封存）**：`existingMatch !== null && isTerminalMatchFrozen(existingMatch, serverNow, this.freezePolicy)` → 直接返回 `{ kind: "unchanged", match_id: existingMatch.match_id, match_status: existingMatch.match_status, ignored: true }`，**不再调用 `persistMapperFailure`、`evaluateAfterFixture`、`statusSync` 或 `resultSync`**。
    3. **命中 S3（历史滞留且 0 预测）**：当 `options?.jobType === SyncJobType.FullScheduleVerify || options?.jobType === SyncJobType.FutureSchedule` 且 `existingMatch !== null && isKickoffBeforeFreezeLine(existingMatch.kickoff_at, serverNow, this.freezePolicy)` 且未处于终态结算时，检查该场是否存在用户预测（`hasMatchPredictions(repo, existingMatch.match_id)`）：
       - 若为 `false`（0 预测）→ 直接返回 `{ kind: "unchanged", match_id: existingMatch.match_id, match_status: existingMatch.match_status, ignored: true }`，不新开异常、不推进 `waiting`。
       - 若为 `true`（有真实预测）→ 放行原有链路（命中 S4），继续暴露告警由人工兜底。
    4. **命中 S5（未建档历史赛程）**：`existingMatch === null` 且 `isKickoffBeforeFreezeLine(normalized.fixture.kickoffAt, serverNow, this.freezePolicy)` → 直接返回 `{ kind: "skipped", match_id: null, reason: "historical_match_frozen", provider_match_id: normalized.fixture.providerMatchId }`。
- **改动点 3 — `persistMapperFailure` 终态兜底保护（L180-243）**：
  - 作为双保险（即使在 48h 缓冲窗口内，只要比赛已经 `match_status === MatchStatus.Finished && result_version > 0 && settlement_status === SettlementStatus.Settled`）：
    - 若 `uniqueAnomalies` 全部为 `InvalidFinalScore`（BSD `AET/PEN` 缺 `extra_time_score`），禁止新开/更新 `blocking: true` 异常，返回 `{ kind: "unchanged", match_id: match.match_id, match_status: match.match_status, ignored: true }`（同步调整 `persistMapperFailure` 返回类型为 `ProviderFixtureFailure | ProviderFixtureIgnored`）。
  - 同时，在 `applyFixture` 调用 `this.evaluateAfterFixture` 前，若 `outcome.kind === "unchanged" && outcome.ignored === true`，直接返回，不再重复触发异常重评。

### 模块 C：`full_schedule_verify` 错峰节流（根治 I-3）

- **修改文件**：[`src/runtime/scheduled-jobs.ts`](../src/runtime/scheduled-jobs.ts)（`planDueProviderJobs`，L247-263）
- **改造逻辑**：
  1. 新增常量与可选环境变量：`FOOTBALL_FULL_SCHEDULE_VERIFY_MAX_LEAGUES_PER_TICK`（默认值 **`3`**，合法范围 `1 ~ 12`）。
  2. 在 `planDueProviderJobs` 处理 `SyncJobType.FullScheduleVerify` 时：
     - `dueLeagues` 返回的到期联赛列表按最久未同步顺序排列；
     - 本 tick 仅对前 `maxLeaguesPerTick` 个联赛下发 `action: "run"`；
     - 其余到期联赛下发 `action: "skip", reason: "tick_league_cap_deferred"`（顺延至下一个 15 分钟 periodic tick 自动执行）。
  3. 效果：即便 7~12 个联赛同时到期，也只会分散到 3~4 个 15 分钟 tick 内平滑完成，单分钟内 BSD 请求数严格控制在 `minute_limit` 以内，不再触发 `provider budget denied: minute_limit`。

### 模块 D：一次性生产存量数据清理脚本（消除当前 45 条告警与卡死场次）

- **新建脚本**：`scripts/remediate-historical-anomalies-20261211.mjs`
- **安全规范**：
  - 默认 **`--dry-run`**（仅只读打印待变更清单），必须显式传入 `--apply` 才执行写入；
  - 所有写入包裹在 PostgreSQL 事务中，且记录清晰 `resolution` 与操作时间，支持幂等重跑。
- **执行内容（两步）**：
  1. **清理 42 条已结算历史比赛的 `INVALID_FINAL_SCORE` 阻塞异常**：
     - 筛选条件：`anomalies.status = 'open' AND anomalies.blocking = true AND anomalies.type = 'INVALID_FINAL_SCORE'`，且关联 `matches.match_status = 'finished' AND matches.settlement_status = 'settled' AND matches.result_version > 0`。
     - 动作：更新为 `status = 'resolved'`, `resolved_at = NOW()`, `resolution = 'auto_resolved_historical_settled_aet_pen'`。
  2. **处置卡死的国王杯比赛 `15740181-252d-4b48-9b17-78f1e83df1c4`**：
     - 前置断言：校验 `football_prod_predictions` 中 `match_id = '15740181-252d-4b48-9b17-78f1e83df1c4'` 记录数 **严格等于 `0`**（否则中止报错）。
     - 动作：
       - 将 `15740181` 的 `settlement_status` 从 `waiting` 置为 `voided`（历史延期脏合并且 0 预测，不再阻塞结算健康检查）；
       - 将 `15740181` 下的 3 条 `open` 阻塞异常（`INVALID_FINAL_SCORE`、`FINISHED_NO_SCORE`、`PROVIDER_STATE_CONFLICT`）统一标记为 `resolved`（`resolution = 'remediated_historical_postponed_zero_pred'`）；
       - 删除已延期作废的旧场次映射 `football_prod_match_src_map`（`provider = 'bsd' AND provider_match_id = '606004'`），彻底消除后续 `PST` vs `finished` 冲突。

### 模块 E（可选独立执行）：演示账号一致性差异清理（I-4）

- 延续 [`FULL_CHAIN_MONITOR_INVESTIGATION__2026-12-09.md`](FULL_CHAIN_MONITOR_INVESTIGATION__2026-12-09.md) P0-3 方案：
  - 确认 4 个演示账号（`0a000000-0000-4000-8000-000000000001..0004`）不再需要展示后，可在独立维护窗口移除或重建其统计与 `2026-W48` 榜单，使 `daily_consistency_mismatch` 归零。
  - 本项与同步链路修复解耦，**不阻塞模块 A~D 上线**。

---

## 四、测试矩阵与验收标准

### 4.1 自动化单元测试

| 测试文件 | 覆盖用例 |
|---|---|
| `src/domain/historical-match-freeze.test.ts`（新增） | 1) 默认 48h 冻结线判定；2) 显式 `FOOTBALL_HISTORY_FREEZE_BEFORE` 与 48h 取较晚值；3) 12h 实时保护下限防止误配置锁死正在踢的比赛；4) 终态比赛（`finished+settled`、`cancelled`、`abandoned`）判定；5) 非法环境变量安全回退 |
| `src/application/provider-fixture-sync.test.ts` | 1) 48h 前已结算 AET/PEN 比赛再次收到 BSD 缺 `extra_time_score` 数据 → 返回 `unchanged (ignored: true)`，不写 `INVALID_FINAL_SCORE`、不写 `failed`；2) 48h 内已结算比赛收到 `INVALID_FINAL_SCORE` → 终态保护同样不报阻塞异常；3) 48h 前未结算 + **0 预测** 历史比赛在 `full_schedule_verify` 中收到异常数据 → 静默跳过且**不推进 `finished/waiting`**；4) 48h 前未结算 + **有预测** 比赛 → 仍正常暴露异常；5) 未建档历史赛程 → 返回 `skipped (historical_match_frozen)`；6) 传 `allowHistoricalReverify: true` → 正常执行重核 |
| `src/runtime/scheduled-jobs.test.ts` | 1) 7 个联赛同时到期 `full_schedule_verify` 时，单 tick 仅下发 3 个 `run`，其余 4 个为 `skip (tick_league_cap_deferred)`；2) 环境变量覆盖上限值生效；3) `future_schedule` 不受非预期影响 |
| `scripts/remediate-historical-anomalies-20261211.test.mjs`（可选） | `--dry-run` 不修改数据；0 预测断言生效；幂等二次执行无副作用 |

### 4.2 上线部署与验证步骤

1. 本地全量校验：`npm run typecheck && npm test && npm run build`。
2. 备份受影响表（`football_prod_anomalies`、`football_prod_matches`、`football_prod_match_src_map`）。
3. 重启服务：`systemctl restart football-gateway.service football-worker.service`（`football-periodic.timer` 下个 15 分钟自动加载新 `dist/`）。
4. 先跑 `--dry-run` 核对清单，再执行 `--apply` 运行存量清理脚本。
5. 观察连续 **2~4 个 periodic tick（30~60 分钟）** 与 **2 小时全量核对周期**，验收指标：
   - `settlement_health`：`alert: false`，`open_blocking_anomalies: 0`，`finished_waiting_over_30m: 0`；
   - `periodic.log`：`INVALID_FINAL_SCORE` 报错数 = `0`，`PROVIDER_STATE_CONFLICT` 报错数 = `0`，`provider budget denied: minute_limit` = `0`；
   - `worker.log`：`post_finish_verify` 0 失败，近期正常开赛/完赛/结算链路不受影响。

### 4.3 回滚方案

- **代码回滚**：`git revert` 对应提交 → `npm run build` → `systemctl restart football-gateway.service football-worker.service`。
- **数据回滚**：本次清理仅涉及 42 条已结算历史比赛的告警状态与 1 场 0 预测历史延期脏记录，无任何用户账目/积分/预测变更；如需恢复可通过上线前表备份一键回退。

---

## 五、Code Review 记录（Commit `fae430f`）

- **审查对象**：worktree `/root/.local/share/opencode/worktree/0dd671/historical-freeze-sync-remediation`，提交 `fae430f`（基于 `c7ad805`）
- **总体评价**：核心思路与开发方案对齐，纯函数冻结策略（`historical-match-freeze.ts`）结构清晰、单测覆盖完整，存量清理脚本具备 `--dry-run` / `--allow-prod` / 事务保护。但审查发现 **2 项 P1 逻辑缺陷** 与 **3 项 P2 改进点**，建议修复后再合并上线。

### R1（P1 — 严重）：`full_schedule_verify` 错峰硬切片存在“前 3 失败导致其余联赛饥饿”风险

- **位置**：`src/runtime/scheduled-jobs.ts:284-301`（`planDueProviderJobs`）
- **问题**：
  1. `providerRegistry.dueLeagues()` 仅按 `last_success_at` 判断联赛是否到期，**不会过滤 `sync_logs` 中正处于 `failed_cooldown`（60 分钟）或 `deferred` 退避中的联赛**。
  2. 当前实现直接在 `planDueProviderJobs` 中做 `dueLeagues.slice(0, maxLeagues)`。一旦排在最前的 3 个联赛同步失败（其 `last_success_at` 不会更新），接下来的每个 15 分钟 tick 都会固定选中这 3 个联赛并因 `not_due_after_lock` 立刻跳过，**排在第 4~N 位的正常联赛会被持续甚至永久饥饿**。
  3. 顺延分支 `for (const _leagueId of dueLeagues.slice(maxLeagues))` 未携带 `league_id`，`timer_summary.skipped` 会输出多条相同的 `{ task: "full_schedule_verify", reason: "tick_league_cap_deferred" }`，难以排查具体被顺延的联赛。
- **解决方案**：
  1. 将单 tick 上限控制下沉至 `executeDueProviderJobDecisions`：对 `SyncJobType.FullScheduleVerify` 维护 `executedCount`，**仅在联赛实际触发执行（`ran / failed / deferred`，排除 `not_due_after_lock` 跳过）时递增计数**；当 `executedCount >= maxLeagues` 时，对剩余到期联赛直接记为 `{ task: "${jobType}:${leagueId}", reason: "tick_league_cap_deferred" }` 并跳过执行。
  2. 若需在 `planDueProviderJobs` 预览层保留上限展示，应先过滤掉处于 `failed_cooldown / deferred` 的联赛再切片，并在 `DueJobDecision` 的 `skip` 分支补齐可选 `league_id?: string`。
  3. 补充单测：构造前 3 个联赛处于 `not_due_after_lock`（跳过）+ 后 4 个联赛可执行的场景，断言第 4~6 个联赛正常执行、第 7 个被顺延且日志带明确 `league_id`。

### R2（P1 — 高危）：`resolveHistoricalFreezeOutcome` 存在 3 处边界漏判（合并场次特批失效 / 次级源误拦 / 损坏 `kickoffAt` 漏拦）

- **位置**：`src/application/provider-fixture-sync.ts:712-800`（`resolveHistoricalFreezeOutcome` & `isHistoricalReverifyAllowed`）
- **问题**：
  1. **`reverifyMatchIds` 未匹配合并后的生效 `match_id`**：L740 与 L799 仅判断了 `options.reverifyMatchIds.has(mapping.match_id)`，未判断 `resolveEffectiveMatch` 返回的 `existingMatch.match_id`。当运维按主展示/合并后的 `match_id` 指定重核时，被 `superseded_by` 指向它的上游映射会被误冻结。
  2. **S5 误拦非主源（secondary provider）未建映射的历史待结算比赛**：L748-757 在 `ensureCrossSourceMatchMapping` 之前执行，且未限定 `isScheduleAuthority`。若某场超过 48h 的比赛在库内已有主源记录且**存在真实用户预测待结算**，但尚未建立次级源（`5dollar` / `openfoot` / `sportapi`）的 `match_src_map`，次级源返回赛果时会被 S5 当作“未建档历史赛程”直接 `skipped`，导致无法参与交叉确认。
  3. **S3 仅用上游 `normalized.fixture.kickoffAt` 判定冻结线**：L772-776 中若上游发来损坏的 `kickoffAt = null`，即使库内 `existingMatch.kickoff_at` 早已早于冻结线，S3 也不会触发拦截。
- **解决方案**：
  1. 在 `resolveEffectiveMatch` 之后同时检查 `reverifyMatchIds.has(mapping.match_id) || reverifyMatchIds.has(existingMatch.match_id)`（`isHistoricalReverifyAllowed` 同步修正）。
  2. S5（`existingMatch === null` 时返回 `historical_match_frozen`）仅对 **`isScheduleAuthority === true`** 生效；次级源放行到 `ensureCrossSourceMatchMapping`，匹配到既有比赛后再按 S1/S3/S4 规则处理。
  3. S3 改为：当上游未将比赛改期至未来（`normalized.fixture.kickoffAt === null || kickoffBeforeFreeze`）**且** `isKickoffBeforeFreezeLine(existingMatch.kickoff_at, serverNow, this.freezePolicy)` 时生效。
  4. 补充对应 3 组单测覆盖上述场景。

### R3（P2 — 中等）：`persistMapperFailure` 的 S2 保护晚于 `provider_error` 快照写入

- **位置**：`src/application/provider-fixture-sync.ts:201-225`
- **问题**：S2（48h 内已结算比赛仅因 `INVALID_FINAL_SCORE` 失败时忽略）的判断写在 `tx.providerSnapshots.insert(snapshot)` 之后，导致已结算 AET/PEN 比赛仍会在节流窗口外写入 `event_type: "provider_error"` 快照，污染快照表并产生无用写入。
- **解决方案**：将 S2 判断提前到 `tx.providerSnapshots.insert(snapshot)` 之前，命中 S2 时直接返回 `ProviderFixtureIgnored`，不写错误快照。

### R4（P2 — 中等）：演示账号一致性脚本缺少并发结算检查与重建后对账复核

- **位置**：`scripts/remediate-demo-account-consistency-20261211.mjs:174-205`
- **问题**：
  1. 执行 `rebuildUserStats` / `rebuildPeriodRankings` 前，未校验库内是否存在 `settlement_status IN ('settling', 'correcting')` 的在途结算比赛（违反 12-09 报告 P0-3 §4 边界要求）。
  2. 重建后直接调用 `resolveOpenConsistencyAnomalies` 关闭**所有** `open` 的 `DailyConsistencyMismatch` 异常，未先运行 `DailyConsistencyService` 验证 `difference_count === 0`。若线上恰好混入其他真实用户的差异，会被一并掩盖。
- **解决方案**：
  1. `--apply` 前先查 `matches` 表，若存在 `settling` / `correcting` 场次则中止报错。
  2. 重建完成后调用 `DailyConsistencyService` 跑一次只读复核，仅当 `difference_count === 0` 时才关闭 `DailyConsistencyMismatch` 异常；若仍有剩余差异，打印差异清单并保留异常。

### R5（P2 — 低）：清理脚本幂等备份冗余与显式重核审计日志缺失

- **位置**：`scripts/remediate-historical-anomalies-20261211.mjs:165-173, 233-241`、`src/application/provider-fixture-sync.ts:726-743`
- **问题**：
  1. `remediate-historical-anomalies-20261211.mjs` 在 `15740181` 已被置为 `voided` 后二次 `--apply` 时，`plan.stuck_match !== null` 仍成立，会创建无意义的 `*_matches_freeze_bk_*` 空操作备份表；且 `predictions === 0` 断言仅在事务外查询，事务内未复查。
  2. 开发方案 §2.4 约定显式放行（`allowHistoricalReverify` / `reverifyMatchIds`）需输出 `historical_reverify_override` 审计日志，当前实现遗漏。
- **解决方案**：
  1. 仅当 `plan.stuck_match !== null && plan.stuck_match.settlement_status !== "voided"` 时才备份并更新 `matches`，并在事务 `BEGIN` 后复查 `predictions` 计数为 `0`。
  2. 在 `resolveHistoricalFreezeOutcome` 命中显式放行且原本会被冻结时，输出单行 JSON 审计日志 `{ event: "historical_reverify_override", provider, provider_match_id, match_id, reason }`。

