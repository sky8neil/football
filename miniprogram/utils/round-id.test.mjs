import { describe, expect, it } from "vitest";
import {
  ROUND_ID_MAX_LENGTH,
  normalizeRoundIdInput,
  normalizeRoundId,
  isValidRoundId,
} from "./round-id.js";

describe("round-id utility", () => {
  it("normalizes input types without doing any numeric conversion", () => {
    expect(normalizeRoundIdInput("  001  ")).toBe("001");
    expect(normalizeRoundIdInput(12)).toBe("12");
    expect(normalizeRoundIdInput(0)).toBe("0");
    expect(normalizeRoundIdInput("")).toBe("");
    expect(normalizeRoundIdInput("   ")).toBe("");
    expect(normalizeRoundIdInput(null)).toBe("");
    expect(normalizeRoundIdInput(undefined)).toBe("");
    expect(normalizeRoundIdInput(Number.NaN)).toBe("");
    expect(normalizeRoundIdInput(Number.POSITIVE_INFINITY)).toBe("");
    expect(normalizeRoundIdInput({})).toBe("");
  });

  it.each([
    ["1", "01", "1"],
    ["01", "01", "01"],
    ["001", "001", "001"],
    ["0001", "0001", "0001"],
    ["0100", "0100", "0100"],
    ["636", "636", "636"],
    ["1234", "1234", "1234"],
    ["1st-round", "1st-round", "1st-round"],
    ["3rd-round", "3rd-round", "3rd-round"],
    ["1-8-finals", "1-8-finals", "1-8-finals"],
    ["matchday-17", "matchday-17", "matchday-17"],
    ["Semi_Final", "Semi_Final", "Semi_Final"],
  ])("keeps business round %s while padding only unsigned single digits", (input, unsigned, signed) => {
    expect(normalizeRoundId(input)).toBe(unsigned);
    expect(normalizeRoundId(input, { preserveSingleDigit: true })).toBe(signed);
    expect(normalizeRoundIdInput(input)).toBe(input);
  });

  it("returns null for empty values", () => {
    expect(normalizeRoundId("")).toBeNull();
    expect(normalizeRoundId("   ")).toBeNull();
    expect(normalizeRoundId(null)).toBeNull();
    expect(normalizeRoundId(undefined)).toBeNull();
  });

  it("accepts the 64-character boundary and rejects invalid shapes", () => {
    const sixtyFour = "a".repeat(ROUND_ID_MAX_LENGTH);
    expect(isValidRoundId(sixtyFour)).toBe(true);
    expect(isValidRoundId("a".repeat(ROUND_ID_MAX_LENGTH + 1))).toBe(false);
    expect(isValidRoundId("00001")).toBe(false);
    expect(isValidRoundId("12345")).toBe(false);
    expect(isValidRoundId("semi final")).toBe(false);
    expect(isValidRoundId("semi/final")).toBe(false);
    expect(isValidRoundId("")).toBe(false);
    expect(isValidRoundId(null)).toBe(false);
    expect(isValidRoundId(12345)).toBe(false);
  });

  it("does not mutate leading zeros, case or separators", () => {
    expect(normalizeRoundIdInput("001")).toBe("001");
    expect(normalizeRoundIdInput("MIXED_Case-01")).toBe("MIXED_Case-01");
    expect(normalizeRoundIdInput("1-8-finals")).toBe("1-8-finals");
  });
});
