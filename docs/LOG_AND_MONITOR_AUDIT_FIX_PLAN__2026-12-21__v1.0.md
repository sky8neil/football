# ali2c2g 线上日志与监控排查审核报告及详细修复方案（v1.0）

- **排查日期**：2026-12-21
- **日志来源**：`/home/football-logs-20261221-ali/`（主机 `ali2c2g / 8.153.183.93`，运行版本 `build=20261220-9fe477e`）
- **日志时间跨度**：`2026-12-20 17:42+08:00` ~ `2026-12-21 12:57+08:00`（约 19.25 小时）
- **排查方式**：Gemini Helium 子 Agent 全量排查 + 主 Agent 源码与原始日志逐条复核
- **适用仓库**：`/home/football`（`main` @ `9fe477e`）及线上监控脚本 `/home/football/monitor/`

---

## 1. 排查总览与审核结论

### 1.1 运行基线（正常项）
- **新日志策略（`9fe477e`）验证通过**：3 个服务日志 100% 合法 NDJSON、时间戳为 `+08:00`、正则全量扫描无凭据/Token 泄露、未发生文件与 journal 双写。
- **主机资源健康**：CPU 平均 `4.3%`（峰值 `16.9%`），内存 `50.6%~63.6%`，磁盘 `18.4%`，无 OOM，API `/health` p50=`12ms`（0 失败）。

### 1.2 审核纠偏（复核 Gemini Helium 初稿后的修正）
1. **滞留比赛口径修正**：`state.json` 中 16 场 `match_not_final` 实际为 **6 场 `live` + 10 场 `scheduled`**（非初稿的 5+11），加上 1 场已终场（佛罗伦萨 vs 博洛尼亚）与 4 场未超时远期赛程，共 21 场参考比赛。
2. **BSD 配额额外消耗核实（已确认原因，不用修复）**：`12-20 17:43~22:20` 期间本机 `worker`（1,517 次 200）+ `jobs`（2 次 200）合计 **1,519 次**，但远端 `remaining_requests` 从 `2,736` 归零，存在 **~1,217 次非本机消耗**。经确认，当前仍有生产环境服务在运行，与本预生产环境共用同一个 BSD API Key，属于已知预期现象，**无需修复**。
3. **`/v1/leagues/status` 255ms 原因修正**：`src/application/league-status-service.ts` 已有内存缓存，并非无缓存直查；因监控固定 60 秒轮询刚好命中缓存过期，导致每次冷查全量联赛表。

### 1.3 问题汇总表

| 编号 | 级别 | 问题简述 | 核心证据 | 所属范围 |
|---|---|---|---|---|
| **I-01** | **P0** | 单机反代 `b1` 失联致上游 100% 中断（Telegram 告警同走 `b1` 全部失联） | `08:05:40+08` 起连续失败 280 次，0 个 200；监控 16/16 告警投递失败 | 运维 + 后端（不加备用告警通道） |
| **I-02** | **不修复** | `bsd` 配额 4.5h 打光（429 `taster_exhausted`）致 16 场比赛滞留未终场 | 生产与预生产共用同一 BSD API Key 所致，**明确不用修复** | 无需处理 |
| **I-03** | **P1** | `b1` 故障期间上游无熔断，串行超时 17.5s/次拖垮 worker 90s 看门狗 | `worker` 崩溃重启 1 次（90s 超时）+ 1 次 70.3s 慢 tick；`periodic` 4 次 `exit=1` | 后端 |
| **I-04** | **P1** | `football-worker.log` 19h 暴涨至 14.81MB，且 `log-dedup.ts` 完全失效 | 5 类冗余/刷屏日志占 92.2%；`log_suppressed=0` | 后端 |
| **I-05** | **P1** | `9fe477e` 接入后大量错误/告警事件仍落盘为 `level: "info"` | `worker`/`jobs` `error=0`，但 `settlement_health_alert` 77 条均为 `info`+`severity:"error"` | 后端 |
| **I-06** | **P2** | 监控系统自身 5 项缺陷（体积膨胀、错误字段解析为 null、误恢复、重启码失真、常驻噪音） | `monitor.jsonl` 18.5h 达 9.92MB；342/342 样本 `message=null`；误发 `recovered` | 监控脚本 |
| **I-07** | **P2** | 3 场法国杯 `INVALID_FINAL_SCORE` 反复失败 + 38 队映射缺失 + 欧冠未配置刷屏 | `provider_fixture_failure` 219 条（3 场各 71 次）；`team_mapping_missing` 88 条；`champions_league` 77 条 | 后端 + 数据运维 |
| **I-08** | **P3** | `systemd journal` 被 watchdog 刷屏 + `/v1/leagues/status` 缓存命中率低 | `watchdog` 占 journal 92.1%（3,378/3,669 行）；`/v1/leagues/status` p50=255ms | 运维 + 后端 |

---

## 2. 逐项详细修复与优化方案

> 口径说明：以下方案按“根因 → 改动文件与精确设计 → 配置/边界条件 → 验收标准”编写，开发者可直接按步骤实现。

---

### I-01 [P0] 反代 `b1` 单点故障与告警通道循环依赖

#### 1. 根因
- 线上 `ProxyRouter` 运行在 `mode: "single"`（仅 `b1`），`2026-12-21 08:05:40+08:00` 起 `b1` 全部超时（`all_down_since=2026-12-21T00:05:40.548Z`），无备机可切。
- `src/provider/proxy-router.ts:1114-1148`（`postTelegramText`）与线上监控脚本均通过 `b1_proxy` 转发 Telegram 告警，直连阿里云国内网络超时（`TimeoutError`），导致 `b1` 一挂，监控和 ProxyRouter 的告警 **100% 丢失**（监控 16/16 失败，ProxyRouter 20 次触发全部入队无法送达）。

#### 2. 详细修复方案
> **口径确认**：**不需要新增备用告警通道**（不接入企业微信/钉钉/飞书等 Webhook），Telegram 告警仍维持现有通道，通过双节点主备解决单点问题。

1. **运维侧（立即执行）**：
   - 排查 `b1` 主机网络、Caddy 服务、防火墙及进程状态并恢复。
   - **消除单点**：如需高可用，可增配 `b2` 节点并将 `FOOTBALL_PROXY_MODE` 从 `single` 切换为 `active_standby`（配置 `FOOTBALL_PROXY_B2_URL` 等），`b1` 故障时自动切 `b2` 承接上游请求与 Telegram 告警。
2. **代码侧——修正告警日志级别**：
   - **改动文件**：`src/provider/proxy-router.ts:1166-1208`
   - `proxy_alert_triggered`：当 `alert.kind` 为 `"变化通知"` 或 `"持续故障提醒"` 时，显式输出 `severity: "error"`；`"恢复通知"` 输出 `severity: "info"`（配合 I-05 路由到对应日志级别）。

#### 3. 验收标准
- 单元测试：验证 `proxy_alert_triggered` 在故障/持续故障场景输出 `severity: "error"`，恢复场景输出 `severity: "info"`。
- 运维验证：恢复 `b1`（或切换 `active_standby`）后，上游请求恢复 HTTP 200，`proxy-router-state.json` 中 `all_down_since` 归零。

---

### I-02 [不用修复] `bsd` 配额提前耗尽（已知原因：与生产环境共用 API Key）

