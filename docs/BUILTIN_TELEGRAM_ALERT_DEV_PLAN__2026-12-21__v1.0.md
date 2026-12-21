# 主服务内置 Telegram 简体中文告警开发计划（v1.0）

- **日期**：2026-12-21
- **目标**：在主服务（`/home/football`：`football-worker` 与 `football-periodic`）内置统一的 Telegram Bot 告警能力，**全部使用简洁明了的简体中文与北京时间**，复用现有 `ProxyRouter` 的 B 端 `/tg/*` 代理通道与配置，无需新增 Bot 密钥或外部依赖。
- **已拍板口径**：
  1. **告警范围**：保持全部 5 类告警不变（支持 `FOOTBALL_TELEGRAM_ALERT_MUTE_QUOTA_SOURCES` 按需静音指定源，如预生产 `bsd`）。
  2. **未解决比赛提醒节奏**：首次发现立即发 1 条；之后若仍未解决，**每天北京时间 09:00 后提醒 1 次**（按北京时间日期 `YYYY-MM-DD` 去重，同一天绝不重复提醒；多场未解决时合并为 1 条每日 09:00 汇总提醒，逐场列出）。
  3. **开发分支**：直接在当前新分支 `feat/cup-sp-af-fallback`（worktree `/home/football/.worktrees/cup-sp-af-fallback`）上开发。
- **安全与稳定性红线**：
  1. 告警发送必须全链路 `try/catch` 兜底 + 独立超时（5 秒），**绝不允许因 Telegram 网络超时阻塞或拖垮主业务同步、结算或 90 秒看门狗**。
  2. 所有消息发送前必须经密钥脱敏（`redactProxySecrets`），严禁泄露 Bot Token、代理 Token、数据库 URL 或上游 API Key。

---

## 1. 总体架构设计

### 1.1 复用现有通道（不重造轮子）
- `src/provider/proxy-router.ts` 已实现完整的 Telegram 多通道发送能力（按 `活跃 B 节点 /tg/* → 备用 B 节点 /tg/* → FOOTBALL_TELEGRAM_FALLBACK_URL → 直连 api.telegram.org` 依次尝试），并已读取：
  - `FOOTBALL_TELEGRAM_BOT_TOKEN`
  - `FOOTBALL_TELEGRAM_CHAT_ID`
  - `FOOTBALL_TELEGRAM_FALLBACK_URL`（可选）
- **最小改造**：在 `ProxyRouter` 暴露公开方法：
  - `hasTelegramConfig(): boolean`
  - `sendTelegramText(text: string): Promise<boolean>`（内部直接复用 `redactProxySecrets` + `postTelegramText`）
- 新增独立告警模块 **`src/infrastructure/telegram-alert.ts`**，负责：
  1. **中文字典与文案格式化**（联赛名、比赛状态、数据源名、异常原因、北京时间、时长人性化展示）。
  2. **跨进程去重与冷却**（`football-worker` 常驻进程 + `football-periodic` 每 15 分钟 oneshot 进程共享 DB 去重状态，避免重启或周期任务反复轰炸）。
  3. **非阻塞发送封装**（异常静默记 `warn` 日志，不影响主流程）。

### 1.2 环境变量配置清单（全部可选，开箱即用）

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `FOOTBALL_TELEGRAM_BOT_TOKEN` | （沿用现有） | TG Bot Token，未配置时静默关闭告警 |
| `FOOTBALL_TELEGRAM_CHAT_ID` | （沿用现有） | 接收告警的群/个人 Chat ID |
| `FOOTBALL_TELEGRAM_BIZ_ALERTS_ENABLED` | `true`（配了 Token+ChatID 即启用） | 业务告警总开关，`false` 时仅保留原代理探活告警 |
| `FOOTBALL_TELEGRAM_ALERT_MUTE_QUOTA_SOURCES` | `""`（预生产建议填 `bsd`） | 逗号分隔的静音数据源列表，屏蔽指定源的 429 额度耗尽告警（例如预生产与生产共用 `bsd` Key 时可填 `bsd`） |
| `FOOTBALL_TELEGRAM_DAILY_REMINDER_HOUR_CST` | `9`（北京时间早 9 点） | 未解决比赛每日提醒触发小时（北京时间 `0..23`，默认 `9` 即每天 09:00 后发 1 次） |
| `FOOTBALL_ENVIRONMENT` | （沿用现有） | 消息头部标注环境（如 `预生产` / `生产`），避免环境混淆 |

