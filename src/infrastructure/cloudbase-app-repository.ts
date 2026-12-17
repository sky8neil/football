import { isChampionPollDue } from "../application/champion-poll.js";
import { isSupportedLeagueId } from "../domain/config.js";
import { MatchStatus, SCHEMA_VERSION, SettlementItemStatus, SettlementStatus } from "../domain/enums.js";
import { internalError } from "../domain/errors.js";
import type { PostgresQueryFn } from "./postgres-schema.js";
import type {
  Admin,
  AdminAuditLog,
  Anomaly,
  BoardSnapshot,
  DeletedOpenidMapping,
  Group,
  GroupMember,
  JobLock,
  LevelHistoryEntry,
  LeagueSeason,
  Match,
  MatchProviderMapping,
  MatchResult,
  Prediction,
  ProviderSnapshot,
  ProviderReconcileTodo,
  RankingEntry,
  ResultReview,
  SettlementDoc,
  SettlementItem,
  SeasonTeam,
  SyncLog,
  Team,
  TeamProviderMapping,
  Unlock,
  User,
  UserSeasonStats,
} from "../domain/types.js";
import {
  assertBoardSnapshotInvariants,
  assertGroupInvariants,
  assertGroupMemberInvariants,
  assertLevelHistoryInvariants,
  assertMatchResultVersionInvariants,
  assertPredictionClosedAtImmutable,
  assertPredictionInvariants,
  assertPeriodAnchorImmutable,
  assertFinishDetectedImmutable,
  assertMatchSupersessionWrite,
  assertRankingInvariants,
  assertSettlementDocumentInvariant,
  assertSettlementItemInvariant,
  assertSeasonStatsInvariants,
  assertUserCareerInvariants,
} from "../domain/invariants.js";
import { decodeDocument } from "./document-codec.js";
import {
  CloudBaseDocumentNotFoundError,
  CloudBaseDuplicateKeyError,
  cloudBaseCollectionName,
  type AuthSessionRevoker,
  type CloudBaseDb,
  type CloudBaseDocument,
  type CloudBaseQueryOptions,
  type CloudBaseRepositoryConfig,
  type TransactionOptions,
} from "./cloudbase-db.js";
import {
  SETTLEMENT_TODO_STATUSES,
  coerceMatchKickoff,
  selectSettlementFallbackPage,
  selectSettlementTodos,
  type SettlementTodoQuery,
} from "./settlement-todo-query.js";
import {
  buildActiveWindowFilters,
  selectActiveWindow,
  type ActiveWindowQuery,
} from "./active-window-query.js";
import {
  DocumentNotFoundError,
  StaleResultVersionError,
  UniqueConstraintError,
  repositoryPatchPayload,
  aggregateLeagueSeasonCatalog,
  selectPredictionHistoryPage,
  type AdminRepository,
  type AdminAuditLogPage,
  type AdminAuditLogPageQuery,
  type AdminAuditLogRepository,
  type AdminAnomalyPageQuery,
  type AdminAnomalyPage,
  type AnomalyRepository,
  type AppRepository,
  type BoardSnapshotRepository,
  type DeletedOpenidMappingRepository,
  type GroupMemberRepository,
  type GroupRepository,
  type JobLockRepository,
  type LevelHistoryRepository,
  type LeagueSeasonRepository,
  type MatchProviderMappingRepository,
  type MatchRepository,
  type MatchResultRepository,
  type PredictionHistoryPageResult,
  type PredictionRepository,
  type ProviderSnapshotRepository,
  type ProviderReconcileTodoRepository,
  type RankingRepository,
  type ResultReviewRepository,
  type SettlementItemRepository,
  type SettlementRepository,
  type SeasonTeamRepository,
  type SyncLogRepository,
  type TeamProviderMappingRepository,
  type TeamRepository,
  type UnlockRepository,
  type UnitOfWork,
  type UserRepository,
  type UserSeasonStatsRepository,
} from "./repositories.js";

type EntityDoc = { schema_version: number };

const PROVIDER_SUCCESS_EVENTS = new Set<ProviderSnapshot["event_type"]>([
  "discovered",
  "status_changed",
  "kickoff_changed",
  "result_observed",
  "result_changed",
]);

const DETERMINISTIC_ID_INDEXES: Record<string, { name: string; fields: readonly string[] }> = {
  league_seasons: { name: "uk_league_seasons_league_season", fields: ["league_id", "season_id"] },
  season_teams: { name: "uk_season_teams_league_season_team", fields: ["league_id", "season_id", "team_id"] },
  deleted_openid_mappings: { name: "uk_deleted_openid", fields: ["original_openid"] },
  team_provider_mappings: { name: "uk_provider_team", fields: ["provider", "provider_team_id"] },
  match_provider_mappings: { name: "uk_provider_match", fields: ["provider", "provider_match_id"] },
  match_results: { name: "uk_match_result_version", fields: ["match_id", "result_version"] },
  settlement_items: { name: "uk_settlement_prediction", fields: ["settlement_id", "prediction_id"] },
  user_season_stats: { name: "uk_user_season", fields: ["user_id", "level_season_id"] },
  board_snapshots: { name: "uk_board_snapshot_user", fields: ["board", "snapshot_at", "user_id"] },
  group_members: { name: "uk_group_user", fields: ["group_id", "user_id"] },
  rankings: { name: "uk_period_user", fields: ["period_type", "period_key", "user_id"] },
  job_locks: { name: "uk_lock_key", fields: ["lock_key"] },
};

function compositeId(...parts: (string | number)[]): string {
  return `key_${Buffer.from(JSON.stringify(parts), "utf8").toString("base64url")}`;
}

function withoutId<T>(collection: string, document: CloudBaseDocument): T {
  const { _id: _ignored, ...fields } = decodeDocument(collection, document);
  return fields as T;
}

function compareDateDesc<T>(field: keyof T, idField?: keyof T) {
  return (left: T, right: T): number => {
    const leftDate = left[field] instanceof Date ? (left[field] as Date).getTime() : 0;
    const rightDate = right[field] instanceof Date ? (right[field] as Date).getTime() : 0;
    if (leftDate !== rightDate) return rightDate - leftDate;
    if (idField === undefined) return 0;
    const a = String(left[idField]);
    const b = String(right[idField]);
    return a === b ? 0 : a < b ? 1 : -1;
  };
}

function compareDateAsc<T>(field: keyof T): (left: T, right: T) => number {
  return (left, right) => {
    const a = left[field] instanceof Date ? (left[field] as Date).getTime() : 0;
    const b = right[field] instanceof Date ? (right[field] as Date).getTime() : 0;
    return a - b;
  };
}

function compareMatchIdAsc(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isDueByNextPollAt(match: Match, nowMs: number, includeMissingNextPollAt = true): boolean {
  if (match.superseded_by != null) return false;
  if (match.next_poll_at instanceof Date && match.next_poll_at.getTime() <= nowMs) return true;
  if (match.next_poll_at != null) return false;
  if (!includeMissingNextPollAt) return false;
  if (match.match_status !== MatchStatus.Scheduled && match.match_status !== MatchStatus.Live) return false;
  return match.kickoff_at instanceof Date && match.kickoff_at.getTime() <= nowMs;
}

function compareDueByNextPollAt(left: Match, right: Match): number {
  const leftPoll = left.next_poll_at instanceof Date ? left.next_poll_at.getTime() : null;
  const rightPoll = right.next_poll_at instanceof Date ? right.next_poll_at.getTime() : null;
  if (leftPoll !== null && rightPoll !== null) {
    if (leftPoll !== rightPoll) return leftPoll - rightPoll;
    return compareMatchIdAsc(left.match_id, right.match_id);
  }
  if (leftPoll !== null) return -1;
  if (rightPoll !== null) return 1;
  const leftKickoff = left.kickoff_at instanceof Date ? left.kickoff_at.getTime() : Number.POSITIVE_INFINITY;
  const rightKickoff = right.kickoff_at instanceof Date ? right.kickoff_at.getTime() : Number.POSITIVE_INFINITY;
  if (leftKickoff !== rightKickoff) return leftKickoff - rightKickoff;
  return compareMatchIdAsc(left.match_id, right.match_id);
}

function assertSchemaVersionOne(doc: EntityDoc): void {
  if (doc.schema_version !== SCHEMA_VERSION) {
    throw internalError("schema_version 必须为 1");
  }
}

const MAPPING_IN_CHUNK = 50;

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

function chunksOf(ids: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size) as string[]);
  return chunks;
}

/** 所有 collection 字段沿用 schema 的 snake_case；这里只映射 CloudBase `_id`。 */
export class CloudBaseAppRepository implements AppRepository {
  readonly leagueSeasons: LeagueSeasonRepository;
  readonly seasonTeams: SeasonTeamRepository;
  readonly users: UserRepository;
  readonly deletedOpenidMappings: DeletedOpenidMappingRepository;
  readonly teams: TeamRepository;
  readonly teamProviderMappings: TeamProviderMappingRepository;
  readonly matchProviderMappings: MatchProviderMappingRepository;
  readonly providerSnapshots: ProviderSnapshotRepository;
  readonly providerReconcileTodos: ProviderReconcileTodoRepository;
  readonly admins: AdminRepository;
  readonly adminAuditLogs: AdminAuditLogRepository;
  readonly anomalies: AnomalyRepository;
  readonly resultReviews: ResultReviewRepository;
  readonly syncLogs: SyncLogRepository;
  readonly matches: MatchRepository;
  readonly predictions: PredictionRepository;
  readonly matchResults: MatchResultRepository;
  readonly settlements: SettlementRepository;
  readonly settlementItems: SettlementItemRepository;
  readonly unlocks: UnlockRepository;
  readonly userSeasonStats: UserSeasonStatsRepository;
  readonly rankings: RankingRepository;
  readonly levelHistory: LevelHistoryRepository;
  readonly boardSnapshots: BoardSnapshotRepository;
  readonly groups: GroupRepository;
  readonly groupMembers: GroupMemberRepository;
  readonly jobLocks: JobLockRepository;
  readonly authSessions?: AuthSessionRevoker;

