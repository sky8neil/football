import { describe, expect, it, vi } from "vitest";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { runDueMatchPoll } from "./due-match-poll.js";

const NOW = new Date("2026-08-09T01:00:00.000Z");
const LEAGUE_ID = "premier_league";
const SEASON_ID = "2026_2027";

function makeMatch(
  matchId: string,
  nextPollAt: Date | null | undefined,
): Match {
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
    league_id: LEAGUE_ID,
    season_id: SEASON_ID,
    round_id: "01",
    home_team_id: "00000000-0000-4000-8000-000000000302",
    away_team_id: "00000000-0000-4000-8000-000000000303",
    kickoff_at: new Date("2026-08-08T06:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-08-08T05:50:00.000Z"),
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: "finished",
    settlement_status: "settled",
    regular_home_score: 2,
    regular_away_score: 1,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    next_poll_at: nextPollAt,
    recheck_at: new Date("2026-08-09T01:00:00.000Z"),
    recheck_status: "pending",
    result_version: 1,
    settled_result_version: 1,
    result_source: "provider",
    scoring_rule_version: "scoring_v1",
    finish_detected_at: new Date("2026-08-08T08:00:00.000Z"),
    settled_at: new Date("2026-08-09T00:00:00.000Z"),
    created_at: new Date("2026-08-01T00:00:00.000Z"),
    updated_at: new Date("2026-08-09T00:00:00.000Z"),
  } as Match;
}

describe("runDueMatchPoll", () => {
  it("返回到期比赛的 match_id", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000311",
      new Date(NOW.getTime() - 60_000),
    );
    const exactlyNow = makeMatch(
      "00000000-0000-4000-8000-000000000312",
      new Date(NOW.getTime()),
    );
    await repo.matches.insert(due);
    await repo.matches.insert(exactlyNow);

    const result = await runDueMatchPoll(repo, NOW);

    expect(result).toEqual({
      bucket: "ran",
      match_ids: [due.match_id, exactlyNow.match_id],
    });
  });

  it("未到期的比赛不返回", async () => {
    const repo = new InMemoryRepository();
    const future = makeMatch(
      "00000000-0000-4000-8000-000000000313",
      new Date(NOW.getTime() + 1),
    );
    await repo.matches.insert(future);

    const result = await runDueMatchPoll(repo, NOW);

    expect(result).toEqual({ bucket: "ran", match_ids: [] });
  });

  it("锁被其他 owner 占用且未过期时不返回比赛并记录 lock_held 日志", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000314",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);
    await repo.jobLocks.acquire(
      "sync:due_match_poll",
      "other-owner",
      new Date(Date.now() + 60_000),
    );
    const log = vi.fn();

    const result = await runDueMatchPoll(repo, NOW, log);

    expect(result).toEqual({
      bucket: "skipped",
      reason: "lock_held",
      match_ids: [],
    });
    expect(log).toHaveBeenCalledWith({
      event: "due_match_poll_skipped",
      reason: "lock_held",
    });
  });

  it("没有锁占用时仍返回到期比赛", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000315",
      new Date(NOW.getTime() - 60_000),
    );
    await repo.matches.insert(due);

    const result = await runDueMatchPoll(repo, NOW);

    expect(result).toEqual({ bucket: "ran", match_ids: [due.match_id] });
  });

  it("首轮周期回填前仍实时兜底缺失 next_poll_at 的历史 scheduled/live 比赛", async () => {
    const repo = new InMemoryRepository();
    const scheduled = {
      ...makeMatch("00000000-0000-4000-8000-000000000316", null),
      match_status: "scheduled" as const,
      kickoff_at: new Date(NOW.getTime() - 60_000),
    };
    const live = {
      ...makeMatch("00000000-0000-4000-8000-000000000317", null),
      match_status: "live" as const,
      kickoff_at: new Date(NOW.getTime() - 30 * 60_000),
    };
    await repo.matches.insert(scheduled);
    await repo.matches.insert(live);

    expect((await repo.matches.findDueByNextPollAt(NOW)).map((match) => match.match_id))
      .toEqual([live.match_id, scheduled.match_id]);
    const result = await runDueMatchPoll(repo, NOW);

    expect(result).toEqual({ bucket: "ran", match_ids: [live.match_id, scheduled.match_id] });
  });
});
