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

const { formatRound, formatKickoff, formatShanghaiDate, formatLeagueName, pickDisplayScore } = presentation;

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

  it("prioritizes stage labels when stage is provided", () => {
    expect(formatRound("group-stage-1", "champions_league", "group", "Group Stage - 1")).toBe("小组赛");
    expect(formatRound("playoff-round", "champions_league", "playoff", "playoff-round")).toBe("附加赛");
    expect(formatRound("round-of-16", "fa_cup", "round_of_16", "Round of 16")).toBe("1/8 决赛");
    expect(formatRound("quarter-finals", "fa_cup", "quarter_final", "Quarter-finals")).toBe("1/4 决赛");
    expect(formatRound("semi-finals", "fa_cup", "semi_final", "Semi-finals")).toBe("半决赛");
    expect(formatRound("07", "fa_cup", "final", "07")).toBe("决赛");
  });

  it("maps matchday-style Champions League rounds to knockout labels", () => {
    expect(formatRound("matchday-17", "champions_league")).toBe("决赛");
    expect(formatRound("Matchday 17", "champions_league")).toBe("决赛");
    expect(formatRound(17, "champions_league")).toBe("决赛");
    expect(formatRound("17", "champions_league")).toBe("决赛");
    expect(formatRound("matchday_01", "champions_league")).toBe("第 1 轮");
    expect(formatRound("matchday-1", "champions_league")).toBe("第 1 轮");
    expect(formatRound("09", "champions_league")).toBe("附加赛 首回合");
    expect(formatRound("11", "champions_league")).toBe("1/8 决赛 首回合");
    expect(formatRound("15", "champions_league")).toBe("半决赛 首回合");
    expect(formatRound("17", "premier_league")).toBe("第 17 轮");
    expect(formatRound("matchday-17", "premier_league")).toBe("第 17 轮");
    expect(formatRound("01", "champions_league", undefined, "Matchday 17")).toBe("决赛");
  });

  it("maps common English knockout rounds when stage is absent and keeps 2-arg compatibility", () => {
    expect(formatRound("semi-finals", "fa_cup")).toBe("半决赛");
    expect(formatRound("quarter-finals", "fa_cup")).toBe("1/4 决赛");
    expect(formatRound("final", "fa_cup")).toBe("决赛");
    expect(formatRound("round-of-16", "champions_league")).toBe("1/8 决赛");
    expect(formatRound("group-stage-1", "fa_cup")).toBe("小组赛");
    expect(formatRound("custom-slug", "fa_cup", null, "Quarter-finals")).toBe("1/4 决赛");
    expect(formatRound(11, "champions_league")).toBe("1/8 决赛 首回合");
    expect(formatRound(636, "champions_league")).toBe("附加赛");
    expect(formatRound("17", "champions_league", null, null)).toBe("决赛");
    expect(formatRound("01", "premier_league", null, "Regular Season - 1")).toBe("第 1 轮");
  });

  it("maps English cup rounds such as ordinal rounds, play-offs, qualifying, preliminary, and third-place into Chinese", () => {
    expect(formatRound("3rd-round", "fa_cup", null, "3rd Round")).toBe("第 3 轮");
    expect(formatRound("1st-round", "fa_cup")).toBe("第 1 轮");
    expect(formatRound("round-5", "fa_cup", null, "Round 5")).toBe("第 5 轮");
    expect(formatRound("first-round", "fa_cup")).toBe("第 1 轮");
    expect(formatRound("1/16-finals", "fa_cup", null, "1/16 Finals")).toBe("1/16 决赛");
    expect(formatRound("round-of-32", "fa_cup")).toBe("1/16 决赛");
    expect(formatRound("play-offs", "champions_league")).toBe("附加赛");
    expect(formatRound("knockout-phase-play-offs", "champions_league")).toBe("附加赛");
    expect(formatRound("third-place-final", "fa_cup")).toBe("三四名决赛");
    expect(formatRound("preliminary-final", "fa_cup")).toBe("预赛");
    expect(formatRound("preliminary-round", "fa_cup")).toBe("预赛");
    expect(formatRound("qualifying-round", "fa_cup")).toBe("资格赛");
    expect(formatRound("consolation-final", "fa_cup")).toBe("consolation-final");
  });

  it("maps fractional cup round slugs and texts without falling back to final", () => {
    expect(formatRound("1-16-finals", "fa_cup", null, "1/16 Finals")).toBe("1/16 决赛");
    expect(formatRound("1-16-finals", "fa_cup", null, "1/16 Finals")).not.toBe("决赛");
    expect(formatRound("1-16-finals", "fa_cup")).toBe("1/16 决赛");
    expect(formatRound("1-32-finals", "fa_cup", null, "1/32-finals")).toBe("1/32 决赛");
    expect(formatRound("1-64-finals", "fa_cup")).toBe("1/64 决赛");
    expect(formatRound("1-128-finals", "fa_cup")).toBe("1/128 决赛");
    expect(formatRound("1-8-finals", "fa_cup")).toBe("1/8 决赛");
    expect(formatRound("1-4-finals", "fa_cup")).toBe("1/4 决赛");
    expect(formatRound("1-2-finals", "fa_cup")).toBe("半决赛");
    expect(formatRound("final", "fa_cup")).toBe("决赛");
    expect(formatRound("cup-final", "fa_cup", null, "Cup Final")).toBe("决赛");
    expect(formatRound("07", "fa_cup", "final", "07")).toBe("决赛");
    expect(formatRound("semi-finals", "fa_cup")).toBe("半决赛");
    expect(formatRound("round-of-16", "fa_cup", "round_of_16", "Round of 16")).toBe("1/8 决赛");
    expect(formatRound("2021/22", "fa_cup")).toBe("2021/22");
    expect(formatRound("2021/22-final", "fa_cup", null, "2021/22 Final")).toBe("决赛");
  });
});