  constructor(
    private readonly config: Pick<CloudBaseRepositoryConfig, "resource_namespace">,
    private readonly db: CloudBaseDb,
  ) {
    if (db.authSessions !== undefined) this.authSessions = db.authSessions;
    this.leagueSeasons = {
      findByKey: async (leagueId, seasonId) => this.one<LeagueSeason>("league_seasons", { league_id: leagueId, season_id: seasonId }),
      findByLeague: async (leagueId) => this.where<LeagueSeason>("league_seasons", { league_id: leagueId }),
      findChampionPollDue: async (now) => {
        const rows = await this.where<LeagueSeason>("league_seasons", { completion_status: "completed" });
        return rows.filter((season) => isChampionPollDue(season, now));
      },
      findEarliestChampionPollAt: async (after) => this.findEarliestChampionPollAt(after),
      insert: async (season) => this.add("league_seasons", compositeId(season.league_id, season.season_id), season),
      update: async (season) => this.update("league_seasons", compositeId(season.league_id, season.season_id), season),
    };
    this.seasonTeams = {
      findByLeagueSeason: async (leagueId, seasonId) => this.where<SeasonTeam>("season_teams", { league_id: leagueId, season_id: seasonId }),
      upsertMany: async (teams) => {
        for (const team of teams) {
          const filter = { league_id: team.league_id, season_id: team.season_id, team_id: team.team_id };
          const id = compositeId(team.league_id, team.season_id, team.team_id);
          const existing = await this.one<SeasonTeam>("season_teams", filter);
          if (existing) {
            await this.update("season_teams", id, { ...team, created_at: existing.created_at });
          } else {
            try {
              await this.add("season_teams", id, team);
            } catch (error) {
              if (!(error instanceof UniqueConstraintError) || !await this.one<SeasonTeam>("season_teams", filter)) throw error;
              const raced = await this.one<SeasonTeam>("season_teams", filter);
              await this.update("season_teams", id, { ...team, created_at: raced?.created_at ?? team.created_at });
            }
          }
        }
      },
    };
    this.users = {
      findByOpenid: async (openid) => this.one<User>("users", { openid }),
      findById: async (userId) => this.byId<User>("users", userId),
      findByIds: async (userIds) => this.findEntitiesByIds<User>("users", userIds, (u) => u.user_id),
      findAll: async () => this.all<User>("users"),
      insert: async (user) => {
        assertUserCareerInvariants(user);
        assertSchemaVersionOne(user);
        await this.add("users", user.user_id, user);
      },
      update: async (user) => {
        assertUserCareerInvariants(user);
        assertSchemaVersionOne(user);
        const old = await this.byId<User>("users", user.user_id);
        if (old === null) throw new DocumentNotFoundError("users", user.user_id);
        if (user.career_best_level < old.career_best_level) throw internalError("career_best_level 只增不减");
        await this.update("users", user.user_id, user);
      },
      findByIdForUpdate: async (userId) => this.byIdForUpdate<User>("users", userId),
      patchFields: async (userId, fields) => {
        await this.patchFields("users", userId, repositoryPatchPayload("users", fields, { user_id: userId }));
      },
    };

    this.deletedOpenidMappings = {
      findByOriginalOpenid: async (openid) => this.one<DeletedOpenidMapping>("deleted_openid_mappings", { original_openid: openid }),
      findByDeletedUserId: async (userId) => this.one<DeletedOpenidMapping>("deleted_openid_mappings", { deleted_user_id: userId }),
      upsert: async (mapping) => {
        const id = compositeId(mapping.original_openid);
        await this.db.transaction(async (txDb) => {
          const repo = new CloudBaseAppRepository(this.config, txDb);
          const current = await repo.byId<DeletedOpenidMapping>("deleted_openid_mappings", id);
          if (current === null) await repo.add("deleted_openid_mappings", id, mapping);
          else await repo.update("deleted_openid_mappings", id, mapping);
        });
      },
    };

    this.teams = {
      findById: async (id) => this.byId<Team>("teams", id),
      findByIds: async (teamIds) => this.findEntitiesByIds<Team>("teams", teamIds, (t) => t.team_id),
      findAll: async () => this.all<Team>("teams"),
      insert: async (team) => this.add("teams", team.team_id, team),
      update: async (team) => this.update("teams", team.team_id, team),
      patchFields: async (teamId, fields) => {
        await this.patchFields("teams", teamId, repositoryPatchPayload("teams", fields, { team_id: teamId }));
      },
    };
    this.teamProviderMappings = {
      findByProviderAndExternalId: async (provider, externalId) => this.one<TeamProviderMapping>("team_provider_mappings", { provider, provider_team_id: externalId }),
      findByProviderAndExternalIds: async (provider, providerTeamIds) =>
        this.findMappingsByExternalIds<TeamProviderMapping>(
          "team_provider_mappings",
          "provider_team_id",
          provider,
          providerTeamIds,
        ),
      findByTeamId: async (teamId) => this.where<TeamProviderMapping>("team_provider_mappings", { team_id: teamId }),
      findAll: async () => this.all<TeamProviderMapping>("team_provider_mappings"),
      insert: async (mapping) => this.add("team_provider_mappings", compositeId(mapping.provider, mapping.provider_team_id), mapping),
      update: async (mapping) => this.update("team_provider_mappings", compositeId(mapping.provider, mapping.provider_team_id), mapping),
    };
    this.matchProviderMappings = {
      findByProviderAndExternalId: async (provider, externalId) => this.one<MatchProviderMapping>("match_provider_mappings", { provider, provider_match_id: externalId }),
      findByProviderAndExternalIds: async (provider, providerMatchIds) =>
        this.findMappingsByExternalIds<MatchProviderMapping>(
          "match_provider_mappings",
          "provider_match_id",
          provider,
          providerMatchIds,
        ),
      findByMatchId: async (matchId) => this.where<MatchProviderMapping>("match_provider_mappings", { match_id: matchId }),
      insert: async (mapping) => this.add("match_provider_mappings", compositeId(mapping.provider, mapping.provider_match_id), mapping),
    };
    this.providerReconcileTodos = {
      findPending: async (limit, offset = 0) => this.where<ProviderReconcileTodo>("provider_reconcile_todos", { status: "pending" }, { order_by: "kickoff_at", direction: "asc", limit, offset }),
      upsert: async (todo) => {
        const filter = { match_id: todo.match_id, source_id: todo.source_id, target_result_version: todo.target_result_version };
        if (await this.one<ProviderReconcileTodo>("provider_reconcile_todos", filter)) return;
        try {
          await this.add("provider_reconcile_todos", todo.todo_id, todo);
        } catch (error) {
          if (!(error instanceof UniqueConstraintError) || !await this.one<ProviderReconcileTodo>("provider_reconcile_todos", filter)) throw error;
        }
      },
      markDone: async (todoId, now) => this.db.transaction(async (txDb) => {
        const repo = new CloudBaseAppRepository(this.config, txDb);
        const todo = await repo.byId<ProviderReconcileTodo>("provider_reconcile_todos", todoId);
        if (!todo) throw new DocumentNotFoundError("provider_reconcile_todos", todoId);
        await repo.update("provider_reconcile_todos", todoId, { ...todo, status: "done", completed_at: now, updated_at: now });
      }),
      recordFailure: async (todoId, errorCode, now) => this.db.transaction(async (txDb) => {
        const repo = new CloudBaseAppRepository(this.config, txDb);
        const todo = await repo.byId<ProviderReconcileTodo>("provider_reconcile_todos", todoId);
        if (!todo) throw new DocumentNotFoundError("provider_reconcile_todos", todoId);
        await repo.update("provider_reconcile_todos", todoId, { ...todo, attempts: todo.attempts + 1, last_error_code: errorCode, last_attempt_at: now, updated_at: now });
      }),
    };
    this.providerSnapshots = {
      findByEntity: async (entityType, entityId) => this.where<ProviderSnapshot>("provider_snapshots", { entity_type: entityType, entity_id: entityId }),
      findLatestSuccessByEntity: async (entityType, entityId) => {
        // RP13：把 event_type 集合与 created_at 排序下推到数据库，
        // 命中 ix_snapshots_entity(entity_type, entity_id, created_at:desc) 只读 1 条；
        // 适配器不支持 in 查询时退化为读取该实体全部快照后在内存里过滤。
        const inClause = this.db.inFilter?.("event_type", [...PROVIDER_SUCCESS_EVENTS]);
        if (inClause !== undefined) {
          const rows = await this.where<ProviderSnapshot>(
            "provider_snapshots",
            { entity_type: entityType, entity_id: entityId, ...inClause },
            { order_by: "created_at", direction: "desc", limit: 1 },
          );
          return rows[0] ?? null;
        }
        const snapshots = await this.providerSnapshots.findByEntity(entityType, entityId);
        return snapshots.filter((item) => PROVIDER_SUCCESS_EVENTS.has(item.event_type)).sort(compareDateDesc<ProviderSnapshot>("created_at"))[0] ?? null;
      },
      insert: async (snapshot) => this.add("provider_snapshots", snapshot.snapshot_id, snapshot),
    };
    this.admins = {
      findByOpenid: async (openid) => this.one<Admin>("admins", { openid }),
      insert: async (admin) => this.add("admins", admin.admin_id, admin),
      update: async (admin) => this.update("admins", admin.admin_id, admin),
    };
    this.adminAuditLogs = {
      findByEntity: async (entityType, entityId) => this.where<AdminAuditLog>("admin_audit_logs", { entity_type: entityType, entity_id: entityId }),
      findPage: async (query) => this.findAuditLogPage(query),
      insert: async (log) => this.add("admin_audit_logs", log.audit_id, log),
    };
    this.anomalies = {
      findById: async (anomalyId) => this.byId<Anomaly>("anomalies", anomalyId),
      findByIdForUpdate: async (anomalyId) => this.byIdForUpdate<Anomaly>("anomalies", anomalyId),
      findByKey: async (key) => this.one<Anomaly>("anomalies", { anomaly_key: key }),
      findOpenBlockingByMatch: async (matchId) => (await this.where<Anomaly>("anomalies", { match_id: matchId, status: "open", blocking: true })),
      findOpenByMatch: async (matchId) => (await this.where<Anomaly>("anomalies", { match_id: matchId, status: "open" })),
      findPage: async (query) => this.findAnomalyPage(query),
      insert: async (anomaly) => this.add("anomalies", anomaly.anomaly_id, anomaly),
      update: async (anomaly) => this.update("anomalies", anomaly.anomaly_id, anomaly),
    };
    this.resultReviews = {
      findById: async (reviewId) => this.byId<ResultReview>("result_reviews", reviewId),
      findByIdForUpdate: async (reviewId) => this.byIdForUpdate<ResultReview>("result_reviews", reviewId),
      list: async (query) => this.where<ResultReview>(
        "result_reviews",
        {
          ...(query.status === null ? {} : { status: query.status }),
          ...(query.kind === null ? {} : { kind: query.kind }),
        },
        {
          order_bys: [
            { field: "created_at", direction: "desc" },
            { field: "review_id", direction: "desc" },
          ],
        },
      ),
      findByMatchId: async (matchId) => this.where<ResultReview>(
        "result_reviews",
        { match_id: matchId },
        {
          order_bys: [
            { field: "created_at", direction: "desc" },
            { field: "review_id", direction: "desc" },
          ],
        },
      ),
      insert: async (review) => this.add("result_reviews", review.review_id, review),
      update: async (review) => this.update("result_reviews", review.review_id, review),
    };
    this.syncLogs = {
      insert: async (log) => this.add("sync_logs", log.sync_job_id, log),
      update: async (log) => this.update("sync_logs", log.sync_job_id, log),
      /** RP07：取该 job_type 最近一条日志（按 started_at 倒序，排除本轮后取 1 条）。 */
      findLatestByJobType: async (jobType, options) => {
        const rows = await this.where<SyncLog>(
          "sync_logs",
          {
            job_type: jobType,
            ...(options?.leagueId === undefined ? {} : { league_id: options.leagueId }),
          },
          { order_by: "started_at", direction: "desc", limit: 5 },
        );
        return rows.find((log) => log.sync_job_id !== options?.excludeSyncJobId) ?? null;
      },
    };
    this.matches = {
      findById: async (id) => this.byId<Match>("matches", id),
      findByIds: async (matchIds) => this.findEntitiesByIds<Match>("matches", matchIds, (m) => m.match_id),
      findIdsByCanonicalMatchId: async (canonicalMatchId) => {
        const [group, legacy] = await Promise.all([
          this.where<Match>("matches", { canonical_match_id: canonicalMatchId }),
          this.where<Match>("matches", { match_id: canonicalMatchId }),
        ]);
        return [...new Set([...group, ...legacy]
          .filter((match) => (match.canonical_match_id ?? match.match_id) === canonicalMatchId)
          .map((match) => match.match_id))];
      },
      findBySeason: async (seasonId) => this.where<Match>("matches", { season_id: seasonId }),
      findBySeasonInWindow: async (seasonId, from, to) => {
        const filter: Record<string, unknown> = { season_id: seasonId };
        const lower = this.db.gteFilter?.("kickoff_at", from);
        const upper = this.db.lteFilter?.("kickoff_at", to);
        if (lower !== undefined && upper !== undefined) {
          const existing = (lower as Record<string, unknown>).kickoff_at as
            | { and?: (other: unknown) => unknown }
            | undefined;
          const next = (upper as Record<string, unknown>).kickoff_at;
          filter.kickoff_at =
            existing !== undefined && typeof existing.and === "function"
              ? existing.and(next)
              : { ...(existing as object | undefined), ...(next as object) };
        } else if (lower !== undefined) {
          Object.assign(filter, lower);
        } else if (upper !== undefined) {
          Object.assign(filter, upper);
        }
        return this.where<Match>("matches", filter);
      },
      findByPeriodAnchorWindow: async (startAt, endAt) => {
        const lower = this.db.gteFilter?.("period_anchor_at", startAt);
        const upper = this.db.ltFilter?.("period_anchor_at", endAt)
          ?? this.db.lteFilter?.(
            "period_anchor_at",
            new Date(endAt.getTime() - 1),
          );
        if (lower === undefined || upper === undefined) {
          return (await this.all<Match>("matches")).filter(
            (match) =>
              match.period_anchor_at !== null &&
              match.period_anchor_at.getTime() >= startAt.getTime() &&
              match.period_anchor_at.getTime() < endAt.getTime(),
          );
        }
        const filter: Record<string, unknown> = {};
        const lowerValue = (lower as Record<string, unknown>).period_anchor_at as
          | { and?: (other: unknown) => unknown }
          | undefined;
        const upperValue = (upper as Record<string, unknown>).period_anchor_at;
        filter.period_anchor_at =
          lowerValue !== undefined && typeof lowerValue.and === "function"
            ? lowerValue.and(upperValue)
            : { ...(lowerValue as object | undefined), ...(upperValue as object) };
        return this.where<Match>("matches", filter);
      },
      findByLeague: async (leagueId) => this.where<Match>("matches", { league_id: leagueId }),
      findByLeagueSeason: async (leagueId, seasonId) => this.where<Match>("matches", { league_id: leagueId, season_id: seasonId }),
      findFinishedSettledOnDay: async (day) => {
        const start = new Date(`${day}T00:00:00.000Z`);
        const end = new Date(start.getTime() + 86_400_000 - 1);
        const base = { match_status: MatchStatus.Finished, settlement_status: SettlementStatus.Settled };
        const range = (field: string): Record<string, unknown> => {
          const lower = this.db.gteFilter?.(field, start);
          const upper = this.db.lteFilter?.(field, end);
          if (!lower || !upper) return {};
          const existing = (lower as Record<string, unknown>)[field] as { and?: (other: unknown) => unknown } | undefined;
          const next = (upper as Record<string, unknown>)[field];
          return {
            [field]: existing !== undefined && typeof existing.and === "function"
              ? existing.and(next)
              : { ...(existing as object | undefined), ...(next as object) },
          };
        };
        const rows = [
          ...await this.where<Match>("matches", { ...base, ...range("kickoff_at") }),
          ...await this.where<Match>("matches", { ...base, ...range("finish_detected_at") }),
        ];
        const unique = new Map<string, Match>();
        for (const match of rows) {
          if (match.superseded_by != null) continue;
          if ((match.finish_detected_at ?? match.kickoff_at).toISOString().slice(0, 10) !== day) continue;
          unique.set(match.match_id, match);
        }
        return [...unique.values()];
      },
      findByLeagueSeasonRound: async (leagueId, seasonId, roundId) => this.where<Match>("matches", { league_id: leagueId, season_id: seasonId, round_id: roundId }),
      findLeagueSeasonCatalog: async (leagueId) => {
        const filter: Record<string, unknown> = leagueId === undefined ? {} : { league_id: leagueId };
        // 统一投影 superseded_by 后过滤非空值，兼容缺失字段与显式 JSON null（避免 PG '= null::jsonb' 漏匹配）。
        const fields = ["league_id", "season_id", "round_id", "superseded_by"] as const;
        if (this.db.distinctQuery !== undefined) {
          // 微信适配器：投影+分页+应用层 Set 去重；PostgreSQL：SELECT DISTINCT。
          const rows = await this.db.distinctQuery(this.collection("matches"), fields, filter);
          return aggregateLeagueSeasonCatalog(
            rows
              .filter((row) => !row.superseded_by)
              .map((row) => ({
                league_id: row.league_id ?? "",
                season_id: row.season_id ?? "",
                round_id: row.round_id ?? "",
              })),
          );
        }
        // 退化路径：适配器未实现 distinctQuery 时 query matches 后在应用内去重。
        const matches = (await this.where<Match>("matches", filter)).filter((match) => match.superseded_by == null);
        return aggregateLeagueSeasonCatalog(matches);
      },
      findLive: async () => (await this.where<Match>("matches", { match_status: "live" }))
        .filter((match) => match.superseded_by == null),
      findSettlementTodos: async (query) => this.findSettlementTodos(query),
      findSettlementFallbackPage: async (query) => this.findSettlementFallbackPage(query),
      findActiveWindow: async (query) => this.findActiveWindow(query),
      findByKickoffWindow: async (query) => this.findByKickoffWindow(query),
      findDueByNextPollAt: async (now, options) => this.findDueByNextPollAt(now, options),
      findMissingNextPollAt: async () => this.findMissingNextPollAt(),
      findEarliestNextPollAt: async (after) => this.findEarliestNextPollAt(after),
      insert: async (match) => {
        assertMatchResultVersionInvariants(match);
        if (match.superseded_by !== null) {
          throw internalError("新建 match 必须满足 superseded_by=null");
        }
        await this.add("matches", match.match_id, match);
      },
      update: async (match) => {
        const old = await this.byId<Match>("matches", match.match_id);
        if (old === null) throw new DocumentNotFoundError("matches", match.match_id);
        if (
          old.canonical_match_id !== match.canonical_match_id ||
          old.superseded_by !== match.superseded_by
        ) {
          const target = match.superseded_by === null
            ? null
            : await this.byId<Match>("matches", match.superseded_by);
          const inbound = await this.where<Match>("matches", { superseded_by: match.match_id });
          assertMatchSupersessionWrite(match, target, inbound, old);
        }
        if (old.league_id !== match.league_id || old.season_id !== match.season_id ||
          old.round_id !== match.round_id || old.scoring_rule_version !== match.scoring_rule_version) {
          throw internalError("match 的固定身份字段不可修改");
        }
        assertPredictionClosedAtImmutable(old.prediction_closed_at, match.prediction_closed_at);
        assertPeriodAnchorImmutable(old.period_anchor_at, match.period_anchor_at);
        assertFinishDetectedImmutable(old.finish_detected_at, match.finish_detected_at);
        if (match.result_version < old.result_version || match.settled_result_version < old.settled_result_version) {
          throw internalError("match 版本号不得回退");
        }
        assertMatchResultVersionInvariants(match);
        await this.update("matches", match.match_id, match);
      },
      findByIdForUpdate: async (matchId) => this.byIdForUpdate<Match>("matches", matchId),
      lockByCanonicalMatchId: async (canonicalMatchId) => {
        if (this.db.lockCanonicalMatches !== undefined) {
          return (await this.db.lockCanonicalMatches(this.collection("matches"), canonicalMatchId))
            .map((doc) => withoutId<Match>("matches", doc));
        }
        if (this.db.getForUpdate === undefined) {
          throw new Error("getForUpdate is not implemented");
        }
        const candidates = (await this.all<Match>("matches"))
          .filter((match) => (match.canonical_match_id ?? match.match_id) === canonicalMatchId)
          .map((match) => match.match_id)
          .sort();
        const locked: Match[] = [];
        for (const id of candidates) {
          const row = await this.byIdForUpdate<Match>("matches", id);
          if (row !== null) locked.push(row);
        }
        return locked;
      },
      patchFields: async (matchId, fields) => {
        await this.patchFields("matches", matchId, repositoryPatchPayload("matches", fields, { match_id: matchId }));
      },
      updateSettlementProgress: async (matchId, resultVersion, settledAt) => {
        const match = await this.byId<Match>("matches", matchId);
        if (match === null) throw new DocumentNotFoundError("matches", matchId);
        await this.db.update(this.collection("matches"), matchId, { _id: matchId,
          settled_result_version: Math.max(match.settled_result_version, resultVersion),
          settled_at: settledAt, updated_at: settledAt });
      },
      updateSettlementStatus: async (matchId, settlementStatus, updatedAt) => {
        const match = await this.byId<Match>("matches", matchId);
        if (match === null) throw new DocumentNotFoundError("matches", matchId);
        await this.db.update(this.collection("matches"), matchId, { _id: matchId, settlement_status: settlementStatus, updated_at: updatedAt });
      },
    };
    this.predictions = {
      findById: async (id) => this.byId<Prediction>("predictions", id),
      findByIds: async (predictionIds) =>
        this.findEntitiesByIds<Prediction>("predictions", predictionIds, (p) => p.prediction_id),
      findByUserAndMatch: async (userId, matchId) => this.one<Prediction>("predictions", { user_id: userId, match_id: matchId }),
      findByUserAndMatchIds: async (userId, matchIds) => {
        if (matchIds.length === 0) return [];
        const inClause = this.db.inFilter?.("match_id", matchIds);
        if (inClause === undefined) throw new Error("match_id inFilter is required");
        return this.where<Prediction>("predictions", {
          user_id: userId,
          ...inClause,
        });
      },
      findByUserAndCanonicalMatchIds: async (userId, canonicalMatchIds) => {
        const ids = uniqueIds(canonicalMatchIds);
        if (ids.length === 0) return [];
        const selected = new Map<string, Prediction>();
        const seenCanonical = new Set<string>();
        const queryByField = async (field: "canonical_match_id" | "match_id", values: readonly string[]) => {
          const rows: Prediction[] = [];
          for (const chunk of chunksOf(values, MAPPING_IN_CHUNK)) {
            const inClause = this.db.inFilter?.(field, chunk);
            if (inClause === undefined) throw new Error(`${field} inFilter is required`);
            rows.push(...await this.where<Prediction>("predictions", { user_id: userId, ...inClause }));
          }
          return rows;
        };
        for (const prediction of await queryByField("canonical_match_id", ids)) {
          selected.set(prediction.prediction_id, prediction);
          seenCanonical.add(prediction.canonical_match_id);
        }
        const missing = ids.filter((id) => !seenCanonical.has(id));
        if (missing.length > 0) {
          for (const prediction of await queryByField("match_id", missing)) {
            if (prediction.canonical_match_id !== prediction.match_id || seenCanonical.has(prediction.canonical_match_id)) continue;
            selected.set(prediction.prediction_id, prediction);
          }
        }
        return [...selected.values()];
      },
      findByCanonicalMatchIds: async (canonicalMatchIds) => this.findPredictionsByCanonicalIds(canonicalMatchIds),
      findByUserAndCanonicalMatch: async (userId, canonicalMatchId) => {
        const prediction = await this.one<Prediction>("predictions", { user_id: userId, canonical_match_id: canonicalMatchId });
        if (prediction !== null) return prediction;
        const legacy = await this.one<Prediction>("predictions", { user_id: userId, match_id: canonicalMatchId });
        return legacy?.canonical_match_id === canonicalMatchId ? legacy : null;
      },
      findByUserAndIdempotencyKey: async (userId, key) => this.one<Prediction>("predictions", { user_id: userId, idempotency_key: key }),
      findByUser: async (userId) => this.where<Prediction>("predictions", { user_id: userId }),
      findHistoryPage: async (params) => (await this.findPredictionHistoryPageWithScanResume(params)).predictions,
      findHistoryPageWithScanResume: async (params) => this.findPredictionHistoryPageWithScanResume(params),
      findByMatch: async (matchId) => this.where<Prediction>("predictions", { match_id: matchId }),
      findByCanonicalMatch: async (canonicalMatchId) => {
        const [byCanonical, legacyByMatch] = await Promise.all([
          this.where<Prediction>("predictions", { canonical_match_id: canonicalMatchId }),
          this.where<Prediction>("predictions", { match_id: canonicalMatchId }),
        ]);
        const byId = new Map<string, Prediction>();
        for (const prediction of byCanonical) {
          byId.set(prediction.prediction_id, prediction);
        }
        for (const prediction of legacyByMatch) {
          if ((prediction.canonical_match_id ?? prediction.match_id) === canonicalMatchId) {
            byId.set(prediction.prediction_id, prediction);
          }
        }
        return [...byId.values()];
      },
      countByMatchGroupedByResult: async (matchId) => {
        const collection = this.collection("predictions");
        if (this.db.countPredictionsByMatchGroupedByResult !== undefined) {
          return this.db.countPredictionsByMatchGroupedByResult({
            collection,
            canonical_match_id: matchId,
          });
        }
        const [byCanonicalDocs, matchIdDocs] = await Promise.all([
          this.db.query(collection, { canonical_match_id: matchId }),
          this.db.query(collection, { match_id: matchId }),
        ]);
        const counts = { HOME: 0, DRAW: 0, AWAY: 0 };
        const seenIds = new Set<string>();
        const accumulate = (doc: CloudBaseDocument) => {
          const id = typeof doc.prediction_id === "string" && doc.prediction_id.length > 0
            ? doc.prediction_id
            : doc._id;
          if (seenIds.has(id)) return;
          seenIds.add(id);
          const result = doc.derived_result;
          if (result === "HOME" || result === "DRAW" || result === "AWAY") {
            counts[result] += 1;
          }
        };
        for (const doc of byCanonicalDocs) {
          accumulate(doc);
        }
        for (const doc of matchIdDocs) {
          const canonical = doc.canonical_match_id;
          if (canonical !== undefined && canonical !== null && canonical !== "") continue;
          accumulate(doc);
        }
        return counts;
      },
      insert: async (prediction) => {
        assertPredictionInvariants(prediction);
        await this.add("predictions", prediction.prediction_id, prediction);
      },
      update: async (prediction) => {
        const old = await this.byId<Prediction>("predictions", prediction.prediction_id);
        if (old === null) throw new DocumentNotFoundError("predictions", prediction.prediction_id);
        if (old.user_id !== prediction.user_id || old.match_id !== prediction.match_id ||
          old.canonical_match_id !== prediction.canonical_match_id ||
          old.idempotency_key !== prediction.idempotency_key ||
          old.pred_home_score !== prediction.pred_home_score || old.pred_away_score !== prediction.pred_away_score ||
          old.derived_result !== prediction.derived_result || old.submitted_at.getTime() !== prediction.submitted_at.getTime() ||
          old.scoring_rule_version !== prediction.scoring_rule_version || old.created_at.getTime() !== prediction.created_at.getTime()) {
          throw internalError("prediction 提交事实字段不可修改");
        }
        if (prediction.applied_result_version < old.applied_result_version) throw internalError("prediction.applied_result_version 不得回退");
        assertPredictionInvariants(prediction);
        await this.update("predictions", prediction.prediction_id, prediction);
      },
    };
    this.jobLocks = {
      acquire: async (lockKey, ownerId, leaseUntil, asOf) => {
        const now = asOf ?? new Date();
        const next: JobLock = {
          schema_version: SCHEMA_VERSION,
          lock_key: lockKey,
          owner_id: ownerId,
          lease_until: leaseUntil,
          updated_at: now,
        };
        if (this.db.acquireJobLock !== undefined) {
          return this.db.acquireJobLock(
            this.collection("job_locks"),
            lockKey,
            { ...next, _id: lockKey },
            now,
          );
        }
        try {
          return await this.db.transaction(async (txDb) => {
            const repo = new CloudBaseAppRepository(this.config, txDb);
            const current = await repo.byId<JobLock>("job_locks", lockKey);
            if (current && current.lease_until.getTime() > now.getTime()) return false;
            if (current) await repo.update("job_locks", lockKey, next);
            else await repo.add("job_locks", lockKey, next);
            return true;
          });
        } catch (error) {
          if (error instanceof UniqueConstraintError || error instanceof CloudBaseDuplicateKeyError) {
            return false;
          }
          throw error;
        }
      },
      isHeld: async (lockKey, asOf) => {
        const lock = await this.byId<JobLock>("job_locks", lockKey);
        return lock !== null && lock.lease_until.getTime() > asOf.getTime();
      },
      isHeldBy: async (lockKey, ownerId, asOf) => {
        const lock = await this.byId<JobLock>("job_locks", lockKey);
        return lock !== null && lock.owner_id === ownerId && lock.lease_until.getTime() > asOf.getTime();
      },
      renew: async (lockKey, ownerId, leaseUntil, asOf) => {
        const now = asOf ?? new Date();
        if (this.db.renewJobLock !== undefined) {
          return this.db.renewJobLock(
            this.collection("job_locks"),
            lockKey,
            ownerId,
            leaseUntil,
            now,
          );
        }
        return this.db.transaction(async (txDb) => {
          const repo = new CloudBaseAppRepository(this.config, txDb);
          const current = await repo.byId<JobLock>("job_locks", lockKey);
          if (!current || current.owner_id !== ownerId || current.lease_until.getTime() <= now.getTime()) return false;
          await repo.update("job_locks", lockKey, { ...current, lease_until: leaseUntil, updated_at: new Date() });
          return true;
        });
      },
      release: async (lockKey, ownerId) => {
        if (this.db.releaseJobLock !== undefined) {
          await this.db.releaseJobLock(this.collection("job_locks"), lockKey, ownerId);
          return;
        }
        await this.db.transaction(async (txDb) => {
          const repo = new CloudBaseAppRepository(this.config, txDb);
          const current = await repo.byId<JobLock>("job_locks", lockKey);
          if (current?.owner_id === ownerId) {
            await repo.update("job_locks", lockKey, { ...current, lease_until: new Date(0), updated_at: new Date() });
          }
        });
      },
    };
    this.matchResults = {
      findByMatchAndVersion: async (matchId, version) => this.byId<MatchResult>("match_results", compositeId(matchId, version)),
      findLatestByMatch: async (matchId) => {
        const items = await this.where<MatchResult>("match_results", { match_id: matchId });
        return items.sort((a, b) => b.result_version - a.result_version)[0] ?? null;
      },
      insert: async (result) => this.db.transaction(async (txDb) => {
        assertSchemaVersionOne(result);
        const txRepo = new CloudBaseAppRepository(this.config, txDb);
        const latest = await txRepo.matchResults.findLatestByMatch(result.match_id);
        if (latest && result.result_version < latest.result_version) {
          throw new StaleResultVersionError(result.match_id, latest.result_version, result.result_version);
        }
        await txRepo.add("match_results", compositeId(result.match_id, result.result_version), result);
      }),
    };
    this.settlements = {
      findById: async (id) => this.byId<SettlementDoc>("settlements", id),
      findByIds: async (settlementIds) =>
        this.findEntitiesByIds<SettlementDoc>("settlements", settlementIds, (s) => s.settlement_id),
      findByMatch: async (matchId) => (await this.where<SettlementDoc>("settlements", { match_id: matchId })).sort((a, b) => a.result_version - b.result_version),
      findByMatchIds: async (matchIds) =>
        (await this.findByInValues<SettlementDoc>(
          "settlements",
          "match_id",
          matchIds,
          {},
          async (matchId) => this.where<SettlementDoc>("settlements", { match_id: matchId }),
        )).sort(
          (a, b) =>
            a.match_id.localeCompare(b.match_id) ||
            a.result_version - b.result_version ||
            a.rule_version.localeCompare(b.rule_version) ||
            a.settlement_id.localeCompare(b.settlement_id),
        ),
      findByMatchAndVersionAndRule: async (matchId, resultVersion, ruleVersion) => this.one<SettlementDoc>("settlements", { match_id: matchId, result_version: resultVersion, rule_version: ruleVersion }),
      findByStatus: async (status) => this.where<SettlementDoc>("settlements", { status }),
      findSettledCorrectionsPendingReeval: async () => {
        const filter: Record<string, unknown> = {
          status: "settled",
          is_correction: true,
        };
        const notCompleted = this.db.neFilter?.("level_reeval_status", "completed");
        if (notCompleted !== undefined) Object.assign(filter, notCompleted);
        const rows = await this.where<SettlementDoc>("settlements", filter);
        return notCompleted === undefined
          ? rows.filter((settlement) => settlement.level_reeval_status !== "completed")
          : rows;
      },
      insert: async (settlement) => { assertSettlementDocumentInvariant(settlement); await this.add("settlements", settlement.settlement_id, settlement); },
      update: async (settlement) => { assertSettlementDocumentInvariant(settlement); await this.update("settlements", settlement.settlement_id, settlement); },
    };
    this.settlementItems = {
      findBySettlementAndPrediction: async (settlementId, predictionId) => this.one<SettlementItem>("settlement_items", { settlement_id: settlementId, prediction_id: predictionId }),
      findBySettlement: async (settlementId) => this.where<SettlementItem>("settlement_items", { settlement_id: settlementId }),
      findBySettlementAndStatus: async (settlementId, status) => this.where<SettlementItem>("settlement_items", { settlement_id: settlementId, status }),
      findBySettlementIdsAndStatus: async (settlementIds, status) =>
        this.findByInValues<SettlementItem>(
          "settlement_items",
          "settlement_id",
          settlementIds,
          { status },
          async (settlementId) => this.where<SettlementItem>("settlement_items", { settlement_id: settlementId, status }),
        ),
      findByUserAndStatus: async (userId, status) =>
        this.where<SettlementItem>("settlement_items", { user_id: userId, status }),
      findByStatus: async (status) => this.where<SettlementItem>("settlement_items", { status }),
      findAppliedByUserBefore: async (userId, asOf) => {
        const items = await this.where<SettlementItem>("settlement_items", { user_id: userId, status: SettlementItemStatus.Applied });
        return items.filter((item) => item.applied_at !== null && item.applied_at < asOf).sort(compareDateAsc<SettlementItem>("applied_at"));
      },
      insert: async (item) => { assertSettlementItemInvariant(item); await this.add("settlement_items", compositeId(item.settlement_id, item.prediction_id), item); },
      update: async (item) => { assertSettlementItemInvariant(item); await this.update("settlement_items", compositeId(item.settlement_id, item.prediction_id), item); },
    };
    this.unlocks = {
      findByUser: async (userId) => this.where<Unlock>("unlocks", { user_id: userId }),
      findByUserAndCode: async (userId, unlockCode) => this.one<Unlock>("unlocks", { user_id: userId, unlock_code: unlockCode }),
      insert: async (unlock) => this.add("unlocks", unlock.unlock_id, unlock),
    };
    this.userSeasonStats = {
      findByUserAndSeason: async (userId, seasonId) => this.one<UserSeasonStats>("user_season_stats", { user_id: userId, level_season_id: seasonId }),
      findByUser: async (userId) => this.where<UserSeasonStats>("user_season_stats", { user_id: userId }),
      findByUserIds: async (userIds) =>
        this.groupByInField<UserSeasonStats>("user_season_stats", "user_id", userIds, (row) => row.user_id),
      findByLevelSeason: async (seasonId) => this.where<UserSeasonStats>("user_season_stats", { level_season_id: seasonId }),
      insert: async (stats) => {
        assertSeasonStatsInvariants(stats);
        await this.add("user_season_stats", compositeId(stats.user_id, stats.level_season_id), stats);
      },
      update: async (stats) => {
        assertSeasonStatsInvariants(stats);
        await this.update("user_season_stats", compositeId(stats.user_id, stats.level_season_id), stats);
      },
      findByUserAndSeasonForUpdate: async (userId, seasonId) =>
        this.byIdForUpdate<UserSeasonStats>("user_season_stats", compositeId(userId, seasonId)),
      patchFields: async (userId, seasonId, fields) => {
        await this.patchFields(
          "user_season_stats",
          compositeId(userId, seasonId),
          repositoryPatchPayload("user_season_stats", fields, { user_id: userId, level_season_id: seasonId }),
        );
      },
    };
    this.rankings = {
      findByPeriodAndUser: async (periodType, periodKey, userId) => this.one<RankingEntry>("rankings", { period_type: periodType, period_key: periodKey, user_id: userId }),
      findByPeriod: async (periodType, periodKey) => this.where<RankingEntry>("rankings", { period_type: periodType, period_key: periodKey }),
      findAll: async () => this.all<RankingEntry>("rankings"),
      findUnfinalizedWeeks: async () => this.where<RankingEntry>("rankings", { period_type: "week", is_final: false }),
      findWeekEntriesSince: async (minPeriodKey, includeUnfinalized = true) => {
        const byKey = new Map<string, RankingEntry>();
        const recentFilter: Record<string, unknown> = { period_type: "week" };
        const lower = this.db.gteFilter?.("period_key", minPeriodKey);
        if (lower !== undefined) Object.assign(recentFilter, lower);
        const recent = await this.where<RankingEntry>("rankings", recentFilter);
        for (const entry of recent) {
          if (lower !== undefined || entry.period_key >= minPeriodKey) {
            byKey.set(`${entry.period_key}|${entry.user_id}`, entry);
          }
        }
        if (includeUnfinalized) {
          const unfinalized = await this.where<RankingEntry>("rankings", {
            period_type: "week",
            is_final: false,
          });
          for (const entry of unfinalized) {
            byKey.set(`${entry.period_key}|${entry.user_id}`, entry);
          }
        }
        return [...byKey.values()];
      },
      insert: async (entry) => { assertRankingInvariants(entry); await this.add("rankings", compositeId(entry.period_type, entry.period_key, entry.user_id), entry); },
      update: async (entry) => { assertRankingInvariants(entry); await this.update("rankings", compositeId(entry.period_type, entry.period_key, entry.user_id), entry); },
      findByPeriodAndUserForUpdate: async (periodType, periodKey, userId) =>
        this.byIdForUpdate<RankingEntry>("rankings", compositeId(periodType, periodKey, userId)),
      patchFields: async (periodType, periodKey, userId, fields) => {
        await this.patchFields(
          "rankings",
          compositeId(periodType, periodKey, userId),
          repositoryPatchPayload("rankings", fields, {
            period_type: periodType,
            period_key: periodKey,
            user_id: userId,
          }),
        );
      },
      updateGlobalRank: async (periodType, periodKey, userId, globalRank, updatedAt) => {
        await this.patchFields(
          "rankings",
          compositeId(periodType, periodKey, userId),
          { global_rank: globalRank, updated_at: updatedAt },
        );
      },
    };
    this.levelHistory = {
      findByUser: async (userId) => this.where<LevelHistoryEntry>("level_history", { user_id: userId }),
      findByUserIds: async (userIds) =>
        this.groupByInField<LevelHistoryEntry>("level_history", "user_id", userIds, (row) => row.user_id),
      insert: async (entry) => { assertLevelHistoryInvariants(entry); await this.add("level_history", entry.level_history_id, entry); },
    };
    this.boardSnapshots = {
      findLatestByBoard: async (board) => this.findLatestRegularSnapshots(board),
      findLatestBySeason: async (seasonId) => this.findLatestRegularSnapshots("season", seasonId),
      findFinalBySeason: async (seasonId) => (await this.where<BoardSnapshot>("board_snapshots", { board: "season", level_season_id: seasonId, is_final: true })).sort((a, b) => a.rank - b.rank),
      listFinalSeasonIds: async () => {
        const filter = { board: "season", is_final: true };
        if (this.db.distinctQuery !== undefined) {
          const rows = await this.db.distinctQuery(
            this.collection("board_snapshots"),
            ["level_season_id", "snapshot_kind"],
            filter,
          );
          return [...new Set(
            rows
              .filter((row) => row.snapshot_kind !== "head" && typeof row.level_season_id === "string" && row.level_season_id.length > 0)
              .map((row) => row.level_season_id!),
          )].sort((a, b) => b.localeCompare(a));
        }
        return [...new Set(
          (await this.where<BoardSnapshot>("board_snapshots", filter))
            .filter((item) => item.snapshot_kind !== "head" && item.level_season_id !== null)
            .map((item) => item.level_season_id!),
        )].sort((a, b) => b.localeCompare(a));
      },
      findByBoardAndSnapshotAt: async (board, snapshotAt) => (await this.where<BoardSnapshot>("board_snapshots", { board, snapshot_at: snapshotAt })).filter((item) => item.is_final !== true),
      insert: async (snapshot) => {
        assertBoardSnapshotInvariants(snapshot);
        await this.add("board_snapshots", compositeId(snapshot.board, snapshot.snapshot_at.toISOString(), snapshot.user_id), snapshot);
      },
    };
    this.groups = {
      findById: async (id) => this.byId<Group>("groups", id),
      findByOwner: async (ownerId) => this.where<Group>("groups", { owner_user_id: ownerId }),
      findByInviteCode: async (inviteCode) => this.one<Group>("groups", { invite_code: inviteCode }),
      insert: async (group) => { assertGroupInvariants(group); await this.add("groups", group.group_id, group); },
      update: async (group) => { assertGroupInvariants(group); await this.update("groups", group.group_id, group); },
      findByIdForUpdate: async (groupId) => this.byIdForUpdate<Group>("groups", groupId),
      patchFields: async (groupId, fields) => {
        await this.patchFields("groups", groupId, repositoryPatchPayload("groups", fields, { group_id: groupId }));
      },
    };
    this.groupMembers = {
      findByGroupAndUser: async (groupId, userId) => this.byId<GroupMember>("group_members", compositeId(groupId, userId)),
      findByGroup: async (groupId) => this.where<GroupMember>("group_members", { group_id: groupId }),
      findByUser: async (userId) => this.where<GroupMember>("group_members", { user_id: userId }),
      insert: async (member) => { assertGroupMemberInvariants(member); await this.add("group_members", compositeId(member.group_id, member.user_id), member); },
      update: async (member) => { assertGroupMemberInvariants(member); await this.update("group_members", compositeId(member.group_id, member.user_id), member); },
    };
  }

