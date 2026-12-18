import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, extname, resolve, sep } from "node:path";
import { InMemoryRateLimiter } from "../api/v1/rate-limit.js";
import { makeRequestId, mapErrorToHttp } from "../api/v1/validation.js";
import { SessionService } from "../application/session.js";
import { MatchQueryService } from "../application/match-query.js";
import { LeagueStatusService } from "../application/league-status-service.js";
import type { ImmediateMatchSync } from "../application/manual-match-control.js";
import { validationError } from "../domain/errors.js";
import type { CloudBaseDb } from "../infrastructure/cloudbase-db.js";
import {
  createInMemoryAdminConsumedJtiStore,
  createInMemoryAuthSessionStore,
  type AdminConsumedJtiStore,
  type AuthSessionStore,
} from "../infrastructure/postgres-auth-sessions.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { createVpsRuntime } from "../runtime/vps-runtime.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createGatewayRepositoryHandle } from "./repository-factory.js";
import { handleGatewayRequest } from "./assemble.js";
import {
  LOCAL_PUBLIC_SOURCE,
  isTrustedProxyAddress,
  loadGatewayRuntimeConfig,
  parseGatewayListenHost,
  parseTrustedProxies,
  type GatewayRuntimeConfig,
  type TrustedProxyRule,
} from "./config.js";
import {
  getGatewaySeedScenario,
  seedGatewayRepository,
  seedRankingLeaderboard,
} from "./seed.js";
import type { WechatCode2SessionHttp } from "./wechat-login.js";
import type { ProviderSourcesConfig } from "../provider/sources.js";
import type { ProviderRegistry } from "../provider/registry.js";
import type { AdminOpsService } from "../application/admin-ops.js";
import { matchRouteTemplate } from "./route-template.js";
import {
  MAIN_LOG_QUEUE_LIMITS,
  closeMainLoggerBounded,
  createMainLogger,
  formatMainLogConfigError,
  resolveConfiguredMainLogService,
  type MainLogger,
} from "../shared/main-logging.js";
import { isMainModule, writeSafeStartupFailure } from "../shared/service-logging.js";

export const GATEWAY_LISTEN_HOST = "127.0.0.1";
export const GATEWAY_LISTEN_PORT = 8787;
const GATEWAY_SHUTDOWN_TIMEOUT_MS = 25_000;
const MAX_JSON_BODY_BYTES = 256 * 1024;
const ADMIN_STATIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../admin");
const ADMIN_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const gatewayResourceClosers = new WeakMap<http.Server, () => Promise<void>>();
const gatewayShutdowns = new WeakMap<http.Server, Promise<void>>();
const gatewayLoggers = new WeakMap<http.Server, MainLogger>();

class GatewayHttpError extends Error {
  readonly status: number;
  readonly errorCode: string;

  constructor(status: number, errorCode: string, message: string) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

function parseQuery(searchParams: URLSearchParams): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    if (!Object.prototype.hasOwnProperty.call(query, key)) {
      query[key] = value;
    }
  }
  return query;
}

function parseRequestUrl(raw: string | undefined): URL {
  try {
    return new URL(raw ?? "/", `http://${GATEWAY_LISTEN_HOST}`);
  } catch {
    throw new GatewayHttpError(400, "VALIDATION_ERROR", "请求 URL 非法");
  }
}

