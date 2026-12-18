# 小程序二次审核修复开发计划

2026-12-14 · v1.0 · 待开发、待验收

**基线**　主目录 `/home/football` 的 `0a71fad` 是原始对照。开发从 `/root/.local/share/opencode/worktree/0dd671/fix-audit-followup` 的 `e4f93b4` 继续，保留 `2cf2947`、`b44f605`、`a3802d2`、`e4f93b4` 四次提交。下文行号均指该 worktree 的 `e4f93b4`。文档位于主目录 docs，切换工作区后仍以这份文件为准。

**范围**　承接[上一轮 F01～F10](MINIPROGRAM_CODE_REVIEW_AUDIT_FOLLOWUP_DEV_PLAN__2026-12-14__v1.0.md)和[首轮 WT-01～10](MINIPROGRAM_CODE_REVIEW_FIX_DEV_PLAN__2026-12-13__v1.0.md)。本版明确的处理顺序和验收矩阵优先，其他约束沿用。R01～R08 是实现问题，T01～T05 是测试缺口。R01、R02、T01 阻断合并，余项同一轮完成后送审。保留现有 HTTP 和 Cloud 对外协议、存储键、分享签名、数据库及部署方式。只改源文件和测试，不手改 dist，不提交生成产物。

**审核证据**　临时副本 9 个失败断言见下表。复现属于模拟调用时序，未认定线上已经串号。临时测试未进入分支，开发按表在仓库重建。上一轮 typecheck 和 build 无诊断，全量首次 4461 通过、7 失败、61 跳过，受端口、子进程和缓存权限影响，7 个相关文件单独复跑 31 项通过。两次结果有重叠，不相加。未经本轮验证不得沿用通过结论。

|编号|优先级及来源|基线复现与实测|修复后的硬性断言|
|---|---|---|---|
|R01-A/B|P1 · F05 遗留|HTTP 同代次 A 发预览或本人资料请求，缓存改 B，旧 200 返回 A，两条路径都把 B 改回 A|两例独立执行，最终 B，旧响应写账号 0 次|
|R02|P1 · F07 遗留|未知身份取得 cursor-A，显示时确认 A，后换 B，分页仍发 cursor-A|确认 A 时重取首屏，换 B 再取 B 首屏，两次均无 cursor|
|R03|P2 · F05 遗留|接收页身份未知，外部补齐为分享者，点击前 ownerView 仍为 false|立即为 true，按钮收起，跳转无预填|
|R04|P2 · F05 遗留|A 静默刷新，换 B 后 reject，仍展示 A 卡|旧卡立即清空，B 的全量请求挂起时为 loading|
|R05|P2 · 本轮新增|分享卡全量 1 被 2 取代，换号后 1 先返回，发出第 3 次请求|2 未完成且无其他事件时仍为 2 次，2 的锁保留|
|R06|P2 · 本轮新增|预测首屏 1 被 2 取代，换号后 1 先返回，发出第 3 次请求|同一观察点仍为 2 次，筛选、锁、标记均不变|
|R07|P2 · 本轮新增|隐藏换号已待重载，返回前再换代次，再次离开返回后首屏总计 3 次|B 首屏成功且无新标记时总计 2 次|
|R08|P3 · 本轮新增|无参 picker 换号后调用预览服务 1 次，真实服务本地校验失败|服务调用 0 次，保持 picker，菜单关闭|

## 1. 固定开发顺序

|批次|内容|交付边界|
|---|---|---|
|1|R01、T01|先接入真实服务链路，再收回分享卡身份写入权|
|2|R02、R06、R07、T02|统一预测列表归属、请求校验和换号重载|
|3|R03、R04、R05、R08、T05|统一分享卡身份补齐、回调、失败收尾和路由判断|
|4|T03、T04、F03 补验|跨页真实标记、服务端授权矩阵、终态清理矩阵|
|5|全量回归和微信验收|提交逐项证据，更新本文件末尾验收记录|

每批先提交测试，再提交实现。记录修复前的失败断言。仅补覆盖且原逻辑已正确的用例记录基线通过，禁止制造失败。全部异步时序用可控 Promise 或假时钟，先挂起新请求再释放旧请求，分别断言新请求完成前后状态。每例重置 wx 存储、模块内存、时钟、spy、登录代次和页面实例。测试中 A、B、C 为不同的非空 ID，空指读取不到有效 ID。账号使用 readAuthUserId() 的规范化结果。

## 2. R01、T01 · 身份写入责任

**位置**　`miniprogram/services/api.js` L179–280、request；`services/share-card.js` getMyShareCard；`services/profile.js` getMyProfile；`pages/share-card/share-card.js` L755–816、880–906、937–978。以下小程序路径均以 miniprogram 为根。

### 2.1 API 与服务

1. request 新增内部布尔选项 `recordSelfIdentity`，缺省 true。getMyShareCard 固定传 false。getMyProfile 增加可选参数对象，分享卡补全调用 `getMyProfile({ recordSelfIdentity: false })`，其他调用保持原默认行为。接收页分享者响应永远不记录为本人。该选项只在客户端请求上下文中流转，不进入 URL、query、header、body 或云函数参数。
2. request 在准备鉴权前捕获本次逻辑请求的起始登录代次、起始账号及写入开关。把这份快照贯穿 dispatch、send、recoverUnauthorized、令牌更新重发和匿名重试。保留每次实际发送所需的 sentToken 和恢复逻辑。将自动写账号从递归 send 内移到最外层逻辑请求最终响应处，全链最多执行一次。准备鉴权失败且未发业务请求时不记录。禁写开关不得被重试恢复为默认值。
3. HTTP、Cloud 统一校验自动记录。仅原 SELF_IDENTITY_PATHS 白名单、200/201、响应有非空 user_id、开关允许、起止代次相同且可读取时允许。起始账号、当前账号、响应账号三者中任意两个非空值不同即禁止写入。代次用现有 auth.getLoginGeneration()，测试加载器补真实可控代次，不能因缺 stub 而跳过保护。退出或账号切换必须由原鉴权流程清除旧身份，业务响应不得强行覆盖。保留原始响应返回值和鉴权恢复语义。
4. 分享卡调用的两个禁写请求只允许页面在第 4 节守卫通过后记录身份。有效预览或本人资料确认新 ID 时写一次，缓存已等于确认值时写零次。接收卡 payload 即使与本机身份相同也写零次。禁止先写再恢复。独立的登录初始化仍走自己的身份规则。

### 2.2 T01 集成测试

在 `services/api.test.mjs`、`services/share-card.test.mjs`、`pages/share-card/share-card.test.mjs` 补测。页面集成例共享同一份真实 api、share-card、profile、auth-storage 模块和 wx 存储，只替换微信网络、页面容器和可控登录环境。以 wx.setStorageSync 的键和值统计写入，测试准备阶段直接设置 Map，排除准备写入。不得用最终值相同代替零写入断言。

