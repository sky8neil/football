# 后台 Web 管理台比赛状态手动控制与自动接管开发方案（v1.0）

> 文档状态：待开发实施  
> 更新日期：2026-12-03  
> 适用范围：后端服务（`src/`）与后台 Web 管理台（`admin/`）；**微信小程序前端（`miniprogram/`）零改动**

---

## 1. 需求与约束总览

### 1.1 业务背景与痛点

临场赛前或赛中经常出现以下场景：
1. 一场比赛原计划 23:00 开球，22:49 管理员从官方渠道得知比赛**推迟但时间待定**，或者**明确推迟 30 分钟 / 1 小时**，而上游第三方数据源在 3 分钟内尚未同步更新。
2. 管理员需要在后台 Web 管理台立即手工调整比赛状态或开球时间，让小程序用户第一时间看到准确赛程与可预测窗口，同时**防止后续上游轮询任务把管理员刚改好的状态覆盖回去或误报冲突告警**。
3. 当比赛恢复正常开球、上游 API 也已经正常更新状态后，管理员可以把该场比赛**一键切换回自动模式**，由后台 API 同步重新接管；此后若再次遇到突发中断或改期，依然可以随时切回手动模式。

### 1.2 已确认的产品决策

| 决策项 | 确认结论 |
|---|---|
| **小程序兼容策略** | **零改动** `miniprogram/`：待定推迟使用 `match_status = "postponed"`（小程序展示「延期」）；明确推迟时长时保持 `match_status = "scheduled"` 并顺延 `kickoff_at`（小程序展示新开球时间，状态仍为「未开赛」）。 |
| **手动修改状态范围** | 支持 `scheduled`（可改开球时间，提供 `+15m / +30m / +1h / +2h` 快捷顺延）、`postponed`、`live`、`cancelled`、`abandoned`；完赛终果 `finished` 仍统一走现有「管理员赛果修正（`POST /v1/admin/matches/:matchId/result-corrections`）」入口，不在本接口直接置 `finished`。 |
| **封盘后顺延预测窗口** | 未过原预测截止（`prediction_closed_at === null`）时顺延 `kickoff_at` 会自动顺延 `prediction_deadline_at`；若已过原截止 / 已封盘，默认保持关闭，但**允许管理员在手动顺延为 `scheduled` 且新截止时间未到时，显式勾选 `reopen_prediction: true` 重新开放预测窗口**（受严格护栏与审计约束）。 |
| **手动模式下的 API 观测与切回自动** | 手动模式下后台同步/轮询**不覆写业务字段、不创建阻塞告警**，但**继续只读记录最新 API 观测值**到 `provider_last_observed` 供管理台对比展示；切回自动模式时**立即触发一次单场同步接管**（超时或失败时降级为 `deferred`，由 `due_match_poll` 在 1 分钟内兜底接管）。 |

### 1.3 小程序零改动验证矩阵

