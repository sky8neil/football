import { describe, expect, it } from "vitest";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "./repositories.js";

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

describe("MatchRepository.findDueByNextPollAt", () => {
  it("返回到期和正好等于 now 的比赛，排除未到期、null 与缺失的 next_poll_at", async () => {
    const repo = new InMemoryRepository();
    const due = makeMatch(
      "00000000-0000-4000-8000-000000000311",
      new Date(NOW.getTime() - 60_000),
    );
    const exactlyNow = makeMatch(
      "00000000-0000-4000-8000-000000000312",
      new Date(NOW.getTime()),
    );
    const future = makeMatch(
      "00000000-0000-4000-8000-000000000313",
      new Date(NOW.getTime() + 1),
    );
    const nullPoll = makeMatch(
      "00000000-0000-4000-8000-000000000314",
      null,
    );
    const missingPoll = makeMatch(
      "00000000-0000-4000-8000-000000000315",
      undefined,
    );

    for (const match of [due, exactlyNow, future, nullPoll, missingPoll]) {
      await repo.matches.insert(match);
    }

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found.map((match) => match.match_id)).toEqual([
      due.match_id,
      exactlyNow.match_id,
    ]);
  });

  it("按 next_poll_at 升序排序，相同则按 match_id 升序", async () => {
    const repo = new InMemoryRepository();
    const sameLaterId = makeMatch(
      "00000000-0000-4000-8000-000000000322",
      new Date(NOW.getTime() - 120_000),
    );
    const sameEarlierId = makeMatch(
      "00000000-0000-4000-8000-000000000321",
      new Date(NOW.getTime() - 120_000),
    );
    const oldest = makeMatch(
      "00000000-0000-4000-8000-000000000323",
      new Date(NOW.getTime() - 180_000),
    );
    const newest = makeMatch(
      "00000000-0000-4000-8000-000000000324",
      NOW,
    );

    for (const match of [sameLaterId, newest, oldest, sameEarlierId]) {
      await repo.matches.insert(match);
    }

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found.map((match) => match.match_id)).toEqual([
      oldest.match_id,
      sameEarlierId.match_id,
      sameLaterId.match_id,
      newest.match_id,
    ]);
  });

  it("next_poll_at 为 null 且 kickoff 已过、状态 scheduled 时能被查到", async () => {
    const repo = new InMemoryRepository();
    const legacy = {
      ...makeMatch("00000000-0000-4000-8000-000000000331", null),
      match_status: "scheduled" as const,
    };
    await repo.matches.insert(legacy);

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found.map((match) => match.match_id)).toEqual([legacy.match_id]);
  });

  it("next_poll_at 为 null 且 kickoff 未到时查不到", async () => {
    const repo = new InMemoryRepository();
    const futureKickoff = {
      ...makeMatch("00000000-0000-4000-8000-000000000332", null),
      match_status: "scheduled" as const,
      kickoff_at: new Date(NOW.getTime() + 60_000),
    };
    await repo.matches.insert(futureKickoff);

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found).toEqual([]);
  });

  it("next_poll_at 为 null 且状态 finished 时查不到", async () => {
    const repo = new InMemoryRepository();
    const finished = makeMatch("00000000-0000-4000-8000-000000000333", null);
    await repo.matches.insert(finished);

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found).toEqual([]);
  });

  it("有 next_poll_at 的记录仍按原规则返回，兜底记录排在其后", async () => {
    const repo = new InMemoryRepository();
    const sameLaterId = makeMatch(
      "00000000-0000-4000-8000-000000000342",
      new Date(NOW.getTime() - 120_000),
    );
    const sameEarlierId = makeMatch(
      "00000000-0000-4000-8000-000000000341",
      new Date(NOW.getTime() - 120_000),
    );
    const oldest = makeMatch(
      "00000000-0000-4000-8000-000000000343",
      new Date(NOW.getTime() - 180_000),
    );
    const newest = makeMatch(
      "00000000-0000-4000-8000-000000000344",
      NOW,
    );
    const future = makeMatch(
      "00000000-0000-4000-8000-000000000345",
      new Date(NOW.getTime() + 1),
    );
    const legacyLaterKickoff = {
      ...makeMatch("00000000-0000-4000-8000-000000000352", null),
      match_status: "scheduled" as const,
      kickoff_at: new Date("2026-08-01T00:00:00.000Z"),
    };
    const legacyEarlierKickoffLaterId = {
      ...makeMatch("00000000-0000-4000-8000-000000000351", null),
      match_status: "live" as const,
      kickoff_at: new Date("2026-07-01T00:00:00.000Z"),
    };
    const legacySameKickoffEarlierId = {
      ...makeMatch("00000000-0000-4000-8000-000000000350", undefined),
      match_status: "scheduled" as const,
      kickoff_at: new Date("2026-07-01T00:00:00.000Z"),
    };

    for (const match of [
      legacyLaterKickoff,
      sameLaterId,
      future,
      newest,
      legacyEarlierKickoffLaterId,
      oldest,
      legacySameKickoffEarlierId,
      sameEarlierId,
    ]) {
      await repo.matches.insert(match);
    }

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found.map((match) => match.match_id)).toEqual([
      oldest.match_id,
      sameEarlierId.match_id,
      sameLaterId.match_id,
      newest.match_id,
      legacySameKickoffEarlierId.match_id,
      legacyEarlierKickoffLaterId.match_id,
      legacyLaterKickoff.match_id,
    ]);
  });

  it("忽略 superseded_by 非空的旧比赛即使 next_poll_at 已到期", async () => {
    const repo = new InMemoryRepository();
    const effective = {
      ...makeMatch("00000000-0000-4000-8000-000000000362", new Date(NOW.getTime() + 60_000)),
      match_status: "scheduled" as const,
    };
    const superseded = {
      ...makeMatch("00000000-0000-4000-8000-000000000361", new Date(NOW.getTime() - 60_000)),
      canonical_match_id: effective.match_id,
      match_status: "scheduled" as const,
    };
    await repo.matches.insert({ ...effective, canonical_match_id: effective.match_id });
    await repo.matches.insert(superseded);
    await repo.matches.update({ ...superseded, superseded_by: effective.match_id });

    const found = await repo.matches.findDueByNextPollAt(NOW);

    expect(found).toEqual([]);
  });
});
