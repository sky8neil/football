import { MatchStatus, SettlementStatus, SyncJobType } from "../domain/enums.js";
import { internalError } from "../domain/errors.js";
import type { Match } from "../domain/types.js";
import type { ProviderLeagueRefs } from "../domain/config.js";
import {
  POST_FINISH_DAILY_FALLBACK_STATE_ID,
  type SchedulerStateStore,
} from "../infrastructure/cloudbase-scheduler-state.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import {
  type PostFinishVerifyFixtureClient,
} from "./provider-fixture-loader.js";
import {
  ProviderFixtureSyncJobService,
  type ProviderFixtureBatchLoader,
  type ProviderFixtureSyncJobOutcome,
  type ProviderFixtureSyncLockOptions,
  type ProviderFixtureSyncRetryOptions,
} from "./provider-sync-job.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import type { ActualStartOps } from "./actual-start-gate.js";
import {
  type ProviderTeamClient,
  type ProviderTeamSyncOutcome,
} from "./provider-team-sync.js";
import { SYNC_TASKS_V1, type SyncTaskConfig } from "../sync/config.js";
import { loadPostFinishBatches, type ProviderWindowFixtureClient } from "./provider-window-loader.js";

/**
 * P1-1 / P2-1（32.5）：post_finish 高频确认只持续到首次 settlement 开始。
 * highFrequencyUntilFirstSettlement=true 时仅保留"已 finished（或已发现 finish）
 * 且 settlement_status ∈ {pending, waiting}"的场次；settling/settled/correcting/
 * failed/voided 交给 daily full verify / admin retry。false 时走宽扫描。
 */
export function includeInPostFinishHighFreq(
  match: Match,
  cfg: SyncTaskConfig,
): boolean {
  if (!cfg.highFrequencyUntilFirstSettlement) {
    return true;
  }
  if (match.finish_detected_at === null && match.match_status !== MatchStatus.Finished) {
    return false;
  }
  return (
    match.settlement_status === SettlementStatus.Pending ||
    match.settlement_status === SettlementStatus.Waiting
  );
}

export interface ProviderPostFinishVerifyClient
  extends PostFinishVerifyFixtureClient,
    ProviderWindowFixtureClient,
    ProviderTeamClient {}

export type ProviderPostFinishVerifyOutcome =
  | {
      kind: "completed";
      teams: ProviderTeamSyncOutcome;
      fixtures: Extract<ProviderFixtureSyncJobOutcome, { kind: "completed" }>;
    }
  | {
      kind: "skipped";
      fixtures: Extract<ProviderFixtureSyncJobOutcome, { kind: "skipped" }>;
    }
  | {
      /** RP07：本轮因可重试错误延后，下一次调度到期再跑。 */
      kind: "deferred";
      fixtures: Extract<ProviderFixtureSyncJobOutcome, { kind: "deferred" }>;
    };

/** 贯通 32.5 的 finished 后确认任务入口；Provider client 由调用方注入。 */
export class ProviderPostFinishVerifyService {
  private readonly fixtureJob: ProviderFixtureSyncJobService;

  constructor(
    private readonly repo: AppRepository,
    private readonly client: ProviderPostFinishVerifyClient,
    retryOptions: ProviderFixtureSyncRetryOptions = {},
    private readonly lockOptions: ProviderFixtureSyncLockOptions = {},
    private readonly providerLeagueRefs?: ProviderLeagueRefs,
    private readonly schedulerState?: Pick<SchedulerStateStore, "getPeriodicJobCycle" | "upsertPeriodicJobCycle" | "recordDailyFallbackDeferral">,
    actualStartOps?: ActualStartOps,
  ) {
    this.fixtureJob = new ProviderFixtureSyncJobService(
      repo,
      new ProviderFixtureSyncService(repo, undefined, providerLeagueRefs, undefined, actualStartOps, lockOptions.completionClock),
      retryOptions,
      lockOptions,
    );
  }

  async run(serverNow: Date): Promise<ProviderPostFinishVerifyOutcome> {
    let includeOverdueDailyFallback: boolean | undefined;
    if (this.schedulerState !== undefined) {
      const cycle = await this.schedulerState.getPeriodicJobCycle(POST_FINISH_DAILY_FALLBACK_STATE_ID);
      const currentDay = serverNow.toISOString().slice(0, 10);
      const completedDay = cycle?.completed_cycle_at.toISOString().slice(0, 10);
      includeOverdueDailyFallback = completedDay !== currentDay;
    }
    const overdueStatus = { allOverdueLeaguesSucceeded: true };
    const load: ProviderFixtureBatchLoader = (loadNow) => {
      return loadPostFinishBatches(
        this.repo,
        this.client,
        loadNow,
        this.providerLeagueRefs,
        {
          ...(includeOverdueDailyFallback === undefined ? {} : { includeOverdueDailyFallback }),
          overdueStatus,
        },
      );
    };
    const fixtures = await this.fixtureJob.run(
      SyncJobType.PostFinishVerify,
      load,
      serverNow,
    );
    if (fixtures.kind === "skipped") {
      return { kind: "skipped", fixtures };
    }
    const scheduled_at = new Date(serverNow);
    scheduled_at.setUTCHours(0, 0, 0, 0);
    const last_executed_at = new Date(Math.max(serverNow.getTime(), this.lockOptions.completionClock?.().getTime() ?? serverNow.getTime()));
    if (includeOverdueDailyFallback && (fixtures.kind === "deferred" || !overdueStatus.allOverdueLeaguesSucceeded)) {
      await this.schedulerState?.recordDailyFallbackDeferral?.({
        scheduled_at, last_executed_at,
        defer_reason: fixtures.kind === "deferred"
          ? fixtures.defer_reason ?? fixtures.last_error_code ?? "deferred"
          : "overdue_incomplete",
      });
    }
    if (fixtures.kind === "deferred") {
      return { kind: "deferred", fixtures };
    }
    if (this.schedulerState !== undefined && includeOverdueDailyFallback && overdueStatus.allOverdueLeaguesSucceeded) {
      await this.schedulerState.upsertPeriodicJobCycle({
        job_type: POST_FINISH_DAILY_FALLBACK_STATE_ID,
        completed_cycle_at: serverNow,
        scheduled_at, last_executed_at,
        updated_at: last_executed_at,
      });
    }
    return {
      kind: "completed",
      teams: { kind: "completed", teams_read: 0, teams_created: 0, teams_unchanged: 0 },
      fixtures,
    };
  }
}
