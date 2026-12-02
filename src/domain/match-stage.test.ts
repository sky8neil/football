import { describe, expect, it } from "vitest";
import { deriveMatchStage, MatchStage } from "./match-stage.js";

describe("deriveMatchStage", () => {
  it.each([
    ["Final", MatchStage.Final],
    ["Semi-finals", MatchStage.SemiFinal],
    ["Quarter-finals", MatchStage.QuarterFinal],
    ["Round of 16", MatchStage.RoundOf16],
    ["Last 16", MatchStage.RoundOf16],
    ["1/8", MatchStage.RoundOf16],
    ["Group Stage", MatchStage.Group],
    ["Regular Season - 14", null],
    ["Semi-finals Final", MatchStage.SemiFinal],
    ["Round of 16 Final", MatchStage.RoundOf16],
    ["", null],
    ["   ", null],
    ["  Final  ", MatchStage.Final],
    ["FINAL", MatchStage.Final],
  ] as const)("round %j → %s", (roundName, expected) => {
    expect(deriveMatchStage(roundName)).toBe(expected);
  });

  it("null 与 undefined 返回 null", () => {
    expect(deriveMatchStage(null)).toBeNull();
    expect(deriveMatchStage(undefined)).toBeNull();
  });
});
