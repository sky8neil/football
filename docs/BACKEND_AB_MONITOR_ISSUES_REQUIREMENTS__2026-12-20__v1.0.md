# 后端 A/B 服务及监控日志问题排查与修复需求文档（2026-12-20）

- **文档版本**：v1.1（已合入线上 A 端 PostgreSQL 只读核查结果）
- **生成时间**：2026-12-20（北京时间）
- **分析对象**：
  1. `/home/football-logs-20261220-monitor/`（**未解压** B 端 collector `.gz` 归档）
  2. 线上 A 端只读库 `ali2c2g` / schema=`football_prod`（查询时间约 `2026-12-20T00:10Z` / `08:10 +08:00`，仅执行 `SELECT`）
- **当前线上版本（build）**：`20261219-2d5d967`（对应仓库 HEAD `2d5d967`；A 端 `07:11:25Z` 上线并于 `08:38:12Z` 计划内重启，B 端 `07:11:46Z` 上线并于 `08:38:22Z` 计划内重启）
- **本次范围说明**：仅做只读排查并沉淀问题与修复需求，**未修改任何业务代码、配置、数据库或日志文件**。

---

## 一、核心结论（一句话定位 12-19 晚间故障根因）

12-19 晚间故障并非单纯“BSD 上游限流”，而是**四重问题叠加形成的级联事故**：
1. **【主因】`5dollar`（`5d`）与 `sportapi`（`sp`）在线上映射表均为 `0` 行**（`team_src_map=0`、`match_src_map=0`），`5d` 返回了完整的 `FT` 比分（如 `AC Milan 1-1 Como`、`Sevilla 4-0 Racing Santander`），但系统一条都无法匹配（`PROVIDER_DATA_INVALID: team_mapping_missing` 积压 `5dollar=96`、`sportapi=16`），12-19 的 **1,261 次** `5d` 调用全部白费，导致所有五大联赛比赛全部回退打向 `bsd`。
2. **【雪崩】`bsd` 被回退流量 + 杯赛轮询 + 504 重试打满**（`provider_usage` 当天达 **`4,212`**，且 `collector_quota_handle` 有 **`127` 个 `bsd` handle 卡在 `held` 状态 / 冻结 `1,654` 额度**），于 `16:17:25Z` 触发上游 429 `P_RATE_LIMIT` 并阻断近 8 小时（UTC `00:01Z` 重置后，多场停滞赛事立刻经 `bsd` 转为 `finished`）。
3. **【确定 Bug】线上 `football_prod.collector_page` 缺失 `2d5d967` 新增的 `mapping_version` 列**，直接导致 BSD 慢响应/续页路径（`8.4–12.0s`）**30 次 / 21 个独立秒** 触发 PostgreSQL `42703`（`undefined_column`），`collector_page` 历史总行数始终为 `0`。
4. **【确定 Bug / 积压】8 场历史杯赛全部卡在 `bsd` `AET`/`PEN` 的 `INVALID_FINAL_SCORE`**（6 场 `PEN+missing_extra_time`、2 场 `AET+inconsistent_periods`），导致结算健康长期报警且 `periodic` 反复退出码 `1` 触发 `watchdog_stale`。同时线上数据库还暴露出 **local 备份从未成功过（`backup_status` 全空）** 及 **`ops_event` 积压 213 条未关闭记录（含 200 条 `prediction_risk`）**。

---

## 二、数据范围与分析边界

| 数据源 | 路径 / 库表 | 覆盖时间（UTC） | 规模 | 备注 |
| --- | --- | --- | --- | --- |
| A/B 监控 JSONL | `{A,B}/monitor/records/monitor-{A,B}.jsonl` | `2026-12-18T14:56Z .. 2026-12-19T23:29Z` | 931 / 933 条 | 0 解析错误；B 端 `logs.samples` 保留归档期错误摘要 |
| A/B 监控 Journal | `{A,B}/monitor/monitor-journal.log` | `2026-12-19T07:00Z .. 2026-12-19T23:39Z` | 3,612 / 3,614 行 | 常规采样与 watchdog 日志 |
| A 端服务日志 | `A/service-logs/{api,ops,periodic,watchdog,worker}/*.log` | `2026-12-19T07:00Z .. 2026-12-19T23:39Z` | 28,568 行合计 | 全部已解析 |
| B 端 Collector 日志 | `B/service-logs/collector/football-collector_20261219T223301096Z_000001.log` | `2026-12-19T22:33Z .. 2026-12-19T23:39Z` | 1,545 行 | 仅含轮转后的 `5d` 200 OK 请求 |
| B 端 Relay 日志 | `B/service-logs/relay/football-relay_*.log` | `2026-12-19T07:00Z .. 2026-12-19T23:39Z` | 4,319 行 | `relay_probe=3998, relay_notify=315` |
| 线上 PostgreSQL | `ali2c2g` / schema `football_prod`（只读 `SELECT`） | 查询时刻 `2026-12-20T00:10Z` | 58 张表 | 确认了表结构、映射、配额、异常、备份、`ops_event` 全部实况 |
| **未解压归档** | `B/service-logs/collector/..._end-20261219T223301053Z.log.gz` | 文件名 `04:36:58Z .. 22:33:01Z` | 536 KB (gz) / 10.5 MB | **按要求未解压**；仅剩 BSD 429/504 原始响应头如需核对再解压 |

