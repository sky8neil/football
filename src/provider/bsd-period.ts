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
