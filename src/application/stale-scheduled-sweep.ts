/**
 * 过期 scheduled 兜底清扫。
 *
 * 入库守卫只能阻止"新"的过期非终态 fixture；已经进来的脏数据仍会被
 * next_poll_at 兜底（缺失 next_poll_at + scheduled/live + 已开球）无限轮询。
 * 只清 next_poll_at 不足以停止轮询，必须把 match_status 落到终态 cancelled。
 */
import { AnomalyType, MatchStatus } from "../domain/enums.js";
import { internalError } from "../domain/errors.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { isManualControlActive } from "./manual-match-control.js";

/**
 * 开球超过 7 天仍是 scheduled 且没有复查结论的场次视为脏数据。
 * 与入库守卫 `STALE_NON_TERMINAL_FIXTURE_GRACE_MS` 对齐，避免真实改期场次
 * 在 2 天时被误杀后、上游继续推送时再触发 E4 阻塞冲突。
 */
export const STALE_SCHEDULED_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** 单轮最多处理 200 场，避免一次周期任务占用过多数据库时间。 */
export const STALE_SCHEDULED_SWEEP_LIMIT = 200;

export interface StaleScheduledSweepResult {
  scanned: number;
  updated: number;
  skipped: number;
}

export interface StaleScheduledSweepOptions {
  limit?: number;
  log?: (entry: Record<string, unknown>) => void;
}

function isSweepable(match: Match, cutoff: Date): boolean {
  return match.match_status === MatchStatus.Scheduled &&
    !isManualControlActive(match) &&
    match.superseded_by == null &&
    match.recheck_status == null &&
    match.kickoff_at.getTime() < cutoff.getTime();
}

/**
 * 扫描并落终态。幂等：已 cancelled / 已有 recheck_status / 已被替代的场次不会再改。
 */
export async function sweepStaleScheduledMatches(
  repo: AppRepository,
  serverNow: Date,
  options: StaleScheduledSweepOptions = {},
): Promise<StaleScheduledSweepResult> {
  const limit = Math.min(
    STALE_SCHEDULED_SWEEP_LIMIT,
    Math.max(0, options.limit ?? STALE_SCHEDULED_SWEEP_LIMIT),
  );
  const cutoff = new Date(serverNow.getTime() - STALE_SCHEDULED_GRACE_MS);
  const findByKickoffWindow = repo.matches.findByKickoffWindow;
  if (findByKickoffWindow === undefined) {
    throw internalError("过期 scheduled 清扫缺少 matches.findByKickoffWindow 端口");
  }

  const candidates = await findByKickoffWindow.call(repo.matches, {
    from: new Date(0),
    // 查询上界含等号；减 1ms 才能严格表达 kickoff_at < now - 7 天。
    to: new Date(cutoff.getTime() - 1),
    status: MatchStatus.Scheduled,
    limit,
  });

  let updated = 0;
  let skipped = 0;
  for (const candidate of candidates) {
    if (!isSweepable(candidate, cutoff)) {
      skipped += 1;
      continue;
    }
    const didUpdate = await repo.withTransaction(async (tx) => {
      const patchFields = tx.matches.patchFields;
      if (patchFields === undefined) {
        throw internalError("过期 scheduled 清扫缺少 matches.patchFields 端口");
      }
      const locked = tx.matches.findByIdForUpdate === undefined
        ? await tx.matches.findById(candidate.match_id)
        : await tx.matches.findByIdForUpdate(candidate.match_id);
      // 事务内以最新行为准：期间被状态机推进或人工处理的场次直接放弃。
      if (locked === null || !isSweepable(locked, cutoff)) return false;

      await patchFields(locked.match_id, {
        match_status: MatchStatus.Cancelled,
        recheck_status: "missed",
        next_poll_at: null,
        updated_at: serverNow,
      });
      if (tx.anomalies !== undefined) {
        await persistAnomalyInTransaction(
          tx,
          locked.match_id,
          AnomalyType.ProviderDataInvalid,
          { open: true, blocking: false },
          {
            reason: "stale_scheduled_swept",
            match_id: locked.match_id,
            league_id: locked.league_id,
            season_id: locked.season_id,
            kickoff_at: locked.kickoff_at,
            last_status: locked.match_status,
          },
          serverNow,
        );
      }
      return true;
    });
    if (didUpdate) updated += 1;
    else skipped += 1;
  }

  options.log?.({
    event: "stale_scheduled_swept",
    scanned: candidates.length,
    updated,
    skipped,
    limit: STALE_SCHEDULED_SWEEP_LIMIT,
  });

  return { scanned: candidates.length, updated, skipped };
}
