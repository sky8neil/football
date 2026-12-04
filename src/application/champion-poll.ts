/**
 * 赛季完成后冠军轮询纯判断。
 *
 * planChampionPoll 只决定要不要查。applyChampionPollResult 把查询结果折成落库补丁。
 * 两者都不发外部请求、不写仓储。人工覆盖（champion_source = manual）不能被自动封冠盖掉。
 */

export const CHAMPION_POLL_TIMEOUT_MS = 72 * 60 * 60 * 1000;
export const CHAMPION_POLL_INTERVAL_MS = 10 * 60 * 1000;

/** 冠军轮询连续失败后的退避梯度：10min → 30min → 1h → 3h。 */
export const CHAMPION_POLL_BACKOFF_MS = [
  10 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
  3 * 60 * 60 * 1000,
] as const;

export function nextChampionPollDelayMs(attemptsAfterFailure: number): number {
  const index = Math.min(
    Math.max(0, attemptsAfterFailure - 1),
    CHAMPION_POLL_BACKOFF_MS.length - 1,
  );
  return CHAMPION_POLL_BACKOFF_MS[index]!;
}

export type ChampionPollDecision =
  | {
      action: "none";
      reason:
        | "not_completed"
        | "manual_override"
        | "confirmed"
        | "needs_review"
        | "not_due";
    }
  | { action: "query" };

export interface ChampionPollState {
  completion_status: "open" | "completed";
  champion_status?: "none" | "polling" | "confirmed" | "needs_review" | null;
  champion_source?: "wikidata" | "manual" | null;
  champion_next_poll_at?: Date | null;
}

export function planChampionPoll(
  state: ChampionPollState,
  now: Date,
): ChampionPollDecision {
  if (state.completion_status !== "completed") {
    return { action: "none", reason: "not_completed" };
  }
  if (state.champion_source === "manual") {
    return { action: "none", reason: "manual_override" };
  }
  if (state.champion_status === "confirmed") {
    return { action: "none", reason: "confirmed" };
  }
  if (state.champion_status === "needs_review") {
    return { action: "none", reason: "needs_review" };
  }
  const nextPollAt = state.champion_next_poll_at;
  if (nextPollAt instanceof Date && now.getTime() < nextPollAt.getTime()) {
    return { action: "none", reason: "not_due" };
  }
  return { action: "query" };
}

/** 与 planChampionPoll(season, now).action === "query" 口径一致：null 与已到期 Date 均视为待轮询。 */
export function isChampionPollDue(
  season: ChampionPollState,
  now: Date,
): boolean {
  return (
    season.completion_status === "completed" &&
    season.champion_source !== "manual" &&
    season.champion_status !== "confirmed" &&
    season.champion_status !== "needs_review" &&
    (season.champion_next_poll_at == null ||
      (season.champion_next_poll_at instanceof Date &&
        season.champion_next_poll_at.getTime() <= now.getTime()))
  );
}

export interface ChampionPollOutcomePatch {
  champion_status: "polling" | "confirmed" | "needs_review";
  champion_team_name?: string | null;
  champion_source?: "wikidata" | null;
  champion_wikidata_qid?: string | null;
  champion_poll_started_at?: Date | null;
  champion_next_poll_at?: Date | null;
  champion_poll_attempts?: number;
}

export type ChampionPollOutcomeInput =
  | string
  | { team_name: string | null; qid?: string | null }
  | null;

export function applyChampionPollResult(
  state: ChampionPollState & {
    champion_poll_started_at?: Date | null;
    champion_poll_attempts?: number;
  },
  outcome: ChampionPollOutcomeInput,
  now: Date,
): ChampionPollOutcomePatch {
  const isStructured = typeof outcome === "object" && outcome !== null;
  const teamName = isStructured ? outcome.team_name : outcome;
  const hasQidField = isStructured && Object.prototype.hasOwnProperty.call(outcome, "qid");
  const normalizedQid = isStructured && typeof outcome.qid === "string" && outcome.qid.trim() !== ""
    ? outcome.qid.trim()
    : null;
  const trimmed = typeof teamName === "string" ? teamName.trim() : "";
  if (trimmed !== "") {
    return {
      champion_status: "confirmed",
      champion_team_name: trimmed,
      champion_source: "wikidata",
      ...(hasQidField ? { champion_wikidata_qid: normalizedQid } : {}),
      champion_next_poll_at: null,
    };
  }

  const startedAt = state.champion_poll_started_at;
  if (
    startedAt instanceof Date &&
    now.getTime() - startedAt.getTime() >= CHAMPION_POLL_TIMEOUT_MS
  ) {
    return {
      champion_status: "needs_review",
      champion_next_poll_at: null,
    };
  }

  const nextAttempts = (state.champion_poll_attempts ?? 0) + 1;
  const patch: ChampionPollOutcomePatch = {
    champion_status: "polling",
    champion_next_poll_at: new Date(now.getTime() + nextChampionPollDelayMs(nextAttempts)),
    champion_poll_attempts: nextAttempts,
  };
  if (!(startedAt instanceof Date)) {
    patch.champion_poll_started_at = now;
  }
  return patch;
}
