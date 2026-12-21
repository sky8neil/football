import { findSupportedLeagueById } from "../domain/config.js";
import type { Provider } from "../domain/enums.js";

export interface ProviderResultObservation {
  provider: Provider;
  status: "finished" | "live" | "unknown" | "other";
  score: { home: number; away: number } | null;
  raw_status: string | null;
  observed_at: Date;
}

export type ProviderResultAdoptionDecision =
  | { kind: "adopt"; provider: Provider; compared_providers: Provider[]; score: { home: number; away: number } }
  | { kind: "wait"; reason: "non_authoritative_single_source" | "no_final_score" }
  | { kind: "anomaly"; reason: "unknown_status" | "score_conflict" };

export function decideProviderResultAdoption(
  leagueId: string,
  observations: readonly ProviderResultObservation[],
  _kickoffAt?: Date,
  _now?: Date,
): ProviderResultAdoptionDecision {
  const league = findSupportedLeagueById(leagueId);
  const isCupOrChampionsLeague = league?.is_cup === true || leagueId === "champions_league";
  if (observations.some((entry) =>
    entry.status === "unknown" ||
    /^(AWARDED|UNKNOWN|UNRESOLVED)$/i.test(entry.raw_status ?? "") ||
    (!isCupOrChampionsLeague && /^(AET|PEN)$/i.test(entry.raw_status ?? ""))
  )) {
    return { kind: "anomaly", reason: "unknown_status" };
  }

  const latest = new Map<Provider, ProviderResultObservation>();
  for (const observation of observations) {
    const previous = latest.get(observation.provider);
    if (!previous || observation.observed_at >= previous.observed_at) latest.set(observation.provider, observation);
  }
  const values = [...latest.values()];
  const finished = values.filter((entry) => entry.status === "finished" && entry.score !== null);
  if (finished.length === 0) return { kind: "wait", reason: "no_final_score" };

  const scoreKey = (score: { home: number; away: number }) => `${score.home}:${score.away}`;
  if (new Set(finished.map((entry) => scoreKey(entry.score!))).size > 1) {
    return { kind: "anomaly", reason: "score_conflict" };
  }

  const authority: Provider =
    isCupOrChampionsLeague || league?.league_id === "chinese_super_league" ? "bsd" : "5dollar";
  const authoritative = finished.find((entry) => entry.provider === authority);
  if (authoritative?.score) {
    return { kind: "adopt", provider: authority, compared_providers: finished.map((entry) => entry.provider), score: authoritative.score };
  }

  // 主源未给出合法终场比分且无冲突时，优先采纳 af，其次采纳 sp。
  const apiFootball = finished.find((entry) => entry.provider === "api_football");
  if (apiFootball?.score) {
    return { kind: "adopt", provider: "api_football", compared_providers: finished.map((entry) => entry.provider), score: apiFootball.score };
  }
  const sportApi = finished.find((entry) => entry.provider === "sportapi");
  if (sportApi?.score) {
    return { kind: "adopt", provider: "sportapi", compared_providers: finished.map((entry) => entry.provider), score: sportApi.score };
  }

  const fiveDollar = finished.find((entry) => entry.provider === "5dollar");
  const openFoot = finished.find((entry) => entry.provider === "openfoot");
  if (fiveDollar && openFoot && fiveDollar.score && openFoot.score && scoreKey(fiveDollar.score) === scoreKey(openFoot.score)) {
    return { kind: "adopt", provider: "5dollar", compared_providers: finished.map((entry) => entry.provider), score: fiveDollar.score };
  }
  return { kind: "wait", reason: "non_authoritative_single_source" };
}
