import type { ProviderHttpClient, ProviderHttpRequestOptions, ProviderHttpResponse } from "../provider/adapter.js";
import type { ProviderResponseMetadata } from "../provider/transport.js";
import { FetchProviderHttpClient } from "../provider/transport.js";
import type { ProviderSource } from "../provider/sources.js";
import { ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "../provider/http.js";
import type { CollectorRateLimit } from "../shared/collector-contract.js";

export class CollectorCallLimitError extends Error {
  constructor(readonly kind: "max_calls" | "deadline" | "timeout" | "busy") {
    super(`collector ${kind}`);
    this.name = "CollectorCallLimitError";
  }
}

export interface CollectorCallGateOptions {
  maxCalls: number;
  deadlineMs: number;
  now?: () => number;
  onBeforeCall?: () => void;
}

/** 唯一计数闸门：每页、缓存验证、失败外呼各计一次；适配器 beforeRequest 不再重复计数。 */
export class CollectorCallGate {
  calls = 0;
  saw304 = false;
  lastStatus: number | null = null;
  private readonly now: () => number;

  constructor(private readonly options: CollectorCallGateOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  remainingMs(): number {
    return this.options.deadlineMs - this.now();
  }

  beforeCall(): void {
    if (this.now() >= this.options.deadlineMs) throw new CollectorCallLimitError("deadline");
    if (this.calls >= this.options.maxCalls) throw new CollectorCallLimitError("max_calls");
    this.calls += 1;
    this.options.onBeforeCall?.();
  }
}

export class RateLimitTracker {
  private limit: number | null = null;
  private remaining: number | null = null;
  private resetAt: string | null = null;
  private scope: CollectorRateLimit["scope"] = null;
  private sawUnknownAfterKnown = false;

  observe(metadata: ProviderResponseMetadata): void {
    const limit = parseNonNegative(metadata.rate_limit_limit);
    const remaining = parseNonNegative(metadata.rate_limit_remaining ?? metadata.requests_available_minute);
    const resetAt = normalizeReset(metadata.rate_limit_reset ?? metadata.request_counter_reset ?? metadata.rate_limit_month_reset ?? metadata.retry_after);
    if (limit !== null) this.limit = this.limit === null ? limit : Math.min(this.limit, limit);
    if (remaining !== null) this.remaining = this.remaining === null ? remaining : Math.min(this.remaining, remaining);
    else if (this.remaining !== null) this.sawUnknownAfterKnown = true;
    if (resetAt !== null) this.resetAt = resetAt;
    if (this.limit !== null || this.remaining !== null || this.resetAt !== null) this.scope = "key";
  }

  snapshot(): CollectorRateLimit | null {
    if (this.limit === null && this.remaining === null && this.resetAt === null) return null;
    return {
      limit: this.limit,
      remaining: this.remaining,
      reset_at: this.resetAt,
      scope: this.scope,
    };
  }
}

function parseNonNegative(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function normalizeReset(value: string | null | undefined, nowMs = Date.now()): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) {
    const numeric = Number(raw);
    if (!Number.isSafeInteger(numeric)) return null;
    if (numeric < 1_000_000_000) {
      return new Date(nowMs + numeric * 1000).toISOString();
    }
    const ms = numeric > 10_000_000_000 ? numeric : numeric * 1000;
    return new Date(ms).toISOString();
  }
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export interface CountingHttpClientOptions {
  source: ProviderSource;
  apiKey: string;
  gate: CollectorCallGate;
  tracker: RateLimitTracker;
  upstreamTimeoutMs: number;
  fetchImpl?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  signal?: AbortSignal;
}

/**
 * 包装既有 FetchProviderHttpClient：强制禁用瞬时重试，实际 HTTP 发出前通过唯一计数闸门。
 */
export class CountingProviderHttpClient implements ProviderHttpClient {
  private readonly inner: FetchProviderHttpClient;
  private readonly baseFetch: typeof fetch;
  private readonly outerSignal: AbortSignal | undefined;
  private activeSignal: AbortSignal | undefined;

  constructor(options: CountingHttpClientOptions) {
    this.gate = options.gate;
    this.tracker = options.tracker;
    this.source = options.source;
    this.outerSignal = options.signal;
    this.baseFetch = options.fetchImpl ?? fetch;
    const fetchImpl: typeof fetch = (input, init) => {
      const outer = init?.signal;
      const deadline = this.activeSignal;
      let signal = outer ?? undefined;
      if (deadline !== undefined) {
        if (outer === undefined || outer === null) {
          signal = deadline;
        } else {
          const controller = new AbortController();
          const abort = () => controller.abort();
          if (outer.aborted || deadline.aborted) controller.abort();
          outer.addEventListener("abort", abort, { once: true });
          deadline.addEventListener("abort", abort, { once: true });
          signal = controller.signal;
        }
      }
      return this.baseFetch(input, signal === undefined ? init : { ...init, signal });
    };
    this.inner = new FetchProviderHttpClient({
      apiKey: options.apiKey,
      baseUrl: options.source.base_url,
      authHeaderName: options.source.auth.header,
      authScheme: options.source.auth.scheme,
      timeoutMs: options.upstreamTimeoutMs,
      transientRetryMaxAttempts: 0,
      fetchImpl,
      onResponse: (metadata) => this.tracker.observe(metadata),
    });
  }

  private readonly gate: CollectorCallGate;
  private readonly tracker: RateLimitTracker;
  private readonly source: ProviderSource;

  async getJson(path: string, query: Record<string, string>, options?: ProviderHttpRequestOptions): Promise<unknown> {
    return (await this.getJsonResponse(path, query, undefined, options)).data;
  }

  async getJsonResponse(
    path: string,
    query: Record<string, string>,
    headers?: Record<string, string>,
    _options?: ProviderHttpRequestOptions,
  ): Promise<ProviderHttpResponse> {
    const remaining = this.gate.remainingMs();
    if (remaining <= 0) throw new CollectorCallLimitError("deadline");
    this.gate.beforeCall();
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (this.outerSignal !== undefined) {
      if (this.outerSignal.aborted) controller.abort();
      else this.outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
    this.activeSignal = controller.signal;
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining));
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await this.inner.getJsonResponse(path, query, headers ?? {}, { disableTransientRetry: true });
      this.gate.lastStatus = response.status;
      if (response.status === 304) this.gate.saw304 = true;
      return response;
    } catch (error) {
      if (error instanceof ProviderQuotaExceededError || error instanceof ProviderHttpError || error instanceof ProviderDataError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (/timeout|abort/i.test(message)) throw new CollectorCallLimitError("timeout");
      throw error;
    } finally {
      clearTimeout(timer);
      this.outerSignal?.removeEventListener("abort", onOuterAbort);
      this.activeSignal = undefined;
    }
  }
}
