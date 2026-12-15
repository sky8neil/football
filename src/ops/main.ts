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
import { RebuildUserStatsService } from "../application/stats-rebuild-service.js";
import { RebuildPeriodRankingsService } from "../application/ranking-rebuild-service.js";
import { PeriodType, SyncJobType } from "../domain/enums.js";
import { CollectorLedger } from "../provider/collector-ledger.js";
import { evaluateBusinessTimeouts, claimRecoveryTrial, selectCValidationTask } from "./route.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collectClockOffset, evaluateClockOffset } from "./clock.js";
import { checkTlsCertificate, urlHostPort } from "./tls-check.js";
import { loadProviderSources } from "../provider/sources.js";
import { settleRestoredUnbookedPredictions } from "../application/kickoff-supplemental-settlement.js";
import { buildCollectorRequest } from "../provider/remote-client.js";
import { collectorLeagueMappingDigest, COLLECTOR_PARSER_VERSION } from "../collector/config.js";
import { OPS_CONFIG_DEFAULTS as DEFAULTS } from "./config-defaults.js";

export interface OpsDaemonOptions {
  store: OpsStore;
  env: Record<string, string | undefined>;
  log?: (entry: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sendEmail?: EmailSender;
  recheckMatch?: (matchId: string) => Promise<void>;
  rebuildAfterKickoff?: (input: { match_id: string; affected_user_ids: string[]; period_key: string | null }) => Promise<void>;
  settleRestoredPredictions?: (input: { match_id: string; prediction_ids: readonly string[]; now: Date }) => Promise<void>;
  runCValidation?: (input: { provider: string; now: Date }) => Promise<boolean>;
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
  private readonly rebuildAfterKickoff: ((input: { match_id: string; affected_user_ids: string[]; period_key: string | null }) => Promise<void>) | null;
  private readonly settleRestoredPredictions: ((input: { match_id: string; prediction_ids: readonly string[]; now: Date }) => Promise<void>) | null;
  private readonly runCValidation: ((input: { provider: string; now: Date }) => Promise<boolean>) | null;
  private readonly build: string;
  private config: OpsConfig = { ...OPS_CONFIG_DEFAULTS };
  private configVersion = 0;
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private busy = new Set<string>();
  private healthSeq = 0;
  private lastProbeAt = 0;
  private slowMode = false;
  private lastSlowProbeAt = 0;
  private regularTimedOut: Record<"B" | "C", boolean> = { B: false, C: false };
  private lastClockCheck = 0;
  private clockBadRounds = 0;
  private lastClockOffsetMs: number | null = null;
  private readonly tlsCheckedAt = new Map<string, number>();
  private expectedMappingDigest: string | null | undefined;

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
    this.rebuildAfterKickoff = options.rebuildAfterKickoff ?? null;
    this.settleRestoredPredictions = options.settleRestoredPredictions ?? null;
    this.runCValidation = options.runCValidation ?? null;
  }

  async refreshConfig(): Promise<void> {
    const row = await this.store.getLatestConfig();
    const validated = validateOpsConfigPatch(row.body, { ...OPS_CONFIG_DEFAULTS });
    this.config = validated.ok ? validated.value : { ...OPS_CONFIG_DEFAULTS };
    this.configVersion = row.version;
  }

