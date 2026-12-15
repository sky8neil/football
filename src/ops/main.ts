import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { newUuid } from "../domain/ids.js";
import { OPS_CONFIG_DEFAULTS, opsConfigDigest, validateOpsConfigPatch, type OpsConfig } from "./config-defaults.js";
import { OpsStore, type OpsCommandRow, type OpsDeliveryRow, type OpsEventRow } from "./store.js";
import {
  applyProbeOutcome,
  selectRouteNode,
  type NodeCandidate,
  type NodeHealth,
  type RouteState,
} from "./route.js";
import {
  NOTIFY_TEMPLATES,
  redactError,
  renderNotifyText,
  retryDelayMs,
  type NotifyEnvelope,
} from "./notify.js";
import { sendEmailViaSmtp, type EmailSender } from "./email.js";
import type { CollectorNode } from "../shared/collector-contract.js";
import { createPostgresPool, createPostgresAppRepository, createPostgresDocumentDbFromPool } from "../gateway/repository-factory.js";
import { createPostgresQueryFn } from "../infrastructure/postgres-document-db.js";
import { createProviderFactory } from "../provider/provider-factory.js";
import { createImmediateMatchSync } from "../application/manual-match-sync.js";
import { OPS_CONFIG_DEFAULTS as DEFAULTS } from "./config-defaults.js";

export interface OpsDaemonOptions {
  store: OpsStore;
  env: Record<string, string | undefined>;
  log?: (entry: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sendEmail?: EmailSender;
  recheckMatch?: (matchId: string) => Promise<void>;
  instanceId?: string;
  bootId?: string;
  build?: string;
}

export class OpsDaemon {
  readonly instanceId: string;
  readonly bootId: string;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly store: OpsStore;
  private readonly env: Record<string, string | undefined>;
  private readonly sendEmail: EmailSender | null;
  private readonly recheckMatch: ((matchId: string) => Promise<void>) | null;
  private readonly build: string;
  private config: OpsConfig = { ...OPS_CONFIG_DEFAULTS };
  private configVersion = 0;
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private busy = new Set<string>();
  private healthSeq = 0;

  constructor(options: OpsDaemonOptions) {
    this.store = options.store;
    this.env = options.env;
    this.log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.instanceId = options.instanceId ?? newUuid();
    this.bootId = options.bootId ?? newUuid();
    this.build = options.build ?? options.env.FOOTBALL_BUILD ?? "dev";
    if (options.sendEmail !== undefined) {
      this.sendEmail = options.sendEmail;
    } else if (options.env.FOOTBALL_SMTP_HOST && options.env.FOOTBALL_MAIL_FROM) {
      const host = options.env.FOOTBALL_SMTP_HOST;
      const port = Number(options.env.FOOTBALL_SMTP_PORT ?? "587");
      const from = options.env.FOOTBALL_MAIL_FROM;
      const user = options.env.FOOTBALL_SMTP_USER ?? null;
      const pass = options.env.FOOTBALL_SMTP_PASS ?? null;
      this.sendEmail = (message) => sendEmailViaSmtp({ host, port, from, user, pass }, {
        ...message,
        to: options.env.FOOTBALL_ALERT_RECIPIENT ?? message.to,
      });
    } else {
      this.sendEmail = null;
    }
    this.recheckMatch = options.recheckMatch ?? null;
  }

  async refreshConfig(): Promise<void> {
    const row = await this.store.getLatestConfig();
    const validated = validateOpsConfigPatch(row.body, { ...OPS_CONFIG_DEFAULTS });
    this.config = validated.ok ? validated.value : { ...OPS_CONFIG_DEFAULTS };
    this.configVersion = row.version;
  }

  async heartbeat(): Promise<void> {
    const now = this.now();
    await this.store.upsertProcess({
      node: "A",
      role: "ops",
      instance_id: this.instanceId,
      boot_id: this.bootId,
      heartbeat_at: now,
      applied_version: this.configVersion,
      next_wake_at: new Date(now.getTime() + 15_000),
      tick_started_at: null,
      build: this.build,
      protocol: 1,
      config_digest: opsConfigDigest(this.config),
      clock_offset_ms: 0,
    });
  }

