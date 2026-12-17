import { createHash } from "node:crypto";
import { OPS_CONFIG_DEFAULTS, OPS_CONFIG_KEYS, validateOpsConfigPatch, type OpsConfig } from "../ops/config-defaults.js";
import type { OpsStore } from "../ops/store.js";
import { isUuidV4, type CollectorNode } from "../shared/collector-contract.js";
import { DomainError, conflictError, notFoundError, validationError } from "../domain/errors.js";

export const OPS_ACTIONS = [
  "set_mode",
  "set_node",
  "set_source",
  "drill",
  "probe",
  "recheck_match",
  "confirm_kickoff",
  "test_delivery",
  "patch_config",
  "rollback_config",
] as const;
export type OpsAction = typeof OPS_ACTIONS[number];

const PROVIDER_IDS = new Set(["fd", "bsd", "5d", "of", "sp", "wikidata"]);

function mapCommandErrorHttpStatus(code: string | null | undefined, explicit?: unknown): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 400 && explicit <= 599) {
    return explicit;
  }
  switch (code) {
    case "CONFIG_VERSION_CONFLICT":
    case "COMMAND_CONFLICT":
    case "DRILL_ALREADY_ACTIVE":
    case "RATE_LIMITED":
    case "LAST_NODE_UNAVAILABLE":
    case "ROUTE_LEASE_LOST":
    case "ROUTE_EPOCH_CONFLICT":
    case "DRILL_PRECONDITION_FAILED":
    case "NODE_UNAVAILABLE":
    case "NODE_DISABLED":
      return 409;
    case "VERSION_NOT_FOUND":
    case "ROUTE_NOT_FOUND":
    case "OPS_COMMAND_NOT_FOUND":
    case "NOT_FOUND":
      return 404;
    case "VALIDATION_ERROR":
    case "INVALID_PARAMS":
    case "DISABLE_UNTIL_EXPIRED":
    case "UNKNOWN_ACTION":
    case "REJECTED":
      return 400;
    case "RECHECK_UNAVAILABLE":
    case "SUPPLEMENTAL_UNAVAILABLE":
    case "REBUILD_UNAVAILABLE":
      return 503;
    case "TEST_DELIVERY_FAILED":
      return 502;
    default:
      return 500;
  }
}