- [ ] HTTP、Cloud 分别跑预览、资料两条路径。覆盖卸载、同代次 A→B、退出换代次、两个请求逆序、响应与当前 ID 冲突。每个失效响应零写入。资料由未知身份接收页发起，发出后再补齐 B，迟到 A 不得覆盖 B。
- [ ] HTTP 401 后恢复重发、令牌已更新重发均保留禁写选项。默认允许写入的请求恢复成功仅记录一次。断言传输参数没有内部选项。
- [ ] 正常预览和资料从未知确认本人，各写一次。普通 getMyProfile、session/init 默认记录仍有效。普通请求起始 A、当前 B、响应 A 时拒写。接收他人卡零写入。
- [ ] 页面旧响应不能修改菜单、定时器、卡片、队列及新锁。覆盖两次全量逆序成功和旧 reject。

## 3. R02、R06、R07、T02 · 我的预测

**位置**　`pages/my-predictions/my-predictions.js` L218–280、394–573、826–900 和同目录测试。入口包括 onLoad、onShow、筛选、重试、静默刷新、手动分页及空页续查。禁止 loadFirstPage 先覆盖 listOwnerId 再判断换号。

### 3.1 R02 归属状态表

每次先读代次和账号。代次变化优先于账号比较。保留页面最近确认的非空 listOwnerId，记录当前列表或在途请求是否从未确认归属。下表从上至下首个匹配项生效。

|条件|唯一处理|
|---|---|
|登录代次变化|清除旧归属，设置为最新 ID 或 null，执行一次账号重载|
|同代次，旧 A、新 B|执行一次账号重载，归属改为 B|
|同代次，旧 A、当前空|保留 A，允许当前结果按 WT-01 结束加载，禁止消费无法确认的 owned 标记|
|归属未知，首次确认 A，已有未知归属的列表、空结果、游标或在途列表请求|先绑定 A，再丢弃未确认数据及请求，重新取一次无游标首屏。即便原请求刚返回 200 也不得直接归给 A|
|归属未知，首次确认 A，尚无上述数据或请求|绑定 A，继续原定首屏，不额外发请求|
|始终未知或账号相同|正常处理。始终未知时保留同代次 session 刷新能力，不为查 ID 增发资料请求|

确认 A 后重载的请求已有 A 归属，不能再次触发未知→A 重载。原有 A→空→A 不重载。无 dirty 的 onShow 同样执行该表。未知列表确认 A 时重载是本版锁定的保守处理，禁止仅给旧游标补写归属。

### 3.2 R06 回调执行顺序

1. **只读检查请求归属。** 已卸载、serial、listVersion、联赛、赛季任一不一致立即返回。手动分页另比对当前 nextCursor 和请求游标。首屏内部自动扫描使用本轮局部游标，禁止和旧列表 nextCursor 比较。筛选目录请求独立检查 unloaded 和 filterRequestSerial。此阶段不读写 dirty、不清锁、不重载，不能把登录代次变化当作旧序号直接吞掉。
2. **仅当前请求处理身份。** 对比请求起始代次、页面代次、实时代次及起始账号、已确认归属、实时账号，按 3.1 处理。起始非空账号与当前非空账号冲突时也作废。触发重载即退出本次回调。
3. **处理业务。** 每次 await 后、catch、发下一页前、最终落表及消费标记前均遵循上述顺序。身份有效后才判状态码和版本。旧 finally 不得撤销新请求的 replaceInFlight 或 loadingMore。保留空页扫描上限、每次显示最多一次版本变化补刷、终态清理及分页不消费首屏标记。
4. 手动点击加载更多前先同步身份，再检查分页锁和游标。筛选和重试同样先同步身份。触发账号重载时本次手势结束，不再按原筛选发第二个请求。

### 3.3 R07 合并重载

只保留一个账号重载入口。首次发现换号时递增 requestSerial、listVersion，清空 items、weeks、nextCursor、hasMore、loadingMore、replaceInFlight、错误和分享候选，resetFilters 关闭分享面板，更新代次和归属。隐藏时设 pendingAccountReload=true，零网络请求，不绑定或消费 dirty。可见时在发请求前清 pendingAccountReload，只发一次无游标首屏。

onShow 先读最新身份，将 pending、换代次、换号、首次确认未归属列表、unauthorized 合并。任一命中即先清 pending、置 hasShown=true，再按最新身份重载一次并返回。仅 unauthorized 且身份未变化时仍按原行为重置筛选。新首屏读取自己的 dirty 快照，不再并发静默刷新。隐藏期间多次换号只加载最后身份。没有重载原因才执行普通首显去重和 dirty 刷新。onUnload 作废全部序号并取消 pending。

### 3.4 T02 及回归断言

- [ ] R02 按表复现，分别在 onShow、分页前、未知首屏返回时首次确认 A。挂起 A 的新首屏后切 B，释放 A，B 只取无游标首屏。验证旧数据、旧分享候选和游标清空。
- [ ] R06 分别构造首屏、静默、手动分页被新请求取代。旧回调返回 200 空页带游标、401、404 USER_NOT_FOUND、409 USER_DELETED、500、reject 均不触发第三次请求。随后释放当前请求，确有换号才允许一次新首屏，挂起 B 时 A/B 两份标记版本均不变。
- [ ] R07 隐藏换号后再换代次，叠加 pending、dirty、unauthorized。首次返回 1 次请求，成功消费对应版本后无新提交再返回 0 次。另测 A→空→B、A→空→A。
- [ ] T02 拆成首屏、静默、筛选目录、手动分页、自动空页续查五组。确认每项确已发出且未完成，再卸载，分别 resolve 和 reject。卸载后 setData、后续请求、标记读取、写入、删除和内存绑定增量均为 0。仅 onHide 对照例允许有效回调结束。保留 WT-01、WT-07～10。

## 4. R03、R04、R05、R08、T05 · 分享卡

**位置**　`pages/share-card/share-card.js` L376–458、478–580、624–634、735–978、1071–1151 及同目录测试。全量、静默、本人资料和球队补全共享当前请求上下文。

### 4.1 R05 先验证归属，再处理身份

1. 抽取无副作用的 ownsRequest(context)。必须页面存活、context 与 requestContext 为同一对象、serial 一致、mode、sharerId、shareToken、leagueId、seasonId、roundId 全部与页面一致。任一失败直接退出，禁止调用 syncAuthContext、重载、释放锁、改队列、缓存、菜单、定时器或 setData。
2. 仅归属通过后读取全局最新代次和账号。比较请求、页面、实时三者，代次变化或已知非空身份冲突时，作废旧上下文、递增序号、释放旧锁、清空 refreshPending、leftWhileLoading、rawPayload、ownerView、展示卡、时钟、定时器并关闭菜单。按 4.4 决定重载，旧回调立即结束。不得只比较请求与页面保存的代次。
3. 同代次 A→空保留 A。首次取得有效非空 ID 执行 4.2。未发请求的 onShow、点击、转发、手动重试直接同步页面身份，触发失效后停止原操作。原生转发沿用首页兜底，朋友圈使用空 query，均不携带旧分享参数。
4. 卡片响应、异常、异步收尾、资料和球队补全的成功及失败入口都执行上述顺序，空结果也先检查。定时器回调核对当前 timer 句柄、页面可见性和身份后再重绘。静默请求期间保留当前卡片的截止计时，不因请求序号更新而取消截止判断。