  async heartbeat(): Promise<void> {
    const now = this.now();
    if (this.env.FOOTBALL_CLOCK_CHECK === "true" && now.getTime() - this.lastClockCheck >= 60_000) {
      this.lastClockCheck = now.getTime();
      try {
        const exec = promisify(execFile);
        const result = await collectClockOffset(async (cmd, args) => {
          const output = await exec(cmd, args, { timeout: 2000 });
          return String(output.stdout ?? "");
        });
        if (result.offset_ms !== null) {
          this.lastClockOffsetMs = result.offset_ms;
          this.clockBadRounds = Math.abs(result.offset_ms) > 1000 ? this.clockBadRounds + 1 : 0;
          const evaluation = evaluateClockOffset(result.offset_ms, this.clockBadRounds);
          if (evaluation.alert) {
            await this.store.createEventWithDeliveries({
              kind: "clock_offset",
              target: "A",
              phase: evaluation.level,
              severity: evaluation.level === "critical" ? "critical" : "warning",
              summary: { node: "A", offset_ms: this.lastClockOffsetMs, level: evaluation.level, at: now.toISOString() },
              channels: ["email", "telegram"],
              destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
              now,
            });
          }
        }
      } catch { /* keep last known offset */ }
    }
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
      clock_offset_ms: this.lastClockOffsetMs,
    });
  }

  private async checkCollectorTls(now: Date): Promise<void> {
    if (this.env.FOOTBALL_TLS_CHECK !== "true") return;
    for (const node of ["B", "C"] as const) {
      const rawUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
      if (!rawUrl) continue;
      const target = urlHostPort(rawUrl);
      if (target === null) continue;
      const last = this.tlsCheckedAt.get(target.host) ?? 0;
      if (now.getTime() - last < 86_400_000) continue;
      this.tlsCheckedAt.set(target.host, now.getTime());
      try {
        const cert = await checkTlsCertificate(target.host, target.port, this.config.probe_timeout_s * 1000, now);
        if (cert.severity !== null) {
          await this.store.createEventWithDeliveries({
            kind: "tls_expiry",
            target: node,
            phase: cert.severity,
            severity: cert.severity === "critical" ? "critical" : "warning",
            summary: { target: target.host, cert_serial: cert.serial, days_left: cert.days_left, at: now.toISOString() },
            channels: ["email", "telegram"],
            destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
            now,
          });
        } else {
          await this.store.resolveEvent("tls_expiry", node, { target: target.host, cert_serial: cert.serial, at: now.toISOString() }, now);
        }
      } catch {
        await this.store.createEventWithDeliveries({
          kind: "node_isolated",
          target: node,
          phase: "tls_error",
          severity: "error",
          summary: { node, reason: "N_TLS_ERROR", at: now.toISOString() },
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      }
    }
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

  async prepare(): Promise<void> {
    await this.refreshConfig();
    await this.store.ensureRoute(this.configVersion);
    const now = this.now();
    await this.store.acquireRouteLease(this.instanceId, now, new Date(now.getTime() + 45_000));
    await this.heartbeat();
    await this.runDailyCheck();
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
    this.timers.push(setInterval(() => this.guard("maintenance", () => this.runMaintenance()), 5_000));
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
    if (now.getTime() - this.lastProbeAt >= this.config.probe_interval_s * 1000) {
      await this.probeNodes(now);
      this.lastProbeAt = now.getTime();
    }
    await this.maybeRunSlowProbe(now);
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
        await this.store.createEventWithDeliveries({
          kind: "route_switched",
          target: selection.node,
          phase: "switched",
          severity: "warning",
          summary: { from: afterDrill.active_node, to: selection.node, reason: selection.reason, at: now.toISOString() },
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      }
    }
    if (selection.node === null) {
      await this.store.createEventWithDeliveries({
        kind: "both_unavailable",
        target: "collectors",
        phase: "unavailable",
        severity: "critical",
        summary: { reason: selection.reason, at: now.toISOString() },
        channels: ["email", "telegram"],
        destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
        now,
      });
      const dueMatches = await this.store.findDueRiskMatches(now);
      const affected = dueMatches.filter((item) => item.prediction_deadline_at !== null && item.prediction_deadline_at.getTime() > now.getTime());
      for (const item of affected) {
        const opened = await this.store.upsertRiskWindow(item.match_id, item.prediction_deadline_at, now);
        if (!opened) continue;
        await this.store.createEventWithDeliveries({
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
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      }
    } else {
      const closedRisks = await this.store.closeRiskWindows(now);
      if (closedRisks.length > 0) {
        await this.store.createEventWithDeliveries({
          kind: "risk_recovered",
          target: "prediction_risk",
          phase: "recovered",
          severity: "info",
          summary: { match_count: closedRisks.length, incident_id: closedRisks[0]!.window_id },
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      }
    }
    await this.evaluateBusinessTimeouts(now);
    await this.evaluateRecoveryTrials(now);
    await this.evaluateCValidation(now);
    await this.checkCollectorTls(now);
    await this.runAgeScan(now);
  }

  private getExpectedMappingDigest(): string | null {
    if (this.expectedMappingDigest !== undefined) return this.expectedMappingDigest;
    try {
      const sources = loadProviderSources(this.env);
      this.expectedMappingDigest = collectorLeagueMappingDigest(sources);
    } catch {
      this.expectedMappingDigest = null;
    }
    return this.expectedMappingDigest;
  }

  private async nextHealthSeq(node: CollectorNode, scope = "node"): Promise<number> {
    const current = await this.store.getHealthSeq(node, scope);
    this.healthSeq = Math.max(this.healthSeq, current);
    return current + 1;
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
                const statusController = new AbortController();
                const statusTimer = setTimeout(() => statusController.abort(), this.config.probe_timeout_s * 1000);
                if (typeof statusTimer.unref === "function") statusTimer.unref();
                let statusResponse: Response | null = null;
                try {
                  statusResponse = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/status`, {
                    method: "GET",
                    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                    signal: statusController.signal,
                    redirect: "error",
                  });
                } catch {
                  statusResponse = null;
                } finally {
                  clearTimeout(statusTimer);
                }
                if (statusResponse === null) {
                  success = false;
                  errorSummary = { reason: "status_unavailable" };
                } else if (!statusResponse.ok) {
                  success = false;
                  errorSummary = { reason: "status_unavailable", status: statusResponse.status };
                } else {
                  const status = await statusResponse.json() as {
                    keys?: Array<{ key_ref?: string; fingerprint?: string }>;
                    league_mapping_digest?: string;
                    parser_version?: string;
                  };
                  const expectedDigest = this.getExpectedMappingDigest();
                  if (expectedDigest !== null && status.league_mapping_digest !== undefined && status.league_mapping_digest !== expectedDigest) {
                    success = false;
                    errorSummary = { reason: "league_mapping_mismatch", expected: expectedDigest, actual: status.league_mapping_digest };
                  }
                  if (status.parser_version !== undefined && status.parser_version !== COLLECTOR_PARSER_VERSION) {
                    success = false;
                    errorSummary = { reason: "parser_version_mismatch", expected: COLLECTOR_PARSER_VERSION, actual: status.parser_version };
                  }
                  const bindings = await this.store.getKeyBindings();
                  const expected = new Map(bindings.filter((item) => item.active).map((item) => [item.key_ref, item.expected_fingerprint]));
                  const reported = new Map<string, string>();
                  for (const key of status.keys ?? []) {
                    if (typeof key.key_ref === "string" && typeof key.fingerprint === "string") {
                      reported.set(key.key_ref, key.fingerprint);
                    }
                  }
                  for (const [keyRef, expectedFp] of expected) {
                    const actualFp = reported.get(keyRef);
                    const matched = actualFp !== undefined && actualFp === expectedFp;
                    await this.store.upsertHealth({
                      node,
                      scope: `key:${keyRef}`,
                      health: {
                        node,
                        state: matched ? "healthy" : "config_mismatch",
                        failure_count: matched ? 0 : 1,
                        healthy_since: matched ? now : null,
                        blocked_until: null,
                        trial_id: null,
                        last_success: matched ? now : null,
                        observed_at: now,
                      },
                      seq: await this.nextHealthSeq(node, `key:${keyRef}`),
                      last_error: matched ? null : {
                        reason: actualFp === undefined ? "key_unknown" : "key_fingerprint_mismatch",
                        key_ref: keyRef,
                      },
                    });
                    if (!matched) {
                      await this.store.createEventWithDeliveries({
                        kind: "node_isolated",
                        target: `${node}:${keyRef}`,
                        phase: "key_mismatch",
                        severity: "error",
                        summary: { node, reason: "key_fingerprint_mismatch", key_ref: keyRef, at: now.toISOString() },
                        channels: ["email", "telegram"],
                        destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
                        now,
                      });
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
          const message = error instanceof Error ? error.message : String(error);
          const aborted = error instanceof Error && (error.name === "AbortError" || /abort|timeout/i.test(message));
          errorSummary = { ...redactError(error), ...(aborted ? { timeout: true, reason: "probe_timeout" } : {}) };
        }
      } else {
        errorSummary = { reason: "config_missing" };
      }
      this.regularTimedOut[node] = !success && errorSummary !== null && (
        String(errorSummary.reason ?? "").includes("timeout") || String(errorSummary.message ?? "").toLowerCase().includes("abort")
      );
      const nextHealth = applyProbeOutcome({
        health: { ...existing, slow_mode: success ? false : existing.slow_mode === true, slow_trial_ok: success ? false : existing.slow_trial_ok === true },
        success,
        now,
        config: this.config,
      });
      if (success) this.slowMode = false;
      const healthSeq = await this.nextHealthSeq(node, "node");
      await this.store.upsertHealth({
        node,
        health: nextHealth,
        seq: healthSeq,
        last_error: success ? null : errorSummary,
      });
      if (nextHealth.state === "isolated" && existing.state !== "isolated") {
        await this.store.createEventWithDeliveries({
          kind: "node_isolated",
          target: node,
          phase: "isolated",
          severity: "error",
          summary: { node, reason: "probe_failures", at: now.toISOString() },
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      }
      if (nextHealth.state === "healthy" && (existing.state === "isolated" || existing.state === "suspect")) {
        await this.store.resolveEvent("node_isolated", node, { node, at: now.toISOString() }, now);
      }
    }));
  }

  private async evaluateRecoveryTrials(now: Date): Promise<void> {
    const health = await this.store.getHealth();
    for (const node of ["B", "C"] as const) {
      const current = health.find((item) => item.node === node);
      if (current === undefined || current.state !== "isolated" || current.trial_id !== null) continue;
      const other = health.find((item) => item.node !== node);
      const otherAvailable = other !== undefined && other.state === "healthy";
      const trial = claimRecoveryTrial(current, newUuid(), otherAvailable, now);
      if (!trial.granted) continue;
      await this.store.upsertHealth({
        node,
        health: trial.health,
        seq: await this.nextHealthSeq(node, "node"),
        last_error: { reason: "recovery_trial_claimed" },
      });
    }
  }

  private async evaluateCValidation(now: Date): Promise<void> {
    const cHealth = (await this.store.getHealth("C"))[0];
    if (cHealth === undefined || cHealth.state !== "healthy") return;
    const allHealth = await this.store.listHealthAll();
    const lastValidated: Record<string, Date | null> = {};
    for (const item of allHealth) {
      const scope = (item as NodeHealth & { scope?: string }).scope ?? "";
      if (item.node !== "C" || !scope.startsWith("source:")) continue;
      lastValidated[scope.slice("source:".length)] = item.last_success ?? null;
    }
    const tasks = await this.store.listQueuedTasks(50);
    const candidate = selectCValidationTask(
      tasks.map((task) => ({ ...task, source: task.provider, due_at: task.due_at })),
      lastValidated,
      now,
    );
    if (candidate === null || this.runCValidation === null) return;
    this.log({ event: "c_validation_task_selected", task_id: candidate.request_id, provider: candidate.provider, node: "C" });
    let ok = false;
    try {
      ok = await this.runCValidation({ provider: candidate.provider, now });
    } catch (error) {
      this.log({ event: "c_validation_failed", provider: candidate.provider, message: redactError(error) });
      return;
    }
    if (!ok) return;
    await this.store.upsertHealth({
      node: "C",
      scope: `source:${candidate.provider}`,
      health: {
        node: "C",
        state: "healthy",
        failure_count: 0,
        healthy_since: now,
        blocked_until: null,
        trial_id: null,
        last_success: now,
        observed_at: now,
      },
      seq: await this.nextHealthSeq("C", `source:${candidate.provider}`),
    });
  }

  private async evaluateBusinessTimeouts(now: Date): Promise<void> {
    const outcomes = await this.store.listRecentAttemptOutcomes(new Date(now.getTime() - 90_000));
    const events = outcomes.map((row) => ({
      node: row.node,
      source: row.provider,
      at: row.finished_at,
      timeout: row.result_class === "unknown",
    }));
    const decision = evaluateBusinessTimeouts(events, now);
    for (const item of decision.pauseSource) {
      await this.store.upsertHealth({
        node: item.node,
        scope: `source:${item.source}`,
        health: {
          node: item.node,
          state: "cooldown",
          failure_count: 1,
          healthy_since: null,
          blocked_until: item.until,
          trial_id: null,
          last_success: null,
          observed_at: now,
        },
        seq: await this.nextHealthSeq(item.node, `source:${item.source}`),
        last_error: { reason: "business_timeout_pause", source: item.source },
      });
      await this.store.createEventWithDeliveries({
        kind: "node_isolated",
        target: `${item.node}:${item.source}`,
        phase: "source_paused",
        severity: "warning",
        summary: { node: item.node, reason: "business_timeout_pause", source: item.source, at: now.toISOString() },
        channels: ["email", "telegram"],
        destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
        now,
      });
    }
    for (const item of decision.isolateNode) {
      const current = (await this.store.getHealth(item.node))[0];
      await this.store.upsertHealth({
        node: item.node,
        health: {
          node: item.node,
          state: "isolated",
          failure_count: 1,
          healthy_since: null,
          consecutive_successes: 0,
          blocked_until: item.until,
          trial_id: null,
          last_success: current?.last_success ?? null,
          observed_at: now,
        },
        seq: await this.nextHealthSeq(item.node, "node"),
        last_error: { reason: "business_timeout_isolate" },
      });
      await this.store.createEventWithDeliveries({
        kind: "node_isolated",
        target: item.node,
        phase: "business_isolated",
        severity: "error",
        summary: { node: item.node, reason: "business_timeout_isolate", at: now.toISOString() },
        channels: ["email", "telegram"],
        destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
        now,
      });
    }
  }

  private async maybeRunSlowProbe(now: Date): Promise<void> {
    const health = await this.store.getHealth();
    const b = health.find((item) => item.node === "B");
    const c = health.find((item) => item.node === "C");
    const bothTimeout = this.regularTimedOut.B && this.regularTimedOut.C;
    const noHealthy = (b === undefined || b.state !== "healthy") && (c === undefined || c.state !== "healthy");
    if (!bothTimeout || !noHealthy) {
      this.slowMode = false;
      return;
    }
    if (now.getTime() - this.lastSlowProbeAt < 30_000) return;
    this.lastSlowProbeAt = now.getTime();
    this.slowMode = true;
    for (const node of ["B", "C"] as const) {
      if (!this.regularTimedOut[node]) continue;
      const token = node === "B"
        ? (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "")
        : (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "");
      const baseUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
      if (!baseUrl || !token) continue;
      let ok = false;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        if (typeof timer.unref === "function") timer.unref();
        try {
          const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            signal: controller.signal,
          });
          if (response.ok) {
            const body = await response.json() as { ready?: boolean; node?: string };
            ok = body.ready === true && body.node === node;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch { ok = false; }
      if (ok) {
        const current = (await this.store.getHealth(node))[0];
        await this.store.upsertHealth({
          node,
          health: {
            node,
            state: "healthy",
            failure_count: 0,
            healthy_since: now,
            consecutive_successes: 1,
            blocked_until: null,
            trial_id: `slow-${node}-${now.getTime()}`,
            last_success: now,
            observed_at: now,
            slow_mode: true,
            slow_trial_ok: true,
          },
          seq: await this.nextHealthSeq(node, "node"),
          last_error: { reason: "slow_probe_success" },
        });
        break;
      }
    }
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
      const observedAt = match.last_valid_observed_at;
      const ageS = observedAt !== null
        ? Math.max(0, Math.floor((now.getTime() - observedAt.getTime()) / 1000))
        : match.freshness_since !== null
          ? Math.max(0, Math.floor((now.getTime() - match.freshness_since.getTime()) / 1000))
          : 0;
      if (observedAt !== null && ageS < this.config.freshness_t2_s) {
        await this.store.resolveEvent("data_delayed", match.match_id, { age_s: ageS, at: now.toISOString() }, now);
        await this.store.resolveEvent("data_critical", match.match_id, { age_s: ageS, at: now.toISOString() }, now);
        continue;
      }
      if (observedAt === null && ageS < this.config.freshness_t2_s) {
        continue;
      }
      if (ageS >= this.config.freshness_t3_s) {
        await this.store.resolveEvent("data_delayed", match.match_id, { age_s: ageS, at: now.toISOString() }, now);
        await this.store.createEventWithDeliveries({
          kind: "data_critical",
          target: match.match_id,
          phase: "critical",
          severity: "critical",
          summary: { age_s: ageS, threshold_s: this.config.freshness_t3_s, at: now.toISOString() },
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      } else if (ageS >= this.config.freshness_t2_s) {
        await this.store.createEventWithDeliveries({
          kind: "data_delayed",
          target: match.match_id,
          phase: "delayed",
          severity: "warning",
          summary: { age_s: ageS, threshold_s: this.config.freshness_t2_s, at: now.toISOString() },
          channels: ["email", "telegram"],
          destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
          now,
        });
      }
    }
  }

  async runCommandOnce(): Promise<void> {
    const now = this.now();
    const commands = await this.store.claimCommands(now, 5, this.instanceId);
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
          seq: await this.nextHealthSeq(target, "node"),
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
        const probeOne = async (node: CollectorNode): Promise<boolean> => {
          const token = node === "B"
            ? (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "")
            : (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "");
          const baseUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
          if (!baseUrl || !token) return false;
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), this.config.probe_timeout_s * 1000);
            if (typeof timer.unref === "function") timer.unref();
            try {
              const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}` },
                signal: controller.signal,
              });
              return response.ok;
            } finally {
              clearTimeout(timer);
            }
          } catch {
            return false;
          }
        };
        if (target === "all") {
          const [b, c] = await Promise.all([probeOne("B"), probeOne("C")]);
          await this.store.finishCommand(command.command_id, b || c ? "succeeded" : "failed", { B: b, C: c, readonly: true });
          return;
        }
        const node = target as CollectorNode;
        const success = await probeOne(node);
        await this.store.finishCommand(command.command_id, success ? "succeeded" : "failed", { node, ready: success, readonly: true });
        return;
      }
      case "drill": {
        const route = await this.store.getRoute();
        const cHealth = (await this.store.getHealth("C"))[0];
        if (route.drill_state !== null && now < new Date(route.drill_state.until)) {
          if (route.drill_state.command_id === command.command_id) {
            await this.store.extendCommandLease(command.command_id, this.instanceId, new Date(new Date(route.drill_state.until).getTime() + 60_000));
            return;
          }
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
        await this.store.extendCommandLease(command.command_id, this.instanceId, new Date(new Date(drill.until).getTime() + 60_000));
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
        const matchId = String(actionParams.match_id);
        const result = await this.store.confirmKickoff({
          match_id: matchId,
          actual_start_at: new Date(String(actionParams.actual_utc)),
          timezone: String(actionParams.timezone),
          source: String(actionParams.evidence_source),
          evidence_ref: String(actionParams.evidence_ref),
          reason: command.reason,
          operator: command.actor,
          expected_version: Number(actionParams.expected_evidence_version),
          now,
        });
        if (!result.ok) {
          await this.store.finishCommand(command.command_id, "failed", result as unknown as Record<string, unknown>);
          return;
        }
        try {
          const supplemental = result.supplemental_prediction_ids ?? [];
          if (supplemental.length > 0 && this.settleRestoredPredictions !== null) {
            await this.settleRestoredPredictions({ match_id: matchId, prediction_ids: supplemental, now });
          }
          if (this.rebuildAfterKickoff !== null) {
            await this.rebuildAfterKickoff({
              match_id: matchId,
              affected_user_ids: result.affected_user_ids ?? [],
              period_key: result.period_key ?? null,
            });
          }
          await this.store.setEligibilityState(matchId, "clear", result.evidence_version);
        } catch (error) {
          await this.store.finishCommand(command.command_id, "failed", { error: redactError(error), evidence_version: result.evidence_version });
          return;
        }
        const event = await this.store.createEventWithDeliveries({
          kind: "early_start_cancelled",
          target: matchId,
          phase: "cancelled",
          severity: "warning",
          summary: {
            match_id: matchId,
            cancelled_count: result.cancelled_count ?? 0,
            actual_start_at: String(actionParams.actual_utc),
            incident_id: matchId,
          },
          channels: ["email", "telegram"],
          destinations: {
            email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
            telegram: "telegram",
          },
          now,
        });
        void event;
        await this.store.finishCommand(command.command_id, "succeeded", result as unknown as Record<string, unknown>);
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
    const event = await this.store.getEvent(delivery.event_id);
    if (event === undefined || event === null) {
      await this.store.finishDelivery({
        event_id: delivery.event_id,
        phase_seq: delivery.phase_seq,
        channel: delivery.channel,
        owner: this.instanceId,
        status: "exhausted",
        error: { message: "event_missing" },
      });
      return;
    }
    const recovered = event.resolved_at !== null;
    const template = recovered
      ? "recovery"
      : NOTIFY_TEMPLATES[event.kind] !== undefined ? event.kind : "recovery";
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
          delivery_id: delivery.delivery_id,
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
      if (permanent && delivery.channel === "telegram" && this.sendEmail !== null) {
        try {
          await this.sendEmail({
            to: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email",
            subject: "Football Telegram 投递失败告警",
            text: `event_id=${delivery.event_id} 渠道 telegram 重试 4 次失败，请检查 Bot 配置`,
          });
        } catch { /* 防递归，忽略 */ }
      }
      await this.store.finishDelivery({
        event_id: delivery.event_id,
        phase_seq: delivery.phase_seq,
        channel: delivery.channel,
        owner: this.instanceId,
        status: permanent ? "exhausted" : "failed",
        ...(permanent ? {} : { next_at: new Date(now.getTime() + retryDelayMs(tries)) }),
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
        ? (this.env.RELAY_C_TOKEN ?? "")
        : (this.env.RELAY_B_TOKEN ?? "");
      if (!baseUrl || !token) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      if (typeof timer.unref === "function") timer.unref();
      let response: Response;
      try {
        response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/notify`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(envelope),
          signal: controller.signal,
          redirect: "error",
        });
      } catch (error) {
        lastError = error;
        const name = error instanceof Error ? error.name : "";
        const causeCode = typeof error === "object" && error !== null && "cause" in error
          ? String((error as { cause?: { code?: unknown } }).cause?.code ?? "")
          : "";
        const connectionFailure = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|CERT_|DEPTH_ZERO)/i.test(causeCode)
          || /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/i.test(typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code ?? "") : "");
        if (connectionFailure && name !== "AbortError") continue;
        throw error;
      } finally {
        clearTimeout(timer);
      }
      if (response.status === 200) return;
      let body: { execution?: string } | null = null;
      try { body = await response.json() as { execution?: string }; } catch { body = null; }
      if ([400, 401, 403, 422, 429, 503].includes(response.status) && body?.execution === "none") {
        lastError = new Error(`relay ${node} rejected with ${response.status}`);
        continue;
      }
      throw new Error(`relay ${node} unknown result ${response.status}`);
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
    if (await this.store.getDaily(reportDate) !== null) return;
    const dayStartBj = new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth(), prev.getUTCDate()) - 8 * 3600_000);
    const dayEndBj = new Date(dayStartBj.getTime() + 86_400_000);
    const stats = await this.store.dailyTaskStats(dayStartBj, dayEndBj);
    const raw = await this.store.getStatusRaw();
    const snapshot = {
      generated_at: now.toISOString(),
      route: raw.route.active_node,
      config_version: raw.config.version,
      events: raw.events.length,
      backups: raw.backups.map((item) => ({ target: item.target, recoverable_at: item.recoverable_at?.toISOString() ?? null })),
      success_rate: stats.success_rate,
      samples: stats.total,
      note: stats.total === 0 ? "无样本" : null,
    };
    const delayed = hour > 9 || minute >= 5;
    await this.store.withTransaction(async (tx) => {
      if (await tx.getDaily(reportDate) !== null) return;
      const event = await tx.openEvent({
        kind: "daily_report",
        target: reportDate,
        phase: "daily",
        severity: "info",
        summary: { report_date: reportDate, snapshot, delayed },
        now,
      });
      const inserted = await tx.insertDaily(reportDate, event.event_id, snapshot);
      if (inserted) {
        await tx.createDeliveries(event, ["telegram"], { telegram: "telegram" }, now);
      }
    });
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
  const ledger = new CollectorLedger(query, schema);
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
  const statsRebuild = new RebuildUserStatsService(repo, null);
  const rankingRebuild = new RebuildPeriodRankingsService(repo);
  await ledger.reconcileExpiredAttempts(new Date());
  const daemon = new OpsDaemon({
    store,
    env,
    recheckMatch: async (matchId) => { await syncMatchNow(matchId, new Date()); },
    rebuildAfterKickoff: async ({ affected_user_ids, period_key }) => {
      const now = new Date();
      for (const userId of affected_user_ids) {
        await statsRebuild.rebuildUserStats(userId, now);
      }
      if (period_key !== null) {
        await rankingRebuild.rebuildPeriodRankings(PeriodType.Week, period_key, now);
      }
      for (const board of ["career", "strength", "season"] as const) {
        await rankingRebuild.rebuildBoardSnapshot(board as never, now);
      }
    },
    settleRestoredPredictions: (input) => settleRestoredUnbookedPredictions(repo, input),
    runCValidation: async ({ provider: sourceId }) => {
      const remote = provider.remoteClient;
      if (remote === null || !remote.hasNode("C")) return false;
      const sources = loadProviderSources(env);
      const source = sources.sources.find((item) => item.source_id === sourceId);
      const league = source?.leagues[0];
      if (source === undefined || league === undefined) return false;
      const keyRef = source.key_refs?.[0] ?? source.api_keys[0]?.key_id ?? null;
      if (keyRef === null) return false;
      const reservedAt = new Date();
      const reservation = await provider.providerBudget.acquireRemote(
        source.source_id,
        SyncJobType.PostFinishVerify,
        reservedAt,
        keyRef,
        league.league_id,
        1,
      );
      if (!reservation.allowed) return false;
      let execution: "none" | "started" | "complete" | "unknown" = "none";
      let calls: number | null = 0;
      try {
        const request = buildCollectorRequest({
          node: "C",
          provider: sourceId as never,
          keyRef,
          job: "verify",
          maxCalls: 1,
          query: {
            league: {
              league_id: league.league_id,
              source_league_ref: league.source_league_ref,
              season_ref: league.season_ref,
            },
            mode: "season",
          },
        });
        const response = await remote.collect("C", "/internal/v1/fixtures", request);
        execution = response.execution;
        calls = response.calls;
        return response.ok === true && execution !== "none";
      } catch (error) {
        if (typeof error === "object" && error !== null && "collectorExecution" in error) {
          const tagged = error as { collectorExecution?: "none" | "started" | "complete" | "unknown"; collectorCalls?: number | null };
          execution = tagged.collectorExecution ?? "unknown";
          calls = tagged.collectorCalls ?? null;
        }
        throw error;
      } finally {
        if (execution === "none") {
          await provider.providerBudget.releaseRemote(reservation.buckets, reservation.reserved);
        } else if (execution !== "unknown" && calls !== null) {
          await provider.providerBudget.releaseRemote(reservation.buckets, Math.max(0, reservation.reserved - calls));
        }
      }
    },
  });
  await daemon.prepare();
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
