import { MatchQueryService } from "../application/match-query.js";
import { LeagueStatusService } from "../application/league-status-service.js";
import { LeagueSeasonMaintenanceService } from "../application/league-season-maintenance.js";
import { MaintenanceCleanupService } from "../application/maintenance-cleanup.js";
import { SessionService } from "../application/session.js";
import { BoardSnapshotService } from "../application/board-snapshot.js";
import { DailyConsistencyService } from "../application/daily-consistency-service.js";
import { RepositoryDailyConsistencySnapshotSource } from "../application/daily-consistency-snapshot.js";
import { LevelCorrectionReevalService } from "../application/level-correction-reeval.js";
import { PeriodFinalizeService } from "../application/period-finalize-service.js";
import { RebuildUserStatsService } from "../application/stats-rebuild-service.js";
import { WeeklyLevelEvalService } from "../application/weekly-level-eval.js";
import { ProviderFutureScheduleService } from "../application/provider-sync-service.js";
import { ProviderFullScheduleVerifyService } from "../application/provider-full-schedule.js";
import { ProviderNearMatchService } from "../application/provider-near-match.js";
import { ProviderLiveMatchService } from "../application/provider-live-match.js";
import { ProviderPostFinishVerifyService } from "../application/provider-post-finish.js";
import { ProviderReconcileService } from "../application/provider-reconcile.js";
import { ProviderStaleRecoveryService } from "../application/provider-stale-recovery.js";
import { ProviderSyncDispatcher } from "../application/provider-sync-dispatcher.js";
import { createImmediateMatchSync } from "../application/manual-match-sync.js";
import type { ImmediateMatchSync } from "../application/manual-match-control.js";
import { fetchWikidataChampion, resolveChampionSelection } from "../provider/wikidata-champion-client.js";
import { fetchWikidataChampionViaCollector } from "../provider/remote-client.js";
import { createProviderFactory, type ProviderFactoryResult } from "../provider/provider-factory.js";
import type { SettlementTimerOptions } from "../application/settlement-timer.js";
import { SUPPORTED_LEAGUES } from "../domain/config.js";
import { SyncJobType } from "../domain/enums.js";
import { parseLevelFirstEvalAsOf } from "../gateway/config.js";
import type { CloudBaseDb } from "../infrastructure/cloudbase-db.js";
import type { AuthSessionStore } from "../infrastructure/postgres-auth-sessions.js";
import { CloudBaseSchedulerStateStore, type SchedulerStateStore } from "../infrastructure/cloudbase-scheduler-state.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { ProviderBudget } from "../provider/budget.js";
import { ProviderRegistry } from "../provider/registry.js";
import type { ProviderSourcesConfig } from "../provider/sources.js";
import { providerJobIntervalMs } from "../sync/config.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import type { ActualStartOps } from "../application/actual-start-gate.js";

/** Matches ops/vps/football-periodic.timer: OnCalendar=*-*-* *:01/15:00 (UTC minutes 01, 16, 31, 46). */
export function nextVpsPeriodicTriggerAt(earliest: Date): Date {
  const triggerMinutes = [1, 16, 31, 46] as const;
  const ms = earliest.getTime();
  const base = new Date(ms);
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const day = base.getUTCDate();
  const hour = base.getUTCHours();
  for (const minute of triggerMinutes) {
    const candidate = Date.UTC(year, month, day, hour, minute, 0, 0);
    if (candidate >= ms) return new Date(candidate);
  }
  return new Date(Date.UTC(year, month, day, hour + 1, triggerMinutes[0], 0, 0));
}

export const VPS_RESUME_MIN_WINDOW_MS = Math.min(
  OPS_CONFIG_DEFAULTS.attempt_timeout_s * 1_000,
  Math.max(2_000, OPS_CONFIG_DEFAULTS.connect_timeout_s * 1_000 + 1_000),
);
export const VPS_RESUME_SAFETY_MARGIN_MS = 10_000;

export interface PeriodicSchedulePolicy {
  futureScheduleNextTriggerAt?: (earliest: Date) => Date;
  resumeMinWindowMs?: number;
  resumeSafetyMarginMs?: number;
}

