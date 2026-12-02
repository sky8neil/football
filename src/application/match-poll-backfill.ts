import { MatchStatus } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { computeNextPollAt } from "./match-poll-scheduler.js";

export interface MatchPollBackfillResult {
  scanned: number;
  backfilled: number;
  skipped: number;
  errors: unknown[];
}

export async function backfillMissingNextPollAt(
  repo: AppRepository,
  serverNow: Date,
  log?: (entry: Record<string, unknown>) => void,
): Promise<MatchPollBackfillResult> {
  const findMissingNextPollAt = repo.matches.findMissingNextPollAt;
  if (typeof findMissingNextPollAt !== "function") {
    return { scanned: 0, backfilled: 0, skipped: 0, errors: [] };
  }

  let candidates: Match[];
  try {
    candidates = await findMissingNextPollAt.call(repo.matches);
  } catch (error) {
    return { scanned: 0, backfilled: 0, skipped: 0, errors: [error] };
  }

  let backfilled = 0;
  let skipped = 0;
  const errors: unknown[] = [];
  for (const candidate of candidates) {
    try {
      const wrote = await repo.withTransaction(async (tx) => {
        const { findByIdForUpdate, patchFields } = tx.matches;
        if (findByIdForUpdate === undefined || patchFields === undefined) {
          throw new Error("match poll backfill requires findByIdForUpdate and patchFields");
        }
        const current = await findByIdForUpdate.call(tx.matches, candidate.match_id);
        if (
          current === null ||
          current.superseded_by != null ||
          current.next_poll_at != null ||
          (current.match_status !== MatchStatus.Scheduled && current.match_status !== MatchStatus.Live)
        ) {
          return false;
        }
        const nextPollAt = backfillNextPollAt(current, serverNow);
        await patchFields.call(tx.matches, current.match_id, {
          next_poll_at: nextPollAt,
          updated_at: serverNow,
        });
        return true;
      });
      if (wrote) backfilled += 1;
      else skipped += 1;
    } catch (error) {
      errors.push(error);
      log?.({
        event: "match_poll_backfill_error",
        match_id: candidate.match_id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (backfilled > 0 || errors.length > 0) {
    log?.({
      event: "match_poll_backfill",
      scanned: candidates.length,
      backfilled,
      skipped,
      errors: errors.length,
    });
  }
  return { scanned: candidates.length, backfilled, skipped, errors };
}

function backfillNextPollAt(match: Match, serverNow: Date): Date {
  const kickedOff = match.match_status === MatchStatus.Live
    || match.kickoff_at.getTime() <= serverNow.getTime();
  if (kickedOff) return new Date(serverNow.getTime());
  const change = computeNextPollAt(match, null, serverNow);
  return change.next_poll_at instanceof Date ? change.next_poll_at : serverNow;
}
