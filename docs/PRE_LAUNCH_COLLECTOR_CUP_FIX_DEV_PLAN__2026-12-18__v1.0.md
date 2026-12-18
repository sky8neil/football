# 双机预上线杯赛采集失败与发布检查恢复开发方案 v1.0

2026-12-18 · 待开发 · 基线 main @ fa252c9 · 故障构建 20261218-fa252c9

A 为 ali2c2g，运行主业务、worker、periodic、watchdog。B 为 dmit，运行 collector 与 relay。时间线统一使用 UTC。

## 1. 交付范围与结论

本次交付包括 P0-01 至 P0-04、回归测试和双机验证。先修复 BSD 杯赛当前赛季生成空引用的问题，再核实实际请求身份与异常消退情况。沿用 protocol 1，复用已有的 `query.season_id`。不新增数据库字段、迁移或数据修复脚本。保留现有来源角色、预算限制、响应身份校验、任务失败语义和发布门禁。

P1 三项分别取证。只有确认具体触发条件后才修改调度或路由。若复验仍有失败任务、错误赛季、错误节点调用或发布检查失败，暂停上线，记录独立阻塞项。

### 1.1 证据及可信范围

原始资料目录为 `/home/football-errorlogs/20261218-fa252c9/`。先读 README.md，再看下表。README 的采样截止时间早于部分实际文件的最后记录，统计时标明文件、构建和起止时间。

| 依据 | 已确认 | 不能由此推出 |
|---|---|---|
| B/var/log/football/collector/ | 所查文件有 42 条 INVALID_REQUEST。抽样为 stage=request、400、elapsed_ms=0、fd/fixtures | 42 条的真实 provider、job、路径、非法字段完全相同 |
| A/var/log/football/worker/ | 反复出现 due_match_poll_observe_failed。13:14:01 同一轮附近仍有成功摘要 | 单次观察失败必然导致 tick 退出 1。观察事件数也不能当作 HTTP 请求数 |
| db/context.txt | 12:50、12:53、12:57、13:10、13:13 的 post_finish_verify 失败。13:01:02.929 的 fa_cup、efl_cup future_schedule 失败，均出现 N_INVALID_ENVELOPE | 每条无 league 的赛后核验都属于杯赛 |
| A/var/log/football/periodic/、A/systemd-status.txt | 13:02:02.002 periodic_failed，耗时 59073 ms，PERIODIC_NONZERO，exit 1。随后 watchdog 报 periodic_exec_failed | 该轮只有一个失败原因 |
| A/main-release-check.txt | periodic、watchdog 均 exec_failed，另有 periodic build_evidence_missing | 清除 systemd failed 标志即可恢复 |
| README.md、db/context.txt | README 报告约 22 场过期 scheduled。快照开头另列两场 12 月 5、6 日 finished/waiting 的足总杯 | 两组比赛相同，或生产库也有这些记录 |

### 1.2 可复现缺陷与故障路径

1. [赛事配置](../src/domain/config.ts) 中六杯赛的 BSD 联赛引用有效，BSD 赛季引用与通用赛季引用均为 null。[来源定义](../src/provider/sources.ts) 将六杯赛列在 BSD 下，fd 默认列表没有这些杯赛。不能依据旧日志给 fd 补映射或改用母联赛 ID。
2. `targetProviderSeasonRef()` 对配置赛季直接回退到空串。[registry](../src/provider/registry.ts) 将它写入请求，[RemoteAdapter](../src/provider/remote-client.ts) 原样序列化。[共享校验器](../src/shared/collector-contract.ts) 拒绝空的 `query.league.season_ref`。基线本地用协议样例替换六杯赛引用均复现该字段 required，改为 2026 均通过请求校验。该实验未调用供应商。
3. [collector/service.ts](../src/collector/service.ts) 在 validateCollectorRequest 失败时硬编码 fallback 为 fd/fixtures，日志和错误响应都可能带错身份。A 对 BSD 请求收到 fd 响应会因 provider 不匹配报 N_INVALID_ENVELOPE。另有独立的用量冲突。errorResult 默认 execution=none、calls=null，A 在 collector-contract.ts 的响应一致性检查中要求 none 必须搭配 0。即使真实来源恰好为 fd，身份匹配也会失败于用量检查。两条路径均能解释现象，原始日志缺请求体，需通过第 4 节关联测试确认。不得将全部 N_INVALID_ENVELOPE 重新分类。
4. [due-match-observer.ts](../src/application/due-match-observer.ts) 捕获异常后返回 primary_failure=http_error。同联赛同日可能复用失败的 Promise。区分观察事件、远端 attempt、同步任务、进程退出四种计数。按任务聚合结果定位失败 tick，保留真实失败。
5. [BSD 适配器](../src/provider/bsd-adapter.ts) 的 seasonUtcBounds 依赖 target_season_id 判断跨年。仅传四位年份可能查成自然年。这是代码检查发现的独立正确性风险，不能仅以 400 消失验收。

