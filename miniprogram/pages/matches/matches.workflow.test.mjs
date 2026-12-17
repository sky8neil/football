import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const MATCHES_JS = join(HERE, "matches.js");
const MATCHES_WXML = join(HERE, "matches.wxml");
const LEAGUE_UTIL = join(HERE, "..", "..", "utils", "matches-default-league.js");
const savedGlobals = {
  Page: Object.getOwnPropertyDescriptor(globalThis, "Page"),
  wx: Object.getOwnPropertyDescriptor(globalThis, "wx"),
};

const match = (id) => ({
  match_id: id,
  league_id: "premier_league",
  kickoff_at: "2026-09-01T10:00:00.000Z",
  match_status: "scheduled",
  can_predict: true,
  can_predict_reason: null,
  regular_home_score: null,
  regular_away_score: null,
  home_team: { team_id: "arsenal", name: "阿森纳" },
  away_team: { team_id: "chelsea", name: "切尔西" },
});

function loadCommonJs(file, requires) {
  const module = { exports: {} };
  const factory = runInThisContext(`(function (module, exports, require) {\n${readFileSync(file, "utf8")}\n})`, {
    filename: file,
  });
  factory(module, module.exports, requires);
  return module.exports;
}

function loadFreshness() {
  return loadCommonJs(join(HERE, "..", "..", "utils", "freshness.js"), () => {
    throw new Error("freshness has no dependencies");
  });
}

function loadLocalUtil(name) {
  return loadCommonJs(join(HERE, "..", "..", "utils", name), () => {
    throw new Error(`${name} has no dependencies`);
  });
}

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

