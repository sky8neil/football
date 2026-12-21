# B 端极简反向代理部署说明（Caddy 2）

本目录提供海外 B 节点反向代理的最小部署配置。B 节点仅运行 Caddy 2，不运行 Node.js、不连接 PostgreSQL、不保存任何上游 API Key。

## 固定路由

| B 端路径 | 上游目标 | 说明 |
|---|---|---|
| `/healthz` | 本地响应 | 返回 HTTP 200、`Content-Type: application/json`、`{"ok":true,"node":"<b1|b2>"}` |
| `/fd/*` | `https://api.football-data.org/v4/*` | 保留 `X-Auth-Token` 等业务头 |
| `/bsd/*` | `https://sports.bzzoiro.com/api/v2/*` | 保留 `Authorization` 等业务头 |
| `/5d/*` | `https://api.5dollarfootballapi.com/v1/*` | 保留 `Authorization` 等业务头 |
| `/of/*` | `https://openfootapi.com/v1/*` | 保留 `Authorization` 等业务头 |
| `/sp/*` | `https://sportapi.ai/api/*` | 保留 `X-Api-Key`、`If-None-Match` 等业务头 |
| `/af/*` | `https://v3.football.api-sports.io/*` | 保留 `x-apisports-key` 等业务头 |
| `/wikidata` | `https://query.wikidata.org/sparql` | 保留 `Accept`、`User-Agent` 及查询参数 |
| `/tg/*` | `https://api.telegram.org/*` | 仅用于告警转发，日志自动脱敏 `/bot<TOKEN>/` |
| 其他路径 | 本地 404 | 拒绝未知路径 |

所有入口统一校验请求头 `X-Football-Proxy-Token`，缺失或错误返回 `403`。转发上游前自动删除 `X-Football-Proxy-Token`，并显式重写 `Host` 为 `{upstream_hostport}`，避免海外上游（如 Cloudflare）因 Host 不匹配返回 403/525。

## 1. B 端部署与校验

1. 安装 Caddy 2 并创建日志目录：
   ```bash
   sudo mkdir -p /var/log/caddy
   sudo chown caddy:caddy /var/log/caddy
   ```
2. 在 Caddy 环境（如 systemd `EnvironmentFile`）配置：
   ```env
   FOOTBALL_PROXY_DOMAIN=b1.example.com
   FOOTBALL_PROXY_NODE_ID=b1
   FOOTBALL_PROVIDER_PROXY_TOKEN=<至少 16 位随机密钥>
   ```
   > `FOOTBALL_PROXY_NODE_ID` 必须与 A 端配置的目标节点标识一致（`b1` 或 `b2`）。A 端 `ProxyRouter` 探活时若检测到响应体含 `node` 字段但与目标节点不一致，会判定探活失败（`healthz node mismatch`）。
3. 校验配置语法（交付前必须在装有 `caddy` 的主机执行）：
   ```bash
   FOOTBALL_PROXY_DOMAIN=b1.example.com \
   FOOTBALL_PROXY_NODE_ID=b1 \
   FOOTBALL_PROVIDER_PROXY_TOKEN=example-token-123456 \
   caddy validate --config ops/proxy/Caddyfile --adapter caddyfile
   ```
4. 启动或重载 Caddy：
   ```bash
   sudo systemctl reload caddy
   ```

## 2. 连通性与脱敏核查

1. 无 Token 或错误 Token 必须返回 403：
   ```bash
   curl -i "https://b1.example.com/healthz"
   curl -i -H "X-Football-Proxy-Token: wrong-token" "https://b1.example.com/healthz"
   ```
2. 正确 Token 必须返回 200 且响应体为 `{"ok":true,"node":"b1"}`（B2 节点返回 `"b2"`）：
   ```bash
   curl -i -H "X-Football-Proxy-Token: $FOOTBALL_PROVIDER_PROXY_TOKEN" "https://b1.example.com/healthz"
   ```
3. 未知路径必须返回 404：
   ```bash
   curl -i -H "X-Football-Proxy-Token: $FOOTBALL_PROVIDER_PROXY_TOKEN" "https://b1.example.com/unknown"
   ```
4. 检查实际访问日志 `/var/log/caddy/football-proxy.log`，用以下测试请求后确认以下内容**均不落盘**：
   - 代理 Token（`X-Football-Proxy-Token`）
   - 上游认证头（`Authorization`、`X-Auth-Token`、`X-Api-Key`、`X-Apisports-Key`）
   - Telegram Bot Token（URI 中的 `/bot<TOKEN>/` 必须显示为 `/bot[REDACTED]/`）

## 3. A 端 `football.env` 配置

```env
FOOTBALL_PROXY_B1_URL=https://b1.example.com
FOOTBALL_PROXY_B2_URL=https://b2.example.com
FOOTBALL_PROXY_PRIMARY_NODE=b1
FOOTBALL_PROVIDER_PROXY_TOKEN=<与 B 端一致，至少 16 位>
FOOTBALL_PROXY_STATE_FILE=/home/football/shared/proxy-router-state.json

# 可选心跳与切换参数（括号内为默认值）
# FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS=60000
# FOOTBALL_PROXY_HEARTBEAT_TIMEOUT_MS=5000
# FOOTBALL_PROXY_FAILOVER_THRESHOLD=2
# FOOTBALL_PROXY_FAILBACK_THRESHOLD=10
# FOOTBALL_PROXY_FLAP_WINDOW_MS=1800000
# FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD=3

# 可选 Telegram 告警（Bot Token 与 Chat ID 必须成对提供）
# FOOTBALL_TELEGRAM_BOT_TOKEN=<bot_token>
# FOOTBALL_TELEGRAM_CHAT_ID=<chat_id>
# FOOTBALL_TELEGRAM_FALLBACK_URL=https://tg-fallback.example.com  # 会拼接为 <url>/bot<TOKEN>/sendMessage
# FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS=900000
```

> 生产环境必须将 `FOOTBALL_PROXY_STATE_FILE` 指向共享目录（确保 `football-worker`、`football-api`、`football-periodic` 运行用户均有读写权限，且发版替换代码目录时不丢失）。

## 4. 回滚

如需回退至直连模式，只需在 A 端 `football.env` 中移除 `FOOTBALL_PROXY_B1_URL`、`FOOTBALL_PROXY_B2_URL` 和 `FOOTBALL_PROVIDER_PROXY_TOKEN`，重启 `football-worker`、`football-api`、`football-periodic` 即可。
