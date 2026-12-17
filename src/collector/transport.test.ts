import { describe, expect, it } from "vitest";
import type { ProviderResponseMetadata } from "../provider/transport.js";
import { parseProviderQuotaHeaders } from "../provider/transport.js";
import { RateLimitTracker } from "./transport.js";

const T0 = new Date("2026-12-15T12:00:00.000Z");

function metadata(overrides: Partial<ProviderResponseMetadata> = {}): ProviderResponseMetadata {
  return {
    status: 200,
    rate_limit: null,
    rate_limit_policy: null,
    retry_after: null,
    requests_available_minute: null,
    request_counter_reset: null,
    rate_limit_limit: null,
    rate_limit_remaining: null,
    rate_limit_reset: null,
    etag: null,
    ...overrides,
  };
}

describe("[P1-02] 统一配额响应头解析与 RateLimitTracker", () => {
  it("BSD 组合头优先读取 r/t，保留有效 0 并按接收时间计算 UTC reset_at", () => {
    const tracker = new RateLimitTracker({ sourceId: "bsd", now: () => T0 });
    tracker.observe(metadata({ rate_limit: "requests; r=0; t=120" }));
    expect(tracker.snapshot()).toEqual({
      limit: null,
      remaining: 0,
      reset_at: new Date(T0.getTime() + 120_000).toISOString(),
      scope: "key",
    });
  });

  it("BSD 缺失字段分别回退到独立头；仅 t 也生成 reset_at", () => {
    const fallbackRemaining = parseProviderQuotaHeaders(
      "bsd",
      metadata({ rate_limit: "requests; t=120", rate_limit_remaining: "4", rate_limit_reset: "90" }),
      T0,
    );
    expect(fallbackRemaining.remaining).toBe(4);
    expect(fallbackRemaining.reset_at?.toISOString()).toBe(new Date(T0.getTime() + 120_000).toISOString());

    const onlyT = new RateLimitTracker({ sourceId: "bsd", now: () => T0 });
    onlyT.observe(metadata({ rate_limit: "requests; t=120" }));
    expect(onlyT.snapshot()).toEqual({
      limit: null,
      remaining: null,
      reset_at: new Date(T0.getTime() + 120_000).toISOString(),
      scope: "key",
    });

    const resetFallback = parseProviderQuotaHeaders(
      "bsd",
      metadata({ rate_limit: "requests; r=0", rate_limit_reset: "90" }),
      T0,
    );
    expect(resetFallback.remaining).toBe(0);
    expect(resetFallback.reset_at?.toISOString()).toBe(new Date(T0.getTime() + 90_000).toISOString());
  });

  it("同窗口多页取最小已知余额，缺头保留旧值，跨过旧重置点后清空并接收新值", () => {
    let now = T0;
    const tracker = new RateLimitTracker({ sourceId: "bsd", now: () => now });
    tracker.observe(metadata({ rate_limit: "requests; r=0; t=120" }));
    now = new Date(T0.getTime() + 60_000);
    tracker.observe(metadata({ rate_limit: "requests; r=5; t=60" }));
    expect(tracker.snapshot()).toMatchObject({ remaining: 0, reset_at: new Date(T0.getTime() + 120_000).toISOString() });

    now = new Date(T0.getTime() + 120_000);
    tracker.observe(metadata({ rate_limit: "requests; r=5; t=120" }));
    expect(tracker.snapshot()).toEqual({
      limit: null,
      remaining: 5,
      reset_at: new Date(T0.getTime() + 240_000).toISOString(),
      scope: "key",
    });

    let missingNow = T0;
    const withMissing = new RateLimitTracker({ sourceId: "bsd", now: () => missingNow });
    withMissing.observe(metadata({ rate_limit: "requests; r=3; t=120" }));
    missingNow = new Date(T0.getTime() + 10_000);
    withMissing.observe(metadata({}));
    expect(withMissing.snapshot()).toEqual({
      limit: null,
      remaining: 3,
      reset_at: new Date(T0.getTime() + 120_000).toISOString(),
      scope: "key",
    });
  });

  it("FD 使用每 Key 独立头语义并保留 0", () => {
    const parsed = parseProviderQuotaHeaders(
      "fd",
      metadata({ requests_available_minute: "0", request_counter_reset: "30" }),
      T0,
    );
    expect(parsed.remaining).toBe(0);
    expect(parsed.reset_at?.toISOString()).toBe(new Date(T0.getTime() + 30_000).toISOString());
  });
});
