
import { createHash } from "node:crypto";
import { newUuid } from "../domain/ids.js";
import { OPS_CONFIG_DEFAULTS, opsConfigDigest, validateOpsConfigPatch, type OpsConfig } from "./config-defaults.js";
import { OpsStore, type OpsCommandRow, type OpsDeliveryRow, type OpsEventRow } from "./store.js";
import { LocalRouteSelector, OpsConfigSnapshotManager, type RouteDispatchSink } from "./route-selector.js";
import {
  applyProbeOutcome,
  claimRecoveryTrial,
  evaluateBusinessTimeouts,
  isHangAttempt,
  isHealthManuallyDisabled,
  selectCValidationTask,
  selectRouteNode,
  type NodeCandidate,
  type NodeHealth,
  type RouteMode,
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
import { installCollectedResultLedger } from "../application/collected-apply.js";
import { replayApplicableCollectedResults } from "../application/collected-replay.js";
import { createDueMatchFallbackObserver } from "../application/due-match-observer.js";
import { createDueMatchPollFreeze } from "../application/due-match-poll-run.js";
import { createActualStartOps, drainKickoffFollowupJobs, type ActualStartRuntime } from "../application/actual-start-ops.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collectClockOffset, evaluateClockOffset } from "./clock.js";
import { checkTlsCertificate, urlHostPort } from "./tls-check.js";
import { loadProviderSources } from "../provider/sources.js";
import { settleRestoredUnbookedPredictions } from "../application/kickoff-supplemental-settlement.js";
import { buildCollectorRequest } from "../provider/remote-client.js";
import { collectorLeagueMappingDigest, COLLECTOR_PARSER_VERSION } from "../collector/config.js";
import { OPS_CONFIG_DEFAULTS as DEFAULTS } from "./config-defaults.js";
import {
  MAIN_LOG_QUEUE_LIMITS,
  closeMainLoggerBounded,
  createMainLogger,
  formatMainLogConfigError,
  resolveConfiguredMainLogService,
  type MainLogger,
} from "../shared/main-logging.js";
import { isMainModule, writeSafeStartupFailure } from "../shared/service-logging.js";

export interface OpsDaemonOptions {
  store: OpsStore;
  env: Record<string, string | undefined>;
  log?: (entry: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  monoNow?: () => number;
  sendEmail?: EmailSender;
  recheckMatch?: (matchId: string) => Promise<void>;
  rebuildAfterKickoff?: (input: { match_id: string; affected_user_ids: string[]; period_key: string | null; evidence_version?: number | null }) => Promise<void>;
  settleRestoredPredictions?: (input: { match_id: string; prediction_ids: readonly string[]; now: Date; evidence_version?: number | null }) => Promise<void>;
  reconcileCollector?: (now: Date) => Promise<void>;
  replayCollected?: (now: Date) => Promise<void>;
  drainKickoffFollowups?: (now: Date) => Promise<void>;
  pruneTerminalCollectorRecords?: (now: Date) => Promise<number>;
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
  private readonly monoNow: () => number;
  private readonly store: OpsStore;
  private readonly env: Record<string, string | undefined>;
  private readonly sendEmail: EmailSender | null;
  private readonly recheckMatch: ((matchId: string) => Promise<void>) | null;
  private readonly rebuildAfterKickoff: ((input: { match_id: string; affected_user_ids: string[]; period_key: string | null; evidence_version?: number | null }) => Promise<void>) | null;
  private readonly settleRestoredPredictions: ((input: { match_id: string; prediction_ids: readonly string[]; now: Date; evidence_version?: number | null }) => Promise<void>) | null;
  private readonly reconcileCollector: ((now: Date) => Promise<void>) | null;
  private readonly replayCollected: ((now: Date) => Promise<void>) | null;
  private readonly drainKickoffFollowups: ((now: Date) => Promise<void>) | null;
  private readonly pruneTerminalCollectorRecords: ((now: Date) => Promise<number>) | null;
  private readonly build: string;
  private readonly configManager: OpsConfigSnapshotManager;
  private config: OpsConfig = { ...OPS_CONFIG_DEFAULTS };
  private configVersion = 0;
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  readonly abort = new AbortController();
  private busy = new Set<string>();
  private healthSeq = 0;
  private lastProbeAt = 0;
  private slowMode = false;
  private lastSlowProbeAt = 0;
  private regularTimedOut: Record<"B" | "C", boolean> = { B: false, C: false };
  private lastClockCheck = 0;
  private clockBadRounds = 0;
  private lastClockOffsetMs: number | null = null;
  private clockAlertActive = false;
  private readonly tlsCheckedAt = new Map<string, number>();
  private expectedMappingDigest: string | null | undefined;
  private lastProcessPruneDate: string | null = null;
  private lastCollectorMaintenanceAt = 0;
  private lastCollectorPruneDate: string | null = null;

  constructor(options: OpsDaemonOptions) {
    this.store = options.store;
    this.env = options.env;
    this.log = options.log ?? ((entry) => {
      const safe = { ...entry };
      delete safe.message;
      delete safe.stack;
      delete safe.error_message;
      console.log(JSON.stringify(safe));
    });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.instanceId = options.instanceId ?? (options.env.INVOCATION_ID?.trim() || newUuid());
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
    this.reconcileCollector = options.reconcileCollector ?? null;
    this.replayCollected = options.replayCollected ?? null;
    this.drainKickoffFollowups = options.drainKickoffFollowups ?? null;
    this.pruneTerminalCollectorRecords = options.pruneTerminalCollectorRecords ?? null;
    this.configManager = new OpsConfigSnapshotManager({
      loadLatestConfig: () => typeof this.store.getLatestRawConfig === "function"
        ? this.store.getLatestRawConfig()
        : this.store.getLatestConfig(),
      refreshIntervalMs: 15_000,
      now: this.now,
      log: this.log,
    });
  }

  async refreshConfig(): Promise<void> {
    const snap = await this.configManager.refresh(true);
    this.config = { ...snap.body };
    this.configVersion = snap.version;
  }

  async heartbeat(): Promise<void> {
    const snap = await this.configManager.refresh();
    this.config = { ...snap.body };
    this.configVersion = snap.version;
    const now = this.now();
    if (this.env.FOOTBALL_CLOCK_CHECK === "true" && now.getTime() - this.lastClockCheck >= 60_000) {
      this.lastClockCheck = now.getTime();
      try {
        const exec = promisify(execFile);
        const result = await collectClockOffset(async (cmd, args) => {
          const output = await exec(cmd, args, { timeout: 2000 });
          return String(output.stdout ?? "");
        });
        this.lastClockOffsetMs = result.offset_ms;
        const bad = !result.synced || result.offset_ms === null || Math.abs(result.offset_ms) > 1000;
        if (bad) {
          this.clockBadRounds += 1;
          const abs = result.offset_ms === null ? 1001 : Math.abs(result.offset_ms);
          const evaluation = evaluateClockOffset(abs, this.clockBadRounds);
          const level = abs > 5000 ? "critical" : "warning";
          const alert = this.clockBadRounds >= 2 || level === "critical";
          if (alert) {
            this.clockAlertActive = true;
            await this.store.createEventWithDeliveries({
              kind: "clock_offset",
              target: "A",
              phase: level,
              severity: level === "critical" ? "critical" : "warning",
              summary: {
                node: "A",
                offset_ms: this.lastClockOffsetMs,
                level,
                synced: result.synced,
                source: result.source,
                ...(level === "critical" ? { evidence_pending: true } : {}),
                at: now.toISOString(),
              },
              channels: ["email", "telegram"],
              destinations: { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" },
              now,
            });
          }
        } else if (result.synced && result.offset_ms !== null && Math.abs(result.offset_ms) <= 1000) {
          this.clockBadRounds = 0;
          this.clockAlertActive = false;
          await this.store.resolveEvent("clock_offset", "A", {
            node: "A",
            offset_ms: this.lastClockOffsetMs,
            at: now.toISOString(),
          }, now);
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
      const tlsKey = `${target.host}:${target.port}`;
      const last = this.tlsCheckedAt.get(tlsKey) ?? 0;
      if (now.getTime() - last < 86_400_000) continue;
      try {
        const cert = await checkTlsCertificate(target.host, target.port, this.config.probe_timeout_s * 1000, now);
        this.tlsCheckedAt.set(tlsKey, now.getTime());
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
      const code = typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "OPS_LOOP_FAILED";
      this.log({ level: "error", event: "ops_loop_error", loop: key, error_code: code });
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
    if (typeof this.store.releaseExpiredSourceBlocks === "function") {
      await this.store.releaseExpiredSourceBlocks(now).catch(() => []);
    }
    if (typeof this.store.releaseExpiredNodeBlocks === "function") {
      await this.store.releaseExpiredNodeBlocks(now).catch(() => []);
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
    const candidates: NodeCandidate[] = (["B", "C"] as const).map((node) => {
      const nodeHealth = health.find((item) => item.node === node) ?? {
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
        health: nodeHealth,
        disabled: isHealthManuallyDisabled(nodeHealth, now),
      };
    });
    if (refreshed.drill_state !== null) {
      const cState = health.find((item) => item.node === "C");
      const drillTargetUnavailable = cState === undefined
        || isHealthManuallyDisabled(cState, now)
        || cState.state !== "healthy"
        || cState.blocked_until !== null;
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
      await this.store.resolveEvent("both_unavailable", "collectors", {
        reason: selection.reason,
        node: selection.node,
        at: now.toISOString(),
      }, now);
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
    await this.evaluateBackupStatuses(now);
    await this.runCollectorMaintenance(now);
  }

  async runCollectorMaintenance(now: Date = this.now()): Promise<void> {
    if (now.getTime() - this.lastCollectorMaintenanceAt >= 15_000) {
      this.lastCollectorMaintenanceAt = now.getTime();
      if (this.reconcileCollector !== null) {
        await this.reconcileCollector(now).catch((error) => {
          this.log({
            event: "collector_reconcile_failed",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (this.drainKickoffFollowups !== null) {
        await this.drainKickoffFollowups(now).catch((error) => {
          this.log({
            event: "kickoff_followup_drain_failed",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (this.replayCollected !== null) {
        await this.replayCollected(now).catch((error) => {
          this.log({
            event: "collected_result_replay_failed",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    const todayUtc = now.toISOString().slice(0, 10);
    if (this.lastCollectorPruneDate !== todayUtc && this.pruneTerminalCollectorRecords !== null) {
      this.lastCollectorPruneDate = todayUtc;
      await this.pruneTerminalCollectorRecords(now).catch((error) => {
        this.log({
          event: "collector_retention_prune_failed",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  async evaluateBackupStatuses(now: Date): Promise<void> {
    const desiredTargets: Array<{ target: "local" | "cn" | "overseas"; enabled: boolean }> = [
      { target: "local", enabled: true },
      { target: "cn", enabled: this.env.BACKUP_CN_ENABLED === "true" },
      { target: "overseas", enabled: this.env.BACKUP_C_ENABLED === "true" },
    ];
    if (typeof this.store.syncBackupTargets === "function") {
      await this.store.syncBackupTargets(desiredTargets, now);
    }
    const backups = await this.store.getBackupStatuses();
    const evalNow = backups.find((item) => item.db_now instanceof Date)?.db_now ?? now;
    const hasEnvSwitches = this.env.BACKUP_CN_ENABLED !== undefined || this.env.BACKUP_C_ENABLED !== undefined;
    const byTarget = new Map(backups.map((item) => [item.target, item]));
    const resolvedRows = desiredTargets.map(({ target, enabled: envEnabled }) => {
      const existing = byTarget.get(target);
      const effectiveEnabled = target === "local"
        ? true
        : (hasEnvSwitches ? envEnabled : (existing?.enabled === true));
      if (existing !== undefined) {
        return { ...existing, enabled: effectiveEnabled };
      }
      return {
        target,
        enabled: effectiveEnabled,
        base_id: null,
        timeline: null,
        wal_end_lsn: null,
        recoverable_at: null,
        verified_at: null,
        last_error: null,
        stage_errors: {} as Record<string, unknown>,
        bytes: null,
        updated_at: evalNow,
      };
    });

    const destinations = { email: this.env.FOOTBALL_ALERT_RECIPIENT ?? "email", telegram: "telegram" };
    const enabledRemote = resolvedRows.filter((item) => item.target !== "local" && item.enabled);
    if (enabledRemote.length === 0) {
      await this.store.createEventWithDeliveries({
        kind: "backup_broken",
        target: "remote-protection",
        phase: "insufficient",
        severity: "warning",
        summary: { target: "remote-protection", reason: "remote_backup_disabled", at: evalNow.toISOString() },
        channels: ["email", "telegram"],
        destinations,
        now: evalNow,
      });
    } else {
      await this.store.resolveEvent("backup_broken", "remote-protection", { at: evalNow.toISOString() }, evalNow);
    }

    for (const item of resolvedRows) {
      if (item.target !== "local" && !item.enabled) {
        // 禁用目标不参与 RPO 判定，若先前存在告警则关闭。
        await this.store.resolveEvent("backup_broken", item.target, {
          target: item.target,
          reason: "target_disabled",
          at: evalNow.toISOString(),
        }, evalNow);
        continue;
      }
      const stageErrors = item.stage_errors !== undefined && item.stage_errors !== null && typeof item.stage_errors === "object" && !Array.isArray(item.stage_errors)
        ? item.stage_errors
        : {};
      const activeStages = Object.keys(stageErrors).filter((key) => stageErrors[key] !== null && stageErrors[key] !== undefined);
      const hasWalGap = stageErrors.wal_gap !== null && stageErrors.wal_gap !== undefined;
      const hasError = item.last_error !== null || activeStages.length > 0;
      const isInitializing = item.base_id === null && item.recoverable_at === null && !hasError;

      if (isInitializing) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "initializing",
          severity: "warning",
          summary: { target: item.target, reason: "backup_initializing", compliant: false, at: evalNow.toISOString() },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
        continue;
      }
      if (hasWalGap) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "wal_gap",
          severity: "critical",
          summary: { target: item.target, reason: "wal_gap", detail: stageErrors.wal_gap, at: evalNow.toISOString() },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
        continue;
      }
      if (item.base_id === null) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "base_missing",
          severity: "critical",
          summary: { target: item.target, reason: item.last_error?.message ?? "base_missing", at: evalNow.toISOString() },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
        continue;
      }
      if (hasError) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "broken",
          severity: item.target === "local" ? "error" : "critical",
          summary: {
            target: item.target,
            reason: item.last_error?.message ?? "backup_error",
            stages: activeStages,
            at: evalNow.toISOString(),
          },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
        continue;
      }
      if (item.recoverable_at === null) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "rpo_critical",
          severity: "critical",
          summary: { target: item.target, reason: "recoverable_at_missing", at: evalNow.toISOString() },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
        continue;
      }
      const ageS = Math.max(0, Math.floor((evalNow.getTime() - item.recoverable_at.getTime()) / 1000));
      if (ageS > 900) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "rpo_critical",
          severity: "critical",
          summary: {
            target: item.target,
            reason: "rpo_exceeded_900s",
            age_s: ageS,
            recoverable_at: item.recoverable_at.toISOString(),
            at: evalNow.toISOString(),
          },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
      } else if (ageS > 300) {
        await this.store.createEventWithDeliveries({
          kind: "backup_broken",
          target: item.target,
          phase: "rpo_warning",
          severity: "warning",
          summary: {
            target: item.target,
            reason: "rpo_exceeded_300s",
            age_s: ageS,
            recoverable_at: item.recoverable_at.toISOString(),
            at: evalNow.toISOString(),
          },
          channels: ["email", "telegram"],
          destinations,
          now: evalNow,
        });
      } else {
        await this.store.resolveEvent("backup_broken", item.target, {
          target: item.target,
          age_s: ageS,
          recoverable_at: item.recoverable_at.toISOString(),
          at: evalNow.toISOString(),
        }, evalNow);
      }
    }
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

  private fetchSignal(timeoutMs: number): { signal: AbortSignal; cancel: () => void } {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const signal = AbortSignal.any([this.abort.signal, timeoutController.signal]);
    return { signal, cancel: () => clearTimeout(timer) };
  }

  private async nextHealthSeq(node: CollectorNode, scope = "node"): Promise<number> {
    const current = await this.store.getHealthSeq(node, scope);
    this.healthSeq = Math.max(this.healthSeq, current);
    return current + 1;
  }

  private async probeNodes(now: Date): Promise<void> {
    const probeStartMonoMs = this.monoNow();
    const probedNodes = new Set<"B" | "C">();
    const outcomes = new Map<"B" | "C", "success" | "failed">();
    try {
      if (typeof this.store.releaseExpiredNodeBlocks === "function") {
        await this.store.releaseExpiredNodeBlocks(now).catch(() => []);
      }
      await Promise.all((["B", "C"] as const).map(async (node) => {
        if (this.abort.signal.aborted) return;
        const token = node === "B"
          ? (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "")
          : (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "");
        const baseUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
        const allNodeHealth = typeof this.store.listHealthAll === "function"
          ? await this.store.listHealthAll(node)
          : await this.store.getHealth(node);
        const existingRow = allNodeHealth.find((item) => item.scope === undefined || item.scope === "node");
        const expectedNodeSeq = existingRow?.seq ?? 0;
        const expectedKeySeqs = new Map<string, number>();
        for (const item of allNodeHealth) {
          if (item.scope !== undefined && item.scope.startsWith("key:")) {
            expectedKeySeqs.set(item.scope, item.seq ?? 0);
          }
        }
        const existing: NodeHealth = existingRow ?? {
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
          probedNodes.add(node);
          try {
            const ready = this.fetchSignal(this.config.probe_timeout_s * 1000);
            try {
              const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                signal: ready.signal,
                redirect: "error",
              });
              if (response.ok) {
                const body = await response.json() as { node?: string; protocol?: number; ready?: boolean };
                success = body.ready === true && body.node === node && body.protocol === 1;
                if (!success) errorSummary = { reason: "readyz_mismatch" };
                if (success && !this.abort.signal.aborted) {
                  const statusSignal = this.fetchSignal(this.config.probe_timeout_s * 1000);
                  let statusResponse: Response | null = null;
                  try {
                    statusResponse = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/status`, {
                      method: "GET",
                      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                      signal: statusSignal.signal,
                      redirect: "error",
                    });
                  } catch {
                    statusResponse = null;
                  } finally {
                    statusSignal.cancel();
                  }
                  if (statusResponse === null) {
                    success = false;
                    errorSummary = { reason: "status_unavailable" };
                  } else if (!statusResponse.ok) {
                    success = false;
                    errorSummary = { reason: "status_unavailable", status: statusResponse.status };
                  } else {
                    const status = await statusResponse.json() as {
                      node?: string;
                      protocol?: number;
                      build?: string;
                      config_digest?: string;
                      instance_id?: string;
                      boot_id?: string;
                      keys?: Array<{ key_ref?: string; fingerprint?: string }>;
                      league_mapping_digest?: string;
                      parser_version?: string;
                    };
                    const validIdentity = status.node === node && status.protocol === 1;
                    const hasMappingDigest = typeof status.league_mapping_digest === "string" && status.league_mapping_digest.trim().length > 0;
                    const hasParserVersion = typeof status.parser_version === "string" && status.parser_version.trim().length > 0;
                    if (!validIdentity) {
                      success = false;
                      errorSummary = {
                        reason: "status_identity_mismatch",
                        expected_node: node,
                        actual_node: status.node ?? null,
                        actual_protocol: status.protocol ?? null,
                      };
                    } else if (!hasMappingDigest) {
                      success = false;
                      errorSummary = { reason: "league_mapping_missing" };
                    } else if (!hasParserVersion) {
                      success = false;
                      errorSummary = { reason: "parser_version_missing" };
                    } else {
                      const receiveAt = this.now();
                      const instanceId = typeof status.instance_id === "string" && status.instance_id.trim().length > 0
                        ? status.instance_id.trim()
                        : `remote-${node.toLowerCase()}`;
                      const rawBootId = typeof status.boot_id === "string" ? status.boot_id.trim() : "";
                      const bootId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawBootId)
                        ? rawBootId
                        : (node === "B" ? "00000000-0000-4000-8000-00000000000b" : "00000000-0000-4000-8000-00000000000c");
                      await this.store.upsertProcess({
                        node,
                        role: "collector",
                        instance_id: instanceId,
                        boot_id: bootId,
                        heartbeat_at: receiveAt,
                        applied_version: null,
                        next_wake_at: null,
                        tick_started_at: null,
                        build: typeof status.build === "string" && status.build.trim().length > 0 ? status.build : null,
                        protocol: status.protocol ?? 1,
                        config_digest: typeof status.config_digest === "string" && status.config_digest.trim().length > 0 ? status.config_digest : null,
                        clock_offset_ms: null,
                      });
                      const expectedDigest = this.getExpectedMappingDigest();
                      if (expectedDigest !== null && status.league_mapping_digest !== expectedDigest) {
                        success = false;
                        errorSummary = { reason: "league_mapping_mismatch", expected: expectedDigest, actual: status.league_mapping_digest };
                      }
                      if (status.parser_version !== COLLECTOR_PARSER_VERSION) {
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
                        const keyScope = `key:${keyRef}`;
                        const keyHealth: NodeHealth = {
                          node,
                          state: matched ? "healthy" : "config_mismatch",
                          failure_count: matched ? 0 : 1,
                          healthy_since: matched ? now : null,
                          blocked_until: null,
                          trial_id: null,
                          last_success: matched ? now : null,
                          observed_at: now,
                        };
                        const keyError = matched ? null : {
                          reason: actualFp === undefined ? "key_unknown" : "key_fingerprint_mismatch",
                          key_ref: keyRef,
                        };
                        const expectedKeySeq = expectedKeySeqs.get(keyScope) ?? 0;
                        const keyWrite = typeof this.store.updateProbeHealth === "function"
                          ? await this.store.updateProbeHealth({ node, scope: keyScope, expectedSeq: expectedKeySeq, health: keyHealth, now, last_error: keyError })
                          : { updated: await this.store.upsertHealth({ node, scope: keyScope, health: keyHealth, seq: await this.nextHealthSeq(node, keyScope), last_error: keyError }), current: null };
                        if (keyWrite.updated && !matched) {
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
                }
              } else {
                errorSummary = { status: response.status };
              }
            } finally {
              ready.cancel();
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const aborted = error instanceof Error && (error.name === "AbortError" || /abort|timeout/i.test(message));
            errorSummary = { ...redactError(error), ...(aborted ? { timeout: true, reason: "probe_timeout" } : {}) };
          }
          outcomes.set(node, success ? "success" : "failed");
        } else {
          errorSummary = { reason: "config_missing" };
        }
        const nextHealth = applyProbeOutcome({
          health: existing,
          success,
          now,
          config: this.config,
        });
        const probeWrite = typeof this.store.updateProbeHealth === "function"
          ? await this.store.updateProbeHealth({
              node,
              scope: "node",
              expectedSeq: expectedNodeSeq,
              health: nextHealth,
              now,
              last_error: success ? null : errorSummary,
            })
          : {
              updated: await this.store.upsertHealth({
                node,
                health: nextHealth,
                seq: await this.nextHealthSeq(node, "node"),
                last_error: success ? null : errorSummary,
              }),
              current: null,
            };
        if (!probeWrite.updated) {
          this.log({ event: "probe_cas_conflict_discarded", node, expected_seq: expectedNodeSeq });
          return;
        }
        this.regularTimedOut[node] = !success && errorSummary !== null && (
          String(errorSummary.reason ?? "").includes("timeout") || String(errorSummary.message ?? "").toLowerCase().includes("abort")
        );
        if (success) this.slowMode = false;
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
    } finally {
      const count = probedNodes.size;
      let successCount = 0;
      for (const node of probedNodes) {
        if (outcomes.get(node) === "success") successCount += 1;
      }
      const failedCount = count - successCount;
      const status = count === 0
        ? "skipped"
        : failedCount === 0
          ? "complete"
          : successCount > 0
            ? "partial"
            : "failed";
      const durationMs = Math.max(0, Math.round((this.monoNow() - probeStartMonoMs) * 1000) / 1000);
      this.log({ level: "debug", event: "ops_probe_summary", count, status, duration_ms: durationMs });
    }
  }

  private async evaluateRecoveryTrials(now: Date): Promise<void> {
    const health = await this.store.getHealth();
    for (const node of ["B", "C"] as const) {
      const current = health.find((item) => item.node === node);
      if (current === undefined || isHealthManuallyDisabled(current, now) || current.state !== "isolated" || current.trial_id !== null) continue;
      const other = health.find((item) => item.node !== node);
      const otherAvailable = other !== undefined && !isHealthManuallyDisabled(other, now) && other.state === "healthy";
      if (otherAvailable) {
        const stable = current.healthy_since !== null
          && now.getTime() - current.healthy_since.getTime() >= this.config.stable_recovery_s * 1000;
        if ((current.consecutive_successes ?? 0) < 5 || !stable) continue;
      }
      const trial = claimRecoveryTrial(current, newUuid(), otherAvailable, now);
      if (!trial.granted || trial.health.trial_id === null) continue;
      if (typeof this.store.grantRecoveryTrial === "function") {
        await this.store.grantRecoveryTrial(node, current.seq ?? 0, trial.health.trial_id, now);
      } else {
        await this.store.upsertHealth({
          node,
          health: trial.health,
          seq: await this.nextHealthSeq(node, "node"),
          last_error: { reason: "recovery_trial_claimed" },
        });
      }
    }
  }

  private async evaluateCValidation(now: Date): Promise<void> {
    const cHealth = (await this.store.getHealth("C"))[0];
    if (cHealth === undefined || isHealthManuallyDisabled(cHealth, now) || cHealth.state !== "healthy") return;
    const tasks = await this.store.listQueuedTasks(50);
    const due = tasks.filter((task) => task.due_at.getTime() <= now.getTime());
    const sources = loadProviderSources(this.env);
    const allowed = new Set<string>(
      sources.sources
        .filter((source) => source.leagues.some((league) =>
          Object.values(league.roles).some((role) => role !== "archive_only" && role !== "disabled")))
        .map((source) => source.source_id),
    );
    const marked = new Set<string>();
    for (const task of due) {
      if (!allowed.has(task.provider) || marked.has(task.provider)) continue;
      marked.add(task.provider);
      await this.store.markCValidationDue(task.provider, now);
    }
  }

  private async evaluateBusinessTimeouts(now: Date): Promise<void> {
    const outcomes = await this.store.listRecentAttemptOutcomes(new Date(now.getTime() - 90_000));
    const allHealth = await this.store.listHealthAll();
    const nodeHealth = new Map<CollectorNode, NodeHealth>();
    const sourceHealth = new Map<string, NodeHealth>();
    for (const item of allHealth) {
      const scope = (item as NodeHealth & { scope?: string }).scope ?? "node";
      if (scope === "node") nodeHealth.set(item.node, item);
      else if (scope.startsWith("source:")) sourceHealth.set(`${item.node}|${scope.slice("source:".length)}`, item);
    }
    const events = outcomes.map((row) => {
      const source = sourceHealth.get(`${row.node}|${row.provider}`);
      const node = nodeHealth.get(row.node);
      const lastIsolated = source?.last_isolated_at ?? node?.last_isolated_at ?? null;
      // 只有真实超时（上游超时或客户端定时器）进入假死统计；
      // 连接拒绝、协议错误和进程重启未知一律不算。
      const timeout = row.timed_out === true;
      return {
        node: row.node,
        source: row.provider,
        at: row.finished_at,
        timeout,
        attempt_id: row.attempt_id,
        result_class: row.result_class,
        end_reason: row.end_reason,
        last_isolated_at: lastIsolated,
      };
    });
    const decision = evaluateBusinessTimeouts(events, now);
    for (const item of decision.pauseSource) {
      const key = `${item.node}|${item.source}`;
      const existingSource = sourceHealth.get(key);
      if (isHealthManuallyDisabled(existingSource ?? { state: "unknown", blocked_until: null }, now)) continue;
      if (existingSource?.blocked_until !== null && existingSource?.blocked_until !== undefined && now < existingSource.blocked_until) continue;
      // 只有真正参与假死判定的 timeout 尝试才可写入 last_hang_attempt_id；
      // 非 timeout 尝试（同节点其它来源）不得覆盖或触发重复隔离。
      const latest = [...events]
        .filter((event) => event.node === item.node && event.source === item.source && isHangAttempt(event))
        .sort((a, b) => b.at.getTime() - a.at.getTime() || String(b.attempt_id ?? "").localeCompare(String(a.attempt_id ?? "")))[0];
      const prevHangId = existingSource?.last_hang_attempt_id ?? existingSource?.last_error?.last_hang_attempt_id;
      if (prevHangId !== undefined
        && prevHangId !== null
        && latest?.attempt_id !== undefined
        && String(prevHangId) === latest.attempt_id) continue;
      const written = typeof this.store.applyBusinessTimeoutPause === "function"
        ? await this.store.applyBusinessTimeoutPause({
            node: item.node,
            source: item.source,
            until: item.until,
            now,
            lastHangAttemptId: latest?.attempt_id ?? null,
          })
        : await this.store.upsertHealth({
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
              last_isolated_at: now,
              ...(latest?.attempt_id !== undefined ? { last_hang_attempt_id: latest.attempt_id } : {}),
            },
            seq: await this.nextHealthSeq(item.node, `source:${item.source}`),
            last_error: {
              reason: "business_timeout_pause",
              source: item.source,
              last_hang_attempt_id: latest?.attempt_id ?? null,
              isolated_at: now.toISOString(),
            },
          });
      if (!written) continue;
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
      const current = nodeHealth.get(item.node);
      if (isHealthManuallyDisabled(current ?? { state: "unknown", blocked_until: null }, now)) continue;
      if (current?.state === "isolated" && current.blocked_until !== null && now < current.blocked_until) continue;
      const latest = [...events]
        .filter((event) => event.node === item.node && isHangAttempt(event))
        .sort((a, b) => b.at.getTime() - a.at.getTime() || String(b.attempt_id ?? "").localeCompare(String(a.attempt_id ?? "")))[0];
      const prevHangId = current?.last_hang_attempt_id ?? current?.last_error?.last_hang_attempt_id;
      if (prevHangId !== undefined
        && prevHangId !== null
        && latest?.attempt_id !== undefined
        && String(prevHangId) === latest.attempt_id) continue;
      const written = typeof this.store.applyBusinessTimeoutIsolate === "function"
        ? await this.store.applyBusinessTimeoutIsolate({
            node: item.node,
            until: item.until,
            now,
            lastHangAttemptId: latest?.attempt_id ?? null,
          })
        : await this.store.upsertHealth({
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
              last_isolated_at: now,
              ...(latest?.attempt_id !== undefined ? { last_hang_attempt_id: latest.attempt_id } : {}),
            },
            seq: await this.nextHealthSeq(item.node, "node"),
            last_error: {
              reason: "business_timeout_isolate",
              last_hang_attempt_id: latest?.attempt_id ?? null,
              isolated_at: now.toISOString(),
            },
          });
      if (!written) continue;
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
      if (this.abort.signal.aborted) return;
      if (!this.regularTimedOut[node]) continue;
      const before = (await this.store.getHealth(node))[0];
      if (before !== undefined && isHealthManuallyDisabled(before, now)) continue;
      const expectedSeq = before?.seq ?? 0;
      const token = node === "B"
        ? (this.env.COLLECTOR_B_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_B ?? "")
        : (this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "");
      const baseUrl = node === "B" ? this.env.COLLECTOR_B_URL : this.env.COLLECTOR_C_URL;
      if (!baseUrl || !token) continue;
      let ok = false;
      try {
        const ready = this.fetchSignal(12_000);
        try {
          const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            signal: ready.signal,
          });
          if (response.ok) {
            const body = await response.json() as { ready?: boolean; node?: string };
            ok = body.ready === true && body.node === node;
          }
        } finally {
          ready.cancel();
        }
      } catch { ok = false; }
      if (ok) {
        if (typeof this.store.updateSlowProbeHealth === "function") {
          await this.store.updateSlowProbeHealth(node, expectedSeq, now);
        } else {
          const base = before ?? {
            node,
            state: "unknown" as const,
            failure_count: 0,
            healthy_since: null,
            consecutive_successes: 0,
            blocked_until: null,
            trial_id: null,
            last_success: null,
            observed_at: now,
          };
          await this.store.upsertHealth({
            node,
            health: { ...base, slow_mode: true, slow_trial_ok: true, observed_at: now },
            seq: expectedSeq + 1,
            last_error: { reason: "slow_probe_success" },
          });
        }
        break;
      }
    }
  }

  private async finishDrill(route: RouteState, commandId: string, reason: string): Promise<void> {
    if (route.drill_state === null) return;
    const health = await this.store.getHealth(route.drill_state.prev_node);
    const prevHealth = health[0];
    const canRestore = prevHealth !== undefined
      && !isHealthManuallyDisabled(prevHealth, this.now())
      && prevHealth.state === "healthy"
      && prevHealth.blocked_until === null;
    const now = this.now();
    await this.store.finishDrillAtomic({
      commandId,
      restoreActiveNode: canRestore ? route.drill_state.prev_node : route.active_node,
      restoreMode: canRestore ? route.drill_state.prev_mode : route.mode,
      leaseOwner: this.instanceId,
      now,
      reason,
    });
  }

  private async runAgeScan(now: Date): Promise<void> {
    const liveMatches: Array<{ match_id: string; last_valid_observed_at: Date | null; freshness_since: Date | null }> = [];
    if (typeof this.store.listLiveMatchesPage === "function") {
      let afterId: string | null = null;
      const pageSize = 500;
      for (;;) {
        const page = await this.store.listLiveMatchesPage(afterId, pageSize);
        for (const row of page) {
          liveMatches.push({
            match_id: row.match_id,
            last_valid_observed_at: row.last_valid_observed_at,
            freshness_since: row.freshness_since,
          });
        }
        if (page.length < pageSize) break;
        afterId = page[page.length - 1]!._id;
      }
    } else {
      liveMatches.push(...await this.store.listStaleLiveMatches(now));
    }

    const liveMatchIds = new Set<string>();
    for (const match of liveMatches) {
      liveMatchIds.add(match.match_id);
      const observedAt = match.last_valid_observed_at;
      const ageS = observedAt !== null
        ? Math.max(0, Math.floor((now.getTime() - observedAt.getTime()) / 1000))
        : match.freshness_since !== null
          ? Math.max(0, Math.floor((now.getTime() - match.freshness_since.getTime()) / 1000))
          : 0;
      if (observedAt !== null && ageS < this.config.freshness_t2_s) {
        await this.store.resolveEvent("data_delayed", match.match_id, { age_s: ageS, reason: "fresh", at: now.toISOString() }, now);
        await this.store.resolveEvent("data_critical", match.match_id, { age_s: ageS, reason: "fresh", at: now.toISOString() }, now);
        continue;
      }
      if (observedAt === null && ageS < this.config.freshness_t2_s) {
        continue;
      }
      if (ageS >= this.config.freshness_t3_s) {
        if (typeof this.store.closeEvent === "function") {
          await this.store.closeEvent("data_critical", match.match_id, "migrated", { reason: "consolidated_to_data_delayed", at: now.toISOString() }, now);
        }
        await this.store.createEventWithDeliveries({
          kind: "data_delayed",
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

    if (typeof this.store.listOpenEventsByKinds === "function" && typeof this.store.closeEvent === "function") {
      const openFreshness = await this.store.listOpenEventsByKinds(["data_delayed", "data_critical"]);
      const leftLive = openFreshness.filter((evt) => !liveMatchIds.has(evt.target));
      if (leftLive.length > 0) {
        const statuses = typeof this.store.getMatchStatusesByIds === "function"
          ? await this.store.getMatchStatusesByIds(leftLive.map((evt) => evt.target))
          : new Map<string, string>();
        for (const evt of leftLive) {
          const matchStatus = statuses.get(evt.target) ?? null;
          const terminalReason = matchStatus === "finished"
            ? "match_finished"
            : matchStatus === "cancelled"
              ? "match_cancelled"
              : matchStatus === "postponed"
                ? "match_postponed"
                : matchStatus !== null
                  ? "match_status_changed"
                  : "match_not_found";
          await this.store.closeEvent(evt.kind, evt.target, "closed", {
            reason: terminalReason,
            terminal_reason: terminalReason,
            match_status: matchStatus,
            at: now.toISOString(),
          }, now);
        }
      }
    }
  }

  async runCommandOnce(): Promise<void> {
    const now = this.now();
    const commands = await this.store.claimCommands(now, 5, this.instanceId);
    for (const command of commands) {
      if (!command.claim_token) continue;
      try {
        await this.executeCommand(command, now);
      } catch (error) {
        await this.store.finishCommand(
          command.command_id,
          "failed",
          { code: "COMMAND_EXECUTION_ERROR", http_status: 500, error: redactError(error) },
          { owner: this.instanceId, claimToken: command.claim_token },
        );
      }
    }
  }

  private async executeCommand(command: OpsCommandRow, now: Date): Promise<void> {
    // before 保存配置版本、路由快照与 params；由 after/before 审计。
    const actionParams = this.paramsFromCommand(command);
    const lease = { owner: this.instanceId, claimToken: command.claim_token ?? "" };
    const expectedConfigVersion = typeof command.before?.expected_version === "number"
      ? command.before.expected_version
      : typeof command.before?.config_version === "number"
        ? command.before.config_version
        : null;
    switch (command.action) {
      case "set_mode": {
        await this.store.executeSetModeCommandAtomic({
          commandId: command.command_id,
          leaseOwner: lease.owner,
          claimToken: lease.claimToken,
          actor: command.actor,
          reason: command.reason,
          mode: actionParams.mode as RouteMode,
        });
        return;
      }
      case "set_node": {
        const target = actionParams.target as CollectorNode;
        const enabled = actionParams.enabled === true;
        const until = typeof actionParams.until === "string" ? new Date(actionParams.until) : null;
        await this.store.executeSetNodeCommandAtomic({
          commandId: command.command_id,
          leaseOwner: lease.owner,
          claimToken: lease.claimToken,
          actor: command.actor,
          reason: command.reason,
          target,
          enabled,
          until,
        });
        return;
      }
      case "set_source": {
        const target = String(actionParams.target);
        const enabled = actionParams.enabled === true;
        const until = typeof actionParams.until === "string" ? new Date(actionParams.until) : null;
        await this.store.executeSetSourceCommandAtomic({
          commandId: command.command_id,
          leaseOwner: lease.owner,
          claimToken: lease.claimToken,
          actor: command.actor,
          reason: command.reason,
          source: target,
          enabled,
          until,
        });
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
            const ready = this.fetchSignal(this.config.probe_timeout_s * 1000);
            try {
              const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}` },
                signal: ready.signal,
              });
              return response.ok;
            } finally {
              ready.cancel();
            }
          } catch {
            return false;
          }
        };
        if (target === "all") {
          const [b, c] = await Promise.all([probeOne("B"), probeOne("C")]);
          const ok = b || c;
          await this.store.finishCommand(
            command.command_id,
            ok ? "succeeded" : "failed",
            ok ? { B: b, C: c, readonly: true } : { code: "PROBE_FAILED", http_status: 502, B: b, C: c, readonly: true },
            lease,
          );
          return;
        }
        const node = target as CollectorNode;
        const success = await probeOne(node);
        await this.store.finishCommand(
          command.command_id,
          success ? "succeeded" : "failed",
          success ? { node, ready: success, readonly: true } : { code: "PROBE_FAILED", http_status: 502, node, ready: success, readonly: true },
          lease,
        );
        return;
      }
      case "drill": {
        const route = await this.store.getRoute();
        if (route.drill_state !== null && now < new Date(route.drill_state.until)) {
          if (route.drill_state.command_id === command.command_id) {
            await this.store.extendCommandLease(
              command.command_id,
              lease.owner,
              new Date(new Date(route.drill_state.until).getTime() + 60_000),
              lease.claimToken,
            );
            return;
          }
          await this.store.finishCommand(
            command.command_id,
            "failed",
            { code: "DRILL_ALREADY_ACTIVE", http_status: 409, error: "DRILL_ALREADY_ACTIVE" },
            lease,
          );
          return;
        }
        // 事务外预检 C 的 readyz/status 配置摘要与认证；事务内复查状态与 epoch。
        let precheckOk = false;
        try {
          const token = this.env.COLLECTOR_C_TOKEN ?? this.env.COLLECTOR_AUTH_TOKEN_C ?? "";
          const baseUrl = this.env.COLLECTOR_C_URL;
          if (baseUrl && token && !this.abort.signal.aborted) {
            const ready = this.fetchSignal(this.config.probe_timeout_s * 1000);
            const response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/readyz`, {
              method: "GET",
              headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
              redirect: "error",
              signal: ready.signal,
            });
            ready.cancel();
            if (response.ok) {
              const body = await response.json() as { ready?: boolean; node?: string };
              precheckOk = body.ready === true && body.node === "C";
            }
            if (precheckOk && !this.abort.signal.aborted) {
              const statusSignal = this.fetchSignal(this.config.probe_timeout_s * 1000);
              const statusResponse = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/status`, {
                method: "GET",
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                redirect: "error",
                signal: statusSignal.signal,
              });
              statusSignal.cancel();
              if (!statusResponse.ok) precheckOk = false;
              else {
                const status = await statusResponse.json() as { league_mapping_digest?: string; parser_version?: string };
                const expectedDigest = this.getExpectedMappingDigest();
                if (expectedDigest === null || typeof status.league_mapping_digest !== "string" || status.league_mapping_digest !== expectedDigest) precheckOk = false;
                if (status.parser_version !== COLLECTOR_PARSER_VERSION) precheckOk = false;
              }
            }
          }
        } catch { precheckOk = false; }
        const telegramReady = Boolean((this.env.COLLECTOR_C_URL && this.env.RELAY_C_TOKEN) || (this.env.COLLECTOR_B_URL && this.env.RELAY_B_TOKEN));
        const notifyReady = this.sendEmail !== null || telegramReady;
        if (!precheckOk || !notifyReady) return;
        await this.store.executeStartDrillCommandAtomic({
          commandId: command.command_id,
          leaseOwner: lease.owner,
          claimToken: lease.claimToken,
          actor: command.actor,
          expectedEpoch: route.epoch,
        });
        // 保持 running，到期由 finishDrill 结束并写最终结果。
        return;
      }
      case "patch_config": {
        const patch = (actionParams.config ?? {}) as Record<string, unknown>;
        const res = await this.store.executePatchConfigCommandAtomic({
          commandId: command.command_id,
          leaseOwner: lease.owner,
          claimToken: lease.claimToken,
          actor: command.actor,
          reason: command.reason,
          expectedVersion: expectedConfigVersion,
          patch,
        });
        if (res.committed && res.status === "succeeded") {
          await this.refreshConfig();
        }
        return;
      }
      case "rollback_config": {
        const version = Number(actionParams.version);
        const res = await this.store.executeRollbackConfigCommandAtomic({
          commandId: command.command_id,
          leaseOwner: lease.owner,
          claimToken: lease.claimToken,
          actor: command.actor,
          reason: command.reason,
          expectedVersion: expectedConfigVersion,
          targetVersion: version,
        });
        if (res.committed && res.status === "succeeded") {
          await this.refreshConfig();
        }
        return;
      }
      case "recheck_match": {
        const matchId = String(actionParams.match_id);
        if (this.recheckMatch === null) {
          await this.store.finishCommand(
            command.command_id,
            "failed",
            { code: "RECHECK_UNAVAILABLE", http_status: 503, error: "RECHECK_UNAVAILABLE" },
            lease,
          );
          return;
        }
        await this.recheckMatch(matchId);
        await this.store.finishCommand(command.command_id, "succeeded", { match_id: matchId }, lease);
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
          await this.store.finishCommand(
            command.command_id,
            "failed",
            { code: result.error ?? "CONFIRM_KICKOFF_FAILED", http_status: 409, ...(result as unknown as Record<string, unknown>) },
            lease,
          );
          return;
        }
        try {
          const supplemental = result.supplemental_prediction_ids ?? [];
          const affected = result.affected_user_ids ?? [];
          if (supplemental.length > 0 && this.settleRestoredPredictions === null) {
            await this.store.finishCommand(
              command.command_id,
              "failed",
              { code: "SUPPLEMENTAL_UNAVAILABLE", http_status: 503, error: "SUPPLEMENTAL_UNAVAILABLE", evidence_version: result.evidence_version },
              lease,
            );
            return;
          }
          if (affected.length > 0 && this.rebuildAfterKickoff === null) {
            await this.store.finishCommand(
              command.command_id,
              "failed",
              { code: "REBUILD_UNAVAILABLE", http_status: 503, error: "REBUILD_UNAVAILABLE", evidence_version: result.evidence_version },
              lease,
            );
            return;
          }
          if (supplemental.length > 0 && this.settleRestoredPredictions !== null) {
            await this.settleRestoredPredictions({
              match_id: matchId,
              prediction_ids: supplemental,
              now,
              ...(result.evidence_version !== undefined ? { evidence_version: result.evidence_version } : {}),
            });
          }
          if (this.rebuildAfterKickoff !== null) {
            await this.rebuildAfterKickoff({
              match_id: matchId,
              affected_user_ids: affected,
              period_key: result.period_key ?? null,
              evidence_version: result.evidence_version ?? null,
            });
          }
          const cleared = await this.store.setEligibilityState(matchId, "clear", result.evidence_version);
          if (cleared === false) {
            await this.store.finishCommand(
              command.command_id,
              "failed",
              { code: "EVIDENCE_VERSION_CONFLICT", http_status: 409, error: "EVIDENCE_VERSION_CONFLICT", evidence_version: result.evidence_version },
              lease,
            );
            return;
          }
        } catch (error) {
          await this.store.finishCommand(
            command.command_id,
            "failed",
            { code: "CONFIRM_KICKOFF_FAILED", http_status: 500, error: redactError(error), evidence_version: result.evidence_version },
            lease,
          );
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
        await this.store.finishCommand(command.command_id, "succeeded", result as unknown as Record<string, unknown>, lease);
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
        await this.store.finishCommand(
          command.command_id,
          ok ? "succeeded" : "failed",
          ok ? { channel, ok } : { code: "TEST_DELIVERY_FAILED", http_status: 502, channel, ok },
          lease,
        );
        return;
      }
      default:
        await this.store.finishCommand(
          command.command_id,
          "failed",
          { code: "UNKNOWN_ACTION", http_status: 400, error: "UNKNOWN_ACTION" },
          lease,
        );
    }
  }

  private paramsFromCommand(command: OpsCommandRow): Record<string, unknown> {
    const raw = command as unknown as { params?: Record<string, unknown> };
    if (raw.params !== undefined) return raw.params;
    const fromBefore = (command.before as Record<string, unknown> | null)?.params;
    return typeof fromBefore === "object" && fromBefore !== null ? fromBefore as Record<string, unknown> : {};
  }

  async runDeliveryOnce(): Promise<void> {
    const maxPerTick = 20;
    for (let i = 0; i < maxPerTick; i += 1) {
      if (this.abort.signal.aborted) break;
      const claimNow = this.now();
      const claimed = await this.store.claimDeliveries(this.instanceId, claimNow, 1);
      const delivery = claimed[0];
      if (delivery === undefined) break;
      await this.deliverOne(delivery);
    }
  }

  private async deliverOne(delivery: OpsDeliveryRow): Promise<void> {
    const leaseToken = delivery.lease_token ?? "";
    if (!leaseToken) return;
    let event: OpsEventRow | null = null;
    if (typeof this.store.recheckDeliveryBeforeSend === "function") {
      const check = await this.store.recheckDeliveryBeforeSend({
        event_id: delivery.event_id,
        phase_seq: delivery.phase_seq,
        channel: delivery.channel,
        owner: this.instanceId,
        lease_token: leaseToken,
        minSendBudgetMs: 9_000,
      });
      if (!check.ok) {
        if (check.reason === "event_missing" || check.reason === "superseded_by_recovery") {
          await this.store.finishDelivery({
            event_id: delivery.event_id,
            phase_seq: delivery.phase_seq,
            channel: delivery.channel,
            owner: this.instanceId,
            lease_token: leaseToken,
            expected_tries: delivery.tries,
            status: "exhausted",
            error: { message: check.reason },
          });
        }
        return;
      }
      event = check.event;
    } else {
      event = await this.store.getEvent(delivery.event_id);
      if (event === undefined || event === null) {
        await this.store.finishDelivery({
          event_id: delivery.event_id,
          phase_seq: delivery.phase_seq,
          channel: delivery.channel,
          owner: this.instanceId,
          lease_token: leaseToken,
          expected_tries: delivery.tries,
          status: "exhausted",
          error: { message: "event_missing" },
        });
        return;
      }
      if (event.resolved_at !== null && delivery.phase_seq < event.phase_seq) {
        await this.store.finishDelivery({
          event_id: delivery.event_id,
          phase_seq: delivery.phase_seq,
          channel: delivery.channel,
          owner: this.instanceId,
          lease_token: leaseToken,
          expected_tries: delivery.tries,
          status: "exhausted",
          error: { message: "superseded_by_recovery" },
        });
        return;
      }
    }
    if (event === null) return;
    const sendNow = this.now();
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
      params.at = sendNow.toISOString();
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
          lease_token: leaseToken,
          expected_tries: delivery.tries,
          status: "sent",
        });
      } else {
        await this.deliverTelegram({
          delivery_id: delivery.delivery_id,
          template,
          params,
          expires_at: new Date(sendNow.getTime() + 5 * 60_000).toISOString(),
        });
        await this.store.finishDelivery({
          event_id: delivery.event_id,
          phase_seq: delivery.phase_seq,
          channel: delivery.channel,
          owner: this.instanceId,
          lease_token: leaseToken,
          expected_tries: delivery.tries,
          status: "accepted",
        });
      }
    } catch (error) {
      const completedAt = this.now();
      const latestEvent = await this.store.getEvent(delivery.event_id).catch(() => null);
      if (latestEvent !== null && latestEvent.resolved_at !== null && delivery.phase_seq < latestEvent.phase_seq) {
        await this.store.finishDelivery({
          event_id: delivery.event_id,
          phase_seq: delivery.phase_seq,
          channel: delivery.channel,
          owner: this.instanceId,
          lease_token: leaseToken,
          expected_tries: delivery.tries,
          status: "exhausted",
          error: { message: "superseded_by_recovery" },
        });
        return;
      }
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
        lease_token: leaseToken,
        expected_tries: delivery.tries,
        status: permanent ? "exhausted" : "failed",
        ...(permanent ? {} : { next_at: new Date(completedAt.getTime() + retryDelayMs(tries)) }),
        error: redactError(error),
      });
    }
  }

  private async deliverTelegram(envelope: NotifyEnvelope): Promise<void> {
    const order: CollectorNode[] = ["C", "B"];
    let lastError: unknown = new Error("telegram relay unavailable");
    for (const node of order) {
      if (this.abort.signal.aborted) break;
      const baseUrl = node === "C" ? this.env.COLLECTOR_C_URL : this.env.COLLECTOR_B_URL;
      const token = node === "C"
        ? (this.env.RELAY_C_TOKEN ?? "")
        : (this.env.RELAY_B_TOKEN ?? "");
      if (!baseUrl || !token) continue;
      const ready = this.fetchSignal(8000);
      let response: Response;
      try {
        response = await this.fetchImpl(`${baseUrl.replace(/\/$/, "")}/internal/v1/notify`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(envelope),
          signal: ready.signal,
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
        ready.cancel();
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
    if (this.lastProcessPruneDate !== reportDate) {
      this.lastProcessPruneDate = reportDate;
      await this.store.pruneStaleProcesses(new Date(now.getTime() - 7 * 86_400_000)).catch(() => 0);
    }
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
  logger?: MainLogger | null;
  close(): Promise<void>;
}

export async function startOpsDaemon(
  env: Record<string, string | undefined> = process.env,
  options: { logger?: MainLogger | null } = {},
): Promise<OpsDaemonHandle> {
  let mainLogger: MainLogger | null = options.logger ?? null;
  if (options.logger === undefined && resolveConfiguredMainLogService("ops", env) !== null) {
    mainLogger = await createMainLogger({ role: "ops", env });
  }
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
  const runOpsLogger = mainLogger !== null
    ? mainLogger.log
    : (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
  const opsConfigManager = new OpsConfigSnapshotManager({
    loadLatestConfig: () => store.getLatestRawConfig(),
    refreshIntervalMs: 15_000,
    log: runOpsLogger,
  });
  await opsConfigManager.refresh(true);
  let routeSelector!: LocalRouteSelector;
  const approvedKeyFingerprints: Record<string, string> = {};
  for (const binding of await store.getKeyBindings()) {
    if (binding.active) approvedKeyFingerprints[binding.key_ref] = binding.expected_fingerprint;
  }
  const provider = createProviderFactory({
    env,
    db,
    namespace,
    log: runOpsLogger,
    selectNode: (providerName?: string, job?: string, options?: { excludeNodes?: CollectorNode[]; taskRemainingMs?: number; dispatch?: RouteDispatchSink; forceConfigRefresh?: boolean }) =>
      routeSelector.selectNode(providerName, job, options),
    selectRoute: (providerName?: string, job?: string, options?: { excludeNodes?: CollectorNode[]; taskRemainingMs?: number; dispatch?: RouteDispatchSink; forceConfigRefresh?: boolean }) =>
      routeSelector.selectRoute(providerName, job, options),
    onDispatchSettled: (node, trialId, outcome) => routeSelector.releaseDispatch(node, outcome ?? "success", trialId),
    ledger,
    databaseSchema: schema,
    configVersionProvider: () => opsConfigManager.current().version,
    configSnapshotProvider: (force = false) => opsConfigManager.refresh(force),
    approvedKeyFingerprints,
  });
  const keyRefsByProvider: Record<string, string[]> = {};
  for (const src of provider.providerSources.sources) {
    keyRefsByProvider[src.source_id] = src.api_keys.map((k) => k.key_id);
  }
  routeSelector = new LocalRouteSelector(store, env, {
    configManager: opsConfigManager,
    keyRefsByProvider,
    log: runOpsLogger,
  });
  const syncMatchNow = createImmediateMatchSync({
    repo,
    client: provider.providerClient,
    providerLeagueRefs: provider.providerSources.league_refs,
    log: runOpsLogger,
  });
  const statsRebuild = new RebuildUserStatsService(repo, null);
  const rankingRebuild = new RebuildPeriodRankingsService(repo);
  const rebuildAfterKickoff: ActualStartRuntime["rebuildAfterKickoff"] = async ({ match_id, affected_user_ids, period_key, evidence_version }) => {
    const now = new Date();
    const guard = evidence_version == null ? null : { match_id, evidence_version };
    for (const userId of affected_user_ids) {
      await statsRebuild.rebuildUserStats(userId, now, guard);
    }
    if (period_key !== null) {
      await rankingRebuild.rebuildPeriodRankings(PeriodType.Week, period_key, now, guard);
    }
    for (const board of ["career", "strength", "season"] as const) {
      await rankingRebuild.rebuildBoardSnapshot(board as never, now, guard);
    }
  };
  const actualStartRuntime: ActualStartRuntime = {
    store,
    repo,
    env,
    rebuildAfterKickoff,
  };
  const actualStartOps = createActualStartOps(actualStartRuntime);
  installCollectedResultLedger(ledger);
  await ledger.reconcileExpiredAttempts(new Date());
  await ledger.reconcilePendingResults(new Date());
  await drainKickoffFollowupJobs(actualStartRuntime, new Date()).catch((error: unknown) => {
    runOpsLogger({
      level: "warn",
      event: "kickoff_followup_drain_failed",
      message: error instanceof Error ? error.message : String(error),
    });
  });
  const replayFreeze = createDueMatchPollFreeze(repo);
  const buildReplayObserveFallback = (replayNow: Date) =>
    createDueMatchFallbackObserver({
      repo: {
        matches: repo.matches,
        matchProviderMappings: repo.matchProviderMappings ?? {
          findByMatchId: async () => [],
          findByProviderAndExternalId: async () => null,
        },
      },
      client: {
        ...(provider.providerClient.getFixturesFromSource === undefined
          ? {}
          : { getFixturesFromSource: (sourceId, query) => provider.providerClient.getFixturesFromSource!(sourceId, query) }),
        ...(provider.providerClient.getResultComparisonSources === undefined
          ? {}
          : { getResultComparisonSources: (leagueId) => provider.providerClient.getResultComparisonSources!(leagueId) }),
        ...(provider.providerClient.getPrimaryResultSource === undefined
          ? {}
          : { getPrimaryResultSource: (leagueId) => provider.providerClient.getPrimaryResultSource!(leagueId) }),
      },
      serverNow: replayNow,
    }) ?? undefined;
  const replayStartNow = new Date();
  await replayApplicableCollectedResults(repo, replayStartNow, ledger, {
    actualStartOps,
    freeze: replayFreeze,
    observeFallback: buildReplayObserveFallback(replayStartNow),
    ...(provider.providerSources.league_refs === undefined ? {} : { providerLeagueRefs: provider.providerSources.league_refs }),
  }).catch((error: unknown) => {
    runOpsLogger({
      level: "warn",
      event: "collected_result_replay_failed",
      message: error instanceof Error ? error.message : String(error),
    });
  });
  await ledger.pruneTerminalRecords(new Date(), 30).catch((error: unknown) => {
    runOpsLogger({
      level: "warn",
      event: "collector_retention_prune_failed",
      message: error instanceof Error ? error.message : String(error),
    });
  });
  const daemon = new OpsDaemon({
    store,
    env,
    log: runOpsLogger,
    recheckMatch: async (matchId) => { await syncMatchNow(matchId, new Date()); },
    rebuildAfterKickoff,
    settleRestoredPredictions: (input) => settleRestoredUnbookedPredictions(repo, input),
    reconcileCollector: async (now) => {
      await ledger.reconcileExpiredAttempts(now);
      await ledger.reconcilePendingResults(now);
    },
    drainKickoffFollowups: async (now) => {
      await drainKickoffFollowupJobs(actualStartRuntime, now);
    },
    replayCollected: async (now) => {
      await replayApplicableCollectedResults(repo, now, ledger, {
        actualStartOps,
        freeze: replayFreeze,
        observeFallback: buildReplayObserveFallback(now),
        ...(provider.providerSources.league_refs === undefined ? {} : { providerLeagueRefs: provider.providerSources.league_refs }),
      });
    },
    pruneTerminalCollectorRecords: async (now) => {
      const pruned = await ledger.pruneTerminalRecords(now, 30);
      return pruned.tasks + pruned.results + pruned.items + pruned.handles + pruned.pages;
    },
  });
  await daemon.prepare();
  daemon.start();
  runOpsLogger({ level: "info", event: "ops_started", instance_id: daemon.instanceId, build: daemon["build"] });
  return {
    daemon,
    logger: mainLogger,
    close: async () => {
      let closeError: unknown = null;
      try {
        daemon.stop();
        const deadline = Date.now() + 5000;
        while (daemon["busy"].size > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        daemon.abort.abort();
        store.closeWrites();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await store.releaseRouteLease(daemon.instanceId).catch(() => undefined);
        await pool.end();
      } catch (error) {
        closeError = error;
      }
      runOpsLogger({
        level: closeError !== null ? "error" : "info",
        event: "ops_stopped",
        exit_code: closeError !== null ? 1 : 0,
        ...(closeError !== null ? { error_code: "SHUTDOWN_FAILED" } : {}),
      });
      if (mainLogger !== null) {
        const logCloseRes = await closeMainLoggerBounded(
          mainLogger,
          "ops",
          { timeoutMs: MAIN_LOG_QUEUE_LIMITS.ops.closeBudgetMs },
        );
        if (closeError === null && !logCloseRes.ok) {
          throw new Error(`ops log close failed: ${logCloseRes.status}`);
        }
      }
      if (closeError !== null) {
        throw closeError;
      }
    },
  };
}

let invoked = false;
try {
  invoked = isMainModule(import.meta.url);
} catch {
  invoked = false;
}
if (invoked) {
  let logConfigError = false;
  try {
    resolveConfiguredMainLogService("ops", process.env);
  } catch (error) {
    logConfigError = true;
    process.stderr.write(`${formatMainLogConfigError("ops", error, process.env)}\n`);
    process.exitCode = 1;
  }
  if (!logConfigError) {
    startOpsDaemon(process.env).then((handle) => {
      let shuttingDown = false;
      let exitStarted = false;
      const finish = (code: number, error?: unknown): void => {
        if (exitStarted) return;
        exitStarted = true;
        clearTimeout(forceTimer);
        if (error !== undefined) {
          writeSafeStartupFailure("ops", process.env, error instanceof Error ? error : new Error("shutdown failed"), process.stderr, new Date());
        }
        process.exit(code);
      };
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        forceTimer = setTimeout(() => {
          finish(1, new Error("ops shutdown timed out"));
        }, 25_000);
        if (typeof forceTimer.unref === "function") forceTimer.unref();
        void handle.close().then(
          () => finish(0),
          (error: unknown) => finish(1, error),
        );
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    }).catch((error) => {
      writeSafeStartupFailure("ops", process.env, error, process.stderr, new Date());
      process.exitCode = 1;
    });
  }
}
