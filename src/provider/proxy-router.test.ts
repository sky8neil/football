import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProxyRouter,
  createProxyRouter,
  loadProxyRouterConfig,
  redactProxySecrets,
} from "./proxy-router.js";

const B1_URL = "https://b1.example.com";
const B2_URL = "https://b2.example.com";
const PROXY_TOKEN = "proxy-secret-token-123456";
const BOT_TOKEN = "987654:ABCDEF-secret-bot-token";
const CHAT_ID = "-100123456";
const FALLBACK_URL = "https://tg-fallback.example.com";

const tempDirs: string[] = [];

function makeTempStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-proxy-test-"));
  tempDirs.push(dir);
  return join(dir, "nested", "proxy-router-state.json");
}

function healthzOk(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function healthzFail(status = 502): Response {
  return new Response(JSON.stringify({ ok: false }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadProxyRouterConfig", () => {
  it("defaults to direct mode with default state file path", () => {
    const config = loadProxyRouterConfig({});
    expect(config.enabled).toBe(false);
    expect(config.mode).toBe("direct");
    expect(config.primaryNode).toBeNull();
    expect(config.standbyNode).toBeNull();
    expect(config.stateFile).toMatch(/\.runtime\/proxy-router-state\.json$/);
    expect(config.heartbeatIntervalMs).toBe(60_000);
    expect(config.heartbeatTimeoutMs).toBe(5_000);
    expect(config.failoverThreshold).toBe(2);
    expect(config.failbackThreshold).toBe(10);
    expect(config.flapWindowMs).toBe(1_800_000);
    expect(config.flapAlertThreshold).toBe(3);
    expect(config.telegramAlertCooldownMs).toBe(900_000);
  });

  it("validates HTTPS URLs, token length, numeric ranges, primary node, and Telegram pairing", () => {
    expect(() => loadProxyRouterConfig({ FOOTBALL_PROXY_B1_URL: "http://b1.example.com" }))
      .toThrow(/https/i);
    expect(() => loadProxyRouterConfig({ FOOTBALL_PROXY_B1_URL: B1_URL }))
      .toThrow(/FOOTBALL_PROVIDER_PROXY_TOKEN/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: "short",
    })).toThrow(/at least 16/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_PROXY_PRIMARY_NODE: "b3",
    })).toThrow(/b1 or b2/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS: "1000",
    })).toThrow(/5000 and 300000/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_PROXY_HEARTBEAT_TIMEOUT_MS: "20000",
    })).toThrow(/1000 and 15000/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_PROXY_FAILOVER_THRESHOLD: "0",
    })).toThrow(/1 and 10/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_PROXY_FAILBACK_THRESHOLD: "61",
    })).toThrow(/1 and 60/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    })).toThrow(/together/);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_TELEGRAM_FALLBACK_URL: "http://insecure.example.com",
    })).toThrow(/https/i);
    expect(() => loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: B1_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
      FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS: "1000",
    })).toThrow(/60000 and 86400000/);
  });

  it("auto-assigns the sole configured node in single mode regardless of default primary b1", () => {
    const onlyB1 = loadProxyRouterConfig({
      FOOTBALL_PROXY_B1_URL: `${B1_URL}/`,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
    });
    expect(onlyB1.mode).toBe("single");
    expect(onlyB1.primaryNode).toBe("b1");
    expect(onlyB1.standbyNode).toBeNull();
    expect(onlyB1.nodes.b1?.url).toBe(B1_URL);

    const onlyB2 = loadProxyRouterConfig({
      FOOTBALL_PROXY_B2_URL: B2_URL,
      FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
    });
    expect(onlyB2.mode).toBe("single");
    expect(onlyB2.primaryNode).toBe("b2");
    expect(onlyB2.standbyNode).toBeNull();
  });
});