  transactionQuery(): PostgresQueryFn | null {
    const db = this.db as { transactionQuery?: () => PostgresQueryFn | null };
    return typeof db.transactionQuery === "function" ? db.transactionQuery() : null;
  }

  async withTransaction<T>(
    work: (tx: UnitOfWork) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const wrapped = (txDb: CloudBaseDb) => work(new CloudBaseAppRepository(this.config, txDb));
    return options === undefined
      ? this.db.transaction(wrapped)
      : this.db.transaction(wrapped, options);
  }

  async savepoint<T>(work: (tx: UnitOfWork) => Promise<T>): Promise<T> {
    return this.db.transaction((txDb) => work(new CloudBaseAppRepository(this.config, txDb)));
  }

  private collection(name: string): string {
    return cloudBaseCollectionName(this.config.resource_namespace, name);
  }

  private async findPredictionHistoryPageWithScanResume(params: {
    user_id: string;
    league_id: string | null;
    season_id: string | null;
    cursor: { submitted_at: Date; prediction_id: string } | null;
    limit: number;
  }): Promise<PredictionHistoryPageResult> {
    if (this.db.findPredictionHistoryPage !== undefined) {
      // 微信适配器：user_id/游标/排序/limit 下推；联赛赛季与 superseded_by 仍按批在应用层过滤。
      const page = await this.db.findPredictionHistoryPage({
        predictions_collection: this.collection("predictions"),
        matches_collection: this.collection("matches"),
        user_id: params.user_id,
        league_id: params.league_id,
        season_id: params.season_id,
        cursor: params.cursor,
        limit: params.limit,
      });
      return {
        predictions: page.documents.map((document) => withoutId<Prediction>("predictions", document)),
        exhausted: page.exhausted,
        resume_cursor: page.resumeCursor,
      };
    }
    // 退化路径：适配器未实现专用分页时，取该用户预测后在应用内按有效比赛过滤、排序、截断。
    const predictions = await this.where<Prediction>("predictions", { user_id: params.user_id });
    const matches = await this.all<Match>("matches");
    const matchesById = new Map(matches.map((match) => [match.match_id, match]));
    return {
      predictions: selectPredictionHistoryPage(predictions, matchesById, params),
      exhausted: true,
      resume_cursor: null,
    };
  }