function buildCommandReplayError(stored: Record<string, unknown> | null): DomainError {
  const code = typeof stored?.code === "string" && stored.code.length > 0 ? stored.code : "REJECTED";
  const message = typeof stored?.message === "string" && stored.message.length > 0 ? stored.message : "命令已被拒绝";
  const httpStatus = mapCommandErrorHttpStatus(code, stored?.http_status);
  if (httpStatus === 409) return conflictError(code, message);
  const err = new DomainError(code, message);
  Object.assign(err, { httpStatus });
  return err;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export interface OpsCommandRequest {
  command_id: string;
  expected_version: number;
  action: OpsAction;
  params: Record<string, unknown>;
  reason: string;
  confirmed: true;
}

export interface OpsAdminDeps {
  now?: () => Date;
  lastTestDeliveryByActor?: Map<string, number>;
}

export class AdminOpsService {
  private readonly now: () => Date;
  private readonly testDeliveryAt: Map<string, number>;

  constructor(
    private readonly store: OpsStore,
    deps: OpsAdminDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.testDeliveryAt = deps.lastTestDeliveryByActor ?? new Map();
  }

  validateCommandBody(input: unknown): OpsCommandRequest {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw validationError("请求体必须为 JSON 对象");
    }
    const body = input as Record<string, unknown>;
    const allowed = new Set(["command_id", "expected_version", "action", "params", "reason", "confirmed"]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) throw validationError(`未知字段: ${key}`);
    }
    if (!isUuidV4(body.command_id)) throw validationError("command_id 必须为 UUID v4");
    if (!Number.isInteger(body.expected_version) || (body.expected_version as number) < 0) {
      throw validationError("expected_version 必须为非负整数");
    }
    if (typeof body.action !== "string" || !(OPS_ACTIONS as readonly string[]).includes(body.action)) {
      throw validationError("action 不合法");
    }
    if (typeof body.reason !== "string" || body.reason.trim().length < 1 || body.reason.trim().length > 200) {
      throw validationError("reason 长度必须为 1～200 字");
    }
    if (body.confirmed !== true) throw validationError("confirmed 必须为 true");
    if (typeof body.params !== "object" || body.params === null || Array.isArray(body.params)) {
      throw validationError("params 必须为对象");
    }
    const params = body.params as Record<string, unknown>;
    this.validateParams(body.action as OpsAction, params);
    return {
      command_id: body.command_id,
      expected_version: body.expected_version as number,
      action: body.action as OpsAction,
      params,
      reason: body.reason.trim(),
      confirmed: true,
    };
  }

  private validateParams(action: OpsAction, params: Record<string, unknown>): void {
    const requireOnly = (allowed: readonly string[]) => {
      for (const key of Object.keys(params)) {
        if (!allowed.includes(key)) throw validationError(`未知参数: ${key}`);
      }
    };
    const bool = (value: unknown, field: string): boolean => {
      if (typeof value !== "boolean") throw validationError(`${field} 必须为布尔值`);
      return value;
    };
    switch (action) {
      case "set_mode":
        requireOnly(["mode"]);
        if (params.mode !== "auto" && params.mode !== "prefer_b" && params.mode !== "prefer_c") {
          throw validationError("mode 必须为 auto/prefer_b/prefer_c");
        }
        return;
      case "set_node":
        requireOnly(["target", "enabled", "until"]);
        if (params.target !== "B" && params.target !== "C") throw validationError("target 必须为 B 或 C");
        bool(params.enabled, "enabled");
        this.validateUntil(params);
        return;
      case "set_source":
        requireOnly(["target", "enabled", "until"]);
        if (typeof params.target !== "string" || !PROVIDER_IDS.has(params.target)) throw validationError("target 必须为来源枚举");
        bool(params.enabled, "enabled");
        this.validateUntil(params);
        return;
      case "drill":
        requireOnly(["target"]);
        if (params.target !== "C") throw validationError("drill target 仅支持 C");
        return;
      case "probe":
        requireOnly(["node"]);
        if (params.node !== "B" && params.node !== "C" && params.node !== "all") throw validationError("node 必须为 B/C/all");
        return;
      case "recheck_match":
        requireOnly(["match_id"]);
        if (!isUuidV4(params.match_id)) throw validationError("match_id 必须为 UUID v4");
        return;
      case "confirm_kickoff":
        requireOnly(["match_id", "actual_utc", "timezone", "evidence_source", "evidence_ref", "expected_evidence_version"]);
        if (!isUuidV4(params.match_id)) throw validationError("match_id 必须为 UUID v4");
        if (typeof params.actual_utc !== "string" || !Number.isFinite(Date.parse(params.actual_utc))) {
          throw validationError("actual_utc 必须为合法 UTC 时间");
        }
        if (Date.parse(params.actual_utc) > this.now().getTime()) throw validationError("实际开球时间不能在未来");
        for (const field of ["timezone", "evidence_source", "evidence_ref"] as const) {
          if (typeof params[field] !== "string" || (params[field] as string).trim().length === 0) {
            throw validationError(`${field} 不能为空`);
          }
        }
        if (!Number.isInteger(params.expected_evidence_version) || (params.expected_evidence_version as number) < 0) {
          throw validationError("expected_evidence_version 必须为非负整数");
        }
        return;
      case "test_delivery":
        requireOnly(["channel"]);
        if (params.channel !== "email" && params.channel !== "telegram" && params.channel !== "all") {
          throw validationError("channel 必须为 email/telegram/all");
        }
        return;
      case "patch_config":
        requireOnly(["config"]);
        if (typeof params.config !== "object" || params.config === null || Array.isArray(params.config)) {
          throw validationError("config 必须为对象");
        }
        return;
      case "rollback_config":
        requireOnly(["version"]);
        if (!Number.isInteger(params.version) || (params.version as number) < 1) throw validationError("version 必须为正整数");
        return;
    }
  }

  private validateUntil(params: Record<string, unknown>): void {
    if (params.enabled === true) return;
    if (typeof params.until !== "string" || !Number.isFinite(Date.parse(params.until))) {
      throw validationError("停用时 until 必填且为合法时间");
    }
    const untilMs = Date.parse(params.until);
    const now = this.now().getTime();
    if (untilMs < now + 60_000 || untilMs > now + 24 * 3600_000) {
      throw validationError("until 必须在未来 1 分钟至 24 小时之间");
    }
  }

  async submitCommand(rawBody: unknown, actor: string): Promise<{ command_id: string; status: string; replay: boolean }> {
    const auditReject = async (
      error: unknown,
      parsed: Partial<OpsCommandRequest> | null,
      hashOverride?: string,
    ): Promise<never> => {
      if (parsed !== null && typeof parsed.command_id === "string" && isUuidV4(parsed.command_id)
        && typeof parsed.action === "string" && typeof parsed.reason === "string") {
        try {
          const payloadHash = hashOverride ?? createHash("sha256").update(canonicalJson({
            action: parsed.action,
            params: parsed.params ?? {},
            expected_version: parsed.expected_version ?? null,
          })).digest("hex");
          await this.store.insertFailedCommand({
            command_id: parsed.command_id,
            actor,
            payload_hash: payloadHash,
            action: parsed.action,
            reason: parsed.reason,
            before: null,
            error: {
              code: error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "REJECTED",
              message: error instanceof Error ? error.message : "REJECTED",
              http_status: mapCommandErrorHttpStatus(
                error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "REJECTED",
                error !== null && typeof error === "object" && "status" in error ? (error as { status?: unknown }).status : undefined,
              ),
            },
          });
        } catch { /* audit best effort */ }
      }
      throw error;
    };
    const raw = typeof rawBody === "object" && rawBody !== null ? rawBody as Record<string, unknown> : {};
    let payloadHash: string | undefined;
    if (typeof raw.command_id === "string" && isUuidV4(raw.command_id)) {
      payloadHash = createHash("sha256").update(canonicalJson({
        action: typeof raw.action === "string" ? raw.action : "",
        params: raw.params ?? {},
        expected_version: raw.expected_version ?? null,
      })).digest("hex");
      const existing = await this.store.getCommand(raw.command_id);
      if (existing !== null) {
        if (existing.actor !== actor || existing.payload_hash !== payloadHash) {
          throw conflictError("COMMAND_CONFLICT", "同一 command_id 内容不一致");
        }
        if (existing.status === "failed") {
          throw buildCommandReplayError(existing.after);
        }
        return {
          command_id: existing.command_id,
          status: existing.status,
          replay: true,
        };
      }
    }
    let command: OpsCommandRequest;
    try {
      command = this.validateCommandBody(rawBody);
    } catch (error) {
      return auditReject(error, {
        command_id: typeof raw.command_id === "string" ? raw.command_id : undefined,
        action: typeof raw.action === "string" ? raw.action as OpsAction : undefined,
        reason: typeof raw.reason === "string" ? raw.reason : undefined,
        params: (raw.params ?? {}) as OpsCommandRequest["params"],
        expected_version: typeof raw.expected_version === "number" ? raw.expected_version : undefined,
      } as Partial<OpsCommandRequest>, payloadHash);
    }
    if (payloadHash === undefined) {
      payloadHash = createHash("sha256").update(canonicalJson({
        action: command.action,
        params: command.params,
        expected_version: command.expected_version,
      })).digest("hex");
    }
    const latest = await this.store.getLatestConfig();
    if (command.expected_version !== latest.version) {
      return auditReject(conflictError("CONFIG_VERSION_CONFLICT", "当前配置版本不符"), command, payloadHash);
    }
    const now = this.now();
    if (command.action === "test_delivery") {
      const last = this.testDeliveryAt.get(actor) ?? 0;
      const recentInDb = typeof this.store.hasRecentTestDelivery === "function"
        ? await this.store.hasRecentTestDelivery(actor, new Date(now.getTime() - 60_000), command.command_id)
        : false;
      if (now.getTime() - last < 60_000 || recentInDb) {
        const raced = await this.store.getCommand(command.command_id);
        if (raced !== null) {
          if (raced.actor !== actor || raced.payload_hash !== payloadHash) {
            throw conflictError("COMMAND_CONFLICT", "同一 command_id 内容不一致");
          }
          if (raced.status === "failed") throw buildCommandReplayError(raced.after);
          return { command_id: raced.command_id, status: raced.status, replay: true };
        }
        return auditReject(conflictError("RATE_LIMITED", "每管理员每分钟仅可测试一次"), command, payloadHash);
      }
    }
    if (command.action === "set_node" && command.params.enabled === false) {
      const target = command.params.target as CollectorNode;
      const health = await this.store.getHealth();
      const other = target === "B" ? "C" : "B";
      const otherHealth = health.find((item) => item.node === other);
      const otherManualDisabled = otherHealth?.manual_state === "disabled"
        && (otherHealth.manual_blocked_until === null || otherHealth.manual_blocked_until === undefined || now < otherHealth.manual_blocked_until);
      if (otherHealth === undefined || otherHealth.state !== "healthy"
        || otherManualDisabled
        || (otherHealth.blocked_until !== null && now < otherHealth.blocked_until)) {
        return auditReject(conflictError("LAST_NODE_UNAVAILABLE", "最后一个可用节点禁止手工停用"), command, payloadHash);
      }
    }
    if (command.action === "drill") {
      const route = await this.store.getRoute();
      if (route.drill_state !== null && now < new Date(route.drill_state.until)) {
        return auditReject(conflictError("DRILL_ALREADY_ACTIVE", "已有演练进行中"), command, payloadHash);
      }
    }
    if (command.action === "rollback_config") {
      const version = command.params.version as number;
      const row = await this.store.getConfigVersion(version);
      if (row === null) return auditReject(validationError("指定配置版本不存在"), command, payloadHash);
    }
    if (command.action === "patch_config") {
      const patch = command.params.config as Record<string, unknown>;
      const result = validateOpsConfigPatch(patch, latest.body);
      if (!result.ok) return auditReject(validationError(result.errors.join("; ")), command, payloadHash);
    }
    const before = {
      config_version: latest.version,
      expected_version: command.expected_version,
      params: command.params,
      route: await this.store.getRoute(),
    };
    const result = await this.store.insertCommand({
      command_id: command.command_id,
      actor,
      payload_hash: payloadHash,
      action: command.action,
      reason: command.reason,
      before: before as unknown as Record<string, unknown>,
    });
    if (result.conflict) throw conflictError("COMMAND_CONFLICT", "同一 command_id 内容不一致");
    if (!result.inserted && result.row.status === "failed") {
      throw buildCommandReplayError(result.row.after);
    }
    if (command.action === "test_delivery" && result.inserted && result.row.status === "pending") {
      this.testDeliveryAt.set(actor, now.getTime());
    }
    return {
      command_id: command.command_id,
      status: result.row.status,
      replay: !result.inserted,
    };
  }

  async getCommand(commandId: string): Promise<Record<string, unknown>> {
    if (!isUuidV4(commandId)) {
      throw new DomainError("INVALID_PARAMS", "command_id 必须为 UUID v4");
    }
    const row = await this.store.getCommand(commandId);
    if (row === null) throw notFoundError("OPS_COMMAND");
    const after = row.after as Record<string, unknown> | null;
    const errorCode = row.status === "failed"
      ? (typeof after?.code === "string" && after.code.length > 0
          ? after.code
          : typeof after?.error === "string" && after.error.length > 0
            ? after.error
            : "COMMAND_FAILED")
      : null;
    const httpStatus = row.status === "failed"
      ? mapCommandErrorHttpStatus(errorCode, after?.http_status)
      : 200;
    return {
      command_id: row.command_id,
      action: row.action,
      reason: row.reason,
      status: row.status,
      error_code: errorCode,
      http_status: httpStatus,
      created_at: row.created_at.toISOString(),
      finished_at: row.finished_at?.toISOString() ?? null,
      after: row.after,
    };
  }

  async getHistory(kindRaw: string | undefined, cursor: string | undefined, limitRaw: string | undefined): Promise<{ items: Array<Record<string, unknown>>; next_cursor: string | null }> {
    const kind = kindRaw ?? "command";
    if (!["command", "config", "event", "delivery"].includes(kind)) {
      throw validationError("kind 必须为 command/config/event/delivery");
    }
    const limit = limitRaw === undefined ? 20 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw validationError("limit 必须为 1～100 整数");
    if (cursor !== undefined) {
      const atRaw = cursor.includes("|") ? cursor.slice(0, cursor.indexOf("|")) : cursor;
      if (!Number.isFinite(Date.parse(atRaw))) throw validationError("cursor 不合法");
    }
    const items = await this.store.listHistory(kind, limit, cursor ?? null);
    const last = items[items.length - 1];
    const lastAt = last === undefined ? null : String(last.created_at ?? last.opened_at ?? last.next_at ?? "");
    const lastId = last === undefined ? "" : String(last.id ?? "");
    const next = items.length === limit && lastAt !== null && lastAt.length > 0
      ? `${lastAt}|${lastId}`
      : null;
    return { items, next_cursor: next };
  }

  async getFreshnessThresholds(): Promise<{ t1: number; t2: number; t3: number }> {
    const latest = await this.store.getLatestConfig();
    return {
      t1: latest.body.freshness_t1_s,
      t2: latest.body.freshness_t2_s,
      t3: latest.body.freshness_t3_s,
    };
  }

  async getStatus(): Promise<Record<string, unknown>> {
    const raw = await this.store.getStatusRaw();
    const now = this.now();
    return {
      server_now: now.toISOString(),
      route: {
        config_version: raw.route.config_version,
        epoch: raw.route.epoch,
        active_node: raw.route.active_node,
        mode: raw.route.mode,
        switched_at: raw.route.switched_at.toISOString(),
        drill_state: raw.route.drill_state,
      },
      config: {
        version: raw.config.version,
        body: raw.config.body,
        actor: raw.config.actor,
        reason: raw.config.reason,
        created_at: raw.config.created_at.toISOString(),
      },
      nodes: ["B", "C"].map((node) => {
        const health = raw.health.find((item) => item.node === node);
        const process = raw.processes.find((item) => item.node === node && item.role === "collector");
        const relay = raw.processes.find((item) => item.node === node && item.role === "relay");
        return {
          node,
          role: raw.route.active_node === node ? "active" : "standby",
          health: health?.state ?? "unknown",
          manual_state: health?.manual_state ?? null,
          manual_blocked_until: health?.manual_blocked_until?.toISOString() ?? null,
          blocked_until: health?.blocked_until?.toISOString() ?? null,
          observed_at: health?.observed_at?.toISOString() ?? null,
          last_success: health?.last_success?.toISOString() ?? null,
          last_error: health?.last_error ?? null,
          heartbeat_at: process?.heartbeat_at.toISOString() ?? null,
          observation_source: "remote_observation",
          relay_heartbeat_at: relay?.heartbeat_at.toISOString() ?? null,
          build: process?.build ?? null,
          protocol: process?.protocol ?? null,
          applied_version: process?.applied_version ?? null,
        };
      }),
      processes: raw.processes.map((item) => ({
        ...item,
        observation_source: item.node === "A" ? "local_heartbeat" : "remote_observation",
        heartbeat_at: item.heartbeat_at.toISOString(),
        next_wake_at: item.next_wake_at?.toISOString() ?? null,
        tick_started_at: item.tick_started_at?.toISOString() ?? null,
      })),
      events: raw.events.map((event) => ({
        ...event,
        opened_at: event.opened_at.toISOString(),
        resolved_at: event.resolved_at?.toISOString() ?? null,
      })),
      deliveries: raw.deliveries.map((delivery) => ({
        ...delivery,
        next_at: delivery.next_at.toISOString(),
        lease_until: delivery.lease_until?.toISOString() ?? null,
        accepted_at: delivery.accepted_at?.toISOString() ?? null,
      })),
      backups: raw.backups.map((backup) => ({
        target: backup.target,
        enabled: backup.enabled,
        base_id: backup.base_id,
        timeline: backup.timeline,
        recoverable_at: backup.recoverable_at?.toISOString() ?? null,
        verified_at: backup.verified_at?.toISOString() ?? null,
        last_error: backup.last_error,
        bytes: backup.bytes,
        updated_at: backup.updated_at.toISOString(),
        lag_s: backup.recoverable_at === null ? null : Math.max(0, Math.floor((now.getTime() - backup.recoverable_at.getTime()) / 1000)),
      })),
      keys: (await this.store.getKeyBindings()).map((binding) => ({
        key_ref: binding.key_ref,
        revision: binding.revision,
        active: binding.active,
        fingerprint: "***",
      })),
    };
  }
}
