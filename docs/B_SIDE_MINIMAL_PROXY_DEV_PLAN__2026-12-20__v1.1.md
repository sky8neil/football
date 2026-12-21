# B 端极简反向代理开发文档 v1.1

> **代码基线**：当前 `/home/football` 的 `main` 分支，HEAD 以开发开始时实际执行的 `git rev-parse HEAD` 为准。
> **目标**：A 端保持单一业务主服务，新增进程内代理路由模块。B 端只运行 Caddy 2 反向代理。
> **实现原则**：第一版采用最小代码改动，不新增数据库、队列、守护进程或配置中心；管理后台仅新增 1 个只读状态接口（`GET /v1/admin/proxy-status`），不提供写操作。

## 1. 最终架构

A 端仍是唯一业务主服务，包含 API、worker、periodic、ProviderRegistry 和数据库。ProviderRegistry 需要访问海外数据时，由进程内 `ProxyRouter` 把请求发往当前活跃 B 节点。B 节点的 Caddy 再访问海外上游并原样返回响应。

B 端不运行 Node.js，不运行项目业务代码，不连接 PostgreSQL，不保存 API Key。没有配置 B 节点时，所有请求保持现有直连行为。

## 2. 范围与固定路由

只实现以下路由，未列出的路径返回 404：

| 标识 | A 端请求基址 | B 端路径 | 上游 |
|---|---|---|---|
| fd | `<B>/fd` | `/fd/*` | `https://api.football-data.org/v4/*` |
| bsd | `<B>/bsd` | `/bsd/*` | `https://sports.bzzoiro.com/api/v2/*` |
| 5d | `<B>/5d` | `/5d/*` | `https://api.5dollarfootballapi.com/v1/*` |
| of | `<B>/of` | `/of/*` | `https://openfootapi.com/v1/*` |
| sp | `<B>/sp` | `/sp/*` | `https://sportapi.ai/api/*` |
| wikidata | `<B>/wikidata` | `/wikidata` | `https://query.wikidata.org/sparql` |
| tg | `<B>/tg` | `/tg/*` | `https://api.telegram.org/*` |
| healthz | 不进入 ProviderRegistry | `/healthz` | Caddy 本地响应（HTTP 200、`Content-Type: application/json`，返回 `{"ok":true,"node":"<节点名>"}`，如 `{"ok":true,"node":"b1"}`） |

B 端入口全部要求 `X-Football-Proxy-Token`。缺失或错误返回 403。转发上游前必须删除该请求头，但保留现有数据源认证头、`Accept`、`User-Agent`、`If-None-Match` 等业务头。

## 3. 环境变量

新增变量如下。B1、B2 均为空时为 `direct` 模式。

- `FOOTBALL_PROXY_B1_URL`，可选，必须是 HTTPS URL
- `FOOTBALL_PROXY_B2_URL`，可选，必须是 HTTPS URL
- `FOOTBALL_PROXY_PRIMARY_NODE`，可选，`b1` 或 `b2`，默认 `b1`
- `FOOTBALL_PROVIDER_PROXY_TOKEN`，启用代理时必填，长度至少 16
- `FOOTBALL_PROXY_STATE_FILE`，默认 `./.runtime/proxy-router-state.json`（相对当前工作目录，便于本地开发与测试；生产环境必须在 `football.env` 中显式配置到部署共享目录，如 `<部署根目录>/shared/proxy-router-state.json`，确保 `football-worker`、`football-api`、`football-periodic` 均有权限访问且发版替换代码目录时不丢失）
- `FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS`，默认 60000，范围 5000–300000
- `FOOTBALL_PROXY_HEARTBEAT_TIMEOUT_MS`，默认 5000，范围 1000–15000
- `FOOTBALL_PROXY_FAILOVER_THRESHOLD`，默认 2，范围 1–10
- `FOOTBALL_PROXY_FAILBACK_THRESHOLD`，默认 10，范围 1–60
- `FOOTBALL_PROXY_FLAP_WINDOW_MS`，默认 1800000
- `FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD`，默认 3，严格大于阈值才告警
- `FOOTBALL_TELEGRAM_BOT_TOKEN`、`FOOTBALL_TELEGRAM_CHAT_ID`，配置告警时必须成对提供
- `FOOTBALL_TELEGRAM_FALLBACK_URL`，可选 HTTPS URL
- `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS`，默认 900000（15 分钟），范围 60000–86400000，仅用于控制持续故障提醒的重复发送间隔

