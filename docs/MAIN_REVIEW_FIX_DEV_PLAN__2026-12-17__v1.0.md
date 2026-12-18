# main 功能审查与修复计划 v1.0

基线为 86023db，与 24bad6e 的提交树无差异。以下按建议合入顺序排列，均为静态代码路径推导，示例为待补回归用例。只处理功能和业务逻辑。审查重点是双采集主链路，测试范围还覆盖应用、网关、运维、管理端和小程序。未逐文件核验全仓，不能据此认定其余模块无缺陷。

| 顺序 | 优先级 | 影响 | 前置 |
|---|---|---|---|
| 01 | P0 | 并发任务突破共享额度 | 无 |
| 02 | P1 | 远程 BSD 忽略上游剩余额度 | 01 |
| 03 | P1 | 多窗口、多 Key 延迟时间错误 | 01、02 |
| 04 | P1 | 排队超时遗留预留和派发记录 | 01 |
| 05 | P2 | 远程 Key 诊断缺失或显示过期余额 | 02 |

## 01 在账本事务内强制执行额度上限

证据见 src/provider/budget.ts:843–910、registry.ts:1234–1246、remote-client.ts:1084–1089、collector-ledger.ts:1114 和 src/infrastructure/cloudbase-provider-usage.ts:51–65。计划阶段读计数，账本路径只传桶和数量。PG 写入逐桶加数后直接返回 true。两个不同比赛任务在分钟桶已用 9、上限 10 时均可读到余量 1，分别提交后变成 11。按请求去重无法串行化不同请求。

**实现**　把计划和写入共用的桶定义集中在 budget.ts。每项携带原桶标识和本次适用的绝对上限，覆盖来源分钟、FD 单 Key 分钟、小时、日、月和 OF 分池，沿用现有任务份额和取整。联赛统计桶上限为 null，仅计数。账本仍按旧格式保存可释放的桶标识，兼容存量记录。

PG 在 reserveInTx 同一事务内按 usageBucketId 排序，先按冲突忽略补零行，再按序锁行，读取所有计数。任一受限桶余量不足本次 N 即整笔回滚，禁止外呼，禁止留下活动 attempt 和未结算 handle。用专用额度冲突异常穿透事务，在事务外重算一次，余量为正则按新 N 重新建尝试，同步更新 max_calls 和 reserved。再次冲突按 03 延迟，禁止记节点失败。释放采用相同锁顺序。内存测试存储也要先全量校验再写入。

**验收**　真实 PG 两连接使用不同 request_id，在两次计划完成后同时放行。9/10 时仅一次外呼，最终 10，失败方其他桶增量全为零。重复覆盖空桶上限 1、分池先满、预留 3 后只剩 1、成功后重复结算。核对 usage、attempt、handle 三处及实际 HTTP 次数。

## 02 统一 BSD 配额响应头解析

src/provider/transport.ts:219 将 RateLimit 放进 rate_limit。本地 registry.ts:1470 起读取 BSD 的 r 和 t，远程 src/collector/transport.ts:52–61 仅读取独立字段。上游仅返回 RateLimit 且 r=0、t=120 时，远程 tracker 返回 null，下一任务仍可选用已耗尽的额度。

**实现**　抽取本地解析器供两端调用，构造 tracker 时传 source_id 和可注入时钟。BSD 优先读取组合头的 r（剩余次数）和 t（距重置的秒数），缺失字段分别回退到现有独立头。保留有效的 0。按接收时间计算 UTC reset_at，同窗口多页取最小已知余额，跨过旧重置点后清空旧余额再接收新值。BSD 按现有 providerStateKey 共享来源余额。保持 FD 每 Key 独立。

**验收**　复用本地 BSD 组合头样例，经真实 transport 解析、collector 响应和 registry 回调，断言 T+119s 计划为 0、T+120s 可重新计划。覆盖仅 t、同窗缺头、跨窗 0→5 及 FD 两 Key 互不影响。

## 03 让重试时间反映最早可用的候选 Key

budget.ts:893–906 仅在 available 更小时替换阻塞原因。分钟和日桶均剩 0 时保留分钟边界，导致日额度仍耗尽时反复唤醒。registry.ts:1226–1259、1271–1284 又用最后一次失败覆盖前面的时间。两个 FD Key 分别在 2 和 30 分钟后恢复时，遍历顺序可使任务多等 28 分钟。src/application/provider-sync-job.ts:242–246 会把该时间当作重试下界。

**实现**　对同一 Key 汇总所有已知且当前阻塞的条件，包括来源冷却、Key 冷却、远端余额和本地各桶，取最晚恢复时间，取消会遗漏其他条件的提前返回。对路由允许且未排除的候选 Key 取最早恢复时间，原因随时间一起选取。同刻按原因字符串、Key ID 升序打破平局。保留任务层 max(退避时间, 额度恢复时间)。01 的二次冲突重算后若仍有余量且没有明确阻塞时间，按下一分钟边界延迟。