### 4.2 R03 绑定身份及重算视角

- 首次确认非空 ID 时同步更新页面 authUserId 和仍有效的 requestContext.authUserId。已有本地身份只读不回写。资料、预览响应先比较实时及保留身份，冲突时不得采用响应 ID。
- 预览冲突清空卡片、原始数据、ownerView、排队和定时器，关闭菜单，进入 state=error、errorKind=failed，允许手动重试，不自动重发。接收页本人资料与已确认 ID 冲突时丢弃该资料，按已确认 ID 重算当前卡，不因单次资料冲突循环重载。若实时账号本身已从 A 变 B，优先执行 4.1 换号流程。
- 在 onShow、当前响应、身份补全、点击和转发前统一计算。本人视角条件为 preview，或最新 rawPayload.user_id 等于本代次有效非空账号。实时 ID 为空时用本代次保留 ID。没有 rawPayload 时只绑定身份。视角变化立即 rerenderCard，复用最新原始响应、球队资料、原接收时间和时钟下界，禁止重新 applyPayload 旧响应。
- 点击在身份同步后重新从当前 card.matches 查找比赛。本人视角 canFollow=false，整卡和跟单入口都只能进无比分参数的详情。账号失效时禁止本次导航。429、5xx、网络失败不得把已确认本人降回好友视角。

### 4.3 R04 成功、异常及收尾

|当前请求结果|固定处理|
|---|---|
|过期、已卸载或路由失配|完全退出，零副作用|
|当前请求发现换号或换代次，包括 reject|走 4.1 清理，旧收尾不得释放新锁或安排定时器|
|同账号全量成功|先释放当前锁，再应用卡片和消费至多一次 pending；补全仍受原上下文保护|
|同账号全量 reject|释放当前锁，清队列，展示 network 错误并关闭菜单|
|同账号静默 reject、网络错误、5xx|保留当前卡和本地截止判断，按下述规则收尾|
|同账号静默 429 或 RATE_LIMITED|保留卡，取消本轮立即补刷，直到下一次真正显示才再请求|
|其他业务错误|沿用 mapCardError，清卡、定时器、队列及菜单|

静默收尾重新执行 4.1。仅仍有效者释放锁。错误态直接结束。隐藏时不挂定时器、不补发，返回时与正常刷新合并。可见且有排队时最多发一次合并刷新，否则恢复单个截止定时器。保留 F01 首显只请求一次、全量清时钟和 F06 静默时钟连续推进。

### 4.4 R08 路由与登录返回

picker 是 state 值，mode 只有 preview 和 receiver。统一以 state=picker 或联赛、赛季、规范化轮次任一缺失阻止重载。onLoad、身份失效、pending 消费、手动重试均复用完整性检查。无参或缺参保持 picker，清 pendingContextReload，菜单关闭，两个卡片服务均调用 0 次。

完整路由换号时，可见立即全量一次，隐藏只设 pendingContextReload。onShow 入口先记录并推进 hasShown。登录返回优先，恢复保存路由后重新读取身份，换代次时不得沿用旧 A。HTTP 登录未成功保持登录提示、清旧敏感数据、不请求。登录成功与 pending、换号合并为一次全量，发出前清相关标志并返回。普通首次显示只重绘已到达卡片，第二次显示才静默刷新。

### 4.5 回归与 T05

- [ ] R03 外部补齐为分享者后，分别直接点击两种入口、onShow 后 429、刷新期间 A→空，断言 ownerView、canFollow、最新比分和跳转参数。资料迟到不能覆盖已绑定账号。
- [ ] R04 可见和隐藏分别模拟静默 reject、代次变化但 ID 不变、同代次 A→B。可见时 B 请求挂起检查旧卡为空且新锁为 true；隐藏时返回前请求增量 0，返回只发一次。正常同账号 reject 保留卡并释放锁。
- [ ] R05 请求 1 过期后，挂起请求 2，换号，先释放 1 的成功、拒绝、资料或球队回调。逐例检查总请求仍为 2，锁和界面不变。再释放 2 才允许一次换号重载。补路由失配、卸载、预览冲突手动重试。
- [ ] R08 无参、分别缺三种参数、登录成功或取消、隐藏换号与登录同时发生均按 4.4 验收。
- [ ] T05 替换 `share-card.test.mjs` L1412–1430 的恒真断言。第一个响应 round_score=9，第二个为 13。多次离开返回后释放首个响应，确认已发第二次且展示 card.roundScore=9。再释放第二个，等待 card.roundScore=13、cardInFlight=false、refreshPending=false，断言总请求 2、待释放队列为空。禁止使用 `|| true` 或固定延时。

## 5. T03 · F09 详情提交到预测页真实联动

**位置**　`pages/match-detail/match-detail.crowd.test.mjs` L530–625、`pages/my-predictions/my-predictions.test.mjs`。保留现有单页测试，移除手工 mark 后声称跨页通过的断言。新增跨页用例放在 match-detail 目录。

1. 每例两个页面共用同一个真实 predictions-dirty 模块实例、auth-storage、wx Map 和可控登录代次。可以监视真实导出并透传，禁止用假标记实现或手工写入被验收的标记。
2. 表驱动执行 3×3 共 9 例。结果为 200、201、409 PREDICTION_ALREADY_SUBMITTED，生命周期为正常留页、提交后卸载、提交后切场。先让预测页完成首屏和首次显示，再隐藏，进入详情提交，挂起响应后执行对应生命周期操作。有效结果每例恰好写一个新版本。卸载、切场后详情 setData 及 loadDetail 增量为 0，正常页沿用成功 UI。
3. 卸载组在响应前先返回预测页一次，无标记时不刷新。响应到达后不要求实时通知。写入后下一次 onHide→onShow 只发一次静默首屏，挂起期间保留旧列表和标记，成功显示新增记录后仅消费该版本。再次显示请求增量为 0。正常和切场组在标记写入后返回预测页做同样消费验证。
4. 独立覆盖 500、网络 reject、其他 409、代次变化、同代次非空 A→B，写入 0 次。A→空归 A，空→A 归 A，两端空归 session。刷新失败或在途新增版本不得丢失新提交。

## 6. T04 · F02/F10 冻结授权矩阵

**位置**　`src/application/provider-fixture-sync.test.ts` L2504–2822、`provider-cross-source.test.ts`。保留现有生产规则，不扩大别名授权。每例独立新建 InMemoryRepository、映射、比赛、时间和日志 spy。禁止跨例复用可变 Set。