配置解析必须保留 `base_url_source: default | environment`，不得通过比较规范化后的 URL 判断是否显式 override。

## 4. ProxyRouter 接口和状态机

新增 `src/provider/proxy-router.ts`，导出以下能力：

```ts
isEnabled(): boolean
resolveBaseUrl(target: "fd"|"bsd"|"5d"|"of"|"sp"|"wikidata"|"tg"): string
proxyHeaders(): Record<string, string>
getStatusSnapshot(now?: Date): ProxyStatusSnapshot
runHeartbeatCycle(): Promise<void>
stop(): Promise<void>
```

### 模式

- 0 个节点：`direct`，不创建心跳，不增加代理头。
- 1 个节点：`single`，无论只配置 B1 还是只配置 B2，均自动以该唯一已配置节点作为 `primary_node` 和 `active_node`（`standby_node` 为 `null`，不受 `FOOTBALL_PROXY_PRIMARY_NODE` 默认值 `b1` 影响）。连续失败达到 `FOOTBALL_PROXY_FAILOVER_THRESHOLD`（默认 2 次）告警，恢复后发送恢复通知。
- 2 个节点：`active_standby`，按 `FOOTBALL_PROXY_PRIMARY_NODE` 确定主备。

### 心跳

只有 `football-worker` 创建并运行心跳定时器。启动后立即执行一次，之后按配置周期执行。使用 `heartbeatInFlight` 防止重入。`football-api` 和 `football-periodic` 不启动心跳，只读取状态文件。

健康条件固定为 HTTP 200、合法 JSON 且 `body.ok === true`。失败包括网络错误、超时、非 200、非法 JSON。业务请求失败不计入 B 节点失败计数。

### 切换

- 启动初始化：`active_standby` 模式初始 `active_node` 为 `primary_node`；完成首次心跳前若有业务请求，按 `primary_node` 路由。首次心跳若 `primary_node` 失败（连续失败 1 次）且未达到 `FOOTBALL_PROXY_FAILOVER_THRESHOLD`，不立即切换，进入观察中状态，待连续失败达到阈值且备节点健康时切到备节点。
- 主节点连续失败达到 `FOOTBALL_PROXY_FAILOVER_THRESHOLD`（默认 2 次），且备节点本轮健康，切到备节点。
- 备节点运行时，主节点连续成功达到 `FOOTBALL_PROXY_FAILBACK_THRESHOLD`（默认 10 次），切回主节点。
- 备节点连续失败达到 `FOOTBALL_PROXY_FAILOVER_THRESHOLD`（默认 2 次）且主节点本轮健康，立即切回主节点。
- 两节点均不可用时不盲切，保留当前 active，记录 `all_down_since`。
- 任一节点恢复时立即切到该健康节点并发送恢复通知。
- `FOOTBALL_PROXY_FLAP_WINDOW_MS`（默认 30 分钟）内切换次数严格大于 `FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD`（默认 3）才发送抖动告警。

状态文件使用 `${state_file}.tmp.<pid>` 写入后 `renameSync` 原子替换，权限为 `0600`。父目录不存在时由 `football-worker` 启动阶段通过 `mkdirSync(..., { recursive: true })` 自动创建。状态文件必须持久化 `checked_at`（本轮心跳完成时间，ISO UTC）、`heartbeat_interval_ms`、`active_node`、`all_down_since` 以及各节点的 `status`、`latency_ms`、`consecutive_failures`、`consecutive_successes`、`last_checked_at`、`last_error` 等字段。