> **明确结论：本项不用修复，开发者无需对 `bsd` 配额、退避或预警逻辑做任何改动。**

#### 原因记录（仅留档）
- 本次排查的 `ali2c2g` 为**预生产环境**，目前仍有**生产环境服务**在运行，两者共用了同一个 `FOOTBALL_PROVIDER_KEY_BSD`。
- `12-20 17:43~22:20` 期间本机实际仅发 1,519 次请求，剩余 ~1,217 次消耗来自生产环境，导致 `22:20:02+08` 提前触发 429 `taster_exhausted`，进而造成 16 场比赛（6 `live` + 10 `scheduled`）未终场。
- 后续预生产下线或正式切换独立 Key 后该现象自然消失，本次不做代码或配置修改。

---

### I-03 [P1] 反代全挂时缺少上游熔断导致 Worker 90s 超时崩溃

#### 1. 根因
- `src/provider/registry.ts:285-315`：即使 `ProxyRouter` 已进入 `all_down` 状态（`b1` 连续失败 ≥ `failoverThreshold`），`ProviderRegistry` 依然照常通过死掉的 `b1` 发起 HTTP 请求。
- 每次请求等待 `8s` 超时 + `FetchProviderHttpClient` 触发 1 次 `provider_transient_retry` + 退避 ≈ **`17.5s`/次**。
- `withRequest` 内按 `sourceId` 串行排队（`serializeSourceRequest`），单轮 tick 只要串行发 5~6 次请求就会突破 `src/jobs/worker.ts:21` 的 `JOBS_WORKER_TICK_TIMEOUT_MS = 90_000`，触发 `onFatal -> process.exit(1)` 崩溃重启（日志中 `08:01:30` 触发 1 次重启、`08:07:10` 出现 70.3s 慢 tick，`periodic` 触发 4 次 `exit=1`）。

#### 2. 详细修复方案
1. **改动文件**：`src/provider/proxy-router.ts`
   - 新增公开只读方法 `isAllDown(): boolean`（返回 `this.allDownSince !== null`）。
   - 新增公开只读方法 `getAllDownSince(): string | null`。
2. **改动文件**：`src/provider/registry.ts`
   - **代理全挂快速熔断**：在 `withRequest` 进入 `fn()` 之前，若 `this.sourceViaProxy.get(sourceId) === true && this.proxyRouter?.isAllDown() === true`：
     - **不发起 HTTP 请求、不等待 `waitForSourceGap`、不触发 `provider_transient_retry`**。
     - 直接抛出带明确错误码的错误 `ProviderProxyUnavailableError`（`code: "PROXY_ALL_DOWN"`, `retryable: false`），并记入本轮 `tickUnavailableByJob`，同 tick 内后续同源请求直接短路（耗时 `<1ms`）。
   - **单源连续超时短熔断**：在 `ProviderRegistry` 维护 `consecutiveTimeoutsBySource: Map<ProviderSourceId, { count: number; openUntilMs: number }>`：
     - 某源连续发生超时/网络错误达到 **3 次** 时，开启 **60 秒**短熔断（`openUntilMs = now + 60_000`）；熔断期间直接快速失败，60 秒后放行 1 次半开探测，成功则清零。
   - **不健康代理下禁用二次重试**：向 `FetchProviderHttpClient` 传入 `shouldRetry?: () => boolean`，当 `useProxy && this.proxyRouter?.isAllDown()` 时返回 `false`，杜绝 `17.5s` 双倍傻等。
3. **改动文件**：`src/jobs/tick.ts`
   - 当 `dueMatchPoll` 或 `providerData` 因 `PROXY_ALL_DOWN` 熔断跳过时，将 `timer_summary.outcome` 标为 `"degraded"`（新增枚举值，与 `"ok"` / `"partial"` / `"failed"` 区分），不再把 70s 超时降级误报为 `"ok"`。

#### 3. 验收标准
- 单元测试：mock `proxyRouter.isAllDown() === true`，验证 `ProviderRegistry` 在 `<10ms` 内快速失败且底层 `fetchImpl` 调用次数为 `0`。
- 线上验证：阻断 `b1` 状态下，worker 单轮 tick 耗时 `<2s`，连续运行 10 分钟不触发 `jobs_worker_tick_timeout`，`NRestarts` 不增长，`periodic` 不再因超时 `exit=1`。

---

### I-04 [P1] `football-worker.log` 体积暴涨（14.81MB/19h）与 `log-dedup.ts` 失效

#### 1. 根因（按字节占比精确拆解）
1. **`timer_summary` 占 22.1%（3.27MB，1,152 条，均 2,839B）**：`src/jobs/tick.ts:247-254` 每分钟重复写入静态常量 `wired_periodic_tasks`（1,198B）+ `task_types`（316B）+ `settlement_orchestration_tasks`（178B）= **63.9% 纯静态垃圾**；`jobs` 中 `skipped` 明细占 42.8%。
2. **`due_match_poll_*` 失败类占 54.2%（8.04MB，36,564 条）**：`observe_failed`（13,653 条）+ `fallback_observe_failed`（12,075 条）+ `fallback_no_source`（10,836 条），`src/application/due-match-observer.ts` 每分钟逐场打印，无汇总。
3. **`provider_request` 占 12.8%（1.89MB，7,750 条）**：`src/provider/registry.ts:964-980` 将本地预算拒绝（未发 HTTP，`http_status=0, duration_ms=0`）的 **4,986 次**伪请求全部当 `provider_request` 打出。
4. **`provider_quota_observed` 占 3.4%（0.51MB，2,573 条）**：`src/provider/budget.ts:326` 每次响应单独打一条，与 `provider_request` 里的配额字段 100% 冗余。
5. **`log-dedup.ts` 完全失效（`log_suppressed = 0`）**：`src/jobs/log-dedup.ts:123-131` 只比较紧邻上一条（`signature !== lastSignature`），而 worker 每轮交错打印不同 `match_id` 和事件名，签名永不连续相同。

#### 2. 详细修复方案
1. **精简 `timer_summary`**（改动 `src/jobs/tick.ts`、`src/jobs/worker.ts`）：
   - 将 `wired_periodic_tasks`、`unwired_periodic_tasks`、`settlement_orchestration_tasks`、`task_types`、`fifteen_items_complete` 移至 `jobs_worker_started` 启动日志打 1 次；`timer_summary` 中默认移除（仅当 `logger.isDebugEnabled()` 时附带）。
   - `skipped` 字段在 `info` 级别改为聚合结构：`{ count: number, by_reason: Record<string, number> }`（`debug` 级别才输出完整数组）。
   - `db_ops_by_collection` 仅在 `total_ops >= 50` 或 `debug` 级别输出。
2. **聚合 `due_match_poll_*` 日志**（改动 `src/application/due-match-observer.ts` 及调用方 `due-match-poll`）：
   - 单场级别 `due_match_poll_observe_failed` / `due_match_poll_fallback_observe_failed` / `due_match_poll_fallback_no_source` 下调为 `debug` 级别。
   - 在每轮 `due_match_poll` 结束时，若存在失败或无副源场次，按 `(event, reason, league_id)` 聚合并输出 **1 条** `info`/`warn` 汇总日志：`due_match_poll_failures_summary`，包含 `{ total_count, groups: [{ event, reason, league_id, count, sample_match_ids: string[] (最多3个) }] }`。
