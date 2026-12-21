import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type ProxyTarget = "fd" | "bsd" | "5d" | "of" | "sp" | "af" | "wikidata" | "tg";
export type ProxyNodeId = "b1" | "b2";
export type ProxyMode = "direct" | "single" | "active_standby";
export type ProxyNodeHealthStatus = "healthy" | "degraded" | "unhealthy" | "unknown";
export type ProxyRouterRole = "writer" | "reader";

export const PROXY_TOKEN_HEADER = "X-Football-Proxy-Token";
export const DEFAULT_PROXY_STATE_FILE = "./.runtime/proxy-router-state.json";
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000;
export const DEFAULT_FAILOVER_THRESHOLD = 2;
export const DEFAULT_FAILBACK_THRESHOLD = 10;
export const DEFAULT_FLAP_WINDOW_MS = 1_800_000;
export const DEFAULT_FLAP_ALERT_THRESHOLD = 3;
export const DEFAULT_TELEGRAM_ALERT_COOLDOWN_MS = 900_000;
export const TELEGRAM_DIRECT_BASE_URL = "https://api.telegram.org";

const MIN_PROXY_TOKEN_LENGTH = 16;
const MAX_ERROR_SUMMARY_LENGTH = 200;
const MAX_PENDING_ALERTS = 20;

export const DIRECT_PROVIDER_BASE_URLS: Readonly<Record<ProxyTarget, string>> = {
  fd: "https://api.football-data.org/v4",
  bsd: "https://sports.bzzoiro.com/api/v2",
  "5d": "https://api.5dollarfootballapi.com/v1",
  of: "https://openfootapi.com/v1",
  sp: "https://sportapi.ai/api",
  af: "https://v3.football.api-sports.io",
  wikidata: "https://query.wikidata.org/sparql",
  tg: TELEGRAM_DIRECT_BASE_URL,
};

export interface ProxyNodeConfig {
  id: ProxyNodeId;
  url: string;
}

export interface ProxyRouterConfig {
  enabled: boolean;
  mode: ProxyMode;
  nodes: Partial<Record<ProxyNodeId, ProxyNodeConfig>>;
  primaryNode: ProxyNodeId | null;
  standbyNode: ProxyNodeId | null;
  token: string | null;
  stateFile: string;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  failoverThreshold: number;
  failbackThreshold: number;
  flapWindowMs: number;
  flapAlertThreshold: number;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  telegramFallbackUrl: string | null;
  telegramAlertCooldownMs: number;
  environment: string;
}

export interface ProxyNodeSnapshot {
  configured: boolean;
  status: ProxyNodeHealthStatus | null;
  is_active: boolean;
  latency_ms: number | null;
  consecutive_failures: number;
  consecutive_successes: number;
  last_checked_at: string | null;
  last_error: string | null;
}

export interface ProxyStatusSnapshot {
  enabled: boolean;
  mode: ProxyMode;
  primary_node: ProxyNodeId | null;
  standby_node: ProxyNodeId | null;
  active_node: ProxyNodeId | null;
  checked_at: string | null;
  state_stale: boolean;
  stale_after_ms: number | null;
  nodes: Partial<Record<ProxyNodeId, ProxyNodeSnapshot>>;
}

interface InternalNodeState {
  status: ProxyNodeHealthStatus;
  latency_ms: number | null;
  consecutive_failures: number;
  consecutive_successes: number;
  last_checked_at: string | null;
  last_error: string | null;
}

interface PersistedProxyState {
  version: 1;
  mode: ProxyMode;
  primary_node: ProxyNodeId | null;
  standby_node: ProxyNodeId | null;
  active_node: ProxyNodeId | null;
  checked_at: string | null;
  heartbeat_interval_ms: number;
  all_down_since: string | null;
  switch_timestamps: number[];
  nodes: Partial<Record<ProxyNodeId, InternalNodeState>>;
}

type AlertEventKind = "变化通知" | "持续故障提醒" | "恢复通知" | "抖动告警";

interface PendingAlertRecord {
  kind: AlertEventKind;
  title: string;
  occurredAtIso: string;
  summary: string;
}

export interface ProxyRouterOptions {
  env?: Record<string, string | undefined>;
  config?: ProxyRouterConfig;
  role?: ProxyRouterRole;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
  setIntervalImpl?: (callback: () => void, ms: number) => unknown;
  clearIntervalImpl?: (handle: unknown) => void;
  extraSecrets?: readonly string[];
}

