import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const savedPage = Object.getOwnPropertyDescriptor(globalThis, "Page");
const savedWx = Object.getOwnPropertyDescriptor(globalThis, "wx");

function loadCommonJs(file, requires) {
  const module = { exports: {} };
  const factory = runInThisContext(
    `(function(module, exports, require) {\n${readFileSync(file, "utf8")}\n})`,
    { filename: file },
  );
  factory(module, module.exports, (id) => {
    if (Object.hasOwn(requires, id)) return requires[id];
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
    if (id === "../../utils/freshness.js") {
      return loadCommonJs(join(HERE, "..", "..", "utils", "freshness.js"), {});
    }
    if (id === "../../utils/match-snapshot.js") {
      return loadCommonJs(join(HERE, "..", "..", "utils", "match-snapshot.js"), {});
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
  return module.exports;
}

function loadPage({ detail, crowd, submit, getLoginGeneration } = {}) {
  const pageConfig = {};
  let loginGeneration = 0;
  const authRestoredListeners = new Set();
  Object.defineProperty(globalThis, "Page", {
    value: (config) => Object.assign(pageConfig, config),
    configurable: true,
  });
  const getMatchCrowd = vi.fn(
    crowd ||
      (async () => ({
        statusCode: 200,
        data: {
          status: "available",
          distribution: { home: 50, draw: 25, away: 25 },
          granularity: 5,
          min_predictions: 20,
        },
      })),
  );
  const getMatchDetail = vi.fn(
    detail ||
      (async () => ({
        statusCode: 200,
        data: {
          match_id: "match-1",
          match_status: "scheduled",
          can_predict: true,
          can_predict_reason: null,
          regular_home_score: null,
          regular_away_score: null,
          my_prediction: null,
          home_team: { team_id: "t1", name: "Arsenal FC", name_zh: "阿森纳", logo_url: null },
          away_team: { team_id: "t2", name: "Chelsea FC", name_zh: "切尔西", logo_url: null },
        },
      })),
  );
  const submitPrediction = vi.fn(submit || (async () => ({ statusCode: 201 })));
  let keyCounter = 0;
  const copy = loadCommonJs(join(HERE, "..", "..", "utils", "crowd-copy.js"), {});
  const vm = loadCommonJs(join(HERE, "..", "..", "utils", "crowd-view-model.js"), { "./crowd-copy.js": copy });
  const presentation = loadCommonJs(join(HERE, "..", "..", "utils", "match-presentation.js"), {});
  loadCommonJs(join(HERE, "match-detail.js"), {
    "../../services/matches.js": { getMatchDetail, getMatchCrowd },
    "../../services/predictions.js": { createUuidV4: () => `uuid-${++keyCounter}`, submitPrediction },
    "../../services/auth.js": {
      getLoginGeneration: getLoginGeneration || (() => loginGeneration),
      onAuthRestored(listener) {
        authRestoredListeners.add(listener);
        return () => authRestoredListeners.delete(listener);
      },
    },
    "../../utils/team-presentation.js": {
      presentTeam: (team) => ({
        teamId: team && team.team_id,
        nameZh: (team && (team.name_zh || team.name)) || "球队",
        logo: "",
        missing: false,
      }),
    },
    "../../utils/crowd-view-model.js": vm,
    "../../utils/crowd-copy.js": copy,
    "../../utils/match-presentation.js": presentation,
  });
  const page = Object.assign({}, pageConfig, {
    data: JSON.parse(JSON.stringify(pageConfig.data)),
    setData(patch) {
      Object.assign(this.data, patch);
    },
  });
  return {
    page,
    getMatchCrowd,
    getMatchDetail,
    submitPrediction,
    triggerAuthRestored() {
      for (const listener of [...authRestoredListeners]) listener({ statusCode: 200 });
    },
    bumpLoginGeneration() {
      loginGeneration += 1;
    },
  };
}

afterEach(() => {
  for (const [key, descriptor] of [["Page", savedPage], ["wx", savedWx]]) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

describe("match detail copy-bet prefill (Q-PLAN-3)", () => {
  it("accepts match_id query param and prefills valid 0..20 integer scores without auto-submitting", async () => {
    const { page, getMatchDetail, submitPrediction } = loadPage();
    await page.onLoad({ match_id: "match-1", prefill_home: "2", prefill_away: "1" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));

    expect(getMatchDetail).toHaveBeenCalledWith("match-1");
    expect(page.data.canSubmit).toBe(true);
    expect(page.data.homeScore).toBe(2);
    expect(page.data.awayScore).toBe(1);
    expect(page.data.derivedResultText).toBe("主胜");
    expect(page.data.prefillBannerText).toBe("已为你预填分享卡预测 2 : 1，可调整后提交");
    expect(submitPrediction).not.toHaveBeenCalled();

    const wxml = readFileSync(join(HERE, "match-detail.wxml"), "utf8");
    const wxss = readFileSync(join(HERE, "match-detail.wxss"), "utf8");
    expect(wxml).toContain("/assets/images/baseline-pitch.webp");
    expect(wxml).toContain("prefill-banner");
    expect(wxml).toContain("{{prefillBannerText}}");
    expect(wxml).toContain("score-bug");
    expect(wxss).toContain("var(--surface-solid)");
    expect(wxss).toContain("var(--surface-solid-dark)");

    // User can still confirm and submit
    await page.onSubmit();
    expect(submitPrediction).toHaveBeenCalledWith(
      expect.objectContaining({
        matchId: "match-1",
        homeScore: 2,
        awayScore: 1,
      }),
    );
    expect(page.data.prefillBannerText).toBe("");
  });

  it("supports boundary values 0 and 20 and preserves id param compatibility", async () => {
    const { page } = loadPage();
    await page.onLoad({ id: "match-1", prefill_home: "0", prefill_away: "20" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));

    expect(page.data.homeScore).toBe(0);
    expect(page.data.awayScore).toBe(20);
    expect(page.data.derivedResultText).toBe("客胜");
  });

  it.each([
    { prefill_home: "-1", prefill_away: "1" },
    { prefill_home: "21", prefill_away: "0" },
    { prefill_home: "1.5", prefill_away: "0" },
    { prefill_home: "abc", prefill_away: "2" },
    { prefill_home: "2", prefill_away: "" },
    { prefill_home: "2" },
    { prefill_away: "1" },
  ])("silently ignores invalid or incomplete prefill pair %j", async (prefill) => {
    const { page } = loadPage();
    await page.onLoad({ match_id: "match-1", ...prefill });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));

    expect(page.data.homeScore).toBe(0);
    expect(page.data.awayScore).toBe(0);
    expect(page.data.derivedResultText).toBe("平局");
    expect(page.data.prefillBannerText).toBe("");
    expect(page.data.formError).toBe("");
  });

  it("does not overwrite when user already submitted or match is closed", async () => {
    const alreadySubmitted = loadPage({
      detail: async () => ({
        statusCode: 200,
        data: {
          match_id: "match-1",
          match_status: "scheduled",
          can_predict: false,
          can_predict_reason: "ALREADY_SUBMITTED",
          my_prediction: {
            prediction_id: "p-1",
            pred_home_score: 0,
            pred_away_score: 0,
            derived_result: "DRAW",
            submitted_at: "2026-08-08T10:00:00.000Z",
            match_score: null,
            wdl_hit: null,
            exact_hit: null,
          },
          home_team: {},
          away_team: {},
        },
      }),
    });
    await alreadySubmitted.page.onLoad({ match_id: "match-1", prefill_home: "3", prefill_away: "2" });
    await vi.waitFor(() => expect(alreadySubmitted.page.data.state).toBe("ready"));
    expect(alreadySubmitted.page.data.canSubmit).toBe(false);
    expect(alreadySubmitted.page.data.homeScore).toBe(0);
    expect(alreadySubmitted.page.data.awayScore).toBe(0);
    expect(alreadySubmitted.page.data.prefillBannerText).toBe("");
    expect(alreadySubmitted.page.data.myPredictionScore).toBe("0 : 0");

    const closed = loadPage({
      detail: async () => ({
        statusCode: 200,
        data: {
          match_id: "match-1",
          match_status: "live",
          can_predict: false,
          can_predict_reason: "CLOSED",
          my_prediction: null,
          home_team: {},
          away_team: {},
        },
      }),
    });
    await closed.page.onLoad({ match_id: "match-1", prefill_home: "3", prefill_away: "2" });
    await vi.waitFor(() => expect(closed.page.data.state).toBe("ready"));
    expect(closed.page.data.homeScore).toBe(0);
    expect(closed.page.data.awayScore).toBe(0);
  });

  it("preserves user score edits on onShow refresh and clears prefill draft when loginGeneration changes", async () => {
    const { page, bumpLoginGeneration } = loadPage();
    await page.onLoad({ match_id: "match-1", prefill_home: "2", prefill_away: "1" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));
    expect(page.data.homeScore).toBe(2);
    expect(page.data.awayScore).toBe(1);

    // User tweaks score and triggers onShow refresh under same loginGeneration
    page.onScoreStep({ currentTarget: { dataset: { side: "home", delta: 1 } } });
    expect(page.data.homeScore).toBe(3);
    await page.onShow(); // first onShow marks hasShown
    await page.onShow(); // second onShow refreshes detail
    expect(page.data.homeScore).toBe(3);
    expect(page.data.awayScore).toBe(1);

    // Switching account increments loginGeneration and clears prefill draft
    bumpLoginGeneration();
    await page.onShow();
    expect(page.data.homeScore).toBe(0);
    expect(page.data.awayScore).toBe(0);
    expect(page.data.prefillBannerText).toBe("");
    expect(page.prefillScores).toBeNull();
  });

  it("clears pending unapplied prefill draft when loginGeneration changes before detail returns", async () => {
    let resolveDetail;
    const getMatchDetail = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveDetail = r; }))
      .mockResolvedValue({
        statusCode: 200,
        data: {
          match_id: "match-1",
          match_status: "scheduled",
          can_predict: true,
          can_predict_reason: null,
          my_prediction: null,
          home_team: {},
          away_team: {},
        },
      });
    const { page, bumpLoginGeneration } = loadPage({ detail: getMatchDetail });

    const first = page.onLoad({ match_id: "match-1", prefill_home: "4", prefill_away: "2" });
    bumpLoginGeneration();
    resolveDetail({
      statusCode: 200,
      data: {
        match_id: "match-1",
        match_status: "scheduled",
        can_predict: true,
        can_predict_reason: null,
        my_prediction: null,
        home_team: {},
        away_team: {},
      },
    });
    await first;
    await vi.waitFor(() => expect(getMatchDetail).toHaveBeenCalledTimes(2));

    expect(page.data.homeScore).toBe(0);
    expect(page.data.awayScore).toBe(0);
  });

  it("[CR50-04] applies share-card prefill once after cold-start onAuthRestored and never overwrites user edits", async () => {
    const getMatchDetail = vi.fn()
      .mockResolvedValueOnce({
        statusCode: 200,
        data: {
          match_id: "match-1",
          match_status: "scheduled",
          can_predict: false,
          can_predict_reason: "AUTH_REQUIRED",
          my_prediction: null,
          home_team: {},
          away_team: {},
        },
      })
      .mockResolvedValue({
        statusCode: 200,
        data: {
          match_id: "match-1",
          match_status: "scheduled",
          can_predict: true,
          can_predict_reason: null,
          my_prediction: null,
          home_team: {},
          away_team: {},
        },
      });
    const { page, triggerAuthRestored } = loadPage({ detail: getMatchDetail });

    await page.onLoad({ match_id: "match-1", prefill_home: "2", prefill_away: "1" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));
    expect(page.data.canSubmit).toBe(false);
    expect(page.data.homeScore).toBe(0);
    expect(page.data.awayScore).toBe(0);

    // Auth restores -> reload -> prefill applied once
    triggerAuthRestored();
    await vi.waitFor(() => expect(page.data.canSubmit).toBe(true));
    expect(page.data.homeScore).toBe(2);
    expect(page.data.awayScore).toBe(1);
    expect(page.data.prefillBannerText).toBe("已为你预填分享卡预测 2 : 1，可调整后提交");

    // User edits score -> subsequent auth restored / reload must NOT overwrite user's edited score
    page.onScoreStep({ currentTarget: { dataset: { side: "home", delta: 1 } } });
    expect(page.data.homeScore).toBe(3);
    expect(page.data.awayScore).toBe(1);

    triggerAuthRestored();
    await vi.waitFor(() => expect(getMatchDetail).toHaveBeenCalledTimes(3));
    expect(page.data.homeScore).toBe(3);
    expect(page.data.awayScore).toBe(1);
  });

  it("[CR50-17] disables score steppers while submitting, restores after failure, and preserves 0..20 bounds", async () => {
    const wxml = readFileSync(join(HERE, "match-detail.wxml"), "utf8");
    const stepButtons = wxml.match(/<button[^>]*class="step-btn"[^>]*>/g) || [];
    expect(stepButtons).toHaveLength(4);
    for (const btn of stepButtons) {
      expect(btn).toContain('disabled="{{submitting}}"');
    }

    let resolveSubmit;
    const submitPrediction = vi.fn(() => new Promise((r) => { resolveSubmit = r; }));
    const { page } = loadPage({ submit: submitPrediction });
    await page.onLoad({ match_id: "match-1", prefill_home: "2", prefill_away: "1" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));
    expect(page.hasUserEditedScore).toBe(false);

    // Start in-flight submission
    const pendingSubmit = page.onSubmit();
    expect(page.data.submitting).toBe(true);

    // Stepping while submitting must be ignored
    page.onScoreStep({ currentTarget: { dataset: { side: "home", delta: 1 } } });
    page.onScoreStep({ currentTarget: { dataset: { side: "away", delta: 2 } } });
    expect(page.data.homeScore).toBe(2);
    expect(page.data.awayScore).toBe(1);
    expect(page.data.derivedResultText).toBe("主胜");
    expect(page.hasUserEditedScore).toBe(false);

    // Submission fails -> stepper works again and respects 0..20 bounds
    resolveSubmit({ statusCode: 500, code: "INTERNAL", message: "请重试" });
    await pendingSubmit;
    expect(page.data.submitting).toBe(false);

    page.onScoreStep({ currentTarget: { dataset: { side: "away", delta: 1 } } });
    expect(page.data.awayScore).toBe(2);
    expect(page.data.derivedResultText).toBe("平局");
    expect(page.hasUserEditedScore).toBe(true);

    page.setData({ homeScore: 0, awayScore: 20 });
    page.onScoreStep({ currentTarget: { dataset: { side: "home", delta: -1 } } });
    page.onScoreStep({ currentTarget: { dataset: { side: "away", delta: 1 } } });
    expect(page.data.homeScore).toBe(0);
    expect(page.data.awayScore).toBe(20);
  });

  it("[F5 + F7 + F13] moves scoreLine below faceoff, uses colon separator for regularScoreText, and binds monogram placeholders", async () => {
    const wxml = readFileSync(join(HERE, "match-detail.wxml"), "utf8");
    const wxss = readFileSync(join(HERE, "match-detail.wxss"), "utf8");

    expect(wxml).toContain('<view wx:if="{{scoreLine}}" class="score-line">{{scoreLine}}</view>');
    expect(wxml.indexOf('<view wx:if="{{scoreLine}}" class="score-line">')).toBeGreaterThan(wxml.indexOf("</view>\n\n        <view wx:if=\"{{scoreLine}}\"") - 10);
    const scoreBugMatch = wxml.match(/<view class="score-bug[\s\S]*?<\/view>/)[0];
    expect(scoreBugMatch).not.toContain("scoreLine");
    expect(wxss).toMatch(/\.score-line\s*\{[^}]*text-align:\s*center;/);
    expect(wxml).toContain("homeIsPlaceholder");
    expect(wxml).toContain("team-crest-monogram");
    expect(wxml).toContain("stepper-team-monogram");

    const { page } = loadPage({
      detail: async () => ({
        statusCode: 200,
        data: {
          match_id: "match-pen",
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
          my_prediction: null,
          home_team: {},
          away_team: {},
        },
      }),
    });
    await page.onLoad({ id: "match-pen" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));
    expect(page.data.regularScoreText).toBe("1 : 1");
    expect(page.data.scoreLine).toBe("90分钟 1 : 1 · 加时 1 : 1 · 点球 4 : 3");
  });

  it("shows the live score in the score bug while the match is live", async () => {
    const { page } = loadPage({
      detail: async () => ({
        statusCode: 200,
        data: {
          match_id: "match-live",
          match_status: "live",
          live_phase: "second_half",
          display_minute: 63,
          live_home_score: 1,
          live_away_score: 8,
          regular_home_score: null,
          regular_away_score: null,
          can_predict: false,
          can_predict_reason: "CLOSED",
          my_prediction: null,
          home_team: {},
          away_team: {},
        },
      }),
    });
    await page.onLoad({ id: "match-live" });
    await vi.waitFor(() => expect(page.data.state).toBe("ready"));
    expect(page.data.hasDisplayScore).toBe(true);
    expect(page.data.displayScoreHome).toBe(1);
    expect(page.data.displayScoreAway).toBe(8);
    expect(page.data.regularScoreText).toBe("1 : 8");
  });
});
