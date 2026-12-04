import { describe, expect, it } from "vitest";
import { CONNECTION_ALERT_RATIO, connectionUsage } from "./pg-connection-health.mjs";

describe("pg connection health", () => {
  it("alerts at or above 70% usage", () => {
    expect(connectionUsage(7, 10)).toEqual({ used: 7, max: 10, ratio: 0.7, alert: true });
    expect(connectionUsage(6, 10).alert).toBe(false);
    expect(CONNECTION_ALERT_RATIO).toBe(0.7);
  });

  it("alerts on invalid counts instead of silently passing", () => {
    expect(connectionUsage(Number.NaN, 100).alert).toBe(true);
    expect(connectionUsage(1, 0).alert).toBe(true);
  });
});
