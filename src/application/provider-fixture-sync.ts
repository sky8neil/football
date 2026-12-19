import { resolveEffectiveMatch } from "./match-identity.js";
import {
  AnomalyType,
  MatchStatus,
  Provider,
  ResultSource,
  SCHEMA_VERSION,
  SettlementStatus,
  SyncJobType,
} from "../domain/enums.js";
import { internalError } from "../domain/errors.js";
import { newUuid } from "../domain/ids.js";
import { validateMatchTransition } from "../domain/match-state-machine.js";
import type { Match, MatchProviderMapping, ProviderSnapshot } from "../domain/types.js";
import { SUPPORTED_LEAGUES, activeLeagueSeason, findSupportedLeagueByProviderId, type ProviderLeagueRefs } from "../domain/config.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { normalizeFixture, type MapperAnomaly, type NormalizedFixture, type NormalizeFixtureResult } from "../provider/fixture-mapper.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import {
  ProviderResultSyncService,
  resolveStaleScheduledStateConflictAnomaly,
  type ProviderResultSyncOutcome,
} from "./provider-result-sync.js";
import {
  ProviderStatusSyncService,
  type ProviderTeamChangeOutcome,
  type ProviderStatusSyncOutcome,
} from "./provider-status-sync.js";
import { ProviderScheduleSyncService } from "./provider-schedule-sync.js";
import type { ActualStartOps } from "./actual-start-gate.js";
import { transitionMatchSettlementStatus } from "./first-settlement-service.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { AnomalyEvaluationService } from "./anomaly-evaluation.js";
import {
  activeCollectedRepository,
  activeCollectorContext,
  insideCollectedTransaction,
  installedCollectedResultLedger,
  readCollectorReceipt,
  readCollectorReceiptFromList,
  runCollectedGroup,
  runCollectedItemTransaction,
  type CollectorReceipt,
} from "./collected-apply.js";
import {
  fixtureManifestTargetId,
  type CollectorLedger,
  type ConsumptionItemOutcome,
  type ConsumptionManifestItem,
} from "../provider/collector-ledger.js";
import { assertValidServerNow } from "./period-finalize.js";
import { ensureCrossSourceMatchMapping } from "./provider-cross-source.js";
import { decideProviderResultAdoption, type ProviderResultObservation } from "./provider-result-adoption.js";
import {
  isManualControlActive,
  recordProviderLastObserved,
} from "./manual-match-control.js";
import { mapperFailureSnapshotThrottle } from "./snapshot-throttle.js";
import {
  isKickoffBeforeFreezeLine,
  isSettledTerminalMatch,
  isTerminalMatch,
  isTerminalMatchFrozen,
  resolveHistoricalFreezePolicy,
  type HistoricalFreezePolicy,
} from "../domain/historical-match-freeze.js";

const SCHEDULE_AUTHORITY_PROVIDERS: ReadonlySet<string> = new Set([
  Provider.ApiFootball,
  Provider.FootballData,
  Provider.Bsd,
]);

export interface ProviderFixtureFailure {
  kind: "failed";
  match_id: string | null;
  anomaly_types: AnomalyType[];
  score_reason?: string | null;
  raw_status?: string | null;
}

export interface ProviderFixturePending {
  kind: "pending";
  match_id: string;
  anomaly_types: AnomalyType[];
}

export interface ProviderFixtureIgnored {
  kind: "unchanged";
  match_id: string;
  match_status: MatchStatus;
  ignored: true;
}

export interface ProviderFixtureSkipped {
  kind: "skipped";
  match_id: null;
  reason:
    | "team_mapping_missing"
    | "inactive_team_mapped"
    | "stale_non_terminal_fixture"
    | "cup_team_tier_excluded"
    | "historical_match_frozen";
  provider_match_id: string;
}

/** applyFixture 的显式放行/重核选项。 */
export interface ApplyFixtureOptions {
  jobType?: SyncJobType;
  enforce_kickoff_gate?: boolean;
  /** 显式特殊说明：允许对早于冻结线的历史比赛执行重新核对（默认 false）。 */
  allowHistoricalReverify?: boolean;
  /** 可选：仅放行指定的 match_id 集合（与 allowHistoricalReverify 独立）。 */
  reverifyMatchIds?: ReadonlySet<string>;
  /** 可选：单场异常复核幂等事件 ID（缺省时若存在采集回执则使用 request_id:attempt_id）。 */
  reviewEventId?: string | null;
}

export type ProviderFixtureSyncOutcome =
  | ProviderStatusSyncOutcome
  | ProviderTeamChangeOutcome
  | ProviderResultSyncOutcome
  | ProviderFixtureFailure
  | ProviderFixturePending
  | ProviderFixtureIgnored
  | ProviderFixtureSkipped;

type MapperFailureUnitOfWork = UnitOfWork & {
  matchProviderMappings: NonNullable<UnitOfWork["matchProviderMappings"]>;
  providerSnapshots: NonNullable<UnitOfWork["providerSnapshots"]>;
  anomalies: NonNullable<UnitOfWork["anomalies"]>;
};

function requireMapperFailurePorts(tx: UnitOfWork): asserts tx is MapperFailureUnitOfWork {
  if (
    tx.matchProviderMappings === undefined ||
    tx.providerSnapshots === undefined ||
    tx.anomalies === undefined
  ) {
    throw internalError("Provider fixture 同步缺少 mapping/snapshot/anomaly repository port");
  }
}

function groupedAnomalies(anomalies: readonly MapperAnomaly[]): MapperAnomaly[] {
  const grouped = new Map<AnomalyType, MapperAnomaly>();
  for (const anomaly of anomalies) {
    const current = grouped.get(anomaly.type);
    if (current === undefined) {
      grouped.set(anomaly.type, { ...anomaly });
      continue;
    }
    grouped.set(anomaly.type, {
      type: anomaly.type,
      blocking: current.blocking || anomaly.blocking,
      details: {
        observations: [current.details, anomaly.details],
      },
    });
  }
  return [...grouped.values()];
}

function anomalyDetails(
  providerMatchId: string,
  rawStatus: string | null,
  mapperAnomaly: MapperAnomaly,
): Record<string, unknown> {
  return {
    provider_match_id: providerMatchId,
    provider_status: rawStatus,
    ...mapperAnomaly.details,
  };
}

function isRegularScore(value: number | null): value is number {
  return value !== null && Number.isInteger(value) && value >= 0 && value <= 99;
}

function isIgnoredOutcome(
  outcome: ProviderFixtureSyncOutcome,
): outcome is Extract<ProviderFixtureSyncOutcome, { kind: "unchanged"; ignored: true }> {
  return outcome.kind === "unchanged" && (outcome as { ignored?: boolean }).ignored === true;
}