---

## 2. 全简体中文文案规范（严禁裸露英文状态与代码名）

### 2.1 中文字典（集中维护在 `src/infrastructure/telegram-alert.ts`）
- **环境名**：`prod → 生产`、`staging/preprod → 预生产`、`test → 测试`
- **联赛名**：直接读取 `SUPPORTED_LEAGUES` 的 `name`（英超、西甲、意甲、德甲、法甲、中超、欧冠、足总杯、联赛杯、国王杯、意大利杯、德国杯、法国杯）
- **比赛状态**：`scheduled → 未开赛`、`live → 进行中`、`finished → 已完赛`、`postponed → 已延期`、`cancelled → 已取消`、`abandoned → 已腰斩`
- **数据源名**：`bsd → BSD 主源`、`5d → 5Dollar`、`of → OpenFoot`、`sp → SportAPI 兜底`、`af → API-Football 兜底`、`fd → Football-Data`
- **时间与时长**：
  - 所有时间统一转为 **北京时间** `MM-DD HH:mm`（去掉 `T`、`Z`、`+08:00` 及毫秒）；
  - 时长：`<60 秒` 写 `X 秒`，`1~59 分钟` 写 `X 分钟`，`≥60 分钟` 写 `X 小时 Y 分钟`。

### 2.2 5 类核心告警模板（每条 ≤ 4 行，一眼看懂）

#### 类别 1：兜底全失败 / 需人工录比分（`match_manual_needed`）
- **触发时机**：某场比赛主源 + 一级兜底（`sp`）+ 二级兜底（`af`）全部未能拿到合法比分，且满足以下任一条件：
  - `af` 主动尝试 2 次均未命中且无可用 `sp` 赛果；
  - 比赛已超出 `af` 3 天窗口且 `sp` 也查不到/比分非法；
  - `stale_recovery` 连续 2 轮仍无法推进完场。
- **文案模板**：
  ```text
  【需人工录比分】法国杯
  科斯讷 vs 欧塞尔（12-20 01:00 开球）
  当前状态：已完赛缺比分｜原因：主源与兜底源均无合法比分
  请前往管理后台手动录入赛果（环境：预生产）
  ```
- **恢复通知**（当人工录入或后续搭便车补齐结算后）：
  ```text
  【已自动补齐】法国杯
  科斯讷 vs 欧塞尔 已拿到赛果 0-0，进入结算流程（环境：预生产）
  ```

#### 类别 2：结算阻塞健康告警（`settlement_health_blocked`）
- **触发时机**：`src/jobs/tick.ts` 周期健康检查 `health.alert === true` 时，**仅在以下情况发送**（绝不每 15 分钟重复轰炸）：
  - 首次出现阻塞（从 0 变为 >0）；
  - 阻塞场次数量增加，或出现新的阻塞比赛 ID；
  - 全部清零时发 1 条恢复通知。
- **文案模板**：
  ```text
  【结算阻塞提醒】环境：预生产
  待结算超时（>30分钟）：6 场｜阻塞异常：10 场
  本次新增阻塞：2 场（巴列卡诺 vs 马拉加、诺丁汉森林 vs 埃弗顿）
  最久滞留：4 小时 20 分钟，请去后台查看
  ```
- **恢复通知**：
  ```text
  【结算阻塞已清空】环境：预生产
  所有待结算超时与阻塞异常均已处理完成
  ```

