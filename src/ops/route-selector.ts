import { createHash } from "node:crypto";
import type { CollectorNode } from "../shared/collector-contract.js";
import { newUuid } from "../domain/ids.js";
import type { OpsStore } from "./store.js";
import { isHealthManuallyDisabled, selectRouteNode, type NodeCandidate, type NodeHealth, type RouteSelectionInput } from "./route.js";
import { OPS_CONFIG_DEFAULTS, type OpsConfig } from "./config-defaults.js";

export interface OpsConfigSnapshot {
  readonly version: number;
  readonly body: Readonly<OpsConfig>;
  readonly loadedAtMs: number;
  readonly digest: string;
}

export function validateOpsConfigBody(raw: unknown): Readonly<OpsConfig> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("ops_config body must be a plain object");
  }
  const input = raw as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...OPS_CONFIG_DEFAULTS };
  for (const [key, defVal] of Object.entries(OPS_CONFIG_DEFAULTS)) {
    if (!(key in input) || input[key] === undefined) continue;
    const val = input[key];
    if (typeof defVal === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(`ops_config.${key} must be a finite number`);
      }
      merged[key] = val;
    } else if (typeof defVal === "boolean") {
      if (typeof val !== "boolean") {
        throw new Error(`ops_config.${key} must be a boolean`);
      }
      merged[key] = val;
    } else if (typeof defVal === "string") {
      if (typeof val !== "string" || val.trim().length === 0) {
        throw new Error(`ops_config.${key} must be a non-empty string`);
      }
      merged[key] = val;
    } else if (Array.isArray(defVal)) {
      if (!Array.isArray(val)) {
        throw new Error(`ops_config.${key} must be an array`);
      }
      merged[key] = Object.freeze([...val]);
    } else {
      merged[key] = val;
    }
  }
  const cfg = merged as unknown as OpsConfig;
  const positiveBounded = (name: string, value: number, min: number, max: number) => {
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`ops_config.${name} out of range [${min}, ${max}]: ${value}`);
    }
  };
  positiveBounded("attempt_timeout_s", cfg.attempt_timeout_s, 1, 120);
  positiveBounded("task_timeout_s", cfg.task_timeout_s, 1, 120);
  positiveBounded("wiki_attempt_timeout_s", cfg.wiki_attempt_timeout_s, 1, 120);
  positiveBounded("wiki_task_timeout_s", cfg.wiki_task_timeout_s, 1, 120);
  positiveBounded("connect_timeout_s", cfg.connect_timeout_s, 0.05, 30);
  positiveBounded("probe_timeout_s", cfg.probe_timeout_s, 0.1, 60);
  positiveBounded("probe_interval_s", cfg.probe_interval_s, 1, 3600);
  positiveBounded("stable_recovery_s", cfg.stable_recovery_s, 1, 86_400);
  positiveBounded("freshness_t2_s", cfg.freshness_t2_s, 1, 86_400);
  positiveBounded("freshness_t3_s", cfg.freshness_t3_s, 1, 86_400);
  if (!Number.isInteger(cfg.probe_failures) || cfg.probe_failures < 1 || cfg.probe_failures > 100) {
    throw new Error(`ops_config.probe_failures invalid: ${cfg.probe_failures}`);
  }
  if (!Number.isInteger(cfg.concurrency) || cfg.concurrency < 1 || cfg.concurrency > 100) {
    throw new Error(`ops_config.concurrency invalid: ${cfg.concurrency}`);
  }
  if (cfg.task_timeout_s < cfg.attempt_timeout_s) {
    throw new Error("ops_config.task_timeout_s must be >= attempt_timeout_s");
  }
  if (cfg.wiki_task_timeout_s < cfg.wiki_attempt_timeout_s) {
    throw new Error("ops_config.wiki_task_timeout_s must be >= wiki_attempt_timeout_s");
  }
  if (cfg.connect_timeout_s > cfg.attempt_timeout_s) {
    throw new Error("ops_config.connect_timeout_s must be <= attempt_timeout_s");
  }
  return Object.freeze({ ...cfg });
}

function configSnapshotDigest(version: number, body: Readonly<OpsConfig>): string {
  return createHash("sha256").update(JSON.stringify({ version, body })).digest("hex").slice(0, 16);
}

export class OpsConfigSnapshotManager {
  private snapshot: OpsConfigSnapshot;
  private lastRefreshedAtMs = 0;
  private refreshing: Promise<OpsConfigSnapshot> | null = null;
  private readonly loadLatestConfig: () => Promise<{ version: number; body: unknown }>;
  private readonly refreshIntervalMs: number;
  private readonly now: () => Date;
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;

