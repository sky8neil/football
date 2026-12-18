import { describe, expect, it, vi } from "vitest";
import { OpsDaemon } from "./main.js";
import { COLLECTOR_PARSER_VERSION, collectorLeagueMappingDigest } from "../collector/config.js";
import { loadProviderSources } from "../provider/sources.js";

const NOW = new Date("2026-12-18T12:00:00.000Z");

function makeProbeStore(overrides: Record<string, unknown> = {}) {
  return {
    releaseExpiredNodeBlocks: async () => [],
    listHealthAll: async (node: "B" | "C") => [{
      node,
      scope: "node",
      state: "healthy",
      failure_count: 0,
      healthy_since: NOW,
      blocked_until: null,
      trial_id: null,
      last_success: NOW,
      observed_at: NOW,
      seq: 1,
    }],
    updateProbeHealth: async () => ({ updated: true, current: null }),
    upsertProcess: async () => undefined,
    getKeyBindings: async () => [],
    createEventWithDeliveries: async () => undefined,
    resolveEvent: async () => undefined,
    ...overrides,
  };
}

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

  it("MA-R18 measures real batch duration and distinct probed node counts/statuses for ops_probe_summary", async () => {
    const expectedDigest = collectorLeagueMappingDigest(loadProviderSources({}));
    const okFetch = async (input: string | URL | Request) => {
      const url = String(input);
      const node = url.includes("collector-b") ? "B" : "C";
      if (url.endsWith("/readyz")) {
        return new Response(JSON.stringify({ ready: true, node, protocol: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        node,
        protocol: 1,
        league_mapping_digest: expectedDigest,
        parser_version: COLLECTOR_PARSER_VERSION,
        keys: [],
      }), { status: 200 });
    };

    // 1. 仅配置 B：count=1, status="complete", 实测耗时
    let monoTick = 1000;
    const monoB = vi.fn(() => {
      const val = monoTick;
      monoTick += 42;
      return val;
    });
    const logsB: Array<Record<string, unknown>> = [];
    const daemonB = new OpsDaemon({
      store: makeProbeStore() as never,
      env: { COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "tok-b" },
      log: (entry) => logsB.push(entry),
      now: () => NOW,
      monoNow: monoB,
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    await (daemonB as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW);
    const summaryB = logsB.filter((e) => e.event === "ops_probe_summary");
    expect(summaryB).toHaveLength(1);
    expect(summaryB[0]).toMatchObject({ level: "debug", event: "ops_probe_summary", count: 1, status: "complete" });
    expect(Number(summaryB[0]!.duration_ms)).toBeGreaterThan(0);

    // 2. 双节点全部成功 -> count=2, status="complete"
    const logsBoth: Array<Record<string, unknown>> = [];
    const daemonBoth = new OpsDaemon({
      store: makeProbeStore() as never,
      env: {
        COLLECTOR_B_URL: "https://collector-b.example",
        COLLECTOR_B_TOKEN: "tok-b",
        COLLECTOR_C_URL: "https://collector-c.example",
        COLLECTOR_C_TOKEN: "tok-c",
      },
      log: (entry) => logsBoth.push(entry),
      now: () => NOW,
      monoNow: () => (logsBoth.length === 0 ? 500 : 515),
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    await (daemonBoth as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW);
    expect(logsBoth.filter((e) => e.event === "ops_probe_summary")).toEqual([
      expect.objectContaining({ level: "debug", event: "ops_probe_summary", count: 2, status: "complete" }),
    ]);

    // 3. 一成功一失败 (超时/503) -> count=2, status="partial"
    const logsPartial: Array<Record<string, unknown>> = [];
    const daemonPartial = new OpsDaemon({
      store: makeProbeStore() as never,
      env: {
        COLLECTOR_B_URL: "https://collector-b.example",
        COLLECTOR_B_TOKEN: "tok-b",
        COLLECTOR_C_URL: "https://collector-c.example",
        COLLECTOR_C_TOKEN: "tok-c",
      },
      log: (entry) => logsPartial.push(entry),
      now: () => NOW,
      fetchImpl: (async (input: string | URL | Request) => {
        if (String(input).includes("collector-c")) {
          throw Object.assign(new Error("request aborted timeout"), { name: "AbortError" });
        }
        return okFetch(input);
      }) as unknown as typeof fetch,
    });
    await (daemonPartial as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW);
    expect(logsPartial.find((e) => e.event === "ops_probe_summary")).toMatchObject({
      level: "debug",
      event: "ops_probe_summary",
      count: 2,
      status: "partial",
    });

    // 4. 双节点均失败 -> count=2, status="failed"
    const logsFailed: Array<Record<string, unknown>> = [];
    const daemonFailed = new OpsDaemon({
      store: makeProbeStore() as never,
      env: {
        COLLECTOR_B_URL: "https://collector-b.example",
        COLLECTOR_B_TOKEN: "tok-b",
        COLLECTOR_C_URL: "https://collector-c.example",
        COLLECTOR_C_TOKEN: "tok-c",
      },
      log: (entry) => logsFailed.push(entry),
      now: () => NOW,
      fetchImpl: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch,
    });
    await (daemonFailed as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW);
    expect(logsFailed.find((e) => e.event === "ops_probe_summary")).toMatchObject({
      level: "debug",
      event: "ops_probe_summary",
      count: 2,
      status: "failed",
    });

    // 5. 全跳过 (无配置) -> count=0, status="skipped"
    const logsSkipped: Array<Record<string, unknown>> = [];
    const daemonSkipped = new OpsDaemon({
      store: makeProbeStore() as never,
      env: {},
      log: (entry) => logsSkipped.push(entry),
      now: () => NOW,
    });
    await (daemonSkipped as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW);
    expect(logsSkipped.find((e) => e.event === "ops_probe_summary")).toMatchObject({
      level: "debug",
      event: "ops_probe_summary",
      count: 0,
      status: "skipped",
    });

    // 6. 异常路径也必须输出一次摘要
    const logsThrow: Array<Record<string, unknown>> = [];
    const daemonThrow = new OpsDaemon({
      store: makeProbeStore({ listHealthAll: async () => { throw new Error("store failure"); } }) as never,
      env: { COLLECTOR_B_URL: "https://collector-b.example", COLLECTOR_B_TOKEN: "tok-b" },
      log: (entry) => logsThrow.push(entry),
      now: () => NOW,
    });
    await expect((daemonThrow as unknown as { probeNodes(at: Date): Promise<void> }).probeNodes(NOW)).rejects.toThrow("store failure");
    expect(logsThrow.filter((e) => e.event === "ops_probe_summary")).toHaveLength(1);
    expect(logsThrow.find((e) => e.event === "ops_probe_summary")).toMatchObject({
      level: "debug",
      event: "ops_probe_summary",
      count: 0,
      status: "skipped",
    });
  });
});
