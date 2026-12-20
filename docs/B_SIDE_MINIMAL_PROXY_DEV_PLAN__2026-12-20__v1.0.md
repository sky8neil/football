# B 端极简反向代理与主备容灾开发文档 v1.0

> **文档状态**：开发定稿（所有口径已与产品方确认并统一，禁止实现时自行猜测或更改口径）  
> **创建日期**：2026-12-20  
> **适用代码基线**：`main @ b329fb5`（tag `rollback-261118`）  
> **对应需求文档**：[B_SIDE_MINIMAL_PROXY_REQUIREMENTS__2026-12-20__v1.0.md](./B_SIDE_MINIMAL_PROXY_REQUIREMENTS__2026-12-20__v1.0.md)  
> **替代说明**：本文档完全替代 `docs/OVERSEAS_PROVIDER_PROXY_GATEWAY_DEV_PLAN__v1.0.md`。

---

## 1. 架构总览与核心原则

### 1.1 系统拓扑

```mermaid
flowchart LR
  WX["微信小程序 / Admin"] -->|"HTTPS"| A_API["A 端 (大陆阿里云)<br/>football-api + PG"]
  A_W["A 端 football-worker<br/>(唯一心跳探活 + 切主备 + 告警)"] -->|"每 60s GET /healthz"| B1["B1 海外极简反代<br/>Caddy 2 (HTTPS)"]
  A_W -->|"每 60s GET /healthz"| B2["B2 海外极简反代 (可选)<br/>Caddy 2 (HTTPS)"]
  A_W -->|"读写共享状态文件"| STATE["proxy-router-state.json<br/>(原子写, 多进程共享活跃节点)"]
  A_P["A 端 football-periodic / api"] -.->|"只读当前活跃节点"| STATE
  A_W & A_P -->|"HTTPS + X-Football-Proxy-Token<br/>路由至当前活跃 B 机"| B1 & B2
  B1 & B2 -->|"/fd/* /bsd/* /5d/* /of/* /sp/* /wikidata"| UP["5 个足球 API + Wikidata"]
  B1 & B2 -->|"/tg/*"| TG["api.telegram.org"]
```

### 1.2 铁律（禁止偏离）

1. **B 端零业务**：B 端（B1 / B2）仅运行 **Caddy 2**，不安装 Node.js、不运行 `collector`/`relay`、不连 PostgreSQL、不存数据源 API Key。
2. **A 端单机化**：所有调度频率、额度扣账（`ProviderBudget`）、Key 池（`KeyPool`）、熔断、重试、分页、结算全部保留在 A 端原单机逻辑中。
3. **单一探活与告警所有权**：A 端仅允许 `football-worker` 运行心跳定时器与主备切换写入；`football-periodic` 和 `football-api` 仅**只读**共享状态文件获取当前活跃 B 节点，绝不重复探活或重复发告警。
4. **安全边界（已定口径）**：
   - **必做**：`X-Football-Proxy-Token` 强鉴权（缺失或错误一律 `403`）、转发上游前剥离该头、A/B 日志全量脱敏。
   - **不做**：不做来源 IP 白名单，不额外加复杂路径策略层（按需配置 Caddy 路由即可）。

---

## 2. 环境变量全量契约（A 端）

所有新增环境变量均写入 A 端 `ops/vps/football.env.example` 与生产 `football.env`，**不改动任何已有必填变量**。

| 环境变量名 | 必填 | 默认值 | 合法值与校验规则 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `FOOTBALL_PROXY_B1_URL` | 否 | 空（未启用） | 合法 `https://` URL，自动去除末尾 `/`（如 `https://proxy-b1.example.com`） | B1 节点基址；B1/B2 均为空时保持直连模式 |
| `FOOTBALL_PROXY_B2_URL` | 否 | 空（单机模式） | 合法 `https://` URL，自动去除末尾 `/`（如 `https://proxy-b2.example.com`） | 可选 B2 节点基址；与 B1 同时配置时启用主备模式 |
| `FOOTBALL_PROXY_PRIMARY_NODE` | 否 | `b1` | `b1` \| `b2`（忽略大小写） | 手动指定主节点；若仅配置了 B2 而未配 B1，则自动以 `b2` 为唯一主节点；若双机配置了非法值则启动报错（fail-fast） |
| `FOOTBALL_PROVIDER_PROXY_TOKEN` | 启用代理时**必填** | 空 | 长度 ≥ 16 的非空字符串（建议 `openssl rand -hex 32`） | A→B 共享鉴权 Token；配置了 B1 或 B2 时若为空则启动报错 |
| `FOOTBALL_PROXY_STATE_FILE` | 否 | `/run/football/proxy-router-state.json` | 合法本地文件路径 | A 端多进程共享主备状态文件路径；测试环境可传临时路径或禁用文件持久化 |
| `FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS` | 否 | `60000` | 整数，`5000..300000` | 心跳探活周期（默认 60 秒） |
| `FOOTBALL_PROXY_HEARTBEAT_TIMEOUT_MS` | 否 | `5000` | 整数，`1000..15000` | 单次 `/healthz` 超时时间（默认 5 秒） |
| `FOOTBALL_PROXY_FAILOVER_THRESHOLD` | 否 | `2` | 整数，`1..10` | 主机连续失败达到该次数触发切备机（**需求定死默认 `2`**） |
| `FOOTBALL_PROXY_FAILBACK_THRESHOLD` | 否 | `10` | 整数，`1..60` | 备机运行时主机连续成功达到该次数触发切回主机（**需求定死默认 `10`**） |
| `FOOTBALL_PROXY_FLAP_WINDOW_MS` | 否 | `1800000` | 整数，`60000..7200000` | 抖动统计滑动窗口（**需求定死默认 30 分钟 = `1800000` ms**） |
| `FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD` | 否 | `3` | 整数，`1..20` | 窗口内切换次数**严格大于**该值触发抖动告警（**需求定死默认 `3`，即第 4 次切换触发**） |
| `FOOTBALL_TELEGRAM_BOT_TOKEN` | 告警时必填 | 空 | 非空字符串 | Telegram Bot API Token；为空时不发 Telegram（仅写日志） |
| `FOOTBALL_TELEGRAM_CHAT_ID` | 告警时必填 | 空 | 非空字符串（个人或群组 chat_id） | Telegram 接收告警的 Chat ID |
| `FOOTBALL_TELEGRAM_FALLBACK_URL` | 否 | 空 | 合法 `https://` URL（无末尾 `/`） | 可选：独立于 B1/B2 的第三通道 Telegram 反代基址，用于双机全挂时兜底发送 |
| `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS` | 否 | `900000` | 整数，`60000..3600000` | 同类告警防刷屏冷却时长（默认 15 分钟 = `900000` ms） |