现行公开接口 `GET /v1/matches`（[src/application/match-query.ts](file:///home/football/src/application/match-query.ts)）与预测校验入口 `predictRejectReason`（[src/domain/prediction-policy.ts](file:///home/football/src/domain/prediction-policy.ts)）已天然覆盖所有状态；小程序卡片渲染逻辑（[miniprogram/utils/match-card-state.js](file:///home/football/miniprogram/utils/match-card-state.js) 与 [miniprogram/utils/match-presentation.js](file:///home/football/miniprogram/utils/match-presentation.js)）对应表现如下：

| 场景 | 后端写入状态 | `/v1/matches` 返回关键字段 | 小程序零改动渲染效果 |
|---|---|---|---|
| 推迟时间待定 | `match_status = "postponed"` | `match_status = "postponed"`, `can_predict = false`, `can_predict_reason = "NOT_SCHEDULED"` | `CLOSED_STATUSES.postponed` → 徽标/状态显示「**延期**」，不可提交预测，众选卡片隐藏 |
| 明确推迟 30m/1h（截止前或已显式重开） | `match_status = "scheduled"`, 新 `kickoff_at`, 新 `prediction_deadline_at`, `prediction_closed_at = null` | `match_status = "scheduled"`, 新 `kickoff_at`, `can_predict = true`, `can_predict_reason = null` | 显示「**未开赛**」+ 新开球时间 `display_time`，允许用户正常提交预测 |
| 明确推迟但保留已封盘 | `match_status = "scheduled"`, 新 `kickoff_at`, 保留 `prediction_closed_at` | `match_status = "scheduled"`, 新 `kickoff_at`, `can_predict = false`, `can_predict_reason = "CLOSED"` | 显示「**未开赛**」+ 新开球时间 + 芯片「**预测已关闭**」 |
| 手动标记开赛中 | `match_status = "live"`, `prediction_closed_at` 非空 | `match_status = "live"`, `can_predict = false`, `can_predict_reason = "NOT_SCHEDULED"` | 显示「**进行中**」/ `LIVE` |
| 手动取消 | `match_status = "cancelled"`, `settlement_status = "voided"` | `match_status = "cancelled"`, `settlement_status = "voided"`, `can_predict = false` | 显示「**取消**」，我的预测页显示「比赛取消 · 不计分」 |
| 手动腰斩 | `match_status = "abandoned"` | `match_status = "abandoned"`, `can_predict = false` | 显示「**腰斩**」，待后续人工确认或按官方流程处理 |

---

## 2. 数据模型与 Schema 变更（向后兼容）

本次扩展全部采用 `matches` 集合上的**可选字段**与 `AdminAuditAction` 增量枚举，**无需停机迁移历史文档**，并兼容现有 Postgres JSONB 存储（[src/infrastructure/postgres-schema.ts](file:///home/football/src/infrastructure/postgres-schema.ts)）及编解码器（[src/infrastructure/document-codec.ts](file:///home/football/src/infrastructure/document-codec.ts)）。

### 2.1 `Match` 领域类型扩展（[src/domain/types.ts](file:///home/football/src/domain/types.ts)）

```ts
export type MatchControlMode = "auto" | "manual";

export interface MatchManualControl {
  updated_by: string; // 管理员 openid / admin_id（与现有 admin_audit_logs.admin_id 口径保持一致）
  updated_at: Date;
  reason: string;
  previous_match_status?: MatchStatus | null;
  previous_kickoff_at?: Date | null;
}

export interface MatchProviderLastObserved {
  provider: string;
  match_status: MatchStatus;
  raw_status: string | null;
  kickoff_at: Date | null;
  live_phase: MatchLivePhase | null;
  display_minute: number | null;
  regular_home_score: number | null;
  regular_away_score: number | null;
  observed_at: Date;
}
```

在 `Match` 接口（[src/domain/types.ts#L214-L260](file:///home/football/src/domain/types.ts#L214-L260)）追加以下可选字段：
- `control_mode?: MatchControlMode;` — 未设置时语义等价于 `"auto"`；
- `manual_control?: MatchManualControl | null;` — 最近一次手动控制的审计元数据（切回自动模式时可保留历史摘要或保留最近手动记录，配合 `control_mode = "auto"` 判定当前是否受控）；
- `provider_last_observed?: MatchProviderLastObserved | null;` — 最近一次来自上游同步或轮询的只读观测快照（**注意：`provider_last_observed` 应在 `auto` 与 `manual` 模式下均可刷新，或至少在 `manual` 模式下持续刷新**，以便随时了解 API 状态）。

### 2.2 Schema 定义与 Date 编解码（[src/schema/collections.ts](file:///home/football/src/schema/collections.ts)）

在 `COLLECTION_DEFINITIONS` 的 `matches.fields`（[src/schema/collections.ts#L224-L335](file:///home/football/src/schema/collections.ts#L224-L335)）中补充字段声明：

- `control_mode`: `{ type: "string", required: false, enum: ["auto", "manual"] }`
- `manual_control`: `{ type: "object", required: false, nullable: true, fields: { updated_by: { type: "string", required: true }, updated_at: { type: "date", required: true }, reason: { type: "string", required: true }, previous_match_status: { type: "string", required: false, nullable: true }, previous_kickoff_at: { type: "date", required: false, nullable: true } } }`
- `provider_last_observed`: `{ type: "object", required: false, nullable: true, fields: { provider: { type: "string", required: true }, match_status: { type: "string", required: true }, raw_status: { type: "string", required: false, nullable: true }, kickoff_at: { type: "date", required: false, nullable: true }, live_phase: { type: "string", required: false, nullable: true }, display_minute: { type: "int", required: false, nullable: true }, regular_home_score: { type: "int", required: false, nullable: true }, regular_away_score: { type: "int", required: false, nullable: true }, observed_at: { type: "date", required: true } } }`

> 说明：[src/infrastructure/document-codec.ts](file:///home/football/src/infrastructure/document-codec.ts#L4-L19) 通过 `collectDatePaths` 自动扫描 `COLLECTION_DEFINITIONS` 中所有 `type: "date"` 的嵌套路径；只要在 `collections.ts` 声明了 `updated_at`、`previous_kickoff_at`、`kickoff_at`、`observed_at` 为 `date`，编解码器就会自动在读写库时将 ISO 字符串反序列化为 `Date` 实例，并在 `decodeDocument` 中保持向后兼容（旧文档缺失字段时仍为 `undefined`）。

### 2.3 审计枚举与契约（[src/domain/enums.ts](file:///home/football/src/domain/enums.ts)）

1. `AdminAuditAction`（[src/domain/enums.ts#L251-L264](file:///home/football/src/domain/enums.ts#L251-L264)）新增：
   - `ManualMatchControl: "manual_match_control"`
   - `ResumeMatchAuto: "resume_match_auto"`
2. `ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION`（[src/domain/enums.ts#L281-L294](file:///home/football/src/domain/enums.ts#L281-L294)）新增映射：
   - `[AdminAuditAction.ManualMatchControl]: AdminAuditEntityType.Match`
   - `[AdminAuditAction.ResumeMatchAuto]: AdminAuditEntityType.Match`
3. 同步更新位置：
   - [src/schema/collections.ts](file:///home/football/src/schema/collections.ts) 中 `admin_audit_logs.fields.action.enum`；
   - [src/schema/admin-audit-contract.test.ts](file:///home/football/src/schema/admin-audit-contract.test.ts#L10-L67) 的契约断言；
   - [admin/state.js](file:///home/football/admin/state.js#L23-L33) 的 `AUDIT_ACTIONS` 下拉选项。

---

## 3. 核心业务规则、状态机与安全护栏

### 3.1 前置拒绝条件（Fail Closed）

管理员调用手动控制接口 `PATCH /v1/admin/matches/:matchId/manual-control` 时，在事务内锁行（`findByIdForUpdate`）后首先校验：
1. **被合并/替代的旧赛程不可操作**：`match.superseded_by != null` → 拒绝（`409 MATCH_STATE_CONFLICT`，提示引导操作其指向的最新有效场次）。
2. **已完赛不可通过本入口回退**：`match.match_status === MatchStatus.Finished` → 拒绝（`409 MATCH_STATE_CONFLICT`，完赛场次仅允许走赛果修正流程）。
3. **非稳态结算中/已终结不可操作**：`match.settlement_status` 处于 `settling | settled | correcting | voided` 时 → 拒绝（`409 MATCH_STATE_CONFLICT`）；仅允许在 `pending | waiting | failed` 状态下进行手动状态调度（其中 `cancelled` 受第 3.2 节 `shouldVoidOnCancel` 约束）。
4. **不允许直接设置为 `finished`**：若传入 `match_status = "finished"` → 校验失败（`400 VALIDATION_ERROR`，提示使用赛果修正接口）。

### 3.2 目标状态字段联动规则矩阵

设输入参数为：`{ match_status, kickoff_at?, kickoff_confirmed?, reopen_prediction?, reason }`。

> **重要区别**：管理员手动干预不受 `validateMatchTransition`（[src/domain/match-state-machine.ts](file:///home/football/src/domain/match-state-machine.ts#L6-L9)）的 Provider 单向转移限制——例如在管理员误把 `scheduled` 设为 `postponed` 或 `live` 后，需要允许手动改回 `scheduled`（只要未到 `finished` 且未结算）。

| 目标 `match_status` | `kickoff_at` & `kickoff_confirmed` | `prediction_deadline_at` & `prediction_closed_at` | `period_anchor_at` & 直播/确认缓存 | `settlement_status` & `next_poll_at` |
|---|---|---|---|---|
| **`scheduled`** | 1) 若传入 `kickoff_at` 则使用新值，否则保留原值；<br>2) 若传入 `kickoff_confirmed` 则使用新值，否则保留原值（注意：当顺延时间确定时通常保持 `true`）。 | 1) 若 `prediction_closed_at === null`：按 `computePredictionDeadline(nextKickoffAt, nextKickoffConfirmed)` 重新计算截止时间；若 `serverNow >= nextDeadline` 则写入 `prediction_closed_at = nextDeadline`。<br>2) 若 `prediction_closed_at !== null` 且未传 `reopen_prediction: true`：**保持原封盘不变**。<br>3) 若显式传 `reopen_prediction: true`：执行第 3.3 节重开护栏校验，通过后置 `prediction_closed_at = null` 并重算 `prediction_deadline_at`。 | 若目标回到 `scheduled`：<br>- 清理 `live_phase = null`、`display_minute = null`、`stoppage_time = null`、`halftime_first_seen_at = null`、`finish_first_seen_at = null`、`finish_first_snapshot = null`；<br>- 若先前因手动误标 `live` 写入过 `period_anchor_at`，且 `result_version === 0 && settlement_status === "pending"`，允许同步清回 `period_anchor_at = null`（使新开球时间生效）。 | `settlement_status` 保持 `"pending"`；<br>`next_poll_at = new Date(Math.max(serverNow.getTime(), nextKickoffAt.getTime() - 3 * 60_000))`（保持单场只读观测调度）。 |
| **`postponed`** | 若同时传 `kickoff_at` 可更新，否则保留原值。 | 按 `decidePredictionClosedAt(..., Postponed, serverNow)`：不因旧 deadline 墙钟自动封盘，保持当前 `prediction_closed_at`；若未封盘且更新了 `kickoff_at`，同步重算 `prediction_deadline_at`；**禁止在 `postponed` 时传 `reopen_prediction: true`**。 | 清理 `live_phase = null`、`display_minute = null`、`stoppage_time = null`、`finish_first_seen_at = null`、`finish_first_snapshot = null`。 | `settlement_status` 保持当前（若原为 `waiting` 且 `result_version === 0` 则退回 `pending` 不适用，因 `waiting` 仅来自 `finished`）；<br>见第 4.3 节：手动模式 `postponed` **保持低频只读观测**（`next_poll_at = serverNow + 3min`），以便在管理台看到 API 何时恢复。 |
| **`live`** | 保留当前 `kickoff_at`（或仅在 `period_anchor_at === null` 时允许同时校准）；`kickoff_confirmed = true`。 | 按 `decidePredictionClosedAt(..., Live, serverNow)`：若未封盘，立即写入 `prediction_closed_at = serverNow` 封盘。 | 若 `period_anchor_at === null`，写入 `period_anchor_at = nextKickoffAt`（遵循周期归属不可为空规范）。 | `next_poll_at = serverNow + 3min`（保持只读观测最新赛果/直播分钟，**不覆盖**状态）。 |
| **`cancelled`** | 保留原值。 | 保留原值（`match_status !== "scheduled"` 时预测入口已拒）。 | 清理 `finish_first_seen_at = null`、`finish_first_snapshot = null`。 | 校验 `shouldVoidOnCancel(Cancelled, match.settlement_status, match.settled_result_version)` 并经 `transitionMatchSettlementStatus` 置为 `voided`；<br>`next_poll_at = null`（已作废，停止观测）。 |
| **`abandoned`** | 保留原值。 | 保留原值。 | 清理 `finish_first_seen_at = null`、`finish_first_snapshot = null`。 | 校验 `match.settlement_status === SettlementStatus.Pending`（否则抛冲突）；<br>`next_poll_at = null`（腰斩后由人工或切回自动后核查）。 |

### 3.3 `reopen_prediction: true` 硬性安全护栏与规范口径登记

允许管理员在已封盘后重开预测，属于对既有不可逆规则（[src/domain/prediction-deadline.ts#L4-L5](file:///home/football/src/domain/prediction-deadline.ts#L4-L5)：「一旦非 null 永远不得恢复为 null」）的**受控人工例外**，必须同时满足以下 **4 条硬性护栏**，否则直接返回 `409 PREDICTION_REOPEN_FORBIDDEN`：

1. **目标状态限定**：目标 `match_status` 必须为 `MatchStatus.Scheduled`，且提交了明确的新 `kickoff_at`（必须晚于 `serverNow`）；
2. **新截止时间有效**：按新 `kickoff_at` 与 `kickoff_confirmed` 计算出的 `nextDeadline = computePredictionDeadline(nextKickoffAt, true)` 必须满足 `nextDeadline.getTime() > serverNow.getTime()`（即距离新开球至少还有 10 分钟以上）；
3. **无任何赛果/结算痕迹**：`match.settlement_status === SettlementStatus.Pending` 且 `match.result_version === 0` 且 `match.settled_result_version === 0`；
4. **强审计记录**：在 `admin_audit_logs`（`action = "manual_match_control"`）的 `old_value` / `new_value` 中明确记录 `reopened_prediction: true`、`old_prediction_closed_at`、`new_prediction_closed_at: null`、`old_prediction_deadline_at`、`new_prediction_deadline_at`。

> **规范文档同步要求**：实施 Slice 1 时，需在 [docs/FIRST_RELEASE_SPEC_OVERRIDES__v1.0.md](file:///home/football/docs/FIRST_RELEASE_SPEC_OVERRIDES__v1.0.md) 登记该例外口径（管理员显式勾选重开预测为规范 §6.4.2 的唯一人工例外入口，自动同步路径依旧严格禁止重开）。

---

## 4. 上游同步、轮询与异常评估的手动模式隔离设计

### 4.1 统一判定辅助函数

在领域/应用层新增统一判断函数（建议放于 `src/application/manual-match-control.ts` 或 `src/domain/match-control.ts`）：

```ts
export function isManualControlActive(match: Pick<Match, "control_mode">): boolean {
  return match.control_mode === "manual";
}
```

同时提供只读观测构造与局部持久化辅助函数 `recordProviderLastObserved(...)`：仅覆盖 `provider_last_observed` 与 `updated_at`，**绝不修改 `match_status`、`kickoff_at`、`kickoff_confirmed`、`prediction_deadline_at`、`prediction_closed_at`、`live_phase`、`display_minute`、`regular_home_score`、`regular_away_score` 等业务字段**。

### 4.2 状态同步服务隔离（[src/application/provider-status-sync.ts](file:///home/football/src/application/provider-status-sync.ts)）

在以下 6 个入口方法锁行读取 `match` 后、执行 `recordImmutableRoundConflict` 之前或之后、`validateMatchTransition` 之前增加拦截：
- `applyScheduledFixture`
- `applyPostponedFixture`
- `applyLiveFixture`
- `applyCancelledFixture`
- `applyAbandonedFixture`
- `applyTeamChange`

当 `isManualControlActive(match)` 为 `true` 时：
1. 若传入了有效 `fixture`（非单纯 teamChange 冲突分支），在事务内更新 `match.provider_last_observed`（含 `provider`、`match_status: fixture.status.kind`、`raw_status: fixture.rawStatus`、`kickoff_at: fixture.kickoffAt`、`live_phase: fixture.livePhase ?? null`、`display_minute: fixture.displayMinute ?? null`、`regular_home_score: fixture.fulltime?.home ?? null`、`regular_away_score: fixture.fulltime?.away ?? null`、`observed_at: serverNow`）；
2. **跳过**状态机校验、跳过开球时间修改、跳过 `PROVIDER_STATE_CONFLICT` 与 `KICKOFF_CHANGE_AFTER_ANCHOR` 阻塞异常创建；
3. 直接返回 `{ kind: "unchanged", match_id: match.match_id, match_status: match.match_status }`（保持与当前库内 `match_status` 一致）。

### 4.3 Fixture 入口与赛果冻结隔离（[src/application/provider-fixture-sync.ts](file:///home/football/src/application/provider-fixture-sync.ts)）

1. **`applyAdoptableResult`**（[src/application/provider-fixture-sync.ts#L658](file:///home/football/src/application/provider-fixture-sync.ts#L658)）：
   - 在读取到 `match` 后立即检查 `if (isManualControlActive(match))`：
   - 若为手动模式，仅记录 `provider_last_observed`（`match_status: "finished"`、比分、provider、时间）并记录快照/结果观测，**不写入 `finish_first_snapshot`、不触发赛果冻结、不打开 `PROVIDER_RESULT_CONFLICT` 或 `PROVIDER_RESULT_PENDING`**，直接返回 `{ kind: "unchanged", match_id: match.match_id, result_version: match.result_version, settlement_status: match.settlement_status }`。
2. **`persistMapperFailure`**（[src/application/provider-fixture-sync.ts#L122](file:///home/football/src/application/provider-fixture-sync.ts#L122)）：
   - 若 `match !== null && isManualControlActive(match)`：仅插入 `provider_snapshots` 诊断留档，**禁止**写入阻塞 `anomalies` 或推进 `match_status = Finished` / `settlement_status = Waiting`（避免手动控制中的比赛被异常报文强行完赛）。
3. **`evaluateAfterFixture`**（[src/application/provider-fixture-sync.ts#L262](file:///home/football/src/application/provider-fixture-sync.ts#L262)）：
   - 对手动模式场次可安全调用，因为第 4.5 节的 `AnomalyEvaluationService` 会在手动模式下自动抑制运营超时告警。

### 4.4 单场到期轮询隔离（[src/application/match-poll-apply.ts](file:///home/football/src/application/match-poll-apply.ts) & [src/application/match-poll-scheduler.ts](file:///home/football/src/application/match-poll-scheduler.ts) & [src/application/due-match-poll-run.ts](file:///home/football/src/application/due-match-poll-run.ts)）

为了让后台管理员在手动模式下仍然能看到“API 现在返回什么状态了”，同时不消耗过高配额、也不修改比赛状态：

1. 在 `applyMatchPollSchedule`（[src/application/match-poll-apply.ts#L45](file:///home/football/src/application/match-poll-apply.ts#L45)）入口最顶部增加 `if (isManualControlActive(match))` 分支：
   - **终态停轮询**：若当前手动状态为 `cancelled` 或 `abandoned`，将 `next_poll_at = null` 并返回 `{ next_poll_at: null }`。
   - **活跃态低频只读观测**（`scheduled` / `postponed` / `live`）：
     - 若 `observed !== null && observed.primary_failure == null`，将观测值写入 `fields.provider_last_observed`；
     - 统一设置 `fields.next_poll_at = new Date(now.getTime() + 3 * 60_000)`（3 分钟一次低频观测）；
     - **严禁**调用 `freeze(...)`、**严禁**修改 `match_status` / `live_phase` / `display_minute` / `finish_first_snapshot` / `prediction_closed_at` / `period_anchor_at`。
2. 在 `pollDueMatches`（[src/application/due-match-poll-run.ts#L151](file:///home/football/src/application/due-match-poll-run.ts#L151)）中：
   - 当 `isManualControlActive(match)` 为 `true` 时，跳过 `isOneHourRecheckDue` 与 `secondConfirm` 流程，仅走 `deps.observe(match)` + `applyMatchPollSchedule` 的手动只读分支。

### 4.5 异常评估隔离（[src/application/anomaly-evaluation.ts](file:///home/football/src/application/anomaly-evaluation.ts)）

在 `AnomalyEvaluationService.evaluate`（[src/application/anomaly-evaluation.ts#L95](file:///home/football/src/application/anomaly-evaluation.ts#L95)）内读取 `match` 后：
- 当 `isManualControlActive(match)` 为 `true` 时：
  - 将 `LIVE_SYNC_STALE`、`LIVE_TOO_LONG`、`FINISHED_NO_SCORE` 决策均视为 `{ open: false, blocking: false, resolve: { resolution: "manual_control_active", resolvedAt: serverNow } }`（既不新开超时告警，也能自动收敛先前遗留的同步滞后告警）。
- 当切回自动模式后，下一次 `evaluate` 会恢复按真实时间重新评估。

---

## 5. 切回自动模式与立即同步接管设计

### 5.1 两阶段执行流程

`POST /v1/admin/matches/:matchId/auto-mode` 采用**「事务内切状态 + 事务外立即单场同步」**设计（避免在数据库行锁事务内发起外部 HTTP 请求导致连接池阻塞）：

1. **阶段 A（数据库事务内）**：
   - 校验管理员身份与 `match_id`，行锁读取 `match`；
   - 校验前置条件：`match.superseded_by == null`；若当前已经是 `control_mode !== "manual"`，视需求可幂等返回或返回 `409 MATCH_ALREADY_AUTO`（**推荐幂等**：若已为 `auto` 且无需修改，仍可执行一次即时同步或返回当前状态，前端按钮按当前状态控制显示即可；若需防重复审计，仅在 `control_mode === "manual"` 时写 `resume_match_auto` 审计日志，或直接明确要求仅 `manual` 状态可调用）；
   - 更新 `match`：`control_mode: "auto"`、`next_poll_at: serverNow`、`updated_at: serverNow`；
   - 写入 `admin_audit_logs`：`action = "resume_match_auto"`，`entity_type = "match"`，`entity_id = match.match_id`，`old_value` 记录切回前的 `{ control_mode: "manual", match_status, kickoff_at, manual_control }`，`new_value` 记录 `{ control_mode: "auto" }`。
2. **阶段 B（事务提交后，可选即时同步接管）**：
   - 调用注入的单场即时同步器 `syncMatchNow(matchId, serverNow)`，设置 **8 秒超时保护**（`Promise.race`）；
   - 内部逻辑：
     1. 优先复用与 `due_match_poll` 同源的实时观测器（[src/application/due-match-observer.ts](file:///home/football/src/application/due-match-observer.ts)）从主/备数据源获取该场比赛的最新 `ApiFootballFixture`；
     2. 交给 `ProviderFixtureSyncService.applyFixture(...)`（[src/application/provider-fixture-sync.ts#L370](file:///home/football/src/application/provider-fixture-sync.ts#L370)）完成权威状态转移或赛果冻结准备；
     3. 同时补调一次 `applyMatchPollSchedule` 校准 `next_poll_at`（例如处于 `live` 时设为 `now + 1min`）。
   - **降级处理**：若上游 HTTP 超时、限流或未配置实时同步器（如单测环境），不回滚阶段 A 的切回操作——`control_mode` 已恢复为 `"auto"` 且 `next_poll_at = serverNow`，响应返回 `immediate_sync.status = "deferred"`，由 1 分钟粒度的 `due_match_poll` 后台任务自动兜底完成同步。

### 5.2 状态逆向与边界说明

切回自动模式时可能存在**管理员手动状态与 API 状态不一致**的情况，各情形处理如下：

| 切回前手动状态 | 切回瞬间 API 返回状态 | 状态机/同步结果 | 后台处理与前端提示 |
|---|---|---|---|
| `postponed` | `live` 或 `scheduled`（新时间） | `validateMatchTransition("postponed", "live" \| "scheduled") === true` | **立即自动接管成功**（`applied`），比赛进入 `live` 或新 `scheduled` |
| `scheduled`（手动改过开球时间） | `live` | `validateMatchTransition("scheduled", "live") === true` | 若 `period_anchor_at === null` 同步更新为实际开球/锚点；立即进入 `live`（`applied`） |
| `live`（管理员误提前点开赛） | `scheduled`（API 认为未开赛） | `validateMatchTransition("live", "scheduled") === false` | 触发 `PROVIDER_STATE_CONFLICT`（`conflict`），管理台提示“API 仍为未开赛，可先手动改回 scheduled 或待 API 进入 live 后自动恢复” |
| `cancelled` / `abandoned` | `scheduled` / `live` | `cancelled` 无出边；`abandoned` 仅允许到 `finished` / `cancelled` | 若已 `voided`，不可逆自动恢复（若需恢复必须人工先手动改状态或禁止对 `voided` 场切回触发自动覆盖） |

---

## 6. 后端 HTTP API 契约与运行时装配

### 6.1 新增接口一览

| 方法与路径 | 用途 | 鉴权 |
|---|---|---|
| `GET /v1/admin/matches` | 后台比赛列表与检索（支撑「比赛状态控制」Tab） | Active Admin + `admin_apis` 限流 |
| `GET /v1/admin/matches/:matchId` | 扩展单场详情（返回控制模式、手动元信息、API 最新观测、预测截止与封盘时间） | Active Admin + `admin_apis` 限流 |
| `PATCH /v1/admin/matches/:matchId/manual-control` | 切入/更新手动控制模式与比赛状态/开球时间 | Active Admin + `admin_apis` 限流 |
| `POST /v1/admin/matches/:matchId/auto-mode` | 切回自动模式并立即触发一次单场同步接管 | Active Admin + `admin_apis` 限流 |

### 6.2 `GET /v1/admin/matches`

- **Query 参数**：
  - `league_id?: string`（可选，需属于 `SUPPORTED_LEAGUES`）
  - `status?: MatchStatus`（可选，`scheduled | live | finished | postponed | cancelled | abandoned`）
  - `control_mode?: "auto" | "manual"`（可选，筛选手动受控中比赛）
  - `from?: string`（ISO 时间，默认 `server_now - 6h`）
  - `to?: string`（ISO 时间，默认 `server_now + 48h`，跨度上限 90 天）
  - `q?: string`（可选，支持按 `match_id` 或球队中英文名模糊匹配）
  - `limit?: number`（1..100，默认 50）
- **响应体 `data.items[]` 字段**：
  - 比赛基础信息：`match_id`, `league_id`, `season_id`, `round_id`, `round_name`, `home_team`, `away_team`
  - 状态与时间：`kickoff_at`, `kickoff_confirmed`, `prediction_deadline_at`, `prediction_closed_at`, `match_status`, `settlement_status`, `result_version`, `regular_home_score`, `regular_away_score`
  - 控制与观测信息：`control_mode`（默认 `"auto"`）, `manual_control`, `provider_last_observed`, `next_poll_at`, `open_blocking_anomaly_count`

### 6.3 `GET /v1/admin/matches/:matchId` 扩展（[src/api/v1/admin-match-detail.ts](file:///home/football/src/api/v1/admin-match-detail.ts)）

在 `AdminMatchDetailResponseData` 中**只做向后兼容字段追加**：
- `kickoff_confirmed: boolean`
- `prediction_deadline_at: string | null`
- `prediction_closed_at: string | null`
- `control_mode: "auto" | "manual"`
- `manual_control: { updated_by: string; updated_at: string; reason: string; previous_match_status: MatchStatus | null; previous_kickoff_at: string | null } | null`
- `provider_last_observed: { provider: string; match_status: MatchStatus; raw_status: string | null; kickoff_at: string | null; live_phase: MatchLivePhase | null; display_minute: number | null; regular_home_score: number | null; regular_away_score: number | null; observed_at: string } | null`
- `next_poll_at: string | null`

### 6.4 `PATCH /v1/admin/matches/:matchId/manual-control`

- **请求体（strict whitelist，拒绝未知字段）**：
  ```json
  {
    "match_status": "postponed",
    "kickoff_at": "2026-12-03T15:30:00.000Z",
    "kickoff_confirmed": true,
    "reopen_prediction": false,
    "reason": "官方公告比赛推迟30分钟，API尚未同步"
  }
  ```
  - `match_status`：必填，枚举 `"scheduled" | "postponed" | "live" | "cancelled" | "abandoned"`；
  - `kickoff_at`：可选 ISO-8601 字符串（仅 `scheduled` / `postponed` 允许传入，`live` / `cancelled` / `abandoned` 传不同时间则报校验错误）；
  - `kickoff_confirmed`：可选 boolean；
  - `reopen_prediction`：可选 boolean，默认 `false`；
  - `reason`：必填 string，trim 后长度 `1..500`。
- **关键错误码**：
  - `400 VALIDATION_ERROR`：字段类型/范围错误，或传入 `finished` / 未知字段；
  - `404 NOT_FOUND`：比赛不存在；
  - `409 MATCH_STATE_CONFLICT`：比赛已 `superseded_by`、已 `finished`、或处于不可变更的结算状态；
  - `409 PREDICTION_REOPEN_FORBIDDEN`：不满足第 3.3 节重开预测窗口的 4 项安全护栏。
- **成功响应 `200 OK`**：返回更新后的完整控制摘要（含 `match_id`、`control_mode: "manual"`、`match_status`、`kickoff_at`、`prediction_deadline_at`、`prediction_closed_at`、`settlement_status`、`manual_control`、`audit_id`）。

### 6.5 `POST /v1/admin/matches/:matchId/auto-mode`

- **请求体**：
  ```json
  {
    "reason": "比赛已正常开球且 API 已更新为 live，切回自动同步"
  }
  ```
  - `reason`：必填 string，trim 后长度 `1..500`。
- **成功响应 `200 OK`**：
  ```json
  {
    "data": {
      "match_id": "...",
      "control_mode": "auto",
      "match_status": "live",
      "kickoff_at": "2026-12-03T15:30:00.000Z",
      "next_poll_at": "2026-12-03T15:31:00.000Z",
      "audit_id": "...",
      "immediate_sync": {
        "status": "applied",
        "provider": "bsd",
        "observed_match_status": "live",
        "message": "已从数据源同步最新状态"
      }
    },
    "request_id": "..."
  }
  ```
  - `immediate_sync.status` 枚举：`"applied" | "unchanged" | "conflict" | "deferred"`。

### 6.6 网关与运行时依赖装配（[src/gateway/assemble.ts](file:///home/football/src/gateway/assemble.ts) & [src/runtime/application-runtime.ts](file:///home/football/src/runtime/application-runtime.ts)）

1. **`src/gateway/assemble.ts`**：
   - 在 `allowedMethods(path)`（[src/gateway/assemble.ts#L326-L356](file:///home/football/src/gateway/assemble.ts#L326-L356)）中注册：
     - `/v1/admin/matches` → `["GET"]`
     - `/v1/admin/matches/:matchId/manual-control` → `["PATCH"]`
     - `/v1/admin/matches/:matchId/auto-mode` → `["POST"]`
   - 在路由分发处接入对应 handler，并通过 `GatewayServices` 可选注入 `syncMatchNow?: (matchId: string, now: Date) => Promise<ImmediateMatchSyncResult>`。
2. **`src/runtime/application-runtime.ts`**：
   - 构造单场即时同步器 `syncMatchNow`（复用 `providerRegistry.asClient()`、`createDueMatchObserver` 与 `ProviderFixtureSyncService`，带 8s 超时控制），暴露到 `ApplicationRuntime.services` 供网关调用（HTTP 入口调用方在 VPS 部署环境下为 `src/gateway/http.ts` / `src/runtime/vps-runtime.ts` 装配链路）。

---

## 7. 后台 Web 管理台 UI 改造设计（`admin/`）

### 7.1 新增「比赛状态控制」Tab（[admin/index.html](file:///home/football/admin/index.html)）

在 `.nav-tabs`（[admin/index.html#L62-L70](file:///home/football/admin/index.html#L62-L70)）中增加 Tab 按钮：`比赛状态控制`（`data-tab="matches"`），新增 `<section id="tab-matches">` 面板，包含以下三个区域：

1. **筛选与工具栏**：
   - 联赛筛选（全部 / 英超 / 西甲 / …）、状态筛选（全部 / `scheduled` / `postponed` / `live` / `cancelled` / `abandoned`）；
   - 时间范围快捷按钮（`近 24 小时`、`未来 48 小时`、`全部已拉取窗口`）+ 关键词搜索（队名 / 比赛 ID）；
   - 勾选框：`仅看手动控制中`（`control_mode=manual`）+ `刷新`按钮。
2. **比赛列表表格**：
   - 列设计：`联赛 / 轮次`、`对阵`、`开球时间（北京时间）`、`当前状态 / 预测封盘`、`控制模式（自动 / 手动中）`、`API 最新观测（状态 · 时间 · 比分 · 观测时间）`、`操作`；
   - 对当前状态与 API 观测不一致的场次高亮提示徽标（如手动 `postponed` 而 API 仍 `scheduled`，或手动 `postponed` 而 API 已变 `live` 提示“可切回自动”）。
3. **手动控制与切回自动编辑区（弹窗或顶部 `subcard` 抽屉，与现有 `team-editor-card` 风格一致）**：
   - **手动控制表单**：
     - 只读摘要：对阵、当前状态、当前开球时间、当前预测截止/封盘时间、API 最新观测；
     - 目标状态选择：`scheduled（未开赛/顺延时间）`、`postponed（延期时间待定）`、`live（进行中）`、`cancelled（取消）`、`abandoned（腰斩）`；
     - 开球时间控件（`datetime-local`，按浏览器本地 / 北京时间展示并转为 UTC ISO 提交）+ 一键快捷按钮：**`+15 分钟`**、**`+30 分钟`**、**`+1 小时`**、**`+2 小时`**；
     - 实时预览区：显示调整后的「新开球时间（北京时间）」与「新预测截止时间（开球前 10 分钟）」；
     - 条件勾选框（仅当当前已封盘且目标为 `scheduled` 且新截止时间晚于当前时间时可勾选）：`重新开放预测窗口（允许用户继续提交/补充预测）`；
     - 变更原因输入框（必填，1..500 字，带常用模板快捷填充如“官方公告比赛延期，待定”、“官方公告推迟30分钟”）。
   - **切回自动确认卡片**：
     - 当选中比赛处于 `control_mode === "manual"` 时展示：对比“当前手动状态”与“API 最新观测状态（含观测时间）”；
     - 填写原因（默认可预填“API 已恢复更新，切回自动同步”），点击「切回自动并立即同步」；
     - 展示后端返回的 `immediate_sync` 结果（`applied` / `unchanged` / `conflict` / `deferred`）。

### 7.2 前端模块改动明细

| 文件 | 改动内容 |
|---|---|
| [admin/index.html](file:///home/football/admin/index.html) | 新增 `比赛状态控制` Tab 按钮、`#tab-matches` 筛选栏、编辑子卡片、切回自动子卡片及比赛表格 |
| [admin/api.js](file:///home/football/admin/api.js) | 新增 `listMatches(params)`、`setManualMatchControl(matchId, payload)`、`resumeMatchAuto(matchId, payload)` |
| [admin/state.js](file:///home/football/admin/state.js) | `AUDIT_ACTIONS` 补充 `"manual_match_control"`、`"resume_match_auto"`；`formatApiError` 补充 `MATCH_STATE_CONFLICT`、`PREDICTION_REOPEN_FORBIDDEN` 中文错误提示 |
| [admin/app.js](file:///home/football/admin/app.js) | 实现比赛列表渲染、快捷顺延时间计算（UTC+8）、重开预测框条件联动、表单提交与切回自动结果 toast |
| [admin/styles.css](file:///home/football/admin/styles.css) | 补充控制模式标签（`自动` 蓝灰 / `手动接管` 琥珀色警告样式）与快捷顺延按钮组样式 |

---

## 8. 典型操作走查（端到端场景 Walkthrough）

### 场景 A：22:49 突发推迟但时间待定 → 后续确认新时间 → 开赛后切回自动
1. 原定 23:00 开球（22:50 截止预测），22:49 管理员见官方消息推迟但时间未定，在管理台选该场 → 状态选 `postponed` → 填原因「官方公告推迟，开球时间待定」→ 提交。
2. 数据库：`control_mode = "manual"`、`match_status = "postponed"`、`prediction_closed_at = null`（未到 22:50 不提前永久封盘）、`next_poll_at = now + 3min`。
3. 小程序效果（零改动）：卡片显示「**延期**」，不可提交预测。
4. 23:05 官方确认改到 23:45 开球，但 API 仍滞后：管理员把状态改为 `scheduled`，开球时间改为 23:45（若未封盘则 `prediction_deadline_at` 自动变为 23:35）。
5. 23:45 比赛正常开球，管理台「API 最新观测」显示 `live (上半场 3')`；管理员点击「切回自动模式」，后端切 `control_mode = "auto"` 并立即同步为 `live`，此后由自动轮询接管直至完场结算。

### 场景 B：22:49 官方通知推迟 30 分钟（仍在原截止前）
1. 管理员在管理台点该场 → 保持状态 `scheduled` → 点快捷按钮 **`+30 分钟`**（开球由 23:00 变为 23:30）→ 提交。
2. 后端自动重算 `prediction_deadline_at = 23:20`，`control_mode = "manual"`，API 即使在 22:52 仍返回旧的 23:00，也不会把库内时间改回 23:00，也不会在 22:50 误封盘。
3. 小程序直接展示 23:30 开球，用户在 23:20 前均可正常提交预测。

### 场景 C：22:55（已过原 22:50 封盘）官方通知推迟 1 小时至 00:00
1. 22:50 时原截止已过，数据库 `prediction_closed_at = 22:50`；22:55 管理员需要推迟至 00:00（新截止 23:50 > 当前 22:55）。
2. 管理员点 **`+1 小时`**，界面检测到当前已封盘且新截止未到，显示勾选框「重新开放预测窗口」；管理员勾选并提交（`reopen_prediction: true`）。
3. 后端校验第 3.3 节 4 条护栏全部通过，清回 `prediction_closed_at = null` 并设 `prediction_deadline_at = 23:50`，完整记录前后值到 `admin_audit_logs`。

### 场景 D：切回自动后再次遇突发中断，随时切回手动
1. 比赛 23:45 切回 `auto` 并处于 `live`，半场因天气中断但 API 长期未标暂停/腰斩。
2. 管理员再次打开「比赛状态控制」→ 选择该场 → 提交 `postponed` 或 `abandoned`，`control_mode` 再次变为 `"manual"`，支持无限次在 `auto` ↔ `manual` 之间切换，每次切换均有完整审计记录。

---

## 9. 分阶段实施计划、测试清单与风险回滚

### 9.1 分阶段拆解与改动文件清单

| 阶段 | 目标 | 涉及文件 |
|---|---|---|
| **Slice 1：领域与 Schema 基础** | 新增控制模式与观测字段、审计枚举、重开护栏与口径登记 | `src/domain/types.ts`、`src/domain/enums.ts`、`src/schema/collections.ts`、`src/schema/admin-audit-contract.test.ts`、`docs/FIRST_RELEASE_SPEC_OVERRIDES__v1.0.md` |
| **Slice 2：手动控制服务与同步隔离** | 实现手动控制 / 切回自动应用服务，并在所有 Provider 同步与异常评估入口接入手动模式只读隔离 | `src/application/manual-match-control.ts`（新建）、`src/application/provider-status-sync.ts`、`src/application/provider-fixture-sync.ts`、`src/application/match-poll-apply.ts`、`src/application/due-match-poll-run.ts`、`src/application/anomaly-evaluation.ts` |
| **Slice 3：Admin HTTP API 与运行时接线** | 新增列表、手动控制、切回自动接口并扩展详情接口，在运行时装配单场即时同步器 | `src/application/admin-matches.ts`（新建）、`src/application/admin-match-detail.ts`、`src/api/v1/admin-matches.ts`（新建）、`src/api/v1/admin-match-detail.ts`、`src/api/v1/admin.ts`、`src/gateway/assemble.ts`、`src/runtime/application-runtime.ts` |
| **Slice 4：Web 管理台 UI** | 新增「比赛状态控制」Tab 及联调 | `admin/index.html`、`admin/api.js`、`admin/state.js`、`admin/app.js`、`admin/styles.css`、`admin/admin-frontend.test.mjs` |

### 9.2 测试与验证清单

1. **领域与编解码测试**：
   - `admin-audit-contract.test.ts` 通过，覆盖新增 2 个 `AdminAuditAction`；
   - `document-codec.test.ts` 覆盖 `manual_control.*` 与 `provider_last_observed.*` 内嵌 `Date` 字段往返无精度丢失；
   - 历史无 `control_mode` 的 `Match` 文档解码后按 `"auto"` 处理。
2. **核心应用服务单测**：
   - 手动切换 `scheduled`（顺延时间）、`postponed`、`live`、`cancelled`（联动 `voided`）、`abandoned`，以及拒绝 `finished` / 已结算 / `superseded_by` 场次；
   - `reopen_prediction: true` 的 4 条护栏正反例测试（已封盘+未结算+新截止在未来 → 成功；已产生 `result_version > 0` 或新截止已过 → 409 拒绝）；
   - 手动模式下运行 `ProviderStatusSyncService`、`ProviderFixtureSyncService`、`pollDueMatches`、`AnomalyEvaluationService`：验证业务状态与时间**零覆盖**、不报冲突/超时告警、且 `provider_last_observed` 正确刷新；
   - 切回自动模式：验证成功即时接管（`applied`）、状态冲突提示（`conflict`）以及上游超时/异常降级（`deferred`）。
3. **API 与网关集成测试**：
   - 扩展 `src/gateway/assemble.test.ts`，校验 4 个接口的鉴权（非管理员 401/403）、白名单字段校验（400）、限流与成功响应格式。
4. **前端单测**：
   - 扩展 `admin/admin-frontend.test.mjs`，验证 `listMatches`、`setManualMatchControl`、`resumeMatchAuto` API 客户端请求参数及新增错误码提示文案。
5. **全量回归命令**：
   - `npm test`
   - `npm run build`

### 9.3 风险点与回滚方案

| 风险点 | 缓解措施 |
|---|---|
| **手动改状态后忘记切回自动，导致赛后不自动结算** | 管理台「比赛状态控制」Tab 增加 `仅看手动控制中` 筛选与显眼徽标；`provider_last_observed` 在管理台明确提示“API 已报完场/进行中，可切回自动”。 |
| **手动误触发 `cancelled` 导致 `settlement_status` 变为 `voided`** | 前端对 `cancelled` / `abandoned` 增加二次确认提示，说明 `cancelled` 将作废本场预测。 |
| **切回自动时外部 API 瞬时超时阻塞管理台请求** | 阶段 A 先独立提交事务将 `control_mode` 恢复为 `"auto"` 并设 `next_poll_at = serverNow`，阶段 B 加 8s 超时保护并优雅降级为 `deferred`。 |
| **上线后需紧急回滚** | 新增字段均为可选字段且 `miniprogram/` 零改动；若需紧急禁用手工入口，仅需下线 Web 路由或在网关禁用 `PATCH /manual-control` 与 `POST /auto-mode`，并将库内残留 `control_mode = "manual"` 文档批量重置为 `"auto"` 即可恢复全自动同步。 |
