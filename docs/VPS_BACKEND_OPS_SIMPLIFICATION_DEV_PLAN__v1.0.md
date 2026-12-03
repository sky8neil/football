# VPS 后端运维精简开发文档（去 socat + `football.target` 统一管理）

- **文档版本**：v1.0
- **创建日期**：2026-12-03
- **适用范围**：`/home/football` 后端服务（VPS 自建部署）
- **状态**：待评审（仅设计文档，尚未执行变更）

---

## 1. 背景与目标

### 1.1 当前线上进程与架构现状

当前 VPS 上与小程序后端相关的 systemd 单元如下：

| 单元名称 | 类型 | 运行进程 | 监听 / 作用 | 当前内存（RSS） |
| :--- | :--- | :--- | :--- | :--- |
| `football-gateway.service` | `simple`（常驻） | `node dist/gateway/http.js` | 硬编码 `127.0.0.1:8787`，小程序 HTTP API 网关 | ~82.5 MB |
| `football-worker.service` | `simple`（常驻） | `node /home/football/dist/jobs/worker.js` | 常驻实时任务 Worker（`TimeoutStopSec=150`） | ~113.6 MB |
| `football-gateway-bridge.service` | `simple`（常驻） | `socat` | 将 Docker 网桥 `172.18.0.1:8787` 转发至 `127.0.0.1:8787`，供 Caddy 容器回源 | ~3.6 MB |
| `football-periodic.timer` / `.service` | `timer` + `oneshot` | `node dist/jobs/tick.js --mode=periodic` | 每 15 分钟错峰周期维护任务（非常驻） | 按需启动 |

### 1.2 改造目标

1. **移除 `socat` 桥接进程**：让 `football-gateway` 支持通过环境变量配置监听地址（当前宿主直接监听 `172.18.0.1:8787`），减少 1 个常驻进程与 1 跳转发，同时兼容未来迁移到非 Docker 反代环境（默认仍为 `127.0.0.1`）。
2. **引入 `football.target` 统一管理**：通过一条 `systemctl` 命令统一启停/重启全部后端单元，方便日常运维与迁移。
3. **保持核心非功能约束不变**：
   - **不合并 gateway 与 worker 进程**：保持故障隔离、独立 `MemoryMax` 限额与独立停机超时（worker `150s` 不拖慢 gateway 发布）。
   - **不破坏日志与监控**：各服务继续使用独立的 `SyslogIdentifier`（`football-gateway` / `football-worker` / `football-periodic`），现有 `journalctl` 排查与告警规则无需改动。
   - **不破坏真实客户端 IP 提取与限流**：解决去掉 `socat` 后反代来源 IP 从回环地址变为 Docker 容器网段 IP 的问题。

---

## 2. 关键风险点与设计决策

### 2.1 风险 1（高优先级）：去掉 `socat` 后限流 IP 提取失效

**原因分析**：
- 现状路径：`Caddy 容器 (172.18.0.x)` → `socat (172.18.0.1:8787)` → `Node Gateway (127.0.0.1:8787)`。
- 在 `src/gateway/http.ts` 中，`extractClientIp()` 当前仅在 `isLoopbackAddress(req.socket.remoteAddress)` 为真时，才采信 Caddy 透传的 `X-Real-Ip` / `X-Forwarded-For`。
- 去掉 `socat` 后，Caddy 容器直连 `172.18.0.1:8787`，Node 侧收到的 `remoteAddress` 将变为 `172.18.0.x`（非回环地址）。若不改造，网关将忽略 `X-Real-Ip`，把所有用户归入同一个 IP 限流桶，引发并发误限流（429）。

**设计方案**：
- 新增可选环境变量 `FOOTBALL_TRUSTED_PROXIES`（逗号分隔的 IP 或 IPv4 CIDR 列表，例如 `172.18.0.0/16`）。
- 信任规则：
  - 回环地址（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）**始终默认受信任**。
  - 若配置了 `FOOTBALL_TRUSTED_PROXIES`，命中列表中任一精确 IP 或 IPv4 CIDR（含 `::ffff:` 映射形式）的连接同样采信 `X-Real-Ip` / `X-Forwarded-For`。
  - 未配置时行为与现状 100% 一致，不放宽任何默认安全边界。

