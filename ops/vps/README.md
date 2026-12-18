# VPS / CloudBase 双部署模板

模板与当前编译入口对齐，供安装到目标机后替换路径、域名和凭据。本目录不执行部署，也不代表生产已验收。

## 实际入口

| 角色 | 源码 | `npm run build` 产物 | systemd ExecStart |
|---|---|---|---|
| API | `src/gateway/http.ts` | `dist/gateway/http.js` | `/usr/bin/node …/dist/gateway/http.js` |
| 单轮任务 | `src/jobs/tick.ts` | `dist/jobs/tick.js` | `/usr/bin/node …/dist/jobs/tick.js` |
| 常驻 worker | `src/jobs/worker.ts` | `dist/jobs/worker.js` | `/usr/bin/node …/dist/jobs/worker.js` |

`npm run jobs:tick` 会先 `build` 再跑 `node dist/jobs/tick.js`。systemd 在 release 目录已构建后应直接执行编译产物，不要再走 npm script。

常驻 worker 启动时只初始化一次 `pg.Pool`，随后按自然分钟串行执行 `--mode=realtime` 的同一套调度逻辑。上一轮未结束时跳过该分钟，`SIGTERM` / `SIGINT` 会等待当前轮结束并关闭连接池。

API 默认监听 `127.0.0.1:8787`（`GATEWAY_LISTEN_HOST` / `GATEWAY_LISTEN_PORT`），可通过可选环境变量 `FOOTBALL_GATEWAY_HOST` 覆盖监听地址（如 Docker 网桥 `172.18.0.1` 供容器化 Caddy 直连，免去 `socat` 桥接），并配合 `FOOTBALL_TRUSTED_PROXIES`（如 `172.18.0.0/16`）采信反代转发头 `X-Real-Ip` / `X-Forwarded-For`。进程不读 `PORT`。SIGTERM 时 `server.close()`，`close` 事件里关闭 PostgreSQL 连接池。

CloudBase 入口是 `cloudfunctions/api/index.js` → `cloudfunctions/api/dist/cloud-function/runtime.js`（`npm run cloudfunction:build`）。Timer 声明在 `cloudfunctions/api/config.json`：名称 `everyMinuteProviderSync`，cron `0 */10 * * * * *`。

## 本目录文件

| 文件 | 用途 |
|---|---|
| `football-api.service` | API unit，`Type=simple`（含 `postgresql.service` 依赖、资源限额与进程沙箱） |
| `football-jobs.service` | 实时轮任务，`Type=oneshot`（`--mode=realtime`，`TimeoutStartSec=150`，`FOOTBALL_PG_POOL_MAX=2`，`MemoryMax=256M`，`NoNewPrivileges=true`，`PrivateTmp=true`）；保留作 worker 的一键回滚 |
| `football-jobs.timer` | 每分钟（VPS 实时档，`*:*:00`），`Persistent=true`；启用 worker 后可停用 |
| `football-worker.service` | 常驻实时 worker，`Type=simple`（`Restart=on-failure`，`RestartSec=5`，`MemoryMax=256M`，`FOOTBALL_PG_POOL_MAX=2`） |
| `football-periodic.service` | 周期维护任务，`Type=oneshot`（`--mode=periodic`，`TimeoutStartSec=600`，`FOOTBALL_PG_POOL_MAX=2`，`MemoryMax=256M`，`NoNewPrivileges=true`，`PrivateTmp=true`） |
| `football-periodic.timer` | 每 15 分钟错峰（`*:01/15:00`，避免与实时档共振），`Persistent=true` |
| `football.target` | 统一管理单元（`Wants=` + `PartOf=` 纳管 API、worker 与 periodic timer，保持故障隔离） |
| `football.logrotate` | 落盘日志切割配置（`/var/log/football/*.log`，单文件达 `20M` 或按日切割并带日期后缀） |
| `Caddyfile` | 备案域名反代到 `127.0.0.1:8787`，托管 `/admin/` 静态管理端并屏蔽 `/health` 与测试文件 |
| `football.env.example` | VPS EnvironmentFile 占位，无真实凭据 |
| `cloudbase.env.example` | 云函数环境变量占位，无腾讯云密钥 |

`/usr/bin/node`、`User=neilxu`、`/home/neilxu/football/current` 都是建议值，安装前换成目标机实际 Node 路径、用户和发布目录。

## 调度边界

VPS 模板默认 **每分钟**（`OnCalendar=*-*-* *:*:00`，`AccuracySec=5s`），保留 `Persistent=true`。
每个 job 仍按各自的 `intervalMinutes` 节流，分钟级只是让到期比赛轮询能按时触发，
这样 `live_match` 的 3 分钟间隔可以真正生效。

CloudBase（腾讯云云函数定时器）的最小粒度是 **15 分钟**，同一份代码在云上 `live_match` 会退化为
15 分钟——不是配置写错，是平台限制。刷新频率 = `max(任务配置间隔, 调度粒度)`，
定义在 `src/sync/deploy-target.ts`（`SCHEDULER_TICK_MINUTES`）。

部署前先跑一次预检，它会按目标打印每个任务的配置间隔与实际生效间隔，云端会被降级的任务会标出来：

```bash
npm run vps:preflight            # 目标 VPS，期望 tick=1 分钟、无降级
npm run deploy:preflight         # 目标按 FOOTBALL_DEPLOY_TARGET / 仓库后端推断
npm run cloudbase:deploy         # 预检已串在部署链第一位，云端降级会在部署前打印出来
```

注：npm 的 `pre<script>` 钩子对带冒号的脚本名不生效（`precloudbase:deploy` 不会被触发，
已实测），所以预检是显式写进 `cloudbase:deploy` 命令链的，不是靠钩子。

