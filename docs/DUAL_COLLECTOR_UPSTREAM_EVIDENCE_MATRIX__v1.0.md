# 方案二上游证据与能力矩阵（脱敏，v1.0）

## 实际开球证据（7B）

默认不信任任何未登记字段；预计 kickoff_at、fixture.timestamp、首次 LIVE、period_anchor_at、倒推分钟和服务器接收时间都不能单独作为实际开球。每个已登记字段随代码提交脱敏样本与语义证明，见 `src/domain/actual-start.ts`。

| 来源 | 字段 | 状态 | 说明 |
|---|---|---|---|
| bsd | event.first_half_started_at | supported（已登记） | 第一节实际开球时间，UTC ISO8601 秒级；样本与证明见 actual-start.ts |
| fd | 无 | unavailable | 走后台复核补录 |
| 5d | 无 | unavailable | 走后台复核补录 |
| of | 无 | unavailable | 走后台复核补录 |
| sp | 无 | unavailable | 走后台复核补录 |
| wikidata | 不适用 | unavailable | 冠军查询不提供开球证据 |

多条证据按秒归一后不一致、证据缺失或比赛映射冲突时显示待核实并立即告警；后台通过 confirm_kickoff 补录实际时间、时区、证据出处和理由。

## 采集能力与分页/缓存

| 来源 | 适配器 | 分页/条件请求 | 跨节点续查 | 备注 |
|---|---|---|---|---|
| fd | FootballDataAdapter | 日期分片 | 默认禁止 | FD 角色保持 archive_only，不因迁移改主源 |
| bsd | BsdAdapter | next 链固定主机校验、最多 100 页 | 默认禁止 | 单场直查支持 fetchFixtureById |
| 5d | FiveDollarAdapter | 窗口/分页 | 默认禁止 | 强制 disableTransientRetry |
| of | OpenFootAdapter | 分页 + 配额回调 | 默认禁止 | 保留月窗口与池 |
| sp | SportApiAdapter | ETag + 原始行本地缓存 | 默认禁止 | 304 无匹配缓存返回 502/CACHE_MISS，不返回空数组 |
| wikidata | 远程冠军查询 | 无 | 不适用 | 超时取任务剩余值与 40 秒较小者 |

## 密钥与配置指纹

- A 只保存 key_ref 与 `ops_key_binding.expected_fingerprint`；真实密钥仅保存在 B/C。
- 指纹算法沿用 `keyFingerprint`（sha256 前 16 位），迁移前由原部署导出清单；空值不计算指纹。
- B/C 通过 `/internal/v1/status` 上报各编号指纹、来源与联赛映射摘要、协议及解析版本；A 逐项比较，未知/不匹配只禁用该节点该密钥，映射不符隔离对应来源，协议不兼容隔离整机。
- 日志只保留请求编号、来源、阶段、状态、耗时、计数和错误码；隐藏原始密钥和指纹原值。