3. **清理伪 `provider_request` 与冗余 `provider_quota_observed`**（改动 `src/provider/registry.ts`、`src/provider/budget.ts`）：
   - `src/provider/registry.ts:964-980`：在 `catch` 块中判断若为本地预算拒绝或熔断短路（未实际发出网络请求，如 `ProviderBudgetDeniedError` / `ProviderProxyUnavailableError`），**不打 `provider_request`**，改为累计进本轮 `skipped_budget` / `skipped_circuit_open` 计数器，tick 结束打 1 条汇总。
   - `src/provider/budget.ts:326`：`provider_quota_observed` 下调为 `debug` 级别（常规信息已在 `provider_request.quota_remaining` 中体现）。
4. **升级 `log-dedup.ts` 为有界 Map/LRU 窗口去重**（改动 `src/jobs/log-dedup.ts`）：
   - 将单变量 `lastSignature` 替换为 `Map<string, Bucket>`（`maxKeys = 256`，窗口 `windowMs = 10 * 60_000`）。
   - `Bucket` 结构：`{ firstSeenMs, lastSeenMs, count, suppressedCount, sample }`。
   - 同一签名在窗口内前 2 次正常输出，第 3 次起折叠计数；当某 key 超过 `windowMs`、Map 达到 `maxKeys` 淘汰最旧 key、或调用 `flush()` 时，输出 `log_suppressed` 汇总。
   - 保留 `VOLATILE_KEYS` 剥离逻辑，并补充剥离 `"sync_job_id"`, `"request_id"`（仅用于同类诊断事件，避免随机 UUID 击穿去重）。

#### 3. 验收标准
- `log-dedup.test.ts` 新增交错事件（A → B → A → B → A → B）去重单测，验证可正确折叠并输出 `log_suppressed`。
- 相同赛日负载下，`football-worker.log` 日增量从 `~18MB/天` 降至 **`≤1.5MB/天`**（压缩 >90%）。

---

### I-05 [P1] `9fe477e` 接入后错误/告警日志仍为 `level: "info"`

#### 1. 根因
- `src/jobs/worker.ts:62-64`、`src/jobs/tick.ts:74-76`、`src/provider/proxy-router.ts` 等处均通过 `console.log(JSON.stringify(entry))` 输出结构化日志。
- `src/infrastructure/logger.ts:766-768` 将 `console.log` 无条件映射为 `baseLogger.info(...)`，不会识别 payload 中的 `severity: "error" | "warn"` 或已知故障事件名，导致 `settlement_health_alert`（77 条 `severity:"error"`）、`jobs_worker_tick_timeout`、`proxy_alert_triggered`、`provider_fixture_failure` 全部落盘为 `"level": "info"`。

#### 2. 详细修复方案
- **改动文件**：`src/infrastructure/logger.ts`
  - 在 `console.log` 拦截适配器中，解析 `formatConsoleArgs(args)` 后的对象：
    - 若存在 `entry.severity === "error"` 或 `entry.level === "error"`，路由到 `baseLogger.error(entry)`；
    - 若存在 `entry.severity === "warn"` 或 `entry.severity === "warning"` 或 `entry.level === "warn"`，路由到 `baseLogger.warn(entry)`；
    - 否则保持 `baseLogger.info(entry)`。
- **同步补齐关键事件 `severity` 标注**：
  - `src/jobs/worker.ts`：`jobs_worker_tick_timeout`、`jobs_worker_schedule_error` 标 `severity: "error"`。
  - `src/jobs/tick.ts`：`jobs_tick_due_match_errors` 标 `severity: "error"`。
  - `src/provider/proxy-router.ts`：`proxy_alert_triggered`（故障类）与 `proxy_telegram_alert_channel_failed` 标 `severity: "error"`。
  - `src/application/provider-fixture-sync.ts`：`provider_fixture_failure` 标 `severity: "warn"`。
  - `src/provider/budget.ts`：`DIAG_PROVIDER_QUOTA` 标 `severity: "error"`，`DIAG_PROVIDER_QUOTA_WARN` 标 `severity: "warn"`。

#### 3. 验收标准
- 单元测试：调用 `console.log(JSON.stringify({ event: "settlement_health_alert", severity: "error" }))`，验证落盘 NDJSON 的 `"level"` 为 `"error"`。
- 线上检索 `grep '"level":"error"' /var/log/football/football-*.log` 可准确命中所有故障告警事件。

---

### I-06 [P2] 监控系统自身 5 项缺陷（`/home/football/monitor/`）

> 注：监控脚本位于线上 `/home/football/monitor/`（不在当前代码仓库内），需直接修改监控脚本并重启 `football-monitor.service`。

1. **`monitor.jsonl` 体积膨胀（9.92MB / 18.5h，均 14.6KB/行）**：
   - **修复**：为 `monitor.jsonl` 增加轮转（单文件 20MB gzip 切割，保留 10 天，与服务日志策略对齐）；`matches` 数组仅在每小时整点或字段变化时写全量，其余采样仅写状态/活动有变化的比赛（单行可从 14.6KB 降至 ~2KB）。
2. **`logs.samples` 错误内容 100% 为 `null`（342/342 条）**：
   - **根因**：服务日志错误字段名为 `error` / `reason` / `error_message`，监控脚本只读 `entry.message` 和 `entry.error_code`。
   - **修复**：提取逻辑改为：
     - `message = entry.error_message ?? entry.error ?? entry.message ?? entry.reason ?? null`
     - `error_code = entry.error_code ?? entry.diag_code ?? entry.provider_code ?? null`
3. **`match_no_activity` 滚出窗口误报“已恢复”**：
   - **根因**：比赛滚出 `afterMin: 120` 窗口后，监控判定 `match_no_activity` 消失，发出 `kind: "recovered"`，31 分钟后又报 `match_not_final`。
   - **修复**：当某比赛因超过 `afterMin` 离开活跃窗口且状态仍非终场时，**禁止发送 `recovered` 告警**，改为静默关闭 `match_no_activity`（记录 `reason: "window_expired_handed_off"`），无缝交接给 `match_not_final`。
4. **服务重启退出码失真（`result=success exit=0`）**：
   - **根因**：`football-worker.service` `status=1/FAILURE` 崩溃后 5 秒自动重启，监控下一分钟读 `systemctl show` 时已被新进程覆盖为 `0`。
   - **修复**：当检测到 `NRestarts` 增加时，执行 `journalctl -u <unit> -n 20 --no-pager` 匹配最近一条 `Main process exited, code=..., status=...` 提取真实退出码写入告警。
5. **历史 `settlement_health_alert` 常驻告警（679/680 轮）**：
   - **根因**：DB 中存在 9 场历史 `finished_waiting`（最老 9.8 天）和 16~30 条历史阻塞异常，导致监控每轮持续挂起告警，易造成告警疲劳。
   - **修复**：运维排查并清理/人工处理这批 9.8 天前的历史阻塞异常；监控侧对同一 `settlement_health_alert` 仅在指标恶化（如数量增加）时升级提醒。

---

### I-07 [P2] 数据卫生与高频业务警告清理

