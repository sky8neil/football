export const MatchStage = {
  Group: "group",
  RoundOf16: "round_of_16",
  QuarterFinal: "quarter_final",
  SemiFinal: "semi_final",
  Final: "final",
} as const;
export type MatchStage = (typeof MatchStage)[keyof typeof MatchStage];

/**
 * 从 provider 原始轮次名推导杯赛阶段。
 * semi / quarter / round of 16 / group 必须先于 final，
 * 否则 "Semi-finals"、"Quarter-finals"、"Round of 16 Final" 会被判成决赛。
 */
export function deriveMatchStage(roundName: string | null | undefined): MatchStage | null {
  if (roundName == null) {
    return null;
  }
  const normalized = roundName.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.includes("semi")) {
    return MatchStage.SemiFinal;
  }
  if (normalized.includes("quarter")) {
    return MatchStage.QuarterFinal;
  }
  if (
    normalized.includes("round of 16") ||
    normalized.includes("last 16") ||
    normalized.includes("1/8")
  ) {
    return MatchStage.RoundOf16;
  }
  if (normalized.includes("group")) {
    return MatchStage.Group;
  }
  if (normalized.includes("final")) {
    return MatchStage.Final;
  }
  return null;
}
