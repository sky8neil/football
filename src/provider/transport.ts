/**
 * API-Football 真实 HTTP 传输层（阶段 B2）。
 *
 * 实现 ProviderHttpClient：拼 URL、认证头、传输超时、按 HTTP 状态分类错误。
 * 不重复 ApiFootballClient 的只读白名单、envelope 解码或 payload 校验。
 *
 * 真实凭证只经调用方注入，本文件不读取环境、不打印 key；key 绝不进入日志/错误 message。
 *
 * 错误分类严格按 MVP §49.13：
 * - 429 → ProviderQuotaExceededError（不 retry）
 * - 408 / 5xx → ProviderHttpError（loader retry）
 * - 其他非 2xx → ProviderHttpError（不 retry）
 * - 网络/超时 → 普通 Error（可 retry）；不得包装成 ProviderError/DomainError
 */
import {
  API_FOOTBALL_BASE_URL,
  ProviderDataError,
  ProviderHttpError,
  ProviderQuotaExceededError,
  type ProviderHttpClient,
} from "./http.js";
import type { ProviderHttpRequestOptions } from "./adapter.js";

/** 仅传输层超时，不进入业务判断（loader/sync 的 retry 与窗口仍由调用方决定）。 */
const DEFAULT_TIMEOUT_MS = 8_000;

/** P1-3：可重试的瞬时 HTTP 状态（其余 4xx/5xx 不重试）。 */
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 502, 503, 504, 525]);

const QUOTA_RESET_HEADERS = [
  "x-ratelimit-requests-reset",
  "x-ratelimit-reset",
  "x-requestcounter-reset",
  "retry-after",
  "x-ratelimit-month-reset",
] as const;

export interface FetchProviderHttpClientOptions {
  apiKey: string;
  /** 上游来源，用于按来源解析 RateLimit 组合头（BSD 等）。 */
  sourceId?: string;
  /** 可注入时钟；收到响应头时立即取时刻计算相对重置时间。 */
  now?: () => Date;
  baseUrl?: string;
  authHeaderName?: string;
  authScheme?: "raw" | "token" | "bearer";
  /** 仅传输层超时，不进入业务判断。默认 8_000ms。 */
  timeoutMs?: number;
  /** 可注入，测试用 fake。默认 Node 内置全局 fetch。 */
  fetchImpl?: typeof fetch;
  onResponse?: (metadata: ProviderResponseMetadata) => void;
  defaultHeaders?: Record<string, string>;
  /** 瞬时故障（超时/断连/408/502/503/504/525）最大重试次数，默认 1。 */
  transientRetryMaxAttempts?: number;
  /** 瞬时故障重试等待时间（毫秒），默认 1_500。 */
  transientRetryDelayMs?: number;
  /** 可注入等待函数，供测试 mock；默认 setTimeout。 */
  sleepImpl?: (ms: number) => Promise<void>;
  /** 重试日志回调（不得输出 apiKey）。 */
  onRetry?: (info: { attempt: number; delay_ms: number; error: string; path: string }) => void;
}

export interface ProviderResponseMetadata {
  status: number;
  rate_limit: string | null;
  rate_limit_policy: string | null;
  retry_after: string | null;
  requests_available_minute: string | null;
  request_counter_reset: string | null;
  rate_limit_limit: string | null;
  rate_limit_remaining: string | null;
  rate_limit_reset: string | null;
  rate_limit_month_remaining?: string | null;
  rate_limit_month_reset?: string | null;
  etag: string | null;
}

export interface ProviderQuotaObservation {
  remaining: number | null;
  reset_at: Date | null;
}

function parseQuotaInteger(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseRateLimitParam(value: string | null | undefined, name: string): number | null {
  if (value === null || value === undefined) return null;
  const match = new RegExp(`(?:^|[;,\\s])${name}\\s*=\\s*([0-9]+)`, "i").exec(value);
  return match === null ? null : parseQuotaInteger(match[1] ?? null);
}

function parseQuotaResetAt(value: string | null | undefined, now: Date): Date | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isSafeInteger(numeric) || numeric < 0) return null;
    if (numeric >= 1e12) return new Date(numeric);
    if (numeric >= 1e9) return new Date(numeric * 1000);
    return new Date(now.getTime() + numeric * 1000);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
}

/**
 * 只解析本次响应的余额字段（不计算重置时间），供冻结时刻后的失败分支判断零余额。
 */