---

## 三、问题总览（按优先级）

| 编号 | 优先级 | 问题摘要 | 主要影响组件 | DB 核实 |
| --- | --- | --- | --- | --- |
| P0-1 | **P0** | **`5dollar` 与 `sportapi` 线上映射表为空（0 行）**，`5d` 返回完整赛果却全部无法匹配（96+16 条 `team_mapping_missing`），1,261 次调用白费并把全部流量压向 `bsd` | `team_src_map` / `match_src_map` / 映射脚本 | **已实锤** |
| P0-2 | **P0** | **线上 `football_prod.collector_page` 缺失 `mapping_version` 列**，BSD 慢响应/续页 30 次（21 个独立秒）触发 PostgreSQL `42703` (`undefined_column`)，表行数恒为 `0` | DB schema / `collector-ledger` / 部署门禁 | **已实锤** |
| P0-3 | **P0** | **`bsd` 配额被打满（4,212 额度，且 127 个 `held` handle 泄漏 1,654 额度）触发 429 `P_RATE_LIMIT`**，`of` 当天已消耗 101/116 额度，导致近 8 小时无 BSD 采集、14 场赛事停滞 | B `collector` / `budget` / `collector_quota_handle` | **已实锤** |
| P0-4 | **P0** | **8 场历史杯赛全部因 `bsd` `AET`/`PEN` 触发 `INVALID_FINAL_SCORE` + `FINISHED_NO_SCORE`**，结算健康长期 `error`（最久 ~8.6 天）；截至 `00:10Z` 待结算 `finished+waiting` 升至 24 场 | A `worker` / `periodic` / `bsd-adapter` / 结算链路 | **已实锤** |
| P1-1 | **P1** | **本地备份 `backup_status` (`local`) 从未成功完成**（`base_id`/`wal_end_lsn`/`recoverable_at`/`verified_at` 全 `NULL`），`ops_event` 挂着 2 条 `backup_broken` | 备份服务 / `ops` / 监控暴露 | **DB 新发现** |
| P1-2 | **P1** | **BSD 上游严重不稳定（504/503/`COLLECTOR_TIMEOUT`）**，偶发 `5d` 504/503，导致 37 次 worker tick 失败与重试放大 | B `collector` / A `worker` / A `periodic` | 日志+DB 确认 |
| P1-3 | **P1** | **杯赛 `INVALID_FINAL_SCORE` 导致 10 次 `periodic_failed`（exit 1）并级联触发 `watchdog_stale` 10 次抖动** | A `periodic` / A `watchdog` | 日志确认 |
| P1-4 | **P1** | **`ops_health` 中 `source:*` 冷却态无自动恢复闭环**（`B:source:5d` 超期 10h+、`B:source:bsd` 超期 8h+），`node_isolated B:bsd` open 超 30h | A `ops` (`main.ts` / `store.ts`) | **已实锤** |
| P1-5 | **P1** | **`provider_stale_recovery` 反复达上限耗尽**；`stale_scheduled_swept` 15 次全为 `scanned=0` | A `periodic` | 日志+DB 部分确认 |
| P2-1 | **P2** | **`ops_event` 积压 213 条未关闭记录**（含 **200 条 `prediction_risk`**），且 `monitor-A.jsonl` 只截断展示前 20 条导致 `backup_broken` 等被隐藏 | A `ops` / 监控采集 | **DB 新发现** |
| P2-2 | **P2** | `scheduler_group_all_deferred_alert` 两次触发整组任务延期 | A `periodic` | 日志确认 |
| P2-3 | **P2** | 结构化日志白名单（`src/shared/service-logging.ts`）过度剥离关键排障字段（`error`、`source_id`、`league_id`、`key_id`、`resets_at`） | `service-logging.ts` | 源码+日志确认 |
| P2-4 | **P2** | 联赛/备用节点/备用源配置问题（`champions_league` 报未配置 68 次、`C:node` `failure_count=8363`、`fd`/`sp` 未有效分担） | 配置 / `ops` | 日志+DB 确认 |
| P3-1 | **P3** | API 偶发 2 条 404（基线极健康）；Relay `relay_notify` 高峰期集中推送 315 条（15点 136 条/小时） | A `api` / B `relay` | 日志确认 |
| P3-2 | **P3** | 12-18 历史已恢复项（单次 `monitor_gap`、旧版 `B` 节点翻转、3 场 `match_no_activity`）及健康资源基线 | A/B 监控 | 已恢复 |

