# A 主业务后端统一启停与日志管理测试报告 v1.0

- 日期：2026-12-18
- 分支：`feat/collector-relay-unified-logging`
- 基线：数据端已审共享日志基线（`d01d270`）+ MA-01～MA-06 初版提交（`d46d913`）+ 首轮 Code Review 修复（`MA-R01～MA-R21`，当前工作区待提交改动）
- 构建号：本地自动化验证未填入生产构建号；正式部署时由安装过程写入 `FOOTBALL_BUILD`，缺省/占位会被 `scripts/main-release-check.mjs` 判为 `build_missing`
- 宿主机环境状态：`systemctl is-system-running` 返回 `offline`，当前环境无隔离 systemd 主机、无运行中 PostgreSQL/restic 隔离演练实例。
- 结论：代码、模板、共享日志模块、五入口、周期调度器、看门狗、发布检查、部署文档、单元测试与独立构建集成测试全部通过；**真实隔离 systemd 主机与 PostgreSQL 演练/生产环境验收尚未执行，明确保留为 `未验收`**，模板与单元测试不替代真实停机/重启/整机演练与磁盘边界验收。

## 自动化结果

| 项目 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | PASS（退出 0） |
| 主构建 | `npm run build` | PASS（退出 0） |
| 云函数构建 | `npm run cloudfunction:build` | PASS（退出 0） |
| 默认全量测试 | `npm test` | PASS：361 个测试文件通过、14 个跳过（需真实 PG 的 `.pg.test.ts`）；5254 项通过、88 项跳过 |
| 无 `dist/` 独立单测检查 | `rm -rf dist && npm test` | A/B 控制与日志全部单元测试通过；仅 3 个既有构建产物脚本测试（`scripts/vps-db.test.mjs`、`scripts/cloudbase-provision.test.mjs`、`scripts/deploy-preflight.test.mjs`）显式声明需要 `dist/` |
| 独立构建集成测试 | `npm run test:integration` | PASS：2 个测试文件（`collector-entrypoints.integration.test.ts`、`main-entrypoints.integration.test.ts`）、5 项通过（含隔离构建目录、`current` 软链接与无 `dist/` 看门狗降级） |
| 空白/冲突标记检查 | `git diff --check` | PASS（退出 0） |

## 按修复单验收映射（MA-R01～MA-R21）

