import { AnomalyType, SettlementStatus } from "../domain/enums.js";
import type { Anomaly, Match } from "../domain/types.js";

const WAITING_ALERT_MINUTES = 30;
const PERSISTENT_OCCURRENCE_THRESHOLD = 3;
const PERSISTENT_MINUTES_THRESHOLD = 45;

export interface SettlementHealthInput {
  now: Date;
  /** finished 且 settlement_status 为 waiting 的比赛。 */
  waiting: readonly Match[];
  /** status=open 且 blocking=true 的异常。 */
  openBlocking: readonly Anomaly[];
  /** findPage 是否还有下一页；true 表示计数是截断值。 */
  openBlockingTruncated?: boolean;
  /** findSettlementTodos 是否可能截断。 */
  waitingTruncated?: boolean;
}

export interface UnexpectedProviderStatusGroup {
  provider_status: string;
  count: number;
  max_occurrence: number;
  oldest_minutes: number | null;
}

export interface SettlementHealthSummary {
  finished_waiting: number;
  waiting_over_30m: number;
  oldest_waiting_minutes: number | null;
  open_blocking_anomalies: number;
  open_blocking_anomalies_truncated: boolean;
  unexpected_provider_status: UnexpectedProviderStatusGroup[];
  persisting_unexpected_provider_status: boolean;
  waiting_truncated: boolean;
  alert: boolean;
  alert_reasons: string[];
}

function minutesSince(now: Date, value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null;
  const ms = now.getTime() - value.getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor(ms / 60_000));
}

function isWaiting(match: Match): boolean {
  return match.settlement_status === SettlementStatus.Waiting;
}

export function buildSettlementHealth(input: SettlementHealthInput): SettlementHealthSummary {
  const waiting = input.waiting.filter(isWaiting);
  const waitingAges = waiting.map((match) =>
    minutesSince(input.now, match.finish_detected_at ?? match.updated_at),
  );
  const oldestWaitingMinutes = waitingAges.reduce<number | null>((oldest, age) => {
    if (age === null) return oldest;
    return oldest === null ? age : Math.max(oldest, age);
  }, null);
  const waitingOver30m = waitingAges.filter(
    (age): age is number => age !== null && age >= WAITING_ALERT_MINUTES,
  ).length;

  const unexpectedGroups = new Map<string, UnexpectedProviderStatusGroup>();
  for (const anomaly of input.openBlocking) {
    if (anomaly.type !== AnomalyType.UnexpectedProviderStatus) continue;
    const rawStatus = anomaly.details?.provider_status ?? anomaly.details?.status;
    const providerStatus = typeof rawStatus === "string" && rawStatus.length > 0
      ? rawStatus
      : "unknown";
    const age = minutesSince(input.now, anomaly.first_seen_at);
    const existing = unexpectedGroups.get(providerStatus);
    if (existing === undefined) {
      unexpectedGroups.set(providerStatus, {
        provider_status: providerStatus,
        count: 1,
        max_occurrence: anomaly.occurrence_count,
        oldest_minutes: age,
      });
      continue;
    }
    existing.count += 1;
    existing.max_occurrence = Math.max(existing.max_occurrence, anomaly.occurrence_count);
    if (age !== null) {
      existing.oldest_minutes = existing.oldest_minutes === null
        ? age
        : Math.max(existing.oldest_minutes, age);
    }
  }

  const unexpected = [...unexpectedGroups.values()].sort((left, right) => {
    if (left.count !== right.count) return right.count - left.count;
    return right.max_occurrence - left.max_occurrence;
  });
  const persisting = unexpected.some(
    (group) =>
      group.max_occurrence >= PERSISTENT_OCCURRENCE_THRESHOLD ||
      (group.oldest_minutes !== null && group.oldest_minutes >= PERSISTENT_MINUTES_THRESHOLD),
  );

  const alertReasons: string[] = [];
  if (waitingOver30m > 0) {
    alertReasons.push(`finished_waiting_over_30m=${waitingOver30m}`);
  }
  if (input.openBlockingTruncated === true || input.openBlocking.length > 0) {
    alertReasons.push(`open_blocking_anomalies=${input.openBlocking.length}${input.openBlockingTruncated === true ? "+" : ""}`);
  }
  if (persisting) {
    alertReasons.push("unexpected_provider_status_persisting");
  }

  return {
    finished_waiting: waiting.length,
    waiting_over_30m: waitingOver30m,
    oldest_waiting_minutes: oldestWaitingMinutes,
    open_blocking_anomalies: input.openBlocking.length,
    open_blocking_anomalies_truncated: input.openBlockingTruncated === true,
    unexpected_provider_status: unexpected,
    persisting_unexpected_provider_status: persisting,
    waiting_truncated: input.waitingTruncated === true,
    alert: alertReasons.length > 0,
    alert_reasons: alertReasons,
  };
}