### 2.1 环境变量优先级口径（重要，防止与已有变量冲突）

仓库中 `src/provider/sources.ts` 已存在 `FOOTBALL_PROVIDER_URL_FD/BSD/5D/OF/SP`。统一优先级如下：
1. 若某数据源单独显式配置了 `FOOTBALL_PROVIDER_URL_<SOURCE>`，**仍尊重该显式覆盖**（兼容单源独立调试；但不再参与 B1/B2 自动切换，日志中 `proxy_node` 记为 `"override"`）。
2. **推荐标准生产用法**：生产环境**不配置** `FOOTBALL_PROVIDER_URL_*`，仅配置 `FOOTBALL_PROXY_B1_URL`（及可选 `FOOTBALL_PROXY_B2_URL`）、`FOOTBALL_PROXY_PRIMARY_NODE`、`FOOTBALL_PROVIDER_PROXY_TOKEN`，由 `ProxyRouter` 统一为全部 5 个数据源 + Wikidata + Telegram 动态拼接当前活跃 B 机基址：
   - `fd` → `<active_b_url>/fd`
   - `bsd` → `<active_b_url>/bsd`
   - `5d` → `<active_b_url>/5d`
   - `of` → `<active_b_url>/of`
   - `sp` → `<active_b_url>/sp`
   - `wikidata` → `<active_b_url>/wikidata`
   - `tg` → `<active_b_url>/tg`
   - `healthz` → `<node_b_url>/healthz`

---

## 3. B 端 Caddy 2 路由与部署契约

在仓库新增目录 `ops/proxy/`，包含两个文件：
- `ops/proxy/Caddyfile`
- `ops/proxy/README.md`

### 3.1 B 端环境变量文件（`/etc/football-proxy/proxy.env`）

```dotenv
# 权限必须为 600，属主 caddy:caddy（或 root:caddy 640）
FOOTBALL_PROXY_DOMAIN=proxy-b1.example.com
FOOTBALL_PROXY_NODE_NAME=b1
FOOTBALL_PROVIDER_PROXY_TOKEN=replace-with-64-hex-secret
```

### 3.2 完整 `ops/proxy/Caddyfile` 模板（B1 与 B2 共用同一模板）

