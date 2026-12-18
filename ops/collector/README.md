# 海外采集节点 B/C 部署模板

- 入口：`dist/collector/http.js`（采集）与 `dist/ops/relay.js`（反向监测 + Telegram 通知中继）。
- 两个服务独立进程、独立内存上限；不安装 PostgreSQL，不保存用户资料。
- 同一份代码同一构建号部署到 B、C；`NODE_ID` 区分 B/C，凭据按节点分别配置。
- Caddy 仅放行 A 的固定出口 IP 访问 `/readyz` 与 `/internal/v1/*`；`/healthz` 本地 200。
- 停用采集进程不影响 relay 观察服务；relay 状态只写本机原子 JSON 文件，无 SQLite。

## 统一启停

运维只管理统一入口 `football.target`，它会同时拉起 `football-collector.service` 与 `football-relay.service`。两个子服务都带 `PartOf=football.target`，不再各自挂到 `multi-user.target`；仅启用统一入口，旧的服务自启链接必须清除。

| 操作 | B 上的管理命令 |
|---|---|
| 开机自动启动并立即启动 | `systemctl enable --now football.target` |
| 启动 | `systemctl start football.target` |
| 停止 | `systemctl stop football.target` |
| 重启 | `systemctl restart football.target` |
| 查看两项实际状态 | `systemctl status football-collector.service football-relay.service` |

统一停止会同时暂停 B 对 A 的监测；计划维护前先通知值班人。正常停止时采集服务先停止接收新请求并等待在途工作（上限 30 秒），中继先停止调度探测、等待在途探测并保存状态文件（上限 20 秒），写入停止事件并刷新日志；未完成压缩留待下次启动恢复。单个子进程崩溃只由自身 `Restart=on-failure` 重启（正常停止退出 0，不会被自动重启）。

统一启动前必须备齐两份业务环境配置、共享日志配置、日志目录、中继状态目录、A 的就绪检查地址及令牌。预上线先用可达的 A 测试入口和彩排通知渠道。

## 共享日志

两个服务共同读取 `/etc/football/logging.env`（模板 `logging.env.example`）：

- `FOOTBALL_LOG_LEVEL` 只能是 `info` 或 `debug`，缺省 `info`；非法值回退 `info` 并记录一次警告。
- 两个业务配置文件不重复定义该项。
- 日志由程序独占写入与轮转，每行一条 JSON，公共字段为 `timestamp`、`level`、`service`、`node`、`build`、`event`；时间统一 UTC 毫秒（如 `2026-12-18T08:30:45.123Z`）。
- `info` 只记录启动/停止、请求结果摘要、状态变化、异常、告警投递结果、归档异常（保留 warn/error）；`debug` 额外包含请求阶段耗时、重试、探测过程、路由判断等诊断信息。
- 写入前执行字段白名单与脱敏：密钥、令牌、带参数完整 URL、请求头、原始请求/响应体、通知正文和用户资料不会落盘；异常消息和堆栈也做脱敏。启动失败时即使文件不可写，也会向标准错误输出带时间戳的安全摘要；正常运行不向 journal 重复输出全量日志。
- 手动运行构建产物（`node dist/collector/http.js` / `node dist/ops/relay.js`）同样使用共享日志模块。

日志目录与权限：

| 服务 | 目录 | 文件前缀 | systemd 配置 |
|---|---|---|---|
| 采集 | `/var/log/football/collector/` | `football-collector` | `LogsDirectory=football/collector`、`LogsDirectoryMode=0750`、`UMask=0027` |
| 中继 | `/var/log/football/relay/` | `football-relay` | `LogsDirectory=football/relay`、`LogsDirectoryMode=0750`、`UMask=0027` |

目录权限 0750、文件权限 0640；在 `ProtectSystem=strict` 下通过 `LogsDirectory` 确保可写。

切分、压缩与保留：