---

## 四、P0 级问题（阻断核心业务，全部已由线上 DB 实锤）

### P0-1：`5dollar`（`5d`）与 `sportapi`（`sp`）映射表为空（0 行），主源数据完全失效并拖垮 `bsd`

#### 线上 DB 与日志实锤证据
1. **映射表缺失**：
   - `football_prod.football_prod_team_src_map` 按 `provider` 统计：`bsd=921`、`openfoot=112`、`football_data=111`，**`5dollar=0`、`sportapi=0`**。
   - `football_prod.football_prod_match_src_map` 按 `provider` 统计：`bsd=2,137`、`football_data=1,602`、`openfoot=108`，**`5dollar=0`、`sportapi=0`**。
2. **异常表直接记录缺失原因**：
   - `football_prod.football_prod_anomalies` 中 `status='open' AND type='PROVIDER_DATA_INVALID'` 共 **120 条**：
     - **`5dollar | team_mapping_missing`: `96` 条**
     - **`sportapi | team_mapping_missing`: `16` 条**
     - `stale_scheduled_swept`: `8` 条
3. **`5d` 实际已返回完整合法 `FT` 赛果（`collector_result` 抽样）**：
   - `league.id` 与 `src/domain/config.ts` 一致（如 `"3405541143"` 意甲、`"4212821298"` 西甲），适配器正常产出 `provider: "5dollar"`、`status.short: "FT"` 和完整比分：
     - `Sassuolo 4-1 Parma`（`2026-12-19T14:00Z`）
     - `AC Milan 1-1 Como`（`2026-12-19T17:00Z`，却一直卡在 `scheduled`！）
     - `Sevilla 4-0 Racing Santander`（`2026-12-19T13:00Z`）
     - `Valencia 0-2 Espanyol`（`2026-12-19T15:15Z`，却一直卡在 `live`！）
4. **资源浪费与级联后果**：
   - `football_prod_provider_usage` 显示 12-19 一天 **`5d` 消耗了 `1,261` 次调用**（`premier_league=345, la_liga=344, bundesliga=291, serie_a=281`），**但因 0 条球队映射，命中率为 0%**。
   - `monitor-A.jsonl` 中 14 场赛事全部显示 `pair_primary: "succeeded"`（仅表示 HTTP 200），实际全部触发 `needsBsdFallbackForMatch()` 回退打向 `bsd`，直至 `16:17:25Z` 将 `bsd` 打到 429。
   - 在 `2026-12-20T00:01Z` `bsd` 配额重置后，`afbe8e74`、`b3c8a544`、`5f37d3bf`、`49442904`、`94466a36`、`a98b0035`、`2becc224`、`78792f57` **立刻经由 `bsd` 转为 `finished`**（而 `36d5fc54`、`33bca4c2`、`0b41471b` 截至 `00:09Z` 仍待 `bsd` 推进）。
   - 同时，早先终场的 3 场五大联赛赛事（`f674313c`、`5499f566`、`f52d7d5c`）上的 `secondary_source_unavailable (5d, fixture_not_found)` 以及 `periodic` 中的 `upcoming_match_team_mapping_missing`，根因同样是 `5dollar` 球队映射为 `0`。

#### 需求与验收要点
- **立即补齐 `5dollar`（及 `sportapi`）球队映射初始化/同步脚本与运维流程**：从 `collector_result` 中已拉回的 `5dollar` 历史响应或全量赛程接口提取 `(provider_team_id, team_name, league_id)`，完成审核入库 `football_prod_team_src_map` 并验证 `ensureCrossSourceMatchMapping` 自动回写 `match_src_map`。
- **修复映射缺失可观测性与门禁**：
  - 将 `5dollar` / `sportapi` 这种**已配置为 primary/secondary 但 `team_src_map=0` 的状态**升级为启动/周期检查告警（而非静默积压在 `non-blocking PROVIDER_DATA_INVALID` 中）。
  - 修正 `pair_primary` 监控语义，区分“HTTP 200 拉取成功”与“场次匹配命中”，避免 `pair_primary=succeeded` 掩盖 0% 命中率。
- **验收标准**：五大联赛 `5dollar` 球队映射覆盖率 100%；`5d` 主源可独立推进 `scheduled -> live -> finished` 并产出比分，不再无差别回退 `bsd`。

