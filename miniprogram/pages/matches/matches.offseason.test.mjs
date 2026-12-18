import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const template = readFileSync(join(HERE, "matches.wxml"), "utf8");
const saved = Object.fromEntries(["Page", "wx"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const status = (league_id, phase, extra = {}) => ({
  league_id,
  phase,
  active_season_id: "2026",
  has_live_match: false,
  next_kickoff_at: null,
  next_matchday: null,
  next_season_kickoff_at: null,
  champion_team_name: null,
  ...extra,
});
const response = (data) => ({ statusCode: 200, data });
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

function createPage({ statuses = [status("chinese_super_league", "completed", { champion_team_name: "上海海港" }), status("la_liga", "in_season")], getLeagueStatus, listMatches } = {}) {
  let definition;
  const switchTab = vi.fn();
  const navigateTo = vi.fn();
  const storage = new Map();
  Object.defineProperty(globalThis, "Page", { value: (value) => { definition = value; }, configurable: true });
  Object.defineProperty(globalThis, "wx", {
    value: {
      switchTab,
      navigateTo,
      stopPullDownRefresh: vi.fn(),
      getStorageSync: (key) => storage.get(key),
      setStorageSync: (key, value) => { storage.set(key, value); },
      removeStorageSync: (key) => { storage.delete(key); },
    },
    configurable: true,
  });
  const requests = {
    getLeagueStatus: getLeagueStatus || vi.fn(async () => response({ items: statuses })),
    listMatches: listMatches || vi.fn(async () => response({ items: [], page: { has_more: false, next_cursor: null } })),
  };
  const factory = runInThisContext(`(function(module, exports, require) {\n${readFileSync(join(HERE, "matches.js"), "utf8")}\n})`);
  const module = { exports: {} };
  factory(module, module.exports, (id) => {
    if (id === "../../utils/freshness.js") {
      const freshness = { exports: {} };
      runInThisContext(`(function(module, exports) {\n${readFileSync(join(HERE, "../../utils/freshness.js"), "utf8")}\n})`)(freshness, freshness.exports);
      return freshness.exports;
    }
    if (id === "../../utils/match-snapshot.js") {
      const snapshot = { exports: {} };
      runInThisContext(`(function(module, exports) {\n${readFileSync(join(HERE, "../../utils/match-snapshot.js"), "utf8")}\n})`)(snapshot, snapshot.exports);
      return snapshot.exports;
    }
    if (id === "../../utils/ui-layout.js") return { headerHeight: () => 88 };
    if (id === "../../utils/logo-registry.js") return { getTeamLogo: () => "", getLeagueLogo: () => "" };
    if (id === "../../utils/team-presentation.js") {
      return { presentTeam: (team) => ({ teamId: team && team.team_id, nameZh: "球队资料待补全", logo: "", missing: true }) };
    }
    if (id === "../../utils/nickname.js") return { resolveNickname: () => "", truncateNickname: (value) => value };
    if (id === "../../services/matches.js") return { listMatches: requests.listMatches };
    if (id === "../../services/leagues.js") return { getLeagueStatus: requests.getLeagueStatus };
    if (id === "../../utils/matches-default-league.js") {
      const util = { exports: {} };
      runInThisContext(`(function(module, exports) {\n${readFileSync(join(HERE, "../../utils/matches-default-league.js"), "utf8")}\n})`)(util, util.exports);
      return util.exports;
    }
    if (id === "../../services/predictions.js") return { createUuidV4: () => "", submitPrediction: vi.fn() };
    if (id === "../../utils/crowd-copy.js") return { COPY: { homeLink: "" } };
    if (id === "../../utils/match-presentation.js") {
      const util = { exports: {} };
      runInThisContext(`(function(module, exports) {\n${readFileSync(join(HERE, "../../utils/match-presentation.js"), "utf8")}\n})`)(util, util.exports);
      return util.exports;
    }
    if (id === "../../utils/match-card-state.js") {
      const util = { exports: {} };
      runInThisContext(`(function(module, exports) {\n${readFileSync(join(HERE, "../../utils/match-card-state.js"), "utf8")}\n})`)(util, util.exports);
      return util.exports;
    }
    if (id === "../../utils/rankings-view-model.js") return { currentSeasonId: () => "2026_2027" };
    if (id === "../../utils/level-season.js") {
      const util = { exports: {} };
      runInThisContext(`(function(module, exports) {\n${readFileSync(join(HERE, "../../utils/level-season.js"), "utf8")}\n})`)(util, util.exports);
      return util.exports;
    }
    if (id === "../../services/auth.js") return { getLoginGeneration: () => 0 };
    if (id === "../../utils/auth-storage.js") {
      return {
        readAuthUserId: () => {
          try {
            const value = wx.getStorageSync("auth_user_id");
            return typeof value === "string" ? value.trim() : "";
          } catch (_error) {
            return "";
          }
        },
      };
    }
    if (id === "../../utils/predictions-dirty.js") {
      return {
        markPredictionsDirty: ({ userId } = {}) => {
          const marker = { userId: userId || null, version: Date.now() };
          try {
            wx.setStorageSync("my_predictions_dirty", marker);
          } catch (_error) {
            /* 测试环境未安装 wx 时忽略 */
          }
          return marker;
        },
      };
    }
    throw new Error(`Unexpected require: ${id}`);
  });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data), setData(update) { Object.assign(this.data, update); } });
  page.data.selectedLeague = "chinese_super_league";
  page.data.selectedDate = "2026-11-16";
  page.data.dates = module.exports.buildDates(new Date());
  page.data.leagues = ["chinese_super_league", "la_liga"].map((id) => ({ id }));
  return { page, requests, switchTab, navigateTo, storage };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-15T16:00:00Z")); });
