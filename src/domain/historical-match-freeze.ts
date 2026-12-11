/**
 * 历史比赛冻结策略（纯函数，零外部依赖）。
 *
 * 业务铁律：早于安全冻结线的历史比赛，在无显式特殊说明时一律按已完赛/已归档封存，
 * 自动同步与全量核对任务不得因后续新规则上线而重新核对、改写状态或新开阻塞异常。
 */
import { MatchStatus, SettlementStatus } from "./enums.js";
import type { Match } from "./types.js";

export const DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS = 48;
export const MIN_HISTORICAL_FREEZE_BUFFER_HOURS = 12;
export const MAX_HISTORICAL_FREEZE_BUFFER_HOURS = 168;
/** 近 12 小时开球的比赛永不触发历史冻结，避免误伤正在进行/刚完赛待结算的比赛。 */
export const MIN_LIVE_PROTECTION_HOURS = 12;

/** 历史终态比赛结算后仍豁免冻结的观察窗口，用于 settled_at 兜底判定。 */
const SETTLED_GRACE_MS = 24 * 60 * 60_000;

export interface HistoricalFreezePolicy {
  /** 滚动冻结缓冲小时数，默认 48。 */
  bufferHours: number;
  /** 可选绝对截止时间（来自 FOOTBALL_HISTORY_FREEZE_BEFORE）。 */
  explicitFreezeBefore: Date | null;
}

function parseBufferHours(env: NodeJS.ProcessEnv): number {
  const raw = env.FOOTBALL_HISTORICAL_FREEZE_BUFFER_HOURS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_HISTORICAL_FREEZE_BUFFER_HOURS || parsed > MAX_HISTORICAL_FREEZE_BUFFER_HOURS) {
    console.warn(JSON.stringify({
      event: "historical_freeze_policy_invalid_buffer_hours",
      value: raw,
      fallback: DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS,
    }));
    return DEFAULT_HISTORICAL_FREEZE_BUFFER_HOURS;
  }
  return parsed;
}

function parseExplicitFreezeBefore(env: NodeJS.ProcessEnv): Date | null {
  const raw = env.FOOTBALL_HISTORY_FREEZE_BEFORE;
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) {
    console.warn(JSON.stringify({
      event: "historical_freeze_policy_invalid_explicit_date",
      value: raw,
    }));
    return null;
  }
  return parsed;
}

/** 从环境变量解析冻结策略（非法值 fail-closed 回退默认值并打告警）。 */
export function resolveHistoricalFreezePolicy(env: NodeJS.ProcessEnv = process.env): HistoricalFreezePolicy {
  return {
    bufferHours: parseBufferHours(env),
    explicitFreezeBefore: parseExplicitFreezeBefore(env),
  };
}

/**
 * 计算当前 serverNow 下的有效冻结截止时间。
 *
 * 双边界取安全值：
 * 1. 滚动线 = serverNow - bufferHours；
 * 2. 若配置绝对截止线，取较晚者（max），避免手工配置过旧导致误伤；
 * 3. 最后与 serverNow - 12h 取较早者（min），保证近 12 小时开球的比赛永不冻结。
 */
export function computeEffectiveFreezeBefore(serverNow: Date, policy: HistoricalFreezePolicy): Date {
  const rollingMs = serverNow.getTime() - policy.bufferHours * 60 * 60_000;
  const explicitMs = policy.explicitFreezeBefore?.getTime() ?? Number.NEGATIVE_INFINITY;
  const freezeMs = Math.max(rollingMs, explicitMs);
  const liveProtectionMs = serverNow.getTime() - MIN_LIVE_PROTECTION_HOURS * 60 * 60_000;
  return new Date(Math.min(freezeMs, liveProtectionMs));
}

/** 判断某比赛/fixture 开球时间是否早于冻结线。 */
export function isKickoffBeforeFreezeLine(
  kickoffAt: Date | null | undefined,
  serverNow: Date,
  policy: HistoricalFreezePolicy,
): boolean {
  if (kickoffAt === null || kickoffAt === undefined) return false;
  const kickoffMs = kickoffAt.getTime();
  if (!Number.isFinite(kickoffMs)) return false;
  return kickoffMs < computeEffectiveFreezeBefore(serverNow, policy).getTime();
}

/** 已终结（finished + 有效结果/已结算，或 cancelled/abandoned）且早于冻结线的比赛。 */
export function isTerminalMatchFrozen(
  match: Pick<Match, "match_status" | "settlement_status" | "result_version" | "kickoff_at" | "settled_at">,
  serverNow: Date,
  policy: HistoricalFreezePolicy,
): boolean {
  if (!isTerminalMatch(match)) return false;
  if (isKickoffBeforeFreezeLine(match.kickoff_at, serverNow, policy)) return true;
  const settledAt = match.settled_at;
  if (settledAt === null || settledAt === undefined) return false;
  const settledMs = settledAt.getTime();
  return Number.isFinite(settledMs) && settledMs < serverNow.getTime() - SETTLED_GRACE_MS;
}

/** 是否处于已终结终态（不判断时间线）。 */
export function isTerminalMatch(
  match: Pick<Match, "match_status" | "settlement_status" | "result_version">,
): boolean {
  if (match.match_status === MatchStatus.Cancelled || match.match_status === MatchStatus.Abandoned) {
    return true;
  }
  if (match.match_status !== MatchStatus.Finished) return false;
  return (
    match.result_version > 0 ||
    match.settlement_status === SettlementStatus.Settled ||
    match.settlement_status === SettlementStatus.Voided
  );
}

/** 已完赛且已结算 / 已作废（含 result_version > 0 的终态保护窗口）。 */
export function isSettledTerminalMatch(
  match: Pick<Match, "match_status" | "settlement_status" | "result_version">,
): boolean {
  return (
    match.match_status === MatchStatus.Finished &&
    match.result_version > 0 &&
    (match.settlement_status === SettlementStatus.Settled ||
      match.settlement_status === SettlementStatus.Voided)
  );
}
