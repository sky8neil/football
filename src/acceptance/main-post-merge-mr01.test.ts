import { describe, expect, it, vi } from "vitest";
import { SyncJobType } from "../domain/enums.js";
import { CollectorService } from "../collector/service.js";
import { loadCollectorConfig } from "../collector/config.js";
import { InMemoryProviderUsageStore, ProviderBudget, ProviderBudgetDeferredError } from "../provider/budget.js";
import { InMemoryProviderKeyStateStore } from "../provider/key-pool.js";
import { ProviderRegistry } from "../provider/registry.js";
import { RemoteCollectorClient } from "../provider/remote-client.js";
import { loadProviderSources, type ProviderSourcesConfig } from "../provider/sources.js";
import { ProviderQuotaExceededError } from "../provider/http.js";
import type { CollectorRequest, CollectorResponse } from "../shared/collector-contract.js";

const T = new Date("2026-12-17T08:00:00.000Z");

function bsdRemoteConfig(twoKeys = true): ProviderSourcesConfig {
  const base = loadProviderSources({
    FOOTBALL_COLLECTOR_MODE: "remote",
    FOOTBALL_PROVIDER_SOURCES: "bsd",
    FOOTBALL_PROVIDER_KEY_REFS_BSD: "bsd#1",
    FOOTBALL_SYNC_LEAGUES: "premier_league",
    FOOTBALL_SYNC_PROFILE: "test",
  });
  if (!twoKeys) return base;
  const source = base.sources[0]!;
  return {
    ...base,
    sources: [{
      ...source,
      key_refs: ["bsd#1", "bsd#2"],
      api_keys: [source.api_keys[0]!, { ...source.api_keys[0]!, key_id: "bsd#2" }],
    }],
  };
}

function fdRemoteConfig(): ProviderSourcesConfig {
  const base = loadProviderSources({
    FOOTBALL_COLLECTOR_MODE: "remote",
    FOOTBALL_PROVIDER_SOURCES: "fd",
    FOOTBALL_PROVIDER_KEY_REFS_FD: "fd#1,fd#2",
    FOOTBALL_SYNC_LEAGUES: "premier_league",
    FOOTBALL_SYNC_PROFILE: "test",
  });
  const source = base.sources[0]!;
  return {
    ...base,
    sources: [{
      ...source,
      leagues: source.leagues.map((league) => ({
        ...league,
        roles: { schedule: "primary", kickoff: "primary", live: "secondary", result: "primary", reconcile: "reconcile" },
      })),
    }],
  };
}

function collectorErrorResponse(
  req: CollectorRequest,
  input: {
    code?: "P_RATE_LIMIT" | "COLLECTOR_BUSY";
    status?: number;
    rateLimit: CollectorResponse["rate_limit"];
    retryAfterMs: number | null;
  },
): Response {
  const code = input.code ?? "P_RATE_LIMIT";
  const body: CollectorResponse = {
    protocol: 1,
    request_id: req.request_id,
    attempt_id: req.attempt_id,
    node: req.node,
    provider: req.provider,
    ok: false,
    execution: "none",
    calls: 0,
    observed_at: T.toISOString(),
    elapsed_ms: 1,
    upstream_ms: 1,
    complete: false,
    data: null,
    error: {
      code,
      stage: code === "COLLECTOR_BUSY" ? "queue" : "upstream",
      upstream_status: code === "P_RATE_LIMIT" ? 429 : null,
      retry_after_ms: input.retryAfterMs,
    },
    next_cursor: null,
    rate_limit: input.rateLimit,
    cache_status: null,
  };
  return new Response(JSON.stringify(body), { status: input.status ?? (code === "COLLECTOR_BUSY" ? 429 : 502) });
}

