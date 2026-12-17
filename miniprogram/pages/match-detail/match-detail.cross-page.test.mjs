import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PAGES = join(ROOT, "pages");
const USER_A = "aaaaaaaa-1111-4111-8111-111111111111";
const USER_B = "bbbbbbbb-2222-4222-8222-222222222222";
const DIRTY_KEY = "my_predictions_dirty";

const savedPage = Object.getOwnPropertyDescriptor(globalThis, "Page");
const savedWx = Object.getOwnPropertyDescriptor(globalThis, "wx");

function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
}

function loadCommonJs(file, requires) {
  const module = { exports: {} };
  const factory = runInThisContext(`(function(module, exports, require) {\n${readFileSync(file, "utf8")}\n})`, { filename: file });
  factory(module, module.exports, (id) => {
    if (Object.hasOwn(requires, id)) return requires[id];
    if (id === "../../utils/freshness.js") return loadUtil("freshness.js");
    if (id === "../../utils/match-snapshot.js") return loadUtil("match-snapshot.js");
    throw new Error(`Unexpected require: ${id}`);
  });
  return module.exports;
}

function loadUtil(name, requires = {}) {
  return loadCommonJs(join(ROOT, "utils", name), requires);
}

function instantiate(config) {
  const page = Object.assign({}, config);
  page.data = JSON.parse(JSON.stringify(config.data || {}));
  page.setData = function setData(patch) { Object.assign(this.data, patch); };
  return page;
}

function captureConfig(pageFile, requires) {
  let config = null;
  setGlobal("Page", (value) => { config = value; });
  loadCommonJs(pageFile, requires);
  if (!config) throw new Error(`${pageFile} 未调用 Page()`);
  return config;
}

function prediction(id = "pred-1") {
  return {
    prediction_id: id,
    match_id: "match-1",
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: 12,
    home_team_id: "f490a3bf-b29f-42ce-a5bc-3cb67ad2baee",
    away_team_id: "e575463d-244b-461b-9b17-dd49f90adb4c",
    kickoff_at: "2026-11-15T15:00:00.000Z",
    pred_home_score: 2,
    pred_away_score: 1,
    match_status: "finished",
    regular_home_score: 2,
    regular_away_score: 1,
    match_score: 12,
    wdl_hit: true,
    exact_hit: true,
  };
}

function listResult(items) {
  return { statusCode: 200, data: { items, page: { has_more: false, next_cursor: null } } };
}

function detailResult() {
  return {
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
  };
}

async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function createEnv() {
  const storage = new Map();
  setGlobal("wx", {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key),
    navigateTo: vi.fn(),
    switchTab: vi.fn(),
    redirectTo: vi.fn(),
    navigateBack: vi.fn(),
  });

  const authStorage = loadUtil("auth-storage.js");
  const predictionsDirty = loadUtil("predictions-dirty.js");
  const state = { generation: 0 };
  const auth = {
    getLoginGeneration: () => state.generation,
    onAuthRestored: () => () => {},
  };
  const teamRegistry = loadUtil("team-registry.js");
  const logoRegistry = loadUtil("logo-registry.js", { "./team-registry.js": teamRegistry });
  const teamPresentation = loadUtil("team-presentation.js", {
    "./team-registry.js": teamRegistry,
    "./logo-registry.js": logoRegistry,
  });
  const matchPresentation = loadUtil("match-presentation.js");
  const roundIdUtil = loadUtil("round-id.js");
  const crowdCopy = loadUtil("crowd-copy.js");
  const crowdViewModel = loadUtil("crowd-view-model.js", { "./crowd-copy.js": crowdCopy });

  const submitCalls = [];
  const submitPrediction = vi.fn(() => new Promise((resolve, reject) => {
    submitCalls.push({ resolve, reject });
  }));
  let detailKey = 0;
  const getMatchDetail = vi.fn(async () => detailResult());
  const getMatchCrowd = vi.fn(async () => ({ statusCode: 404, code: "NO_CROWD" }));

  const detailConfig = captureConfig(join(PAGES, "match-detail", "match-detail.js"), {
    "../../services/matches.js": { getMatchDetail, getMatchCrowd },
    "../../services/predictions.js": {
      createUuidV4: () => `uuid-${++detailKey}`,
      submitPrediction,
    },
    "../../services/auth.js": auth,
    "../../utils/logo-registry.js": { getTeamLogo: () => "" },
    "../../utils/team-presentation.js": { presentTeam: () => ({ nameZh: "球队", logo: "", missing: true }) },
    "../../utils/crowd-view-model.js": crowdViewModel,
    "../../utils/crowd-copy.js": crowdCopy,
    "../../utils/match-presentation.js": matchPresentation,
    "../../utils/auth-storage.js": authStorage,
    "../../utils/predictions-dirty.js": predictionsDirty,
  });

  const listCalls = [];
  const listMyPredictions = vi.fn((args) => new Promise((resolve, reject) => {
    listCalls.push({ resolve, reject, args });
  }));
  const listLeagueSeasons = vi.fn(async () => ({ statusCode: 200, data: { items: [] } }));

  const predictionsConfig = captureConfig(join(PAGES, "my-predictions", "my-predictions.js"), {
    "../../services/predictions.js": { listMyPredictions },
    "../../services/league-seasons.js": { listLeagueSeasons },
    "../../services/matches.js": { listMatches: vi.fn() },
    "../../services/auth.js": auth,
    "../../utils/rankings-copy.js": loadUtil("rankings-copy.js"),
    "../../utils/logo-registry.js": logoRegistry,
    "../../utils/team-registry.js": teamRegistry,
    "../../utils/team-presentation.js": teamPresentation,
    "../../utils/prediction-history.js": loadUtil("prediction-history.js"),
    "../../utils/match-presentation.js": matchPresentation,
    "../../utils/auth-storage.js": authStorage,
    "../../utils/round-id.js": roundIdUtil,
    "../../utils/predictions-dirty.js": predictionsDirty,
  });

  return {
    detail: instantiate(detailConfig),
    predictions: instantiate(predictionsConfig),
    dirty: predictionsDirty,
    storage,
    state,
    submitCalls,
    listCalls,
    getMatchDetail,
    submitPrediction,
  };
}

