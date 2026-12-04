# 一起猜球吧 · v0.3beta Grok 4.7 审查修复方案

- **文档性质**：交给开发者实施的修复方案。本文只写方案，**没有改代码、没有跑测试、没有连库、没有 build、部署、commit、push、stash**。不得把本文当成「已经修好」或「测试已通过」。
- **基线**：当前 dirty 工作区。`HEAD` 为 `e952079`（领先 `origin/main` `ae345c3` 两个未 push 提交）。工作区另有未提交修改。下文行号按撰写时读到的工作区，实施时以函数名为准，行号仅作定位。
- **对照**：`docs/SYNC_AND_SEASON_OPTIMIZATION_MAIN_REVIEW_DEV_PLAN__v0.3beta.md`，以及 2026-12-02 只读审查终稿（`/tmp/football-grok-sync-summary.json`、`/tmp/football-grok-ui-summary.json`、`/tmp/football-grok-round-summary.json`、`/tmp/football-grok-review-season-20261202.jsonl` 的 `result`）。
- **本文范围**：上一轮报告的 5 项，包含触发条件、代码位置、影响、候选修复方案、关联文件、测试场景与命令。用户要求编写方案，不代表已批准实施或确认每项设计；问题 5 尤须先完成以下调度设计验证。
- **本文件不做的**：
  - 不回退、不重做已经在 dirty 工作区里的 CR-MAIN-01～10。
  - 不实施用户明确跳过的两项：意甲榜首同分附加赛（`season_phase_state = "playoff_pending"`）、依赖 BSD 积分榜的收官（`played === round_max`）。`evaluateLeagueSeason` 仍只产出 `open` / `completed`。
  - 不把第六节「待核查」写进必须实现范围。
  - 不授权改生产库，不授权 build / 部署 / commit / push / stash。

---

## 一、工作区里已经有、但还没提交的修复

这些只存在于未提交 diff，`HEAD` 和 `origin/main` 都还没有。实施本方案时保留它们，不要再当开放缺陷重做。

| 编号 | 状态 | 落点 |
| :--- | :--- | :--- |
| CR-MAIN-01 | 工作区已改，未提交 | `league-season-maintenance.ts`：`sameManualOverride` + `updated_at`，已有人工收官但没填冠军时可以落 Wikidata |
| CR-MAIN-02 | 工作区已改，未提交 | `match-stage.ts`：`1/2`、`1/4`、`eighth-final` 归入对应阶段；带斜杠的 `1/16` 等不再判 `final` |
| CR-MAIN-03 | 工作区已改，未提交 | `match-poll-apply.ts`：只有 `finished && result_version > 0 && result_source === provider` 才写 `recheck_status = "pending"` |
| CR-MAIN-04 | 工作区已改，未提交 | `due-match-observer.ts`：按主源判断 `fallback_source`，不再写死 `bsd` |
| CR-MAIN-05 | 工作区已改，未提交 | `wikidata-champion-client.ts`：缺 `name_zh` 不收录 |
| CR-MAIN-06 | 工作区已改，未提交 | `admin-league-seasons.ts` 清空冠军时重置 `champion_poll_started_at` 与 `champion_poll_attempts` |
| CR-MAIN-07 | 工作区已改，未提交 | `provider-fixture-sync.ts`：已冻结比赛收到 `sp` 的 `AET/PEN` 直接 `unchanged` |
| CR-MAIN-08 | 工作区已改，未提交 | `bsd-live-phase.ts`：`status === "extratime" \| "penalties"` 且 `period` 为空可进阶段 |
| CR-MAIN-09 | 工作区已改，未提交 | `match-presentation.js`：`regular_*` 为空时仍拼加时/点球辅助行 |
| CR-MAIN-10 | 工作区已改，未提交 | 列表/详情 API 透出 `round_name` / `stage`，两页已传入 `formatRound` |
| CR-MAIN-11 | 明确延后 | `fd` 留档采集、`sp` 杯赛/欧冠 refs、BSD `/incidents/`。本方案不排期 |

上一轮审查文档第七节写过 typecheck 与 vitest 数字。那是该轮执行者的记录，**不是本文件的验收结果**。本文件不引用那些数字作为「当前已通过」。

---

## 二、明确跳过，不要做

| 项 | 约定 |
| :--- | :--- |
| 意甲附加赛 | 不实现条件 C，不让后端产出 `playoff_pending`。后台文案里已有「附加赛待定」可以留着，但不要为它加判定。 |
| BSD 积分榜收官 | 不实现条件 A（`played === round_max`）。收官仍走现有完整赛程 / 决赛路径。 |

---

## 三、必须实现的五项

建议分四片，片与片之间文件尽量不交叉。同一片内的测试一起跑，四片都落地后再跑第七节的回归命令。

| 片 | 问题 | 主要文件 |
| :--- | :--- | :--- |
| A | 1 后台保存误锁人工冠军；4 后台重算漏 7 日延期豁免 | `admin/app.js`、`admin/index.html`、`src/application/admin-league-seasons.ts`、赛季状态纯函数 |
| B | 2 完赛撤回后旧 5 分钟快照未清 | `src/application/match-poll-scheduler.ts`、`src/application/match-poll-apply.ts` |
| C | 3 `1-16-finals` 显示成决赛 | `miniprogram/utils/match-presentation.js` |
| D | 5 首次收官封冠可能晚约 60 分钟 | `src/runtime/scheduled-jobs.ts`、`src/infrastructure/repositories.ts`、`src/infrastructure/cloudbase-app-repository.ts`、`src/application/due-match-poll-run.ts` |

---

### 问题 1 · 后台保存一次，自动冠军被锁成人工

**触发条件**

1. 赛季冠军已经由 Wikidata 写入：`champion_source === "wikidata"`，`champion_team_name` 非空，`manual_override == null`。
2. 管理员打开「编辑收官/冠军」。复选框按 `manual_override` 初始化，所以是未勾选（`admin/app.js` 约 615 行）。队名框被预填成现有冠军（约 616 行）。
3. 管理员只填原因并保存，没有改队名。提交函数（约 956–969 行）**总是**发送 `manual_completed`（此时为 `false`）和预填队名。

只打 API、并且请求体里没有 `champion_team_name` 时，不会误锁。问题在管理页每次都传这个字段。`admin/api.js` 约 196–199 行：字段是 `undefined` 才省略；表单传的是字符串或 `null`，省略不发生。

**代码位置**

- 预填与提交：`admin/app.js` 约 611–616、956–969 行。
- 文案：`admin/index.html` 约 382–399 行。标签写「留空表示清除」，但预填后「什么都不改就保存」不等于留空。
- 后端：`src/application/admin-league-seasons.ts` 约 273–282 行。`hasChampionTeamName` 且规范化后的队名非空，就写 `champion_source = "manual"`、`champion_status = "confirmed"`，并清空 `champion_next_poll_at`。
- 之后不再查：`src/application/champion-poll.ts` 约 37–38 行，`champion_source === "manual"` 直接 `action: "none"`。
- 清自动冠军的分支要求请求里**没有** `champion_team_name`（`admin-league-seasons.ts` 约 330 行）。队名框里还留着字时，取消「人工确认收官」也清不掉。维护任务对人工冠军也不清（`league-season-maintenance.ts` 约 120–128 行，条件是 `champion_source !== "manual"`）。

**影响**

错误或过期的自动队名不能再被 Wikidata 纠正。`planChampionPoll` 永久不再查询。这不是管理员点了「改为人工」；是保存任何相邻字段（包括只保存原因、或问题 4 的重算）都会锁死。

**修复方案**

管理页是必须改的。后端「同名再提交就转人工」保持为显式 API 行为，本片默认不改这个契约。见下方待决策。

