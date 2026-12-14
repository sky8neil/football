import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PAGE_JS = join(HERE, "my-predictions.js");
const PAGE_SOURCE = readFileSync(PAGE_JS, "utf8");

const ARSENAL_ID = "f490a3bf-b29f-42ce-a5bc-3cb67ad2baee";
const CHELSEA_ID = "e575463d-244b-461b-9b17-dd49f90adb4c";
const REAL_MADRID_ID = "393c67e2-45f7-48a2-b3cd-9684901614ef";
const ALAVES_ID = "00235af4-869b-4953-a3b7-afc3f8024d81";
const CHANGCHUN_YATAI_ID = "9a2c1c5f-5b6f-4a9e-9f7e-0d2a3c4b5d6e";
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

const originals = {
  Page: Object.getOwnPropertyDescriptor(globalThis, "Page"),
  wx: Object.getOwnPropertyDescriptor(globalThis, "wx"),
};

afterEach(() => {
  for (const [name, descriptor] of Object.entries(originals)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

function loadCommonJs(filePath, requireShim) {
  const module = { exports: {} };
  const factory = runInThisContext(`(function (module, exports, require) {\n${readFileSync(filePath, "utf8")}\n})`, {
    filename: filePath,
  });
  factory(module, module.exports, requireShim);
  return module.exports;
}

function capturePageConfig(requireShim) {
  let config = null;
  setGlobal("Page", (value) => {
    config = value;
  });
  loadCommonJs(PAGE_JS, requireShim);
  if (!config) throw new Error("my-predictions.js 未调用 Page()");
  return config;
}

function instantiate(config) {
  const page = Object.assign({}, config);
  page.data = JSON.parse(JSON.stringify(config.data || {}));
  page.setData = function setData(patch) {
    Object.assign(this.data, patch);
  };
  return page;
}

function installWxStub() {
  const navs = [];
  const storage = new Map();
  setGlobal("wx", {
    navigateTo(options) {
      navs.push(["navigateTo", options && options.url]);
    },
    switchTab(options) {
      navs.push(["switchTab", options && options.url]);
    },
    getStorageSync(key) {
      return storage.get(key);
    },
    setStorageSync(key, value) {
      storage.set(key, value);
    },
    removeStorageSync(key) {
      storage.delete(key);
    },
  });
  return { navs, storage };
}

function loadUtil(relativePath, requireShim) {
  return loadCommonJs(join(ROOT, "utils", relativePath), requireShim);
}

function prediction(overrides = {}) {
  return {
    prediction_id: "pred-1",
    match_id: "match-1",
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: 12,
    home_team_id: ARSENAL_ID,
    away_team_id: CHELSEA_ID,
    kickoff_at: "2026-11-15T15:00:00.000Z",
    pred_home_score: 2,
    pred_away_score: 1,
    match_status: "finished",
    regular_home_score: 2,
    regular_away_score: 1,
    match_score: 12,
    wdl_hit: true,
    exact_hit: true,
    ...overrides,
  };
}

function loadPage({ listMyPredictions, listMatches, listLeagueSeasons, getLoginGeneration } = {}) {
  const wxStub = installWxStub();
  const auth = {
    getLoginGeneration: typeof getLoginGeneration === "function" ? getLoginGeneration : () => 0,
  };
  const listMatchesFn = listMatches || vi.fn(async () => {
    throw new Error("listMatches must not be called");
  });
  const listMyPredictionsFn = listMyPredictions || vi.fn(async () => ({
    statusCode: 200,
    data: { items: [], page: { has_more: false, next_cursor: null } },
  }));
  const listLeagueSeasonsFn = listLeagueSeasons || vi.fn(async () => ({
    statusCode: 200,
    data: { items: [] },
  }));
  const registry = loadUtil("team-registry.js", () => {
    throw new Error("team-registry has no dependencies");
  });
  const logos = loadUtil("logo-registry.js", (id) => {
    if (id === "./team-registry.js") return registry;
    throw new Error(`Unexpected logo-registry require: ${id}`);
  });
  const realPresentTeam = loadUtil("team-presentation.js", (id) => {
    if (id === "./team-registry.js") return registry;
    if (id === "./logo-registry.js") return logos;
    throw new Error(`Unexpected team-presentation require: ${id}`);
  }).presentTeam;
  const presentTeamCalls = [];
  const presentation = {
    presentTeam(team, leagueId) {
      presentTeamCalls.push([team, leagueId]);
      return realPresentTeam(team, leagueId);
    },
  };
  const copy = loadUtil("rankings-copy.js", () => {
    throw new Error("rankings-copy has no dependencies");
  });
  const history = loadUtil("prediction-history.js", () => {
    throw new Error("prediction-history has no dependencies");
  });
  const matchPresentation = loadUtil("match-presentation.js", () => {
    throw new Error("match-presentation has no dependencies");
  });
  const authStorage = loadUtil("auth-storage.js", () => {
    throw new Error("auth-storage has no dependencies");
  });
  const roundIdUtil = loadUtil("round-id.js", () => {
    throw new Error("round-id has no dependencies");
  });
  const predictionsDirty = loadUtil("predictions-dirty.js", (id) => {
    if (id === "./auth-storage.js") return authStorage;
    throw new Error(`Unexpected predictions-dirty require: ${id}`);
  });
  const config = capturePageConfig((id) => {
    if (id === "../../services/predictions.js") return { listMyPredictions: listMyPredictionsFn };
    if (id === "../../services/league-seasons.js") return { listLeagueSeasons: listLeagueSeasonsFn };
    if (id === "../../services/matches.js") return { listMatches: listMatchesFn };
    if (id === "../../services/auth.js") return auth;
    if (id === "../../utils/rankings-copy.js") return copy;
    if (id === "../../utils/logo-registry.js") return logos;
    if (id === "../../utils/team-registry.js") return registry;
    if (id === "../../utils/team-presentation.js") return presentation;
    if (id === "../../utils/prediction-history.js") return history;
    if (id === "../../utils/match-presentation.js") return matchPresentation;
    if (id === "../../utils/auth-storage.js") return authStorage;
    if (id === "../../utils/round-id.js") return roundIdUtil;
    if (id === "../../utils/predictions-dirty.js") return predictionsDirty;
    throw new Error(`Unexpected require: ${id}`);
  });
  return {
    page: instantiate(config),
    listMyPredictions: listMyPredictionsFn,
    listMatches: listMatchesFn,
    listLeagueSeasons: listLeagueSeasonsFn,
    presentTeamCalls,
    logos,
    predictionsDirty,
    ...wxStub,
  };
}

function catalogItems() {
  return [
    { league_id: "premier_league", season_id: "2026_2027", season_label: "2026/27", round_ids: [1] },
    { league_id: "premier_league", season_id: "2025_2026", season_label: "2025/26", round_ids: [1] },
    { league_id: "la_liga", season_id: "2026_2027", season_label: "2026/27", round_ids: [1] },
  ];
}

describe("DATA-01 my-predictions registry names", () => {
  it("does not require or call listMatches", async () => {
    expect(PAGE_SOURCE).not.toMatch(/listMatches/);
    expect(PAGE_SOURCE).not.toMatch(/resolveMatchFacts/);
    expect(PAGE_SOURCE).not.toMatch(/MATCH_QUERY_WINDOW_MS/);
    const listMatches = vi.fn(async () => ({ statusCode: 200, data: { items: [] } }));
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const { page, listMatches: injected } = loadPage({ listMyPredictions, listMatches });
    await page.loadFirstPage();
    expect(injected).toHaveBeenCalledTimes(0);
    expect(listMatches).toHaveBeenCalledTimes(0);
  });

  it("renders registered Chinese names from history team_id fields", async () => {
    const listMatches = vi.fn();
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [prediction({
          regular_home_score: 3,
          regular_away_score: 0,
          match_score: 3,
          exact_hit: false,
          wdl_hit: true,
        })],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page } = loadPage({ listMyPredictions, listMatches });
    await page.loadFirstPage();
    expect(listMatches).toHaveBeenCalledTimes(0);
    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(1);
    expect(page.data.items[0].homeNameZh).toBe("阿森纳");
    expect(page.data.items[0].awayNameZh).toBe("切尔西");
    expect(page.data.items[0].actualText).toBe("3 : 0");
    expect(page.data.items[0].pointsText).toBe("+3 分");
    expect(page.data.items[0].resultText).toBe("赛果命中");
    expect(page.data.items[0].statusText).toBe("已完场");
    expect(page.data.weeks.length).toBeGreaterThan(0);
    expect(page.data.weeks[0].items).toHaveLength(1);
  });

  it("shows 球队资料待补全 for unknown team_id and never falls back to 主队/客队", async () => {
    const listMatches = vi.fn();
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({
            prediction_id: "unknown-both",
            home_team_id: UNKNOWN_ID,
            away_team_id: UNKNOWN_ID,
          }),
          prediction({
            prediction_id: "missing-ids",
            home_team_id: undefined,
            away_team_id: undefined,
          }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page } = loadPage({ listMyPredictions, listMatches });
    await page.loadFirstPage();
    expect(listMatches).toHaveBeenCalledTimes(0);
    expect(page.data.items).toHaveLength(2);
    for (const item of page.data.items) {
      expect(item.homeNameZh).toBe("球队资料待补全");
      expect(item.awayNameZh).toBe("球队资料待补全");
      expect(item.homeNameZh).not.toBe("主队");
      expect(item.awayNameZh).not.toBe("客队");
    }
    const serialized = JSON.stringify(page.data);
    expect(serialized).not.toContain("主队");
    expect(serialized).not.toContain("客队");
    expect(serialized).toContain("球队资料待补全");
  });

  it("passes full source names with team_id and resolves packaged crests from history ids", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction(),
          prediction({
            prediction_id: "pred-madrid-alaves",
            match_id: "match-madrid-alaves",
            league_id: "la_liga",
            home_team_id: REAL_MADRID_ID,
            away_team_id: ALAVES_ID,
          }),
          prediction({
            prediction_id: "pred-unknown-league",
            match_id: "match-unknown-league",
            league_id: "unknown_league",
            home_team_id: ARSENAL_ID,
            away_team_id: UNKNOWN_ID,
          }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page, presentTeamCalls, logos } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(presentTeamCalls).toEqual([
      [{ team_id: ARSENAL_ID, name: "Arsenal FC" }, "premier_league"],
      [{ team_id: CHELSEA_ID, name: "Chelsea FC" }, "premier_league"],
      [{ team_id: REAL_MADRID_ID, name: "Real Madrid CF" }, "la_liga"],
      [{ team_id: ALAVES_ID, name: "Deportivo Alavés" }, "la_liga"],
      [{ team_id: ARSENAL_ID, name: "Arsenal FC" }, "unknown_league"],
      [{ team_id: UNKNOWN_ID, name: undefined }, "unknown_league"],
    ]);
    expect(page.data.items[0].homeLogo).toBe(logos.MANIFEST.premier_league.teams.arsenal);
    expect(page.data.items[0].awayLogo).toBe(logos.MANIFEST.premier_league.teams.chelsea);
    expect(page.data.items[1].homeNameZh).toBe("皇家马德里");
    expect(page.data.items[1].homeLogo).toBe(logos.MANIFEST.la_liga.teams["real-madrid"]);
    expect(page.data.items[1].awayNameZh).toBe("阿拉维斯");
    expect(page.data.items[1].awayLogo).toBe(logos.MANIFEST.la_liga.teams.deportivo);
    expect(page.data.items[2].homeLogo).toBe(logos.MANIFEST.premier_league.teams.arsenal);
    expect(page.data.items[2].awayNameZh).toBe("球队资料待补全");
    expect(page.data.items[2].awayLogo).toBe(logos.PLACEHOLDER);
  });

  it("[DATA-01] uses server home_team/away_team for unregistered clubs and prefers registry names", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [prediction({
          league_id: "chinese_super_league",
          home_team_id: CHANGCHUN_YATAI_ID,
          away_team_id: ARSENAL_ID,
          home_team: { team_id: CHANGCHUN_YATAI_ID, name: "长春亚泰" },
          away_team: { team_id: ARSENAL_ID, name: "Arsenal FC" },
        })],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page, presentTeamCalls, logos } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(presentTeamCalls[0]).toEqual([
      { team_id: CHANGCHUN_YATAI_ID, name: "长春亚泰" },
      "chinese_super_league",
    ]);
    expect(page.data.items[0].homeNameZh).toBe("长春亚泰");
    expect(page.data.items[0].homeLogo).toBe(logos.MANIFEST.chinese_super_league.teams["changchun-yatai"]);
    expect(page.data.items[0].awayNameZh).toBe("阿森纳");
    expect(page.data.items[0].awayLogo).toBe(logos.MANIFEST.premier_league.teams.arsenal);
  });

  it("[UX-04] shows cancellation, postponement and abandonment copy without pending settlement", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({
            prediction_id: "pred-cancelled",
            match_id: "match-cancelled",
            match_status: "cancelled",
            regular_home_score: 2,
            regular_away_score: 1,
            match_score: 12,
            wdl_hit: true,
            exact_hit: true,
          }),
          prediction({
            prediction_id: "pred-postponed",
            match_id: "match-postponed",
            match_status: "postponed",
            regular_home_score: null,
            regular_away_score: null,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          }),
          prediction({
            prediction_id: "pred-abandoned",
            match_id: "match-abandoned",
            match_status: "abandoned",
            regular_home_score: null,
            regular_away_score: null,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(page.data.items[0]).toMatchObject({
      actualText: "—",
      pointsText: "不计分",
      resultText: "比赛取消 · 不计分",
      statusText: "取消",
    });
    expect(page.data.items[0].resultText).not.toMatch(/待结算|等待比赛结算/);
    expect(page.data.items[1]).toMatchObject({
      resultText: "比赛延期",
      statusText: "延期",
    });
    expect(page.data.items[1].resultText).not.toBe("等待比赛结算");
    expect(page.data.items[2]).toMatchObject({
      resultText: "比赛腰斩",
      statusText: "腰斩",
    });
    expect(page.data.items[2].resultText).not.toBe("等待比赛结算");
  });

  it("loads only the first page until the user taps 加载更多, then assigns Chinese names to every record", async () => {
    const listMatches = vi.fn();
    const firstPage = Array.from({ length: 20 }, (_, index) => prediction({
      prediction_id: `pred-${index + 1}`,
      match_id: `match-${index + 1}`,
      kickoff_at: new Date(Date.UTC(2026, 10, 18, 12) - index * 3600000).toISOString(),
    }));
    const secondPage = Array.from({ length: 5 }, (_, index) => prediction({
      prediction_id: `pred-${index + 21}`,
      match_id: `match-${index + 21}`,
      kickoff_at: new Date(Date.UTC(2026, 10, 17, 12) - index * 3600000).toISOString(),
    }));
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: firstPage, page: { has_more: true, next_cursor: "page-2" } },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: secondPage, page: { has_more: false, next_cursor: null } },
      });
    const { page } = loadPage({ listMyPredictions, listMatches });
    await page.loadFirstPage();
    expect(listMyPredictions).toHaveBeenCalledTimes(1);
    expect(page.data.items).toHaveLength(20);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.nextCursor).toBe("page-2");
    page.onMore();
    await vi.waitFor(() => expect(page.data.items).toHaveLength(25));
    expect(listMatches).toHaveBeenCalledTimes(0);
    expect(listMyPredictions).toHaveBeenNthCalledWith(1, {
      leagueId: undefined,
      seasonId: undefined,
      limit: 20,
    });
    expect(listMyPredictions).toHaveBeenNthCalledWith(2, {
      leagueId: undefined,
      seasonId: undefined,
      cursor: "page-2",
    });
    expect(listMyPredictions).toHaveBeenCalledTimes(2);
    expect(page.data.hasMore).toBe(false);
    expect(page.data.nextCursor).toBeNull();
    for (const item of page.data.items) {
      expect(item.homeNameZh).toBe("阿森纳");
      expect(item.awayNameZh).toBe("切尔西");
      expect(item.homeNameZh).not.toBe("主队");
      expect(item.awayNameZh).not.toBe("客队");
    }
    expect(page.data.weeks.length).toBeGreaterThan(0);
    expect(page.data.weeks.reduce((count, week) => count + week.items.length, 0)).toBe(25);
  });
});