- 路径四种。① 已有映射 A→生效 B。② 选中未合并 A，insert 后仓储钩子将 A 并入 B。③ 入口查空，关联函数第二次查到原编号 A 且已并入 B。④ 稳定库直接选 B、未绑定 A。前三种原编号 A，第四种原编号 B。C 与本比赛无关。
- 每条路径分别运行 S1 已终结冻结、S3 历史未终结零预测。两个任务均跑 FullScheduleVerify、FutureSchedule。固定 serverNow，上游与库内开球均为冻结线前 1 小时，S1 另满足已终结冻结条件。S1 冻结判断查预测 0 次，S3 判断仅查 B 一次。只统计冻结阶段，不把放行后的业务查询计入。
- 每组跑下表 6 种授权，共 4×2×2×6=96 个独立用例。表内放行表示继续原核对流程，不要求采纳赛果。

|授权|路径①②③|路径④|放行 reason|
|---|---|---|---|
|无|拦截|拦截|无|
|仅 C|拦截|拦截|无|
|仅 A|放行|拦截|reverify_match_ids|
|仅 B|放行|放行|reverify_match_ids|
|全局|放行|放行|allow_historical_reverify|
|全局加 A|放行|放行|allow_historical_reverify|

拦截断言 kind=unchanged、ignored=true、match_id=B、放行日志 0 条。除测试钩子自身和首次建映射外，比赛、同步成功记录、观测、异常、警告快照无新增或变更。放行断言进入后续核对且 historical_reverify_override 恰好 1 条，校验 provider、provider_match_id、match_id=B、reason。仅按 event 筛选日志，mapper 控制台诊断与持久警告分开核对。稳定库首关联后再同步不重复建映射。

保留有预测、无预测仓储、非批量、恰在冻结线、真实改期、上游开球缺失、S5、entityFailed、无法关联的既有边界测试。上游时间缺失在已有映射路径验证，不强制缺失数据首次建映射。若新增测试揭示偏差，只修对应冻结入口或原编号传递，禁止反查其他历史别名。

## 7. F03 终态清理补验

在 my-predictions 页面测试使用真实工具，对首屏、静默、自动空页续查分别跑无 code 401、409 USER_DELETED、404 USER_NOT_FOUND，依次展示 unauthorized、userDeleted、userNotFound。每组独立构造 true、数字、ownerless、session、owned A+B、session+B 六种初始状态，共 54 例。ownerless 和 session 以未知 ID 起始，owned 以 A 起始。session+B 先写 B 持久条目再创建未知内存提交。

- [ ] 终态立即清 items、weeks、游标、hasMore、loadingMore 和分享候选，关闭面板。只丢弃请求开始时仍未变化的标记，session 内存归空。读取 B 前后比较实际存储及版本，原有 B 不变，无 B 不生成 B。
- [ ] 新提交使版本变化时展示终态并保留新版本。owned A 暂缺 ID 时保留 A。手动分页终态只清展示，不消费首屏标记。其他 404/409、429、网络错误和 5xx 保留标记。成功 200 继续 WT-07 的续登录合并语义。

## 8. 交付与验收

在实施 worktree 根目录执行。依赖缺失先 npm ci。回归使用实际提交，不将临时复现实验计入项目测试数。

```sh
git rev-parse HEAD
git diff --check e4f93b4
npm test -- miniprogram/services/api.test.mjs miniprogram/services/auth.test.mjs miniprogram/services/share-card.test.mjs miniprogram/pages/share-card
npm test -- miniprogram/utils/predictions-dirty.test.mjs miniprogram/pages/my-predictions
npm test -- miniprogram/pages/match-detail miniprogram/pages/matches
npm test -- src/application/provider-cross-source.test.ts src/application/provider-fixture-sync.test.ts
npm run typecheck
npm run build
npm test
```

微信开发者工具逐项记录页面状态、请求次数、菜单、按钮、游标是否携带及标记版本。不得附令牌、签名、真实账号和完整请求地址。

- [ ] 冷启动有参卡只请求 1 次，再返回静默 1 次。无参选择页换号请求 0 次。登录返回合并重载 1 次。
- [ ] 旧服务端时间迟到仍按原截止点关闭，任意时刻有效定时器至多 1 个。本人视角点击无预填。
- [ ] A 卡隐藏换 B，返回失败也不显示或转发 A。预测页换号无旧记录、旧游标或旧分享候选。
- [ ] 提交立即返回，迟到成功后下一次显示只刷新 1 次。退出重新登录后无跨账号标记误消费。

|验收项|测试提交 / 修复提交|命令或操作、通过 / 失败 / 跳过、证据|状态|
|---|---|---|---|
|R01-A/B、T01|3e67fb2|`vitest run miniprogram/services/api.test.mjs miniprogram/services/share-card.test.mjs miniprogram/services/profile.test.mjs miniprogram/pages/share-card`：218 通过（新增身份快照/禁写/重发/传输参数与页面集成用例）|通过|
|R02、R06、R07、T02|3e67fb2|`vitest run miniprogram/utils/predictions-dirty.test.mjs miniprogram/pages/my-predictions`：173 通过（新增归属表 6 例、旧回调 18 例、隐藏合并 3 例、卸载隔离 11 例）|通过|
|R03、R04、R05、R08、T05|3e67fb2|`vitest run miniprogram/pages/share-card`：81 通过；T05 已替换恒真断言，验证首屏 9→13、总请求 2、锁与队列收尾|通过|
|T03、T04、F03 补验|3e67fb2|`vitest run miniprogram/pages/match-detail`：49 通过（跨页 18 例，9 例 3×3 矩阵 + 零写入/身份边界）；`vitest run src/application/provider-cross-source.test.ts src/application/provider-fixture-sync.test.ts`：186 通过（新增 96 例授权矩阵）；F03 54 例含在 my-predictions 154 例内|通过|
|F01～10、WT-01～10、分享轮次、OpenAPI、欧冠文案|3e67fb2|`npm test`：321 文件通过、12 跳过；4737 通过、49 跳过、0 失败；无新增失败|通过|
|类型、构建、全量测试、差异检查|3e67fb2|`npm run typecheck` 退出 0；`npm run build` 退出 0；`npm test` 0 失败；`git diff --check e4f93b4` 退出 0|通过|
|微信开发者工具四组场景|待执行|当前环境无微信开发者工具；未执行范围：冷启动/返回、定时器唯一性、隐藏换号、提交迟到刷新|未执行|

**送审标准**　逐一填写 R01～R08 和 T01～T05 的实测结果，9 个原失败断言全部转绿，新增矩阵无缺项，原回归无新增失败，类型和构建通过，人工验收有记录。环境受限的项目记录命令、错误、未执行范围和复跑结果，禁止将跳过或未执行标为通过。任一必验项缺证据时保持待验收，禁止标记本轮全部完成。

## 9. 提交 `3e67fb2` 独立 Code Review 遗留问题与修复口径（R09～R13）

**复核范围与实测基线**　在 `/root/.local/share/opencode/worktree/0dd671/fix-audit-followup` 对 `3e67fb2` 全量变更逐行审查，并实测以下校验全部通过：
- 定向 12 个测试文件（`api`、`auth`、`share-card` 服务与页面、`profile`、`predictions-dirty`、`my-predictions`、`match-detail`、`provider-cross-source`、`provider-fixture-sync`）：629/629 通过。
- `tsc -p tsconfig.json --noEmit` 与 `tsc -p tsconfig.build.json`：均退出 0。