function parseReceiptObservedAt(receipt: CollectorReceipt | undefined): Date | null {
  if (typeof receipt?.observed_at !== "string" || receipt.observed_at.length === 0) return null;
  const parsed = new Date(receipt.observed_at);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function resolveEffectiveReceiptNow(
  receipt: CollectorReceipt,
  serverNow: Date,
  ...fallbacks: Array<Date | null | undefined>
): Date {
  if (receipt.cache_state !== "collected") return serverNow;
  const fromReceipt = parseReceiptObservedAt(receipt);
  if (fromReceipt !== null) return fromReceipt;
  for (const candidate of fallbacks) {
    if (candidate instanceof Date && Number.isFinite(candidate.getTime())) return candidate;
  }
  return serverNow;
}

function toConsumptionOutcome(
  outcome: ProviderFixtureSyncOutcome,
  fallbackCanonicalId: string | null,
): ConsumptionItemOutcome {
  if (outcome.kind === "skipped") {
    return {
      status: "skipped",
      skipReason: outcome.reason,
      canonicalMatchId: outcome.match_id ?? fallbackCanonicalId,
    };
  }
  if (isIgnoredOutcome(outcome)) {
    return {
      status: "skipped",
      skipReason: "ignored",
      canonicalMatchId: outcome.match_id || fallbackCanonicalId,
    };
  }
  if (outcome.kind === "failed" && outcome.match_id === null) {
    return {
      status: "skipped",
      skipReason: "mapper_or_mapping_failed",
      canonicalMatchId: fallbackCanonicalId,
    };
  }
  return {
    status: "applied",
    canonicalMatchId: outcome.match_id ?? fallbackCanonicalId,
  };
}

/** 该比赛是否存在用户预测；仓储缺失时保守返回 true（宁可放行也不静默冻结）。 */
async function hasMatchPredictions(repo: AppRepository, matchId: string): Promise<boolean> {
  const predictions = repo.predictions;
  if (predictions === undefined) return true;
  const rows = await predictions.findByMatch(matchId);
  return rows.length > 0;
}

/** 显式放行原因；同时识别映射 id 与合并后的生效 match_id。 */
function historicalReverifyReason(
  options: ApplyFixtureOptions | undefined,
  mapping: { match_id: string } | null,
  existingMatch: { match_id: string } | null,
): "allow_historical_reverify" | "reverify_match_ids" | null {
  if (options?.allowHistoricalReverify === true) return "allow_historical_reverify";
  if (options?.reverifyMatchIds === undefined) return null;
  if (mapping !== null && options.reverifyMatchIds.has(mapping.match_id)) return "reverify_match_ids";
  if (existingMatch !== null && options.reverifyMatchIds.has(existingMatch.match_id)) return "reverify_match_ids";
  return null;
}

interface HistoricalFreezeGuardContext {
  provider: Provider;
  providerMatchId: string;
  mapping: MatchProviderMapping | null;
  existingMatch: Match | null;
  options: ApplyFixtureOptions | undefined;
}

/**
 * 冻结判断只需 mapping 的原/生效 match_id，不依赖完整映射行。
 * 首次副源关联时用它传原编号，同时保留完整 guard 给 prefetchedMatch 复用。
 */
type HistoricalFreezeNarrowContext = Omit<HistoricalFreezeGuardContext, "mapping"> & {
  mapping: Pick<MatchProviderMapping, "match_id"> | null;
};

/** 单次 applyFixture 内冻结判断复用的映射与生效比赛，避免后续流程重复查库。 */
interface HistoricalFreezeGuard extends HistoricalFreezeGuardContext {
  outcome: ProviderFixtureIgnored | ProviderFixtureSkipped | null;
}

/**
 * 命中冻结时的显式放行判定：支持全局 allowHistoricalReverify 与指定 match_id，
 * 放行时输出 historical_reverify_override 审计日志并返回 null 继续原链路。
 */
function historicalFreezeBlocked(
  context: HistoricalFreezeNarrowContext,
  outcome: ProviderFixtureIgnored | ProviderFixtureSkipped,
): ProviderFixtureIgnored | ProviderFixtureSkipped | null {
  const reason = historicalReverifyReason(context.options, context.mapping, context.existingMatch);
  if (reason === null) return outcome;
  console.warn(JSON.stringify({
    event: "historical_reverify_override",
    provider: context.provider,
    provider_match_id: context.providerMatchId,
    match_id: outcome.match_id ?? context.mapping?.match_id ?? null,
    reason,
  }));
  return null;
}

/** 已映射比赛命中 S1 冻结线时的统一封存结果（不改球队、状态、赛果，也不写同步记录/异常/警告）。 */
function frozenMatchOutcome(match: Match): ProviderFixtureIgnored {
  return {
    kind: "unchanged",
    match_id: match.match_id,
    match_status: match.match_status,
    ignored: true,
  };
}


/** 将 mapper 的 fail-closed 结果写入快照与既有 match anomaly。 */
async function persistMapperFailure(
  repo: AppRepository,
  providerMatchId: string,
  rawStatus: string | null,
  anomalies: readonly MapperAnomaly[],
  payload: Record<string, unknown>,
  serverNow: Date,
  provider: NormalizedFixture["provider"] = Provider.ApiFootball,
  isScheduleAuthority = true,
  allowHistoricalReverify = false,
  reviewEventId: string | null = null,
  reviewClock?: () => Date,
): Promise<ProviderFixtureFailure | ProviderFixtureIgnored> {
  return repo.withTransaction(async (tx) => {
    requireMapperFailurePorts(tx);
    const mapping = await tx.matchProviderMappings.findByProviderAndExternalId(
      provider,
      providerMatchId,
    );
    const match = mapping === null ? null : await resolveEffectiveMatch(tx, mapping.match_id);
    if (mapping !== null && match === null) {
      throw internalError("Provider match mapping 指向不存在的 match");
    }

    const uniqueAnomalies = groupedAnomalies(anomalies);

    // S2 终态保护（双保险）：即使仍在 48h 缓冲窗口内，已完赛且已结算/作废的比赛
    // 只因 BSD AET/PEN 缺 extra_time_score 被判 INVALID_FINAL_SCORE 时，禁止新开/更新阻塞异常，
    // 同时不写 provider_error 快照。
    const onlyInvalidFinalScore = uniqueAnomalies.length > 0 &&
      uniqueAnomalies.every((anomaly) => anomaly.type === AnomalyType.InvalidFinalScore);
    if (match !== null && onlyInvalidFinalScore && isSettledTerminalMatch(match) && !allowHistoricalReverify) {
      return {
        kind: "unchanged",
        match_id: match.match_id,
        match_status: match.match_status,
        ignored: true,
      };
    }

    const throttleKey = `${provider}:${providerMatchId}:${rawStatus ?? ""}:${uniqueAnomalies
      .map((anomaly) => anomaly.type)
      .sort()
      .join(",")}`;
    const snapshot: ProviderSnapshot = {
      schema_version: SCHEMA_VERSION,
      snapshot_id: newUuid(),
      provider,
      entity_type: "match",
      entity_id: match?.match_id ?? null,
      provider_entity_id: providerMatchId,
      event_type: "provider_error",
      payload,
      created_at: serverNow,
    };
    if (mapperFailureSnapshotThrottle.shouldWrite(throttleKey, serverNow)) {
      await tx.providerSnapshots.insert(snapshot);
    }

    // 手动控制隔离：仅保留 snapshot 诊断留档，禁止打开阻塞异常或推进 finished/waiting。
    if (match !== null && isManualControlActive(match)) {
      return { kind: "failed", match_id: match.match_id, anomaly_types: [] };
    }
    if (!isScheduleAuthority) {
      console.warn(JSON.stringify({
        event: "provider_secondary_mapper_failed",
        provider,
        provider_match_id: providerMatchId,
        match_id: match?.match_id ?? null,
        raw_status: rawStatus,
        anomalies: uniqueAnomalies.map((anomaly) => anomaly.type),
      }));
      return {
        kind: "failed",
        match_id: match?.match_id ?? null,
        anomaly_types: uniqueAnomalies.map((anomaly) => anomaly.type),
      };
    }

    if (match !== null) {
      for (const anomaly of uniqueAnomalies) {
        const isScoreReviewAnomaly =
          anomaly.type === AnomalyType.InvalidFinalScore ||
          anomaly.type === AnomalyType.FinishedNoScore;
        const reviewReason =
          typeof anomaly.details?.score_reason === "string" && anomaly.details.score_reason.length > 0
            ? anomaly.details.score_reason
            : anomaly.type;
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          anomaly.type,
          {
            open: true,
            blocking: anomaly.blocking,
            ...(isScoreReviewAnomaly
              ? {
                  review: {
                    provider,
                    reason: reviewReason,
                    checkedAt: new Date(Math.max(serverNow.getTime(), reviewClock?.().getTime() ?? serverNow.getTime())),
                    eventId: reviewEventId,
                  },
                }
              : {}),
          },
          anomalyDetails(providerMatchId, rawStatus, anomaly),
          serverNow,
        );
      }

      // P0-2（33.3）：首次观察到 finished（FT）但无合法分时，只要状态机允许就把
      // match 标记为 finished + finish_detected_at，不写比分/result_version，
      // 使 FINISHED_NO_SCORE 的时间谓词（finish_detected_at + 20min）可被触发。
      // 与合法 FT 路径对齐：首次 finished 时补 period_anchor_at / prediction_closed_at。
      if (uniqueAnomalies.some((anomaly) => anomaly.type === AnomalyType.InvalidFinalScore)) {
        if (
          match !== null &&
          validateMatchTransition(match.match_status, MatchStatus.Finished)
        ) {
          await tx.matches.update({
            ...match,
            match_status: MatchStatus.Finished,
            finish_detected_at: match.finish_detected_at ?? serverNow,
            period_anchor_at: match.period_anchor_at ?? match.kickoff_at,
            prediction_closed_at: match.prediction_closed_at ?? serverNow,
            updated_at: serverNow,
          });

          // C-P1（13.2）：首次 finished 即使无合法分也要经状态机入口 pending -> waiting；
          // 不写比分、不升 result_version；已 waiting 时 transition 内部 no-op。
          const reloaded = await tx.matches.findById(match.match_id);
          if (reloaded !== null && reloaded.settlement_status === SettlementStatus.Pending) {
            await transitionMatchSettlementStatus(
              tx,
              match.match_id,
              SettlementStatus.Waiting,
              serverNow,
            );
          }
        }
      }
    }

    const invalidScoreAnomaly = uniqueAnomalies.find((anomaly) => anomaly.type === AnomalyType.InvalidFinalScore);
    const scoreReason = typeof invalidScoreAnomaly?.details?.score_reason === "string"
      ? invalidScoreAnomaly.details.score_reason
      : null;
    const scoreRawStatus = typeof invalidScoreAnomaly?.details?.raw_status === "string"
      ? invalidScoreAnomaly.details.raw_status
      : null;
    return {
      kind: "failed",
      match_id: match?.match_id ?? null,
      anomaly_types: uniqueAnomalies.map((anomaly) => anomaly.type),
      ...(scoreReason === null ? {} : { score_reason: scoreReason }),
      ...(scoreRawStatus === null ? {} : { raw_status: scoreRawStatus }),
    };
  });
}

/** 读取该 match 最近一次成功 Provider 同步时间（方案 A：复用 provider_snapshots）。 */
async function readLastSuccessfulSyncAt(
  repo: AppRepository,
  matchId: string,
): Promise<Date | null> {
  const snapshots = repo.providerSnapshots;
  if (snapshots === undefined) {
    return null;
  }
  const latest = await snapshots.findLatestSuccessByEntity("match", matchId);
  return latest?.created_at ?? null;
}