| 修复编号 | 目标文件与验证测试 | 自动化覆盖摘要 | 真实环境状态 |
|---|---|---|---|
| `MA-R01` | `ops/vps/football-log-cleanup.service`、`scripts/vps09-templates.test.mjs` | `ProtectHome=read-only` 兼容 `/home/<user>/football/current` 发布路径且不回退隔离策略 | `未验收`（需真实 systemd 验证） |
| `MA-R02` | `scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs` | 公共子项自启检查允许 `static`/`disabled`，校验 `/etc` 与 `/run` wants/requires 残留链接 | `未验收` |
| `MA-R03` | `scripts/main-release-check.mjs`、`scripts/periodic-schedule.mjs`、`scripts/main-release-check.test.mjs` | 先缓存周期调度结果，首轮未到期走 `first_periodic_execution_pending`（退出 3），目录错误或超期仍 FAIL（退出 1） | `未验收` |
| `MA-R04` | `src/shared/service-logging.ts`、`src/shared/service-logging-faults.test.ts` | `sealActive`/`sealSpecificActive` 统一走排他 `link`+`(dev,ino)` 校验 `unlink`，碰撞递增序号且保留创建/结束时间戳；移除 `publishArchiveExclusively` 的 `rename` 降级；重启 `(dev,ino)` 重复别名去重且保留异 inode 文件 | 模拟故障与重启已通过；真实高并发与文件系统现场 `未验收` |
| `MA-R05` | `src/jobs/tick.ts`、`src/runtime/scheduled-jobs.ts`、`src/jobs/tick.test.ts` | 停机信号传递共享 `JobsTickStopContext`（`AbortSignal` + 114s 单调时钟截止点 + 当前 `task_id`）至每阶段/批次，阻止新任务开始并避免重复信号重置预算 | `未验收` |
| `MA-R06` | `src/jobs/worker.ts`、`src/jobs/worker.test.ts` | `wait_active` 与 `closeHandle` 共用单次首次信号 16s 业务截止点并记录超时阶段/`task_id` | `未验收` |
| `MA-R07` | `src/gateway/http.ts`、`src/jobs/worker.ts`、`src/jobs/tick.ts`、`src/ops/main.ts`、`scripts/ops-watchdog.mjs` 及对应 `.test.*` | 移除无期限 `flush()`，五入口统一等待有界 `close`（API/Worker/ops 3s，周期 5s，看门狗 1s），日志关闭失败非零退出且不覆盖业务失败码 | `未验收` |
| `MA-R08` | `src/shared/service-logging.ts`、`src/shared/main-logging.ts`、`src/shared/main-logging.test.ts` | 区分 `closed`/`archive_deferred`/`unflushed`/`failed`；超期停止队列/流/重试、写 `dirty` 状态并输出脱敏 `log_close_failed` stderr | 已覆盖单测；真实满载磁盘现场 `未验收` |
| `MA-R09` | `scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs` | 严格解析 `systemctl` 退出码与 stdout，查询失败/超时/权限错误/空值均明确 FAIL | `未验收` |
| `MA-R10` | `scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs` | CLI 禁止 `process.env` 覆盖安装配置；按单元文件与 drop-in 独立解析各角色配置并核对一致性 | `未验收` |
| `MA-R11` | `ops/vps/rehearsal-db.json.example`、`scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs`、`ops/vps/README.md` | 预上线读取 `/etc/football/rehearsal-db.json` 先比对端点/库/schema/namespace 再只读查库身份，缺失/错配均 FAIL | `未验收`（无隔离演练 PG） |
| `MA-R12` | `scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs` | 分别校验 `worker`/`periodic`/`watchdog` 生效的 `ExecCondition` 精确指向本次发布包 `main-mode-check.mjs` | `未验收` |
| `MA-R13` | `ops/vps/football-periodic.service`、`src/jobs/tick.ts`、`scripts/main-release-check.mjs`、`src/jobs/tick.test.ts` | 仅周期成功且结束心跳落库后原子写入 `/var/lib/football-periodic/last-success.json`；`InvocationID` 为空时按本轮时间窗回查，禁止以历史行冒充 | `未验收` |
| `MA-R14` | `scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs` | 入口建 30s 单调截止点与根 `AbortController`（单项 <=5s）覆盖全部子检查与清理 | `未验收` |
| `MA-R15` | `scripts/ops-watchdog.mjs`、`scripts/periodic-schedule.mjs`、`scripts/ops-watchdog.test.mjs` | 看门狗共用 `evaluateOneshotSchedule` 并在 12s 预算内处理首轮尚未到期的合法等待（610s 宽限），忽略历史旧行 | `未验收` |
| `MA-R16` | `src/shared/service-logging.ts`、`src/gateway/http.ts`、`src/jobs/worker.ts`、`src/jobs/tick.ts`、`src/ops/main.ts`、`scripts/ops-watchdog.mjs`、`src/shared/main-logging.test.ts` | A 采用按事件白名单构造新对象、`route` 仅允许 `route-template`、禁用 `message`/`stack`/`path`/原始 URL、递归清洗嵌套字段与安全启动摘要；B 保持既有诊断字段兼容 | 自动化全覆盖 |
| `MA-R17` | `src/jobs/tick.ts`、`src/jobs/tick.test.ts` | 非零退出记单条 `periodic_failed` + `PERIODIC_NONZERO` 并保留真实 `exit_code`；仅 `exitCode===0` 且无执行/关闭异常记 `periodic_completed`；`finally` 不覆盖业务错 | 自动化全覆盖 |
| `MA-R18` | `src/ops/main.ts`、`src/ops/main-logging.test.ts` | `probeNodes` 使用单调时钟测真实整批耗时，`count` 统计真实发起 `/readyz` 探测的去重节点数，按 `complete`/`partial`/`failed`/`skipped` 在 `finally` 输出一次摘要 | 自动化全覆盖 |
| `MA-R19` | `scripts/main-release-check.mjs`、`scripts/main-release-check.test.mjs` | 通过 `import.meta.url` 推导当前发布包根目录，兼容 `current` 软链接，核验各单元实际 `User=`、`NeedDaemonReload=`、drop-in 与路径规范化 | `未验收` |
| `MA-R20` | `src/shared/service-logging.ts`、`src/shared/main-logging.ts`、`src/gateway/http.ts`、`src/jobs/worker.ts`、`src/jobs/tick.ts`、`scripts/main-release-check.mjs` | `instance_id` 写入启动/结束日志，仅在目标事件 `writeAll` + `handle.sync()` 成功后原子写 `.last-log-evidence.json`，发布检查校验普通文件/实例/构建/时间 | `未验收` |
| `MA-R21` | `ops/vps/README.md`、`docs/DUAL_SERVER_DEPLOY_AND_CUTOVER_PLAN__2026-12-18__v1.0.md`、`docs/DUAL_SERVER_CUTOVER_CHECKLIST__2026-12-18__v1.2.md`、本报告 | 完成代码与模板、文档对齐及全量自动化回归；无真实隔离 systemd/PG 环境，实机项如实保留 `未验收` | **`未验收`** |

## 按基线任务验收覆盖（MA-01～MA-06）

