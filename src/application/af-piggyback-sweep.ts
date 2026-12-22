import { findSupportedLeagueById, type ProviderLeagueRefs } from "../domain/config.js";
import {
  AnomalyStatus,
  AnomalyType,
  MatchStatus,
  Provider,
  ResultSource,
  SettlementStatus,
} from "../domain/enums.js";
import type { Anomaly, Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { resolveMatchDisplayLabel, type MatchAlertNotifier } from "../infrastructure/telegram-alert.js";
import { isWithinApiFootballFreeWindow } from "../provider/api-football-adapter.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { ProviderQuotaExceededError } from "../provider/http.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { isManualControlActive } from "./manual-match-control.js";
import { findFixtureForMatch, type MatchFixtureObserverRepo } from "./provider-cross-source.js";

/** 主动触发 af 兜底的冷却间隔（30 分钟）。 */
export const AF_ACTIVE_RETRY_INTERVAL_MS = 30 * 60_000;
/** 60 分钟窗口内主动触发 af 兜底的最大次数（达到后停止主动触发，但保留搭便车资格）。 */
export const AF_ACTIVE_MAX_ATTEMPTS = 2;
/** 搭便车滚动窗口天数（[昨天, 今天, 明天]）。 */
export const AF_PIGGYBACK_WINDOW_DAYS = 3;
/** 条件 B 顺路扫描的最小赛后时长（开球已过 >= 2 小时）。 */
export const AF_PIGGYBACK_MIN_ELAPSED_MS = 2 * 60 * 60_000;
/** SP 兜底单场最多尝试次数（达上限后永久跳过 SP，直接交给 af）。 */
export const SP_FALLBACK_MAX_ATTEMPTS = 2;
/** SP 兜底单场两次尝试之间的最小间隔（3 分钟）。 */
export const SP_FALLBACK_RETRY_INTERVAL_MS = 3 * 60_000;

export interface SpFallbackWatchState {
  attempts: number;
  last_attempt_at: string | null;
  stopped: boolean;
}

export function defaultSpFallbackWatchState(): SpFallbackWatchState {
  return {
    attempts: 0,
    last_attempt_at: null,
    stopped: false,
  };
}

export function parseSpFallbackWatchState(value: unknown): SpFallbackWatchState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const attempts = typeof row.attempts === "number" && Number.isInteger(row.attempts) && row.attempts >= 0
    ? row.attempts
    : 0;
  const lastAt = typeof row.last_attempt_at === "string" && Number.isFinite(Date.parse(row.last_attempt_at))
    ? row.last_attempt_at
    : null;
  return {
    attempts,
    last_attempt_at: lastAt,
    stopped: row.stopped === true || attempts >= SP_FALLBACK_MAX_ATTEMPTS,
  };
}

/** SP 兜底门控：未达 2 次上限且距上次尝试满 3 分钟（或从未尝试）才允许发请求。 */
export function canAttemptSpFallback(
  match: Match,
  watch: SpFallbackWatchState | null,
  serverNow: Date,
): boolean {
  if (!isMatchAfFallbackEligible(match)) return false;
  if (watch !== null) {
    if (watch.stopped || watch.attempts >= SP_FALLBACK_MAX_ATTEMPTS) return false;
    if (watch.last_attempt_at !== null) {
      const lastMs = Date.parse(watch.last_attempt_at);
      if (Number.isFinite(lastMs) && serverNow.getTime() - lastMs < SP_FALLBACK_RETRY_INTERVAL_MS) {
        return false;
      }
    }
  }
  return true;
}

export async function readSpFallbackWatch(
  repo: Pick<AfWatchRepoPort, "anomalies">,
  matchId: string,
): Promise<SpFallbackWatchState | null> {
  if (repo.anomalies === undefined) return null;
  const anomaly = await repo.anomalies.findByKey(`${matchId}:${AnomalyType.ProviderResultPending}`);
  if (anomaly === null) return null;
  return parseSpFallbackWatchState(anomaly.details?.sp_fallback);
}

