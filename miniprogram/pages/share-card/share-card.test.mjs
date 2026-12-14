import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PAGE_JS = join(HERE, "share-card.js");
const cloudDiagnostics = await import("../../services/cloud-diagnostics.js");

const SHARER_ID = "11111111-2222-3333-4444-555555555555";
const SELF_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const originals = {
  Page: Object.getOwnPropertyDescriptor(globalThis, "Page"),
  wx: Object.getOwnPropertyDescriptor(globalThis, "wx"),
  getCurrentPages: Object.getOwnPropertyDescriptor(globalThis, "getCurrentPages"),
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
  if (!config) throw new Error("share-card.js 未调用 Page()");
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

const AUTH_SESSION_STORAGE_KEY = "auth_session";
const ACTIVE_SESSION = {
  access_token: "opaque-token",
  expires_at: "2099-01-01T00:00:00.000Z",
};

function installWxStub({ stored, pages, transport = "http" } = {}) {
  const navs = [];
  const shareMenus = [];
  const store = new Map(Object.entries(stored || {}));
  const writes = [];
  const requests = [];
  setGlobal("wx", {
    request(options) {
      requests.push({ kind: "http", options });
    },
    cloud: {
      callFunction(options) {
        requests.push({ kind: "cloud", options });
      },
    },
    getAccountInfoSync() {
      return { miniProgram: { envVersion: "develop" } };
    },
    redirectTo(options) {
      navs.push(["redirectTo", options && options.url]);
      if (options && typeof options.success === "function") options.success();
    },
    navigateTo(options) {
      navs.push(["navigateTo", options && options.url]);
      if (options && typeof options.success === "function") options.success();
    },
    navigateBack(options) {
      navs.push(["navigateBack", options && options.delta]);
    },
    hideShareMenu(options) {
      shareMenus.push(["hideShareMenu", options && options.menus]);
    },
    showShareMenu(options) {
      shareMenus.push(["showShareMenu", options && options.menus]);
    },
    getStorageSync(key) {
      return store.get(key);
    },
    setStorageSync(key, value) {
      writes.push([key, value]);
      store.set(key, value);
    },
    removeStorageSync(key) {
      store.delete(key);
    },
  });
  setGlobal("getCurrentPages", () => pages || []);
  return { navs, store, writes, requests, shareMenus, transport };
}

function loadUtil(relativePath, requireShim) {
  return loadCommonJs(join(ROOT, "utils", relativePath), requireShim);
}

function shareCardData(overrides = {}) {
  return {
    user_id: SELF_ID,
    display_name: "Sky",
    favorite_team_id: null,
    season_level: 3,
    league_id: "premier_league",
    season_id: "2026_2027",
    season_label: "2026/2027",
    round_id: "12",
    round_predictions: 8,
    round_wdl_hits: 5,
    round_exact_hits: 2,
    round_score: 21,
    career_points: 180,
    level_season_id: "2026_2027",
    generated_at: "2026-11-15T15:00:00.000Z",
    pending_predictions: 0,
    share_token: "share-token-v1-default",
    matches: [],
    ...overrides,
  };
}

function loadPage({
  getMyShareCard,
  getShareCardForUser,
  getMyProfile,
  listTeams,
  teamsRemote,
  stored,
  pages,
  transport = "http",
  authService,
} = {}) {
  const wxStub = installWxStub({ stored, pages });
  const authStub = authService || { getLoginGeneration: () => 0 };
  const getMyShareCardFn = getMyShareCard || vi.fn(async () => ({
    statusCode: 200,
    data: shareCardData(),
  }));
  const getShareCardForUserFn = getShareCardForUser || vi.fn(async () => ({
    statusCode: 200,
    data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer" }),
  }));
  const listTeamsFn = listTeams || vi.fn(async () => ({
    statusCode: 200,
    data: { items: [] },
  }));
  const teamsService = loadCommonJs(join(ROOT, "services", "teams.js"), (id) => {
    if (id === "./api.js") {
      return {
        request: (options) => listTeamsFn(options),
      };
    }
    throw new Error(`Unexpected require: ${id}`);
  });
  if (typeof teamsRemote === "function") {
    teamsService.resolveFavoriteTeamRemote = teamsRemote;
  }
  const matchPresentation = loadUtil("match-presentation.js", () => {
    throw new Error("match-presentation has no dependencies");
  });
  const teamRegistry = loadUtil("team-registry.js", () => {
    throw new Error("team-registry has no dependencies");
  });
  const logoRegistry = loadUtil("logo-registry.js", (id) => {
    if (id === "./team-registry.js") return teamRegistry;
    throw new Error(`Unexpected require: ${id}`);
  });
  const teamPresentation = loadUtil("team-presentation.js", (id) => {
    if (id === "./team-registry.js") return teamRegistry;
    if (id === "./logo-registry.js") return logoRegistry;
    throw new Error(`Unexpected require: ${id}`);
  });
  const authStorage = loadUtil("auth-storage.js", () => {
    throw new Error("auth-storage has no dependencies");
  });
  const roundIdUtil = loadUtil("round-id.js", () => {
    throw new Error("round-id has no dependencies");
  });
  const config = capturePageConfig((id) => {
    if (id === "../../config.js") return { transport };
    if (id === "../../services/share-card.js") {
      return { getMyShareCard: getMyShareCardFn, getShareCardForUser: getShareCardForUserFn };
    }
    if (id === "../../services/profile.js" && getMyProfile) {
      return { getMyProfile };
    }
    if (id === "../../services/teams.js") return teamsService;
    if (id === "../../utils/match-presentation.js") return matchPresentation;
    if (id === "../../utils/team-presentation.js") return teamPresentation;
    if (id === "../../utils/team-registry.js") return teamRegistry;
    if (id === "../../utils/logo-registry.js") return logoRegistry;
    if (id === "../../utils/auth-storage.js") return authStorage;
    if (id === "../../utils/round-id.js") return roundIdUtil;
    if (id === "../../services/auth.js") return authStub;
    throw new Error(`Unexpected require: ${id}`);
  });
  return {
    page: instantiate(config),
    getMyShareCard: getMyShareCardFn,
    getShareCardForUser: getShareCardForUserFn,
    listTeams: listTeamsFn,
    teamsService,
    ...wxStub,
  };
}

const QUERY = {
  league_id: "premier_league",
  season_id: "2026_2027",
  round_id: "12",
};

describe("share-card page", () => {
  it("preview mode onLoad calls getMyShareCard and not getShareCardForUser", async () => {
    const { page, getMyShareCard, getShareCardForUser } = loadPage();
    await page.onLoad({ ...QUERY });
    expect(page.data.mode).toBe("preview");
    expect(page.data.sharerId).toBeNull();
    expect(getMyShareCard).toHaveBeenCalledTimes(1);
    expect(getMyShareCard).toHaveBeenCalledWith({
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "12",
    });
    expect(getShareCardForUser).toHaveBeenCalledTimes(0);
  });

  it("receiver mode onLoad calls getShareCardForUser with the sharer id and not getMyShareCard", async () => {
    const { page, getMyShareCard, getShareCardForUser } = loadPage();
    await page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(page.data.mode).toBe("receiver");
    expect(page.data.sharerId).toBe(SHARER_ID);
    expect(getShareCardForUser).toHaveBeenCalledTimes(1);
    expect(getShareCardForUser).toHaveBeenCalledWith(SHARER_ID, {
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "12",
    });
    expect(getMyShareCard).toHaveBeenCalledTimes(0);
  });

  it("maps a 200 response onto card state fields", async () => {
    const { page } = loadPage();
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("card");
    expect(page.data.card.settledCount).toBe(8);
    expect(page.data.card.roundScore).toBe(21);
    expect(page.data.card.displayName).toBe("Sky");
  });

  it("switches summary and title by settledCount > 3 vs <= 3 and removes pendingCount copy", async () => {
    const wxml = readFileSync(join(HERE, "share-card.wxml"), "utf8");
    expect(wxml).toContain("/assets/images/baseline-pitch.webp");
    expect(wxml).not.toContain("home-pitch-bg.webp");
    expect(wxml).not.toContain("pendingCount");
    expect(wxml).not.toContain("没有结算");
    expect(wxml).not.toContain("filter-row");
    expect(wxml).not.toContain("now-tag");
    expect(wxml).not.toContain("点击未开赛场次一键跟单");
    expect(wxml).not.toContain("page-subtitle");
    expect(wxml).toContain("poster-top");
    expect(wxml).toContain("match-row");
    expect(wxml).toContain("{{card.careerPoints}}");
    const fullSummaryBlock = wxml.match(/<block wx:if="\{\{card\.showFullSummary\}\}">[\s\S]*?<\/block>/);
    expect(fullSummaryBlock).not.toBeNull();
    expect(fullSummaryBlock[0]).not.toContain("careerPoints");

    const getMyShareCard = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: shareCardData({ round_predictions: 3, round_score: 12, career_points: 180 }),
      })
      .mockResolvedValueOnce({
        statusCode: 200,
        data: shareCardData({ round_predictions: 4, round_score: 15, career_points: 195 }),
      });
    const { page } = loadPage({ getMyShareCard });

    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("card");
    expect(page.data.card.settledCount).toBe(3);
    expect(page.data.card.showFullSummary).toBe(false);
    expect(page.data.card.careerPoints).toBe(180);
    expect(page.data.card.cardTitle).toContain("晒预测");
    expect(page.data.card).not.toHaveProperty("pendingCount");
    expect(page.onShareAppMessage().title).toBe("Sky 晒出了英超第12轮预测");
    expect(page.onShareTimeline().title).toBe("Sky 晒出了英超第12轮预测");

    await page.onLoad({ ...QUERY });
    expect(page.data.card.settledCount).toBe(4);
    expect(page.data.card.showFullSummary).toBe(true);
    expect(page.data.card.cardTitle).toContain("战绩");
    expect(page.onShareAppMessage().title).toBe("Sky 英超第12轮战绩：已拿 15 分");
    expect(page.onShareTimeline().title).toBe("Sky 英超第12轮战绩：已拿 15 分");
  });

  it("share path and onShareTimeline keep sharer, season/round, and share_token in receiver mode", async () => {
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "Sharer",
        round_predictions: 6,
        round_score: 21,
        share_token: "signed_tok_6",
      }),
    }));
    const { page, getMyShareCard } = loadPage({ getShareCardForUser });
    await page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "signed_tok_6" });
    expect(getMyShareCard).toHaveBeenCalledTimes(0);
    expect(getShareCardForUser).toHaveBeenCalledWith(SHARER_ID, {
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "12",
      shareToken: "signed_tok_6",
    });

    const share = page.onShareAppMessage();
    expect(share.path).toContain(`user_id=${SHARER_ID}`);
    expect(share.path).toContain("league_id=premier_league");
    expect(share.path).toContain("season_id=2026_2027");
    expect(share.path).toContain("round_id=12");
    expect(share.path).toContain("share_token=signed_tok_6");
    expect(share.path).toMatch(/^\/pages\/share-card\/share-card\?/);
    expect(share.title).toBe("Sharer 英超第12轮战绩：已拿 21 分");
    expect(share.title).not.toMatch(/未结算/);

    const timeline = page.onShareTimeline();
    expect(timeline.title).toBe(share.title);
    expect(timeline.query).toContain(`user_id=${SHARER_ID}`);
    expect(timeline.query).toContain("league_id=premier_league");
    expect(timeline.query).toContain("season_id=2026_2027");
    expect(timeline.query).toContain("round_id=12");
    expect(timeline.query).toContain("share_token=signed_tok_6");
  });

  it("maps 404 ROUND to roundNotFound and clears the card", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 404,
      code: "ROUND",
      message: "round missing",
    }));
    const { page } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("roundNotFound");
    expect(page.data.errorMessage).toBe("这个轮次还没有接入，换个轮次看看");
    expect(page.data.card).toBeNull();
  });

  it("maps 409 USER_DELETED to userUnavailable and clears the card", async () => {
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 409,
      code: "USER_DELETED",
      message: "用户已注销",
    }));
    const { page } = loadPage({ getShareCardForUser });
    await page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("userUnavailable");
    expect(page.data.errorMessage).toBe("该用户暂不可用");
    expect(page.data.card).toBeNull();
  });

  it("maps a non-200 like 500 to failed with card null instead of a zero-score card", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 500,
      code: "INTERNAL",
      message: "boom",
    }));
    const { page } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("failed");
    expect(page.data.errorMessage).toBe("boom");
    expect(page.data.card).toBeNull();
    expect(JSON.stringify(page.data)).not.toMatch(/"roundScore":0/);
    expect(JSON.stringify(page.data)).not.toMatch(/"settledCount":0/);
  });

  it("maps a network failure result to network instead of failed", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 0,
      code: "NETWORK_ERROR",
      message: "网络异常",
    }));
    const { page } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("network");
    expect(page.data.errorMessage).toBe("网络异常，请重试");
    expect(page.data.card).toBeNull();
  });

  it("does not map a server 500 to network", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 500,
      code: "INTERNAL",
      message: "boom",
    }));
    const { page } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("failed");
    expect(page.data.errorKind).not.toBe("network");
    expect(page.data.errorMessage).toBe("boom");
    expect(page.data.card).toBeNull();
  });

  it("maps a thrown service error to network and error state", async () => {
    const getMyShareCard = vi.fn(async () => {
      throw new Error("offline");
    });
    const { page } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("network");
    expect(page.data.errorMessage).toBe("网络异常，请重试");
    expect(page.data.card).toBeNull();
  });

  it("maps preview 401 to unauthorized so the login button condition is true", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
      message: "需要重新登录",
    }));
    const { page } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("unauthorized");
    expect(page.data.errorMessage).toBe("登录后才能查看自己的成绩单");
    expect(page.data.card).toBeNull();
    expect(page.data.errorKind === "unauthorized").toBe(true);
  });

  it("onLoginTap navigates to session with return_to=share-card", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
    }));
    const { page, navs } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    page.onLoginTap();
    expect(navs).toContainEqual(["navigateTo", "/pages/session/session?return_to=share-card"]);
  });

  it("onShow after login retries the card with the same league/season/round", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
    }));
    const { page, getMyShareCard: getMy, store } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    expect(getMy).toHaveBeenCalledTimes(1);
    page.onLoginTap();
    getMy.mockResolvedValueOnce({ statusCode: 200, data: shareCardData() });
    store.set(AUTH_SESSION_STORAGE_KEY, ACTIVE_SESSION);
    await page.onShow();
    expect(getMy).toHaveBeenCalledTimes(2);
    expect(getMy).toHaveBeenLastCalledWith({
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "12",
    });
    expect(page.data.state).toBe("card");
  });

  it("onShow after login without a session does not retry and keeps the error", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
    }));
    const { page, getMyShareCard: getMy } = loadPage({ getMyShareCard });
    await page.onLoad({ ...QUERY });
    page.onLoginTap();
    await page.onShow();
    expect(getMy).toHaveBeenCalledTimes(1);
    expect(page.data.state).toBe("error");
    expect(page.data.errorKind).toBe("unauthorized");
  });

  it("receiver login return still requests the original sharer id", async () => {
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
    }));
    const { page, getMyShareCard, getShareCardForUser: getForUser, store } = loadPage({ getShareCardForUser });
    await page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(getForUser).toHaveBeenCalledTimes(1);
    expect(getMyShareCard).toHaveBeenCalledTimes(0);
    expect(page.data.errorKind).toBe("unauthorized");
    page.onLoginTap();
    getForUser.mockResolvedValueOnce({
      statusCode: 200,
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer" }),
    });
    store.set(AUTH_SESSION_STORAGE_KEY, ACTIVE_SESSION);
    await page.onShow();
    expect(getMyShareCard).toHaveBeenCalledTimes(0);
    expect(getForUser).toHaveBeenCalledTimes(2);
    expect(getForUser).toHaveBeenLastCalledWith(SHARER_ID, {
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "12",
    });
    expect(page.data.mode).toBe("receiver");
    expect(page.data.sharerId).toBe(SHARER_ID);
  });

  it("[CR50-01] stays in picker state without calling listLeagueSeasons when round_id is missing, and enters card state when entered with full params", async () => {
    const source = readFileSync(PAGE_JS, "utf8");
    expect(source).not.toContain("listLeagueSeasons");
    expect(source).not.toContain("league-seasons");

    const { page, getMyShareCard } = loadPage();
    expect(page.loadCatalog).toBeUndefined();
    expect(page.buildPickerState).toBeUndefined();
    expect(page.onLeagueChange).toBeUndefined();
    expect(page.onSeasonChange).toBeUndefined();
    expect(page.onRoundChange).toBeUndefined();
    expect(page.onReselect).toBeUndefined();
    expect(page.onCatalogRetry).toBeUndefined();

    await page.onLoad({ league_id: "premier_league", season_id: "2026_2027" });
    expect(page.data.state).toBe("picker");
    expect(page.data.selectedLeagueId).toBe("premier_league");
    expect(page.data.selectedSeasonId).toBe("2026_2027");
    expect(page.data.selectedRoundId).toBeNull();
    expect(getMyShareCard).toHaveBeenCalledTimes(0);

    await page.onLoad({ league_id: "premier_league", season_id: "2026_2027", round_id: "1" });
    expect(page.data.selectedLeagueId).toBe("premier_league");
    expect(page.data.selectedSeasonId).toBe("2026_2027");
    expect(page.data.selectedRoundId).toBe("01");
    expect(page.data.state).toBe("card");
    expect(getMyShareCard).toHaveBeenCalledTimes(1);
    expect(getMyShareCard).toHaveBeenLastCalledWith({
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "01",
    });
  });

  it("hides the share menu and does not share empty identity params before a card is ready", async () => {
    const { page, shareMenus } = loadPage();
    await page.onLoad({});
    expect(page.data.state).toBe("picker");
    expect(page.data.card).toBeNull();
    expect(shareMenus).toContainEqual(["hideShareMenu", ["shareAppMessage", "shareTimeline"]]);
    const share = page.onShareAppMessage();
    expect(share.path).toBe("/pages/matches/matches");
    expect(share.path).not.toContain("user_id=");
    expect(share.path).not.toContain("league_id=");
  });

  it("shows the share menu and uses loaded card params even if pickers later diverge", async () => {
    const { page, shareMenus } = loadPage();
    await page.onLoad({ ...QUERY });
    expect(page.data.state).toBe("card");
    expect(shareMenus).toContainEqual(["showShareMenu", ["shareAppMessage", "shareTimeline"]]);
    page.setData({
      selectedLeagueId: "la_liga",
      selectedSeasonId: "2025_2026",
      selectedRoundId: "03",
    });
    const share = page.onShareAppMessage();
    expect(share.path).toContain(`user_id=${SELF_ID}`);
    expect(share.path).toContain("league_id=premier_league");
    expect(share.path).toContain("season_id=2026_2027");
    expect(share.path).toContain("round_id=12");
    expect(share.path).not.toContain("league_id=la_liga");
  });

  it("hides the share menu again after a failed load or incomplete params", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 500,
      code: "INTERNAL",
      message: "boom",
    }));
    const failed = loadPage({ getMyShareCard });
    await failed.page.onLoad({ ...QUERY });
    expect(failed.page.data.state).toBe("error");
    expect(failed.shareMenus.at(-1)).toEqual(["hideShareMenu", ["shareAppMessage", "shareTimeline"]]);

    const loaded = loadPage();
    await loaded.page.onLoad({ ...QUERY });
    expect(loaded.shareMenus.at(-1)[0]).toBe("showShareMenu");
    await loaded.page.onLoad({ league_id: "premier_league", season_id: "2026_2027" });
    expect(loaded.page.data.state).toBe("picker");
    expect(loaded.shareMenus.at(-1)).toEqual(["hideShareMenu", ["shareAppMessage", "shareTimeline"]]);
  });

  it("navigates back to my-predictions when that page is already on the stack", () => {
    const { page, navs } = loadPage({
      pages: [
        { route: "pages/my-predictions/my-predictions" },
        { route: "pages/share-card/share-card" },
      ],
    });
    page.onBackToPredictions();
    expect(navs).toContainEqual(["navigateBack", 1]);
    expect(navs.some((entry) => entry[0] === "redirectTo")).toBe(false);
  });

  it("redirects to my-predictions when that page is not on the stack", () => {
    const { page, navs } = loadPage({ pages: [{ route: "pages/share-card/share-card" }] });
    page.onBackToPredictions();
    expect(navs).toContainEqual(["redirectTo", "/pages/my-predictions/my-predictions"]);
    expect(navs.some((entry) => entry[0] === "navigateBack")).toBe(false);
  });

  it("onShow after login in CloudBase transport retries without checking HTTP auth_session", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
    }));
    const { page, getMyShareCard: getMy } = loadPage({ getMyShareCard, transport: "cloud" });
    await page.onLoad({ ...QUERY });
    page.onLoginTap();
    getMy.mockResolvedValueOnce({ statusCode: 200, data: shareCardData() });
    await page.onShow();
    expect(getMy).toHaveBeenCalledTimes(2);
    expect(page.data.state).toBe("card");
  });

  it("[CR50-01] removes the dead reselect button and routes badParams, roundNotFound, and userUnavailable back to my-predictions", async () => {
    const wxml = readFileSync(join(HERE, "share-card.wxml"), "utf8");
    expect(wxml).not.toContain("onReselect");
    expect(wxml).not.toContain("重新选择");
    expect(wxml).toContain("errorKind === 'userUnavailable' || errorKind === 'roundNotFound' || errorKind === 'badParams'");

    const getMyShareCard = vi.fn(async () => ({
      statusCode: 422,
      code: "VALIDATION_ERROR",
      message: "invalid params",
    }));
    const badParamsCase = loadPage({
      getMyShareCard,
      pages: [
        { route: "pages/my-predictions/my-predictions" },
        { route: "pages/share-card/share-card" },
      ],
    });
    await badParamsCase.page.onLoad({ ...QUERY });
    expect(badParamsCase.page.data.state).toBe("error");
    expect(badParamsCase.page.data.errorKind).toBe("badParams");
    badParamsCase.page.onBackToPredictions();
    expect(badParamsCase.navs).toContainEqual(["navigateBack", 1]);
  });

  it("[CR50-01] receiver login round-trip preserves sharerId, shareToken, and selected round context", async () => {
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 401,
      code: "UNAUTHORIZED",
    }));
    const { page, getShareCardForUser: getForUser, store } = loadPage({ getShareCardForUser });
    await page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok-roundtrip" });
    expect(page.data.errorKind).toBe("unauthorized");
    expect(page.data.shareToken).toBe("tok-roundtrip");

    page.onLoginTap();
    getForUser.mockResolvedValueOnce({
      statusCode: 200,
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", share_token: "tok-roundtrip" }),
    });
    store.set(AUTH_SESSION_STORAGE_KEY, ACTIVE_SESSION);
    await page.onShow();

    expect(getForUser).toHaveBeenLastCalledWith(SHARER_ID, {
      leagueId: "premier_league",
      seasonId: "2026_2027",
      roundId: "12",
      shareToken: "tok-roundtrip",
    });
    expect(page.data.state).toBe("card");
    expect(page.data.mode).toBe("receiver");
    expect(page.data.sharerId).toBe(SHARER_ID);
    expect(page.data.shareToken).toBe("tok-roundtrip");
  });

  it("formats generated_at in UTC+8 regardless of device timezone", async () => {
    vi.stubEnv("TZ", "UTC");
    try {
      const { page } = loadPage();
      await page.onLoad({ ...QUERY });
      // 2026-11-15T15:00:00.000Z == 2026-11-15 23:00 UTC+8
      expect(page.data.card.generatedAtText).toBe("2026-11-15 23:00");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("[Q-PLAN-3 / D-S6-01] renders round matches using presentTeam and navigates with prefill only for open scheduled matches", async () => {
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "大神",
        favorite_team_id: "f490a3bf-b29f-42ce-a5bc-3cb67ad2baee",
        round_predictions: 2,
        round_score: 12,
        share_token: "tok-copy-bet",
        matches: [
          {
            match_id: "match-open",
            home_team: { team_id: "t-new", name: "Promoted FC", name_zh: "升班马联", logo_url: "https://cdn.example.com/p.png" },
            away_team: { team_id: "e575463d-244b-461b-9b17-dd49f90adb4c", name: "Chelsea FC", name_zh: "切尔西", logo_url: null },
            kickoff_at: "2026-11-16T19:00:00.000Z",
            match_status: "scheduled",
            settlement_status: "not_ready",
            is_prediction_closed: false,
            pred_home_score: 2,
            pred_away_score: 1,
            regular_home_score: null,
            regular_away_score: null,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          },
          {
            match_id: "match-live",
            home_team: { team_id: "f490a3bf-b29f-42ce-a5bc-3cb67ad2baee", name: "Arsenal FC", name_zh: "阿森纳", logo_url: null },
            away_team: { team_id: "9f2d9c9d-585a-4f7f-9805-59b65775d267", name: "Liverpool FC", name_zh: "利物浦", logo_url: null },
            kickoff_at: "2026-11-15T19:00:00.000Z",
            match_status: "live",
            settlement_status: "not_ready",
            is_prediction_closed: true,
            pred_home_score: 1,
            pred_away_score: 1,
            regular_home_score: 1,
            regular_away_score: 0,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          },
          {
            match_id: "match-settled",
            home_team: { team_id: "f490a3bf-b29f-42ce-a5bc-3cb67ad2baee", name: "Arsenal FC", name_zh: "阿森纳", logo_url: null },
            away_team: { team_id: "e575463d-244b-461b-9b17-dd49f90adb4c", name: "Chelsea FC", name_zh: "切尔西", logo_url: null },
            kickoff_at: "2026-11-14T19:00:00.000Z",
            match_status: "finished",
            settlement_status: "settled",
            is_prediction_closed: true,
            pred_home_score: 3,
            pred_away_score: 0,
            regular_home_score: 3,
            regular_away_score: 0,
            match_score: 12,
            wdl_hit: true,
            exact_hit: true,
          },
          {
            match_id: "match-cancelled",
            home_team: { team_id: "f490a3bf-b29f-42ce-a5bc-3cb67ad2baee", name: "Arsenal FC", name_zh: "阿森纳", logo_url: null },
            away_team: { team_id: "e575463d-244b-461b-9b17-dd49f90adb4c", name: "Chelsea FC", name_zh: "切尔西", logo_url: null },
            kickoff_at: "2026-11-14T15:00:00.000Z",
            match_status: "cancelled",
            settlement_status: "voided",
            is_prediction_closed: true,
            pred_home_score: 0,
            pred_away_score: 0,
            regular_home_score: null,
            regular_away_score: null,
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          },
        ],
      }),
    }));
    const { page, navs } = loadPage({ getShareCardForUser });

    await page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok-copy-bet" });
    expect(page.data.card.favoriteTeamText).toBe("阿森纳");
    expect(page.data.card.hasFavoriteTeam).toBe(true);
    expect(page.data.card.matches).toHaveLength(4);

    const [openItem, liveItem, settledItem, cancelledItem] = page.data.card.matches;
    expect(openItem).toMatchObject({
      matchId: "match-open",
      homeNameZh: "升班马联",
      homeLogo: "https://cdn.example.com/p.png",
      awayNameZh: "切尔西",
      canFollow: true,
      predictionText: "2 : 1",
    });
    expect(openItem.statusText).toContain("未开赛");
    expect(liveItem).toMatchObject({ canFollow: false });
    expect(liveItem.statusText).toContain("进行中");
    expect(settledItem).toMatchObject({ canFollow: false, pointsText: "+12" });
    expect(settledItem.statusText).toContain("精确命中");
    expect(cancelledItem).toMatchObject({ canFollow: false, actualText: "—", pointsText: "不计分" });
    expect(cancelledItem.statusText).toContain("取消");

    page.onFollowTap({
      currentTarget: {
        dataset: {
          matchId: "match-open",
          prefillHome: openItem.predHomeScore,
          prefillAway: openItem.predAwayScore,
        },
      },
    });
    expect(navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-open&prefill_home=2&prefill_away=1",
    ]);

    page.onMatchTap({
      currentTarget: {
        dataset: {
          matchId: "match-settled",
          canFollow: false,
          prefillHome: settledItem.predHomeScore,
          prefillAway: settledItem.predAwayScore,
        },
      },
    });
    expect(navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-settled",
    ]);
  });

  it("[D-S1-03] renders masked deleted-user card cleanly when GET /v1/share-card/{user_id} returns 200", async () => {
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "已注销用户",
        favorite_team_id: null,
        share_token: null,
        round_predictions: 1,
        matches: [],
      }),
    }));
    const { page } = loadPage({ getShareCardForUser });

    await page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(page.data.state).toBe("card");
    expect(page.data.card.displayName).toBe("历史用户");
    expect(page.data.card.isDeleted).toBe(true);
    expect(page.data.card.hasFavoriteTeam).toBe(false);
    expect(page.onShareAppMessage().path).not.toContain("share_token=");
  });

  it("[A-S6-08 + WT-06] first-load 429 offers retry, while a shown card survives a background 429", async () => {
    const wxml = readFileSync(join(HERE, "share-card.wxml"), "utf8");
    expect(wxml).toContain("errorKind === 'network' || errorKind === 'failed' || errorKind === 'rateLimited'");

    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 429,
      code: "RATE_LIMITED",
      message: "请求过于频繁，请稍后再试",
    }));
    const first = loadPage({ getShareCardForUser });
    await first.page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(first.page.data.state).toBe("error");
    expect(first.page.data.errorKind).toBe("rateLimited");
    await first.page.onRetry();
    expect(getShareCardForUser).toHaveBeenCalledTimes(2);

    const shown = loadPage({
      getShareCardForUser: vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: shareCardData({ user_id: SHARER_ID, matches: [] }),
        })
        .mockResolvedValueOnce({ statusCode: 429, code: "RATE_LIMITED", message: "慢一点" }),
    });
    await shown.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    expect(shown.page.data.state).toBe("card");
    await shown.page.onShow();
    await vi.waitFor(() => expect(shown.page.data.state).toBe("card"));
    expect(shown.page.data.card).not.toBeNull();
    expect(shown.page.data.errorKind).toBe("");
  });

  it("[A-S6-04] onShareTimeline returns empty query before card is ready", async () => {
    const { page } = loadPage();
    await page.onLoad({});
    const timeline = page.onShareTimeline();
    expect(timeline.query).toBe("");
    expect(timeline.query).not.toContain("user_id=");
  });

  it("[CR43-06] receiver with empty local cache resolves out-of-bundle favorite team via /v1/teams and caches it", async () => {
    const promotedId = "00000000-0000-4000-8000-000000000999";
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "Sharer",
        favorite_team_id: promotedId,
      }),
    }));
    const listTeams = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          {
            team_id: promotedId,
            league_id: "premier_league",
            name: "Promoted Athletic",
            name_zh: "升班马竞技",
            logo_url: "https://cdn.example.com/promoted-athletic.png",
          },
        ],
      },
    }));
    const { page, store, listTeams: requestSpy } = loadPage({
      getShareCardForUser,
      listTeams,
      stored: {},
    });

    await page.onLoad({ user_id: SHARER_ID, ...QUERY });

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy).toHaveBeenCalledWith({ method: "GET", path: "/v1/teams", auth: "optional" });
    expect(page.data.state).toBe("card");
    expect(page.data.card.favoriteTeamId).toBe(promotedId);
    expect(page.data.card.favoriteTeamText).toBe("升班马竞技");
    expect(page.data.card.favoriteTeamLogo).toBe("https://cdn.example.com/promoted-athletic.png");
    expect(store.get(`team_name:${promotedId}`)).toBe("升班马竞技");
    expect(store.get(`team_logo:${promotedId}`)).toBe("https://cdn.example.com/promoted-athletic.png");
  });

  it("[CR43-06] guards against late /v1/teams responses after round switch or page unload and falls back cleanly on error", async () => {
    const promotedId = "00000000-0000-4000-8000-000000000777";
    let finishTeams;
    const listTeams = vi.fn(() => new Promise((resolve) => {
      finishTeams = resolve;
    }));
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "Sharer",
        favorite_team_id: promotedId,
      }),
    }));
    const { page } = loadPage({ getShareCardForUser, listTeams, stored: {} });

    const setDataSpy = vi.spyOn(page, "setData");
    const pendingLoad = page.onLoad({ user_id: SHARER_ID, ...QUERY });
    // Flush microtasks so share card renders immediately while /v1/teams is still in flight
    await Promise.resolve();
    await Promise.resolve();
    expect(page.data.state).toBe("card");
    expect(page.data.card.favoriteTeamText).toBe("已选择球队");

    // Unload before /v1/teams returns -> stale callback must not call setData
    const callsBeforeUnload = setDataSpy.mock.calls.length;
    page.onUnload();
    finishTeams({
      statusCode: 200,
      data: {
        items: [
          {
            team_id: promotedId,
            league_id: "premier_league",
            name: "Promoted FC",
            name_zh: "迟到升班马",
            logo_url: "https://cdn.example.com/late.png",
          },
        ],
      },
    });
    await pendingLoad;
    expect(setDataSpy.mock.calls.length).toBe(callsBeforeUnload);

    // Failure of /v1/teams must keep the share card rendered with fallback text/placeholder
    const failedTeams = vi.fn(async () => ({ statusCode: 500, code: "INTERNAL" }));
    const fallbackCase = loadPage({ getShareCardForUser, listTeams: failedTeams, stored: {} });
    await fallbackCase.page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(fallbackCase.page.data.state).toBe("card");
    expect(fallbackCase.page.data.card.favoriteTeamText).toBe("已选择球队");
    expect(fallbackCase.page.data.card.favoriteTeamLogo).toContain("team-placeholder.png");
  });

  it("[CR44-02] refreshes cached out-of-bundle favorite team name_zh and logo_url after in-memory cache clears", async () => {
    const promotedId = "00000000-0000-4000-8000-000000000991";
    let version = 1;
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "Sharer",
        favorite_team_id: promotedId,
      }),
    }));
    const listTeams = vi.fn(async () => ({
      statusCode: 200,
      data: {
        items: [
          version === 1
            ? {
              team_id: promotedId,
              league_id: "premier_league",
              name: "Promoted FC",
              name_zh: null,
              logo_url: "https://cdn.example.com/logo-v1.png",
            }
            : {
              team_id: promotedId,
              league_id: "premier_league",
              name: "Promoted FC",
              name_zh: "升班马竞技",
              logo_url: "https://cdn.example.com/logo-v2.png",
            },
        ],
      },
    }));
    const { page, store, teamsService, listTeams: requestSpy } = loadPage({
      getShareCardForUser,
      listTeams,
      stored: {},
    });

    await page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(page.data.card.favoriteTeamText).toBe("Promoted FC");
    expect(page.data.card.favoriteTeamLogo).toBe("https://cdn.example.com/logo-v1.png");
    expect(store.get(`team_name:${promotedId}`)).toBe("Promoted FC");
    expect(store.get(`team_logo:${promotedId}`)).toBe("https://cdn.example.com/logo-v1.png");

    // Admin updates name_zh and logo_url; keep wx storage but clear in-memory cache
    version = 2;
    teamsService.clearTeamsCache();

    await page.onLoad({ user_id: SHARER_ID, ...QUERY });
    expect(requestSpy).toHaveBeenCalledTimes(2);
    expect(page.data.card.favoriteTeamText).toBe("升班马竞技");
    expect(page.data.card.favoriteTeamLogo).toBe("https://cdn.example.com/logo-v2.png");
    expect(store.get(`team_name:${promotedId}`)).toBe("升班马竞技");
    expect(store.get(`team_logo:${promotedId}`)).toBe("https://cdn.example.com/logo-v2.png");
  });

  it("[CR44-03] resolves inactive out-of-bundle favorite team via /v1/teams/:team_id on a fresh device", async () => {
    const inactiveId = "00000000-0000-4000-8000-000000000992";
    const getShareCardForUser = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        user_id: SHARER_ID,
        display_name: "Sharer",
        favorite_team_id: inactiveId,
      }),
    }));
    const listTeams = vi.fn(async (options) => {
      if (options.path === "/v1/teams") {
        return { statusCode: 200, data: { items: [] } };
      }
      if (options.path === `/v1/teams/${inactiveId}`) {
        return {
          statusCode: 200,
          data: {
            team_id: inactiveId,
            league_id: "premier_league",
            name: "Relegated Athletic",
            name_zh: "已停用老牌队",
            logo_url: "https://cdn.example.com/relegated-athletic.png",
          },
        };
      }
      return { statusCode: 404, code: "TEAM_NOT_FOUND" };
    });
    const { page, store, listTeams: requestSpy } = loadPage({
      getShareCardForUser,
      listTeams,
      stored: {},
    });

    await page.onLoad({ user_id: SHARER_ID, ...QUERY });

    expect(requestSpy).toHaveBeenCalledWith({ method: "GET", path: "/v1/teams", auth: "optional" });
    expect(requestSpy).toHaveBeenCalledWith({ method: "GET", path: `/v1/teams/${inactiveId}`, auth: "optional" });
    expect(page.data.state).toBe("card");
    expect(page.data.card.favoriteTeamId).toBe(inactiveId);
    expect(page.data.card.favoriteTeamText).toBe("已停用老牌队");
    expect(page.data.card.favoriteTeamLogo).toBe("https://cdn.example.com/relegated-athletic.png");
    expect(store.get(`team_name:${inactiveId}`)).toBe("已停用老牌队");
    expect(store.get(`team_logo:${inactiveId}`)).toBe("https://cdn.example.com/relegated-athletic.png");
  });

  it("maps domestic cup league_id and English cup rounds into Chinese on share cards", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        league_id: "fa_cup",
        round_id: "1-16-finals",
      }),
    }));
    const { page } = loadPage({ getMyShareCard });

    await page.onLoad({ league_id: "fa_cup", season_id: "2026_2027", round_id: "1-16-finals" });

    expect(page.data.card.leagueName).toBe("足总杯");
    expect(page.data.card.roundText).toBe("1/16 决赛");
    expect(page.data.card.kickerText).toBe("足总杯 · 1/16 决赛战绩");
    expect(page.onShareAppMessage().title).toContain("足总杯1/16决赛战绩");
  });

  it("[F7 + F8] hides follow button in owner preview and owner receiver views while keeping it for friends, and exposes monogram placeholders", async () => {
    const wxml = readFileSync(join(HERE, "share-card.wxml"), "utf8");
    expect(wxml).toContain("item.homeIsPlaceholder");
    expect(wxml).toContain("m-team-monogram");

    const openMatch = {
      match_id: "match-open",
      home_team: { team_id: "t-new", name: "Wimborne Town", name_zh: null, logo_url: null },
      away_team: { team_id: "e575463d-244b-461b-9b17-dd49f90adb4c", name: "Chelsea FC", name_zh: "切尔西", logo_url: null },
      kickoff_at: "2026-11-16T19:00:00.000Z",
      match_status: "scheduled",
      settlement_status: "not_ready",
      is_prediction_closed: false,
      pred_home_score: 2,
      pred_away_score: 1,
      regular_home_score: null,
      regular_away_score: null,
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
    };

    // 1) Owner preview mode
    const preview = loadPage({
      getMyShareCard: vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({ user_id: SELF_ID, matches: [openMatch] }),
      })),
    });
    await preview.page.onLoad({ ...QUERY });
    expect(preview.store.get("auth_user_id")).toBe(SELF_ID);
    const previewMatch = preview.page.data.card.matches[0];
    expect(previewMatch).toMatchObject({
      canFollow: false,
      footChipText: "已锁定",
      footChipClass: "chip-hit",
      homeIsPlaceholder: true,
      homeMonogram: "WT",
      awayIsPlaceholder: false,
    });
    preview.page.onMatchTap({
      currentTarget: {
        dataset: {
          matchId: previewMatch.matchId,
          canFollow: previewMatch.canFollow,
          prefillHome: previewMatch.predHomeScore,
          prefillAway: previewMatch.predAwayScore,
        },
      },
    });
    expect(preview.navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-open",
    ]);

    // 2) Owner opens own shared link in receiver mode
    const ownerReceiver = loadPage({
      getShareCardForUser: vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({ user_id: SELF_ID, matches: [openMatch] }),
      })),
      stored: { auth_user_id: SELF_ID },
    });
    await ownerReceiver.page.onLoad({ user_id: SELF_ID, ...QUERY, share_token: "tok-self" });
    const ownerItem = ownerReceiver.page.data.card.matches[0];
    expect(ownerItem.canFollow).toBe(false);
    expect(ownerItem.footChipText).toBe("已锁定");
    ownerReceiver.page.onMatchTap({
      currentTarget: {
        dataset: {
          matchId: ownerItem.matchId,
          canFollow: ownerItem.canFollow,
          prefillHome: ownerItem.predHomeScore,
          prefillAway: ownerItem.predAwayScore,
        },
      },
    });
    expect(ownerReceiver.navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-open",
    ]);

    // 3) Friend opens shared link in receiver mode -> still shows follow button & prefill params
    const friendReceiver = loadPage({
      getShareCardForUser: vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({ user_id: SHARER_ID, matches: [openMatch] }),
      })),
      stored: { auth_user_id: SELF_ID },
    });
    await friendReceiver.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok-friend" });
    const friendItem = friendReceiver.page.data.card.matches[0];
    expect(friendItem.canFollow).toBe(true);
    friendReceiver.page.onMatchTap({
      currentTarget: {
        dataset: {
          matchId: friendItem.matchId,
          canFollow: friendItem.canFollow,
          prefillHome: friendItem.predHomeScore,
          prefillAway: friendItem.predAwayScore,
        },
      },
    });
    expect(friendReceiver.navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-open&prefill_home=2&prefill_away=1",
    ]);

    // 4) Owner opens own shared link without cached auth_user_id -> resolves via getMyProfile and removes follow button
    const fallbackOwner = loadPage({
      getShareCardForUser: vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({ user_id: SELF_ID, matches: [openMatch] }),
      })),
      getMyProfile: vi.fn(async () => ({
        statusCode: 200,
        data: { user_id: SELF_ID },
      })),
      stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION },
    });
    await fallbackOwner.page.onLoad({ user_id: SELF_ID, ...QUERY, share_token: "tok-self-cold" });
    await vi.waitFor(() => expect(fallbackOwner.page.data.card.matches[0].canFollow).toBe(false));
    expect(fallbackOwner.page.data.card.matches[0].footChipText).toBe("已锁定");
    expect(fallbackOwner.store.get("auth_user_id")).toBe(SELF_ID);
  });

  it("shows Champions League matchday rounds as knockout labels in the share title", async () => {
    const getMyShareCard = vi.fn(async () => ({
      statusCode: 200,
      data: shareCardData({
        league_id: "champions_league",
        round_id: "17",
        round_name: "Matchday 17",
        matches: [],
      }),
    }));
    const loaded = loadPage({ getMyShareCard });
    await loaded.page.onLoad(QUERY);
    expect(loaded.page.data.card.roundText).toBe("决赛");
    const share = loaded.page.onShareAppMessage();
    expect(share.title).toContain("欧冠决赛");
    expect(share.title).not.toContain("matchday");
  });

  describe("deadline freshness", () => {
    const BASE_TIME = Date.parse("2026-11-15T15:00:00.000Z");

    function scheduledMatch(matchId, deadlineIso, overrides = {}) {
      return {
        match_id: matchId,
        home_team: { team_id: "t-home", name: "Home FC", name_zh: "主队", logo_url: null },
        away_team: { team_id: "t-away", name: "Away FC", name_zh: "客队", logo_url: null },
        kickoff_at: "2026-11-15T20:00:00.000Z",
        prediction_deadline_at: deadlineIso,
        match_status: "scheduled",
        settlement_status: "not_ready",
        is_prediction_closed: false,
        pred_home_score: 2,
        pred_away_score: 1,
        regular_home_score: null,
        regular_away_score: null,
        match_score: null,
        wdl_hit: null,
        exact_hit: null,
        ...overrides,
      };
    }

    function receiverPayload(overrides = {}) {
      return shareCardData({ user_id: SHARER_ID, display_name: "Sharer", ...overrides });
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("requests once on first open and closes follow after returning past the deadline even when refresh fails", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: receiverPayload({
          generated_at: "2026-11-15T15:00:00.000Z",
          matches: [scheduledMatch("m-close", "2026-11-15T15:02:00.000Z")],
        }),
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);
      loaded.page.onShow();
      loaded.page.onHide();
      loaded.page.onShow();
      await vi.waitFor(() => expect(getShareCardForUser).toHaveBeenCalledTimes(2));
      expect(loaded.page.data.card.matches[0].canFollow).toBe(true);

      getShareCardForUser.mockRejectedValue(new Error("offline"));
      vi.setSystemTime(BASE_TIME + 5 * 60_000);
      loaded.page.onShow();
      loaded.page.onHide();
      await vi.waitFor(() => expect(loaded.page.data.card).not.toBeNull());
      expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
      expect(loaded.page.data.card.matches[0].isPredictionClosed).toBe(true);

      loaded.page.onFollowTap({ currentTarget: { dataset: { matchId: "m-close" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-close",
      ]);
      loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "m-close" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-close",
      ]);
    });

    it("closes each match at its own deadline via one capped timer and keeps the later one followable", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: receiverPayload({
          generated_at: "2026-11-15T15:00:00.000Z",
          matches: [
            scheduledMatch("m-a", "2026-11-15T15:02:00.000Z"),
            scheduledMatch("m-b", "2026-11-15T15:02:00.000Z"),
            scheduledMatch("m-late", "2026-11-15T15:06:00.000Z"),
          ],
        }),
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      loaded.page.onShow();
      // 只有卡片可见时才安排定时器，且单次延时不超过 24h。
      expect(setTimeoutSpy.mock.calls.every(([, delay]) => delay <= 86_400_000)).toBe(true);

      vi.advanceTimersByTime(2 * 60_000);
      await vi.waitFor(() => {
        const matches = loaded.page.data.card.matches;
        expect(matches.find((item) => item.matchId === "m-a").canFollow).toBe(false);
        expect(matches.find((item) => item.matchId === "m-b").canFollow).toBe(false);
        expect(matches.find((item) => item.matchId === "m-late").canFollow).toBe(true);
      });

      loaded.page.onFollowTap({ currentTarget: { dataset: { matchId: "m-a" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-a",
      ]);
      loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "m-late" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-late&prefill_home=2&prefill_away=1",
      ]);
    });

    it("does not close early when the device clock runs far ahead of the server", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z").getTime());
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: receiverPayload({
          generated_at: "2026-11-15T15:00:00.000Z",
          matches: [scheduledMatch("m-open", "2026-11-15T15:10:00.000Z")],
        }),
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      expect(loaded.page.data.card.matches[0].canFollow).toBe(true);
    });

    it("keeps a closed match closed when a late response was generated before the deadline", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const latePayload = receiverPayload({
        generated_at: "2026-11-15T15:01:00.000Z",
        matches: [scheduledMatch("m-late-resp", "2026-11-15T15:02:00.000Z")],
      });
      let resolveRefresh = null;
      const getShareCardForUser = vi
        .fn()
        .mockImplementationOnce(async () => ({
          statusCode: 200,
          data: receiverPayload({
            generated_at: "2026-11-15T15:00:00.000Z",
            matches: [scheduledMatch("m-late-resp", "2026-11-15T15:02:00.000Z")],
          }),
        }))
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveRefresh = () => resolve({ statusCode: 200, data: latePayload });
        }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      expect(loaded.page.data.card.matches[0].canFollow).toBe(true);

      loaded.page.onShow();
      vi.setSystemTime(BASE_TIME + 5 * 60_000);
      loaded.page.onShow();
      loaded.page.onHide();
      expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
      resolveRefresh();
      await vi.waitFor(() => expect(loaded.page.data.card.matches[0].canFollow).toBe(false));
    });

    it("[T05] a late first response keeps its own snapshot while the merged refresh stays in flight", async () => {
      const pending = [];
      const getShareCardForUser = vi.fn(() => new Promise((resolve) => {
        pending.push(resolve);
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      loaded.page.onShow();
      loaded.page.onHide();
      loaded.page.onShow();
      loaded.page.onHide();
      loaded.page.onShow();
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);

      // 释放首个响应：此时合并刷新必须已经发出，且页面先展示第一份快照。
      pending.shift()({ statusCode: 200, data: receiverPayload({ round_score: 9 }) });
      await loading;
      await vi.waitFor(() => expect(getShareCardForUser).toHaveBeenCalledTimes(2));
      expect(loaded.page.data.state).toBe("card");
      expect(loaded.page.data.card.roundScore).toBe(9);
      expect(loaded.page.cardInFlight).toBe(true);
      expect(loaded.page.refreshPending).toBe(false);

      // 释放第二个响应：展示 13，锁与队列都收尾到空闲。
      pending.shift()({ statusCode: 200, data: receiverPayload({ round_score: 13 }) });
      await vi.waitFor(() => expect(loaded.page.data.card.roundScore).toBe(13));
      expect(loaded.page.cardInFlight).toBe(false);
      expect(loaded.page.refreshPending).toBe(false);
      expect(getShareCardForUser).toHaveBeenCalledTimes(2);
      expect(pending).toHaveLength(0);
    });

    it("switches summary and share title to 战绩 mode when settled count grows after refresh", async () => {
      const getShareCardForUser = vi
        .fn()
        .mockImplementationOnce(async () => ({
          statusCode: 200,
          data: receiverPayload({ round_predictions: 3, round_score: 9 }),
        }))
        .mockImplementationOnce(async () => ({
          statusCode: 200,
          data: receiverPayload({ round_predictions: 4, round_score: 13 }),
        }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      expect(loaded.page.data.card.showFullSummary).toBe(false);
      loaded.page.onShow();
      loaded.page.onHide();
      await loaded.page.onShow();
      await vi.waitFor(() => expect(loaded.page.data.card.showFullSummary).toBe(true));
      expect(loaded.page.onShareAppMessage().title).toContain("战绩");
    });

    it("[WT-05] owner taps never prefill even while the deadline is still in the future", async () => {
      const getMyShareCard = vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({
          matches: [scheduledMatch("m-own", "2026-11-15T15:10:00.000Z")],
        }),
      }));
      const loaded = loadPage({ getMyShareCard });
      await loaded.page.onLoad(QUERY);
      expect(loaded.page.data.card.matches[0].canFollow).toBe(false);

      loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "m-own" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-own",
      ]);
      loaded.page.onFollowTap({ currentTarget: { dataset: { matchId: "m-own" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-own",
      ]);
    });

    it("does not refetch after unload", async () => {
      let resolveRefresh = null;
      const getShareCardForUser = vi
        .fn()
        .mockImplementationOnce(async () => ({
          statusCode: 200,
          data: receiverPayload({ matches: [], round_predictions: 2 }),
        }))
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveRefresh = () => resolve({
            statusCode: 200,
            data: receiverPayload({ round_predictions: 9 }),
          });
        }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      loaded.page.onShow();
      loaded.page.onHide();
      loaded.page.onShow();
      loaded.page.onUnload();
      resolveRefresh();
      await Promise.resolve();
      await Promise.resolve();
      expect(getShareCardForUser).toHaveBeenCalledTimes(2);
      expect(loaded.page.data.card.showFullSummary).toBe(false);
    });
  });

  describe("[F01/F05/F06] first-show dedupe, context isolation and clock continuity", () => {
    const BASE_TIME = Date.parse("2026-11-15T15:00:00.000Z");
    const OTHER_ID = "99999999-8888-7777-6666-555555555555";
    const B_ID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";

    function scheduledMatch(matchId, deadlineIso, overrides = {}) {
      return {
        match_id: matchId,
        home_team: { team_id: "t-home", name: "Home FC", name_zh: "主队", logo_url: null },
        away_team: { team_id: "t-away", name: "Away FC", name_zh: "客队", logo_url: null },
        kickoff_at: "2026-11-15T20:00:00.000Z",
        prediction_deadline_at: deadlineIso,
        match_status: "scheduled",
        settlement_status: "not_ready",
        is_prediction_closed: false,
        pred_home_score: 2,
        pred_away_score: 1,
        regular_home_score: null,
        regular_away_score: null,
        match_score: null,
        wdl_hit: null,
        exact_hit: null,
        ...overrides,
      };
    }

    function receiverPayload(overrides = {}) {
      return shareCardData({ user_id: SHARER_ID, display_name: "Sharer", ...overrides });
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("[F01] onLoad response completing before first onShow keeps total requests at one and arms the deadline timer", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: receiverPayload({
          generated_at: "2026-11-15T15:00:00.000Z",
          matches: [scheduledMatch("m-close", "2026-11-15T15:02:00.000Z")],
        }),
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      expect(loaded.page.data.state).toBe("card");
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);
      await loaded.page.onShow();
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);
      expect(loaded.page.deadlineTimer).not.toBeNull();
    });

    it("[F01] onLoad response completing after first onShow still sends only one request", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      let resolveLoad = null;
      const getShareCardForUser = vi.fn(() => new Promise((resolve) => {
        resolveLoad = resolve;
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      await loaded.page.onShow();
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);
      resolveLoad({
        statusCode: 200,
        data: receiverPayload({
          generated_at: "2026-11-15T15:00:00.000Z",
          matches: [scheduledMatch("m-close", "2026-11-15T15:02:00.000Z")],
        }),
      });
      await loading;
      expect(loaded.page.data.state).toBe("card");
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);
      expect(loaded.page.deadlineTimer).not.toBeNull();
    });

    it("[F01] the second onShow after leaving triggers exactly one silent refresh", async () => {
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: receiverPayload({ matches: [] }),
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      await loaded.page.onShow();
      expect(getShareCardForUser).toHaveBeenCalledTimes(1);
      loaded.page.onHide();
      await loaded.page.onShow();
      expect(getShareCardForUser).toHaveBeenCalledTimes(2);
    });

    it("[F01] loadCard rebuilds the clock baseline from the new response", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const getMyShareCard = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: shareCardData({ generated_at: "2026-11-15T15:00:00.000Z" }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: shareCardData({ generated_at: "2026-11-15T16:00:00.000Z" }),
        });
      const loaded = loadPage({ getMyShareCard });
      await loaded.page.onLoad({ ...QUERY });
      loaded.page.clockFloorMs = Date.parse("2026-11-15T18:00:00.000Z");
      await loaded.page.onRetry();
      expect(loaded.page.generatedAtMs).toBe(Date.parse("2026-11-15T16:00:00.000Z"));
      expect(loaded.page.clockFloorMs).toBe(Date.parse("2026-11-15T16:00:00.000Z"));
    });

    it("[F05] out-of-order full loads never let the stale response win or release the new lock", async () => {
      let resolveFirst = null;
      let resolveSecond = null;
      const getMyShareCard = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveFirst = resolve;
        }))
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveSecond = resolve;
        }));
      const loaded = loadPage({ getMyShareCard, stored: { auth_user_id: SELF_ID } });
      const first = loaded.page.onLoad({ ...QUERY });
      const second = loaded.page.onRetry();
      resolveSecond({ statusCode: 200, data: shareCardData({ display_name: "Second" }) });
      await second;
      expect(loaded.page.data.card.displayName).toBe("Second");
      resolveFirst({
        statusCode: 200,
        data: shareCardData({ user_id: OTHER_ID, display_name: "First" }),
      });
      await first;
      expect(loaded.page.data.card.displayName).toBe("Second");
      expect(loaded.store.get("auth_user_id")).toBe(SELF_ID);
      expect(loaded.page.cardInFlight).toBe(false);
    });

    it("[F05] a stale rejection cannot release the lock held by the newer request", async () => {
      let rejectFirst = null;
      let resolveSecond = null;
      const getMyShareCard = vi.fn()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }))
        .mockImplementationOnce(() => new Promise((resolve) => {
          resolveSecond = resolve;
        }));
      const loaded = loadPage({ getMyShareCard, stored: { auth_user_id: SELF_ID } });
      const first = loaded.page.onLoad({ ...QUERY });
      const second = loaded.page.onRetry();
      rejectFirst(new Error("late offline"));
      await first;
      expect(loaded.page.cardInFlight).toBe(true);
      expect(loaded.page.data.state).toBe("loading");
      resolveSecond({ statusCode: 200, data: shareCardData({ display_name: "Second" }) });
      await second;
      expect(loaded.page.data.card.displayName).toBe("Second");
    });

    it("[F05] unloaded preview never writes the account cache or the page", async () => {
      let resolveLoad = null;
      const getMyShareCard = vi.fn(() => new Promise((resolve) => {
        resolveLoad = resolve;
      }));
      const loaded = loadPage({ getMyShareCard, stored: {} });
      const loading = loaded.page.onLoad({ ...QUERY });
      loaded.page.onUnload();
      resolveLoad({ statusCode: 200, data: shareCardData({ user_id: OTHER_ID }) });
      await loading;
      expect(loaded.page.data.card).toBeNull();
      expect(loaded.store.get("auth_user_id")).toBeUndefined();
    });

    it("[F05] late identity fallback after unload writes nothing", async () => {
      let resolveProfile = null;
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: receiverPayload({ matches: [] }),
      }));
      const getMyProfile = vi.fn(() => new Promise((resolve) => {
        resolveProfile = resolve;
      }));
      const loaded = loadPage({ getShareCardForUser, getMyProfile, stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      loaded.page.onUnload();
      resolveProfile({ statusCode: 200, data: { user_id: SELF_ID } });
      await vi.waitFor(() => expect(getMyProfile).toHaveBeenCalledTimes(1));
      expect(loaded.store.get("auth_user_id")).toBeUndefined();
      expect(loaded.page.data.card.displayName).toBe("Sharer");
    });

    it("[F05] switching A to B while hidden never shows A's card and blocks forwarding on failure", async () => {
      const getMyShareCard = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: shareCardData({ display_name: "UserA", matches: [] }),
        })
        .mockRejectedValueOnce(new Error("offline"));
      const loaded = loadPage({ getMyShareCard, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ ...QUERY });
      expect(loaded.page.data.card.displayName).toBe("UserA");
      loaded.page.onHide();
      loaded.store.set("auth_user_id", B_ID);
      await loaded.page.onShow();
      await vi.waitFor(() => expect(loaded.page.data.state).toBe("error"));
      expect(getMyShareCard).toHaveBeenCalledTimes(2);
      expect(loaded.page.data.card).toBeNull();
      const shared = loaded.page.onShareAppMessage();
      expect(shared.path).toBe("/pages/matches/matches");
      expect(shared.path).not.toContain("user_id");
    });

    it("[F05] receiver card whose payload user is the current account never pre-fills", async () => {
      const getShareCardForUser = vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({
          user_id: SELF_ID,
          display_name: "Me",
          matches: [scheduledMatch("m-self", "2026-11-15T15:10:00.000Z")],
        }),
      }));
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SELF_ID, ...QUERY, share_token: "tok" });
      expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
      loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "m-self" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-self",
      ]);
    });

    it("[F06] a late generated_at never freezes the countdown", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const match = () => scheduledMatch("m-close", "2026-11-15T15:00:15.000Z");
      const getShareCardForUser = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: receiverPayload({ generated_at: "2026-11-15T15:00:10.000Z", matches: [match()] }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: receiverPayload({ generated_at: "2026-11-15T15:00:00.000Z", matches: [match()] }),
        });
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      loaded.page.onShow();
      loaded.page.onHide();
      await loaded.page.onShow();
      expect(getShareCardForUser).toHaveBeenCalledTimes(2);
      expect(loaded.page.data.card.matches[0].canFollow).toBe(true);
      expect(loaded.page.deadlineTimer).not.toBeNull();

      vi.setSystemTime(BASE_TIME + 4999);
      loaded.page.rerenderCard();
      expect(loaded.page.data.card.matches[0].canFollow).toBe(true);

      vi.setSystemTime(BASE_TIME + 5000);
      loaded.page.rerenderCard();
      expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
      expect(loaded.page.data.card.matches[0].isPredictionClosed).toBe(true);
      expect(loaded.page.deadlineTimer).toBeNull();
      loaded.page.onFollowTap({ currentTarget: { dataset: { matchId: "m-close" } } });
      expect(loaded.navs.at(-1)).toEqual([
        "navigateTo",
        "/pages/match-detail/match-detail?match_id=m-close",
      ]);
    });

    it("[F06] an invalid generated_at refresh falls back to receive time without moving the clock backwards", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const match = () => scheduledMatch("m-close", "2026-11-15T15:00:15.000Z");
      const getShareCardForUser = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: receiverPayload({ generated_at: "2026-11-15T15:00:10.000Z", matches: [match()] }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: receiverPayload({ generated_at: "not-a-date", matches: [match()] }),
        });
      const loaded = loadPage({ getShareCardForUser, stored: { auth_user_id: SELF_ID } });
      await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
      loaded.page.onShow();
      loaded.page.onHide();
      await loaded.page.onShow();
      vi.setSystemTime(BASE_TIME + 5000);
      loaded.page.rerenderCard();
      expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    });

    it("[F06] a full reload re-establishes the clock from the fresh response only", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);
      const getMyShareCard = vi.fn()
        .mockResolvedValueOnce({
          statusCode: 200,
          data: shareCardData({
            generated_at: "2026-11-15T15:00:10.000Z",
            matches: [scheduledMatch("m-close", "2026-11-15T15:00:15.000Z")],
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          data: shareCardData({
            generated_at: "2026-11-15T15:00:00.000Z",
            matches: [scheduledMatch("m-close", "2026-11-15T15:00:20.000Z")],
          }),
        });
      const loaded = loadPage({ getMyShareCard });
      await loaded.page.onLoad({ ...QUERY });
      expect(loaded.page.clockFloorMs).toBe(Date.parse("2026-11-15T15:00:10.000Z"));
      await loaded.page.onRetry();
      expect(loaded.page.generatedAtMs).toBe(Date.parse("2026-11-15T15:00:00.000Z"));
      expect(loaded.page.clockFloorMs).toBe(Date.parse("2026-11-15T15:00:00.000Z"));
      expect(loaded.page.data.card.matches[0].isPredictionClosed).toBe(false);
    });
  });
});