describe("my-predictions league/season filters", () => {
  it("does not send league_id or season_id on the default first page", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const { page } = loadPage({ listMyPredictions });
    await page.onLoad();
    expect(listMyPredictions).toHaveBeenCalledTimes(1);
    expect(listMyPredictions.mock.calls[0][0].leagueId).toBeUndefined();
    expect(listMyPredictions.mock.calls[0][0].seasonId).toBeUndefined();
    expect(listMyPredictions.mock.calls[0][0].limit).toBe(20);
  });

  it("resets season and reloads the list after changing league", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    await page.onLeagueChange({ detail: { value: "1" } });
    expect(page.data.seasonIndex).toBe(0);
    expect(page.data.selectedSeasonId).toBeNull();
    expect(page.data.selectedLeagueId).toBe("premier_league");
    expect(page.data.seasonOptions).toEqual(["全部赛季", "2026/27", "2025/26"]);
    expect(page.data.items).toHaveLength(1);
    expect(listMyPredictions).toHaveBeenLastCalledWith({
      leagueId: "premier_league",
      seasonId: undefined,
      limit: 20,
    });
  });

  it("keeps the current leagueId and seasonId when loading the next page", async () => {
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction()], page: { has_more: true, next_cursor: "page-2" } },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "pred-2", match_id: "match-2" })], page: { has_more: false, next_cursor: null } },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "pred-3", match_id: "match-3" })], page: { has_more: true, next_cursor: "page-2" } },
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "pred-4", match_id: "match-4" })], page: { has_more: false, next_cursor: null } },
      });
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    await page.onLeagueChange({ detail: { value: "1" } });
    await page.onSeasonChange({ detail: { value: "1" } });
    expect(page.data.hasMore).toBe(true);
    expect(page.data.nextCursor).toBe("page-2");
    page.onMore();
    await vi.waitFor(() => expect(page.data.items).toHaveLength(2));
    expect(listMyPredictions).toHaveBeenLastCalledWith({
      leagueId: "premier_league",
      seasonId: "2026_2027",
      cursor: "page-2",
    });
  });

  it("discards a stale success response after a newer filter request", async () => {
    let resolveA;
    const listMyPredictions = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveA = resolve;
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "pred-b", match_id: "match-b" })], page: { has_more: false, next_cursor: null } },
      });
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.loadFilters();
    const pendingA = page.loadFirstPage();
    await page.onLeagueChange({ detail: { value: "1" } });
    expect(page.data.items[0].prediction_id).toBe("pred-b");
    resolveA({
      statusCode: 200,
      data: { items: [prediction({ prediction_id: "pred-a", match_id: "match-a" })], page: { has_more: false, next_cursor: null } },
    });
    await pendingA;
    expect(page.data.items).toHaveLength(1);
    expect(page.data.items[0].prediction_id).toBe("pred-b");
    expect(page.data.state).toBe("list");
  });

  it("discards a stale error response after a newer filter request succeeds", async () => {
    let resolveA;
    const listMyPredictions = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveA = resolve;
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "pred-b", match_id: "match-b" })], page: { has_more: false, next_cursor: null } },
      });
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.loadFilters();
    const pendingA = page.loadFirstPage();
    await page.onLeagueChange({ detail: { value: "1" } });
    expect(page.data.state).toBe("list");
    resolveA({ statusCode: 500, message: "boom", code: "INTERNAL" });
    await pendingA;
    expect(page.data.state).toBe("list");
    expect(page.data.items[0].prediction_id).toBe("pred-b");
    expect(page.data.errorMessage).toBe("");
  });

  it("still shows the prediction list when the catalog request fails", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 500,
      message: "catalog failed",
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(1);
    expect(page.data.filterError).toBe("筛选选项加载失败");
    expect(page.data.filterReady).toBe(false);
  });

  it("uses a season-specific empty message only when a filter is selected", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [], page: { has_more: false, next_cursor: null } },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    expect(page.data.state).toBe("empty");
    expect(page.data.emptyText).toBe("还没有预测记录");
    await page.onLeagueChange({ detail: { value: "1" } });
    expect(page.data.state).toBe("empty");
    expect(page.data.emptyText).toBe("你在这个赛季还没有预测记录");
  });

  it("shows a readable network error instead of a bare 0", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 0,
      code: "NETWORK_ERROR",
      message: undefined,
    }));
    const { page } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(page.data.state).toBe("error");
    expect(page.data.errorMessage).toBe("网络异常，请重试");
    expect(page.data.errorMessage).not.toMatch(/\b0\b/);
  });

  it("[CR50-01] opens the share round sheet without auto-selecting a round or navigating prematurely", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page, navs } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    page.onShareCardTap();
    expect(page.data.showShareSheet).toBe(true);
    expect(page.data.shareRoundId).toBeNull();
    expect(page.data.shareRoundIndex).toBe(0);
    expect(navs).toEqual([]);

    page.onShareConfirm();
    expect(navs).toEqual([]);
  });

  it("[CR50-01] navigates to share-card with complete league_id, season_id, and user-selected round_id", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page, navs } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    await page.onLeagueChange({ detail: { value: "1" } });
    await page.onSeasonChange({ detail: { value: "1" } });
    page.onShareCardTap();

    expect(page.data.showShareSheet).toBe(true);
    expect(page.data.shareLeagueId).toBe("premier_league");
    expect(page.data.shareSeasonId).toBe("2026_2027");
    expect(page.data.shareRoundId).toBeNull();
    expect(page.data.shareRoundOptions).toEqual(["选择轮次", "第 1 轮"]);
    expect(navs).toEqual([]);

    page.onShareRoundChange({ detail: { value: "1" } });
    expect(page.data.shareRoundId).toBe("01");
    page.onShareConfirm();
    expect(page.data.showShareSheet).toBe(false);
    expect(navs).toEqual([
      ["navigateTo", "/pages/share-card/share-card?league_id=premier_league&season_id=2026_2027&round_id=01"],
    ]);
  });

  it("[03] shows Champions League matchday rounds as knockout labels after switching share season", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          { league_id: "champions_league", season_id: "2026_2027", season_label: "2026/27", round_ids: ["09", "11", "15", "17"] },
        ],
      },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    page.onShareCardTap();
    page.onShareLeagueChange({ detail: { value: "1" } });
    page.onShareSeasonChange({ detail: { value: "1" } });

    expect(page.data.shareLeagueId).toBe("champions_league");
    expect(page.data.shareRoundOptions).toEqual([
      "选择轮次",
      "附加赛 首回合",
      "1/8 决赛 首回合",
      "半决赛 首回合",
      "决赛",
    ]);
  });

  it("[CR50-01] allows explicitly picking a round from loaded predictions to jump to share-card", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({ prediction_id: "pred-12", league_id: "premier_league", season_id: "2026_2027", round_id: 12 }),
          prediction({ prediction_id: "pred-12b", league_id: "premier_league", season_id: "2026_2027", round_id: 12 }),
          prediction({ prediction_id: "pred-03", league_id: "la_liga", season_id: "2026_2027", round_id: 3 }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page, navs } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    page.onShareCardTap();

    expect(page.data.shareRoundChoices).toEqual([
      {
        key: "premier_league|2026_2027|12",
        leagueId: "premier_league",
        seasonId: "2026_2027",
        roundId: "12",
        label: "英超 · 2026/27 · 第 12 轮",
      },
      {
        key: "la_liga|2026_2027|03",
        leagueId: "la_liga",
        seasonId: "2026_2027",
        roundId: "03",
        label: "西甲 · 2026/27 · 第 3 轮",
      },
    ]);

    page.onShareChoiceTap({
      currentTarget: {
        dataset: {
          leagueId: "la_liga",
          seasonId: "2026_2027",
          roundId: "03",
        },
      },
    });
    expect(page.data.showShareSheet).toBe(false);
    expect(navs).toEqual([
      ["navigateTo", "/pages/share-card/share-card?league_id=la_liga&season_id=2026_2027&round_id=03"],
    ]);
  });

  it("[Slice 3.4] silently scans at most five empty pages, then keeps manual load-earlier entry instead of empty dead-end", async () => {
    const emptyPage = (cursor) => ({
      statusCode: 200,
      data: { items: [], page: { has_more: true, next_cursor: cursor } },
    });
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce(emptyPage("page-2"))
      .mockResolvedValueOnce(emptyPage("page-3"))
      .mockResolvedValueOnce(emptyPage("page-4"))
      .mockResolvedValueOnce(emptyPage("page-5"))
      .mockResolvedValueOnce(emptyPage("page-6"))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
      });
    const { page } = loadPage({ listMyPredictions });

    await page.loadFirstPage();
    expect(listMyPredictions).toHaveBeenCalledTimes(5);
    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(0);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.nextCursor).toBe("page-6");
    expect(page.data.loadingMore).toBe(false);
    const wxml = readFileSync(join(HERE, "my-predictions.wxml"), "utf8");
    expect(wxml).toContain("加载更早记录");

    await page.loadNextPage();
    expect(listMyPredictions).toHaveBeenCalledTimes(6);
    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(1);
    expect(page.data.hasMore).toBe(false);
  });

  it("keeps existing items and weeks when pagination fails and supports inline retry", async () => {
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction()], page: { has_more: true, next_cursor: "page-2" } },
      })
      .mockResolvedValueOnce({
        statusCode: 0,
        code: "NETWORK_ERROR",
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "pred-2", match_id: "match-2" })], page: { has_more: false, next_cursor: null } },
      });
    const { page } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(1);

    await page.loadNextPage();
    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(1);
    expect(page.data.weeks).toHaveLength(1);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.loadingMore).toBe(false);
    expect(page.data.errorMessage).toBe("网络异常，请重试");

    await page.loadNextPage();
    expect(page.data.items).toHaveLength(2);
    expect(page.data.errorMessage).toBe("");
  });

  it("discards a stale filter failure after a newer filter request succeeds", async () => {
    let rejectFirst;
    const listLeagueSeasons = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        rejectFirst = reject;
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: catalogItems() },
      });
    const { page } = loadPage({ listLeagueSeasons });
    const pendingFirst = page.loadFilters();
    await page.loadFilters();
    expect(page.data.filterReady).toBe(true);
    expect(page.data.filterError).toBe("");
    rejectFirst(new Error("network"));
    await pendingFirst;
    expect(page.data.filterReady).toBe(true);
    expect(page.data.filterError).toBe("");
  });

  it("enters error state when the first page request rejects", async () => {
    const listMyPredictions = vi.fn(async () => {
      throw new Error("network");
    });
    const { page } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(page.data.state).toBe("error");
    expect(page.data.errorMessage).toBe("网络异常，请重试");
    expect(page.data.items).toEqual([]);
  });

  it("reloads and resets filters after the login generation changes", async () => {
    let generation = 0;
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({ statusCode: 401, code: "UNAUTHORIZED" })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
      });
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: { items: catalogItems() },
    }));
    const { page } = loadPage({
      listMyPredictions,
      listLeagueSeasons,
      getLoginGeneration: () => generation,
    });
    page.onLoad();
    page.onShow();
    await vi.waitFor(() => expect(page.data.state).toBe("unauthorized"));
    page.setData({
      leagueIndex: 1,
      seasonIndex: 2,
      selectedLeagueId: "premier_league",
      selectedSeasonId: "2025_2026",
      seasonOptions: ["全部赛季", "2026/27"],
    });

    generation = 1;
    page.onShow();
    await vi.waitFor(() => expect(page.data.state).toBe("list"));

    expect(page.data.leagueIndex).toBe(0);
    expect(page.data.seasonIndex).toBe(0);
    expect(page.data.selectedLeagueId).toBeNull();
    expect(page.data.selectedSeasonId).toBeNull();
    expect(page.data.seasonOptions).toEqual(["全部赛季"]);
    expect(listMyPredictions).toHaveBeenLastCalledWith({
      leagueId: undefined,
      seasonId: undefined,
      limit: 20,
    });
  });

  it("returns to this page after session initialization", () => {
    const { page, navs } = loadPage();
    page.onSessionTap();
    expect(navs).toEqual([["navigateTo", "/pages/session/session?return_to=my-predictions"]]);
  });

  it("retries filter catalog via onFilterRetry and via onRetry when filterReady is false", async () => {
    const wxml = readFileSync(join(HERE, "my-predictions.wxml"), "utf8");
    expect(wxml).toContain('bindtap="onFilterRetry"');
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, message: "boom" })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
      });
    const listLeagueSeasons = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, message: "catalog failed" })
      .mockResolvedValueOnce({ statusCode: 500, message: "still failing" })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: catalogItems() } });
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();
    expect(page.data.filterReady).toBe(false);
    expect(page.data.filterError).toBe("筛选选项加载失败");

    await page.onFilterRetry();
    expect(page.data.filterReady).toBe(false);

    await page.onRetry();
    await vi.waitFor(() => expect(page.data.filterReady).toBe(true));
    expect(page.data.filterError).toBe("");
    expect(page.data.state).toBe("list");
    expect(listLeagueSeasons).toHaveBeenCalledTimes(3);
  });

  it("[A-S2-03] renders abandoned matches accurately as 不计分 when settlement_status is voided vs 等待/腰斩 when waiting", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({
            prediction_id: "voided-abandoned",
            match_status: "abandoned",
            settlement_status: "voided",
            regular_home_score: 1,
            regular_away_score: 0,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          }),
          prediction({
            prediction_id: "pending-abandoned",
            match_status: "abandoned",
            settlement_status: "waiting",
            regular_home_score: null,
            regular_away_score: null,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page } = loadPage({ listMyPredictions });
    await page.loadFirstPage();
    expect(page.data.items[0].pointsText).toBe("不计分");
    expect(page.data.items[0].resultText).toBe("比赛腰斩 · 不计分");
    expect(page.data.items[0].actualText).toBe("—");
    expect(page.data.items[1].pointsText).toBe("待结算");
    expect(page.data.items[1].resultText).toBe("比赛腰斩");
  });

  it("[A-S2-06] keeps the dirty marker when silent refresh fails and clears it only after a successful refresh", async () => {
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "p1" })], page: { has_more: false, next_cursor: null } },
      })
      .mockRejectedValueOnce(new Error("transient network glitch"))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: {
          items: [prediction({ prediction_id: "p2" }), prediction({ prediction_id: "p1" })],
          page: { has_more: false, next_cursor: null },
        },
      });
    const { page, storage } = loadPage({ listMyPredictions });
    await page.onLoad();
    storage.set("my_predictions_dirty", true);
    // 首次 onShow 紧随 onLoad，第一页请求已覆盖刷新需求，不重复请求。
    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(1);
    expect(storage.has("my_predictions_dirty")).toBe(true);

    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(2);
    // 刷新失败：保留旧列表和待刷新标记，恢复网络后还能自动重试。
    expect(storage.has("my_predictions_dirty")).toBe(true);
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p1"]);

    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(3);
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p2", "p1"]);
    expect(storage.has("my_predictions_dirty")).toBe(false);
  });

  it("[05] keeps the list and marker when auto-scanning empty pages fails midway, then retries from page one", async () => {
    const okPage = (items, page) => ({ statusCode: 200, data: { items, page } });
    const emptyMore = okPage([], { has_more: true, next_cursor: "c1" });
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce(okPage([prediction({ prediction_id: "p0" })], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(emptyMore)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(emptyMore)
      .mockResolvedValueOnce(okPage(
        [prediction({ prediction_id: "p2" }), prediction({ prediction_id: "p0" })],
        { has_more: false, next_cursor: null },
      ));
    const { page, storage } = loadPage({ listMyPredictions });
    await page.onLoad();
    storage.set("my_predictions_dirty", true);
    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(1);

    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(3);
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p0"]);
    expect(page.data.loadingMore).toBe(false);
    expect(storage.has("my_predictions_dirty")).toBe(true);

    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(5);
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p2", "p0"]);
    expect(storage.has("my_predictions_dirty")).toBe(false);
  });

  it("[05] discards a response when a newer marker appears in flight, then refreshes again", async () => {
    let resolveRefresh;
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "p0" })], page: { has_more: false, next_cursor: null } },
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = () => resolve({
          statusCode: 200,
          data: {
            items: [prediction({ prediction_id: "p1" }), prediction({ prediction_id: "p0" })],
            page: { has_more: false, next_cursor: null },
          },
        });
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: {
          items: [prediction({ prediction_id: "p2" }), prediction({ prediction_id: "p0" })],
          page: { has_more: false, next_cursor: null },
        },
      });
    const { page, storage } = loadPage({ listMyPredictions });
    await page.onLoad();
    storage.set("my_predictions_dirty", true);
    await page.onShow();

    const refresh = page.onShow();
    storage.set("my_predictions_dirty", { userId: "user-a", version: 42 });
    resolveRefresh();
    await refresh;
    await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(3));

    // 旧响应不会替换列表；新标记对应的账号在当前页面无法确认，因此保留标记等待该账号刷新。
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p2", "p0"]);
    expect(storage.get("my_predictions_dirty")).toMatchObject({ userId: "user-a", version: 42 });
  });

  it("[WT-01] finishes loading when a session renewal clears the cached account id mid-request", async () => {
    let resolveList;
    const listMyPredictions = vi.fn(() => new Promise((resolve) => {
      resolveList = resolve;
    }));
    const { page, storage } = loadPage({ listMyPredictions });
    storage.set("auth_user_id", "user-a");
    const loading = page.loadFirstPage();
    // 续登录：缓存账号 ID 被清除，但登录代次不变。
    storage.delete("auth_user_id");
    resolveList({
      statusCode: 200,
      data: { items: [prediction({ prediction_id: "p1" })], page: { has_more: false, next_cursor: null } },
    });
    await loading;

    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p1"]);
  });

  it("[WT-01] reloads for the new account instead of applying the old account's response", async () => {
    let resolveFirst;
    const listMyPredictions = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
      });
    const { page, storage } = loadPage({ listMyPredictions });
    storage.set("auth_user_id", "user-a");
    page.visible = true;
    const loading = page.loadFirstPage();
    storage.set("auth_user_id", "user-b");
    resolveFirst({
      statusCode: 200,
      data: { items: [prediction({ prediction_id: "from-a" })], page: { has_more: false, next_cursor: null } },
    });
    await loading;

    await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(2));
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["from-b"]);
  });

  it("[WT-02] drops an old-cursor page that returns after the list was replaced", async () => {
    let resolvePage;
    let resolveRefresh;
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "p0" })], page: { has_more: true, next_cursor: "c1" } },
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolvePage = () => resolve({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "old-page" })], page: { has_more: false, next_cursor: null } },
        });
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = () => resolve({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "new-first" })], page: { has_more: true, next_cursor: "c2" } },
        });
      }));
    const { page, storage } = loadPage({ listMyPredictions });
    await page.onLoad();
    storage.set("my_predictions_dirty", true);

    const paging = page.fetchNextPage(page.requestSerial, 1);
    page.onShow();
    const refresh = page.onShow();
    resolveRefresh();
    await refresh;
    resolvePage();
    await paging;

    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["new-first"]);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.nextCursor).toBe("c2");
    expect(page.data.loadingMore).toBe(false);
  });

  it("[WT-03] retries instead of blanking the list when a submit lands mid-load from a clean start", async () => {
    let resolveFirst;
    const listMyPredictions = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: {
          items: [prediction({ prediction_id: "p-new" }), prediction({ prediction_id: "p0" })],
          page: { has_more: false, next_cursor: null },
        },
      });
    const { page, storage } = loadPage({ listMyPredictions });
    const loading = page.onLoad();
    // 首屏请求期间提交成功：从无标记变为有标记。
    storage.set("my_predictions_dirty", true);
    resolveFirst({
      statusCode: 200,
      data: { items: [], page: { has_more: false, next_cursor: null } },
    });
    await loading;
    await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(2));

    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p-new", "p0"]);
    expect(storage.has("my_predictions_dirty")).toBe(false);
  });

  it("[WT-07] reads the in-session version during relogin and merges it back for the account", async () => {
    let resolveRefresh;
    const pageOne = (items) => ({
      statusCode: 200,
      data: { items, page: { has_more: false, next_cursor: null } },
    });
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce(pageOne([prediction({ prediction_id: "p0" })]))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = () => resolve(pageOne([]));
      }))
      .mockResolvedValueOnce(pageOne([prediction({ prediction_id: "p-new" }), prediction({ prediction_id: "p0" })]))
      .mockResolvedValueOnce(pageOne([prediction({ prediction_id: "p-new" }), prediction({ prediction_id: "p0" })]));
    const { page, storage, predictionsDirty } = loadPage({ listMyPredictions });
    storage.set("auth_user_id", "user-a");
    await page.onLoad();
    // A 上次刷新失败，本地留下 V1。
    storage.set("my_predictions_dirty", { entries: { "user-a": 5 } });

    page.onShow();
    const refresh = page.onShow();
    // 续登录暂时清空账号，同会话又提交成功（内存 V2）。
    storage.delete("auth_user_id");
    const v2 = predictionsDirty.markPredictionsDirty({});
    expect(predictionsDirty.readPredictionsDirty("")).toMatchObject({ pending: true, scope: "session", version: v2.version });

    // V1 的迟到空响应不能清空列表；自动补刷后显示最新记录。
    resolveRefresh();
    await refresh;
    await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(3));
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p-new", "p0"]);

    // A 恢复后合并到 V2，刷新一次后不再重复。
    storage.set("auth_user_id", "user-a");
    expect(predictionsDirty.readPredictionsDirty("user-a")).toMatchObject({
      pending: true,
      scope: "owned",
      version: v2.version,
    });
    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(4);
    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(4);
  });

  it("[WT-08] drops a stale-account page result and reloads for the new account", async () => {
    let resolvePage;
    let resolveReload;
    const pageOf = (items, page) => ({ statusCode: 200, data: { items, page } });
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce(pageOf([prediction({ prediction_id: "p0" })], { has_more: true, next_cursor: "c1" }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolvePage = () => resolve(pageOf([prediction({ prediction_id: "a-page2" })], { has_more: false, next_cursor: null }));
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveReload = () => resolve(pageOf([prediction({ prediction_id: "from-b" })], { has_more: true, next_cursor: "c-b" }));
      }))
      .mockResolvedValueOnce(pageOf([prediction({ prediction_id: "b-page2" })], { has_more: false, next_cursor: null }));
    const { page, storage } = loadPage({ listMyPredictions });
    storage.set("auth_user_id", "user-a");
    await page.onLoad();

    const paging = page.loadNextPage(page.requestSerial);
    storage.set("auth_user_id", "user-b");
    resolvePage();
    await paging;
    await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(3));
    expect(page.data.items.some((i) => i.prediction_id === "a-page2")).toBe(false);

    resolveReload();
    await vi.waitFor(() => expect(page.data.items.map((i) => i.prediction_id)).toEqual(["from-b"]));
    expect(page.data.loadingMore).toBe(false);

    // B 可以继续翻页。
    await page.loadNextPage(page.requestSerial);
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["from-b", "b-page2"]);
  });

  it("[WT-08] ignores a failed old-account page without showing an error to the new account", async () => {
    let rejectPage;
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "p0" })], page: { has_more: true, next_cursor: "c1" } },
      })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectPage = () => reject(new Error("old account network error"));
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
      });
    const { page, storage } = loadPage({ listMyPredictions });
    storage.set("auth_user_id", "user-a");
    await page.onLoad();

    const paging = page.loadNextPage(page.requestSerial);
    storage.set("auth_user_id", "user-b");
    rejectPage();
    await paging;
    await vi.waitFor(() => expect(page.data.items.map((i) => i.prediction_id)).toEqual(["from-b"]));
    expect(page.data.errorMessage).toBe("");
    expect(page.data.loadingMore).toBe(false);
  });

  it("[WT-08] ignores an empty old-account page and keeps the new account's paging state", async () => {
    let resolvePage;
    let resolveReload;
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "p0" })], page: { has_more: true, next_cursor: "c1" } },
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolvePage = () => resolve({
          statusCode: 200,
          data: { items: [], page: { has_more: true, next_cursor: "a-c2" } },
        });
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveReload = () => resolve({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: true, next_cursor: "b-c2" } },
        });
      }));
    const { page, storage } = loadPage({ listMyPredictions });
    storage.set("auth_user_id", "user-a");
    await page.onLoad();

    const paging = page.loadNextPage(page.requestSerial);
    storage.set("auth_user_id", "user-b");
    resolvePage();
    await paging;
    resolveReload();
    await vi.waitFor(() => expect(page.data.items.map((i) => i.prediction_id)).toEqual(["from-b"]));
    expect(page.data.nextCursor).toBe("b-c2");
    expect(page.data.hasMore).toBe(true);
    expect(page.data.loadingMore).toBe(false);
  });

  it("[WT-08] ignores a page that returns after switching filters", async () => {
    let resolvePage;
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "p0" })], page: { has_more: true, next_cursor: "c1" } },
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolvePage = () => resolve({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "old-filter-page" })], page: { has_more: false, next_cursor: null } },
        });
      }))
      .mockResolvedValueOnce({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "filtered" })], page: { has_more: false, next_cursor: null } },
      });
    const listLeagueSeasons = vi.fn(async () => ({ statusCode: 200, data: { items: catalogItems() } }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();

    const paging = page.loadNextPage(page.requestSerial);
    const reload = page.onLeagueChange({ detail: { value: "1" } });
    resolvePage();
    await Promise.all([paging, reload]);

    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["filtered"]);
    expect(page.data.loadingMore).toBe(false);
  });

  it("[WT-09] keeps the list when a legacy snapshot is overtaken by an in-session submit", async () => {
    let resolveRefresh;
    const pageOf = (items) => ({
      statusCode: 200,
      data: { items, page: { has_more: false, next_cursor: null } },
    });
    const listMyPredictions = vi.fn()
      .mockResolvedValueOnce(pageOf([prediction({ prediction_id: "p0" })]))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = () => resolve(pageOf([]));
      }))
      .mockResolvedValueOnce(pageOf([prediction({ prediction_id: "p-new" }), prediction({ prediction_id: "p0" })]));
    const { page, storage, predictionsDirty } = loadPage({ listMyPredictions });
    await page.onLoad();
    // 升级用户本地残留旧布尔标记。
    storage.set("my_predictions_dirty", true);
    page.onShow();
    const refresh = page.onShow();

    // 续登录期间账号 ID 为空，又提交成功产生内存新版本。
    storage.delete("auth_user_id");
    predictionsDirty.markPredictionsDirty({});
    resolveRefresh();
    await refresh;
    await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(3));

    expect(page.data.state).toBe("list");
    expect(page.data.items.map((i) => i.prediction_id)).toEqual(["p-new", "p0"]);
    expect(storage.has("my_predictions_dirty")).toBe(false);
    expect(predictionsDirty.readSessionPredictionsDirty()).toBeNull();

    // 补刷成功后不再重复刷新。
    await page.onShow();
    expect(listMyPredictions).toHaveBeenCalledTimes(3);
  });

  it("displays Chinese short names and Chinese round labels for domestic cups", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({
            prediction_id: "cup-p1",
            league_id: "fa_cup",
            round_id: "3rd-round",
            round_name: "3rd Round",
          }),
          prediction({
            prediction_id: "cup-p2",
            league_id: "efl_cup",
            round_id: "play-offs",
          }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const listLeagueSeasons = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [{ league_id: "fa_cup", season_id: "2026_2027", season_label: "2026/2027", round_ids: ["3rd-round", "1-16-finals"] }],
      },
    }));
    const { page } = loadPage({ listMyPredictions, listLeagueSeasons });
    await page.onLoad();

    expect(page.data.items[0].leagueName).toBe("足总杯");
    expect(page.data.items[0].leagueRoundText).toBe("足总杯 · 第 3 轮");
    expect(page.data.items[1].leagueName).toBe("联赛杯");
    expect(page.data.items[1].leagueRoundText).toBe("联赛杯 · 附加赛");
    expect(page.data.leagueOptions).toEqual(["全部联赛", "足总杯"]);
    page.onShareCardTap();
    expect(page.data.shareRoundChoices[0].label).toBe("足总杯 · 2026—2027 · 第 3 轮");
  });

  it("[F9 + F10 + F13] applies muted styling for miss/pending points, fixes disabled share button contrast, and formats points with 分", async () => {
    const wxml = readFileSync(join(HERE, "my-predictions.wxml"), "utf8");
    const wxss = readFileSync(join(HERE, "my-predictions.wxss"), "utf8");
    expect(wxml).toContain('class="prediction-points {{prediction.resultClass}}"');
    expect(wxss).toMatch(/\.prediction-points\.miss,\s*\.prediction-points\.pending\s*\{[^}]*color:\s*var\(--text-muted\);/);
    expect(wxss).toMatch(/button\.share-confirm-btn\[disabled\]:not\(\[type\]\)\s*\{[^}]*background:\s*#e2ebe4;[^}]*color:\s*#5b6d61;/);

    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({ prediction_id: "p-miss", regular_home_score: 0, regular_away_score: 3, match_score: 0, wdl_hit: false, exact_hit: false }),
          prediction({ prediction_id: "p-pend", match_status: "scheduled", regular_home_score: null, regular_away_score: null, match_score: null, wdl_hit: null, exact_hit: null }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const { page } = loadPage({ listMyPredictions });
    await page.onLoad();
    expect(page.data.items[0].pointsText).toBe("+0 分");
    expect(page.data.items[0].resultClass).toBe("miss");
    expect(page.data.items[1].pointsText).toBe("待结算");
    expect(page.data.items[1].resultClass).toBe("pending");
  });

  describe("[F03/F07/F08] terminal cleanup, account ownership and ownerless snapshots", () => {
    it("[F03] a first-page 401 without a code shows unauthorized and discards the owned marker", async () => {
      const listMyPredictions = vi.fn(async () => ({ statusCode: 401 }));
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");
      storage.set("my_predictions_dirty", { entries: { "user-a": 5 } });

      await page.onLoad();

      expect(page.data.state).toBe("unauthorized");
      expect(page.data.items).toEqual([]);
      expect(storage.has("my_predictions_dirty")).toBe(false);
    });

    it("[F03] a silent 409 USER_DELETED shows the terminal state, clears the list and consumes the marker", async () => {
      const listMyPredictions = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "p1" })], page: { has_more: false, next_cursor: null } },
        })
        .mockResolvedValueOnce({ statusCode: 409, code: "USER_DELETED" });
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");

      await page.onLoad();
      expect(page.data.state).toBe("list");
      storage.set("my_predictions_dirty", { entries: { "user-a": 5 } });
      page.setData({ showShareSheet: true, shareRoundChoices: [{ key: "k" }] });
      page.onShow();
      page.onHide();
      await page.onShow();

      await vi.waitFor(() => expect(page.data.state).toBe("userDeleted"));
      expect(page.data.items).toEqual([]);
      expect(page.data.weeks).toEqual([]);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.showShareSheet).toBe(false);
      expect(page.data.shareRoundChoices).toEqual([]);
      expect(storage.has("my_predictions_dirty")).toBe(false);
    });

    it("[F03] a terminal result on the automatic empty-page scan stops scanning and shows the state", async () => {
      const listMyPredictions = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [], page: { has_more: true, next_cursor: "c1" } },
        })
        .mockResolvedValueOnce({ statusCode: 404, code: "USER_NOT_FOUND" })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction()], page: { has_more: false, next_cursor: null } },
        });
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");

      await page.onLoad();

      expect(page.data.state).toBe("userNotFound");
      expect(listMyPredictions).toHaveBeenCalledTimes(2);
    });

    it("[F03] a terminal result keeps a newer marker created while the request was in flight", async () => {
      let resolveFirst;
      const listMyPredictions = vi.fn(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }));
      const { page, storage, predictionsDirty } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");
      storage.set("my_predictions_dirty", { entries: { "user-a": 5 } });

      const loading = page.onLoad();
      const newer = predictionsDirty.markPredictionsDirty({ userId: "user-a" }).version;
      resolveFirst({ statusCode: 401 });
      await loading;

      expect(page.data.state).toBe("unauthorized");
      expect(storage.get("my_predictions_dirty").entries["user-a"]).toBe(newer);
    });

    it("[F03] recoverable failures and unknown-account markers keep their versions", async () => {
      const rateLimited = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "p1" })], page: { has_more: false, next_cursor: null } },
        })
        .mockResolvedValueOnce({ statusCode: 429, code: "RATE_LIMITED" });
      const first = loadPage({ listMyPredictions: rateLimited });
      first.storage.set("auth_user_id", "user-a");
      await first.page.onLoad();
      first.storage.set("my_predictions_dirty", { entries: { "user-a": 7 } });
      first.page.onShow();
      first.page.onHide();
      await first.page.onShow();
      await vi.waitFor(() => expect(rateLimited).toHaveBeenCalledTimes(2));
      expect(first.page.data.items.map((item) => item.prediction_id)).toEqual(["p1"]);
      expect(first.storage.get("my_predictions_dirty").entries["user-a"]).toBe(7);

      // 账号暂缺：ownerless/entries 不能被当成当前账号的标记消费。
      const missingId = vi.fn(async () => ({ statusCode: 401 }));
      const second = loadPage({ listMyPredictions: missingId });
      second.storage.set("my_predictions_dirty", { entries: { "user-a": 7 } });
      await second.page.onLoad();
      expect(second.page.data.state).toBe("unauthorized");
      expect(second.storage.get("my_predictions_dirty").entries["user-a"]).toBe(7);
    });

    it("[F03] a session marker is dropped without deleting other accounts' entries", async () => {
      const listMyPredictions = vi.fn(async () => ({ statusCode: 401 }));
      const { page, storage, predictionsDirty } = loadPage({ listMyPredictions });
      const aVersion = predictionsDirty.markPredictionsDirty({ userId: "user-a" }).version;
      predictionsDirty.markPredictionsDirty({});

      await page.onLoad();

      expect(page.data.state).toBe("unauthorized");
      expect(storage.get("my_predictions_dirty").entries).toEqual({ "user-a": aVersion });
      expect(predictionsDirty.readSessionPredictionsDirty()).toBeNull();
    });

    it("[F07] a switched account never continues with the old cursor and reloads exactly once", async () => {
      let resolveFirst;
      const listMyPredictions = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveFirst = resolve;
        }))
        .mockResolvedValue({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
        });
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");

      const loading = page.onLoad();
      storage.set("auth_user_id", "user-b");
      resolveFirst({
        statusCode: 200,
        data: { items: [], page: { has_more: true, next_cursor: "a-cursor" } },
      });
      await loading;
      await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(2));

      expect(listMyPredictions).toHaveBeenLastCalledWith({
        leagueId: undefined,
        seasonId: undefined,
        limit: 20,
      });
      expect(page.data.items.map((item) => item.prediction_id)).toEqual(["from-b"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(listMyPredictions).toHaveBeenCalledTimes(2);
    });

    it("[F07] a stale 401/reject is neither displayed nor allowed to clear markers before B succeeds", async () => {
      for (const stale of [
        { statusCode: 401 },
        new Error("old account offline"),
      ]) {
        let settleFirst;
        const listMyPredictions = vi.fn()
          .mockImplementationOnce(() => new Promise((resolve, reject) => {
            settleFirst = () => {
              if (stale instanceof Error) reject(stale);
              else resolve(stale);
            };
          }))
          .mockResolvedValueOnce({
            statusCode: 200,
            data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
          });
        const { page, storage } = loadPage({ listMyPredictions });
        storage.set("auth_user_id", "user-a");
        storage.set("my_predictions_dirty", { entries: { "user-a": 5, "user-b": 6 } });

        const loading = page.onLoad();
        storage.set("auth_user_id", "user-b");
        settleFirst();
        await loading;

        expect(page.data.state).toBe("list");
        expect(page.data.errorMessage).toBe("");
        expect(page.data.items.map((item) => item.prediction_id)).toEqual(["from-b"]);
        expect(storage.get("my_predictions_dirty").entries).toEqual({ "user-a": 5 });
      }
    });

    it("[F07] switching while hidden only marks the reload and starts it on the next show", async () => {
      const listMyPredictions = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-a" })], page: { has_more: true, next_cursor: "a-cursor" } },
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
        });
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");
      await page.onLoad();
      expect(page.data.items.map((item) => item.prediction_id)).toEqual(["from-a"]);

      page.onHide();
      storage.set("auth_user_id", "user-b");
      await page.onMore();
      expect(page.pendingAccountReload).toBe(true);
      expect(listMyPredictions).toHaveBeenCalledTimes(1);

      await page.onShow();
      await vi.waitFor(() => expect(page.data.items.map((item) => item.prediction_id)).toEqual(["from-b"]));
      expect(listMyPredictions).toHaveBeenCalledTimes(2);
    });

    it("[F07] a page request whose account changed before it started never appends to the old list", async () => {
      const listMyPredictions = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-a" })], page: { has_more: true, next_cursor: "a-cursor" } },
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "from-b" })], page: { has_more: false, next_cursor: null } },
        });
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");
      await page.onLoad();

      storage.set("auth_user_id", "user-b");
      page.loadNextPage(page.requestSerial);
      await vi.waitFor(() => expect(page.data.items.map((item) => item.prediction_id)).toEqual(["from-b"]));
      // 旧游标请求 + 一次 B 首屏，B 的旧游标结果从不追加到 A 的列表。
      expect(listMyPredictions).toHaveBeenCalledTimes(3);
      expect(listMyPredictions).toHaveBeenLastCalledWith({
        leagueId: undefined,
        seasonId: undefined,
        limit: 20,
      });
    });

    it("[F07] unload makes in-flight first, silent and paging results write nothing", async () => {
      let resolveFirst;
      const listMyPredictions = vi.fn(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }));
      const { page, storage } = loadPage({ listMyPredictions });
      storage.set("auth_user_id", "user-a");
      storage.set("my_predictions_dirty", { entries: { "user-a": 5 } });

      const loading = page.onLoad();
      const setData = vi.spyOn(page, "setData");
      page.onUnload();
      resolveFirst({
        statusCode: 200,
        data: { items: [prediction({ prediction_id: "late" })], page: { has_more: false, next_cursor: null } },
      });
      await loading;

      expect(setData).not.toHaveBeenCalled();
      expect(storage.get("my_predictions_dirty").entries["user-a"]).toBe(5);
      expect(page.loadNextPage(page.requestSerial)).toBeUndefined();
      expect(listMyPredictions).toHaveBeenCalledTimes(1);
    });

    it("[F08] an ownerless snapshot plus a new session submit keeps the old list until the refetch succeeds", async () => {
      let resolveRefresh;
      let resolveRetry;
      const listMyPredictions = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: { items: [prediction({ prediction_id: "p-keep" })], page: { has_more: false, next_cursor: null } },
        })
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveRefresh = () => resolve({
            statusCode: 200,
            data: { items: [], page: { has_more: false, next_cursor: null } },
          });
        }))
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveRetry = () => resolve({
            statusCode: 200,
            data: { items: [prediction({ prediction_id: "p-fresh" })], page: { has_more: false, next_cursor: null } },
          });
        }));
      const { page, storage, predictionsDirty } = loadPage({ listMyPredictions });
      await page.onLoad();
      storage.set("my_predictions_dirty", { userId: null, version: 1 });

      page.onShow();
      page.onHide();
      const silent = page.onShow();
      predictionsDirty.markPredictionsDirty({});
      resolveRefresh();
      await vi.waitFor(() => expect(listMyPredictions).toHaveBeenCalledTimes(3));
      expect(page.data.items.map((item) => item.prediction_id)).toEqual(["p-keep"]);

      resolveRetry();
      await silent;
      expect(page.data.items.map((item) => item.prediction_id)).toEqual(["p-fresh"]);
      expect(storage.has("my_predictions_dirty")).toBe(false);
    });
  });
});