export function parseProviderQuotaRemaining(
  sourceId: string | null | undefined,
  metadata: ProviderResponseMetadata,
): number | null {
  const remainingFallback = parseQuotaInteger(metadata.rate_limit_remaining)
    ?? parseQuotaInteger(metadata.requests_available_minute);
  if (sourceId === "fd") {
    return parseQuotaInteger(metadata.requests_available_minute) ?? parseQuotaInteger(metadata.rate_limit_remaining);
  }
  if (sourceId === "bsd") {
    return parseRateLimitParam(metadata.rate_limit, "r") ?? remainingFallback;
  }
  return remainingFallback;
}

/**
 * 02：统一本地与 collector 两端的配额响应头解析。
 * BSD 优先读取组合头的 r/t，缺失字段分别回退到独立头；保留有效的 0；
 * 按接收时间 now 计算 UTC reset_at。其他来源保持各自的独立头语义。
 */
export function parseProviderQuotaHeaders(
  sourceId: string | null | undefined,
  metadata: ProviderResponseMetadata,
  now: Date,
): ProviderQuotaObservation {
  const resetFallback = parseQuotaResetAt(metadata.rate_limit_reset, now)
    ?? parseQuotaResetAt(metadata.request_counter_reset, now)
    ?? parseQuotaResetAt(metadata.retry_after, now)
    ?? parseQuotaResetAt(metadata.rate_limit_month_reset, now);
  if (sourceId === "fd") {
    return {
      remaining: parseProviderQuotaRemaining("fd", metadata),
      reset_at: parseQuotaResetAt(metadata.request_counter_reset, now)
        ?? parseQuotaResetAt(metadata.retry_after, now)
        ?? parseQuotaResetAt(metadata.rate_limit_reset, now),
    };
  }
  if (sourceId === "bsd") {
    const combinedResetSeconds = parseRateLimitParam(metadata.rate_limit, "t");
    return {
      remaining: parseProviderQuotaRemaining("bsd", metadata),
      reset_at: combinedResetSeconds !== null
        ? new Date(now.getTime() + combinedResetSeconds * 1000)
        : resetFallback,
    };
  }
  return { remaining: parseProviderQuotaRemaining(sourceId, metadata), reset_at: resetFallback };
}

export function nextUtcMidnight(now: Date): Date {
  const midnight = new Date(now.getTime());
  midnight.setUTCHours(24, 0, 0, 0);
  return midnight;
}

/** R3-02：BSD taster_exhausted 无明确上游恢复时间时，按收到响应头的 UTC 次日 00:00:00.000Z 恢复。 */
export function resolveBsdTasterExhaustedResetAt(
  sourceId: string | null | undefined,
  providerCode: string | null | undefined,
  explicitResetAt: Date | null,
  receivedAt: Date,
): Date | null {
  if (explicitResetAt !== null) return explicitResetAt;
  if (sourceId === "bsd" && providerCode === "taster_exhausted") {
    return nextUtcMidnight(receivedAt);
  }
  return null;
}

export class FetchProviderHttpClient implements ProviderHttpClient {
  private readonly apiKey: string;
  private readonly sourceId: string | undefined;
  private readonly now: () => Date;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly authHeaderName: string;
  private readonly authScheme: "raw" | "token" | "bearer";
  private readonly onResponse: ((metadata: ProviderResponseMetadata) => void) | undefined;
  private readonly defaultHeaders: Record<string, string>;
  private readonly transientRetryMaxAttempts: number;
  private readonly transientRetryDelayMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly onRetry: ((info: { attempt: number; delay_ms: number; error: string; path: string }) => void) | undefined;

