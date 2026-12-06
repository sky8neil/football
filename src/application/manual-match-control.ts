/**
 * 管理员比赛手动控制与切回自动模式（后台 Web 管理台）。
 *
 * 设计要点（docs/ADMIN_MANUAL_MATCH_CONTROL_DEV_PLAN__v1.0.md）：
 * - 手动控制不受 Provider 单向状态机约束，但禁止直接置 finished / 触碰已结算与已替代场次。
 * - manual 模式下上游同步/轮询/异常评估只读观测，不覆写业务字段、不创建阻塞告警。
 * - 切回 auto 采用「事务内切状态 + 事务外即时单场同步」，外部调用失败降级 deferred。
 */
import {
  AdminAuditAction,
  ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION,
  MatchStatus,
  SCHEMA_VERSION,
  SettlementStatus,
} from "../domain/enums.js";
import { conflictError, internalError, notFoundError, validationError } from "../domain/errors.js";
import { isValidUuid, newUuid } from "../domain/ids.js";
import { computePredictionDeadline } from "../domain/time.js";
import {
  shouldVoidOnCancel,
} from "../domain/settlement-state-machine.js";
import { assertValidServerNow } from "./period-finalize.js";
import type {
  AdminAuditLog,
  Match,
  MatchControlMode,
  MatchManualControl,
  MatchProviderLastObserved,
} from "../domain/types.js";
import type { MatchLivePhase } from "../domain/enums.js";
import type { NormalizedFixture } from "../provider/fixture-mapper.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import { AdminAuthorizationService } from "./admin.js";
import { transitionMatchSettlementStatus } from "./first-settlement-service.js";

/** 手动可设置的目标状态（finished 统一走赛果修正）。 */
export type ManualControlTargetStatus =
  | typeof MatchStatus.Scheduled
  | typeof MatchStatus.Postponed
  | typeof MatchStatus.Live
  | typeof MatchStatus.Cancelled
  | typeof MatchStatus.Abandoned;

export const MANUAL_CONTROL_TARGET_STATUSES: readonly ManualControlTargetStatus[] = [
  MatchStatus.Scheduled,
  MatchStatus.Postponed,
  MatchStatus.Live,
  MatchStatus.Cancelled,
  MatchStatus.Abandoned,
];

const MANUAL_NON_SCHEDULED_TRANSITIONAL_SETTLEMENTS: ReadonlySet<string> = new Set([
  SettlementStatus.Pending,
  SettlementStatus.Waiting,
  SettlementStatus.Failed,
]);

const MANUAL_OBSERVATION_POLL_MS = 3 * 60_000;
const KICKOFF_POLL_LEAD_MS = 3 * 60_000;

export function resolveControlMode(match: Pick<Match, "control_mode">): MatchControlMode {
  return match.control_mode === "manual" ? "manual" : "auto";
}

export function isManualControlActive(match: Pick<Match, "control_mode">): boolean {
  return resolveControlMode(match) === "manual";
}

export interface ProviderObservedValue {
  provider: string;
  match_status: MatchStatus;
  raw_status: string | null;
  kickoff_at: Date | null;
  live_phase?: MatchLivePhase | null;
  display_minute?: number | null;
  regular_home_score?: number | null;
  regular_away_score?: number | null;
  observed_at: Date;
}

type PatchableMatches = Pick<UnitOfWork["matches"], "patchFields">;

/**
 * 只写入 provider_last_observed 与 updated_at；绝不修改任何业务状态字段。
 * 返回 null（repo 不支持局部更新）时由调用方决定是否降级。
 */
export async function recordProviderLastObserved(
  matches: PatchableMatches,
  matchId: string,
  observed: ProviderObservedValue,
): Promise<MatchProviderLastObserved | null> {
  if (matches.patchFields === undefined) {
    return null;
  }
  const snapshot: MatchProviderLastObserved = {
    provider: observed.provider,
    match_status: observed.match_status,
    raw_status: observed.raw_status,
    kickoff_at: observed.kickoff_at,
    live_phase: observed.live_phase ?? null,
    display_minute: observed.display_minute ?? null,
    regular_home_score: observed.regular_home_score ?? null,
    regular_away_score: observed.regular_away_score ?? null,
    observed_at: observed.observed_at,
  };
  await matches.patchFields(matchId, {
    provider_last_observed: snapshot,
    updated_at: observed.observed_at,
  });
  return snapshot;
}