  private guard(key: string, fn: () => Promise<void>): void {
    if (!this.running || this.busy.has(key)) return;
    this.busy.add(key);
    void fn().catch((error) => {
      this.log({ event: "ops_loop_error", loop: key, message: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      this.busy.delete(key);
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.refreshConfig().catch(() => undefined);
    this.guard("heartbeat", () => this.heartbeat());
    this.guard("maintenance", () => this.runMaintenance());
    this.guard("commands", () => this.runCommandOnce());
    this.guard("deliveries", () => this.runDeliveryOnce());
    this.timers.push(setInterval(() => this.guard("heartbeat", () => this.heartbeat()), 15_000));
    this.timers.push(setInterval(() => this.guard("maintenance", () => this.runMaintenance()), 15_000));
    this.timers.push(setInterval(() => this.guard("commands", () => this.runCommandOnce()), 1_000));
    this.timers.push(setInterval(() => this.guard("deliveries", () => this.runDeliveryOnce()), 1_000));
    this.timers.push(setInterval(() => this.guard("daily", () => this.runDailyCheck()), 60_000));
    for (const timer of this.timers) if (typeof timer.unref === "function") timer.unref();
  }

  stop(): void {
    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  async runMaintenance(): Promise<void> {
    await this.refreshConfig();
    const now = this.now();
    await this.heartbeat();
    await this.store.ensureRoute(this.configVersion);
    const leaseOwner = this.instanceId;
    const leaseAcquired = await this.store.acquireRouteLease(leaseOwner, now, new Date(now.getTime() + 45_000));
    if (!leaseAcquired) {
      this.log({ event: "ops_route_lease_busy", instance_id: leaseOwner });
      return;
    }
    await this.probeNodes(now);
    let refreshed = await this.store.getRoute();
    if (refreshed.config_version !== this.configVersion) {
      const updatedConfig = await this.store.updateRoute(
        { epoch: refreshed.epoch, lease_owner: leaseOwner, now },
        { config_version: this.configVersion },
      );
      if (updatedConfig !== null) refreshed = updatedConfig;
    }
    const health = await this.store.getHealth();
    const candidates: NodeCandidate[] = (["B", "C"] as const).map((node) => ({
      node,
      health: health.find((item) => item.node === node) ?? {
        node,
        state: "unknown",
        failure_count: 0,
        healthy_since: null,
        blocked_until: null,
        trial_id: null,
        last_success: null,
        observed_at: null,
      },
    }));
    if (refreshed.drill_state !== null) {
      const cState = health.find((item) => item.node === "C");
      const drillTargetUnavailable = cState === undefined || cState.state !== "healthy" || cState.blocked_until !== null;
      if (now >= new Date(refreshed.drill_state.until) || drillTargetUnavailable) {
        await this.finishDrill(
          refreshed,
          refreshed.drill_state.command_id,
          drillTargetUnavailable ? "drill_target_unavailable" : "drill_expired",
        );
      }
    }
    const afterDrill = await this.store.getRoute();
    const selection = selectRouteNode({ route: afterDrill, nodes: candidates, now });
    if (selection.node !== null && selection.node !== afterDrill.active_node) {
      const updated = await this.store.updateRoute(
        { epoch: afterDrill.epoch, lease_owner: leaseOwner, now },
        { active_node: selection.node, bump_epoch: true, switched_at: now },
      );
      if (updated !== null) {
        this.log({ event: "ops_route_switched", from: afterDrill.active_node, to: selection.node, reason: selection.reason, epoch: updated.epoch });
        const event = await this.store.openEvent({
          kind: "route_switched",
          target: selection.node,
          phase: "switched",
          severity: "warning",
          summary: { from: afterDrill.active_node, to: selection.node, reason: selection.reason, at: now.toISOString() },
          now,
        });
        await this.store.createDeliveries(event, ["email", "telegram"], {
          email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        }, now);
      }
    }
    if (selection.node === null) {
      const event = await this.store.openEvent({
        kind: "both_unavailable",
        target: "collectors",
        phase: "unavailable",
        severity: "critical",
        summary: { reason: selection.reason, at: now.toISOString() },
        now,
      });
      await this.store.createDeliveries(event, ["email", "telegram"], {
        email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
        telegram: "telegram",
      }, now);
      const dueMatches = await this.store.findDueRiskMatches(now);
      const affected = dueMatches.filter((item) => item.prediction_deadline_at !== null && item.prediction_deadline_at.getTime() > now.getTime());
      for (const item of affected) {
        const opened = await this.store.upsertRiskWindow(item.match_id, item.prediction_deadline_at, now);
        if (!opened) continue;
        const riskEvent = await this.store.openEvent({
          kind: "prediction_risk",
          target: item.match_id,
          phase: "open",
          severity: "warning",
          summary: {
            match_count: 1,
            latest_deadline_bj: item.prediction_deadline_at?.toISOString() ?? null,
            scope: "仍开放预测",
            action: "按原可信截止时间封盘，不自动重开",
            incident_id: item.match_id,
          },
          now,
        });
        await this.store.createDeliveries(riskEvent, ["email", "telegram"], {
          email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        }, now);
      }
    } else {
      const closedRisks = await this.store.closeRiskWindows(now);
      if (closedRisks.length > 0) {
        const recoverEvent = await this.store.openEvent({
          kind: "risk_recovered",
          target: "prediction_risk",
          phase: "recovered",
          severity: "info",
          summary: { match_count: closedRisks.length, incident_id: closedRisks[0]!.window_id },
          now,
        });
        await this.store.createDeliveries(recoverEvent, ["email", "telegram"], {
          email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        }, now);
      }
    }
    await this.runAgeScan(now);
  }

  private async probeNodes(now: Date): Promise<void> {
    await Promise.all((["B", "C"] as const).map(async (node) => {
      const token = node === "B"
        ? (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "")
        : (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "");
      const baseUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
      const existing = (await this.store.getHealth(node))[0] ?? {
        node,
        state: "unknown" as const,
        failure_count: 0,
        healthy_since: null,
        blocked_until: null,
        trial_id: null,
        last_success: null,
        observed_at: null,
      };
      let success = false;
      let errorSummary: Record<string, unknown> | null = null;
      if (baseUrl && token) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.config.probe_timeout_s * 1000);
          if (typeof timer.unref === "function") timer.unref();
          try {
            const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
              method: "GET",
              headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
              signal: controller.signal,
              redirect: "error",
            });
            if (response.ok) {
              const body = await response.json() as { node?: string; protocol?: number; ready?: boolean };
              success = body.ready === true && body.node === node && body.protocol === 1;
              if (!success) errorSummary = { reason: "readyz_mismatch" };
              if (success) {
                const bindings = await this.store.getKeyBindings();
                const expected = new Map(bindings.filter((item) => item.active).map((item) => [item.key_ref, item.expected_fingerprint]));
                if (expected.size > 0) {
                  const statusResponse = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/status`, {
                    method: "GET",
                    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                    redirect: "error",
                  });
                  if (!statusResponse.ok) {
                    success = false;
                    errorSummary = { reason: "status_unavailable", status: statusResponse.status };
                  } else {
                    const status = await statusResponse.json() as { keys?: Array<{ key_ref?: string; fingerprint?: string }> };
                    for (const key of status.keys ?? []) {
                      if (typeof key.key_ref !== "string" || typeof key.fingerprint !== "string") continue;
                      const expectedFp = expected.get(key.key_ref);
                      if (expectedFp !== undefined && expectedFp !== key.fingerprint) {
                        await this.store.upsertHealth({
                          node,
                          scope: `key:${key.key_ref}`,
                          health: {
                            node,
                            state: "config_mismatch",
                            failure_count: 0,
                            healthy_since: null,
                            blocked_until: null,
                            trial_id: null,
                            last_success: null,
                            observed_at: now,
                          },
                          seq: Math.max(Date.now(), this.healthSeq + 1),
                          last_error: { reason: "key_fingerprint_mismatch", key_ref: key.key_ref },
                        });
                      }
                    }
                  }
                }
              }
            } else {
              errorSummary = { status: response.status };
            }
          } finally {
            clearTimeout(timer);
          }
        } catch (error) {
          errorSummary = redactError(error);
        }
      } else {
        errorSummary = { reason: "config_missing" };
      }
      const nextHealth = applyProbeOutcome({
        health: existing,
        success,
        now,
        config: this.config,
      });
      this.healthSeq = Math.max(this.healthSeq + 1, Date.now());
      await this.store.upsertHealth({
        node,
        health: nextHealth,
        seq: this.healthSeq,
        last_error: success ? null : errorSummary,
      });
      if (nextHealth.state === "isolated" && existing.state !== "isolated") {
        const event = await this.store.openEvent({
          kind: "node_isolated",
          target: node,
          phase: "isolated",
          severity: "error",
          summary: { node, reason: "probe_failures", at: now.toISOString() },
          now,
        });
        await this.store.createDeliveries(event, ["email", "telegram"], {
          email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        }, now);
      }
      if (nextHealth.state === "healthy" && (existing.state === "isolated" || existing.state === "suspect")) {
        await this.store.resolveEvent("node_isolated", node, { node, at: now.toISOString() }, now);
      }
    }));
  }

  private async finishDrill(route: RouteState, commandId: string, reason: string): Promise<void> {
    if (route.drill_state === null) return;
    const health = await this.store.getHealth(route.drill_state.prev_node);
    const prevHealth = health[0];
    const canRestore = prevHealth !== undefined && prevHealth.state === "healthy" && prevHealth.blocked_until === null;
    const now = this.now();
    const updated = await this.store.updateRoute(
      { epoch: route.epoch, lease_owner: this.instanceId, now },
      {
        active_node: canRestore ? route.drill_state.prev_node : route.active_node,
        mode: canRestore ? route.drill_state.prev_mode : route.mode,
        drill_state: null,
        bump_epoch: true,
        switched_at: now,
      },
    );
    if (updated !== null) {
      await this.store.finishCommand(commandId, canRestore ? "succeeded" : "failed", {
        reason: canRestore ? reason : "previous_node_unavailable",
        epoch: updated.epoch,
      });
    }
  }

  private async runAgeScan(now: Date): Promise<void> {
    const stale = await this.store.listStaleLiveMatches(now);
    for (const match of stale) {
      if (match.last_valid_observed_at === null) continue;
      const ageS = Math.max(0, Math.floor((now.getTime() - match.last_valid_observed_at.getTime()) / 1000));
      if (ageS >= this.config.freshness_t3_s) {
        const event = await this.store.openEvent({
          kind: "data_critical",
          target: match.match_id,
          phase: "critical",
          severity: "critical",
          summary: { age_s: ageS, threshold_s: this.config.freshness_t3_s, at: now.toISOString() },
          now,
        });
        await this.store.createDeliveries(event, ["email", "telegram"], {
          email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        }, now);
      } else if (ageS >= this.config.freshness_t2_s) {
        const event = await this.store.openEvent({
          kind: "data_delayed",
          target: match.match_id,
          phase: "delayed",
          severity: "warning",
          summary: { age_s: ageS, threshold_s: this.config.freshness_t2_s, at: now.toISOString() },
          now,
        });
        await this.store.createDeliveries(event, ["email", "telegram"], {
          email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
          telegram: "telegram",
        }, now);
      }
    }
  }

  async runCommandOnce(): Promise<void> {
    const now = this.now();
    const commands = await this.store.claimCommands(now, 5);
    for (const command of commands) {
      try {
        await this.executeCommand(command, now);
      } catch (error) {
        await this.store.finishCommand(command.command_id, "failed", { error: redactError(error) });
      }
    }
  }

  private async executeCommand(command: OpsCommandRow, now: Date): Promise<void> {
    // before 保存配置版本、路由快照与 params；由 after/before 审计。
    const actionParams = this.paramsFromCommand(command);
    switch (command.action) {
      case "set_mode": {
        const route = await this.store.getRoute();
        const updated = await this.store.updateRoute(
          { epoch: route.epoch, lease_owner: this.instanceId, now },
          { mode: actionParams.mode as "auto" | "prefer_b" | "prefer_c", bump_epoch: true, switched_at: now },
        );
        await this.store.finishCommand(command.command_id, updated === null ? "failed" : "succeeded", { epoch: updated?.epoch ?? route.epoch });
        return;
      }
      case "set_node": {
        const target = actionParams.target as CollectorNode;
        const enabled = actionParams.enabled === true;
        const until = typeof actionParams.until === "string" ? new Date(actionParams.until) : null;
        const current = (await this.store.getHealth(target))[0];
        await this.store.upsertHealth({
          node: target,
          health: {
            node: target,
            state: enabled ? "unknown" : "disabled",
            failure_count: 0,
            healthy_since: null,
            blocked_until: enabled ? null : until,
            trial_id: null,
            last_success: current?.last_success ?? null,
            observed_at: now,
          },
          seq: Math.max(Date.now(), this.healthSeq + 1),
          last_error: { actor: command.actor, reason: command.reason },
        });
        await this.store.finishCommand(command.command_id, "succeeded", { target, enabled });
        return;
      }
      case "set_source": {
        const target = String(actionParams.target);
        const enabled = actionParams.enabled === true;
        const until = typeof actionParams.until === "string" ? new Date(actionParams.until) : null;
        for (const node of ["B", "C"] as const) {
          await this.store.setSourceState(node, target, enabled, until, command.actor, command.reason);
        }
        await this.store.finishCommand(command.command_id, "succeeded", { target, enabled });
        return;
      }
      case "probe": {
        const target = actionParams.node;
        if (target === "all") await this.probeNodes(now);
        else {
          const health = await this.store.getHealth(target as CollectorNode);
          const node = target as CollectorNode;
          const token = node === "B"
            ? (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "")
            : (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "");
          const baseUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
          let success = false;
          if (baseUrl && token) {
            try {
              const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}` },
              });
              success = response.ok;
            } catch {
              success = false;
            }
          }
          await this.store.finishCommand(command.command_id, success ? "succeeded" : "failed", { node, ready: success, previous: health[0]?.state ?? "unknown" });
          return;
        }
        await this.store.finishCommand(command.command_id, "succeeded", { node: target });
        return;
      }
      case "drill": {
        const route = await this.store.getRoute();
        const cHealth = (await this.store.getHealth("C"))[0];
        if (route.drill_state !== null && now < new Date(route.drill_state.until)) {
          await this.store.finishCommand(command.command_id, "failed", { error: "DRILL_ALREADY_ACTIVE" });
          return;
        }
        if (route.active_node !== "B" || cHealth?.state !== "healthy") {
          await this.store.finishCommand(command.command_id, "failed", { error: "DRILL_PRECONDITION_FAILED" });
          return;
        }
        const drillEpoch = route.epoch + 1;
        const drill = {
          command_id: command.command_id,
          actor: command.actor,
          prev_mode: route.mode,
          prev_node: route.active_node,
          prev_epoch: route.epoch,
          drill_epoch: drillEpoch,
          started_at: now.toISOString(),
          until: new Date(now.getTime() + 10 * 60_000).toISOString(),
        };
        const updated = await this.store.updateRoute(
          { epoch: route.epoch, lease_owner: this.instanceId, now },
          { active_node: "C", drill_state: drill, bump_epoch: true, switched_at: now },
        );
        if (updated === null) {
          await this.store.finishCommand(command.command_id, "failed", { error: "ROUTE_LEASE_LOST" });
          return;
        }
        // 保持 running，到期由 finishDrill 结束并写最终结果。
        return;
      }
      case "patch_config": {
        const patch = (actionParams.config ?? {}) as Record<string, unknown>;
        const latest = await this.store.getLatestConfig();
        const validated = validateOpsConfigPatch(patch, latest.body);
        if (!validated.ok) {
          await this.store.finishCommand(command.command_id, "failed", { errors: validated.errors });
          return;
        }
        const appended = await this.store.appendConfig(validated.value, command.actor, command.reason);
        this.config = appended.body;
        this.configVersion = appended.version;
        await this.store.finishCommand(command.command_id, "succeeded", { version: appended.version });
        return;
      }
      case "rollback_config": {
        const version = Number(actionParams.version);
        const row = await this.store.getConfigVersion(version);
        if (row === null) {
          await this.store.finishCommand(command.command_id, "failed", { error: "VERSION_NOT_FOUND" });
          return;
        }
        const appended = await this.store.appendConfig(row.body, command.actor, command.reason);
        this.config = appended.body;
        this.configVersion = appended.version;
        await this.store.finishCommand(command.command_id, "succeeded", { version: appended.version, rolled_back_to: version });
        return;
      }
      case "recheck_match": {
        const matchId = String(actionParams.match_id);
        if (this.recheckMatch === null) {
          await this.store.finishCommand(command.command_id, "failed", { error: "RECHECK_UNAVAILABLE" });
          return;
        }
        await this.recheckMatch(matchId);
        await this.store.finishCommand(command.command_id, "succeeded", { match_id: matchId });
        return;
      }
      case "confirm_kickoff": {
        const result = await this.store.confirmKickoff({
          match_id: String(actionParams.match_id),
          actual_start_at: new Date(String(actionParams.actual_utc)),
          timezone: String(actionParams.timezone),
          source: String(actionParams.evidence_source),
          evidence_ref: String(actionParams.evidence_ref),
          reason: command.reason,
          operator: command.actor,
          expected_version: Number(actionParams.expected_evidence_version),
          now,
        });
        await this.store.finishCommand(command.command_id, result.ok ? "succeeded" : "failed", result as unknown as Record<string, unknown>);
        return;
      }
      case "test_delivery": {
        const channel = String(actionParams.channel);
        let ok = true;
        if (channel === "email" || channel === "all") {
          if (this.sendEmail === null) ok = false;
          else {
            try {
              await this.sendEmail({ to: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", subject: "Football 通知测试", text: renderNotifyText("test_delivery", { channel: "email", at: now.toISOString() }) });
            } catch {
              ok = false;
            }
          }
        }
        if (channel === "telegram" || channel === "all") {
          try {
            await this.deliverTelegram({
              delivery_id: command.command_id,
              template: "test_delivery",
              params: { channel: "telegram", at: now.toISOString() },
              expires_at: new Date(now.getTime() + 300_000).toISOString(),
            });
          } catch {
            ok = false;
          }
        }
        await this.store.finishCommand(command.command_id, ok ? "succeeded" : "failed", { channel, ok });
        return;
      }
      default:
        await this.store.finishCommand(command.command_id, "failed", { error: "UNKNOWN_ACTION" });
    }
  }

  private paramsFromCommand(command: OpsCommandRow): Record<string, unknown> {
    const raw = command as unknown as { params?: Record<string, unknown> };
    if (raw.params !== undefined) return raw.params;
    const fromBefore = (command.before as Record<string, unknown> | null)?.params;
    return typeof fromBefore === "object" && fromBefore !== null ? fromBefore as Record<string, unknown> : {};
  }

  async runDeliveryOnce(): Promise<void> {
    const now = this.now();
    const deliveries = await this.store.claimDeliveries(this.instanceId, now, 20);
    for (const delivery of deliveries) {
      await this.deliverOne(delivery, now);
    }
  }

  private async deliverOne(delivery: OpsDeliveryRow, now: Date): Promise<void> {
    const events = await this.store.listEvents(200);
    const event = events.find((item) => item.event_id === delivery.event_id);
    if (event === undefined) {
      await this.store.finishDelivery({
        event_id: delivery.event_id,
        phase_seq: delivery.phase_seq,
        channel: delivery.channel,
        owner: this.instanceId,
        status: "failed",
        error: { message: "event_missing" },
      });
      return;
    }
    const template = NOTIFY_TEMPLATES[event.kind] !== undefined ? event.kind : "recovery";
    const templateDef = NOTIFY_TEMPLATES[template]!;
    const params: Record<string, unknown> = {};
    for (const field of templateDef.fields) {
      if (event.summary[field] !== undefined) params[field] = event.summary[field];
    }
    if (template === "recovery") {
      params.target = event.target;
      params.at = now.toISOString();
      params.summary = event.summary;
    }
    const text = renderNotifyText(template, params);
    try {
      if (delivery.channel === "email") {
        if (this.sendEmail === null) throw new Error("email_not_configured");
        await this.sendEmail({
          to: delivery.destination_ref === "email" ? (this.env.FOOTBALL_ALERT_RECIPIENT ?? "email") : delivery.destination_ref,
          subject: `Football 告警：${templateDef.title}`,
          text,
        });
        await this.store.finishDelivery({
          event_id: delivery.event_id,
          phase_seq: delivery.phase_seq,
          channel: delivery.channel,
          owner: this.instanceId,
          status: "sent",
        });
      } else {
        await this.deliverTelegram({
          delivery_id: `${delivery.event_id}:${delivery.phase_seq}`,
          template,
          params,
          expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
        });
        await this.store.finishDelivery({
          event_id: delivery.event_id,
          phase_seq: delivery.phase_seq,
          channel: delivery.channel,
          owner: this.instanceId,
          status: "accepted",
        });
      }
    } catch (error) {
      const tries = delivery.tries + 1;
      const permanent = tries >= 4;
      await this.store.finishDelivery({
        event_id: delivery.event_id,
        phase_seq: delivery.phase_seq,
        channel: delivery.channel,
        owner: this.instanceId,
        status: "failed",
        next_at: new Date(now.getTime() + retryDelayMs(tries) + (permanent ? 86_400_000 : 0)),
        error: redactError(error),
      });
    }
  }

  private async deliverTelegram(envelope: NotifyEnvelope): Promise<void> {
    const order: CollectorNode[] = ["C", "B"];
    let lastError: unknown = new Error("telegram relay unavailable");
    for (const node of order) {
      const baseUrl = node === "C" ? this.env.COLLECTOR_C_URL : this.env.COLLECTOR_B_URL;
      const token = node === "C"
        ? (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "")
        : (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "");
      if (!baseUrl || !token) continue;
      try {
        const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/notify`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(envelope),
          redirect: "error",
        });
        if (response.status === 200) return;
        if ([400, 401, 403, 422, 429, 503].includes(response.status)) {
          lastError = new Error(`relay ${node} rejected with ${response.status}`);
          continue;
        }
        throw new Error(`relay ${node} unknown result ${response.status}`);
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (/unknown result|abort|timeout|ECONN|fetch failed/i.test(message)) {
          throw error;
        }
      }
    }
    throw lastError;
  }

  async runDailyCheck(): Promise<void> {
    const now = this.now();
    const beijing = new Date(now.getTime() + 8 * 3600_000);
    const hour = beijing.getUTCHours();
    const minute = beijing.getUTCMinutes();
    if (hour < 9) return;
    const prev = new Date(beijing.getTime() - 86_400_000);
    const reportDate = prev.toISOString().slice(0, 10);
    const raw = await this.store.getStatusRaw();
    const snapshot = {
      generated_at: now.toISOString(),
      route: raw.route.active_node,
      config_version: raw.config.version,
      events: raw.events.length,
      backups: raw.backups.map((item) => ({ target: item.target, recoverable_at: item.recoverable_at?.toISOString() ?? null })),
      success_rate: null,
      samples: 0,
      note: "无样本",
    };
    const event = await this.store.openEvent({
      kind: "daily_report",
      target: reportDate,
      phase: "daily",
      severity: "info",
      summary: { report_date: reportDate, snapshot, delayed: hour !== 9 || minute !== 0 },
      now,
    });
    const inserted = await this.store.insertDaily(reportDate, event.event_id, snapshot);
    if (inserted) {
      await this.store.createDeliveries(event, ["telegram"], { telegram: "telegram" }, now);
    }
  }
}

export interface OpsDaemonHandle {
  daemon: OpsDaemon;
  close(): Promise<void>;
}

export async function startOpsDaemon(env: Record<string, string | undefined> = process.env): Promise<OpsDaemonHandle> {
  const databaseUrl = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  const namespace = env.FOOTBALL_RESOURCE_NAMESPACE;
  if (!databaseUrl || !schema || !namespace) {
    throw new Error("FOOTBALL_DATABASE_URL/FOOTBALL_DATABASE_SCHEMA/FOOTBALL_RESOURCE_NAMESPACE are required");
  }
  const pool = createPostgresPool(databaseUrl, { ...env, FOOTBALL_PG_POOL_MAX: env.FOOTBALL_PG_POOL_MAX ?? "3" });
  const query = createPostgresQueryFn(pool);
  const store = new OpsStore(query, schema, namespace);
  await store.ensureRoute();
  const postgres = { database_url: databaseUrl, database_schema: schema, resource_namespace: namespace };
  const db = createPostgresDocumentDbFromPool(pool, postgres);
  const repo = createPostgresAppRepository(pool, postgres, db);
  const provider = createProviderFactory({ env, db, namespace });
  const syncMatchNow = createImmediateMatchSync({
    repo,
    client: provider.providerClient,
    providerLeagueRefs: provider.providerSources.league_refs,
    log: (entry) => console.log(JSON.stringify(entry)),
  });
  const daemon = new OpsDaemon({
    store,
    env,
    recheckMatch: async (matchId) => { await syncMatchNow(matchId, new Date()); },
  });
  daemon.start();
  console.log(JSON.stringify({ event: "ops_started", instance_id: daemon.instanceId, build: daemon["build"] }));
  return {
    daemon,
    close: async () => {
      daemon.stop();
      await pool.end();
    },
  };
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  startOpsDaemon().then((handle) => {
    const shutdown = () => {
      void handle.close().finally(() => process.exit(0));
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }).catch((error) => {
    console.error(JSON.stringify({ event: "ops_startup_error", message: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  });
}
