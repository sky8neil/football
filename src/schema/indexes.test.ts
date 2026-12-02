import { describe, expect, it } from "vitest";
import { COLLECTION_DEFINITIONS } from "./collections.js";
import { QUERY_INDEXES, UNIQUE_INDEXES, type IndexDef } from "./indexes.js";

function keyOf(index: IndexDef): string {
  return `${index.collection}|${index.name}|${index.fields.join(",")}|${index.unique ? "u" : "q"}`;
}

describe("第 22 节数据库索引定义", () => {
  it("唯一索引完整覆盖规范 22.1 冻结集合", () => {
    const expected: Array<Omit<IndexDef, never>> = [
      { collection: "users", name: "uk_openid", fields: ["openid"], unique: true },
      {
        collection: "user_season_stats",
        name: "uk_user_season",
        fields: ["user_id", "level_season_id"],
        unique: true,
      },
      {
        collection: "team_provider_mappings",
        name: "uk_provider_team",
        fields: ["provider", "provider_team_id"],
        unique: true,
      },
      {
        collection: "match_provider_mappings",
        name: "uk_provider_match",
        fields: ["provider", "provider_match_id"],
        unique: true,
      },
      {
        collection: "match_results",
        name: "uk_match_result_version",
        fields: ["match_id", "result_version"],
        unique: true,
      },
      {
        collection: "predictions",
        name: "uk_user_match",
        fields: ["user_id", "match_id"],
        unique: true,
      },
      {
        collection: "predictions",
        name: "uk_user_canonical_match",
        fields: ["user_id", "canonical_match_id"],
        unique: true,
      },
      {
        collection: "predictions",
        name: "uk_user_idempotency",
        fields: ["user_id", "idempotency_key"],
        unique: true,
      },
      {
        collection: "rankings",
        name: "uk_period_user",
        fields: ["period_type", "period_key", "user_id"],
        unique: true,
      },
      {
        collection: "settlements",
        name: "uk_match_version_rule",
        fields: ["match_id", "result_version", "rule_version"],
        unique: true,
      },
      {
        collection: "settlement_items",
        name: "uk_settlement_prediction",
        fields: ["settlement_id", "prediction_id"],
        unique: true,
      },
      {
        collection: "unlocks",
        name: "uk_user_unlock_code",
        fields: ["user_id", "unlock_code"],
        unique: true,
      },
      { collection: "admins", name: "uk_admin_openid", fields: ["openid"], unique: true },
      {
        collection: "anomalies",
        name: "uk_anomaly_key",
        fields: ["anomaly_key"],
        unique: true,
      },
      { collection: "job_locks", name: "uk_lock_key", fields: ["lock_key"], unique: true },
      {
        collection: "deleted_openid_mappings",
        name: "uk_deleted_openid",
        fields: ["original_openid"],
        unique: true,
      },
      {
        collection: "board_snapshots",
        name: "uk_board_snapshot_user",
        fields: ["board", "snapshot_at", "user_id"],
        unique: true,
      },
      {
        collection: "groups",
        name: "uk_invite_code",
        fields: ["invite_code"],
        unique: true,
      },
      {
        collection: "group_members",
        name: "uk_group_user",
        fields: ["group_id", "user_id"],
        unique: true,
      },
    ];

    const actualKeys = new Set(UNIQUE_INDEXES.map(keyOf));
    for (const item of expected) {
      expect(actualKeys.has(keyOf(item))).toBe(true);
    }
    expect(UNIQUE_INDEXES.every((item) => item.unique)).toBe(true);
  });

  it("普通查询索引至少覆盖规范 22.2 冻结集合", () => {
    const expected: IndexDef[] = [
      {
        collection: "matches",
        name: "ix_matches_league_season_kickoff",
        fields: ["league_id", "season_id", "kickoff_at"],
        unique: false,
      },
      {
        collection: "matches",
        name: "ix_matches_status_kickoff",
        fields: ["match_status", "kickoff_at", "match_id"],
        unique: false,
      },
      {
        collection: "matches",
        name: "ix_matches_settlement_kickoff",
        fields: ["settlement_status", "kickoff_at"],
        unique: false,
      },
      {
        collection: "matches",
        name: "ix_matches_season_kickoff",
        fields: ["season_id", "kickoff_at"],
        unique: false,
      },
      {
        collection: "matches",
        name: "ix_matches_league_season_round",
        fields: ["league_id", "season_id", "round_id"],
        unique: false,
      },
      {
        collection: "matches",
        name: "ix_matches_canonical_match",
        fields: ["canonical_match_id"],
        unique: false,
      },
      {
        collection: "matches",
        name: "ix_matches_settlement_status_finish",
        fields: ["settlement_status", "finish_detected_at"],
        unique: false,
      },
      {
        collection: "predictions",
        name: "ix_predictions_user_submitted",
        fields: ["user_id", "submitted_at:desc"],
        unique: false,
      },
      {
        collection: "predictions",
        name: "ix_predictions_user_submitted_id",
        fields: ["user_id", "submitted_at:desc", "prediction_id:desc"],
        unique: false,
      },
      {
        collection: "predictions",
        name: "ix_predictions_match",
        fields: ["match_id"],
        unique: false,
      },
      {
        collection: "predictions",
        name: "ix_predictions_canonical_match",
        fields: ["canonical_match_id"],
        unique: false,
      },
      {
        collection: "rankings",
        name: "ix_rankings_period_rank",
        fields: ["period_type", "period_key", "global_rank"],
        unique: false,
      },
      {
        collection: "rankings",
        name: "ix_rankings_period_score",
        fields: ["period_type", "period_key", "period_score:desc"],
        unique: false,
      },
      {
        collection: "rankings",
        name: "ix_rankings_period_final",
        fields: ["period_type", "is_final", "period_key"],
        unique: false,
      },
      {
        collection: "settlements",
        name: "ix_settlements_match_version",
        fields: ["match_id", "result_version"],
        unique: false,
      },
      {
        collection: "settlements",
        name: "ix_settlements_status_updated",
        fields: ["status", "updated_at"],
        unique: false,
      },
      {
        collection: "settlement_items",
        name: "ix_items_settlement_status",
        fields: ["settlement_id", "status"],
        unique: false,
      },
      {
        collection: "settlement_items",
        name: "ix_items_user_created",
        fields: ["user_id", "created_at"],
        unique: false,
      },
      {
        collection: "level_history",
        name: "ix_level_history_user_changed",
        fields: ["user_id", "changed_at:desc"],
        unique: false,
      },
      {
        collection: "level_history",
        name: "ix_level_history_user_scope_season",
        fields: ["user_id", "scope", "level_season_id", "changed_at:desc"],
        unique: false,
      },
      {
        collection: "user_season_stats",
        name: "ix_user_season_level",
        fields: ["level_season_id", "level:desc"],
        unique: false,
      },
      {
        collection: "board_snapshots",
        name: "ix_board_snapshots_rank",
        fields: ["board", "snapshot_at:desc", "rank"],
        unique: false,
      },
      {
        collection: "board_snapshots",
        name: "ix_board_snapshots_user",
        fields: ["board", "user_id", "snapshot_at:desc"],
        unique: false,
      },
      {
        collection: "board_snapshots",
        name: "ix_board_snapshots_season_final",
        fields: ["board", "is_final", "level_season_id", "snapshot_at:desc"],
        unique: false,
      },
      {
        collection: "groups",
        name: "ix_groups_owner_status",
        fields: ["owner_user_id", "status"],
        unique: false,
      },
      {
        collection: "group_members",
        name: "ix_group_members_user_status",
        fields: ["user_id", "status"],
        unique: false,
      },
      {
        collection: "group_members",
        name: "ix_group_members_group_status",
        fields: ["group_id", "status"],
        unique: false,
      },
      {
        collection: "provider_snapshots",
        name: "ix_snapshots_entity",
        fields: ["entity_type", "entity_id", "created_at:desc"],
        unique: false,
      },
      {
        collection: "provider_snapshots",
        name: "ix_snapshots_created_at",
        fields: ["created_at"],
        unique: false,
      },
      {
        collection: "provider_usage",
        name: "ix_provider_usage_source_bucket",
        fields: ["source_id", "bucket_type", "bucket_start"],
        unique: false,
      },
      {
        collection: "provider_usage",
        name: "ix_provider_usage_bucket_start",
        fields: ["bucket_type", "bucket_start"],
        unique: false,
      },
      {
        collection: "sync_logs",
        name: "ix_sync_logs_type_started",
        fields: ["job_type", "started_at:desc"],
        unique: false,
      },
      {
        collection: "sync_logs",
        name: "ix_sync_logs_started_at",
        fields: ["started_at"],
        unique: false,
      },
      {
        collection: "admin_audit_logs",
        name: "ix_audit_entity",
        fields: ["entity_type", "entity_id", "created_at:desc"],
        unique: false,
      },
    ];

    const actualKeys = new Set(QUERY_INDEXES.map(keyOf));
    for (const item of expected) {
      expect(actualKeys.has(keyOf(item))).toBe(true);
    }
    expect(QUERY_INDEXES.every((item) => item.unique === false)).toBe(true);

    const keyPatterns = new Set<string>();
    for (const index of [...UNIQUE_INDEXES, ...QUERY_INDEXES]) {
      const pattern = `${index.collection}|${index.fields.join(",")}`;
      expect(keyPatterns.has(pattern), `duplicate index key pattern: ${pattern}`).toBe(false);
      keyPatterns.add(pattern);
    }
  });

  it("result_reviews 索引 review_id 唯一、(status, created_at desc) 与 match_id，且字段在集合顶层", () => {
    expect(UNIQUE_INDEXES.filter((item) => item.collection === "result_reviews")).toEqual([
      {
        collection: "result_reviews",
        name: "uk_result_reviews_review_id",
        fields: ["review_id"],
        unique: true,
      },
    ]);
    expect(QUERY_INDEXES.filter((item) => item.collection === "result_reviews")).toEqual([
      {
        collection: "result_reviews",
        name: "ix_result_reviews_status_created",
        fields: ["status", "created_at:desc"],
        unique: false,
      },
      {
        collection: "result_reviews",
        name: "ix_result_reviews_match",
        fields: ["match_id"],
        unique: false,
      },
    ]);
    const fields = COLLECTION_DEFINITIONS.find((item) => item.collection === "result_reviews")?.fields;
    expect(fields?.review_id).toMatchObject({ type: "string", unique: true });
    expect(fields?.status?.type).toBe("string");
    expect(fields?.created_at?.type).toBe("date");
    expect(fields?.match_id?.type).toBe("string");
    expect(fields?.frozen_score?.fields?.frozen_at?.type).toBe("date");
    expect(fields?.observed_score?.fields?.observed_at?.type).toBe("date");
  });

  it("matches.next_poll_at 查询索引存在，且字段是集合顶层 date", () => {
    const named = QUERY_INDEXES.filter((item) => item.name === "ix_matches_next_poll_at");
    expect(named).toEqual([
      {
        collection: "matches",
        name: "ix_matches_next_poll_at",
        fields: ["next_poll_at"],
        unique: false,
      },
    ]);

    const index = named[0]!;
    const definition = COLLECTION_DEFINITIONS.find((item) => item.collection === index.collection);
    expect(definition).toBeDefined();
    for (const raw of index.fields) {
      expect(raw.endsWith(":desc")).toBe(false);
      const spec = definition?.fields[raw];
      expect(spec, raw).toBeDefined();
      expect(spec?.type).toBe("date");
    }
    expect(definition?.fields.next_poll_at).toMatchObject({
      type: "date",
      required: false,
      nullable: true,
    });

    const all = [...UNIQUE_INDEXES, ...QUERY_INDEXES];
    expect(all.filter((item) => item.name === index.name)).toHaveLength(1);
    expect(
      all.filter((item) => item.collection === "matches" && item.fields.join(",") === index.fields.join(",")),
    ).toHaveLength(1);
    expect(UNIQUE_INDEXES.some((item) => item.fields.some((field) => field.replace(/:desc$/, "") === "next_poll_at"))).toBe(
      false,
    );
  });
});
