# 海外采集节点 B/C 部署模板

- 入口：`dist/collector/http.js`（采集）与 `dist/ops/relay.js`（反向监测 + Telegram 通知中继）。
- 两个服务独立进程、独立内存上限；不安装 PostgreSQL，不保存用户资料。
- 同一份代码同一构建号部署到 B、C；`NODE_ID` 区分 B/C，凭据按节点分别配置。
- Caddy 仅放行 A 的固定出口 IP 访问 `/readyz` 与 `/internal/v1/*`；`/healthz` 本地 200。
- 停用采集进程不影响 relay 观察服务；relay 状态只写本机原子 JSON 文件，无 SQLite。
- 环境变量：见 `collector.env.example`、`relay.env.example`；真实密钥来自受限文件，权限 600。