## 2. P0 开发规格

### P0-01 统一 A 端联赛与赛季引用

修改 src/domain/config.ts、src/provider/sources.ts、src/provider/registry.ts。先补失败测试，再改公共解析函数。禁止在 worker、periodic 或单个赛事分支分别拼装年份。

| league_id | fa_cup | efl_cup | copa_del_rey | coppa_italia | dfb_pokal | coupe_de_france |
|---|---|---|---|---|---|---|
| 默认 BSD source_league_ref | 39 | 40 | 41 | 42 | 43 | 44 |

1. 先按现有选源规则及环境覆盖解析有效映射。使用内部 league_id/leagueKey 区分杯赛，禁止用多项杯赛共用的 api_football_league_id=0 作为唯一键。未配置来源不加入候选。显式指定不支持的来源时返回配置错误，不能发出无效请求、改查母联赛或伪造空结果。
2. 目标赛季优先使用任务或比赛携带的 seasonId。沿用 registry 对跨年联赛四位年份的展开逻辑。只有未指定目标的当前赛季任务才按 serverNow 和 activeLeagueSeason 推导。历史、补采、下一赛季不得改成机器当前年。
3. 在 targetProviderSeasonRef 内保留既有赛季合法性校验。BSD 配置赛季按顺序取首个 trim 后非空的 provider_season_refs.bsd、source_season_ref、目标起始年字符串。最后一项只用于具备有效 BSD 映射的赛事。非配置赛季按目标起始年生成，不复用当前赛季引用。其余来源维持原格式，特别覆盖 of 的跨年短年份。不得为 fd 的空映射生成可用能力。
4. 统一默认来源初始化与实际发请求时的推导。默认配置用配置赛季，运行期按目标重新计算。检查 registry 的 fetchQuery 主选及 fallback、显式来源、球队、单场核验、缓存及回执元数据。转入备用来源时按备用来源重新解析。不得将 selected.league 的空默认值覆盖已解析的 requestLeague。
5. 输出给适配器的示例为 league_id=fa_cup、source_league_ref="39"、season_ref="2026"、target_season_id="2026_2027"。映射表用于回归断言，运行时代码读取配置。

### P0-02 保留完整赛季，统一 A/B 协议

唯一线上字段为已有的 **query.season_id**。内部 ProviderAdapterLeague.target_season_id 只在适配器边界转换。不新增 query.league.target_season_id，不重复传两套完整赛季字段。下面是足总杯全赛季请求的 query 片段。

```json
{
  "league": {
    "league_id": "fa_cup",
    "source_league_ref": "39",
    "season_ref": "2026"
  },
  "season_id": "2026_2027",
  "mode": "season"
}
```

- **A 序列化**。在 remote-client.ts 提取共用 league 查询构造函数。BSD 带 league 的请求传完整目标赛季，覆盖 season、range、teams、fetchFixtureById 和独立 search 构造路径。保留原 job、路由、event_id、type、name、from/to。分页、重试、换节点不得重算赛季。live 仍须提供 league，champion 继续使用原有顶层查询字段。
- **共享校验**。在 collector-contract.ts 复用纯函数校验 BSD league 查询。跨年赛事只接受 YYYY_YYYY 且结束年为起始年加一，自然年赛事只接受 YYYY。按赛事配置判断类型。显式 season_id 与根据目标赛季解析的 BSD season_ref 必须一致。空白引用、非法格式、冲突均返回具体字段路径。保留原 range 日期格式和顺序检查。不得全局要求其他来源的赛季引用为四位数字。
- **旧 A 兼容**。仅当 season_id 缺省时，B 根据已知赛事类型和合法四位 season_ref 还原目标。足总杯 2025 还原为 2025_2026，中超 2026 保持 2026。缺少引用、无法安全推导或显式值错误时返回 400 INVALID_REQUEST，禁止用当前时间猜测。旧 A 原有空串请求仍会失败，需完成 A 升级。
- **B 执行**。在 collector/service.ts 将已校验的 league 与目标赛季转换为新的 ProviderAdapterLeague，替换各分支直接类型断言。保持原始签名请求不变。season 调用按 UTC 边界，2026_2027 应覆盖 2026-07-01 至 2027-06-30，2026 自然年覆盖 2026-01-01 至 2026-12-31。range 仍按显式日期分日，不能扩展为整季。
- **任务一致性**。检查 inferSeasonIdFromQuery、emptyQueryFromRequest、缓存、去重、游标和回放。已有 query.season_id 优先用于任务归属。验证不同目标赛季不会复用数据，同一目标的新旧表示等价。现有空结果键已包含 season_ref，若已足够区分则保留键格式，避免破坏存量回放。不得重写已签名请求或历史任务。