function declaredContentLength(req: http.IncomingMessage): number | undefined {
  const raw = headerFirstValue(req.headers["content-length"]);
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const declared = declaredContentLength(req);
  if (declared !== undefined && declared > MAX_JSON_BODY_BYTES) {
    throw new GatewayHttpError(413, "PAYLOAD_TOO_LARGE", "请求体超过 256KB 上限");
  }
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buffer.length;
    if (received > MAX_JSON_BODY_BYTES) {
      throw new GatewayHttpError(413, "PAYLOAD_TOO_LARGE", "请求体超过 256KB 上限");
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw validationError("请求体必须为 JSON 对象");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw validationError("请求体必须为 JSON 对象");
  }
  return parsed;
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  res.statusCode = status;
  // 动态 API 直读 DB、无内存缓存；显式 no-store 防止中间代理缓存造成公开/内部不一致。
  res.setHeader("Cache-Control", "no-store");
  if (headers !== undefined) {
    for (const [name, value] of Object.entries(headers)) {
      res.setHeader(name, value);
    }
  }
  if (status === 204) {
    res.end();
    return;
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

async function tryServeAdminStatic(
  method: string,
  pathname: string,
  res: http.ServerResponse,
): Promise<boolean> {
  if (pathname === "/admin") {
    if (method !== "GET") {
      writeJson(res, 405, {
        code: "METHOD_NOT_ALLOWED",
        message: "方法不允许",
        request_id: makeRequestId(),
        details: null,
      });
      return true;
    }
    res.statusCode = 308;
    res.setHeader("Location", "/admin/");
    res.end();
    return true;
  }
  if (!pathname.startsWith("/admin/")) {
    return false;
  }
  if (method !== "GET") {
    writeJson(res, 405, {
      code: "METHOD_NOT_ALLOWED",
      message: "方法不允许",
      request_id: makeRequestId(),
      details: null,
    });
    return true;
  }
  const relative = pathname.slice("/admin/".length);
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    writeJson(res, 400, {
      code: "VALIDATION_ERROR",
      message: "请求路径非法",
      request_id: makeRequestId(),
      details: null,
    });
    return true;
  }
  const targetRel = decoded.length === 0 ? "index.html" : decoded;
  const resolved = resolve(ADMIN_STATIC_ROOT, targetRel);
  if (!resolved.startsWith(`${ADMIN_STATIC_ROOT}${sep}`)) {
    writeJson(res, 404, {
      code: "NOT_FOUND",
      message: "资源不存在",
      request_id: makeRequestId(),
      details: null,
    });
    return true;
  }
  const mime = ADMIN_MIME_TYPES[extname(resolved)];
  if (mime === undefined) {
    writeJson(res, 404, {
      code: "NOT_FOUND",
      message: "资源不存在",
      request_id: makeRequestId(),
      details: null,
    });
    return true;
  }
  try {
    const content = await readFile(resolved);
    res.statusCode = 200;
    res.setHeader("Content-Type", mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
    res.end(content);
  } catch {
    writeJson(res, 404, {
      code: "NOT_FOUND",
      message: "资源不存在",
      request_id: makeRequestId(),
      details: null,
    });
  }
  return true;
}

function writeGatewayHttpError(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  error: GatewayHttpError,
): void {
  const payload = JSON.stringify({
    code: error.errorCode,
    message: error.message,
    request_id: makeRequestId(),
    details: null,
  });
  if (error.status === 413) {
    const destroy = () => {
      if (req.destroyed) return;
      req.on("error", () => {});
      req.destroy();
    };
    res.once("finish", destroy);
    res.once("error", destroy);
    res.setHeader("Connection", "close");
  }
  res.statusCode = error.status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(payload);
}

function headerFirstValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  const first = raw.split(",")[0]?.trim();
  return first && first.length > 0 ? first : undefined;
}

/** 提取客户端 IP；仅在来自本机回环或受信任反向代理（如 Caddy）时采信转发头。 */
export function extractClientIp(
  req: http.IncomingMessage,
  trustedProxies: ReadonlyArray<TrustedProxyRule> = [],
): string | undefined {
  const remote = req.socket?.remoteAddress?.trim();
  if (remote && isTrustedProxyAddress(remote, trustedProxies)) {
    const forwarded = headerFirstValue(req.headers["x-real-ip"])
      ?? headerFirstValue(req.headers["x-forwarded-for"]);
    if (forwarded !== undefined) return forwarded;
  }
  return remote && remote.length > 0 ? remote : undefined;
}

export async function startGatewayServer(options: {
  env?: Record<string, string | undefined>;
  cloudbase_db?: CloudBaseDb;
  host?: string;
  port?: number;
  wechat_http?: WechatCode2SessionHttp;
  logger?: MainLogger | null;
} = {}): Promise<http.Server> {
  const env = options.env ?? process.env;
  let logger: MainLogger | null = options.logger ?? null;
  if (options.logger === undefined && resolveConfiguredMainLogService("api", env) !== null) {
    logger = await createMainLogger({ role: "api", env });
  }
  const logStartupError = async (stage: string, err: unknown, event = "gateway_startup_error"): Promise<void> => {
    const code = typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "STARTUP_FAILED";
    if (logger !== null) {
      logger.log({ level: "error", event, stage, error_code: code });
      await logger.close().catch(() => undefined);
    } else {
      console.error(JSON.stringify({ event, stage, error_code: code }));
    }
  };
  let config: GatewayRuntimeConfig;
  let listenHost: string;
  let trustedProxies: TrustedProxyRule[];
  try {
    config = loadGatewayRuntimeConfig(env);
    listenHost = options.host ?? parseGatewayListenHost(env);
    trustedProxies = parseTrustedProxies(env);
  } catch (err) {
    await logStartupError("config", err instanceof Error ? err : new Error("invalid gateway config"));
    process.exit(1);
  }

  if (config.public_source !== LOCAL_PUBLIC_SOURCE) {
    await logStartupError("public_source", new Error("invalid public_source"));
    process.exit(1);
  }

  let repo;
  let sessions: AuthSessionStore | undefined;
  let adminConsumedJtis: AdminConsumedJtiStore | undefined;
  let wechatHttp: WechatCode2SessionHttp | undefined;
  let syncMatchNow: ImmediateMatchSync | undefined;
  let providerSources: ProviderSourcesConfig | undefined;
  let providerRegistry: ProviderRegistry | undefined;
  let ops: AdminOpsService | undefined;
  let businessReady: (() => Promise<Record<string, unknown>>) | undefined;
  let healthCheck: () => Promise<boolean> = async () => true;
  let closeHandle: () => Promise<void>;

  const apiInstanceId = (options.env ?? process.env).INVOCATION_ID?.trim() || randomUUID();
  if (config.repository_backend === "postgres") {
    if (config.postgres_repository === null) {
      await logStartupError("postgres_config", new Error("PostgreSQL repository configuration is required"));
      process.exit(1);
    }
    const runtime = createVpsRuntime({
      postgres: config.postgres_repository,
      env: options.env ?? process.env,
      ...(options.wechat_http !== undefined ? { wechatHttp: options.wechat_http } : {}),
      ...(logger === null ? {} : { log: logger.log }),
    });
    repo = runtime.repo;
    sessions = runtime.sessions;
    adminConsumedJtis = runtime.adminConsumedJtis;
    wechatHttp = runtime.wechatHttp;
    syncMatchNow = runtime.services.sync_match_now;
    providerSources = runtime.providerSources;
    providerRegistry = runtime.providerRegistry;
    ops = runtime.ops;
    businessReady = () => runtime.businessReady();
    healthCheck = () => runtime.healthCheck();
    const apiBootId = randomUUID();
    const apiHeartbeat = () => {
      void runtime.heartbeatProcess({
        role: "api",
        instance_id: apiInstanceId,
        boot_id: apiBootId,
        heartbeat_at: new Date(),
        build: (options.env ?? process.env).FOOTBALL_BUILD ?? null,
        protocol: 1,
      }).catch(() => undefined);
    };
    apiHeartbeat();
    const apiHeartbeatTimer = setInterval(apiHeartbeat, 15_000);
    if (typeof apiHeartbeatTimer.unref === "function") apiHeartbeatTimer.unref();
    const closeRuntime = () => runtime.close();
    closeHandle = async () => {
      clearInterval(apiHeartbeatTimer);
      await closeRuntime();
    };
  } else {
    let handle;
    try {
      handle = createGatewayRepositoryHandle(config, options.cloudbase_db);
    } catch (err) {
      await logStartupError("repository", err instanceof Error ? err : new Error("repository configuration failed"));
      process.exit(1);
    }
    repo = handle.repo;
    sessions = createInMemoryAuthSessionStore();
    adminConsumedJtis = createInMemoryAdminConsumedJtiStore();
    closeHandle = () => handle.close();
    if (options.wechat_http !== undefined) {
      wechatHttp = options.wechat_http;
    }
  }
  if (repo instanceof InMemoryRepository) {
    const seedNow = new Date();
    const seedScenario = getGatewaySeedScenario(
      (options.env ?? process.env).FOOTBALL_SEED_SCENARIO,
    );
    await seedGatewayRepository(repo, seedNow);
    await seedRankingLeaderboard(
      repo,
      seedNow,
      seedScenario,
      config.mock_trusted_openid,
    );
  }
  const session = new SessionService(repo);
  const matches = new MatchQueryService(
    repo,
    config.match_cursor_secret,
    ops === undefined ? undefined : () => ops.getFreshnessThresholds(),
  );
  const leagueStatus = new LeagueStatusService(repo);
  const rateLimiter = new InMemoryRateLimiter();

  const server = http.createServer((req, res) => {
    const requestStartedNs = process.hrtime.bigint();
    const requestId = makeRequestId();
    let matchedRoute = "unmatched";
    let accessLogged = false;
    const logAccessOnce = (aborted: boolean): void => {
      if (accessLogged || logger === null) return;
      accessLogged = true;
      const durationMs = Math.max(0, Number(process.hrtime.bigint() - requestStartedNs) / 1_000_000);
      const status = aborted ? 499 : res.statusCode;
      logger.log({
        level: aborted ? "warn" : status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        event: aborted ? "api_request_aborted" : "api_request_completed",
        request_id: requestId,
        method: (req.method ?? "").toUpperCase(),
        route: matchedRoute,
        status,
        duration_ms: Math.round(durationMs * 1000) / 1000,
        ...(aborted ? { reason: "client_disconnected" } : {}),
      });
    };
    res.once("finish", () => logAccessOnce(false));
    res.once("close", () => {
      if (!res.writableFinished) logAccessOnce(true);
    });
    void (async () => {
      try {
        const requestUrl = parseRequestUrl(req.url);
        matchedRoute = matchRouteTemplate(requestUrl.pathname);
        const query = parseQuery(requestUrl.searchParams);
        const method = (req.method ?? "").toUpperCase();
        if (method === "GET" && requestUrl.pathname === "/health") {
          const ok = await healthCheck();
          writeJson(res, ok ? 200 : 503, { ok });
          return;
        }
        if (requestUrl.pathname === "/internal/v1/business-ready") {
          if (method !== "GET") {
            writeJson(res, 405, { code: "METHOD_NOT_ALLOWED" });
            return;
          }
          const envNow = options.env ?? process.env;
          const rawAuth = req.headers.authorization;
          const match = typeof rawAuth === "string" ? /^Bearer\s+(\S+)$/i.exec(rawAuth.trim()) : null;
          const provided = match?.[1] ?? "";
          const tokens = [
            envNow.FOOTBALL_BUSINESS_READY_TOKEN_B,
            envNow.FOOTBALL_BUSINESS_READY_TOKEN_C,
            envNow.FOOTBALL_BUSINESS_READY_TOKEN,
          ].map((value) => value?.trim()).filter((value): value is string => value !== undefined && value.length > 0);
          if (match === null || provided.length === 0) {
            writeJson(res, 401, { code: "AUTH_REQUIRED" });
            return;
          }
          const tokenOk = tokens.some((expected) => {
            const a = Buffer.from(expected, "utf8");
            const b = Buffer.from(provided, "utf8");
            return a.length === b.length && timingSafeEqual(a, b);
          });
          if (!tokenOk) {
            writeJson(res, 403, { code: "ACCESS_DENIED" });
            return;
          }
          if (businessReady === undefined) {
            writeJson(res, 503, { node: "A", ready: false, reason: "A_DB_ERROR" });
            return;
          }
          try {
            const summary = await businessReady();
            writeJson(res, summary.ready === true ? 200 : 503, summary);
          } catch {
            writeJson(res, 503, { node: "A", ready: false, reason: "A_DB_ERROR" });
          }
          return;
        }
        if (await tryServeAdminStatic(method, requestUrl.pathname, res)) {
          return;
        }
        let body: unknown = {};
        if (["POST", "PATCH", "PUT"].includes(method)) {
          body = await readJsonBody(req);
        }
        const clientIp = extractClientIp(req, trustedProxies);
        const result = await handleGatewayRequest({
          method: req.method ?? "",
          path: requestUrl.pathname,
          query,
          body,
          server_now: new Date(),
          request_id: requestId,
          ...(logger === null ? {} : { log: () => undefined }),
          config,
          services: {
            session,
            matches,
            league_status: leagueStatus,
            ...(syncMatchNow !== undefined ? { sync_match_now: syncMatchNow } : {}),
          },
          repo,
          rate_limiter: rateLimiter,
          ...(clientIp !== undefined ? { client_ip: clientIp } : {}),
          ...(req.headers.authorization !== undefined
            ? { authorization: req.headers.authorization }
            : {}),
          ...(sessions !== undefined ? { sessions } : {}),
          ...(adminConsumedJtis !== undefined ? { admin_consumed_jtis: adminConsumedJtis } : {}),
          ...(wechatHttp !== undefined ? { wechat_http: wechatHttp } : {}),
          ...(providerSources !== undefined ? { provider_sources: providerSources } : {}),
          ...(providerRegistry !== undefined ? { provider_registry: providerRegistry } : {}),
          ...(ops !== undefined ? { ops } : {}),
        });
        writeJson(res, result.status, result.body, result.headers);
      } catch (err) {
        if (err instanceof GatewayHttpError) {
          writeGatewayHttpError(req, res, err);
          return;
        }
        const mapped = mapErrorToHttp(err, makeRequestId());
        writeJson(res, mapped.status, mapped.body, mapped.headers);
      }
    })();
  });

  let closePromise: Promise<void> | undefined;
  const closeResources = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closePromise = Promise.resolve()
      .then(() => closeHandle())
      .then(() => undefined, (err: unknown) => {
        const message = err instanceof Error ? err.message : "failed to close gateway resources";
        if (logger !== null) {
          logger.log({ level: "error", event: "gateway_close_error", error_code: "CLOSE_FAILED" });
        } else {
          console.error(JSON.stringify({ event: "gateway_close_error", message }));
        }
        throw err instanceof Error ? err : new Error(message);
      });
    return closePromise;
  };
  gatewayResourceClosers.set(server, closeResources);
  if (logger !== null) gatewayLoggers.set(server, logger);
  server.on("close", () => {
    void closeResources().catch(() => undefined);
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(options.port ?? GATEWAY_LISTEN_PORT, listenHost, () => {
        server.off("error", rejectListen);
        const address = server.address();
        const port = address && typeof address !== "string" ? address.port : options.port ?? GATEWAY_LISTEN_PORT;
        if (logger !== null) {
          logger.log({ level: "info", event: "api_started", host: listenHost, port, instance_id: apiInstanceId });
        } else {
          console.log(JSON.stringify({
            event: "gateway_listening",
            host: listenHost,
            port,
          }));
        }
        resolveListen();
      });
    });
  } catch (err) {
    await closeResources().catch(() => undefined);
    throw err;
  }

  return server;
}

