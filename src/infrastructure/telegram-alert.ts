import { SUPPORTED_LEAGUES } from "../domain/config.js";
import type { AppRepository } from "./repositories.js";
import type { CloudBaseDb, CloudBaseDocument } from "./cloudbase-db.js";
import { cloudBaseCollectionName } from "./cloudbase-db.js";
import { redactProxySecrets } from "../provider/proxy-router.js";

export const TELEGRAM_ALERT_STATE_ID = "telegram_alert_state:v1";
export const DEFAULT_TELEGRAM_SEND_TIMEOUT_MS = 5_000;
export const WORKER_TICK_TIMEOUT_ALERT_TIMEOUT_MS = 2_000;
export const DEFAULT_DAILY_REMINDER_HOUR_CST = 9;
const CST_OFFSET_MS = 8 * 60 * 60_000;
const QUOTA_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

export interface TelegramAlertSender {
  hasTelegramConfig(): boolean;
  sendTelegramText(text: string, options?: { timeoutMs?: number | undefined }): Promise<boolean>;
}

export interface ActiveMatchAlertRecord {
  first_sent_at: string;
  last_sent_at: string;
  /** 最近一次已发送提醒的北京时间日期（YYYY-MM-DD），首次告警当日记为当天，次日起每天 09:00 后发 1 次 */
  last_reminded_cst_date: string;
  league_id: string;
  match_label: string;
  kickoff_label: string;
  status_label: string;
}

export interface SettlementHealthAlertSnapshot {
  active: boolean;
  waiting_over_30m: number;
  blocking_match_ids: string[];
  last_sent_at: string | null;
}

export interface TelegramAlertState {
  active_matches: Record<string, ActiveMatchAlertRecord>;
  settlement_health: SettlementHealthAlertSnapshot | null;
  quota_sent_days: Record<string, string>;
}

export interface TelegramAlertStateStore {
  load(): Promise<TelegramAlertState | null>;
  save(state: TelegramAlertState): Promise<void>;
}

export type MatchAlertNotifier = Pick<
  TelegramAlertService,
  "notifyMatchManualNeeded" | "notifyMatchResolved"
>;

export interface MatchManualNeededInput {
  matchId: string;
  leagueId: string;
  matchLabel: string;
  kickoffAt: Date | string | number;
  matchStatus?: string | undefined;
  reason?: string | undefined;
  serverNow?: Date | undefined;
}

export interface MatchResolvedInput {
  matchId: string;
  leagueId?: string | undefined;
  matchLabel?: string | undefined;
  homeScore?: number | null | undefined;
  awayScore?: number | null | undefined;
  serverNow?: Date | undefined;
}

export interface SettlementHealthAlertInput {
  waitingOver30m: number;
  openBlockingAnomalies: number;
  blockingMatchIds: readonly string[];
  matchLabels?: Readonly<Record<string, string>> | undefined;
  oldestWaitingMinutes: number | null;
  alert: boolean;
  serverNow?: Date | undefined;
}

export interface WorkerDegradedAlertInput {
  consecutiveDegradedTicks: number;
  skippedProxyAllDown?: number | undefined;
  skippedCircuitOpen?: number | undefined;
  serverNow?: Date | undefined;
}

export interface WorkerRecoveredAlertInput {
  previousDegradedTicks: number;
  serverNow?: Date | undefined;
}

export interface ProviderQuotaExhaustedInput {
  sourceId: string;
  resetAt: Date | string | number;
  serverNow?: Date | undefined;
}

export interface WorkerTickTimeoutInput {
  timeoutMs: number;
  serverNow?: Date | undefined;
}

export interface TelegramAlertServiceOptions {
  sender?: TelegramAlertSender;
  stateStore?: TelegramAlertStateStore;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
  sendTimeoutMs?: number;
  tickTimeoutAlertMs?: number;
  extraSecrets?: readonly string[];
}

const ENVIRONMENT_LABELS: Readonly<Record<string, string>> = {
  prod: "生产",
  production: "生产",
  staging: "预生产",
  preprod: "预生产",
  pre: "预生产",
  test: "测试",
  dev: "测试",
  development: "测试",
};

