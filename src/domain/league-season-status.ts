import { deriveMatchStage } from "./match-stage.js";
import type { LeagueSeasonFormat } from "./types.js";

export type LeagueSeasonFormatInput = LeagueSeasonFormat;

export const POSTPONED_SEASON_DEADLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface StatusMatchInput {
  match_id: string;
  canonical_match_id: string;
  superseded_by: string | null;
  round_id: string;
  home_team_id: string;
  away_team_id: string;
  match_status: "scheduled" | "live" | "finished" | "postponed" | "cancelled" | "abandoned";
  regular_home_score: number | null;
  regular_away_score: number | null;
  kickoff_at?: Date | null;
  replaced_by?: string | null;
  season_deadline_exceeded?: boolean;
  /** provider 轮次名；决赛判定与 match-stage.ts 的 deriveMatchStage 相同。 */
  round_name?: string | null;
  /** 字面量与 match-stage.ts 的 MatchStage 一致，此处不导入该类型。 */
  stage?: "group" | "playoff" | "round_of_16" | "quarter_final" | "semi_final" | "final" | null;
  recheck_status?: "pending" | "passed" | "changed" | "missed" | null;
  result_source?: "provider" | "admin" | null;
}

/**
 * 以未作废（superseded_by == null）场次的最晚有效开球时间为赛季截止基准，
 * 仅对已超过该基准 7 日的 postponed 比赛在副本中标记 season_deadline_exceeded: true，不修改原数组与原对象。
 */
export function markPostponedPastSeasonDeadline<
  T extends Pick<StatusMatchInput, "superseded_by" | "match_status" | "kickoff_at" | "season_deadline_exceeded">,
>(matches: readonly T[], now: Date): T[] {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return [...matches];
  }
  let deadlineMs: number | null = null;
  for (const match of matches) {
    if (match.superseded_by != null) continue;
    if (!(match.kickoff_at instanceof Date)) continue;
    const kickoffMs = match.kickoff_at.getTime();
    if (!Number.isFinite(kickoffMs)) continue;
    if (deadlineMs === null || kickoffMs > deadlineMs) {
      deadlineMs = kickoffMs;
    }
  }
  if (deadlineMs === null || now.getTime() <= deadlineMs + POSTPONED_SEASON_DEADLINE_GRACE_MS) {
    return [...matches];
  }
  return matches.map((match) => (
    match.match_status === "postponed"
      ? { ...match, season_deadline_exceeded: true }
      : match
  ));
}

/** Q8 收官终态：仅 cancelled 或已具备非空常规比分的 finished 场次允许计入收官，abandoned/无比分 finished 不收官。 */
export function isTerminalSeasonMatch(
  match: Pick<StatusMatchInput, "match_status" | "regular_home_score" | "regular_away_score">,
): boolean {
  return match.match_status === "cancelled" || (
    match.match_status === "finished" &&
    match.regular_home_score !== null &&
    match.regular_away_score !== null
  );
}

/** stage 已是 final，或 round_name 经 deriveMatchStage 推导为 final。 */
export function isFinalMatch(match: Pick<StatusMatchInput, "stage" | "round_name">): boolean {
  return match.stage === "final" || deriveMatchStage(match.round_name) === "final";
}

function isConfirmedFinal(match: StatusMatchInput): boolean {
  return isFinalMatch(match) &&
    match.match_status === "finished" &&
    typeof match.regular_home_score === "number" &&
    typeof match.regular_away_score === "number" &&
    (match.recheck_status != null || match.result_source === "admin");
}

export type FinalKickoffOrder = "ok" | "before_non_terminal" | "kickoff_uncomparable";

/**
 * 决赛开球与同赛季未终态比赛的先后关系。
 * - ok：决赛不早于所有未终态比赛，可据此收官；
 * - before_non_terminal：存在开球更晚的未终态比赛，疑似历史/误标决赛；
 * - kickoff_uncomparable：存在未终态比赛但开球时间缺失/非法，无法证明可以收官。
 */
export function finalKickoffOrder(
  finalMatch: StatusMatchInput,
  matches: readonly StatusMatchInput[],
  ignorablePostponed: (match: StatusMatchInput) => boolean,
): FinalKickoffOrder {
  const finalKickoff = finalMatch.kickoff_at;
  const finalKickoffMs = finalKickoff instanceof Date ? finalKickoff.getTime() : Number.NaN;
  const finalDated = Number.isFinite(finalKickoffMs);
  let uncomparable = false;
  for (const match of matches) {
    if (match.match_id === finalMatch.match_id) continue;
    if (isTerminalSeasonMatch(match) || ignorablePostponed(match)) continue;
    if (!finalDated) return "kickoff_uncomparable";
    if (!(match.kickoff_at instanceof Date) || !Number.isFinite(match.kickoff_at.getTime())) {
      uncomparable = true;
      continue;
    }
    if (match.kickoff_at.getTime() > finalKickoffMs) return "before_non_terminal";
  }
  return uncomparable ? "kickoff_uncomparable" : "ok";
}