const USER_A = "aaaaaaaa-1111-4111-8111-111111111111";
const USER_B = "bbbbbbbb-2222-4222-8222-222222222222";

function deferredList() {
  const calls = [];
  const fn = vi.fn(() => new Promise((resolve, reject) => {
    calls.push({ resolve, reject });
  }));
  return { fn, calls };
}

function pageWithItems(overrides = {}) {
  return {
    statusCode: 200,
    data: {
      items: [prediction({ prediction_id: "pred-a" })],
      page: { has_more: false, next_cursor: null },
      ...overrides,
    },
  };
}

describe("my-predictions ownership reloads (R02)", () => {
  it("onShow switch A to B reloads once without cursor and rebinds ownership", async () => {
    const list = vi.fn(async () => pageWithItems());
    const loaded = loadPage({ listMyPredictions: list });
    loaded.storage.set("auth_user_id", USER_A);
    await loaded.page.onLoad();
    expect(list).toHaveBeenCalledTimes(1);
    expect(loaded.page.listOwnerId).toBe(USER_A);

    loaded.page.onHide();
    loaded.storage.set("auth_user_id", USER_B);
    await loaded.page.onShow();

    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0].cursor).toBeUndefined();
    expect(loaded.page.listOwnerId).toBe(USER_B);
    expect(loaded.page.data.items).toHaveLength(1);
    expect(loaded.page.data.nextCursor).toBeNull();
    expect(loaded.page.data.showShareSheet).toBe(false);
  });

  it("manual pagination syncs identity before checking locks and never sends the old cursor", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce(pageWithItems({ page: { has_more: true, next_cursor: "cursor-a" } }))
      .mockResolvedValueOnce(pageWithItems({ items: [prediction({ prediction_id: "pred-b" })] }));
    const loaded = loadPage({ listMyPredictions: list });
    loaded.storage.set("auth_user_id", USER_A);
    await loaded.page.onLoad();
    expect(loaded.page.data.nextCursor).toBe("cursor-a");

    loaded.storage.set("auth_user_id", USER_B);
    await loaded.page.onMore();

    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0].cursor).toBeUndefined();
    expect(loaded.page.listOwnerId).toBe(USER_B);
  });

  it("first confirmation during an unknown first-page request discards the response and refetches", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    const loading = loaded.page.onLoad();
    expect(list.calls).toHaveLength(1);
    expect(list.calls[0].resolve).toBeTypeOf("function");

    loaded.storage.set("auth_user_id", USER_A);
    list.calls[0].resolve(pageWithItems({
      page: { has_more: true, next_cursor: "cursor-old" },
    }));
    await loading;
    await vi.waitFor(() => expect(list.calls).toHaveLength(2));

    // 旧列表、旧游标和旧分享候选都不得落地。
    expect(loaded.page.data.items).toHaveLength(0);
    expect(loaded.page.data.nextCursor).toBeNull();
    expect(loaded.page.data.shareRoundChoices).toEqual([]);
    expect(list.calls[1].resolve).toBeTypeOf("function");

    list.calls[1].resolve(pageWithItems({ items: [prediction({ prediction_id: "pred-a" })] }));
    await vi.waitFor(() => expect(loaded.page.data.state).toBe("list"));
    expect(list.fn.mock.calls[1][0].cursor).toBeUndefined();
    expect(loaded.page.data.items[0].prediction_id).toBe("pred-a");
    expect(loaded.page.listOwnerId).toBe(USER_A);
  });

  it("paused A first page switched to B only fetches the B first page without cursor", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();
    expect(list.calls).toHaveLength(1);

    loaded.storage.set("auth_user_id", USER_B);
    list.calls[0].resolve(pageWithItems());
    await loading;
    await vi.waitFor(() => expect(list.calls).toHaveLength(2));
    expect(list.calls[1].resolve).toBeTypeOf("function");

    list.calls[1].resolve(pageWithItems({ items: [prediction({ prediction_id: "pred-b" })] }));
    await vi.waitFor(() => expect(loaded.page.data.items[0]?.prediction_id).toBe("pred-b"));
    expect(loaded.page.listOwnerId).toBe(USER_B);
    expect(list.fn.mock.calls[1][0].cursor).toBeUndefined();
  });

  it("A to empty keeps ownership A and still finishes the request", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();
    loaded.storage.delete("auth_user_id");
    list.calls[0].resolve(pageWithItems());
    await loading;
    expect(loaded.page.listOwnerId).toBe(USER_A);
    expect(loaded.page.data.items).toHaveLength(1);
    expect(list.calls).toHaveLength(1);
  });

  it("A to empty to A does not reload", async () => {
    const list = vi.fn(async () => pageWithItems());
    const loaded = loadPage({ listMyPredictions: list });
    loaded.storage.set("auth_user_id", USER_A);
    await loaded.page.onLoad();
    loaded.storage.delete("auth_user_id");
    loaded.page.onHide();
    await loaded.page.onShow();
    loaded.page.onHide();
    loaded.storage.set("auth_user_id", USER_A);
    await loaded.page.onShow();
    expect(list).toHaveBeenCalledTimes(1);
    expect(loaded.page.listOwnerId).toBe(USER_A);
  });
});