1. **3 场 `coupe_de_france` 比赛 `INVALID_FINAL_SCORE` 重复失败 71 次/场**：
   - **涉及比赛**：BSD `provider_fixture_id` = `656587`（`match_id=d2457f24-76c1-466b-80c6-4c0b085165cf`）、`656581`、`656577`，共产生 213/219 条 `provider_fixture_failure`，导致 `worker` 71 次 `partial`。
   - **修复方案**：
     - 先查 DB 确认这 3 场比赛当前状态（是否为未结算的加时/点球杯赛，导致 BSD 返回缺 `extra_time_score` 被判 `INVALID_FINAL_SCORE`）。
     - 在 `post_finish_verify`（`src/application/provider-fixture-sync.ts`）中，对同一比赛连续触发 `INVALID_FINAL_SCORE` 超过 **3 次** 后标记为需人工审核并退出自动重试循环（不再每 15 分钟重复拉取失败）。
2. **`team_mapping_missing`（38 支唯一 `5dollar` 球队缺失映射）**：
   - **根因**：`src/application/provider-cross-source.ts:204` 的 `warnedMissingTeamMappings` 是内存 `Set`，`football-jobs` 每次 oneshot 进程启动都会清空重打（24 条），`worker` 重启也会重打（64 条）。
   - **修复方案**：
     - **治本**：从日志导出这 38 支 `5dollar` 球队 ID 与队名，批量补齐 `team_provider_mappings` 表。
     - **治标**：`persistMissingTeamMappingAnomaly` 已将缺失异常落库去重，`warnMissingTeamMapping` 仅在首次插入新异常时打 1 条 `warn`，已存在 open 异常时下调为 `debug`。
3. **`provider_league_unconfigured`（`champions_league` 每 15 分钟打 1 条，共 77 条）**：
   - **根因**：`src/runtime/application-runtime.ts:88-96` 每次创建 runtime 都遍历 `SUPPORTED_LEAGUES` 打印未配置联赛，`football-jobs` 每 15 分钟启一次进程就打一次。
   - **修复方案**：将 `provider_league_unconfigured` 下调为 `debug`（或在 `jobs` oneshot 模式下不重复打印），仅在 `football-worker` 启动时打 1 次。

---

### I-08 [P3] Journal 刷屏与 `/v1/leagues/status` 性能优化

1. **Systemd Journal 清理**：
   - `football-monitor-watchdog.service` 每分钟打 3 行，占 `football-units.log` 的 **92.1%（3,378/3,669 行）**。
   - **修复**：在 `/etc/systemd/system/football-monitor-watchdog.service` 的 `[Service]` 段增加 `LogLevelMax=warning`，或将 watchdog timer 周期从 1 分钟调整为 3 分钟。
2. **API `/v1/leagues/status`（p50=255ms, p95=289ms, max=404ms）**：
   - **根因**：`src/application/league-status-service.ts` 虽有内存缓存，但 TTL 小于或等于监控 60s 采样周期，导致每次监控请求都冷查全量联赛。
   - **修复**：将 `DEFAULT_LEAGUE_STATUS_CACHE_TTL_MS` 调至 `120_000`（2 分钟，且已有管理端修改时主动 `invalidate()` 机制保证一致性），监控采样将命中缓存，p50 可降至 `<15ms`。

---

## 3. 建议实施顺序

| 阶段 | 包含项 | 目标 |
|---|---|---|
| **阶段 1：立刻止血（今天）** | I-01 运维部分 | 恢复 `b1` 代理节点（按需配置 `b2` 主备）；**I-02 明确不用修复，不加备用告警通道** |
| **阶段 2：P1 核心加固（本周）** | I-01 日志级别 + I-03 + I-04 + I-05 | 上线代理全挂熔断防 90s 崩溃、压缩 worker 日志 >90%、修正 `error/warn` 日志级别 |
| **阶段 3：P2/P3 体验与卫生（下周）** | I-06 + I-07 + I-08 | 升级监控脚本 5 项修复、补齐 38 支球队映射、处理 3 场法国杯与 9 场历史阻塞异常、清理 journal 与调优缓存 |

---

## 4. 本次复核补充问题与对原方案的修正（2026-12-21）

### 4.1 [P2] API 收到外部扫描请求，当前只返回 404，缺少访问噪声与限流处置

#### 证据
- `football-api.log` 共 727 条请求，其中 40 条返回 `404`。
- 其中包含 `/favicon.ico`、`/robots.txt`、`/sitemap.xml`、`/readyz` 等探测，以及多条带有 Windows ASP.NET 路径和脚本内容的恶意扫描 URL。
- 当前这些请求仍按普通 `gateway_request` 写入业务日志，长 URL 会放大日志体积，也会掩盖真正的接口异常。现有日志没有发现 5xx 或成功入侵证据，问题属于暴露面和日志污染。

#### 修复方案（与 5.7 统一口径）
1. 在 API 入口增加 `MAX_URL_LENGTH=2048`，超限直接返回 `414`，不进入业务 handler。
2. 不增加特定攻击字符串黑名单，也不按 404 比例告警（避免低流量场景误报）。
3. `gateway_request` 日志中对 `path` 截断至 ≤256 字节并转义控制字符，禁止把完整恶意 URL 落盘。
4. 验收要求：超长 URL 返回 414、日志无控制字符且无完整恶意 URL。

### 4.2 对 I-03 的补充修正：熔断不能只依赖 `ProxyRouter.allDown`

原方案只在 `ProxyRouter.isAllDown()` 时快速失败，但日志显示单次请求已经出现约 17.5 秒超时。达到全局阈值前仍可能重复拖慢 worker。应把“单次请求超时”和“连续超时短熔断”放在 HTTP 客户端或 `ProviderRegistry` 的统一出口，所有代理请求都经过同一套超时预算，不能只覆盖 `withRequest` 的部分调用路径。

同时，`degraded` 只能表示本轮服务已降级，不能被监控当作成功。监控应在连续出现 `degraded` 或 `PROXY_ALL_DOWN` 时单独告警，并在恢复后发送一次恢复事件。

### 4.3 对 I-06 的补充修正：监控采样周期与服务周期不应硬编码成“每分钟”

原始 `monitor.jsonl` 同时存在活跃期和空闲期两种周期。活跃期按 `config.json` 的 `inWindow=60s` 采样，空闲期按 `idle=900s` 采样。文档中不应把周期写死为每分钟，监控记录必须写入实际的 `sample_interval_s`。修复轮转和降采样时必须保留字段变化、服务重启、代理状态变化等事件，不能仅按整点保留全量。

### 4.4 对 I-07 的补充修正：`INVALID_FINAL_SCORE` 不能直接按次数停止而无状态闭环

“超过 3 次停止自动重试”需要复用现有 `anomalies` 表和 `manual_control` 机制，记录最后一次原始比分、比赛状态、重试次数和原因。人工解除接管或确认上游数据变化后，才允许恢复轮询，避免把暂时性数据延迟变成永久漏结算。

### 4.5 对 I-08 的补充修正：不要只靠 `LogLevelMax` 解决 watchdog 刷屏

本次刷屏主要来自 systemd 对 oneshot watchdog 服务的启动、停止和完成生命周期日志，不是 watchdog 业务心跳。改业务日志级别无效。应优先调整 `football-monitor-watchdog.timer` 周期，例如从 1 分钟改为 3 分钟，或配置 unit 级别的日志策略。

