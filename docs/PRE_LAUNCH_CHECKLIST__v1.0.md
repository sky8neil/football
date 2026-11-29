# 上线前准备与内测发布清单 v1.0

> 目标发布周：**2026-11-30（周一）**，对应 ISO 周 **`2026-W49`**  
> 适用范围：微信小程序「赛事预言家」自建 VPS 网关 + PostgreSQL 架构（体验版内测 → 正式发布）  
> 创建日期：2026-11-29

---

## 一、锁定发布周与等级首次评估时间（代码 + 环境变量）

上线前必须将开发占位周 `2026-W31` 切换为真实发布周，上线后只追加、不回改。

| 配置项 | 推荐值 | 说明 |
|---|---|---|
| `FOOTBALL_RANKING_FIRST_PERIOD_KEY` | **`2026-W49`** | 2026-11-30（周一）~ 2026-12-06（周日）所在 ISO 周 |
| `FOOTBALL_LEVEL_FIRST_EVAL_AS_OF` | **`2026-12-07T02:00:00.000Z`** | `2026-W49` 结束后的第一个周一 10:00（北京时间），作为首次周等级评估与 13 周降级保护期起点 |

执行项：
- [x] 更新 `src/domain/config.ts` 中 `RANKING_FIRST_PERIOD_KEY = "2026-W49"`
- [x] 更新 `miniprogram/config.js` 中 `rankingFirstPeriodKey: "2026-W49"`
- [x] 更新依赖默认周常量的单元测试，运行全量测试与 `tsc -p tsconfig.build.json` 构建通过

---

## 二、VPS 切换/搭建独立 `prod` 生产环境与数据库

正式/内测环境不复用 `football_dev`（避免混入自动化测试账号与历史调试数据）。参考 `ops/vps/football.env.example` 与 `ops/vps/README.md`。

1. **准备生产环境变量文件**（`chmod 600`，原 dev 配置已备份至 `/etc/football/gateway.env.dev.bak`）：
   - [x] `FOOTBALL_ENVIRONMENT=prod`
   - [x] `FOOTBALL_REPOSITORY_BACKEND=postgres`
   - [x] 独立 schema / 命名空间：`FOOTBALL_DATABASE_SCHEMA=football_prod`、`FOOTBALL_RESOURCE_NAMESPACE=football_prod`
   - [x] `FOOTBALL_RANKING_FIRST_PERIOD_KEY=2026-W49`
   - [x] `FOOTBALL_LEVEL_FIRST_EVAL_AS_OF=2026-12-07T02:00:00.000Z`
   - [x] 填入真实 `FOOTBALL_WECHAT_APP_ID`（`wxc94f506820248a52`）与 `FOOTBALL_WECHAT_APP_SECRET`
   - [x] 配置稳定的 `FOOTBALL_MATCH_CURSOR_SECRET`（64 位随机 hex，不要频繁更换）
   - [x] 配齐 5 个上游赛事源 Key（`FOOTBALL_PROVIDER_SOURCES=fd,5d,of,bsd,sp`、`FOOTBALL_SYNC_PROFILE=prod`）
   - [x] **确认清空/不设置**：`FOOTBALL_MOCK_TRUSTED_OPENID`、`FOOTBALL_SEED_SCENARIO`、`FOOTBALL_CLOUD_ENVIRONMENT_ID`、`TENCENTCLOUD_SECRET_ID`、`TENCENTCLOUD_SECRET_KEY`
2. **初始化生产库、管理员与上线前自检**：
   - [x] `npm run vps:preflight`（校验 prod 必填项与安全约束）
   - [x] `npm run vps:db -- --apply --allow-prod`（创建 `football_prod` 表结构，32 张表零漂移）
   - [x] 导入规范球队与多源映射（112 支球队规范 `team_id` + 全部 `name_zh` 中文名 + 224 条 `team_src_map` 映射，确保与 `miniprogram/utils/team-registry.js` 对齐后再拉取赛程）
   - [x] `npm run vps:admin -- --apply --openid <管理员真实微信openid>`（已完成 `football_prod` 管理员授权，状态 `active`）
   - [x] `npm run jobs:tick -- --dry-run`（确认定时任务无 `SPEC_GAP` 报错，`fifteen_items_complete: true`）
3. **补齐并启用 3 个 systemd 单元 + Caddy 反代**：
   - [x] API 网关服务（`football-gateway.service` 已以 `prod` 重启，`127.0.0.1:8787/health` 返回 `{"ok":true}`）
   - [x] `football-jobs.timer`（每 3 分钟 `--mode=realtime`，已拉取首轮英超/西甲赛程入 `football_prod`）
   - [x] `football-periodic.timer`（每 15 分钟错峰 `--mode=periodic`，已安装并启用）
   - [x] Caddy 反代加固：已更新 `/opt/yaml/caddy/Caddyfile`（备份于 `Caddyfile.bak.20261129`），添加 `256KB` 请求体上限、HSTS/nosniff/DENY 安全头、屏蔽公网 `/health`（404）与 `*.test.mjs`（404）、配置上游超时并热重载生效

---

## 三、微信小程序后台与构建配置（体验版前置）

- [ ] **域名核对**：确认 `miniprogram/config.js` 为 `transport: "http"`、`gatewayOrigin: "https://football.803866.xyz"`（体验版/正式版强校验 `https://` 域名）
- [ ] **服务器域名白名单**：微信公众平台 → 开发管理 → 服务器域名，将 `https://football.803866.xyz` 加入 **`request` 合法域名**（若队徽需动态外链加载，按需核对图片/下载域名）
- [ ] **用户隐私保护指引**：微信公众平台补充并审核通过《小程序用户隐私保护指引》（覆盖昵称、头像等收集项，配合小程序内隐私协议弹窗）
- [ ] **打包上传体验版**：微信开发者工具上传代码包（确认主包 `< 2MB`，`project.config.json` 已忽略 `.test.mjs` / `.md`），设为体验版并添加内测成员微信号

---

## 四、体验版真机内测必测清单

重点覆盖模拟器自动化未验证的真机链路：
- [ ] **真实登录链**：首次 `wx.login` 授权、退出重进静默续登、Session 过期自动重登
- [ ] **实时赛事与自动结算**：跟踪至少 1 场真实比赛从「可预测 → 开赛前 10 分钟锁盘 → 完场 → 10 分钟后自动结算 → 积分/榜单更新」，核对 `football-jobs` 与 `football-periodic` 日志无报错
- [ ] **社交分享与群组**：创建群组、转发邀请卡给好友、好友点开自动带入 8 位邀请码加群；分享预测卡给好友与朋友圈、点开未开赛分享卡自动预填跟单
- [ ] **个人资料与榜单**：修改昵称（含 Emoji）、性别选择与公开主页/榜单展示、周榜（`2026-W49`）/生涯榜/实力榜切换
- [ ] **管理后台**：管理员身份登录 `/admin/` 并检查异常/告警视图

---

## 五、正式提审前确认项

- [ ] **内测数据去留**：决定是否保留体验版内测数据，或在正式公开前清空 `football_prod` 从 `2026-W49` 干净起步
- [ ] **账号注销审核预案（方案 B）**：前端已按方案 B 移除用户自助注销入口；若微信审核要求提供账号注销或隐私撤回途径，在隐私指引中写明人工客服/邮箱处理方式，或按审核反馈再行调整
- [ ] **清理本地临时测试包**：确认不再需要后，可清理 `docs/v5-ui-test-20261128.zip` 与 `docs/v5-r2-ui-test-20261128.zip`（未入库，不影响小程序打包）
