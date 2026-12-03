import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const COPY_PATH = join(ROOT, "utils", "rankings-copy.js");
const SERVICE_PATH = join(ROOT, "services", "groups.js");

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
  });
}

function loadCommonJs(filePath, requireShim) {
  const module = { exports: {} };
  const source = readFileSync(filePath, "utf8");
  const factory = runInThisContext("(function(module, exports, require) {\n" + source + "\n})", {
    filename: filePath,
  });
  factory(module, module.exports, requireShim);
  return module.exports;
}

function capturePage(filePath, modules) {
  let config;
  setGlobal("Page", (pageConfig) => { config = pageConfig; });
  loadCommonJs(filePath, (id) => {
    if (Object.prototype.hasOwnProperty.call(modules, id)) return modules[id];
    if (id === "../../utils/ui-layout.js") return { headerHeight: () => 88 };
    if (id === "../../utils/level-season.js") {
      return { formatLevelSeasonLabel: (value) => String(value || "").replace("_", "—") + " 赛季" };
    }
    throw new Error("Unexpected require: " + id);
  });
  return config;
}

function instantiate(config) {
  return Object.assign({}, config, {
    data: JSON.parse(JSON.stringify(config.data || {})),
    setData(patch) { Object.assign(this.data, patch); },
  });
}

function installWx() {
  const navs = [];
  const storage = new Map();
  const modals = [];
  const toasts = [];
  setGlobal("wx", {
    navigateTo: (options) => navs.push(["navigateTo", options.url]),
    redirectTo: (options) => navs.push(["redirectTo", options.url]),
    reLaunch: (options) => navs.push(["reLaunch", options.url]),
    switchTab: (options) => navs.push(["switchTab", options.url]),
    navigateBack: (options) => navs.push(["navigateBack", options.delta]),
    setStorageSync: (key, value) => storage.set(key, value),
    getStorageSync: (key) => storage.get(key),
    removeStorageSync: (key) => storage.delete(key),
    showModal: (options) => { modals.push(options); options.success({ confirm: true }); },
    showToast: (options) => toasts.push(options),
    setClipboardData: (options) => options.success(),
  });
  return { navs, storage, modals, toasts };
}

function loadPage(page, serviceOverrides = {}) {
  const COPY = loadCommonJs(COPY_PATH, () => { throw new Error("COPY has no dependencies"); });
  const services = {
    listMyGroups: vi.fn(async () => ({ statusCode: 200, data: { items: [] } })),
    createGroup: vi.fn(async () => ({ statusCode: 201, data: { group_id: "group-1", invite_code: "ABCDEFGH" } })),
    joinGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-1" } })),
    getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-1", invite_code: "ABCDEFGH" } })),
    leaveGroup: vi.fn(async () => ({ statusCode: 204 })),
    dissolveGroup: vi.fn(async () => ({ statusCode: 204 })),
    isValidInviteCode: (code) => typeof code === "string" && /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(code),
    ...serviceOverrides,
  };
  const file = join(HERE, page + ".js");
  const config = capturePage(file, {
    "../../services/groups.js": services,
    "../../utils/rankings-copy.js": COPY,
  });
  return { config, services };
}

