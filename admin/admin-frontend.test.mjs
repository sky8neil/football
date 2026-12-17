import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createAdminApiClient } from "./api.js";
import {
  createCursorPager,
  formatApiError,
  generateCommandId,
  isValidUuid,
  validateLogoUrl,
  validateReason,
} from "./state.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushTasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate, message = "condition not met") {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await flushTasks();
  }
  throw new Error(message);
}

async function mountAdminApp(fetchHandler) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;

  const elements = new Map();
  const makeElement = (tagName, id = "") => {
    const classes = new Set();
    const listeners = new Map();
    let textValue = "";
    const node = {
      tagName: tagName.toUpperCase(),
      id,
      value: "",
      checked: false,
      disabled: false,
      required: false,
      colSpan: 1,
      style: {},
      dataset: {},
      children: [],
      get className() {
        return [...classes].join(" ");
      },
      set className(val) {
        classes.clear();
        for (const token of String(val ?? "").split(/\s+/).filter(Boolean)) {
          classes.add(token);
        }
      },
      classList: {
        toggle(cls, force) {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) {
            classes.add(cls);
          } else {
            classes.delete(cls);
          }
        },
        contains(cls) {
          return classes.has(cls);
        },
      },
      get textContent() {
        if (this.children.length === 0) return textValue;
        return this.children.map((child) => child.textContent).join("");
      },
      set textContent(val) {
        textValue = String(val ?? "");
        this.children = [];
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      async trigger(type, event = {}) {
        const evt = { preventDefault() {}, ...event };
        for (const fn of listeners.get(type) ?? []) {
          await fn(evt);
        }
      },
    };
    return node;
  };

  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, makeElement("div", id));
    }
    return elements.get(id);
  };

  // Seed default control states from admin/index.html
  getEl("anomaly-status-filter").value = "open";
  getEl("anomaly-limit-filter").value = "20";
  getEl("anomaly-prev-btn").disabled = true;
  getEl("anomaly-next-btn").disabled = true;
  getEl("rc-expected-version").value = "0";
  getEl("audit-limit-filter").value = "20";
  getEl("audit-prev-btn").disabled = true;
  getEl("audit-next-btn").disabled = true;
  getEl("rebuild-board").value = "week";

  const authModeBtns = ["token", "passcode"].map((mode) => {
    const btn = makeElement("button");
    btn.dataset.authMode = mode;
    return btn;
  });
  const navTabBtns = ["anomalies", "settlement", "reviews", "teams", "seasons", "rebuild", "audit", "ops"].map((tab) => {
    const btn = makeElement("button");
    btn.dataset.tab = tab;
    return btn;
  });
  const tabPanels = ["anomalies", "settlement", "reviews", "teams", "seasons", "rebuild", "audit", "ops"].map((tab) =>
    getEl(`tab-${tab}`),
  );

  const storage = new Map();
  globalThis.window = {
    sessionStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
  };
  globalThis.document = {
    getElementById: getEl,
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => ({ textContent: String(text ?? "") }),
    querySelectorAll: (selector) => {
      if (selector === "[data-auth-mode]") return authModeBtns;
      if (selector === ".nav-tab") return navTabBtns;
      if (selector === ".tab-panel") return tabPanels;
      return [];
    },
  };
  globalThis.fetch = fetchHandler;

  vi.resetModules();
  await import("./app.js");
  await flushTasks();

  return {
    el: getEl,
    cleanup() {
      vi.resetModules();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.fetch = prevFetch;
    },
  };
}

function findNodeByText(node, tagName, text) {
  if (node.tagName === tagName.toUpperCase() && node.textContent === text) return node;
  for (const child of node.children ?? []) {
    const found = findNodeByText(child, tagName, text);
    if (found !== null) return found;
  }
  return null;
}

