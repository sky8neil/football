import { describe, expect, it, vi } from "vitest";
import { DomainError } from "../domain/errors.js";
import {
  ApiFootballClient,
  API_FOOTBALL_BASE_URL,
  ProviderDataError,
  ProviderError,
  ProviderHttpError,
  ProviderQuotaExceededError,
} from "./http.js";
import {
  FetchProviderHttpClient,
  isTransientTransportError,
  type ProviderResponseMetadata,
} from "./transport.js";
import type { ApiFootballFixture } from "./types.js";

const TEST_API_KEY = "test-api-key-not-real";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function createRecordingFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

function jsonResponse(
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function createClient(
  fetchImpl: typeof fetch,
  options: {
    baseUrl?: string;
    timeoutMs?: number;
    transientRetryMaxAttempts?: number;
    transientRetryDelayMs?: number;
    sleepImpl?: (ms: number) => Promise<void>;
    onRetry?: (info: { attempt: number; delay_ms: number; error: string; path: string }) => void;
  } = {},
): FetchProviderHttpClient {
  return new FetchProviderHttpClient({
    apiKey: TEST_API_KEY,
    fetchImpl,
    // 单元测试默认不真正等待 1.5 秒；重试用例可显式注入 spy。
    sleepImpl: async () => {},
    ...options,
  });
}

function sampleFixture(): ApiFootballFixture {
  return {
    fixture: {
      id: 1100001,
      date: "2026-08-08T14:00:00Z",
      timestamp: 1783586400,
      status: { short: "NS" },
    },
    league: { id: 39, season: "2026", round: "Round 1" },
    teams: { home: { id: 40 }, away: { id: 41 } },
  };
}

function fixturesEnvelope(response: ApiFootballFixture[]) {
  return {
    get: "fixtures",
    errors: [],
    results: response.length,
    paging: { current: 1, total: 1 },
    response,
  };
}

function expectPlainTransportError(err: unknown): asserts err is Error {
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(ProviderError);
  expect(err).not.toBeInstanceOf(DomainError);
  expect(String(err)).not.toContain(TEST_API_KEY);
}

describe("FetchProviderHttpClient", () => {
  it("拼接 path 并把 query 全部编码进 URLSearchParams", async () => {
    const { fetchImpl, calls } = createRecordingFetch(() => jsonResponse(200, { ok: true }));
    const client = createClient(fetchImpl);

    await client.getJson("fixtures", {
      from: "2026-08-08",
      to: "2026-09-08",
      league: "39",
      season: "2026",
      round: "Regular Season - 1",
      weird: "a&b=c",
    });

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${API_FOOTBALL_BASE_URL}/fixtures`);
    expect(url.searchParams.get("from")).toBe("2026-08-08");
    expect(url.searchParams.get("to")).toBe("2026-09-08");
    expect(url.searchParams.get("league")).toBe("39");
    expect(url.searchParams.get("season")).toBe("2026");
    expect(url.searchParams.get("round")).toBe("Regular Season - 1");
    expect(url.searchParams.get("weird")).toBe("a&b=c");
    expect(url.search).toContain("Regular+Season+-+1");
    expect(url.search).toContain("a%26b%3Dc");
  });

  it("发送 x-apisports-key 与 Accept: application/json", async () => {
    const { fetchImpl, calls } = createRecordingFetch(() => jsonResponse(200, { ok: true }));
    const client = createClient(fetchImpl);

    await client.getJson("status", {});

    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("x-apisports-key")).toBe(TEST_API_KEY);
    expect(headers.get("Accept")).toBe("application/json");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("2xx 解析并返回 JSON 对象", async () => {
    const payload = { get: "status", errors: [], results: 0, response: [] };
    const { fetchImpl } = createRecordingFetch(() => jsonResponse(200, payload));
    const client = createClient(fetchImpl);

    await expect(client.getJson("status", {})).resolves.toEqual(payload);
  });

  it("2xx 但 body 非法 JSON → ProviderDataError", async () => {
    const { fetchImpl } = createRecordingFetch(
      () => new Response("not-json{", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const client = createClient(fetchImpl);

    await expect(client.getJson("fixtures", {})).rejects.toBeInstanceOf(ProviderDataError);
  });

  it("2xx 但 body 非对象 → ProviderDataError", async () => {
    const { fetchImpl } = createRecordingFetch(() => jsonResponse(200, ["not-an-object"]));
    const client = createClient(fetchImpl);

    await expect(client.getJson("fixtures", {})).rejects.toBeInstanceOf(ProviderDataError);
  });

  it("429 → ProviderQuotaExceededError（非 ProviderHttpError）", async () => {
    const { fetchImpl } = createRecordingFetch(
      () => new Response("quota", { status: 429, statusText: "Too Many Requests" }),
    );
    const client = createClient(fetchImpl);

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect(err).not.toBeInstanceOf(ProviderHttpError);
    expect(err).toMatchObject({ resetAt: null });
    expect(String(err)).not.toContain(TEST_API_KEY);
  });

  it("429 可读 reset header 为 resetAt", async () => {
    const resetUnix = 1_783_586_400;
    const { fetchImpl } = createRecordingFetch(() =>
      new Response("quota", {
        status: 429,
        headers: { "x-ratelimit-requests-reset": String(resetUnix) },
      }),
    );
    const client = createClient(fetchImpl);

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect((err as ProviderQuotaExceededError).resetAt?.getTime()).toBe(resetUnix * 1000);
  });

  it("429 读取服务商错误码用于选择恢复时间", async () => {
    const { fetchImpl } = createRecordingFetch(() => new Response(JSON.stringify({ code: "taster_exhausted" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    }));
    const err = await createClient(fetchImpl).getJson("fixtures", {}).catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect(err).toMatchObject({ status: 429, providerCode: "taster_exhausted" });
  });

  it("MR-01 BSD 429 组合头 r=0/t=120 写入 resetAt，响应体读取耗时不计入", async () => {
    const receivedAt = new Date("2026-12-17T08:00:00.000Z");
    let nowMs = receivedAt.getTime();
    const fetchImpl: typeof fetch = async () => {
      const base = new Response(JSON.stringify({}), {
        status: 429,
        headers: { "content-type": "application/json", RateLimit: "30;r=0;t=120" },
      });
      const originalClone = base.clone.bind(base);
      (base as unknown as { clone: () => Response }).clone = () => {
        nowMs += 2_000;
        return originalClone();
      };
      return base;
    };
    const client = new FetchProviderHttpClient({
      apiKey: TEST_API_KEY,
      sourceId: "bsd",
      now: () => new Date(nowMs),
      fetchImpl,
      sleepImpl: async () => {},
    });
    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect((err as ProviderQuotaExceededError).resetAt?.toISOString()).toBe(new Date(receivedAt.getTime() + 120_000).toISOString());
  });

  it("MR-01 BSD 组合头缺 t 时回退独立重置头；body wait 从接收时刻计算", async () => {
    const receivedAt = new Date("2026-12-17T08:00:00.000Z");
    const fallbackFetch: typeof fetch = async () => new Response(JSON.stringify({}), {
      status: 429,
      headers: { "content-type": "application/json", RateLimit: "30;r=0", "x-ratelimit-reset": "90" },
    });
    const fallbackClient = new FetchProviderHttpClient({
      apiKey: TEST_API_KEY,
      sourceId: "bsd",
      now: () => receivedAt,
      fetchImpl: fallbackFetch,
      sleepImpl: async () => {},
    });
    const fallbackErr = await fallbackClient.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect((fallbackErr as ProviderQuotaExceededError).resetAt?.toISOString())
      .toBe(new Date(receivedAt.getTime() + 90_000).toISOString());

    const bodyFetch: typeof fetch = async () => new Response(JSON.stringify({ message: "Please wait 30 seconds" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
    const bodyClient = new FetchProviderHttpClient({
      apiKey: TEST_API_KEY,
      sourceId: "bsd",
      now: () => receivedAt,
      fetchImpl: bodyFetch,
      sleepImpl: async () => {},
    });
    const bodyErr = await bodyClient.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect((bodyErr as ProviderQuotaExceededError).resetAt?.toISOString())
      .toBe(new Date(receivedAt.getTime() + 30_000).toISOString());
  });

  it("408 → ProviderHttpError status=408（§49.13 retry 集合）", async () => {
    const { fetchImpl } = createRecordingFetch(
      () => new Response("timeout", { status: 408, statusText: "Request Timeout" }),
    );
    const client = createClient(fetchImpl);

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ status: 408, code: "PROVIDER_HTTP_408" });
  });

  it("500/502 → ProviderHttpError status>=500（§49.13 retry 集合）", async () => {
    for (const status of [500, 502]) {
      const { fetchImpl } = createRecordingFetch(
        () => new Response("upstream", { status, statusText: "Server Error" }),
      );
      const client = createClient(fetchImpl);
      const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(ProviderHttpError);
      expect(err).toMatchObject({ status });
      expect((err as ProviderHttpError).status).toBeGreaterThanOrEqual(500);
    }
  });

  it("其他 4xx（403）→ ProviderHttpError status=403（不 retry 集合，仅分类）", async () => {
    const { fetchImpl } = createRecordingFetch(
      () => new Response("forbidden", { status: 403, statusText: "Forbidden" }),
    );
    const client = createClient(fetchImpl);

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err).toMatchObject({ status: 403, code: "PROVIDER_HTTP_403" });
  });

  it("Cloudflare WAF 403 HTML/cf-ray 识别为 waf_403 (A-S3-07)", async () => {
    const { fetchImpl } = createRecordingFetch(
      () => new Response("<html><title>Attention Required! | Cloudflare</title></html>", {
        status: 403,
        headers: { "content-type": "text/html", "cf-ray": "99abc-LAX", server: "cloudflare" },
      }),
    );
    const err = await createClient(fetchImpl).getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(err).toMatchObject({ status: 403, providerCode: "waf_403" });
  });

  it("超时 AbortError → 普通 Error（非 ProviderError/DomainError）且带 cause", async () => {
    const abort = new DOMException("The operation was aborted", "AbortError");
    const { fetchImpl } = createRecordingFetch(() => {
      throw abort;
    });
    const client = createClient(fetchImpl);

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expectPlainTransportError(err);
    expect(err.message).toMatch(/provider timeout/i);
    expect(err.cause).toBe(abort);
  });

  it("触发 signal abort → 普通 Error 且 instanceof ProviderError === false", async () => {
    const { fetchImpl } = createRecordingFetch((_url, init) => {
      const signal = init?.signal;
      if (signal == null) {
        throw new Error("missing abort signal");
      }
      if (signal.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        });
      });
    });
    const client = createClient(fetchImpl, { timeoutMs: 1 });

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expectPlainTransportError(err);
    expect(err instanceof ProviderError).toBe(false);
    expect(err instanceof DomainError).toBe(false);
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).name).toBe("AbortError");
  });

  it("网络失败 TypeError('fetch failed') → 普通 Error 非 ProviderError", async () => {
    const network = new TypeError("fetch failed");
    const { fetchImpl } = createRecordingFetch(() => {
      throw network;
    });
    const client = createClient(fetchImpl);

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);
    expectPlainTransportError(err);
    expect(err).not.toBeInstanceOf(ProviderError);
    expect(err.message).toMatch(/provider network/i);
    expect(err.cause).toBe(network);
  });

  it("原始 payload 保留 paging/errors，传输层不裁剪", async () => {
    const payload = {
      get: "fixtures",
      parameters: { league: "39" },
      errors: [],
      results: 0,
      paging: { current: 2, total: 4 },
      response: [],
    };
    const { fetchImpl } = createRecordingFetch(() => jsonResponse(200, payload));
    const client = createClient(fetchImpl);

    const result = await client.getJson("fixtures", { page: "2" });
    expect(result).toEqual(payload);
    expect(result).toMatchObject({
      paging: { current: 2, total: 4 },
      errors: [],
    });
  });

  it("与 ApiFootballClient 集成：fake envelope 端到端返回 fixture 数组", async () => {
    const fixture = sampleFixture();
    const { fetchImpl, calls } = createRecordingFetch(() =>
      jsonResponse(200, fixturesEnvelope([fixture])),
    );
    const http = createClient(fetchImpl);
    const client = new ApiFootballClient(http);

    const result = await client.getFixtures({
      dateFrom: "2026-08-08",
      dateTo: "2026-09-08",
      leagueId: "39",
      season: "2026",
    });

    expect(result).toEqual([fixture]);
    expect(result[0]?.fixture.id).toBe(1100001);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${API_FOOTBALL_BASE_URL}/fixtures`);
    expect(url.searchParams.get("from")).toBe("2026-08-08");
    expect(url.searchParams.get("to")).toBe("2026-09-08");
    expect(url.searchParams.get("league")).toBe("39");
    expect(url.searchParams.get("season")).toBe("2026");
    expect(url.searchParams.get("timezone")).toBe("UTC");
  });

  it("采集 x-ratelimit-month-remaining 与 x-ratelimit-month-reset", async () => {
    const resetUnix = 1_798_848_000;
    let metadata: ProviderResponseMetadata | undefined;
    const { fetchImpl } = createRecordingFetch(() => jsonResponse(200, { ok: true }, {
      "x-ratelimit-month-remaining": "0",
      "x-ratelimit-month-reset": String(resetUnix),
    }));
    const client = new FetchProviderHttpClient({
      apiKey: TEST_API_KEY,
      fetchImpl,
      onResponse: (value) => {
        metadata = value;
      },
    });

    await client.getJson("fixtures", {});

    expect(metadata?.rate_limit_month_remaining).toBe("0");
    expect(metadata?.rate_limit_month_reset).toBe(String(resetUnix));
  });

  it("429 同时带短周期限流头与 x-ratelimit-month-reset 时优先取月重置时间 (CR-V03-12)", async () => {
    const monthResetUnix = 1_798_848_000;
    const { fetchImpl } = createRecordingFetch(() =>
      new Response(JSON.stringify({ message: "Please wait 30 seconds" }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "60",
          "x-ratelimit-reset": "60",
          "x-ratelimit-requests-reset": String(Math.floor(Date.now() / 1000) + 60),
          "x-ratelimit-month-remaining": "0",
          "x-ratelimit-month-reset": String(monthResetUnix),
        },
      }),
    );

    const err = await createClient(fetchImpl).getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect((err as ProviderQuotaExceededError).resetAt?.getTime()).toBe(monthResetUnix * 1000);
  });

  it("429 带 x-ratelimit-month-remaining=0 但无月重置头时不被 retry-after 覆盖 (CR-V03-12)", async () => {
    const { fetchImpl } = createRecordingFetch(() =>
      new Response("quota", {
        status: 429,
        headers: {
          "retry-after": "60",
          "x-ratelimit-month-remaining": "0",
        },
      }),
    );

    const err = await createClient(fetchImpl).getJson("fixtures", {}).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(ProviderQuotaExceededError);
    expect((err as ProviderQuotaExceededError).resetAt).toBeNull();
  });
});