export function shutdownGatewayServer(server: http.Server): Promise<void> {
  const existing = gatewayShutdowns.get(server);
  if (existing !== undefined) return existing;
  const pending = performGatewayShutdown(server);
  gatewayShutdowns.set(server, pending);
  return pending;
}

async function performGatewayShutdown(server: http.Server): Promise<void> {
  const logger = gatewayLoggers.get(server);
  let failed = false;
  let loggerCloseRes = { status: "closed", ok: true, remainingQueued: 0 };
  try {
    server.closeIdleConnections();
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
    } finally {
      const closeResources = gatewayResourceClosers.get(server);
      if (closeResources !== undefined) await closeResources();
    }
  } catch (err) {
    failed = true;
    if (logger !== undefined) {
      logger.log({
        level: "error",
        event: "api_stopped",
        exit_code: 1,
        error_code: "SHUTDOWN_FAILED",
      });
      await closeMainLoggerBounded(logger, "api", { timeoutMs: MAIN_LOG_QUEUE_LIMITS.api.closeBudgetMs });
    }
    throw err;
  }
  if (logger !== undefined) {
    logger.log({
      level: "info",
      event: "api_stopped",
      exit_code: 0,
    });
    loggerCloseRes = await closeMainLoggerBounded(logger, "api", { timeoutMs: MAIN_LOG_QUEUE_LIMITS.api.closeBudgetMs });
    if (!loggerCloseRes.ok) {
      throw new Error(`api log close failed: ${loggerCloseRes.status}`);
    }
  }
  void failed;
}

