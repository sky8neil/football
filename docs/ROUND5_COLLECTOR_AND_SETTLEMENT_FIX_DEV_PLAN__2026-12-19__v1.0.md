# Round 5 / 6 采集、赛后核验与结算联合修复开发计划 v1.1

2026-12-19 ｜ 待实施 ｜ 基线 main @ 4f75aa9 ｜ 全文时间均为 UTC

保留原文件路径。两轮均为修复前样本。第 1–8 节为 Round 5 基线，第 9–13 节为 Round 6 新证据及实施补充。按第 13 节联合交付，涉及 206、熔断、任务分组和重试的规则以补充章节为准。

## 1. Round 5 证据范围与交付顺序

原始目录为 8g1 的 /home/football-logs-20261219-round5/{A,B}/football。按 JSON timestamp 过滤 2026-12-19 01:37:00 至各文件末尾，最晚 01:47:37。文件跨版本，按 build 分组。A 的 worker、API、ops、watchdog 和 B collector 在窗口开头仍有 79a2f8b，以下业务事件取 20261219-4f75aa9。B relay 单独核对。无时间戳的 gateway 记录不用于归因。只读分析未接触生产数据库。

|编号与优先级|实测|基线判断与交付|
|---|---|---|
|R5-01 P0|01:38、01:42 两轮同样的 BSD 656600、656579 在 apply_fixture 报 INVALID_FINAL_SCORE，各两项失败，两个 worker tick failed|非法分拦截有效。补齐定位、逐场恢复和失败隔离|
|R5-02 P0|01:46:11 settlement_health_alert 报 8 场 finished/waiting 全部超过 30 分钟，最老 11100 分钟，16 条 open blocking，两项均未截断|确有历史积压。8 场与 16 条异常的交集待查，不能归到上面两场|
|R5-03 P1|B 端 01:45:08 verify、01:46:11 teams 与 verify 三次 P_TIMEOUT，耗时 8002、8002、8001 ms|上游调用超时。已有同轮保护，需补请求关联、跨轮退避与恢复|
|R5-04 P1|A 端 6 条 504、1 条 503 的 due_match_poll_observe_failed，法国杯同一 match 连续三分钟出现|已按联赛、赛季、日期、错误码去重。多场共用错误，不能按日志条数计算上游请求|
|R5-05 P1|periodic 01:46:11 exit 0，ran 为空，failed 为空，11 条 future_schedule deferred。worker 01:45、01:47 的 post_finish_verify 也延期|延期机制生效，未看到追赶成功。需区分进程、任务和业务健康|
|R5-06 P2|relay 重启后仍标 e942950，两个进程各报一次 provider_league_unconfigured，缺 league_id|版本与配置待核实，补发布校验和日志字段|

先交付 R5-01/02 的诊断及只读核对，再并行开发比分恢复和 R5-03/04。最后接入 R5-05/06 并跑端到端验收。以下新增字段、退避时长、阈值为设计建议，既有业务规则优先。每项单独提交测试与实现。

**保留已有修复。** 4f75aa9 在 src/provider/registry.ts 按区间天数加 2 申请 10 至 50 个远端单位，主备共用，在 remote-client.ts 为 206 续页检查剩余窗口。Round 5 窗口未见 206、INVALID_REQUEST 或远端调用数耗尽的直接证据。需专项回归，不能据此认定续页已在生产验证。79a2f8b 已分离配额等待和 HTTP 重试，保留其用例。

## 2. R5-01 让开发者能判断比分为何被拒绝

### 2.1 先收集能复现的最小证据

1. 用两个 sync_job_id 对齐 worker 日志和仓储记录，分别为 355eb2f7-dd43-4123-98d0-6262d67dc7e3、528a6031-7099-4d8e-aa73-91afcb477a9c。按 provider=bsd 和外部 ID 查 matchProviderMappings，沿 superseded_by 找有效比赛。映射不存在、循环或歧义时停止该场自动处理并列入人工核查。
2. 查对应 providerSnapshots 的 provider_error、最近成功快照和未关闭异常。快照有节流，允许用相邻时间同一外部 ID 的快照，但标记时间差。只在受控环境提取状态、分段比分和字段存在性，制作脱敏 fixture。缺原始分段时标记 unknown，待下一次受控拉取。现有日志无法判定 FT、AET、PEN 或具体缺失项。
3. 按 src/provider/bsd-adapter.ts:126–218 → fixture-mapper.ts:419–438 → src/application/provider-fixture-sync.ts 的 persistMapperFailure 重放。逐层对比原始值、转换值和 isValidFinalScore 结果。若源数据完整且转换错误，在 adapter 修并锁定样本测试。若源数据不足，走下述等待及复核流程。

### 2.2 数据契约及状态机

- FT 使用有依据的全场常规比分。AET/PEN 按现有 BSD 契约用不含点球的累计值减去加时净进球，逐边校验非负整数、上限和累计值不小于加时值。缺值、字符串、负数、越界、分段矛盾分别测试。保留合法 0，禁止用点球、半场、默认 0 或未拆分的累计值补齐。不要放宽公共 mapper。
- 给 adapter 输出的内部诊断增加受限枚举 score_reason，取 missing_total、missing_extra_time、invalid_component、inconsistent_periods、invalid_fulltime、unknown。按原始字段区分缺失与格式非法，在转换为 null 之前记录原因。沿 mapper anomaly details → ProviderFixtureFailure → src/application/provider-sync-job.ts 的 ProviderFixtureFailureDiagnostic → src/runtime/scheduled-jobs.ts 的 logProviderFixtureFailures 传递。保留现有 error_code。只对可确认的状态记录 raw_status，其他值归 unknown。
- src/shared/service-logging.ts:602 补 provider_fixture_failure 白名单 match_id、reason_codes、score_reason、raw_status、league_id。当前发送端已有前两项。reason_codes 限定枚举、去重并限制长度。禁止放行 error_message、原始响应、请求头、密钥或完整 URL。诊断截断时汇总 failure_diagnostics_omitted，不能用样本数替代 items_failed。
- 保留 persistMapperFailure 的终态、手工控制、非权威源保护。普通权威源首次合法状态迁移可置 finished 和 pending → waiting，保留首次 finish_detected_at、关盘和周期锚点。同场同类型 open 异常幂等更新。非法比分不写正式分、不升 result_version、不结算。继续检查 FINISHED_NO_SCORE 的 20 分钟规则。
- 在 provider-sync-job.ts 逐场处理，保留成功项和失败项计数。src/runtime/scheduled-jobs.ts 继续报告 items_failed。验证同批其他比赛可写入且正常比赛下次到期不被坏样本长期拖延。若现有任务级 failed_cooldown 阻塞其他场，按有效 match_id 从已有 open 异常和最近复核时间计算单场资格，保留任务级真实系统故障冷却。首次失败立即报，重复相同原因按场每 15 分钟汇总，原因变化或恢复立即报。仅合并日志，不吞业务失败。
- 补齐合法分后经 src/application/provider-result-sync.ts 的 resolveInvalidFinalScoreAnomaly 及现有确认流程，重新读取所有阻塞项，再由 post-finish-settlement-service.ts 执行首次结算。其他异常仍开放时保持 waiting。禁止以 HTTP 200、单次观测或清除一个异常直接触发结算。

**验收**　构造两场坏数据和一场正常数据，连续执行两轮再补齐一场。核对失败 2→2→1，正常场独立推进，重复输入不增异常、不重置等待年龄。并发重放恢复数据两次，确认同一结果版本只产生一次结算效果。另测手工控制、已结算、已作废、非权威源和显式历史复核。

## 3. R5-02 存量积压核对与恢复

开发只读审计命令 scripts/audit-settlement-backlog.mjs，复用现有仓储初始化及命名空间，默认只读，禁止初始化定时器或调用写接口。支持 --as-of 指定统计时钟，注明它不重建历史数据库。输出 JSON 到 stdout，分页遍历并按主键去重，记录截断和读取失败，失败时非零退出。

1. 取 finished + waiting 集合 W 和 open + blocking 集合 B，按有效 match_id 全外连接。分别输出 W∩B、仅 W、仅 B、无法映射四组。按 anomaly_id 计条数，按 match_id 计场数。列出 match_id、联赛、外部 ID、状态、result_version、finish_detected_at、等待分钟、异常类型和 ID、最近复核、下次到期及人工控制标记。缺失字段输出 null。年龄沿用 settlement-health.ts 的 finish_detected_at ?? updated_at，注明回退来源。
2. 对仅 W 检查结果确认、结算资格、锁、最近失败与调度。对交集按缺分、冲突、其他阻塞分别分派。仅 B 检查非完赛、终态、合并和历史遗留，不能批量关闭。无权威证据的比赛交由现有人工裁决入口，附来源和复核记录。
3. 检查 provider-active-window.ts 与 provider-window-loader.ts。开赛超过 24 小时的赛后核验依赖 UTC 每日兜底，验证重启补跑、跨日、分页和延期后的重试。将“当天已尝试”和“当天已完成”分开，延期保留 next_attempt_at，未完成时不可消耗当日唯一机会。核对调度状态持久化和并发租约，防止两实例同时补跑。
4. 修复发布后先对单场执行现有受控复核，核对快照、异常、结果版本与账本，再分批处理其余有证据的比赛。每批前后保存只读审计差异，遇到版本冲突、重复账本或人工锁即停止该场。禁止直接改库、清空异常或重算全量账本。