结论：要"比赛比分 3 分钟级实时"，必须部署在 VPS；部署到 CloudBase 时接受 15 分钟延迟，
或者把实时链路单独留在 VPS。

## VPS 最小步骤（开发完成后）

完整合同见 `docs/VPS_SELF_HOSTED_DEPLOYMENT_DEV_PLAN__v1.0.md` §11。摘要：

```bash
# 1. 收紧凭据文件权限（仅运行用户可读）
chmod 600 /home/neilxu/football/shared/football.env

# 2. 安装依赖并构建
# 方案 A（VPS 本机编译）：全量安装、类型检查、编译后立刻裁掉 devDependencies，仅保留 pg
npm ci
npm run typecheck
npm run build
npm prune --omit=dev

# 方案 B（推荐，本地/CI 产包）：本地执行 npm run build 后，只同步
# dist/、admin/、scripts/、ops/、package.json、package-lock.json。
# VPS 不装开发依赖、不编译：
# npm ci --omit=dev

# 生产构建走 tsconfig.build.json：declaration 关闭（不产出 .d.ts），sourceMap 保留。
# prune 或 npm ci --omit=dev 之后，不要再跑会先执行 tsc 的 npm script
# （vps:db、vps:admin、jobs:tick、vps:preflight、deploy:preflight）。直接跑已编译入口。

# 3. 数据库与管理员初始化
node scripts/vps-db.mjs --plan
node scripts/vps-db.mjs --apply
node scripts/vps-admin.mjs --apply --openid <wechat-openid>
node dist/jobs/tick.js --dry-run

# 4. 启用 API、常驻实时 worker 与 periodic 定时器
sudo cp ops/vps/football-api.service ops/vps/football-worker.service ops/vps/football-jobs.* ops/vps/football-periodic.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl disable --now football-jobs.timer  # 已启用旧实时 timer 时先停用，避免双跑
sudo systemctl enable --now football-api.service football-worker.service football-periodic.timer
```

worker 异常退出由 systemd 自动拉起。需要回滚到 oneshot 模式时：

```bash
sudo systemctl disable --now football-worker.service
sudo systemctl enable --now football-jobs.timer
```

### 独立 Web 管理端（`/admin/`）与一次性登录令牌

`Caddyfile` 通过 `/admin/*` 直接托管 `admin/` 静态管理后台（自动将 `/admin` 重定向至 `/admin/`，关闭缓存，禁止访问 `*.test.mjs` 并阻断公网 `/health`）。

推荐通过 CLI 为活跃管理员签发短期一次性登录令牌（`login_token`）：

```bash
node scripts/vps-admin.mjs --issue-login --openid <wechat-openid>
```

生产目录若仍保留 devDependencies，也可用 `npm run vps:admin -- --issue-login --openid <wechat-openid>`（该 script 会先 `build`）。

也可在 `football.env` 中可选配置 `FOOTBALL_ADMIN_LOGIN_SECRET`（未配置时回退至 `FOOTBALL_MATCH_CURSOR_SECRET`）；若需启用口令登录，需配置哈希口令映射。

模板校验（本仓库可做，不启动服务）：

```bash
systemd-analyze verify ops/vps/football-api.service ops/vps/football-worker.service ops/vps/football-jobs.service ops/vps/football-jobs.timer ops/vps/football-periodic.service ops/vps/football-periodic.timer
systemd-analyze calendar '*-*-* *:*:00' '*-*-* *:01/15:00'
caddy validate --config ops/vps/Caddyfile --adapter caddyfile
```

生产首次真实 tick 会打 Provider、耗额度并写库。不要同时让旧 CloudBase Timer 和新 VPS timer 处理同一套账本。

## CloudBase 最小步骤（不在本次执行）

```bash
npm run cloudbase:provision
npm run cloudbase:provision -- --apply
npm run cloudbase:verify
npm run cloudfunction:build
npm run cloudbase:function
npm run cloudbase:deploy
```

`FOOTBALL_ENVIRONMENT=prod` 的 `--apply` 需要再加 `--allow-prod`。集合权限、管理员文档和 Timer 仍可能要在控制台核对；字段与流程见 `src/cloud-function/DEPLOY.md`。这些命令只准备资源，不能当作真实云验收。


## 方案二：国内 A 与海外 B/C 双采集

- A 新增 `football-ops.service`（入口 `dist/ops/main.js`，`FOOTBALL_PG_POOL_MAX=3`、`MemoryMax=128M`）和 `football-watchdog.timer`（每 15 秒检查心跳）。
- A 显式配置 `FOOTBALL_COLLECTOR_MODE=remote`，使用 `COLLECTOR_B_URL`、`COLLECTOR_C_URL` 和分节点 Bearer 凭据；只保存 `FOOTBALL_PROVIDER_KEY_REFS_<SOURCE>`，不保存真实数据源密钥。
- B/C 模板见 `ops/collector/`：统一入口 `football.target` 纳管 `football-collector.service`（`dist/collector/http.js`，320M）与 `football-relay.service`（`dist/ops/relay.js`，128M），共享 `/etc/football/logging.env`，程序独占日志切分压缩并用 `football-log-cleanup.timer` 清理过期归档；不安装 PG、不运行 sync job。A 的同名 `football.target` 与主机日志策略保持不变。
- Caddy 新增 `/internal/v1/business-ready` 仅允许 B/C 固定出口 IP，应用内再校验按节点分配的 Bearer 凭据。
- 备份模板与恢复手册见 `ops/backup/README.md`；部署顺序与回滚见 `docs/DUAL_COLLECTOR_DEPLOY_RUNBOOK__v1.0.md`。
