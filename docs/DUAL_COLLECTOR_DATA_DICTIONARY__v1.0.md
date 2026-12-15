# 方案二数据字典与配置边界（v1.0）

## 运维关系表（同 PG schema）

| 表 | 唯一键 | 关键列 |
|---|---|---|
| ops_config | version | body jsonb、actor、reason、created_at（追加写） |
| ops_route | singleton=1 | config_version、epoch、active_node、mode、switched_at、lease_owner、lease_until、drill_state jsonb |
| ops_health | (node, scope) | state、seq、observed_at、healthy_since、failure_count、blocked_until、trial_id、last_success、last_error |
| collector_task | request_id；业务去重键 (job,provider,query_hash,scheduled_at,batch_id,start_page) | config_version、deadline、active_attempt、state、result_digest |
| collector_attempt | (request_id, ordinal)；attempt_id 唯一 | node、key_ref、quota_window、reserved、known_used、result_class、起止时刻、reconciled_at |
| ops_event | event_id | kind、target、phase、phase_seq、severity、opened_at、resolved_at、summary |
| ops_delivery | (event_id, phase_seq, channel) | destination_ref、status、lease、next_at、tries、accepted_at、redacted_error |
| ops_command | command_id | actor、payload_hash、action、reason、before、after、status、created_at、finished_at |
| collector_page | (batch_id, page_no) | request_id、query_hash、node、key_ref、cursor_scope、next_cursor、verified_rows、digest、expires_at |
| ops_process | (node, role, instance_id) | boot_id、heartbeat_at、applied_version、next_wake_at、tick_started_at、build、protocol、config_digest、clock_offset_ms |
| ops_key_binding | (key_ref, revision) | expected_fingerprint、activated_at、operator、active（单一生效版本） |
| prediction_risk | (match_id, window_id) | opened_at、original_deadline_at、closed_at（单场最多一个开放窗口） |
| ops_daily | report_date（北京日期） | event_id 唯一、snapshot、created_at |
| backup_status | target（cn/overseas） | enabled、base_id、timeline、wal_end_lsn、recoverable_at、verified_at、last_error、bytes |
| kickoff_evidence | (match_id, version) | actual_start_at、timezone、source、evidence_ref、reason、operator、created_at |
| prediction_adjustment | (prediction_id, evidence_version) | before/after eligibility、applied_result_version、old_score、hit_delta、valid_delta、points_delta、operator、reason |

## 业务集合新增字段

- matches：`last_request_at`、`last_success_at`、`last_valid_observed_at`、`last_data_changed_at`、`actual_kickoff_at`、`evidence_version`、`eligibility_state`（clear/pending/applying）。
- predictions：`eligibility`（旧记录缺省 valid；另值 cancelled_early_start）、`cancelled_at`、`evidence_version`。
- 原始提交与唯一键不变；settlement_items.valid_prediction_delta 只支持 0/1，负向冲回写 prediction_adjustment。

## 配置默认值与边界（ops_config.body）

| 参数 | 默认 | 边界 |
|---|---:|---|
| connect_timeout_s | 3 | 1–5 |
| probe_timeout_s | 3 | 1–5 |
| probe_interval_s | 15 | 10–30 |
| upstream_timeout_s | 8 | 3–10 |
| attempt_timeout_s | 12 | 8–20 |
| task_timeout_s | 25 | 17–45 |
| wiki_attempt_timeout_s | 40 | 15–40 |
| wiki_task_timeout_s | 45 | 20–50 |
| stable_recovery_s | 300 | 60–1800 |
| freshness_t1_s / t2_s / t3_s | 90 / 180 / 300 | 各 60–1800，严格递增 |
| probe_failures | 3 | 2–5 |
| concurrency | 3 | 1–3 |

约束：probe_timeout < probe_interval；connect/upstream < attempt；task ≥ 2×attempt+1；wiki_task ≥ wiki_attempt+connect；探测记录过期取 3×probe_interval。所有参数均为整数，秒为单位。

## 错误码

- 国内生成：A_*、N_*；采集端错误码白名单见 `src/shared/collector-contract.ts`。
- 200/206 error 必须为 null；其他组合按 N_INVALID_ENVELOPE 结果未知处理。