**验收**　用固定时钟构造 8 场、16 条且多对一和无交集并存的样本，校验年龄 11100 分钟、30 分钟边界、截断和分页。生产以最新审计数为准。每场均有已结算、等待证据并有下次复核、人工处理三类之一的可追踪去向。未解决的阻塞继续告警。

## 4. R5-03 超时定位与跨轮保护

### 4.1 可观测性先行

B 的三个 execute_start 请求 ID 分别为 b6e3c263-460b-4e4f-b80a-0979afa1695a、10b68ffa-c071-4c51-a988-a596644fbc74、823e732f-27d3-4dfd-bbbb-48be2bd2273c。当前超时行没有 ID，后两次并发，时间关联仅供定位。

- src/collector/service.ts:749 实际超时取 upstreamTimeoutMs 与 request.budget_ms 的较小值。将 request_id、attempt_id、job、effective_timeout_ms 通过请求局部上下文传入 transport.ts 的 provider_http_attempt。记录 elapsed_ms、calls、result、error_code。不要用可变全局上下文。
- service.ts:930–974 的 catch 构造响应后补 collector_request 和 phase=execute_done。提取成功失败共用的结束记录函数，使用最终响应中的 status、execution、calls、elapsed_ms、错误码及 stage。每次 execute_start 恰好一个结束事件，缓存命中与执行前拒绝分开统计。补 service-logging.ts 事件白名单及并发日志测试。
- A 的 remote-client.ts 在选择节点、发出请求、接收错误处保留结构化 failure_origin 和请求标识。区分 no_route、connect、upstream_timeout、collector_deadline、call_limit、source_cooldown、unknown。未发送时允许 attempt_id 为空。registry.ts 记录原始错误与复用标记。01:47 的 503 耗时 5 ms，B 未见对应执行，可能是选路或本地拒绝。不能仅凭 503 归为熔断。
- 将 A/B 同一请求的连接耗时、上游耗时、剩余预算、调用次数并排核对。先测慢响应、网络中断和预算不足，再决定是否调整配置。禁止统一放大 8 秒或追加无预算重试。保留 206 的游标、剩余调用数及总截止时间约束。

### 4.2 熔断边界

src/provider/registry.ts:1514–1627 已按 jobType + sourceId 记录同轮、同时间槽及 60 秒进程内跨轮不可用。跨轮只存 reason，unavailableSourceError 仅从槽和当前轮取原错误。worker 与 periodic 是独立进程。按下列顺序实现。

1. 跨轮记录增加安全的 status、failure_origin、untilMs。以失败被观察到的时间起算，注入可测试时钟，避免 8 秒请求消耗冷却。缓存复用不延长截止时间。保留配额和密钥恢复优先级，不能把 5xx 降级成普通配额不足。
2. 选源前统一检查记录，覆盖 getTeams、日期区间、常规 verify 和显式指定源的生产路径。独立健康备源可继续。命中时返回可辨识的错误和 retry_at，不发 HTTP、不消耗新配额、不重复记 key 失败。到期允许同进程同键一个探测，其余等待结果或延期，成功清除，失败重新计时。不要在锁内等待网络。
3. 保留不同 job 和来源之间的隔离。若实测需要跨进程限制并发，复用 collector 现有并发门控，另行测容量，不把进程内 Map 描述成全局保护。对同轮短路输出一次汇总，区分真实 calls、复用次数与受影响任务数。

**验收**　模拟一次真实 504 后同轮 5 场和 11 个同类任务，按来源、job、进程分别断言实际 HTTP 次数。同键在 59.999 秒不请求，60 秒并发仅一次探测。分别覆盖 401 有备用 key、429、数据错误、真实 503、无路由、206 正常续页和余额不足。缓存错误不得造成额外预算扣减。

## 5. R5-04 比赛轮询退避

工作区的 due-match-observer.ts、due-match-poll-run.ts、match-poll-scheduler.ts 及各自测试已有未提交修改。开发前先对照 git diff 复用，禁止覆盖。基线没有该三分钟保护。草稿把所有 503 视为熔断，并用 http_error 表示多种异常，需收窄。

1. 在 src/application/due-match-observer.ts 的 catch 中优先保留 ProviderBudgetDeferredError。对于已确认的临时 HTTP 故障传递 primary_failure=http_error、受限 failure_origin、可选 retry_at。未知编程异常保持错误级别和既有失败处理。只有明确复用的冷却才按来源、job、原因在本轮合并为 warn。真实首次失败仍报 error，记录受影响场数。
2. due-match-poll-run.ts 检查无备源、备源无命中、备源报错、无回执、旧式 fallback 函数和回放路径。主源临时失败不能被合成 not_found 覆盖。有效备源命中按正常逻辑处理。备源配额延期优先保留原预算信息。主源有效且确实无比赛时保留 not_found。不得伪造 receipt 或越过回执校验。
3. match-poll-scheduler.ts 在确认无可用结果后计算 next_poll_at。预算延期沿用 computeBudgetBackoffNextPollAt。已确认临时故障建议取 max(故障观察时间 + 3 分钟, 有效 retry_at)，无效时间忽略。不要让下一分钟的 worker 唤醒重置该值。保留冻结、人工控制、终态和有效比分确认的既有优先级。仅改调度时间，保留 finish snapshot。经现有事务和租约持久化。
4. 复现法国杯 1777d895-c774-4e3f-8c39-db3c592e4e76 在 01:45:08 失败，若无更晚截止时间，01:46 和 01:47 均不应再次选中，01:48:08 起可选。分钟调度允许下个可用 tick 执行。验证重启、其他场正常到期、备源成功、备源也超时、预算延期、回放、人工锁及恢复后正常节奏。

## 6. R5-05 任务结果与告警

- 旧版 01:31:21 periodic 非零退出，01:31:32 watchdog 报 exec_failed。窗口内 36 次 stale 包含切换前记录。01:46:02 已报 recovered，早于 01:46:11 的 completed。scripts/ops-watchdog.mjs:145–193 和 periodic-schedule.mjs 要分清运行中、心跳恢复、上次执行结果和本次成功。执行中可恢复心跳，保留上次执行失败状态直至新 invocation 成功。测试先失败再启动再失败、再启动成功、首轮等待、真实卡死。禁止仅延长 stale 阈值。
- src/runtime/scheduled-jobs.ts 和 src/jobs/tick.ts 保持 failed、deferred、skipped、ran 的互斥语义。增加独立 progress 字段，取 idle、completed、partial、all_deferred、failed。先判 failed，再判有延期且有完成为 partial、仅延期为 all_deferred。纯跳过为 idle。保持现有退出码契约。汇总 earliest_retry_at、deferred_count、oldest_due_age_ms，区分计划到期和实际执行。
- 本轮 6 项 retry_attempt=2、5 项为 1，最早 01:47:44.714，最晚 01:51:39.700，均晚于取样结束。核对 periodic 定时器实际周期，next_attempt_at 是最早可重试时间。下一次触发重新读取持久化状态并在锁内复核。若连续两轮全延期或到期后跨过一次有效触发仍未尝试，按任务组告警并附原因分布。成功后发恢复，未到期不算逾期。
- settlement_health_alert 在原始日志是 level=info、severity=error。显式设置 level=error，保留 severity，验证最终落盘及告警路由。按原因集合去重并在计数增加时更新。无阻塞且无超时等待并确认未截断后才关闭对应告警。API 200、relay 探测成功和进程退出码均不能代替结算健康检查。

## 7. R5-06 版本与配置

1. B relay 窗口内 47 条均标 20261218-e942950，含 01:37:35 的 relay_started。src/ops/relay.ts:601、662 优先使用 COLLECTOR_BUILD，再取 FOOTBALL_BUILD。发布时核对运行 PID 对应的实际制品摘要、启动路径、服务单元及这两个非敏感变量。若制品旧则按既有发布流程更新，若仅标签旧则修生成配置。不要输出整份环境变量。发布检查对比期望制品与启动日志，明确独立发布的 relay 允许版本清单。
2. src/runtime/application-runtime.ts:100 已发送 league_id、diag_code。补 src/shared/service-logging.ts 的 provider_league_unconfigured 白名单，验证 worker 和 periodic 最终 JSON。逐项比较 SUPPORTED_LEAGUES 与启用源的 leagues 并集，区分有意停用和漏配。漏配按真实联赛及赛季映射修配置，不能根据缺字段日志猜联赛。启动汇总列出缺失数与受影响任务。

## 8. 回归、发布与回滚

在独立测试环境以固定时钟、模拟上游和隔离数据库运行。以下为开发交付命令，本次编写文档未执行。

