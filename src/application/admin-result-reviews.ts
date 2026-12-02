import {
  AdminAuditAction,
  ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION,
  SCHEMA_VERSION,
} from "../domain/enums.js";
import { conflictError, internalError, notFoundError, validationError } from "../domain/errors.js";
import { isValidUuid, newUuid } from "../domain/ids.js";
import type { AdminAuditLog, ResultReview } from "../domain/types.js";
import type { AppRepository, ResultReviewListQuery } from "../infrastructure/repositories.js";
import { AdminAuthorizationService, type AdminWriteAuthorizer } from "./admin.js";
import { assertValidServerNow } from "./period-finalize.js";

export const ADMIN_RESOLVE_RESULT_REVIEW_AUDIT_ACTION = AdminAuditAction.ResolveResultReview;

export interface AdminResultReviewsListQuery extends ResultReviewListQuery {}
export type AdminResultReviewListQuery = AdminResultReviewsListQuery;

export interface AdminResolveResultReviewInput {
  reason: string;
}
export type AdminResultReviewResolveInput = AdminResolveResultReviewInput;

export interface AdminResolveResultReviewOutcome {
  admin_id: string;
  review: ResultReview;
  audit_log: AdminAuditLog;
}
export type AdminResultReviewResolveOutcome = AdminResolveResultReviewOutcome;

export interface AdminResultReviewMatchSummary {
  home_team_name: string;
  away_team_name: string;
  kickoff_at: string | null;
}

export interface AdminResultReviewsCommand extends AdminWriteAuthorizer {
  list(query: AdminResultReviewsListQuery): Promise<ResultReview[]>;
  resolveMatchSummaries?(
    matchIds: readonly string[],
  ): Promise<Map<string, AdminResultReviewMatchSummary>>;
  resolve(
    trustedOpenid: string | null | undefined,
    reviewId: string,
    input: AdminResolveResultReviewInput,
    serverNow: Date,
  ): Promise<AdminResolveResultReviewOutcome>;
}

function normalizeResolveReason(input: AdminResolveResultReviewInput): string {
  if (
    typeof input !== "object" ||
    input === null ||
    typeof input.reason !== "string"
  ) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    throw validationError("reason 长度必须为 1..500", { field: "reason" });
  }
  return reason;
}

function resultReviewAuditSnapshot(review: ResultReview): Record<string, unknown> {
  return {
    review_id: review.review_id,
    kind: review.kind,
    match_id: review.match_id,
    league_id: review.league_id,
    season_id: review.season_id,
    status: review.status,
    resolved_by: review.resolved_by,
    resolved_at: review.resolved_at?.toISOString() ?? null,
    resolution: review.resolution,
  };
}

export class AdminResultReviewsService implements AdminResultReviewsCommand {
  private readonly authorization = new AdminAuthorizationService();

  constructor(private readonly repo: AppRepository) {}

  authorizeAdmin(trustedOpenid: string): Promise<void> {
    return this.authorization.authorizeAdmin(this.repo, trustedOpenid);
  }

  async list(query: AdminResultReviewsListQuery): Promise<ResultReview[]> {
    if (this.repo.resultReviews === undefined) {
      throw internalError("result_reviews repository port 未配置");
    }
    return this.repo.resultReviews.list({
      status: query.status,
      kind: query.kind,
    });
  }

  async resolveMatchSummaries(
    matchIds: readonly string[],
  ): Promise<Map<string, AdminResultReviewMatchSummary>> {
    const summaries = new Map<string, AdminResultReviewMatchSummary>();
    const findMatchById = this.repo.matches?.findById;
    if (findMatchById === undefined) {
      return summaries;
    }
    const uniqueMatchIds = [...new Set(matchIds)];
    const matches = await Promise.all(uniqueMatchIds.map((id) => findMatchById(id)));
    const teamIds = new Set<string>();
    for (const match of matches) {
      if (match === null) continue;
      teamIds.add(match.home_team_id);
      teamIds.add(match.away_team_id);
    }
    const teamsById = new Map<string, string>();
    const findTeamById = this.repo.teams?.findById;
    if (findTeamById !== undefined && teamIds.size > 0) {
      const teamEntries = await Promise.all(
        [...teamIds].map(async (teamId) => [teamId, await findTeamById(teamId)] as const),
      );
      for (const [teamId, team] of teamEntries) {
        if (team !== null) {
          teamsById.set(teamId, team.name_zh?.trim() || team.name?.trim() || teamId);
        }
      }
    }
    for (const match of matches) {
      if (match === null) continue;
      summaries.set(match.match_id, {
        home_team_name: teamsById.get(match.home_team_id) ?? match.home_team_id,
        away_team_name: teamsById.get(match.away_team_id) ?? match.away_team_id,
        kickoff_at: match.kickoff_at instanceof Date ? match.kickoff_at.toISOString() : null,
      });
    }
    return summaries;
  }

  async resolve(
    trustedOpenid: string | null | undefined,
    reviewId: string,
    input: AdminResolveResultReviewInput,
    serverNow: Date,
  ): Promise<AdminResolveResultReviewOutcome> {
    if (typeof reviewId !== "string" || !isValidUuid(reviewId)) {
      throw validationError("review_id 必须为 UUID v4", { field: "review_id" });
    }
    const reason = normalizeResolveReason(input);
    assertValidServerNow(serverNow);

    return this.repo.withTransaction(async (tx) => {
      const admin = await this.authorization.requireActiveAdmin(tx, trustedOpenid);
      if (tx.resultReviews === undefined) {
        throw internalError("result_reviews repository port 未配置");
      }
      if (tx.adminAuditLogs === undefined) {
        throw internalError("admin_audit_logs repository port 未配置");
      }
      const existing = await tx.resultReviews.findByIdForUpdate(reviewId);
      if (existing === null) {
        throw notFoundError("RESULT_REVIEW");
      }
      if (existing.status === "resolved") {
        throw conflictError(
          "RESULT_REVIEW_ALREADY_RESOLVED",
          "赛果复查已关闭，无需重复处理",
          {
            review_id: reviewId,
            resolved_at: existing.resolved_at?.toISOString() ?? null,
            resolution: existing.resolution,
          },
        );
      }

      const resolved: ResultReview = {
        ...existing,
        status: "resolved",
        resolved_by: admin.admin_id,
        resolved_at: serverNow,
        resolution: reason,
      };
      await tx.resultReviews.update(resolved);

      const auditLog: AdminAuditLog = {
        schema_version: SCHEMA_VERSION,
        audit_id: newUuid(),
        admin_id: admin.admin_id,
        action: ADMIN_RESOLVE_RESULT_REVIEW_AUDIT_ACTION,
        entity_type:
          ADMIN_AUDIT_ENTITY_TYPE_BY_ACTION[ADMIN_RESOLVE_RESULT_REVIEW_AUDIT_ACTION],
        entity_id: reviewId,
        old_value: resultReviewAuditSnapshot(existing),
        new_value: resultReviewAuditSnapshot(resolved),
        reason,
        created_at: serverNow,
      };
      await tx.adminAuditLogs.insert(auditLog);

      const outcome: AdminResolveResultReviewOutcome = {
        admin_id: admin.admin_id,
        review: resolved,
        audit_log: auditLog,
      };
      return outcome;
    });
  }
}

export { AdminResultReviewsService as AdminResultReviewService };