### 2.2 风险 2：监听地址选择（`172.18.0.1` vs `0.0.0.0`）

| 方案 | 暴露面 | 依赖要求 | 本机 `curl` 方式 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **绑定 `172.18.0.1`（推荐）** | 仅 Docker `skynet` 内网网桥，不暴露公网网卡 `ens160` | 需 `After=docker.service` 确保网桥已建 | `curl http://172.18.0.1:8787/health` | **采用**：最小暴露面，不依赖额外防火墙规则 |
| 绑定 `0.0.0.0` | 所有网卡（含公网 `ens160`） | 必须依赖宿主机防火墙严格封禁外网 `8787` | `curl http://127.0.0.1:8787/health` | 不采用：迁移新机时易忘配防火墙导致裸奔 |

### 2.3 风险 3：宿主机重启时的网桥就绪顺序

- `172.18.0.1` 是 Docker `skynet` 网络的网桥地址（`br-1b96b666d8f9`），宿主机重启时在 `docker.service` 就绪前可能尚未创建。
- 原 `football-gateway-bridge.service` 已配置 `After=docker.service` + `Wants=docker.service`。
- 移除 `socat` 后，需将 `After=network-online.target docker.service` 与 `Wants=network-online.target docker.service` 移入当前宿主机的 `/etc/systemd/system/football-gateway.service`（同时保留 `Restart=on-failure` + `RestartSec=3` 作为兜底）。
- 未来迁移至宿主机直装 Caddy 的机器时，去掉 `docker.service` 依赖并将 `FOOTBALL_GATEWAY_HOST` 置空或设为 `127.0.0.1` 即可。

### 2.4 风险 4：单测与仓库模板契约兼容

`scripts/vps09-templates.test.mjs` 对源码和模板有以下硬性断言，改造时必须保持兼容：
- `src/gateway/http.ts` 保留 `export const GATEWAY_LISTEN_HOST = "127.0.0.1"` 与 `export const GATEWAY_LISTEN_PORT = 8787`。
- 进程不读取通用环境变量 `PORT`（`ops/vps/football-api.service` 不含 `PORT=`）。
- `ops/vps/Caddyfile` 模板默认保持 `reverse_proxy 127.0.0.1:8787`（面向通用宿主机部署），另在注释与 `ops/vps/README.md` 说明 Docker Caddy 场景如何配置 `FOOTBALL_GATEWAY_HOST` 与 `FOOTBALL_TRUSTED_PROXIES`。

---

## 3. 详细改造设计

### 3.1 代码改动清单

#### (1) `src/gateway/config.ts`（或独立轻量解析函数）

新增两个可选配置解析函数（均不破坏现有 `GatewayRuntimeConfig` 必填项）：

1. **`parseGatewayListenHost(env)`**：
   - 读取 `env.FOOTBALL_GATEWAY_HOST`，去除首尾空白。
   - 未设置或为空时，返回默认值 `GATEWAY_LISTEN_HOST`（`"127.0.0.1"`）。
   - 做基础格式校验（合法 IPv4 / IPv6 字面量或 `"localhost"`，禁止包含空白、冒号端口拼接如 `127.0.0.1:8787` 或非法字符），非法时启动即失败并打印清晰错误日志。

2. **`parseTrustedProxies(env)`**：
   - 读取 `env.FOOTBALL_TRUSTED_PROXIES`，按逗号分割并过滤空项。
   - 支持精确 IP（IPv4/IPv6）和 IPv4 CIDR（如 `172.18.0.0/16`，前缀范围 `0..32`）。
   - 校验不合法条目（如 `172.18.0.0/99` 或非 IP 字符串），启动即报错退出（fail-fast，避免静默配置错误）。

#### (2) `src/gateway/http.ts`

1. 保留导出常量：
   ```ts
   export const GATEWAY_LISTEN_HOST = "127.0.0.1";
   export const GATEWAY_LISTEN_PORT = 8787;
   ```
