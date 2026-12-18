import { describe, expect, it } from "vitest";
import { OpsDaemon } from "./main.js";

describe("ops daemon instance identity", () => {
  it("uses systemd INVOCATION_ID as heartbeat instance_id and keeps generated fallback", () => {
    const withInvocation = new OpsDaemon({
      store: {} as never,
      env: { INVOCATION_ID: "inv-ops-123" },
    });
    expect(withInvocation.instanceId).toBe("inv-ops-123");
    const fallback = new OpsDaemon({
      store: {} as never,
      env: {},
    });
    expect(fallback.instanceId).not.toBe("inv-ops-123");
    expect(fallback.instanceId.length).toBeGreaterThan(10);
  });
});