describe("ProxyRouter modes and state machine", () => {
  it("handles direct mode without proxy headers or timers", () => {
    const router = createProxyRouter({ env: {} });
    expect(router.isEnabled()).toBe(false);
    expect(router.proxyHeaders()).toEqual({});
    expect(router.resolveBaseUrl("fd")).toBe("https://api.football-data.org/v4");
    expect(router.resolveBaseUrl("bsd")).toBe("https://sports.bzzoiro.com/api/v2");
    expect(router.getStatusSnapshot()).toEqual({
      enabled: false,
      mode: "direct",
      primary_node: null,
      standby_node: null,
      active_node: null,
      checked_at: null,
      state_stale: false,
      stale_after_ms: null,
      nodes: {},
    });
  });

  it("single mode (B2 only): alerts on fault threshold, repeats after cooldown with duration, and sends recovery", async () => {
    let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
    const sentMessages: string[] = [];
    let b2Healthy = false;
    const stateFile = makeTempStateFile();

    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === `${B2_URL}/healthz`) {
        nowMs += 45;
        return b2Healthy ? healthzOk() : new Response("boom", { status: 503 });
      }
      if (target.includes("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        sentMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    const router = createProxyRouter({
      role: "writer",
      now: () => new Date(nowMs),
      fetchImpl: fetchImpl as typeof fetch,
      env: {
        FOOTBALL_ENVIRONMENT: "prod",
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: stateFile,
        FOOTBALL_PROXY_FAILOVER_THRESHOLD: "2",
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: CHAT_ID,
        FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS: "900000",
      },
    });

    // Before first probe -> unknown, unconfigured b1
    const initial = router.getStatusSnapshot(new Date(nowMs));
    expect(initial.primary_node).toBe("b2");
    expect(initial.active_node).toBe("b2");
    expect(initial.nodes.b1).toEqual({
      configured: false,
      status: null,
      is_active: false,
      latency_ms: null,
      consecutive_failures: 0,
      consecutive_successes: 0,
      last_checked_at: null,
      last_error: null,
    });
    expect(initial.nodes.b2?.status).toBe("unknown");

    // 1st failure -> degraded, no alert yet
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).nodes.b2?.status).toBe("degraded");
    expect(sentMessages).toHaveLength(0);

    // 2nd failure -> unhealthy, immediate fault alert
    nowMs += 60_000;
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).nodes.b2?.status).toBe("unhealthy");
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain("变化通知");
    expect(sentMessages[0]).toContain("Asia/Shanghai");
    expect(sentMessages[0]).not.toContain(PROXY_TOKEN);
    expect(sentMessages[0]).not.toContain(BOT_TOKEN);

    // Within cooldown -> no repeat alert
    nowMs += 600_000;
    await router.runHeartbeatCycle();
    expect(sentMessages).toHaveLength(1);

    // After cooldown -> ongoing reminder with elapsed duration
    nowMs += 300_000;
    await router.runHeartbeatCycle();
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[1]).toContain("持续故障提醒");
    expect(sentMessages[1]).toContain("已持续: 15m");

    // Recovery -> immediate alert regardless of cooldown
    nowMs += 60_000;
    b2Healthy = true;
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).nodes.b2?.status).toBe("healthy");
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[2]).toContain("恢复通知");
    expect(sentMessages[2]).toContain("已持续: 16m");

    // Verify atomic state file permissions 0600 and no secrets persisted
    const stats = statSync(stateFile);
    expect(stats.mode & 0o777).toBe(0o600);
    const persistedRaw = readFileSync(stateFile, "utf8");
    expect(persistedRaw).not.toContain(B2_URL);
    expect(persistedRaw).not.toContain(PROXY_TOKEN);
    expect(persistedRaw).not.toContain(BOT_TOKEN);
  });

  it("active_standby: 2-fail failover, 10-success failback, standby emergency failback, and preserves latency", async () => {
    let nowMs = Date.parse("2026-12-20T01:00:00.000Z");
    const nodeOk = { b1: true, b2: true };
    const nodeLatency = { b1: 120, b2: 80 };
    const alerts: string[] = [];
    const stateFile = makeTempStateFile();

    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === `${B1_URL}/healthz`) {
        nowMs += nodeLatency.b1;
        return nodeOk.b1 ? healthzOk() : healthzFail(502);
      }
      if (target === `${B2_URL}/healthz`) {
        return nodeOk.b2 ? healthzOk() : healthzFail(503);
      }
      if (target.includes("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
        alerts.push(body.text);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${target}`);
    });

    const router = createProxyRouter({
      role: "writer",
      now: () => new Date(nowMs),
      fetchImpl: fetchImpl as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: stateFile,
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: CHAT_ID,
      },
    });

    // Baseline healthy probe records b1 latency=120
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b1");
    expect(router.getStatusSnapshot(new Date(nowMs)).nodes.b1?.latency_ms).toBe(120);

    // 1 failure on b1 -> degraded, still active b1, preserves latency 120
    nodeOk.b1 = false;
    await router.runHeartbeatCycle();
    let snap = router.getStatusSnapshot(new Date(nowMs));
    expect(snap.active_node).toBe("b1");
    expect(snap.nodes.b1?.status).toBe("degraded");
    expect(snap.nodes.b1?.latency_ms).toBe(120);

    // 2nd failure on b1 -> unhealthy, failover to b2
    await router.runHeartbeatCycle();
    snap = router.getStatusSnapshot(new Date(nowMs));
    expect(snap.active_node).toBe("b2");
    expect(snap.nodes.b1?.status).toBe("unhealthy");
    expect(snap.nodes.b1?.latency_ms).toBe(120);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("主切备成功");

    // 9 successes on b1 -> still on b2
    nodeOk.b1 = true;
    for (let i = 0; i < 9; i += 1) {
      await router.runHeartbeatCycle();
    }
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b2");

    // 10th success -> failback to b1
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b1");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("备切回主成功");

    // Failover to b2 again, then fail b2 twice -> emergency failback to b1
    nodeOk.b1 = false;
    await router.runHeartbeatCycle();
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b2");
    nodeOk.b1 = true;
    nodeOk.b2 = false;
    await router.runHeartbeatCycle();
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b1");
    expect(alerts.some((msg) => msg.includes("备机故障应急回切"))).toBe(true);
  });

  it("alerts on standby-only fault, repeats after cooldown, and recovers without switching away from healthy primary", async () => {
    let nowMs = Date.parse("2026-12-20T02:00:00.000Z");
    const nodeOk = { b1: true, b2: false };
    const alerts: string[] = [];

    const router = createProxyRouter({
      role: "writer",
      now: () => new Date(nowMs),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target === `${B1_URL}/healthz`) return nodeOk.b1 ? healthzOk() : healthzFail();
        if (target === `${B2_URL}/healthz`) return nodeOk.b2 ? healthzOk() : healthzFail();
        if (target.includes("/sendMessage")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
          alerts.push(body.text);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        throw new Error(`unexpected ${target}`);
      }) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: CHAT_ID,
        FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS: "900000",
      },
    });

    await router.runHeartbeatCycle();
    expect(alerts).toHaveLength(0);
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b1");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("备机节点 B2 故障");

    nowMs += 900_000;
    await router.runHeartbeatCycle();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("备机节点 B2 持续故障");

    nowMs += 60_000;
    nodeOk.b2 = true;
    await router.runHeartbeatCycle();
    expect(alerts).toHaveLength(3);
    expect(alerts[2]).toContain("备机节点 B2 已恢复");
  });

  it("flap alert fires strictly on the 4th switch (> 3) within the flap window", async () => {
    let nowMs = Date.parse("2026-12-20T03:00:00.000Z");
    const nodeOk = { b1: true, b2: true };
    const alerts: string[] = [];

    const router = createProxyRouter({
      role: "writer",
      now: () => new Date(nowMs),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target === `${B1_URL}/healthz`) return nodeOk.b1 ? healthzOk() : healthzFail();
        if (target === `${B2_URL}/healthz`) return nodeOk.b2 ? healthzOk() : healthzFail();
        if (target.includes("/sendMessage")) {
          alerts.push(JSON.parse(String(init?.body ?? "{}")).text);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        throw new Error(`unexpected ${target}`);
      }) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_PROXY_FAILOVER_THRESHOLD: "1",
        FOOTBALL_PROXY_FAILBACK_THRESHOLD: "1",
        FOOTBALL_PROXY_FLAP_WINDOW_MS: "1800000",
        FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD: "3",
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: CHAT_ID,
      },
    });

    // Switch 1: b1 -> b2
    nodeOk.b1 = false;
    await router.runHeartbeatCycle();
    // Switch 2: b2 -> b1
    nodeOk.b1 = true;
    await router.runHeartbeatCycle();
    // Switch 3: b1 -> b2
    nodeOk.b1 = false;
    await router.runHeartbeatCycle();
    expect(alerts.filter((a) => a.includes("抖动告警"))).toHaveLength(0);

    // Switch 4: b2 -> b1 (strictly > 3 -> triggers flap alert)
    nodeOk.b1 = true;
    await router.runHeartbeatCycle();
    expect(alerts.filter((a) => a.includes("抖动告警"))).toHaveLength(1);
  });

  it("all down retains active, sets all_down_since, queues pending alert summary, and flushes on recovery", async () => {
    let nowMs = Date.parse("2026-12-20T04:00:00.000Z");
    const nodeOk = { b1: false, b2: false };
    const tgAttempts: Array<{ url: string; hasProxyToken: boolean; text: string }> = [];
    let tgAllowed = false;

    const stateFile = makeTempStateFile();
    const router = createProxyRouter({
      role: "writer",
      now: () => new Date(nowMs),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target === `${B1_URL}/healthz`) {
          if (nodeOk.b1) return healthzOk();
          throw new Error("network down");
        }
        if (target === `${B2_URL}/healthz`) return nodeOk.b2 ? healthzOk() : healthzFail(503);
        if (target.includes("/sendMessage")) {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
          tgAttempts.push({
            url: target,
            hasProxyToken: headers.has("X-Football-Proxy-Token"),
            text: body.text,
          });
          if (!tgAllowed) throw new Error("telegram unreachable");
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        throw new Error(`unexpected ${target}`);
      }) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: stateFile,
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: CHAT_ID,
        FOOTBALL_TELEGRAM_FALLBACK_URL: FALLBACK_URL,
      },
    });

    await router.runHeartbeatCycle();
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b1");

    // Verify channel order: fallback -> direct (neither B node healthy!)
    expect(tgAttempts.map((a) => a.url)).toEqual([
      `${FALLBACK_URL}/bot${BOT_TOKEN}/sendMessage`,
      `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    ]);
    // Never leak proxy token to fallback or direct Telegram
    expect(tgAttempts.every((a) => !a.hasProxyToken)).toBe(true);

    // Persisted all_down_since
    const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as { all_down_since: string | null };
    expect(persisted.all_down_since).toBe(new Date(nowMs).toISOString());

    // Recover b2 and allow Telegram -> switches to b2 immediately and flushes pending summary via b2
    nowMs += 120_000;
    nodeOk.b2 = true;
    tgAllowed = true;
    tgAttempts.length = 0;
    await router.runHeartbeatCycle();

    expect(router.getStatusSnapshot(new Date(nowMs)).active_node).toBe("b2");
    expect(tgAttempts[0]?.url).toBe(`${B2_URL}/tg/bot${BOT_TOKEN}/sendMessage`);
    expect(tgAttempts[0]?.hasProxyToken).toBe(true);
    expect(tgAttempts[0]?.text).toContain("待补发告警摘要");
    expect(tgAttempts[1]?.text).toContain("恢复通知");
  });

  it("Telegram channel order prefers active healthy B, then other healthy B, then fallback, then direct", async () => {
    const attempts: string[] = [];
    const router = createProxyRouter({
      role: "writer",
      fetchImpl: (async (url: string | URL | Request) => {
        const target = String(url);
        if (target === `${B1_URL}/healthz`) return healthzOk();
        if (target === `${B2_URL}/healthz`) return healthzFail(503);
        if (target.includes("/sendMessage")) {
          attempts.push(target);
          return new Response("nope", { status: 500 });
        }
        throw new Error(`unexpected ${target}`);
      }) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        FOOTBALL_TELEGRAM_CHAT_ID: CHAT_ID,
        FOOTBALL_TELEGRAM_FALLBACK_URL: FALLBACK_URL,
      },
    });

    await router.runHeartbeatCycle();
    await router.runHeartbeatCycle();
    expect(attempts).toEqual([
      `${B1_URL}/tg/bot${BOT_TOKEN}/sendMessage`,
      `${FALLBACK_URL}/bot${BOT_TOKEN}/sendMessage`,
      `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    ]);
  });

  it("reader caches state file by mtimeMs, falls back on corrupt JSON, and flags state_stale after 3 * interval", () => {
    const stateFile = makeTempStateFile();
    const baseMs = Date.parse("2026-12-20T05:00:00.000Z");
    const reader = createProxyRouter({
      role: "reader",
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: stateFile,
        FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS: "60000",
      },
    });

    // Missing file -> fallback primary with unknown, state_stale=false
    const fallbackSnap = reader.getStatusSnapshot(new Date(baseMs));
    expect(fallbackSnap.active_node).toBe("b1");
    expect(fallbackSnap.nodes.b1?.status).toBe("unknown");
    expect(fallbackSnap.state_stale).toBe(false);
    expect(fallbackSnap.stale_after_ms).toBe(180_000);

    // Corrupt file on first read -> still falls back safely
    const writer = createProxyRouter({
      role: "writer",
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROXY_B2_URL: B2_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: stateFile,
      },
    });
    expect(writer.isEnabled()).toBe(true);
    writeFileSync(stateFile, "{corrupt json", "utf8");
    expect(reader.getStatusSnapshot(new Date(baseMs)).active_node).toBe("b1");

    // Valid state written -> reader picks up b2 active
    const validState = {
      version: 1,
      mode: "active_standby",
      primary_node: "b1",
      standby_node: "b2",
      active_node: "b2",
      checked_at: new Date(baseMs).toISOString(),
      heartbeat_interval_ms: 60_000,
      all_down_since: null,
      switch_timestamps: [],
      nodes: {
        b1: { status: "unhealthy", latency_ms: 140, consecutive_failures: 2, consecutive_successes: 0, last_checked_at: new Date(baseMs).toISOString(), last_error: "HTTP 502" },
        b2: { status: "healthy", latency_ms: 88, consecutive_failures: 0, consecutive_successes: 2, last_checked_at: new Date(baseMs).toISOString(), last_error: null },
      },
    };
    writeFileSync(stateFile, JSON.stringify(validState), "utf8");
    chmodSync(stateFile, 0o600);
    const freshSnap = reader.getStatusSnapshot(new Date(baseMs + 180_000));
    expect(freshSnap.active_node).toBe("b2");
    expect(freshSnap.state_stale).toBe(false);

    // Stale when > 3 * heartbeat_interval_ms
    expect(reader.getStatusSnapshot(new Date(baseMs + 180_001)).state_stale).toBe(true);

    // Corrupt file later -> preserves cached b2!
    writeFileSync(stateFile, "not json anymore", "utf8");
    const cachedSnap = reader.getStatusSnapshot(new Date(baseMs + 180_001));
    expect(cachedSnap.active_node).toBe("b2");
    expect(cachedSnap.nodes.b2?.latency_ms).toBe(88);
  });

  it("prevents overlapping heartbeat runs and stop() clears interval and waits for in-flight probe", async () => {
    let resolveProbe!: (res: Response) => void;
    let probeCount = 0;
    const clearIntervalImpl = vi.fn();
    const router = createProxyRouter({
      role: "writer",
      setIntervalImpl: () => 42,
      clearIntervalImpl,
      fetchImpl: (async () => {
        probeCount += 1;
        return new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        });
      }) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
      },
    });

    router.startHeartbeat();
    await router.runHeartbeatCycle(); // reentry ignored
    expect(probeCount).toBe(1);

    let stopResolved = false;
    const stopPromise = router.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(clearIntervalImpl).toHaveBeenCalledWith(42);
    expect(stopResolved).toBe(false);

    resolveProbe(healthzOk());
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(router).toBeInstanceOf(ProxyRouter);
  });

  it("validates optional healthz node field (match succeeds, mismatch fails, missing remains compatible)", async () => {
    let payload: Record<string, unknown> = { ok: true, node: "b1" };
    const router = createProxyRouter({
      role: "writer",
      fetchImpl: (async () => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch,
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_PROXY_FAILOVER_THRESHOLD: "2",
      },
    });

    // node matches b1 -> healthy
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot().nodes.b1).toMatchObject({
      status: "healthy",
      consecutive_failures: 0,
      consecutive_successes: 1,
      last_error: null,
    });

    // missing node field -> compatible, still healthy
    payload = { ok: true };
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot().nodes.b1).toMatchObject({
      status: "healthy",
      consecutive_failures: 0,
      consecutive_successes: 2,
      last_error: null,
    });

    // node mismatch (b2 returned when probing b1) -> degraded on 1st failure
    payload = { ok: true, node: "b2" };
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot().nodes.b1).toMatchObject({
      status: "degraded",
      consecutive_failures: 1,
      consecutive_successes: 0,
    });
    expect(router.getStatusSnapshot().nodes.b1?.last_error).toContain("healthz node mismatch");

    // 2nd mismatch -> unhealthy
    await router.runHeartbeatCycle();
    expect(router.getStatusSnapshot().nodes.b1).toMatchObject({
      status: "unhealthy",
      consecutive_failures: 2,
      consecutive_successes: 0,
    });
    expect(router.getStatusSnapshot().nodes.b1?.last_error).toContain("healthz node mismatch");
  });

  it("redacts proxy token, bot token, /bot<TOKEN>/ URI, and auth headers", () => {
    const raw = `GET https://b1.example.com/tg/bot${BOT_TOKEN}/sendMessage X-Football-Proxy-Token: ${PROXY_TOKEN} Authorization: Bearer super-secret-key X-Apisports-Key: af-secret-999`;
    const clean = redactProxySecrets(raw, [PROXY_TOKEN, BOT_TOKEN, "super-secret-key", "af-secret-999"]);
    expect(clean).not.toContain(BOT_TOKEN);
    expect(clean).not.toContain(PROXY_TOKEN);
    expect(clean).not.toContain("super-secret-key");
    expect(clean).not.toContain("af-secret-999");
    expect(clean).toContain("/bot[REDACTED]/sendMessage");
    expect(clean).toContain("X-Apisports-Key=[REDACTED]");
  });

  it("resolves af base URL via proxy /af route and direct URL when disabled, collecting FOOTBALL_PROVIDER_KEY_AF", () => {
    const direct = new ProxyRouter({ env: {} });
    expect(direct.resolveBaseUrl("af")).toBe("https://v3.football.api-sports.io");

    const proxied = createProxyRouter({
      env: {
        FOOTBALL_PROXY_B1_URL: B1_URL,
        FOOTBALL_PROVIDER_PROXY_TOKEN: PROXY_TOKEN,
        FOOTBALL_PROXY_STATE_FILE: makeTempStateFile(),
        FOOTBALL_PROVIDER_KEY_AF: "af-live-secret-key",
      },
    });
    expect(proxied.resolveBaseUrl("af")).toBe(`${B1_URL}/af`);
    expect(redactProxySecrets("err af-live-secret-key", ["af-live-secret-key"])).toBe("err [REDACTED]");
  });
});
