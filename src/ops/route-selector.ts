import type { CollectorNode } from "../shared/collector-contract.js";
import { ProviderBudgetDeferredError } from "../provider/budget.js";
import type { OpsStore } from "./store.js";
import { selectRouteNode, type NodeCandidate, type NodeHealth, type RouteSelectionInput } from "./route.js";
import type { OpsConfig } from "./config-defaults.js";

interface ProbeCacheEntry {
  expiresAt: number;
  ok: boolean;
}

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
  private lastConfig: { at: number; value: OpsConfig } | null = null;
  private readonly slowInFlight = new Set<CollectorNode>();
  private readonly trialInFlight = new Map<string, CollectorNode>();

  constructor(
    private readonly store: OpsStore,
    private readonly env: Record<string, string | undefined>,
    options: { now?: () => Date; fetchImpl?: typeof fetch } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async config(): Promise<OpsConfig> {
    const nowMs = this.now().getTime();
    if (this.lastConfig !== null && nowMs - this.lastConfig.at < 15_000) return this.lastConfig.value;
    const row = await this.store.getLatestConfig();
    this.lastConfig = { at: nowMs, value: row.body };
    return row.body;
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

  async selectNode(provider?: string, job?: string): Promise<CollectorNode> {
    const now = this.now();
    const route = await this.store.getRoute();
    const config = await this.config();
    const allHealth = await this.store.listHealthAll();
    const healthRows = allHealth.filter((item) => (item as NodeHealth & { scope?: string }).scope === undefined || (item as NodeHealth & { scope?: string }).scope === "node");
    const processes = await this.store.listProcesses();
    const ops = processes.find((item) => item.node === "A" && item.role === "ops");
    const opsAlive = ops !== undefined && now.getTime() - ops.heartbeat_at.getTime() < 45_000;
    const routeLeaseAlive = route.lease_until !== null && route.lease_until.getTime() > now.getTime();
    const routeKey = `${route.epoch}|${route.config_version}`;
    if (opsAlive !== this.lastOpsAlive || routeKey !== this.lastRouteKey) {
      this.cache.clear();
      this.inflight.clear();
      this.generation += 1;
      this.lastOpsAlive = opsAlive;
      this.lastRouteKey = routeKey;
    }
    const sourceBlocked = (node: "B" | "C"): boolean => {
      if (provider === undefined) return false;
      return allHealth.some((item) => {
        const scope = (item as NodeHealth & { scope?: string }).scope ?? "";
        if (item.node !== node) return false;
        if (scope !== provider && scope !== `source:${provider}` && !scope.startsWith(`key:${provider}#`)) return false;
        if (item.state === "healthy") return false;
        if (item.state === "cooldown") return item.blocked_until === null || now < item.blocked_until;
        if (item.blocked_until !== null && now < item.blocked_until) return true;
        return item.state === "disabled" || item.state === "isolated" || item.state === "config_mismatch";
      });
    };

    if (opsAlive && routeLeaseAlive) {
      const nodes: NodeCandidate[] = (["B", "C"] as const).map((node) => {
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
          disabled: health.state === "disabled" && (health.blocked_until === null || now < health.blocked_until),
          config_ok: health.state !== "config_mismatch",
          capability_ok: !sourceBlocked(node),
        };
      });
      const chosen = this.takeSelection(
        route,
        nodes,
        now,
        job,
        nodes.some((item) => item.health.state === "isolated" && item.health.trial_id !== null),
      );
      if (chosen !== null) return chosen;
      throw new ProviderBudgetDeferredError("collector_unavailable", new Date(now.getTime() + 15_000));
    }

    // ops 失联：本地并行探测 + 15 秒缓存；不写 ops_health/ops_route。
    const probed = await Promise.all((["B", "C"] as const).map(async (node) => {
      const stored = healthRows.find((item) => item.node === node);
      if (stored?.state === "disabled" && (stored.blocked_until === null || now < stored.blocked_until)) {
        return { node, stored, ok: false };
      }
      if (stored?.state === "isolated" || stored?.state === "config_mismatch"
        || (stored?.blocked_until && now < stored.blocked_until)) {
        return { node, stored, ok: false };
      }
      return { node, stored, ok: await this.probeWithCache(node, route.epoch, route.config_version, config) };
    }));
    const nodes: NodeCandidate[] = probed.map(({ node, stored, ok }) => {
      const health: NodeHealth = {
        node,
        state: ok ? "healthy" : "suspect",
        failure_count: ok ? 0 : 1,
        healthy_since: ok ? now : null,
        consecutive_successes: ok ? 1 : 0,
        blocked_until: stored?.blocked_until ?? null,
        trial_id: stored?.trial_id ?? null,
        last_success: ok ? now : stored?.last_success ?? null,
        observed_at: now,
      };
      return {
        node,
        health,
        disabled: stored?.state === "disabled" && (stored.blocked_until === null || now < stored.blocked_until),
        config_ok: stored?.state !== "config_mismatch",
        capability_ok: !sourceBlocked(node),
      };
    });
    const chosen = this.takeSelection(
      route,
      nodes,
      now,
      job,
      nodes.some((item) => item.health.state === "isolated" && item.health.trial_id !== null),
    );
    if (chosen !== null) return chosen;
    throw new ProviderBudgetDeferredError("collector_unavailable", new Date(now.getTime() + 15_000));
  }

  /** 同一时刻每个 slow 节点、每个 trial_id 只放行一个任务。 */
  private takeSelection(
    route: RouteSelectionInput["route"],
    nodes: NodeCandidate[],
    now: Date,
    job: string | undefined,
    allowTrial: boolean,
  ): CollectorNode | null {
    const prepared = nodes.map((node) => {
      if (node.health.slow_mode === true && this.slowInFlight.has(node.node)) {
        return { ...node, health: { ...node.health, slow_trial_ok: false } };
      }
      return node;
    });
    const jobArg = job === undefined ? {} : { job: job as "live" | "verify" | "fixtures" | "teams" | "champion" | "search" };
    let selection = selectRouteNode({ route, nodes: prepared, now, allow_trial: allowTrial, ...jobArg });
    if (selection.node !== null) {
      const chosen = prepared.find((item) => item.node === selection.node);
      const trialId = chosen?.health.trial_id ?? null;
      if (trialId !== null && chosen?.health.state === "isolated" && this.trialInFlight.has(trialId)) {
        selection = selectRouteNode({ route, nodes: prepared, now, allow_trial: false, ...jobArg });
      }
    }
    if (selection.node === null) return null;
    const chosen = prepared.find((item) => item.node === selection.node);
    if (chosen?.health.slow_mode === true && chosen.health.slow_trial_ok === true) {
      this.slowInFlight.add(chosen.node);
    }
    if (chosen?.health.state === "isolated" && chosen.health.trial_id !== null) {
      this.trialInFlight.set(chosen.health.trial_id, chosen.node);
    }
    return selection.node;
  }

  async releaseDispatch(node: CollectorNode): Promise<void> {
    this.slowInFlight.delete(node);
    for (const [trialId, owner] of [...this.trialInFlight]) {
      if (owner !== node) continue;
      this.trialInFlight.delete(trialId);
      await this.store.clearTrial(node, trialId);
    }
  }
}