const USER_A = "aaaaaaaa-1111-4111-8111-111111111111";
const USER_B = "bbbbbbbb-2222-4222-8222-222222222222";

function integratedPage({ transport = "http", stored } = {}) {
  const wxStub = installWxStub({ stored, transport });
  const state = { generation: 0 };
  const auth = {
    getLoginGeneration: () => state.generation,
    clearAuth: vi.fn(),
    ensureAuth: vi.fn(async () => ({ statusCode: 200 })),
  };
  const authStorage = loadUtil("auth-storage.js", () => {
    throw new Error("auth-storage has no dependencies");
  });
  const roundIdUtil = loadUtil("round-id.js", () => {
    throw new Error("round-id has no dependencies");
  });
  const config = {
    transport,
    gatewayOrigin: "https://api.example.com",
    cloudEnvId: "cloud-env",
    cloudFunctionName: "api",
  };
  const api = loadCommonJs(join(ROOT, "services", "api.js"), (id) => {
    if (id === "../config.js") return config;
    if (id === "./cloud-diagnostics.js") return cloudDiagnostics;
    if (id === "../utils/auth-storage.js") return authStorage;
    if (id === "./auth.js") return auth;
    throw new Error(`Unexpected api require: ${id}`);
  });
  const shareService = loadCommonJs(join(ROOT, "services", "share-card.js"), (id) => {
    if (id === "./api.js") return api;
    if (id === "../utils/round-id.js") return roundIdUtil;
    throw new Error(`Unexpected share-card require: ${id}`);
  });
  const profileService = loadCommonJs(join(ROOT, "services", "profile.js"), (id) => {
    if (id === "./api.js") return api;
    throw new Error(`Unexpected profile require: ${id}`);
  });
  const teamsService = loadCommonJs(join(ROOT, "services", "teams.js"), (id) => {
    if (id === "./api.js") return api;
    throw new Error(`Unexpected teams require: ${id}`);
  });
  const matchPresentation = loadUtil("match-presentation.js", () => {
    throw new Error("match-presentation has no dependencies");
  });
  const teamRegistry = loadUtil("team-registry.js", () => {
    throw new Error("team-registry has no dependencies");
  });
  const logoRegistry = loadUtil("logo-registry.js", (id) => {
    if (id === "./team-registry.js") return teamRegistry;
    throw new Error(`Unexpected logo require: ${id}`);
  });
  const teamPresentation = loadUtil("team-presentation.js", (id) => {
    if (id === "./team-registry.js") return teamRegistry;
    if (id === "./logo-registry.js") return logoRegistry;
    throw new Error(`Unexpected team require: ${id}`);
  });
  const pageConfig = capturePageConfig((id) => {
    if (id === "../../config.js") return config;
    if (id === "../../services/share-card.js") return shareService;
    if (id === "../../services/profile.js") return profileService;
    if (id === "../../services/teams.js") return teamsService;
    if (id === "../../utils/match-presentation.js") return matchPresentation;
    if (id === "../../utils/team-presentation.js") return teamPresentation;
    if (id === "../../utils/team-registry.js") return teamRegistry;
    if (id === "../../utils/logo-registry.js") return logoRegistry;
    if (id === "../../utils/auth-storage.js") return authStorage;
    if (id === "../../utils/round-id.js") return roundIdUtil;
    if (id === "../../services/auth.js") return auth;
    throw new Error(`Unexpected page require: ${id}`);
  });
  return {
    page: instantiate(pageConfig),
    api,
    shareService,
    profileService,
    auth,
    state,
    ...wxStub,
  };
}