读取进程（`football-api`、`football-periodic`）按状态文件 `mtimeMs` 做进程内缓存（`mtimeMs` 未变化时复用内存缓存，避免高并发频繁读盘）。文件暂时损坏时继续使用最近一次有效缓存，首次读取失败才回退 `primary_node`。状态文件损坏或不存在不得阻塞服务启动。

## 5. 现有代码改造边界

### `transport.ts`

`baseUrl` 改为 `string | (() => string)`。每次实际请求和每次重试都重新求值。新增可选 `resolveDefaultHeaders()`，合并顺序为默认头、动态头、单请求头、数据源认证头。直连时不得注入代理 Token。

### `registry.ts`

只有未显式配置 `FOOTBALL_PROVIDER_URL_*` 的 source 才使用 ProxyRouter。显式配置的 source 完全保留原 URL 和原行为。日志增加 `via_proxy` 和 `proxy_node`。

### `bsd-adapter.ts`

允许 BSD 返回官方 origin 的绝对 next URL，将其转换为相对路径后继续请求。只允许 `sports.bzzoiro.com` 或当前代理 origin，其他 origin 抛出原有格式错误。相对路径必须保留 query，直连和代理模式都要通过测试。

### `wikidata-champion-client.ts`

endpoint 支持字符串或函数，extraHeaders 支持对象或函数。代理模式注入 Token，保持 `Accept` 和 `User-Agent`。非 HTTPS endpoint 拒绝。

### `application-runtime.ts` 与 `worker.ts`

不要假设 worker 已有 `runtime.proxyRouter`。统一将装配结果扩展为包含 `tickHandle` 和可选 `proxyRouter` 的 runtime。worker 负责启动、停止心跳，现有 tick 行为不改变。停止时清理 timer 并等待在途 heartbeat 结束。

## 6. Telegram 告警

发送顺序固定为：当前健康 B → 另一健康 B → fallback URL → 直连 Telegram。发送失败不得阻塞业务或改变路由状态，只记录错误并保存待补发摘要，在下一次可用通道恢复时补发。

### 触发与冷却口径（变化立刻发 + 持续故障定时提醒）

- **立即发送（不受 `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS` 冷却限制）**：
  - 主切备成功、备切回主成功、备机故障应急回切
  - 首次触发单机故障、首次触发双机全挂
  - 主备模式下，主机正常但备机连续失败首次达到 `FOOTBALL_PROXY_FAILOVER_THRESHOLD`（备机故障告警）
  - 单机故障、双机故障或备机故障恢复正常
  - `FOOTBALL_PROXY_FLAP_WINDOW_MS` 窗口内切换次数严格大于 `FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD`（首次超限时）
- **持续故障定时提醒（受 `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS` 控制，默认每 15 分钟一次）**：
  - 单机持续故障、双机持续全挂、或主备模式下备机持续故障期间，距上次同类告警已达到或超过 `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS` 时，重发一次“持续故障提醒”，消息必须包含故障起始时间及已持续故障时长。
  - 故障恢复后立即清除对应持续故障的冷却计时。

消息必须包含环境、事件类型（变化通知 / 持续故障提醒 / 恢复通知）、UTC 和 Asia/Shanghai 时间、主备节点、active 节点、各节点状态、连续成功/失败次数、最近错误、持续故障时长（故障场景）和窗口切换次数。日志中不得出现任何代理 Token、Bot Token 或数据源 Key。

## 7. B 端部署文件

新增 `ops/proxy/Caddyfile` 和 `ops/proxy/README.md`。Caddyfile 必须实现上述 8 条路径、入口 Token 校验、上游剥离 Token、**转发上游时显式重写 `Host` 请求头（`header_up Host {upstream_hostport}`，避免 Cloudflare 等海外上游因 Host 不匹配返回 403/525）**、本地 healthz、JSON 日志滚动和 Telegram URI 脱敏。Telegram 路径中的 `/bot<TOKEN>/` 必须脱敏，不能只过滤 query 或请求头。

交付前必须执行：

```bash
caddy validate --config ops/proxy/Caddyfile --adapter caddyfile
```

