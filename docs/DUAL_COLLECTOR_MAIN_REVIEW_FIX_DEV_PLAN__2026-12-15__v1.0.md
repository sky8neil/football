# 双采集方案第四轮 Code Review · 待修复开发规范

2026-12-15 · v1.2 · 审核对象为 `/root/.local/share/opencode/worktree/0dd671/fix-main-review`，detached HEAD `2f8fcd7` 加 96 个已跟踪文件的差异（含删除）及 8 个未跟踪文件。行号以该未提交快照为准。业务基准见 [双采集主规范](DUAL_COLLECTOR_DEV_PLAN__v1.0.md)。

本文只列尚需修改的代码和未完成的验证。前三轮已落实的具体修改已从待办移除，保留原回归测试。以下编号独立于前三轮，缺陷之间以编号交叉引用。**当前不满足合并条件。**

## 1. 执行顺序与验证基线

| 批次 | 开发范围 | 完成条件 |
|---|---|---|
| B0 | R4-21 及后续各项涉及的兼容迁移 | 先确定回执、消费明细、租约、状态与索引契约，空库和旧库都能升级 |
| B1 | R4-01～03、R4-11 | 重放和正常消费走同一业务分支，整批无漏写，7B 不自锁 |
| B2 | R4-04～06、R4-12～14 | 真实错误计费、跨进程恢复、节点与密钥选择、试用结果及超时一致 |
| B3 | R4-07～08、R4-15～17、R4-22～24 | 禁用和租约不能被旧结果覆盖，监控能识别真实状态，前端乱序不回退 |
| B4 | R4-09～10、R4-18～20 | 首次发布、换基线、断链、清理、异机恢复实跑 |
| B5 | 第 4 节 | 所有 10 项 P0、14 项 P1 和专项门禁留证后合并 |

- 本轮 `npm run typecheck`、`git diff --check`、逐文件 `bash -n` 通过。按工作树文件复制的隔离快照中 `npm run build` 和 `npm run cloudfunction:build` 通过。完整 Vitest 为 340 文件通过、14 文件跳过，4,955 用例通过、71 跳过。
- 未设置 `FOOTBALL_TEST_DATABASE_URL`，14 个 PG 文件均跳过。当前环境没有 PostgreSQL 工具、restic 和 ShellCheck。systemd 校验因缺少部署目录下的可执行文件未通过。下文标为“复现”的现象来自本次本地模拟，其余为代码路径分析和待执行验收。

## 2. P0 · 阻断项

### R4-01 · 一次采集覆盖多场，到期轮询只写第一场

**位置**：`src/application/due-match-observer.ts:23–56`、`due-match-poll-run.ts:235–364`、`provider-fixture-sync.ts:547–596`、`src/provider/collector-ledger.ts:699–755`。

同联赛同日复用一次请求，每场拿到相同回执。第一场把整个结果置为 applied，后续场次拿不到 value 而跳过。赛程入口也只合并相邻回执，跨批或 A、B、A 排列有同一风险。

- **实现**：在进入首个写事务前固定本轮消费清单，按原始 request_id、attempt_id 和业务消费者分组，组内按规范比赛 ID 排序去重。清单保存应处理的比赛或赛程条目标识及匹配依据，不能把响应中所有非到期比赛都当成到期。跨批处理使用持久化消费明细，唯一键为回执、消费者、目标 ID。每条业务写与对应明细完成同事务。锁父结果后仅在清单齐全且全部处理或有明确跳过原因时置 applied 并清页。未完成部分可重放，不能仅按已到达条数推断清单完整。
- **验收**：同日 3 场只外呼一次，3 场比分与 next_poll_at 全部推进。第二场异常后重启，第一场不重复，剩余两场可完成。补跨批、非相邻回执和空响应。

### R4-02 · 持锁调用 7B，备源请求与写库越过事务边界

**位置**：`src/application/collected-apply.ts:54–85`、`match-poll-apply.ts:229–257,389–444`、`actual-start-ops.ts:47–58`、`provider-status-sync.ts:656–657,1237–1238`、`due-match-poll-run.ts:235–354`、`src/ops/store.ts:1495–1508`。

外层回执事务已锁 matches，回调又等待独立 OpsStore 会话锁相同比赛。外层等回调、内层等外层提交，可能一直等到超时。另有备源 HTTP 在事务内执行、备源回执未独立核验、加时待确认信息在回执检查前写入的问题。

- **实现**：先在事务外完成主备观测，确需备源时先做只读决策，锁内重新确认仍需要它。使用的主备回执按 ID 排序校验，任何失效回执都不得贡献业务字段。加时标记、赛果冻结和轮询写入复用当前事务。在持有比赛锁的同一会话写 7B 证据头、封盘状态与可恢复的后续任务，按规范比赛和证据版本唯一。最外层提交后再由消费者做分批冲正、补算、重建、CAS 清理和通知。禁止只用内存回调，禁止持锁等待独立会话或网络。普通赛程入口也遵守此规则。
- **验收**：真实 PG 双连接设置短 lock_timeout，带开赛证据的远程轮询及赛程同步均无锁等待失败。提交后立即杀进程，重启可完成 7B。过期备源不改比赛、冻结结果或待确认标记。主事务回滚时无孤立任务。

### R4-03 · 重放丢失业务上下文，缓存命中返回不存在的回执

**位置**：`src/application/collected-replay.ts:6–47`、`src/provider/collector-ledger.ts:264–276,648–683,759–788`、`remote-client.ts:498–518,640–646,929–958`、`src/runtime/vps-runtime.ts:185–196`。

所有完整响应都进入 collected，重放把任意对象转成 fixture，未恢复原 jobType、赛季、到期轮询路径、映射和实际开赛处理器，且租约检查为空。空数组直接跳过。重复领取把 collected 当作 applied，缓存响应使用新生成的请求编号及当前观测时间。

- **实现**：持久化消费类型、原始逻辑请求和获胜尝试 ID、原 observed_at、任务类型、目标赛季、映射版本、比赛版本、清单及规范化摘要。按消费类型调用原处理器并重获业务租约。纯查询 teams、search、champion 不进入 fixture 重放；有业务写入的另设专用消费者。合法空结果完成零行消费，不刷新比赛观测。旧记录缺少必要上下文时标记不可重放并重新调度。缓存命中返回原身份、原时间和实际状态，collected 继续消费，applied 不再写库。启动失败允许重试，定期捞取可重放记录。
- **验收**：逐类注入采集提交后崩溃，比较重放与正常执行的业务行、告警、赛季和版本。重复命中零外呼、零额外计费，不能通过缓存延长新鲜度。

### R4-04 · 错误响应漏扣调用，错误身份未校验

**位置**：`src/provider/remote-client.ts:798–858,959–1025`、`src/shared/collector-contract.ts:311–366`、`src/provider/collector-ledger.ts:47–85`。

**复现**：预留 4，HTTP 504、P_TIMEOUT、started、calls=1，回调收到 started、calls=0。把响应 node 从 B 换成 C 仍按 B 的合法超时处理。原因是 addCalls 仅在 200/206 执行，错误分支只检查状态码和错误码。

- **实现**：所有响应先核对协议版本、request_id、attempt_id、node、provider、HTTP 与错误码、execution 与 calls 的一致性及本段 max_calls。身份不符、none 携带正用量、超上限等统一 N_INVALID_ENVELOPE，按未知暂扣，不写密钥状态。合法成功和失败都逐段累计一次，账本、预算、错误元数据共用同一结果。未知或 calls=null 不得回退为 0 或前页累计量。预留消耗未知时禁止再用同一额度发下一页。
- **验收**：预留 4，首段错误 calls=1 净扣 1；206 用 2 后错误用 1 净扣 3；第二段未知净扣 4。错节点、错编号、协议不符、超额返回均不触发该 key 的失效或冷却。

### R4-05 · 启动对账可能释放其他进程仍在使用的额度

**位置**：`src/provider/registry.ts:329–335`、`collector-ledger.ts:537–561,862–932`、`remote-client.ts:900–925`。

每个 Registry 构造时扫描全部未结算句柄，未检查任务期限或持有人。已知第一页消耗不代表下一页没有发出。记录 2 次后下一页在途，另一进程可能退回全部余量并提前封账。

- **实现**：每次实际发送前持久化页序号、尝试和在途标志，响应落账后同事务结清该页；无发出证明时按未知处理。恢复器仅领取期限已过且无有效持有者的任务，按任务、尝试、句柄固定锁序复查。只有确定后续未发送才按已知累计值退余量，缺失关联行进入异常对账，不推断为未发出。正常结算与恢复使用相同 CAS、原始窗口及幂等释放逻辑。失败告警并重试，禁止空 catch。
- **验收**：双 Registry 共库，预留 10、第一页用 2、第二页在途时启动另一实例，余额不变。第二页结果未知则净扣 10，已证明未发出则净扣 2。跨日恢复三次无重复释放。

### R4-06 · 改派成功把失败的试用节点也晋升为健康

**位置**：`src/provider/remote-client.ts:277–310,640–730`、`src/ops/route-selector.ts:405–443`。

**复现**：B 带试用 ID 连接被拒，改派 C 返回 200，两个回调均收到 true。缓存直接返回也会被计为真实任务成功。

