# 海外数据源 HTTPS 边缘反代网关（方案 1）开发与部署文档 v1.0

> **文档状态**：待开发（设计定稿）  
> **适用范围**：中国大陆服务器 A（业务主服）+ 德国服务器 B（海外数据源反代节点）  
> **核心目标**：以最小代码改动、最低系统资源占用、零数据脑裂风险，将所有海外足球数据 API 与 Wikidata 冠军提取请求经由德国服务器 B 代理转发，并补齐完整的获取日志、报错日志、转发日志与 A/B 心跳监控。

---

## 1. 背景与架构总览

### 1.1 现状与拆分边界

当前项目采用 **Node.js (>=18) + TypeScript + PostgreSQL**，单机部署包含 3 个核心角色：
- `football-api.service`（`src/gateway/http.ts`）：微信小程序与 `/admin/` 管理后台 HTTP 网关，仅依赖本地 PG 与微信接口（`api.weixin.qq.com`）。
- `football-worker.service`（`src/jobs/worker.ts`）：常驻实时调度器，最高每分钟 1 次执行赛程/比分同步与自动结算。
- `football-periodic.timer`（`src/jobs/tick.ts --mode=periodic`）：每 15 分钟执行周期对账、排行榜快照、周等级评估与赛季冠军维护。

本方案采用 **“业务全量留 A，海外外链走 B 反代”** 架构：

```mermaid
flowchart LR
  WX["微信小程序 / Admin"] -->|"HTTPS"| A_Caddy["服务器 A (大陆)<br/>Caddy + API + Worker + PG"]
  A_Caddy -->|"微信登录<br/>api.weixin.qq.com"| WXAPI["微信服务器"]
  A_Caddy -->|"HTTPS + X-Football-Proxy-Token<br/>(RTT < 200ms)"| B_Caddy["服务器 B (德国)<br/>Caddy 2 边缘反代网关"]
  B_Caddy -->|"/fd/*"| FD["api.football-data.org"]
  B_Caddy -->|"/bsd/*"| BSD["sports.bzzoiro.com"]
  B_Caddy -->|"/5d/*"| D5["api.5dollarfootballapi.com"]
  B_Caddy -->|"/of/*"| OF["openfootapi.com"]
  B_Caddy -->|"/sp/*"| SP["sportapi.ai"]
  B_Caddy -->|"/wikidata"| WD["query.wikidata.org/sparql"]
  A_Caddy -.->|"每 60s 心跳探活<br/>GET /healthz"| B_Caddy
```

### 1.2 为什么此方案改动最小、最稳

1. **单一数据源**：PostgreSQL 仅部署在服务器 A，现有结算幂等、预测提交、`provider_usage` 额度控制、`key_pool` 冷却状态与 `/admin/` 管理后台无需任何表结构或同步逻辑改造。
2. **代码已预留入口**：`src/provider/sources.ts` 已为全部 5 个足球数据 API 预留了 `FOOTBALL_PROVIDER_URL_*` 环境变量覆盖机制。
3. **B 端极简无状态**：德国服务器 B 只需运行一个 Caddy 2 进程（内存占用约 20–40MB），无需安装 PostgreSQL、Redis 或 Node.js。

---

## 2. 路由映射与安全契约

假设德国服务器 B 绑定独立域名 `https://proxy.example.com`（请替换为实际域名）。

### 2.1 路径路由表

| 数据源 | A 端环境变量 | A 端配置值 | B 端反代上游地址 | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| `fd` | `FOOTBALL_PROVIDER_URL_FD` | `https://proxy.example.com/fd` | `https://api.football-data.org/v4` | 需移除 `/fd` 前缀后拼接 `/v4` |
| `bsd` | `FOOTBALL_PROVIDER_URL_BSD` | `https://proxy.example.com/bsd` | `https://sports.bzzoiro.com/api/v2` | 需修复分页 `next` URL 域名重写（见 §3.3） |
| `5d` | `FOOTBALL_PROVIDER_URL_5D` | `https://proxy.example.com/5d` | `https://api.5dollarfootballapi.com/v1` | 需移除 `/5d` 前缀后拼接 `/v1` |
| `of` | `FOOTBALL_PROVIDER_URL_OF` | `https://proxy.example.com/of` | `https://openfootapi.com/v1` | 需移除 `/of` 前缀后拼接 `/v1` |
| `sp` | `FOOTBALL_PROVIDER_URL_SP` | `https://proxy.example.com/sp` | `https://sportapi.ai/api` | 需透传 `If-None-Match` 与响应 `ETag` |
| `wikidata` | `FOOTBALL_WIKIDATA_SPARQL_URL` | `https://proxy.example.com/wikidata` | `https://query.wikidata.org/sparql` | 新增环境变量（见 §3.1） |
| 心跳探活 | `FOOTBALL_PROXY_HEARTBEAT_URL` | `https://proxy.example.com/healthz` | B 端 Caddy 本地直接返回 `200` | 不触发任何上游 API，不耗配额 |

