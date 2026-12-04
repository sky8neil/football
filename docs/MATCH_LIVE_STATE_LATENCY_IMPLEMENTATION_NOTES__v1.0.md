# 比赛状态链路时延与直播数据优化——实施记录 v1.0

- 日期：2026-12-04
- 基线文档：`docs/MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md`
- 分支：`feat/nightly-job-triage`
- 验证：`npx tsc -p tsconfig.json --noEmit`、`npm run build`、`npx vitest run`（310 files / 4196 passed / 49 skipped）

## 1. 已落地改动

| 文档项 | 实现 |
|---|---|
| 4.1 开球加密 | 开球前 3 分钟至开球后 10 分钟每 60s 轮询，之后回落 180s |
| 4.2 完赛确认 | 主源（bsd / 5dollar 直连）60s、备源/非主源 5min；`confirm_ms` 持久化到 `finish_first_snapshot`，排期与二次校验共用 |
| 4.3 tick 预算 | due 比赛单轮 45s 预算，超时顺延下一 tick 并记录 `due_match_poll_deferred_by_deadline`；直播/开球窗口优先；看门狗 90s、超时前 flush 去重日志；systemd `TimeoutStopSec=20` |
| 4.4 503 映射 | PG 取连接/连接中断类错误返回 `503 SERVICE_UNAVAILABLE` + `Retry-After: 1` |
| 4.6 直播比分 | 新增 `live_home_score` / `live_away_score` / `live_score_updated_at`；mapper、due poll、状态同步、赛果冻结（清空 live_*）与公开 API、小程序列表/详情全部接入 |
| 4.7 结算延迟 | 首次结算冷却 10min → 5min |
| 4.8 半场探针 | 中场在 +6min / +9min / +12min 各探一次 |
| 4.8 分钟推算 | 新增 `period_started_at`，读接口按已过时间推算 `display_minute` |
| 4.8 监控健壮性 | 统一合并到 `scripts/football-live-monitor.mjs`，包含 pg client error 与 `unhandledRejection` 处理 |

## 2. 运维执行（4.5）

- `postgres-hotsearch`：`max_connections` 30 → 100，容器内存上限 512MB → 1GB。
- 备份：`/home/wwwroot/pqsql/docker-compose.yml.bak-20261204`。
- 两个进程连接串通过 `FOOTBALL_PG_APPLICATION_NAME` 区分：`football-gateway` / `football-worker`。
- 新增巡检脚本：`scripts/pg-connection-health.mjs`，使用率 ≥70% 时 exit 1。
- systemd 备份：`/etc/systemd/system/football-worker.service.bak-20261204`、`football-gateway.service.bak-20261204`。

## 3. BSD changes feed 验证结论

`/fixtures/changes/?since=<ISO>&change=status` 可用，但 2026-12-03 Copa del Rey 两场（655555 / 655556）在 17:00Z 之后返回 28 条状态变化中 **0 条命中这两场**。因此本期不替换 30s 轮询；保留 `scripts/bsd-changes-probe.mjs` 供后续继续验证。

## 4. 上线注意

- 4.6 修改了小程序列表与详情比分展示，需随小程序发版一起上线。
- 部署后按基线文档 §6.3 观察开球/完赛时延、tick P95、5d/BSD 请求量与 PG 连接峰值。
