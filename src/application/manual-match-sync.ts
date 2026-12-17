/**
 * 切回自动模式后的单场即时同步接管。
 *
 * 复用 due_match_poll 同源的实时观测读取（按联赛+日期拉取当日 fixtures 后匹配本场），
 * 交给 ProviderFixtureSyncService 完成权威状态转移，并校准 next_poll_at。
 */
import { SUPPORTED_LEAGUES } from "../domain/config.js";
import { MatchStatus, Provider, SyncJobType } from "../domain/enums.js";
import { notFoundError } from "../domain/errors.js";
import { validateMatchTransition } from "../domain/match-state-machine.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import type { Match } from "../domain/types.js";
import type { ApiFootballFixture } from "../provider/types.js";
import type { ApiFootballFixturesQuery } from "../provider/http.js";
import type { ProviderLeagueRefs } from "../domain/config.js";
import type { ProviderSourceId } from "../provider/sources.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { computeNextPollAt, type MatchPollObservation } from "./match-poll-scheduler.js";
import { findFixtureForMatch } from "./provider-cross-source.js";
import { buildChildCollectorContext, runWithCollectorContext } from "./collected-apply.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import type { ImmediateMatchSync, ImmediateMatchSyncResult } from "./manual-match-control.js";

export interface ImmediateMatchSyncDeps {
  repo: AppRepository;
  client: {
    getFixtures(query: ApiFootballFixturesQuery): Promise<readonly ApiFootballFixture[]>;
    getFixtureBySourceId?(
      sourceId: ProviderSourceId,
      externalId: string,
      leagueId: string,
      seasonId: string,
      serverNow: Date,
      options?: { disableTransientRetry?: boolean },
    ): Promise<ApiFootballFixture | null>;
  };
  providerLeagueRefs?: ProviderLeagueRefs | undefined;
  log?: (entry: Record<string, unknown>) => void;
}

function observedMatchStatus(kind: string): MatchStatus | null {
  return Object.values(MatchStatus).includes(kind as MatchStatus)
    ? (kind as MatchStatus)
    : null;
}

function toObservation(
  fixture: ReturnType<typeof normalizeFixture>["fixture"],
): MatchPollObservation {
  return {
    live_phase: fixture.livePhase ?? null,
    display_minute: fixture.displayMinute ?? null,
    stoppage_time: fixture.stoppageTime ?? null,
    status_code: fixture.rawStatus,
    match_status: observedMatchStatus(fixture.status.kind),
    provider: fixture.provider ?? null,
    kickoff_at: fixture.kickoffAt,
    regular_home_score: fixture.fulltime?.home ?? null,
    regular_away_score: fixture.fulltime?.away ?? null,
    live_home_score: fixture.liveScore?.home ?? null,
    live_away_score: fixture.liveScore?.away ?? null,
    extra_home_score: fixture.extraScore?.home ?? null,
    extra_away_score: fixture.extraScore?.away ?? null,
    penalty_home_score: fixture.penaltyScore?.home ?? null,
    penalty_away_score: fixture.penaltyScore?.away ?? null,
    primary_failure: null,
    fallback_source: null,
  };
}

function deferred(message: string): ImmediateMatchSyncResult {
  return { status: "deferred", provider: null, observed_match_status: null, message };
}