  constructor(options: {
    loadLatestConfig: () => Promise<{ version: number; body: unknown }>;
    initialConfig?: OpsConfigSnapshot;
    refreshIntervalMs?: number;
    now?: () => Date;
    log?: (entry: Record<string, unknown>) => void;
  }) {
    this.loadLatestConfig = options.loadLatestConfig;
    this.refreshIntervalMs = Math.max(1, Math.min(15_000, options.refreshIntervalMs ?? 15_000));
    this.now = options.now ?? (() => new Date());
    this.log = options.log;
    if (options.initialConfig !== undefined) {
      this.snapshot = options.initialConfig;
      this.lastRefreshedAtMs = options.initialConfig.loadedAtMs;
    } else {
      const body = Object.freeze({ ...OPS_CONFIG_DEFAULTS });
      this.snapshot = Object.freeze({
        version: 0,
        body,
        loadedAtMs: 0,
        digest: configSnapshotDigest(0, body),
      });
    }
  }

  /** 只返回已成功校验并安装的快照；绝不返回未安装或未校验的原始库记录。 */
  current(): OpsConfigSnapshot {
    return this.snapshot;
  }

  async refresh(force = false): Promise<OpsConfigSnapshot> {
    const nowMs = this.now().getTime();
    if (!force && this.lastRefreshedAtMs > 0 && nowMs - this.lastRefreshedAtMs < this.refreshIntervalMs) {
      return this.snapshot;
    }
    if (this.refreshing !== null) return this.refreshing;
    let run!: Promise<OpsConfigSnapshot>;
    run = (async (): Promise<OpsConfigSnapshot> => {
      try {
        const row = await this.loadLatestConfig();
        if (typeof row.version !== "number" || !Number.isInteger(row.version) || row.version < 0) {
          throw new Error(`ops_config.version invalid: ${String(row.version)}`);
        }
        const body = validateOpsConfigBody(row.body);
        const loadedAtMs = this.now().getTime();
        const next: OpsConfigSnapshot = Object.freeze({
          version: row.version,
          body,
          loadedAtMs,
          digest: configSnapshotDigest(row.version, body),
        });
        this.snapshot = next;
        this.lastRefreshedAtMs = loadedAtMs;
        return next;
      } catch (error) {
        this.lastRefreshedAtMs = this.now().getTime();
        this.log?.({
          level: "error",
          event: "ops_config_snapshot_refresh_failed",
          diag_code: "DIAG_OPS_CONFIG_LOAD_FAILED",
          retained_version: this.snapshot.version,
          message: error instanceof Error ? error.message : String(error),
        });
        return this.snapshot;
      } finally {
        if (this.refreshing === run) this.refreshing = null;
      }
    })();
    this.refreshing = run;
    return run;
  }
}

export interface RouteSelectionResult {
  node: CollectorNode;
  allowed_key_refs: string[] | null;
  route_epoch: number;
  config_version: number;
  token: string;
  trial_id: string | null;
}

export interface RouteDispatchSink {
  trialId: string | null;
  token?: string | null;
  allowedKeyRefs?: string[] | null;
  routeEpoch?: number | null;
  configVersion?: number | null;
}

function selectionTiming(provider: string | undefined, remainingMs: number | undefined): { remainingMs?: number; provider?: string } {
  const timing: { remainingMs?: number; provider?: string } = {};
  if (remainingMs !== undefined) timing.remainingMs = remainingMs;
  if (provider !== undefined) timing.provider = provider;
  return timing;
}

function trialNodeClaimable(node: NodeCandidate, now: Date, drillActive: boolean): boolean {
  if (drillActive) return false;
  if (node.disabled === true || isHealthManuallyDisabled(node.health, now) || node.config_ok === false || node.capability_ok === false) return false;
  if (node.cooldown_until instanceof Date && now < node.cooldown_until) return false;
  if (node.health.blocked_until instanceof Date && now < node.health.blocked_until) return false;
  return true;
}

function slowNodeClaimable(node: NodeCandidate, now: Date): boolean {
  if (node.health.slow_mode !== true || node.health.slow_trial_ok !== true) return false;
  if (node.disabled === true || isHealthManuallyDisabled(node.health, now) || node.config_ok === false || node.capability_ok === false || node.quota_ok === false) return false;
  if (node.cooldown_until instanceof Date && now < node.cooldown_until) return false;
  if (node.health.blocked_until instanceof Date && now < node.health.blocked_until) return false;
  return node.health.state === "healthy" || node.health.state === "suspect";
}

