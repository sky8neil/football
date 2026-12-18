# 项目文档索引

所有需求、业务规范、冻结决策、开发计划、迁移说明和 Review 文档统一放在本目录。

## 需求与业务规范

- [国内业务与海外双采集节点部署需求](DOUBLE_SERVER_DEPLOYMENT_REQUIREMENTS.md) · 方案二及 12 项业务决定
- [双采集节点开发与验收规范](DUAL_COLLECTOR_DEV_PLAN__v1.0.md) · 接口、迁移、故障演练与回滚

- [MINIPROGRAM_UX_REQUIREMENTS__v1.0.md](MINIPROGRAM_UX_REQUIREMENTS__v1.0.md)：2026-11-17 小程序截图与测试报告整改需求，含 112 支球队两站一致中文定名、验收条件和暂缓范围。
- [MINIPROGRAM_UX_DEV_PLAN__v1.0.md](MINIPROGRAM_UX_DEV_PLAN__v1.0.md)：对应逐项开发方案、调用链核查、测试矩阵与实施边界。
- [TEAM_NAME_EVIDENCE__v1.0.md](TEAM_NAME_EVIDENCE__v1.0.md)：112 支球队中文定名的取证记录，含证据网站、URL、页面标题与查询日期。
- `TEAM_NAME_EVIDENCE_CHAMPIONS_LEAGUE__2026-12-06.md`：欧冠 49 支缺 `name_zh` 球队的中文名取证（47 支双站确认，含并行译法备注）。
- `TEAM_NAME_EVIDENCE_CUPS_73__2026-12-06.tsv`：国内杯赛 73 支球队中文名取证表（61 支双站确认 + 12 支单站取短名），字段含英文名、中文名、状态与两处证据 URL。

- `MVP__v1.0.md`：业务规则唯一来源，包含冻结决策。
- `PROJECT_REQUIREMENTS__v1.0.md`：阶段需求与门禁基线。
- `C0_H5_MINIMUM_USER_SCOPE_DECISION__v1.0.md`：首版用户范围与 H5 决策。
- `C1_PLATFORM_NEUTRAL_WIREFRAME_ACCEPTANCE__v1.0.md`：平台无关线框与 UI 验收边界。
- `design/一起猜球吧首页-高保真-v8.6-联赛无底.html`：首页结构/交互基线（动画、状态机、预测交互）。
- `design/一起猜球吧首页-高保真-v8.6-球场背景玻璃版.html`：当前配色基线（球场背景 65% 蒙层 + 玻璃卡 54%，2026-09-26 可读性修整），配套素材在 `design/assets/bg/`。
- `design/scripts/build-bg-assets.py`：重新生成首页背景素材（淡化妆 + 压缩 + 同步到小程序资源目录）。
- `UI_DESIGN_SYSTEM.md`：全局视觉基准、组件状态与扩展规则。

## 开发计划

