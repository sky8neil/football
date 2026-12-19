import { describe, expect, it, vi } from "vitest";
import { SyncJobType } from "../domain/enums.js";
import { CollectorService } from "../collector/service.js";
import { loadCollectorConfig } from "../collector/config.js";
import { InMemoryProviderUsageStore, ProviderBudget } from "../provider/budget.js";
import { ProviderRegistry } from "../provider/registry.js";
import { RemoteAdapter, RemoteCollectorClient } from "../provider/remote-client.js";
import { loadProviderSources } from "../provider/sources.js";
import { ProviderHttpError } from "../provider/http.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import type { CollectorLedger } from "../provider/collector-ledger.js";
import type { ProviderUsageBucket } from "../provider/budget.js";
import type { CollectorRequest, CollectorResponse } from "../shared/collector-contract.js";

function collectorResponseFor(req: CollectorRequest): Response {
  const body: CollectorResponse = {
    protocol: 1,
    request_id: req.request_id,
    attempt_id: req.attempt_id,
    node: req.node,
    provider: req.provider,
    ok: true,
    execution: "complete",
    calls: 1,
    observed_at: "2026-12-15T10:00:00.000Z",
    elapsed_ms: 10,
    upstream_ms: 5,
    complete: true,
    data: [],
    error: null,
    next_cursor: null,
    rate_limit: null,
    cache_status: "fresh",
  };
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("[P1-02] BSD 组合头经真实链路生效", () => {
  it("transport → collector 响应 → registry 回调后 T+119s 计划为 0，T+120s 可重新计划", async () => {
    const start = new Date("2026-12-15T12:00:00.000Z");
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
      fetchImpl: (async () => new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json", RateLimit: "requests; r=0; t=120" },
      })) as unknown as typeof fetch,
    });

    const captured: { response: CollectorResponse | null } = { response: null };
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "secret-token" }],
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as CollectorRequest;
        const result = await service.handle(new URL(url).pathname, request);
        captured.response = result.response;
        return new Response(JSON.stringify(result.response), { status: result.status });
      }) as unknown as typeof fetch,
      now: () => new Date(nowMs),
    });
    const config = loadProviderSources({
      FOOTBALL_COLLECTOR_MODE: "remote",
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_REFS_BSD: "bsd#1",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const registry = new ProviderRegistry({
      config,
      budget,
      remoteClient,
      now: () => new Date(nowMs),
      minimumGapMs: 0,
    });

    await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-15",
      dateTo: "2026-12-15",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    });

    expect(captured.response?.rate_limit).toEqual({
      limit: null,
      remaining: 0,
      reset_at: new Date(start.getTime() + 120_000).toISOString(),
      scope: "key",
    });
    const resetAt = new Date(start.getTime() + 120_000);
    await expect(budget.remoteReservationPlan(
      "bsd",
      SyncJobType.FutureSchedule,
      new Date(start.getTime() + 119_000),
      "bsd#1",
      "premier_league",
      10,
    )).resolves.toMatchObject({ units: 0, reason: "provider_quota", retry_at: resetAt });
    const afterReset = await budget.remoteReservationPlan(
      "bsd",
      SyncJobType.FutureSchedule,
      resetAt,
      "bsd#1",
      "premier_league",
      10,
    );
    expect(afterReset.units).toBeGreaterThan(0);
  });
});