R01～R03、R05～R08、T01～T05、F03 主体实现扎实，但发现 5 项遗留问题（2 项 P1 阻断合并、2 项 P2、1 项 P3），需在当前 worktree 补齐后再合入 main：

|编号|优先级|影响模块|问题摘要|
|---|---|---|---|
|R09|P1（阻断）|`miniprogram/pages/share-card/share-card.js`|静默刷新 Promise `reject` 漏做身份冲突校验；错误态且隐藏时收尾误置 `refreshPending=true`|
|R10|P1（阻断）|`miniprogram/services/share-card.js`|客户端仍用 `/^\d{2}$/` 本地拦截非两位数字 `round_id`，导致杯赛/欧冠分享卡在真机无法发出请求|
|R11|P2|`miniprogram/pages/share-card/share-card.js`|接收页 `resolveOwnerIdentityFallback` 资料与缓存冲突绑定新身份后漏调 `syncOwnerView()`|
|R12|P2|`miniprogram/pages/share-card/share-card.js`|HTTP 登录取消返回漏清 `clockFloorMs`、`loginReturnContext`、`refreshPending`、`leftWhileLoading` 及卡片/菜单|
|R13|P3|`miniprogram/services/api.js`|`authPreparer` 非 200 短路分支仍经过外层 `.then(finish)`，存在未发业务请求却触发身份记录的防御缺口|

### 9.1 R09 · P1 · 静默刷新 `reject` 身份守卫与错误态收尾边界

**位置**　`miniprogram/pages/share-card/share-card.js` L977–1001（`silentRefreshCard`）。

**问题**
1. `.catch()`（L982）直接吞错返回 `undefined`，收尾 `.then()`（L986）仅调用只读 `this.ownsRequest(context)`，未调用 `this.guardContext(context)`。当静默刷新 Promise 发生真实 `reject` 且在途期间已换号（同代次 `A→B`）或换代次时，不会触发 `invalidateForIdentityChange`，旧账号 A 的卡片继续留在界面且 B 不重载（现有 R04 用例用 `wx.request.fail()`，在 `api.js` 中会 resolve 为 `statusCode: 0`，未覆盖真实 reject）。
2. 收尾 `.then()`（L988–999）未判断 `this.data.state !== "card"`。当 `applyRefreshResult` 已因 401/404/409 或预览身份冲突切到 `state === "error"` 且此时页面隐藏时，L992 会误将 `this.refreshPending = true` 重新置起。

**锁定修复口径**
1. `.catch()` 改为：先执行 `if (!this.guardContext(context)) return undefined;`；若因身份失效触发清理与重载，直接返回。
2. 收尾 `.then()` 入口将 `if (!this.ownsRequest(context)) return;` 改为 `if (!this.guardContext(context)) return;`（保证先只读判归属，再判身份；已过期请求零副作用，当期请求若身份失效立即作废旧卡并按可见性决定重载或置 `pendingContextReload`）。
3. 释放 `this.cardInFlight = false` 后，若 `this.data.state !== "card"`（含 `error`、`picker`、`loading`），立即 `return undefined`，禁止置 `refreshPending = true`、禁止合并补刷、禁止挂截止定时器。

**验收**
- [x] 在 `share-card.test.mjs` 补测真实 `Promise.reject(new Error("network"))` 下的同代次 `A→B` 与换代次（分别测可见与隐藏）：可见时旧卡立即清空、B 发起全量请求并持锁；隐藏时旧卡清空、请求增量 0、下次显示仅发 1 次重载。
- [x] 补测静默刷新返回 `401` 或预览身份冲突且页面已隐藏时：`state === "error"`、`card === null`、`cardInFlight === false`、`refreshPending === false`、无定时器。

### 9.2 R10 · P1 · 小程序分享卡服务层放开杯赛/欧冠 `round_id` 校验

**位置**　`miniprogram/services/share-card.js` L7–9、L38–40、L60–62 及 `miniprogram/services/share-card.test.mjs`。

**问题**　后端 `src/application/share-card.ts` 与 `src/api/v1/openapi.yaml` 已放开最长 64 字符的杯赛/欧冠混合轮次（`1st-round`、`3rd-round`、`1-8-finals`、`matchday-17`、`636`、`semi-final`），但小程序客户端服务层 `miniprogram/services/share-card.js` 仍硬编码 `isTwoDigitRoundId`（`/^\d{2}$/`），本地直接返回 `422 VALIDATION_ERROR`，导致真机无法打开任何非两位数字轮次的分享卡。

**锁定修复口径**
1. 删除 `isTwoDigitRoundId`，替换为与后端完全一致的 `isValidRoundId`：
   - `const ROUND_ID_MAX_LENGTH = 64;`
   - `const ROUND_ID_PATTERN = /^(?:[0-9]{1,4}|[A-Za-z][A-Za-z0-9_-]{0,63}|[0-9]+[A-Za-z_-][A-Za-z0-9_-]*)$/;`
   - 规范化函数 `normalizeRoundIdInput(value)`：仅接受非空 `string` 或有限 `number`，转为 `String(value).trim()`，其余返回 `""`。
   - 合法条件：`text.length > 0 && text.length <= ROUND_ID_MAX_LENGTH && ROUND_ID_PATTERN.test(text)`。
2. `getMyShareCard` 与 `getShareCardForUser` 均先用 `normalizeRoundIdInput(roundId)` 校验；非法时返回 `validationError("roundId 格式非法")`；合法时将 `text` 原样传给 `shareCardQuery`（保留原始大小写和符号，不做展示改写）。
3. 保留 `leagueId`、`seasonId`、`userId` 原有校验及 `recordSelfIdentity: false` 传参不变。

**验收**
- [x] 在 `miniprogram/services/share-card.test.mjs` 补测：`01`、`1234`、`636`、`semi-final`、`1st-round`、`3rd-round`、`1-8-finals`、`matchday-17` 及 64 字符合法串在本人预览与公开查询均通过校验并透传原始 `round_id`。
- [x] 补测：`""`、`null`、`undefined`、`12345`、65 字符串、含空格或 `/` 的非法串均本地返回 422 且底层 `request` 调用 0 次。

### 9.3 R11 · P2 · 接收页资料冲突绑定缓存身份后立即重算视角

**位置**　`miniprogram/pages/share-card/share-card.js` L1095–1099（`resolveOwnerIdentityFallback`）。

**问题**　接收页以未知身份（`authUserId = null`）打开分享者 B 的卡片并发起 `getMyProfile`（请求发出时为 A）。响应返回前外部向本地缓存写入 `storedUserId = B`（同代次）。随后 `getMyProfile` 返回 `A`：L1075 `guardContext` 放行，L1096 命中 `storedUserId && storedUserId !== myUserId` 后调用 `this.syncAuthContext()` 仅将 `this.authUserId` 绑定为 `B` 并返回 `false`，随即直接 `return`，漏调 `this.syncOwnerView()`，导致 B 仍停留在好友视角且跟单按钮未收起。

