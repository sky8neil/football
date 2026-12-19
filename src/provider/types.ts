/**
 * API-Football 原始响应类型（阶段 3）。
 *
 * 只建模第 31 节允许读取的只读数据：赛程（fixtures）、球队（teams）、round、status。
 * 明确不建模 odds / bookmaker / bet 等博彩字段（31.1）。
 */
import type { MatchLivePhase } from "../domain/enums.js";

export interface ApiFootballFixtureStatus {
  short: string;
  long?: string;
  elapsed?: number | null;
}

export interface ApiFootballFixtureTeam {
  id: number | string;
  name?: string;
  winner?: boolean | null;
}

export interface ApiFootballScorePeriod {
  home: number | null;
  away: number | null;
}

/** fixture 对象（31 节只读契约的输入）。 */
export interface ActualStartEvidence {
  /** 实际第一节开球 UTC 时间（带 Z 的 ISO 8601）。 */
  utc: string;
  source: string;
  event_id: string;
  field: string;
  precision: "second" | "millisecond";
  observed_at: string;
  payload_digest: string;
}

export type ScoreDiagnosticReason =
  | "missing_total"
  | "missing_extra_time"
  | "invalid_component"
  | "inconsistent_periods"
  | "invalid_fulltime"
  | "unknown";

export interface ScoreDiagnostic {
  score_reason: ScoreDiagnosticReason;
  raw_status: string;
}

export interface ApiFootballFixture {
  /** Source tag for fixtures normalized by the multi-provider adapters. */
  provider?: "api_football" | "football_data" | "bsd" | "5dollar" | "openfoot" | "sportapi";
  season_inferred?: boolean;
  fixture: {
    id: number | string;
    /** ISO 8601 时间字符串 */
    date: string;
    /** unix 秒时间戳 */
    timestamp: number;
    status: ApiFootballFixtureStatus;
    /** 独立保留 provider 原始阶段（如 bsd 的 "final"），不随数字轮次丢失。 */
    round_stage?: string | null;
  };
  league: {
    id: number | string;
    name?: string;
    season?: number | string;
    round?: number | string;
  };
  teams: {
    home: ApiFootballFixtureTeam;
    away: ApiFootballFixtureTeam;
  };
  goals?: ApiFootballScorePeriod;
  score?: {
    halftime?: ApiFootballScorePeriod;
    fulltime?: ApiFootballScorePeriod;
    extratime?: ApiFootballScorePeriod;
    penalty?: ApiFootballScorePeriod;
  };
  live_phase?: MatchLivePhase | null;
  display_minute?: number | null;
  stoppage_time?: number | null;
  /** 可选：已登记字段提供的实际开球证据；默认不信任未登记字段。 */
  actual_start?: ActualStartEvidence | null;
  /** 远程采集回执。本地模式不带。同一批 fixture 共用一次采集的 request/attempt。 */
  collector_receipt?: {
    request_id: string;
    attempt_id: string;
    job: string;
  };
  /** 仅当终场比分缺失或非法时记录受限诊断枚举，绝不包含原始响应或敏感字段。 */
  score_diagnostic?: ScoreDiagnostic;
}

export interface ApiFootballTeam {
  provider?: "api_football" | "football_data" | "bsd" | "5dollar" | "openfoot" | "sportapi";
  team: {
    id: number | string;
    name: string;
    short_code?: string | null;
    country?: string | null;
  };
}

export interface ApiFootballStatusResult {
  account: { firstname?: string; lastname?: string };
  subscription?: { active?: boolean; plan?: string }[];
  requests?: { current?: number; limit_day?: number };
}

/** API-Football 响应信封（{ get, parameters, errors, results, paging, response }）。 */
export interface ApiFootballEnvelope<T> {
  get: string;
  parameters?: Record<string, unknown>;
  /** 数组或 { quota: ... } 对象；MVP 只读取，不轮询 quota 上限之外的接口 */
  errors: unknown;
  results: number;
  paging?: { current: number; total: number };
  response: T[];
}
