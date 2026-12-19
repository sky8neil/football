import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditSettlementBacklog, parseAsOfArg, readBacklogSnapshot } from "./audit-settlement-backlog.mjs";

const SCRIPT_PATH = path.resolve(process.cwd(), "scripts/audit-settlement-backlog.mjs");

function runCli(args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      stdout: typeof error.stdout === "string" ? error.stdout : "",
      stderr: typeof error.stderr === "string" ? error.stderr : "",
    };
  }
}

describe("auditSettlementBacklog (RV-02)", () => {
  it("full outer joins W and B by effective match_id using anomaly.type, handles superseded and unmapped, and computes waiting age", () => {
    const asOf = new Date("2026-12-19T01:46:11.000Z");
    const oldestFinish = new Date(asOf.getTime() - 11_100 * 60_000);
    const exact30Finish = new Date(asOf.getTime() - 30 * 60_000);
    const under30Finish = new Date(asOf.getTime() - 29 * 60_000);

    const report = auditSettlementBacklog({
      asOf,
      matches: [
        { match_id: "m-old", league_id: "la_liga", match_status: "finished", settlement_status: "waiting", result_version: 0, finish_detected_at: oldestFinish, provider_match_id: "ext-1" },
        { match_id: "m-superseded", superseded_by: "m-old", match_status: "finished", settlement_status: "waiting" },
        { match_id: "m-exact-30", league_id: "premier_league", match_status: "finished", settlement_status: "waiting", result_version: 1, finish_detected_at: exact30Finish },
        { match_id: "m-under-30", league_id: "serie_a", match_status: "finished", settlement_status: "waiting", result_version: 1, finish_detected_at: under30Finish },
        { match_id: "m-b-only", league_id: "fa_cup", match_status: "live", settlement_status: "pending", finish_detected_at: oldestFinish },
      ],
      anomalies: [
        { anomaly_id: "a-1", match_id: "m-old", type: "invalid_final_score", status: "open", blocking: true },
        { anomaly_id: "a-2", match_id: "m-superseded", type: "finished_no_score", status: "open", blocking: true },
        { anomaly_id: "a-3", match_id: "m-b-only", type: "invalid_final_score", status: "open", blocking: true },
        { anomaly_id: "a-4", match_id: "m-missing", type: "invalid_final_score", status: "open", blocking: true },
        { anomaly_id: "a-closed", match_id: "m-exact-30", type: "invalid_final_score", status: "resolved", blocking: true },
        { match_id: "m-old", type: "invalid_final_score", status: "open", blocking: true },
        { match_id: "m-old", type: "invalid_final_score", status: "open", blocking: true },
      ],
    });

    expect(report.counts).toEqual({
      finished_waiting: 3,
      waiting_over_30m: 2,
      oldest_waiting_minutes: 11_100,
      open_blocking_anomalies: 4,
      bad_anomaly_records: 2,
      w_and_b_matches: 1,
      w_only_matches: 2,
      b_only_matches: 1,
      unmapped_anomalies: 1,
    });
    expect(report.w_and_b[0].external_ids).toEqual(["ext-1"]);
    expect(report.w_and_b[0].anomalies.map((a) => ({ id: a.anomaly_id, type: a.anomaly_type })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "a-1", type: "invalid_final_score" },
      { id: "a-2", type: "finished_no_score" },
    ]);
    expect(report.w_only.find((m) => m.match_id === "m-exact-30")?.waiting_over_30m).toBe(true);
    expect(report.w_only.find((m) => m.match_id === "m-under-30")?.waiting_over_30m).toBe(false);
    // B-only non-waiting match must not compute waiting age
    expect(report.b_only[0].waiting_minutes).toBeNull();
    expect(report.b_only[0].waiting_over_30m).toBe(false);
    expect(report.unmapped[0].anomaly_id).toBe("a-4");
    expect(report.bad_records).toHaveLength(2);
    expect(report.bad_records.every((r) => r.reason === "missing_anomaly_id")).toBe(true);
  });

  it("returns oldest_waiting_minutes as null for an empty dataset", () => {
    const report = auditSettlementBacklog({
      asOf: new Date("2026-12-19T02:00:00.000Z"),
      matches: [],
      anomalies: [],
    });
    expect(report.counts.finished_waiting).toBe(0);
    expect(report.counts.oldest_waiting_minutes).toBeNull();
    expect(report.counts.waiting_over_30m).toBe(0);
  });

  it("paginates 8 matches and 16 anomalies, resolves B-only matches, and fails on page-2 error or stalled cursor", async () => {
    const matches = Array.from({ length: 8 }, (_, idx) => ({
      match_id: `m-${idx + 1}`,
      league_id: "premier_league",
      match_status: "finished",
      settlement_status: "waiting",
      finish_detected_at: "2026-12-19T01:00:00.000Z",
    }));
    const bOnlyMatch = { match_id: "m-b-extra", league_id: "fa_cup", match_status: "live", settlement_status: "pending" };
    const anomalies = Array.from({ length: 16 }, (_, idx) => ({
      anomaly_id: `a-${String(idx + 1).padStart(2, "0")}`,
      match_id: idx === 15 ? "m-b-extra" : `m-${(idx % 8) + 1}`,
      type: "invalid_final_score",
      status: "open",
      blocking: true,
    }));

    const reader = {
      async queryPage(collection, _filter, opts) {
        const list = collection === "matches" ? matches : anomalies;
        return list.slice(opts.offset, opts.offset + opts.limit);
      },
      async getById(collection, id) {
        if (collection === "matches" && id === "m-b-extra") return bOnlyMatch;
        return null;
      },
    };

    const snapshot = await readBacklogSnapshot(reader, new Date("2026-12-19T02:00:00.000Z"), { pageSize: 3 });
    const report = auditSettlementBacklog(snapshot);
    expect(report.counts.finished_waiting).toBe(8);
    expect(report.counts.open_blocking_anomalies).toBe(16);
    expect(report.counts.w_and_b_matches).toBe(8);
    expect(report.counts.b_only_matches).toBe(1);
    expect(report.b_only[0].waiting_minutes).toBeNull();

    // Page-2 failure must throw
    const failingReader = {
      async queryPage(collection, _filter, opts) {
        if (collection === "matches" && opts.offset > 0) throw new Error("page-2 read error");
        return matches.slice(opts.offset, opts.offset + opts.limit);
      },
      async getById() { return null; },
    };
    await expect(readBacklogSnapshot(failingReader, new Date(), { pageSize: 3 })).rejects.toThrow(/page-2 read error/);

    // Stalled cursor must throw
    const stalledReader = {
      async queryPage() {
        return matches.slice(0, 3);
      },
      async getById() { return null; },
    };
    await expect(readBacklogSnapshot(stalledReader, new Date(), { pageSize: 3 })).rejects.toThrow(/stalled cursor/);
  });

  it("rejects --as-of without a value", () => {
    expect(() => parseAsOfArg(["--as-of"])).toThrow(/missing value for --as-of/);
    expect(() => parseAsOfArg(["--as-of="])).toThrow(/missing value for --as-of/);
    expect(() => parseAsOfArg(["--as-of", "--other"])).toThrow(/missing value for --as-of/);
  });

  it("CLI subprocess exits non-zero on missing --as-of value, missing DB config, and connection failure", () => {
    const missingVal = runCli(["--as-of"]);
    expect(missingVal.status).not.toBe(0);
    expect(missingVal.stdout).toBe("");
    expect(missingVal.stderr).toMatch(/missing value for --as-of/);

    const missingCfg = runCli(["--as-of", "2026-12-19T02:00:00Z"]);
    expect(missingCfg.status).not.toBe(0);
    expect(missingCfg.stdout).toBe("");
    expect(missingCfg.stderr).toMatch(/FOOTBALL_DATABASE_URL/);

    const badConn = runCli(["--as-of", "2026-12-19T02:00:00Z"], {
      FOOTBALL_DATABASE_URL: "postgres://invalid:invalid@127.0.0.1:1/none?sslmode=disable",
      FOOTBALL_DATABASE_SCHEMA: "public",
      FOOTBALL_RESOURCE_NAMESPACE: "test",
    });
    expect(badConn.status).not.toBe(0);
    expect(badConn.stdout).toBe("");
    expect(badConn.stderr).not.toMatch(/requires built dist\//);
    expect(badConn.stderr).toMatch(/ECONNREFUSED|connect|connection|postgres/i);
  });

  it("16.5 throws on match_provider_mappings error instead of returning empty external_ids, paginates mappings, and resolves superseded match mappings", async () => {
    const asOf = new Date("2026-12-19T02:00:00.000Z");
    const effective = {
      match_id: "m-eff",
      league_id: "fa_cup",
      match_status: "finished",
      settlement_status: "waiting",
      finish_detected_at: "2026-12-19T01:00:00.000Z",
    };
    const superseded = {
      match_id: "m-old",
      superseded_by: "m-eff",
      league_id: "fa_cup",
      match_status: "finished",
      settlement_status: "waiting",
    };

    const failingMappingsReader = {
      async queryPage(collection) {
        if (collection === "matches") return [effective];
        if (collection === "anomalies") return [];
        if (collection === "match_provider_mappings") throw new Error("mapping query boom");
        return [];
      },
      async getById() { return null; },
    };
    await expect(readBacklogSnapshot(failingMappingsReader, asOf, { pageSize: 2 })).rejects.toThrow(/mapping query boom/);

    const mappings = [
      { match_id: "m-eff", provider: "bsd", provider_match_id: "100" },
      { match_id: "m-old", provider: "5d", provider_match_id: "200" },
      { match_id: "m-eff", provider: "sp", provider_match_id: "300" },
    ];
    const orderSeen = [];
    const pagedMappingsReader = {
      async queryPage(collection, _filter, opts) {
        if (collection === "matches") return [effective, superseded].slice(opts.offset, opts.offset + opts.limit);
        if (collection === "anomalies") return [];
        if (collection === "match_provider_mappings") {
          orderSeen.push(opts.orderBy);
          return mappings.slice(opts.offset, opts.offset + opts.limit);
        }
        return [];
      },
      async getById() { return null; },
    };
    const snapshot = await readBacklogSnapshot(pagedMappingsReader, asOf, { pageSize: 2 });
    expect(orderSeen[0]).toEqual([
      { field: "provider", direction: "asc" },
      { field: "provider_match_id", direction: "asc" },
    ]);
    const report = auditSettlementBacklog(snapshot);
    expect(report.counts.finished_waiting).toBe(1);
    expect(report.w_only[0].match_id).toBe("m-eff");
    expect(report.w_only[0].external_ids.sort()).toEqual(["5d:200", "bsd:100", "sp:300"]);
  });

  it("17.5 records mapping_details with raw/effective match IDs and explicit review provenance without using next_poll_at", async () => {
    const asOf = new Date("2026-12-19T02:00:00.000Z");
    const matchB = {
      match_id: "m-B",
      league_id: "fa_cup",
      match_status: "finished",
      settlement_status: "waiting",
      finish_detected_at: "2026-12-19T01:00:00.000Z",
      next_poll_at: "2026-12-19T02:05:00.000Z",
    };
    const matchA = {
      match_id: "m-A",
      superseded_by: "m-B",
      league_id: "fa_cup",
      match_status: "finished",
      settlement_status: "waiting",
    };
    const matchC = {
      match_id: "m-C",
      league_id: "la_liga",
      match_status: "finished",
      settlement_status: "waiting",
      finish_detected_at: "2026-12-19T01:10:00.000Z",
      last_checked_at: "2026-12-19T01:55:00.000Z",
      next_review_at: "2026-12-19T02:10:00.000Z",
    };
    const matchD = {
      match_id: "m-D",
      superseded_by: "m-C",
      league_id: "la_liga",
      match_status: "finished",
      settlement_status: "waiting",
    };
    const matches = [matchA, matchB, matchC, matchD];
    const mappings = [
      { match_id: "m-A", provider: "5d", provider_match_id: "a-1" },
      { match_id: "m-B", provider: "bsd", provider_match_id: "b-1" },
      { match_id: "m-D", provider: "bsd", provider_match_id: "d-only" },
    ];
    const reader = {
      async queryPage(collection, _filter, opts) {
        if (collection === "matches") return matches.slice(opts.offset, opts.offset + opts.limit);
        if (collection === "anomalies") return [];
        if (collection === "match_provider_mappings") return mappings.slice(opts.offset, opts.offset + opts.limit);
        return [];
      },
      async getById() { return null; },
    };
    const snapshot = await readBacklogSnapshot(reader, asOf, { pageSize: 10 });
    const report = auditSettlementBacklog(snapshot);
    const entryB = report.w_only.find((r) => r.match_id === "m-B");
    const entryC = report.w_only.find((r) => r.match_id === "m-C");

    // Match A merged into B with mappings on both
    expect(entryB.external_ids.sort()).toEqual(["5d:a-1", "bsd:b-1"]);
    expect(entryB.mapping_details).toEqual([
      { raw_match_id: "m-A", effective_match_id: "m-B", provider: "5d", provider_match_id: "a-1" },
      { raw_match_id: "m-B", effective_match_id: "m-B", provider: "bsd", provider_match_id: "b-1" },
    ]);
    // Missing review evidence must NOT fall back to next_poll_at
    expect(entryB.last_checked_at).toBeNull();
    expect(entryB.last_checked_source).toBe("unavailable");
    expect(entryB.next_review_at).toBeNull();
    expect(entryB.next_review_source).toBe("unavailable");
    expect(entryB.next_poll_at).toBe("2026-12-19T02:05:00.000Z");

    // Mapping only on superseded D
    expect(entryC.mapping_details).toEqual([
      { raw_match_id: "m-D", effective_match_id: "m-C", provider: "bsd", provider_match_id: "d-only" },
    ]);
    expect(entryC.last_checked_source).toBe("match_field");
    expect(entryC.next_review_source).toBe("match_field");
  });

  it("T3/A12 reads review facts from open blocking anomalies first, separates last_observed_at, and never infers review times from last_observed_at or next_poll_at", () => {
    const asOf = new Date("2026-12-19T02:00:00.000Z");
    const report = auditSettlementBacklog({
      asOf,
      matches: [
        {
          match_id: "m-anom",
          league_id: "fa_cup",
          match_status: "finished",
          settlement_status: "waiting",
          finish_detected_at: "2026-12-19T01:00:00.000Z",
          last_checked_at: "2026-12-19T01:20:00.000Z",
          next_review_at: "2026-12-19T01:30:00.000Z",
          last_observed_at: "2026-12-19T01:58:00.000Z",
          next_poll_at: "2026-12-19T02:01:00.000Z",
        },
        {
          match_id: "m-obs-only",
          league_id: "la_liga",
          match_status: "finished",
          settlement_status: "waiting",
          finish_detected_at: "2026-12-19T01:00:00.000Z",
          last_observed_at: "2026-12-19T01:59:00.000Z",
          next_poll_at: "2026-12-19T02:05:00.000Z",
        },
      ],
      anomalies: [
        {
          anomaly_id: "a-1",
          match_id: "m-anom",
          type: "INVALID_FINAL_SCORE",
          status: "open",
          blocking: true,
          last_checked_at: "2026-12-19T01:50:00.000Z",
          next_review_at: "2026-12-19T02:05:00.000Z",
          consecutive_same_reason: 2,
          last_review_reason: "missing_extra_time",
          last_review_event_id: "req-1:att-1",
        },
      ],
      externalIds: new Map([["m-anom", ["bsd:656600"]]]),
      mappingDetails: new Map([
        ["m-anom", [{ raw_match_id: "m-anom", effective_match_id: "m-anom", provider: "bsd", provider_match_id: "656600" }]],
      ]),
    });

    const anomEntry = report.w_and_b[0];
    expect(anomEntry.last_checked_at).toBe("2026-12-19T01:50:00.000Z");
    expect(anomEntry.last_checked_source).toBe("anomaly_review");
    expect(anomEntry.next_review_at).toBe("2026-12-19T02:05:00.000Z");
    expect(anomEntry.next_review_source).toBe("anomaly_review");
    expect(anomEntry.last_observed_at).toBe("2026-12-19T01:58:00.000Z");
    expect(anomEntry.external_ids).toEqual(["bsd:656600"]);
    expect(anomEntry.mapping_details).toEqual([
      { raw_match_id: "m-anom", effective_match_id: "m-anom", provider: "bsd", provider_match_id: "656600" },
    ]);
    expect(anomEntry.anomalies[0]).toMatchObject({
      anomaly_id: "a-1",
      last_checked_at: "2026-12-19T01:50:00.000Z",
      next_review_at: "2026-12-19T02:05:00.000Z",
      consecutive_same_reason: 2,
      last_review_reason: "missing_extra_time",
      last_review_event_id: "req-1:att-1",
    });

    const obsOnlyEntry = report.w_only[0];
    expect(obsOnlyEntry.last_checked_at).toBeNull();
    expect(obsOnlyEntry.last_checked_source).toBe("unavailable");
    expect(obsOnlyEntry.next_review_at).toBeNull();
    expect(obsOnlyEntry.next_review_source).toBe("unavailable");
    expect(obsOnlyEntry.last_observed_at).toBe("2026-12-19T01:59:00.000Z");
    expect(obsOnlyEntry.next_poll_at).toBe("2026-12-19T02:05:00.000Z");
    expect(report.daily_fallback).toMatchObject({
      status: "unavailable",
      scheduled_at: null,
      executed_at: null,
      reason: "no_scheduler_state_evidence",
    });
  });

  it("[A12] reports daily_fallback completed vs deferred vs unavailable from scheduler_state snapshot", () => {
    const asOf = new Date("2026-12-19T02:00:00.000Z");
    const completed = auditSettlementBacklog({
      asOf,
      matches: [],
      anomalies: [],
      dailyFallbackState: {
        completed_cycle_at: "2026-12-19T00:01:05.000Z",
        scheduled_at: "2026-12-19T00:00:00.000Z",
      },
    });
    expect(completed.daily_fallback).toEqual({
      status: "completed",
      scheduled_at: "2026-12-19T00:00:00.000Z",
      executed_at: "2026-12-19T00:01:05.000Z",
      completed_cycle_at: "2026-12-19T00:01:05.000Z",
      defer_reason: null,
      reason: null,
    });

    const deferred = auditSettlementBacklog({
      asOf,
      matches: [],
      anomalies: [],
      dailyFallbackState: {
        completed_cycle_at: "2026-12-18T00:01:05.000Z",
        scheduled_at: "2026-12-19T00:00:00.000Z",
        defer_reason: "quota_wait",
      },
    });
    expect(deferred.daily_fallback).toEqual({
      status: "deferred",
      scheduled_at: "2026-12-19T00:00:00.000Z",
      executed_at: "2026-12-18T00:01:05.000Z",
      completed_cycle_at: "2026-12-18T00:01:05.000Z",
      defer_reason: "quota_wait",
      reason: null,
    });
  });
});