### 2.2 鉴权与防盗刷契约

1. **共享令牌校验**：
   - A 端配置 `FOOTBALL_PROVIDER_PROXY_TOKEN`（至少 32 位高熵随机字符串，如 `openssl rand -hex 32`）。
   - A 端发往上述 6 个数据源及 `/healthz` 的所有请求统一携带 HTTP Header：`X-Football-Proxy-Token: <token>`。
   - B 端 Caddy 对所有路径强校验 `X-Football-Proxy-Token`，缺失或不匹配直接返回 `403 Forbidden`（禁止成为开放代理）。
2. **向上游剥离内部令牌**：
   - B 端向外部 API / Wikidata 转发前必须执行 `header_up -X-Football-Proxy-Token`，确保内部令牌绝不泄漏给第三方服务或触发上游 WAF。
3. **可选 IP 白名单双重防护**：
   - 在 B 端 Caddy 或防火墙（`ufw` / 安全组）仅放行服务器 A 的公网出口 IP 访问 443 端口（ACME 证书续期期间 80 端口按需放行或使用 DNS-01 挑战）。
4. **敏感信息脱敏**：
   - A 端日志和 B 端 Caddy 日志严禁记录 `X-Football-Proxy-Token`、`Authorization`、`X-Auth-Token`、`X-Api-Key`。

---

## 3. 代码改造清单（服务器 A 业务代码）

本次开发仅涉及 **4 处小范围精准改动**，不改变数据库 Schema、API 合同与小程序端代码。

### 3.1 Wikidata 端点与代理鉴权头支持

- **涉及文件**：
  - `src/provider/wikidata-champion-client.ts`
  - `src/runtime/application-runtime.ts`
- **改动内容**：
  1. 在 `WikidataChampionLookup` 接口新增可选字段：
     ```ts
     export interface WikidataChampionLookup {
       league_id: string;
       season_id: string;
       endpoint?: string;
       extraHeaders?: Record<string, string>;
       fetchImpl?: typeof fetch;
       timeoutMs?: number;
     }
     ```
  2. `fetchWikidataChampion` 中使用 `resolveWikidataEndpoint(lookup.endpoint)`：
     - 未传或为空时回退至默认 `https://query.wikidata.org/sparql`。
     - 传入时校验必须为合法 `https:` URL（与 `sources.ts` 中 `providerBaseUrl` 一致），并去除末尾多余 `/` 避免拼接错误。
  3. `fetchResponse` 合并 `lookup.extraHeaders`（注意不覆盖内置的 `Accept: application/sparql-results+json` 与 `User-Agent`）。
  4. 在 `src/runtime/application-runtime.ts` 调用 `fetchWikidataChampion` 处注入环境变量：
     - `endpoint`: `input.env.FOOTBALL_WIKIDATA_SPARQL_URL?.trim() || undefined`
     - `extraHeaders`: 当 `input.env.FOOTBALL_PROVIDER_PROXY_TOKEN?.trim()` 非空时注入 `{ "X-Football-Proxy-Token": token }`。
  5. 为 Wikidata 请求补充结构化日志（成功 `wikidata_fetch_ok` 与失败 `wikidata_fetch_error`，记录 `league_id`、`season_id`、`duration_ms`、`via_proxy`、`status`/`message`）。

### 3.2 足球数据 Provider 透传代理鉴权头

- **涉及文件**：
  - `src/provider/registry.ts`
  - `src/runtime/application-runtime.ts`
