import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  changeTimestamp,
  choosePollDelayMs,
  classifyLogLine,
  decidePostponeAction,
  diffSummary,
  extractEventSummary,
  extractPassiveSummary,
  parseArgs,
  parseEnvFile,
  pickChangeRow,
  readNewLines,
  statusKey,
} from "./football-live-monitor.mjs";

const NOW = new Date("2026-12-04T12:00:00.000Z");

describe("football-live-monitor", () => {
  it("parses defaults and rejects invalid options", () => {
    expect(parseArgs([])).toMatchObject({ hours: 48, postMinutes: 30, once: false });
    expect(parseArgs(["--hours", "24", "--once", "--limit-matches", "3"]))
      .toMatchObject({ hours: 24, once: true, limitMatches: 3 });
    expect(() => parseArgs(["--hours", "0"])).toThrow();
    expect(() => parseArgs(["--unknown"])).toThrow();
  });

  it("parses env files without leaking quotes", () => {
    const dir = mkdtempSync(join(tmpdir(), "football-monitor-"));
    const file = join(dir, "env");
    writeFileSync(file, 'A=1\nB="two"\n# comment\nC=\'three\'\n');
    try {
      expect(parseEnvFile(file)).toEqual({ A: "1", B: "two", C: "three" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts BSD summaries and detects changes", () => {
    const previous = extractEventSummary({ status: "1st_half", current_minute: 10, home_score: 0, away_score: 0 });
    const current = extractEventSummary({ status: "1st_half", current_minute: 11, home_score: 1, away_score: 0 });
    expect(statusKey(previous)).not.toBe(statusKey(current));
    expect(diffSummary(previous, current)).toEqual([
      { field: "current_minute", from: 10, to: 11 },
      { field: "home_score", from: 0, to: 1 },
    ]);
  });

  it("uses adaptive poll delays and stops after the post-match window", () => {
    expect(choosePollDelayMs(NOW, new Date("2026-12-04T12:00:00Z"), new Set(["1st_half"]), null)).toBe(30_000);
    expect(choosePollDelayMs(NOW, new Date("2026-12-04T12:10:00Z"), new Set(["notstarted"]), null)).toBe(60_000);
    expect(choosePollDelayMs(NOW, new Date("2026-12-04T18:00:00Z"), new Set(["notstarted"]), null)).toBe(15 * 60_000);
    expect(choosePollDelayMs(NOW, new Date("2026-12-04T11:00:00Z"), new Set(["finished"]), new Date("2026-12-04T11:45:00Z"), 30)).toBe(5 * 60_000);
    expect(choosePollDelayMs(NOW, new Date("2026-12-04T11:00:00Z"), new Set(["finished"]), new Date("2026-12-04T10:00:00Z"), 30)).toBeNull();
  });

  it("classifies JSON and plain-text errors", () => {
    expect(classifyLogLine('{"event":"jobs_worker_tick_timeout","timeout_ms":90000}')).toMatchObject({
      event: "jobs_worker_tick_timeout",
      errorish: true,
    });
    expect(classifyLogLine('{"event":"jobs_worker_heartbeat","mode":"active"}')).toMatchObject({
      event: "jobs_worker_heartbeat",
      errorish: false,
    });
    expect(classifyLogLine("Error: Connection terminated due to connection timeout")).toMatchObject({
      kind: "text",
      errorish: true,
    });
    expect(classifyLogLine("INFO all good")).toMatchObject({ errorish: false });
  });

  it("reads only complete new log lines and handles rotation", () => {
    const dir = mkdtempSync(join(tmpdir(), "football-monitor-"));
    const file = join(dir, "app.log");
    const state = { offset: 0 };
    try {
      writeFileSync(file, "one\ntwo\n");
      expect(readNewLines(file, state)).toEqual(["one", "two"]);
      appendFileSync(file, "three\nfour");
      expect(readNewLines(file, state)).toEqual(["three"]);
      appendFileSync(file, "\nfive\n");
      expect(readNewLines(file, state)).toEqual(["four", "five"]);
      writeFileSync(file, "rotated\n");
      expect(readNewLines(file, state)).toEqual(["rotated"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses passive options and requires the postpone window", () => {
    const parsed = parseArgs([
      "--passive",
      "--match-id", "93ca6b2d-3c4f-4ad9-9c00-b579dd202867",
      "--manual-postpone-at", "2026-12-05T16:00:00Z",
      "--max-until", "2026-12-06T00:00:00Z",
      "--changes-since", "2026-12-05T14:19:00Z",
    ]);
    expect(parsed).toMatchObject({
      passive: true,
      manualPostponeAt: new Date("2026-12-05T16:00:00Z"),
      maxUntil: new Date("2026-12-06T00:00:00Z"),
      changesSince: new Date("2026-12-05T14:19:00Z"),
    });
    expect(() => parseArgs(["--passive", "--match-id", "bad", "--manual-postpone-at", "2026-12-05T16:00:00Z", "--max-until", "2026-12-06T00:00:00Z"])).toThrow();
    expect(() => parseArgs(["--passive", "--match-id", "93ca6b2d-3c4f-4ad9-9c00-b579dd202867", "--manual-postpone-at", "2026-12-06T00:00:00Z", "--max-until", "2026-12-06T00:00:00Z"])).toThrow();
  });

  it("extracts passive match state and decides postpone actions", () => {
    const summary = extractPassiveSummary({
      match_status: "scheduled",
      updated_at: "2026-12-05T14:00:00Z",
      provider_last_observed: { match_status: "postponed", observed_at: "2026-12-05T15:30:00Z" },
      manual_control: null,
    });
    expect(summary.provider_last_observed.match_status).toBe("postponed");
    expect(decidePostponeAction(summary)).toMatchObject({ kind: "recognition_failed", upstream_postponed: true });
    expect(decidePostponeAction({ ...summary, match_status: "postponed" })).toMatchObject({ kind: "already_recognized" });
    expect(decidePostponeAction({ match_status: "scheduled", provider_last_observed: { match_status: "live" } }))
      .toMatchObject({ kind: "upstream_not_postponed", upstream_postponed: false });
  });

  it("picks the event row from the BSD changes feed and parses its timestamp", () => {
    const body = {
      changes: [
        { event_id: 1, status: "postponed", changed_at: "2026-12-05T15:20:00Z" },
        { event_id: 209671, status: "postponed", changed_at: "2026-12-05T15:31:00Z" },
      ],
    };
    const row = pickChangeRow(body, "209671");
    expect(row).toMatchObject({ event_id: 209671, status: "postponed" });
    expect(changeTimestamp(row)).toBe("2026-12-05T15:31:00.000Z");
    expect(pickChangeRow(body, "999")).toBeNull();
    expect(changeTimestamp({ changed_at: "not-a-date" })).toBeNull();
  });
});