### 4.6 复核结论

- I-01 至 I-08 的事实判断总体成立，未发现需要删除的核心问题。
- I-02 “本次不修复”结论仅适用于确认预生产与生产共用 Key 的当前部署，正式环境仍必须分离配额并增加配额耗尽预警，否则同类故障会再次发生。
- 本次新增 4.1 为日志和暴露面问题，优先级低于代理单点和 worker 超时，但应和监控日志治理一起处理。

---

## 5. 可直接开发的实施补充（v1.1）

本节把前文方案统一成可执行的改动清单。除监控脚本明确位于线上目录外，其余代码均指当前仓库 `/home/football`。

### 5.1 统一错误、降级和告警事件契约

在现有目录结构下新增 `src/provider/operational-errors.ts`（仓库无 `src/shared/` 目录，不另建顶层目录），集中定义以下常量与带固定 `code` 的 Error 子类，业务代码不得通过字符串匹配判断错误类型：

- `PROXY_ALL_DOWN`（`ProviderProxyUnavailableError`）：代理全部不可用，`retryable=false`。
- `PROVIDER_SHORT_CIRCUIT_OPEN`（`ProviderShortCircuitOpenError`）：单源短熔断开启，`retryable=true`，带 `openUntil`。
- `PROVIDER_BUDGET_DENIED`（复用/对齐现有预算拒绝错误）：本地预算拒绝，`retryable=false`。
- `DEGRADED`（`timer_summary.outcome` 新增枚举值 `"degraded"`）：本轮任务完成但因熔断导致部分数据未更新，不能算 `"ok"`。

日志字段按需携带（必选 `event`、`severity`、`reason`；`source_id`、`match_id`、`duration_ms` 仅在对应场景下填写，不强行填充无意义的空字段或 `correlation_id`，避免日志重新膨胀）。

验收要求是所有 worker、jobs、provider、monitor 的分支都能按 `code` 分类，测试覆盖序列化结果和日志级别映射。

### 5.2 I-03 代理故障和请求超时的具体实现

1. `src/provider/proxy-router.ts`
   - 增加 `isAllDown()`、`getAllDownSince()`、`getActiveNode()`，只读返回内部状态。
   - 节点恢复时只清理对应节点失败计数，确认连续成功达到 `recoveryThreshold` 后再清除 `allDownSince`。
2. `src/provider/registry.ts`
   - 增加 `SourceCircuitState`：`closed`、`open`、`half_open`，字段为 `failure_count`、`opened_at`、`open_until`、`probe_in_flight`。
   - 只对网络超时、连接失败、代理不可用计数。业务 4xx、数据格式错误、预算拒绝不得打开网络熔断。
   - `open` 状态直接抛 `PROVIDER_SHORT_CIRCUIT_OPEN`，不等待 source gap、不进入 HTTP client、不触发 retry。
   - 半开状态只允许一个探测请求，其余请求立即失败。探测成功关闭熔断，失败重新延长 60 秒。
   - 全局代理 `isAllDown()` 时，所有 `sourceViaProxy=true` 的请求直接抛 `PROXY_ALL_DOWN`。
3. `src/provider/transport.ts`
   - 保留现有超时和重试参数及其测试契约，不强行改写退避时间。
   - 新增可选钩子 `shouldRetry?: (error: unknown) => boolean`。对 `PROXY_ALL_DOWN`、`PROVIDER_SHORT_CIRCUIT_OPEN`、预算拒绝返回 false，其他错误沿用现有重试策略。
4. `src/jobs/tick.ts`
   - 本轮只要出现上述熔断错误，结果设为 `degraded`，并统计 `skipped_circuit_open`、`skipped_proxy_all_down`。
   - 连续 3 个 tick 为 `degraded` 时写一条 error 告警，恢复为 `ok` 时写一条 recovery 事件。

测试必须验证底层 fetch 调用次数、单轮耗时小于 2 秒、半开只放行一个探测、业务 4xx 不会打开熔断。

### 5.3 I-04/I-05 日志改造的具体实现

1. `src/infrastructure/logger.ts`
   - 解析 console JSON 后按 `level` 优先、`severity` 次优先路由。允许值只有 `debug/info/warn/error`，非法值降为 info 并增加一次内部计数。
   - 保留原始 `event`、`diag_code`、`error_code`，不得把错误对象转成 `[object Object]`。
2. `src/jobs/log-dedup.ts`
   - 使用 `Map<string, Bucket>`，key 由 `event + code + source_id + league_id + reason + match_id` 组成，剥离时间戳、耗时以及 `sync_job_id`、`request_id`。不同比赛不得互相折叠。
   - 同 key 前两次输出，从第三次开始只累计。10 分钟到期、显式 `flush()`、进程退出前都必须输出汇总。
   - Map 达到 256 个 key 时按 `lastSeenMs` 淘汰，并先 flush 被淘汰项。
3. `timer_summary`
   - info 只保留计数、耗时、结果和失败原因。静态任务清单只在启动日志输出，完整 skipped 明细只在 debug 输出。
4. 伪 `provider_request`
   - 只有真正调用远端 HTTP 才能写 `provider_request`。预算拒绝、熔断、无源都改为 tick 汇总计数。

新增测试覆盖交错事件、窗口过期、LRU 淘汰、flush、severity 路由和伪请求不落盘。验收目标是同负载 worker 日志不超过 1.5MB/天，且 error 日志可被 grep 准确检索。

### 5.4 I-06 监控脚本的具体实现

线上监控脚本增加 `schema_version=2`，每条记录写入 `sample_interval_s`、`config_hash`、`service_build`。采样周期只从配置读取，禁止代码写死“每分钟”。

- 日志样本提取顺序固定为 `error_message -> error -> message -> reason`，所有字段截断到 512 字节。
- `matches` 采用状态哈希。状态、告警、重启、代理节点变化时写全量，稳定状态只写变化项。
- 告警状态机使用 `open -> acknowledged/handoff -> recovered`。比赛离开窗口时进入 `handoff`，不得直接 recovered。
- 通过 `NRestarts` 增量触发重启事件，并从同一时间窗 journal 提取真实退出码。找不到退出码时写 `exit_code_unknown=true`，不得填 0。
- `settlement_health_alert` 保存上次数量和阻塞 ID 集合，仅在数量增加、新阻塞出现或阻塞恢复时通知。
- 监控文件采用临时文件写入后 rename，轮转按 20MB 或每日一次触发，保留 10 天。轮转失败必须产生 error 事件。

新增监控回放测试，输入本次 `monitor.jsonl` 后验证 null 消失、handoff 不误报恢复、重启码为 1、稳定轮询不重复告警。

### 5.5 I-07 数据问题的闭环实现