- **改动内容**：
  1. `FetchProviderHttpClient`（`src/provider/transport.ts`）**已原生支持 `defaultHeaders`**，无需改传输层结构。
  2. 在 `ProviderRegistryOptions` 中新增可选字段 `proxyToken?: string`（或 `defaultHeaders?: Record<string, string>`）。
  3. 在 `ProviderRegistry` 构造 `FetchProviderHttpClient` 时（`src/provider/registry.ts` 约第 246 行），若配置了 `proxyToken`，传入：
     ```ts
     defaultHeaders: proxyToken ? { "X-Football-Proxy-Token": proxyToken } : undefined,
     ```
     > **安全边界建议**：仅当 `source.base_url` 与默认官方域名不同（即确实启用了 `FOOTBALL_PROVIDER_URL_*` 代理）时才注入 `X-Football-Proxy-Token`，防止混用直连与代理时把令牌发给第三方官方接口。
  4. 在 `src/runtime/application-runtime.ts` 创建 `ProviderRegistry` 时传入 `proxyToken: input.env.FOOTBALL_PROVIDER_PROXY_TOKEN?.trim() || undefined`。

### 3.3 修复 BSD 分页 `next` URL 跨代理域名校验问题（关键避坑）

- **问题根因**：
  - `src/provider/bsd-adapter.ts` 第 80–91 行的 `nextEventsUrl(value, baseUrl)` 会检查 `url.origin !== base.origin`。
  - 当 `FOOTBALL_PROVIDER_URL_BSD=https://proxy.example.com/bsd` 时，BSD 上游返回的 JSON 分页字段 `"next"` 仍为上游绝对地址 `https://sports.bzzoiro.com/api/v2/events/?limit=200&offset=200...`。
  - 现有逻辑会因 `origin` 不一致直接抛出 `DIAG_PROVIDER_FORMAT source_id=bsd field=next`，导致第 2 页拉取全部失败。
- **涉及文件**：
  - `src/provider/bsd-adapter.ts`
- **改动内容**：
  1. 修改 `nextEventsUrl(value: string, baseUrl: string)`：
     - 允许 `url.origin` 等于 `base.origin` **或** `new URL(DEFAULT_BSD_BASE_URL).origin`。
     - 校验 `url.pathname` 仍严格符合 `/(^|\/)events(?:\/\d+)?$/` 且不含黑名单关键字（`odds|bookmaker|bet|predict|market`）。
     - 若 `url.origin` 是上游官方域名而 `base.origin` 是代理域名，将 `next` 重写为基于 `baseUrl` 的代理地址（保留 `events/` 相对子路径与全部 `url.search` 查询参数），确保第 2 页及后续分页全部继续走德国服务器 B，既不报错也不绕过代理。
  2. 同步补充单元测试（`src/provider/bsd-adapter.test.ts`）覆盖代理域名分页重写与恶意第三方域名拦截。

### 3.4 Provider 传输层获取日志与 A → B 心跳探活

- **涉及文件**：
  - `src/provider/transport.ts`（或 `src/provider/registry.ts`）
  - `src/jobs/worker.ts`（或新增独立脚本 `src/jobs/proxy-heartbeat.ts` + systemd timer）
- **改动内容**：
  1. **获取/报错日志增强**：
     - 在 `ProviderRegistry` 的 `PooledProviderHttpClient`（或 `FetchProviderHttpClient` 回调）中，为每次请求记录结构化 JSON 日志：
       - 成功：`event: "provider_http_fetch"`，包含 `source_id`、`key_id`、`path`（不含敏感 query）、`status`、`duration_ms`、`via_proxy`、`rate_limit_remaining`。
       - 失败：`event: "provider_http_error"`，包含 `source_id`、`key_id`、`status`、`error_kind`（`quota_429` / `http_5xx` / `http_4xx` / `timeout` / `network` / `data`）、`duration_ms`、`via_proxy`、`message`（确保不含 API Key 与 Proxy Token）。
  2. **A → B 心跳探活（推荐独立轻量定时或集成在 `worker.ts`）**：
     - 当配置了 `FOOTBALL_PROXY_HEARTBEAT_URL`（如 `https://proxy.example.com/healthz`）时，每 60 秒发起一次 `GET` 请求（携带 `X-Football-Proxy-Token`，超时 `5000ms`）：
       - 正常输出：`{ "event": "proxy_heartbeat", "ok": true, "status": 200, "latency_ms": 142, "consecutive_failures": 0, "at": "..." }`
       - 异常输出：`{ "event": "proxy_heartbeat_error", "ok": false, "status": 502, "latency_ms": 5001, "consecutive_failures": 3, "error": "...", "at": "..." }`
     - 若 `consecutive_failures >= 3`，输出 `severity: "error"`，便于告警脚本或日志采集器触发通知。

