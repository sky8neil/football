import {
  AnomalyStatus,
  AnomalyType,
  MatchStatus,
  SCHEMA_VERSION,
  SettlementStatus,
} from "../domain/enums.js";
import { findSupportedLeagueById } from "../domain/config.js";
import { internalError, notFoundError } from "../domain/errors.js";
import { newUuid } from "../domain/ids.js";
import { decidePredictionClosedAt } from "../domain/prediction-deadline.js";
import { validateMatchTransition } from "../domain/match-state-machine.js";
import { shouldVoidOnCancel, validateSettlementTransition } from "../domain/settlement-state-machine.js";
import {
  isManualControlActive,
  providerObservedFromFixture,
  recordProviderLastObserved,
} from "./manual-match-control.js";
import { computePredictionDeadline } from "../domain/time.js";
import { advanceLiveState, derivePeriodStartedAt, isLiveKickoffAllowed, shouldReplacePeriodStartedAt } from "./live-minute.js";
import type { Match, ProviderSnapshot, TeamProviderMapping } from "../domain/types.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import {
  resolveProviderRoundId,
  type NormalizedFixture,
} from "../provider/fixture-mapper.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { CanonicalGroupMoved } from "./canonical-lock.js";
import { activeCollectedRepository, repositoryTransactionQuery, scheduleAfterCollectedCommit } from "./collected-apply.js";
import { transitionMatchSettlementStatus } from "./first-settlement-service.js";
import { computeNextPollAt, isExtraOrPenaltyLivePhase } from "./match-poll-scheduler.js";
import { assertValidServerNow } from "./period-finalize.js";
import { planActualStartFields, type ActualStartOps, type ActualStartPlan } from "./actual-start-gate.js";
import { getActualStartRuntime, processSpecificKickoffFollowupJob } from "./actual-start-ops.js";

function shouldClearLiveState(match: Match): boolean {
  return (match.live_home_score ?? null) !== null ||
    (match.live_away_score ?? null) !== null ||
    (match.live_score_updated_at ?? null) !== null ||
    (match.period_started_at ?? null) !== null;
}

const LIVE_STATE_CLEAR_FIELDS: Partial<Match> = {
  live_home_score: null,
  live_away_score: null,
  live_score_updated_at: null,
  period_started_at: null,
  live_phase: null,
};

export type ProviderStatusSyncOutcome =
  | {
      kind: "applied" | "unchanged";
      match_id: string;
      match_status:
        | typeof MatchStatus.Scheduled
        | typeof MatchStatus.Live
        | typeof MatchStatus.Postponed
        | typeof MatchStatus.Cancelled
        | typeof MatchStatus.Abandoned;
      /** 与 ProviderFixtureIgnored 对齐：终态保护下忽略过期 Provider 状态。 */
      ignored?: true;
    }
  | {
      kind: "conflict";
      match_id: string;
      match_status: Match["match_status"];
      anomaly_type:
        | typeof AnomalyType.ProviderStateConflict
        | typeof AnomalyType.KickoffChangeAfterAnchor;
    }
  | {
      kind: "failed";
      match_id: string;
      match_status: Match["match_status"];
      anomaly_types: [typeof AnomalyType.ProviderDataInvalid];
    };

/** 终态比赛开球超过该窗口后，Provider 仍返回 scheduled 视为上游陈旧脏数据。 */
const STALE_TERMINAL_CONFLICT_MS = 30 * 24 * 60 * 60 * 1000;

export type ProviderTeamChangeOutcome =
  | {
      kind: "applied" | "unchanged";
      match_id: string;
      home_team_id: string;
      away_team_id: string;
    }
  | {
      kind: "conflict";
      match_id: string;
      match_status: Match["match_status"];
      anomaly_type: typeof AnomalyType.TeamChangeAfterPrediction;
    };

function requireProviderPorts(tx: UnitOfWork): asserts tx is UnitOfWork & {
  matchProviderMappings: NonNullable<UnitOfWork["matchProviderMappings"]>;
  providerSnapshots: NonNullable<UnitOfWork["providerSnapshots"]>;
  anomalies: NonNullable<UnitOfWork["anomalies"]>;
} {
  if (
    tx.matchProviderMappings === undefined ||
    tx.providerSnapshots === undefined ||
    tx.anomalies === undefined
  ) {
    throw internalError("Provider 状态同步缺少 mapping/snapshot/anomaly repository port");
  }
}

function requireTeamChangePorts(tx: UnitOfWork): asserts tx is UnitOfWork & {
  matchProviderMappings: NonNullable<UnitOfWork["matchProviderMappings"]>;
  teamProviderMappings: NonNullable<UnitOfWork["teamProviderMappings"]>;
  teams: NonNullable<UnitOfWork["teams"]>;
  predictions: NonNullable<UnitOfWork["predictions"]>;
  providerSnapshots: NonNullable<UnitOfWork["providerSnapshots"]>;
  anomalies: NonNullable<UnitOfWork["anomalies"]>;
} {
  requireProviderPorts(tx);
  if (
    tx.teamProviderMappings === undefined ||
    tx.teams === undefined
  ) {
    throw internalError("Provider 球队变更同步缺少 team mapping/teams repository port");
  }
}

function teamChangeDetails(
  fixture: NormalizedFixture,
  match: Match,
  hasPrediction: boolean,
  homeTeamId: string,
  awayTeamId: string,
): Record<string, unknown> {
  return {
    provider_match_id: fixture.providerMatchId,
    provider_home_team_id: fixture.homeTeamProviderId,
    provider_away_team_id: fixture.awayTeamProviderId,
    current_home_team_id: match.home_team_id,
    current_away_team_id: match.away_team_id,
    mapped_home_team_id: homeTeamId,
    mapped_away_team_id: awayTeamId,
    current_match_status: match.match_status,
    has_prediction: hasPrediction,
  };
}