export interface ApplicationRuntimeInput {
  env: Record<string, string | undefined>;
  db: CloudBaseDb;
  namespace: string;
  repo: AppRepository;
  matchCursorSecret: string;
  authSessions?: AuthSessionStore;
  log?: (entry: Record<string, unknown>) => void;
  /** 可选：复用已构造的 provider 工厂产物，避免 tick 重复创建 registry。 */
  providerFactory?: ProviderFactoryResult;
  actualStartOps?: ActualStartOps;
  /** 可选：注入周期任务续传调度策略（默认使用 VPS football-periodic.timer 规则与 OPS_CONFIG_DEFAULTS 窗口）。 */
  schedulePolicy?: PeriodicSchedulePolicy;
}

export interface ApplicationRuntime {
  db: CloudBaseDb;
  namespace: string;
  repo: AppRepository;
  log: (entry: Record<string, unknown>) => void;
  providerSources: ProviderSourcesConfig;
  providerBudget: ProviderBudget;
  providerRegistry: ProviderRegistry;
  providerDispatcher: ProviderSyncDispatcher;
  providerReconcile: ProviderReconcileService;
  leagueSeasons: LeagueSeasonMaintenanceService;
  providerStaleRecovery: ProviderStaleRecoveryService;
  schedulerState: SchedulerStateStore;
  levelFirstEvalAsOf: Date | null;
  periodFinalize: PeriodFinalizeService;
  dailyConsistency: DailyConsistencyService;
  weeklyLevelEval: WeeklyLevelEvalService;
  levelCorrectionReeval: LevelCorrectionReevalService;
  statsRebuild: RebuildUserStatsService;
  boardSnapshot: BoardSnapshotService;
  maintenanceCleanup?: MaintenanceCleanupService;
  settlementTimerOptions: SettlementTimerOptions;
  actualStartOps?: ActualStartOps;
  services: {
    session: SessionService;
    matches: MatchQueryService;
    league_status?: LeagueStatusService;
    sync_match_now?: ImmediateMatchSync;
  };
}