```sh
npm run typecheck
npm test -- src/provider/bsd-adapter.test.ts src/application/provider-fixture-sync.test.ts src/application/provider-result-sync.test.ts src/application/settlement-health.test.ts src/runtime/scheduled-jobs.test.ts
npm test -- src/provider/registry.test.ts src/provider/remote-client.test.ts src/collector/collector.test.ts src/collector/transport.test.ts src/collector/collector-logging.test.ts
npm test -- src/application/due-match-observer.test.ts src/application/due-match-poll-run.test.ts src/application/match-poll-scheduler.test.ts src/shared/main-logging.test.ts src/shared/service-logging.test.ts
npm test -- --maxWorkers=3 --minWorkers=1
```

新增审计脚本、watchdog、发布校验和日志测试纳入全量套件。用隔离数据库补充并发租约、进程重启、事务回滚、结算幂等和每日兜底用例。日志测试必须读取序列化结果，验证字段保留与敏感内容排除。

|阶段|放行条件|中止及回滚|
|---|---|---|
|诊断与审计|两场有明确原因或标明待取证，存量清单可对账，关联 ID 完整|字段泄露或计数不符立即停止扩展采集，回退日志变更|
|采集与轮询灰度|模拟故障通过，冷却内无重复请求，备源与恢复正常，预算账一致|误跳过正常比赛、调用激增或预算错账时回退对应制品和配置，保留持久化证据|
|生产观察|覆盖至少两次 periodic 完整执行和一次实际到期重试，逐项核对 11 个任务；跨 UTC 日验证历史兜底|持续全延期、无重试或错误恢复告警时停止放量，核查调度状态与调用链|
|存量恢复|每场有证据和去向，已恢复场无重复结算，未恢复场保留阻塞及责任人|发现比分冲突或重复账本立即停止批处理，走既有审计纠正流程，禁止回滚账本表|

交付记录附 A/B 实际构建、观察区间、按请求去重的尝试数、任务状态前后对比、积压分组变化、测试结果与剩余人工项。没有覆盖续页、跨日或真实恢复的情形逐项标为待验证。

## 9. Round 6 增量核查与原任务修订

数据源为 /home/football-logs-20261219-round6/{A,B}/football，按 timestamp 取 2026-12-19 01:47:37.511 之后至 02:04:27.532，避免和上一轮重复。A 各服务、B collector 为 4f75aa9。以下按服务各自时钟排序，A 与 B 的毫秒先后不能证明网络因果。

|原任务|增量证据|合并开发要求|
|---|---|---|
|R5-01|17 个 worker tick 中 12 个 ok、5 个 failed。01:49、01:52、01:55、01:58、02:02 每次均为原两场各失败一次。两轮合计 7 轮、14 条|按两场持续事件管理。不能用下一次空闲 tick 的 ok 关闭异常。01:58 同轮 live_match、near_match 均运行，已有部分隔离，保留|
|R5-02|02:01:33 仍为 8 场、16 条，最老 11115 分钟。periodic 结算 attempted=0|按第 3 节取交集和资格原因。两次计数相同无法确认集合相同，attempted=0 也无法证明结算器故障|
|R5-03/04|新增窗口未见 due_match_poll_observe_failed。B 共 38 次 execute_start、38 次结束，36 个 200、2 个 206。52 条上游尝试中 50 个 200、2 个 P_TIMEOUT|本轮超时均被部分响应承载。保留第 4 节对整请求失败的补日志，同时覆盖 partial。无新增 503 样本，原轮询修复仍需验收|
|R5-05|02:01:33 periodic 用时 30829 ms，退出 0，仅运行 level_correction_reeval。原 11 项全部再延期，6 项从 2 升 3，5 项从 1 升 2|按 future_schedule 单独计算 all_deferred。下次计划 02:05:10.608 至 02:12:18.723，常规定时器下个触发为 02:16，超出日志范围|
|R5-06|67 次 watchdog 均 healthy，70 条 API 请求均 200。B relay 67 条探测仍标 e942950。periodic 启动仍缺 league_id|分别保留进程、发布、业务三项检查。不能用探测结果解释业务数据是否完整|

### 9.1 R5-01 的失败隔离细化

src/application/provider-sync-job.ts 的 suppressEntityOnlyBackoff 对无 leagueId 的 post_finish_verify 实体失败已有特殊处理，写 failed 并返回 completed + items_failed。不要删除该分支后改成整任务指数退避。先验证每场映射是否存在、是否走该分支。以现有三分钟级频率保留赛后首轮确认，只有已持久化且原因相同的持续异常才进入单场复核节奏。

- 复核资格由有效 match_id、provider、异常类型和原因确定。首次失败记录 first_seen、last_checked，连续相同失败达到 2 次后建议下次复核间隔 15 分钟。用持久化时间，不能用日志抑制窗口代替。先复用现有异常元数据，缺字段时补可选字段及仓储读写，旧记录无时间视为到期。相同异常重复写入不得刷新 first_seen。
- 在 provider-window-loader.ts 构建查询前剔除单独未到期的目标。若同日其他比赛仍需取数且顺带返回合法新比分，允许立即复核。不要按坏场屏蔽整联赛、跳过人工指令或漏掉每日兜底。超过 24 小时按第 3 节执行。只有坏场被跳过时输出 skipped 及下次时间，保留异常健康状态。
- 用本轮五个时间点重放，核对按场限频、健康场继续推进、恢复立即清除单场冷却、同场跨实例不重复受理。对照 src/application/provider-sync-job.test.ts 与 provider-sync-job.deferral.test.ts 增加混合实体失败和系统错误样本。

## 10. R6-01 P0 让 31 天赛程能够跨轮续传

### 10.1 复现及定位

|B 端请求 ID|结果|实际开销|
|---|---|---|
|8f21043c-451b-49d6-b748-57c9576bd583|teams 200，388 行|3 次调用，6862 ms|
|b7d2f6b0-0792-404b-beb4-57c44db46ce0|fixtures 206，0 行|5 次 200 后第 6 次超时 8001 ms，合计 9931 ms|
|95859cb3-f7d6-4540-abbb-0936413f4ac5|fixtures 206，0 行|7 次 200 后第 8 次超时 269 ms，合计 12002 ms|

A 端仅记录 7526 ms 的 200 和 22132 ms 的 504。高度符合一次赛程请求续页后剩余时间不足的路径。没有 A 端结束原因、批次 ID 或数据库记录，不能断定是哪条 504 分支、哪个联赛或两页是否都持久化。0 行只表示该页没有返回比赛。成功抓取空日期仍有进度。

- src/domain/config.ts 的 SYNC_FUTURE_DAYS=30。provider-fixture-loader.ts 的 createFutureScheduleLoader 含首尾共 31 个 UTC 日期。registry.ts 该区间正常申请 33 单位，实际批准数需从账本核对。14 次 fixtures 上游尝试不能证明额度耗尽。
- src/ops/config-defaults.ts 默认单段 12 秒、任务 25 秒、连接 3 秒。remote-client.ts 按默认值需要至少 4 秒才能续页。若用时约 22.1 秒，仅剩约 2.9 秒。上线必须记录实际配置快照与剩余时间。不要降低安全余量强发第三页。
- remote-client.ts 的 pageExpiresAt 初始化、重新选源和切换路径均为 10 分钟，adoptOpenBatch 继承最早到期时间。collector-ledger.ts 的 findActiveBatch 拒绝过期页。ops/vps/football-periodic.timer 每小时 01、16、31、46 分触发。若 02:01 的页按现逻辑保存，约 02:11 已过期，02:16 正常触发无法续用。该缺口可由代码确定，实际重抓次数需下轮验证。

### 10.2 实施方案

1. **拆分未完成分页期限与最终结果期限。** 在 remote-client.ts 引入集中策略，仅当业务 jobType=future_schedule 且为跨日 fixtures 时启用。由 registry 的 callOptions 显式透传业务用途，不能只凭远端 job=fixtures 放宽其他业务。建议未完成页从首段开始固定 45 分钟，覆盖两次正常触发并留出调度余量。其余路径保留现有 10 分钟。统一覆盖初始化、重选与换节点分支。恢复旧批次沿用原最早期限，不能逐页滚动续命。
2. **限定新鲜度。** 当前 pageExpiresAt 也传给最终结果 expiresAt，须拆为两个字段。最终结果保留原有 10 分钟有效期上限，按完整结果形成时刻计算并受最早页硬截止限制。沿用原 scheduled_at 和实际观测时间，禁止把旧页时间重写为当前时间。若数据在处理时已进入实时保护窗口，按现有同步过滤和版本检查拒绝旧赛程覆盖实时比分、关盘或人工变更。检查 collector-ledger.ts 的默认 expiresAt、清理任务及回放读取均遵循同一规则。旧版本记录不批量延期。
3. **恢复条件。** 查 ledger 的 queryHash、job、provider、任务状态、连续页号、过期时间和 cursor_scope。额外核对联赛、赛季、日期边界及影响结果的配置版本是否纳入匹配，缺失则补版本化的查询身份。跨 UTC 日窗口变化、配置不兼容、摘要不符、页缺口、会话绑定不匹配均拒绝拼接。原子认领后才执行，锁丢失立即停止，旧批次保留可审计原因。不要直接复用上一轮的额度句柄。
4. **保存和恢复进度。** 沿用 recordPage → finishLedger(deferred) → findActiveBatch → adoptOpenBatch。先确认已验证页落库、用量明确、游标严格前进，再将本次结果标为可继续。以 next_day 或内部页序判断进度，不看 rows。继续请求从首个未完成日开始，未完成时禁止把空数组当作完整赛程交给下游。完成后一次性合并，按 provider + 外部 ID 检查重复和冲突，再交给既有应用及回放流程。重复游标、未知调用数、落库失败走既有保护，不能记为正常进度。
5. **避免无效开销。** provider-sync-service.ts 的 teams ??= 只在本次 run 内生效。确认恢复的是同一批次且已有可验证的球队映射同步成功凭证时，可复用该阶段。凭证至少绑定 league、season、source、配置版本、批次及到期时间，换季、缺映射或曾部分失败必须重查。没有凭证先保留现有查询。单独统计 teams 和 fixtures 调用，禁止为了省调用跳过映射校验。

