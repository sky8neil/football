import { describe, expect, it } from "vitest";
import { resolveEffectiveExecution } from "./remote-client.js";

describe("resolveEffectiveExecution", () => {
  it("treats a missing call count as unknown and a positive count with none as started", () => {
    expect(resolveEffectiveExecution("none", null)).toBe("unknown");
    expect(resolveEffectiveExecution("none", 2)).toBe("started");
    expect(resolveEffectiveExecution("none", 0)).toBe("none");
    expect(resolveEffectiveExecution("unknown", 3)).toBe("unknown");
    expect(resolveEffectiveExecution("complete", 1)).toBe("complete");
  });
});
