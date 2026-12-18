import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { sendEmailViaSmtp, type EmailSender } from "./email.js";
import { renderNotifyText, validateNotifyEnvelope, type NotifyEnvelope } from "./notify.js";
import { checkTlsCertificate, urlHostPort } from "./tls-check.js";
import { collectClockOffset, evaluateClockOffset } from "./clock.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServiceLogger, isMainModule, writeSafeStartupFailure, type ServiceLogger } from "../shared/service-logging.js";

const RELAY_STOP_TIMEOUT_MS = 20_000;

export interface RelayProbeResult {
  ok: boolean;
  failures: number;
  shouldReport: boolean;
  recovered: boolean;
}

export interface RelayState {
  observer: "B" | "C";
  last_event_id: string | null;
  consecutive_failures: number;
  consecutive_successes: number;
  first_failed_at: string | null;
  last_checked_at: string | null;
  stage: "idle" | "monitoring" | "alerting" | "recovered";
  invocation_id?: string | null;
}

export interface RelayOptions {
  node: "B" | "C";
  aReadyUrl: string;
  aReadyToken: string;
  relayAuthToken: string;
  stateFile: string;
  invocationId?: string | null;
  probeTimeoutMs?: number;
  intervalMs?: number;
  bGraceMs?: number;
  fetchImpl?: typeof fetch;
  sendEmail?: EmailSender;
  sendTelegram?: (text: string) => Promise<void>;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => Date;
  notifyPort?: number;
  notifyHost?: string;
  tlsCheck?: boolean;
  clockCheck?: boolean;
  onClockRecovered?: (summary: { node: "B" | "C"; offset_ms: number | null; at: string }) => Promise<void>;
  tlsProbeTimeoutMs?: number;
}

export function relayConfigFromEnv(env: Record<string, string | undefined>): RelayOptions {
  const nodeRaw = env.NODE_ID?.trim() || env.COLLECTOR_NODE_ID?.trim();
  if (nodeRaw !== "B" && nodeRaw !== "C") throw new Error("NODE_ID must be B or C");
  const node = nodeRaw;
  const aReadyUrl = env.A_READY_URL?.trim() || "https://api.example.com/internal/v1/business-ready";
  const aReadyToken = env.A_READY_TOKEN?.trim() || env.FOOTBALL_BUSINESS_READY_TOKEN?.trim() || "";
  if (!aReadyToken) throw new Error("A_READY_TOKEN is required");
  const relayAuthToken = env.RELAY_AUTH_TOKEN?.trim() || "";
  if (!relayAuthToken) throw new Error("RELAY_AUTH_TOKEN is required");
  const email = {
    host: env.COLLECTOR_SMTP_HOST?.trim() || env.FOOTBALL_SMTP_HOST?.trim() || null,
    port: Number(env.COLLECTOR_SMTP_PORT ?? env.FOOTBALL_SMTP_PORT ?? "587"),
    from: env.COLLECTOR_MAIL_FROM?.trim() || env.FOOTBALL_MAIL_FROM?.trim() || null,
    to: env.COLLECTOR_MAIL_TO?.trim() || env.FOOTBALL_ALERT_RECIPIENT?.trim() || null,
    user: env.COLLECTOR_SMTP_USER?.trim() || env.FOOTBALL_SMTP_USER?.trim() || null,
    pass: env.COLLECTOR_SMTP_PASS?.trim() || env.FOOTBALL_SMTP_PASS?.trim() || null,
  };
  return {
    node,
    aReadyUrl,
    aReadyToken,
    relayAuthToken,
    stateFile: env.RELAY_STATE_FILE?.trim() || "/var/lib/football-relay/state.json",
    probeTimeoutMs: Number(env.RELAY_PROBE_TIMEOUT_MS ?? "3000"),
    intervalMs: Number(env.RELAY_INTERVAL_MS ?? "15000"),
    bGraceMs: Number(env.RELAY_B_GRACE_MS ?? "90000"),
    notifyPort: env.RELAY_NOTIFY_PORT === undefined ? 8791 : Number(env.RELAY_NOTIFY_PORT),
    notifyHost: env.RELAY_NOTIFY_HOST?.trim() || "127.0.0.1",
    tlsCheck: env.RELAY_TLS_CHECK === "true",
    clockCheck: env.RELAY_CLOCK_CHECK === "true",
    tlsProbeTimeoutMs: Number(env.RELAY_TLS_PROBE_TIMEOUT_MS ?? "3000"),
    ...(env.INVOCATION_ID?.trim() ? { invocationId: env.INVOCATION_ID.trim() } : {}),
    ...(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
      ? { sendTelegram: createTelegramSender(env.TELEGRAM_BOT_TOKEN.trim(), env.TELEGRAM_CHAT_ID.trim()) }
      : {}),
    ...(email.host && email.from && email.to
      ? {
          sendEmail: (message) => sendEmailViaSmtp({
            host: email.host!,
            port: email.port,
            from: email.from!,
            user: email.user,
            pass: email.pass,
          }, { ...message, to: email.to! }),
        }
      : {}),
  };
}