  private async byId<T>(name: string, id: string): Promise<T | null> {
    const doc = await this.db.get(this.collection(name), id);
    return doc === null ? null : withoutId<T>(name, doc);
  }

  private async byIdForUpdate<T>(name: string, id: string): Promise<T | null> {
    if (this.db.getForUpdate === undefined) throw new Error("getForUpdate is not implemented");
    const doc = await this.db.getForUpdate(this.collection(name), id);
    return doc === null ? null : withoutId<T>(name, doc);
  }

  private async all<T>(name: string): Promise<T[]> {
    return (await this.db.query(this.collection(name))).map((doc) => withoutId<T>(name, doc));
  }

  private async where<T>(
    name: string,
    filter: Record<string, unknown>,
    options?: CloudBaseQueryOptions,
  ): Promise<T[]> {
    return (await this.db.query(this.collection(name), filter, options))
      .map((doc) => withoutId<T>(name, doc));
  }

  /**
   * RP09：按窗口片段分别查询，合并去重后再走 selectActiveWindow。
   */
  private async findActiveWindow(query: ActiveWindowQuery): Promise<Match[]> {
    const collected = new Map<string, Match>();
    for (const fragment of buildActiveWindowFilters(query)) {
      const filter: Record<string, unknown> = {
        ...fragment.equals,
        ...(fragment.supersededByNull ? { superseded_by: null } : {}),
      };
      if (fragment.kickoffAtGte !== undefined) {
        const range = this.db.gteFilter?.("kickoff_at", fragment.kickoffAtGte);
        if (range !== undefined) Object.assign(filter, range);
      }
      if (fragment.kickoffAtLte !== undefined) {
        const range = this.db.lteFilter?.("kickoff_at", fragment.kickoffAtLte);
        if (range !== undefined) {
          const lower = filter.kickoff_at as { and?: (other: unknown) => unknown } | undefined;
          if (lower !== undefined) {
            filter.kickoff_at = typeof lower.and === "function"
              ? lower.and(range.kickoff_at)
              : { ...lower, ...range.kickoff_at as object };
          } else {
            Object.assign(filter, range);
          }
        }
      }
      if (query.jobType !== "stale_recovery" || query.after == null) {
        const page = await this.where<Match>("matches", filter, {
          order_by: "kickoff_at",
          direction: query.jobType === "stale_recovery" ? "asc" : "desc",
          ...(query.jobType === "stale_recovery"
            ? {
                order_bys: [
                  { field: "kickoff_at", direction: "asc" as const },
                  { field: "match_id", direction: "asc" as const },
                ],
              }
            : {}),
          limit: query.limit,
        });
        for (const match of page) collected.set(match.match_id, match);
        continue;
      }
      const pageSize = Math.max(query.limit, 1);
      const fragmentRows: Match[] = [];
      let offset = 0;
      for (;;) {
        const page = await this.where<Match>("matches", filter, {
          order_by: "kickoff_at",
          order_bys: [
            { field: "kickoff_at", direction: "asc" },
            { field: "match_id", direction: "asc" },
          ],
          limit: pageSize,
          offset,
        });
        if (page.length === 0) break;
        for (const match of page) {
          collected.set(match.match_id, match);
          fragmentRows.push(match);
        }
        const selectedInFragment = selectActiveWindow(fragmentRows, query);
        if (selectedInFragment.length >= query.limit || page.length < pageSize) break;
        offset += page.length;
      }
    }
    return selectActiveWindow(collected.values(), query);
  }