afterEach(() => { vi.useRealTimers(); for (const [key, value] of Object.entries(saved)) { if (value) Object.defineProperty(globalThis, key, value); else delete globalThis[key]; } });

describe("league status and offseason champion card", () => {
  it.each(["in_season", "break"])("does not show an offseason card for %s", async (phase) => {
    const { page, requests } = createPage({ statuses: [status("chinese_super_league", phase, { next_matchday: { date: "2026-11-20", kickoff_at: "2026-11-20T12:00:00+08:00" } })] });
    await page.loadFirstPage();
    expect(page.data.leagues[0].offSeason).toBe(false);
    expect(page.data.state).toBe("no-match");
    expect(page.data.nextMatch.date).toBe("2026-11-20");
    expect(page.data.emptyIsBreak).toBe(phase === "break");
    expect(requests.listMatches).toHaveBeenCalledTimes(1);
  });

  it.each(["completed", "between_seasons"])("shows champion congratulation card for %s without summary, jump, or rankings buttons", async (phase) => {
    const { page } = createPage({
      statuses: [
        status("chinese_super_league", phase, {
          active_season_id: "2026",
          champion_team_name: "上海海港",
          next_season_kickoff_at: "2026-12-08T12:00:00+08:00",
        }),
        status("la_liga", "in_season"),
      ],
    });
    await page.loadFirstPage();
    expect(page.data.leagues[0].offSeason).toBe(true);
    expect(page.data.state).toBe("offseason");
    expect(page.data.offseasonInfo).toEqual({
      leagueName: "中超",
      seasonLabel: "2026",
      championTeamName: "上海海港",
    });
    expect(template).toContain("祝贺<text class=\"offseason-champion\">{{offseasonInfo.championTeamName}}</text>获得{{offseasonInfo.seasonLabel ? offseasonInfo.seasonLabel + '赛季' : '本赛季'}}联赛冠军!");
    expect(template).toContain("本赛季已收官");
    expect(template).toContain("下赛季见!");
    expect(template).not.toContain("offseason-badge");
    expect(template).not.toContain("我的本联赛小结");
    expect(template).not.toContain("去看看正在进行的");
    expect(template).not.toContain("查看赛季排行榜");
  });

  it("formats a cross-year season label with slashes and falls back when champion is not set", async () => {
    const { page } = createPage({
      statuses: [status("chinese_super_league", "completed", { active_season_id: "2025_2026", champion_team_name: null })],
    });
    await page.loadFirstPage();
    expect(page.data.state).toBe("offseason");
    expect(page.data.offseasonInfo).toEqual({
      leagueName: "中超",
      seasonLabel: "2025/2026",
      championTeamName: "",
    });
  });

  it("rereads league status and matches on pull-to-refresh", async () => {
    const { page, requests } = createPage();
    await page.loadFirstPage();
    await page.onPullDownRefresh();
    expect(requests.getLeagueStatus).toHaveBeenCalledTimes(2);
    expect(requests.listMatches).toHaveBeenCalledTimes(2);
    expect(wx.stopPullDownRefresh).toHaveBeenCalledTimes(1);
  });

  it("defaults to Premier League without probing each league's matches", async () => {
    const { page, requests } = createPage({ statuses: [status("la_liga", "in_season", { has_live_match: true }), status("chinese_super_league", "between_seasons")] });
    await page.loadFirstPage(true);
    expect(page.data.selectedLeague).toBe("premier_league");
    expect(requests.listMatches).toHaveBeenCalledTimes(1);
    expect(requests.listMatches.mock.calls[0][0].league_id).toBe("premier_league");
  });

  it("reloads on re-entry even if the initial status request is still pending", async () => {
    const pending = deferred();
    const getLeagueStatus = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(response({ items: [status("chinese_super_league", "in_season", { has_live_match: true })] }));
    const { page } = createPage({ getLeagueStatus });
    page.onLoad();
    page.onShow();
    expect(getLeagueStatus).toHaveBeenCalledTimes(1);
    page.onShow();
    expect(getLeagueStatus).toHaveBeenCalledTimes(2);
    pending.resolve(response({ items: [status("chinese_super_league", "completed")] }));
    await vi.waitFor(() => expect(page.data.state).toBe("no-match"));
    expect(page.data.selectedLeague).toBe("premier_league");
    expect(page.data.leagueStatusById.chinese_super_league.phase).toBe("in_season");
  });

  it("discards stale status responses after a league switch", async () => {
    const oldStatus = deferred();
    const getLeagueStatus = vi.fn().mockResolvedValueOnce(response({ items: [status("chinese_super_league", "completed", { champion_team_name: "上海海港" })] })).mockReturnValueOnce(oldStatus.promise).mockResolvedValue(response({ items: [status("la_liga", "in_season")] }));
    const { page } = createPage({ getLeagueStatus });
    const first = page.loadFirstPage();
    const second = page.loadFirstPage();
    page.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
    await vi.advanceTimersByTimeAsync(180);
    oldStatus.resolve(response({ items: [status("chinese_super_league", "completed")] }));
    await Promise.all([first, second]);
    expect(page.data.selectedLeague).toBe("la_liga");
    expect(page.data.state).toBe("no-match");
    expect(page.data.offseasonInfo).toBeNull();
    expect(page.data.leagueStatusById.la_liga.phase).toBe("in_season");
  });

  it("builds the empty-schedule next matchday without locale timezone APIs", async () => {
    const toLocaleString = Date.prototype.toLocaleString;
    const toLocaleDateString = Date.prototype.toLocaleDateString;
    Date.prototype.toLocaleString = function toLocaleStringMock() {
      throw new Error("toLocaleString should not be used");
    };
    Date.prototype.toLocaleDateString = function toLocaleDateStringMock() {
      throw new Error("toLocaleDateString should not be used");
    };
    try {
      const { page } = createPage({
        statuses: [status("chinese_super_league", "in_season", {
          next_matchday: { date: "2026-11-20", kickoff_at: "2026-11-20T12:00:00+08:00" },
        })],
      });
      await page.loadFirstPage();
      expect(page.data.state).toBe("no-match");
      expect(page.data.nextMatch).toEqual({
        date: "2026-11-20",
        label: "11月20日（周五）",
        daysUntil: 4,
        inDateStrip: true,
        displayText: "跳到下一轮比赛日：11月20日（周五）→",
      });
    } finally {
      Date.prototype.toLocaleString = toLocaleString;
      Date.prototype.toLocaleDateString = toLocaleDateString;
    }
  });

  it("uses the current in-season status after the next season starts", async () => {
    const { page } = createPage({ statuses: [status("chinese_super_league", "in_season", { active_season_id: "2027" })] });
    await page.loadFirstPage();
    expect(page.data.state).toBe("no-match");
    expect(page.data.leagueStatusById.chinese_super_league.active_season_id).toBe("2027");
  });

  it("[A-S7-11] keeps needsDefaultLeague enabled when initial getLeagueStatus fails and applies Premier League default on retry", async () => {
    const getLeagueStatus = vi.fn()
      .mockResolvedValueOnce({ statusCode: 503 })
      .mockResolvedValueOnce(response({ items: [status("la_liga", "in_season", { has_live_match: true }), status("premier_league", "completed")] }));
    const { page } = createPage({ getLeagueStatus });
    await page.loadFirstPage(true);
    expect(page.needsDefaultLeague).toBe(true);
    expect(page.data.selectedLeague).toBe("chinese_super_league");

    await page.onRetry();
    expect(page.needsDefaultLeague).toBe(false);
    expect(page.data.selectedLeague).toBe("premier_league");
  });
});