const LEAGUE_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  SUPPORTED_LEAGUES.map((league) => [league.league_id, league.name]),
);

const MATCH_STATUS_LABELS: Readonly<Record<string, string>> = {
  scheduled: "未开赛",
  live: "进行中",
  finished: "已完赛",
  postponed: "已延期",
  cancelled: "已取消",
  abandoned: "已腰斩",
  finished_no_score: "已完赛缺比分",
  invalid_final_score: "比分异常",
  provider_result_pending: "赛果待确认",
};

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  bsd: "BSD 主源",
  "5d": "5Dollar",
  "5dollar": "5Dollar",
  of: "OpenFoot",
  openfoot: "OpenFoot",
  sp: "SportAPI 兜底",
  sportapi: "SportAPI 兜底",
  af: "API-Football 兜底",
  api_football: "API-Football 兜底",
  fd: "Football-Data",
  football_data: "Football-Data",
};

export function translateEnvironment(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "未知";
  const mapped = ENVIRONMENT_LABELS[trimmed.toLowerCase()];
  if (mapped !== undefined) return mapped;
  return /[\u4e00-\u9fff]/.test(trimmed) ? trimmed : "未知";
}

export function translateLeagueName(leagueId: string | undefined): string {
  if (!leagueId) return "未知联赛";
  const mapped = LEAGUE_LABELS[leagueId];
  if (mapped !== undefined) return mapped;
  return /[\u4e00-\u9fff]/.test(leagueId) ? leagueId : "未知联赛";
}

export function translateMatchStatus(status: string | undefined): string {
  if (!status) return "已完赛缺比分";
  const normalized = status.trim().toLowerCase();
  const mapped = MATCH_STATUS_LABELS[normalized];
  if (mapped !== undefined) return mapped;
  return /[\u4e00-\u9fff]/.test(status) ? status : "状态待确认";
}

export function translateSourceName(sourceId: string | undefined): string {
  if (!sourceId) return "外部数据源";
  const normalized = sourceId.trim().toLowerCase();
  const mapped = SOURCE_LABELS[normalized];
  if (mapped !== undefined) return mapped;
  return /[\u4e00-\u9fff]/.test(sourceId) ? sourceId : "外部数据源";
}

function toValidDate(input: Date | string | number): Date | null {
  const date = input instanceof Date ? input : new Date(input);
  return Number.isFinite(date.getTime()) ? date : null;
}

function toCstShiftedDate(date: Date): Date {
  return new Date(date.getTime() + CST_OFFSET_MS);
}

