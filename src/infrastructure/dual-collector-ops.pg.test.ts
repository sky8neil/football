import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { createPostgresQueryFn } from "./postgres-document-db.js";
import { COLLECTOR_PARSER_VERSION, loadCollectorConfig } from "../collector/config.js";
import { CollectorService } from "../collector/service.js";
import { OpsDaemon } from "../ops/main.js";
import { KeyPool } from "../provider/key-pool.js";
import { CloudBaseProviderKeyStateStore } from "./cloudbase-provider-key-state.js";
import { createPostgresAppRepository, createPostgresDocumentDbFromPool } from "../gateway/repository-factory.js";
import type { ProviderSource } from "../provider/sources.js";
import {
  activeCollectorContext,
  attachCollectorReceiptToArray,
  CollectorLedger,
  quotaSettlementPlan,
  runWithCollectorContext,
} from "../provider/collector-ledger.js";
import { newUuid } from "../domain/ids.js";
import { buildCollectorRequest, RemoteAdapter, RemoteCollectorClient } from "../provider/remote-client.js";
import type { CollectorRequest } from "../shared/collector-contract.js";
import { MatchStatus, Provider, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import { installCollectedResultLedger } from "../application/collected-apply.js";
import { replayApplicableCollectedResults } from "../application/collected-replay.js";
import { DUE_MATCH_POLL_LOCK_KEY } from "../application/due-match-poll.js";
import { createDueMatchFallbackObserver, createDueMatchObserver } from "../application/due-match-observer.js";
import { createDueMatchPollFreeze, pollDueMatches, replayDueMatchPollResult } from "../application/due-match-poll-run.js";
import { ProviderFixtureSyncService } from "../application/provider-fixture-sync.js";
import { COLLECTOR_SYNC_LEASE_MS, jobLockKey } from "../application/provider-sync-job.js";
import {
  applyPostgresSchema,
  buildPostgresSchemaPlan,
  diffPostgresSchema,
  inspectPostgresSchema,
  pendingPostgresSchemaStatements,
  qualifiedTable,
  quoteIdent,
} from "./postgres-schema.js";
import { OpsStore } from "../ops/store.js";
import { AdminOpsService } from "../application/admin-ops.js";
import { CloudBaseProviderUsageStore } from "./cloudbase-provider-usage.js";
import { cloudBaseCollectionName, type CloudBaseDb } from "./cloudbase-db.js";
import { ProviderBudget, usageBucketId, type ProviderUsageBucket } from "../provider/budget.js";
import { ProviderRegistry } from "../provider/registry.js";
import { loadProviderSources } from "../provider/sources.js";

const DATABASE_URL = process.env.FOOTBALL_TEST_DATABASE_URL ?? "";
const ENABLED = DATABASE_URL.length > 0;
const SCHEMA = "football_dual_ops_test";
const NAMESPACE = "dual_ops";

describe.skipIf(!ENABLED)("dual collector ops pg acceptance", () => {
  let pool!: pg.Pool;
  const plan = buildPostgresSchemaPlan(NAMESPACE, SCHEMA);
  const matchesTable = plan.tables.find((item) => item.logical === "matches")!.table;

  beforeAll(async () => {
    const database = new URL(DATABASE_URL).pathname.replace(/^\//, "");
    if (database !== "football_test") throw new Error(`refusing database ${database}`);
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
  });

  beforeEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(SCHEMA)} CASCADE`);
    await applyPostgresSchema(createPostgresQueryFn(pool), plan);
    await new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE).ensureRoute();
  });

  afterAll(async () => {
    if (pool === undefined) return;
    await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(SCHEMA)} CASCADE`);
    await pool.end();
  });

  it("schema apply is idempotent and plan includes opsTables DDL", async () => {
    const query = createPostgresQueryFn(pool);
    const again = await applyPostgresSchema(query, plan);
    expect(again.created).toEqual({ schema: false, tables: [], indexes: [], functions: [] });
    expect(again.executed).toEqual([]);
    const inspection = await inspectPostgresSchema(query, plan);
    const diff = diffPostgresSchema(plan, inspection);
    expect(diff.missingColumns).toEqual([]);
    expect(diff.driftedNotNull).toEqual([]);
    expect(diff.driftedConstraints).toEqual([]);
    expect(pendingPostgresSchemaStatements(plan, diff)).toEqual([]);
    const missing = diffPostgresSchema(plan, {
      ...inspection,
      tables: inspection.tables.filter((name) => name !== "ops_health"),
    });
    const sql = pendingPostgresSchemaStatements(plan, missing);
    expect(sql.some((statement) => statement.includes("CREATE TABLE IF NOT EXISTS") && statement.includes("ops_health"))).toBe(true);
  });

  it("listLatestProcesses only returns latest instance per node/role", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    await store.upsertProcess({
      node: "A", role: "ops", instance_id: "old", boot_id: "00000000-0000-4000-8000-0000000000b1",
      heartbeat_at: new Date(now.getTime() - 3_600_000), applied_version: 1,
      next_wake_at: null, tick_started_at: null, build: "1", protocol: 1,
      config_digest: null, clock_offset_ms: null,
    });
    await store.upsertProcess({
      node: "A", role: "ops", instance_id: "new", boot_id: "00000000-0000-4000-8000-0000000000b2",
      heartbeat_at: new Date(now.getTime() - 5_000), applied_version: 1,
      next_wake_at: null, tick_started_at: null, build: "1", protocol: 1,
      config_digest: null, clock_offset_ms: null,
    });
    const latest = await store.listLatestProcesses();
    expect(latest.filter((row) => row.node === "A" && row.role === "ops")).toHaveLength(1);
    expect(latest.find((row) => row.node === "A" && row.role === "ops")?.instance_id).toBe("new");
  });

  it("AdminOpsService replay ignores config version changes and rejects non-UUID getCommand", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const service = new AdminOpsService(store);
    const commandId = "00000000-0000-4000-8000-000000000101";
    const body = {
      command_id: commandId,
      expected_version: 0,
      action: "set_mode",
      params: { mode: "prefer_c" },
      reason: "replay test",
      confirmed: true,
    };
    const first = await service.submitCommand(body, "admin-1");
    expect(first.status).toBe("pending");
    await store.appendConfig(await store.getLatestConfig().then((row) => row.body), "admin-1", "bump");
    const replay = await service.submitCommand(body, "admin-1");
    expect(replay).toEqual({ command_id: commandId, status: "pending", replay: true });
    await expect(service.getCommand("not-a-uuid")).rejects.toMatchObject({ code: "INVALID_PARAMS" });
  });

  it("upgrades a shaped-old library and the second plan is empty", async () => {
    const query = createPostgresQueryFn(pool);
    await pool.query(`DROP TABLE IF EXISTS ${qualifiedTable(SCHEMA, "collector_due_poll_pair")}`);
    await pool.query(`DROP TABLE IF EXISTS ${qualifiedTable(SCHEMA, "collector_consumption_item")}`);
    await pool.query(`DROP TABLE IF EXISTS ${qualifiedTable(SCHEMA, "kickoff_followup_job")}`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "backup_status")} DROP CONSTRAINT IF EXISTS backup_status_target_check`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "collector_task")} DROP CONSTRAINT IF EXISTS collector_task_state_check`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "backup_status")} DROP COLUMN IF EXISTS published_marker_id`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "backup_status")} DROP COLUMN IF EXISTS published_index_json`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "ops_delivery")} DROP COLUMN IF EXISTS created_at`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "ops_delivery")} DROP COLUMN IF EXISTS lease_token`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "ops_command")} DROP COLUMN IF EXISTS claim_token`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "ops_health")} DROP COLUMN IF EXISTS manual_state`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "collector_attempt")} DROP COLUMN IF EXISTS current_page_no`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "collector_result")} DROP COLUMN IF EXISTS consumer`);
    await pool.query(`ALTER TABLE ${qualifiedTable(SCHEMA, "backup_wal_marker")} ALTER COLUMN lsn SET NOT NULL`);
    const first = pendingPostgresSchemaStatements(plan, diffPostgresSchema(plan, await inspectPostgresSchema(query, plan)));
    expect(first.some((sql) => sql.includes("collector_due_poll_pair"))).toBe(true);
    expect(first.some((sql) => sql.includes("collector_consumption_item"))).toBe(true);
    expect(first.some((sql) => sql.includes("kickoff_followup_job"))).toBe(true);
    expect(first.some((sql) => sql.includes("published_marker_id"))).toBe(true);
    expect(first.some((sql) => sql.includes("published_index_json"))).toBe(true);
    expect(first.some((sql) => sql.includes("backup_status_target_check"))).toBe(true);
    expect(first.some((sql) => sql.includes("collector_task_state_check"))).toBe(true);
    expect(first.some((sql) => sql.includes("ops_delivery") && sql.includes("created_at"))).toBe(true);
    expect(first.some((sql) => sql.includes("ops_delivery") && sql.includes("lease_token"))).toBe(true);
    expect(first.some((sql) => sql.includes("ops_command") && sql.includes("claim_token"))).toBe(true);
    expect(first.some((sql) => sql.includes("ops_health") && sql.includes("manual_state"))).toBe(true);
    expect(first.some((sql) => sql.includes("collector_attempt") && sql.includes("current_page_no"))).toBe(true);
    expect(first.some((sql) => sql.includes("collector_result") && sql.includes("consumer"))).toBe(true);
    expect(first.some((sql) => sql.includes("ALTER COLUMN lsn DROP NOT NULL"))).toBe(true);
    for (const statement of first) await pool.query(statement);
    const secondDiff = diffPostgresSchema(plan, await inspectPostgresSchema(query, plan));
    expect(secondDiff.missingColumns).toEqual([]);
    expect(secondDiff.driftedNotNull).toEqual([]);
    expect(secondDiff.driftedConstraints).toEqual([]);
    expect(pendingPostgresSchemaStatements(plan, secondDiff)).toEqual([]);
  });

  it("CollectorLedger finds active cross-minute batch and expires it after 10 minutes", async () => {
    const ledger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const request = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: {
        league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
        mode: "range",
        from: "2026-12-15",
        to: "2026-12-16",
      },
    });
    const handle = await ledger.recordStart(request, {
      scheduled_at: new Date(now.getTime() - 5 * 60_000),
      start_page: 1,
      config_version: 1,
      deadline: new Date(now.getTime() + 60_000),
      reserved: 2,
      attempt_started_at: now,
    });
    await ledger.recordPage({
      batch_id: handle.batch_id,
      page_no: 1,
      request,
      next_cursor: "opaque",
      verified_rows: [1],
      expires_at: new Date(now.getTime() + 10 * 60_000),
      digest: "d1",
    });
    const active = await ledger.findActiveBatch(request.job, request.provider, ledger.queryHash(request), new Date(now.getTime() + 60_000));
    expect(active?.batch_id).toBe(handle.batch_id);
    expect(active?.max_page_no).toBe(1);
    const expired = await ledger.findActiveBatch(request.job, request.provider, ledger.queryHash(request), new Date(now.getTime() + 11 * 60_000));
    expect(expired).toBeNull();
    expect(matchesTable.length).toBeGreaterThan(0);
    expect(qualifiedTable(SCHEMA, matchesTable)).toContain(SCHEMA);
  });

  it("keeps the first validation error for an illegal command and inserts one concurrent row", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const service = new AdminOpsService(store);
    const badId = "00000000-0000-4000-8000-000000000111";
    const bad = {
      command_id: badId,
      expected_version: 99,
      action: "set_mode",
      params: { mode: "auto" },
      reason: "illegal",
      confirmed: true,
    };
    await expect(service.submitCommand(bad, "admin-1")).rejects.toMatchObject({ code: "CONFIG_VERSION_CONFLICT" });
    await expect(service.submitCommand(bad, "admin-1")).rejects.toMatchObject({ code: "CONFIG_VERSION_CONFLICT" });
    const failed = await pool.query(
      `SELECT count(*)::int AS n, min(status) AS status FROM ${qualifiedTable(SCHEMA, "ops_command")} WHERE command_id = $1`,
      [badId],
    );
    expect(failed.rows[0]).toMatchObject({ n: 1, status: "failed" });
    const commandId = "00000000-0000-4000-8000-000000000112";
    const body = {
      command_id: commandId,
      expected_version: 0,
      action: "set_mode",
      params: { mode: "prefer_c" },
      reason: "concurrent",
      confirmed: true,
    };
    const [left, right] = await Promise.all([
      service.submitCommand(body, "admin-2"),
      service.submitCommand(body, "admin-2"),
    ]);
    expect([left.status, right.status].sort()).toEqual(["pending", "pending"]);
    const inserted = await pool.query(
      `SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "ops_command")} WHERE command_id = $1`,
      [commandId],
    );
    expect(inserted.rows[0]?.n).toBe(1);
  });

  it("watchdog exits 0 for a fresh row or a sleeping periodic, and 1 when a role is missing", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const beat = async (role: "api" | "worker" | "ops" | "periodic" | "collector", node: "A" | "B" | "C", at: Date, extra: { next_wake_at?: Date | null; tick_started_at?: Date | null; instance_id?: string } = {}) => {
      await store.upsertProcess({
        node, role, instance_id: extra.instance_id ?? `${node}-${role}`, boot_id: "00000000-0000-4000-8000-00000000b007",
        heartbeat_at: at, applied_version: 1, next_wake_at: extra.next_wake_at ?? null,
        tick_started_at: extra.tick_started_at ?? null, build: "1", protocol: 1,
        config_digest: null, clock_offset_ms: null,
      });
    };
    const fresh = new Date(now.getTime() - 5_000);
    const stale = new Date(now.getTime() - 3_600_000);
    for (const role of ["api", "worker", "ops"] as const) await beat(role, "A", fresh);
    await beat("ops", "A", stale, { instance_id: "old-ops" });
    await beat("collector", "B", fresh);
    await beat("collector", "C", fresh);
    const script = fileURLToPath(new URL("../../scripts/ops-watchdog.mjs", import.meta.url));
    const run = (extra: Record<string, string> = {}) => spawnSync(process.execPath, [script], {
      env: {
        PATH: process.env.PATH,
        FOOTBALL_DATABASE_URL: DATABASE_URL,
        FOOTBALL_DATABASE_SCHEMA: SCHEMA,
        ...extra,
      },
      encoding: "utf8",
    });
    expect(run().status).toBe(0);
    await pool.query(`DELETE FROM ${qualifiedTable(SCHEMA, "ops_process")} WHERE node = 'A' AND role = 'api'`);
    expect(run().status).toBe(1);
    await beat("api", "A", fresh);
    await beat("periodic", "A", stale, { next_wake_at: new Date(now.getTime() + 60_000), tick_started_at: null });
    // Keep the real watchdog process and PG reads. Supply deterministic systemd output.
    const bin = mkdtempSync("/tmp/football-watchdog-test-");
    try {
      const systemctl = bin + "/systemctl";
      writeFileSync(systemctl, `#!/bin/sh
case "$2" in
  football-periodic.timer) echo "ActiveState=active
ActiveEnterTimestamp=${new Date(now.getTime() - 7200000).toISOString()}
NextElapseUSecRealtime=${new Date(now.getTime() + 60000).toISOString()}" ;;
  football-periodic.service) echo "ActiveState=inactive
Result=success
ExecMainStatus=0
ExecMainExitTimestamp=${fresh.toISOString()}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
      const result = run({ FOOTBALL_PERIODIC_ENABLED: "true", PATH: bin + ":" + process.env.PATH });
      expect(result.status, result.stderr + result.stdout).toBe(0);
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  it("does not switch a drill when precheck or the route lease is not ready", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const service = new AdminOpsService(store);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const submit = (id: string) => service.submitCommand({
      command_id: id,
      expected_version: 0,
      action: "drill",
      params: { target: "C" },
      reason: "drill",
      confirmed: true,
    }, "admin-1");
    const blocked = "00000000-0000-4000-8000-000000000121";
    await submit(blocked);
    const quiet = new OpsDaemon({
      store,
      env: {},
      now: () => now,
      fetchImpl: (async () => new Response("no", { status: 503 })) as typeof fetch,
      instanceId: "daemon-quiet",
    });
    await quiet.runCommandOnce();
    expect((await store.getCommand(blocked))?.status).toBe("running");
    expect((await store.getRoute()).active_node).toBe("B");
    const leased = "00000000-0000-4000-8000-000000000122";
    await submit(leased);
    await store.acquireRouteLease("someone-else", now, new Date(now.getTime() + 60_000));
    const ready = new OpsDaemon({
      store,
      env: { COLLECTOR_C_URL: "https://collector-c.example", COLLECTOR_C_TOKEN: "token" },
      now: () => now,
      fetchImpl: (async (url: string) => new Response(JSON.stringify(
        String(url).endsWith("/readyz")
          ? { ready: true, node: "C" }
          : { league_mapping_digest: "same", parser_version: COLLECTOR_PARSER_VERSION },
      ), { status: 200 })) as typeof fetch,
      sendEmail: async () => undefined,
      instanceId: "daemon-ready",
    });
    await ready.runCommandOnce();
    expect((await store.getCommand(leased))?.status).toBe("running");
    expect((await store.getRoute()).active_node).toBe("B");
    expect((await store.getRoute()).drill_state).toBeNull();
  });

  it("resolves an open clock alert from a numeric offset without using the memory flag", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const opened = await store.createEventWithDeliveries({
      kind: "clock_offset",
      target: "A",
      phase: "critical",
      severity: "critical",
      summary: { offset_ms: 6000, evidence_pending: true },
      channels: ["email", "telegram"],
      destinations: { email: "ops@example.com", telegram: "telegram" },
      now: new Date(),
    });
    const bin = "/tmp/football-clock-bin";
    mkdirSync(bin, { recursive: true });
    const chronyc = `${bin}/chronyc`;
    writeFileSync(chronyc, "#!/bin/sh\necho 'System time     : 0.100000000 seconds fast of NTP time'\n");
    chmodSync(chronyc, 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    try {
      const daemon = new OpsDaemon({
        store,
        env: { FOOTBALL_CLOCK_CHECK: "true" },
        now: () => new Date(),
      });
      await daemon.heartbeat();
    } finally {
      process.env.PATH = previous;
    }
    const event = await store.getEvent(opened.event_id);
    expect(event?.phase).toBe("recovered");
    expect(event?.resolved_at).not.toBeNull();
    expect(event?.summary.offset_ms).toBe(100);
    const deliveries = await pool.query(
      `SELECT phase_seq, channel FROM ${qualifiedTable(SCHEMA, "ops_delivery")} WHERE event_id = $1 ORDER BY phase_seq, channel`,
      [opened.event_id],
    );
    expect(deliveries.rows.filter((row) => Number(row.phase_seq) === Number(event?.phase_seq)).map((row) => row.channel).sort()).toEqual(["email", "telegram"]);
  });

  it("settles quota handles across crash windows only when expired and subsequent page is proved not sent", async () => {
    expect(quotaSettlementPlan(3, 2, { execution: "none", calls: 0 })).toMatchObject({
      releaseUnits: 1, settlementState: "settled", knownUsed: 2,
    });
    const ledger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
    const task = qualifiedTable(SCHEMA, "collector_task");
    const attempt = qualifiedTable(SCHEMA, "collector_attempt");
    const handleTable = qualifiedTable(SCHEMA, "collector_quota_handle");
    const now = new Date("2026-12-15T12:05:00.000Z");

    // 1) 仍在期限内且有活动尝试：双实例共库恢复不得提前释放仍在使用的额度。
    const activeReq = "00000000-0000-4000-8000-000000000211";
    const activeAttempt = "00000000-0000-4000-8000-000000000212";
    const activeHandle = "00000000-0000-4000-8000-000000000213";
    await pool.query(
      `INSERT INTO ${task} (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
       VALUES ($1, 'fixtures', 'bsd', 'hash-active', $2, $1, 1, 1, $3, $4, 'dispatched')`,
      [activeReq, now, new Date(now.getTime() + 60_000), activeAttempt],
    );
    await pool.query(
      `INSERT INTO ${attempt} (request_id, ordinal, attempt_id, node, reserved, known_used, result_class, started_at, current_page_no, page_in_flight)
       VALUES ($1, 1, $2, 'C', 10, 2, 'partial', $3, 2, true)`,
      [activeReq, activeAttempt, now],
    );
    await pool.query(
      `INSERT INTO ${handleTable} (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled, created_at)
       VALUES ($1, $2, 'bsd', 'bsd#1', 'fixtures', $3::jsonb, 10, 2, false, $4)`,
      [activeHandle, activeAttempt, JSON.stringify([{ minute: "active" }]), now],
    );

    const released: Array<{ buckets: unknown; units: number }> = [];
    const release = async (_tx: unknown, buckets: unknown, units: number) => { released.push({ buckets, units }); };
    expect(await ledger.recoverUnsettledQuotaHandles(now, release)).toBe(0);
    expect(released).toEqual([]);

    // 2) 期满后第 2 页仍在途（page_in_flight=true）：按不确定暂扣全部 10（settlement_state='held', release=0）。
    const afterDeadline = new Date(now.getTime() + 120_000);
    expect(await ledger.recoverUnsettledQuotaHandles(afterDeadline, release)).toBe(1);
    expect(released).toEqual([]);
    const heldRow = await pool.query(`SELECT settlement_state, settled, known_used FROM ${handleTable} WHERE handle_id = $1`, [activeHandle]);
    expect(heldRow.rows[0]).toMatchObject({ settlement_state: "held", settled: true, known_used: 2 });

    // 3) 期满且已落账结束（page_in_flight=false, finished_at NOT NULL, result_class='failed', known_used=2）：仅释放确定未发余量 8；跨日重复执行 3 次零重复释放。
    const provedReq = "00000000-0000-4000-8000-000000000221";
    const provedAttempt = "00000000-0000-4000-8000-000000000222";
    const provedHandle = "00000000-0000-4000-8000-000000000223";
    const orphanHandle = "00000000-0000-4000-8000-000000000224";
    await pool.query(
      `INSERT INTO ${task} (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
       VALUES ($1, 'fixtures', 'bsd', 'hash-proved', $2, $1, 1, 1, $3, NULL, 'failed')`,
      [provedReq, now, new Date(now.getTime() + 10_000)],
    );
    await pool.query(
      `INSERT INTO ${attempt} (request_id, ordinal, attempt_id, node, reserved, known_used, result_class, started_at, finished_at, current_page_no, page_in_flight)
       VALUES ($1, 1, $2, 'B', 10, 2, 'failed', $3, $4, 2, false)`,
      [provedReq, provedAttempt, now, new Date(now.getTime() + 5_000)],
    );
    await pool.query(
      `INSERT INTO ${handleTable} (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled, created_at)
       VALUES ($1, $2, 'bsd', 'bsd#1', 'fixtures', $3::jsonb, 10, 2, false, $4),
              ($5, NULL, 'bsd', 'bsd#1', 'fixtures', $6::jsonb, 4, NULL, false, $7)`,
      [
        provedHandle, provedAttempt, JSON.stringify([{ minute: "proved" }]), now,
        orphanHandle, JSON.stringify([{ minute: "orphan" }]), now,
      ],
    );
    expect(await ledger.recoverUnsettledQuotaHandles(afterDeadline, release)).toBe(2);
    expect(await ledger.recoverUnsettledQuotaHandles(new Date(afterDeadline.getTime() + 86_400_000), release)).toBe(0);
    expect(await ledger.recoverUnsettledQuotaHandles(new Date(afterDeadline.getTime() + 172_800_000), release)).toBe(0);
    expect(released).toEqual([{ buckets: [{ minute: "proved" }], units: 8 }]);
    const provedRow = await pool.query(`SELECT known_used, settlement_state FROM ${handleTable} WHERE handle_id = $1`, [provedHandle]);
    expect(provedRow.rows[0]).toMatchObject({ known_used: 2, settlement_state: "settled" });
    // 缺少关联 attempt 行绝不推断为未发出，进入异常对账 held（释放 0）。
    const orphanRow = await pool.query(`SELECT settlement_state, settled FROM ${handleTable} WHERE handle_id = $1`, [orphanHandle]);
    expect(orphanRow.rows[0]).toMatchObject({ settlement_state: "held", settled: true });

    const pageHandle = "00000000-0000-4000-8000-000000000216";
    await pool.query(
      `INSERT INTO ${handleTable} (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled)
       VALUES ($1, $2, 'bsd', 'bsd#1', 'fixtures', $3::jsonb, 3, 2, false)`,
      [pageHandle, activeAttempt, JSON.stringify([{ minute: "old" }])],
    );
    const pageReleased: number[] = [];
    const firstSettle = await ledger.settleQuotaHandle(pageHandle, { execution: "none", calls: 0 }, async (_tx, _buckets, units) => {
      pageReleased.push(units);
    });
    const secondSettle = await ledger.settleQuotaHandle(pageHandle, { execution: "none", calls: 0 }, async (_tx, _buckets, units) => {
      pageReleased.push(units);
    });
    expect(firstSettle.releaseUnits).toBe(1);
    expect(secondSettle.already).toBe(true);
    expect(pageReleased).toEqual([1]);
    const pageRow = await pool.query(`SELECT known_used FROM ${handleTable} WHERE handle_id = $1`, [pageHandle]);
    expect(pageRow.rows[0]?.known_used).toBe(2);
  });

  it("keeps C page and result when a later B attempt succeeds or fails", async () => {
    const ledger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const request = buildCollectorRequest({
      node: "C",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: {
        league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
        mode: "range",
        from: "2026-12-15",
        to: "2026-12-16",
      },
    });
    const handle = await ledger.recordStart(request, {
      scheduled_at: new Date(now.getTime() - 60_000),
      start_page: 1,
      config_version: 1,
      deadline: new Date(now.getTime() + 60_000),
      reserved: 2,
      attempt_started_at: now,
    });
    await ledger.recordPage({
      batch_id: handle.batch_id,
      page_no: 1,
      request,
      next_cursor: "cursor",
      verified_rows: [{ id: 1 }],
      expires_at: new Date(now.getTime() + 10 * 60_000),
      digest: "c-digest",
      calls: 2,
    });
    await ledger.recordFinish({
      handle,
      calls: 2,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "c-result",
      resultPayload: { rows: 1 },
      now,
    });
    const lateAttempt = "00000000-0000-4000-8000-000000000231";
    await pool.query(
      `INSERT INTO ${qualifiedTable(SCHEMA, "collector_attempt")}
         (request_id, ordinal, attempt_id, node, reserved, started_at)
       VALUES ($1, 2, $2, 'B', 1, $3)`,
      [request.request_id, lateAttempt, now],
    );
    const late = { ...request, node: "B" as const, attempt_id: lateAttempt };
    await expect(ledger.recordPage({
      batch_id: handle.batch_id,
      page_no: 1,
      request: late,
      next_cursor: "other",
      verified_rows: [{ id: 2 }],
      expires_at: new Date(now.getTime() + 10 * 60_000),
      digest: "b-digest",
      calls: 1,
    })).rejects.toThrow("COLLECTOR_PAGE_DIGEST_CONFLICT");
    await ledger.recordFinish({
      handle: { ...handle, attempt_id: lateAttempt },
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "b-result",
      resultPayload: { rows: 9 },
      now,
    });
    const page = await pool.query(
      `SELECT digest FROM ${qualifiedTable(SCHEMA, "collector_page")} WHERE batch_id = $1 AND page_no = 1`,
      [handle.batch_id],
    );
    expect(page.rows[0]?.digest).toBe("c-digest");
    const result = await pool.query(
      `SELECT attempt_id::text AS attempt_id, digest FROM ${qualifiedTable(SCHEMA, "collector_result")} WHERE request_id = $1`,
      [request.request_id],
    );
    expect(result.rows).toEqual([{ attempt_id: request.attempt_id, digest: "c-result" }]);
    const task = await pool.query(
      `SELECT state FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`,
      [request.request_id],
    );
    expect(task.rows[0]?.state).toBe("collected");
  });

  it("does not let an older key write replace a newer failure or success", async () => {
    const source = {
      source_id: "bsd",
      provider: "bsd",
      adapter: "bsd",
      base_url: "https://x",
      api_key: "k",
      api_keys: [{ key_id: "bsd#1", api_key: "k", env_name: "K", max_per_minute: 30 }],
      auth: { header: "Authorization", scheme: "token" },
      max_per_minute: 30,
      daily_cap: 100,
      hourly_cap: null,
      monthly_cap: null,
      day_boundary: "utc",
      pool_strategy: "least_used",
      leagues: [],
    } as unknown as ProviderSource;
    const now = new Date("2026-12-15T12:00:00.000Z");
    const keyDb = () => createPostgresDocumentDbFromPool(pool, {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    });
    const failureStore = new CloudBaseProviderKeyStateStore(keyDb(), NAMESPACE);
    const older = new KeyPool(source, failureStore);
    const newer = new KeyPool(source, failureStore);
    await older.observeDispatch("bsd#1");
    await newer.observeDispatch("bsd#1");
    await newer.markFailure("bsd#1", { kind: "rate_limit", resetAt: new Date(now.getTime() + 60_000) }, new Date(now.getTime() + 1_000));
    await older.markSuccess("bsd#1", new Date(now.getTime() + 500));
    expect((await failureStore.get("bsd#1"))?.status).toBe("cooldown");
    const successSource = {
      ...source,
      api_keys: [{ key_id: "bsd#2", api_key: "k", env_name: "K", max_per_minute: 30 }],
    } as unknown as ProviderSource;
    const successStore = new CloudBaseProviderKeyStateStore(keyDb(), NAMESPACE);
    const oldFailure = new KeyPool(successSource, successStore);
    const newSuccess = new KeyPool(successSource, successStore);
    await oldFailure.observeDispatch("bsd#2");
    await newSuccess.observeDispatch("bsd#2");
    await newSuccess.markSuccess("bsd#2", new Date(now.getTime() + 2_000));
    await oldFailure.markFailure("bsd#2", { kind: "server_error" }, new Date(now.getTime() + 500));
    expect((await successStore.get("bsd#2"))?.status).toBe("healthy");
  });

  it("runs drill, manual route, and trial settlement without SQL bind errors", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const owner = "lease-13-1";
    const health = (node: "B" | "C", state: "healthy" | "isolated", extra: Record<string, unknown> = {}) => ({
      node,
      state,
      failure_count: state === "isolated" ? 2 : 0,
      healthy_since: state === "healthy" ? now : null,
      blocked_until: null,
      trial_id: null as string | null,
      last_success: state === "healthy" ? now : null,
      observed_at: now,
      ...extra,
    });
    expect(await store.acquireRouteLease(owner, now, new Date(now.getTime() + 60_000))).toBe(true);
    await store.upsertHealth({ node: "B", health: health("B", "healthy"), seq: 1 });
    await store.upsertHealth({ node: "C", health: health("C", "healthy"), seq: 1 });
    const started = await store.startDrillAtomic({
      commandId: "00000000-0000-4000-8000-000000001301",
      actor: "admin-1",
      expectedEpoch: 1,
      leaseOwner: owner,
      now,
    });
    expect(started.ok).toBe(true);
    if (started.ok) expect(started.route.active_node).toBe("C");
    const finished = await store.finishDrillAtomic({
      commandId: "00000000-0000-4000-8000-000000001301",
      restoreActiveNode: "B",
      restoreMode: "auto",
      leaseOwner: owner,
      now,
    });
    expect(finished.leaseLost).toBe(false);
    expect(finished.updated?.active_node).toBe("B");
    const manual = await store.applyManualRouteChange({
      commandId: "00000000-0000-4000-8000-000000001302",
      actor: "admin-1",
      reason: "prefer c",
      mode: "prefer_c",
      activeNode: "C",
      leaseOwner: owner,
      now,
    });
    expect(manual?.mode).toBe("prefer_c");
    expect(manual?.active_node).toBe("C");
    await store.upsertHealth({
      node: "B",
      health: health("B", "isolated", {
        trial_id: "trial-13-1",
        trial_lease_owner: "trial-owner",
        trial_lease_until: new Date(now.getTime() + 60_000),
      }),
      seq: 2,
    });
    expect(await store.settleTrial("B", "trial-13-1", "trial-owner", true, false, now)).toBe(true);
    const failed = await store.settleTrial("B", "trial-13-1", "trial-owner", false, true, now);
    expect(failed).toBe(false);
  });

  it("counts one concurrent test_delivery and replays an illegal command", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const service = new AdminOpsService(store);
    const commandId = "00000000-0000-4000-8000-000000001311";
    const body = {
      command_id: commandId,
      expected_version: 0,
      action: "test_delivery",
      params: { channel: "email" },
      reason: "once",
      confirmed: true,
    };
    const [left, right] = await Promise.all([
      service.submitCommand(body, "admin-rate"),
      service.submitCommand(body, "admin-rate"),
    ]);
    expect([left.status, right.status].sort()).toEqual(["pending", "pending"]);
    expect([left.replay, right.replay].filter(Boolean)).toHaveLength(1);
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "ops_command")} WHERE command_id = $1`,
      [commandId],
    );
    expect(rows.rows[0]?.n).toBe(1);
    await expect(service.submitCommand({
      ...body,
      command_id: "00000000-0000-4000-8000-000000001312",
    }, "admin-rate")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const badId = "00000000-0000-4000-8000-000000001313";
    const bad = {
      command_id: badId,
      expected_version: 0,
      action: "test_delivery",
      params: { channel: "sms" },
      reason: "illegal",
      confirmed: true,
    };
    await expect(service.submitCommand(bad, "admin-bad")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(service.submitCommand(bad, "admin-bad")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const failed = await pool.query(
      `SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "ops_command")} WHERE command_id = $1`,
      [badId],
    );
    expect(failed.rows[0]?.n).toBe(1);
  });

  it("pages four history kinds with a composite cursor", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const older = new Date("2026-12-15T08:00:00.000Z");
    const newer = new Date("2026-12-15T09:00:00.000Z");
    const latest = await store.getLatestConfig();
    const configOld = await store.appendConfig(latest.body, "admin", "older");
    const configNew = await store.appendConfig(latest.body, "admin", "newer");
    await pool.query(`UPDATE ${qualifiedTable(SCHEMA, "ops_config")} SET created_at = $2 WHERE version = $1`, [configOld.version, older]);
    await pool.query(`UPDATE ${qualifiedTable(SCHEMA, "ops_config")} SET created_at = $2 WHERE version = $1`, [configNew.version, newer]);
    await pool.query(
      `INSERT INTO ${qualifiedTable(SCHEMA, "ops_command")}
         (command_id, actor, payload_hash, action, reason, status, created_at)
       VALUES ($1, 'admin', 'h1', 'set_mode', 'old', 'pending', $3),
              ($2, 'admin', 'h2', 'set_mode', 'new', 'pending', $4)`,
      [
        "00000000-0000-4000-8000-000000001321",
        "00000000-0000-4000-8000-000000001322",
        older,
        newer,
      ],
    );
    const eventOld = await store.openEvent({ kind: "clock_offset", target: "A", phase: "open", severity: "warning", summary: { n: 1 }, now: older });
    const eventNew = await store.openEvent({ kind: "probe_down", target: "B", phase: "open", severity: "warning", summary: { n: 2 }, now: newer });
    await store.createDeliveries(eventOld, ["email"], { email: "old@example.com" }, older);
    await store.createDeliveries(eventNew, ["email"], { email: "new@example.com" }, newer);
    await pool.query(`UPDATE ${qualifiedTable(SCHEMA, "ops_delivery")} SET created_at = $2 WHERE event_id = $1`, [eventOld.event_id, older]);
    await pool.query(`UPDATE ${qualifiedTable(SCHEMA, "ops_delivery")} SET created_at = $2 WHERE event_id = $1`, [eventNew.event_id, newer]);
    const page = async (kind: string, atField: "created_at" | "opened_at") => {
      const first = await store.listHistory(kind, 1);
      expect(first).toHaveLength(1);
      const head = first[0]!;
      const next = await store.listHistory(kind, 1, `${String(head[atField])}|${String(head.id)}`);
      expect(next.length).toBeGreaterThan(0);
      expect(next[0]?.id).not.toBe(head.id);
    };
    await page("command", "created_at");
    await page("config", "created_at");
    await page("event", "opened_at");
    await page("delivery", "created_at");
  });

  it("rejects late writes after closeWrites, including inside an open transaction", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const pending = store.withTransaction(async (tx) => {
      entered();
      await hold;
      const wrote = await tx.upsertHealth({
        node: "B",
        seq: 1,
        health: {
          node: "B", state: "healthy", failure_count: 0, healthy_since: now, blocked_until: null,
          trial_id: null, last_success: now, observed_at: now,
        },
      });
      expect(wrote).toBe(false);
      await tx.upsertProcess({
        node: "A", role: "ops", instance_id: "late", boot_id: "00000000-0000-4000-8000-000000001331",
        heartbeat_at: now, applied_version: 1, next_wake_at: null, tick_started_at: null,
        build: "1", protocol: 1, config_digest: null, clock_offset_ms: null,
      });
    });
    await ready;
    store.closeWrites();
    release();
    await pending;
    const health = await pool.query(`SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "ops_health")} WHERE node = 'B' AND scope = 'node'`);
    const process = await pool.query(`SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "ops_process")} WHERE instance_id = 'late'`);
    expect(health.rows[0]?.n).toBe(0);
    expect(process.rows[0]?.n).toBe(0);
  });

  it("watchdog allows 120s grace, alerts a stuck periodic, and a stale non-periodic latest row", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const nowMs = Date.now();
    const beat = async (role: "api" | "worker" | "ops" | "periodic" | "collector", node: "A" | "B" | "C", at: Date, extra: { next_wake_at?: Date | null; tick_started_at?: Date | null } = {}) => {
      await store.upsertProcess({
        node, role, instance_id: `${node}-${role}`, boot_id: "00000000-0000-4000-8000-00000000b007",
        heartbeat_at: at, applied_version: 1, next_wake_at: extra.next_wake_at ?? null,
        tick_started_at: extra.tick_started_at ?? null, build: "1", protocol: 1,
        config_digest: null, clock_offset_ms: null,
      });
    };
    const fresh = new Date(nowMs - 5_000);
    for (const role of ["api", "worker", "ops"] as const) await beat(role, "A", fresh);
    await beat("collector", "B", fresh);
    await beat("collector", "C", fresh);
    const script = fileURLToPath(new URL("../../scripts/ops-watchdog.mjs", import.meta.url));
    const run = (extra: Record<string, string> = {}) => spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, FOOTBALL_DATABASE_URL: DATABASE_URL, FOOTBALL_DATABASE_SCHEMA: SCHEMA, ...extra },
      encoding: "utf8",
    });
    await pool.query(`DELETE FROM ${qualifiedTable(SCHEMA, "ops_process")} WHERE node = 'A' AND role = 'api'`);
    expect(run({ FOOTBALL_WATCHDOG_BOOT_AT: new Date(nowMs - 30_000).toISOString() }).status).toBe(0);
    expect(run({ FOOTBALL_WATCHDOG_BOOT_AT: new Date(nowMs - 180_000).toISOString() }).status).toBe(1);
    await beat("api", "A", fresh);
    await beat("periodic", "A", new Date(nowMs - 120_000), {
      next_wake_at: new Date(nowMs + 60_000),
      tick_started_at: new Date(nowMs - 90_000),
    });
    expect(run({ FOOTBALL_PERIODIC_ENABLED: "true" }).status).toBe(1);
    await pool.query(`DELETE FROM ${qualifiedTable(SCHEMA, "ops_process")} WHERE role = 'periodic'`);
    await beat("api", "A", new Date(nowMs - 120_000));
    expect(run().status).toBe(1);
  });

  it("[14.2] 真库释放 JSONB 额度句柄（bucket_start 为 ISO 字符串）不再抛 TypeError", async () => {
    const query = createPostgresQueryFn(pool);
    const ledger = new CollectorLedger(query, SCHEMA);
    const usage = new CloudBaseProviderUsageStore({} as CloudBaseDb, NAMESPACE, SCHEMA);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const bucket: ProviderUsageBucket = {
      source_id: "bsd",
      bucket_type: "minute",
      bucket_key: "202612151200",
      bucket_start: now,
    };
    await usage.reserveBucketsInTx(query, [bucket], 4);
    const handleTable = qualifiedTable(SCHEMA, "collector_quota_handle");
    const taskTable = qualifiedTable(SCHEMA, "collector_task");
    const attemptTable = qualifiedTable(SCHEMA, "collector_attempt");
    const settleHandle = "00000000-0000-4000-8000-000000000311";
    const recoverHandle = "00000000-0000-4000-8000-000000000312";
    const recReqId = "00000000-0000-4000-8000-000000000313";
    const recAttemptId = "00000000-0000-4000-8000-000000000314";
    await pool.query(
      `INSERT INTO ${taskTable} (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
       VALUES ($1, 'fixtures', 'bsd', 'hash-rec', $2, $1, 1, 1, $3, NULL, 'queued')`,
      [recReqId, now, new Date(now.getTime() - 1_000)],
    );
    await pool.query(
      `INSERT INTO ${attemptTable} (request_id, ordinal, attempt_id, node, reserved, known_used, result_class, started_at, finished_at, current_page_no, page_in_flight)
       VALUES ($1, 1, $2, 'B', 1, 0, 'not_executed', $3, $3, 1, false)`,
      [recReqId, recAttemptId, new Date(now.getTime() - 2_000)],
    );
    // PG jsonb 读回的 buckets 里 bucket_start 一定是字符串，正是 14.2 的现场。
    const storedBuckets = JSON.stringify([{ ...bucket, bucket_start: now.toISOString() }]);
    await pool.query(
      `INSERT INTO ${handleTable} (handle_id, attempt_id, source_id, key_ref, job, buckets, reserved, known_used, settled)
       VALUES ($1, NULL, 'bsd', 'bsd#1', 'fixtures', $2::jsonb, 3, NULL, false),
              ($3, $4, 'bsd', 'bsd#1', 'fixtures', $2::jsonb, 1, 0, false)`,
      [settleHandle, storedBuckets, recoverHandle, recAttemptId],
    );
    const release = (txQuery: Parameters<NonNullable<Parameters<CollectorLedger["settleQuotaHandle"]>[2]>>[0], buckets: unknown, units: number) =>
      usage.releaseBucketsInTx(txQuery, buckets as ProviderUsageBucket[], units);

    const settled = await ledger.settleQuotaHandle(settleHandle, { execution: "none", calls: 0 }, release);
    expect(settled).toMatchObject({ already: false, missing: false, releaseUnits: 3 });
    const usageTable = qualifiedTable(SCHEMA, cloudBaseCollectionName(NAMESPACE, "provider_usage"));
    const row = await pool.query(
      `SELECT COALESCE((document->>'request_count')::numeric, 0) AS used FROM ${usageTable} WHERE _id = $1`,
      [usageBucketId(bucket)],
    );
    expect(Number(row.rows[0]?.used)).toBe(1);

    // 启动恢复路径同样从 jsonb 读回 buckets，必须零异常并释放回 0。
    expect(await ledger.recoverUnsettledQuotaHandles(now, release)).toBe(1);
    expect(await ledger.recoverUnsettledQuotaHandles(now, release)).toBe(0);
    const rowAfter = await pool.query(
      `SELECT COALESCE((document->>'request_count')::numeric, 0) AS used FROM ${usageTable} WHERE _id = $1`,
      [usageBucketId(bucket)],
    );
    expect(Number(rowAfter.rows[0]?.used)).toBe(0);
  });

  it("[14.5] 非假死尝试不覆盖 last_hang_attempt_id，也不延长隔离", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);
    const taskTable = qualifiedTable(SCHEMA, "collector_task");
    const attemptTable = qualifiedTable(SCHEMA, "collector_attempt");
    const healthTable = qualifiedTable(SCHEMA, "ops_health");
    const seedAttempt = async (
      requestId: string,
      attemptId: string,
      provider: string,
      resultClass: string,
      finishedAt: Date,
      timedOut = false,
    ): Promise<void> => {
      await pool.query(
        `INSERT INTO ${taskTable}
           (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
         VALUES ($1, 'fixtures', $2, $3, $4, $5, 1, 1, $6, NULL, 'collected')`,
        [requestId, provider, `hash-${requestId}`, finishedAt, requestId, at(600_000)],
      );
      await pool.query(
        `INSERT INTO ${attemptTable} (request_id, ordinal, attempt_id, node, reserved, result_class, execution, end_reason, timed_out, started_at, finished_at)
         VALUES ($1, 1, $2, 'B', 1, $3, 'started', $6, $7, $4, $5)`,
        [requestId, attemptId, resultClass, new Date(finishedAt.getTime() - 1_000), finishedAt, timedOut ? resultClass : "N_INVALID_ENVELOPE", timedOut],
      );
    };
    const fdHang = "00000000-0000-4000-8000-000000000421";
    const bsdHang = "00000000-0000-4000-8000-000000000422";
    const normalAttempt = "00000000-0000-4000-8000-000000000423";
    const oldHang = "00000000-0000-4000-8000-000000000424";
    await seedAttempt("00000000-0000-4000-8000-000000000431", "00000000-0000-4000-8000-000000000441", "fd", "P_TIMEOUT", at(-20_000), true);
    await seedAttempt("00000000-0000-4000-8000-000000000432", fdHang, "fd", "P_TIMEOUT", at(-10_000), true);
    await seedAttempt("00000000-0000-4000-8000-000000000433", "00000000-0000-4000-8000-000000000442", "bsd", "COLLECTOR_TIMEOUT", at(-18_000), true);
    await seedAttempt("00000000-0000-4000-8000-000000000434", bsdHang, "bsd", "COLLECTOR_TIMEOUT", at(-8_000), true);
    // 第 3 源在两条假死之后产生一条非假死尝试：不得抢走归因。
    await seedAttempt("00000000-0000-4000-8000-000000000435", normalAttempt, "5d", "P_OK", at(-2_000), false);
    await pool.query(
      `INSERT INTO ${healthTable}
         (node, scope, state, seq, observed_at, blocked_until, last_isolated_at, last_hang_attempt_id, failure_count)
       VALUES ('B', 'node', 'isolated', 1, $1, $2, $3, $4, 2)`,
      [at(-60_000), at(-1_000), at(-50_000), oldHang],
    );

    const daemon = new OpsDaemon({ store, env: {}, now: () => now });
    await (daemon as unknown as { evaluateBusinessTimeouts(now: Date): Promise<void> })
      .evaluateBusinessTimeouts(now);

    const row = await pool.query(
      `SELECT state, last_hang_attempt_id::text AS hang, blocked_until FROM ${healthTable}
       WHERE node = 'B' AND scope = 'node'`,
    );
    const hang = String(row.rows[0]?.hang ?? "");
    expect(hang).not.toBe(normalAttempt);
    expect([fdHang, bsdHang]).toContain(hang);
    expect(new Date(String(row.rows[0]?.blocked_until)).getTime()).toBe(at(60_000).getTime());
  });

  it("[R4-16] 只有真实超时进入假死统计，非法响应和中间成功都不触发", async () => {
    const store = new OpsStore(createPostgresQueryFn(pool), SCHEMA, NAMESPACE);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);
    const taskTable = qualifiedTable(SCHEMA, "collector_task");
    const attemptTable = qualifiedTable(SCHEMA, "collector_attempt");
    const healthTable = qualifiedTable(SCHEMA, "ops_health");
    const seed = async (
      index: number,
      provider: string,
      resultClass: string,
      endReason: string,
      timedOut: boolean,
      finishedAt: Date,
    ): Promise<string> => {
      const requestId = `00000000-0000-4000-8000-0000000005${String(index).padStart(2, "0")}`;
      const attemptId = `00000000-0000-4000-8000-0000000006${String(index).padStart(2, "0")}`;
      await pool.query(
        `INSERT INTO ${taskTable}
           (request_id, job, provider, query_hash, scheduled_at, batch_id, start_page, config_version, deadline, active_attempt, state)
         VALUES ($1, 'fixtures', $2, $3, $4, $1, 1, 1, $5, NULL, 'collected')`,
        [requestId, provider, `hash-${requestId}`, finishedAt, at(600_000)],
      );
      await pool.query(
        `INSERT INTO ${attemptTable}
           (request_id, ordinal, attempt_id, node, reserved, result_class, execution, end_reason, timed_out, started_at, finished_at)
         VALUES ($1, 1, $2, 'B', 1, $3, 'started', $4, $5, $6, $7)`,
        [requestId, attemptId, resultClass, endReason, timedOut, new Date(finishedAt.getTime() - 1_000), finishedAt],
      );
      return attemptId;
    };
    // bsd：两次真实超时 → 暂停该来源 60 秒。
    await seed(1, "bsd", "failed", "P_TIMEOUT", true, at(-20_000));
    await seed(2, "bsd", "failed", "COLLECTOR_TIMEOUT", true, at(-10_000));
    // fd：两条非法信封（未知，不算超时）→ 不暂停。
    await seed(3, "fd", "unknown", "N_INVALID_ENVELOPE", false, at(-9_000));
    await seed(4, "fd", "unknown", "N_INVALID_ENVELOPE", false, at(-8_000));
    // 5d：超时 → 成功 → 超时，中间成功打断连续性 → 不暂停。
    await seed(5, "5d", "failed", "P_TIMEOUT", true, at(-7_000));
    await seed(6, "5d", "collected", "P_SERVER_ERROR", false, at(-5_000));
    await seed(7, "5d", "failed", "P_TIMEOUT", true, at(-3_000));

    const daemon = new OpsDaemon({ store, env: {}, now: () => now });
    await (daemon as unknown as { evaluateBusinessTimeouts(now: Date): Promise<void> })
      .evaluateBusinessTimeouts(now);

    const rows = await pool.query(
      `SELECT node, scope, state, blocked_until FROM ${healthTable} WHERE node = 'B' AND scope LIKE 'source:%'`,
    );
    const scopes = rows.rows.map((row) => `${String(row.scope)}:${String(row.state)}`);
    expect(scopes).toContain("source:bsd:cooldown");
    expect(scopes).not.toContain("source:fd:cooldown");
    expect(scopes).not.toContain("source:5d:cooldown");
  });

  it("[R4-01/R4-03/R4-11] 真库消费清单、206 deferred 跨分钟续查、clock_timestamp 过期 CAS 同步及 30 天保留清理", async () => {
    const query = createPostgresQueryFn(pool);
    const ledger = new CollectorLedger(query, SCHEMA);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const req1 = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: {
        league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
        mode: "range",
        from: "2026-12-15",
        to: "2026-12-15",
      },
    });
    const scheduled = now;
    const handle1 = await ledger.recordStart(req1, {
      scheduled_at: scheduled,
      start_page: 1,
      config_version: 1,
      deadline: new Date(now.getTime() + 25_000),
      reserved: 1,
      attempt_started_at: now,
    });
    await ledger.recordPage({
      batch_id: handle1.batch_id,
      page_no: 1,
      request: req1,
      next_cursor: "cursor-p2",
      verified_rows: [{ fixture: { id: 101 } }],
      expires_at: new Date(now.getTime() + 10 * 60_000),
      digest: "pg-d1",
      calls: 1,
      now,
    });
    await ledger.recordFinish({
      handle: handle1,
      calls: 1,
      execution: "started",
      ok: true,
      complete: false,
      deferred: true,
      now,
    });
    const afterDefer = await pool.query(
      `SELECT state, active_attempt FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`,
      [handle1.request_id],
    );
    expect(afterDefer.rows[0]).toMatchObject({ state: "deferred", active_attempt: null });

    // 跨分钟后 deadline 已过但页未满 10 分钟：对账保留 deferred，不置 expired
    await ledger.reconcileExpiredAttempts(new Date(now.getTime() + 65_000));
    const stillDeferred = await pool.query(
      `SELECT state FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`,
      [handle1.request_id],
    );
    expect(stillDeferred.rows[0]?.state).toBe("deferred");

    // 第 2 轮使用新 attempt/deadline 续查完成
    const req2 = { ...req1, request_id: "00000000-0000-4000-8000-0000000009a1", attempt_id: "00000000-0000-4000-8000-0000000009a2", cursor: "cursor-p2" };
    const minute2 = new Date(now.getTime() + 70_000);
    const handle2 = await ledger.recordStart(req2, {
      scheduled_at: scheduled,
      start_page: 2,
      config_version: 2,
      deadline: new Date(minute2.getTime() + 25_000),
      reserved: 1,
      batch_id: handle1.batch_id,
      attempt_started_at: minute2,
    });
    const finalPayload = [{ fixture: { id: 101 } }, { fixture: { id: 102 } }];
    await ledger.recordFinish({
      handle: handle2,
      calls: 1,
      execution: "complete",
      ok: true,
      complete: true,
      resultDigest: "pg-final",
      resultPayload: finalPayload,
      expiresAt: new Date(now.getTime() + 10 * 60_000),
      configVersion: 2,
      consumer: "due_match_poll",
      observedAt: minute2,
      jobType: "post_finish_verify",
      seasonId: "2026_2027",
      mappingVersion: "v-pg",
      matchVersion: 1,
      replayable: true,
      now: minute2,
    });

    // R4-03：同分钟再次 recordStart 命中缓存并返回原身份、原 observed_at 与 collected 状态
    const dupHit = await ledger.recordStart(
      { ...req2, attempt_id: "00000000-0000-4000-8000-0000000009a3" },
      {
        scheduled_at: scheduled,
        start_page: 2,
        config_version: 2,
        deadline: new Date(minute2.getTime() + 25_000),
        reserved: 1,
        batch_id: handle1.batch_id,
        attempt_started_at: new Date(minute2.getTime() + 2_000),
      },
    );
    expect(dupHit.attempt_id).toBe(handle2.attempt_id);
    expect(dupHit.observed_at?.toISOString()).toBe(minute2.toISOString());
    expect(dupHit.result_state).toBe("collected");

    // R4-01：固定 2 项消费清单，完成第 1 项后父状态仍为 collected；第 2 项完成后置 applied（含 deferred 任务）并删页
    await ledger.registerConsumptionManifest({
      requestId: handle2.request_id,
      attemptId: handle2.attempt_id,
      consumer: "due_match_poll",
      items: [
        { target_id: "m1", canonical_match_id: "m1", match_basis: { id: 101 } },
        { target_id: "m2", canonical_match_id: "m2", match_basis: { id: 102 } },
      ],
      complete: true,
      now: minute2,
    });
    await query.withSession!(async (sessionQ) => {
      await sessionQ("BEGIN");
      await ledger.applyCollectedItemsTransaction(sessionQ, {
        receipts: [{ requestId: handle2.request_id, attemptId: handle2.attempt_id, consumer: "due_match_poll", targetId: "m1", canonicalMatchId: "m1" }],
        now: new Date(minute2.getTime() + 1_000),
      }, async () => new Map([[`${handle2.request_id}|${handle2.attempt_id}`, { status: "applied" as const, canonicalMatchId: "m1" }]]));
      await sessionQ("COMMIT");
    });
    const afterM1 = await pool.query(
      `SELECT state FROM ${qualifiedTable(SCHEMA, "collector_result")} WHERE request_id = $1`,
      [handle2.request_id],
    );
    expect(afterM1.rows[0]?.state).toBe("collected");

    await query.withSession!(async (sessionQ) => {
      await sessionQ("BEGIN");
      await ledger.applyCollectedItemsTransaction(sessionQ, {
        receipts: [{ requestId: handle2.request_id, attemptId: handle2.attempt_id, consumer: "due_match_poll", targetId: "m2", canonicalMatchId: "m2" }],
        now: new Date(minute2.getTime() + 2_000),
      }, async () => new Map([[`${handle2.request_id}|${handle2.attempt_id}`, { status: "applied" as const, canonicalMatchId: "m2" }]]));
      await sessionQ("COMMIT");
    });
    const afterM2 = await pool.query(
      `SELECT request_id, state FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE batch_id = $1 ORDER BY start_page`,
      [handle1.batch_id],
    );
    expect(afterM2.rows.map((r) => String(r.state))).toEqual(["applied", "applied"]);
    const remainingPages = await pool.query(
      `SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "collector_page")} WHERE batch_id = $1`,
      [handle1.batch_id],
    );
    expect(remainingPages.rows[0]?.n).toBe(0);

    // 30 天保留清理验证：最近记录保留；超过 30 天且已对账终态删除
    expect((await ledger.pruneTerminalRecords(new Date(minute2.getTime() + 10 * 86_400_000), 30)).tasks).toBe(0);
    const day35 = new Date(minute2.getTime() + 35 * 86_400_000);
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "collector_task")} SET deadline = $2, updated_at = $2 WHERE batch_id = $1`,
      [handle1.batch_id, minute2],
    );
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "collector_result")} SET updated_at = $2 WHERE request_id = $1`,
      [handle2.request_id, minute2],
    );
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "collector_consumption_item")} SET created_at = $2, completed_at = $2 WHERE request_id = $1`,
      [handle2.request_id, minute2],
    );
    expect((await ledger.pruneTerminalRecords(day35, 30)).tasks).toBe(2);
  });

  it("[R4-12/R4-05] recordStart 在事务内复查路由 epoch、配置版本与节点/密钥健康变更并干净回滚，markPageInFlight 与响应落账原子切页状态", async () => {
    const query = createPostgresQueryFn(pool);
    const store = new OpsStore(query, SCHEMA, NAMESPACE);
    const ledger = new CollectorLedger(query, SCHEMA);
    const now = new Date();
    const cfg = await store.getLatestConfig();
    const route = await store.getRoute();
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });

    // 1) 选路后节点 B 上的密钥 bsd#1 在 ops_health 中被禁用 -> recordStart 回滚不建 task/attempt，返回 reselect_required。
    await store.upsertHealth({
      node: "B",
      scope: "key:bsd#1",
      seq: 1,
      health: { node: "B", state: "disabled", failure_count: 1, healthy_since: null, blocked_until: null, trial_id: null, last_success: null, observed_at: now },
    });
    const rejected = await ledger.recordStart(req, {
      scheduled_at: now,
      start_page: 1,
      config_version: cfg.version,
      deadline: new Date(now.getTime() + 25_000),
      reserved: 2,
      attempt_started_at: now,
      recheck_eligibility: true,
      expected_route_epoch: route.epoch,
      expected_config_version: cfg.version,
    });
    expect(rejected.reselect_required).toBe(true);
    const rowsAfterRollback = await pool.query(`SELECT count(*)::int AS n FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`, [req.request_id]);
    expect(rowsAfterRollback.rows[0]?.n).toBe(0);

    // 2) 改选 C 后合法建账：发前 markPageInFlight 将 current_page_no=1, page_in_flight=true 持久化，recordPage/recordFinish 清回 false。
    const reqC = { ...req, node: "C" as const };
    const started = await ledger.recordStart(reqC, {
      scheduled_at: now,
      start_page: 1,
      config_version: cfg.version,
      deadline: new Date(now.getTime() + 25_000),
      reserved: 4,
      attempt_started_at: now,
      recheck_eligibility: true,
      expected_route_epoch: route.epoch,
      expected_config_version: cfg.version,
    });
    expect(started.reselect_required).toBeUndefined();
    await ledger.markPageInFlight({ requestId: started.request_id, attemptId: started.attempt_id, pageNo: 1, now });
    const inFlightRow = await pool.query(`SELECT current_page_no, page_in_flight, page_sent_at FROM ${qualifiedTable(SCHEMA, "collector_attempt")} WHERE attempt_id = $1`, [started.attempt_id]);
    expect(inFlightRow.rows[0]).toMatchObject({ current_page_no: 1, page_in_flight: true });
    await ledger.recordPage({
      batch_id: started.batch_id,
      page_no: 1,
      request: reqC,
      next_cursor: "p2",
      verified_rows: [{ fixture: { id: 1 } }],
      expires_at: new Date(now.getTime() + 600_000),
      digest: "d1",
      calls: 1,
      now,
    });
    const clearedRow = await pool.query(`SELECT page_in_flight FROM ${qualifiedTable(SCHEMA, "collector_attempt")} WHERE attempt_id = $1`, [started.attempt_id]);
    expect(clearedRow.rows[0]?.page_in_flight).toBe(false);

    // P0-2：ops_key_binding 存在多修订（rev1 inactive, rev2 active）时，选到 active 最新修订。
    await pool.query(
      `INSERT INTO ${qualifiedTable(SCHEMA, "ops_key_binding")} (key_ref, revision, expected_fingerprint, active, activated_at, operator)
       VALUES ('bsd#1', 1, 'fp-old', false, now(), 'admin'), ('bsd#1', 2, 'fp-new', true, now(), 'admin')`,
    );
    const rotated = await ledger.recordStart({
      ...reqC,
      request_id: "00000000-0000-4000-8000-000000000890",
      attempt_id: "00000000-0000-4000-8000-000000000891",
    }, {
      scheduled_at: new Date(now.getTime() + 60_000),
      start_page: 1,
      config_version: cfg.version,
      deadline: new Date(now.getTime() + 85_000),
      reserved: 2,
      attempt_started_at: new Date(now.getTime() + 60_000),
      recheck_eligibility: true,
      expected_route_epoch: route.epoch,
      expected_config_version: cfg.version,
      expected_key_fingerprint: "fp-new",
    });
    expect(rotated.reselect_required).toBeUndefined();

    // P0-4：getLatestRawConfig 返回真实库体（不替换成 defaults）。
    await pool.query(
      `INSERT INTO ${qualifiedTable(SCHEMA, "ops_config")} (version, body, actor, reason)
       VALUES ($1, '{"attempt_timeout_s": 50, "task_timeout_s": 10}'::jsonb, 'bad', 'bad')`,
      [cfg.version + 1],
    );
    const raw = await store.getLatestRawConfig();
    expect(raw.version).toBe(cfg.version + 1);
    expect((raw.body as Record<string, unknown>).attempt_timeout_s).toBe(50);
  });

  it("[R4-07 PG] 迟到探测 seq CAS 冲突不覆盖人工禁用与试用租约，C 验证成功不解除手工禁用", async () => {
    const query = createPostgresQueryFn(pool);
    const store = new OpsStore(query, SCHEMA, NAMESPACE);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    await store.upsertHealth({
      node: "B",
      seq: 1,
      health: { node: "B", state: "healthy", failure_count: 0, healthy_since: now, blocked_until: null, trial_id: null, last_success: now, observed_at: now },
    });
    let releaseHttp!: () => void;
    const httpHeld = new Promise<void>((resolve) => { releaseHttp = resolve; });
    let probeReachedHttp!: () => void;
    const waitHttpStarted = new Promise<void>((resolve) => { probeReachedHttp = resolve; });
    const daemon = new OpsDaemon({
      store,
      env: { COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "b", COLLECTOR_C_URL: "https://collector-c.example", COLLECTOR_C_TOKEN: "c" },
      now: () => now,
      fetchImpl: (async (url: string) => {
        if (String(url).includes("collector-b")) {
          probeReachedHttp();
          await httpHeld;
          return new Response("down", { status: 503 });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });
    const probing = (daemon as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(now);
    await waitHttpStarted;
    await store.setNodeState("B", false, new Date(now.getTime() + 600_000), "admin-1", "disable-during-probe", now);
    releaseHttp();
    await probing;

    const bRow = (await store.getHealth("B"))[0];
    expect(bRow?.state).toBe("disabled");
    expect(bRow?.manual_state).toBe("disabled");
    expect(bRow?.seq).toBe(2);

    await store.markCValidationDue("bsd", now);
    const cToken = await store.claimCValidation("bsd", new Date(now.getTime() + 1_000), new Date(now.getTime() - 86_400_000));
    expect(cToken).toBeTruthy();
    await store.setSourceState("C", "bsd", false, new Date(now.getTime() + 600_000), "admin-1", "manual-source-disable", now);
    await store.markCValidationSuccess("bsd", new Date(now.getTime() + 5_000), cToken);
    const cSrc = (await store.listHealthAll("C")).find((item) => item.scope === "source:bsd");
    expect(cSrc?.manual_state).toBe("disabled");
    expect(cSrc?.state).toBe("disabled");
  });

  it("[R4-08 PG] 并发禁用 B 与 C 至多一个成功；并发同版本 patch_config 至多一个成功；过期执行器 finishCommand 影响 0 行；set_source 原子回滚", async () => {
    const query = createPostgresQueryFn(pool);
    const store1 = new OpsStore(query, SCHEMA, NAMESPACE);
    const store2 = new OpsStore(query, SCHEMA, NAMESPACE);
    const service = new AdminOpsService(store1);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const untilIso = new Date(now.getTime() + 600_000).toISOString();
    await store1.upsertHealth({
      node: "B", seq: 1,
      health: { node: "B", state: "healthy", failure_count: 0, healthy_since: now, blocked_until: null, trial_id: null, last_success: now, observed_at: now },
    });
    await store1.upsertHealth({
      node: "C", seq: 1,
      health: { node: "C", state: "healthy", failure_count: 0, healthy_since: now, blocked_until: null, trial_id: null, last_success: now, observed_at: now },
    });

    const cmdB = "00000000-0000-4000-8000-00000000c801";
    const cmdC = "00000000-0000-4000-8000-00000000c802";
    await service.submitCommand({ command_id: cmdB, expected_version: 0, action: "set_node", params: { target: "B", enabled: false, until: untilIso }, reason: "disable b", confirmed: true }, "admin-1");
    await service.submitCommand({ command_id: cmdC, expected_version: 0, action: "set_node", params: { target: "C", enabled: false, until: untilIso }, reason: "disable c", confirmed: true }, "admin-2");
    const claimedB = (await store1.claimCommands(now, 1, "exec-1"))[0]!;
    const claimedC = (await store2.claimCommands(now, 1, "exec-2"))[0]!;
    const disableRes = await Promise.all([
      store1.executeSetNodeCommandAtomic({
        commandId: claimedB.command_id, leaseOwner: "exec-1", claimToken: claimedB.claim_token!, actor: "admin-1", reason: "disable b",
        target: String(claimedB.before?.params && (claimedB.before.params as Record<string, unknown>).target) as "B" | "C", enabled: false, until: new Date(untilIso),
      }),
      store2.executeSetNodeCommandAtomic({
        commandId: claimedC.command_id, leaseOwner: "exec-2", claimToken: claimedC.claim_token!, actor: "admin-2", reason: "disable c",
        target: String(claimedC.before?.params && (claimedC.before.params as Record<string, unknown>).target) as "B" | "C", enabled: false, until: new Date(untilIso),
      }),
    ]);
    expect(disableRes.filter((r) => r.status === "succeeded")).toHaveLength(1);
    expect(disableRes.filter((r) => r.status === "failed" && r.errorCode === "LAST_NODE_UNAVAILABLE")).toHaveLength(1);

    // 并发同 expected_version=0 patch_config 至多一个成功
    const p1 = "00000000-0000-4000-8000-00000000c803";
    const p2 = "00000000-0000-4000-8000-00000000c804";
    await service.submitCommand({ command_id: p1, expected_version: 0, action: "patch_config", params: { config: { concurrency: 2 } }, reason: "p1", confirmed: true }, "admin-1");
    await service.submitCommand({ command_id: p2, expected_version: 0, action: "patch_config", params: { config: { concurrency: 3 } }, reason: "p2", confirmed: true }, "admin-2");
    const cp1 = (await store1.claimCommands(now, 1, "exec-1"))[0]!;
    const cp2 = (await store2.claimCommands(now, 1, "exec-2"))[0]!;
    const patchRes = await Promise.all([
      store1.executePatchConfigCommandAtomic({ commandId: cp1.command_id, leaseOwner: "exec-1", claimToken: cp1.claim_token!, actor: "admin-1", reason: "p1", expectedVersion: 0, patch: (cp1.before?.params as Record<string, Record<string, unknown>>).config ?? {} }),
      store2.executePatchConfigCommandAtomic({ commandId: cp2.command_id, leaseOwner: "exec-2", claimToken: cp2.claim_token!, actor: "admin-2", reason: "p2", expectedVersion: 0, patch: (cp2.before?.params as Record<string, Record<string, unknown>>).config ?? {} }),
    ]);
    expect(patchRes.filter((r) => r.status === "succeeded")).toHaveLength(1);
    expect(patchRes.filter((r) => r.status === "failed" && r.errorCode === "CONFIG_VERSION_CONFLICT")).toHaveLength(1);

    // 过期执行器 finishCommand 影响 0 行
    const staleCmdId = "00000000-0000-4000-8000-00000000c805";
    await service.submitCommand({ command_id: staleCmdId, expected_version: 1, action: "probe", params: { node: "all" }, reason: "stale", confirmed: true }, "admin-1");
    const firstLease = (await store1.claimCommands(now, 1, "exec-old"))[0]!;
    await pool.query(`UPDATE ${qualifiedTable(SCHEMA, "ops_command")} SET lease_until = now() - interval '5 seconds' WHERE command_id = $1`, [staleCmdId]);
    const secondLease = (await store2.claimCommands(now, 1, "exec-new"))[0]!;
    expect(secondLease.claim_token).not.toBe(firstLease.claim_token);
    expect(await store1.finishCommand(staleCmdId, "succeeded", { stale: true }, { owner: "exec-old", claimToken: firstLease.claim_token! })).toBe(false);
    expect((await store1.getCommand(staleCmdId))?.status).toBe("running");

    // set_source 第 2 个节点写失败整事务回滚 B 也不提交
    const srcCmdId = "00000000-0000-4000-8000-00000000c806";
    await service.submitCommand({ command_id: srcCmdId, expected_version: 1, action: "set_source", params: { target: "bsd", enabled: false, until: untilIso }, reason: "atomic rollback", confirmed: true }, "admin-1");
    const claimedSrc = (await store1.claimCommands(now, 1, "exec-src"))[0]!;
    let sourceWrites = 0;
    const flakyQuery = ((sql: string, params?: unknown[]) => query(sql, params)) as ReturnType<typeof createPostgresQueryFn>;
    flakyQuery.withSession = async (run) => query.withSession!(async (sessionQ) => {
      const wrapped = (async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO") && sql.includes("ops_health") && String(params?.[1] ?? "") === "source:bsd") {
          sourceWrites += 1;
          if (sourceWrites === 2) throw new Error("simulated C source write failure");
        }
        return sessionQ(sql, params);
      }) as typeof sessionQ;
      if (sessionQ.withSession !== undefined) wrapped.withSession = sessionQ.withSession;
      return run(wrapped);
    });
    const flakyStore = new OpsStore(flakyQuery, SCHEMA, NAMESPACE);
    await expect(flakyStore.executeSetSourceCommandAtomic({
      commandId: srcCmdId, leaseOwner: "exec-src", claimToken: claimedSrc.claim_token!, actor: "admin-1", reason: "atomic rollback",
      source: "bsd", enabled: false, until: new Date(untilIso),
    })).rejects.toThrow("simulated C source write failure");
    expect((await store1.listHealthAll("B")).find((h) => h.scope === "source:bsd")).toBeUndefined();
    expect((await store1.getCommand(srcCmdId))?.status).toBe("running");
  });

  it("[R4-15 PG] Ops 代写 B/C 远端 ops_process，空表启动通过 watchdog，停 C 满 45 秒仅 C 报警", async () => {
    const query = createPostgresQueryFn(pool);
    const store = new OpsStore(query, SCHEMA, NAMESPACE);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    for (const role of ["api", "worker", "ops"] as const) {
      await store.upsertProcess({
        node: "A", role, instance_id: `a-${role}`, boot_id: "00000000-0000-4000-8000-00000000a001",
        heartbeat_at: now, applied_version: 1, next_wake_at: null, tick_started_at: null,
        build: "1", protocol: 1, config_digest: null, clock_offset_ms: 0,
      });
    }
    const mkSvc = (node: "B" | "C") => new CollectorService(loadCollectorConfig({
      NODE_ID: node,
      COLLECTOR_AUTH_TOKEN: `${node}-tok`,
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
      FOOTBALL_PROVIDER_KEY_FD_1: "real-key-1",
    }));
    const svcB = mkSvc("B");
    const svcC = mkSvc("C");
    let cUp = true;
    const env = {
      COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "B-tok",
      COLLECTOR_C_URL: "https://collector-c.example", COLLECTOR_C_TOKEN: "C-tok",
      FOOTBALL_PROVIDER_SOURCES: "fd", FOOTBALL_SYNC_LEAGUES: "premier_league", FOOTBALL_SYNC_PROFILE: "test",
    };
    const daemon = new OpsDaemon({
      store,
      env,
      now: () => now,
      fetchImpl: (async (url: string) => {
        const isB = String(url).includes("collector-b");
        if (!isB && !cUp) return new Response("down", { status: 503 });
        const svc = isB ? svcB : svcC;
        if (String(url).endsWith("/readyz")) return new Response(JSON.stringify(svc.readyz().body), { status: 200 });
        return new Response(JSON.stringify(svc.status()), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await (daemon as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(now);
    const procs = await store.listLatestProcesses();
    expect(procs.find((p) => p.node === "B" && p.role === "collector")?.instance_id).toBe(svcB.instanceId);
    expect(procs.find((p) => p.node === "C" && p.role === "collector")?.instance_id).toBe(svcC.instanceId);

    const script = fileURLToPath(new URL("../../scripts/ops-watchdog.mjs", import.meta.url));
    const runWatchdog = (extra: Record<string, string> = {}) => spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, FOOTBALL_DATABASE_URL: DATABASE_URL, FOOTBALL_DATABASE_SCHEMA: SCHEMA, ...extra },
      encoding: "utf8",
    });
    expect(runWatchdog({ FOOTBALL_WATCHDOG_BOOT_AT: new Date(now.getTime() - 180_000).toISOString() }).status).toBe(0);

    // 停 C 且 C 观测满 45 秒未续期：仅 C 报警。
    cUp = false;
    await (daemon as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(new Date(now.getTime() + 50_000));
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "ops_process")} SET heartbeat_at = $1 WHERE node = 'C' AND role = 'collector'`,
      [new Date(now.getTime() - 50_000)],
    );
    const failed = runWatchdog({ FOOTBALL_WATCHDOG_BOOT_AT: new Date(now.getTime() - 180_000).toISOString() });
    expect(failed.status).toBe(1);
    const parsed = JSON.parse(failed.stdout.trim()) as { stale_processes: Array<{ node: string; role: string }> };
    expect(parsed.stale_processes).toEqual([expect.objectContaining({ node: "C", role: "collector" })]);

    // 未设 FOOTBALL_WATCHDOG_BOOT_AT 时借助 boot_file 持久化，不随定时器调用重置。
    const bootDir = "/tmp/football-watchdog-pg-boot";
    mkdirSync(bootDir, { recursive: true });
    let realBootId = "host";
    try { realBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || "host"; } catch { /* non-linux */ }
    writeFileSync(`${bootDir}/boot.json`, JSON.stringify({ boot_id: realBootId, boot_at_ms: now.getTime() - 180_000 }));
    expect(runWatchdog({ FOOTBALL_WATCHDOG_BOOT_FILE: `${bootDir}/boot.json` }).status).toBe(1);
  });

  it("[R4-17 PG] 逐条领取投递分配唯一 lease_token，租约回收后旧回调影响 0 行，恢复后停止重试旧故障", async () => {
    const query = createPostgresQueryFn(pool);
    const store1 = new OpsStore(query, SCHEMA, NAMESPACE);
    const store2 = new OpsStore(query, SCHEMA, NAMESPACE);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const evt = await store1.createEventWithDeliveries({
      kind: "node_isolated", target: "B", phase: "isolated", severity: "error",
      summary: { node: "B", reason: "probe_failures", at: now.toISOString() },
      channels: ["email", "telegram"], destinations: { email: "ops@example.com", telegram: "telegram" }, now,
    });
    const d1 = (await store1.claimDeliveries("ops-1", now, 1))[0]!;
    expect(d1.lease_token).toBeTruthy();
    await pool.query(
      `UPDATE ${qualifiedTable(SCHEMA, "ops_delivery")} SET lease_until = now() - interval '5 seconds' WHERE event_id = $1 AND channel = $2`,
      [evt.event_id, d1.channel],
    );
    const d2 = (await store2.claimDeliveries("ops-2", new Date(now.getTime() + 35_000), 1))[0]!;
    expect(d2.channel).toBe(d1.channel);
    expect(d2.lease_token).not.toBe(d1.lease_token);
    expect(await store1.finishDelivery({
      event_id: evt.event_id, phase_seq: d1.phase_seq, channel: d1.channel,
      owner: "ops-1", lease_token: d1.lease_token!, expected_tries: d1.tries, status: "sent",
    })).toBe(false);
    expect(await store2.finishDelivery({
      event_id: evt.event_id, phase_seq: d2.phase_seq, channel: d2.channel,
      owner: "ops-2", lease_token: d2.lease_token!, expected_tries: d2.tries, status: "sent",
    })).toBe(true);

    // 事件恢复后，另一条未发旧故障投递被 runDeliveryOnce 直接标 exhausted 不重发故障。
    await store1.resolveEvent("node_isolated", "B", { node: "B", at: now.toISOString() }, new Date(now.getTime() + 40_000));
    const sentSubjects: string[] = [];
    const daemon = new OpsDaemon({
      store: store1,
      env: {},
      now: () => new Date(now.getTime() + 41_000),
      instanceId: "ops-3",
      sendEmail: async (m) => { sentSubjects.push(m.subject); },
    });
    await daemon.runDeliveryOnce();
    const oldPhaseRow = await pool.query(
      `SELECT status FROM ${qualifiedTable(SCHEMA, "ops_delivery")} WHERE event_id = $1 AND phase_seq = 1 AND channel <> $2`,
      [evt.event_id, d1.channel],
    );
    expect(oldPhaseRow.rows[0]?.status).toBe("exhausted");
    expect(sentSubjects.some((s) => s.includes("恢复"))).toBe(true);
  });

  it("[R4-22 PG] 501 场直播分页扫描、delayed->critical->delayed->fresh 仅一次恢复，完赛退出关闭且 settleTrial 同事务关 node_isolated", async () => {
    const query = createPostgresQueryFn(pool);
    const store = new OpsStore(query, SCHEMA, NAMESPACE);
    const qualifiedMatchesTable = qualifiedTable(SCHEMA, matchesTable);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const batchIds: string[] = [];
    const batchDocs: string[] = [];
    for (let i = 1; i <= 501; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      const obs = i === 501 ? new Date(now.getTime() - 200_000) : now;
      batchIds.push(id);
      batchDocs.push(JSON.stringify({ match_id: id, match_status: "live", last_valid_observed_at: obs.toISOString(), kickoff_at: now.toISOString() }));
    }
    await pool.query(
      `INSERT INTO ${qualifiedMatchesTable} (_id, document)
       SELECT id, doc FROM unnest($1::text[], $2::jsonb[]) AS t(id, doc)`,
      [batchIds, batchDocs],
    );
    const daemon = new OpsDaemon({ store, env: {}, now: () => now });
    const scanAt = (at: Date) => (new OpsDaemon({ store, env: {}, now: () => at }) as unknown as { runAgeScan(t: Date): Promise<void> }).runAgeScan(at);
    await scanAt(now);
    const m501 = "00000000-0000-4000-8000-000000000501";
    const evtsAfterDelayed = await pool.query(`SELECT event_id, phase, phase_seq, resolved_at FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE target = $1`, [m501]);
    expect(evtsAfterDelayed.rows).toHaveLength(1);
    expect(evtsAfterDelayed.rows[0]?.phase).toBe("delayed");

    await scanAt(new Date(now.getTime() + 120_000)); // critical
    await pool.query(
      `UPDATE ${qualifiedMatchesTable} SET document = jsonb_set(document, '{last_valid_observed_at}', to_jsonb($2::text)) WHERE _id = $1`,
      [m501, new Date(now.getTime() - 90_000).toISOString()],
    );
    await scanAt(new Date(now.getTime() + 120_000)); // back to delayed
    const deliveriesDuringOutage = await pool.query(
      `SELECT d.phase_seq, e.phase FROM ${qualifiedTable(SCHEMA, "ops_delivery")} d JOIN ${qualifiedTable(SCHEMA, "ops_event")} e ON e.event_id = d.event_id WHERE e.target = $1 AND e.resolved_at IS NOT NULL`,
      [m501],
    );
    expect(deliveriesDuringOutage.rows).toHaveLength(0);

    await pool.query(
      `UPDATE ${qualifiedMatchesTable} SET document = jsonb_set(document, '{last_valid_observed_at}', to_jsonb($2::text)) WHERE _id = $1`,
      [m501, new Date(now.getTime() + 120_000).toISOString()],
    );
    await scanAt(new Date(now.getTime() + 120_000)); // fresh -> recover once
    const afterFresh = await pool.query(`SELECT phase, phase_seq, resolved_at FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE target = $1`, [m501]);
    expect(afterFresh.rows[0]?.phase).toBe("recovered");
    expect(afterFresh.rows[0]?.resolved_at).not.toBeNull();

    // 第 500 场进入滞后后直接完赛退出 live -> closeEvent 以 match_finished 关闭，不发恢复通知。
    const m500 = "00000000-0000-4000-8000-000000000500";
    await pool.query(
      `UPDATE ${qualifiedMatchesTable} SET document = jsonb_set(document, '{last_valid_observed_at}', to_jsonb($2::text)) WHERE _id = $1`,
      [m500, new Date(now.getTime() + 130_000 - 200_000).toISOString()],
    );
    await scanAt(new Date(now.getTime() + 130_000));
    await pool.query(
      `UPDATE ${qualifiedMatchesTable} SET document = jsonb_set(document, '{match_status}', '"finished"') WHERE _id = $1`,
      [m500],
    );
    await scanAt(new Date(now.getTime() + 140_000));
    const afterFinish = await pool.query(`SELECT phase, resolved_at, summary FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE target = $1`, [m500]);
    expect(afterFinish.rows[0]?.phase).toBe("closed");
    expect(afterFinish.rows[0]?.resolved_at).not.toBeNull();
    expect((afterFinish.rows[0]?.summary as Record<string, unknown>)?.reason).toBe("match_finished");
    const m500Deliveries = await pool.query(
      `SELECT d.phase_seq FROM ${qualifiedTable(SCHEMA, "ops_delivery")} d JOIN ${qualifiedTable(SCHEMA, "ops_event")} e ON e.event_id = d.event_id WHERE e.target = $1 AND d.phase_seq > 1`,
      [m500],
    );
    expect(m500Deliveries.rows).toHaveLength(0);

    // settleTrial 成功同事务仅关闭该节点 node_isolated，不波及 B:bsd。
    await store.upsertHealth({
      node: "B", seq: 1,
      health: { node: "B", state: "isolated", failure_count: 3, healthy_since: null, blocked_until: null, trial_id: "trial-pg", last_success: null, observed_at: now, trial_lease_owner: "exec", trial_lease_until: new Date(now.getTime() + 60_000) },
    });
    await store.createEventWithDeliveries({
      kind: "node_isolated", target: "B", phase: "isolated", severity: "error",
      summary: { node: "B" }, channels: ["email"], destinations: { email: "ops@example.com" }, now,
    });
    await store.createEventWithDeliveries({
      kind: "node_isolated", target: "B:bsd", phase: "source_paused", severity: "warning",
      summary: { node: "B", source: "bsd" }, channels: ["email"], destinations: { email: "ops@example.com" }, now,
    });
    expect(await store.settleTrial("B", "trial-pg", "exec", true, false, now)).toBe(true);
    const bEvt = await pool.query(`SELECT target, phase, resolved_at FROM ${qualifiedTable(SCHEMA, "ops_event")} WHERE kind = 'node_isolated' AND target IN ('B','B:bsd') ORDER BY target`);
    expect(bEvt.rows[0]).toMatchObject({ target: "B", phase: "recovered" });
    expect(bEvt.rows[0]?.resolved_at).not.toBeNull();
    expect(bEvt.rows[1]?.resolved_at).toBeNull();
    void daemon;
  }, 20_000);

  it("[R5-06 PG] 双连接并发：registerConsumptionManifest 与 recordFinish 持 task 锁暂停时，reconcilePendingResults/reconcileExpiredAttempts 跳过已锁行先清理另一任务且无 40P01 死锁或重复结算", async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => { resolve = res; });
      return { promise, resolve };
    };
    const createTaskLockBarrierQueryFn = (
      base: ReturnType<typeof createPostgresQueryFn>,
      targetRequestId: string,
      onLocked: () => void,
      waitRelease: () => Promise<void>,
    ) => {
      const fn: ReturnType<typeof createPostgresQueryFn> = async (sql, params) => base(sql, params);
      fn.withSession = async <T>(run: (sessionQ: ReturnType<typeof createPostgresQueryFn>) => Promise<T>): Promise<T> =>
        base.withSession!(async (sessionQ) => {
          let armed = true;
          const wrappedSessionQ: ReturnType<typeof createPostgresQueryFn> = async (sql, params) => {
            const res = await sessionQ(sql, params);
            const normalized = sql.replace(/\s+/g, " ").trim();
            if (
              armed
              && normalized.includes("collector_task")
              && normalized.includes("WHERE request_id = $1 FOR UPDATE")
              && params?.[0] === targetRequestId
            ) {
              armed = false;
              onLocked();
              await waitRelease();
            }
            return res;
          };
          return run(wrappedSessionQ);
        });
      return fn;
    };

    const baseNow = new Date(Math.floor(Date.now() / 1000) * 1000);
    const taskTable = qualifiedTable(SCHEMA, "collector_task");
    const attemptTable = qualifiedTable(SCHEMA, "collector_attempt");
    const resultTable = qualifiedTable(SCHEMA, "collector_result");
    const handleTable = qualifiedTable(SCHEMA, "collector_quota_handle");
    const queryConn2 = createPostgresQueryFn(pool);
    const cleanupLedger = new CollectorLedger(queryConn2, SCHEMA);

    // 场景 1：registerConsumptionManifest 持 Task A 锁 vs reconcilePendingResults（涵盖 result.expires_at <= now 且 task.deadline > now）
    {
      const setupLedger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
      const reqA = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" },
      });
      const reqB = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
      });
      const hA = await setupLedger.recordStart(reqA, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 300_000), reserved: 1, attempt_started_at: baseNow,
      });
      const hB = await setupLedger.recordStart(reqB, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 300_000), reserved: 1, attempt_started_at: baseNow,
      });
      const resultExpires = new Date(baseNow.getTime() + 60_000);
      await setupLedger.recordFinish({
        handle: hA, calls: 1, execution: "complete", ok: true, complete: true,
        resultDigest: "r5-06-pg-a1", resultPayload: [{ fixture: { id: 1001 } }],
        expiresAt: resultExpires, consumer: "due_match_poll", observedAt: baseNow, now: baseNow,
      });
      await setupLedger.recordFinish({
        handle: hB, calls: 1, execution: "complete", ok: true, complete: true,
        resultDigest: "r5-06-pg-b1", resultPayload: [{ fixture: { id: 1002 } }],
        expiresAt: resultExpires, consumer: "due_match_poll", observedAt: baseNow, now: baseNow,
      });

      const taskALocked = deferred();
      const releaseTaskA = deferred();
      const conn1Ledger = new CollectorLedger(
        createTaskLockBarrierQueryFn(
          createPostgresQueryFn(pool),
          hA.request_id,
          () => taskALocked.resolve(),
          () => releaseTaskA.promise,
        ),
        SCHEMA,
      );

      const manifestPromise = conn1Ledger.registerConsumptionManifest({
        requestId: hA.request_id,
        attemptId: hA.attempt_id,
        consumer: "due_match_poll",
        items: [{ target_id: "m-1001", canonical_match_id: "m-1001", match_basis: { id: 1001 } }],
        complete: true,
        now: baseNow,
      });
      await taskALocked.promise;

      // 清理在 Task A 锁持有期间运行：跳过 Task A、清理 Task B 并在无锁等待阻塞下返回。
      const cleanupNow = new Date(baseNow.getTime() + 120_000);
      const firstClean = await cleanupLedger.reconcilePendingResults(cleanupNow);
      expect(firstClean).toBe(1);

      const midTasks = await pool.query(
        `SELECT request_id::text, state FROM ${taskTable} WHERE request_id = ANY($1::uuid[])`,
        [[hA.request_id, hB.request_id]],
      );
      const midByReq = new Map(midTasks.rows.map((r) => [String(r.request_id), String(r.state)]));
      expect(midByReq.get(hA.request_id)).toBe("collected");
      expect(midByReq.get(hB.request_id)).toBe("expired");
      const midResB = await pool.query(`SELECT state FROM ${resultTable} WHERE request_id = $1`, [hB.request_id]);
      expect(midResB.rows[0]?.state).toBe("expired");

      releaseTaskA.resolve();
      const manifestRes = await manifestPromise;
      expect(manifestRes.status).toBe("collected");

      // 释放后再扫：Task A 与 Result A 一致置为 expired，再次扫无重复修改。
      const secondClean = await cleanupLedger.reconcilePendingResults(cleanupNow);
      expect(secondClean).toBe(1);
      expect(await cleanupLedger.reconcilePendingResults(cleanupNow)).toBe(0);

      const finalA = await pool.query(
        `SELECT t.state AS task_state, r.state AS result_state
         FROM ${taskTable} t JOIN ${resultTable} r ON r.request_id = t.request_id
         WHERE t.request_id = $1`,
        [hA.request_id],
      );
      expect(finalA.rows[0]).toEqual({ task_state: "expired", result_state: "expired" });
    }

    // 场景 2：registerConsumptionManifest 持 Task C 锁 vs reconcileExpiredAttempts
    {
      const setupLedger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
      const reqC = buildCollectorRequest({
        node: "B", provider: "5d", keyRef: "5d#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-18", to: "2026-12-18" },
      });
      const reqD = buildCollectorRequest({
        node: "B", provider: "5d", keyRef: "5d#1", job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
      });
      const hC = await setupLedger.recordStart(reqC, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 10_000), reserved: 1, attempt_started_at: baseNow,
      });
      const hD = await setupLedger.recordStart(reqD, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 10_000), reserved: 1, attempt_started_at: baseNow,
      });
      await setupLedger.recordFinish({
        handle: hC, calls: 1, execution: "complete", ok: true, complete: true,
        resultDigest: "r5-06-pg-c1", resultPayload: [{ fixture: { id: 1003 } }],
        expiresAt: new Date(baseNow.getTime() + 10_000), consumer: "due_match_poll", observedAt: baseNow, now: baseNow,
      });
      await setupLedger.recordFinish({
        handle: hD, calls: 1, execution: "complete", ok: true, complete: true,
        resultDigest: "r5-06-pg-d1", resultPayload: [{ fixture: { id: 1004 } }],
        expiresAt: new Date(baseNow.getTime() + 10_000), consumer: "due_match_poll", observedAt: baseNow, now: baseNow,
      });

      const taskCLocked = deferred();
      const releaseTaskC = deferred();
      const conn1Ledger = new CollectorLedger(
        createTaskLockBarrierQueryFn(
          createPostgresQueryFn(pool),
          hC.request_id,
          () => taskCLocked.resolve(),
          () => releaseTaskC.promise,
        ),
        SCHEMA,
      );

      const manifestPromise = conn1Ledger.registerConsumptionManifest({
        requestId: hC.request_id,
        attemptId: hC.attempt_id,
        consumer: "due_match_poll",
        items: [{ target_id: "m-1003", canonical_match_id: "m-1003", match_basis: { id: 1003 } }],
        complete: true,
        now: baseNow,
      });
      await taskCLocked.promise;

      const cleanupNow = new Date(baseNow.getTime() + 20_000);
      await cleanupLedger.reconcileExpiredAttempts(cleanupNow);

      const midD = await pool.query(
        `SELECT t.state AS task_state, r.state AS result_state
         FROM ${taskTable} t JOIN ${resultTable} r ON r.request_id = t.request_id
         WHERE t.request_id = $1`,
        [hD.request_id],
      );
      expect(midD.rows[0]).toEqual({ task_state: "expired", result_state: "expired" });
      const midC = await pool.query(`SELECT state FROM ${taskTable} WHERE request_id = $1`, [hC.request_id]);
      expect(midC.rows[0]?.state).toBe("collected");

      releaseTaskC.resolve();
      const manifestRes = await manifestPromise;
      expect(["collected", "expired"]).toContain(manifestRes.status);

      await cleanupLedger.reconcileExpiredAttempts(cleanupNow);
      const finalC = await pool.query(
        `SELECT t.state AS task_state, r.state AS result_state
         FROM ${taskTable} t JOIN ${resultTable} r ON r.request_id = t.request_id
         WHERE t.request_id = $1`,
        [hC.request_id],
      );
      expect(finalC.rows[0]).toEqual({ task_state: "expired", result_state: "expired" });
    }

    // 场景 3：recordFinish 持 Task E 锁 vs reconcileExpiredAttempts（含分页保留与无重复额度结算）
    {
      const setupLedger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
      const reqE = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#2", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-20", to: "2026-12-20" },
      });
      const reqF = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#2", job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-21", to: "2026-12-21" },
      });
      const reqDeferred = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#2", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-22", to: "2026-12-22" },
      });
      const handleEId = "00000000-0000-4000-8000-00000000e506";
      const handleFId = "00000000-0000-4000-8000-00000000f506";
      const hE = await setupLedger.recordStart(reqE, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 10_000), reserved: 3, attempt_started_at: baseNow,
        quota: { handle_id: handleEId, source_id: "bsd", key_ref: "bsd#2", job: "fixtures", buckets: [], reserved: 3 },
      });
      const hF = await setupLedger.recordStart(reqF, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 10_000), reserved: 3, attempt_started_at: baseNow,
        quota: { handle_id: handleFId, source_id: "bsd", key_ref: "bsd#2", job: "verify", buckets: [], reserved: 3 },
      });
      const hDef = await setupLedger.recordStart(reqDeferred, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: new Date(baseNow.getTime() + 10_000), reserved: 1, attempt_started_at: baseNow,
      });
      await setupLedger.recordPage({
        batch_id: hDef.batch_id, page_no: 1, request: reqDeferred,
        next_cursor: "next-cur", verified_rows: [{ id: 1 }],
        expires_at: new Date(baseNow.getTime() + 600_000), digest: "r5-06-def", calls: 1, now: baseNow,
      });
      await setupLedger.recordFinish({
        handle: hDef, calls: 1, execution: "started", ok: true, complete: false, deferred: true, now: baseNow,
      });

      const taskELocked = deferred();
      const releaseTaskE = deferred();
      const conn1Ledger = new CollectorLedger(
        createTaskLockBarrierQueryFn(
          createPostgresQueryFn(pool),
          hE.request_id,
          () => taskELocked.resolve(),
          () => releaseTaskE.promise,
        ),
        SCHEMA,
      );

      const finishPromise = conn1Ledger.recordFinish({
        handle: hE,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "r5-06-pg-e1",
        resultPayload: [{ fixture: { id: 1005 } }],
        expiresAt: new Date(baseNow.getTime() + 60_000),
        now: baseNow,
      });
      await taskELocked.promise;

      const cleanupNow = new Date(baseNow.getTime() + 20_000);
      const sweptAttempts = await cleanupLedger.reconcileExpiredAttempts(cleanupNow);
      expect(sweptAttempts).toBe(1);

      const midE = await pool.query(`SELECT state, active_attempt FROM ${taskTable} WHERE request_id = $1`, [hE.request_id]);
      expect(midE.rows[0]?.state).toBe("dispatched");
      expect(midE.rows[0]?.active_attempt).toBe(hE.attempt_id);
      const midF = await pool.query(
        `SELECT t.state AS task_state, t.active_attempt, a.result_class, a.finished_at
         FROM ${taskTable} t JOIN ${attemptTable} a ON a.request_id = t.request_id
         WHERE t.request_id = $1`,
        [hF.request_id],
      );
      expect(midF.rows[0]?.task_state).toBe("expired");
      expect(midF.rows[0]?.active_attempt).toBeNull();
      expect(midF.rows[0]?.result_class).toBe("unknown");
      expect(midF.rows[0]?.finished_at).not.toBeNull();

      const midDef = await pool.query(`SELECT state FROM ${taskTable} WHERE request_id = $1`, [hDef.request_id]);
      expect(midDef.rows[0]?.state).toBe("deferred");

      releaseTaskE.resolve();
      await finishPromise;

      const settledE = await cleanupLedger.settleQuotaHandle(handleEId, { execution: "complete", calls: 1 });
      expect(settledE).toMatchObject({ already: false, settlementState: "settled", releaseUnits: 2 });

      // 释放后再次清理与对账恢复：无 40P01、Task E 一致收敛为 expired，且额度不会重复结算。
      expect(await cleanupLedger.reconcileExpiredAttempts(cleanupNow)).toBe(0);
      const releasedCounts: number[] = [];
      const recoveredFirst = await cleanupLedger.recoverUnsettledQuotaHandles(cleanupNow, async (_tx, _b, units) => {
        releasedCounts.push(units);
      });
      expect(recoveredFirst).toBe(1); // 仅 Task F (held)
      expect(releasedCounts).toEqual([]);
      expect(await cleanupLedger.recoverUnsettledQuotaHandles(cleanupNow, async (_tx, _b, units) => {
        releasedCounts.push(units);
      })).toBe(0);

      const finalE = await pool.query(
        `SELECT t.state AS task_state, t.active_attempt, a.result_class, a.known_used, a.finished_at, r.state AS result_state, h.settlement_state, h.known_used AS handle_used
         FROM ${taskTable} t
         JOIN ${attemptTable} a ON a.request_id = t.request_id
         JOIN ${resultTable} r ON r.request_id = t.request_id
         JOIN ${handleTable} h ON h.attempt_id = a.attempt_id
         WHERE t.request_id = $1`,
        [hE.request_id],
      );
      expect(finalE.rows[0]).toMatchObject({
        task_state: "expired",
        active_attempt: null,
        result_class: "collected",
        known_used: 1,
        result_state: "expired",
        settlement_state: "settled",
        handle_used: 1,
      });
      expect(finalE.rows[0]?.finished_at).not.toBeNull();
    }
  }, 20_000);

  it("[R5-01/R5-02/R5-04/R5-05] real PG due_match_poll lock-first replay, per-group clock_timestamp deadline, pair replay & cache reuse", async () => {
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    const ledger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
    const dbClock = await pool.query(`SELECT clock_timestamp() AS db_now`);
    const dbNow = new Date(String(dbClock.rows[0]?.db_now));
    const baseNow = new Date(Math.floor(dbNow.getTime() / 60_000) * 60_000 + 60_000 + 5_000);
    const kickoffAt = new Date(baseNow.getTime() - 30 * 60_000);
    const kickoffUtcDate = kickoffAt.toISOString().slice(0, 10);
    const otherUtcDate = new Date(kickoffAt.getTime() + 86_400_000).toISOString().slice(0, 10);

    const seedPgMatch = async (matchId: string, providerMatchId: string, nextPollAt: Date): Promise<Match> => {
      const m: Match = {
        schema_version: 1,
        match_id: matchId,
        canonical_match_id: matchId,
        superseded_by: null,
        league_id: "premier_league",
        season_id: "2026_2027",
        round_id: "01",
        home_team_id: "00000000-0000-4000-8000-000000000302",
        away_team_id: "00000000-0000-4000-8000-000000000303",
        kickoff_at: kickoffAt,
        kickoff_confirmed: true,
        prediction_deadline_at: new Date(kickoffAt.getTime() - 10 * 60_000),
        prediction_closed_at: null,
        period_anchor_at: null,
        match_status: MatchStatus.Live,
        settlement_status: "pending",
        regular_home_score: null,
        regular_away_score: null,
        extra_home_score: null,
        extra_away_score: null,
        penalty_home_score: null,
        penalty_away_score: null,
        next_poll_at: nextPollAt,
        recheck_at: null,
        recheck_status: null,
        result_version: 0,
        settled_result_version: 0,
        result_source: null,
        scoring_rule_version: "scoring_v1",
        finish_detected_at: null,
        settled_at: null,
        created_at: new Date(baseNow.getTime() - 86_400_000),
        updated_at: new Date(baseNow.getTime() - 86_400_000),
      };
      await repo.matches.insert(m);
      await repo.matchProviderMappings!.insert({
        schema_version: 1,
        provider: Provider.Bsd,
        provider_match_id: providerMatchId,
        match_id: matchId,
        created_at: baseNow,
        updated_at: baseNow,
      });
      await repo.matchProviderMappings!.insert({
        schema_version: 1,
        provider: Provider.FiveDollar,
        provider_match_id: providerMatchId,
        match_id: matchId,
        created_at: baseNow,
        updated_at: baseNow,
      });
      return m;
    };

    const makeFixture = (id: number, provider: Provider, statusShort: string, homeScore: number, awayScore: number) => ({
      provider,
      fixture: {
        id,
        date: kickoffAt.toISOString(),
        timestamp: Math.floor(kickoffAt.getTime() / 1000),
        status: { short: statusShort, elapsed: statusShort === "FT" ? 90 : 35 },
      },
      league: { id: provider === Provider.FiveDollar ? "4160026622" : "1", name: "Premier League", season: "2026", round: "01" },
      teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } },
      goals: { home: homeScore, away: awayScore },
      score: { fulltime: { home: homeScore, away: awayScore }, extratime: { home: null, away: null }, penalty: { home: null, away: null } },
    });

    installCollectedResultLedger(ledger);
    try {
      // 1) R5-01：真 PG 持锁暂停 -> Ops busySkipped；租约过期后只消费一次
      const mR501 = await seedPgMatch("00000000-0000-4000-8000-000000009501", "9501", baseNow);
      await repo.jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, "pg-crashed-producer", new Date(baseNow.getTime() + 60_000));
      const req501 = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      const h501 = await ledger.recordStart(req501, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 60_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: h501,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r5-01",
        resultPayload: [makeFixture(9501, Provider.Bsd, "1H", 1, 0)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: baseNow,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mR501.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: "00000000-0000-4000-8000-00000000f501",
          role: "primary",
          items: [{ target_id: mR501.match_id, canonical_match_id: mR501.match_id, match_basis: { match_id: mR501.match_id } }],
        },
        now: baseNow,
      });

      const busyPg = await replayApplicableCollectedResults(repo, baseNow, ledger);
      expect(busyPg.busySkipped).toBe(1);
      expect((await repo.matches.findById(mR501.match_id))?.next_poll_at?.toISOString()).toBe(baseNow.toISOString());

      // 模拟生产者崩溃且锁租约过期 -> Ops 接管消费一次
      expect(await repo.jobLocks.renew(
        DUE_MATCH_POLL_LOCK_KEY,
        "pg-crashed-producer",
        new Date(baseNow.getTime() - 5_000),
        baseNow,
      )).toBe(true);
      const recoveredPg = await replayApplicableCollectedResults(repo, baseNow, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(recoveredPg.replayed).toBe(1);
      expect((await repo.matches.findById(mR501.match_id))?.live_home_score).toBe(1);
      expect(await replayApplicableCollectedResults(repo, new Date(baseNow.getTime() + 1_000), ledger)).toMatchObject({ replayed: 0 });

      // 2) R5-02：真 PG clock_timestamp() 拦阻超过自身 deadline 的批次写库
      const reqExpiredPg = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "2", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" },
      });
      const pastDeadline = new Date(baseNow.getTime() - 10_000);
      const hExpPg = await ledger.recordStart(reqExpiredPg, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 60_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hExpPg,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r5-02-exp",
        resultPayload: [makeFixture(9501, Provider.Bsd, "1H", 9, 9)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: baseNow,
        now: baseNow,
      });
      await pool.query(`UPDATE ${qualifiedTable(SCHEMA, "collector_task")} SET deadline = $2 WHERE request_id = $1`, [hExpPg.request_id, pastDeadline]);
      const regExp = await ledger.registerConsumptionManifest({
        requestId: hExpPg.request_id,
        attemptId: hExpPg.attempt_id,
        consumer: "due_match_poll",
        items: [{ target_id: mR501.match_id, canonical_match_id: mR501.match_id, match_basis: {} }],
        now: baseNow,
      });
      expect(regExp.status).toBe("expired");

      // 3) R5-04：真 PG collector_due_poll_pair 逆序重放联合判定
      const mR504 = await seedPgMatch("00000000-0000-4000-8000-000000009504", "9504", baseNow);
      const batch504 = "00000000-0000-4000-8000-00000000b504";
      const reqP504 = buildCollectorRequest({ node: "B", provider: "5d", keyRef: "5d#1", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" } });
      const reqF504 = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "verify", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" } });
      const hP504 = await ledger.recordStart(reqP504, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
      const hF504 = await ledger.recordStart(reqF504, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
      await ledger.recordFinish({
        handle: hP504,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-p504",
        resultPayload: [makeFixture(99999, Provider.FiveDollar, "FT", 0, 0)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: baseNow,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mR504.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: batch504,
          role: "primary",
          items: [{ target_id: mR504.match_id, canonical_match_id: mR504.match_id, match_basis: { match_id: mR504.match_id } }],
        },
        duePollCorrelation: {
          pollBatchId: batch504,
          role: "primary",
          targets: [{
            target_id: mR504.match_id,
            canonical_match_id: mR504.match_id,
            match_id: mR504.match_id,
            league_id: mR504.league_id,
            kickoff_at: mR504.kickoff_at.toISOString(),
            match_basis: { match_id: mR504.match_id },
          }],
          awaitingFallback: true,
          deadlineAt: new Date(baseNow.getTime() + 60_000),
          status: "succeeded",
        },
        now: baseNow,
      });
      await ledger.recordFinish({
        handle: hF504,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-f504",
        resultPayload: [makeFixture(9504, Provider.Bsd, "FT", 2, 1)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: baseNow,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mR504.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: batch504,
          role: "fallback",
          items: [{ target_id: mR504.match_id, canonical_match_id: mR504.match_id, match_basis: { match_id: mR504.match_id, fallback: true } }],
        },
        duePollCorrelation: {
          pollBatchId: batch504,
          role: "fallback",
          targets: [{
            target_id: mR504.match_id,
            canonical_match_id: mR504.match_id,
            match_id: mR504.match_id,
            league_id: mR504.league_id,
            kickoff_at: mR504.kickoff_at.toISOString(),
            match_basis: { match_id: mR504.match_id, fallback: true },
          }],
          awaitingFallback: false,
          deadlineAt: new Date(baseNow.getTime() + 60_000),
          status: "succeeded",
        },
        now: baseNow,
      });
      const pgReplay504 = await replayApplicableCollectedResults(repo, baseNow, ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(pgReplay504.replayed).toBe(1);
      expect((await repo.matches.findById(mR504.match_id))?.finish_first_snapshot).toMatchObject({ provider: "bsd", home_score: 2, away_score: 1 });
      const pgPairAfter = await ledger.findDuePollPairsByResult(hF504.request_id, hF504.attempt_id);
      expect(pgPairAfter?.pairs[0]?.consumed).toBe(true);

      // 4) R5-05：真 PG 同分钟先 A 后 A+B 仅调一次上游且跨消费方互不代为完成
      const mPgA = await seedPgMatch("00000000-0000-4000-8000-000000009505", "9505", baseNow);
      const mPgB = await seedPgMatch("00000000-0000-4000-8000-000000009506", "9506", new Date(baseNow.getTime() + 120_000));
      let pgUpstream = 0;
      let pgNow = new Date(baseNow.getTime());
      const pgRequestRanges: Array<{ from: string; to: string }> = [];
      const client505 = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger,
        now: () => pgNow,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          pgUpstream += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          pgRequestRanges.push({ from: body.query.from ?? "", to: body.query.to ?? "" });
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: baseNow.toISOString(),
            elapsed_ms: 10,
            upstream_ms: 5,
            complete: true,
            data: [
              makeFixture(9505, Provider.Bsd, "1H", 1, 0),
              makeFixture(9506, Provider.Bsd, "1H", 3, 2),
            ],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const adapter505 = new RemoteAdapter(client505, { source_id: "bsd", provider: Provider.Bsd, key_refs: ["bsd#1"] }, () => pgNow);
      const runPoll505 = () => pollDueMatches({
        clockMs: () => pgNow.getTime(),
        repo,
        freeze: createDueMatchPollFreeze(repo),
        observe: createDueMatchObserver({
          repo: {
            matches: repo.matches,
            matchProviderMappings: repo.matchProviderMappings!,
          },
          client: {
            getFixtures: (q) => adapter505.fetchFixturesByDateRange(
              { league_id: "premier_league", source_league_ref: q.leagueId ?? "1", season_ref: q.season ?? "2026" },
              q.dateFrom ?? "",
              q.dateTo ?? "",
              { jobType: SyncJobType.PostFinishVerify, serverNow: q.serverNow ?? pgNow },
            ),
            getPrimaryResultSource: () => "bsd",
          },
          serverNow: pgNow,
        }),
        serverNow: pgNow,
      });

      await runPoll505();
      expect(pgUpstream).toBe(1);
      expect(pgRequestRanges).toEqual([{ from: kickoffUtcDate, to: kickoffUtcDate }]);
      expect((await repo.matches.findById(mPgA.match_id))?.live_home_score).toBe(1);

      pgNow = new Date(baseNow.getTime() + 10_000);
      await repo.matches.patchFields!(mPgA.match_id, { next_poll_at: pgNow });
      await repo.matches.patchFields!(mPgB.match_id, { next_poll_at: pgNow });
      await runPoll505();
      expect(pgUpstream).toBe(1);
      expect((await repo.matches.findById(mPgB.match_id))?.live_home_score).toBe(3);

      const syncContext = {
        season_id: "2026_2027",
        window: { mode: "active_window" as const, league_id: "premier_league" },
        target_match_ids: [mPgA.match_id, mPgB.match_id],
        filter_mode: "target_match_ids" as const,
        source_purpose: "primary_window" as const,
      };
      const syncRows = await runWithCollectorContext(
        { consumer: "fixture_sync", jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027", syncContext },
        () => adapter505.fetchFixturesByDateRange(
          { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" },
          kickoffUtcDate,
          kickoffUtcDate,
          { jobType: SyncJobType.PostFinishVerify, serverNow: pgNow },
        ),
      );
      expect(pgUpstream).toBe(1);
      expect(pgRequestRanges).toEqual([{ from: kickoffUtcDate, to: kickoffUtcDate }]);
      // R6-03/04：在子批次提交后中断，整包两场都通过筛选，只有第二场允许重放。
      const createChild = ledger.createCachedConsumptionBatch.bind(ledger);
      const rowB = syncRows.find((row) => String(row.fixture.id) === "9506")!;
      const service = new ProviderFixtureSyncService(repo);
      for (const single of [false, true]) {
        const jobType = single ? SyncJobType.LiveMatch : SyncJobType.PostFinishVerify;
        let childId = "";
        ledger.createCachedConsumptionBatch = async (input) => {
          const child = await createChild(input);
          childId = child.requestId;
          throw new Error("simulate interrupted child");
        };
        try {
          const apply = single
            ? service.applyFixture(rowB, { fixture: rowB }, pgNow, "2026_2027", { jobType })
            : service.applyFixtureBatch([{ fixture: rowB, payload: { fixture: rowB }, seasonId: "2026_2027" }],
                pgNow, jobType, { assertHeld: async () => undefined, onOutcome: () => undefined, onError: (_, err) => { throw err; } });
          await expect(apply).rejects.toThrow("simulate interrupted child");
        } finally {
          ledger.createCachedConsumptionBatch = createChild;
        }
        const readItems = async () => (await pool.query(
          `SELECT target_id, status, job_type, season_id FROM ${qualifiedTable(SCHEMA, "collector_consumption_item")} WHERE request_id = $1`,
          [childId],
        )).rows;
        const expected = { target_id: "bsd:9506", job_type: jobType, season_id: "2026_2027" };
        expect(await readItems()).toEqual([{ ...expected, status: "pending" }]);
        await replayApplicableCollectedResults(repo, pgNow, ledger);
        expect(await readItems()).toEqual([{ ...expected, status: "applied" }]);
        expect((await replayApplicableCollectedResults(repo, pgNow, ledger)).replayed).toBe(0);
        const scope = {
          requestId: childId, attemptId: (await pool.query(
            `SELECT attempt_id FROM ${qualifiedTable(SCHEMA, "collector_result")} WHERE request_id = $1`, [childId],
          )).rows[0].attempt_id,
          consumer: "fixture_sync" as const, jobType, seasonId: null, targets: [{ targetId: "bsd:9506", canonicalMatchId: null }],
        };
        expect(await ledger.findCompletedConsumptionTargets(scope)).toEqual(new Set());
        expect(await ledger.findCompletedConsumptionTargets({ ...scope, seasonId: "2026_2027" })).toEqual(new Set(["bsd:9506"]));
      }
      const fsOutcomes: string[] = [];
      await new ProviderFixtureSyncService(repo).applyFixtureBatch(
        syncRows.map((row) => ({ fixture: row, payload: { fixture: row }, seasonId: "2026_2027" })),
        pgNow,
        SyncJobType.PostFinishVerify,
        {
          assertHeld: async () => undefined,
          onOutcome: (_item, out) => { fsOutcomes.push(out.kind); },
          onError: (_item, err) => { throw err; },
        },
      );
      expect(fsOutcomes.length).toBeGreaterThan(0);

      await runWithCollectorContext(
        { consumer: "fixture_sync", jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027" },
        () => adapter505.fetchFixturesByDateRange(
          { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" },
          otherUtcDate,
          otherUtcDate,
          { jobType: SyncJobType.PostFinishVerify, serverNow: pgNow },
        ),
      );
      expect(pgUpstream).toBe(2);
      expect(pgRequestRanges).toEqual([
        { from: kickoffUtcDate, to: kickoffUtcDate },
        { from: otherUtcDate, to: otherUtcDate },
      ]);
    } finally {
      installCollectedResultLedger(null);
    }
  }, 20_000);

  it("[R6-01] 真 PG due 与 fixture_sync：T+2 入账断连不释锁、T+30 清理保恢复任务、T+91 独立恢复批次只写一次；覆盖续租/正常超时/较新观测/payload 失效", async () => {
    const query = createPostgresQueryFn(pool);
    const ledger = new CollectorLedger(query, SCHEMA);
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    // 使用略高于当前墙钟的基准时间，确保 job_locks 与 clock_timestamp() 在模拟 T+2/T+30/T+91 时自然到期且无需真实 sleep 91s
    const baseNow = new Date(Math.ceil((Date.now() + 5_000) / 1000) * 1000);
    const t2 = new Date(baseNow.getTime() + 2_000);
    const t30 = new Date(baseNow.getTime() + 30_000);
    const t60 = new Date(baseNow.getTime() + 60_000);
    const t91 = new Date(baseNow.getTime() + 91_000);
    const t92 = new Date(baseNow.getTime() + 92_000);
    const kickoffAt = new Date(baseNow.getTime() - 40 * 60_000);

    const seedPgMatch = async (matchId: string, providerMatchId: string, nextPollAt: Date): Promise<Match> => {
      const m: Match = {
        schema_version: 1,
        match_id: matchId,
        canonical_match_id: matchId,
        superseded_by: null,
        league_id: "premier_league",
        season_id: "2026_2027",
        round_id: "01",
        home_team_id: "00000000-0000-4000-8000-000000000302",
        away_team_id: "00000000-0000-4000-8000-000000000303",
        kickoff_at: kickoffAt,
        kickoff_confirmed: true,
        prediction_deadline_at: new Date(kickoffAt.getTime() - 10 * 60_000),
        prediction_closed_at: null,
        period_anchor_at: null,
        match_status: MatchStatus.Live,
        settlement_status: "pending",
        regular_home_score: null,
        regular_away_score: null,
        extra_home_score: null,
        extra_away_score: null,
        penalty_home_score: null,
        penalty_away_score: null,
        next_poll_at: nextPollAt,
        recheck_at: null,
        recheck_status: null,
        result_version: 0,
        settled_result_version: 0,
        result_source: null,
        scoring_rule_version: "scoring_v1",
        finish_detected_at: null,
        settled_at: null,
        created_at: new Date("2026-12-01T00:00:00.000Z"),
        updated_at: new Date("2026-12-01T00:00:00.000Z"),
      } as Match;
      await repo.matches.insert(m);
      await repo.matchProviderMappings!.insert({
        schema_version: 1,
        match_id: matchId,
        provider: Provider.Bsd,
        provider_match_id: providerMatchId,
        created_at: new Date("2026-12-01T00:00:00.000Z"),
        updated_at: new Date("2026-12-01T00:00:00.000Z"),
      });
      return m;
    };

    const makeFixture = (id: number, statusShort: string, homeScore: number, awayScore: number) => ({
      provider: Provider.Bsd,
      fixture: {
        id,
        date: kickoffAt.toISOString(),
        timestamp: Math.floor(kickoffAt.getTime() / 1000),
        status: { short: statusShort, elapsed: statusShort === "FT" ? 90 : 35 },
      },
      league: { id: "1", name: "Premier League", season: "2026", round: "01" },
      teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } },
      goals: { home: homeScore, away: awayScore },
      score: { fulltime: { home: homeScore, away: awayScore }, extratime: { home: null, away: null }, penalty: { home: null, away: null } },
    });

    installCollectedResultLedger(ledger);
    try {
      // 1) due_match_poll：T+0 持锁 90s，T+2 入账后断开生产者且不主动释锁
      const mDue = await seedPgMatch("00000000-0000-4000-8000-000000006101", "6101", baseNow);
      expect(await repo.jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, "pg-due-crashed", new Date(baseNow.getTime() + 90_000), baseNow)).toBe(true);
      const reqDue = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      const hDue = await ledger.recordStart(reqDue, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hDue,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r6-01-due",
        resultPayload: [makeFixture(6101, "1H", 1, 0)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t2,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mDue.season_id,
        businessLockKey: DUE_MATCH_POLL_LOCK_KEY,
        producerLeaseOwner: "pg-due-crashed",
        producerLeaseGeneration: "pg-due-crashed:1",
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          poll_batch_id: "00000000-0000-4000-8000-00000000e601",
          role: "primary",
          items: [{ target_id: mDue.match_id, canonical_match_id: mDue.match_id, match_basis: { match_id: mDue.match_id } }],
        },
        now: t2,
      });

      // T+30s：清理执行 -> 原 25s 任务过期，但恢复任务与关联数据保留，且锁忙时 Ops 不接管
      await ledger.reconcileExpiredAttempts(t30);
      await ledger.reconcilePendingResults(t30);
      await ledger.pruneTerminalRecords(t30, 0);
      const dueOrigTask = await query(`SELECT state FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`, [hDue.request_id]);
      expect(dueOrigTask.rows[0]?.state).toBe("expired");
      expect((await ledger.listPendingRecoveryTasks(t30)).length).toBe(1);
      const dueBusy = await replayApplicableCollectedResults(repo, t30, ledger, { freeze: createDueMatchPollFreeze(repo) });
      expect(dueBusy.busySkipped).toBe(1);
      expect(dueBusy.replayed).toBe(0);

      // T+91s：原 90s 锁自然到期 -> Ops 接管创建独立恢复批次，仅提交一次，原任务保持 expired
      const dueRecovered = await replayApplicableCollectedResults(repo, t91, ledger, { freeze: createDueMatchPollFreeze(repo) });
      expect(dueRecovered.replayed).toBe(1);
      const dueAfter = await repo.matches.findById(mDue.match_id);
      expect(dueAfter?.live_home_score).toBe(1);
      expect(dueAfter?.live_score_updated_at?.toISOString()).toBe(t2.toISOString());
      const dueOrigAfter = await query(`SELECT state FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`, [hDue.request_id]);
      expect(dueOrigAfter.rows[0]?.state).toBe("expired");
      const dueRtRow = await query(
        `SELECT status, recovery_request_id FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")} WHERE source_request_id = $1`,
        [hDue.request_id],
      );
      expect(dueRtRow.rows[0]?.status).toBe("recovered");
      expect(dueRtRow.rows[0]?.recovery_request_id).not.toBe(hDue.request_id);
      expect((await replayApplicableCollectedResults(repo, t92, ledger, { freeze: createDueMatchPollFreeze(repo) })).replayed).toBe(0);

      // 2) fixture_sync：90s 同步锁，T+2 入账断连不释锁，T+30 清理不丢恢复任务，T+91 接管只提交一次
      const syncLockKey = jobLockKey(SyncJobType.LiveMatch);
      const mSync = await seedPgMatch("00000000-0000-4000-8000-000000006102", "6102", baseNow);
      expect(await repo.jobLocks.acquire(syncLockKey, "pg-sync-crashed", new Date(baseNow.getTime() + COLLECTOR_SYNC_LEASE_MS), baseNow)).toBe(true);
      const reqSync = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      const hSync = await ledger.recordStart(reqSync, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hSync,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r6-01-sync",
        resultPayload: [makeFixture(6102, "1H", 2, 1)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: t2,
        jobType: SyncJobType.LiveMatch,
        seasonId: mSync.season_id,
        businessLockKey: syncLockKey,
        producerLeaseOwner: "pg-sync-crashed",
        producerLeaseGeneration: "pg-sync-crashed:1",
        manifest: {
          consumer: "fixture_sync",
          complete: true,
          items: [{ target_id: "bsd:6102", canonical_match_id: mSync.match_id, match_basis: { match_id: mSync.match_id } }],
          sync_context: {
            season_id: mSync.season_id,
            window: { mode: "active_window", league_id: "premier_league" },
            target_match_ids: [mSync.match_id],
            filter_mode: "target_match_ids",
            source_purpose: "primary_window",
          },
        },
        now: t2,
      });

      await ledger.reconcileExpiredAttempts(t30);
      await ledger.reconcilePendingResults(t30);
      await ledger.pruneTerminalRecords(t30, 0);
      expect((await replayApplicableCollectedResults(repo, t30, ledger)).busySkipped).toBe(1);

      const syncRecovered = await replayApplicableCollectedResults(repo, t91, ledger);
      expect(syncRecovered.replayed).toBe(1);
      expect((await repo.matches.findById(mSync.match_id))?.live_home_score).toBe(2);
      const syncOrigAfter = await query(`SELECT state FROM ${qualifiedTable(SCHEMA, "collector_task")} WHERE request_id = $1`, [hSync.request_id]);
      expect(syncOrigAfter.rows[0]?.state).toBe("expired");
      expect((await replayApplicableCollectedResults(repo, t92, ledger)).replayed).toBe(0);

      // 3) 活生产者持续每 30s 续租 -> Ops 绝不重复写入
      const mLive = await seedPgMatch("00000000-0000-4000-8000-000000006103", "6103", baseNow);
      expect(await repo.jobLocks.acquire(syncLockKey, "pg-live-renewing", new Date(baseNow.getTime() + 90_000), baseNow)).toBe(true);
      const reqLive = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "2", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      });
      const hLive = await ledger.recordStart(reqLive, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hLive,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r6-01-live",
        resultPayload: [makeFixture(6103, "1H", 1, 1)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "fixture_sync",
        observedAt: t2,
        jobType: SyncJobType.LiveMatch,
        seasonId: mLive.season_id,
        businessLockKey: syncLockKey,
        producerLeaseOwner: "pg-live-renewing",
        manifest: {
          consumer: "fixture_sync",
          complete: true,
          items: [{ target_id: "bsd:6103", canonical_match_id: mLive.match_id, match_basis: { match_id: mLive.match_id } }],
          sync_context: {
            season_id: mLive.season_id,
            window: { mode: "active_window", league_id: "premier_league" },
            target_match_ids: [mLive.match_id],
            filter_mode: "target_match_ids",
            source_purpose: "primary_window",
          },
        },
        now: t2,
      });
      expect(await repo.jobLocks.renew(syncLockKey, "pg-live-renewing", new Date(t30.getTime() + 90_000), t30)).toBe(true);
      expect(await repo.jobLocks.renew(syncLockKey, "pg-live-renewing", new Date(t60.getTime() + 90_000), t60)).toBe(true);
      const liveCheck = await replayApplicableCollectedResults(repo, t91, ledger);
      expect(liveCheck.busySkipped).toBe(1);
      expect(liveCheck.replayed).toBe(0);
      // 模拟正常在线超时组显式关闭恢复任务并释放锁 -> 后续扫描零补写
      await ledger.closeRecoveryTask({
        sourceRequestId: hLive.request_id,
        sourceAttemptId: hLive.attempt_id,
        consumer: "fixture_sync",
        reason: "online_deadline_expired",
        status: "closed",
        now: t91,
      });
      await repo.jobLocks.release(syncLockKey, "pg-live-renewing");
      expect((await replayApplicableCollectedResults(repo, new Date(baseNow.getTime() + 151_000), ledger)).replayed).toBe(0);
      expect((await repo.matches.findById(mLive.match_id))?.live_home_score ?? null).toBeNull();

      // 4) 恢复前已有较新观测 -> 禁止倒退写入
      const mNewer = await seedPgMatch("00000000-0000-4000-8000-000000006104", "6104", new Date(baseNow.getTime() + 300_000));
      const reqNewer = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "3", season_ref: "2026" }, mode: "range", from: "2026-12-16", to: "2026-12-16" },
      });
      const hNewer = await ledger.recordStart(reqNewer, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hNewer,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r6-01-newer",
        resultPayload: [makeFixture(6104, "1H", 1, 0)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t2,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mNewer.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          items: [{ target_id: mNewer.match_id, canonical_match_id: mNewer.match_id, match_basis: { match_id: mNewer.match_id } }],
        },
        now: t2,
      });
      await repo.matches.patchFields!(mNewer.match_id, {
        live_home_score: 4,
        live_away_score: 2,
        live_score_updated_at: new Date(baseNow.getTime() + 50_000),
        last_valid_observed_at: new Date(baseNow.getTime() + 50_000),
      });
      expect((await replayApplicableCollectedResults(repo, t91, ledger, { freeze: createDueMatchPollFreeze(repo) })).replayed).toBe(0);
      expect((await repo.matches.findById(mNewer.match_id))?.live_home_score).toBe(4);

      // 5) payload 失效 -> 标记 expired 并仅重排一次，不写过时比分
      const mExp = await seedPgMatch("00000000-0000-4000-8000-000000006105", "6105", new Date(baseNow.getTime() + 900_000));
      const reqExp = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "verify",
        query: { league: { league_id: "premier_league", source_league_ref: "4", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
      });
      const hExp = await ledger.recordStart(reqExp, {
        scheduled_at: baseNow,
        start_page: 1,
        config_version: 1,
        deadline: new Date(baseNow.getTime() + 25_000),
        reserved: 1,
        attempt_started_at: baseNow,
      });
      await ledger.recordFinish({
        handle: hExp,
        calls: 1,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "pg-r6-01-exp",
        resultPayload: [makeFixture(6105, "1H", 5, 5)],
        expiresAt: new Date(baseNow.getTime() + 600_000),
        consumer: "due_match_poll",
        observedAt: t2,
        jobType: SyncJobType.PostFinishVerify,
        seasonId: mExp.season_id,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          items: [{ target_id: mExp.match_id, canonical_match_id: mExp.match_id, match_basis: { match_id: mExp.match_id } }],
        },
        now: t2,
      });
      const t605 = new Date(baseNow.getTime() + 605_000);
      const expRes = await replayApplicableCollectedResults(repo, t605, ledger, { freeze: createDueMatchPollFreeze(repo) });
      expect(expRes.replayed).toBe(0);
      expect(expRes.nonReplayable).toBe(1);
      const afterExp = await repo.matches.findById(mExp.match_id);
      expect(afterExp?.live_home_score ?? null).toBeNull();
      expect(afterExp?.next_poll_at?.toISOString()).toBe(t605.toISOString());
      const expRt = await query(
        `SELECT status, close_reason FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")} WHERE source_request_id = $1`,
        [hExp.request_id],
      );
      expect(expRt.rows[0]).toMatchObject({ status: "expired", close_reason: "payload_expired" });
    } finally {
      installCollectedResultLedger(null);
    }
  }, 20_000);

  it("[R6-02] 真 PG 多备源逐级查找与两次落账后中断正/逆序恢复、首源全未命中及孤立 fallback 拦截", async () => {
    const query = createPostgresQueryFn(pool);
    const ledger = new CollectorLedger(query, SCHEMA);
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    const baseNow = new Date(Math.ceil((Date.now() + 5_000) / 1000) * 1000);
    const kickoffAt = new Date(baseNow.getTime() - 120 * 60_000);

    const makeBsdFixture = (id: number, homeScore: number, awayScore: number) => ({
      provider: Provider.Bsd,
      fixture: {
        id,
        date: kickoffAt.toISOString(),
        timestamp: Math.floor(kickoffAt.getTime() / 1000),
        status: { short: "FT", elapsed: 90 },
      },
      league: { id: "1", name: "Premier League", season: "2026", round: "01" },
      teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } },
      goals: { home: homeScore, away: awayScore },
      score: { fulltime: { home: homeScore, away: awayScore }, extratime: { home: null, away: null }, penalty: { home: null, away: null } },
    });
    const makeFdFixture = (id: number, homeScore: number, awayScore: number) => ({
      provider: Provider.FootballData,
      fixture: {
        id,
        date: kickoffAt.toISOString(),
        timestamp: Math.floor(kickoffAt.getTime() / 1000),
        status: { short: "FT", elapsed: 90 },
      },
      league: { id: "PL", name: "Premier League", season: "2026", round: "01" },
      teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } },
      goals: { home: homeScore, away: awayScore },
      score: { fulltime: { home: homeScore, away: awayScore }, extratime: { home: null, away: null }, penalty: { home: null, away: null } },
    });

    const seedPairMatches = async (prefix: string) => {
      const mAId = newUuid();
      const mBId = newUuid();
      const seedOne = async (matchId: string, bsdId: string, fdId: string): Promise<Match> => {
        const m: Match = {
          schema_version: 1,
          match_id: matchId,
          canonical_match_id: matchId,
          superseded_by: null,
          league_id: "premier_league",
          season_id: "2026_2027",
          round_id: "01",
          home_team_id: "00000000-0000-4000-8000-000000000302",
          away_team_id: "00000000-0000-4000-8000-000000000303",
          kickoff_at: kickoffAt,
          kickoff_confirmed: true,
          prediction_deadline_at: new Date(kickoffAt.getTime() - 10 * 60_000),
          prediction_closed_at: null,
          period_anchor_at: null,
          match_status: MatchStatus.Live,
          settlement_status: "pending",
          regular_home_score: null,
          regular_away_score: null,
          extra_home_score: null,
          extra_away_score: null,
          penalty_home_score: null,
          penalty_away_score: null,
          next_poll_at: new Date(baseNow.getTime() - 1_000),
          recheck_at: null,
          recheck_status: null,
          result_version: 0,
          settled_result_version: 0,
          result_source: null,
          scoring_rule_version: "scoring_v1",
          finish_detected_at: null,
          settled_at: null,
          created_at: new Date("2026-12-01T00:00:00.000Z"),
          updated_at: new Date("2026-12-01T00:00:00.000Z"),
        } as Match;
        await repo.matches.insert(m);
        await repo.matchProviderMappings!.insert({
          schema_version: 1,
          match_id: matchId,
          provider: Provider.Bsd,
          provider_match_id: bsdId,
          created_at: new Date("2026-12-01T00:00:00.000Z"),
          updated_at: new Date("2026-12-01T00:00:00.000Z"),
        });
        await repo.matchProviderMappings!.insert({
          schema_version: 1,
          match_id: matchId,
          provider: Provider.FootballData,
          provider_match_id: fdId,
          created_at: new Date("2026-12-01T00:00:00.000Z"),
          updated_at: new Date("2026-12-01T00:00:00.000Z"),
        });
        return m;
      };
      const baseNum = 62000 + Number(prefix) * 10;
      const mA = await seedOne(mAId, String(baseNum + 1), String(baseNum + 101));
      const mB = await seedOne(mBId, String(baseNum + 2), String(baseNum + 102));
      return {
        mA,
        mB,
        fixtureA1: makeBsdFixture(baseNum + 1, 2, 1),
        fixtureA2Conflict: makeFdFixture(baseNum + 101, 5, 0),
        fixtureB2: makeFdFixture(baseNum + 102, 0, 3),
      };
    };

    // 1) 真 PG：分别在备源一落账后中断、备源二落账后中断，正序与逆序扫描均 A 用备源一(2-1, bsd)、B 用备源二(0-3, football_data)，零孤立 pending
    let caseIdx = 1;
    for (const crashStage of ["after_src1", "after_src2"] as const) {
      for (const scanOrder of ["forward", "reverse"] as const) {
        const { mA, mB, fixtureA1, fixtureA2Conflict, fixtureB2 } = await seedPairMatches(String(caseIdx++));
        const pollBatchId = newUuid();
        const targets = [mA, mB].map((m) => ({
          target_id: m.match_id,
          canonical_match_id: m.match_id,
          match_id: m.match_id,
          league_id: m.league_id,
          kickoff_at: m.kickoff_at.toISOString(),
          match_basis: { match_id: m.match_id, league_id: m.league_id, season_id: m.season_id, kickoff_at: m.kickoff_at.toISOString() },
        }));

        const reqP = buildCollectorRequest({
          node: "B", provider: "5d", keyRef: `5d#${caseIdx}`, job: "verify",
          query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: `2026-12-1${caseIdx}`, to: `2026-12-1${caseIdx}` },
        });
        const hP = await ledger.recordStart(reqP, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
        await ledger.recordFinish({
          handle: hP, calls: 1, execution: "complete", ok: true, complete: true,
          resultDigest: `pg-r602-p-${caseIdx}`, resultPayload: [makeBsdFixture(99999, 0, 0)],
          expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
          jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
          manifest: { consumer: "due_match_poll", complete: true, poll_batch_id: pollBatchId, role: "primary", awaiting_fallback: true, items: targets.map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: t.match_basis })) },
          duePollCorrelation: { pollBatchId, role: "primary", targets, awaitingFallback: true, deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded" },
          now: baseNow,
        });

        const reqF1 = buildCollectorRequest({
          node: "B", provider: "bsd", keyRef: `bsd#${caseIdx}`, job: "verify",
          query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: `2026-12-1${caseIdx}`, to: `2026-12-1${caseIdx}` },
        });
        const hF1 = await ledger.recordStart(reqF1, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
        await ledger.recordFinish({
          handle: hF1, calls: 1, execution: "complete", ok: true, complete: true,
          resultDigest: `pg-r602-f1-${caseIdx}`, resultPayload: [fixtureA1],
          expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
          jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
          manifest: {
            consumer: "due_match_poll", complete: true, poll_batch_id: pollBatchId, role: "fallback",
            fallback_source_id: "bsd", fallback_source_priority: 0, next_fallback_sources: ["fd"],
            items: targets.map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
          },
          duePollCorrelation: {
            pollBatchId, role: "fallback", targets, awaitingFallback: true,
            fallbackSourceId: "bsd", fallbackSourcePriority: 0, nextFallbackSources: ["fd"],
            deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded",
          },
          now: baseNow,
        });

        const reqIds = [hP.request_id, hF1.request_id];
        if (crashStage === "after_src2") {
          const reqF2 = buildCollectorRequest({
            node: "B", provider: "fd", keyRef: `fd#${caseIdx}`, job: "verify",
            query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: `2026-12-1${caseIdx}`, to: `2026-12-1${caseIdx}` },
          });
          const hF2 = await ledger.recordStart(reqF2, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
          await ledger.recordFinish({
            handle: hF2, calls: 1, execution: "complete", ok: true, complete: true,
            resultDigest: `pg-r602-f2-${caseIdx}`, resultPayload: [fixtureB2, fixtureA2Conflict],
            expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
            jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
            manifest: {
              consumer: "due_match_poll", complete: true, poll_batch_id: pollBatchId, role: "fallback",
              fallback_source_id: "fd", fallback_source_priority: 1, next_fallback_sources: [],
              items: targets.map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
            },
            duePollCorrelation: {
              pollBatchId, role: "fallback", targets, awaitingFallback: false,
              fallbackSourceId: "fd", fallbackSourcePriority: 1, nextFallbackSources: [],
              deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded",
            },
            now: baseNow,
          });
          reqIds.push(hF2.request_id);
        }

        const replayObsFallback = createDueMatchFallbackObserver({
          repo: { matches: repo.matches, matchProviderMappings: repo.matchProviderMappings! },
          serverNow: baseNow,
          client: {
            getPrimaryResultSource: () => "5d" as const,
            getResultComparisonSources: () => [
              { sourceId: "bsd" as const, role: "secondary" as const },
              { sourceId: "fd" as const, role: "fallback" as const },
            ],
            getFixturesFromSource: async (sourceId: "bsd" | "fd") => {
              const ctx = activeCollectorContext();
              const req = buildCollectorRequest({
                node: "B", provider: sourceId, keyRef: `${sourceId}#r${caseIdx}`, job: "verify",
                query: { league: { league_id: "premier_league", source_league_ref: sourceId === "bsd" ? "1" : "PL", season_ref: "2026" }, mode: "range", from: `2026-12-2${caseIdx}`, to: `2026-12-2${caseIdx}` },
              });
              const h = await ledger.recordStart(req, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
              reqIds.push(h.request_id);
              const payload = sourceId === "bsd" ? [fixtureA1] : [fixtureB2, fixtureA2Conflict];
              await ledger.recordFinish({
                handle: h, calls: 1, execution: "complete", ok: true, complete: true,
                resultDigest: `pg-r602-rep-${caseIdx}-${sourceId}`, resultPayload: payload,
                expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
                jobType: SyncJobType.PostFinishVerify, seasonId: mA.season_id,
                manifest: {
                  consumer: "due_match_poll", complete: true, poll_batch_id: ctx?.duePollBatchId ?? pollBatchId, role: "fallback",
                  fallback_source_id: sourceId, fallback_source_priority: sourceId === "bsd" ? 0 : 1, next_fallback_sources: [],
                  items: (ctx?.duePollTargets ?? []).map((t) => ({ target_id: t.target_id, canonical_match_id: t.canonical_match_id, match_basis: { ...t.match_basis, fallback: true } })),
                },
                ...(ctx?.duePollBatchId && ctx.duePollTargets ? {
                  duePollCorrelation: {
                    pollBatchId: ctx.duePollBatchId, role: "fallback" as const, targets: ctx.duePollTargets, awaitingFallback: false,
                    fallbackSourceId: sourceId, fallbackSourcePriority: sourceId === "bsd" ? 0 : 1, nextFallbackSources: [],
                    deadlineAt: new Date(baseNow.getTime() + 60_000), status: "succeeded" as const,
                  },
                } : {}),
                now: baseNow,
              });
              const receipt = { request_id: h.request_id, attempt_id: h.attempt_id, job: "verify", observed_at: baseNow.toISOString(), cache_state: "collected" as const };
              return attachCollectorReceiptToArray(payload.map((f) => ({ ...f, collector_receipt: receipt })), receipt);
            },
          },
        }) ?? undefined;

        const allCollected = (await ledger.listApplicableCollectedResults(baseNow)).filter((r) => reqIds.includes(r.request_id));
        const ordered = scanOrder === "reverse" ? [...allCollected].reverse() : allCollected;
        for (const row of ordered) {
          await replayDueMatchPollResult({
            repo,
            ledger,
            row,
            observedAt: row.observed_at ?? baseNow,
            replayNow: new Date(baseNow.getTime() + 5_000),
            freeze: createDueMatchPollFreeze(repo),
            ...(replayObsFallback === undefined ? {} : { observeFallback: replayObsFallback }),
          });
        }

        const afterA = (await repo.matches.findById(mA.match_id))!;
        const afterB = (await repo.matches.findById(mB.match_id))!;
        expect(afterA.finish_first_snapshot?.provider, `${crashStage}/${scanOrder}`).toBe("bsd");
        expect(afterA.finish_first_snapshot?.home_score, `${crashStage}/${scanOrder}`).toBe(2);
        expect(afterA.finish_first_snapshot?.away_score, `${crashStage}/${scanOrder}`).toBe(1);
        expect(afterB.finish_first_snapshot?.provider, `${crashStage}/${scanOrder}`).toBe("football_data");
        expect(afterB.finish_first_snapshot?.home_score, `${crashStage}/${scanOrder}`).toBe(0);
        expect(afterB.finish_first_snapshot?.away_score, `${crashStage}/${scanOrder}`).toBe(3);

        const pendingItems = await query(
          `SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_consumption_item")} WHERE request_id = ANY($1::uuid[]) AND status = 'pending'`,
          [reqIds],
        );
        expect(Number(pendingItems.rows[0]?.cnt)).toBe(0);
        const stillCollected = await query(
          `SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_result")} WHERE request_id = ANY($1::uuid[]) AND state = 'collected'`,
          [reqIds],
        );
        expect(Number(stillCollected.rows[0]?.cnt)).toBe(0);
      }
    }

    // 2) R6-01/R6-02 交叉回归：T+91 先准备主源与所有 fallback_attempts，再统一消费；也覆盖准备后再次崩溃重建。
    const runExpiredRecoveryGroup = async (label: string, crashAfterPrepare: boolean) => {
      const { mA, mB, fixtureA1, fixtureA2Conflict, fixtureB2 } = await seedPairMatches(label);
      const startAt = new Date(baseNow.getTime() + (crashAfterPrepare ? 600_000 : 300_000));
      const observedAt = new Date(startAt.getTime() + 2_000);
      const t30 = new Date(startAt.getTime() + 30_000);
      const t91 = new Date(startAt.getTime() + 91_000);
      const t121 = new Date(startAt.getTime() + 121_000);
      const t181 = new Date(startAt.getTime() + 181_000);
      const pollBatchId = newUuid();
      const producerOwner = `pg-r6-recovery-${label}`;
      const sourceRefs: Array<{ requestId: string; attemptId: string }> = [];
      const firstRecoveryRefs = new Set<string>();
      const targets = [mA, mB].map((match) => ({
        target_id: match.match_id,
        canonical_match_id: match.match_id,
        match_id: match.match_id,
        league_id: match.league_id,
        kickoff_at: match.kickoff_at.toISOString(),
        match_basis: {
          match_id: match.match_id,
          league_id: match.league_id,
          season_id: match.season_id,
          kickoff_at: match.kickoff_at.toISOString(),
          result_version: match.result_version,
        },
      }));

      expect(await repo.jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, producerOwner, new Date(startAt.getTime() + 90_000), startAt)).toBe(true);
      const collect = async (input: {
        provider: "5d" | "bsd" | "fd";
        keyRef: string;
        payload: unknown[];
        role: "primary" | "fallback";
        sourceId?: string;
        priority?: number;
        nextSources?: string[];
      }) => {
        const request = buildCollectorRequest({
          node: "B",
          provider: input.provider,
          keyRef: input.keyRef,
          job: "verify",
          query: {
            league: { league_id: "premier_league", source_league_ref: input.provider === "fd" ? "PL" : "1", season_ref: "2026" },
            mode: "range",
            from: `2026-12-${label}`,
            to: `2026-12-${label}`,
          },
        });
        const handle = await ledger.recordStart(request, {
          scheduled_at: startAt,
          start_page: 1,
          config_version: 1,
          deadline: new Date(startAt.getTime() + 25_000),
          reserved: 1,
          attempt_started_at: startAt,
        });
        const fallback = input.role === "fallback";
        const nextSources = input.nextSources ?? [];
        const items = targets.map((target) => ({
          target_id: target.target_id,
          canonical_match_id: target.canonical_match_id,
          match_basis: fallback ? { ...target.match_basis, fallback: true } : target.match_basis,
        }));
        await ledger.recordFinish({
          handle,
          calls: 1,
          execution: "complete",
          ok: true,
          complete: true,
          resultDigest: `pg-r6-recovery-${label}-${input.keyRef}`,
          resultPayload: input.payload,
          expiresAt: new Date(startAt.getTime() + 600_000),
          consumer: "due_match_poll",
          observedAt,
          jobType: SyncJobType.PostFinishVerify,
          seasonId: mA.season_id,
          businessLockKey: DUE_MATCH_POLL_LOCK_KEY,
          producerLeaseOwner: producerOwner,
          producerLeaseGeneration: `${producerOwner}:1`,
          manifest: {
            consumer: "due_match_poll",
            complete: true,
            poll_batch_id: pollBatchId,
            role: input.role,
            ...(fallback ? {
              fallback_source_id: input.sourceId,
              fallback_source_priority: input.priority,
              next_fallback_sources: nextSources,
            } : { awaiting_fallback: true }),
            items,
          },
          duePollCorrelation: {
            pollBatchId,
            role: input.role,
            targets,
            awaitingFallback: input.role === "primary" || nextSources.length > 0,
            deadlineAt: new Date(startAt.getTime() + 60_000),
            status: "succeeded",
            ...(input.sourceId === undefined ? {} : { fallbackSourceId: input.sourceId }),
            ...(input.priority === undefined ? {} : { fallbackSourcePriority: input.priority }),
            ...(fallback ? { nextFallbackSources: nextSources } : {}),
          },
          now: observedAt,
        });
        sourceRefs.push({ requestId: handle.request_id, attemptId: handle.attempt_id });
        return handle;
      };

      await collect({ provider: "5d", keyRef: `5d#${label}`, payload: [makeBsdFixture(99999, 0, 0)], role: "primary" });
      await collect({ provider: "bsd", keyRef: `bsd#${label}`, payload: [fixtureA1], role: "fallback", sourceId: "bsd", priority: 0, nextSources: ["fd"] });
      await collect({ provider: "fd", keyRef: `fd#${label}`, payload: [fixtureB2, fixtureA2Conflict], role: "fallback", sourceId: "fd", priority: 1, nextSources: [] });

      await ledger.reconcileExpiredAttempts(t30);
      await ledger.reconcilePendingResults(t30);
      expect((await ledger.listPendingRecoveryTasks(t30)).filter((task) => sourceRefs.some((ref) => ref.requestId === task.source_request_id))).toHaveLength(3);

      let replayAt = t91;
      if (crashAfterPrepare) {
        expect(await repo.jobLocks.acquire(
          DUE_MATCH_POLL_LOCK_KEY,
          `pg-first-recovery-crashed-${label}`,
          t181,
          t91,
        )).toBe(true);
        const pending = await ledger.listPendingRecoveryTasks(t91);
        for (const recoveryTask of pending) {
          if (!sourceRefs.some((ref) => ref.requestId === recoveryTask.source_request_id)) continue;
          const batch = await ledger.createRecoveryBatch({
            recoveryId: recoveryTask.recovery_id,
            now: t91,
            taskBudgetMs: 25_000,
            currentLockOwner: `pg-first-recovery-crashed-${label}`,
          });
          expect(batch.status).toBe("ready");
          if (batch.status === "ready") firstRecoveryRefs.add(`${batch.recoveryRequestId}|${batch.recoveryAttemptId}`);
        }
        const preparedPairs = await ledger.findDuePollPairsByBatchId(pollBatchId);
        expect(preparedPairs?.pairs).toHaveLength(2);
        expect(preparedPairs?.pairs.some((pair) =>
          (pair.fallback_attempts ?? []).some((attempt) =>
            attempt.request_id !== null && attempt.attempt_id !== null
            && sourceRefs.some((ref) => ref.requestId === attempt.request_id && ref.attemptId === attempt.attempt_id),
          ),
        )).toBe(false);
        expect(firstRecoveryRefs.size).toBe(3);
        await ledger.reconcileExpiredAttempts(t121);
        await ledger.reconcilePendingResults(t121);
        replayAt = t181;
      }

      const replay = await replayApplicableCollectedResults(repo, replayAt, ledger, { freeze: createDueMatchPollFreeze(repo) });
      expect(replay.replayed, `${label}/replayed`).toBe(1);
      const afterA = (await repo.matches.findById(mA.match_id))!;
      const afterB = (await repo.matches.findById(mB.match_id))!;
      expect(afterA.finish_first_snapshot?.provider, `${label}/A source`).toBe("bsd");
      expect(afterA.finish_first_snapshot?.home_score, `${label}/A home`).toBe(2);
      expect(afterB.finish_first_snapshot?.provider, `${label}/B source`).toBe("football_data");
      expect(afterB.finish_first_snapshot?.away_score, `${label}/B away`).toBe(3);

      const originalIds = sourceRefs.map((ref) => ref.requestId);
      const pendingItems = await query(
        `SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_consumption_item")}
         WHERE request_id = ANY($1::uuid[]) AND consumer = 'due_match_poll' AND status = 'pending'`,
        [originalIds],
      );
      expect(Number(pendingItems.rows[0]?.cnt), `${label}/source pending`).toBe(0);
      const originalStates = await query(
        `SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_result")}
         WHERE request_id = ANY($1::uuid[]) AND state <> 'expired'`,
        [originalIds],
      );
      expect(Number(originalStates.rows[0]?.cnt), `${label}/source stays expired`).toBe(0);
      const pairAfter = await ledger.findDuePollPairsByBatchId(pollBatchId);
      expect(pairAfter?.pairs.every((pair) => pair.consumed)).toBe(true);
      if (crashAfterPrepare) {
        expect(pairAfter?.pairs.some((pair) =>
          (pair.fallback_attempts ?? []).some((attempt) =>
            attempt.request_id !== null && attempt.attempt_id !== null
            && firstRecoveryRefs.has(`${attempt.request_id}|${attempt.attempt_id}`),
          ),
        )).toBe(false);
      }
    };
    await runExpiredRecoveryGroup("11", false);
    await runExpiredRecoveryGroup("12", true);

    // 3) 真 PG：孤立 fallback 标记清单禁止进入单源消费，重排并终结
    const { mA: orphanMatch, fixtureA1: orphanFixture } = await seedPairMatches("9");
    await repo.matches.patchFields!(orphanMatch.match_id, { next_poll_at: new Date(baseNow.getTime() + 600_000) });
    const reqOrphan = buildCollectorRequest({
      node: "B", provider: "bsd", keyRef: "bsd#orphan", job: "verify",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-29", to: "2026-12-29" },
    });
    const hOrphan = await ledger.recordStart(reqOrphan, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
    await ledger.recordFinish({
      handle: hOrphan, calls: 1, execution: "complete", ok: true, complete: true,
      resultDigest: "pg-r602-orphan", resultPayload: [orphanFixture],
      expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow,
      jobType: SyncJobType.PostFinishVerify, seasonId: orphanMatch.season_id,
      manifest: {
        consumer: "due_match_poll", complete: true, poll_batch_id: newUuid(), role: "fallback",
        items: [{ target_id: orphanMatch.match_id, canonical_match_id: orphanMatch.match_id, match_basis: { match_id: orphanMatch.match_id, league_id: orphanMatch.league_id, kickoff_at: kickoffAt.toISOString(), fallback: true } }],
      },
      now: baseNow,
    });
    const replayNow = new Date(baseNow.getTime() + 8_000);
    const orphanRes = await replayApplicableCollectedResults(repo, replayNow, ledger, { freeze: createDueMatchPollFreeze(repo) });
    expect(orphanRes.nonReplayable).toBeGreaterThanOrEqual(1);
    const afterOrphan = (await repo.matches.findById(orphanMatch.match_id))!;
    expect(afterOrphan.finish_first_snapshot).toBeUndefined();
    expect(afterOrphan.next_poll_at?.toISOString()).toBe(replayNow.toISOString());
    const orphanPending = await query(
      `SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_consumption_item")} WHERE request_id = $1 AND status = 'pending'`,
      [hOrphan.request_id],
    );
    expect(Number(orphanPending.rows[0]?.cnt)).toBe(0);
  }, 30_000);

  it("[R6-05] 真 PG 缓存主/备子批次与关联同事务提交：第二连接立即同见结果与关联，关联写失败时整笔回滚", async () => {
    const query = createPostgresQueryFn(pool);
    const ledger = new CollectorLedger(query, SCHEMA);
    const pgConfig = {
      database_url: DATABASE_URL,
      database_schema: SCHEMA,
      resource_namespace: NAMESPACE,
    };
    const db = createPostgresDocumentDbFromPool(pool, pgConfig);
    const repo = createPostgresAppRepository(pool, pgConfig, db);
    const baseNow = new Date(Math.ceil((Date.now() + 5_000) / 1000) * 1000);
    const kickoffAt = new Date(baseNow.getTime() - 120 * 60_000);

    const matchId = newUuid();
    await repo.matches.insert({
      schema_version: 1,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
      home_team_id: "00000000-0000-4000-8000-000000000302",
      away_team_id: "00000000-0000-4000-8000-000000000303",
      kickoff_at: kickoffAt,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date(kickoffAt.getTime() - 10 * 60_000),
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Live,
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      next_poll_at: new Date(baseNow.getTime() - 1_000),
      recheck_at: null,
      recheck_status: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      scoring_rule_version: "scoring_v1",
      finish_detected_at: null,
      settled_at: null,
      created_at: new Date("2026-12-01T00:00:00.000Z"),
      updated_at: new Date("2026-12-01T00:00:00.000Z"),
    } as Match);
    await repo.matchProviderMappings!.insert({
      schema_version: 1,
      match_id: matchId,
      provider: Provider.Bsd,
      provider_match_id: "65001",
      created_at: new Date("2026-12-01T00:00:00.000Z"),
      updated_at: new Date("2026-12-01T00:00:00.000Z"),
    });

    const reqP = buildCollectorRequest({
      node: "B", provider: "5d", keyRef: "5d#r605", job: "verify",
      query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-25", to: "2026-12-25" },
    });
    const hP = await ledger.recordStart(reqP, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
    await ledger.recordFinish({
      handle: hP, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "pg-r605-p",
      resultPayload: [{ provider: Provider.Bsd, fixture: { id: 99998, date: kickoffAt.toISOString(), timestamp: Math.floor(kickoffAt.getTime() / 1000), status: { short: "FT", elapsed: 90 } }, league: { id: "1", name: "Premier League", season: "2026", round: "01" }, teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } }, goals: { home: 0, away: 0 }, score: { fulltime: { home: 0, away: 0 } } }],
      expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027", now: baseNow,
    });
    await ledger.markResultApplied(hP.request_id, hP.attempt_id, baseNow);

    const reqF = buildCollectorRequest({
      node: "B", provider: "bsd", keyRef: "bsd#r605", job: "verify",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-25", to: "2026-12-25" },
    });
    const hF = await ledger.recordStart(reqF, { scheduled_at: baseNow, start_page: 1, config_version: 1, deadline: new Date(baseNow.getTime() + 60_000), reserved: 1, attempt_started_at: baseNow });
    await ledger.recordFinish({
      handle: hF, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "pg-r605-f",
      resultPayload: [{ provider: Provider.Bsd, fixture: { id: 65001, date: kickoffAt.toISOString(), timestamp: Math.floor(kickoffAt.getTime() / 1000), status: { short: "FT", elapsed: 90 } }, league: { id: "1", name: "Premier League", season: "2026", round: "01" }, teams: { home: { id: 302, name: "Home" }, away: { id: 303, name: "Away" } }, goals: { home: 3, away: 1 }, score: { fulltime: { home: 3, away: 1 } } }],
      expiresAt: new Date(baseNow.getTime() + 600_000), consumer: "due_match_poll", observedAt: baseNow, jobType: SyncJobType.PostFinishVerify, seasonId: "2026_2027", now: baseNow,
    });
    await ledger.markResultApplied(hF.request_id, hF.attempt_id, baseNow);

    const pollBatchId = newUuid();
    const target = {
      target_id: matchId,
      canonical_match_id: matchId,
      match_id: matchId,
      league_id: "premier_league",
      kickoff_at: kickoffAt.toISOString(),
      match_basis: { match_id: matchId, league_id: "premier_league", season_id: "2026_2027", kickoff_at: kickoffAt.toISOString() },
    };

    const conn2 = await pool.connect();
    try {
      // 1) 缓存主源子批次提交后立即从第二连接观测：同时看到子结果和 awaiting_fallback=true 的关联行
      const childP = await ledger.createCachedConsumptionBatch({
        sourceRequestId: hP.request_id,
        sourceAttemptId: hP.attempt_id,
        consumer: "due_match_poll",
        jobType: SyncJobType.PostFinishVerify,
        seasonId: "2026_2027",
        items: [{ target_id: matchId, canonical_match_id: matchId, match_basis: target.match_basis }],
        duePollBatchId: pollBatchId,
        duePollRole: "primary",
        duePollTargets: [target],
        duePollAwaitFallback: true,
        producerLeaseOwner: "pg-r605-producer",
        producerLeaseGeneration: "pg-r605-producer:1",
        now: baseNow,
        deadline: new Date(baseNow.getTime() + 45_000),
      });
      expect(childP.status).toBe("collected");

      const recoveryP = await conn2.query(
        `SELECT recovery_id, source_request_id, source_attempt_id, consumer, business_lock_key,
                producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at, status
         FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")}
         WHERE source_request_id = $1 AND source_attempt_id = $2 AND consumer = 'due_match_poll'`,
        [childP.requestId, childP.attemptId],
      );
      expect(recoveryP.rows).toHaveLength(1);
      expect(recoveryP.rows[0]).toMatchObject({
        source_request_id: childP.requestId,
        source_attempt_id: childP.attemptId,
        consumer: "due_match_poll",
        business_lock_key: "sync:due_match_poll",
        producer_lease_owner: "pg-r605-producer",
        producer_lease_generation: "pg-r605-producer:1",
        observed_at: baseNow,
        payload_expires_at: new Date(baseNow.getTime() + 600_000),
        status: "pending",
      });

      const seenP = await conn2.query(
        `SELECT r.state, p.primary_request_id, p.fallback_status, p.awaiting_fallback
         FROM ${qualifiedTable(SCHEMA, "collector_result")} r
         JOIN ${qualifiedTable(SCHEMA, "collector_due_poll_pair")} p
           ON p.primary_request_id = r.request_id AND p.primary_attempt_id = r.attempt_id
         WHERE r.request_id = $1 AND r.attempt_id = $2`,
        [childP.requestId, childP.attemptId],
      );
      expect(seenP.rows).toHaveLength(1);
      expect(seenP.rows[0]).toMatchObject({
        state: "collected",
        primary_request_id: childP.requestId,
        fallback_status: "not_requested",
        awaiting_fallback: true,
      });

      // 2) 缓存备源子批次提交后立即从第二连接观测：同时看到备源子结果与完整主备关联
      const childF = await ledger.createCachedConsumptionBatch({
        sourceRequestId: hF.request_id,
        sourceAttemptId: hF.attempt_id,
        consumer: "due_match_poll",
        jobType: SyncJobType.PostFinishVerify,
        seasonId: "2026_2027",
        items: [{ target_id: matchId, canonical_match_id: matchId, match_basis: { ...target.match_basis, fallback: true } }],
        duePollBatchId: pollBatchId,
        duePollRole: "fallback",
        duePollTargets: [target],
        duePollFallbackSourceId: "bsd",
        duePollFallbackSourcePriority: 0,
        producerLeaseOwner: "pg-r605-producer",
        producerLeaseGeneration: "pg-r605-producer:1",
        now: baseNow,
        deadline: new Date(baseNow.getTime() + 45_000),
      });
      expect(childF.status).toBe("collected");

      const recoveryF = await conn2.query(
        `SELECT source_request_id, source_attempt_id, consumer, business_lock_key,
                producer_lease_owner, producer_lease_generation, observed_at, payload_expires_at, status
         FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")}
         WHERE source_request_id = $1 AND source_attempt_id = $2 AND consumer = 'due_match_poll'`,
        [childF.requestId, childF.attemptId],
      );
      expect(recoveryF.rows).toHaveLength(1);
      expect(recoveryF.rows[0]).toMatchObject({
        source_request_id: childF.requestId,
        source_attempt_id: childF.attemptId,
        consumer: "due_match_poll",
        business_lock_key: "sync:due_match_poll",
        producer_lease_owner: "pg-r605-producer",
        producer_lease_generation: "pg-r605-producer:1",
        observed_at: baseNow,
        payload_expires_at: new Date(baseNow.getTime() + 600_000),
        status: "pending",
      });

      const seenF = await conn2.query(
        `SELECT r.state, p.primary_request_id, p.fallback_request_id, p.fallback_status, p.awaiting_fallback
         FROM ${qualifiedTable(SCHEMA, "collector_result")} r
         JOIN ${qualifiedTable(SCHEMA, "collector_due_poll_pair")} p
           ON p.fallback_request_id = r.request_id AND p.fallback_attempt_id = r.attempt_id
         WHERE r.request_id = $1 AND r.attempt_id = $2`,
        [childF.requestId, childF.attemptId],
      );
      expect(seenF.rows).toHaveLength(1);
      expect(seenF.rows[0]).toMatchObject({
        state: "collected",
        primary_request_id: childP.requestId,
        fallback_request_id: childF.requestId,
        fallback_status: "succeeded",
        awaiting_fallback: false,
      });

      // T+91 两侧子任务 deadline 均已过；真实 Ops 入口接管并分别恢复主备批次。
      const rep = await replayApplicableCollectedResults(repo, new Date(baseNow.getTime() + 91_000), ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(rep.replayed).toBeGreaterThanOrEqual(1);
      const afterReplay = (await repo.matches.findById(matchId))!;
      expect(afterReplay.finish_first_snapshot?.provider).toBe("bsd");
      expect(afterReplay.finish_first_snapshot?.home_score).toBe(3);
      expect(afterReplay.finish_first_snapshot?.away_score).toBe(1);
      const completedRecoveryTasks = await conn2.query(
        `SELECT source_request_id, status
         FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")}
         WHERE source_request_id = ANY($1::uuid[])`,
        [[childP.requestId, childF.requestId]],
      );
      const completedRecoveryBySource = new Map(
        completedRecoveryTasks.rows.map((row) => [String(row.source_request_id), String(row.status)]),
      );
      expect(completedRecoveryBySource.get(childP.requestId)).toBe("recovered");
      expect(completedRecoveryBySource.get(childF.requestId)).toBe("recovered");

      // payload 正常到期后，恢复任务按其有效期关闭为 expired。
      const childExpired = await ledger.createCachedConsumptionBatch({
        sourceRequestId: hP.request_id,
        sourceAttemptId: hP.attempt_id,
        consumer: "due_match_poll",
        jobType: SyncJobType.PostFinishVerify,
        seasonId: "2026_2027",
        items: [{ target_id: matchId, canonical_match_id: matchId, match_basis: target.match_basis }],
        now: baseNow,
        deadline: new Date(baseNow.getTime() + 45_000),
      });
      expect(childExpired.status).toBe("collected");
      const recoveryExpiredRow = await conn2.query(
        `SELECT recovery_id, payload_expires_at
         FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")}
         WHERE source_request_id = $1 AND source_attempt_id = $2 AND consumer = 'due_match_poll'`,
        [childExpired.requestId, childExpired.attemptId],
      );
      expect(recoveryExpiredRow.rows).toHaveLength(1);
      expect(recoveryExpiredRow.rows[0]?.payload_expires_at).toEqual(new Date(baseNow.getTime() + 600_000));
      await replayApplicableCollectedResults(repo, new Date(baseNow.getTime() + 600_001), ledger, {
        freeze: createDueMatchPollFreeze(repo),
      });
      expect(await ledger.getRecoveryTask(String(recoveryExpiredRow.rows[0]?.recovery_id))).toMatchObject({
        status: "expired",
        close_reason: "payload_expired",
      });

      // 3) 关联写失败时整笔回滚：注入触发器令 collector_due_poll_pair 写入抛错，验证 collector_task / collector_result / collector_consumption_item / collector_recovery_task 全部回滚
      const failBatchId = newUuid();
      const beforeTaskCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_task")}`)).rows[0]?.cnt);
      const beforeResultCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_result")}`)).rows[0]?.cnt);
      const beforePairCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_due_poll_pair")}`)).rows[0]?.cnt);
      const beforeRecoveryCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")}`)).rows[0]?.cnt);

      await conn2.query(`
        CREATE OR REPLACE FUNCTION ${quoteIdent(SCHEMA)}.fail_due_poll_pair_r605() RETURNS trigger AS $$
        BEGIN
          IF NEW.poll_batch_id = '${failBatchId}'::uuid THEN
            RAISE EXCEPTION 'simulated_pair_write_failure_r605';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        DROP TRIGGER IF EXISTS trg_fail_due_poll_pair_r605 ON ${qualifiedTable(SCHEMA, "collector_due_poll_pair")};
        CREATE TRIGGER trg_fail_due_poll_pair_r605
          BEFORE INSERT ON ${qualifiedTable(SCHEMA, "collector_due_poll_pair")}
          FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(SCHEMA)}.fail_due_poll_pair_r605();
      `);
      try {
        await expect(
          ledger.createCachedConsumptionBatch({
            sourceRequestId: hP.request_id,
            sourceAttemptId: hP.attempt_id,
            consumer: "due_match_poll",
            jobType: SyncJobType.PostFinishVerify,
            seasonId: "2026_2027",
            items: [{ target_id: matchId, canonical_match_id: matchId, match_basis: target.match_basis }],
            duePollBatchId: failBatchId,
            duePollRole: "primary",
            duePollTargets: [target],
            duePollAwaitFallback: true,
            now: baseNow,
            deadline: new Date(baseNow.getTime() + 60_000),
          }),
        ).rejects.toThrow(/simulated_pair_write_failure_r605/);

        const afterTaskCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_task")}`)).rows[0]?.cnt);
        const afterResultCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_result")}`)).rows[0]?.cnt);
        const afterPairCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_due_poll_pair")}`)).rows[0]?.cnt);
        const afterRecoveryCount = Number((await conn2.query(`SELECT COUNT(*)::int AS cnt FROM ${qualifiedTable(SCHEMA, "collector_recovery_task")}`)).rows[0]?.cnt);
        expect(afterTaskCount).toBe(beforeTaskCount);
        expect(afterResultCount).toBe(beforeResultCount);
        expect(afterPairCount).toBe(beforePairCount);
        expect(afterRecoveryCount).toBe(beforeRecoveryCount);
      } finally {
        await conn2.query(`
          DROP TRIGGER IF EXISTS trg_fail_due_poll_pair_r605 ON ${qualifiedTable(SCHEMA, "collector_due_poll_pair")};
          DROP FUNCTION IF EXISTS ${quoteIdent(SCHEMA)}.fail_due_poll_pair_r605();
        `);
      }
    } finally {
      conn2.release();
    }
  }, 20_000);

  it("[P0-01 PG] 真实 PG 两连接并发在账本事务内强制执行额度上限、重算新 N 与防超额", async () => {
    const pgCounterDb = {
      getCounter: async (col: string, id: string, field: string) => {
        const t = qualifiedTable(SCHEMA, col);
        const res = await pool.query(`SELECT COALESCE((document->>$2)::bigint, 0)::bigint AS v FROM ${t} WHERE _id = $1`, [id, field]);
        return Number(res.rows[0]?.v ?? 0);
      },
      reserveCounter: async () => true,
      adjustCounter: async () => 0,
    } as unknown as CloudBaseDb;
    const usageStore = new CloudBaseProviderUsageStore(pgCounterDb, NAMESPACE, SCHEMA);
    const now = new Date();
    const baseBsd = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "test-key",
    }).sources[0]!;
    const makeBsdSource = (maxPerMinute: number, dailyCap = 100): ProviderSource => ({
      ...baseBsd,
      remote: true,
      max_per_minute: maxPerMinute,
      hourly_cap: null,
      daily_cap: dailyCap,
      monthly_cap: null,
      api_keys: [{ ...baseBsd.api_keys[0]!, key_id: "bsd#1", max_per_minute: maxPerMinute }],
    });

    const createBarrier = (parties: number) => {
      let count = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      return async () => {
        count += 1;
        if (count >= parties) release();
        await gate;
      };
    };

    const runTx = async <T>(targetPool: pg.Pool, fn: (q: ReturnType<typeof createPostgresQueryFn>) => Promise<T>): Promise<T> => {
      const client = await targetPool.connect();
      const q = createPostgresQueryFn({
        query: (text: string, params?: readonly unknown[]) => client.query(text, params as unknown[]),
      } as unknown as pg.Pool);
      try {
        await client.query("BEGIN");
        const out = await fn(q);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    };

    const makeRegConfig = (src: ProviderSource) => ({
      sync_profile: "prod" as const,
      sources: [src],
      leagues: [],
    }) as never;

    const makeRemoteRunner = (opts: {
      source: ProviderSource;
      ledger: CollectorLedger;
      onHttp: (body: CollectorRequest) => void;
      onPlanDone?: () => Promise<void>;
      onNodeOutcome?: (outcome: string) => void;
    }) => {
      const budget = new ProviderBudget([opts.source], usageStore);
      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger: opts.ledger,
        now: () => now,
        selectRoute: async () => ({ node: "B", allowed_key_refs: ["bsd#1"], token: "tok-b", route_epoch: 1, config_version: 1, trial_id: null }),
        onDispatchSettled: async (_node, _token, outcome) => {
          opts.onNodeOutcome?.(outcome ?? "unknown");
        },
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          opts.onHttp(body);
          return new Response(JSON.stringify({
            protocol: body.protocol,
            request_id: body.request_id,
            attempt_id: body.attempt_id,
            node: "B",
            provider: body.provider,
            ok: true,
            execution: "complete",
            calls: 1,
            observed_at: now.toISOString(),
            elapsed_ms: 5,
            upstream_ms: 3,
            complete: true,
            data: [],
            error: null,
            next_cursor: null,
            rate_limit: null,
            cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const registry = new ProviderRegistry({ config: makeRegConfig(opts.source), budget, remoteClient: client, now: () => now, minimumGapMs: 0 });
      type ChooseKeyFn = (
        sourceId: string,
        jobType: SyncJobType,
        at: Date,
        excluded?: readonly string[],
        leagueId?: string,
        onRemoteReservation?: (info: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date }) => void,
        remoteMaxUnits?: number,
        allowedKeyRefs?: readonly string[] | null,
      ) => Promise<string>;
      const selectKey = (registry as unknown as { prepareRequest: ChooseKeyFn }).prepareRequest.bind(registry);
      return {
        budget,
        runTask: async (leagueKey: string) => {
          let reservedCount = 0;
          let capturedHandle: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date } | null = null;
          const selectedKey = await selectKey(
            "bsd",
            SyncJobType.LiveMatch,
            now,
            [],
            "premier_league",
            (info) => {
              capturedHandle = { ...info, buckets: info.buckets as ProviderUsageBucket[] };
              reservedCount = info.reserved;
            },
            1,
            ["bsd#1"],
          );
          if (opts.onPlanDone !== undefined) await opts.onPlanDone();
          const req = buildCollectorRequest({
            node: "B",
            provider: "bsd",
            keyRef: selectedKey,
            job: "live",
            query: { league: { league_id: "premier_league", source_league_ref: leagueKey, season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
            maxCalls: reservedCount,
          });
          return client.collect("B", "/internal/v1/live", req, 20_000, {
            startedAtMs: now.getTime(),
            deadlineMs: now.getTime() + 20_000,
            dispatchToken: "tok-b",
            allowedKeyRefs: ["bsd#1"],
            initialAttempt: capturedHandle!,
            reserveAttempt: async (maxUnits, allowed, at) => {
              let next: typeof capturedHandle = null;
              await selectKey("bsd", SyncJobType.LiveMatch, at ?? now, [], "premier_league", (info) => {
                next = { ...info, buckets: info.buckets as ProviderUsageBucket[] };
              }, maxUnits, allowed ?? ["bsd#1"]);
              return next;
            },
            reserveBucketsInTx: (tx, buckets, units) => budget.reserveBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
            releaseBucketsInTx: (tx, buckets, units) => budget.releaseBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
          });
        },
      };
    };

    const pool1 = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const pool2 = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    try {
      const ledger1 = new CollectorLedger(createPostgresQueryFn(pool1), SCHEMA);
      const ledger2 = new CollectorLedger(createPostgresQueryFn(pool2), SCHEMA);

      // 1) 9/10 两连接同时计划完成后并发放行：仅一次外呼，最终 10，失败方零增量且不记节点失败
      const bsd10 = makeBsdSource(10, 100);
      const seedBudget = new ProviderBudget([bsd10], usageStore);
      const seedBuckets = seedBudget.bucketsForRemote("bsd", SyncJobType.LiveMatch, now, "bsd#1", "premier_league");
      await runTx(pool1, async (q) => {
        expect(await usageStore.reserveBucketsInTx(q, seedBuckets, 9)).toBe(true);
      });
      const waitBoth = createBarrier(2);
      const httpBodies: CollectorRequest[] = [];
      const outcomes: string[] = [];
      const r1 = makeRemoteRunner({
        source: bsd10,
        ledger: ledger1,
        onHttp: (b) => httpBodies.push(b),
        onPlanDone: waitBoth,
        onNodeOutcome: (o) => outcomes.push(o),
      });
      const r2 = makeRemoteRunner({
        source: bsd10,
        ledger: ledger2,
        onHttp: (b) => httpBodies.push(b),
        onPlanDone: waitBoth,
        onNodeOutcome: (o) => outcomes.push(o),
      });
      const settled = await Promise.allSettled([r1.runTask("101"), r2.runTask("102")]);
      if (settled.filter((s) => s.status === "fulfilled").length !== 1) {
        throw new Error(`unexpected settled: ${settled.map((s) => s.status === "rejected" ? (s.reason as Error).stack : "ok").join("\n---\n")}`);
      }
      expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
      const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect((rejected[0]!.reason as Error).name).toBe("ProviderBudgetDeferredError");
      expect(httpBodies).toHaveLength(1);
      expect(outcomes).toContain("success");
      expect(outcomes).not.toContain("failure");

      const usageTable = qualifiedTable(SCHEMA, cloudBaseCollectionName(NAMESPACE, "provider_usage"));
      for (const b of seedBuckets) {
        const res = await pool.query(`SELECT (document->>'request_count')::int AS cnt FROM ${usageTable} WHERE _id = $1`, [usageBucketId(b)]);
        expect(res.rows[0]?.cnt).toBe(10);
      }
      const attempts = await pool.query(`SELECT attempt_id, reserved, known_used, result_class FROM ${qualifiedTable(SCHEMA, "collector_attempt")}`);
      const handles = await pool.query(`SELECT handle_id, reserved, known_used, settled, settlement_state, buckets FROM ${qualifiedTable(SCHEMA, "collector_quota_handle")}`);
      expect(attempts.rows).toHaveLength(1);
      expect(handles.rows).toHaveLength(1);
      expect(handles.rows[0]?.settled).toBe(true);
      expect(handles.rows[0]?.known_used).toBe(1);
      const savedBuckets = handles.rows[0]?.buckets as Array<Record<string, unknown>>;
      expect(savedBuckets.every((item) => !("limit" in item))).toBe(true);

      // 成功后重复结算保持幂等，计数仍为 10
      const dupSettle = await ledger1.settleQuotaHandle(
        String(handles.rows[0]!.handle_id),
        { execution: "complete", calls: 1 },
        async (tx, buckets, units) => usageStore.releaseBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
      );
      expect(dupSettle).toMatchObject({ already: true, missing: false, releaseUnits: 0 });
      for (const b of seedBuckets) {
        const res = await pool.query(`SELECT (document->>'request_count')::int AS cnt FROM ${usageTable} WHERE _id = $1`, [usageBucketId(b)]);
        expect(res.rows[0]?.cnt).toBe(10);
      }

      // 2) 空桶上限 1 两连接并发
      const t2 = new Date(now.getTime() + 300_000);
      const bsd1 = makeBsdSource(1, 100);
      const waitEmpty = createBarrier(2);
      let emptyHttp = 0;
      const runEmpty = (ledger: CollectorLedger, key: string) =>
        new Promise<string>((resolve) => {
          const b = new ProviderBudget([bsd1], usageStore);
          const c = new RemoteCollectorClient({
            nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
            ledger,
            now: () => t2,
            fetchImpl: (async (_u: string | URL | Request, init?: RequestInit) => {
              emptyHttp += 1;
              const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
              return new Response(JSON.stringify({
                protocol: 1, request_id: body.request_id, attempt_id: body.attempt_id, node: "B", provider: "bsd",
                ok: true, execution: "complete", calls: 1, observed_at: t2.toISOString(), elapsed_ms: 1, upstream_ms: 1,
                complete: true, data: [], error: null, next_cursor: null, rate_limit: null, cache_status: "miss",
              }), { status: 200 });
            }) as typeof fetch,
          });
          const reg = new ProviderRegistry({ config: makeRegConfig(bsd1), budget: b, remoteClient: c, now: () => t2, minimumGapMs: 0 });
          const choose2 = (reg as unknown as { prepareRequest: (...args: unknown[]) => Promise<string> }).prepareRequest.bind(reg);
          void (async () => {
            let h: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date } | null = null;
            await choose2("bsd", SyncJobType.LiveMatch, t2, [], undefined, (info: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date }) => {
              h = { ...info, buckets: info.buckets as ProviderUsageBucket[] };
            }, 1, ["bsd#1"]);
            await waitEmpty();
            const req = buildCollectorRequest({
              node: "B", provider: "bsd", keyRef: "bsd#1", job: "live",
              query: { league: { league_id: "premier_league", source_league_ref: key, season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
              maxCalls: 1,
            });
            try {
              await c.collect("B", "/internal/v1/live", req, 20_000, {
                startedAtMs: t2.getTime(), deadlineMs: t2.getTime() + 20_000,
                initialAttempt: h!,
                reserveAttempt: async (m, a, at) => {
                  let n: typeof h = null;
                  await choose2("bsd", SyncJobType.LiveMatch, at, [], undefined, (info: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date }) => {
                    n = { ...info, buckets: info.buckets as ProviderUsageBucket[] };
                  }, m, a ?? ["bsd#1"]);
                  return n;
                },
                reserveBucketsInTx: (tx, buckets, units) => b.reserveBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
                releaseBucketsInTx: (tx, buckets, units) => b.releaseBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
              });
              resolve("ok");
            } catch (e) {
              resolve((e as Error).name);
            }
          })();
        });
      const emptyResults = await Promise.all([runEmpty(ledger1, "e1"), runEmpty(ledger2, "e2")]);
      expect(emptyResults.sort()).toEqual(["ProviderBudgetDeferredError", "ok"]);
      expect(emptyHttp).toBe(1);

      // 3) OF 分池先满：总日桶仍有余量，但 Reconcile 分池先满，失败方其他桶零增量
      const ofSource: ProviderSource = {
        ...baseBsd,
        source_id: "of",
        provider: Provider.OpenFoot,
        remote: true,
        max_per_minute: 100,
        hourly_cap: null,
        daily_cap: 120,
        monthly_cap: null,
        api_keys: [{ key_id: "of#1", api_key: "", env_name: "FOOTBALL_PROVIDER_KEY_REFS_OF", max_per_minute: 100 }],
        leagues: [],
      };
      const ofBudget = new ProviderBudget([ofSource], usageStore);
      const ofBuckets = ofBudget.bucketsForRemote("of", SyncJobType.ProviderReconcile, t2, "of#1", "premier_league");
      const ofPoolBucket = ofBuckets.find((b) => b.pool !== undefined)!;
      const ofPoolLimit = ofPoolBucket.limit!;
      await runTx(pool1, async (q) => {
        expect(await usageStore.reserveBucketsInTx(q, ofBuckets, ofPoolLimit)).toBe(true);
      });
      await runTx(pool1, async (q) => {
        expect(await usageStore.reserveBucketsInTx(q, ofBuckets, 1)).toBe(false);
      });
      const ofDayBucket = ofBuckets.find((b) => b.bucket_type === "day" && b.pool === undefined && b.league_id === undefined)!;
      const ofDayRow = await pool.query(`SELECT (document->>'request_count')::int AS cnt FROM ${usageTable} WHERE _id = $1`, [usageBucketId(ofDayBucket)]);
      expect(ofDayRow.rows[0]?.cnt).toBe(ofPoolLimit);

      // 4) 预留 3 后只剩 1：事务外重算一次按新 N=1 重建尝试并同步更新 max_calls 与 reserved
      const t3 = new Date(now.getTime() + 600_000);
      const bsd3 = makeBsdSource(10, 100);
      const budget3 = new ProviderBudget([bsd3], usageStore);
      const buckets3 = budget3.bucketsForRemote("bsd", SyncJobType.LiveMatch, t3, "bsd#1");
      await runTx(pool1, async (q) => {
        expect(await usageStore.reserveBucketsInTx(q, buckets3, 7)).toBe(true);
      });
      let sentMaxCalls: number | null = null;
      const client3 = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector.example.test", token: "tok" }],
        ledger: ledger1,
        now: () => t3,
        fetchImpl: (async (_u: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as CollectorRequest;
          sentMaxCalls = body.max_calls;
          return new Response(JSON.stringify({
            protocol: 1, request_id: body.request_id, attempt_id: body.attempt_id, node: "B", provider: "bsd",
            ok: true, execution: "complete", calls: 1, observed_at: t3.toISOString(), elapsed_ms: 1, upstream_ms: 1,
            complete: true, data: [], error: null, next_cursor: null, rate_limit: null, cache_status: "miss",
          }), { status: 200 });
        }) as typeof fetch,
      });
      const reg3 = new ProviderRegistry({ config: makeRegConfig(bsd3), budget: budget3, remoteClient: client3, now: () => t3, minimumGapMs: 0 });
      const choose3 = (reg3 as unknown as { prepareRequest: (...args: unknown[]) => Promise<string> }).prepareRequest.bind(reg3);
      let h3: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date } | null = null;
      await choose3("bsd", SyncJobType.LiveMatch, t3, [], undefined, (info: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date }) => {
        h3 = { ...info, buckets: info.buckets as ProviderUsageBucket[] };
      }, 3, ["bsd#1"]);
      expect(h3!.reserved).toBe(3);
      // 模拟并发任务在事务外抢先用掉 2，此时分钟桶变为 9/10，仅剩 1
      await runTx(pool2, async (q) => {
        expect(await usageStore.reserveBucketsInTx(q, buckets3, 2)).toBe(true);
      });
      const req3 = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "live",
        query: { league: { league_id: "premier_league", source_league_ref: "301", season_ref: "2026" }, mode: "range", from: "2026-12-17", to: "2026-12-17" },
        maxCalls: 3,
      });
      await client3.collect("B", "/internal/v1/live", req3, 20_000, {
        startedAtMs: t3.getTime(), deadlineMs: t3.getTime() + 20_000,
        initialAttempt: h3!,
        reserveAttempt: async (m, a, at) => {
          let n: typeof h3 = null;
          await choose3("bsd", SyncJobType.LiveMatch, at, [], undefined, (info: { handleId: string; keyId: string; reserved: number; buckets: ProviderUsageBucket[]; windowEndsAt?: Date }) => {
            n = { ...info, buckets: info.buckets as ProviderUsageBucket[] };
          }, m, a ?? ["bsd#1"]);
          return n;
        },
        reserveBucketsInTx: (tx, buckets, units) => budget3.reserveBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
        releaseBucketsInTx: (tx, buckets, units) => budget3.releaseBucketsInTx(tx, buckets as ProviderUsageBucket[], units),
      });
      expect(sentMaxCalls).toBe(1);
      const min3 = await pool.query(`SELECT (document->>'request_count')::int AS cnt FROM ${usageTable} WHERE _id = $1`, [usageBucketId(buckets3[0]!)]);
      expect(min3.rows[0]?.cnt).toBe(10);
      const req3Attempt = await pool.query(
        `SELECT a.reserved, a.known_used, h.reserved AS h_reserved, h.known_used AS h_used
         FROM ${qualifiedTable(SCHEMA, "collector_attempt")} a
         JOIN ${qualifiedTable(SCHEMA, "collector_quota_handle")} h ON h.attempt_id = a.attempt_id`,
      );
      expect(req3Attempt.rows).toHaveLength(3);
      for (const row of req3Attempt.rows) {
        expect(row).toMatchObject({ reserved: 1, known_used: 1, h_reserved: 1, h_used: 1 });
      }
    } finally {
      await pool1.end();
      await pool2.end();
    }
  }, 30_000);

  it("[A02/A03 PG] enforces clock_timestamp() expiry across lock wait, earliest deadline, post-write crossing, and terminal replay checks", async () => {
    const taskTable = qualifiedTable(SCHEMA, "collector_task");
    const resultTable = qualifiedTable(SCHEMA, "collector_result");
    const recoveryTable = qualifiedTable(SCHEMA, "collector_recovery_task");
    const attemptTable = qualifiedTable(SCHEMA, "collector_attempt");
    const itemTable = qualifiedTable(SCHEMA, "collector_consumption_item");

    const baseNow = (await pool.query("SELECT clock_timestamp() AS db_now")).rows[0]!.db_now as Date;
    const baseLedger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);

    // 1) Task lock wait crossing deadline (before deadline vs exact/after deadline)
    {
      const req = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-20", to: "2026-12-20" },
      });
      const taskDeadline = new Date(baseNow.getTime() + 180);
      const handle = await baseLedger.recordStart(req, {
        scheduled_at: baseNow, start_page: 1, config_version: 1,
        deadline: taskDeadline, reserved: 2, attempt_started_at: baseNow,
      });

      const locker = await pool.connect();
      await locker.query("BEGIN");
      await locker.query(`SELECT request_id FROM ${taskTable} WHERE request_id = $1 FOR UPDATE`, [handle.request_id]);

      const finishPromise = baseLedger.recordFinish({
        handle,
        calls: 2,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "a02-lock-wait-digest",
        resultPayload: [{ fixture: { id: 9001 } }],
        expiresAt: new Date(baseNow.getTime() + 60_000), // result expires MUCH later than task deadline
        consumer: "fixture_sync",
        jobType: SyncJobType.NearMatch,
        observedAt: baseNow,
        now: baseNow, // caller captured now BEFORE lock wait!
      });

      // Hold lock until past task deadline
      await new Promise((r) => setTimeout(r, 260));
      await locker.query("COMMIT");
      locker.release();

      const outcome = await finishPromise;
      expect(outcome).toBe("expired");
      const taskRow = (await pool.query(`SELECT state, active_attempt FROM ${taskTable} WHERE request_id = $1`, [handle.request_id])).rows[0];
      expect(taskRow).toEqual({ state: "expired", active_attempt: null });
      const resCount = (await pool.query(`SELECT count(*)::int AS n FROM ${resultTable} WHERE request_id = $1`, [handle.request_id])).rows[0]?.n;
      expect(resCount).toBe(0);
      const recCount = (await pool.query(`SELECT count(*)::int AS n FROM ${recoveryTable} WHERE source_request_id = $1`, [handle.request_id])).rows[0]?.n;
      expect(recCount).toBe(0);
      const attRow = (await pool.query(`SELECT known_used FROM ${attemptTable} WHERE attempt_id = $1`, [handle.attempt_id])).rows[0];
      expect(attRow?.known_used).toBe(2);
    }

    // 2) Earliest page expires_at earlier than result expiresAt -> must expire and leave no consumable result
    {
      const now2 = (await pool.query("SELECT clock_timestamp() AS db_now")).rows[0]!.db_now as Date;
      const req = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-21", to: "2026-12-22" },
      });
      const handle = await baseLedger.recordStart(req, {
        scheduled_at: now2, start_page: 1, config_version: 1,
        deadline: new Date(now2.getTime() + 60_000), reserved: 3, attempt_started_at: now2,
      });
      await baseLedger.recordPage({
        batch_id: handle.batch_id, page_no: 1, request: req,
        next_cursor: "p2", verified_rows: [{ fixture: { id: 9002 } }],
        expires_at: new Date(now2.getTime() - 1_000), // already expired page!
        digest: "a02-page-expired", calls: 1, now: now2,
      });
      const outcome = await baseLedger.recordFinish({
        handle,
        calls: 2,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "a02-page-exp-res",
        resultPayload: [{ fixture: { id: 9002 } }],
        expiresAt: new Date(now2.getTime() + 60_000), // later than page expires_at
        consumer: "fixture_sync",
        jobType: SyncJobType.NearMatch,
        observedAt: now2,
        now: now2,
      });
      expect(outcome).toBe("expired");
      const taskRow = (await pool.query(`SELECT state, active_attempt FROM ${taskTable} WHERE request_id = $1`, [handle.request_id])).rows[0];
      expect(taskRow).toEqual({ state: "expired", active_attempt: null });
      const resCount = (await pool.query(`SELECT count(*)::int AS n FROM ${resultTable} WHERE request_id = $1`, [handle.request_id])).rows[0]?.n;
      expect(resCount).toBe(0);
    }

    // 3) Subsequent write crossing effectiveExpiresAt rolls back result/items/recovery via SAVEPOINT and preserves known_used
    {
      const now3 = (await pool.query("SELECT clock_timestamp() AS db_now")).rows[0]!.db_now as Date;
      const req = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-23", to: "2026-12-23" },
      });
      const handle = await baseLedger.recordStart(req, {
        scheduled_at: now3, start_page: 1, config_version: 1,
        deadline: new Date(now3.getTime() + 60_000), reserved: 3, attempt_started_at: now3,
      });
      let delayed = false;
      const baseQ = createPostgresQueryFn(pool);
      const slowAfterResultInsert: typeof baseQ = async (text, params) => {
        const res = await baseQ(text, params);
        if (!delayed && text.includes("INSERT INTO") && text.includes("collector_result")) {
          delayed = true;
          await new Promise((r) => setTimeout(r, 320));
        }
        return res;
      };
      slowAfterResultInsert.withSession = async (fn) => baseQ.withSession!(async (sq) => {
        const wrappedSq: typeof baseQ = async (text, params) => {
          const res = await sq(text, params);
          if (!delayed && text.includes("INSERT INTO") && text.includes("collector_result")) {
            delayed = true;
            await new Promise((r) => setTimeout(r, 320));
          }
          return res;
        };
        return fn(wrappedSq);
      });
      const slowLedger = new CollectorLedger(slowAfterResultInsert, SCHEMA);
      const outcome = await slowLedger.recordFinish({
        handle,
        calls: 3,
        execution: "complete",
        ok: true,
        complete: true,
        resultDigest: "a02-slow-write",
        resultPayload: [{ fixture: { id: 9003 } }],
        expiresAt: new Date(now3.getTime() + 200),
        consumer: "due_match_poll",
        jobType: SyncJobType.PostFinishVerify,
        observedAt: now3,
        manifest: {
          consumer: "due_match_poll",
          complete: true,
          items: [{ target_id: "bsd:9003", canonical_match_id: "m-9003", match_basis: {} }],
        },
        now: now3,
      });
      expect(outcome).toBe("expired");
      const taskRow = (await pool.query(`SELECT state, active_attempt FROM ${taskTable} WHERE request_id = $1`, [handle.request_id])).rows[0];
      expect(taskRow).toEqual({ state: "expired", active_attempt: null });
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${resultTable} WHERE request_id = $1`, [handle.request_id])).rows[0]?.n).toBe(0);
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${itemTable} WHERE request_id = $1`, [handle.request_id])).rows[0]?.n).toBe(0);
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${recoveryTable} WHERE source_request_id = $1`, [handle.request_id])).rows[0]?.n).toBe(0);
      expect((await pool.query(`SELECT known_used FROM ${attemptTable} WHERE attempt_id = $1`, [handle.attempt_id])).rows[0]?.known_used).toBe(3);
    }

    // 4) Deferred 206 with expired page chain transitions task to 'expired' and clears active_attempt
    {
      const now4 = (await pool.query("SELECT clock_timestamp() AS db_now")).rows[0]!.db_now as Date;
      const req = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-24", to: "2026-12-25" },
      });
      const handle = await baseLedger.recordStart(req, {
        scheduled_at: now4, start_page: 1, config_version: 1,
        deadline: new Date(now4.getTime() + 60_000), reserved: 2, attempt_started_at: now4,
      });
      await baseLedger.recordPage({
        batch_id: handle.batch_id, page_no: 1, request: req,
        next_cursor: "p2", verified_rows: [{ fixture: { id: 9004 } }],
        expires_at: new Date(now4.getTime() - 1_000),
        digest: "a02-def-expired", calls: 1, now: now4,
      });
      const outcome = await baseLedger.recordFinish({
        handle, calls: 1, execution: "started", ok: true, complete: false, deferred: true, now: now4,
      });
      expect(outcome).toBe("expired");
      const taskRow = (await pool.query(`SELECT state, active_attempt FROM ${taskTable} WHERE request_id = $1`, [handle.request_id])).rows[0];
      expect(taskRow).toEqual({ state: "expired", active_attempt: null });
    }

    // 5) A03: task state='collected' with missing collector_result MUST NOT return 'collected'; expired result MUST return 'expired'
    {
      const now5 = (await pool.query("SELECT clock_timestamp() AS db_now")).rows[0]!.db_now as Date;
      const req = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-26", to: "2026-12-26" },
      });
      const handle = await baseLedger.recordStart(req, {
        scheduled_at: now5, start_page: 1, config_version: 1,
        deadline: new Date(now5.getTime() + 60_000), reserved: 1, attempt_started_at: now5,
      });
      await pool.query(`UPDATE ${taskTable} SET state = 'collected', active_attempt = NULL WHERE request_id = $1`, [handle.request_id]);
      const missingResOutcome = await baseLedger.recordFinish({
        handle, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "missing", now: now5,
      });
      expect(missingResOutcome).toBe("failed");

      // Insert an already-expired collected result row
      await pool.query(
        `INSERT INTO ${resultTable}
           (result_id, request_id, attempt_id, job, provider, query_hash, payload, digest, config_version, expires_at, state)
         VALUES ($1, $2, $3, 'fixtures', 'bsd', $4, '[]'::jsonb, 'exp-digest', 1, $5, 'collected')`,
        [newUuid(), handle.request_id, handle.attempt_id, baseLedger.queryHash(req), new Date(now5.getTime() - 1_000)],
      );
      const expiredResOutcome = await baseLedger.recordFinish({
        handle, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "exp-digest", now: now5,
      });
      expect(expiredResOutcome).toBe("expired");
      await pool.query(`UPDATE ${resultTable} SET expires_at = clock_timestamp() + interval '1 minute' WHERE request_id = $1`, [handle.request_id]);
      await pool.query(`UPDATE ${taskTable} SET deadline = clock_timestamp() WHERE request_id = $1`, [handle.request_id]);
      expect(await baseLedger.recordFinish({
        handle, calls: 1, execution: "complete", ok: true, complete: true, resultDigest: "exp-digest", now: now5,
      })).toBe("expired");
    }
  }, 30_000);

  it("[A06 PG] persists mapping_version across process restarts with non-empty jsonb, rejects incompatible/missing versions, allows log changes, and handles node switch", async () => {
    const pageTable = qualifiedTable(SCHEMA, "collector_page");
    const taskTable = qualifiedTable(SCHEMA, "collector_task");
    const baseNow = (await pool.query("SELECT clock_timestamp() AS db_now")).rows[0]!.db_now as Date;
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      maxCalls: 5,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-20", to: "2027-01-19" },
    });
    const makeResp = (parsed: CollectorRequest, opts: { status: 200 | 206; calls: number; data: unknown[]; nextCursor: string | null }) => new Response(JSON.stringify({
      protocol: parsed.protocol,
      request_id: parsed.request_id,
      attempt_id: parsed.attempt_id,
      node: parsed.node,
      provider: parsed.provider,
      ok: true,
      execution: opts.status === 206 ? "started" : "complete",
      calls: opts.calls,
      observed_at: baseNow.toISOString(),
      elapsed_ms: 100,
      upstream_ms: 100,
      complete: opts.status === 200,
      data: opts.data,
      error: null,
      next_cursor: opts.nextCursor,
      rate_limit: null,
      cache_status: "miss",
    }), { status: opts.status });

    const makeClient = (mappingVersion: string, node: "B" | "C", nextCursor: string | null, sentCursors: Array<string | null>, logFn?: (e: Record<string, unknown>) => void) => {
      const freshLedger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
      return {
        ledger: freshLedger,
        client: new RemoteCollectorClient({
          nodes: [
            { node: "B", baseUrl: "https://collector-b.example.com", token: "tok" },
            { node: "C", baseUrl: "https://collector-c.example.com", token: "tok" },
          ],
          now: () => baseNow,
          mappingVersion,
          ledger: freshLedger,
          ...(logFn === undefined ? {} : { log: logFn }),
          fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
            const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
            sentCursors.push(parsed.cursor);
            if (nextCursor !== null && parsed.cursor === null) {
              return makeResp(parsed, { status: 206, calls: 1, data: [{ fixture: { id: 101 }, meta: { ok: true } }], nextCursor });
            }
            return makeResp(parsed, { status: 200, calls: 1, data: [{ fixture: { id: 102 }, meta: { ok: true } }], nextCursor: null });
          }) as unknown as typeof fetch,
        }),
      };
    };

    const seedOpenBatch = async (mappingVersion: string, node: "B" | "C" = "B") => {
      const ledger = new CollectorLedger(createPostgresQueryFn(pool), SCHEMA);
      const r = { ...req, node, request_id: newUuid(), attempt_id: newUuid() };
      const writer = new RemoteCollectorClient({
        nodes: [
          { node: "B", baseUrl: "https://collector-b.example.com", token: "tok" },
          { node: "C", baseUrl: "https://collector-c.example.com", token: "tok" },
        ],
        now: () => baseNow,
        mappingVersion,
        ledger,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
          return makeResp(parsed, {
            status: 206,
            calls: 1,
            data: [{ fixture: { id: 101 }, nested: { score: [1, 0], note: "non-empty" } }],
            nextCursor: "cursor-p2",
          });
        }) as unknown as typeof fetch,
      });
      await expect(
        writer.collect(node, "/internal/v1/fixtures", r, 20_000, {
          startedAtMs: baseNow.getTime(),
          deadlineMs: baseNow.getTime() + 1_500,
        }),
      ).rejects.toThrow();
      const row = (await pool.query(`SELECT batch_id FROM ${taskTable} ORDER BY created_at DESC LIMIT 1`)).rows[0]!;
      return { batch_id: String(row.batch_id) };
    };

    // 1) Same node + key + mapping_version across brand new ledger/client instance -> resumes from cursor-p2!
    const h1 = await seedOpenBatch("map-v1");
    const c1Cursors: Array<string | null> = [];
    const { ledger: l1, client: c1 } = makeClient("map-v1", "B", null, c1Cursors, () => undefined);
    const active1 = await l1.findActiveBatch(req.job, req.provider, l1.queryHash(req), baseNow);
    expect(active1?.mapping_version).toBe("map-v1");
    expect(active1?.pages[0]?.verified_rows).toEqual([{ fixture: { id: 101 }, nested: { score: [1, 0], note: "non-empty" } }]);
    await c1.collect("B", "/internal/v1/fixtures", { ...req, request_id: newUuid(), attempt_id: newUuid() }, 20_000, { startedAtMs: baseNow.getTime(), deadlineMs: baseNow.getTime() + 20_000 });
    expect(c1Cursors).toEqual(["cursor-p2"]);

    // 2) Same node + key but mapping_version changed -> MUST reject old batch and restart from cursor=null!
    await pool.query(`DELETE FROM ${pageTable}; DELETE FROM ${taskTable}`);
    await seedOpenBatch("map-v1");
    const c2Cursors: Array<string | null> = [];
    const { client: c2 } = makeClient("map-v2", "B", null, c2Cursors);
    await c2.collect("B", "/internal/v1/fixtures", { ...req, request_id: newUuid(), attempt_id: newUuid() }, 20_000, { startedAtMs: baseNow.getTime(), deadlineMs: baseNow.getTime() + 20_000 });
    expect(c2Cursors).toEqual([null]);

    // 3) Legacy batch missing mapping_version -> MUST fail closed and restart from cursor=null!
    await pool.query(`DELETE FROM ${pageTable}; DELETE FROM ${taskTable}`);
    await seedOpenBatch("map-v1");
    await pool.query(`UPDATE ${pageTable} SET mapping_version = NULL`);
    const c3Cursors: Array<string | null> = [];
    const { client: c3 } = makeClient("map-v1", "B", null, c3Cursors);
    await c3.collect("B", "/internal/v1/fixtures", { ...req, request_id: newUuid(), attempt_id: newUuid() }, 20_000, { startedAtMs: baseNow.getTime(), deadlineMs: baseNow.getTime() + 20_000 });
    expect(c3Cursors).toEqual([null]);

    // 4) Node switch (B -> C) -> restarts from cursor=null and can legitimately reuse cursor-p2
    await pool.query(`DELETE FROM ${pageTable}; DELETE FROM ${taskTable}`);
    await seedOpenBatch("map-v1", "B");
    const c4Cursors: Array<string | null> = [];
    const { client: c4 } = makeClient("map-v1", "C", "cursor-p2", c4Cursors);
    await c4.collect("C", "/internal/v1/fixtures", { ...req, node: "C", request_id: newUuid(), attempt_id: newUuid() }, 20_000, { startedAtMs: baseNow.getTime(), deadlineMs: baseNow.getTime() + 20_000 });
    expect(c4Cursors).toEqual([null, "cursor-p2"]);

    // 5) expireBatchForRestart expires deferred batch without touching an active dispatched task
    await pool.query(`DELETE FROM ${pageTable}; DELETE FROM ${taskTable}`);
    const hDef = await seedOpenBatch("map-v1", "B");
    const expiredCount = await l1.expireBatchForRestart(hDef.batch_id, baseNow);
    expect(expiredCount).toBe(1);
    expect(await l1.findActiveBatch(req.job, req.provider, l1.queryHash(req), baseNow)).toBeNull();
    void h1;
  }, 30_000);

  it("[A10 PG] serializes concurrent group alert state mutations, deduplicates invocation_id, prevents out-of-order rollback, and acknowledges only delivered event_ids", async () => {
    const { createSchedulerStateGroupAlertStore, evaluateGroupAlerts } = await import("../jobs/tick.js");
    const poolA = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const poolB = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    try {
      const dbA = createPostgresDocumentDbFromPool(poolA, {
        database_url: DATABASE_URL,
        database_schema: SCHEMA,
        resource_namespace: NAMESPACE,
      });
      const dbB = createPostgresDocumentDbFromPool(poolB, {
        database_url: DATABASE_URL,
        database_schema: SCHEMA,
        resource_namespace: NAMESPACE,
      });
      const storeA = createSchedulerStateGroupAlertStore(dbA, NAMESPACE);
      const storeB = createSchedulerStateGroupAlertStore(dbB, NAMESPACE);
      const t1 = new Date("2026-12-19T02:01:00.000Z");
      const t2 = new Date("2026-12-19T02:16:00.000Z");

      // 1) Two independent pools racing on cold start for two different rounds (1 and 2)
      const deferredTasks = new Map([["future_schedule", ["future_schedule:fa_cup"]]]);
      const groups = { future_schedule: { ran: 0, failed: 0, deferred: 1, skipped: 0, progress: "all_deferred" } };
      await Promise.all([
        storeA.mutate!((prev) => evaluateGroupAlerts({
          prevState: prev,
          groups,
          deferredTasksByGroup: deferredTasks,
          invocationId: "inv-1",
          roundSeq: 1,
          serverNow: t1,
        }).nextState),
        storeB.mutate!((prev) => evaluateGroupAlerts({
          prevState: prev,
          groups,
          deferredTasksByGroup: deferredTasks,
          invocationId: "inv-2",
          roundSeq: 2,
          serverNow: t2,
        }).nextState),
      ]);
      const afterRace = await storeA.load();
      // Regardless of lock order, if round 2 landed after round 1 we have consecutive=2 & alert_open=true;
      // if round 2 landed first, round 1 was rejected as out-of-order (consecutive=1, last_round_seq=2).
      expect(afterRace.future_schedule?.last_round_seq).toBe(2);
      expect(afterRace.future_schedule?.unrecovered_tasks).toEqual(["future_schedule:fa_cup"]);

      // 2) Ensure alert is open with pending open event (round 3 if needed)
      await storeA.mutate!((prev) => {
        const res = evaluateGroupAlerts({
          prevState: prev,
          groups,
          deferredTasksByGroup: deferredTasks,
          invocationId: "inv-3",
          roundSeq: 3,
          serverNow: new Date("2026-12-19T02:31:00.000Z"),
        });
        return res.changed ? res.nextState : prev;
      });
      // Replaying inv-3 or stale round 1 MUST NOT increment or regress state
      const beforeReplay = await storeA.load();
      await storeB.mutate!((prev) => {
        const dup = evaluateGroupAlerts({
          prevState: prev,
          groups,
          deferredTasksByGroup: deferredTasks,
          invocationId: "inv-3",
          roundSeq: 3,
          serverNow: new Date("2026-12-19T02:31:00.000Z"),
        });
        return dup.changed ? dup.nextState : prev;
      });
      await storeB.mutate!((prev) => {
        const stale = evaluateGroupAlerts({
          prevState: prev,
          groups,
          deferredTasksByGroup: deferredTasks,
          invocationId: "inv-stale",
          roundSeq: 1,
          serverNow: t1,
        });
        return stale.changed ? stale.nextState : prev;
      });
      const afterReplay = await storeA.load();
      expect(afterReplay.future_schedule?.alert_open).toBe(true);
      expect(afterReplay.future_schedule?.last_round_seq).toBe(3);
      expect(afterReplay.future_schedule?.consecutive_all_deferred).toBe(beforeReplay.future_schedule?.consecutive_all_deferred);
      const openEventId = afterReplay.future_schedule?.pending_events?.[0]?.event_id;
      expect(openEventId).toBeTruthy();

      // 3) While A acknowledges ONLY openEventId, B appends a recovery event concurrently -> recovery event MUST survive!
      await Promise.all([
        storeB.mutate!((prev) => evaluateGroupAlerts({
          prevState: prev,
          groups: { future_schedule: { ran: 1, failed: 0, deferred: 0, skipped: 0, progress: "completed" } },
          deferredTasksByGroup: new Map(),
          succeededTasksByGroup: new Map([["future_schedule", ["future_schedule:fa_cup"]]]),
          invocationId: "inv-4",
          roundSeq: 4,
          serverNow: new Date("2026-12-19T02:46:00.000Z"),
        }).nextState),
        storeA.acknowledgeEvents!(new Map([["future_schedule", new Set([openEventId!])]])),
      ]);
      const finalState = await storeA.load();
      expect(finalState.future_schedule?.alert_open).toBe(false);
      expect(finalState.future_schedule?.unrecovered_tasks).toEqual([]);
      expect(finalState.future_schedule?.pending_events?.map((e) => e.kind)).toEqual(["recovered"]);
      expect(finalState.future_schedule?.pending_events?.some((e) => e.event_id === openEventId)).toBe(false);
    } finally {
      await poolA.end();
      await poolB.end();
    }
  }, 30_000);
});
