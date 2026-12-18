import { describe, expect, it, vi } from "vitest";
import { SyncJobType } from "../domain/enums.js";
import { loadProviderSources } from "./sources.js";
import { InMemoryProviderUsageStore, ProviderBudget, type ProviderUsageBucket } from "./budget.js";
import { InMemoryProviderKeyStateStore } from "./key-pool.js";

const source = loadProviderSources({
  FOOTBALL_PROVIDER_SOURCES: "bsd",
  FOOTBALL_PROVIDER_KEY_BSD: "test-key",
}).sources[0]!;
const openFootSource = loadProviderSources({
  FOOTBALL_PROVIDER_SOURCES: "of",
  FOOTBALL_PROVIDER_KEY_OF: "test-key",
  FOOTBALL_SYNC_PROFILE: "prod",
}).sources[0]!;

describe("ProviderBudget", () => {
  it("enforces per-minute and priority-based daily caps", async () => {
    const configured = { ...source, max_per_minute: 20, daily_cap: 10 };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");

    for (let i = 0; i < 5; i += 1) {
      await expect(budget.acquire("bsd", SyncJobType.FutureSchedule, now)).resolves.toMatchObject({ allowed: true });
    }
    await expect(budget.acquire("bsd", SyncJobType.FutureSchedule, now)).resolves.toMatchObject({ allowed: false, reason: "day_limit", key_id: "bsd#1" });
    for (let i = 0; i < 4; i += 1) {
      await expect(budget.acquire("bsd", SyncJobType.LiveMatch, now)).resolves.toMatchObject({ allowed: true });
    }
    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, now)).resolves.toMatchObject({ allowed: false, reason: "day_limit", key_id: "bsd#1" });
    await expect(budget.acquire("bsd", SyncJobType.PostFinishVerify, now)).resolves.toMatchObject({
      allowed: false,
      reason: "day_limit",
    });
  });

  it.each([[120, 72, 12, 36], [40, 24, 4, 12], [11, 6, 1, 4]])("isolates OpenFoot daily pools for cap %i", async (cap, windowCap, recoveryCap, reconcileCap) => {
    const configured = { ...openFootSource, max_per_minute: 200, daily_cap: cap, monthly_cap: null };
    const now = new Date("2026-10-11T12:00:00.000Z");
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const pools = [
      [SyncJobType.PostFinishVerify, windowCap],
      [SyncJobType.StaleRecovery, recoveryCap],
      [SyncJobType.ProviderReconcile, reconcileCap],
    ] as const;

    expect(windowCap + recoveryCap + reconcileCap).toBe(cap);
    for (const [job, limit] of pools) {
      for (let i = 0; i < limit; i += 1) {
        await expect(budget.acquire("of", job, now)).resolves.toMatchObject({ allowed: true });
      }
      await expect(budget.acquire("of", job, now)).resolves.toMatchObject({ allowed: false, reason: "day_limit" });
    }
    await expect(budget.usageSnapshot(now)).resolves.toMatchObject({ of: { used: cap, cap } });
  });

  it("isolates OpenFoot monthly pools and allocates rounding remainder to reconciliation", async () => {
    const configured = { ...openFootSource, max_per_minute: 200, daily_cap: 0, monthly_cap: 11 };
    const now = new Date("2026-10-11T12:00:00.000Z");
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    for (const [job, limit] of [[SyncJobType.PostFinishVerify, 6], [SyncJobType.StaleRecovery, 1], [SyncJobType.ProviderReconcile, 4]] as const) {
      for (let i = 0; i < limit; i += 1) {
        await expect(budget.acquire("of", job, now)).resolves.toMatchObject({ allowed: true });
      }
      await expect(budget.acquire("of", job, now)).resolves.toMatchObject({ allowed: false, reason: "month_limit" });
    }
    await expect(budget.usageSnapshot(now)).resolves.toMatchObject({ of: { month_used: 11 } });
  });

  it.each(["day", "month"] as const)("enforces the OpenFoot total %s cap even with pool quota remaining", async (type) => {
    const configured = { ...openFootSource, max_per_minute: 200, daily_cap: 10, monthly_cap: 10 };
    const now = new Date("2026-10-11T12:00:00.000Z");
    const store = new InMemoryProviderUsageStore();
    const bucket: ProviderUsageBucket = type === "day"
      ? { source_id: "of", bucket_type: "day", bucket_key: "2026-10-11", bucket_start: new Date("2026-10-11T00:00:00.000Z") }
      : { source_id: "of", bucket_type: "month", bucket_key: "2026-10", bucket_start: new Date("2026-10-01T00:00:00.000Z") };
    for (let i = 0; i < 10; i += 1) await store.reserve(bucket, 10);
    const budget = new ProviderBudget([configured], store);
    await expect(budget.acquire("of", SyncJobType.ProviderReconcile, now)).resolves.toMatchObject({ allowed: false, reason: `${type}_limit` });
    await expect(budget.usageSnapshot(now)).resolves.toMatchObject({ of: { used: type === "day" ? 10 : 0, month_used: type === "month" ? 10 : 0, minute_used: 0 } });
  });

  it("keeps window and recovery pools available after reconciliation is exhausted", async () => {
    const configured = { ...openFootSource, max_per_minute: 200, daily_cap: 10, monthly_cap: null };
    const now = new Date("2026-10-11T12:00:00.000Z");
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    for (let i = 0; i < 3; i += 1) await expect(budget.acquire("of", SyncJobType.ProviderReconcile, now)).resolves.toMatchObject({ allowed: true });
    await expect(budget.acquire("of", SyncJobType.ProviderReconcile, now)).resolves.toMatchObject({ allowed: false, reason: "day_limit" });
    await expect(budget.acquire("of", SyncJobType.PostFinishVerify, now)).resolves.toMatchObject({ allowed: true });
    await expect(budget.acquire("of", SyncJobType.StaleRecovery, now)).resolves.toMatchObject({ allowed: true });
  });

  it("retains the OpenFoot full schedule verification limit", async () => {
    const configured = { ...openFootSource, max_per_minute: 200, daily_cap: 120 };
    const now = new Date("2026-10-11T12:00:00.000Z");
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    for (let i = 0; i < 60; i += 1) {
      await expect(budget.acquire("of", SyncJobType.FullScheduleVerify, now)).resolves.toMatchObject({ allowed: true });
    }
    await expect(budget.acquire("of", SyncJobType.FullScheduleVerify, now)).resolves.toMatchObject({ allowed: false, reason: "day_limit" });
  });

  it("rejects exhausted daily quota with the real reset time and no extra reservation", async () => {
    const configured = { ...source, max_per_minute: 20, daily_cap: 10 };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");

    for (let i = 0; i < 5; i += 1) {
      await expect(budget.acquire("bsd", SyncJobType.FutureSchedule, now)).resolves.toMatchObject({ allowed: true });
    }
    await expect(budget.acquire("bsd", SyncJobType.FutureSchedule, now)).resolves.toMatchObject({
      allowed: false,
      reason: "day_limit",
      key_id: "bsd#1",
      retry_at: new Date("2026-10-12T00:00:00.000Z"),
    });
    await expect(budget.usageSnapshot(now)).resolves.toMatchObject({ bsd: { used: 5, cap: 10 } });
  });

  it("[P1-03] 分钟与日同时耗尽时返回较晚的日重置点", async () => {
    const configured = { ...source, max_per_minute: 1, daily_cap: 2 };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");

    await expect(budget.acquire("bsd", SyncJobType.FutureSchedule, now)).resolves.toMatchObject({ allowed: true });
    await expect(budget.acquire("bsd", SyncJobType.FutureSchedule, now)).resolves.toMatchObject({
      allowed: false,
      reason: "day_limit",
      key_id: "bsd#1",
      retry_at: new Date("2026-10-12T00:00:00.000Z"),
    });
    await expect(
      budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, now, "bsd#1", undefined, 10),
    ).resolves.toMatchObject({
      units: 0,
      reason: "day_limit",
      retry_at: new Date("2026-10-12T00:00:00.000Z"),
    });

    budget.pauseSource("bsd", new Date(now.getTime() + 120_000), "test");
    await expect(
      budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, now, "bsd#1", undefined, 10),
    ).resolves.toMatchObject({
      units: 0,
      reason: "day_limit",
      retry_at: new Date("2026-10-12T00:00:00.000Z"),
    });
  });

  it("[P1-02] FD 两 Key 余额互不影响，BSD 按来源共享余额且过期观测自动失效", async () => {
    const now = new Date("2026-10-11T12:00:00.000Z");
    const fdConfig = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD_1: "k1",
      FOOTBALL_PROVIDER_KEY_FD_2: "k2",
      FOOTBALL_PROVIDER_PERMIN_FD_1: "30",
      FOOTBALL_PROVIDER_PERMIN_FD_2: "30",
    }).sources[0]!;
    const fd = new ProviderBudget([fdConfig], new InMemoryProviderUsageStore());
    fd.observeRemoteQuotaSnapshot("fd", "fd#1", {
      remaining: 0,
      reset_at: new Date(now.getTime() + 60_000).toISOString(),
      scope: "key",
    }, now);
    fd.observeRemoteQuotaSnapshot("fd", "fd#2", {
      remaining: 7,
      reset_at: new Date(now.getTime() + 120_000).toISOString(),
      scope: "key",
    }, now);
    await expect(fd.remoteReservationPlan("fd", SyncJobType.FutureSchedule, now, "fd#1", undefined, 10))
      .resolves.toMatchObject({ units: 0, reason: "provider_quota" });
    await expect(fd.remoteReservationPlan("fd", SyncJobType.FutureSchedule, now, "fd#2", undefined, 10))
      .resolves.toMatchObject({ units: 7 });
    const after60 = new Date(now.getTime() + 60_000);
    await expect(fd.remoteReservationPlan("fd", SyncJobType.FutureSchedule, after60, "fd#1", undefined, 10))
      .resolves.toMatchObject({ units: 10 });
    await expect(fd.remoteReservationPlan("fd", SyncJobType.FutureSchedule, after60, "fd#2", undefined, 10))
      .resolves.toMatchObject({ units: 7 });

    const bsdConfig = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "kb",
    }).sources[0]!;
    const bsdMulti = {
      ...bsdConfig,
      api_keys: [
        bsdConfig.api_keys[0]!,
        { ...bsdConfig.api_keys[0]!, key_id: "bsd#2" },
      ],
    };
    const bsd = new ProviderBudget([bsdMulti], new InMemoryProviderUsageStore());
    bsd.observeRemoteQuotaSnapshot("bsd", "bsd#1", {
      remaining: 0,
      reset_at: new Date(now.getTime() + 60_000).toISOString(),
      scope: "key",
    }, now);
    await expect(bsd.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, now, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 0, reason: "provider_quota" });
    await expect(bsd.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, after60, "bsd#2", undefined, 10))
      .resolves.toMatchObject({ units: 10 });
  });

  it("[R7-02] 本地路径纯重置头保留未知余额，同窗口取最小余额、跨窗恢复新值", async () => {
    const configured = { ...source };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");
    const resetAt = new Date(now.getTime() + 120_000);

    budget.observeRemoteQuota("bsd", null, resetAt, now);
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, now, "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: 10 });

    budget.observeRemoteQuota("bsd", 0, resetAt, now);
    budget.observeRemoteQuota("bsd", 5, resetAt, new Date(now.getTime() + 10_000));
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, new Date(now.getTime() + 119_000), "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: 0, reason: "provider_quota", retry_at: resetAt });

    const nextReset = new Date(now.getTime() + 240_000);
    budget.observeRemoteQuota("bsd", 5, nextReset, resetAt);
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, resetAt, "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: 5 });
  });

  it("[P2-05] 诊断查询按 now 过滤过期余额，FD 逐 Key、共享来源只看来源级且只读", async () => {
    const now = new Date("2026-10-11T12:00:00.000Z");
    const plus60 = new Date(now.getTime() + 60_000);
    const plus120 = new Date(now.getTime() + 120_000);
    const fdConfig = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "fd",
      FOOTBALL_PROVIDER_KEY_FD_1: "k1",
      FOOTBALL_PROVIDER_KEY_FD_2: "k2",
    }).sources[0]!;
    const fd = new ProviderBudget([fdConfig], new InMemoryProviderUsageStore());
    fd.observeRemoteQuotaSnapshot("fd", "fd#1", { remaining: 0, reset_at: plus60.toISOString(), scope: "key" }, now);
    fd.observeRemoteQuotaSnapshot("fd", "fd#2", { remaining: 7, reset_at: plus120.toISOString(), scope: "key" }, now);
    expect(fd.readRemoteQuota("fd", "fd#1", now)).toEqual({ remaining: 0, reset_at: plus60.toISOString() });
    expect(fd.readRemoteQuota("fd", "fd#2", now)).toEqual({ remaining: 7, reset_at: plus120.toISOString() });
    expect(fd.readRemoteQuota("fd", "fd#1", plus60)).toEqual({ remaining: null, reset_at: null });
    expect(fd.readRemoteQuota("fd", "fd#2", plus60)).toEqual({ remaining: 7, reset_at: plus120.toISOString() });
    expect(fd.readRemoteQuota("fd", undefined, now)).toEqual({ remaining: null, reset_at: null });
    await expect(fd.usageSnapshot(now)).resolves.toMatchObject({
      fd: { remote_remaining: null, remote_reset_at: null },
    });

    const bsdConfig = loadProviderSources({
      FOOTBALL_PROVIDER_SOURCES: "bsd",
      FOOTBALL_PROVIDER_KEY_BSD: "kb",
    }).sources[0]!;
    const bsd = new ProviderBudget([bsdConfig], new InMemoryProviderUsageStore());
    bsd.observeRemoteQuotaSnapshot("bsd", null, { remaining: 0, reset_at: plus60.toISOString(), scope: "source" }, now);
    expect(bsd.readRemoteQuota("bsd", undefined, now)).toEqual({ remaining: 0, reset_at: plus60.toISOString() });
    expect(bsd.readRemoteQuota("bsd", "bsd#1", now)).toEqual({ remaining: null, reset_at: null });
    await expect(bsd.usageSnapshot(now)).resolves.toMatchObject({
      bsd: { remote_remaining: 0, remote_reset_at: plus60.toISOString() },
    });
    expect(bsd.readRemoteQuota("bsd", undefined, plus60)).toEqual({ remaining: null, reset_at: null });
    await expect(bsd.usageSnapshot(plus60)).resolves.toMatchObject({
      bsd: { remote_remaining: null, remote_reset_at: null },
    });
    const store = (bsd as unknown as {
      observedRemaining: Map<string, { count: number | null; reset_at: number; resetKind: string }>;
    }).observedRemaining;
    expect(store.get("bsd")).toMatchObject({ count: 0, reset_at: plus60.getTime(), resetKind: "upstream" });
  });

  it("[R2-01] 上游明确重置点替换本地估算点，跨窗后余额恢复", async () => {
    const now = new Date("2026-12-17T08:00:00.000Z");
    const at1 = new Date(now.getTime() + 1_000);
    const explicit = new Date(now.getTime() + 11_000);
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore());
    budget.observeRemoteQuota("bsd", 5, null, now);
    expect(budget.readRemoteQuota("bsd", undefined, now)).toEqual({
      remaining: 5,
      reset_at: new Date(now.getTime() + 60_000).toISOString(),
    });
    budget.observeRemoteQuotaSnapshot("bsd", null, {
      remaining: 0,
      reset_at: explicit.toISOString(),
      scope: "source",
    }, at1);
    expect(budget.readRemoteQuota("bsd", undefined, at1)).toEqual({
      remaining: 0,
      reset_at: explicit.toISOString(),
    });
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, new Date(explicit.getTime() - 1), "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: 0, retry_at: explicit });
    expect(budget.readRemoteQuota("bsd", undefined, explicit)).toEqual({ remaining: null, reset_at: null });
    const plan = await budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, explicit, "bsd#1", undefined, 10);
    expect(plan.units).toBeGreaterThan(0);

    const budget2 = new ProviderBudget([source], new InMemoryProviderUsageStore());
    const reset240 = new Date(now.getTime() + 240_000);
    budget2.observeRemoteQuotaSnapshot("bsd", null, { remaining: 0, reset_at: new Date(now.getTime() + 120_000).toISOString(), scope: "source" }, now);
    budget2.observeRemoteQuotaSnapshot("bsd", null, { remaining: 5, reset_at: new Date(now.getTime() + 120_000).toISOString(), scope: "source" }, new Date(now.getTime() + 60_000));
    expect(budget2.readRemoteQuota("bsd", undefined, new Date(now.getTime() + 60_000))).toMatchObject({ remaining: 0 });
    budget2.observeRemoteQuotaSnapshot("bsd", null, { remaining: 5, reset_at: reset240.toISOString(), scope: "source" }, new Date(now.getTime() + 120_000));
    expect(budget2.readRemoteQuota("bsd", undefined, new Date(now.getTime() + 120_000))).toEqual({
      remaining: 5,
      reset_at: reset240.toISOString(),
    });
  });

  it("[R2-01] 连续缺头不顺延估算点，旧明确点不被估算覆盖，明确 t=0 立即恢复", async () => {
    const now = new Date("2026-12-17T08:00:00.000Z");
    const estimatedReset = new Date(now.getTime() + 60_000);
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore());
    budget.observeRemoteQuota("bsd", 5, null, now);
    budget.observeRemoteQuota("bsd", 3, null, new Date(now.getTime() + 10_000));
    budget.observeRemoteQuota("bsd", 4, null, new Date(now.getTime() + 50_000));
    expect(budget.readRemoteQuota("bsd", undefined, new Date(now.getTime() + 50_000))).toEqual({
      remaining: 3,
      reset_at: estimatedReset.toISOString(),
    });
    expect(budget.readRemoteQuota("bsd", undefined, estimatedReset)).toEqual({ remaining: null, reset_at: null });

    const explicitReset = new Date(now.getTime() + 120_000);
    const budget2 = new ProviderBudget([source], new InMemoryProviderUsageStore());
    budget2.observeRemoteQuotaSnapshot("bsd", null, { remaining: 0, reset_at: explicitReset.toISOString(), scope: "source" }, now);
    budget2.observeRemoteQuota("bsd", 7, null, new Date(now.getTime() + 10_000));
    expect(budget2.readRemoteQuota("bsd", undefined, new Date(now.getTime() + 10_000))).toEqual({
      remaining: 0,
      reset_at: explicitReset.toISOString(),
    });

    const t0 = new Date(now.getTime() + 1_000);
    const budget3 = new ProviderBudget([source], new InMemoryProviderUsageStore());
    budget3.observeRemoteQuota("bsd", 5, null, now);
    budget3.observeRemoteQuotaSnapshot("bsd", null, { remaining: 0, reset_at: t0.toISOString(), scope: "source" }, t0);
    expect(budget3.readRemoteQuota("bsd", undefined, t0)).toEqual({ remaining: null, reset_at: null });
    const recovered = await budget3.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, t0, "bsd#1", undefined, 10);
    expect(recovered.units).toBeGreaterThan(0);
  });

  it("[R2-01] 余额观测过期不清除独立长冷却", async () => {
    const now = new Date("2026-12-17T08:00:00.000Z");
    const explicitReset = new Date(now.getTime() + 11_000);
    const longUntil = new Date(now.getTime() + 180_000);
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore());
    budget.observeRemoteQuota("bsd", 5, null, now);
    budget.observeRemoteQuotaSnapshot("bsd", null, { remaining: 0, reset_at: explicitReset.toISOString(), scope: "source" }, new Date(now.getTime() + 1_000));
    budget.pauseSource("bsd", longUntil, "existing_cooldown");
    expect(budget.readRemoteQuota("bsd", undefined, explicitReset)).toEqual({ remaining: null, reset_at: null });
    await expect(budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, explicitReset, "bsd#1", undefined, 10))
      .resolves.toMatchObject({ units: 0, reason: "provider_cooldown", retry_at: longUntil });
    const after = await budget.remoteReservationPlan("bsd", SyncJobType.FutureSchedule, longUntil, "bsd#1", undefined, 10);
    expect(after.units).toBeGreaterThan(0);
  });

  it("shares atomic reservations across concurrent acquisitions and emits the 80% warning", async () => {
    const configured = { ...source, max_per_minute: 3, daily_cap: 10 };
    const log = vi.fn();
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore(), log);
    const now = new Date("2026-10-11T12:00:00.000Z");
    const concurrent = await Promise.all(Array.from({ length: 20 }, () =>
      budget.acquire("bsd", SyncJobType.PostFinishVerify, now),
    ));
    expect(concurrent.filter((item) => item.allowed)).toHaveLength(3);

    const snapshot = await budget.usageSnapshot(now);
    expect(snapshot.bsd).toMatchObject({ used: 3, cap: 10, warning: false, minute_used: 3, hour_used: 0, month_used: 0 });
    for (let i = 1; i <= 5; i += 1) {
      await budget.acquire("bsd", SyncJobType.PostFinishVerify, new Date(now.getTime() + i * 60_000));
    }
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ diag_code: "DIAG_PROVIDER_QUOTA_WARN", source_id: "bsd" }));
  });

  it("resets the BSD day bucket at UTC midnight", async () => {
    const configured = { ...source, max_per_minute: 10, daily_cap: 10 };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    await budget.acquire("bsd", SyncJobType.PostFinishVerify, new Date("2026-10-11T23:59:00.000Z"));
    await expect(budget.usageSnapshot(new Date("2026-10-12T00:00:00.000Z"))).resolves.toMatchObject({ bsd: { used: 0, cap: 10 } });
  });

  it("denies requests when the observed provider quota is empty, until its reset time", async () => {
    const configured = { ...source, max_per_minute: 10, daily_cap: 10 };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");
    const resetAt = new Date(now.getTime() + 60_000);
    budget.observeRemoteQuota("bsd", 0, resetAt, now);

    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, now)).resolves.toEqual({
      allowed: false,
      reason: "provider_quota",
      key_id: "bsd#1",
      retry_at: resetAt,
    });
    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, resetAt)).resolves.toMatchObject({ allowed: true });
  });

  it("[14.4] advances the source dispatch version after a cooldown write so a later block is not dropped", async () => {
    const keyStore = new InMemoryProviderKeyStateStore();
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore(), undefined, { keyStateStore: keyStore });
    const t0 = new Date("2026-10-11T12:00:00.000Z");
    await budget.observeSourceDispatch("bsd");
    await budget.blockSource("bsd", new Date(t0.getTime() + 60_000), "429", "bsd#1", new Date(t0.getTime() + 1_000));
    expect((await keyStore.get("source:bsd"))?.cooldown_until).toEqual(new Date(t0.getTime() + 60_000));
    // 同一尝试的第二次写入（如后续分页 429/401）必须按推进后的版本落库。
    await budget.blockSource("bsd", new Date(t0.getTime() + 600_000), "401", "bsd#1", new Date(t0.getTime() + 2_000));
    expect(await keyStore.get("source:bsd")).toMatchObject({
      status: "cooldown",
      cooldown_until: new Date(t0.getTime() + 600_000),
      last_error_code: "401",
    });
  });

  it("[R4-14] 只有 reset_at 且无历史余额时不得凭空封禁来源", async () => {
    const configured = { ...source, max_per_minute: 10, daily_cap: 10 };
    const budget = new ProviderBudget([configured], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");
    const resetAt = new Date(now.getTime() + 60_000);
    budget.observeRemoteQuotaSnapshot("bsd", null, {
      remaining: null,
      reset_at: resetAt.toISOString(),
      scope: "source",
    }, now);
    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, now)).resolves.toMatchObject({ allowed: true });
    // 明确返回 remaining=0 时仍按额度耗尽拒绝，直到 reset_at。
    budget.observeRemoteQuotaSnapshot("bsd", null, {
      remaining: 0,
      reset_at: resetAt.toISOString(),
      scope: "source",
    }, now);
    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, now)).resolves.toMatchObject({
      allowed: false,
      reason: "provider_quota",
    });
    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, resetAt)).resolves.toMatchObject({ allowed: true });
  });

  it("pauses a provider until the recorded recovery time", async () => {
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore());
    const now = new Date("2026-10-11T12:00:00.000Z");
    const resetAt = new Date(now.getTime() + 60_000);
    budget.pauseSource("bsd", resetAt, "rate_limited");

    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, now)).resolves.toEqual({
      allowed: false,
      reason: "provider_cooldown",
      key_id: "bsd#1",
      retry_at: resetAt,
    });
    await expect(budget.acquire("bsd", SyncJobType.LiveMatch, resetAt)).resolves.toMatchObject({ allowed: true });
  });

  it("[R4-14] 按 handleId 隔离并发来源状态版本，持久化失败立即暂停并告警重试", async () => {
    const keyStore = new InMemoryProviderKeyStateStore();
    const logs: Array<Record<string, unknown>> = [];
    const budget = new ProviderBudget([source], new InMemoryProviderUsageStore(), (entry) => logs.push(entry), {
      keyStateStore: keyStore,
      retryDelayMs: 15,
    });
    const t0 = new Date("2026-10-11T12:00:00.000Z");
    await budget.observeSourceDispatch("bsd", "h1");
    await budget.observeSourceDispatch("bsd", "h2");
    await budget.blockSource("bsd", new Date(t0.getTime() + 60_000), "429", "bsd#1", new Date(t0.getTime() + 2_000), "h2");
    // 另一句柄 h1 仍保留自己的派发前旧版本，其晚到写回被 CAS 拒绝；再清 h2 后新写仍不得覆盖。
    await budget.blockSource("bsd", new Date(t0.getTime() + 5_000), "429", "bsd#1", new Date(t0.getTime() + 1_000), "h1");
    expect((await keyStore.get("source:bsd"))?.cooldown_until).toEqual(new Date(t0.getTime() + 60_000));
    budget.endSourceDispatch("bsd", "h1");
    budget.endSourceDispatch("bsd", "h2");

    let failWrites = true;
    const flakyStore = {
      get: async (id: string) => keyStore.get(id),
      list: async (ids: readonly string[]) => keyStore.list(ids),
      save: async (state: Awaited<ReturnType<typeof keyStore.get>> & object, obs?: Date | null) => {
        if (failWrites) throw new Error("db_write_down");
        return keyStore.save(state, obs);
      },
    };
    const pausedBudget = new ProviderBudget([source], new InMemoryProviderUsageStore(), (entry) => logs.push(entry), {
      keyStateStore: flakyStore,
      retryDelayMs: 20,
    });
    const t1 = new Date("2026-10-11T13:00:00.000Z");
    await pausedBudget.observeSourceDispatch("bsd", "h3");
    await expect(
      pausedBudget.blockSource("bsd", new Date(t1.getTime() + 60_000), "429", "bsd#1", t1, "h3"),
    ).rejects.toMatchObject({ name: "ProviderStatePersistenceError" });
    expect(pausedBudget.isSourcePersistencePaused("bsd")).toBe(true);
    expect(logs).toContainEqual(expect.objectContaining({ diag_code: "DIAG_PROVIDER_SOURCE_STATE_PERSIST_FAILED", source_id: "bsd" }));
    await expect(pausedBudget.acquire("bsd", SyncJobType.LiveMatch, t1)).rejects.toMatchObject({ name: "ProviderStatePersistenceError" });

    // 数据库恢复后后台重试落库并解除本地紧急暂停。
    failWrites = false;
    await new Promise((r) => setTimeout(r, 50));
    expect(pausedBudget.isSourcePersistencePaused("bsd")).toBe(false);
    expect((await keyStore.get("source:bsd"))?.cooldown_until).toEqual(new Date(t1.getTime() + 60_000));
    await expect(pausedBudget.acquire("bsd", SyncJobType.LiveMatch, new Date(t1.getTime() + 60_000))).resolves.toMatchObject({ allowed: true });

    // P2-3：前一额度窗口的 observedRemaining 过期后，新窗口只含 reset_at 不继承旧 count=0。
    const winBudget = new ProviderBudget([source], new InMemoryProviderUsageStore());
    const w0 = new Date("2026-10-11T14:00:00.000Z");
    winBudget.observeRemoteQuotaSnapshot("bsd", null, { remaining: 0, reset_at: new Date(w0.getTime() + 60_000).toISOString(), scope: "source" }, w0);
    const w1 = new Date(w0.getTime() + 65_000);
    winBudget.observeRemoteQuotaSnapshot("bsd", null, { remaining: null, reset_at: new Date(w1.getTime() + 60_000).toISOString(), scope: "source" }, w1);
    await expect(winBudget.acquire("bsd", SyncJobType.LiveMatch, w1)).resolves.toMatchObject({ allowed: true });
  });

  it("[P0-01] reserveBucketsInTx enforces bucket limits atomically without partial increment", async () => {
    const store = new InMemoryProviderUsageStore();
    const bsd: typeof source = {
      ...source,
      source_id: "bsd",
      provider: "bsd",
      max_per_minute: 10,
      hourly_cap: null,
      daily_cap: 100,
      monthly_cap: null,
      api_keys: [{ ...source.api_keys[0]!, key_id: "bsd#1", max_per_minute: 10 }],
    };
    const budget = new ProviderBudget([bsd], store);
    const now = new Date("2026-10-11T15:00:00.000Z");
    const buckets = budget.bucketsForRemote("bsd", SyncJobType.LiveMatch, now, "bsd#1", "premier_league");
    const fakeTx = (async () => ({ rows: [], rowCount: 0 })) as unknown as import("../infrastructure/postgres-schema.js").PostgresQueryFn;
    expect(await budget.reserveBucketsInTx(fakeTx, buckets, 9)).toBe(true);
    // 再尝试预留 2（分钟桶 9+2=11 > 10）：必须返回 false 且日桶/联赛桶不得部分递增。
    expect(await budget.reserveBucketsInTx(fakeTx, buckets, 2)).toBe(false);
    expect(await store.read(buckets[0]!)).toBe(9);
    for (const bucket of buckets) {
      expect(await store.read(bucket)).toBe(9);
    }
  });
});