**锁定修复口径**
1. 将 L1096–1099 改为：
   ```js
   if (storedUserId && storedUserId !== myUserId) {
     if (!this.syncAuthContext()) this.syncOwnerView();
     return;
   }
   ```
2. 边界：若 `syncAuthContext()` 返回 `true`（已触发换号/换代次清理与重载），直接结束；若返回 `false`（仅从未知绑定为 `storedUserId`），立即执行 `this.syncOwnerView()` 按最新 `rawPayload` 重算本人视角并重绘，不发额外卡片请求。

**验收**
- [x] 补测未知身份打开分享者 B 的接收页，发起资料请求后外部缓存写入 B，迟到资料返回 A：断言 `auth_user_id` 仍为 B（写入 0 次）、`ownerView === true`、跟单按钮收起、点击无预填、卡片请求无新增。

### 9.4 R12 · P2 · HTTP 登录取消返回完整清理敏感状态

**位置**　`miniprogram/pages/share-card/share-card.js` L422–430（`onShow` 登录返回分支）。

**问题**　HTTP 登录未成功返回时，未清理 `clockFloorMs`、`loginReturnContext`、`refreshPending`、`leftWhileLoading`，也未同步清空可能残留的 `this.data.card` 与关闭分享菜单。

**锁定修复口径**
1. 在 L422–430 的未登录返回分支补齐清理：
   `this.clockFloorMs = null; this.loginReturnContext = null; this.refreshPending = false; this.leftWhileLoading = false;`
2. 若 `this.data.card !== null`，执行 `this.setData({ card: null })`，并统一调用 `this.syncShareMenu()`。保持原有错误页文案与 0 次卡片请求不变。

**验收**
- [x] 补测 HTTP 登录取消返回后：`clockFloorMs === null`、`loginReturnContext === null`、`refreshPending === false`、`leftWhileLoading === false`、`data.card === null`、分享菜单关闭、卡片服务请求 0 次。

### 9.5 R13 · P3 · `api.js` 准备鉴权失败短路不进入身份记录

**位置**　`miniprogram/services/api.js` L395–399（`request`）。

**问题**　`authPreparer` 返回非 200 时直接短路返回 `authResult`，但外层仍串联了 `.then(finish)`；若 `authPreparer` 返回 `statusCode: 201` 且带 `data.user_id`，未发业务请求也会进入 `recordSelfIdentityUserId`。

**锁定修复口径**
1. 仅对实际执行的 `dispatch(false)` 串联 `.then(finish)`：
   ```js
   return Promise.resolve(authPreparer()).then((authResult) => {
     if (authResult && authResult.statusCode !== 200) return authResult;
     return dispatch(false).then(finish);
   });
   ```

**验收**
- [x] 在 `miniprogram/services/api.test.mjs` 补测：`authPreparer` 返回 `{ statusCode: 201, data: { user_id: "u-prep" } }` 时，业务请求 0 次且 `auth_user_id` 写入 0 次。

### 9.6 R09～R13 复验记录（5536f0c）

- 定点 12 个测试文件：669/669 通过（复核基线 629 + 新增 40）。
- `npm run typecheck`、`npm run build`：退出 0。
- 全量 `vitest run`：321 文件通过、12 跳过；4777 通过、49 跳过、0 失败。
- 未执行：微信开发者工具人工场景（当前环境无工具链），保持待人工验收。

## 10. 提交 `5536f0c` 独立复核与修复任务（R14～R17）

2026-12-14 · 追加版 · **待开发、待验收**。继续使用本文件和原 worktree，基线为 `5536f0cc0026c8dd5512c7fe648fcc7419f3ec7c`。以下路径相对仓库根目录，行号指该提交。本节补充第 4 节及第 9 节，冲突处以本节为准。保留 R09～R13 已通过的指定场景，禁止回退相关修复。

独立复核在临时副本运行原有 13 个文件，672 项通过。另加的下表 4 个断言在 `3e67fb2` 和 `5536f0c` 各失败 4 项，均为遗留问题。临时断言未进入分支，必须在仓库重建。第 9.6 节是上次开发端记录，本次独立复核未重跑全量、类型、构建或微信人工验收。未核对生产目录中是否存在带前导零的三、四位编号。

|编号|优先级|基线复现及实测|修复后的必验结果|
|---|---|---|---|
|R14|P1，阻断|A 预览已显示，换 B 后球队查询返回 500，远端解析为 null，仍为 card|可见时 A 卡立即清空，B 首屏挂起期间为 loading，锁属于 B|
|R15|P2|接收卡请求期间未知→本人 A，响应展示本人视角；同代次缓存又为空，点击实际带 prefill_home=2 和 prefill_away=1|页面与请求均记住 A，跳转不含任何比分参数|
|R16|P2|接收者身份未知，资料请求途中缓存恢复为分享者 B，资料返回 500，ownerView 仍为 false|响应处理结束即为本人视角，跟单按钮收起，不依赖点击或再次显示|
|R17|P2|签名接收链接 round_id=001，经真实页面和服务发出的 HTTP 请求变成 01|发出的编号仍为 001，原分享凭证与编号对应|

**实施顺序**　第一批同时处理 R14～R16，共用一个守卫。第二批处理 R17。每批先提交可复现的失败测试，再提交修复及其余边界测试。第三批执行第 10.6 节回归。只修改小程序源文件、测试及验收记录，不改服务端接口、签名算法、数据库、存储键和 dist。不得以缺少生产样例为由跳过 R17。

### 10.1 R14～R16 共用的身份判断顺序

**位置**　`miniprogram/pages/share-card/share-card.js` 的 ownsRequest、guardContext、bindIdentity、syncOwnerView、resolveOwnerView、resolveOwnerIdentityFallback、hydrateFavoriteTeam。复用现有方法，不另建第二套身份状态。

每次异步回调均按以下顺序执行。只有守卫返回 true 才能读取并应用业务结果。成功、空值、非 200、真实 reject、静默收尾全部适用。

1. 先用 ownsRequest 只读检查页面存活、上下文对象、serial 和全部路由字段。失败立即退出，不读取或绑定新身份，不更新页面、锁、菜单、队列、缓存、计时器，不发请求。
2. 读取实时身份。请求、页面、实时三方任一代次不一致，或任意两个已知非空 ID 不一致，调用 invalidateForIdentityChange(live) 一次并返回 false。当前回调不再执行任何业务或收尾动作。可见且路由完整立即全量一次；隐藏只置 pendingContextReload，返回仅重载一次；picker 保持零请求。
3. 同代次无冲突时取有效 ID，优先级为实时 ID、页面已确认 ID、当前请求已确认 ID。三者都空时保持未知。有效 ID 非空而页面或请求尚未绑定时调用 bindIdentity，补齐两处，不写存储。已确认 A 后实时为空仍保留 A。换代次不得从旧请求恢复 A。
4. 调用 syncOwnerView()。该函数只对已展示的卡和最新 rawPayload 生效，视角变化才 rerenderCard。随后返回 true。全量首屏尚无卡时不渲染，由本次 200 的 resolveOwnerView 使用同一有效 ID 生成首张卡。重绘不重置 receivedAtMs、generatedAtMs、clockFloorMs，不发卡片请求。不得把分享者 ID 当作本人绑定。