/** 将任意时间转换为北京时间日期键 `YYYY-MM-DD`。 */
export function formatCstDate(input: Date | string | number): string {
  const date = toValidDate(input);
  if (date === null) return "1970-01-01";
  const cst = toCstShiftedDate(date);
  const year = cst.getUTCFullYear();
  const month = String(cst.getUTCMonth() + 1).padStart(2, "0");
  const day = String(cst.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 返回北京时间小时（0..23）。 */
export function getCstHour(input: Date | string | number): number {
  const date = toValidDate(input);
  if (date === null) return 0;
  return toCstShiftedDate(date).getUTCHours();
}

/** 将任意时间格式化为北京时间 `MM-DD HH:mm`。 */
export function formatCstMonthDayTime(input: Date | string | number): string {
  const date = toValidDate(input);
  if (date === null) return "时间待定";
  const cst = toCstShiftedDate(date);
  const month = String(cst.getUTCMonth() + 1).padStart(2, "0");
  const day = String(cst.getUTCDate()).padStart(2, "0");
  const hour = String(cst.getUTCHours()).padStart(2, "0");
  const minute = String(cst.getUTCMinutes()).padStart(2, "0");
  return `${month}-${day} ${hour}:${minute}`;
}

/** 人性化中文时长（输入为毫秒）。 */
export function formatDurationMsZh(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  return formatDurationMinutesZh(totalMinutes);
}

/** 人性化中文时长（输入为分钟）。 */
export function formatDurationMinutesZh(minutes: number): string {
  const safeMinutes = Math.max(0, Math.floor(minutes));
  if (safeMinutes < 60) return `${safeMinutes} 分钟`;
  const hours = Math.floor(safeMinutes / 60);
  const remainMinutes = safeMinutes % 60;
  return remainMinutes > 0 ? `${hours} 小时 ${remainMinutes} 分钟` : `${hours} 小时`;
}

export function createEmptyTelegramAlertState(): TelegramAlertState {
  return {
    active_matches: {},
    settlement_health: null,
    quota_sent_days: {},
  };
}

function normalizeState(raw: unknown): TelegramAlertState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return createEmptyTelegramAlertState();
  }
  const doc = raw as Record<string, unknown>;
  const activeMatches: Record<string, ActiveMatchAlertRecord> = {};
  if (typeof doc.active_matches === "object" && doc.active_matches !== null && !Array.isArray(doc.active_matches)) {
    for (const [matchId, value] of Object.entries(doc.active_matches as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const row = value as Record<string, unknown>;
      if (typeof row.first_sent_at !== "string" || typeof row.last_reminded_cst_date !== "string") continue;
      activeMatches[matchId] = {
        first_sent_at: row.first_sent_at,
        last_sent_at: typeof row.last_sent_at === "string" ? row.last_sent_at : row.first_sent_at,
        last_reminded_cst_date: row.last_reminded_cst_date,
        league_id: typeof row.league_id === "string" ? row.league_id : "",
        match_label: typeof row.match_label === "string" ? row.match_label : "主队 vs 客队",
        kickoff_label: typeof row.kickoff_label === "string" ? row.kickoff_label : "时间待定",
        status_label: typeof row.status_label === "string" ? row.status_label : "状态待确认",
      };
    }
  }

  let settlementHealth: SettlementHealthAlertSnapshot | null = null;
  if (typeof doc.settlement_health === "object" && doc.settlement_health !== null && !Array.isArray(doc.settlement_health)) {
    const sh = doc.settlement_health as Record<string, unknown>;
    settlementHealth = {
      active: sh.active === true,
      waiting_over_30m: typeof sh.waiting_over_30m === "number" && Number.isFinite(sh.waiting_over_30m)
        ? Math.max(0, Math.floor(sh.waiting_over_30m))
        : 0,
      blocking_match_ids: Array.isArray(sh.blocking_match_ids)
        ? sh.blocking_match_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
      last_sent_at: typeof sh.last_sent_at === "string" ? sh.last_sent_at : null,
    };
  }

  const quotaSentDays: Record<string, string> = {};
  if (typeof doc.quota_sent_days === "object" && doc.quota_sent_days !== null && !Array.isArray(doc.quota_sent_days)) {
    for (const [key, value] of Object.entries(doc.quota_sent_days as Record<string, unknown>)) {
      if (typeof value === "string") quotaSentDays[key] = value;
    }
  }

  return {
    active_matches: activeMatches,
    settlement_health: settlementHealth,
    quota_sent_days: quotaSentDays,
  };
}

function cloneState(state: TelegramAlertState): TelegramAlertState {
  const activeMatches: Record<string, ActiveMatchAlertRecord> = {};
  for (const [k, v] of Object.entries(state.active_matches)) {
    activeMatches[k] = { ...v };
  }
  return {
    active_matches: activeMatches,
    settlement_health: state.settlement_health === null
      ? null
      : {
          ...state.settlement_health,
          blocking_match_ids: [...state.settlement_health.blocking_match_ids],
        },
    quota_sent_days: { ...state.quota_sent_days },
  };
}

export class InMemoryTelegramAlertStateStore implements TelegramAlertStateStore {
  private state: TelegramAlertState | null = null;

  async load(): Promise<TelegramAlertState | null> {
    return this.state === null ? null : cloneState(this.state);
  }

  async save(state: TelegramAlertState): Promise<void> {
    this.state = cloneState(state);
  }
}

export class CloudBaseTelegramAlertStateStore implements TelegramAlertStateStore {
  private readonly collection: string;

  constructor(
    private readonly db: CloudBaseDb,
    namespace: string,
  ) {
    this.collection = cloudBaseCollectionName(namespace, "scheduler_state");
  }

  async load(): Promise<TelegramAlertState | null> {
    const row = await this.db.get(this.collection, TELEGRAM_ALERT_STATE_ID);
    if (row === null) return null;
    return normalizeState(row);
  }

  async save(state: TelegramAlertState): Promise<void> {
    const normalized = cloneState(state);
    const document: CloudBaseDocument = {
      _id: TELEGRAM_ALERT_STATE_ID,
      active_matches: normalized.active_matches,
      settlement_health: normalized.settlement_health,
      quota_sent_days: normalized.quota_sent_days,
      updated_at: new Date().toISOString(),
    };
    if (await this.db.get(this.collection, TELEGRAM_ALERT_STATE_ID)) {
      await this.db.update(this.collection, TELEGRAM_ALERT_STATE_ID, document);
    } else {
      await this.db.add(this.collection, TELEGRAM_ALERT_STATE_ID, document);
    }
  }
}

function parseBooleanFlag(raw: string | undefined, defaultValue: boolean): boolean {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return defaultValue;
  if (trimmed === "false" || trimmed === "0" || trimmed === "off" || trimmed === "no") return false;
  if (trimmed === "true" || trimmed === "1" || trimmed === "on" || trimmed === "yes") return true;
  return defaultValue;
}

function parseMutedQuotaSources(raw: string | undefined): Set<string> {
  const result = new Set<string>();
  if (!raw) return result;
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed.length > 0) result.add(trimmed);
  }
  return result;
}