function identityWriteCount(stub) {
  return stub.writes.filter(([key]) => key === "auth_user_id").length;
}

function settleRequest(stub, index, { status = 200, data, code, message } = {}) {
  const entry = stub.requests[index];
  if (!entry) throw new Error(`missing request ${index}`);
  if (entry.kind === "cloud") {
    entry.options.success({
      result: { status, body: { data, code, message, request_id: `cloud-${index}` } },
    });
    return;
  }
  entry.options.success({
    statusCode: status,
    data: { data, code, message, request_id: `http-${index}` },
  });
}

function integratedMatch(overrides = {}) {
  return {
    match_id: "match-open",
    home_team: { team_id: "t-home", name: "Home FC", name_zh: "主队", logo_url: null },
    away_team: { team_id: "t-away", name: "Away FC", name_zh: "客队", logo_url: null },
    kickoff_at: "2026-11-15T15:00:00.000Z",
    prediction_deadline_at: "2026-11-15T15:10:00.000Z",
    is_prediction_closed: false,
    match_status: "scheduled",
    pred_home_score: 2,
    pred_away_score: 1,
    regular_home_score: null,
    regular_away_score: null,
    match_score: null,
    wdl_hit: null,
    exact_hit: null,
    ...overrides,
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

describe("share-card integrated identity guards (R01/R03/R04/R05/R08/T01)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["http", "cloud"])(
    "a stale preview response cannot overwrite a newer account and keeps the old card away (%s)",
    async (transport) => {
      const loaded = integratedPage({ transport, stored: { auth_user_id: USER_A } });
      const loading = loaded.page.onLoad({ ...QUERY });
      expect(loaded.requests).toHaveLength(1);
      loaded.store.set("auth_user_id", USER_B);
      settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A }) });
      await loading;

      expect(identityWriteCount(loaded)).toBe(0);
      expect(loaded.store.get("auth_user_id")).toBe(USER_B);
      expect(loaded.page.data.card).toBeNull();
      expect(loaded.page.requestContext).toBeNull();
      expect(loaded.page.pendingContextReload).toBe(true);
      expect(loaded.page.ownerView).toBe(false);
      expect(loaded.page.deadlineTimer).toBeNull();
    },
  );

  it("a late profile confirmation never overwrites an account added after the request", async () => {
    const loaded = integratedPage({
      stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION },
    });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [] }),
    });
    await loading;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(2));

    loaded.store.set("auth_user_id", USER_B);
    settleRequest(loaded, 1, { data: { user_id: USER_A } });
    await flushMicrotasks();

    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.store.get("auth_user_id")).toBe(USER_B);
  });

  it("an unload before a preview response writes nothing and never calls setData", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    const setData = vi.spyOn(loaded.page, "setData");
    loaded.page.onUnload();
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_B }) });
    await loading;
    expect(setData).not.toHaveBeenCalled();
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.store.get("auth_user_id")).toBe(USER_A);
  });

  it("a generation change before the response invalidates the preview without writing", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    loaded.state.generation += 1;
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A }) });
    await loading;
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.store.get("auth_user_id")).toBe(USER_A);
    expect(loaded.page.data.card).toBeNull();
  });

  it("a receiver card response is never recorded as the reader's own identity", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_B } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [] }),
    });
    await loading;
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.store.get("auth_user_id")).toBe(USER_B);
  });

  it("R03 externally confirming the sharer immediately closes owner follow and strips prefill", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    expect(loaded.page.ownerView).toBe(false);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(true);

    loaded.store.set("auth_user_id", SHARER_ID);
    loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "match-open" } } });

    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(loaded.page.data.card.matches[0].footChipText).toBe("已锁定");
    expect(loaded.navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-open",
    ]);
  });

  it("R03 a 429 on the next display cannot demote a confirmed owner", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: SHARER_ID } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    settleRequest(loaded, 1, { status: 429, code: "RATE_LIMITED", message: "太频繁" });
    await show;
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
  });

  it("R03 an A to empty switch during refresh keeps the confirmed owner view", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: SHARER_ID } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    loaded.store.delete("auth_user_id");
    settleRequest(loaded, 1, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await show;
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
  });

  it("R04 a visible silent rejection keeps the card and releases only its own lock", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A }) });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    loaded.requests[1].options.fail();
    await show;
    expect(loaded.page.data.state).toBe("card");
    expect(loaded.page.data.card).not.toBeNull();
    expect(loaded.page.cardInFlight).toBe(false);
  });

  it("R04 a visible same-generation A to B switch clears the old card and locks the B request", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    loaded.store.set("auth_user_id", USER_B);
    settleRequest(loaded, 1, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await show;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(3));
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.page.cardInFlight).toBe(true);
    expect(loaded.page.ownerView).toBe(false);
  });

  it("R04 a hidden A to B switch sends nothing until the next display and then only one reload", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    loaded.page.onHide();
    loaded.store.set("auth_user_id", USER_B);
    settleRequest(loaded, 1, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await show;
    await flushMicrotasks();
    expect(loaded.requests).toHaveLength(2);
    expect(loaded.page.pendingContextReload).toBe(true);
    const showAgain = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(3);
    settleRequest(loaded, 2, { data: shareCardData({ user_id: USER_B, display_name: "B" }) });
    await showAgain;
    expect(loaded.page.data.card.displayName).toBe("B");
  });

  it("R04 a same-account full rejection shows the network error and clears the lock", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    loaded.requests[0].options.fail();
    await loading;
    expect(loaded.page.data.state).toBe("error");
    expect(loaded.page.data.errorKind).toBe("network");
    expect(loaded.page.cardInFlight).toBe(false);
  });

  it("R05 a stale request callback cannot touch the newer lock or UI", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const silent = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    const retry = loaded.page.onRetry();
    expect(loaded.requests).toHaveLength(3);
    expect(loaded.page.cardInFlight).toBe(true);

    loaded.store.set("auth_user_id", USER_B);
    settleRequest(loaded, 1, { data: shareCardData({ user_id: USER_A, display_name: "Stale" }) });
    await silent;
    expect(loaded.requests).toHaveLength(3);
    expect(loaded.page.cardInFlight).toBe(true);
    expect(loaded.page.data.card).toBeNull();

    settleRequest(loaded, 2, { data: shareCardData({ user_id: USER_B, display_name: "B" }) });
    await retry;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(4));
    expect(loaded.page.authUserId).toBe(USER_B);
    expect(loaded.page.cardInFlight).toBe(true);
    settleRequest(loaded, 3, { data: shareCardData({ user_id: USER_B, display_name: "B" }) });
    await vi.waitFor(() => expect(loaded.page.data.card?.displayName).toBe("B"));
  });

  it("R05 a stale rejection after a newer request also stays inert", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A }) });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const silent = loaded.page.onShow();
    const retry = loaded.page.onRetry();
    loaded.store.set("auth_user_id", USER_B);
    loaded.requests[1].options.fail();
    await silent;
    expect(loaded.requests).toHaveLength(3);
    expect(loaded.page.cardInFlight).toBe(true);
    settleRequest(loaded, 2, { data: shareCardData({ user_id: USER_B }) });
    await retry;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(4));
  });

  it("R08 no-parameter picker stays offline even after an account change", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    await loaded.page.onLoad({});
    expect(loaded.page.data.state).toBe("picker");
    expect(loaded.requests).toHaveLength(0);
    loaded.store.set("auth_user_id", USER_B);
    loaded.page.onShow();
    await flushMicrotasks();
    expect(loaded.requests).toHaveLength(0);
    expect(loaded.page.data.state).toBe("picker");
  });

  const missingParams = ["league_id", "season_id", "round_id"];
  it.each(missingParams)("R08 missing %s blocks reload and retry with zero service calls", async (missing) => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const query = { ...QUERY };
    delete query[missing];
    await loaded.page.onLoad(query);
    expect(loaded.page.data.state).toBe("picker");
    await loaded.page.onRetry();
    expect(loaded.requests).toHaveLength(0);
    expect(loaded.page.pendingContextReload).toBe(false);
  });

  it("R08 a successful login return merges into exactly one full reload", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { status: 401, code: "UNAUTHORIZED", message: "需要重新登录" });
    await loading;
    expect(loaded.page.data.state).toBe("error");
    expect(loaded.page.data.errorKind).toBe("unauthorized");

    loaded.page.onLoginTap();
    loaded.store.set(AUTH_SESSION_STORAGE_KEY, ACTIVE_SESSION);
    loaded.store.set("auth_user_id", USER_A);
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    settleRequest(loaded, 1, { data: shareCardData({ user_id: USER_A }) });
    await show;
    expect(loaded.page.data.state).toBe("card");
    expect(loaded.page.pendingContextReload).toBe(false);
  });

  it("R08 a cancelled login keeps the login prompt and never requests", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { status: 401, code: "UNAUTHORIZED", message: "需要重新登录" });
    await loading;
    loaded.page.onLoginTap();
    await loaded.page.onShow();
    expect(loaded.requests).toHaveLength(1);
    expect(loaded.page.data.state).toBe("error");
    expect(loaded.page.data.errorKind).toBe("unauthorized");
  });

  it("R08 pending reload and login return together still produce one full request", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await loading;
    loaded.page.pendingLoginRetry = true;
    loaded.page.loginReturnContext = {
      mode: loaded.page.data.mode,
      sharerId: loaded.page.data.sharerId,
      shareToken: loaded.page.data.shareToken,
      leagueId: loaded.page.data.selectedLeagueId,
      seasonId: loaded.page.data.selectedSeasonId,
      roundId: loaded.page.data.selectedRoundId,
    };
    loaded.page.pendingContextReload = true;
    loaded.store.set("auth_user_id", USER_B);
    loaded.store.set(AUTH_SESSION_STORAGE_KEY, ACTIVE_SESSION);
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    settleRequest(loaded, 1, { data: shareCardData({ user_id: USER_B, display_name: "B" }) });
    await show;
    expect(loaded.page.data.card.displayName).toBe("B");
  });

  it("a preview identity conflict allows manual retry but never auto-resends", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_B, display_name: "B" }) });
    await loading;
    expect(loaded.page.data.state).toBe("error");
    expect(loaded.page.data.errorKind).toBe("failed");
    expect(loaded.requests).toHaveLength(1);
    expect(identityWriteCount(loaded)).toBe(0);

    const retry = loaded.page.onRetry();
    expect(loaded.requests).toHaveLength(2);
    settleRequest(loaded, 1, { data: shareCardData({ user_id: USER_A, display_name: "A" }) });
    await retry;
    expect(loaded.page.data.state).toBe("card");
  });
});