公共守卫按以下逻辑落地，保留原方法名。bindIdentity 必须同步页面与当前请求对象。

```js
guardContext(context) {
  if (!this.ownsRequest(context)) return false;
  const live = this.resolveLiveIdentity();
  if (this.isIdentityConflict(context, live)) {
    this.invalidateForIdentityChange(live);
    return false;
  }
  const id = live.userId || this.authUserId || context.authUserId;
  if (id && (!this.authUserId || !context.authUserId)) {
    if (!this.bindIdentity(id)) return false;
  }
  this.syncOwnerView();
  return true;
}
```

守卫只处理当前已确认身份。仅有效本人预览或本人资料返回的新 ID 可通过 confirmSelfIdentity 写入缓存，其余场景禁止写入。保持第 2 节 API 禁写开关及重试透传规则。不要在 syncOwnerView 或 rerenderCard 内反向调用 guardContext。

### 10.2 R14 · 球队与资料补全的失败、空值和过期回调

**位置**　`miniprogram/pages/share-card/share-card.js` L1079–1125、L1128–1169；测试在同目录 `share-card.test.mjs`。球队服务返回 null 是正常失败路径，和 Promise reject 分别测试。

- hydrateFavoriteTeam 在 await resolveFavoriteTeamRemote 返回后第一步执行 guardContext，第二步才允许 `if (!resolved) return`。catch 第一行同样执行守卫。守卫通过但查不到球队时保留原兜底，不弹错误、不重新请求、不修改 cardInFlight。成功时继续检查当前卡、删除状态和 favoriteTeamId。
- resolveOwnerIdentityFallback 在 await 返回后先守卫，再判状态、data 和 user_id；catch 也必须守卫。保留 R11 的冲突资料拒写规则。两个补全方法都不得自行清锁或消费 refreshPending。
- 触发身份失效后，即便外层 Promise 继续进入收尾，也只能由新请求持锁。禁止补全代码直接调用 loadCard 造成双重加载。

**验收**　每例先确认补全网络请求已发出、卡已展示，再改变身份，最后释放补全 Promise。新账号响应保持挂起，先验中间态再验最终态。

- [x] 球队 HTTP 500 经真实 teams 服务解析为 null、直接返回 null、真实 reject 三条路径，分别覆盖同代次 A→B、代次变化但 ID 相同，均测可见和隐藏。可见时旧卡、rawPayload、ownerView、旧定时器及分享菜单清空或关闭，新增全量 1 次且新锁为 true；隐藏时新增 0 次、pendingContextReload=true，返回新增 1 次。新响应成功后显示新卡、锁释放。
- [x] 同账号失败保留卡片和占位资料，无新增卡片请求。旧序号及卸载分别释放成功、null、reject，断言相对释放前 setData、账号写入、菜单调用、请求次数增量均为 0，锁、队列和计时器句柄原样保留。
- [x] 本人资料真实 reject 时换代次，分别验证可见、隐藏处理。过期资料回调不得重载或绑定身份。网络 fail 被 API 转成 statusCode=0 的场景不能代替真实 reject。

### 10.3 R15 · 接收页在途首次确认身份后再次暂缺

**位置**　同一页面 L681–689、L740–750、L928–954、L1023–1049 及点击入口。

- 首屏与静默 200 均通过 10.1 绑定。resolveOwnerView 和 syncOwnerView 统一使用 resolveEffectiveUserId()，实时为空时使用本代次保留 ID。readAuthSession 仅用于判断会话是否有效，不能覆盖已确认身份。接收页判断本人只比较有效 ID 与当前 payload.user_id。
- onMatchTap 和 onFollowTap 在身份同步后重新读取当前比赛。本人视角跳转只带 match_id，不拼接空的比分字段。若真实换号导致上下文失效，本次点击不得导航。

**验收**

- [x] 首屏、静默各一组，使用未截止、允许跟单、比分 2 比 1 的比赛。请求开始时无账号，先写入外部缓存 A，再返回分享者 A 的卡。立即断言 authUserId 和 requestContext.authUserId 都为 A、ownerView=true、canFollow=false，页面写账号 0 次。
- [x] 同代次移除缓存且不触发 onShow，分别点击整卡、跟单入口。比赛 ID 为 match-open 时 URL 精确等于 `/pages/match-detail/match-detail?match_id=match-open`。继续模拟 A→空→B，按 10.1 清卡重载一次。
- [x] 对照例中分享者为 B、已确认本人为 A。A 暂缺仍为好友视角，未截止可预填，截止后不可预填。预览始终为本人视角。

### 10.4 R16 · 资料失败时依据已恢复身份立即重算视角

**位置**　同一页面 L1079–1125。无需等待 getMyProfile 成功才确认缓存中的账号。先执行 10.1，再处理资料。请求起始未知、回调时缓存已为 B、分享者为 B、代次未变化时，以下各行均在回调结束后、任何点击或再次 onShow 之前验收。

|最终资料结果|固定处理|
|---|---|
|200，返回 A|拒绝冲突资料，缓存保持 B|
|200，返回 B|沿用 B，不重复写入|
|200，无 data 或缺少 user_id|分别测试，保留 B|
|401、429、500|分别测试最终业务响应，保留 B|
|网络 fail 转 statusCode=0、真实 reject|分别测试，保留 B|

- [x] 每例页面与当前请求均绑定 B，ownerView=true、canFollow=false，缓存写入增量 0，卡片请求增量 0。点击后 URL 无比分。HTTP 自动恢复鉴权时以最终响应为准，测试必须保证回调时缓存 B 仍有效。
- [x] 回调时缓存仍为空且资料失败，保持未知和好友视角。缓存为空、有效资料首次确认 B，写入 1 次并立即重算。若请求或页面曾确认 A 后实时变 B，优先换号重载，不能按“首次确认 B”就地保留卡片。
- [x] 静默刷新过程中外部首次确认本人，随后返回 429、500 或真实 reject，分别验证保留最新本人视角、无重复卡片请求、无重复计时器。原有同账号限流取消立即补刷的规则不变。

### 10.5 R17 · 业务轮次保留原值，单数字旧入口单独兼容

**位置**　`miniprogram/pages/share-card/share-card.js` L50–55、onLoad、登录返回和转发；`miniprogram/pages/my-predictions/my-predictions.js` L72–105、sortedRounds、buildShareRoundChoices、onShareRoundChange、navigateToShareCard；`miniprogram/services/share-card.js` L3–22。服务端对照 `src/provider/fixture-mapper.ts` L84–106 和 `src/application/share-card.ts` L230、293、323。

**固定规则**