describe("formatLeagueName", () => {
  it("maps all 6 domestic cups and 7 leagues to Chinese short names", () => {
    expect(formatLeagueName("fa_cup")).toBe("足总杯");
    expect(formatLeagueName("efl_cup")).toBe("联赛杯");
    expect(formatLeagueName("copa_del_rey")).toBe("国王杯");
    expect(formatLeagueName("coppa_italia")).toBe("意大利杯");
    expect(formatLeagueName("dfb_pokal")).toBe("德国杯");
    expect(formatLeagueName("coupe_de_france")).toBe("法国杯");
    expect(formatLeagueName("premier_league")).toBe("英超");
    expect(formatLeagueName("fa_cup", "英格兰足总杯")).toBe("英格兰足总杯");
  });
});

describe("formatKickoff", () => {
  it("formats kickoff in Beijing time without locale APIs", () => {
    disableLocaleFormatting();
    expect(formatKickoff("2026-10-06T04:00:00.000Z")).toBe("10月6日 周二 12:00");
    expect(formatKickoff("2026-10-06T15:59:00.000Z")).toBe("10月6日 周二 23:59");
    expect(formatKickoff("2026-10-06T16:05:00.000Z")).toBe("10月7日 周三 00:05");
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

describe("pickDisplayScore", () => {
  it("prefers live score only while the match is live", () => {
    expect(pickDisplayScore({
      match_status: "live",
      live_home_score: 1,
      live_away_score: 2,
      regular_home_score: null,
      regular_away_score: null,
    })).toEqual({ home: 1, away: 2 });

    expect(pickDisplayScore({
      match_status: "finished",
      live_home_score: 1,
      live_away_score: 2,
      regular_home_score: 3,
      regular_away_score: 2,
    })).toEqual({ home: 3, away: 2 });
    expect(pickDisplayScore({ match_status: "scheduled" })).toBeNull();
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

  it("returns null when only the regular score is present or all scores are missing", () => {
    expect(formatScoreLine({
      regular_home_score: 2,
      regular_away_score: 2,
    })).toBeNull();
    expect(formatScoreLine({
      regular_home_score: null,
      regular_away_score: null,
    })).toBeNull();
    expect(formatScoreLine(null)).toBeNull();
  });

  it("formats live extra-time and penalty segments when regular scores are null", () => {
    expect(formatScoreLine({
      regular_home_score: null,
      regular_away_score: null,
      penalty_home_score: 3,
      penalty_away_score: 2,
    })).toBe("点球 3 : 2");

    expect(formatScoreLine({
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: 1,
      extra_away_score: 0,
    })).toBe("加时 +1 : +0");

    expect(formatScoreLine({
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: 1,
      extra_away_score: 0,
      penalty_home_score: 4,
      penalty_away_score: 3,
    })).toBe("加时 +1 : +0 · 点球 4 : 3");
  });
});