describe("share-card silent reject and follow-up review fixes (R09/R11/R12)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const cardA = () => ({ statusCode: 200, data: shareCardData({ user_id: USER_A, display_name: "A" }) });
  const cardB = () => ({ statusCode: 200, data: shareCardData({ user_id: USER_B, display_name: "B" }) });

  const switches = [
    { label: "same-generation A to B", mode: "account" },
    { label: "generation change", mode: "generation" },
  ];

  it.each(switches)("$label real reject clears the old card and reloads once when visible", async (switchCase) => {
    const deferred = [];
    let generation = 0;
    const getMyShareCard = vi.fn(() => new Promise((resolve, reject) => {
      deferred.push({ resolve, reject });
    }));
    const loaded = loadPage({
      getMyShareCard,
      stored: { auth_user_id: USER_A },
      authService: { getLoginGeneration: () => generation },
    });
    const loading = loaded.page.onLoad({ ...QUERY });
    deferred[0].resolve(cardA());
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(getMyShareCard).toHaveBeenCalledTimes(2);

    if (switchCase.mode === "account") loaded.store.set("auth_user_id", USER_B);
    else generation += 1;
    deferred[1].reject(new Error("network"));
    await show;
    await vi.waitFor(() => expect(getMyShareCard).toHaveBeenCalledTimes(3));
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.page.data.state).toBe("loading");
    expect(loaded.page.cardInFlight).toBe(true);
    expect(loaded.page.pendingContextReload).toBe(false);

    const expectedName = switchCase.mode === "account" ? "B" : "A";
    deferred[2].resolve(switchCase.mode === "account" ? cardB() : cardA());
    await vi.waitFor(() => expect(loaded.page.data.card?.displayName).toBe(expectedName));
    expect(loaded.page.cardInFlight).toBe(false);
  });

  it.each(switches)("$label real reject while hidden clears the card and only reloads on return", async (switchCase) => {
    const deferred = [];
    let generation = 0;
    const getMyShareCard = vi.fn(() => new Promise((resolve, reject) => {
      deferred.push({ resolve, reject });
    }));
    const loaded = loadPage({
      getMyShareCard,
      stored: { auth_user_id: USER_A },
      authService: { getLoginGeneration: () => generation },
    });
    const loading = loaded.page.onLoad({ ...QUERY });
    deferred[0].resolve(cardA());
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    loaded.page.onHide();

    if (switchCase.mode === "account") loaded.store.set("auth_user_id", USER_B);
    else generation += 1;
    deferred[1].reject(new Error("network"));
    await show;
    expect(getMyShareCard).toHaveBeenCalledTimes(2);
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.page.pendingContextReload).toBe(true);
    expect(loaded.page.cardInFlight).toBe(false);

    const showAgain = loaded.page.onShow();
    expect(getMyShareCard).toHaveBeenCalledTimes(3);
    deferred[2].resolve(switchCase.mode === "account" ? cardB() : cardA());
    await showAgain;
    expect(loaded.page.data.card.displayName).toBe(switchCase.mode === "account" ? "B" : "A");
  });

  const errorOutcomes = [
    { label: "401", result: { statusCode: 401, code: "UNAUTHORIZED", message: "需要重新登录" }, kind: "unauthorized" },
    {
      label: "preview identity conflict",
      result: { statusCode: 200, data: shareCardData({ user_id: USER_B, display_name: "B" }) },
      kind: "failed",
    },
  ];

  it.each(errorOutcomes)("$label while hidden leaves an error state without pending refresh", async ({ result, kind }) => {
    let resolveRefresh = null;
    const getMyShareCard = vi.fn()
      .mockImplementationOnce(async () => cardA())
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const loaded = loadPage({ getMyShareCard, stored: { auth_user_id: USER_A } });
    await loaded.page.onLoad({ ...QUERY });
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    loaded.page.onHide();
    resolveRefresh(result);
    await show;
    expect(loaded.page.data.state).toBe("error");
    expect(loaded.page.data.errorKind).toBe(kind);
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.page.cardInFlight).toBe(false);
    expect(loaded.page.refreshPending).toBe(false);
    expect(loaded.page.deadlineTimer).toBeNull();
  });

  it("R11 a late profile conflict binds the cached account and recomputes owner view without a new card request", async () => {
    const loaded = integratedPage({ stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(2));

    loaded.store.set("auth_user_id", SHARER_ID);
    settleRequest(loaded, 1, { data: { user_id: USER_A } });
    await flushMicrotasks();

    expect(loaded.store.get("auth_user_id")).toBe(SHARER_ID);
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(loaded.requests).toHaveLength(2);

    loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "match-open" } } });
    expect(loaded.navs.at(-1)).toEqual([
      "navigateTo",
      "/pages/match-detail/match-detail?match_id=match-open",
    ]);
  });

  it("R12 a cancelled HTTP login clears clocks, pending flags and a residual card", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { status: 401, code: "UNAUTHORIZED", message: "需要重新登录" });
    await loading;

    loaded.page.data.card = { displayName: "stale" };
    loaded.page.clockFloorMs = 123456;
    loaded.page.refreshPending = true;
    loaded.page.leftWhileLoading = true;
    loaded.page.onLoginTap();
    await loaded.page.onShow();

    expect(loaded.page.clockFloorMs).toBeNull();
    expect(loaded.page.loginReturnContext).toBeNull();
    expect(loaded.page.refreshPending).toBe(false);
    expect(loaded.page.leftWhileLoading).toBe(false);
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.shareMenus.at(-1)[0]).toBe("hideShareMenu");
    expect(loaded.requests).toHaveLength(1);
  });
});

