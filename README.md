# 一起猜球吧（football）

六大联赛（英超、西甲、意甲、德甲、法甲、中超）与欧洲国内杯赛的比分预测应用：自建 VPS 后端（TypeScript + PostgreSQL）+ 微信小程序。

## 当前现状

- **发布状态**：微信小程序已通过微信审核并正式发布（AppID：`wxc94f506820248a52`）。
- **生产服务**：运行在自建 VPS 上，通过 Caddy 提供 HTTPS 反代（`https://football.803866.xyz`），公网仅开放 `/api/*` 与 `/admin/*`。
- **生产配置**：
  - 环境：`FOOTBALL_ENVIRONMENT=prod`，`FOOTBALL_SYNC_PROFILE=prod`
  - 数据库：PostgreSQL 独立 schema `football_prod`
  - 发布周：`RANKING_FIRST_PERIOD_KEY = 2026-W49`
  - 首次周等级评估：`FOOTBALL_LEVEL_FIRST_EVAL_AS_OF = 2026-12-07T02:00:00.000Z`
- **后台服务**：
  - `football-gateway.service`：HTTP API 网关（`172.18.0.1:8787`）
  - `football-worker.service`：常驻实时同步 Worker（到期轮询、直播状态、赛果核对与结算）
  - `football-periodic.timer`：每 15 分钟执行排行榜快照、周期终榜、每日对账、周等级评估与日志清理
- **数据现状**：
  - 921 支球队、1272 条多源映射；级别分布：顶级 176、二级 100、三级及以下 645。
  - 中文名已覆盖 389 支；其余 532 支以足总杯、法国杯低级别球队为主。
  - 队徽 CDN 尚未接入，`logo_url` 当前统一为空。
- **管理后台**：可查看异常、维护球队与映射、修正赛果、重试结算、重建榜单，并只读展示杯赛级别过滤状态。

## 功能组成

- **后端（`src/`）**：会话与微信登录、多源赛事同步、杯赛级别过滤、手动接管与延期感知、预测提交与两层幂等、结算账本与赛果修正、等级 v3.0、四榜（周榜 / 生涯榜 / 实力榜 / 赛季榜）、群组与群榜、分享卡、管理端与审计日志。
- **小程序（`miniprogram/`）**：比赛 / 排行榜 / 我的 3 个主 Tab，默认展示英超，支持微信昵称登录、站内预测、大众倾向、群组邀请与分享卡转发。
- **管理后台（`admin/`）**：异常排查、球队资料与映射维护、缺失映射候选确认、赛果修正、结算重试、用户统计与榜单重建。

## 目录与关键文档

- [`src/`](src/)：后端领域层、应用服务、HTTP 网关与定时任务
- [`miniprogram/`](miniprogram/)：微信小程序源码与页面单元测试
- [`ops/vps/`](ops/vps/)：VPS 部署模板（env、systemd、Caddyfile）
- [`docs/MVP__v2.0.md`](docs/MVP__v2.0.md)：业务唯一规范
- [`docs/CUP_TEAM_TIER_FILTER_DEV_PLAN__v1.0.md`](docs/CUP_TEAM_TIER_FILTER_DEV_PLAN__v1.0.md)：杯赛级别过滤方案
- [`src/api/v1/openapi.yaml`](src/api/v1/openapi.yaml)：v1 API 合同

## 开发与校验

- 运行测试：`npm test`
- 构建后端：`npm run build`
