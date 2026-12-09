# 国内杯赛球队级别过滤开发方案（v1.0）

- **文档版本**：v1.2
- **创建日期**：2026-12-06
- **适用范围**：后端同步引擎、定时轮询、比赛查询 API、Web 运维管理台（只读状态展示）、运维脚本（小程序前端零改动）
- **核心原则**：**代码全保留、配置开关可控、管理台只读可见防误操作、源头拦截不占后端资源、不影响历史已预测数据**

---

## 1. 背景与业务目标

### 1.1 现状问题
当前系统在 [src/domain/config.ts](file:///home/football/src/domain/config.ts#L289-L457) 中接入了 6 项欧洲国内杯赛（`fa_cup`、`efl_cup`、`copa_del_rey`、`coppa_italia`、`dfb_pokal`、`coupe_de_france`），全部由上游 `bsd` 提供全量赛程。

这导致以下问题：
1. **后端资源浪费**：杯赛早期包含大量第 3～8 级别（甚至业余/地区联赛）球队之间的比赛，当前全部入库生成 `matches` 记录，并进入 `next_poll_at` 到期轮询（[src/application/due-match-poll-run.ts](file:///home/football/src/application/due-match-poll-run.ts)）、活跃窗口扫描（[src/application/provider-active-window.ts](file:///home/football/src/application/provider-active-window.ts)）、实时比分更新、赛后复核、结算与人群统计链路。
2. **前端噪音大**：小程序赛程列表直接展示后端返回的全部杯赛比赛，大量低级别球队内战没有关注度，且缺少中文名和队徽。
3. **现有数据模型缺少级别区分**：
   - 上游 `bsd` 接口（[src/provider/bsd-adapter.ts](file:///home/football/src/provider/bsd-adapter.ts#L94-L184)）不返回球队所属联赛级别。
   - [src/application/provider-team-sync.ts](file:///home/football/src/application/provider-team-sync.ts#L576-L618) 同步杯赛球队时，顶级联赛球队会复用母联赛记录（如 `team.league_id === "premier_league"`），而**二级联赛（英冠/西乙/意乙/德乙/法乙）与第 3～8 级别球队全部建档在杯赛名下**（如 `team.league_id === "fa_cup"`），目前无法从数据库直接区分“第 2 级别”与“第 3 级别及以下”。

### 1.2 已确认的业务口径
| 项目 | 确认口径 |
|---|---|
| **保留级别上限** | 第 2 级别及以上（即 `tier <= 2`：五大联赛 + 英冠/西乙/意乙/德乙/法乙） |
| **过滤判定模式（B）** | **至少一方 ≥ 第 2 级别即保留**（`either` 模式）。纯第 3 级别及以下内战（`tier >= 3` vs `tier >= 3`）不入库、不轮询、不结算、前端不显示；强队/二级队打低级别队（如拜仁 vs 地区联赛、英冠 vs 英甲）予以保留 |
| **二级联赛球队识别方式** | 基于现有数据库球队名单 + **当季五国二级联赛静态白名单**，给 `Team` 写入可选字段 `competition_tier` |
| **代码保留策略** | 不删除任何杯赛配置、logo 资源、队名映射、混排逻辑；通过配置开关控制，随时可恢复全级别 |
| **管理台开关展示** | **仅只读展示**（方式 2）：在 Web 运维管理台展示当前生效的过滤开关状态、级别上限、口径与配置来源，不提供页面修改入口，防止误操作；调整仍通过环境变量 + 重启生效 |
| **前端改动范围** | **小程序零改动**，由后端查询接口兜底过滤，小程序自动不显示 |
| **历史数据保护** | 用户在“我的预测”中已预测过的历史比赛不受影响，正常保留与结算 |

---

## 2. 核心规则与配置设计

### 2.1 球队级别定义（`competition_tier`）
为 `Team` 引入可选整型字段 `competition_tier?: number | null`：
- `1`：顶级联赛球队（英超、西甲、意甲、德甲、法甲、中超、欧冠直属队）
- `2`：二级联赛球队（英冠 Championship、西乙 Segunda División、意乙 Serie B、德乙 2. Bundesliga、法乙 Ligue 2）
- `3`：第 3 级别及以下球队（英甲/英乙/地区联赛/业余队等）

### 2.2 球队有效级别推导规则
新增纯函数 `resolveTeamCompetitionTier(team: Pick<Team, "league_id" | "name" | "name_zh" | "competition_tier"> | null, cupParentLeagueId: string | null): number`，推导优先级如下：

1. **顶级联赛归属优先（最高优先级）**：
   - 若 `team === null`：返回 `3`（fail-closed，防止空球队绕过过滤）。
   - 若 `findSupportedLeagueById(team.league_id)?.is_cup === false`（即球队本身属于五大联赛/中超/欧冠等非杯赛联赛）：直接返回 `1`。
2. **显式字段优先（支持人工覆盖与回填结果）**：
   - 若 `typeof team.competition_tier === "number" && Number.isInteger(team.competition_tier) && team.competition_tier >= 1`：直接返回 `team.competition_tier`。
3. **静态白名单兜底（兼容尚未回填的新老记录）**：
   - 将 `team.name` 经规范化函数清洗后，在 `cupParentLeagueId` 对应的当季二级联赛白名单中查找：
     - 命中 → 返回 `2`；
     - 未命中 → 返回 `3`。

> **设计要点**：即使某些存量球队还没来得及跑回填脚本，步骤 3 也能即时兜底生效；而一旦管理员在后台手动把某支球队的 `competition_tier` 改为 `2` 或 `3`，步骤 2 会优先生效，方便处理极少数上游队名拼写怪异的边缘情况。

### 2.3 杯赛比赛保留判定规则
新增纯函数：

```ts
export type CupTierFilterMode = "either" | "both";

export interface CupTierFilterConfig {
  /** 允许的最低级别上限（如 2 表示 1/2 级）；null 或 <= 0 表示关闭过滤（恢复全级别） */
  max_team_tier: number | null;
  /** "either"：至少一方 <= max_team_tier 即保留；"both"：双方均需 <= max_team_tier */
  mode: CupTierFilterMode;
}

export function isCupMatchEligibleByTier(
  leagueId: string,
  homeTeam: Pick<Team, "league_id" | "name" | "name_zh" | "competition_tier"> | null,
  awayTeam: Pick<Team, "league_id" | "name" | "name_zh" | "competition_tier"> | null,
  config: CupTierFilterConfig = getCupTierFilterConfig(),
): boolean
```

判定逻辑：
1. 若 `config.max_team_tier === null || config.max_team_tier <= 0` → 返回 `true`（开关关闭，全放行）。
2. 查找 `league = findSupportedLeagueById(leagueId)`；若 `!league || !league.is_cup` → 返回 `true`（非杯赛不受影响）。
3. 分别计算 `homeTier = resolveTeamCompetitionTier(homeTeam, league.parent_league_id)` 与 `awayTier = resolveTeamCompetitionTier(awayTeam, league.parent_league_id)`。
4. 判断：
   - 当 `config.mode === "either"`：`return homeTier <= config.max_team_tier || awayTier <= config.max_team_tier;`
   - 当 `config.mode === "both"`：`return homeTier <= config.max_team_tier && awayTier <= config.max_team_tier;`

### 2.4 开关配置与环境变量覆盖
1. 在 [src/domain/config.ts](file:///home/football/src/domain/config.ts) 的 `FIXED_CONFIG_V1` 中增加默认配置：
   ```ts
   CUP_MAX_TEAM_TIER: 2 as number | null,
   CUP_TIER_FILTER_MODE: "either" as "either" | "both",
   ```
2. 提供统一读取函数 `getCupTierFilterConfig(env = process.env): CupTierFilterConfig`：
   - 支持通过环境变量 `CUP_MAX_TEAM_TIER` 覆盖：
     - 未设置 / 空字符串 → 使用 `FIXED_CONFIG_V1.CUP_MAX_TEAM_TIER`（默认 `2`）
     - `"0"` / `"off"` / `"none"` / `"null"` → 视为 `null`（**关闭过滤，恢复全级别**）
     - 正整数字符串（如 `"1"`、`"2"`、`"3"`）→ 解析为对应数字
     - 非法值 → 打印 `console.warn` 并回退默认值，不阻塞启动
   - 支持通过环境变量 `CUP_TIER_FILTER_MODE` 覆盖：`"either"` | `"both"`，默认 `"either"`。

### 2.5 静态白名单设计（新建 `src/domain/cup-tier-policy.ts`）
按母联赛分组维护当季（`2026_2027`）五国二级联赛球队清单：
- `premier_league` → 英冠（EFL Championship，24 队）
- `la_liga` → 西乙（Segunda División，22 队）
- `serie_a` → 意乙（Serie B，20 队）
- `bundesliga` → 德乙（2. Bundesliga，18 队）
- `ligue_1` → 法乙（Ligue 2，18 队）

**队名匹配健壮性要求（关键）**：
- 上游 `bsd` 的队名常带前缀/后缀变体（例如 `1. FC Kaiserslautern` vs `Kaiserslautern`、`Coventry City FC` vs `Coventry City`、`SD Huesca` vs `Huesca`、`Stade Lavallois MFC` vs `Laval`、`FC Südtirol` vs `Südtirol`）。
- 建议从 [src/application/provider-team-sync.ts](file:///home/football/src/application/provider-team-sync.ts) 抽离（或复用）队名标准化逻辑（去重音/NFKD、小写、去常见俱乐部前后缀 `fc/cf/sc/sv/us/ss/ac/as/rc/sd/cd/ud/real/stade/olympique` 等），对白名单和待查队名做同样的标准化后再比对。
- 同时支持在白名单中为有特殊简称的球队列多个别名（如 `["Queens Park Rangers", "QPR"]`、`["West Bromwich Albion", "West Brom"]`、`["Sheffield United", "Sheffield Utd"]`、`["SC Preußen Münster", "Preussen Munster"]`、`["1. FC Nürnberg", "Nurnberg"]`、`["SpVgg Greuther Fürth", "Greuther Furth"]`）。
- **上线前必做核对**：用第 4.6 节的 `--dry-run` 脚本对着生产库现有 `teams` 表跑一遍，检查每个国家命中的二级联赛队数量，确认无漏网之鱼（尤其是刚升降级的球队与特殊缩写队名）。

---

## 3. 数据模型与存储兼容性

### 3.1 `Team` 实体变更
修改 [src/domain/types.ts](file:///home/football/src/domain/types.ts#L167-L179)：

```ts
export interface Team extends BaseDoc {
  team_id: string;
  league_id: LeagueId;
  name: string;
  name_zh?: string | null;
  logo_url?: string | null;
  short_name: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  /** 球队所属联赛级别：1=顶级，2=二级，3=三级及以下；未设置时按规则动态推导。 */
  competition_tier?: number | null;
  status: TeamStatus;
  created_at: Date;
  updated_at: Date;
}
```

### 3.2 Schema 定义变更
修改 [src/schema/collections.ts](file:///home/football/src/schema/collections.ts#L178-L210)，在 `teams.fields` 中增加：

```ts
competition_tier: { type: "int", required: false, nullable: true, min: 1 },
```

### 3.3 数据库迁移说明
- 根据 [src/infrastructure/postgres-schema.ts](file:///home/football/src/infrastructure/postgres-schema.ts#L95-L97)，所有集合均采用 `(_id text PRIMARY KEY, document jsonb NOT NULL)` 文档表存储。
- 新增可选字段 `competition_tier` **无需任何 SQL DDL 迁移**，老文档反序列化完全兼容，也不影响现有索引。

---

## 4. 逐文件开发改动清单

### 4.1 模块一：领域策略与配置（新建 + 修改）
| 文件 | 操作 | 改动说明 |
|---|---|---|
| `src/domain/cup-tier-policy.ts` | **新建** | 存放五国二级联赛静态白名单、队名标准化匹配、`resolveTeamCompetitionTier`、`isCupMatchEligibleByTier`、`getCupTierFilterConfig` |
| [src/domain/config.ts](file:///home/football/src/domain/config.ts) | 修改 | 在 `FIXED_CONFIG_V1` 中新增 `CUP_MAX_TEAM_TIER: 2` 与 `CUP_TIER_FILTER_MODE: "either"` |
| [src/domain/types.ts](file:///home/football/src/domain/types.ts#L167-L179) | 修改 | `Team` 增加 `competition_tier?: number | null` |
| [src/schema/collections.ts](file:///home/football/src/schema/collections.ts#L178-L210) | 修改 | `teams.fields` 增加 `competition_tier` |

### 4.2 模块二：球队同步自动打标
**文件**：[src/application/provider-team-sync.ts](file:///home/football/src/application/provider-team-sync.ts#L538-L625)

1. **新建球队时自动打标**（第 604–618 行）：
   - 当 `batch.league.is_cup === false` 时，新建的 `Team` 写入 `competition_tier: 1`。
   - 当 `batch.league.is_cup === true` 时，调用 `resolveTeamCompetitionTier({ league_id: batch.league.league_id, name: parsed.name, name_zh: parsed.name_zh, competition_tier: null }, batch.league.parent_league_id)`，将结果写入 `competition_tier`（命中白名单为 `2`，否则为 `3`）。
2. **已有映射球队补齐**（第 546–574 行）：
   - 当 `existingTeam.competition_tier == null` 时，可顺手计算一次并调用 `tx.teams.update` 回填，减少对人工脚本的依赖；若 `existingTeam.competition_tier` 已有值，**不要覆盖**（保留管理员手工修正值）。
3. **不改变现有建队/隔离区策略**：
   - 仍保留 `findTeamReuse` 逻辑，确保顶级联赛球队照常复用母联赛记录。
   - **可选优化（建议一并加上）**：当 `batch.league.is_cup === true` 且同步出的新队被判定为 `tier >= 3` 时，仍正常建 `Team` + `TeamProviderMapping`（以便后续若出现“1/2级 vs 3级”对阵时能正常映射出对手队名，也不会触发 `team_mapping_missing` 告警），且不会产生任何额外轮询开销。

### 4.3 模块三：赛程入库源头拦截（省后端资源的核心）
**文件 1**：[src/application/provider-schedule-sync.ts](file:///home/football/src/application/provider-schedule-sync.ts)

1. **扩展跳过原因类型**（第 31–39 行 & 第 156–160 行）：
   ```ts
   type ScheduleSkipReason =
     | "team_mapping_missing"
     | "inactive_team_mapped"
     | "stale_non_terminal_fixture"
     | "cup_team_tier_excluded";
   ```
2. **插入级别过滤判断**（第 428–432 行之间）：
   - 此时 `homeTeam` 与 `awayTeam` 已在第 374–377 行查询完毕（**零额外查库**），且确认均处于 `Active` 状态。
   - 在 `isStaleNonTerminalFixture` 之前插入：
     ```ts
     if (!isCupMatchEligibleByTier(resolvedLeagueId, homeTeam, awayTeam)) {
       return {
         cacheKey: null,
         seasonMatches: [],
         match: null,
         merge: false,
         outcome: {
           kind: "skipped",
           match_id: null,
           reason: "cup_team_tier_excluded",
           provider_match_id: fixture.providerMatchId,
         },
       };
     }
     ```
   - **关键约束**：此处**严禁调用 `persistTeamSkipAnomaly` 或写入 `anomalies` 表**！这是正常的业务过滤，写告警会污染后台异常列表。
   - 可输出结构化 debug/info 计数日志（注意不要逐场刷屏，或按批次汇总）。

**文件 2**：[src/application/provider-fixture-sync.ts](file:///home/football/src/application/provider-fixture-sync.ts#L67-L75)

1. 同步扩展 `ProviderFixtureSkipped["reason"]` 联合类型，增加 `"cup_team_tier_excluded"`。
2. 核对 [src/application/provider-fixture-sync.ts](file:///home/football/src/application/provider-fixture-sync.ts#L480-L494) 与 `src/application/provider-sync-job.ts`：
   - 确认 `outcome.kind === "skipped"` 时直接返回，不触发 `evaluateAfterFixture` 写失败异常，不计入 `failed` 计数，而是计入 `skipped` 计数。

**省资源效果链条验证**：
- 被 `cup_team_tier_excluded` 拦截的赛程 → 不创建 `Match` 文档 → 不创建 `MatchProviderMapping` → 不产生 `next_poll_at` → 永远不会被 [due-match-poll-run.ts](file:///home/football/src/application/due-match-poll-run.ts) 轮询、不会被 [provider-active-window.ts](file:///home/football/src/application/provider-active-window.ts) 扫描、不会触发赛中状态同步/完赛二次确认/1小时复核/首次结算/人群分布统计/榜单重算。

### 4.4 模块四：查询层兜底（前端零改动）
**文件**：[src/application/match-query.ts](file:///home/football/src/application/match-query.ts#L533-L610)

**重点防坑：必须同时覆盖“单联赛 Tab”与“全部 Tab（`window.league_id === null`）”！**

当前代码中（第 548 行），只有 `parentLeagueId !== null`（即用户选了英超/西甲等具体联赛 Tab）时才预加载 `cupTeamsById`；当用户在“全部”Tab（`window.league_id === null`）时不会预加载。

改动步骤：
1. 在第 542 行 `filteredMatches` 产生之后，检查是否存在杯赛比赛且开启了级别过滤：
   ```ts
   const cupTierConfig = getCupTierFilterConfig();
   const cupMatches = filteredMatches.filter(
     (match) => findSupportedLeagueById(match.league_id)?.is_cup === true,
   );
   ```
2. 只要 `parentLeagueId !== null` **或者** `cupTierConfig.max_team_tier !== null && cupMatches.length > 0`：
   - 收集所有 `cupMatches` 的 `home_team_id`、`away_team_id`，一次性 `fetchByIds(teams, cupTeamIds)` 装入 `teamsById` 并记入 `fetchedTeamIds`（后续分页组装仍直接复用，避免重复查库）。
3. **在排序与游标分页之前**执行过滤：
   ```ts
   const visibleMatches = cupTierConfig.max_team_tier === null
     ? filteredMatches
     : filteredMatches.filter((match) =>
         isCupMatchEligibleByTier(
           match.league_id,
           teamsById.get(match.home_team_id) ?? null,
           teamsById.get(match.away_team_id) ?? null,
           cupTierConfig,
         ),
       );
   ```
4. 后续的 `sortTiersByMatchId`、`compareMatches`、`isMatchAfterCursor`、`remaining.slice(0, input.limit)`、`hasMore`、`next_cursor` 全部基于 `visibleMatches` 计算，确保分页总数与游标连续性完全正确。
5. **`MatchQueryService.get`（第 632–683 行）处理策略**：
   - **建议保持可查询（不抛 404）**：若历史用户曾经预测过某场低级别杯赛，从“我的预测”或历史分享卡片点进详情页时仍能正常查看赛果，避免出现死链。
   - 若希望阻止对存量被过滤未开赛比赛的新增预测：可在 `toItem` 或 [src/application/predictions.ts](file:///home/football/src/application/predictions.ts) 中额外判断（可选；若已通过 4.6 节存量脚本隐藏列表，普通用户已无入口触达）。

### 4.5 模块五：Web 运维管理台支持（只读开关展示 + 可选单队级别修正）

#### 4.5.1 管理台只读展示杯赛过滤开关（必做）
目标：管理员登录 Web 运维管理台后，可直观看到当前生效的杯赛过滤配置，**只读不可点击修改**，避免误操作。

1. **后端新增只读接口**：`GET /v1/admin/cup-tier-filter`
   - **鉴权**：复用现有管理员会话鉴权（与 `/v1/admin/teams` 一致，未登录返回 `401`，非活跃管理员返回 `403`）。
   - **路由注册**：在 [src/gateway/assemble.ts](file:///home/football/src/gateway/assemble.ts) 的路由白名单与分发逻辑中注册 `GET /v1/admin/cup-tier-filter`。
   - **配置来源字段**：在 `getCupTierFilterConfig(env)`（第 2.4 节）中顺带返回 `source: "env" | "default"`，标明当前值来自环境变量覆盖还是 `FIXED_CONFIG_V1` 默认值。
   - **响应体契约（`200 OK`）**：
     ```json
     {
       "code": "OK",
       "data": {
         "enabled": true,
         "max_team_tier": 2,
         "mode": "either",
         "source": "default",
         "env_keys": ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"],
         "readonly": true
       }
     }
     ```
     - 关闭过滤时：`enabled: false`、`max_team_tier: null`。
2. **管理台前端改动**：
   - [admin/api.js](file:///home/football/admin/api.js)：在 `createAdminApiClient` 中新增 `getCupTierFilter()`，请求 `GET /admin/cup-tier-filter`。
   - [admin/index.html](file:///home/football/admin/index.html)：在 `#dashboard-view` 顶部（`nav.nav-tabs` 上方）新增一条轻量只读状态条 `#cup-tier-filter-banner`（不新增 Tab，不干扰主操作区）：
     - 开启态文案示例：`杯赛级别过滤：已开启（保留 ≤ 2 级 · 至少一方达标 · 来源：默认配置，仅只读展示，调整请修改环境变量 CUP_MAX_TEAM_TIER）`
     - 关闭态文案示例：`杯赛级别过滤：已关闭（全级别生效 · 来源：环境变量 CUP_MAX_TEAM_TIER）`
   - [admin/app.js](file:///home/football/admin/app.js)：登录成功进入 `#dashboard-view` 时异步调用 `api.getCupTierFilter()` 渲染状态条；若请求失败，静默降级隐藏或显示“状态加载失败”，**不得阻塞其他管理模块加载**。
   - [admin/styles.css](file:///home/football/admin/styles.css)：为只读状态条补充简洁样式（开启/关闭用不同徽章颜色区分，视觉上明确体现只读态）。

#### 4.5.2 单队 `competition_tier` 手工修正（可选）
**文件**：[src/application/admin-teams.ts](file:///home/football/src/application/admin-teams.ts#L36-L47)、[src/api/v1/admin-teams.ts](file:///home/football/src/api/v1/admin-teams.ts)

- 在 `AdminUpdateTeamInput` 中增加可选字段 `competition_tier?: number | null`（校验为 `null` 或 `1..10` 整数）。
- 管理员更新时同步写入审计日志 `AdminAuditLog`。
- 价值：当偶发某支二级联赛球队因上游改名导致白名单未命中时，运营可直接在后台一键改 `competition_tier = 2`，无需发版。

### 4.6 模块六：存量球队打标 & 存量杯赛轮询止损脚本（新建）
**文件**：`scripts/cup-tier-backfill.mjs`

提供幂等运维脚本，支持 `--dry-run`（默认，仅打印统计与明细，不写库）与 `--apply`（真正落库）：

1. **步骤 A：回填存量 `teams.competition_tier`**
   - 遍历 `teams` 表：
     - 非杯赛联赛球队 → `competition_tier = 1`
     - 杯赛球队（`fa_cup`、`efl_cup`、`copa_del_rey`、`coppa_italia`、`dfb_pokal`、`coupe_de_france`）→ 按静态白名单计算 `2` 或 `3`（若已有值且未传 `--force` 则跳过，保护人工覆盖）
   - `--dry-run` 时按国家分组打印：
     - 命中 `tier = 2` 的球队列表与数量（便于核对英冠/西乙/意乙/德乙/法乙是否漏队）
     - 标为 `tier = 3` 的球队数量与样例
2. **步骤 B：存量未开赛杯赛轮询止损**
   - 查询所有 `is_cup === true`、`superseded_by == null`、`match_status` 为 `scheduled` 或 `postponed`、且 `next_poll_at != null` 的比赛。
   - 对每场调用 `isCupMatchEligibleByTier(match.league_id, homeTeam, awayTeam)`：
     - 若返回 `false`（不达标）：
       - 先查 `predictions` 表确认该比赛（按 `canonical_match_id`）是否有用户预测记录。
       - **无用户预测** → 通过 `matches.patchFields(match.match_id, { next_poll_at: null, updated_at: now })` 清空 `next_poll_at`，彻底移出 `due_match_poll` 轮询队列。
       - **已有用户预测** → 保留 `next_poll_at` 不动，并在脚本输出中单独列出数量，保证用户已有竞猜正常结算。
3. **步骤 C（兜底）**：
   - 检查 [src/application/provider-active-window.ts](file:///home/football/src/application/provider-active-window.ts) 或定时同步入口（`near_match` / `live_match` / `stale_recovery`）：
   - `due_match_poll` 已靠 `next_poll_at = null` 彻底跳过；而批量同步窗口（`provider-window-loader.ts`）仍按联赛拉取窗口事件，但在 `provider-fixture-sync.ts` 里未建档的比赛会被直接 `skipped`，已建档且无预测的存量比赛若想避免在 `activeWindow` 反复被扫，可在 `scripts/cup-tier-backfill.mjs` 中对无预测的存量未开赛低级别比赛选择性标记或由 `activeWindow` 忽略 `next_poll_at === null` 的非终态比赛（实施前确认现有 `activeWindow` 测试无冲突）。

---

## 5. 小程序前端核对（零改动说明）

核查了小程序全部涉及杯赛展示的文件：
- [miniprogram/pages/matches/matches.js](file:///home/football/miniprogram/pages/matches/matches.js)：直接渲染 `/v1/matches` 返回的 `items`，无本地级别过滤逻辑。
- [miniprogram/pages/match-detail/match-detail.js](file:///home/football/miniprogram/pages/match-detail/match-detail.js)：按 `match_id` 查询单场详情。
- [miniprogram/pages/my-predictions/my-predictions.js](file:///home/football/miniprogram/pages/my-predictions/my-predictions.js)：展示用户历史预测记录。
- [miniprogram/utils/logo-registry.js](file:///home/football/miniprogram/utils/logo-registry.js)：保留所有 6 项杯赛 logo 与父联赛映射。

**结论**：前端无需发版、无需改代码；后端上线后，小程序赛程页（含“全部”与各五大联赛 Tab）会自动隐藏所有纯第 3 级别及以下杯赛内战。

---

## 6. 测试与验收计划

### 6.1 单元测试（Vitest）
1. **`src/domain/cup-tier-policy.test.ts`（新建）**：
   - 顶级队 vs 顶级队（1 vs 1）→ 保留
   - 顶级队 vs 低级别队（1 vs 3）→ 保留（`either` 模式）/ 过滤（`both` 模式）
   - 二级队 vs 低级别队（2 vs 3）→ 保留（`either` 模式）/ 过滤（`both` 模式）
   - 低级别队 vs 低级别队（3 vs 3）→ 过滤
   - 非杯赛联赛（如英超/欧冠/中超）→ 永远保留
   - 开关关闭（`max_team_tier: null` 或 `0`）→ 全部保留
   - 队名后缀/重音变体（如 `1. FC Nürnberg`、`Coventry City FC`、`FC Südtirol`）→ 正确命中 `tier = 2`
   - 显式 `team.competition_tier` 覆盖白名单结果
2. **`src/application/provider-schedule-sync.test.ts`（补充用例）**：
   - 杯赛 `3 vs 3` 新赛程 → 返回 `{ kind: "skipped", reason: "cup_team_tier_excluded", match_id: null }`，不写入 `matches`，不写入 `anomalies`。
   - 杯赛 `2 vs 3` 新赛程 → 正常建档写入 `matches`。
3. **`src/application/provider-team-sync.test.ts`（补充用例）**：
   - 杯赛新同步球队自动写入正确的 `competition_tier`（`2` 或 `3`），不覆盖管理员已设置的 `competition_tier`。
4. **`src/application/match-query.test.ts`（补充用例）**：
   - 指定 `league_id: "premier_league"` 时，子杯赛 `3 vs 3` 被过滤，`1 vs 3` / `2 vs 3` 正常返回且分页 `next_cursor` / `has_more` 准确。
   - `league_id: null`（全部 Tab）时，同样过滤掉 `3 vs 3` 杯赛，且分页游标不乱序、不漏项。
   - 开关关闭时，所有杯赛恢复可见。
5. **管理台只读开关测试**：
   - 后端路由测试（`src/api/v1/admin.test.ts` 或 `src/gateway/v6.test.ts`）：验证未登录调用 `GET /v1/admin/cup-tier-filter` 返回 `401`；管理员调用返回正确的 `enabled / max_team_tier / mode / source / readonly: true`；验证不存在可写 `PUT/POST` 入口（返回 `405` 或 `404`）。
   - 前端测试（[admin/admin-frontend.test.mjs](file:///home/football/admin/admin-frontend.test.mjs)）：验证登录进入管理台后正确渲染开启态/关闭态只读状态条，且接口异常时不阻塞主界面。

### 6.2 回归命令
```bash
npm test
npm run build
```

### 6.3 线上/测试库验收步骤
1. 先跑回填脚本预览模式：
   ```bash
   node scripts/cup-tier-backfill.mjs --dry-run
   ```
   - 核对五国二级联赛命中数量是否合理（未参赛或已淘汰的队可能不在当前杯赛库中，重点核对库里确实存在的二级队是否全部命中 `tier = 2`，没有误标为 `3`）。
2. 若有极少数队名拼写差异导致漏匹配，补充到 `src/domain/cup-tier-policy.ts` 别名表后重跑 `--dry-run`。
3. 执行正式回填与止损：
   ```bash
   node scripts/cup-tier-backfill.mjs --apply
   ```
4. 验证效果：
   - 查询数据库：确认被过滤的未开赛低级别杯赛 `next_poll_at` 均为 `null`。
   - 调用 `/v1/matches`（分别传 `league_id=premier_league`、各五大联赛及不传 `league_id`）：确认无 `3 vs 3` 比赛返回。
   - 观察后台定时同步日志：确认新拉取的 `3 vs 3` 杯赛被记为 `cup_team_tier_excluded`，且 `anomalies` 表无新增告警。

---

## 7. 上线、运维与回滚

### 7.1 回滚方案（秒级生效，无损）
如需临时或永久恢复全级别杯赛：
1. 在运行环境中设置 `CUP_MAX_TEAM_TIER=0` 并重启后端服务。
2. 已有存量比赛立刻恢复在前端展示；下一次全量/窗口同步会自动把之前跳过的新赛程正常入库。
3. 如需恢复之前被清空 `next_poll_at` 的存量未开赛比赛，可触发一次 `full_schedule_verify` 或运行回填脚本恢复。

### 7.2 年度换季运维（每年 7–8 月）
- 每年欧洲五大联赛及二级联赛升降级完成后（约 7 月下旬）：
  1. 更新 `src/domain/cup-tier-policy.ts` 中 5 国二级联赛名单（每年仅变动约 15 支升降级球队）。
  2. 执行 `node scripts/cup-tier-backfill.mjs --apply --force` 刷新新赛季球队的 `competition_tier`。

---

## 8. Code Review 修订清单（针对 `feat/cup-tier-filter` / `1846c09`）

以下问题需在合并 `feat/cup-tier-filter` 前完成修复并补充对应单测：

### 8.1 [P1] `scripts/cup-tier-backfill.mjs`：Step B / Step C 未合并 Step A 的最新 `competition_tier`
- **现状**：`runBackfill` 在 Step A 规划/落库 `teamPlan.updates` 后，仍用最初 `findAll()` 读出的旧 `teams` 构造 `teamsById`，传给 `runCupPollingStop`（Step B）和 `auditActiveWindowRisk`（Step C）。
- **风险**：因为 `resolveTeamCompetitionTier` 优先读取 `team.competition_tier`，执行 `--force`（换季升降级重标）时，无论 `--dry-run` 还是 `--apply`，Step B/C 都会按**旧级别**误判是否清空 `next_poll_at`。
- **修复要求**：
  - `--dry-run` 模式：构造 `teamsById` 时，将全部 `teamPlan.updates` 叠加到内存副本。
  - `--apply` 模式：仅将 Step A **成功落库**的更新叠加到内存副本（写库失败的球队保持原值），再传给 Step B 与 Step C。
- **补充测试**（`scripts/cup-tier-backfill.test.mjs`）：增加用例验证某球队原 `competition_tier = 2`、经 `--force` 降为 `3` 后，Step B 在 `--dry-run --force` 与 `--apply --force` 下均能正确识别其 `3 vs 3` 比赛并计划/执行清空 `next_poll_at`。

### 8.2 [P1] `src/domain/cup-tier-policy.ts`：`normalizeCupTeamName` 未处理德语 `ß`，且二级联赛名单需实库核验
- **现状**：
  1. `"ß".normalize("NFD")` 仍为 `"ß"`，会被 `.replace(/[^a-z0-9]+/g, " ")` 拆成空格（如 `"Preußen Münster"` → `"preu en munster"`），导致无法匹配 `"Preussen Munster"`。
  2. 静态名单中部分条目（如德乙 `Fortuna Düsseldorf` / `Preußen Münster`、英冠 `Coventry City` 等）可能与实际库内当季球队存在差异。
- **修复要求**：
  1. 在 `normalizeCupTeamName` 中，于 `.normalize("NFD")` 之前先执行字符折叠：
     ```ts
     .replace(/ß/gi, "ss")
     .replace(/ø/gi, "o")
     .replace(/ł/gi, "l")
     ```
  2. 合并/上线前务必针对实库执行 `npm run cups:tier-backfill -- --dry-run`，逐国核对 `step_a.by_country` 中的 `tier_2` 与 `tier_3`，补齐漏匹配队名/别名后再 `--apply`。
- **补充测试**（`src/domain/cup-tier-policy.test.ts`）：增加 `normalizeCupTeamName("Preußen Münster") === normalizeCupTeamName("Preussen Munster")` 等变音/特殊拉丁字母用例。

### 8.3 [P2] `src/application/provider-team-sync.ts`：存量球队回填应优先取球队自身联赛的 `parent_league_id`
- **现状**：`existingTeam.competition_tier == null` 顺手回填时直接传入 `batch.league.parent_league_id`。若某杯赛队（如 `fa_cup`）在跨赛事批次（如 `champions_league`，`parent_league_id === null`）被同步到，会因匹配不到白名单而被永久写成 `competition_tier = 3`。
- **修复要求**：改为优先取球队自身联赛的母联赛：
  ```ts
  const parentLeagueId =
    findSupportedLeagueById(existingTeam.league_id)?.parent_league_id ??
    batch.league.parent_league_id;
  ```
- **补充测试**（`src/application/provider-team-sync.test.ts`）：增加用例验证 `existingTeam.league_id === "fa_cup"` 的二级队在 `champions_league` 批次同步时，仍能正确回填为 `competition_tier = 2`。

### 8.4 [P2] `src/domain/cup-tier-policy.ts`：环境变量非法值回退默认值时，`source` 误报 `"env"`
- **现状**：当 `CUP_MAX_TEAM_TIER=abc` 等非法值回退到 `FIXED_CONFIG_V1` 默认值时，`getCupTierFilterConfig` 仍因原始字符串非空而返回 `source: "env"`，导致管理台只读状态条误导性展示“来源：环境变量”。
- **修复要求**：仅当 `CUP_MAX_TEAM_TIER` 或 `CUP_TIER_FILTER_MODE` 至少有一个**合法且生效**时，才返回 `source: "env"`；全部非法或未设置时返回 `source: "default"`。
- **补充测试**（`src/domain/cup-tier-policy.test.ts`）：增加用例验证 `CUP_MAX_TEAM_TIER="abc"`（且未设置 `CUP_TIER_FILTER_MODE`）时返回 `max_team_tier: 2, source: "default"`。

### 8.5 [P3] `src/application/provider-fixture-sync.ts`：被级别过滤跳过的赛程无需写 `provider_snapshots`
- **现状**：`scheduleSync.discover` 返回 `{ kind: "skipped", reason: "cup_team_tier_excluded", match_id: null }` 后，若上游数据带 `normalized.anomalies`（如未确认开球/阶段名告警），仍会执行 `persistMapperWarnings`，持续向 `provider_snapshots` 写入 `event_type: "provider_error"` 快照。
- **修复要求**：当 `outcome.kind === "skipped" && outcome.reason === "cup_team_tier_excluded"` 时直接 `return outcome`，跳过 `persistMapperWarnings`。
- **补充测试**（`src/application/provider-schedule-sync.test.ts` 或 `src/application/provider-fixture-sync.test.ts`）：验证带 mapper warning 的 `3 vs 3` 杯赛被跳过时，既不写 `anomalies`，也不写 `provider_snapshots`。