```caddyfile
{
	# 仅本机暴露 Caddy admin，禁止外网访问
	admin 127.0.0.1:2019
}

{$FOOTBALL_PROXY_DOMAIN} {
	# 1. 结构化 JSON 日志 + 强制脱敏敏感请求头
	log {
		output file /var/log/caddy/football-proxy.log {
			roll_size 20mb
			roll_keep 14
			roll_keep_for 336h
		}
		format filter {
			wrap json
			fields {
				request>headers>X-Football-Proxy-Token delete
				request>headers>Authorization delete
				request>headers>X-Auth-Token delete
				request>headers>X-Api-Key delete
				request>uri query {
					replace redacted
				}
			}
		}
		level INFO
	}

	# 2. 统一共享令牌鉴权（缺失或不匹配直接 403；不做 IP 白名单）
	@unauthorized not header X-Football-Proxy-Token {$FOOTBALL_PROVIDER_PROXY_TOKEN}
	handle @unauthorized {
		respond "Forbidden" 403
	}

	# 3. 心跳探活端点（本地响应，不消耗任何上游配额）
	handle /healthz {
		header Content-Type "application/json"
		respond `{"ok":true,"node":"{$FOOTBALL_PROXY_NODE_NAME}"}` 200
	}

	# 4. Football-Data.org: /fd/* -> https://api.football-data.org/v4/*
	handle_path /fd/* {
		rewrite * /v4{path}
		reverse_proxy https://api.football-data.org {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 15s
			}
		}
	}

	# 5. BSD: /bsd/* -> https://sports.bzzoiro.com/api/v2/*
	handle_path /bsd/* {
		rewrite * /api/v2{path}
		reverse_proxy https://sports.bzzoiro.com {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 15s
			}
		}
	}

	# 6. FiveDollar: /5d/* -> https://api.5dollarfootballapi.com/v1/*
	handle_path /5d/* {
		rewrite * /v1{path}
		reverse_proxy https://api.5dollarfootballapi.com {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 15s
			}
		}
	}

	# 7. OpenFoot: /of/* -> https://openfootapi.com/v1/*
	handle_path /of/* {
		rewrite * /v1{path}
		reverse_proxy https://openfootapi.com {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 15s
			}
		}
	}

	# 8. SportAPI: /sp/* -> https://sportapi.ai/api/*
	handle_path /sp/* {
		rewrite * /api{path}
		reverse_proxy https://sportapi.ai {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 15s
			}
		}
	}

	# 9. Wikidata SPARQL: /wikidata -> https://query.wikidata.org/sparql
	handle /wikidata {
		rewrite * /sparql
		reverse_proxy https://query.wikidata.org {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 20s
			}
		}
	}

	# 10. Telegram Bot API: /tg/* -> https://api.telegram.org/*
	handle_path /tg/* {
		reverse_proxy https://api.telegram.org {
			header_up Host {upstream_hostport}
			header_up -X-Football-Proxy-Token
			transport http {
				dial_timeout 5s
				response_header_timeout 10s
			}
		}
	}

	# 11. 其余未定义路径返回 404
	handle {
		respond "Not Found" 404
	}
}
```

> **注意**：`request>uri` 仅对 `tg` 路径需防 Bot Token 落盘——由于 Telegram Bot API 路径格式为 `/tg/bot<TOKEN>/sendMessage`，**开发阶段在 Caddyfile 的 `/tg/*` 日志过滤或全局 filter 中必须同时脱敏路径中的 `/bot[^/]+/`**（使用 Caddy `format filter` 的 `request>uri regexp /bot[^/]+/ /bot<redacted>/`），确保磁盘日志绝对不出现 Telegram Bot Token 明文！

---

## 4. 核心模块一：代理路由与主备状态机（`src/provider/proxy-router.ts`）

### 4.1 精确类型与接口定义

```ts
export type ProxyNodeId = "b1" | "b2";
export type ProxyRouteTarget = "fd" | "bsd" | "5d" | "of" | "sp" | "wikidata" | "tg";

export interface ProxyNodeConfig {
  id: ProxyNodeId;
  base_url: string; // 无末尾斜杠，如 https://proxy-b1.example.com
}

export interface ProxyRouterConfig {
  enabled: boolean;
  mode: "direct" | "single" | "active_standby";
  nodes: Readonly<Partial<Record<ProxyNodeId, ProxyNodeConfig>>>;
  primary_node: ProxyNodeId | null;
  standby_node: ProxyNodeId | null;
  proxy_token: string | null;
  state_file: string | null;
  heartbeat_interval_ms: number;      // 默认 60_000
  heartbeat_timeout_ms: number;       // 默认 5_000
  failover_threshold: number;         // 默认 2
  failback_threshold: number;         // 默认 10
  flap_window_ms: number;             // 默认 1_800_000 (30min)
  flap_alert_threshold: number;       // 默认 3 (>3 即第 4 次触发)
}

export interface ProxyNodeRuntimeState {
  status: "unknown" | "healthy" | "unhealthy";
  consecutive_failures: number;
  consecutive_successes: number;
  last_checked_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
}

export interface ProxySwitchRecord {
  at_ms: number;
  at: string;
  from: ProxyNodeId;
  to: ProxyNodeId;
  reason: "primary_failover" | "primary_failback" | "standby_failover";
}

export interface ProxyPersistedState {
  version: 1;
  primary_node: ProxyNodeId;
  standby_node: ProxyNodeId | null;
  active_node: ProxyNodeId;
  nodes: Partial<Record<ProxyNodeId, ProxyNodeRuntimeState>>;
  /** 仅保留最近 flap_window_ms 内的切换记录 */
  recent_switches: ProxySwitchRecord[];
  /** 双机全挂/单机失联追踪 */
  all_down_since: string | null;
  pending_outage_summary: {
    started_at: string;
    last_error: string | null;
  } | null;
  /** 各类告警上次成功发送时间戳（用于冷却） */
  last_alert_sent_at: {
    flap?: number;
    all_down?: number;
  };
  updated_at: string;
}
```

### 4.2 状态机精确迁移规则（统一口径，零歧义）

每次 `runHeartbeatCycle()` 执行顺序**严格固定如下**：