**测试**　扩展 src/infrastructure/dual-collector-ops.pg.test.ts 与 src/provider/remote-client.test.ts。固定时钟 02:01:11 保存两页，前 5 日和后 7 日均成功但无比赛，模拟第 6 和第 13 日首次失败。02:16:02 新进程从第 13 日开始，不重抓前 12 日。02:31 仍可恢复，首批满 45 分钟后拒绝，普通查询原 10 分钟过期测试仍通过。验证两个实例争抢、事务中断、游标循环、页丢失、切换会话、跨日、最终结果过期、已应用批次不再续传。分别断言实际 HTTP 次数、预留、已结算用量和最终业务写入次数。

## 11. R6-02 P1 防止在剩余几百毫秒时发起新调用

src/collector/service.ts:829–868 按日循环，当前在开下一日之前主要检查 calls，执行后才看 remainingMs 是否耗尽。transport.ts:176–190 只要求剩余时间大于零，随后按剩余时间设置 abort。第二页最后 269 ms 的失败与段截止相符，不能直接归为 BSD 又一次 8 秒超时。

- 在日循环每次调用前读 gate.remainingMs()，建议先预留 250 ms 做序列化与响应，另设最小可用调用窗口 1000 ms。两值集中配置并用实际延迟分布校准。剩余不足且本页已完成至少一天时，在 beforeCall 之前返回 206，next_day=index，不扣下一次调用。第一页首日无进度时明确返回预算不足，沿用契约允许的错误码及 execution=none、calls=0，禁止零进度 206。已发送且结果未知保持 unknown。
- 在 transport.ts 区分外层取消、段 deadline、上游单次 timeout，以最先触发的原因作为诊断字段，finally 清理定时器及监听器。service.ts 增加 partial_reason、days_completed、remaining_ms、calls、page_no 或等价关联字段。A 端增加 end_reason、page_count、resume_available、resume_expires_at、actual_calls、reserved_calls，分清 COLLECTOR_CLIENT_TIMEOUT、COLLECTOR_CALLS_EXHAUSTED、P_TIMEOUT。透传到日志白名单，不输出游标正文。
- 若需要跨 A/B 传新增字段，先更新 src/shared/collector-contract.ts 的可选字段及校验、响应签名和兼容测试，先上兼容读取端。能由 A 的已验证页账本计算的字段直接在 A 计算。B 的 provider_http_attempt.calls 为段内累计值，不能对 1 至 6、1 至 8 求和。以每段最终 calls 对账。
- 回归模拟剩余 269、1249、1250 ms，验证边界前不触发网络、无多扣调用，边界上可进入。分别测试首日、空日、最后一天、已达到 max_calls、主动取消和真实 8 秒超时。不得把所有 P_TIMEOUT 改成成功或忽略真实源故障。

## 12. 重试计数与任务状态

### 12.1 R6-03 P0 防止 11 个联赛一起耗尽重试

src/provider/registry.ts 的 unavailableSourceError 可重抛本轮已保存的原始错误。provider-sync-job.ts 的 priorRetryAttempt 对上一轮 deferred 做加一，只有特定配额错误会重置。两轮间全部 11 项同时加一，但本轮 B 在 02:01 仅执行一组 teams 和两段 fixtures。可确认计数与真实请求不一一对应，不能从现有日志分配各联赛实际调用。固定延迟表为 1、2、5、10、30 分钟，序号达到 5 会进入耗尽路径。

|新分类|判断依据|调度和计数|
|---|---|---|
|upstream_failure|该任务真实发出请求，明确遇到上游故障且没有可恢复进度|仅本任务按既有 HTTP 退避表计一次，保留真实源故障保护|
|partial_progress|已持久化新页、游标前进、调用数已知、剩余窗口不足|写 deferred，保留 HTTP 计数，下一有效触发优先续传。禁止把本地段截止当作整个源不可用|
|source_cooldown|本任务没有实际发出请求，复用了同轮或跨轮源故障|写 deferred，保留旧计数，标明 blocked_by 与 retry_at。不得二次熔断或扣额度|
|budget_wait|明确配额、密钥或预算恢复时间|沿用配额等待规则，与上述三种分类分别测试|
|unknown|调用数、持久化或派发结果不确定|按原账本保守处理，禁止返还不确定用量或自动认定进度|

1. 在 remote-client.ts 的各 markEnd 分支构造内部类型化元数据。在 registry.ts 记录原始异常时保留 origin，命中缓存时构造新的短路结果，不能修改共享 Error。只按当前调用证据分类。真实上游超时即使部分页有进度也要统计该次上游失败，源健康与任务重试分开记录。
2. provider-sync-job.ts 将分类处理放在 isRetryableLoaderError 和耗尽判断之前。增加可选 defer_reason、http_failure_count、last_progress_at、retry_at_source。同步 TypeScript 类型、sync_logs schema、数据库迁移及仓储读写、运行时汇总和白名单。保留 retry_attempt 的旧序号兼容。建议以真实连续失败次数 n 为权威值，真实失败时先用 n 查延迟表再加一，非失败延期原样保留。历史 HTTP deferred 可从 retry_attempt+1 保守初始化并标记 legacy，旧记录无法确认短路时不得批量清零。成功后清零，未知分类单独告警。
3. 统一覆盖首次 iterator.next() 和后续批次的异常。当前后续 next 在首批重试 catch 外。部分写入时保留已读、已变更、已失败计数和已应用回执，恢复时按幂等键跳过已提交项。保持锁续租与 assertHeld。时间使用可注入的实际完成时钟计算 finished_at 和退避起点，保留 serverNow 作为业务窗口锚点。避免 30 秒执行时间挤占一分钟退避。
4. src/runtime/scheduled-jobs.ts 对到期 future_schedule 先排临近失效的可恢复批次，再按最久未实际派发、最早到期和 league_id 稳定排序。每轮为长期未派发联赛保留机会，建议同一源最多连续优先恢复一个批次后轮转。若源已真实熔断则停止该源派发，允许健康备源继续，记录每项未派发原因。以现有总时限、预算和租约约束下一任务，禁止一次并发打满 11 个联赛。连续两轮无进度触发告警，批次超过期限后明确标记失效并重新评估，防止无限延期。

**验收**　模拟 11 联赛、首项真实 504、其余十项短路，只有首项增加失败次数。另测两页落库后仅本地窗口不足，11 项均不因此增加失败次数。连续五轮短路不能触发 PROVIDER_RETRY_EXHAUSTED，连续真实失败仍按原表耗尽。覆盖中间插入配额等待、非首批报错、重启恢复、无进度、时钟跨分钟、备源成功。逐项比对 source、league_id、dispatch、calls、defer_reason、next_attempt_at 与数据库。

### 12.2 R6-04 P1 修正任务成功误报

- 01:49 等失败轮次的 provider_schedule 对 post_finish_verify 记 completed，同轮 timer_summary 却为 items_failed=2，worker_tick_summary 为 failed。src/runtime/scheduled-jobs.ts:759–765 在 classifyProviderSyncOutcome 前记录 outcome.kind。先分类，再输出唯一事件。bucket=ran 映射 completed，failed、skipped、deferred 保留各自语义。另设 execution_kind 保存原值，补 reason、items_failed、last_error_code、next_attempt_at、retry_attempt、defer_reason。失败事件明确日志级别，避免仅按 info 判断。
- src/jobs/tick.ts 为全局和每类任务分别生成进度。本轮全局 partial，future_schedule 为 all_deferred，分母为 ran + failed + deferred，排除 not_due_after_lock。按任务组保存上次实际完成、连续全延期轮次和累计未派发数，跨 periodic 进程重启不能丢失。读取既有持久化调度记录或新增受租约保护的组状态，按 invocation_id 幂等计数。两轮全延期立即告警，单项恢复改报 partial，全部到期项成功或明确处置后关闭。
- 更新 src/shared/service-logging.ts 的 provider_schedule、timer_summary、worker_tick_summary、collector_request_phase、provider_http_attempt 和 provider_request 字段许可。核对日志聚合键，错误、206 和恢复事件不可被大量 200 样本压掉。新增窗口有 4 条 log_suppressed，均采样成功请求。仅在可保留精确次数和耗时分布时合并成功样本。quietWhenIdle 下允许没有 timer_summary，不能据此判定漏跑。
- 以实际写盘 JSON 断言同一任务三个层级口径一致。构造 level_correction_reeval 成功和 11 项延期、两项坏比分与其他任务成功、纯空闲、全部恢复四组场景。验证告警只发一次、跨进程保留及恢复条件。