export async function writeSpFallbackWatch(
  repo: AfWatchRepoPort,
  matchId: string,
  watch: SpFallbackWatchState,
  serverNow: Date,
  extraDetails: Record<string, unknown> = {},
): Promise<void> {
  if (repo.anomalies === undefined && repo.withTransaction === undefined) return;
  const write = async (anomalies: NonNullable<AppRepository["anomalies"]>) => {
    const key = `${matchId}:${AnomalyType.ProviderResultPending}`;
    const existing = await anomalies.findByKey(key);
    if (existing === null && watch.attempts === 0 && !watch.stopped) return;
    const mergedDetails: Record<string, unknown> = {
      ...(existing?.details ?? {}),
      ...extraDetails,
      sp_fallback: watch,
    };
    if (existing !== null && existing.status === AnomalyStatus.Resolved && watch.attempts === 0 && !watch.stopped) {
      await anomalies.update({
        ...existing,
        details: mergedDetails,
      });
      return;
    }
    await persistAnomalyInTransaction(
      { anomalies },
      matchId,
      AnomalyType.ProviderResultPending,
      { open: existing?.status === AnomalyStatus.Open || watch.attempts > 0 || watch.stopped, blocking: false },
      mergedDetails,
      serverNow,
    );
  };
  if (repo.withTransaction !== undefined) {
    await repo.withTransaction(async (tx) => {
      if (tx.anomalies !== undefined) await write(tx.anomalies);
    });
    return;
  }
  if (repo.anomalies !== undefined) {
    await write(repo.anomalies);
  }
}

export async function recordSpFallbackAttempt(
  repo: AfWatchRepoPort,
  match: Match,
  serverNow: Date,
): Promise<SpFallbackWatchState> {
  const existing = await readSpFallbackWatch(repo, match.match_id);
  const base = existing ?? defaultSpFallbackWatchState();
  const nextAttempts = base.attempts + 1;
  const next: SpFallbackWatchState = {
    attempts: nextAttempts,
    last_attempt_at: serverNow.toISOString(),
    stopped: nextAttempts >= SP_FALLBACK_MAX_ATTEMPTS,
  };
  await writeSpFallbackWatch(repo, match.match_id, next, serverNow);
  return next;
}

export async function clearSpFallbackWatch(
  repo: AfWatchRepoPort,
  matchId: string,
  serverNow: Date,
): Promise<void> {
  const existing = await readSpFallbackWatch(repo, matchId);
  if (existing === null || (existing.attempts === 0 && existing.last_attempt_at === null && !existing.stopped)) {
    return;
  }
  await writeSpFallbackWatch(repo, matchId, defaultSpFallbackWatchState(), serverNow);
}

export interface AfFallbackWatchState {
  /** 是否具备 3 天内搭便车资格；首次进入 af 兜底置 true，结算或超 3 天窗口置 false */
  eligible: boolean;
  /** 本场主动触发 af 的次数（0..2），>=2 时停止主动触发但保留搭便车资格 */
  active_attempts: number;
  /** 最近一次主动触发 af 的 UTC ISO 时间，用于 30 分钟冷却门控 */
  last_active_attempt_at: string | null;
  /** 主动触发已停止（active_attempts >= 2） */
  active_stopped: boolean;
  /** 是否存在 SP 已查到的 AET/PEN 待命结果（若 af 2 次未命中或超窗，立刻放行采纳 SP） */
  sp_aet_pen_pending: boolean;
  /** 首次打标时间 */
  tagged_at: string;
}

export function defaultAfFallbackWatchState(serverNow: Date): AfFallbackWatchState {
  return {
    eligible: true,
    active_attempts: 0,
    last_active_attempt_at: null,
    active_stopped: false,
    sp_aet_pen_pending: false,
    tagged_at: serverNow.toISOString(),
  };
}

export function parseAfFallbackWatchState(value: unknown): AfFallbackWatchState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.eligible !== "boolean") return null;
  const attempts = typeof row.active_attempts === "number" && Number.isInteger(row.active_attempts) && row.active_attempts >= 0
    ? row.active_attempts
    : 0;
  const lastAt = typeof row.last_active_attempt_at === "string" && Number.isFinite(Date.parse(row.last_active_attempt_at))
    ? row.last_active_attempt_at
    : null;
  const taggedAt = typeof row.tagged_at === "string" && Number.isFinite(Date.parse(row.tagged_at))
    ? row.tagged_at
    : new Date(0).toISOString();
  return {
    eligible: row.eligible,
    active_attempts: attempts,
    last_active_attempt_at: lastAt,
    active_stopped: row.active_stopped === true || attempts >= AF_ACTIVE_MAX_ATTEMPTS,
    sp_aet_pen_pending: row.sp_aet_pen_pending === true,
    tagged_at: taggedAt,
  };
}

function kickoffUtcDate(match: Match): string {
  const kickoff = match.kickoff_at instanceof Date ? match.kickoff_at : new Date(match.kickoff_at);
  return kickoff.toISOString().slice(0, 10);
}

