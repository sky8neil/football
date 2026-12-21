# 杯赛启用 SP 兜底与全联赛接入 API-Football 最终兜底需求文档（v1.0）

- **日期**：2026-12-21
- **背景**：预生产环境（`ali2c2g`）仍有 10 场杯赛（英足总杯、意大利杯、国王杯、法国杯）因主源 BSD 未返回合法整数比分被判 `INVALID_FINAL_SCORE` 而无法结算。经实测，SP（`sportapi`）能完整返回这 10 场杯赛数据；同时新注册了 `api-football.com`（`v3.football.api-sports.io`，免费套餐 100 次/天）作为全联赛最终兜底。
- **范围声明**：此前讨论的“外网搜索引擎兜底方案”**本次暂不纳入，直接忽略**。
- **安全声明**：API Key 仅通过服务器环境变量（`/etc/football/football.env`）注入，严禁硬编码写入代码或 Git 文档。

---

## 1. 业务目标

1. **启用 SP (`sportapi`) 作为杯赛备用兜底源**：补齐杯赛配置与适配器字段（点球比分、胜方），当主源 BSD 请求失败或返回非法/缺失比分时自动切换 SP。
2. **接入 API-Football (`v3.football.api-sports.io`) 作为全联赛最终兜底源**：对所有联赛（五大联赛、中超、欧冠、六大杯赛）在现有“主源 → 副源/SP”之后再增加一层最终兜底，严格控制在其 100 次/天免费配额内。
3. **打通“业务级比分无效”的自动换源链路**：解决当前换源仅在 HTTP 报错时触发、遇到 `INVALID_FINAL_SCORE` / `PROVIDER_RESULT_PENDING` 不会自动问兜底源的问题。

---

## 2. 实测事实与现有代码限制（2026-12-21 核实）

### 2.1 SP (`sportapi`) 实测与现状
- **10 场滞留杯赛全部命中**（英足总杯 2 场、意大利杯 1 场、国王杯 1 场、法国杯 6 场）：
  - 已确认 SP 联赛编号：`fa_cup = 58`、`coppa_italia = 30`、`copa_del_rey = 32`、`coupe_de_france = 28`（`efl_cup`、`dfb_pokal` 待查证补充）。
  - 返回格式：整数主客比分 + 状态（`AET` / `PENS`）+ 点球比分 + 胜方（`winner`）+ 轮次。
  - **关键限制**：SP **没有单独的 90 分钟常规比分**——`AET` 场次给的是加时后总比分，`PENS` 场次给的是点球前（加时后）的平局比分。
- **现有代码缺口**：
  1. `src/provider/sources.ts:152-159` 与 `src/domain/config.ts` 中，SP 仅配置了中超（`85`），6 个杯赛的 `provider_refs.sp` 均为 `null`。
  2. `src/provider/sportapi-adapter.ts:28-60` 仅映射了总比分和状态，**丢弃了 `score.penalty` 和 `teams.*.winner`**。
  3. `src/application/provider-fixture-sync.ts:1049-1085` 与 `src/application/due-match-poll-run.ts:453-482` 明确拦截 `sportapi` 的 `AET`/`PEN`（记为 `PROVIDER_RESULT_PENDING`，原因 `sportapi_extra_time_score_not_regular`）；`src/application/provider-result-adoption.ts:46-58` 不承认 `sportapi` 单源采纳。

### 2.2 API-Football (`v3.football.api-sports.io`) 实测与现状
- **实测账号与配额**：`Free` 套餐，**100 次/天**（UTC 日边界），请求头 `x-apisports-key: <FOOTBALL_PROVIDER_KEY_AF>`。
- **实测关键限制（Free 套餐行为）**：
  1. **不能传 `season=2026`**：实测 `GET /fixtures?date=2026-12-20&league=66&season=2026` 返回错误 `Free plans do not have access to this season, try from 2022 to 2024.`。
  2. **仅开放近 3 天滚动窗口（昨天 / 今天 / 明天）**：实测 12-21 查询 `date=2026-12-19` 被拒（`try from 2026-12-20 to 2026-12-22`）。
  3. **可用的正确查询方式**：实测 **`GET /fixtures?date=2026-12-20`（不传 `league` 和 `season`）直接成功**，单次返回当天全球全部 641 场比赛（含 `season: 2026`），且**完整包含 `score.fulltime`（真正的 90 分钟比分）、`score.extratime`、`score.penalty`、`status.short`（`FT`/`AET`/`PEN`）**！