---

## 4. 服务器 B（德国）部署配置方案

在仓库 `ops/proxy/` 目录下新增以下模板文件（与现有 `ops/vps/` 风格一致）：
- `ops/proxy/Caddyfile`
- `ops/proxy/README.md`

### 4.1 B 端 Caddyfile 设计模板

```caddyfile
# 德国服务器 B 边缘反代网关配置模板
# 替换 proxy.example.com 与环境变量 PROXY_AUTH_TOKEN（通过 systemd EnvironmentFile 注入）

{
	# 关闭管理接口外网暴露
	admin 127.0.0.1:2019
}

proxy.example.com {
	# 1. 结构化 JSON 访问与错误日志（含内置按大小滚动切割）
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
			}
		}
		level INFO
	}

	# 2. 强校验共享代理令牌（严禁成为开放代理）
	@unauthorized not header X-Football-Proxy-Token {$FOOTBALL_PROVIDER_PROXY_TOKEN}
	handle @unauthorized {
		respond "Forbidden" 403
	}

	# 3. A -> B 专属心跳探活端点（不请求外部上游，零配额消耗）
	handle /healthz {
		header Content-Type "application/json"
		respond `{"ok":true,"node":"de-proxy"}` 200
	}

	# 4. Football-Data.org (/fd/* -> https://api.football-data.org/v4/*)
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

	# 5. BSD (/bsd/* -> https://sports.bzzoiro.com/api/v2/*)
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

	# 6. FiveDollar (/5d/* -> https://api.5dollarfootballapi.com/v1/*)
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

	# 7. OpenFoot (/of/* -> https://openfootapi.com/v1/*)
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

	# 8. SportAPI (/sp/* -> https://sportapi.ai/api/*)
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

	# 9. Wikidata SPARQL (/wikidata -> https://query.wikidata.org/sparql)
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

	# 10. 其他未知路径全部拒绝
	handle {
		respond "Not Found" 404
	}
}
```

### 4.2 A 端环境变量新增项（更新 `ops/vps/football.env.example`）

```dotenv
# === 海外代理网关配置（德国服务器 B）===
# 留空则直连官方源；启用时全部指向 B 端域名并配置共享令牌
# FOOTBALL_PROVIDER_PROXY_TOKEN=replace-with-64-hex-secret
# FOOTBALL_PROXY_HEARTBEAT_URL=https://proxy.example.com/healthz
# FOOTBALL_PROVIDER_URL_FD=https://proxy.example.com/fd
# FOOTBALL_PROVIDER_URL_BSD=https://proxy.example.com/bsd
# FOOTBALL_PROVIDER_URL_5D=https://proxy.example.com/5d
# FOOTBALL_PROVIDER_URL_OF=https://proxy.example.com/of
# FOOTBALL_PROVIDER_URL_SP=https://proxy.example.com/sp
# FOOTBALL_WIKIDATA_SPARQL_URL=https://proxy.example.com/wikidata
```

---

## 5. 日志体系与监控告警设计

对应需求中的 **获取日志、转发日志、报错日志、心跳日志**，全部统一为 JSON 行日志，零额外重型依赖：

| 日志类型 | 产生节点 | 日志位置 / Event 名称 | 关键字段 |
| :--- | :--- | :--- | :--- |
| **业务获取日志** | 服务器 A | `provider_http_fetch` / `wikidata_fetch_ok` | `source_id`, `path`, `status`, `duration_ms`, `via_proxy`, `rate_limit_remaining` |
| **边缘转发日志** | 服务器 B | `/var/log/caddy/football-proxy.log` | `request.uri`, `status`, `duration`, `size`, `resp_headers`（已脱敏鉴权头） |
| **报错日志** | A + B | A: `provider_http_error` / `wikidata_fetch_error` / `jobs_tick_due_match_errors`<br/>B: Caddy `status >= 400` / `level: error` | `source_id`, `status`, `error_kind`, `duration_ms`, `message` |
| **心跳日志** | 服务器 A | `proxy_heartbeat` / `proxy_heartbeat_error` + 已有 `jobs_worker_heartbeat` | `ok`, `status`, `latency_ms`, `consecutive_failures`, `at` |

