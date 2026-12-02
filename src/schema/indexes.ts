/**
 * 数据库索引定义（规范第 22 节）。
 *
 * 唯一索引与普通查询索引分别按 22.1 / 22.2 冻结。索引建好后对 core 数据禁止物理删除
 * （0.6 仅允许清理运行日志）。
 */

export interface IndexDef {
  collection: string;
  name: string;
  /** 字段数组；元素为 "field" 或 "field:desc"（如 submitted_at DESC） */
  fields: readonly string[];
  unique: boolean;
}

export const UNIQUE_INDEXES: readonly IndexDef[] = [
  { collection: "league_seasons", name: "uk_league_seasons_league_season", fields: ["league_id", "season_id"], unique: true },
  { collection: "season_teams", name: "uk_season_teams_league_season_team", fields: ["league_id", "season_id", "team_id"], unique: true },
  { collection: "provider_reconcile_todos", name: "uk_reconcile_match_source_version", fields: ["match_id", "source_id", "target_result_version"], unique: true },
  { collection: "users", name: "uk_openid", fields: ["openid"], unique: true },
  {
    collection: "user_season_stats",
    name: "uk_user_season",
    fields: ["user_id", "level_season_id"],
    unique: true,
  },
  {
    collection: "team_provider_mappings",
    name: "uk_provider_team",
    fields: ["provider", "provider_team_id"],
    unique: true,
  },
  {
    collection: "match_provider_mappings",
    name: "uk_provider_match",
    fields: ["provider", "provider_match_id"],
    unique: true,
  },
  {
    collection: "match_results",
    name: "uk_match_result_version",
    fields: ["match_id", "result_version"],
    unique: true,
  },
  {
    collection: "result_reviews",
    name: "uk_result_reviews_review_id",
    fields: ["review_id"],
    unique: true,
  },
  {
    collection: "predictions",
    name: "uk_user_match",
    fields: ["user_id", "match_id"],
    unique: true,
  },
  {
    collection: "predictions",
    name: "uk_user_canonical_match",
    fields: ["user_id", "canonical_match_id"],
    unique: true,
  },
  {
    collection: "predictions",
    name: "uk_user_idempotency",
    fields: ["user_id", "idempotency_key"],
    unique: true,
  },
  {
    collection: "rankings",
    name: "uk_period_user",
    fields: ["period_type", "period_key", "user_id"],
    unique: true,
  },
  {
    collection: "settlements",
    name: "uk_match_version_rule",
    fields: ["match_id", "result_version", "rule_version"],
    unique: true,
  },
  {
    collection: "settlement_items",
    name: "uk_settlement_prediction",
    fields: ["settlement_id", "prediction_id"],
    unique: true,
  },
  {
    collection: "unlocks",
    name: "uk_user_unlock_code",
    fields: ["user_id", "unlock_code"],
    unique: true,
  },
  { collection: "admins", name: "uk_admin_openid", fields: ["openid"], unique: true },
  {
    collection: "anomalies",
    name: "uk_anomaly_key",
    fields: ["anomaly_key"],
    unique: true,
  },
  { collection: "job_locks", name: "uk_lock_key", fields: ["lock_key"], unique: true },
  {
    collection: "deleted_openid_mappings",
    name: "uk_deleted_openid",
    fields: ["original_openid"],
    unique: true,
  },
  {
    collection: "board_snapshots",
    name: "uk_board_snapshot_user",
    fields: ["board", "snapshot_at", "user_id"],
    unique: true,
  },
  {
    collection: "groups",
    name: "uk_invite_code",
    fields: ["invite_code"],
    unique: true,
  },
  {
    collection: "group_members",
    name: "uk_group_user",
    fields: ["group_id", "user_id"],
    unique: true,
  },
  {
    collection: "provider_key_state",
    name: "uk_provider_key_state_key_id",
    fields: ["key_id"],
    unique: true,
  },
  {
    collection: "provider_league_state",
    name: "uk_provider_league_state_source_job_league",
    fields: ["source_id", "job_type", "league_id"],
    unique: true,
  },
] as const;

