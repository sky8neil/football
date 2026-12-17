import { newUuid } from "../domain/ids.js";
import type { Match } from "../domain/types.js";
import type { JobLockRepository } from "../infrastructure/repositories.js";
import {
  COLLECTOR_SYNC_RENEW_INTERVAL_MS,
  startJobLockRenewal,
} from "./provider-sync-job.js";

export const DUE_MATCH_POLL_LOCK_KEY = "sync:due_match_poll";
export const DUE_MATCH_POLL_LEASE_MS = 90_000;
export const DUE_MATCH_POLL_RENEW_INTERVAL_MS = COLLECTOR_SYNC_RENEW_INTERVAL_MS;

export interface DueMatchPollRepository {
  matches?: {
    findDueByNextPollAt?: (
      now: Date,
      options?: { includeMissingNextPollAt?: boolean },
    ) => Promise<Match[]>;
  };
  jobLocks?: JobLockRepository;
}

export type DueMatchPollResult =
  | { bucket: "skipped"; reason: "lock_held"; match_ids: string[] }
  | { bucket: "ran"; match_ids: string[] }
  | { bucket: "unavailable"; match_ids: string[] };

export interface DueMatchPollLease {
  lock_key: string;
  owner_id: string;
  lease_generation: string;
  assertHeld(): Promise<void>;
  release(): Promise<void>;
}

export async function acquireDueMatchPollLease(
  repo: DueMatchPollRepository,
  serverNow: Date,
  log?: (entry: Record<string, unknown>) => void,
): Promise<DueMatchPollLease | null> {
  const jobLocks = repo.jobLocks;
  if (!jobLocks) return null;

  const ownerId = newUuid();
  const wallNowMs = Date.now();
  const effectiveNowMs = Math.max(wallNowMs, serverNow.getTime());
  const leaseUntil = new Date(effectiveNowMs + DUE_MATCH_POLL_LEASE_MS);
  const acquired = effectiveNowMs > wallNowMs
    ? await jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, ownerId, leaseUntil, new Date(effectiveNowMs))
    : await jobLocks.acquire(DUE_MATCH_POLL_LOCK_KEY, ownerId, leaseUntil);
  if (!acquired) {
    log?.({ event: "due_match_poll_skipped", reason: "lock_held" });
    return null;
  }

  const leaseGeneration = `${ownerId}:${effectiveNowMs}`;
  const renewal = startJobLockRenewal({ jobLocks }, DUE_MATCH_POLL_LOCK_KEY, ownerId, {
    leaseMs: DUE_MATCH_POLL_LEASE_MS,
    renewIntervalMs: DUE_MATCH_POLL_RENEW_INTERVAL_MS,
    ...(effectiveNowMs > wallNowMs ? { now: () => Math.max(Date.now(), serverNow.getTime()) } : {}),
  });

  return {
    lock_key: DUE_MATCH_POLL_LOCK_KEY,
    owner_id: ownerId,
    lease_generation: leaseGeneration,
    assertHeld: () => renewal.assertHeld(),
    release: async () => {
      renewal.stop();
      await jobLocks.release(DUE_MATCH_POLL_LOCK_KEY, ownerId).catch(() => undefined);
    },
  };
}

export async function runDueMatchPoll(
  repo: DueMatchPollRepository,
  serverNow: Date,
  log?: (entry: Record<string, unknown>) => void,
  skipLock = false,
): Promise<DueMatchPollResult> {
  const jobLocks = repo.jobLocks;
  const matchesRepo = repo.matches;
  const findDueByNextPollAt = matchesRepo?.findDueByNextPollAt;
  if (!jobLocks || typeof findDueByNextPollAt !== "function") {
    return { bucket: "unavailable", match_ids: [] };
  }

  const lease = skipLock ? null : await acquireDueMatchPollLease(repo, serverNow, log);
  if (!skipLock && lease === null) {
    return { bucket: "skipped", reason: "lock_held", match_ids: [] };
  }

  try {
    // 回填尚未证明可靠覆盖（首轮 periodic 前、periodic 失败、重启或分页并发）时，
    // 保留缺失 next_poll_at 的实时兜底，避免历史比赛漏轮询。
    const matches = await findDueByNextPollAt.call(matchesRepo, serverNow);
    return { bucket: "ran", match_ids: matches.map((match) => match.match_id) };
  } finally {
    if (lease !== null) await lease.release();
  }
}
