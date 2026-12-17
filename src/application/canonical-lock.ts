import { conflictError, internalError } from "../domain/errors.js";
import type { Match } from "../domain/types.js";
import type { UnitOfWork } from "../infrastructure/repositories.js";

/** canonical 组在锁内发生变化。调用方必须回滚当前事务，再按新组另开事务。 */
export class CanonicalGroupMoved extends Error {
  constructor() {
    super("CANONICAL_GROUP_MOVED");
    this.name = "CanonicalGroupMoved";
  }
}

export interface CanonicalEvidenceGuard {
  match_id: string;
  evidence_version: number;
}

export async function assertCanonicalEvidenceApplying(
  tx: UnitOfWork,
  guard: CanonicalEvidenceGuard,
): Promise<void> {
  const match = await tx.matches.findById(guard.match_id);
  if (match === null) {
    throw conflictError("EVIDENCE_VERSION_CONFLICT", "开赛证据版本已变化");
  }
  const canonical = match.canonical_match_id ?? match.match_id;
  const lock = tx.matches.lockByCanonicalMatchId;
  if (lock === undefined) {
    throw conflictError("EVIDENCE_VERSION_CONFLICT", "缺少 canonical 比赛锁");
  }
  const locked = await lock(canonical);
  if (!locked.some((row) => row.match_id === guard.match_id)) {
    throw conflictError("EVIDENCE_VERSION_CONFLICT", "目标比赛不在锁内");
  }
  for (const row of locked) {
    if ((row.evidence_version ?? 0) !== guard.evidence_version || row.eligibility_state !== "applying") {
      throw conflictError("EVIDENCE_VERSION_CONFLICT", "开赛证据版本已变化");
    }
  }
}

export async function lockCanonicalGroup(
  tx: UnitOfWork,
  matchId: string,
): Promise<{ match: Match; locked: Match[] }> {
  const lock = tx.matches.lockByCanonicalMatchId;
  if (lock === undefined) throw internalError("缺少 canonical 比赛锁");
  const initial = await tx.matches.findById(matchId);
  if (initial === null) throw internalError("目标比赛不在锁内");
  const canonical = initial.canonical_match_id ?? initial.match_id;
  const locked = await lock(canonical);
  const fresh = locked.find((row) => row.match_id === matchId);
  if (fresh === undefined) {
    const reread = await tx.matches.findById(matchId);
    if (reread !== null && (reread.canonical_match_id ?? reread.match_id) !== canonical) {
      throw new CanonicalGroupMoved();
    }
    throw internalError("目标比赛不在锁内");
  }
  if ((fresh.canonical_match_id ?? fresh.match_id) !== canonical) throw new CanonicalGroupMoved();
  return { match: fresh, locked };
}