describe("admin/ Web 管理端前端逻辑与 API 客户端", () => {
  it("AdminApiClient 完整覆盖登录、鉴权头、登出及全部管理端写/读接口", async () => {
    let token = null;
    const unauthorizedCalls = [];
    const calls = [];

    const fetchImpl = vi.fn(async (url, init = {}) => {
      const headers = init.headers ?? {};
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.Authorization,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.endsWith("/admin/auth/login")) {
        return new Response(
          JSON.stringify({
            data: {
              access_token: "admin-bearer-token",
              token_type: "Bearer",
              expires_at: "2026-08-09T20:00:00.000Z",
              admin: { admin_id: "a1", role: "admin", status: "active" },
            },
            request_id: "r1",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/admin/auth/logout")) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ data: { ok: true }, request_id: "r2" }), { status: 200 });
    });

    const client = createAdminApiClient({
      baseUrl: "/v1",
      fetchImpl,
      getToken: () => token,
      setToken: (next) => {
        token = next;
      },
      onUnauthorized: (err) => unauthorizedCalls.push(err),
    });

    await client.loginWithToken("adm1.abc.def");
    expect(token).toBe("admin-bearer-token");

    await client.getMe();
    await client.listAnomalies({ status: "open", blocking: "true", limit: 20 });
    await client.resolveAnomaly("00000000-0000-4000-8000-000000000010", { reason: "人工解除" });
    await client.getMatch("00000000-0000-4000-8000-000000000011");
    await client.correctResult("00000000-0000-4000-8000-000000000011", {
      expected_result_version: 0,
      regular_home_score: 2,
      regular_away_score: 1,
      reason: "官方补录",
    });
    await client.retrySettlement("00000000-0000-4000-8000-000000000011");
    await client.rebuildUserStats("00000000-0000-4000-8000-000000000012");
    await client.rebuildRankings({ board: "week", period_key: "2026-W32", reason: "重算周榜" });
    await client.rebuildRankings({ board: "career", reason: "重算生涯榜" });
    await client.listTeams({ league_id: "premier_league", missing_only: "true" });
    await client.listTeamMappingCandidates({
      league_id: "premier_league",
      window_hours: 48,
      refresh: "true",
    });
    await client.updateTeam("00000000-0000-4000-8000-000000000013", {
      name_zh: "升班马",
      logo_url: "https://cdn.example.com/a.png",
      reason: "补充资料",
    });
    await client.upsertTeamMapping("00000000-0000-4000-8000-000000000013", {
      provider: "openfoot",
      provider_team_id: "Promoted FC",
      overwrite: true,
      reason: "补齐映射",
    });
    await client.listLeagueSeasons({ league_id: "chinese_super_league" });
    await client.updateLeagueSeason("chinese_super_league", "2026", {
      manual_completed: true,
      champion_team_name: "上海海港",
      reason: "设置中超收官与冠军",
    });
    await client.listAuditLogs({ action: "resolve_anomaly", limit: 20 });
    await client.logout();

    expect(token).toBeNull();
    expect(unauthorizedCalls).toEqual([]);
    expect(calls[1]).toMatchObject({
      url: "/v1/admin/auth/me",
      method: "GET",
      auth: "Bearer admin-bearer-token",
    });
    expect(calls[2]?.url).toBe("/v1/admin/anomalies?status=open&blocking=true&limit=20");
    expect(calls[4]?.url).toBe("/v1/admin/matches/00000000-0000-4000-8000-000000000011");
    expect(calls[9]?.body).toEqual({ board: "career", reason: "重算生涯榜" });
    expect(calls.some((call) =>
      call.url === "/v1/admin/teams/mapping-candidates?league_id=premier_league&window_hours=48&refresh=true",
    )).toBe(true);
    expect(calls.at(-1)).toMatchObject({ url: "/v1/admin/auth/logout", method: "POST" });
  });

  it("比赛状态控制 API 客户端：列表/手动控制/切回自动请求参数与错误提示", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init = {}) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({ data: { ok: true }, request_id: "r" }), { status: 200 });
    });
    const client = createAdminApiClient({ baseUrl: "/v1", fetchImpl, getToken: () => "t" });

    await client.listMatches({
      league_id: "premier_league",
      status: "scheduled",
      control_mode: "manual",
      q: "阿森纳",
      limit: 50,
    });
    await client.setManualMatchControl("00000000-0000-4000-8000-000000000021", {
      match_status: "scheduled",
      kickoff_at: "2026-12-03T15:30:00.000Z",
      reopen_prediction: true,
      reason: "官方公告推迟",
    });
    await client.resumeMatchAuto("00000000-0000-4000-8000-000000000021", {
      reason: "API 已恢复更新",
    });

    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toContain("/admin/matches?");
    expect(calls[0].url).toContain("control_mode=manual");
    expect(calls[0].url).toContain(`q=${encodeURIComponent("阿森纳")}`);
    expect(calls[1]).toMatchObject({
      method: "PATCH",
      url: "/v1/admin/matches/00000000-0000-4000-8000-000000000021/manual-control",
    });
    expect(calls[1].body).toMatchObject({ reopen_prediction: true });
    expect(calls[2]).toMatchObject({
      method: "POST",
      url: "/v1/admin/matches/00000000-0000-4000-8000-000000000021/auto-mode",
      body: { reason: "API 已恢复更新" },
    });
    expect(formatApiError({ code: "MATCH_STATE_CONFLICT", message: "x" })).toContain("赛果修正");
    expect(
      formatApiError({ code: "PREDICTION_REOPEN_FORBIDDEN", message: "x" }),
    ).toContain("重新开放预测");
  });

  it("401/403 响应时自动清理 token 并触发 onUnauthorized 回调", async () => {
    let token = "stale-token";
    const onUnauthorized = vi.fn();
    const client = createAdminApiClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ code: "FORBIDDEN", message: "管理员已禁用", request_id: "r3" }),
          { status: 403 },
        ),
      getToken: () => token,
      setToken: (next) => {
        token = next;
      },
      onUnauthorized,
    });

    await expect(client.getMe()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(token).toBeNull();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("state.js 分页器、输入校验与错误提示辅助函数正确", () => {
    const pager = createCursorPager();
    expect(pager.canGoBack()).toBe(false);
    pager.applyPage({ next_cursor: "c1", has_more: true });
    // CR-30: planAdvance / planBack 不提前篡改状态，仅在 commit 时提交
    const plannedNext = pager.planAdvance();
    expect(plannedNext).toEqual({ currentCursor: "c1", history: [null] });
    expect(pager.currentCursor).toBeNull();
    pager.commit(plannedNext, { next_cursor: "c2", has_more: true });
    expect(pager.currentCursor).toBe("c1");
    expect(pager.canGoBack()).toBe(true);
    const plannedBack = pager.planBack();
    pager.commit(plannedBack, { next_cursor: "c1", has_more: true });
    expect(pager.currentCursor).toBeNull();

    expect(pager.advance()).toBe(true);
    expect(pager.currentCursor).toBe("c1");
    pager.applyPage({ next_cursor: null, has_more: false });
    expect(pager.advance()).toBe(false);
    expect(pager.back()).toBe(true);
    expect(pager.currentCursor).toBeNull();

    expect(isValidUuid("00000000-0000-4000-8000-000000000001")).toBe(true);
    expect(isValidUuid("bad")).toBe(false);
    expect(validateReason("   ")).not.toBeNull();
    expect(validateReason("合法原因")).toBeNull();
    expect(validateLogoUrl("http://insecure.example/a.png")).not.toBeNull();
    expect(validateLogoUrl("https://cdn.example.com/a.png")).toBeNull();
    expect(validateLogoUrl("/assets/logos/a.png")).toBeNull();
    expect(formatApiError({ code: "TEAM_MAPPING_CONFLICT", message: "conflict" })).toContain(
      "允许覆盖",
    );
    expect(
      formatApiError({
        code: "RESULT_VERSION_CONFLICT",
        message: "conflict",
        details: { actual_result_version: 4 },
      }),
    ).toContain("v4");
  });

  it("admin/app.js 引用的所有 DOM ID 均在 admin/index.html 中定义且无 innerHTML 注入", () => {
    const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const ids = [...app.matchAll(/\bel\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(20);
    for (const id of ids) {
      expect(html, `missing id="${id}" in admin/index.html`).toContain(`id="${id}"`);
    }
    expect(app).not.toContain("innerHTML");
  });

  it("ops/vps/Caddyfile 配置了 /admin/ 静态托管、屏蔽测试文件、安全头并保留 /health 屏蔽与 /v1 反代", () => {
    const caddy = readFileSync(new URL("../ops/vps/Caddyfile", import.meta.url), "utf8");
    expect(caddy).toContain("redir /admin /admin/ 308");
    expect(caddy).toContain("@admin path /admin/*");
    expect(caddy).toContain("@admin_tests path *.test.mjs");
    expect(caddy).toContain("respond @admin_tests 404");
    expect(caddy).toContain("try_files {path} {path}/index.html =404");
    expect(caddy).not.toContain("try_files {path} {path}/index.html /admin/index.html");
    expect(caddy).toContain("file_server");
    expect(caddy).toContain("@health path /health");
    expect(caddy).toContain("respond @health 404");
    expect(caddy).toContain("reverse_proxy 127.0.0.1:8787");
    expect(caddy).toContain("X-Frame-Options DENY");
  });

  it("CR42-01: 先读取有比分比赛 A 再读取无比分比赛 B 时清空比分框，且空比分/非法比分不能提交", async () => {
    const matchAId = "00000000-0000-4000-8000-00000000000a";
    const matchBId = "00000000-0000-4000-8000-00000000000b";
    const postBodies = [];

    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url === `/v1/admin/matches/${matchAId}`) {
        return new Response(
          JSON.stringify({
            data: {
              match_id: matchAId,
              match_status: "finished",
              settlement_status: "settled",
              result_version: 1,
              settled_result_version: 1,
              result_source: "official",
              regular_home_score: 4,
              regular_away_score: 1,
              open_anomalies: [],
              home_team: { name_zh: "主队A" },
              away_team: { name_zh: "客队A" },
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === `/v1/admin/matches/${matchBId}`) {
        return new Response(
          JSON.stringify({
            data: {
              match_id: matchBId,
              match_status: "finished",
              settlement_status: "failed",
              result_version: 0,
              settled_result_version: 0,
              result_source: null,
              regular_home_score: null,
              regular_away_score: null,
              open_anomalies: [],
              home_team: { name_zh: "主队B" },
              away_team: { name_zh: "客队B" },
            },
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url === `/v1/admin/matches/${matchBId}/result-corrections`) {
        const body = JSON.parse(String(init.body));
        postBodies.push(body);
        return new Response(
          JSON.stringify({ data: { result_version: 1, audit_id: "audit-1" } }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      // 读取比赛 A (4:1)
      el("rc-match-id").value = matchAId;
      await el("rc-load-match-btn").trigger("click");
      expect(el("rc-expected-version").value).toBe("1");
      expect(el("rc-home-score").value).toBe("4");
      expect(el("rc-away-score").value).toBe("1");

      // 切换并读取无比分比赛 B (null:null)
      el("rc-match-id").value = matchBId;
      await el("rc-load-match-btn").trigger("click");
      expect(el("rc-expected-version").value).toBe("0");
      expect(el("rc-home-score").value).toBe("");
      expect(el("rc-away-score").value).toBe("");

      // 不填比分时禁止提交，避免 Number("") 静默成 0
      el("rc-reason").value = "人工补录缺失比分";
      await el("result-correction-form").trigger("submit");
      expect(postBodies).toHaveLength(0);
      expect(el("global-toast").className).toContain("error");

      // 仅填一侧或非法负数/小数时也不得提交
      el("rc-home-score").value = "2";
      el("rc-away-score").value = "";
      await el("result-correction-form").trigger("submit");
      expect(postBodies).toHaveLength(0);

      el("rc-home-score").value = "-1";
      el("rc-away-score").value = "1.5";
      await el("result-correction-form").trigger("submit");
      expect(postBodies).toHaveLength(0);

      // 显式填入 0:0 合法非负整数后允许提交
      el("rc-home-score").value = "0";
      el("rc-away-score").value = "0";
      await el("result-correction-form").trigger("submit");
      expect(postBodies).toEqual([
        {
          expected_result_version: 0,
          regular_home_score: 0,
          regular_away_score: 0,
          reason: "人工补录缺失比分",
        },
      ]);
      expect(el("rc-expected-version").value).toBe("1");
    } finally {
      app.cleanup();
    }
  });

  it("CR42-02: 异常/球队/审计列表筛选请求乱序返回时仅保留最新请求的行与分页状态", async () => {
    const anomalyRequests = [];
    const teamRequests = [];
    const auditRequests = [];

    const app = await mountAdminApp(async (url) => {
      const deferred = createDeferred();
      if (url.startsWith("/v1/admin/anomalies")) {
        anomalyRequests.push({ url, deferred });
      } else if (url.startsWith("/v1/admin/teams")) {
        teamRequests.push({ url, deferred });
      } else if (url.startsWith("/v1/admin/audit-logs")) {
        auditRequests.push({ url, deferred });
      } else {
        throw new Error(`Unexpected request: ${url}`);
      }
      return deferred.promise;
    });

    try {
      const { el } = app;

      // 1) 异常列表两次筛选请求逆序返回
      el("anomaly-status-filter").value = "open";
      await el("anomaly-status-filter").trigger("change");
      el("anomaly-status-filter").value = "resolved";
      await el("anomaly-status-filter").trigger("change");
      expect(anomalyRequests).toHaveLength(2);

      // 新筛选请求先返回
      anomalyRequests[1].deferred.resolve(
        new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  anomaly_id: "anom-new",
                  match_id: "match-new",
                  type: "RESULT_CONFLICT",
                  status: "resolved",
                  blocking: false,
                  occurrence_count: 1,
                  last_seen_at: "2026-08-01T10:00:00.000Z",
                },
              ],
              page: { next_cursor: "cursor-new", has_more: true },
            },
          }),
          { status: 200 },
        ),
      );
      await flushTasks();

      expect(el("anomalies-tbody").children).toHaveLength(1);
      expect(el("anomalies-tbody").textContent).toContain("anom-new");
      expect(el("anomaly-next-btn").disabled).toBe(false);

      // 旧筛选请求后返回：不能覆盖表格，也不能覆盖分页按钮或游标
      anomalyRequests[0].deferred.resolve(
        new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  anomaly_id: "anom-old-1",
                  match_id: "match-old-1",
                  type: "FINISHED_NO_SCORE",
                  status: "open",
                  blocking: true,
                  occurrence_count: 3,
                  last_seen_at: "2026-08-01T08:00:00.000Z",
                },
                {
                  anomaly_id: "anom-old-2",
                  match_id: "match-old-2",
                  type: "FINISHED_NO_SCORE",
                  status: "open",
                  blocking: true,
                  occurrence_count: 2,
                  last_seen_at: "2026-08-01T07:00:00.000Z",
                },
              ],
              page: { next_cursor: "cursor-old", has_more: false },
            },
          }),
          { status: 200 },
        ),
      );
      await flushTasks();

      expect(el("anomalies-tbody").children).toHaveLength(1);
      expect(el("anomalies-tbody").textContent).toContain("anom-new");
      expect(el("anomalies-tbody").textContent).not.toContain("anom-old-1");
      expect(el("anomalies-tbody").textContent).not.toContain("anom-old-2");
      expect(el("anomaly-next-btn").disabled).toBe(false);

      // 点击下一页应沿用新筛选的 cursor-new
      await el("anomaly-next-btn").trigger("click");
      expect(anomalyRequests).toHaveLength(3);
      expect(anomalyRequests[2].url).toContain("cursor=cursor-new");
      anomalyRequests[2].deferred.resolve(
        new Response(
          JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }),
          { status: 200 },
        ),
      );
      await flushTasks();

      // 2) 球队列表两次查询逆序返回
      el("teams-search-input").value = "OldTeam";
      await el("teams-refresh-btn").trigger("click");
      el("teams-search-input").value = "NewTeam";
      await el("teams-refresh-btn").trigger("click");
      expect(teamRequests).toHaveLength(2);

      teamRequests[1].deferred.resolve(
        new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  team_id: "team-new",
                  league_id: "premier_league",
                  name: "NewTeam FC",
                  name_zh: "新队",
                  logo_url: null,
                  mappings: [],
                },
              ],
            },
          }),
          { status: 200 },
        ),
      );
      await flushTasks();
      teamRequests[0].deferred.resolve(
        new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  team_id: "team-old",
                  league_id: "premier_league",
                  name: "OldTeam FC",
                  name_zh: "旧队",
                  logo_url: null,
                  mappings: [],
                },
              ],
            },
          }),
          { status: 200 },
        ),
      );
      await flushTasks();
      expect(el("teams-tbody").children).toHaveLength(1);
      expect(el("teams-tbody").textContent).toContain("team-new");
      expect(el("teams-tbody").textContent).not.toContain("team-old");

      // 3) 审计列表两次查询逆序返回
      el("audit-action-filter").value = "resolve_anomaly";
      await el("audit-action-filter").trigger("change");
      el("audit-action-filter").value = "result_correction";
      await el("audit-action-filter").trigger("change");
      expect(auditRequests).toHaveLength(2);

      auditRequests[1].deferred.resolve(
        new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  created_at: "2026-08-01T10:00:00.000Z",
                  action: "result_correction",
                  target_type: "match",
                  target_id: "m-new",
                  admin_id: "a1",
                  reason: "new audit",
                  old_value: null,
                  new_value: { v: 1 },
                },
              ],
              page: { next_cursor: "audit-next", has_more: true },
            },
          }),
          { status: 200 },
        ),
      );
      await flushTasks();
      auditRequests[0].deferred.resolve(
        new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  created_at: "2026-08-01T08:00:00.000Z",
                  action: "resolve_anomaly",
                  target_type: "anomaly",
                  target_id: "anom-old",
                  admin_id: "a1",
                  reason: "old audit",
                  old_value: null,
                  new_value: null,
                },
              ],
              page: { next_cursor: null, has_more: false },
            },
          }),
          { status: 200 },
        ),
      );
      await flushTasks();
      expect(el("audit-tbody").children).toHaveLength(1);
      expect(el("audit-tbody").textContent).toContain("m-new");
      expect(el("audit-tbody").textContent).not.toContain("anom-old");
      expect(el("audit-next-btn").disabled).toBe(false);
    } finally {
      app.cleanup();
    }
  });

  it("CR43-01: 赛果读取响应乱序完成及切换 match_id 未重新读取时禁止串场提交", async () => {
    const matchAId = "00000000-0000-4000-8000-0000000000a1";
    const matchBId = "00000000-0000-4000-8000-0000000000b2";
    const deferredA = createDeferred();
    const deferredB = createDeferred();
    const deferredAFail = createDeferred();
    const postCalls = [];
    let matchACalls = 0;

    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url === `/v1/admin/matches/${matchAId}`) {
        matchACalls += 1;
        return matchACalls === 1 ? deferredA.promise : deferredAFail.promise;
      }
      if (method === "GET" && url === `/v1/admin/matches/${matchBId}`) {
        return deferredB.promise;
      }
      if (method === "POST" && url.endsWith("/result-corrections")) {
        postCalls.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({ data: { result_version: 2, audit_id: "audit-cr43-01" } }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;

      // 1. 先点读取 A，再立即把输入框改为 B 并点读取 B
      el("rc-match-id").value = matchAId;
      const loadA = el("rc-load-match-btn").trigger("click");
      el("rc-match-id").value = matchBId;
      const loadB = el("rc-load-match-btn").trigger("click");

      // 读取 B 尚未完成前，禁止直接提交
      el("rc-expected-version").value = "1";
      el("rc-home-score").value = "9";
      el("rc-away-score").value = "9";
      el("rc-reason").value = "测试未完成读取禁止提交";
      await el("result-correction-form").trigger("submit");
      expect(postCalls).toHaveLength(0);
      expect(el("global-toast").textContent).toContain("请先重新读取当前比赛信息后再提交");
      expect(el("global-toast").className).toContain("error");

      // 2. B 的响应先返回 (2:0 / v1)
      deferredB.resolve(
        new Response(
          JSON.stringify({
            data: {
              match_id: matchBId,
              match_status: "finished",
              settlement_status: "settled",
              result_version: 1,
              settled_result_version: 1,
              result_source: "official",
              regular_home_score: 2,
              regular_away_score: 0,
              open_anomalies: [],
              home_team: { name_zh: "主队B" },
              away_team: { name_zh: "客队B" },
            },
          }),
          { status: 200 },
        ),
      );
      await loadB;

      expect(el("rc-expected-version").value).toBe("1");
      expect(el("rc-home-score").value).toBe("2");
      expect(el("rc-away-score").value).toBe("0");
      expect(el("rc-match-preview").textContent).toContain("主队B");

      // 3. A 的旧响应晚到 (4:1 / v1)：必须完全丢弃，不得覆盖 B 的表单与预览
      deferredA.resolve(
        new Response(
          JSON.stringify({
            data: {
              match_id: matchAId,
              match_status: "finished",
              settlement_status: "settled",
              result_version: 1,
              settled_result_version: 1,
              result_source: "official",
              regular_home_score: 4,
              regular_away_score: 1,
              open_anomalies: [],
              home_team: { name_zh: "主队A" },
              away_team: { name_zh: "客队A" },
            },
          }),
          { status: 200 },
        ),
      );
      await loadA;

      expect(el("rc-expected-version").value).toBe("1");
      expect(el("rc-home-score").value).toBe("2");
      expect(el("rc-away-score").value).toBe("0");
      expect(el("rc-match-preview").textContent).toContain("主队B");
      expect(el("rc-match-preview").textContent).not.toContain("主队A");

      // 4. 提交必须发往 B 且携带 B 的 2:0（而非 A 的 4:1）
      el("rc-reason").value = "确认修正 B 比分";
      await el("result-correction-form").trigger("submit");
      expect(postCalls).toEqual([
        {
          url: `/v1/admin/matches/${matchBId}/result-corrections`,
          body: {
            expected_result_version: 1,
            regular_home_score: 2,
            regular_away_score: 0,
            reason: "确认修正 B 比分",
          },
        },
      ]);

      // 5. 已加载 B 后把输入框改成 A（即使触发或不触发 input）未重新读取 A 时禁止提交
      el("rc-match-id").value = matchAId;
      await el("result-correction-form").trigger("submit");
      expect(postCalls).toHaveLength(1);
      expect(el("global-toast").textContent).toContain("请先重新读取当前比赛信息后再提交");
      expect(el("global-toast").className).toContain("error");

      // 6. 读取 A 失败的旧请求在用户又切换回 B 并触发 input 失效后到达，catch 分支也不得弹错
      const loadAFail = el("rc-load-match-btn").trigger("click");
      el("rc-match-id").value = matchBId;
      await el("rc-match-id").trigger("input");
      el("global-toast").textContent = "已清空";
      el("global-toast").className = "toast ok";
      deferredAFail.reject(new Error("stale network error"));
      await loadAFail;
      expect(el("global-toast").textContent).toBe("已清空");
    } finally {
      app.cleanup();
    }
  });

  it("赛季收官与冠军 Tab 支持查询列表并提交收官与冠军设置", async () => {
    const patchCalls = [];
    const fetchHandler = vi.fn(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (url.endsWith("/admin/auth/me")) {
        return new Response(
          JSON.stringify({ data: { admin_id: "a1", role: "admin", status: "active" }, request_id: "r1" }),
          { status: 200 },
        );
      }
      if (url.startsWith("/v1/admin/anomalies")) {
        return new Response(
          JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } }, request_id: "r2" }),
          { status: 200 },
        );
      }
      if (url.startsWith("/v1/admin/league-seasons") && method === "GET") {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  league_id: "chinese_super_league",
                  league_name: "中超",
                  season_id: "2026",
                  schedule_status: "locked",
                  completion_status: "open",
                  manual_override: null,
                  champion_team_name: null,
                  ended_at: null,
                  updated_at: "2026-12-01T02:00:00.000Z",
                  persisted: true,
                },
              ],
            },
            request_id: "r3",
          }),
          { status: 200 },
        );
      }
      if (url === "/v1/admin/league-seasons/chinese_super_league/2026" && method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patchCalls.push({ url, body });
        return new Response(
          JSON.stringify({
            data: {
              league_id: "chinese_super_league",
              season_id: "2026",
              schedule_status: "locked",
              completion_status: "completed",
              manual_override: { confirmed_by: "a1", confirmed_at: "2026-12-01T02:05:00.000Z", evidence: body.reason },
              champion_team_name: body.champion_team_name,
              ended_at: null,
              updated_at: "2026-12-01T02:05:00.000Z",
              audit_id: "00000000-0000-4000-8000-000000000099",
            },
            request_id: "r4",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: {}, request_id: "r0" }), { status: 200 });
    });

    const app = await mountAdminApp(fetchHandler);
    try {
      const { el } = app;
      // Switch to seasons tab
      el("seasons-league-filter").value = "chinese_super_league";
      await el("seasons-refresh-btn").trigger("click");
      await flushTasks();

      const rows = el("seasons-tbody").children;
      expect(rows).toHaveLength(1);
      const editBtn = rows[0].children[8].children[0];
      await editBtn.trigger("click");

      expect(el("season-edit-league-id").value).toBe("chinese_super_league");
      expect(el("season-edit-season-id").value).toBe("2026");

      el("season-edit-manual-completed").checked = true;
      el("season-edit-champion").value = "上海海港";
      el("season-edit-reason").value = "中超 2026 收官设置冠军";
      await el("season-editor-form").trigger("submit");
      await flushTasks();

      expect(patchCalls).toEqual([
        {
          url: "/v1/admin/league-seasons/chinese_super_league/2026",
          body: {
            manual_completed: true,
            champion_team_name: "上海海港",
            reason: "中超 2026 收官设置冠军",
          },
        },
      ]);
      expect(el("global-toast").textContent).toContain("赛季设置已保存");
    } finally {
      app.cleanup();
    }
  });

  it("赛果复查 Tab 渲染双源差异类型的大白话文案", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/result-reviews")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  review_id: "00000000-0000-4000-8000-0000000000a1",
                  kind: "second_confirm_mismatch",
                  match_id: "11111111-1111-4111-8111-111111111111",
                  league_id: "premier_league",
                  season_id: "2026",
                  frozen_score: {
                    home: 1,
                    away: 0,
                    frozen_at: "2026-12-01T10:00:00.000Z",
                    provider: "5dollar",
                  },
                  observed_score: {
                    home: 2,
                    away: 0,
                    status: "finished",
                    observed_at: "2026-12-01T10:05:00.000Z",
                    provider: "bsd",
                  },
                  status: "open",
                  resolved_by: null,
                  resolved_at: null,
                  resolution: null,
                  created_at: "2026-12-01T10:05:00.000Z",
                },
                {
                  review_id: "00000000-0000-4000-8000-0000000000b2",
                  kind: "one_hour_recheck_changed",
                  match_id: "22222222-2222-4222-8222-222222222222",
                  league_id: "serie_a",
                  season_id: "2026",
                  frozen_score: {
                    home: 0,
                    away: 0,
                    frozen_at: "2026-12-01T08:00:00.000Z",
                    provider: "5dollar",
                  },
                  observed_score: {
                    home: null,
                    away: null,
                    status: "finished",
                    observed_at: "2026-12-01T09:00:00.000Z",
                    provider: "bsd",
                  },
                  status: "resolved",
                  resolved_by: "a1",
                  resolved_at: "2026-12-01T09:10:00.000Z",
                  resolution: "已核对",
                  created_at: "2026-12-01T09:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      const reviewsTab = document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "reviews");
      await reviewsTab.trigger("click");
      await flushTasks();

      const text = el("reviews-tbody").textContent;
      expect(el("reviews-tbody").children).toHaveLength(2);
      expect(text).toContain("5 分钟交叉校验不一致");
      expect(text).toContain("结算 1 小时后比分变动");
    } finally {
      app.cleanup();
    }
  });

  it("确认关闭复查时提交去掉首尾空格的原因并重新拉取列表", async () => {
    const reviewId = "00000000-0000-4000-8000-0000000000c3";
    const calls = [];

    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      calls.push({
        url,
        method,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (method === "GET" && url.startsWith("/v1/admin/result-reviews")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  review_id: reviewId,
                  kind: "second_confirm_mismatch",
                  match_id: "33333333-3333-4333-8333-333333333333",
                  league_id: "bundesliga",
                  season_id: "2026",
                  frozen_score: {
                    home: 3,
                    away: 1,
                    frozen_at: "2026-12-01T12:00:00.000Z",
                    provider: "5dollar",
                  },
                  observed_score: {
                    home: 3,
                    away: 2,
                    status: "finished",
                    observed_at: "2026-12-01T12:05:00.000Z",
                    provider: "bsd",
                  },
                  status: "open",
                  resolved_by: null,
                  resolved_at: null,
                  resolution: null,
                  created_at: "2026-12-01T12:05:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && url === `/v1/admin/result-reviews/${reviewId}/resolve`) {
        return new Response(
          JSON.stringify({
            data: {
              review_id: reviewId,
              status: "resolved",
              resolved_at: "2026-12-01T12:10:00.000Z",
              resolution: "已核对官方比分",
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      const reviewsTab = document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "reviews");
      await reviewsTab.trigger("click");
      await flushTasks();

      const actionBtn = el("reviews-tbody").children[0].children[7].children[1];
      await actionBtn.trigger("click");
      expect(el("review-edit-id").value).toBe(reviewId);
      expect(el("review-edit-reason").value).toBe("");

      el("review-edit-reason").value = "  已核对官方比分  ";
      await el("review-editor-form").trigger("submit");
      await flushTasks();

      const post = calls.find((call) => call.method === "POST");
      expect(post).toMatchObject({
        url: `/v1/admin/result-reviews/${reviewId}/resolve`,
        method: "POST",
        body: { reason: "已核对官方比分" },
      });
      const listCalls = calls.filter(
        (call) => call.method === "GET" && String(call.url).startsWith("/v1/admin/result-reviews"),
      );
      expect(listCalls.length).toBeGreaterThanOrEqual(2);
      expect(el("global-toast").textContent).toContain("已关闭复查");
      expect(el("review-editor-card").className).toContain("hidden");
    } finally {
      app.cleanup();
    }
  });

  it("赛季表格展示自动收官阶段与封冠状态", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/league-seasons")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  league_id: "serie_a",
                  league_name: "意甲",
                  season_id: "2026",
                  schedule_status: "open",
                  completion_status: "open",
                  manual_override: null,
                  champion_team_name: null,
                  season_phase_state: "playoff_pending",
                  champion_status: "polling",
                  champion_source: "wikidata",
                  updated_at: "2026-12-01T02:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    });

    try {
      const { el } = app;
      await el("seasons-refresh-btn").trigger("click");
      await flushTasks();

      const text = el("seasons-tbody").textContent;
      expect(text).toContain("附加赛待定");
      expect(text).toContain("轮询中");
      expect(text).toContain("轮询中 · Wikidata");
    } finally {
      app.cleanup();
    }
  });

  it("复查列表点击去修正赛果时写入比赛 ID 并切到结算 Tab", async () => {
    const matchId = "11111111-1111-4111-8111-111111111111";
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/result-reviews")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  review_id: "00000000-0000-4000-8000-0000000000a1",
                  kind: "second_confirm_mismatch",
                  match_id: matchId,
                  league_id: "premier_league",
                  season_id: "2026",
                  frozen_score: { home: 1, away: 0 },
                  observed_score: { home: 2, away: 0 },
                  status: "open",
                  created_at: "2026-12-01T10:05:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      const reviewsTab = document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "reviews");
      await reviewsTab.trigger("click");
      await flushTasks();

      const fixBtn = el("reviews-tbody").children[0].children[7].children[0];
      expect(fixBtn.textContent).toBe("去修正赛果");
      await fixBtn.trigger("click");

      expect(el("retry-match-id").value).toBe(matchId);
      const activeTab = [...document.querySelectorAll(".nav-tab")].find((btn) => btn.classList.contains("active"));
      expect(activeTab.dataset.tab).toBe("settlement");
    } finally {
      app.cleanup();
    }
  });

  it("已关闭的复查行操作列不显示按钮", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/result-reviews")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  review_id: "00000000-0000-4000-8000-0000000000b2",
                  kind: "one_hour_recheck_changed",
                  match_id: "22222222-2222-4222-8222-222222222222",
                  league_id: "serie_a",
                  season_id: "2026",
                  frozen_score: { home: 0, away: 0 },
                  observed_score: { home: 1, away: 0 },
                  status: "resolved",
                  created_at: "2026-12-01T09:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      const reviewsTab = document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "reviews");
      await reviewsTab.trigger("click");
      await flushTasks();

      const opCell = el("reviews-tbody").children[0].children[7];
      expect(opCell.children).toHaveLength(0);
      expect(opCell.textContent).toBe("—");
    } finally {
      app.cleanup();
    }
  });

  it("CR-V03-15: confirmed 冠军区分已人工确认与已自动确认 · Wikidata，复查表展示对阵/来源时间状态及原始报文弹窗", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/league-seasons")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  league_id: "chinese_super_league",
                  league_name: "中超",
                  season_id: "2026",
                  schedule_status: "locked",
                  completion_status: "completed",
                  manual_override: null,
                  champion_team_name: "上海海港",
                  season_phase_state: "completed",
                  champion_status: "confirmed",
                  champion_source: "manual",
                  updated_at: "2026-12-01T02:00:00.000Z",
                },
                {
                  league_id: "premier_league",
                  league_name: "英超",
                  season_id: "2025_2026",
                  schedule_status: "locked",
                  completion_status: "completed",
                  manual_override: null,
                  champion_team_name: "利物浦",
                  season_phase_state: "completed",
                  champion_status: "confirmed",
                  champion_source: "wikidata",
                  updated_at: "2026-12-01T02:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.startsWith("/v1/admin/result-reviews")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  review_id: "00000000-0000-4000-8000-0000000000d4",
                  kind: "one_hour_recheck_changed",
                  match_id: "44444444-4444-4444-8444-444444444444",
                  match_summary: {
                    home_team_name: "阿森纳",
                    away_team_name: "切尔西",
                    kickoff_at: "2026-12-01T10:00:00.000Z",
                  },
                  league_id: "premier_league",
                  season_id: "2026_2027",
                  frozen_score: {
                    home: 2,
                    away: 1,
                    frozen_at: "2026-12-01T12:00:00.000Z",
                    provider: "5dollar",
                  },
                  observed_score: {
                    home: null,
                    away: null,
                    status: "abandoned",
                    observed_at: "2026-12-01T13:00:00.000Z",
                    provider: "5dollar",
                  },
                  raw_payloads: {
                    primary: { provider: "5dollar", fixture: { id: 99, status: "abandoned" } },
                    secondary: { provider: "bsd", fixture: { id: 88, home_score: 2 } },
                  },
                  status: "open",
                  created_at: "2026-12-01T13:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      await el("seasons-refresh-btn").trigger("click");
      await flushTasks();
      const seasonsText = el("seasons-tbody").textContent;
      expect(seasonsText).toContain("已人工确认");
      expect(seasonsText).toContain("已自动确认 · Wikidata");
      expect(seasonsText).not.toContain("已自动确认 · 人工");

      const reviewsTab = document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "reviews");
      await reviewsTab.trigger("click");
      await flushTasks();

      const row = el("reviews-tbody").children[0];
      const rowText = row.textContent;
      expect(rowText).toContain("阿森纳 vs 切尔西");
      expect(rowText).toContain("5dollar");
      expect(rowText).toContain("状态:abandoned");

      const rawBtn = row.children[8].children[0];
      expect(rawBtn.textContent).toBe("查看原始报文");
      await rawBtn.trigger("click");
      expect(el("review-detail-card").className).not.toContain("hidden");
      expect(el("review-detail-meta").textContent).toContain("阿森纳 vs 切尔西");
      expect(el("review-detail-meta").textContent).toContain("状态:abandoned");
      expect(el("review-detail-json").textContent).toContain('"status": "abandoned"');
      expect(el("review-detail-json").textContent).toContain('"provider": "bsd"');

      await el("review-detail-close").trigger("click");
      expect(el("review-detail-card").className).toContain("hidden");
    } finally {
      app.cleanup();
    }
  });

  it("问题 1：编辑赛季冠军区分自动来源原样保存、改名、清空、显式改人工、原人工保留及空队名新建", async () => {
    const patchCalls = [];
    const listItems = [
      {
        league_id: "premier_league",
        league_name: "英超",
        season_id: "2025_2026",
        schedule_status: "locked",
        completion_status: "completed",
        manual_override: null,
        champion_team_name: "利物浦",
        season_phase_state: "completed",
        champion_status: "confirmed",
        champion_source: "wikidata",
        updated_at: "2026-12-01T02:00:00.000Z",
        persisted: true,
      },
      {
        league_id: "chinese_super_league",
        league_name: "中超",
        season_id: "2025",
        schedule_status: "locked",
        completion_status: "completed",
        manual_override: null,
        champion_team_name: "上海海港",
        season_phase_state: "completed",
        champion_status: "confirmed",
        champion_source: "manual",
        updated_at: "2026-12-01T02:00:00.000Z",
        persisted: true,
      },
      {
        league_id: "la_liga",
        league_name: "西甲",
        season_id: "2025_2026",
        schedule_status: "locked",
        completion_status: "open",
        manual_override: null,
        champion_team_name: null,
        season_phase_state: "open",
        champion_status: "none",
        champion_source: null,
        updated_at: "2026-12-01T02:00:00.000Z",
        persisted: true,
      },
    ];

    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/league-seasons")) {
        return new Response(JSON.stringify({ data: { items: listItems }, request_id: "r-list" }), { status: 200 });
      }
      if (method === "PATCH" && url.startsWith("/v1/admin/league-seasons/")) {
        const body = JSON.parse(String(init.body));
        patchCalls.push({ url, body });
        const parts = url.split("/");
        return new Response(
          JSON.stringify({
            data: {
              league_id: parts[4],
              season_id: parts[5],
              audit_id: `audit-${patchCalls.length}`,
            },
            request_id: `r-patch-${patchCalls.length}`,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      await el("seasons-refresh-btn").trigger("click");
      await flushTasks();

      const editBtnFor = (rowIndex) => el("seasons-tbody").children[rowIndex].children[8].children[0];

      // 1. 自动冠军原样保存：不改队名且未勾选「改为人工冠军」时，不传 champion_team_name
      await editBtnFor(0).trigger("click");
      expect(el("season-edit-champion").value).toBe("利物浦");
      expect(el("season-edit-confirm-manual-champion").checked).toBe(false);
      el("season-edit-reason").value = "只记录操作原因";
      await el("season-editor-form").trigger("submit");
      await flushTasks();
      expect(patchCalls.at(-1)).toEqual({
        url: "/v1/admin/league-seasons/premier_league/2025_2026",
        body: {
          manual_completed: false,
          reason: "只记录操作原因",
        },
      });
      expect(Object.hasOwn(patchCalls.at(-1).body, "champion_team_name")).toBe(false);

      // 2. 自动冠军改名：传新队名
      await editBtnFor(0).trigger("click");
      el("season-edit-champion").value = "阿森纳";
      el("season-edit-reason").value = "修正冠军队名";
      await el("season-editor-form").trigger("submit");
      await flushTasks();
      expect(patchCalls.at(-1).body).toEqual({
        manual_completed: false,
        champion_team_name: "阿森纳",
        reason: "修正冠军队名",
      });

      // 3. 自动冠军清空：传 champion_team_name: null
      await editBtnFor(0).trigger("click");
      el("season-edit-champion").value = "   ";
      el("season-edit-reason").value = "清空错误自动冠军";
      await el("season-editor-form").trigger("submit");
      await flushTasks();
      expect(patchCalls.at(-1).body).toEqual({
        manual_completed: false,
        champion_team_name: null,
        reason: "清空错误自动冠军",
      });
      expect(Object.hasOwn(patchCalls.at(-1).body, "champion_team_name")).toBe(true);

      // 4. 显式改人工：队名不改但勾选「改为人工冠军」时传原队名
      await editBtnFor(0).trigger("click");
      el("season-edit-confirm-manual-champion").checked = true;
      el("season-edit-reason").value = "显式转为人工确认";
      await el("season-editor-form").trigger("submit");
      await flushTasks();
      expect(patchCalls.at(-1).body).toEqual({
        manual_completed: false,
        champion_team_name: "利物浦",
        reason: "显式转为人工确认",
      });

      // 5. 本来就是人工：队名不改只改收官复选框/原因时，仍传递原队名，且重新打开编辑时复选框已复位
      await editBtnFor(1).trigger("click");
      expect(el("season-edit-confirm-manual-champion").checked).toBe(false);
      el("season-edit-manual-completed").checked = true;
      el("season-edit-reason").value = "人工冠军赛季补标记收官";
      await el("season-editor-form").trigger("submit");
      await flushTasks();
      expect(patchCalls.at(-1)).toEqual({
        url: "/v1/admin/league-seasons/chinese_super_league/2025",
        body: {
          manual_completed: true,
          champion_team_name: "上海海港",
          reason: "人工冠军赛季补标记收官",
        },
      });

      // 6. 已有路径不回退：队名为空的赛季勾选人工收官并填写新队名
      await editBtnFor(2).trigger("click");
      el("season-edit-manual-completed").checked = true;
      el("season-edit-champion").value = "巴塞罗那";
      el("season-edit-reason").value = "空队名赛季新设人工冠军";
      await el("season-editor-form").trigger("submit");
      await flushTasks();
      expect(patchCalls.at(-1)).toEqual({
        url: "/v1/admin/league-seasons/la_liga/2025_2026",
        body: {
          manual_completed: true,
          champion_team_name: "巴塞罗那",
          reason: "空队名赛季新设人工冠军",
        },
      });
    } finally {
      app.cleanup();
    }
  });

  it("批量解除未知状态异常：加载、预检、逐条解除并刷新", async () => {
    const resolved = [];
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url === "/v1/admin/anomalies?status=open&blocking=true&limit=100") {
        return new Response(JSON.stringify({
          data: {
            items: [
              {
                anomaly_id: "anom-batch-1",
                match_id: "match-batch-1",
                type: "UNEXPECTED_PROVIDER_STATUS",
                status: "open",
                blocking: true,
                occurrence_count: 3,
                last_seen_at: "2026-12-02T22:00:00.000Z",
              },
              {
                anomaly_id: "anom-other",
                match_id: "match-other",
                type: "PROVIDER_DATA_INVALID",
                status: "open",
                blocking: true,
                occurrence_count: 1,
                last_seen_at: "2026-12-02T22:00:00.000Z",
              },
            ],
            page: { next_cursor: null, has_more: false },
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies?")) {
        return new Response(JSON.stringify({
          data: { items: [], page: { next_cursor: null, has_more: false } },
        }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/matches/match-batch-1") {
        return new Response(JSON.stringify({
          data: {
            match_id: "match-batch-1",
            match_status: "finished",
            settlement_status: "waiting",
            result_version: 1,
            regular_home_score: 2,
            regular_away_score: 1,
            open_anomalies: [
              { anomaly_id: "anom-batch-1", blocking: true, status: "open" },
            ],
          },
        }), { status: 200 });
      }
      if (method === "POST" && url === "/v1/admin/anomalies/anom-batch-1/resolve") {
        resolved.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({
          data: { anomaly_id: "anom-batch-1", audit_id: "audit-batch-1" },
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      await el("batch-anomaly-open-btn").trigger("click");
      await waitFor(
        () => el("batch-anomaly-summary").textContent.includes("待处理 1 条"),
        "batch tool did not load eligible anomaly",
      );
      expect(el("batch-anomaly-list").textContent).toContain("anom-batch-1");
      expect(el("batch-anomaly-list").textContent).not.toContain("anom-other");
      expect(el("batch-anomaly-submit-btn").disabled).toBe(true);

      el("batch-anomaly-reason").value = "BSD status mapping fix";
      await el("batch-anomaly-precheck-btn").trigger("click");
      await waitFor(
        () => el("batch-anomaly-summary").textContent.includes("预检通过 1/1"),
        "batch precheck did not pass",
      );
      expect(el("batch-anomaly-submit-btn").disabled).toBe(false);

      await el("batch-anomaly-form").trigger("submit");
      await waitFor(() => resolved.length === 1, "batch resolve did not run");
      expect(resolved[0]).toEqual({ reason: "BSD status mapping fix" });
      await waitFor(
        () => el("batch-anomaly-card").classList.contains("hidden"),
        "batch card did not close after resolve",
      );
      await waitFor(
        () => el("global-toast").textContent.includes("批量解除完成"),
        "batch success toast missing",
      );
    } finally {
      app.cleanup();
    }
  });

  it("批量解除预检失败时禁止提交", async () => {
    let resolveCalls = 0;
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url === "/v1/admin/anomalies?status=open&blocking=true&limit=100") {
        return new Response(JSON.stringify({
          data: {
            items: [{
              anomaly_id: "anom-batch-2",
              match_id: "match-batch-2",
              type: "UNEXPECTED_PROVIDER_STATUS",
              status: "open",
              blocking: true,
              occurrence_count: 1,
              last_seen_at: "2026-12-02T22:00:00.000Z",
            }],
            page: { next_cursor: null, has_more: false },
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies?")) {
        return new Response(JSON.stringify({
          data: { items: [], page: { next_cursor: null, has_more: false } },
        }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/matches/match-batch-2") {
        return new Response(JSON.stringify({
          data: {
            match_id: "match-batch-2",
            match_status: "finished",
            settlement_status: "pending",
            result_version: 1,
            regular_home_score: 2,
            regular_away_score: 1,
            open_anomalies: [
              { anomaly_id: "anom-batch-2", blocking: true, status: "open" },
            ],
          },
        }), { status: 200 });
      }
      if (method === "POST") resolveCalls += 1;
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      await el("batch-anomaly-open-btn").trigger("click");
      await waitFor(
        () => el("batch-anomaly-summary").textContent.includes("待处理 1 条"),
        "batch tool did not load eligible anomaly",
      );
      el("batch-anomaly-reason").value = "should not run";
      await el("batch-anomaly-precheck-btn").trigger("click");
      await waitFor(
        () => el("batch-anomaly-summary").textContent.includes("预检通过 0/1"),
        "batch precheck failure not reported",
      );
      expect(el("batch-anomaly-submit-btn").disabled).toBe(true);
      await el("batch-anomaly-form").trigger("submit");
      await flushTasks();
      expect(resolveCalls).toBe(0);
    } finally {
      app.cleanup();
    }
  });

  it("队徽 URL 缺失合并为顶部一条提示，不污染缺资料筛选", async () => {
    const app = await mountAdminApp(async (url) => {
      if (!url.startsWith("/v1/admin/teams")) throw new Error(`Unexpected request: ${url}`);
      return new Response(
        JSON.stringify({
          data: {
            items: [
              {
                team_id: "team-a",
                league_id: "premier_league",
                name: "Team A FC",
                name_zh: "甲队",
                logo_url: null,
                mappings: [{ provider: "bsd", provider_team_id: "1", updated_at: "2026-12-06T00:00:00.000Z" }],
              },
              {
                team_id: "team-b",
                league_id: "premier_league",
                name: "NoMapping FC",
                name_zh: "乙队",
                logo_url: null,
                mappings: [],
              },
            ],
          },
        }),
        { status: 200 },
      );
    });

    try {
      await app.el("teams-refresh-btn").trigger("click");
      await flushTasks();

      expect(app.el("teams-logo-hint").textContent).toContain("2 支球队暂未配置队徽 URL");
      expect(app.el("teams-tbody").textContent).toContain("—");
      expect(app.el("teams-tbody").textContent).not.toContain("（缺失）");

      app.el("teams-missing-only").checked = true;
      await app.el("teams-refresh-btn").trigger("click");
      await flushTasks();

      // 缺队徽不应把两支球队都算进“缺中文名/缺映射”。
      expect(app.el("teams-tbody").children).toHaveLength(1);
      expect(app.el("teams-tbody").textContent).toContain("NoMapping FC");
    } finally {
      app.cleanup();
    }
  });

  it("CR43: teams 页并行加载缺失映射候选，确认绑定直接调用 upsertTeamMapping 并移除行", async () => {
    const posted = [];
    const teamId = "00000000-0000-4000-8000-0000000000c1";
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "GET" && url.startsWith("/v1/admin/teams/mapping-candidates")) {
        return new Response(JSON.stringify({
          data: {
            generated_at: "2026-12-06T00:00:00.000Z",
            window_hours: 48,
            items: [{
              team_id: teamId,
              league_id: "premier_league",
              name: "Coventry City FC",
              name_zh: "考文垂",
              upcoming_kickoff_at: "2026-12-06T12:00:00.000Z",
              source_id: "5d",
              provider: "5dollar",
              recommended: {
                provider_team_id: "119",
                provider_team_name: "Coventry",
                confidence: "medium",
                score: 0.85,
              },
              candidates: [{
                provider_team_id: "119",
                provider_team_name: "Coventry",
                confidence: "medium",
                score: 0.85,
              }],
            }],
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/teams")) {
        return new Response(JSON.stringify({
          data: {
            items: [{
              team_id: teamId,
              league_id: "premier_league",
              name: "Coventry City FC",
              name_zh: "考文垂",
              logo_url: null,
              mappings: [],
            }],
          },
        }), { status: 200 });
      }
      if (method === "POST" && url === `/v1/admin/teams/${teamId}/mappings`) {
        posted.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({
          data: { status: "created", audit_id: "audit-c1" },
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const teamsTab = globalThis.document
        .querySelectorAll(".nav-tab")
        .find((btn) => btn.dataset.tab === "teams");
      await teamsTab.trigger("click");
      await waitFor(
        () => app.el("team-candidates-tbody").textContent.includes("考文垂"),
        "mapping candidates did not render",
      );
      expect(app.el("team-candidates-count").textContent).toBe("1");

      const confirmButton = findNodeByText(app.el("team-candidates-tbody"), "button", "确认绑定");
      expect(confirmButton).not.toBeNull();
      await confirmButton.trigger("click");
      await waitFor(() => posted.length === 1, "upsertTeamMapping was not called");

      expect(posted[0]).toEqual({
        provider: "5dollar",
        provider_team_id: "119",
        reason: "后台候选清单确认绑定",
      });
      await waitFor(
        () => app.el("team-candidates-tbody").textContent.includes("没有缺失映射"),
        "confirmed candidate row was not removed",
      );
    } finally {
      app.cleanup();
    }
  });

  it("登录进入管理台后渲染杯赛级别过滤开启态只读状态条", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(
          JSON.stringify({
            data: {
              access_token: "admin-bearer-token",
              token_type: "Bearer",
              admin: { admin_id: "a1", role: "admin", status: "active" },
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(
          JSON.stringify({
            data: {
              enabled: true,
              max_team_tier: 2,
              mode: "either",
              source: "default",
              env_keys: ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"],
              readonly: true,
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(
          JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      await waitFor(
        () => el("cup-tier-filter-banner").textContent.includes("已开启"),
        "cup tier banner was not rendered",
      );

      const banner = el("cup-tier-filter-banner");
      expect(banner.className).toContain("cup-tier-on");
      expect(banner.classList.contains("hidden")).toBe(false);
      const text = banner.textContent;
      expect(text).toContain("保留 ≤ 2 级");
      expect(text).toContain("至少一方达标");
      expect(text).toContain("默认配置");
      expect(text).toContain("CUP_MAX_TEAM_TIER");
    } finally {
      app.cleanup();
    }
  });

  it("杯赛级别过滤关闭态渲染只读状态条", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(
          JSON.stringify({
            data: {
              access_token: "admin-bearer-token",
              token_type: "Bearer",
              admin: { admin_id: "a1", role: "admin", status: "active" },
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(
          JSON.stringify({
            data: {
              enabled: false,
              max_team_tier: null,
              mode: "either",
              source: "env",
              env_keys: ["CUP_MAX_TEAM_TIER", "CUP_TIER_FILTER_MODE"],
              readonly: true,
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(
          JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      await waitFor(
        () => el("cup-tier-filter-banner").textContent.includes("已关闭"),
        "cup tier banner was not rendered",
      );

      const banner = el("cup-tier-filter-banner");
      expect(banner.className).toContain("cup-tier-off");
      expect(banner.classList.contains("hidden")).toBe(false);
      expect(banner.textContent).toContain("全级别生效");
      expect(banner.textContent).toContain("环境变量");
    } finally {
      app.cleanup();
    }
  });

  it("杯赛级别过滤接口异常时静默降级且不阻塞其他管理模块", async () => {
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(
          JSON.stringify({
            data: {
              access_token: "admin-bearer-token",
              token_type: "Bearer",
              admin: { admin_id: "a1", role: "admin", status: "active" },
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(
          JSON.stringify({ code: "INTERNAL_ERROR", message: "boom" }),
          { status: 500 },
        );
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  anomaly_id: "anom-1",
                  match_id: "match-1",
                  type: "FINISHED_NO_SCORE",
                  status: "open",
                  blocking: true,
                  occurrence_count: 1,
                  last_seen_at: "2026-12-06T00:00:00.000Z",
                },
              ],
              page: { next_cursor: null, has_more: false },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      await waitFor(
        () => el("anomalies-tbody").textContent.includes("anom-1"),
        "anomalies list was blocked by cup tier failure",
      );

      expect(el("cup-tier-filter-banner").classList.contains("hidden")).toBe(true);
      expect(el("cup-tier-filter-banner").textContent).toBe("");
      expect(el("dashboard-view").classList.contains("hidden")).toBe(false);
    } finally {
      app.cleanup();
    }
  });
});

describe("采集与运维后台前端", () => {
  it("管理 API 客户端透传运维历史 kind/cursor 与命令提交体", async () => {
    const calls = [];
    const client = createAdminApiClient({
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ data: { items: [], next_cursor: null } }), { status: 200 });
      },
    });
    await client.getOpsHistory({ kind: "delivery", cursor: "2026-12-15T00:00:00.000Z", limit: 20 });
    expect(calls[0].url).toContain("/admin/ops/history?kind=delivery&cursor=2026-12-15T00%3A00%3A00.000Z&limit=20");
    await client.submitOpsCommand({ command_id: "00000000-0000-4000-8000-000000000001", expected_version: 1, action: "probe", params: { node: "all" }, reason: "检查", confirmed: true });
    expect(calls[1].init.method).toBe("POST");
    expect(JSON.parse(calls[1].init.body).action).toBe("probe");
  });

  it("运维历史下一页与上一页会按游标重新加载，离开页面后停止轮询", async () => {
    const historyUrls = [];
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(JSON.stringify({
          data: {
            access_token: "admin-bearer-token",
            token_type: "Bearer",
            admin: { admin_id: "a1", role: "admin", status: "active" },
          },
        }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(JSON.stringify({
          data: { enabled: false, max_team_tier: null, mode: "either", source: "env", env_keys: [], readonly: true },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/ops/status") {
        return new Response(JSON.stringify({
          data: {
            server_now: "2026-12-15T00:00:00.000Z",
            route: { active_node: "B", mode: "auto", epoch: 3 },
            config: { version: 4 },
            nodes: [],
            events: [],
            deliveries: [],
            backups: [],
            keys: [],
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/ops/history")) {
        historyUrls.push(url);
        const cursor = new URL(url, "http://admin.local").searchParams.get("cursor");
        const page = cursor === "cursor-2"
          ? { items: [{ id: "page-2" }], next_cursor: null }
          : { items: [{ id: "page-1" }], next_cursor: "cursor-2" };
        return new Response(JSON.stringify({ data: page }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      const opsTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "ops");
      await opsTab.trigger("click");
      await waitFor(
        () => el("ops-history-json").textContent.includes("page-1"),
        "ops history first page did not load",
      );
      expect(el("ops-overview-route").textContent).toContain("当前主节点：B");
      expect(el("ops-history-next-btn").disabled).toBe(false);
      expect(historyUrls.some((url) => url.includes("kind=command") && !url.includes("cursor="))).toBe(true);

      await el("ops-history-next-btn").trigger("click");
      await waitFor(
        () => el("ops-history-json").textContent.includes("page-2"),
        "ops history next page did not load",
      );
      expect(historyUrls.some((url) => url.includes("cursor=cursor-2"))).toBe(true);
      expect(el("ops-history-next-btn").disabled).toBe(true);
      expect(el("ops-history-prev-btn").disabled).toBe(false);

      await el("ops-history-prev-btn").trigger("click");
      await waitFor(
        () => el("ops-history-json").textContent.includes("page-1"),
        "ops history previous page did not load",
      );
      expect(el("ops-history-prev-btn").disabled).toBe(true);
    } finally {
      const anomaliesTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "anomalies");
      if (anomaliesTab) await anomaliesTab.trigger("click");
      await flushTasks();
      await flushTasks();
      app.cleanup();
    }
  });
  it("R4-24: 运维历史上一页失败保留游标/数据/按钮，重试只回到第二页；类别切换失败保留原类别", async () => {
    const historyCalls = [];
    let armPrevFailure = false;
    let failKindOnce = true;
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(JSON.stringify({
          data: {
            access_token: "admin-bearer-token",
            token_type: "Bearer",
            admin: { admin_id: "a1", role: "admin", status: "active" },
          },
        }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(JSON.stringify({
          data: { enabled: false, max_team_tier: null, mode: "either", source: "env", env_keys: [], readonly: true },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/ops/status") {
        return new Response(JSON.stringify({
          data: {
            server_now: "2026-12-15T00:00:00.000Z",
            route: { active_node: "B", mode: "auto", epoch: 3 },
            config: { version: 4 },
            nodes: [],
            events: [],
            deliveries: [],
            backups: [],
            keys: [],
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/ops/history")) {
        const params = new URL(url, "http://admin.local").searchParams;
        const kind = params.get("kind");
        const cursor = params.get("cursor");
        historyCalls.push({ kind, cursor });
        if (kind === "config" && failKindOnce) {
          failKindOnce = false;
          return new Response(JSON.stringify({ code: "HISTORY_BOOM", message: "配置历史失败" }), { status: 500 });
        }
        if (cursor === "c2" && armPrevFailure) {
          armPrevFailure = false;
          return new Response(JSON.stringify({ code: "HISTORY_BOOM", message: "上一页失败" }), { status: 500 });
        }
        const page = cursor === "c2"
          ? { items: [{ id: "page-2" }], next_cursor: "c3" }
          : cursor === "c3"
            ? { items: [{ id: "page-3" }], next_cursor: null }
            : { items: [{ id: "page-1" }], next_cursor: "c2" };
        return new Response(JSON.stringify({ data: page }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      const opsTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "ops");
      await opsTab.trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-1"), "history first page did not load");

      await el("ops-history-next-btn").trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-2"), "history second page did not load");
      await el("ops-history-next-btn").trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-3"), "history third page did not load");
      expect(el("ops-history-next-btn").disabled).toBe(true);
      expect(el("ops-history-prev-btn").disabled).toBe(false);

      // 第三页返回上一页首次失败：数据、按钮与游标都保持第三页
      armPrevFailure = true;
      await el("ops-history-prev-btn").trigger("click");
      await waitFor(() => el("global-toast").textContent.includes("上一页失败"), "prev failure toast missing");
      expect(historyCalls.at(-1)).toEqual({ kind: "command", cursor: "c2" });
      expect(el("ops-history-json").textContent).toContain("page-3");
      expect(el("ops-history-json").textContent).not.toContain("page-2");
      expect(el("ops-history-prev-btn").disabled).toBe(false);
      expect(el("ops-history-next-btn").disabled).toBe(true);

      // 重试只回到第二页
      await el("ops-history-prev-btn").trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-2"), "history retry did not return to page-2");
      expect(el("ops-history-prev-btn").disabled).toBe(false);
      expect(el("ops-history-next-btn").disabled).toBe(false);

      // 类别切换失败：保留原类别（command）、数据与按钮
      el("ops-history-kind").value = "config";
      await el("ops-history-kind").trigger("change");
      await waitFor(() => el("global-toast").textContent.includes("配置历史失败"), "kind failure toast missing");
      expect(el("ops-history-json").textContent).toContain("page-2");
      expect(el("ops-history-kind").value).toBe("command");
      expect(el("ops-history-prev-btn").disabled).toBe(false);
      expect(el("ops-history-next-btn").disabled).toBe(false);

      // 失败后仍可按原类别翻页
      await el("ops-history-prev-btn").trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-1"), "original kind paging failed");
      expect(historyCalls.at(-1)).toEqual({ kind: "command", cursor: null });
    } finally {
      app.cleanup();
    }
  });

  it("R4-24: 自动刷新不抢占手工翻页，也不重置已翻到的分页", async () => {
    const historyCalls = [];
    const nextPage = createDeferred();
    let statusCalls = 0;
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(JSON.stringify({
          data: {
            access_token: "admin-bearer-token",
            token_type: "Bearer",
            admin: { admin_id: "a1", role: "admin", status: "active" },
          },
        }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(JSON.stringify({
          data: { enabled: false, max_team_tier: null, mode: "either", source: "env", env_keys: [], readonly: true },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/ops/status") {
        statusCalls += 1;
        return new Response(JSON.stringify({
          data: {
            server_now: "2026-12-15T00:00:00.000Z",
            route: { active_node: "B", mode: "auto", epoch: statusCalls },
            config: { version: statusCalls },
            nodes: [],
            events: [],
            deliveries: [],
            backups: [],
            keys: [],
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/ops/history")) {
        const params = new URL(url, "http://admin.local").searchParams;
        const cursor = params.get("cursor");
        historyCalls.push({ kind: params.get("kind"), cursor });
        if (cursor === "c2") return nextPage.promise;
        return new Response(JSON.stringify({ data: { items: [{ id: "page-1" }], next_cursor: "c2" } }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      const opsTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "ops");
      await opsTab.trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-1"), "history first page did not load");
      const callsAfterFirstPage = historyCalls.length;

      // 手工翻页在途时自动刷新不能触发历史请求
      await el("ops-history-next-btn").trigger("click");
      expect(historyCalls.length).toBe(callsAfterFirstPage + 1);
      await el("ops-refresh-btn").trigger("click");
      await waitFor(() => el("ops-overview-route").textContent.includes("epoch 2"), "status refresh did not apply");
      expect(historyCalls.length).toBe(callsAfterFirstPage + 1);

      nextPage.resolve(new Response(JSON.stringify({ data: { items: [{ id: "page-2" }], next_cursor: null } }), { status: 200 }));
      await waitFor(() => el("ops-history-json").textContent.includes("page-2"), "manual next page did not commit");
      const callsAfterSecondPage = historyCalls.length;

      // 已经手工翻页后，自动刷新不得把历史重置回第一页
      await el("ops-refresh-btn").trigger("click");
      await waitFor(() => el("ops-overview-route").textContent.includes("epoch 3"), "second status refresh did not apply");
      expect(historyCalls.length).toBe(callsAfterSecondPage);
      expect(el("ops-history-json").textContent).toContain("page-2");
      expect(el("ops-history-prev-btn").disabled).toBe(false);
    } finally {
      app.cleanup();
    }
  });

  it("R4-24: 退出登录后旧的状态与历史响应不再回填", async () => {
    const lateStatus = createDeferred();
    const lateHistory = createDeferred();
    let statusCalls = 0;
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(JSON.stringify({
          data: {
            access_token: "admin-bearer-token",
            token_type: "Bearer",
            admin: { admin_id: "a1", role: "admin", status: "active" },
          },
        }), { status: 200 });
      }
      if (method === "POST" && url === "/v1/admin/auth/logout") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(JSON.stringify({
          data: { enabled: false, max_team_tier: null, mode: "either", source: "env", env_keys: [], readonly: true },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/ops/status") {
        statusCalls += 1;
        if (statusCalls >= 2) return lateStatus.promise;
        return new Response(JSON.stringify({
          data: {
            server_now: "2026-12-15T00:00:00.000Z",
            route: { active_node: "B", mode: "auto", epoch: 1 },
            config: { version: 1 },
            nodes: [],
            events: [],
            deliveries: [],
            backups: [],
            keys: [],
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/ops/history")) {
        const cursor = new URL(url, "http://admin.local").searchParams.get("cursor");
        if (cursor === "c2") return lateHistory.promise;
        return new Response(JSON.stringify({ data: { items: [{ id: "page-1" }], next_cursor: "c2" } }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    try {
      const { el } = app;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      const opsTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "ops");
      await opsTab.trigger("click");
      await waitFor(() => el("ops-history-json").textContent.includes("page-1"), "history first page did not load");
      expect(el("ops-overview-route").textContent).toContain("当前主节点：B");

      // 手工翻页与状态刷新都在途时退出登录
      await el("ops-history-next-btn").trigger("click");
      await el("ops-refresh-btn").trigger("click");
      await el("logout-btn").trigger("click");
      await flushTasks();

      lateHistory.resolve(new Response(JSON.stringify({ data: { items: [{ id: "page-2" }], next_cursor: null } }), { status: 200 }));
      lateStatus.resolve(new Response(JSON.stringify({
        data: {
          server_now: "2026-12-15T00:00:00.000Z",
          route: { active_node: "C", mode: "auto", epoch: 9 },
          config: { version: 9 },
          nodes: [],
          events: [],
          deliveries: [],
          backups: [],
          keys: [],
        },
      }), { status: 200 }));
      await flushTasks();
      await flushTasks();

      expect(el("ops-history-json").textContent).toContain("page-1");
      expect(el("ops-history-json").textContent).not.toContain("page-2");
      expect(el("ops-overview-route").textContent).toContain("当前主节点：B");
      expect(el("ops-overview-route").textContent).not.toContain("当前主节点：C");
      expect(el("ops-history-next-btn").disabled).toBe(true);
      expect(el("ops-history-prev-btn").disabled).toBe(true);
      expect(el("login-view").classList.contains("hidden")).toBe(false);
    } finally {
      app.cleanup();
    }
  });

  it("R4-24: quickOpsCommand 与 submitOpsCommand 在退出/切页后返回或报错不再弹 toast、刷新状态或启动轮询", async () => {
    const commandDeferreds = [];
    let statusCalls = 0;
    let pollCommandCalls = 0;
    const app = await mountAdminApp(async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (method === "POST" && url === "/v1/admin/auth/login") {
        return new Response(JSON.stringify({
          data: {
            access_token: "admin-bearer-token",
            token_type: "Bearer",
            admin: { admin_id: "a1", role: "admin", status: "active" },
          },
        }), { status: 200 });
      }
      if (method === "POST" && url === "/v1/admin/auth/logout") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && url === "/v1/admin/cup-tier-filter") {
        return new Response(JSON.stringify({
          data: { enabled: false, max_team_tier: null, mode: "either", source: "env", env_keys: [], readonly: true },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/anomalies")) {
        return new Response(JSON.stringify({ data: { items: [], page: { next_cursor: null, has_more: false } } }), { status: 200 });
      }
      if (method === "GET" && url === "/v1/admin/ops/status") {
        statusCalls += 1;
        return new Response(JSON.stringify({
          data: {
            server_now: "2026-12-15T00:00:00.000Z",
            route: { active_node: "B", mode: "auto", epoch: 1 },
            config: { version: 1 },
            nodes: [],
            events: [],
            deliveries: [],
            backups: [],
            keys: [],
          },
        }), { status: 200 });
      }
      if (method === "GET" && url.startsWith("/v1/admin/ops/history")) {
        return new Response(JSON.stringify({ data: { items: [], next_cursor: null } }), { status: 200 });
      }
      if (method === "POST" && url === "/v1/admin/ops/commands") {
        const d = createDeferred();
        commandDeferreds.push(d);
        return d.promise;
      }
      if (method === "GET" && url.startsWith("/v1/admin/ops/commands/")) {
        pollCommandCalls += 1;
        return new Response(JSON.stringify({ data: { command_id: "c", status: "succeeded" } }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    try {
      const { el } = app;
      globalThis.window.confirm = () => true;
      el("login-token-input").value = "adm1.abc.def";
      await el("token-login-form").trigger("submit");
      const opsTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "ops");
      const anomaliesTab = globalThis.document.querySelectorAll(".nav-tab").find((btn) => btn.dataset.tab === "anomalies");
      await opsTab.trigger("click");
      await waitFor(() => el("ops-overview-route").textContent.includes("当前主节点：B"), "initial ops status did not load");

      // 1) submitOpsCommand 在途期间切出运维 Tab -> 迟到 resolve 不弹 toast、不取消确认框、不调 loadOpsStatus、不启动轮询。
      el("global-toast").textContent = "sentinel";
      el("ops-command-confirm").checked = true;
      el("ops-command-reason").value = "切页测试原因";
      el("ops-command-action").value = "set_mode";
      el("ops-command-params").value = "{\"mode\":\"auto\"}";
      const submitPending = el("ops-command-form").trigger("submit");
      await waitFor(() => commandDeferreds.length === 1, "submitOpsCommand request did not start");
      const statusBeforeSwitch = statusCalls;
      await anomaliesTab.trigger("click");
      commandDeferreds[0].resolve(new Response(JSON.stringify({ data: { command_id: "00000000-0000-4000-8000-000000000101", status: "pending" } }), { status: 200 }));
      await submitPending;
      await flushTasks();
      expect(el("global-toast").textContent).toBe("sentinel");
      expect(el("ops-command-confirm").checked).toBe(true);
      expect(statusCalls).toBe(statusBeforeSwitch);
      expect(pollCommandCalls).toBe(0);

      // 2) 切回运维 Tab，quickOpsCommand 在途期间退出登录 -> 迟到 reject 与迟到 resolve 都直接丢弃。
      await opsTab.trigger("click");
      await waitFor(() => statusCalls > statusBeforeSwitch && el("ops-overview-route").textContent.includes("当前主节点：B"), "ops status reload after return failed");
      await flushTasks();
      const statusBeforeLogout = statusCalls;
      const quickPending = el("ops-probe-all-btn").trigger("click");
      await waitFor(() => commandDeferreds.length === 2, "quickOpsCommand request did not start");
      await el("logout-btn").trigger("click");
      await flushTasks();
      expect(el("global-toast").textContent).toBe("已退出管理员会话");
      el("global-toast").textContent = "after-logout-sentinel";
      commandDeferreds[1].reject(new Error("late network error"));
      await quickPending;
      await flushTasks();
      expect(el("global-toast").textContent).toBe("after-logout-sentinel");
      expect(statusCalls).toBe(statusBeforeLogout);
      expect(pollCommandCalls).toBe(0);
    } finally {
      app.cleanup();
    }
  });
});