export interface EvaluateInput {
  format: LeagueSeasonFormatInput;
  teamIds: readonly string[];
  matches: readonly StatusMatchInput[];
  /** true 表示杯赛/欧冠这类淘汰赛为主的赛事：决赛完赛即收官。 */
  final_decides_season?: boolean;
  previous: {
    schedule_status: "uninitialized" | "partial" | "locked";
    completion_status: "open" | "completed";
    completion_confirmed_at: Date | null;
    reopened_at?: Date | null;
    reopen_count: number;
  } | null;
  now: Date;
}

export interface LeagueSeasonEvaluation {
  schedule_status: "uninitialized" | "partial" | "locked";
  completion_status: "open" | "completed";
  season_phase_state: "open" | "completed";
  completion_confirmed_at: Date | null;
  reopened_at: Date | null;
  reopen_count: number;
  reason: string;
}

export function evaluateLeagueSeason(input: EvaluateInput): LeagueSeasonEvaluation {
  const matches = input.matches.filter((match) => match.superseded_by == null);
  const pairKey = (home: string, away: string) => JSON.stringify(
    input.format.kind === "single_round_robin" ? [home, away].sort() : [home, away],
  );
  const existing = new Set(matches.map((match) => pairKey(match.home_team_id, match.away_team_id)));
  const required = new Set(existing);
  if (input.format.kind !== "custom") {
    for (let first = 0; first < input.teamIds.length; first++) {
      for (let second = first + 1; second < input.teamIds.length; second++) {
        required.add(pairKey(input.teamIds[first]!, input.teamIds[second]!));
        if (input.format.kind === "double_round_robin") required.add(pairKey(input.teamIds[second]!, input.teamIds[first]!));
      }
    }
  }
  const schedule_status = input.teamIds.length < 2 ? "uninitialized"
    : input.teamIds.length < input.format.team_count || [...required].some((pair) => !existing.has(pair)) ? "partial" : "locked";
  const terminalFinished = new Set(matches.filter((match) => match.match_status === "finished" && isTerminalSeasonMatch(match)).map((match) => JSON.stringify([match.round_id, match.home_team_id, match.away_team_id])));
  const ignorablePostponed = (match: StatusMatchInput) => match.match_status === "postponed" && (
    (typeof match.replaced_by === "string" && match.replaced_by !== "") ||
    match.season_deadline_exceeded === true ||
    terminalFinished.has(JSON.stringify([match.round_id, match.home_team_id, match.away_team_id]))
  );
  const identities = new Map<string, Set<string>>();
  for (const match of matches) {
    if (ignorablePostponed(match)) continue;
    const key = JSON.stringify([match.round_id, match.home_team_id, match.away_team_id]);
    const ids = identities.get(key) ?? new Set<string>();
    ids.add(match.canonical_match_id);
    identities.set(key, ids);
  }
  const duplicate = [...identities.values()].some((ids) => ids.size > 1);
  const nonTerminal = matches.some((match) => !isTerminalSeasonMatch(match) && !ignorablePostponed(match));
  let completion_status: "open" | "completed";
  let reason: string;
  let reopened: boolean;
  if (input.final_decides_season === true) {
    const confirmedFinals = matches.filter(isConfirmedFinal);
    // 历史决赛（如误入本赛季的上赛季决赛）不能把仍在进行的赛季提前收官：
    // 决赛开球时间必须不早于任何未终态比赛；任一方开球不可比较时也不收官。
    const orders = confirmedFinals.map((finalMatch) =>
      finalKickoffOrder(finalMatch, matches, ignorablePostponed));
    const finalConfirmed = orders.some((order) => order === "ok");
    const blockedByEarlierFinal = orders.some((order) => order === "before_non_terminal");
    const blockedByBadKickoff = orders.some((order) => order === "kickoff_uncomparable");
    completion_status = finalConfirmed ? "completed" : "open";
    reopened = input.previous?.completion_status === "completed" && completion_status === "open";
    reason = finalConfirmed ? "final_finished" : reopened ? "reopened"
      : blockedByBadKickoff && !blockedByEarlierFinal ? "final_kickoff_uncomparable"
        : blockedByEarlierFinal ? "final_before_non_terminal"
          : schedule_status === "uninitialized" ? "uninitialized"
            : input.teamIds.length < input.format.team_count ? "missing_teams"
              : schedule_status === "partial" ? "missing_pairs" : "cup_final_pending";
  } else {
    completion_status = schedule_status === "locked" && !duplicate && !nonTerminal ? "completed" : "open";
    reopened = input.previous?.completion_status === "completed" && completion_status === "open";
    reason = reopened ? "reopened" : schedule_status === "uninitialized" ? "uninitialized"
      : input.teamIds.length < input.format.team_count ? "missing_teams"
        : schedule_status === "partial" ? "missing_pairs" : duplicate ? "unconfirmed_duplicate"
          : nonTerminal ? "non_terminal" : "completed";
  }
  return {
    schedule_status, completion_status,
    season_phase_state: completion_status === "completed" ? "completed" : "open",
    completion_confirmed_at: input.previous?.completion_confirmed_at ?? (completion_status === "completed" ? input.now : null),
    reopened_at: reopened ? input.now : input.previous?.reopened_at ?? null,
    reopen_count: (input.previous?.reopen_count ?? 0) + (reopened ? 1 : 0),
    reason,
  };
}