1. 打开编辑框时记下 `originalChampionName`（空串表示没有）和 `originalChampionSource`。不要只靠输入框的当前值。
2. 提交时：
   - 队名与打开时相同，且原来源不是 `"manual"`：**不要传** `champion_team_name`。`admin/api.js` 已支持省略 `undefined`。
   - 队名被改成另一个非空值：照旧传递，后端继续标 `manual`。
   - 队名被清空：传 `champion_team_name: null`，走现有清空分支（含 CR-MAIN-06 的计数重置）。
   - `manual_completed` 仍按复选框传递。只改收官、不改自动队名时，冠军来源必须保持 `wikidata`。
3. 输入框旁加一句说明：当前为自动冠军时，不改队名就保存会保持自动来源；留空并保存才会清除。不要再让「留空表示清除」和预填队名互相矛盾。
4. 若运营确实要把**同一个队名**从自动改成人工：增加单独勾选「改为人工冠军」。只有勾了才把未改动的队名放进请求。未勾选不得发送。不要用「保存」本身代替这个勾选。

**待决策**

要不要在后端加第二道闸：`champion_team_name` 与库内相同且现有来源是 `wikidata` 时，除非带显式标志（例如 `confirm_manual_champion: true`），否则不改 `champion_source`。

- 推荐默认：**本片不改后端契约**。现有单测 `同一冠军队名可把 wikidata 来源转为人工确认`（`admin-league-seasons.test.ts`）记录的是「请求里明确带了队名就转人工」。管理页修好后，误锁路径已经断掉。
- 若产品要求任何客户端都不能靠重传同名来转人工：再加标志，并改写上述单测为「不带标志保持 wikidata，带标志才转人工」。未选定前不要改这个单测的预期。

**关联文件**

- `admin/app.js`
- `admin/index.html`
- `admin/api.js`（一般不用改；确认 `undefined` 会省略字段）
- `admin/admin-frontend.test.mjs`
- 回归阅读，不要在本片改行为：`src/application/admin-league-seasons.ts`、`src/application/champion-poll.ts`、`src/application/league-season-maintenance.ts`

**测试场景**

在 `admin/admin-frontend.test.mjs` 仿照已有用例「赛季收官与冠军 Tab 支持查询列表并提交收官与冠军设置」（约 822 行）加场景。断言 PATCH body，不要只断言 toast。

| 场景 | 列表数据 | 操作 | 期望 body |
| :--- | :--- | :--- | :--- |
| 自动冠军原样保存 | `champion_source: "wikidata"`，队名「利物浦」，`manual_override: null`，`completion_status: "completed"` | 打开编辑，只填原因，不改队名、不勾选 | 有 `manual_completed: false` 和 `reason`；**没有** `champion_team_name` |
| 自动冠军改名 | 同上 | 队名改成「阿森纳」后保存 | `champion_team_name: "阿森纳"` |
| 自动冠军清空 | 同上 | 清空队名后保存 | `champion_team_name: null` |
| 显式改人工 | 同上 | 队名不改，勾选「改为人工冠军」 | `champion_team_name` 等于原队名 |
| 本来就是人工 | `champion_source: "manual"`，队名不改 | 只改原因或收官复选框 | 仍传递队名（人工来源允许再提交）；不要把人工冠军悄悄改回 wikidata |
| 已有路径不回退 | 队名为空的赛季 | 勾选人工收官并填写新队名 | 与现有用例一致：`manual_completed: true` 且带新队名 |

后端回归（不改契约时这些必须仍绿）：

- `marks an admin-provided champion as manual confirmed and stops automatic polling`
- `同一冠军队名可把 wikidata 来源转为人工确认，再次提交才判无变化`
- `keeps champion fields unchanged when the update does not touch champion_team_name`
- `清空已超时 needs_review 赛季冠军时重置 champion_poll_started_at 与 champion_poll_attempts (CR-MAIN-06)`

**测试命令**

```bash
npx vitest run admin/admin-frontend.test.mjs src/application/admin-league-seasons.test.ts
```

---

### 问题 2 · 完赛被收回后，旧的 5 分钟快照还在

**触发条件**

1. 已经写入 `finish_first_snapshot` / `finish_first_seen_at`（第一次看到完赛比分，锚点开始算 5 分钟）。
2. 确认点主源改报进行中。`resolveKind` 得到 `in_play`（`match-poll-scheduler.ts` 的 `kindFromPhase` / `kindFromMatchStatus`：上半场、下半场、加时、点球进行中，或 `match_status === "live"`）。
3. `computeNextPollAt` 的进行中分支只返回 `{ next_poll_at: now + 1 分钟 }`（约 120 行）。返回值里没有 `finish_first_snapshot`。
4. `applyMatchPollSchedule` 只持久化 change 里出现的键（`match-poll-apply.ts` 约 55–64 行）。快照键不在 change 里，库里的旧快照保留。
5. 之后再次报完赛，比分与旧快照相同。`scheduleFinishConfirmation` 用旧锚点：若距离第一次快照已经超过 5 分钟（`FINISH_CONFIRM_MS`，约 15 行），直接 `finish_confirmation: "ready_to_freeze"`。

**影响**

误报完赛被收回后，不再重新等 5 分钟。可能把不稳定比分冻结并进入结算和 1 小时复查。不改变「两次相同比分才冻结」的主线，只破坏「撤回后重计时」。

**修复方案**

1. 在 `computeNextPollAt` 中，凡是**离开完赛确认**的分支，只要当前比赛还有完赛快照，就必须把快照写进返回值，让 `applyMatchPollSchedule` 能落库清空：
   - `finish_first_snapshot: null`
   - `finish_first_seen_at: null`
2. 已确认必须清的是 `in_play`。同一函数里 `not_started`、`halftime`、`defer`（延期 / 取消 / 中止）在已有快照时同样只改 `next_poll_at` 或不改快照。这些分支一并清空。否则撤回成未开赛、中场或延期仍会跳过 5 分钟。这是同一缺陷的相邻分支，放进本项，不要另开需求。
3. 不要在 `finished` 分支里清空。比分变化或换源时，现有 `beginFinishWait` 会写入新快照和新锚点，保持不变。
4. 清空后再看到同一比分，必须重新 `beginFinishWait`，`next_poll_at = now + 5 分钟`，`finish_confirmation: "waiting"`。未满 5 分钟不得 `ready_to_freeze`。
5. `applyMatchPollSchedule` 已能持久化值为 `null` 的键。本项不必改持久化条件，除非单测证明 `null` 被跳过。若 `patchFields` 会忽略 `null`，再在持久化层显式写 null，并补一条 apply 层测试。先以调度层返回值为准。

**关联文件**

- `src/application/match-poll-scheduler.ts`（改）
- `src/application/match-poll-scheduler.test.ts`（改）
- `src/application/match-poll-apply.ts`（只在 null 落库失败时改）
- `src/application/match-poll-apply.test.ts`（建议加一条「进行中回报后库里快照为 null」）
- 阅读即可：`src/application/due-match-poll-run.ts` 的 `frozenByProvider`（约 212–215 行）。快照已清则不应冻结。

**测试场景**

放在 `match-poll-scheduler.test.ts`，直接调用 `computeNextPollAt`。时间用固定 `Date`，不要依赖本机时钟。

