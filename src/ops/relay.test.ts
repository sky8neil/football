import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayMonitor, createRelayServer, relayConfigFromEnv } from "./relay.js";

describe("RelayMonitor", () => {
  it("UL-05 keeps prior InvocationID until a probe completes in the new invocation, then persists INVOCATION_ID", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-inv-"));
    const stateFile = join(dir, "state.json");
    await writeFile(stateFile, JSON.stringify({
      observer: "B",
      last_event_id: null,
      consecutive_failures: 0,
      consecutive_successes: 5,
      first_failed_at: null,
      last_checked_at: "2026-12-18T08:59:50.000Z",
      stage: "monitoring",
      invocation_id: "inv-previous",
    }));

    const opts = relayConfigFromEnv({
      NODE_ID: "B",
      A_READY_TOKEN: "a-tok",
      RELAY_AUTH_TOKEN: "r-tok",
      RELAY_STATE_FILE: stateFile,
      INVOCATION_ID: "inv-new-123",
    });
    expect(opts.invocationId).toBe("inv-new-123");

    const monitor = new RelayMonitor({
      ...opts,
      fetchImpl: (async () => new Response(JSON.stringify({ node: "A", ready: true }), { status: 200 })) as unknown as typeof fetch,
      now: () => new Date("2026-12-18T09:00:00.000Z"),
    });
    await monitor.init();
    // Before first probe finishes, disk state still belongs to inv-previous (must not spoof current startup)
    const beforeProbe = JSON.parse(await readFile(stateFile, "utf8")) as { invocation_id?: string };
    expect(beforeProbe.invocation_id).toBe("inv-previous");

    await monitor.probeOnce();
    const afterProbe = JSON.parse(await readFile(stateFile, "utf8")) as { invocation_id?: string; stage: string; consecutive_successes: number };
    expect(afterProbe.invocation_id).toBe("inv-new-123");
    expect(afterProbe.stage).toBe("monitoring");
    expect(afterProbe.consecutive_successes).toBeGreaterThan(0);
  });

  it("C reports after 3 failures; recovery only after 3 successes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-test-"));
    let fail = true;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ node: "A", ready: true }), { status: fail ? 503 : 200 })) as unknown as typeof fetch;
    const sendEmail = vi.fn(async () => undefined);
    const sendTelegram = vi.fn(async () => undefined);
    const now = new Date("2026-12-15T12:00:00.000Z");
    const monitor = new RelayMonitor({
      node: "C",
      aReadyUrl: "https://api.example.com/internal/v1/business-ready",
      aReadyToken: "t",
      relayAuthToken: "r",
      stateFile: join(dir, "state.json"),
      fetchImpl,
      sendEmail,
      sendTelegram,
      now: () => now,
    });
    await monitor.init();
    expect((await monitor.probeOnce()).shouldReport).toBe(false);
    expect((await monitor.probeOnce()).shouldReport).toBe(false);
    const third = await monitor.probeOnce();
    expect(third.shouldReport).toBe(true);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    fail = false;
    await monitor.probeOnce();
    await monitor.probeOnce();
    expect(monitor.getState().stage).toBe("alerting");
    const recovered = await monitor.probeOnce();
    expect(recovered.recovered).toBe(true);
    expect(monitor.getState().stage).toBe("recovered");
  });

  it("notify endpoint rejects missing auth and invalid template, accepts valid telegram envelope", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-http-"));
    const sendTelegram = vi.fn(async () => undefined);
    const monitor = new RelayMonitor({
      node: "C",
      aReadyUrl: "https://api.example.com/internal/v1/business-ready",
      aReadyToken: "t",
      relayAuthToken: "r",
      stateFile: join(dir, "state.json"),
      sendTelegram,
    });
    const server = createRelayServer(monitor, "relay-secret");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const noAuth = await fetch(`http://127.0.0.1:${port}/internal/v1/notify`, { method: "POST", body: "{}" });
      expect(noAuth.status).toBe(401);
      const invalid = await fetch(`http://127.0.0.1:${port}/internal/v1/notify`, {
        method: "POST",
        headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ delivery_id: "00000000-0000-4000-8000-000000000001", template: "unknown", params: {}, expires_at: "2099-01-01T00:00:00.000Z" }),
      });
      expect(invalid.status).toBe(422);
      const valid = await fetch(`http://127.0.0.1:${port}/internal/v1/notify`, {
        method: "POST",
        headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ delivery_id: "00000000-0000-4000-8000-000000000001", template: "test_delivery", params: { channel: "telegram", at: "2026-12-15T12:00:00.000Z" }, expires_at: "2099-01-01T00:00:00.000Z" }),
      });
      expect(valid.status).toBe(200);
      expect(sendTelegram).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
