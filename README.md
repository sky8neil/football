# 赛事预言家（football）

六大联赛（英超、西甲、意甲、德甲、法甲、中超）比分预测应用：自建 VPS 后端（TypeScript + PostgreSQL）+ 微信小程序。

## 当前现状

- **发布状态**：微信小程序已通过微信审核并正式发布（AppID：`wxc94f506820248a52`）。
- **生产服务**：运行在自建 VPS 上，通过 Caddy 提供 HTTPS 反代（`https://football.803866.xyz`），公网仅开放 `/api/*` 与 `/admin/*`，屏蔽 `/health` 与测试文件。
- **生产配置**：
  - 环境：`FOOTBALL_ENVIRONMENT=prod`，`FOOTBALL_SYNC_PROFILE=prod`
  - 数据库：PostgreSQL 独立 schema `football_prod`（与 `football_dev` 隔离）
  - 发布周：`RANKING_FIRST_PERIOD_KEY = 2026-W49`（2026-11-30 周一）
  - 首次周等级评估：`FOOTBALL_LEVEL_FIRST_EVAL_AS_OF = 2026-12-07T02:00:00.000Z`（北京时间周一 10:00）
- **后台调度**：
  - `football-gateway.service`：HTTP API 网关（`127.0.0.1:8787`）
  - `football-jobs.timer`：每 3 分钟执行实时赛程同步、赛果核对与自动结算（`--mode=realtime`）
  - `football-periodic.timer`：每 15 分钟执行排行榜快照、周期终榜、每日对账、周等级评估与日志清理（`--mode=periodic`）
- **数据与账号现状**：
  - 已入库六大联赛 112 支规范球队（含简体中文名）及 224 条多源映射，赛程正常自动同步。
  - 已配置生产环境管理员账号（用于 `/admin/` 管理后台）。
  - **待清理项**：`football_prod_users` 表中目前仍保留 4 个展示测试账号（`persona_showcase_a`～`persona_showcase_d`），尚未删除。

## 功能组成

- **后端（`src/`）**：会话与微信登录、多源赛事同步与休赛期状态机、预测提交与两层幂等、结算账本与赛果修正、等级 v3.0（周评估与保护期）、四榜（周榜 / 生涯榜 / 实力榜 / 赛季榜）、群组与群榜、分享卡、管理端与审计日志。
- **小程序（`miniprogram/`）**：3 个主 Tab（比赛 / 排行榜 / 我的）与 11 个页面；首页默认展示英超，支持微信昵称登录、站内预测、大众倾向、群组邀请与分享卡转发。
- **管理后台（`admin/`）**：异常排查、赛果修正、结算重试、用户统计与榜单重建。

## 目录与关键文档

- [`src/`](src/)：后端领域层、应用服务、HTTP 网关与定时任务
- [`miniprogram/`](miniprogram/)：微信小程序源码与页面单元测试
- [`ops/vps/`](ops/vps/)：VPS 部署模板（env、systemd、Caddyfile）
- [`docs/MVP__v2.0.md`](docs/MVP__v2.0.md)：业务唯一规范
- [`docs/FIRST_RELEASE_FEATURE_SCOPE__v1.0.md`](docs/FIRST_RELEASE_FEATURE_SCOPE__v1.0.md)：首发功能范围
- [`docs/PRE_LAUNCH_CHECKLIST__v1.0.md`](docs/PRE_LAUNCH_CHECKLIST__v1.0.md)：上线与内测核对清单
- [`src/api/v1/openapi.yaml`](src/api/v1/openapi.yaml)：v1 API 合同

## 开发与校验

- 类型检查：`npm run typecheck`
- 构建后端：`npm run build`
- 运行测试：`npm test`