2. 扩展 `extractClientIp`：
   ```ts
   export function extractClientIp(
     req: http.IncomingMessage,
     trustedProxies: ReadonlyArray<TrustedProxyRule> = [],
   ): string | undefined
   ```
   - 当 `remote` 为回环地址 **或** 命中 `trustedProxies` 时，优先返回 `x-real-ip` / `x-forwarded-for` 首个 IP；否则返回 `remote`。
   - 处理 Node.js 双栈可能出现的 `::ffff:172.18.0.18` 形式，归一化剥离 `::ffff:` 后再匹配 IPv4 规则。
3. 扩展 `startGatewayServer` 选项与监听逻辑：
   - `options` 新增可选 `host?: string`。
   - 实际监听地址：`const listenHost = options.host ?? parseGatewayListenHost(options.env ?? process.env);`
   - 启动监听：`server.listen(options.port ?? GATEWAY_LISTEN_PORT, listenHost, ...)`
   - 启动日志：`console.log(\`listening ${listenHost}:${actualPort}\`)`（便于 `journalctl` 确认实际监听地址）。
   - 请求处理时调用 `extractClientIp(req, trustedProxies)`。

#### (3) 单元测试补充

| 测试文件 | 新增用例 |
| :--- | :--- |
| `src/gateway/assemble.test.ts`（或独立 `http-transport.test.ts`） | 1. `extractClientIp` 未配 `trustedProxies` 时，仅信任回环地址（回归保护）；<br>2. 配置精确 IP（如 `172.18.0.18`）与 CIDR（如 `172.18.0.0/16`）时，正确采信 `X-Real-Ip` / `X-Forwarded-For`（含 `::ffff:172.18.0.18`）；<br>3. 非受信任公网/其他网段 IP 伪造 `X-Real-Ip` 时被忽略；<br>4. `parseGatewayListenHost` 与 `parseTrustedProxies` 默认值与非法输入 fail-fast 测试。 |
| `scripts/vps09-templates.test.mjs` | 1. 校验新增的 `ops/vps/football.target` 模板内容；<br>2. 校验 `ops/vps/football-api.service`、`football-worker.service` 包含 `PartOf=football.target` 与 `WantedBy=football.target`；<br>3. 校验 `ops/vps/football.env.example` 与 `ops/vps/README.md` 包含新环境变量与 `football.target` 说明。 |

---

### 3.2 `football.target` 统一管理设计

#### 设计原则

- **统一启停**：`systemctl start|stop|restart football.target` 可一次作用于下属全部单元。
- **故障隔离**：使用 `Wants=` + `PartOf=`（**不使用** `Requires=` 或 `BindsTo=`），确保：
  - `worker` 异常崩溃或重启时，**不会**牵连 `gateway` 重启；
  - `gateway` 单独 `systemctl restart football-gateway.service` 发布时，**不会**中断正在跑任务的 `worker`；
  - 执行 `systemctl stop/restart football.target` 时，systemd 会将 stop/restart 向下传播到所有声明了 `PartOf=football.target` 的单元。

#### 宿主机单元关系设计

1. **新增 `/etc/systemd/system/football.target`**（同时提供 `ops/vps/football.target` 模板）：
   ```ini
   [Unit]
   Description=Football Backend Services Target (gateway + worker + periodic timer)
   Documentation=https://github.com/sky8neil/football
   After=network-online.target
   Wants=football-gateway.service football-worker.service football-periodic.timer

   [Install]
   WantedBy=multi-user.target
   ```
   > 注：仓库模板 `ops/vps/football.target` 中服务名为 `football-api.service`（与 `ops/vps/football-api.service` 保持一致），当前宿主机安装时对应已有的 `football-gateway.service`。

2. **更新宿主机 `/etc/systemd/system/football-gateway.service`**：
   - `[Unit]` 段增加：
     ```ini
     After=network-online.target docker.service
     Wants=network-online.target docker.service
     PartOf=football.target
     ```
   - `[Install]` 段改为：
     ```ini
     WantedBy=multi-user.target football.target
     ```
   - 其他加固项（`MemoryMax=512M`、`NoNewPrivileges=yes`、`ProtectSystem=full`、`SyslogIdentifier=football-gateway` 等）**保持不变**。

3. **更新宿主机 `/etc/systemd/system/football-worker.service`**：
   - `[Unit]` 段增加：
     ```ini
     PartOf=football.target
     ```
   - `[Install]` 段改为：
     ```ini
     WantedBy=multi-user.target football.target
     ```
   - `TimeoutStopSec=150`、`MemoryMax=256M`、`FOOTBALL_PG_POOL_MAX=2`、`SyslogIdentifier=football-worker` 等**保持不变**。

