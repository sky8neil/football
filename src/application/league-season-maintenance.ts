import { applyChampionPollResult, planChampionPoll, type ChampionPollOutcomeInput } from "./champion-poll.js";
import { activeLeagueSeason, leagueSeasonFormat, SUPPORTED_LEAGUES } from "../domain/config.js";
import { SCHEMA_VERSION } from "../domain/enums.js";
import {
  evaluateLeagueSeason,
  isTerminalSeasonMatch,
  markPostponedPastSeasonDeadline,
} from "../domain/league-season-status.js";
import type { LeagueSeason, LeagueSeasonFormat, Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";

export type ChampionFetchResult = ChampionPollOutcomeInput;

export interface LeagueSeasonMaintenanceResult {
  seasons_checked: number;
  completed: number;
  reopened: number;
}

function sameManualOverride(
  left: LeagueSeason["manual_override"],
  right: LeagueSeason["manual_override"],
): boolean {
  if (left == null && right == null) return true;
  if (left == null || right == null) return false;
  const leftAt = left.confirmed_at instanceof Date ? left.confirmed_at.getTime() : left.confirmed_at;
  const rightAt = right.confirmed_at instanceof Date ? right.confirmed_at.getTime() : right.confirmed_at;
  return left.confirmed_by === right.confirmed_by && leftAt === rightAt && left.evidence === right.evidence;
}

function computeSeasonEndedAt(matches: readonly Match[]): Date | null {
  let latest: Date | null = null;
  for (const match of matches) {
    if (match.superseded_by != null || !isTerminalSeasonMatch(match)) continue;
    const at = match.finish_detected_at ?? match.kickoff_at;
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) continue;
    if (latest === null || at.getTime() > latest.getTime()) {
      latest = at;
    }
  }
  return latest;
}

export class LeagueSeasonMaintenanceService {
  constructor(
    private readonly repo: AppRepository,
    private readonly log?: (entry: Record<string, unknown>) => void,
    private readonly championFetcher?: (leagueId: string, seasonId: string) => Promise<ChampionFetchResult>,
    private readonly onChampionConfirmed?: (leagueId: string, seasonId: string) => void,
  ) {}

