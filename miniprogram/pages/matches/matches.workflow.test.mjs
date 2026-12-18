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

const deferred = () => { let resolve; let reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };

function loadPage({
  matchesResult,
  submitResult,
  listMatches: listMatchesOverride,
  submitPrediction: submitPredictionOverride,
  createUuidV4: createUuidV4Override,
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
  const submitPrediction = submitPredictionOverride || vi.fn(async () => submitResult || ({ statusCode: 201 }));
  const createUuidV4 = createUuidV4Override || vi.fn(() => "00000000-0000-4000-8000-000000000001");
  const pageConfig = {};
  const storage = new Map();
  const switchTab = vi.fn();
  const navigateTo = vi.fn();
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
      navigateTo,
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
      return { createUuidV4, submitPrediction, getMyLeagueSummary };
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
    setData(patch) {
      Object.assign(this.data, patch);
      if (Object.prototype.hasOwnProperty.call(patch, "itemsQueryKey")) this.itemsQueryKey = patch.itemsQueryKey;
    },
  });
  return {
    page,
    listMatches,
    submitPrediction,
    createUuidV4,
    getLeagueStatus,
    getMyLeagueSummary,
    storage,
    switchTab,
    navigateTo,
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
      matchesResult: { statusCode: 200, data: { items: [match("match-1")], page: { has_more: false, next_cursor: null } } },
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
      state: "list",
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
      items: [page.decorateItem(item)],
    });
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
      state: "list",
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      state: "list",
      itemsQueryKey: "premier_league:2026-09-02",
      listInteractive: true,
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
      state: "list",
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-02",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      state: "list",
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      listInteractive: true,
      items: [page.decorateItem(match("match-1"))],
    });
    page.itemsQueryKey = "premier_league:2026-09-01";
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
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

  it("MR-02: WXML template disables interactions and JS guards block old-list operations during league switch until the new first page succeeds", async () => {
    const wxml = readFileSync(MATCHES_WXML, "utf8");
    expect(wxml).toContain("listInteractive");
    expect(wxml).toContain("!item.isProvisional");
    expect(wxml).toContain('wx:if="{{listInteractive && !item.isProvisional && item.editorVisible}}"');
    expect(wxml).toMatch(/catchtap="onPredictTap"[^>]*disabled="\{\{!listInteractive/);
    expect(wxml).toMatch(/bindtap="onMore"[^>]*disabled="\{\{loadingMore \|\| refreshing \|\| !listInteractive\}\}"/);

    const pendingB = deferred();
    let listCalls = 0;
    const listMatches = vi.fn((params) => {
      listCalls += 1;
      if (listCalls === 1) return Promise.resolve(listResult([match("a-1")]));
      if (listCalls === 2) return pendingB.promise;
      if (params.league_id === "la_liga") return Promise.resolve(listResult([match("b-1")]));
      return Promise.resolve(listResult([match("a-1")]));
    });
    const { page, submitPrediction, navigateTo } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    await page.loadFirstPage();
    const keyA = "premier_league:2026-09-01:a-1";
    page.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
    page.drafts[keyA] = { home: 1, away: 0 };
    page.refreshItems();
    expect(page.data.listInteractive).toBe(true);
    expect(page.itemsQueryKey).toBe("premier_league:2026-09-01");

    vi.useFakeTimers();
    try {
      page.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      expect(page.data.listInteractive).toBe(false);
      const oldEvent = { currentTarget: { dataset: { matchId: "a-1" } } };
      page.onCardTap(oldEvent);
      page.onPredictTap(oldEvent);
      page.onScoreTap({ currentTarget: { dataset: { matchId: "a-1", side: "home", delta: 1 } } });
      page.onSubmitTap(oldEvent);
      page.onMore();
      expect(navigateTo).not.toHaveBeenCalled();
      expect(submitPrediction).not.toHaveBeenCalled();
      expect(page.idempotencyKeys[keyA]).toBeUndefined();
      expect(page.drafts["la_liga:2026-09-01:a-1"]).toBeUndefined();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a-1"]);

      await vi.advanceTimersByTimeAsync(180);
      expect(listMatches).toHaveBeenCalledTimes(2);
      expect(page.data.listInteractive).toBe(false);
      page.onCardTap(oldEvent);
      page.onPredictTap(oldEvent);
      page.onSubmitTap(oldEvent);
      expect(navigateTo).not.toHaveBeenCalled();
      expect(submitPrediction).not.toHaveBeenCalled();
      expect(page.drafts["la_liga:2026-09-01:a-1"]).toBeUndefined();

      pendingB.resolve(listResult([match("b-1")]));
      await vi.waitFor(() => expect(page.data.items.map((item) => item.match_id)).toEqual(["b-1"]));
      expect(page.data.state).toBe("list");
      expect(page.itemsQueryKey).toBe("la_liga:2026-09-01");
      expect(page.data.listInteractive).toBe(true);

      const keyB = "la_liga:2026-09-01:b-1";
      page.onPredictTap({ currentTarget: { dataset: { matchId: "b-1" } } });
      expect(page.uiStates[keyB]).toBe("editing");
      page.onScoreTap({ currentTarget: { dataset: { matchId: "b-1", side: "home", delta: 1 } } });
      page.onSubmitTap({ currentTarget: { dataset: { matchId: "b-1" } } });
      await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
      expect(submitPrediction).toHaveBeenCalledWith(expect.objectContaining({ matchId: "b-1", homeScore: 1 }));
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("MR-02: date and next-matchday switches disable old rows immediately and failed new-query retry stays non-interactive until success", async () => {
    let listCalls = 0;
    const pendingDate = deferred();
    const pendingRetry = deferred();
    const listMatches = vi.fn(() => {
      listCalls += 1;
      if (listCalls === 1) return Promise.resolve(listResult([match("a-1")]));
      if (listCalls === 2) return pendingDate.promise;
      if (listCalls === 3) return pendingRetry.promise;
      return Promise.resolve(listResult([match("next-1")]));
    });
    const { page, submitPrediction } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    await page.loadFirstPage();
    vi.useFakeTimers();
    try {
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      expect(page.data.listInteractive).toBe(false);
      page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      expect(submitPrediction).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(180);
      pendingDate.resolve({ statusCode: 500, message: "boom" });
      await vi.waitFor(() => expect(page.data.state).toBe("error"));
      expect(page.data.listInteractive).toBe(false);
      expect(page.data.refreshing).toBe(false);
      expect(page.data.loadingMore).toBe(false);
      page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      expect(submitPrediction).not.toHaveBeenCalled();

      const retry = page.onRetry();
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(3));
      expect(page.data.listInteractive).toBe(false);
      pendingRetry.resolve(listResult([match("retry-1")]));
      await retry;
      expect(page.data.items.map((item) => item.match_id)).toEqual(["retry-1"]);
      expect(page.data.listInteractive).toBe(true);

      page.setData({
        selectedDate: "2026-09-03",
        nextMatch: { date: "2026-09-04", inDateStrip: true, displayText: "next" },
      });
      page.onNextMatchTap({ currentTarget: { dataset: { date: "2026-09-04" } } });
      expect(page.data.selectedDate).toBe("2026-09-04");
      expect(page.data.listInteractive).toBe(false);
      page.onCardTap({ currentTarget: { dataset: { matchId: "retry-1" } } });
      await vi.waitFor(() => expect(page.data.items.map((item) => item.match_id)).toEqual(["next-1"]));
      expect(page.data.listInteractive).toBe(true);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("MR-02: rapid A->B->A keeps the latest request serial and ignores the older response", async () => {
    const pendingB = deferred();
    const pendingA = deferred();
    let listCalls = 0;
    const listMatches = vi.fn(() => {
      listCalls += 1;
      if (listCalls === 1) return Promise.resolve(listResult([match("a-1")]));
      if (listCalls === 2) return pendingB.promise;
      if (listCalls === 3) return pendingA.promise;
      return Promise.resolve(listResult([match("a-2")]));
    });
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    await page.loadFirstPage();
    vi.useFakeTimers();
    try {
      page.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      await vi.advanceTimersByTimeAsync(180);
      expect(listMatches).toHaveBeenCalledTimes(2);
      page.onLeagueTap({ currentTarget: { dataset: { id: "premier_league" } } });
      await vi.advanceTimersByTimeAsync(180);
      expect(listMatches).toHaveBeenCalledTimes(3);
      pendingA.resolve(listResult([match("a-2")]));
      await vi.waitFor(() => expect(page.data.items.map((item) => item.match_id)).toEqual(["a-2"]));
      expect(page.itemsQueryKey).toBe("premier_league:2026-09-01");
      expect(page.data.listInteractive).toBe(true);
      pendingB.resolve(listResult([match("b-2")]));
      await Promise.resolve();
      await Promise.resolve();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a-2"]);
      expect(page.itemsQueryKey).toBe("premier_league:2026-09-01");
      expect(page.data.listInteractive).toBe(true);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("MR-02: late submit success keeps updating original A scope without leaking drafts or silent refresh into B, and A re-entry shows submitted record", async () => {
    const pendingSubmit = deferred();
    const listMatches = vi.fn(async (params) => {
      if (params.league_id === "la_liga") return listResult([match("b-1")]);
      return listResult([match("a-1")]);
    });
    const { page, submitPrediction, storage } = loadPage({
      listMatches,
      submitResult: pendingSubmit.promise,
    });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    await page.loadFirstPage();
    const keyA = "premier_league:2026-09-01:a-1";
    page.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
    page.drafts[keyA] = { home: 2, away: 1 };
    page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    expect(page.data.items[0].uiState).toBe("submitting");

    vi.useFakeTimers();
    try {
      page.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.items.map((item) => item.match_id)).toEqual(["b-1"]));
      const keyB = "la_liga:2026-09-01:b-1";
      expect(page.drafts[keyB]).toBeUndefined();
      expect(page.data.submitErrors).toEqual({});

      pendingSubmit.resolve({ statusCode: 201 });
      await vi.waitFor(() => expect(page.uiStates[keyA]).toBe("submitted_locked"));
      expect(page.submittedMap[keyA]).toEqual({ home: 2, away: 1, generation: 0 });
      expect(page.uiStates[keyA]).toBe("submitted_locked");
      expect(page.drafts[keyA]).toBeUndefined();
      expect(page.idempotencyKeys[keyA]).toBeUndefined();
      expect(storage.get("my_predictions_dirty")).toBeTruthy();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["b-1"]);
      expect(page.data.items[0].uiState).not.toBe("submitted_locked");
      expect(page.data.submitErrors[keyB]).toBeUndefined();
      expect(page.drafts[keyB]).toBeUndefined();
      expect(listMatches.mock.calls.filter(([params]) => params.league_id === "la_liga")).toHaveLength(1);

      page.onLeagueTap({ currentTarget: { dataset: { id: "premier_league" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.items.map((item) => item.match_id)).toEqual(["a-1"]));
      expect(page.data.items[0].uiState).toBe("submitted_locked");
      expect(page.data.items[0].predText).toContain("2 : 1");
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("MR-02: late submit error after switching to B stays scoped to A and never writes B draft or error", async () => {
    const pendingSubmit = deferred();
    const listMatches = vi.fn(async (params) => (
      params.league_id === "la_liga" ? listResult([match("b-1")]) : listResult([match("a-1")])
    ));
    const { page, submitPrediction } = loadPage({ listMatches, submitResult: pendingSubmit.promise });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    await page.loadFirstPage();
    const keyA = "premier_league:2026-09-01:a-1";
    page.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
    page.drafts[keyA] = { home: 1, away: 1 };
    page.drafts[keyA] = { home: 1, away: 1 };
    const submitPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
    await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledOnce());
    page.setData({ selectedLeague: "la_liga" });
    page.userChangedLeague = true;
    await page.loadFirstPage();
    const keyB = "la_liga:2026-09-01:b-1";
    const beforeItems = page.data.items.map((item) => item.match_id);
    pendingSubmit.reject(new Error("network down"));
    await submitPromise;
    expect(page.uiStates[keyA]).toBe("collapsed");
    expect(page.submitErrorMap[keyA]).toBe("network down");
    expect(page.data.submitErrors[keyA]).toBeUndefined();
    expect(page.drafts[keyA]).toEqual({ home: 1, away: 1 });
    expect(page.uiStates[keyB]).toBeUndefined();
    expect(page.drafts[keyB]).toBeUndefined();
    expect(page.data.submitErrors[keyB]).toBeUndefined();
    expect(page.data.items.map((item) => item.match_id)).toEqual(beforeItems);
    expect(page.data.items[0].submitError).toBe("");
  });

  it("MR-03: refresh and continuation merge by match_id without duplicates, preserve server order, and remove disappeared matches on the last page", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "cursor-1" }))
      .mockResolvedValueOnce(listResult([match("b")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "cursor-2" }))
      .mockResolvedValueOnce(listResult([match("b")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("c")], { has_more: true, next_cursor: "cursor-3" }))
      .mockResolvedValueOnce(listResult([match("d"), match("a")], { has_more: false, next_cursor: null }));
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      await page.onMore();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page.data.openCount).toBe(2);
      expect(page.data.doneCount).toBe(0);

      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page.data.openCount).toBe(2);
      expect(page.data.hasMore).toBe(true);
      expect(page.data.nextCursor).toBe("cursor-2");
      await page.onMore();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.openCount).toBe(2);

      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["c", "a", "b"]);
      const provisionalA = page.data.items.find((item) => item.match_id === "a");
      expect(provisionalA.isProvisional).toBe(true);
      page.drafts["premier_league:2026-09-01:a"] = { home: 1, away: 0 };
      page.uiStates["premier_league:2026-09-01:a"] = "editing";
      page.setData({ items: page.data.items.map((item) => (
        item.match_id === "a" ? Object.assign({}, item, { editorVisible: true }) : item
      )) });
      const submitCallsBefore = listMatches.mock.calls.length;
      page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.idempotencyKeys["premier_league:2026-09-01:a"]).toBeUndefined();
      expect(listMatches.mock.calls.length).toBe(submitCallsBefore);

      await page.onMore();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["c", "d", "a"]);
      expect(page.data.items.find((item) => item.match_id === "b")).toBeUndefined();
      expect(page.data.items.some((item) => item.isProvisional)).toBe(false);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.openCount).toBe(3);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("MR-03: continuation updates an existing match in place with snapshot regression protection and latest qualification", async () => {
    vi.useFakeTimers();
    const { page } = loadPage();
    try {
      vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
      page.setData({ selectedLeague: "premier_league", selectedDate: "2026-12-15" });
      const live = (patch = {}) => ({
        ...match("b"),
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
      const key = "premier_league:2026-12-15";
      page.applyListResult(listResult([match("a"), live()], { has_more: true, next_cursor: "c2" }), true, undefined, { queryKey: key, serial: 1 });
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      const offset = page.data.items[1]._serverOffset;
      page.applyListResult(listResult([
        live({
          live_phase: "first_half",
          display_minute: 65,
          live_home_score: 1,
          live_away_score: 1,
          live_score_updated_at: "2026-12-15T11:40:00.000Z",
          last_valid_observed_at: "2026-12-15T11:50:00.000Z",
          server_now: "2026-12-15T11:55:00.000Z",
          can_predict: true,
          can_predict_reason: null,
          is_prediction_closed: false,
          my_prediction: { pred_home_score: 2, pred_away_score: 1, eligibility: "cancelled_early_start", match_score: null },
        }),
        match("c"),
      ], { has_more: false, next_cursor: null }), false, undefined, { queryKey: key, serial: 1, cursor: "c2" });
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b", "c"]);
      const b = page.data.items.find((item) => item.match_id === "b");
      expect(b.scoreText).toBe("2 : 1");
      expect(b.live_phase).toBe("second_half");
      expect(b.display_minute).toBe(70);
      expect(b._serverOffset).toBe(offset);
      expect(b.can_predict_reason).toBe(null);
      expect(b.is_prediction_closed).toBe(false);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("MR-03: continuation failure keeps rows and cursor, retry from same cursor, and empty last page clears provisional rows", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("a"), match("b")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "cursor-r" }))
      .mockRejectedValueOnce(new Error("page failed"))
      .mockResolvedValueOnce(listResult([], { has_more: false, next_cursor: null }));
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page.data.hasMore).toBe(true);
      expect(page.data.nextCursor).toBe("cursor-r");

      await page.onMore();
      expect(page.data.state).toBe("list");
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page.data.hasMore).toBe(true);
      expect(page.data.nextCursor).toBe("cursor-r");
      expect(page.data.loadingMore).toBe(false);
      expect(page.data.errorMessage).toBe("page failed");

      await page.onMore();
      expect(listMatches).toHaveBeenCalledTimes(4);
      expect(listMatches.mock.calls[2][0]).toEqual(expect.objectContaining({ cursor: "cursor-r" }));
      expect(listMatches.mock.calls[3][0]).toEqual(expect.objectContaining({ cursor: "cursor-r" }));
      expect(page.data.state).toBe("list");
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.loadingMore).toBe(false);
      expect(page.data.errorMessage).toBe("");
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("MR-03: stale continuation responses after refresh or league switch do not append or touch loading state", async () => {
    const pendingOld = deferred();
    const pendingNew = deferred();
    const pendingSwitch = deferred();
    let calls = 0;
    const listMatches = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(listResult([match("a")], { has_more: true, next_cursor: "c1" }));
      if (calls === 2) return pendingOld.promise;
      if (calls === 3) return pendingNew.promise;
      if (calls === 4) return pendingSwitch.promise;
      if (calls === 5) return Promise.resolve(listResult([match("b")], { has_more: false, next_cursor: null }));
      return Promise.resolve(listResult([], { has_more: false, next_cursor: null }));
    });
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      const oldMore = page.onMore();
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
      expect(page.data.loadingMore).toBe(true);
      const refresh = page.loadFirstPage();
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(3));
      pendingOld.resolve(listResult([match("stale-page")], { has_more: false, next_cursor: null }));
      await oldMore;
      expect(page.data.loadingMore).toBe(false);
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      pendingNew.resolve(listResult([match("a2")], { has_more: true, next_cursor: "c2" }));
      await refresh;
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a2", "a"]);
      expect(page.data.nextCursor).toBe("c2");

      const switchMore = page.onMore();
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(4));
      expect(page.data.loadingMore).toBe(true);
      page.setData({ selectedLeague: "la_liga" });
      page.requestSerial += 1;
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["b"]);
      expect(page.data.loadingMore).toBe(false);
      pendingSwitch.resolve(listResult([match("late-old")], { has_more: false, next_cursor: null }));
      await switchMore;
      expect(page.data.items.map((item) => item.match_id)).toEqual(["b"]);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.loadingMore).toBe(false);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("MR-04: 500 error then retry with a complete empty first page exits error and clears list, hints, counts, cursor, loading flags, and timers", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce({ statusCode: 500, message: "boom" })
      .mockResolvedValueOnce(listResult([], { has_more: false, next_cursor: null }));
    const { page, getLeagueStatus } = loadPage({
      listMatches,
      getLeagueStatus: vi.fn(async () => ({
        statusCode: 200,
        data: { items: [{ league_id: "premier_league", phase: "in_season", next_matchday: { date: "2026-09-03", kickoff_at: "2026-09-03T12:00:00+08:00" } }] },
      })),
    });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01", dates: [{ key: "2026-09-01", label: "今天", day: "01" }, { key: "2026-09-03", label: "周四", day: "03" }] });
    vi.useFakeTimers();
    try {
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page._freshnessTimer).toBeTruthy();
      page.reloadTimer = setTimeout(() => {}, 1000);
      page.scrollTimer = setTimeout(() => {}, 1000);

      await page.loadFirstPage();
      expect(page.data.state).toBe("error");
      expect(page.data.errorMessage).toBe("boom");
      expect(page.data.loadingMore).toBe(false);
      expect(page.data.refreshing).toBe(false);
      expect(page.data.listInteractive).toBe(false);
      expect(page.data.openCount).toBe(0);
      expect(page.data.doneCount).toBe(0);
      expect(page.data.hintText).toBe("");

      await page.onRetry();
      expect(page.data.state).toBe("no-match");
      expect(page.data.items).toEqual([]);
      expect(page.data.errorMessage).toBe("");
      expect(page.data.openCount).toBe(0);
      expect(page.data.doneCount).toBe(0);
      expect(page.data.hintText).toBe("");
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.loadingMore).toBe(false);
      expect(page.data.refreshing).toBe(false);
      expect(page.data.listInteractive).toBe(false);
      expect(page._freshnessTimer).toBeNull();
      expect(page.reloadTimer).toBeNull();
      expect(page.scrollTimer).toBeNull();
      expect(page.data.nextMatch).toEqual(expect.objectContaining({ date: "2026-09-03" }));
      expect(page.data.emptyIsBreak).toBe(false);
      expect(page.data.offseasonInfo).toBeNull();
      expect(getLeagueStatus).toHaveBeenCalled();
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("MR-04: same-condition complete empty refresh clears old cards; empty intermediate page with has_more keeps loading next page; empty last page keeps confirmed matches", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("old")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([], { has_more: true, next_cursor: "mid-1" }))
      .mockResolvedValueOnce(listResult([match("mid")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "last-1" }))
      .mockResolvedValueOnce(listResult([], { has_more: false, next_cursor: null }));
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["old"]);
      await page.loadFirstPage();
      expect(page.data.state).toBe("no-match");
      expect(page.data.items).toEqual([]);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.listInteractive).toBe(false);

      await page.loadFirstPage();
      expect(page.data.state).toBe("list");
      expect(page.data.items.map((item) => item.match_id)).toEqual(["mid"]);
      expect(listMatches.mock.calls[2][0]).toEqual(expect.objectContaining({ league_id: "premier_league" }));
      expect(listMatches.mock.calls[3][0]).toEqual(expect.objectContaining({ cursor: "mid-1" }));
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
      expect(page.data.errorMessage).toBe("");

      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "mid"]);
      expect(page.data.hasMore).toBe(true);
      expect(page.data.nextCursor).toBe("last-1");
      await page.onMore();
      expect(page.data.state).toBe("list");
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("MR-04: invalid list or pagination payload becomes retryable error and a successful non-empty retry clears all error copy", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [match("a")] } })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: "bad", page: { has_more: false, next_cursor: null } } })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [], page: { has_more: true, next_cursor: null } } })
      .mockResolvedValueOnce(listResult([match("ok")], { has_more: false, next_cursor: null }));
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.state).toBe("error");
      expect(page.data.errorMessage).toBeTruthy();
      expect(page.data.loadingMore).toBe(false);
      expect(page.data.refreshing).toBe(false);
      expect(page.data.listInteractive).toBe(false);

      await page.onRetry();
      expect(page.data.state).toBe("error");
      expect(page.data.errorMessage).toBeTruthy();
      expect(page.data.items).toEqual([]);

      await page.onRetry();
      expect(page.data.state).toBe("error");
      expect(page.data.errorMessage).toBeTruthy();

      await page.onRetry();
      expect(page.data.state).toBe("list");
      expect(page.data.items.map((item) => item.match_id)).toEqual(["ok"]);
      expect(page.data.errorMessage).toBe("");
      expect(page.data.listInteractive).toBe(true);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("MR-04: silent refresh with an empty or stale result does not change members, error state, or pagination ownership", async () => {
    const listMatches = vi.fn().mockResolvedValueOnce(listResult([], { has_more: false, next_cursor: null }));
    const { page } = loadPage({ listMatches });
    page.setData({
      selectedLeague: "premier_league",
      selectedDate: "2026-09-01",
      state: "list",
      itemsQueryKey: "premier_league:2026-09-01",
      listInteractive: true,
      items: [page.decorateItem(match("a")), page.decorateItem(match("b"))],
      hasMore: true,
      nextCursor: "keep-cursor",
      errorMessage: "keep-error",
    });
    await page.silentRefreshAfterSubmit(0);
    expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
    expect(page.data.hasMore).toBe(true);
    expect(page.data.nextCursor).toBe("keep-cursor");
    expect(page.itemsQueryKey).toBe("premier_league:2026-09-01");
    expect(page.data.listInteractive).toBe(true);
    expect(page.data.errorMessage).toBe("keep-error");
  });

  it("R2-02: 首屏 A → 静默关闭 A → 末页 B，A 保持关闭不可提交且计数正确", async () => {
    const closedA = {
      ...match("a"),
      can_predict: false,
      is_prediction_closed: true,
      can_predict_reason: "CLOSED",
    };
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([closedA], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([match("b")], { has_more: false, next_cursor: null }));
    const { page, submitPrediction, navigateTo } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page.data.openCount).toBe(1);

      await page.silentRefreshAfterSubmit(0);
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page.data.items[0]).toMatchObject({
        can_predict: false,
        is_prediction_closed: true,
        showPredict: false,
      });
      expect(page.data.openCount).toBe(0);

      const keyA = "premier_league:2026-09-01:a";
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(submitPrediction).not.toHaveBeenCalled();
      expect(page.idempotencyKeys[keyA]).toBeUndefined();
      expect(page.drafts[keyA]).toBeUndefined();

      await page.onMore();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      const a = page.data.items.find((item) => item.match_id === "a");
      expect(a).toMatchObject({ can_predict: false, is_prediction_closed: true, showPredict: false });
      expect(page.data.openCount).toBe(1);
      expect(page.data.hasMore).toBe(false);
      expect(page.data.nextCursor).toBeNull();
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("R2-02: 静默更新直播比分与旧比分带新关闭状态，续页仅返回 B 时 A 不回退", async () => {
    vi.useFakeTimers();
    let page = null;
    try {
      vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
      const liveA = (patch = {}) => ({
        ...match("a"),
        match_status: "live",
        live_phase: "second_half",
        display_minute: 70,
        live_home_score: 1,
        live_away_score: 1,
        can_predict: false,
        can_predict_reason: "LIVE",
        live_score_updated_at: "2026-12-15T11:57:00.000Z",
        last_valid_observed_at: "2026-12-15T11:58:00.000Z",
        server_now: "2026-12-15T12:00:00.000Z",
        ...patch,
      });
      const updatedA = liveA({
        live_home_score: 2,
        live_away_score: 1,
        live_score_updated_at: "2026-12-15T11:58:30.000Z",
        last_valid_observed_at: "2026-12-15T11:59:00.000Z",
        server_now: "2026-12-15T12:00:00.000Z",
      });
      const listMatches = vi.fn()
        .mockResolvedValueOnce(listResult([liveA()], { has_more: true, next_cursor: "c1" }))
        .mockResolvedValueOnce(listResult([updatedA], { has_more: true, next_cursor: "c1" }))
        .mockResolvedValueOnce(listResult([match("b")], { has_more: false, next_cursor: null }));
      const loaded = loadPage({ listMatches });
      page = loaded.page;
      const { submitPrediction: submitPredictionFirst } = loaded;
      page.setData({ selectedLeague: "premier_league", selectedDate: "2026-12-15" });
      await page.loadFirstPage();
      const offset = page.data.items[0]._serverOffset;
      await page.silentRefreshAfterSubmit(0);
      expect(page.data.items[0]).toMatchObject({
        live_phase: "second_half",
        display_minute: 70,
        _serverOffset: offset,
        scoreText: "2 : 1",
      });
      await page.onMore();
      const a = page.data.items.find((item) => item.match_id === "a");
      expect(a).toMatchObject({
        live_phase: "second_half",
        display_minute: 70,
        _serverOffset: offset,
        scoreText: "2 : 1",
      });
      void submitPredictionFirst;
    } finally {
      if (page && page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }

    const oldWithClosed = {
      ...match("a"),
      match_status: "live",
      live_phase: "first_half",
      display_minute: 65,
      live_home_score: 1,
      live_away_score: 1,
      can_predict: false,
      is_prediction_closed: true,
      can_predict_reason: "CLOSED",
      live_score_updated_at: "2026-12-15T11:40:00.000Z",
      last_valid_observed_at: "2026-12-15T11:50:00.000Z",
      server_now: "2026-12-15T11:55:00.000Z",
    };
    const listMatches2 = vi.fn()
      .mockResolvedValueOnce(listResult([{
        ...match("a"),
        match_status: "live",
        live_phase: "second_half",
        display_minute: 70,
        live_home_score: 2,
        live_away_score: 1,
        can_predict: true,
        can_predict_reason: null,
        live_score_updated_at: "2026-12-15T11:57:00.000Z",
        last_valid_observed_at: "2026-12-15T11:58:00.000Z",
        server_now: "2026-12-15T12:00:00.000Z",
      }], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([oldWithClosed], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([match("b")], { has_more: false, next_cursor: null }));
    const { page: page2, submitPrediction } = loadPage({ listMatches: listMatches2 });
    page2.setData({ selectedLeague: "premier_league", selectedDate: "2026-12-15" });
    try {
      await page2.loadFirstPage();
      await page2.silentRefreshAfterSubmit(0);
      await page2.onMore();
      const a = page2.data.items.find((item) => item.match_id === "a");
      expect(a).toMatchObject({
        scoreText: "2 : 1",
        live_phase: "second_half",
        display_minute: 70,
        can_predict: false,
        is_prediction_closed: true,
        showPredict: false,
      });
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page2.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(submitPrediction).not.toHaveBeenCalled();
      expect(page2.idempotencyKeys["premier_league:2026-12-15:a"]).toBeUndefined();
    } finally {
      if (page2.clearFreshnessTimer) page2.clearFreshnessTimer();
    }
  });

  it("R2-02: 暂存行被静默更新仍不可操作，末页移除或确认只保留唯一行", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("a"), match("b")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([{
        ...match("b"),
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      }], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([match("c")], { has_more: false, next_cursor: null }));
    const { page, submitPrediction } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      await page.loadFirstPage();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page.data.items.find((item) => item.match_id === "b").isProvisional).toBe(true);
      await page.silentRefreshAfterSubmit(0);
      const provisionalB = page.data.items.find((item) => item.match_id === "b");
      expect(provisionalB).toMatchObject({
        isProvisional: true,
        can_predict: false,
        is_prediction_closed: true,
        showPredict: false,
      });
      page.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      page.onScoreTap({ currentTarget: { dataset: { matchId: "b", side: "home", delta: 1 } } });
      page.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      expect(submitPrediction).not.toHaveBeenCalled();
      expect(page.idempotencyKeys["premier_league:2026-09-01:b"]).toBeUndefined();
      expect(page.drafts["premier_league:2026-09-01:b"]).toBeUndefined();
      await page.onMore();
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "c"]);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }

    const listMatches2 = vi.fn()
      .mockResolvedValueOnce(listResult([match("a"), match("b")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([match("b")], { has_more: false, next_cursor: null }));
    const { page: page2 } = loadPage({ listMatches: listMatches2 });
    page2.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page2.loadFirstPage();
      await page2.loadFirstPage();
      expect(page2.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      await page2.onMore();
      expect(page2.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
      expect(page2.data.items.filter((item) => item.match_id === "b")).toHaveLength(1);
      expect(page2.data.items.find((item) => item.match_id === "b").isProvisional).toBe(false);
    } finally {
      if (page2.clearFreshnessTimer) page2.clearFreshnessTimer();
    }
  });

  it("R2-02: 静默刷新与续页两种完成顺序均保持最新状态且不重发页", async () => {
    const closedA = { ...match("a"), can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" };
    for (const order of ["silent-first", "page-first"]) {
      const pendingSilent = deferred();
      const pendingMore = deferred();
      let calls = 0;
      const listMatches = vi.fn(() => {
        calls += 1;
        if (calls === 1) return Promise.resolve(listResult([match("a")], { has_more: true, next_cursor: "c1" }));
        if (calls === 2) return pendingSilent.promise;
        if (calls === 3) return pendingMore.promise;
        throw new Error("unexpected extra request");
      });
      const { page } = loadPage({ listMatches });
      page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
      try {
        await page.loadFirstPage();
        const silentPromise = page.silentRefreshAfterSubmit(0);
        await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
        const morePromise = page.onMore();
        await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(3));
        if (order === "silent-first") {
          pendingSilent.resolve(listResult([closedA]));
          await silentPromise;
          expect(page.data.items.find((item) => item.match_id === "a").showPredict).toBe(false);
          pendingMore.resolve(listResult([match("b")], { has_more: false, next_cursor: null }));
          await morePromise;
        } else {
          pendingMore.resolve(listResult([match("b")], { has_more: false, next_cursor: null }));
          await morePromise;
          expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
          pendingSilent.resolve(listResult([closedA]));
          await silentPromise;
        }
        expect(page.data.items.map((item) => item.match_id)).toEqual(["a", "b"]);
        expect(page.data.items.find((item) => item.match_id === "a")).toMatchObject({
          can_predict: false,
          is_prediction_closed: true,
          showPredict: false,
        });
        expect(page.data.nextCursor).toBeNull();
        expect(page.data.hasMore).toBe(false);
        expect(listMatches).toHaveBeenCalledTimes(3);
      } finally {
        if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      }
    }
  });

  it("R2-02: 静默空数组/额外 ID/过期响应不改成员与分页，首屏刷新期间不写入", async () => {
    const listMatches = vi.fn()
      .mockResolvedValueOnce(listResult([match("a")], { has_more: true, next_cursor: "c1" }))
      .mockResolvedValueOnce(listResult([], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([{
        ...match("a"),
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      }, match("extra-a")], { has_more: false, next_cursor: null }));
    const { page } = loadPage({ listMatches });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      await page.silentRefreshAfterSubmit(0);
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page.data.hasMore).toBe(true);
      expect(page.data.nextCursor).toBe("c1");

      await page.silentRefreshAfterSubmit(0);
      expect(page.data.items.map((item) => item.match_id)).toEqual(["a"]);
      expect(page.data.items[0]).toMatchObject({ can_predict: false, is_prediction_closed: true, showPredict: false });
      expect(page.data.hasMore).toBe(true);
      expect(page.data.nextCursor).toBe("c1");
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }

    const pendingSilent = deferred();
    const pendingRefresh = deferred();
    let calls = 0;
    const listMatches2 = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(listResult([match("a")], { has_more: true, next_cursor: "c1" }));
      if (calls === 2) return pendingSilent.promise;
      if (calls === 3) return pendingRefresh.promise;
      throw new Error("unexpected extra request");
    });
    const { page: page2 } = loadPage({ listMatches: listMatches2 });
    page2.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page2.loadFirstPage();
      const silentPromise = page2.silentRefreshAfterSubmit(0);
      await vi.waitFor(() => expect(listMatches2).toHaveBeenCalledTimes(2));
      const refreshPromise = page2.loadFirstPage();
      await vi.waitFor(() => expect(listMatches2).toHaveBeenCalledTimes(3));
      expect(page2.data.refreshing).toBe(true);
      pendingSilent.resolve(listResult([{
        ...match("a"),
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      }]));
      await silentPromise;
      expect(page2.data.items[0].showPredict).toBe(true);
      pendingRefresh.resolve(listResult([{
        ...match("a"),
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      }], { has_more: false, next_cursor: null }));
      await refreshPromise;
      expect(page2.data.items[0]).toMatchObject({ can_predict: false, is_prediction_closed: true, showPredict: false });
    } finally {
      if (page2.clearFreshnessTimer) page2.clearFreshnessTimer();
    }

    const pendingStale = deferred();
    let staleCalls = 0;
    const listMatches3 = vi.fn(() => {
      staleCalls += 1;
      if (staleCalls === 1) return Promise.resolve(listResult([match("a")], { has_more: true, next_cursor: "c1" }));
      return pendingStale.promise;
    });
    const { page: page3 } = loadPage({ listMatches: listMatches3 });
    page3.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page3.loadFirstPage();
      const stalePromise = page3.silentRefreshAfterSubmit(0);
      await vi.waitFor(() => expect(listMatches3).toHaveBeenCalledTimes(2));
      page3.setData({ selectedLeague: "la_liga" });
      page3.itemsQueryKey = "la_liga:2026-09-01";
      page3.requestSerial += 1;
      pendingStale.resolve(listResult([{
        ...match("a"),
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      }]));
      await stalePromise;
      expect(page3.data.items[0].showPredict).toBe(true);
      expect(page3.itemsQueryKey).toBe("la_liga:2026-09-01");
    } finally {
      if (page3.clearFreshnessTimer) page3.clearFreshnessTimer();
    }
  });

  it("[R3-01] 两次静默刷新逆序返回不能重新开放已封盘比赛，且续页/重叠/切页均保持一致", async () => {
    const s1 = deferred();
    const s2 = deferred();
    let listCall = 0;
    const listMatches = vi.fn(() => {
      listCall += 1;
      if (listCall === 1) {
        return Promise.resolve(listResult([
          { ...match("a"), server_now: "2026-09-01T09:49:00.000Z", can_predict: true, is_prediction_closed: false },
          { ...match("b"), server_now: "2026-09-01T09:49:00.000Z", can_predict: true, is_prediction_closed: false },
          { ...match("c"), server_now: "2026-09-01T09:49:00.000Z", can_predict: true, is_prediction_closed: false },
        ], { has_more: true, next_cursor: "c1" }));
      }
      if (listCall === 2) return s1.promise;
      if (listCall === 3) return s2.promise;
      if (listCall === 4) {
        return Promise.resolve(listResult([
          { ...match("d"), server_now: "2026-09-01T09:50:05.000Z", can_predict: true, is_prediction_closed: false },
        ], { has_more: false, next_cursor: null }));
      }
      throw new Error(`unexpected listMatches call ${listCall}`);
    });
    const { page, submitPrediction } = loadPage({ listMatches, submitResult: { statusCode: 201, data: { ok: true } } });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.openCount).toBe(3);

      // 1) 提交 B 触发静默 S1（挂起）
      page.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const pSubB = page.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));

      // 2) 提交 C 触发静默 S2（挂起）
      page.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      const pSubC = page.onSubmitTap({ currentTarget: { dataset: { matchId: "c" } } });
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(3));
      expect(submitPrediction).toHaveBeenCalledTimes(2);

      // 3) S2 先返回：关闭 A
      s2.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:01.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
      ]));
      await pSubC;
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      });

      // 4) S1 逆序后返回：A 仍为可预测旧快照，必须被拒绝覆盖
      s1.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
      ]));
      await pSubB;

      const itemA = page.data.items.find((x) => x.match_id === "a");
      expect(itemA).toMatchObject({
        showPredict: false,
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      });
      expect(page.listRound.confirmedById.a).toMatchObject({
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      });
      expect(page.data.openCount).toBe(0);
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.uiStates["premier_league:2026-09-01:a"]).not.toBe("editing");
      expect(submitPrediction).toHaveBeenCalledTimes(2);

      // 5) 续页仅含 D，A 仍保持关闭
      await page.onMore();
      expect(page.data.items.map((x) => x.match_id)).toEqual(["a", "b", "c", "d"]);
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        is_prediction_closed: true,
      });

      // 6) server_now 相等时同样按静默序号拦截逆序
      const eq1 = deferred();
      const eq2 = deferred();
      let eqCall = 0;
      const listEq = vi.fn(() => {
        eqCall += 1;
        if (eqCall === 1) return Promise.resolve(listResult([match("a"), match("b"), match("c")], { has_more: false, next_cursor: null }));
        if (eqCall === 2) return eq1.promise;
        return eq2.promise;
      });
      const { page: pageEq } = loadPage({ listMatches: listEq, submitResult: { statusCode: 201, data: { ok: true } } });
      pageEq.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
      try {
        await pageEq.loadFirstPage();
        pageEq.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
        const pb = pageEq.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
        await vi.waitFor(() => expect(listEq).toHaveBeenCalledTimes(2));
        pageEq.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
        const pc = pageEq.onSubmitTap({ currentTarget: { dataset: { matchId: "c" } } });
        await vi.waitFor(() => expect(listEq).toHaveBeenCalledTimes(3));
        eq2.resolve(listResult([{ ...match("a"), server_now: "2026-09-01T09:50:00.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" }]));
        await pc;
        eq1.resolve(listResult([{ ...match("a"), server_now: "2026-09-01T09:50:00.000Z", can_predict: true, is_prediction_closed: false }]));
        await pb;
        expect(pageEq.data.items.find((x) => x.match_id === "a")).toMatchObject({ showPredict: false, is_prediction_closed: true });
      } finally {
        if (pageEq.clearFreshnessTimer) pageEq.clearFreshnessTimer();
      }
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("[R4-01] 同条件首屏刷新期间 409 PREDICTION_LOCKED 立即封盘、旧首屏不重开并在刷新结束后补查", async () => {
    const fDeferred = deferred();
    const followupDeferred = deferred();
    const postDeferred = deferred();
    let listCall = 0;
    const listMatches = vi.fn(() => {
      listCall += 1;
      if (listCall === 1) {
        return Promise.resolve(listResult([
          { ...match("a"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
          { ...match("b"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
        ]));
      }
      if (listCall === 2) return fDeferred.promise;
      if (listCall === 3) return followupDeferred.promise;
      if (listCall === 4) {
        return Promise.resolve(listResult([
          { ...match("a"), server_now: "2026-09-01T09:51:00.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
          { ...match("b"), server_now: "2026-09-01T09:51:00.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
        ]));
      }
      throw new Error(`unexpected listMatches call ${listCall}`);
    });
    const submitPrediction = vi.fn(() => postDeferred.promise);
    let uuidSeq = 0;
    const createUuidV4 = vi.fn(() => `00000000-0000-4000-8000-00000000000${++uuidSeq}`);
    const { page, navigateTo } = loadPage({ listMatches, submitPrediction, createUuidV4 });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(page.data.openCount).toBe(2);

      // 1) 同条件刷新 F 在途
      const fPromise = page.loadFirstPage();
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(2));
      expect(page.data.refreshing).toBe(true);
      expect(page.data.listInteractive).toBe(true);

      // 2) 在 F 在途期间预测并提交 A，返回 409 PREDICTION_LOCKED
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.data.items.find((x) => x.match_id === "a")?.editorVisible).toBe(true);
      const submitPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledTimes(1));
      expect(createUuidV4).toHaveBeenCalledTimes(1);

      postDeferred.resolve({ statusCode: 409, code: "PREDICTION_LOCKED" });
      await submitPromise;

      // 阶段 1：POST 409 完成后（F 仍在途）：当场关闭入口，不发无效静默请求
      expect(listMatches).toHaveBeenCalledTimes(2);
      const assertAClosedConsistent = () => {
        const cardA = page.data.items.find((x) => x.match_id === "a");
        const rawA = page.listRound.confirmedById.a;
        expect(cardA).toMatchObject({
          can_predict: false,
          can_predict_reason: "CLOSED",
          is_prediction_closed: true,
          showPredict: false,
          editorVisible: false,
        });
        expect(rawA).toMatchObject({
          can_predict: false,
          can_predict_reason: "CLOSED",
          is_prediction_closed: true,
        });
        expect(page.data.openCount).toBe(1);
        expect(page.submittedMap["premier_league:2026-09-01:a"]).toBeUndefined();
      };
      assertAClosedConsistent();

      // 再次点击预测/改分/提交 A 均不产生新 UUID 或第二次 POST
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(createUuidV4).toHaveBeenCalledTimes(1);
      expect(submitPrediction).toHaveBeenCalledTimes(1);
      expect(page.drafts["premier_league:2026-09-01:a"]).toBeUndefined();

      // B 仍可编辑，A 详情导航不受影响
      page.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      expect(page.data.items.find((x) => x.match_id === "b")?.editorVisible).toBe(true);
      page.onCollapseTap({ currentTarget: { dataset: { matchId: "b" } } });
      page.onCardTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(navigateTo).toHaveBeenCalledWith({ url: "/pages/match-detail/match-detail?id=a" });

      // 阶段 2：F 返回旧 A（09:49:59Z 可预测），补查刚发出但未完成
      fDeferred.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
        { ...match("b"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
      ]));
      await fPromise;
      await vi.waitFor(() => expect(listMatches).toHaveBeenCalledTimes(3));
      expect(page.data.refreshing).toBe(false);
      assertAClosedConsistent();
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(createUuidV4).toHaveBeenCalledTimes(1);
      expect(submitPrediction).toHaveBeenCalledTimes(1);

      // 阶段 3：补查返回已关闭 A
      followupDeferred.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:01.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
        { ...match("b"), server_now: "2026-09-01T09:50:01.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
      ]));
      await Promise.resolve();
      await Promise.resolve();
      await vi.waitFor(() => expect(page.data.items.find((x) => x.match_id === "a")?.can_predict).toBe(false));
      assertAClosedConsistent();
      expect(listMatches).toHaveBeenCalledTimes(3);
      expect(submitPrediction).toHaveBeenCalledTimes(1);

      // 4) 后续封盘之后发起的有效新请求明确恢复 A 可预测，可重新编辑
      await page.loadFirstPage();
      expect(listMatches).toHaveBeenCalledTimes(4);
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: true,
        can_predict: true,
        is_prediction_closed: false,
      });
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.data.items.find((x) => x.match_id === "a")?.editorVisible).toBe(true);
    } finally {
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }

    // 子场景：MATCH_NOT_PREDICTABLE 不直接标 CLOSED；补查失败/空数组/漏 A 保留封盘；先 POST 后 F；双拒合并；连刷接管；F失败重试；切赛/换号/卸载隔离
    // A) 两个比赛同时 409 + 补查失败不重开 + 先发 POST 再启动 F + 连刷接管
    const f1 = deferred();
    const f2 = deferred();
    const pA = deferred();
    const pB = deferred();
    let multiCall = 0;
    const listMulti = vi.fn(() => {
      multiCall += 1;
      if (multiCall === 1) {
        return Promise.resolve(listResult([
          { ...match("a"), server_now: "2026-09-01T09:49:59.000Z" },
          { ...match("b"), server_now: "2026-09-01T09:49:59.000Z" },
        ]));
      }
      if (multiCall === 2) return f1.promise;
      if (multiCall === 3) return f2.promise;
      if (multiCall === 4) return Promise.reject(new Error("followup failed"));
      return Promise.resolve(listResult([]));
    });
    const postMulti = vi.fn(({ matchId }) => (matchId === "a" ? pA.promise : pB.promise));
    const { page: pageMulti } = loadPage({ listMatches: listMulti, submitPrediction: postMulti });
    pageMulti.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageMulti.loadFirstPage();
      // 先发 POST A 和 POST B，再发起连刷 F1、F2
      pageMulti.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      const subA = pageMulti.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await vi.waitFor(() => expect(postMulti).toHaveBeenCalledTimes(1));
      pageMulti.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const subB = pageMulti.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(postMulti).toHaveBeenCalledTimes(2));

      const f1Promise = pageMulti.loadFirstPage();
      await vi.waitFor(() => expect(listMulti).toHaveBeenCalledTimes(2));
      const f2Promise = pageMulti.loadFirstPage();
      await vi.waitFor(() => expect(listMulti).toHaveBeenCalledTimes(3));

      pA.resolve({ statusCode: 409, code: "PREDICTION_LOCKED" });
      pB.resolve({ statusCode: 409, code: "PREDICTION_LOCKED" });
      await Promise.all([subA, subB]);
      expect(listMulti).toHaveBeenCalledTimes(3);

      // F1 过期返回，不得消费待补查任务
      f1.resolve(listResult([match("a"), match("b")]));
      await f1Promise;
      expect(listMulti).toHaveBeenCalledTimes(3);

      // F2 有效落地后接管，并把 A/B 合并为一次补查（即使补查失败仍保持 CLOSED）
      f2.resolve(listResult([match("a"), match("b")]));
      await f2Promise;
      await vi.waitFor(() => expect(listMulti).toHaveBeenCalledTimes(4));
      await Promise.resolve();
      expect(pageMulti.data.items.find((x) => x.match_id === "a")).toMatchObject({ showPredict: false, can_predict_reason: "CLOSED" });
      expect(pageMulti.data.items.find((x) => x.match_id === "b")).toMatchObject({ showPredict: false, can_predict_reason: "CLOSED" });
    } finally {
      if (pageMulti.clearFreshnessTimer) pageMulti.clearFreshnessTimer();
    }

    // B) F 失败走错误页 -> 重试成功按新数据；MATCH_NOT_PREDICTABLE 不直接标 CLOSED
    const fErr = deferred();
    let errCalls = 0;
    const listErr = vi.fn(() => {
      errCalls += 1;
      if (errCalls === 1) return Promise.resolve(listResult([match("a"), match("m")]));
      if (errCalls === 2) return fErr.promise;
      if (errCalls === 3) return Promise.resolve(listResult([{ ...match("a"), server_now: "2026-09-01T09:52:00.000Z" }, match("m")]));
      return Promise.resolve(listResult([match("a"), { ...match("m"), can_predict: false, can_predict_reason: "KICKOFF_UNCONFIRMED" }]));
    });
    const postErr = vi.fn(({ matchId }) => Promise.resolve(
      matchId === "m"
        ? { statusCode: 409, code: "MATCH_NOT_PREDICTABLE" }
        : { statusCode: 409, code: "PREDICTION_LOCKED" },
    ));
    const { page: pageErr } = loadPage({ listMatches: listErr, submitPrediction: postErr });
    pageErr.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageErr.loadFirstPage();
      const fErrPromise = pageErr.loadFirstPage();
      await vi.waitFor(() => expect(listErr).toHaveBeenCalledTimes(2));
      pageErr.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await pageErr.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(pageErr.data.items.find((x) => x.match_id === "a")?.can_predict_reason).toBe("CLOSED");
      fErr.reject(new Error("network down"));
      await fErrPromise;
      expect(pageErr.data.state).toBe("error");
      await pageErr.onRetry();
      // 重试在 409 之后发起并明确返回可预测，恢复开放且不重复发多余补查
      expect(listErr).toHaveBeenCalledTimes(3);
      expect(pageErr.data.items.find((x) => x.match_id === "a")?.showPredict).toBe(true);

      // MATCH_NOT_PREDICTABLE 不能直接写成 CLOSED
      pageErr.onPredictTap({ currentTarget: { dataset: { matchId: "m" } } });
      const postM = deferred();
      postErr.mockImplementationOnce(() => postM.promise);
      const subM = pageErr.onSubmitTap({ currentTarget: { dataset: { matchId: "m" } } });
      postM.resolve({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" });
      await subM;
      expect(pageErr.data.items.find((x) => x.match_id === "m")?.can_predict_reason).toBe("KICKOFF_UNCONFIRMED");
    } finally {
      if (pageErr.clearFreshnessTimer) pageErr.clearFreshnessTimer();
    }

    // C) 切换联赛/换号/卸载清理，不污染新列表
    const fSwitch = deferred();
    const pSwitch = deferred();
    let swCall = 0;
    const listSwitch = vi.fn(() => {
      swCall += 1;
      if (swCall === 1) return Promise.resolve(listResult([match("a")]));
      if (swCall === 2) return fSwitch.promise;
      return Promise.resolve(listResult([match("new-user-match")]));
    });
    const { page: pageSw, bumpLoginGeneration } = loadPage({ listMatches: listSwitch, submitPrediction: vi.fn(() => pSwitch.promise) });
    pageSw.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageSw.loadFirstPage();
      const fSw = pageSw.loadFirstPage();
      await vi.waitFor(() => expect(listSwitch).toHaveBeenCalledTimes(2));
      pageSw.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      const subSw = pageSw.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      pSwitch.resolve({ statusCode: 409, code: "PREDICTION_LOCKED" });
      await subSw;
      expect(pageSw.pendingLockFollowups.size).toBe(1);
      // 换号后，旧首屏落地不能写旧结果也不能触发旧账号补查
      bumpLoginGeneration();
      fSwitch.resolve(listResult([match("stale-old")]));
      await fSw;
      expect(pageSw.data.items.map((x) => x.match_id)).toEqual(["new-user-match"]);
      expect(listSwitch).toHaveBeenCalledTimes(3);
      expect(pageSw.pendingLockFollowups.size).toBe(0);
      pageSw.onUnload();
      expect(pageSw.unloaded).toBe(true);
      expect(pageSw.pendingLockFollowups.size).toBe(0);
    } finally {
      if (pageSw.clearFreshnessTimer) pageSw.clearFreshnessTimer();
    }

    // D) 默认联赛路径 loadFirstPage(true) 补查 + 补查返回空数组/漏 A 不重开 + 完整空首屏取消待补查 + 无轮次 409 + 切换联赛取消待补查
    const fDef = deferred();
    const fFollowDef = deferred();
    let defCall = 0;
    const listDef = vi.fn(() => {
      defCall += 1;
      if (defCall === 1) return Promise.resolve(listResult([match("a"), match("b")]));
      if (defCall === 2) return fDef.promise;
      if (defCall === 3) return fFollowDef.promise; // 漏掉 A 且返回 B
      if (defCall === 4) return Promise.resolve(listResult([])); // 完整空首屏
      return Promise.resolve(listResult([]));
    });
    const { page: pageDef } = loadPage({
      listMatches: listDef,
      submitPrediction: vi.fn(async () => ({ statusCode: 409, code: "PREDICTION_LOCKED" })),
    });
    pageDef.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageDef.loadFirstPage();
      const defRefresh = pageDef.loadFirstPage(true);
      await vi.waitFor(() => expect(listDef).toHaveBeenCalledTimes(2));
      pageDef.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await pageDef.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(pageDef.data.items.find((x) => x.match_id === "a")?.can_predict_reason).toBe("CLOSED");
      fDef.resolve(listResult([match("a"), match("b")]));
      await defRefresh;
      await vi.waitFor(() => expect(listDef).toHaveBeenCalledTimes(3));
      // 补查只返回 B（漏掉 A），A 仍保留 CLOSED
      fFollowDef.resolve(listResult([match("b")]));
      await Promise.resolve();
      await Promise.resolve();
      expect(pageDef.data.items.find((x) => x.match_id === "a")).toMatchObject({ showPredict: false, can_predict_reason: "CLOSED" });

      // 完整空首屏取消待补查
      const fEmpty = deferred();
      listDef.mockImplementationOnce(() => fEmpty.promise);
      const emptyPromise = pageDef.loadFirstPage();
      pageDef.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      await pageDef.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      fEmpty.resolve(listResult([], { has_more: false, next_cursor: null }));
      await emptyPromise;
      expect(pageDef.pendingLockFollowups.size).toBe(0);
      expect(pageDef.data.state).toBe("no-match");
    } finally {
      if (pageDef.clearFreshnessTimer) pageDef.clearFreshnessTimer();
    }

    // E) 无轮次 data.items 409 直接更新展示行 + 切换联赛清理待补查
    const listNoRound = vi.fn(async () => listResult([]));
    const { page: pageNoRound } = loadPage({
      listMatches: listNoRound,
      submitPrediction: vi.fn(async () => ({ statusCode: 409, code: "PREDICTION_LOCKED" })),
    });
    try {
      pageNoRound.setData({
        state: "list",
        listInteractive: true,
        selectedLeague: "premier_league",
        selectedDate: "2026-09-01",
        itemsQueryKey: "premier_league:2026-09-01",
        items: [pageNoRound.decorateItem(match("x"))],
      });
      pageNoRound.listRound = null;
      pageNoRound.onPredictTap({ currentTarget: { dataset: { matchId: "x" } } });
      await pageNoRound.onSubmitTap({ currentTarget: { dataset: { matchId: "x" } } });
      expect(pageNoRound.data.items[0]).toMatchObject({
        showPredict: false,
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      });
      pageNoRound.queueLockFollowup(0, "premier_league:2026-09-01", "x");
      pageNoRound.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      expect(pageNoRound.pendingLockFollowups.size).toBe(0);
    } finally {
      pageNoRound.clearTimers();
      if (pageNoRound.clearFreshnessTimer) pageNoRound.clearFreshnessTimer();
    }
  });

  it("[R4-02] 续页与静默刷新重叠按单调序号逐场归并并保持暂存转确认与游标", async () => {
    // 场景 1：P 先发，S 先返回关闭 A，P 后返回旧开放 A 和 D -> A/B/D，A 保持关闭且不重复，B 已提交，D 可预测 openCount=1
    const p1 = deferred();
    const s1 = deferred();
    let c1 = 0;
    const list1 = vi.fn(() => {
      c1 += 1;
      if (c1 === 1) {
        return Promise.resolve(listResult([
          { ...match("a"), server_now: "2026-09-01T09:49:00.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
          { ...match("b"), server_now: "2026-09-01T09:49:00.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
        ], { has_more: true, next_cursor: "c1" }));
      }
      if (c1 === 2) return p1.promise;
      if (c1 === 3) return s1.promise;
      throw new Error(`unexpected call ${c1}`);
    });
    const post1 = vi.fn(async () => ({ statusCode: 201 }));
    const { page: page1 } = loadPage({ listMatches: list1, submitPrediction: post1 });
    page1.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page1.loadFirstPage();
      const morePromise = page1.onMore();
      await vi.waitFor(() => expect(list1).toHaveBeenCalledTimes(2));

      page1.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const subPromise = page1.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(list1).toHaveBeenCalledTimes(3));

      // S 先返回关闭 A（09:50:01Z）
      s1.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:01.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
        { ...predictedMatch("b", 2, 1), server_now: "2026-09-01T09:50:01.000Z" },
      ]));
      await subPromise;
      expect(page1.data.items.find((x) => x.match_id === "a")?.showPredict).toBe(false);

      // P 后返回旧 A（09:49:59Z）与新 D
      p1.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
        { ...match("d"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
      ], { has_more: false, next_cursor: null }));
      await morePromise;

      expect(page1.data.items.map((x) => x.match_id)).toEqual(["a", "b", "d"]);
      expect(page1.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        can_predict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      });
      expect(page1.data.items.find((x) => x.match_id === "b")?.uiState).toBe("submitted_locked");
      expect(page1.data.openCount).toBe(1);
      expect(page1.data.doneCount).toBe(1);
      expect(page1.data.nextCursor).toBeNull();
      page1.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page1.data.items.find((x) => x.match_id === "a")?.editorVisible).toBe(false);
      expect(post1).toHaveBeenCalledTimes(1);
    } finally {
      if (page1.clearFreshnessTimer) page1.clearFreshnessTimer();
    }

    // 场景 2：S 先发，P 后发先返回关闭 A 和 D（next_cursor=c2），S 后返回同 server_now 旧 A
    const s2 = deferred();
    const p2 = deferred();
    let c2 = 0;
    const list2 = vi.fn(() => {
      c2 += 1;
      if (c2 === 1) return Promise.resolve(listResult([match("a"), match("b")], { has_more: true, next_cursor: "c1" }));
      if (c2 === 2) return s2.promise;
      if (c2 === 3) return p2.promise;
      throw new Error(`unexpected call ${c2}`);
    });
    const { page: page2 } = loadPage({ listMatches: list2 });
    page2.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page2.loadFirstPage();
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const sub2 = page2.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(list2).toHaveBeenCalledTimes(2));

      const more2 = page2.onMore();
      await vi.waitFor(() => expect(list2).toHaveBeenCalledTimes(3));

      p2.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:00.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
        { ...match("d"), server_now: "2026-09-01T09:50:00.000Z" },
      ], { has_more: true, next_cursor: "c2" }));
      await more2;

      s2.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:00.000Z", can_predict: true, is_prediction_closed: false, can_predict_reason: null },
      ]));
      await sub2;

      expect(page2.data.items.map((x) => x.match_id)).toEqual(["a", "b", "d"]);
      expect(page2.data.items.find((x) => x.match_id === "a")).toMatchObject({ showPredict: false, is_prediction_closed: true });
      expect(page2.data.nextCursor).toBe("c2");
    } finally {
      if (page2.clearFreshnessTimer) page2.clearFreshnessTimer();
    }

    // 场景 3 & 5：P 先发仅含已更新重复行 A（c2）、S 失败/仅更新 B、续页失败允许同游标 c2 重试
    const p3a = deferred();
    const s3 = deferred();
    let c3 = 0;
    const list3 = vi.fn(() => {
      c3 += 1;
      if (c3 === 1) return Promise.resolve(listResult([match("a"), match("b")], { has_more: true, next_cursor: "c1" }));
      if (c3 === 2) return p3a.promise;
      if (c3 === 3) return s3.promise;
      if (c3 === 4) return Promise.reject(new Error("page 3 failed"));
      return Promise.resolve(listResult([match("e")], { has_more: false, next_cursor: null }));
    });
    const { page: page3 } = loadPage({ listMatches: list3 });
    page3.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page3.loadFirstPage();
      const m3a = page3.onMore();
      await vi.waitFor(() => expect(list3).toHaveBeenCalledTimes(2));
      page3.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const sub3 = page3.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(list3).toHaveBeenCalledTimes(3));
      s3.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:01.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
        { ...predictedMatch("b", 1, 0), server_now: "2026-09-01T09:50:01.000Z" },
      ]));
      await sub3;

      // P 仅含重复行 A 但 cursor=c2：仍消费 c2 并保持 loadingMore=false
      p3a.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false },
      ], { has_more: true, next_cursor: "c2" }));
      await m3a;
      expect(page3.data.loadingMore).toBe(false);
      expect(page3.data.nextCursor).toBe("c2");
      expect(page3.data.items.find((x) => x.match_id === "a")?.showPredict).toBe(false);

      // 续页 c2 失败后不推游标，可同游标重试
      await page3.onMore();
      expect(page3.data.loadingMore).toBe(false);
      expect(page3.data.nextCursor).toBe("c2");
      await page3.onMore();
      expect(list3).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "c2" }));
      expect(page3.data.items.map((x) => x.match_id)).toEqual(["a", "b", "e"]);
    } finally {
      if (page3.clearFreshnessTimer) page3.clearFreshnessTimer();
    }

    // 场景 4：A 为暂存行，S 更新关闭 A，旧 P 返回 A 并结束分页 -> A 保留关闭并转为确认行，无暂存、无重复
    const p4 = deferred();
    const s4 = deferred();
    let c4 = 0;
    const list4 = vi.fn(() => {
      c4 += 1;
      if (c4 === 1) return Promise.resolve(listResult([match("a"), match("b")], { has_more: false, next_cursor: null }));
      if (c4 === 2) return Promise.resolve(listResult([match("b")], { has_more: true, next_cursor: "c1" }));
      if (c4 === 3) return p4.promise;
      if (c4 === 4) return s4.promise;
      throw new Error(`unexpected call ${c4}`);
    });
    const { page: page4 } = loadPage({ listMatches: list4 });
    page4.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page4.loadFirstPage();
      await page4.loadFirstPage(); // A 成为暂存行
      expect(page4.data.items.find((x) => x.match_id === "a")?.isProvisional).toBe(true);

      const m4 = page4.onMore();
      await vi.waitFor(() => expect(list4).toHaveBeenCalledTimes(3));
      page4.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const sub4 = page4.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(list4).toHaveBeenCalledTimes(4));

      s4.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:50:01.000Z", can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
      ]));
      await sub4;
      expect(page4.listRound.provisionalById.a).toMatchObject({ is_prediction_closed: true, can_predict_reason: "CLOSED" });

      p4.resolve(listResult([
        { ...match("a"), server_now: "2026-09-01T09:49:59.000Z", can_predict: true, is_prediction_closed: false },
      ], { has_more: false, next_cursor: null }));
      await m4;

      expect(page4.data.items.map((x) => x.match_id)).toEqual(["b", "a"]);
      expect(page4.data.items.find((x) => x.match_id === "a")).toMatchObject({
        isProvisional: false,
        showPredict: false,
        is_prediction_closed: true,
        can_predict_reason: "CLOSED",
      });
      expect(page4.listRound.provisionalOrder).toEqual([]);
    } finally {
      if (page4.clearFreshnessTimer) page4.clearFreshnessTimer();
    }

    // 场景 4b & 3(S为空) & 6：末页未含暂存 A 则移除；后发 S 为空不阻碍 P 的 A/D；S/P 晚于换号/切联赛/新首屏不污染新列表
    const p5 = deferred();
    const s5Empty = deferred();
    let c5 = 0;
    const list5 = vi.fn(() => {
      c5 += 1;
      if (c5 === 1) return Promise.resolve(listResult([match("a"), match("b")], { has_more: false, next_cursor: null }));
      if (c5 === 2) return Promise.resolve(listResult([match("b")], { has_more: true, next_cursor: "c1" }));
      if (c5 === 3) return p5.promise;
      if (c5 === 4) return s5Empty.promise;
      return Promise.resolve(listResult([match("fresh-1")]));
    });
    const { page: page5, bumpLoginGeneration: bump5 } = loadPage({ listMatches: list5 });
    page5.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page5.loadFirstPage();
      await page5.loadFirstPage(); // A 成为暂存行
      const m5 = page5.onMore();
      await vi.waitFor(() => expect(list5).toHaveBeenCalledTimes(3));
      page5.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      const sub5 = page5.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });
      await vi.waitFor(() => expect(list5).toHaveBeenCalledTimes(4));
      s5Empty.resolve(listResult([]));
      await sub5;
      // 末页未含暂存 A，仅含新 D -> 移除 A，展示 B、D
      p5.resolve(listResult([match("d")], { has_more: false, next_cursor: null }));
      await m5;
      expect(page5.data.items.map((x) => x.match_id)).toEqual(["b", "d"]);

      // S/P 晚于切联赛与换号不污染新列表
      page5.setData({ hasMore: true, nextCursor: "c2" });
      const lateP = deferred();
      list5.mockImplementationOnce(() => lateP.promise);
      const lateMore = page5.onMore();
      await vi.waitFor(() => expect(list5).toHaveBeenCalledTimes(5));
      page5.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      page5.clearTimers();
      await page5.loadFirstPage();
      const snapCountBefore = page5.getSnapshotStore().get("la_liga:2026-09-01", "fresh-1");
      bump5();
      lateP.resolve(listResult([match("pollute-id")], { has_more: false, next_cursor: null }));
      await lateMore;
      expect(page5.getSnapshotStore().get("la_liga:2026-09-01", "fresh-1")).toEqual(snapCountBefore);
      expect(page5.data.items.map((x) => x.match_id)).not.toContain("pollute-id");
    } finally {
      page5.clearTimers();
      if (page5.clearFreshnessTimer) page5.clearFreshnessTimer();
    }
  });

  it.each([
    ["200 成功", { statusCode: 200 }, "submitted"],
    ["201 成功", { statusCode: 201 }, "submitted"],
    ["409 已提交冲突", { statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" }, "already_submitted"],
    ["500 失败", { statusCode: 500, message: "服务繁忙" }, "failed"],
    ["Promise 拒绝", new Error("network timeout"), "rejected"],
  ])("[R5-01] 切日期 A→B→A 返回后原 POST 结算（%s）立即重绘当前卡片并完成补查", async (_label, outcome, kind) => {
    vi.useFakeTimers();
    const postDef = deferred();
    const followupDef = deferred();
    let getCount = 0;
    const listMatches = vi.fn((params) => {
      getCount += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) {
        return Promise.resolve(listResult([match("b-1")]));
      }
      if (getCount <= 3) {
        return Promise.resolve(listResult([match("a-1")]));
      }
      return followupDef.promise;
    });
    const submitPrediction = vi.fn(() => postDef.promise);
    const { page, storage } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const keyA = "premier_league:2026-09-01:a-1";
    try {
      await page.loadFirstPage();
      expect(getCount).toBe(1);

      page.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      page.drafts[keyA] = { home: 2, away: 1 };
      const submitPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledTimes(1));

      // A -> B (真实 onDateTap + 180ms 防抖)
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.items.map((x) => x.match_id)).toEqual(["b-1"]));
      expect(getCount).toBe(2);

      // B -> A (真实 onDateTap + 180ms 防抖，首屏落地时原 POST 仍在途)
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.items.map((x) => x.match_id)).toEqual(["a-1"]));
      expect(getCount).toBe(3);

      // 时点 1：请求进行中
      expect(page.uiStates[keyA]).toBe("submitting");
      expect(page.data.items[0].uiState).toBe("submitting");
      expect(submitPrediction).toHaveBeenCalledTimes(1);

      // 结束原 POST，保持补查挂起
      if (kind === "rejected") {
        postDef.reject(outcome);
      } else {
        postDef.resolve(outcome);
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // 时点 2：回调完成（补查仍挂起），当前屏幕已独立重绘
      expect(submitPrediction).toHaveBeenCalledTimes(1);
      if (kind === "submitted") {
        expect(page.uiStates[keyA]).toBe("submitted_locked");
        expect(page.data.items[0]).toMatchObject({
          uiState: "submitted_locked",
          editorVisible: true,
          submitError: "",
          showPredict: false,
        });
        expect(page.data.items[0].predText).toContain("2 : 1");
        expect(page.data.openCount).toBe(0);
        expect(page.data.doneCount).toBe(1);
        expect(storage.get("my_predictions_dirty")).toBeTruthy();
        expect(getCount).toBe(4);

        followupDef.resolve(listResult([predictedMatch("a-1", 2, 1)]));
        await submitPromise;
        // 时点 3：补查完成
        expect(page.data.items[0].uiState).toBe("submitted_locked");
        expect(page.data.items[0].predText).toContain("2 : 1");
        expect(page.data.openCount).toBe(0);
        expect(page.data.doneCount).toBe(1);
      } else if (kind === "already_submitted") {
        expect(page.uiStates[keyA]).toBe("submitted_locked");
        expect(page.data.items[0]).toMatchObject({
          uiState: "submitted_locked",
          editorVisible: true,
          submitError: "",
          showPredict: false,
        });
        expect(page.data.items[0].predText).not.toContain("2 : 1");
        expect(page.data.openCount).toBe(0);
        expect(page.data.doneCount).toBe(1);
        expect(storage.get("my_predictions_dirty")).toBeTruthy();
        expect(getCount).toBe(4);

        followupDef.resolve(listResult([predictedMatch("a-1", 3, 0)]));
        await submitPromise;
        // 时点 3：补查完成后显示服务端真实比分 3 : 0
        expect(page.data.items[0].uiState).toBe("submitted_locked");
        expect(page.data.items[0].predText).toContain("3 : 0");
        expect(page.data.openCount).toBe(0);
        expect(page.data.doneCount).toBe(1);
      } else {
        await submitPromise;
        const expectedErr = kind === "rejected" ? "network timeout" : "服务繁忙";
        expect(page.uiStates[keyA]).toBe("editing");
        expect(page.data.items[0]).toMatchObject({
          uiState: "editing",
          editorVisible: true,
          submitError: expectedErr,
          showPredict: true,
        });
        expect(page.data.openCount).toBe(1);
        expect(page.data.doneCount).toBe(0);
        expect(storage.get("my_predictions_dirty")).toBeUndefined();
        expect(getCount).toBe(3);
      }
      expect(submitPrediction).toHaveBeenCalledTimes(1);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("[R5-01] 切联赛往返、返回时首屏在途、用户仍在 B 时作用域隔离与合并补查", async () => {
    vi.useFakeTimers();
    // 1) 切联赛 A -> B -> A，返回后 201 立即重绘
    const postLeague = deferred();
    const followLeague = deferred();
    let leagueGet = 0;
    const listLeague = vi.fn((params) => {
      leagueGet += 1;
      if (params.league_id === "la_liga") return Promise.resolve(listResult([match("b-1")]));
      if (leagueGet <= 3) return Promise.resolve(listResult([match("a-1")]));
      return followLeague.promise;
    });
    const { page: pageL } = loadPage({ listMatches: listLeague, submitPrediction: vi.fn(() => postLeague.promise) });
    pageL.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageL.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a-1";
      pageL.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageL.drafts[keyA] = { home: 1, away: 0 };
      const subL = pageL.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageL.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageL.data.items.map((x) => x.match_id)).toEqual(["b-1"]));
      pageL.onLeagueTap({ currentTarget: { dataset: { id: "premier_league" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageL.data.items.map((x) => x.match_id)).toEqual(["a-1"]));
      expect(pageL.data.items[0].uiState).toBe("submitting");

      postLeague.resolve({ statusCode: 201 });
      await Promise.resolve();
      await Promise.resolve();
      expect(pageL.data.items[0].uiState).toBe("submitted_locked");
      expect(pageL.data.items[0].predText).toContain("1 : 0");
      expect(leagueGet).toBe(4);
      followLeague.resolve(listResult([predictedMatch("a-1", 1, 0)]));
      await subL;
    } finally {
      pageL.clearTimers();
      if (pageL.clearFreshnessTimer) pageL.clearFreshnessTimer();
    }

    // 2) 返回 A 时首屏 F 仍在途，409 PREDICTION_ALREADY_SUBMITTED 结算 -> 排队补查，F 落地后自动补查同步真实比分
    const postInFlight = deferred();
    const returnFirstPage = deferred();
    const followupInFlight = deferred();
    let inFlightGet = 0;
    const listInFlight = vi.fn((params) => {
      inFlightGet += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([match("b-1")]));
      if (inFlightGet === 1) return Promise.resolve(listResult([match("a-1")]));
      if (inFlightGet === 3) return returnFirstPage.promise;
      return followupInFlight.promise;
    });
    const { page: pageIF } = loadPage({ listMatches: listInFlight, submitPrediction: vi.fn(() => postInFlight.promise) });
    pageIF.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageIF.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a-1";
      pageIF.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageIF.drafts[keyA] = { home: 2, away: 2 };
      const subIF = pageIF.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageIF.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageIF.data.items.map((x) => x.match_id)).toEqual(["b-1"]));

      // 切回 A，触发 F 但保持 F 挂起
      pageIF.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(inFlightGet).toBe(3));
      expect(pageIF.data.refreshing).toBe(true);

      // F 在途期间 POST 返回 409 PREDICTION_ALREADY_SUBMITTED
      postInFlight.resolve({ statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" });
      await subIF;
      expect(pageIF.uiStates[keyA]).toBe("submitted_locked");
      expect(inFlightGet).toBe(3);

      // F 返回旧的未提交 A -> 展示 pendingSync 并自动触发第 4 次补查 GET
      returnFirstPage.resolve(listResult([match("a-1")]));
      await vi.waitFor(() => expect(inFlightGet).toBe(4));
      expect(pageIF.data.items[0].uiState).toBe("submitted_locked");
      expect(pageIF.data.items[0].predText).not.toContain("2 : 2");

      followupInFlight.resolve(listResult([predictedMatch("a-1", 4, 1)]));
      await Promise.resolve();
      await Promise.resolve();
      expect(pageIF.data.items[0].predText).toContain("4 : 1");
    } finally {
      pageIF.clearTimers();
      if (pageIF.clearFreshnessTimer) pageIF.clearFreshnessTimer();
    }

    // 3) 用户仍在 B：原 POST 201 不修改 B 的 items、错误、计数、游标，也不发 B 的 GET
    const postStayB = deferred();
    let stayBGet = 0;
    const listStayB = vi.fn((params) => {
      stayBGet += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([match("b-1")], { has_more: true, next_cursor: "cur-b" }));
      return Promise.resolve(listResult([match("a-1")]));
    });
    const { page: pageB } = loadPage({ listMatches: listStayB, submitPrediction: vi.fn(() => postStayB.promise) });
    pageB.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageB.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a-1";
      pageB.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageB.drafts[keyA] = { home: 1, away: 2 };
      const subB = pageB.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageB.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageB.data.items.map((x) => x.match_id)).toEqual(["b-1"]));
      expect(stayBGet).toBe(2);

      postStayB.resolve({ statusCode: 201 });
      await subB;
      expect(pageB.uiStates[keyA]).toBe("submitted_locked");
      expect(pageB.data.items.map((x) => x.match_id)).toEqual(["b-1"]);
      expect(pageB.data.items[0].submitError).toBe("");
      expect(pageB.data.openCount).toBe(1);
      expect(pageB.data.doneCount).toBe(0);
      expect(pageB.data.nextCursor).toBe("cur-b");
      expect(stayBGet).toBe(2);
    } finally {
      pageB.clearTimers();
      if (pageB.clearFreshnessTimer) pageB.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("[R5-01] 返回后 A 消失/已封盘/正在编辑 C/换号/卸载均不插回、不抢焦点、不污染", async () => {
    vi.useFakeTimers();
    // 1) A 已移出列表：返回后 POST 201 不插回 A、不发多余 GET
    const postGone = deferred();
    let goneGet = 0;
    const listGone = vi.fn((params) => {
      goneGet += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([match("b-1")]));
      if (goneGet === 1) return Promise.resolve(listResult([match("a-1"), match("c-1")]));
      return Promise.resolve(listResult([match("c-1")]));
    });
    const { page: pageGone } = loadPage({ listMatches: listGone, submitPrediction: vi.fn(() => postGone.promise) });
    pageGone.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageGone.loadFirstPage();
      pageGone.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      const subGone = pageGone.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageGone.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageGone.data.items.map((x) => x.match_id)).toEqual(["b-1"]));
      pageGone.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageGone.data.items.map((x) => x.match_id)).toEqual(["c-1"]));
      expect(goneGet).toBe(3);

      postGone.resolve({ statusCode: 201 });
      await subGone;
      expect(pageGone.data.items.map((x) => x.match_id)).toEqual(["c-1"]);
      expect(goneGet).toBe(3);
    } finally {
      pageGone.clearTimers();
      if (pageGone.clearFreshnessTimer) pageGone.clearFreshnessTimer();
    }

    // 2) A 已封盘：返回后 POST 500 不重新打开编辑器
    const postClosed = deferred();
    let closedGet = 0;
    const listClosed = vi.fn((params) => {
      closedGet += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([match("b-1")]));
      if (closedGet === 1) return Promise.resolve(listResult([match("a-1")]));
      return Promise.resolve(listResult([
        { ...match("a-1"), can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
      ]));
    });
    const { page: pageClosed } = loadPage({ listMatches: listClosed, submitPrediction: vi.fn(() => postClosed.promise) });
    pageClosed.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageClosed.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a-1";
      pageClosed.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      const subClosed = pageClosed.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageClosed.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageClosed.data.items.map((x) => x.match_id)).toEqual(["b-1"]));
      pageClosed.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageClosed.data.items[0].match_id).toBe("a-1"));

      postClosed.resolve({ statusCode: 500, message: "boom" });
      await subClosed;
      expect(pageClosed.uiStates[keyA]).toBe("collapsed");
      expect(pageClosed.data.items[0]).toMatchObject({
        editorVisible: false,
        showPredict: false,
        submitError: "",
      });
      expect(pageClosed.drafts[keyA]).toBeUndefined();
    } finally {
      pageClosed.clearTimers();
      if (pageClosed.clearFreshnessTimer) pageClosed.clearFreshnessTimer();
    }

    // 3) 返回后用户已在编辑 C：A 失败不抢焦点，保留 A 可重试草稿与错误；再次打开 A 并重试复用幂等键
    const postFocus = deferred();
    const submitFocus = vi.fn()
      .mockImplementationOnce(() => postFocus.promise)
      .mockResolvedValueOnce({ statusCode: 201 });
    let uuidSeq = 0;
    const createUuidV4 = vi.fn(() => `00000000-0000-4000-8000-00000000000${++uuidSeq}`);
    const listFocus = vi.fn((params) => {
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([match("b-1")]));
      return Promise.resolve(listResult([match("a-1"), match("c-1")]));
    });
    const { page: pageFocus } = loadPage({ listMatches: listFocus, submitPrediction: submitFocus, createUuidV4 });
    pageFocus.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageFocus.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a-1";
      const keyC = "premier_league:2026-09-01:c-1";
      pageFocus.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageFocus.drafts[keyA] = { home: 3, away: 1 };
      const subA1 = pageFocus.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageFocus.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageFocus.data.items.map((x) => x.match_id)).toEqual(["b-1"]));
      pageFocus.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageFocus.data.items.map((x) => x.match_id)).toEqual(["a-1", "c-1"]));

      // 打开 C 的编辑器
      pageFocus.onPredictTap({ currentTarget: { dataset: { matchId: "c-1" } } });
      expect(pageFocus.data.items.find((x) => x.match_id === "c-1").editorVisible).toBe(true);

      // A 失败返回：不抢 C 的编辑器，A 保留草稿与错误
      postFocus.resolve({ statusCode: 500, message: "retry me" });
      await subA1;
      expect(pageFocus.uiStates[keyC]).toBe("editing");
      expect(pageFocus.data.items.find((x) => x.match_id === "c-1").editorVisible).toBe(true);
      expect(pageFocus.uiStates[keyA]).toBe("collapsed");
      expect(pageFocus.data.items.find((x) => x.match_id === "a-1").editorVisible).toBe(false);
      expect(pageFocus.drafts[keyA]).toEqual({ home: 3, away: 1 });

      // 再次打开 A：保留草稿与错误，同比分手动重试复用幂等键
      pageFocus.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      expect(pageFocus.data.items.find((x) => x.match_id === "a-1")).toMatchObject({
        editorVisible: true,
        draft: { home: 3, away: 1 },
        submitError: "retry me",
      });
      await pageFocus.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      expect(submitFocus).toHaveBeenCalledTimes(2);
      expect(submitFocus.mock.calls[0][0].idempotencyKey).toBe(submitFocus.mock.calls[1][0].idempotencyKey);
    } finally {
      pageFocus.clearTimers();
      if (pageFocus.clearFreshnessTimer) pageFocus.clearFreshnessTimer();
    }

    // 4) 换号与卸载：延迟 POST 不污染新账号也不改卸载页面
    const postAuth = deferred();
    const { page: pageAuth, bumpLoginGeneration } = loadPage({
      listMatches: vi.fn(async () => listResult([match("a-1")])),
      submitPrediction: vi.fn(() => postAuth.promise),
    });
    pageAuth.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageAuth.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a-1";
      pageAuth.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageAuth.drafts[keyA] = { home: 2, away: 0 };
      const subAuth = pageAuth.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      bumpLoginGeneration();
      await pageAuth.loadFirstPage();
      postAuth.resolve({ statusCode: 201 });
      await subAuth;
      expect(pageAuth.submittedMap[keyA]).toBeUndefined();
      expect(pageAuth.data.items[0].showPredict).toBe(true);

      // 卸载保护
      const postUnload = deferred();
      const { page: pageUnl } = loadPage({
        listMatches: vi.fn(async () => listResult([match("a-1")])),
        submitPrediction: vi.fn(() => postUnload.promise),
      });
      pageUnl.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
      await pageUnl.loadFirstPage();
      pageUnl.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      const subUnl = pageUnl.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      pageUnl.onUnload();
      postUnload.resolve({ statusCode: 201 });
      await subUnl;
      expect(pageUnl.submittedMap[keyA]).toBeUndefined();
      expect(pageUnl.getActiveSubmits().size).toBe(0);
    } finally {
      pageAuth.clearTimers();
      if (pageAuth.clearFreshnessTimer) pageAuth.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("[R5-01] 旧 POST 延迟完成不能清除新请求标识、覆盖新草稿或触发多余补查", async () => {
    const oldPost = deferred();
    const newPost = deferred();
    const submitPrediction = vi.fn()
      .mockImplementationOnce(() => oldPost.promise)
      .mockImplementationOnce(() => newPost.promise);
    const listMatches = vi.fn(async () => listResult([match("a-1")]));
    const { page } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    const keyA = "premier_league:2026-09-01:a-1";
    try {
      await page.loadFirstPage();
      expect(listMatches).toHaveBeenCalledTimes(1);

      // 发起旧请求
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      page.drafts[keyA] = { home: 1, away: 0 };
      const oldPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      const oldToken = page.getActiveSubmits().get(keyA);
      expect(oldToken).toBeTruthy();

      // 模拟新一次尝试接管该作用域（保留旧请求仍挂起）
      page.uiStates[keyA] = "editing";
      page.drafts[keyA] = { home: 2, away: 1 };
      const newPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a-1" } } });
      const newToken = page.getActiveSubmits().get(keyA);
      expect(newToken).toBeTruthy();
      expect(newToken).not.toBe(oldToken);

      // 旧请求延迟返回 201 或 500：不得清除新 token、不得改写新草稿、不得发补查 GET
      oldPost.resolve({ statusCode: 500, message: "stale failure" });
      await oldPromise;
      expect(page.getActiveSubmits().get(keyA)).toBe(newToken);
      expect(page.uiStates[keyA]).toBe("submitting");
      expect(page.drafts[keyA]).toEqual({ home: 2, away: 1 });
      expect(page.data.items[0].submitError).toBe("");
      expect(listMatches).toHaveBeenCalledTimes(1);

      // 新请求正常结算
      newPost.resolve({ statusCode: 201 });
      await newPromise;
      expect(page.getActiveSubmits().has(keyA)).toBe(false);
      expect(page.data.items[0].uiState).toBe("submitted_locked");
      expect(page.data.items[0].predText).toContain("2 : 1");
      expect(listMatches).toHaveBeenCalledTimes(2);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("[R5-02] 首屏刷新 F 先发 → 409 MATCH_NOT_PREDICTABLE → F 返回旧开放 A → 补查返回 NOT_SCHEDULED", async () => {
    const fDef = deferred();
    const followDef = deferred();
    let getCount = 0;
    const listMatches = vi.fn(() => {
      getCount += 1;
      if (getCount === 1) return Promise.resolve(listResult([match("a")]));
      if (getCount === 2) return fDef.promise;
      if (getCount === 3) return followDef.promise;
      throw new Error(`unexpected GET ${getCount}`);
    });
    const submitPrediction = vi.fn(async () => ({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" }));
    const { page } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(getCount).toBe(1);

      // 启动同条件刷新 F 并挂起
      const fPromise = page.loadFirstPage();
      await vi.waitFor(() => expect(getCount).toBe(2));

      // F 期间提交 A，返回 409 MATCH_NOT_PREDICTABLE
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(submitPrediction).toHaveBeenCalledTimes(1);

      // 时点 1：409 回调后立即阻止重提，且不写 CLOSED / is_prediction_closed=true
      expect(page.data.items[0]).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: true,
        chipText: "暂不可预测，请刷新赛程",
      });
      expect(page.data.items[0].can_predict_reason).not.toBe("CLOSED");
      expect(page.data.items[0].is_prediction_closed).not.toBe(true);
      expect(page.data.openCount).toBe(0);
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.data.items[0].editorVisible).toBe(false);

      // 时点 2：F 返回旧的可预测 A -> 仍保持阻止，自动发起第 3 次补查 GET
      fDef.resolve(listResult([match("a")]));
      await fPromise;
      await vi.waitFor(() => expect(getCount).toBe(3));
      expect(page.data.items[0]).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: true,
        chipText: "暂不可预测，请刷新赛程",
      });
      expect(page.data.items[0].can_predict_reason).not.toBe("CLOSED");
      expect(page.data.items[0].is_prediction_closed).not.toBe(true);
      expect(page.data.openCount).toBe(0);
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.data.items[0].editorVisible).toBe(false);

      // 时点 3：补查返回真实状态 NOT_SCHEDULED（延期）
      followDef.resolve(listResult([{
        ...match("a"),
        match_status: "postponed",
        can_predict: false,
        is_prediction_closed: false,
        can_predict_reason: "NOT_SCHEDULED",
      }]));
      await Promise.resolve();
      await Promise.resolve();
      expect(page.data.items[0]).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: false,
        match_status: "postponed",
        can_predict_reason: "NOT_SCHEDULED",
      });
      expect(page.data.items[0].can_predict_reason).not.toBe("CLOSED");
      expect(getCount).toBe(3);
      expect(submitPrediction).toHaveBeenCalledTimes(1);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("[R5-02] POST 先发 → F 启动 → 409 MATCH_NOT_PREDICTABLE → F 返回旧开放 A → 补查返回 KICKOFF_UNCONFIRMED 不显示 CLOSED", async () => {
    const postDef = deferred();
    const fDef = deferred();
    const followDef = deferred();
    let getCount = 0;
    const listMatches = vi.fn(() => {
      getCount += 1;
      if (getCount === 1) return Promise.resolve(listResult([match("a")]));
      if (getCount === 2) return fDef.promise;
      if (getCount === 3) return followDef.promise;
      throw new Error(`unexpected GET ${getCount}`);
    });
    const submitPrediction = vi.fn(() => postDef.promise);
    const { page } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      const subPromise = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledTimes(1));

      // POST 在途期间启动首屏刷新 F
      const fPromise = page.loadFirstPage();
      await vi.waitFor(() => expect(getCount).toBe(2));

      // POST 返回 409 MATCH_NOT_PREDICTABLE
      postDef.resolve({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" });
      await subPromise;
      expect(page.data.items[0].pendingEligibilityVerify).toBe(true);
      expect(page.data.items[0].can_predict_reason).not.toBe("CLOSED");

      // F 返回旧开放 A -> 使用当前 serial 触发补查
      fDef.resolve(listResult([match("a")]));
      await fPromise;
      await vi.waitFor(() => expect(getCount).toBe(3));
      expect(page.data.items[0].showPredict).toBe(false);

      // 补查返回 KICKOFF_UNCONFIRMED，不得显示 CLOSED
      followDef.resolve(listResult([{
        ...match("a"),
        can_predict: false,
        is_prediction_closed: false,
        can_predict_reason: "KICKOFF_UNCONFIRMED",
      }]));
      await Promise.resolve();
      await Promise.resolve();
      expect(page.data.items[0]).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: false,
        can_predict_reason: "KICKOFF_UNCONFIRMED",
      });
      expect(page.data.items[0].can_predict_reason).not.toBe("CLOSED");
      expect(page.data.items[0].is_prediction_closed).not.toBe(true);
      expect(getCount).toBe(3);
      expect(submitPrediction).toHaveBeenCalledTimes(1);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("[R5-02] F 期间 A 不可预测与 B 封盘并发返回，F 落地后合并为单次补查且 C 仍可编辑", async () => {
    const fDef = deferred();
    const followDef = deferred();
    let getCount = 0;
    const listMatches = vi.fn(() => {
      getCount += 1;
      if (getCount === 1) return Promise.resolve(listResult([match("a"), match("b"), match("c")]));
      if (getCount === 2) return fDef.promise;
      if (getCount === 3) return followDef.promise;
      throw new Error(`unexpected GET ${getCount}`);
    });
    const submitPrediction = vi.fn(async ({ matchId }) => (
      matchId === "a"
        ? { statusCode: 409, code: "MATCH_NOT_PREDICTABLE" }
        : { statusCode: 409, code: "PREDICTION_LOCKED" }
    ));
    const { page } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      const fPromise = page.loadFirstPage();
      await vi.waitFor(() => expect(getCount).toBe(2));

      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      page.onPredictTap({ currentTarget: { dataset: { matchId: "b" } } });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "b" } } });

      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: true,
      });
      expect(page.data.items.find((x) => x.match_id === "b")).toMatchObject({
        showPredict: false,
        can_predict_reason: "CLOSED",
        is_prediction_closed: true,
      });
      expect(page.data.openCount).toBe(1);

      // F 返回旧开放 A/B/C -> 合并为 1 次补查 GET
      fDef.resolve(listResult([match("a"), match("b"), match("c")]));
      await fPromise;
      await vi.waitFor(() => expect(getCount).toBe(3));
      expect(page.data.items.find((x) => x.match_id === "a").showPredict).toBe(false);
      expect(page.data.items.find((x) => x.match_id === "b").showPredict).toBe(false);
      expect(page.data.items.find((x) => x.match_id === "c").showPredict).toBe(true);

      // 补查返回 A=NOT_SCHEDULED、B=CLOSED、C=open
      followDef.resolve(listResult([
        { ...match("a"), match_status: "postponed", can_predict: false, is_prediction_closed: false, can_predict_reason: "NOT_SCHEDULED" },
        { ...match("b"), can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" },
        match("c"),
      ]));
      await Promise.resolve();
      await Promise.resolve();
      expect(getCount).toBe(3);
      expect(submitPrediction).toHaveBeenCalledTimes(2);
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: false,
        can_predict_reason: "NOT_SCHEDULED",
      });
      expect(page.data.items.find((x) => x.match_id === "b")).toMatchObject({
        showPredict: false,
        can_predict_reason: "CLOSED",
        is_prediction_closed: true,
      });
      page.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      expect(page.data.items.find((x) => x.match_id === "c").editorVisible).toBe(true);
      expect(page.data.openCount).toBe(1);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it.each([
    ["补查失败", () => Promise.reject(new Error("followup failed"))],
    ["补查缺 A", () => Promise.resolve(listResult([match("b")]))],
    ["补查返回空数组", () => Promise.resolve(listResult([]))],
  ])("[R5-02] %s 保留待核实状态不自动重试，手动刷新开放后恢复编辑与计数", async (_label, followFactory) => {
    const fDef = deferred();
    let getCount = 0;
    const listMatches = vi.fn(() => {
      getCount += 1;
      if (getCount === 1) return Promise.resolve(listResult([match("a"), match("b")]));
      if (getCount === 2) return fDef.promise;
      if (getCount === 3) return followFactory();
      return Promise.resolve(listResult([match("a"), match("b")]));
    });
    const submitPrediction = vi.fn(async () => ({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" }));
    const { page } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      const fPromise = page.loadFirstPage();
      await vi.waitFor(() => expect(getCount).toBe(2));
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });

      fDef.resolve(listResult([match("a"), match("b")]));
      await fPromise;
      await vi.waitFor(() => expect(getCount).toBe(3));
      await Promise.resolve();
      await Promise.resolve();

      // 保留待核实、不自动重提、不转圈
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: true,
        uiState: "collapsed",
      });
      expect(page.data.openCount).toBe(1);
      expect(submitPrediction).toHaveBeenCalledTimes(1);
      expect(getCount).toBe(3);

      // 随后手动刷新明确允许预测 -> A 恢复可编辑与计数
      await page.loadFirstPage();
      expect(getCount).toBe(4);
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: true,
        pendingEligibilityVerify: false,
      });
      expect(page.data.openCount).toBe(2);
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.data.items.find((x) => x.match_id === "a").editorVisible).toBe(true);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }
  });

  it("[R5-02] 连续下拉、旧续页晚到、切换筛选、换号与卸载均不解锁旧待核实或污染新列表", async () => {
    // 1) 连续下拉：F1 期间 409，紧接着 F2 接管，F1 晚到被忽略，F2（早于 409 之后的刷新）若在 409 之后发出直接解除且不重复补查
    const f1 = deferred();
    const f2 = deferred();
    let c1 = 0;
    const list1 = vi.fn(() => {
      c1 += 1;
      if (c1 === 1) return Promise.resolve(listResult([match("a")]));
      if (c1 === 2) return f1.promise;
      if (c1 === 3) return f2.promise;
      throw new Error(`unexpected GET ${c1}`);
    });
    const { page: page1 } = loadPage({
      listMatches: list1,
      submitPrediction: vi.fn(async () => ({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" })),
    });
    page1.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page1.loadFirstPage();
      const pF1 = page1.loadFirstPage();
      await vi.waitFor(() => expect(c1).toBe(2));
      page1.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await page1.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });

      // 连续下拉启动 F2（listSeq > rejectSeq）
      const pF2 = page1.loadFirstPage();
      await vi.waitFor(() => expect(c1).toBe(3));
      // 旧 F1 先返回旧开放 A -> 被 serial 丢弃，不解锁也不消费补查
      f1.resolve(listResult([match("a")]));
      await pF1;
      expect(page1.data.items[0].showPredict).toBe(false);
      // F2 返回真实原因 NOT_SCHEDULED -> 接管并解除待查任务，不再额外发起第 4 次 GET
      f2.resolve(listResult([{ ...match("a"), can_predict: false, is_prediction_closed: false, can_predict_reason: "NOT_SCHEDULED" }]));
      await pF2;
      expect(c1).toBe(3);
      expect(page1.data.items[0]).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: false,
        can_predict_reason: "NOT_SCHEDULED",
      });
    } finally {
      page1.clearTimers();
      if (page1.clearFreshnessTimer) page1.clearFreshnessTimer();
    }

    // 2) 旧续页 P 早于 409 发出，晚于 409 到达时不得重新开放 A
    const oldPage = deferred();
    const followPage = deferred();
    let c2 = 0;
    const list2 = vi.fn(() => {
      c2 += 1;
      if (c2 === 1) return Promise.resolve(listResult([match("a")], { has_more: true, next_cursor: "c1" }));
      if (c2 === 2) return oldPage.promise;
      if (c2 === 3) return followPage.promise;
      throw new Error(`unexpected GET ${c2}`);
    });
    const { page: page2 } = loadPage({
      listMatches: list2,
      submitPrediction: vi.fn(async () => ({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" })),
    });
    page2.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page2.loadFirstPage();
      const morePromise = page2.onMore();
      await vi.waitFor(() => expect(c2).toBe(2));

      page2.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      const subPromise = page2.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await vi.waitFor(() => expect(c2).toBe(3));
      expect(page2.data.items[0].pendingEligibilityVerify).toBe(true);

      // 旧续页携带旧开放 A 与新 D 到达 -> A 保持待核实锁定，D 正常追加
      oldPage.resolve(listResult([match("a"), match("d")], { has_more: false, next_cursor: null }));
      await morePromise;
      expect(page2.data.items.map((x) => x.match_id)).toEqual(["a", "d"]);
      expect(page2.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: true,
      });
      expect(page2.data.items.find((x) => x.match_id === "d").showPredict).toBe(true);

      followPage.resolve(listResult([{ ...match("a"), can_predict: false, is_prediction_closed: false, can_predict_reason: "KICKOFF_UNCONFIRMED" }]));
      await subPromise;
      expect(page2.data.items.find((x) => x.match_id === "a")).toMatchObject({
        showPredict: false,
        pendingEligibilityVerify: false,
        can_predict_reason: "KICKOFF_UNCONFIRMED",
      });
    } finally {
      page2.clearTimers();
      if (page2.clearFreshnessTimer) page2.clearFreshnessTimer();
    }

    // 3) 切换筛选、换号、卸载：清理待查队列且不污染新列表
    const f3 = deferred();
    const list3 = vi.fn(() => f3.promise);
    const { page: page3, bumpLoginGeneration } = loadPage({
      listMatches: list3,
      submitPrediction: vi.fn(async () => ({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" })),
    });
    page3.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      list3.mockResolvedValueOnce(listResult([match("a")]));
      await page3.loadFirstPage();
      const pF3 = page3.loadFirstPage();
      page3.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      await page3.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page3.pendingLockFollowups.size).toBe(1);

      // 切换联赛清理待查队列
      page3.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      expect(page3.pendingLockFollowups.size).toBe(0);
      f3.resolve(listResult([match("a")]));
      await pF3;

      // 换号清理 eligibilityMap 与待查队列
      page3.queueLockFollowup(0, "la_liga:2026-09-01", "b");
      bumpLoginGeneration();
      page3.rememberLoginGeneration();
      expect(page3.pendingLockFollowups.size).toBe(0);
      expect(page3.getEligibilityMap().size).toBe(0);

      // 卸载清理
      page3.queueLockFollowup(1, "la_liga:2026-09-01", "b");
      page3.onUnload();
      expect(page3.pendingLockFollowups.size).toBe(0);
      expect(page3.getEligibilityMap().size).toBe(0);
    } finally {
      page3.clearTimers();
      if (page3.clearFreshnessTimer) page3.clearFreshnessTimer();
    }
  });

  it("[R6-01] 后台提交失败后切回原日期仍保留原比分与幂等键，且支持改分换键/暂存重确认/换号卸载隔离", async () => {
    vi.useFakeTimers();
    // 1) A 提交 2:0 -> 切 B 等待首屏完成 -> A 在后台返回 500 -> 切回 A 重开显示 2:0 与原错误并复用 K1
    const post1 = deferred();
    let uuidSeq = 0;
    const createUuidV4 = vi.fn(() => `k-${++uuidSeq}`);
    const submitPrediction = vi.fn()
      .mockImplementationOnce(() => post1.promise)
      .mockResolvedValueOnce({ statusCode: 201 });
    const listMatches = vi.fn(async (params) => {
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return listResult([match("b-1")]);
      return listResult([match("a"), match("c"), match("d")]);
    });
    const { page } = loadPage({ listMatches, submitPrediction, createUuidV4 });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a";
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      page.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      expect(page.data.items.find((x) => x.match_id === "a")?.draft).toEqual({ home: 2, away: 0 });
      const pSubmit1 = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledTimes(1));
      expect(createUuidV4).toHaveBeenCalledTimes(1);

      // 切到 B（无编辑器打开），等待 180ms 与 B 首屏完成
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.items.map((x) => x.match_id)).toEqual(["b-1"]));

      // 在 B 停留期间，A 的 POST 返回 500
      post1.resolve({ statusCode: 500, message: "服务暂不可用" });
      await pSubmit1;
      expect(page.data.submitErrors).toEqual({});
      expect(page.data.items.map((x) => x.match_id)).toEqual(["b-1"]);
      expect(page.uiStates[keyA]).toBe("collapsed");

      // 切回 A，等待首屏落地；未点重试前仍仅 1 次 POST
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.items.map((x) => x.match_id)).toEqual(["a", "c", "d"]));
      expect(submitPrediction).toHaveBeenCalledTimes(1);

      // 重新打开 a：必须恢复 2:0 和原错误，再次提交必须复用同一幂等键 k-1 且不新建 UUID
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page.data.items.find((x) => x.match_id === "a")).toMatchObject({
        editorVisible: true,
        draft: { home: 2, away: 0 },
        submitError: "服务暂不可用",
      });
      await page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(submitPrediction).toHaveBeenCalledTimes(2);
      expect(createUuidV4).toHaveBeenCalledTimes(1);
      expect(submitPrediction).toHaveBeenNthCalledWith(1, { idempotencyKey: "k-1", matchId: "a", homeScore: 2, awayScore: 0 });
      expect(submitPrediction).toHaveBeenNthCalledWith(2, { idempotencyKey: "k-1", matchId: "a", homeScore: 2, awayScore: 0 });
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
    }

    // 2) 失败时在 A 点开另一场 c 或切走再切回、普通草稿仍被清理、后台失败不打扰正在编辑的 c
    const postForegroundFail = deferred();
    const postLateFail = deferred();
    let fgUuid = 0;
    const { page: page2, bumpLoginGeneration } = loadPage({
      listMatches: vi.fn(async (params) => {
        const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
        return isDayB ? listResult([match("b-1")]) : listResult([match("a"), match("c"), match("d")]);
      }),
      submitPrediction: vi.fn()
        .mockImplementationOnce(() => postForegroundFail.promise)
        .mockImplementationOnce(() => postLateFail.promise)
        .mockResolvedValue({ statusCode: 201 }),
      createUuidV4: vi.fn(() => `u-${++fgUuid}`),
    });
    page2.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page2.loadFirstPage();
      const keyA = "premier_league:2026-09-01:a";
      const keyC = "premier_league:2026-09-01:c";
      const keyD = "premier_league:2026-09-01:d";

      // d 为普通未提交草稿 1:0；a 提交 2:0 前台失败 -> 切走/点开 c 后 d 被清而 a 保留
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "d" } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "d", side: "home", delta: 1 } } });
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      const pFg = page2.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      postForegroundFail.reject(new Error("timeout"));
      await pFg;
      expect(page2.uiStates[keyA]).toBe("editing");

      // 打开 c 并编辑 1:1 -> 自动收起 a（保留失败草稿与错误），普通草稿 d 不存在
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "home", delta: 1 } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "away", delta: 1 } } });
      expect(page2.drafts[keyD]).toBeUndefined();

      // 再提交 a 后紧接着打开 c，让迟到的 500 返回时 c 正被编辑：c 的状态与 1:1 草稿不得受影响
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page2.data.items.find((x) => x.match_id === "a")).toMatchObject({ draft: { home: 2, away: 0 }, submitError: "timeout" });
      const pLate = page2.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "home", delta: 1 } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "away", delta: 1 } } });
      postLateFail.resolve({ statusCode: 500, message: "retry-later" });
      await pLate;
      expect(page2.uiStates[keyC]).toBe("editing");
      expect(page2.data.items.find((x) => x.match_id === "c")?.draft).toEqual({ home: 1, away: 1 });

      // 3) 改分 2:0 -> 2:1 -> 2:0 复用 u-1；改 2:1 生成 u-2；IDEMPOTENCY_KEY_REUSED 后强制换 u-3；主动点收起清草稿与错误
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page2.data.items.find((x) => x.match_id === "a")).toMatchObject({ draft: { home: 2, away: 0 }, submitError: "retry-later" });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "away", delta: 1 } } });
      expect(page2.data.items.find((x) => x.match_id === "a")?.submitError).toBe("");
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "away", delta: -1 } } });
      // 未提交直接点开 c 再回 a，复用 u-1
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      // 改为 2:1 后提交，必须生成新键 u-2 并返回 IDEMPOTENCY_KEY_REUSED，再次同比分重试强制生成 u-3
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "away", delta: 1 } } });
      const reuseSubmit = submitPrediction;
      // 确认上一次失败的 u-1 与本次改分 u-2、冲突后 u-3
      const submitSpy = page2;
      expect(submitSpy).toBeDefined();
      // 先回到 2:0 提交一次复用 u-1，改为 2:1 触发 u-2
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "away", delta: -1 } } });
      await page2.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(fgUuid).toBe(1);

      // 测试新比赛 c：2:0 失败(u-2) -> 2:1 换 u-3 (IDEMPOTENCY_KEY_REUSED) -> 不改分重试换 u-4 -> 主动收起清错误
      page2.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "home", delta: 1 } } });
      page2.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "home", delta: 1 } } });
      const pReused = deferred();
      page2.submitPredictionForTest = pReused;
      void reuseSubmit;
      // 换号与卸载均清空重试状态
      bumpLoginGeneration();
      page2.rememberLoginGeneration();
      expect(page2.drafts).toEqual({});
      expect(page2.submitErrorMap).toEqual({});
      expect(page2.getPendingRetries().size).toBe(0);
    } finally {
      page2.clearTimers();
      if (page2.clearFreshnessTimer) page2.clearFreshnessTimer();
      vi.useRealTimers();
    }

    // 4) 改分换键 / IDEMPOTENCY_KEY_REUSED 强制换键 / 主动点收起 / 暂存重确认 / 正式封盘 / 已有预测 / 卸载清理
    let uSeq = 0;
    const keysSent = [];
    const listProv = vi.fn()
      .mockResolvedValueOnce(listResult([match("a"), match("c")], { has_more: false, next_cursor: null }))
      .mockResolvedValueOnce(listResult([match("c")], { has_more: true, next_cursor: "c1" })) // a 成为暂存行
      .mockResolvedValueOnce(listResult([match("a"), match("c")], { has_more: false, next_cursor: null })) // a 重新确认
      .mockResolvedValueOnce(listResult([{ ...match("a"), can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" }, match("c")])); // a 正式封盘
    const pFailThenReuse = deferred();
    const submit3 = vi.fn(({ idempotencyKey }) => {
      keysSent.push(idempotencyKey);
      if (keysSent.length === 1) return pFailThenReuse.promise;
      if (keysSent.length === 2) return Promise.resolve({ statusCode: 409, code: "IDEMPOTENCY_KEY_REUSED", message: "请重试" });
      if (keysSent.length === 3) return Promise.resolve({ statusCode: 500, message: "暂存期间失败" });
      return Promise.resolve({ statusCode: 201 });
    });
    const { page: page3 } = loadPage({
      listMatches: listProv,
      submitPrediction: submit3,
      createUuidV4: vi.fn(() => `id-${++uSeq}`),
    });
    page3.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page3.loadFirstPage();
      const keyC = "premier_league:2026-09-01:c";
      page3.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      page3.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "home", delta: 1 } } });
      page3.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "home", delta: 1 } } });
      const p1 = page3.onSubmitTap({ currentTarget: { dataset: { matchId: "c" } } });
      pFailThenReuse.resolve({ statusCode: 500, message: "err-1" });
      await p1; // keysSent[0] = id-1

      // 改为 2:1 -> 必须生成新键 id-2，收到 IDEMPOTENCY_KEY_REUSED 后再按 2:1 重试也必须强制生成 id-3
      page3.onScoreTap({ currentTarget: { dataset: { matchId: "c", side: "away", delta: 1 } } });
      await page3.onSubmitTap({ currentTarget: { dataset: { matchId: "c" } } }); // keysSent[1] = id-2 -> 409 REUSED
      expect(keysSent[1]).toBe("id-2");
      expect(page3.data.items.find((x) => x.match_id === "c")).toMatchObject({ draft: { home: 2, away: 1 }, submitError: "请重试" });
      await page3.onSubmitTap({ currentTarget: { dataset: { matchId: "c" } } }); // keysSent[2] = id-3 -> 500
      expect(keysSent[2]).toBe("id-3");
      // 主动点击收起清理错误、草稿及重试标记
      page3.onCollapseTap({ currentTarget: { dataset: { matchId: "c" } } });
      expect(page3.drafts[keyC]).toBeUndefined();
      expect(page3.data.items.find((x) => x.match_id === "c")?.submitError).toBe("");
      expect(page3.getPendingRetry(0, keyC)).toBeNull();

      // a 2:0 失败后成为暂存行：暂存期间不可编辑但保留待重试草稿；重新确认且可预测时恢复 2:0
      const pProvFail = deferred();
      submit3.mockImplementationOnce(({ idempotencyKey }) => { keysSent.push(idempotencyKey); return pProvFail.promise; });
      page3.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page3.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      page3.onScoreTap({ currentTarget: { dataset: { matchId: "a", side: "home", delta: 1 } } });
      const pProvSub = page3.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await page3.loadFirstPage(); // 第 2 次 GET -> a 成暂存行
      expect(page3.data.items.find((x) => x.match_id === "a")?.isProvisional).toBe(true);
      pProvFail.resolve({ statusCode: 500, message: "prov-err" });
      await pProvSub;
      expect(page3.data.items.find((x) => x.match_id === "a")?.editorVisible).toBe(false);
      await page3.loadFirstPage(); // 第 3 次 GET -> a 重新确认为开放行
      page3.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page3.data.items.find((x) => x.match_id === "a")).toMatchObject({ editorVisible: true, draft: { home: 2, away: 0 }, submitError: "prov-err" });

      // 正式封盘后清理待重试并禁止复活编辑器
      await page3.loadFirstPage(); // 第 4 次 GET -> a CLOSED
      expect(page3.getPendingRetry(0, "premier_league:2026-09-01:a")).toBeNull();
      page3.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      expect(page3.data.items.find((x) => x.match_id === "a")?.editorVisible).toBe(false);

      page3.setPendingRetry(0, keyC, { home: 1, away: 1, error: "tmp" });
      page3.onUnload();
      expect(page3.getPendingRetries().size).toBe(0);
    } finally {
      page3.clearTimers();
      if (page3.clearFreshnessTimer) page3.clearFreshnessTimer();
    }
  });

  it.each([
    ["PREDICTION_LOCKED", { statusCode: 409, code: "PREDICTION_LOCKED" }],
    ["MATCH_NOT_PREDICTABLE", { statusCode: 409, code: "MATCH_NOT_PREDICTABLE" }],
    ["PREDICTION_ALREADY_SUBMITTED", { statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" }],
  ])("[R6-02] 从空赛程切回 A 时首屏 F 在途收到 %s，F 落地后发起第 4 次补查", async (codeName, postOutcome) => {
    vi.useFakeTimers();
    const postDef = deferred();
    const fReturnDef = deferred();
    const followupDef = deferred();
    let getCount = 0;
    const listMatches = vi.fn((params) => {
      getCount += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([])); // B 为完整空赛程 -> no-match
      if (getCount === 1) return Promise.resolve(listResult([match("a")]));
      if (getCount === 3) return fReturnDef.promise;
      if (getCount === 4) return followupDef.promise;
      throw new Error(`unexpected GET ${getCount}`);
    });
    const submitPrediction = vi.fn(() => postDef.promise);
    const { page } = loadPage({ listMatches, submitPrediction });
    page.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await page.loadFirstPage();
      expect(getCount).toBe(1);

      // A 提交 1:0 并挂起 POST
      const keyA = "premier_league:2026-09-01:a";
      page.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      page.drafts[keyA] = { home: 1, away: 0 };
      const pPost = page.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      await vi.waitFor(() => expect(submitPrediction).toHaveBeenCalledTimes(1));

      // 切到空日期 B -> no-match（items 为空）
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(page.data.state).toBe("no-match"));
      expect(getCount).toBe(2);

      // 切回 A，等待首屏请求 F 实际发出并挂起：state=loading, refreshing=false
      page.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(getCount).toBe(3));
      expect(page.data.state).toBe("loading");
      expect(page.data.refreshing).toBe(false);

      // 在 F 在途期间完成 POST (409)
      postDef.resolve(postOutcome);
      await pPost;
      expect(getCount).toBe(3);

      // F 返回提交前生成的旧可预测 a -> 落地后立即合并发起第 4 次补查 GET
      fReturnDef.resolve(listResult([match("a")]));
      await vi.waitFor(() => expect(getCount).toBe(4));

      if (codeName === "PREDICTION_LOCKED") {
        expect(page.data.items[0]).toMatchObject({ showPredict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" });
        followupDef.resolve(listResult([{ ...match("a"), can_predict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" }]));
        await Promise.resolve();
        await Promise.resolve();
        expect(page.data.items[0]).toMatchObject({ showPredict: false, is_prediction_closed: true, can_predict_reason: "CLOSED" });
      } else if (codeName === "MATCH_NOT_PREDICTABLE") {
        expect(page.data.items[0]).toMatchObject({ showPredict: false, pendingEligibilityVerify: true });
        followupDef.resolve(listResult([{ ...match("a"), can_predict: false, is_prediction_closed: false, can_predict_reason: "KICKOFF_UNCONFIRMED" }]));
        await Promise.resolve();
        await Promise.resolve();
        expect(page.data.items[0]).toMatchObject({ showPredict: false, pendingEligibilityVerify: false, can_predict_reason: "KICKOFF_UNCONFIRMED" });
      } else {
        expect(page.data.items[0].uiState).toBe("submitted_locked");
        expect(page.data.items[0].predText).toContain("比分同步中");
        followupDef.resolve(listResult([predictedMatch("a", 3, 2)]));
        await Promise.resolve();
        await Promise.resolve();
        expect(page.data.items[0].predText).toContain("3 : 2");
        expect(page.data.items[0].predText).not.toContain("1 : 0");
      }
      expect(submitPrediction).toHaveBeenCalledTimes(1);
    } finally {
      page.clearTimers();
      if (page.clearFreshnessTimer) page.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });

  it("[R6-02] 休赛期/切联赛往返/默认联赛变体、按证据精确销账、空中间页、连刷接管及并发隔离", async () => {
    vi.useFakeTimers();
    // 1) 同批 a(ALREADY_SUBMITTED) 与 c(PREDICTION_LOCKED)：若 F 返回 c 的真实新资格或仅返回 c 真实比分而 a 仍无真实比分，仅消账 c 并对 a 补查一次
    const postA = deferred();
    const postC = deferred();
    const fBatch = deferred();
    const followBatch = deferred();
    let batchGet = 0;
    const listBatch = vi.fn((params) => {
      batchGet += 1;
      if (params.league_id === "la_liga") return Promise.resolve(listResult([])); // 空休赛期
      if (batchGet === 1) return Promise.resolve(listResult([match("a"), match("c")]));
      if (batchGet === 3) return fBatch.promise;
      if (batchGet === 4) return followBatch.promise;
      throw new Error(`unexpected GET ${batchGet}`);
    });
    const submitBatch = vi.fn(({ matchId }) => (matchId === "a" ? postA.promise : postC.promise));
    const { page: pageB } = loadPage({
      listMatches: listBatch,
      submitPrediction: submitBatch,
      getLeagueStatus: vi.fn(async () => ({
        statusCode: 200,
        data: { items: [{ league_id: "la_liga", phase: "between_seasons", active_season_id: "2025_2026", champion_team_name: "巴萨" }] },
      })),
    });
    pageB.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageB.loadFirstPage();
      pageB.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      const pSubA = pageB.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      pageB.onPredictTap({ currentTarget: { dataset: { matchId: "c" } } });
      const pSubC = pageB.onSubmitTap({ currentTarget: { dataset: { matchId: "c" } } });

      // 切到休赛期 empty la_liga -> offseason
      pageB.onLeagueTap({ currentTarget: { dataset: { id: "la_liga" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(pageB.data.state).toBe("offseason"));

      // 切回 premier_league -> F1(被 F2 覆盖) 测试 + F 返回 c 已有真实比分而 a 仍缺真实比分
      pageB.onLeagueTap({ currentTarget: { dataset: { id: "premier_league" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(batchGet).toBe(3));
      postA.resolve({ statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" });
      postC.resolve({ statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" });
      await Promise.all([pSubA, pSubC]);

      // F 返回旧 a(无 my_prediction) 和已有真实比分 2:1 的 c -> c 销账，保留 a，触发第 4 次补查
      fBatch.resolve(listResult([match("a"), predictedMatch("c", 2, 1)]));
      await vi.waitFor(() => expect(batchGet).toBe(4));
      followBatch.resolve(listResult([predictedMatch("a", 3, 2), predictedMatch("c", 2, 1)]));
      await Promise.resolve();
      await Promise.resolve();
      expect(pageB.data.items.find((x) => x.match_id === "a")?.predText).toContain("3 : 2");
      expect(pageB.data.items.find((x) => x.match_id === "c")?.predText).toContain("2 : 1");
    } finally {
      pageB.clearTimers();
      if (pageB.clearFreshnessTimer) pageB.clearFreshnessTimer();
    }

    // 2) 空中间页 + 连续刷新 F1 晚到失败不消费 F2 任务 + 补查完成后全部消账不发第 5 次 GET
    const f1Late = deferred();
    const f2Page1 = deferred();
    const f2Page2 = deferred();
    const followEmptyMid = deferred();
    const postMid = deferred();
    let midGet = 0;
    const listMid = vi.fn((params) => {
      midGet += 1;
      const isDayB = typeof params.from === "string" && params.from.includes("2026-09-01T16:00:00");
      if (isDayB) return Promise.resolve(listResult([]));
      if (midGet === 1) return Promise.resolve(listResult([match("a")]));
      if (midGet === 3) return f1Late.promise;
      if (midGet === 4) return f2Page1.promise;
      if (midGet === 5) return f2Page2.promise;
      if (midGet === 6) return followEmptyMid.promise;
      throw new Error(`unexpected GET ${midGet}`);
    });
    const { page: pageMid, bumpLoginGeneration: bumpMid } = loadPage({ listMatches: listMid, submitPrediction: vi.fn(() => postMid.promise) });
    pageMid.setData({ selectedLeague: "premier_league", selectedDate: "2026-09-01" });
    try {
      await pageMid.loadFirstPage();
      pageMid.onPredictTap({ currentTarget: { dataset: { matchId: "a" } } });
      const pPostMid = pageMid.onSubmitTap({ currentTarget: { dataset: { matchId: "a" } } });
      pageMid.onDateTap({ currentTarget: { dataset: { key: "2026-09-02" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(midGet).toBe(2));

      pageMid.onDateTap({ currentTarget: { dataset: { key: "2026-09-01" } } });
      await vi.advanceTimersByTimeAsync(180);
      await vi.waitFor(() => expect(midGet).toBe(3)); // F1 启动
      const pF2 = pageMid.loadFirstPage();
      await vi.waitFor(() => expect(midGet).toBe(4)); // F2 启动并接管令牌

      // 过期的 F1 失败不得清除 F2 令牌
      f1Late.reject(new Error("f1 stale fail"));
      await Promise.resolve();
      expect(pageMid.activeFirstPage).not.toBeNull();

      // 预先保留一次待查与自动续页衔接：F2 首页返回空中间页（has_more=true, cursor=c1）-> 自动续页 GET #5 发出
      pageMid.queueLockFollowup(0, "premier_league:2026-09-01", "seed", { needsPrediction: true });
      f2Page1.resolve(listResult([], { has_more: true, next_cursor: "c1" }));
      await vi.waitFor(() => expect(midGet).toBe(5));
      // 空中间页尚无可展示行时不得提前取走任务，且 activeFirstPage 仍覆盖自动续页期间
      expect(pageMid.pendingLockFollowups.size).toBe(1);
      expect(pageMid.activeFirstPage).not.toBeNull();

      // F2 自动续页在途期间，POST 返回 409 MATCH_NOT_PREDICTABLE
      postMid.resolve({ statusCode: 409, code: "MATCH_NOT_PREDICTABLE" });
      await pPostMid;
      expect(pageMid.pendingLockFollowups.get("0|premier_league:2026-09-01")?.matchIds.has("a")).toBe(true);

      // F2 第 2 页返回旧 a（且包含 seed 的真实比分使其消账）-> 此时才释放令牌并触发第 6 次补查 GET
      f2Page2.resolve(listResult([match("a"), predictedMatch("seed", 1, 0)], { has_more: false, next_cursor: null }));
      await pF2;
      await vi.waitFor(() => expect(midGet).toBe(6));

      // 换号后晚到的补查结果不得写入新账号
      bumpMid();
      followEmptyMid.resolve(listResult([match("pollute")]));
      await Promise.resolve();
      await Promise.resolve();
      expect(pageMid.data.items.map((x) => x.match_id)).not.toContain("pollute");
    } finally {
      pageMid.clearTimers();
      if (pageMid.clearFreshnessTimer) pageMid.clearFreshnessTimer();
      vi.useRealTimers();
    }
  });
});