function isOrdinaryJob(job: string | undefined): boolean {
  return job !== undefined && job !== "live" && job !== "verify";
}

interface ProbeCacheEntry {
  expiresAt: number;
  ok: boolean;
}

type DispatchEntry =
  | { kind: "normal"; node: CollectorNode }
  | { kind: "slow"; node: CollectorNode; owner: string }
  | { kind: "trial"; node: CollectorNode; trialId: string; owner: string; emergency: boolean }
  | { kind: "c_validation"; node: CollectorNode; provider: string; validationToken: string | null };

/**
 * 国内业务进程选路器：优先读取 ops 路由/健康；ops 心跳失联 45 秒时，
 * 按节点+epoch+配置版本合并并发做本地 15 秒缓存探测，不写全局路由/健康。
 */
export class LocalRouteSelector {
  private readonly cache = new Map<string, ProbeCacheEntry>();
  private readonly inflight = new Map<string, { generation: number; promise: Promise<boolean> }>();
  private generation = 0;
  private lastOpsAlive = false;
  private lastRouteKey = "";
  private readonly now: () => Date;
  private readonly fetchImpl: typeof fetch;
  private readonly leaseOwner = newUuid();
  private readonly configManager: OpsConfigSnapshotManager;
  private readonly keyRefsByProvider: Readonly<Record<string, readonly string[]>>;
  private readonly log: ((entry: Record<string, unknown>) => void) | undefined;
  private readonly dispatchByToken = new Map<string, DispatchEntry>();
  private readonly trialTokenByTrialId = new Map<string, string>();
  private readonly slowTokenByOwner = new Map<string, string>();