function loadPage({
  matchesResult,
  submitResult,
  listMatches: listMatchesOverride,
  getLeagueStatus: getLeagueStatusOverride,
  getMyLeagueSummary: getMyLeagueSummaryOverride,
  getLoginGeneration,
} = {}) {
  let loginGeneration = 0;
  const listMatches = listMatchesOverride || vi.fn(async () => matchesResult || ({
    statusCode: 200,
    data: { items: [], page: { has_more: false, next_cursor: null } },
  }));
  const getLeagueStatus = getLeagueStatusOverride || vi.fn(async () => ({ statusCode: 200, data: { items: [] } }));
  const getMyLeagueSummary = getMyLeagueSummaryOverride || vi.fn(async () => ({
    statusCode: 200,
    data: { availability: "not_available", reason: "not_available", summary: null },
  }));
  const submitPrediction = vi.fn(async () => submitResult || ({ statusCode: 201 }));
  const pageConfig = {};
  const storage = new Map();
  const switchTab = vi.fn();
  Object.defineProperty(globalThis, "Page", {
    value: (config) => Object.assign(pageConfig, config),
    configurable: true,
  });
  Object.defineProperty(globalThis, "wx", {
    value: {
      getStorageSync: (key) => storage.get(key),
      setStorageSync: (key, value) => { storage.set(key, value); },
      removeStorageSync: (key) => { storage.delete(key); },
      switchTab,
      stopPullDownRefresh: vi.fn(),
    },
    configurable: true,
  });
  const logoRegistry = { getTeamLogo: () => "team.png", getLeagueLogo: () => "league.png" };
  const nickname = { resolveNickname: () => "球友", truncateNickname: (value) => value };
  loadCommonJs(MATCHES_JS, (id) => {
    if (id === "../../utils/freshness.js") return loadFreshness();
    if (id === "../../utils/match-snapshot.js") return loadLocalUtil("match-snapshot.js");
    if (id === "../../services/auth.js") {
      return { getLoginGeneration: getLoginGeneration || (() => loginGeneration) };
    }
    if (id === "../../utils/logo-registry.js") return logoRegistry;
    if (id === "../../utils/team-presentation.js") {
      return {
        presentTeam: (team, leagueId) => ({
          teamId: team && team.team_id,
          nameZh: "球队资料待补全",
          logo: logoRegistry.getTeamLogo(leagueId, team),
          missing: true,
        }),
      };
    }
    if (id === "../../utils/nickname.js") return nickname;
    if (id === "../../services/matches.js") return { listMatches };
    if (id === "../../services/leagues.js") return { getLeagueStatus };
    if (id === "../../utils/matches-default-league.js") {
      return loadCommonJs(LEAGUE_UTIL, () => { throw new Error("Unexpected league utility dependency"); });
    }
    if (id === "../../services/predictions.js") {
      return { createUuidV4: () => "00000000-0000-4000-8000-000000000001", submitPrediction, getMyLeagueSummary };
    }
    if (id === "../../utils/crowd-copy.js") return { COPY: { homeLink: "大家怎么选 ›" } };
    if (id === "../../utils/ui-layout.js") return { headerHeight: () => 88 };
    if (id === "../../utils/match-presentation.js") {
      return loadCommonJs(join(HERE, "..", "..", "utils", "match-presentation.js"), () => {
        throw new Error("match-presentation has no dependencies");
      });
    }
    if (id === "../../utils/match-card-state.js") {
      return loadCommonJs(join(HERE, "..", "..", "utils", "match-card-state.js"), () => {
        throw new Error("match-card-state has no dependencies");
      });
    }
    if (id === "../../utils/rankings-view-model.js") return { currentSeasonId: () => "2026_2027" };
    if (id === "../../utils/level-season.js") {
      return loadCommonJs(join(HERE, "..", "..", "utils", "level-season.js"), () => {
        throw new Error("level-season has no dependencies");
      });
    }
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
  const page = Object.assign({}, pageConfig, {
    data: JSON.parse(JSON.stringify(pageConfig.data)),
    setData(patch) { Object.assign(this.data, patch); },
  });
  return {
    page,
    listMatches,
    submitPrediction,
    getLeagueStatus,
    getMyLeagueSummary,
    storage,
    switchTab,
    bumpLoginGeneration() { loginGeneration += 1; },
  };
}

function predictedMatch(id, home, away) {
  return {
    ...match(id),
    can_predict: false,
    can_predict_reason: "ALREADY_SUBMITTED",
    my_prediction: { pred_home_score: home, pred_away_score: away, match_score: null },
  };
}

function listResult(items, page = { has_more: false, next_cursor: null }) {
  return { statusCode: 200, data: { items, page } };
}

function queuePromises(entries) {
  let calls = 0;
  return vi.fn(() => entries[Math.min(calls++, entries.length - 1)].promise);
}

afterEach(() => {
  for (const [key, descriptor] of Object.entries(savedGlobals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

describe("matches page gateway workflows", () => {
  it("renders supported league tabs with their registered logos", () => {
    const { page } = loadPage();
    page.onLoad();

    expect(page.data.leagues.map(({ id, name, logo }) => [id, name, logo])).toEqual([
      ["premier_league", "英超", "league.png"],
      ["la_liga", "西甲", "league.png"],
      ["serie_a", "意甲", "league.png"],
      ["bundesliga", "德甲", "league.png"],
      ["ligue_1", "法甲", "league.png"],
      ["chinese_super_league", "中超", "league.png"],
      ["champions_league", "欧冠", "league.png"],
    ]);
  });

  it("loads matches for the selected league and Beijing calendar date", async () => {
    const { page, listMatches } = loadPage({
      matchesResult: { statusCode: 200, data: { items: [match("match-1")] } },
    });
    page.setData({ selectedLeague: "la_liga", selectedDate: "2026-09-01" });

    await page.loadFirstPage();

    expect(listMatches).toHaveBeenCalledWith({
      from: "2026-08-31T16:00:00.000Z",
      to: "2026-09-01T16:00:00.000Z",
      league_id: "la_liga",
      limit: 100,
    });
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((item) => item.match_id)).toEqual(["match-1"]);
  });

  it("loads the next page using the API cursor and appends matches", async () => {
    const { page, listMatches } = loadPage({
      matchesResult: {
        statusCode: 200,
        data: { items: [match("match-2")], page: { has_more: false, next_cursor: null } },
      },
    });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      hasMore: true,
      nextCursor: "next-page",
    });

    page.onMore();
    await vi.waitFor(() => expect(page.data.loadingMore).toBe(false));

    expect(listMatches).toHaveBeenCalledWith(expect.objectContaining({ cursor: "next-page" }));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["match-1", "match-2"]);
  });

  it("submits the edited score with a UUID and locks the submitted prediction", async () => {
    const { page, submitPrediction } = loadPage();
    const item = match("match-1");
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01", items: [item] });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";

    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());

    expect(submitPrediction).toHaveBeenCalledWith({
      idempotencyKey: "00000000-0000-4000-8000-000000000001",
      matchId: "match-1",
      homeScore: 2,
      awayScore: 1,
    });
    await vi.waitFor(() => expect(page.uiStates[key]).toBe("submitted_locked"));
    expect(page.submittedMap[key]).toEqual({ home: 2, away: 1, generation: 0 });
  });

  it("prefers server my_prediction over a conflicting local submittedMap", () => {
    const { page } = loadPage();
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 2, away: 1 };
    const decorated = page.decorateItem({
      ...match("match-1"),
      can_predict: false,
      can_predict_reason: "ALREADY_SUBMITTED",
      my_prediction: { pred_home_score: 1, pred_away_score: 0, match_score: null },
    });
    expect(decorated.predText).toBe("已提交 1 : 0 · 不可修改");
    expect(decorated.uiState).toBe("submitted_locked");
    expect(decorated.showPredict).toBe(false);
  });

  it("uses local submittedMap only when server my_prediction is missing or empty", () => {
    const { page } = loadPage();
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 2, away: 1 };
    const missing = page.decorateItem(match("match-1"));
    const empty = page.decorateItem({ ...match("match-1"), my_prediction: null });
    const blank = page.decorateItem({ ...match("match-1"), my_prediction: {} });
    expect(missing.predText).toBe("已提交 2 : 1 · 不可修改");
    expect(empty.predText).toBe("已提交 2 : 1 · 不可修改");
    expect(blank.predText).toBe("已提交 2 : 1 · 不可修改");
    expect(missing.uiState).toBe("submitted_locked");
  });

  it("keeps optimistic local prediction after reload when the list still has empty my_prediction", async () => {
    const { page, submitPrediction } = loadPage({
      matchesResult: {
        statusCode: 200,
        data: { items: [match("match-1")], page: { has_more: false, next_cursor: null } },
      },
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";

    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(page.data.items[0] && page.data.items[0].predText).toBe("已提交 2 : 1 · 不可修改"));

    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.doneCount).toBe(1);
    expect(page.data.openCount).toBe(0);
    expect(page.data.hintText).toContain("已预测 1 场");
  });

  it("lets a later server my_prediction replace the optimistic local scores on refresh", async () => {
    const { page } = loadPage({
      matchesResult: {
        statusCode: 200,
        data: {
          items: [{
            ...match("match-1"),
            can_predict: false,
            can_predict_reason: "ALREADY_SUBMITTED",
            my_prediction: { pred_home_score: 0, pred_away_score: 0, match_score: 0 },
          }],
          page: { has_more: false, next_cursor: null },
        },
      },
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 2, away: 1 };

    await page.loadFirstPage();

    expect(page.data.items[0].predText).toBe("我的预测 0 : 0 · 得分 +0");
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.doneCount).toBe(1);
  });

  it("refreshItems keeps server my_prediction and resyncs submitted counts", () => {
    const { page } = loadPage();
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 3, away: 3 };
    page.setData({
      items: [page.decorateItem({
        ...match("match-1"),
        can_predict: false,
        can_predict_reason: "ALREADY_SUBMITTED",
        my_prediction: { pred_home_score: 1, pred_away_score: 1, match_score: null },
      })],
      openCount: 1,
      doneCount: 0,
    });

    page.refreshItems();

    expect(page.data.items[0].predText).toBe("已提交 1 : 1 · 不可修改");
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.doneCount).toBe(1);
    expect(page.data.openCount).toBe(0);
  });

  it("does not let another date or page's local prediction pollute the current list", async () => {
    const { page, listMatches } = loadPage({
      matchesResult: {
        statusCode: 200,
        data: { items: [match("match-2")], page: { has_more: false, next_cursor: null } },
      },
    });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-02",
      items: [page.decorateItem({ ...match("match-1"), match_id: "match-1" })],
      hasMore: true,
      nextCursor: "next-page",
    });
    page.submittedMap["premier_league:2026-09-01:match-1"] = { home: 4, away: 0 };
    page.submittedMap["premier_league:2026-09-02:match-2"] = { home: 1, away: 1 };

    page.onMore();
    await vi.waitFor(() => expect(page.data.loadingMore).toBe(false));

    expect(listMatches).toHaveBeenCalledWith(expect.objectContaining({ cursor: "next-page" }));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["match-1", "match-2"]);
    expect(page.data.items[0].predText).toBe("");
    expect(page.data.items[0].showPredict).toBe(true);
    expect(page.data.items[1].predText).toBe("已提交 1 : 1 · 不可修改");
    expect(page.data.items[1].uiState).toBe("submitted_locked");
  });

  it("renders 0-0 scores and settled 0 points from the server prediction", () => {
    const { page } = loadPage();
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const decorated = page.decorateItem({
      ...match("match-1"),
      match_status: "finished",
      can_predict: false,
      can_predict_reason: "CLOSED",
      regular_home_score: 0,
      regular_away_score: 0,
      settlement_status: "settled",
      my_prediction: { pred_home_score: 1, pred_away_score: 0, match_score: 0 },
    });
    expect(decorated.scoreText).toBe("0 : 0");
    expect(decorated.scoreSub).toBe("FT");
    expect(decorated.predText).toBe("我的预测 1 : 0 · 得分 +0");
    expect(decorated.uiState).toBe("submitted_locked");
  });

  it("prefers live score while live and regular score after finish", () => {
    const { page } = loadPage();
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const live = page.decorateItem({
      ...match("match-1"),
      match_status: "live",
      can_predict: false,
      live_home_score: 1,
      live_away_score: 2,
    });
    expect(live.scoreText).toBe("1 : 2");
    expect(live.scoreSub).toBe("LIVE");

    const finished = page.decorateItem({
      ...match("match-1"),
      match_status: "finished",
      can_predict: false,
      regular_home_score: 1,
      regular_away_score: 2,
      live_home_score: null,
      live_away_score: null,
    });
    expect(finished.scoreText).toBe("1 : 2");
  });

  it("does not treat leftover submittedMap as the visitor prediction when AUTH_REQUIRED", () => {
    const { page } = loadPage();
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 2, away: 1 };
    page.uiStates[key] = "submitted_locked";
    const decorated = page.decorateItem({
      ...match("match-1"),
      can_predict: false,
      can_predict_reason: "AUTH_REQUIRED",
      my_prediction: null,
    });
    expect(decorated.predText).toBe("未预测");
    expect(decorated.chipText).toBe("需登录后预测");
    expect(decorated.uiState).toBe("collapsed");
    expect(decorated.editorVisible).toBe(false);
    expect(decorated.showPredict).toBe(false);
  });

  it("does not reuse submittedMap after login generation changes", () => {
    let generation = 0;
    const { page } = loadPage({ getLoginGeneration: () => generation });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 2, away: 1, generation: 0 };
    page.uiStates[key] = "submitted_locked";
    generation = 1;
    const decorated = page.decorateItem({ ...match("match-1"), my_prediction: null });
    expect(decorated.predText).toBe("");
    expect(decorated.showPredict).toBe(true);
    expect(decorated.uiState).toBe("collapsed");
    expect(decorated.editorVisible).toBe(false);
  });

  it("ignores a late submit result after login generation changes", async () => {
    let settle;
    const pending = new Promise((resolve) => { settle = resolve; });
    const { page, submitPrediction, bumpLoginGeneration } = loadPage({ submitResult: pending });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";
    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    bumpLoginGeneration();
    settle({ statusCode: 201 });
    await Promise.resolve();
    await Promise.resolve();
    expect(page.submittedMap[key]).toBeUndefined();
    const decorated = page.decorateItem({ ...match("match-1"), my_prediction: null });
    expect(decorated.predText).toBe("");
    expect(decorated.showPredict).toBe(true);
    expect(decorated.uiState).toBe("collapsed");
  });

  it("discards a late match list from a previous login generation after listMatches is issued", async () => {
    const pending = deferred();
    const nextList = deferred();
    let generation = 0;
    const listMatches = queuePromises([pending, nextList]);
    const { page, getLeagueStatus } = loadPage({ listMatches, getLoginGeneration: () => generation });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const loading = page.loadFirstPage();
    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    generation = 1;
    pending.resolve(listResult([predictedMatch("match-1", 2, 1)]));
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
    nextList.resolve(listResult([match("new-1")]));
    await loading;
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(page.data.state).toBe("list");
    expect(listMatches).toHaveBeenCalledTimes(2);
    expect(getLeagueStatus).toHaveBeenCalledTimes(2);
  });

  it("does not stay loading after generation changes once league status and listMatches are in flight", async () => {
    const status = deferred();
    const pendingList = deferred();
    const nextList = deferred();
    const { page, listMatches, getLeagueStatus, bumpLoginGeneration } = loadPage({
      getLeagueStatus: queuePromises([status, { promise: Promise.resolve({ statusCode: 200, data: { items: [] } }) }]),
      listMatches: queuePromises([pendingList, nextList]),
    });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const loading = page.loadFirstPage();
    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalledTimes(1));
    status.resolve({ statusCode: 200, data: { items: [] } });
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    bumpLoginGeneration();
    pendingList.resolve(listResult([predictedMatch("old-1", 2, 1)]));
    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
    expect(page.data.state).toBe("loading");
    expect(page.data.items).toEqual([]);
    nextList.resolve(listResult([match("new-1")]));
    await loading;
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(listMatches).toHaveBeenCalledTimes(2);
    expect(getLeagueStatus).toHaveBeenCalledTimes(2);
  });

  it("does not reset a newer identity load when a previous list arrives late", async () => {
    const status = deferred();
    const pendingList = deferred();
    const nextList = deferred();
    const { page, listMatches, getLeagueStatus, bumpLoginGeneration } = loadPage({
      getLeagueStatus: queuePromises([
        status,
        { promise: Promise.resolve({ statusCode: 200, data: { items: [] } }) },
      ]),
      listMatches: queuePromises([pendingList, nextList]),
    });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.initialized = true;
    page.hasShown = true;
    const stale = page.loadFirstPage();
    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalledTimes(1));
    status.resolve({ statusCode: 200, data: { items: [] } });
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    bumpLoginGeneration();
    page.onShow();
    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
    pendingList.resolve(listResult([predictedMatch("old-1", 2, 1)]));
    await stale;
    expect(page.data.state).toBe("loading");
    expect(page.data.items).toEqual([]);
    expect(listMatches).toHaveBeenCalledTimes(2);
    expect(getLeagueStatus).toHaveBeenCalledTimes(2);
    nextList.resolve(listResult([match("new-1")]));
    await vi.waitFor(() => expect(page.data.state).toBe("list"));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(listMatches).toHaveBeenCalledTimes(2);
    expect(getLeagueStatus).toHaveBeenCalledTimes(2);
  });

  it("does not append a previous identity page or stay loading-more after login generation changes", async () => {
    const pendingMore = deferred();
    const nextList = deferred();
    const { page, listMatches, bumpLoginGeneration } = loadPage({
      listMatches: queuePromises([pendingMore, nextList]),
    });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      state: "list",
      hasMore: true,
      nextCursor: "next-page",
    });
    page.loginGeneration = 0;
    page.onMore();
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    bumpLoginGeneration();
    pendingMore.resolve(listResult([predictedMatch("old-2", 4, 0)]));
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
    expect(page.data.loadingMore).toBe(false);
    expect(page.data.items.some((item) => item.match_id === "old-2")).toBe(false);
    nextList.resolve(listResult([match("new-1")]));
    await vi.waitFor(() => expect(page.data.state).toBe("list"));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(listMatches).toHaveBeenCalledTimes(2);
  });

  it("reloads offseason card cleanly after login generation changes without requesting personal summary", async () => {
    const pendingList = deferred();
    const nextList = deferred();
    const { page, getMyLeagueSummary, listMatches, bumpLoginGeneration } = loadPage({
      listMatches: queuePromises([pendingList, nextList]),
      getLeagueStatus: vi.fn(async () => ({
        statusCode: 200,
        data: { items: [{ league_id: "premier_league", phase: "completed", active_season_id: "2026", champion_team_name: "阿森纳", next_season_kickoff_at: null }] },
      })),
    });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const stale = page.loadFirstPage();
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    bumpLoginGeneration();
    pendingList.resolve(listResult([]));
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
    nextList.resolve(listResult([]));
    await stale;
    expect(page.data.state).toBe("offseason");
    expect(page.data.offseasonInfo).toEqual({
      leagueName: "英超",
      seasonLabel: "2026",
      championTeamName: "阿森纳",
    });
    expect(getMyLeagueSummary).not.toHaveBeenCalled();
  });

  it("does not apply a late submit or reset a newer identity load after generation changes", async () => {
    const pendingSubmit = deferred();
    const pendingList = deferred();
    const { page, submitPrediction, listMatches, bumpLoginGeneration } = loadPage({
      submitResult: pendingSubmit.promise,
      listMatches: vi.fn(() => pendingList.promise),
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      state: "list",
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";
    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    expect(page.data.items[0].uiState).toBe("submitting");
    bumpLoginGeneration();
    const fresh = page.loadFirstPage();
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    pendingSubmit.resolve({ statusCode: 201 });
    await Promise.resolve();
    await Promise.resolve();
    expect(page.submittedMap[key]).toBeUndefined();
    expect(page.data.items).toEqual([]);
    expect(page.data.state).toBe("loading");
    expect(listMatches).toHaveBeenCalledTimes(1);
    pendingList.resolve(listResult([match("new-1")]));
    await fresh;
    expect(page.data.state).toBe("list");
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(page.data.items[0].uiState).not.toBe("submitting");
    expect(submitPrediction).toHaveBeenCalledTimes(1);
    expect(listMatches).toHaveBeenCalledTimes(1);
  });

  it("refreshItems does not restore already rendered previous-identity my_prediction after generation bump", () => {
    const { page, bumpLoginGeneration } = loadPage();
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.setData({
      items: [page.decorateItem(predictedMatch("match-1", 2, 1))],
      state: "list",
    });
    expect(page.data.items[0].predText).toBe("已提交 2 : 1 · 不可修改");
    bumpLoginGeneration();
    page.refreshItems();
    expect(page.data.items).toEqual([]);
    expect(page.data.items.some((item) => item.my_prediction || (item.predText && item.predText.includes("2 : 1")))).toBe(false);
  });

  it("does not let a late previous pagination clear a newer list's loadingMore or retrigger onMore", async () => {
    const pendingA = deferred();
    const pendingB = deferred();
    const { page, listMatches } = loadPage({
      listMatches: queuePromises([pendingA, pendingB]),
    });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      state: "list",
      hasMore: true,
      nextCursor: "cursor-a",
    });
    page.onMore();
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
    expect(page.data.loadingMore).toBe(true);

    page.requestSerial += 1;
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-02",
      items: [page.decorateItem(match("match-2"))],
      state: "list",
      hasMore: true,
      nextCursor: "cursor-b",
      loadingMore: false,
    });
    page.onMore();
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
    expect(page.data.loadingMore).toBe(true);

    pendingA.resolve(listResult([match("late-a")]));
    await Promise.resolve();
    await Promise.resolve();

    expect(page.data.loadingMore).toBe(true);
    expect(page.data.items.map((item) => item.match_id)).toEqual(["match-2"]);
    page.onMore();
    expect(listMatches).toHaveBeenCalledTimes(2);

    pendingB.resolve(listResult([match("match-3")]));
    await vi.waitFor(() => expect(page.data.loadingMore).toBe(false));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["match-2", "match-3"]);
    expect(listMatches).toHaveBeenCalledTimes(2);
  });

  it("clears already rendered previous-identity predictions when generation changes", () => {
    const { page, bumpLoginGeneration } = loadPage();
    const key = "premier_league:2026-09-01:match-1";
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.submittedMap[key] = { home: 2, away: 1, generation: 0 };
    page.uiStates[key] = "submitted_locked";
    page.setData({
      items: [page.decorateItem(predictedMatch("match-1", 2, 1))],
      state: "list",
    });
    expect(page.data.items[0].predText).toBe("已提交 2 : 1 · 不可修改");
    bumpLoginGeneration();
    page.rememberLoginGeneration();
    expect(page.submittedMap).toEqual({});
    expect(page.uiStates).toEqual({});
    expect(page.data.items).toEqual([]);
  });

  it("does not submit a previous identity draft after refreshItems clears idempotency keys", async () => {
    const { page, submitPrediction, listMatches, getLeagueStatus, bumpLoginGeneration } = loadPage({
      matchesResult: listResult([match("new-1")]),
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      state: "list",
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";
    page.idempotencyKeys[key] = "old-identity-key";
    page.lastPayloads[key] = { home: 2, away: 1 };
    page.loginGeneration = 0;
    bumpLoginGeneration();

    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await Promise.resolve();

    expect(submitPrediction).not.toHaveBeenCalled();
    expect(page.idempotencyKeys[key]).toBeUndefined();
    expect(page.drafts[key]).toBeUndefined();
    expect(page.submittedMap[key]).toBeUndefined();

    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalled());
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalled());
    await vi.waitFor(() => expect(page.data.state).toBe("list"));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(submitPrediction).not.toHaveBeenCalled();
  });

  it("does not request a previous identity cursor after generation changes", async () => {
    const { page, listMatches, getLeagueStatus, bumpLoginGeneration } = loadPage({
      matchesResult: listResult([match("new-1")]),
    });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      state: "list",
      hasMore: true,
      nextCursor: "old-identity-cursor",
    });
    page.loginGeneration = 0;
    bumpLoginGeneration();

    page.onMore();
    await Promise.resolve();

    expect(listMatches.mock.calls.some(([params]) => params && params.cursor === "old-identity-cursor")).toBe(false);

    await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalled());
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalled());
    await vi.waitFor(() => expect(page.data.state).toBe("list"));
    expect(page.data.items.map((item) => item.match_id)).toEqual(["new-1"]);
    expect(page.data.items[0].predText).toBe("");
    expect(page.data.loadingMore).toBe(false);
    expect(listMatches.mock.calls.some(([params]) => params && params.cursor === "old-identity-cursor")).toBe(false);
  });

  it("counts server-backed predictions in doneCount even when local submittedMap is empty", () => {
    const { page } = loadPage();
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    page.applyListResult({
      statusCode: 200,
      data: {
        items: [{
          ...match("match-1"),
          can_predict: false,
          can_predict_reason: "ALREADY_SUBMITTED",
          my_prediction: { pred_home_score: 2, pred_away_score: 0, match_score: null },
        }],
        page: { has_more: false, next_cursor: null },
      },
    }, true);
    expect(page.data.items[0].predText).toBe("已提交 2 : 0 · 不可修改");
    expect(page.data.doneCount).toBe(1);
    expect(page.data.openCount).toBe(0);
  });

  it("R4-23: 列表倒退响应保留整组比分/阶段/分钟/观测时间与时钟偏移，筛选和分页互不污染", () => {
    vi.useFakeTimers();
    const { page } = loadPage();
    try {
      page.setData({ selectedLeague: "premier_league", selectedDate: "2026-12-15" });
      vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
      const live = (patch = {}) => ({
        ...match("match-1"),
        match_status: "live",
        live_phase: "second_half",
        display_minute: 70,
        live_home_score: 2,
        live_away_score: 1,
        can_predict: false,
        can_predict_reason: "CLOSED",
        live_score_updated_at: "2026-12-15T11:57:00.000Z",
        last_valid_observed_at: "2026-12-15T11:58:00.000Z",
        server_now: "2026-12-15T12:00:00.000Z",
        ...patch,
      });
      const premierKey = "premier_league:2026-12-15";

      page.applyListResult(listResult([live()]), true, undefined, { queryKey: premierKey, serial: 1 });
      const firstOffset = page.data.items[0]._serverOffset;
      expect(page.data.items[0].scoreText).toBe("2 : 1");
      expect(page.data.items[0].freshnessText).toBe("最后更新于 120 秒前");

      vi.setSystemTime(new Date("2026-12-15T12:00:30.000Z"));
      page.applyListResult(listResult([live({
        live_phase: "first_half",
        display_minute: 65,
        live_home_score: 1,
        live_away_score: 1,
        live_score_updated_at: "2026-12-15T11:40:00.000Z",
        last_valid_observed_at: "2026-12-15T11:50:00.000Z",
        server_now: "2026-12-15T11:55:00.000Z",
      })]), true, undefined, { queryKey: premierKey, serial: 2 });
      expect(page.data.items[0].scoreText).toBe("2 : 1");
      expect(page.data.items[0].live_phase).toBe("second_half");
      expect(page.data.items[0].display_minute).toBe(70);
      expect(page.data.items[0]._freshnessSource.server_now).toBe("2026-12-15T12:00:00.000Z");
      expect(page.data.items[0]._serverOffset).toBe(firstOffset);
      expect(page.data.items[0].freshnessText).toBe("最后更新于 150 秒前");

      // 资格、取消提示与封盘字段独立按新响应更新
      page.applyListResult(listResult([live({
        live_home_score: 1,
        live_away_score: 1,
        last_valid_observed_at: "2026-12-15T11:50:00.000Z",
        server_now: "2026-12-15T11:55:00.000Z",
        can_predict: true,
        can_predict_reason: null,
        is_prediction_closed: false,
      })]), true, undefined, { queryKey: premierKey, serial: 3 });
      expect(page.data.items[0].scoreText).toBe("2 : 1");
      expect(page.data.items[0].can_predict_reason).toBe(null);
      expect(page.data.items[0].is_prediction_closed).toBe(false);

      // 筛选切换隔离缓存：另一个查询条件使用自己的快照
      page.setData({ selectedLeague: "la_liga" });
      page.applyListResult(listResult([live({
        league_id: "la_liga",
        live_home_score: 0,
        live_away_score: 0,
        live_score_updated_at: "2026-12-15T10:58:00.000Z",
        last_valid_observed_at: "2026-12-15T10:59:00.000Z",
        server_now: "2026-12-15T11:00:00.000Z",
      })]), true, undefined, { queryKey: "la_liga:2026-12-15", serial: 4 });
      expect(page.data.items[0].scoreText).toBe("0 : 0");
      page.setData({ selectedLeague: "premier_league" });
      page.applyListResult(listResult([live({
        live_home_score: 0,
        live_away_score: 0,
        last_valid_observed_at: "2026-12-15T10:50:00.000Z",
        server_now: "2026-12-15T10:55:00.000Z",
      })]), true, undefined, { queryKey: premierKey, serial: 5 });
      expect(page.data.items[0].scoreText).toBe("2 : 1");

      // 明确更新的正式纠错按新版本处理
      page.applyListResult(listResult([live({
        live_home_score: 1,
        live_away_score: 1,
        live_score_updated_at: "2026-12-15T12:05:00.000Z",
        last_valid_observed_at: "2026-12-15T11:50:00.000Z",
        server_now: "2026-12-15T11:55:00.000Z",
      })]), true, undefined, { queryKey: premierKey, serial: 6 });
      expect(page.data.items[0].scoreText).toBe("1 : 1");

      // 不完整分页不覆盖已展示的有效比赛
      page.setData({
        selectedLeague: "serie_a",
        items: [page.decorateItem(match("serie-1")), page.decorateItem(match("serie-2"))],
        hasMore: false,
        nextCursor: null,
      });
      // 模拟这些比赛就是当前筛选已展示的数据
      page.itemsQueryKey = "serie_a:2026-12-15";
      page.applyListResult(listResult([match("serie-1")], { has_more: true, next_cursor: "cursor-2" }), true, undefined, { queryKey: "serie_a:2026-12-15", serial: 7 });
      expect(page.data.items.map((item) => item.match_id)).toEqual(["serie-1", "serie-2"]);
      expect(page.data.hasMore).toBe(true);
      page.applyListResult(listResult([match("serie-1")]), true, undefined, { queryKey: "serie_a:2026-12-15", serial: 8 });
      expect(page.data.items.map((item) => item.match_id)).toEqual(["serie-1"]);

      // 换日期后的空页按用户筛选结果正常清空，不被“保留已展示数据”逻辑拦住
      page.setData({ selectedDate: "2026-12-16" });
      page._explicitEmptyFilter = true;
      page.applyListResult(listResult([]), true, undefined, { queryKey: "serie_a:2026-12-16", serial: 9 });
      expect(page.data.items).toHaveLength(0);
      expect(page.data.state).toBe("no-match");
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("R5-10: 响应时间前进但同场非终态比分版本倒退时列表保留旧比分与原偏移，提示独立更新并支持纠错、终态与换场隔离", () => {
    vi.useFakeTimers();
    const { page } = loadPage();
    try {
      page.setData({ selectedLeague: "premier_league", selectedDate: "2026-12-15" });
      const premierKey = "premier_league:2026-12-15";
      vi.setSystemTime(new Date("2026-12-15T10:00:30.000Z"));
      const live = (patch = {}) => ({
        ...match("match-1"),
        match_status: "live",
        live_phase: "second_half",
        display_minute: 68,
        live_home_score: 2,
        live_away_score: 0,
        can_predict: true,
        can_predict_reason: null,
        is_prediction_closed: false,
        live_score_updated_at: "2026-12-15T10:00:00.000Z",
        last_valid_observed_at: "2026-12-15T10:00:00.000Z",
        server_now: "2026-12-15T10:01:00.000Z",
        ...patch,
      });

      page.applyListResult(listResult([live()]), true, undefined, { queryKey: premierKey, serial: 1 });
      const originalOffset = page.data.items[0]._serverOffset;
      expect(originalOffset).toBe(30000);
      expect(page.data.items[0].scoreText).toBe("2 : 0");
      expect(page.data.items[0].freshness).toBe("fresh");
      expect(page.data.items[0].freshnessText).toBe("");

      // server_now 从 10:01 前进到 10:02，观测时间保持 10:00，live_score_updated_at 倒退到 09:59，主队比分从 2 变成 1
      vi.setSystemTime(new Date("2026-12-15T10:01:10.000Z"));
      page.applyListResult(listResult([live({
        live_home_score: 1,
        live_phase: "first_half",
        display_minute: 60,
        live_score_updated_at: "2026-12-15T09:59:00.000Z",
        last_valid_observed_at: "2026-12-15T10:00:00.000Z",
        server_now: "2026-12-15T10:02:00.000Z",
        can_predict: false,
        can_predict_reason: "CLOSED",
        is_prediction_closed: true,
        my_prediction: {
          pred_home_score: 2,
          pred_away_score: 0,
          eligibility: "cancelled_early_start",
          match_score: null,
        },
      })]), true, undefined, { queryKey: premierKey, serial: 2 });
      expect(page.data.items[0].scoreText).toBe("2 : 0");
      expect(page.data.items[0].live_score_updated_at).toBe("2026-12-15T10:00:00.000Z");
      expect(page.data.items[0]._freshnessSource.server_now).toBe("2026-12-15T10:01:00.000Z");
      expect(page.data.items[0]._serverOffset).toBe(originalOffset);
      expect(page.data.items[0].freshnessText).toBe("最后更新于 100 秒前");
      expect(page.data.items[0].can_predict).toBe(false);
      expect(page.data.items[0].can_predict_reason).toBe("CLOSED");
      expect(page.data.items[0].is_prediction_closed).toBe(true);
      expect(page.data.items[0].stateText).toBe("下半场 68'");
      expect(page.data.items[0].chipText).toBe("已取消");
      expect(page.data.items[0].predText).toContain("已取消，提交时比赛已开赛");

      // 再传 10:03 版本的正式纠错为 1，应接受并更新偏移
      vi.setSystemTime(new Date("2026-12-15T10:03:00.000Z"));
      page.applyListResult(listResult([live({
        live_home_score: 1,
        live_score_updated_at: "2026-12-15T10:03:00.000Z",
        last_valid_observed_at: "2026-12-15T10:00:00.000Z",
        server_now: "2026-12-15T10:03:00.000Z",
      })]), true, undefined, { queryKey: premierKey, serial: 3 });
      expect(page.data.items[0].scoreText).toBe("1 : 0");
      expect(page.data.items[0]._serverOffset).toBe(0);

      // 合法终态（cancelled / finished）即使版本更小或缺失也应接受
      page.applyListResult(listResult([live({
        match_status: "finished",
        live_phase: "full_time",
        regular_home_score: 1,
        regular_away_score: 0,
        live_score_updated_at: "2026-12-15T09:59:00.000Z",
        last_valid_observed_at: null,
        server_now: "2026-12-15T10:04:00.000Z",
      })]), true, undefined, { queryKey: premierKey, serial: 4 });
      expect(page.data.items[0].match_status).toBe("finished");
      expect(page.data.items[0].scoreText).toBe("1 : 0");

      // 换场与切换筛选缓存隔离：match-2 与其他联赛互不污染
      page.applyListResult(listResult([live({
        match_id: "match-2",
        match_status: "live",
        live_home_score: 3,
        live_away_score: 2,
        live_score_updated_at: "2026-12-15T09:50:00.000Z",
        last_valid_observed_at: "2026-12-15T09:50:00.000Z",
        server_now: "2026-12-15T09:55:00.000Z",
      })]), true, undefined, { queryKey: premierKey, serial: 5 });
      expect(page.data.items[0].match_id).toBe("match-2");
      expect(page.data.items[0].scoreText).toBe("3 : 2");

      page.setData({ selectedLeague: "la_liga" });
      page.applyListResult(listResult([live({
        league_id: "la_liga",
        match_id: "match-1",
        live_home_score: 0,
        live_away_score: 0,
        live_score_updated_at: "2026-12-15T09:40:00.000Z",
        last_valid_observed_at: "2026-12-15T09:40:00.000Z",
        server_now: "2026-12-15T09:45:00.000Z",
      })]), true, undefined, { queryKey: "la_liga:2026-12-15", serial: 6 });
      expect(page.data.items[0].scoreText).toBe("0 : 0");
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("debounces rapid league and date switches so only the final selection triggers listMatches", async () => {
    vi.useFakeTimers();
    try {
      const { page, listMatches } = loadPage();
      page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
      page.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      page.onLeagueTap({ currentTarget: { dataset: { id: "serie_a" } } });
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.openCount).toBe(0);
      expect(page.data.doneCount).toBe(0);
      expect(page.data.hintText).toBe("");
      await vi.advanceTimersByTimeAsync(200);
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));
      expect(listMatches).toHaveBeenCalledWith(expect.objectContaining({
        league_id: "serie_a",
        from: "2026-09-01T16:00:00.000Z",
        to: "2026-09-02T16:00:00.000Z",
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a submitting card locked when opening another match editor", async () => {
    const pendingSubmit = deferred();
    const { page, submitPrediction } = loadPage({ submitResult: pendingSubmit.promise });
    const key1 = "premier_league:2026-09-01:match-1";
    const key2 = "premier_league:2026-09-01:match-2";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1")), page.decorateItem(match("match-2"))],
      state: "list",
    });
    page.drafts[key1] = { home: 2, away: 1 };
    page.uiStates[key1] = "editing";
    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    expect(page.uiStates[key1]).toBe("submitting");

    page.onPredictTap({ currentTarget: { dataset: { matchId: "match-2" } } });
    expect(page.uiStates[key1]).toBe("submitting");
    expect(page.drafts[key1]).toEqual({ home: 2, away: 1 });
    expect(page.uiStates[key2]).toBe("editing");
    expect(page.data.items[0].uiState).toBe("submitting");
    expect(page.data.items[1].uiState).toBe("editing");

    pendingSubmit.resolve({ statusCode: 201 });
    await vi.waitFor(() => expect(page.uiStates[key1]).toBe("submitted_locked"));
  });

  it("refreshes date strip across Beijing midnight and levelSeasonLabel across July 1 on onShow", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-30T15:59:00.000Z")); // Beijing 2026-06-30 23:59
      const currentSeasonId = (iso) => {
        const ms = Date.parse(iso) + 8 * 60 * 60 * 1000;
        const d = new Date(ms);
        const y = d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
        return `${y}_${y + 1}`;
      };
      const pageConfig = {};
      Object.defineProperty(globalThis, "Page", { value: (config) => Object.assign(pageConfig, config), configurable: true });
      loadCommonJs(MATCHES_JS, (id) => {
        if (id === "../../utils/freshness.js") return loadFreshness();
        if (id === "../../utils/match-snapshot.js") return loadLocalUtil("match-snapshot.js");
        if (id === "../../services/auth.js") return { getLoginGeneration: () => 0 };
        if (id === "../../utils/logo-registry.js") return { getTeamLogo: () => "team.png", getLeagueLogo: () => "league.png" };
        if (id === "../../utils/team-presentation.js") return { presentTeam: () => ({ nameZh: "Team", logo: "team.png", missing: false }) };
        if (id === "../../utils/nickname.js") return { resolveNickname: () => "球友", truncateNickname: (v) => v };
        if (id === "../../services/matches.js") return { listMatches: vi.fn(async () => listResult([])) };
        if (id === "../../services/leagues.js") return { getLeagueStatus: vi.fn(async () => ({ statusCode: 200, data: { items: [] } })) };
        if (id === "../../utils/matches-default-league.js") return loadCommonJs(LEAGUE_UTIL, () => { throw new Error("unexpected"); });
        if (id === "../../services/predictions.js") return { createUuidV4: () => "uuid", submitPrediction: vi.fn(), getMyLeagueSummary: vi.fn() };
        if (id === "../../utils/crowd-copy.js") return { COPY: { homeLink: "" } };
        if (id === "../../utils/ui-layout.js") return { headerHeight: () => 88 };
        if (id === "../../utils/match-presentation.js") return { formatRound: () => "" };
        if (id === "../../utils/match-card-state.js") return loadCommonJs(join(HERE, "..", "..", "utils", "match-card-state.js"), () => { throw new Error("unexpected"); });
        if (id === "../../utils/rankings-view-model.js") return { currentSeasonId };
        if (id === "../../utils/level-season.js") return loadCommonJs(join(HERE, "..", "..", "utils", "level-season.js"), () => { throw new Error("unexpected"); });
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
      const page = Object.assign({}, pageConfig, {
        data: JSON.parse(JSON.stringify(pageConfig.data)),
        setData(patch) { Object.assign(this.data, patch); },
      });
      await page.onLoad();
      expect(page.data.dates).toHaveLength(23);
      expect(page.data.dates[11]).toEqual({ key: "2026-06-30", label: "今天", day: "30" });
      expect(page.data.selectedDate).toBe("2026-06-30");
      expect(page.data.dateScrollIntoView).toBe("date-2026-06-30");
      expect(page.data.levelSeasonLabel).toBe("2025—2026 赛季");

      page.onShow();
      vi.setSystemTime(new Date("2026-06-30T16:01:00.000Z")); // Beijing 2026-07-01 00:01
      await page.onShow();
      expect(page.data.dates[11]).toEqual({ key: "2026-07-01", label: "今天", day: "01" });
      expect(page.data.selectedDate).toBe("2026-07-01");
      expect(page.data.dateScrollIntoView).toBe("date-2026-07-01");
      expect(page.data.levelSeasonLabel).toBe("2026—2027 赛季");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["截单", { can_predict: false, can_predict_reason: "CLOSED" }],
    ["开球", { can_predict: false, can_predict_reason: "MATCH_STARTED", match_status: "live" }],
    ["取消", { can_predict: false, can_predict_reason: "NOT_SCHEDULED", match_status: "cancelled" }],
  ])("collapses an open editor after %s closes the prediction window", (_label, patch) => {
    const { page } = loadPage();
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      submitErrors: { [key]: "旧错误" },
    });
    page.uiStates[key] = "editing";
    page.drafts[key] = { home: 2, away: 1 };

    page.applyListResult(listResult([{ ...match("match-1"), ...patch }]), true);

    expect(page.data.items[0].editorVisible).toBe(false);
    expect(page.data.items[0].uiState).toBe("collapsed");
    expect(page.uiStates[key]).toBe("collapsed");
    expect(page.drafts[key]).toBeUndefined();
    expect(page.data.submitErrors[key]).toBeUndefined();
  });

  it("clears the submit error when retrying and after a successful retry", async () => {
    const pending = deferred();
    const { page, submitPrediction } = loadPage({
      submitResult: pending.promise,
      matchesResult: listResult([predictedMatch("match-1", 2, 1)]),
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      state: "list",
      submitErrors: { [key]: "网络错误" },
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";
    page.refreshItems();
    expect(page.data.items[0].submitError).toBe("网络错误");

    page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    expect(page.data.submitErrors[key]).toBeUndefined();
    expect(page.data.items[0].submitError).toBe("");
    expect(submitPrediction).toHaveBeenCalledOnce();

    pending.resolve({ statusCode: 201 });
    await vi.waitFor(() => expect(page.uiStates[key]).toBe("submitted_locked"));
    expect(page.data.submitErrors[key]).toBeUndefined();
    await vi.waitFor(() => expect(page.data.items.some((item) => item.submitError)).toBe(false));
  });

  it("clears submit errors when editing, closing editors, or switching identity", () => {
    const { page, bumpLoginGeneration } = loadPage();
    const key1 = "premier_league:2026-09-01:match-1";
    const key2 = "premier_league:2026-09-01:match-2";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1")), page.decorateItem(match("match-2"))],
      submitErrors: { [key1]: "错误一", [key2]: "错误二" },
    });

    page.onPredictTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    expect(page.data.submitErrors).toEqual({});

    page.setData({ submitErrors: { [key1]: "错误一", [key2]: "错误二" } });
    page.closeEditors();
    expect(page.data.submitErrors).toEqual({});

    page.setData({ submitErrors: { [key1]: "错误一" } });
    bumpLoginGeneration();
    page.rememberLoginGeneration();
    expect(page.data.submitErrors).toEqual({});
  });

  it("clears yesterday's counters and hint when the first page load fails", async () => {
    const { page } = loadPage({
      matchesResult: { statusCode: 500, message: "boom" },
    });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      items: [page.decorateItem(match("match-1"))],
      openCount: 4,
      doneCount: 3,
      hintText: "8 月 31 日 · 待预测 4 场 · 已预测 3 场",
    });

    await page.loadFirstPage();

    expect(page.data.state).toBe("error");
    expect(page.data.openCount).toBe(0);
    expect(page.data.doneCount).toBe(0);
    expect(page.data.hintText).toBe("");
  });

  it("clears counters on a non-pagination list error", () => {
    const { page } = loadPage();
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      openCount: 2,
      doneCount: 1,
      hintText: "旧的统计",
    });

    page.applyListResult({ statusCode: 500, code: "INTERNAL_ERROR", message: "boom" }, true);

    expect(page.data.state).toBe("error");
    expect(page.data.openCount).toBe(0);
    expect(page.data.doneCount).toBe(0);
    expect(page.data.hintText).toBe("");
  });

  it("does not render a stale submit error on a submitted card", () => {
    const template = readFileSync(MATCHES_WXML, "utf8");
    expect(template).toContain("item.uiState !== 'submitted_locked' && item.submitError");
    expect(template).toContain('scroll-into-view="{{dateScrollIntoView}}"');
    expect(template).toContain('id="date-{{item.key}}"');
    expect(template).toContain('wx:if="{{errorMessage}}" class="more-error"');
  });

  it("[A-S2-01] enters error state instead of stalling in loading when listMatches rejects", async () => {
    const { page } = loadPage({
      listMatches: vi.fn(async () => {
        throw new Error("timeout");
      }),
    });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });

    await page.loadFirstPage();

    expect(page.data.state).toBe("error");
    expect(page.data.errorMessage).toBe("timeout");
    expect(page.data.loadingMore).toBe(false);
  });

  it("[A-S2-01] resets editing state on submit rejection and clears cached idempotency key on 409 IDEMPOTENCY_KEY_REUSED", async () => {
    let seq = 0;
    const keys = [];
    const submitPrediction = vi.fn(({ idempotencyKey }) => {
      keys.push(idempotencyKey);
      if (seq++ === 0) return Promise.reject(new Error("network drop"));
      if (seq === 2) return Promise.resolve({ statusCode: 409, code: "IDEMPOTENCY_KEY_REUSED", message: "幂等键冲突" });
      return Promise.resolve({ statusCode: 201 });
    });
    const pageConfig = {};
    let uuidSeq = 0;
    const storage = new Map();
    Object.defineProperty(globalThis, "Page", { value: (config) => Object.assign(pageConfig, config), configurable: true });
    Object.defineProperty(globalThis, "wx", {
      value: {
        getStorageSync: (k) => storage.get(k),
        setStorageSync: (k, v) => storage.set(k, v),
        removeStorageSync: (k) => storage.delete(k),
        switchTab: vi.fn(),
        stopPullDownRefresh: vi.fn(),
      },
      configurable: true,
    });
    loadCommonJs(MATCHES_JS, (id) => {
      if (id === "../../utils/freshness.js") return loadFreshness();
      if (id === "../../utils/match-snapshot.js") return loadLocalUtil("match-snapshot.js");
      if (id === "../../services/auth.js") return { getLoginGeneration: () => 0 };
      if (id === "../../utils/logo-registry.js") return { getTeamLogo: () => "team.png", getLeagueLogo: () => "league.png" };
      if (id === "../../utils/team-presentation.js") return { presentTeam: () => ({ nameZh: "Team", logo: "team.png", missing: false }) };
      if (id === "../../utils/nickname.js") return { resolveNickname: () => "球友", truncateNickname: (v) => v };
      if (id === "../../services/matches.js") return { listMatches: vi.fn(async () => listResult([predictedMatch("match-1", 2, 1)])) };
      if (id === "../../services/leagues.js") return { getLeagueStatus: vi.fn(async () => ({ statusCode: 200, data: { items: [] } })) };
      if (id === "../../utils/matches-default-league.js") return loadCommonJs(LEAGUE_UTIL, () => { throw new Error("unexpected"); });
      if (id === "../../services/predictions.js") return { createUuidV4: () => `uuid-${++uuidSeq}`, submitPrediction, getMyLeagueSummary: vi.fn() };
      if (id === "../../utils/crowd-copy.js") return { COPY: { homeLink: "" } };
      if (id === "../../utils/ui-layout.js") return { headerHeight: () => 88 };
      if (id === "../../utils/match-presentation.js") return { formatRound: () => "" };
      if (id === "../../utils/match-card-state.js") return loadCommonJs(join(HERE, "..", "..", "utils", "match-card-state.js"), () => { throw new Error("unexpected"); });
      if (id === "../../utils/rankings-view-model.js") return { currentSeasonId: () => "2026_2027" };
      if (id === "../../utils/level-season.js") return loadCommonJs(join(HERE, "..", "..", "utils", "level-season.js"), () => { throw new Error("unexpected"); });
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
    const page = Object.assign({}, pageConfig, {
      data: JSON.parse(JSON.stringify(pageConfig.data)),
      setData(patch) { Object.assign(this.data, patch); },
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1"))],
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";

    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    expect(page.uiStates[key]).toBe("editing");
    expect(page.data.submitErrors[key]).toBe("network drop");
    expect(page.idempotencyKeys[key]).toBe("uuid-1");

    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    expect(page.uiStates[key]).toBe("editing");
    expect(page.data.submitErrors[key]).toBe("幂等键冲突");
    expect(page.idempotencyKeys[key]).toBeUndefined();
    expect(page.lastPayloads[key]).toBeUndefined();

    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    expect(keys).toEqual(["uuid-1", "uuid-1", "uuid-2"]);
    expect(page.uiStates[key]).toBe("submitted_locked");
    expect(storage.get("my_predictions_dirty")).toBeTruthy();
  });

  it("[A-S2-01 + A-S2-06] keeps list visible and ✓ submitted card during silent refresh, tolerating refresh errors", async () => {
    const listMatches = vi.fn()
      .mockRejectedValueOnce(new Error("temporary refresh failure"))
      .mockResolvedValueOnce(listResult([predictedMatch("match-1", 2, 1)]));
    const { page, storage } = loadPage({ listMatches });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1")), page.decorateItem(match("match-2"))],
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";

    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });

    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(2);
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.items[0].editorVisible).toBe(true);
    expect(storage.get("my_predictions_dirty")).toBeTruthy();

    page.uiStates[key] = "editing";
    page.drafts[key] = { home: 2, away: 1 };
    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    expect(page.data.state).toBe("list");
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.items[0].editorVisible).toBe(true);
    expect(page.data.items[0].predText).toBe("已提交 2 : 1 · 不可修改");
  });

  it("[A-S2-01] surfaces pagination errors cleanly on onMore without clearing loaded items", async () => {
    const listMatches = vi.fn().mockRejectedValueOnce(new Error("page boom"));
    const { page } = loadPage({ listMatches });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1"))],
      hasMore: true,
      nextCursor: "cursor-2",
    });

    await page.onMore();

    expect(page.data.state).toBe("list");
    expect(page.data.items).toHaveLength(1);
    expect(page.data.loadingMore).toBe(false);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.errorMessage).toBe("page boom");
  });

  it("[CR42-11] guards onScoreTap during submitting/submitted_locked, disables stepper buttons, and snapshots submitted score", async () => {
    const template = readFileSync(MATCHES_WXML, "utf8");
    const stepperButtons = template.match(/<button[^>]*catchtap="onScoreTap"[^>]*>/g) || [];
    expect(stepperButtons).toHaveLength(4);
    for (const buttonTag of stepperButtons) {
      expect(buttonTag).toContain('disabled="{{item.uiState === \'submitting\'}}"');
    }

    const pendingSubmit = deferred();
    const listMatches = vi.fn(async () => listResult([match("match-1")]));
    const { page, submitPrediction } = loadPage({
      submitResult: pendingSubmit.promise,
      listMatches,
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1"))],
    });
    page.drafts[key] = { home: 1, away: 0 };
    page.uiStates[key] = "editing";

    const submitPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    expect(page.uiStates[key]).toBe("submitting");

    page.onScoreTap({ currentTarget: { dataset: { matchId: "match-1", side: "home", delta: "1" } } });
    expect(page.drafts[key]).toEqual({ home: 1, away: 0 });
    page.drafts[key].home = 2;

    pendingSubmit.resolve({ statusCode: 201 });
    await submitPromise;

    expect(submitPrediction).toHaveBeenCalledWith({
      idempotencyKey: "00000000-0000-4000-8000-000000000001",
      matchId: "match-1",
      homeScore: 1,
      awayScore: 0,
    });
    expect(page.submittedMap[key]).toEqual({ home: 1, away: 0, generation: 0 });
    expect(page.uiStates[key]).toBe("submitted_locked");
    expect(page.data.items[0].predText).toBe("已提交 1 : 0 · 不可修改");

    page.onScoreTap({ currentTarget: { dataset: { matchId: "match-1", side: "home", delta: "1" } } });
    expect(page.drafts[key]).toBeUndefined();
    expect(page.submittedMap[key]).toEqual({ home: 1, away: 0, generation: 0 });
  });

  it("[CR42-10] reloads matches automatically after cold-start expired-session restoreAuth succeeds", async () => {
    const PAST = "2020-01-01T00:00:00.000Z";
    const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const store = new Map([["auth_session", { access_token: "expired-token", expires_at: PAST }]]);
    const wxRequest = vi.fn();
    let finishAuthLogin;
    let matchListRequests = 0;

    Object.defineProperty(globalThis, "wx", {
      value: {
        request: wxRequest,
        login: (opts) => opts.success({ code: "wx-cold-code" }),
        getAccountInfoSync: () => ({ miniProgram: { envVersion: "develop" } }),
        getStorageSync: (key) => store.get(key),
        setStorageSync: (key, value) => store.set(key, value),
        removeStorageSync: (key) => store.delete(key),
        switchTab: vi.fn(),
        stopPullDownRefresh: vi.fn(),
      },
      configurable: true,
    });

    wxRequest.mockImplementation((options) => {
      const url = String(options.url || "");
      if (url.endsWith("/v1/auth/wechat")) {
        finishAuthLogin = () => options.success({
          statusCode: 200,
          data: { data: { access_token: "renewed-token", token_type: "Bearer", expires_at: FUTURE }, request_id: "auth-1" },
        });
        return;
      }
      if (url.endsWith("/v1/leagues/status")) {
        options.success({ statusCode: 200, data: { data: { items: [] }, request_id: "status-1" } });
        return;
      }
      if (url.includes("/v1/matches")) {
        matchListRequests += 1;
        const authHeader = options.header && options.header.Authorization;
        if (!authHeader) {
          options.success({
            statusCode: 200,
            data: {
              data: {
                items: [{
                  ...match("match-1"),
                  can_predict: false,
                  can_predict_reason: "AUTH_REQUIRED",
                  my_prediction: null,
                }],
                page: { has_more: false, next_cursor: null },
              },
              request_id: "list-guest",
            },
          });
          return;
        }
        expect(authHeader).toBe("Bearer renewed-token");
        options.success({
          statusCode: 200,
          data: {
            data: {
              items: [
                match("match-1"),
                predictedMatch("match-2", 2, 1),
              ],
              page: { has_more: false, next_cursor: null },
            },
            request_id: "list-authed",
          },
        });
        return;
      }
      throw new Error(`Unexpected url: ${url}`);
    });

    const SERVICES_DIR = join(HERE, "..", "..", "services");
    const UTILS_DIR = join(HERE, "..", "..", "utils");
    const config = { transport: "http", gatewayOrigin: "https://api.example.com" };
    const authStorage = loadCommonJs(join(UTILS_DIR, "auth-storage.js"), () => {
      throw new Error("auth-storage has no deps");
    });
    const predictionsDirty = loadCommonJs(join(UTILS_DIR, "predictions-dirty.js"), () => {
      throw new Error("predictions-dirty has no deps");
    });
    const cloudDiagnostics = await import("../../services/cloud-diagnostics.js");
    const authRef = { current: null };
    const api = loadCommonJs(join(SERVICES_DIR, "api.js"), (id) => {
      if (id === "../config.js") return config;
      if (id === "./cloud-diagnostics.js") return cloudDiagnostics;
      if (id === "../utils/auth-storage.js") return authStorage;
      if (id === "./auth.js") return authRef.current;
      throw new Error(`Unexpected api require: ${id}`);
    });
    const auth = loadCommonJs(join(SERVICES_DIR, "auth.js"), (id) => {
      if (id === "../config.js") return config;
      if (id === "./api.js") return api;
      if (id === "../utils/auth-storage.js") return authStorage;
      if (id === "../utils/predictions-dirty.js") return predictionsDirty;
      throw new Error(`Unexpected auth require: ${id}`);
    });
    authRef.current = auth;
    const matchesService = loadCommonJs(join(SERVICES_DIR, "matches.js"), (id) => {
      if (id === "./api.js") return api;
      throw new Error(`Unexpected matches service require: ${id}`);
    });
    const leaguesService = loadCommonJs(join(SERVICES_DIR, "leagues.js"), (id) => {
      if (id === "./api.js") return api;
      throw new Error(`Unexpected leagues service require: ${id}`);
    });

    const pageConfig = {};
    Object.defineProperty(globalThis, "Page", {
      value: (cfg) => Object.assign(pageConfig, cfg),
      configurable: true,
    });
    loadCommonJs(MATCHES_JS, (id) => {
      if (id === "../../utils/freshness.js") return loadFreshness();
      if (id === "../../utils/match-snapshot.js") return loadLocalUtil("match-snapshot.js");
      if (id === "../../services/auth.js") return auth;
      if (id === "../../utils/logo-registry.js") return { getTeamLogo: () => "team.png", getLeagueLogo: () => "league.png" };
      if (id === "../../utils/team-presentation.js") return { presentTeam: () => ({ nameZh: "Team", logo: "team.png", missing: false }) };
      if (id === "../../utils/nickname.js") return { resolveNickname: () => "球友", truncateNickname: (v) => v };
      if (id === "../../services/matches.js") return matchesService;
      if (id === "../../services/leagues.js") return leaguesService;
      if (id === "../../utils/matches-default-league.js") return loadCommonJs(LEAGUE_UTIL, () => { throw new Error("unexpected"); });
      if (id === "../../services/predictions.js") return { createUuidV4: () => "uuid", submitPrediction: vi.fn(), getMyLeagueSummary: vi.fn() };
      if (id === "../../utils/crowd-copy.js") return { COPY: { homeLink: "大家怎么选 ›" } };
      if (id === "../../utils/ui-layout.js") return { headerHeight: () => 88 };
      if (id === "../../utils/match-presentation.js") return loadCommonJs(join(UTILS_DIR, "match-presentation.js"), () => { throw new Error("unexpected"); });
      if (id === "../../utils/match-card-state.js") return loadCommonJs(join(UTILS_DIR, "match-card-state.js"), () => { throw new Error("unexpected"); });
      if (id === "../../utils/rankings-view-model.js") return { currentSeasonId: () => "2026_2027" };
      if (id === "../../utils/level-season.js") return loadCommonJs(join(UTILS_DIR, "level-season.js"), () => { throw new Error("unexpected"); });
      if (id === "../../utils/auth-storage.js") return authStorage;
      if (id === "../../utils/predictions-dirty.js") return predictionsDirty;
      throw new Error(`Unexpected page require: ${id}`);
    });
    const page = Object.assign({}, pageConfig, {
      data: JSON.parse(JSON.stringify(pageConfig.data)),
      setData(patch) { Object.assign(this.data, patch); },
    });

    const restorePromise = auth.restoreAuth();
    page.onLoad();

    await vi.waitFor(() => expect(page.data.state).toBe("list"));
    expect(matchListRequests).toBe(1);
    expect(page.data.items).toHaveLength(1);
    expect(page.data.items[0].showPredict).toBe(false);
    expect(page.data.items[0].can_predict_reason).toBe("AUTH_REQUIRED");
    expect(page.data.items[0].chipText).toBe("需登录后预测");

    await vi.waitFor(() => expect(typeof finishAuthLogin).toBe("function"));
    finishAuthLogin();
    await restorePromise;

    await vi.waitFor(() => expect(matchListRequests).toBe(2));
    await vi.waitFor(() => expect(page.data.items).toHaveLength(2));
    expect(page.data.items[0].showPredict).toBe(true);
    expect(page.data.items[1].uiState).toBe("submitted_locked");
    expect(page.data.items[1].predText).toBe("已提交 2 : 1 · 不可修改");

    page.onUnload();
    expect(page.unsubscribeAuthRestored).toBeNull();
  });

  it("[CR50-05] keeps card locked with pending-sync copy after 409 PREDICTION_ALREADY_SUBMITTED when silent refresh fails", async () => {
    const listMatches = vi.fn().mockRejectedValueOnce(new Error("silent refresh network error"));
    const { page, storage } = loadPage({
      submitResult: { statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED", message: "已提交过预测" },
      listMatches,
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1"))],
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";

    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });

    expect(storage.get("my_predictions_dirty")).toBeTruthy();
    expect(page.drafts[key]).toBeUndefined();
    expect(page.submittedMap[key]).toEqual({ pendingSync: true, loginGeneration: 0 });
    expect(page.data.items[0].showPredict).toBe(false);
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.items[0].cardClass).toBe("is-submitted");
    expect(page.data.items[0].predText).toBe("已提交 · 比分同步中");
    expect(page.data.items[0].predText).not.toContain("2 : 1");
    expect(page.data.items[0].predText).not.toContain("undefined");
    expect(page.data.items[0].predText).not.toBe("未预测");
    expect(page.data.openCount).toBe(0);
    expect(page.data.doneCount).toBe(1);

    page.refreshItems();
    expect(page.data.items[0].showPredict).toBe(false);
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.items[0].predText).toBe("已提交 · 比分同步中");
    expect(page.data.openCount).toBe(0);
    expect(page.data.doneCount).toBe(1);
  });

  it("[CR50-05] preserves pending-sync state for a page-2 match omitted from page-1 silent refresh", async () => {
    const listMatches = vi.fn(async () => listResult([match("match-1")]));
    const { page } = loadPage({
      submitResult: { statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" },
      listMatches,
    });
    const key2 = "premier_league:2026-09-01:match-2";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1")), page.decorateItem(match("match-2"))],
    });
    page.drafts[key2] = { home: 3, away: 0 };
    page.uiStates[key2] = "editing";

    await page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-2" } } });

    expect(page.data.items).toHaveLength(2);
    expect(page.data.items[0].showPredict).toBe(true);
    expect(page.data.items[1].showPredict).toBe(false);
    expect(page.data.items[1].uiState).toBe("submitted_locked");
    expect(page.data.items[1].predText).toBe("已提交 · 比分同步中");
    expect(page.data.items[1].predText).not.toContain("3 : 0");
    expect(page.data.openCount).toBe(1);
    expect(page.data.doneCount).toBe(1);
  });

  it("[CR50-05] replaces pending-sync marker with real server score differing from rejected draft, and clears marker on account switch", async () => {
    const pendingRefresh = deferred();
    const listMatches = vi.fn(() => pendingRefresh.promise);
    const { page, bumpLoginGeneration } = loadPage({
      submitResult: { statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" },
      listMatches,
    });
    const key = "premier_league:2026-09-01:match-1";
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      items: [page.decorateItem(match("match-1"))],
    });
    page.drafts[key] = { home: 2, away: 1 };
    page.uiStates[key] = "editing";

    const submitDone = page.onSubmitTap({ currentTarget: { dataset: { matchId: "match-1" } } });
    await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(1));

    // Before silent refresh returns, must show pending-sync copy, never the rejected 2:1 draft
    expect(page.data.items[0].showPredict).toBe(false);
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.items[0].predText).toBe("已提交 · 比分同步中");
    expect(page.data.openCount).toBe(0);
    expect(page.data.doneCount).toBe(1);

    // Server returns the real prediction (0:3), different from rejected draft (2:1)
    pendingRefresh.resolve(listResult([predictedMatch("match-1", 0, 3)]));
    await submitDone;

    expect(page.submittedMap[key]).toBeUndefined();
    expect(page.data.items[0].showPredict).toBe(false);
    expect(page.data.items[0].uiState).toBe("submitted_locked");
    expect(page.data.items[0].predText).toBe("已提交 0 : 3 · 不可修改");
    expect(page.data.openCount).toBe(0);
    expect(page.data.doneCount).toBe(1);

    // Switch account: pendingSync marker from previous generation must not carry over
    page.submittedMap[key] = { pendingSync: true, loginGeneration: 0 };
    bumpLoginGeneration();
    const freshCard = page.decorateItem({ ...match("match-1"), my_prediction: null });
    expect(page.submittedMap[key]).toBeUndefined();
    expect(freshCard.showPredict).toBe(true);
    expect(freshCard.uiState).toBe("collapsed");
    expect(freshCard.predText).toBe("");
  });

  it("[CR-V03-14] 首页卡片展示加时/点球完场状态与 scoreLine，且不覆盖正常终场或异常态", () => {
    const { page } = loadPage();
    page.setData({ selectedLeague: "fa_cup", selectedDate: "2026-09-01" });

    const aetCard = page.decorateItem({
      ...match("match-aet"),
      league_id: "fa_cup",
      competition_name: "足总杯",
      match_status: "finished",
      live_phase: "aet",
      regular_home_score: 2,
      regular_away_score: 2,
      extra_home_score: 1,
      extra_away_score: 0,
      penalty_home_score: null,
      penalty_away_score: null,
      can_predict: false,
      can_predict_reason: "CLOSED",
    });
    expect(aetCard.stateText).toBe("加时完场");
    expect(aetCard.scoreText).toBe("2 : 2");
    expect(aetCard.scoreLine).toBe("90分钟 2 : 2 · 加时 3 : 2");

    const penCard = page.decorateItem({
      ...match("match-pen"),
      league_id: "champions_league",
      competition_name: "欧冠",
      match_status: "finished",
      live_phase: "pen_ft",
      regular_home_score: 1,
      regular_away_score: 1,
      extra_home_score: 0,
      extra_away_score: 0,
      penalty_home_score: 4,
      penalty_away_score: 3,
      can_predict: false,
      can_predict_reason: "CLOSED",
    });
    expect(penCard.stateText).toBe("点球完场");
    expect(penCard.scoreLine).toBe("90分钟 1 : 1 · 加时 1 : 1 · 点球 4 : 3");

    const ftCard = page.decorateItem({
      ...match("match-ft"),
      match_status: "finished",
      live_phase: "ft",
      regular_home_score: 2,
      regular_away_score: 0,
      can_predict: false,
      can_predict_reason: "CLOSED",
    });
    expect(ftCard.stateText).toBe("已结束");
    expect(ftCard.scoreLine).toBeNull();

    const liveCard = page.decorateItem({
      ...match("match-live"),
      match_status: "live",
      live_phase: "first_half_stoppage",
      display_minute: 45,
      stoppage_time: 2,
      regular_home_score: 1,
      regular_away_score: 0,
      can_predict: false,
      can_predict_reason: "CLOSED",
    });
    expect(liveCard.stateText).toBe("上半场 45'+2");

    const postponedCard = page.decorateItem({
      ...match("match-pp"),
      match_status: "postponed",
      live_phase: "pre_match",
      can_predict: false,
      can_predict_reason: "CLOSED",
    });
    expect(postponedCard.stateText).toBe("延期");

    const wxml = readFileSync(MATCHES_WXML, "utf8");
    expect(wxml).toContain("{{item.scoreLine}}");
  });

  it("[CR-MAIN-09 & CR-MAIN-10] 首页卡片透传 stage/round_name 映射杯赛中文阶段并展示直播加时点球", () => {
    const { page } = loadPage();
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });

    const cupSemi = page.decorateItem({
      ...match("match-cup-semi"),
      league_id: "fa_cup",
      competition_name: "足总杯",
      round_id: "semi-finals",
      round_name: "Semi-finals",
      stage: "semi_final",
      match_status: "live",
      live_phase: "penalties",
      regular_home_score: null,
      regular_away_score: null,
      penalty_home_score: 3,
      penalty_away_score: 2,
    });
    expect(cupSemi.metaText).toBe("足总杯 · 半决赛");
    expect(cupSemi.stateText).toBe("点球大战");
    expect(cupSemi.scoreLine).toBe("点球 3 : 2");

    const cupFinalNumeric = page.decorateItem({
      ...match("match-cup-final"),
      league_id: "fa_cup",
      competition_name: "足总杯",
      round_id: "07",
      round_name: "07",
      stage: "final",
    });
    expect(cupFinalNumeric.metaText).toBe("足总杯 · 决赛");

    const leagueRound = page.decorateItem({
      ...match("match-pl"),
      league_id: "premier_league",
      competition_name: "英超",
      round_id: "03",
      round_name: "Regular Season - 3",
      stage: null,
    });
    expect(leagueRound.metaText).toBe("英超 · 第 3 轮");
  });

  it("[F4 + F6 + F7 + F14] aligns editor separator, prevents league tray clipping, renders monogram badges, supports collapse toggle, skeleton loading, and caches/parallelizes league status", async () => {
    const wxml = readFileSync(MATCHES_WXML, "utf8");
    const wxss = readFileSync(join(HERE, "matches.wxss"), "utf8");

    // F4: colon alignment
    expect(wxss).toMatch(/\.pred-editor\s*\{[^}]*align-items:\s*flex-end;/);
    expect(wxss).toMatch(/\.stepper-sep\s*\{[^}]*flex:\s*none;\s*height:\s*var\(--stepper-button-size\);\s*line-height:\s*var\(--stepper-button-size\);/);

    // F6: 7 leagues rendered as square horizontally scrollable tiles
    expect(wxss).toMatch(/\.leagues\s*\{[^}]*white-space:\s*nowrap;/);
    expect(wxss).toMatch(/\.league\s*\{[^}]*display:\s*inline-flex;[^}]*width:\s*52px;[^}]*height:\s*52px;/);

    // F7: monogram badges
    expect(wxml).toContain("item.homeIsPlaceholder");
    expect(wxml).toContain("crest-monogram");
    expect(wxml).toContain("stepper-team-monogram");

    // F14: collapse button, skeleton loading, and no offseason badge
    expect(wxml).toContain('wx:elif="{{item.showPredict && item.editorVisible}}" class="cta-collapse"');
    expect(wxml).toContain('catchtap="onCollapseTap"');
    expect(wxml).toContain('class="loading-skeleton"');
    expect(wxml).not.toContain("offseason-badge");

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-15T10:00:00.000Z"));
      const pendingStatus = deferred();
      const pendingMatches = deferred();
      const getLeagueStatus = vi.fn()
        .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ league_id: "premier_league", phase: "in_season" }, { league_id: "la_liga", phase: "in_season" }] } })
        .mockReturnValueOnce(pendingStatus.promise)
        .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ league_id: "bundesliga", phase: "in_season" }] } });
      const listMatches = vi.fn()
        .mockResolvedValueOnce(listResult([match("match-1"), match("match-2")]))
        .mockResolvedValueOnce(listResult([]))
        .mockReturnValueOnce(pendingMatches.promise)
        .mockResolvedValueOnce(listResult([]));
      const { page } = loadPage({ getLeagueStatus, listMatches });
      page.onLoad();
      await vi.waitFor(() => expect(page.data.state).toBe("list"));
      expect(getLeagueStatus).toHaveBeenCalledTimes(1);

      // Expand & collapse via onCollapseTap
      const key1 = `${page.data.selectedLeague}:${page.data.selectedDate}:match-1`;
      page.onPredictTap({ currentTarget: { dataset: { matchId: "match-1" } } });
      expect(page.data.items[0].editorVisible).toBe(true);
      page.onCollapseTap({ currentTarget: { dataset: { matchId: "match-1" } } });
      expect(page.uiStates[key1]).toBe("collapsed");
      expect(page.data.items[0].editorVisible).toBe(false);

      // Manual switch within 5 min hits cache (no extra getLeagueStatus call)
      page.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
      expect(getLeagueStatus).toHaveBeenCalledTimes(1);

      // Advance > 5 min -> cache expires, next league switch runs getLeagueStatus & listMatches in parallel
      vi.setSystemTime(new Date("2026-11-15T10:06:00.000Z"));
      page.onLeagueTap({ currentTarget: { dataset: { id: "serie_a" } } });
      await vi.advanceTimersByTimeAsync(180);
      expect(getLeagueStatus).toHaveBeenCalledTimes(2);
      expect(listMatches).toHaveBeenCalledTimes(3); // issued immediately without awaiting getLeagueStatus!
      pendingStatus.resolve({ statusCode: 200, data: { items: [{ league_id: "serie_a", phase: "completed", champion_team_name: "国际米兰", active_season_id: "2025_2026" }] } });
      pendingMatches.resolve(listResult([]));
      await vi.waitFor(() => expect(page.data.state).toBe("offseason"));
      expect(page.data.offseasonInfo.championTeamName).toBe("国际米兰");

      // Cross Beijing midnight (< 5 min elapsed, e.g., 23:59 -> 00:01) invalidates status cache
      vi.setSystemTime(new Date("2026-11-15T15:59:00.000Z")); // 23:59 Beijing
      page.setCachedLeagueStatus([{ league_id: "bundesliga", phase: "in_season" }]);
      vi.setSystemTime(new Date("2026-11-15T16:01:00.000Z")); // 00:01 Beijing next day
      page.onLeagueTap({ currentTarget: { dataset: { id: "bundesliga" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(getLeagueStatus).toHaveBeenCalledTimes(3));
    } finally {
      vi.useRealTimers();
    }
  });

  it("initializes editor state maps when Page custom fields are missing (regression)", () => {
    const { page } = loadPage();

    // 模拟部分基础库/编译链路下 Page 顶层自定义字段未挂到实例的场景
    delete page.uiStates;
    delete page.drafts;
    delete page.submittedMap;
    delete page.idempotencyKeys;
    delete page.lastPayloads;

    page.onLoad();
    expect(page.uiStates).toEqual({});
    expect(page.drafts).toEqual({});
    expect(page.submittedMap).toEqual({});
    expect(page.idempotencyKeys).toEqual({});
    expect(page.lastPayloads).toEqual({});

    // 即使 onLoad 前就调用 closeEditors 也不能抛 Object.keys(undefined)
    delete page.uiStates;
    delete page.drafts;
    expect(() => page.closeEditors()).not.toThrow();
    expect(page.uiStates).toEqual({});
    expect(page.drafts).toEqual({});
  });
});
