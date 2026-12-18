# Football 小程序修复提交 `0a71fad` 独立审核遗留问题修复方案

2026-12-14 · v1.0 · 待开发、待验收

复核基线为 main 工作区 HEAD `0a71fad`，范围为[首轮方案](MINIPROGRAM_CODE_REVIEW_FIX_DEV_PLAN__2026-12-13__v1.0.md)的 01–05、WT-01～10 及相关调用链。保留文件名和原编号。本次修订覆盖原 F02 复现条件、F03 清理方式，其他首轮约束继续有效。以下是开发要求，未勾选项均待实现验证。

|实施批次|编号|优先级|交付内容|
|---|---|---|---|
|1|F05|P1|隔离分享卡旧请求和账号缓存|
|1|F01、F06|P2|首显去重、全量重置、静默刷新时钟连续推进|
|2|F07|P1|预测记录换号、卸载与迟到回调隔离|
|2|F08、F03|P2|旧格式版本比较及鉴权终态清理|
|2|F04|P3|删除不可达分支|
|3|F09|P2|详情页离开后仍记录有效提交|
|4|F02、F10|P2|关联期间合并的重核授权、首次关联补做 S3|

各批次先补失败测试再改实现。F05 与 F07 涉及跨账号状态，优先级按潜在影响评定，未认定线上已发生串号。无需改接口、数据库、存储键、分享签名或部署产物。测试在对应源文件同目录补充，禁止直接改 dist。

> 部署需求另见[方案二：国内调度与海外双采集节点](DOUBLE_SERVER_DEPLOYMENT_REQUIREMENTS.md)，独立于本页 F01–F10。

## F01 · P2 · 分享卡首屏响应快于首次 `onShow` 时重复请求，且 `loadCard` 未重置时钟状态