#### 类别 3：后台连续降级与恢复（`worker_degraded`）
- **触发时机**：`src/jobs/worker.ts` 现有 `jobs_worker_degraded_alert`（连续 3 轮 `degraded`）与 `jobs_worker_degraded_recovered`（恢复 `ok`）。
- **文案模板**：
  ```text
  【抓取服务降级】环境：预生产
  后台已连续 3 轮跳过外网请求（原因：海外代理不可用或上游熔断）
  服务仍存活未崩溃，恢复后会自动通知
  ```
- **恢复通知**：
  ```text
  【抓取服务已恢复】环境：预生产
  后台外网抓取已恢复正常（此前持续降级 12 轮）
  ```

#### 类别 4：数据源日额度耗尽（`provider_quota_exhausted`）
- **触发时机**：`src/provider/budget.ts` 的 `pauseSource` 触发 429 额度耗尽时（若该源在 `FOOTBALL_TELEGRAM_ALERT_MUTE_QUOTA_SOURCES` 中则跳过）。
- **去重规则**：每个 `(source_id, utc_day)` **每天最多发 1 次**。
- **文案模板**：
  ```text
  【数据源额度用光】环境：预生产
  渠道：API-Football 兜底（已暂停调用）
  预计恢复时间：12-22 08:00（北京时间）
  ```

#### 类别 5：后台看门狗超时即将重启（`worker_tick_timeout`）
- **触发时机**：`src/jobs/worker.ts` 触发 `jobs_worker_tick_timeout`（90 秒超时）执行 `onFatal` 之前，**最多等待 2 秒**发送 1 条紧急通知（不阻塞进程退出）。
- **文案模板**：
  ```text
  【后台任务卡死重启】环境：预生产
  单轮抓取任务耗时超过 90 秒，服务即将自动重启
  ```

---

## 3. 去重与持久化状态设计（零 DB 迁移）

为保证 `football-periodic`（每 15 分钟启停一次的 oneshot 进程）和 `football-worker` 重启后不重复发相同告警，复用现有 `scheduler_state` 存储（`CloudBaseSchedulerStateStore` / `kv` 文档，无需新建数据库表）：

- **存储 Key**：`telegram_alert_state:v1`
- **数据结构**：
  ```ts
  export interface TelegramAlertState {
    /** 已告警且尚未解决的比赛 key -> { first_sent_at, last_sent_at, last_reminded_cst_date, league_id, match_label, kickoff_label, status_label } */
    active_matches: Record<string, {
      first_sent_at: string;
      last_sent_at: string;
      /** 最近一次已发送提醒的北京时间日期（YYYY-MM-DD），首次告警当日记为当天，次日起每天 09:00 后发 1 次 */
      last_reminded_cst_date: string;
      league_id: string;
      match_label: string;
      kickoff_label: string;
      status_label: string;
    }>;
    /** 上一次结算阻塞快照，用于判断“新增/恶化/清空” */
    settlement_health: {
      active: boolean;
      waiting_over_30m: number;
      blocking_match_ids: string[];
      last_sent_at: string | null;
    } | null;
    /** 数据源额度耗尽每日去重：key = `${sourceId}:${utcDate}` -> sentAt */
    quota_sent_days: Record<string, string>;
  }
  ```
- **防轰炸口径（每天早 9 点提醒精确规则）**：
  - `match_manual_needed`：
    - **首次发现**：立即发送 1 条通知，写入 `active_matches[matchId]`，`last_reminded_cst_date = todayCstDate`（当天不再重复发）。
    - **每日早 9 点提醒**：在 `worker` / `periodic` 调度时调用 `maybeSendDailyMatchReminders(serverNow)`：当 **北京时间小时 ≥ 9**（`cstHour >= dailyReminderHourCst`），筛选 `active_matches` 中 `last_reminded_cst_date < todayCstDate` 的所有未解决比赛；若有 ≥1 场，合并发送 **1 条** 简体中文每日汇总提醒（`【每日 09:00 未解决比赛提醒】共 N 场...` 逐行列出每场联赛、对阵、开球时间、当前状态），并将这些比赛的 `last_reminded_cst_date` 更新为 `todayCstDate`（同一北京时间日绝不重发）。
    - **自动消警**：比赛结算或异常关闭后从 `active_matches` 移除并发 1 条恢复通知。
  - `settlement_health_blocked`：对比 `blocking_match_ids` 集合，仅当有**新 ID 加入**或 `waiting_over_30m` 增加时发送；全清零时发送恢复通知。
  - `quota_sent_days`：同 `(sourceId, utcDate)` 当天只发 1 次，自动清理 7 天前的旧键。