/** 单 fixture 的 Provider application 入口；不负责 HTTP、调度或真实凭证。 */
export class ProviderFixtureSyncService {
  private readonly statusSync: ProviderStatusSyncService;
  private readonly resultSync: ProviderResultSyncService;
  private readonly scheduleSync: ProviderScheduleSyncService;
  private readonly anomalyEvaluation: AnomalyEvaluationService;

  constructor(
    private readonly rootRepo: AppRepository,
    anomalyEvaluation?: AnomalyEvaluationService,
    private readonly providerLeagueRefs?: ProviderLeagueRefs,
    private readonly freezePolicy: HistoricalFreezePolicy = resolveHistoricalFreezePolicy(),
    actualStartOps?: ActualStartOps,
    private readonly reviewClock?: () => Date,
  ) {
    this.statusSync = new ProviderStatusSyncService(rootRepo, actualStartOps);
    this.resultSync = new ProviderResultSyncService(rootRepo);
    this.scheduleSync = new ProviderScheduleSyncService(rootRepo, providerLeagueRefs);
    this.anomalyEvaluation = anomalyEvaluation ?? new AnomalyEvaluationService(rootRepo);
  }

  private get repo(): AppRepository {
    return activeCollectedRepository(this.rootRepo);
  }

  /**
   * P0-1（33.1）通用入口：成功/unchanged 刷新最近成功同步时间后 evaluate；
   * failed/conflict（带 match_id）不刷新，用仓储旧值（或 null）评估，使
   * LIVE_SYNC_STALE 在连续 10 分钟无成功同步时 open、恢复成功后 resolve。
   * 禁止继续把 lastSuccessfulSyncAt 一律传 serverNow。
   */
  private async evaluateAfterFixture(
    outcome: ProviderFixtureSyncOutcome,
    providerMatchId: string,
    provider: NormalizedFixture["provider"],
    serverNow: Date,
  ): Promise<void> {
    const matchId = outcome.match_id;
    if (matchId === null) {
      return;
    }

    const currentMatch = await this.repo.matches.findById(matchId);
    if (currentMatch !== null && isManualControlActive(currentMatch)) {
      // 手动模式下不写成功同步快照、不评估/打开异常，只保留 applyFixture 已写入的只读观测。
      return;
    }

    if (outcome.kind !== "failed" && outcome.kind !== "conflict") {
      await this.markSuccessfulProviderSync(matchId, providerMatchId, provider, serverNow);
      await this.repo.withTransaction(async (tx) => {
        await persistAnomalyInTransaction(
          tx,
          matchId,
          AnomalyType.ProviderDataInvalid,
          {
            open: false,
            blocking: true,
            resolve: {
              resolution: "provider data valid",
              resolvedAt: serverNow,
            },
          },
          {},
          serverNow,
        );
      });
    }

    const lastOk = await readLastSuccessfulSyncAt(this.repo, matchId);
    await this.anomalyEvaluation.evaluate(matchId, lastOk, serverNow);
  }

  /** 成功 apply 后写入一条成功类 snapshot，作为该 match 的最近成功同步时间事实。 */
  private async markSuccessfulProviderSync(
    matchId: string,
    providerMatchId: string,
    provider: NormalizedFixture["provider"],
    serverNow: Date,
  ): Promise<void> {
    const snapshots = this.repo.providerSnapshots;
    if (snapshots === undefined) {
      return;
    }
    await snapshots.insert({
      schema_version: SCHEMA_VERSION,
      snapshot_id: newUuid(),
      provider: provider ?? Provider.ApiFootball,
      entity_type: "match",
      entity_id: matchId,
      provider_entity_id: providerMatchId,
      // 复用既有成功类 event_type 作为同步成功标记（provider_snapshots event_type 枚举冻结）。
      event_type: "status_changed",
      payload: { sync: "success" },
      created_at: serverNow,
    });
  }

  /**
   * 33.1 job 级 live 巡检：对库内仍为 live 的 match 用最近成功同步时间评估 stale，
   * 覆盖"Provider 不再返回该场"时本批未触达的 match。返回被巡检的 live 场次数。
   */
  async patrolLiveMatches(serverNow: Date): Promise<number> {
    const liveMatches = await this.repo.matches.findLive();
    for (const match of liveMatches) {
      const lastOk = await readLastSuccessfulSyncAt(this.repo, match.match_id);
      await this.anomalyEvaluation.evaluate(match.match_id, lastOk, serverNow);
    }
    return liveMatches.length;
  }

  private async applyMappedTeamChange(
    fixture: ReturnType<typeof normalizeFixture>["fixture"],
    payload: Record<string, unknown>,
    serverNow: Date,
  ): Promise<ProviderTeamChangeOutcome | null> {
    const mappings = this.repo.teamProviderMappings;
    if (mappings === undefined) {
      return null;
    }

    const [homeMapping, awayMapping] = await Promise.all([
      mappings.findByProviderAndExternalId(fixture.provider ?? Provider.ApiFootball, fixture.homeTeamProviderId),
      mappings.findByProviderAndExternalId(fixture.provider ?? Provider.ApiFootball, fixture.awayTeamProviderId),
    ]);
    if (homeMapping === null || awayMapping === null) {
      return null;
    }

    return this.statusSync.applyTeamChange(fixture, payload, serverNow, {
      homeMapping,
      awayMapping,
    });
  }

  applyFixtureForJob(
    rawFixture: ApiFootballFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
    seasonId: string | undefined,
    jobType: SyncJobType,
  ): Promise<ProviderFixtureSyncOutcome> {
    return this.applyFixture(rawFixture, payload, serverNow, seasonId, { jobType });
  }

  /**
   * 同一采集回执的 fixture 先按 (request_id, attempt_id) 分组（支持非相邻 A-B-A 交错及跨批消费），
   * 首个写事务前固定消费清单并按规范比赛 ID 去重排序；逐项在同一事务内校验回执、写业务并更新明细，
   * 仅当清单完整且全部 applied/skipped 时才由账本把父结果与任务置为 applied 并清页。
   */
  async applyFixtureBatch(
    items: readonly { fixture: ApiFootballFixture; payload: Record<string, unknown>; seasonId?: string }[],
    serverNow: Date,
    jobType: SyncJobType | undefined,
    hooks: {
      assertHeld: () => Promise<void>;
      onOutcome: (
        item: { fixture: ApiFootballFixture; payload: Record<string, unknown>; seasonId?: string },
        outcome: ProviderFixtureSyncOutcome,
      ) => void;
      onError: (
        item: { fixture: ApiFootballFixture; payload: Record<string, unknown>; seasonId?: string },
        error: unknown,
      ) => void;
    },
  ): Promise<void> {
    type Item = { fixture: ApiFootballFixture; payload: Record<string, unknown>; seasonId?: string };
    const ledger = installedCollectedResultLedger();
    const hasFullLedger = ledger !== null
      && typeof (ledger as Partial<CollectorLedger>).registerConsumptionManifest === "function"
      && typeof (ledger as Partial<CollectorLedger>).applyCollectedItemsTransaction === "function"
      && typeof (ledger as Partial<CollectorLedger>).completeEmptyCollectedResult === "function";

    if (items.length === 0) {
      const emptyReceipt = readCollectorReceiptFromList(items);
      if (emptyReceipt !== undefined && emptyReceipt.cache_state !== "applied" && hasFullLedger && ledger !== null) {
        await hooks.assertHeld();
        await ledger.completeEmptyCollectedResult(
          emptyReceipt.request_id,
          emptyReceipt.attempt_id,
          "fixture_sync",
          serverNow,
        );
      }
      return;
    }

    const applyOne = (item: Item, effectiveNow: Date = serverNow) => item.seasonId === undefined
      ? this.applyFixture(item.fixture, item.payload, effectiveNow, undefined, jobType === undefined ? undefined : { jobType })
      : this.applyFixture(item.fixture, item.payload, effectiveNow, item.seasonId, jobType === undefined ? undefined : { jobType });
    const skipped = (): ProviderFixtureSyncOutcome => ({
      kind: "unchanged",
      match_id: "",
      match_status: MatchStatus.Scheduled,
      ignored: true,
    });

    const resolveItemTarget = async (item: Item, index: number): Promise<{
      targetId: string;
      canonicalMatchId: string | null;
      matchBasis: Record<string, unknown>;
    }> => {
      const provider = String(item.fixture?.provider ?? Provider.ApiFootball);
      const rawId = item.fixture?.fixture?.id;
      const providerMatchId = rawId === undefined || rawId === null ? "" : String(rawId).trim();
      const targetId = fixtureManifestTargetId(item.fixture) ?? `${provider}:missing:${index}`;
      let canonicalMatchId: string | null = null;
      if (providerMatchId.length > 0 && this.rootRepo.matchProviderMappings !== undefined) {
        const mapping = await this.rootRepo.matchProviderMappings.findByProviderAndExternalId(provider as Provider, providerMatchId);
        if (mapping !== null) {
          const effective = await resolveEffectiveMatch(this.rootRepo, mapping.match_id);
          canonicalMatchId = effective?.canonical_match_id ?? effective?.match_id ?? mapping.match_id;
        }
      }
      return {
        targetId,
        canonicalMatchId,
        matchBasis: {
          provider,
          provider_match_id: providerMatchId,
          ...(jobType === undefined ? {} : { job_type: jobType }),
          ...(item.seasonId === undefined ? {} : { season_id: item.seasonId }),
        },
      };
    };

    const receiptGroups = new Map<string, {
      receipt: CollectorReceipt;
      entries: Array<{ item: Item; targetId: string; canonicalMatchId: string | null; matchBasis: Record<string, unknown> }>;
    }>();
    const unreceipted: Item[] = [];

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      const receipt = readCollectorReceipt(item.fixture) ?? readCollectorReceipt(item.payload.fixture);
      if (receipt === undefined || ledger === null) {
        unreceipted.push(item);
        continue;
      }
      const key = JSON.stringify([receipt.request_id, receipt.attempt_id, item.seasonId ?? null]);
      let group = receiptGroups.get(key);
      if (group === undefined) {
        group = { receipt, entries: [] };
        receiptGroups.set(key, group);
      }
      const target = await resolveItemTarget(item, index);
      group.entries.push({ item, ...target });
    }

