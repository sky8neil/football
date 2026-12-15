import { describe, expect, it } from "vitest";
import { computeFreshness } from "./freshness.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");

describe("freshness", () => {
  it("returns not_applicable for non-live and archived matches", () => {
    expect(computeFreshness({ in_progress: false, last_valid_observed_at: null, server_now: NOW }).freshness).toBe("not_applicable");
    expect(computeFreshness({ in_progress: true, archived: true, last_valid_observed_at: null, server_now: NOW }).freshness).toBe("not_applicable");
  });

  it("returns no_observation with delayed notice from t2", () => {
    const early = computeFreshness({ in_progress: true, last_valid_observed_at: null, server_now: NOW, freshness_since: new Date(NOW.getTime() - 179_000) });
    expect(early.freshness).toBe("no_observation");
    expect(early.show_delayed_notice).toBe(false);
    const late = computeFreshness({ in_progress: true, last_valid_observed_at: null, server_now: NOW, freshness_since: new Date(NOW.getTime() - 180_000) });
    expect(late.show_delayed_notice).toBe(true);
  });

  it("matches exact 90/180/300 boundaries and dynamic thresholds", () => {
    const at = (ageS: number, thresholds?: { t1: number; t2: number; t3: number }) =>
      computeFreshness({
        in_progress: true,
        last_valid_observed_at: new Date(NOW.getTime() - ageS * 1000),
        server_now: NOW,
        ...(thresholds ? { thresholds } : {}),
      });
    expect(at(89).freshness).toBe("fresh");
    expect(at(90).freshness).toBe("stale");
    expect(at(179).freshness).toBe("stale");
    expect(at(180).freshness).toBe("delayed");
    expect(at(299).freshness).toBe("delayed");
    expect(at(300).freshness).toBe("critical");
    expect(at(300).upgrade_admin_alert).toBe(true);
    expect(at(60, { t1: 30, t2: 60, t3: 90 }).freshness).toBe("delayed");
  });

  it("clamps negative age to zero", () => {
    const result = computeFreshness({ in_progress: true, last_valid_observed_at: new Date(NOW.getTime() + 5000), server_now: NOW });
    expect(result.age_s).toBe(0);
    expect(result.freshness).toBe("fresh");
  });
});
