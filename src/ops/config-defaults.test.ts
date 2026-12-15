import { describe, expect, it } from "vitest";
import { OPS_CONFIG_BOUNDS, OPS_CONFIG_DEFAULTS, validateOpsConfigPatch } from "./config-defaults.js";

describe("ops config defaults and bounds", () => {
  it("defaults match requirements", () => {
    expect(OPS_CONFIG_DEFAULTS).toMatchObject({
      connect_timeout_s: 3, probe_timeout_s: 3, probe_interval_s: 15,
      upstream_timeout_s: 8, attempt_timeout_s: 12, task_timeout_s: 25,
      wiki_attempt_timeout_s: 40, wiki_task_timeout_s: 45, stable_recovery_s: 300,
      freshness_t1_s: 90, freshness_t2_s: 180, freshness_t3_s: 300,
      probe_failures: 3, concurrency: 3,
    });
  });

  it("rejects unknown fields, non-integers, out-of-range and dependency violations", () => {
    expect(validateOpsConfigPatch({ unknown: 1 }).ok).toBe(false);
    expect(validateOpsConfigPatch({ connect_timeout_s: 2.5 }).ok).toBe(false);
    expect(validateOpsConfigPatch({ concurrency: 4 }).ok).toBe(false);
    expect(validateOpsConfigPatch({ probe_timeout_s: 15 }).ok).toBe(false);
    expect(validateOpsConfigPatch({ attempt_timeout_s: 9, task_timeout_s: 18 }).ok).toBe(false);
    expect(validateOpsConfigPatch({ wiki_attempt_timeout_s: 40, wiki_task_timeout_s: 42 }).ok).toBe(false);
    expect(validateOpsConfigPatch({ freshness_t1_s: 200, freshness_t2_s: 180 }).ok).toBe(false);
  });

  it("accepts valid patches including upper bounds", () => {
    const patch: Record<string, number> = {};
    for (const [key, [, max]] of Object.entries(OPS_CONFIG_BOUNDS)) patch[key] = max;
    // keep dependency constraints valid
    patch.probe_timeout_s = 5;
    patch.probe_interval_s = 30;
    patch.freshness_t1_s = 100;
    patch.freshness_t2_s = 200;
    patch.freshness_t3_s = 300;
    patch.connect_timeout_s = 5;
    patch.upstream_timeout_s = 10;
    patch.attempt_timeout_s = 20;
    patch.task_timeout_s = 45;
    patch.wiki_attempt_timeout_s = 40;
    patch.wiki_task_timeout_s = 50;
    expect(validateOpsConfigPatch(patch).ok).toBe(true);
  });
});
