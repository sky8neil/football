import { describe, expect, it } from "vitest";
import { canonicalAliasKey, normalizeTeamCore } from "../src/application/provider-team-sync.ts";
import { findSuspiciousDuplicateGroups, findUnboundTeams, leagueRelation, shouldFailStrict } from "./team-dedup-audit.mjs";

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
    expect(groups[0].has_subset_pair).toBe(true);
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
    expect(groups[0].has_subset_pair).toBe(false);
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
    expect(groups[0].has_subset_pair).toBe(true);
  });

  it("aliasGroups 未实际成组时不提前认领，仍可进入 core_only 匹配", () => {
    const groups = findSuspiciousDuplicateGroups(
      [
        team("a", "Nacional", "la_liga"),
        team("b", "Nacional", "premier_league"),
        team("c", "Nacional FC", "fa_cup"),
      ],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].match_kind).toBe("core_only");
    expect(groups[0].members.map((m) => m.team_id)).toEqual(["c", "b"]);
    expect(groups[0].has_subset_pair).toBe(true);
  });

  it("同组 aliasGroups 仅认领已成组成员，未成组成员仍可参与 core_only", () => {
    const groups = findSuspiciousDuplicateGroups(
      [
        team("a1", "Nacional", "premier_league"),
        team("a2", "Nacional", "fa_cup"),
        team("b", "Nacional", "la_liga"),
        team("c", "Nacional FC", "copa_del_rey"),
      ],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.match_kind === "alias_exact")?.members.map((m) => m.team_id)).toEqual(["a2", "a1"]);
    expect(groups.find((g) => g.match_kind === "core_only")?.members.map((m) => m.team_id)).toEqual(["c", "b"]);
  });

  it("单核心名 core_only 拆出多个连通分量时，全部标记 single_token_core", () => {
    const groups = findSuspiciousDuplicateGroups(
      [
        team("a1", "AC Milan", "premier_league"),
        team("a2", "Milan", "fa_cup"),
        team("b1", "AC Milan", "la_liga"),
        team("b2", "Milan", "copa_del_rey"),
      ],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => g.match_kind === "core_only" && g.single_token_core === true)).toBe(true);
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

describe("shouldFailStrict", () => {
  it("仅存在非词元子集的 core_only（如 SC Bastia / CA Bastia）且无无映射队时，不触发 strict 失败", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "SC Bastia", "ligue_1"), team("b", "CA Bastia", "ligue_1")],
      KEYS,
      leagueById,
    );
    expect(groups).toHaveLength(1);
    expect(shouldFailStrict(groups, [])).toBe(false);
  });

  it("core_only 含词元子集对（Arsenal / Arsenal FC）时触发 strict 失败", () => {
    const groups = findSuspiciousDuplicateGroups(
      [team("a", "Arsenal FC", "premier_league"), team("b", "Arsenal", "fa_cup")],
      KEYS,
      leagueById,
    );
    expect(shouldFailStrict(groups, [])).toBe(true);
  });

  it("存在 alias_exact 或无映射活跃队时触发 strict 失败", () => {
    const exactGroups = findSuspiciousDuplicateGroups(
      [team("a", "Sporting Clube de Portugal", "champions_league"), team("b", "Sporting CP", "champions_league")],
      KEYS,
      leagueById,
    );
    expect(shouldFailStrict(exactGroups, [])).toBe(true);
    expect(shouldFailStrict([], [team("u", "Guiseley AFC", "fa_cup")])).toBe(true);
  });
});