function parseDailyReminderHourCst(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_DAILY_REMINDER_HOUR_CST;
  if (!/^\d{1,2}$/.test(trimmed)) return DEFAULT_DAILY_REMINDER_HOUR_CST;
  const hour = Number(trimmed);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return DEFAULT_DAILY_REMINDER_HOUR_CST;
  return hour;
}

function collectSecretsFromEnv(env: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    if (
      key.startsWith("FOOTBALL_PROVIDER_KEY_")
      || key === "FOOTBALL_PROVIDER_PROXY_TOKEN"
      || key === "FOOTBALL_TELEGRAM_BOT_TOKEN"
      || key === "FOOTBALL_DATABASE_URL"
      || key === "FOOTBALL_WECHAT_APP_SECRET"
      || key === "FOOTBALL_MATCH_CURSOR_SECRET"
    ) {
      const trimmed = value.trim();
      if (trimmed.length >= 4) secrets.push(trimmed);
    }
  }
  return secrets;
}

function pruneOldQuotaKeys(quotaSentDays: Record<string, string>, now: Date): Record<string, string> {
  const cutoffMs = now.getTime() - QUOTA_RETENTION_DAYS * DAY_MS;
  const cleaned: Record<string, string> = {};
  for (const [key, sentAt] of Object.entries(quotaSentDays)) {
    const parsedMs = Date.parse(sentAt);
    if (Number.isFinite(parsedMs)) {
      if (parsedMs >= cutoffMs) cleaned[key] = sentAt;
      continue;
    }
    const colonIndex = key.lastIndexOf(":");
    const datePart = colonIndex >= 0 ? key.slice(colonIndex + 1) : "";
    const dateMs = Date.parse(`${datePart}T00:00:00.000Z`);
    if (Number.isFinite(dateMs) && dateMs >= cutoffMs) {
      cleaned[key] = sentAt;
    }
  }
  return cleaned;
}

