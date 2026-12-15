# 方案二开发与验收规范 · 国内业务与海外双采集节点

2026-12-15 · v1.0 · 待开发、待演练。对应[部署需求](DOUBLE_SERVER_DEPLOYMENT_REQUIREMENTS.md)。业务决定见需求第 12 节，本文固定实现契约和测试预期。下文新增模块、字段、命令入口均为交付要求，不能假定已存在。

## 1. 运行边界与交付顺序

| 批次 | 改动位置 | 完成条件 |
|---|---|---|
| P0 | A 的 PG 迁移、共享协议、测试时钟、上游桩 | 空库及现有库重复迁移通过，旧版本可读，回归基线归档 |
| P1 | B、C 的 `src/collector/` 与 A 的 `src/provider/remote-client.ts` | 五源及 Wikidata 契约一致，A 禁止外网数据源后仍可采集 |
| P2 | `src/jobs/worker.ts`、`src/jobs/tick.ts`、`src/runtime/`、`src/ops/main.ts` 及 football-ops.service | 先交付 ops_process 心跳、正向探测、路由租约与维护，再验收选路、额度、超时、故障恢复及并发写入测试通过 |
| P3 | 预测、结算、更正、重建、查询及小程序 | 7B 从提交到历史统计全链路一致 |
| P4 | 在 P2 的 ops 进程接入命令消费、年龄扫描、通知投递及日报，交付运维 API、admin 与海外反向探测 | 对每项操作验证权限、审计、幂等、失败及恢复 |
| P5 | 本地与异机备份、容量和切换演练 | 从独立副本恢复、测量恢复点、演练降级和回滚后交付 |

同仓同次构建，A 运行现有 HTTP、Worker 和 periodic，B、C 各运行 `dist/collector/http.js` 和独立 `dist/ops/relay.js`。A 新增 football-ops.service，入口 `dist/ops/main.js`。本机 watchdog 用 systemd timer 检查各进程心跳。禁止启用第二套实时 timer。B、C 不加载业务运行时或 PG，不持有用户资料。A 的微信登录、邮件及已配置备份传输保留。三机无外部监控服务。

### 1.1 国内进程职责

- football-ops 独占常规定时正向探测及 ops_health、ops_route 写入，每 15 秒检查数据年龄，每秒领取到期命令及通知，每分钟检查日报。各循环独立定时、同类不重入，采用数据库租约防重。API、Worker、periodic 读取路由并上报失败，单任务可立即改派，不能自行改全局主节点。
- Worker 保留最长 30 分钟业务休眠，独立每 15 秒上报心跳、下次唤醒时间及正在执行的 tick 起始时间。football-ops 每 15 秒独立续报心跳。当前持租实例心跳缺失或距数据库当前时间达到 45 秒时告警，业务进程按 4.3 兜底。恢复后过期租约重新领取，禁止重发结果未知的写操作。
- 本版统一采用 UUID v4 的 request_id 和 attempt_id，日志另记 job、provider、node、ordinal。需求中的可读编号仅作展示。需求中原由 Worker 承担的常驻运维职责按本节实施。

## 2. 数据结构与事务边界

在 `src/infrastructure/postgres-schema.ts` 现有 schema 内增加运维专用关系表，复用命名空间和标识符转义。所有时刻用 timestamptz，协议用带 Z 的 ISO 8601 毫秒值，耗时用整数毫秒。键默认 UUID，版本 bigint 从 1 递增。以下括号为唯一键，未列出的状态禁止写入。

| 表及唯一键 | 必备列和规则 |
|---|---|
| ops_config(version) | body jsonb、actor、reason、created_at，追加写 |
| ops_route(singleton=1) | config_version、epoch、active_node、mode、switched_at、lease_owner、lease_until、drill_state jsonb。无演练为 SQL NULL，否则必须含 command_id、actor、prev_mode、prev_node、prev_epoch、drill_epoch、started_at、until，时间以 PG 为准 |
| ops_health(node,scope) | scope 取 node、来源代号或 key 加密钥编号，记录 state、seq、observed_at、healthy_since、失败计数、blocked_until、trial_id、last_success、last_error。拒绝旧 seq |
| collector_task(request_id) | 唯一业务去重键为 (job,provider,query_hash,scheduled_at,batch_id,start_page)，六列均非空。query_hash 排除游标和页码。首派按前四项稳定派生 batch_id，首次页码统一为 1，单页任务同样处理。续查沿用原批次，start_page 取下一页，重试不换批次或起始页。保存 config_version、deadline、active_attempt、state、result_digest |
| collector_attempt(request_id,ordinal) | ordinal 限 1/2，attempt_id 全局唯一，保存 node、key_ref、额度窗口、预留、已知实耗、结果类别、起止时刻、reconciled_at |
| ops_event(event_id) | kind、target、phase、severity、opened_at、resolved_at、摘要。未恢复同类同目标仅一条活动事件 |
| ops_delivery(event_id,phase_seq,channel) | 目的地配置编号、状态、租约、next_at、tries、accepted_at、脱敏错误。到期未完成项建部分索引 |
| ops_command(command_id) | actor、payload_hash、action、reason、before、after、status、created_at、finished_at。含失败和回滚审计 |
| collector_page(batch_id,page_no) | request_id、query_hash、node、key_ref、cursor_scope、next_cursor、已验证 rows、digest、expires_at。按 collector_task 的批次关联 |
| ops_process(node,role,instance_id) | boot_id、heartbeat_at、applied_version、next_wake_at、tick_started_at、build、protocol、config_digest、clock_offset_ms。仅当前活动实例参与就绪判断 |
| ops_key_binding(key_ref,revision) | expected_fingerprint、activated_at、操作者，单一生效版本。各节点在 ops_health 的 key 作用域记录实际指纹和验证状态 |
| prediction_risk(match_id,window_id) | opened_at、original_deadline_at、closed_at。首次进入时锁定比赛并保存截止，重复告警不得覆盖，单场最多一个开放窗口 |
| ops_daily(report_date) | 北京日期主键、唯一 event_id、统计快照及创建时间。与 ops_event 和投递同事务插入，事件 target 使用日期，冲突读取原记录 |
| backup_status(target) | enabled、base_id、timeline、连续 WAL 终点、recoverable_at、verified_at、last_error、bytes。每目标独立更新 |

所有外部 I/O 在事务外。出站前同事务锁任务、检查当前路由版本并预留配额，写入派发记录再提交。租约领取采用短事务和 SKIP LOCKED，只有当前租约所有者能完成。进程重启后按数据库期限恢复，过期已派发按未知消耗处理。不能从海外日志重建权威账本。任务、尝试和投递明细保留 30 天，未对账和未解决项不清理。配置、管理审计和取消证据独立保留。

## 3. 海外采集契约

共享类型放入 `src/shared/collector-contract.ts`，同时提交运行时校验和契约样例。Caddy 仅向 A 固定出口开放，按节点配置不同 Bearer 凭据，通知与采集凭据分离。HTTPS 校验域名及证书，禁止跨域重定向、任意 URL、原始 SPARQL 和透传认证头。日志只留请求编号、来源、阶段、状态、耗时、计数及错误码。

| 路径 | 输入与输出 |
|---|---|
| GET /healthz | Caddy 本地 200。不能用于判断业务就绪 |
| GET /readyz | 200 或 503，返回 node、build、protocol、ready、reason、inflight、oldest_age_ms、capabilities。做本地模拟解析，不调用上游 |
| GET /internal/v1/status | 各来源最近成功、错误、版本、内存及队列摘要，不返回原始密钥 |
| POST /internal/v1/fixtures | league 为 ProviderAdapterLeague，mode=season 或 range，后者必填 from/to（YYYY-MM-DD，含首尾）。返回 ApiFootballFixture[] |
| POST /internal/v1/live | 同 range，任务优先级为实时 |
| POST /internal/v1/match | league、event_id，调用支持 fetchFixtureById 的适配器，返回单项或 null |
| POST /internal/v1/teams | league，返回 ApiFootballTeam[] |
| POST /internal/v1/champion | league_id、season_id，返回 WikidataChampionResult |
| POST /internal/v1/search | 仅注册过的查询类型。首版只支持 team，参数 league、name，在 fetchTeams 结果中按规范化名称过滤；其他类型 422 |

POST 统一信封示例，示例中来源对应的联赛引用从国内映射读出。

```json
{
  "protocol": 1, "request_id": "d646dbc6-c225-4600-b971-df621312be7b",
  "attempt_id": "e8df65ee-d966-4a56-a897-60926c975916",
  "node": "B", "provider": "bsd", "key_ref": "bsd#1", "cursor": null,
  "budget_ms": 12000, "max_calls": 3, "job": "live",
  "query": {"league":{"league_id":"premier_league","source_league_ref":"1","season_ref":"2026"},"mode":"range","from":"2026-12-15","to":"2026-12-15"}
}
```

- provider 枚举 fd、bsd、5d、of、sp、wikidata。无凭据时 key_ref=null。job 枚举 live、verify、fixtures、teams、champion、search。请求上限 64 KiB，解压后响应上限 8 MiB，超限返回 PAYLOAD_LIMIT。按联赛和日期拆分超限查询，不能把截断结果当空赛程。
- 响应必含 protocol、request_id、attempt_id、node、provider、ok、execution（none/started/complete/unknown）、calls、observed_at、elapsed_ms、upstream_ms、complete、data、error。未知 calls 为 null。最终入库仅接受 HTTP 200、身份与编号完全一致、complete=true 且结构验证通过。错误含 code、stage、upstream_status、retry_after_ms；无对应值填 null。保留配额响应头的规范化数值，禁止原样返回上游报错正文。
- 400 参数、401/403 内部认证、409 版本或尝试编号与内容冲突、422 能力不足、429 本机满载、503 未就绪均须在外呼前拒绝。上游失败统一 502 加需求 5.2 的 P_* 错误，超时 504。网关未带有效信封时一律视为执行未知，除非传输层证明未发出。重复 attempt_id 同内容在内存合并，缓存 5 分钟、最多 1000 条且总计不超过 16 MiB，先到上限先淘汰。

### 3.1 分页、限额与条件请求

请求 cursor 首次为 null。响应增加 next_cursor、rate_limit、cache_status。rate_limit 为 null 或含 limit、remaining、reset_at、scope 的对象，计数为非负整数，重置时间为 UTC，未知字段为 null，scope 限 account/key/source 或 null。多次调用按同窗口最小剩余量报告，未知值不能清空冷却。

- HTTP 206 专用于已验证分页续查，ok=true、complete=false、execution=started、data 为本段记录、next_cursor 为非空不透明字符串。只写暂存表，禁止发布。最终 200 才允许 complete=true、next_cursor=null。错误时 ok=false、data=null、next_cursor=null。禁止携带完整上游地址或密钥。
- cursor_scope 由适配器声明。固定页码或 offset 仅在查询、排序及快照标识均一致时可跨节点。密钥绑定游标还须同 key_ref、同指纹且上游允许。会话绑定仅限原节点原会话。未知、失效或无法验证时舍弃整批暂存，从第一页重取，原消耗照计。每个来源登记能力，默认禁止跨节点续查。
- 每段使用新 request_id、原 batch_id，改派沿用段编号并更换 attempt_id。续查在下轮新预算执行，禁止靠派生分段重置当前任务的两次尝试限制。批次从首段起 10 分钟过期，哈希覆盖来源、联赛、赛季、日期及排序。发布前检查页码连续、无游标循环、无冲突记录，过期或发布后删除暂存。
- SP 的 ETag 与原始行仅在各节点本地按来源、凭据版本和规范化查询共同缓存，受第 3 节内存总限约束。只有两者同时存在才发送 If-None-Match。cache_status 取 fresh、validated_304、miss 或 null。匹配的 304 复用数据，更新有效观测时间，比分不变则不更新变更时间。无匹配缓存返回 502/CACHE_MISS，禁止返回空数组，下次有预算时全量获取。

### 3.2 错误码白名单

| HTTP | error.code |
|---|---|
| 400 | INVALID_REQUEST |
| 401 / 403 | AUTH_REQUIRED / ACCESS_DENIED |
| 409 | PROTOCOL_CONFLICT、ATTEMPT_CONFLICT、CURSOR_INVALID |
| 413 | PAYLOAD_LIMIT（请求过大） |
| 422 | UNSUPPORTED_CAPABILITY |
| 429 | COLLECTOR_BUSY（节点满载） |
| 502 | P_RATE_LIMIT、P_UNAUTHORIZED、P_SERVER_ERROR、P_INVALID_DATA、COLLECTOR_PARSE_ERROR、CACHE_MISS、PAYLOAD_LIMIT（上游正文过大） |
| 503 | COLLECTOR_NOT_READY、COLLECTOR_CONFIG_ERROR |
| 504 | P_TIMEOUT、COLLECTOR_TIMEOUT |

200/206 的 error 为 null。其他组合视为 A 端 N_INVALID_ENVELOPE，按结果未知处理。A_*、N_* 仅由国内生成。内部 429 不触发来源冷却，上游限流按 P_RATE_LIMIT 处理。

## 4. 接线、额度和选路

### 4.1 拆分点

1. A 抽取 `src/runtime/provider-factory.ts`，由 `application-runtime.ts` 与 `vps-runtime.ts` 共同调用，`src/jobs/tick.ts` 在同一运行上下文只构造并传递一份 registry。工厂注入实现 ProviderAdapter 的 RemoteAdapter 及远程冠军查询，保留 registry、strategy、budget、key-pool、league state 及 PG 写入。沿用 `src/provider/sources.ts` 的比赛角色，FD 当前 archive_only，不因迁移改成主源。修正环境模板注释。远程模式下由 FOOTBALL_COLLECTOR_MODE=remote 显式开启（不按地址自动切换），loadProviderSources 读取按源配置的 FOOTBALL_PROVIDER_KEY_REFS_<SOURCE>（逗号分隔，如 FOOTBALL_PROVIDER_KEY_REFS_FD=fd#1,fd#2），省略 api_key 并跳过本地密钥必填检查。仅 B/C 本地模式校验真实密钥，禁止占位值。
2. B、C 通过 `src/provider/adapter.ts` 使用原五个适配器和 `wikidata-champion-client.ts`，仅加载本机凭据。适配器 beforeRequest 和底层 transport 不能重复计费。在实际发出 HTTP 前执行唯一计数闸门，每页、缓存验证、失败外呼各算一次。BSD 分页校验固定主机，SP 保留 ETag，304 且无匹配缓存时报告未取得快照。强制 disableTransientRetry，Wikidata 原内部超时取任务剩余值与 40 秒较小者。
3. 同时覆盖 Worker、periodic、`vps-runtime.ts` 的 sync_match_now、后台球队映射、`scripts/providers-map-teams.mjs`、`scripts/providers-suggest-team-mappings.mjs`、`scripts/bsd-changes-probe.mjs` 和线上监测脚本。生产来源探测只可在海外运行并经 A 授予额度，未迁移前停用独立 BSD monitor。关闭其他环境指向生产的 Cloud Timer。保留现有 sync:{job} 锁，禁止 B、C 运行 sync job。用测试拦截 A 的 DNS/HTTP，逐入口验证无直连数据源。
4. 将原来限制为 8 秒的父调用显式传递 deadline，不能默默延长用户 HTTP 请求。后台手动复核返回 202 和 command_id，由 football-ops 领取并调用同一 sync_match_now 服务执行。既有短预算路径不足完整窗口时记录 deferred 并交给后台调度，禁止在短请求内重复派发。

### 4.1.1 密钥与配置一致性

key_ref 直接复用 sources.ts 的 key_id（fd#1、bsd#1），保留既有顺序、历史用量与冷却。改造 key-pool.ts，远程分支使用经核准的 key_fingerprint，不对空值计算指纹。迁移前由原部署导出编号和指纹清单，沿用已有指纹算法，A 仅保留清单。轮换时显式启用新 revision，仅对确认更换的密钥重新判断旧失效状态，不清空账号配额。

B、C 在启动、配置变化和每次重新加入前通过受认证的 status 返回各编号指纹、来源与联赛映射摘要、协议及解析版本。A 按核准清单逐项比较，未知或不匹配的密钥只禁用该节点该密钥，映射不符隔离对应来源，协议不兼容隔离整机。后台显示差异及最后验证时间，隐藏指纹原值。滚动期允许不同构建号，须先验证契约兼容。

### 4.2 额度账本

改造 registry 的 prepareRequest 和 budget 的 reserve，使远程模式按尝试一次预留 N 次，不再走本地逐页扣额。复用现有 provider_usage 和 key 冷却，A 的 API 与 Worker 必须共享来源暂停、限流、5xx 断路状态。按来源、账号、密钥和适用的分钟/小时/日/月窗口固定顺序锁定，与尝试记录同 PG 事务。禁止先提交一个系统再异步补记另一个。

- 单场和单次冠军默认 N=1，其余 N=min(10, 各窗口可用数)，为零则沿用 provider-sync-job 的 deferred 和 reset 时间。跨窗口前停止开始新外呼，返回未完成并分段重排。若某页仍有 next 且预算耗尽，返回不可入库的续查结果，A 保存仅限同批次的已验证分页及不透明游标，下次在新预算内续查。游标仅包含经校验的分页参数，查询哈希不匹配或超过 10 分钟即作废并缩小日期范围。整个批次完成才发布快照。
- 确认未执行释放 N，已知实耗 k 释放 N−k，未知暂扣 N。只对原窗口对账一次，绝不抵扣新窗口。第三方 429 遵循重置时间，无提示等待 60 秒，禁止跨出口规避。对同一来源每个逻辑任务最多两次派发，切换来源须走原策略、共享父期限，不能重置调用预算。
- 任务状态 queued → dispatched → applied / deferred / expired / failed。更新 active_attempt 前锁定任务且比较旧尝试。成功应用时在国内业务写入事务中校验编号、截止、比赛版本、人工控制和冻结条件，再落业务结果及 applied。过期或已被替换的响应只对账。不能保证上游仅扣费一次。