**代码位置**　[onLoad](../miniprogram/pages/share-card/share-card.js#L357)、[onShow](../miniprogram/pages/share-card/share-card.js#L384)、[scheduleDeadlineCheck](../miniprogram/pages/share-card/share-card.js#L541)、[loadCard](../miniprogram/pages/share-card/share-card.js#L565)。

**触发和影响**
1. 微信小程序打开页面时会依次触发 `onLoad` 和首次 `onShow`。当前页面未维护 `hasShown` 守卫，仅靠 `this.data.state === "card"` 决定是否静默刷新。若 `onLoad` 发起的 `loadCard()` 在首次 `onShow` 之前已完成（命中缓存、响应极快或单测环境），首次 `onShow` 会立即再次调用 `silentRefreshCard()`，导致首屏发出两次请求，违背“首次打开只请求一次”的验收要求。
2. `loadCard()` 重置了 `rawPayload`、`refreshPending` 和定时器，但未重置 `clockFloorMs`、`generatedAtMs`、`receivedAtMs`。当页面执行全量重载（如登录重试或失败重试）时，旧响应推进过的 `clockFloorMs` 会残留在页面实例上。

**锁定修复口径**
1. 页面实例新增 `hasShown: false`，在 `onLoad()` 入口重置 `this.hasShown = false`。
2. `onShow()` 入口记录 `const wasShown = this.hasShown; this.hasShown = true;`：
   - 若命中 `pendingLoginRetry && loginReturnContext`，保持原登录重试逻辑不变。
   - 若 `!wasShown`（首次 `onShow`）：**不调用 `silentRefreshCard()`**；若此时 `this.data.state === "card"`，仅调用 `this.rerenderCard()`（内部会补挂因 `visible === false` 跳过的截止定时器）即可返回。
   - 若 `wasShown && this.data.state === "card"`：保持现有逻辑，先 `this.rerenderCard()` 再 `return this.silentRefreshCard()`。
   - `state === "loading"` 且 `leftWhileLoading` 的补刷逻辑保持不变。
3. 在 `loadCard()` 入口同步重置时钟状态：`this.generatedAtMs = null; this.receivedAtMs = null; this.clockFloorMs = null;`。

**验收**
- [ ] 模拟 `onLoad()` 发起的请求在首次 `onShow()` 前同步/极快返回 200：调用 `onShow()` 后总请求次数仍为 **1 次**，且有效截止定时器正常挂起。
- [ ] 首次 `onShow()` 之后再次离开并触发第二次 `onShow()`，正常触发 1 次 `silentRefreshCard()`。
- [ ] `loadCard()` 重新加载后，`clockFloorMs` / `generatedAtMs` / `receivedAtMs` 均以新响应重新建立，不受旧响应时钟下界残留影响。

**补充约束**

- `onLoad` 初始化 visible=false、hasShown=false。每次全量加载清 leftWhileLoading，静默请求不重置时钟。首次显示无卡时直接结束，登录返回优先级最高。旧请求处理见 F05。
- [现有测试](../miniprogram/pages/share-card/share-card.test.mjs#L1439)中有用首次 onShow 模拟返回的用例。逐项检查战绩、429、延迟响应、定时器等测试，统一模拟 onLoad → 首次 onShow → onHide → 再次 onShow，显式断言第二个 mock 确实被消费。保留加载中多次离开返回只补一次及登录重试用例。分别控制首次响应在首次显示之前、之后完成。

## F02 · P2 · 副源关联期间发生合并时保留重核所需的原编号

**复核修正**　[关联函数](../src/application/provider-cross-source.ts#L130)过滤 superseded_by 非空候选，命中已有映射时还会返回生效编号。稳定库中已合并 A 不会被首次选中。真实边界是选中 A 后、外层解析前 A 被合并到 B，或入口未查到映射、关联函数二次查询已看到 A→B。原建议只传 crossSourceMapping.match_id 会漏掉第二种情况。

**实现**

1. 给 ensureCrossSourceMatchMapping 的成功返回增加可选字段 `originalMatchId?: string`，所有 mapped 分支均填入数据库映射的原 match_id（已有取 external，新建取 mapping），保留原 match_id 的语义及失败返回。检查全部调用方及 provider-cross-source.test.ts 的精确对象断言。
2. 在 [同步入口](../src/application/provider-fixture-sync.ts#L594)首次关联后按返回的 match_id 解析生效比赛。冻结授权传 `mapping: { match_id: crossSourceMapping.originalMatchId ?? crossSourceMapping.match_id }`、existingMatch 传生效行。仅将 historicalFreezeBlocked 的参数类型改为 `Omit<HistoricalFreezeGuardContext, "mapping"> & { mapping: Pick<MatchProviderMapping, "match_id"> | null }`，保留完整 guard 给 prefetchedMatch。与 F10 抽出的公共函数共用该窄类型。
3. 沿用 historicalReverifyReason，全局优先，然后原编号或生效编号。不得反查任意历史别名。放行只表示继续核对，不保证采纳。命中冻结且授权时仅记一次 historical_reverify_override，match_id=B，reason 分别为 allow_historical_reverify 或 reverify_match_ids。

**验收**

- [ ] 在 provider-fixture-sync.test.ts 用仓储钩子在 insert 后令 A 指向已冻结 B，另测入口查空、二次查到指向 A 的映射且 A 已并入 B。每例独立重建数据。无授权及仅指定 C 返回 B 的 unchanged + ignored，无放行日志；指定 A、B、全局均继续，断言日志次数和字段。
- [ ] 稳定库中首次直接选 B、从未绑定 A 时，仅指定 A 不放行。已有映射路径的原编号授权仍通过。

## F03 · P2 · 鉴权终态清理要区分成功消费与永久丢弃

**问题**　[刷新失败入口](../miniprogram/pages/my-predictions/my-predictions.js#L400)未传 dirty。直接调用 clearPredictionsDirty 也不充分。用 Node 模拟 wx 存储已复现，只有 session 时清理后仍有 consumed=true、ownerId=null，随后读取 B 会写入 B 的 owned 条目。WT-07 要求正常成功时保留续登录合并能力，因此两个场景必须分开。

**实现**

1. F07 校验通过后，refreshListPages 的非 200 与 catch 均向 handleRefreshFailure 传请求开始的 dirty。统一终态映射，所有 401 → unauthorized，409 USER_DELETED → userDeleted，404 USER_NOT_FOUND → userNotFound。applyListResult 与静默刷新用同一判定。其他 404/409、429、网络异常及 5xx 按原失败逻辑保留标记。分页沿用终态展示，不消费首屏标记。
2. 工具新增导出 `discardPredictionsDirty(snapshot, currentUserId)`。仅替换请求命中终态时同步执行一次。无 pending 或版本已变化直接返回 false，禁止拿回调时新读的快照代替。owned 仅当前非空 ID 与快照相同才调用原清理，暂缺 ID 保留。legacy、ownerless 校验通过后复用原清理。session 校验通过后沿用原清理对旧格式的处理，再同步置 sessionPending=null，绝不删除 entries 中任一条。不得调用 clearAuth 或无条件清整键。正常 200 保持 WT-07。
3. 当前有效终态即使版本变化也展示对应状态，保留新标记。清空 items、weeks、游标、hasMore、loadingMore 和分享候选，关闭分享面板。账号变化优先执行 F07。

**验收**

- [ ] 首屏、静默、自动空页续查分别覆盖三个终态，含无 code 的 401。独立构造 true、数字、ownerless、session、owned A+B、session+B。校验底层存储、内存及随后读取 B 的精确版本，无新建 B 条目。legacy 与 entries 不可能在同一持久键并存。
- [ ] 在途新提交、owned 暂缺 ID、其他业务码和可恢复失败均保留对应版本。正常成功仍通过 WT-07、WT-09、WT-10。

## F04 · P3 · 清理 `predictions-dirty.js` 不可达死代码

**代码位置**　[readPredictionsDirty](../miniprogram/utils/predictions-dirty.js#L166)、[不可达分支](../miniprogram/utils/predictions-dirty.js#L193)、[isPredictionsDirtyUnchanged](../miniprogram/utils/predictions-dirty.js#L205)、[clearPredictionsDirty](../miniprogram/utils/predictions-dirty.js#L232)。

**触发和影响**　`readState()` 仅返回 `none`、`legacy`、`entries`、`ownerless` 四种状态，均已在 `readPredictionsDirty` 的 L166–L191 提前返回，导致 L193–L201 完全不可达；同时 `snapshot.scope === "session-owned"` 在全模块从未生成，属于历史重构残留分支，增加后续维护与阅读成本。

**锁定修复口径**
1. 删除 [predictions-dirty.js#L193-L201](../miniprogram/utils/predictions-dirty.js#L193-L201) 的不可达代码段。
2. 将 L205 和 L232 的 `snapshot.scope === "session" || snapshot.scope === "session-owned"` 简化为 `snapshot.scope === "session"`。
3. 不改变任何现有对外行为与存储结构，保持现有单测全部通过。

**验收**
- [ ] `predictions-dirty.js` 无不可达代码和未使用的 `scope` 值。
- [ ] `miniprogram/utils/predictions-dirty.test.mjs` 与 `miniprogram/pages/my-predictions/my-predictions.test.mjs` 全部通过。

## F05 · P1 · 已失效的分享卡请求仍能写账号缓存、释放新请求的锁

[loadCard 与 applyCardResult](../miniprogram/pages/share-card/share-card.js#L565)先写 cardInFlight 和预览账号，再判断序号。即使页面卸载，迟到的 A 预览也可能将 B 的 auth_user_id 改成 A。资料补全只检查序号，无法识别同一页面内的退出。返回时直接沿用旧 ownerView，换号后静默失败还可能保留旧预览。

**实现**

1. 全量与静默请求共用上下文，记录 requestSerial、[getLoginGeneration()](../miniprogram/services/auth.js#L74)、readAuthUserId() 及当前 mode、sharerId、shareToken、联赛、赛季、轮次。页面保存当前上下文，传到 applyCardResult、applyRefreshResult、身份和球队补全。卸载、序号或卡片键不符直接退出，包括 reject、收尾及嵌套异步回调。校验必须在修改锁、缓存、菜单、定时器、排队标记或 setData 之前。仅当前请求可释放锁，全量成功在 runPendingRefresh 前释放。
2. 登录代次变化或已知账号 A 变为非空 B 时，在 onShow 和当期回调入口统一作废旧上下文，递增序号，清锁、排队、原始数据、展示卡、ownerView 和定时器，关闭分享菜单。可见时按当前路由全量重载一次，隐藏时置待重载，返回时与登录重试合并。旧回调不得再触发重载。无参数 picker 保持原状。同代次 A 暂缺仍记住 A，首次确认非空账号后绑定上下文。
3. 预览响应 user_id、本人资料 user_id 与已知当前身份冲突时禁止写缓存或展示冲突的预览，预览进入错误态（复用 `errorKind: "failed"` 以匹配 [share-card.wxml](../miniprogram/pages/share-card/share-card.wxml#L22) 现有重试按钮，无需改模板）并允许手动重试，禁止自动循环。接收页 payload.user_id 是分享者，不能用于写当前账号。未知身份补齐后按当前 rawPayload 重算 ownerView，点击和转发前若发现身份失效则拦截旧操作，沿用上一步重载流程。新引入 auth 服务时同步更新测试加载器。

**验收**

- [ ] 两次全量请求逆序完成，旧成功、旧拒绝都不能释放新锁或写账号。卸载后返回 200、身份补全迟到、A 退出再登录 B 均断言存储写入次数、请求数和页面状态。
- [ ] A 预览隐藏后换 B，返回请求失败也看不到 A 的卡，不能转发。接收者变为本人后不能预填，普通同账号 429 仍保留卡。

## F06 · P2 · 迟到的服务端时间使本地倒计时停住

[applyPayload](../miniprogram/pages/share-card/share-card.js#L474)保留旧时间下界，却从更早的 generated_at 重新计时。例如旧估算 12:00:10，刷新返回 12:00:00，截止 12:00:15。五秒后 effectiveNow 仍只有 12:00:10，导致按钮延迟关闭。

**实现**　同卡应用刷新时只采一次接收时间 t。先以 t 计算旧响应的 effectiveNow(t)，再将新估算起点设为 max(旧估算值, 有效 generated_at 毫秒值或无效时的 t)，receivedAtMs=t，clockFloorMs 同步到该起点。保留 rawPayload 原值。全量加载按 F01 从空基线建立。定时器、点击和重绘共用此估算，重绘不能重置接收时间。

**验收**

- [ ] 假时钟复现上述例子，+4999ms 仍开放，+5000ms 收起按钮、整卡点击无预填。刷新时间更新、时间非法、服务端明确关闭、截止延后和全量重载均覆盖。任意时刻有效定时器最多一个。

## F07 · P1 · 预测列表换号时旧错误生效、旧游标混用，卸载后仍消费标记

[刷新循环](../miniprogram/pages/my-predictions/my-predictions.js#L373)只在整轮成功后检查账号。A 的迟到 401 可覆盖 B，空页还会带 A 的游标继续请求。若换号发生在两次请求之间，[分页](../miniprogram/pages/my-predictions/my-predictions.js#L726)起止都是 B，仍可能向 A 的列表追加 B 的记录。页面也没有卸载失效处理。

**实现**

1. 实例记录列表所属登录代次与最近确认的非空账号，首屏发起时绑定，成功时补齐。onShow、手动翻页前、每次 await 后及 catch 先检查页面存活和请求所有权（serial、listVersion、筛选、分页游标），再检查登录代次、列表归属、请求起始账号与当前账号，最后才处理状态码、自动续页、版本比较和清理。旧序号直接退出。沿用 WT-01，同代次 A→空不判换号，保留 A 归属，空→B 若与保留的 A 不同即换号。
2. 当前请求发现换号时立即作废旧请求，清列表、分组、游标和加载锁，调用 resetFilters 关闭分享面板，更新 loginGeneration 和列表归属。可见时只发一次新账号首屏，隐藏时只设 pendingAccountReload，返回时重读身份并与代次变化合并处理。onShow 先处理身份再读 dirty，不得用新身份静默保留旧列表。旧 finally 不得释放新锁。
3. 增加 onUnload，置 unloaded，递增 requestSerial、listVersion、filterRequestSerial，取消待重载。onLoad 初始化。卸载后禁止请求续页、写页面、读写或绑定标记。普通 onHide 不作卸载处理。

**验收**

- [ ] 固定代次模拟 A→B，分别返回 200 空页带游标、401、404、409、500、reject。没有使用旧游标的下一次请求，B 只重载一次，旧错误不展示，A/B 标记在 B 成功前均未被旧请求清理。
- [ ] 列表已展示后无 dirty 换号、A→空→B、隐藏时换号同时代次变化、翻页前换号均不混入旧记录。卸载后解决首屏、静默、筛选及分页 Promise，断言零新增 setData、零清标记。WT-01、WT-08 保持通过。

## F08 · P2 · ownerless 快照漏比较内存新提交

[版本比较](../miniprogram/utils/predictions-dirty.js#L220)对 ownerless 只比较持久版本。Node 模拟存储复现，写入 { userId: null, version: 1 }，未知账号读取快照后 markPredictionsDirty({})，旧快照仍判断为未变化。旧空响应可以替换原列表。

**实现**　未知账号读取 ownerless 时与 legacy 一样记录 sessionVersion（无值为 null），比较时同时校验 kind、持久版本和当前内存版本，包含 null→数字。成功清理和 F03 共用此校验。保留已知账号读取时丢弃无归属持久对象的规则。发生变化沿用每次显示最多一次自动补刷，预算耗尽保留新标记与原列表，禁止无限重试。

**验收**

- [ ] 工具测试覆盖 version 有值和缺失，新增 session 后旧快照比较、成功清理和终态丢弃均返回 false。页面测试延迟返回 200 空列表，补刷完成前仍显示原记录。无新提交时可正常消费。

## F09 · P2 · 比赛详情提交后立即返回会漏记待刷新

[提交回调](../miniprogram/pages/match-detail/match-detail.js#L701)在 unloaded 或 matchId 改变时提前退出，成功提交不会执行 applySubmitResult 内的标记写入。从预测页进入详情提交后马上返回，下一次显示仍可能缺少该记录。

**实现**　发请求时捕获已确认账号和登录代次。Promise 成功回调在页面存活检查之前，仅对 200、201、409 PREDICTION_ALREADY_SUBMITTED 且代次未变、两端非空账号不冲突的结果写一次标记。归属依次取发起账号、当前账号、无账号时 session。移除 applySubmitResult 内两次标记调用，保留原 UI 守卫。卸载后只允许该存储操作，不触发详情重载或 setData。预测页在标记写入后的下一次 onShow 消费，本期不新增实时通知。

**验收**

- [ ] 扩展 [CR50-04](../miniprogram/pages/match-detail/match-detail.crowd.test.mjs#L426)，用延迟结果覆盖卸载、切场和正常提交，三种有效结果各写一次。失败、换代次、明确换号写零次。保留原卸载 UI 断言，并验证下一次预测页显示会刷新。

## F10 · P2 · 副源首次关联遗漏批量任务的 S3 归档判断

[入口](../src/application/provider-fixture-sync.ts#L850)已有映射时检查 S3，首次关联只补 S1。相同历史未终结、零预测比赛第一次可能进入副源观测和警告写入，第二次才忽略。依据[冻结方案 S3](HISTORICAL_MATCH_FREEZE_AND_SYNC_REMEDIATION_DEV_PLAN__v1.0.md)统一处理。

**实现**　把已有比赛的 S1、S3 提取为同一异步函数，输入 F02 窄上下文、上游 kickoffAt、serverNow，复用服务的 repo 与 freezePolicy。入口有生效比赛和副源首次关联解析成功后各走一次对应路径。S1 命中直接返回授权判定结果。否则仅 FullScheduleVerify 或 FutureSchedule、上游时间为空或早于冻结线、库内开球早于冻结线且 !isTerminalMatch 时调用一次 hasMatchPredictions，零预测才走同一冻结与重核判定。无预测仓储沿用保守放行。保留 S5、entityFailed、无法关联和正常改期逻辑。首次关联仍允许建立映射，拦截点在副源观测、成功记录、异常评估及警告快照之前。现有 mapper 控制台诊断与持久快照分开断言。

**验收**

- [ ] 两种批量任务，固定开球早于冻结线 1 小时、未终结且零预测，副源首次关联及再次同步均返回生效编号的 unchanged + ignored。仅首次新增一条映射，无比赛变更、成功记录、异常或警告快照。
- [ ] 有预测、非批量、恰在冻结线、真实改期、显式授权分别验证不被 S3 拦截。S1 不查询预测，S3 命中且授权只记一次日志。沿用 F02 的 A/B 授权矩阵。

## 交付与回归

在仓库根目录执行，缺依赖时先 npm ci。按批次提交复现测试与修复，测试加载器应接入新增导出，涉及版本判断的测试使用真实工具和模拟 wx 存储。每例重置存储、模块内存、假时钟和 spy。禁止用固定等待代替可控 Promise。

```sh
npm test -- miniprogram/pages/share-card/share-card.test.mjs
npm test -- miniprogram/utils/predictions-dirty.test.mjs miniprogram/pages/my-predictions/my-predictions.test.mjs miniprogram/services/auth.test.mjs
npm test -- miniprogram/pages/match-detail miniprogram/pages/matches
npm test -- src/application/provider-cross-source.test.ts src/application/provider-fixture-sync.test.ts
npm run typecheck
npm run build
npm test
```

- [ ] 全量保留首轮 02/03 的分享卡轮次、OpenAPI、欧冠文案测试和 WT-01～10。记录提交号、命令、通过/失败数以及未执行原因。
- [ ] 微信开发者工具验证冷启动分享卡、登录返回、跨截止点、详情提交立即返回、退出后重新登录。记录请求次数、按钮与列表结果，日志不附令牌。
- [ ] 逐项核对 F01～F10，未执行的用例不得标为通过。
