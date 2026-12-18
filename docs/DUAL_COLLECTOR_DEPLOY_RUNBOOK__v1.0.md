# 方案二部署、切换、备份与回滚手册（v1.0）

## 角色与启动入口

| 机器 | systemd 服务 | 入口 |
|---|---|---|
| A 国内 | football-api、football-worker、football-periodic.timer、**football-ops**、football-watchdog.timer | dist/gateway/http.js、dist/jobs/worker.js、dist/jobs/tick.js、dist/ops/main.js |
| B/C 海外 | 统一入口 **football.target**（`football-collector` + `football-relay`） | dist/collector/http.js、dist/ops/relay.js |

同仓同次构建；B/C 不加载业务运行时或 PG，不持有用户资料。A 显式 `FOOTBALL_COLLECTOR_MODE=remote`，只保存 key_ref，不保存真实数据源密钥。禁止启用第二套实时 timer。

## 上线顺序

1. 在 A 完成本地基线和隔离恢复验证，应用数据库增量迁移（`node scripts/vps-db.mjs --plan` / `--apply --allow-prod`），旧版本仍可读。
2. 部署 C、B 同一构建：配置 `/etc/football/collector.env`、`relay.env` 与共享 `/etc/football/logging.env`，安装统一入口 `football.target`、共享日志配置和 `football-log-cleanup.timer`，停用旧固定文件名 logrotate 规则；预上线先准备可达的 A 测试入口与彩排通知渠道，再 `systemctl enable --now football.target`。Caddy 只放行 A 固定出口 IP，验证 `/healthz`、`/readyz`、`/internal/v1/status`、逐源能力与通知。relay 反向监测可先保持关闭或接受 A 升级前告警。
3. 部署 A 兼容读写版本：启用 football-ops、football-watchdog.timer，配置 COLLECTOR_B/C_URL 与分节点 Bearer 凭据、FOOTBALL_PROVIDER_KEY_REFS_<SOURCE>、business-ready 凭据；停用旧独立 BSD monitor 与指向生产的 Cloud Timer。
4. 按联赛逐批切换采集，确认每任务唯一派发入口；完成受控故障演练后再全量。
5. 部署备份单元（见 `ops/backup/README.md`），先确认本地基线与隔离恢复，再按目标独立开启 `BACKUP_CN_ENABLED` / `BACKUP_C_ENABLED`；未启用目标不成为启动条件。

## 管理后台“采集与运维”

路径 `/v1/admin/ops/*`：GET /status、GET /history、GET /commands/{id}、POST /commands（202 + command_id）。命令全部经过 active admin 校验、防跨站、审计、幂等、频率限制和二次确认；`confirm_kickoff` 只记录证据并触发 7B，不提供任意取消预测能力。前端状态每 15 秒刷新，页面隐藏暂停，失败保留最后数据并标明时间。

## 切换、演练与回滚

- 后台接管演练仅限 B 正常主用且 C 就绪、无其他演练或升级时发起；固定 10 分钟，保存原模式/节点/epoch/操作者，失败即中止；到期或中止只有命令与版本匹配且原节点健康才恢复。
- 滚动升级一次只操作一台：先摘除备用、升级验证后切流，再升级原主；任何阶段当前承载节点异常即停止。
- 回滚：出现取消记录后只能回退到理解资格字段的版本；若无兼容版本，暂停相关结算和统计发布，保留预测与账本，修复后幂等重放。配置回滚生成新版本，不恢复旧任务、密钥、旧故障状态，不撤销有效取消或改写额度历史。

## 验收与演练

最低验收矩阵 T01–T21 见 `docs/DUAL_COLLECTOR_DEV_PLAN__v1.0.md` §9.2；每批运行 `npm run typecheck`、`npm run build`、`npm test`、`npm run test:integration`，并记录跳过的隔离 PG 集成项（缺少 PG 环境不得记为通过）。


## 实操命令清单

```bash
# A：校验迁移并应用（生产需 --allow-prod）
node scripts/vps-db.mjs --validate --namespace football_prod --schema football_prod
node scripts/vps-db.mjs --plan --namespace football_prod --schema football_prod
node scripts/vps-db.mjs --apply --allow-prod --namespace football_prod --schema football_prod

# A：安装并校验单元
sudo systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/football-*.service /etc/systemd/system/football-*.timer
sudo systemctl enable --now football-ops.service football-watchdog.timer
sudo systemctl status football-api football-worker football-ops football-watchdog.timer --no-pager

# B/C：Caddy 与采集/中继（统一入口 football.target；清除旧的两个独立自启链接）
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo rm -f /etc/systemd/system/multi-user.target.wants/football-collector.service /etc/systemd/system/multi-user.target.wants/football-relay.service
sudo systemctl disable --now football-collector.service football-relay.service 2>/dev/null || true
sudo systemctl daemon-reload
sudo systemctl enable --now football-log-cleanup.timer
sudo systemctl enable --now football.target
sudo systemctl restart caddy football.target
sudo systemctl status football-collector.service football-relay.service --no-pager
curl -sS -o /dev/null -w '%{http_code}\n' https://collector.example.com/healthz  # 外部应 404
curl -sS -H "Authorization: Bearer $COLLECTOR_AUTH_TOKEN" https://collector.example.com/readyz
sudo node /opt/football/current/scripts/collector-release-check.mjs  # 必须退出码为 0 且输出包含 RESULT PASS

# B/C 查看新日志（目录 /var/log/football/collector 与 /var/log/football/relay，由程序独占切分压缩）
sudo -u football ls -l /var/log/football/collector /var/log/football/relay

# 备份：先本地基线再按目标启用，验证后看 backup_status
sudo systemctl start football-backup-base.service
sudo systemctl start football-backup-upload-base@cn.service football-backup-upload-base@overseas.service football-backup-upload-wal@cn.service football-backup-upload-wal@overseas.service
sudo systemctl start football-backup-verify.service
psql "$FOOTBALL_DATABASE_URL" -c "SELECT target, enabled, base_id, recoverable_at, verified_at, last_error FROM football_prod.backup_status"
```