## 13. 联合实施与发布验收

1. **先补证据。** 合并 R5-01/02 只读审计、R5-03 关联字段、R6-04 分类及 R5-06 发布校验。以脱敏样本建立上述失败用例。记录当前有效配置、定时器和 ledger 分页状态。
2. **再改采集和调度。** 先上线兼容的可选字段与读取逻辑，再发布 B 的提前收页和 A 的续传、分类与公平调度。R6-01、02、03 联合验收。R5-04 使用同一 failure_origin，避免另建按 HTTP 状态猜测熔断的分支。与比分支线分别测试，再联合灰度。
3. **集成回归。** 除第 8 节外，执行以下命令。PG 用例使用 FOOTBALL_TEST_DATABASE_URL 指向已初始化的隔离 PostgreSQL 环境运行，检查测试报告确认实际执行，跳过的用例不能计入通过。

```sh
npm test -- src/application/provider-sync-job.test.ts src/application/provider-sync-job.deferral.test.ts src/application/provider-sync-job.lease-fence.test.ts src/application/provider-sync-job.lock-eligibility.test.ts
npm test -- src/infrastructure/dual-collector-ops.pg.test.ts
npm run test:integration
```

4. **生产观察。** 至少覆盖首轮部分成功、下一次实际到期续传及后续完整周期，并跨一次 UTC 日验证历史兜底。按 11 个 league_id 导出本轮是否派发、真实调用数、恢复起点、已覆盖日期、上次完成时间和剩余原因。要求证据中至少一次跨进程从非零进度继续，完整覆盖 31 个日期且无重复应用。正常上游下 11 项逐一完成。持续外部故障时逐项保留告警和下一动作，不得宣告全部修复。
5. **回滚。** 若发生跨批混用、重复结算、未派发却消耗预算或旧赛程覆盖实时数据，立即停止对应灰度。关闭长时续传并停止接管新策略批次，先隔离已有长有效期未完成批次，再回退 A/B。旧代码按数据库 expires_at 判断，单纯回退二进制不会缩短已写期限。保留原始页、回执、用量和账本供核查，新增可选字段待旧实例退出后再评估清理。

## 14. 统一整改实施计划（2026-12-19）

本节替代原第 14～18 节，作为剩余工作的唯一任务清单。第 1～13 节保留现场证据、业务规则和发布流程。前文描述的旧代码行为用于复现，不能直接当作当前缺陷。当前基线为 4f75aa9 加未提交工作区。以下均为开发和验收要求，尚未完成联合验收。

### 14.1 范围和执行顺序

当前主要风险是同一结果在不同模块被解释成不同状态。例如账本可返回 stale_attempt，客户端完整结果分支只拦截 expired。组级测试覆盖了其余联赛继续延期，却未覆盖其余联赛尚未到期。先固定跨模块的输入、输出和最终数据库状态，再改实现。

|顺序|任务|优先级|前置条件|交付物|
|---|---|---|---|---|
|0|基线与失败测试|先行|当前工作区|配置快照、隔离库、失败样本、现有通过项|
|1|T1 账本确认与结果交付|P0|基线完成|统一状态类型、事务和客户端、并发测试|
|2|T2 续传资格与调度|P1|T1 状态规则确定|统一决策函数、跨进程续传测试|
|3|T3 单场复核和积压审计|P1|基线完成|复核记录、查询过滤、只读审计、结算联测|
|4|T4 任务组告警与恢复|P1|基线完成|按任务维护的持久状态、告警与恢复证据|
|5|T5 HTTP 超时和资源释放|P1|基线完成|统一读取与清理逻辑、慢流测试|
|6|联合回归、灰度、关闭|放行前|T1～T5 合并|验收矩阵、发布证据、回滚记录|

单人按表顺序执行。多人可同时开展 T1、T3、T4、T5，T2 在 T1 接口确定后开发，按 T1 → T2 顺序合并。T1 负责 remote-client 和 ledger 的完成接口，T2 只接入续传决策。T3 与 T4 先约定任务成功、跳过、延期和失败的输出含义，再分别改业务和统计。每项单独提交测试及实现，合并后重跑受影响的相邻任务。

**第 0 步。** 保存当前差异和未跟踪文件清单，记录脱敏配置、定时器及测试库版本。按 14.7 先写能失败的测试，记录预期和实际值。现有实现已通过的样本转为回归保护，不为制造失败而改行为。并发与时间样本使用隔离库、可控时钟和显式同步点。模拟账本必须返回真实状态，禁止靠空返回模拟成功。

**保留已修行为。** 实体与 HTTP 计数独立，退避表维持 1、2、5、10、30 分钟。业务窗口用 serverNow，完成和退避用实际完成时钟。固定抖动、执行 90 秒时首轮重试资格为开始后 150 秒。保留比分合法性校验、旧映射明细、分页重开恢复本次调度时间、轮询 retry_at 和已通过的慢正文测试。发生回归再针对失败路径修改。

### 14.2 T1 · 先统一账本、配额和调用端

主要文件为 src/provider/collector-ledger.ts、remote-client.ts、registry.ts 和 src/application/provider-sync-job.ts。验收 A01～A04。

|账本确认|调用端唯一允许的动作|
|---|---|
|collected|核实同批同尝试、摘要一致、仍有效后交付已确认结果|
|deferred|有效进度已提交，按 T2 重新判断下次资格，不交付完整结果|
|partial|只记录部分尝试，未确认 deferred 前不得宣称可恢复|
|expired|停止旧批，保留额度与冷却限制，重新调度|
|stale_attempt|退出旧执行者，不修改赢家，不用旧结果继续业务|
|applied（明确区分已应用终态）|返回已处理，禁止再次应用或结算|
|failed|按真实原因分类，持久化故障不得伪装成上游故障|
|unknown|保留未知用量，进入对账，禁止按零结算|
|not_executed|按未执行处理，不扣实际调用量|
|缺句柄、空返回或非法状态|启用账本时阻断交付并记录异常，显式无账本模式走独立分支|

1. 抽取共享返回类型，启用账本时去掉 void，用穷尽分支处理完整响应和所有 206 出口。先清点 recordFinish 的实现、调用方和测试替身。区分执行用量和结果状态，未知调用量不因结果完整而变成已知。
2. 事务锁定任务后核对 request_id、batch_id、start_page 和 active_attempt。终态先查实际持久化结果归属与摘要。不同尝试不得借用赢家的 collected。同一尝试重放复用已存结果，已应用直接结束。迟到尝试只幂等登记自身真实用量。
3. 持锁后单独读取 clock_timestamp()。完整结果的截止取任务、页链和结果有效期的最早值，等于即失效。将结果、明细、恢复记录及任务发布纳入同一事务，最后以数据库实时时钟和所有权条件更新并检查 RETURNING。条件失败回滚待发布写入，可用保存点保留真实用量。仅仍属本次的到期任务置 expired 并清 active_attempt。
4. 提交后交付前再核对最早期限。跨界时按同一尝试隔离到期结果，保留消费端事务复核，禁止重新调用通用完成逻辑或重复扣量。206 另按页链可恢复期限判断，本轮预算结束不直接作废有效页。过期、失权、未派发均不得触发源熔断，真实上游故障仍按第 12 节处理。

### 14.3 T2 · 统一续传、重开和等待

主要文件为 src/provider/remote-client.ts、collector-ledger.ts、src/application/provider-sync-job.ts 和 src/runtime/scheduled-jobs.ts。验收 A05、A06、A13。

1. 由调度层提供实际触发规则、当前时间、最小执行窗口和安全余量。统一计算最早资格为现行退避、显式 retryAt、配额及源冷却下限中的最晚时间。再求不早于该时间的首个可派发时刻。按入口使用实际配置，禁止将 VPS 周期硬编码给所有入口。
2. 接管开放批和读取完整缓存共用查询语义、来源、映射版本及适用的节点会话校验。保存兼容标记并验证非空 jsonb 往返。检查页号连续、摘要、游标前进和最早页截止。旧数据无法证明兼容时隔离。无关日志配置变化不触发重抓。
3. 统一返回决策、原因、最早派发时间及旧批是否可保留。**RESUME** 表示资格已到且页链有效。**DEFER** 表示暂不可派发，记录下次时间。**RESTART** 表示旧批不可复用，按新批次调度，仍须遵守所有等待下限。若最早派发时刻加最小窗口及余量达到或超过页截止，标记 resume_expired。派发前按实际时间复核。
4. 同批保持原 scheduled_at。重开清批次 ID、页号、游标历史、累计行和旧观测时间，恢复本次调度锚点，保留已用额度和总时限。按第 10～12 节保护空日期进度、真实故障分类、额度等待和联赛公平性。禁止无限续期或零进度 206。