const STALE_OUTCOMES = [
  {
    label: "200 empty page with cursor",
    result: { statusCode: 200, data: { items: [], page: { has_more: true, next_cursor: "stale-cursor" } } },
  },
  { label: "401", result: { statusCode: 401, code: "UNAUTHORIZED", message: "身份缺失" } },
  { label: "404 USER_NOT_FOUND", result: { statusCode: 404, code: "USER_NOT_FOUND", message: "用户不存在" } },
  { label: "409 USER_DELETED", result: { statusCode: 409, code: "USER_DELETED", message: "账号已注销" } },
  { label: "500", result: { statusCode: 500, code: "SERVER_ERROR", message: "boom" } },
  { label: "reject", result: null },
];

describe("my-predictions stale callbacks (R06)", () => {
  const MARKERS = { entries: { [USER_A]: 111, [USER_B]: 222 } };

  async function settleOld(entry, outcome) {
    if (outcome.result === null) entry.reject(new Error("late offline"));
    else entry.resolve(outcome.result);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  const cases = [];
  for (const source of ["first", "silent", "pagination"]) {
    for (const outcome of STALE_OUTCOMES) {
      cases.push({ source, outcome });
    }
  }

  it.each(cases)("$source: stale $outcome.label cannot trigger a third request or reload", async ({ source, outcome }) => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    loaded.storage.set("my_predictions_dirty", MARKERS);

    let oldEntry;
    let currentEntry;
    let currentPromise;
    if (source === "first") {
      const loading = loaded.page.onLoad();
      oldEntry = list.calls[0];
      currentPromise = loaded.page.onRetry();
      currentEntry = list.calls[1];
      await settleOld(oldEntry, outcome);
      await loading;
      expect(list.calls).toHaveLength(2);
      expect(loaded.page.data.state).toBe("loading");
    } else if (source === "silent") {
      const loading = loaded.page.onLoad();
      list.calls[0].resolve(pageWithItems());
      await loading;
      expect(loaded.page.data.state).toBe("list");
      loaded.storage.set("my_predictions_dirty", MARKERS);
      loaded.page.onShow();
      loaded.page.onHide();
      currentPromise = loaded.page.onShow();
      oldEntry = list.calls[1];
      const retry = loaded.page.onRetry();
      currentEntry = list.calls[2];
      await settleOld(oldEntry, outcome);
      await currentPromise;
      await Promise.resolve();
      expect(list.calls).toHaveLength(3);
      expect(loaded.page.data.state).toBe("loading");
      currentPromise = retry;
    } else {
      const loading = loaded.page.onLoad();
      list.calls[0].resolve(pageWithItems({ page: { has_more: true, next_cursor: "cursor-a" } }));
      await loading;
      loaded.storage.set("my_predictions_dirty", MARKERS);
      const more = loaded.page.onMore();
      oldEntry = list.calls[1];
      currentPromise = loaded.page.onRetry();
      currentEntry = list.calls[2];
      await settleOld(oldEntry, outcome);
      await more;
      expect(list.calls).toHaveLength(3);
      expect(loaded.page.data.state).toBe("loading");
    }

    // 当前请求仍挂起：确有换号后才允许一次新的无游标首屏。
    loaded.storage.set("auth_user_id", USER_B);
    currentEntry.resolve(pageWithItems({ items: [prediction({ prediction_id: "pred-b" })] }));
    await currentPromise;
    await vi.waitFor(() => expect(list.calls).toHaveLength(source === "first" ? 3 : 4));
    const reloadCall = list.fn.mock.calls[list.fn.mock.calls.length - 1][0];
    expect(reloadCall.cursor).toBeUndefined();
    expect(loaded.page.listOwnerId).toBe(USER_B);
    // B 首屏挂起期间两份标记版本都不变。
    expect(loaded.storage.get("my_predictions_dirty")).toEqual(MARKERS);
  });
});