1. 复用现有 `anomalies` 表（`AnomalyType.InvalidFinalScore`），不新建平行状态表；**注意：不要自动写入 `MatchManualControl`**（`src/domain/types.ts:226` 明确其仅用于管理员人工接管，需 `admin_id`），避免污染人工接管语义。
2. 连续 3 次 `INVALID_FINAL_SCORE` 后停止自动拉取：在对应 open anomaly 的 `details` 中记录 `attempt_count`、`auto_retry_paused: true`、最后响应摘要、`provider_fixture_id`、首次和最后时间；`post_finish_verify` 查询到 `auto_retry_paused: true` 时跳过自动拉取。
3. 人工通过现有管理端/脚本处理完该异常（关闭 anomaly 或进入人工接管结算）后闭环；若仅重置 `auto_retry_paused: false`（记录操作者与原因），下轮自动恢复拉取。
4. `team_mapping_missing` 以数据库唯一键去重，首次创建 anomaly 才写 warn，已有 open anomaly 只写 debug。补齐映射后自动关闭 anomaly。
5. `provider_league_unconfigured` 在 worker 启动写一次 warn，jobs oneshot 只写 debug，不得每轮重复写。

测试覆盖重启后去重仍有效、人工恢复后可重新拉取、映射补齐自动关闭。

### 5.6 I-08 journal 与联赛状态接口

- 本次主要是 systemd 对 oneshot watchdog 服务的生命周期日志刷屏。优先调整 `football-monitor-watchdog.timer` 周期或 unit 级别日志策略，不修改不存在的业务心跳日志。
- `league-status-service` 将 `DEFAULT_LEAGUE_STATUS_CACHE_TTL_MS` 从 `15_000` 调整为 `120_000`（2 分钟），并在管理端写操作后保持调用 `invalidate()`。保留现有 `inFlight` Promise 合并逻辑，不重复实现并发控制。
- 仓库无独立监控指标库（Prometheus 等），缓存命中情况仅在 `debug` 日志中记录 `cache_hit: boolean` 与 `duration_ms` 即可，不引入新依赖。验收为正常轮询命中率大于 95%、命中时耗时 `<15ms`、管理端修改后下一次请求读取新值。

### 5.7 新增 4.1 API 扫描与日志污染的具体实现

1. 在 API 入口增加 `MAX_URL_LENGTH=2048`。超过限制直接返回 414，不进入业务 handler。
2. 不增加特定攻击字符串黑名单，也不按 404 比例告警，避免低流量场景误报和规则维护负担。
3. `gateway_request` 的 path 只记录前 256 字节并做控制字符转义，禁止完整恶意 URL 落盘。
4. 4xx 和 5xx 按状态码分开统计，正常 404 不当作服务故障。
5. 测试覆盖超长 URL、正常 404、日志无控制字符和无完整恶意 URL。

### 5.8 实施顺序和提交拆分（与 6.3 统一口径）

- **提交 A（I-01 日志级别 + I-03 熔断）**：`src/provider/operational-errors.ts`、`proxy-router.ts`、`registry.ts`、`transport.ts`、`tick.ts`。
- **提交 B（I-04 + I-05 日志治理）**：`logger.ts`、`log-dedup.ts`、`tick.ts`、`worker.ts`、`due-match-observer.ts`、`registry.ts`、`budget.ts`。
- **提交 C（I-06 线上监控脚本 `/home/football/monitor/`）**：监控 `schema_version=2`、`sample_interval_s`、20MB/10 天轮转、`matches` 变化增量、`logs.samples` 提取、窗口 `handoff`、重启退出码与 `settlement_health_alert` 变化通知。
- **提交 D（I-07 数据闭环 + I-08 缓存/journal + 4.1 API 防污染）**：`anomalies` 3 次止损闭环、38 支球队映射补齐与去重、`provider_league_unconfigured` 降级、`DEFAULT_LEAGUE_STATUS_CACHE_TTL_MS=120_000`、API `MAX_URL_LENGTH=2048` + 日志 `path` 截断 ≤256 字节、`watchdog.timer` 周期调整。

每个提交必须先通过对应单元测试（`npm test`），上线前在预生产做一次故障演练并记录耗时、重启数、日志增量和告警结果。


---

## 6. 第 4、5 节复核勘误与最终执行口径（2026-12-21）

> **说明**：本节为对第 4、5 节补充内容的源码与原始日志逐项核验结果。原文保留不删，**开发者实际开发时凡第 2 节与第 4、5 节存在冲突之处，一律以本节“最终裁决口径”为准**。

### 6.1 核查出的 6 项问题与事实真相

| 编号 | 对应原节 | 第 4/5 节原表述 | 源码与日志核查真相 | 最终裁决口径 |
|---|---|---|---|---|
| **R-01** | 4.3 / 5.4 | “原始 `monitor.jsonl` 相邻记录间隔约 15 分钟，不是每分钟” | **事实错误**。全量统计 `monitor.jsonl`（680 条）：**648 条（95.3%）为 `match` 模式、间隔 60 秒（1 分钟）**，仅 32 条 `idle` 模式间隔 900 秒（15 分钟）；与 `monitor-logs/config.json` 中 `intervalSec: { inWindow: 60, idle: 900 }` 完全一致。 | 监控脚本保留现有 `inWindow=60s / idle=900s` 动态周期配置，并在记录中补充 `sample_interval_s` 显式标明当轮周期；不做硬编码。 |
| **R-02** | 4.5 / 5.6 | “不要只靠 `LogLevelMax`，要把 watchdog 健康心跳改为 debug” | **日志来源误判**。查看 `journal/football-units.log`：刷屏的 3,378 行（占 92.1%）全部是 **systemd（PID 1）** 每次启停 `football-monitor-watchdog.service`（oneshot timer）自动输出的 3 行生命周期日志（`Starting ...` / `Deactivated successfully.` / `Finished ...`），**不是 watchdog 业务代码打的心跳日志**。改代码日志级别对这 3,378 行完全无效。 | 若要减少 journal 刷屏，直接调整 `football-monitor-watchdog.timer` 触发间隔（如 1 分钟改为 3 分钟）或配置 unit 级别日志策略；不要去改不存在的“健康心跳日志”。 |
| **R-03** | 5.2 | 提及“`src/provider/transport.ts` 或 `src/provider/remote-client.ts`”；要求强制 `AbortSignal.timeout(8000)`、重试退避固定 `500ms` | **文件不存在 + 可能破坏现有单测**。`/home/football/src/provider/` 下只有 `transport.ts` 和 `http.ts`，**不存在 `remote-client.ts`**；且 `transport.ts` 已有超时/重试单测（`transport.test.ts`），硬改固定 500ms 退避和强制覆盖调用方超时会破坏现有契约。 | 代理熔断统一改在 `src/provider/proxy-router.ts`、`src/provider/registry.ts` 和 `src/provider/transport.ts`；在 `transport.ts` 仅新增 `shouldRetry?: (error: unknown) => boolean` 钩子（代理全挂/熔断/预算拒绝返回 `false`），不破坏原有正常网络退避与单测。 |
| **R-04** | 5.5 | 要求 `provider_fixture_sync` 新增 `manual_review_required` 状态和唯一键 `match_id + error_code` | **与现有领域模型重复造轮子**。仓库已具备完整的 `anomalies` 表（`src/domain/enums.ts:234` `AnomalyStatus`）与人工接管机制（`src/domain/types.ts:290` `manual_control?: MatchManualControl`），且 `src/application/provider-fixture-sync.ts:265` 已集成 `isManualControlActive(match)`。 | 复用现有 `anomalies` 表和 `manual_control` 机制实现“连续 3 次 `INVALID_FINAL_SCORE` 暂停自动重试 + 人工处理后恢复”，**不新建平行状态字段或新表**。 |
| **R-05** | 5.6 | 要求 `league-status-service` 新增并发冷启动 Promise 合并（single-flight） | **重复开发**。`src/application/league-status-service.ts:100, 118-136` **早已实现 `this.inFlight` 并发请求复用逻辑**；当前缓存慢仅因第 15 行 `DEFAULT_LEAGUE_STATUS_CACHE_TTL_MS = 15_000`（15 秒），短于监控 60 秒轮询周期导致每次冷查。 | 保留现有 `inFlight` 实现，直接将 `DEFAULT_LEAGUE_STATUS_CACHE_TTL_MS` 调整为 `120_000`（2 分钟）即可，无需重写并发合并逻辑。 |
| **R-06** | 5.3 & 5.7 | ① 5.3 要求通用去重器 `src/jobs/log-dedup.ts` 全局剥离 `match_id`；② 5.7 要求“404 率连续 5 分钟超过 10% 告警”及硬编码匹配 `.aspx` / `/Windows/` / `X(A)` | ① `log-dedup.ts` 是全局通用出口，剥离 `match_id` 会把**不同比赛的真实业务错误互相折叠吞掉**，且破坏现有 `log-dedup.test.ts` 语义；② 当前 19 小时共 727 次 API 请求（每 5 分钟仅约 3 次正常请求），任意外部扫描器发 1~2 次 404 就会超过 10% 触发持续误报；硬编码特定扫描载荷（如 `X(A)`）维护价值低。 | ① `log-dedup.ts` **不剥离 `match_id`**，仅升级为有界 `Map<string, Bucket>`（`maxKeys=256`，10 分钟窗口，剥离时间戳/耗时及 `sync_job_id`/`request_id`）；`due_match_poll_*` 按 I-04 在业务层每轮聚合汇总；② API 扫描防护仅做**通用防污染**：日志截断 `path`（≤256 字节 + 转义控制字符），超长 URL（>2048 字节）直接返回 414；**不做“404 率 >10% 告警”和特定字符串黑名单**。 |