---

### P0-2：线上 `football_prod.collector_page` 缺失 `mapping_version` 列，导致 `42703`（30 次 / 21 秒）

#### 线上 DB 与日志实锤证据
- **DB 表结构核查**（`information_schema.columns`）：
  - `football_prod.collector_page` 实际只有 11 列：`batch_id, page_no, request_id, query_hash, node, key_ref, cursor_scope, next_cursor, verified_rows, digest, expires_at`——**明确缺失 `mapping_version` 列**！
  - `SELECT count(*) FROM football_prod.collector_page` = **`0`**（从未成功写入过一行）。
  - 其余表核对通过：`collector_result`（含 `mapping_version` 等全部新列）、`collector_due_poll_pair`（含 `fallback_source_id/priority/next_fallback_sources/fallback_attempts`）、`collector_attempt`（含 `current_page_no/page_in_flight/page_sent_at`）。
- **代码对应**：`2d5d967` 在 `src/infrastructure/postgres-schema.ts:241,298` 新增了 `collector_page.mapping_version`，同时 `src/provider/collector-ledger.ts:1269,1395` 直接执行 `SELECT/INSERT mapping_version`。
- **日志实锤关联**：
  - `due_match_poll_fallback_observe_failed` 中 `error_code="42703"` 共 **30 次**（`13:00:19Z..16:14:27Z`，覆盖 8 场五大联赛赛事），分布在 **21 个独立秒**。
  - 与 `worker` 日志中 `provider_request source_id=bsd status=0 duration_ms>=100ms` 的 **21 条慢响应**（`min=8,386ms, med=9,326ms, max=12,050ms`）**21/21 秒级 100% 重合**，报错均仅晚于请求结束 1ms。
- **信息缺口**：`src/shared/service-logging.ts:674` 白名单未放行 `error` 字段，导致 `42703` 的具体列名报错信息在日志中被剥离。

#### 需求与验收要点
- **修复线上 schema 漂移**：按 `src/infrastructure/postgres-schema.ts:298` 执行幂等列迁移 `ALTER TABLE football_prod.collector_page ADD COLUMN IF NOT EXISTS mapping_version text;`（变更前按规范备份/核验，本次未执行任何写操作）。
- **补齐发布门禁**：发布脚本或服务启动自检必须校验 `buildOpsColumnMigrations` 中声明的所有表和列均已存在，缺失时直接阻断发布或 fail-fast 告警。
- **补充 PG 集成测试**：覆盖 `bsd` 多页/续页写入与读取 `collector_page` 全链路。

---

### P0-3：`bsd` 配额被回退流量与泄漏 `held` handle 消耗至限流（429），`of` 达 101/116

#### 线上 DB 与日志实锤证据
1. **`bsd` 额度消耗远超有效调用**：
   - `football_prod_provider_usage`：
     - **12-18 全天**：`4,305`（`fa_cup=1,570`, `coppa_italia=673`, `copa_del_rey=650`, `serie_a=472`, `coupe_de_france=381`, `bundesliga=226`, `chinese_super_league=146` 等）。
     - **12-19（截止 `16:17:24Z`）**：**`4,212`**（`coupe_de_france=947`, `fa_cup=591`, `chinese_super_league=582`, `la_liga=370`, `premier_league=414`, `copa_del_rey=350`, `coppa_italia=338`, `serie_a=292`, `bundesliga=260`, `efl_cup=65`）。
   - **对照 B 端监控**：`bsd#1` 进程内累计调用为 `2,416`（与 `4,212` 差距巨大，原因包含发布重启重置进程计数，以及多日区间/多页计费与异常未释放）。
2. **`collector_quota_handle` 存在明显 `held` 泄漏**：
   - 全量当前处于 `settlement_state='held'` 的 handle：
     - **`bsd`：`127` 条**（`2026-12-18 20:50+08 .. 2026-12-20 08:01+08`），**合计 `reserved = 1,654`**。
     - `5d`：`1` 条（`2026-12-18 20:50+08`），`reserved = 10`。
   - 仅 12-19 起统计（`created_at >= 2026-12-19T00:00Z`）：`bsd` 有 `38` 条 `held`（`sum_res=768, sum_used=12`）、`1` 条 `settled=false`（`reserved=10`）、`2,570` 条 `settled`（`sum_res=25,736, sum_used=3,536`）。
