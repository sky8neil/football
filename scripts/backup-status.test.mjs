import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { backupStatusTargets, lastErrorWrite, updateBackupStatus } from "../ops/backup/football-backup-status.mjs";
import {
  directParentTimeline,
  firstSegmentAfterFork,
  forkSegments,
  isAncestorTimeline,
  parseTimelineHistory,
} from "../ops/backup/wal-segment.mjs";

const BACKUP_DIR = resolve(process.cwd(), "ops/backup");

describe("backup status payload", () => {
  it("updates only targets present in a single-target payload", () => {
    expect(backupStatusTargets({ cn: { bytes: 1 } })).toEqual(["cn"]);
    expect(backupStatusTargets({})).toEqual(["local", "cn", "overseas"]);
    expect(backupStatusTargets(null)).toEqual(["local", "cn", "overseas"]);
  });

  it("keeps, clears, or sets last_error without collapsing null and undefined", () => {
    expect(lastErrorWrite(undefined)).toEqual({ keep: true, clear: false, json: null });
    expect(lastErrorWrite(null)).toEqual({ keep: false, clear: true, json: null });
    expect(lastErrorWrite({ message: "gap" })).toEqual({
      keep: false,
      clear: false,
      json: JSON.stringify({ message: "gap" }),
    });
  });

  it("[R4-10/R4-20] publishChain persists snapshots + published_index_json + index_export_pending, supports same-marker retry and stage isolation", async () => {
    const state = {
      base_id: "base-1",
      timeline: 1,
      manifest_snapshot_id: "man-1",
      verified_manifest_snapshot_id: "man-1",
      verified_at: new Date("2026-12-15T00:00:00.000Z"),
      published_marker_id: "10",
      previous_base_id: null,
      previous_manifest_snapshot_id: null,
      previous_wal_snapshot_id: null,
      previous_marker_id: null,
      previous_timeline: null,
      candidate_base_id: "base-2",
      candidate_base_snapshot_id: "base-snap-2",
      candidate_timeline: 2,
      candidate_bytes: 1000,
      stage_errors: { verify: { message: "prev verify failed" } },
      base_snapshot_id: "base-snap-1",
      wal_snapshot_id: "wal-snap-1",
      published_index_json: null,
      index_export_pending: false,
      verifying_manifest_snapshot_id: null,
      verifying_started_at: null,
      last_error: { message: "prev verify failed" },
    };
    const queries = [];
    const client = {
      async query(sql, params = []) {
        queries.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO")) return { rows: [], rowCount: 1 };
        if (sql.includes("FOR UPDATE")) return { rows: [{ ...state }], rowCount: 1 };
        if (sql.includes("SET index_export_pending = false")) {
          state.index_export_pending = false;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("published_index_json=$25::jsonb")) {
          state.base_id = params[2];
          state.manifest_snapshot_id = params[7];
          state.published_marker_id = String(params[8]);
          state.stage_errors = JSON.parse(params[18]);
          state.last_error = params[19] ? null : JSON.parse(params[20]);
          state.base_snapshot_id = params[22];
          state.wal_snapshot_id = params[23];
          state.published_index_json = JSON.parse(params[24]);
          state.index_export_pending = params[25];
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    const env = { FOOTBALL_DATABASE_SCHEMA: "football_test", BACKUP_CN_ENABLED: "true" };
    const now = new Date("2026-12-16T00:00:00.000Z");

    const pub = await updateBackupStatus(env, now, {
      cn: {
        chain_publish: true,
        published_marker_id: 11,
        base_id: "base-2",
        timeline: 2,
        wal_end_lsn: "0/2000000",
        recoverable_at: "2026-12-16T00:00:00.000Z",
        bytes: 2048,
        manifest_snapshot_id: "man-2",
        base_snapshot_id: "base-snap-2",
        wal_snapshot_id: "wal-snap-2",
        verify_target: "cn",
        verify_base_id: "base-2",
        verify_base_snapshot_id: "base-snap-2",
        verified_manifest_snapshot_id: "man-2",
        verified_at: "2026-12-16T00:00:00.000Z",
        published_index_json: { target: "cn", manifest_snapshot_id: "man-2", base_snapshot_id: "base-snap-2", wal_snapshot_id: "wal-snap-2", marker_id: 11 },
        error_stage: "upload",
        last_error: null,
      },
    }, { client });

    expect(pub.results.cn.applied).toBe(true);
    expect(pub.results.cn.export_pending).toBe(true);
    expect(state.index_export_pending).toBe(true);
    expect(state.base_snapshot_id).toBe("base-snap-2");
    expect(state.wal_snapshot_id).toBe("wal-snap-2");
    expect(state.published_index_json.manifest_snapshot_id).toBe("man-2");
    // upload 成功不得清除 verify 阶段错误
    expect(state.stage_errors.verify).toEqual({ message: "prev verify failed" });
    expect(state.last_error).toEqual({ message: "prev verify failed" });

    // 同一 marker + 同一清单且 index_export_pending=true 允许幂等补导出
    const retry = await updateBackupStatus(env, now, {
      cn: {
        chain_publish: true,
        published_marker_id: 11,
        manifest_snapshot_id: "man-2",
      },
    }, { client });
    expect(retry.results.cn.applied).toBe(true);
    expect(retry.results.cn.idempotent).toBe(true);
    expect(retry.results.cn.export_pending).toBe(true);

    // 标记已导出后清除 index_export_pending
    const exported = await updateBackupStatus(env, now, {
      cn: {
        mark_index_exported: true,
        manifest_snapshot_id: "man-2",
        published_marker_id: 11,
      },
    }, { client });
    expect(exported.results.cn.cleared).toBe(true);
    expect(state.index_export_pending).toBe(false);
  });

  function makeMockClient(state) {
    const queries = [];
    const client = {
      async query(sql, params = []) {
        queries.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO")) return { rows: [], rowCount: 1 };
        if (sql.includes("FOR UPDATE")) return { rows: [{ ...state }], rowCount: 1 };
        if (sql.includes("SET index_export_pending = false")) {
          state.index_export_pending = false;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("published_index_json=$25::jsonb")) {
          state.base_id = params[2];
          state.timeline = params[3];
          state.wal_end_lsn = params[4];
          state.recoverable_at = params[5];
          state.bytes = params[6];
          state.manifest_snapshot_id = params[7];
          state.published_marker_id = String(params[8]);
          state.previous_base_id = params[9];
          state.previous_manifest_snapshot_id = params[10];
          state.previous_wal_snapshot_id = params[11];
          state.previous_marker_id = params[12];
          state.previous_timeline = params[13];
          state.candidate_base_id = params[14];
          state.candidate_base_snapshot_id = params[15];
          state.candidate_timeline = params[16];
          state.candidate_bytes = params[17];
          state.stage_errors = JSON.parse(params[18]);
          state.last_error = params[19] ? null : JSON.parse(params[20]);
          state.base_snapshot_id = params[22];
          state.wal_snapshot_id = params[23];
          state.published_index_json = JSON.parse(params[24]);
          state.index_export_pending = params[25];
          if (params[26]) {
            state.verified_manifest_snapshot_id = params[27];
            state.verified_at = params[28];
          }
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    return { client, queries };
  }

  it("[R5-08] rejects initial publish and cross-base promotion unless target, base, manifest, and verified_at match", async () => {
    const env = { FOOTBALL_DATABASE_SCHEMA: "football_test", BACKUP_CN_ENABLED: "true" };
    const now = new Date("2026-12-16T01:00:00.000Z");

    // 1. Initial publish without verify -> rejected
    {
      const state = {
        base_id: null,
        timeline: null,
        manifest_snapshot_id: null,
        verified_manifest_snapshot_id: null,
        verified_at: null,
        published_marker_id: null,
        previous_base_id: null,
        previous_manifest_snapshot_id: null,
        previous_wal_snapshot_id: null,
        previous_marker_id: null,
        previous_timeline: null,
        candidate_base_id: "base-1",
        candidate_base_snapshot_id: "base-snap-1",
        candidate_timeline: 1,
        candidate_bytes: 1000,
        stage_errors: {},
        base_snapshot_id: null,
        wal_snapshot_id: null,
        published_index_json: null,
        index_export_pending: false,
        verifying_manifest_snapshot_id: null,
        verifying_started_at: null,
        last_error: null,
      };
      const { client, queries } = makeMockClient(state);
      const res = await updateBackupStatus(env, now, {
        cn: {
          chain_publish: true,
          published_marker_id: 1,
          base_id: "base-1",
          timeline: 1,
          manifest_snapshot_id: "man-1",
          base_snapshot_id: "base-snap-1",
          wal_snapshot_id: "wal-snap-1",
          published_index_json: { target: "cn", manifest_snapshot_id: "man-1" },
          error_stage: "upload",
          last_error: null,
        },
      }, { client });
      expect(res.results.cn.applied).toBe(false);
      expect(res.results.cn.rejected).toBe(true);
      expect(queries.some((q) => q.sql.trimStart().startsWith("UPDATE"))).toBe(false);
      expect(state.base_id).toBeNull();
      expect(state.published_index_json).toBeNull();
    }

    // 2. Cross-base promotion mismatches (manifest, target, base_snapshot_id, verified_at null) -> all rejected; matching -> promotes once
    {
      const state = {
        base_id: "base-1",
        timeline: 1,
        manifest_snapshot_id: "man-1",
        verified_manifest_snapshot_id: "man-1",
        verified_at: new Date("2026-12-16T00:00:00.000Z"),
        published_marker_id: "10",
        previous_base_id: null,
        previous_manifest_snapshot_id: null,
        previous_wal_snapshot_id: null,
        previous_marker_id: null,
        previous_timeline: null,
        candidate_base_id: "base-2",
        candidate_base_snapshot_id: "base-snap-2",
        candidate_timeline: 2,
        candidate_bytes: 2000,
        stage_errors: { candidate_verify: { message: "prev cand fail" } },
        base_snapshot_id: "base-snap-1",
        wal_snapshot_id: "wal-snap-1",
        published_index_json: { target: "cn", base_id: "base-1", manifest_snapshot_id: "man-1", marker_id: 10 },
        index_export_pending: false,
        verifying_manifest_snapshot_id: null,
        verifying_started_at: null,
        last_error: { message: "prev cand fail" },
      };
      const basePayload = {
        chain_publish: true,
        published_marker_id: 11,
        base_id: "base-2",
        timeline: 2,
        manifest_snapshot_id: "man-2",
        base_snapshot_id: "base-snap-2",
        wal_snapshot_id: "wal-snap-2",
        published_index_json: { target: "cn", base_id: "base-2", manifest_snapshot_id: "man-2", marker_id: 11 },
        error_stage: "upload",
        last_error: null,
      };
      const badCases = [
        { ...basePayload, verify_target: "cn", verify_base_id: "base-2", verify_base_snapshot_id: "base-snap-2", verified_manifest_snapshot_id: "man-OTHER", verified_at: now.toISOString() },
        { ...basePayload, verify_target: "overseas", verify_base_id: "base-2", verify_base_snapshot_id: "base-snap-2", verified_manifest_snapshot_id: "man-2", verified_at: now.toISOString() },
        { ...basePayload, verify_target: "cn", verify_base_id: "base-2", verify_base_snapshot_id: "base-snap-OTHER", verified_manifest_snapshot_id: "man-2", verified_at: now.toISOString() },
        { ...basePayload, verify_target: "cn", verify_base_id: "base-OTHER", verify_base_snapshot_id: "base-snap-2", verified_manifest_snapshot_id: "man-2", verified_at: now.toISOString() },
        { ...basePayload, verify_target: "cn", verify_base_id: "base-2", verify_base_snapshot_id: "base-snap-2", verified_manifest_snapshot_id: "man-2", verified_at: null },
      ];
      for (const bad of badCases) {
        const { client, queries } = makeMockClient(state);
        const res = await updateBackupStatus(env, now, { cn: bad }, { client });
        expect(res.results.cn.applied).toBe(false);
        expect(res.results.cn.rejected).toBe(true);
        expect(queries.some((q) => q.sql.trimStart().startsWith("UPDATE"))).toBe(false);
        expect(state.base_id).toBe("base-1");
        expect(state.previous_base_id).toBeNull();
        expect(state.published_index_json.manifest_snapshot_id).toBe("man-1");
      }

      // Matching verification promotes ONCE
      const { client } = makeMockClient(state);
      const ok = await updateBackupStatus(env, now, {
        cn: {
          ...basePayload,
          verify_target: "cn",
          verify_base_id: "base-2",
          verify_base_snapshot_id: "base-snap-2",
          verified_manifest_snapshot_id: "man-2",
          verified_at: now.toISOString(),
        },
      }, { client });
      expect(ok.results.cn.applied).toBe(true);
      expect(ok.results.cn.previous_rotated).toBe(true);
      expect(state.base_id).toBe("base-2");
      expect(state.previous_base_id).toBe("base-1");
      expect(state.candidate_base_id).toBeNull();
      expect(state.stage_errors.candidate_verify).toBeUndefined();
      expect(state.last_error).toBeNull();

      // Re-submitting same marker does not promote or rotate previous again
      const again = await updateBackupStatus(env, now, {
        cn: {
          ...basePayload,
          verify_target: "cn",
          verify_base_id: "base-2",
          verify_base_snapshot_id: "base-snap-2",
          verified_manifest_snapshot_id: "man-2",
          verified_at: now.toISOString(),
        },
      }, { client });
      expect(again.results.cn.previous_rotated).toBe(false);
      expect(state.previous_base_id).toBe("base-1");
    }
  });

  it("[R5-08/R5-09] same-base WAL updates keep working without verify record and never clear candidate errors", async () => {
    const env = { FOOTBALL_DATABASE_SCHEMA: "football_test", BACKUP_CN_ENABLED: "true" };
    const now = new Date("2026-12-16T01:00:00.000Z");
    const state = {
      base_id: "base-1",
      timeline: 1,
      manifest_snapshot_id: "man-10",
      verified_manifest_snapshot_id: "man-10",
      verified_at: new Date("2026-12-16T00:00:00.000Z"),
      published_marker_id: "10",
      previous_base_id: null,
      previous_manifest_snapshot_id: null,
      previous_wal_snapshot_id: null,
      previous_marker_id: null,
      previous_timeline: null,
      candidate_base_id: "base-2",
      candidate_base_snapshot_id: "base-snap-2",
      candidate_timeline: 2,
      candidate_bytes: 2000,
      stage_errors: { candidate_verify: { message: "candidate manifest verification failed" } },
      base_snapshot_id: "base-snap-1",
      wal_snapshot_id: "wal-snap-10",
      published_index_json: { target: "cn", base_id: "base-1", manifest_snapshot_id: "man-10", marker_id: 10 },
      index_export_pending: false,
      verifying_manifest_snapshot_id: null,
      verifying_started_at: null,
      last_error: { message: "candidate manifest verification failed" },
    };
    const { client } = makeMockClient(state);
    const res = await updateBackupStatus(env, now, {
      cn: {
        chain_publish: true,
        published_marker_id: 11,
        base_id: "base-1",
        timeline: 1,
        manifest_snapshot_id: "man-11",
        base_snapshot_id: "base-snap-1",
        wal_snapshot_id: "wal-snap-11",
        published_index_json: { target: "cn", base_id: "base-1", manifest_snapshot_id: "man-11", marker_id: 11 },
        error_stage: "upload",
        last_error: null,
      },
    }, { client });
    expect(res.results.cn.applied).toBe(true);
    expect(state.base_id).toBe("base-1");
    expect(state.published_marker_id).toBe("11");
    expect(state.candidate_base_id).toBe("base-2");
    expect(state.stage_errors.candidate_verify).toEqual({ message: "candidate manifest verification failed" });
    expect(state.last_error).toEqual({ message: "candidate manifest verification failed" });
  });
});

describe("[R4-19] wal-segment timeline history parsing", () => {
  const historyWithComments = [
    "# PostgreSQL timeline history",
    "",
    "1\t0/5000000\tbefore promotion to timeline 2",
    "# second promotion",
    "2\t0/9000000\tno recovery target specified",
  ].join("\n");

  it("skips # comments and picks the LAST entry as direct parent timeline", () => {
    const entries = parseTimelineHistory(historyWithComments);
    expect(entries).toHaveLength(2);
    expect(directParentTimeline(historyWithComments)).toBe(2);
    expect(isAncestorTimeline(historyWithComments, 1)).toBe(true);
    expect(isAncestorTimeline(historyWithComments, 2)).toBe(true);
    expect(isAncestorTimeline(historyWithComments, 3)).toBe(false);
  });

  it("computes both parentLastSegment and childFirstSegment for fork continuity and rejects non-direct parent", () => {
    const pair = forkSegments(historyWithComments, 3, 2, 16 * 1024 * 1024);
    expect(pair.parentLastSegment).toBe("000000020000000000000009");
    expect(pair.childFirstSegment).toBe("000000030000000000000009");
    expect(firstSegmentAfterFork(historyWithComments, 3, 2, 16 * 1024 * 1024)).toBe("000000030000000000000009");
    // Non-default 64 MiB segment size: 0x09000000 / 0x04000000 = 2
    const pair64 = forkSegments(historyWithComments, 3, 2, 64 * 1024 * 1024);
    expect(pair64.parentLastSegment).toBe("000000020000000000000002");
    expect(pair64.childFirstSegment).toBe("000000030000000000000002");
    // Timeline 1 is an ancestor, NOT the direct parent of timeline 3
    expect(() => forkSegments(historyWithComments, 3, 1)).toThrow(/not the direct parent/);
  });
});

describe("[R4-09/R4-10/R4-18/R4-19] backup shell script static invariants", () => {
  it("verify.sh has no ':table' quoting typos, verifies timeline before promote, and LEFT JOINs prediction_adjustment", () => {
    const verifySh = readFileSync(resolve(BACKUP_DIR, "football-backup-verify.sh"), "utf8");
    expect(verifySh).not.toMatch(/:"schema"\.":\w+"/);
    expect(verifySh).toContain(':"schema".:"pred_table"');
    expect(verifySh).toContain(':"schema".:"items_table"');
    expect(verifySh).toContain(':"schema".:"users_table"');
    expect(verifySh).toContain("LEFT JOIN adj");
    expect(verifySh).toContain(':"schema"."prediction_adjustment"');
    expect(verifySh).toContain("EXPECTED_PROMOTED_HEX=");
    expect(verifySh).toContain("END_TIMELINE + 1");
  });

  it("wal.sh gap_can_clear restricts to enabled remote targets and no script uses psql -c with :'var'", () => {
    const walSh = readFileSync(resolve(BACKUP_DIR, "football-backup-wal.sh"), "utf8");
    expect(walSh).toContain("WHERE enabled = true");
    expect(walSh).toContain("target IN ('cn', 'overseas')");
    for (const file of [
      "football-backup-wal.sh",
      "football-backup-upload.sh",
      "football-backup-verify.sh",
      "football-backup-cleanup.sh",
      "football-backup-base.sh",
    ]) {
      const content = readFileSync(resolve(BACKUP_DIR, file), "utf8");
      expect(content, file).not.toMatch(/psql[^\n]*\s-c\s[^\n]*:['"]/);
    }
  });

  it("cleanup.sh uses continue (not break) in 7-day loop and supports array/string segments", () => {
    const cleanupSh = readFileSync(resolve(BACKUP_DIR, "football-backup-cleanup.sh"), "utf8");
    expect(cleanupSh).toContain("if(!entry) continue;");
    expect(cleanupSh).not.toContain("if(!entry) break;");
    expect(cleanupSh).toContain("verifying_manifest_snapshot_id");
    expect(cleanupSh).toContain("base_snapshot_id");
    expect(cleanupSh).toContain("wal_snapshot_id");
  });
});
