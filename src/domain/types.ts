/**
 * 领域实体类型（内部 camelCase）。
 *
 * 对应规范第 21 节 Collection schema；对外序列化为 snake_case 时通过显式 mapper 转换
 * （规范 2.1）。所有核心文档均携带 schema_version = 1（规范 2.5）。
 */
import type {
  AdminRole,
  AdminAuditAction,
  AdminAuditEntityType,
  AdminStatus,
  AnomalyStatus,
  AnomalyType,
  GroupMemberStatus,
  GroupStatus,
  LeagueId,
  LevelHistoryReason,
  LevelScope,
  MatchLivePhase,
  MatchScoreValue,
  MatchStatus,
  PeriodType,
  Provider,
  RankingBoard,
  Result,
  ResultSource,
  ScoringRuleVersion,
  SettlementDocStatus,
  SettlementItemStatus,
  SettlementPhase,
  SettlementStatus,
  SyncJobStatus,
  SyncJobType,
  TeamStatus,
  UserGender,
  UserStatus,
} from "./enums.js";
import type { MatchStage } from "./match-stage.js";

export interface BaseDoc {
  schema_version: number;
}

export interface LeagueSeasonFormat {
  kind: "double_round_robin" | "single_round_robin" | "custom";
  team_count: number;
  round_count: number;
}

export interface LeagueSeasonOverride {
  confirmed_by: string;
  confirmed_at: Date;
  evidence: string;
}

export interface LeagueSeason extends BaseDoc {
  league_id: string;
  season_id: string;
  format: LeagueSeasonFormat;
  schedule_status: "uninitialized" | "partial" | "locked";
  completion_status: "open" | "completed";
  completion_confirmed_at: Date | null;
  reopened_at: Date | null;
  reopen_count: number;
  ended_at: Date | null;
  manual_override: LeagueSeasonOverride | null;
  champion_team_name?: string | null;
  season_phase_state?: "open" | "playoff_pending" | "completed";
  champion_status?: "none" | "polling" | "confirmed" | "needs_review";
  champion_source?: "wikidata" | "manual" | null;
  champion_wikidata_qid?: string | null;
  champion_poll_started_at?: Date | null;
  champion_next_poll_at?: Date | null;
  champion_poll_attempts?: number;
  created_at: Date;
  updated_at: Date;
}

export interface SeasonTeam extends BaseDoc {
  league_id: string;
  season_id: string;
  team_id: string;
  provider: string | null;
  provider_team_id: string | null;
  source: "schedule" | "map_teams" | "manual";
  created_at: Date;
  updated_at: Date;
}

/**
 * 注销身份映射（D-P1 方案 B，§4.5.1）。
 *
 * original_openid 全局唯一；只供可信 runtime openid 的 deleted 解析，不是登录凭证。
 * 同 openid 重注册后再注销时通过 upsert 指向新的 deleted_user_id。
 */