- **实现**：按每次选路保存 node、领取令牌、是否实际派发、独立结果。切换前结算原节点失败，备用节点只结算自身结果。区分成功、失败、未执行，未派发或缓存命中只释放槽位，不晋升、不重置健康计数、不刷新 C 验证。按领取令牌保证每次恰好收尾一次。
- **验收**：B 失败 C 成功、C 验证失败 B 成功、成功缓存、选路后预留失败。前两例只有实际成功节点计成功，后两例不产生真实任务成功。

### R4-07 · 晚到探测与 C 验证可覆盖人工禁用及在途租约

**位置**：`src/ops/main.ts:471–485,607–622`、`store.ts:360–398,1096–1132,1168–1183`、`route-selector.ts:132–155,250–290`。

探测拿旧快照，网络返回后再查新 seq 加一，整行覆盖租约和控制字段。C 验证成功无条件写 healthy。Ops 失联路径仍可能领取验证或试用；来源到期转 unknown 后验证领取又要求 healthy。

- **实现**：分离人工控制、探测、租约字段。发送探测前记录 seq，返回时按原 seq 条件更新探测字段，冲突丢弃并重读。租约领取和人工操作推进版本。C 验证使用带到期时间的唯一令牌，成功只写验证时间和领取状态，不改人工状态；失败或未派发按下一次到期任务重试，24 小时以最后成功为准。来源解禁后经有效探测恢复资格。Ops 或路由租约失联只可选已允许的普通路径，禁止领取试用和 C 验证。
- **验收**：暂停探测后禁用 B 或领取租约，恢复探测不得覆盖。C 在途时禁用来源，成功回调不能解除禁用。失联时验证领取 SQL 调用为零。

### R4-08 · 管理指令排队后失去最后节点与配置版本保护

**位置**：`src/application/admin-ops.ts:255–309`、`src/ops/main.ts:933–1006,1111–1145`、`store.ts:649–699`。

B、C 同时健康时两个禁用命令均可入队，执行阶段不复查另一节点。配置更新也未复查入队版本。finishCommand 不校验持有者，过期执行者能覆盖新执行者。

- **实现**：每次领取生成唯一令牌。执行写操作时在同一短事务锁定命令、路由、按 B/C 排序的健康行和配置版本，使用数据库当前时间复查令牌、租约、预期版本、until、最后可用节点和演练互斥。双节点来源更新、演练抢占、状态写入与命令终态原子提交。过期执行者零写入。长任务续租并在各批次复核；失败记录稳定错误码和原始 HTTP 映射。
- **验收**：并发禁用 B/C 最多一条成功，同版本两次配置变更最多一条成功。旧执行者晚到不能完成命令；第二个来源写入失败时两个节点均回滚。

### R4-09 · psql 参数和布尔输出导致 WAL、上传、验证阻断

**位置**：`ops/backup/football-backup-wal.sh:136,185,238,252`、`football-backup-upload.sh:217`、`football-backup-verify.sh:151–152,166`。