function kickoffMs(match: Match): number {
  return match.kickoff_at instanceof Date ? match.kickoff_at.getTime() : new Date(match.kickoff_at).getTime();
}

export function isMatchAfFallbackEligible(match: Match): boolean {
  if (match.superseded_by != null) return false;
  if (isManualControlActive(match)) return false;
  if (match.result_source === ResultSource.Admin) return false;
  if (
    match.match_status === MatchStatus.Cancelled ||
    match.match_status === MatchStatus.Postponed ||
    match.match_status === MatchStatus.Abandoned
  ) {
    return false;
  }
  if (
    match.match_status === MatchStatus.Finished &&
    match.settlement_status === SettlementStatus.Settled
  ) {
    return false;
  }
  return true;
}

/** 主动触发 af 的门控判断（四项条件必须同时满足）。 */
export function canActivelyTriggerAf(
  match: Match,
  watch: AfFallbackWatchState | null,
  serverNow: Date,
): boolean {
  if (!isMatchAfFallbackEligible(match)) return false;
  if (match.match_status === MatchStatus.Finished && match.result_version > 0) return false;
  if (!isWithinApiFootballFreeWindow(kickoffUtcDate(match), serverNow)) return false;
  if (watch !== null) {
    if (watch.active_stopped || watch.active_attempts >= AF_ACTIVE_MAX_ATTEMPTS) return false;
    if (watch.last_active_attempt_at !== null) {
      const elapsed = serverNow.getTime() - Date.parse(watch.last_active_attempt_at);
      if (elapsed < AF_ACTIVE_RETRY_INTERVAL_MS) return false;
    }
  }
  return true;
}

/** 判断 SP 的 AET/PEN 是否满足放行采纳条件（任一满足即可放行）。 */
export function isSpAetPenFallbackAllowed(params: {
  match: Match;
  serverNow: Date;
  watch: AfFallbackWatchState | null;
  afEnabled?: boolean | undefined;
  afQuotaExhausted?: boolean | undefined;
}): boolean {
  if (!isWithinApiFootballFreeWindow(kickoffUtcDate(params.match), params.serverNow)) return true;
  if (params.afEnabled === false || params.afQuotaExhausted === true) return true;
  if (params.watch?.active_stopped === true) return true;
  return false;
}

export type AfWatchRepoPort = {
  anomalies?: AppRepository["anomalies"];
  withTransaction?: AppRepository["withTransaction"];
};

export async function readAfFallbackWatch(
  repo: Pick<AfWatchRepoPort, "anomalies">,
  matchId: string,
): Promise<AfFallbackWatchState | null> {
  if (repo.anomalies === undefined) return null;
  const anomaly = await repo.anomalies.findByKey(`${matchId}:${AnomalyType.ProviderResultPending}`);
  if (anomaly === null) return null;
  return parseAfFallbackWatchState(anomaly.details?.af_fallback);
}

export async function writeAfFallbackWatch(
  repo: AfWatchRepoPort,
  matchId: string,
  watch: AfFallbackWatchState,
  serverNow: Date,
  extraDetails: Record<string, unknown> = {},
): Promise<void> {
  if (repo.anomalies === undefined && repo.withTransaction === undefined) return;
  const write = async (anomalies: NonNullable<AppRepository["anomalies"]>) => {
    const key = `${matchId}:${AnomalyType.ProviderResultPending}`;
    const existing = await anomalies.findByKey(key);
    if (!watch.eligible && existing === null) return;
    const mergedDetails: Record<string, unknown> = {
      ...(existing?.details ?? {}),
      ...extraDetails,
      af_fallback: watch,
    };
    if (existing !== null && existing.status === AnomalyStatus.Resolved && !watch.eligible) {
      await anomalies.update({
        ...existing,
        details: mergedDetails,
      });
      return;
    }
    await persistAnomalyInTransaction(
      { anomalies },
      matchId,
      AnomalyType.ProviderResultPending,
      { open: existing?.status === AnomalyStatus.Open || watch.eligible, blocking: false },
      mergedDetails,
      serverNow,
    );
  };
  if (repo.withTransaction !== undefined) {
    await repo.withTransaction(async (tx) => {
      if (tx.anomalies !== undefined) await write(tx.anomalies);
    });
    return;
  }
  if (repo.anomalies !== undefined) {
    await write(repo.anomalies);
  }
}

