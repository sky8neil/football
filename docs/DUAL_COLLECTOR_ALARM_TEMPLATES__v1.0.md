# 方案二报警模板（v1.0）

所有模板在 `src/ops/notify.ts` 中白名单校验，只允许列出的字段；不得包含用户身份、原始预测内容、密钥或任意 URL。

| template | 触发 | 渠道 | 字段 |
|---|---|---|---|
| node_isolated | 节点连续探测失败达到阈值/隔离 | 后台 + 邮件 + Telegram | node、reason、at |
| route_switched | 主备切换 | 后台 + 邮件 + Telegram | from、to、reason、at |
| both_unavailable | 两节点均无可用路径 | 后台 + 邮件 + Telegram | reason、at |
| data_delayed | 直播数据年龄 ≥180s | 后台 + 邮件 + Telegram | age_s、threshold_s、at |
| data_critical | 直播数据年龄 ≥300s | 后台 + 邮件 + Telegram | age_s、threshold_s、at |
| prediction_risk | 双源不可用/复核失败且有开放预测 | 后台 + 邮件 + Telegram | match_count、latest_deadline_bj、scope、action、incident_id |
| risk_close | 风险期间实际封盘 | 后台 + 邮件 + Telegram | match_count、closed_at_bj、incident_id |
| risk_recovered | 风险恢复核对 | 后台 + 邮件 + Telegram | match_count、incident_id |
| early_start_cancelled | 提前开赛自动取消 | 后台 + 邮件 + Telegram | match_id、cancelled_count、actual_start_at、incident_id |
| recovery | 故障恢复 | 后台 + 邮件 + Telegram | target、at、summary |
| backup_broken / backup_recovered | 备份断链 / 恢复点恢复 | 后台 + 邮件 + Telegram | target、reason/recoverable_at、at |
| daily_report | 北京时间 09:00 前一日日报 | Telegram（同一 Bot，不发邮件日报） | report_date、snapshot、delayed |
| test_delivery | 管理员测试投递 | 指定渠道 | channel、at |
| a_unreachable / a_recovered | B/C 反向探测 A | 邮件 + Telegram（观察端独立发送） | observer、consecutive_failures、first_failed_at/at |
| tls_expiry | 对端证书剩余 ≤14 天预警 / ≤7 天升级 | 后台 + 邮件 + Telegram | target、cert_serial、days_left、at |
| clock_offset | 时钟偏差 >1s 连续两轮 / >5s 升级 | 后台 + 邮件 + Telegram | node、offset_ms、level、at |

投递节奏：首次立即；失败后 30s、120s、300s 重试；单渠道限时 8s，领取租约 30s；响应未知保留同一编号允许重复提示；接受不等于已读。严重故障持续每 15 分钟提醒一次；恢复后未发旧告警合并为故障摘要。批量封盘按北京时间分钟合并。
