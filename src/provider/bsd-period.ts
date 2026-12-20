/**
 * BSD event `period` 归一化。
 *
 * 真实 API（2026-12-03 核对）返回的 period 枚举为：
 * 1st_half / halftime / 2nd_half / extra_time / FT / null。
 * 部分接口和历史快照还会出现 1H / HT / 2H / ET / AET / ET_HT / PEN 等别名，
 * 这里统一成 adapter 内部使用的 canonical period，避免各分支各写一套字符串判断。
 */
export type BsdCanonicalPeriod = "1H" | "HT" | "2H" | "ET" | "ET_HT" | "PEN" | "FT";

export function normalizeBsdPeriod(value: unknown): BsdCanonicalPeriod | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  switch (normalized) {
    case "1H":
    case "1T":
    case "1ST_HALF":
    case "FIRST_HALF":
      return "1H";
    case "HT":
    case "MT":
    case "HALF_TIME":
    case "HALFTIME":
      return "HT";
    case "2H":
    case "2T":
    case "2ND_HALF":
    case "SECOND_HALF":
      return "2H";
    case "ET":
    case "AET":
    case "ET1":
    case "ET2":
    case "ET_1":
    case "ET_2":
    case "EXTRA_TIME":
    case "EXTRATIME":
      return "ET";
    case "ET_HT":
    case "ETHT":
    case "EXTRA_TIME_HALF_TIME":
      return "ET_HT";
    case "P":
    case "PEN":
    case "PENS":
    case "PENALTIES":
      return "PEN";
    case "FT":
    case "FULL_TIME":
    case "FULLTIME":
      return "FT";
    default:
      return null;
  }
}

/** period 缺失时，用 status 反推半场阶段（BSD 的 status 本身也带 1st_half/2nd_half/halftime）。 */
export function bsdPeriodFromStatus(status: unknown): BsdCanonicalPeriod | null {
  if (typeof status !== "string") return null;
  switch (status.trim().toLowerCase()) {
    case "1st_half":
      return "1H";
    case "halftime":
      return "HT";
    case "2nd_half":
      return "2H";
    case "extratime":
    case "extra_time":
      return "ET";
    // 注意：inprogress 不区分上下半场/加时，交由 deriveBsdLivePhase 结合分钟推断。
    default:
      return null;
  }
}

export type BsdMatchStageKind =
  | "regular_in_play"
  | "regular_ended"
  | "extra_time_in_play"
  | "penalties_in_play"
  | "final"
  | "paused_or_interrupted"
  | "unknown";

export interface BsdStageClassificationInput {
  status?: string | null;
  period?: string | null;
  current_minute?: number | null;
  injury_time?: number | null;
  has_extra_time_score?: boolean;
  has_penalty_shootout?: boolean;
  /** 上游是否给出了明确的常规时间结束标记（不含仅 90' 或补时中）。 */
  regular_time_ended?: boolean;
}

const PAUSED_OR_INTERRUPTED_STATUSES = new Set([
  "paused",
  "interrupted",
  "suspended",
  "abandoned",
  "postponed",
  "cancelled",
  "canceled",
  "delayed",
  "int",
  "susp",
  "pst",
  "canc",
  "abd",
]);

const REGULAR_ENDED_PERIODS = new Set([
  "AFTER_90",
  "END_OF_REGULATION",
  "REGULATION_ENDED",
  "REGULAR_TIME_ENDED",
  "AWAITING_ET",
  "BEFORE_ET",
  "ET_WAIT",
]);

/**
 * 区分 BSD 比赛阶段：常规进行中 / 常规明确结束 / 加时进行中 / 点球进行中 / 最终态 / 暂停或中断。
 * 严格约束：仅 90'、仍在伤停补时、暂停或中断一律不判定为 regular_ended。
 */
export function classifyBsdStage(input: BsdStageClassificationInput): BsdMatchStageKind {
  const statusLower = typeof input.status === "string" ? input.status.trim().toLowerCase() : "";
  const rawPeriodUpper = typeof input.period === "string"
    ? input.period.trim().toUpperCase().replace(/[\s-]+/g, "_")
    : "";

  if (PAUSED_OR_INTERRUPTED_STATUSES.has(statusLower)) {
    return "paused_or_interrupted";
  }

  const period = normalizeBsdPeriod(input.period) ?? bsdPeriodFromStatus(statusLower);

  if (statusLower === "finished" || statusLower === "ft") {
    return "final";
  }
  if (statusLower === "aet") {
    return "final";
  }

  if (statusLower === "penalties" || statusLower === "pen" || statusLower === "p") {
    return "penalties_in_play";
  }
  if (period === "PEN" || input.has_penalty_shootout === true) {
    return "penalties_in_play";
  }

  if (
    statusLower === "extratime" ||
    statusLower === "extra_time" ||
    statusLower === "et" ||
    period === "ET" ||
    period === "ET_HT" ||
    input.has_extra_time_score === true
  ) {
    return "extra_time_in_play";
  }

  if (input.regular_time_ended === true || REGULAR_ENDED_PERIODS.has(rawPeriodUpper)) {
    return "regular_ended";
  }

  if (
    period === "1H" ||
    period === "HT" ||
    period === "2H" ||
    statusLower === "1st_half" ||
    statusLower === "halftime" ||
    statusLower === "2nd_half" ||
    statusLower === "live" ||
    statusLower === "inprogress" ||
    statusLower === "in_play"
  ) {
    return "regular_in_play";
  }

  if (period === "FT") {
    return "final";
  }

  return "unknown";
}