- **现有代码现状**：
  1. `Provider.ApiFootball = "api_football"` 枚举及 `fixture-mapper.ts` 解析逻辑已存在，但未作为多源节点接入 `ProviderRegistry`（`sources.ts` 仅含 `fd/bsd/5d/of/sp`）。
  2. `src/domain/config.ts` 中五大联赛/中超/欧冠已有 `api_football_league_id`，但 **6 个杯赛全为占位 `"0"`**（标准 ID 需补齐：英足总杯 `45`、英联杯 `48`、国王杯 `143`、意大利杯 `137`、德国杯 `81`、法国杯 `66`）。
  3. B 端代理（`ops/proxy/Caddyfile` 与 `src/provider/proxy-router.ts`）尚未配置 `v3.football.api-sports.io` 路由。

### 2.3 现有换源断链（为什么主源比分无效时不换源）
1. **传输层只管抛错**（`src/provider/registry.ts:816-898`）：主源返回 HTTP 200 但比分非法（`INVALID_FINAL_SCORE`）时不会触发切源。
2. **批同步层 `secondarySucceeded` 阻断**（`src/application/provider-window-loader.ts:239, 268`）：只要 `secondary` 请求没抛错就跳过 `fallback`，即使未命中或比分无效。
3. **暂停重试一刀切**（`src/application/provider-window-loader.ts:141-145, 249-253`）：主源连续 3 次 `INVALID_FINAL_SCORE` 触发 `auto_retry_paused` 后，会把主源和所有兜底源一起过滤掉。
4. **单备源失败早退**（`src/application/due-match-observer.ts:398-401`）：某个备源查到比赛但解析失败时直接返回，不继续尝试下一级兜底源。
5. **陈旧恢复硬编码**（`src/application/provider-stale-recovery.ts:194, 249-269`）：只查主源和 `of`，不查 `sp` 和最终兜底源。

---

## 3. 核心需求清单

### FR-1：启用 SP (`sportapi`) 作为杯赛兜底
1. 在 `src/domain/config.ts` 与 `src/provider/sources.ts` 中为杯赛配置 SP 映射与兜底角色：
   - 先启用已实测确认的 4 个杯赛：`fa_cup (58)`、`coppa_italia (30)`、`copa_del_rey (32)`、`coupe_de_france (28)`；角色设为赛果/比赛兜底（`fallback`），不抢占赛程主源。
   - 同步支持 `FOOTBALL_PROVIDER_LEAGUE_REF_SP` 环境变量覆盖，便于后续补充 `efl_cup`、`dfb_pokal`。
2. 补齐 `src/provider/sportapi-adapter.ts` 字段映射：
   - 保留并透传 `score.penalty`（点球比分）与 `teams.home.winner / teams.away.winner`（胜方），不再丢弃。

### FR-2：接入 API-Football (`af`) 作为全联赛最终兜底
1. **源定义与配置**：
   - 新增源 ID `af`（映射至 `Provider.ApiFootball`），默认地址 `https://v3.football.api-sports.io`，鉴权头 `x-apisports-key`，密钥环境变量 `FOOTBALL_PROVIDER_KEY_AF`，可选覆盖地址 `FOOTBALL_PROVIDER_URL_AF`。
   - 覆盖全部 13 个受支持联赛，角色仅设为**最终兜底（最低优先级 `fallback`）**，**禁止参与** `future_schedule`、`full_schedule_verify`、`live_match`、`near_match` 常规同步。
   - 补齐 `src/domain/config.ts` 中 6 个杯赛的 `api_football_league_id`（`45 / 48 / 143 / 137 / 81 / 66`，开发前通过一次实测响应核验）。
