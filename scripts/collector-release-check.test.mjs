import { describe, expect, it } from "vitest";
import { formatReleaseCheckReport, runCollectorReleaseCheck } from "./collector-release-check.mjs";

const NOW = new Date("2026-12-18T09:00:00.000Z");

function baseEnv() {
  return {
    NODE_ID: "B",
    COLLECTOR_AUTH_TOKEN: "collector-token",
    COLLECTOR_HOST: "127.0.0.1",
    COLLECTOR_PORT: "8790",
    RELAY_NOTIFY_HOST: "127.0.0.1",
    RELAY_NOTIFY_PORT: "8791",
    A_READY_URL: "https://a.example.com/internal/v1/business-ready",
    A_READY_TOKEN: "a-token",
    RELAY_STATE_FILE: "/var/lib/football-relay/state.json",
    RELAY_INTERVAL_MS: "15000",
  };
}

function deps(overrides = {}) {
  return {
    env: baseEnv(),
    now: () => NOW,
    systemctlState: async (unit) => (unit.startsWith("football-") ? "active" : "inactive"),
    fetchReady: async (url) => ({
      status: 200,
      body: url.includes("readyz") ? { ready: true, node: "B" } : { ready: true, node: "A" },
    }),
    tcpConnect: async () => true,
    readStateFile: async () => JSON.stringify({ last_checked_at: "2026-12-18T08:59:50.000Z", stage: "monitoring" }),
    ...overrides,
  };
}

describe("collector release check", () => {
  it("passes only when both services, collector ready, relay listener and reverse probe are healthy", async () => {
    const result = await runCollectorReleaseCheck(deps());
    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.name)).toEqual([
      "systemd:football-collector.service",
      "systemd:football-relay.service",
      "collector:readyz",
      "relay:notify-listener",
      "relay:reverse-probe",
      "relay:reverse-probe-state",
    ]);
    expect(result.checks.every((check) => check.ok)).toBe(true);
  });

  it("returns failure with the specific service name when only one process is unhealthy", async () => {
    const result = await runCollectorReleaseCheck(deps({
      systemctlState: async (unit) => (unit === "football-collector.service" ? "inactive" : "active"),
      fetchReady: async (url) => ({
        status: url.includes("readyz") ? 503 : 200,
        body: url.includes("readyz") ? { ready: false, node: "B" } : { ready: true, node: "A" },
      }),
    }));
    expect(result.ok).toBe(false);
    const failed = result.checks.filter((check) => !check.ok);
    expect(failed.map((check) => check.service)).toEqual([
      "football-collector.service",
      "football-collector.service",
    ]);
    expect(result.checks.find((check) => check.name === "systemd:football-relay.service")?.ok).toBe(true);
    expect(result.checks.find((check) => check.name === "relay:notify-listener")?.ok).toBe(true);
    const report = formatReleaseCheckReport(result);
    expect(report).toContain("FAIL football-collector.service systemd:football-collector.service");
    expect(report).toContain("FAIL football-collector.service collector:readyz");
    expect(report).toContain("RESULT FAIL");
  });

  it("identifies relay failures for listener, reverse probe and stale state independently", async () => {
    const result = await runCollectorReleaseCheck(deps({
      tcpConnect: async () => false,
      fetchReady: async (url) => ({
        status: url.includes("readyz") ? 200 : 503,
        body: url.includes("readyz") ? { ready: true, node: "B" } : { ready: false, node: "A" },
      }),
      readStateFile: async () => JSON.stringify({ last_checked_at: "2026-12-18T07:00:00.000Z", stage: "idle" }),
    }));
    expect(result.ok).toBe(false);
    const relayFailures = result.checks.filter((check) => !check.ok && check.service === "football-relay.service");
    expect(relayFailures.map((check) => check.name)).toEqual([
      "relay:notify-listener",
      "relay:reverse-probe",
      "relay:reverse-probe-state",
    ]);
    expect(result.checks.filter((check) => check.service === "football-collector.service").every((check) => check.ok)).toBe(true);
  });

  it("fails closed when credentials or state files are missing", async () => {
    const result = await runCollectorReleaseCheck(deps({
      env: { ...baseEnv(), COLLECTOR_AUTH_TOKEN: "", A_READY_TOKEN: "" },
      readStateFile: async () => {
        throw new Error("ENOENT");
      },
    }));
    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.name === "collector:readyz")?.ok).toBe(false);
    expect(result.checks.find((check) => check.name === "relay:reverse-probe")?.ok).toBe(false);
    expect(result.checks.find((check) => check.name === "relay:reverse-probe-state")?.ok).toBe(false);
  });
});
