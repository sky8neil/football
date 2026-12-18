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

A 的启动模式由 `football.env` 的 `FOOTBALL_MAIN_MODE` 控制：`rehearsal`（预上线示例默认，worker/periodic/watchdog 的 `ExecCondition` 返回 1 跳过任务）或 `production`（正式接管后才可切换）。缺省或非法值一律禁止调度。五个入口仅在 systemd 设置对应 `FOOTBALL_LOG_SERVICE` 时写文件日志；手工 CLI、预演和诊断保持原标准输出与退出码。

CloudBase 入口是 `cloudfunctions/api/index.js` → `cloudfunctions/api/dist/cloud-function/runtime.js`（`npm run cloudfunction:build`）。Timer 声明在 `cloudfunctions/api/config.json`：名称 `everyMinuteProviderSync`，cron `0 */10 * * * * *`。

## 本目录文件

| 文件 | 用途 |
|---|---|
| `football-api.service` | API unit，`Type=simple`（含 `postgresql.service` 依赖、资源限额与进程沙箱） |
| `football-jobs.service` | 实时轮任务，`Type=oneshot`（`--mode=realtime`，`TimeoutStartSec=150`，`FOOTBALL_PG_POOL_MAX=2`，`MemoryMax=256M`，`NoNewPrivileges=true`，`PrivateTmp=true`）；保留作 worker 的一键回滚 |
| `football-jobs.timer` | 每分钟（VPS 实时档，`*:*:00`），`Persistent=true`；启用 worker 后可停用 |
| `football-worker.service` | 常驻实时 worker，`Type=simple`（`Restart=on-failure`，`RestartSec=5`，`MemoryMax=256M`，`FOOTBALL_PG_POOL_MAX=2`） |
| `football-periodic.service` | 周期维护任务，`Type=oneshot`（`--mode=periodic`，`TimeoutStartSec=600`，`FOOTBALL_PG_POOL_MAX=2`，`MemoryMax=256M`，`NoNewPrivileges=true`，`PrivateTmp=true`） |
| `football-periodic.timer` | 每 15 分钟错峰（`*:01/15:00`，避免与实时档共振），`Persistent=true`，仅随 `football.target` 启动（无独立 `[Install]`） |
| `football-ops.service` | 运维监控进程，`Type=simple`，`TimeoutStopSec=30`，角色日志 `football/ops` |
| `football-watchdog.service` / `.timer` | 本机看门狗，15 秒周期，`TimeoutStartSec=12` / `TimeoutStopSec=10`，保留独立邮件兜底；预上线/正式模式由 `main-mode-check.mjs` 控制 |
| `football-log-cleanup.service` / `.timer` | A 独立小时清理（`--scope=main`），清理五个角色目录 240 小时前归档；仅此 timer 挂 `timers.target` |
| `logging.env.example` | A 共享日志配置占位，仅 `FOOTBALL_LOG_LEVEL=info`；部署到 `/etc/football/logging.env`，root 持有、运行组可读 `0640` |
| `rehearsal-db.json.example` | 预上线隔离演练库受控清单示例（无凭据）；部署人员手工核对后安装到 `/etc/football/rehearsal-db.json`（`0640`，root 持有） |
| `football.target` | 唯一业务总入口：静态 `Wants=` 纳管 API、worker、ops、periodic timer、watchdog timer；`PropagatesStopTo=` 只向运行中的两个单次服务传播停止；子项无独立 `[Install]`，单次服务 `Requisite=football.target` + 模式检查 |
| `football.logrotate` | 仅保留给历史顶层 `/var/log/football/*.log` 的旧规则；新的五个角色目录日志由程序内轮转、压缩和 `football-log-cleanup.timer` 管理，不交给旧 logrotate |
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

# 4. 安装共享日志配置、预上线隔离库清单与全部 A 单元（预上线示例：FOOTBALL_MAIN_MODE=rehearsal）
sudo install -o root -g neilxu -m 640 ops/vps/logging.env.example /etc/football/logging.env
sudo install -o root -g neilxu -m 640 ops/vps/rehearsal-db.json.example /etc/football/rehearsal-db.json
# 按实际隔离演练库核对 host / port / database / schema / namespace / allowed_server_addrs 后保存 /etc/football/rehearsal-db.json
sudo cp ops/vps/football.target ops/vps/football-api.service ops/vps/football-worker.service \
  ops/vps/football-ops.service ops/vps/football-periodic.service ops/vps/football-periodic.timer \
  ops/vps/football-watchdog.service ops/vps/football-watchdog.timer \
  ops/vps/football-log-cleanup.service ops/vps/football-log-cleanup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl disable --now football-jobs.timer  # 停用旧每分钟调度并移除旧独立自启链接
sudo systemctl disable football-api.service football-worker.service football-ops.service \
  football-periodic.timer football-watchdog.timer 2>/dev/null || true