- [main 合并后功能回归修复开发计划 v1.0](MAIN_POST_MERGE_FIX_DEV_PLAN__2026-12-17__v1.0.md) · 2026-12-17，基于 `5942bdb`，第六轮待修复任务为跨日期重试丢失比分、从空赛程切回时漏补查（R6-01、R6-02）。
- `DEVELOPMENT_PLAN.md`：当前开发阶段和已完成/未完成状态。
- `DEVELOPMENT_PLAN_ABC__v1.0.md`：A/B/C 阶段计划。
- `DEV_PLAN_SEC49__v1.0.md`、`DEV_PLAN_SEC49_FIX__v1.0.md`：第 49 节冻结决策实施与修复计划。
- `DEV_PLAN_B3_C2__v1.0.md`、`DEV_PLAN_B3_C2_V0__v1.1.md`：真实平台接线与前端切片计划。
- `H4_AUTH_OPENAPI_DEV_PLAN__v1.0.md`：可信运行时身份与 OpenAPI 计划。
- `VPS_SELF_HOSTED_DEPLOYMENT_DEV_PLAN__v1.0.md`：自建 VPS 与 CloudBase 双部署开发合同；模板在 [`ops/vps/`](../ops/vps/)，CloudBase 操作说明在 [`src/cloud-function/DEPLOY.md`](../src/cloud-function/DEPLOY.md)。
- `NIGHTLY_SCHEDULED_JOB_ERROR_TRIAGE__v1.0.md`：2026-12-03 夜间定时任务高频报错排查（E1–E7）与修复记录，含 ajy 评审订正。
- `MATCH_LIVE_STATE_LATENCY_OPTIMIZATION_PLAN__v1.0.md`：基于国王杯两场真实监控数据的比赛状态链路时延治理方案（开球/完赛识别、直播比分、8m41s 中断），含前端影响声明与验收标准。
- `CUP_TEAM_TIER_FILTER_DEV_PLAN__v1.0.md`：国内杯赛球队级别过滤开发方案（配置开关可控 + 源头拦截 + 管理台只读状态，小程序前端零改动）。
- `SERVER_OPTIMIZATION_FROM_DELAY_MONITOR__2026-12-06.md`：由延期监控数据推导的服务端优化实现规范（provider/application/domain/runtime 分层改动与验收口径）。
- `HISTORICAL_MATCH_FREEZE_AND_SYNC_REMEDIATION_DEV_PLAN__v1.0.md`：历史比赛冻结兜底（默认 48h 封存 + 显式重核开关）、已结算 AET/PEN 误报修复、国王杯卡死脏数据清理与 `full_schedule_verify` 错峰限流开发方案。

## Review、迁移与复核

- [MVP2.0__COMPLIANCE_REVIEW__v1.0.md](MVP2.0__COMPLIANCE_REVIEW__v1.0.md)：赛季榜与 Luna 更新第三方静态核对报告。
- [MVP2.0__COMPLIANCE_FIX_DELIVERY__v1.0.md](MVP2.0__COMPLIANCE_FIX_DELIVERY__v1.0.md)：逐项复核、功能修复、自动化验证与开发者工具未实测记录。
- `REVERSE_REVIEW__v1.0.md`：反向 Review 结论与产品裁决记录。
- `SEC49_DIFF_REVIEW__v1.0.md`、`SEC49_FIX_RECHECK__v1.0.md`：第 49 节差异 Review 与复核。
- `MIGRATION__D-P1__deleted_openid_mappings__v1.0.md`：注销身份映射迁移、回滚与验证边界。
- `SERVER_OPTIMIZATION_CODE_REVIEW__5e50c28.md`：服务端延期监控优化（Commit `5e50c28`）Code Review 报告，含问题清单与修复建议。
- `FULL_CHAIN_MONITOR_INVESTIGATION__2026-12-09.md`：18 小时全链路监控排查报告（24 场 / 6078 次轮询），定位轮询时延与状态识别问题。
- `MAN_UTD_VS_COVENTRY_DELAY_ANALYSIS__2026-12-05.md`：曼联 vs 考文垂延期实况与各数据源 API 状态更新时间分析。

## 阅读顺序

1. `MVP__v1.0.md`
2. `PROJECT_REQUIREMENTS__v1.0.md`
3. `C0_H5_MINIMUM_USER_SCOPE_DECISION__v1.0.md` → `C1_PLATFORM_NEUTRAL_WIREFRAME_ACCEPTANCE__v1.0.md`
4. `DEVELOPMENT_PLAN.md` 与对应阶段开发计划
5. 双部署：`VPS_SELF_HOSTED_DEPLOYMENT_DEV_PLAN__v1.0.md` → `ops/vps/`、`src/cloud-function/DEPLOY.md`
6. Review/迁移文档

README 是面向开发者的入口；本索引和各文档保留完整合同内容，不替代业务规范。