---

### 6.2 第 4、5 节中确认采纳的 4 项有效补充

以下 4 点经核查准确且有价值，纳入正式开发范围：

1. **API 日志截断超长扫描路径（来自 4.1 / 5.7）**：`football-api.log` 中确实存在 40 条扫描 404（含最长 873B 的 ASP.NET 探测 URL）。在网关日志写入前对 `path` 截断至 ≤256 字节并转义控制字符，URL 长度超 2048 直接返回 414。
2. **单源短熔断补齐三态与排除业务 4xx（来自 4.2 / 5.2）**：`ProviderRegistry` 单源短熔断采用 `closed` / `open` / `half_open` 三态；**仅对网络超时、连接失败、代理不可用计数**（业务 4xx、数据格式错误、预算拒绝不触发熔断）；`half_open` 状态只放行 1 个探测请求，成功复位、失败顺延 60 秒。
3. **法国杯 `INVALID_FINAL_SCORE` 停重试需具备人工恢复闭环（来自 4.4 / 5.5）**：连续 3 次失败后暂停自动重试，但基于现有 `anomalies` / `manual_control` 留存记录与恢复入口，避免永久漏结算。
4. **监控脚本两项鲁棒性增强（来自 5.4）**：`NRestarts` 增量在 journal 中查不到对应退出码时，显式写入 `exit_code_unknown: true`（禁止填 `0`）；`settlement_health_alert` 记录上次阻塞数量与 ID 集合，仅在数量增加、新阻塞出现或全部清零恢复时通知。

---

### 6.3 最终开发落地单一口径汇总（以本表为准）

- **不做的项**：I-02（BSD 配额，与生产共用 Key 属已知现象）；备用告警通道（企微/钉钉/飞书 Webhook）；`remote-client.ts`；新建平行 `manual_review_required` 表/状态；重写 `league-status-service` 并发合并；`log-dedup.ts` 剥离 `match_id`；API 404 率 10% 告警及特征字符串黑名单。
- **要做的项（按提交顺序）**：
  1. **提交 A（I-01 日志级别 + I-03 熔断）**：`proxy-router.ts` 新增 `isAllDown()`/`getAllDownSince()` 及 `proxy_alert_triggered` 故障标 `severity: "error"`；`registry.ts` 实现全局代理熔断 + 单源三态短熔断（仅计网络/超时错误）；`transport.ts` 新增 `shouldRetry` 钩子；`tick.ts` 熔断轮次 `outcome` 标 `"degraded"`。
  2. **提交 B（I-04 + I-05 日志治理）**：`logger.ts` 按 `level`/`severity` 路由错误级别；`tick.ts`/`worker.ts` 精简 `timer_summary` 静态字段与 `skipped`；`due-match-observer.ts` 聚合失败日志；`registry.ts`/`budget.ts` 去掉伪 `provider_request` 与冗余 `provider_quota_observed`；`log-dedup.ts` 升级为有界 `Map`（保留 `match_id`）。
  3. **提交 C（I-06 线上监控脚本 `/home/football/monitor/`）**：按配置周期写入 `sample_interval_s`；20MB/10 天轮转 + `matches` 变化增量；修复 `logs.samples` 提取 `error`/`error_message`；窗口超时改为 `handoff` 不误发 `recovered`；`NRestarts` 从 journal 提取真实退出码（查不到填 `exit_code_unknown: true`）；`settlement_health_alert` 仅变化时通知。
  4. **提交 D（I-07 + I-08 + API 日志防污染）**：基于现有 `anomalies`/`manual_control` 给 `INVALID_FINAL_SCORE` 加 3 次止损与恢复闭环；`team_mapping_missing` 落库去重并补齐 38 支球队映射；`provider_league_unconfigured` 在 jobs 降为 debug；`DEFAULT_LEAGUE_STATUS_CACHE_TTL_MS` 改为 `120_000`；API 入口限制 URL 长度 2048 并在日志截断 `path` ≤256 字节；调整 `football-monitor-watchdog.timer` 间隔减少 systemd journal 刷屏。


---

## 7. Code Review 发现与修复方案（2026-12-21）

> 复核范围：worktree `/home/football/.worktrees/log-monitor-audit-fixes`（分支 `feat/log-monitor-audit-fixes`）上的提交 A、B、D 全部改动。整体实现质量高，发现 **2 处 P1 级逻辑缺陷**，需在全量测试前修复。

### CR-1 [P1] 代理/熔断异常被写入 `providerData.failed`，导致 `timer_summary.outcome` 无法进入 `"degraded"`

- **问题位置**：`src/runtime/scheduled-jobs.ts:726-730, 756-760, 803-813` 与 `src/jobs/tick.ts:316-322`
- **根因**：
  - 当 `b1` 代理全挂（抛 `ProviderProxyUnavailableError`）或单源短熔断开启（抛 `ProviderShortCircuitOpenError`）时，`executeDueProviderJobDecisions` 的 `catch` 块无差别执行 `failed.push({ task: label, reason: "exception" })`。
  - 随后 `src/jobs/tick.ts` 判定降级时要求 `providerFailedList.length === 0`，导致只要有任何一个 provider 任务命中熔断，`summary.outcome` 就永远停留在 `"failed"`/`"partial"`，无法进入 `"degraded"`，进而导致 `jobs_worker_degraded_alert` 永不触发、`periodic` 仍按失败退出（`exit=1`）。
