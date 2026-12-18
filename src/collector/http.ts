import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { CollectorConfig } from "./config.js";
import { loadCollectorConfig } from "./config.js";
import { CollectorService } from "./service.js";
import { COLLECTOR_MAX_REQUEST_BYTES, COLLECTOR_PROTOCOL_VERSION } from "../shared/collector-contract.js";
import { createServiceLogger, isMainModule, writeSafeStartupFailure } from "../shared/service-logging.js";
import { newUuid } from "../domain/ids.js";

const PUBLIC_PATHS = new Set(["/healthz"]);
const COLLECTOR_STOP_TIMEOUT_MS = 30_000;

function writeJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders !== undefined) {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  }
  res.end(payload);
}

function authErrorBody(config: CollectorConfig, code: "AUTH_REQUIRED" | "ACCESS_DENIED") {
  const now = new Date().toISOString();
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: newUuid(),
    attempt_id: newUuid(),
    node: config.node,
    provider: "fd",
    ok: false,
    execution: "none",
    calls: 0,
    observed_at: now,
    elapsed_ms: 0,
    upstream_ms: 0,
    complete: false,
    data: null,
    error: { code, stage: "auth", upstream_status: null, retry_after_ms: null },
    next_cursor: null,
    rate_limit: null,
    cache_status: null,
  };
}

function errorEnvelope(config: CollectorConfig, code: string, stage: string, status: number) {
  const now = new Date().toISOString();
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: newUuid(),
    attempt_id: newUuid(),
    node: config.node,
    provider: "fd",
    ok: false,
    execution: "none",
    calls: 0,
    observed_at: now,
    elapsed_ms: 0,
    upstream_ms: 0,
    complete: false,
    data: null,
    error: { code, stage, upstream_status: null, retry_after_ms: null },
    next_cursor: null,
    rate_limit: null,
    cache_status: null,
  };
}

function tokenMatches(expected: string, provided: string | undefined): boolean {
  if (provided === undefined) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim();
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; reason: "limit" | "invalid" }> {
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return { ok: false, reason: "limit" };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) return { ok: false, reason: "limit" };
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim().length === 0) return { ok: false, reason: "invalid" };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export interface CollectorServerHandle {
  server: http.Server;
  service: CollectorService;
  close(): Promise<void>;
}

export function createCollectorServer(
  config: CollectorConfig,
  options: { fetchImpl?: typeof fetch; now?: () => Date; log?: (entry: Record<string, unknown>) => void } = {},
): CollectorServerHandle {
  const log = options.log ?? (() => undefined);
  const service = new CollectorService(config, { ...options, log });
  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      const message = error instanceof Error ? error.message : "internal error";
      log({
        level: "error",
        event: "collector_http_error",
        error_code: "P_SERVER_ERROR",
        message,
      });
      if (!res.headersSent) {
        writeJson(res, 500, {
          protocol: COLLECTOR_PROTOCOL_VERSION,
          ok: false,
          execution: "unknown",
          calls: null,
          data: null,
          error: { code: "P_SERVER_ERROR", stage: "internal", upstream_status: null, retry_after_ms: null },
          message,
        });
      } else {
        res.destroy();
      }
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    log({ level: "debug", event: "collector_route", phase: "request", method: req.method, path: pathname });
    if (pathname === "/healthz") {
      if (req.method !== "GET") return writeJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end("ok");
      return;
    }
    if (!PUBLIC_PATHS.has(pathname)) {
      const rawAuth = req.headers.authorization;
      if (typeof rawAuth !== "string" || rawAuth.trim().length === 0) {
        log({
          level: "warn",
          event: "collector_auth_failure",
          error_code: "AUTH_REQUIRED",
          status: 401,
          method: req.method,
          path: pathname,
          observer: config.node,
        });
        return writeJson(res, 401, authErrorBody(config, "AUTH_REQUIRED"));
      }
      if (!tokenMatches(config.authToken, bearerToken(req))) {
        log({
          level: "warn",
          event: "collector_auth_failure",
          error_code: "ACCESS_DENIED",
          status: 403,
          method: req.method,
          path: pathname,
          observer: config.node,
        });
        return writeJson(res, 403, authErrorBody(config, "ACCESS_DENIED"));
      }
    }
    if (pathname === "/readyz") {
      if (req.method !== "GET") return writeJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      const ready = service.readyz();
      return writeJson(res, ready.status, ready.body);
    }
    if (pathname === "/internal/v1/status") {
      if (req.method !== "GET") return writeJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      return writeJson(res, 200, service.status());
    }
    const allowedPosts = new Set([
      "/internal/v1/fixtures",
      "/internal/v1/live",
      "/internal/v1/match",
      "/internal/v1/teams",
      "/internal/v1/champion",
      "/internal/v1/search",
    ]);
    if (!allowedPosts.has(pathname)) {
      log({ level: "info", event: "collector_request_rejected", error_code: "NOT_FOUND", status: 404, method: req.method, path: pathname });
      return writeJson(res, 404, { ok: false, error: "NOT_FOUND" });
    }
    if (req.method !== "POST") {
      log({ level: "info", event: "collector_request_rejected", error_code: "METHOD_NOT_ALLOWED", status: 405, method: req.method, path: pathname });
      return writeJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
    }
    const body = await readBody(req, Math.min(COLLECTOR_MAX_REQUEST_BYTES, config.maxRequestBytes));
    if (!body.ok) {
      if (body.reason === "limit") {
        log({ level: "info", event: "collector_request_rejected", error_code: "PAYLOAD_LIMIT", status: 413, method: req.method, path: pathname });
        return writeJson(res, 413, errorEnvelope(config, "PAYLOAD_LIMIT", "request", 413));
      }
      log({ level: "info", event: "collector_request_rejected", error_code: "INVALID_REQUEST", status: 400, method: req.method, path: pathname });
      return writeJson(res, 400, errorEnvelope(config, "INVALID_REQUEST", "request", 400));
    }
    const controller = new AbortController();
    const onAborted = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.on("aborted", onAborted);
    res.on("close", onAborted);
    let result;
    try {
      result = await service.handle(pathname, body.value, { signal: controller.signal });
    } finally {
      req.off("aborted", onAborted);
      res.off("close", onAborted);
    }
    const payload = JSON.stringify(result.response);
    if (Buffer.byteLength(payload, "utf8") > config.maxResponseBytes) {
      return writeJson(res, 502, {
        ...result.response,
        ok: false,
        complete: false,
        data: null,
        next_cursor: null,
        error: { code: "PAYLOAD_LIMIT", stage: "response", upstream_status: null, retry_after_ms: null },
      });
    }
    writeJson(res, result.status, result.response);
  }

  return {
    server,
    service,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
    }),
  };
}