function loadRankingsPage() {
  const COPY = loadCommonJs(COPY_PATH, () => { throw new Error("COPY has no dependencies"); });
  const config = capturePage(join(ROOT, "pages", "rankings", "rankings.js"), {
    "../../services/rankings.js": { listRankings: vi.fn(async () => ({ statusCode: 200, data: {} })) },
    "../../services/profile.js": { getMyProfile: vi.fn() },
    "../../services/levels.js": { getMyLevels: vi.fn() },
    "../../services/groups.js": { listMyGroups: vi.fn() },
    "../../utils/rankings-view-model.js": { buildRankingViewModel: vi.fn(() => ({})) },
    "../../utils/rankings-copy.js": COPY,
    "../../services/auth.js": { getLoginGeneration: () => 0 },
  });
  return config;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("groups services", () => {
  it("uses the group API methods and validates invite codes before sending", async () => {
    const calls = [];
    const service = loadCommonJs(SERVICE_PATH, (id) => {
      if (id !== "./api.js") throw new Error("Unexpected require: " + id);
      return { request: (request) => { calls.push(request); return Promise.resolve({ statusCode: 200 }); } };
    });
    await service.listMyGroups({ limit: 20, cursor: "next" });
    await service.createGroup();
    const invalid = await service.joinGroup("bad-code");
    await service.joinGroup("ABCDEFGH");
    await service.leaveGroup("group-1");
    await service.dissolveGroup("group-1");
    await service.getGroup("group-1");
    await service.leaveGroup("group/1?a=b");
    await service.dissolveGroup("group/1?a=b");
    await service.getGroup("group/1?a=b");
    expect(invalid.statusCode).toBe(422);
    expect(calls).toEqual([
      { method: "GET", path: "/v1/groups/me", query: { limit: 20, cursor: "next" } },
      { method: "POST", path: "/v1/groups", data: {} },
      { method: "POST", path: "/v1/groups/join", data: { invite_code: "ABCDEFGH" } },
      { method: "POST", path: "/v1/groups/group-1/leave" },
      { method: "DELETE", path: "/v1/groups/group-1" },
      { method: "GET", path: "/v1/groups/group-1" },
      { method: "POST", path: "/v1/groups/group%2F1%3Fa%3Db/leave" },
      { method: "DELETE", path: "/v1/groups/group%2F1%3Fa%3Db" },
      { method: "GET", path: "/v1/groups/group%2F1%3Fa%3Db" },
    ]);
  });
});

describe("group pages", () => {
  it("hides create and join controls at their limits", async () => {
    installWx();
    const items = Array.from({ length: 20 }, (_, index) => ({
      group_id: "group-" + index,
      role: index < 5 ? "owner" : "member",
      member_count: 2,
    }));
    const { config } = loadPage("groups", {
      listMyGroups: vi.fn(async () => ({ statusCode: 200, data: { items } })),
    });
    const page = instantiate(config);
    page.onShow();
    await flush();
    expect(page.data.canJoin).toBe(false);
    expect(page.data.canCreate).toBe(false);
    expect(page.data.groups[0]).toMatchObject({ memberCountText: "2 位成员", roleText: "群主" });
  });

  it("shows create and join controls for a user without groups", async () => {
    installWx();
    const { config } = loadPage("groups");
    const page = instantiate(config);
    page.onShow();
    await flush();
    expect(page.data.state).toBe("ready");
    expect(page.data.groups).toEqual([]);
    expect(page.data.canCreate).toBe(true);
    expect(page.data.canJoin).toBe(true);
  });

  it("opens the invite entry page from the no-group guide", () => {
    const { navs } = installWx();
    const { config } = loadPage("groups");
    const page = instantiate(config);
    page.setData({ canJoin: true });
    page.onJoinTap();
    expect(navs).toEqual([["navigateTo", "/pages/groups/join"]]);
  });

  it("opens the created group detail page", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("groups");
    const page = instantiate(config);
    page.setData({ canCreate: true });
    page.onCreateTap();
    await flush();
    expect(services.createGroup).toHaveBeenCalledOnce();
    expect(wxStub.navs).toEqual([["navigateTo", "/pages/groups/detail?group_id=group-1&created=1&owned_count=1"]]);
  });

  it("can create a second group after returning to the groups page", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("groups");
    const page = instantiate(config);
    page.onShow();
    await flush();
    page.onCreateTap();
    await flush();
    page.onShow();
    await flush();
    page.onCreateTap();
    await flush();
    expect(services.createGroup).toHaveBeenCalledTimes(2);
    expect(wxStub.navs).toEqual([
      ["navigateTo", "/pages/groups/detail?group_id=group-1&created=1&owned_count=1"],
      ["navigateTo", "/pages/groups/detail?group_id=group-1&created=1&owned_count=1"],
    ]);
  });

  it("recovers loading state when group list or creation rejects", async () => {
    installWx();
    const { config } = loadPage("groups", {
      listMyGroups: vi.fn(() => Promise.reject(new Error("network"))),
      createGroup: vi.fn(() => Promise.reject(new Error("network"))),
    });
    const page = instantiate(config);
    page.onShow();
    await flush();
    expect(page.data.state).toBe("error");
    expect(page.data.loadingAction).toBe(false);
    expect(page.data.errorMessage).toBe("读取群信息失败");

    page.setData({ canCreate: true });
    page.onCreateTap();
    await flush();
    expect(page.data.loadingAction).toBe(false);
    expect(page.data.errorMessage).toBe("操作失败，请重试");
  });

  it("shows remaining invite digits and enables join only for a valid eight-character code", () => {
    installWx();
    const { config } = loadPage("join");
    const page = instantiate(config);
    page.onLoad({});
    expect(page.data.remainingDigits).toBe(8);
    expect(page.data.canConfirm).toBe(false);
    page.onInviteInput({ detail: { value: "ab23cd45" } });
    expect(page.data.inviteCode).toBe("AB23CD45");
    expect(page.data.remainingDigits).toBe(0);
    expect(page.data.canConfirm).toBe(true);
  });

  it("keeps an invite code across login, resets loading, and returns to the confirmation page", async () => {
    const wxStub = installWx();
    const { config } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 401, code: "UNAUTHORIZED" })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    expect(page.data.loading).toBe(false);
    expect(wxStub.storage.get("pending_group_invite_code")).toBe("ABCDEFGH");
    expect(wxStub.navs).toEqual([["redirectTo", "/pages/session/session"]]);
  });

  it("strips spaces, uppercases, truncates to 8 chars, and flags invalid 8-char codes immediately", () => {
    installWx();
    const wxml = readFileSync(join(HERE, "join.wxml"), "utf8");
    expect(wxml).toContain('maxlength="12"');
    const { config } = loadPage("join");
    const page = instantiate(config);
    page.onLoad({ code: "  ab23 cd45 " });
    expect(page.data.inviteCode).toBe("AB23CD45");
    expect(page.data.canConfirm).toBe(true);
    expect(page.data.errorMessage).toBe("");

    page.onInviteInput({ detail: { value: " ab23 cd45 extra " } });
    expect(page.data.inviteCode).toBe("AB23CD45");
    expect(page.data.canConfirm).toBe(true);
    expect(page.data.errorMessage).toBe("");

    page.onInviteInput({ detail: { value: "ab23 cd0o" } });
    expect(page.data.inviteCode).toBe("AB23CD0O");
    expect(page.data.remainingDigits).toBe(0);
    expect(page.data.canConfirm).toBe(false);
    expect(page.data.errorMessage).toBe("邀请码缺失或格式不正确");

    page.onInviteInput({ detail: { value: "AB23CD0" } });
    expect(page.data.errorMessage).toBe("");
  });

  it("returns to the pending invite after session initialization", async () => {
    const wxStub = installWx();
    wxStub.storage.set("pending_group_invite_code", "ABCDEFGH");
    const { config } = (() => {
      const file = join(ROOT, "pages", "session", "session.js");
      const storeNickname = vi.fn();
      const config = capturePage(file, {
        "../../services/session.js": {
          initSession: vi.fn(async () => ({ statusCode: 201, data: { nickname: "Sky" } })),
        },
        "../../utils/nickname.js": { storeNickname },
      });
      return { config, storeNickname };
    })();
    const page = instantiate(config);
    // 会话页现在会先做本地非空校验；真实用户必先填昵称才能提交。
    page.setData({ nickname: "Sky" });
    page.onSubmit();
    await flush();
    expect(wxStub.storage.has("pending_group_invite_code")).toBe(false);
    expect(wxStub.navs).toEqual([[
      "reLaunch",
      "/pages/groups/join?code=ABCDEFGH",
    ]]);
  });

  it("enters the group board directly after a successful join without redundant listMyGroups", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("join", {
      listMyGroups: vi.fn(async () => ({ statusCode: 200, data: { items: [{ group_id: "group-1" }] } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    expect(services.listMyGroups).not.toHaveBeenCalled();
    expect(page.data.loading).toBe(false);
    expect(wxStub.storage.get("pending_ranking_group_id")).toBe("group-1");
    expect(wxStub.navs).toEqual([["switchTab", "/pages/rankings/rankings"]]);
  });

  it("jumps directly via result.details.group_id on GROUP_ALREADY_MEMBER without calling listMyGroups or getGroup", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({
        statusCode: 409,
        code: "GROUP_ALREADY_MEMBER",
        details: { group_id: "group-direct" },
      })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    expect(services.listMyGroups).not.toHaveBeenCalled();
    expect(services.getGroup).not.toHaveBeenCalled();
    expect(page.data.loading).toBe(false);
    expect(wxStub.storage.get("pending_ranking_group_id")).toBe("group-direct");
    expect(wxStub.navs).toEqual([["switchTab", "/pages/rankings/rankings"]]);
  });

  it("resolves GROUP_ALREADY_MEMBER without details.group_id by reading member group details once", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups: vi.fn(async () => ({ statusCode: 200, data: { items: [{ group_id: "group-existing" }] } })),
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-existing", invite_code: "ABCDEFGH" } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    await flush();
    expect(services.listMyGroups).toHaveBeenCalledTimes(1);
    expect(services.getGroup).toHaveBeenCalledWith("group-existing");
    expect(wxStub.navs).toEqual([["switchTab", "/pages/rankings/rankings"]]);
  });

  it("shows bad share parameters without attempting a join", () => {
    installWx();
    const { config, services } = loadPage("join");
    const page = instantiate(config);
    page.onLoad({ code: "invalid" });
    page.onConfirm();
    expect(page.data.state).toBe("ready");
    expect(page.data.errorMessage).toContain("邀请码");
    expect(services.joinGroup).not.toHaveBeenCalled();
  });

  it("shares a fixed title and invite-code path from the group detail page", async () => {
    installWx();
    const { config } = loadPage("detail");
    const page = instantiate(config);
    page.onLoad({ group_id: "group-1" });
    await flush();
    expect(page.onShareAppMessage()).toEqual({
      title: "来一起比预测成绩",
      path: "/pages/groups/join?code=ABCDEFGH",
    });
  });

  it("朋友圈单页模式跳转被拦截时展示邀请码兜底而不再白屏", () => {
    const wxStub = installWx();
    globalThis.wx.redirectTo = (options) => options.fail && options.fail();
    globalThis.wx.navigateTo = (options) => options.fail && options.fail();
    const { config } = loadPage("detail");
    const page = instantiate(config);
    page.onLoad({ code: "ab12cd34" });
    expect(page.data.state).toBe("timelineInvite");
    expect(page.data.timelineInviteCode).toBe("AB12 CD34");
    expect(page.data.timelineInviteText).toContain("前往小程序");
    expect(wxStub.navs).toEqual([]);
    const wxml = readFileSync(join(HERE, "detail.wxml"), "utf8");
    expect(wxml).toContain("state === 'timelineInvite'");
  });

  it("marks a newly created group and copies its invite code", async () => {
    const wxStub = installWx();
    let copied;
    globalThis.wx.setClipboardData = (options) => { copied = options.data; options.success(); };
    const { config } = loadPage("detail");
    const page = instantiate(config);
    page.onLoad({ group_id: "group-1", created: "1", owned_count: "1" });
    await flush();
    expect(page.data.title).toBe("创建成功");
    expect(page.data.ownedCountText).toBe("1 / 5");
    expect(page.data.group.formattedInviteCode).toBe("ABCD EFGH");
    page.onCopyInviteTap();
    expect(copied).toBe("ABCDEFGH");
    expect(wxStub.toasts).toEqual([{ title: "邀请码已复制", icon: "none" }]);
  });

  it("opens the groups page for the global invite entry", () => {
    const wxStub = installWx();
    const page = instantiate(loadRankingsPage());
    page.onInviteTap();
    expect(wxStub.navs).toEqual([["navigateTo", "/pages/groups/groups"]]);
    expect(wxStub.toasts).toEqual([]);
  });

  it("opens the current group detail for group invite sharing without a toast", () => {
    const wxStub = installWx();
    const page = instantiate(loadRankingsPage());
    page.setData({ scope: "group", groupId: "group-1" });
    page.onInviteTap();
    expect(wxStub.navs).toEqual([
      ["navigateTo", "/pages/groups/detail?group_id=group-1"],
    ]);
    expect(wxStub.toasts).toEqual([]);
  });

  it("leaves a member group after confirmation", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("detail", {
      getGroup: vi.fn(async () => ({ statusCode: 200, data: {
        group_id: "group-1", invite_code: "ABCDEFGH", member_count: 2, role: "member",
      } })),
    });
    const page = instantiate(config);
    page.onLoad({ group_id: "group-1" });
    await flush();
    page.onLeaveTap();
    await flush();
    expect(services.leaveGroup).toHaveBeenCalledWith("group-1");
    expect(wxStub.navs).toEqual([["navigateBack", 1]]);
  });

  it("dissolves an owner group after confirmation", async () => {
    const wxStub = installWx();
    const { config, services } = loadPage("detail", {
      getGroup: vi.fn(async () => ({ statusCode: 200, data: {
        group_id: "group-1", invite_code: "ABCDEFGH", member_count: 2, role: "owner",
      } })),
    });
    const page = instantiate(config);
    page.onLoad({ group_id: "group-1" });
    await flush();
    page.onDissolveTap();
    await flush();
    expect(services.dissolveGroup).toHaveBeenCalledWith("group-1");
    expect(wxStub.navs).toEqual([["navigateBack", 1]]);
  });
});