describe("my-predictions merged hidden reloads (R07)", () => {
  it("hidden account switch plus a later generation change reloads exactly once and consumes the marker", async () => {
    let generation = 0;
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn, getLoginGeneration: () => generation });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();
    expect(list.calls).toHaveLength(1);

    // 隐藏期间换号：旧请求返回后只置待重载，零网络请求。
    loaded.page.onHide();
    loaded.storage.set("auth_user_id", USER_B);
    list.calls[0].resolve(pageWithItems());
    await loading;
    expect(list.calls).toHaveLength(1);
    expect(loaded.page.pendingAccountReload).toBe(true);

    // 返回前再换代次，并叠加 dirty 与 unauthorized。
    generation += 1;
    loaded.predictionsDirty.markPredictionsDirty({ userId: USER_B });
    loaded.page.data.state = "unauthorized";
    const show = loaded.page.onShow();
    expect(list.calls).toHaveLength(2);
    expect(list.fn.mock.calls[1][0].cursor).toBeUndefined();
    expect(loaded.page.loginGeneration).toBe(1);
    expect(loaded.page.listOwnerId).toBe(USER_B);

    list.calls[1].resolve(pageWithItems({ items: [prediction({ prediction_id: "pred-b" })] }));
    await show;
    expect(loaded.page.data.items[0].prediction_id).toBe("pred-b");
    expect(loaded.predictionsDirty.readPredictionsDirty(USER_B)).toMatchObject({ pending: false });

    // 版本已消费且身份未变化：再次显示不再发请求。
    loaded.page.onHide();
    await loaded.page.onShow();
    expect(list.calls).toHaveLength(2);
  });

  it("hidden A to empty then B only loads the last identity once", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();

    loaded.page.onHide();
    loaded.storage.delete("auth_user_id");
    list.calls[0].resolve(pageWithItems());
    await loading;
    expect(loaded.page.listOwnerId).toBe(USER_A);
    expect(loaded.page.pendingAccountReload).toBe(false);

    loaded.storage.set("auth_user_id", USER_B);
    const show = loaded.page.onShow();
    expect(list.calls).toHaveLength(2);
    expect(list.fn.mock.calls[1][0].cursor).toBeUndefined();
    expect(loaded.page.listOwnerId).toBe(USER_B);
    list.calls[1].resolve(pageWithItems({ items: [prediction({ prediction_id: "pred-b" })] }));
    await show;
  });

  it("hidden A to empty then A again keeps ownership without reloading", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();

    loaded.page.onHide();
    loaded.storage.delete("auth_user_id");
    list.calls[0].resolve(pageWithItems());
    await loading;

    loaded.storage.set("auth_user_id", USER_A);
    await loaded.page.onShow();
    expect(list.calls).toHaveLength(1);
    expect(loaded.page.listOwnerId).toBe(USER_A);
  });
});