2. **Free 套餐适配与 100 次/天配额硬保护**：
   - **按日全量拉取 + 内存缓存**：统一调用 `GET /fixtures?date=YYYY-MM-DD`（不传 `league`/`season` 绕开 Free 套餐赛季限制），结果按 `date` 在内存缓存（默认 TTL 10 分钟），再本地按 `api_football_league_id` 过滤。同一天多场/多联赛触发兜底共享 1 次请求。
   - **近 3 天窗口校验**：调用前先校验目标比赛 UTC 日期是否在 `[today - 1d, today + 1d]` 内；超出窗口直接本地跳过，**不发请求、不耗配额**。
   - **预算与响应头**：设 `daily_prod: 90`（留 10% 余量）、`day_boundary: "utc"`，解析响应头 `x-ratelimit-requests-remaining` 实时同步剩余配额。
3. **B 端代理支持（如 A 端需走代理）**：
   - 在 `ops/proxy/Caddyfile` 与 `src/provider/proxy-router.ts` 新增 `/af/* -> https://v3.football.api-sports.io/*` 固定白名单路由。

### FR-3：多级兜底链路与“业务比分无效”自动换源
1. **统一兜底优先级**：
   - 五大联赛：`5d`（主） → `bsd`（副） → `af`（最终兜底）
   - 中超：`bsd`（主） → `5d`（副） → `sp`（兜底） → `af`（最终兜底）
   - 杯赛：`bsd`（主） → `sp`（一级兜底） → `af`（最终兜底）（注：顺序视 Q1 决策微调）
   - 欧冠：`bsd`（主） → `af`（最终兜底）
2. **扩展换源触发条件**：
   - 除 HTTP/超时/配额错误外，当上级源返回 `INVALID_FINAL_SCORE`、`PROVIDER_RESULT_PENDING`、`missing_score`、未匹配到 fixture 时，**继续向下一级兜底源查询**，不得早退。
   - 解除 `provider-window-loader.ts` 中 `secondarySucceeded` 对下级兜底的误阻断。
   - 调整 `isInvalidFinalScoreAutoRetryPaused`：暂停仅作用于连续失败的**主源**，不阻断兜底源对这批比赛的补查；一旦兜底源补出合法比分并入库，自动关闭原 `INVALID_FINAL_SCORE` 阻塞异常并推进结算。

### FR-4：采纳与结算规则对齐
- 根据下节 Q1 拍板结果，统一更新 `decideProviderResultAdoption`、`provider-fixture-sync.ts` 与 `due-match-poll-run.ts` 对 `sp` / `af` 兜底赛果的采纳规则，确保合法兜底赛果能正常推进 `finished + waiting → 10 分钟冷静期 → 自动结算`。

---

## 4. 已拍板决策记录（2026-12-21）

1. **兜底顺序与 90 分钟口径**：**第一兜底用 `sp`，第二兜底用 `af`**；普通 `FT` 由 `sp` 直接结算（不耗 `af` 额度）；近 3 天内杯赛 `AET`/`PEN` 由 `sp` 顺延交 `af` 拿真实 90 分钟比分，超 3 天或 `af` 2 次未拿到则采纳 `sp` 补录。
2. **重试与停止规则**：完场核对主源失败上限 **2 次**、滞留兜底上限 **2 次**；`af` 对 `sp` 每 **30 分钟 1 次、60 分钟最多 2 次** 停止主动触发，同时打 `af_fallback_watch` 标签，在 3 天内每次触发 `af` 时顺路把 3 天内其他未出结果比赛一起查一遍。
3. **12-19 滞留的 10 场杯赛**：发版后直接由 **SP 自动补录结算**。
4. **杯赛范围与网络路径**：补齐全部 6 大杯赛（含 `efl_cup`、`dfb_pokal`）；`v3.football.api-sports.io` **走 B 端代理新增 `/af/*` 路由**。

> 详细开发落地文档见：[CUP_SP_AND_API_FOOTBALL_FALLBACK_DEV_PLAN__2026-12-21__v1.0.md](file:///home/football/docs/CUP_SP_AND_API_FOOTBALL_FALLBACK_DEV_PLAN__2026-12-21__v1.0.md)。