systemd-analyze verify /etc/systemd/system/football.target /etc/systemd/system/football-*.{service,timer}
# 预上线只启用独立清理；先手工执行一次清理作为初验
sudo systemctl enable --now football-log-cleanup.timer
node /home/neilxu/football/current/dist/ops/log-cleanup.js --scope=main
# 预上线只按需单独启动 API 与 ops；禁止启用或启动 football.target（Worker/periodic/watchdog 保持关闭）
sudo systemctl start football-api.service football-ops.service
node /home/neilxu/football/current/scripts/main-release-check.mjs --mode=rehearsal
```

预上线固定使用 `FOOTBALL_MAIN_MODE=rehearsal`，`football.target` 与两个业务 timer 必须 disabled 且 inactive；误启总入口即使未执行任务也会使发布检查失败。演练窗口真实拉取只在隔离演练库临时切换到 `production` 并手动 `start football.target`，结束立即停止、恢复 `rehearsal` 并按需重新启动 API/ops。正式接管核对旧生产停写与正式库对账后，才把模式改为 `production` 并执行 `systemctl enable --now football.target`。worker 异常退出由 systemd 自动拉起。

### A 主业务统一启停、日志与回退（MA-01～MA-06）

|场景|命令/步骤|
|---|---|
|预上线检查|`node /home/neilxu/football/current/scripts/main-release-check.mjs --mode=rehearsal`，要求最后一行 `RESULT PASS` 且退出 0；`PENDING` 只允许继续观察，不算最终验收|
|正式接管检查|确认 `FOOTBALL_MAIN_MODE=production`、`FOOTBALL_BUILD` 非占位后 `node /home/neilxu/football/current/scripts/main-release-check.mjs`（缺省 production）；任一项 FAIL 打印组件原因并非零退出|
|正式启用|`sudo systemctl enable --now football.target`（唯一业务开机挂载）；`football-log-cleanup.timer` 独立 enabled，不随业务停止|
|停止|先由运维切维护页，`sudo systemctl stop football.target`；总入口向运行中的 periodic/watchdog 单次服务传播停止，收尾超时按单元保留证据|
|重启|`sudo systemctl restart football.target`；只允许到期或 Persistent 合法补跑，核对同一业务键仅结算一次|
|查看状态|`systemctl status football.target football-api.service football-worker.service football-ops.service football-periodic.timer football-watchdog.timer football-log-cleanup.timer`；旧 `football-jobs.timer` 必须 inactive+disabled|
|故障恢复|先看 `main-release-check` 输出的故障单元与日志文件；单组件失败按原策略 `Restart=on-failure`/`OnFailure=football-failure@%n.service` 恢复并复查；总入口 active 但子项失败时发布检查必须 FAIL，修复后重跑。看门狗兜底邮件继续独立工作|
|切换日志等级|编辑 `/etc/football/logging.env` 中 `FOOTBALL_LOG_LEVEL=debug`（或 `info`，非法值回退 info 并告警一次）；正式 A 重启总入口生效：`sudo systemctl restart football.target`；预上线仅重启已允许进程。不得在 `football.env` 写 `FOOTBALL_LOG_LEVEL`|
|日志位置与规则|`/var/log/football/{api,worker,ops,periodic,watchdog}/football-<role>_<UTC时间戳>_<6位序号>.log`，每行 JSON，`0640`，目录 `0750`；10 MiB 按字节切分，仅以排他硬链接+校验解链封存、gzip 后由独立清理 timer 清理 240h 前归档；单写入者，`.football-log-state.json` 记活动/待办，`.last-log-evidence.json` 记录实际同步落盘启动/周期凭据，periodic 另由 `StateDirectory=football-periodic` 写入 `/var/lib/football-periodic/last-success.json`|
|取消旧自启链接|`sudo systemctl disable --now football-jobs.timer`；`sudo systemctl disable football-api.service football-worker.service football-ops.service football-periodic.timer football-watchdog.timer 2>/dev/null || true`；核对 `ls -l /etc/systemd/system/multi-user.target.wants/ /etc/systemd/system/timers.target.wants/` 无上述子项残留，只有 `football.target` 与 `football-log-cleanup.timer` 应有自启链接|
|回退|保持维护并 `sudo systemctl stop football.target`，确认无在途任务；恢复旧发布包、旧 systemd 单元与自启链接、`football.env`/旧日志规则（含 `football.logrotate`）和原 `FOOTBALL_MAIN_MODE`/日志配置；`sudo systemctl daemon-reload` 后按原运行模式启动，保留新旧日志；不需要迁移业务数据库。恢复旧独立自启链接前确认目标 systemd 与旧模板一致|

测试与验收入口：

```bash
npm run typecheck
npm run build
npm test
npm run test:integration
# 模板/release-check 单测之外的隔离 systemd 主机验收（停机、重启、整机重启、日志边界）需在目标机执行并记录结果；
# 未在真实隔离机执行的环境项不得以模板字符串检查代替。
```

自动化与未验收项清单见 `docs/MAIN_BACKEND_UNIFIED_CONTROL_AND_LOGGING_TEST_REPORT__2026-12-18__v1.0.md`。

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
- B/C 模板见 `ops/collector/`：统一入口 `football.target` 纳管 `football-collector.service`（`dist/collector/http.js`，320M）与 `football-relay.service`（`dist/ops/relay.js`，128M），共享 `/etc/football/logging.env`，程序独占日志切分压缩并用 `football-log-cleanup.timer` 清理过期归档；不安装 PG、不运行 sync job。A 的同名 `football.target` 现同样作为唯一业务入口，日志使用 `ops/vps` 的五角色目录与 `--scope=main` 独立清理，B 的清理范围保持 collector/relay 不变。
- Caddy 新增 `/internal/v1/business-ready` 仅允许 B/C 固定出口 IP，应用内再校验按节点分配的 Bearer 凭据。
- 备份模板与恢复手册见 `ops/backup/README.md`；部署顺序与回滚见 `docs/DUAL_COLLECTOR_DEPLOY_RUNBOOK__v1.0.md`。