### P0-03 在 A 拦截无效查询并保护预算

1. 在 RemoteAdapter.send 入口、resolveRoute 和 beforeRequest 之前执行共享查询校验。独立 search 等绕过 send 的入口同样调用。只校验实际已知的 provider、job、query，不伪造 UUID 或 key_ref 来满足完整请求校验。
2. 本地失败统一使用现有 ProviderDataError，保留外层 PROVIDER_DATA_ERROR，消息使用稳定前缀 `INVALID_COLLECTOR_QUERY` 加白名单字段路径。同步日志可区分配置错误、上游错误和响应身份错误。对于该确定性错误，不触发同参数重试、切节点或节点熔断。检查 registry 的错误分类及 catch 分支。
3. 查询预检失败应无 HTTP、无新增远端 attempt、无预算扣减。对更外层已创建的业务任务保留失败记录，不能遗留 running。完整请求组装后仍校验最终 envelope。若已经预留且确认未发送，按现有所有权路径结算一次 execution=none、calls=0，避免 send 与 collect 双重释放。已发送且结果未知时保持原有保守结算。
4. 记录 source_id、job、league_id、season_id、校验字段和已存在的关联 ID。检查 src/shared/service-logging.ts 的字段过滤及实际落盘输出。不得记录请求体、认证头、密钥、签名或任意原始错误文本。

### P0-04 修复 B 的拒绝响应与诊断

1. 在 service.ts 的 !validated.ok 分支从原始对象独立提取身份。仅接受共享枚举内的 provider、job 和合法 UUID v4 的 request_id、attempt_id。node 取本机配置。合法字段逐项保留，不能因一项非法丢弃其他合法字段。错误分支不调适配器。
2. 若身份本身非法，保留协议允许的兜底值以构造响应，日志显式标识使用兜底的字段。统计真实来源时排除这些占位值。禁止直接反射未验证内容。身份无法匹配时 A 仍应拒绝响应。
3. 查询校验失败返回 HTTP 400、ok=false、INVALID_REQUEST、stage=request、execution=none、calls=0。在 errorResult 中先算出最终 execution，对 none 且未提供 calls 的分支默认填 0。逐一审查调用点，仅在确定未执行时使用 none，未知用量保留 unknown 和 null，不得把已执行调用抹零。合法 BSD 身份可通过 A 的响应一致性检查，错误详情保留 INVALID_REQUEST，不应变成 N_INVALID_ENVELOPE。核对 A 对有效 400 的错误映射，不强行改成成功或空数组。
4. collector_request 增加 invalid_fields 与 identity_fallback_fields，约定为去重、排序、逗号分隔的白名单路径字符串，最多 8 项。未识别路径归并为 unknown，避免未知字段名携带敏感值。无兜底时省略后者。同步调整日志白名单、长度约束和脱敏测试，断言最终 JSON 日志。

## 3. P1 独立排查

| 项目 | 取证与处置 | 关闭条件 |
|---|---|---|
| 反复到期 | 对同一 match_id 追踪选取、观察、调度、事务提交和回放，记录旧值、新值、原因与时间。检查 due-match-poll-run.ts 的 rescheduleDueMatchOnOnlineTimeout、rescheduleDueMatchToNow 及 collected-replay.ts。区分原时间始终过期和反复写 now | 用固定时钟连续执行两轮。若证实覆盖有效退避，仅修复对应写入分支，事务内复核状态，保留超时恢复、人工重试和结算语义 |
| C 节点 | 12:50 near_match 出现 collector node unavailable: C。按当时配置版本、任务创建时间、节点选择和重试轨迹区分旧任务与当前选路。模拟 B 不可用 | A+B 配置不产生新的 C 请求。B 不可用时按既有策略失败或延期，不绕过限制 |
| 预算 | 分开统计 minute_limit 和中超 reserved calls exhausted。按来源、有效窗口、分页及预留/实际调用核账，排查重复预留及未释放 | 本地拒绝消耗为零，正常分页与结算一致，延期任务在可用窗口恢复。不得直接提高配额 |