async function runWithTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`telegram_alert_timeout_${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resolveMatchDisplayLabel(
  repo: Pick<AppRepository, "teams">,
  match: { home_team_id?: string | null; away_team_id?: string | null },
): Promise<string> {
  const homeId = match.home_team_id ?? "";
  const awayId = match.away_team_id ?? "";
  if (!homeId && !awayId) return "主队 vs 客队";
  const teamsRepo = repo.teams;
  if (teamsRepo === undefined) return "主队 vs 客队";
  try {
    let homeName: string | undefined;
    let awayName: string | undefined;
    if (typeof teamsRepo.findByIds === "function") {
      const ids = [homeId, awayId].filter((id) => id.length > 0);
      const map = await teamsRepo.findByIds(ids);
      const home = map.get(homeId);
      const away = map.get(awayId);
      homeName = home?.name_zh?.trim() || home?.name?.trim() || undefined;
      awayName = away?.name_zh?.trim() || away?.name?.trim() || undefined;
    } else if (typeof teamsRepo.findById === "function") {
      const [home, away] = await Promise.all([
        homeId ? teamsRepo.findById(homeId) : Promise.resolve(null),
        awayId ? teamsRepo.findById(awayId) : Promise.resolve(null),
      ]);
      homeName = home?.name_zh?.trim() || home?.name?.trim() || undefined;
      awayName = away?.name_zh?.trim() || away?.name?.trim() || undefined;
    }
    return `${homeName || "主队"} vs ${awayName || "客队"}`;
  } catch {
    return "主队 vs 客队";
  }
}

export class TelegramAlertService {
  private readonly sender: TelegramAlertSender | undefined;
  private readonly stateStore: TelegramAlertStateStore;
  private readonly bizAlertsEnabled: boolean;
  private readonly mutedQuotaSources: ReadonlySet<string>;
  private readonly dailyReminderHourCst: number;
  private readonly environmentLabel: string;
  private readonly now: () => Date;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly sendTimeoutMs: number;
  private readonly tickTimeoutAlertMs: number;
  private readonly secrets: readonly string[];

  constructor(options: TelegramAlertServiceOptions = {}) {
    const env = options.env ?? {};
    this.sender = options.sender;
    this.stateStore = options.stateStore ?? new InMemoryTelegramAlertStateStore();
    this.bizAlertsEnabled = parseBooleanFlag(env.FOOTBALL_TELEGRAM_BIZ_ALERTS_ENABLED, true);
    this.mutedQuotaSources = parseMutedQuotaSources(env.FOOTBALL_TELEGRAM_ALERT_MUTE_QUOTA_SOURCES);
    this.dailyReminderHourCst = parseDailyReminderHourCst(env.FOOTBALL_TELEGRAM_DAILY_REMINDER_HOUR_CST);
    this.environmentLabel = translateEnvironment(env.FOOTBALL_ENVIRONMENT);
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_TELEGRAM_SEND_TIMEOUT_MS;
    this.tickTimeoutAlertMs = options.tickTimeoutAlertMs ?? WORKER_TICK_TIMEOUT_ALERT_TIMEOUT_MS;

    const secretSet = new Set<string>();
    for (const secret of collectSecretsFromEnv(env)) secretSet.add(secret);
    for (const secret of options.extraSecrets ?? []) {
      if (secret && secret.trim().length >= 4) secretSet.add(secret.trim());
    }
    this.secrets = [...secretSet];
  }

  isEnabled(): boolean {
    if (!this.bizAlertsEnabled || this.sender === undefined) return false;
    try {
      return this.sender.hasTelegramConfig();
    } catch {
      return false;
    }
  }

  formatText(raw: string): string {
    return redactProxySecrets(raw, this.secrets);
  }

  private async safeLoadState(): Promise<TelegramAlertState> {
    try {
      const loaded = await this.stateStore.load();
      return loaded === null ? createEmptyTelegramAlertState() : normalizeState(loaded);
    } catch (error) {
      this.log({
        event: "telegram_alert_state_load_failed",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return createEmptyTelegramAlertState();
    }
  }

  private async safeSaveState(state: TelegramAlertState): Promise<void> {
    try {
      await this.stateStore.save(state);
    } catch (error) {
      this.log({
        event: "telegram_alert_state_save_failed",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
    }
  }

  private safeErrorMessage(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return redactProxySecrets(raw, this.secrets).slice(0, 200);
  }

  private async safeSend(text: string, timeoutMs: number = this.sendTimeoutMs): Promise<boolean> {
    if (!this.isEnabled() || this.sender === undefined) return false;
    const redacted = redactProxySecrets(text, this.secrets);
    try {
      const sent = await runWithTimeout(
        () => this.sender!.sendTelegramText(redacted, { timeoutMs }),
        timeoutMs,
      );
      if (!sent) {
        this.log({ event: "telegram_alert_send_failed", level: "warn" });
      }
      return sent;
    } catch (error) {
      this.log({
        event: "telegram_alert_send_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 1：首次发现比赛需要人工录比分，立即发送 1 条通知。 */
  async notifyMatchManualNeeded(input: MatchManualNeededInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const serverNow = input.serverNow ?? this.now();
      const state = await this.safeLoadState();
      if (state.active_matches[input.matchId] !== undefined) {
        return false;
      }
      const leagueLabel = translateLeagueName(input.leagueId);
      const kickoffLabel = formatCstMonthDayTime(input.kickoffAt);
      const statusLabel = translateMatchStatus(input.matchStatus);
      const reasonLabel = input.reason?.trim() || "主源与兜底源均无合法比分";
      const text = [
        `【需人工录比分】${leagueLabel}`,
        `${input.matchLabel}（${kickoffLabel} 开球）`,
        `当前状态：${statusLabel}｜原因：${reasonLabel}`,
        `请前往管理后台手动录入赛果（环境：${this.environmentLabel}）`,
      ].join("\n");

      const sent = await this.safeSend(text);
      if (!sent) return false;

      const nowIso = serverNow.toISOString();
      state.active_matches[input.matchId] = {
        first_sent_at: nowIso,
        last_sent_at: nowIso,
        last_reminded_cst_date: formatCstDate(serverNow),
        league_id: input.leagueId,
        match_label: input.matchLabel,
        kickoff_label: kickoffLabel,
        status_label: statusLabel,
      };
      await this.safeSaveState(state);
      return true;
    } catch (error) {
      this.log({
        event: "telegram_alert_match_manual_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 1（每日汇总提醒）：每天北京时间 ≥ 09:00 对尚未在当日提醒过的未解决比赛合并发送 1 条。 */
  async maybeSendDailyMatchReminders(serverNow: Date = this.now()): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const cstHour = getCstHour(serverNow);
      if (cstHour < this.dailyReminderHourCst) return false;

      const todayCstDate = formatCstDate(serverNow);
      const state = await this.safeLoadState();
      const dueEntries = Object.entries(state.active_matches).filter(
        ([, record]) => record.last_reminded_cst_date < todayCstDate,
      );
      if (dueEntries.length === 0) return false;

      const hourLabel = `${String(this.dailyReminderHourCst).padStart(2, "0")}:00`;
      const lines = [
        `【每日 ${hourLabel} 未解决比赛提醒】共 ${dueEntries.length} 场（环境：${this.environmentLabel}）`,
        ...dueEntries.map(([, record], idx) => {
          const leagueLabel = translateLeagueName(record.league_id);
          return `${idx + 1}. ${leagueLabel}｜${record.match_label}（${record.kickoff_label} 开球）｜状态：${record.status_label}`;
        }),
        "请前往管理后台手动录入赛果",
      ];

      const sent = await this.safeSend(lines.join("\n"));
      if (!sent) return false;

      const nowIso = serverNow.toISOString();
      for (const [matchId] of dueEntries) {
        const record = state.active_matches[matchId];
        if (record !== undefined) {
          record.last_reminded_cst_date = todayCstDate;
          record.last_sent_at = nowIso;
        }
      }
      await this.safeSaveState(state);
      return true;
    } catch (error) {
      this.log({
        event: "telegram_alert_daily_reminder_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 1（自动消警）：此前告警过的比赛已拿到合法赛果进入结算流程。 */
  async notifyMatchResolved(input: MatchResolvedInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const state = await this.safeLoadState();
      const existing = state.active_matches[input.matchId];
      if (existing === undefined) return false;

      const leagueLabel = translateLeagueName(input.leagueId ?? existing.league_id);
      const matchLabel = input.matchLabel || existing.match_label;
      const hasScore = typeof input.homeScore === "number" && typeof input.awayScore === "number";
      const scorePart = hasScore ? ` ${input.homeScore}-${input.awayScore}` : "";
      const text = [
        `【已自动补齐】${leagueLabel}`,
        `${matchLabel} 已拿到赛果${scorePart}，进入结算流程（环境：${this.environmentLabel}）`,
      ].join("\n");

      delete state.active_matches[input.matchId];
      await this.safeSaveState(state);
      return await this.safeSend(text);
    } catch (error) {
      this.log({
        event: "telegram_alert_match_resolved_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 2：结算阻塞健康告警与清空恢复通知（仅首次/新增/恶化时发，绝不刷屏）。 */
  async notifySettlementHealth(input: SettlementHealthAlertInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const serverNow = input.serverNow ?? this.now();
      const nowIso = serverNow.toISOString();
      const state = await this.safeLoadState();
      const prev = state.settlement_health;
      const uniqueIds = [...new Set(input.blockingMatchIds.filter((id) => id.length > 0))].sort();

      if (!input.alert && input.waitingOver30m === 0 && input.openBlockingAnomalies === 0) {
        if (prev?.active === true) {
          const text = [
            `【结算阻塞已清空】环境：${this.environmentLabel}`,
            "所有待结算超时与阻塞异常均已处理完成",
          ].join("\n");
          const sent = await this.safeSend(text);
          if (!sent) return false;
          state.settlement_health = {
            active: false,
            waiting_over_30m: 0,
            blocking_match_ids: [],
            last_sent_at: nowIso,
          };
          await this.safeSaveState(state);
          return true;
        }
        return false;
      }

      if (!input.alert) return false;

      const prevIdSet = new Set(prev?.blocking_match_ids ?? []);
      const newIds = uniqueIds.filter((id) => !prevIdSet.has(id));
      const isFirst = prev === null || !prev.active;
      const waitingIncreased = input.waitingOver30m > (prev?.waiting_over_30m ?? 0);
      const shouldAlert = isFirst || newIds.length > 0 || waitingIncreased;

      if (!shouldAlert) {
        // 若阻塞数量回落，静默同步快照以便未来重新出现时能被判定为新增。
        if (
          prev !== null
          && (prev.waiting_over_30m !== input.waitingOver30m
            || prev.blocking_match_ids.length !== uniqueIds.length
            || prev.blocking_match_ids.some((id, idx) => id !== uniqueIds[idx]))
        ) {
          state.settlement_health = {
            active: true,
            waiting_over_30m: input.waitingOver30m,
            blocking_match_ids: uniqueIds,
            last_sent_at: prev.last_sent_at,
          };
          await this.safeSaveState(state);
        }
        return false;
      }

      const lines = [
        `【结算阻塞提醒】环境：${this.environmentLabel}`,
        `待结算超时（>30分钟）：${input.waitingOver30m} 场｜阻塞异常：${input.openBlockingAnomalies} 场`,
      ];
      if (newIds.length > 0) {
        const labels = newIds
          .map((id) => input.matchLabels?.[id]?.trim())
          .filter((label): label is string => label !== undefined && label.length > 0)
          .slice(0, 3);
        const detail = labels.length > 0 ? `（${labels.join("、")}）` : "";
        lines.push(`本次新增阻塞：${newIds.length} 场${detail}`);
      }
      if (input.oldestWaitingMinutes !== null) {
        lines.push(`最久滞留：${formatDurationMinutesZh(input.oldestWaitingMinutes)}，请去后台查看`);
      } else {
        lines.push("请前往管理后台查看处理");
      }

      const sent = await this.safeSend(lines.join("\n"));
      if (!sent) return false;

      state.settlement_health = {
        active: true,
        waiting_over_30m: input.waitingOver30m,
        blocking_match_ids: uniqueIds,
        last_sent_at: nowIso,
      };
      await this.safeSaveState(state);
      return true;
    } catch (error) {
      this.log({
        event: "telegram_alert_settlement_health_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 3：后台连续降级通知。 */
  async notifyWorkerDegraded(input: WorkerDegradedAlertInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const proxyDown = (input.skippedProxyAllDown ?? 0) > 0;
      const circuitOpen = (input.skippedCircuitOpen ?? 0) > 0;
      const reason = proxyDown && circuitOpen
        ? "海外代理不可用及上游熔断"
        : proxyDown
          ? "海外代理不可用"
          : circuitOpen
            ? "上游接口熔断"
            : "海外代理不可用或上游熔断";
      const text = [
        `【抓取服务降级】环境：${this.environmentLabel}`,
        `后台已连续 ${input.consecutiveDegradedTicks} 轮跳过外网请求（原因：${reason}）`,
        "服务仍存活未崩溃，恢复后会自动通知",
      ].join("\n");
      return await this.safeSend(text);
    } catch (error) {
      this.log({
        event: "telegram_alert_worker_degraded_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 3（恢复）：后台外网抓取恢复正常。 */
  async notifyWorkerRecovered(input: WorkerRecoveredAlertInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const text = [
        `【抓取服务已恢复】环境：${this.environmentLabel}`,
        `后台外网抓取已恢复正常（此前持续降级 ${input.previousDegradedTicks} 轮）`,
      ].join("\n");
      return await this.safeSend(text);
    } catch (error) {
      this.log({
        event: "telegram_alert_worker_recovered_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 4：数据源日额度耗尽通知（支持静音，按 `(sourceId, utcDate)` 每日最多 1 次）。 */
  async notifyProviderQuotaExhausted(input: ProviderQuotaExhaustedInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const sourceKey = input.sourceId.trim().toLowerCase();
      if (this.mutedQuotaSources.has(sourceKey)) return false;

      const serverNow = input.serverNow ?? this.now();
      const utcDate = serverNow.toISOString().slice(0, 10);
      const dedupeKey = `${sourceKey}:${utcDate}`;

      const state = await this.safeLoadState();
      state.quota_sent_days = pruneOldQuotaKeys(state.quota_sent_days, serverNow);
      if (state.quota_sent_days[dedupeKey] !== undefined) {
        return false;
      }

      const sourceLabel = translateSourceName(sourceKey);
      const resetLabel = formatCstMonthDayTime(input.resetAt);
      const text = [
        `【数据源额度用光】环境：${this.environmentLabel}`,
        `渠道：${sourceLabel}（已暂停调用）`,
        `预计恢复时间：${resetLabel}（北京时间）`,
      ].join("\n");

      const sent = await this.safeSend(text);
      if (!sent) return false;

      state.quota_sent_days[dedupeKey] = serverNow.toISOString();
      await this.safeSaveState(state);
      return true;
    } catch (error) {
      this.log({
        event: "telegram_alert_quota_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }

  /** 类别 5：后台看门狗超时即将重启（最多等待 2 秒，不阻塞退出）。 */
  async notifyWorkerTickTimeout(input: WorkerTickTimeoutInput): Promise<boolean> {
    if (!this.isEnabled()) return false;
    try {
      const totalSeconds = Math.max(1, Math.round(input.timeoutMs / 1000));
      const durationLabel = totalSeconds <= 180
        ? `${totalSeconds} 秒`
        : formatDurationMinutesZh(Math.floor(totalSeconds / 60));
      const text = [
        `【后台任务卡死重启】环境：${this.environmentLabel}`,
        `单轮抓取任务耗时超过 ${durationLabel}，服务即将自动重启`,
      ].join("\n");
      return await this.safeSend(text, this.tickTimeoutAlertMs);
    } catch (error) {
      this.log({
        event: "telegram_alert_tick_timeout_error",
        level: "warn",
        error: this.safeErrorMessage(error),
      });
      return false;
    }
  }
}