  async run(serverNow: Date): Promise<LeagueSeasonMaintenanceResult> {
    const seasons = this.repo.leagueSeasons;
    const teams = this.repo.seasonTeams;
    if (!seasons || !teams) throw new Error("league season repositories unavailable");
    const result = { seasons_checked: 0, completed: 0, reopened: 0 };
    for (const league of SUPPORTED_LEAGUES) {
      const known = await seasons.findByLeague(league.league_id);
      const seasonIds = [...new Set([...known.map((row) => row.season_id), activeLeagueSeason(league, serverNow).season_id])];
      for (const seasonId of seasonIds) {
        const matches = await this.repo.matches.findByLeagueSeason(league.league_id, seasonId);
        const evaluatedMatches = markPostponedPastSeasonDeadline(matches, serverNow);
        const teamIds = [...new Set((await teams.findByLeagueSeason(league.league_id, seasonId)).map((team) => team.team_id))].sort();
        if (teamIds.length === 0) {
          this.log?.({ event: "league_season_roster_missing", league_id: league.league_id, season_id: seasonId,
            matches: matches.filter((match) => match.superseded_by == null).length });
        }
        result.seasons_checked++;
        const format: LeagueSeasonFormat = leagueSeasonFormat(league);
        let previous = await seasons.findByKey(league.league_id, seasonId);
        const inserted = previous === null;
        if (!previous) {
          previous = {
            schema_version: SCHEMA_VERSION, league_id: league.league_id, season_id: seasonId, format,
            schedule_status: "uninitialized", completion_status: "open", completion_confirmed_at: null,
            reopened_at: null, reopen_count: 0, ended_at: null, manual_override: null, champion_team_name: null, created_at: serverNow, updated_at: serverNow,
          };
          await seasons.insert(previous);
        }
        const evaluation = evaluateLeagueSeason({
          format, teamIds, matches: evaluatedMatches, previous, now: serverNow,
          final_decides_season: league.is_cup === true || league.league_id === "champions_league",
        });
        if (evaluation.reason === "final_kickoff_uncomparable") {
          this.log?.({
            event: "league_season_final_kickoff_uncomparable",
            league_id: league.league_id,
            season_id: seasonId,
            manual_override: previous.manual_override !== null,
          });
        }
        if (previous.manual_override !== null) {
          evaluation.completion_status = "completed";
          evaluation.season_phase_state = "completed";
          evaluation.completion_confirmed_at = previous.completion_confirmed_at ?? previous.manual_override.confirmed_at;
          evaluation.reopened_at = previous.reopened_at;
          evaluation.reopen_count = previous.reopen_count;
        }
        const endedAt = previous.manual_override !== null
          ? (previous.ended_at ?? computeSeasonEndedAt(matches))
          : evaluation.completion_status === "completed"
            ? computeSeasonEndedAt(matches)
            : null;
        const next: LeagueSeason = {
          ...previous,
          format,
          schedule_status: evaluation.schedule_status,
          completion_status: evaluation.completion_status,
          season_phase_state: evaluation.season_phase_state,
          completion_confirmed_at: evaluation.completion_confirmed_at,
          reopened_at: evaluation.reopened_at,
          reopen_count: evaluation.reopen_count,
          ended_at: endedAt,
        };
        const reopenedToOpen =
          previous.completion_status === "completed" &&
          next.completion_status === "open";
        const hasAutoChampionState =
          next.champion_source !== "manual" &&
          (next.champion_team_name != null ||
            next.champion_wikidata_qid != null ||
            (next.champion_status != null && next.champion_status !== "none") ||
            next.champion_poll_started_at != null ||
            next.champion_next_poll_at != null ||
            (next.champion_poll_attempts ?? 0) > 0);
        if (next.completion_status === "open" && next.champion_source !== "manual" && (reopenedToOpen || hasAutoChampionState)) {
          next.champion_status = "none";
          next.champion_team_name = null;
          next.champion_source = null;
          next.champion_wikidata_qid = null;
          next.champion_poll_started_at = null;
          next.champion_next_poll_at = null;
          next.champion_poll_attempts = 0;
        }
        if (this.championFetcher !== undefined) {
          const decision = planChampionPoll(next, serverNow);
          if (decision.action === "query") {
            let fetched: ChampionFetchResult = null;
            try {
              fetched = await this.championFetcher(league.league_id, seasonId);
            } catch (error) {
              this.log?.({ event: "champion_poll_failed", league_id: league.league_id, season_id: seasonId, error: error instanceof Error ? error.message : String(error) });
              fetched = null;
            }
            // 网络返回后重新读取：期间管理员可能已写入人工冠军或变更手动收官状态，人工修改优先。
            const current = (await seasons.findByKey(league.league_id, seasonId)) ?? next;
            const updatedAtChanged =
              current.updated_at instanceof Date &&
              previous.updated_at instanceof Date &&
              current.updated_at.getTime() !== previous.updated_at.getTime();
            const manualModifiedConcurrently =
              current.champion_source === "manual" ||
              !sameManualOverride(previous.manual_override, current.manual_override) ||
              updatedAtChanged;
            if (manualModifiedConcurrently) {
              this.log?.({ event: "champion_poll_discarded_manual", league_id: league.league_id, season_id: seasonId });
              Object.assign(next, current);
            } else {
              // 新建记录时 current 仍是插入前状态，完成状态以本轮计算值为准；冠军字段以最新记录为准。
              const pollState = { ...current, completion_status: next.completion_status } as LeagueSeason;
              if (planChampionPoll(pollState, serverNow).action === "query") {
                Object.assign(next, applyChampionPollResult(pollState, fetched, serverNow));
              }
            }
          }
        }
        if (inserted || JSON.stringify(previous) !== JSON.stringify(next)) {
          await seasons.update({ ...next, updated_at: serverNow });
        }
        if (
          next.champion_status === "confirmed" &&
          next.champion_source === "wikidata" &&
          (previous.champion_status !== "confirmed" || previous.champion_team_name !== next.champion_team_name)
        ) {
          this.onChampionConfirmed?.(league.league_id, seasonId);
        }
        if (previous.completion_status !== next.completion_status) {
          if (next.completion_status === "completed") result.completed++;
          else result.reopened++;
          this.log?.({ event: "league_season_transition", league_id: league.league_id, season_id: seasonId,
            from: previous.completion_status, to: next.completion_status });
        }
      }
    }
    return result;
  }
}