/** 从上游 fixture 构造只读观测值（供 Provider 状态同步/赛果冻结隔离复用）。 */
export function providerObservedFromFixture(
  fixture: NormalizedFixture,
  serverNow: Date,
): ProviderObservedValue {
  return {
    provider: fixture.provider ?? "api_football",
    match_status: fixture.status.kind as MatchStatus,
    raw_status: fixture.rawStatus,
    kickoff_at: fixture.kickoffAt,
    live_phase: fixture.livePhase ?? null,
    display_minute: fixture.displayMinute ?? null,
    regular_home_score: fixture.fulltime?.home ?? null,
    regular_away_score: fixture.fulltime?.away ?? null,
    observed_at: serverNow,
  };
}

export interface AdminManualControlInput {
  match_status: ManualControlTargetStatus;
  kickoff_at?: Date | null;
  kickoff_confirmed?: boolean;
  reopen_prediction?: boolean;
  reason: string;
}

export interface AdminManualControlOutcome {
  admin_id: string;
  match: Match;
  audit_id: string;
}

export interface ImmediateMatchSyncResult {
  status: "applied" | "unchanged" | "conflict" | "deferred";
  provider: string | null;
  observed_match_status: MatchStatus | null;
  message: string;
}

export type ImmediateMatchSync = (
  matchId: string,
  now: Date,
) => Promise<ImmediateMatchSyncResult>;

export interface ResumeAutoOutcome {
  admin_id: string;
  match: Match;
  audit_id: string | null;
  immediate_sync: ImmediateMatchSyncResult;
}

const IMMEDIATE_SYNC_TIMEOUT_MS = 8_000;

function assertReason(reason: unknown): asserts reason is string {
  if (typeof reason !== "string" || reason.trim().length < 1 || reason.length > 500) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
}

function assertTargetStatus(value: unknown): asserts value is ManualControlTargetStatus {
  if (!MANUAL_CONTROL_TARGET_STATUSES.includes(value as ManualControlTargetStatus)) {
    throw validationError("match_status 不在允许的手动控制范围内", { field: "match_status" });
  }
}

function requireMatchPorts(matches: UnitOfWork["matches"]): {
  findByIdForUpdate: (matchId: string) => Promise<Match | null>;
  patchFields: (matchId: string, fields: Partial<Match>) => Promise<void>;
} {
  const { findByIdForUpdate, patchFields } = matches;
  if (findByIdForUpdate === undefined || patchFields === undefined) {
    throw internalError("matches 行锁与局部更新端口未配置");
  }
  return { findByIdForUpdate, patchFields };
}

function assertMatchOperable(match: Match): void {
  if (match.superseded_by !== null && match.superseded_by !== undefined) {
    throw conflictError(
      "MATCH_STATE_CONFLICT",
      "该场次已被合并/替代，请操作其指向的最新有效场次",
      { superseded_by: match.superseded_by },
    );
  }
  if (match.match_status === MatchStatus.Finished) {
    throw conflictError("MATCH_STATE_CONFLICT", "已完赛场次仅允许走赛果修正流程");
  }
  if (!MANUAL_NON_SCHEDULED_TRANSITIONAL_SETTLEMENTS.has(match.settlement_status)) {
    throw conflictError("MATCH_STATE_CONFLICT", "当前结算状态不允许手动调整比赛状态", {
      settlement_status: match.settlement_status,
    });
  }
}

interface PredictionAdjustment {
  prediction_deadline_at?: Date | null;
  prediction_closed_at?: Date | null;
  reopened: boolean;
  old_prediction_closed_at: Date | null;
  old_prediction_deadline_at: Date | null;
  new_prediction_closed_at: Date | null;
  new_prediction_deadline_at: Date | null;
}