脚本将 `:'变量'` 交给 `psql -c`，该选项的 SQL 必须能由服务端直接解析，参见 [psql 的 -c 说明](https://www.postgresql.org/docs/current/app-psql.html)。另外两个比较将 boolean 转成 text 后仍与 t 比较，参数修复后仍会判失败。

- **实现**：所有带变量 SQL 改为 `psql -X -v ON_ERROR_STOP=1 -Atq -f -` 配合单引号 heredoc。值以 `-v` 和 `:'name'` 绑定，schema 用 `:"schema"`。比较统一输出 `CASE WHEN ... THEN 1 ELSE 0 END`，Shell 严格判断 1。失败和空返回非零退出或记录失败并停止本轮，禁止吞错后发布。
- **验收**：用真实 psql 跑全部上述语句，覆盖真假比较、缺行、切段、标记回写及目标核验。同基线连续三个递增标记均能上传并恢复，不能用字符串断言代替。

### R4-10 · 断链后的新基线无法产生首个可验证标记

**位置**：`ops/backup/football-backup-wal.sh:129–139,199–211`、`football-backup-upload.sh:144–219,254–288`、`football-backup-status.mjs:105–141`。

有 wal-gap 时先要求新基线已发布并已验证才生成新标记，上传新基线又依赖新标记。另有数据库先提交、索引后改名的中断窗口，候选 ID 被清空后旧索引无法恢复新基线 ID。

- **实现**：冻结断链前有效链，检测到新的已校验物理基线后允许独立生成候选标记。以基线结束位置为恢复下界，检查目标时间线、完整段和历史文件。候选按目标上传并指定清单立即演练，成功后切换对应有效链。未成功目标保持旧链及告警。双远端关闭时以本机独立验证解除本地断链，仍显示异机未达标。正常换基线期间旧链连续则继续发布旧链增量。
- 在同一数据库事务保存完整已发布索引含 base、WAL、manifest 三个快照 ID，记录待导出状态。每次启动先补导出本地与独立恢复介质上的索引；同标记重试仅修复相同清单索引，不覆盖较新发布。A 库不可用时可从独立索引恢复。
- **验收**：删除中间段后重做基线，无人工删锁即可恢复。分别在提交后改名前、单目标失败、双远端关闭时中断重启，证明旧链可读、新链可接续，错误目标不报达标。

## 3. P1 · 联动缺陷和剩余边界

### R4-11 · 回执过期、续页挂起和终态清理没有同步

**位置**：`src/provider/collector-ledger.ts:137–169,699–755,935–959`、`remote-client.ts:908–925`、`src/ops/main.ts:1506`。

复用 tick 的 serverNow 判定过期，锁等待后仍可使用过时的时间。过期只改结果，任务仍可停在 collected。206 预算耗尽直接抛错，启动对账会把可续查的 dispatched 任务改成 expired，使未满 10 分钟的页面不可发现。

- **实现**：锁后以 PG `clock_timestamp()` 检查原截止时间，业务提交前再检查，超限回滚业务并用独立短事务按原状态和获胜尝试 CAS 同步结果与任务终态。禁止过期任务以原 deadline 重新派发。206 有有效游标且本轮结束时，同事务结束尝试、清活动指针、置 deferred，保留首段开始后 10 分钟的批次期限。新一轮使用新 deadline 和预留。周期扫描超期记录，按主规范第 2 节保留 30 天已对账终态明细，未对账、未消费和未解决记录不删。
- **验收**：锁等待跨 deadline 零业务提交；206 后跨分钟重启从下一页继续，满 10 分钟丢弃。过期任务不再返回成功缓存，重复清理无误删。

### R4-12 · 选路没有约束实际使用的 key_ref

**位置**：`src/ops/route-selector.ts:185–213`、`src/provider/remote-client.ts:650–730,1132–1178`、`registry.ts:876–898,1050–1092`。

路由只判断一台节点是否所有 key 都不匹配。首派在选节点前选 key，改派在选节点后独立选 key，两条路径均可组合出不合格的节点和密钥。路由查询与派发提交之间还可能发生禁用。

- **实现**：选择器返回 node、允许的 key_ref 集合、route epoch、配置版本及领取令牌。与启用绑定、节点实报指纹、KeyPool、来源冷却和额度取交集。首派与改派均在建账事务内复查当前版本及具体组合，状态变化回滚并重新选路。无合格组合返回 deferred，禁止外呼。改派有正余量时按可用量与任务上限的最小值预留，不能因余量小于首次预留数直接拒绝。
- **验收**：B 仅 key2 合格、C 仅 key1 合格，B→C 的信封及额度桶依次匹配。首派 10 次未知、备用仅剩 2 时 max_calls=2。选路后禁用目标，目标收到 0 次请求。

### R4-13 · 动态配置上报与执行不一致，连接计时覆盖了首包等待

**位置**：`src/runtime/vps-runtime.ts:105,197–215`、`src/provider/remote-client.ts:221–248,277–285,1129–1135`、`src/ops/route-selector.ts:303–314`。

心跳直接读取最新版本，客户端仍使用写死的普通 12/25 秒及 Wikidata 40/45 秒。连接计时器等到 fetch 收到响应头才清除，连接已成功但上游处理超过 3 秒也会被中断。

- **实现**：API、Worker、periodic、Ops 以同一校验逻辑加载不可变配置快照，15 秒内刷新。只有实际安装后才报告 applied_version，加载失败保留旧版并告警。派发、重试、并发限制和账本均绑定任务开始版本。通过 transport 的连接阶段超时约束建连，响应头和响应体由尝试期限控制。选路、等锁、预留、读取和重排共用总期限，每次等待前重算余量；到期禁止新外呼，对账另用有界短事务。
- **验收**：连接 100ms、首包 4s、尝试 12s 应成功；建连超过 3s 应超时。修改配置后新任务采用新版，在途任务保留旧版，配置加载失败不能报告新版。

### R4-14 · 冷却按旧时钟计算，派发版本在同进程并发下互相覆盖

**位置**：`src/provider/registry.ts:876–898,981–1032`、`key-pool.ts:89–110,168–181`、`budget.ts:269–311,445–458`、`remote-client.ts:363–370`。

使用任务开始的 serverNow 计算响应冷却，派发版本只按 key 或来源共享。只收到 reset_at 时把未知余额记成 0，写库失败又被静默忽略。

- **实现**：每次实际尝试保存独立状态版本，关联 handleId，只有自身 CAS 写成功才更新自身版本。用收到响应的时间计算冷却，缺 Retry-After 的上游 429 从此刻起至少 60 秒。余额与重置时间独立存储，缺失余额不推断为 0。account/source 限流按来源跨进程生效。持久化失败立即暂停本进程对应路径、告警并重试，禁止在失败期间换出口重试。跨窗口前停止开始新外呼，重排后以新时钟建桶。
- **验收**：同进程同 key 两请求倒序回调，另一进程观察冷却。第 20 秒收到 429 后第 79 秒仍禁止派发。仅有 reset_at 且无历史余额时不能凭空封禁。

### R4-15 · Watchdog 期望 B/C 进程行，但生产路径没有写入者

**位置**：`scripts/ops-watchdog.mjs:13–20,94–114`、`src/ops/main.ts:180–191,500–589`、`src/application/admin-ops.ts:396–410`。

**复现**：仅传入实际写入的 A 端 api、worker、ops 新鲜心跳，evaluateWatchdog 仍返回 B、C 两个 missing。B/C 按主规范不连接业务库，测试预插入行掩盖了缺口。部署模板也没有设置启动时刻和 periodic 开关。

- **实现**：由 A 的 Ops 在认证成功、节点身份与协议匹配、必需摘要和解析器版本齐全的 status 响应后代写远端观测。B/C 提供进程实例和启动标识，A 使用接收时间，失败不得续期。Admin 区分远端观测与本机心跳。由部署配置明确启用角色，使用同次服务启动的稳定时间计算 120 秒宽限，不能每次 timer 重置。periodic 按真实 timer 启用并处理长 tick 心跳。
- **验收**：从空表启动实际探测和 watchdog，禁止手工预填 B/C 行。正常退出 0，停 C 后满 45 秒仅 C 报警，重启恢复，periodic 正常休眠无误报。

### R4-16 · 真实超时没有进入假死统计，非法响应反而可能触发隔离

**位置**：`src/provider/remote-client.ts:800–852,1002–1007`、`collector-ledger.ts:600–626`、`src/ops/main.ts:684–705`、`route.ts:332`。

上游明确返回超时且 execution=started 时账本写 failed；非法信封写 unknown。扫描器把 unknown 当超时，无法区分额度不确定与真实超时。

- **实现**：分开存储执行状态、结束原因和是否真实超时。记录 P_TIMEOUT、COLLECTOR_TIMEOUT、客户端定时器触发原因，连接拒绝、协议错误、进程重启未知不得算超时。按完成时间和 attempt_id 稳定排序，在最近 90 秒内对同一节点来源取连续两次有效业务超时，复用 60 秒隔离去重。
- **验收**：从模拟 HTTP 经过真实客户端、PG 账本到 Ops 扫描，两次 504 触发隔离；两次非法响应不触发；中间成功打断连续性。

### R4-17 · 投递批量领取后的租约可能在发送前过期

**位置**：`src/ops/main.ts:1263–1366`、`src/ops/store.ts:585–645`。

一次领取 20 条共用 30 秒租约，再串行发送。按单渠道 8 秒计算，第五条开始前就可能被另一实例重领。tries 到完成才递增，不能充当领取轮次。

- **实现**：每个空闲发送槽只领取一条，生成唯一 lease_token。发出前检查事件阶段、令牌、期限及剩余发送时间，完成更新同时校验令牌与未过期租约。渠道独立超时，重试以本次实际发送时间为基准，保留稳定 delivery_id。过期执行者不能覆盖新状态。
- **验收**：两个进程处理 20 条，每次模拟 8 秒延迟，正常发送不因排队重复。租约回收后旧回调影响零行，恢复后不重投旧故障。

### R4-18 · 清理脚本可能丢失快照引用，无法保证 7 天完整链

**位置**：`ops/backup/football-backup-cleanup.sh:57–133,135–150,196–225`。

Bash 使用空白分隔符读取带空列的 TSV 会合并分隔符，候选列为空时后续 ID 可能错位。索引和清单解析失败被忽略。各标签独立取每天最后一个快照不能保证彼此有关联，本地也只显式加入最新基线。

- **实现**：查询返回带名 JSON，按目标建立完整引用集合。保留最近两个本地校验通过的基线和依赖段；远端按连续 7 天的完整清单及其引用保留，另保护候选、当前、回退、验证中与最后验证通过链。解析失败、清单缺失、目标不匹配、引用不全时停止相应删除和 prune 并告警。删除前在锁下复查，避免与 WAL 发布竞态。
- **验收**：空候选列、双目标、跨午夜上传、损坏索引、仅本地启用和第 8 天清理。对保留的每天至少一份清单实跑恢复，损坏引用场景删除数为 0。

### R4-19 · 物理恢复目录选择和校验不足，长验证阻塞上传

**位置**：`ops/backup/football-backup-verify.sh:55–61,103–112,136–153,186–199`、`wal-segment.mjs:1–17`、`football-backup-wal.sh:70–118`。

递归取第一个 PG_VERSION 可命中 base/<数据库 OID> 子目录。验证全程持上传锁，恢复期间阻断 WAL 上传。结果只打印两项计数。段号固定在 FF 进位，跨时间线只判断 history 存在。

- **实现**：按 manifest 的 base_id 定位唯一 PGDATA，检查顶层 PG_VERSION、global/pg_control、backup_label 和基线校验结果。短锁固定清单并登记验证引用后释放上传锁，结束后按清单 ID 回写、解除引用。读取实际 wal_segment_size，按 history 分叉位置核验祖先与每段连续性。启动隔离实例前核验段摘要；恢复后核对目标标记、时间线、业务唯一键、按结算和冲正明细重算的用户积分及必要权限。任何不符不得写 verified_at。
- **验收**：多数据库、非默认段大小、跨时间线缺段、篡改样本积分、长时间验证同时上传。损坏链失败，健康链上传不暂停，旧验证不覆盖新链。

### R4-20 · 备份停止更新时可能没有告警，阶段错误可能相互覆盖

**位置**：`src/ops/main.ts:412–449`、`ops/backup/football-backup-status.mjs:264–347`、`football-backup-wal.sh:193–末尾`、`football-backup-base.sh`。

扫描只看 last_error，旧恢复点无错误时仍可解除故障。通用状态写入先读再写整个 stage_errors，缺少行锁。接收进程意外退出后循环可正常结束，Restart=on-failure 未必触发。部分本地错误共用 local 阶段且无独立成功清理。

- **实现**：按部署开关同步目标启停和缺行状态。每个启用目标按数据库时钟计算年龄，超过 300 秒预警，超过 900 秒严重，断链或缺基线立即严重，首次初始化显示建立中且未达标。区分 base、wal、wal_gap、cleanup、upload、verify，行锁下以单阶段合并并重算汇总。成功只清自身错误，local 不依赖远端 recoverable_at 判断恢复。接收器意外退出时记录故障并非零退出，正常停止另行处理。
- **验收**：四种启用组合，覆盖 300/301/900/901 秒、静默停传、接收器退出、并发报错与恢复。禁用目标不参与 RPO，验证失败不能被上传成功清除。

### R4-21 · 迁移计划为空时仍重建约束，validate 未检查实际库

**位置**：`src/infrastructure/postgres-schema.ts:598–609,763–829`、`scripts/vps-db.mjs:181–205`。

apply 无条件执行全量迁移，含 DROP/ADD CHECK；validate 只枚举内存计划中的表名，无法发现目标库缺列或旧约束。

- **实现**：同一会话获取迁移锁后重新检查，以同一差异函数生成并执行待办 SQL。无差异不执行 DDL；无会话路径使用同等条件保护。带数据库地址的 validate 检查实际表、列、非空约束、CHECK 定义、函数及索引，存在漂移非零退出。无地址只报告离线计划校验，不标记目标库通过。新增字段先兼容迁移再启用写入。
- **验收**：空库、原版旧库、有同名旧 CHECK 的库、故意缺列的库。二次 apply 捕获执行语句，确认无 DROP/ADD，validate 能定位漂移且不修改库。

### R4-22 · 数据延迟升级会误发恢复通知，其他事件可能永久未关闭

**位置**：`src/ops/main.ts:633–636,889–928`、`store.ts:557–582,1446–1465`、`route-selector.ts:422–433`。

从 delayed 升到 critical 时调用 resolveEvent，会同时入队恢复通知。扫描仅取 500 条直播，完赛后不再扫描。试用成功直接修改健康状态，下一轮探测也可能看不到从隔离到健康的变化。

- **实现**：以比赛和故障类型维护同一事件的阶段序号，升级或降级不得发恢复。稳定分页遍历所有直播，并与未关闭事件做差集。恢复正常时仅发一次恢复；完赛、取消或纠错退出直播时以明确原因关闭。节点成功试用后同事务关闭对应隔离事件，不能顺带关闭同节点的其他独立故障。
- **验收**：501 场、延迟→严重→延迟→正常、严重后完赛、节点试用成功后立即重启。无漏扫，告警期间无恢复邮件，终态只收尾一次。

### R4-23 · 小程序倒退响应仍能覆盖比分

**位置**：`miniprogram/pages/matches/matches.js:616–667,980–986`、`pages/match-detail/match-detail.js:447–493`。

检测到时间回退后只替换三个时间字段，新响应的旧比分、阶段和分钟仍会写入，导致显示的数据和观测时间不对应。

- **实现**：按查询条件、比赛 ID 和请求代次保存最近有效快照。相同比赛 server_now 或有效观测时间倒退、直播观测从有效变缺失时，保留整组比分、阶段、分钟、观测时间和原时钟偏移。独立更新资格、取消提示与封盘字段。明确较新版本的正式纠错和合法终态按新版本处理。筛选切换隔离缓存，不完整分页不覆盖已展示的有效比赛。
- **验收**：列表和详情先展示 2–1，再返回旧的 1–1，仍显示 2–1，延迟秒数继续增长，最新取消提示可见。另测换日期、空页和正式修正。

### R4-24 · Admin 上一页失败会丢游标，登出后旧响应仍可回填

**位置**：`admin/app.js:1848–1858,1884–1958`。

上一页点击时先 pop，切换类别时先改 kind，加载失败后无法恢复原分页状态。stopOpsPolling 只作废命令轮询，未作废状态和历史请求。

- **实现**：请求携带目标类别、候选游标栈、登录会话代次与请求序号，成功且仍为当前请求时一次提交；失败保留原类别、数据、按钮和游标，单独显示错误。退出、切页或重新登录时作废所有在途状态、历史和命令回调。自动刷新不得抢占手工翻页。
- **验收**：第三页返回上一页首次失败，重试只回到第二页。类别切换失败后仍可按原类别翻页，旧会话延迟返回不渲染、不重启轮询。

## 4. 合并前验证与交付

1. **真库**：在隔离测试库设置 `FOOTBALL_TEST_DATABASE_URL`，跑全部现有及新增 PG 测试，零跳过、零失败。在 `src/infrastructure/early-start-7b.pg.test.ts` 补真正的 PredictionService.submit 与 confirmKickoff 双连接并发，用事务屏障覆盖两种锁顺序，断言无开赛后仍有效预测。保留 201 条 V1/V2 接管、0/3/12 分和跨版本补算回归。新增回执多场消费、锁等待、恢复对账、人工禁用及投递租约的真库测试。
2. **行为测试**：从真实 RemoteCollectorClient 入口注入 HTTP 响应，贯穿 Registry、账本、预算、路由与告警扫描，不能仅调用状态机辅助函数。前端驱动页面事件和可控 Promise。备份脚本文本匹配仅作静态检查，不能代替进程退出码、PG 行和恢复结果断言。
3. **备份**：在隔离 PG 与本地 restic 仓库实跑 wal、base、upload-base、upload-wal、cleanup、verify。四种开关组合分别留存脱敏记录，包含构建版本、快照与清单 ID、标记 ID、LSN、恢复开始时间、恢复耗时、实际 RPO、失败注入与回退结果。启用且合格目标要求 0 ≤ RPO ≤ 900 秒。不得将生产数据、密码、令牌和部署包写入仓库。
4. **构建**：在最终 worktree 执行 `npm run typecheck`、`npm run build`、`npm run cloudfunction:build`、`npm test`、`git diff --check`。逐文件执行下列脚本检查，在匹配安装路径的测试机执行 `systemd-analyze verify ops/backup/*.service ops/backup/*.timer`，实测两个目标独立执行、任一失败返回非零。
5. **发布**：确认新增源文件和测试已纳入版本控制。兼容迁移后先升级备用采集节点，验证认证、协议、映射、真实任务和业务入库，再切流升级另一台。旧写入者退出后启用新状态。演练一次回滚，核对 epoch、租约、额度、未消费结果、证据版本、恢复链和通知；不清账本、不倒退证据。缺任何必要实跑记录不得记为通过。

```bash
for script in ops/backup/*.sh; do
  bash -n "$script" || exit 1
  shellcheck "$script" || exit 1
done
```

## 5. 四轮复核现状与 B0～B5 精确落盘口径（2026-12-15 补充）

对 worktree `/root/.local/share/opencode/worktree/0dd671/fix-main-review` 逐项复核 R4-01～R4-24 后，仅 **R4-23 完全通过**；**R4-04 / R4-14 / R4-16 / R4-21 / R4-24** 部分完成但有明确缺陷；**R4-06 / R4-09 / R4-10 / R4-18 / R4-19 / R4-20** 已改但含阻断 Bug 或缺失 Ops 端；**R4-01 / R4-02 / R4-03 / R4-05 / R4-07 / R4-08 / R4-11 / R4-12 / R4-13 / R4-15 / R4-17 / R4-22** 共 12 项尚未实现。

后续严格按 **B0 → B1 → B2 → B3 → B4 → B5** 分批开发与审核，每批通过后再进入下一批。

### 5.1 Batch B0 · 统一契约、兼容迁移与 R4-21 收口

本批只改 schema、迁移校验与对应测试，不提前改业务逻辑，确保空库、旧库（`2f8fcd7`）与重复迁移均幂等且二次 apply 零 DDL。

1. **R4-21 三项收口（`src/infrastructure/postgres-schema.ts`、`scripts/vps-db.mjs`）**：
   - **全表列与 `NOT NULL` 漂移检测**：`diffPostgresSchema()` 不再仅检查 `plan.opsMigrations` 中的列，而是从所有计划建表（`plan.tables`、`plan.opsTables`、`authSessions`、`adminLoginConsumedJtis`）提取预期列集合与 `NOT NULL` 约束，逐表比对 `inspection.columns` 与 `inspection.notNullColumns`，任何缺列或 `NOT NULL` 漂移均进入 diff 并使 `vps-db.mjs --validate` 非零退出。
   - **禁止静默吞错**：`inspectPostgresSchema()` 查 `information_schema.columns`、`pg_constraint`、`is_nullable = 'NO'` 时不得用 `try/catch` 置为 `undefined` 掩盖漂移；仅在单元测试 fake catalog 显式不模拟且允许降级时由测试自行模拟完整 catalog，真实 PG 连接出错直接抛出。
   - **无 `withSession` 路径加锁保护**：`applyPostgresSchema()` 在无 `withSession` 时将所有 `DROP/ADD CONSTRAINT` 与增量迁移封装在 `DO $$ BEGIN PERFORM pg_advisory_xact_lock(...); ... END $$;` 块内按系统目录条件执行，禁止并发无锁重复执行 `DROP`/`ADD`。

2. **为 B1～B4 预先落盘全部兼容表与兼容列（均为 `CREATE TABLE IF NOT EXISTS` + 幂等 `ADD COLUMN IF NOT EXISTS` + `opsMigrations`）**：
   - **`collector_consumption_item`**（R4-01）：主键 `(request_id, attempt_id, consumer, target_id)`；列 `request_id uuid NOT NULL`、`attempt_id uuid NOT NULL`、`consumer text NOT NULL`、`target_id text NOT NULL`、`canonical_match_id text`、`match_basis jsonb`、`status text NOT NULL DEFAULT 'pending'`（`CHECK (status IN ('pending','applied','skipped'))`）、`skip_reason text`、`created_at timestamptz NOT NULL DEFAULT now()`、`completed_at timestamptz`；索引 `(request_id, attempt_id, status)`。
   - **`kickoff_followup_job`**（R4-02）：主键 `(canonical_match_id, evidence_version)`；列 `canonical_match_id text NOT NULL`、`evidence_version integer NOT NULL`、`match_id text NOT NULL`、`actual_start_at timestamptz NOT NULL`、`actor text NOT NULL`、`source text NOT NULL`、`timezone text NOT NULL`、`reason text NOT NULL`、`status text NOT NULL DEFAULT 'pending'`（`CHECK (status IN ('pending','running','completed','superseded','failed'))`）、`lease_owner text`、`lease_until timestamptz`、`last_error text`、`created_at timestamptz NOT NULL DEFAULT now()`、`updated_at timestamptz NOT NULL DEFAULT now()`、`finished_at timestamptz`；部分索引 `(status, lease_until) WHERE status IN ('pending','running')`。
   - **`collector_result` 新增兼容列**（R4-03 / R4-11）：`consumer text`、`observed_at timestamptz`、`job_type text`、`season_id text`、`mapping_version text`、`match_version integer`、`manifest jsonb`、`normalized_digest text`、`replayable boolean NOT NULL DEFAULT true`。
   - **`collector_attempt` 新增兼容列**（R4-05）：`current_page_no integer NOT NULL DEFAULT 1`、`page_in_flight boolean NOT NULL DEFAULT false`、`page_sent_at timestamptz`。
   - **`ops_health` 新增兼容列**（R4-07）：`manual_state text`、`manual_blocked_until timestamptz`、`c_validation_token text`、`c_validation_lease_until timestamptz`。
   - **`ops_command` 新增兼容列**（R4-08）：`claim_token text`。
   - **`ops_delivery` 新增兼容列**（R4-17）：`lease_token text`。
   - **`backup_status` 新增兼容列**（R4-10 / R4-19）：`base_snapshot_id text`、`wal_snapshot_id text`、`published_index_json jsonb`、`index_export_pending boolean NOT NULL DEFAULT false`、`verifying_manifest_snapshot_id text`、`verifying_started_at timestamptz`。
   - **约束同步**：`scripts/vps-db.mjs --validate` 的 `requiredOps` 同步纳入 `collector_consumption_item` 与 `kickoff_followup_job`。

3. **B0 验收门禁**：
   - `postgres-schema.test.ts` 与 `scripts/vps-db.test.ts` 覆盖：空库、`2f8fcd7` 旧库、同名旧 CHECK 库、故意缺核心列库、核心列 `NOT NULL` 漂移库、二次 `applyPostgresSchema` 捕获执行语句数为 0、`--validate` 定位漂移且不修改库。
   - `npm run typecheck && npm run build && npm run cloudfunction:build && npm test` 全绿。

### 5.2 Batch B1 · 消费清单、7B 锁边界、重放与过期同步（R4-01、R4-02、R4-03、R4-11）

- **R4-01**：到期轮询与 `applyFixtureBatch` 在首个写事务前固定消费清单，按 `(request_id, attempt_id, consumer)` 分组并按规范比赛 ID 去重排序；写入 `collector_consumption_item` 并在每条业务写同事务标记完成；父 `collector_result` 仅在清单齐全且全部 `applied`/`skipped` 后置 `applied` 并删页；合法空响应完成零行消费。
- **R4-02**：主备观测全部移至事务外；备源按只读决策触发并在锁内复核；主备回执按 ID 排序独立校验；加时待确认、赛果冻结与轮询写入复用同一事务；持比赛锁同会话仅写 7B 证据头、封盘与 `kickoff_followup_job`，外层提交后再由可恢复消费者分批冲正/补算/重建/CAS `clear`/通知。
- **R4-03**：`collector_result` 写入全部上下文列；纯查询 `teams`/`search`/`champion` 不进 fixture 重放；缓存命中返回原 `request_id`/`attempt_id`/`observed_at` 与实际状态（`collected` 续消费，`applied` 零写库）；启动失败允许重试并增加周期重放扫描。
- **R4-11**：锁后与提交前均按 PG `clock_timestamp()` 判过期，超限回滚业务并用独立短事务 CAS 同步结果与任务终态；206 耗尽同事务结束尝试、清 `active_attempt`、置 `deferred` 保留 10 分钟批次；补 30 天已对账终态清理。

### 5.3 Batch B2 · 采集计费、跨进程恢复、路由密钥与动态配置（R4-04、R4-05、R4-06、R4-12、R4-13、R4-14）

- **R4-04**：修 `remote-client.ts:952,1008` `calls=null` 回退 `0`/前页和的漏洞；`validateCollectorEnvelope` 拒绝 `ok=false && execution="complete"` 及 `execution="none" && calls !== 0`；`COLLECTOR_BUSY` 在前序已发页时 `attachMeta` 传 `started`。
- **R4-05**：发前同事务写 `collector_attempt.page_in_flight = true, current_page_no` 并在响应落账时清除；`recoverUnsettledQuotaHandles` 仅领已过期且无持有者任务，按 `collector_task → collector_attempt → collector_quota_handle` 顺序加锁，缺关联行转异常对账（绝不推断未发出），移除 `registry.ts:334` 空 `.catch(() => undefined)`。
- **R4-06**：选路返回唯一 `token`，跟踪 `{ node, token, actuallyDispatched, settled }`；切节点前先结算旧节点；`ECONNREFUSED` 结算为 `"failure"`；修正 `cacheHit` 反转逻辑（按 `actuallyDispatched` 判断而非 `cache_status`）；未派发或缓存命中一律 `"not_executed"`。
- **R4-12**：`selectNode` 返回 `{ node, allowed_key_refs, route_epoch, config_version, token }`；与启用绑定、实报指纹、KeyPool、冷却、额度取交集并在建账事务内复查；改派有正余量按 `min(available, jobMax)` 预留。
- **R4-13**：引入不可变配置快照（≤15s 刷新，安装成功才报 `applied_version`，失败留旧版告警），任务绑定启动版本；建连超时仅约束 TCP/TLS 建连（不包 TTFB）；全流程共享 `taskRemainingMs`。
- **R4-14**：派发版本按 `handleId` 独立存储；持久化失败暂停本地路径、告警并重试（移除空 `catch`）；本地路径同步改用响应时间计算冷却；跨窗口不发新外呼。

### 5.4 Batch B3 · Ops 并发控制、监控、投递与前端（R4-07、R4-08、R4-15、R4-16、R4-17、R4-22、R4-24）

- **R4-07**：探测发前记录 `seq`，返回按 `WHERE seq = $expectedSeq` 仅更新探测列（绝不碰 `manual_state`/`manual_blocked_until`/租约列）；租约与人工操作推进 `seq`；C 验证用 `c_validation_token` + `c_validation_lease_until`，成功不改人工禁用；Ops 失联兜底移除 `maybeClaimCValidation` 与试用领取。
- **R4-08**：`claimCommands` 生成唯一 `claim_token`；写命令单事务锁命令、路由、排序 B/C 健康行、配置版本并按 DB `now()` 复查全部约束；`set_source` 双节点原子提交；`finishCommand` 校验 `claim_token` + `lease_owner` + `lease_until > now()`。
- **R4-15**：Collector `/status` 增加 `instance_id`/`boot_id`；Ops 在校验通过后代写远端 B/C `ops_process`（A 接收时间，失败不续期）；Watchdog 使用稳定启动时间计算 120s 宽限并补齐部署模板 `FOOTBALL_PERIODIC_ENABLED`。
- **R4-16**：`isHangAttempt` 改按 `event.timeout === true`（不再拒绝 `result_class === 'failed'`）；`remote-client.ts` 全部路径先 `markEnd` 再 `finishLedger`，客户端 `AbortError` 显式标 `timedOut = true`；`main.ts` 补 `attempt_id` 稳定次排序。
- **R4-17**：`claimDeliveries` 按空闲槽逐条领取并生成 `lease_token`；发前复核事件阶段、令牌、租约；`finishDelivery` 校验 `lease_token` 与 `lease_until > now()`；重试以实际发送时间计算。
- **R4-22**：`delayed ↔ critical` 同事件按 `phase_seq` 升降级不调 `resolveEvent`；稳定分页扫全部直播并差集关闭离场事件；`settleTrial` 成功同事务关闭该节点 `node_isolated`。
- **R4-24**：`admin/app.js` 的 `quickOpsCommand` 与 `submitOpsCommand` 捕获 `adminSessionGeneration` 与 `opsCommandPollGeneration`，在途返回若代次变化直接丢弃。

### 5.5 Batch B4 · 备份恢复链闭环（R4-09、R4-10、R4-18、R4-19、R4-20）

- **R4-09 / R4-19**：修正 `verify.sh:380-427` 6 处 `:"schema".":pred_table"` 为 `:"schema".:"pred_table"` 等；时间线核验移至 `pg_ctl promote` 之前（或比对 `END_TIMELINE + 1`）；`wal-segment.mjs` 跳过 `#` 注释、取最后一行当直接父时间线并核验分叉前段连续；积分重算 `LEFT JOIN` 合并 `settlement_items` 与 `prediction_adjustment`。
- **R4-10**：DB 同事务保存完整 `published_index_json`（含三快照 ID）与 `index_export_pending`，启动优先补导出；新基线候选清单经定向 `verify.sh <target> <manifest_snap>` 通过后才晋升有效链；正常换基线继续增量旧链；`gap_can_clear` 加 `AND enabled = true AND target IN ('cn','overseas')`。
- **R4-18**：`upload.sh` 将 `segments`/`history_files` 写成 JSON 数组（`cleanup.sh` 兼容数组与旧字符串）；7 天循环遇空日 `continue` 不 `break`；`prune_target` 同步导出 `manifest_snapshot_id`、`verified_manifest_snapshot_id`、`previous_manifest_snapshot_id` 的传递快照保护。
- **R4-20**：补齐 `src/ops/main.ts` `evaluateBackupStatuses`，按 DB `now()` 同步目标启停/缺行、算 `recoverable_at` 年龄（>300s 预警、>900s 严重）、断链/缺基线立即严重、首次初始化标建立中。

### 5.6 Batch B5 · 真库与实跑门禁

按第 4 节完成全量真库 `.pg.test.ts`（含 `PredictionService.submit` 与 `confirmKickoff` 双连接屏障并发）、隔离 PG + restic 备份恢复实跑、`shellcheck`、`systemd-analyze verify` 与回滚演练留证后合并。

---

## 6. 当前开发进度快照（2026-12-16 08:58 · worktree `/root/.local/share/opencode/worktree/0dd671/fix-main-review`）

| 批次 | 涵盖条目 | 开发状态 | 独立审核状态 | 备注与基线 |
|---|---|---|---|---|
| **B0** | R4-21 + 兼容建表/列/索引 | **已完成** | **已通过** | 全表列/`NOT NULL`/`CHECK` 漂移检测、无会话 `DO` 锁保护、二次 `apply` 零 DDL、`collector_consumption_item` / `kickoff_followup_job` 及 B1～B4 兼容列均落盘；`typecheck`/`build`/`cloudfunction:build`/`vitest` 全绿 |
| **B1** | R4-01、R4-02、R4-03、R4-11 | **已完成** | **已通过** | 消费清单与锁内防重、7B 同事务证据头 + `kickoff_followup_job`、重放接入真实 `freeze` 与 `observed_at` 保留、`clock_timestamp()` 双检与 206 `deferred`、30 天清理均已过审；342/356 测试文件、4,997 条测试通过 |
| **B2** | R4-04、R4-05、R4-06、R4-12、R4-13、R4-14 | **已完成** | **已通过** | 复核检出的 4 P0 + 6 P1 + 3 P2（上游 304 判 `success`、多版本 `ops_key_binding` 取最新有效、`config_version_changed` 强制刷新与坏配置保旧、`getLatestRawConfig`、`recordFinish` 锁序、`Accept-Encoding: identity` 等）全部修复过审；342/356 测试文件、5,016 条测试通过 |
| **B3** | R4-07、R4-08、R4-15、R4-16、R4-17、R4-22、R4-24 | **已完成** | **已通过** | 7 项并发控制、远端观测、假死归因、投递租约、延迟升降级与 Admin 代次防串场全部通过（并在 B5 真库并发复验中补修 `AdminOpsService.submitCommand` 并发同 `command_id` `test_delivery` 误判 `RATE_LIMITED` 的竞态） |
| **B4** | R4-09、R4-10、R4-18、R4-19、R4-20 | **已完成** | **已通过** | 修复 `verify.sh` 6 处 `:"schema".":..."` 笔误、promote 后 `END_TIMELINE + 1` 时间线核验（PG17 实跑验证）、`LEFT JOIN prediction_adjustment` 积分重算与定向候选验证；`wal-segment.mjs` 跳过 `#` 注释、末行直接父时间线与 `fork-pair`；`status.mjs` + `upload.sh` 同事务保存 `base_snapshot_id`/`wal_snapshot_id`/`published_index_json`/`index_export_pending` 并补导出独立恢复索引；`wal.sh` `gap_can_clear` 限定已启用远端目标；`cleanup.sh` 7 天循环改 `continue`、兼容数组/旧字符串与传递保护；`ops/main.ts` `evaluateBackupStatuses` 补齐目标启停同步与 DB 时钟 300/900s RPO 分级 |
| **B5** | 真库 `.pg.test.ts` + 备份实跑 + 交付门禁 | **已完成** | **已通过** | 隔离 PG 17.12 + restic 0.18.0 + ShellCheck 0.10.0 全量实跑通过：**357/357 测试文件、5,115/5,115 条测试零跳过全绿**（含 14 个 `.pg.test.ts` 78 条用例及 `early-start-7b.pg.test.ts` 双连接屏障并发两种锁序）；`vps-db.mjs --apply && --validate` 零漂移（54 表/91 索引）；5 个备份脚本 `bash -n` 与严格 `shellcheck` 零告警；`systemd-analyze verify` 全单元 `exit=0`；4 种开关组合真实备份/恢复/清理及故障注入演练全部通过（详见下方脱敏留证）；临时容器已清理 |

### B5 脱敏实跑留证（2026-12-16 · 隔离 PG 17.12 + restic 0.18.0）

- **代码基线**：worktree `/root/.local/share/opencode/worktree/0dd671/fix-main-review`（基于 `2f8fcd7` + B0～B5 全部改动）
- **构建与全量测试**：`git diff --check`、`npm run typecheck`、`npm run build`、`npm run cloudfunction:build`、`FOOTBALL_TEST_DATABASE_URL=... npm test` 全部通过（**357 passed (357), 5,115 passed (5,115), 0 skipped**）
- **脚本与单元门禁**：`ops/backup/*.sh` 全部通过 `bash -n` 与严格 `shellcheck`（0 error / 0 warning / 0 info）；`ops/backup/*.service` 与 `*.timer` 通过 `systemd-analyze verify`（exit 0）
- **备份恢复实跑（4 种开关组合 + 故障注入）**：
  - `base_id`：`20261216T004910Z`（`wal_segment_size=16777216`，`timeline=1`，含 `users`/`predictions`/`settlement_items`/`prediction_adjustment` 实数校验）
  - **组合 1（`CN=false, C=false`）**：双远端 `upload`/`verify` 正常退出 0 并同步禁用态，本地基线与 WAL 标记 #1（`marker_id=4`）连续发布
  - **组合 2（`CN=true, C=false`）**：`cn` 完成基线/WAL/清单/索引上传与候选演练 + 正式恢复演练（`manifest=8262e312...`，`marker_id=4`，`rpo_s=15s/29s`，耗时 35s），`overseas` 跳过
  - **组合 3（`CN=false, C=true`）**：`overseas` 完成基线/WAL/清单/索引上传与候选演练 + 正式恢复演练（`manifest=b4f62c1f...`，`marker_id=4`，`rpo_s=54s/67s`，耗时 38s），`cn` 跳过
  - **组合 4（`CN=true, C=true`）**：新增 WAL 标记 #2（`marker_id=37`，`wal_end_lsn=0/2E0129C0`），双目标独立上传/恢复校验与 `cleanup.sh` 全部通过（耗时 55s）：
    - `cn`：`base_snap=9c39ba2a...`、`wal_snap=44a8e244...`、`manifest=verified=4b0d5c2d...`、`index_export_pending=false`、`rpo_s=58s`
    - `overseas`：`base_snap=1931149b...`、`wal_snap=a235e176...`、`manifest=verified=9a9452b9...`、`index_export_pending=false`、`rpo_s=68s`
  - **故障注入**：向 `overseas` 注入不可用仓库路径，`upload.sh overseas wal` 返回非零（`rc=1`）并记录 `last_error`，原已验证链 `9a9452b9...` 完整保留且 `cn` 零受影响

### 下一步（合并与上线）

所有 B0～B5 开发与验收门禁已全部满足，可在确认 `git status` 新增文件均纳入版本控制后，按第 4.5 节发布与回滚步骤提交并合并回 `main`。

## 第五轮功能复核（2026-12-16 · R5）

审核对象为 fix-main-review 的 2f8fcd7 加工作区全部开发改动。按 R4-01 至 R4-24 复查功能、逻辑和故障恢复。以下 10 项均待开发，建议暂缓合并。此前的通过记录保留，合并判断以本轮为准。P0 先解决结果丢失、错误写入和恢复链切换，P1 在合并前完成。

本轮对照工作区副本执行类型检查、构建、云函数构建和全量测试，357 个文件、5,115 个用例通过。另跑隔离 PostgreSQL 17 专项，14 个文件、78 个用例通过，两组有重叠。备份脚本通过 bash -n，本轮未重做 restic 恢复演练。R5-10 已直接调用合并函数复现，其余依据生产调用链和事务顺序判定。各项验收均为需新增的回归场景。

### R5-01 · P0 · 正常轮询结果在登记清单前被 Ops 判成历史残留

**位置** `src/provider/remote-client.ts:906–937`、`src/provider/collector-ledger.ts:2169–2186`、`src/application/collected-replay.ts:126–147`、`due-match-poll-run.ts:249–413`。

非空 due 响应入账时 manifest 为空，扫描立即可见。生产者还在请求其他比赛时，Ops 就能先标记 missing_due_manifest 并进入重排分支，之后才有机会走检查轮询租约的代码。此时生产者退出，已有响应将无法恢复。

- **实现** 派发前按实际查询分组，固定本次目标、原比赛依据和主备角色。recordFinish 同事务保存结果与目标清单。需要等备源决策的组标记为待决策，恢复时从已落库的主源继续。Ops 在处理缺清单、空结果和重排之前先取得原轮询锁，锁忙直接跳过。锁内重读状态，仅对确实无法恢复的旧数据执行一次降级。
- **验收** 真库暂停在首次 recordFinish 提交后，生产者持锁时运行 Ops，断言 replayable 和 next_poll_at 不变。分别恢复生产者、终止生产者并让租约到期，两条路径都应只消费一次。

### R5-02 · P0 · 后续请求耗尽前序结果的写入期限

**位置** `src/application/due-match-poll-run.ts:122,249–413`、`src/provider/remote-client.ts:2027–2030`、`src/provider/collector-ledger.ts:1415–1460,1540–1600`。

整轮默认预算 45 秒，普通任务默认上限 25 秒，从各自发起时计时。先串行取完全部观测再统一登记，后续请求会把早已成功的响应拖到过期。固定排序下，同一批比赛可能连续多轮没有进展。

- **实现** 沿用 R5-01 的分组，按组完成主备决策、登记和消费，再启动无关组。共享请求的所有目标在首次消费前一次固定。保留数据库实际时间校验，超时组保持 due，不延长过期结果寿命。
- **验收** 三个独立组分别耗时 2、13、13 秒，第一组应在第二组发起前提交，三组均成功。再让一组超过自身期限，只有该组不得写入。真库测试同步控制任务 deadline 与数据库时间。

### R5-03 · P0 · 同步重放绕过原任务的目标筛选和互斥

**位置** `src/application/provider-window-loader.ts:106–132`、`provider-fixture-loader.ts:200,283,323,366`、`provider-sync-job.ts:418–432,737–785`、`collected-replay.ts:157–237`。

初始清单包含原始响应全部 fixture。正常加载器会排除窗口外比赛等目标，跳过记录稍后才落库。重放用独立的 collected_replay 锁，直接把原始响应交给 applyFixtureBatch。若在筛选结果落库前扫描或崩溃，原任务排除的比赛也可能被写入。

- **实现** 重放与生产者共用 jobLockKey(jobType)，锁内重读未完成项并沿用续租和提交前校验。派发时持久化赛季、窗口、目标 ID 集合及来源用途。抽取共用筛选和去重函数，基于原上下文生成接受与跳过清单并原子保存，再只应用接受且 pending 的项。历史上下文不足时重新调度原任务，禁止整包直写。
- **验收** 同包 A 在窗口内、B 已映射但在窗口外。正常持锁扫描应跳过，筛选落库前宕机后重放只能写 A，B 为 skipped。再次扫描无新增业务写入。

### R5-04 · P0 · 主备观测重放时拆成两次独立判定

**位置** `src/application/due-match-poll-run.ts:330–372,1031–1133`。

主备分别记录 receipt，备源只带 fallback 标志。恢复按单条结果重建 observation，传给消费函数的 fallbackObservation 恒为空，无法重现在线路径的联合决策。主源缺失而备源有效时，先处理主源还可能单独推进失败计数或调度。

- **实现** 按轮询批次和 canonical_match_id 持久化主备关联，记录各自 request_id、attempt_id、角色及未请求、空、失败或成功状态。恢复按组加载，按固定顺序锁定关联记录，调用与在线相同的双观测判定。比赛变更与关联项完成状态同事务提交。缺少尚未完成的备源时按原预算继续，已超期则重排，禁止把备源提升为主源。
- **验收** 主源无目标、备源有效，以及两源比分冲突两组数据，分别正序、逆序和重复扫描。对比正常执行的比分、来源、失败计数及 next_poll_at，结果一致且只推进一次。

### R5-05 · P1 · 已消费的查询缓存会吞掉后来到期的比赛

**位置** `src/shared/collector-contract.ts:437–453`、`src/provider/collector-ledger.ts:642–730,1437`、`src/application/due-match-poll-run.ts:330–372,765–790`。

同一查询缓存有效期内，第一次只处理 A，第二次 B 才到期。命中 applied 时跳过清单登记，pConsumed 或 fConsumed 直接为真，即使 B 从未有消费记录也会跳过。

- **实现** 区分查询结果复用和业务消费。按原结果、消费方、任务类型、赛季、规范比赛 ID 查明细，仅对应项已 applied 或 skipped 才跳过。未覆盖的目标建立独立消费批次并复用仍有效的原始观测，保持 observed_at 不变，不重新打开旧批次。缓存失效时重新派发。
- **验收** 同一分钟同查询先 A 后 A+B，断言上游只调用一次，A、B 各应用一次。再覆盖不同消费方命中同一查询，互不代为完成。

### R5-06 · P1 · 到期清理与正常提交逆序锁表导致死锁

**位置** `src/provider/collector-ledger.ts:1183–1204,1415–1437,2434–2499`。

正常登记先锁 task 再锁 result，完成请求先锁 task 再更新 attempt。两条清理路径分别先更新 result 或 attempt 再更新 task。到期边界并发时，两个事务可以互相等待，数据库必须中止其中一个。

- **实现** 清理先按 request_id 排序分批对 task 执行 FOR UPDATE SKIP LOCKED，仅处理本批已锁任务。锁后复查状态、期限、active_attempt 和分页保留条件，再按正常路径顺序更新子记录与任务。跳过行留给下一轮。
- **验收** 两个 PG 连接分别模拟登记与清理、完成与清理。暂停在业务事务取得 task 锁后，清理应能处理另一任务并返回。释放后再扫，断言无 40P01、无重复结算，任务与子记录状态一致。

### R5-07 · P1 · 提前开赛任务已解除限制却永久漏发取消通知

**位置** `src/application/actual-start-ops.ts:99–141`、`src/ops/store.ts:3085–3162`。

clear 已提交后若事件创建失败，下次执行会走 already_clear 并直接完成，邮件和 Telegram 都没有待投递记录。调整已提交后重试，还可能只统计本次新增取消数。

- **实现** 按比赛和 evidence_version 在调整事务保存累计取消数与受影响用户。重建成功后用同一数据库事务校验证据版本和任务所有者、写唯一事件及各渠道投递、置 clear 并完成任务。事件去重键包含证据版本。旧任务 already_clear 时按同版本调整记录补齐缺失投递，过期版本不补发。
- **验收** 分别在调整提交后、创建事件时、完成提交后模拟失败并重试。原取消 3 人时摘要始终为 3，每渠道一条，已有投递不重置，新证据不受旧任务影响。

### R5-08 · P0 · 未演练的候选基线仍可晋升

**位置** `ops/backup/football-backup-upload.sh:513–534`、`football-backup-status.mjs:132–205,232`。

脚本不存在、恢复目录为空或 BACKUP_SKIP_CANDIDATE_VERIFY=true 时会绕过演练并继续发布。状态层只据验证字段决定是否更新验证时间，未阻止切换 base。此时有效索引指向未经验证的新链。

- **实现** 首次发布和跨 base 晋升均要求定向恢复成功。缺少前置条件或跳过演练时只能保留候选。状态层锁定当前行后对切换执行校验，要求本次目标、base、manifest 与成功演练记录一致且 verified_at 有值，否则拒绝发布。普通同基线 WAL 更新沿用现有规则。
- **验收** 分别模拟脚本缺失、目录为空、跳过、演练失败、验证清单不匹配。均不得晋升、轮换 previous 或覆盖索引。匹配验证完成后只晋升一次。

### R5-09 · P1 · 候选反复验证失败会停止旧链增量更新

**位置** `ops/backup/football-backup-upload.sh:344–380,513–522`。

只要候选快照存在就优先进入候选分支，验证失败直接退出。下次仍选择同一候选。即使旧链连续、旧基线可用，恢复点也会一直停在切换前。

- **实现** 将候选验证与旧链增量发布拆成两个可独立完成的步骤。候选未通过时保留候选错误并退避重试。无 gap、旧基线及索引一致、时间线和 WAL 连续时，用旧基线重新生成并发布本轮清单。不得复用候选清单或用旧链成功清除候选错误。断链时保持告警并停止旧链推进。
- **验收** 连续三个新 marker 让候选演练失败，旧链 marker 应逐轮前进且候选告警持续。恢复验证后用更新的 marker 完成切换。另测存在 gap 时旧链不前进。

### R5-10 · P1 · 响应时间前进仍能覆盖较新的比分版本

**位置** `miniprogram/utils/match-snapshot.js:59–93`、`pages/matches/matches.js:348–349`、`pages/match-detail/match-detail.js:474–475`。

直接调用 mergeMatchSnapshot 复现。同场直播有效观测时间保持 10:00，server_now 从 10:01 前进到 10:02，live_score_updated_at 从 10:00 倒退到 09:59，主队比分从 2 变成 1。当前返回 1，两个页面都会接受旧比分。

- **实现** 在共享判定中增加同场非终态比分版本比较。两侧版本均有效且新值更小时判定倒退，保留整组观测和原时钟偏移，资格、封盘和取消提示继续独立更新。保留明确较新版本正式纠错及合法终态规则。列表和详情共用同一判定。
- **验收** 上述输入在两页都应保留 2，提示正常更新。再传 10:03 版本的正式纠错为 1，应接受。补测合法终态及换场缓存隔离。

## 第六轮独立功能复核（2026-12-17 · R6）

范围为 fix-main-review 工作区 R5-01 至 R5-10 的实现及调用链。初次复核识别 5 项生产问题和 1 项验收问题。经 P0 修复、后续独立代码复核及本轮 P1 补齐，R6-01 至 R6-06 均已在当前 worktree 完成并验证。各项结论和验证记录如下。

| 编号 | 级别 | 最新状态 | 实现和验证摘要 |
|---|---|---|---|
| R6-01 | P0 | 已修复并验证 | 恢复任务独立于原请求期限，覆盖生产者崩溃、同步租约续期、版本变化和过期 payload；通过真 PG 恢复验收。 |
| R6-02 | P0 | 已修复并验证 | 逐级备源只处理未命中目标并固定已命中来源；覆盖两次落账中断、正逆序恢复、首源全未命中及孤立 fallback。 |
| R6-03 | P1 | 已修复并验证 | 缓存按 consumer、job_type、season_id 隔离，未知值严格相等，轮询和观察器缓存键包含赛季；覆盖跨任务、跨赛季及重试。 |
| R6-04 | P1 | 已修复并验证 | 回执和子批次保存筛选上下文，恢复仅处理子批次清单中仍为 pending 且通过筛选的目标；覆盖单项、批量及中断恢复。 |
| R6-05 | P0 | 已修复并验证 | due 缓存子批次、恢复任务和主备关联在同一事务提交；真 PG 覆盖另一连接可见性和关联失败回滚。 |
| R6-06 | P1 | 已修复并验证 | 真库验收使用与业务时钟一致的截止时钟及稳定 UTC 查询日，并保留跨日应产生独立请求的断言。 |

当前 R6 无待修复项。

### R6-01 · P0 · 已修复并验证 · 生产者崩溃后，原锁到期前结果已被清理（R5-01、03）

**位置** `src/application/due-match-poll.ts:7,39–49`、`provider-sync-job.ts:421–424`、`src/domain/config.ts:54`、`src/provider/remote-client.ts:1047,2105`、`collector-ledger.ts:2607–2647,3422–3510`、`src/application/collected-replay.ts:158–161`。

轮询租约 90 秒，同步租约 10 分钟，普通请求默认 25 秒。生产者在入账后立即崩溃，Ops 先清理再争锁。即使 payload 的 expires_at 尚未到达，task.deadline 一过，结果就被置 expired 并退出重放扫描。原 PG 用例 2018–2070 行强制提前释放锁，重放时间仍用 baseNow。在临时副本把重放时刻改为 baseNow + 91 秒，原用例 60 秒的任务已过期，replayed 实测为 0，预期 1。

- **实现** 保持原请求 deadline 及在线写入超时规则。为已按时入账且仍有待消费项的结果单独持久化恢复任务，和 recordFinish 同事务提交，记录原业务锁键、生产者租约代次、原观测时间及 payload 有效期。过期清理保留恢复任务和所需关联数据。Ops 取得同一业务锁后锁行复查原代次、消费状态和当前比赛版本。仅生产者丢失且数据仍有效时创建独立恢复批次，沿用原消费幂等键和 observed_at，截止时间取当前时间加任务预算与原 expires_at 的较早值。禁止复活已超时的原任务。正常结束的超时组显式关闭恢复任务并重排。
- **同步锁口径** 10 分钟租约可能覆盖整个 payload 寿命。对采集同步执行者使用 90 秒可续租租约，每 30 秒续租，生产和重放共用；同步日志的超时判断同步调整，提交校验当前 owner 和代次。数据已过期、版本变更或缺必要关联时仅重排一次，禁止补写过时比分。
- **验收** PG 分别跑 due 和 fixture_sync，T+2 秒入账后断开生产者且不主动释放锁。T+30 秒清理不得丢恢复任务，T+91 秒接管只提交一次。另测活生产者持续续租、正常超时、恢复前已有较新观测、payload 失效，均不得重复或倒退写入。

### R6-02 · P0 · 已修复并验证 · 多备源逐级查找会覆盖已命中比赛的来源（R5-04）

**位置** `src/application/due-match-poll-run.ts:341–374,773–812,1484–1504,1568–1584`、`due-match-observer.ts:320–376`、`src/provider/remote-client.ts:928–986`、`collector-ledger.ts:2995–3002`。

A、B 同组都需要备源。备源一含 A 不含 B，查 B 时继续请求备源二。每个物理请求都带全组 fallbackTargets，第二次 recordFinish 对 A、B 一并覆盖 fallback_request_id。正常消费仍持有 A 的第一份观测，重放却只看到第二份。第一份若失去全部关联，还能进入无配对分支，作为 observation 单独执行。即便只有一场，第一源未命中、第二源命中也会留下第一份孤立回执。

- **实现** 每个候选来源保留独立回执与每场查找状态。请求下一级时仅带仍未命中的目标，按配置优先级逐场确定最终来源。命中即固定，后续来源不能覆盖。每次分类在同事务保存选中关联、未命中项 skipped 及下一待查来源。查找中断后从已落库回执继续分类。标有 fallback 但无配对的清单禁止进入单源消费，能够按原批次重建则重建，否则重排并结束该项。
- **验收** 第一源仅有 A，第二源含 B 和比分冲突的 A。分别在两次落账后中断，按正序和逆序扫描，A 始终使用第一源，B 使用第二源。每场只推进一次，所有未选项均终结，无孤立 pending。补测第一源全未命中及第二源失败。

### R6-03 · P1 · 已修复并验证 · 已收集但尚未全部应用的缓存会混用任务和赛季（R5-05）

**位置** `src/application/provider-fixture-sync.ts:742–785,982–1010`、`due-match-poll-run.ts:525–528,650–695`、`due-match-observer.ts:186–210,392–416`、`src/provider/collector-ledger.ts:1692–1698,2679–2752`。

结果仍为 collected 时，同一 consumer 换 job_type 或 season_id 不会触发独立批次。已完成目标查询虽然区分了任务，但重新登记冲突键只有 request、attempt、consumer、target，冲突更新会改写原任务和赛季，保留原 applied/skipped 状态。新任务可能直接跳过，旧任务也失去正确归属。轮询分组与内存缓存还省略了实际发给上游的赛季。

- **实现** 统一批量、单项和 due 的复用判定。按 consumer、job_type、season_id 分组，任一维不等即建立独立子批次。未知值只与未知值相等。完成集合按组保存，禁止跨赛季合并裸 target_id。登记冲突不得改写归属字段。轮询分组和两处观察器缓存共用包含来源、联赛、赛季及日期范围的查询键。
- **验收** 原批次 A 已完成、B 待处理，另一 job_type 复用 A，必须单独执行一次，原 A 归属及 B 状态不变。再测同日同联赛不同赛季、旧记录缺赛季、重复扫描，断言实际请求参数和消费明细。

### R6-04 · P1 · 已修复并验证 · 同步缓存子批次缺筛选上下文，重放会丢弃或扩大范围（R5-03、05）

**位置** `src/application/provider-sync-job.ts:486–511`、`provider-window-loader.ts:134–160`、`provider-fixture-loader.ts:168–192`、`provider-fixture-sync.ts:796–849,1033–1042`、`collected-replay.ts:325–424`、`src/provider/collector-ledger.ts:2837–2849`。

加载器只在发请求的子上下文中设置 syncContext。消费时已经回到缺少该字段的外层上下文，批量路径读到 null，单项路径没有传入。子批次复制整个源 payload，宕机后因 missing_sync_context 被放弃。仅补上下文也不够，重放从整包重新筛选并接受状态未登记的目标，可能把原本排除的已消费项重新加入。

- **实现** 加载器将本次业务筛选上下文随回执及批次项显式传递，单项与批量均在创建子批次时原子保存。子批次以创建时的目标清单为上限，恢复只取清单内 pending 与当前筛选通过项的交集。已失效的原目标记 skipped，清单外目标和不存在的状态不得补登记。原始未分类批次仍按 R5-03 分类。
- **验收** 源包有 A、B、C，A 已完成，C 窗口外，子批次只有 B。创建后立即中断，重放恰好写 B 一次，无 missing_sync_context，A、C 不新增消费记录。分别覆盖批量及单项入口。

### R6-05 · P0 · 已修复并验证 · 轮询缓存子结果与主备关联分两次提交（R5-01、04、05）

**位置** `src/provider/collector-ledger.ts:2821–2936`、`src/application/due-match-poll-run.ts:695–815,1484–1519,1568–1584`。

createCachedConsumptionBatch 提交可重放的 task、result 和明细后，调用方才另行 upsertDuePollPairs。期间崩溃会留下带 poll_batch_id 和 role、却查不到配对的子结果。主源会跳过待查备源决策，备源会进入单源分支。此窗口即使仅配置一个备源也存在。

- **实现** 创建 due 子批次时在同一事务调用 upsertDuePollPairsInTx，写入本角色的有效回执、原观测时间、目标及待决策状态。若另一侧尚未就绪，明确保留待决策状态，不能直接置 awaiting_fallback=false。复用 R6-02 的重放入口约束，任何带批次标记的孤立结果均不得走历史单源逻辑。
- **验收** 分别在缓存主源、缓存备源子批次提交后立即中断。另一连接应同时看到结果和对应角色关联。恢复后与在线路径逐项对比比分、来源、失败计数和 next_poll_at。关联写失败时整笔回滚。

### R6-06 · P1 · 已修复并验证 · 真库缓存验收依赖执行时间（R5-05）

**位置** `src/infrastructure/dual-collector-ops.pg.test.ts:1943–1944,2205–2280`。

北京时间 08:17 运行原用例，第 2280 行上游调用次数实测 2，期望 1。比赛开球时间为 baseNow 减 30 分钟，轮询按开球 UTC 日查询，后续同步却按 baseNow 的 UTC 日查询。每天 UTC 00:00–00:29 这两次查询跨日，调用两次符合生产逻辑。另有时钟偏差，baseNow 固定在当前分钟第 5 秒，分钟后段可能在首次提交时就超过数据库真实时间校验的 25 秒期限。临时副本统一查询日并把测试起点移至下一分钟第 5 秒后专项通过。

- **实现** 缓存用例读取数据库当前时间，取下一 UTC 分钟第 5 秒为模拟任务起点，第二次调用固定加 10 秒，客户端时钟与 serverNow 同步推进。两次查询统一从 kickoffAt 生成 UTC 日期。单独构造跨 UTC 日的两个不同查询，明确期望两次上游调用。不要放宽生产缓存键或数据库过期校验。
- **验收** 覆盖 UTC 00:15、任意分钟第 55 秒及常规时段。同查询一次、不同日期两次，分别核对实际请求日期和 A、B 的消费结果。

### 本轮完成与验证记录（2026-12-17）

R6-01 至 R6-06 已全部在当前 worktree 实现。R6-03、R6-04 的补充修复覆盖了任务类型和赛季隔离、筛选上下文传递，以及恢复时对子批次 pending 清单的限制。R6-06 的真库测试时钟与模拟业务时钟保持一致。

- TypeScript 类型检查通过，`npm run typecheck`。
- 构建通过，`npm run build`。
- PostgreSQL 17 真库验收通过，`src/infrastructure/dual-collector-ops.pg.test.ts` 的 32 项测试全部通过。
- 全量测试通过，360 个测试文件、5153 项测试全部通过。
- `git diff --check` 通过。

以上结果来自 `/tmp` 隔离副本，测试副本与本轮改动的 10 个源文件逐一比对一致。改动仍位于 `fix-main-review` worktree，尚未提交。