并用实际访问日志验证 Bot Token、代理 Token、Authorization、X-Auth-Token、X-Api-Key 均不落盘。

## 8. 测试与验收

必须覆盖：配置校验、0/1/2 节点模式、2 次切备、10 次切回、备机故障应急回切、抖动第 4 次告警、双机故障与恢复补报、单机故障与恢复、状态文件损坏回退、动态 base URL、直连不带 Token、BSD 分页、Wikidata 代理、SP 304/ETag、worker idle 期间心跳、防重入和 stop 清理。

所有状态机测试注入时钟并 mock fetch，不访问公网。最终执行仓库实际存在的 typecheck、相关单测、全量测试和 build 脚本。若脚本名称不同，以 `package.json` 为准更新本文件，不得假设不存在的命令。

## 9. 上线和回滚

先部署并校验 B 端，再在 A 端 `football.env` 中配置 B1/B2、Proxy Token 以及 `FOOTBALL_PROXY_STATE_FILE`（指向生产共享目录，确保 `football-worker`、`football-api`、`football-periodic` 运行用户可读写），重启 worker、api、periodic，执行健康检查、切换演练和脱敏核查。回滚时移除 B URL 和 Proxy Token 并重启服务，系统回到直连模式。第一版不做运行时修改主节点，不做手动切换/强制探活等写操作管理接口，不做数据库变更（仅提供第 10 节只读状态查询接口）。

## 10. 管理后台反向代理状态

管理后台增加只读页面和接口，用于查看当前代理节点。该功能不新增数据库表，不单独探活，不改变主备状态机。

### 10.1 管理接口

新增已登录管理员可访问的接口：

```http
GET /v1/admin/proxy-status
```

接口必须复用现有 admin 登录鉴权和权限中间件，并同步更新 `src/api/v1/openapi.yaml`。未登录返回 401，已登录但无管理员权限按现有规则处理。

响应必须与现有 `/v1/admin/*` 接口保持一致的 `{ data, request_id }` 包装格式：

```json
{
  "data": {
    "enabled": true,
    "mode": "active_standby",
    "primary_node": "b1",
    "standby_node": "b2",
    "active_node": "b2",
    "checked_at": "2026-12-20T01:30:00.000Z",
    "state_stale": false,
    "stale_after_ms": 180000,
    "nodes": {
      "b1": {
        "configured": true,
        "status": "healthy",
        "is_active": false,
        "latency_ms": 142,
        "consecutive_failures": 0,
        "consecutive_successes": 8,
        "last_checked_at": "2026-12-20T01:30:00.000Z",
        "last_error": null
      },
      "b2": {
        "configured": true,
        "status": "healthy",
        "is_active": true,
        "latency_ms": 96,
        "consecutive_failures": 0,
        "consecutive_successes": 20,
        "last_checked_at": "2026-12-20T01:30:00.000Z",
        "last_error": null
      }
    }
  },
  "request_id": "req_01example"
}
```

`base_url`、Token、Telegram 配置和任何认证信息不得出现在响应中。

### 10.2 健康判断与状态过期口径

管理后台显示的 `status` 直接使用 ProxyRouter 最近一次心跳状态，不在 HTTP 请求到来时自行探活。这样可以保证页面看到的状态与实际路由状态一致，也不会因为打开页面而增加 B 端请求。

已配置节点状态定义固定为以下 4 种（覆盖全部连续失败次数，不留空白区间）：