describe("my-predictions unload isolation (T02)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function flush() {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  async function buildCase(kind) {
    const list = deferredList();
    const filters = deferredList();
    const loaded = loadPage({
      listMyPredictions: list.fn,
      listLeagueSeasons: filters.fn,
    });
    loaded.storage.set("auth_user_id", USER_A);

    if (kind === "first") {
      const promise = loaded.page.onLoad();
      return { loaded, list, filters, pending: list.calls[0], promise };
    }
    if (kind === "silent") {
      const loading = loaded.page.onLoad();
      list.calls[0].resolve(pageWithItems());
      await loading;
      filters.calls[0].resolve({ statusCode: 200, data: { items: [] } });
      loaded.page.onShow();
      loaded.page.onHide();
      loaded.predictionsDirty.markPredictionsDirty({ userId: USER_A });
      const promise = loaded.page.onShow();
      return { loaded, list, filters, pending: list.calls[1], promise };
    }
    if (kind === "filter") {
      const promise = loaded.page.onLoad();
      list.calls[0].resolve(pageWithItems());
      await flush();
      return { loaded, list, filters, pending: filters.calls[0], promise };
    }
    if (kind === "pagination") {
      const loading = loaded.page.onLoad();
      list.calls[0].resolve(pageWithItems({ page: { has_more: true, next_cursor: "cursor-a" } }));
      await loading;
      filters.calls[0].resolve({ statusCode: 200, data: { items: [] } });
      const promise = loaded.page.onMore();
      return { loaded, list, filters, pending: list.calls[1], promise };
    }
    // auto empty scan
    const promise = loaded.page.onLoad();
    list.calls[0].resolve({
      statusCode: 200,
      data: { items: [], page: { has_more: true, next_cursor: "cursor-empty" } },
    });
    await flush();
    return { loaded, list, filters, pending: list.calls[1], promise };
  }

  const kinds = ["first", "silent", "filter", "pagination", "auto-empty"];
  const settlements = ["resolve", "reject"];
  const cases = [];
  for (const kind of kinds) for (const settlement of settlements) cases.push({ kind, settlement });

  it.each(cases)("$kind request settled by $settlement after unload stays inert", async ({ kind, settlement }) => {
    const { loaded, list, filters, pending, promise } = await buildCase(kind);
    expect(pending).toBeTruthy();
    const listCalls = list.fn.mock.calls.length;
    const filterCalls = filters.fn.mock.calls.length;
    const sessionBefore = JSON.stringify(loaded.predictionsDirty.readSessionPredictionsDirty());

    const setData = vi.spyOn(loaded.page, "setData");
    const markerOps = [];
    const realGet = globalThis.wx.getStorageSync;
    const realSet = globalThis.wx.setStorageSync;
    const realRemove = globalThis.wx.removeStorageSync;
    vi.spyOn(globalThis.wx, "getStorageSync").mockImplementation((key) => {
      if (key === loaded.predictionsDirty.DIRTY_KEY) markerOps.push(["get", key]);
      return realGet(key);
    });
    vi.spyOn(globalThis.wx, "setStorageSync").mockImplementation((key, value) => {
      if (key === loaded.predictionsDirty.DIRTY_KEY) markerOps.push(["set", key, value]);
      return realSet(key, value);
    });
    vi.spyOn(globalThis.wx, "removeStorageSync").mockImplementation((key) => {
      if (key === loaded.predictionsDirty.DIRTY_KEY) markerOps.push(["remove", key]);
      return realRemove(key);
    });

    loaded.page.onUnload();
    if (settlement === "resolve") pending.resolve(pageWithItems());
    else pending.reject(new Error("offline"));
    await promise;
    await flush();

    expect(setData).not.toHaveBeenCalled();
    expect(markerOps).toEqual([]);
    expect(list.fn.mock.calls.length).toBe(listCalls);
    expect(filters.fn.mock.calls.length).toBe(filterCalls);
    expect(JSON.stringify(loaded.predictionsDirty.readSessionPredictionsDirty())).toBe(sessionBefore);
  });

  it("onHide still lets an in-flight first page finish and apply its result", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();
    loaded.page.onHide();
    list.calls[0].resolve(pageWithItems());
    await loading;
    expect(loaded.page.data.items).toHaveLength(1);
  });
});

