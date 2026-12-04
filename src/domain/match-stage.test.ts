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
    ["playoff-round", MatchStage.Playoff],
    ["Play-offs", MatchStage.Playoff],
    ["Regular Season - 14", null],
    ["Semi-finals Final", MatchStage.SemiFinal],
    ["Round of 16 Final", MatchStage.RoundOf16],
    ["", null],
    ["   ", null],
    ["  Final  ", MatchStage.Final],
    ["FINAL", MatchStage.Final],
    ["Cup Final", MatchStage.Final],
    ["Grand Final", MatchStage.Final],
    ["Final - Leg 1", MatchStage.Final],
    ["2025/26 Final", MatchStage.Final],
    ["2021/22 Final", MatchStage.Final],
    ["1/2-finals", MatchStage.SemiFinal],
    ["1/2 Final", MatchStage.SemiFinal],
    ["1/4-finals", MatchStage.QuarterFinal],
    ["1/4 Final", MatchStage.QuarterFinal],
    ["eighth-finals", MatchStage.RoundOf16],
    ["Eighth-final", MatchStage.RoundOf16],
    ["Eighth Final", MatchStage.RoundOf16],
    ["8th Finals", MatchStage.RoundOf16],
    ["1/16-finals", null],
    ["1/32-finals", null],
    ["1/64-finals", null],
    ["1/128-finals", null],
    ["1-16-finals", null],
    ["1-32-finals", null],
    ["1-64-finals", null],
    ["1-128-finals", null],
    ["1-256-finals", null],
    ["1_16_finals", null],
    ["1 16 Finals", null],
    ["1 32 Final", null],
    ["1-2-finals", MatchStage.SemiFinal],
    ["1 2 Final", MatchStage.SemiFinal],
    ["1-4-finals", MatchStage.QuarterFinal],
    ["1 4 Final", MatchStage.QuarterFinal],
    ["1-8-finals", MatchStage.RoundOf16],
    ["1 8 Finals", MatchStage.RoundOf16],
    ["Round 1 - 2", null],
    ["Group 1 - 4", MatchStage.Group],
    ["2021-22 Final", MatchStage.Final],
    ["Round of 32 Finals", null],
    ["Round of 64 Finals", null],
    ["Play-off Final", MatchStage.Playoff],
    ["Playoff Final", MatchStage.Playoff],
    ["Preliminary Final", null],
    ["Qualifying Final", null],
    ["Third Place Final", null],
    ["3rd Place Final", null],
    ["Consolation Final", null],
  ] as const)("round %j → %s", (roundName, expected) => {
    expect(deriveMatchStage(roundName)).toBe(expected);
  });

  it("null 与 undefined 返回 null", () => {
    expect(deriveMatchStage(null)).toBeNull();
    expect(deriveMatchStage(undefined)).toBeNull();
  });
});