---

## 4. 代码改动清单与接入点

| 文件 | 改动内容 |
|---|---|
| `src/provider/proxy-router.ts` | 暴露公开只读 `hasTelegramConfig()` 与 `sendTelegramText(text: string): Promise<boolean>`（复用现有 `postTelegramText` + 密钥脱敏） |
| `src/infrastructure/telegram-alert.ts`（新增） | 实现 `TelegramAlertService`、中文字典与 5 类消息格式化函数、`TelegramAlertState` 持久化读写、去重冷却与 5 秒超时安全发送 |
| `src/runtime/application-runtime.ts` | 初始化 `telegramAlert: TelegramAlertService`（注入 `proxyRouter`、`schedulerState`、`env`、`log`）并挂到 `ApplicationRuntime` |
| `src/provider/budget.ts` | `pauseSource` 增加可选回调 `onSourcePaused`，触发类别 4 额度耗尽通知（受 `MUTE_QUOTA_SOURCES` 控制） |
| `src/jobs/tick.ts` | `settlement_health` 块接入类别 2 结算阻塞新增/恢复通知；兜底全失败转人工场次接入类别 1 通知 |
| `src/jobs/worker.ts` | `jobs_worker_degraded_alert`/`recovered` 接入类别 3 通知；`jobs_worker_tick_timeout` 接入类别 5 通知（2 秒超时上限不阻塞退出） |
| `src/application/provider-stale-recovery.ts` & `src/application/af-piggyback-sweep.ts` | 滞留 2 次暂停、`af` 主动 2 次停止且无 `sp` 赛果、或超 3 天摘标仍未结算时，调用类别 1 告警接口；补齐结算时调用消警通知 |

---

## 5. 测试与验收计划

### 5.1 单元测试（新增 `src/infrastructure/telegram-alert.test.ts`）
1. **中文格式化验收**：断言 5 类告警文案全部为简体中文、时间为北京时间 `MM-DD HH:mm`，不含 `scheduled`/`live`/`post_finish_verify`/`Z` 等裸露英文或 UTC 后缀。
2. **去重与冷却验收**：
   - 同一场比赛重复触发只发 1 次；开启 `repeatMinutes=120` 后 119 分钟不发、120 分钟重发；解决后发 1 条恢复通知。
   - `settlement_health` 连续 3 轮相同阻塞 ID 只发 1 次；新增 1 个阻塞 ID 时触发补发；全清零时发恢复通知。
   - `quota_exhausted` 同源同日只发 1 次；命中 `MUTE_QUOTA_SOURCES=bsd` 时不发。
3. **故障隔离与脱敏验收**：
   - Mock Telegram 请求超时或抛错，验证不抛异常、不影响主业务返回值。
   - 文本中若含 Bot Token / 代理 Token / API Key，发送前全部被替换为 `[REDACTED]`。

### 5.2 线上验收步骤（上线后）
1. 确认 `/etc/football/football.env` 已配 `FOOTBALL_TELEGRAM_BOT_TOKEN` 和 `FOOTBALL_TELEGRAM_CHAT_ID`（预生产建议加 `FOOTBALL_TELEGRAM_ALERT_MUTE_QUOTA_SOURCES=bsd`）。
2. 触发一次测试告警（或观察一次结算阻塞/降级），确认 Telegram 收到简洁的简体中文推送且无英文状态码。
3. 与外部监控（`football-monitor.service`）分工：主服务负责上述 5 类业务/抓取/结算告警，外部监控后续仅保留主机资源（CPU/内存/磁盘）和进程宕机兜底，彻底消除重复轰炸。