  private async findByKickoffWindow(query: {
    from: Date;
    to: Date;
    league_id?: string | null;
    status?: string | null;
    control_mode?: "auto" | "manual" | null;
    limit: number;
  }): Promise<Match[]> {
    const filter: Record<string, unknown> = { superseded_by: null };
    if (query.league_id != null) {
      filter.league_id = query.league_id;
    }
    if (query.status != null) {
      filter.match_status = query.status;
    }
    if (query.control_mode === "manual") {
      filter.control_mode = "manual";
    }
    const lower = this.db.gteFilter?.("kickoff_at", query.from);
    const upper = this.db.lteFilter?.("kickoff_at", query.to);
    if (lower !== undefined) Object.assign(filter, lower);
    if (upper !== undefined) {
      const current = filter.kickoff_at as { and?: (other: unknown) => unknown } | undefined;
      if (current !== undefined) {
        filter.kickoff_at = typeof current.and === "function"
          ? current.and(upper.kickoff_at)
          : { ...current, ...upper.kickoff_at as object };
      } else {
        Object.assign(filter, upper);
      }
    }
    const rows = await this.where<Match>("matches", filter, {
      order_by: "kickoff_at",
      direction: "desc",
      limit: query.limit,
    });
    return rows.filter(
      (match) =>
        (query.league_id == null || match.league_id === query.league_id) &&
        (query.status == null || match.match_status === query.status) &&
        (query.control_mode == null ||
          (query.control_mode === "manual"
            ? match.control_mode === "manual"
            : match.control_mode !== "manual")) &&
        match.kickoff_at.getTime() >= query.from.getTime() &&
        match.kickoff_at.getTime() <= query.to.getTime(),
    );
  }