- `healthy`（页面显示“健康”）：最近一次 `/healthz` 在超时内返回 HTTP 200、合法 JSON 且 `ok === true`，且 `consecutive_failures === 0`
- `degraded`（页面显示“观察中”）：`1 <= consecutive_failures < FOOTBALL_PROXY_FAILOVER_THRESHOLD`（例如默认阈值 2 时，刚连续失败 1 次、尚未触发切备）
- `unhealthy`（页面显示“故障”）：`consecutive_failures >= FOOTBALL_PROXY_FAILOVER_THRESHOLD`（默认 2 次）
- `unknown`（页面显示“未知”）：服务启动后尚未完成第一次探活，或从未得到有效结果
- 未配置节点：`single` / `active_standby` 模式下，`nodes` 固定返回 `b1` 和 `b2` 两个 key；未配置的节点固定返回 `{ "configured": false, "status": null, "is_active": false, "latency_ms": null, "consecutive_failures": 0, "consecutive_successes": 0, "last_checked_at": null, "last_error": null }`，页面不显示为健康、观察中或故障（仅直连模式 `direct` 返回空对象 `nodes: {}`）

状态过期判定（防止 `football-worker` 异常退出后后台误报绿灯）：

- `stale_after_ms` 固定为 `3 * FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS`（默认 180000 ms，即 3 分钟）。
- 启用代理且 `checked_at` 非空时，若 `server_now - checked_at > stale_after_ms`，则 `state_stale: true`；否则为 `false`。
- 未启用代理或尚未完成首次探活（`checked_at === null`）时，`state_stale: false`。

延迟 `latency_ms` 是最近一次成功 `/healthz` 请求从发起到收到并校验响应的耗时。失败时保留最近一次成功延迟，不把失败请求的耗时当作健康延迟。若从未成功则返回 `null`。

`active_node` 是当前实际用于业务请求的节点。页面必须明确区分“当前活跃”和“健康”，因为备用节点可能健康但当前没有承载流量。

### 10.3 直连模式显示

没有配置任何 B 节点时返回：

```json
{
  "data": {
    "enabled": false,
    "mode": "direct",
    "primary_node": null,
    "standby_node": null,
    "active_node": null,
    "checked_at": null,
    "state_stale": false,
    "stale_after_ms": null,
    "nodes": {}
  },
  "request_id": "req_01example"
}
```

管理页面显示“未启用代理，当前为直连模式”。不得把直连模式显示成 B 节点故障。

### 10.4 页面要求

在现有管理后台导航中新增独立菜单 Tab“反向代理状态”，页内展示状态卡片，至少显示：

- 当前模式：直连、单机或主备
- 当前活跃节点
- 每个已配置节点的健康状态（明确区分：健康 / 观察中 / 故障 / 未知）
- 是否为当前业务使用节点
- 最近探活时间（当 `state_stale === true` 时，卡片顶部必须展示醒目警告“状态已过期，请检查 football-worker 是否正常运行”，不得继续展示为正常绿灯）
- 最近一次成功延迟
- 连续失败和连续成功次数
- 最近错误摘要

仅在管理员已登录且位于“反向代理状态”Tab 时启动轮询：进入 Tab 时立即请求一次接口，之后每 15 秒轮询一次；切离该 Tab 或退出登录时立即清理定时器，未登录状态不得发起轮询。轮询失败只显示“状态获取失败”，不触发新的 B 端探活。页面不提供手动切换、强制探活或修改主节点功能。

### 10.5 测试要求

新增管理接口及告警测试，覆盖：

1. 未登录不能读取代理状态
2. 直连模式返回 `{ data: { enabled: false, mode: "direct", nodes: {}, state_stale: false, stale_after_ms: null, ... }, request_id }`
3. 单机模式（含仅配 B1 和仅配 B2 两种情况）正确显示 primary/active、health、latency，且未配置节点返回 `configured: false`
4. 主备切换后 active_node 立即变化
5. 未完成首次探活显示 `unknown`
6. 连续失败 1 次显示 `degraded`（观察中），未触发切换
7. 连续失败达到阈值（默认 2 次）显示 `unhealthy`
8. 状态文件超过 `3 * heartbeat_interval_ms` 未更新时返回 `state_stale: true`
9. 失败后保留最近一次成功 latency
10. 响应符合 `{ data, request_id }` 格式并通过 OpenAPI 契约校验，且不存在 URL、Proxy Token、数据源 Key 或 Telegram Token
11. 页面轮询不会调用 `runHeartbeatCycle()`，且切离 Tab / 退出登录后停止轮询
12. 持续故障（含主备模式下备机单独故障）按 `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS` 重复提醒，且状态变化通知与恢复通知不受冷却限制