- 活动文件示例：`football-collector_20261218T083045123Z_000001.log`。
- 归档文件示例：`football-collector_20261218T083045123Z_000001_end-20261218T090001456Z.log.gz`；中继把前缀换成 `football-relay`。
- 首个时间是创建时间，`end-` 后是封存时间；6 位序号配合排他创建，同毫秒切分、重启和时钟回拨都不覆盖已有文件。
- 每个服务单写入队列按最终 JSON 加换行的 UTF-8 字节数计量，10 MB 按 `10 × 1024 × 1024` 字节执行；单条超长记录先裁剪可选字段，保留合法 JSON 和截断标记（建议单条上限 64 KiB）。
- 下一条会超限时先封存当前文件再写入新文件；恰好达到阈值立即封存；新记录到来时才创建下一个文件，不生成空包。正常重启续写未满活动文件，按实际大小恢复计数；异常残行隔离，禁止与新记录拼接。
- 封存后原子改名为待压缩文件并立即接续写入；使用 Node.js 内置 zlib 流式压缩，单进程最多一个压缩任务。先写同目录临时包，完成并校验后原子发布，再删除源文件；压缩失败保留源文件、限频告警并退避重试。启动时扫描待压缩与临时文件，已有有效包先核对再清理源文件。
- 保留期按文件名中的结束时间计算最近 240 小时，满 240 小时即删除，不按包数量清理。每个进程启动时及每次归档后清理过期包；独立的 `football-log-cleanup.timer` 每小时执行（`Persistent=true`），两个业务进程停机时也清理，恢复后补清。
- 清理只处理指定目录、合法服务前缀的普通成品 `.log.gz` 归档；跳过活动文件、待压缩/临时文件、软链接和其他文件。低流量活动文件不按日期删除。
- 队列有内存上限；磁盘满、目录无权限或严重积压时限频输出到标准错误并统计丢弃量，优先丢弃 debug，恢复后报告缺口，日志故障不会拖垮采集或告警。

## 安装与发布检查

发布打包前必须先运行 `npm run typecheck`、`npm test`、`npm run test:integration` 与 `npm run build`，全部通过后再部署。

模板中的 `/usr/bin/node`、`User=football`、`/opt/football/current` 应按目标机实际替换。

```bash
# 1. 配置与目录：业务凭据文件 600，共享日志配置 640；状态/日志目录由 systemd 创建
sudo install -o root -g football -m 640 ops/collector/logging.env.example /etc/football/logging.env
sudo install -o root -g football -m 600 ops/collector/collector.env /etc/football/collector.env
sudo install -o root -g football -m 600 ops/collector/relay.env /etc/football/relay.env
sudo install -d -o football -g football -m 750 /var/lib/football-relay

# 2. 安装单元（不再安装旧的固定文件名 logrotate 规则；旧规则必须停用并把旧日志另行归档）
sudo cp ops/collector/football.target \
  ops/collector/football-collector.service ops/collector/football-relay.service \
  ops/collector/football-failure@.service \
  ops/collector/football-log-cleanup.service ops/collector/football-log-cleanup.timer \
  /etc/systemd/system/
sudo rm -f /etc/systemd/system/multi-user.target.wants/football-collector.service \
  /etc/systemd/system/multi-user.target.wants/football-relay.service
sudo systemctl disable --now football-collector.service football-relay.service 2>/dev/null || true
sudo systemctl daemon-reload
sudo systemctl enable --now football-log-cleanup.timer
sudo systemctl enable --now football.target

# 3. 发布检查：目标 active 不等于成功，必须逐项确认两个服务及中继链路
sudo node /opt/football/current/scripts/collector-release-check.mjs  # 确认退出码为 0 且输出包含 RESULT PASS
sudo systemctl status football-collector.service football-relay.service --no-pager
curl -sS -H "Authorization: Bearer $COLLECTOR_AUTH_TOKEN" http://127.0.0.1:${COLLECTOR_PORT:-8790}/readyz
ss -ltn | grep -E ":${RELAY_NOTIFY_PORT:-8791}\b"
```

`scripts/collector-release-check.mjs` 分别检查两个 unit 为 `active`、采集 `/readyz` 通过、中继通知端口监听、A 就绪反向探测、中继 `InvocationID` 匹配与健康状态文件新鲜度；它可用 root 运行并自动读取 `/etc/football/{logging,collector,relay}.env`（也接受调用方环境变量），全程只读。执行发布检查必须同时确认退出码为 `0` 且输出明确包含 `RESULT PASS`；任一项失败时退出码非 0 并输出 `RESULT FAIL` 与对应服务名（`football-collector.service` / `football-relay.service`），不会停止健康进程。发布检查时应同时确认 A 调 B、B 探测 A、通知、日志写入和重启验证。

环境变量：业务配置见 `collector.env.example`、`relay.env.example`；共享日志配置见 `logging.env.example`，真实密钥只来自受限文件。

部署/回退时旧固定文件轮转规则（原 `football.logrotate` 匹配 `/var/log/football/collector.log`、`/var/log/football/relay.log`）必须停用，避免与新程序轮转重复切分；旧日志单独归档保留。回退时再恢复旧发布包、旧单元、旧配置和旧轮转规则。

回退步骤：停止 `football.target`，停止并禁用 `football-log-cleanup.timer`；恢复旧发布包、旧服务单元、旧业务/日志配置及原轮转规则，保留新旧日志文件和 `/var/lib/football-relay/state.json`；重新加载 systemd 并恢复原启停状态，再复核 A 调 B、B 探测 A 和告警通知。上线前按峰值估算十天归档、待压缩积压和两份活动文件的磁盘需求。