### 14.4 T3 · 单场复核与审计共用事实记录

主要文件为 src/application/provider-active-window.ts、provider-window-loader.ts、provider-fixture-sync.ts、领域类型与仓储、scripts/audit-settlement-backlog.mjs。验收 A07、A08、A12、A14。

1. 先核对现有异常元数据和仓储。按有效 match_id、provider、异常类型及原因保存首次发现、最近实际核验、连续次数、下次资格和核验事件标识。优先复用现有记录，缺字段按可选方式迁移。旧记录无时间视为到期。按事件幂等更新，原子领取到期目标，租约失效允许恢复。
2. 保留正常首轮节奏。同因连续两次失败后从实际完成起延后 15 分钟。原因变化重新计数，重复事件不刷新首次发现时间。配额延期、网络错误、未执行不累计坏分。只在构建主动查询前过滤该场，不给无 leagueId 的 post_finish_verify 整组退避。全部跳过时输出下次资格并保留异常。
3. 顺带返回合法比分立即走现有确认及幂等结算，恢复后清单场冷却。重复坏分不滚动延期。保留人工指令、冻结规则及第 3 节超过 24 小时的 UTC 每日兜底。延期不能消耗每日完成机会。
4. 只读一致快照联查复核记录、每日调度证据和原始映射。保留 external_ids、mapping_details，分别列出原 ID、有效 ID、来源、外部 ID、实际核验、下次资格、每日计划及实际运行。观察时间另列，不从 last_observed_at 或 next_poll_at 推断复核。无证据给 null 和原因，读取失败非零退出。构建后在隔离库跑 CLI，与独立统计逐场核对。历史修复另按第 3 节执行，审计命令保持只读。

### 14.5 T4 · 按具体任务判断告警恢复

主要文件为 src/jobs/tick.ts、src/runtime/scheduled-jobs.ts、src/infrastructure/cloudbase-scheduler-state.ts、src/cloud-function/timer-summary.ts 和 src/shared/service-logging.ts。验收 A09、A10。

1. 从实际任务结果提取完整任务 ID，含 league_id。未恢复集合等于历史未恢复与本轮延期的并集，减去明确成功的任务。仅进入 ran 但仍有失败项不能当作成功。跳过、空闲、失败、未到期均不移除旧项。维护任务成功不能代表赛程组恢复。
2. 分开保存本轮进度、连续全延期次数、未恢复集合、告警开启状态及上次整组完成时间。空闲保持计数，有实际执行的非全延期轮中断连续计数。第二次连续全延期打开一次告警。部分恢复保留告警，集合清空后仅发一次恢复事件。单项成功不得刷新尚未恢复整组的完成时间。
3. 用稳定逻辑轮次 ID，在事务或带版本条件的更新中去重和串行化，防止乱序覆盖。状态与待投递事件原子保存，按事件 ID 幂等消费并支持失败重试。优先复用现有持久化与投递机制。核验最终 JSON 保留两类计数、defer_reason、未恢复任务及告警事件。

### 14.6 T5 · 统一 HTTP 尝试生命周期

主要文件为 src/provider/transport.ts、src/collector/transport.ts 和 src/collector/service.ts。验收 A11、A15。

1. 一次尝试统一覆盖调用前预算检查、请求、响应头、成功或错误正文、解析、返回前检查和清理。按第 11 节在扣量前拒绝不足窗口。保留首个中止原因，区分外部取消、单次超时和总预算到期。
2. 同一个 reader 负责读取和取消。避免 text() 持锁时从 body.cancel() 取消并吞错。处理挂起读取，释放读锁、监听和计时器，取消清理不得无限阻塞。保留空正文、跨块 UTF-8、错误码和配额头解析。同步解析后复查实际耗时，防止定时器尚未调度时错误返回成功。
3. 外部取消不计为源超时。坏 JSON 保留数据错误，真实超时保护仍生效。每次尝试仅记一次结束、一次实际用量。测试使用不主动响应 signal 的流，避免模拟器自行取消掩盖资源泄漏。

### 14.7 固定验收矩阵

修复前记录失败或已有通过证据，修复后逐项填写测试名、执行命令、实际断言和结果。未运行、环境阻塞、跳过分别记录，均不能计为通过。

|编号|场景|通过条件|
|---|---|---|
|A01|A 失权、B 正在执行，分别返回完整结果和 206|A 不交付、不宣称可续传、不改 B|
|A02|两个 PostgreSQL 连接阻塞任务锁及后续写入，覆盖截止前、恰好截止、截止后及结果早于页到期|有效且归属正确才成功，过期无可消费结果、孤立明细或可恢复记录|
|A03|B 已 collected 或 applied，A 迟到，同尝试重复提交或摘要不同|赢家不变，合法重放幂等，摘要不符拒绝，已应用不重结|
|A04|两段实际调用 6+8，旧回调和新路径分别执行，另测未知用量|每条路径合计 14 次，重放不重复扣，未知不归零|
|A05|02:32:30 获得资格，VPS 下轮 02:46，页恰在 02:46 到期|标记 resume_expired，新批不早于配额和冷却下限|
|A06|同节点改映射、仅改日志、缺标记、换节点重开后再次接管|只复用兼容数据，调度时间正确，同批游标循环拒绝|
|A07|两个实例处理两坏一好，跨 UTC 日、切换原因、延期后重启|坏场按场限频，正常场继续，每日兜底可补跑|
|A08|非法加时分、同日顺带合法比分、重复回执|从远端响应经 applyFixtureForJob 核对正式比分和结算账本，非法不写，恢复只结一次|
|A09|11 项全延期两轮，随后 1 项成功其余跳过，再新增延期和空闲|第二轮开告警，原 10 项保留，全部恢复才关闭|
|A10|双进程并发、轮次 1→2→1 重放、保存后投递前退出|计数不重、状态不倒退、可补投且同一事件不重复生效|
|A11|200、429、500 正文永久挂起，分别触发超时、预算和外部取消|及时退出，底层取消一次，无残余读锁，归因和扣量正确|
|A12|映射第二页失败、无复核证据、旧 ID 合并、隔离库 CLI 成功路径|失败非零退出，未知可辨，原映射可追溯，独立统计一致|
|A13|31 日跨进程续传、空日期、非空 jsonb、源冷却及 11 联赛调度|非零进度恢复，无串批、重复应用或未派发扣量|
|A14|实体失败耗时 90 秒、连续失败至耗尽、冷却恢复、后续批次异常|完成及重试时间正确，计数独立，已提交项不重复应用|
|A15|预算不足、慢正文、真实坏 JSON、备源失败、正常响应|未派发零扣量，错误分类和 retry_at 保留，结束日志无遗漏或重复|

### 14.8 联合验证与关闭标准

1. **开发完成。** 每项提交附修改范围、失败样本、修复后结果及未覆盖边界。先跑相邻模块测试，再执行第 8、13 节命令、npm run typecheck 和 npm test。确认构建使用当前代码。真实 PostgreSQL 使用独立测试库，核对并发用例实际执行。此前六文件 136 项通过只作基线，不能代替本次验收。
2. **允许灰度。** T1～T5 对应矩阵通过，确认旧实例能读新增字段、旧批次隔离策略可回滚。按第 13 节先发布兼容读取，再发布 B、A。核对 A/B、relay 制品版本及 watchdog 执行失败路径，不能仅看进程健康。
3. **允许关闭。** 按第 13 节跨真实定时周期和 UTC 日观察。逐联赛核对覆盖、调用量、回执、复核资格、结算及告警恢复。异常时按第 8、13 节停止灰度并隔离受影响批次，保留原始账本。外部故障未恢复的项目单列跟踪，不宣告全部正常。
4. **后续复审。** 沿用 T1～T5 和 A01～A15 编号更新证据。只有明确违反既定规则、存在可说明的数据风险或出现回归时才重开对应任务，写明触发条件、预期、实际和验证方法。缺测试证据标为待验证，纯优化另列，不循环追加同类整改章节。

### 14.9 本轮实际修复记录

本轮在当前完整工作区（基线 `4f75aa9` + 未提交改动）上使用隔离临时 PostgreSQL 17 容器完成复现、失败测试先行、真实生产调用链修复与联合验证，未改动生产库、未执行 git 提交/推送/回滚。