特别注意，基线 [stale-scheduled-sweep.ts](../src/application/stale-scheduled-sweep.ts) 只处理开球已超过 7 天且符合条件的 scheduled，写入 cancelled、missed、next_poll_at=null。12 月 15 至 17 日的比赛在 18 日不满足该阈值。禁止依据 README 推测直接改此处或批量清空 next_poll_at。

## 4. 测试与交付证据

优先在现有测试文件扩展。使用固定时钟、模拟供应商和隔离测试库，禁止把测试命令指向预上线或生产数据库。每项提交记录修复前失败断言、修复后结果及未运行原因。

| 编号 | 位置 | 输入及必须断言 |
|---|---|---|
| T01 | domain/config、provider/registry.test.ts | 六杯赛参数化，当前、上一、下一赛季分别为 2026、2025、2027 起始年。覆盖 null、空白、显式非空引用、环境覆盖、无 fd 能力、母联赛同开、of 特殊格式 |
| T02 | shared/collector-contract.test.ts | 基于 COLLECTOR_REQUEST_SAMPLE 设 provider=bsd、job=fixtures 并保留合法 range。旧空引用精确命中 query.league.season_ref。覆盖合法新旧请求、2026_2028、年份冲突、空白、反向日期及 champion |
| T03 | provider/remote-client.test.ts | 捕获真实序列化 body，核对完整赛季、联赛 ID、日期、verify 单场和分页。非法请求断言 beforeRequest、网络、节点失败计数均为零。预留后失败断言只结算一次 |
| T04 | collector/collector.test.ts、provider/bsd-adapter.test.ts | 发送新旧请求到 B，模拟上游并断言实际查询日期，覆盖 6 月 30 日、7 月 1 日、跨年春季及中超自然年。range 不越界 |
| T05 | collector/collector-logging.test.ts、provider/remote-client.test.ts | 绕过 A 预检直接向 B 注入 BSD verify 空引用。合法 ID 原样返回，A 验证错误响应身份一致并读到 INVALID_REQUEST。单独以 fd 同身份测试 none+null 被拒、none+0 通过。另造错误 provider、attempt_id 和非法身份，校验拒绝及兜底标记。检查日志无敏感值 |
| T06 | application、runtime、jobs/tick.test.ts | 覆盖 due poll、post_finish_verify、stale_recovery、future_schedule、full_schedule_verify。分别构造过期 scheduled、finished/waiting、无历史积压三组。校验赛季归属、状态推进、无重复应用，单独模拟真实失败验证退出码仍为 1 |
| T07 | 双机集成、scripts/main-release-check.test.mjs | 同一请求串联 A 序列化、B 校验、模拟 BSD、A 回执和应用。另测缺失证据仍 FAIL，成功心跳写入当前 build 后检查通过。验证 B 不可用时无 C 请求 |

在仓库根目录执行，完整集成测试使用仓库规定的隔离环境。

```bash
npm run typecheck
npm test -- src/shared/collector-contract.test.ts src/provider/registry.test.ts src/provider/remote-client.test.ts src/provider/bsd-adapter.test.ts src/collector/collector.test.ts src/collector/collector-logging.test.ts src/jobs/tick.test.ts scripts/main-release-check.test.mjs --maxWorkers=1 --minWorkers=1
npm test -- --maxWorkers=3 --minWorkers=1
npm run test:integration
npm run build
```

## 5. 环境隔离、发布和回滚

