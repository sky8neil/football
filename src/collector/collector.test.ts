import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadCollectorConfig } from "./config.js";
import { CollectorService } from "./service.js";
import { COLLECTOR_PROTOCOL_VERSION, type CollectorRequest } from "../shared/collector-contract.js";

const REQUEST_ID = "d646dbc6-c225-4600-b971-df621312be7b";
const ATTEMPT_ID = "e8df65ee-d966-4a56-a897-60926c975916";

function env(): Record<string, string | undefined> {
  return {
    NODE_ID: "B",
    COLLECTOR_AUTH_TOKEN: "secret-token",
    FOOTBALL_PROVIDER_SOURCES: "fd",
    FOOTBALL_SYNC_LEAGUES: "premier_league",
    FOOTBALL_SYNC_PROFILE: "test",
    FOOTBALL_PROVIDER_KEY_FD_1: "real-key-1",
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

function bsdRequest(overrides: Partial<CollectorRequest> = {}): CollectorRequest {
  return request({
    provider: "bsd",
    key_ref: "bsd#1",
    job: "fixtures",
    query: {
      league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      mode: "range",
      from: "2026-12-15",
      to: "2026-12-15",
    },
    ...overrides,
  });
}

describe("CollectorService", () => {
  it("returns a validated 200 envelope, counts calls and filters search results", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), {
      status: 200,
      headers: { "content-type": "application/json", "x-ratelimit-limit": "10", "x-ratelimit-remaining": "9" },
    })) as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl, now: () => new Date("2026-12-15T10:00:00.000Z") });
    const result = await service.handle("/internal/v1/fixtures", request());
    expect(result.status).toBe(200);
    expect(result.response.ok).toBe(true);
    expect(result.response.complete).toBe(true);
    expect(result.response.calls).toBe(1);
    expect(result.response.rate_limit).toMatchObject({ limit: 10, remaining: 9 });
    expect(Array.isArray(result.response.data)).toBe(true);
  });

  it("returns 206 partial with opaque cursor when max_calls stops date splitting", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl });
    const first = await service.handle("/internal/v1/fixtures", request({
      max_calls: 1,
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(first.status).toBe(206);
    expect(first.response.complete).toBe(false);
    expect(first.response.execution).toBe("started");
    expect(first.response.next_cursor).toBeTruthy();
    const second = await service.handle("/internal/v1/fixtures", request({
      request_id: "d646dbc6-c225-4600-b971-df621312be7c",
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975917",
      cursor: first.response.next_cursor,
      max_calls: 1,
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(second.status).toBe(200);
    expect(second.response.complete).toBe(true);
    expect(second.response.next_cursor).toBeNull();
  });

  it("deduplicates same attempt_id and content, conflicts on different content", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), { status: 200 })) as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl });
    const first = await service.handle("/internal/v1/fixtures", request());
    const second = await service.handle("/internal/v1/fixtures", request());
    expect(second.response).toEqual(first.response);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const conflict = await service.handle("/internal/v1/fixtures", request({ max_calls: 4 }));
    expect(conflict.status).toBe(409);
    expect(conflict.response.error?.code).toBe("ATTEMPT_CONFLICT");
  });

  it("rejects invalid requests and key mismatches before any upstream call", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const service = new CollectorService(loadCollectorConfig(env()), { fetchImpl });
    const invalid = await service.handle("/internal/v1/fixtures", { bad: true });
    expect(invalid.status).toBe(400);
    expect(invalid.response.error?.code).toBe("INVALID_REQUEST");
    const mismatch = await service.handle("/internal/v1/fixtures", request({ key_ref: "fd#2" }));
    expect(mismatch.status).toBe(503);
    expect(mismatch.response.error?.code).toBe("COLLECTOR_CONFIG_ERROR");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("MR-01 BSD 上游 429 映射 HTTP 502/P_RATE_LIMIT 并带同一绝对重置时间", async () => {
    const start = new Date("2026-12-17T08:00:00.000Z");
    const service = new CollectorService(loadCollectorConfig({
      NODE_ID: "B",
      COLLECTOR_AUTH_TOKEN: "secret-token",
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "real-bsd-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
    }), {
      now: () => start,
      fetchImpl: (async () => new Response(JSON.stringify({}), {
        status: 429,
        headers: { "content-type": "application/json", RateLimit: "30;r=0;t=120" },
      })) as unknown as typeof fetch,
    });
    const result = await service.handle("/internal/v1/fixtures", bsdRequest());
    expect(result.status).toBe(502);
    expect(result.response).toMatchObject({
      ok: false,
      error: { code: "P_RATE_LIMIT", upstream_status: 429, retry_after_ms: 120_000 },
      rate_limit: {
        remaining: 0,
        reset_at: new Date(start.getTime() + 120_000).toISOString(),
      },
    });
  });

  it("MR-01 Collector 处理耗时 2 秒时 t=10 返回剩余 8000ms 且 tracker 仍指向 T+10s", async () => {
    const start = new Date("2026-12-17T08:00:00.000Z");
    let nowMs = start.getTime();
    const service = new CollectorService(loadCollectorConfig({
      NODE_ID: "B",
      COLLECTOR_AUTH_TOKEN: "secret-token",
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "real-bsd-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
    }), {
      now: () => new Date(nowMs),
      fetchImpl: (async () => {
        const base = new Response(JSON.stringify({}), {
          status: 429,
          headers: { "content-type": "application/json", RateLimit: "30;r=0;t=10" },
        });
        const originalText = base.text.bind(base);
        (base as unknown as { text: () => Promise<string> }).text = async () => {
          nowMs += 2_000;
          return originalText();
        };
        return base;
      }) as unknown as typeof fetch,
    });
    const result = await service.handle("/internal/v1/fixtures", bsdRequest());
    expect(result.status).toBe(502);
    expect(result.response).toMatchObject({
      error: { code: "P_RATE_LIMIT", upstream_status: 429, retry_after_ms: 8_000 },
      rate_limit: {
        remaining: 0,
        reset_at: new Date(start.getTime() + 10_000).toISOString(),
      },
    });
  });

  it("reports readyz and status without leaking raw keys", () => {
    const service = new CollectorService(loadCollectorConfig(env()));
    const ready = service.readyz();
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ node: "B", protocol: 1, ready: true });
    const status = JSON.stringify(service.status());
    expect(status).not.toContain("real-key-1");
    expect(service.status().keys[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("[R4-15] status 暴露稳定的 instance_id 与 boot_id；watchdog 启动宽限按 boot_id 固化且不随定时器重置", async () => {
    const first = new CollectorService(loadCollectorConfig(env()));
    const snap1 = first.status();
    const snap2 = first.status();
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    expect(snap1.instance_id).toMatch(uuidRe);
    expect(snap1.boot_id).toMatch(uuidRe);
    expect(snap2.instance_id).toBe(snap1.instance_id);
    expect(snap2.boot_id).toBe(snap1.boot_id);

    const restarted = new CollectorService(loadCollectorConfig(env()));
    expect(restarted.status().instance_id).not.toBe(snap1.instance_id);
    expect(restarted.status().boot_id).toBe(snap1.boot_id);

    // @ts-expect-error ESM script module lacks .d.ts declarations
    const watchdogMod = await import("../../scripts/ops-watchdog.mjs") as unknown as {
      expectedProcessRoles(env?: Record<string, string | undefined>): Array<{ node: string; role: string }>;
      resolveBootAtMs(env?: Record<string, string | undefined>, nowMs?: number, opts?: { uptimeSeconds?: number; bootId?: string }): Promise<number>;
    };
    const rolesDefault = watchdogMod.expectedProcessRoles({ FOOTBALL_PERIODIC_ENABLED: "true", FOOTBALL_WATCHDOG_COLLECTOR_NODES: "B,C" });
    expect(rolesDefault).toEqual(expect.arrayContaining([
      { node: "A", role: "periodic" },
      { node: "B", role: "collector" },
      { node: "C", role: "collector" },
    ]));
    const rolesOnlyB = watchdogMod.expectedProcessRoles({ COLLECTOR_B_URL: "https://b.example" });
    expect(rolesOnlyB.filter((r) => r.role === "collector")).toEqual([{ node: "B", role: "collector" }]);

    const dir = mkdtempSync(join(tmpdir(), "watchdog-boot-"));
    try {
      const bootFile = join(dir, "boot.json");
      const t1 = Date.parse("2026-12-15T12:00:00.000Z");
      const boot1 = await watchdogMod.resolveBootAtMs({ FOOTBALL_WATCHDOG_BOOT_FILE: bootFile }, t1, { uptimeSeconds: 10, bootId: "boot-1" });
      const boot2 = await watchdogMod.resolveBootAtMs({ FOOTBALL_WATCHDOG_BOOT_FILE: bootFile }, t1 + 150_000, { uptimeSeconds: 5, bootId: "boot-1" });
      expect(boot2).toBe(boot1);
      expect(t1 + 150_000 - boot2).toBeGreaterThanOrEqual(120_000);

      const bootNewHost = await watchdogMod.resolveBootAtMs({ FOOTBALL_WATCHDOG_BOOT_FILE: bootFile }, t1 + 200_000, { uptimeSeconds: 5, bootId: "boot-2" });
      expect(bootNewHost).toBe(t1 + 195_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("T04 executes BSD cup/CSL full season and explicit date range with exact UTC bounds and legacy compat without guessing", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const bsdEnv = {
      NODE_ID: "B",
      COLLECTOR_AUTH_TOKEN: "secret-token",
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_SYNC_LEAGUES: "fa_cup,chinese_super_league",
      FOOTBALL_SYNC_PROFILE: "test",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key-1",
    };
    const service = new CollectorService(loadCollectorConfig(bsdEnv), {
      fetchImpl,
      now: () => new Date("2026-12-18T12:00:00.000Z"),
    });

    // 1. 新协议 FA Cup 2026_2027 全季 -> 2026-07-01..2027-06-30
    const resNew = await service.handle("/internal/v1/fixtures", bsdRequest({
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, season_id: "2026_2027", mode: "season" },
    }));
    expect(resNew.status).toBe(200);
    expect(requestedUrls.some((u) => u.includes("date_from=2026-07-01") && u.includes("date_to=2027-06-30"))).toBe(true);

    // 2. 旧 A 兼容 FA Cup season_ref=2025 无 season_id -> 2025-07-01..2026-06-30
    requestedUrls.length = 0;
    const resLegacyCup = await service.handle("/internal/v1/fixtures", bsdRequest({
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975921",
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2025" }, mode: "season" },
    }));
    expect(resLegacyCup.status).toBe(200);
    expect(requestedUrls.some((u) => u.includes("date_from=2025-07-01") && u.includes("date_to=2026-06-30"))).toBe(true);

    // 3. 中超自然年 2026 无 season_id -> 2026-01-01..2026-12-31
    requestedUrls.length = 0;
    const resCsl = await service.handle("/internal/v1/fixtures", bsdRequest({
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975922",
      query: { league: { league_id: "chinese_super_league", source_league_ref: "52", season_ref: "2026" }, mode: "season" },
    }));
    expect(resCsl.status).toBe(200);
    expect(requestedUrls.some((u) => u.includes("date_from=2026-01-01") && u.includes("date_to=2026-12-31"))).toBe(true);

    // 4. 显式 range (6/30..7/01) 不扩展为整季
    requestedUrls.length = 0;
    const resRange = await service.handle("/internal/v1/fixtures", bsdRequest({
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975923",
      query: {
        league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" },
        season_id: "2026_2027",
        mode: "range",
        from: "2026-06-30",
        to: "2026-07-01",
      },
    }));
    expect(resRange.status).toBe(200);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain("date_from=2026-06-30&date_to=2026-06-30");
    expect(requestedUrls[1]).toContain("date_from=2026-07-01&date_to=2026-07-01");

    // 5. 非法显式值 2026_2028 返回 400 INVALID_REQUEST 且不调用上游
    requestedUrls.length = 0;
    const resBad = await service.handle("/internal/v1/fixtures", bsdRequest({
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975924",
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, season_id: "2026_2028", mode: "season" },
    }));
    expect(resBad.status).toBe(400);
    expect(resBad.response).toMatchObject({ ok: false, execution: "none", calls: 0, error: { code: "INVALID_REQUEST", stage: "request" } });
    expect(requestedUrls).toHaveLength(0);
  });

  it("range 模式首日超时返回 504 COLLECTOR_TIMEOUT 而非零进度的 206 partial", async () => {
    const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => {
        reject(signal.reason ?? new Error("aborted"));
      }, { once: true });
    })) as unknown as typeof fetch;

    const baseConfig = loadCollectorConfig(env());
    const service = new CollectorService(
      { ...baseConfig, upstreamTimeoutMs: 25 },
      { fetchImpl },
    );
    const res = await service.handle("/internal/v1/fixtures", request({
      budget_ms: 2000,
      max_calls: 3,
      query: {
        league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" },
        mode: "range",
        from: "2026-12-15",
        to: "2026-12-17",
      },
    }));

    expect(res.status).toBe(504);
    expect(res.response).toMatchObject({
      ok: false,
      complete: false,
      next_cursor: null,
      error: { code: "COLLECTOR_TIMEOUT", stage: "budget" },
    });
    expect(res.response.calls).toBeGreaterThanOrEqual(1);
  });

  it("R6-02 剩余预算不足 1250ms 时首日零调用返回 504 none/0，后续日返回 206 partial", async () => {
    let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
    const fetchImpl = vi.fn(async () => {
      nowMs += 400;
      return new Response(JSON.stringify({ matches: [fixture("2026-12-15")] }), { status: 200 });
    }) as unknown as typeof fetch;
    const logs: Array<Record<string, unknown>> = [];
    const service = new CollectorService(loadCollectorConfig(env()), {
      fetchImpl,
      now: () => new Date(nowMs),
      log: (entry) => logs.push(entry),
    });

    // 首日剩余 1000ms < 1250ms -> 零外呼 504
    const firstDayShort = await service.handle("/internal/v1/fixtures", request({
      budget_ms: 1000,
      max_calls: 3,
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(firstDayShort.status).toBe(504);
    expect(firstDayShort.response).toMatchObject({ ok: false, execution: "none", calls: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(0);

    // 预算 1500ms：第 1 日耗时 400ms 后剩余 1100ms < 1250ms -> 在发起第 2 日前收页返回 206 partial
    const partialRes = await service.handle("/internal/v1/fixtures", request({
      request_id: "d646dbc6-c225-4600-b971-df621312be7c",
      attempt_id: "e8df65ee-d966-4a56-a897-60926c975925",
      budget_ms: 1500,
      max_calls: 3,
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(partialRes.status).toBe(206);
    expect(partialRes.response).toMatchObject({ ok: true, complete: false, execution: "started", calls: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(logs.some((e) => e.event === "collector_request" && e.partial_reason === "budget_remaining_low")).toBe(true);
    expect(logs.some((e) => e.event === "provider_http_attempt" && e.request_id === "d646dbc6-c225-4600-b971-df621312be7c" && e.job === "fixtures")).toBe(true);
  });

  it("16.8 emits exactly one collector_request per attempt_id for CURSOR_INVALID and pre-execute 422, and logs remaining_budget_ms + abort_source", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    }) as unknown as typeof fetch;

    const service = new CollectorService(
      { ...loadCollectorConfig(env()), upstreamTimeoutMs: 5000 },
      { fetchImpl, log: (entry) => logs.push(entry) },
    );

    const pre422AttemptId = "11111111-1111-4111-8111-111111111111";
    const pre422Res = await service.handle("/internal/v1/fixtures", request({
      attempt_id: pre422AttemptId,
      provider: "bsd",
      key_ref: "bsd#1",
    }));
    expect(pre422Res.status).toBe(422);
    expect(logs.filter((e) => e.event === "collector_request" && e.attempt_id === pre422AttemptId)).toHaveLength(1);
    expect(logs.some((e) => e.event === "collector_request_phase" && e.attempt_id === pre422AttemptId)).toBe(false);

    const badCursorAttemptId = "22222222-2222-4222-8222-222222222222";
    const badCursorRes = await service.handle("/internal/v1/fixtures", request({
      attempt_id: badCursorAttemptId,
      cursor: "not-a-valid-cursor!!!",
      query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-16" },
    }));
    expect(badCursorRes.status).toBe(409);
    expect(badCursorRes.response.error?.code).toBe("CURSOR_INVALID");
    expect(logs.filter((e) => e.event === "collector_request" && e.attempt_id === badCursorAttemptId)).toHaveLength(1);

    const abortAttemptId = "33333333-3333-4333-8333-333333333333";
    const outerController = new AbortController();
    setTimeout(() => outerController.abort(), 15);
    await service.handle(
      "/internal/v1/fixtures",
      request({
        attempt_id: abortAttemptId,
        budget_ms: 5000,
        max_calls: 2,
        query: { league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" },
      }),
      { signal: outerController.signal },
    );
    const httpAttempt = logs.find((e) => e.event === "provider_http_attempt" && e.attempt_id === abortAttemptId);
    expect(httpAttempt?.abort_source).toBe("external_abort");
    expect(typeof httpAttempt?.remaining_budget_ms).toBe("number");
  });
});