function adjustPredictionForScheduled(
  match: Match,
  nextKickoffAt: Date,
  nextKickoffConfirmed: boolean,
  reopenPrediction: boolean,
  serverNow: Date,
): PredictionAdjustment {
  const oldClosed = match.prediction_closed_at ?? null;
  const oldDeadline = match.prediction_deadline_at ?? null;

  if (reopenPrediction) {
    if (match.settlement_status !== SettlementStatus.Pending) {
      throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "该场次已进入结算流程，禁止重开预测");
    }
    if (match.result_version !== 0 || match.settled_result_version !== 0) {
      throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "该场次已产生赛果，禁止重开预测");
    }
    const nextDeadline = computePredictionDeadline(nextKickoffAt, true);
    if (nextDeadline === null || nextDeadline.getTime() <= serverNow.getTime()) {
      throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "新开球时间距现在不足 10 分钟，不能重开预测");
    }
    return {
      prediction_closed_at: null,
      prediction_deadline_at: nextDeadline,
      reopened: true,
      old_prediction_closed_at: oldClosed,
      old_prediction_deadline_at: oldDeadline,
      new_prediction_closed_at: null,
      new_prediction_deadline_at: nextDeadline,
    };
  }

  if (oldClosed !== null) {
    // 已封盘：保持封盘与既有截止时间不变。
    return {
      reopened: false,
      old_prediction_closed_at: oldClosed,
      old_prediction_deadline_at: oldDeadline,
      new_prediction_closed_at: oldClosed,
      new_prediction_deadline_at: oldDeadline,
    };
  }

  const nextDeadline = computePredictionDeadline(nextKickoffAt, nextKickoffConfirmed);
  const closedAt =
    nextDeadline !== null && serverNow.getTime() >= nextDeadline.getTime()
      ? nextDeadline
      : null;
  return {
    prediction_deadline_at: nextDeadline,
    ...(closedAt !== null ? { prediction_closed_at: closedAt } : {}),
    reopened: false,
    old_prediction_closed_at: oldClosed,
    old_prediction_deadline_at: oldDeadline,
    new_prediction_closed_at: closedAt,
    new_prediction_deadline_at: nextDeadline,
  };
}

function stripLiveFields(fields: Partial<Match>): void {
  fields.live_phase = null;
  fields.display_minute = null;
  fields.stoppage_time = null;
  fields.halftime_first_seen_at = null;
  fields.finish_first_seen_at = null;
  fields.finish_first_snapshot = null;
}

function auditSnapshot(match: Match): Record<string, unknown> {
  return {
    control_mode: resolveControlMode(match),
    match_status: match.match_status,
    kickoff_at: match.kickoff_at.toISOString(),
    kickoff_confirmed: match.kickoff_confirmed,
    prediction_deadline_at: match.prediction_deadline_at?.toISOString() ?? null,
    prediction_closed_at: match.prediction_closed_at?.toISOString() ?? null,
    period_anchor_at: match.period_anchor_at?.toISOString() ?? null,
    settlement_status: match.settlement_status,
    live_phase: match.live_phase ?? null,
    display_minute: match.display_minute ?? null,
  };
}

export class AdminManualMatchControlService {
  private readonly authorization = new AdminAuthorizationService();

  constructor(
    private readonly repo: AppRepository,
    private readonly syncMatchNow?: ImmediateMatchSync,
  ) {}

  authorizeAdmin(trustedOpenid: string): Promise<void> {
    return this.authorization.authorizeAdmin(this.repo, trustedOpenid);
  }

