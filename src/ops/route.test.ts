import { describe, expect, it } from "vitest";
import { OPS_CONFIG_DEFAULTS } from "./config-defaults.js";
import { applyProbeOutcome, canReassignUnknown, selectRouteNode, type NodeCandidate, type NodeHealth } from "./route.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");
function health(node: "B" | "C", state: NodeHealth["state"] = "healthy"): NodeHealth {
  return { node, state, failure_count: 0, healthy_since: NOW, blocked_until: null, trial_id: null, last_success: NOW, observed_at: NOW };
}
function candidate(node: "B" | "C", state: NodeHealth["state"] = "healthy", extra: Partial<NodeCandidate> = {}): NodeCandidate {
  return { node, health: health(node, state), ...extra };
}

describe("route selection", () => {
  it("prefers B in auto when both healthy, keeps active node when healthy", () => {
    const route = { active_node: "C" as const, mode: "auto" as const, epoch: 1, drill_state: null };
    expect(selectRouteNode({ route, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("C");
    expect(selectRouteNode({ route: { ...route, active_node: "B" }, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("B");
  });

  it("honors mode preference but never bypasses disable/isolate", () => {
    const route = { active_node: "B" as const, mode: "prefer_c" as const, epoch: 1, drill_state: null };
    expect(selectRouteNode({ route, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("C");
    const disabledC = candidate("C", "healthy", { disabled: true });
    expect(selectRouteNode({ route, nodes: [candidate("B"), disabledC], now: NOW }).node).toBe("B");
    const isolatedB = candidate("B", "isolated");
    expect(selectRouteNode({ route, nodes: [isolatedB, candidate("C")], now: NOW }).node).toBe("C");
    expect(selectRouteNode({ route, nodes: [isolatedB, candidate("C", "isolated")], now: NOW }).node).toBeNull();
  });

  it("applies manual disabled before preference and ignores expired drill", () => {
    const drill = { command_id: "c", actor: "a", prev_mode: "auto" as const, prev_node: "B" as const, prev_epoch: 1, drill_epoch: 2, started_at: "2026-12-15T11:55:00.000Z", until: "2026-12-15T12:05:00.000Z" };
    const route = { active_node: "B" as const, mode: "auto" as const, epoch: 2, drill_state: drill };
    expect(selectRouteNode({ route, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("C");
    const expired = { ...drill, until: "2026-12-15T11:59:00.000Z" };
    expect(selectRouteNode({ route: { ...route, drill_state: expired }, nodes: [candidate("B"), candidate("C")], now: NOW }).node).toBe("B");
  });

  it("probe failure: suspect then isolated after configured failures; recovery resets timer", () => {
    let h: NodeHealth = health("B");
    h = applyProbeOutcome({ health: h, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(h.state).toBe("suspect");
    h = applyProbeOutcome({ health: h, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    h = applyProbeOutcome({ health: h, success: false, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(h.state).toBe("isolated");
    const recovered = applyProbeOutcome({ health: { ...h, healthy_since: NOW }, success: true, now: NOW, config: OPS_CONFIG_DEFAULTS });
    expect(recovered.state).toBe("isolated");
    const later = new Date(NOW.getTime() + 300_000);
    let h2: NodeHealth = { ...recovered, healthy_since: NOW, consecutive_successes: 4 };
    h2 = applyProbeOutcome({ health: h2, success: true, now: later, config: OPS_CONFIG_DEFAULTS });
    expect(h2.state).toBe("healthy");
  });

  it("ranks healthy nodes ahead of isolated trials and keeps slow_mode on live/verify", () => {
    const route = { active_node: "B" as const, mode: "prefer_b" as const, epoch: 1, drill_state: null };
    const isolatedTrial = candidate("B", "isolated");
    isolatedTrial.health = { ...isolatedTrial.health, trial_id: "trial-1" };
    const healthyC = candidate("C");
    const mixed = selectRouteNode({ route, nodes: [isolatedTrial, healthyC], now: NOW, allow_trial: true });
    expect(mixed.node).toBe("C");
    expect(mixed.trial).toBe(false);
    const onlyTrial = selectRouteNode({ route, nodes: [isolatedTrial], now: NOW, allow_trial: true });
    expect(onlyTrial.node).toBe("B");
    expect(onlyTrial.trial).toBe(true);
    const slowB = candidate("B");
    slowB.health = { ...slowB.health, slow_mode: true, slow_trial_ok: true };
    expect(selectRouteNode({ route, nodes: [slowB, healthyC], now: NOW }).node).toBe("C");
    expect(selectRouteNode({ route, nodes: [slowB], now: NOW, job: "live" }).node).toBe("B");
    expect(selectRouteNode({ route, nodes: [slowB], now: NOW, job: "fixtures" }).node).toBeNull();
  });

  it("clears trial_id on probe failure and when recovery reaches healthy", () => {
    const failed = applyProbeOutcome({
      health: { ...health("B", "isolated"), trial_id: "trial-1" },
      success: false,
      now: NOW,
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(failed.trial_id).toBeNull();
    const stillIsolated = applyProbeOutcome({
      health: { ...health("B", "isolated"), trial_id: "trial-1", consecutive_successes: 0 },
      success: true,
      now: NOW,
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(stillIsolated.state).toBe("isolated");
    expect(stillIsolated.trial_id).toBe("trial-1");
    const recovered = applyProbeOutcome({
      health: { ...stillIsolated, consecutive_successes: 4, healthy_since: new Date(NOW.getTime() - 300_000) },
      success: true,
      now: NOW,
      config: OPS_CONFIG_DEFAULTS,
    });
    expect(recovered.state).toBe("healthy");
    expect(recovered.trial_id).toBeNull();
  });

  it("only live/verify unknown result can be reassigned with full window", () => {
    expect(canReassignUnknown("none", "fixtures", 12_000, 12_000)).toBe(true);
    expect(canReassignUnknown("none", "fixtures", 11_999, 12_000)).toBe(false);
    expect(canReassignUnknown("unknown", "live", 12_000, 12_000)).toBe(true);
    expect(canReassignUnknown("unknown", "verify", 12_000, 12_000)).toBe(true);
    expect(canReassignUnknown("unknown", "fixtures", 12_000, 12_000)).toBe(false);
  });
});