describe("[P1-04] 并发排队超时结清首次预留", () => {
  it.each([false, true])("非账本/账本模式（ledger=%s）均不泄漏预留与派发记录", async (ledgerMode) => {
    const budgetNow = new Date("2026-12-15T12:00:00.000Z");
    const sourceConfig = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "test-bsd-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
    });
    const budget = new ProviderBudget(sourceConfig.sources, new InMemoryProviderUsageStore());

    let configCalls = 0;
    const recordStarts: Array<string | undefined> = [];
    const ledger = ledgerMode
      ? {
          batchIdFor: () => "00000000-0000-4000-8000-000000000124",
          queryHash: () => "p1-04-hash",
          recordStart: async (req: CollectorRequest, input: { quota?: { handle_id?: string } }) => {
            recordStarts.push(input.quota?.handle_id);
            return {
              request_id: req.request_id,
              batch_id: "00000000-0000-4000-8000-000000000124",
              start_page: 1,
              ordinal: 0,
              attempt_id: req.attempt_id,
            };
          },
          recordFinish: async (input?: { ok?: boolean; deferred?: boolean }) =>
            input?.ok ? "collected" as const : input?.deferred ? "deferred" as const : "failed" as const,
          markPageInFlight: async () => undefined,
        } as unknown as CollectorLedger
      : undefined;

    let fetchCalls = 0;
    let aRequest: CollectorRequest | null = null;
    let startedA!: () => void;
    const aStarted = new Promise<void>((resolve) => { startedA = resolve; });
    let releaseA!: (response: Response) => void;
    const aGate = new Promise<Response>((resolve) => { releaseA = resolve; });

    const settled: Array<{ handleId: string; outcome: { execution: string; calls: number | null } }> = [];
    const dispatchSettled: Array<{ node: string; token: string | null | undefined; outcome: string | undefined }> = [];
    let routeCalls = 0;
    const client = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "collector-token" }],
      selectRoute: async () => {
        routeCalls += 1;
        return {
          node: "B",
          allowed_key_refs: ["bsd#1"],
          route_epoch: 1,
          config_version: 1,
          token: `tok-${routeCalls}`,
          trial_id: null,
        };
      },
      configSnapshotProvider: () => {
        configCalls += 1;
        const taskSeconds = configCalls === 2 ? 0.08 : 0.6;
        return {
          version: 1,
          body: {
            ...OPS_CONFIG_DEFAULTS,
            concurrency: 1,
            connect_timeout_s: 0.05,
            attempt_timeout_s: taskSeconds,
            task_timeout_s: taskSeconds,
          },
          loadedAtMs: 0,
          digest: `p1-04-${configCalls}`,
        };
      },
      ...(ledger === undefined ? {} : { ledger }),
      onDispatchSettled: (node, token, outcome) => {
        dispatchSettled.push({ node, token, outcome });
      },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as CollectorRequest;
        fetchCalls += 1;
        if (fetchCalls === 1) {
          aRequest = request;
          startedA();
          return aGate;
        }
        return collectorResponseFor(request);
      }) as unknown as typeof fetch,
    });

    const adapter = new RemoteAdapter(client, { source_id: "bsd", provider: "bsd", key_refs: ["bsd#1"] });
    const league = { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" };
    const reservations = new Map<string, { buckets: ProviderUsageBucket[]; reserved: number }>();
    const optionsFor = (label: string) => ({
      jobType: SyncJobType.FutureSchedule,
      serverNow: budgetNow,
      beforeRequest: async () => {
        if (!ledgerMode) {
          const decision = await budget.acquireRemote("bsd", SyncJobType.FutureSchedule, budgetNow, "bsd#1", undefined, 1);
          if (!decision.allowed) throw new Error("unexpected reserve failure");
          reservations.set(`h-${label}`, { buckets: decision.buckets, reserved: decision.reserved });
        }
        return { keyId: "bsd#1", reserved: 1, handleId: `h-${label}` };
      },
      settleAttempt: async (handleId: string, outcome: { execution: string; calls: number | null }) => {
        settled.push({ handleId, outcome });
        if (!ledgerMode && outcome.execution === "none") {
          const reservation = reservations.get(handleId);
          if (reservation !== undefined) {
            reservations.delete(handleId);
            await budget.releaseRemote(reservation.buckets, reservation.reserved);
          }
        }
      },
    });

    const promiseA = adapter.fetchSeasonFixtures(league, optionsFor("a"));
    await aStarted;
    expect(fetchCalls).toBe(1);
    const beforeB = await budget.usageSnapshot(budgetNow);

    const promiseB = adapter.fetchSeasonFixtures(league, optionsFor("b"));
    await expect(promiseB).rejects.toBeInstanceOf(ProviderHttpError);

    expect(fetchCalls).toBe(1);
    expect(settled.filter((item) => item.handleId === "h-b")).toEqual([
      { handleId: "h-b", outcome: { execution: "none", calls: 0 } },
    ]);
    expect(settled.filter((item) => item.handleId === "h-a")).toEqual([]);
    await expect(budget.usageSnapshot(budgetNow)).resolves.toEqual(beforeB);
    expect(recordStarts).not.toContain("h-b");
    expect(dispatchSettled).toContainEqual({ node: "B", token: "tok-2", outcome: "not_executed" });

    releaseA(collectorResponseFor(aRequest!));
    await expect(promiseA).resolves.toEqual([]);
    expect(settled.filter((item) => item.handleId === "h-a")).toEqual([
      { handleId: "h-a", outcome: { execution: "complete", calls: 1 } },
    ]);
    expect(dispatchSettled).toContainEqual({ node: "B", token: "tok-1", outcome: "success" });

    const promiseC = adapter.fetchSeasonFixtures(league, optionsFor("c"));
    await expect(promiseC).resolves.toEqual([]);
    expect(fetchCalls).toBe(2);
    expect(settled.filter((item) => item.handleId === "h-c")).toEqual([
      { handleId: "h-c", outcome: { execution: "complete", calls: 1 } },
    ]);
    expect(recordStarts).not.toContain("h-b");
  });
});