### 5.1 推荐轻量开源告警（可选）

- 在服务器 A 上通过 Docker 部署 **Uptime Kuma**（内存 ~80MB），配置一条每 60 秒带 `X-Football-Proxy-Token` 请求 `https://proxy.example.com/healthz` 的 HTTPS 监控项，连续 2 次失败即通过微信/飞书/邮件推送告警。
- 若需集中检索 A/B 两端 JSON 日志，后续可无侵入叠加 **Promtail + Grafana Loki**（仅读取现有 JSON 日志文件，无需改代码）。

---

## 6. 测试与验收清单

### 6.1 单元测试（本地 `npm test`）

1. `src/provider/wikidata-champion-client.test.ts`：
   - 验证默认端点为 `https://query.wikidata.org/sparql`。
   - 验证自定义 `endpoint` 为 `https://proxy.example.com/wikidata` 时正确拼接 `?format=json&query=...`。
   - 验证非 `https://` 端点抛出 `ProviderDataError`。
   - 验证 `extraHeaders`（如 `X-Football-Proxy-Token`）被正确发送且不覆盖 `Accept` / `User-Agent`。
2. `src/provider/bsd-adapter.test.ts`：
   - 验证 `baseUrl` 为 `https://proxy.example.com/bsd` 时，上游返回 `"next": "https://sports.bzzoiro.com/api/v2/events/?offset=200"` 被安全重写为 `https://proxy.example.com/bsd/events/?offset=200`。
   - 验证恶意第三方域名（如 `https://evil.example.com/events/`）仍被拒绝并抛出 `DIAG_PROVIDER_FORMAT`。
3. `src/provider/registry.test.ts`：
   - 验证启用代理域名 + `proxyToken` 时请求携带 `X-Football-Proxy-Token`。
   - 验证未启用代理（直连官方 `base_url`）时**不**携带 `X-Football-Proxy-Token`。
   - 验证输出 `provider_http_fetch` 与 `provider_http_error` 结构化日志，且日志中不包含 API Key 与 Proxy Token。
4. 心跳模块测试：
   - 验证 200 正常记录 `proxy_heartbeat` 与耗时；超时/非 200 递增 `consecutive_failures` 并输出 `proxy_heartbeat_error`。

### 6.2 线上联调与验收步骤

1. **B 端配置校验**：
   ```bash
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   ```
2. **安全拦截验证（必须通过）**：
   - 不带 Token 请求 `curl -i https://proxy.example.com/healthz` → 返回 `403`。
   - 带正确 Token 请求 `curl -i -H "X-Football-Proxy-Token: <token>" https://proxy.example.com/healthz` → 返回 `200` 及 `{"ok":true,"node":"de-proxy"}`。
   - 请求未知路径 `/unknown`（即使带 Token）→ 返回 `404`。
3. **6 个上游链路验证**：
   - 在服务器 A 上通过 `curl` 或运行 `node dist/jobs/tick.js --dry-run` 及单次真实同步，验证 `fd`/`bsd`/`5d`/`of`/`sp`/`wikidata` 均经 B 正常返回 200（`sp` 的 304 ETag 正常命中），且 BSD 多页拉取不报 `field=next` 错误。
4. **日志脱敏核查**：
   - 检查 B 端 `/var/log/caddy/football-proxy.log` 与 A 端 `journalctl -u football-worker`，确认无任何 `X-Football-Proxy-Token`、`Authorization`、`X-Auth-Token`、`X-Api-Key` 明文出现。
5. **一键回滚验证**：
   - 注释 A 端 `.env` 中的 `FOOTBALL_PROVIDER_URL_*`、`FOOTBALL_WIKIDATA_SPARQL_URL`、`FOOTBALL_PROVIDER_PROXY_TOKEN` 并重启 `football-worker.service`，服务可立即无损回退至直连模式。