describe("share-card round id transport (R17)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function requestRoundId(stub, index) {
    const entry = stub.requests[index];
    if (entry.kind === "cloud") return entry.options.data.query.round_id;
    const url = new URL(entry.options.url);
    return url.searchParams.get("round_id");
  }

  it.each(["http", "cloud"])("signed receiver keeps 001 and single-digit credentials (%s)", async (transport) => {
    for (const roundId of ["001", "1"]) {
      const loaded = integratedPage({ transport, stored: {} });
      const loading = loaded.page.onLoad({
        user_id: SHARER_ID,
        ...QUERY,
        round_id: roundId,
        share_token: `sig-${roundId}`,
      });
      settleRequest(loaded, 0, { data: shareCardData({ user_id: SHARER_ID, round_id: roundId }) });
      await loading;
      expect(loaded.page.data.selectedRoundId).toBe(roundId);
      expect(requestRoundId(loaded, 0)).toBe(roundId);
    }
  });

  it.each(["http", "cloud"])("unsigned previews only pad exact single digits (%s)", async (transport) => {
    for (const [input, expected] of [["1", "01"], ["001", "001"], ["0001", "0001"]]) {
      const loaded = integratedPage({ transport, stored: {} });
      const loading = loaded.page.onLoad({ ...QUERY, round_id: input });
      settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_A, round_id: expected }) });
      await loading;
      expect(loaded.page.data.selectedRoundId).toBe(expected);
      expect(requestRoundId(loaded, 0)).toBe(expected);
    }
  });

  it.each(["http", "cloud"])("keeps the signed round across silent refresh and login return (%s)", async (transport) => {
    const loaded = integratedPage({ transport, stored: { auth_user_id: USER_A } });
    const loading = loaded.page.onLoad({
      user_id: SHARER_ID,
      ...QUERY,
      round_id: "001",
      share_token: "sig-001",
    });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: SHARER_ID, round_id: "001" }) });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    settleRequest(loaded, 1, { status: 401, code: "UNAUTHORIZED", message: "需要重新登录" });
    await show;
    loaded.page.onLoginTap();
    loaded.store.set(AUTH_SESSION_STORAGE_KEY, ACTIVE_SESSION);
    loaded.store.set("auth_user_id", SHARER_ID);
    const loginShow = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(3);
    expect(requestRoundId(loaded, 2)).toBe("001");
    settleRequest(loaded, 2, { data: shareCardData({ user_id: SHARER_ID, round_id: "001" }) });
    await loginShow;
    expect(loaded.page.data.selectedRoundId).toBe("001");
  });

  it("keeps 001 through catalog preview, forwarding, receiver and a second forward", async () => {
    const preview = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = preview.page.onLoad({ ...QUERY, round_id: "001" });
    settleRequest(preview, 0, {
      data: shareCardData({ user_id: USER_A, round_id: "001", share_token: "sig-001" }),
    });
    await loading;
    expect(requestRoundId(preview, 0)).toBe("001");

    const firstShare = preview.page.onShareAppMessage();
    expect(firstShare.path).toContain("round_id=001");
    const queryString = firstShare.path.split("?")[1];
    const receiver = integratedPage({ stored: {} });
    const receiverLoading = receiver.page.onLoad(
      Object.fromEntries(new URLSearchParams(queryString)),
    );
    settleRequest(receiver, 0, {
      data: shareCardData({ user_id: USER_A, round_id: "001", share_token: "sig-001" }),
    });
    await receiverLoading;
    expect(receiver.page.data.mode).toBe("receiver");
    expect(requestRoundId(receiver, 0)).toBe("001");

    const secondShare = receiver.page.onShareAppMessage();
    expect(secondShare.path).toContain("round_id=001");
  });

  it.each(["http", "cloud"])("invalid long numeric rounds make zero network calls (%s)", async (transport) => {
    const loaded = integratedPage({ transport, stored: {} });
    await loaded.page.onLoad({ ...QUERY, round_id: "12345" });
    expect(loaded.requests).toHaveLength(0);
    expect(loaded.page.data.state).toBe("error");
    expect(loaded.page.data.errorKind).toBe("badParams");
  });
});

