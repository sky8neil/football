import { describe, expect, it } from "vitest";
import { bsdPeriodFromStatus, normalizeBsdPeriod } from "./bsd-period.js";

describe("normalizeBsdPeriod", () => {
  it.each([
    ["1H", "1H"],
    ["1h", "1H"],
    ["1st_half", "1H"],
    ["1T", "1H"],
    [" 1st_half ", "1H"],
    ["first half", "1H"],
    ["first_half", "1H"],
    ["HT", "HT"],
    ["ht", "HT"],
    ["halftime", "HT"],
    ["half-time", "HT"],
    ["MT", "HT"],
    ["2H", "2H"],
    ["2T", "2H"],
    ["2nd_half", "2H"],
    ["second half", "2H"],
    ["ET", "ET"],
    ["AET", "ET"],
    ["ET1", "ET"],
    ["ET2", "ET"],
    ["extratime", "ET"],
    ["extra_time", "ET"],
    ["extra-time", "ET"],
    ["ET_HT", "ET_HT"],
    ["ETHT", "ET_HT"],
    ["P", "PEN"],
    ["PEN", "PEN"],
    ["pens", "PEN"],
    ["penalties", "PEN"],
    ["FT", "FT"],
    ["fulltime", "FT"],
    ["full time", "FT"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeBsdPeriod(input)).toBe(expected);
  });

  it("returns null for missing or unknown periods", () => {
    expect(normalizeBsdPeriod(null)).toBeNull();
    expect(normalizeBsdPeriod(undefined)).toBeNull();
    expect(normalizeBsdPeriod("")).toBeNull();
    expect(normalizeBsdPeriod("break")).toBeNull();
    expect(normalizeBsdPeriod(42)).toBeNull();
  });
});

describe("bsdPeriodFromStatus", () => {
  it("derives the half from BSD live status values", () => {
    expect(bsdPeriodFromStatus("1st_half")).toBe("1H");
    expect(bsdPeriodFromStatus("halftime")).toBe("HT");
    expect(bsdPeriodFromStatus("2nd_half")).toBe("2H");
    expect(bsdPeriodFromStatus("extratime")).toBe("ET");
    expect(bsdPeriodFromStatus("inprogress")).toBeNull();
    expect(bsdPeriodFromStatus("delayed")).toBeNull();
  });
});