3. **`bsd#1` 触发 429 与近 8 小时断流**：
   - `16:17:25.461Z` 返回 `P_RATE_LIMIT`（HTTP 429），`16:17:25.525Z` 触发 `DIAG_PROVIDER_QUOTA`，此后直到 `23:39Z` 全量本地拒发（`retry_at=2026-12-20T00:01:06.803Z`）：
     - `skipped_budget=340`（`provider_quota=334, day_limit=3, minute_limit=3`）
     - `due_match_poll_observe_failed (PROVIDER_BUDGET_DENIED/provider_quota)=268`
     - `due_match_poll_fallback_observe_failed (PROVIDER_BUDGET_DENIED/provider_quota)=193`
     - `provider_comparison_skipped=1,808`（`day_limit=908, provider_quota=896, provider_unavailable=4`）
4. **`of` 额度说明（已解开 `73` vs `120` 疑问）**：
   - `football_prod_provider_usage` 显示 12-19 当天 `of` 实际消耗 **`101`**（多条日桶：`72` / `29` / `101`）；`collector_quota_handle` 12-19~20 累计 `settled=116`（`sum_used=116`），已接近 `sources.ts` 中 `daily_prod: 120`（B 端显示 `73` 仅因 `07:11Z`/`08:38Z` 重启重置了内存计数）。
5. **待核查小项**：`15:51:14Z..15:58:00Z` 期间 `5d` 出现 5 次 `status=0` + `skipped_budget(provider_quota)`（早于 `bsd` 429 约 26 分钟），若需精确响应头可在需要时再解压 `.gz` 查看。

#### 需求与验收要点
- 修复 `collector_quota_handle` 长期滞留 `held` 的泄漏路径（对超时/`42703`/异常中断的 attempt 补充对账回收或过期释放机制，并核查 `127` 个存量 `bsd held` handle 对预算统计的影响）。
- 优先落地 P0-1（补齐 `5dollar` 映射）后重新观测 `bsd` 日消耗；同时校准 `bsd`（`daily_prod: 5000` vs 实际在 `~4,200` 触发 429）与 `of`（分桶口径是否重复计数）的配额配置。
- 为杯赛/终场核对预留配额池，并评估为杯赛接入备源（`sp` 当前 0 球队映射且未配置杯赛兜底）。

---

### P0-4：8 场历史杯赛因 `bsd` `AET`/`PEN` 触发 `INVALID_FINAL_SCORE`，结算健康长期 `error`

#### 线上 DB 与日志实锤证据
- `periodic` 共发出 **67 次** `settlement_health_alert`（`2d5d967` 上 66 次 `level=error`）：`finished_waiting=8, waiting_over_30m=8, oldest_waiting_minutes=11,415 → 12,405`（~8.6 天），`open_blocking_anomalies` 由 `16 → 29`（UTC `00:09Z` 降回 21，因 `LIVE_TOO_LONG` 部分收敛）。
- **线上 DB 确认全部 8 场最久积压的 `finished_waiting` 赛事与 8 条 `INVALID_FINAL_SCORE` + 8 条 `FINISHED_NO_SCORE` 一一对应**：

| match_id | 联赛 | 开球时间 (UTC) | `bsd` fixture | 原始状态 | `score_reason` |
| --- | --- | --- | --- | --- | --- |
| `b6b17303-a5d7-473f-aff7-2281c711dbaa` | `fa_cup` | `2026-12-05T15:00Z` | `654265` | `PEN` | `missing_extra_time` |
| `353f6163-579c-491e-a04d-234794017291` | `fa_cup` | `2026-12-06T17:30Z` | `654276` | `AET` | `inconsistent_periods` |
| `3920d7e6-29a9-446d-8471-aea73fdbe786` | `copa_del_rey` | `2026-12-15T20:00Z` | `656646` | `PEN` | `missing_extra_time` |
| `1f4b37ef-1cba-4b30-a1b3-cc9145bc1b3b` | `coppa_italia` | `2026-12-15T20:00Z` | `604410` | `PEN` | `missing_extra_time` |
| `94ad6c39-0888-428e-afc9-1f5d74e2e271` | `coppa_italia` | `2026-12-16T20:00Z` | `604421` | `PEN` | `missing_extra_time` |
| `ce3a3ffa-a105-4e8f-919d-0f6e7133f18f` | `copa_del_rey` | `2026-12-17T18:00Z` | `656657` | `AET` | `inconsistent_periods` |
| `dddc8c62-90fa-4f66-aa3f-2dc0aaef4b26` | `coupe_de_france` | `2026-12-18T17:00Z` | `656579` | `PEN` | `missing_extra_time` |
| `1777d895-c774-4e3f-8c39-db3c592e4e76` | `coupe_de_france` | `2026-12-18T17:00Z` | `656600` | `PEN` | `missing_extra_time` |