  async setManualControl(
    trustedOpenid: string | null | undefined,
    matchId: string,
    input: AdminManualControlInput,
    serverNow: Date,
  ): Promise<AdminManualControlOutcome> {
    if (typeof matchId !== "string" || !isValidUuid(matchId)) {
      throw validationError("match_id 必须为 UUID v4", { field: "match_id" });
    }
    assertTargetStatus(input.match_status);
    assertReason(input.reason);
    assertValidServerNow(serverNow);

    return this.repo.withTransaction(async (tx) => {
      const admin = await this.authorization.requireActiveAdmin(tx, trustedOpenid);
      const { findByIdForUpdate, patchFields } = requireMatchPorts(tx.matches);
      const match = await findByIdForUpdate(matchId);
      if (match === null) {
        throw notFoundError("MATCH");
      }
      assertMatchOperable(match);

      if (
        input.kickoff_at !== undefined &&
        input.kickoff_at !== null &&
        input.match_status !== MatchStatus.Scheduled &&
        input.match_status !== MatchStatus.Postponed
      ) {
        throw validationError("仅 scheduled / postponed 允许传 kickoff_at", { field: "kickoff_at" });
      }
      if (input.kickoff_at !== undefined && input.kickoff_at !== null) {
        if (
          !(input.kickoff_at instanceof Date) ||
          Number.isNaN(input.kickoff_at.getTime())
        ) {
          throw validationError("kickoff_at 必须是有效时间", { field: "kickoff_at" });
        }
      }
      if (input.reopen_prediction === true && input.match_status !== MatchStatus.Scheduled) {
        throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "仅目标为 scheduled 时允许重开预测");
      }

      const fields: Partial<Match> = {
        control_mode: "manual",
        manual_poll_unchanged_count: 0,
      };
      let settlementStatus = match.settlement_status;
      let predictionAudit: PredictionAdjustment | null = null;

      switch (input.match_status) {
        case MatchStatus.Scheduled: {
          if (input.reopen_prediction === true && (input.kickoff_at === undefined || input.kickoff_at === null)) {
            throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "重开预测必须同时提交新的 kickoff_at");
          }
          if (input.reopen_prediction === true && input.kickoff_confirmed === false) {
            throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "重开预测要求开球时间已确认");
          }
          const nextKickoffAt = input.kickoff_at ?? match.kickoff_at;
          const nextKickoffConfirmed = input.reopen_prediction === true
            ? true
            : (input.kickoff_confirmed ?? match.kickoff_confirmed);
          fields.kickoff_at = nextKickoffAt;
          fields.kickoff_confirmed = nextKickoffConfirmed;
          predictionAudit = adjustPredictionForScheduled(
            match,
            nextKickoffAt,
            nextKickoffConfirmed,
            input.reopen_prediction === true,
            serverNow,
          );
          if (predictionAudit.prediction_deadline_at !== undefined) {
            fields.prediction_deadline_at = predictionAudit.prediction_deadline_at;
          }
          if (predictionAudit.prediction_closed_at !== undefined) {
            fields.prediction_closed_at = predictionAudit.prediction_closed_at;
          }
          stripLiveFields(fields);
          if (match.result_version === 0 && match.settlement_status === SettlementStatus.Pending) {
            fields.period_anchor_at = null;
          }
          fields.next_poll_at = new Date(
            Math.max(serverNow.getTime(), nextKickoffAt.getTime() - KICKOFF_POLL_LEAD_MS),
          );
          break;
        }
        case MatchStatus.Postponed: {
          if (input.reopen_prediction === true) {
            throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "postponed 状态下禁止重开预测");
          }
          const nextKickoffAt = input.kickoff_at ?? match.kickoff_at;
          if (input.kickoff_at !== undefined) {
            fields.kickoff_at = nextKickoffAt;
          }
          if (input.kickoff_confirmed !== undefined) {
            fields.kickoff_confirmed = input.kickoff_confirmed;
          }
          const oldClosed = match.prediction_closed_at ?? null;
          if (
            oldClosed === null &&
            (input.kickoff_at !== undefined || input.kickoff_confirmed !== undefined)
          ) {
            const nextDeadline = computePredictionDeadline(
              nextKickoffAt,
              input.kickoff_confirmed ?? match.kickoff_confirmed,
            );
            fields.prediction_deadline_at = nextDeadline;
            predictionAudit = {
              reopened: false,
              old_prediction_closed_at: oldClosed,
              old_prediction_deadline_at: match.prediction_deadline_at ?? null,
              new_prediction_closed_at: null,
              new_prediction_deadline_at: nextDeadline,
            };
          }
          stripLiveFields(fields);
          if (match.result_version === 0 && match.settlement_status === SettlementStatus.Pending) {
            fields.period_anchor_at = null;
          }
          fields.next_poll_at = new Date(serverNow.getTime() + MANUAL_OBSERVATION_POLL_MS);
          break;
        }
        case MatchStatus.Live: {
          fields.kickoff_confirmed = true;
          if (input.reopen_prediction === true) {
            throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "live 状态下禁止重开预测");
          }
          const oldClosed = match.prediction_closed_at ?? null;
          const closedAt = oldClosed ?? serverNow;
          if (oldClosed === null) {
            fields.prediction_closed_at = serverNow;
          }
          if ((match.period_anchor_at ?? null) === null) {
            fields.period_anchor_at = match.kickoff_at;
          }
          predictionAudit = {
            reopened: false,
            old_prediction_closed_at: oldClosed,
            old_prediction_deadline_at: match.prediction_deadline_at ?? null,
            new_prediction_closed_at: closedAt,
            new_prediction_deadline_at: match.prediction_deadline_at ?? null,
          };
          fields.next_poll_at = new Date(serverNow.getTime() + MANUAL_OBSERVATION_POLL_MS);
          break;
        }
        case MatchStatus.Cancelled: {
          if (input.reopen_prediction === true) {
            throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "cancelled 状态下禁止重开预测");
          }
          if (!shouldVoidOnCancel(MatchStatus.Cancelled, match.settlement_status, match.settled_result_version)) {
            throw conflictError("MATCH_STATE_CONFLICT", "当前结算状态不允许作废该场次", {
              settlement_status: match.settlement_status,
            });
          }
          stripLiveFields(fields);
          settlementStatus = SettlementStatus.Voided;
          fields.next_poll_at = null;
          break;
        }
        case MatchStatus.Abandoned: {
          if (input.reopen_prediction === true) {
            throw conflictError("PREDICTION_REOPEN_FORBIDDEN", "abandoned 状态下禁止重开预测");
          }
          if (match.settlement_status !== SettlementStatus.Pending) {
            throw conflictError("MATCH_STATE_CONFLICT", "仅待结算场次允许标记腰斩", {
              settlement_status: match.settlement_status,
            });
          }
          stripLiveFields(fields);
          fields.next_poll_at = null;
          break;
        }
      }

      fields.match_status = input.match_status;
      fields.updated_at = serverNow;
      const manualControl: MatchManualControl = {
        updated_by: admin.admin_id,
        updated_at: serverNow,
        reason: input.reason,
        previous_match_status: match.match_status,
        previous_kickoff_at: match.kickoff_at,
      };
      fields.manual_control = manualControl;

      if (settlementStatus !== match.settlement_status) {
        await transitionMatchSettlementStatus(tx, match.match_id, settlementStatus, serverNow);
      }
      await patchFields(match.match_id, fields);

      if (tx.adminAuditLogs === undefined) {
        throw internalError("admin_audit_logs repository port 未配置");
      }
      const auditId = newUuid();
      const newValue = {
        control_mode: "manual",
        match_status: input.match_status,
        kickoff_at: (fields.kickoff_at ?? match.kickoff_at).toISOString(),
        kickoff_confirmed: fields.kickoff_confirmed ?? match.kickoff_confirmed,
        prediction_deadline_at:
          (fields.prediction_deadline_at === undefined
            ? match.prediction_deadline_at
            : fields.prediction_deadline_at)?.toISOString() ?? null,
        prediction_closed_at:
          (fields.prediction_closed_at === undefined
            ? match.prediction_closed_at
            : fields.prediction_closed_at)?.toISOString() ?? null,
        settlement_status: settlementStatus,
        manual_control: {
          updated_by: manualControl.updated_by,
          updated_at: manualControl.updated_at.toISOString(),
          reason: manualControl.reason,
        },
        ...(predictionAudit?.reopened === true
          ? {
              reopened_prediction: true,
              old_prediction_closed_at:
                predictionAudit.old_prediction_closed_at?.toISOString() ?? null,
              new_prediction_closed_at: null,
              old_prediction_deadline_at:
                predictionAudit.old_prediction_deadline_at?.toISOString() ?? null,
              new_prediction_deadline_at:
                predictionAudit.new_prediction_deadline_at?.toISOString() ?? null,
            }
          : {}),
      };
      const auditLog: AdminAuditLog = {
        schema_version: SCHEMA_VERSION,
        audit_id: auditId,
        admin_id: admin.admin_id,
        action: AdminAuditAction.ManualMatchControl,
        entity_type: ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION[AdminAuditAction.ManualMatchControl],
        entity_id: match.match_id,
        old_value: auditSnapshot(match),
        new_value: newValue,
        reason: input.reason,
        created_at: serverNow,
      };
      await tx.adminAuditLogs.insert(auditLog);

      const persisted: Match = {
        ...match,
        ...fields,
        settlement_status: settlementStatus,
      };
      return { admin_id: admin.admin_id, match: persisted, audit_id: auditId };
    });
  }

  async resumeAuto(
    trustedOpenid: string | null | undefined,
    matchId: string,
    reason: string,
    serverNow: Date,
  ): Promise<ResumeAutoOutcome> {
    if (typeof matchId !== "string" || !isValidUuid(matchId)) {
      throw validationError("match_id 必须为 UUID v4", { field: "match_id" });
    }
    assertReason(reason);
    assertValidServerNow(serverNow);

    const phaseA = await this.repo.withTransaction(async (tx) => {
      const admin = await this.authorization.requireActiveAdmin(tx, trustedOpenid);
      const { findByIdForUpdate, patchFields } = requireMatchPorts(tx.matches);
      const match = await findByIdForUpdate(matchId);
      if (match === null) {
        throw notFoundError("MATCH");
      }
      if (match.superseded_by !== null && match.superseded_by !== undefined) {
        throw conflictError("MATCH_STATE_CONFLICT", "被合并/替代的场次不可切回自动", {
          superseded_by: match.superseded_by,
        });
      }
      if (match.settlement_status === SettlementStatus.Voided) {
        throw conflictError("MATCH_STATE_CONFLICT", "已作废场次不可切回自动轮询", {
          settlement_status: match.settlement_status,
        });
      }

      const wasManual = isManualControlActive(match);
      const fields: Partial<Match> = {
        control_mode: "auto",
        manual_poll_unchanged_count: 0,
        next_poll_at: serverNow,
        updated_at: serverNow,
      };
      await patchFields(match.match_id, fields);

      let auditId: string | null = null;
      if (wasManual) {
        if (tx.adminAuditLogs === undefined) {
          throw internalError("admin_audit_logs repository port 未配置");
        }
        auditId = newUuid();
        const auditLog: AdminAuditLog = {
          schema_version: SCHEMA_VERSION,
          audit_id: auditId,
          admin_id: admin.admin_id,
          action: AdminAuditAction.ResumeMatchAuto,
          entity_type: ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION[AdminAuditAction.ResumeMatchAuto],
          entity_id: match.match_id,
          old_value: {
            control_mode: "manual",
            match_status: match.match_status,
            kickoff_at: match.kickoff_at.toISOString(),
            manual_control: match.manual_control ?? null,
          },
          new_value: { control_mode: "auto" },
          reason,
          created_at: serverNow,
        };
        await tx.adminAuditLogs.insert(auditLog);
      }

      const persisted: Match = { ...match, ...fields };
      return { admin_id: admin.admin_id, match: persisted, audit_id: auditId };
    });

    const immediateSync = await this.runImmediateSync(matchId, serverNow);
    const latest = await this.repo.matches.findById(matchId);
    return {
      admin_id: phaseA.admin_id,
      match: latest ?? phaseA.match,
      audit_id: phaseA.audit_id,
      immediate_sync: immediateSync,
    };
  }

  private async runImmediateSync(
    matchId: string,
    serverNow: Date,
  ): Promise<ImmediateMatchSyncResult> {
    if (this.syncMatchNow === undefined) {
      return {
        status: "deferred",
        provider: null,
        observed_match_status: null,
        message: "未配置实时同步器，已交由后台轮询在一分钟内兜底接管",
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ImmediateMatchSyncResult>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            status: "deferred",
            provider: null,
            observed_match_status: null,
            message: "单场即时同步超时，已交由后台轮询在一分钟内兜底接管",
          }),
        IMMEDIATE_SYNC_TIMEOUT_MS,
      );
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
    });
    try {
      return await Promise.race([this.syncMatchNow(matchId, serverNow), timeout]);
    } catch (error) {
      return {
        status: "deferred",
        provider: null,
        observed_match_status: null,
        message: `单场即时同步失败，已交由后台轮询兜底：${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