1. **并行探活所有已配置节点**（单机模式探 1 台，主备模式并行探 `primary` 与 `standby`）：
   - 请求 `GET ${node.base_url}/healthz`，Header 携带 `X-Football-Proxy-Token: ${proxy_token}`，超时 `heartbeat_timeout_ms`（5s）。
   - **成功判定**：`res.status === 200` 且 JSON 解析后 `body?.ok === true`。
   - **节点计数更新**：
     - 若成功：`consecutive_successes += 1`，`consecutive_failures = 0`，`status = "healthy"`，`last_error = null`。
     - 若失败：`consecutive_failures += 1`，`consecutive_successes = 0`，`last_error = sanitizedError`；若 `consecutive_failures >= failover_threshold`（2 次），则置 `status = "unhealthy"`。
2. **单机模式（`mode === "single"`）判定**：
   - 无切换逻辑，`active_node` 恒为 `primary_node`。
   - 若主节点 `consecutive_failures >= failover_threshold`（2 次）：
     - 若 `all_down_since === null`，记 `all_down_since = nowIso`。
     - 触发 `ALERT-02`（受冷却控制；若发送失败则写入 `pending_outage_summary`）。
   - 若主节点恢复（本次探活成功且此前 `all_down_since !== null`）：
     - 发送恢复通知（含失联总时长），清空 `all_down_since` 与 `pending_outage_summary`。
3. **主备模式（`mode === "active_standby"`）判定**：
   - 先清理 `recent_switches` 中 `nowMs - r.at_ms > flap_window_ms`（30 分钟）的过期记录。
   - **分支 A：当前活跃节点为 `primary`**
     - 若 `primary.consecutive_failures >= failover_threshold`（2 次）：
       - 若 `standby` 本轮探活成功（`standby.status === "healthy"`）：
         - 执行切备：`active_node = standby_node`，记入 `recent_switches`（`reason: "primary_failover"`），输出 `proxy_node_switched` 日志。
       - 否则（`standby` 本轮探活也失败）：
         - 不切换，判定为**双机同时异常**（进入步骤 4）。
   - **分支 B：当前活跃节点为 `standby`**
     - 子分支 B1（**正常切回主机**）：若 `primary.consecutive_successes >= failback_threshold`（**10 次**）：
       - 执行切主：`active_node = primary_node`，记入 `recent_switches`（`reason: "primary_failback"`），输出 `proxy_node_switched` 日志。
     - 子分支 B2（**备机故障应急切回**）：若 `standby.consecutive_failures >= failover_threshold`（2 次）：
       - 若 `primary` 本轮探活成功（哪怕未满 10 次，为保业务不断流）：
         - 应急切回主机：`active_node = primary_node`，记入 `recent_switches`（`reason: "standby_failover"`），输出 `proxy_node_switched` 日志。
       - 否则（`primary` 本轮也失败）：
         - 判定为**双机同时异常**（进入步骤 4）。
4. **告警判定（每轮心跳末尾统一执行）**：
   - **抖动告警（`ALERT-01`）**：若本轮发生了切换，且 `recent_switches.length > flap_alert_threshold`（即 **30 分钟内切换次数 ≥ 4 次**）：
     - 若距离 `last_alert_sent_at.flap` 已超过 `FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS`（15 分钟），立即发送 `ALERT-01` Telegram 告警。
   - **双机同时异常告警（`ALERT-02`）**：
     - 判定条件：`primary.status === "unhealthy"` **且** `standby.status === "unhealthy"`；**或**当前活跃节点已触发 `consecutive_failures >= 2` 且另一节点本轮探活亦失败。
     - 满足时：若 `all_down_since === null` 则记 `all_down_since = nowIso`；触发 `ALERT-02`（受冷却控制；若因双机全挂导致 Telegram 外发失败，则写入 `pending_outage_summary`）。
   - **双机恢复通知**：
     - 若此前 `all_down_since !== null` 且本轮至少有一台 B 机探活成功：
       - 若当前活跃节点仍为不健康节点，立即将 `active_node` 切到本轮健康的节点。
       - 立即通过刚恢复的健康节点发送 **恢复通知**（若 `pending_outage_summary` 存在，一并附带“故障期间双机全挂未能即时推送，失联起止时间与总时长”）。
       - 清空 `all_down_since` 与 `pending_outage_summary`。
5. **原子落盘**：
   - 将最新 `ProxyPersistedState` 写入 `${state_file}.tmp.${pid}` 后 `renameSync` 覆盖 `${state_file}`（POSIX 原子替换），保证 `football-periodic` 与 `football-api` 读取时永不读到半截 JSON。

### 4.3 多进程读取策略（`football-periodic` / `football-api`）

- 非心跳进程每次调用 `router.resolveBaseUrl(target)` 时：
  - 若距离上次读取 `state_file` 超过 **3 秒**（避免单轮 tick 内高频 `stat/read`），尝试读取并校验 `state_file`：
    - 校验 `state.primary_node === config.primary_node` 且 `state.active_node` 在 `config.nodes` 中存在，才采纳其 `active_node`；否则安全回退到 `config.primary_node`。
    - 若文件不存在或损坏，安全回退到 `config.primary_node` 并记一条去重 warn 日志，不阻塞业务请求。