export function createTelegramSender(token: string, chatId: string, fetchImpl: typeof fetch = fetch): (text: string) => Promise<void> {
  return async (text: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) throw new Error(`telegram HTTP ${response.status}`);
      const body = await response.json() as { ok?: boolean };
      if (body.ok !== true) throw new Error("telegram rejected");
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function loadRelayState(stateFile: string, observer: "B" | "C"): Promise<RelayState> {
  try {
    const parsed = JSON.parse(await readFile(stateFile, "utf8")) as Partial<RelayState>;
    return {
      observer,
      last_event_id: typeof parsed.last_event_id === "string" ? parsed.last_event_id : null,
      consecutive_failures: Number.isInteger(parsed.consecutive_failures) ? Number(parsed.consecutive_failures) : 0,
      consecutive_successes: Number.isInteger(parsed.consecutive_successes) ? Number(parsed.consecutive_successes) : 0,
      first_failed_at: typeof parsed.first_failed_at === "string" ? parsed.first_failed_at : null,
      last_checked_at: typeof parsed.last_checked_at === "string" ? parsed.last_checked_at : null,
      stage: parsed.stage === "alerting" || parsed.stage === "recovered" || parsed.stage === "monitoring" ? parsed.stage : "idle",
      invocation_id: typeof parsed.invocation_id === "string" && parsed.invocation_id.trim().length > 0 ? parsed.invocation_id.trim() : null,
    };
  } catch {
    return {
      observer,
      last_event_id: null,
      consecutive_failures: 0,
      consecutive_successes: 0,
      first_failed_at: null,
      last_checked_at: null,
      stage: "idle",
      invocation_id: null,
    };
  }
}

export async function saveRelayState(stateFile: string, state: RelayState): Promise<void> {
  await mkdir(dirname(stateFile), { recursive: true });
  const temp = `${stateFile}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  await rename(temp, stateFile);
}

export class RelayMonitor {
  private state: RelayState;
  private timer: NodeJS.Timeout | null = null;
  private probeBusy = false;
  private readonly tlsCheckedAt = new Map<string, number>();
  private lastClockCheck = 0;
  private clockBadRounds = 0;
  private lastClockOffsetMs: number | null = null;
  private lastClockAlertLevel: string | null = null;
  private infraBusy = false;
  private readonly tlsErrorAlerted = new Set<string>();
  private activeProbe: Promise<RelayProbeResult> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly probeTimeoutMs: number;
  private readonly intervalMs: number;
  private readonly bGraceMs: number;
  private readonly invocationId: string | null;

  constructor(private readonly options: RelayOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
    this.probeTimeoutMs = options.probeTimeoutMs ?? 3000;
    this.intervalMs = options.intervalMs ?? 15_000;
    this.bGraceMs = options.bGraceMs ?? 90_000;
    this.invocationId = typeof options.invocationId === "string" && options.invocationId.trim().length > 0
      ? options.invocationId.trim()
      : null;
    this.state = {
      observer: options.node,
      last_event_id: null,
      consecutive_failures: 0,
      consecutive_successes: 0,
      first_failed_at: null,
      last_checked_at: null,
      stage: "idle",
      invocation_id: null,
    };
  }

  getState(): RelayState {
    return { ...this.state };
  }

  async init(): Promise<void> {
    this.state = await loadRelayState(this.options.stateFile, this.options.node);
  }

  async probeOnce(): Promise<RelayProbeResult> {
    if (this.probeBusy) return { ok: false, failures: this.state.consecutive_failures, shouldReport: false, recovered: false };
    this.probeBusy = true;
    const startedAt = this.now().getTime();
    const run = (async (): Promise<RelayProbeResult> => {
      try {
        const result = await this.probeOnceInner();
        this.log({
          level: "debug",
          event: "relay_probe",
          observer: this.options.node,
          phase: "complete",
          ok: result.ok,
          failures: result.failures,
          stage: this.state.stage,
          should_report: result.shouldReport,
          recovered: result.recovered,
          consecutive_failures: this.state.consecutive_failures,
          consecutive_successes: this.state.consecutive_successes,
          elapsed_ms: Math.max(0, this.now().getTime() - startedAt),
        });
        return result;
      } finally {
        this.probeBusy = false;
        this.activeProbe = null;
      }
    })();
    this.activeProbe = run;
    return run;
  }

  async waitForIdle(): Promise<void> {
    while (this.activeProbe !== null) {
      await this.activeProbe.catch(() => undefined);
    }
  }

  private async monitorInfra(now: Date): Promise<void> {
    if (this.infraBusy) return;
    this.infraBusy = true;
    try {
      if (this.options.tlsCheck === true) {
        const target = urlHostPort(this.options.aReadyUrl);
        if (target !== null) {
          const key = `${target.host}:${target.port}`;
          const last = this.tlsCheckedAt.get(key) ?? 0;
          if (now.getTime() - last >= 86_400_000) {
            try {
              const cert = await checkTlsCertificate(target.host, target.port, this.options.tlsProbeTimeoutMs ?? 3000, now);
              this.tlsCheckedAt.set(key, now.getTime());
              if (cert.severity !== null) {
                await this.deliver(renderNotifyText("tls_expiry", {
                  target: target.host,
                  cert_serial: cert.serial,
                  days_left: cert.days_left,
                  at: now.toISOString(),
                }));
              }
              this.tlsErrorAlerted.delete(key);
            } catch (error) {
              if (!this.tlsErrorAlerted.has(key)) {
                this.tlsErrorAlerted.add(key);
                const message = error instanceof Error ? error.message : String(error);
                await this.deliver(`【N_TLS_ERROR】\ntarget: ${target.host}\nmessage: ${message}\nat: ${now.toISOString()}`);
                this.log({ event: "relay_tls_error", observer: this.options.node, target: target.host, message });
              }
            }
          }
        }
      }
      if (this.options.clockCheck === true && now.getTime() - this.lastClockCheck >= 60_000) {
        this.lastClockCheck = now.getTime();
        try {
          const exec = promisify(execFile);
          const result = await collectClockOffset(async (cmd, args) => {
            const output = await exec(cmd, args, { timeout: 2000 });
            return String(output.stdout ?? "");
          });
          const bad = !result.synced || result.offset_ms === null || Math.abs(result.offset_ms) > 1000;
          if (bad) {
            this.clockBadRounds += 1;
            this.lastClockOffsetMs = result.offset_ms;
            const level = result.offset_ms !== null && Math.abs(result.offset_ms) > 5000
              ? "critical"
              : "warning";
            if (this.clockBadRounds >= 2 || level === "critical") {
              if (this.lastClockAlertLevel !== level) {
                this.lastClockAlertLevel = level;
                await this.deliver(renderNotifyText("clock_offset", {
                  node: this.options.node,
                  offset_ms: this.lastClockOffsetMs,
                  level,
                  ...(level === "critical" ? { evidence_pending: true } : {}),
                  at: now.toISOString(),
                }));
              }
            }
          } else {
            this.clockBadRounds = 0;
            this.lastClockOffsetMs = result.offset_ms;
            this.lastClockAlertLevel = null;
            if (typeof this.options.onClockRecovered === "function") {
              await this.options.onClockRecovered({
                node: this.options.node,
                offset_ms: result.offset_ms,
                at: now.toISOString(),
              });
            }
          }
        } catch { /* ignore */ }
      }
    } finally {
      this.infraBusy = false;
    }
  }

  private async probeOnceInner(): Promise<RelayProbeResult> {
    const now = this.now();
    void this.monitorInfra(now);
    let ok = false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      try {
        const response = await this.fetchImpl(this.options.aReadyUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${this.options.aReadyToken}`, Accept: "application/json" },
          signal: controller.signal,
          redirect: "error",
        });
        if (response.ok) {
          const body = await response.json() as { node?: string; ready?: boolean };
          ok = body.ready === true && body.node === "A";
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      ok = false;
    }
    this.state.last_checked_at = now.toISOString();
    this.state.invocation_id = this.invocationId;
    if (ok) {
      this.state.consecutive_failures = 0;
      this.state.first_failed_at = null;
      this.state.consecutive_successes += 1;
      if (this.state.stage === "alerting" && this.state.consecutive_successes >= 3) {
        this.state.stage = "recovered";
        await this.reportRecovery();
        await saveRelayState(this.options.stateFile, this.state);
        return { ok, failures: 0, shouldReport: false, recovered: true };
      }
      if (this.state.stage === "idle" || this.state.stage === "monitoring") this.state.stage = "monitoring";
      await saveRelayState(this.options.stateFile, this.state);
      return { ok, failures: 0, shouldReport: false, recovered: false };
    }
    this.state.consecutive_successes = 0;
    this.state.consecutive_failures += 1;
    if (this.state.first_failed_at === null) this.state.first_failed_at = now.toISOString();
    let shouldReport = false;
    if (this.state.consecutive_failures >= 3 && this.state.stage !== "alerting") {
      if (this.options.node === "C") {
        shouldReport = true;
      } else {
        const first = Date.parse(this.state.first_failed_at ?? now.toISOString());
        shouldReport = now.getTime() - first >= this.bGraceMs;
      }
      if (shouldReport) {
        this.state.stage = "alerting";
        await this.reportUnreachable(now);
      }
    }
    await saveRelayState(this.options.stateFile, this.state);
    return { ok, failures: this.state.consecutive_failures, shouldReport, recovered: false };
  }

  private async reportUnreachable(now: Date): Promise<void> {
    const text = renderNotifyText("a_unreachable", {
      observer: this.options.node,
      consecutive_failures: this.state.consecutive_failures,
      first_failed_at: this.state.first_failed_at,
      at: now.toISOString(),
    });
    await this.deliver(text);
    this.state.last_event_id = `relay-a-unreachable-${this.state.first_failed_at}`;
    this.log({ event: "relay_a_unreachable", observer: this.options.node, failures: this.state.consecutive_failures });
  }

  private async reportRecovery(): Promise<void> {
    const text = renderNotifyText("a_recovered", {
      observer: this.options.node,
      at: this.now().toISOString(),
    });
    await this.deliver(text);
    this.state.last_event_id = `relay-a-recovered-${this.now().toISOString()}`;
    this.log({ event: "relay_a_recovered", observer: this.options.node });
  }

  private async deliver(text: string): Promise<void> {
    const failures: string[] = [];
    const channels: string[] = [];
    if (this.options.sendTelegram) {
      channels.push("telegram");
      try {
        await this.options.sendTelegram(text);
      } catch (error) {
        failures.push(`telegram:${error instanceof Error ? error.message : "failed"}`);
      }
    }
    if (this.options.sendEmail) {
      channels.push("email");
      try {
        await this.options.sendEmail({ to: "fixed", subject: "Football 运行告警", text });
      } catch (error) {
        failures.push(`email:${error instanceof Error ? error.message : "failed"}`);
      }
    }
    this.log({
      level: failures.length > 0 ? "error" : "info",
      event: "relay_delivery",
      observer: this.options.node,
      delivered: failures.length === 0,
      channels,
      failure_count: failures.length,
    });
    if (failures.length > 0) {
      this.log({ level: "error", event: "relay_delivery_failed", observer: this.options.node, failures });
    }
  }

  async notify(recipient: "telegram", envelope: NotifyEnvelope): Promise<{ status: number; body: Record<string, unknown> }> {
    if (recipient !== "telegram") {
      this.log({
        level: "warn",
        event: "relay_notify",
        observer: this.options.node,
        status: 422,
        result: "rejected",
        error_code: "UNSUPPORTED_CHANNEL",
      });
      return { status: 422, body: { ok: false, error: "unsupported channel", execution: "none" } };
    }
    if (Date.parse(envelope.expires_at) <= this.now().getTime()) {
      this.log({
        level: "warn",
        event: "relay_notify",
        observer: this.options.node,
        status: 422,
        result: "rejected",
        error_code: "EXPIRED",
      });
      return { status: 422, body: { ok: false, error: "expired", execution: "none" } };
    }
    if (this.options.sendTelegram === undefined) {
      this.log({
        level: "warn",
        event: "relay_notify",
        observer: this.options.node,
        status: 503,
        result: "rejected",
        error_code: "TELEGRAM_NOT_CONFIGURED",
      });
      return { status: 503, body: { ok: false, error: "telegram not configured", execution: "none" } };
    }
    try {
      await this.options.sendTelegram(renderNotifyText(envelope.template, envelope.params));
      this.log({
        level: "info",
        event: "relay_notify",
        observer: this.options.node,
        status: 200,
        result: "accepted",
        delivery_id: envelope.delivery_id,
      });
      return { status: 200, body: { ok: true, accepted: true, execution: "complete" } };
    } catch (error) {
      this.log({
        level: "warn",
        event: "relay_notify",
        observer: this.options.node,
        status: 502,
        result: "failed",
        error_code: "TELEGRAM_SEND_FAILED",
        message: error instanceof Error ? error.message : "failed",
      });
      return { status: 502, body: { ok: false, execution: "unknown", error: error instanceof Error ? error.message : "failed" } };
    }
  }

  start(): void {
    if (this.timer !== null) return;
    void this.probeOnce().catch((error) => this.log({ event: "relay_probe_error", message: error instanceof Error ? error.message : String(error) }));
    this.timer = setInterval(() => {
      void this.probeOnce().catch((error) => this.log({ event: "relay_probe_error", message: error instanceof Error ? error.message : String(error) }));
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function createRelayServer(monitor: RelayMonitor, authToken: string): http.Server {
  return http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization;
      if (typeof auth !== "string" || auth.trim().length === 0) {
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "AUTH_REQUIRED", execution: "none" }));
        return;
      }
      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(auth);
      const provided = bearerMatch?.[1] ?? "";
      const expectedBytes = Buffer.from(authToken, "utf8");
      const providedBytes = Buffer.from(provided, "utf8");
      const tokenOk = bearerMatch !== null
        && expectedBytes.length === providedBytes.length
        && timingSafeEqual(expectedBytes, providedBytes);
      if (!tokenOk) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "ACCESS_DENIED", execution: "none" }));
        return;
      }
      if (url.pathname !== "/internal/v1/notify") {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "NOT_FOUND", execution: "none" }));
        return;
      }
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.end(JSON.stringify({ ok: false, error: "METHOD_NOT_ALLOWED", execution: "none" }));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 64 * 1024) {
          res.statusCode = 413;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: false, error: "PAYLOAD_LIMIT", execution: "none" }));
          return;
        }
        chunks.push(buf);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "INVALID_REQUEST", execution: "none" }));
        return;
      }
      const validated = validateNotifyEnvelope(parsed);
      if (!validated.ok) {
        res.statusCode = 422;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: validated.error, execution: "none" }));
        return;
      }
      const result = await monitor.notify("telegram", validated.value);
      res.statusCode = result.status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(result.body));
    })().catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: "INTERNAL_ERROR" }));
      }
    });
  });
}