1. **分别建基线**。预上线 A、预上线 B、实际生产环境分别记录主机、角色、构建、配置版本、实际连接的库名与 schema、采样 UTC 时间。只读确认各节点拥有的表和日志，不能假设 B 有 A 的业务表。A 的 production 模式不代表连接实际生产数据。不得复制库、覆盖映射、迁移任务、重置配额或复用快照中的 UUID。
2. **只读盘点**。在拥有业务表的库按 league_id、season_id、状态分别统计到期 scheduled、finished/waiting、失败和延期同步任务。按 provider、job、state 汇总采集任务，记录未终结任务年龄。B 记录请求阶段、真实来源、错误码和实际调用。无历史样本时使用隔离测试夹具，禁止向生产插入故障数据。
3. **分步发布**。按[双机部署手册](DUAL_COLLECTOR_DEPLOY_RUNBOOK__v1.0.md)保存旧版本和配置，构建新版本。先升级 B，验证健康、旧合法请求、错误身份和赛季范围，再升级 A。禁止新 A 搭配未验证的旧 B 执行全赛季同步。检查两端运行中的 build，避免旧进程日志混入。
4. **恢复任务**。观察多个 worker tick，确认有真实杯赛任务通过 B 并在 A 应用或有可解释的业务结果。确认 periodic 未运行且无重复触发后，通过既有 systemd 单元执行一轮或等待定时器。检查退出码、任务明细和心跳。由 src/jobs/tick.ts 正常生成 periodic_completed 与当前构建的 last-success.json，核对 instance_id。不得手写证据、修改门禁或仅 reset-failed。
5. **复验**。等待 watchdog 连续至少两个周期成功，使用实际部署的 production 参数重跑 scripts/main-release-check.mjs。至少观察一个完整 periodic 调度间隔及下一轮定时执行。按新 build 和观察窗口统计，附脱敏 request_id/attempt_id、任务结果、上游日期范围、前后计数及检查报告。用本环境基线对比，不要求两库行数相等。
6. **回滚**。出现跨季污染、身份校验退化、重复应用、预算泄漏或持续非零退出时停止放量。先回退 A，再按兼容性决定是否回退 B。旧版本可能重现故障，保持发布阻断。若已有错误写入，按回执圈定受影响任务和比赛，单独审核补偿方案，禁止直接回灌另一环境的数据。

### 上线验收清单

- [ ] T01 至 T07 有结果，六杯赛覆盖齐全，当前与历史赛季范围准确。至少有一次真实或隔离端到端成功请求作为分母。
- [ ] 新版本正常流量中由本缺陷造成的 INVALID_REQUEST、N_INVALID_ENVELOPE、观察失败及失败 tick 均为零。人工负例单独统计。
- [ ] 历史比赛按规则核验、延期或进入有原因的异常处理。未通过跳过任务、清库、强制结算或降级错误获得成功。
- [ ] periodic 正常退出 0，当前构建成功证据有效，watchdog 恢复，三项原始 FAIL 均消失，完整发布检查 PASS。
- [ ] 生产独立完成只读盘点与发布复验。P1 每项有结论或责任人和跟踪记录，仍影响正确性或发布门禁的项目不得带病上线。

## 6. 2026-12-18 修复复审补充（R1、R2）

本节细化 P0-03 和 T03，适用于主来源及备用来源。复审时 R1 已独立复现，R2 已核对预算快照字段，两项均待落实。以下行号为复审时的位置，后续以函数及测试名称定位。沿用现有协议和预算模型，无数据库变更。

### R1（P1，上线前修复）备用来源本地校验失败污染同轮选源

**触发条件与实际结果**

