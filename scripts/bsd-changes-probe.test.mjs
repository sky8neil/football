import { describe, expect, it } from "vitest";
import { filterChanges, parseProbeArgs } from "./bsd-changes-probe.mjs";

describe("bsd changes probe", () => {
  it("parses since/events/limit", () => {
    expect(parseProbeArgs([
      "--since", "2026-12-03T00:00:00Z",
      "--events", "655555, 655556",
      "--limit", "50",
    ])).toEqual({
      since: "2026-12-03T00:00:00Z",
      events: ["655555", "655556"],
      limit: 50,
    });
    expect(() => parseProbeArgs(["--since", "not-a-date"])).toThrow();
  });

  it("filters feed rows by event id", () => {
    const body = {
      changes: [
        { event_id: 1, change: "status" },
        { event_id: 2, change: "status" },
      ],
    };
    expect(filterChanges(body, ["2"])).toEqual([{ event_id: 2, change: "status" }]);
    expect(filterChanges(body, [])).toHaveLength(2);
    expect(filterChanges(null, ["2"])).toEqual([]);
  });
});