1. 新建 `miniprogram/utils/round-id.js`，导出 `normalizeRoundIdInput(value)`、`normalizeRoundId(value, { preserveSingleDigit = false } = {})`、`isValidRoundId(value)`。将 R10 的 64 字符上限、正则和输入类型规则原样移入该模块。服务和两个页面均引用此模块，删除各自重复实现。同步更新所有受影响的 CommonJS 测试加载器，加载真实工具。
2. normalizeRoundIdInput 只接受字符串和有限数字，转字符串并去首尾空白，其余返回空串。normalizeRoundId 对空串返回 null。仅当 preserveSingleDigit=false 且文本恰好为一个 ASCII 数字时左补一个 0，其余非空文本原样返回。禁止对编号做 Number、parseInt、截断、大小写替换或去前导零。服务层只做 normalizeRoundIdInput 和 R10 格式校验，不负责补零。
3. 分享卡 onLoad 先读取 user_id 和 share_token。仅接收页且去首尾空白后 share_token 非空时传 preserveSingleDigit=true，保留单数字签名原文。无签名旧链接、预测页普通预览入口继续执行单数字补零。无 user_id 的孤立 token 不启用签名模式。登录重试、静默刷新、换号重载沿用已确定的 selectedRoundId，不再二次转换。转发好友和朋友圈直接使用响应 card.roundId，禁止用展示文本重建编号。
4. 预测页的目录、记录候选、选中值及导航共用上述无签名规则。按规范化后的完整字符串去重，01、001、0001 必须是三个不同候选。排序可比较数字大小，但只用于决定顺序，同数值按原输入顺序稳定排列，禁止写回数字值。展示继续用 formatRound，点击按索引取对应原编号，不能按文案查找。
5. 完整路由中的非空非法编号交给服务本地返回 422 VALIDATION_ERROR，不发送 HTTP 或 Cloud 请求，不得自动改成另一个合法编号或重试。空值和缺参页面仍按 R08 进入 picker，直接调用服务传空值仍返回 422。服务端目录精确匹配和签名校验保持不变。

|输入|无签名页面传给服务|带签名接收页传给服务|服务直接调用|
|---|---|---|---|
|1|01|1|1|
|01、001、0001、0100、636、1234|各自原样|各自原样|各自原样|
|1st-round、3rd-round、1-8-finals、matchday-17、Semi_Final|各自原样|各自原样|各自原样|
|00001、12345、65 字符串、含内部空格或斜杠|不改写，本地 422|不改写，本地 422|本地 422|

**验收**

- [x] 在 `miniprogram/utils/round-id.test.mjs` 覆盖表格及 64 字符合法边界、空值、非有限数字。服务测试覆盖预览和公开接口，保留 recordSelfIdentity=false、auth=optional 和 token 传输行为。
- [x] 预测页同一赛季同时提供 01、001、0001，分别从目录选择和记录快捷入口进入预览。断言三个候选均存在、导航参数正确。对 001 完整串联目录→预览→分享→接收→再次转发，逐跳检查编号。
- [x] 页面集成用真实 share-card 服务和 api.js，HTTP 检查实际 URL，Cloud 检查实际 query。分别验证带凭证的 1、001、0001 和无凭证的 1；登录返回、静默刷新后编号不变。非法长数字两种传输均 0 次网络调用。
- [x] 后端测试在同赛季目录同时放入 01 和 001，使用需要分享授权的未截止场次。001 的凭证配 001 能返回对应未截止内容，配 01 不得取得该授权。只改测试，不改签名实现。保留欧冠文案、杯赛混合编号和 OpenAPI 回归。

### 10.6 本轮交付与合并条件

在原 worktree 执行以下命令，替换第 8 节本轮差异检查基线。每例使用可控 Promise、独立存储和时钟。临时探针要改写为仓库中的长期用例。提交前检查新增文件已纳入版本控制。

```sh
git rev-parse HEAD
git diff --check 5536f0c
npm test -- miniprogram/pages/share-card miniprogram/services/teams.test.mjs miniprogram/services/api.test.mjs miniprogram/services/auth.test.mjs miniprogram/services/profile.test.mjs
npm test -- miniprogram/utils/round-id.test.mjs miniprogram/services/share-card.test.mjs miniprogram/pages/my-predictions miniprogram/pages/match-detail miniprogram/utils/predictions-dirty.test.mjs
npm test -- src/application/share-card.test.ts src/api/v1/openapi-share-card-round.test.ts src/application/provider-fixture-sync.test.ts
npm run typecheck
npm run build
npm test
```

微信开发者工具在第 8 节基础上补验换号期间球队查询失败、资料失败后本人按钮收起、同代次缓存暂缺后点击无预填、001 分享链接往返。记录实际轮次、请求次数、页面状态、按钮和导航是否含比分，不记录真实凭证或账号。生产目录核对沿用首轮 02，只读记录覆盖范围、最大长度、前导零和不兼容样例；无权限或无数据时单列待验收。

|验收项|测试提交 / 修复提交|命令、结果及证据|状态|
|---|---|---|---|
|R14 球队与资料补全失败隔离|b329fb5|share-card 页面 24 例：500/null/reject × 换号/换代次 × 可见/隐藏，另有同账号保留、过期与卸载零副作用、资料真实 reject|通过|
|R15 首次确认与同代次暂缺|b329fb5|share-card 页面 6 例：首屏/静默绑定、缓存暂缺双入口无预填、A→空→B 重载、对照视角|通过|
|R16 资料结果矩阵及静默失败|b329fb5|share-card 页面 15 例：200 A/B、无 data、缺 user_id、401/429/500/网络 fail/真实 reject、首次确认与换号优先|通过|
|R17 编号透传、签名对应、双传输|b329fb5|round-id 16 例、服务 53 例、页面集成 9 例、预测页 3 例、后端签名 1 例；8 组定向命令 272/294/190 全通过|通过|
|R01～R13、T01～T05、类型、构建、全量|b329fb5|`npm run typecheck`、`npm run build` 退出 0；全量 322 文件通过、12 跳过，4855 通过、49 跳过、0 失败|通过|
|微信人工与目录核对|待执行|当前环境无微信开发者工具与生产目录权限；未执行换号球队失败、资料失败按钮、缓存暂缺点击、001 往返及首轮 02 目录核对|未执行|

**合并条件**　R14 为 P1 阻断项。R14～R17 四个原复现用例及本节扩展矩阵全部通过，既有测试无新增失败，类型和构建通过，人工及目录核对有证据后方可标记本轮完成。未执行、跳过、环境失败分别列明，不能用前一轮结果替代。

### 10.7 R14～R17 复验记录（b329fb5）

- 定向三组命令：272 / 294 / 190 项通过。
- `npm run typecheck`、`npm run build`：退出 0。
- 全量 `vitest run`：322 文件通过、12 跳过；4855 通过、49 跳过、0 失败。
- `git diff --check 5536f0c`：退出 0。
- 未执行：微信开发者工具四组场景与生产目录编号核对，待人工补验。