describe("FetchProviderHttpClient 瞬时故障重试 (P1-3)", () => {
  it("isTransientTransportError 只放行超时/断连与 408/502/503/504/525", () => {
    expect(isTransientTransportError(new Error("provider timeout error"))).toBe(true);
    expect(isTransientTransportError(new TypeError("fetch failed"))).toBe(true);
    for (const status of [408, 502, 503, 504, 525]) {
      expect(isTransientTransportError(new ProviderHttpError(status, `provider HTTP ${status}`))).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 429, 500]) {
      expect(isTransientTransportError(new ProviderHttpError(status, `provider HTTP ${status}`))).toBe(false);
    }
    expect(isTransientTransportError(new ProviderQuotaExceededError(null, null))).toBe(false);
    expect(isTransientTransportError(new ProviderDataError("bad json"))).toBe(false);
  });

  it("超时后等待 1500ms 重试一次并成功，日志不含 apiKey", async () => {
    const sleepImpl = vi.fn(async () => {});
    const onRetry = vi.fn();
    let calls = 0;
    const { fetchImpl } = createRecordingFetch(() => {
      calls += 1;
      if (calls === 1) throw new DOMException("The operation was aborted", "AbortError");
      return jsonResponse(200, { ok: true });
    });
    const client = createClient(fetchImpl, { sleepImpl, onRetry });

    await expect(client.getJson("fixtures", {})).resolves.toEqual({ ok: true });

    expect(calls).toBe(2);
    expect(sleepImpl).toHaveBeenCalledTimes(1);
    expect(sleepImpl).toHaveBeenCalledWith(1500);
    expect(onRetry).toHaveBeenCalledWith({
      attempt: 1,
      delay_ms: 1500,
      error: expect.stringMatching(/provider timeout/i),
      path: "fixtures",
    });
    expect(JSON.stringify(onRetry.mock.calls)).not.toContain(TEST_API_KEY);
  });

  it.each([408, 502, 503, 504, 525])("HTTP %s 重试一次后成功", async (status) => {
    const sleepImpl = vi.fn(async () => {});
    let calls = 0;
    const { fetchImpl } = createRecordingFetch(() => {
      calls += 1;
      if (calls === 1) return new Response("upstream", { status, statusText: "Upstream Error" });
      return jsonResponse(200, { ok: true });
    });
    const client = createClient(fetchImpl, { sleepImpl });

    await expect(client.getJson("fixtures", {})).resolves.toEqual({ ok: true });

    expect(calls).toBe(2);
    expect(sleepImpl).toHaveBeenCalledWith(1500);
  });

  it("连续 2 次超时后直接抛出，不无限重试", async () => {
    const sleepImpl = vi.fn(async () => {});
    let calls = 0;
    const { fetchImpl } = createRecordingFetch(() => {
      calls += 1;
      throw new DOMException("The operation was aborted", "AbortError");
    });
    const client = createClient(fetchImpl, { sleepImpl });

    const err = await client.getJson("fixtures", {}).catch((caught: unknown) => caught);

    expectPlainTransportError(err);
    expect(err.message).toMatch(/provider timeout/i);
    expect(calls).toBe(2);
    expect(sleepImpl).toHaveBeenCalledTimes(1);
  });

  it.each([429, 401, 403, 404])("HTTP %s 不重试", async (status) => {
    const sleepImpl = vi.fn(async () => {});
    let calls = 0;
    const { fetchImpl } = createRecordingFetch(() => {
      calls += 1;
      return new Response("error", { status, statusText: "Error" });
    });
    const client = createClient(fetchImpl, { sleepImpl });

    await client.getJson("fixtures", {}).catch(() => undefined);

    expect(calls).toBe(1);
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it("调用参数 disableTransientRetry 跳过重试", async () => {
    const sleepImpl = vi.fn(async () => {});
    let calls = 0;
    const { fetchImpl } = createRecordingFetch(() => {
      calls += 1;
      throw new DOMException("The operation was aborted", "AbortError");
    });
    const client = createClient(fetchImpl, { sleepImpl });

    const err = await client
      .getJsonResponse("fixtures", {}, {}, { disableTransientRetry: true })
      .catch((caught: unknown) => caught);

    expectPlainTransportError(err);
    expect(calls).toBe(1);
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it("reads split multi-byte UTF-8 JSON chunks cleanly via single reader and leaves stream unlocked", async () => {
    const raw = new TextEncoder().encode(JSON.stringify({ name: "英超⚽测试" }));
    const splitAt = raw.findIndex((b) => b >= 0xe0) + 1;
    let bodyRef: ReadableStream<Uint8Array> | null = null;
    const { fetchImpl } = createRecordingFetch(() => {
      bodyRef = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(raw.subarray(0, splitAt));
          controller.enqueue(raw.subarray(splitAt));
          controller.close();
        },
      });
      return new Response(bodyRef, { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = createClient(fetchImpl);
    await expect(client.getJson("status", {})).resolves.toEqual({ name: "英超⚽测试" });
    expect((bodyRef as ReadableStream<Uint8Array> | null)?.locked).toBe(false);
  });

  it.each([200, 429, 500])(
    "[A11] HTTP %s timeout exits promptly when ReadableStream.cancel() never resolves, cancels once, and unlocks stream",
    async (status) => {
      let cancelCalls = 0;
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelCalls += 1;
          return new Promise(() => {});
        },
      });
      const client = new FetchProviderHttpClient({
        apiKey: "test",
        timeoutMs: 30,
        fetchImpl: (async () => new Response(stream, { status })) as unknown as typeof fetch,
      });

      const result = await Promise.race([
        client.getJsonResponse("fixtures", {}, {}, { disableTransientRetry: true }).catch((error: unknown) => error),
        new Promise((resolve) => {
          setTimeout(() => resolve("STILL_PENDING"), 250);
        }),
      ]);

      expect(result).not.toBe("STILL_PENDING");
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toMatch(/provider timeout/i);
      expect(cancelCalls).toBe(1);
      expect(stream.locked).toBe(false);
    },
  );

  it.each([200, 429, 500])(
    "[A11] HTTP %s timeout exits promptly when ReadableStream.cancel() rejects without unhandled rejection",
    async (status) => {
      let cancelCalls = 0;
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelCalls += 1;
          return Promise.reject(new Error("cancel failed"));
        },
      });
      const client = new FetchProviderHttpClient({
        apiKey: "test",
        timeoutMs: 30,
        fetchImpl: (async () => new Response(stream, { status })) as unknown as typeof fetch,
      });

      const result = await client
        .getJsonResponse("fixtures", {}, {}, { disableTransientRetry: true })
        .catch((error: unknown) => error);

      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toMatch(/provider timeout/i);
      expect(cancelCalls).toBe(1);
      expect(stream.locked).toBe(false);
    },
  );
});