| 场景 | 赛前状态 | 观察 | 期望 |
| :--- | :--- | :--- | :--- |
| 撤回进行中 | 快照比分 1:0，`finish_first_seen_at = now - 6 分钟`，provider 与观察相同 | `live_phase` 为下半场或 `match_status: "live"` | `next_poll_at = now + 1 分钟`；两个快照字段都是 `null`；没有 `ready_to_freeze` |
| 撤回后再次完赛、未满 5 分钟 | 上一行的返回值落成新的 match 状态，快照已空 | 再次 `finished`，比分仍 1:0 | `finish_confirmation: "waiting"`；新锚点是当前 `now`；`next_poll_at = now + 5 分钟` |
| 新锚点满 5 分钟且比分未变 | 新快照的 `seen_at = now - 5 分钟` | 同一 provider、同一比分、完赛 | `ready_to_freeze` |
| 撤回未开赛 | 已有快照 | `match_status: "scheduled"` 或赛前阶段 | 快照字段为 `null`，并仍按未开赛间隔写 `next_poll_at` |
| 撤回中场 | 已有快照，且还没有 `halftime_first_seen_at` | 中场 | 快照字段为 `null`；中场首次等待逻辑仍在（12 分钟） |
| 撤回延期 | 已有快照 | `postponed` / `cancelled` / `abandoned` | 快照字段为 `null`；`next_poll_at: null`（与现有 defer 一致） |
| 比分变化不误清成「无锚点跳过」 | 已有快照 1:0 | 完赛 2:0 | 仍走 `beginFinishWait`，新快照是 2:0，不是 `null` |
| 无快照的普通进行中 | 没有快照 | 进行中 | 返回值不必带快照键（避免无意义写入）；只要求 `next_poll_at = now + 1 分钟` |

`match-poll-apply.test.ts` 加一条：已有快照的比赛，观察为进行中，调用 `applyMatchPollSchedule` 后，内存仓库里 `finish_first_snapshot` 和 `finish_first_seen_at` 为 `null`，且 `freeze` 未被调用。

**测试命令**

```bash
npx vitest run src/application/match-poll-scheduler.test.ts src/application/match-poll-apply.test.ts
```

---

### 问题 3 · `1-16-finals` 被显示成「决赛」

**触发条件**

1. 杯赛轮次原文类似 `1/16-finals`、`1/16 Finals`。`cupRoundId`（`src/provider/fixture-mapper.ts` 约 83–92 行）把非纯数字收成 kebab-case，`round_id` 变成 `1-16-finals`。`round_name` 仍是原文。
2. `deriveMatchStage`（`src/domain/match-stage.ts` 约 32–51 行）对带斜杠的 `1/16` 返回 `null`。因此 `stage` 为空，列表/详情不会走 `STAGE_LABELS`。这条**不会**把赛季收官，因为 `isFinalMatch` 不看这个 slug。
3. `formatRound`（`miniprogram/utils/match-presentation.js` 约 58–72 行）先映射 `round_name`。`mapEnglishRoundLabel` 把 `_`、`-` 换成空格后，排除式只认 `1/16` 不认 `1 16`（约 49–54 行）。原文带斜杠时第一次映射得到 `""`。空串为假，于是用 `round_id`。
4. `1-16-finals` 归一化成 `1 16 finals`。`\bfinals?\b` 命中，排除式匹配不到，返回「决赛」。
5. `1-32-finals`、`1-64-finals`、`1-128-finals` 同一条路径。

调用点：

| 调用点 | 参数 | 结果 |
| :--- | :--- | :--- |
| `miniprogram/pages/matches/matches.js` 约 516 行 | 有 `stage`、`round_name` | `stage` 为 null 时卡片变成「××杯 · 决赛」 |
| `miniprogram/pages/match-detail/match-detail.js` 约 408 行 | 同上 | 详情同样 |
| `miniprogram/pages/share-card/share-card.js` 约 216 行、`my-predictions.js` 约 99 与 135 行 | 只传 `round_id` | 分享卡、我的预测同样显示「决赛」。本项把 slug 映射修好后，这两处的 `1-16-finals` 会一起变对。不要在本项改它们的参数列表。 |

现有单测 `match-presentation.test.mjs` 约 85 行用的是仍带斜杠的 `"1/16-finals"`，期望落回原文 `"1/16 Finals"`。它挡不住库里的 `"1-16-finals"`。

**影响**

展示错误。不改变结算，也不因此收官。用户会把 32 强看成决赛。

**修复方案**

只改 `mapEnglishRoundLabel` 的识别，让连字符 slug 和带斜杠原文走同一套规则。不要为了显示去改 `round_id` 的存储格式。

1. 归一化之后，在判「决赛」之前识别分数轮次。斜杠、连字符、空格都要认：
   - `1/16`、`1-16`、`1 16` → 不要返回「决赛」
   - 同样处理 32、64、128
2. 推荐文案，与现有「1/8 决赛」「1/4 决赛」对齐：
   - `1/16` → `1/16 决赛`
   - `1/32` → `1/32 决赛`
   - `1/64` → `1/64 决赛`
   - `1/128` → `1/128 决赛`
3. **待决策（文案）**：若产品要「32 强」而不是「1/16 决赛」，只改这四个字符串，判定逻辑不变。未另行决定前按上表实现，并用单测锁住。不要留空串再掉进 slug。
4. 纯 `final` / `cup final` 仍返回「决赛」。`play-off`、`third-place`、`preliminary` 仍不要收成「决赛」（现有约 86–87 行的期望保持）。
5. 不改 `deriveMatchStage`。带斜杠的原文已经返回 `null`，收官行为不变。

**关联文件**

- `miniprogram/utils/match-presentation.js`
- `miniprogram/utils/match-presentation.test.mjs`
- 不要改：`src/provider/fixture-mapper.ts`、`src/domain/match-stage.ts`、`matches.js`、`match-detail.js`

**测试场景**

在 `match-presentation.test.mjs` 增加，并保留约 85 行的斜杠用例（它应继续不是「决赛」；若实现把斜杠原文也映射成「1/16 决赛」，把该行期望改成「1/16 决赛」，不要改回「决赛」）。

| 输入 | 期望 |
| :--- | :--- |
| `formatRound("1-16-finals", "fa_cup", null, "1/16 Finals")` | `1/16 决赛`，不是 `决赛` |
| `formatRound("1-16-finals", "fa_cup")` | `1/16 决赛`（只有 slug，分享卡路径） |
| `formatRound("1-32-finals", "fa_cup", null, "1/32-finals")` | `1/32 决赛` |
| `formatRound("1-64-finals", "fa_cup")` | `1/64 决赛` |
| `formatRound("1-128-finals", "fa_cup")` | `1/128 决赛` |
| `formatRound("final", "fa_cup")` | `决赛` |
| `formatRound("07", "fa_cup", "final", "07")` | `决赛`（stage 优先，已有用例） |
| `formatRound("semi-finals", "fa_cup")` | `半决赛` |
| `formatRound("round-of-16", "fa_cup", "round_of_16", "Round of 16")` | `1/8 决赛` |

**测试命令**

```bash
npx vitest run miniprogram/utils/match-presentation.test.mjs
```

---

### 问题 4 · 后台取消收官的重算没有 7 日延期豁免

**触发条件**

1. 联赛（不是杯赛、不是欧冠）里还有 `match_status === "postponed"` 的场次。
2. 当前时间已晚于本赛季最晚有效开球时间 7 天。巡检因此把延期场标成可忽略，赛季可以收官。
3. 豁免只写在 `src/application/league-season-maintenance.ts` 约 58–64 行：`postponed` 且 `now > max(kickoff) + 7 天` 时，交给 `evaluateLeagueSeason` 的副本带 `season_deadline_exceeded: true`。
4. 管理员打开编辑框（复选框默认未勾，因为没有 `manual_override`）后保存。`manual_completed: false` 走进 `admin-league-seasons.ts` 约 307–324 行，把**原始** `matches` 直接交给 `evaluateLeagueSeason`，没有做上面的标记。
5. `evaluateLeagueSeason`（`league-season-status.ts` 约 94–96 行）只在 `season_deadline_exceeded === true`、有 `replaced_by`、或同一槽位已有终态完赛时忽略延期。后台这条路径三个条件都不成立。

