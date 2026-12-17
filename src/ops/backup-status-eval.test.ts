import { describe, expect, it, vi } from "vitest";
import { OpsDaemon } from "./main.js";
import type { BackupStatusRow, OpsStore } from "./store.js";

function makeDaemon(
  env: Record<string, string | undefined>,
  rows: BackupStatusRow[],
) {
  const opened: Array<{ kind: string; target: string; phase: string; severity: string; summary: Record<string, unknown> }> = [];
  const resolved: Array<{ kind: string; target: string; summary: Record<string, unknown> }> = [];
  const synced: Array<ReadonlyArray<{ target: string; enabled: boolean }>> = [];
  const store = {
    syncBackupTargets: vi.fn(async (targets: ReadonlyArray<{ target: string; enabled: boolean }>) => {
      synced.push(targets);
    }),
    getBackupStatuses: vi.fn(async () => rows),
    createEventWithDeliveries: vi.fn(async (input: { kind: string; target: string; phase: string; severity: string; summary: Record<string, unknown> }) => {
      opened.push({ kind: input.kind, target: input.target, phase: input.phase, severity: input.severity, summary: input.summary });
      return {
        event_id: "evt-1",
        kind: input.kind,
        target: input.target,
        phase: input.phase,
        phase_seq: 1,
        severity: input.severity,
        opened_at: new Date(),
        resolved_at: null,
        summary: input.summary,
      };
    }),
    resolveEvent: vi.fn(async (kind: string, target: string, summary: Record<string, unknown>) => {
      resolved.push({ kind, target, summary });
      return null;
    }),
  } as unknown as OpsStore;

  const daemon = new OpsDaemon({
    store,
    env,
    log: () => undefined,
  });
  return { daemon, opened, resolved, synced };
}

function row(partial: Partial<BackupStatusRow> & { target: "local" | "cn" | "overseas" }): BackupStatusRow {
  return {
    enabled: true,
    base_id: "base-1",
    timeline: 1,
    wal_end_lsn: "0/1000000",
    recoverable_at: new Date("2026-12-16T00:00:00.000Z"),
    verified_at: new Date("2026-12-16T00:00:00.000Z"),
    last_error: null,
    stage_errors: {},
    bytes: 1024,
    updated_at: new Date("2026-12-16T00:00:00.000Z"),
    ...partial,
  };
}