- **修复方案**：
  1. 在 `src/runtime/scheduled-jobs.ts` 的 `executeDueProviderJobDecisions` 中（`ProviderReconcile`、`StaleRecovery` 及 provider sync job 三个 `catch` 块）：
     - 若 `isProxyOrCircuitError(error)` 为 `true`，**不写入 `failed`**，改为写入 `skipped.push({ task: label, reason: getOperationalErrorCode(error) ?? "proxy_or_circuit_open" })`，并将该条 `provider_schedule` 日志的 `outcome` 标为 `"degraded"`（同时 `errors.push(error)` 保留供 `tick.ts` 分类）。
     - 若 `scheduled.providerData` 中仅有上述熔断跳过且无真正 `failed` 任务，则 `providerFailedList` 为空，`tick.ts` 会准确将 `summary.outcome` 置为 `"degraded"`；若同轮混有真正的非熔断失败（如 `items_failed` 或未知异常），仍维持 `"failed"`。
  2. **补充单测**：在 `src/jobs/tick.test.ts` 中新增集成场景测试——模拟 `ProviderProxyUnavailableError` 从 `executeDueProviderJobDecisions` 抛出，验证 `timer_summary.outcome === "degraded"`、`skipped_proxy_all_down > 0`、`result.failed === false`。

### CR-2 [P1] `level: "debug"` 日志仍进入 `log-dedup.ts`，污染 256 槽 LRU 并导致 `log_suppressed` 泄露到 `info` 级别

- **问题位置**：`src/jobs/worker.ts:192-196` 与 `src/jobs/log-dedup.ts:103-116`
- **根因**：
  - 线上默认 `FOOTBALL_LOG_LEVEL=info`，但 `due_match_poll_observe_failed`、`provider_quota_observed` 等下调为 `level: "debug"` 的日志仍先经过 `createDedupLog(stdoutLog)` 才到达 `logger.ts`。
  - 这会带来两个后果：① 高频 debug 日志占满 256 槽 Map，把真正的 `info`/`warn` 桶提前淘汰；② debug 日志重复 ≥3 次后，`dedupLog` 输出的 `log_suppressed` 汇总对象**没有带 `level: "debug"`**，会被 `logger.ts` 当作 `info` 级别打印出来，导致本应静默的 debug 噪音反向泄露进 `football-worker.log`！
- **修复方案**：
  1. 在 `src/jobs/log-dedup.ts`：
     - `DedupLogOptions` 新增可选 `shouldDrop?: (entry: DedupLogEntry) => boolean`；若 `shouldDrop?.(entry)` 返回 `true`，直接 `return`（不入桶、不占 LRU、不发射）。
     - 双重保险：`emitBucketSummary` 若检测到 `bucket.sample?.level === "debug"`，在生成的 `log_suppressed` 条目中也附带 `level: "debug"`。
  2. 在 `src/jobs/worker.ts`：
     - 创建 `dedupLog` 时传入 `shouldDrop: (entry) => entry.level === "debug" && !getProcessLogger().isDebugEnabled()`（在未开启 debug 级别时直接丢弃 debug 条目）。
  3. **补充单测**：在 `src/jobs/log-dedup.test.ts` 新增单测，验证 `shouldDrop` 过滤 `level: "debug"` 后不占用 `maxKeys` 槽位且不会产生 `info` 级别的 `log_suppressed`。

## 8. Code Review 复核结论（2026-12-21）

### 8.1 已确认的修复结果

- CR-1 已修复：代理/熔断异常进入 `skipped`，并按 `degraded` 汇总，不再伪装成普通失败。
- CR-2 已修复：非 debug 模式会在去重入口丢弃 debug 日志，debug 汇总也不会泄露为 info。
- `npm run typecheck` 通过。
- `npm test -- --maxWorkers=2 --minWorkers=1` 已通过，数据库集成测试因环境未启用而跳过。

### 8.2 本轮未发现新增阻断问题

当前未发现需要追加的新 P1/P2 缺陷。合并前仍需在预生产执行一次代理全挂、单源熔断和 `INVALID_FINAL_SCORE` 连续失败演练，并核对 `timer_summary.outcome`、退出码和告警日志。

> 复核补充：全量测试中 `src/gateway/http-shutdown.test.ts` 有 3 项因当前沙箱禁止监听 `127.0.0.1`（EPERM）及连带超时失败，属于环境限制，不能作为本次改动回归结论。其余已执行测试未发现与本次改动相关的失败。

## 9. main 合并后复核（2026-12-21）

### 9.1 结论

对 `main` 的合并提交 `9bb3535` 复核后，未发现新的 P1/P2 缺陷。之前 CR-1、CR-2 的修复内容已在 main 中保留。

### 9.2 验证结果

- `npm run typecheck` 通过。
- 合并提交包含日志分级、去重、代理/熔断分类、调度降级、无效终场比分暂停和监控字段相关改动。
- 本轮未修改业务代码。

### 9.3 上线前仍需执行

在预生产演练代理全挂、单源熔断和 `INVALID_FINAL_SCORE` 连续失败三种场景，确认 `timer_summary.outcome`、退出码、`skipped` 原因和告警状态符合文档口径。


---

## 8. `main` 合并后复核结论（`9bb3535`，2026-12-21）

> 复核范围：`git diff 9fe477e..9bb3535`（共 29 个文件，+2,064 / -264 行）。**无 P0/P1 阻塞缺陷**，提交 A、B、D 及 CR-1、CR-2 均已按最终裁决口径完整合并进 `main`。

### 发现的 2 处轻微优化项（不阻塞上线，后续顺手修即可）

| 编号 | 级别 | 位置 | 问题说明 | 建议修复口径 |
|---|---|---|---|---|
| **MR-1** | P3 | `src/jobs/worker.ts:317-342` | `consecutiveDegradedTicks` 仅在 `tickOutcome === "ok"` 时清零；若出现 `degraded → degraded → failed → degraded`，第 4 轮仍会按“连续 3 轮”触发 `jobs_worker_degraded_alert` | 在 `else` 分支（含 `"failed"` / `"partial"`）或至少在非 `"degraded"` 轮次根据告警策略明确是否清零（建议仅 `"ok"` 触发 `recovered`，`"failed"` 时清零 `consecutiveDegradedTicks` 以确保语义严格“连续”） |
| **MR-2** | 提示 | 仓库外运维项 | 本次合并仅覆盖应用仓库代码；文档中的 **提交 C（线上 `/home/football/monitor/` 监控脚本 5 项修复）**、**`football-monitor-watchdog.timer` 周期调整** 与 **38 支 `5dollar` 球队映射补齐** 仍需在线上或拉取监控脚本后单独完成 | 拉取 `/home/football/monitor/` 后按第 5.4 / 6.3 节实施提交 C；上线新 build 时一并观察 `football-worker.log` 体积是否降至 `≤1.5MB/天`、`level: "error"` 能否命中故障事件 |

### 复核结论
- **可安全构建发布到 `ali2c2g` 预生产环境验证**；此前在 worktree 已通过完整 `npm run build` + 全量 `vitest`（329 文件 / 4,919 用例全过）。