- 截至 `2026-12-20T00:10Z`，`finished + settlement_status='waiting'` 的赛事总数已增至 **24 场**（上述 8 场历史杯赛 + 16 场 12-19 刚从 `bsd` 恢复转终场的联赛/法国杯）。
- 另：`open` + `blocking=true` 的 `football_prod_anomalies` 当前共 **21 条**：`INVALID_FINAL_SCORE=8`、`FINISHED_NO_SCORE=8`、`LIVE_TOO_LONG=5`（`ca90a299`、`c79b219e`、`1ecc4cbb`、`e1d5f670`、`ab45ff99`）。

#### 需求与验收要点
- 针对上述 6 场 `PEN + missing_extra_time` 与 2 场 `AET + inconsistent_periods`，核验 BSD 原始比分结构（仓库工作区已有未提交的 `src/application/bsd-cup-three-minute-rule.ts` 等草稿，需结合实测数据收口），完善适配规则或提供明确的人工复核终态。
- 对已确认无法自动修复的 `INVALID_FINAL_SCORE` 场次停止高频重试（当前 `worker` 对 `656579`/`656600` 反复失败 72 次，`periodic` 对 `656657` 失败 5 次），避免白耗 `bsd` 配额。
- 核查 12-19 新转终场的 16 场 `finished+waiting` 赛事是否顺利进入并完成结算。

---

## 五、P1 级问题（稳定性、灾备与告警放大）

### P1-1：【DB 新发现】本地备份 `backup_status` (`local`) 从未成功完成

#### 线上 DB 实锤证据
- `football_prod.backup_status`：
  - `local`: `enabled=true`，但 `base_id`、`timeline`、`wal_end_lsn`、`recoverable_at`、`verified_at`、`manifest_snapshot_id` **全部为 `NULL`**，`updated_at=2026-12-18 20:12:14.484+08`（自初始化后超 36 小时无任何更新）。
  - `cn`: `enabled=false`；`overseas`: `enabled=false`。
- `football_prod.ops_event`：存在 2 条未关闭的 `backup_broken` warning（`phase='insufficient'` 与 `phase='initializing'`，打开于 `2026-12-18 20:12:15+08`）。因 `monitor-A.jsonl` 的 `ops_events_open` 只返回前 20 条，该问题此前被 `prediction_risk` 等事件掩盖。

#### 需求与验收要点
- 排查 A 端本地备份定时任务/权限/WAL 归档配置为何自 `2026-12-18 20:12` 后从未执行成功，确保至少 `local` 备份可周期产出并通过恢复校验（`verified_at` 刷新）。
- 将 `backup_broken` 纳入监控显式告警维度，不被其他 `ops_event` 截断掩盖。

---

### P1-2：BSD 上游严重不稳定（高比例 504/503 与 `COLLECTOR_TIMEOUT`）

#### 证据
- `worker` `provider_request`（含 `2d5d967` + `4f75aa9`）：`bsd` HTTP `504` **52 次**（`p50=8,173ms, p95=12,037ms, max=12,042ms`）、`503` **17 次**（`1–7ms` 快速失败）；`bsd` 200 延迟也偏高（`p50=996ms, p95=6,826ms, max=11,674ms`，对比 `5d` 200 `p50=444ms, p95=881ms`）。
- `periodic` `provider_request`：`bsd` HTTP `504` **16 次**（`200` 仅 41 次）。
- `worker`：`due_match_poll_observe_failed` 含 `504=44, 503=4`；`due_match_poll_fallback_observe_failed` 含 `504=40, 503=32`；`worker_tick_summary failed` **37 次**（`07:02Z..16:17Z`）。
- `5d` 偶发抖动：`14:03:10Z/21Z` 2 次 `504`（`8,172ms`）+ `14:04:00Z` 1 次 `503`（`3ms`）。
- `monitor-B.jsonl` `logs.samples`（免解压读出的归档期摘要）：`COLLECTOR_TIMEOUT` error **48 次**、warn **47 次**。

#### 需求与验收要点
- 针对 BSD 高延迟与 504 优化超时阈值、并发度与同联赛同日合并，降低重试放大；配合 P0-1 补齐 `5d` 映射后可显著减少对 BSD 的实时依赖。

---

### P1-3：杯赛 `INVALID_FINAL_SCORE` 级联触发 `periodic_failed` 与 `watchdog_stale` 抖动

#### 证据
- `periodic_failed` **10 次**（`2d5d967` 9 + `4f75aa9` 1，`error_code=PERIODIC_NONZERO, exit_code=1, duration=14..35s`），每次均连带引发 `watchdog_stale`（`stale=["A:periodic"], reason="exec_failed"`，共 **10 次告警 + 11 次恢复**）。