|任务|原始问题与根因|实际修改文件与关键函数|最终实现规则|修复前复现|修复后验证|未覆盖边界|状态|
|---|---|---|---|---|---|---|---|
|T1 账本确认与结果交付|`recordFinish` 对 `collected` 终态未校验 `collector_result.expires_at`、缺失结果时盲返 `collected`；任务截止比较使用入参 `now` 与 `<`；发布期间写入跨过截止无保存点回滚；206 过期页未置 `expired`/清 `active_attempt`；`recordPage` 未用 `clock_timestamp()`；`remote-client` 账本未确认错误缺 `failureOrigin: "persistence"`。|`src/provider/collector-ledger.ts` (`recordFinish`, `recordPage`)；`src/provider/remote-client.ts` (`collectUnlocked` 分支)；`src/provider/registry.ts` (`recordSourceFailureIfUnavailable`)；`src/infrastructure/dual-collector-ops.pg.test.ts`；`src/application/collected-b1.test.ts`；`src/provider/remote-client.test.ts`|持锁后读取 `clock_timestamp()`；严格按 `actualNow < effectiveExpiresAt` 判断；区分执行发布截止 `min(task.deadline, minPageExpiresAt, rawResultExpiresAt)` 与结果消费/恢复截止 `min(rawResultExpiresAt, minPageExpiresAt)`；真实 PG 事务使用 `SAVEPOINT sp_publish_result`，写入后再次校验 `clock_timestamp()`，跨界回滚结果/明细/恢复记录并保留真实 `known_used`；206 过期页转 `expired` 清 `active_attempt`；`collected` 无结果返 `failed`、过期返 `expired`；`windowCrossed`/`pendingPersistenceError` 补 `stale_attempt`/`expired` 检查；账本未确认错误标记 `failureOrigin: "persistence"` 不触发源熔断。|`[A02/A03 PG]` 复现锁等待跨截止后仍返回 `collected`（期望 `expired`）。|`[A02/A03 PG]` 通过；`remote-client.test.ts` 32/32、`collected-b1.test.ts` 23/23、`[R4-12/R4-05]` PG 通过。|跨主机时钟漂移与生产长事务观察待灰度核验。|已完成并验证|
|T2 真实调度注入与配置兼容|`createApplicationRuntime` 未注入 `nextScheduledTriggerAt`/`resumeMinWindowMs`/`resumeSafetyMarginMs`；`resume_expired` 仅写日志未隔离旧批次；`collector_page` 缺 `mapping_version` 列且 `findActiveBatch`/`getPages` 不返回，`compatMismatch` 通过类型断言默认放行；`recordStartIn` 在 `replace_batch_id` 同分钟重开时被 `latestTask` 选中已过期旧批次抛 `COLLECTOR_TASK_EXPIRED`。|`src/runtime/application-runtime.ts` (`nextVpsPeriodicTriggerAt`, `VPS_RESUME_MIN_WINDOW_MS`, `VPS_RESUME_SAFETY_MARGIN_MS`, `createApplicationRuntime`)；`src/jobs/tick.ts` (`createJobsTickHandle`)；`src/cloud-function/runtime.ts`；`src/application/provider-sync-job.ts` (`handleLoaderDeferral`)；`src/infrastructure/postgres-schema.ts`；`src/provider/collector-ledger.ts` (`recordPage`, `getPages`, `findActiveBatch`, `expireBatchForRestart`, `recordStartIn`)；`src/provider/remote-client.ts` (`compatMismatch`, `adoptOpenBatch`)|`src/jobs/tick.ts` 显式注入 `nextVpsPeriodicTriggerAt`（UTC `:01/:16/:31/:46`）、4s 最小窗口及 10s 安全余量；`cloud-function/runtime.ts` 注入 `(earliest) => earliest` 不硬编码 VPS 周期；`resume_expired` 调用 `expireBatchForRestart` 仅隔离 `deferred` 批次不碰在飞/终态任务；`collector_page` 增量迁移可空 `mapping_version` 列，缺失或不匹配 fail-closed 重开；`replace_batch_id` 跳过 `latestTask` 并分配新 `batch_id`；`adoptOpenBatch` 派发前复查剩余窗口。|`[A05]` 复现返回 `partial_progress`（期望 `resume_expired`）；`[A06 PG]` 复现 `active1.mapping_version` 为 `undefined` 及同分钟替换抛 `COLLECTOR_TASK_EXPIRED`。|`application-runtime.test.ts` 4/4、`[A06 PG]` 通过、`postgres-schema.test.ts` 24/24、`remote-client.test.ts` 32/32。|生产跨 UTC 日 31 天续传实测待灰度观察。|已完成并验证|
|T5 HTTP 超时取消资源释放|`readResponseTextWithAbort` 在 `abort`/`catch`/`finally` 中 `await cancelOnce()` / `await cancelPromise`，当 `ReadableStream.cancel()` 返回永不结束 Promise 时永久挂起并持锁。|`src/provider/transport.ts` (`readResponseTextWithAbort`, `getJsonResponseOnce`)；`src/provider/transport.test.ts`|单 reader 仅触发一次 `reader.cancel().catch(() => {})`（fire-and-forget，不作为返回前置条件）；`finally` 立即移除监听并 `releaseLock()`；补 `abortPromise.catch(() => {})` 防未处理拒绝；保留首个中止原因及同步解析后 `deadlineAtMs` 复查。|`[A11]` HTTP 200/429/500 复现全部返回 `STILL_PENDING`。|`provider/transport.test.ts` 42/42、`collector/transport.test.ts` 19/19 全部通过，`cancelCalls === 1` 且 `stream.locked === false`。|真实网络半开连接长周期观察待灰度验证。|已完成并验证|
|T3 单场复核隔离与积压审计|异常复核计数与冷却未按来源隔离、仅保留单条 `last_review_event_id`、无乱序旧事件拦截；`scripts/audit-settlement-backlog.mjs` 使用 `${namespace}_${name}` 而非 `cloudBaseCollectionName` 导致真库查询 `match_provider_mappings`/`scheduler_state` 必报 `42P01`，且未输出每日兜底调度证据。|`src/domain/types.ts` (`AnomalyReviewState`, `Anomaly`)；`src/application/anomaly-persistence.ts` (`computeMatchReviewUpdate`, `isMatchReviewEligible`, `persistAnomalyInTransaction`)；`src/application/provider-fixture-sync.ts`；`scripts/audit-settlement-backlog.mjs` (`createDocumentReaderFromDb`, `readBacklogSnapshot`, `auditSettlementBacklog`)|保留 `matchId:type` 主键；新增 `review_by_provider` 与 32 条 `recent_review_event_ids` 有界去重及 `checkedAt < last_checked_at` 乱序保护；多源下仅所有来源均冷却才写顶层 `next_review_at`；审计 CLI 改用 `cloudBaseCollectionName`，在同一只读 `repeatable_read` 快照读取 `post_finish_daily_fallback`，缺失显式标 `unavailable`。|`A12` 真 PG CLI 复现 `42P01 relation "football_a12_cli_test.a12_match_provider_mappings" does not exist`。|`anomaly-persistence.test.ts` 7/7、`provider-window-loader.test.ts` 10/10、`provider-active-window.test.ts` 8/8、`audit-settlement-backlog.test.mjs` 9/9 及 `A12` 真 PG CLI 均通过。|历史无复核证据记录保持 `unavailable`，需生产灰度核查。|已完成并验证|
|T4 任务组并发状态与告警投递|`tick.ts` 使用无锁 `load -> save(nextState) -> log -> save(drainedState)`，并发更新易覆盖状态与新事件；`service-logging.ts` 告警白名单缺 `defer_reason` 与双计数。|`src/jobs/tick.ts` (`GroupAlertStore`, `createSchedulerStateGroupAlertStore`, `runJobsTick`)；`src/shared/service-logging.ts`；`src/infrastructure/dual-collector-ops.pg.test.ts`|新增事务化 `mutate()`（基于 `getForUpdate()` + 冷启动唯一冲突重试）与 `acknowledgeEvents()`（仅剔除已投递 `event_id`，保留并发新增事件）；事务内仅持久化状态与 `pending_events`，事务外按至少一次语义投递日志；白名单补 `defer_reason`、`http_failure_count`、`entity_failure_count`。|静态调用链确认全量 `save(drainedState)` 覆盖风险。|`[A10 PG]` 双连接池并发冷启动、重复 `invocation_id`、乱序 `1→2→1`、并发 ack 与新增恢复事件通过；`tick.test.ts` 25/25、`service-logging.test.ts` 24/24 通过。|外部告警接收端若需严格 exactly-once 须由接收端按 `event_id` 去重。|已完成并验证|

**独立复核与补修（2026-12-19）**

下表补充上轮记录，发布判断以 14.11 为准。