export function createImmediateMatchSync(
  deps: ImmediateMatchSyncDeps,
): ImmediateMatchSync {
  return async (matchId, now) => {
    const match = await deps.repo.matches.findById(matchId);
    if (match === null) {
      throw notFoundError("MATCH");
    }
    const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
    if (league === undefined) {
      return deferred(`未知联赛 ${match.league_id}，无法读取上游状态`);
    }

    const [season = match.season_id] = match.season_id.split("_");
    const kickoffMs = match.kickoff_at.getTime();
    const dayBefore = new Date(kickoffMs - 24 * 60 * 60_000).toISOString().slice(0, 10);
    const day = match.kickoff_at.toISOString().slice(0, 10);
    const dayAfter = new Date(kickoffMs + 24 * 60 * 60_000).toISOString().slice(0, 10);

    const resolveFixture = async (
      fixtures: readonly ApiFootballFixture[],
    ): Promise<ApiFootballFixture | undefined> => findFixtureForMatch({
      repo: deps.repo as unknown as Parameters<typeof findFixtureForMatch>[0]["repo"],
      match,
      fixtures,
      serverNow: now,
      ...(deps.providerLeagueRefs !== undefined
        ? { providerLeagueRefs: deps.providerLeagueRefs }
        : {}),
    });

    const fetchWindow = async (
      dateFrom: string,
      dateTo: string,
    ): Promise<readonly ApiFootballFixture[]> => runWithCollectorContext(
      buildChildCollectorContext({
        consumer: "fixture_sync",
        jobType: SyncJobType.FutureSchedule,
        seasonId: match.season_id,
        syncContext: {
          season_id: match.season_id,
          window: {
            mode: "date_range",
            league_id: league.league_id,
            from: dateFrom,
            to: dateTo,
          },
          target_match_ids: [match.match_id],
          filter_mode: "non_replayable",
          source_purpose: "manual_sync",
        },
      }),
      () => deps.client.getFixtures({
        leagueId: league.api_football_league_id,
        leagueKey: league.league_id,
        season,
        seasonId: match.season_id,
        dateFrom,
        dateTo,
        // 使用赛程权威源（bsd/fd）而不是 result 主源（5dollar），否则状态接管会被忽略。
        jobType: SyncJobType.FutureSchedule,
        serverNow: now,
        // 8 秒同步预算：列表请求同样不能叠加 5 秒瞬时重试。
        disableTransientRetry: true,
      }),
    );

    let raw: ApiFootballFixture | undefined;

    // 1) 已绑定 BSD 外部 ID：优先单场直查（8 秒同步接口，禁用 5 秒瞬时重试）。
    const matchMappings = deps.repo.matchProviderMappings === undefined
      ? []
      : await deps.repo.matchProviderMappings.findByMatchId(match.match_id);
    const bsdMapping = matchMappings.find((mapping) => mapping.provider === Provider.Bsd);
    if (bsdMapping !== undefined && deps.client.getFixtureBySourceId !== undefined) {
      try {
        const single = await runWithCollectorContext(
          buildChildCollectorContext({
            consumer: "fixture_sync",
            jobType: SyncJobType.PostFinishVerify,
            seasonId: match.season_id,
            syncContext: {
              season_id: match.season_id,
              window: {
                mode: "date_range",
                league_id: league.league_id,
              },
              target_match_ids: [match.match_id],
              filter_mode: "non_replayable",
              source_purpose: "manual_sync",
            },
          }),
          () => deps.client.getFixtureBySourceId!(
            "bsd",
            bsdMapping.provider_match_id,
            match.league_id,
            match.season_id,
            now,
            { disableTransientRetry: true },
          ),
        );
        if (single !== null) raw = await resolveFixture([single]);
      } catch (error) {
        deps.log?.({
          event: "manual_control_single_fixture_sync_failed",
          match_id: match.match_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 2) 当天 1 天窗口。
    if (raw === undefined) {
      try {
        raw = await resolveFixture(await fetchWindow(day, day));
      } catch (error) {
        deps.log?.({
          event: "manual_control_immediate_sync_failed",
          match_id: match.match_id,
          error: error instanceof Error ? error.message : String(error),
        });
        return deferred("读取上游数据源失败，已交由后台轮询兜底");
      }
    }

    // 3) 仅当天未命中时回退 ±1 天（覆盖跨 UTC 零点改期）。
    if (raw === undefined) {
      try {
        raw = await resolveFixture(await fetchWindow(dayBefore, dayAfter));
      } catch (error) {
        deps.log?.({
          event: "manual_control_immediate_sync_failed",
          match_id: match.match_id,
          error: error instanceof Error ? error.message : String(error),
        });
        return deferred("读取上游数据源失败，已交由后台轮询兜底");
      }
    }

    if (raw === undefined) {
      return deferred("上游暂未返回该场次数据，已交由后台轮询兜底");
    }

    const normalized = normalizeFixture(raw, deps.providerLeagueRefs, now, match.season_id);
    if (normalized.entityFailed) {
      return deferred("上游返回数据无法解析，已交由后台轮询兜底");
    }
    const fixture = normalized.fixture;
    const observation = toObservation(fixture);
    const provider = fixture.provider ?? "api_football";

    const outcome = await new ProviderFixtureSyncService(
      deps.repo,
      undefined,
      deps.providerLeagueRefs,
    ).applyFixture(raw, raw as unknown as Record<string, unknown>, now, match.season_id, {
      // 手动“立即同步”由运营显式触发，不受自动链路开球闸门限制。
      enforce_kickoff_gate: false,
    });

    const latest = (await deps.repo.matches.findById(matchId)) ?? match;
    try {
      const terminal =
        latest.match_status === MatchStatus.Cancelled ||
        latest.match_status === MatchStatus.Abandoned;
      const change = computeNextPollAt(latest, observation, now);
      const fields: Partial<Match> = { updated_at: now };
      if (terminal) {
        fields.next_poll_at = null;
      } else if ("next_poll_at" in change) {
        fields.next_poll_at = change.next_poll_at;
      }
      if ("halftime_first_seen_at" in change) {
        fields.halftime_first_seen_at = change.halftime_first_seen_at;
      }
      if (Object.keys(fields).length > 1 && deps.repo.matches.patchFields !== undefined) {
        await deps.repo.matches.patchFields(latest.match_id, fields);
      }
    } catch (error) {
      deps.log?.({
        event: "manual_control_next_poll_calibration_failed",
        match_id: match.match_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const observedStatus = observedMatchStatus(fixture.status.kind);
    if (outcome.kind === "applied") {
      return {
        status: "applied",
        provider,
        observed_match_status: observedStatus,
        message: "已从数据源同步最新状态",
      };
    }
    if (outcome.kind === "conflict") {
      const from = latest.match_status;
      const to = observedStatus;
      const message =
        to !== null && !validateMatchTransition(from, to)
          ? `API 观测状态与当前库内状态冲突（${from} → ${to}），可先手动改回或等待 API 进入可自动接管的状态`
          : "API 观测状态与当前库内状态冲突，需人工核实";
      return {
        status: "conflict",
        provider,
        observed_match_status: observedStatus,
        message,
      };
    }
    if (outcome.kind === "pending") {
      return {
        status: "unchanged",
        provider,
        observed_match_status: observedStatus,
        message: "已接入完场初确认，等待 5 分钟复核后进入结算",
      };
    }
    if (outcome.kind === "unchanged") {
      if ("ignored" in outcome && outcome.ignored === true) {
        return deferred("数据源未返回可接管的权威状态，已交由后台轮询兜底");
      }
      return {
        status: "unchanged",
        provider,
        observed_match_status: observedStatus,
        message: "数据源状态与库内一致，无需变更",
      };
    }
    return deferred("上游状态暂不可自动接管，已交由后台轮询兜底");
  };
}
