import type { ProviderHttpClient, ProviderHttpRequestOptions, ProviderHttpResponse } from "../provider/adapter.js";
import type { ProviderResponseMetadata } from "../provider/transport.js";
import { FetchProviderHttpClient, parseProviderQuotaHeaders } from "../provider/transport.js";
import type { ProviderSource } from "../provider/sources.js";
import { ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "../provider/http.js";
import type { CollectorRateLimit } from "../shared/collector-contract.js";

export type CollectorAbortSource = "external_abort" | "budget_deadline" | "upstream_timeout";

export class CollectorCallLimitError extends Error {
  constructor(
    readonly kind: "max_calls" | "deadline" | "timeout" | "busy",
    readonly abortSource?: CollectorAbortSource,
  ) {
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

export interface RateLimitTrackerOptions {
  sourceId?: string;
  now?: () => Date;
}

export class RateLimitTracker {
  private limit: number | null = null;
  private remaining: number | null = null;
  private resetAtMs: number | null = null;
  private scope: CollectorRateLimit["scope"] = null;
  private readonly sourceId: string | undefined;
  private readonly now: () => Date;

  constructor(options: RateLimitTrackerOptions = {}) {
    this.sourceId = options.sourceId;
    this.now = options.now ?? (() => new Date());
  }

  observe(metadata: ProviderResponseMetadata): void {
    const now = this.now();
    // 跨过旧重置点后清空旧余额再接收新值。
    if (this.resetAtMs !== null && now.getTime() >= this.resetAtMs) {
      this.limit = null;
      this.remaining = null;
      this.resetAtMs = null;
      this.scope = null;
    }
    const limit = parseNonNegative(metadata.rate_limit_limit);
    const parsed = parseProviderQuotaHeaders(this.sourceId, metadata, now);
    if (limit !== null) this.limit = this.limit === null ? limit : Math.min(this.limit, limit);
    // 同窗口多页取最小已知余额；缺失字段不覆盖已有余额。
    if (parsed.remaining !== null) this.remaining = this.remaining === null ? parsed.remaining : Math.min(this.remaining, parsed.remaining);
    if (parsed.reset_at !== null) this.resetAtMs = parsed.reset_at.getTime();
    if (this.limit !== null || this.remaining !== null || this.resetAtMs !== null) this.scope = "key";
  }

  snapshot(): CollectorRateLimit | null {
    if (this.limit === null && this.remaining === null && this.resetAtMs === null) return null;
    return {
      limit: this.limit,
      remaining: this.remaining,
      reset_at: this.resetAtMs === null ? null : new Date(this.resetAtMs).toISOString(),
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

export interface CountingHttpClientOptions {
  source: ProviderSource;
  apiKey: string;
  gate: CollectorCallGate;
  tracker: RateLimitTracker;
  upstreamTimeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
  signal?: AbortSignal;
  requestContext?: {
    request_id: string;
    attempt_id: string;
    job: string;
    effective_timeout_ms: number;
  };
}

/**
 * 包装既有 FetchProviderHttpClient：强制禁用瞬时重试，实际 HTTP 发出前通过唯一计数闸门。
 */
export class CountingProviderHttpClient implements ProviderHttpClient {
  private readonly inner: FetchProviderHttpClient;
  private readonly baseFetch: typeof fetch;
  private readonly outerSignal: AbortSignal | undefined;
  private activeSignal: AbortSignal | undefined;
  private activeAbortSource: CollectorAbortSource | undefined;
  private activeCleanups: Array<() => void> = [];
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;
  private readonly now: () => Date;
  private readonly requestContext: CountingHttpClientOptions["requestContext"];

  constructor(options: CountingHttpClientOptions) {
    this.gate = options.gate;
    this.tracker = options.tracker;
    this.source = options.source;
    this.outerSignal = options.signal;
    this.baseFetch = options.fetchImpl ?? fetch;
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
    this.requestContext = options.requestContext;
    const fetchImpl: typeof fetch = (input, init) => {
      const outer = init?.signal;
      const deadline = this.activeSignal;
      let signal = outer ?? undefined;
      if (deadline !== undefined) {
        if (outer === undefined || outer === null) {
          signal = deadline;
        } else {
          const controller = new AbortController();
          const onUpstreamAbort = () => {
            if (this.activeAbortSource === undefined) this.activeAbortSource = "upstream_timeout";
            controller.abort(outer.reason);
          };
          const onDeadlineAbort = () => {
            controller.abort(deadline.reason);
          };
          if (outer.aborted) {
            if (this.activeAbortSource === undefined) this.activeAbortSource = "upstream_timeout";
            controller.abort(outer.reason);
          } else if (deadline.aborted) {
            controller.abort(deadline.reason);
          }
          outer.addEventListener("abort", onUpstreamAbort, { once: true });
          deadline.addEventListener("abort", onDeadlineAbort, { once: true });
          signal = controller.signal;
          // 17.1：必须在整个 getJsonResponse 生命周期（含正文读取）结束后才清理监听，不能在 headers 到达时断开。
          this.activeCleanups.push(() => {
            outer.removeEventListener("abort", onUpstreamAbort);
            deadline.removeEventListener("abort", onDeadlineAbort);
          });
          return this.baseFetch(input, { ...init, signal });
        }
      }
      return this.baseFetch(input, signal === undefined ? init : { ...init, signal });
    };
    this.inner = new FetchProviderHttpClient({
      apiKey: options.apiKey,
      sourceId: options.source.source_id,
      ...(options.now === undefined ? {} : { now: options.now }),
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
    this.activeAbortSource = undefined;
    this.activeCleanups = [];
    const setAbortSource = (source: CollectorAbortSource) => {
      if (this.activeAbortSource === undefined) this.activeAbortSource = source;
    };
    const onOuterAbort = () => {
      setAbortSource("external_abort");
      controller.abort(this.outerSignal?.reason);
    };
    if (this.outerSignal !== undefined) {
      if (this.outerSignal.aborted) {
        setAbortSource("external_abort");
        controller.abort(this.outerSignal.reason);
      } else {
        this.outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }
    this.activeSignal = controller.signal;
    const timer = setTimeout(() => {
      setAbortSource("budget_deadline");
      controller.abort(new DOMException("The operation timed out", "AbortError"));
    }, Math.max(1, remaining));
    if (typeof timer.unref === "function") timer.unref();
    const startedAt = this.now().getTime();
    try {
      const response = await this.inner.getJsonResponse(path, query, headers ?? {}, {
        disableTransientRetry: true,
        signal: controller.signal,
      });
      // 17.1：消费正文完毕后、返回成功前再次核对截止与中止状态。
      if (controller.signal.aborted || this.gate.remainingMs() <= 0) {
        if (this.activeAbortSource === undefined && this.gate.remainingMs() <= 0) {
          setAbortSource("budget_deadline");
        }
        throw new Error("provider timeout error");
      }
      this.gate.lastStatus = response.status;
      if (response.status === 304) this.gate.saw304 = true;
      this.log?.({
        level: "debug",
        event: "provider_http_attempt",
        source_id: this.source.source_id,
        provider: this.source.source_id,
        phase: "response",
        status: response.status,
        result: "ok",
        elapsed_ms: Math.max(0, this.now().getTime() - startedAt),
        calls: this.gate.calls,
        remaining_budget_ms: remaining,
        ...(this.requestContext === undefined ? {} : this.requestContext),
      });
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const aborted = this.activeAbortSource !== undefined || controller.signal.aborted;
      const code = aborted
        ? "P_TIMEOUT"
        : error instanceof ProviderQuotaExceededError
          ? "P_RATE_LIMIT"
          : error instanceof ProviderHttpError
            ? (error.status === 401 || error.status === 403
              ? "P_UNAUTHORIZED"
              : error.status >= 500 ? "P_SERVER_ERROR" : "P_INVALID_DATA")
            : /timeout|abort/i.test(message) ? "P_TIMEOUT" : "P_NETWORK";
      const abortSource = this.activeAbortSource
        ?? (code === "P_TIMEOUT" ? "upstream_timeout" : undefined);
      this.log?.({
        level: "debug",
        event: "provider_http_attempt",
        source_id: this.source.source_id,
        provider: this.source.source_id,
        phase: "response",
        result: "error",
        error_code: code,
        elapsed_ms: Math.max(0, this.now().getTime() - startedAt),
        calls: this.gate.calls,
        remaining_budget_ms: remaining,
        ...(abortSource === undefined ? {} : { abort_source: abortSource }),
        ...(this.requestContext === undefined ? {} : this.requestContext),
      });
      if (!aborted && (error instanceof ProviderQuotaExceededError || error instanceof ProviderHttpError || error instanceof ProviderDataError)) {
        throw error;
      }
      if (aborted || /timeout|abort/i.test(message)) {
        throw new CollectorCallLimitError("timeout", abortSource);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.outerSignal?.removeEventListener("abort", onOuterAbort);
      const cleanups = this.activeCleanups;
      this.activeCleanups = [];
      for (const cleanup of cleanups) cleanup();
      this.activeSignal = undefined;
      this.activeAbortSource = undefined;
    }
  }
}