4. **更新宿主机 `/etc/systemd/system/football-periodic.timer`**：
   - `[Unit]` 段增加：
     ```ini
     PartOf=football.target
     ```
   - `[Install]` 段改为：
     ```ini
     WantedBy=timers.target football.target
     ```

5. **环境配置文件 `/etc/football/gateway.env`**：
   新增两行配置（不改任何已有密钥与数据库配置）：
   ```ini
   FOOTBALL_GATEWAY_HOST=172.18.0.1
   FOOTBALL_TRUSTED_PROXIES=172.18.0.0/16
   ```

6. **Caddy 配置**：
   - 线上 Caddyfile 已经指向 `reverse_proxy 172.18.0.1:8787` 且已透传 `header_up X-Real-Ip {remote_host}`，**业务转发配置无需改动**。
   - 仅建议同步更新第 157 行注释（去掉 `socat 桥接` 描述）。

---

## 4. 实施步骤（待批准后执行）

### 阶段 A：代码与模板开发（不影响线上）

1. 修改 `src/gateway/config.ts` 与 `src/gateway/http.ts`，支持 `FOOTBALL_GATEWAY_HOST` 和 `FOOTBALL_TRUSTED_PROXIES`。
2. 补充单元测试并执行全量测试与类型检查：
   ```bash
   npm run typecheck
   npm test
   npm run build
   ```
3. 更新仓库模板与文档：
   - 新增 `ops/vps/football.target`
   - 更新 `ops/vps/football-api.service`、`ops/vps/football-worker.service`、`ops/vps/football-periodic.timer`
   - 更新 `ops/vps/football.env.example`、`ops/vps/README.md`、`scripts/vps09-templates.test.mjs`
4. 校验模板语法：
   ```bash
   systemd-analyze verify ops/vps/football.target ops/vps/football-api.service ops/vps/football-worker.service
   ```

### 阶段 B：宿主机切换（预计中断 < 3 秒）

> **关键顺序**：必须先停掉 `socat`（释放 `172.18.0.1:8787` 端口），再重启 `football-gateway.service`，否则 Node 绑定 `172.18.0.1:8787` 会报 `EADDRINUSE`。

1. 在 `/etc/football/gateway.env` 中追加：
   ```ini
   FOOTBALL_GATEWAY_HOST=172.18.0.1
   FOOTBALL_TRUSTED_PROXIES=172.18.0.0/16
   ```
2. 创建 `/etc/systemd/system/football.target`，并更新 `football-gateway.service`、`football-worker.service`、`football-periodic.timer` 的 `PartOf` / `After` / `Install` 配置。
3. 重新加载 systemd 配置：
   ```bash
   systemctl daemon-reload
   ```
4. 停用并禁用 `socat` 桥接服务，随即重启网关并启用 target：
   ```bash
   systemctl disable --now football-gateway-bridge.service
   systemctl restart football-gateway.service
   systemctl enable --now football.target
   ```
5. （可选，稳定运行数日后）删除已停用的 `/etc/systemd/system/football-gateway-bridge.service` 文件并执行 `systemctl daemon-reload`。

---

## 5. 验收检查清单

| 序号 | 检查项 | 验收命令 / 方法 | 预期结果 |
| :--- | :--- | :--- | :--- |
| 1 | `socat` 进程已消失 | `ps aux \| grep socat` | 无 `8787` 相关 `socat` 进程 |
| 2 | 端口监听准确且未暴露公网 | `ss -tlnp \| grep 8787` | 仅监听 `172.18.0.1:8787`，进程为 `node`；无 `0.0.0.0:8787` 或公网 IP |
| 3 | 启动日志确认监听地址 | `journalctl -u football-gateway -n 20` | 出现 `listening 172.18.0.1:8787` |
| 4 | 直连健康检查通过 | `curl -i http://172.18.0.1:8787/health` | 返回 `200 OK` |
| 5 | 经 Caddy 外部域名访问正常 | `curl -i https://football.803866.xyz/v1/leagues/status` | 返回 `200 OK`，且 `/health` 仍被 Caddy 返回 `404` |
| 6 | 真实客户端 IP 透传生效 | 携带不同 `X-Real-Ip` 从可信代理发起测试或观察限流行为 | `extractClientIp` 正确识别真实客户端 IP，非固定 `172.18.0.18` |
| 7 | `football.target` 统一管理生效 | `systemctl list-dependencies football.target` | 列出 `football-gateway.service`、`football-worker.service`、`football-periodic.timer` |
| 8 | 独立启停互不影响 | `systemctl restart football-gateway.service` 后检查 worker PID | `football-worker.service` PID 与运行时间保持不变 |
| 9 | 独立日志流保持不变 | `journalctl -u football-gateway -n 5` 与 `journalctl -u football-worker -n 5` | 日志仍分别归属各自单元，互不混杂 |

