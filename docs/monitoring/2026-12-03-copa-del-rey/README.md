# BSD 比赛完整监控文档

> 本文件由 `scripts/bsd-match-monitor.mjs` 自动生成。球队名称以 BSD 实时字段为准，本监控配置只使用 event_id / match_id，不写死任何英文队名。
> 中文简写映射完成后，可在分析 JSONL 时按 provider event_id / team_id 关联，不需要改监控脚本。

## 监控对象

| BSD event_id | 内部 match_id | 最新 status | period | minute | 比分 | 内部状态 | 结算状态 |
|---|---|---|---:|---:|---|---|---|
| 655555 | 34787944-12ef-4333-b9ff-f430df9e895d | finished | FT | 90 | 1:8 | finished | settled |
| 655556 | 3d8cbcb1-a076-4c0c-b3ee-77d49b88ca85 | finished | FT | 90 | 1:0 | finished | settled |

- 开球时间：2026-12-03T18:00:00.000Z
- 监控开始：2026-12-03T12:34:47.991Z
- 监控结束：2026-12-04T02:00:00.162Z
- 轮询次数：325
- 状态/比分变化次数：20

## 轮询策略

- 赛前 30 分钟以上：15 分钟一次
- 开球前 30 分钟：1 分钟一次
- 直播中（1st_half / halftime / 2nd_half / inprogress / extratime / penalties）：30 秒一次
- 完赛或延期/取消/终止：5 分钟一次
- 同时每 5 分钟拉取 BSD status change feed，补捉轮询间隙的状态迁移

## 已观测到的状态与 period

- status：1st_half、2nd_half、finished、halftime、notstarted
- period：1T、2T、FT、HT

## 数据文件

| 文件 | 内容 |
|---|---|
| `bsd-event-655555.jsonl` | BSD event 655555 每次轮询的完整原始 JSON |
| `bsd-event-655556.jsonl` | BSD event 655556 每次轮询的完整原始 JSON |
| `internal-matches.jsonl` | 内部数据库匹配文档（按 match_id） |
| `public-api.jsonl` | 公开 API 返回（按 match_id） |
| `status-changes.jsonl` | BSD status change feed 原始记录 |
| `transitions.jsonl` | 脚本对比前后轮询得到的字段变化 |
| `timeline.md` | 状态变化时间线 |
| `README.md` | 本索引与摘要 |

## BSD event 字段目录

以下字段来自真实 BSD event JSON，后续优化可直接按字段名取数：

- `attendance`
- `away_coach_id`
- `away_score`
- `away_score_ht`
- `away_team`
- `away_team_id`
- `current_minute`
- `event_date`
- `extra_time_score`
- `group_name`
- `has_xg`
- `head_to_head`
- `highlights`
- `highlights[].kind`
- `highlights[].published_at`
- `highlights[].thumbnail`
- `highlights[].title`
- `highlights[].url`
- `home_coach_id`
- `home_score`
- `home_score_ht`
- `home_team`
- `home_team_id`
- `id`
- `is_local_derby`
- `is_neutral_ground`
- `league_id`
- `live_websocket`
- `penalty_shootout`
- `period`
- `pitch_condition`
- `previous_leg_event_id`
- `referee_id`
- `replaced_by`
- `round_label`
- `round_name`
- `round_number`
- `season_id`
- `stage`
- `stage_name`
- `status`
- `travel_distance_km`
- `venue_id`
- `weather.code`
- `weather.description`
- `weather.temperature_c`
- `weather.wind_speed`
- `websocket_plus`

## 备注

- 最近一次轮询无错误
- 本监控只读 BSD API、内部数据库和公开 API，不修改任何业务数据。
- 完整原始数据在 JSONL 文件中；本 README 只做索引和摘要。