describe("share-card first identity confirmation and temporary account loss (R15)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function receiverPayload(overrides = {}) {
    return shareCardData({
      user_id: SHARER_ID,
      display_name: "Sharer",
      matches: [integratedMatch()],
      ...overrides,
    });
  }

  it("a first-page response confirms the in-flight request and page identity in place", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    loaded.store.set("auth_user_id", SHARER_ID);
    settleRequest(loaded, 0, { data: receiverPayload() });
    await loading;

    expect(loaded.page.authUserId).toBe(SHARER_ID);
    expect(loaded.page.requestContext.authUserId).toBe(SHARER_ID);
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.requests).toHaveLength(1);
  });

  it("a silent response confirms the request and page identity without a new card request", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, { data: receiverPayload() });
    await loading;
    expect(loaded.page.ownerView).toBe(false);

    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    loaded.store.set("auth_user_id", SHARER_ID);
    settleRequest(loaded, 1, { data: receiverPayload() });
    await show;

    expect(loaded.page.authUserId).toBe(SHARER_ID);
    expect(loaded.page.requestContext.authUserId).toBe(SHARER_ID);
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.requests).toHaveLength(2);
  });

  it("keeps the confirmed owner after the cache is removed and never pre-fills either tap", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    loaded.store.set("auth_user_id", SHARER_ID);
    settleRequest(loaded, 0, { data: receiverPayload() });
    await loading;

    loaded.store.delete("auth_user_id");
    loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "match-open" } } });
    expect(loaded.navs.at(-1)[1]).toBe("/pages/match-detail/match-detail?match_id=match-open");
    loaded.page.onFollowTap({ currentTarget: { dataset: { matchId: "match-open" } } });
    expect(loaded.navs.at(-1)[1]).toBe("/pages/match-detail/match-detail?match_id=match-open");
    expect(loaded.requests).toHaveLength(1);
  });

  it("A to empty keeps ownership; A to empty to B clears once and reloads once", async () => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    loaded.store.set("auth_user_id", SHARER_ID);
    settleRequest(loaded, 0, { data: receiverPayload() });
    await loading;

    loaded.store.delete("auth_user_id");
    await loaded.page.onShow();
    expect(loaded.requests).toHaveLength(1);
    expect(loaded.page.ownerView).toBe(true);

    loaded.store.set("auth_user_id", USER_B);
    await loaded.page.onShow();
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(2));
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.page.cardInFlight).toBe(true);
  });

  it("a confirmed friend keeps pre-fill before the deadline but not after it", async () => {
    const friendOpen = integratedPage({ stored: { auth_user_id: USER_A } });
    const loading = friendOpen.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(friendOpen, 0, { data: receiverPayload() });
    await loading;
    expect(friendOpen.page.data.card.matches[0].canFollow).toBe(true);
    friendOpen.page.onMatchTap({ currentTarget: { dataset: { matchId: "match-open" } } });
    expect(friendOpen.navs.at(-1)[1]).toBe(
      "/pages/match-detail/match-detail?match_id=match-open&prefill_home=2&prefill_away=1",
    );

    const friendClosed = integratedPage({ stored: { auth_user_id: USER_A } });
    const closedLoading = friendClosed.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(friendClosed, 0, {
      data: receiverPayload({
        matches: [integratedMatch({ prediction_deadline_at: "2026-11-15T14:00:00.000Z" })],
      }),
    });
    await closedLoading;
    expect(friendClosed.page.data.card.matches[0].canFollow).toBe(false);
    friendClosed.page.onMatchTap({ currentTarget: { dataset: { matchId: "match-open" } } });
    expect(friendClosed.navs.at(-1)[1]).toBe("/pages/match-detail/match-detail?match_id=match-open");
  });

  it("preview mode always keeps the owner view", async () => {
    const loaded = integratedPage({ stored: { auth_user_id: USER_B } });
    const loading = loaded.page.onLoad({ ...QUERY });
    settleRequest(loaded, 0, { data: shareCardData({ user_id: USER_B, matches: [integratedMatch()] }) });
    await loading;
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
  });
});