---

## 6. 回滚方案（< 1 分钟）

若切换后发现任何异常，按以下步骤立即回滚：

1. 从 `/etc/football/gateway.env` 注释或删除 `FOOTBALL_GATEWAY_HOST` 与 `FOOTBALL_TRUSTED_PROXIES`。
2. 重启网关（恢复监听 `127.0.0.1:8787`）并重新拉起 `socat`：
   ```bash
   systemctl restart football-gateway.service
   systemctl enable --now football-gateway-bridge.service
   ```
3. 验证 `ss -tlnp | grep 8787` 恢复为 `127.0.0.1:8787 (node)` + `172.18.0.1:8787 (socat)`，并通过 `https://football.803866.xyz/v1/leagues/status` 确认恢复。

---

## 7. 日常运维常用命令速查（改造后）

```bash
# 查看全部后端单元状态
systemctl status football.target football-gateway football-worker football-periodic.timer

# 统一重启全部后端服务（注意：worker 优雅停机最长等待 150s）
systemctl restart football.target

# 仅重启 API 网关（日常发版推荐，不打断 worker）
systemctl restart football-gateway.service

# 分别查看实时日志
journalctl -u football-gateway -f
journalctl -u football-worker -f

# 聚合查看全部 football 日志
journalctl -u 'football-*' -f
```

---

## 8. 进程落盘日志与 20MB / 按日切割方案

### 8.1 需求背景

实测 `football-worker` 24 小时日志量约 **54 MB**（约 2.3 MB/小时）。若仅依赖系统每天一次的 `logrotate.timer`，单文件在日内会远超 20 MB。因此采用「systemd 直接追加落盘 + 独立每小时触发 `logrotate`」的方案：

### 8.2 核心配置

1. **systemd 落盘目录与输出重定向**：
   - 在 `football-gateway.service`、`football-worker.service`、`football-periodic.service` 中配置：
     - `LogsDirectory=football`（自动确保 `/var/log/football` 归属 `football:football`）
     - `StandardOutput=append:/var/log/football/<name>.log`
     - `StandardError=append:/var/log/football/<name>.log`
   - 三个服务的日志文件分别为：`gateway.log`、`worker.log`、`periodic.log`。

2. **独立切割配置 `/etc/football/logrotate.conf`（模板见 `ops/vps/football.logrotate`）**：
   ```conf
   /var/log/football/*.log {
       daily
       maxsize 20M
       dateext
       dateformat -%Y%m%d-%H%M%S
       rotate 30
       compress
       delaycompress
       missingok
       notifempty
       copytruncate
       su root root
   }
   ```
   - `daily` + `maxsize 20M`：达到 20 MB 或跨日即触发切割。
   - `dateext` + `dateformat -%Y%m%d-%H%M%S`：按日期时间命名归档（避免同日多次达到 20 MB 时文件名冲突）。
   - `copytruncate`：无需重启或向 Node 进程发送信号即可安全截断续写。
   - `rotate 30` + `compress` + `delaycompress`：保留最近 30 份历史归档并压缩旧文件。

3. **每小时调度 `/etc/cron.hourly/football-logrotate`**：
   - 使用独立状态文件 `/var/lib/logrotate/football.status`，避免与系统每日 `logrotate.timer` 竞争状态文件：
     ```sh
     #!/bin/sh
     exec /usr/sbin/logrotate -s /var/lib/logrotate/football.status /etc/football/logrotate.conf
     ```