在同一个 ProviderRegistry 中执行 post_finish_verify。5d 主来源处于 provider_cooldown，英超请求携带非法赛季 2026_2028，转入远端 BSD 备用来源。A 在发送前拒绝查询，但 [registry.ts 的 fetchQuery 备用分支](../src/provider/registry.ts#L952) 将异常归入 provider_unavailable，写入同任务类型的 tick 和时间槽不可用表。没有其他候选时，错误优先级逻辑又可能返回 5d 的 ProviderBudgetDeferredError。复现时 5d 和 BSD 同时被屏蔽，影响同轮依赖 BSD 的合法杯赛核验。

**实现口径**

1. 在 src/provider/registry.ts 提取模块内纯函数。保持现有异常类型与消息前缀的双重判断，主来源和每一次备用来源尝试共用。不得把所有 ProviderDataError、远端 400 或 N_INVALID_ENVELOPE 归入此类。

```typescript
function isInvalidCollectorQuery(error: unknown): boolean {
  return error instanceof ProviderDataError
    && error.message.startsWith("INVALID_COLLECTOR_QUERY");
}
```

2. 将主来源 catch 中原有内联判断替换为 `if (isInvalidCollectorQuery(error)) throw error;`。在备用来源 `catch (fallbackError)` 中保留持久化故障及暂停检查，紧接着插入以下判断，必须早于 reason 计算、markSourceUnavailable、unavailable.set 和原始预算错误优先级选择。

```typescript
if (isInvalidCollectorQuery(fallbackError)) {
  throw fallbackError;
}
```

3. 原样抛出当前非法查询异常，保留字段路径和错误类型。终止本次查询，不再尝试第三来源，不返回空数组，不计为成功或预算延期。不得清空已有不可用表。保留 5d 的真实冷却状态，BSD 不新增 tick、时间槽、跨 tick 不可用记录或节点失败记录。预检前已发生的主来源行为按原规则核算，不为本次非法 BSD 查询新增路由、HTTP 请求、预算预留或扣减。
4. 保留真实超时、限流、预算不足、持久化失败和上游故障的现有处理。不要通过修改全局 markSourceUnavailable、重置预算或关闭正常切源来满足测试。

**新增 T03-R1 回归用例**

在 [registry.test.ts](../src/provider/registry.test.ts#L2137) 现有 T03 旁新增独立用例，使用真实 registry、预算对象和远端预检，模拟路由与 HTTP。不得直接 mock fetchQuery 的返回值。

| 步骤 | 固定输入 | 必须断言 |
|---|---|---|
| 1. 建立同轮环境 | 使用 loadProviderSourcesBase，启用 5d、bsd，BSD 走远端 B，联赛 premier_league、fa_cup。固定 now 为 2026-12-18T12:00:00Z，5d 冷却到 12:01:00Z。调用一次 beginTickCache | 初始 BSD 可用。记录 BSD 预算及路由、HTTP 调用基线 |
| 2. 触发备用来源预检 | 普通 getFixtures，不显式指定来源。leagueKey=premier_league、leagueId="39"、season="2026"、seasonId="2026_2028"，日期均为 2026-12-18，jobType=PostFinishVerify | 确认切源路径确实进入 BSD，例如捕获 fallback_used。抛出 ProviderDataError，消息以 INVALID_COLLECTOR_QUERY 开头且含 query.season_id。BSD 路由、网络和预算增量均为零 |
| 3. 验证同轮正常请求 | 不更换 registry、不结束 tick、不推进时间，仍用 PostFinishVerify。改为 leagueKey=fa_cup、leagueId="0"、seasonId="2026_2027" | 实际向 B 发出一次合法 BSD 请求，query.league.source_league_ref="39"，query.season_id="2026_2027"。成功处理模拟响应，5d 仍处于原冷却窗口 |
| 4. 验证其他分支 | 另设可用第三来源或使用选源桩记录下一次尝试。保留已有真实预算不足路径测试 | 遇到本地非法查询后不再尝试第三来源。正常预算不足仍按原策略切源或延期。用 finally 调用 endTickCache |

步骤 2 和 3 必须在同一用例内连续完成。修复前保留错误类型或合法杯赛被阻断的失败证据，修复后以实际请求和公开行为作为主要断言。

### R2（P2，随 R1 提交）恢复日预算零消耗断言

[现有 T03](../src/provider/registry.test.ts#L2210) 只检查 minute_used。[ProviderBudget.usageSnapshot](../src/provider/budget.ts#L809) 返回的日用量字段为 used，daily_used 属于其他预算结果结构。无需修改生产接口。对于使用全新 InMemoryProviderUsageStore 的 T03，在非法请求返回后、合法请求发出前执行以下断言。

```typescript
await expect(budget.usageSnapshot(now)).resolves.toMatchObject({
  bsd: { minute_used: 0, used: 0 },
});
```

T03-R1 同样覆盖分钟及日用量。若夹具有既存用量，比较同一固定 now 下请求前后的两个字段，要求分别保持不变。不要以 cap、剩余额度或可选链默认零代替实际用量。保留未选路、未发 HTTP 和后续合法请求成功的断言。

### 复审关闭条件

- [ ] R1 在修复前可稳定复现，修复后主来源与备用来源都保留原始校验错误，且同一轮合法 BSD 请求成功。
- [ ] R2 同时验证分钟与日用量，既有预算冷却、真正供应商故障、备用来源选择及预留释放测试通过。
- [ ] 先运行下列定向测试，再按第 4 节对同一份最终代码执行完整回归。记录通过、失败、跳过及环境限制，不能把不同快照的结果合并为一次全量通过。

```bash
npm test -- src/provider/registry.test.ts -t 'T03' --maxWorkers=1 --minWorkers=1
npm test -- src/provider/registry.test.ts src/provider/remote-client.test.ts --maxWorkers=1 --minWorkers=1
npm run typecheck
```

- [ ] 按第 5 节独立完成双机预上线验证。复审测试仅使用隔离夹具，不向预上线或生产库写入非法赛季、冷却状态或模拟比赛。