**验收**　固定时钟，分钟和日同时耗尽应返回日重置点。两 Key 交换顺序均返回 T+2 分钟，路由只允许第二把时返回 T+30 分钟。任务退避 5 分钟时前者最终为 T+5 分钟。

## 04 排队失败时结清首次预留

registry.ts:1242–1255 在进入客户端前记录 handle。remote-client.ts:2180–2239 调用 collect 前置 enteredCollect，collect:745–769 在取得并发槽前抛错时只结算路由。此时 collectUnlocked 尚未接管 handle，外层又跳过 settleAttempt。无账本模式已扣桶，账本模式尚未扣桶但遗留按 handle 保存的派发记录。key-pool.ts:175 的无参清理仅清旧 Map。

**实现**　在 collect 内明确 handle 接管点。取得槽位前失败时对 initialAttempt 调用一次 settleAttempt(handleId, {execution:"none", calls:0})，复用 registry.ts:1035 的清理和退款逻辑。外层 finally 始终释放已取得的槽并按 not_executed 结算未派发路由。已接管的请求沿用原结算，禁止对真实外呼退款两次。

**验收**　并发上限 1，挂起 A，让 B 在排队期间超时。两种模式均断言 B 外呼 0、清理一次、预算净增 0、无 B 派发记录，A 可正常结算，C 随后可获取槽。

## 05 诊断读取当前有效的余额

registry.ts:493–511 只读本地 keyResponseMetadata 的 requests_available_minute。远程成功回调在 1113 附近写 budget 的 observedRemaining。budget.ts:659 又只按来源查，FD 数据实际按 fd:keyId 保存。因而 FD 已被余额 0 阻塞时诊断仍可显示 null。来源快照也未按 now 过滤过期值。

**实现**　在 budget 提供统一只读查询，入参为来源、可选 Key、now。now >= reset_at 时余额和重置时间均返回 null。FD 逐 Key 展示，来源级维持 null，避免相加不同窗口。共享来源只在来源级展示。保留现有字段名，0 显示为 0，未知为 null。本地与远程诊断走同一有效期判断。

**验收**　FD 两 Key 余额 0、7，分别在 T+60s、T+120s 重置。T+60s 应显示 null、7。共享来源过期后即使未再发起请求也应清空。诊断读取不得修改预算。

## 合入要求

每项先补可复现旧行为的测试，再修实现。01 必须跑真实 PG 并发测试，跳过不算通过。最后运行 npm test -- --maxWorkers=3 --minWorkers=1，单列跳过项和环境故障。原有未提交文档独立保留。

基线复跑结果为 346 个文件通过、14 个文件跳过，5066 项通过、87 项跳过。首次沙箱内本地监听受限，获准在沙箱外复跑后退出码为 0。未配置真实 PG 测试连接，以上结果不包含 01 所要求的新增并发验证。

---

## 独立 Code Review 复核意见（2026-12-17 · fix-main-review-p0）

复核对象为 `/root/.local/share/opencode/worktree/0dd671/fix-main-review-p0`（基于 `86023db`，含 P0-01 与 P1-02/03/04 未提交改动）。

### 总体结论

- **01（P0）与 04（P1）**：主链路闭环完整，未发现阻断性回归。
- **02（P1）与 03（P1）**：核心场景已生效，但各存在 1 处边界缺口，需按下面 **R7-01、R7-02** 补齐后方可与 **05（P2）** 一并合入。
- **05（P2）**：按计划尚未实施，仍为待开发项。

### R7-01 · P1 · `KeyPool` 冷却被提前过滤，候选 Key 最早恢复时间仍可能多等或过早唤醒（补齐 03）

**位置**：`src/provider/registry.ts:1214–1289`、`src/provider/key-pool.ts:214–270`、`src/provider/budget.ts:571–592,747–765,956–985`。

**问题**：
1. `registry.ts:1217` 先调用 `pool.candidates(now, preferred)` 过滤掉处于 Key 冷却的 Key，之后仅对未冷却的 `candidates` 查 `budget` 阻塞时间。若 `fd#1` 因 429 Key 冷却到 `T+2m`、而 `fd#2` 因日桶/远端余额耗尽到 `T+30m`，`candidates` 仅剩 `fd#2`，`pickEarliestCandidateFailure` 会错误返回 `T+30m`（多等 28 分钟）。
2. 若所有 Key 均被 `KeyPool` 冷却排除（`candidates.length === 0`），`registry.ts:1222,1267` 直接返回 `pool.nextRecoveryAt(now)`，既未过滤 `allowedKeyRefs` / `excluded`，也未与该 Key 的来源冷却、远端余额、本地各桶取 `max`（若 `fd#1` Key 冷却到 `T+2m` 但日桶耗尽到 `T+30m`，会提前 28 分钟错误唤醒）。