export const QUERY_INDEXES: readonly IndexDef[] = [
  { collection: "season_teams", name: "ix_season_teams_league_season", fields: ["league_id", "season_id"], unique: false },
  { collection: "provider_reconcile_todos", name: "ix_reconcile_status_kickoff", fields: ["status", "kickoff_at"], unique: false },
  {
    collection: "matches",
    name: "ix_matches_league_season_kickoff",
    fields: ["league_id", "season_id", "kickoff_at"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_status_kickoff",
    fields: ["match_status", "kickoff_at", "match_id"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_settlement_status_finish",
    fields: ["settlement_status", "finish_detected_at"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_status_settlement_kickoff",
    fields: ["match_status", "settlement_status", "kickoff_at"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_settlement_kickoff",
    fields: ["settlement_status", "kickoff_at"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_season_kickoff",
    fields: ["season_id", "kickoff_at"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_league_season_round",
    fields: ["league_id", "season_id", "round_id"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_canonical_match",
    fields: ["canonical_match_id"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_period_anchor",
    fields: ["period_anchor_at"],
    unique: false,
  },
  {
    collection: "matches",
    name: "ix_matches_next_poll_at",
    fields: ["next_poll_at"],
    unique: false,
  },
  {
    collection: "scheduler_state",
    name: "ix_scheduler_state_updated",
    fields: ["updated_at"],
    unique: false,
  },
  {
    collection: "result_reviews",
    name: "ix_result_reviews_status_created",
    fields: ["status", "created_at:desc"],
    unique: false,
  },
  {
    collection: "result_reviews",
    name: "ix_result_reviews_match",
    fields: ["match_id"],
    unique: false,
  },
  {
    collection: "predictions",
    name: "ix_predictions_user_submitted",
    fields: ["user_id", "submitted_at:desc"],
    unique: false,
  },
  {
    collection: "predictions",
    name: "ix_predictions_user_submitted_id",
    fields: ["user_id", "submitted_at:desc", "prediction_id:desc"],
    unique: false,
  },
  {
    collection: "predictions",
    name: "ix_predictions_match",
    fields: ["match_id"],
    unique: false,
  },
  {
    collection: "predictions",
    name: "ix_predictions_canonical_match",
    fields: ["canonical_match_id"],
    unique: false,
  },
  {
    collection: "rankings",
    name: "ix_rankings_period_rank",
    fields: ["period_type", "period_key", "global_rank"],
    unique: false,
  },
  {
    collection: "rankings",
    name: "ix_rankings_period_score",
    fields: ["period_type", "period_key", "period_score:desc"],
    unique: false,
  },
  {
    collection: "rankings",
    name: "ix_rankings_period_final",
    fields: ["period_type", "is_final", "period_key"],
    unique: false,
  },
  {
    collection: "settlements",
    name: "ix_settlements_match_version",
    fields: ["match_id", "result_version"],
    unique: false,
  },
  {
    collection: "settlements",
    name: "ix_settlements_status_updated",
    fields: ["status", "updated_at"],
    unique: false,
  },
  {
    collection: "settlement_items",
    name: "ix_items_settlement_status",
    fields: ["settlement_id", "status"],
    unique: false,
  },
  {
    collection: "settlement_items",
    name: "ix_items_user_created",
    fields: ["user_id", "created_at"],
    unique: false,
  },
  {
    collection: "level_history",
    name: "ix_level_history_user_changed",
    fields: ["user_id", "changed_at:desc"],
    unique: false,
  },
  {
    collection: "level_history",
    name: "ix_level_history_user_scope_season",
    fields: ["user_id", "scope", "level_season_id", "changed_at:desc"],
    unique: false,
  },
  {
    collection: "user_season_stats",
    name: "ix_user_season_level",
    fields: ["level_season_id", "level:desc"],
    unique: false,
  },
  {
    collection: "board_snapshots",
    name: "ix_board_snapshots_rank",
    fields: ["board", "snapshot_at:desc", "rank"],
    unique: false,
  },
  {
    collection: "board_snapshots",
    name: "ix_board_snapshots_user",
    fields: ["board", "user_id", "snapshot_at:desc"],
    unique: false,
  },
  {
    collection: "board_snapshots",
    name: "ix_board_snapshots_season_final",
    fields: ["board", "is_final", "level_season_id", "snapshot_at:desc"],
    unique: false,
  },
  {
    collection: "groups",
    name: "ix_groups_owner_status",
    fields: ["owner_user_id", "status"],
    unique: false,
  },
  {
    collection: "group_members",
    name: "ix_group_members_user_status",
    fields: ["user_id", "status"],
    unique: false,
  },
  {
    collection: "group_members",
    name: "ix_group_members_group_status",
    fields: ["group_id", "status"],
    unique: false,
  },
  {
    collection: "provider_snapshots",
    name: "ix_snapshots_entity",
    fields: ["entity_type", "entity_id", "created_at:desc"],
    unique: false,
  },
  {
    collection: "provider_snapshots",
    name: "ix_snapshots_created_at",
    fields: ["created_at"],
    unique: false,
  },
  {
    collection: "provider_usage",
    name: "ix_provider_usage_source_bucket",
    fields: ["source_id", "bucket_type", "bucket_start"],
    unique: false,
  },
  {
    collection: "provider_usage",
    name: "ix_provider_usage_bucket_start",
    fields: ["bucket_type", "bucket_start"],
    unique: false,
  },
  {
    collection: "provider_league_state",
    name: "ix_provider_league_state_success",
    fields: ["source_id", "job_type", "last_success_at"],
    unique: false,
  },
  {
    collection: "sync_logs",
    name: "ix_sync_logs_type_started",
    fields: ["job_type", "started_at:desc"],
    unique: false,
  },
  {
    collection: "sync_logs",
    name: "ix_sync_logs_started_at",
    fields: ["started_at"],
    unique: false,
  },
  {
    collection: "admin_audit_logs",
    name: "ix_audit_entity",
    fields: ["entity_type", "entity_id", "created_at:desc"],
    unique: false,
  },
  {
    collection: "admin_audit_logs",
    name: "ix_audit_created",
    fields: ["created_at:desc", "audit_id:desc"],
    unique: false,
  },
  {
    collection: "admin_audit_logs",
    name: "ix_audit_action_created",
    fields: ["action", "created_at:desc", "audit_id:desc"],
    unique: false,
  },
  {
    collection: "team_provider_mappings",
    name: "ix_team_provider_mappings_team",
    fields: ["team_id"],
    unique: false,
  },
  {
    collection: "anomalies",
    name: "ix_anomalies_status_blocking",
    fields: ["status", "blocking", "last_seen_at:desc"],
    unique: false,
  },
  {
    collection: "anomalies",
    name: "ix_anomalies_match",
    fields: ["match_id", "status"],
    unique: false,
  },
  {
    collection: "deleted_openid_mappings",
    name: "idx_deleted_user_id",
    fields: ["deleted_user_id"],
    unique: false,
  },
] as const;