/** 超出 3 天窗口时自动摘除 af_fallback 标签。 */
export async function pruneExpiredAfFallbackWatch(
  repo: AfWatchRepoPort,
  match: Match,
  serverNow: Date,
): Promise<{ pruned: boolean; watch: AfFallbackWatchState | null }> {
  const watch = await readAfFallbackWatch(repo, match.match_id);
  if (watch === null || !watch.eligible) return { pruned: false, watch };
  if (isWithinApiFootballFreeWindow(kickoffUtcDate(match), serverNow)) {
    return { pruned: false, watch };
  }
  const next: AfFallbackWatchState = {
    ...watch,
    eligible: false,
    active_stopped: true,
  };
  await writeAfFallbackWatch(repo, match.match_id, next, serverNow);
  return { pruned: true, watch: next };
}

/** 仅对本轮主动触发 af 且未命中的比赛递增 active_attempts。 */
export async function recordAfActiveAttemptFailure(
  repo: AfWatchRepoPort,
  match: Match,
  serverNow: Date,
  options: { spAetPenPending?: boolean } = {},
): Promise<AfFallbackWatchState> {
  const existing = await readAfFallbackWatch(repo, match.match_id);
  const base = existing ?? defaultAfFallbackWatchState(serverNow);
  const nextAttempts = base.active_attempts + 1;
  const inWindow = isWithinApiFootballFreeWindow(kickoffUtcDate(match), serverNow);
  const next: AfFallbackWatchState = {
    eligible: inWindow,
    active_attempts: nextAttempts,
    last_active_attempt_at: serverNow.toISOString(),
    active_stopped: nextAttempts >= AF_ACTIVE_MAX_ATTEMPTS,
    sp_aet_pen_pending: options.spAetPenPending ?? base.sp_aet_pen_pending,
    tagged_at: base.tagged_at,
  };
  await writeAfFallbackWatch(repo, match.match_id, next, serverNow);
  return next;
}

export async function clearAfFallbackWatch(
  repo: AfWatchRepoPort,
  matchId: string,
  serverNow: Date,
): Promise<void> {
  const existing = await readAfFallbackWatch(repo, matchId);
  if (existing === null || (!existing.eligible && !existing.sp_aet_pen_pending)) return;
  await writeAfFallbackWatch(
    repo,
    matchId,
    { ...existing, eligible: false, sp_aet_pen_pending: false },
    serverNow,
  );
}

export interface AfPiggybackSweepDeps {
  repo: AppRepository;
  activeTriggerMatchIds: readonly string[];
  fetchByDate: (date: string) => Promise<readonly ApiFootballFixture[]>;
  applyFixture?: (
    fixture: ApiFootballFixture,
    payload: Record<string, unknown>,
    serverNow: Date,
  ) => Promise<{ kind: string; match_id: string | null }>;
  serverNow: Date;
  providerLeagueRefs?: ProviderLeagueRefs | undefined;
  candidateMatches?: readonly Match[] | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  telegramAlert?: MatchAlertNotifier | undefined;
}

export interface AfPiggybackSweepResult {
  triggered: boolean;
  dates_fetched: string[];
  scanned_match_ids: string[];
  matched_match_ids: string[];
  applied_match_ids: string[];
  expired_untagged_match_ids: string[];
  quota_exhausted: boolean;
}

async function listTaggedMatchIds(repo: AppRepository): Promise<string[]> {
  if (repo.anomalies === undefined || typeof repo.anomalies.findPage !== "function") return [];
  const ids: string[] = [];
  let after: { last_seen_at: Date; anomaly_id: string } | null = null;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const page = await repo.anomalies.findPage({
      status: AnomalyStatus.Open,
      blocking: false,
      after,
      limit: 200,
    });
    for (const anomaly of page.items as Anomaly[]) {
      if (anomaly.type !== AnomalyType.ProviderResultPending) continue;
      const watch = parseAfFallbackWatchState(anomaly.details?.af_fallback);
      if (watch?.eligible === true) {
        ids.push(anomaly.match_id);
      }
    }
    if (!page.has_more || page.items.length === 0) break;
    const last = page.items[page.items.length - 1]!;
    after = { last_seen_at: last.last_seen_at, anomaly_id: last.anomaly_id };
  }
  return ids;
}