export async function startCollectorServer(env: Record<string, string | undefined> = process.env): Promise<CollectorServerHandle> {
  const config = loadCollectorConfig(env);
  const logger = await createServiceLogger({
    service: "collector",
    env,
    node: config.node,
    build: config.build,
    secrets: [
      config.authToken,
      ...config.providerSources.sources.flatMap((source) => source.api_keys.map((key) => key.api_key)),
    ],
  });
  const handle = createCollectorServer(config, { log: logger.log });
  try {
    await new Promise<void>((resolve, reject) => {
      handle.server.once("error", reject);
      handle.server.listen(config.port, config.host, () => resolve());
    });
  } catch (error) {
    logger.log({
      level: "error",
      event: "collector_startup_error",
      error_code: "STARTUP_FAILED",
      message: error instanceof Error ? error.message : String(error),
    });
    await logger.close();
    throw error;
  }
  logger.log({
    level: "info",
    event: "collector_started",
    node: config.node,
    host: config.host,
    port: config.port,
    protocol: config.protocol,
    build: config.build,
  });
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log({ level: "info", event: "collector_stopping", signal });
    const forceTimer = setTimeout(() => {
      logger.log({
        level: "warn",
        event: "collector_shutdown_timeout",
        timeout_ms: COLLECTOR_STOP_TIMEOUT_MS,
        signal,
      });
      handle.server.closeAllConnections?.();
      void logger.close().finally(() => process.exit(1));
    }, COLLECTOR_STOP_TIMEOUT_MS - 1000);
    forceTimer.unref();
    void (async () => {
      try {
        handle.server.closeIdleConnections?.();
        await handle.close();
      } finally {
        clearTimeout(forceTimer);
      }
      logger.log({ level: "info", event: "collector_stopped", signal, exit_code: 0 });
      await logger.close();
      process.exit(0);
    })();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return handle;
}

let invoked = false;
try {
  invoked = isMainModule(import.meta.url);
} catch (error) {
  writeSafeStartupFailure("collector", process.env, error);
  process.exitCode = 1;
}
if (invoked) {
  if (process.argv.slice(2).length > 0) {
    writeSafeStartupFailure("collector", process.env, new Error(`unexpected arguments: ${process.argv.slice(2).join(" ")}`));
    process.exitCode = 1;
  } else {
    startCollectorServer().catch((error) => {
      writeSafeStartupFailure("collector", process.env, error);
      process.exitCode = 1;
    });
  }
}