describe("share-card recovered identity with failed profile (R16)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function openReceiverProfile() {
    const loaded = integratedPage({ stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(2));
    loaded.store.set("auth_user_id", SHARER_ID);
    return loaded;
  }

  const PROFILE_RESULTS = [
    { label: "200 A conflict", result: { data: { user_id: USER_A } } },
    { label: "200 B", result: { data: { user_id: SHARER_ID } } },
    { label: "200 no data", result: { data: undefined } },
    { label: "200 missing user_id", result: { data: {} } },
    { label: "401", result: { status: 401, code: "UNAUTHORIZED", message: "需要重新登录" } },
    { label: "429", result: { status: 429, code: "RATE_LIMITED", message: "太频繁" } },
    { label: "500", result: { status: 500, code: "SERVER_ERROR", message: "boom" } },
    { label: "network fail", result: { status: 0, code: "NETWORK_ERROR", message: "网络异常" } },
  ];

  it.each(PROFILE_RESULTS)("$label keeps the recovered cache identity and recomputes owner view", async ({ result }) => {
    const loaded = await openReceiverProfile();
    settleRequest(loaded, 1, result);
    await flushMicrotasks();

    expect(loaded.store.get("auth_user_id")).toBe(SHARER_ID);
    expect(identityWriteCount(loaded)).toBe(0);
    expect(loaded.page.authUserId).toBe(SHARER_ID);
    expect(loaded.page.requestContext.authUserId).toBe(SHARER_ID);
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(loaded.requests).toHaveLength(2);

    loaded.page.onMatchTap({ currentTarget: { dataset: { matchId: "match-open" } } });
    expect(loaded.navs.at(-1)[1]).toBe("/pages/match-detail/match-detail?match_id=match-open");
  });

  it("a real profile reject with a recovered cache identity recomputes owner view", async () => {
    let rejectProfile = null;
    const getMyProfile = vi.fn(() => new Promise((_resolve, reject) => {
      rejectProfile = reject;
    }));
    const loaded = loadPage({
      getShareCardForUser: vi.fn(async () => ({
        statusCode: 200,
        data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
      })),
      getMyProfile,
      stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION },
    });
    await loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    await vi.waitFor(() => expect(rejectProfile).toBeTypeOf("function"));
    loaded.store.set("auth_user_id", SHARER_ID);
    rejectProfile(new Error("network"));
    await vi.waitFor(() => expect(loaded.page.ownerView).toBe(true));
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(identityWriteCount(loaded)).toBe(0);
    expect(getMyProfile).toHaveBeenCalledTimes(1);
  });

  it("an unknown cache with a failed profile stays friend-viewed", async () => {
    const loaded = integratedPage({ stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(2));
    settleRequest(loaded, 1, { status: 500, code: "SERVER_ERROR" });
    await flushMicrotasks();
    expect(loaded.store.get("auth_user_id")).toBeUndefined();
    expect(loaded.page.ownerView).toBe(false);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(true);
  });

  it("an unknown cache with a valid profile writes once and recomputes immediately", async () => {
    const loaded = integratedPage({ stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION } });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(2));
    settleRequest(loaded, 1, { data: { user_id: SHARER_ID } });
    await flushMicrotasks();
    expect(loaded.store.get("auth_user_id")).toBe(SHARER_ID);
    expect(identityWriteCount(loaded)).toBe(1);
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
  });

  it("a previously confirmed A with a live B reloads instead of keeping the card", async () => {
    const loaded = await openReceiverProfile();
    loaded.page.onShow();
    loaded.page.authUserId = USER_A;
    loaded.store.set("auth_user_id", USER_B);
    settleRequest(loaded, 1, { data: { user_id: SHARER_ID } });
    await vi.waitFor(() => expect(loaded.requests).toHaveLength(3));
    expect(loaded.page.data.card).toBeNull();
    expect(loaded.page.cardInFlight).toBe(true);
  });

  it.each([
    { label: "429", result: { status: 429, code: "RATE_LIMITED", message: "太频繁" } },
    { label: "500", result: { status: 500, code: "SERVER_ERROR", message: "boom" } },
  ])("a silent $label after external first confirmation keeps the owner view", async ({ result }) => {
    const loaded = integratedPage({ stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    settleRequest(loaded, 0, {
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(loaded.requests).toHaveLength(2);
    loaded.store.set("auth_user_id", SHARER_ID);
    settleRequest(loaded, 1, result);
    await show;
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(loaded.requests).toHaveLength(2);
    expect(loaded.page.deadlineTimer !== undefined).toBe(true);
  });

  it("a silent real reject after external first confirmation keeps the owner view", async () => {
    const deferred = [];
    const getShareCardForUser = vi.fn(() => new Promise((resolve, reject) => {
      deferred.push({ resolve, reject });
    }));
    const loaded = loadPage({ getShareCardForUser, stored: {} });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    deferred[0].resolve({
      statusCode: 200,
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [integratedMatch()] }),
    });
    await loading;
    loaded.page.onShow();
    loaded.page.onHide();
    const show = loaded.page.onShow();
    expect(getShareCardForUser).toHaveBeenCalledTimes(2);
    loaded.store.set("auth_user_id", SHARER_ID);
    deferred[1].reject(new Error("network"));
    await show;
    expect(loaded.page.ownerView).toBe(true);
    expect(loaded.page.data.card.matches[0].canFollow).toBe(false);
    expect(getShareCardForUser).toHaveBeenCalledTimes(2);
  });
});