export interface DeletedOpenidMapping extends BaseDoc {
  original_openid: string;
  deleted_user_id: string;
  deleted_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface LevelState {
  below_count: number;
  week_base_level: number | null;
  week_base_below_count: number | null;
  week_base_as_of: Date | null;
  last_eval_as_of: Date | null;
  last_eval_n: number;
  last_eval_score_sum: number;
  last_eval_b_points: number;
  last_eval_rule_version: string | null;
}

export function defaultLevelState(): LevelState {
  return {
    below_count: 0,
    week_base_level: null,
    week_base_below_count: null,
    week_base_as_of: null,
    last_eval_as_of: null,
    last_eval_n: 0,
    last_eval_score_sum: 0,
    last_eval_b_points: 0,
    last_eval_rule_version: null,
  };
}

export interface User extends BaseDoc {
  user_id: string;
  openid: string;
  unionid: string | null;
  nickname: string | null;
  favorite_team_id: string | null;
  gender?: UserGender | null;
  status: UserStatus;
  career_points: number;
  career_valid_predictions: number;
  career_wdl_hits: number;
  career_exact_hits: number;
  career_last_scoring_match_at: Date | null;
  career_level: number;
  career_best_level: number;
  career_level_state: LevelState;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface UserSeasonStats extends BaseDoc {
  user_id: string;
  level_season_id: string;
  points: number;
  valid_predictions: number;
  wdl_hits: number;
  exact_hits: number;
  last_scoring_match_at: Date | null;
  level: number;
  best_level: number;
  level_state: LevelState;
  is_level_frozen: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface Team extends BaseDoc {
  team_id: string;
  league_id: LeagueId;
  name: string;
  name_zh?: string | null;
  logo_url?: string | null;
  short_name: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  /** 球队所属联赛级别：1=顶级，2=二级，3=三级及以下；未设置时按规则动态推导。 */
  competition_tier?: number | null;
  status: TeamStatus;
  created_at: Date;
  updated_at: Date;
}

export interface TeamProviderMapping extends BaseDoc {
  team_id: string;
  provider: Provider;
  provider_team_id: string;
  created_at: Date;
  updated_at: Date;
}

export interface ProviderReconcileTodo extends BaseDoc {
  todo_id: string;
  match_id: string;
  canonical_match_id: string;
  league_id: string;
  season_id: string;
  source_id: "of" | "sp";
  target_result_version: number;
  kickoff_at: Date;
  status: "pending" | "done";
  attempts: number;
  last_error_code: string | null;
  last_attempt_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface MatchFinishFirstSnapshot {
  provider: string;
  home_score: number;
  away_score: number;
  seen_at: Date;
  /**
   * 首次完赛观测时确定的二次确认等待（毫秒）。
   * 主源 60s、备源/非主源 5min；持久化后确保 `next_poll_at` 与
   * `scheduleFinishConfirmation` 的 dueAt 使用同一套节奏。
   */
  confirm_ms?: number;
}

/** 比赛同步控制模式；未设置时语义等价于 "auto"。 */
export type MatchControlMode = "auto" | "manual";

/** 最近一次管理员手动控制的审计元数据。 */
export interface MatchManualControl {
  /** 管理员 openid / admin_id（与 admin_audit_logs.admin_id 口径保持一致）。 */
  updated_by: string;
  updated_at: Date;
  reason: string;
  previous_match_status?: MatchStatus | null;
  previous_kickoff_at?: Date | null;
}

/** 最近一次来自上游同步/轮询的只读观测快照（手动模式下也持续刷新）。 */
export interface MatchProviderLastObserved {
  provider: string;
  match_status: MatchStatus;
  raw_status: string | null;
  kickoff_at: Date | null;
  live_phase: MatchLivePhase | null;
  display_minute: number | null;
  regular_home_score: number | null;
  regular_away_score: number | null;
  observed_at: Date;
}

export interface Match extends BaseDoc {
  match_id: string;
  canonical_match_id: string;
  superseded_by: string | null;
  league_id: LeagueId;
  season_id: string;
  round_id: string;
  /** provider 原始轮次名（如 "Final"、"Regular Season - 14"），用于杯赛阶段判定与展示。 */
  round_name?: string | null;
  /** 从 round_name 推导的阶段；联赛常规轮次为 null。 */
  stage?: MatchStage | null;
  home_team_id: string;
  away_team_id: string;
  kickoff_at: Date;
  kickoff_confirmed: boolean;
  prediction_deadline_at: Date | null;
  prediction_closed_at: Date | null;
  period_anchor_at: Date | null;
  match_status: MatchStatus;
  settlement_status: SettlementStatus;
  regular_home_score: number | null;
  regular_away_score: number | null;
  /** 直播中的当前比分；仅用于展示，不参与结算与赛果判定。 */
  live_home_score?: number | null;
  live_away_score?: number | null;
  live_score_updated_at?: Date | null;
  extra_home_score: number | null;
  extra_away_score: number | null;
  penalty_home_score: number | null;
  penalty_away_score: number | null;
  live_phase?: MatchLivePhase | null;
  display_minute?: number | null;
  stoppage_time?: number | null;
  /** 当前半场开始时间，用于读接口时本地推算直播分钟。 */
  period_started_at?: Date | null;
  next_poll_at?: Date | null;
  halftime_first_seen_at?: Date | null;
  finish_first_seen_at?: Date | null;
  finish_first_snapshot?: MatchFinishFirstSnapshot | null;
  /** 同步控制模式；未设置时语义等价于 "auto"。 */
  control_mode?: MatchControlMode;
  /** 最近一次管理员手动控制的审计元数据（切回自动后保留历史摘要）。 */
  manual_control?: MatchManualControl | null;
  /** 最近一次上游只读观测快照；auto/manual 模式均可刷新。 */
  provider_last_observed?: MatchProviderLastObserved | null;
  /** 手动模式下连续无变化/失败的观测次数，用于阶梯退避。 */
  manual_poll_unchanged_count?: number | null;
  /** 最近一次轮询执行时间（用于与业务 updated_at 区分）。 */
  last_polled_at?: Date | null;
  recheck_at?: Date | null;
  recheck_status?: "pending" | "passed" | "changed" | "missed" | null;
  /** 复查连续失败次数；成功或人工处理后清零，缺失等价于 0。 */
  recheck_attempts?: number;
  result_provider_used?: string | null;
  last_request_at?: Date | null;
  last_success_at?: Date | null;
  last_valid_observed_at?: Date | null;
  last_data_changed_at?: Date | null;
  actual_kickoff_at?: Date | null;
  /** 直播首次被观测到的时间（单调，不随后续轮询覆盖）。 */
  live_observed_since?: Date | null;
  /** BSD 杯赛三分钟规则的持久化计时与分段状态（仅开启该规则时写入）。 */
  bsd_cup_stall_state?: import("../application/bsd-cup-three-minute-rule.js").BsdCupStallState | null;
  evidence_version?: number;
  eligibility_state?: "clear" | "pending" | "applying";
  result_version: number;
  settled_result_version: number;
  result_source: ResultSource | null;
  result_provider?: Provider | null;
  compared_providers?: Provider[];
  scoring_rule_version: ScoringRuleVersion;
  finish_detected_at: Date | null;
  settled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface MatchProviderMapping extends BaseDoc {
  match_id: string;
  provider: Provider;
  provider_match_id: string;
  created_at: Date;
  updated_at: Date;
}

export interface MatchResult extends BaseDoc {
  match_id: string;
  result_version: number;
  regular_home_score: number;
  regular_away_score: number;
  source: ResultSource;
  provider_source?: Provider | null;
  compared_providers?: Provider[];
  provider_status: string | null;
  admin_id: string | null;
  reason: string | null;
  created_at: Date;
}

export type ResultReviewKind = "second_confirm_mismatch" | "one_hour_recheck_changed";

export type ResultReviewStatus = "open" | "resolved";

export interface ResultReviewFrozenScore {
  home: number;
  away: number;
  frozen_at: Date;
  provider: string;
}

export interface ResultReviewObservedScore {
  home: number | null;
  away: number | null;
  status: string;
  observed_at: Date;
  provider: string;
}

export interface ResultReviewRawPayloads {
  primary?: unknown;
  secondary?: unknown;
}

export interface ResultReview extends BaseDoc {
  review_id: string;
  kind: ResultReviewKind;
  match_id: string;
  league_id: string;
  season_id: string;
  frozen_score: ResultReviewFrozenScore;
  observed_score: ResultReviewObservedScore;
  raw_payloads: ResultReviewRawPayloads;
  status: ResultReviewStatus;
  resolved_by: string | null;
  resolved_at: Date | null;
  resolution: string | null;
  created_at: Date;
}

export interface Prediction extends BaseDoc {
  prediction_id: string;
  user_id: string;
  match_id: string;
  canonical_match_id: string;
  idempotency_key: string;
  pred_home_score: number;
  pred_away_score: number;
  derived_result: Result;
  submitted_at: Date;
  scoring_rule_version: ScoringRuleVersion;
  match_score: MatchScoreValue | null;
  wdl_hit: boolean | null;
  exact_hit: boolean | null;
  applied_result_version: number;
  eligibility?: "valid" | "cancelled_early_start";
  cancelled_at?: Date | null;
  evidence_version?: number;
  created_at: Date;
  updated_at: Date;
}

export interface KickoffEvidence extends BaseDoc {
  match_id: string;
  version: number;
  actual_start_at: Date;
  timezone: string;
  source: string;
  evidence_ref: string;
  reason: string;
  operator: string;
  created_at: Date;
}

export interface PredictionAdjustment extends BaseDoc {
  prediction_id: string;
  evidence_version: number;
  before_eligibility: string;
  after_eligibility: string;
  applied_result_version: number | null;
  old_score: number;
  hit_delta: number;
  valid_delta: number;
  points_delta: number;
  operator: string;
  reason: string;
  created_at: Date;
}

export interface RankingEntry extends BaseDoc {
  period_type: PeriodType;
  period_key: string;
  user_id: string;
  period_score: number;
  valid_predictions: number;
  wdl_hits: number;
  exact_hits: number;
  last_scoring_match_at: Date | null;
  global_rank: number | null;
  is_final: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface SettlementDoc extends BaseDoc {
  settlement_id: string;
  match_id: string;
  result_version: number;
  rule_version: string;
  status: SettlementDocStatus;
  phase: SettlementPhase;
  is_correction: boolean;
  level_reeval_status?: "pending" | "completed" | null;
  level_reeval_completed_at?: Date | null;
  started_at: Date | null;
  settled_at: Date | null;
  attempt_count: number;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface SettlementItem extends BaseDoc {
  settlement_id: string;
  prediction_id: string;
  user_id: string;
  old_score: MatchScoreValue;
  new_score: MatchScoreValue;
  score_delta: number;
  old_wdl_hit: boolean;
  new_wdl_hit: boolean;
  old_exact_hit: boolean;
  new_exact_hit: boolean;
  valid_prediction_delta: number;
  source_result_version: number;
  status: SettlementItemStatus;
  applied_at: Date | null;
  attempt_count: number;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface Unlock extends BaseDoc {
  unlock_id: string;
  user_id: string;
  unlock_code: string;
  threshold_points: number;
  source_version: string;
  unlocked_at: Date;
}

export interface LevelHistoryEntry extends BaseDoc {
  level_history_id: string;
  user_id: string;
  scope: LevelScope;
  level_season_id: string | null;
  from_level: number;
  to_level: number;
  reason: LevelHistoryReason;
  eval_as_of: Date;
  window_n: number;
  window_score_sum: number;
  b_points: number;
  level_rule_version: string;
  settlement_id: string | null;
  changed_at: Date;
}

export const BOARD_SNAPSHOT_HEAD_USER_ID = "00000000-0000-0000-0000-000000000000";

export interface BoardSnapshot extends BaseDoc {
  snapshot_id: string;
  board: typeof RankingBoard.Career | typeof RankingBoard.Strength | typeof RankingBoard.Season;
  snapshot_at: Date;
  level_season_id: string | null;
  is_final: boolean;
  user_id: string;
  snapshot_kind?: "head";
  rank: number;
  career_points: number | null;
  career_exact_hits: number | null;
  career_valid_predictions: number | null;
  career_last_scoring_match_at: Date | null;
  window_score_sum: number | null;
  window_n: number | null;
  season_points: number | null;
  season_exact_hits: number | null;
  season_valid_predictions: number | null;
  season_last_scoring_match_at: Date | null;
  created_at: Date;
}

export interface Group extends BaseDoc {
  group_id: string;
  owner_user_id: string;
  invite_code: string;
  status: GroupStatus;
  member_count: number;
  created_at: Date;
  updated_at: Date;
}

export interface GroupMember extends BaseDoc {
  group_id: string;
  user_id: string;
  status: GroupMemberStatus;
  joined_at: Date;
  left_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AdminAuditLog extends BaseDoc {
  audit_id: string;
  admin_id: string;
  action: AdminAuditAction;
  entity_type: AdminAuditEntityType;
  entity_id: string;
  old_value: Record<string, unknown> | null;
  new_value: Record<string, unknown> | null;
  reason: string;
  created_at: Date;
}

export interface Admin extends BaseDoc {
  admin_id: string;
  openid: string;
  status: AdminStatus;
  role: AdminRole;
  created_at: Date;
  updated_at: Date;
}

export interface ProviderSnapshot extends BaseDoc {
  snapshot_id: string;
  provider: Provider;
  entity_type: "match" | "team";
  entity_id: string | null;
  provider_entity_id: string;
  event_type:
    | "discovered"
    | "kickoff_changed"
    | "status_changed"
    | "result_observed"
    | "result_changed"
    | "provider_error"
    | "provider_conflict"
    | "admin_conflict";
  payload: Record<string, unknown>;
  created_at: Date;
}

export interface SyncLog extends BaseDoc {
  sync_job_id: string;
  job_type: SyncJobType;
  /** 按联赛执行的任务记录联赛；旧日志可能没有该字段。 */
  league_id?: string | null;
  status: SyncJobStatus;
  started_at: Date;
  finished_at: Date | null;
  attempt_count: number;
  items_read: number;
  items_changed: number;
  items_failed: number;
  failure_diagnostics?: SyncFailureDiagnostic[];
  failure_diagnostics_omitted?: number;
  last_error_code: string | null;
  last_error_message: string | null;
  next_attempt_at?: Date | null;
  retry_attempt?: number | null;
  /** 延期原因（如 budget_wait / source_cooldown / partial_progress）；真实 HTTP 失败可为空。 */
  defer_reason?: string | null;
  /** 连续真实上游/瞬时失败计数，用于与非失败延期解耦的退避档位计算。 */
  http_failure_count?: number | null;
  /** 连续可延期实体失败计数，用于与 HTTP 失败及非失败延期解耦的退避档位计算。 */
  entity_failure_count?: number | null;
  created_at: Date;
}

export interface SyncFailureDiagnostic {
  sync_job_id: string;
  provider?: string;
  provider_fixture_id?: string | null;
  stage: string;
  outcome: string;
  error_code: string;
  error_name?: string | null;
  error_message: string;
  reason_codes?: string[];
  match_id?: string | null;
}

export interface AnomalyReviewState {
  provider: string;
  first_seen_at: Date;
  last_checked_at: Date;
  next_review_at: Date | null;
  consecutive_same_reason: number;
  last_review_reason: string;
  last_review_event_id: string | null;
  recent_review_event_ids?: string[];
}

export interface Anomaly extends BaseDoc {
  anomaly_id: string;
  anomaly_key: string;
  match_id: string;
  type: AnomalyType;
  blocking: boolean;
  status: AnomalyStatus;
  first_seen_at: Date;
  last_seen_at: Date;
  occurrence_count: number;
  details: Record<string, unknown>;
  resolved_at: Date | null;
  resolution: string | null;
  last_checked_at?: Date | null;
  next_review_at?: Date | null;
  consecutive_same_reason?: number | null;
  last_review_reason?: string | null;
  last_review_event_id?: string | null;
  recent_review_event_ids?: string[];
  review_by_provider?: Record<string, AnomalyReviewState>;
}

export interface JobLock extends BaseDoc {
  lock_key: string;
  owner_id: string;
  lease_until: Date;
  updated_at: Date;
}