杯赛和欧冠走 `final_decides_season`，不靠这条豁免。本项不要改它们的收官条件。

**影响**

这一次保存把已经收官的赛季打回 `open`。若队名框非空，问题 1 会同时把冠军锁成人工。按标签把队名清空，则已确认的自动冠军和轮询计数被清掉（约 330–337 行，只在重算结果为 `open` 且非人工冠军时发生）。下一轮巡检最多 60 分钟后可能再次收官，但已经变成人工的冠军不会再被覆盖。

片 A 应先做问题 1，再做本项。两者都落在同一次保存上。

**修复方案**

1. 把「最晚开球 + 7 日」抽成一处，巡检和后台共用。建议放在 `src/domain/league-season-status.ts` 旁边的纯函数，例如 `markPostponedPastSeasonDeadline(matches, now): matches`。常量 `7 * 24 * 60 * 60 * 1000` 只留一份。不要在两个应用文件里各写一个魔法数。
2. 规则与现巡检保持一致，不要扩大豁免：
   - 只处理 `match_status === "postponed"`。
   - `superseded_by != null` 的比赛不参与最晚开球（与巡检 `kickoffMs` 过滤一致）。
   - 没有合法 `kickoff_at` 时不加标记。
   - 标记只出现在交给 `evaluateLeagueSeason` 的副本上，不写回 `matches` 表。
3. `admin-league-seasons.ts` 两处调用 `evaluateLeagueSeason` 都要先标记：约 310 行（取消人工收官的重算）和约 341 行（尚无赛季行、且没带 `manual_completed` 的插入前推算）。`manual_completed === true` 的强制收官不要走豁免函数。
4. `league-season-maintenance.ts` 约 58–64 行改为调用同一函数。行为必须与现有 F20 单测一致。
5. 问题 1 修好后，这次重算若仍是 `completed`，约 330 行的「打回 open 就清空自动冠军」不会触发。不要为了本项删掉那段清空逻辑；它负责真正重开的赛季。

**关联文件**

- `src/domain/league-season-status.ts`（或同目录新的纯函数文件；优先放进现有文件，避免无必要的新模块）
- `src/domain/league-season-status.test.ts`
- `src/application/league-season-maintenance.ts`
- `src/application/admin-league-seasons.ts`
- `src/application/admin-league-seasons.test.ts`
- `src/application/league-season-maintenance.test.ts`（回归，不改 F20 预期）

**测试场景**

领域层：

| 场景 | 期望 |
| :--- | :--- |
| 延期场开球晚于其他场，但 `now` 未过最晚开球 + 7 天 | 副本上没有 `season_deadline_exceeded` |
| `now` 刚过最晚开球 + 7 天 | 该延期场副本为 `true`，其他状态的场次不加标记 |
| 被 `superseded_by` 顶掉的更晚开球 | 不参与最晚开球计算 |

后台服务层（`admin-league-seasons.test.ts`）：用双循环联赛，赛程已齐，其中一场 `postponed` 且已过 7 日。赛季当前 `completion_status: "completed"`，`manual_override: null`，冠军为 Wikidata。

| 请求 | 期望 |
| :--- | :--- |
| `{ manual_completed: false, reason }`，**不传**队名 | 仍是 `completed`；`champion_source` 仍是 `wikidata`；队名还在；`manual_override` 为 null |
| 同一赛程，但 `now` 还在 7 日内 | 重算为 `open`；非人工冠军按现有约 330 行清掉 |
| 杯赛 `manual_completed: false`，决赛未确认 | 仍是 `open`。不要因为联赛豁免把杯赛收掉 |
| 延期场有非空 `replaced_by`，未过 7 日 | 与领域层现有用例一致，可以完成。后台重算也应完成 |

巡检回归：`league-season-maintenance.test.ts` 里 F20「未过 7 日保持 open，过了 7 日才 completed」保持原预期。

**测试命令**

```bash
npx vitest run src/domain/league-season-status.test.ts src/application/league-season-maintenance.test.ts src/application/admin-league-seasons.test.ts
```

---

### 问题 5 · 首次收官和第一次封冠查询可能晚约 60 分钟

需求口径：决赛完成 5 分钟二次确认后立即收官，并立即查 Wikidata。现状是收官状态和休赛期冠军卡最多晚约 60 分钟。60 分钟是上限，不是每次都满。第一次查询失败之后会写入 `now + 10 分钟`，之后的重试可以走分钟 tick，那一段是通的，不要改坏。

#### 触发条件（两条都要修）

**触发 A · 刚达到收官条件，赛季行仍是 `open`**

1. 比赛已经由数据源冻结：`match_status === "finished"`，`result_version > 0`，`result_source === "provider"`。5 分钟冻结成功时 `match-poll-apply.ts` 约 86–89 行把 `recheck_status` 写成 `"pending"`，`recheck_at` / `next_poll_at` 写成 `now + 60 分钟`。这里的 `pending` 是「可以收官」的信号，不是还要再等 1 小时才收官。
2. 对应 `league_seasons` 行仍是 `completion_status: "open"`（或还没有行）。`champion_next_poll_at` 仍是 `null`。
3. 分钟 realtime tick（`scheduled-jobs.ts` 约 1223–1232 行）只有 `findChampionPollDue(now)` 非空才跑 `runLeagueSeasonsMaintenanceJob`。
4. `findChampionPollDue` 要求 `champion_next_poll_at instanceof Date` 且 `<= now`（`repositories.ts` 约 971–978 行；`cloudbase-app-repository.ts` 约 255–266 行）。`null` 被排除。`open` 的赛季也被 `completion_status === "completed"` 排除。
5. 全量巡检间隔是 `LEAGUE_SEASONS_MAINTENANCE_INTERVAL_MINUTES = 60`（`src/sync/config.ts` 约 113 行）。因此这次收官要等周期任务。

**触发 B · 已经收官，但第一次查询还没排上**

1. `completion_status === "completed"`，来源不是 `manual`，状态不是 `confirmed` 也不是 `needs_review`。
2. `champion_next_poll_at == null`。例如维护任务把赛季收官了，但 `championFetcher` 未配置、查询被跳过，或并发丢弃后没有写出下一次时间。
3. `planChampionPoll`（`champion-poll.ts` 约 46–50 行）把 `null` 当成应该查询：只有「是 Date 且还没到期」才 `not_due`。
4. 仓库筛选把 `null` 排除。分钟 tick 不跑。还是要等 60 分钟周期。

两边口径不一致：判断函数认为 `null` 该查，仓库认为 `null` 不到期。

**不构成触发、不要当成 bug 修**

- `recheck_status === "pending"` 就允许杯赛按决赛收官。这是 5 分钟冻结当时写的，符合「二次确认后立即收官」，不是要等 1 小时复查结束。
- 已有 `champion_next_poll_at = now + 10 分钟` 的重试。现有 F22 / F30 已覆盖「到期才跑、未到期不跑」。

**影响**

休赛期冠军卡和 `completion_status` 最多晚约 60 分钟。不改结算比分，不改 5 分钟冻结本身。

#### 修复方案

**设计待验证，不可直接按下列触发 A 候选条件实施。** 普通联赛在赛季中途也有已冻结且 `recheck_status=pending` 的比赛，赛季仍为 `open` 是正常状态；仅据此每分钟触发全量维护，会重复扫描甚至持续到复查状态变化。只用 `pending` 还可能在长时间停机后状态已变为 `passed` 时漏掉信号；排除管理员定果也可能遗漏人工定果的杯赛决赛。须先对照产品规则设计持久、可去重的赛季级触发或确认确已满足收官条件的查询，覆盖进程重启、1 小时复查后、人工定果、普通联赛未收官、两种仓储及锁竞争；独立验证后再确定实现，不得把下面候选条件当作已定稿。