### 4.3 统一判定顺序

A 重启由 football-ops 先获取路由写租约，读回 epoch、上次活动节点、偏好、人工禁用及到期时间、隔离和冷却记录。核对未完成尝试及预留，未知结果保守记账。旧进程心跳和试用租约失效后，并行重新探测 B/C。原活动节点合格则续用，原节点不可用才切换。禁止启动时重置为 B。恢复前未验证节点不可派发，自动回切仍需完整观察期。恢复时先按 9.3 核对演练状态，禁止重置截止时间。

**运维进程失联时的临时选路**

- API、Worker、periodic 只在有任务且满足 1.1 失联条件时触发。每次派发先读取当前禁用、隔离、额度及路由状态。PG 不可用或无法预留时停止派发。排除被禁用、隔离、冷却或配置不匹配的路径，不允许自行解除限制或发起恢复试用。
- 每个进程按节点、路由 epoch 和配置版本合并并发探测，成功与失败均从完成起缓存 15 秒。并行探测候选节点，使用当前 probe_timeout（默认 3 秒），等待计入任务总期限。只为当前任务选择探测成功的节点，优先保留原活动节点，演练过期则忽略演练偏好。无合格节点时 deferred。临时探测不写 ops_health 或 ops_route，不计入隔离或回切次数。正常任务、尝试和额度仍按原事务记录。
- ops 取得有效租约并完成首轮探测后发布新 epoch 和心跳。业务进程看到新状态立即清空本地缓存，丢弃旧探测的迟到结果。旧租约持有者的全局写入必须校验 lease_owner、lease_until 和 epoch。

需求 8.2、10、11 的数值是唯一默认配置来源，生成单一默认配置及边界测试。优先级依次为国内可写和任务有效性、人工禁用、来源能力及配额、就绪或隔离状态、管理偏好、自动 B 优先。节点与来源分别记状态。切换用 route.epoch 比较交换，跨进程只能领取一个 trial_id。失败切换重新读路由，不得超出两次尝试。

| 输入 | 确定动作 |
|---|---|
| 正常模式启动或健康记录年龄达到 3×probe_interval（默认 45 秒） | unknown，立即并行探测，首次成功可接单。之前已隔离者仍走试用 |
| 每 15 秒探测，3 秒截止 | 一次失败 suspect 暂停新派发，下一轮成功恢复。连续三次 isolated，正常调度时从故障起最多约 48 秒。反向心跳不能抵消失败 |
| 业务假死 | 按需求 11.3 滚动 90 秒统计，单源连续两次隔离该路径 60 秒，两个不同来源达到条件隔离节点。明确上游错误不计入 |
| 两台常规探测仅因超时均失败 | 按需求 11.2 独立 12 秒慢探测，间隔 30 秒，首个成功者仅试用一个实时任务，并发 1。三次常规成功加真实任务成功才退出慢速。无实时任务时等首个到期任务 |
| 隔离恢复 | 有可用节点时连续健康 300 秒且至少五次成功，再试一个到期任务；失败重置。无可用节点时允许一次紧急试用，失败等 60 秒。人工禁用始终优先 |
| 定时验证 C | 每来源距验证满 24 小时选首个普通到期任务，替代原派发，不复制。无到期任务显示未验证，禁止为测试激活 archive_only 来源 |

普通请求 3 秒连接、12 秒尝试、25 秒总限，均含在上级期限内。Wikidata 40/45 秒。超时用 AbortSignal 取消读取、分页和排队；先写失效标记，再放行备用。只有可证明未执行，或结果未知且属于直播/完赛只读任务并有新增预算，才允许改派。剩余不足完整窗口时不得改派。未完成任务按资源键合并到下一轮。实时采集阶段最多 50 秒，整个 Worker 仍有 90 秒保护。

## 5. 提前开赛和自动取消（7B）

### 5.1 证据与范围

本条仅覆盖单条预测资格，优先于旧 MVP 中有关此场景的限制。继续禁止物理删除预测或将整场置为 voided。自功能启用起覆盖仍开放、在赛及本次故障涉及的比赛，不批量改写启用前已归档赛事。

- 在 `src/provider/types.ts` 的规范化结果增加可选 actual_start 证据，包含 utc、source、event_id、field、precision、observed_at、payload_digest。只有明确表示实际第一节开球、时区明确、精度到秒或更细、与比赛映射一致的字段才能注册。每个字段随代码提交脱敏样本和语义证明，默认不信任未登记字段。预计 kickoff_at、fixture.timestamp、首次 LIVE、period_anchor_at、倒推分钟和服务器收到时间均不能单独作为实际开球。
- 一条已登记实际时间且无矛盾即可确认。多条按秒归一后不一致、证据缺失或比赛映射冲突时显示待核实，立即告警；后台用现有比赛复核入口补录实际时间、时区、证据出处和理由，必须有明确证据。确认后自动执行，无逐条审批。只对疑似提前开赛或中断期间仍开放且有潜在受影响提交的比赛设置结算阻断，不能因全源缺少实际时间冻结正常赛事。上线前逐源列明 supported / unavailable，无法证明的源必须走复核。
- A 保存风险窗口开始时的原截止。提交仍走 `PredictionService.submit` 和 `predictRejectReason`，按服务器时间判断。真实开赛 T 确认后，所有同一 canonical_match_id 的预测中 submitted_at >= T 均取消，T 前保留。T 恰好等于提交时刻也取消。原封盘标记只能提前关闭，不能重开。恢复期间收到的确认 LIVE 立即按现有规则封盘，不能等待证据补齐。

### 5.2 写入与重算

1. 扩展 `src/domain/types.ts`、`src/schema/collections.ts`、codec、仓储和 API 契约。matches 增加可空的 last_request_at、last_success_at、last_valid_observed_at、last_data_changed_at，依次记录发起、成功响应、有效观测、业务内容变化。仅单调推进，旧记录初始为空。风险截止取 prediction_risk.original_deadline_at。另增加 actual_kickoff_at、evidence_version、eligibility_state（clear/pending/applying）；predictions 增加 eligibility（旧记录缺省 valid，另值 cancelled_early_start）、cancelled_at、evidence_version。新增 kickoff_evidence(match_id,version) 与 prediction_adjustment(prediction_id,evidence_version)；记录前后资格、已应用赛果版本、旧分数、命中和有效次数、差量、操作者与原因。原始提交与唯一键不变。
2. 在 provider-status-sync、match-poll-apply、人工复核和提交入口使用同一逻辑比赛锁。先锁 canonical 对应比赛及关联比赛（ID 排序），锁内重读状态和时间。证据变化递增版本、置 applying，首次结算、更正、重试和在途 item 提交前均检查资格版本；冲突回滚重读。每批按 prediction_id 顺序处理 100 条，以唯一调整记录防重放，崩溃后从未完成项继续。
3. 未入账预测由 settlement-item-preparation 排除，取消后显示无分数，命中字段为空。已入账预测按实际已应用贡献冲回分数、有效次数、胜平负命中及精确命中，零分也要扣回有效次数。原 settlement_items.valid_prediction_delta 只支持 0/1，负数写独立 adjustment 账本，在同一 PG 事务内更新预测及用户聚合。禁止伪造赛果版本或复用整场取消。待处理旧 item 标记跳过并计入处理进度，不能卡住结算。
4. 更正、重建、等级、连胜、个人统计、赛季及各榜查询统一仅计 valid。按受影响用户及赛季调用 stats-rebuild-service、ranking-rebuild-service，刷新周等级及快照。重建从有效记录重算，不再叠加历史负差量。成功才清理 applying 并通知。证据纠错创建新版本，重算资格和最新有效赛果贡献，恢复合格记录也不得重新开放提交。
5. 更新 `src/api/v1/openapi.yaml`、prediction-query、比赛详情、个人预测、分享卡及管理后台。保留原预测并显示“已取消，提交时比赛已开赛”。在列表与详情返回 last_valid_observed_at、freshness 和 server_now。响应同时返回 freshness_thresholds_s（三个递增整数）和 freshness_since（首次应观测时间，未进入直播可为空）。小程序按服务端时间和随响应下发的阈值推进。空快照、时间倒退和不完整分页不刷新。页面恢复前台时重新校时。

freshness 固定为下表六值，按顺序首次命中即返回。仅 live 进入观测判断，含中场休息。年龄取 server_now 与 last_valid_observed_at 之差，下限为零。t1、t2、t3 使用当前生效配置，默认依次为 90、180、300 秒。

| 条件 | freshness | 展示 |
|---|---|---|
| 非进行中或已归档 | not_applicable | 隐藏直播新鲜度提示，即使无观测也不提示缺比分 |
| 进行中且无有效观测 | no_observation | 暂未获取比分。按 freshness_since 计时，到 t2 追加延迟提示，后台照常升级 |
| 年龄小于 t1 | fresh | 正常展示 |
| t1 ≤ 年龄 < t2 | stale | 显示最后更新时间 |
| t2 ≤ 年龄 < t3 | delayed | 另加数据更新延迟提示 |
| 年龄 ≥ t3 | critical | 用户提示同 delayed，管理告警升级 |

## 6. 管理后台和配置

`src/gateway/assemble.ts` 同时注册允许方法与处理器，沿用 `src/gateway/admin-auth.ts` 和 active admin 校验，复用现有防跨站请求与审计路径。修改 admin/index.html、app.js、api.js、state.js、styles.css 和 admin-frontend.test.mjs，新增“采集与运维”，分概览、节点与来源、任务、通知、备份、配置与审计。状态每 15 秒刷新，页面隐藏时暂停，失败保留最后数据并标明时间。

| HTTP，统一前缀 /v1/admin/ops | 行为 |
|---|---|
| GET /status | 三机观测方向、角色、版本、内存、延迟、来源能力、最近有效采集、当前事件、投递和各副本恢复点 |
| GET /history?kind=&cursor=&limit= | kind 限 command/config/event/delivery，按时间及 ID 倒序，默认 20、最大 100 |
| GET /commands/{id} | 返回 pending/running/succeeded/failed、错误码和完成摘要 |
| POST /commands | 统一执行下表枚举，返回 202 和 command_id，前端每 2 秒查询，60 秒后停止轮询并保留历史入口 |

请求体固定为 command_id、expected_version、action、params、reason（1～200 字）、confirmed=true。当前配置版本不符 409，同一 ID 同一操作者和内容重放原结果，不同内容 409。失败也记审计。401 未登录，403 非有效管理员，422 不合法参数，429 超出操作频率。拒绝未知字段。每次提交展示影响范围并二次确认，操作者和时间由后端生成。

| action | params 与约束 |
|---|---|
| set_mode | mode=auto/prefer_b/prefer_c。偏好节点不可用时继续使用健康节点，不绕过隔离 |
| set_node / set_source | target 为 B/C 或来源枚举，enabled 布尔。停用时 until 必填，未来 1 分钟至 24 小时。最后一个可用节点禁止手工停用。到期恢复候选，先探测再用 |
| drill | target=C，固定 10 分钟，执行第 9.3 节受控演练，重复启动返回 409 |
| probe | node=B/C/all，仅健康检查，不扣上游额度，不伪造恢复轮次 |
| recheck_match | match_id，复用 sync_match_now 及原预算，按比赛合并重复任务 |
| confirm_kickoff | match_id、实际 UTC 时间、原时区、证据出处、预期 evidence_version。禁止未来时间。仅记录证据并触发第 5 节，不给浏览器任意取消预测能力 |
| test_delivery | channel=email/telegram/all，每管理员每分钟一次，固定测试模板、固定收件人 |
| patch_config / rollback_config | patch 仅允许下表参数，回滚指定历史 version，二者生成新版本，不能恢复旧任务、密钥或旧故障状态 |

可编辑参数均为整数。秒为单位，connect 1～5、probe_timeout 1～5、probe_interval 10～30、upstream 3～10、attempt 8～20、task 17～45、wiki_attempt 15～40、wiki_task 20～50、stable 60～1800、freshness 三档各 60～1800。probe_failures 2～5，concurrency 1～3。默认取需求第 8、11、12 节。必须满足 probe_timeout < probe_interval、connect 和 upstream 各小于 attempt、task ≥ 2×attempt+1、wiki_task ≥ wiki_attempt+connect、三档严格递增。探测记录过期取 3×probe_interval。变更 15 秒内拉取并报告 applied_version，在途任务保留旧版本。降低并发不撤销已执行任务。后台不提供数据库恢复、任意 URL、Shell、凭据或 Bot 目标编辑。

probe_interval、probe_timeout、probe_failures 只作用于 A 的正向探测，反向 relay 固定使用第 7 节参数。Wikidata 改派时仍按实际剩余时间检查完整窗口。API、Worker、ops 每 15 秒拉取并报告版本，periodic 启动读取，运行超过 15 秒时同步刷新。B/C 按请求预算及本机上限执行。

在 `src/gateway/http.ts` 增加独立 GET /internal/v1/business-ready 处理器，使用按节点分配的 Bearer 凭据，缺失返回 401，错误返回 403。Caddy 入口先按 B/C 固定出口过滤。通过后仅返回第 7 节健康摘要，禁止复用管理员会话。

## 7. 互监、通知和日报

- A 保留现有 Caddy 对外 /health 的 404。在 `ops/vps/Caddyfile` 增加 /internal/v1/business-ready，仅 B/C 固定出口和独立凭据可访问。A 复用 vps-runtime 健康检查并分别返回 API、PG、Worker、ops 最近心跳时刻。B/C 每 15 秒检查一次，3 秒截止。C 连续失败三轮先报，B 从首次失败起满 90 秒仍失败才补报；连续成功三轮报恢复。仅报告观测方向。独立 systemd 服务承载反向检测与通知，不复用采集进程、队列或 DB。禁用采集不自动关闭观察服务。三机全失效无法告警。
- A 以同一事务写事件和 email、telegram 两条投递，后台实时可见。A 发邮件，Telegram 经 C 的 POST /internal/v1/notify 发送，确认未发送再用 B。请求固定 delivery_id、template、params、expires_at，按模板白名单校验，禁止任意转发。响应 200 表示已受理；发往 Telegram 前拒绝的 400/401/403/422/429/503（含 execution=none）或传输层证明未发出才视为未发送并改派 B；502/504、超时或断连视为结果未知，不改派，保留原 delivery_id 走重试。B/C 共用同一 Bot 和目标 chat，各自具备邮件能力。A 不持有 Bot token。观察端本机只保存最近事件编号与发送阶段的原子状态文件，无 SQLite。
- 按需求 12.2 的首次、30 秒、120 秒、300 秒投递。每次单渠道限时 8 秒，领取租约 30 秒，网络等待不占业务事务。每次重试前检查事件是否已恢复，过期故障用恢复摘要替代。响应不确定时保留同一编号，允许重复提示。投递接受和管理员已读分开。不能因通知失败停止采集、预测或封盘。
- 汇总键为类型、观测节点、来源或风险批次。阶段变化递增 phase_seq。预测仍开放及实际封盘分别触发，不能被一般故障去重。持续严重每 15 分钟提醒。新风险、提前开赛自动取消结果、恢复、备份链断裂均按三渠道处理。批量封盘按北京时间分钟合并。无用户身份或原始预测内容进入消息。
- football-ops 每分钟检查北京时间 09:00 是否已到。唯一键 daily_report + 前一自然日日期，区间为北京时间前一日 00:00 含至当日 00:00 不含。通过同一 Telegram 通道发送一次，不另发邮件日报。当天重启补发最近一期并标注延迟。当天无告警也发。字段按需求 12.4，成功率为有完整有效结果的逻辑任务数除以实际派发且终结的逻辑任务数，跨节点重试只算一个，分母零显示无样本。统计按完成时刻归日，状态快照标明采样时间。Bot 失败走邮件告警且不递归。

每次正反向 TLS 新连接检查对端证书有效期，连接复用时每天另建一次验证连接。按域名及证书序列号记录 tls_expiry，剩余 ≤14 天预警、≤7 天升级，换证验证成功后恢复。证书失效拒绝连接并报告 N_TLS_ERROR。海外观察端在 A 不可达时独立发送并在恢复后补录。

## 8. 独立备份与恢复

### 8.1 部署边界

仓库的部署包和身份迁移备份均不能替代数据库备份。选择 A 本机 PostgreSQL 物理基线和连续 WAL，异机通过 A 上独立 restic 仓库加密复制。按目标分别配置 BACKUP_CN_ENABLED、BACKUP_C_ENABLED，默认 false。国内目标为已验证兼容 S3 接口的国内对象存储，海外目标为 C 的隔离 SFTP 账户。每目标单独仓库、密钥、配额和定时器。C 仅存密文，解密密钥在 A 受限配置和独立离线恢复介质，不能与仓库同放。跨境副本须在运营方确认数据范围及适用要求后启用。