async function collectCandidateMatches(
  repo: AppRepository,
  serverNow: Date,
  explicitCandidates?: readonly Match[],
  activeTriggerMatchIds: readonly string[] = [],
): Promise<Match[]> {
  const byId = new Map<string, Match>();
  const add = (match: Match | null | undefined) => {
    if (match == null) return;
    byId.set(match.match_id, match);
  };
  if (explicitCandidates !== undefined) {
    for (const match of explicitCandidates) add(match);
  } else {
    const windowMatches = await repo.matches.findActiveWindow({
      jobType: "post_finish_verify",
      now: serverNow,
      limit: 500,
    });
    for (const match of windowMatches) add(match);
    const taggedIds = await listTaggedMatchIds(repo);
    if (typeof repo.matches.findById === "function") {
      for (const matchId of taggedIds) {
        if (!byId.has(matchId)) add(await repo.matches.findById(matchId));
      }
    }
  }
  if (typeof repo.matches.findById === "function") {
    for (const matchId of activeTriggerMatchIds) {
      if (!byId.has(matchId)) add(await repo.matches.findById(matchId));
    }
  }
  return [...byId.values()];
}

/**
 * 3 天内“搭便车”顺路全扫：
 * 任意 1 场满足主动触发 af 条件时，顺路扫一遍 3 天内所有已打标（含 active_stopped）
 * 及已过开球 >= 2h 仍未结的受支持联赛比赛。搭便车不递增 active_attempts。
 */
