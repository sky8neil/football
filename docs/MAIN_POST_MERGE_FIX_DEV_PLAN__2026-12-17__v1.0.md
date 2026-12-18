# main 合并后功能回归修复开发计划 v1.0

2026-12-17 · 当前待开发任务见[第六轮复审](#round-6)。第四、第五轮原始场景已通过，以下保留历史开发记录供回归。行号以各轮复审时的工作区为准，代码变动后按函数名查找。

| 编号 | 优先级 | 触发条件 | 验收目标 |
|---|---|---|---|
| R4-01 | P1 | 同条件首屏刷新期间，提交被服务端以 409 PREDICTION_LOCKED 拒绝 | 当场关闭预测入口，旧首屏不能重新开放，刷新结束后补查 |
| R4-02 | P2 | 续页与静默刷新重叠，较早请求晚到且含同一比赛 | 旧资格不回写，新增比赛、暂存转确认和游标推进仍正常 |

## 两项共用的实现约定

主要修改 [matches.js](../miniprogram/pages/matches/matches.js)，在 [matches.workflow.test.mjs](../miniprogram/pages/matches/matches.workflow.test.mjs) 补测试。先实现下面的顺序控制，再分别接入 409 和分页分支。无需改服务端接口。保留同条件刷新时其他比赛可操作、跨条件旧列表禁用的行为。

### 1. 区分列表轮次和单次请求顺序

- 保留 requestSerial 判定首屏轮次，继续检查登录代次、queryKey、选中条件、游标和页面生命周期。不要为静默或续页递增 requestSerial。
- 将 silentSerial 扩展为页面共用的单调序号，例如 nextListSeq()。在 [loadFirstPage 的两条查询路径](../miniprogram/pages/matches/matches.js#L616)、[silentRefreshAfterSubmit](../miniprogram/pages/matches/matches.js#L1277) 和 [fetchNextPage](../miniprogram/pages/matches/matches.js#L1409) 实际调用 listMatches 前分配，透传给归并函数。自动续页和重试同样分配。收到有效封盘拒绝时也从同一序列取号，作为已知封盘的时间顺序。不能在列表响应返回时才取号。
- 用页面实例上的 Map 保存每场最近采纳的序号及资格字段。键包含登录代次、联赛、日期、match_id。复用现有 scope 构造比赛作用域。替换仅静默请求使用的 acceptedSilentSerialById 和 silentFallbackSerials，避免两套顺序判断。记录需跨同条件首屏重建保留，尤其不能在 [创建新 listRound](../miniprogram/pages/matches/matches.js#L823) 时清掉刷新期间刚收到的封盘。切换查询时隔离，换号和卸载时清理。只保存参与比较的数据，不在 Map 内缓存整张渲染卡片。

### 2. 按比赛归并，先校验作用域，再决定字段和成员

| 数据 | 采纳规则 |
|---|---|
| can_predict、can_predict_reason、is_prediction_closed | 同场按序号整组更新，旧响应不得拆开覆盖。旧行仍需进入新首屏时，从已采纳记录覆盖这三个字段 |
| my_prediction、资格取消提示、已提交状态 | 已有行遇到过期请求时保留新值，不能用旧空值清掉已提交信息。409 封盘不伪造预测。保留原 submittedMap 和幂等处理 |
| 比分、阶段、分钟、观测时间、时钟偏移 | 新请求沿用 mergeSnapshotItem 的倒退保护、正式纠错及终态规则。同场整行已由后发请求更新时，旧请求不得先写 snapshotStore。仅收到 409 时没有新比分，允许首屏按原规则补全观测，再覆盖封盘资格 |
| 成员顺序、暂存身份、hasMore、nextCursor | 由当前有效首屏或续页决定。静默响应仅更新已有行。单行过期不得使整页失效 |

在 [applyListResult](../miniprogram/pages/matches/matches.js#L772) 的首屏、续页和静默的有轮次、无轮次分支共用同一行级判断。只为实际采纳的 ID 推进序号。失败、空响应、未返回的 ID 不推进。某 ID 仅收到过 409 时需保留资格记录，不能因为没有较新完整行就丢掉该比赛。列表成员与资格分别处理，完整空首屏不得被旧记录重新填充。

## R4-01 · P1 · 首屏刷新期间丢失封盘结果

### 复现及根因

1. 固定同一登录用户、英超、2026-09-01。展示可预测比赛 A，server_now 为 09:49:59Z。
2. 触发同条件刷新 F。让服务端生成可预测的旧结果，暂缓返回。此时 refreshing=true，listInteractive=true。
3. 用户编辑并提交 A。POST 返回 409 PREDICTION_LOCKED。当前 [提交回调](../miniprogram/pages/matches/matches.js#L1255) 只收起编辑器、清理草稿并发起静默刷新。
4. 静默响应先返回 09:50:01Z 的已封盘 A，被 [refreshing 判断](../miniprogram/pages/matches/matches.js#L1297) 丢弃。F 随后返回旧 A。复审实测 showPredict=true、is_prediction_closed=false，再点预测可打开编辑器。

### 修复步骤

1. **立即应用服务端拒绝。** 在 onSubmitTap 的登录代次校验之后，分开处理两个 409。依照 [预测拒绝码映射](../src/domain/prediction-policy.ts#L149)，仅 PREDICTION_LOCKED 写入下列字段。MATCH_NOT_PREDICTABLE 可能对应 NOT_SCHEDULED 或 KICKOFF_UNCONFIRMED，保留其原有重新查询逻辑，禁止直接标成 CLOSED。

   ```js
   { can_predict: false, can_predict_reason: "CLOSED", is_prediction_closed: true }
   ```

2. **同步数据和事件。** 用提交时捕获的账号、查询和比赛 ID 写资格记录，标记此次更新来自封盘拒绝。收起编辑器，清理该次草稿、幂等键和旧错误。对当前仍展示的同作用域行同步修改 confirmedById 或 provisionalById，再调用 renderRoundList、listCounts 和 buildHintText。无轮次时更新 data.items 对应行再装饰。不能只改 showPredict。在 onPredictTap、onScoreTap、onSubmitTap 生成草稿、UUID 或发请求前检查最新资格。其他比赛和详情导航不受影响。
3. **延后补查。** 若当前作用域首屏正在刷新，登记待补查 ID，暂不发会被丢弃的静默请求。同一作用域多个拒绝合并为一次补查。若没有首屏在途，立即执行一次静默补查。不要简单删除 refreshing 检查，刷新前已发出的静默响应仍应失效。
4. **首屏完成时处理。** F 可以更新成员、分页和观测，但其序号早于封盘，A 在首屏落地时仍须关闭，不能先开放再等补查。当前有效首屏成功且 refreshing 已结束后，若目标仍在展示集合，使用当前 requestSerial 和查询发起补查。覆盖默认联赛与普通首屏两条成功路径。旧轮次、其他查询或过期 Promise 的 finally 不得消费新轮次任务。连续下拉时由最后一次有效首屏接管补查。
5. **失败与恢复。** 补查只查首屏时可能没有 A。请求失败、漏掉 A 或返回空数组均保留封盘，不做无限重试。首屏失败沿用错误页，重试成功后按新数据判断。完整空结果、切换查询或卸载时取消不适用的待补查，不向其他列表写入。只有封盘之后发起的有效请求明确返回 A 可预测且未封盘，才能解除本地关闭；仍须服从已提交等原有约束。

### 验收

在测试中用 loadPage、deferred、vi.waitFor 控制调用顺序。用真实 onPredictTap、onSubmitTap 触发提交。先等待 F 发出，再让 POST 返回 409。以下检查分别在 POST 完成后、F 落地而补查未完成时、补查完成后执行，不能只断言最终状态。

- 三个阶段 A 均显示 CLOSED，showPredict=false、editorVisible=false。原始行和展示行一致，openCount 不含 A。再次调用预测、改分及提交事件不生成新 UUID，不产生第二次 POST。可预测的 B 仍能编辑。
- F 在途时不发无效静默请求。F 完成后补查一次。补查返回已关闭、失败或缺少 A 均不重新开放。另测后续有效的新请求正式恢复 A，确认可以重新编辑。
- 覆盖先发 POST 再启动 F、连续两次刷新、两个比赛同时被拒绝、F 失败再重试、切换联赛、换号及卸载。旧回调不写当前作用域，不清除新任务。保留 [刷新前静默请求失效用例](../miniprogram/pages/matches/matches.workflow.test.mjs#L2994)。

## R4-02 · P2 · 旧续页把较新的资格覆盖

### 复现及根因

首屏 A、B，has_more=true、next_cursor=c1。先调用 onMore 发出续页 P 并挂起，再提交 B 触发静默请求 S。S 先返回已关闭 A，server_now=09:50:01Z。P 后返回旧可预测 A（09:49:59Z）以及新比赛 D。复审中 A 的服务器时间仍是 09:50:01Z，但 showPredict 恢复 true，编辑器可打开。

[续页归并](../miniprogram/pages/matches/matches.js#L892) 对重复 ID 直接重写 confirmedById。现有 [逐场静默序号](../miniprogram/pages/matches/matches.js#L1328) 只在两个静默响应之间比较，续页没有参与。

### 修复步骤

1. fetchNextPage 发出前固定本次序号、查询、登录代次、requestSerial 和 cursor。返回后保留已有过期校验。校验通过才进入 applyListResult；不能用较新静默请求的序号整体拒绝 P。
2. 在处理每个 rawItem 时先查最新轮次的 confirmedById 和 provisionalById，再按共用规则选择原始行。P 比 S 早且 A 已由 S 更新时，直接沿用最新 A，跳过旧 A 的快照写入。P 中的新 D 正常归并。反向场景也要处理，若 S 先发后到且 P 已更新 A，S 同样不得覆盖 A。
3. 将“选择行数据”与“确认本页成员”拆开。已有确认行保持原位置。暂存行即使沿用较新内容，只要 P 已包含该 ID，就从暂存集合移出并按 P 顺序确认一次。禁止在暂存转确认前直接 return。末页继续删除所有未确认的暂存行。
4. 从最新轮次统一渲染，更新计数、提示、loadingMore 和游标。即使本页所有重复行都沿用已有值，仍须消费本页游标。续页失败不推进序号和游标，允许同游标重试。静默请求不增删成员、不修改分页进度。

### 验收矩阵

| 发出及返回顺序 | 必须断言 |
|---|---|
| P 先发，S 先返回关闭 A，P 返回旧 A 和 D | 最终顺序 A、B、D，A 仅一行且保持关闭，B 保持已提交，D 可预测时 openCount=1。A 不能重新编辑或提交 |
| S 先发，P 先返回关闭 A 和 D，S 返回旧 A | A 仍关闭，D 不消失，游标不倒退。两个响应的 server_now 相同也应通过 |
| P 先发，后发的 S 失败、为空或仅更新 B | P 的 A、D 正常生效，B 保留较新结果 |
| A 为暂存行，S 更新 A，旧 P 返回 A 并结束分页 | A 保留新资格并转为确认行，暂存集合无 A，列表无重复。若末页未包含 A 则移除 |
| P 只含已更新的重复行且下一游标为 c2 | loadingMore=false，nextCursor=c2，下一请求使用 c2。失败重试及自动续页同样遵循序号规则 |
| S 或 P 晚于换号、切换筛选或新首屏返回 | 不污染新列表、快照、资格记录、计数或加载标记 |

## 交付与验证

每项先新增能在修复前失败的独立用例，测试名包含 R4-01 或 R4-02。复用现有页面测试工具，不调整线上分页大小。建议用小分页和受控 Promise 复现，不依赖真实时间等待。测试结束清理页面计时器并恢复模拟时钟。

从仓库根目录执行以下命令，确认两个编号都实际运行，再跑赛程页全部回归。

```sh
npm test -- miniprogram/pages/matches/matches.workflow.test.mjs -t 'R4-01|R4-02' --maxWorkers=2 --minWorkers=1
npm test -- miniprogram/pages/matches/ --maxWorkers=2 --minWorkers=1
git diff --check -- miniprogram/pages/matches/
```

交付时附两个问题修复前后的失败断言、测试结果和慢网验证记录。R4-01 记录 409 后、旧首屏落地后、补查后的按钮状态及 GET/POST 次数。R4-02 记录两种响应顺序下的比赛 ID、资格、计数及下一游标。未实测的场景单独标明。

---

<a id="round-5"></a>

## 第五轮复审与追加开发任务（2026-12-17）

第四轮两个原始复现脚本和赛程页 6 个测试文件、130 个用例已通过。以下两项另用可控请求顺序独立复现，尚未修复。测试数字不包含本节要求新增的场景。行号对应 main 的 5942bdb 加第四轮工作区改动。

| 编号 | 优先级 | 可见影响 | 验收目标 |
|---|---|---|---|
| R5-01 | P1 | 提交后切走再切回，成功、已提交或失败都可能一直显示“提交中” | 原请求结束后，当前同场卡片立即显示正确结果，无需再次刷新 |
| R5-02 | P2 | 首屏刷新期间收到 MATCH_NOT_PREDICTABLE，旧首屏仍允许再次提交 | 及时阻止重复提交，刷新后合并补查，按真实原因恢复或关闭 |

两个问题都涉及 [onSubmitTap](../miniprogram/pages/matches/matches.js#L1412)。建议先完成 R5-01 的回调归属与展示更新，再接入 R5-02。优先修改赛程页和 [matches.workflow.test.mjs](../miniprogram/pages/matches/matches.workflow.test.mjs)，无需变更 API、服务端资格规则或幂等键格式。

### R5-01 · P1 · 切回原筛选后提交结果未显示

**复现**　同一账号在英超 9 月 1 日打开比赛 A 的编辑器，提交后挂起 POST。切到 9 月 2 日，等列表 B 加载成功，再切回 9 月 1 日。此时首屏仍返回未提交的 A，页面保留 submitting。等首屏落地后才结束原 POST。复审分别使用真实日期切换事件和 180ms 防抖复现下表结果。执行 refreshFreshness 后状态仍未变化。

| POST 结果 | 内部 uiStates[key] | 实测 data.items 中的 uiState | 应显示 |
|---|---|---|---|
| 201 成功 | submitted_locked | submitting | 已提交及本次比分 |
| 409 PREDICTION_ALREADY_SUBMITTED | submitted_locked | submitting | 已提交，等待同步服务端真实比分 |
| 500 失败 | editing | submitting | 若仍可预测，恢复编辑并显示错误；否则收起 |

**根因**　[日期切换](../miniprogram/pages/matches/matches.js#L727) 会递增 queryEpoch，closeEditors 保留在途提交。[sameDisplayScope](../miniprogram/pages/matches/matches.js#L1446) 要求提交时和当前的 queryEpoch 相同。切回原查询后该条件仍为假，回调只更新内部记录，跳过卡片重绘。原 refreshAfterSubmit 又携带提交时的 requestSerial，被 [静默刷新入口](../miniprogram/pages/matches/matches.js#L1543) 拒绝。模板继续按旧 submitting 禁用按钮。

#### 修复顺序

1. **区分提交归属与页面归属。** 发出 POST 时保存 loginGeneration、原 queryKey、matchId、scope key、提交比分及本次请求标识。可用页面实例上的 Map 按作用域保存本次请求的唯一对象，防止旧回调覆盖同场新尝试。幂等键可能在重试时复用，不宜单独作为请求标识。在途标识只在对应请求完成时清理，换号和卸载同步清理。不同比赛互不阻塞。
2. **先结算原请求。** 沿用卸载和换号判断，仅当前账号、当前请求可以结算该 key。200/201 保留提交比分，已提交冲突沿用 pendingSync，不把用户这次输入冒充已存比分。仍按现有规则清理草稿、记录“我的预测”待刷新标记。普通失败沿用原重试幂等规则；资格已关闭时禁止因失败重新打开编辑器。已提交或已有服务端预测优先，迟到的失败不得覆盖它。异常、非标准响应及各 409 分支均需释放本次 submitting。
3. **重新判断当前屏幕是否展示同一行。** 结算后检查页面存活、登录代次相同、state 为 list、currentQueryKey() 与 itemsQueryKey 均等于原 queryKey、当前列表含该 matchId。满足时从**当前** listRound 原始行调用 renderRoundList 和 applyDisplayedListItems；无轮次时重新装饰当前 items。允许 A→B→A 后重绘。若用户仍在 B，只更新原 key 的记录，不改 B 的 items、错误提示、计数或游标，不请求 B。禁止把提交时保存的旧列表写回来。暂存行仍然禁用编辑。
4. **单独处理后续查询。** 保留 queryEpoch、requestSerial 对旧 GET 响应的隔离。不能通过全局删除代次判断解决问题。需要同步且原比赛重新可见时，用当前查询和当前 requestSerial 新发静默请求；首屏在途时走下文合并补查。渲染提交结果不依赖 GET 成功。补查失败不能把成功 POST 转成提交失败，不能自动重发 POST。
5. **避免恢复过期编辑器。** A 失败回调到达时若用户已在编辑另一场，保留 A 的可重试草稿与错误，不抢占当前编辑器；再次打开 A 时允许重试。没有其他编辑器且 A 仍可预测时可直接恢复编辑。成功、已提交、关闭均不得遗留转圈按钮。

#### 最小回归集

在 loadPage 中给 submitPrediction 注入 deferred，分别为两天返回不同比赛。调用 onDateTap 并推进假定时器 180ms，每次都等首屏落地。让补查保持挂起，先断言提交回调已独立完成重绘，再结束补查。

- 分别覆盖 200、201、已提交冲突、500 和 Promise 拒绝。断言内部状态、展示行、editorVisible、submitError、openCount、doneCount、待刷新标记及 POST 次数。每例手动重试前 POST 恰好一次。已提交冲突补查后显示服务端比分。
- 覆盖切联赛再切回、返回原筛选时首屏尚未结束、用户仍在 B、A 已移出列表、A 已封盘、另一场正在编辑、换号和卸载。不能插回已消失比赛，不能污染新用户或其他比赛。
- 同一比分手动重试遵循现有幂等规则。模拟旧请求延迟结束，确保它不能清除新请求标识、覆盖新草稿或触发多余补查。

### R5-02 · P2 · 首屏刷新期间不可预测拒绝丢失补查

**复现**　首屏展示可预测 A。启动同条件刷新 F，挂起其旧结果。此时提交 A，POST 返回 409 MATCH_NOT_PREDICTABLE。随后让 F 返回旧的可预测 A，并为下一次 GET 设置延期、NOT_SCHEDULED。实测含首次加载共 2 次列表 GET、1 次 POST，A 仍有预测入口。再次提交后才发生第 3 次 GET，POST 已增至 2 次。目标为无需第二次提交即可完成第 3 次 GET。

**根因**　[不可预测分支](../miniprogram/pages/matches/matches.js#L1520) 收起编辑器后直接调用 refreshAfterSubmit。[静默入口](../miniprogram/pages/matches/matches.js#L1553) 在 refreshing 时直接退出，若提交早于刷新还会被旧 serial 拦截。[现有补查](../miniprogram/pages/matches/matches.js#L1173) 仅接收 PREDICTION_LOCKED。已有测试在首屏重试完成后才提交不可预测比赛，未覆盖交错时序。

#### 修复顺序

1. **区分拒绝语义。** 按 [predictRejectCode](../src/domain/prediction-policy.ts#L149)，MATCH_NOT_PREDICTABLE 可能对应 NOT_SCHEDULED 或 KICKOFF_UNCONFIRMED。POST 未给出具体原因时，仅记录“资格待核实”，不写 CLOSED、is_prediction_closed=true、虚构比赛状态或已提交记录。PREDICTION_LOCKED 仍立即按真实封盘处理。
2. **立即阻止重复操作。** 在原账号、查询、比赛作用域记录拒绝事件的 nextListSeq()。可将待核实标志及序号附在现有 eligibilityMap 记录上，和待发补查集合分开。收起编辑器并按现行规则清理本次草稿和幂等键。卡片装饰、openCount、isItemOpenForPrediction 一并读取该标志，隐藏预测入口并显示“暂不可预测，请刷新赛程”。允许查看详情和操作其他比赛。不能只改模板或仅改一次 data.items。
3. **复用补查队列。** 将 [queueLockFollowup 与 takePendingLockFollowup](../miniprogram/pages/matches/matches.js#L456) 泛化为按登录代次和查询归并的待核实 ID 集合。两类 409 可以共用一次 GET，但各自的资格语义独立。原比赛仍展示且首屏在途时登记，首屏落地后由最新有效轮次消费。无刷新时立即用当前 serial 补查。连续刷新时由最后一轮接管，旧回调不得清空新任务或向其他筛选发请求。
4. **只有新的有效资格才能解除待核实。** 在 [mergeListRowWithSeq](../miniprogram/pages/matches/matches.js#L571) 统一判断。拒绝前发出的首屏、静默和续页即使晚到也不能重新开放 A，但仍可正常处理成员、游标和观测。拒绝后发出的有效 GET 明确返回该比赛资格时，按响应采用真实原因或恢复可预测。若刷新本身已取得更新资格，就移除该 ID 的待查任务，避免重复请求。完成一条记录不得误清同组其他比赛。
5. **补查失败、空数组或漏行时保留待核实状态。** 消费队列只代表已安排请求。缺少明确结果时不自动解锁、不无限重试，允许手动刷新或随后有效续页恢复。完整首屏移除 A 时不插回，切换查询不影响其他作用域，换号或卸载清理。首屏失败沿用错误页及重试流程。

#### 最小回归集

| 场景 | 验收断言 |
|---|---|
| F 先发 → 409 → F 返回旧 A → 补查返回 NOT_SCHEDULED | 409 后与 F 落地后都不能重提；最终采用真实比赛状态。含初始加载共 3 次 GET、1 次 POST |
| POST 先发 → F 启动 → 409 → F 返回旧 A | 补查使用当前轮次，返回 KICKOFF_UNCONFIRMED 时不显示 CLOSED |
| A 不可预测、B 封盘，两个拒绝均在 F 期间返回 | F 落地后只补查一次，两行分别显示真实原因；其他可预测比赛仍能编辑 |
| 补查失败、缺 A、空数组；随后手动刷新明确允许预测 | 补查后不自动重提、不转圈；手动刷新后 A 可正常编辑，计数恢复 |
| 连续下拉、旧续页晚到、切换筛选、换号、卸载 | 旧响应不解锁、不污染新列表、不消费其他轮次补查 |

### 第五轮交付与验证

每个时序使用独立测试或 it.each，名称带 R5-01 或 R5-02。先在修复前保留失败断言，修复后检查请求进行中、回调完成、补查完成三个时点。假定时器只推进所需时间，测试结束清理页面计时器并恢复真实时钟。

```sh
npm test -- miniprogram/pages/matches/matches.workflow.test.mjs -t 'R5-01|R5-02' --maxWorkers=2 --minWorkers=1
npm test -- miniprogram/pages/matches/ --maxWorkers=2 --minWorkers=1
git diff --check -- miniprogram/pages/matches/
```

确认新增编号均实际执行。保留第四轮封盘与乱序验收，以及已有跨账号、旧筛选、已提交同步和快照回退测试。交付时附实际 GET/POST 次数、屏幕状态及测试结果，标明未在开发者工具或真机验证的部分。

---

<a id="round-6"></a>

## 第六轮复审与追加开发任务（2026-12-17）

复审基于 main 的 5942bdb 加第五轮工作区修复。第五轮原始场景通过，赛程页 6 个测试文件、145 个用例通过。以下两个交叉场景已另行模拟复现，尚未修复，未计入上述测试数。当前按本节实施和验收。

| 编号 | 优先级 | 复现条件 | 必须达到的结果 |
|---|---|---|---|
| R6-01 | P1 | 离开日期 A，停留在 B 时 A 的提交失败，再切回 A | 重试仍显示并发送原比分，未改分时复用原幂等键 |
| R6-02 | P2 | B 是空赛程，切回 A 的首屏请求尚未返回时原提交结束 | 不依赖页面是否保留旧列表，按当前请求登记并合并补查 |

建议分两个提交，先修失败草稿，再修首屏调度。主要修改 [matches.js](../miniprogram/pages/matches/matches.js) 和 [matches.workflow.test.mjs](../miniprogram/pages/matches/matches.workflow.test.mjs)。继续使用现有登录代次、提交令牌、逐场请求序号和资格判断。无需改服务端接口、幂等键格式或持久化存储。

### R6-01 · P1 · 后台提交失败后切回原日期，比分被重置

#### 复现与根因

1. 固定同一账号、英超，日期 A 为 2026-09-01，比赛 a。用 onPredictTap 和 onScoreTap 输入主队 2、客队 0，提交后挂起 POST，记录请求体和幂等键 K1。
2. 切到 9 月 2 日 B，等待 180ms 防抖和首屏完成。用户不打开 B 的编辑器。此时才让 a 的 POST 返回 500，或拒绝 Promise。
3. [failSubmit](../miniprogram/pages/matches/matches.js#L1651) 发现没有其他编辑器，便把屏幕外的 a 设为 editing，并将错误写入当前页面的 submitErrors。切回 A 时，[closeEditors](../miniprogram/pages/matches/matches.js#L1485) 遍历全部作用域，把 a 当作普通编辑草稿删除。
4. [重新打开 a](../miniprogram/pages/matches/matches.js#L1508) 时仍显示旧错误，但比分变为 0∶0。实测直接重试发送 0∶0 和新键 K2。用户未改分。此前用例覆盖的是**先切回 A 再收到失败**，本例必须在仍展示 B 时完成失败回调。

#### 实施步骤

1. **先核对请求归属。** 保留 [onSubmitTap](../miniprogram/pages/matches/matches.js#L1551) 的 activeSubmits 对象身份与登录代次校验。以提交时冻结的 submittedScore、原 key 和当次幂等键为依据。普通 500、网络失败、非标准响应共用处理。已有服务端预测、已提交冲突、封盘、不可预测和 IDEMPOTENCY_KEY_REUSED 继续走各自分支，不把所有失败都当成可复用原键的重试。
2. **只给当前可操作的比赛恢复编辑。** 结算原 key 后，只有 sameScreen()、listInteractive、已确认且可预测、没有其他活动编辑器均成立时才设 editing。其余可重试情况设 collapsed。比赛暂存、暂时缺席、筛选切换中只表示当前不能编辑，不等于服务端已经拒绝资格。不要仅因 isProvisional 或页面不可见删除重试数据。仍在 B 时只更新原 key 的内部记录，不向 B 的 data.submitErrors、卡片、计数或游标写入内容。
3. **分开处理自动收起和用户主动放弃。** 建议沿用 drafts、lastPayloads、idempotencyKeys、submitErrorMap，在页面实例增加按登录代次和原 scope key 隔离的待重试标记。普通失败时用冻结比分的副本恢复草稿，保留 K1 和上次请求体。自动关闭编辑器时只删除普通草稿，失败待重试的草稿和错误必须成组保留。即使失败时 a 正在前台编辑，之后切日期或点开 c 也要保留。不要全局取消 closeEditors 的清理行为。
4. **重开与重试。** onPredictTap 先完成资格校验和其他编辑器收起，再读取该 key 的待重试草稿；存在时不能默认初始化为 0∶0。重开后展示原比分和错误。仅用户点击提交才发 POST。沿用 lastPayloads 比较最终主客比分，相同复用 K1，改变后生成新键；用户改动再改回原比分仍复用 K1。改分可清除旧错误，不应修改冻结的上次请求体。收到 IDEMPOTENCY_KEY_REUSED 后即使比分相同也必须换键。
5. **定点清理。** 成功、确认已提交或服务端明确失去资格时，清理该 key 的待重试标记、错误、草稿及旧请求数据。主动点击收起沿用 [onCollapseTap](../miniprogram/pages/matches/matches.js#L1524) 的放弃草稿语义，避免留下孤立错误。换号、卸载清空本页重试标记。不得把重试比分写进另一个账号或比赛。旧 POST 失效回调不得清理后来创建的请求或草稿。

#### 回归断言

| 场景 | 必须检查 |
|---|---|
| A 提交 2∶0 → B 首屏完成且无人编辑 → A 返回 500 / 网络异常 → 切回 A | B 无 a 的可见错误，a 内部为 collapsed。重新打开显示 2∶0 和原错误，未点击重试前仅 1 次 POST。手动重试后两次请求的 matchId、主客比分、幂等键均相同，UUID 工厂只调用一次 |
| 失败时还在 A → 切 B → 切 A，或打开另一场 c 再回 a | 自动收起不丢失败草稿。c 的编辑状态、比分不受迟到回调影响；普通未提交草稿仍按原规则清理 |
| 重试前改成 2∶1、改后再改回 2∶0、幂等键冲突 | 分别验证换键、复用 K1、强制换键。使用不同的模拟 UUID，避免固定返回值造成假通过 |
| a 暂存后重新确认、正式封盘、服务端返回已有预测、换号或卸载 | 暂存期间不能提交，重新确认且可预测时可恢复。其余情况不得复活编辑器或泄漏原账号草稿 |

### R6-02 · P2 · 从空赛程切回时漏掉提交后的资格或比分补查

#### 复现与根因

A 有比赛 a，挂起其 POST。切到 B，让接口返回完整空页并等待 no-match 或 offseason。再切回 A，等首屏请求 F **实际发出**后挂起。此时完成 POST，最后让 F 返回提交前生成的旧可预测 a。

[loadFirstPage](../miniprogram/pages/matches/matches.js#L870) 在没有旧行时设置 state=loading、refreshing=false。[schedulePostSubmitSync](../miniprogram/pages/matches/matches.js#L1640) 仅在 refreshing=true 时排队，否则要求比赛已在屏幕上。此时两个条件均不成立，补查被跳过。对照组 B 有比赛时会发第 4 次列表 GET，B 为空时只有 3 次。

| POST 结果 | 复审实测 | 模拟第 4 次 GET 后应得到的结果 |
|---|---|---|
| MATCH_NOT_PREDICTABLE | 停留在“暂不可预测，请刷新赛程” | 采用 KICKOFF_UNCONFIRMED 等真实原因，不误标 CLOSED |
| PREDICTION_ALREADY_SUBMITTED | 停留在“已提交 · 比分同步中” | 显示服务端 3∶2，不显示本次尝试提交的比分 |
| PREDICTION_LOCKED | 本地已关闭，但没有核对最新状态 | 旧 F 不解锁，按补查实际资格更新 |

#### 实施步骤

1. **独立跟踪有效首屏。** 可在页面实例保存 activeFirstPage，包含唯一对象身份、loginGeneration、queryKey、requestSerial。登录代次确认后、首个异步等待之前登记，覆盖默认联赛选择和普通并行加载路径。默认联赛确定后仅由当前令牌更新目标查询，若目标变化取消原查询待查项。保留现有 loading、refreshing 的视觉语义，不要将空列表强制改为 refreshing=true。
2. **匹配当前请求再排队。** schedulePostSubmitSync 先检查页面、账号及当前目标 queryKey。若有同账号、同查询、同 requestSerial 的有效首屏，无论旧 items 是否为空或 itemsQueryKey 是否仍为 B，都通过 [queueLockFollowup](../miniprogram/pages/matches/matches.js#L469) 合并登记，随后返回。没有在途首屏时仍只为实际可见的原比赛触发静默查询。用户还在 B 时不得补查 A 或请求 B。保留筛选防抖阶段的原有保护，不把尚未开始的 GET 当成已完成的响应。
3. **按证据决定是否还需补查。** 复用 [mergeListRowWithSeq](../miniprogram/pages/matches/matches.js#L614) 的逐场序号。资格拒绝前发出的旧 F 不能解除拒绝；已提交冲突需要真实 my_prediction 才算比分同步完成。当前轮已取得有效资格或真实比分时只移除对应 ID，保留同批其他待查比赛。禁止因 F 返回任意同 ID 行就清空任务。
4. **落地后再消费一次。** 首屏有效响应完成归并、更新 itemsQueryKey、列表状态和游标后，在 [消费待查集合](../miniprogram/pages/matches/matches.js#L1246) 前结束本次活动令牌。当前展示集合中仍有待查 ID 时，使用当前查询和当前 serial 发一次静默 GET。多个 ID 共用一次请求。不要在 finally 再发一次。静默返回空、漏行或失败时保留必要的关闭或同步中状态，允许后续有效刷新恢复，禁止无限补查或自动重发 POST。
5. **覆盖所有退出路径。** 完整空首屏不插回比赛，清除该查询无效任务。空中间页且 has_more=true 时沿用自动续页，不要在尚无可展示行时提前取走任务；首个有效展示页或完整结束时才决定消费或取消。首屏失败沿用错误页和手动重试。连续刷新由最新同条件令牌接管，过期请求只能清理自身，建议按对象身份比较后释放。切换查询、换号和卸载使旧令牌失效。旧 catch、finally 不得清空新轮次或跨账号队列。

#### 回归断言

| 场景 | 必须检查 |
|---|---|
| A → 空 B → A 的 F 挂起 → 三种 409 分别返回 → F 返回旧 a | F 挂起时 state=loading、refreshing=false，3 次列表 GET；F 落地后恰好第 4 次补查。按上表断言展示、资格与比分，POST 始终 1 次 |
| B 为休赛期、B 有行、切联赛往返、默认联赛路径 | 目标查询相同则一致处理；默认选择改到其他联赛时不向新联赛补查原比赛 |
| 同一批 a、c 待查，F 已提供 c 的真实比分 | 只保留 a 的任务，最多 1 次补查。若所有目标已取得有效结果则不发额外 GET |
| 连续 F1、F2，F1 晚到或失败；F2 完整空、空中间页、失败后重试 | F1 不消费 F2 的任务。完整空不插回，空中间页不漏查，失败不自动循环。重试结果按新的逐场序号处理 |
| 已切到 B、换号、卸载、补查期间又发起新首屏 | 旧请求不写入当前列表，不清空新任务，不改变其他查询的计数和游标 |

### 第六轮交付与验证

在现有 loadPage 测试工具中注入 deferred、可计数的 listMatches、submitPrediction 和递增 createUuidV4。用真实 onDateTap 或 onLeagueTap 推进 180ms 防抖，逐次等待页面或请求次数达到预期。不要直接手工赋值 refreshing 来代替实际首屏路径。每个时序单独使用 it 或 it.each。测试结束清理计时器并恢复真实时钟。

先记录基线失败，再完成修复。从仓库根目录执行以下命令，检查两个编号均实际运行。

```sh
npm test -- miniprogram/pages/matches/matches.workflow.test.mjs -t 'R6-01|R6-02' --maxWorkers=2 --minWorkers=1
npm test -- miniprogram/pages/matches/ --maxWorkers=2 --minWorkers=1
git diff --check -- miniprogram/pages/matches/
```

交付时附 R6-01 两次 POST 的比分及幂等键是否相同、R6-02 每个阶段的 GET/POST 次数和最终状态。保留旧请求令牌、跨账号、分页乱序、封盘保护及第五轮切回后提交状态用例。上述为待开发及验收要求，未在真机验证的部分单独标明。