describe("my-predictions terminal cleanup matrix (F03)", () => {
  const DIRTY_KEY = "my_predictions_dirty";
  const TERMINAL_RESULTS = [
    { label: "401", state: "unauthorized", result: { statusCode: 401, code: "UNAUTHORIZED", message: "身份缺失" } },
    { label: "409 USER_DELETED", state: "userDeleted", result: { statusCode: 409, code: "USER_DELETED", message: "账号已注销" } },
    { label: "404 USER_NOT_FOUND", state: "userNotFound", result: { statusCode: 404, code: "USER_NOT_FOUND", message: "用户不存在" } },
  ];
  const STATES = ["legacy-true", "legacy-number", "ownerless", "session", "owned-a-b", "session-b"];
  const KINDS = ["first", "silent", "auto-empty"];

  function startAccountFor(state) {
    return state === "owned-a-b" ? USER_A : "";
  }

  function seedState(loaded, state) {
    if (state === "legacy-true") loaded.storage.set(DIRTY_KEY, true);
    if (state === "legacy-number") loaded.storage.set(DIRTY_KEY, 424242);
    if (state === "ownerless") loaded.storage.set(DIRTY_KEY, { userId: null, version: 777 });
    if (state === "session") loaded.predictionsDirty.markPredictionsDirty();
    if (state === "owned-a-b") loaded.storage.set(DIRTY_KEY, { entries: { [USER_A]: 111, [USER_B]: 222 } });
    if (state === "session-b") {
      loaded.storage.set(DIRTY_KEY, { entries: { [USER_B]: 222 } });
      loaded.predictionsDirty.markPredictionsDirty();
    }
  }

  function expectedEntries(state) {
    if (state === "owned-a-b" || state === "session-b") return { entries: { [USER_B]: 222 } };
    return undefined;
  }

  async function runMatrix(kind, state, terminal) {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    const account = startAccountFor(state);
    if (account) loaded.storage.set("auth_user_id", account);

    if (kind === "silent") {
      const loading = loaded.page.onLoad();
      list.calls[0].resolve(pageWithItems());
      await loading;
      seedState(loaded, state);
      loaded.page.onShow();
      loaded.page.onHide();
      const show = loaded.page.onShow();
      expect(list.calls).toHaveLength(2);
      list.calls[1].resolve(terminal.result);
      await show;
    } else if (kind === "auto-empty") {
      seedState(loaded, state);
      const loading = loaded.page.onLoad();
      list.calls[0].resolve({
        statusCode: 200,
        data: { items: [], page: { has_more: true, next_cursor: "cursor-empty" } },
      });
      await vi.waitFor(() => expect(list.calls).toHaveLength(2));
      list.calls[1].resolve(terminal.result);
      await loading;
    } else {
      seedState(loaded, state);
      const loading = loaded.page.onLoad();
      list.calls[0].resolve(terminal.result);
      await loading;
    }
    return loaded;
  }

  const matrix = [];
  for (const kind of KINDS) {
    for (const terminal of TERMINAL_RESULTS) {
      for (const state of STATES) matrix.push({ kind, terminal, state });
    }
  }

  it.each(matrix)("$kind / $terminal.label / $state clears display and the matching marker", async ({ kind, state, terminal }) => {
    const loaded = await runMatrix(kind, state, terminal);

    expect(loaded.page.data.state).toBe(terminal.state);
    expect(loaded.page.data.items).toEqual([]);
    expect(loaded.page.data.weeks).toEqual([]);
    expect(loaded.page.data.nextCursor).toBeNull();
    expect(loaded.page.data.hasMore).toBe(false);
    expect(loaded.page.data.loadingMore).toBe(false);
    expect(loaded.page.data.showShareSheet).toBe(false);
    expect(loaded.page.data.shareRoundChoices).toEqual([]);
    expect(loaded.predictionsDirty.readSessionPredictionsDirty()).toBeNull();

    const stored = loaded.storage.get(DIRTY_KEY);
    const expected = expectedEntries(state);
    if (expected === undefined) {
      expect(stored).toBeUndefined();
    } else {
      expect(stored).toEqual(expected);
    }
    // 原有 B 版本不变；无 B 时不生成 B。
    const entries = stored && stored.entries ? stored.entries : {};
    if (state === "owned-a-b" || state === "session-b") expect(entries[USER_B]).toBe(222);
    else expect(entries[USER_B]).toBeUndefined();
  });

  it("a newer submission during a terminal request keeps the new version", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    loaded.storage.set(DIRTY_KEY, { entries: { [USER_A]: 111 } });
    const loading = loaded.page.onLoad();
    loaded.predictionsDirty.markPredictionsDirty({ userId: USER_A });
    list.calls[0].resolve({ statusCode: 401, code: "UNAUTHORIZED", message: "身份缺失" });
    await loading;
    expect(loaded.page.data.state).toBe("unauthorized");
    const entries = loaded.storage.get(DIRTY_KEY).entries;
    expect(entries[USER_A]).toBeGreaterThan(111);
  });

  it("owned A with the current id temporarily missing keeps the A marker", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    loaded.storage.set(DIRTY_KEY, { entries: { [USER_A]: 111 } });
    const loading = loaded.page.onLoad();
    loaded.storage.delete("auth_user_id");
    list.calls[0].resolve({ statusCode: 409, code: "USER_DELETED", message: "账号已注销" });
    await loading;
    expect(loaded.page.data.state).toBe("userDeleted");
    expect(loaded.storage.get(DIRTY_KEY)).toEqual({ entries: { [USER_A]: 111 } });
  });

  it("manual pagination terminal only clears the display and never consumes the first-page marker", async () => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    const loading = loaded.page.onLoad();
    list.calls[0].resolve(pageWithItems({ page: { has_more: true, next_cursor: "cursor-a" } }));
    await loading;
    loaded.storage.set(DIRTY_KEY, { entries: { [USER_A]: 111 } });
    const more = loaded.page.onMore();
    list.calls[1].resolve({ statusCode: 404, code: "USER_NOT_FOUND", message: "用户不存在" });
    await more;
    expect(loaded.page.data.state).toBe("userNotFound");
    expect(loaded.page.data.items).toEqual([]);
    expect(loaded.storage.get(DIRTY_KEY)).toEqual({ entries: { [USER_A]: 111 } });
  });

  const PRESERVED = [
    { label: "404 other", result: { statusCode: 404, code: "ROUND_NOT_FOUND", message: "轮次未接入" } },
    { label: "409 other", result: { statusCode: 409, code: "CONFLICT", message: "冲突" } },
    { label: "429", result: { statusCode: 429, code: "RATE_LIMITED", message: "太频繁" } },
    { label: "500", result: { statusCode: 500, code: "SERVER_ERROR", message: "boom" } },
    { label: "network", result: { statusCode: 0, code: "NETWORK_ERROR", message: "网络异常" } },
  ];

  it.each(PRESERVED)("$label keeps the first-page marker", async ({ result }) => {
    const list = deferredList();
    const loaded = loadPage({ listMyPredictions: list.fn });
    loaded.storage.set("auth_user_id", USER_A);
    loaded.storage.set(DIRTY_KEY, { entries: { [USER_A]: 111 } });
    const loading = loaded.page.onLoad();
    list.calls[0].resolve(result);
    await loading;
    expect(loaded.page.data.state).not.toBe("unauthorized");
    expect(loaded.storage.get(DIRTY_KEY)).toEqual({ entries: { [USER_A]: 111 } });
  });
});