    for (const item of unreceipted) {
      await hooks.assertHeld();
      try {
        hooks.onOutcome(item, await applyOne(item));
      } catch (error) {
        hooks.onError(item, error);
      }
    }

    const sortedGroupEntries = [...receiptGroups.entries()].sort((left, right) => left[0].localeCompare(right[0]));
    for (const [, group] of sortedGroupEntries) {
      const receiptKey = `${group.receipt.request_id}|${group.receipt.attempt_id}`;
      const batchSeasonId = group.entries[0]!.item.seasonId ?? null;
      if (!hasFullLedger || ledger === null) {
        if (group.receipt.cache_state === "applied") {
          for (const entry of group.entries) hooks.onOutcome(entry.item, skipped());
          continue;
        }
        await hooks.assertHeld();
        try {
          const effectiveNow = resolveEffectiveReceiptNow(group.receipt, serverNow);
          const result = await runCollectedGroup(this.rootRepo, ledger!, group.receipt, serverNow, async () => {
            const outcomes: ProviderFixtureSyncOutcome[] = [];
            for (const entry of group.entries) outcomes.push(await applyOne(entry.item, effectiveNow));
            return outcomes;
          });
          if (!("value" in result)) {
            for (const entry of group.entries) hooks.onOutcome(entry.item, skipped());
            continue;
          }
          group.entries.forEach((entry, index) => {
            const outcome = result.value[index];
            if (outcome !== undefined) hooks.onOutcome(entry.item, outcome);
          });
        } catch (error) {
          for (const entry of group.entries) hooks.onError(entry.item, error);
        }
        continue;
      }

      // R5-05：区分查询结果复用与业务消费；先按 (原结果, consumer, job_type, season_id, target) 查已完成项。
      const supportsGranularCache = typeof (ledger as Partial<CollectorLedger>).findCompletedConsumptionTargets === "function";
      if (!supportsGranularCache && group.receipt.cache_state === "applied") {
        for (const entry of group.entries) hooks.onOutcome(entry.item, skipped());
        continue;
      }

      const completedTargetIds = new Set<string>();
      if (supportsGranularCache) {
        const done = await ledger.findCompletedConsumptionTargets({
          requestId: group.receipt.request_id,
          attemptId: group.receipt.attempt_id,
          consumer: "fixture_sync",
          jobType: jobType ?? null,
          seasonId: batchSeasonId,
          targets: group.entries.map((e) => ({ targetId: e.targetId, canonicalMatchId: e.canonicalMatchId })),
        });
        for (const tid of done) completedTargetIds.add(tid);
      }

      const uncoveredEntries: typeof group.entries = [];
      for (const entry of group.entries) {
        if (completedTargetIds.has(entry.targetId)) {
          hooks.onOutcome(entry.item, skipped());
        } else {
          uncoveredEntries.push(entry);
        }
      }
      if (uncoveredEntries.length === 0) {
        continue;
      }

      const resultMeta = typeof (ledger as Partial<CollectorLedger>).getCollectedResultMeta === "function"
        ? await ledger.getCollectedResultMeta(group.receipt.request_id, group.receipt.attempt_id)
        : null;
      const needsSeparateBatch =
        group.receipt.cache_state === "applied"
        || (resultMeta !== null && (
          (group.receipt.cache_state === "collected" && (resultMeta.consumer !== "fixture_sync"
            || resultMeta.jobType !== (jobType ?? null) || resultMeta.seasonId !== batchSeasonId))
          || resultMeta.state === "applied"
          || (resultMeta.consumer !== null && resultMeta.consumer !== "fixture_sync")
        ));
      if (needsSeparateBatch && typeof (ledger as Partial<CollectorLedger>).createCachedConsumptionBatch !== "function") {
        for (const entry of uncoveredEntries) hooks.onOutcome(entry.item, skipped());
        continue;
      }

      const manifestItems: ConsumptionManifestItem[] = uncoveredEntries.map((entry) => ({
        target_id: entry.targetId,
        canonical_match_id: entry.canonicalMatchId,
        match_basis: entry.matchBasis,
      }));
      const acceptedTargetSet = new Set(uncoveredEntries.map((entry) => entry.targetId));
      const dispatchCtx = activeCollectorContext();
      const skippedForReceipt: Array<{
        targetId: string;
        canonicalMatchId?: string | null;
        skipReason: string;
        matchBasis?: Record<string, unknown>;
      }> = [];
      const seenSkippedIds = new Set<string>();
      for (const skippedEntry of dispatchCtx?.skippedTargets ?? []) {
        if (skippedEntry.receipt.cache_state === "applied" || needsSeparateBatch) continue;
        if ((skippedEntry.seasonId ?? batchSeasonId) !== batchSeasonId) continue;
        if (
          skippedEntry.receipt.request_id !== group.receipt.request_id
          || skippedEntry.receipt.attempt_id !== group.receipt.attempt_id
        ) {
          continue;
        }
        if (acceptedTargetSet.has(skippedEntry.targetId) || seenSkippedIds.has(skippedEntry.targetId)) continue;
        seenSkippedIds.add(skippedEntry.targetId);
        skippedForReceipt.push({
          targetId: skippedEntry.targetId,
          skipReason: skippedEntry.reason || "filtered_out_by_loader",
          matchBasis: {
            ...(skippedEntry.provider === undefined ? {} : { provider: skippedEntry.provider }),
            ...(skippedEntry.providerMatchId === undefined ? {} : { provider_match_id: skippedEntry.providerMatchId }),
            ...(skippedEntry.seasonId === undefined || skippedEntry.seasonId === null ? {} : { season_id: skippedEntry.seasonId }),
          },
        });
      }

      await hooks.assertHeld();
      let activeRequestId = group.receipt.request_id;
      let activeAttemptId = group.receipt.attempt_id;
      let activeReceipt: CollectorReceipt = group.receipt;
      let regStatus: "collected" | "applied" | "expired" | "discarded" | "rejected";
      let regItemStatuses: ReadonlyMap<string, "pending" | "applied" | "skipped">;
      let regObservedAt: Date | null;

      if (needsSeparateBatch) {
        const child = await ledger.createCachedConsumptionBatch({
          sourceRequestId: group.receipt.request_id,
          sourceAttemptId: group.receipt.attempt_id,
          consumer: "fixture_sync",
          jobType: jobType ?? null,
          seasonId: batchSeasonId,
          items: manifestItems,
          ...(skippedForReceipt.length > 0 ? { skippedItems: skippedForReceipt } : {}),
          syncContext: group.receipt.sync_context ?? dispatchCtx?.syncContext ?? null,
          now: serverNow,
        });
        if (child.status !== "collected") {
          for (const entry of uncoveredEntries) hooks.onOutcome(entry.item, skipped());
          continue;
        }
        activeRequestId = child.requestId;
        activeAttemptId = child.attemptId;
        activeReceipt = {
          request_id: child.requestId,
          attempt_id: child.attemptId,
          job: group.receipt.job,
          ...(child.observedAt !== null
            ? { observed_at: child.observedAt.toISOString() }
            : group.receipt.observed_at !== undefined
              ? { observed_at: group.receipt.observed_at }
              : {}),
          cache_state: "collected",
        };
        regStatus = "collected";
        regItemStatuses = child.itemStatuses;
        regObservedAt = child.observedAt;
      } else {
        const reg = await ledger.registerConsumptionManifest({
          requestId: group.receipt.request_id,
          attemptId: group.receipt.attempt_id,
          consumer: "fixture_sync",
          items: manifestItems,
          ...(skippedForReceipt.length > 0 ? { skippedItems: skippedForReceipt } : {}),
          complete: true,
          jobType: jobType ?? null,
          seasonId: batchSeasonId,
          now: serverNow,
        });
        regStatus = reg.status;
        regItemStatuses = reg.itemStatuses;
        regObservedAt = reg.observedAt;
      }

      const activeKey = `${activeRequestId}|${activeAttemptId}`;
      if (dispatchCtx?.flushedSkippedKeys !== undefined) {
        for (const s of skippedForReceipt) {
          dispatchCtx.flushedSkippedKeys.add(`${receiptKey}|${s.targetId}`);
        }
      }

      const sortedEntries = [...uncoveredEntries].sort((left, right) =>
        (left.canonicalMatchId ?? left.targetId).localeCompare(right.canonicalMatchId ?? right.targetId)
        || left.targetId.localeCompare(right.targetId));

      const seenTargets = new Set<string>();
      let closedOnOnlineTimeout = false;
      const closeOnlineTimeoutRecovery = async (): Promise<void> => {
        if (closedOnOnlineTimeout) return;
        closedOnOnlineTimeout = true;
        if (typeof ledger.closeRecoveryTask === "function") {
          await ledger.closeRecoveryTask({
            sourceRequestId: group.receipt.request_id,
            sourceAttemptId: group.receipt.attempt_id,
            consumer: "fixture_sync",
            reason: "online_deadline_expired",
            status: "closed",
            now: serverNow,
          }).catch(() => undefined);
          if (activeRequestId !== group.receipt.request_id || activeAttemptId !== group.receipt.attempt_id) {
            await ledger.closeRecoveryTask({
              sourceRequestId: activeRequestId,
              sourceAttemptId: activeAttemptId,
              consumer: "fixture_sync",
              reason: "online_deadline_expired",
              status: "closed",
              now: serverNow,
            }).catch(() => undefined);
          }
        }
      };
      if (regStatus === "expired") {
        await closeOnlineTimeoutRecovery();
      }
      for (const entry of sortedEntries) {
        if (regStatus !== "collected") {
          hooks.onOutcome(entry.item, skipped());
          continue;
        }
        const existingItemStatus = regItemStatuses.get(entry.targetId);
        if (existingItemStatus === "applied" || existingItemStatus === "skipped" || seenTargets.has(entry.targetId)) {
          hooks.onOutcome(entry.item, skipped());
          continue;
        }
        seenTargets.add(entry.targetId);
        await hooks.assertHeld();
        try {
          const txResult = await runCollectedItemTransaction(
            this.rootRepo,
            ledger,
            [{
              requestId: activeRequestId,
              attemptId: activeAttemptId,
              consumer: "fixture_sync",
              targetId: entry.targetId,
              canonicalMatchId: entry.canonicalMatchId,
            }],
            serverNow,
            async (validated) => {
              const validatedEntry = validated.get(activeKey);
              const status = validatedEntry?.status ?? "rejected";
              if (status !== "collected") {
                return {
                  value: skipped(),
                  outcomes: new Map<string, ConsumptionItemOutcome>(),
                };
              }
              const effectiveNow = resolveEffectiveReceiptNow(
                activeReceipt,
                serverNow,
                validatedEntry?.observedAt,
                regObservedAt,
              );
              const outcome = await applyOne(entry.item, effectiveNow);
              return {
                value: outcome,
                outcomes: new Map<string, ConsumptionItemOutcome>([
                  [activeKey, toConsumptionOutcome(outcome, entry.canonicalMatchId)],
                ]),
              };
            },
          );
          if (txResult.statuses.get(activeKey) === "expired") {
            await closeOnlineTimeoutRecovery();
          }
          hooks.onOutcome(entry.item, txResult.value ?? skipped());
        } catch (error) {
          hooks.onError(entry.item, error);
        }
      }
    }
  }

  async applyFixture(
    rawFixture: ApiFootballFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
    seasonId?: string,
    options?: ApplyFixtureOptions,
  ): Promise<ProviderFixtureSyncOutcome> {
    if (!insideCollectedTransaction()) {
      const receipt = readCollectorReceipt(rawFixture) ?? readCollectorReceipt(payload.fixture);
      const ledger = installedCollectedResultLedger();
      if (receipt !== undefined && ledger !== null) {
        if (
          typeof (ledger as Partial<CollectorLedger>).registerConsumptionManifest === "function" &&
          typeof (ledger as Partial<CollectorLedger>).applyCollectedItemsTransaction === "function"
        ) {
          const provider = String(rawFixture?.provider ?? Provider.ApiFootball);
          const targetId = fixtureManifestTargetId(rawFixture) ?? `${provider}:missing`;
          const rawId = rawFixture?.fixture?.id;
          const providerMatchId = rawId === undefined || rawId === null ? "" : String(rawId).trim();
          let canonicalMatchId: string | null = null;
          if (providerMatchId.length > 0 && this.rootRepo.matchProviderMappings !== undefined) {
            const mapping = await this.rootRepo.matchProviderMappings.findByProviderAndExternalId(provider as Provider, providerMatchId);
            if (mapping !== null) {
              const effective = await resolveEffectiveMatch(this.rootRepo, mapping.match_id);
              canonicalMatchId = effective?.canonical_match_id ?? effective?.match_id ?? mapping.match_id;
            }
          }

          const supportsGranularCache = typeof (ledger as Partial<CollectorLedger>).findCompletedConsumptionTargets === "function";
          if (!supportsGranularCache && receipt.cache_state === "applied") {
            return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
          }
          if (supportsGranularCache) {
            const completed = await ledger.findCompletedConsumptionTargets({
              requestId: receipt.request_id,
              attemptId: receipt.attempt_id,
              consumer: "fixture_sync",
              jobType: options?.jobType ?? null,
              seasonId: seasonId ?? null,
              targets: [{ targetId, canonicalMatchId }],
            });
            if (completed.has(targetId)) {
              return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
            }
          }

          const resultMeta = typeof (ledger as Partial<CollectorLedger>).getCollectedResultMeta === "function"
            ? await ledger.getCollectedResultMeta(receipt.request_id, receipt.attempt_id)
            : null;
          const needsSeparateBatch =
            receipt.cache_state === "applied"
            || (resultMeta !== null && (
              (receipt.cache_state === "collected" && (resultMeta.consumer !== "fixture_sync"
                || resultMeta.jobType !== (options?.jobType ?? null) || resultMeta.seasonId !== (seasonId ?? null)))
              || resultMeta.state === "applied"
              || (resultMeta.consumer !== null && resultMeta.consumer !== "fixture_sync")
            ));
          if (needsSeparateBatch && typeof (ledger as Partial<CollectorLedger>).createCachedConsumptionBatch !== "function") {
            return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
          }

          const itemSpec: ConsumptionManifestItem = {
            target_id: targetId,
            canonical_match_id: canonicalMatchId,
            match_basis: {
              provider,
              provider_match_id: providerMatchId,
              ...(options?.jobType === undefined ? {} : { job_type: options.jobType }),
              ...(seasonId === undefined ? {} : { season_id: seasonId }),
            },
          };

          let activeRequestId = receipt.request_id;
          let activeAttemptId = receipt.attempt_id;
          let activeReceipt: CollectorReceipt = receipt;
          let regStatus: "collected" | "applied" | "expired" | "discarded" | "rejected";
          let itemStatus: "pending" | "applied" | "skipped" | undefined;
          let regObservedAt: Date | null;

          if (needsSeparateBatch) {
            const child = await ledger.createCachedConsumptionBatch({
              sourceRequestId: receipt.request_id,
              sourceAttemptId: receipt.attempt_id,
              consumer: "fixture_sync",
              jobType: options?.jobType ?? null,
              seasonId: seasonId ?? null,
              items: [itemSpec],
              syncContext: receipt.sync_context ?? activeCollectorContext()?.syncContext ?? null,
              now: serverNow,
            });
            if (child.status !== "collected") {
              return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
            }
            activeRequestId = child.requestId;
            activeAttemptId = child.attemptId;
            activeReceipt = {
              request_id: child.requestId,
              attempt_id: child.attemptId,
              job: receipt.job,
              ...(child.observedAt !== null
                ? { observed_at: child.observedAt.toISOString() }
                : receipt.observed_at !== undefined
                  ? { observed_at: receipt.observed_at }
                  : {}),
              cache_state: "collected",
            };
            regStatus = "collected";
            itemStatus = child.itemStatuses.get(targetId);
            regObservedAt = child.observedAt;
          } else {
            const reg = await ledger.registerConsumptionManifest({
              requestId: receipt.request_id,
              attemptId: receipt.attempt_id,
              consumer: "fixture_sync",
              items: [itemSpec],
              complete: true,
              jobType: options?.jobType ?? null,
              seasonId: seasonId ?? null,
              now: serverNow,
            });
            regStatus = reg.status;
            itemStatus = reg.itemStatuses.get(targetId);
            regObservedAt = reg.observedAt;
          }

          if (regStatus !== "collected" || itemStatus === "applied" || itemStatus === "skipped") {
            return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
          }
          const receiptKey = `${activeRequestId}|${activeAttemptId}`;
          const txResult = await runCollectedItemTransaction<ProviderFixtureSyncOutcome>(
            this.rootRepo,
            ledger,
            [{
              requestId: activeRequestId,
              attemptId: activeAttemptId,
              consumer: "fixture_sync",
              targetId,
              canonicalMatchId,
            }],
            serverNow,
            async (validated) => {
              const validatedEntry = validated.get(receiptKey);
              if (validatedEntry?.status !== "collected") {
                return {
                  value: { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true },
                  outcomes: new Map<string, ConsumptionItemOutcome>(),
                };
              }
              const effectiveNow = resolveEffectiveReceiptNow(
                activeReceipt,
                serverNow,
                validatedEntry?.observedAt,
                regObservedAt,
              );
              const outcome = await this.applyFixture(rawFixture, payload, effectiveNow, seasonId, options);
              return {
                value: outcome,
                outcomes: new Map<string, ConsumptionItemOutcome>([
                  [receiptKey, toConsumptionOutcome(outcome, canonicalMatchId)],
                ]),
              };
            },
          );
          return txResult.value ?? { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
        }
        if (receipt.cache_state === "applied") {
          return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
        }
        const effectiveNow = resolveEffectiveReceiptNow(receipt, serverNow);
        const gated = await runCollectedGroup(this.rootRepo, ledger, receipt, serverNow, () =>
          this.applyFixture(rawFixture, payload, effectiveNow, seasonId, options));
        if (!("value" in gated)) {
          return { kind: "unchanged", match_id: "", match_status: MatchStatus.Scheduled, ignored: true };
        }
        return gated.value;
      }
    }
    assertValidServerNow(serverNow);
    const league = findSupportedLeagueByProviderId(String(rawFixture?.league?.id ?? ""), rawFixture?.provider ?? Provider.ApiFootball, this.providerLeagueRefs);
    const targetSeasonId = seasonId ?? (league === undefined ? undefined : activeLeagueSeason(league, serverNow).season_id);
    const normalized = normalizeFixture(rawFixture, this.providerLeagueRefs, serverNow, targetSeasonId);
    const provider = normalized.fixture.provider ?? Provider.ApiFootball;
    const isScheduleAuthority = SCHEDULE_AUTHORITY_PROVIDERS.has(provider);

    const freeze = await this.resolveHistoricalFreezeOutcome(
      normalized,
      serverNow,
      options,
      isScheduleAuthority,
    );
    if (freeze.outcome !== null) {
      return freeze.outcome;
    }
    const mapping = freeze.mapping;
    const existingMatch = freeze.existingMatch;
    const prefetchedMatch = mapping !== null && existingMatch !== null
      ? { mapping, match: existingMatch }
      : undefined;

    if (normalized.entityFailed) {
      const allowHistoricalReverify =
        historicalReverifyReason(options, mapping, existingMatch) !== null;
      const receiptForEvent = readCollectorReceipt(rawFixture) ?? readCollectorReceipt(payload.fixture);
      const reviewEventId = options?.reviewEventId !== undefined
        ? options.reviewEventId
        : (receiptForEvent !== undefined
            ? `${receiptForEvent.request_id}:${receiptForEvent.attempt_id}`
            : null);
      const outcome = await persistMapperFailure(
        this.repo,
        normalized.fixture.providerMatchId,
        normalized.fixture.rawStatus,
        normalized.anomalies,
        payload,
        serverNow,
        normalized.fixture.provider,
        isScheduleAuthority,
        allowHistoricalReverify,
        reviewEventId,
        this.reviewClock,
      );
      if (isScheduleAuthority && !isIgnoredOutcome(outcome)) {
        await this.evaluateAfterFixture(
          outcome,
          normalized.fixture.providerMatchId,
          normalized.fixture.provider,
          serverNow,
        );
      }
      return outcome;
    }

    if (normalized.anomalies.length > 0) {
      console.warn(JSON.stringify({
        event: "provider_fixture_mapper_warning",
        provider,
        provider_match_id: normalized.fixture.providerMatchId,
        league_id: normalized.fixture.leagueProviderId,
        anomalies: normalized.anomalies.map((item) => ({ type: item.type, details: item.details })),
      }));
    }

    let mappedMatchId: string | null = null;
    if (!isScheduleAuthority && ["5dollar", "openfoot", "sportapi"].includes(provider)) {
      const crossSourceMapping = await ensureCrossSourceMatchMapping(
        this.repo,
        normalized.fixture,
        serverNow,
        undefined,
        this.providerLeagueRefs,
        targetSeasonId,
      );
      if (crossSourceMapping.match_id === null) {
        if (normalized.anomalies.length > 0) {
          await this.persistMapperWarnings(normalized.fixture, normalized.anomalies, payload, serverNow, null);
        }
        return { kind: "failed", match_id: null, anomaly_types: [AnomalyType.ProviderDataInvalid] };
      }
      mappedMatchId = crossSourceMapping.match_id;
      // 副源首次关联到已封存/历史滞留比赛时（此前无映射，入口 S1/S3 无法判断），
      // 关联成功后按返回的 match_id 解析生效比赛并补做同一 S1/S3 判断：
      // 除本次新建映射外不更新比赛、不写成功同步记录、不评估异常、不写警告快照。
      if (mapping === null && existingMatch === null) {
        const linkedMatch = await resolveEffectiveMatch(this.repo, crossSourceMapping.match_id);
        if (linkedMatch !== null) {
          const blocked = await this.evaluateFrozenMatchFreeze(
            {
              provider,
              providerMatchId: normalized.fixture.providerMatchId,
              mapping: { match_id: crossSourceMapping.originalMatchId ?? crossSourceMapping.match_id },
              existingMatch: linkedMatch,
              options,
            },
            normalized.fixture.kickoffAt,
            serverNow,
          );
          if (blocked !== null) {
            return blocked;
          }
        }
      }
    }

    if (isScheduleAuthority) {
      if (this.repo.matchProviderMappings !== undefined) {
        if (mapping === null) {
          const outcome = await this.scheduleSync.discover(
            normalized.fixture,
            payload,
            serverNow,
            targetSeasonId,
          );
          // 正常的级别过滤不是数据异常：不写 anomalies，也不写 provider_snapshots。
          if (outcome.kind === "skipped" && outcome.reason === "cup_team_tier_excluded") {
            return outcome;
          }
          if (
            normalized.fixture.status.kind === MatchStatus.Scheduled ||
            outcome.kind === "skipped"
          ) {
            await this.evaluateAfterFixture(
              outcome,
              normalized.fixture.providerMatchId,
              normalized.fixture.provider,
              serverNow,
            );
            if (normalized.anomalies.length > 0) {
              await this.persistMapperWarnings(normalized.fixture, normalized.anomalies, payload, serverNow, outcome.match_id);
            }
            return outcome;
          }
        }
      }

      const teamChange = await this.applyMappedTeamChange(
        normalized.fixture,
        payload,
        serverNow,
      );
      if (teamChange?.kind === "conflict") {
        await this.evaluateAfterFixture(
          teamChange,
          normalized.fixture.providerMatchId,
          normalized.fixture.provider,
          serverNow,
        );
        if (normalized.anomalies.length > 0) {
          await this.persistMapperWarnings(normalized.fixture, normalized.anomalies, payload, serverNow, teamChange.match_id);
        }
        return teamChange;
      }
    }

    let ignoredSecondaryObservation = false;
    const outcome = await (async (): Promise<ProviderFixtureSyncOutcome> => {
      if (!isScheduleAuthority) {
        const effective = mappedMatchId === null && existingMatch !== null
          ? existingMatch
          : await this.resolveMappedMatch(provider, normalized.fixture.providerMatchId, mappedMatchId);
        if (normalized.fixture.status.kind === MatchStatus.Finished) {
          return this.applyAdoptableResult(normalized.fixture, payload, serverNow, prefetchedMatch);
        }
        const canApplyFiveDollarLive =
          provider === Provider.FiveDollar &&
          normalized.fixture.status.kind === MatchStatus.Live &&
          (options?.jobType === undefined || options.jobType === SyncJobType.LiveMatch) &&
          effective !== null &&
          (effective.match_status === MatchStatus.Scheduled || effective.match_status === MatchStatus.Live);
        if (canApplyFiveDollarLive) {
          return this.statusSync.applyLiveFixture(normalized.fixture, payload, serverNow, {
            ...(options?.enforce_kickoff_gate === undefined
              ? {}
              : { enforce_kickoff_gate: options.enforce_kickoff_gate }),
          });
        }
        // 非赛程/状态权威副源禁止写状态转移、作废比赛或因滞后 LIVE/HT 打开阻塞冲突。
        ignoredSecondaryObservation = true;
        return {
          kind: "unchanged",
          match_id: effective?.match_id ?? mappedMatchId ?? "",
          match_status: effective?.match_status ?? MatchStatus.Scheduled,
          ignored: true,
        };
      }
      switch (normalized.fixture.status.kind) {
      case MatchStatus.Scheduled: {
        const effective = mappedMatchId === null && existingMatch !== null
          ? existingMatch
          : await this.resolveMappedMatch(
            provider,
            normalized.fixture.providerMatchId,
            mappedMatchId,
          );
        const isLaggingScheduledOnFinished =
          effective !== null && effective.match_status === MatchStatus.Finished;
        const isLaggingScheduledInBatchVerify =
          effective !== null &&
          effective.match_status === MatchStatus.Live &&
          (options?.jobType === SyncJobType.FutureSchedule ||
            options?.jobType === SyncJobType.FullScheduleVerify ||
            options?.jobType === SyncJobType.PostFinishVerify ||
            options?.jobType === SyncJobType.StaleRecovery);
        if (isLaggingScheduledOnFinished || isLaggingScheduledInBatchVerify) {
          // 赛后核实/全量核实/滞后调度返回的 NS/TBD 属于上游缓存或状态滞后观测，
          // 忽略状态回退，避免打开阻塞性 PROVIDER_STATE_CONFLICT 卡住结算。
          if (
            effective !== null &&
            effective.match_status === MatchStatus.Finished &&
            isRegularScore(effective.regular_home_score) &&
            isRegularScore(effective.regular_away_score) &&
            effective.result_version >= 1 &&
            effective.finish_detected_at !== null
          ) {
            await this.repo.withTransaction(async (tx) => {
              if (tx.anomalies === undefined) {
                return;
              }
              await resolveStaleScheduledStateConflictAnomaly(
                tx,
                effective,
                normalized.fixture,
                serverNow,
              );
            });
          }
          ignoredSecondaryObservation = true;
          return {
            kind: "unchanged",
            match_id: effective.match_id,
            match_status: effective.match_status,
            ignored: true,
          };
        }
        return this.statusSync.applyScheduledFixture(
          normalized.fixture,
          payload,
          serverNow,
        );
      }
      case MatchStatus.Postponed:
        return this.statusSync.applyPostponedFixture(
          normalized.fixture,
          payload,
          serverNow,
        );
      case MatchStatus.Live:
        return this.statusSync.applyLiveFixture(normalized.fixture, payload, serverNow, {
          ...(options?.enforce_kickoff_gate === undefined
            ? {}
            : { enforce_kickoff_gate: options.enforce_kickoff_gate }),
        });
      case MatchStatus.Cancelled:
        return this.statusSync.applyCancelledFixture(
          normalized.fixture,
          payload,
          serverNow,
        );
      case MatchStatus.Abandoned:
        return this.statusSync.applyAbandonedFixture(
          normalized.fixture,
          payload,
          serverNow,
        );
      case MatchStatus.Finished:
        return this.applyAdoptableResult(normalized.fixture, payload, serverNow, prefetchedMatch);
      default:
        throw internalError("Provider fixture 状态未通过 mapper 校验");
      }
    })();
    if (!ignoredSecondaryObservation) {
      await this.evaluateAfterFixture(
        outcome,
        normalized.fixture.providerMatchId,
        normalized.fixture.provider,
        serverNow,
      );
    }
    if (normalized.anomalies.length > 0) {
      await this.persistMapperWarnings(
        normalized.fixture,
        normalized.anomalies,
        payload,
        serverNow,
        outcome.match_id || mappedMatchId || null,
      );
    }
    return outcome;
  }

  /**
   * 历史比赛冻结守卫。
   *
   * 有外部编号时先查映射并解析合并后的生效比赛，供后续流程复用；同时用库内状态、
   * 开球时间和结算时间做 S1 终态封存判断（不再只依赖上游开球时间，避免上游改期绕过）。
   * 缺映射或未建档的首次关联路径复用同一 S1/S3 判定。
   */
  private async evaluateFrozenMatchFreeze(
    context: HistoricalFreezeNarrowContext,
    upstreamKickoffAt: Date | null,
    serverNow: Date,
  ): Promise<ProviderFixtureIgnored | ProviderFixtureSkipped | null> {
    const existingMatch = context.existingMatch;
    if (existingMatch === null) return null;

    // S1：已终结终态且早于冻结线的比赛永久封存。除开球时间线外，已结算超过 24 小时
    // 同样封存（settled_at 兜底），上游把开球时间改到近期也不能绕过。
    if (isTerminalMatchFrozen(existingMatch, serverNow, this.freezePolicy)) {
      return historicalFreezeBlocked(context, frozenMatchOutcome(existingMatch));
    }

    // S3：历史滞留未结算且 0 预测的比赛，仅在批量核对任务中按已归档忽略。
    // 上游 kickoff 缺失（损坏数据）时，以库内 kickoff_at 作为兜底判定。
    const isBatchVerify =
      context.options?.jobType === SyncJobType.FullScheduleVerify ||
      context.options?.jobType === SyncJobType.FutureSchedule;
    const fixtureKickoffAllowsHistory = upstreamKickoffAt === null
      || isKickoffBeforeFreezeLine(upstreamKickoffAt, serverNow, this.freezePolicy);
    if (
      isBatchVerify &&
      fixtureKickoffAllowsHistory &&
      isKickoffBeforeFreezeLine(existingMatch.kickoff_at, serverNow, this.freezePolicy) &&
      !isTerminalMatch(existingMatch) &&
      !(await hasMatchPredictions(this.repo, existingMatch.match_id))
    ) {
      return historicalFreezeBlocked(context, frozenMatchOutcome(existingMatch));
    }

    return null;
  }

  private async resolveHistoricalFreezeOutcome(
    normalized: NormalizeFixtureResult,
    serverNow: Date,
    options: ApplyFixtureOptions | undefined,
    isScheduleAuthority: boolean,
  ): Promise<HistoricalFreezeGuard> {
    const provider = normalized.fixture.provider ?? Provider.ApiFootball;
    const providerMatchId = normalized.fixture.providerMatchId.trim();
    const mapping = providerMatchId === "" || this.repo.matchProviderMappings === undefined
      ? null
      : await this.repo.matchProviderMappings.findByProviderAndExternalId(provider, providerMatchId);
    const existingMatch = mapping === null
      ? null
      : await resolveEffectiveMatch(this.repo, mapping.match_id);
    const context: HistoricalFreezeGuardContext = {
      provider,
      providerMatchId,
      mapping,
      existingMatch,
      options,
    };
    const guard = (
      outcome: ProviderFixtureIgnored | ProviderFixtureSkipped | null,
    ): HistoricalFreezeGuard => ({ ...context, outcome });

    const kickoffBeforeFreeze = isKickoffBeforeFreezeLine(
      normalized.fixture.kickoffAt,
      serverNow,
      this.freezePolicy,
    );

    if (existingMatch !== null) {
      return guard(
        await this.evaluateFrozenMatchFreeze(context, normalized.fixture.kickoffAt, serverNow),
      );
    }

    // S5：未建档的历史赛程，仅对赛程权威源在源头跳过；次级源继续走映射/采纳链路。
    if (!isScheduleAuthority || !kickoffBeforeFreeze) return guard(null);
    return guard(historicalFreezeBlocked(context, {
      kind: "skipped",
      match_id: null,
      reason: "historical_match_frozen",
      provider_match_id: normalized.fixture.providerMatchId,
    }));
  }

  private async resolveMappedMatch(
    provider: Provider,
    providerMatchId: string,
    fallbackMatchId: string | null,
  ) {
    const matchId = fallbackMatchId ??
      (await this.repo.matchProviderMappings?.findByProviderAndExternalId(provider, providerMatchId))?.match_id ??
      null;
    if (matchId === null) return null;
    return resolveEffectiveMatch(this.repo, matchId);
  }

  private async persistMapperWarnings(
    fixture: NormalizedFixture,
    anomalies: readonly MapperAnomaly[],
    payload: Record<string, unknown>,
    serverNow: Date,
    matchId: string | null,
  ): Promise<void> {
    const uniqueAnomalies = groupedAnomalies(anomalies);
    await this.repo.withTransaction(async (tx) => {
      await tx.providerSnapshots?.insert({
        schema_version: SCHEMA_VERSION,
        snapshot_id: newUuid(),
        provider: fixture.provider ?? Provider.ApiFootball,
        entity_type: "match",
        entity_id: matchId,
        provider_entity_id: fixture.providerMatchId,
        event_type: "provider_error",
        payload: {
          ...payload,
          mapper_warnings: uniqueAnomalies.map((item) => ({
            type: item.type,
            details: item.details,
          })),
        },
        created_at: serverNow,
      });
      const match = matchId === null ? null : await tx.matches.findById(matchId);
      const manualControlActive = match !== null && isManualControlActive(match);
      if (matchId !== null && tx.anomalies !== undefined && !manualControlActive) {
        for (const anomaly of uniqueAnomalies) {
          await persistAnomalyInTransaction(
            tx,
            matchId,
            anomaly.type,
            { open: true, blocking: anomaly.blocking },
            anomalyDetails(fixture.providerMatchId, fixture.rawStatus, anomaly),
            serverNow,
          );
        }
      }
    });
  }

  private async applyAdoptableResult(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
    prefetchedMatch?: { mapping: MatchProviderMapping; match: Match },
  ): Promise<ProviderResultSyncOutcome | ProviderFixtureFailure | ProviderFixturePending> {
    const provider = (fixture.provider ?? Provider.ApiFootball) as Provider;
    const prefetched = prefetchedMatch !== undefined &&
      prefetchedMatch.mapping.provider === provider &&
      prefetchedMatch.mapping.provider_match_id === fixture.providerMatchId
      ? prefetchedMatch
      : undefined;
    const matchMapping = prefetched?.mapping ??
      await this.repo.matchProviderMappings?.findByProviderAndExternalId(provider, fixture.providerMatchId) ??
      null;
    if (!matchMapping) return { kind: "failed", match_id: null, anomaly_types: [AnomalyType.ProviderDataInvalid] };
    const match = prefetched?.match ?? await resolveEffectiveMatch(this.repo, matchMapping.match_id);
    if (!match) return { kind: "failed", match_id: matchMapping.match_id, anomaly_types: [AnomalyType.ProviderDataInvalid] };
    if (isManualControlActive(match)) {
      // 手动模式：只记录赛果只读观测，不冻结、不打开 PROVIDER_RESULT_* 异常。
      await recordProviderLastObserved(this.repo.matches, match.match_id, {
        provider,
        match_status: MatchStatus.Finished,
        raw_status: fixture.rawStatus,
        kickoff_at: fixture.kickoffAt,
        live_phase: fixture.livePhase ?? null,
        display_minute: fixture.displayMinute ?? null,
        regular_home_score: fixture.fulltime?.home ?? null,
        regular_away_score: fixture.fulltime?.away ?? null,
        observed_at: serverNow,
      });
      return {
        kind: "unchanged",
        match_id: match.match_id,
        result_version: match.result_version,
        settlement_status: match.settlement_status,
      };
    }
    const extraTimeNeedsGuard =
      provider === Provider.SportApi ||
      (provider === Provider.Bsd && fixture.fulltime === null);
    if (extraTimeNeedsGuard && (fixture.rawStatus === "AET" || fixture.rawStatus === "PEN")) {
      if (
        match.result_version > 0 ||
        match.recheck_status != null ||
        match.result_source === ResultSource.Admin
      ) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          result_version: match.result_version,
          settlement_status: match.settlement_status,
        };
      }
      // sp 的 home_score/away_score 是 120 分钟总分，不能当作 90 分钟常规比分；
      // bsd 的 120′ 总分已在 adapter 换算为 90′，只有换算失败（fulltime=null）才走到这里。
      // 已锁定常规比分时严禁覆盖；没有常规比分时同样不写，等待上游恢复或人工核实。
      const hasRegularScore = match.regular_home_score !== null && match.regular_away_score !== null;
      await this.persistResultAdoptionAnomaly(
        match.match_id,
        AnomalyType.ProviderResultPending,
        false,
        {
          reason: provider === Provider.Bsd
            ? "bsd_extra_time_score_not_regular"
            : "sportapi_extra_time_score_not_regular",
          raw_status: fixture.rawStatus,
          provider_score: { home: fixture.fulltime?.home ?? null, away: fixture.fulltime?.away ?? null },
          regular_score: hasRegularScore
            ? { home: match.regular_home_score, away: match.regular_away_score }
            : null,
        },
        serverNow,
      );
      return { kind: "pending", match_id: match.match_id, anomaly_types: [AnomalyType.ProviderResultPending] };
    }
    if (fixture.rawStatus === "AET" || fixture.rawStatus === "PEN") {
      const league = SUPPORTED_LEAGUES.find((row) => row.league_id === match.league_id);
      const knockoutAllowed = league?.is_cup === true || match.league_id === "champions_league";
      if (!knockoutAllowed) {
        await this.persistResultAdoptionAnomaly(
          match.match_id,
          AnomalyType.UnexpectedProviderStatus,
          true, // 阻塞：联赛出现加时/点球比分是数据异常
          { reason: "league_extra_time_status", raw_status: fixture.rawStatus, league_id: match.league_id },
          serverNow,
        );
        return {
          kind: "failed",
          match_id: match.match_id,
          anomaly_types: [AnomalyType.UnexpectedProviderStatus],
        };
      }
    }
    if (match.result_source === ResultSource.Admin) {
      // 管理员人工终果优先：不打开阻塞性 ProviderResultConflict，直接收敛为非阻塞 ADMIN_PROVIDER_RESULT_CONFLICT（或一致 unchanged）。
      await this.resolveResultAdoptionAnomaly(match.match_id, serverNow);
      return this.resultSync.applyFinishedFixture(fixture, payload, serverNow);
    }
    const observation = toResultObservation(fixture, provider, serverNow);
    await this.persistResultObservation(match.match_id, fixture.providerMatchId, observation, serverNow);
    if (match.result_version > 0 || match.recheck_status != null) {
      await this.resolveResultAdoptionAnomaly(match.match_id, serverNow);
      return {
        kind: "unchanged",
        match_id: match.match_id,
        result_version: match.result_version,
        settlement_status: match.settlement_status,
      };
    }
    const snapshots = await this.repo.providerSnapshots?.findByEntity("match", match.match_id) ?? [];
    const observations = snapshots.flatMap((snapshot) => {
      const parsed = parseProviderResultObservation(snapshot.payload.provider_result_observation);
      return parsed ? [parsed] : [];
    });
    const decision = decideProviderResultAdoption(match.league_id, observations, match.kickoff_at, serverNow);
    if (decision.kind === "wait") {
      await this.persistResultAdoptionAnomaly(match.match_id, AnomalyType.ProviderResultPending, false, {
        reason: decision.reason,
        compared_providers: observations.map((item) => item.provider),
      }, serverNow);
      return { kind: "pending", match_id: match.match_id, anomaly_types: [AnomalyType.ProviderResultPending] };
    }
    if (decision.kind === "anomaly") {
      if ((match.compared_providers?.length ?? 0) >= 2) {
        await this.repo.withTransaction(async (tx) => {
          const findByIdForUpdate = tx.matches.findByIdForUpdate;
          const patchFields = tx.matches.patchFields;
          if (findByIdForUpdate === undefined || patchFields === undefined) {
            throw internalError("applyAdoptableResult 缺少 matches 行锁与局部更新端口");
          }
          const locked = await findByIdForUpdate(match.match_id);
          if (locked !== null && (locked.compared_providers?.length ?? 0) >= 2) {
            await patchFields(locked.match_id, { compared_providers: [], updated_at: serverNow });
          }
        });
      }
      if (match.result_version === 0 && match.recheck_status == null) {
        await this.persistResultAdoptionAnomaly(match.match_id, AnomalyType.ProviderResultPending, false, {
          reason: "second_confirm_mismatch",
          compared_providers: observations.map((item) => item.provider),
        }, serverNow);
        return { kind: "pending", match_id: match.match_id, anomaly_types: [AnomalyType.ProviderResultPending] };
      }
      await this.persistResultAdoptionAnomaly(match.match_id, AnomalyType.ProviderResultConflict, true, {
        reason: decision.reason,
        compared_providers: observations.map((item) => item.provider),
      }, serverNow);
      return { kind: "conflict", match_id: match.match_id, result_version: match.result_version, anomaly_type: AnomalyType.ProviderResultConflict };
    }
    if (match.result_version === 0 && match.finish_first_snapshot == null) {
      await this.repo.withTransaction(async (tx) => {
        const patchFields = tx.matches.patchFields;
        if (patchFields === undefined) {
          throw internalError("applyAdoptableResult 缺少 matches 局部更新端口");
        }
        await patchFields(match.match_id, {
          finish_first_seen_at: serverNow,
          finish_first_snapshot: {
            provider: decision.provider,
            home_score: decision.score.home,
            away_score: decision.score.away,
            seen_at: serverNow,
          },
          next_poll_at: new Date(serverNow.getTime() + 5 * 60_000),
          updated_at: serverNow,
        });
      });
      return { kind: "pending", match_id: match.match_id, anomaly_types: [] };
    }
    return { kind: "pending", match_id: match.match_id, anomaly_types: [] };
  }

  private async persistResultObservation(
    matchId: string,
    providerMatchId: string,
    observation: ProviderResultObservation,
    serverNow: Date,
  ): Promise<void> {
    await this.repo.providerSnapshots?.insert({
      schema_version: SCHEMA_VERSION,
      snapshot_id: newUuid(),
      provider: observation.provider,
      entity_type: "match",
      entity_id: matchId,
      provider_entity_id: providerMatchId,
      event_type: "result_observed",
      payload: { provider_result_observation: observation },
      created_at: serverNow,
    });
  }

  /**
   * 采纳权威赛果后关闭遗留的 RESULT_PENDING 异常。
   *
   * 只传 `open: false` 而不带 `resolve` 时 `persistAnomalyInTransaction` 会走
   * "unchanged" 分支（anomaly-persistence.ts:77），异常永远不会被关闭；这里必须
   * 显式给出 resolve，否则每次等待都会留下一条永远 open 的非阻塞异常。
   */
  private async resolveResultAdoptionAnomaly(matchId: string, serverNow: Date): Promise<void> {
    await this.repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(tx, matchId, AnomalyType.ProviderResultPending, {
        open: false,
        blocking: false,
        resolve: { resolution: "provider_result_adopted", resolvedAt: serverNow },
      }, {}, serverNow);
    });
  }

  /** 打开/更新一条 wait/conflict 类异常。关闭异常请走 resolveResultAdoptionAnomaly。 */
  private async persistResultAdoptionAnomaly(
    matchId: string,
    type: AnomalyType,
    blocking: boolean,
    details: Record<string, unknown>,
    serverNow: Date,
  ): Promise<void> {
    await this.repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(tx, matchId, type, { open: true, blocking }, details, serverNow);
    });
  }
}

function toResultObservation(fixture: NormalizedFixture, provider: Provider, observedAt: Date): ProviderResultObservation {
  const status = fixture.status.kind === "finished" ? "finished"
    : fixture.status.kind === "live" ? "live"
    : fixture.status.kind === "unexpected" || fixture.status.kind === "missing" ? "unknown" : "other";
  return {
    provider,
    status,
    score: fixture.fulltime,
    raw_status: fixture.rawStatus,
    observed_at: observedAt,
  };
}

function parseProviderResultObservation(value: unknown): ProviderResultObservation | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Partial<ProviderResultObservation>;
  if (typeof entry.provider !== "string" || typeof entry.status !== "string") return null;
  const observedAt = entry.observed_at instanceof Date
    ? entry.observed_at
    : typeof entry.observed_at === "string"
      ? new Date(entry.observed_at)
      : null;
  if (observedAt === null || !Number.isFinite(observedAt.getTime())) return null;
  return {
    provider: entry.provider,
    status: entry.status,
    score: entry.score ?? null,
    raw_status: entry.raw_status ?? null,
    observed_at: observedAt,
  };
}
