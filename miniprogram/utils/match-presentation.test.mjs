import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));

const presentation = (() => {
  const module = { exports: {} };
  const factory = runInThisContext(
    `(function(module, exports) {\n${readFileSync(join(HERE, "match-presentation.js"), "utf8")}\n})`,
    { filename: join(HERE, "match-presentation.js") },
  );
  factory(module, module.exports);
  return module.exports;
})();

const { formatRound, formatKickoff, formatShanghaiDate } = presentation;

const originalLocaleString = Date.prototype.toLocaleString;
const originalLocaleDateString = Date.prototype.toLocaleDateString;

afterEach(() => {
  Date.prototype.toLocaleString = originalLocaleString;
  Date.prototype.toLocaleDateString = originalLocaleDateString;
});

function disableLocaleFormatting() {
  Date.prototype.toLocaleString = () => {
    throw new RangeError("locale data missing");
  };
  Date.prototype.toLocaleDateString = () => {
    throw new RangeError("locale data missing");
  };
}

describe("formatRound", () => {
  it("formats a numeric round as 第 N 轮", () => {
    expect(formatRound(10)).toBe("第 10 轮");
    expect(formatRound("10")).toBe("第 10 轮");
  });

  it("keeps labeled rounds and knockout stages unchanged", () => {
    expect(formatRound("第10轮")).toBe("第10轮");
    expect(formatRound("半决赛")).toBe("半决赛");
    expect(formatRound("1/4决赛")).toBe("1/4决赛");
  });

  it("returns an empty string for missing or blank values", () => {
    expect(formatRound("")).toBe("");
    expect(formatRound(null)).toBe("");
    expect(formatRound(undefined)).toBe("");
    expect(formatRound("   ")).toBe("");
  });

  it("trims surrounding whitespace before formatting", () => {
    expect(formatRound(" 10 ")).toBe("第 10 轮");
    expect(formatRound(" 半决赛 ")).toBe("半决赛");
    expect(formatRound(" 第10轮 ")).toBe("第10轮");
  });
});

describe("formatKickoff", () => {
  it("formats kickoff in Beijing time without locale APIs", () => {
    disableLocaleFormatting();
    expect(formatKickoff("2026-10-06T04:00:00.000Z")).toBe("10月6日周二 12:00");
    expect(formatKickoff("2026-10-06T15:59:00.000Z")).toBe("10月6日周二 23:59");
    expect(formatKickoff("2026-10-06T16:05:00.000Z")).toBe("10月7日周三 00:05");
  });

  it("returns an empty string for invalid values", () => {
    disableLocaleFormatting();
    expect(formatKickoff("")).toBe("");
    expect(formatKickoff(null)).toBe("");
    expect(formatKickoff("not-a-date")).toBe("");
  });
});

describe("formatShanghaiDate", () => {
  it("formats the Beijing calendar date without locale APIs", () => {
    disableLocaleFormatting();
    expect(formatShanghaiDate("2026-11-06T19:50:00.000Z")).toBe("2026/11/07");
    expect(formatShanghaiDate("2026-11-06T15:59:00.000Z")).toBe("2026/11/06");
    expect(formatShanghaiDate("2026-01-01T16:00:00.000Z")).toBe("2026/01/02");
  });

  it("returns an empty string for invalid values", () => {
    disableLocaleFormatting();
    expect(formatShanghaiDate("")).toBe("");
    expect(formatShanghaiDate(undefined)).toBe("");
    expect(formatShanghaiDate("not-a-date")).toBe("");
  });
});

const { formatLiveLabel, formatScoreLine } = presentation;

describe("formatLiveLabel", () => {
  it("formats the first half at minute 38", () => {
    expect(formatLiveLabel({ live_phase: "first_half", display_minute: 38 })).toBe("上半场 38'");
  });

  it("formats first-half stoppage as 45 plus added time", () => {
    expect(formatLiveLabel({
      live_phase: "first_half_stoppage",
      display_minute: 45,
      stoppage_time: 3,
    })).toBe("上半场 45'+3");
  });

  it("formats halftime", () => {
    expect(formatLiveLabel({ live_phase: "halftime" })).toBe("中场休息");
  });

  it("formats the first extra-time half", () => {
    expect(formatLiveLabel({ live_phase: "et_first_half", display_minute: 98 })).toBe("加时上 98'");
  });

  it("formats a penalty shootout", () => {
    expect(formatLiveLabel({ live_phase: "penalties" })).toBe("点球大战");
  });

  it("formats a finish after extra time", () => {
    expect(formatLiveLabel({ live_phase: "aet" })).toBe("加时完场");
  });

  it("returns null when live_phase is missing", () => {
    expect(formatLiveLabel({})).toBeNull();
    expect(formatLiveLabel({ live_phase: null })).toBeNull();
  });
});

describe("formatScoreLine", () => {
  it("adds extra-time net goals onto the regular score and appends penalties", () => {
    expect(formatScoreLine({
      regular_home_score: 2,
      regular_away_score: 2,
      extra_home_score: 1,
      extra_away_score: 0,
      penalty_home_score: 4,
      penalty_away_score: 3,
    })).toBe("90分钟 2 : 2 · 加时 3 : 2 · 点球 4 : 3");
  });

  it("returns null when only the regular score is present", () => {
    expect(formatScoreLine({
      regular_home_score: 2,
      regular_away_score: 2,
    })).toBeNull();
  });

  it("returns null when the regular score is missing", () => {
    expect(formatScoreLine({
      extra_home_score: 1,
      extra_away_score: 0,
      penalty_home_score: 4,
      penalty_away_score: 3,
    })).toBeNull();
  });
});