### 4.4 业务请求失败不直接篡改状态机（口径统一）

- 上游第三方 API 本身可能返回 `500`/`502`/`504` 或超时（这不代表 B 机挂了）。
- **明确口径**：为防止单个数据源（例如 `bsd`）上游抖动误触发全站 B1→B2 切换，**主备切换计数严格以 B 机 `/healthz` 心跳探活结果为准**，业务请求的 HTTP 异常只走原有 `ProviderRegistry` 的单源重试与单源 60s 熔断，**不直接计入 B 机切换计数**。

---

## 5. 核心模块二：Telegram Bot 告警客户端（`src/provider/telegram-alert.ts`）

### 5.1 接口定义

```ts
export type ProxyAlertKind = "proxy_flapping" | "proxy_all_down" | "proxy_recovered";

export interface TelegramAlertPayload {
  kind: ProxyAlertKind;
  environment: string;
  occurred_at: string;
  primary_node: ProxyNodeId;
  standby_node: ProxyNodeId | null;
  active_node: ProxyNodeId;
  switches_in_window: number;
  window_minutes: number;
  outage_started_at?: string | null;
  outage_duration_sec?: number | null;
  missed_initial_alert?: boolean;
  nodes: Partial<Record<ProxyNodeId, ProxyNodeRuntimeState>>;
}

export interface TelegramSendResult {
  sent: boolean;
  channel: "b1" | "b2" | "fallback_url" | "direct" | "disabled" | "failed";
  status?: number;
  error?: string;
}
```

### 5.2 发送通道优先级（解决国内 A 机无法直连 Telegram）

`sendAlert(payload)` 按顺序尝试，任一通道返回 HTTP `200` 且 `json.ok === true` 即停止：
1. 当前活跃且健康的 B 机：`${active_b_url}/tg/bot${token}/sendMessage`（带 `X-Football-Proxy-Token`）。
2. 另一台健康的 B 机（若有）：`${other_b_url}/tg/bot${token}/sendMessage`（带 `X-Football-Proxy-Token`）。
3. 若配置了 `FOOTBALL_TELEGRAM_FALLBACK_URL`：`${fallback_url}/bot${token}/sendMessage`。
4. 兜底直连：`https://api.telegram.org/bot${token}/sendMessage`（超时 5s）。
5. 全部失败：返回 `{ sent: false, channel: "failed", error }`，由调用方记录 `severity: "error"` 本地日志并挂起 `pending_outage_summary`，待恢复后补发。

### 5.3 中文消息模板（固定格式）

- **抖动告警（`proxy_flapping`）**：
  ```text
  [告警][prod] B 端代理主备高频抖动
  - 时间：2026-12-20 09:30:00 (CST)
  - 30 分钟内切换次数：4 次（阈值 > 3）
  - 配置主机：b1 | 备机：b2 | 当前活跃：b2
  - B1 状态：unhealthy（连败 2，最近错误：timeout）
  - B2 状态：healthy（连胜 15，延迟 145ms）
  ```
- **双机异常 / 单机失联（`proxy_all_down`）**：
  ```text
  [严重告警][prod] B 端海外代理全部不可用
  - 时间：2026-12-20 09:35:00 (CST)
  - 配置主机：b1 | 备机：b2 | 当前活跃：b1
  - B1 状态：unhealthy（连败 2，最近错误：HTTP 502）
  - B2 状态：unhealthy（连败 2，最近错误：connect ETIMEDOUT）
  ```
- **恢复通知（`proxy_recovered`）**：
  ```text
  [恢复][prod] B 端海外代理已恢复
  - 恢复时间：2026-12-20 09:42:00 (CST)
  - 失联时长：7 分 0 秒（起于 09:35:00 CST）
  - 当前活跃节点：b2
  - 备注：故障期间双机失联，初始告警已随本次恢复补报
  ```

---

## 6. A 端既有代码精准改造清单

严格基于 `main @ b329fb5`，共改动 **6 个源码文件** + 新增 **2 个模块文件** + 更新 **2 处运维模板**。

### 6.1 `src/provider/transport.ts`（动态基址与代理头解析）

- **改动点**：
  1. `FetchProviderHttpClientOptions` 中：
     - `baseUrl?: string` 扩展为 `baseUrl?: string | (() => string)`；
     - 新增可选 `resolveDefaultHeaders?: () => Record<string, string>`；
     - 新增可选 `onRequestComplete?: (info: { path: string; status: number | null; duration_ms: number; error_kind?: string; error?: string }) => void`。
  2. `getJsonResponseOnce` 第 143 行改为：
     ```ts
     const currentBaseUrl = typeof this.baseUrl === "function" ? this.baseUrl() : this.baseUrl;
     const url = buildRequestUrl(currentBaseUrl, path, query);
     ```
  3. `fetchResponse` 合并 headers 时按 `...this.defaultHeaders, ...this.resolveDefaultHeaders?.(), ...extraHeaders` 合并，确保只在走代理时注入 `X-Football-Proxy-Token`。
  4. **兼容性**：所有既有调用方传静态 `string` 零破坏。