afterEach(() => {
  for (const [key, descriptor] of [["Page", savedPage], ["wx", savedWx]]) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

async function openPredictions(env) {
  env.storage.set("auth_user_id", USER_A);
  const loading = env.predictions.onLoad();
  env.listCalls[0].resolve(listResult([prediction("pred-1")]));
  await loading;
  env.predictions.onShow();
  env.predictions.onHide();
}

async function openDetail(env) {
  env.detail.onLoad({ id: "match-1" });
  await vi.waitFor(() => expect(env.detail.data.canSubmit).toBe(true));
}

describe("match detail submit to my-predictions real cross-page linkage (T03)", () => {
  const OUTCOMES = [
    { label: "200", result: { statusCode: 200 } },
    { label: "201", result: { statusCode: 201 } },
    { label: "409 already submitted", result: { statusCode: 409, code: "PREDICTION_ALREADY_SUBMITTED" } },
  ];
  const LIFECYCLES = ["normal", "unload", "switch"];

  const matrix = [];
  for (const outcome of OUTCOMES) for (const lifecycle of LIFECYCLES) matrix.push({ outcome, lifecycle });

  it.each(matrix)("$outcome.label / $lifecycle writes one version and consumes it on the next silent refresh", async ({ outcome, lifecycle }) => {
    const env = createEnv();
    await openPredictions(env);
    await openDetail(env);

    const submit = env.detail.onSubmit();
    await flush();
    expect(env.submitCalls).toHaveLength(1);

    if (lifecycle === "unload") {
      // 响应前先返回预测页一次：无标记时不得刷新。
      env.predictions.onShow();
      expect(env.listCalls).toHaveLength(1);
      env.predictions.onHide();
      env.detail.onUnload();
    } else if (lifecycle === "switch") {
      env.detail.setData({ matchId: "match-2" });
    }

    const setDataSpy = vi.spyOn(env.detail, "setData");
    const detailLoadsBefore = env.getMatchDetail.mock.calls.length;
    const markerBefore = env.dirty.readPredictionsDirty(USER_A);
    env.submitCalls[0].resolve(outcome.result);
    await submit;

    const markerAfter = env.dirty.readPredictionsDirty(USER_A);
    expect(markerAfter.pending).toBe(true);
    expect(markerAfter.userId).toBe(USER_A);
    expect(markerAfter.version).toBeGreaterThan(markerBefore.version || 0);
    if (lifecycle !== "normal") {
      expect(setDataSpy).not.toHaveBeenCalled();
      expect(env.getMatchDetail.mock.calls.length).toBe(detailLoadsBefore);
    }

    // 下一次显示只发一次静默首屏，挂起期间保留旧列表与标记。
    env.predictions.onHide();
    const show = env.predictions.onShow();
    expect(env.listCalls).toHaveLength(2);
    expect(env.predictions.data.items).toHaveLength(1);
    expect(env.dirty.readPredictionsDirty(USER_A).version).toBe(markerAfter.version);
    expect(env.storage.get(DIRTY_KEY).entries[USER_A]).toBe(markerAfter.version);

    env.listCalls[1].resolve(listResult([prediction("pred-1"), prediction("pred-2")]));
    await show;
    expect(env.predictions.data.items.map((item) => item.prediction_id)).toEqual(["pred-1", "pred-2"]);
    expect(env.dirty.readPredictionsDirty(USER_A).pending).toBe(false);

    env.predictions.onHide();
    await env.predictions.onShow();
    expect(env.listCalls).toHaveLength(2);
  });

  it("a 500 result writes nothing", async () => {
    const env = createEnv();
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.submitCalls[0].resolve({ statusCode: 500, code: "SERVER_ERROR" });
    await submit;
    expect(env.storage.get(DIRTY_KEY)).toBeUndefined();
    expect(env.dirty.readPredictionsDirty(USER_A).pending).toBe(false);
  });

  it("a network rejection writes nothing", async () => {
    const env = createEnv();
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.submitCalls[0].reject(new Error("offline"));
    await submit;
    expect(env.storage.get(DIRTY_KEY)).toBeUndefined();
    expect(env.dirty.readPredictionsDirty(USER_A).pending).toBe(false);
  });

  it("an unrelated 409 writes nothing", async () => {
    const env = createEnv();
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.submitCalls[0].resolve({ statusCode: 409, code: "CONFLICT" });
    await submit;
    expect(env.storage.get(DIRTY_KEY)).toBeUndefined();
  });

  it("a generation change before the response writes nothing", async () => {
    const env = createEnv();
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.state.generation += 1;
    env.submitCalls[0].resolve({ statusCode: 201 });
    await submit;
    expect(env.storage.get(DIRTY_KEY)).toBeUndefined();
  });

  it("a same-generation A to B switch before the response writes nothing", async () => {
    const env = createEnv();
    env.storage.set("auth_user_id", USER_A);
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.storage.set("auth_user_id", USER_B);
    env.submitCalls[0].resolve({ statusCode: 201 });
    await submit;
    expect(env.storage.get(DIRTY_KEY)).toBeUndefined();
  });

  it("A to empty still attributes the new version to A", async () => {
    const env = createEnv();
    env.storage.set("auth_user_id", USER_A);
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.storage.delete("auth_user_id");
    env.submitCalls[0].resolve({ statusCode: 201 });
    await submit;
    expect(env.storage.get(DIRTY_KEY).entries[USER_A]).toBeGreaterThan(0);
  });

  it("empty to A attributes the new version to A", async () => {
    const env = createEnv();
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.storage.set("auth_user_id", USER_A);
    env.submitCalls[0].resolve({ statusCode: 201 });
    await submit;
    expect(env.storage.get(DIRTY_KEY).entries[USER_A]).toBeGreaterThan(0);
  });

  it("both sides empty keeps the new version in session memory", async () => {
    const env = createEnv();
    await openDetail(env);
    const submit = env.detail.onSubmit();
    await flush();
    env.submitCalls[0].resolve({ statusCode: 201 });
    await submit;
    expect(env.storage.get(DIRTY_KEY)).toBeUndefined();
    expect(env.dirty.readPredictionsDirty("")).toMatchObject({ pending: true, scope: "session" });
  });

  it("an in-flight silent refresh never loses a newer submission version", async () => {
    const env = createEnv();
    await openPredictions(env);
    env.dirty.markPredictionsDirty({ userId: USER_A });
    const show = env.predictions.onShow();
    expect(env.listCalls).toHaveLength(2);
    const newer = env.dirty.markPredictionsDirty({ userId: USER_A });
    env.listCalls[1].resolve(listResult([prediction("pred-1")]));
    await vi.waitFor(() => expect(env.listCalls).toHaveLength(3));
    expect(env.dirty.readPredictionsDirty(USER_A)).toMatchObject({
      pending: true,
      userId: USER_A,
      version: newer.version,
    });
    env.listCalls[2].resolve(listResult([prediction("pred-1"), prediction("pred-2")]));
    await show;
    expect(env.predictions.data.items).toHaveLength(2);
    expect(env.dirty.readPredictionsDirty(USER_A).pending).toBe(false);
  });
});