**实现细节**：
1. 在 `src/provider/key-pool.ts` 为 `KeyPool` 新增只读方法 `keyCooldownUntil(keyId: string, now: Date): Promise<Date | null>`（及判断被禁用/持久化暂停的辅助检查）：读取 `this.store.get(keyId)`，若 `binding_active === false` 或在 `this.persistencePausedKeys` 中返回不可用标记；若 `cooldown_until > now` 返回 `new Date(cooldown_until)`，否则返回 `null`。
2. 在 `src/provider/budget.ts` 新增 `inspectKeyBlocking(sourceId, jobType, now, keyId, leagueId, keyCooldownUntil)`（抽取与 `acquire`、`acquireRemote`、`remoteReservationPlan` 共用的阻塞收集器）：对同一 `keyId` 同时收集来源冷却（`effectiveBlockedUntil`）、传入的 `keyCooldownUntil`、远端余额（`observedRemaining`）和本地所有受限桶（`buildRemoteBucketSpecs`），用 `pickLatestBlocking` 返回该 Key 的最晚恢复时间与对应原因。
3. 修改 `src/provider/registry.ts:1214–1289`（远程与本地分支）：
   - 先从 `source.api_keys` 过滤出未禁用、`!excluded.includes(key_id)` 且满足 `allowedKeyRefs` 的全部候选 Key 列表 `eligibleKeys`。
   - 先对 `pool.candidates` 命中的 Key 尝试预留；若全部失败（包括 `candidates.length === 0`），对 `eligibleKeys` 中每一把非禁用 Key 调用 `pool.keyCooldownUntil(keyId, now)` 与 `budget.inspectKeyBlocking(...)`，汇总得到每把 Key 的 `(keyId, reason, retryAt)`，再统一通过 `pickEarliestCandidateFailure(failures)` 取最早恢复时间与对应原因（保留 `provider_key_unavailable` 作为全部禁用时的兜底）。

**验收**：
- `fd#1` 处于 Key 冷却到 `T+2m`（本地/远端其余额度充足），`fd#2` 远端余额耗尽到 `T+30m`，交换两 Key 顺序均返回 `T+2m`。
- `fd#1` 同时处于 Key 冷却 `T+2m` 且日桶耗尽 `T+30m`，路由仅允许 `fd#1` 时返回 `T+30m`。
- 路由仅允许 `fd#2` 且 `fd#1` 冷却 `T+2m`、`fd#2` 冷却 `T+30m` 时，返回 `T+30m`。

### R7-02 · P1 · 本地路径丢弃纯重置头且跨请求同窗口未取最小余额（补齐 02）

**位置**：`src/provider/registry.ts:1474–1480`、`src/provider/budget.ts:660–696`。

**问题**：
1. `registry.ts:1478` 存在 `if (parsed.remaining === null) return;`，导致本地直连请求收到仅含重置秒数/时间戳（如 `RateLimit: requests; t=120` 或 `Retry-After`）而无 `remaining` 的响应头时直接丢弃，未同步更新 `observedRemaining.reset_at`。
2. `budget.ts:692–694` 在 `observeRemoteQuotaSnapshot` 中，同一重置窗口内（`now < previous.reset_at`）后到响应若带了更大的 `remaining`，会直接覆盖 `validPrevious.count`（例如同窗口先收到 `remaining=0`，随后并发响应带 `remaining=5` 会把 `0` 覆盖为 `5`）。

**实现细节**：
1. 在 `src/provider/budget.ts` 将 `ProviderBudget.observeRemoteQuota` 的 `remaining` 参数类型放宽为 `number | null`，直接构造 `{ remaining, reset_at: resetAt?.toISOString() ?? null, scope }` 传给 `observeRemoteQuotaSnapshot`。
2. 在 `src/provider/registry.ts:1477–1480` 将提前返回条件改为 `if (parsed.remaining === null && parsed.reset_at === null) return;`，确保纯重置头同样写入 `budget` 的窗口信息（保持 `remaining: null` 不误封禁来源）。
3. 在 `src/provider/budget.ts:692–694` 修改同窗口余额合并逻辑：
   - 当 `validPrevious !== undefined && validPrevious.count !== null && rateLimit.remaining !== null` 时，取 `Math.min(validPrevious.count, rateLimit.remaining)`；
   - 仅当 `validPrevious === undefined`（即 `now >= previous.reset_at`，已跨过旧重置点）或旧值为 `null` 时，才直接采用新的 `rateLimit.remaining`。

**验收**：
- 本地直连收到 `RateLimit: requests; t=120`（无 `r`）时，`observedRemaining` 记录 `count: null, reset_at: T+120s`，不误封禁来源。
- 同窗口内先后收到 `r=0, t=120` 与 `r=5, t=110`（或经两条并发请求先后回调）时，有效余额保持 `0`；跨过 `T+120s` 后收到 `r=5` 恢复为 `5`。