### 6.2 `src/provider/bsd-adapter.ts`（修复代理模式下分页 `next` 校验）

- **根因**：第 81–92 行 `nextEventsUrl(value, baseUrl)` 检查 `url.origin !== base.origin`。当 `baseUrl` 为 `https://proxy-b1.example.com/bsd` 而 BSD 上游返回 `"next": "https://sports.bzzoiro.com/api/v2/events/?offset=200"` 时，当前代码会直接抛出 `DIAG_PROVIDER_FORMAT source_id=bsd field=next`。
- **改动口径（定死）**：
  1. 定义常量 `DEFAULT_BSD_ORIGIN = "https://sports.bzzoiro.com"`。
  2. `nextEventsUrl(value, baseUrl)` 允许 `url.origin` 为 `base.origin` **或** `DEFAULT_BSD_ORIGIN`；其他任何第三方域名继续抛出 `DIAG_PROVIDER_FORMAT source_id=bsd field=next`。
  3. 路径校验不变：仍强制匹配 `/(^|\/)events(?:\/\d+)?$/` 且拦截 `/(odds|bookmaker|bet|predict|market)/i`。
  4. **返回相对路径而非绝对 URL**（如 `events/?limit=200&offset=200` 或 `events/123/`）：
     - 好处：下一页请求传给 `FetchProviderHttpClient.getJson` 时，自动通过动态 `resolveBaseUrl()` 拼接到**当前最新活跃 B 机**！即便分页中途恰好发生了 B1→B2 切换，下一页也能无缝走 B2，既不报错也不绕过代理！

### 6.3 `src/provider/wikidata-champion-client.ts`（支持动态代理端点与鉴权头）

- **改动点**（第 35–88 行）：
  1. `WikidataChampionLookup` 新增可选字段：
     - `endpoint?: string | (() => string)`
     - `extraHeaders?: Record<string, string> | (() => Record<string, string>)`
     - `log?: (entry: Record<string, unknown>) => void`
  2. 端点校验：未传或空串回退 `https://query.wikidata.org/sparql`；传入时必须为合法 `https:` URL，去掉末尾 `/`。
  3. 请求头合并顺序：`{ ...resolvedExtraHeaders, Accept: "application/sparql-results+json", "User-Agent": USER_AGENT }`（保证不覆盖 `Accept` 和 `User-Agent`）。
  4. 输出结构化日志 `wikidata_fetch_ok` / `wikidata_fetch_error`（字段：`league_id`, `season_id`, `via_proxy`, `duration_ms`, `status`/`message`）。

### 6.4 `src/provider/registry.ts`（接入 `ProxyRouter` 与获取日志）

- **改动点**（第 265–312 行）：
  1. `ProviderRegistryOptions` 新增可选 `proxyRouter?: ProxyRouter`。
  2. 在 `constructor` 构造每个 `FetchProviderHttpClient` 时：
     - 判断该 `source` 是否使用了显式 `FOOTBALL_PROVIDER_URL_<SOURCE>` 覆盖（即 `source.base_url !== DEFAULT_OFFICIAL_BASE_URL[source.source_id]`）。
     - 若**未**显式覆盖且 `proxyRouter?.isEnabled()` 为真：
       - `baseUrl: () => proxyRouter.resolveBaseUrl(source.source_id)`
       - `resolveDefaultHeaders: () => proxyRouter.proxyHeaders()`（仅返回 `{ "X-Football-Proxy-Token": token }`）
     - 若**已**显式覆盖且同时配置了 `proxyToken`：仅当覆盖域名与默认官方域名不同时注入 `X-Football-Proxy-Token`。
     - 若直连官方源：**严禁**注入 `X-Football-Proxy-Token`。
  3. 绑定 `onRequestComplete` 输出结构化日志 `provider_http_fetch` / `provider_http_error`，附带 `source_id`、`key_id`、`via_proxy`、`proxy_node`、`status`、`duration_ms`、`error_kind`。

### 6.5 `src/runtime/application-runtime.ts`（装配 `ProxyRouter` 与 `TelegramAlertClient`）

- **改动点**（第 80–196 行）：
  1. 调用 `loadProxyRouterConfig(input.env)` 与 `loadTelegramAlertConfig(input.env)`。
  2. 创建 `telegramAlert` 与 `proxyRouter` 实例，透传给 `ProviderRegistry`。
  3. 第 164 行 `fetchWikidataChampion` 改为注入：
     ```ts
     const champion = await fetchWikidataChampion({
       league_id: leagueId,
       season_id: seasonId,
       endpoint: () => proxyRouter.isEnabled()
         ? proxyRouter.resolveBaseUrl("wikidata")
         : "https://query.wikidata.org/sparql",
       extraHeaders: () => proxyRouter.isEnabled() ? proxyRouter.proxyHeaders() : {},
       log: logger,
     });
     ```
  4. 在 `ApplicationRuntime` 返回值中暴露 `proxyRouter`（供 `worker.ts` 启动心跳循环）。