describe("join error recovery", () => {
  it("exposes 重新输入 and 重试 on the error panel", () => {
    const wxml = readFileSync(join(HERE, "join.wxml"), "utf8");
    const errorBlock = wxml.match(/state === 'error'[\s\S]*?<\/view>\s*<\/view>/)[0];
    expect(errorBlock).toContain("重新输入");
    expect(errorBlock).toContain("重试");
    expect(errorBlock).toContain('bindtap="onReenter"');
    expect(errorBlock).toContain('bindtap="onRetry"');
  });

  it("keeps membership refresh failures in error and retries without joining again", async () => {
    const wxStub = installWx();
    const listMyGroups = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, message: "读取群信息失败" })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ group_id: "group-1" }] } });
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups,
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-1", invite_code: "ABCDEFGH" } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    await flush();

    expect(page.data.state).toBe("error");
    expect(page.data.errorMessage).toContain("读取群信息失败");
    expect(services.joinGroup).toHaveBeenCalledTimes(1);

    page.onRetry();
    await flush();
    await flush();

    expect(services.joinGroup).toHaveBeenCalledTimes(1);
    expect(listMyGroups).toHaveBeenCalledTimes(2);
    expect(wxStub.storage.get("pending_ranking_group_id")).toBe("group-1");
    expect(wxStub.navs).toEqual([["switchTab", "/pages/rankings/rankings"]]);
  });

  it("returns to the invite form from 重新输入 without joining again", async () => {
    installWx();
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups: vi.fn(async () => ({ statusCode: 500, message: "读取群信息失败" })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    await flush();
    expect(page.data.state).toBe("error");

    page.onReenter();

    expect(page.data.state).toBe("ready");
    expect(page.data.loading).toBe(false);
    expect(page.data.errorMessage).toBe("");
    expect(page.data.inviteCode).toBe("ABCDEFGH");
    expect(page.data.canConfirm).toBe(true);
    expect(services.joinGroup).toHaveBeenCalledTimes(1);
  });

  it("retries GROUP_ALREADY_MEMBER membership lookup without joining again", async () => {
    const wxStub = installWx();
    const listMyGroups = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, message: "读取群信息失败" })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ group_id: "group-existing" }] } });
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups,
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-existing", invite_code: "ABCDEFGH" } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    await flush();

    expect(page.data.state).toBe("error");
    expect(services.joinGroup).toHaveBeenCalledTimes(1);

    page.onRetry();
    await flush();
    await flush();

    expect(services.joinGroup).toHaveBeenCalledTimes(1);
    expect(services.getGroup).toHaveBeenCalledWith("group-existing");
    expect(wxStub.navs).toEqual([["switchTab", "/pages/rankings/rankings"]]);
  });

  it("surfaces membership lookup rejection as error and recovers on retry", async () => {
    const wxStub = installWx();
    const listMyGroups = vi.fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ group_id: "group-1" }] } });
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups,
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-1", invite_code: "ABCDEFGH" } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    await flush();

    expect(page.data.state).toBe("error");
    expect(page.data.loading).toBe(false);
    expect(services.joinGroup).toHaveBeenCalledTimes(1);

    page.onRetry();
    await flush();
    await flush();

    expect(services.joinGroup).toHaveBeenCalledTimes(1);
    expect(wxStub.navs).toEqual([["switchTab", "/pages/rankings/rankings"]]);
  });

  it("ignores a stale membership response after 重新输入", async () => {
    const wxStub = installWx();
    const firstList = deferred();
    const listMyGroups = vi.fn(() => firstList.promise);
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups,
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-1", invite_code: "ABCDEFGH" } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    expect(page.data.loading).toBe(true);

    firstList.reject({ statusCode: 500, message: "读取群信息失败" });
    await flush();
    expect(page.data.state).toBe("error");

    const secondList = deferred();
    listMyGroups.mockImplementationOnce(() => secondList.promise);
    page.onRetry();
    await flush();
    page.onReenter();
    secondList.resolve({ statusCode: 200, data: { items: [{ group_id: "group-1" }] } });
    await flush();

    expect(page.data.state).toBe("ready");
    expect(wxStub.navs).toEqual([]);
    expect(wxStub.storage.get("pending_ranking_group_id")).toBeUndefined();
    expect(services.joinGroup).toHaveBeenCalledTimes(1);
  });

  it("does not start a second recovery while retry is already loading", async () => {
    installWx();
    const pending = deferred();
    const listMyGroups = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, message: "读取群信息失败" })
      .mockImplementationOnce(() => pending.promise);
    const { config, services } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups,
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "group-1", invite_code: "ABCDEFGH" } })),
    });
    const page = instantiate(config);
    page.onLoad({ code: "ABCDEFGH" });
    page.onConfirm();
    await flush();
    await flush();

    page.onRetry();
    page.onRetry();
    pending.resolve({ statusCode: 200, data: { items: [{ group_id: "group-1" }] } });
    await flush();

    expect(services.joinGroup).toHaveBeenCalledTimes(1);
    expect(listMyGroups).toHaveBeenCalledTimes(2);
  });

  it("hides create button when 20 groups are joined even with 0 owned groups", async () => {
    installWx();
    const items = Array.from({ length: 20 }, (_, index) => ({
      group_id: "group-" + index,
      role: "member",
      member_count: 2,
    }));
    const { config } = loadPage("groups", {
      listMyGroups: vi.fn(async () => ({ statusCode: 200, data: { items } })),
    });
    const page = instantiate(config);
    await page.onShow();
    expect(page.data.ownedCount).toBe(0);
    expect(page.data.canJoin).toBe(false);
    expect(page.data.canCreate).toBe(false);
  });

  it("handles 401/409 and loginGeneration changes on groups page", async () => {
    const wxStub = installWx();
    const wxml = readFileSync(join(HERE, "groups.wxml"), "utf8");
    expect(wxml).toContain("state === 'unauthorized'");
    expect(wxml).toContain('bindtap="onLoginTap"');
    expect(wxml).toContain("state === 'userDeleted'");

    let generation = 0;
    const listMyGroups = vi.fn()
      .mockResolvedValueOnce({ statusCode: 401, code: "UNAUTHORIZED", message: "请先登录" })
      .mockResolvedValueOnce({ statusCode: 409, code: "USER_DELETED", message: "账号已注销" })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ group_id: "g-new", role: "member", member_count: 2 }] } });

    const COPY = loadCommonJs(COPY_PATH, () => { throw new Error("COPY has no dependencies"); });
    const config = capturePage(join(HERE, "groups.js"), {
      "../../services/groups.js": { listMyGroups, createGroup: vi.fn() },
      "../../utils/rankings-copy.js": COPY,
      "../../services/auth.js": { getLoginGeneration: () => generation },
    });
    const page = instantiate(config);

    await page.onShow();
    expect(page.data.state).toBe("unauthorized");
    page.onLoginTap();
    expect(wxStub.navs).toContainEqual(["navigateTo", "/pages/session/session?return_to=groups"]);

    await page.onShow();
    expect(page.data.state).toBe("userDeleted");
    expect(page.data.errorMessage).toBe("账号已注销");

    generation = 1;
    await page.onShow();
    expect(page.data.state).toBe("ready");
    expect(page.data.groups.map((item) => item.group_id)).toEqual(["g-new"]);
  });
});