  constructor(
    private readonly store: OpsStore,
    private readonly env: Record<string, string | undefined>,
    options: {
      now?: () => Date;
      fetchImpl?: typeof fetch;
      configManager?: OpsConfigSnapshotManager;
      keyRefsByProvider?: Readonly<Record<string, readonly string[]>>;
      log?: (entry: Record<string, unknown>) => void;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log;
    this.keyRefsByProvider = options.keyRefsByProvider ?? {};
    this.configManager = options.configManager ?? new OpsConfigSnapshotManager({
      loadLatestConfig: () => typeof this.store.getLatestRawConfig === "function"
        ? this.store.getLatestRawConfig()
        : this.store.getLatestConfig(),
      refreshIntervalMs: 15_000,
      now: this.now,
      ...(this.log === undefined ? {} : { log: this.log }),
    });
  }

  installedConfigSnapshot(): OpsConfigSnapshot {
    return this.configManager.current();
  }

  private async configSnapshot(force = false): Promise<OpsConfigSnapshot> {
    return this.configManager.refresh(force);
  }

  private knownKeyRefs(provider: string): string[] {
    const explicit = this.keyRefsByProvider[provider];
    if (explicit !== undefined && explicit.length > 0) return [...explicit];
    const envName = `FOOTBALL_PROVIDER_KEY_REFS_${provider.toUpperCase()}`;
    const raw = this.env[envName];
    if (!raw) return [];
    return raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  }

  private registerDispatch(entry: DispatchEntry, dispatch?: RouteDispatchSink): string {
    const token = newUuid();
    this.dispatchByToken.set(token, entry);
    if (entry.kind === "trial") {
      this.trialTokenByTrialId.set(entry.trialId, token);
      if (dispatch !== undefined) {
        dispatch.trialId = entry.trialId;
        dispatch.token = token;
      }
    } else if (entry.kind === "slow") {
      this.slowTokenByOwner.set(entry.owner, token);
      if (dispatch !== undefined) {
        if (dispatch.trialId === null) dispatch.trialId = entry.owner;
        dispatch.token = token;
      }
    } else if (entry.kind === "c_validation") {
      if (dispatch !== undefined) {
        if (dispatch.trialId === null) dispatch.trialId = token;
        dispatch.token = token;
      }
    } else if (dispatch !== undefined) {
      dispatch.token = token;
    }
    return token;
  }

  private endpoint(node: CollectorNode): { baseUrl: string; token: string } {
    if (node === "B") {
      return {
        baseUrl: (this.env.COLLECTOR_B_URL ?? "").replace(/\/$/, ""),
        token: this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "",
      };
    }
    return {
      baseUrl: (this.env.COLLECTOR_C_URL ?? "").replace(/\/$/, ""),
      token: this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "",
    };
  }

  private async probeWithCache(node: CollectorNode, routeEpoch: number, configVersion: number, config: OpsConfig): Promise<boolean> {
    const nowMs = this.now().getTime();
    const key = `${node}|${routeEpoch}|${configVersion}`;
    const generation = this.generation;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAt > nowMs) return cached.ok;
    const pending = this.inflight.get(key);
    if (pending !== undefined && pending.generation === generation) return pending.promise;
    const promise = (async () => {
      const { baseUrl, token } = this.endpoint(node);
      if (!baseUrl || !token) return false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.probe_timeout_s * 1000);
      if (typeof timer.unref === "function") timer.unref();
      try {
        const response = await this.fetchImpl(`${baseUrl}/readyz`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: controller.signal,
          redirect: "error",
        });
        if (!response.ok) return false;
        const body = await response.json() as { node?: string; protocol?: number; ready?: boolean };
        return body.ready === true && body.node === node && body.protocol === 1;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    })();
    this.inflight.set(key, { generation, promise });
    try {
      const ok = await promise;
      if (generation === this.generation) {
        this.cache.set(key, { expiresAt: this.now().getTime() + 15_000, ok });
      }
      return ok;
    } finally {
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    }
  }

  private async maybeClaimCValidation(
    provider: string | undefined,
    job: string | undefined,
    route: { active_node: CollectorNode; drill_state: { until: string } | null },
    nodes: NodeCandidate[],
    now: Date,
    excludeNodes: Set<CollectorNode>,
    dispatch?: RouteDispatchSink,
  ): Promise<{ node: CollectorNode; token: string } | null> {
    if (provider === undefined || provider === "fd") return null;
    if (job !== "live" && job !== "fixtures" && job !== "verify") return null;
    if (route.active_node !== "B") return null;
    if (route.drill_state !== null && now.getTime() < new Date(route.drill_state.until).getTime()) return null;
    if (excludeNodes.has("C")) return null;
    const c = nodes.find((item) => item.node === "C");
    if (c === undefined || c.health.state !== "healthy" || c.disabled === true || isHealthManuallyDisabled(c.health, now) || c.config_ok === false || c.capability_ok === false) return null;
    if (c.health.blocked_until !== null && now < c.health.blocked_until) return null;
    if (typeof this.store.claimCValidation !== "function") return null;
    const claimed = await this.store.claimCValidation(provider, now, new Date(now.getTime() - 86_400_000)) as unknown;
    if (claimed === false || claimed === null || claimed === undefined || claimed === "") return null;
    const validationToken = typeof claimed === "string" ? claimed : null;
    const token = this.registerDispatch({ kind: "c_validation", node: "C", provider, validationToken }, dispatch);
    return { node: "C", token };
  }

  async selectNode(
    provider?: string,
    job?: string,
    options?: { excludeNodes?: CollectorNode[]; taskRemainingMs?: number; dispatch?: RouteDispatchSink } | CollectorNode[],
  ): Promise<CollectorNode | null> {
    const selected = await this.selectRoute(provider, job, options);
    return selected?.node ?? null;
  }

  async selectRoute(
    provider?: string,
    job?: string,
    options?: { excludeNodes?: CollectorNode[]; taskRemainingMs?: number; dispatch?: RouteDispatchSink; forceConfigRefresh?: boolean } | CollectorNode[],
  ): Promise<RouteSelectionResult | null> {
    const excludeNodes = new Set<CollectorNode>(
      Array.isArray(options) ? options : options?.excludeNodes ?? [],
    );
    const taskRemainingMs = Array.isArray(options) ? undefined : options?.taskRemainingMs;
    const dispatch = Array.isArray(options) ? undefined : options?.dispatch;
    const forceConfigRefresh = !Array.isArray(options) && options?.forceConfigRefresh === true;
    const now = this.now();
    const route = await this.store.getRoute();
    const snapshot = await this.configSnapshot(forceConfigRefresh);
    const config = snapshot.body;
    const allHealth = await this.store.listHealthAll();
    const bindings = typeof this.store.getKeyBindings === "function"
      ? await this.store.getKeyBindings().catch((error) => {
          this.log?.({
            level: "warn",
            event: "ops_key_bindings_load_failed",
            message: error instanceof Error ? error.message : String(error),
          });
          return [] as Array<{ key_ref: string; active: boolean; expected_fingerprint?: string | null }>;
        })
      : [];
    const healthRows = allHealth.filter((item) => (item as NodeHealth & { scope?: string }).scope === undefined || (item as NodeHealth & { scope?: string }).scope === "node");
    const processes = await this.store.listLatestProcesses();
    const ops = processes.find((item) => item.node === "A" && item.role === "ops");
    const opsAlive = ops !== undefined && now.getTime() - ops.heartbeat_at.getTime() < 45_000;
    const routeLeaseAlive = route.lease_until !== null && route.lease_until.getTime() > now.getTime();
    const routeKey = `${route.epoch}|${snapshot.version}|${route.config_version}`;
    if (opsAlive !== this.lastOpsAlive || routeKey !== this.lastRouteKey) {
      this.cache.clear();
      this.inflight.clear();
      this.generation += 1;
      this.lastOpsAlive = opsAlive;
      this.lastRouteKey = routeKey;
    }

    const isItemDisabledOrBlocked = (item: NodeHealth): boolean => {
      if (item.state === "config_mismatch" || item.state === "isolated") return true;
      if (isHealthManuallyDisabled(item, now)) return true;
      if (item.state === "cooldown") return item.blocked_until === null || now < item.blocked_until;
      if (item.blocked_until !== null && now < item.blocked_until) return true;
      return false;
    };

    const configuredKeys = provider === undefined ? [] : this.knownKeyRefs(provider);
    const matchesProvider = (ref: string): boolean => provider !== undefined && (
      ref.startsWith(`${provider}#`)
      || ref.startsWith(`${provider}-`)
      || ref.startsWith(`${provider}:`)
      || configuredKeys.includes(ref)
    );
    const rawProviderBindings = provider === undefined
      ? []
      : bindings.filter((item) => matchesProvider(item.key_ref));
    const providerBindingsByRef = new Map<string, { key_ref: string; active: boolean; revision?: number }>();
    for (const item of rawProviderBindings as Array<{ key_ref: string; active: boolean; revision?: number }>) {
      const prev = providerBindingsByRef.get(item.key_ref);
      const rev = typeof item.revision === "number" ? item.revision : 0;
      const prevRev = prev && typeof prev.revision === "number" ? prev.revision : 0;
      if (
        prev === undefined
        || (item.active && !prev.active)
        || (item.active === prev.active && rev >= prevRev)
      ) {
        providerBindingsByRef.set(item.key_ref, item);
      }
    }
    const providerBindings = [...providerBindingsByRef.values()];
    const allKeyItems = provider === undefined
      ? []
      : allHealth.filter((item) => {
          const scope = (item as NodeHealth & { scope?: string }).scope ?? "";
          return scope.startsWith("key:") && matchesProvider(scope.slice("key:".length));
        });

    const eligibleKeysForNode = (node: CollectorNode): string[] | null => {
      if (provider === undefined || provider === "wikidata") return null;
      const nodeKeyItems = allKeyItems.filter((item) => item.node === node);
      const blockedOnNode = new Set(
        nodeKeyItems
          .filter(isItemDisabledOrBlocked)
          .map((item) => ((item as NodeHealth & { scope?: string }).scope ?? "").slice("key:".length)),
      );
      if (providerBindings.length > 0) {
        const activeRefs = providerBindings.filter((b) => b.active).map((b) => b.key_ref);
        return activeRefs.filter((ref) => !blockedOnNode.has(ref));
      }
      if (allKeyItems.length > 0) {
        if (nodeKeyItems.length > 0 && nodeKeyItems.every(isItemDisabledOrBlocked) && configuredKeys.length === 0) {
          return [];
        }
        const universe = [...new Set([
          ...allKeyItems.map((item) => ((item as NodeHealth & { scope?: string }).scope ?? "").slice("key:".length)),
          ...configuredKeys,
        ])];
        return universe.filter((ref) => !blockedOnNode.has(ref));
      }
      if (configuredKeys.length > 0) {
        return [...configuredKeys];
      }
      return null;
    };

    const sourceBlocked = (node: "B" | "C"): boolean => {
      if (provider === undefined) return false;
      const sourceItems = allHealth.filter((item) => {
        const scope = (item as NodeHealth & { scope?: string }).scope ?? "";
        if (item.node !== node) return false;
        return scope === provider || scope === `source:${provider}`;
      });
      for (const item of sourceItems) {
        if (item.state === "healthy") continue;
        if (isItemDisabledOrBlocked(item)) return true;
      }
      const allowedKeys = eligibleKeysForNode(node);
      if (allowedKeys !== null && allowedKeys.length === 0) {
        return true;
      }
      return false;
    };

    const buildResult = (chosen: { node: CollectorNode; token: string } | null): RouteSelectionResult | null => {
      if (chosen === null) return null;
      const allowedKeyRefs = eligibleKeysForNode(chosen.node);
      const entry = this.dispatchByToken.get(chosen.token);
      const trialId = entry?.kind === "trial" ? entry.trialId : dispatch?.trialId ?? null;
      if (dispatch !== undefined) {
        dispatch.allowedKeyRefs = allowedKeyRefs;
        dispatch.routeEpoch = route.epoch;
        dispatch.configVersion = snapshot.version;
      }
      return {
        node: chosen.node,
        allowed_key_refs: allowedKeyRefs,
        route_epoch: route.epoch,
        config_version: snapshot.version,
        token: chosen.token,
        trial_id: trialId,
      };
    };

    const hasConfiguredEndpoints = Boolean(
      this.env.COLLECTOR_B_URL?.trim() || this.env.COLLECTOR_C_URL?.trim(),
    );
    const isNodeConfigured = (node: CollectorNode): boolean => {
      if (!hasConfiguredEndpoints) return true;
      const endpoint = this.endpoint(node);
      return endpoint.baseUrl.length > 0 && endpoint.token.length > 0;
    };
    const candidateNodeNames = (["B", "C"] as const).filter(
      (node) => !excludeNodes.has(node) && isNodeConfigured(node),
    );

    if (opsAlive && routeLeaseAlive) {
      const nodes: NodeCandidate[] = candidateNodeNames.map((node) => {
        const health = healthRows.find((item) => item.node === node) ?? {
          node,
          state: "unknown" as const,
          failure_count: 0,
          healthy_since: null,
          blocked_until: null,
          trial_id: null,
          last_success: null,
          observed_at: null,
        };
        return {
          node,
          health,
          disabled: isHealthManuallyDisabled(health, now),
          config_ok: health.state !== "config_mismatch",
          capability_ok: !sourceBlocked(node),
        };
      });
      const cValidation = isNodeConfigured("C")
        ? await this.maybeClaimCValidation(provider, job, route, nodes, now, excludeNodes, dispatch)
        : null;
      if (cValidation !== null) return buildResult(cValidation);
      const chosen = await this.takeSelection(
        route,
        nodes,
        now,
        job,
        nodes.some((item) => !isHealthManuallyDisabled(item.health, now) && item.health.state === "isolated" && item.health.trial_id !== null),
        selectionTiming(provider, taskRemainingMs),
        config,
        dispatch,
      );
      return buildResult(chosen);
    }

    // ops 或路由租约失联：本地并行探测 + 15 秒缓存；禁止领取试用与 C 验证，不写全局状态。
    const probed = await Promise.all(candidateNodeNames.map(async (node) => {
      const stored = healthRows.find((item) => item.node === node);
      if (stored !== undefined && isHealthManuallyDisabled(stored, now)) {
        return { node, stored, ok: false };
      }
      if (stored?.state === "isolated" || stored?.state === "config_mismatch"
        || (stored?.blocked_until && now < stored.blocked_until)) {
        return { node, stored, ok: false };
      }
      return { node, stored, ok: await this.probeWithCache(node, route.epoch, snapshot.version, config) };
    }));
    const nodes: NodeCandidate[] = probed.map(({ node, stored, ok }) => {
      const manuallyDisabled = stored !== undefined && isHealthManuallyDisabled(stored, now);
      const health: NodeHealth = {
        node,
        state: manuallyDisabled ? "disabled" : ok ? "healthy" : "suspect",
        manual_state: stored?.manual_state ?? null,
        manual_blocked_until: stored?.manual_blocked_until ?? null,
        failure_count: ok ? 0 : 1,
        healthy_since: ok && !manuallyDisabled ? now : null,
        consecutive_successes: ok && !manuallyDisabled ? 1 : 0,
        blocked_until: stored?.blocked_until ?? null,
        trial_id: null,
        last_success: ok ? now : stored?.last_success ?? null,
        observed_at: now,
      };
      return {
        node,
        health,
        disabled: manuallyDisabled,
        config_ok: stored?.state !== "config_mismatch",
        capability_ok: !sourceBlocked(node),
      };
    });
    const chosen = await this.takeSelection(
      route,
      nodes,
      now,
      job,
      false,
      selectionTiming(provider, taskRemainingMs),
      config,
      dispatch,
    );
    return buildResult(chosen);
  }

  /** 同一时刻每个 slow 节点、每个 trial_id 通过 PG 租约只放行一个任务。 */
  private async takeSelection(
    route: RouteSelectionInput["route"],
    nodes: NodeCandidate[],
    now: Date,
    job: string | undefined,
    allowTrial: boolean,
    timing: { remainingMs?: number; provider?: string },
    config: Readonly<OpsConfig>,
    dispatch?: RouteDispatchSink,
  ): Promise<{ node: CollectorNode; token: string } | null> {
    const jobArg = job === undefined ? {} : { job: job as "live" | "verify" | "fixtures" | "teams" | "champion" | "search" };
    const isWiki = timing.provider === "wikidata";
    const taskTimeoutMs = Math.round((isWiki ? config.wiki_task_timeout_s : config.task_timeout_s) * 1000);
    const reassignFloor = Math.round((isWiki ? config.wiki_attempt_timeout_s : config.attempt_timeout_s) * 1000);
    const remainingMs = timing.remainingMs ?? taskTimeoutMs;
    let prepared = nodes.map((node) => ({ ...node }));
    if (timing.remainingMs !== undefined && timing.remainingMs < reassignFloor) return null;
    const drillActive = route.drill_state !== null && now.getTime() < new Date(route.drill_state.until).getTime();
    if (allowTrial) {
      const trialNode = prepared.find((item) => item.health.state === "isolated" && item.health.trial_id !== null);
      const trialId = trialNode?.health.trial_id;
      if (trialNode !== undefined && trialId !== null && trialId !== undefined && trialNodeClaimable(trialNode, now, drillActive)) {
        const heldToken = this.trialTokenByTrialId.get(trialId);
        const heldEntry = heldToken === undefined ? undefined : this.dispatchByToken.get(heldToken);
        const held = heldEntry?.kind === "trial" ? heldEntry : undefined;
        const leaseUntil = trialNode.health.trial_lease_until;
        if (
          held !== undefined
          && held.node === trialNode.node
          && leaseUntil instanceof Date
          && leaseUntil.getTime() > now.getTime()
          && leaseUntil.getTime() - now.getTime() < 15_000
          && typeof this.store.acquireTrialLease === "function"
        ) {
          const extended = new Date(now.getTime() + Math.max(45_000, remainingMs + 5_000));
          await this.store.acquireTrialLease(trialNode.node, trialId, held.owner, extended, now);
        }
        if (held === undefined) {
          const trialOwner = newUuid();
          const trialUntil = new Date(now.getTime() + Math.max(45_000, remainingMs + 5_000));
          const acquired = typeof this.store.acquireTrialLease === "function"
            ? await this.store.acquireTrialLease(trialNode.node, trialId, trialOwner, trialUntil, now)
            : !this.trialTokenByTrialId.has(trialId);
          if (acquired) {
            const otherAvailable = nodes.some((item) => item.node !== trialNode.node && item.health.state === "healthy");
            const token = this.registerDispatch({
              kind: "trial",
              node: trialNode.node,
              trialId,
              owner: trialOwner,
              emergency: !otherAvailable,
            }, dispatch);
            return { node: trialNode.node, token };
          }
          prepared = prepared.map((item) =>
            item.node === trialNode.node ? { ...item, health: { ...item.health, trial_id: null, state: "suspect" as const } } : item);
        }
      }
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const selection = selectRouteNode({ route, nodes: prepared, now, allow_trial: false, ...jobArg });
      let chosen = selection.node === null
        ? undefined
        : prepared.find((item) => item.node === selection.node);
      if (chosen === undefined && isOrdinaryJob(job)) {
        chosen = prepared.find((item) => item.node === "B" && slowNodeClaimable(item, now))
          ?? prepared.find((item) => slowNodeClaimable(item, now));
      }
      if (chosen === undefined) return null;
      const target = chosen;
      const slowTask = slowNodeClaimable(target, now)
        && (selection.node === target.node || (selection.node === null && isOrdinaryJob(job)));
      if (slowTask) {
        if (remainingMs < reassignFloor) {
          prepared = prepared.map((item) =>
            item.node === target.node
              ? { ...item, health: { ...item.health, slow_trial_ok: false } }
              : item);
          continue;
        }
        const slowToken = await this.acquireSlowLease(target, now, remainingMs, taskTimeoutMs, dispatch);
        if (slowToken === null) {
          prepared = prepared.map((item) =>
            item.node === target.node
              ? { ...item, health: { ...item.health, slow_trial_ok: false } }
              : item);
          continue;
        }
        return { node: target.node, token: slowToken };
      }
      const token = this.registerDispatch({ kind: "normal", node: target.node }, dispatch);
      return { node: target.node, token };
    }
    return null;
  }

  /** 慢速租约时长与试用租约分开计算，跨进程只放行一个任务。 */
  private async acquireSlowLease(
    chosen: NodeCandidate,
    now: Date,
    remainingMs: number,
    taskTimeoutMs: number,
    dispatch?: RouteDispatchSink,
  ): Promise<string | null> {
    for (const active of this.dispatchByToken.values()) {
      if (active.kind === "slow" && active.node === chosen.node) return null;
    }
    const slowUntil = new Date(now.getTime() + Math.min(remainingMs, Math.max(taskTimeoutMs, 25_000)));
    const slowOwner = `${this.leaseOwner}:${now.getTime()}:${chosen.node}:slow:${newUuid().slice(0, 8)}`;
    const token = this.registerDispatch({ kind: "slow", node: chosen.node, owner: slowOwner }, dispatch);
    const acquired = typeof this.store.acquireSlowLease === "function"
      ? await this.store.acquireSlowLease(chosen.node, slowOwner, slowUntil, now)
      : true;
    if (!acquired) {
      this.dispatchByToken.delete(token);
      if (this.slowTokenByOwner.get(slowOwner) === token) this.slowTokenByOwner.delete(slowOwner);
      if (dispatch !== undefined) {
        if (dispatch.trialId === slowOwner) dispatch.trialId = null;
        if (dispatch.token === token) dispatch.token = null;
      }
      return null;
    }
    return token;
  }

  async releaseDispatch(
    node: CollectorNode,
    outcome: "success" | "failure" | "not_executed" | boolean = "success",
    tokenOrTrialId?: string | null,
  ): Promise<void> {
    if (tokenOrTrialId === null || tokenOrTrialId === undefined) return;
    const token = this.dispatchByToken.has(tokenOrTrialId)
      ? tokenOrTrialId
      : (this.trialTokenByTrialId.get(tokenOrTrialId) ?? this.slowTokenByOwner.get(tokenOrTrialId));
    if (token === undefined) return;
    const entry = this.dispatchByToken.get(token);
    if (entry === undefined || entry.node !== node) return;
    this.dispatchByToken.delete(token);
    if (entry.kind === "trial" && this.trialTokenByTrialId.get(entry.trialId) === token) {
      this.trialTokenByTrialId.delete(entry.trialId);
    }
    if (entry.kind === "slow" && this.slowTokenByOwner.get(entry.owner) === token) {
      this.slowTokenByOwner.delete(entry.owner);
    }

    const now = this.now();
    const result: "success" | "failure" | "not_executed" =
      outcome === true ? "success" : outcome === false ? "failure" : outcome;
    if (entry.kind === "slow") {
      if (result === "failure" && typeof this.store.clearSlowProgress === "function") {
        await this.store.clearSlowProgress(node, entry.owner, now);
      }
      if (result === "success" && typeof this.store.markSlowTaskVerified === "function") {
        await this.store.markSlowTaskVerified(node, entry.owner, now);
      }
      if (typeof this.store.releaseSlowLease === "function") {
        await this.store.releaseSlowLease(node, entry.owner);
      }
      return;
    }
    if (entry.kind === "trial") {
      if (result === "not_executed") {
        // 未派发/缓存命中：只释放槽位，不改健康状态与计数，绝不落到 settleTrial(..., false)。
        if (typeof this.store.releaseTrial === "function") {
          await this.store.releaseTrial(node, entry.trialId, entry.owner, now);
        }
        return;
      }
      if (typeof this.store.settleTrial === "function") {
        await this.store.settleTrial(node, entry.trialId, entry.owner, result === "success", entry.emergency, now);
      } else {
        await this.store.clearTrial(node, entry.trialId);
      }
      return;
    }
    if (entry.kind === "c_validation") {
      if (result === "success") {
        if (typeof this.store.markCValidationSuccess === "function") {
          await this.store.markCValidationSuccess(entry.provider, now, entry.validationToken);
        }
      } else if (entry.validationToken !== null && typeof this.store.releaseCValidation === "function") {
        await this.store.releaseCValidation(entry.provider, entry.validationToken, now);
      }
    }
  }
}