describe("my-predictions round choices (R17)", () => {
  function catalogWithRounds(roundIds) {
    return vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [{
          league_id: "premier_league",
          season_id: "2026_2027",
          season_label: "2026/27",
          round_ids: roundIds,
        }],
      },
    }));
  }

  it("keeps 01, 001 and 0001 as three catalog candidates and navigates by index", async () => {
    const loaded = loadPage({ listLeagueSeasons: catalogWithRounds(["01", "001", "0001"]) });
    await loaded.page.onLoad();
    expect(loaded.page.data.roundsBySeason["premier_league|2026_2027"]).toEqual(["01", "001", "0001"]);

    loaded.page.onShareLeagueChange({ detail: { value: "1" } });
    loaded.page.onShareSeasonChange({ detail: { value: "1" } });
    expect(loaded.page.data.shareRoundOptions).toHaveLength(4);

    loaded.page.onShareRoundChange({ detail: { value: "2" } });
    expect(loaded.page.data.shareRoundId).toBe("001");
    loaded.page.onShareConfirm();
    const url = loaded.navs.at(-1)[1];
    expect(url).toContain("round_id=001");
    expect(url).not.toContain("round_id=1&");
  });

  it("builds distinct quick choices from records and uses the dataset round id", async () => {
    const listMyPredictions = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          prediction({ prediction_id: "p-1", round_id: "01" }),
          prediction({ prediction_id: "p-2", round_id: "001" }),
          prediction({ prediction_id: "p-3", round_id: "0001" }),
        ],
        page: { has_more: false, next_cursor: null },
      },
    }));
    const loaded = loadPage({
      listMyPredictions,
      listLeagueSeasons: catalogWithRounds(["01", "001", "0001"]),
    });
    await loaded.page.onLoad();
    loaded.page.onShareCardTap();
    expect(loaded.page.data.shareRoundChoices).toHaveLength(3);
    const keys = loaded.page.data.shareRoundChoices.map((choice) => choice.roundId);
    expect(keys).toEqual(["01", "001", "0001"]);

    loaded.page.onShareChoiceTap({
      currentTarget: {
        dataset: { leagueId: "premier_league", seasonId: "2026_2027", roundId: "0001" },
      },
    });
    expect(loaded.navs.at(-1)[1]).toContain("round_id=0001");
  });

  it("does not write numeric values back into selected or navigated rounds", async () => {
    const loaded = loadPage({ listLeagueSeasons: catalogWithRounds(["01", "001", "0001"]) });
    await loaded.page.onLoad();
    loaded.page.onShareLeagueChange({ detail: { value: "1" } });
    loaded.page.onShareSeasonChange({ detail: { value: "1" } });
    loaded.page.onShareRoundChange({ detail: { value: "3" } });
    expect(loaded.page.data.shareRoundId).toBe("0001");
    loaded.page.navigateToShareCard("premier_league", "2026_2027", "0001");
    expect(loaded.navs.at(-1)[1]).toContain("round_id=0001");
  });
});