function parseHttpsUrl(raw: string | undefined, varName: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${varName} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${varName} must use https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${varName} must not contain credentials`);
  }
  return trimmed.replace(/\/+$/, "");
}

function parseIntRange(
  env: Record<string, string | undefined>,
  varName: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[varName]?.trim();
  if (!raw) return fallback;
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${varName} must be an integer between ${min} and ${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${varName} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parsePrimaryNode(raw: string | undefined): ProxyNodeId {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return "b1";
  if (trimmed === "b1" || trimmed === "b2") return trimmed;
  throw new Error("FOOTBALL_PROXY_PRIMARY_NODE must be b1 or b2");
}

export function loadProxyRouterConfig(env: Record<string, string | undefined>): ProxyRouterConfig {
  const b1Url = parseHttpsUrl(env.FOOTBALL_PROXY_B1_URL, "FOOTBALL_PROXY_B1_URL");
  const b2Url = parseHttpsUrl(env.FOOTBALL_PROXY_B2_URL, "FOOTBALL_PROXY_B2_URL");
  const configuredPrimary = parsePrimaryNode(env.FOOTBALL_PROXY_PRIMARY_NODE);

  const nodes: Partial<Record<ProxyNodeId, ProxyNodeConfig>> = {};
  if (b1Url !== null) nodes.b1 = { id: "b1", url: b1Url };
  if (b2Url !== null) nodes.b2 = { id: "b2", url: b2Url };

  const configuredIds = (["b1", "b2"] as const).filter((id) => nodes[id] !== undefined);
  const mode: ProxyMode = configuredIds.length === 0
    ? "direct"
    : configuredIds.length === 1
      ? "single"
      : "active_standby";

  const enabled = mode !== "direct";
  const rawToken = env.FOOTBALL_PROVIDER_PROXY_TOKEN?.trim() ?? "";
  if (enabled && rawToken.length < MIN_PROXY_TOKEN_LENGTH) {
    throw new Error(
      `FOOTBALL_PROVIDER_PROXY_TOKEN is required and must be at least ${MIN_PROXY_TOKEN_LENGTH} characters when proxy is enabled`,
    );
  }

  let primaryNode: ProxyNodeId | null = null;
  let standbyNode: ProxyNodeId | null = null;
  if (mode === "single") {
    // 单机模式下无论只配置 b1 还是只配置 b2，均自动认该唯一节点为主与活跃节点，不受 PRIMARY_NODE 默认值 b1 影响。
    primaryNode = configuredIds[0]!;
    standbyNode = null;
  } else if (mode === "active_standby") {
    primaryNode = configuredPrimary;
    standbyNode = configuredPrimary === "b1" ? "b2" : "b1";
  }

  const rawStateFile = env.FOOTBALL_PROXY_STATE_FILE?.trim();
  const stateFile = resolve(rawStateFile && rawStateFile.length > 0 ? rawStateFile : DEFAULT_PROXY_STATE_FILE);

  const heartbeatIntervalMs = parseIntRange(
    env,
    "FOOTBALL_PROXY_HEARTBEAT_INTERVAL_MS",
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    5_000,
    300_000,
  );
  const heartbeatTimeoutMs = parseIntRange(
    env,
    "FOOTBALL_PROXY_HEARTBEAT_TIMEOUT_MS",
    DEFAULT_HEARTBEAT_TIMEOUT_MS,
    1_000,
    15_000,
  );
  const failoverThreshold = parseIntRange(
    env,
    "FOOTBALL_PROXY_FAILOVER_THRESHOLD",
    DEFAULT_FAILOVER_THRESHOLD,
    1,
    10,
  );
  const failbackThreshold = parseIntRange(
    env,
    "FOOTBALL_PROXY_FAILBACK_THRESHOLD",
    DEFAULT_FAILBACK_THRESHOLD,
    1,
    60,
  );
  const flapWindowMs = parseIntRange(
    env,
    "FOOTBALL_PROXY_FLAP_WINDOW_MS",
    DEFAULT_FLAP_WINDOW_MS,
    1_000,
    86_400_000,
  );
  const flapAlertThreshold = parseIntRange(
    env,
    "FOOTBALL_PROXY_FLAP_ALERT_THRESHOLD",
    DEFAULT_FLAP_ALERT_THRESHOLD,
    0,
    100,
  );

  const telegramBotToken = env.FOOTBALL_TELEGRAM_BOT_TOKEN?.trim() || null;
  const telegramChatId = env.FOOTBALL_TELEGRAM_CHAT_ID?.trim() || null;
  if ((telegramBotToken === null) !== (telegramChatId === null)) {
    throw new Error("FOOTBALL_TELEGRAM_BOT_TOKEN and FOOTBALL_TELEGRAM_CHAT_ID must be provided together");
  }
  const telegramFallbackUrl = parseHttpsUrl(
    env.FOOTBALL_TELEGRAM_FALLBACK_URL,
    "FOOTBALL_TELEGRAM_FALLBACK_URL",
  );
  const telegramAlertCooldownMs = parseIntRange(
    env,
    "FOOTBALL_TELEGRAM_ALERT_COOLDOWN_MS",
    DEFAULT_TELEGRAM_ALERT_COOLDOWN_MS,
    60_000,
    86_400_000,
  );

  return {
    enabled,
    mode,
    nodes,
    primaryNode,
    standbyNode,
    token: enabled ? rawToken : null,
    stateFile,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    failoverThreshold,
    failbackThreshold,
    flapWindowMs,
    flapAlertThreshold,
    telegramBotToken,
    telegramChatId,
    telegramFallbackUrl,
    telegramAlertCooldownMs,
    environment: env.FOOTBALL_ENVIRONMENT?.trim() || "unknown",
  };
}

function emptyInternalNodeState(): InternalNodeState {
  return {
    status: "unknown",
    latency_ms: null,
    consecutive_failures: 0,
    consecutive_successes: 0,
    last_checked_at: null,
    last_error: null,
  };
}

function unconfiguredNodeSnapshot(): ProxyNodeSnapshot {
  return {
    configured: false,
    status: null,
    is_active: false,
    latency_ms: null,
    consecutive_failures: 0,
    consecutive_successes: 0,
    last_checked_at: null,
    last_error: null,
  };
}

function isValidHealthStatus(value: unknown): value is ProxyNodeHealthStatus {
  return value === "healthy" || value === "degraded" || value === "unhealthy" || value === "unknown";
}

function isValidIsoOrNull(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  return Number.isFinite(Date.parse(value));
}

function isValidNodeState(value: unknown): value is InternalNodeState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return isValidHealthStatus(row.status)
    && (row.latency_ms === null || (typeof row.latency_ms === "number" && Number.isFinite(row.latency_ms) && row.latency_ms >= 0))
    && typeof row.consecutive_failures === "number" && Number.isInteger(row.consecutive_failures) && row.consecutive_failures >= 0
    && typeof row.consecutive_successes === "number" && Number.isInteger(row.consecutive_successes) && row.consecutive_successes >= 0
    && isValidIsoOrNull(row.last_checked_at)
    && (row.last_error === null || typeof row.last_error === "string");
}

function parsePersistedState(raw: string, config: ProxyRouterConfig): PersistedProxyState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.active_node !== null && record.active_node !== "b1" && record.active_node !== "b2") {
    return null;
  }
  if (!isValidIsoOrNull(record.checked_at) || !isValidIsoOrNull(record.all_down_since)) {
    return null;
  }
  if (typeof record.nodes !== "object" || record.nodes === null || Array.isArray(record.nodes)) {
    return null;
  }
  const nodesRecord = record.nodes as Record<string, unknown>;
  const nodes: Partial<Record<ProxyNodeId, InternalNodeState>> = {};
  for (const id of ["b1", "b2"] as const) {
    if (!config.nodes[id]) continue;
    const candidate = nodesRecord[id];
    if (!isValidNodeState(candidate)) return null;
    nodes[id] = {
      status: candidate.status,
      latency_ms: candidate.latency_ms,
      consecutive_failures: candidate.consecutive_failures,
      consecutive_successes: candidate.consecutive_successes,
      last_checked_at: candidate.last_checked_at,
      last_error: candidate.last_error,
    };
  }
  const activeNode = record.active_node && config.nodes[record.active_node]
    ? record.active_node
    : config.primaryNode;
  const switchTimestamps = Array.isArray(record.switch_timestamps)
    ? record.switch_timestamps.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    : [];
  const heartbeatIntervalMs = typeof record.heartbeat_interval_ms === "number"
    && Number.isFinite(record.heartbeat_interval_ms)
    && record.heartbeat_interval_ms > 0
    ? record.heartbeat_interval_ms
    : config.heartbeatIntervalMs;
  return {
    version: 1,
    mode: config.mode,
    primary_node: config.primaryNode,
    standby_node: config.standbyNode,
    active_node: activeNode,
    checked_at: record.checked_at,
    heartbeat_interval_ms: heartbeatIntervalMs,
    all_down_since: record.all_down_since,
    switch_timestamps: switchTimestamps,
    nodes,
  };
}

function collectProviderSecretsFromEnv(env: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    if (
      key.startsWith("FOOTBALL_PROVIDER_KEY_")
      || key === "FOOTBALL_PROVIDER_PROXY_TOKEN"
      || key === "FOOTBALL_TELEGRAM_BOT_TOKEN"
    ) {
      const trimmed = value.trim();
      if (trimmed.length >= 4) secrets.push(trimmed);
    }
  }
  return secrets;
}

export function redactProxySecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  result = result.replace(/\/bot[^/\s?]+/gi, "/bot[REDACTED]");
  result = result.replace(/(X-Football-Proxy-Token|X-Auth-Token|X-Api-Key|X-Apisports-Key|Authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]");
  result = result.replace(/(Bearer|Token)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

function formatShanghaiTime(date: Date): string {
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
  return `${formatted} Asia/Shanghai`;
}

function formatDurationMs(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

function errorSummary(error: unknown, secrets: readonly string[]): string {
  const raw = error instanceof Error
    ? (error.name === "AbortError" || error.name === "TimeoutError" ? "timeout" : error.message || error.name)
    : String(error);
  const clean = redactProxySecrets(raw, secrets).replace(/\s+/g, " ").trim();
  return clean.slice(0, MAX_ERROR_SUMMARY_LENGTH) || "probe_failed";
}

function statusLabel(status: ProxyNodeHealthStatus): string {
  switch (status) {
    case "healthy": return "健康(healthy)";
    case "degraded": return "观察中(degraded)";
    case "unhealthy": return "故障(unhealthy)";
    case "unknown": return "未知(unknown)";
  }
}

export class ProxyRouter {
  readonly config: ProxyRouterConfig;
  private readonly role: ProxyRouterRole;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly setIntervalImpl: (callback: () => void, ms: number) => unknown;
  private readonly clearIntervalImpl: (handle: unknown) => void;
  private readonly secrets: readonly string[];

  private activeNode: ProxyNodeId | null;
  private checkedAt: string | null = null;
  private allDownSince: string | null = null;
  private singleDownSince: string | null = null;
  private singleDownLastAlertAt: number | null = null;
  private allDownLastAlertAt: number | null = null;
  private standbyDownSince: string | null = null;
  private standbyDownLastAlertAt: number | null = null;
  private flapAlertActive = false;
  private switchTimestamps: number[] = [];
  private nodes: Partial<Record<ProxyNodeId, InternalNodeState>> = {};
  private pendingAlerts: PendingAlertRecord[] = [];

  private cachedMtimeMs: number | null = null;
  private cachedIno: number | null = null;
  private hasValidCache = false;
  private heartbeatIntervalHandle: unknown;
  private heartbeatInFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(options: ProxyRouterOptions = {}) {
    const env = options.env ?? {};
    this.config = options.config ?? loadProxyRouterConfig(env);
    this.role = options.role ?? "reader";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
    this.setIntervalImpl = options.setIntervalImpl
      ?? ((callback, ms) => {
        const handle = setInterval(callback, ms);
        if (typeof handle.unref === "function") handle.unref();
        return handle;
      });
    this.clearIntervalImpl = options.clearIntervalImpl
      ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));

    const secretSet = new Set<string>();
    if (this.config.token) secretSet.add(this.config.token);
    if (this.config.telegramBotToken) secretSet.add(this.config.telegramBotToken);
    for (const s of collectProviderSecretsFromEnv(env)) secretSet.add(s);
    for (const s of options.extraSecrets ?? []) {
      if (s && s.trim().length >= 4) secretSet.add(s.trim());
    }
    this.secrets = [...secretSet];

    this.activeNode = this.config.primaryNode;
    for (const id of ["b1", "b2"] as const) {
      if (this.config.nodes[id]) {
        this.nodes[id] = emptyInternalNodeState();
      }
    }

    if (this.config.enabled && this.role === "reader") {
      this.refreshStateFromFile();
    }
    if (this.config.enabled && this.role === "writer") {
      this.ensureStateDir();
    }
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  isAllDown(): boolean {
    if (!this.config.enabled) return false;
    if (this.role === "reader") this.refreshStateFromFile();
    return this.allDownSince !== null;
  }

  getAllDownSince(): string | null {
    if (!this.config.enabled) return null;
    if (this.role === "reader") this.refreshStateFromFile();
    return this.allDownSince;
  }

  getActiveNode(): ProxyNodeId | null {
    return this.getActiveNodeId();
  }

  getActiveNodeId(): ProxyNodeId | null {
    if (!this.config.enabled) return null;
    if (this.role === "reader") this.refreshStateFromFile();
    return this.activeNode ?? this.config.primaryNode;
  }

  getActiveOrigin(): string | null {
    const active = this.getActiveNodeId();
    if (!active) return null;
    const node = this.config.nodes[active];
    if (!node) return null;
    return new URL(node.url).origin;
  }

  resolveBaseUrl(target: ProxyTarget): string {
    if (!this.config.enabled) return DIRECT_PROVIDER_BASE_URLS[target];
    const active = this.getActiveNodeId();
    const node = active ? this.config.nodes[active] : undefined;
    if (!node) return DIRECT_PROVIDER_BASE_URLS[target];
    return `${node.url}/${target}`;
  }

  proxyHeaders(): Record<string, string> {
    if (!this.config.enabled || !this.config.token) return {};
    return { [PROXY_TOKEN_HEADER]: this.config.token };
  }

  getStatusSnapshot(now: Date = this.now()): ProxyStatusSnapshot {
    if (!this.config.enabled) {
      return {
        enabled: false,
        mode: "direct",
        primary_node: null,
        standby_node: null,
        active_node: null,
        checked_at: null,
        state_stale: false,
        stale_after_ms: null,
        nodes: {},
      };
    }

    if (this.role === "reader") {
      this.refreshStateFromFile();
    }

    const active = this.activeNode ?? this.config.primaryNode;
    const staleAfterMs = 3 * this.config.heartbeatIntervalMs;
    const stateStale = this.checkedAt !== null
      && (now.getTime() - Date.parse(this.checkedAt)) > staleAfterMs;

    const nodes: Partial<Record<ProxyNodeId, ProxyNodeSnapshot>> = {};
    for (const id of ["b1", "b2"] as const) {
      if (!this.config.nodes[id]) {
        nodes[id] = unconfiguredNodeSnapshot();
        continue;
      }
      const state = this.nodes[id] ?? emptyInternalNodeState();
      nodes[id] = {
        configured: true,
        status: state.status,
        is_active: active === id,
        latency_ms: state.latency_ms,
        consecutive_failures: state.consecutive_failures,
        consecutive_successes: state.consecutive_successes,
        last_checked_at: state.last_checked_at,
        last_error: state.last_error,
      };
    }

    return {
      enabled: true,
      mode: this.config.mode,
      primary_node: this.config.primaryNode,
      standby_node: this.config.standbyNode,
      active_node: active,
      checked_at: this.checkedAt,
      state_stale: stateStale,
      stale_after_ms: staleAfterMs,
      nodes,
    };
  }

  startHeartbeat(): void {
    if (!this.config.enabled || this.stopped || this.role !== "writer") return;
    if (this.heartbeatIntervalHandle !== undefined) return;
    this.ensureStateDir();
    void this.runHeartbeatCycle();
    this.heartbeatIntervalHandle = this.setIntervalImpl(() => {
      if (this.stopped) return;
      void this.runHeartbeatCycle();
    }, this.config.heartbeatIntervalMs);
  }

  async runHeartbeatCycle(): Promise<void> {
    if (!this.config.enabled || this.stopped) return;
    if (this.heartbeatInFlight !== null) return;

    const task = this.executeHeartbeatCycle();
    this.heartbeatInFlight = task;
    try {
      await task;
    } finally {
      if (this.heartbeatInFlight === task) {
        this.heartbeatInFlight = null;
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatIntervalHandle !== undefined) {
      this.clearIntervalImpl(this.heartbeatIntervalHandle);
      this.heartbeatIntervalHandle = undefined;
    }
    if (this.heartbeatInFlight !== null) {
      await this.heartbeatInFlight.catch(() => undefined);
    }
  }

  private ensureStateDir(): void {
    try {
      mkdirSync(dirname(this.config.stateFile), { recursive: true });
    } catch (error) {
      this.log({
        event: "proxy_state_dir_error",
        error: errorSummary(error, this.secrets),
      });
    }
  }

  private refreshStateFromFile(): void {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(this.config.stateFile);
    } catch {
      return;
    }
    if (
      this.hasValidCache
      && this.cachedMtimeMs === stat.mtimeMs
      && this.cachedIno === stat.ino
    ) {
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(this.config.stateFile, "utf8");
    } catch {
      return;
    }
    const parsed = parsePersistedState(raw, this.config);
    if (parsed === null) {
      this.log({ event: "proxy_state_read_invalid", fallback: this.hasValidCache ? "cache" : "primary" });
      return;
    }
    this.applyPersistedState(parsed);
    this.cachedMtimeMs = stat.mtimeMs;
    this.cachedIno = stat.ino;
    this.hasValidCache = true;
  }

  private applyPersistedState(state: PersistedProxyState): void {
    this.activeNode = state.active_node ?? this.config.primaryNode;
    this.checkedAt = state.checked_at;
    this.allDownSince = state.all_down_since;
    this.switchTimestamps = [...state.switch_timestamps];
    for (const id of ["b1", "b2"] as const) {
      if (!this.config.nodes[id]) continue;
      this.nodes[id] = state.nodes[id] ?? emptyInternalNodeState();
    }
  }

  private writeStateAtomically(): void {
    const payload: PersistedProxyState = {
      version: 1,
      mode: this.config.mode,
      primary_node: this.config.primaryNode,
      standby_node: this.config.standbyNode,
      active_node: this.activeNode,
      checked_at: this.checkedAt,
      heartbeat_interval_ms: this.config.heartbeatIntervalMs,
      all_down_since: this.allDownSince,
      switch_timestamps: this.switchTimestamps,
      nodes: this.nodes,
    };
    const tmpPath = `${this.config.stateFile}.tmp.${process.pid}`;
    try {
      mkdirSync(dirname(this.config.stateFile), { recursive: true });
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.config.stateFile);
    } catch (error) {
      this.log({
        event: "proxy_state_write_error",
        error: errorSummary(error, this.secrets),
      });
    }
  }

  private async probeNode(node: ProxyNodeConfig): Promise<{ ok: boolean; latencyMs: number | null; error: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.heartbeatTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const startedAt = this.now().getTime();
    try {
      const response = await this.fetchImpl(`${node.url}/healthz`, {
        method: "GET",
        headers: this.proxyHeaders(),
        signal: controller.signal,
      });
      if (response.status !== 200) {
        return { ok: false, latencyMs: null, error: `HTTP ${response.status}` };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { ok: false, latencyMs: null, error: "invalid JSON" };
      }
      const record = typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
      if (record === null || record.ok !== true) {
        return { ok: false, latencyMs: null, error: "healthz ok !== true" };
      }
      if (record.node !== undefined && record.node !== null) {
        if (typeof record.node !== "string" || record.node !== node.id) {
          const actual = typeof record.node === "string"
            ? redactProxySecrets(record.node, this.secrets).slice(0, 32)
            : typeof record.node;
          return {
            ok: false,
            latencyMs: null,
            error: `healthz node mismatch (expected=${node.id}, actual=${actual})`,
          };
        }
      }
      const elapsed = Math.max(0, Math.round(this.now().getTime() - startedAt));
      return { ok: true, latencyMs: elapsed, error: null };
    } catch (error) {
      return { ok: false, latencyMs: null, error: errorSummary(error, this.secrets) };
    } finally {
      clearTimeout(timer);
    }
  }

  private async executeHeartbeatCycle(): Promise<void> {
    const configuredNodes = (["b1", "b2"] as const)
      .map((id) => this.config.nodes[id])
      .filter((node): node is ProxyNodeConfig => node !== undefined);

    const results = await Promise.all(
      configuredNodes.map(async (node) => ({
        id: node.id,
        result: await this.probeNode(node),
      })),
    );

    const cycleNow = this.now();
    const cycleNowMs = cycleNow.getTime();
    const checkedAtIso = cycleNow.toISOString();

    for (const { id, result } of results) {
      const prev = this.nodes[id] ?? emptyInternalNodeState();
      if (result.ok) {
        this.nodes[id] = {
          status: "healthy",
          latency_ms: result.latencyMs,
          consecutive_failures: 0,
          consecutive_successes: prev.consecutive_successes + 1,
          last_checked_at: checkedAtIso,
          last_error: null,
        };
      } else {
        const failures = prev.consecutive_failures + 1;
        this.nodes[id] = {
          status: failures >= this.config.failoverThreshold ? "unhealthy" : "degraded",
          latency_ms: prev.latency_ms,
          consecutive_failures: failures,
          consecutive_successes: 0,
          last_checked_at: checkedAtIso,
          last_error: result.error,
        };
      }
    }

    this.checkedAt = checkedAtIso;
    const alertsToDispatch: Array<{
      kind: AlertEventKind;
      title: string;
      faultSince?: string | null;
      durationMs?: number | null;
      detail?: string;
    }> = [];

    const recordSwitch = (from: ProxyNodeId, to: ProxyNodeId, reason: string): void => {
      this.activeNode = to;
      this.switchTimestamps.push(cycleNowMs);
      this.log({
        event: "proxy_node_switched",
        from_node: from,
        to_node: to,
        reason,
        active_node: to,
      });
    };

    if (this.config.mode === "single" && this.config.primaryNode !== null) {
      const primary = this.config.primaryNode;
      this.activeNode = primary;
      const state = this.nodes[primary]!;
      if (state.status === "healthy") {
        if (this.singleDownSince !== null) {
          const durationMs = cycleNowMs - Date.parse(this.singleDownSince);
          const faultSince = this.singleDownSince;
          this.singleDownSince = null;
          this.singleDownLastAlertAt = null;
          this.allDownSince = null;
          alertsToDispatch.push({
            kind: "恢复通知",
            title: `单机节点 ${primary.toUpperCase()} 已恢复`,
            faultSince,
            durationMs,
          });
        }
      } else if (state.consecutive_failures >= this.config.failoverThreshold) {
        if (this.singleDownSince === null) {
          this.singleDownSince = checkedAtIso;
          this.allDownSince = checkedAtIso;
          this.singleDownLastAlertAt = cycleNowMs;
          alertsToDispatch.push({
            kind: "变化通知",
            title: `单机节点 ${primary.toUpperCase()} 故障`,
            faultSince: checkedAtIso,
            durationMs: 0,
          });
        } else if (
          this.singleDownLastAlertAt === null
          || cycleNowMs - this.singleDownLastAlertAt >= this.config.telegramAlertCooldownMs
        ) {
          const durationMs = cycleNowMs - Date.parse(this.singleDownSince);
          this.singleDownLastAlertAt = cycleNowMs;
          alertsToDispatch.push({
            kind: "持续故障提醒",
            title: `单机节点 ${primary.toUpperCase()} 持续故障`,
            faultSince: this.singleDownSince,
            durationMs,
          });
        }
      }
    } else if (
      this.config.mode === "active_standby"
      && this.config.primaryNode !== null
      && this.config.standbyNode !== null
    ) {
      const primary = this.config.primaryNode;
      const standby = this.config.standbyNode;
      const primaryState = this.nodes[primary]!;
      const standbyState = this.nodes[standby]!;
      const primaryOk = primaryState.status === "healthy";
      const standbyOk = standbyState.status === "healthy";
      const primaryDown = primaryState.consecutive_failures >= this.config.failoverThreshold;
      const standbyDown = standbyState.consecutive_failures >= this.config.failoverThreshold;
      const currentActive = this.activeNode ?? primary;

      if (primaryDown && standbyDown) {
        if (this.allDownSince === null) {
          this.allDownSince = checkedAtIso;
          this.allDownLastAlertAt = cycleNowMs;
          // 进入双机全挂后统一由 all_down 提醒接管，避免同时发双机与备机两份重复提醒。
          this.standbyDownSince = null;
          this.standbyDownLastAlertAt = null;
          alertsToDispatch.push({
            kind: "变化通知",
            title: "双机节点全部故障（保留当前活跃节点）",
            faultSince: checkedAtIso,
            durationMs: 0,
            detail: `保留 active=${currentActive}`,
          });
        } else if (
          this.allDownLastAlertAt === null
          || cycleNowMs - this.allDownLastAlertAt >= this.config.telegramAlertCooldownMs
        ) {
          const durationMs = cycleNowMs - Date.parse(this.allDownSince);
          this.allDownLastAlertAt = cycleNowMs;
          alertsToDispatch.push({
            kind: "持续故障提醒",
            title: "双机节点持续全部故障",
            faultSince: this.allDownSince,
            durationMs,
            detail: `保留 active=${currentActive}`,
          });
        }
      } else if (this.allDownSince !== null && (primaryOk || standbyOk)) {
        const faultSince = this.allDownSince;
        const durationMs = cycleNowMs - Date.parse(faultSince);
        this.allDownSince = null;
        this.allDownLastAlertAt = null;
        const target = primaryOk ? primary : standby;
        if (currentActive !== target) {
          recordSwitch(currentActive, target, "all_down_recovery");
        }
        if (standbyOk) {
          this.standbyDownSince = null;
          this.standbyDownLastAlertAt = null;
        }
        alertsToDispatch.push({
          kind: "恢复通知",
          title: `双机故障已恢复，当前活跃节点 ${target.toUpperCase()}`,
          faultSince,
          durationMs,
        });
      } else if (currentActive === primary) {
        if (primaryDown && standbyOk) {
          recordSwitch(primary, standby, "primary_failover");
          this.standbyDownSince = null;
          this.standbyDownLastAlertAt = null;
          alertsToDispatch.push({
            kind: "变化通知",
            title: `主切备成功：${primary.toUpperCase()} → ${standby.toUpperCase()}`,
          });
        } else if (standbyDown) {
          if (this.standbyDownSince === null) {
            this.standbyDownSince = checkedAtIso;
            this.standbyDownLastAlertAt = cycleNowMs;
            alertsToDispatch.push({
              kind: "变化通知",
              title: `备机节点 ${standby.toUpperCase()} 故障`,
              faultSince: checkedAtIso,
              durationMs: 0,
            });
          } else if (
            this.standbyDownLastAlertAt === null
            || cycleNowMs - this.standbyDownLastAlertAt >= this.config.telegramAlertCooldownMs
          ) {
            const durationMs = cycleNowMs - Date.parse(this.standbyDownSince);
            this.standbyDownLastAlertAt = cycleNowMs;
            alertsToDispatch.push({
              kind: "持续故障提醒",
              title: `备机节点 ${standby.toUpperCase()} 持续故障`,
              faultSince: this.standbyDownSince,
              durationMs,
            });
          }
        } else if (standbyOk && this.standbyDownSince !== null) {
          const faultSince = this.standbyDownSince;
          const durationMs = cycleNowMs - Date.parse(faultSince);
          this.standbyDownSince = null;
          this.standbyDownLastAlertAt = null;
          alertsToDispatch.push({
            kind: "恢复通知",
            title: `备机节点 ${standby.toUpperCase()} 已恢复`,
            faultSince,
            durationMs,
          });
        }
      } else if (currentActive === standby) {
        if (standbyDown && primaryOk) {
          recordSwitch(standby, primary, "standby_emergency_failback");
          this.standbyDownSince = checkedAtIso;
          this.standbyDownLastAlertAt = cycleNowMs;
          alertsToDispatch.push({
            kind: "变化通知",
            title: `备机故障应急回切：${standby.toUpperCase()} → ${primary.toUpperCase()}`,
            faultSince: checkedAtIso,
            durationMs: 0,
          });
        } else if (primaryOk && primaryState.consecutive_successes >= this.config.failbackThreshold) {
          recordSwitch(standby, primary, "primary_failback");
          alertsToDispatch.push({
            kind: "变化通知",
            title: `备切回主成功：${standby.toUpperCase()} → ${primary.toUpperCase()}`,
          });
        }
      }
    }

    // 清理抖动窗口过期记录；切换次数严格大于阈值时触发告警（首次超限）。
    this.switchTimestamps = this.switchTimestamps.filter((ts) => cycleNowMs - ts <= this.config.flapWindowMs);
    if (this.switchTimestamps.length > this.config.flapAlertThreshold) {
      if (!this.flapAlertActive) {
        this.flapAlertActive = true;
        alertsToDispatch.push({
          kind: "抖动告警",
          title: `代理节点切换抖动告警（窗口内切换 ${this.switchTimestamps.length} 次）`,
        });
      }
    } else {
      this.flapAlertActive = false;
    }

    if (this.role === "writer") {
      this.writeStateAtomically();
    }

    // 若之前有待补发摘要，且当前本轮无新告警但存在可用通道，也尝试补发。
    if (alertsToDispatch.length > 0) {
      for (const alert of alertsToDispatch) {
        await this.sendTelegramAlert(cycleNow, alert);
      }
    } else if (this.pendingAlerts.length > 0 && this.hasTelegramConfig()) {
      await this.flushPendingAlerts(cycleNow);
    }
  }

  hasTelegramConfig(): boolean {
    return this.config.telegramBotToken !== null && this.config.telegramChatId !== null;
  }

  async sendTelegramText(text: string, options?: { timeoutMs?: number | undefined }): Promise<boolean> {
    if (!this.hasTelegramConfig()) return false;
    try {
      const redacted = redactProxySecrets(text, this.secrets);
      return await this.postTelegramText(redacted, options?.timeoutMs);
    } catch (error) {
      this.log({
        event: "proxy_telegram_alert_channel_failed",
        severity: "error",
        error: errorSummary(error, this.secrets),
      });
      return false;
    }
  }

  private buildTelegramChannels(): Array<{ name: string; url: string; headers: Record<string, string> }> {
    const botToken = this.config.telegramBotToken;
    if (!botToken) return [];
    const channels: Array<{ name: string; url: string; headers: Record<string, string> }> = [];
    const seen = new Set<string>();
    const add = (name: string, url: string, headers: Record<string, string>) => {
      if (seen.has(url)) return;
      seen.add(url);
      channels.push({ name, url, headers });
    };

    const active = this.activeNode ?? this.config.primaryNode;
    if (active && this.nodes[active]?.status === "healthy" && this.config.nodes[active]) {
      add(`proxy_${active}`, `${this.config.nodes[active]!.url}/tg/bot${botToken}/sendMessage`, this.proxyHeaders());
    }
    for (const id of ["b1", "b2"] as const) {
      if (id === active) continue;
      if (this.nodes[id]?.status === "healthy" && this.config.nodes[id]) {
        add(`proxy_${id}`, `${this.config.nodes[id]!.url}/tg/bot${botToken}/sendMessage`, this.proxyHeaders());
      }
    }
    if (this.config.telegramFallbackUrl) {
      add("fallback", `${this.config.telegramFallbackUrl}/bot${botToken}/sendMessage`, {});
    }
    add("direct", `${TELEGRAM_DIRECT_BASE_URL}/bot${botToken}/sendMessage`, {});
    return channels;
  }

  private formatAlertMessage(
    now: Date,
    alert: {
      kind: AlertEventKind;
      title: string;
      faultSince?: string | null;
      durationMs?: number | null;
      detail?: string;
    },
  ): string {
    const lines = [
      `[反向代理${alert.kind}] ${alert.title}`,
      `环境: ${this.config.environment}`,
      `UTC时间: ${now.toISOString()}`,
      `北京时间: ${formatShanghaiTime(now)}`,
      `模式: ${this.config.mode} | 主备: ${this.config.primaryNode ?? "none"}/${this.config.standbyNode ?? "none"} | 当前活跃: ${this.activeNode ?? "none"}`,
      `窗口切换次数: ${this.switchTimestamps.length} (阈值 > ${this.config.flapAlertThreshold})`,
    ];
    if (alert.faultSince) {
      const durationText = alert.durationMs !== null && alert.durationMs !== undefined
        ? formatDurationMs(alert.durationMs)
        : formatDurationMs(now.getTime() - Date.parse(alert.faultSince));
      lines.push(`故障起始: ${alert.faultSince} | 已持续: ${durationText}`);
    }
    if (alert.detail) {
      lines.push(`说明: ${alert.detail}`);
    }
    for (const id of ["b1", "b2"] as const) {
      if (!this.config.nodes[id]) continue;
      const state = this.nodes[id] ?? emptyInternalNodeState();
      lines.push(
        `节点 ${id.toUpperCase()}: ${statusLabel(state.status)} | 连续成功=${state.consecutive_successes} 连续失败=${state.consecutive_failures} | 延迟=${state.latency_ms ?? "—"}ms | 最近错误=${state.last_error ?? "无"}`,
      );
    }
    return redactProxySecrets(lines.join("\n"), this.secrets);
  }

  private async postTelegramText(text: string, timeoutMs?: number): Promise<boolean> {
    const chatId = this.config.telegramChatId;
    if (!chatId) return false;
    const effectiveTimeoutMs = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, this.config.heartbeatTimeoutMs)
      : this.config.heartbeatTimeoutMs;
    const channels = this.buildTelegramChannels();
    for (const channel of channels) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      try {
        const response = await this.fetchImpl(channel.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...channel.headers,
          },
          body: JSON.stringify({ chat_id: chatId, text }),
          signal: controller.signal,
        });
        if (response.status >= 200 && response.status < 300) {
          this.log({ event: "proxy_telegram_alert_sent", channel: channel.name });
          return true;
        }
        this.log({
          event: "proxy_telegram_alert_channel_failed",
          severity: "error",
          channel: channel.name,
          status: response.status,
        });
      } catch (error) {
        this.log({
          event: "proxy_telegram_alert_channel_failed",
          severity: "error",
          channel: channel.name,
          error: errorSummary(error, this.secrets),
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }

  private async flushPendingAlerts(now: Date): Promise<boolean> {
    if (this.pendingAlerts.length === 0) return true;
    const summaryLines = [
      `[待补发告警摘要] 共 ${this.pendingAlerts.length} 条`,
      `环境: ${this.config.environment} | UTC: ${now.toISOString()}`,
      ...this.pendingAlerts.map((item, idx) => `${idx + 1}. [${item.occurredAtIso}] ${item.kind}: ${item.summary}`),
    ];
    const sent = await this.postTelegramText(redactProxySecrets(summaryLines.join("\n"), this.secrets));
    if (sent) {
      this.pendingAlerts = [];
    }
    return sent;
  }

  private async sendTelegramAlert(
    now: Date,
    alert: {
      kind: AlertEventKind;
      title: string;
      faultSince?: string | null;
      durationMs?: number | null;
      detail?: string;
    },
  ): Promise<void> {
    const message = this.formatAlertMessage(now, alert);
    const severity = alert.kind === "恢复通知" ? "info" : "error";
    this.log({
      event: "proxy_alert_triggered",
      severity,
      alert_kind: alert.kind,
      title: redactProxySecrets(alert.title, this.secrets),
      active_node: this.activeNode,
    });
    if (!this.hasTelegramConfig()) return;

    if (this.pendingAlerts.length > 0) {
      await this.flushPendingAlerts(now);
    }

    const sent = await this.postTelegramText(message);
    if (!sent) {
      const record: PendingAlertRecord = {
        kind: alert.kind,
        title: redactProxySecrets(alert.title, this.secrets),
        occurredAtIso: now.toISOString(),
        summary: redactProxySecrets(
          `${alert.title} (active=${this.activeNode ?? "none"})`,
          this.secrets,
        ),
      };
      this.pendingAlerts.push(record);
      if (this.pendingAlerts.length > MAX_PENDING_ALERTS) {
        this.pendingAlerts = this.pendingAlerts.slice(-MAX_PENDING_ALERTS);
      }
      this.log({
        event: "proxy_telegram_alert_queued",
        pending_count: this.pendingAlerts.length,
      });
    }
  }
}

export function createProxyRouter(options: ProxyRouterOptions = {}): ProxyRouter {
  return new ProxyRouter(options);
}