export async function startRelay(env: Record<string, string | undefined> = process.env): Promise<{ monitor: RelayMonitor; server: http.Server | null; logger: ServiceLogger; close(): Promise<void> }> {
  const options = relayConfigFromEnv(env);
  const logger = await createServiceLogger({
    service: "relay",
    env,
    node: options.node,
    build: env.COLLECTOR_BUILD?.trim() || env.FOOTBALL_BUILD?.trim() || "dev",
    secrets: [
      options.aReadyToken,
      options.relayAuthToken,
      ...(env.TELEGRAM_BOT_TOKEN ? [env.TELEGRAM_BOT_TOKEN] : []),
      ...(env.COLLECTOR_SMTP_PASS ? [env.COLLECTOR_SMTP_PASS] : []),
      ...(env.FOOTBALL_SMTP_PASS ? [env.FOOTBALL_SMTP_PASS] : []),
    ],
  });
  options.log = logger.log;
  let closePool: (() => Promise<void>) | null = null;
  const databaseUrl = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  let server: http.Server | null = null;
  const monitor = new RelayMonitor(options);
  try {
    if (databaseUrl && schema) {
      const { createPostgresPool } = await import("../gateway/repository-factory.js");
      const { createPostgresQueryFn } = await import("../infrastructure/postgres-document-db.js");
      const { OpsStore } = await import("./store.js");
      const pool = createPostgresPool(databaseUrl, env);
      const store = new OpsStore(createPostgresQueryFn(pool), schema, env.FOOTBALL_RESOURCE_NAMESPACE);
      options.onClockRecovered = async (summary) => {
        if (summary.offset_ms === null || Math.abs(summary.offset_ms) > 1000) return;
        await store.resolveEvent("clock_offset", summary.node, {
          node: summary.node,
          offset_ms: summary.offset_ms,
          at: summary.at,
        });
      };
      closePool = () => pool.end();
    }
    await monitor.init();
    monitor.start();
    if (options.notifyPort !== undefined && Number.isFinite(options.notifyPort) && options.notifyPort > 0) {
      server = createRelayServer(monitor, options.relayAuthToken);
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(options.notifyPort, options.notifyHost ?? "127.0.0.1", () => resolve());
      });
    }
  } catch (error) {
    monitor.stop();
    await monitor.waitForIdle();
    if (server !== null) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (closePool !== null) await closePool();
    logger.log({
      level: "error",
      event: "relay_startup_error",
      error_code: "STARTUP_FAILED",
      message: error instanceof Error ? error.message : String(error),
    });
    await logger.close();
    throw error;
  }
  logger.log({
    level: "info",
    event: "relay_started",
    node: options.node,
    host: options.notifyHost ?? "127.0.0.1",
    notify_port: options.notifyPort ?? null,
    build: env.COLLECTOR_BUILD?.trim() || env.FOOTBALL_BUILD?.trim() || "dev",
  });
  let closed = false;
  return {
    monitor,
    server,
    logger,
    close: async () => {
      if (closed) return;
      closed = true;
      logger.log({ level: "info", event: "relay_stopping" });
      monitor.stop();
      await monitor.waitForIdle();
      try {
        await saveRelayState(options.stateFile, monitor.getState());
      } catch (error) {
        logger.log({
          level: "error",
          event: "relay_state_save_failed",
          error_code: "STATE_SAVE_FAILED",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (server !== null) {
        server.closeIdleConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      if (closePool !== null) await closePool();
      logger.log({ level: "info", event: "relay_stopped", node: options.node, exit_code: 0 });
      await logger.close();
    },
  };
}

let invoked = false;
try {
  invoked = isMainModule(import.meta.url);
} catch (error) {
  writeSafeStartupFailure("relay", process.env, error);
  process.exitCode = 1;
}
if (invoked) {
  if (process.argv.slice(2).length > 0) {
    writeSafeStartupFailure("relay", process.env, new Error(`unexpected arguments: ${process.argv.slice(2).join(" ")}`));
    process.exitCode = 1;
  } else {
    startRelay().then((handle) => {
      let shuttingDown = false;
      const shutdown = (signal: NodeJS.Signals) => {
        if (shuttingDown) return;
        shuttingDown = true;
        const forceTimer = setTimeout(() => {
          handle.logger.log({
            level: "warn",
            event: "relay_shutdown_timeout",
            timeout_ms: RELAY_STOP_TIMEOUT_MS,
            signal,
          });
          void handle.logger.close().finally(() => process.exit(1));
        }, RELAY_STOP_TIMEOUT_MS - 1000);
        forceTimer.unref();
        void handle.close()
          .catch((error) => {
            handle.logger.log({
              level: "error",
              event: "relay_shutdown_error",
              error_code: "SHUTDOWN_FAILED",
              message: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(() => {
            clearTimeout(forceTimer);
            process.exit(0);
          });
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    }).catch((error) => {
      writeSafeStartupFailure("relay", process.env, error);
      process.exitCode = 1;
    });
  }
}
