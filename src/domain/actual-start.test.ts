import { describe, expect, it } from "vitest";
import { reconcileActualStartEvidence, shouldCancelPredictionForEarlyStart, validateActualStartEvidence, type RegisteredActualStartField } from "./actual-start.js";
import { REGISTERED_ACTUAL_START_FIELDS } from "./actual-start.js";

const field: RegisteredActualStartField = REGISTERED_ACTUAL_START_FIELDS[0]!;

describe("actual start evidence", () => {
  it("registered sample extracts UTC and rejects unregistered fields", () => {
    const extracted = field.extract(field.sample.payload);
    expect(extracted).toEqual({ utc: field.sample.expected_utc, event_id: "12345", precision: "second" });
    const valid = {
      utc: field.sample.expected_utc,
      source: field.source,
      event_id: "12345",
      field: field.field,
      precision: "second",
      observed_at: "2026-12-15T12:01:00.000Z",
      payload_digest: "a".repeat(64),
    };
    expect(validateActualStartEvidence(valid, { source: "bsd", event_id: "12345" }).ok).toBe(true);
    expect(validateActualStartEvidence({ ...valid, field: "event.kickoff_at" }, { source: "bsd", event_id: "12345" }).ok).toBe(false);
    expect(validateActualStartEvidence({ ...valid, event_id: "other" }, { source: "bsd", event_id: "12345" }).ok).toBe(false);
    expect(validateActualStartEvidence({ ...valid, precision: "minute" }, { source: "bsd", event_id: "12345" }).ok).toBe(false);
  });

  it("reconciles multiple evidences to second precision and detects conflict", () => {
    const base = { source: "bsd", event_id: "1", field: "f", precision: "second" as const, observed_at: "2026-12-15T12:00:00.000Z", payload_digest: "a".repeat(64) };
    expect(reconcileActualStartEvidence([]).status).toBe("none");
    expect(reconcileActualStartEvidence([{ ...base, utc: "2026-12-15T12:00:00.000Z" }, { ...base, utc: "2026-12-15T12:00:00.900Z" }]).status).toBe("confirmed");
    expect(reconcileActualStartEvidence([{ ...base, utc: "2026-12-15T12:00:00.000Z" }, { ...base, utc: "2026-12-15T12:00:01.000Z" }]).status).toBe("conflict");
  });

  it("cancels submitted_at >= actual start including equal", () => {
    const t = new Date("2026-12-15T12:00:00.000Z");
    expect(shouldCancelPredictionForEarlyStart(new Date(t.getTime() - 1), t)).toBe(false);
    expect(shouldCancelPredictionForEarlyStart(t, t)).toBe(true);
    expect(shouldCancelPredictionForEarlyStart(new Date(t.getTime() + 1), t)).toBe(true);
  });
});