describe("[MR-01] BSD 上游 429 恢复时间全链路", () => {
  it("真实解析→Collector→RemoteClient→Registry→预算计划：T+60/T+119 两 Key 为 0，T+120 可派发", async () => {
    let nowMs = T.getTime();
    let upstreamCalls = 0;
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
        upstreamCalls += 1;
        if (upstreamCalls === 1) {
          return new Response(JSON.stringify({}), {
            status: 429,
            headers: { "content-type": "application/json", RateLimit: "30;r=0;t=120" },
          });
        }
        return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
          status: 200,
          headers: { "content-type": "application/json", RateLimit: "30;r=10;t=120" },
        });
      }) as unknown as typeof fetch,
    });
    let capturedResponse: CollectorResponse | null = null;
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "secret-token" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: ["bsd#1"],
        route_epoch: 1,
        config_version: 1,
        token: "tok-mr01",
        trial_id: null,
      }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as CollectorRequest;
        const result = await service.handle(new URL(url).pathname, request);
        capturedResponse = result.response;
        return new Response(JSON.stringify(result.response), { status: result.status });
      }) as unknown as typeof fetch,
      now: () => new Date(nowMs),
    });
    const config = bsdRemoteConfig();
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const registry = new ProviderRegistry({
      config,
      budget,
      keyStateStore,
      remoteClient,
      now: () => new Date(nowMs),
      minimumGapMs: 0,
    });
    const query = {
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-17",
      dateTo: "2026-12-17",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    };

    const firstError = await registry.asClient().getFixtures(query).catch((caught: unknown) => caught);
    expect(firstError).toBeInstanceOf(ProviderQuotaExceededError);
    expect(upstreamCalls).toBe(1);
    expect(capturedResponse).toMatchObject({
      error: { code: "P_RATE_LIMIT", upstream_status: 429, retry_after_ms: 120_000 },
      rate_limit: { remaining: 0, reset_at: new Date(T.getTime() + 120_000).toISOString() },
    });
    expect((keyStateStore as unknown as { states: Map<string, { cooldown_until: Date | null }> }).states.get("bsd#1")?.cooldown_until)
      .toEqual(new Date(T.getTime() + 120_000));
    expect(budget.readRemoteQuota("bsd", undefined, T)).toEqual({
      remaining: 0,
      reset_at: new Date(T.getTime() + 120_000).toISOString(),
    });

    for (const offset of [60_000, 119_000]) {
      const checkAt = new Date(T.getTime() + offset);
      for (const keyId of ["bsd#1", "bsd#2"]) {
        await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, checkAt, keyId, "premier_league", 10))
          .resolves.toMatchObject({
            units: 0,
            retry_at: new Date(T.getTime() + 120_000),
          });
      }
    }
    nowMs = T.getTime() + 60_000;
    await expect(registry.asClient().getFixtures({ ...query, serverNow: new Date(nowMs) }))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    expect(upstreamCalls).toBe(1);

    const atReset = new Date(T.getTime() + 120_000);
    for (const keyId of ["bsd#1", "bsd#2"]) {
      const plan = await budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, atReset, keyId, "premier_league", 10);
      expect(plan.units).toBeGreaterThan(0);
    }
    nowMs = atReset.getTime();
    await expect(registry.asClient().getFixtures({ ...query, serverNow: atReset })).resolves.toEqual([]);
    expect(upstreamCalls).toBe(2);
  });

  it("[R2-01] 连续两次响应：估算点被明确 t=10 替换，T+10.999 两 Key 为 0，T+11 过期可派发", async () => {
    let nowMs = T.getTime();
    let upstreamCalls = 0;
    let secondResponse: CollectorResponse | null = null;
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
        upstreamCalls += 1;
        if (upstreamCalls === 1) {
          return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
            status: 200,
            headers: { "content-type": "application/json", RateLimit: "30;r=5" },
          });
        }
        if (upstreamCalls === 2) {
          return new Response(JSON.stringify({}), {
            status: 429,
            headers: { "content-type": "application/json", RateLimit: "30;r=0;t=10" },
          });
        }
        return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
          status: 200,
          headers: { "content-type": "application/json", RateLimit: "30;r=10;t=120" },
        });
      }) as unknown as typeof fetch,
    });
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "secret-token" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: ["bsd#1"],
        route_epoch: 1,
        config_version: 1,
        token: "tok-r2-01",
        trial_id: null,
      }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as CollectorRequest;
        const result = await service.handle(new URL(url).pathname, request);
        if (upstreamCalls === 2) secondResponse = result.response;
        return new Response(JSON.stringify(result.response), { status: result.status });
      }) as unknown as typeof fetch,
      now: () => new Date(nowMs),
    });
    const config = bsdRemoteConfig();
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const registry = new ProviderRegistry({
      config,
      budget,
      keyStateStore,
      remoteClient,
      now: () => new Date(nowMs),
      minimumGapMs: 0,
    });
    const query = {
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-17",
      dateTo: "2026-12-17",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    };

    await expect(registry.asClient().getFixtures(query)).resolves.toEqual([]);
    expect(upstreamCalls).toBe(1);
    expect(budget.readRemoteQuota("bsd", undefined, T)).toEqual({
      remaining: 5,
      reset_at: new Date(T.getTime() + 60_000).toISOString(),
    });

    const explicitReset = new Date(T.getTime() + 11_000);
    nowMs = T.getTime() + 1_000;
    const error = await registry.asClient().getFixtures({ ...query, serverNow: new Date(nowMs) }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderQuotaExceededError);
    expect(upstreamCalls).toBe(2);
    expect(secondResponse).toMatchObject({
      error: { code: "P_RATE_LIMIT", retry_after_ms: 10_000 },
      rate_limit: { remaining: 0, reset_at: explicitReset.toISOString() },
    });
    expect(budget.readRemoteQuota("bsd", undefined, new Date(nowMs))).toEqual({
      remaining: 0,
      reset_at: explicitReset.toISOString(),
    });

    const beforeReset = new Date(explicitReset.getTime() - 1);
    for (const keyId of ["bsd#1", "bsd#2"]) {
      await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, beforeReset, keyId, "premier_league", 10))
        .resolves.toMatchObject({ units: 0, retry_at: explicitReset });
    }
    nowMs = beforeReset.getTime();
    await expect(registry.asClient().getFixtures({ ...query, serverNow: beforeReset }))
      .rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    expect(upstreamCalls).toBe(2);

    expect(budget.readRemoteQuota("bsd", undefined, explicitReset)).toEqual({ remaining: null, reset_at: null });
    for (const keyId of ["bsd#1", "bsd#2"]) {
      const plan = await budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, explicitReset, keyId, "premier_league", 10);
      expect(plan.units).toBeGreaterThan(0);
    }
    nowMs = explicitReset.getTime();
    await expect(registry.asClient().getFixtures({ ...query, serverNow: explicitReset })).resolves.toEqual([]);
    expect(upstreamCalls).toBe(3);
  });

  it("[R2-01] 余额观测过期后独立长冷却仍阻止派发", async () => {
    const config = bsdRemoteConfig();
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const explicitReset = new Date(T.getTime() + 11_000);
    const longCooldown = new Date(T.getTime() + 180_000);
    budget.observeRemoteQuota("bsd", 5, null, T);
    budget.observeRemoteQuotaSnapshot("bsd", null, {
      remaining: 0,
      reset_at: explicitReset.toISOString(),
      scope: "source",
    }, new Date(T.getTime() + 1_000));
    await budget.blockSource("bsd", longCooldown, "existing_cooldown", undefined, new Date(T.getTime() + 1_000));
    expect(budget.readRemoteQuota("bsd", undefined, explicitReset)).toEqual({ remaining: null, reset_at: null });
    for (const keyId of ["bsd#1", "bsd#2"]) {
      await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, explicitReset, keyId, "premier_league", 10))
        .resolves.toMatchObject({ units: 0, reason: "provider_cooldown", retry_at: longCooldown });
    }
    const after = await budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, longCooldown, "bsd#1", "premier_league", 10);
    expect(after.units).toBeGreaterThan(0);
  });

  async function failureCase(input: {
    config: ProviderSourcesConfig;
    source: "bsd" | "fd";
    rateLimit: CollectorResponse["rate_limit"];
    retryAfterMs: number | null;
    existingCooldown?: Date;
    existingQuota?: { remaining: number; reset_at: Date };
    code?: "P_RATE_LIMIT" | "COLLECTOR_BUSY";
  }) {
    const budget = new ProviderBudget(input.config.sources, new InMemoryProviderUsageStore());
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const keyId = `${input.source}#1`;
    if (input.existingCooldown !== undefined) {
      await keyStateStore.save({
        key_id: keyId,
        status: "cooldown",
        cooldown_until: input.existingCooldown,
        network_errors: 0,
        last_error_code: "429",
        updated_at: T,
      });
    }
    if (input.existingQuota !== undefined) {
      budget.observeRemoteQuotaSnapshot(input.source, null, {
        remaining: input.existingQuota.remaining,
        reset_at: input.existingQuota.reset_at.toISOString(),
        scope: "source",
      }, T);
    }
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      return collectorErrorResponse(req, input);
    });
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: [keyId],
        route_epoch: 1,
        config_version: 1,
        token: "tok-mr01",
        trial_id: null,
      }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => T,
    });
    const registry = new ProviderRegistry({
      config: input.config,
      budget,
      keyStateStore,
      remoteClient,
      now: () => T,
      minimumGapMs: 0,
    });
    const error = await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-17",
      dateTo: "2026-12-17",
      jobType: SyncJobType.FutureSchedule,
      serverNow: T,
    }).catch((caught: unknown) => caught);
    return { error, budget, keyStateStore, fetchImpl };
  }

  it("仅 t=10 的 200 成功响应：余额未知且不封禁、不冷却 Key", async () => {
    const config = bsdRemoteConfig();
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const resetAtIso = new Date(T.getTime() + 10_000).toISOString();
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: ["bsd#1"],
        route_epoch: 1,
        config_version: 1,
        token: "tok-mr01",
        trial_id: null,
      }),
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        const body: CollectorResponse = {
          protocol: 1,
          request_id: req.request_id,
          attempt_id: req.attempt_id,
          node: req.node,
          provider: req.provider,
          ok: true,
          execution: "complete",
          calls: 1,
          observed_at: T.toISOString(),
          elapsed_ms: 1,
          upstream_ms: 1,
          complete: true,
          data: [],
          error: null,
          next_cursor: null,
          rate_limit: { limit: null, remaining: null, reset_at: resetAtIso, scope: "key" },
          cache_status: "fresh",
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }) as unknown as typeof fetch,
      now: () => T,
    });
    const registry = new ProviderRegistry({
      config,
      budget,
      keyStateStore,
      remoteClient,
      now: () => T,
      minimumGapMs: 0,
    });
    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-17",
      dateTo: "2026-12-17",
      jobType: SyncJobType.FutureSchedule,
      serverNow: T,
    })).resolves.toEqual([]);
    expect(await keyStateStore.get("bsd#1")).toMatchObject({ status: "healthy", cooldown_until: null });
    expect(budget.readRemoteQuota("bsd", undefined, T)).toEqual({ remaining: null, reset_at: resetAtIso });
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: expect.any(Number) });
    const plan = await budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#2", undefined, 10);
    expect(plan.units).toBeGreaterThan(0);
  });

  it("仅 t=10 的 429：命中 Key 冷却，余额未知且不封禁来源", async () => {
    const result = await failureCase({
      config: bsdRemoteConfig(),
      source: "bsd",
      rateLimit: { limit: null, remaining: null, reset_at: new Date(T.getTime() + 10_000).toISOString(), scope: "key" },
      retryAfterMs: 10_000,
    });
    expect(result.error).toBeInstanceOf(ProviderQuotaExceededError);
    expect((await result.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(new Date(T.getTime() + 10_000));
    expect(await result.keyStateStore.get("bsd#2")).toBeNull();
    expect(result.budget.readRemoteQuota("bsd", undefined, T)).toEqual({
      remaining: null,
      reset_at: new Date(T.getTime() + 10_000).toISOString(),
    });
    await expect(result.budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 10 });
  });

  it("t=0 的 429：不额外新增 60 秒冷却", async () => {
    const result = await failureCase({
      config: bsdRemoteConfig(),
      source: "bsd",
      rateLimit: { limit: null, remaining: 0, reset_at: T.toISOString(), scope: "key" },
      retryAfterMs: 0,
    });
    expect((result.error as ProviderQuotaExceededError).resetAt?.toISOString()).toBe(T.toISOString());
    expect((await result.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(T);
    await expect(result.budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: expect.any(Number) });
  });

  it("仅 retry_after_ms=15000：补齐绝对时间并记录零余额，恢复点为 15 秒而非 60 秒", async () => {
    const result = await failureCase({
      config: bsdRemoteConfig(),
      source: "bsd",
      rateLimit: null,
      retryAfterMs: 15_000,
    });
    expect((result.error as ProviderQuotaExceededError).resetAt?.toISOString())
      .toBe(new Date(T.getTime() + 15_000).toISOString());
    expect(result.budget.readRemoteQuota("bsd", undefined, T)).toEqual({
      remaining: 0,
      reset_at: new Date(T.getTime() + 15_000).toISOString(),
    });
    await expect(result.budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 0, retry_at: new Date(T.getTime() + 15_000) });
    await expect(result.budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, new Date(T.getTime() + 15_000), "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 10 });
  });

  it("普通 429 无时间：默认等待 60 秒且只冷却命中 Key", async () => {
    const result = await failureCase({
      config: bsdRemoteConfig(),
      source: "bsd",
      rateLimit: null,
      retryAfterMs: null,
    });
    expect((result.error as ProviderQuotaExceededError).resetAt?.toISOString())
      .toBe(new Date(T.getTime() + 60_000).toISOString());
    expect((await result.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(new Date(T.getTime() + 60_000));
    expect(await result.keyStateStore.get("bsd#2")).toBeNull();
    expect(result.budget.readRemoteQuota("bsd", undefined, T)).toEqual({ remaining: null, reset_at: null });
    await expect(result.budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 10 });
  });

  it("已有 T+180s 冷却再收到 t=120：不缩短已有更长冷却", async () => {
    const longer = new Date(T.getTime() + 180_000);
    const result = await failureCase({
      config: bsdRemoteConfig(),
      source: "bsd",
      rateLimit: { limit: null, remaining: 0, reset_at: new Date(T.getTime() + 120_000).toISOString(), scope: "key" },
      retryAfterMs: 120_000,
      existingCooldown: longer,
      existingQuota: { remaining: 0, reset_at: longer },
    });
    expect((await result.keyStateStore.get("bsd#1"))?.cooldown_until).toEqual(longer);
    expect(result.budget.readRemoteQuota("bsd", undefined, T)).toEqual({
      remaining: 0,
      reset_at: longer.toISOString(),
    });
    await expect(result.budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, T, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 0, retry_at: longer });
  });

  it("FD 单 Key 429：只冷却命中的 Key，另一 Key 仍可用", async () => {
    const result = await failureCase({
      config: fdRemoteConfig(),
      source: "fd",
      rateLimit: { limit: null, remaining: 0, reset_at: new Date(T.getTime() + 120_000).toISOString(), scope: "key" },
      retryAfterMs: 120_000,
    });
    expect((await result.keyStateStore.get("fd#1"))?.cooldown_until).toEqual(new Date(T.getTime() + 120_000));
    expect(await result.keyStateStore.get("fd#2")).toBeNull();
    await expect(result.budget.remoteReservationPlan("fd", SyncJobType.FutureSchedule, T, "fd#2", "premier_league", 10))
      .resolves.toMatchObject({ units: expect.any(Number) });
  });

  it("节点忙 COLLECTOR_BUSY 不写来源配额", async () => {
    const result = await failureCase({
      config: bsdRemoteConfig(),
      source: "bsd",
      rateLimit: null,
      retryAfterMs: null,
      code: "COLLECTOR_BUSY",
    });
    expect(await result.keyStateStore.get("bsd#1")).toBeNull();
    expect(result.budget.readRemoteQuota("bsd", undefined, T)).toEqual({ remaining: null, reset_at: null });
  });

  it("[R3-02] 远程 BSD 无头 taster_exhausted 按收头 UTC 次日午夜恢复并阻塞全来源", async () => {
    const start = new Date("2026-12-17T08:00:00.000Z");
    const midnight = new Date("2026-12-18T00:00:00.000Z");
    let nowMs = start.getTime();
    let upstreamCalls = 0;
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
        upstreamCalls += 1;
        if (upstreamCalls === 1) {
          return new Response(JSON.stringify({ code: "taster_exhausted" }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ count: 0, next: null, results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    let capturedCollectorResponse: CollectorResponse | null = null;
    const remoteClient = new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "secret-token" }],
      selectRoute: async () => ({
        node: "B",
        allowed_key_refs: ["bsd#1", "bsd#2"],
        route_epoch: 1,
        config_version: 1,
        token: "tok-r3-02",
        trial_id: null,
      }),
      fetchImpl: (async (url: string, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body)) as CollectorRequest;
        const handled = await service.handle(new URL(url).pathname, req);
        capturedCollectorResponse = handled.response;
        return new Response(JSON.stringify(handled.response), { status: handled.status });
      }) as unknown as typeof fetch,
      now: () => new Date(nowMs),
    });
    const config = bsdRemoteConfig(true);
    const budget = new ProviderBudget(config.sources, new InMemoryProviderUsageStore());
    const keyStateStore = new InMemoryProviderKeyStateStore();
    const registry = new ProviderRegistry({
      config,
      budget,
      keyStateStore,
      remoteClient,
      now: () => new Date(nowMs),
      minimumGapMs: 0,
    });

    const err = await registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-17",
      dateTo: "2026-12-17",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    }).catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect((err as ProviderQuotaExceededError).resetAt).toEqual(midnight);
    const collectorResponse = capturedCollectorResponse as CollectorResponse | null;
    expect(collectorResponse?.error?.retry_after_ms).toBe(57_600_000);
    expect(collectorResponse?.rate_limit).toMatchObject({
      remaining: 0,
      reset_at: midnight.toISOString(),
      scope: "source",
    });

    for (const probeMs of [start.getTime() + 60_000, new Date("2026-12-17T23:59:59.999Z").getTime()]) {
      nowMs = probeMs;
      for (const keyId of ["bsd#1", "bsd#2"]) {
        await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, new Date(nowMs), keyId, "premier_league", 10))
          .resolves.toMatchObject({ units: 0, retry_at: midnight });
      }
      await expect(registry.asClient().getFixtures({
        leagueId: "39",
        season: "2026",
        dateFrom: "2026-12-17",
        dateTo: "2026-12-17",
        jobType: SyncJobType.FutureSchedule,
        serverNow: new Date(nowMs),
      })).rejects.toBeInstanceOf(ProviderBudgetDeferredError);
    }
    expect(upstreamCalls).toBe(1);

    // 午夜后恢复
    nowMs = midnight.getTime();
    await expect(registry.asClient().getFixtures({
      leagueId: "39",
      season: "2026",
      dateFrom: "2026-12-18",
      dateTo: "2026-12-18",
      jobType: SyncJobType.FutureSchedule,
      serverNow: new Date(nowMs),
    })).resolves.toEqual([]);
    expect(upstreamCalls).toBe(2);

    // 23:59:59Z 收头但读体耗时 2s 跨过午夜，不能延长到再下一天，retry_after_ms=0
    let bodyNowMs = new Date("2026-12-18T23:59:59.000Z").getTime();
    const midnightService = new CollectorService(loadCollectorConfig({
      NODE_ID: "B",
      COLLECTOR_AUTH_TOKEN: "secret-token",
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "real-bsd-key",
      FOOTBALL_SYNC_LEAGUES: "premier_league",
      FOOTBALL_SYNC_PROFILE: "test",
    }), {
      now: () => new Date(bodyNowMs),
      fetchImpl: (async () => {
        const resp = new Response(JSON.stringify({ code: "taster_exhausted" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
        const origText = resp.text.bind(resp);
        (resp as unknown as { text: () => Promise<string> }).text = async () => {
          bodyNowMs += 2_000;
          return origText();
        };
        return resp;
      }) as unknown as typeof fetch,
    });
    const handledMidnight = await midnightService.handle("/internal/v1/fixtures", {
      protocol: 1,
      request_id: "00000000-0000-4000-8000-000000000302",
      attempt_id: "00000000-0000-4000-8000-000000000303",
      node: "B",
      provider: "bsd",
      key_ref: "bsd#1",
      cursor: null,
      budget_ms: 25_000,
      max_calls: 1,
      job: "fixtures",
      query: { league: { league_id: "premier_league", source_league_ref: "39", season_ref: "2026" }, mode: "range", from: "2026-12-18", to: "2026-12-18" },
    });
    expect(handledMidnight.response.error?.retry_after_ms).toBe(0);
    expect(handledMidnight.response.rate_limit?.reset_at).toBe("2026-12-19T00:00:00.000Z");
  });
});
