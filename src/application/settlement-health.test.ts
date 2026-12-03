import { describe, expect, it } from "vitest";
import { AnomalyStatus, AnomalyType, MatchStatus, SettlementStatus } from "../domain/enums.js";
import type { Anomaly, Match } from "../domain/types.js";
import { buildSettlementHealth } from "./settlement-health.js";

const NOW = new Date("2026-12-03T08:00:00.000Z");

function match(overrides: Partial<Match> = {}): Match {
  return {
    match_id: "match-1",
    league_id: "premier_league",
    match_status: MatchStatus.Finished,
    settlement_status: SettlementStatus.Waiting,
    finish_detected_at: new Date("2026-12-03T07:00:00.000Z"),
    updated_at: new Date("2026-12-03T07:00:00.000Z"),
    ...overrides,
  } as Match;
}

function anomaly(overrides: Partial<Anomaly> = {}): Anomaly {
  return {
    anomaly_id: "anomaly-1",
    anomaly_key: "match-1:UNEXPECTED_PROVIDER_STATUS",
    match_id: "match-1",
    type: AnomalyType.UnexpectedProviderStatus,
    blocking: true,
    status: AnomalyStatus.Open,
    first_seen_at: new Date("2026-12-03T06:00:00.000Z"),
    last_seen_at: new Date("2026-12-03T07:59:00.000Z"),
    occurrence_count: 1,
    details: { status: "2nd_half" },
    resolved_at: null,
    resolution: null,
    ...overrides,
  } as Anomaly;
}

describe("buildSettlementHealth", () => {
  it("returns a quiet summary when there is nothing to alert", () => {
    const health = buildSettlementHealth({ now: NOW, waiting: [], openBlocking: [] });
    expect(health).toMatchObject({
      finished_waiting: 0,
      waiting_over_30m: 0,
      oldest_waiting_minutes: null,
      open_blocking_anomalies: 0,
      alert: false,
      alert_reasons: [],
    });
  });

  it("alerts on finished matches waiting more than 30 minutes", () => {
    const health = buildSettlementHealth({
      now: NOW,
      waiting: [match()],
      openBlocking: [],
    });
    expect(health.finished_waiting).toBe(1);
    expect(health.waiting_over_30m).toBe(1);
    expect(health.oldest_waiting_minutes).toBe(60);
    expect(health.alert).toBe(true);
    expect(health.alert_reasons).toContain("finished_waiting_over_30m=1");
  });

  it("uses updated_at when finish_detected_at is missing", () => {
    const health = buildSettlementHealth({
      now: NOW,
      waiting: [match({ finish_detected_at: null, updated_at: new Date("2026-12-03T07:40:00.000Z") })],
      openBlocking: [],
    });
    expect(health.oldest_waiting_minutes).toBe(20);
    expect(health.waiting_over_30m).toBe(0);
  });

  it("groups unknown provider statuses and flags persistent anomalies", () => {
    const health = buildSettlementHealth({
      now: NOW,
      waiting: [],
      openBlocking: [
        anomaly({ anomaly_id: "a1", details: { provider_status: "2nd_half" }, occurrence_count: 3 }),
        anomaly({
          anomaly_id: "a2",
          match_id: "match-2",
          details: { provider_status: "2nd_half" },
          occurrence_count: 5,
        }),
        anomaly({
          anomaly_id: "a3",
          match_id: "match-3",
          details: { status: "inprogress" },
          occurrence_count: 1,
          first_seen_at: new Date("2026-12-03T07:50:00.000Z"),
        }),
      ],
    });
    expect(health.open_blocking_anomalies).toBe(3);
    expect(health.unexpected_provider_status).toEqual([
      { provider_status: "2nd_half", count: 2, max_occurrence: 5, oldest_minutes: 120 },
      { provider_status: "inprogress", count: 1, max_occurrence: 1, oldest_minutes: 10 },
    ]);
    expect(health.persisting_unexpected_provider_status).toBe(true);
    expect(health.alert).toBe(true);
    expect(health.alert_reasons).toContain("unexpected_provider_status_persisting");
  });

  it("ignores non-unexpected anomaly types and carries truncation flags", () => {
    const health = buildSettlementHealth({
      now: NOW,
      waiting: [match()],
      openBlocking: [
        anomaly({ anomaly_id: "a1", type: AnomalyType.ProviderStateConflict }),
      ],
      openBlockingTruncated: true,
      waitingTruncated: true,
    });
    expect(health.unexpected_provider_status).toEqual([]);
    expect(health.open_blocking_anomalies).toBe(1);
    expect(health.open_blocking_anomalies_truncated).toBe(true);
    expect(health.waiting_truncated).toBe(true);
    expect(health.alert_reasons).toContain("open_blocking_anomalies=1+");
  });
});
