import { describe, expect, it, vi } from "vitest";
import { ProviderDataError } from "../provider/http.js";
import type { ProviderSource } from "../provider/sources.js";
import type { ProviderResponseMetadata } from "../provider/transport.js";
import { parseProviderQuotaHeaders } from "../provider/transport.js";
import { CollectorCallGate, CollectorCallLimitError, CountingProviderHttpClient, RateLimitTracker } from "./transport.js";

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

function createTestSource(): ProviderSource {
  return {
    source_id: "bsd",
    base_url: "https://api.example.com",
    auth: { header: "Authorization", scheme: "token" },
    enabled: true,
    leagues: [],
    remote: false,
  } as unknown as ProviderSource;
}

function makeStalledBodyResponse(
  status: number,
  bodyDelayMs: number,
  bodyText: string,
  signal: AbortSignal | null | undefined,
  onCancelled: () => void,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const timer = setTimeout(() => {
        try {
          controller.enqueue(encoder.encode(bodyText));
          controller.close();
        } catch {
          // stream already cancelled
        }
      }, bodyDelayMs);
      const onAbort = () => {
        clearTimeout(timer);
        onCancelled();
        try {
          controller.error(new DOMException("The operation was aborted", "AbortError"));
        } catch {
          // ignore
        }
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    },
    cancel() {
      onCancelled();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("[17.1] CountingProviderHttpClient 正文读取超时与中止传播", () => {
  it("Case A: upstreamTimeoutMs=30, budgetMs=60 → ~30ms abort with upstream_timeout, stream cancelled, calls=1", async () => {
    let cancelled = false;
    const logs: Array<Record<string, unknown>> = [];
    const startMs = Date.now();
    const gate = new CollectorCallGate({ maxCalls: 1, deadlineMs: startMs + 60 });
    const client = new CountingProviderHttpClient({
      source: createTestSource(),
      apiKey: "test-key",
      gate,
      tracker: new RateLimitTracker({ sourceId: "bsd" }),
      upstreamTimeoutMs: 30,
      log: (entry) => logs.push(entry),
      fetchImpl: async (_url, init) =>
        makeStalledBodyResponse(200, 140, JSON.stringify({ response: [] }), init?.signal, () => { cancelled = true; }),
    });

    const err = await client.getJsonResponse("fixtures", {}).catch((e: unknown) => e);
    const elapsed = Date.now() - startMs;
    expect(err).toBeInstanceOf(CollectorCallLimitError);
    expect((err as CollectorCallLimitError).abortSource).toBe("upstream_timeout");
    expect(cancelled).toBe(true);
    expect(gate.calls).toBe(1);
    expect(elapsed).toBeLessThan(120);
    expect(logs.find((l) => l.event === "provider_http_attempt")).toMatchObject({
      result: "error",
      error_code: "P_TIMEOUT",
      abort_source: "upstream_timeout",
      calls: 1,
    });
  }, 5_000);

  it("Case B: upstreamTimeoutMs=200, budgetMs=40 → ~40ms abort with budget_deadline, stream cancelled, calls=1", async () => {
    let cancelled = false;
    const logs: Array<Record<string, unknown>> = [];
    const startMs = Date.now();
    const gate = new CollectorCallGate({ maxCalls: 1, deadlineMs: startMs + 40 });
    const client = new CountingProviderHttpClient({
      source: createTestSource(),
      apiKey: "test-key",
      gate,
      tracker: new RateLimitTracker({ sourceId: "bsd" }),
      upstreamTimeoutMs: 200,
      log: (entry) => logs.push(entry),
      fetchImpl: async (_url, init) =>
        makeStalledBodyResponse(200, 140, JSON.stringify({ response: [] }), init?.signal, () => { cancelled = true; }),
    });

    const err = await client.getJsonResponse("fixtures", {}).catch((e: unknown) => e);
    const elapsed = Date.now() - startMs;
    expect(err).toBeInstanceOf(CollectorCallLimitError);
    expect((err as CollectorCallLimitError).abortSource).toBe("budget_deadline");
    expect(cancelled).toBe(true);
    expect(gate.calls).toBe(1);
    expect(elapsed).toBeLessThan(120);
    expect(logs.find((l) => l.event === "provider_http_attempt")).toMatchObject({
      result: "error",
      error_code: "P_TIMEOUT",
      abort_source: "budget_deadline",
      calls: 1,
    });
  }, 5_000);

  it("Case C: external AbortController aborts at 25ms → abort_source=external_abort, stream cancelled", async () => {
    let cancelled = false;
    const logs: Array<Record<string, unknown>> = [];
    const outer = new AbortController();
    const startMs = Date.now();
    const gate = new CollectorCallGate({ maxCalls: 1, deadlineMs: startMs + 300 });
    const client = new CountingProviderHttpClient({
      source: createTestSource(),
      apiKey: "test-key",
      gate,
      tracker: new RateLimitTracker({ sourceId: "bsd" }),
      upstreamTimeoutMs: 300,
      signal: outer.signal,
      log: (entry) => logs.push(entry),
      fetchImpl: async (_url, init) =>
        makeStalledBodyResponse(200, 140, JSON.stringify({ response: [] }), init?.signal, () => { cancelled = true; }),
    });

    const abortTimer = setTimeout(() => outer.abort(), 25);
    try {
      const err = await client.getJsonResponse("fixtures", {}).catch((e: unknown) => e);
      const elapsed = Date.now() - startMs;
      expect(err).toBeInstanceOf(CollectorCallLimitError);
      expect((err as CollectorCallLimitError).abortSource).toBe("external_abort");
      expect(cancelled).toBe(true);
      expect(gate.calls).toBe(1);
      expect(elapsed).toBeLessThan(120);
      expect(logs.find((l) => l.event === "provider_http_attempt")).toMatchObject({
        result: "error",
        error_code: "P_TIMEOUT",
        abort_source: "external_abort",
        calls: 1,
      });
    } finally {
      clearTimeout(abortTimer);
    }
  }, 5_000);

  it.each([429, 502])("Case D: slow HTTP %s error body stalls past timeout → aborts cleanly", async (status) => {
    let cancelled = false;
    const startMs = Date.now();
    const gate = new CollectorCallGate({ maxCalls: 1, deadlineMs: startMs + 100 });
    const client = new CountingProviderHttpClient({
      source: createTestSource(),
      apiKey: "test-key",
      gate,
      tracker: new RateLimitTracker({ sourceId: "bsd" }),
      upstreamTimeoutMs: 30,
      fetchImpl: async (_url, init) =>
        makeStalledBodyResponse(status, 200, JSON.stringify({ code: "slow_err" }), init?.signal, () => { cancelled = true; }),
    });

    const err = await client.getJsonResponse("fixtures", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CollectorCallLimitError);
    expect((err as CollectorCallLimitError).abortSource).toBe("upstream_timeout");
    expect(cancelled).toBe(true);
    expect(gate.calls).toBe(1);
    expect(Date.now() - startMs).toBeLessThan(140);
  }, 5_000);

  it("Case E: valid slow response within budget returns 200; real invalid JSON still maps to ProviderDataError", async () => {
    const startMs = Date.now();
    const okGate = new CollectorCallGate({ maxCalls: 1, deadlineMs: startMs + 200 });
    const okClient = new CountingProviderHttpClient({
      source: createTestSource(),
      apiKey: "test-key",
      gate: okGate,
      tracker: new RateLimitTracker({ sourceId: "bsd" }),
      upstreamTimeoutMs: 200,
      fetchImpl: async (_url, init) =>
        makeStalledBodyResponse(200, 20, JSON.stringify({ response: [{ id: 1 }] }), init?.signal, () => {}),
    });
    const okRes = await okClient.getJsonResponse("fixtures", {});
    expect(okRes.status).toBe(200);
    expect(okRes.data).toEqual({ response: [{ id: 1 }] });

    const badGate = new CollectorCallGate({ maxCalls: 1, deadlineMs: Date.now() + 200 });
    const badClient = new CountingProviderHttpClient({
      source: createTestSource(),
      apiKey: "test-key",
      gate: badGate,
      tracker: new RateLimitTracker({ sourceId: "bsd" }),
      upstreamTimeoutMs: 200,
      fetchImpl: async () => new Response("{bad-json", { status: 200, headers: { "content-type": "application/json" } }),
    });
    await expect(badClient.getJsonResponse("fixtures", {})).rejects.toBeInstanceOf(ProviderDataError);
  }, 5_000);
});

describe("[A11] permanently hung ReadableStream ignoring signal", () => {
  function makeHungStreamResponse(status: number, onCancel: () => void): { response: Response; body: ReadableStream<Uint8Array> } {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        // Deliberately never listens to AbortSignal and never resolves
        return new Promise<void>(() => {});
      },
      cancel() {
        onCancel();
      },
    });
    return {
      body,
      response: new Response(body, {
        status,
        headers: { "content-type": "application/json" },
      }),
    };
  }

  for (const status of [200, 429, 500] as const) {
    for (const mode of ["upstream_timeout", "budget_deadline", "external_abort"] as const) {
      it(`status=${status} mode=${mode} exits promptly, cancels once, releases reader lock, logs abort_source, and charges 1 call`, async () => {
        let cancelCount = 0;
        let capturedBody: ReadableStream<Uint8Array> | null = null;
        const logs: Array<Record<string, unknown>> = [];
        const outer = new AbortController();
        const startMs = Date.now();
        const upstreamTimeoutMs = mode === "upstream_timeout" ? 25 : 300;
        const budgetMs = mode === "budget_deadline" ? 30 : 300;
        const gate = new CollectorCallGate({ maxCalls: 1, deadlineMs: startMs + budgetMs });
        const client = new CountingProviderHttpClient({
          source: createTestSource(),
          apiKey: "test-key",
          gate,
          tracker: new RateLimitTracker({ sourceId: "bsd" }),
          upstreamTimeoutMs,
          ...(mode === "external_abort" ? { signal: outer.signal } : {}),
          log: (entry) => logs.push(entry),
          fetchImpl: async () => {
            const { response, body } = makeHungStreamResponse(status, () => {
              cancelCount += 1;
            });
            capturedBody = body;
            return response;
          },
        });

        const abortTimer = mode === "external_abort" ? setTimeout(() => outer.abort(), 25) : undefined;
        try {
          const err = await client.getJsonResponse("fixtures", {}).catch((e: unknown) => e);
          const elapsed = Date.now() - startMs;
          expect(err).toBeInstanceOf(CollectorCallLimitError);
          expect((err as CollectorCallLimitError).abortSource).toBe(mode);
          expect(elapsed).toBeLessThan(180);
          expect(cancelCount).toBe(1);
          expect((capturedBody as ReadableStream<Uint8Array> | null)?.locked).toBe(false);
          expect(gate.calls).toBe(1);
          expect(logs.find((l) => l.event === "provider_http_attempt")).toMatchObject({
            result: "error",
            error_code: "P_TIMEOUT",
            abort_source: mode,
            calls: 1,
          });
        } finally {
          if (abortTimer !== undefined) clearTimeout(abortTimer);
        }
      }, 5_000);
    }
  }
});