| 国内 | 海外 | 预期 |
|---|---|---|
| 关 | 关 | 本地继续，保护不足告警。API、Worker、采集及结算照常 |
| 开 | 关 | 仅校验国内目标，C 备份无需凭据 |
| 关 | 开 | 仅校验海外目标，国内桶无需配置 |
| 开 | 开 | 独立执行、独立告警、分别显示恢复点，任一失败不中断另一目标 |

禁止把备份单元作为业务 systemd Requires、启动前置、readiness 条件或业务配置必填项。已启用目标凭据缺失只使该目标失败。数据库恢复仅限受控 CLI。

### 8.2 数据链和资源保护

1. 用与生产 PG 主版本匹配的工具。独立本地复制账号、限制为本机、只读备份用途。每天北京时间 03:15 用 pg_basebackup plain 格式和流式 WAL 写入独立卷临时目录，使用 pg_verifybackup 验证后在同卷原子发布。失败保留上一有效基线，绝不暴露半成品。另存恢复所需的脱敏配置清单、版本和表空间映射。
2. 独立 pg_receivewal 异步接收 WAL 到备份卷，不使用同步提交、永久复制槽或等待远端上传的 archive_command。每 3 分钟提交一条 UTC 恢复标记，记录提交后 LSN 并请求 pg_switch_wal()，仅将已关闭且连续的段、时间线历史及标记清单发布。排除 .partial。断流后缺段立即报断链并重做基线，不得声称已追平。按实际段大小压测每日磁盘及传输量。
3. 每分钟每个已启用目标独立上传已发布且不可变的文件，先发布数据再发布包含 base_id、timeline、起止 LSN、段名及校验值的清单。每目标互斥，基线传输不能阻塞上一基线的 WAL 增量，分开安排流和仓库路径。校验远端对象存在及摘要后才推进该目标 recoverable_at。恢复点为该基线后连续覆盖的最后已提交标记时间，不用最近上传时间代替。每目标年龄 >5 分钟预警、>15 分钟严重；无可用基线或断链立即严重。首次初始化显示建立中且未达标。异机整体取启用且合格目标的最新恢复点，逐目标失败仍告警。
4. 本地保留最近两个验证通过的基线及依赖 WAL，异机保留 7 天完整链。每日 05:30 清理前按依赖清单确认新链可恢复，禁止删除唯一合格链。备份独立卷和配额，使用率 80% 告警，90% 暂停新增大基线、优先清理已过期完整链，95% 停止本地接收并报保护中断。恢复空间后检查缺段。单进程串行、低 CPU/IO 优先级，A 备份运行预算 200 MiB，单元合计硬上限 256 MiB，C 限制备份存储配额。超过预算只终止备份任务并告警。上线实测短间隔强制切段的成本与恢复点。
5. 每周日 04:00 在隔离目录、独立端口离线验证各已启用目标，逐一恢复基线，核验清单及 WAL，配置 restore_command 和 recovery_target_time 回放到选定标记，禁止连接生产应用或启动调度。验证最后标记、预测唯一性、已应用结算与用户积分抽样、运维表和权限，记录实际 RPO、耗时、失败段及日志。容量不足改用隔离运维环境，禁止挤占生产数据卷。真实灾难恢复先隔离旧主和写入，保留现场，人工核准恢复点，恢复校验后只开放一个写主，先对账再恢复调度及通知。

