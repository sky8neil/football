import { describe, expect, it } from "vitest";
import { AdminOpsService } from "./admin-ops.js";

function fakeStore() {
  const commands = new Map<string, Record<string, unknown>>();
  return {
    commands,
    async getLatestConfig() { return { version: 1, body: { connect_timeout_s: 3, probe_timeout_s: 3, probe_interval_s: 15, upstream_timeout_s: 8, attempt_timeout_s: 12, task_timeout_s: 25, wiki_attempt_timeout_s: 40, wiki_task_timeout_s: 45, stable_recovery_s: 300, freshness_t1_s: 90, freshness_t2_s: 180, freshness_t3_s: 300, probe_failures: 3, concurrency: 3 }, actor: "a", reason: "r", created_at: new Date() }; },
    async getRoute() { return { config_version: 1, epoch: 1, active_node: "B", mode: "auto", switched_at: new Date(), lease_owner: null, lease_until: null, drill_state: null }; },
    async getHealth() { return []; },
    async getConfigVersion(v: number) { return v === 1 ? { version: 1, body: {}, actor: "a", reason: "r", created_at: new Date() } : null; },
    async insertCommand(input: { command_id: string; actor: string; payload_hash: string; action: string; reason: string; before: Record<string, unknown> | null }) {
      const prev = commands.get(input.command_id);
      if (prev) return { conflict: prev.actor !== input.actor || prev.payload_hash !== input.payload_hash, row: prev };
      const row = { ...input, after: null, status: "pending", created_at: new Date(), finished_at: null };
      commands.set(input.command_id, row);
      return { conflict: false, row };
    },
    async getCommand(id: string) { return commands.get(id) ?? null; },
    async listHistory() { return []; },
    async getStatusRaw() { return { route: await this.getRoute(), health: [], processes: [], backups: [], events: [], deliveries: [], config: await this.getLatestConfig(), latestStaleLive: 0 }; },
    async getKeyBindings() { return []; },
  };
}

const CMD = "00000000-0000-4000-8000-000000000001";

describe("AdminOpsService", () => {
  it("accepts documented command body, rejects unknown fields and config version conflicts", async () => {
    const store = fakeStore();
    const service = new AdminOpsService(store as never, { now: () => new Date("2026-12-15T12:00:00.000Z") });
    const ok = await service.submitCommand({ command_id: CMD, expected_version: 1, action: "set_mode", params: { mode: "prefer_c" }, reason: "切换", confirmed: true }, "admin");
    expect(ok.status).toBe("pending");
    await expect(service.submitCommand({ command_id: CMD, expected_version: 1, action: "set_mode", params: { mode: "auto" }, reason: "切换", confirmed: true }, "admin")).rejects.toMatchObject({ code: "COMMAND_CONFLICT" });
    await expect(service.submitCommand({ command_id: CMD, expected_version: 2, action: "set_mode", params: { mode: "auto" }, reason: "切换", confirmed: true }, "admin")).rejects.toMatchObject({ code: "CONFIG_VERSION_CONFLICT" });
    await expect(service.submitCommand({ command_id: CMD, expected_version: 1, action: "set_mode", params: { mode: "auto", extra: 1 }, reason: "切换", confirmed: true }, "admin")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(service.submitCommand({ command_id: CMD, expected_version: 1, action: "set_mode", params: { mode: "auto" }, reason: "切换", confirmed: false }, "admin")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("validates disabled until range, confirm_kickoff future time and patch_config bounds", () => {
    const service = new AdminOpsService(fakeStore() as never, { now: () => new Date("2026-12-15T12:00:00.000Z") });
    const base = { command_id: CMD, expected_version: 1, reason: "测试", confirmed: true };
    expect(() => service.validateCommandBody({ ...base, action: "set_node", params: { target: "B", enabled: false } })).toThrow();
    expect(() => service.validateCommandBody({ ...base, action: "set_node", params: { target: "B", enabled: false, until: "2026-12-15T12:00:30.000Z" } })).toThrow();
    expect(() => service.validateCommandBody({ ...base, action: "confirm_kickoff", params: { match_id: "00000000-0000-4000-8000-000000000002", actual_utc: "2026-12-15T12:01:00.000Z", timezone: "UTC", evidence_source: "s", evidence_ref: "r", expected_evidence_version: 0 } })).toThrow();
    expect(() => service.validateCommandBody({ ...base, action: "patch_config", params: { config: { concurrency: 9 } } })).not.toThrow();
  });
});