  constructor(options: FetchProviderHttpClientOptions) {
    this.apiKey = options.apiKey;
    this.sourceId = options.sourceId;
    this.now = options.now ?? (() => new Date());
    this.baseUrl = options.baseUrl ?? API_FOOTBALL_BASE_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authHeaderName = options.authHeaderName ?? "x-apisports-key";
    this.authScheme = options.authScheme ?? "raw";
    this.onResponse = options.onResponse;
    this.defaultHeaders = options.defaultHeaders ?? {};
    this.transientRetryMaxAttempts = Math.max(0, options.transientRetryMaxAttempts ?? 1);
    this.transientRetryDelayMs = Math.max(0, options.transientRetryDelayMs ?? 1_500);
    this.sleepImpl = options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }));
    this.onRetry = options.onRetry;
  }

  async getJson(
    path: string,
    query: Record<string, string>,
    options: ProviderHttpRequestOptions = {},
  ): Promise<unknown> {
    return (await this.getJsonResponse(path, query, {}, options)).data;
  }

  async getJsonResponse(
    path: string,
    query: Record<string, string>,
    extraHeaders: Record<string, string> = {},
    options: ProviderHttpRequestOptions = {},
  ): Promise<{ data: unknown; status: number; headers: Headers }> {
    const maxRetries = options.disableTransientRetry === true ? 0 : this.transientRetryMaxAttempts;
    let attempt = 0;
    for (;;) {
      try {
        return await this.getJsonResponseOnce(path, query, extraHeaders, options.signal);
      } catch (error) {
        if (options.signal?.aborted || !isTransientTransportError(error) || attempt >= maxRetries) throw error;
        attempt += 1;
        this.onRetry?.({
          attempt,
          delay_ms: this.transientRetryDelayMs,
          error: transportErrorMessage(error),
          path,
        });
        await this.sleepImpl(this.transientRetryDelayMs);
      }
    }
  }

  private async getJsonResponseOnce(
    path: string,
    query: Record<string, string>,
    extraHeaders: Record<string, string>,
    externalSignal?: AbortSignal,
  ): Promise<{ data: unknown; status: number; headers: Headers }> {
    const url = buildRequestUrl(this.baseUrl, path, query);
    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    const deadlineAtMs = Number.isFinite(this.timeoutMs) ? Date.now() + Math.max(0, this.timeoutMs) : Infinity;
    const onExternalAbort = () => {
      if (controller.signal.aborted) return;
      externallyAborted = true;
      controller.abort(externalSignal?.reason ?? new DOMException("The operation was aborted", "AbortError"));
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort(new DOMException("The operation timed out", "AbortError"));
    }, this.timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    const abortErrorFromSignal = (): Error => {
      const reason = controller.signal.reason;
      if (reason instanceof Error && isAbortOrTimeout(reason)) return reason;
      return new DOMException(timedOut ? "The operation timed out" : "The operation was aborted", "AbortError");
    };
    const ensureNotAborted = (): void => {
      if (!controller.signal.aborted && !externallyAborted && !timedOut && Date.now() >= deadlineAtMs && this.timeoutMs > 0) {
        timedOut = true;
        controller.abort(new DOMException("The operation timed out", "AbortError"));
      }
      if (controller.signal.aborted || externallyAborted || timedOut) {
        throw wrapTransportFailure(abortErrorFromSignal());
      }
    };

    let response: Response | undefined;
    let bodyReadHandled = false;
    try {
      ensureNotAborted();
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            ...this.defaultHeaders,
            ...extraHeaders,
            [this.authHeaderName]: this.authScheme === "token"
              ? `Token ${this.apiKey}`
              : this.authScheme === "bearer" ? `Bearer ${this.apiKey}` : this.apiKey,
            Accept: "application/json",
          },
          signal: controller.signal,
        });
      } catch (err) {
        throw wrapTransportFailure(err);
      }

      // MR-01：收到响应头即固定接收时刻，后续读取响应体的耗时不得重复计入相对重置时间。
      const receivedAt = this.now();
      const status = response.status;
      const metadata = responseMetadata(response);
      this.onResponse?.(metadata);

      if (status === 304) {
        ensureNotAborted();
        void response.body?.cancel().catch(() => {});
        return { data: null, status, headers: response.headers };
      }

      if (status === 429) {
        let bodyText = "";
        bodyReadHandled = true;
        try {
          bodyText = await readResponseTextWithAbort(response, controller.signal);
        } catch (err) {
          if (controller.signal.aborted || isAbortOrTimeoutError(err)) {
            throw wrapTransportFailure(controller.signal.aborted ? abortErrorFromSignal() : err);
          }
          bodyText = "";
        }
        ensureNotAborted();
        const details = parseQuotaDetailsFromText(bodyText, receivedAt);
        const explicitResetAt = this.sourceId === "bsd"
          ? (parseProviderQuotaHeaders("bsd", metadata, receivedAt).reset_at ?? details.reset_at)
          : readQuotaResetAt(response, details.reset_at, receivedAt);
        const resetAt = resolveBsdTasterExhaustedResetAt(this.sourceId, details.code, explicitResetAt, receivedAt);
        throw new ProviderQuotaExceededError(resetAt, details.code);
      }
      if (status < 200 || status >= 300) {
        let bodyText = "";
        bodyReadHandled = true;
        try {
          bodyText = await readResponseTextWithAbort(response, controller.signal);
        } catch (err) {
          if (controller.signal.aborted || isAbortOrTimeoutError(err)) {
            throw wrapTransportFailure(controller.signal.aborted ? abortErrorFromSignal() : err);
          }
          bodyText = "";
        }
        ensureNotAborted();
        throw new ProviderHttpError(
          status,
          httpErrorMessage(status, response.statusText),
          extractProviderErrorCodeFromText(status, response.headers, bodyText),
        );
      }

      let bodyText: string;
      bodyReadHandled = true;
      try {
        bodyText = await readResponseTextWithAbort(response, controller.signal);
      } catch (err) {
        if (controller.signal.aborted || isAbortOrTimeoutError(err)) {
          throw wrapTransportFailure(controller.signal.aborted ? abortErrorFromSignal() : err);
        }
        throw new ProviderDataError("provider response is not valid JSON");
      }
      ensureNotAborted();

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        // 中止/超时优先于无效 JSON 映射
        ensureNotAborted();
        throw new ProviderDataError("provider response is not valid JSON");
      }
      ensureNotAborted();
      if (!isJsonObject(parsed)) {
        throw new ProviderDataError("provider response is not a JSON object");
      }
      ensureNotAborted();
      return { data: parsed, status, headers: response.headers };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if ((controller.signal.aborted || externallyAborted || timedOut) && response !== undefined && !bodyReadHandled) {
        void response.body?.cancel().catch(() => {});
      }
    }
  }
}

