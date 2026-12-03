import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const MINI_ROOT = join(HERE, "..");

const share = (() => {
  const module = { exports: {} };
  const factory = runInThisContext(
    `(function(module, exports) {\n${readFileSync(join(HERE, "share-config.js"), "utf8")}\n})`,
    { filename: join(HERE, "share-config.js") },
  );
  factory(module, module.exports);
  return module.exports;
})();

describe("share-config", () => {
  it("默认转发与朋友圈都回退品牌首页且不带参数", () => {
    expect(share.defaultShare()).toEqual({
      title: "赛事预言家 · 一起预测五大联赛与欧冠",
      path: "/pages/matches/matches",
    });
    expect(share.defaultTimeline()).toEqual({
      title: "赛事预言家 · 一起预测五大联赛与欧冠",
      query: "",
    });
  });

  it("首页按联赛名生成标题，缺省为今日热门比赛", () => {
    expect(share.matchesShare("英超")).toEqual({
      title: "英超赛程 · 赛事预言家",
      path: "/pages/matches/matches",
    });
    expect(share.matchesShare("")).toEqual({
      title: "今日热门比赛 · 赛事预言家",
      path: "/pages/matches/matches",
    });
    expect(share.matchesTimeline("西甲").query).toBe("");
  });

  it("比赛详情动态标题并编码 id，未加载时回退首页", () => {
    expect(
      share.matchDetailShare({ matchId: "m/1", homeName: "阿森纳", awayName: "曼城" }),
    ).toEqual({
      title: "阿森纳 vs 曼城 · 来预测比分",
      path: "/pages/match-detail/match-detail?id=m%2F1",
    });
    expect(
      share.matchDetailTimeline({ matchId: "m/1", homeName: "阿森纳", awayName: "曼城" }),
    ).toEqual({
      title: "阿森纳 vs 曼城 · 来预测比分",
      query: "id=m%2F1",
    });
    expect(share.matchDetailShare({ matchId: "" })).toEqual(share.defaultShare());
    expect(share.matchDetailTimeline({ matchId: "m1" })).toEqual(share.defaultTimeline());
  });

  it("公开主页编码 user_id，未加载时回退通用标题", () => {
    expect(share.publicProfileShare({ userId: "u/1", displayName: "球王" })).toEqual({
      title: "球王 的预测战绩 · 赛事预言家",
      path: "/pages/public-profile/public-profile?user_id=u%2F1",
    });
    expect(share.publicProfileTimeline({ userId: "u/1", displayName: "球王" }).query).toBe(
      "user_id=u%2F1",
    );
    expect(share.publicProfileShare({ userId: "u1" })).toEqual(share.defaultShare());
  });

  it("入群页仅编码合法邀请码，否则回退首页", () => {
    expect(share.groupJoinShare("ab12cd34")).toEqual({
      title: "来一起比预测成绩",
      path: "/pages/groups/join?code=AB12CD34",
    });
    expect(share.groupJoinTimeline("AB12CD34").query).toBe("code=AB12CD34");
    expect(share.groupJoinShare("short")).toEqual({
      title: "来一起比预测成绩",
      path: "/pages/matches/matches",
    });
    expect(share.groupJoinTimeline("")).toEqual({
      title: "来一起比预测成绩",
      query: "",
    });
  });

  it("群详情朋友圈带 group_id，转发优先带入群邀请码", () => {
    expect(share.groupDetailTimeline("g/1")).toEqual({
      title: "来一起比预测成绩",
      query: "group_id=g%2F1",
    });
    expect(share.groupDetailShare("AB12CD34").path).toBe(
      "/pages/groups/join?code=AB12CD34",
    );
    expect(share.groupDetailShare(null).path).toBe("/pages/groups/groups");
  });

  it("app.json 中全部页面都定义了转发与朋友圈生命周期回调", () => {
    const appJson = JSON.parse(readFileSync(join(MINI_ROOT, "app.json"), "utf8"));
    expect(appJson.pages).toHaveLength(13);
    for (const page of appJson.pages) {
      const source = readFileSync(join(MINI_ROOT, `${page}.js`), "utf8");
      expect(source, `${page} 缺少 onShareAppMessage`).toContain("onShareAppMessage(");
      expect(source, `${page} 缺少 onShareTimeline`).toContain("onShareTimeline(");
    }
  });
});