#### 需求与验收要点
- 解耦单场数据质量阻塞异常（已知 `INVALID_FINAL_SCORE`）与 `periodic` 进程退出码，避免持续产生假性宕机告警风暴。

---

### P1-4：`ops_health` 中 `source:*` 冷却态无自动恢复闭环，`node_isolated` 事件永久滞留

#### 线上 DB 与源码实锤证据
- `football_prod.ops_health`（`2026-12-20 08:10+08`）：
  - `B | source:5d | cooldown | failure_count=1 | consecutive_successes=0 | blocked_until=2026-12-19 22:04:24+08`（**已过期超 10 小时**，期间 `5d` 已连续成功 1,300+ 次）。
  - `B | source:bsd | cooldown | failure_count=1 | consecutive_successes=0 | blocked_until=2026-12-20 00:04:20+08`（**已过期超 8 小时**）。
  - `C | node | isolated | failure_count=8,363 | config_missing`。
- `ops_event`：`node_isolated` (`phase='source_paused'`) 滞留 2 条（`B:bsd` 自 `2026-12-19 01:16+08` 起超 **30 小时**，`B:5d` 自 `2026-12-19 22:03+08` 起）。
- **代码根因**：`src/ops/store.ts:598-634` (`applyBusinessTimeoutPause`) 写入 `scope='source:<provider>'`、`state='cooldown'`，但 `src/ops/main.ts:967` 与 `src/ops/store.ts:1852` 仅按 `target=node` 调用 `resolveEvent("node_isolated", node, ...)`，缺少 `source:*` 的到期恢复与事件关闭逻辑。

#### 需求与验收要点
- 在 `ops` 循环中补齐 `source:*` 状态机闭环：`now >= blocked_until` 且连续成功达标时，CAS 转 `healthy` 并同事务关闭 `node_isolated` (`${node}:${source}`)，同时输出 `ops_state_changed` info 日志。

---

### P1-5：`provider_stale_recovery` 反复触达上限耗尽；`stale_scheduled_swept` 15 次全为 `scanned=0`

#### 证据
- `periodic`：`provider_stale_recovery_capped` 2 次（`cap=10`，`21:31Z`/`22:46Z`），`provider_stale_recovery_exhausted` 3 次（`remaining=9/10/10`，`20:31Z`/`21:31Z`/`22:46Z`）。
- `periodic`：`stale_scheduled_swept` 15 次全部 `scanned=0, updated=0, skipped=0`（注：DB `anomalies` 中存在 8 条历史 `PROVIDER_DATA_INVALID: stale_scheduled_swept`，说明扫描逻辑曾经触发，但 12-19 晚 6 场超 150–390 分钟的 `scheduled` 赛事均未被本次窗口扫出）。

#### 需求与验收要点
- 核查 `provider_stale_recovery` 堆积的 9–10 条记录在 `bsd` 恢复后是否清空，并区分预算延迟与真正恢复失败。
- 对齐 `stale_scheduled_swept` 扫描阈值与监控 `match_not_final`（150 分钟）的职责边界。

---

## 六、P2 级问题（治理、可观测性与配置）

### P2-1：【DB 新发现】`ops_event` 积压 213 条未关闭记录（含 200 条 `prediction_risk`），监控截断掩盖关键告警
- 线上 `ops_event`（`resolved_at IS NULL`）全量分布：
  - `prediction_risk | open | warning`：**`200` 条**（`2026-12-18 20:12..20:50+08`，部分截止时间在 `2027-02` 至 `2027-05`）
  - `data_delayed | delayed | warning`：`3` 条（`2026-12-20 08:10+08`）
  - `data_delayed | critical | critical`：`2` 条（`2026-12-20 00:19+08`）
  - `node_isolated | source_paused | warning`：`2` 条（`B:bsd`、`B:5d`）
  - `node_isolated | isolated | error`：`1` 条（`C:node`）
  - `backup_broken | insufficient / initializing | warning`：`2` 条（`2026-12-18 20:12+08`）
  - `daily_report | daily | info`：`2` 条、`risk_recovered | recovered | info`：`1` 条
- **需求**：① 将通知类事件（`daily_report`、`risk_recovered`）改为自动 `resolved` 或独立表；② 核查 200 条 `prediction_risk` 是否符合预期封盘口径及是否需要合并/按状态分级展示；③ 监控 `ops_events_open` 禁止仅取前 20 条而静默丢弃 `backup_broken` 等高优事件（至少应按严重度+类型聚合返回总数）。