  private async findDueByNextPollAt(
    now: Date,
    options?: { includeMissingNextPollAt?: boolean },
  ): Promise<Match[]> {
    const includeMissingNextPollAt = options?.includeMissingNextPollAt !== false;
    const dedicated = this.db.findDueMatchesByNextPollAt;
    let rows: Match[];
    let legacy: Match[] = [];
    if (dedicated !== undefined) {
      // PostgreSQL 单条 OR 查询：到期 OR 缺失 next_poll_at 且 scheduled/live 且已开球。
      const documents = await dedicated.call(this.db, {
        collection: this.collection("matches"),
        now,
        includeMissingNextPollAt,
      });
      rows = documents.map((document) => withoutId<Match>("matches", document));
    } else {
      const range = this.db.lteFilter?.("next_poll_at", now);
      rows = range === undefined
        ? await this.where<Match>("matches", {})
        : await this.where<Match>("matches", range);
      // 范围条件下推匹配不到缺失 next_poll_at。默认另查开球已到的 scheduled/live；显式 false 时不做该兜底。
      legacy = !includeMissingNextPollAt || range === undefined
        ? []
        : await this.findMatchesMissingNextPollAt(now);
    }
    const nowMs = now.getTime();
    const seen = new Set<string>();
    const merged: Match[] = [];
    for (const match of [...rows, ...legacy]) {
      if (seen.has(match.match_id)) continue;
      seen.add(match.match_id);
      merged.push(match);
    }
    return merged
      .filter((match) => isDueByNextPollAt(match, nowMs, includeMissingNextPollAt))
      .sort(compareDueByNextPollAt);
  }

