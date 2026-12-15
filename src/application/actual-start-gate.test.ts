import { describe, expect, it } from "vitest";
import { planActualStartFields } from "./actual-start-gate.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");
const START = "2026-12-15T11:59:00.000Z";

function evidence() {
  return {
    utc: START,
    source: "bsd",
    event_id: "12345",
    field: "event.first_half_started_at",
    precision: "second" as const,
    observed_at: NOW.toISOString(),
    payload_digest: "a".repeat(64),
  };
}

describe("planActualStartFields", () => {
  it("writes clear only when no prediction was submitted at or after the actual start", () => {
    const plan = planActualStartFields(
      {},
      evidence(),
      NOW,
      { source: "bsd", event_id: "12345" },
      [{ submitted_at: new Date("2026-12-15T11:58:00.000Z"), eligibility: "valid" }],
    );
    expect(plan.kind).toBe("clear");
    if (plan.kind !== "clear") return;
    expect(plan.fields.eligibility_state).toBe("clear");
    expect(plan.fields.actual_kickoff_at.toISOString()).toBe(START);
  });

  it("does not write kickoff fields when a prediction must go through 7B", () => {
    const plan = planActualStartFields(
      {},
      evidence(),
      NOW,
      { source: "bsd", event_id: "12345" },
      [{ submitted_at: new Date(START), eligibility: "valid" }],
    );
    expect(plan.kind).toBe("needs_7b");
    expect(plan.fields).toEqual({});
  });

  it("leaves an already recorded kickoff unchanged", () => {
    const plan = planActualStartFields(
      { actual_kickoff_at: new Date(START), evidence_version: 2 },
      evidence(),
      NOW,
      { source: "bsd", event_id: "12345" },
      [{ submitted_at: new Date(START), eligibility: "valid" }],
    );
    expect(plan.kind).toBe("unchanged");
    expect(plan.fields).toEqual({});
  });

  it("marks mismatched evidence pending without clearing", () => {
    const plan = planActualStartFields(
      {},
      evidence(),
      NOW,
      { source: "bsd", event_id: "other" },
      [],
    );
    expect(plan.kind).toBe("pending");
    if (plan.kind !== "pending") return;
    expect(plan.fields.eligibility_state).toBe("pending");
  });
});
