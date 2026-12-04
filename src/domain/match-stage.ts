export const MatchStage = {
  Group: "group",
  Playoff: "playoff",
  RoundOf16: "round_of_16",
  QuarterFinal: "quarter_final",
  SemiFinal: "semi_final",
  Final: "final",
} as const;
export type MatchStage = (typeof MatchStage)[keyof typeof MatchStage];

const HALF_FINAL_PATTERN = /(?:^|[^0-9])1\/2(?:[^0-9]|$)|(?:^|[^0-9])1\s+2\s+finals?\b/;
const QUARTER_FINAL_PATTERN = /(?:^|[^0-9])1\/4(?:[^0-9]|$)|(?:^|[^0-9])1\s+4\s+finals?\b/;
const ROUND_OF_16_FRACTION_PATTERN = /(?:^|[^0-9])1\/8(?:[^0-9]|$)|(?:^|[^0-9])1\s+8\s+finals?\b/;
const EIGHTH_FINAL_PATTERN = /\b(?:eighth|8th)[\s_-]*finals?\b/;
const NON_FINAL_PATTERN =
  /(?:^|[^0-9])1\/(?:16|32|64|128|256)(?:[^0-9]|$)|(?:^|[^0-9])1\s+(?:16|32|64|128|256)\s+finals?\b|\b(?:round\s+of|last)\s+(?:32|64|128)\b|\b(?:play(?:\s*off|off)s?|play(?:\s*out|out)s?|preliminary|qualifying|qualification|third|3rd|consolation|relegation|promotion|bronze|classification)\b/;
const PURE_FINAL_PATTERN = /\bfinals?\b/;

/**
 * 从 provider 原始轮次名推导杯赛阶段。
 * semi / quarter / round of 16 / group 必须先于 final，且判 final 前须排除
 * 1/16、1/32、play-off、preliminary、third-place 等非纯决赛修饰词，
 * 避免将早期淘汰赛或附加赛误判为决赛而触发提前收官。
 */
export function deriveMatchStage(roundName: string | null | undefined): MatchStage | null {
  if (roundName == null) {
    return null;
  }
  const normalized = roundName.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  const spaced = normalized.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (normalized.includes("semi") || HALF_FINAL_PATTERN.test(spaced)) {
    return MatchStage.SemiFinal;
  }
  if (normalized.includes("quarter") || QUARTER_FINAL_PATTERN.test(spaced)) {
    return MatchStage.QuarterFinal;
  }
  if (
    spaced.includes("round of 16") ||
    spaced.includes("last 16") ||
    ROUND_OF_16_FRACTION_PATTERN.test(spaced) ||
    EIGHTH_FINAL_PATTERN.test(normalized)
  ) {
    return MatchStage.RoundOf16;
  }
  if (spaced.includes("group")) {
    return MatchStage.Group;
  }
  if (/\bplay\s*-?\s*offs?\b/.test(spaced)) {
    return MatchStage.Playoff;
  }
  if (NON_FINAL_PATTERN.test(spaced)) {
    return null;
  }
  if (PURE_FINAL_PATTERN.test(spaced)) {
    return MatchStage.Final;
  }
  return null;
}
