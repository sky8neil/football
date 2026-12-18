import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatReleaseCheckReport, runCollectorReleaseCheck } from "./collector-release-check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const TEMP_DIRS = [];
afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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
    systemctlInvocationId: async () => "inv-current-001",
    fetchReady: async (url) => ({
      status: 200,
      body: url.includes("readyz") ? { ready: true, node: "B" } : { ready: true, node: "A" },
    }),
    tcpConnect: async () => true,
    readStateFile: async () => JSON.stringify({
      last_checked_at: "2026-12-18T08:59:50.000Z",
      stage: "monitoring",
      consecutive_failures: 0,
      consecutive_successes: 1,
      invocation_id: "inv-current-001",
    }),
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

  it("UL-05 fails when relay state is alerting, failing, recovering below threshold, missing fields, stale/wrong InvocationID, or HTTP times out", async () => {
    const scenarios = [
      ["alerting with 5 failures", { stage: "alerting", consecutive_failures: 5, consecutive_successes: 0, invocation_id: "inv-current-001" }],
      ["latest probe failed before alerting", { stage: "monitoring", consecutive_failures: 1, consecutive_successes: 0, invocation_id: "inv-current-001" }],
      ["recovering below 3 successes", { stage: "alerting", consecutive_failures: 0, consecutive_successes: 2, invocation_id: "inv-current-001" }],
      ["idle stage", { stage: "idle", consecutive_failures: 0, consecutive_successes: 1, invocation_id: "inv-current-001" }],
      ["leftover previous InvocationID after restart", { stage: "monitoring", consecutive_failures: 0, consecutive_successes: 4, invocation_id: "inv-previous-999" }],
      ["missing InvocationID in state", { stage: "monitoring", consecutive_failures: 0, consecutive_successes: 4 }],
      ["missing consecutive_failures/successes fields", { stage: "monitoring", invocation_id: "inv-current-001" }],
      ["zero consecutive_successes", { stage: "monitoring", consecutive_failures: 0, consecutive_successes: 0, invocation_id: "inv-current-001" }],
    ];
    for (const [label, stateObj] of scenarios) {
      const result = await runCollectorReleaseCheck(deps({
        readStateFile: async () => JSON.stringify({
          last_checked_at: "2026-12-18T08:59:50.000Z",
          ...stateObj,
        }),
      }));
      expect(result.ok, label).toBe(false);
      expect(result.checks.find((c) => c.name === "relay:reverse-probe-state")?.ok, label).toBe(false);
    }

    // Missing/unavailable systemd InvocationID must fail
    const noSysInv = await runCollectorReleaseCheck(deps({
      systemctlInvocationId: async () => null,
    }));
    expect(noSysInv.ok).toBe(false);
    expect(noSysInv.checks.find((c) => c.name === "relay:reverse-probe-state")?.ok).toBe(false);

    // Recovered with 3+ successes, 0 failures, matching InvocationID passes
    const recoveredOk = await runCollectorReleaseCheck(deps({
      readStateFile: async () => JSON.stringify({
        last_checked_at: "2026-12-18T08:59:55.000Z",
        stage: "recovered",
        consecutive_failures: 0,
        consecutive_successes: 3,
        invocation_id: "inv-current-001",
      }),
    }));
    expect(recoveredOk.ok).toBe(true);

    // 5s HTTP total timeout on both collector readyz and relay reverse-probe
    vi.useFakeTimers();
    try {
      const hangingPromise = runCollectorReleaseCheck(deps({
        fetchReady: async () => await new Promise(() => undefined),
      }));
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(5000);
      const timedOut = await hangingPromise;
      expect(timedOut.ok).toBe(false);
      expect(timedOut.checks.find((c) => c.name === "collector:readyz")?.ok).toBe(false);
      expect(timedOut.checks.find((c) => c.name === "relay:reverse-probe")?.ok).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("UL-02 executes release-check via symlinked current path, prints RESULT FAIL/non-zero when unhealthy, and rejects bad CLI args", () => {
    const base = mkdtempSync(join(tmpdir(), "football-ul02-link-"));
    TEMP_DIRS.push(base);
    const current = join(base, "current");
    symlinkSync(ROOT, current);

    const run = spawnSync(process.execPath, [join(current, "scripts/collector-release-check.mjs")], {
      env: { ...process.env, RELAY_STATE_FILE: join(base, "missing-state.json") },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("RESULT FAIL");

    const badArg = spawnSync(process.execPath, [join(current, "scripts/collector-release-check.mjs"), "--unknown"], {
      encoding: "utf8",
    });
    expect(badArg.status).toBe(1);
    expect(badArg.stderr).toContain("release_check_error");
  });
});
