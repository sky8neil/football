import { describe, expect, it } from "vitest";
import { renderNotifyText, retryDelayMs, validateNotifyEnvelope } from "./notify.js";

describe("notify templates", () => {
  it("validates envelope fields, template whitelist and expires_at", () => {
    const ok = validateNotifyEnvelope({
      delivery_id: "00000000-0000-4000-8000-000000000001",
      template: "node_isolated",
      params: { node: "B", reason: "probe", at: "2026-12-15T12:00:00.000Z" },
      expires_at: "2026-12-15T12:05:00.000Z",
    });
    expect(ok.ok).toBe(true);
    expect(validateNotifyEnvelope({ delivery_id: "bad", template: "node_isolated", params: {}, expires_at: "2026-12-15T12:05:00.000Z" }).ok).toBe(false);
    expect(validateNotifyEnvelope({ delivery_id: "00000000-0000-4000-8000-000000000001", template: "unknown", params: {}, expires_at: "2026-12-15T12:05:00.000Z" }).ok).toBe(false);
    expect(validateNotifyEnvelope({ delivery_id: "00000000-0000-4000-8000-000000000001", template: "node_isolated", params: { secret: "x" }, expires_at: "2026-12-15T12:05:00.000Z" }).ok).toBe(false);
    expect(validateNotifyEnvelope({ delivery_id: "00000000-0000-4000-8000-000000000001", template: "node_isolated", params: {}, expires_at: "2026-12-15 12:05" }).ok).toBe(false);
  });

  it("renders only template fields and uses documented retry schedule", () => {
    const text = renderNotifyText("node_isolated", { node: "B", reason: "probe", at: "t", ignored: "x" });
    expect(text).toContain("B");
    expect(text).not.toContain("ignored");
    expect([retryDelayMs(0), retryDelayMs(1), retryDelayMs(2), retryDelayMs(3)]).toEqual([0, 30_000, 120_000, 300_000]);
  });
});