不要把赛季维护改成无条件每分钟全量跑。那样每分钟都会扫全部联赛比赛；若触发 B 的 `null` 仍被判成「该查」，失败结果会每分钟打 Wikidata，而不是 10 分钟一次。

1. **触发 B 的查询口径对齐**
   - `InMemoryRepository.findChampionPollDue` 与 `CloudBaseAppRepository.findChampionPollDue` 增加同一类行：`completion_status === "completed"`、`champion_source !== "manual"`、`champion_status` 不是 `confirmed` / `needs_review`、且 `champion_next_poll_at == null`。
   - 已有「`champion_next_poll_at` 是 Date 且 `<= now`」的行保持不变。
   - CloudBase：现在若配置了 `lteFilter`，`null` 在数据库侧就被滤掉。新条件不要依赖 `lteFilter`。对 `completion_status === "completed"` 的结果在内存里再滤（赛季行数量小）。没有 `lteFilter` 时也必须滤掉「未来的 Date」，避免把未到期重试算进来。
   - `planChampionPoll` 不用改。它已经把 `null` 当成该查。

2. **触发 A 用持久信号，不要只靠「这一分钟刚好冻住」**
   - 进程若在冻结之后、维护之前重启，只看本分钟 `frozenByProvider` 会把信号丢掉，又变回最多等 60 分钟。
   - 在分钟 tick 上，于现有 `findChampionPollDue` 判断之外，再判断：是否存在数据源已冻结、且所属赛季还不是 `completed` 的比赛。建议的纯条件：
     - `match_status === "finished"`
     - `result_version > 0`
     - `result_source === "provider"`（不要把管理员已经定果的比赛当成「该自动收官」）
     - `recheck_status === "pending"` 或 `recheck_at` 仍在未来（二选一即可，推荐 `recheck_status === "pending"`，与「5 分钟刚确认、1 小时复查还没做」一致）
     - 用 `league_id + season_id` 找到赛季行：行不存在，或 `completion_status !== "completed"`
   - 为 true 时，这一分钟调用现有的 `runLeagueSeasonsMaintenanceJob`。维护任务自己会收官并按 `planChampionPoll` 决定是否查 Wikidata。
   - 内存仓库可以扫 `matches`。CloudBase 不要全表扫比赛：优先按 `recheck_status === "pending"` 过滤；若现有 `where` 做不到，在冻结成功路径把本场 `league_id/season_id` 记到返回值里仍然不够跨进程。跨进程必须以库内 `recheck_status` 为准。若 CloudBase 过滤字段不确定，实施时先读 `cloudbase-app-repository` 的 `where` / `lteFilter`，能等值过滤就用等值过滤。**不要**为了本项加新的赛季列，除非等值过滤证明不可用。那是额外的待决策，默认不加列。

3. **本分钟冻结是加速，不是唯一条件**
   - `pollDueMatches` 的返回值（`due-match-poll-run.ts` 约 268–276 行）可以增加 `frozen: number`，在 `frozenByProvider === true` 时累加。
   - realtime tick 若 `frozen > 0`，同样跑维护。这只让「同一分钟冻住并收官」更直，不能取代第 2 步。

4. **不要改这些行为**
   - 60 分钟周期任务仍在。它继续负责没有冻结信号的普通巡检（阵容变化、延期越过 7 日等）。
   - `champion_next_poll_at` 在未来时，分钟 tick 仍不跑（F30 未到期用例必须保持）。
   - 人工冠军、`needs_review`、已 `confirmed` 不因为 `recheck_status` 再查 Wikidata。`planChampionPoll` 已挡住；测试要锁住。
   - 不把 `LEAGUE_SEASONS_MAINTENANCE_INTERVAL_MINUTES` 改成 1。

5. **维护任务内部不用为了本项改收官公式**。问题 4 的豁免函数若已抽出，巡检继续用它即可。本项只改「什么时候调用 `run`」。

#### 验证计划

实施前先用现有测试确认红灯位置，实施后再跑。本文没有跑过。

1. **触发 B，分钟 tick**
   - 文件：`src/runtime/scheduled-jobs.test.ts`，放在 F30 旁边。
   - 插入一条已 `completed` 的赛季：`champion_status` 为 `none` 或未设置，`champion_source` 不是 `manual`，`champion_next_poll_at: null`，`champion_status` 也不是 `confirmed` / `needs_review`。
   - `mode: "realtime"`，`serverNow` 落在 60 分钟周期未到的窗口（可照 F22 先写一条周期完成时间）。
   - 期望：`leagueSeasons.run` 被调用 1 次。`periodFinalize` / `dailyConsistency` 不被调用。
   - 对照：同一行若 `champion_next_poll_at = now + 10 分钟`，`run` 不被调用。这是现有 F30 的加强，不要把「未到期」改成会跑。

2. **触发 B，仓库**
   - `findChampionPollDue` 的内存实现：`null`、到期 Date、未来 Date 三条。只返回前两类中符合来源和状态的行。
   - CloudBase 实现若有单测就补；没有单独测试文件时，至少让内存实现与 CloudBase 的内存过滤函数共用一个纯函数，单测打在纯函数上，避免两套谓词再次分叉。推荐抽出 `isChampionPollDue(season, now)`，两处仓库都调用它。

3. **触发 A，重启之后的下一分钟**
   - 不要依赖「本分钟 poll 返回 frozen」。
   - 仓库里放一场已冻结比赛：`finished`、`result_version: 1`、`result_source: "provider"`、`recheck_status: "pending"`、`recheck_at` 在未来。
   - 赛季行 `completion_status: "open"`，`champion_next_poll_at: null`。
   - realtime tick **不**经过一次新的冻结。期望仍调用 `leagueSeasons.run`。
   - 对照：赛季已经 `completed`，且 `champion_next_poll_at` 在未来，比赛虽 `recheck_status === "pending"`，也不要因为这场比赛再跑维护（重试未到期）。
   - 对照：`result_source === "admin"` 的完赛不要触发。
   - 对照：`recheck_status === "passed"` 或已经不是 `pending` 的旧完赛不要每分钟触发。否则 1 小时复查通过后会永久每分钟跑维护。

4. **同一分钟冻结**
   - 若做了 `frozen` 计数：`pollDueMatches` 单测里，成功冻结返回 `frozen >= 1`，未冻结（管理员已定果、或 `frozen: false`）返回 `0`。
   - `scheduled-jobs`：本分钟 `due_match_poll.frozen >= 1` 且没有到期冠军时，仍调用维护一次。这里允许用 stub 的 poll 结果，不必打外部源。

5. **第一次失败后的间隔**
   - 用 `league-season-maintenance` 现有冠军轮询用例，或补一条：`open` 赛季在本次 `run` 中变为 `completed`，fetcher 返回空。落库 `champion_status: "polling"`，`champion_next_poll_at = now + 10 分钟`，`champion_poll_started_at` 被写上。
   - 紧接着 `now + 1 分钟` 的 realtime tick 不再调用 `run`（触发 A 的赛季已经 `completed`，触发 B 的 `next_poll_at` 未到期）。
   - `now + 10 分钟` 的 tick 再次调用。这就是现有 F22 的 realtime 版本，必须保持。

6. **不测生产、不测真实 Wikidata**。fetcher 用 stub。不要为了验证去改库里的赛季行。

**关联文件**