| 任务 | 自动化覆盖（成功/失败路径） | 未验收项 |
|---|---|---|
| MA-01 | `scripts/main-mode-check.test.mjs`、`scripts/vps09-templates.test.mjs`、`src/ops/main-entrypoints.integration.test.ts`：production=0、rehearsal/缺失/非法=1 且脱敏；模板唯一入口、PartOf/Requisite/PropagatesStopTo、无子项 `[Install]`、ExecCondition（worker/periodic/watchdog）、环境文件顺序、current 软链接；`main-release-check` rehearsal 误启 target、残留独立自启链接均 FAIL | 真实 systemd 隔离机 timer 到期时 stop/restart、整机重启、旧链接现场清理、数据库写入核验 |
| MA-02 | `src/gateway/http-shutdown.test.ts`、`src/jobs/worker.test.ts`、`src/jobs/tick.test.ts`、`scripts/ops-watchdog.test.mjs`、`src/ops/main-logging.test.ts`：重复信号只收尾一次、等待在途、114s 周期 / 16s Worker 业务截止、Worker 去重摘要/有界关闭、看门狗 12s 总预算与兜底路径、`INVOCATION_ID` 心跳身份 | 真实 SIGTERM 在途事务取消/回滚、systemd TimeoutStopSec 与强制超时证据 |
| MA-03 | `src/shared/service-logging.test.ts`、`src/shared/main-logging.test.ts`、`src/gateway/http-logging.test.ts`、`src/ops/main-logging.test.ts`、`scripts/ops-watchdog.test.mjs`：共享注册表七角色、既有 collector/relay 兼容、五角色目录/前缀/上限、节点 A、构建号、info/debug、按事件白名单构造成品与脱敏（无 free-text PII/openid/wx code/URL/DB 参数）、A 探测真实数量/状态/耗时、periodic 非零归入 `periodic_failed`、看门狗首轮调度宽限与差集/恢复/60 分钟汇总 | 真实五进程长期运行内存峰值（含看门狗 64 MiB 限制）与 journal 现场抽样 |
| MA-04 | `src/shared/main-logging.test.ts`、`src/shared/service-logging.test.ts`、`src/shared/service-logging-faults.test.ts`、`src/ops/log-cleanup.test.ts`：`--scope=main` 五目录与失败继续、239/240 小时边界、10 MiB 边界与多字节 UTF-8、排他 `link`+`unlink` 封存及碰撞递增序号、移除压缩发布 `rename` 降级、`(dev,ino)` 重启别名去重与 `.last-log-evidence.json` 同步落盘回执、有界 `close` 超时状态区分 | 真实磁盘满、权限拒绝、压缩中断与残行恢复现场演练 |
| MA-R11 / MA-05 | `scripts/main-release-check.test.mjs`、`src/ops/main-entrypoints.integration.test.ts`：参数默认/`--json`/未知参数退出 2、30s 单调总超时、CLI 环境隔离与单元按角色加载、`/etc/football/rehearsal-db.json` 演练库身份校验、production PASS/PENDING（首心跳/首执行 `first_periodic_execution_pending`/超期 FAIL）/FAIL（失联、`systemctl` 异常、`ExecCondition` 失效、历史行冒充、旧 timer 启用、构建缺失、未 reload、清理过期、权限与 `.last-log-evidence.json` 伪造或失败）、rehearsal PASS 与误启/残留自启 FAIL | 真实 systemd show/root 权限/实际 PostgreSQL/日志目录现场检查，B 真实失联报告 |
| MA-06 | `ProtectHome=read-only`、`StateDirectory=football-periodic`、`rehearsal-db.json.example`、`periodic-schedule.mjs`、文档与回归测试全部同步 | 真实隔离机验收与资源峰值记录 |

## 日志样本（自动化测试脱敏示例）

```json
{"timestamp":"2026-12-18T08:30:45.123Z","level":"info","service":"football-api","node":"A","build":"build-42","event":"api_request_completed","request_id":"req-1","method":"GET","route":"/v1/matches/:id","status":200,"duration_ms":12.5}
{"timestamp":"2026-12-18T08:30:45.123Z","level":"warn","service":"football-watchdog","node":"A","build":"build-42","event":"watchdog_stale","count":1,"stale":["A:ops"],"reason":"heartbeat_stale"}
```

## 环境验收状态

以下项目明确为**未验收**（需在真实隔离 systemd 主机执行并逐项补充提交号、主机角色、systemd 版本、构建号、执行时间、脱敏输出、预期/实际与结论）：

- 统一启停、重启、整机重启；任务空闲、运行中与恰好到期三种情况下的停止、重启与整机重启；停止后观察超过 15 分钟无新业务写入；在途单次任务停止。
- 重启补跑不重复结算（核对预测、积分流水业务键与执行记录）；单组件失败与 ops 失联时其余组件及看门狗兜底邮件正常；systemd 失败记录模板。
- 预上线（`/etc/football/rehearsal-db.json`）冷启动、清理、重启主机不误启动 Worker/周期任务/看门狗及误启总入口被发布检查拒绝；隔离切换 `production` 记录首次 `PENDING` 转 `PASS`。
- 五类日志切换 `info`/`debug`、跨 10 MiB 边界、gzip 完整性、240 小时清理、异常退出、压缩中断及最后一条记录的真实运行样本。
- 看门狗 64 MiB 限制下按期探测、磁盘增长、接口延迟、任务耗时与内存峰值。
- B 与 A 同机/双机各自同名 `football.target` 独立验收与 B 原有采集/中继/清理范围零回归现场结果；回退演练并复核旧自启链接与任务唯一性。