### 6.6 `src/jobs/worker.ts`（集成 60 秒单所有权心跳循环）

- **改动点**：
  1. `football-worker` 启动并完成首次 `assemble()` 后，若 `runtime.proxyRouter.isEnabled()` 为真：
     - 立即执行一次初始 `runHeartbeatCycle()`，随后按 `heartbeat_interval_ms`（默认 60s）定时循环执行（使用防重入锁 `heartbeatInFlight`，避免慢超时叠加并发）。
     - **独立于业务 tick**：即使 `worker` 处于 30 分钟空闲休眠（`idle`）期，心跳定时器仍独立每 60 秒运行，确保 B 机故障能在 2 分钟内被发现与切换。
  2. 在 `worker.stop()` 中清理心跳定时器并等待在途探活退出，做到优雅停机。
  3. `src/jobs/tick.ts`（`football-periodic`）与 `src/gateway/http.ts`（`football-api`）**严禁**启动心跳循环，仅通过 `ProxyRouter` 只读共享状态文件。

---

## 7. 日志事件与脱敏白名单契约

所有日志输出为单行 JSON，**严禁**在任何字段出现 `X-Football-Proxy-Token`、`Authorization`、`X-Auth-Token`、`X-Api-Key`、`FOOTBALL_TELEGRAM_BOT_TOKEN` 明文。

| 事件名 (`event`) | 产生模块 | 级别 | 必含字段 |
| :--- | :--- | :--- | :--- |
| `proxy_heartbeat` | `proxy-router.ts` | `info` / `warn` | `primary_node`, `standby_node`, `active_node`, `nodes`（各节点 `status`, `latency_ms`, `consecutive_failures`, `consecutive_successes`, `last_error`）, `switches_in_window`, `at` |
| `proxy_node_switched` | `proxy-router.ts` | `warn` | `from`, `to`, `reason`, `switches_in_window`, `window_minutes`, `at` |
| `proxy_alert_dispatched` | `proxy-router.ts` | `error` / `info` | `alert_kind`, `sent`, `channel`, `status`, `error`, `cooldown_skipped`, `at` |
| `provider_http_fetch` | `registry.ts` | `info` | `source_id`, `key_id`, `path`, `status`, `duration_ms`, `via_proxy`, `proxy_node` |
| `provider_http_error` | `registry.ts` | `warn` / `error` | `source_id`, `key_id`, `path`, `status`, `error_kind`, `duration_ms`, `via_proxy`, `proxy_node`, `message` |
| `wikidata_fetch_ok` / `wikidata_fetch_error` | `wikidata-champion-client.ts` | `info` / `warn` | `league_id`, `season_id`, `via_proxy`, `proxy_node`, `duration_ms`, `status`, `message` |

---

## 8. 单元测试与集成测试矩阵

所有测试必须使用注入时钟（`now`）与 Mock `fetch`，不访问公网。

| 编号 | 测试文件 | 必测场景与断言 |
| :--- | :--- | :--- |
| T01 | `src/provider/proxy-router.test.ts` | 配置校验：0 机为 `direct`；1 机为 `single`；2 机为 `active_standby`；缺 Token 启动抛错；非 `https://` 抛错 |
| T02 | `src/provider/proxy-router.test.ts` | 手动指定主机：`FOOTBALL_PROXY_PRIMARY_NODE=b2` 时初始活跃为 `b2`，`standby` 为 `b1` |
| T03 | `src/provider/proxy-router.test.ts` | 2 次失败切备：主机第 1 次失败不切换；第 2 次失败且备机健康，立即切至备机并记 `proxy_node_switched` |
| T04 | `src/provider/proxy-router.test.ts` | 10 次成功切主：备机运行中，主机连续成功 9 次不回切；第 10 次成功自动切回主机 |
| T05 | `src/provider/proxy-router.test.ts` | 切主计数中断重置：主机连续成功 9 次后第 10 次失败，计数归零，需重新连续成功 10 次才切主 |
| T06 | `src/provider/proxy-router.test.ts` | 备机运行中备机连续失败 2 次且主机健康：立即应急切回主机（`reason: "standby_failover"`） |
| T07 | `src/provider/proxy-router.test.ts` | 30 分钟抖动告警：窗口内第 1/2/3 次切换不触发 `proxy_flapping`；第 4 次切换立即触发 Telegram 告警 |
| T08 | `src/provider/proxy-router.test.ts` | 30 分钟窗口滑动过期：超过 30 分钟的旧切换自动过期，不计入抖动阈值 |
| T09 | `src/provider/proxy-router.test.ts` | 双机同时异常：主备均不可用时触发 `proxy_all_down`；若外发全部失败则写入 `pending_outage_summary` |
| T10 | `src/provider/proxy-router.test.ts` | 恢复与补报：双机失联后任一节点恢复，立即切至恢复节点并补发含失联时长和补报备注的 `proxy_recovered` |
| T11 | `src/provider/proxy-router.test.ts` | 冷却防刷屏：15 分钟冷却期内重复异常不重复发 Telegram；恢复通知不受故障冷却阻塞 |
| T12 | `src/provider/proxy-router.test.ts` | 多进程状态共享：写入 `state_file` 后，另一只读 `ProxyRouter` 实例可正确读出切换后的 `active_node`；文件损坏时安全回退 `primary_node` |
| T13 | `src/provider/telegram-alert.test.ts` | 通道回退顺序：活跃 B 机 `/tg` → 另一健康 B 机 `/tg` → `FALLBACK_URL` → 直连；错误日志严禁泄露 Bot Token |
| T14 | `src/provider/bsd-adapter.test.ts` | BSD 分页重写：代理基址下上游返回 `https://sports.bzzoiro.com/api/v2/events/?offset=200` 正常重写为相对路径继续分页；恶意域名仍抛 `DIAG_PROVIDER_FORMAT` |
| T15 | `src/provider/wikidata-champion-client.test.ts` | 动态代理端点拼接、`X-Football-Proxy-Token` 透传、不覆盖 `Accept`/`User-Agent`、非 `https://` 拒绝 |
| T16 | `src/provider/registry.test.ts` | 动态切换热生效：B1→B2 切换后下一次请求立刻发往 B2；直连模式绝不发 `X-Football-Proxy-Token`；日志无明文密钥 |
| T17 | `src/jobs/worker.test.ts` | 心跳循环在 worker `idle` 期间持续运行、防重入、且 `stop()` 时干净清理 |