- `src/runtime/scheduled-jobs.ts`（realtime 条件，约 1223–1232 行；周期门控约 419–442 行不要把 60 分钟改掉）
- `src/runtime/scheduled-jobs.test.ts`
- `src/infrastructure/repositories.ts`（`findChampionPollDue`）
- `src/infrastructure/cloudbase-app-repository.ts`（同名方法）
- 新建或内联纯函数 `isChampionPollDue`（放在 `champion-poll.ts` 或仓库文件旁，两处共用）
- `src/application/due-match-poll-run.ts`（可选的 `frozen` 计数）
- `src/application/due-match-poll-run.test.ts`（若加了计数）
- 阅读即可：`src/application/champion-poll.ts`、`src/application/match-poll-apply.ts`、`src/sync/config.ts`

**测试命令**

```bash
npx vitest run src/runtime/scheduled-jobs.test.ts src/application/champion-poll.test.ts src/application/league-season-maintenance.test.ts src/application/due-match-poll-run.test.ts
```

`champion-poll.test.ts` 若本次没改 `planChampionPoll`，这条是回归，不是新用例。文件名以仓库里实际测试文件为准；若冠军轮询测试不在这个路径，改跑包含 `planChampionPoll` 的那个文件，不要另起一套测试框架。

---

## 四、分片实施顺序

1. **片 B（问题 2）** 与 **片 C（问题 3）** 可以并行。文件不重叠。
2. **片 A（问题 1 和 4）** 单独做。先改管理页提交条件，再抽 7 日豁免并接到后台重算。同一片的单测一起跑，避免「重算打回 open」和「顺手锁冠军」互相掩盖。
3. **片 D（问题 5）** 放在片 A 之后或并行。它不改 `evaluateLeagueSeason` 的公式。若片 A 已经把豁免抽成纯函数，片 D 不要再复制 7 日常量。
4. 每片结束只跑该片命令。四片都落地后跑第七节，不要在中途跑 build。

未提交的 CR-MAIN 修改是基线的一部分。实施时用补丁叠加上去，不要 `stash`、不要整文件回退到 `HEAD`。

---

## 五、现有测试（回归时要仍绿，不要改预期来迁就新 bug）

| 区域 | 已有用例 | 和本方案的关系 |
| :--- | :--- | :--- |
| 后台赛季 | `admin-league-seasons.test.ts`：人工冠军停止轮询；同名可转人工；不传队名字段则不动冠军；取消杯赛手动收官；CR-MAIN-06 清空重置 | 问题 1 默认不改「同名即转人工」的 API 预期。问题 4 新增用例，不改杯赛用例 |
| 管理页 | `admin/admin-frontend.test.mjs`：空队名赛季提交会带上新队名；表格展示 Wikidata / 人工 | 问题 1 加「预填自动冠军原样保存则不传队名」。旧用例的空队名填写路径保持 |
| 赛季巡检 | `league-season-maintenance.test.ts` F20：延期未过 7 日保持 open，过后 completed | 问题 4 抽函数后预期不变 |
| 领域收官 | `league-season-status.test.ts`：`season_deadline_exceeded`、`replaced_by`、非豁免延期保持 open | 问题 4 只增加标记函数的用例 |
| 调度 | `scheduled-jobs.test.ts` F22：未到期跳过、到期 `champion_poll_due`；F30：到期跑维护、未到期不跑 | 问题 5 不得让「未来的 next_poll_at」开始跑 |
| 5 分钟 | `match-poll-scheduler.test.ts`、`match-poll-apply.test.ts`：首次快照、比分变化重计时、满 5 分钟 `ready_to_freeze`、未真正冻结不写复查 | 问题 2 只增加撤回清空。满 5 分钟且比分未变仍冻结 |
| 展示 | `match-presentation.test.mjs`：stage 优先、`semi-finals`、斜杠 `1/16-finals` 目前期望不是「决赛」 | 问题 3 把连字符 slug 锁成「1/16 决赛」。纯决赛用例保持 |
| 阶段推导 | `match-stage.test.ts`：CR-MAIN-02 的 `1/16`、`1/4`、`eighth-finals` | 问题 3 不改这个文件 |

---

## 六、上轮其他线索 · 待核查，不要纳入本轮必须实现

下列条目来自同一轮只读审查。它们**不是**已证实必须修的缺陷。有的只是代码路径存在，报文或库里有没有这样的数据并未核对；有的与需求字面冲突，但是否改产品口径没有拍板。实施第五章之前不要做这些。若要做，先单独确认，再另开改动。

每条给一个核查建议，不是补丁。

### 6.1 同步与冻结

1. **兜底比分差异未被记下，也不按兜底结果结算**
   - 线索：快照来自兜底源时，5 分钟后主源恢复且比分不同。`scheduleFinishConfirmation` 在 `fallback_source === false` 时用主源比分重开 5 分钟（`match-poll-scheduler.ts` 约 163–169 行）。此时还没冻结，交叉校验不会写复查单。
   - 冲突：主源路径写的是「比分变化则重计时、仍按主源结算」；兜底路径的文字更接近「不一致要记差异，并按两次一致的兜底赛果结算」。实现走了前者。
   - 建议：先对照 v0.3beta 原文定口径，再决定是记 `second_confirm_mismatch` / 复查单，还是维持主源重计时。不要在口径未定前改冻结源。

2. **冻结失败后 `next_poll_at` 停在过去，每分钟重试**
   - 线索：`ready_to_freeze` 的 change 不含新的 `next_poll_at`。冻结没写成 `result_version > 0` 时，`match-poll-apply.ts` 约 76–84 行可能什么都不推进。缺 mapping、状态机冲突、事务内抛错都会这样。状态冲突时还有人每次 `insert` 一条 `provider_snapshots`。
   - 已挡住的部分：未真正冻结不再写 `recheck_status = "pending"`（CR-MAIN-03，工作区已有）。
   - 建议：统计现网是否真有 `result_version === 0` 且 `next_poll_at <= now` 的比赛，再决定退避间隔和次数上限。不要先写死「失败一次就转人工」。

3. **1 小时复查主源不可用时不退避，也不结案**
   - 线索：`primary_unavailable` 时不写比赛。`recheck_status` 仍是 `pending`，`next_poll_at` 仍是过去的 `recheck_at`，之后每分钟打主源。
   - 建议：与第 2 条一起看失败次数。核对 `result-recheck-service` 的 `primary_unavailable` 分支后再定是 10 分钟退避，还是 N 次后留下复查单并停手。本文不选方案。

4. **复查时只要不是 finished，就当变更并永久停止**
   - 线索：主源有响应，但状态是 live / scheduled / postponed，即使比分与冻结值相同，也会 `one_hour_recheck_changed` 且 `next_poll_at = null`。
   - 需求字面是「完赛状态变化要记录且不自动重结算」。没有重试，是否过严不确定。
   - 建议：先看复查单里有没有「比分相同但状态瞬时非完赛」的样本。没有样本就不要改。

5. **5 分钟交叉校验只记不一致**
   - 线索：副源与快照相同返回 `action: "none"`，不写记录。副源为 null 时整段跳过，只有日志。结算仍按主快照进行，这点符合「不阻塞」。
   - 建议：若后台需要看见「通过」或「BSD 无数据」，再加留档。不要为了留档改变冻结结果。

6. **开球后若仍报未开赛，间隔保持 3 分钟**
   - 线索：`scheduleNotStarted` 在已过开球前 3 分钟后仍是 `now + 3 分钟`。只有进入进行中才 1 分钟。
   - 建议：这是发现开球变晚，不改变结算比分。除非产品要求开球后加密探测，否则保持。