describe("[R4-20] OpsDaemon.evaluateBackupStatuses", () => {
  it("enforces exact 300/301/900/901s RPO age thresholds using DB clock without last_error", async () => {
    const dbNow = new Date("2026-12-16T01:00:00.000Z");
    const env = { BACKUP_CN_ENABLED: "true", BACKUP_C_ENABLED: "true" };

    // 300s -> healthy (resolved)
    {
      const { daemon, opened, resolved } = makeDaemon(env, [
        row({ target: "local", recoverable_at: new Date(dbNow.getTime() - 300_000), db_now: dbNow }),
        row({ target: "cn", recoverable_at: new Date(dbNow.getTime() - 300_000), db_now: dbNow }),
        row({ target: "overseas", recoverable_at: new Date(dbNow.getTime() - 300_000), db_now: dbNow }),
      ]);
      await daemon.evaluateBackupStatuses(new Date("2026-12-16T00:00:00.000Z"));
      expect(opened).toEqual([]);
      expect(resolved.map((r) => r.target)).toEqual(["remote-protection", "local", "cn", "overseas"]);
    }

    // 301s -> rpo_warning, 900s -> rpo_warning, 901s -> rpo_critical (silent stall with last_error=null)
    {
      const { daemon, opened, resolved } = makeDaemon(env, [
        row({ target: "local", recoverable_at: new Date(dbNow.getTime() - 301_000), db_now: dbNow }),
        row({ target: "cn", recoverable_at: new Date(dbNow.getTime() - 900_000), db_now: dbNow }),
        row({ target: "overseas", recoverable_at: new Date(dbNow.getTime() - 901_000), db_now: dbNow }),
      ]);
      await daemon.evaluateBackupStatuses(new Date("2026-12-16T00:00:00.000Z"));
      expect(resolved.map((r) => r.target)).toEqual(["remote-protection"]);
      expect(opened).toEqual([
        expect.objectContaining({ target: "local", phase: "rpo_warning", severity: "warning" }),
        expect.objectContaining({ target: "cn", phase: "rpo_warning", severity: "warning" }),
        expect.objectContaining({ target: "overseas", phase: "rpo_critical", severity: "critical" }),
      ]);
    }
  });

  it("handles all four enable combinations and excludes disabled targets from RPO", async () => {
    const dbNow = new Date("2026-12-16T01:00:00.000Z");
    const stale = new Date(dbNow.getTime() - 3600_000);
    const fresh = new Date(dbNow.getTime() - 60_000);

    // 1. Both remote disabled -> remote-protection warning, stale cn/overseas resolved (not alerted)
    {
      const { daemon, opened, resolved } = makeDaemon(
        { BACKUP_CN_ENABLED: "false", BACKUP_C_ENABLED: "false" },
        [
          row({ target: "local", recoverable_at: fresh, db_now: dbNow }),
          row({ target: "cn", enabled: false, recoverable_at: stale, db_now: dbNow }),
          row({ target: "overseas", enabled: false, recoverable_at: stale, db_now: dbNow }),
        ],
      );
      await daemon.evaluateBackupStatuses(dbNow);
      expect(opened).toEqual([expect.objectContaining({ target: "remote-protection", phase: "insufficient", severity: "warning" })]);
      expect(resolved.map((r) => r.target)).toEqual(["local", "cn", "overseas"]);
    }

    // 2. Only cn enabled -> remote-protection resolved, overseas excluded
    {
      const { daemon, opened, resolved } = makeDaemon(
        { BACKUP_CN_ENABLED: "true", BACKUP_C_ENABLED: "false" },
        [
          row({ target: "local", recoverable_at: fresh, db_now: dbNow }),
          row({ target: "cn", enabled: true, recoverable_at: fresh, db_now: dbNow }),
          row({ target: "overseas", enabled: false, recoverable_at: stale, db_now: dbNow }),
        ],
      );
      await daemon.evaluateBackupStatuses(dbNow);
      expect(opened).toEqual([]);
      expect(resolved.map((r) => r.target)).toEqual(["remote-protection", "local", "cn", "overseas"]);
    }

    // 3. Only overseas enabled -> remote-protection resolved, cn excluded
    {
      const { daemon, opened, resolved } = makeDaemon(
        { BACKUP_CN_ENABLED: "false", BACKUP_C_ENABLED: "true" },
        [
          row({ target: "local", recoverable_at: fresh, db_now: dbNow }),
          row({ target: "cn", enabled: false, recoverable_at: stale, db_now: dbNow }),
          row({ target: "overseas", enabled: true, recoverable_at: fresh, db_now: dbNow }),
        ],
      );
      await daemon.evaluateBackupStatuses(dbNow);
      expect(opened).toEqual([]);
      expect(resolved.map((r) => r.target)).toEqual(["remote-protection", "local", "cn", "overseas"]);
    }
  });

  it("alerts immediately on wal_gap or missing base, and marks first-time init as initializing (not compliant)", async () => {
    const dbNow = new Date("2026-12-16T01:00:00.000Z");
    const fresh = new Date(dbNow.getTime() - 30_000);
    const { daemon, opened, resolved } = makeDaemon(
      { BACKUP_CN_ENABLED: "true", BACKUP_C_ENABLED: "true" },
      [
        row({ target: "local", recoverable_at: fresh, stage_errors: { wal_gap: { message: "gap" } }, last_error: { message: "gap" }, db_now: dbNow }),
        row({ target: "cn", base_id: null, recoverable_at: null, last_error: null, stage_errors: {}, db_now: dbNow }),
        row({ target: "overseas", base_id: null, recoverable_at: null, last_error: { message: "base missing" }, stage_errors: { base: { message: "base missing" } }, db_now: dbNow }),
      ],
    );
    await daemon.evaluateBackupStatuses(dbNow);
    expect(resolved.map((r) => r.target)).toEqual(["remote-protection"]);
    expect(opened).toEqual([
      expect.objectContaining({ target: "local", phase: "wal_gap", severity: "critical" }),
      expect.objectContaining({ target: "cn", phase: "initializing", severity: "warning", summary: expect.objectContaining({ compliant: false }) }),
      expect.objectContaining({ target: "overseas", phase: "base_missing", severity: "critical" }),
    ]);
  });
});