interface GatewayEntrypoint {
  start: () => Promise<http.Server>;
  shutdown: (server: http.Server) => Promise<void>;
  exit: (code: number) => void;
  onceSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  logError: (message: string) => void;
  shutdownTimeoutMs: number;
}

export function runGatewayEntrypoint(deps: GatewayEntrypoint): void {
  let active: http.Server | undefined;
  let shutdownRequested = false;
  let shutdownStarted = false;

  const beginShutdown = (server: http.Server): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number, message?: string): void => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      if (message !== undefined) deps.logError(message);
      deps.exit(code);
    };
    timer = setTimeout(() => {
      finish(1, "gateway shutdown timed out");
    }, deps.shutdownTimeoutMs);
    void deps.shutdown(server).then(() => {
      finish(0);
    }, (err: unknown) => {
      finish(1, err instanceof Error ? err.message : "gateway shutdown failed");
    });
  };

  const onSignal = (): void => {
    shutdownRequested = true;
    if (active !== undefined) beginShutdown(active);
  };
  deps.onceSignal("SIGTERM", onSignal);
  deps.onceSignal("SIGINT", onSignal);

  void deps.start().then((server) => {
    active = server;
    if (shutdownRequested) beginShutdown(server);
  }).catch((err: unknown) => {
    deps.logError(err instanceof Error ? err.message : "gateway failed to start");
    deps.exit(1);
  });
}

function isDirectRun(): boolean {
  try {
    return isMainModule(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let logConfigError = false;
  try {
    resolveConfiguredMainLogService("api", process.env);
  } catch (error) {
    logConfigError = true;
    process.stderr.write(`${formatMainLogConfigError("api", error, process.env)}\n`);
    process.exitCode = 1;
  }
  if (!logConfigError) {
    runGatewayEntrypoint({
      start: () => startGatewayServer(),
      shutdown: shutdownGatewayServer,
      exit: (code) => {
        process.exit(code);
      },
      onceSignal: (signal, listener) => {
        process.once(signal, listener);
      },
      logError: (message) => {
        writeSafeStartupFailure("api", process.env, new Error(message), process.stderr, new Date());
      },
      shutdownTimeoutMs: GATEWAY_SHUTDOWN_TIMEOUT_MS,
    });
  }
}