7. **兜底源 `sp` 的加时/点球比分被抽掉后，调度变成空操作**
   - 线索：`guardSportApiObservation`（`due-match-poll-run.ts` 约 286–307 行）在还没有常规比分时把 AET/PEN 的常规比分置空并设 `missing_score`。`fallback_source === true` 时失败被忽略，完赛分支因比分非法返回空 change。`next_poll_at` 不前移，每分钟再打，直到 BSD 恢复或熔断。不会把 120 分钟总分写成 90 分钟赛果。
   - 已挡住的相邻问题：已冻结后 `sp` 的 AET/PEN 不再反复打开 `ProviderResultPending`（CR-MAIN-07）。
   - 建议：确认兜底额度是否会被这种空转打满。若会，再给这个失败一个退避或挂起。不要把 AET 总分写入 `regular_*`。

8. **日期窗口不确定**
   - 线索：主源查询是开球日当天。BSD 的 `date_to` 是否含当天，仓库里没有证据。不能据此断定欧冠、杯赛、中超都会 miss。
   - 建议：用一条真实或录制的 BSD 请求核对 `date_to` 边界。未核对前不要改查询窗口。

9. **`finishRawStatus` 把多数状态收成 FT**
   - 线索：有人只把 `pen_ft` / `PEN` / `PENS` 收成点球完赛，其余一律 `FT`。状态码仅为 `P` 且 `live_phase` 不是 `pen_ft` 时，冻结后阶段可能标成 FT。实际报文是否这样，不确定。
   - 建议：先收集完赛报文再改归类。

### 6.2 展示与比分

1. **加时/点球进行中，主比分仍是 VS**
   - 线索：未冻结前账本不写 `regular_*`。列表只在两侧 `regular_*` 都有值时显示大比分，否则是 `VS`。辅助行可以是「加时 +1 : +0」。冻结后才有三段格式。
   - 建议：这是账本不变量和展示的缺口，不是标错决赛。若要做，先定进行中 90 分钟比分能不能在 `result_version === 0` 时展示，且不得写入结算字段。本轮不做。

2. **加时比分是净增还是加时后总分，仓库不能断定**
   - 线索：`formatScoreLine` 把 `extra_*` 加回 90 分钟比分。单测按净增编写。没有真实 API 样例证明字段含义。若上游其实是加时后总分，界面会加两次。
   - 另一条已确定的代码行为：只到一侧时，另一侧按 0。数据源会不会只给一侧，不确定。
   - 建议：用一场已知加时赛的原始 JSON 对照 `score.extratime`。未对照前不要改加法。

3. **`stage` 盖掉欧冠首回合/次回合**
   - 线索：同时有 `stage === "semi_final"` 和数字轮次 15/16 时，`formatRound` 先返回「半决赛」，不再走 `CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS`。13 会变成「1/4 决赛」而不带回合。
   - 不确定两字段是否同时出现。若 `stage` 为空，数字轮次文案仍在。
   - 建议：抽一条欧冠淘汰赛的列表 payload。没有「stage 与 11–16 同时存在」就不要改优先级。

4. **阶段表之外的杯赛轮次仍是英文**
   - 线索：`3rd Round`、`Round 5`、`Round of 32 Finals` 原样返回。后者不会误成「决赛」。纯数字 `05` 会显示「第 5 轮」。
   - 建议：等 BSD 实际是 `round_number` 还是英文轮次名再做中文映射。不要和问题 3 混在一个补丁里。

5. **加时已开始但分钟仍小于 91 时，阶段变成空**
   - 线索：`status === "extratime"`、`period` 为空、`current_minute` 是小于 91 的数字时，`bsd-live-phase.ts` 返回 `null`。分钟为 `null` 才会给 `et_first_half`。`penalties` 且 `period` 为空这条，工作区里的 CR-MAIN-08 已经能回到点球。
   - 不确定：BSD 进入加时后分钟是否会停在 90 或更小。
   - 建议：先看进行中加时报文的 `current_minute`。不要为了猜测把所有 `< 91` 都标成加时上。

6. **「我的预测」和分享卡没有接上 `stage` / `round_name`**
   - 线索：`my-predictions.js` 约 135 行、`share-card.js` 约 216 行只传 `round_id` 和 `league_id`。预测列表的联赛名表也可能没有六项杯赛。
   - 问题 3 会修好这两处的 `1-16-finals` 误显示，因为 slug 本身会被映射。
   - 建议：接口 payload 有没有 `stage` / `round_name` 还没追完。追完再改调用参数。`1-8-finals`、`1-4-finals`、`1-2-finals` 在不传 `stage` 时，归一化后是 `1 8 finals` 这类，现有斜杠规则对不上，可能也被收成「决赛」。列表和详情若 `stage` 已是 `round_of_16` / `quarter_final` / `semi_final` 则不受影响。这条与问题 3 相邻，但用户确认范围只含 `1-16-finals`（及同形的 32/64/128）。`1-8` / `1-4` / `1-2` 先用单测记录现状，是否在本轮一起映射，实施前问一次；**默认不要自行加进问题 3 的必须范围**。若问完要做，只扩展 `mapEnglishRoundLabel` 的分数规则，仍不要改页面参数。

7. **有数字 `round_number` 时，32 强等名称直接丢**
   - 线索：BSD 有 `round_number` 时，`round` 只留两位数字，阶段原文进 `round_stage`。`round-of-32` 一类 `deriveMatchStage` 得到 `null`，于是 `round_id` / `round_name` 都是 `01` 这种数字，展示「第 N 轮」。
   - 建议：看杯赛报文是否经常带 `round_number`。带了的话，问题 3 的 slug 路径根本不会出现。两条都先别当生产故障。

### 6.3 封冠与赛季

1. **Wikidata 没有收束到唯一赛季，多个 winner 会直接确认**
   - 线索：同一母体下两条英文标签都含起始年、都不含上一年，并且都有冠军陈述时，结果按语言优先级铺平，不检查是不是同一个 winner。第一个能对上的名字会被写成 `confirmed`。
   - 不确定：这 13 个赛事在 Wikidata 上是否真有第二条同时命中。这次没有重打 SPARQL。
   - 建议：对每个联赛的当前赛季跑一次只读 SPARQL，看 `LIMIT 20` 的结果是不是同一 winner。有歧义再加「多个不同 winner 则不确认、进入 `needs_review`」。没有歧义不要改查询。

2. **队名归一用的是全库球队**
   - 线索：`teams.findAll()` 之后，其他联赛的同名球队可能先占住规范化键，冠军展示名变成另一支球队的 `name_zh`。
   - 不确定：现有球队表有没有跨赛事重名。没有查库。
   - 建议：只读查重名。没有重名就不要改成按联赛过滤。

3. **已经落库的 `stage = "final"` 不会随规则修正重算**
   - 线索：阶段规则收紧之前插入的比赛，若当时把 `1/4-finals` 写成了 `stage = "final"`，之后赛程同步看到已有 mapping 会直接拒绝，不回写 `stage`。`isFinalMatch` 仍认已存的 `stage`。
   - 不确定：只有已经用修复前的推导对真实库建过档，才会有脏数据。`origin/main` 没有这套字段。这次没有查库。
   - 建议：上线前用只读查询数 `stage = "final"` 且 `round_name` 含 `1/4`、`1/8`、`1/16`、`semi` 以外的「final」字样的行。没有脏数据就不要写迁移。有脏数据再单独做回填，不要塞进本方案的五片。