async function saveSnapshot(
  tx: UnitOfWork,
  matchId: string,
  fixture: NormalizedFixture,
  eventType: ProviderSnapshot["event_type"],
  payload: Record<string, unknown>,
  serverNow: Date,
): Promise<void> {
  await tx.providerSnapshots!.insert({
    schema_version: SCHEMA_VERSION,
    snapshot_id: newUuid(),
    provider: fixture.provider ?? "api_football",
    entity_type: "match",
    entity_id: matchId,
    provider_entity_id: fixture.providerMatchId,
    event_type: eventType,
    payload,
    created_at: serverNow,
  });
}

function conflictDetails(fixture: NormalizedFixture, match: Match): Record<string, unknown> {
  return {
    provider_match_id: fixture.providerMatchId,
    provider_status: fixture.rawStatus,
    current_match_status: match.match_status,
  };
}

function kickoffConflictDetails(
  fixture: NormalizedFixture,
  match: Match,
): Record<string, unknown> {
  return {
    ...conflictDetails(fixture, match),
    current_kickoff_at: match.kickoff_at.toISOString(),
    provider_kickoff_at: fixture.kickoffAt?.toISOString() ?? null,
  };
}

/**
 * 第 5.3 节：创建后 round_id immutable；Provider 后续 round 与内部值冲突时
 * 记录 PROVIDER_DATA_INVALID anomaly 与冲突快照，不覆盖 round_id。
 */
async function recordImmutableRoundConflict(
  tx: UnitOfWork,
  match: Match,
  fixture: NormalizedFixture,
  payload: Record<string, unknown>,
  serverNow: Date,
): Promise<void> {
  const league = findSupportedLeagueById(match.league_id);
  if (league === undefined) {
    return;
  }
  const providerRoundId = fixture.round === null
    ? null
    : resolveProviderRoundId(league, fixture.round);
  if (providerRoundId === null || providerRoundId === match.round_id) {
    return;
  }
  await saveSnapshot(
    tx,
    match.match_id,
    fixture,
    "provider_conflict",
    payload,
    serverNow,
  );
  await persistAnomalyInTransaction(
    tx,
    match.match_id,
    AnomalyType.ProviderDataInvalid,
    { open: true, blocking: false },
    {
      ...conflictDetails(fixture, match),
      field: "round_id",
      current_round_id: match.round_id,
      provider_round_id: providerRoundId,
      provider_round: fixture.round,
    },
    serverNow,
  );
}

/**
 * 事务内锁定并解析最新有效场次，避免与管理员手动控制并发时用旧快照覆写。
 */
async function lockEffectiveMatchGroupForUpdate(
  tx: UnitOfWork,
  matchId: string,
): Promise<{ match: Match; related: Match[] } | null> {
  if (tx.matches.lockByCanonicalMatchId === undefined) throw internalError("缺少 canonical 比赛锁");
  const lockCanonical = tx.matches.lockByCanonicalMatchId;
  const findByIdForUpdate = tx.matches.findByIdForUpdate ?? tx.matches.findById;

  let initial = await tx.matches.findById(matchId);
  if (initial === null) initial = await findByIdForUpdate(matchId);
  if (initial === null) return null;
  const canonical = initial.canonical_match_id ?? initial.match_id;
  const locked = await lockCanonical(canonical);
  if (!locked.some((row) => row.match_id === matchId)) {
    const reread = await tx.matches.findById(matchId);
    if (reread === null) return null;
    if ((reread.canonical_match_id ?? reread.match_id) !== canonical) {
      throw new CanonicalGroupMoved();
    }
    throw internalError("比赛 canonical 归属异常");
  }

  const byId = new Map(locked.map((row) => [row.match_id, row]));
  const visited = new Set<string>();
  let currentId = matchId;
  for (let hops = 0; hops <= 3; hops += 1) {
    if (visited.has(currentId)) throw internalError("比赛取代关系存在环");
    visited.add(currentId);
    const match = byId.get(currentId) ?? await findByIdForUpdate(currentId);
    if (match === null) return null;
    if (match.superseded_by === null) {
      const related = locked.length > 0 ? locked : [match];
      return { match, related };
    }
    if (hops === 3) throw internalError("比赛取代关系超过三跳");
    currentId = match.superseded_by;
  }
  throw internalError("比赛取代关系异常");
}

async function lockEffectiveMatchForUpdate(
  tx: UnitOfWork,
  matchId: string,
): Promise<Match | null> {
  const locked = await lockEffectiveMatchGroupForUpdate(tx, matchId);
  return locked?.match ?? null;
}


function matchFieldsForPlan(plan: ActualStartPlan, _hasOps: boolean): Partial<Match> {
  if (plan.kind === "clear" || plan.kind === "pending" || plan.kind === "needs_7b") return {};
  return {};
}

/** 只做 7B 判定。受影响预测不在本事务里改预测表，提交后再走 confirmKickoff。 */
async function loadActualStartPlan(
  tx: UnitOfWork,
  match: Match,
  fixture: NormalizedFixture,
  serverNow: Date,
): Promise<ActualStartPlan> {
  if (fixture.actualStartEvidence == null) return { kind: "none", fields: {} };
  const canonicalId = match.canonical_match_id ?? match.match_id;
  const predictions = await tx.predictions.findByCanonicalMatch(canonicalId);
  const plan = planActualStartFields(
    match,
    fixture.actualStartEvidence,
    serverNow,
    {
      source: fixture.provider ?? fixture.actualStartEvidence.source,
      event_id: fixture.providerMatchId,
    },
    predictions,
  );
  if (plan.kind === "pending") {
    await persistAnomalyInTransaction(
      tx,
      match.match_id,
      AnomalyType.ProviderDataInvalid,
      { open: true, blocking: true },
      { field: "actual_start", reason: plan.reason, provider: fixture.provider ?? null },
      serverNow,
    );
  }
  return plan;
}

type ManualStatusOutcome =
  | {
      kind: "unchanged";
      match_id: string;
      match_status: Exclude<Match["match_status"], "finished">;
    }
  | null;