export function createApplicationRuntime(input: ApplicationRuntimeInput): ApplicationRuntime {
  const logger = input.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const factory = input.providerFactory ?? createProviderFactory({
    env: input.env,
    db: input.db,
    namespace: input.namespace,
    log: logger,
  });
  const { providerSources, providerBudget, providerRegistry, remoteClient } = factory;
  const providerLeagueRefs = providerSources.league_refs;
  const configuredProviderLeagues = new Set(
    providerSources.sources.flatMap((source) => source.leagues.map((league) => league.league_id)),
  );
  for (const league of SUPPORTED_LEAGUES) {
    if (configuredProviderLeagues.has(league.league_id)) continue;
    logger({
      event: "provider_league_unconfigured",
      diag_code: "DIAG_PROVIDER_LEAGUE_UNCONFIGURED",
      league_id: league.league_id,
    });
  }
  const schedulerState = new CloudBaseSchedulerStateStore(input.db, input.namespace);
  const providerClient = factory.providerClient;
  const profile = providerSources.sync_profile;
  const actualStartOps = input.actualStartOps;
  const completionClock = () => new Date();
  const futureScheduleNextTriggerAt = input.schedulePolicy?.futureScheduleNextTriggerAt ?? nextVpsPeriodicTriggerAt;
  const resumeMinWindowMs = input.schedulePolicy?.resumeMinWindowMs ?? VPS_RESUME_MIN_WINDOW_MS;
  const resumeSafetyMarginMs = input.schedulePolicy?.resumeSafetyMarginMs ?? VPS_RESUME_SAFETY_MARGIN_MS;
  const providerDispatcher = new ProviderSyncDispatcher({
    [SyncJobType.FutureSchedule]: (now, leagueId) => new ProviderFutureScheduleService(input.repo, providerClient, {}, {
      dueIntervalMs: providerJobIntervalMs(SyncJobType.FutureSchedule, profile),
      completionClock,
      nextScheduledTriggerAt: futureScheduleNextTriggerAt,
      resumeMinWindowMs,
      resumeSafetyMarginMs,
    }, providerLeagueRefs, actualStartOps).run(now, leagueId),
    [SyncJobType.FullScheduleVerify]: (now, leagueId) => new ProviderFullScheduleVerifyService(input.repo, providerClient, {}, {
      dueIntervalMs: providerJobIntervalMs(SyncJobType.FullScheduleVerify, profile),
      completionClock,
      nextScheduledTriggerAt: futureScheduleNextTriggerAt,
      resumeMinWindowMs,
      resumeSafetyMarginMs,
    }, providerLeagueRefs, actualStartOps).run(now, leagueId),
    [SyncJobType.NearMatch]: (now) => new ProviderNearMatchService(input.repo, providerClient, {}, {
      dueIntervalMs: providerJobIntervalMs(SyncJobType.NearMatch, profile),
      completionClock,
    }, providerLeagueRefs, actualStartOps).run(now),
    [SyncJobType.LiveMatch]: (now) => new ProviderLiveMatchService(input.repo, providerClient, {}, {
      dueIntervalMs: providerJobIntervalMs(SyncJobType.LiveMatch, profile),
      completionClock,
    }, providerLeagueRefs, actualStartOps).run(now),
    [SyncJobType.PostFinishVerify]: (now) => new ProviderPostFinishVerifyService(input.repo, providerClient, {}, {
      dueIntervalMs: providerJobIntervalMs(SyncJobType.PostFinishVerify, profile),
      completionClock,
    }, providerLeagueRefs, schedulerState, actualStartOps).run(now),
  });
  const providerReconcile = new ProviderReconcileService(input.repo, providerClient, providerLeagueRefs);
  const providerStaleRecovery = new ProviderStaleRecoveryService(input.repo, providerClient, {}, {
    dueIntervalMs: providerJobIntervalMs(SyncJobType.StaleRecovery, profile),
    completionClock,
  }, providerLeagueRefs, logger, schedulerState, actualStartOps);
  const levelFirstEvalAsOf = parseLevelFirstEvalAsOf(input.env, input.env.FOOTBALL_ENVIRONMENT);
  const periodFinalize = new PeriodFinalizeService(input.repo);
  const dailyConsistency = new DailyConsistencyService(
    input.repo,
    new RepositoryDailyConsistencySnapshotSource(input.repo, levelFirstEvalAsOf),
    levelFirstEvalAsOf,
  );
  const weeklyLevelEval = new WeeklyLevelEvalService(input.repo, levelFirstEvalAsOf, logger);
  const levelCorrectionReeval = new LevelCorrectionReevalService(input.repo, levelFirstEvalAsOf);
  const statsRebuild = new RebuildUserStatsService(input.repo, levelFirstEvalAsOf);
  const boardSnapshot = new BoardSnapshotService(input.repo);
  const maintenanceCleanup = new MaintenanceCleanupService({
    db: input.db,
    namespace: input.namespace,
    ...(input.authSessions === undefined ? {} : { authSessions: input.authSessions }),
    log: logger,
  });
  const leagueStatusService = new LeagueStatusService(input.repo);
  return {
    db: input.db,
    namespace: input.namespace,
    repo: input.repo,
    log: logger,
    providerSources,
    providerBudget,
    providerRegistry,
    providerDispatcher,
    providerReconcile,
    leagueSeasons: new LeagueSeasonMaintenanceService(
      input.repo,
      logger,
      async (leagueId, seasonId) => {
        const champion = remoteClient !== null
          ? await fetchWikidataChampionViaCollector(remoteClient, { league_id: leagueId, season_id: seasonId })
          : await fetchWikidataChampion({ league_id: leagueId, season_id: seasonId });
        const teamsRepo = input.repo.teams;
        const localTeams = teamsRepo === undefined || teamsRepo.findAll === undefined ? [] : await teamsRepo.findAll();
        return resolveChampionSelection(champion.candidates, localTeams);
      },
      () => {
        leagueStatusService.invalidate();
      },
    ),
    providerStaleRecovery,
    schedulerState,
    levelFirstEvalAsOf,
    periodFinalize,
    dailyConsistency,
    weeklyLevelEval,
    levelCorrectionReeval,
    statsRebuild,
    boardSnapshot,
    maintenanceCleanup,
    settlementTimerOptions: { env: input.env, schedulerState, levelFirstEvalAsOf },
    ...(actualStartOps === undefined ? {} : { actualStartOps }),
    services: {
      session: new SessionService(input.repo),
      matches: new MatchQueryService(input.repo, input.matchCursorSecret),
      league_status: leagueStatusService,
      sync_match_now: createImmediateMatchSync({
        repo: input.repo,
        client: providerClient,
        providerLeagueRefs,
        log: logger,
      }),
    },
  };
}