/**
 * P1-3：判定传输层错误是否为可重试的瞬时故障。
 * 429/数据格式错/401/403/404 等明确不可重试；普通网络/超时 Error 可重试。
 */
export function isTransientTransportError(error: unknown): boolean {
  if (error instanceof ProviderQuotaExceededError) return false;
  if (error instanceof ProviderDataError) return false;
  if (error instanceof ProviderHttpError) return TRANSIENT_HTTP_STATUSES.has(error.status);
  return error instanceof Error;
}

function transportErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseMetadata(response: Response): ProviderResponseMetadata {
  return {
    status: response.status,
    rate_limit: response.headers.get("ratelimit"),
    rate_limit_policy: response.headers.get("ratelimit-policy"),
    retry_after: response.headers.get("retry-after"),
    requests_available_minute: response.headers.get("x-requests-available-minute"),
    request_counter_reset: response.headers.get("x-requestcounter-reset"),
    rate_limit_limit: response.headers.get("x-ratelimit-limit"),
    rate_limit_remaining: response.headers.get("x-ratelimit-remaining"),
    rate_limit_reset: response.headers.get("x-ratelimit-reset"),
    rate_limit_month_remaining: response.headers.get("x-ratelimit-month-remaining"),
    rate_limit_month_reset: response.headers.get("x-ratelimit-month-reset"),
    etag: response.headers.get("etag"),
  };
}