### 8.1 交付验证命令

```bash
npm run typecheck
npm test -- src/provider/proxy-router.test.ts src/provider/telegram-alert.test.ts src/provider/bsd-adapter.test.ts src/provider/wikidata-champion-client.test.ts src/provider/registry.test.ts src/jobs/worker.test.ts
npm test
npm run build
```

---

## 9. 分阶段上线、联调与一键回滚手册

### 9.1 第一阶段：部署 B 端（B1 及可选 B2）

在每台 B 机执行：
1. 安装 Caddy 2，配置 DNS A 记录将 `proxy-b1.example.com`（与 `proxy-b2.example.com`）指向对应 B 机公网 IP，确保 80/443 端口可达以自动签发证书。
2. 写入 `/etc/football-proxy/proxy.env`（权限 `600`），通过 systemd drop-in 为 `caddy.service` 注入 `EnvironmentFile=/etc/football-proxy/proxy.env`。
3. 部署 `ops/proxy/Caddyfile` 到 `/etc/caddy/Caddyfile` 并校验启动：
   ```bash
   sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   sudo systemctl reload caddy
   ```
4. 在 A 机验证 B 端：
   ```bash
   # 无 Token 必须返回 403
   curl -i https://proxy-b1.example.com/healthz
   # 带正确 Token 必须返回 200 {"ok":true,"node":"b1"}
   curl -i -H "X-Football-Proxy-Token: $FOOTBALL_PROVIDER_PROXY_TOKEN" https://proxy-b1.example.com/healthz
   # 验证 Telegram 通道（测试发一条消息）
   curl -sS -H "X-Football-Proxy-Token: $FOOTBALL_PROVIDER_PROXY_TOKEN" \
     "https://proxy-b1.example.com/tg/bot${FOOTBALL_TELEGRAM_BOT_TOKEN}/getMe"
   ```

### 9.2 第二阶段：A 端灰度上线与故障演练

1. 在 A 机更新代码并构建，确保 `/run/football`（或 systemd `RuntimeDirectory=football`）对运行用户可写。
2. 在 `football.env` 配置 `FOOTBALL_PROXY_B1_URL`、`FOOTBALL_PROXY_B2_URL`、`FOOTBALL_PROXY_PRIMARY_NODE=b1`、`FOOTBALL_PROVIDER_PROXY_TOKEN`、`FOOTBALL_TELEGRAM_BOT_TOKEN`、`FOOTBALL_TELEGRAM_CHAT_ID`，重启 `football-worker`、`football-api`。
3. **联调验证**：
   - 观察 `journalctl -u football-worker -f`，确认每 60s 输出 `proxy_heartbeat` 且 6 个数据源均经 `b1` 正常返回。
   - **演练 1（切备与切主）**：临时停止 B1 的 Caddy → 约 2 分钟内（2 次心跳失败）确认日志输出 `proxy_node_switched` (`b1 -> b2`) → 重新启动 B1 的 Caddy → 约 10 分钟后（连续 10 次成功）确认自动切回 `b1`。
   - **演练 2（双机告警与恢复）**：短时同时停止 B1/B2 或临时修改 Token 验证 Telegram 告警与恢复补报。
   - **脱敏核查**：在 A 端 `journalctl` 和 B 端 `/var/log/caddy/football-proxy.log` 中 `grep` Token/Key 前缀，必须零命中。

### 9.3 一键回滚

若需回退到直连官方源：
1. 注释 A 端 `football.env` 中的 `FOOTBALL_PROXY_B1_URL`、`FOOTBALL_PROXY_B2_URL`、`FOOTBALL_PROVIDER_PROXY_TOKEN`。
2. 重启 `football-worker.service` 与 `football-api.service`。
3. 系统零数据改动立即回到直连模式。
