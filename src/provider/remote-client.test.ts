import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { CollectorService } from "../collector/service.js";
import { loadCollectorConfig } from "../collector/config.js";
import { CollectorLedger, type CollectorTaskHandle } from "./collector-ledger.js";
import type { PostgresQueryFn } from "../infrastructure/postgres-schema.js";
import { buildCollectorRequest, ProviderErrorFromTransport, RemoteAdapter, RemoteCollectorClient, searchTeamViaCollector } from "./remote-client.js";
import { LocalRouteSelector } from "../ops/route-selector.js";
import type { OpsStore } from "../ops/store.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import { ProviderStatePersistenceError } from "./key-pool.js";
import { ProviderBudgetDeferredError } from "./budget.js";
import { ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "./http.js";
import { SyncJobType } from "../domain/enums.js";
import { COLLECTOR_PROTOCOL_VERSION, isUuidV4, validateCollectorEnvelope, type CollectorRequest, type CollectorResponse } from "../shared/collector-contract.js";

function responseFor(req: CollectorRequest, overrides: Partial<CollectorResponse> = {}): CollectorResponse {
  return {
    protocol: 1,
    request_id: req.request_id,
    attempt_id: req.attempt_id,
    node: req.node,
    provider: req.provider,
    ok: true,
    execution: "complete",
    calls: 1,
    observed_at: "2026-12-15T10:00:00.000Z",
    elapsed_ms: 100,
    upstream_ms: 90,
    complete: true,
    data: [],
    error: null,
    next_cursor: null,
    rate_limit: null,
    cache_status: "fresh",
    ...overrides,
  };
}

describe("RemoteCollectorClient", () => {
  it("sends authenticated envelope and accepts exact complete response", async () => {
    let sent: CollectorRequest | null = null;
    let auth = "";
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
      sent = parsed;
      return new Response(JSON.stringify(responseFor(parsed, { data: [] })), { status: 200 });
    });
    const fetchImpl = fetchMock as unknown as typeof fetch;
    const client = new RemoteCollectorClient({ nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }], fetchImpl, now: () => new Date("2026-12-15T10:00:00.000Z") });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "live", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
    const res = await client.collect("B", "/internal/v1/live", req);
    expect(res.ok).toBe(true);
    expect(auth).toBe("Bearer tok");
    expect((sent as CollectorRequest | null)?.request_id).toBe(req.request_id);
  });

  it("rejects mismatched identity, incomplete results and invalid envelope", async () => {
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const clientWith = (body: unknown, status = 200) => new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
    });
    await expect(clientWith(responseFor(req, { request_id: "d646dbc6-c225-4600-b971-df621312be7c" })).collect("B", "/internal/v1/fixtures", req)).rejects.toThrow(/N_INVALID_ENVELOPE/);
    await expect(clientWith(responseFor(req, { complete: false, execution: "started", next_cursor: "x" })).collect("B", "/internal/v1/fixtures", req)).rejects.toThrow();
    await expect(clientWith({ nope: true }).collect("B", "/internal/v1/fixtures", req)).rejects.toThrow(/invalid envelope/);
  });

  it("RemoteAdapter maps league calls and propagates remote result callback", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(req, { data: [] })), { status: 200 });
    });
    const fetchImpl = fetchMock as unknown as typeof fetch;
    const client = new RemoteCollectorClient({ nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }], fetchImpl });
    const adapter = new RemoteAdapter(client, { source_id: "fd", provider: "football_data", key_refs: ["fd#1"] });
    const seen: Array<number | null> = [];
    const before = vi.fn(async () => undefined);
    const rows = await adapter.fetchFixturesByDateRange({ league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, "2026-12-15", "2026-12-15", {
      jobType: "live_match" as never,
      serverNow: new Date(),
      beforeRequest: before,
      onRemoteResult: (calls) => { seen.push(calls); },
    });
    expect(rows).toEqual([]);
    expect(before).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1]);
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/internal/v1/live");
  });

  it("MR-01 P_RATE_LIMIT 只解析一次恢复时间：绝对优先、相对兜底、默认 60 秒、0 有效、到期按当前", async () => {
    const base = new Date("2026-12-17T08:00:00.000Z");
    const receiveAt = new Date(base.getTime() + 3_000);
    const request = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });
    const parseError = async (input: {
      rateLimit: CollectorResponse["rate_limit"];
      retryAfterMs: number | null;
      advanceOnObserveMs?: number;
    }) => {
      let nowMs = receiveAt.getTime();
      const observations: Array<{ resetAt?: string | null | undefined; retryAfterMs?: number | null | undefined }> = [];
      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
        now: () => new Date(nowMs),
        fetchImpl: (async (_u: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as CollectorRequest;
          return new Response(JSON.stringify(responseFor(body, {
            ok: false,
            execution: "none",
            calls: 0,
            complete: false,
            data: null,
            error: { code: "P_RATE_LIMIT", stage: "upstream", upstream_status: 429, retry_after_ms: input.retryAfterMs },
            next_cursor: null,
            rate_limit: input.rateLimit,
            cache_status: null,
          })), { status: 502 });
        }) as unknown as typeof fetch,
      });
      const error = await client.collect("B", "/internal/v1/fixtures", request, 25_000, {
        onRemoteResponse: (observation) => {
          observations.push({ resetAt: observation.resetAt, retryAfterMs: observation.retryAfterMs });
          if (input.advanceOnObserveMs !== undefined) nowMs += input.advanceOnObserveMs;
        },
      }).catch((caught: unknown) => caught);
      return { error: error as ProviderQuotaExceededError, observation: observations[0], now: new Date(nowMs) };
    };

    const absolute = new Date(receiveAt.getTime() + 7_000);
    const absResult = await parseError({
      rateLimit: { limit: null, remaining: 0, reset_at: absolute.toISOString(), scope: "key" },
      retryAfterMs: 8_000,
      advanceOnObserveMs: 5_000,
    });
    expect(absResult.error).toBeInstanceOf(ProviderQuotaExceededError);
    expect(absResult.error.resetAt?.toISOString()).toBe(absolute.toISOString());
    expect(absResult.observation?.resetAt).toBe(absolute.toISOString());

    const oldNode = await parseError({
      rateLimit: { limit: null, remaining: 0, reset_at: absolute.toISOString(), scope: "key" },
      retryAfterMs: null,
    });
    expect(oldNode.error.resetAt?.toISOString()).toBe(absolute.toISOString());

    const relative = await parseError({
      rateLimit: null,
      retryAfterMs: 15_000,
      advanceOnObserveMs: 4_000,
    });
    expect(relative.error.resetAt?.toISOString()).toBe(new Date(receiveAt.getTime() + 15_000).toISOString());
    expect(relative.observation?.resetAt).toBe(new Date(receiveAt.getTime() + 15_000).toISOString());

    const fallback = await parseError({ rateLimit: null, retryAfterMs: null });
    expect(fallback.error.resetAt?.toISOString()).toBe(new Date(receiveAt.getTime() + 60_000).toISOString());

    const zero = await parseError({ rateLimit: null, retryAfterMs: 0 });
    expect(zero.error.resetAt?.toISOString()).toBe(receiveAt.toISOString());

    const expired = await parseError({
      rateLimit: { limit: null, remaining: 0, reset_at: new Date(receiveAt.getTime() - 5_000).toISOString(), scope: "key" },
      retryAfterMs: null,
    });
    expect(expired.error.resetAt?.toISOString()).toBe(receiveAt.toISOString());
  });

  it("sends page 2 through CollectorService.handle with a new wire attempt id", async () => {
    let upstream = 0;
    let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
    const service = new CollectorService(loadCollectorConfig({
      NODE_ID: "B",
      COLLECTOR_AUTH_TOKEN: "secret-token",
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
      FOOTBALL_PROVIDER_KEY_FD_1: "real-key-1",
    }), {
      now: () => new Date(nowMs),
      fetchImpl: (async () => {
        upstream += 1;
        // Advance within the 12s segment budget (leaving 1000ms < 1250ms safe call window) so day 1 succeeds and triggers 206 pagination.
        if (upstream === 1) nowMs += 11_000;
        return new Response(JSON.stringify({
          matches: [{
            id: upstream,
            utcDate: "2026-12-15T12:00:00.000Z",
            status: "SCHEDULED",
            competition: { code: "PL", name: "Premier League" },
            season: { startDate: "2026-08-01" },
            matchday: 1,
            homeTeam: { id: 10, name: "Home" },
            awayTeam: { id: 20, name: "Away" },
            score: { duration: "REGULAR", fullTime: { home: null, away: null } },
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const wireAttempts: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as CollectorRequest;
      wireAttempts.push(body.attempt_id);
      const result = await service.handle(new URL(url).pathname, body);
      return new Response(JSON.stringify(result.response), { status: result.status });
    }) as unknown as typeof fetch;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      fetchImpl,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "fd",
      keyRef: "fd#1",
      job: "fixtures",
      maxCalls: 2,
      budgetMs: 20_000,
      query: {
        league: { league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" },
        mode: "range",
        from: "2026-12-15",
        to: "2026-12-16",
      },
    });
    const res = await client.collect("B", "/internal/v1/fixtures", req);
    expect(res.ok).toBe(true);
    expect(res.complete).toBe(true);
    expect(wireAttempts).toHaveLength(2);
    expect(wireAttempts[0]).not.toBe(wireAttempts[1]);
    expect(wireAttempts.every((id) => isUuidV4(id))).toBe(true);
    expect(res.error).toBeNull();
  });

  it("[R4-06] 改派成功只晋升实际成功的节点，失败节点按自身结果结算", async () => {
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const settled: Array<{ node: string; outcome: string | undefined }> = [];
    let dispatchedB = false;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.includes("collector-b")) {
        dispatchedB = true;
        // 连接被拒（未确认已发出）触发改派。
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      }
      const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(parsed)), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      fetchImpl,
      selectNode: async () => "C" as const,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
      onDispatchSettled: (node, _trialId, outcome) => { settled.push({ node, outcome }); },
    });
    await client.collect("B", "/internal/v1/fixtures", req, 25_000);
    expect(dispatchedB).toBe(true);
    // R4-06：已实际派发到 B 但连接失败/报错的节点按 failure 结算（仅未派发/缓存命中才计 not_executed），C 按自身成功计 success。
    expect(settled).toEqual([
      { node: "B", outcome: "failure" },
      { node: "C", outcome: "success" },
    ]);
  });

  it("[R4-06/P0-1] 真实外呼 304 缓存验证按 success 结算，本地账本命中未外呼计 not_executed", async () => {
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const settledOutbound: Array<string | undefined> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(parsed, { cache_status: "validated_304" })), { status: 200 });
    }) as unknown as typeof fetch;
    const outboundClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
      onDispatchSettled: (_node, _trialId, outcome) => { settledOutbound.push(outcome); },
    });
    await outboundClient.collect("B", "/internal/v1/fixtures", req, 25_000);
    expect(settledOutbound).toEqual(["success"]);

    const settledLedgerHit: Array<string | undefined> = [];
    const hitClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl: vi.fn(async () => { throw new Error("must not call fetch on ledger hit"); }) as unknown as typeof fetch,
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000809",
        queryHash: () => "q-hit",
        recordStart: async (): Promise<CollectorTaskHandle> => ({
          request_id: req.request_id,
          batch_id: "00000000-0000-4000-8000-000000000809",
          start_page: 1,
          ordinal: 1,
          attempt_id: req.attempt_id,
          cached: true,
          collected: true,
          result_state: "collected",
          result_payload: [],
          quota_settled: true,
        }),
      } as unknown as CollectorLedger,
      onDispatchSettled: (_node, _tok, outcome) => { settledLedgerHit.push(outcome); },
    });
    await hitClient.collect("B", "/internal/v1/fixtures", req, 25_000);
    expect(settledLedgerHit).toEqual(["not_executed"]);
  });

  it("[R4-03] 缓存命中返回原始 request_id/attempt_id/observed_at 与实际状态，零外呼零计费", async () => {
    const origReqId = "00000000-0000-4000-8000-000000000801";
    const origAttemptId = "00000000-0000-4000-8000-000000000802";
    const origObservedAt = new Date("2026-12-15T10:00:05.000Z");
    const fetchImpl = vi.fn(async () => {
      throw new Error("must not call outbound network on ledger cache hit");
    }) as unknown as typeof fetch;
    const makeCacheLedger = (state: "collected" | "applied") => ({
      batchIdFor: () => "00000000-0000-4000-8000-000000000899",
      queryHash: () => "qhash",
      recordStart: async (): Promise<CollectorTaskHandle> => ({
        request_id: origReqId,
        batch_id: "00000000-0000-4000-8000-000000000899",
        start_page: 1,
        ordinal: 1,
        attempt_id: origAttemptId,
        cached: true,
        applied: state === "applied",
        collected: state === "collected",
        result_state: state,
        observed_at: origObservedAt,
        result_payload: [{ fixture: { id: 77 }, provider: "bsd" }],
        quota_settled: true,
      }),
      recordFinish: vi.fn(async () => undefined),
      settleQuotaHandle: vi.fn(async () => ({ already: true, missing: false, settlementState: "released", releaseUnits: 0 })),
    }) as unknown as CollectorLedger;

    for (const state of ["collected", "applied"] as const) {
      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
        fetchImpl,
        now: () => new Date("2026-12-15T10:00:30.000Z"),
        ledger: makeCacheLedger(state),
      });
      const req = buildCollectorRequest({
        node: "B",
        provider: "bsd",
        keyRef: "bsd#1",
        job: "fixtures",
        query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
      });
      const res = await client.collect("B", "/internal/v1/fixtures", req, 25_000);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(res.request_id).toBe(origReqId);
      expect(res.attempt_id).toBe(origAttemptId);
      expect(res.observed_at).toBe(origObservedAt.toISOString());
      expect(res.calls).toBe(0);
      expect(res.cache_status).toBe("validated_304");
      expect((res as unknown as { collector_cache_state?: string }).collector_cache_state).toBe(state);
    }
  });

  it("[R4-03] 纯查询 teams 标记 replayable=false 与 consumer='query'", async () => {
    const finishCalls: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000811",
      queryHash: () => "qhash-teams",
      recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: req.request_id,
        batch_id: "00000000-0000-4000-8000-000000000811",
        start_page: 1,
        ordinal: 1,
        attempt_id: req.attempt_id,
      }),
      recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => {
        finishCalls.push(input);
        return "collected" as const;
      }),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    } as unknown as CollectorLedger;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(parsed, { data: [] })), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl,
      ledger,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "teams",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });
    await client.collect("B", "/internal/v1/teams", req, 25_000);
    expect(finishCalls).toHaveLength(1);
    expect(finishCalls[0]).toMatchObject({
      consumer: "query",
      replayable: false,
      jobType: null,
      seasonId: "2026_2027",
    });
    expect(finishCalls[0]?.observedAt).toBeInstanceOf(Date);
    expect(typeof finishCalls[0]?.normalizedDigest).toBe("string");
  });

  it("[R4-11] HTTP 206 用尽调用预算时以 deferred=true 交账并保留游标批次", async () => {
    const finishCalls: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const pages: Array<Parameters<CollectorLedger["recordPage"]>[0]> = [];
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000821",
      queryHash: () => "qhash-206",
      findActiveBatch: async () => null,
      recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: req.request_id,
        batch_id: "00000000-0000-4000-8000-000000000821",
        start_page: 1,
        ordinal: 1,
        attempt_id: req.attempt_id,
      }),
      recordPage: vi.fn(async (input: Parameters<CollectorLedger["recordPage"]>[0]) => {
        pages.push(input);
      }),
      recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => {
        finishCalls.push(input);
        return "collected" as const;
      }),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    } as unknown as CollectorLedger;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(parsed, {
        execution: "started",
        complete: false,
        calls: 1,
        data: [{ fixture: { id: 1 } }],
        next_cursor: "cursor-page-2",
      })), { status: 206 });
    }) as unknown as typeof fetch;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl,
      ledger,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      maxCalls: 1,
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });
    await expect(client.collect("B", "/internal/v1/fixtures", req, 25_000)).rejects.toThrow(/calls exhausted/);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.next_cursor).toBe("cursor-page-2");
    expect(finishCalls).toHaveLength(1);
    expect(finishCalls[0]).toMatchObject({
      execution: "started",
      ok: true,
      complete: false,
      deferred: true,
    });
  });

  it("[R4-04] HTTP 200 calls=null 与 206 calls=null 严格按 unknown/null 结算封账，不回退 0 或前页累计", async () => {
    // 1) 首段 200 calls=null
    const settledDirect: Array<{ handleId: string; execution: string; calls: number | null }> = [];
    const finishDirect: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const obsDirect: Array<{ execution: string; calls: number | null }> = [];
    const ledgerDirect = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000831",
      queryHash: () => "q-null-1",
      recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: req.request_id, batch_id: "00000000-0000-4000-8000-000000000831", start_page: 1, ordinal: 1, attempt_id: req.attempt_id,
      }),
      recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { finishDirect.push(input); return "collected" as const; }),
      markPageInFlight: vi.fn(async () => undefined),
    } as unknown as CollectorLedger;
    const clientDirect = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      ledger: ledgerDirect,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(req, { calls: null })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const req1 = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 4, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const res1 = await clientDirect.collect("B", "/internal/v1/fixtures", req1, 25_000, {
      initialAttempt: { handleId: "h-null-1", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (handleId, outcome) => { settledDirect.push({ handleId, ...outcome }); },
      onRemoteResponse: async (obs) => { obsDirect.push({ execution: obs.execution, calls: obs.calls }); },
    });
    expect(res1.calls).toBeNull();
    expect(settledDirect).toEqual([{ handleId: "h-null-1", execution: "unknown", calls: null }]);
    expect(finishDirect[0]).toMatchObject({ execution: "unknown", ok: true, complete: true, calls: null });
    expect(obsDirect).toEqual([{ execution: "unknown", calls: null }]);

    // 2) 第1页 206 calls=2 后，第2页 200 calls=null：绝不回退为 recordedPageCalls=2，也不把 200 当 complete 释放余量。
    const settledP2: Array<{ execution: string; calls: number | null }> = [];
    const finishP2: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    let callIdx = 0;
    const ledgerP2 = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000832",
      queryHash: () => "q-null-2",
      recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: req.request_id, batch_id: "00000000-0000-4000-8000-000000000832", start_page: 1, ordinal: 1, attempt_id: req.attempt_id,
      }),
      recordPage: vi.fn(async () => undefined),
      recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { finishP2.push(input); return "collected" as const; }),
      markPageInFlight: vi.fn(async () => undefined),
    } as unknown as CollectorLedger;
    const clientP2 = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      ledger: ledgerP2,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        callIdx += 1;
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        if (callIdx === 1) {
          return new Response(JSON.stringify(responseFor(req, { execution: "started", complete: false, calls: 2, data: [{ id: 1 }], next_cursor: "c2" })), { status: 206 });
        }
        return new Response(JSON.stringify(responseFor(req, { execution: "complete", complete: true, calls: null, data: [{ id: 2 }] })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const req2 = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 4, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const res2 = await clientP2.collect("B", "/internal/v1/fixtures", req2, 25_000, {
      initialAttempt: { handleId: "h-null-2", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { settledP2.push(outcome); },
    });
    expect(res2.calls).toBeNull();
    expect(settledP2).toEqual([{ execution: "unknown", calls: null }]);
    expect(finishP2[0]).toMatchObject({ execution: "unknown", ok: true, complete: true, calls: null });

    // 3) 206 calls=null 且 recordPage 抛出时同样保持 unknown/null，且禁止发第2页。
    let p3Fetch = 0;
    const settledP3: Array<{ execution: string; calls: number | null }> = [];
    const finishP3: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const clientP3 = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      ledger: {
        ...ledgerP2,
        recordPage: async () => { throw new Error("record_page_io_err"); },
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        p3Fetch += 1;
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(req, { execution: "started", complete: false, calls: null, data: [{ id: 1 }], next_cursor: "c2" })), { status: 206 });
      }) as unknown as typeof fetch,
    });
    await expect(clientP3.collect("B", "/internal/v1/fixtures", req2, 25_000, {
      initialAttempt: { handleId: "h-null-3", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { settledP3.push(outcome); },
    })).rejects.toThrow("record_page_io_err");
    expect(p3Fetch).toBe(1);
    expect(settledP3).toEqual([{ execution: "unknown", calls: null }]);
    // markPageInFlight 失败前不会写入 page 2；再验证 206 calls=null + recordPage 成功时也不发 page 2。
    expect(finishP3).toHaveLength(0);
    let p4Fetch = 0;
    const settledP4: Array<{ execution: string; calls: number | null }> = [];
    const finishP4: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const clientP4 = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      ledger: {
        ...ledgerP2,
        recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { finishP4.push(input); }),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        p4Fetch += 1;
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(req, { execution: "started", complete: false, calls: null, data: [{ id: 1 }], next_cursor: "c2" })), { status: 206 });
      }) as unknown as typeof fetch,
    });
    await expect(clientP4.collect("B", "/internal/v1/fixtures", req2, 25_000, {
      initialAttempt: { handleId: "h-null-4", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { settledP4.push(outcome); },
    })).rejects.toThrow(/page usage unknown/);
    expect(p4Fetch).toBe(1);
    expect(settledP4).toEqual([{ execution: "unknown", calls: null }]);
    expect(finishP4[0]).toMatchObject({ execution: "unknown", calls: null, endReason: "COLLECTOR_PAGE_USAGE_UNKNOWN" });
  });

  it("[R4-04] COLLECTOR_BUSY 接在前序 206 页之后时元数据与账本均写 started，错误页用量逐段累计", async () => {
    const finishBusy: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const settledBusy: Array<{ execution: string; calls: number | null }> = [];
    let busyStep = 0;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000833",
        queryHash: () => "q-busy",
        recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => ({
          request_id: req.request_id, batch_id: "00000000-0000-4000-8000-000000000833", start_page: 1, ordinal: 1, attempt_id: req.attempt_id,
        }),
        recordPage: vi.fn(async () => undefined),
        recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { finishBusy.push(input); }),
        markPageInFlight: vi.fn(async () => undefined),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        busyStep += 1;
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        if (busyStep === 1) {
          return new Response(JSON.stringify(responseFor(req, { execution: "started", complete: false, calls: 2, data: [{ id: 1 }], next_cursor: "c2" })), { status: 206 });
        }
        return new Response(JSON.stringify(responseFor(req, {
          ok: false, execution: "none", complete: false, calls: 0, data: null,
          error: { code: "COLLECTOR_BUSY", stage: "collector", upstream_status: null, retry_after_ms: 500 },
        })), { status: 429 });
      }) as unknown as typeof fetch,
    });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 4, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const err = await client.collect("B", "/internal/v1/fixtures", req, 25_000, {
      initialAttempt: { handleId: "h-busy", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { settledBusy.push(outcome); },
    }).then(() => null, (e: unknown) => e as Error & { collectorExecution?: string; collectorCalls?: number | null });
    expect(err?.collectorExecution).toBe("started");
    expect(err?.collectorCalls).toBe(2);
    expect(finishBusy[0]).toMatchObject({ execution: "started", calls: 2, endReason: "COLLECTOR_BUSY" });
    expect(settledBusy).toEqual([{ execution: "started", calls: 2 }]);

    // 206 用 2 后第2页 P_TIMEOUT started calls=1 -> 净累计 3/4；畸形信封 ok=false+complete 走 N_INVALID_ENVELOPE 不写密钥。
    let errStep = 0;
    const settledErr: Array<{ execution: string; calls: number | null }> = [];
    const clientErr = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        errStep += 1;
        const reqItem = JSON.parse(String(init?.body)) as CollectorRequest;
        if (errStep === 1) {
          return new Response(JSON.stringify(responseFor(reqItem, { execution: "started", complete: false, calls: 2, data: [{ id: 1 }], next_cursor: "c2" })), { status: 206 });
        }
        return new Response(JSON.stringify(responseFor(reqItem, {
          ok: false, execution: "started", complete: false, calls: 1, data: null,
          error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: 504, retry_after_ms: null },
        })), { status: 504 });
      }) as unknown as typeof fetch,
    });
    const timeoutErr = await clientErr.collect("B", "/internal/v1/fixtures", req, 25_000, {
      initialAttempt: { handleId: "h-err-sum", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { settledErr.push(outcome); },
    }).then(() => null, (e: unknown) => e as Error & { collectorCalls?: number | null });
    expect(timeoutErr?.collectorCalls).toBe(3);
    expect(settledErr).toEqual([{ execution: "started", calls: 3 }]);

    const onRespBad = vi.fn();
    const badEnvClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const reqItem = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify({
          ...responseFor(reqItem),
          ok: false,
          complete: false,
          execution: "complete",
          calls: 1,
          data: null,
          error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: 504, retry_after_ms: null },
        }), { status: 504 });
      }) as unknown as typeof fetch,
    });
    const badSettled: Array<{ execution: string; calls: number | null }> = [];
    await expect(badEnvClient.collect("B", "/internal/v1/fixtures", req, 25_000, {
      initialAttempt: { handleId: "h-bad-env", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { badSettled.push(outcome); },
      onRemoteResponse: onRespBad,
    })).rejects.toThrow(/N_INVALID_ENVELOPE|invalid envelope/);
    expect(badSettled).toEqual([{ execution: "unknown", calls: null }]);
    expect(onRespBad).not.toHaveBeenCalled();
  });

  it("[R4-05] 发页前先持久化 page_in_flight 再发送 HTTP 请求", async () => {
    const timeline: string[] = [];
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000834",
      queryHash: () => "q-inflight",
      recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => {
        timeline.push("recordStart");
        return { request_id: req.request_id, batch_id: "00000000-0000-4000-8000-000000000834", start_page: 1, ordinal: 1, attempt_id: req.attempt_id };
      },
      markPageInFlight: async (input: { pageNo: number }) => {
        timeline.push(`markPageInFlight:${input.pageNo}`);
      },
      recordPage: async (input: { page_no: number }) => {
        timeline.push(`recordPage:${input.page_no}`);
      },
      recordFinish: async () => {
        timeline.push("recordFinish");
        return "collected" as const;
      },
    } as unknown as CollectorLedger;
    let page = 0;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      ledger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        page += 1;
        timeline.push(`post:${page}`);
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        if (page === 1) {
          return new Response(JSON.stringify(responseFor(req, { execution: "started", complete: false, calls: 1, data: [{ id: 1 }], next_cursor: "next" })), { status: 206 });
        }
        return new Response(JSON.stringify(responseFor(req, { execution: "complete", complete: true, calls: 1, data: [{ id: 2 }] })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 5, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    await client.collect("B", "/internal/v1/fixtures", req);
    expect(timeline).toEqual([
      "recordStart",
      "markPageInFlight:1",
      "post:1",
      "recordPage:1",
      "markPageInFlight:2",
      "post:2",
      "recordFinish",
    ]);
  });

  it("[R4-06] cache_status='miss' 按 success 结算；预留/领取失败与 search 缺 keyRef 不计成功或泄漏槽位", async () => {
    const settledMiss: Array<{ node: string; outcome: string | undefined }> = [];
    const missClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(req, { cache_status: "miss" as unknown as CollectorResponse["cache_status"] })), { status: 200 });
      }) as unknown as typeof fetch,
      onDispatchSettled: (node, _tok, outcome) => { settledMiss.push({ node, outcome }); },
    });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    await missClient.collect("B", "/internal/v1/fixtures", req);
    expect(settledMiss).toEqual([{ node: "B", outcome: "success" }]);

    // beforeRequest 返回后预留/选 key 失败：RemoteAdapter 必须按 not_executed 释放槽位。
    const settledPreFail: Array<{ node: string; outcome: string | undefined }> = [];
    const preFailClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      selectRoute: async () => ({
        node: "B", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: 1, token: "tok-prefail", trial_id: "trial-1",
      }),
      fetchImpl: vi.fn() as unknown as typeof fetch,
      onDispatchSettled: (node, _tok, outcome) => { settledPreFail.push({ node, outcome }); },
    });
    const adapter = new RemoteAdapter(preFailClient, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1"] });
    await expect(adapter.fetchSeasonFixtures(
      { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      {
        jobType: "future_schedule" as never,
        serverNow: new Date(),
        beforeRequest: async () => { throw new Error("quota_unavailable"); },
      },
    )).rejects.toThrow("quota_unavailable");
    expect(settledPreFail).toEqual([{ node: "B", outcome: "not_executed" }]);

    // searchTeamViaCollector 在 keyRef 为 null 时先拒绝，不领选路槽位。
    const selectSpy = vi.fn();
    const searchClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "b" }],
      selectRoute: selectSpy,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    await expect(searchTeamViaCollector(searchClient, {
      league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      name: "Arsenal",
      keyRef: null,
      provider: "bsd",
    })).rejects.toThrow(/key_ref missing/);
    expect(selectSpy).not.toHaveBeenCalled();

    // C 验证失败后再切换 B 成功：先 settle C=failure，再选 B 并将 B settle=success。
    const cFailSettled: Array<{ node: string; token: string | null | undefined; outcome: string | undefined }> = [];
    const selectOrder: string[] = [];
    const cFailClient = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      selectRoute: async (_p, _j, opts) => {
        if (!opts?.excludeNodes?.includes("C")) {
          selectOrder.push("select:C");
          return { node: "C", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: 1, token: "tok-c", trial_id: null };
        }
        selectOrder.push("select:B");
        return { node: "B", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: 1, token: "tok-b", trial_id: null };
      },
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (url.includes("collector-c")) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
      onDispatchSettled: (node, token, outcome) => {
        selectOrder.push(`settle:${node}:${outcome}`);
        cFailSettled.push({ node, token, outcome });
      },
    });
    const cAdapter = new RemoteAdapter(cFailClient, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1"] });
    await cAdapter.fetchSeasonFixtures({ league_id: "premier_league", source_league_ref: "1", season_ref: "2026" });
    expect(selectOrder).toEqual(["select:C", "settle:C:failure", "select:B", "settle:B:success"]);
    expect(cFailSettled).toEqual([
      { node: "C", token: "tok-c", outcome: "failure" },
      { node: "B", token: "tok-b", outcome: "success" },
    ]);
  });

  it("[R4-12] 路由约束首派与改派 key_ref、改派有 2 次余量按 max_calls=2 发送，选后禁用 0 外呼", async () => {
    // 1) B 仅允许 bsd#2，C 仅允许 bsd#1；首派 10 遇 B 失败，改派 C 仅剩 2 次余量 -> max_calls=2 且 key_ref=bsd#1。
    const sentRequests: Array<{ node: string; keyRef: string | null; maxCalls: number }> = [];
    const client = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      selectRoute: async (_p, _j, opts) => {
        if (opts?.excludeNodes?.includes("B")) {
          return { node: "C", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: 1, token: "tok-c", trial_id: null };
        }
        return { node: "B", allowed_key_refs: ["bsd#2"], route_epoch: 1, config_version: 1, token: "tok-b", trial_id: null };
      },
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        sentRequests.push({ node: body.node, keyRef: body.key_ref, maxCalls: body.max_calls });
        if (body.node === "B") throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1", "bsd#2"] });
    const reserveAttempt = vi.fn(async (units: number, allowed?: readonly string[] | null) => {
      if (allowed?.includes("bsd#1")) return { handleId: "h-c", keyId: "bsd#1", reserved: Math.min(units, 2) };
      return null;
    });
    await adapter.fetchSeasonFixtures(
      { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      {
        jobType: "future_schedule" as never,
        serverNow: new Date(),
        beforeRequest: async (route) => ({ keyId: route!.allowedKeyRefs![0]!, reserved: 10, handleId: "h-b" }),
        reserveAttempt,
      },
    );
    expect(sentRequests).toEqual([
      { node: "B", keyRef: "bsd#2", maxCalls: 10 },
      { node: "C", keyRef: "bsd#1", maxCalls: 2 },
    ]);

    // 2) recordStart 返回 reselect_required（选路后被禁用）-> 绝不向已禁用节点 B 发送任何外呼。
    const calledNodes: string[] = [];
    let routeCalls = 0;
    const reselectClient = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "b" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "c" },
      ],
      selectRoute: async () => {
        routeCalls += 1;
        return routeCalls === 1
          ? { node: "B", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: 1, token: "t1", trial_id: null }
          : { node: "C", allowed_key_refs: ["bsd#2"], route_epoch: 2, config_version: 1, token: "t2", trial_id: null };
      },
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000835",
        queryHash: () => "q-reselect",
        recordStart: async (reqItem: CollectorRequest): Promise<CollectorTaskHandle> => {
          if (reqItem.node === "B") {
            return { request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000835", start_page: 1, ordinal: 0, attempt_id: reqItem.attempt_id, reselect_required: true, reselect_reason: "node_disabled" };
          }
          return { request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000835", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id };
        },
        recordFinish: vi.fn(async () => "collected" as const),
        markPageInFlight: vi.fn(async () => undefined),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        calledNodes.push(body.node);
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const reselectAdapter = new RemoteAdapter(reselectClient, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1", "bsd#2"] });
    await reselectAdapter.fetchSeasonFixtures({ league_id: "premier_league", source_league_ref: "1", season_ref: "2026" });
    expect(calledNodes).toEqual(["C"]);
  });

  it("[R4-13] 建连超时仅约束 TCP/TLS 建连而不误杀慢 TTFB（<=3s 建连 + 4s 首包在 12s 内成功，TLS 建连超时失败）", async () => {
    // 1) 真实 Node http server：立即建连（<100ms），但 4000ms 后才返回首包响应头；connect_timeout_s=3、attempt_timeout_s=12 必须成功。
    const slowTtfbServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body) as CollectorRequest;
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(responseFor(parsed, { data: [] })));
        }, 4_000);
      });
    });
    await new Promise<void>((resolve) => slowTtfbServer.listen(0, "127.0.0.1", () => resolve()));
    const slowAddr = slowTtfbServer.address() as net.AddressInfo;

    // 2) 真实 raw TCP server 挂在 https:// 地址上不回复 TLS ServerHello，模拟 > connect_timeout_s 的 TLS 建连阻塞。
    const hangingSockets = new Set<net.Socket>();
    const stallTlsServer = net.createServer((sock) => {
      hangingSockets.add(sock);
      sock.on("close", () => hangingSockets.delete(sock));
    });
    await new Promise<void>((resolve) => stallTlsServer.listen(0, "127.0.0.1", () => resolve()));
    const stallAddr = stallTlsServer.address() as net.AddressInfo;

    try {
      const slowClient = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: `http://127.0.0.1:${slowAddr.port}`, token: "tok" }],
        configSnapshotProvider: () => ({
          version: 2,
          body: { ...OPS_CONFIG_DEFAULTS, connect_timeout_s: 1, attempt_timeout_s: 12, task_timeout_s: 15 },
          loadedAtMs: Date.now(),
          digest: "cfg-2",
        }),
      });
      const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 2, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
      const res = await slowClient.collect("B", "/internal/v1/fixtures", req);
      expect(res.ok).toBe(true);

      const tlsHangClient = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: `https://127.0.0.1:${stallAddr.port}`, token: "tok" }],
        configSnapshotProvider: () => ({
          version: 2,
          body: { ...OPS_CONFIG_DEFAULTS, connect_timeout_s: 0.25, attempt_timeout_s: 12, task_timeout_s: 15 },
          loadedAtMs: Date.now(),
          digest: "cfg-hang",
        }),
      });
      const started = Date.now();
      await expect(tlsHangClient.collect("B", "/internal/v1/fixtures", buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 2, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } }))).rejects.toThrow(/connect timeout/);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      for (const s of hangingSockets) s.destroy();
      await new Promise<void>((resolve) => slowTtfbServer.close(() => resolve()));
      await new Promise<void>((resolve) => stallTlsServer.close(() => resolve()));
    }
  }, 15_000);

  it("[R4-13/R4-14] 在途任务绑定开始配置版本且跨分钟窗口不发新页；持久化告警不静默", async () => {
    // 1) 配置切换：v1(attempt=6, task=12) 启动任务 A，期间配置切到 v2(attempt=2, task=4)，任务 A 仍保持 budget_ms=6000，新任务 B 采用 2000。
    let activeSnap = {
      version: 1,
      body: { ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 6, task_timeout_s: 12 },
      loadedAtMs: 0,
      digest: "d1",
    };
    const seenBudgets: number[] = [];
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let callNum = 0;
    const clientCfg = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      configSnapshotProvider: () => activeSnap,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        seenBudgets.push(body.budget_ms);
        if (callNum === 1) await holdFirst;
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const reqA = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const pA = clientCfg.collect("B", "/internal/v1/fixtures", reqA);
    await new Promise((r) => setTimeout(r, 15));
    activeSnap = {
      version: 2,
      body: { ...OPS_CONFIG_DEFAULTS, attempt_timeout_s: 2, task_timeout_s: 4 },
      loadedAtMs: 15,
      digest: "d2",
    };
    releaseFirst();
    await pA;
    await clientCfg.collect("B", "/internal/v1/fixtures", buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } }));
    expect(seenBudgets[0]).toBe(6_000);
    expect(seenBudgets[1]).toBe(2_000);

    // 2) 跨额度窗口阻止发第 2 页 + observe 持久化异常记录结构化日志并抛出（不再静默吞掉）。
    let clockMs = Date.parse("2026-12-15T10:00:50.000Z");
    const windowEnd = new Date("2026-12-15T10:01:00.000Z");
    const logs: Array<Record<string, unknown>> = [];
    let pagesSent = 0;
    const crossClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(clockMs),
      log: (entry) => logs.push(entry),
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        pagesSent += 1;
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        clockMs += 12_000; // 第 1 页 206 返回后已跨过 10:01:00 窗口边界
        return new Response(JSON.stringify(responseFor(body, { execution: "started", complete: false, calls: 1, data: [{ id: 1 }], next_cursor: "c2" })), { status: 206 });
      }) as unknown as typeof fetch,
    });
    const reqCross = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 5, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const crossErr = await crossClient.collect("B", "/internal/v1/fixtures", reqCross, 25_000, {
      initialAttempt: { handleId: "h-cross", keyId: "bsd#1", reserved: 5, windowEndsAt: windowEnd, reservedAt: new Date("2026-12-15T10:00:50.000Z") },
    }).catch((e: unknown) => e);
    expect(crossErr).toBeInstanceOf(ProviderBudgetDeferredError);
    expect(pagesSent).toBe(1);

    const obsClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      log: (entry) => logs.push(entry),
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await expect(obsClient.collect("B", "/internal/v1/fixtures", reqCross, 25_000, {
      onRemoteResponse: async () => {
        throw new ProviderStatePersistenceError("key state write failed", { keyId: "bsd#1" });
      },
    })).rejects.toMatchObject({ name: "ProviderStatePersistenceError" });
    expect(logs).toContainEqual(expect.objectContaining({ diag_code: "DIAG_PROVIDER_KEY_STATE_PERSIST_FAILED", key_id: "bsd#1" }));
  });

  it("[R4-05/R4-12] CollectorLedger.markPageInFlight、按固定锁序恢复、missing->held 与 recordStart 事务内复查回滚", async () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    });

    // 1) markPageInFlight 在事务内先锁 collector_task 再更新 current_page_no/page_in_flight/page_sent_at。
    const pageSqlLog: string[] = [];
    const makeSessionQuery = (handler: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number }>): PostgresQueryFn => {
      const fn = (async (sql: string, params?: unknown[]) => handler(sql, params)) as PostgresQueryFn;
      fn.withSession = async <T>(run: (sessionQ: PostgresQueryFn) => Promise<T>) => run(fn);
      return fn;
    };
    const inFlightLedger = new CollectorLedger(makeSessionQuery(async (sql) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      pageSqlLog.push(normalized);
      if (normalized.includes("collector_task") && normalized.includes("WHERE request_id = $1 FOR UPDATE")) {
        return { rows: [{ request_id: req.request_id, active_attempt: req.attempt_id, deadline: new Date(now.getTime() + 60_000) }] };
      }
      if (normalized.includes("collector_attempt") && normalized.includes("SET current_page_no = $3, page_in_flight = true")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }), "test");
    await inFlightLedger.markPageInFlight({ requestId: req.request_id, attemptId: req.attempt_id, pageNo: 2, now });
    expect(pageSqlLog.some((s) => s.includes("SELECT request_id, active_attempt, deadline FROM") && s.includes("collector_task"))).toBe(true);
    expect(pageSqlLog.some((s) => s.includes("SET current_page_no = $3, page_in_flight = true, page_sent_at = $4"))).toBe(true);

    // 2) recoverUnsettledQuotaHandles：严格 task->attempt->handle 加锁；page_in_flight=true 和 missing attempt 均 held，已 finish 且 page_in_flight=false 退回 reserved-known_used。
    const lockOrder: string[] = [];
    const settlementUpdates: Array<{ handleId: string; state: string }> = [];
    const releasedUnits: number[] = [];
    const recoverLedger = new CollectorLedger(makeSessionQuery(async (sql, params) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.includes("collector_quota_handle") && normalized.includes("LEFT JOIN")) {
        return {
          rows: [
            { handle_id: "h-inflight", attempt_id: "a-inflight", request_id: "r-inflight" },
            { handle_id: "h-proved", attempt_id: "a-proved", request_id: "r-proved" },
            { handle_id: "h-orphan", attempt_id: null, request_id: null },
          ],
        };
      }
      if (normalized.includes("collector_task") && normalized.includes("WHERE request_id = $1 FOR UPDATE")) {
        lockOrder.push(`task:${String(params?.[0])}`);
        return { rows: [{ request_id: params?.[0], deadline: new Date(now.getTime() - 10_000), active_attempt: null, state: "failed" }] };
      }
      if (normalized.includes("collector_attempt") && normalized.includes("WHERE attempt_id = $1 FOR UPDATE")) {
        lockOrder.push(`attempt:${String(params?.[0])}`);
        if (params?.[0] === "a-inflight") {
          return { rows: [{ attempt_id: "a-inflight", request_id: "r-inflight", result_class: "partial", known_used: 2, finished_at: null, page_in_flight: true }] };
        }
        return { rows: [{ attempt_id: "a-proved", request_id: "r-proved", result_class: "failed", known_used: 2, finished_at: new Date(now.getTime() - 5_000), page_in_flight: false }] };
      }
      if (normalized.includes("collector_quota_handle") && normalized.includes("WHERE handle_id = $1 FOR UPDATE")) {
        lockOrder.push(`handle:${String(params?.[0])}`);
        const hid = String(params?.[0]);
        return {
          rows: [{
            handle_id: hid,
            reserved: 10,
            known_used: hid === "h-orphan" ? null : 2,
            settled: false,
            buckets: [{ id: hid }],
            attempt_id: hid === "h-orphan" ? null : hid === "h-inflight" ? "a-inflight" : "a-proved",
          }],
        };
      }
      if (normalized.includes("UPDATE") && normalized.includes("collector_quota_handle") && normalized.includes("SET settled = true")) {
        const hid = String(params?.[0]);
        const state = normalized.includes("settlement_state = 'held'")
          ? "held"
          : normalized.includes("settlement_state = 'released'")
            ? "released"
            : "settled";
        settlementUpdates.push({ handleId: hid, state });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }), "test");
    const count = await recoverLedger.recoverUnsettledQuotaHandles(now, async (_tx, _b, units) => {
      releasedUnits.push(units);
    });
    expect(count).toBe(3);
    expect(lockOrder).toEqual([
      "task:r-inflight", "attempt:a-inflight", "handle:h-inflight",
      "task:r-proved", "attempt:a-proved", "handle:h-proved",
      "handle:h-orphan",
    ]);
    expect(settlementUpdates).toEqual([
      { handleId: "h-inflight", state: "held" },
      { handleId: "h-proved", state: "settled" },
      { handleId: "h-orphan", state: "held" },
    ]);
    expect(releasedUnits).toEqual([8]);

    // 3) recordStart 事务内复查检测到配置/路由/健康变化时执行 ROLLBACK 并返回 reselect_required=true。
    const txEvents: string[] = [];
    const reselectLedger = new CollectorLedger(makeSessionQuery(async (sql) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") txEvents.push(normalized);
      if (normalized.includes("ops_config") && normalized.includes("ORDER BY version DESC LIMIT 1")) {
        return { rows: [{ version: 2 }] };
      }
      return { rows: [], rowCount: 0 };
    }), "test");
    const handle = await reselectLedger.recordStart(req, {
      scheduled_at: now,
      start_page: 1,
      config_version: 1,
      deadline: new Date(now.getTime() + 25_000),
      reserved: 2,
      attempt_started_at: now,
      recheck_eligibility: true,
      expected_config_version: 1,
      expected_route_epoch: 1,
    });
    expect(handle).toMatchObject({ reselect_required: true, reselect_reason: "config_version_changed" });
    expect(txEvents).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("[P0-3/P1-1/P1-2/P1-3] 配置变更强制刷新避免死循环、错误 calls=null 全口径 unknown、recover 取 max(handle,attempt) 且 recordFinish 先锁 task", async () => {
    // 1) P0-3(a)：15s 缓存仍持 v1 时 DB 升到有效 v2 -> config_version_changed 强制刷新并成功完成（不报 route_reselect_exhausted）。
    let snapCalls = 0;
    let currentCfg = { version: 1, body: { ...OPS_CONFIG_DEFAULTS }, loadedAtMs: 0, digest: "d1" };
    const startVersions: number[] = [];
    let forceCount = 0;
    const cfgUpdateClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      configSnapshotProvider: (force) => {
        snapCalls += 1;
        if (force) {
          forceCount += 1;
          currentCfg = { version: 2, body: { ...OPS_CONFIG_DEFAULTS }, loadedAtMs: 100, digest: "d2" };
        }
        return currentCfg;
      },
      selectRoute: async () => ({ node: "B", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: currentCfg.version, token: "t1", trial_id: null }),
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000841",
        queryHash: () => "q-cfg-upd",
        recordStart: async (reqItem: CollectorRequest, input: { expected_config_version?: number | null }): Promise<CollectorTaskHandle> => {
          startVersions.push(input.expected_config_version ?? -1);
          if ((input.expected_config_version ?? 0) < 2) {
            return { request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000841", start_page: 1, ordinal: 0, attempt_id: reqItem.attempt_id, reselect_required: true, reselect_reason: "config_version_changed" };
          }
          return { request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000841", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id };
        },
        markPageInFlight: vi.fn(async () => undefined),
        recordFinish: vi.fn(async () => "collected" as const),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await cfgUpdateClient.collect("B", "/internal/v1/fixtures", buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } }), 25_000, {
      expectedConfigVersion: 1,
      configSnapshot: { version: 1, body: OPS_CONFIG_DEFAULTS, loadedAtMs: 0, digest: "d1" },
    });
    expect(forceCount).toBe(1);
    expect(snapCalls).toBe(1);
    expect(startVersions).toEqual([1, 2]);

    // 2) P0-3(b)：DB 最新 v2 校验失败被拒绝、强制刷新仍保留 v1 -> 跳过本轮 config_version_changed 校验不阻塞采集。
    const badStartVersions: Array<number | null> = [];
    const badCfgClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      configSnapshotProvider: () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, loadedAtMs: 0, digest: "d1" }),
      selectRoute: async () => ({ node: "B", allowed_key_refs: ["bsd#1"], route_epoch: 1, config_version: 1, token: "t1", trial_id: null }),
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000842",
        queryHash: () => "q-cfg-bad",
        recordStart: async (reqItem: CollectorRequest, input: { expected_config_version?: number | null }): Promise<CollectorTaskHandle> => {
          badStartVersions.push(input.expected_config_version ?? null);
          if (input.expected_config_version === 1) {
            return { request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000842", start_page: 1, ordinal: 0, attempt_id: reqItem.attempt_id, reselect_required: true, reselect_reason: "config_version_changed" };
          }
          return { request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000842", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id };
        },
        markPageInFlight: vi.fn(async () => undefined),
        recordFinish: vi.fn(async () => "collected" as const),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(body)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const badRes = await badCfgClient.collect("B", "/internal/v1/fixtures", buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } }), 25_000, {
      expectedConfigVersion: 1,
      configSnapshot: { version: 1, body: OPS_CONFIG_DEFAULTS, loadedAtMs: 0, digest: "d1" },
    });
    expect(badRes.ok).toBe(true);
    expect(badStartVersions).toEqual([1, null]);

    // 3) P1-1：HTTP 504 P_TIMEOUT 携带 execution='started' 但 calls=null -> 账本、预算、异常元数据统一为 unknown/null。
    const p11Finish: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const p11Settled: Array<{ execution: string; calls: number | null }> = [];
    const p11Client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000843",
        queryHash: () => "q-p11",
        recordStart: async (reqItem: CollectorRequest): Promise<CollectorTaskHandle> => ({
          request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000843", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id,
        }),
        markPageInFlight: vi.fn(async () => undefined),
        recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { p11Finish.push(input); }),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(body, {
          ok: false, execution: "started", complete: false, calls: null, data: null,
          error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: 504, retry_after_ms: null },
        })), { status: 504 });
      }) as unknown as typeof fetch,
    });
    const p11Err = await p11Client.collect("B", "/internal/v1/fixtures", buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 4, query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } }), 25_000, {
      initialAttempt: { handleId: "h-p11", keyId: "bsd#1", reserved: 4 },
      settleAttempt: async (_id, outcome) => { p11Settled.push(outcome); },
    }).then(() => null, (e: unknown) => e as Error & { collectorExecution?: string; collectorCalls?: number | null });
    expect(p11Err?.collectorExecution).toBe("unknown");
    expect(p11Err?.collectorCalls).toBeNull();
    expect(p11Settled).toEqual([{ execution: "unknown", calls: null }]);
    expect(p11Finish[0]).toMatchObject({ execution: "unknown", calls: null, timedOut: true, endReason: "P_TIMEOUT" });

    // 4) P1-2 & P1-3：recoverUnsettledQuotaHandles 取 max(handleKnown, attemptKnown)，且 recordFinish 先锁 task 再更新 attempt。
    const now = new Date("2026-12-15T12:00:00.000Z");
    const makeSessionQuery = (handler: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number }>): PostgresQueryFn => {
      const fn = (async (sql: string, params?: unknown[]) => handler(sql, params)) as PostgresQueryFn;
      fn.withSession = async <T>(run: (sessionQ: PostgresQueryFn) => Promise<T>) => run(fn);
      return fn;
    };
    const finishLockOrder: string[] = [];
    const orderLedger = new CollectorLedger(makeSessionQuery(async (sql) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("collector_task") && s.includes("FOR UPDATE")) finishLockOrder.push("lock_task");
      if (s.includes("UPDATE") && s.includes("collector_attempt")) finishLockOrder.push("update_attempt");
      if (s.includes("SELECT") && s.includes("collector_quota_handle") && s.includes("LEFT JOIN")) {
        return { rows: [{ handle_id: "h-max", attempt_id: "a-max", request_id: "r-max" }] };
      }
      if (s.includes("collector_attempt") && s.includes("WHERE attempt_id = $1 FOR UPDATE")) {
        return { rows: [{ attempt_id: "a-max", request_id: "r-max", result_class: "failed", known_used: 3, finished_at: new Date(now.getTime() - 1_000), page_in_flight: false }] };
      }
      if (s.includes("collector_task") && s.includes("WHERE request_id = $1 FOR UPDATE")) {
        return { rows: [{ request_id: "r-max", deadline: new Date(now.getTime() - 5_000), active_attempt: null, state: "failed" }] };
      }
      if (s.includes("collector_quota_handle") && s.includes("WHERE handle_id = $1 FOR UPDATE")) {
        return { rows: [{ handle_id: "h-max", reserved: 10, known_used: 1, settled: false, buckets: [{ id: "b" }], attempt_id: "a-max" }] };
      }
      return { rows: [], rowCount: 1 };
    }), "test");
    await orderLedger.recordFinish({
      handle: { request_id: "r-max", batch_id: "b-max", start_page: 1, ordinal: 1, attempt_id: "a-max" },
      calls: 3, execution: "started", ok: false, complete: false, now,
    });
    expect(finishLockOrder).toEqual(["lock_task", "update_attempt"]);
    const maxReleased: number[] = [];
    await orderLedger.recoverUnsettledQuotaHandles(now, async (_tx, _b, units) => { maxReleased.push(units); });
    expect(maxReleased).toEqual([7]);
  });

  it("[R4-16] 真实上游与客户端定时器超时写入 timedOut=true，连接拒绝与非法信封标记 timedOut=false", async () => {
    expect(new ProviderErrorFromTransport(Object.assign(new Error("The operation was aborted due to timeout"), { name: "AbortError" })).timedOut).toBe(true);
    expect(new ProviderErrorFromTransport(Object.assign(new Error("connect timeout"), { name: "ConnectTimeoutError", code: "ERR_CONNECT_TIMEOUT", connectTimedOut: true })).timedOut).toBe(true);
    expect(new ProviderErrorFromTransport(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })).timedOut).toBe(false);
    expect(new ProviderErrorFromTransport(new Error("collector response aborted")).timedOut).toBe(false);

    // 1) 客户端尝试定时器中断（AbortError） -> 写 endReason='COLLECTOR_CLIENT_TIMEOUT', timedOut=true
    const abortFinishes: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const abortClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000844",
        queryHash: () => "q-abort",
        recordStart: async (reqItem: CollectorRequest): Promise<CollectorTaskHandle> => ({
          request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000844", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id,
        }),
        markPageInFlight: vi.fn(async () => undefined),
        recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { abortFinishes.push(input); }),
      } as unknown as CollectorLedger,
      fetchImpl: (async () => {
        throw Object.assign(new Error("aborted by attempt timer"), { name: "AbortError" });
      }) as unknown as typeof fetch,
    });
    await expect(abortClient.collect("B", "/internal/v1/fixtures", buildCollectorRequest({
      node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    }), 25_000)).rejects.toThrow(/transport/i);
    expect(abortFinishes[0]).toMatchObject({ endReason: "COLLECTOR_CLIENT_TIMEOUT", timedOut: true });

    // 2) 非法信封 -> 明确先调用 markEnd('N_INVALID_ENVELOPE', false) 再 finishLedger
    const badFinishes: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const badEnvClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000845",
        queryHash: () => "q-badenv",
        recordStart: async (reqItem: CollectorRequest): Promise<CollectorTaskHandle> => ({
          request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000845", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id,
        }),
        markPageInFlight: vi.fn(async () => undefined),
        recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { badFinishes.push(input); }),
      } as unknown as CollectorLedger,
      fetchImpl: (async () => new Response("not-json-envelope", { status: 502 })) as unknown as typeof fetch,
    });
    await expect(badEnvClient.collect("B", "/internal/v1/fixtures", buildCollectorRequest({
      node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    }), 25_000)).rejects.toThrow(/invalid envelope/i);
    expect(badFinishes[0]).toMatchObject({ endReason: "N_INVALID_ENVELOPE", timedOut: false, execution: "unknown" });

    // 3) 上游 504 COLLECTOR_TIMEOUT execution="started" -> endReason='COLLECTOR_TIMEOUT', timedOut=true
    const timeout504Finishes: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const timeout504Client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      ledger: {
        batchIdFor: () => "00000000-0000-4000-8000-000000000846",
        queryHash: () => "q-504-started",
        recordStart: async (reqItem: CollectorRequest): Promise<CollectorTaskHandle> => ({
          request_id: reqItem.request_id, batch_id: "00000000-0000-4000-8000-000000000846", start_page: 1, ordinal: 1, attempt_id: reqItem.attempt_id,
        }),
        markPageInFlight: vi.fn(async () => undefined),
        recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => { timeout504Finishes.push(input); }),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(body, {
          ok: false, execution: "started", complete: false, calls: 1, data: null,
          error: { code: "COLLECTOR_TIMEOUT", stage: "budget", upstream_status: 504, retry_after_ms: null },
        })), { status: 504 });
      }) as unknown as typeof fetch,
    });
    await expect(timeout504Client.collect("B", "/internal/v1/fixtures", buildCollectorRequest({
      node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" },
    }), 25_000)).rejects.toThrow(/timeout/i);
    expect(timeout504Finishes[0]).toMatchObject({ endReason: "COLLECTOR_TIMEOUT", timedOut: true, execution: "started", calls: 1 });
  });

  it("T03 serializes season_id across BSD RemoteAdapter & searchTeamViaCollector paths, blocks invalid queries before routing/budget, and settles post-reserve failures once", async () => {
    const sentBodies: CollectorRequest[] = [];
    const logs: Array<Record<string, unknown>> = [];
    let currentCursor: string | null = "next-p2";
    const selectNode = vi.fn(async () => "B" as const);
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as CollectorRequest;
      sentBodies.push(body);
      if (currentCursor !== null && body.job === "fixtures" && body.query.mode === "range") {
        const next = currentCursor;
        currentCursor = null;
        return new Response(JSON.stringify(responseFor(body, {
          ok: true, execution: "started", complete: false, next_cursor: next, data: [], calls: 1,
        })), { status: 206 });
      }
      if (url.endsWith("/internal/v1/match")) {
        return new Response(JSON.stringify(responseFor(body, { data: null, calls: 1 })), { status: 200 });
      }
      return new Response(JSON.stringify(responseFor(body, { data: [], calls: 1 })), { status: 200 });
    });
    const fetchImpl = fetchSpy as unknown as typeof fetch;

    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      keyRefs: { bsd: "bsd#1" },
      selectNode,
      fetchImpl,
      log: (entry) => logs.push(entry),
    });
    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1"] });
    const faCup = { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026", target_season_id: "2026_2027" };
    const callNow = new Date("2026-12-18T12:00:00.000Z");

    // 1. season / range(含分页) / teams / fetchFixtureById / searchTeamViaCollector 均保留 season_id
    await adapter.fetchSeasonFixtures(faCup);
    await adapter.fetchFixturesByDateRange(faCup, "2026-06-30", "2026-07-01");
    await adapter.fetchTeams(faCup);
    await adapter.fetchFixtureById("evt-7", faCup);
    await searchTeamViaCollector(client, { league: faCup, name: "Arsenal", provider: "bsd" });

    expect(sentBodies.find((b) => b.query.mode === "season" && b.job === "fixtures")?.query).toEqual({
      league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" },
      season_id: "2026_2027",
      mode: "season",
    });
    const rangePages = sentBodies.filter((b) => b.query.mode === "range");
    expect(rangePages).toHaveLength(2);
    expect(rangePages[0]?.query.season_id).toBe("2026_2027");
    expect(rangePages[1]?.query.season_id).toBe("2026_2027");
    expect(sentBodies.find((b) => b.job === "teams")?.query.season_id).toBe("2026_2027");
    expect(sentBodies.find((b) => b.query.event_id === "evt-7")?.query.season_id).toBe("2026_2027");
    expect(sentBodies.find((b) => b.job === "search")?.query.season_id).toBe("2026_2027");

    // 2. 非法查询在 A 端拦截：resolveRoute/beforeRequest/HTTP 均不调用
    const beforeRequest = vi.fn(async () => ({ keyId: "bsd#1", reserved: 1, handleId: "h-never" }));
    const settleAttempt = vi.fn(async () => undefined);
    const httpCallsBefore = fetchSpy.mock.calls.length;
    const selectBefore = selectNode.mock.calls.length;
    const emptyCup = { league_id: "fa_cup", source_league_ref: "39", season_ref: "", target_season_id: "2026_2027" };
    await expect(adapter.fetchSeasonFixtures(emptyCup, {
      jobType: SyncJobType.FutureSchedule,
      serverNow: callNow,
      beforeRequest,
      settleAttempt,
    })).rejects.toSatisfy((err: unknown) =>
      err instanceof ProviderDataError && err.message.startsWith("INVALID_COLLECTOR_QUERY") && err.message.includes("query.league.season_ref"),
    );
    expect(beforeRequest).not.toHaveBeenCalled();
    expect(settleAttempt).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.length).toBe(httpCallsBefore);
    expect(selectNode.mock.calls.length).toBe(selectBefore);

    // 3. 预留后完整请求组装失败 -> 仅结算一次 execution="none", calls=0，且无 HTTP
    const badKeyAdapter = new RemoteAdapter(client, { source_id: "bsd", provider: "bsd", key_refs: ["invalid_key_ref"] });
    const settleOnce = vi.fn(async () => undefined);
    const beforeOk = vi.fn(async () => ({ keyId: "invalid_key_ref", reserved: 1, handleId: "h-post-reserve" }));
    await expect(badKeyAdapter.fetchSeasonFixtures(faCup, {
      jobType: SyncJobType.FutureSchedule,
      serverNow: callNow,
      beforeRequest: beforeOk,
      settleAttempt: settleOnce,
    })).rejects.toBeInstanceOf(ProviderDataError);
    expect(beforeOk).toHaveBeenCalledTimes(1);
    expect(settleOnce).toHaveBeenCalledTimes(1);
    expect(settleOnce).toHaveBeenCalledWith("h-post-reserve", { execution: "none", calls: 0 });
    expect(fetchSpy.mock.calls.length).toBe(httpCallsBefore);
  });

  it("T05 (A side) distinguishes valid 400 INVALID_REQUEST (execution=none, calls=0) from execution=none+calls=null N_INVALID_ENVELOPE", async () => {
    const fetchValid400 = vi.fn(async (_u: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(req, {
        ok: false,
        complete: false,
        execution: "none",
        calls: 0,
        data: null,
        error: { code: "INVALID_REQUEST", stage: "request", upstream_status: null, retry_after_ms: null },
      })), { status: 400 });
    }) as unknown as typeof fetch;

    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      fetchImpl: fetchValid400,
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "verify",
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, season_id: "2026_2027", mode: "season" },
    });
    await expect(client.collect("B", "/internal/v1/fixtures", req, 5000)).rejects.toSatisfy((err: unknown) =>
      err instanceof ProviderHttpError && err.status === 400 && err.message.includes("INVALID_REQUEST"),
    );

    const fetchNullCalls = vi.fn(async (_u: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(reqBody, {
        ok: false,
        complete: false,
        execution: "none",
        calls: null,
        data: null,
        error: { code: "INVALID_REQUEST", stage: "request", upstream_status: null, retry_after_ms: null },
      })), { status: 400 });
    }) as unknown as typeof fetch;
    const nullClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      fetchImpl: fetchNullCalls,
    });
    await expect(nullClient.collect("B", "/internal/v1/fixtures", req, 5000)).rejects.toSatisfy((err: unknown) =>
      err instanceof ProviderDataError && err.message.includes("N_INVALID_ENVELOPE"),
    );
    expect(validateCollectorEnvelope(
      responseFor(req, { ok: false, complete: false, execution: "none", calls: 0, data: null, error: { code: "INVALID_REQUEST", stage: "request", upstream_status: null, retry_after_ms: null } }),
      { request_id: req.request_id, attempt_id: req.attempt_id, node: "B", provider: "bsd", max_calls: req.max_calls },
      400,
    )).toBe(true);
  });

  it("T07 runs A -> B CollectorService -> mock BSD end-to-end for fa_cup 2026_2027 and never touches C in A+B when B is down", async () => {
    const bsdUrls: string[] = [];
    const callNow = new Date("2026-08-15T12:00:00.000Z");
    const service = new CollectorService(loadCollectorConfig({
      NODE_ID: "B",
      COLLECTOR_AUTH_TOKEN: "tok-b",
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_SYNC_LEAGUES: "fa_cup",
      FOOTBALL_SYNC_PROFILE: "test",
      FOOTBALL_PROVIDER_KEY_BSD: "bsd-key",
    }), {
      now: () => callNow,
      fetchImpl: (async (url: string | URL | Request) => {
        bsdUrls.push(String(url));
        return new Response(JSON.stringify({
          count: 1,
          next: null,
          results: [{
            id: 90901,
            utcDate: "2026-08-20T15:00:00Z",
            status: "SCHEDULED",
            homeTeam: { id: 1001, name: "Arsenal" },
            awayTeam: { id: 1002, name: "Chelsea" },
            score: { fullTime: { home: null, away: null } },
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });

    let bAvailable = true;
    const opsStore = {
      getLatestConfig: async () => ({ version: 1, body: OPS_CONFIG_DEFAULTS, actor: "t", reason: "t", created_at: callNow }),
      getRoute: async () => ({
        config_version: 1,
        epoch: 1,
        active_node: "B" as const,
        mode: "auto" as const,
        switched_at: callNow,
        lease_owner: "ops",
        lease_until: new Date(callNow.getTime() + 60_000),
        drill_state: null,
      }),
      listHealthAll: async () => [
        { node: "B" as const, state: (bAvailable ? "healthy" : "isolated") as "healthy" | "isolated", failure_count: 0, healthy_since: callNow, blocked_until: null, trial_id: null, last_success: callNow, observed_at: callNow },
        { node: "C" as const, state: "healthy" as const, failure_count: 0, healthy_since: callNow, blocked_until: null, trial_id: null, last_success: callNow, observed_at: callNow },
      ],
      listLatestProcesses: async () => [{ node: "A" as const, role: "ops" as const, heartbeat_at: callNow }],
    } as unknown as OpsStore;
    const selector = new LocalRouteSelector(
      opsStore,
      { COLLECTOR_B_URL: "https://collector-b.example.com", COLLECTOR_B_TOKEN: "tok-b" },
      { now: () => callNow },
    );

    const finishCalls: Array<Parameters<CollectorLedger["recordFinish"]>[0]> = [];
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000971",
      queryHash: () => "qhash-fa-cup-2026-2027",
      recordStart: async (req: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: req.request_id,
        batch_id: "00000000-0000-4000-8000-000000000971",
        start_page: 1,
        ordinal: 1,
        attempt_id: req.attempt_id,
      }),
      recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => {
        finishCalls.push(input);
        return "collected" as const;
      }),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    } as unknown as CollectorLedger;

    const requestLog: string[] = [];
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok-b" }],
      selectRoute: (p, j, opts) => selector.selectRoute(p, j, opts),
      onDispatchSettled: (n, t, o) => selector.releaseDispatch(n, o ?? "success", t),
      ledger,
      now: () => callNow,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        requestLog.push(url);
        const body = JSON.parse(String(init?.body)) as CollectorRequest;
        const handled = await service.handle(new URL(url).pathname, body);
        return new Response(JSON.stringify(handled.response), { status: handled.status });
      }) as unknown as typeof fetch,
    });
    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1"] });
    const rows = await adapter.fetchSeasonFixtures(
      { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026", target_season_id: "2026_2027" },
      { jobType: SyncJobType.FutureSchedule, serverNow: callNow },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fixture: { id: 90901 },
      collector_receipt: { job: "fixtures" },
    });
    expect(finishCalls).toHaveLength(1);
    expect(finishCalls[0]).toMatchObject({
      ok: true,
      complete: true,
      seasonId: "2026_2027",
      execution: "complete",
    });
    expect(bsdUrls.length).toBeGreaterThanOrEqual(1);
    expect(bsdUrls.some((u) => u.includes("league_id=39"))).toBe(true);

    // B 不可用时，A+B 配置绝不向 C 发请求，也不会抛出 "collector node unavailable: C"
    bAvailable = false;
    const beforeCalls = requestLog.length;
    await expect(
      adapter.fetchSeasonFixtures(
        { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026", target_season_id: "2026_2027" },
        { jobType: SyncJobType.FutureSchedule, serverNow: callNow },
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof ProviderHttpError && err.status === 503 && !err.message.includes("collector node unavailable: C"),
    );
    expect(requestLog.length).toBe(beforeCalls);
  });

  it("206 续页时即便剩余任务时间略低于 attempt_timeout_s 仍继续拉取下一页并在 task_timeout_s 内完成", async () => {
    let clockMs = Date.parse("2026-12-19T00:31:06.000Z");
    const budgetsSent: number[] = [];
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(clockMs),
      configSnapshotProvider: () => ({
        version: 1,
        body: { ...OPS_CONFIG_DEFAULTS, connect_timeout_s: 3, attempt_timeout_s: 12, task_timeout_s: 25 },
        loadedAtMs: clockMs,
        digest: "cfg-cont",
      }),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        budgetsSent.push(parsed.budget_ms);
        if (parsed.cursor === null) {
          // Simulate page 1 running slightly past 12s (leaving ~11.8s < attemptWindow=12s) + 2ms serialization margin
          clockMs += 13_200;
          return new Response(JSON.stringify(responseFor(parsed, {
            execution: "started",
            complete: false,
            calls: 4,
            data: [{ fixture: { id: 1 } }],
            next_cursor: "cursor-day-4",
          })), { status: 206 });
        }
        clockMs += 3_000;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete",
          complete: true,
          calls: 2,
          data: [{ fixture: { id: 2 } }],
          next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      budgetMs: 25_000,
      maxCalls: 17,
      query: {
        league: { league_id: "chinese_super_league", source_league_ref: "169", season_ref: "2026" },
        mode: "range",
        from: "2026-12-19",
        to: "2027-01-02",
      },
    });
    const res = await client.collect("B", "/internal/v1/fixtures", req, 25_000, {
      startedAtMs: clockMs,
      deadlineMs: clockMs + 25_000,
    });
    expect(res.complete).toBe(true);
    expect(res.data).toEqual([{ fixture: { id: 1 } }, { fixture: { id: 2 } }]);
    expect(budgetsSent).toEqual([12_000, 11_800]);
  });

  it("16.3 resets visitedCursors on node switch so restarting from page 1 can legitimately receive cursor C again, while same-batch loop still fails", async () => {
    let clockMs = Date.parse("2026-12-19T02:00:00.000Z");
    let bStep = 0;
    const client = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "tok" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "tok" },
      ],
      now: () => new Date(clockMs),
      configSnapshotProvider: () => ({
        version: 1,
        body: { ...OPS_CONFIG_DEFAULTS, connect_timeout_s: 1, attempt_timeout_s: 5, task_timeout_s: 20 },
        loadedAtMs: clockMs,
        digest: "cfg-switch",
      }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        if (url.includes("collector-b")) {
          bStep += 1;
          if (bStep === 1) {
            return new Response(JSON.stringify(responseFor(parsed, {
              execution: "started",
              complete: false,
              calls: 1,
              data: [{ fixture: { id: 1 } }],
              next_cursor: "cursor-C",
            })), { status: 206 });
          }
          return new Response(JSON.stringify(responseFor(parsed, {
            ok: false,
            complete: false,
            execution: "none",
            calls: 0,
            data: null,
            next_cursor: null,
            error: { code: "COLLECTOR_BUSY", stage: "queue", upstream_status: null, retry_after_ms: null },
          })), { status: 429 });
        }
        // Node C restarts from page 1 (cursor=null), legitimately returns cursor-C again, then finishes
        if (parsed.cursor === null) {
          return new Response(JSON.stringify(responseFor(parsed, {
            execution: "started",
            complete: false,
            calls: 1,
            data: [{ fixture: { id: 1 } }],
            next_cursor: "cursor-C",
          })), { status: 206 });
        }
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete",
          complete: true,
          calls: 1,
          data: [{ fixture: { id: 2 } }],
          next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      budgetMs: 20_000,
      maxCalls: 5,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-21" },
    });
    const res = await client.collect("B", "/internal/v1/fixtures", req, 20_000, {
      startedAtMs: clockMs,
      deadlineMs: clockMs + 20_000,
    });
    expect(res.complete).toBe(true);
    expect(res.data).toEqual([{ fixture: { id: 1 } }, { fixture: { id: 2 } }]);

    // Same-batch cursor loop C -> D -> C must still fail
    let step = 0;
    const loopClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(clockMs),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        step += 1;
        const nextCursor = step === 1 ? "cursor-C" : step === 2 ? "cursor-D" : "cursor-C";
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "started",
          complete: false,
          calls: 1,
          data: [],
          next_cursor: nextCursor,
        })), { status: 206 });
      }) as unknown as typeof fetch,
    });
    await expect(
      loopClient.collect("B", "/internal/v1/fixtures", req, 20_000, {
        startedAtMs: clockMs,
        deadlineMs: clockMs + 20_000,
      }),
    ).rejects.toThrow(/cursor loop/i);
  });

  it("16.2 rejects final response when completedAt >= pageExpiresAt and marks ledger failed without returning expired combined", async () => {
    const startMs = Date.parse("2026-12-19T02:00:00.000Z");
    let clockMs = startMs;
    const finishCalls: Array<{ ok: boolean; complete: boolean }> = [];
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000899",
      queryHash: () => "qhash-exp",
      findActiveBatch: async () => null,
      recordStart: async (r: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: r.request_id,
        batch_id: "00000000-0000-4000-8000-000000000899",
        start_page: 1,
        ordinal: 1,
        attempt_id: r.attempt_id,
      }),
      recordPage: vi.fn(async () => undefined),
      recordFinish: vi.fn(async (input: { ok: boolean; complete: boolean }) => {
        finishCalls.push({ ok: input.ok, complete: input.complete });
        return "expired" as const;
      }),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    } as unknown as CollectorLedger;

    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(clockMs),
      ledger,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        // Advance clock past the 10-minute page TTL before final completion
        clockMs = startMs + 10 * 60_000;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete",
          complete: true,
          calls: 2,
          data: [{ fixture: { id: 99 } }],
          next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      budgetMs: 20_000,
      maxCalls: 5,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
    });
    await expect(
      client.collect("B", "/internal/v1/fixtures", req, 20_000, {
        startedAtMs: startMs,
        deadlineMs: startMs + 20_000,
      }),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof Error
      && err.name === "ProviderBatchExpiredError"
      && (err as { code?: string }).code === "PROVIDER_BATCH_EXPIRED"
      && (err as { deferReason?: string }).deferReason === "batch_expired"
      && err.message.includes("expired before completion")
      && (err as { collectorCalls?: number }).collectorCalls === 2
      && (err as { collectorExecution?: string }).collectorExecution === "complete"
    );
    expect(finishCalls.length).toBeGreaterThanOrEqual(1);
    expect(finishCalls.every((c) => c.ok === false && c.complete === false)).toBe(true);
  });

  it("17.2 settleAttempt advancing clock across pageExpiresAt throws ProviderBatchExpiredError and settles calls once", async () => {
    const startMs = Date.parse("2026-12-19T02:00:00.000Z");
    let clockMs = startMs;
    const settleAttempt = vi.fn(async () => {
      // Simulate clock crossing the 10-minute batch expiry during quota settlement
      clockMs = startMs + 10 * 60_000 + 1;
    });
    const finishCalls: Array<{ ok: boolean; complete: boolean; resultPayload?: unknown }> = [];
    const ledger = {
      batchIdFor: () => "00000000-0000-4000-8000-000000000901",
      queryHash: () => "qhash-17-2",
      findActiveBatch: async () => null,
      recordStart: async (r: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: r.request_id,
        batch_id: "00000000-0000-4000-8000-000000000901",
        start_page: 1,
        ordinal: 1,
        attempt_id: r.attempt_id,
      }),
      recordPage: vi.fn(async () => undefined),
      recordFinish: vi.fn(async (input: { ok: boolean; complete: boolean; resultPayload?: unknown }) => {
        finishCalls.push({ ok: input.ok, complete: input.complete, resultPayload: input.resultPayload });
        return input.ok && input.complete ? "collected" as const : "expired" as const;
      }),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    } as unknown as CollectorLedger;

    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(clockMs),
      ledger,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete",
          complete: true,
          calls: 3,
          data: [{ fixture: { id: 123 } }],
          next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      budgetMs: 20_000,
      maxCalls: 5,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
    });

    await expect(
      client.collect("B", "/internal/v1/fixtures", req, 20_000, {
        startedAtMs: startMs,
        deadlineMs: startMs + 20_000,
        initialAttempt: { handleId: "h-17-2", keyId: "bsd#1", reserved: 5 },
        settleAttempt,
      }),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof Error
      && err.name === "ProviderBatchExpiredError"
      && (err as { collectorCalls?: number }).collectorCalls === 3
    );
    expect(settleAttempt).toHaveBeenCalledTimes(1);
    expect(settleAttempt).toHaveBeenCalledWith("h-17-2", { execution: "complete", calls: 3 });
  });

  it("17.4 resets scheduledAt to initialScheduledAt on batch restart after node switch", async () => {
    const t0201 = new Date("2026-12-19T02:01:00.000Z");
    const t0216Ms = Date.parse("2026-12-19T02:16:00.000Z");
    const recordStartScheduledAts: Array<{ node: string; scheduledAt: string }> = [];
    const reqHash = "hash-17-4";
    const batchIdOld = "00000000-0000-4000-8000-000000000902";
    const batchIdNew = "00000000-0000-4000-8000-000000000903";
    const ledger = {
      batchIdFor: (_r: CollectorRequest, scheduledAt: Date) =>
        scheduledAt.getTime() === t0201.getTime() ? batchIdOld : batchIdNew,
      queryHash: () => reqHash,
      // Step 2: 02:16 adopts open batch from 02:01 page 1
      findActiveBatch: async () => ({
        batch_id: batchIdOld,
        query_hash: reqHash,
        job: "fixtures",
        provider: "bsd",
        max_page_no: 1,
        scheduled_at: t0201,
        mapping_version: "map-17-4",
        pages: [{
          request_id: "00000000-0000-4000-8000-000000000910",
          page_no: 1,
          verified_rows: [{ fixture: { id: 1 } }],
          digest: createHash("sha256").update(JSON.stringify([{ fixture: { id: 1 } }])).digest("hex"),
          next_cursor: "cursor-page-2",
          node: "B",
          key_ref: "bsd#1",
          cursor_scope: "node_session",
          expires_at: new Date(t0216Ms + 30 * 60_000),
          mapping_version: "map-17-4",
        }],
      }),
      recordStart: async (r: CollectorRequest, opts: { scheduled_at: Date; batch_id: string }): Promise<CollectorTaskHandle> => {
        recordStartScheduledAts.push({ node: r.node, scheduledAt: opts.scheduled_at.toISOString() });
        return {
          request_id: r.request_id,
          batch_id: opts.batch_id,
          start_page: 1,
          ordinal: recordStartScheduledAts.length,
          attempt_id: r.attempt_id,
        };
      },
      deletePages: vi.fn(async () => undefined),
      recordPage: vi.fn(async () => undefined),
      recordFinish: vi.fn(async () => "collected" as const),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    } as unknown as CollectorLedger;

    let callIndex = 0;
    const client = new RemoteCollectorClient({
      nodes: [
        { node: "B", baseUrl: "https://collector-b.example.com", token: "tok" },
        { node: "C", baseUrl: "https://collector-c.example.com", token: "tok" },
      ],
      now: () => new Date(t0216Ms),
      mappingVersion: "map-17-4",
      ledger,
      configSnapshotProvider: () => ({
        version: 1,
        body: { ...OPS_CONFIG_DEFAULTS, connect_timeout_s: 1, attempt_timeout_s: 5, task_timeout_s: 20 },
        loadedAtMs: t0216Ms,
        digest: "cfg-17-4",
      }),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        callIndex += 1;
        // Step 3: B returns COLLECTOR_BUSY (execution=none) -> switch to C and resetBatchState
        if (callIndex === 1) {
          return new Response(JSON.stringify(responseFor(parsed, {
            ok: false,
            execution: "none",
            complete: false,
            calls: 0,
            data: null,
            next_cursor: null,
            error: { code: "COLLECTOR_BUSY", stage: "queue", upstream_status: null, retry_after_ms: null },
          })), { status: 429 });
        }
        // Step 4: C restarts from page 1 and completes
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete",
          complete: true,
          calls: 1,
          data: [{ fixture: { id: 2 } }],
          next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      budgetMs: 20_000,
      maxCalls: 5,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
    });
    const res = await client.collect("B", "/internal/v1/fixtures", req, 20_000, {
      startedAtMs: t0216Ms,
      deadlineMs: t0216Ms + 20_000,
    });
    expect(res.complete).toBe(true);
    // Adopted segment used 02:01; restarted batch on node C MUST use 02:16 (NOT 02:01)
    expect(recordStartScheduledAts).toEqual([
      { node: "B", scheduledAt: "2026-12-19T02:01:00.000Z" },
      { node: "C", scheduledAt: "2026-12-19T02:16:00.000Z" },
    ]);
  });

  it("[A01] stale attempt losing ownership gets ProviderStaleAttemptError on both 200 and 206 without delivering or claiming resumable", async () => {
    const startMs = Date.parse("2026-12-19T02:00:00.000Z");
    const makeLedger = (finishOutcome: "stale_attempt" | "failed" | "unknown" | "partial") => ({
      batchIdFor: () => "00000000-0000-4000-8000-00000000a011",
      queryHash: () => "qhash-a01",
      findActiveBatch: async () => null,
      recordStart: async (r: CollectorRequest): Promise<CollectorTaskHandle> => ({
        request_id: r.request_id,
        batch_id: "00000000-0000-4000-8000-00000000a011",
        start_page: 1,
        ordinal: 1,
        attempt_id: r.attempt_id,
      }),
      recordPage: vi.fn(async () => undefined),
      recordFinish: vi.fn(async () => finishOutcome),
      settleQuotaHandle: vi.fn(async () => ({ already: false, missing: true, settlementState: "settled", releaseUnits: 0 })),
    }) as unknown as CollectorLedger;

    const req = buildCollectorRequest({
      node: "B",
      provider: "bsd",
      keyRef: "bsd#1",
      job: "fixtures",
      budgetMs: 20_000,
      maxCalls: 1,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
    });

    // 1) Final 200 returning stale_attempt -> throws ProviderStaleAttemptError, does NOT deliver
    const client200 = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(startMs),
      ledger: makeLedger("stale_attempt"),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete",
          complete: true,
          calls: 1,
          data: [{ fixture: { id: 1 } }],
          next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await expect(
      client200.collect("B", "/internal/v1/fixtures", req, 20_000, { startedAtMs: startMs, deadlineMs: startMs + 20_000 }),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof Error
      && err.name === "ProviderStaleAttemptError"
      && (err as { code?: string }).code === "PROVIDER_STALE_ATTEMPT"
      && (err as { deferReason?: string }).deferReason === "stale_attempt"
      && (err as { collectorCalls?: number }).collectorCalls === 1,
    );

    // 2) Final 200 returning unconfirmed outcomes (failed/unknown/partial) -> blocks delivery
    for (const outcome of ["failed", "unknown", "partial"] as const) {
      const clientUnconfirmed = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
        now: () => new Date(startMs),
        ledger: makeLedger(outcome),
        fetchImpl: (async (_url: string, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
          return new Response(JSON.stringify(responseFor(parsed, {
            execution: "complete",
            complete: true,
            calls: 1,
            data: [{ fixture: { id: 1 } }],
            next_cursor: null,
          })), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await expect(
        clientUnconfirmed.collect("B", "/internal/v1/fixtures", req, 20_000, { startedAtMs: startMs, deadlineMs: startMs + 20_000 }),
      ).rejects.toThrow(/finish unconfirmed/);
    }

    // 3) 206 partial exit returning stale_attempt -> throws ProviderStaleAttemptError (NOT ProviderPartialProgressError)
    const client206 = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(startMs),
      ledger: makeLedger("stale_attempt"),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "started",
          complete: false,
          calls: 1,
          data: [{ fixture: { id: 2 } }],
          next_cursor: "next-cursor-a01",
        })), { status: 206 });
      }) as unknown as typeof fetch,
    });
    await expect(
      client206.collect("B", "/internal/v1/fixtures", req, 20_000, { startedAtMs: startMs, deadlineMs: startMs + 20_000 }),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof Error
      && err.name === "ProviderStaleAttemptError"
      && (err as { code?: string }).code === "PROVIDER_STALE_ATTEMPT"
      && (err as { deferReason?: string }).deferReason === "stale_attempt",
    );

    // 4) 206 partial exit returning non-deferred ("partial") -> MUST NOT emit ProviderPartialProgressError
    const client206Partial = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => new Date(startMs),
      ledger: makeLedger("partial"),
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "started",
          complete: false,
          calls: 1,
          data: [{ fixture: { id: 3 } }],
          next_cursor: "next-cursor-a01-b",
        })), { status: 206 });
      }) as unknown as typeof fetch,
    });
    await expect(
      client206Partial.collect("B", "/internal/v1/fixtures", req, 20_000, { startedAtMs: startMs, deadlineMs: startMs + 20_000 }),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof Error && err.name !== "ProviderPartialProgressError",
    );
  });

  it("[A03] CollectorLedger.recordFinish distinguishes applied vs collected, protects winner from late attempt, and rejects digest mismatch", async () => {
    const now = new Date("2026-12-19T02:00:00.000Z");
    const taskState = {
      request_id: "00000000-0000-4000-8000-00000000a031",
      job: "fixtures",
      active_attempt: "attempt-b",
      state: "collected",
      batch_id: "batch-a03",
      deadline: new Date(now.getTime() + 60_000),
      start_page: 1,
    };
    let resultRow: { attempt_id: string; state: "collected" | "applied"; digest: string; expires_at: Date } = {
      attempt_id: "attempt-b",
      state: "collected",
      digest: "digest-b",
      expires_at: new Date(now.getTime() + 60_000),
    };
    const attemptUpdates: Array<{ attemptId: string; calls: number | null }> = [];
    const makeLedger = () => {
      const fn = (async (sql: string, params?: unknown[]) => {
        const s = sql.replace(/\s+/g, " ").trim();
        if (s.includes("SELECT clock_timestamp()")) return { rows: [{ db_now: now }], rowCount: 1 };
        if (s.includes("collector_task") && s.includes("FOR UPDATE")) {
          return { rows: [{ ...taskState }], rowCount: 1 };
        }
        if (s.includes("UPDATE") && s.includes("collector_attempt")) {
          attemptUpdates.push({ attemptId: String(params?.[0]), calls: (params?.[1] ?? null) as number | null });
          return { rows: [], rowCount: 1 };
        }
        if (s.includes("SELECT attempt_id, state, digest") && s.includes("collector_result")) {
          return { rows: [{ ...resultRow }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as PostgresQueryFn;
      fn.withSession = async <T>(run: (sq: PostgresQueryFn) => Promise<T>) => run(fn);
      return new CollectorLedger(fn, "test");
    };

    const ledger = makeLedger();
    // Late attempt A loses to winner B -> returns stale_attempt while recording A's own calls
    const lateA = await ledger.recordFinish({
      handle: { request_id: taskState.request_id, batch_id: taskState.batch_id, start_page: 1, ordinal: 1, attempt_id: "attempt-a" },
      calls: 4, execution: "complete", ok: true, complete: true, resultDigest: "digest-a", now,
    });
    expect(lateA).toBe("stale_attempt");
    expect(attemptUpdates[0]).toEqual({ attemptId: "attempt-a", calls: 4 });

    // Winner B replay with same digest -> collected
    const replayB = await ledger.recordFinish({
      handle: { request_id: taskState.request_id, batch_id: taskState.batch_id, start_page: 1, ordinal: 1, attempt_id: "attempt-b" },
      calls: 2, execution: "complete", ok: true, complete: true, resultDigest: "digest-b", now,
    });
    expect(replayB).toBe("collected");

    // Winner B replay with different digest -> rejected (failed)
    const mismatchB = await ledger.recordFinish({
      handle: { request_id: taskState.request_id, batch_id: taskState.batch_id, start_page: 1, ordinal: 1, attempt_id: "attempt-b" },
      calls: 2, execution: "complete", ok: true, complete: true, resultDigest: "digest-wrong", now,
    });
    expect(mismatchB).toBe("failed");

    // When B is already applied -> returns "applied" and late A still gets "stale_attempt"
    taskState.state = "applied";
    resultRow = { attempt_id: "attempt-b", state: "applied", digest: "digest-b", expires_at: new Date(now.getTime() + 60_000) };
    const appliedB = await ledger.recordFinish({
      handle: { request_id: taskState.request_id, batch_id: taskState.batch_id, start_page: 1, ordinal: 1, attempt_id: "attempt-b" },
      calls: 2, execution: "complete", ok: true, complete: true, resultDigest: "digest-b", now,
    });
    expect(appliedB).toBe("applied");

    // RemoteCollectorClient marks final 200 with finishOutcome="applied" as collector_cache_state="applied"
    const appliedClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      now: () => now,
      ledger: {
        batchIdFor: () => taskState.batch_id,
        queryHash: () => "qhash-a03",
        findActiveBatch: async () => null,
        recordStart: async (r: CollectorRequest): Promise<CollectorTaskHandle> => ({
          request_id: r.request_id, batch_id: taskState.batch_id, start_page: 1, ordinal: 1, attempt_id: r.attempt_id,
        }),
        recordFinish: vi.fn(async () => "applied" as const),
      } as unknown as CollectorLedger,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
        return new Response(JSON.stringify(responseFor(parsed, {
          execution: "complete", complete: true, calls: 1, data: [{ fixture: { id: 1 } }], next_cursor: null,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const req = buildCollectorRequest({
      node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 1,
      query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
    });
    const appliedRes = await appliedClient.collect("B", "/internal/v1/fixtures", req, 20_000, { startedAtMs: now.getTime(), deadlineMs: now.getTime() + 20_000 });
    expect((appliedRes as unknown as { collector_cache_state?: string }).collector_cache_state).toBe("applied");
  });

  it("[A04] accounts 6+8=14 calls identically on legacy callback and new settle path, and keeps unknown usage null", async () => {
    const startMs = Date.parse("2026-12-19T02:00:00.000Z");
    const run6Plus8 = async (useUnknown: boolean) => {
      const settled: Array<{ handleId: string; execution: string; calls: number | null }> = [];
      const finishCalls: Array<{ execution: string; calls: number | null }> = [];
      let callIdx = 0;
      const client = new RemoteCollectorClient({
        nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
        now: () => new Date(startMs),
        ledger: {
          batchIdFor: () => "00000000-0000-4000-8000-00000000a041",
          queryHash: () => "qhash-a04",
          findActiveBatch: async () => null,
          recordStart: async (r: CollectorRequest): Promise<CollectorTaskHandle> => ({
            request_id: r.request_id, batch_id: "00000000-0000-4000-8000-00000000a041", start_page: 1, ordinal: 1, attempt_id: r.attempt_id,
          }),
          recordPage: vi.fn(async () => undefined),
          recordFinish: vi.fn(async (input: Parameters<CollectorLedger["recordFinish"]>[0]) => {
            finishCalls.push({ execution: input.execution, calls: input.calls });
            return "collected" as const;
          }),
        } as unknown as CollectorLedger,
        fetchImpl: (async (_url: string, init?: RequestInit) => {
          callIdx += 1;
          const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
          if (callIdx === 1) {
            return new Response(JSON.stringify(responseFor(parsed, {
              execution: "started", complete: false, calls: 6, data: [{ fixture: { id: 1 } }], next_cursor: "page-2",
            })), { status: 206 });
          }
          return new Response(JSON.stringify(responseFor(parsed, {
            execution: "complete", complete: true, calls: useUnknown ? null : 8, data: [{ fixture: { id: 2 } }], next_cursor: null,
          })), { status: 200 });
        }) as unknown as typeof fetch,
      });
      const req = buildCollectorRequest({
        node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 20,
        query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
      });
      const res = await client.collect("B", "/internal/v1/fixtures", req, 25_000, {
        startedAtMs: startMs,
        deadlineMs: startMs + 25_000,
        initialAttempt: { handleId: "h-a04", keyId: "bsd#1", reserved: 20 },
        settleAttempt: async (handleId, outcome) => { settled.push({ handleId, ...outcome }); },
      });
      return { res, settled, finishCalls };
    };

    const known = await run6Plus8(false);
    expect(known.res.calls).toBe(14);
    expect(known.settled).toEqual([{ handleId: "h-a04", execution: "complete", calls: 14 }]);
    expect(known.finishCalls).toEqual([{ execution: "complete", calls: 14 }]);

    const unknown = await run6Plus8(true);
    expect(unknown.res.calls).toBeNull();
    expect(unknown.settled).toEqual([{ handleId: "h-a04", execution: "unknown", calls: null }]);
    expect(unknown.finishCalls).toEqual([{ execution: "unknown", calls: null }]);
  });

  it("[A06] batch reuse enforces digest/mapping/session compatibility while ignoring unrelated config fields, and rejects same-batch cursor loop", async () => {
    const t0 = new Date("2026-12-19T02:00:00.000Z");
    const rows = [{ fixture: { id: 10 } }];
    const goodDigest = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    const makeBatch = (overrides: Record<string, unknown> = {}) => {
      const mappingVersion = typeof overrides.mapping_version === "string" || overrides.mapping_version === null
        ? overrides.mapping_version
        : "map-v1";
      return {
        batch_id: "00000000-0000-4000-8000-00000000a061",
        max_page_no: 1,
        scheduled_at: t0,
        mapping_version: mappingVersion,
        pages: [{
          page_no: 1,
          request_id: "00000000-0000-4000-8000-00000000a062",
          next_cursor: "cursor-p2",
          verified_rows: rows,
          digest: goodDigest,
          expires_at: new Date(t0.getTime() + 30 * 60_000),
          cursor_scope: "node_session",
          node: "B",
          key_ref: "bsd#1",
          mapping_version: mappingVersion,
          ...overrides,
        }],
      };
    };

    const runWithBatch = async (
      batch: ReturnType<typeof makeBatch>,
      node: "B" | "C",
      mappingVersion: string,
      nextCursor: string | null = null,
    ) => {
      const sentCursors: Array<string | null> = [];
      const client = new RemoteCollectorClient({
        nodes: [
          { node: "B", baseUrl: "https://collector-b.example.com", token: "tok" },
          { node: "C", baseUrl: "https://collector-c.example.com", token: "tok" },
        ],
        now: () => t0,
        mappingVersion,
        ledger: {
          batchIdFor: () => "00000000-0000-4000-8000-00000000a069",
          queryHash: () => "qhash-a06",
          findActiveBatch: async () => batch,
          recordStart: async (r: CollectorRequest, opts: { batch_id: string }): Promise<CollectorTaskHandle> => ({
            request_id: r.request_id, batch_id: opts.batch_id, start_page: 1, ordinal: 1, attempt_id: r.attempt_id,
          }),
          recordPage: vi.fn(async () => undefined),
          recordFinish: vi.fn(async () => "collected" as const),
        } as unknown as CollectorLedger,
        fetchImpl: (async (_url: string, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
          sentCursors.push(parsed.cursor);
          if (nextCursor !== null) {
            return new Response(JSON.stringify(responseFor(parsed, {
              execution: "started", complete: false, calls: 1, data: [{ fixture: { id: 11 } }], next_cursor: nextCursor,
            })), { status: 206 });
          }
          return new Response(JSON.stringify(responseFor(parsed, {
            execution: "complete", complete: true, calls: 1, data: [{ fixture: { id: 11 } }], next_cursor: null,
          })), { status: 200 });
        }) as unknown as typeof fetch,
      });
      const req = buildCollectorRequest({
        node, provider: "bsd", keyRef: "bsd#1", job: "fixtures", maxCalls: 5,
        query: { league: { league_id: "fa_cup", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-19", to: "2026-12-19" },
      });
      const res = await client.collect(node, "/internal/v1/fixtures", req, 20_000, { startedAtMs: t0.getTime(), deadlineMs: t0.getTime() + 20_000 });
      return { sentCursors, res };
    };

    // Compatible batch on same node/mapping reuses page 1 and resumes from cursor-p2
    const reused = await runWithBatch(makeBatch({ mapping_version: "map-v1" }), "B", "map-v1");
    expect(reused.sentCursors).toEqual(["cursor-p2"]);

    // Missing digest isolates old batch (restarts with cursor=null)
    const missingDigest = await runWithBatch(makeBatch({ digest: "" }), "B", "map-v1");
    expect(missingDigest.sentCursors).toEqual([null]);

    // Mapping version change isolates old batch
    const mappingChanged = await runWithBatch(makeBatch({ mapping_version: "map-v1" }), "B", "map-v2");
    expect(mappingChanged.sentCursors).toEqual([null]);

    // Session/node change isolates old batch
    const nodeChanged = await runWithBatch(makeBatch({ mapping_version: "map-v1" }), "C", "map-v1");
    expect(nodeChanged.sentCursors).toEqual([null]);

    // Same-batch cursor loop rejected
    await expect(runWithBatch(makeBatch({ mapping_version: "map-v1" }), "B", "map-v1", "cursor-p2")).rejects.toThrow(/cursor loop/i);
  });
});