4. **封冠请求的几秒内，任意 `updated_at` 变化都会丢掉本轮收官判断**
   - 线索：`league-season-maintenance.ts` 约 141–157 行。Wikidata 返回前管理员保存了该行，`updated_at` 变了就 `Object.assign(next, current)`，本轮刚算出的收官状态被库里的旧行盖掉。人工冠军会被保留，这是对的。
   - 这是 CR-MAIN-01 的工作区修复带来的收窄，不是原来的死循环。没有并发写入时，只是多等一轮。
   - 建议：先看会不会有别的任务在这几秒内写同一赛季行。不要在未确认前放宽 `updated_at` 判断，以免把 CR-MAIN-01 的并发保护拆掉。若问题 5 让维护紧跟冻结，这段并发窗口会更常被管理员保存撞上。实施问题 5 时不要「顺便」删掉 `updatedAtChanged`。

5. **后台列表看不到 72 小时窗口还剩多少**
   - 线索：列表项没有 `champion_poll_attempts` / `champion_poll_started_at`。页面只能看到「轮询中 / 待人工复核」。
   - 建议：属展示增强。本轮不做。

6. **保存时复选框会带上 `manual_completed: false`，可能把自动收官写回进行中**
   - 线索：自动收官没有 `manual_override`，复选框是关的。一次「只改冠军」会走重新判定。判定仍是 `completed` 时不会被重新打开。若当时判定已变成 `open`，这次保存会写回进行中；请求里若带了冠军字段，不会顺手清掉冠军名。
   - 问题 4 修的是「延期豁免没参与这次重算」。其他原因导致判定变 `open`（缺场、未完赛）是另一回事。
   - 建议：问题 4 的测试覆盖 7 日延期即可。不要把所有 `manual_completed: false` 都改成「保持原收官状态」。

---

## 七、全部落地后的回归

四片都改完、各自的命令都跑过之后，再跑：

```bash
npm run typecheck
npx vitest run
```

范围只包括类型检查和仓库里的 vitest。不要在本任务里执行 `npm run build`、`npm run deploy:preflight`、`npm run cloudbase:deploy`，不要连生产库，不要 commit。

通过标准由实施者根据命令输出判断。本文不预写「已经通过」。若失败，保留失败输出里的文件名和用例名，不要用改期望去压掉问题 1～5 之外的旧用例，除非该用例就是本方案点名要改的那一条（问题 3 的斜杠 `1/16` 文案、以及问题 1 只有在选定「后端显式标志」时才改的同名转人工用例）。

---

## 八、实施时不要做的事

- 不要修改本文件以外的文档来「同步状态」。状态写在实施者的提交说明里，不写回本方案冒充已完成。
- 不要实施第六节。
- 不要实施意甲附加赛和 BSD 积分榜收官。
- 不要回退 CR-MAIN-01～10 的未提交修复。
- 不要把 `1-16-finals` 的展示修复做成 `deriveMatchStage` 返回 `final`。那会提前收官。
- 不要把完赛撤回实现成「直接冻结」或「删掉 5 分钟等待」。
- 不要把问题 5 实现成每分钟无条件调用 Wikidata。

---

## 九、修复后复审补充（2026-12-02）

复审基线为本地 `main` 的 `e952079` 加当前未提交工作区；使用 Claude Code + `grok/grok-4.7`、`xhigh`，由主审对照源码复核。以下是复审发现，尚未修复。此前问题 2 的快照清理，以及问题 1、3、4 的原有触发链已覆盖；问题 5 的首次查询到期筛选已对齐，冻结成功当分钟也会触发维护，但下面的恢复缺口仍在。

### R2-01 · 无斜杠分数轮次被后端判成决赛（新发现）

- **位置**：`src/domain/match-stage.ts:14`、`:32`、`:50`、`:53`；`src/provider/fixture-mapper.ts:293`；`src/application/provider-schedule-sync.ts:93`；`src/domain/league-season-status.ts:70`；`miniprogram/utils/match-presentation.js` 的 `formatRound`。
- **触发**：上游原始 `round_stage` 或轮次就是 `1-16-finals`、`1-32-finals` 等不带斜杠的形式。此处不同于原问题 3 的上游 `1/16-finals` 被转换成 slug 后展示错误。
- **证据**：`deriveMatchStage` 将连字符替换为空格，但非决赛排除式只识别斜杠；在本工作区用 Node 执行函数，`1/16-finals` 返回 `null`，`1-16-finals` 和 `1-32-finals` 均返回 `final`。映射器会把该结果传给赛程同步；`isFinalMatch` 将保存的 `stage=final` 视为决赛。
- **影响**：列表和详情优先使用 `stage`，因此显示“决赛”；杯赛在该场满足完赛及复查或管理员定果条件时，还可能提前收官。是否存在真实上游报文或已落库受影响数据，本次未查生产库，不能声称线上已发生。
- **建议方案**：在后端阶段推导中对斜杠、连字符及空格形式统一识别早期分数轮次，排除 `1-16`、`1-32`、`1-64`、`1-128`、`1-256` 等非决赛，再判断纯决赛；保持半决赛、四分之一决赛、八分之一决赛和纯决赛的现有映射。检查已有记录是否需要修正时，先确认数据和同步路径，不能假设仅更改推导函数就会回填已存 `stage`。
- **验收场景**：为 `deriveMatchStage` 增加上述多种分隔符和真决赛对照；覆盖 provider 映射→赛程保存→`isFinalMatch` / 收官判断；覆盖列表与详情展示。使用 mock/隔离数据，禁止改生产数据。定向运行 `npx vitest run src/domain/match-stage.test.ts src/domain/league-season-status.test.ts src/provider/fixture-mapper.test.ts miniprogram/utils/match-presentation.test.mjs`；并按新增页面用例所在文件补跑页面测试。

### R2-02 · 冻结后首次收官信号丢失（此前已说明的风险，修复后仍存在）

- **位置**：`src/runtime/scheduled-jobs.ts:912`、`:924`、`:1224`；`src/application/match-poll-apply.ts:86`；`src/application/champion-poll.ts:53`。
- **触发**：杯赛决赛在当前 tick 已成功冻结，但随后维护前进程退出、维护调用抛错，或维护锁被其他任务持有且持锁任务没有看到该次冻结。比赛已进入一小时复查等待，赛季仍为 `open`。
- **实际行为**：实时任务只检查本次 `dueMatchPoll.frozen > 0` 或已收官赛季的 `findChampionPollDue`；下一分钟若无新冻结，`open` 赛季不满足冠军到期条件，无法因先前冻结再次触发维护。需要等周期维护；若周期锚点刚被更新，可能接近 60 分钟。具体耗时取决于周期和运行状态。
- **已修复部分**：已收官且首次 `champion_next_poll_at=null` 的查询筛选已对齐；同一 tick 成功冻结后能触发维护，失败后的既有十分钟冠军重试须保留。
- **建议方案**：先完成第五节“设计待验证”的持久触发、去重与消费方案，再实现可靠恢复。不能仅以“任一 pending 比赛 + open 赛季”触发全量维护：普通联赛未收官也满足，可能每分钟重复扫描；还须考虑 `passed` / `changed` 后恢复、人工定果、锁竞争、重启及避免重复查询 Wikidata。
- **验收场景**：用隔离仓储和 mock 模拟冻结持久化后进程退出、锁占用及维护异常；后续 tick 不发生新冻结仍最终收官并首次查询；普通赛季中途完赛不产生每分钟重复全量扫描；复查状态变化、人工定果和十分钟重试按确定的产品规则验证。定向运行 `npx vitest run src/runtime/scheduled-jobs.test.ts src/application/due-match-poll-run.test.ts src/application/champion-poll.test.ts`，并补两种仓储对应测试。

**本轮验证**：定向运行 9 个测试文件、250 项通过；这不覆盖上述新增反例。未进行生产数据核查、真实上游报文验证或微信开发者工具人工验证。此前明确跳过的意甲附加赛及 BSD 积分榜收官保持跳过。
