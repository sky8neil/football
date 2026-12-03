import { describe, expect, it } from "vitest";
import { findSuspiciousDuplicateGroups, leagueRelation } from "./team-dedup-audit.mjs";

// 与 src/domain/config.ts 的 SUPPORTED_LEAGUES 关系保持一致（只取本测试需要的字段）
const LEAGUES = new Map([
  ["premier_league", { league_id: "premier_league", parent_league_id: null, is_cup: false }],
  ["la_liga", { league_id: "la_liga", parent_league_id: null, is_cup: false }],
  ["fa_cup", { league_id: "fa_cup", parent_league_id: "premier_league", is_cup: true }],
  ["efl_cup", { league_id: "efl_cup", parent_league_id: "premier_league", is_cup: true }],
  ["copa_del_rey", { league_id: "copa_del_rey", parent_league_id: "la_liga", is_cup: true }],
  ["champions_league", { league_id: "champions_league", parent_league_id: null, is_cup: false }],
]);
const leagueById = (id) => LEAGUES.get(id);

// 测试用最小规范化：真实实现来自 dist/application/provider-team-sync.js（去音标 + 去 FC/CF 等后缀）
const canonicalAliasKey = (name) =>
  name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\b(fc|cf|afc|sc|ac)\b/g, "")
    .trim();

function team(id, name, leagueId, status = "active") {
  return { team_id: id, name, name_zh: null, league_id: leagueId, status };
}

describe("leagueRelation", () => {
  it("同联赛算重复", () => {
    expect(leagueRelation("premier_league", "premier_league", leagueById)).toBe("same_league");
  });

  it("杯赛与父联赛算重复", () => {
    expect(leagueRelation("fa_cup", "premier_league", leagueById)).toBe("cup_parent");
    expect(leagueRelation("premier_league", "fa_cup", leagueById)).toBe("cup_parent");
    expect(leagueRelation("copa_del_rey", "la_liga", leagueById)).toBe("cup_parent");
  });

  it("同一父联赛的两个杯赛算重复", () => {
    expect(leagueRelation("fa_cup", "efl_cup", leagueById)).toBe("sibling_cups");
  });

  it("欧冠与联赛算重复，两个不同国家的联赛不算", () => {
    expect(leagueRelation("champions_league", "la_liga", leagueById)).toBe("champions_league");
    expect(leagueRelation("premier_league", "la_liga", leagueById)).toBeNull();
  });
});

describe("findSuspiciousDuplicateGroups", () => {
  it("抓出杯赛里重复建的豪门（12-02 事故的典型形态）", () => {
    const groups = findSuspiciousDuplicateGroups(
      [
        team("a", "Arsenal FC", "premier_league"),
        team("b", "Arsenal", "fa_cup"),
        team("c", "Liverpool FC", "premier_league"),
      ],
      canonicalAliasKey,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("arsenal");
    expect(groups[0].members.map((m) => m.league_id)).toEqual(["fa_cup", "premier_league"]);
    expect(groups[0].pairs[0].relation).toBe("cup_parent");
  });

  it("不同国家的同名球队不误报", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Nacional", "la_liga"), team("b", "Nacional", "premier_league")],
      canonicalAliasKey,
      leagueById,
    );
    expect(groups).toEqual([]);
  });

  it("失活球队不参与判定", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Arsenal FC", "premier_league"), team("b", "Arsenal", "fa_cup", "inactive")],
      canonicalAliasKey,
      leagueById,
    );
    expect(groups).toEqual([]);
  });

  it("同联赛内同名也报出来", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Sheffield United", "premier_league"), team("b", "Sheffield United FC", "premier_league")],
      canonicalAliasKey,
      leagueById,
    );
    expect(groups).toHaveLength(1);
  });

  it("核心名 + 词元子集补捉 Arsenal / Arsenal FC 盲区", () => {
    const realAliasKey = (name) =>
      name
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
    const coreKey = (name) =>
      realAliasKey(name)
        .split(" ")
        .filter((token) => token && !/^(fc|cf|afc|sc|ac|cd|ud|ca)$/.test(token) && !/^(18|19)\d{2}$/.test(token))
        .join(" ");
    const tokens = (name) => realAliasKey(name).split(" ").filter(Boolean);

    const groups = findSuspiciousDuplicateGroups(
      [
        team("a", "Arsenal FC", "premier_league"),
        team("b", "Arsenal", "fa_cup"),
        team("c", "SC Bastia", "ligue_1"),
        team("d", "CA Bastia", "ligue_1"),
      ],
      realAliasKey,
      leagueById,
      coreKey,
      tokens,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("arsenal");
    expect(groups[0].members.map((m) => m.name)).toEqual(["Arsenal", "Arsenal FC"]);
  });

  it("pairs 下标与排序后的 members 对齐", () => {
    const realAliasKey = (name) =>
      name
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
    const coreKey = (name) =>
      realAliasKey(name)
        .split(" ")
        .filter((token) => token && !/^(fc|cf|afc|sc|ac|cd|ud|ca)$/.test(token))
        .join(" ");
    const tokens = (name) => realAliasKey(name).split(" ").filter(Boolean);
    const groups = findSuspiciousDuplicateGroups(
      [
        team("b", "Zeta FC", "la_liga"),
        team("a", "Zeta", "copa_del_rey"),
      ],
      realAliasKey,
      leagueById,
      coreKey,
      tokens,
    );
    expect(groups).toHaveLength(1);
    const group = groups[0];
    expect(group.members.map((m) => m.team_id)).toEqual(["a", "b"]);
    for (const pair of group.pairs) {
      expect(group.members[pair.left].league_id).toBe("copa_del_rey");
      expect(group.members[pair.right].league_id).toBe("la_liga");
    }
  });

  it("欧冠与国内杯赛也视为可合并关系", () => {
    expect(leagueRelation("champions_league", "fa_cup", leagueById)).toBe("champions_league");
    expect(leagueRelation("copa_del_rey", "champions_league", leagueById)).toBe("champions_league");
  });
});
