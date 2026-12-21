# 杯赛启用 SP 兜底与全联赛接入 API-Football 最终兜底详细开发文档（v1.0）

- **日期**：2026-12-21
- **关联需求**：[CUP_SP_AND_API_FOOTBALL_FALLBACK_REQUIREMENTS__2026-12-21__v1.0.md](file:///home/football/docs/CUP_SP_AND_API_FOOTBALL_FALLBACK_REQUIREMENTS__2026-12-21__v1.0.md)
- **已拍板口径（2026-12-21 最终确认）**：
  1. **多级兜底顺序**：**第一兜底用 `sp`，第二兜底用 `api-sports`（`af`）**。
     - 杯赛普通完场（`FT`）：`sp` 命中直接采纳结算，**0 消耗 `af` 额度**；
     - 杯赛加时/点球（`AET`/`PENS`）：近 3 天内由 `sp` 顺延交给 `af` 拿真实 90 分钟常规比分；超 3 天或 `af` 主动试 2 次仍未拿到时，采纳 `sp` 的全场比分 + 点球 + 胜方补录结算。
  2. **重试次数与停止门槛**：
     - 完场核对（`post_finish_verify`）主源 `INVALID_FINAL_SCORE` 连续失败上限：**`2` 次**（由 3 次改为 2 次）。
     - 滞留兜底（`stale_recovery`）单场连续失败上限：**`2` 次**。
     - `af` 对 `sp` 的主动兜底节奏：**每 30 分钟 1 次，60 分钟内最多 2 次后停止主动触发**。
  3. **3 天内“搭便车”顺路全扫**：给进入 `af` 兜底的比赛打上 `af_fallback_watch` 标签（有效期 3 天）；每次有任意比赛主动触发 `af` 时，顺路把 **3 天内所有其他还未出结果的比赛** 一起扫一遍（按日 10 分钟缓存去重，同日 0 额外请求，跨日最多补 1~2 次请求）。
  4. **12-19 滞留的 10 场杯赛**：用 **SP 补录并自动结算**（已超 `af` 3 天窗口，发版后由 SP 兜底链路自动补齐）。
  5. **杯赛覆盖范围**：全部 6 大杯赛，本次一并补齐 `efl_cup` 与 `dfb_pokal` 的 SP 编号。
  6. **网络访问路径**：`v3.football.api-sports.io` **走 B 端极简代理**（新增 `/af/*` 固定白名单路由）。
- **安全红线**：`FOOTBALL_PROVIDER_KEY_AF` 与 `FOOTBALL_PROVIDER_KEY_SP` 仅配置在服务器 `/etc/football/football.env`，严禁写入代码或 Git 仓库；Caddy 日志与服务日志必须脱敏 `x-apisports-key`。

---

## 1. 总体架构与多级兜底优先级（单一口径）

### 1.1 各联赛赛果兜底顺序

| 联赛分组 | 主源 | 一级备源/兜底 | 二级兜底 | 最终兜底 |
|---|---|---|---|---|
| **五大联赛**（英超/西甲/意甲/德甲/法甲） | `5d` | `bsd` (`secondary`) | — | `af` (`fallback`，近 3 天窗口) |
| **中超**（`chinese_super_league`） | `bsd` | `5d` (`secondary`) | `sp` (`fallback`) | `af` (`fallback`，近 3 天窗口) |
| **6 大杯赛**（英足总杯/英联杯/国王杯/意大利杯/德国杯/法国杯） | `bsd` | **`sp`** (`fallback`，普通 `FT` 直接结算；`AET`/`PEN` 且在 3 天内顺延交 `af`) | **`af`** (`fallback`，近 3 天拿真实 90 分钟分；每 30 分钟 1 次、最多 2 次) | 若 `af` 超窗或 2 次未命中，回落采纳 **`sp`** 补录 |
| **欧冠**（`champions_league`） | `bsd` | `af` (`fallback`，近 3 天窗口) | — | — |

### 1.2 兜底触发条件（统一扩展）
当上级源出现以下**任意一种**情况时，自动流转到下一级兜底源（不得早退）：
1. 传输/配额/熔断错误（超时、连接失败、HTTP 429/5xx、`PROXY_ALL_DOWN`、`PROVIDER_SHORT_CIRCUIT_OPEN`、`PROVIDER_BUDGET_DENIED`）。
2. HTTP 200 但业务解析失败：`INVALID_FINAL_SCORE`（无合法整数比分）。
3. HTTP 200 但结果未采纳：`PROVIDER_RESULT_PENDING`、`missing_score`、`unknown_status`、未匹配到对应 fixture。

---

## 2. 模块 1：B 端代理与 A 端 `ProxyRouter` 扩展 `/af/*`

### 2.1 修改 `ops/proxy/Caddyfile`
1. **日志脱敏新增 `X-Apisports-Key`**（`ops/proxy/Caddyfile:17-22`）：
   ```caddyfile
   request>headers>X-Api-Key delete
   request>headers>X-Apisports-Key delete
   ```
2. **新增第 9 条固定白名单路由**（插在 `# 未列出的路径一律返回 404` 之前）：
   ```caddyfile
   # 9. API-Football (/af/* -> https://v3.football.api-sports.io/*)
   handle_path /af/* {
       reverse_proxy https://v3.football.api-sports.io {
           header_up -X-Football-Proxy-Token
           header_up Host {upstream_hostport}
           transport http {
               dial_timeout 5s
               response_header_timeout 15s
           }
       }
   }
   ```
3. **同步更新文档**：`ops/proxy/README.md` 路由表补充 `/af/* -> https://v3.football.api-sports.io/*`。

### 2.2 修改 `src/provider/proxy-router.ts`
1. `ProxyTarget`（第 4 行）新增 `"af"`：
   ```ts
   export type ProxyTarget = "fd" | "bsd" | "5d" | "of" | "sp" | "af" | "wikidata" | "tg";
   ```
2. `DIRECT_PROVIDER_BASE_URLS`（第 25-33 行）新增：
   ```ts
   af: "https://v3.football.api-sports.io",
   ```
3. 密钥脱敏收集函数 `collectProxySecrets`（查找 `FOOTBALL_PROVIDER_KEY_SP` 所在位置）：补充收集 `env.FOOTBALL_PROVIDER_KEY_AF`，确保任何代理报错日志都不泄露 API-Football Key。

### 2.3 核查 `src/infrastructure/logger.ts`
- 在敏感 Header / 字段脱敏白名单/正则中补充 `x-apisports-key` 与 `FOOTBALL_PROVIDER_KEY_AF`。

---

## 3. 模块 2：联赛配置与多源注册

### 3.1 修改 `src/domain/config.ts`
1. **补齐 6 大杯赛的 `api_football_league_id`**（当前全为占位 `"0"`）：
   - `fa_cup`: `"45"`
   - `efl_cup`: `"48"`
   - `copa_del_rey`: `"143"`
   - `coppa_italia`: `"137"`
   - `dfb_pokal`: `"81"`
   - `coupe_de_france`: `"66"`
2. **补齐 `provider_refs.af` 与 `provider_refs.sp`**：
   - `ProviderSourceRefs` 类型（`src/domain/config.ts`）新增 `af?: string | null`。
   - 全部 13 个联赛的 `provider_refs.af` 与各自 `api_football_league_id` 保持一致（五大联赛 `39/140/135/78/61`、中超 `169`、欧冠 `2`、六大杯赛 `45/48/143/137/81/66`）。
   - 6 大杯赛的 `provider_refs.sp`（**全部 6 项已实测确认**）：
     - `fa_cup: "58"`（英足总杯）、`efl_cup: "25"`（English League Cup）、`copa_del_rey: "32"`（国王杯）、`coppa_italia: "30"`（意大利杯）、`dfb_pokal: "31"`（German DFB Pokal）、`coupe_de_france: "28"`（法国杯），同时支持 `FOOTBALL_PROVIDER_LEAGUE_REF_SP` 热覆盖。

### 3.2 修改 `src/provider/sources.ts` 与 `src/provider/adapter.ts`
1. `ProviderSourceId`（`src/provider/sources.ts:5`）新增 `"af"`：
   ```ts
   export type ProviderSourceId = "fd" | "bsd" | "5d" | "of" | "sp" | "af";
   ```
2. `ProviderAdapterKind`（`src/provider/adapter.ts:31`）新增 `"api_football"`。
3. `DEFINITIONS.sp`（`src/provider/sources.ts:152-159`）：在 `default_leagues` 中补齐 6 大杯赛：
   ```ts
   default_leagues: [
     league("sp", "chinese_super_league", "disabled", "disabled", "fallback", "fallback", "reconcile"),
     league("sp", "fa_cup", "disabled", "disabled", "fallback", "fallback", "reconcile"),
     league("sp", "efl_cup", "disabled", "disabled", "fallback", "fallback", "reconcile"),
     league("sp", "copa_del_rey", "disabled", "disabled", "fallback", "fallback", "reconcile"),
     league("sp", "coppa_italia", "disabled", "disabled", "fallback", "fallback", "reconcile"),
     league("sp", "dfb_pokal", "disabled", "disabled", "fallback", "fallback", "reconcile"),
     league("sp", "coupe_de_france", "disabled", "disabled", "fallback", "fallback", "reconcile"),
   ],
   ```
4. 新增 `DEFINITIONS.af`：
   ```ts
   af: {
     source_id: "af",
     provider: Provider.ApiFootball,
     adapter: "api_football",
     base_url: "https://v3.football.api-sports.io",
     key_envs: ["FOOTBALL_PROVIDER_KEY_AF"],
     url_env: "FOOTBALL_PROVIDER_URL_AF",
     auth: { header: "x-apisports-key", scheme: "raw" },
     per_minute: 10,
     daily_test: 40,
     daily_prod: 90, // 免费套餐 100 次/天，留 10% 安全余量
     day_boundary: "utc",
     // 仅作为全联赛赛果最终兜底，严禁参与 schedule / kickoff / live / reconcile 常规轮询
     default_leagues: ALL_SUPPORTED_LEAGUE_IDS.map((id) =>
       league("af", id, "disabled", "disabled", "disabled", "fallback", "disabled"),
     ),
   },
   ```
5. `loadProviderSources`（`src/provider/sources.ts:238-241`）：
   - 增加环境变量覆盖支持：`sp` 读 `FOOTBALL_PROVIDER_LEAGUE_REF_SP`，`af` 读 `FOOTBALL_PROVIDER_LEAGUE_REF_AF`。
   - 过滤掉 `source_league_ref.trim() === ""` 的条目，防止某个杯赛暂未配置 SP ID 时阻断 `buildProviderLeagueRefs`。

---

## 4. 模块 3：新增 `ApiFootballFallbackAdapter`（核心防坑实现）

### 4.1 新建 `src/provider/api-football-adapter.ts`
严格按照 2026-12-21 实测的 Free 套餐行为实现，**严禁传 `league` 和 `season` 参数**：

1. **滚动 3 天窗口门控**：
   ```ts
   export function isWithinApiFootballFreeWindow(dateStr: string, serverNow: Date): boolean {
     const targetMs = Date.parse(`${dateStr}T00:00:00.000Z`);
     if (!Number.isFinite(targetMs)) return false;
     const todayUtcStart = Date.UTC(
       serverNow.getUTCFullYear(),
       serverNow.getUTCMonth(),
       serverNow.getUTCDate(),
     );
     const diffDays = Math.round((targetMs - todayUtcStart) / 86_400_000);
     return diffDays >= -1 && diffDays <= 1; // 仅允许 [昨天, 今天, 明天]
   }
   ```
   - 不在窗口内的日期**直接跳过，不调用 `beforeRequest`，不发 HTTP 请求，不消耗 100 次/天配额**。

2. **按日全量查询 + 内存 TTL 缓存（10 分钟）**：
   - 缓存结构：`Map<string, { fetchedAtMs: number; rows: readonly ApiFootballFixture[] }>`，默认 TTL `10 * 60_000` ms（可注入配置便于测试）。
   - 请求路径与参数：`getProviderResponse(this.http, "fixtures", { date })`（**禁止传 `league` 和 `season`**）。
   - 命中缓存且未过期（`serverNow.getTime() - cached.fetchedAtMs < cacheTtlMs`）时，**直接从缓存过滤返回，不发 HTTP 请求**。
   - 本地按联赛过滤：`String(row.league.id) === league.source_league_ref`。

3. **Free 套餐错误信封处理**：
   - API-Football v3 的业务报错写在 HTTP 200 响应体的 `errors` 字段（对象或非空数组）。
   - 若 `errors` 中存在 `requests`（日额度耗尽）或 `rateLimit`：抛出 `ProviderQuotaExceededError(429, "api_football_daily_limit", nextUtcMidnight)`，触发 `ProviderBudget.pauseSource`。
   - 若 `errors` 中存在 `plan`（如日期/套餐受限）：记录一条 `level: "warn"` 诊断日志并返回 `[]`（不触发网络短熔断，不抛 500 阻断下一级 SP 兜底）。

4. **响应字段完整映射**：
   - 将 `response[]` 映射为 `ApiFootballFixture`（`provider: "api_football"`）：
     - `fixture.id`: `String(item.fixture.id)`
     - `fixture.date` / `fixture.timestamp` / `fixture.status.short`（原样透传 `FT` / `AET` / `PEN` / `NS` / `PST` / `CANC` / `ABD`）
     - `league.id`: `String(item.league.id)`, `league.season`: `String(item.league.season)`, `league.round`: `item.league.round ?? ""`
     - `teams.home` / `teams.away`: `id`、`name`、`winner`
     - `score.halftime`、`score.fulltime`（**真正的 90 分钟比分**）、`score.extratime`、`score.penalty` 原样透传。

5. **`fetchSeasonFixtures` 防误用保护**：
   - `af` 严禁拉取整季赛程；`fetchSeasonFixtures` 直接抛出 `ProviderDataError("api_football fallback does not support full-season fetch")`。

### 4.2 接入 `src/provider/registry.ts`
1. `adapterForSource` 新增分支：
   ```ts
   if (source.adapter === "api_football") return new ApiFootballFallbackAdapter(http);
   ```
2. `observeProviderResponse`（`src/provider/registry.ts:1322-1340`）新增 `af` 响应头解析：
   - 读取 `x-ratelimit-requests-remaining`（整数），计算次日 UTC 0 点作为 `resetAt`，调用 `this.budget?.observeRemoteQuota("af", remaining, nextUtcMidnight, now, keyId)`。
3. **`Provider.ApiFootball` 权威性注意**：
   - `src/application/provider-fixture-sync.ts:52` 中 `SCHEDULE_AUTHORITY_PROVIDERS` 保持不动（`af` 仅作赛果兜底、不跑赛程任务）。

---

## 5. 模块 4：升级 `SportApiAdapter`（保留点球与胜方）

### 5.1 修改 `src/provider/types.ts`（如缺失字段）
确认 `ApiFootballFixture` 的 `teams.home` / `teams.away` 允许可选 `winner?: boolean | null`，`score` 允许可选 `extratime?: { home: number | null; away: number | null }`、`penalty?: { home: number | null; away: number | null }`。

### 5.2 修改 `src/provider/sportapi-adapter.ts`
1. 在 `mapFixture`（`src/provider/sportapi-adapter.ts:28-60`）中补齐：
   - **点球比分解析**（兼容 SP 扁平字段与嵌套字段）：
     - 依次尝试 `(row.home_penalty_score, row.away_penalty_score)` → `(row.penalty_home, row.penalty_away)` → `(row.penalties_home, row.penalties_away)` → `(row.home_penalties, row.away_penalties)` → `(row.score?.penalty?.home, row.score?.penalty?.away)` → 解析字符串 `row.penalty_score`（如 `"4-5"`）。
     - 若主客均为有限整数，写入 `score.penalty = { home, away }`。
   - **胜方解析**：
     - 读取 `row.winner`（`"home"` / `"away"` / `"draw"`）：`"home"` 时 `teams.home.winner = true, teams.away.winner = false`；`"away"` 时 `teams.home.winner = false, teams.away.winner = true`；否则省略。
   - **轮次解析**：
     - `league.round = asText(row.round) ?? asText(row.round_name) ?? asText(row.stage) ?? ""`。
2. 保留原有 `fixtures/date/${date}` + ETag 304 缓存与 `BROWSER_USER_AGENT`。

---

## 6. 模块 5：打通多级兜底链、精确重试门控与“3 天搭便车”机制（修复 5 处断链）

### 6.1 精确重试次数与冷却常量（统一收口，禁止散落硬编码）
1. **完场核对主源失败上限（`src/application/provider-fixture-sync.ts:58`）**：
   - `export const INVALID_FINAL_SCORE_AUTO_RETRY_LIMIT = 2;`（从 `3` 改为 `2`）。
   - 主源连续 2 次 `INVALID_FINAL_SCORE` 后暂停主源自动重试（`auto_retry_paused: true`），**不阻断 `sp`/`af` 兜底**。
2. **滞留兜底单场连续失败上限（`src/application/provider-stale-recovery.ts`）**：
   - `export const STALE_RECOVERY_MAX_ATTEMPTS = 2;`
   - 在滞留比赛的 open anomaly `details`（若无 open anomaly 则写非阻塞 `ProviderResultPending`）记录 `stale_recovery_attempts`；单场连续 2 轮 `stale_recovery` 仍未推进完场后标记 `stale_recovery_paused: true`，不再每小时重复刷主源（若人工重置或通过 `af` 搭便车补齐则自动关闭）。
3. **`af` 对 `sp` 的主动兜底节奏与搭便车标签数据结构**：
   - 新增常量：
     - `export const AF_ACTIVE_RETRY_INTERVAL_MS = 30 * 60_000;`（每 30 分钟 1 次）
     - `export const AF_ACTIVE_MAX_ATTEMPTS = 2;`（60 分钟内最多主动触发 2 次即停止）
     - `export const AF_PIGGYBACK_WINDOW_DAYS = 3;`（3 天滚动窗口：`diffDays ∈ [-1, +1]`）
   - **标签持久化方案（零 DB 迁移，复用 `anomalies` 表）**：
     - 统一挂在对应比赛的 `ProviderResultPending` 非阻塞 anomaly（key = `${match_id}:PROVIDER_RESULT_PENDING`）的 `details.af_fallback` 字段下（避免改动 `matches` 表 schema）：
       ```ts
       export interface AfFallbackWatchState {
         /** 是否具备 3 天内搭便车资格；首次进入 af 兜底置 true，结算或超 3 天窗口置 false */
         eligible: boolean;
         /** 本场主动触发 af 的次数（0..2），>=2 时停止主动触发但保留搭便车资格 */
         active_attempts: number;
         /** 最近一次主动触发 af 的 UTC ISO 时间，用于 30 分钟冷却门控 */
         last_active_attempt_at: string | null;
         /** 主动触发已停止（active_attempts >= 2） */
         active_stopped: boolean;
         /** 是否存在 SP 已查到的 AET/PEN 待命结果（若 af 2 次未命中或超窗，立刻放行采纳 SP） */
         sp_aet_pen_pending: boolean;
         /** 首次打标时间 */
         tagged_at: string;
       }
       ```
   - **主动触发门控函数 `canActivelyTriggerAf(match, watch, serverNow)`**（全部满足返回 `true`）：
     1. 比赛未人工接管（`!isManualControlActive(match)`）、`match.result_source !== "admin"`、状态非 `cancelled/postponed/abandoned/finished(settled)`；
     2. `isWithinApiFootballFreeWindow(kickoffUtcDate, serverNow) === true`；
     3. `watch.active_stopped !== true && watch.active_attempts < AF_ACTIVE_MAX_ATTEMPTS`；
     4. `watch.last_active_attempt_at === null || (serverNow.getTime() - Date.parse(watch.last_active_attempt_at)) >= AF_ACTIVE_RETRY_INTERVAL_MS`。

### 6.2 “3 天内搭便车顺路全扫”（Piggyback Sweep）精确实现
新建辅助模块 `src/application/af-piggyback-sweep.ts`，供 `post_finish_verify` / `due_match_poll` / `stale_recovery` 统一调用：
1. **触发条件**：仅当本轮至少有 **1 场比赛** 满足 `canActivelyTriggerAf === true` 且决定调用 `af` 时，进入 `runAfPiggybackSweep(...)`。
2. **收集顺路扫描集合**：
   - 查询数据库满足以下条件的所有未结比赛（单次查询，排除 `manual_control_active`、`result_source === "admin"`、`cancelled/postponed/abandoned`）：
     - 条件 A：已打 `af_fallback.eligible === true` 标签且仍在近 3 天窗口内的比赛（**即使该场 `active_stopped === true` 也包含在内，白嫖搭便车**）；
     - 条件 B：开球时间已过 `>= 2 小时`、尚未产出合法终场比分（`result_version === 0` 或 `match_status !== "finished"`）、且开球日期在近 3 天窗口 `[today-1d, today+1d]` 内的其他所有受支持联赛比赛。
3. **按日去重拉取（极省配额）**：
   - 提取上述集合中去重后的 UTC 日期数组 `datesToFetch`（最多 3 个日期：`昨天 / 今天 / 明天`）。
   - 对每个日期调用 `af` 适配器 `fetchByDate(date)`：若命中 10 分钟内存缓存则 **0 额外 HTTP 请求**；未命中则发 1 次 `GET /fixtures?date=${date}`（1 次请求拿全天 600+ 场）。
4. **一次性匹配、写库与状态更新**：
   - 遍历集合中每场比赛，在对应日期的 `af` 全量结果中按 `api_football_league_id` + 球队/时间匹配（复用 `findFixtureForMatch`）：
     - **若命中合法终场比分**：通过 `applyAdoptableResult` 写入真实 90 分钟比分 + 加时 + 点球，自动关闭 `INVALID_FINAL_SCORE` / `PROVIDER_RESULT_PENDING` / `FINISHED_NO_SCORE` / `LIVE_TOO_LONG`，并将 `af_fallback.eligible` 置为 `false`。
     - **若未命中**：
       - 仅对**本轮主动触发 `af` 的比赛**：`active_attempts += 1`、`last_active_attempt_at = serverNow.toISOString()`；若 `active_attempts >= 2`，置 `active_stopped = true`（停止主动触发，但保持 `eligible: true` 继续等 3 天内其他比赛搭便车）。
       - **搭便车的其他比赛**：**不增加 `active_attempts`**，保持原状态不变。
5. **超窗清理**：
   - 每次检查 `af_fallback.eligible === true` 时，若 `!isWithinApiFootballFreeWindow(kickoffUtcDate, serverNow)`，自动将 `eligible` 置为 `false`、`active_stopped = true` 摘除标签。

### 6.3 断链 1：`src/application/due-match-observer.ts`
1. **调整 `selectFallbackSources`（`src/application/due-match-observer.ts:315-338`）**：
   - **统一顺序改为 `sp` 在前、`af` 在后**：
     - 杯赛（`is_cup === true`）：`["sp", "af"]`。
     - 非杯赛：`secondary`（`5d` / `bsd`）→ `sp` → `af`。
2. **修复 `observeFallbackMatch` 早退与 `sp → af` 顺延（`src/application/due-match-observer.ts:355-410`）**：
   - 循环遍历 `fallbackSources` 时，以下情况均不早退，**`continue` 尝试下一级兜底源**：
     - 当前源请求抛错（网络/超时/配额/熔断）；
     - `findFixtureForMatch` 未匹配到比赛；
     - `normalizeFixture` 返回 `entityFailed`（如 `INVALID_FINAL_SCORE`）；
     - **杯赛 `sp` 命中 `AET`/`PEN` 且本场满足 `canActivelyTriggerAf`**：标记 `sp_aet_pen_pending = true`，继续尝试下一级 `af` 拿真实 90 分钟比分（若 `af` 查不到或未命中，再回落返回 `sp` 的观测结果）。

### 6.4 断链 2：`src/application/provider-window-loader.ts`
1. **解除 `isInvalidFinalScoreAutoRetryPaused` 对备源的一刀切封杀**：
   - `loadActiveWindowFixtures`（`139-145`）：**保持**过滤主源 `isInvalidFinalScoreAutoRetryPaused`（现在连错 2 次即停主源）。
   - `loadPostFinishBatches`（`249-256`）：**移除**对备源/兜底源（`sp` / `af`）的 `isInvalidFinalScoreAutoRetryPaused` 过滤，确保 12-19 这 10 场已暂停主源的杯赛能直接进入 `sp` 兜底批次。
2. **解除 `secondarySucceeded` 阻断（`236-284`）**：
   - 删除 `secondarySucceeded` 早退逻辑，改为按 `match_id` 追踪 `resolvedMatchIds = new Set<string>()`。
   - 源遍历顺序：`secondary` → `sp` → `af`。
   - 若某场被 `sp` 命中普通 `FT` 合法终场比分 → 加入 `resolvedMatchIds`，**不进入 `af`**（0 耗 `af` 额度）。
   - 若某场被 `sp` 命中杯赛 `AET`/`PEN` 且在 `af` 近 3 天窗口内、且 `canActivelyTriggerAf === true` → 暂不加入 `resolvedMatchIds`，记 `sp_aet_pen_pending = true`，交由 `af` 批次（通过 `runAfPiggybackSweep`）尝试拿真实 90 分钟比分；若 `af` 超窗或 `active_stopped === true` 或 `af` 未命中 → 直接采纳 `sp` 结果入库。

### 6.5 断链 3：`src/application/provider-stale-recovery.ts`
- 补齐 `STALE_RECOVERY_MAX_ATTEMPTS = 2` 单场上限。
- 当主源与 `of` 均无法推进完场时，按 `sp → af` 顺序尝试兜底源：
  - 超 3 天窗口的滞留杯赛（如 12-19 的 10 场）：`sp` 命中后直接放行采纳并关闭阻塞异常；
  - 近 3 天窗口内的滞留场次：`sp` 未命中或 `AET`/`PEN` 时，若满足 `canActivelyTriggerAf` 则触发 `runAfPiggybackSweep` 顺路全扫 3 天内所有未结场次。

### 6.6 断链 4：采纳规则与解除 `sp` `AET`/`PEN` 硬拦截
1. **修改 `src/application/provider-result-adoption.ts:46-59`**：
   - 主源未给出合法终场比分时，若存在 `Provider.ApiFootball` (`af`) 合法终场比分且无冲突 → 采纳 `af`；
   - 若主源与 `af` 均未给出合法终场比分，且存在 `Provider.SportApi` (`sp`) 合法终场比分且无冲突 → 采纳 `sp`。
2. **修改 `src/application/provider-fixture-sync.ts:1049-1085`**：
   - 对 `provider === Provider.SportApi && (rawStatus === "AET" || rawStatus === "PEN")`：
     - **放行采纳条件（满足任一即可放行）**：
       1. 比赛开球日期已超出 `af` 近 3 天窗口（如 12-19 的 10 场杯赛）；
       2. `af` 未启用或当日配额已耗尽；
       3. 本场 `af_fallback.active_stopped === true`（`af` 已在 60 分钟内主动尝试 2 次仍未拿到结果）。
     - 放行时写入 `sp` 全场比分 + 点球 + 胜方，留痕 `adoption_note: "sp_aet_pen_fallback_adopted"`，自动关闭 `INVALID_FINAL_SCORE` / `PROVIDER_RESULT_PENDING` / `FINISHED_NO_SCORE` / `LIVE_TOO_LONG`，推进 `settlement_status = waiting`（10 分钟冷静期后自动结算）。
     - 不满足放行条件（即近 3 天内且 `af` 还没试完 2 次）：写 `PROVIDER_RESULT_PENDING` 并打上 `af_fallback: { eligible: true, sp_aet_pen_pending: true, ... }`，交由 `af` 主动尝试（30 分钟 1 次，最多 2 次）拿真正 90 分钟比分。
3. **修改 `src/application/due-match-poll-run.ts:453-482`**：
   - `guardExtraTimeObservation` 同步对齐上述放行条件：允许放行时保留 `sp` 的 `regular_home_score` / `regular_away_score` 供冻结与结算；需等 `af` 时返回 `missing_score` 触发下一级 `af` 兜底。

---

## 7. 运维配置、10 场杯赛补录与验证清单

### 7.1 B 端代理上线步骤
1. 更新 B 端 `Caddyfile`（新增 `/af/*` 路由 + `X-Apisports-Key` 日志脱敏）并执行 `caddy validate && systemctl reload caddy`。
2. 验收探针（从 A 端经 B 端代理调用，不耗日配额）：
   ```bash
   curl -sS -H "X-Football-Proxy-Token: $FOOTBALL_PROVIDER_PROXY_TOKEN" \
     -H "x-apisports-key: $FOOTBALL_PROVIDER_KEY_AF" \
     "$FOOTBALL_PROXY_B1_URL/af/status"
   ```
   预期返回 HTTP 200 且 `"limit_day": 100`。

### 7.2 A 端 `/etc/football/football.env` 配置变更
- `FOOTBALL_PROVIDER_SOURCES`：追加 `sp,af`（例如 `5d,bsd,of,sp,af`）。
- `FOOTBALL_PROVIDER_KEY_SP`：确认已配置有效的 SportAPI Key。
- `FOOTBALL_PROVIDER_KEY_AF`：填入 API-Football Key（仅写进 `/etc/football/football.env`，权限 `600`）。
- 可选：`FOOTBALL_PROVIDER_LEAGUE_REF_SP`（如临时覆盖 `efl_cup`/`dfb_pokal` ID）。

### 7.3 12-19 滞留的 10 场杯赛自动补录验收
1. 发版并重启 `football-worker.service` 与 `football-periodic.timer`（或手动触发一次 `football-periodic.service`）。
2. 预期行为：
   - 12-19 超出 `af` 3 天窗口 → `af` 本地跳过（0 配额消耗）。
   - `post_finish_verify` / `stale_recovery` 自动调用 `sp` → 命中全部 10 场（`fa_cup=58`、`coppa_italia=30`、`copa_del_rey=32`、`coupe_de_france=28`）。
   - `applyFinishedFixture` 写入比分、点球与胜方，自动关闭 `INVALID_FINAL_SCORE` / `FINISHED_NO_SCORE` 阻塞异常，推进 `settlement_status = waiting`。
   - 满足 10 分钟冷静期后，10 场全部自动完成结算（`settlement_status = settled`）。

---

## 8. 建议提交拆分与单测清单

1. **提交 1：B 端代理 + 源配置 + 适配器**
   - 文件：`ops/proxy/Caddyfile`、`ops/proxy/README.md`、`src/provider/proxy-router.ts`、`src/infrastructure/logger.ts`、`src/domain/config.ts`、`src/provider/sources.ts`、`src/provider/adapter.ts`、`src/provider/types.ts`、`src/provider/api-football-adapter.ts`、`src/provider/sportapi-adapter.ts`、`src/provider/registry.ts`。
   - 必补单测：
     - `api-football-adapter.test.ts`：3 天窗口门控（超窗 0 请求）、按日全量查询不传 `league/season`、10 分钟内存缓存复用（同日多联赛只发 1 次 HTTP）、`errors.requests` 触发 429 冷却、`errors.plan` 静默返回 `[]`、`fulltime/extratime/penalty` 完整透传。
     - `extended-adapters.test.ts`：`SportApiAdapter` 映射 `PENS` 点球比分（`4-5`）、`winner: "away"`、`round` 轮次。
     - `proxy-router.test.ts`：`resolveBaseUrl("af")` 走代理 `/af` 且 `FOOTBALL_PROVIDER_KEY_AF` 脱敏。
2. **提交 2：多级兜底断链修复 + 重试上限 + `af` 3 天搭便车机制**
   - 文件：`src/application/af-piggyback-sweep.ts`（新增）、`src/application/due-match-observer.ts`、`src/application/provider-window-loader.ts`、`src/application/provider-stale-recovery.ts`、`src/application/provider-result-adoption.ts`、`src/application/provider-fixture-sync.ts`、`src/application/due-match-poll-run.ts`。
   - 必补单测：
     - 主源 `post_finish_verify` 连续 2 次 `INVALID_FINAL_SCORE` 即暂停主源；`stale_recovery` 连续 2 次失败即暂停。
     - 杯赛普通 `FT`：`bsd` 失败 → `sp` 命中直接结算，验证 **`af` 调用次数 = 0**。
     - 杯赛近 3 天内 `AET`/`PEN`：`bsd` 失败 → `sp` 返回 `AET`/`PEN` → 顺延触发 `af` 拿到真实 90 分钟 `fulltime` 采纳结算。
     - `af` 30 分钟冷却与 2 次上限：第 1 次失败后 29 分钟内不重试；30 分钟后第 2 次失败 → `active_stopped = true` 停止主动触发，且回落采纳 `sp` 的 `AET`/`PEN` 补录结算。
     - **3 天搭便车单测**：比赛 A 已 `active_stopped = true`（保留 `eligible: true`）；同在 3 天内的比赛 B 触发 `af` → 验证顺路把比赛 A 一起补齐结算，且同日只发 1 次 HTTP，比赛 A 的 `active_attempts` 不增加；超 3 天后自动摘除标签。
     - 杯赛超 3 天窗口（如 12-19）：`af` 0 请求跳过 → 自动切 `sp` → 即使主源已 `auto_retry_paused: true` 仍由 `sp` 补录 `AET`/`PENS` 并关闭阻塞异常、推进结算。
     - 五大联赛 `5d` + `bsd` 均失败 → 近 3 天内由 `af` 兜底采纳；`secondarySucceeded` 不再阻断未命中场次流转到 `fallback`。


---

## 9. Code Review 发现与修复方案（2026-12-21）

> 复核范围：worktree `/home/football/.worktrees/cup-sp-af-fallback`（分支 `feat/cup-sp-af-fallback`）提交 1 + 提交 2。整体实现完整，发现 **2 处 P1 级问题**（7 处 TS 编译错误 + 运行时未接线 `afFallbackPolicy`），需修复后再跑全量验证。

### CR-A [P1] TypeScript 严格模式 7 处编译错误（4 个文件）
- `src/application/af-piggyback-sweep.ts:456`、`src/application/provider-window-loader.ts:376, 414`：`AppRepository.matchProviderMappings` 为可选属性，传入 `findFixtureForMatch` 前需先判断 `repo.matchProviderMappings !== undefined` 并构造符合 `MatchFixtureObserverRepo` 的对象。
- `src/application/cup-sp-af-fallback.test.ts:81`：`exactOptionalPropertyTypes: true` 下不得显式给 `provider` 赋 `undefined`，改为条件展开 `...(overrides.provider !== undefined ? { provider: overrides.provider } : {})`。
- `src/provider/strategy-key-pool.test.ts:24, 25, 37`：测试构造器中 `provider` / `adapter` / `base_url` 字典补齐 `af` 条目。

### CR-B [P1] 生产运行时未接线 `afFallbackPolicy` 与 `afFallback`
- **问题位置**：`src/runtime/application-runtime.ts`、`src/runtime/scheduled-jobs.ts`、`src/provider/registry.ts`、`src/provider/budget.ts`
- **根因**：`ProviderFixtureSyncService` 与 `pollDueMatches` 虽然预留了 `afFallbackPolicy` / `afFallback`，但 `application-runtime.ts` 构造 `ProviderPostFinishVerifyService`、`ProviderStaleRecoveryService` 及 `scheduled-jobs.ts` 调用 `pollDueMatches` 时未实际传入。线上若未启用 `af` 或 `af` 日额度已耗尽，近 3 天内的杯赛 `sp` `AET`/`PEN` 将无法感知 `af` 状态而卡在 `PROVIDER_RESULT_PENDING`。
- **修复方案**：
  1. 在 `ProviderBudget`（`src/provider/budget.ts`）暴露只读方法 `isSourceBlocked(sourceId: ProviderSourceId, now: Date): boolean`（检查 `blockedUntil` 未过期或 `observedRemaining <= 0` 且未过期）。
  2. 在 `ProviderRegistry`（`src/provider/registry.ts`）暴露 `isSourceEnabled(sourceId: ProviderSourceId): boolean` 与 `isSourceQuotaBlocked(sourceId: ProviderSourceId, now: Date): boolean`。
  3. 在 `src/runtime/application-runtime.ts` 构造统一的 `afFallbackPolicy = { enabled: providerRegistry.isSourceEnabled("af"), isQuotaExhausted: (now) => providerRegistry.isSourceQuotaBlocked("af", now) }`，透传给 `ProviderPostFinishVerifyService`、`ProviderStaleRecoveryService`，并挂载在 `ApplicationRuntime`（或 `scheduled-jobs.ts` 直接通过 `runtime.providerRegistry` 读取）传给 `pollDueMatches` 的 `afFallback`。