  private async findMatchesMissingNextPollAt(now: Date): Promise<Match[]> {
    const kickoffRange = this.db.lteFilter?.("kickoff_at", now);
    const groups = await Promise.all([MatchStatus.Scheduled, MatchStatus.Live].map(async (status) => {
      const filter: Record<string, unknown> = { match_status: status };
      if (kickoffRange !== undefined) Object.assign(filter, kickoffRange);
      return this.where<Match>("matches", filter);
    }));
    return groups.flat();
  }

  private async findEarliestNextPollAt(after: Date): Promise<Date | null> {
    const dedicated = this.db.findEarliestNextPollAt;
    if (dedicated !== undefined) {
      const result = await dedicated.call(this.db, { collection: this.collection("matches"), after });
      return result === null ? null : result instanceof Date ? result : new Date(String(result));
    }
    const range = this.db.gteFilter?.("next_poll_at", after);
    const rows = await this.where<Match>("matches", range ?? {}, {
      order_by: "next_poll_at",
      direction: "asc",
    });
    const afterMs = after.getTime();
    let earliest: Date | null = null;
    for (const match of rows) {
      if (match.superseded_by != null || !(match.next_poll_at instanceof Date)) continue;
      const nextPollMs = match.next_poll_at.getTime();
      if (nextPollMs <= afterMs) continue;
      if (earliest === null || nextPollMs < earliest.getTime()) earliest = match.next_poll_at;
    }
    return earliest;
  }

  private async findEarliestChampionPollAt(after: Date): Promise<Date | null> {
    const dedicated = this.db.findEarliestChampionPollAt;
    if (dedicated !== undefined) {
      const result = await dedicated.call(this.db, { collection: this.collection("league_seasons"), after });
      return result === null ? null : result instanceof Date ? result : new Date(String(result));
    }
    const rows = await this.where<LeagueSeason>("league_seasons", { completion_status: "completed" });
    const afterMs = after.getTime();
    let earliest: Date | null = null;
    for (const season of rows) {
      if (
        !isSupportedLeagueId(season.league_id) ||
        season.champion_source === "manual" ||
        season.champion_status === "confirmed" ||
        season.champion_status === "needs_review"
      ) continue;
      const nextPollAt = season.champion_next_poll_at;
      if (!(nextPollAt instanceof Date) || nextPollAt.getTime() <= afterMs) {
        return new Date(afterMs);
      }
      if (earliest === null || nextPollAt.getTime() < earliest.getTime()) earliest = nextPollAt;
    }
    return earliest;
  }

  private async findMissingNextPollAt(): Promise<Match[]> {
    const groups = await Promise.all([MatchStatus.Scheduled, MatchStatus.Live].map((status) =>
      this.where<Match>("matches", { match_status: status })));
    return groups
      .flat()
      .filter((match) => match.superseded_by == null && match.next_poll_at == null)
      .sort(compareDueByNextPollAt);
  }

  /**
   * CloudBase query 只支持等值 filter，不能 $in / 字段间比较。
   * 按每个非终态 settlement_status 各发一次有上限的小查询，远小于原来的全量赛季读取。
   * kickoff_at 可能落库为 Date 或可比较时间串，合并后再按 kickoff_at/match_id 排序裁剪。
   * after 非空时用 offset 推进，避免游标前的历史页把本页挤空。
   */
  private async findSettlementTodos(query: SettlementTodoQuery): Promise<Match[]> {
    const collected = new Map<string, Match>();
    await Promise.all(
      SETTLEMENT_TODO_STATUSES.map(async (status) => {
        const pageSize = Math.max(query.limit, 1);
        let offset = 0;
        for (;;) {
          const page = await this.where<Match>(
            "matches",
            { match_status: MatchStatus.Finished, settlement_status: status },
            { order_by: "kickoff_at", limit: pageSize, offset },
          );
          if (page.length === 0) break;
          for (const match of page) collected.set(match.match_id, match);
          const selected = selectSettlementTodos(collected.values(), query);
          if (selected.length >= query.limit || page.length < pageSize) return;
          offset += page.length;
        }
      }),
    );
    return selectSettlementTodos(collected.values(), query);
  }

  private async findLatestRegularSnapshots(
    board: BoardSnapshot["board"],
    levelSeasonId?: string,
  ): Promise<BoardSnapshot[]> {
    if (this.db.findLatestRegularBoardSnapshot !== undefined) {
      const docs = await this.db.findLatestRegularBoardSnapshot({
        collection: this.collection("board_snapshots"),
        board,
        ...(levelSeasonId === undefined ? {} : { level_season_id: levelSeasonId }),
      });
      return docs
        .map((doc) => withoutId<BoardSnapshot>("board_snapshots", doc))
        .filter((item) => item.is_final !== true)
        .sort((a, b) => a.rank - b.rank);
    }
    const baseFilter: Record<string, unknown> = levelSeasonId === undefined
      ? { board }
      : { board, level_season_id: levelSeasonId };
    const pageSize = 100;
    const latestWithFilter = async (
      filter: Record<string, unknown>,
    ): Promise<{ latestRow: BoardSnapshot } | null> => {
      let offset = 0;
      for (;;) {
        const page = await this.where<BoardSnapshot>(
          "board_snapshots",
          filter,
          { order_by: "snapshot_at", direction: "desc", limit: pageSize, offset },
        );
        const latestRow = page.find((item) => item.is_final !== true);
        if (latestRow !== undefined) return { latestRow };
        if (page.length < pageSize) return null;
        offset += page.length;
      }
    };
    // 优先把 is_final=false 下推，避免终榜行挤占分页窗口；仅 legacy 缺失字段时回退。
    const latest = await latestWithFilter({ ...baseFilter, is_final: false })
      ?? await latestWithFilter(baseFilter);
    if (latest === null) return [];
    return (await this.where<BoardSnapshot>("board_snapshots", {
      ...baseFilter,
      snapshot_at: latest.latestRow.snapshot_at,
    }))
      .filter((item) => item.is_final !== true)
      .sort((a, b) => a.rank - b.rank);
  }

