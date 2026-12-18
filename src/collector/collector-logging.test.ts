import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCollectorConfig } from "./config.js";
import { createCollectorServer } from "./http.js";
import { createServiceLogger } from "../shared/service-logging.js";
import { COLLECTOR_PROTOCOL_VERSION, validateCollectorEnvelope, type CollectorRequest } from "../shared/collector-contract.js";
import { RelayMonitor } from "../ops/relay.js";

const DIRS: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-collector-log-"));
  DIRS.push(dir);
  return dir;
}

function activeLines(dir: string): Array<Record<string, unknown>> {
  const files = readdirSync(dir).filter((name) => /^football-(?:collector|relay)_\d{8}T\d{9}Z_\d{6}\.log$/.test(name));
  const out: Array<Record<string, unknown>> = [];
  for (const file of files) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (line.trim().length > 0) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

const REQUEST_ID = "d646dbc6-c225-4600-b971-df621312be7b";
const ATTEMPT_ID = "e8df65ee-d966-4a56-a897-60926c975916";

function collectorEnv(): Record<string, string | undefined> {
  return {
    NODE_ID: "B",
    COLLECTOR_AUTH_TOKEN: "collector-secret-token",
    FOOTBALL_PROVIDER_SOURCES: "fd",
    FOOTBALL_SYNC_LEAGUES: "premier_league",
    FOOTBALL_SYNC_PROFILE: "test",
    FOOTBALL_PROVIDER_KEY_FD_1: "fd-secret-key",
  };
}

function request(overrides: Partial<CollectorRequest> = {}): CollectorRequest {
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: REQUEST_ID,
    attempt_id: ATTEMPT_ID,
    node: "B",
    provider: "fd",
    key_ref: "fd#1",
    cursor: null,
    budget_ms: 5000,
    max_calls: 5,
    job: "fixtures",
    query: {
      league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" },
      mode: "range",
      from: "2026-12-15",
      to: "2026-12-15",
    },
    ...overrides,
  };
}

function fixture(date: string) {
  return {
    id: 1,
    utcDate: `${date}T12:00:00.000Z`,
    status: "SCHEDULED",
    competition: { code: "PL", name: "Premier League" },
    season: { startDate: "2026-08-01" },
    matchday: 1,
    homeTeam: { id: 10, name: "Home" },
    awayTeam: { id: 20, name: "Away" },
    score: { duration: "REGULAR", fullTime: { home: null, away: null } },
  };
}

function fetchOk(): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), {
    status: 200,
    headers: { "content-type": "application/json", "x-ratelimit-limit": "10", "x-ratelimit-remaining": "9" },
  })) as unknown as typeof fetch;
}

afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("collector logging integration", () => {
  it("logs request summary in info mode and diagnostics in debug mode with shared fields", async () => {
    const debugDir = tempDir();
    const debugLogger = await createServiceLogger({
      service: "collector",
      dir: debugDir,
      node: "B",
      build: "build-log",
      env: { FOOTBALL_LOG_LEVEL: "debug" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const config = loadCollectorConfig(collectorEnv());
    const debugHandle = createCollectorServer(config, {
      fetchImpl: fetchOk(),
      now: () => new Date("2026-12-18T08:31:00.000Z"),
      log: debugLogger.log,
    });
    const first = await debugHandle.service.handle("/internal/v1/fixtures", request());
    expect(first.status).toBe(200);
    const cached = await debugHandle.service.handle("/internal/v1/fixtures", request());
    expect(cached.status).toBe(200);
    await debugLogger.flush();
    const debugLines = activeLines(debugDir);
    const events = debugLines.map((line) => line.event);
    expect(events).toContain("collector_route");
    expect(events).toContain("collector_request_phase");
    expect(events).toContain("provider_http_attempt");
    expect(events).toContain("collector_request");
    expect(events).toContain("collector_cache");
    const summary = debugLines.find((line) => line.event === "collector_request");
    expect(summary).toMatchObject({
      level: "info",
      service: "football-collector",
      node: "B",
      build: "build-log",
      request_id: REQUEST_ID,
      attempt_id: ATTEMPT_ID,
      source_id: "fd",
      elapsed_ms: expect.any(Number),
      status: 200,
      result: "ok",
    });
    expect(JSON.stringify(debugLines)).not.toContain("collector-secret-token");
    expect(JSON.stringify(debugLines)).not.toContain("fd-secret-key");

    const infoDir = tempDir();
    const infoLogger = await createServiceLogger({
      service: "collector",
      dir: infoDir,
      node: "B",
      build: "build-log",
      env: { FOOTBALL_LOG_LEVEL: "info" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const infoHandle = createCollectorServer(config, {
      fetchImpl: fetchOk(),
      now: () => new Date("2026-12-18T08:31:00.000Z"),
      log: infoLogger.log,
    });
    await infoHandle.service.handle("/internal/v1/fixtures", request());
    await infoLogger.flush();
    const infoEvents = activeLines(infoDir).map((line) => line.event);
    expect(infoEvents).toContain("collector_request");
    expect(infoEvents).not.toContain("collector_route");
    expect(infoEvents).not.toContain("provider_http_attempt");
    expect(infoEvents).not.toContain("collector_request_phase");

    await debugLogger.close();
    await infoLogger.close();
  });

  it("logs auth failures without tokens and keeps HTTP error summaries out of journal duplicates", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "build-log",
      env: { FOOTBALL_LOG_LEVEL: "debug" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const handle = createCollectorServer(loadCollectorConfig(collectorEnv()), { log: logger.log });
    await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", () => resolve()));
    const address = handle.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/readyz`, { headers: { Authorization: "Bearer wrong-token" } });
      expect(denied.status).toBe(403);
      const missing = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(missing.status).toBe(401);
    } finally {
      await handle.close();
    }
    await logger.flush();
    const lines = activeLines(dir);
    const authLines = lines.filter((line) => line.event === "collector_auth_failure");
    expect(authLines).toHaveLength(2);
    expect(authLines[0]).toMatchObject({
      level: "warn",
      service: "football-collector",
      error_code: expect.any(String),
      status: expect.any(Number),
    });
    expect(JSON.stringify(lines)).not.toContain("wrong-token");
    expect(JSON.stringify(lines)).not.toContain("collector-secret-token");
    expect(JSON.stringify(lines)).not.toContain("Authorization");
    await logger.close();
  });
});

describe("relay logging integration", () => {
  it("logs probe diagnostics only in debug mode and delivery results without notification content", async () => {
    const debugDir = tempDir();
    const debugLogger = await createServiceLogger({
      service: "relay",
      dir: debugDir,
      node: "C",
      build: "build-log",
      env: { FOOTBALL_LOG_LEVEL: "debug" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const sendTelegram = vi.fn(async () => undefined);
    const stateFile = join(tempDir(), "state.json");
    const monitor = new RelayMonitor({
      node: "C",
      aReadyUrl: "https://api.example.com/internal/v1/business-ready",
      aReadyToken: "a-ready-secret",
      relayAuthToken: "relay-auth-secret",
      stateFile,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ node: "A", ready: true }), { status: 200 })) as unknown as typeof fetch,
      sendTelegram,
      sendEmail: vi.fn(async () => undefined),
      log: debugLogger.log,
      now: () => new Date("2026-12-18T08:31:00.000Z"),
    });
    await monitor.init();
    expect((await monitor.probeOnce()).ok).toBe(true);
    const notify = await monitor.notify("telegram", {
      delivery_id: "00000000-0000-4000-8000-000000000001",
      template: "test_delivery",
      params: { channel: "telegram", at: "2026-12-18T08:31:00.000Z" },
      expires_at: "2099-01-01T00:00:00.000Z",
    });
    expect(notify.status).toBe(200);
    await (monitor as unknown as { deliver(text: string): Promise<void> }).deliver("SECRET_NOTIFICATION_BODY_123");
    await debugLogger.flush();
    const debugLines = activeLines(debugDir);
    const events = debugLines.map((line) => line.event);
    expect(events).toContain("relay_probe");
    expect(events).toContain("relay_notify");
    expect(events).toContain("relay_delivery");
    expect(JSON.stringify(debugLines)).not.toContain("SECRET_NOTIFICATION_BODY_123");
    expect(JSON.stringify(debugLines)).not.toContain("a-ready-secret");
    expect(JSON.stringify(debugLines)).not.toContain("relay-auth-secret");
    await debugLogger.close();

    const infoDir = tempDir();
    const infoLogger = await createServiceLogger({
      service: "relay",
      dir: infoDir,
      node: "C",
      build: "build-log",
      env: { FOOTBALL_LOG_LEVEL: "info" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    const infoMonitor = new RelayMonitor({
      node: "C",
      aReadyUrl: "https://api.example.com/internal/v1/business-ready",
      aReadyToken: "a-ready-secret",
      relayAuthToken: "relay-auth-secret",
      stateFile: join(tempDir(), "state.json"),
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ node: "A", ready: true }), { status: 200 })) as unknown as typeof fetch,
      log: infoLogger.log,
      now: () => new Date("2026-12-18T08:31:00.000Z"),
    });
    await infoMonitor.init();
    await infoMonitor.probeOnce();
    await infoLogger.flush();
    const infoEvents = activeLines(infoDir).map((line) => line.event);
    expect(infoEvents).not.toContain("relay_probe");
    await infoLogger.close();
  });

  it("T05 (B side) preserves valid request identity on BSD invalid query rejection, falls back safely on bad identity without leaking raw values, and records whitelisted invalid_fields / identity_fallback_fields", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "build-t05",
      env: { FOOTBALL_LOG_LEVEL: "info" },
      now: () => new Date("2026-12-18T12:00:00.000Z"),
    });
    const handle = createCollectorServer(loadCollectorConfig(collectorEnv()), {
      log: logger.log,
      now: () => new Date("2026-12-18T12:00:00.000Z"),
    });

    // 1. 合法 BSD + verify 身份、但 query.league.season_ref 为空 -> 不回退为 fd，响应 calls=0 且通过 A 信封校验
    const badCupReq = {
      protocol: 1,
      request_id: REQUEST_ID,
      attempt_id: ATTEMPT_ID,
      node: "B",
      provider: "bsd",
      key_ref: "bsd#1",
      cursor: null,
      budget_ms: 5000,
      max_calls: 2,
      job: "verify",
      query: {
        league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "" },
        mode: "season",
      },
    };
    const r1 = await handle.service.handle("/internal/v1/fixtures", badCupReq);
    expect(r1.status).toBe(400);
    expect(r1.response).toMatchObject({
      request_id: REQUEST_ID,
      attempt_id: ATTEMPT_ID,
      node: "B",
      provider: "bsd",
      ok: false,
      execution: "none",
      calls: 0,
      error: { code: "INVALID_REQUEST", stage: "request" },
    });
    expect(validateCollectorEnvelope(r1.response, {
      request_id: REQUEST_ID,
      attempt_id: ATTEMPT_ID,
      node: "B",
      provider: "bsd",
      max_calls: 2,
    }, 400)).toBe(true);

    // 2. 非法 provider、attempt_id 与未知敏感字段 -> 仅兜底非法身份，敏感值不落盘，日志只录白名单路径
    const badIdReq = {
      protocol: 1,
      request_id: REQUEST_ID,
      attempt_id: "not-a-uuid-secret-token",
      node: "B",
      provider: "rogue_provider_leak",
      key_ref: null,
      cursor: null,
      budget_ms: 5000,
      max_calls: 2,
      job: "verify",
      secret_extra_leak: "SHOULD_NOT_APPEAR",
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, season_id: "2026_2027", mode: "season" },
    };
    const r2 = await handle.service.handle("/internal/v1/fixtures", badIdReq);
    expect(r2.status).toBe(400);
    expect(r2.response).toMatchObject({
      request_id: REQUEST_ID,
      provider: "fd",
      execution: "none",
      calls: 0,
      error: { code: "INVALID_REQUEST", stage: "request" },
    });
    await logger.flush();
    await logger.close();

    const lines = activeLines(dir).filter((l) => l.event === "collector_request");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      provider: "bsd",
      job: "verify",
      calls: 0,
      invalid_fields: "query.league.season_ref",
    });
    expect(lines[0]).not.toHaveProperty("identity_fallback_fields");
    expect(lines[1]).toMatchObject({
      request_id: REQUEST_ID,
      provider: "fd",
      job: "verify",
      calls: 0,
      invalid_fields: "attempt_id,provider,unknown",
      identity_fallback_fields: "attempt_id,provider",
    });
    const rawLogs = JSON.stringify(lines);
    expect(rawLogs).not.toContain("rogue_provider_leak");
    expect(rawLogs).not.toContain("not-a-uuid-secret-token");
    expect(rawLogs).not.toContain("SHOULD_NOT_APPEAR");
    expect(rawLogs).not.toContain("secret_extra_leak");
  });
});