describe("share-card favorite team and profile completion guards (R14)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function hydrationPayload(overrides = {}) {
    return shareCardData({
      user_id: USER_A,
      display_name: "A",
      favorite_team_id: "team-remote-x",
      matches: [],
      ...overrides,
    });
  }

  function createHydrationEnv(path) {
    const deferred = [];
    let generation = 0;
    let resolveTeams;
    let resolveRemote;
    let rejectRemote;
    const getMyShareCard = vi.fn(() => new Promise((resolve, reject) => {
      deferred.push({ resolve, reject });
    }));
    const listTeams = path === "http-500"
      ? vi.fn(() => new Promise((resolve) => { resolveTeams = resolve; }))
      : vi.fn(async () => ({ statusCode: 200, data: { items: [] } }));
    const teamsRemote = path === "null"
      ? vi.fn(() => new Promise((resolve) => { resolveRemote = resolve; }))
      : path === "reject"
        ? vi.fn(() => new Promise((_resolve, reject) => { rejectRemote = reject; }))
        : path === "success"
          ? vi.fn(async () => ({
            favoriteTeamId: "team-remote-x",
            favoriteTeamText: "远端队",
            favoriteTeamLogo: "",
          }))
          : undefined;
    const loaded = loadPage({
      getMyShareCard,
      listTeams,
      teamsRemote,
      stored: { auth_user_id: USER_A },
      authService: { getLoginGeneration: () => generation },
    });
    return {
      loaded,
      deferred,
      getMyShareCard,
      settleTeams() {
        if (path === "http-500") resolveTeams({ statusCode: 500, code: "SERVER_ERROR" });
        else if (path === "null") resolveRemote(null);
        else if (path === "reject") rejectRemote(new Error("network"));
      },
      bumpGeneration() { generation += 1; },
    };
  }

  async function startHydration(env) {
    const loading = env.loaded.page.onLoad({ ...QUERY });
    env.deferred[0].resolve({ statusCode: 200, data: hydrationPayload() });
    await vi.waitFor(() => expect(env.loaded.page.data.state).toBe("card"));
    await flushMicrotasks();
    env.loaded.page.onShow();
  }

  const IDENTITY_MODES = [
    { label: "same-generation A to B", mode: "account" },
    { label: "generation change with the same id", mode: "generation" },
  ];
  const FAILURE_PATHS = ["http-500", "null", "reject"];
  const identityCases = [];
  for (const path of FAILURE_PATHS) {
    for (const identity of IDENTITY_MODES) {
      for (const visibility of ["visible", "hidden"]) identityCases.push({ path, identity, visibility });
    }
  }

  it.each(identityCases)("$path / $identity.label / $visibility invalidates the old card and reloads once", async ({ path, identity, visibility }) => {
    const env = createHydrationEnv(path);
    await startHydration(env);
    expect(env.getMyShareCard).toHaveBeenCalledTimes(1);

    if (visibility === "hidden") env.loaded.page.onHide();
    if (identity.mode === "account") env.loaded.store.set("auth_user_id", USER_B);
    else env.bumpGeneration();
    env.settleTeams();
    await flushMicrotasks();

    if (visibility === "hidden") {
      await vi.waitFor(() => expect(env.loaded.page.data.card).toBeNull());
      expect(env.getMyShareCard).toHaveBeenCalledTimes(1);
      expect(env.loaded.page.pendingContextReload).toBe(true);
      expect(env.loaded.page.cardInFlight).toBe(false);
      env.loaded.page.onShow();
    }
    await vi.waitFor(() => expect(env.getMyShareCard).toHaveBeenCalledTimes(2));
    expect(env.loaded.page.data.card).toBeNull();
    expect(env.loaded.page.data.state).toBe("loading");
    expect(env.loaded.page.cardInFlight).toBe(true);
    expect(env.loaded.page.pendingContextReload).toBe(false);
    expect(env.loaded.page.rawPayload).toBeNull();
    expect(env.loaded.page.ownerView).toBe(false);
    expect(env.loaded.page.deadlineTimer).toBeNull();
    expect(env.loaded.shareMenus.at(-1)[0]).toBe("hideShareMenu");

    const expectedName = identity.mode === "account" ? "B" : "A";
    const expectedId = identity.mode === "account" ? USER_B : USER_A;
    env.deferred[1].resolve({
      statusCode: 200,
      data: hydrationPayload({ user_id: expectedId, display_name: expectedName }),
    });
    await vi.waitFor(() => expect(env.loaded.page.data.card?.displayName).toBe(expectedName));
    expect(env.loaded.page.cardInFlight).toBe(false);
  });

  const sameAccountPaths = [...FAILURE_PATHS, "success"];
  it.each(sameAccountPaths)("$path without an identity change keeps the card and placeholder data", async (path) => {
    const env = createHydrationEnv(path);
    await startHydration(env);
    env.settleTeams();
    await flushMicrotasks();
    expect(env.getMyShareCard).toHaveBeenCalledTimes(1);
    expect(env.loaded.page.data.state).toBe("card");
    expect(env.loaded.page.data.card).not.toBeNull();
    expect(env.loaded.page.cardInFlight).toBe(false);
    if (path === "success") {
      expect(env.loaded.page.data.card.favoriteTeamText).toBe("远端队");
    }
  });

  const stalePaths = ["success", "null", "reject"];
  const staleCases = [];
  for (const path of stalePaths) for (const action of ["stale", "unload"]) staleCases.push({ path, action });

  it.each(staleCases)("$path callback after $action has zero side effects", async ({ path, action }) => {
    const env = createHydrationEnv(path);
    await startHydration(env);
    let nextCard;
    if (action === "stale") {
      nextCard = env.loaded.page.onRetry();
      expect(env.getMyShareCard).toHaveBeenCalledTimes(2);
    } else {
      env.loaded.page.onUnload();
    }
    const setData = vi.spyOn(env.loaded.page, "setData");
    const writes = env.loaded.writes.length;
    const menus = env.loaded.shareMenus.length;
    env.settleTeams();
    await flushMicrotasks();
    expect(setData).not.toHaveBeenCalled();
    expect(env.loaded.writes.length).toBe(writes);
    expect(env.loaded.shareMenus.length).toBe(menus);
    expect(env.getMyShareCard).toHaveBeenCalledTimes(action === "stale" ? 2 : 1);
    if (action === "stale") {
      expect(env.loaded.page.cardInFlight).toBe(true);
      env.deferred[1].resolve({ statusCode: 200, data: hydrationPayload({ display_name: "New" }) });
      await vi.waitFor(() => expect(env.loaded.page.data.state).toBe("card"));
    }
  });

  it.each([
    { label: "visible", hidden: false, expectedCalls: 2 },
    { label: "hidden", hidden: true, expectedCalls: 1 },
  ])("a real profile reject with a generation change is invalidated ($label)", async ({ hidden, expectedCalls }) => {
    let generation = 0;
    let rejectProfile;
    let resolveCard;
    const getShareCardForUser = vi.fn(() => new Promise((resolve) => {
      resolveCard = resolve;
    }));
    const getMyProfile = vi.fn(() => new Promise((_resolve, reject) => {
      rejectProfile = reject;
    }));
    const loaded = loadPage({
      getShareCardForUser,
      getMyProfile,
      stored: { [AUTH_SESSION_STORAGE_KEY]: ACTIVE_SESSION },
      authService: { getLoginGeneration: () => generation },
    });
    const loading = loaded.page.onLoad({ user_id: SHARER_ID, ...QUERY, share_token: "tok" });
    resolveCard({
      statusCode: 200,
      data: shareCardData({ user_id: SHARER_ID, display_name: "Sharer", matches: [] }),
    });
    await loading;
    loaded.page.onShow();
    if (hidden) loaded.page.onHide();
    generation += 1;
    rejectProfile(new Error("network"));
    await flushMicrotasks();
    expect(getShareCardForUser).toHaveBeenCalledTimes(expectedCalls);
    if (hidden) {
      expect(loaded.page.pendingContextReload).toBe(true);
      expect(loaded.page.data.card).toBeNull();
    } else {
      expect(loaded.page.cardInFlight).toBe(true);
    }
  });
});
