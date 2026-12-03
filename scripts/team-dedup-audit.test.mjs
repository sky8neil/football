import { describe, expect, it } from "vitest";
import { canonicalAliasKey, normalizeTeamCore } from "../src/application/provider-team-sync.ts";
import { findSuspiciousDuplicateGroups, findUnboundTeams, leagueRelation } from "./team-dedup-audit.mjs";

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
const KEYS = { alias: canonicalAliasKey, core: normalizeTeamCore };

function team(id, name, leagueId, status = "active") {
  return { team_id: id, name, name_zh: null, league_id: leagueId, status };
}

describe("leagueRelation", () => {
  it("同联赛算重复", () => {
    expect(leagueRelation("premier_league", "premier_league", leagueById)).toBe("same_league");
  });

  it("杯赛与父联赛算重复", () => {
    expect(leagueRelation("fa_cup", "premier_league", leagueById)).toBe("cup_parent");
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
  // 这条就是 2026-12-02 事故的原型，必须抓到
  it("抓到 Arsenal vs Arsenal FC（生产归一函数下 alias 不同、core 相同）", () => {
    expect(canonicalAliasKey("Arsenal")).not.toBe(canonicalAliasKey("Arsenal FC"));
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Arsenal FC", "premier_league"), team("b", "Arsenal", "fa_cup")],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].match_kind).toBe("core_only");
    expect(groups[0].members.map((m) => m.league_id)).toEqual(["fa_cup", "premier_league"]);
  });

  it("别名表命中时算「确定」", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Sporting Clube de Portugal", "champions_league"), team("b", "Sporting CP", "champions_league")],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].match_kind).toBe("alias_exact");
  });

  it("SC Bastia / CA Bastia 只报「待确认」，不当成确定重复", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "SC Bastia", "ligue_1"), team("b", "CA Bastia", "ligue_1")],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].match_kind).toBe("core_only");
  });

  it("单核心名（Milan vs AC Milan）照报，但标记为高歧义", () => {
    expect(normalizeTeamCore("Milan")).toBe("milan");
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "AC Milan", "serie_a"), team("b", "Milan", "serie_a")],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].match_kind).toBe("core_only");
    expect(groups[0].single_token_core).toBe(true);
  });

  it("不同国家的同名球队不误报", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Nacional", "la_liga"), team("b", "Nacional", "premier_league")],
      KEYS,
      leagueById,
    );
    expect(groups).toEqual([]);
  });

  it("失活球队不参与判定", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Arsenal FC", "premier_league"), team("b", "Arsenal", "fa_cup", "inactive")],
      KEYS,
      leagueById,
    );
    expect(groups).toEqual([]);
  });
});

describe("findUnboundTeams", () => {
  it("抓出没有任何 provider 映射的活跃球队", () => {
    const unbound = findUnboundTeams(
      [
        team("a", "Arsenal FC", "premier_league"),
        team("b", "Guiseley AFC", "fa_cup"),
        team("c", "Gone FC", "fa_cup", "inactive"),
      ],
      [{ team_id: "a" }],
    );
    expect(unbound.map((t) => t.team_id)).toEqual(["b"]);
  });

  it("欧冠与国内杯赛也视为可合并关系", () => {
    expect(leagueRelation("champions_league", "fa_cup", leagueById)).toBe("champions_league");
    expect(leagueRelation("copa_del_rey", "champions_league", leagueById)).toBe("champions_league");
  });
});