describe("groups list lock and request ordering", () => {
  it("G-1: keeps create locked across onShow list success and failure while createGroup is pending", async () => {
    installWx();
    const createDeferred = deferred();
    const listMyGroups = vi.fn()
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [] } })
      .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ group_id: "g1", role: "member", member_count: 2 }] } })
      .mockRejectedValueOnce(new Error("network"));
    const createGroup = vi.fn(() => createDeferred.promise);
    const { config } = loadPage("groups", { listMyGroups, createGroup });
    const page = instantiate(config);

    page.onShow();
    await flush();
    expect(page.data.canCreate).toBe(true);

    const creating = page.onCreateTap();
    expect(page.data.loadingAction).toBe(true);
    expect(createGroup).toHaveBeenCalledTimes(1);

    await page.onShow();
    expect(page.data.state).toBe("ready");
    expect(page.data.loadingAction).toBe(true);
    page.onCreateTap();
    expect(createGroup).toHaveBeenCalledTimes(1);

    await page.onShow();
    expect(page.data.state).toBe("error");
    expect(page.data.loadingAction).toBe(true);
    page.onCreateTap();
    expect(createGroup).toHaveBeenCalledTimes(1);

    createDeferred.resolve({ statusCode: 201, data: { group_id: "created-1", invite_code: "ABCDEFGH" } });
    await creating;
    expect(page.data.loadingAction).toBe(false);
  });

  it("G-2: resets loadingAction and shows error message on business failure", async () => {
    installWx();
    const createGroup = vi.fn()
      .mockResolvedValueOnce({ statusCode: 409, code: "GROUP_OWNED_LIMIT_REACHED" })
      .mockResolvedValueOnce({ statusCode: 500, message: "创建失败" });
    const { config } = loadPage("groups", { createGroup });
    const page = instantiate(config);
    page.setData({ canCreate: true });

    await page.onCreateTap();
    expect(page.data.loadingAction).toBe(false);
    expect(page.data.errorMessage).toBe("已达到创建群数量上限");

    await page.onCreateTap();
    expect(page.data.loadingAction).toBe(false);
    expect(page.data.errorMessage).toBe("创建失败");
  });

  it("G-3: ignores stale loadGroups success, non-200, or rejection", async () => {
    installWx();
    const reqA = deferred();
    const reqB = deferred();
    const reqC = deferred();
    const reqD = deferred();
    const reqE = deferred();
    const reqF = deferred();
    const staleItems = Array.from({ length: 5 }, (_, index) => ({
      group_id: `stale-${index}`,
      role: "owner",
      member_count: 3,
    }));
    const freshItems = [{ group_id: "fresh-1", role: "member", member_count: 2 }];
    const listMyGroups = vi.fn()
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise)
      .mockImplementationOnce(() => reqC.promise)
      .mockImplementationOnce(() => reqD.promise)
      .mockImplementationOnce(() => reqE.promise)
      .mockImplementationOnce(() => reqF.promise)
      .mockResolvedValueOnce({ statusCode: 200, data: { items: freshItems } });
    const { config } = loadPage("groups", { listMyGroups });
    const page = instantiate(config);

    // 1) B resolves first, stale A resolves later with different data and ownedCount=5
    const pA = page.onShow();
    const pB = page.onShow();
    reqB.resolve({ statusCode: 200, data: { items: freshItems } });
    await pB;
    expect(page.data.state).toBe("ready");
    expect(page.data.groups.map((item) => item.group_id)).toEqual(["fresh-1"]);
    expect(page.data.ownedCount).toBe(0);
    expect(page.data.canCreate).toBe(true);

    reqA.resolve({ statusCode: 200, data: { items: staleItems } });
    await pA;
    expect(page.data.state).toBe("ready");
    expect(page.data.groups.map((item) => item.group_id)).toEqual(["fresh-1"]);
    expect(page.data.ownedCount).toBe(0);
    expect(page.data.canCreate).toBe(true);

    // 2) D resolves first, stale C rejects later
    const pC = page.onShow();
    const pD = page.onShow();
    reqD.resolve({ statusCode: 200, data: { items: freshItems } });
    await pD;
    reqC.reject(new Error("stale network error"));
    await pC;
    expect(page.data.state).toBe("ready");
    expect(page.data.groups.map((item) => item.group_id)).toEqual(["fresh-1"]);
    expect(page.data.errorMessage).toBe("");

    // 3) F fails with non-200 first, stale E resolves 200 later, then retry recovers
    const pE = page.onShow();
    const pF = page.onShow();
    reqF.resolve({ statusCode: 500, message: "最新失败" });
    await pF;
    expect(page.data.state).toBe("error");
    expect(page.data.errorMessage).toBe("最新失败");

    reqE.resolve({ statusCode: 200, data: { items: staleItems } });
    await pE;
    expect(page.data.state).toBe("error");
    expect(page.data.errorMessage).toBe("最新失败");
    expect(page.data.groups.map((item) => item.group_id)).toEqual(["fresh-1"]);

    await page.onRetry();
    expect(page.data.state).toBe("ready");
    expect(page.data.groups.map((item) => item.group_id)).toEqual(["fresh-1"]);
  });

  it("[CR50-13] disables join input while loading and computes canConfirm dynamically on every recovery/error branch", async () => {
    const wxml = readFileSync(join(HERE, "join.wxml"), "utf8");
    expect(wxml).toMatch(/<input[^>]*disabled="\{\{loading\}\}"/);

    // 1) joinGroup non-200 error & network rejection with mutated invalid inviteCode
    installWx();
    const errDeferred = deferred();
    const rejDeferred = deferred();
    const { config: c1 } = loadPage("join", {
      joinGroup: vi.fn()
        .mockImplementationOnce(() => errDeferred.promise)
        .mockImplementationOnce(() => rejDeferred.promise),
    });
    const p1 = instantiate(c1);
    p1.onLoad({ code: "ABCDEFGH" });
    p1.onConfirm();
    p1.setData({ inviteCode: "BAD" });
    errDeferred.resolve({ statusCode: 404, code: "GROUP_NOT_FOUND" });
    await flush();
    expect(p1.data.loading).toBe(false);
    expect(p1.data.canConfirm).toBe(false);

    p1.setInviteCode("ABCDEFGH", "");
    p1.onConfirm();
    p1.setData({ inviteCode: "123" });
    rejDeferred.reject(new Error("network"));
    await flush();
    expect(p1.data.loading).toBe(false);
    expect(p1.data.canConfirm).toBe(false);

    // 2) failRecovery (GROUP_ALREADY_MEMBER -> listMyGroups 500) & openExistingGroup !match
    const listDeferred = deferred();
    const { config: c2 } = loadPage("join", {
      joinGroup: vi.fn(async () => ({ statusCode: 409, code: "GROUP_ALREADY_MEMBER" })),
      listMyGroups: vi.fn()
        .mockImplementationOnce(() => listDeferred.promise)
        .mockResolvedValueOnce({ statusCode: 200, data: { items: [{ group_id: "g1" }] } }),
      getGroup: vi.fn(async () => ({ statusCode: 200, data: { group_id: "g1", invite_code: "ZZZZZZZZ" } })),
    });
    const p2 = instantiate(c2);
    p2.onLoad({ code: "ABCDEFGH" });
    p2.onConfirm();
    await flush();
    p2.setData({ inviteCode: "SHORT" });
    listDeferred.resolve({ statusCode: 500, message: "读取失败" });
    await flush();
    expect(p2.data.state).toBe("error");
    expect(p2.data.canConfirm).toBe(false);

    p2.setInviteCode("ABCDEFGH", "");
    p2.onConfirm();
    p2.setData({ inviteCode: "SHORT" });
    await flush();
    await flush();
    expect(p2.data.state).toBe("ready");
    expect(p2.data.canConfirm).toBe(false);

    // 3) openGroup switchTab fail
    installWx();
    globalThis.wx.switchTab = (options) => { if (options.fail) options.fail(); };
    const { config: c3 } = loadPage("join");
    const p3 = instantiate(c3);
    p3.onLoad({ code: "ABCDEFGH" });
    p3.setData({ inviteCode: "INVALID" });
    p3.openGroup("group-1");
    expect(p3.data.state).toBe("error");
    expect(p3.data.canConfirm).toBe(false);
  });

  it("[CR50-14] keeps account B createGroup lock/error/navigation untouched when stale account A resolves or rejects", async () => {
    const wxStub = installWx();
    let generation = 0;
    const reqA1 = deferred();
    const reqB1 = deferred();
    const reqA2 = deferred();
    const reqB2 = deferred();
    const createGroup = vi.fn()
      .mockImplementationOnce(() => reqA1.promise)
      .mockImplementationOnce(() => reqB1.promise)
      .mockImplementationOnce(() => reqA2.promise)
      .mockImplementationOnce(() => reqB2.promise);
    const listMyGroups = vi.fn(async () => ({ statusCode: 200, data: { items: [] } }));
    const COPY = loadCommonJs(COPY_PATH, () => { throw new Error("COPY has no dependencies"); });
    const config = capturePage(join(HERE, "groups.js"), {
      "../../services/groups.js": { listMyGroups, createGroup },
      "../../utils/rankings-copy.js": COPY,
      "../../services/auth.js": { getLoginGeneration: () => generation },
    });
    const page = instantiate(config);

    // Case 1: Account A resolves while Account B has an in-flight createGroup
    await page.onShow();
    const pA1 = page.onCreateTap();
    expect(page.data.loadingAction).toBe(true);

    generation = 1;
    await page.onShow();
    const pB1 = page.onCreateTap();
    expect(page.data.loadingAction).toBe(true);

    reqA1.resolve({ statusCode: 201, data: { group_id: "group-a", invite_code: "AAAAAAAA" } });
    await pA1;
    expect(page.data.loadingAction).toBe(true);
    expect(page.data.errorMessage).toBe("");
    expect(wxStub.navs).toEqual([]);

    reqB1.resolve({ statusCode: 201, data: { group_id: "group-b", invite_code: "BBBBBBBB" } });
    await pB1;
    expect(page.data.loadingAction).toBe(false);
    expect(wxStub.navs).toEqual([["navigateTo", "/pages/groups/detail?group_id=group-b&created=1&owned_count=1"]]);

    // Case 2: Account A rejects while Account B has an in-flight createGroup
    const pA2 = page.onCreateTap();
    expect(page.data.loadingAction).toBe(true);

    generation = 2;
    await page.onShow();
    const pB2 = page.onCreateTap();
    expect(page.data.loadingAction).toBe(true);

    reqA2.reject(new Error("stale network failure"));
    await pA2;
    expect(page.data.loadingAction).toBe(true);
    expect(page.data.errorMessage).toBe("");

    reqB2.resolve({ statusCode: 201, data: { group_id: "group-c", invite_code: "CCCCCCCC" } });
    await pB2;
    expect(page.data.loadingAction).toBe(false);
    expect(wxStub.navs).toHaveLength(2);
    expect(wxStub.navs[1]).toEqual(["navigateTo", "/pages/groups/detail?group_id=group-c&created=1&owned_count=1"]);
  });
});