/**
 * 手动控制隔离：manual 模式下上游状态同步只刷新只读观测快照，
 * 跳过状态机校验、开球时间修改与阻塞冲突异常创建。
 */
async function isolateManualStatusObservation(
  tx: UnitOfWork,
  match: Match,
  fixture: NormalizedFixture,
  serverNow: Date,
): Promise<ManualStatusOutcome> {
  if (!isManualControlActive(match)) {
    return null;
  }
  await recordProviderLastObserved(
    tx.matches,
    match.match_id,
    providerObservedFromFixture(fixture, serverNow),
  );
  return {
    kind: "unchanged",
    match_id: match.match_id,
    match_status: match.match_status as Exclude<Match["match_status"], "finished">,
  };
}

/** 应用 mapper 已验证的 Provider 状态；不连接真实 Provider，也不启动结算。 */
export class ProviderStatusSyncService {
  constructor(
    private readonly rootRepo: AppRepository,
    private readonly actualStartOps?: ActualStartOps,
  ) {}

  private get repo(): AppRepository {
    return activeCollectedRepository(this.rootRepo);
  }

  private async withCanonicalTransaction<T>(fn: (tx: UnitOfWork) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.repo.withTransaction(fn);
      } catch (error) {
        if (error instanceof CanonicalGroupMoved && attempt < 2) continue;
        throw error;
      }
    }
    throw internalError("比赛 canonical 归属异常");
  }

  private async finishActualStartPlan(
    plan: ActualStartPlan | null,
    fixture: NormalizedFixture,
    serverNow: Date,
    matchId: string,
  ): Promise<void> {
    if (plan === null || this.actualStartOps === undefined) return;
    if (plan.kind === "pending") {
      await this.actualStartOps.alertPending({
        match_id: matchId,
        reason: plan.reason,
        provider: fixture.provider ?? null,
        now: serverNow,
      });
      return;
    }
    if (plan.kind === "clear") {
      const evidence = fixture.actualStartEvidence;
      await this.actualStartOps.runFullCancel({
        match_id: matchId,
        actual_start_at: plan.fields.actual_kickoff_at,
        timezone: "UTC",
        source: fixture.provider ?? evidence?.source ?? "provider",
        evidence_ref: evidence?.payload_digest ?? evidence?.field ?? "actual_start",
        reason: "early_actual_start",
        operator: "system",
        expected_version: Math.max(0, plan.fields.evidence_version - 1),
        now: serverNow,
      });
      return;
    }
    if (plan.kind !== "needs_7b") return;
    await this.actualStartOps.runFullCancel({
      match_id: matchId,
      actual_start_at: plan.actual_start_at,
      timezone: plan.timezone,
      source: plan.source,
      evidence_ref: plan.evidence_ref,
      reason: plan.reason,
      operator: "system",
      expected_version: plan.expected_version,
      now: serverNow,
    });
  }

  private async prepareActualStartInTx(
    tx: UnitOfWork,
    match: Match,
    related: readonly Match[],
    plan: ActualStartPlan,
    fixture: NormalizedFixture,
    serverNow: Date,
  ): Promise<{ fields: Partial<Match>; postCommit: (() => Promise<void>) | null }> {
    if (this.actualStartOps === undefined || (plan.kind !== "clear" && plan.kind !== "needs_7b" && plan.kind !== "pending")) {
      return { fields: {}, postCommit: null };
    }
    if (plan.kind === "pending") {
      return {
        fields: matchFieldsForPlan(plan, true),
        postCommit: () => this.finishActualStartPlan(plan, fixture, serverNow, match.match_id),
      };
    }
    const runtime = getActualStartRuntime(this.actualStartOps);
    const txQuery = repositoryTransactionQuery(tx);
    if (runtime === undefined || txQuery === null) {
      return {
        fields: matchFieldsForPlan(plan, true),
        postCommit: () => this.finishActualStartPlan(plan, fixture, serverNow, match.match_id),
      };
    }
    const actualStartAt = plan.kind === "clear" ? plan.fields.actual_kickoff_at : plan.actual_start_at;
    const expectedVersion = plan.kind === "clear" ? Math.max(0, plan.fields.evidence_version - 1) : plan.expected_version;
    const nextVersion = plan.kind === "clear" ? plan.fields.evidence_version : plan.expected_version + 1;
    const source = plan.kind === "clear" ? (fixture.provider ?? fixture.actualStartEvidence?.source ?? "provider") : plan.source;
    const evidenceRef = plan.kind === "clear" ? (fixture.actualStartEvidence?.payload_digest ?? fixture.actualStartEvidence?.field ?? "actual_start") : plan.evidence_ref;
    const timezone = plan.kind === "clear" ? "UTC" : plan.timezone;
    const reason = plan.kind === "clear" ? "early_actual_start" : plan.reason;
    const canonical = match.canonical_match_id ?? match.match_id;
    const rows = related.length > 0 ? related : [match];
    if (
      actualStartAt.getTime() > serverNow.getTime() ||
      rows.some((row) => (row.evidence_version ?? 0) !== expectedVersion)
    ) {
      return { fields: {}, postCommit: null };
    }
    const headerFields: Partial<Match> = {
      actual_kickoff_at: actualStartAt,
      evidence_version: nextVersion,
      eligibility_state: "applying",
    };
    for (const sibling of rows) {
      if (sibling.match_id === match.match_id) continue;
      await tx.matches.update({
        ...sibling,
        ...headerFields,
        prediction_closed_at: sibling.prediction_closed_at ?? serverNow,
        updated_at: serverNow,
      });
    }
    await runtime.store.recordKickoffHeaderAndFollowupInTx(txQuery, {
      canonical_match_id: canonical,
      evidence_version: nextVersion,
      match_id: match.match_id,
      actual_start_at: actualStartAt,
      timezone,
      source,
      evidence_ref: evidenceRef,
      reason,
      operator: "system",
      now: serverNow,
    });
    return {
      fields: headerFields,
      postCommit: async () => {
        await processSpecificKickoffFollowupJob(runtime, canonical, nextVersion, serverNow);
      },
    };
  }

  async applyScheduledFixture(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
  ): Promise<ProviderStatusSyncOutcome> {
    assertValidServerNow(serverNow);
    const actualBox: { postCommit: (() => Promise<void>) | null } = { postCommit: null };
    const outcome: ProviderStatusSyncOutcome = await this.withCanonicalTransaction(async (tx) => {
      actualBox.postCommit = null;
      requireProviderPorts(tx);
      if (fixture.status.kind !== MatchStatus.Scheduled) {
        throw internalError("Provider 状态同步只接受 mapper 已验证的 scheduled 状态");
      }

      const mapping = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? "api_football",
        fixture.providerMatchId,
      );
      if (mapping === null) {
        throw notFoundError("MATCH");
      }
      const lockedGroup = await lockEffectiveMatchGroupForUpdate(tx, mapping.match_id);
      if (lockedGroup === null) {
        throw internalError("Provider match mapping 指向不存在的 match");
      }
      const { match, related } = lockedGroup;

      const manualOutcome = await isolateManualStatusObservation(tx, match, fixture, serverNow);
      if (manualOutcome !== null) {
        return manualOutcome;
      }

      await recordImmutableRoundConflict(tx, match, fixture, payload, serverNow);

      if (fixture.kickoffAt === null || !Number.isFinite(fixture.kickoffAt.getTime())) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_error",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderDataInvalid,
          { open: true, blocking: false },
          {
            ...conflictDetails(fixture, match),
            field: "kickoff",
          },
          serverNow,
        );
        return {
          kind: "failed",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_types: [AnomalyType.ProviderDataInvalid],
        };
      }

      const sameStatus = match.match_status === MatchStatus.Scheduled;
      if (!sameStatus && !validateMatchTransition(match.match_status, MatchStatus.Scheduled)) {
        if (
          match.match_status === MatchStatus.Cancelled &&
          serverNow.getTime() - match.kickoff_at.getTime() > STALE_TERMINAL_CONFLICT_MS
        ) {
          const existing = await tx.anomalies.findByKey(
            `${match.match_id}:${AnomalyType.ProviderStateConflict}`,
          );
          if (existing === null || existing.status !== AnomalyStatus.Open) {
            await saveSnapshot(
              tx,
              match.match_id,
              fixture,
              "provider_conflict",
              payload,
              serverNow,
            );
          }
          await persistAnomalyInTransaction(
            tx,
            match.match_id,
            AnomalyType.ProviderStateConflict,
            { open: true, blocking: false },
            {
              ...conflictDetails(fixture, match),
              reason: "stale_terminal_conflict",
            },
            serverNow,
          );
          return {
            kind: "unchanged",
            match_id: match.match_id,
            match_status: match.match_status,
            ignored: true,
          };
        }
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderStateConflict,
          { open: true, blocking: true },
          conflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.ProviderStateConflict,
        };
      }

      const kickoffChanged = fixture.kickoffAt.getTime() !== match.kickoff_at.getTime();
      if (match.period_anchor_at !== null && kickoffChanged) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.KickoffChangeAfterAnchor,
          { open: true, blocking: true },
          kickoffConflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.KickoffChangeAfterAnchor,
        };
      }

      const closedAtBeforeSchedule =
        decidePredictionClosedAt(
          {
            prediction_closed_at: match.prediction_closed_at,
            prediction_deadline_at: match.prediction_deadline_at,
            match_status: match.match_status,
          },
          MatchStatus.Scheduled,
          serverNow,
        ) ?? match.prediction_closed_at;
      const nextDeadline =
        closedAtBeforeSchedule === null
          ? computePredictionDeadline(fixture.kickoffAt, fixture.kickoffConfirmed)
          : match.prediction_deadline_at;
      const nextClosedAt =
        closedAtBeforeSchedule ??
        (nextDeadline !== null && serverNow.getTime() >= nextDeadline.getTime()
          ? nextDeadline
          : null);
      const deadlineChanged =
        nextDeadline?.getTime() !== match.prediction_deadline_at?.getTime();
      const confirmedChanged = fixture.kickoffConfirmed !== match.kickoff_confirmed;
      const pollChange = kickoffChanged || (!sameStatus && match.next_poll_at == null)
        ? computeNextPollAt(
            {
              ...match,
              kickoff_at: fixture.kickoffAt,
              match_status: MatchStatus.Scheduled,
              live_phase: null,
            },
            null,
            serverNow,
          )
        : null;
      const nextPollAt = pollChange !== null && "next_poll_at" in pollChange
        ? pollChange.next_poll_at
        : (match.next_poll_at ?? null);
      const nextPollChanged = nextPollAt?.getTime() !== match.next_poll_at?.getTime();
      const actualPlan = await loadActualStartPlan(tx, match, fixture, serverNow);
      const preparedActual = await this.prepareActualStartInTx(tx, match, related, actualPlan, fixture, serverNow);
      actualBox.postCommit = preparedActual.postCommit;
      const actualFields = preparedActual.fields;
      const effectiveNextClosedAt =
        Object.keys(actualFields).length > 0 && actualFields.eligibility_state === "applying"
          ? (nextClosedAt ?? serverNow)
          : nextClosedAt;
      const changed =
        !sameStatus ||
        kickoffChanged ||
        confirmedChanged ||
        deadlineChanged ||
        effectiveNextClosedAt?.getTime() !== match.prediction_closed_at?.getTime() ||
        nextPollChanged ||
        Object.keys(actualFields).length > 0;

      if (!changed) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          match_status: MatchStatus.Scheduled,
        };
      }

      await tx.matches.update({
        ...match,
        match_status: MatchStatus.Scheduled,
        kickoff_at: fixture.kickoffAt,
        kickoff_confirmed: fixture.kickoffConfirmed,
        prediction_deadline_at: nextDeadline,
        prediction_closed_at: effectiveNextClosedAt,
        next_poll_at: nextPollAt,
        ...(match.match_status === MatchStatus.Live ? { live_observed_since: null } : {}),
        ...actualFields,
        updated_at: serverNow,
      });
      if (kickoffChanged) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "kickoff_changed",
          payload,
          serverNow,
        );
      }
      if (!sameStatus) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "status_changed",
          payload,
          serverNow,
        );
      }
      return {
        kind: "applied",
        match_id: match.match_id,
        match_status: MatchStatus.Scheduled,
      };
    });
    if (actualBox.postCommit !== null) {
      await scheduleAfterCollectedCommit(actualBox.postCommit);
    }
    return outcome;
  }

  async applyTeamChange(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
    /** RP11：调用方已解析出的球队映射，避免同一批次内重复查询。 */
    preloaded?: {
      homeMapping: TeamProviderMapping;
      awayMapping: TeamProviderMapping;
    } | null,
  ): Promise<ProviderTeamChangeOutcome> {
    assertValidServerNow(serverNow);
    return this.withCanonicalTransaction(async (tx) => {
      requireTeamChangePorts(tx);

      const matchMapping = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? "api_football",
        fixture.providerMatchId,
      );
      if (matchMapping === null) {
        throw notFoundError("MATCH");
      }
      const match = await lockEffectiveMatchForUpdate(tx, matchMapping.match_id);
      if (match === null) {
        throw internalError("Provider match mapping 指向不存在的 match");
      }

      if (isManualControlActive(match)) {
        await recordProviderLastObserved(
          tx.matches,
          match.match_id,
          providerObservedFromFixture(fixture, serverNow),
        );
        return {
          kind: "unchanged",
          match_id: match.match_id,
          home_team_id: match.home_team_id,
          away_team_id: match.away_team_id,
        };
      }

      await recordImmutableRoundConflict(tx, match, fixture, payload, serverNow);

      const [homeMapping, awayMapping] = preloaded
        ? [preloaded.homeMapping, preloaded.awayMapping]
        : await Promise.all([
        tx.teamProviderMappings.findByProviderAndExternalId(
          fixture.provider ?? "api_football",
          fixture.homeTeamProviderId,
        ),
        tx.teamProviderMappings.findByProviderAndExternalId(
          fixture.provider ?? "api_football",
          fixture.awayTeamProviderId,
        ),
      ]);
      if (homeMapping === null || awayMapping === null) {
        throw internalError("Provider team mapping 缺失，拒绝更新比赛主客队");
      }
      const [homeTeam, awayTeam] = await Promise.all([
        tx.teams.findById(homeMapping.team_id),
        tx.teams.findById(awayMapping.team_id),
      ]);
      if (homeTeam === null || awayTeam === null) {
        throw internalError("Provider team mapping 指向不存在的 team");
      }

      const changed =
        match.home_team_id !== homeMapping.team_id ||
        match.away_team_id !== awayMapping.team_id;
      if (!changed) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          home_team_id: match.home_team_id,
          away_team_id: match.away_team_id,
        };
      }

      const hasPrediction =
        (await tx.predictions.findByCanonicalMatch(match.canonical_match_id ?? match.match_id)).length > 0;
      const providerHasStarted = fixture.status.kind !== MatchStatus.Scheduled;
      if (hasPrediction || match.match_status !== MatchStatus.Scheduled || providerHasStarted) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.TeamChangeAfterPrediction,
          { open: true, blocking: true },
          teamChangeDetails(
            fixture,
            match,
            hasPrediction,
            homeMapping.team_id,
            awayMapping.team_id,
          ),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.TeamChangeAfterPrediction,
        };
      }

      await tx.matches.update({
        ...match,
        home_team_id: homeMapping.team_id,
        away_team_id: awayMapping.team_id,
        updated_at: serverNow,
      });
      return {
        kind: "applied",
        match_id: match.match_id,
        home_team_id: homeMapping.team_id,
        away_team_id: awayMapping.team_id,
      };
    });
  }

  async applyPostponedFixture(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
  ): Promise<ProviderStatusSyncOutcome> {
    assertValidServerNow(serverNow);
    return this.withCanonicalTransaction(async (tx) => {
      requireProviderPorts(tx);
      if (fixture.status.kind !== MatchStatus.Postponed) {
        throw internalError("Provider 状态同步只接受 mapper 已验证的 postponed 状态");
      }

      const mapping = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? "api_football",
        fixture.providerMatchId,
      );
      if (mapping === null) {
        throw notFoundError("MATCH");
      }
      const match = await lockEffectiveMatchForUpdate(tx, mapping.match_id);
      if (match === null) {
        throw internalError("Provider match mapping 指向不存在的 match");
      }

      const manualOutcome = await isolateManualStatusObservation(tx, match, fixture, serverNow);
      if (manualOutcome !== null) {
        return manualOutcome;
      }

      await recordImmutableRoundConflict(tx, match, fixture, payload, serverNow);

      if (fixture.kickoffAt === null || !Number.isFinite(fixture.kickoffAt.getTime())) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_error",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderDataInvalid,
          { open: true, blocking: false },
          {
            ...conflictDetails(fixture, match),
            field: "kickoff",
          },
          serverNow,
        );
        return {
          kind: "failed",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_types: [AnomalyType.ProviderDataInvalid],
        };
      }

      const sameStatus = match.match_status === MatchStatus.Postponed;
      if (!sameStatus && !validateMatchTransition(match.match_status, MatchStatus.Postponed)) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderStateConflict,
          { open: true, blocking: true },
          conflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.ProviderStateConflict,
        };
      }

      const kickoffChanged = fixture.kickoffAt.getTime() !== match.kickoff_at.getTime();
      if (match.period_anchor_at !== null && kickoffChanged) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.KickoffChangeAfterAnchor,
          { open: true, blocking: true },
          kickoffConflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.KickoffChangeAfterAnchor,
        };
      }

      const closedAtBeforePostponement = decidePredictionClosedAt(
        {
          prediction_closed_at: match.prediction_closed_at,
          prediction_deadline_at: match.prediction_deadline_at,
          match_status: match.match_status,
        },
        MatchStatus.Postponed,
        serverNow,
      );
      const nextPredictionClosedAt =
        closedAtBeforePostponement ?? match.prediction_closed_at;
      const nextKickoffAt = kickoffChanged ? fixture.kickoffAt : match.kickoff_at;
      const nextDeadline =
        nextPredictionClosedAt === null
          ? computePredictionDeadline(nextKickoffAt, fixture.kickoffConfirmed)
          : match.prediction_deadline_at;
      const confirmedChanged = fixture.kickoffConfirmed !== match.kickoff_confirmed;
      const nextPollChanged = match.next_poll_at != null;
      const liveStateChanged = shouldClearLiveState(match);
      const changed =
        !sameStatus ||
        kickoffChanged ||
        confirmedChanged ||
        nextPollChanged ||
        liveStateChanged ||
        nextDeadline?.getTime() !== match.prediction_deadline_at?.getTime() ||
        nextPredictionClosedAt?.getTime() !== match.prediction_closed_at?.getTime();

      if (!changed) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          match_status: MatchStatus.Postponed,
        };
      }

      await tx.matches.update({
        ...match,
        match_status: MatchStatus.Postponed,
        kickoff_at: nextKickoffAt,
        kickoff_confirmed: fixture.kickoffConfirmed,
        prediction_deadline_at: nextDeadline,
        prediction_closed_at: nextPredictionClosedAt,
        next_poll_at: null,
        ...LIVE_STATE_CLEAR_FIELDS,
        updated_at: serverNow,
      });
      if (kickoffChanged) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "kickoff_changed",
          payload,
          serverNow,
        );
      }
      if (!sameStatus) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "status_changed",
          payload,
          serverNow,
        );
      }
      return {
        kind: "applied",
        match_id: match.match_id,
        match_status: MatchStatus.Postponed,
      };
    });
  }

  async applyLiveFixture(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
    options?: { enforce_kickoff_gate?: boolean },
  ): Promise<ProviderStatusSyncOutcome> {
    assertValidServerNow(serverNow);
    const actualBox: { postCommit: (() => Promise<void>) | null } = { postCommit: null };
    const outcome: ProviderStatusSyncOutcome = await this.withCanonicalTransaction(async (tx) => {
      actualBox.postCommit = null;
      requireProviderPorts(tx);
      if (fixture.status.kind !== MatchStatus.Live) {
        throw internalError("Provider 状态同步只接受 mapper 已验证的 live 状态");
      }

      const mapping = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? "api_football",
        fixture.providerMatchId,
      );
      if (mapping === null) {
        throw notFoundError("MATCH");
      }
      const lockedGroup = await lockEffectiveMatchGroupForUpdate(tx, mapping.match_id);
      if (lockedGroup === null) {
        throw internalError("Provider match mapping 指向不存在的 match");
      }
      const { match, related } = lockedGroup;

      const manualOutcome = await isolateManualStatusObservation(tx, match, fixture, serverNow);
      if (manualOutcome !== null) {
        return manualOutcome;
      }

      const sameStatus = match.match_status === MatchStatus.Live;

      // 5dollar/BSD 会提前 10~13 分钟报 in_play：开球前 2 分钟之外严格拦截
      // scheduled/postponed → live，避免提前封盘与“已开赛”假展示。
      // 其余来源（api_football 等）的历史/回放 fixture 不按真实时钟走，保持原语义。
      const kickoffGatedProvider = options?.enforce_kickoff_gate !== false &&
        (fixture.provider === "5dollar" || fixture.provider === "bsd");
      if (
        !sameStatus &&
        kickoffGatedProvider &&
        (match.match_status === MatchStatus.Scheduled || match.match_status === MatchStatus.Postponed) &&
        !isLiveKickoffAllowed(match.kickoff_at, serverNow)
      ) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "status_changed",
          { ...payload, ignored_reason: "live_before_kickoff" },
          serverNow,
        );
        return {
          kind: "unchanged",
          match_id: match.match_id,
          match_status: match.match_status,
          ignored: true,
        };
      }

      await recordImmutableRoundConflict(tx, match, fixture, payload, serverNow);

      if (!sameStatus && !validateMatchTransition(match.match_status, MatchStatus.Live)) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderStateConflict,
          { open: true, blocking: true },
          conflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.ProviderStateConflict,
        };
      }

      const kickoffChanged =
        fixture.kickoffAt !== null &&
        fixture.kickoffAt.getTime() !== match.kickoff_at.getTime();
      if (match.period_anchor_at !== null && kickoffChanged) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.KickoffChangeAfterAnchor,
          { open: true, blocking: true },
          kickoffConflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.KickoffChangeAfterAnchor,
        };
      }

      const livePlan = await loadActualStartPlan(tx, match, fixture, serverNow);
      const preparedActual = await this.prepareActualStartInTx(tx, match, related, livePlan, fixture, serverNow);
      actualBox.postCommit = preparedActual.postCommit;
      const liveActualFields = preparedActual.fields;

      const predictionClosedAt = decidePredictionClosedAt(
        {
          prediction_closed_at: match.prediction_closed_at,
          prediction_deadline_at: match.prediction_deadline_at,
          match_status: match.match_status,
        },
        MatchStatus.Live,
        serverNow,
      );
      const nextPredictionClosedAt = predictionClosedAt ?? match.prediction_closed_at;
      const canUpdateKickoff =
        match.period_anchor_at === null &&
        (match.match_status === MatchStatus.Scheduled ||
          match.match_status === MatchStatus.Postponed) &&
        fixture.kickoffAt !== null;
      const nextKickoffAt = canUpdateKickoff && fixture.kickoffAt !== null
        ? fixture.kickoffAt
        : match.kickoff_at;
      const nextKickoffConfirmed = fixture.kickoffConfirmed;
      const nextPredictionDeadlineAt =
        match.prediction_closed_at === null
          ? computePredictionDeadline(nextKickoffAt, nextKickoffConfirmed)
          : match.prediction_deadline_at;
      const nextPeriodAnchorAt = match.period_anchor_at ?? nextKickoffAt;
      const proposedLivePhase = fixture.livePhase === undefined ? (match.live_phase ?? null) : fixture.livePhase;
      const proposedDisplayMinute = fixture.displayMinute === undefined ? (match.display_minute ?? null) : fixture.displayMinute;
      const advanced = advanceLiveState(
        match.live_phase ?? null,
        match.display_minute ?? null,
        proposedLivePhase,
        proposedDisplayMinute,
      );
      const nextLivePhase = advanced.live_phase;
      const nextDisplayMinute = advanced.display_minute;
      const displayRejected =
        advanced.live_phase !== proposedLivePhase ||
        advanced.display_minute !== proposedDisplayMinute;
      const nextStoppageTime = displayRejected
        ? (match.stoppage_time ?? null)
        : fixture.stoppageTime === undefined
          ? (match.stoppage_time ?? null)
          : fixture.stoppageTime;
      const nextLiveHomeScore = typeof fixture.liveScore?.home === "number"
        ? fixture.liveScore.home
        : (match.live_home_score ?? null);
      const nextLiveAwayScore = typeof fixture.liveScore?.away === "number"
        ? fixture.liveScore.away
        : (match.live_away_score ?? null);
      const liveScoreChanged =
        nextLiveHomeScore !== (match.live_home_score ?? null) ||
        nextLiveAwayScore !== (match.live_away_score ?? null);
      const nextPeriodStartedAt = derivePeriodStartedAt(nextLivePhase, nextDisplayMinute, serverNow);
      const periodStartedChanged = shouldReplacePeriodStartedAt(
        match.period_started_at,
        nextPeriodStartedAt,
        nextLivePhase !== (match.live_phase ?? null),
      );
      const extraOrPenaltyLive = isExtraOrPenaltyLivePhase(nextLivePhase, fixture.rawStatus);
      const nextExtraHomeScore = extraOrPenaltyLive && typeof fixture.extraScore?.home === "number"
        ? fixture.extraScore.home
        : (match.extra_home_score ?? null);
      const nextExtraAwayScore = extraOrPenaltyLive && typeof fixture.extraScore?.away === "number"
        ? fixture.extraScore.away
        : (match.extra_away_score ?? null);
      const nextPenaltyHomeScore = extraOrPenaltyLive && typeof fixture.penaltyScore?.home === "number"
        ? fixture.penaltyScore.home
        : (match.penalty_home_score ?? null);
      const nextPenaltyAwayScore = extraOrPenaltyLive && typeof fixture.penaltyScore?.away === "number"
        ? fixture.penaltyScore.away
        : (match.penalty_away_score ?? null);
      const enteringLive = match.match_status !== MatchStatus.Live;
      const nextLiveObservedSince = enteringLive && (match.live_observed_since ?? null) === null
        ? serverNow
        : (match.live_observed_since ?? null);
      const liveObservedSinceChanged = enteringLive && (match.live_observed_since ?? null) === null;
      const effectiveLiveClosedAt =
        Object.keys(liveActualFields).length > 0 && liveActualFields.eligibility_state === "applying"
          ? (nextPredictionClosedAt ?? serverNow)
          : nextPredictionClosedAt;
      const changed =
        !sameStatus ||
        liveObservedSinceChanged ||
        nextKickoffAt.getTime() !== match.kickoff_at.getTime() ||
        nextKickoffConfirmed !== match.kickoff_confirmed ||
        nextPredictionDeadlineAt?.getTime() !== match.prediction_deadline_at?.getTime() ||
        effectiveLiveClosedAt?.getTime() !== match.prediction_closed_at?.getTime() ||
        nextPeriodAnchorAt.getTime() !== match.period_anchor_at?.getTime() ||
        nextLivePhase !== (match.live_phase ?? null) ||
        nextDisplayMinute !== (match.display_minute ?? null) ||
        nextStoppageTime !== (match.stoppage_time ?? null) ||
        liveScoreChanged ||
        periodStartedChanged ||
        nextExtraHomeScore !== (match.extra_home_score ?? null) ||
        nextExtraAwayScore !== (match.extra_away_score ?? null) ||
        nextPenaltyHomeScore !== (match.penalty_home_score ?? null) ||
        nextPenaltyAwayScore !== (match.penalty_away_score ?? null) ||
        Object.keys(liveActualFields).length > 0;

      if (!changed) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          match_status: MatchStatus.Live,
        };
      }

      await tx.matches.update({
        ...match,
        match_status: MatchStatus.Live,
        kickoff_at: nextKickoffAt,
        kickoff_confirmed: nextKickoffConfirmed,
        prediction_deadline_at: nextPredictionDeadlineAt,
        prediction_closed_at: effectiveLiveClosedAt,
        period_anchor_at: nextPeriodAnchorAt,
        live_observed_since: nextLiveObservedSince,
        live_phase: nextLivePhase,
        display_minute: nextDisplayMinute,
        stoppage_time: nextStoppageTime,
        live_home_score: nextLiveHomeScore,
        live_away_score: nextLiveAwayScore,
        ...(liveScoreChanged ? { live_score_updated_at: serverNow } : {}),
        ...(periodStartedChanged && nextPeriodStartedAt !== null
          ? { period_started_at: nextPeriodStartedAt }
          : {}),
        extra_home_score: nextExtraHomeScore,
        extra_away_score: nextExtraAwayScore,
        penalty_home_score: nextPenaltyHomeScore,
        penalty_away_score: nextPenaltyAwayScore,
        ...liveActualFields,
        updated_at: serverNow,
      });
      if (!sameStatus) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "status_changed",
          payload,
          serverNow,
        );
      }
      return {
        kind: "applied",
        match_id: match.match_id,
        match_status: MatchStatus.Live,
      };
    });
    if (actualBox.postCommit !== null) {
      await scheduleAfterCollectedCommit(actualBox.postCommit);
    }
    return outcome;
  }

  async applyCancelledFixture(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
  ): Promise<ProviderStatusSyncOutcome> {
    assertValidServerNow(serverNow);
    return this.withCanonicalTransaction(async (tx) => {
      requireProviderPorts(tx);
      if (fixture.status.kind !== MatchStatus.Cancelled) {
        throw internalError("Provider 状态同步只接受 mapper 已验证的 cancelled 状态");
      }

      const mapping = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? "api_football",
        fixture.providerMatchId,
      );
      if (mapping === null) {
        throw notFoundError("MATCH");
      }
      const match = await lockEffectiveMatchForUpdate(tx, mapping.match_id);
      if (match === null) {
        throw internalError("Provider match mapping 指向不存在的 match");
      }

      const manualOutcome = await isolateManualStatusObservation(tx, match, fixture, serverNow);
      if (manualOutcome !== null) {
        return manualOutcome;
      }

      await recordImmutableRoundConflict(tx, match, fixture, payload, serverNow);

      const sameStatus = match.match_status === MatchStatus.Cancelled;
      if (
        !shouldVoidOnCancel(MatchStatus.Cancelled, match.settlement_status, match.settled_result_version) ||
        (!sameStatus && !validateMatchTransition(match.match_status, MatchStatus.Cancelled))
      ) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderStateConflict,
          { open: true, blocking: true },
          conflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.ProviderStateConflict,
        };
      }

      const nextSettlementStatus =
        match.settlement_status === SettlementStatus.Voided
          ? SettlementStatus.Voided
          : validateSettlementTransition(
                match.settlement_status,
                SettlementStatus.Voided,
              )
            ? SettlementStatus.Voided
            : null;
      if (nextSettlementStatus === null) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderStateConflict,
          { open: true, blocking: true },
          conflictDetails(fixture, match),
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.ProviderStateConflict,
        };
      }

      const nextPollChanged = match.next_poll_at != null;
      const liveStateChanged = shouldClearLiveState(match);
      const changed =
        !sameStatus || match.settlement_status !== nextSettlementStatus || nextPollChanged || liveStateChanged;
      if (!changed) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          match_status: MatchStatus.Cancelled,
        };
      }

      await tx.matches.update({
        ...match,
        match_status: MatchStatus.Cancelled,
        next_poll_at: null,
        ...LIVE_STATE_CLEAR_FIELDS,
        updated_at: serverNow,
      });
      await transitionMatchSettlementStatus(
        tx,
        match.match_id,
        nextSettlementStatus,
        serverNow,
      );
      if (!sameStatus) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "status_changed",
          payload,
          serverNow,
        );
      }
      return {
        kind: "applied",
        match_id: match.match_id,
        match_status: MatchStatus.Cancelled,
      };
    });
  }

  async applyAbandonedFixture(
    fixture: NormalizedFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
  ): Promise<ProviderStatusSyncOutcome> {
    assertValidServerNow(serverNow);
    return this.withCanonicalTransaction(async (tx) => {
      requireProviderPorts(tx);
      if (fixture.status.kind !== MatchStatus.Abandoned) {
        throw internalError("Provider 状态同步只接受 mapper 已验证的 abandoned 状态");
      }

      const mapping = await tx.matchProviderMappings.findByProviderAndExternalId(
        fixture.provider ?? "api_football",
        fixture.providerMatchId,
      );
      if (mapping === null) {
        throw notFoundError("MATCH");
      }
      const match = await lockEffectiveMatchForUpdate(tx, mapping.match_id);
      if (match === null) {
        throw internalError("Provider match mapping 指向不存在的 match");
      }

      const manualOutcome = await isolateManualStatusObservation(tx, match, fixture, serverNow);
      if (manualOutcome !== null) {
        return manualOutcome;
      }

      await recordImmutableRoundConflict(tx, match, fixture, payload, serverNow);

      const sameStatus = match.match_status === MatchStatus.Abandoned;
      const invalidTransition =
        !sameStatus && !validateMatchTransition(match.match_status, MatchStatus.Abandoned);
      // 33.5/41：同态（已 abandoned）不是状态回退，结算已离开 pending 不得开 blocking 冲突；
      // 仅真正的状态变更（!sameStatus）才校验结算门闩。
      const invalidSettlement =
        !sameStatus && match.settlement_status !== SettlementStatus.Pending;
      if (invalidTransition || invalidSettlement) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "provider_conflict",
          payload,
          serverNow,
        );
        await persistAnomalyInTransaction(
          tx,
          match.match_id,
          AnomalyType.ProviderStateConflict,
          { open: true, blocking: true },
          {
            ...conflictDetails(fixture, match),
            expected_settlement_status: SettlementStatus.Pending,
          },
          serverNow,
        );
        return {
          kind: "conflict",
          match_id: match.match_id,
          match_status: match.match_status,
          anomaly_type: AnomalyType.ProviderStateConflict,
        };
      }

      const nextPollChanged = match.next_poll_at != null;
      const liveStateChanged = shouldClearLiveState(match);
      if (sameStatus && !nextPollChanged && !liveStateChanged) {
        return {
          kind: "unchanged",
          match_id: match.match_id,
          match_status: MatchStatus.Abandoned,
        };
      }

      await tx.matches.update({
        ...match,
        match_status: MatchStatus.Abandoned,
        next_poll_at: null,
        ...LIVE_STATE_CLEAR_FIELDS,
        updated_at: serverNow,
      });
      if (!sameStatus) {
        await saveSnapshot(
          tx,
          match.match_id,
          fixture,
          "status_changed",
          payload,
          serverNow,
        );
      }
      return {
        kind: "applied",
        match_id: match.match_id,
        match_status: MatchStatus.Abandoned,
      };
    });
  }
}
