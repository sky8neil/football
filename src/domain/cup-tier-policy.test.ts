import { describe, expect, it, vi } from "vitest";
import {
  getCupTierFilterConfig,
  isCupMatchEligibleByTier,
  normalizeCupTeamName,
  resolveTeamCompetitionTier,
} from "./cup-tier-policy.js";

function team(name: string, leagueId = "fa_cup", competition_tier: number | null = null) {
  return { league_id: leagueId, name, name_zh: null, competition_tier };
}

describe("cup tier policy", () => {
  it("normalizes prefixes, accents and punctuation", () => {
    expect(normalizeCupTeamName("1. FC Nürnberg")).toBe("1 nurnberg");
    expect(normalizeCupTeamName("Coventry City FC")).toBe("coventry city");
    expect(normalizeCupTeamName("FC Südtirol")).toBe("sudtirol");
    expect(normalizeCupTeamName("Stade Lavallois MFC")).toBe("lavallois mfc");
    expect(normalizeCupTeamName("Preußen Münster")).toBe(normalizeCupTeamName("Preussen Munster"));
    expect(normalizeCupTeamName("Malmö FF")).toBe(normalizeCupTeamName("Malmo FF"));
    expect(normalizeCupTeamName("ŁKS Łódź")).toBe(normalizeCupTeamName("LKS Lodz"));
  });

  it("resolves tier 1/2/3 with explicit override and whitelist fallback", () => {
    expect(resolveTeamCompetitionTier(team("Arsenal FC", "premier_league"), null)).toBe(1);
    expect(resolveTeamCompetitionTier(team("1. FC Kaiserslautern"), "bundesliga")).toBe(2);
    expect(resolveTeamCompetitionTier(team("Kaiserslautern"), "bundesliga")).toBe(2);
    expect(resolveTeamCompetitionTier(team("Burgos Club de Fútbol"), "la_liga")).toBe(2);
    expect(resolveTeamCompetitionTier(team("US Avellino 1912"), "serie_a")).toBe(2);
    expect(resolveTeamCompetitionTier(team("US Boulogne Côte-d'Opale"), "ligue_1")).toBe(2);
    expect(resolveTeamCompetitionTier(team("Clermont Foot"), "ligue_1")).toBe(2);
    expect(resolveTeamCompetitionTier(team("FC United of Manchester"), "premier_league")).toBe(3);
    expect(resolveTeamCompetitionTier(team("Unknown FC", "fa_cup", 2), "premier_league")).toBe(2);
    expect(resolveTeamCompetitionTier(null, "premier_league")).toBe(3);
  });

  it("keeps matches by either/both modes", () => {
    const config = { max_team_tier: 2, mode: "either" as const, source: "default" as const };
    expect(isCupMatchEligibleByTier("fa_cup", team("Arsenal FC", "premier_league"), team("Arsenal FC", "premier_league"), config)).toBe(true);
    expect(isCupMatchEligibleByTier("fa_cup", team("Arsenal FC", "premier_league"), team("Low FC"), config)).toBe(true);
    expect(isCupMatchEligibleByTier("fa_cup", team("Bristol City FC"), team("Low FC"), config)).toBe(true);
    expect(isCupMatchEligibleByTier("fa_cup", team("Low FC"), team("Other Low FC"), config)).toBe(false);
    expect(isCupMatchEligibleByTier(
      "fa_cup",
      team("Arsenal FC", "premier_league"),
      team("Low FC"),
      { ...config, mode: "both" },
    )).toBe(false);
    expect(isCupMatchEligibleByTier(
      "fa_cup",
      team("Bristol City FC"),
      team("Low FC"),
      { ...config, mode: "both" },
    )).toBe(false);
  });

  it("never filters non-cup leagues and can be disabled", () => {
    const low = team("Low FC");
    expect(isCupMatchEligibleByTier("premier_league", low, low, { max_team_tier: 2, mode: "either", source: "default" })).toBe(true);
    expect(isCupMatchEligibleByTier("champions_league", low, low, { max_team_tier: 2, mode: "either", source: "default" })).toBe(true);
    expect(isCupMatchEligibleByTier("fa_cup", low, low, { max_team_tier: null, mode: "either", source: "env" })).toBe(true);
    expect(isCupMatchEligibleByTier("fa_cup", low, low, { max_team_tier: 0, mode: "either", source: "env" })).toBe(true);
  });

  it("parses env overrides and reports source", () => {
    expect(getCupTierFilterConfig({})).toEqual({ max_team_tier: 2, mode: "either", source: "default" });
    expect(getCupTierFilterConfig({ CUP_MAX_TEAM_TIER: "1", CUP_TIER_FILTER_MODE: "both" }))
      .toEqual({ max_team_tier: 1, mode: "both", source: "env" });
    expect(getCupTierFilterConfig({ CUP_MAX_TEAM_TIER: "off" }))
      .toEqual({ max_team_tier: null, mode: "either", source: "env" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(getCupTierFilterConfig({ CUP_MAX_TEAM_TIER: "abc", CUP_TIER_FILTER_MODE: "bad" }))
      .toEqual({ max_team_tier: 2, mode: "either", source: "default" });
    expect(getCupTierFilterConfig({ CUP_MAX_TEAM_TIER: "abc" }))
      .toEqual({ max_team_tier: 2, mode: "either", source: "default" });
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});
