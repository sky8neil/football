# A 主业务后端统一启停与日志管理测试报告 v1.0

- 日期：2026-12-18
- 分支：`feat/collector-relay-unified-logging`
- 基线：数据端已审共享日志修复（`d01d270`）+ 本次 MA-01～MA-06 改动
- 构建号：本地自动化验证未填入生产构建号；正式部署时由安装过程写入 `FOOTBALL_BUILD`，缺省/占位会被 `scripts/main-release-check.mjs` 判为 `build_missing`
- 结论：代码、模板、共享日志模块、入口脚本、发布检查、单元测试与独立构建集成测试全部通过；**真实隔离 systemd 主机验收尚未执行，明确标记为未验收**，模板字符串检查不代替真实停机/重启验证。

## 自动化结果

| 项目 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | PASS（退出 0） |
| 构建 | `npm run build` | PASS（退出 0） |
| 默认测试 | `npm test` | PASS：361 个测试文件通过、14 个跳过；5232 项通过、88 项跳过 |
| 独立构建集成测试 | `npm run test:integration` | PASS：2 个文件、5 项通过（含隔离构建目录与 `current` 软链接入口） |
| 构建后入口验证 | `src/ops/main-entrypoints.integration.test.ts` | PASS：无 `dist` 时看门狗降级、角色不匹配、模式检查、手工 CLI 输出、未知发布检查参数退出 2 |

## 按任务验收覆盖

| 任务 | 自动化覆盖（成功/失败路径） | 未验收项 |
|---|---|---|
| MA-01 | `scripts/main-mode-check.test.mjs`、`scripts/vps09-templates.test.mjs`、`src/ops/main-entrypoints.integration.test.ts`：production=0、rehearsal/缺失/非法=1 且脱敏；模板唯一入口、PartOf/Requisite/PropagatesStopTo、无子项 `[Install]`、ExecCondition、环境文件顺序、current 软链接；`main-release-check` rehearsal 误启 target、残留独立自启链接均 FAIL | 真实 systemd 隔离机 timer 到期时 stop/restart、整机重启、旧链接现场清理、数据库写入核验 |
| MA-02 | `src/gateway/http-shutdown.test.ts`、`src/jobs/worker.test.ts`、`src/jobs/tick.test.ts`、`scripts/ops-watchdog.test.mjs`、`src/ops/main-logging.test.ts`：重复信号只收尾一次、等待在途、超时返回非零、Worker 去重摘要/结束事件顺序、看门狗单轮预算与兜底路径、`INVOCATION_ID` 心跳身份 | 真实 SIGTERM 在途事务取消/回滚、systemd TimeoutStopSec 与强制超时证据 |
| MA-03 | `src/shared/service-logging.test.ts`、`src/shared/main-logging.test.ts`、`src/gateway/http-logging.test.ts`、`scripts/ops-watchdog.test.mjs`：共享注册表七角色、既有 collector/relay 兼容、五角色目录/前缀/上限、节点 A、构建号、info/debug、事件与字段白名单快照、API 路由模板/一次性摘要/无原始 URL 与凭据、日志缺失/非法告警一次、写失败 60 秒限频与恢复缺口、看门狗异常差集/恢复/60 分钟汇总/状态原子替换 | 真实五进程长期运行内存峰值与 journal 现场抽样 |
| MA-04 | `src/shared/main-logging.test.ts`、`src/shared/service-logging.test.ts`、`src/ops/log-cleanup.test.ts`：`--scope=main` 五目录与失败继续、角色隔离清理、239/240 小时边界（共享模块既有测试）、10,485,759/10,485,760/10,485,761 字节边界与多字节 UTF-8、隐藏状态文件/短任务续写/三次运行第二次封存/第三次恢复中断压缩与遗留临时包、`inlineCleanup` 短任务关闭 | 真实磁盘满、权限拒绝、压缩中断与残行恢复现场演练 |
| MA-05 | `scripts/main-release-check.test.mjs`：参数默认/`--json`/未知参数退出 2、production PASS/PENDING（首心跳/首执行/超期 FAIL）/FAIL（心跳失联、采集 B 退化、旧 timer 启用、构建缺失、清理过期、日志目录权限、旧构建证据）、rehearsal PASS 与误启/残留自启 FAIL、配置/单元不可读明确失败、输出字段与退出码 0/1/3 | 真实 systemd show/root 权限/实际 PostgreSQL/日志目录现场检查，B 真实失联报告 |
| MA-06 | 模板与文档断言、清理范围回归、B 原有测试 3 项集成通过；提交单元模板、日志示例、共享模块、五入口、发布/清理脚本、测试、双机清单与 README | 真实隔离机验收与资源峰值记录 |

## 日志样本（自动化测试脱敏示例）

```json
{"timestamp":"2026-12-18T08:30:45.123Z","level":"info","service":"football-api","node":"A","build":"build-42","event":"api_request_completed","request_id":"req-1","method":"GET","route":"/v1/matches/:id","status":200,"duration_ms":12.5}
{"timestamp":"2026-12-18T08:30:45.123Z","level":"warn","service":"football-watchdog","node":"A","build":"build-42","event":"watchdog_stale","count":1,"stale":["A:ops"],"reason":"heartbeat_stale"}
```

## 环境验收状态

以下项目明确为**未验收**（需在真实隔离 systemd 主机执行并补充记录）：

- 统一启停、重启、整机重启；任务空闲与运行中停止；超过一个周期无新业务写入；在途单次任务停止。
- 重启补跑不重复结算；单组件失败不拖停其他组件；systemd 失败记录模板。
- 预上线重启主机不误启动 Worker/周期任务/看门狗；误启总入口被发布检查拒绝。
- 五类日志跨 10 MiB 边界、解压完整性、异常退出、日志去重与最后一条记录的真实运行样本。
- 看门狗 64 MiB 限制下按期探测、ops 不可达兜底邮件、内存/延迟/磁盘增长峰值。
- B 与 A 同机/双机回归现场结果。