  /**
   * 兜底扫描：finished 且非 voided。
   * - 支持专有 PG 游标查询时直接 `(kickoff_at, match_id) > ($1, $2)` 单次定位；
   * - 退化路径在有 after 时下推 `kickoff_at >= after.kickoff_at` 避免从头重扫历史。
   */
  private async findSettlementFallbackPage(query: SettlementTodoQuery): Promise<Match[]> {
    if (this.db.findSettlementFallbackPage !== undefined) {
      const docs = await this.db.findSettlementFallbackPage({
        collection: this.collection("matches"),
        limit: query.limit,
        after: query.after ?? null,
      });
      return docs.map((doc) => coerceMatchKickoff(withoutId<Match>("matches", doc)));
    }
    const collected: Match[] = [];
    const seen = new Set<string>();
    const pageSize = Math.max(query.limit, 1);
    const baseFilter: Record<string, unknown> = { match_status: MatchStatus.Finished };
    if (query.after != null) {
      const range = this.db.gteFilter?.("kickoff_at", query.after.kickoff_at);
      if (range !== undefined) Object.assign(baseFilter, range);
    }
    let offset = 0;
    for (;;) {
      const page = await this.where<Match>(
        "matches",
        baseFilter,
        {
          order_by: "kickoff_at",
          order_bys: [
            { field: "kickoff_at", direction: "asc" },
            { field: "match_id", direction: "asc" },
          ],
          limit: pageSize,
          offset,
        },
      );
      if (page.length === 0) break;
      for (const match of page) {
        if (seen.has(match.match_id)) continue;
        seen.add(match.match_id);
        collected.push(match);
      }
      const selected = selectSettlementFallbackPage(collected, query);
      if (selected.length >= query.limit || page.length < pageSize) return selected;
      offset += page.length;
    }
    return selectSettlementFallbackPage(collected, query);
  }

  private async one<T>(name: string, filter: Record<string, unknown>): Promise<T | null> {
    return (await this.where<T>(name, filter))[0] ?? null;
  }

  private async findByInValues<T>(
    collection: string,
    field: string,
    valuesInput: readonly string[],
    extraFilter: Record<string, unknown>,
    fallbackSingle: (value: string) => Promise<T[]>,
  ): Promise<T[]> {
    const values = uniqueIds(valuesInput);
    if (values.length === 0) return [];
    const results: T[] = [];
    if (this.db.inFilter === undefined) {
      for (const value of values) results.push(...(await fallbackSingle(value)));
      return results;
    }
    for (const chunk of chunksOf(values, MAPPING_IN_CHUNK)) {
      const inClause = this.db.inFilter(field, chunk);
      if (inClause === undefined) {
        for (const value of chunk) results.push(...(await fallbackSingle(value)));
        continue;
      }
      results.push(...(await this.where<T>(collection, { ...extraFilter, ...inClause })));
    }
    return results;
  }

  private async findEntitiesByIds<T>(
    collection: string,
    idsInput: readonly string[],
    idOf: (row: T) => string,
  ): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    const rows = await this.findByInValues<T>(
      collection,
      "_id",
      idsInput,
      {},
      async (id) => {
        const doc = await this.byId<T>(collection, id);
        return doc === null ? [] : [doc];
      },
    );
    for (const row of rows) {
      found.set(idOf(row), row);
    }
    return found;
  }

  private async groupByInField<T>(
    collection: string,
    field: string,
    keysInput: readonly string[],
    keyOf: (row: T) => string,
  ): Promise<Map<string, T[]>> {
    const grouped = new Map<string, T[]>();
    const keys = uniqueIds(keysInput);
    for (const key of keys) grouped.set(key, []);
    if (keys.length === 0) return grouped;
    const rows = await this.findByInValues<T>(
      collection,
      field,
      keys,
      {},
      async (key) => this.where<T>(collection, { [field]: key }),
    );
    for (const row of rows) {
      grouped.get(keyOf(row))?.push(row);
    }
    return grouped;
  }

  private async findPredictionsByCanonicalIds(canonicalMatchIds: readonly string[]): Promise<Prediction[]> {
    const ids = uniqueIds(canonicalMatchIds);
    if (ids.length === 0) return [];
    const idSet = new Set(ids);
    const byId = new Map<string, Prediction>();
    const [byCanonical, legacyByMatch] = await Promise.all([
      this.findByInValues<Prediction>(
        "predictions",
        "canonical_match_id",
        ids,
        {},
        async (id) => this.where<Prediction>("predictions", { canonical_match_id: id }),
      ),
      this.findByInValues<Prediction>(
        "predictions",
        "match_id",
        ids,
        {},
        async (id) => this.where<Prediction>("predictions", { match_id: id }),
      ),
    ]);
    for (const prediction of byCanonical) {
      byId.set(prediction.prediction_id, prediction);
    }
    for (const prediction of legacyByMatch) {
      if (idSet.has(prediction.canonical_match_id ?? prediction.match_id)) {
        byId.set(prediction.prediction_id, prediction);
      }
    }
    return [...byId.values()];
  }

  private async findMappingsByExternalIds<T extends { provider_match_id?: string; provider_team_id?: string }>(
    collection: "match_provider_mappings" | "team_provider_mappings",
    idField: "provider_match_id" | "provider_team_id",
    provider: string,
    externalIds: readonly string[],
  ): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    const rows = await this.findByInValues<T>(
      collection,
      idField,
      externalIds,
      { provider },
      async (id) => {
        const row = await this.one<T>(collection, { provider, [idField]: id });
        return row === null ? [] : [row];
      },
    );
    for (const row of rows) {
      const key = row[idField];
      if (typeof key === "string") found.set(key, row);
    }
    return found;
  }

  private async add<T extends EntityDoc>(name: string, id: string, value: T): Promise<void> {
    assertSchemaVersionOne(value);
    try {
      await this.db.add(this.collection(name), id, { ...value, _id: id });
    } catch (error) {
      if (error instanceof CloudBaseDuplicateKeyError) {
        const deterministicIndex = DETERMINISTIC_ID_INDEXES[name];
        if (error.indexName.startsWith("pk_") && deterministicIndex !== undefined) {
          const fields = value as unknown as Record<string, unknown>;
          throw new UniqueConstraintError(
            name,
            deterministicIndex.name,
            Object.fromEntries(deterministicIndex.fields.map((field) => [field, fields[field]])),
          );
        }
        throw new UniqueConstraintError(name, error.indexName, error.key);
      }
      throw error;
    }
  }

  private async update<T extends EntityDoc>(name: string, id: string, value: T): Promise<void> {
    assertSchemaVersionOne(value);
    try {
      await this.db.update(this.collection(name), id, { ...value, _id: id });
    } catch (error) {
      if (error instanceof CloudBaseDocumentNotFoundError) throw new DocumentNotFoundError(name, id);
      if (error instanceof CloudBaseDuplicateKeyError) throw new UniqueConstraintError(name, error.indexName, error.key);
      throw error;
    }
  }

  private async patchFields(
    name: string,
    id: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (this.db.patch !== undefined) {
        await this.db.patch(this.collection(name), id, fields);
      } else {
        await this.db.update(this.collection(name), id, fields as CloudBaseDocument);
      }
    } catch (error) {
      if (error instanceof CloudBaseDocumentNotFoundError) throw new DocumentNotFoundError(name, id);
      if (error instanceof CloudBaseDuplicateKeyError) throw new UniqueConstraintError(name, error.indexName, error.key);
      throw error;
    }
  }

  private async findAnomalyPage(query: AdminAnomalyPageQuery): Promise<AdminAnomalyPage> {
    const fetchLimit = query.limit + 1;
    if (this.db.findAnomalyPage !== undefined) {
      const items = (await this.db.findAnomalyPage({
        collection: this.collection("anomalies"),
        status: query.status,
        blocking: query.blocking,
        after: query.after,
        limit: fetchLimit,
      })).map((doc) => withoutId<Anomaly>("anomalies", doc));
      return { items: items.slice(0, query.limit), has_more: items.length > query.limit };
    }
    const items = (await this.all<Anomaly>("anomalies"))
      .filter((item) => query.status === null || item.status === query.status)
      .filter((item) => query.blocking === null || item.blocking === query.blocking)
      .filter((item) => query.after === null || item.last_seen_at < query.after.last_seen_at ||
        (item.last_seen_at.getTime() === query.after.last_seen_at.getTime() && item.anomaly_id < query.after.anomaly_id))
      .sort(compareDateDesc<Anomaly>("last_seen_at", "anomaly_id"));
    return { items: items.slice(0, query.limit), has_more: items.length > query.limit };
  }

  private async findAuditLogPage(query: AdminAuditLogPageQuery): Promise<AdminAuditLogPage> {
    const fetchLimit = query.limit + 1;
    if (this.db.findAuditLogPage !== undefined) {
      const items = (await this.db.findAuditLogPage({
        collection: this.collection("admin_audit_logs"),
        action: query.action,
        entity_type: query.entity_type,
        entity_id: query.entity_id,
        after: query.after,
        limit: fetchLimit,
      })).map((doc) => withoutId<AdminAuditLog>("admin_audit_logs", doc));
      return { items: items.slice(0, query.limit), has_more: items.length > query.limit };
    }
    const filter: Record<string, unknown> = {};
    if (query.action !== null) filter.action = query.action;
    if (query.entity_type !== null) filter.entity_type = query.entity_type;
    if (query.entity_id !== null) filter.entity_id = query.entity_id;
    const items = (await this.where<AdminAuditLog>("admin_audit_logs", filter))
      .filter((item) => query.after === null || item.created_at < query.after.created_at ||
        (item.created_at.getTime() === query.after.created_at.getTime() && item.audit_id < query.after.audit_id))
      .sort(compareDateDesc<AdminAuditLog>("created_at", "audit_id"));
    return { items: items.slice(0, query.limit), has_more: items.length > query.limit };
  }
}

export function cloudBaseRepositoryUnitOfWork(repo: AppRepository): UnitOfWork {
  return repo;
}