export async function runAfPiggybackSweep(
  deps: AfPiggybackSweepDeps,
): Promise<AfPiggybackSweepResult> {
  const empty: AfPiggybackSweepResult = {
    triggered: false,
    dates_fetched: [],
    scanned_match_ids: [],
    matched_match_ids: [],
    applied_match_ids: [],
    expired_untagged_match_ids: [],
    quota_exhausted: false,
  };
  if (deps.activeTriggerMatchIds.length === 0) return empty;

  const allCandidates = await collectCandidateMatches(
    deps.repo,
    deps.serverNow,
    deps.candidateMatches,
    deps.activeTriggerMatchIds,
  );
  const candidateById = new Map(allCandidates.map((match) => [match.match_id, match]));

  const activeTriggers = new Set<string>();
  const watchByMatchId = new Map<string, AfFallbackWatchState | null>();
  const expiredUntagged: string[] = [];

  for (const match of allCandidates) {
    const pruned = await pruneExpiredAfFallbackWatch(deps.repo, match, deps.serverNow);
    if (pruned.pruned) {
      expiredUntagged.push(match.match_id);
      if (deps.telegramAlert !== undefined && match.settlement_status !== SettlementStatus.Settled) {
        const matchLabel = await resolveMatchDisplayLabel(deps.repo, match);
        await deps.telegramAlert.notifyMatchManualNeeded({
          matchId: match.match_id,
          leagueId: match.league_id,
          matchLabel,
          kickoffAt: match.kickoff_at,
          matchStatus: match.match_status,
          reason: "超出兜底窗口仍未拿到合法比分",
          serverNow: deps.serverNow,
        });
      }
    }
    watchByMatchId.set(match.match_id, pruned.watch);
  }

  for (const matchId of deps.activeTriggerMatchIds) {
    const match = candidateById.get(matchId);
    if (match === undefined) continue;
    const watch = watchByMatchId.get(matchId) ?? await readAfFallbackWatch(deps.repo, matchId);
    watchByMatchId.set(matchId, watch);
    if (canActivelyTriggerAf(match, watch, deps.serverNow)) {
      activeTriggers.add(matchId);
    }
  }

  if (activeTriggers.size === 0) {
    return { ...empty, expired_untagged_match_ids: expiredUntagged };
  }

  // 构建本轮顺路扫描集合：条件 A（3 天内已打标，含 active_stopped）或 条件 B（开球 >=2h 未结）
  const sweepSet: Match[] = [];
  for (const match of allCandidates) {
    if (!isMatchAfFallbackEligible(match)) continue;
    const league = findSupportedLeagueById(match.league_id);
    if (league === undefined) continue;
    if (!isWithinApiFootballFreeWindow(kickoffUtcDate(match), deps.serverNow)) continue;

    const watch = watchByMatchId.get(match.match_id) ?? null;
    const isActive = activeTriggers.has(match.match_id);
    const condA = watch?.eligible === true;
    const condB =
      deps.serverNow.getTime() - kickoffMs(match) >= AF_PIGGYBACK_MIN_ELAPSED_MS &&
      (match.result_version === 0 || match.match_status !== MatchStatus.Finished);
    if (isActive || condA || condB) {
      sweepSet.push(match);
    }
  }

  const datesToFetch = [...new Set(sweepSet.map((match) => kickoffUtcDate(match)))]
    .filter((date) => isWithinApiFootballFreeWindow(date, deps.serverNow))
    .sort();

  const fixturesByDate = new Map<string, readonly ApiFootballFixture[]>();
  const datesFetched: string[] = [];
  let quotaExhausted = false;

  for (const date of datesToFetch) {
    try {
      const rows = await deps.fetchByDate(date);
      fixturesByDate.set(date, rows);
      datesFetched.push(date);
    } catch (error) {
      if (error instanceof ProviderQuotaExceededError) {
        quotaExhausted = true;
        deps.log?.({
          event: "af_piggyback_quota_exhausted",
          date,
        });
        break;
      }
      deps.log?.({
        event: "af_piggyback_fetch_failed",
        date,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const matchedIds: string[] = [];
  const appliedIds: string[] = [];

  for (const match of sweepSet) {
    const league = findSupportedLeagueById(match.league_id);
    if (league === undefined) continue;
    const date = kickoffUtcDate(match);
    const dayRows = fixturesByDate.get(date);
    if (dayRows === undefined) continue;

    const leagueRows = dayRows.filter(
      (row) => String(row.league.id) === league.api_football_league_id,
    );
    const matchProviderMappings = deps.repo.matchProviderMappings;
    const raw = matchProviderMappings === undefined
      ? undefined
      : await findFixtureForMatch({
          repo: { ...deps.repo, matchProviderMappings } as MatchFixtureObserverRepo,
          match,
          fixtures: leagueRows,
          serverNow: deps.serverNow,
          expectedProvider: Provider.ApiFootball,
          ...(deps.providerLeagueRefs === undefined ? {} : { providerLeagueRefs: deps.providerLeagueRefs }),
        });

    let hitFinished = false;
    if (raw !== undefined) {
      const normalized = normalizeFixture(raw, deps.providerLeagueRefs, deps.serverNow, match.season_id);
      if (
        !normalized.entityFailed &&
        normalized.fixture.status.kind === MatchStatus.Finished &&
        normalized.fixture.fulltime !== null
      ) {
        hitFinished = true;
        matchedIds.push(match.match_id);
        if (deps.applyFixture !== undefined) {
          const outcome = await deps.applyFixture(raw, { fixture: raw }, deps.serverNow);
          if (outcome.kind === "applied" || outcome.kind === "unchanged" || outcome.kind === "pending") {
            appliedIds.push(match.match_id);
            await clearAfFallbackWatch(deps.repo, match.match_id, deps.serverNow);
            if (deps.telegramAlert !== undefined) {
              const matchLabel = await resolveMatchDisplayLabel(deps.repo, match);
              await deps.telegramAlert.notifyMatchResolved({
                matchId: match.match_id,
                leagueId: match.league_id,
                matchLabel,
                homeScore: normalized.fixture.fulltime.home,
                awayScore: normalized.fixture.fulltime.away,
                serverNow: deps.serverNow,
              });
            }
          }
        } else {
          await clearAfFallbackWatch(deps.repo, match.match_id, deps.serverNow);
          if (deps.telegramAlert !== undefined) {
            const matchLabel = await resolveMatchDisplayLabel(deps.repo, match);
            await deps.telegramAlert.notifyMatchResolved({
              matchId: match.match_id,
              leagueId: match.league_id,
              matchLabel,
              homeScore: normalized.fixture.fulltime.home,
              awayScore: normalized.fixture.fulltime.away,
              serverNow: deps.serverNow,
            });
          }
        }
      }
    }

    if (!hitFinished && activeTriggers.has(match.match_id)) {
      const nextWatch = await recordAfActiveAttemptFailure(deps.repo, match, deps.serverNow);
      if (deps.telegramAlert !== undefined && nextWatch.active_stopped && !nextWatch.sp_aet_pen_pending) {
        const matchLabel = await resolveMatchDisplayLabel(deps.repo, match);
        await deps.telegramAlert.notifyMatchManualNeeded({
          matchId: match.match_id,
          leagueId: match.league_id,
          matchLabel,
          kickoffAt: match.kickoff_at,
          matchStatus: match.match_status,
          reason: "主源与兜底源均无合法比分",
          serverNow: deps.serverNow,
        });
      }
    }
  }

  return {
    triggered: true,
    dates_fetched: datesFetched,
    scanned_match_ids: sweepSet.map((match) => match.match_id),
    matched_match_ids: matchedIds,
    applied_match_ids: appliedIds,
    expired_untagged_match_ids: expiredUntagged,
    quota_exhausted: quotaExhausted,
  };
}