工具依据可查 [PostgreSQL 基线备份](https://www.postgresql.org/docs/current/app-pgbasebackup.html)、[WAL 接收](https://www.postgresql.org/docs/current/app-pgreceivewal.html)、[时间点恢复](https://www.postgresql.org/docs/current/continuous-archiving.html)、[基线校验](https://www.postgresql.org/docs/current/app-pgverifybackup.html) 和 [restic 仓库配置](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html)。目标版本、对象存储兼容性及 5～15 分钟恢复点均须实测。

## 9. 交付物、验收和回滚

### 9.1 部署交付

- 补齐 `ops/vps/` 的 A 模板和 `ops/collector/` 的 B/C 模板、Caddy 路由、systemd 单元、环境变量说明、依赖版本、探测脚本、备份恢复手册、日报预览和配置校验。B、C 同一构建，A 各客户端从统一配置取地址。B/C 为采集与通知分配独立进程和内存限制。日志轮转与磁盘限额必须覆盖三台。
- 环境清单至少包含 A 的 FOOTBALL_COLLECTOR_MODE、FOOTBALL_PROVIDER_KEY_REFS_<SOURCE>、COLLECTOR_B_URL、COLLECTOR_C_URL 及分节点认证引用，B/C 的 NODE_ID、A_READY_URL、来源密钥映射、TELEGRAM_BOT_TOKEN、TELEGRAM_CHAT_ID，三台的邮件服务和固定收件人配置。备份配置只加载到 A 的备份单元。敏感值来自受限配置文件，样例只留占位符。不得把真实地址凭据、用户快照或实例备份提交仓库。
- 现有 schema-migration.ts 不能自动完成本次升级。扩展 scripts/vps-db.mjs 的 plan/apply 及校验，业务文档兼容缺失字段。按新增表及索引、读兼容版本、写入新字段、功能开关的顺序推进。上线前在恢复副本上对现有约束、所有状态枚举及旧数据执行两次迁移。保留生产 --allow-prod 保护，禁止自动删表或重置版本。
- 提交 OpenAPI、采集契约样本、脱敏上游证据矩阵、数据字典、报警模板、配置上下限及对应自动化测试。每批运行 npm run typecheck、npm run build、npm test，另跑隔离 PG 集成和 admin 前端测试。报告中列出跳过项，缺 PG 环境的跳过不得记作通过。

### 9.1.1 资源与进程保护

以下为首发预算，单位 MiB。按实际峰值复核，不能把各进程上限之和当作可用内存。

| 主机 | 运行预算 | systemd 初始 MemoryMax |
|---|---|---|
| A 2048 | 系统 250、PG 400、API 300、Worker 200、periodic 150、ops 100、Caddy 50、日志 50、备份 200，余量 348 | API 512M、Worker 256M、periodic 256M、ops 128M、备份合计 256M |
| B 1024 | 系统 200、Caddy 50、collector 250、relay 100、日志 50，余量 374 | collector 320M、relay 128M |
| C 8192 | 采集与通知沿用 B 预算，备份账户隔离 | collector 320M、relay 128M，备份传输另设 512M |

- A 的 football-ops.service 单独设置 FOOTBALL_PG_POOL_MAX=3，Worker 保持 2。命令和通知共用一个池，领取后释放连接再执行外部请求，recheck_match 不另建池。记录连接等待 p95、峰值占用、获取超时、心跳延误及整机可用内存。仅在压测确认短事务排队影响探测或投递且 PG 总连接和内存有余量时调到 4。基线、恢复演练、清理任务互斥，避开 periodic 与直播高峰。A 的 MemAvailable 低于 384 MiB 时延后大任务 5 分钟再检查，不停 WAL 接收和已关闭段传输。持续延后 30 分钟告警。
- 三机使用 chrony 或现有 NTP 服务。每分钟记录同步状态，偏差绝对值超过 1 秒或未同步连续两轮报警，超过 5 秒升级并标记时间证据待核实。单调时钟控制超时。校时不得自动重开预测。
- 常驻单元在 [Unit] 设置 StartLimitIntervalSec=300、StartLimitBurst=3、OnFailure=football-failure@%n.service，在 [Service] 设置 Restart=on-failure、RestartSec=5s。300 秒窗口最多启动三次，触发 start-limit-hit 即隔离并告警。钩子只记录主机、单元、失败阶段和时间。ops/relay 按同一事件合并，独立 watchdog 在通知进程失效时兜底，钩子自身不递归触发。修复后执行 reset-failed、启动、就绪验证及试用，禁止定时清零重启限制。

### 9.2 最低验收矩阵

| ID | 输入 | 通过条件 |
|---|---|---|
| T01 | B、C 分别单机覆盖五源、Wikidata、映射及搜索 | 分页、限流、空响应、条件请求和错误类型符合原适配器契约，A 没有直接访问数据源 |
| T02 | 对 B、C、双链路分别注入 1/5/10/30/180/300 秒延迟，分连接、首包、正文停顿及回程 | 逐项满足需求 11.2、14；每个截止前 1ms、等于、后 1ms 均断言；到点拒绝迟到结果 |
| T03 | 停进程、仅 Caddy 正常、队列卡死、单源及双源假死、交替失败 | 隔离范围正确，恢复计时重置，C 真接管；慢速模式无并发抢跑 |
| T04 | A 重启、两进程争抢、提交后断连、B 响应迟于 C、跨额度窗口、429 | 一次业务生效，未知消耗暂扣，最多两次节点派发，无绕过冷却 |
| T05 | 原截止前提前开赛，T−1ms、T、T+1ms 三条提交，重复证据、来源冲突、取消后证据修正 | 第一次确认只保留第一条资格；无可信证据不误取消。补证自动执行，审计与页面一致 |
| T06 | 未结算、结算中崩溃重启、已结算 0/3/12 分、已更正、同场合并、随后全量重建 | 取消记录存在，统计与仅保留合格预测的基准完全相同，重放三次不再扣分 |
| T07 | 数据年龄跨 90/180/300 秒、首次无观测、健康心跳配旧缓存、风险期开盘和封盘 | 提示和通知逐级触发，旧缓存不解除，恢复后核对预测并发摘要 |
| T08 | A 停机、PG 只读、邮件失败、Telegram 超时、Bot 无效、跨境全断 | 实际收到可用渠道消息，A 失联由海外独立报告，失败重试有上限，业务不等待投递 |
| T09 | 北京时间 08:59、09:00、多进程重启、无样本日、跨年 | 同一 Bot 每日仅一条逻辑日报，统计前一日，补发带标识，邮件不重复发日报 |
| T10 | 遍历第 6 节全部命令，模拟无权限、重放、并发旧版本、无效参数及回滚 | 日志可追溯，配置不重启生效，拒绝明文凭据、错误目标及越权 |
| T11 | 两个异机开关四种组合、一个目标缺凭据、单目标断网、备份盘满、WAL 缺段 | A 业务、封盘、采集继续；未启用目标不误报；启用失败单独告警；完整副本独立恢复 |
| T12 | 还原测试库后持续写入，分别从国内或海外副本恢复 | 可用目标恢复点不超过 15 分钟，记录每次测量和最近可恢复标记。保护不足显示未达标，不阻断生产服务 |
| T13 | 直播高峰叠加 periodic、日报、备份和 Wikidata，B/C 分别单独承载 | 记录三机峰值 RSS、磁盘、队列、事件循环延迟、任务超时率及最新比分年龄。无 OOM 或重复结算，低优先级限流有效 |
| T14 | 两个 runtime 及球队建议脚本无本地密钥启动，单节点指纹或映射不符 | A 无直连，额度历史连续，隔离范围正确，配置修复后重新验证 |
| T15 | 分页中途换机、游标过期、304 有缓存与无缓存、全部错误码 | 页不重不漏，残缺结果不发布，无缓存不刷新时间，消耗逐次对账 |
| T16 | Worker 休眠 30 分钟或卡死，ops 重启，C 正在接管 | 探测、命令、日报及重试独立运行，旧租约无效，未错误切回 B |
| T17 | 证书剩余 14/7 天、时间偏移、启动限流、非法反向凭据 | 告警准确去重，双层访问限制生效，正向参数不改变反向检查 |
| T18 | 10 分钟演练、备用升级失败、主机升级失败、演练期间人工禁用 | 全程保留可用节点，失败即停止升级，禁用不被覆盖，报告未验证项 |
| T19 | ops 失联 45 秒，多进程并发派发、探测迟到、ops 恢复 | 每进程同节点同版本 15 秒内复用成功或失败结果，业务进程零全局路由及健康写入，恢复后旧结果无效 |
| T20 | 重复首派、续页改派、非直播空观测、直播无观测、阈值动态修改 | 首派只落一条任务，续页独立去重，六种 freshness 与实际配置边界一致 |
| T21 | 演练中和到期后分别重启 ops，叠加人工切换、复核、通知及日报 | 原截止不延长，恢复最多一次，人工指令不被覆盖。记录池上限 3 时等待与心跳，正常负载下不因池排队触发失联 |

### 9.3 切换与撤回

先完成本地基线和隔离恢复验证，应用增量迁移，部署 C、B，再部署 A 的兼容读写版本。按联赛逐批切换，每任务唯一派发入口。先在测试环境完成强制故障，再在生产用受控任务验证每个出口、通知和恢复。未启用某个异机目标不得成为发布或启动条件。交付报告列出配置版本、构建号、逐源能力、实测切换及首次新比分时间、RPO、未通过项。

后台接管演练仅限 B 正常主用且 C 就绪、无其他演练或升级时发起。先验证 C 的配置、认证及通知。通过后由 ops 在同一事务锁定 ops_route，复查资格及 epoch，保存原模式、节点、epoch 和命令操作者，将路由切至 C，epoch 加一并记为 drill_epoch，写入 drill_state 和命令运行状态。until 固定为 started_at 加 10 分钟。演练期间暂停例行回切，正常到期任务交给 C。检查各源实际调用、配额反馈和国内入库，无样本来源标未验证。C 故障立即中止。ops 重启先核对 command_id 和 drill_epoch，仍有效且未到期则仅继续剩余时间，续接租约产生的新 epoch 与 drill_epoch 同事务更新。到期或中止时锁行重读，只有命令及版本仍匹配且原节点健康可用才恢复原模式和节点。若 B 不可用则走正常故障选路并告警。新人工路由指令优先，在同一事务结束旧演练。结束时原子清空 drill_state、递增 epoch 并记录命令结果，迟到结束操作不得覆盖新路由。演练过程和结果写 ops_command，禁止复制同一采集任务。

滚动升级仅一次操作一台。以 B 在用为例，先确认 B 健康，摘除 C 并排空在途请求，升级 C，检查摘要、协议、实际任务与入库。C 未通过立即终止，保持 B 并回滚 C。通过后切流到 C，再摘除和升级 B。B 失败则留在 C，回滚 B。任何阶段当前承载节点异常均停止下一步。B 恢复经完整观察和试用后恢复自动模式。原主为 C 时交换顺序。禁止两台同时无人值守升级。

首发无旧采集版本时暂停外采，保留国内只读比赛展示和按可信时间封盘，禁止直连海外兜底。出现取消记录后只能回退到理解资格字段的版本；若无兼容版本，暂停相关结算和统计发布，保留预测与账本，修复后幂等重放。配置回滚不得撤销有效取消、清空任务或改写额度历史。

## 10. Code Review 问题与修复清单（分支 `feat/dual-collector` · `41d5faf`）

> 审查日期：2026-12-15 · 对照本文第 1～9 节对提交 `41d5faf`（113 个文件）完成全量审查。以下按 **P0 阻断 → P1 主要 → P2 细节 → 验收测试缺口** 列出问题定位与可直接落地的修复方案，开发者可直接按 10.5 节顺序逐批修复。

### 10.1 P0 阻断性问题（启动/运行即崩溃或核心能力未接通，必须优先修复）

#### A. 数据库迁移、运维表与进程保活

1. **PG 部分唯一索引语法错误，迁移在真实 PostgreSQL 必败**
   - **位置**：`src/infrastructure/postgres-schema.ts:239-258`（`buildOpsIndexPlans`）
   - **问题**：`mk()` 将 `columns` 直接包在括号内 `ON <table> (${columns})`，第 255～256 行传入 `"key_ref WHERE active"` 与 `"match_id WHERE closed_at IS NULL"`，生成非法 SQL `ON ... (key_ref WHERE active)`，真实 PG 执行 `scripts/vps-db.mjs --apply` 直接报语法错误。
   - **修复**：为 `mk()` 增加可选参数 `where?: string`，拼装为 `ON ${qualifiedTable(schema, logical)} (${columns})${where ? ` WHERE ${where}` : ""}`；同时在真实 PG 集成测试中执行 `applyPostgresSchema`。

2. **`ops_event` 唯一索引未加 `WHERE resolved_at IS NULL`，同类故障复发必报唯一键冲突**
   - **位置**：`src/infrastructure/postgres-schema.ts:250`
   - **问题**：`ix_ops_event_kind_target_open` 建为 `UNIQUE (kind, target, phase_seq DESC)` 且无 `WHERE` 条件。同类同目标事件恢复后再次发生并升级到相同 `phase_seq` 时会触发唯一约束冲突，也无法防并发重复建活动事件。
   - **修复**：改为部分唯一索引 `(kind, target) WHERE resolved_at IS NULL`。

3. **`OpsStore.claimCommands` 传参错位，命令消费循环每秒在 PG 报错**
   - **位置**：`src/ops/store.ts:520-536`（`OpsStore.claimCommands`）
   - **问题**：SQL 中使用 `LIMIT $2` 但未引用 `$1`，参数传 `[now, limit]`，PostgreSQL 直接抛 `42P18: could not determine data type of parameter $1`，整个 1 秒命令消费循环瘫痪。
   - **修复**：改为 `LIMIT $1` 且参数传 `[limit]`（若需按到期时间过滤则在 `WHERE` 中使用 `$1`），同时为 `running` 状态补充租约超时回收列/条件。

4. **隔离节点永远无法恢复：`ops_health` 未持久化 `consecutive_successes`**
   - **位置**：`src/infrastructure/postgres-schema.ts:216`、`src/ops/store.ts:271-331`、`src/ops/route.ts:158-165`、`src/ops/main.ts:277,356`
   - **问题**：`ops_health` 无 `consecutive_successes` 列，`getHealth()` 始终返回 `undefined`，每次探测进入 `applyProbeOutcome` 都算成 `(undefined ?? 0) + 1 = 1`，永远满足不了 `>= 5` 的恢复条件，节点一旦隔离永久卡死。
   - **修复**：`ops_health` 新增 `consecutive_successes integer NOT NULL DEFAULT 0`，在 `getHealth` / `upsertHealth` 完整读写并在失败时清零。

5. **Telegram 通知与日报 100% 被 Relay 拒收（HTTP 422）：`delivery_id` 格式冲突**
   - **位置**：`src/ops/main.ts:709-714`（`deliverOne`）、`src/ops/notify.ts:39`（`validateNotifyEnvelope`）
   - **问题**：A 端发送 `delivery_id: "${delivery.event_id}:${delivery.phase_seq}"`，但 Relay 端校验强要求 UUID（`/^[0-9a-f-]{36}$/i`），导致所有告警与日报在 C、B 均返回 422。
   - **修复**：在 `ops_delivery` 表增加 `delivery_id uuid NOT NULL UNIQUE DEFAULT ...`（入库时由应用生成 UUID v4），投递与重试统一发送该 UUID。

6. **Worker 心跳定时器只触发一次后永久停止**
   - **位置**：`src/jobs/worker.ts:181-182, 430-451`
   - **问题**：`setTimer` 默认是单次 `setTimeout`，`sendHeartbeat` 执行完未重新调度下一次 15 秒定时器，启动 45 秒后即被 `football-ops` 和 watchdog 判死。
   - **修复**：在 `sendHeartbeat` 的 `finally` 中判断 `if (!stopping) heartbeatTimer = setTimer(sendHeartbeat, 15_000)`。

#### B. 采集客户端、选路接线与额度账本

7. **远程模式下 `5d` 同步直接抛运行时异常（`TypeError`）**
   - **位置**：`src/provider/registry.ts:287, 638-647, 700`
   - **问题**：远程模式注册的是 `RemoteAdapter`，但 `LiveMatch` / `PostFinishVerify` 分支仍强转 `selected.adapter as FiveDollarAdapter` 并调用 `.fetchMergedWindowFixtures(...)`，该方法在 `RemoteAdapter` 上不存在，运行即崩。
   - **修复**：改为 `if (selected.adapter instanceof FiveDollarAdapter)`，远程模式走标准 `fetchFixturesByDateRange`（或在 `RemoteAdapter` 实现对应封装）。

8. **A 端采集主链路未接入动态选路、失联兜底与任务/尝试/分页账本**
   - **位置**：`src/provider/provider-factory.ts:38-42`、`src/provider/remote-client.ts:78, 159-221, 286-312, 368, 389`、`src/runtime/application-runtime.ts:156-158`
   - **问题**：
     - `createProviderFactory` 未向 `RemoteCollectorClient` 注入 `selectNode`，导致所有请求默认写死发往 `"B"`；`fetchWikidataChampionViaCollector` 与 `searchTeamViaCollector` 也硬编码 `input.node ?? "B"`。
     - 未读取 `ops_route` / `ops_health` / `ops_process`，未实现 4.3 节 `football-ops` 失联 45 秒时的 15 秒本地探测缓存兜底。
     - `collector_task`、`collector_attempt`、`collector_page` 三张表在业务代码中完全未读写；`RemoteCollectorClient.collect` 将 HTTP 206 当作错误而非写入 `collector_page` 并续查 `next_cursor`。
   - **修复**：在 `createProviderFactory` 注入 `OpsStore` + `selectRouteNode` + 15 秒进程内失联兜底探测缓存；出站前在同一 PG 事务锁定/创建 `collector_task` + `collector_attempt` + 额度预留；正确处理 HTTP 206 暂存至 `collector_page` 及续查发布。

9. **远程额度预留与释放存在多处严重账本 Bug**
   - **位置**：`src/provider/budget.ts:374, 400-455`、`src/provider/registry.ts:242, 871-881, 925`、`src/provider/remote-client.ts:309-311`
   - **问题**：
     - `releaseRemote(buckets, units)` 按桶循环每桶只减 1 并把 `remaining -= 1`，而不是把每个桶都释放 `units` 次；且 `dayBucket(source, now, leagueId)`（第 441 行）未加入 `buckets` 导致联赛日桶永不释放。
     - `RemoteAdapter.send()` 仅在 `collect()` 正常返回后调 `onRemoteResult`，遇到任何异常（包括未外呼的 400/401/403/422/429/503 或已知 `calls: k` 的 502）均不回调，永久泄漏全部预留额度。
     - `registry.ts:925` 写死 `units = 10`（违反 4.2 节：单场/冠军 `N=1`，其余 `N=min(10, 各窗口可用数)`，窗口剩余 3 次时会直接拒绝而非预留 3 次）。
     - `this.remoteReservations` 仅按 `sourceId` 作 key，同源并发会互相覆盖。
   - **修复**：`releaseRemote` 改为对每个桶释放 `units` 次并纳入联赛日桶；按任务类型与各窗口剩余额度动态计算 `N`；每次调用传递独立预约句柄（不共用 `Map<sourceId>`）；在 `try/catch/finally` 中依据响应/错误信封的 `execution` 与 `calls` 执行释放（未执行放 `N`、已知 `k` 放 `N-k`、未知暂扣 `N`）。

10. **多密钥来源在远程模式下永远只发 `key_refs[0]`**
    - **位置**：`src/provider/remote-client.ts:282-284, 298`、`src/provider/registry.ts:920-930`
    - **问题**：`KeyPool` 选出 `fd#2` 并记录额度/冷却，但 `RemoteAdapter.keyRef()` 无视上下文写死取 `this.source.key_refs?.[0]`，导致 `fd#2` 永远无法使用且账本错配。
    - **修复**：让 `beforeRequest` 返回（或通过单次调用上下文传入）选中的 `key_id`，`RemoteAdapter.send` 直接使用该 `key_ref`。

11. **`loadCollectorConfig` 把秒级环境变量按毫秒校验，配置即启动失败**
    - **位置**：`src/collector/config.ts:66-77`
    - **问题**：读取 `COLLECTOR_UPSTREAM_TIMEOUT_S` / `COLLECTOR_CONNECT_TIMEOUT_S` 后直接传给 `positiveInt(..., min=1000, max=10_000 / 5000)` 且未乘 1000，配 `=8` 直接抛 `invalid integer setting: 8`。
    - **修复**：按秒校验范围（upstream `3..10`、connect `1..5`）后再 `* 1000` 转毫秒。

#### C. 7B 提前开赛取消、结算与管理后台/小程序

12. **7B 已结算预测的积分/命中/有效次数冲正与统计/榜单重建完全未实现**
    - **位置**：`src/ops/store.ts:844-921`（`OpsStore.confirmKickoff`）、`src/ops/main.ts:601-615`
    - **问题**：`confirmKickoff` 写入 `prediction_adjustment` 时硬编码 `hit_delta=0, valid_delta=0, points_delta=0`（第 909 行），完全未冲回已入账预测的得分、有效预测数（含 0 分预测）、胜平负/精确命中；未同事务更新用户聚合；未调用 `stats-rebuild-service`、`ranking-rebuild-service` 及周等级/快照刷新；直接置 `eligibility_state="clear"` 跳过 `"applying"`；也未发送 `early_start_cancelled` 通知。
    - **修复**：实现完整的 7B 取消与冲正服务：置 `applying` 递增 `evidence_version` → 按 `prediction_id` 每批 100 条幂等处理 → 对已入账记录按实应用贡献写入负差量到 `prediction_adjustment` 并同事务扣回用户聚合（0 分亦扣 `valid_delta=-1`）→ 触发受影响用户/赛季的 stats/ranking/level 重建 → 成功后清为 `clear` 并写入 `early_start_cancelled` 事件及三渠道投递。

13. **结算管线未接 `eligibility_state`/`evidence_version` 阻断，且缺少规范比赛锁与证据纠错回滚**
    - **位置**：`src/ops/store.ts:856-919`、`src/application/settlement-orchestration-service.ts`、`src/application/settlement-item-application-service.ts`、`src/application/result-correction-plan.ts`、`src/application/retry-settlement-service.ts`
    - **问题**：结算/更正/重试均未检查 `eligibility_state`（`pending`/`applying`）或校验 `evidence_version`；在途/待处理旧 `settlement_items` 未标记跳过并推进进度；`confirmKickoff` 只锁单条 `match_id` 未按 ID 排序锁 canonical 及关联比赛，未推进 `prediction_closed_at`，且 `if (pred.eligibility === "cancelled_early_start") continue` 阻断了证据纠错后恢复 `valid` 资格。
    - **修复**：在结算全链路接入资格状态阻断与 `evidence_version` CAS；使用统一逻辑比赛锁（排序锁 canonical 关联行）；按 100 条分批；支持证据纠错双向重算资格（不重开提交）并提前关闭未封盘比赛。

14. **自动 `actual_start` 证据采集为死代码，未接入任何适配器与同步流程**
    - **位置**：`src/domain/actual-start.ts`、`src/application/match-poll-apply.ts`、`src/application/provider-status-sync.ts`
    - **问题**：`src/domain/actual-start.ts` 仅被单测引用，无任何生产代码调用；无适配器填充 `ApiFootballFixture.actual_start`；同步流程未做证据核验、冲突标 `pending` 告警或自动触发 7B 取消。
    - **修复**：在已验证支持真实开球字段的适配器（如 BSD）填充 `actual_start`，在 `match-poll-apply.ts` / `provider-status-sync.ts` 调用 `validateActualStartEvidence` 与 `reconcileActualStartEvidence`，确认则自动触发 7B，冲突则置 `pending` 并告警。

15. **小程序端零改动（未落实 5.2(5) 展示与新鲜度推进要求）**
    - **位置**：`miniprogram/`（本次提交未修改任何文件）
    - **问题**：未展示取消文案“已取消，提交时比赛已开赛”，未按 `server_now`、`last_valid_observed_at`、`freshness_since`、`freshness_thresholds_s` 展示与推进六种 `freshness`，也未在 `onShow` 重新校时。
    - **修复**：更新小程序比赛列表、比赛详情、个人预测、分享卡页面，接入取消态展示、新鲜度本地推进与前台恢复校时。

16. **`/v1/admin/ops/*` 冲突与不可用错误全部返回 HTTP 500（而非 409/503）**
    - **位置**：`src/api/v1/validation.ts:48-118`、`src/application/admin-ops.ts:179,202,234`、`src/gateway/assemble.ts:1222`
    - **问题**：`CONFIG_VERSION_CONFLICT`、`COMMAND_CONFLICT`、`DRILL_ALREADY_ACTIVE`、`OPS_UNAVAILABLE` 未注册到 `STATUS_BY_CODE`，`mapErrorToHttp` 全部兜底映射为 500 `INTERNAL_ERROR`。
    - **修复**：在 `STATUS_BY_CODE` 注册前三个为 `409`、`OPS_UNAVAILABLE` 为 `503`，并补充网关层 HTTP 状态码测试。

#### D. Caddy 与备份脚本

17. **A 端与 B/C 端 `Caddyfile` 均为非法 Caddy v2 语法，无法启动**
    - **位置**：`ops/vps/Caddyfile`、`ops/collector/Caddyfile`
    - **问题**：在 `handle { ... }` 块内部声明命名 matcher（`@from_overseas` / `@denied`）且使用 `not @from_overseas`（Caddy v2 禁止在 `handle` 内声明命名 matcher，且 `not` 不能取反另一个 `@matcher`）。此外 `ops/collector/Caddyfile` 将 `/healthz` 暴露给公网。
    - **修复**：将命名 matcher 提至站点块顶层，使用内联 `not remote_ip <IP...>`，并在 `ops/collector/Caddyfile` 对外部 `/healthz` 返回 `404`（仅本机回环开放）。示例：
      ```caddy
      @business_ready_denied {
          path /internal/v1/business-ready
          not remote_ip B_EGRESS_IP C_EGRESS_IP
      }
      respond @business_ready_denied 403
      ```

18. **备份脚本核心机制违反第 8 节或仍为占位桩**
    - **位置**：`ops/backup/football-backup-wal.sh`、`football-backup-upload.sh`、`football-backup-verify.sh`
    - **问题**：
      - `football-backup-wal.sh` 使用 `pg_receivewal --synchronous`（直接违反 8.2.2 禁止同步提交），且缺少每 3 分钟 UTC 恢复标记提交、`pg_switch_wal()`、排除 `.partial` 的不可变段发布及缺段断链检测。
      - `football-backup-upload.sh` 直接打包原始 `base/` 和含 `.partial` 的 `wal/`，无 `flock` 互斥、未拆分基线流与 WAL 流、无清单与远端摘要校验、未写 `backup_status.recoverable_at`，且 `cn`/`overseas` 共用同一 `RESTIC_PASSWORD_FILE`。
      - `football-backup-verify.sh` 仅 `restic restore` 后 `echo` 提示并直接退出 0，完全未执行隔离 PG 恢复、SQL 数据校验与 `verified_at` 上报。
    - **修复**：去掉 `--synchronous`；补齐 3 分钟标记与切段发布脚本、分目标独立密钥与 `flock` 互斥的双流上传+清单校验脚本、真正的独立端口（55432）`pg_ctl` 离线恢复与 SQL 抽检脚本，并将实际结果（`base_id`、`timeline`、`wal_end_lsn`、`recoverable_at`、`verified_at`、`bytes`）写回 `backup_status`。

---

### 10.2 P1 主要缺陷与功能缺口

19. **`tick.ts` 构造了两份独立 `ProviderRegistry` 实例，且工厂路径不符**
    - **位置**：`src/jobs/tick.ts:164,180`、`src/runtime/vps-runtime.ts:76`、`src/runtime/application-runtime.ts:81`、`src/provider/provider-factory.ts`
    - **修复**：`createJobsTickHandle` 将 `vps` 构造的工厂产物透传给 `createApplicationRuntime`（全局单份 registry），并按 4.1(1) 在 `src/runtime/provider-factory.ts` 提供入口。

20. **Collector HTTP 契约、幂等缓存与传输层多处不合规**
    - **位置**：`src/collector/http.ts`、`src/collector/service.ts`、`src/collector/transport.ts`、`src/shared/collector-contract.ts`、`src/provider/sportapi-adapter.ts`
    - **问题**：
      - 鉴权缺头与错 token 均返回 401（应为 401 `AUTH_REQUIRED` vs 403 `ACCESS_DENIED`，`statusForError("ACCESS_DENIED")` 也错返 401）；`http.ts` 错误响应缺少信封必填字段；超 8 MiB 改写为 502 `PAYLOAD_LIMIT` 时未清 `next_cursor: null`。
      - 幂等缓存只缓存 `ok=true`，失败 `attempt_id` 不去重；同 `attempt_id` 并发不合并；`execute()` 无 `try/finally` 导致异常永久泄漏 `inflight` 槽位。
      - `protocol !== 1` 被提前判 400，`409 PROTOCOL_CONFLICT` 为死代码；`validateCollectorRequest` 中 `job === "match"` 分支不可达，迫使 `/internal/v1/match` 传伪造 `mode: "season"`。
      - Wikidata 分支绕过 `gate.beforeCall()`，无视 `max_calls=0` 且超时错误上报 `execution: "none", calls: 0`。
      - `CountingProviderHttpClient` 未按 `gate.remainingMs()` 传 `AbortSignal`，多页请求可超过 `budget_ms`；`SportApiAdapter` 缓存未受 16 MiB 限制且多日范围中单日 304 无缓存会被静默丢弃。
    - **修复**：严格区分 401/403 并补齐错误信封字段；缓存所有已终结响应并在内存 `Map<attempt_id, Promise>` 合并并发、用 `try/finally` 释放 `inflight`；先检 `protocol` 返回 409；修复 `/internal/v1/match` 校验；Wikidata 接入 `gate.beforeCall()`；透传剩余时间 `AbortSignal`；SP 遇到 `304 && !cached` 直接抛 `CACHE_MISS` 并纳入总缓存上限。

21. **跨节点改派与超时预算控制不合规（`RemoteCollectorClient.collect`）**
    - **位置**：`src/provider/remote-client.ts:120, 159-221`
    - **问题**：任何传输层异常（含已发出请求后的客户端 `AbortError` 超时）均对所有 job 无条件改派另一节点，未检查是否 `live`/`verify`、未校验剩余完整窗口、未新预留预算；第 186 行提前抛 `429 COLLECTOR_BUSY` 使第 212 行改派成为死代码；单次尝试预算用 25s 而非 12s（两次合计可达 50s）。
    - **修复**：区分建连前失败与发包后超时；严格按父期限 + 12s/25s（Wikidata 40s/45s）+ `canReassignUnknown` 规则决定改派；允许 `execution === "none"` 的 `COLLECTOR_BUSY`/`COLLECTOR_NOT_READY` 正常改派。

22. **4.3 节核心状态机缺失：慢速模式、90 秒业务假死、恢复试用与 24 小时 C 验证**
    - **位置**：`src/ops/main.ts`、`src/ops/route.ts`、`src/ops/store.ts`
    - **问题**：双节点超时后的 12 秒/30 秒慢探测与并发 1 试用未实现；90 秒内单源 2 次业务超时隔离 60 秒、双源隔离整机未实现；隔离恢复未领 `trial_id` 做真实任务试用，无双节点不可用时的紧急试用；无每源 24 小时 C 到期任务验证。另 `isUsable()` 允许 `unknown` 派发、`disabled` 到期 `blocked_until` 未自动恢复候选、启动未对账未完结尝试、探测间隔写死 15s 未跟 `ops_config.probe_interval_s`。
    - **修复**：在 `route.ts` 与 `main.ts` 补全上述状态流转并持久化到 `ops_health`；`isUsable` 拒绝 `unknown`；`disabled` 过期转 `unknown` 探测；启动先对账过期未确认尝试；按生效配置动态调整探测周期。

23. **SMTP 客户端存在 STARTTLS 异常处理缺陷、明文降级与裸 LF 问题**
    - **位置**：`src/ops/email.ts:68-134`
    - **问题**：`continueAfterTls` 写在 STARTTLS 的 `try/catch` 内部，TLS 后任何报错会被吞并回退到已失效原始 socket 或静默明文降级；连接后无全局 8 秒超时控制；正文未把 `\n` 规范为 `\r\n`。
    - **修复**：拆分 STARTTLS 升级与后续命令（有凭据时禁止降级明文），增加整次发信 8 秒硬超时，正文统一转换 `\r\n` 后再做 dot-stuffing。

24. **通知投递缺少 8 秒超时、`execution=none` 校验、重试上限与恢复摘要替换**
    - **位置**：`src/ops/main.ts:667-769`、`src/ops/store.ts:460-490`、`src/ops/relay.ts:85-97, 265-279, 303-308`
    - **问题**：A→Relay 和 Relay→Telegram 均无 8 秒 `AbortController` 超时；改派 B 未校验响应体 `execution === "none"`（Relay 的 401/422 也漏填该字段且错 token 返 401 而非 403）；满 4 次失败后仍写 `status='failed'` 导致每 24 小时无限重试；重试前未检查事件已恢复以替换为恢复摘要；Bot 失败无防递归邮件告警；`openEvent` 与 `createDeliveries` 未同事务。
    - **修复**：两端补 8 秒超时；统一 `execution: "none"` 判定与 401/403 区分；第 4 次失败置终态 `exhausted` 不再领取；重试前按 `event_id` 查恢复态替换摘要；事件与投递放入同一 `withTransaction()`；Bot 失败单次发邮件不写新 Telegram 投递。

25. **日报非事务写入且硬编码 `samples: 0 / 无样本`**
    - **位置**：`src/ops/main.ts:771-802`、`src/ops/store.ts:562-571`
    - **问题**：未统计前一日（北京时间 `[00:00, 24:00)`）`collector_task` 完成样本与成功率；09:00 后每分钟都查全量状态再撞唯一键；`openEvent` + `insertDaily` + `createDeliveries` 未放入同一事务。
    - **修复**：先查 `ops_daily` 短路；从 `collector_task` 聚合真实前日统计；三者放入同一 PG 事务。

26. **TLS 证书过期检查（14 天/7 天）与 NTP/chrony 时钟偏移监控均未实现**
    - **位置**：`src/ops/main.ts`、`src/ops/relay.ts`、`src/ops/notify.ts`
    - **问题**：完全无对端 TLS 证书有效期探测与 `tls_expiry` 告警；无 `chronyc`/`timedatectl` 采集，`ops_process.clock_offset_ms` 硬编码 `0`。
    - **修复**：正反向探活接入 TLS 证书到期检测（新连接 + 每日独立验证连接）与 `tls_expiry` 模板；三机每分钟采 `chronyc tracking` / `timedatectl` 写入真实偏移并按 >1s（连续 2 轮）/>5s 告警。

27. **新鲜度扫描、阈值联动、`prediction_risk` 生命周期与时间戳单调性缺陷**
    - **位置**：`src/application/match-query.ts:406-412`、`src/ops/main.ts:224-264, 410-443`、`src/domain/freshness.ts:74-83`、`src/application/match-poll-apply.ts:354-366`
    - **问题**：`match-query.ts` 未读取当前 `ops_config` 的 `freshness_t1/t2/t3`；`runAgeScan` 跳过 `last_valid_observed_at === null` 的 `no_observation` 比赛且恢复后不关闭事件；`computeFreshness` 对 `no_observation` 写死 `upgrade_admin_alert: false`；`match-poll-apply.ts` 未保证四时间戳单调递增；`closeRiskWindows` 一旦选出节点就立刻关闭所有风险窗口，未等待赛后有效观测与预测核对。
    - **修复**：注入实时 `ops_config` 阈值；`runAgeScan` 对 `no_observation` 按 `freshness_since` 计时并在恢复后关闭事件；`no_observation` 达 `t3` 置 `upgrade_admin_alert: true`；四时间戳取 `max(prev, now)`；锁比赛开风险窗，仅在有效观测并完成预测核对后按场关闭。

28. **密钥指纹一致校验与 `KeyPool` 远程指纹未闭环**
    - **位置**：`src/ops/main.ts:306-342`、`src/provider/key-pool.ts:60-77, 130`、`src/collector/service.ts:226, 260-321`
    - **问题**：`probeNodes` 忽略未知密钥、匹配后不回写 `ops_health` 导致无法恢复、`/internal/v1/status` 无超时控制、无联赛映射摘要与解析版本比对；`KeyPool` 在远程模式返回 `null` 指纹无法支持轮换恢复；`localParseSimulation()` 为空壳常量校验。
    - **修复**：未知与不匹配密钥均禁用，匹配回写健康与指纹，补映射摘要/解析版本比对与超时；`KeyPool` 远程模式使用 `ops_key_binding` 核准指纹；`localParseSimulation` 实际执行适配器无网干跑解析。

29. **Admin Ops、`/internal/v1/business-ready`、Relay 与 Watchdog 若干健壮性问题**
    - **位置**：`src/ops/store.ts:644-670, 735-741`、`src/application/admin-ops.ts:182-204, 247`、`src/gateway/http.ts:408-440`、`src/runtime/vps-runtime.ts:142-173`、`src/ops/relay.ts:193-197, 284-286`、`src/ops/main.ts:506-533`、`scripts/ops-watchdog.mjs`、`admin/app.js`
    - **修复要点**：
      - `insertCommand` 改 `ON CONFLICT (command_id) DO NOTHING` 防并发 500；`test_delivery` 限流改 PG 或共享 `RateLimiter`；`set_node` 停用前确认另一节点 `scope='node'` 为 `healthy`；`listHistory("delivery")` 接入 `cursor`；被拒命令（409/422）亦写审计；`notFoundError("OPS_COMMAND")`；`probe(node="all")` 改为只读不伪造恢复轮次。
      - `/internal/v1/business-ready` 严格正则匹配 `/^Bearer\s+(\S+)$/i` 并用 `crypto.timingSafeEqual`；`businessReady()` 纳入 `worker`/`ops` 心跳新鲜度。
      - `RelayMonitor` 恢复分支落盘 `saveRelayState`、增加防重入锁、校验 `/internal/v1/business-ready` JSON 体。
      - `scripts/ops-watchdog.mjs` 去掉 `heartbeat_at >= now() - 5 minutes` 过滤（防止死超 5 分钟反而漏报），并在 `ops` 失联时直发兜底邮件。
      - 管理后台补齐 `admin/state.js`、`admin/styles.css`、`admin/admin-frontend.test.mjs`，修复 `admin/app.js` 常量 UUID 兜底，补齐影响范围二次确认、60 秒轮询超时提示与历史分页接线。

30. **备份资源护栏、日志轮转与凭据隔离补齐**
    - **位置**：`ops/backup/football-backup-base.sh`、`ops/backup/football-backup-status.mjs`、`ops/backup/*.service`、`ops/collector/`
    - **修复要点**：用 `Slice=football-backup.slice`（`MemoryMax=256M`）统一约束 A 备份总上限并对齐 `/home/neilxu/football/current` 路径；补齐磁盘 80%/90%/95% 护栏、`MemAvailable < 384 MiB` 延后、独立 05:30 依赖检查清理脚本与 7 天远端清理；`ops/collector/` 补日志轮转配置并从 `collector.env.example` 与 `CollectorConfig` 移除 Telegram/SMTP 凭据；A/B/C 通知与采集 Bearer token 分离（独立 `RELAY_B_TOKEN` / `RELAY_C_TOKEN`，不回退 `COLLECTOR_*_TOKEN`）。

---

### 10.3 P2 细节与一致性问题

31. `src/ops/route.ts:220-225`：`canReassignUnknown` 把毫秒参数 `attemptTimeoutMs` 又乘以 `1000`，导致恒返回 `false`，改为直接比较 `remainingMs < attemptTimeoutMs`。
32. `src/collector/transport.ts:81-92`：`RateLimitTracker.normalizeReset` 把小整数相对秒（如 `Retry-After: 60`）错当 Unix 时间戳转成 1970 年，需区分 `< 1_000_000_000` 为相对秒加 `now`。
33. `src/application/share-card.ts`：未同步 7B 取消态（需透出 `eligibility`/`cancelled_at` 并在取消时隐藏得分/命中角标）。
34. `src/infrastructure/postgres-schema.ts:215,251`：`ix_ops_delivery_due` 改为部分索引 `WHERE status IN ('pending','leased','failed')`；为 `ops_route.drill_state` 补非空 JSONB 必填键 CHECK 约束。
35. `src/ops/store.ts:314`：`ops_health.seq` 比较改为严格 `>` 并由 DB 单调递增，避免墙钟回拨。
36. `src/ops/main.ts:129-130, 795`：启动先获取路由租约再启命令消费循环，防止首秒误报 `ROUTE_LEASE_LOST`；日报 `delayed` 判定放宽 09:00～09:04 窗口并在启动时立即检查一次。
37. `ops/collector/football-collector.service` 移除无意义的 `FOOTBALL_PG_APPLICATION_NAME`；`football-failure@.service` 记录 `$SERVICE_RESULT`/`$EXIT_CODE`；`football-watchdog.service` 补安全沙箱与 `MemoryMax`；补齐 `DUAL_COLLECTOR_ALARM_TEMPLATES__v1.0.md` 缺失模板与 `DUAL_COLLECTOR_DEPLOY_RUNBOOK__v1.0.md` 实操命令。

---

### 10.4 验收测试覆盖缺口（对照 9.2 节 T01～T21）

当前 `41d5faf` 对 T01～T21 的自动化覆盖为 **0 项完整通过、10 项仅浅层单测、11 项完全缺失**（`src/ops/main.ts`、`src/ops/store.ts`、`src/ops/email.ts`、`src/collector/http.ts`、`src/collector/transport.ts`、`src/provider/budget.ts`、`src/provider/provider-factory.ts`、`scripts/ops-watchdog.mjs` 与 `admin/admin-frontend.test.mjs` 均无新增测试）。

- **必须补齐真实 PG 集成测试**：迁移幂等与部分索引（P0 #1/#2）、`claimCommands`/`ops_health`/`ops_delivery` 租约与并发（T04、T10、T16、T21）、7B 未结算/在途/已结算 0-3-12 分冲正+3 次重放+全量重建（T05、T06）。
- **必须补齐端到端/模拟时钟与故障注入测试**：五源+Wikidata 契约与无直连拦截（T01、T14）、1/5/10/30/180/300s 延迟 ±1ms 边界（T02）、慢速模式与业务假死隔离（T03）、分页换机/304/错误码全集（T15）、ops 失联 45s 本地 15s 缓存兜底（T19、T20）、通知重试与海外独立报失联（T08）、09:00 日报去重与跨年/补发（T09）、证书 14/7 天+时钟偏移+启动限流+反向凭据（T17）、10 分钟演练与升级中止（T18）。
- **必须补齐备份与压测演练脚本验证**：四开关组合与缺段/盘满（T11）、独立实例恢复与 RPO ≤ 15 分钟实测（T12）、高峰 RSS/OOM/事件循环延迟压测（T13）。

---

### 10.5 建议修复顺序（供直接排期执行）

1. **第一批（止血与基础打通，修 P0 #1～#6、#11、#16、#17）**：修 PG 部分索引与 `claimCommands`、`ops_health.consecutive_successes`、通知 UUID `delivery_id`、Worker 周期心跳、`loadCollectorConfig` 秒转毫秒、网关 409/503 错误码映射、Caddy v2 语法，跑通真实 PG 迁移与基础单测。
2. **第二批（采集主链路与额度闭环，修 P0 #7～#10、P1 #19～#22、#28、P2 #31～#32）**：修 `5d` 远程崩溃、单份 registry、接入动态选路+ops 失联兜底+任务/尝试/分页账本、修 `ProviderBudget` 预留/释放与 `key_ref` 透传、补齐 Collector 契约/并发合并/超时与慢速/假死/试用状态机。
3. **第三批（7B 冲正与前端/运维完备，修 P0 #12～#15、P1 #23～#27、#29、P2 #33～#36）**：补齐 7B 已结算冲正+重建+结算阻断+自动证据接入、更新小程序与分享卡、修 SMTP/通知投递/日报真实统计/TLS 证书/NTP 监控/新鲜度扫描/Admin 前端与测试。
4. **第四批（备份真实现与 T01～T21 验收，修 P0 #18、P1 #30、P2 #37、10.4）**：按第 8 节重写异步 WAL+3 分钟标记+双流上传+离线 PG 恢复校验+05:30 清理脚本与统一 256M slice，补齐 T01～T21 自动化测试并在真实 PG 环境全量验收。

## 11. 复审问题与修复清单（提交 `670f2e6` 对照第 10 节）

> 复审日期：2026-12-15 · 针对 `feat/dual-collector` 分支提交 `670f2e6`（基于 `41d5faf`）逐项核对第 10 节 37 项修复，并排查新引入缺陷。

### 11.1 已确认修复通过（无需返工）

以下条目在 `670f2e6` 中已准确修复：
- **P0**：#1（PG 部分索引 `where` 语法）、#2（`ops_event` 部分唯一索引）、#4（`ops_health.consecutive_successes`）、#5（`ops_delivery.delivery_id` UUID）、#7（`registry.ts` `instanceof FiveDollarAdapter`）、#10（`key_ref` 透传）、#11（`collector/config.ts` 秒转毫秒）、#16（`STATUS_BY_CODE` 409/503）。
- **P1**：#19（单份 `providerFactory` 与 `src/runtime/provider-factory.ts`）、#23（`email.ts` STARTTLS/超时/CRLF）、#25（日报事务与真实前日统计）、#30 中凭据隔离部分（`collector.env.example` 移除 Telegram/SMTP、A/B/C 分离 `RELAY_*_TOKEN`）。
- **P2**：#31（`canReassignUnknown` 毫秒比较）、#32（`normalizeReset` 相对秒）、#33（`share-card.ts` 取消态）、#34（`ix_ops_delivery_due` 部分索引与 `drill_state` CHECK）、#36（启动先拿租约与日报窗口）。

---

### 11.2 P0 阻断性问题（新引入或未修完，必须优先修复）

1. **[新引入 · #17] `Caddyfile` 仍有非法语法，且 `handle` 早于 `respond` 执行导致 IP 白名单被完全绕过**
   - **位置**：`ops/vps/Caddyfile:17-40`、`ops/collector/Caddyfile:14-41`
   - **问题**：
     - Caddy v2 默认指令顺序中 `handle` 优先于 `respond`。`ops/vps/Caddyfile` 的 `handle @business_ready` 会抢在 `respond @business_ready_denied 403` 之前放行，直接绕过 `B_EGRESS_IP C_EGRESS_IP` 白名单；`ops/collector/Caddyfile` 的 `handle @healthz`/`@notify`/`@internal` 同理绕过 `A_EGRESS_IP` 白名单并继续公网暴露 `/healthz`。
     - `ops/vps/Caddyfile:36` 仍在 `handle @admin` 块内声明 `@admin_tests path *.test.mjs`，违反 Caddy v2 语法，`caddy validate` 失败。
   - **修复**：所有拒绝规则必须同样包在互斥的 `handle` 块内且置于放行 `handle` 之前（如 `handle @business_ready_denied { respond 403 }`、`handle @denied { respond 403 }`、`handle @healthz_denied { respond 404 }`），并将 `@admin_tests path /admin/*.test.mjs` 移至站点块顶层。修复后执行 `caddy validate` 实测通过。

2. **[新引入 · #29/#37] `football-watchdog.service` 启动必败且每 15 秒重复发告警邮件**
   - **位置**：`ops/vps/football-watchdog.service:9-16`、`scripts/ops-watchdog.mjs:24`
   - **问题**：
     - `ProtectHome=true` 禁止访问 `/home`，但 `WorkingDirectory`、`EnvironmentFile`、`ExecStart` 均在 `/home/neilxu/football/` 下，每 15 秒触发直接启动失败。
     - `PrivateTmp=true` 使每次 oneshot 获得全新空 `/tmp`，清空 `WATCHDOG_STATE_FILE=/tmp/football-watchdog-alert.json`，导致 1 小时去重失效，ops 失联时每 15 秒狂发邮件。
   - **修复**：改为 `ProtectHome=read-only`（或移除，与 `football-ops.service` 一致），增加 `StateDirectory=football-watchdog`，设置 `Environment=WATCHDOG_STATE_FILE=/var/lib/football-watchdog/alert.json`。

3. **[新引入 · #14] 自动 `actual_start` 会把所有带真实开球时间的 BSD 比赛永久卡死无法结算**
   - **位置**：`src/domain/actual-start.ts:118-141`（`resolveActualStartFields`）、`src/application/match-poll-apply.ts:281-288`、`src/application/provider-status-sync.ts`
   - **问题**：
     - 首次确认 `actual_start` 时，`resolveActualStartFields` 返回 `{ actual_kickoff_at, evidence_version: +1, eligibility_state: "applying" }`，但 `applyMatchPollSchedule` 直接落库后**既未写 `kickoff_evidence`，也未触发 7B 取消/冲正，也未把 `eligibility_state` 清回 `"clear"`**。由于结算入口阻断 `"applying"`，所有带 `first_half_started_at` 的 BSD 比赛将被永久锁死无法结算。
     - `resolveActualStartFields:118-122` 把 `evidence.source`/`evidence.event_id` 原样当 `expected` 传给 `validateActualStartEvidence`，映射校验形同虚设。
     - `pending` 冲突仅改字段未发 `ops_event` 告警；`provider-status-sync.ts` 仍未接入。
   - **修复**：传入比赛映射的期望来源与外部 `event_id`；`confirmed` 时仅在存在提前开赛/潜在受影响预测时调用完整 7B 流程（原子完成 `kickoff_evidence` → 取消/冲正 → 重建 → `clear`），无受影响预测时直接落 `actual_kickoff_at` + `eligibility_state: "clear"`，绝不留下无人认领的 `"applying"`；`pending` 时写 `ops_event` 并投递告警；同步接入 `provider-status-sync.ts`。

4. **[未修完 · #13] 已创建的待处理旧 `settlement_items` 遇取消预测仍抛 `INVALID_LEDGER` 卡死结算**
   - **位置**：`src/application/settlement-item-application-service.ts:529-532`、`src/domain/enums.ts:172-178`
   - **问题**：遇到 `prediction.eligibility === "cancelled_early_start"` 直接 `throw invalidLedger(...)`，导致 7B 取消前已生成的 `pending` 结算明细无法跳过，整场结算卡死（违反 5.2(3)）。
   - **修复**：新增 `skipped` 明细状态（或在明细应用阶段对已取消预测记零差量跳过并计入进度），不得抛错阻断整场结算。

5. **[新引入 · #21] `RemoteAdapter` 把 `12_000` 当作总预算传入，导致跨节点改派成为死代码**
   - **位置**：`src/provider/remote-client.ts:166-167, 460, 468, 498, 510, 516, 526`
   - **问题**：`RemoteAdapter` 四个方法均传 `12_000` 作为 `budget_ms` 和 `timeoutMs`，导致 `collect()` 内 `totalBudget = Math.min(12_000, 25_000) = 12_000`，与 `attemptWindow = 12_000` 相等；尝试 1 只要耗时 ≥1ms，剩余时间即 `< 12_000`，跨节点改派永远无法触发。
   - **修复**：`RemoteAdapter.send()` 传入任务总预算（普通 `25_000` 或父级剩余 deadline，Wikidata `45_000`），由 `collect()` 内部将单次尝试限制为 `attemptWindow`（`12_000` / `40_000`）。

6. **[新引入 · #8] `RemoteCollectorClient.collect()` 改派与分页续查破坏任务/尝试账本且跨机复用游标**
   - **位置**：`src/provider/remote-client.ts:183-195, 216-329`、`src/provider/collector-ledger.ts:121-151`
   - **问题**：
     - `ledger.recordStart()` 写死 `config_version: 0, reserved: 0`，且改派节点 C 或 206 续页产生新 `attempt_id`/`request_id` 时从未再次调用 `recordStart()`，`finishLedger()` 仍按尝试 1 的 `attempt_id` 更新，覆盖了节点 B 的失败记录。
     - `collect()` 在同一次调用内最多循环 50 段 206 续页而不另行预留预算（一次预留最多打 50×max_calls 次上游）；续页改派到另一节点时未检查 `cursor_scope` 直接带原游标请求；`CollectorLedger` 没有读取 `collector_page` 的方法，超时暂存页永远无法续查。
   - **修复**：传入真实 `config_version` 与 `reserved`；每次改派写新的 `ordinal=2` 尝试记录，每段续页写新 `collector_task`/`collector_attempt`；206 暂存后返回续查态由下轮新预算续查（或每段重新预留）；跨节点前校验 `cursor_scope`，不兼容或过期则清空暂存并从第 1 页重取；补齐 `CollectorLedger` 读取/校验/发布暂存页方法。

7. **[未修完 · #18/#30] 备份脚本仍无法实际运行且 slice 文件名错误**
   - **位置**：`ops/backup/football-backup-slice`、`football-backup-wal.sh`、`football-backup-upload.sh`、`football-backup-verify.sh`
   - **问题**：
     - `ops/backup/football-backup-slice` 缺少 `.slice` 后缀（应为 `football-backup.slice`），5 个备份 unit 引用的 `Slice=football-backup.slice` 不受 256M 约束。
     - `football-backup-wal.sh`：连续性校验 `ls -1` 混入 `.history`/`.backup` 文件导致十六进制运算在 `set -e` 下直接退出，且未处理 WAL 段 `0xFF -> 0x00` 进位（每 4 GiB 必误报断链）；未向 PG 写入真实恢复标记行（仅 `SELECT pg_current_wal_lsn()` 写本地文件）；95% 磁盘检查只在启动执行一次不在循环内检查；断链未写 `backup_status.last_error`。
     - `football-backup-upload.sh`：每分钟全量 `rm -rf` + `cp -a` + `sha256sum` + `restic backup` 整个基线并和 WAL 共用同一锁（严重违反 8.2(3) 基线不阻塞 WAL）；`TIMELINE=1` 写死；远端校验只查历史 snapshot tag 不验本次摘要；`bytes=0` 写死；每分钟执行 `restic forget --prune` 易锁库与 OOM；`/var/lock` 对 `User=neilxu` 可能无写权。
     - `football-backup-verify.sh`：只恢复 `--tag "${TARGET}-base"`，**完全未恢复 WAL 和清单**，`WAL_RESTORE` 为空、`restore_command` 失效、缺少 `recovery_target_time`；SQL 校验用 `2>/dev/null || echo 0` 掩盖查询失败；未验最后恢复标记、结算/积分抽样、RPO 且未清理临时恢复目录。
   - **修复**：重命名为 `ops/backup/football-backup.slice`；WAL 严格按 `^[0-9A-F]{24}$` 解析时间线/进位、在 PG 写真实恢复标记行、循环内检 95% 盘满并落库报错；上传拆分为基线流（仅 `BASE_ID` 变化触发）与 WAL 流（独立锁放在 `${FOOTBALL_BACKUP_ROOT}/.locks/`）、读取真实 `pg_controldata` 时间线与字节数、验证当次 snapshot/摘要、将 `restic forget --prune` 移至 05:30 清理任务；离线验证恢复清单+基线+WAL 并按标记配置 `restore_command` + `recovery_target_time`，移除 `|| echo 0`，校验全部指标并在 `trap` 清理目录。

---

### 11.3 P1 主要缺陷与半修复项

8. **[新引入 · #3] 10 分钟 `drill` 命令在第 60 秒被租约回收并误判失败**
   - **位置**：`src/ops/store.ts:528-545`（`claimCommands`）、`src/ops/main.ts:723-755`（`case "drill"`）
   - **问题**：`claimCommands` 给 `running` 命令设 60 秒租约，但 `drill` 需保持 `running` 10 分钟；第 60 秒被重新领取后命中 `route.drill_state !== null` 被直接标为 `failed (DRILL_ALREADY_ACTIVE)`。
   - **修复**：启动 `drill` 时将 `ops_command.lease_until` 延至 `drill.until + 60s`，且 `case "drill"` 遇到 `route.drill_state?.command_id === command.command_id` 时幂等跳过。

9. **[新引入 · #9] `ProviderBudget.remoteReservationPlan` 写反 OpenFoot 总量/池上限，且 `RemoteAdapter` 忽略预留额度并错算 `totalCalls`**
   - **位置**：`src/provider/budget.ts:493-504`、`src/provider/remote-client.ts:268-269, 335-362, 461`、`src/provider/registry.ts:862-870`
   - **问题**：
     - `remoteReservationPlan` 将 `of` 总日用量与池上限比较、池用量与总上限比较（与 `acquireRemote` 相反），且月度校验遗漏池桶。
     - `RemoteAdapter.send()` 写死 `maxCalls: job === "teams" ? 3 : 10`，无视实际预留的 `units`（如 `1` 或窗口余量），允许采集端超额调用。
     - `collect()` 在检查 `execution === "none"` 前就把 `calls ?? max_calls` 累加到 `totalCalls`，导致 429 未执行被虚增 10 次；错误分支又丢弃前序 206 段已耗次数。
   - **修复**：`remoteReservationPlan` 与 `acquireRemote` 保持一致；`beforeRequest` 返回 `{ keyId, reserved }` 并传 `maxCalls: reserved`；`execution === "none"` 计 0、未知保持 `null`，错误返回汇总全部已完成段调用数。

10. **[新引入 · #21] `collect()` 改派复用过期 `remainingMs`，且 `unknown` 改派未校验/预留新增预算**
    - **位置**：`src/provider/remote-client.ts:225-248, 324-329`
    - **问题**：`remainingMs` 在 `await this.post(...)` 之前计算、之后复用，12 秒超时后仍按超时前余量放行改派；`notSent` 未校验 `remainingMs >= attemptWindow`；`unknown` 改派未校验与追加预留额度。
    - **修复**：在 `catch` 与响应检查处重新计算 `deadlineMs - this.now().getTime()`；所有改派校验 `remainingMs >= attemptWindow`；`unknown` 改派前先追加预留新预算。

11. **[新引入 · #8] `CollectorLedger.recordStart()` 非事务、并发覆盖且可把 `applied` 改回 `dispatched`**
    - **位置**：`src/provider/collector-ledger.ts:53-119`
    - **问题**：4 条独立 SQL 无事务与 `FOR UPDATE` 锁且与 `ProviderBudget.acquireRemote` 分离；并发可写同 `ordinal` 并通过 `DO UPDATE` 互相覆盖，第 3 次派发被 clamp 成 `2` 覆盖原尝试；第 108 行无条件 `SET state = 'dispatched'` 可回退 `applied`。
    - **修复**：与额度预留合并入同一 PG 事务，行锁任务后校验 `ordinal < 2`（超限拒绝而非覆盖），`UPDATE` 加 `AND state <> 'applied'`。

12. **[新引入 · #8] `LocalRouteSelector` 恢复时不清空缓存且忽略来源级健康状态**
    - **位置**：`src/ops/route-selector.ts:84-86, 92-124`
    - **问题**：`ops` 恢复后未调用 `this.cache.clear()`，迟到在途探测仍写入缓存；`selectNode()` 未接收 `provider` 参数、只查 `scope='node'`，忽略来源级隔离/停用/`config_mismatch`。
    - **修复**：检测到 ops 恢复或 `(epoch, config_version)` 变化时立即清缓存并丢弃旧版本在途结果；`selectNode(provider)` 同时校验 `scope='node'` 与 `scope=provider`。

13. **[未修完 · #22] 4.3 节状态机仍缺少 90 秒业务假死、真实任务恢复试用、24 小时 C 验证，且慢速模式被常规探测打断**
    - **位置**：`src/ops/main.ts:465-559`、`src/ops/route.ts:165-208`、`src/ops/route-selector.ts:92-160`
    - **问题**：90 秒单源 2 次/双源假死隔离与 24 小时 C 验证仍未实现；`isolated -> healthy` 未经过 `trial_id` 真实任务试用且无调用方传 `allow_trial: true`；`maybeRunSlowProbe` 写入的 `slow_mode` 无并发 1 限制，且下一轮 3 秒常规探测超时会立刻把慢速节点打回 `suspect`。
    - **修复**：补全 90 秒业务假死窗口统计、`trial_id` 试用与双节点不可用紧急试用、每源 24 小时 C 轮换验证，并在 `applyProbeOutcome` 与选路器中正确保护 `slow_mode` 节点及并发 1 限制。

14. **[未修完 · #12/#13] `confirmKickoff` 锁序、关联比赛同步、分批事务与重建不完整**
    - **位置**：`src/ops/store.ts:768-779, 975-1124`、`src/ops/main.ts:1083-1091`
    - **问题**：先锁单个 `match_id` 再按 ID 排序锁 canonical 关联行破坏防死锁顺序，且只更新单个 `match_id` 未同步关联比赛；100 条循环放在单个大事务内无法断点续跑，`prediction_adjustment` `ON CONFLICT DO NOTHING` 未检查 `RETURNING` 即扣用户聚合；`rebuildAfterKickoff` 未刷新 `career`/`strength`/`season` 榜单快照；未结算即取消后经证据纠错恢复 `valid` 的预测在已结算比赛中未被补算。
    - **修复**：统一按排序锁全量 canonical 关联行并同步更新（含 `setEligibilityState`）；拆分为独立 100 条子事务并以 `INSERT ... RETURNING 1` 控制聚合扣减；重建补齐各榜快照及恢复预测补算。

15. **[未修完 · #24] `deliverTelegram` 在 C 建连失败时不回退 B**
    - **位置**：`src/ops/main.ts:975-1012`
    - **问题**：`catch (error) { throw error; }` 直接中断 `["C", "B"]` 循环，C 不可达（`ECONNREFUSED`/`ENOTFOUND`/握手失败）时不尝试 B。
    - **修复**：区分建连前网络错误（`continue` 改派 B）与发包后超时/中止（`throw`，不改派）。

16. **[新引入 · #26] 时钟偏移 `timedatectl` 解析错位、告警晚一轮、心跳置 NULL 且 Relay 未接入 TLS/时钟监控**
    - **位置**：`src/ops/clock.ts:26-41`、`src/ops/main.ts:111-155`、`src/ops/relay.ts`
    - **问题**：执行 `timedatectl show`（输出 `NTPSynchronized=yes`）却匹配 `System clock synchronized: yes`，回退恒返回 `null`；`evaluateClockOffset` 在 `clockBadRounds++` 之前调用导致第 3 轮才报 >1s；未做时钟采集的 3/4 心跳把 `ops_process.clock_offset_ms` 覆盖回 `NULL`；`relay.ts` 完全未接入反向 TLS 证书与 B/C 时钟偏移检查。
    - **修复**：兼容 `NTPSynchronized=yes`；先自增再判定并缓存 `lastClockOffsetMs`；在 `RelayMonitor` 接入对 A 的 TLS 证书过期检查与每分钟时钟偏移上报。

17. **[未修完 · #28] `CollectorService.localParseSimulation()` 与 `status()` 映射摘要未修，且 A 端不消费 `key:*` 不匹配状态**
    - **位置**：`src/collector/service.ts:224, 261-285, 308-319`、`src/ops/main.ts:393-447`
    - **问题**：`localParseSimulation()` 仍是硬编码常量判断；`status()` 未返回联赛映射摘要与解析版本；`probeNodes` 未校验映射摘要/解析版本，写入 `scope="key:*"` 的 `config_mismatch` 既无人读取也未告警。
    - **修复**：实现无网适配器干跑解析并在 `status()` 补 `league_mapping_digest` 与 `parser_version`；A 端校验映射摘要/版本并在 `key:*` 不匹配时阻断对应密钥派发与发告警。

18. **[未修完 · #29] `notFoundError("命令不存在")` 错码及管理后台测试/历史分页仍缺**
    - **位置**：`src/application/admin-ops.ts:274`、`admin/app.js:1844-1942`、`admin/admin-frontend.test.mjs`
    - **问题**：`getCommand` 仍抛 `notFoundError("命令不存在")`；`admin/admin-frontend.test.mjs` 仍零改动；`admin/app.js` 仍未接入 `config`/`event`/`delivery` 历史切换与 `cursor` 分页，快速操作缺少影响范围提示。
    - **修复**：改为 `notFoundError("OPS_COMMAND")`；补齐 `admin-frontend.test.mjs` 测试及 `admin/app.js` 历史分页与确认文案。

19. **[未修完 · #30] 备份基线清理/磁盘护栏、`ops/collector/` 日志轮转缺失**
    - **位置**：`ops/backup/football-backup-base.sh:9-29`、`football-backup-cleanup.sh`、`ops/collector/`
    - **问题**：`football-backup-base.sh:29` 仍直接 `rm -rf` 删旧基线且缺少与 verify/cleanup 的共享锁和脱敏配置清单；`football-backup-cleanup.sh` 未真正查询 `backup_status.verified_at` 与依赖清单且永不清理旧 WAL/markers；`ops/collector/` 仍缺 `football.logrotate`。
    - **修复**：删除 `base.sh:29` 的直接清理，改由 05:30 `cleanup.sh` 查询 `verified_at` 与清单后清理旧基线+WAL+远端 7 天快照；补齐共享锁、80%/90%/MemAvailable 落库告警及 `ops/collector/football.logrotate`。

---

### 11.4 P2 细节问题

20. **`src/jobs/worker.ts:451-452`**（#6 新引入）：`sendHeartbeat()` 已在 `.finally()` 自调度，第 452 行多余调用 `heartbeatTimer = setTimer(sendHeartbeat, 15_000)` 造成双定时器链泄漏，删除第 452 行即可。
21. **`src/ops/main.ts:438, 472, 553, 671`**（#35 未修完）：四处 `upsertHealth` 仍传 `Date.now()` 而非 DB 单调 `seq`（`getHealthSeq` 未使用），时钟回拨重启后会被 `>` 静默丢弃。
22. **`src/ops/main.ts:224, 248`**（#22 细节）：`runMaintenance` 固定 15 秒周期，无法准确生效 `<15s` 或 `20s` 的 `probe_interval_s`。
23. **`src/ops/main.ts:895-904`**（#24 细节）：`getEvent()` 为空时写 `status: "failed"` 且不推进 `next_at`，会每秒死循环领取，应置 `exhausted`。
24. **`src/ops/main.ts:157-194`**（#26 细节）：证书换新恢复后（`cert.severity === null`）未调用 `resolveEvent("tls_expiry", ...)`。
25. **`src/ops/store.ts:1149-1168`**（#27 细节）：`closeRiskWindows` 应增加 `AND COALESCE(m.document->>'eligibility_state', 'clear') = 'clear'`，避免 7B 未完成就关闭风险窗。
26. **`src/shared/collector-contract.ts:246-247`**（#20 细节）：`q.type !== "team"` 提前返 400 阻断了 `service.ts:573` 的 422 `UNSUPPORTED_CAPABILITY`，改为只校验非空字符串。
27. **`src/runtime/vps-runtime.ts:95-105`**（#28 细节）：`ops_key_binding` 仅启动时异步拉取一次，应随 15 秒配置同步刷新以支持热轮换。
28. **`miniprogram/`**（#15 细节）：`matches.js` 缺定时推进与 `onShow` 校时、`match-detail.js` 缺 `onHide()` 清理定时器、`miniprogram/utils/freshness.js` 未被引用且 `no_observation` 达 `t3` 丢失“暂未获取比分”前缀。
29. **`ops/backup/football-backup-status.mjs`、`scripts/ops-watchdog.mjs`、`ops/*/football-failure@.service`**（#30/#37 细节）：扩展 `football-backup-status.mjs` 写入全字段供脚本调用；`ops-watchdog.mjs` 将缺失 `role='ops'` 行视作失联并记录 SMTP 错误；`football-failure@.service` 改用 `${MONITOR_SERVICE_RESULT}`/`systemctl show`（`OnFailure=` 单元不注入 `${SERVICE_RESULT}`）。

---

### 11.5 验收测试覆盖现状（对照 9.2 节 T01～T21）

`670f2e6` 仅新增了 `src/acceptance/dual-collector-review-fixes.test.ts`（10 个轻量单测，其中测试 #10 仅做文本 `toContain` 匹配，未能发现上述 Caddy 语法/白名单绕过与备份脚本缺陷）。**真实 PG 集成测试、故障注入/模拟时钟端到端测试、`admin/admin-frontend.test.mjs`、`ops-watchdog.mjs` 仍为空白**：
- **仍缺失（17/21）**：T01、T02、T04、T05、T06、T07、T08、T09、T11、T12、T13、T14、T16、T18、T19、T20、T21。
- **仅浅层单测片段（4/21）**：T03、T10、T15、T17。
- **要求**：修复上述 P0/P1 后，必须补齐真实 PG 集成测试（覆盖迁移、`claimCommands`/`drill` 租约、7B 已结算 0/3/12 分冲正与 3 次重放、任务/尝试/分页并发）、模拟时钟故障注入测试（覆盖 T01～T03、T07～T09、T14～T20）、`caddy validate` 与备份离线恢复实测（T11/T12），以及 `admin/admin-frontend.test.mjs`。

## 12. 三审问题与修复清单（提交 `0f5ddd1` 对照第 11 节）

> 复审日期：2026-12-15 · 针对 `feat/dual-collector` 分支提交 `0f5ddd1`（基于 `670f2e6`）逐项核对第 11 节修复结果与新引入回退。

### 12.1 已确认修复通过（无需返工）

- Caddy 语法与互斥 `handle { route { respond ...; reverse_proxy ... } }` IP 白名单（#1）、`football-watchdog.service` 沙箱与 `StateDirectory` 去重及缺失 `ops` 行检测（#2）、`RemoteAdapter` 25s 总预算（#5）、`drill` 10 分钟长租约与幂等重领（#8）、C 建连失败回退 B（#15）、Worker 双定时器清理（#20）、`nextHealthSeq` 单调递增（#21）、5s 维护周期（#22）、缺失事件置 `exhausted`（#23）、TLS 恢复关闭事件（#24）、`closeRiskWindows` 过滤 `clear`（#25）、`football-backup.slice` 重命名、`ops/collector/football.logrotate` 与 `football-failure@.service` `systemctl show` 均已准确修复。

---

### 12.2 P0 阻断性问题（6 项，必须优先修复）

1. **[新引入回退 · #4] `SettlementItemStatus.Skipped` 被编排层覆盖回 `Applied`，已取消预测照常计分**
   - **位置**：`src/application/settlement-item-application-service.ts:466,500,833`（`createAtomicSettlementItemWorker`）、`src/application/first-settlement-service.ts:408,422-432`、`src/application/correction-settlement-service.ts:359,373-383`、`src/application/retry-settlement-service.ts:260,274-284,439-447`
   - **问题**：`createAtomicSettlementItemWorker` 返回 `{ item_applied: outcome.kind === "applied" }`，当 `outcome.kind === "skipped"` 时返回 `false`，三个编排服务随后进入 `if (workResult?.item_applied !== true)` 分支，直接把明细行改写回 `status: SettlementItemStatus.Applied`（保留原非零 `score_delta`/`valid_prediction_delta`）。同时 `apply()`/`applyInTransaction()` 与三个编排循环未将 `Skipped` 视作终态，`retry-settlement-service.ts:439-447` 进度统计也遗漏 `Skipped`。
   - **修复**：`createAtomicSettlementItemWorker` 返回 `{ item_applied: outcome.kind === "applied" || outcome.kind === "skipped" || outcome.kind === "already_applied" }`；`apply()`、`applyInTransaction()` 及三个编排循环将 `SettlementItemStatus.Skipped` 与 `Applied` 同等视作已终结，并在重试进度中计入 `Skipped`。

2. **[未修完 · #3] 自动 `actual_start` 直接写 `clear` 跳过 7B 取消，且未接入 `applyLiveFixture`**
   - **位置**：`src/domain/actual-start.ts:137`、`src/application/match-poll-apply.ts:281-288`、`src/application/provider-status-sync.ts:479-527,868`
   - **问题**：`resolveActualStartFields` 无条件返回 `eligibility_state: "clear"`，既不写 `kickoff_evidence` 也不触发 7B 取消/冲正，导致提前开赛后的违规预测被正常结算；`match-poll-apply.ts:282` 仍未传 `expected`（映射校验失效）；`provider-status-sync.ts` 只接在 `applyScheduledFixture`，遗漏真正收到 `first_half_started_at` 的 `applyLiveFixture`；冲突 `pending` 仍未发 `ops_event` 告警。
   - **修复**：`match-poll-apply.ts` 传入期望 `{ source, event_id }`；在 `applyLiveFixture` 同样接入 `actual_start` 校验；`confirmed` 时检查是否存在 `submitted_at >= actual_kickoff_at` 的预测，存在则触发完整 7B 流程（`kickoff_evidence` → 取消/冲正 → 重建 → `clear`），无受影响预测才直接写 `clear`；`pending` 冲突写 `ops_event` + 投递告警。

3. **[新引入 · #6] 分页 ≥2 页遇 `COLLECTOR_BUSY` 改派触发 PG 主键冲突（`collector_task_pkey`）**
   - **位置**：`src/provider/remote-client.ts:385-403`、`src/provider/collector-ledger.ts:73-83`
   - **问题**：第 2 页改派重置 `pageNo = 1, cursor = null` 时复用了第 2 页的 `segmentRequest.request_id`，`recordStart()` 的 `INSERT INTO collector_task ... ON CONFLICT (job,provider,query_hash,scheduled_at,batch_id,start_page)` 不覆盖主键 `request_id`，直接抛 `23505 duplicate key on collector_task_pkey`。
   - **修复**：改派重置回 `pageNo = 1` 时生成新 `request_id: newUuid()`，并在 `recordStart()` 返回后同步 `segmentRequest.request_id = ledgerHandle.request_id`。

4. **[未修完 · #7] `football-backup-wal.sh` 的 `next_seg` 仍未处理 `0xFF -> 0x00` 进位（每 4 GiB 必误报断链）**
   - **位置**：`ops/backup/football-backup-wal.sh:23,47-51`
   - **问题**：`BigInt("0x"+process.argv[1]) + 1n` 将 24 位十六进制段名当普通整数加 1，会在 `...000000FF` 算出 `...00000100` 而非 PostgreSQL 的 `...0000000100000000`，且未处理时间线前进。
   - **修复**：拆分 `tl = seg.slice(0,8)`、`log = parseInt(seg.slice(8,16),16)`、`segno = parseInt(seg.slice(16,24),16)`，`segno === 0xFF` 时进位 `log += 1; segno = 0`，时间线递增时不判为断链。

5. **[新引入 · #19] `football-backup-cleanup.sh` 本地旧基线删除为死代码，远端 `restic forget` 永不删基线/清单**
   - **位置**：`ops/backup/football-backup-cleanup.sh:14-36`
   - **问题**：`backup_status` 最多 2 行（`cn`/`overseas`），`VERIFIED` 最多含 2 个 `base_id`，循环仅在目录命中 `VERIFIED` 且 `KEEP > 2` 时才 `rm -rf`，导致 `rm -rf` 永远不可达；`restic forget` 未传 `--group-by host,tags`，因 `base/${BASE_ID}` 与 `manifest-<ts>.json` 路径唯一，每份快照自成一组永不淘汰。
   - **修复**：存在已验证基线时，保留 `VERIFIED` 集合 + `latest_base_id` + 最新 2 个目录，删除其余旧基线目录；`restic forget` 显式加 `--group-by host,tags`。

6. **[未修完 · #7] `football-backup-verify.sh` 启动即失败**
   - **位置**：`ops/backup/football-backup-verify.sh:7,48-50`、`ops/backup/backup.env.example`
   - **问题**：`verify.sh:7` 强要求 `FOOTBALL_RESOURCE_NAMESPACE` 但 `backup.env.example` 未声明；以 `User=neilxu` 执行 `psql -h "${RESTORE}" -d football` 缺 `-U` 且未配置临时 `pg_hba.conf`，亦未等待 `SELECT pg_is_in_recovery()` 变为 `f`，启动即失败。
   - **修复**：`backup.env.example` 补 `FOOTBALL_RESOURCE_NAMESPACE`；在 `${RESTORE_DATA}/pg_hba.conf` 写入仅限私有 socket 的 `local all all trust`，传 `-U "${PGUSER:-football_backup}"`，轮询 `pg_is_in_recovery() = f` 后再执行校验 SQL。

---

### 12.3 P1 主要问题（10 项）

7. **[回归 + 未接线 · #13] 4.3 状态机 60s 暂停变永久封锁、辅助函数未接入且 `slow_mode` 不可用**
   - **位置**：`src/ops/route-selector.ts:118-126,148`、`src/ops/route.ts:87-90,296-326`、`src/ops/main.ts:546-608,664-668`
   - **问题**：`route-selector.ts:125` 无条件拦截 `item.state === "cooldown"`，但 `blocked_until` 到期后无人重置状态，导致 60s 业务超时暂停变永久封锁；`claimRecoveryTrial` 与 `selectCValidationTask` 零运行时调用；`slow_mode` 被 `isUsable()` 恒拒、未传 `job`、无并发 1 限制。
   - **修复**：`state === "cooldown"` 仅在 `blocked_until === null || now < blocked_until` 时阻断；将 `claimRecoveryTrial`（配 `allow_trial: true` 与 `trial_id` 闭环）与 `selectCValidationTask` 接入运行链路；`selectNode` 透传 `job` 并为 `slow_mode` 实装 `live`/`verify` 并发 1 试用。

8. **[回归 · #14] `setEligibilityState` 遗留关联从比赛在 `applying`，分批仍在单事务内**
   - **位置**：`src/ops/store.ts:817-830,1021-1168`
   - **问题**：`confirmKickoff` 已把所有 canonical 关联比赛置为 `applying`，但 `setEligibilityState:825` 仍只更新单个 `match_id`，导致关联从比赛永久卡在 `applying`；100 条分批仍在单个大事务内；未结算取消后纠错恢复 `valid` 的预测在已结算比赛中未被补算。
   - **修复**：`setEligibilityState` 按同一排序 `FOR UPDATE` canonical 查询同步更新全部关联比赛；拆分为头部事务（`applying` + `kickoff_evidence`）+ 独立 100 条子事务；纠错恢复已结算比赛的未入账预测时触发补算后再重建。

9. **[未修完 · #6] 传输层异常改派漏 `finishLedger` 吞错，且 `getPages()` 无调用方**
   - **位置**：`src/provider/remote-client.ts:282-301`、`src/provider/collector-ledger.ts:160-175`
   - **问题**：传输层异常改派前未对尝试 1 调 `finishLedger`，且 `.catch(() => undefined)` 吞掉 `COLLECTOR_ATTEMPT_LIMIT`；`CollectorLedger.getPages()` 仍无调用方，206 暂存页无法断点续查。
   - **修复**：改派前先 `await finishLedger(execution, false, false, null)`；遇到尝试上限立即中止改派不吞错；在 `collect()` 入口接入 `getPages(batchId)` 完成暂存页校验与续查。

10. **[新引入 · #9] 多段 206 后段 `execution="none"` 全额释放预留额度**
    - **位置**：`src/provider/remote-client.ts:407-439`、`src/provider/registry.ts:880-886`
    - **问题**：第 1 段已消耗 `k > 0` 后第 2 段返回 `none`，`collect()` 仍传 `execution="none"`，`onRemoteResult` 优先按 `none` 全额释放 `reserved`，漏扣 `k` 次。
    - **修复**：当 `execution === "none"` 且 `totalCalls === null || totalCalls > 0` 时，上报 `effectiveExecution = totalCalls === null ? "unknown" : "started"`。

11. **[未修完 · #10/#11] `reserveExtraAttempt` 生产未注入；`recordFinish` 缺 `applied` 保护**
    - **位置**：`src/provider/provider-factory.ts:52-59`、`src/runtime/vps-runtime.ts:83-91`、`src/provider/collector-ledger.ts:249-254`
    - **修复**：由 `ProviderRegistry`/`RemoteAdapter` 注入基于 `ProviderBudget.acquireRemote` 的 `reserveExtraAttempt` 并在 `onRemoteResult` 一并结算；`recordFinish()` 的 `UPDATE collector_task` 增加 `AND state <> 'applied'`。

12. **[新引入 · #18] 管理后台历史“上一页”连 pop 两次困在第 2 页，15 秒轮询重置回第 1 页**
    - **位置**：`admin/app.js:1851-1856,1914,1925-1938`、`admin/admin-frontend.test.mjs:2076-2088`
    - **修复**：移除上一页处理器中多余的第二次 `opsHistoryCursors.pop()`；15 秒 `loadOpsStatus()` 仅在 `opsHistoryCursors.length === 0`（第 1 页）时刷新历史；在 `admin-frontend.test.mjs` 补齐翻页与 API 客户端行为测试。

13. **[未修完 · #7] 备份 WAL 标记写在 `pg_switch_wal()` 之后，且 `wal_receive` 永不清理**
    - **位置**：`ops/backup/football-backup-wal.sh:38-41,65-72`、`ops/backup/football-backup-cleanup.sh:29`
    - **修复**：先 `INSERT INTO backup_wal_marker` 并取插入后 LSN → 再 `pg_switch_wal()` → 再 `publish_closed_segments` → 最后写 `${MARKER_DIR}/${NOW_UTC}.json`；`cleanup.sh` 同步清理 `wal_receive`（排除 `.partial`）与 `wal_published` 中早于最旧保留基线 `START WAL LOCATION` 的旧段。

14. **[未修完 · #7] `upload.sh` 的 `wait "${BASE_PID}" || true` 仍阻塞 1 分钟 WAL 定时器并吞错**
    - **位置**：`ops/backup/football-backup-upload.sh:26-47,60,72-74,85`
    - **修复**：拆为独立基线上传与 WAL 上传 unit/timer（互不阻塞且失败写 `last_error`）；时间线改读基线目录 `pg_controldata` 或 `SELECT timeline_id FROM pg_control_checkpoint()`；修复 `wal_sha256` 空目录与 `LC_ALL=C sort`；`backup_status` 改 `INSERT ... ON CONFLICT DO UPDATE` 且合计 base + WAL 字节数。

15. **[未修完 · #19] 备份缺统一链锁、落库告警与 `verify.sh` 摘要/RPO 强校验**
    - **位置**：`ops/backup/football-backup-base.sh:9-20`、`football-backup-cleanup.sh:7`、`football-backup-verify.sh:32-35,61-65`
    - **修复**：校验 `FOOTBALL_DATABASE_SCHEMA`；80%/90%/MemAvailable 告警写入 `backup_status`；`base`/`verify`/`cleanup` 共用 `${FOOTBALL_BACKUP_ROOT}/.locks/backup-chain.lock`（base/verify 共享锁、cleanup 排他锁）；`verify.sh` 校验 `wal_sha256`、对空标记或 `RPO_S > 900` 判失败并回写清单 `base_id`。

16. **[P2 残留项汇总]**
    - `src/shared/collector-contract.ts:247`（#26）：改 `q.type !== "team"` 为非空字符串检查，放行 `service.ts:591` 返回 422 `UNSUPPORTED_CAPABILITY`。
    - `src/ops/main.ts:420-452`（#17）：将 `/internal/v1/status` 拉取与 `league_mapping_digest`/`parser_version` 校验移出 `if (expected.size > 0)`。
    - `src/provider/remote-client.ts:624,645` & `src/provider/provider-factory.ts:18`（#12）：Wikidata/search 调用 `resolveNode("wikidata")`/`resolveNode("bsd")`，更新 `selectNode` 类型签名。
    - `src/ops/relay.ts:212-233`（#16）：为 `RelayMonitor` 的 `clock_offset` 告警增加状态变化/冷却去重，避免每 60 秒刷屏。
    - `miniprogram/pages/matches/matches.js:341-377`（#28）：`loadMatches()` 写完 `items` 后启动 `startFreshnessTimer()`，`onShow()` 立即调 `refreshFreshness()`，两个页面改为 `require("../../utils/freshness.js")`。
    - `ops/backup/football-backup-base.sh:30-36`、`football-backup-wal.sh:20,25`、`football-backup-status.mjs`：修正 `PG_VERSION` 读取并将 `backup-config.txt` 写到 `${TMP_DIR}` 外避免破坏 `pg_verifybackup`；将 `backup_wal_marker` 建表移入 `postgres-schema.ts`；修复 `football-backup-status.mjs` 单目标更新不清空另一目标 `last_error` 并由备份脚本统一调用。

---

### 12.4 验收测试要求（§11.5 延续）

`dual-collector-second-review.test.ts` 中半数用例仍为静态文本 `toContain` 检查，未能测出上述 `Skipped` 覆盖、主键冲突与备份脚本 Bug。本轮修复完成后，**禁止再以 `readFile + toContain` 替代功能验收**，必须补齐并实际运行：
1. **真实 PG 集成测试**：迁移幂等、`claimCommands`/`drill` 长租约、7B 取消 + `Skipped` 明细 + 已结算 0/3/12 分冲正与 3 次重放、`CollectorLedger` 并发与第 2 页改派（T04、T05、T06、T10、T16、T21）。
2. **模拟时钟与故障注入测试**：1/5/10/30/180/300s 延迟边界、慢速模式/90s 假死/恢复试用/24h C 验证、206 续查与多段失败额度对账、ops 失联 15s 缓存失效（T01～T03、T07～T09、T14～T15、T17～T20）。
3. **运维实跑验证**：`caddy validate`、备份 `wal`/`upload`/`cleanup`/`verify` 在测试 PG 实跑（T11/T12）、`admin/admin-frontend.test.mjs` 翻页行为测试。

## 13. 四审问题与修复清单（提交 `34b9469` 对照第 12 节）

> 复审日期：2026-12-15 · 针对 `feat/dual-collector` 分支提交 `34b9469`（基于 `0f5ddd1`）逐项核对第 12 节修复结果与新引入回退。

### 13.1 已确认修复通过（无需返工）

- `SettlementItemStatus.Skipped` 编排层与重试进度修复（#1）、第 2 页 `COLLECTOR_BUSY` 改派生成新 `request_id`（#3）、`wal-segment.mjs` `0xFF -> 0x00` 进位、传输层异常改派 `finishLedger` 与不吞错（#9）、`recordFinish` `applied` 保护（#11）、`setEligibilityState` 同步全部 canonical 关联比赛（#8 部分）、来源 `cooldown` 到期解禁（#7 部分）、`admin/app.js` 翻页栈与 15 秒轮询保页（#12）、`relay.ts` 时钟偏移告警去重、`main.ts` 映射摘要检查移出 `expected.size > 0`、`remote-client.ts`/`provider-factory.ts`/`vps-runtime.ts` `selectNode(provider, job)`、`backup_wal_marker` 建表进 `postgres-schema.ts`、`base.sh` 共享锁/配置外置/`PG_VERSION`、`cleanup.sh` 本地旧基线删除与 `--group-by host,tags`、`verify.sh` `-U` 与 `pg_is_in_recovery()` 等待及 `RPO_S <= 900` 校验均已准确修复。

---

### 13.2 P0 阻断性问题（3 项，必须优先修复）

1. **[未修完 · #2] `match-poll-apply.ts` 仍直接写 `eligibility_state: "clear"` 跳过 7B，且会阻断后续同步触发取消**
   - **位置**：`src/application/match-poll-apply.ts:281-291`、`src/domain/actual-start.ts:135-142`
   - **问题**：`resolveActualStartFields` 无条件返回 `eligibility_state: "clear"`，`match-poll-apply.ts` 直接落库既不检查 `submitted_at >= actual_kickoff_at` 预测也不写 `kickoff_evidence`/触发 7B；先落库 `actual_kickoff_at` 后会导致后续 `provider-status-sync.ts` 命中 `fields: {}` 直接跳过取消；`pending` 冲突无 `ops_event` 告警。
   - **修复**：`resolveActualStartFields` 不再无条件写 `clear`；`match-poll-apply.ts` 与 `provider-status-sync.ts` 走同一 7B 判定（无受影响预测才直接写 `clear`，存在受影响预测则触发完整 7B 流程；`pending` 写 `ops_event` + 投递告警）。

2. **[未修完 + 新引入回退 · #2] `provider-status-sync.ts` 绕过完整 7B，且 `applyLiveFixture` 在早退分支前就改了预测表**
   - **位置**：`src/application/provider-status-sync.ts:255-298, 925-975`
   - **问题**：
     - `applyActualStartToMatch` 直接 `UPDATE predictions` 并写 `clear`，绕过了 `kickoff_evidence`、`prediction_adjustment`、canonical 从比赛同步及已结算预测冲正/重建；`pending` 仅写 anomaly 未写 `ops_event` 告警。
     - `applyLiveFixture` 在 `kickoffGatedProvider`（934 行）和 `!validateMatchTransition`（958 行）提前返回**之前**就调用了 `applyActualStartToMatch`（925 行），早退正常提交事务时预测取消已落库，但比赛的 `actual_kickoff_at`/`evidence_version` 被丢弃未写。
   - **修复**：将 `applyActualStartToMatch` / 7B 触发移至所有早退分支之后（975 行之后）；存在受影响预测时统一调用 `confirmKickoff` + 重建流水线；`pending` 经注入的 ops 回调写 `ops_event` + 投递。

3. **[新引入 · #13] `football-backup-cleanup.sh` 提取 `START_SEG` 取错 `awk` 列，`wal_published` 清理是死代码**
   - **位置**：`ops/backup/football-backup-cleanup.sh:36, 39-44`
   - **问题**：PG `backup_label` 行格式为 `START WAL LOCATION: 0/2000028 (file 000000010000000000000002)`，第 39 行 `awk '{print $4}'` 取到的是 LSN `0/2000028`（24 位段名在 `$6`），导致 `START_SEG` 恒为空、`wal_published` 永不清理；第 36 行 `wal_receive` 未按 `START_SEG` 过滤且 `-name '[0-9A-F]*'` 可能误删 `.history`。
   - **修复**：改 `awk '{print $6}'` 提取 `START_SEG`，按 `^[0-9A-F]{24}$` 且 `< START_SEG` 统一清理 `wal_receive`（排除 `.partial`/`.history`）与 `wal_published`。

---

### 13.3 P1 主要问题（7 项）

4. **[新引入回退 · #11] `reserveExtraAttempt` 重复 push `buckets` 导致双倍释放额度，且误释放尝试 1 的 `unknown` 预留**
   - **位置**：`src/provider/registry.ts:876-913`、`src/provider/remote-client.ts:317-352`
   - **修复**：分开维护尝试 1 与追加尝试的 `{ reserved, buckets }`（禁止把同窗口桶重复 `push` 进同一数组）；尝试 1 为 `unknown` 时保留其预留待对账，仅对尝试 2 的预留按实耗释放。

5. **[新引入回退 · #7] `trial_id` 永不清除且把 `isolated` 节点直接放进 `healthy` 池，无并发 1 保护**
   - **位置**：`src/ops/route.ts:122, 196-223`、`src/ops/route-selector.ts:149-156`、`src/ops/main.ts:551-567`
   - **修复**：`applyProbeOutcome` 在失败或恢复 `healthy` 时清空 `trial_id: null`；单 `trial_id` 限并发 1 且任务完成/失败后消费销毁；`selectRouteNode` 不应将 `isolated` 试用节点排在健康节点之前。

6. **[新引入回退 · #2] `applyActualStartToMatch` 每次直播轮询都强写 `eligibility_state: "clear"`**
   - **位置**：`src/application/provider-status-sync.ts:278, 1097`
   - **修复**：`actual.fields.actual_kickoff_at === undefined`（已记录相同开球时间）时直接返回 `{ fields: {}, pending: false }`，避免每次轮询多余写库并防止覆盖 `pending`/`applying`。

7. **[未修完 · #7] `slow_mode` 缺并发 1 限制与 `job === undefined` 过滤；`evaluateCValidation` 仅打日志未执行**
   - **位置**：`src/ops/route.ts:87-89, 103-108`、`src/ops/main.ts:569-588`
   - **修复**：`route.ts:104` 改为 `input.job !== "live" && input.job !== "verify"` 并在选路/客户端加 `slow_mode` 并发 1 槽位；`evaluateCValidation` 实际钉选 C 执行一次到期任务并在成功后更新 `source:<provider>` `last_success`。

8. **[未修完 · #9/#10] `remote-client.ts` 传输异常/超时仍漏用 `effectiveExecution`；`getPages()` 未校验 `node`/`key_ref`**
   - **位置**：`src/provider/remote-client.ts:218, 283-297, 353-357`、`src/provider/collector-ledger.ts:160-175`
   - **修复**：提取共享 `resolveEffectiveExecution(execution, totalCalls)` 用到全部超时/传输错误分支（`totalCalls === null` 判 `"unknown"` 而非 `"none"`）；`getPages()` 返回 `node`/`key_ref`，当 `cursor_scope === "node_session"` 且节点或 `key_ref` 变化时清暂存并从第 1 页重拉。

9. **[未修完 · #8] `confirmKickoff` 100 条分批仍在单事务内，且纠错恢复的未结算预测未补算**
   - **位置**：`src/ops/store.ts:1033-1190`、`src/ops/main.ts:959-1010`
   - **修复**：拆为头部事务（全量 canonical 置 `applying` + 写 `kickoff_evidence`）+ 独立 100 条子事务；已结算比赛将原未入账取消预测恢复 `valid` 时触发补算后再执行 `rebuildAfterKickoff` 与 `clear`。

10. **[未修完 · #4/#6/#13/#14/#15] 备份脚本剩余 5 处实跑缺陷**
    - `ops/backup/football-backup-wal.sh:42-51, 62-67`：时间线递增时 `next_seg` 仍停留在旧时间线误报断链（`16#${seg:0:8} > 16#${prev:0:8}` 应放行）；`LSN` 改在 `INSERT` 之后通过 `RETURNING pg_current_wal_lsn()` 获取。
    - `ops/backup/football-backup-verify.sh:42, 48, 64`：改为 `listen_addresses = ''` + `chmod 700 "${RESTORE}"` + 仅 `local all all trust`（移除 `127.0.0.1/32 trust`）；空 `WAL_RESTORE` 时返回 `RESTORED_WAL_SHA="empty"`，避免 `grep` 在 `set -e` 下退出 1。
    - `ops/backup/football-backup-upload.sh:27-28, 41, 48, 51-91`：`restic backup | node` 改为容错捕获以便 `record_error` 真正执行；`bytes` 改为 `BASE_BYTES + WAL_BYTES`（不累加膨胀）；`upload_wal` 改读 `${LOCK_DIR}/uploaded-base-${TARGET}` 且不清空 `upload_base` 的 `last_error`；`restic init` 加锁防双流并发竞争。
    - 删除旧的阻塞式 `ops/backup/football-backup-upload@.{service,timer}` 并更新 `ops/backup/README.md` 与 `docs/DUAL_COLLECTOR_DEPLOY_RUNBOOK__v1.0.md` 指向 `upload-base@` / `upload-wal@`；为两个新 service 补回 `Nice=15`、`IOSchedulingClass=best-effort`、`IOSchedulingPriority=7`。

---

### 13.4 P2 细节（4 项）与 §12.4 验收测试要求

11. `src/shared/collector-contract.ts:247`（#16 漏改）：将 `q.type !== "team"` 改为 `typeof q.type !== "string" || q.type.trim().length === 0`，放行 `service.ts:591` 返回 422 `UNSUPPORTED_CAPABILITY`。
12. `miniprogram/pages/matches/matches.js` & `match-detail.js`：改为 `require("../../utils/freshness.js")` 移除重复实现，并在 `miniprogram/utils/freshness.js:24` `not_applicable` 分支补 `freshness_text: ""`。
13. `ops/backup/football-backup-status.mjs`：CLI 单目标模式检查 `Object.keys(data).length > 0 && !(target in data)`，区分 `last_error === undefined`（保留）与 `null`（清空），并由备份脚本统一调用。
14. `admin/admin-frontend.test.mjs`：将第 2092～2103 行的静态 `readFileSync + toContain` 替换为驱动 `ops-history-next-btn`/`ops-history-prev-btn`/`loadOpsStatus()` 的真实翻页行为测试。
15. **§12.4 验收测试（尚未补齐）**：补齐并实际运行真实 PG 集成测试（T04/T05/T06/T10/T16/T21）、模拟时钟故障注入 E2E 测试（T01～T03/T07～T09/T14～T20）以及测试 PG 实跑备份/恢复脚本（T11/T12），移除以 `readFile + toContain` 冒充功能验收的用例。

## 14. 五审收尾清单（worktree `feat/dual-collector` 未提交改动对照第 13 节）

> 复审日期：2026-12-15 · 针对 `/root/.local/share/opencode/worktree/0dd671/feat/dual-collector`（基于 `34b9469` 的工作区改动）逐项核对第 13 节修复结果并实跑 `typecheck` 与相关单测。

### 14.1 已确认修复通过（无需返工）

- 第 13 节的 14 项代码、脚本与单测问题均已基本修到位：7B 抽取 `actual-start-gate.ts` / `actual-start-ops.ts` / `kickoff-supplemental-settlement.ts` 完整理顺事务内判定与事务外冲正/补算/重建、`reserveExtraAttempt` 拆分双桶不重复释放、`trial_id` 清理与 `slow_mode`/`trial_id` 并发 1 槽位、`getPages()` 校验 `node`/`key_ref`、统一 `resolveEffectiveExecution`、`confirmKickoff` 分批独立子事务、备份 `backup_label` `$6` 清理与 WAL 插入后取 LSN/时间线放行、`verify.sh` 仅本地 socket trust 与空 WAL 处理、删除旧阻塞 upload 单元与补齐 IO 限速、小程序共用 `miniprogram/utils/freshness.js`、管理后台 `admin-frontend.test.mjs` 替换为真实 DOM 翻页行为测试（44 项测试全过）。

---

### 14.2 剩余待修问题（2 项代码收尾 + 1 项真库验收）

1. **[P0 · 编译阻断] `npm run typecheck` 存在 1 处 TypeScript 类型报错**
   - **位置**：`src/shared/collector-contract.test.ts:77`
   - **问题**：测试非法搜索类型传入 `type: "player"`，违反 `CollectorRequest` 中 `type: "team"` 字面量类型，导致 `tsc -p tsconfig.json --noEmit` 退出码 2（`TS2322: Type '"player"' is not assignable to type '"team"'`）。
   - **修复**：将该测试对象中 `type: "player"` 改为 `type: "player" as never`（或将输入对象标注为 `unknown`），确保 `npm run typecheck`、`npm run build`、`npm test` 全部零错误通过。

2. **[P1 · 远程模式隐患] `runCValidation` 取密钥未兼容远程模式 `key_refs`（且未走额度预留）**
   - **位置**：`src/ops/main.ts:1310-1335`（`startOpsDaemon` 中的 `runCValidation`）
   - **问题**：第 1318 行写为 `keyRef: source.api_keys[0]?.key_id ?? null`，在 A 端远程模式（`FOOTBALL_COLLECTOR_MODE=remote`）下 `source.api_keys` 可能为空或仅配置了 `source.key_refs`，会导致传入 `key_ref: null` 被海外采集端拒绝；同时该调用直接走 `remote.collect(...)` 未经 `ProviderBudget` 预留记账。
   - **修复**：改为 `keyRef: source.key_refs?.[0] ?? source.api_keys[0]?.key_id ?? null`，并接入 `provider.budget`（或由 `provider.registry` 走一次 `maxCalls=1` 预留与结算）确保 24 小时 C 验证真实计入额度账本。

3. **[验收收口 · §12.4/§13.4] 补齐真库 PG 集成测试与备份脚本实跑验证，并提交 worktree 改动**
   - **要求**：在测试环境（含真实 PostgreSQL）运行并归档：
     - 迁移重复执行、`claimCommands`/`drill` 长租约、7B 取消 + `Skipped` 明细 + 已结算 0/3/12 分冲正与 3 次重放、`CollectorLedger` 并发与第 2 页改派（T04、T05、T06、T10、T16、T21）；
     - 备份 `wal`/`base`/`upload-base`/`upload-wal`/`cleanup`/`verify` 全链路实跑与 RPO ≤ 15 分钟实测（T11、T12）；
     - 修复上述 #1、#2 并跑通 `npm run typecheck && npm run build && npm test` 后，在 worktree 中完成 `git commit`。