### P2-2：`scheduler_group_all_deferred_alert` 两次触发整组任务延期
- `07:31:26Z`：`future_schedule` 11 个联赛全组 deferred（`defer_reason="mixed"`, `consecutive_all_deferred=2`）。
- `14:31:03Z`：`full_schedule_verify`（`copa_del_rey`、`premier_league`）全组 deferred（`defer_reason="budget_wait"`, `consecutive_all_deferred=2`）。
- **需求**：隔离 `full_schedule_verify` 与实时 `live_match`/`post_finish_verify` 的预算与并发槽位。

### P2-3：结构化日志白名单（`src/shared/service-logging.ts`）过度剥离关键排障字段
- `due_match_poll_fallback_observe_failed`（line 674）：丢弃 `error` 摘要（掩盖了 `42703` 具体列名）。
- `skipped_budget`（`registry.ts:924-929`）：丢弃 `source_id`、`league_id`。
- `fallback_used`（`registry.ts:947-950`）：丢弃 `diag_code`、`source_id`。
- `DIAG_PROVIDER_QUOTA`（`budget.ts:787`）：丢弃 `source_id`、`key_id`、`provider_code`、`resets_at`。
- `provider_comparison_skipped`、`upcoming_match_team_mapping_missing`、`maintenance_cleanup`：均缺少排障上下文。
- **需求**：在保持密钥/PII 脱敏前提下补齐白名单字段，并增加序列化单测防回归。

### P2-4：联赛、备用节点、备用源配置冗余与覆盖缺口
- `champions_league` 持续报 `provider_league_unconfigured`（`periodic=66, worker=2`），与 `src/provider/sources.ts:125` 已配 `bsd` 不一致，需核查线上环境变量/DB 联赛配置。
- `C:node` 未启用却长期处于 `isolated`（`failure_count=8,363`），应增加显式 `disabled` 态停止噪声累加。
- `fd#1`/`fd#2` 全程 `0` 调用（`archive_only`），`sp#1` 仅调用 `4` 次且 0 球队映射（`sportapi team_mapping_missing=16`）；6 个杯赛仅靠 `bsd` 单源，无兜底。

---

## 七、P3 级问题（低风险 / 历史已恢复 / 基线健康）

- **P3-1 API 与 Relay**：
  - `api`：5,842 请求中 5,840 次 200（`p50=1.91ms, p95=3.17ms, p99=5.56ms, max=23.73ms`），仅 2 条 `GET unmatched 404`。
  - `relay`：3,998 次 `relay_probe` 全 `ok=true`（`p50=416ms, p95=983ms, max=1,996ms`）；`12:55Z..16:22Z` 集中转发 **315 条** `relay_notify`（15点高峰 136 条/小时，全 200 accepted），建议评估是否需增加告警聚合节流。
- **P3-2 历史已恢复项与主机基线**：
  - `2026-12-18` 旧版单次 `monitor_gap`（A/B 各 1 次，延迟 34s/43s）、`ops_health:B` 翻转（21:05Z 拆 `scope` 后未再出现）、3 场 `match_no_activity`（`3884ea80`、`dd785f25`、`08fa9d93`）均已恢复结算。
  - A 主机（2C/1.75GB/40GB）：CPU 峰值 38.2%、内存峰值 66.7%、磁盘 17.5%、Load1 1.68、`restarts=0`。
  - B 主机（1C/964MB/20GB）：CPU 峰值 36.8%、内存峰值 72.6%（小内存建议留意）、磁盘 28.1%、Load1 1.36、collector RSS 峰值 111MB、`restarts=0`。

---

## 八、建议修复顺序与残留核验项

1. **优先修复 P0-2**（补 `collector_page.mapping_version` 列 + 启动/发布 schema 门禁）与 **P2-3**（日志白名单放行关键字段）。
2. **立即推进 P0-1**（补齐 `5dollar` / `sportapi` 球队映射入库，让 `5d` 真正接管五大联赛并把 `bsd` 流量降下来）。
3. **同步治理 P0-3**（排查并释放/修复 `127` 个 `held` `bsd` `collector_quota_handle` 泄漏、校准 `bsd` 日额度与 `of` 分桶计数）及 **P0-4 / P1-3**（收口 8 场杯赛 `AET`/`PEN` 解析规则与退出码解耦）。
4. **修复 P1-1**（让 `local` 备份真正跑起来并通过 `verified_at` 校验）与 **P1-4**（补齐 `ops_health source:*` 自动恢复闭环）。
5. **收口 P2-1 / P2-4**（清理/分层 `ops_event`、修 `champions_league` 配置警告、标记 `C:node` 为 `disabled`）。
6. **可选（如需精确上游证据再解压 `.gz`）**：核对 `bsd#1`（`16:17:25Z` 429）、`of#1`（`15:51:03Z`）及 `5d#1`（`15:51Z..15:58Z`）的原始 `X-RateLimit-*` / `Retry-After` 响应头。