async function readResponseTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  const makeAbortError = (): Error => {
    const reason = signal.reason;
    return reason instanceof Error && isAbortOrTimeout(reason)
      ? reason
      : new DOMException("The operation was aborted", "AbortError");
  };

  if (response.body !== null && !Object.prototype.hasOwnProperty.call(response, "text")) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let cancelPromise: Promise<void> | null = null;
    const cancelOnce = (): void => {
      if (cancelPromise === null) {
        cancelPromise = reader.cancel().catch(() => {});
      }
    };
    const releaseReaderLock = (): void => {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
    };
    if (signal.aborted) {
      cancelOnce();
      releaseReaderLock();
      throw makeAbortError();
    }
    let aborted = false;
    let rejectAbort!: (err: Error) => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    abortPromise.catch(() => {});
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      cancelOnce();
      rejectAbort(makeAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        const readPromise = reader.read();
        readPromise.catch(() => {});
        const result = await Promise.race([readPromise, abortPromise]);
        if (aborted || signal.aborted) {
          cancelOnce();
          throw makeAbortError();
        }
        if (result.done) break;
        if (result.value !== undefined) {
          chunks.push(decoder.decode(result.value, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      if (aborted || signal.aborted) {
        cancelOnce();
        throw makeAbortError();
      }
      return chunks.join("");
    } catch (err) {
      if (aborted || signal.aborted) {
        cancelOnce();
        throw makeAbortError();
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
      releaseReaderLock();
    }
  }

  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw makeAbortError();
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      void response.body?.cancel().catch(() => {});
      reject(makeAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    response.text().then(
      (text) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(text);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isAbortOrTimeoutError(err: unknown): boolean {
  return err instanceof Error && isAbortOrTimeout(err);
}

function parseQuotaDetailsFromText(bodyText: string, receivedAt: Date): { code: string | null; reset_at: Date | null } {
  if (bodyText.length === 0) return { code: null, reset_at: null };
  try {
    const body: unknown = JSON.parse(bodyText);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return { code: null, reset_at: null };
    const record = body as Record<string, unknown>;
    const rawCode = record.code ?? record.errorCode;
    const code = typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : null;
    const message = typeof record.message === "string" ? record.message : "";
    const wait = /wait\s+(\d+)\s+seconds?/i.exec(message);
    return {
      code,
      reset_at: wait ? new Date(receivedAt.getTime() + Number(wait[1]) * 1000) : null,
    };
  } catch {
    return { code: null, reset_at: null };
  }
}

function extractProviderErrorCodeFromText(status: number, headers: Headers, bodyText: string): string | null {
  if (bodyText.length > 0) {
    try {
      const body: unknown = JSON.parse(bodyText);
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const record = body as Record<string, unknown>;
        const value = record.errorCode ?? record.code ?? record.error;
        if (typeof value === "string" || typeof value === "number") {
          const text = String(value);
          return /1010/.test(text) ? "1010" : text.slice(0, 40);
        }
      }
    } catch {
      // Some edge services return their diagnostic code as plain text.
    }
    if (/1010/.test(bodyText)) return "1010";
  }
  if (status === 403 && isWafBlocked403(headers, bodyText)) {
    return "waf_403";
  }
  return null;
}

function isWafBlocked403(headers: Headers, bodyText: string): boolean {
  const contentType = headers.get("content-type")?.toLowerCase() ?? "";
  const cfRay = headers.get("cf-ray");
  const server = headers.get("server")?.toLowerCase() ?? "";
  if (cfRay !== null || server.includes("cloudflare") || contentType.includes("text/html")) {
    return true;
  }
  return /(<html|<!doctype\s+html|cloudflare|attention required|just a moment|cf-chl|waf|access denied|error code:\s*\d+)/i.test(
    bodyText,
  );
}

/**
 * ApiFootballClient 会把 `${baseUrl}/${endpoint}` 整段作为 path 传入。
 * path 已是绝对 URL 时不再拼接 baseUrl，避免双重前缀。
 */
function buildRequestUrl(
  baseUrl: string,
  path: string,
  query: Record<string, string>,
): string {
  const origin = new URL(baseUrl);
  const url = new URL(path, `${origin.toString().replace(/\/$/, "")}/`);
  if (url.protocol !== "https:") throw new ProviderDataError("provider requests must use https");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpErrorMessage(status: number, statusText: string): string {
  const text = statusText.trim();
  return text.length > 0 ? `provider HTTP ${status} ${text}` : `provider HTTP ${status}`;
}

function wrapTransportFailure(err: unknown): Error {
  const cause = err instanceof Error ? err : new Error(String(err));
  const kind = isAbortOrTimeout(cause) ? "timeout" : "network";
  return new Error(`provider ${kind} error`, { cause });
}

function isAbortOrTimeout(err: Error): boolean {
  return err.name === "AbortError" || err.name === "TimeoutError";
}

function readQuotaResetAt(response: Response, bodyResetAt: Date | null = null, now: Date = new Date()): Date | null {
  const monthResetRaw = response.headers.get("x-ratelimit-month-reset");
  const monthReset = monthResetRaw === null ? null : parseResetHeader("x-ratelimit-month-reset", monthResetRaw, now);
  if (monthReset !== null) {
    return monthReset;
  }
  const monthRemaining = response.headers.get("x-ratelimit-month-remaining")?.trim();
  if (monthRemaining === "0") {
    return null;
  }
  if (bodyResetAt !== null) {
    return bodyResetAt;
  }
  for (const name of QUOTA_RESET_HEADERS) {
    const raw = response.headers.get(name);
    if (raw === null) {
      continue;
    }
    const parsed = parseResetHeader(name, raw, now);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

export function parseResetHeader(name: string, raw: string, now: Date = new Date()): Date | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isSafeInteger(numeric) || numeric < 0) {
      return null;
    }
    if (name === "retry-after") {
      return new Date(now.getTime() + numeric * 1000);
    }
    if (name === "x-requestcounter-reset") {
      return new Date(now.getTime() + numeric * 1000);
    }
    if (numeric >= 1e12) {
      return new Date(numeric);
    }
    return new Date(numeric * 1000);
  }
  const millis = Date.parse(trimmed);
  return Number.isFinite(millis) ? new Date(millis) : null;
}