|任务|修复前证据|本轮实现与验证|
|---|---|---|
|T1 / A02、A03|隔离 PG 将已收集任务的 deadline 设为当前数据库时间，结果仍有效一分钟。相同尝试重放实际返回 collected|collector-ledger.ts 的 recordFinish 对重放复核任务截止，保留 Date 毫秒精度。dual-collector-ops.pg.test.ts 增加该样本。首次发布、终态重放与已提交回执消费各自校验，保留原消费期限|
|T2 / A05、A06|检查运行时和数据库读写|application-runtime 注入 VPS 调度，云函数覆盖策略。开放页读写 mapping_version，真库验证版本缺失和变更。原有 P0-01 PG 固定时间已过期，R4-12/R4-05 将时钟向下取整到分钟后可能耗尽 25 秒期限。两者改用当前时刻，后续阶段相对偏移|
|T5 / A11|复跑永久挂起取消样本|现有 reader.cancel 异步处理通过，保留实现|
|T3 / A07|新增 A07 路径中 BSD 冷却，预期 5d 两次查询，实际零次。执行 90 秒的坏分样本将资格提前了 90 秒|provider-window-loader.ts 按主源及各比较源筛选，当前来源无目标时继续下一来源。provider-fixture-sync.ts 在写复核记录时读取完成时钟。post-finish、near-match、live-match、sync-service、full-schedule、stale-recovery 的构造入口传入时钟|
|T3 / A12|provider-post-finish.test.ts 的 A-S3-09 首次延期未留下审计证据|provider-post-finish.ts、cloudbase-scheduler-state.ts、collections.ts 和审计 CLI 增加 UTC 当日延期证据。独立文档 post_finish_daily_fallback_deferral 不推进完成游标。当天完成优先，旧日延期不覆盖新日。隔离库运行构建产物写入延期再写完成，CLI 先返回 deferred、quota、完成时间为空，再返回 completed 且清除报告中的延期原因|
|T4 / A09、A10|tick.test.ts 的 17.6 样本显示告警缺失延期原因与两种计数|tick.ts 在持久化事件前填入组内一致值。原因不同显示 mixed，计数不同显示 null，逐项明细保留在 timer_summary。投递按至少一次处理，接收端用 event_id 去重|

### 14.10 验收执行结果

|编号|真实测试文件|测试名称|执行结果|真实 PostgreSQL|剩余风险 / 备注|
|---|---|---|---|---|---|
|A01|`src/provider/remote-client.test.ts`|`[A01] stale attempt losing ownership gets ProviderStaleAttemptError on both 200 and 206 without delivering or claiming resumable`|通过|否（单测）|—|
|A02|`src/infrastructure/dual-collector-ops.pg.test.ts`|`[A02/A03 PG] enforces clock_timestamp() expiry across lock wait, earliest deadline, post-write crossing, and terminal replay checks`|通过|是（PG 17）|锁等待、页链早于结果截止、写入后跨界 `SAVEPOINT` 回滚、206 过期页清理均已验证|
|A03|`src/provider/remote-client.test.ts` + `src/infrastructure/dual-collector-ops.pg.test.ts`|`[A03] CollectorLedger.recordFinish distinguishes applied vs collected...` + `[A02/A03 PG]`|通过|是（PG 17）|缺失结果返 `failed`、过期结果返 `expired`、迟到尝试返 `stale_attempt`|
|A04|`src/provider/remote-client.test.ts`|`[A04] accounts 6+8=14 calls identically on legacy callback and new settle path, and keeps unknown usage null`|通过|否（单测）|—|
|A05|`src/runtime/application-runtime.test.ts` + `src/application/provider-sync-job.test.ts`|`[A05] real createApplicationRuntime injects VPS periodic schedule policy...` + `[A05] decideBatchResume marks resume_expired...`|通过|否（单测）|已通过真实运行时入口注入验证|
|A06|`src/infrastructure/dual-collector-ops.pg.test.ts` + `src/provider/remote-client.test.ts`|`[A06 PG] persists mapping_version across process restarts with non-empty jsonb...` + `[A06] batch reuse enforces digest/mapping/session compatibility...`|通过|是（PG 17）|真库验证非空 jsonb、映射变更/缺失拒绝、换节点重开、同分钟替换与 `expireBatchForRestart`|
|A07|`src/application/anomaly-persistence.test.ts` + `src/application/provider-window-loader.test.ts`|`[A07] isolates review counts and cooldown per provider, deduplicates older event IDs, and rejects out-of-order events` + 窗口过滤测试|通过|否（单测）|双进程并发领取真实 PG 压测待补|
|A08|src/application/provider-window-loader.test.ts、collected-b1.test.ts|T3/A07 A08 defers、回执分项用例|部分完成|否|协议样本经窗口加载、applyFixtureForJob、确认、真实结算服务及重复应用，正式比分 2∶1，结算记录一条。未用同一真实传输回执贯穿全程|
|A09|`src/jobs/tick.test.ts`|`T4/A09 enforces per-task unrecovered set across partial skip, new defer, idle, maintenance isolation, and single recovery event`|通过|否（单测）|—|
|A10|`src/infrastructure/dual-collector-ops.pg.test.ts` + `src/jobs/tick.test.ts`|`[A10 PG] serializes concurrent group alert state mutations...` + `T4/A10 rejects out-of-order round replay...`|通过|是（PG 17）|双连接池并发写、冷启动重试、乱序与按 `event_id` 确认已真库验证|
|A11|`src/provider/transport.test.ts` + `src/collector/transport.test.ts`|`[A11] HTTP 200/429/500 timeout exits promptly when ReadableStream.cancel() never resolves / rejects...` + `CountingProviderHttpClient [A11]` 9 用例|通过|否（单测）|全路径确认 `cancelCalls === 1`、`stream.locked === false`|
|A12|`scripts/audit-settlement-backlog.test.mjs` + 真实 PG CLI 验证|`[A12] reports daily_fallback...` + 隔离 PG 17 直接运行 `node scripts/audit-settlement-backlog.mjs`|通过|是（PG 17）|已修复 `cloudBaseCollectionName` 映射错误，与独立 SQL 计数一致，错误 schema 非零退出|
|A13|`src/provider/remote-client.test.ts` + `src/application/provider-sync-job.test.ts` + `src/infrastructure/dual-collector-ops.pg.test.ts`|跨进程续传、空日期、11 联赛隔离与 `[A06 PG]`|部分完成|是（部分）|真实 31 日完整端到端生产定时器观察待灰度执行|
|A14|`src/application/provider-sync-job.test.ts`|90s 完成 / 150s 首次重试资格、连续失败耗尽、冷却恢复与后续批次异常|通过|否（单测）|—|
|A15|`src/collector/transport.test.ts` + `src/provider/transport.test.ts` + `src/application/due-match-observer.test.ts`|预算不足、慢正文、坏 JSON、UTF-8 分块、`retry_at` 传播与单次结束日志|通过|否（单测）|—|

**Gemini 上轮测试统计（保留用于对照）**
- `npm run typecheck`：通过（exit 0）。
- `npm run build`：通过（exit 0）。
- 15 个核心定向测试文件：15 passed / 308 passed（exit 0）。
- 关联应用与调度 6 文件（含 `collected-b1.test.ts`）：6 passed / 389 passed（exit 0）。
- `npm test -- --maxWorkers=3 --minWorkers=1`（受包装器限制为 2 worker）：362 passed, 14 skipped / 5361 passed, 91 skipped（exit 0）。
- `npm run test:integration`：2 passed / 5 passed（exit 0）。
- 隔离 PG 17 `dual-collector-ops.pg.test.ts`：全量 33 passed / 3 failed（`watchdog` 因容器无 systemd 单元、`[P0-01 PG]` 因测试硬编码过去日期 `2026-12-17`、`[R4-12/R4-05]` 原硬编码 `2026-12-15` 更新为当前分钟后单独重跑通过，其余 `[A02/A03 PG]`、`[A06 PG]`、`[A10 PG]` 全通过）。
- 隔离 PG 17 `scripts/audit-settlement-backlog.mjs` CLI：成功与失败路径均通过（exit 0 / 非零）。

### 14.11 剩余风险与发布结论

**本轮复核记录**

- npm run typecheck、npm run build 最终退出码均为 0。npm test -- --maxWorkers=3 --minWorkers=1 两轮各 362 文件通过、14 文件跳过，5361 项通过、91 项跳过，退出码 0。全量运行期间及之后的改动已定向复跑，组告警与日志 49 项、含 A08 的窗口加载 10 项通过。未再次运行整套最终快照。

- 隔离 PostgreSQL 17 首轮 33 通过、3 失败。修复测试时钟并增加 A03 后，34 通过、2 失败，分别为到期重放和系统调度依赖。修复后 36 项通过。watchdog 成功用例运行真实子进程并读取隔离库，使用临时 systemctl 输出模拟正常定时器。真实 VPS 的服务状态仍待核验。
- 两个入口集成文件共 5 项通过。告警字段变更后单独复跑 tick 和 service-logging，49 项通过。各次统计有重叠，不相加。
- A08 已有比分、回执和结算分项测试。尚缺同一比赛从远端响应到结算账本的完整联合证据。A13 的 31 日实际跨周期恢复、11 联赛及跨 UTC 日运行仍待观察。

**发布判断** 暂不直接放行生产。按第 13 节先核验目标环境 systemd、补齐 A08 同一回执贯穿证据并确认迁移，再决定灰度。collector_page.mapping_version 沿用已有可空 text 增量迁移。旧页缺标记时隔离。新增调度证据使用现有文档表，旧记录缺时间时保持未知。回滚保留可空列及证据，先关闭长时续传并隔离未完成批次。本次未部署、提交或推送。