## 11. Worktree code review 追加修复口径（已统一）

以下为 `feat/b-side-minimal-proxy` worktree 代码审查后确认的最终口径（已与前文完全对齐）：

### 11.1 健康状态枚举与状态文件默认路径（维持前文既定口径）

- **健康状态保留 4 种**：`unknown`（未知）、`healthy`（健康）、`degraded`（观察中：`1 <= consecutive_failures < FOOTBALL_PROXY_FAILOVER_THRESHOLD`）、`unhealthy`（故障：`consecutive_failures >= FOOTBALL_PROXY_FAILOVER_THRESHOLD`），与第 10.2 节一致。
- **状态文件默认路径保留 `./.runtime/proxy-router-state.json`**：生产环境在 `football.env` 中显式配置到部署共享目录（如 `<部署根目录>/shared/proxy-router-state.json`），测试必须显式传临时 `FOOTBALL_PROXY_STATE_FILE`，不得向仓库目录写入运行文件。

### 11.2 管理后台必须读取实际运行时 ProxyRouter（必改）

`GET /v1/admin/proxy-status` 不得因为未注入 `proxy_router` 而默认伪装成直连模式（`enabled: false`）。生产 API 装配时必须把同一份 VPS runtime `proxyRouter` 传给 gateway；若运行时缺少 `proxy_router`，应记录明确的配置错误日志并返回 500 内部服务错误（`INTERNAL_ERROR`），不得静默伪装成直连状态。

### 11.3 管理状态只读，不触发探活（保留）

管理接口只读取 worker 写入的状态文件或进程内最近状态，不调用 `runHeartbeatCycle()`，页面轮询也不允许触发探活。页面显示 `state_stale` 时，明确提示“状态已过期，请检查 football-worker 是否正常运行”，不自行切换节点。

### 11.4 Caddy `/healthz` 返回节点名并做一致性校验（必改）

Caddy 的 `/healthz` 响应必须包含通过环境变量注入的节点名（如 `FOOTBALL_PROXY_NODE_ID`，取值 `b1` 或 `b2`）：

```json
{"ok":true,"node":"b1"}
```

ProxyRouter 仍以 `HTTP 200`、合法 JSON 且 `body.ok === true` 作为最低健康条件；若响应中包含 `node` 字段（非 `undefined` / `null`），则必须为字符串且与当前探测的目标节点标识（`b1` / `b2`）严格一致，否则判定探活失败（记录清晰错误如 `healthz node mismatch`）。这样可以防止 DNS 或反向代理配置错误时把另一台机器误认成目标节点。

同步更新 `ops/proxy/Caddyfile` 和 `ops/proxy/README.md` 中的环境变量说明，并补充对应单测（`node` 匹配成功、`node` 不匹配失败、无 `node` 字段时仍按 `ok === true` 兼容通过）。

### 11.5 运行验证

修复完成后，必须在 worktree 内执行受影响单测、`npm run typecheck`、`npm run build`，并在最终合并前完成一次全量 `npm test` 确认全绿。

### 11.8 复审仍发现 `degraded` 未移除，当前实现与文档继续冲突

本次代理相关测试已全部通过（28 个测试），但代码复查确认 `degraded` 仍存在于以下位置：

- `src/provider/proxy-router.ts` 的状态类型、校验和状态转换
- `src/provider/proxy-router.test.ts`
- `src/api/v1/admin-proxy-status.test.ts`
- `src/api/v1/openapi.yaml`
- `admin/state.js`、`admin/app.js`、前端测试和样式

这说明测试通过只代表当前旧口径自洽，并不代表符合 v1.1 文档。必须按 11.1 和 11.7 的规定彻底删除 `degraded`，将“未达到失败阈值的单次失败”保持为 `healthy`，只更新失败计数和错误信息。完成后必须再次执行相关测试，并检查全仓库代理相关文件不得再出现该状态枚举。
