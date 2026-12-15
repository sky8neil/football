import { describe, expect, it, vi } from "vitest";
import { MatchLivePhase, ResultSource } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import {
  applyMatchPollSchedule,
  computeManualObservationPollDelayMs,
  hasManualObservationChanged,
  type MatchPollFreeze,
} from "./match-poll-apply.js";

const LEAGUE_ID = "premier_league";
const SEASON_ID = "2026_2027";
const KICKOFF = new Date("2026-12-01T20:00:00.000Z");
const NOW = new Date("2026-12-01T20:10:00.000Z");

function makeMatch(
  matchId: string,
  overrides: Partial<Match> = {},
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
    next_poll_at: null,
    recheck_at: new Date("2026-08-09T01:00:00.000Z"),
    recheck_status: "pending",
    result_version: 1,
    settled_result_version: 1,
    result_source: ResultSource.Provider,
    scoring_rule_version: "scoring_v1",
    finish_detected_at: new Date("2026-08-08T08:00:00.000Z"),
    settled_at: new Date("2026-08-09T00:00:00.000Z"),
    created_at: new Date("2026-08-01T00:00:00.000Z"),
    updated_at: new Date("2026-08-09T00:00:00.000Z"),
    ...overrides,
  } as Match;
}

async function seed(repo: InMemoryRepository, match: Match): Promise<void> {
  await repo.matches.insert(match);
}

const noopFreeze: MatchPollFreeze = async ({ match }) => match;

function makeStubRepo(match: Match) {
  let stored = structuredClone(match);
  const patchFields = vi.fn(async (matchId: string, fields: Partial<Match>) => {
    stored = { ...stored, ...fields, match_id: matchId };
  });
  const update = vi.fn(async (next: Match) => {
    stored = next;
  });
  return {
    repo: { matches: { update, patchFields } },
    patchFields,
    update,
    replace(next: Match) {
      stored = next;
    },
    get stored() {
      return stored;
    },
  };
}

describe("applyMatchPollSchedule", () => {
  it("进行中只写回 next_poll_at 与 updated_at，保留 settlement_status", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000401", {
      kickoff_at: KICKOFF,
      match_status: "live",
      settlement_status: "pending",
      regular_home_score: 0,
      regular_away_score: 0,
    });
    await seed(repo, match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      { live_phase: MatchLivePhase.FirstHalf },
      NOW,
      noopFreeze,
    );

    const stored = await repo.matches.findById(match.match_id);
    expect(result).toEqual({
      next_poll_at: new Date("2026-12-01T20:11:00.000Z"),
    });
    expect(stored?.next_poll_at).toEqual(new Date("2026-12-01T20:11:00.000Z"));
    expect(stored?.updated_at).toEqual(NOW);
    expect(stored?.settlement_status).toBe("pending");
    expect(stored?.regular_home_score).toBe(0);
    expect(stored?.regular_away_score).toBe(0);
  });

  it("主源失败没有可写字段时不调用 update，整行（含 updated_at）不变", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000402", {
      kickoff_at: KICKOFF,
      match_status: "live",
      live_phase: MatchLivePhase.SecondHalf,
      settlement_status: "pending",
    });
    await seed(repo, match);
    const before = structuredClone(match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      {
        live_phase: MatchLivePhase.SecondHalf,
        primary_failure: "http_error",
      },
      NOW,
      noopFreeze,
    );

    const stored = await repo.matches.findById(match.match_id);
    expect(result).toEqual({ needs_bsd_fallback: "http_error" });
    expect(stored).toEqual({ ...before, last_request_at: NOW, updated_at: NOW });
  });

  it("可冻结时调用 freeze 且只写回 recheck 字段，不写常规比分", async () => {
    const seenAt = new Date("2026-12-01T21:40:00.000Z");
    const now = new Date("2026-12-01T21:45:00.000Z");
    const recheckAt = new Date("2026-12-01T22:45:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000403", {
      match_status: "finished",
      settlement_status: "pending",
      regular_home_score: 9,
      regular_away_score: 9,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: new Date(seenAt.getTime()),
      },
      next_poll_at: new Date("2026-12-01T21:45:00.000Z"),
    });
    const stub = makeStubRepo(match);
    const freeze = vi.fn<MatchPollFreeze>(async () => ({
      ...match,
      regular_home_score: 1,
      regular_away_score: 0,
      result_version: 2,
    }));
    const observation = {
      live_phase: MatchLivePhase.Ft,
      match_status: "finished" as const,
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 0,
    };

    const result = await applyMatchPollSchedule(
      stub.repo,
      match,
      observation,
      now,
      freeze,
    );

    expect(result).toEqual({ finish_confirmation: "ready_to_freeze" });
    expect(freeze).toHaveBeenCalledTimes(1);
    expect(freeze).toHaveBeenCalledWith({
      match,
      snapshot: match.finish_first_snapshot,
      observation,
      now,
    });
    expect(stub.patchFields).toHaveBeenCalledTimes(1);
    const [matchId, fields] = stub.patchFields.mock.calls[0]!;
    expect(matchId).toBe(match.match_id);
    expect(fields).toEqual({
      recheck_at: recheckAt,
      next_poll_at: recheckAt,
      recheck_status: "pending",
      updated_at: now,
    });
    expect(fields).not.toHaveProperty("regular_home_score");
    expect(fields).not.toHaveProperty("regular_away_score");
    expect(fields).not.toHaveProperty("match_status");
    expect(stub.update).not.toHaveBeenCalled();
  });

  it("freeze 返回 result_version:1 的账本结果后写回仍保留 result_version:1", async () => {
    const seenAt = new Date("2026-12-01T21:40:00.000Z");
    const now = new Date("2026-12-01T21:45:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000405", {
      match_status: "finished",
      settlement_status: "pending",
      regular_home_score: 9,
      regular_away_score: 9,
      result_version: 0,
      settled_result_version: 0,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: new Date(seenAt.getTime()),
      },
      next_poll_at: new Date("2026-12-01T21:45:00.000Z"),
    });
    const stub = makeStubRepo(match);
    const frozen: Match = {
      ...match,
      regular_home_score: 1,
      regular_away_score: 0,
      result_version: 1,
    };
    const freeze = vi.fn<MatchPollFreeze>(async () => {
      stub.replace(frozen);
      return frozen;
    });

    await applyMatchPollSchedule(
      stub.repo,
      match,
      {
        live_phase: MatchLivePhase.Ft,
        match_status: "finished",
        provider: "5dollar",
        regular_home_score: 1,
        regular_away_score: 0,
      },
      now,
      freeze,
    );

    expect(stub.stored.result_version).toBe(1);
    expect(stub.stored.regular_home_score).toBe(1);
    expect(stub.stored.regular_away_score).toBe(0);
  });

  it("首次完赛写回 next_poll_at、finish_first_seen_at、finish_first_snapshot，不写确认键", async () => {
    const repo = new InMemoryRepository();
    const now = new Date("2026-12-01T21:40:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000404", {
      kickoff_at: KICKOFF,
      match_status: "live",
      settlement_status: "pending",
      regular_home_score: 0,
      regular_away_score: 0,
    });
    await seed(repo, match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      {
        status_code: "full",
        provider: "5dollar",
        regular_home_score: 2,
        regular_away_score: 1,
      },
      now,
      noopFreeze,
    );

    const stored = await repo.matches.findById(match.match_id);
    expect(result).toEqual({
      next_poll_at: new Date("2026-12-01T21:41:00.000Z"),
      finish_first_seen_at: now,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 2,
        away_score: 1,
        seen_at: now,
        confirm_ms: 60_000,
      },
      finish_confirmation: "waiting",
    });
    expect(stored?.next_poll_at).toEqual(new Date("2026-12-01T21:41:00.000Z"));
    expect(stored?.finish_first_seen_at).toEqual(now);
    expect(stored?.finish_first_snapshot).toEqual({
      provider: "5dollar",
      home_score: 2,
      away_score: 1,
      seen_at: now,
      confirm_ms: 60_000,
    });
    expect(stored?.updated_at).toEqual(now);
    expect(stored?.regular_home_score).toBe(0);
    expect(stored?.regular_away_score).toBe(0);
    expect(stored?.settlement_status).toBe("pending");
    const raw = stored as unknown as Record<string, unknown>;
    expect(raw.finish_confirmation).toBeUndefined();
    expect(raw.needs_bsd_fallback).toBeUndefined();
  });

  it("冻结时把包含加时与点球的本次观察传给 freeze", async () => {
    const seenAt = new Date("2026-12-01T21:40:00.000Z");
    const now = new Date("2026-12-01T21:46:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000406", {
      match_status: "finished",
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 1,
        seen_at: new Date(seenAt.getTime()),
      },
      next_poll_at: new Date("2026-12-01T21:45:00.000Z"),
    });
    const stub = makeStubRepo(match);
    const freeze = vi.fn<MatchPollFreeze>(async () => stub.stored);
    const observation = {
      live_phase: MatchLivePhase.PenFt,
      status_code: "PEN",
      match_status: "finished" as const,
      provider: "5dollar",
      regular_home_score: 1,
      regular_away_score: 1,
      extra_home_score: 1,
      extra_away_score: 1,
      penalty_home_score: 4,
      penalty_away_score: 3,
    };

    await applyMatchPollSchedule(stub.repo, match, observation, now, freeze);

    expect(freeze).toHaveBeenCalledWith(expect.objectContaining({
      observation,
      now,
    }));
    expect(freeze.mock.calls[0]![0].observation?.status_code).toBe("PEN");
    expect(freeze.mock.calls[0]![0].observation?.penalty_home_score).toBe(4);
    expect(freeze.mock.calls[0]![0].observation?.penalty_away_score).toBe(3);
  });

  it("defer 状态且原 next_poll_at 非空时写回 next_poll_at: null", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000407", {
      kickoff_at: KICKOFF,
      match_status: "scheduled",
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
      next_poll_at: new Date("2026-12-01T19:57:00.000Z"),
    });
    await seed(repo, match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      { match_status: "postponed" },
      NOW,
      noopFreeze,
    );

    expect(result).toEqual({ next_poll_at: null });
    expect((await repo.matches.findById(match.match_id))?.next_poll_at).toBeNull();
  });

  it("scheduled 观察到 live 时推进 match_status、补写闭盘/锚点并写细分阶段与分钟", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000408", {
      kickoff_at: KICKOFF,
      match_status: "scheduled",
      settlement_status: "pending",
      prediction_closed_at: null,
      period_anchor_at: null,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
      next_poll_at: new Date("2026-12-01T19:57:00.000Z"),
    });
    await seed(repo, match);

    await applyMatchPollSchedule(
      repo,
      match,
      {
        match_status: "live",
        live_phase: MatchLivePhase.FirstHalfStoppage,
        display_minute: 45,
        stoppage_time: 2,
        regular_home_score: 1,
        regular_away_score: 0,
        live_home_score: 1,
        live_away_score: 0,
      },
      NOW,
      noopFreeze,
    );

    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      match_status: "live",
      prediction_closed_at: NOW,
      period_anchor_at: KICKOFF,
      live_phase: MatchLivePhase.FirstHalfStoppage,
      display_minute: 45,
      stoppage_time: 2,
      live_home_score: 1,
      live_away_score: 0,
      live_score_updated_at: NOW,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      next_poll_at: new Date("2026-12-01T20:11:00.000Z"),
    });
  });

  it("live 常规阶段按上游分钟反推 period_started_at 供读接口本地推算", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000418", {
      kickoff_at: KICKOFF,
      match_status: "live",
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
    });
    await seed(repo, match);

    await applyMatchPollSchedule(
      repo,
      match,
      {
        match_status: "live",
        live_phase: MatchLivePhase.FirstHalf,
        display_minute: 10,
        live_home_score: 0,
        live_away_score: 0,
      },
      NOW,
      noopFreeze,
    );

    expect((await repo.matches.findById(match.match_id))?.period_started_at)
      .toEqual(new Date("2026-12-01T20:01:00.000Z"));
  });

  it("period_started_at 仅在相位切换或漂移 >=90s 时更新", async () => {
    const repo = new InMemoryRepository();
    const existing = new Date("2026-12-01T20:01:20.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000419", {
      kickoff_at: KICKOFF,
      match_status: "live",
      live_phase: MatchLivePhase.FirstHalf,
      display_minute: 10,
      period_started_at: existing,
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      live_home_score: 0,
      live_away_score: 0,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
    });
    await seed(repo, match);

    await applyMatchPollSchedule(
      repo,
      match,
      {
        match_status: "live",
        live_phase: MatchLivePhase.FirstHalf,
        display_minute: 10,
        live_home_score: 0,
        live_away_score: 0,
      },
      NOW,
      noopFreeze,
    );
    expect((await repo.matches.findById(match.match_id))?.period_started_at).toEqual(existing);

    const current = (await repo.matches.findById(match.match_id))!;
    await applyMatchPollSchedule(
      repo,
      current,
      {
        match_status: "live",
        live_phase: MatchLivePhase.SecondHalf,
        display_minute: 46,
        live_home_score: 0,
        live_away_score: 0,
      },
      NOW,
      noopFreeze,
    );
    expect((await repo.matches.findById(match.match_id))?.period_started_at)
      .toEqual(NOW);
  });

  it("live 加时与点球阶段实时写入 extra_* 与 penalty_*，不覆盖已有锚点与 regular_*", async () => {
    const repo = new InMemoryRepository();
    const closedAt = new Date("2026-12-01T19:50:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000409", {
      kickoff_at: KICKOFF,
      match_status: "live",
      settlement_status: "pending",
      prediction_closed_at: closedAt,
      period_anchor_at: KICKOFF,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
      next_poll_at: NOW,
    });
    await seed(repo, match);

    await applyMatchPollSchedule(
      repo,
      match,
      {
        match_status: "live",
        live_phase: MatchLivePhase.EtFirstHalf,
        display_minute: 98,
        stoppage_time: null,
        extra_home_score: 1,
        extra_away_score: 0,
      },
      NOW,
      noopFreeze,
    );
    const afterEt = (await repo.matches.findById(match.match_id))!;
    expect(afterEt).toMatchObject({
      match_status: "live",
      prediction_closed_at: closedAt,
      period_anchor_at: KICKOFF,
      live_phase: MatchLivePhase.EtFirstHalf,
      display_minute: 98,
      stoppage_time: null,
      extra_home_score: 1,
      extra_away_score: 0,
      penalty_home_score: null,
      penalty_away_score: null,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
    });

    await applyMatchPollSchedule(
      repo,
      afterEt,
      {
        match_status: "live",
        live_phase: MatchLivePhase.Penalties,
        display_minute: null,
        stoppage_time: null,
        extra_home_score: 1,
        extra_away_score: 1,
        penalty_home_score: 3,
        penalty_away_score: 2,
      },
      new Date(NOW.getTime() + 60_000),
      noopFreeze,
    );
    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      live_phase: MatchLivePhase.Penalties,
      extra_home_score: 1,
      extra_away_score: 1,
      penalty_home_score: 3,
      penalty_away_score: 2,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
    });
  });

  it("常规时间 live 不写入 extra_* / penalty_*，且已完赛不再被 live 观测回退", async () => {
    const repo = new InMemoryRepository();
    const liveMatch = makeMatch("00000000-0000-4000-8000-000000000410", {
      kickoff_at: KICKOFF,
      match_status: "live",
      settlement_status: "pending",
      prediction_closed_at: KICKOFF,
      period_anchor_at: KICKOFF,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
      next_poll_at: NOW,
    });
    const finishedMatch = makeMatch("00000000-0000-4000-8000-000000000411", {
      kickoff_at: KICKOFF,
      match_status: "finished",
      live_phase: "ft",
      display_minute: null,
      next_poll_at: NOW,
    });
    await seed(repo, liveMatch);
    await seed(repo, finishedMatch);

    await applyMatchPollSchedule(
      repo,
      liveMatch,
      {
        match_status: "live",
        live_phase: MatchLivePhase.SecondHalf,
        display_minute: 70,
        extra_home_score: 1,
        extra_away_score: 0,
      },
      NOW,
      noopFreeze,
    );
    expect(await repo.matches.findById(liveMatch.match_id)).toMatchObject({
      live_phase: MatchLivePhase.SecondHalf,
      display_minute: 70,
      extra_home_score: null,
      extra_away_score: null,
    });

    await applyMatchPollSchedule(
      repo,
      finishedMatch,
      {
        match_status: "live",
        live_phase: MatchLivePhase.SecondHalf,
        display_minute: 88,
      },
      NOW,
      noopFreeze,
    );
    expect(await repo.matches.findById(finishedMatch.match_id)).toMatchObject({
      match_status: "finished",
      live_phase: "ft",
      display_minute: null,
    });
  });

  it("freeze 未实际冻结（result_version === 0 或状态非 finished）时不写 recheck 字段且返回 frozen: false", async () => {
    const seenAt = new Date("2026-12-01T21:40:00.000Z");
    const now = new Date("2026-12-01T21:45:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000412", {
      match_status: "live",
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      recheck_at: null,
      recheck_status: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: new Date(seenAt.getTime()),
      },
      next_poll_at: now,
    });
    const stub = makeStubRepo(match);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match: current }) => current);

    const result = await applyMatchPollSchedule(
      stub.repo,
      match,
      {
        live_phase: MatchLivePhase.Ft,
        match_status: "finished",
        provider: "5dollar",
        regular_home_score: 1,
        regular_away_score: 0,
      },
      now,
      freeze,
    );

    expect(result).toEqual({ frozen: false });
    expect(result.finish_confirmation).toBeUndefined();
    expect(freeze).toHaveBeenCalledTimes(1);
    expect(stub.patchFields).not.toHaveBeenCalled();
    expect(stub.update).not.toHaveBeenCalled();
    expect(stub.stored.recheck_at).toBeNull();
    expect(stub.stored.recheck_status).toBeNull();
    expect(stub.stored.next_poll_at).toEqual(now);
  });

  it("管理员已提前人工定果（result_source === admin）时清空 next_poll_at 且不写 recheck 字段", async () => {
    const seenAt = new Date("2026-12-01T21:40:00.000Z");
    const now = new Date("2026-12-01T21:45:00.000Z");
    const match = makeMatch("00000000-0000-4000-8000-000000000413", {
      match_status: "finished",
      settlement_status: "waiting",
      regular_home_score: 2,
      regular_away_score: 1,
      recheck_at: null,
      recheck_status: null,
      result_version: 1,
      settled_result_version: 0,
      result_source: ResultSource.Admin,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: new Date(seenAt.getTime()),
      },
      next_poll_at: now,
    });
    const stub = makeStubRepo(match);
    const freeze = vi.fn<MatchPollFreeze>(async ({ match: current }) => current);

    const result = await applyMatchPollSchedule(
      stub.repo,
      match,
      {
        live_phase: MatchLivePhase.Ft,
        match_status: "finished",
        provider: "5dollar",
        regular_home_score: 1,
        regular_away_score: 0,
      },
      now,
      freeze,
    );

    expect(result).toEqual({ next_poll_at: null, frozen: false });
    expect(result.finish_confirmation).toBeUndefined();
    expect(freeze).toHaveBeenCalledTimes(1);
    expect(stub.patchFields).toHaveBeenCalledTimes(1);
    expect(stub.patchFields).toHaveBeenCalledWith(match.match_id, {
      next_poll_at: null,
      updated_at: now,
    });
    expect(stub.stored.next_poll_at).toBeNull();
    expect(stub.stored.recheck_at).toBeNull();
    expect(stub.stored.recheck_status).toBeNull();
  });

  it("已有快照的比赛收到进行中观察后，库里 finish_first_snapshot 与 finish_first_seen_at 均落为 null 且 freeze 未调用", async () => {
    const seenAt = new Date("2026-12-01T21:40:00.000Z");
    const now = new Date("2026-12-01T21:46:00.000Z");
    const repo = new InMemoryRepository();
    const match = makeMatch("00000000-0000-4000-8000-000000000414", {
      kickoff_at: KICKOFF,
      match_status: "live",
      settlement_status: "pending",
      regular_home_score: null,
      regular_away_score: null,
      recheck_at: null,
      recheck_status: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
      finish_first_seen_at: seenAt,
      finish_first_snapshot: {
        provider: "5dollar",
        home_score: 1,
        away_score: 0,
        seen_at: new Date(seenAt.getTime()),
      },
      next_poll_at: new Date("2026-12-01T21:45:00.000Z"),
    });
    await seed(repo, match);
    const freeze = vi.fn<MatchPollFreeze>(noopFreeze);

    const withdrawn = await applyMatchPollSchedule(
      repo,
      match,
      {
        match_status: "live",
        live_phase: MatchLivePhase.SecondHalf,
        provider: "5dollar",
        regular_home_score: 1,
        regular_away_score: 0,
      },
      now,
      freeze,
    );

    expect(freeze).not.toHaveBeenCalled();
    expect(withdrawn).toEqual({
      next_poll_at: new Date("2026-12-01T21:47:00.000Z"),
      finish_first_seen_at: null,
      finish_first_snapshot: null,
    });

    const stored = (await repo.matches.findById(match.match_id))!;
    expect(stored.finish_first_snapshot).toBeNull();
    expect(stored.finish_first_seen_at).toBeNull();
    expect(stored.next_poll_at).toEqual(new Date("2026-12-01T21:47:00.000Z"));

    const reFinishedAt = new Date("2026-12-01T21:47:00.000Z");
    const restarted = await applyMatchPollSchedule(
      repo,
      stored,
      {
        live_phase: MatchLivePhase.Ft,
        match_status: "finished",
        provider: "5dollar",
        regular_home_score: 1,
        regular_away_score: 0,
      },
      reFinishedAt,
      freeze,
    );
    expect(freeze).not.toHaveBeenCalled();
    expect(restarted.finish_confirmation).toBe("waiting");
    expect(restarted.next_poll_at).toEqual(new Date("2026-12-01T21:48:00.000Z"));

    let updatedRow = structuredClone(match);
    const updateOnlyRepo = {
      matches: {
        update: async (next: Match) => {
          updatedRow = next;
        },
      },
    };
    await applyMatchPollSchedule(
      updateOnlyRepo,
      match,
      {
        match_status: "live",
        live_phase: MatchLivePhase.SecondHalf,
        provider: "5dollar",
      },
      now,
      freeze,
    );
    expect(freeze).not.toHaveBeenCalled();
    expect(updatedRow.finish_first_snapshot).toBeNull();
    expect(updatedRow.finish_first_seen_at).toBeNull();
  });
});

const MANUAL_SNAPSHOT_KICKOFF = new Date("2026-08-08T06:00:00.000Z");

function manualMatch(
  matchId: string,
  overrides: Partial<Match> = {},
): Match {
  return makeMatch(matchId, {
    kickoff_at: KICKOFF,
    match_status: "scheduled",
    settlement_status: "pending",
    control_mode: "manual",
    regular_home_score: null,
    regular_away_score: null,
    result_version: 0,
    settled_result_version: 0,
    result_source: null,
    finish_detected_at: null,
    settled_at: null,
    next_poll_at: NOW,
    ...overrides,
  });
}

function manualSnapshot(
  overrides: Partial<NonNullable<Match["provider_last_observed"]>> = {},
): NonNullable<Match["provider_last_observed"]> {
  return {
    provider: "bsd",
    match_status: "scheduled",
    raw_status: "NS",
    kickoff_at: MANUAL_SNAPSHOT_KICKOFF,
    live_phase: null,
    display_minute: null,
    regular_home_score: null,
    regular_away_score: null,
    observed_at: new Date("2026-08-08T05:00:00.000Z"),
    ...overrides,
  };
}

describe("computeManualObservationPollDelayMs / hasManualObservationChanged", () => {
  it("按 n=1..10 返回 3/3/3/10/15/20/25/30/30/30 分钟", () => {
    const minutes = Array.from(
      { length: 10 },
      (_, index) => computeManualObservationPollDelayMs(index + 1) / 60_000,
    );
    expect(minutes).toEqual([3, 3, 3, 10, 15, 20, 25, 30, 30, 30]);
  });

  it("任一观测字段变化即视为有变化", () => {
    const prev = manualSnapshot();
    expect(hasManualObservationChanged(prev, {
      provider: "bsd",
      status_code: "NS",
      match_status: "scheduled",
      kickoff_at: MANUAL_SNAPSHOT_KICKOFF,
      live_phase: null,
      display_minute: null,
      regular_home_score: null,
      regular_away_score: null,
    })).toBe(false);
    expect(hasManualObservationChanged(prev, {
      provider: "bsd",
      status_code: "NS",
      match_status: "scheduled",
      kickoff_at: MANUAL_SNAPSHOT_KICKOFF,
      regular_home_score: 1,
      regular_away_score: 0,
    })).toBe(true);
  });
});

describe("applyMatchPollSchedule 手动模式 P0-1 降级", () => {
  it("主源失败时不写库并返回 needs_bsd_fallback", async () => {
    const repo = new InMemoryRepository();
    const match = manualMatch("00000000-0000-4000-8000-000000000501");
    await seed(repo, match);
    const before = structuredClone(match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      { primary_failure: "not_found", fallback_source: false },
      NOW,
      noopFreeze,
    );

    expect(result).toEqual({ needs_bsd_fallback: "not_found" });
    expect(await repo.matches.findById(match.match_id)).toEqual(before);
  });

  it("备源成功只更新只读快照与调度，不改状态、不 freeze", async () => {
    const repo = new InMemoryRepository();
    const match = manualMatch("00000000-0000-4000-8000-000000000502");
    await seed(repo, match);
    const freeze = vi.fn<MatchPollFreeze>(noopFreeze);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      {
        provider: "bsd",
        status_code: "FT",
        match_status: "finished",
        regular_home_score: 3,
        regular_away_score: 1,
        fallback_source: true,
        primary_failure: null,
      },
      NOW,
      freeze,
    );

    const stored = (await repo.matches.findById(match.match_id))!;
    expect(freeze).not.toHaveBeenCalled();
    expect(result).toEqual({ next_poll_at: new Date(NOW.getTime() + 3 * 60_000) });
    expect(stored.match_status).toBe("scheduled");
    expect(stored.kickoff_at).toEqual(KICKOFF);
    expect(stored.settlement_status).toBe("pending");
    expect(stored.next_poll_at).toEqual(new Date(NOW.getTime() + 3 * 60_000));
    expect(stored.last_polled_at).toEqual(NOW);
    expect(stored.manual_poll_unchanged_count).toBe(0);
    expect(stored.provider_last_observed).toMatchObject({
      provider: "bsd",
      match_status: "finished",
      raw_status: "FT",
      regular_home_score: 3,
      regular_away_score: 1,
    });
  });

  it("主备源均失败时不回 needs_bsd_fallback，递增计数并推进调度", async () => {
    const repo = new InMemoryRepository();
    const match = manualMatch("00000000-0000-4000-8000-000000000503", {
      provider_last_observed: manualSnapshot(),
    });
    await seed(repo, match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      { primary_failure: "http_error", fallback_source: true },
      NOW,
      noopFreeze,
    );

    const stored = (await repo.matches.findById(match.match_id))!;
    expect(result).toEqual({ next_poll_at: new Date(NOW.getTime() + 3 * 60_000) });
    expect(stored.manual_poll_unchanged_count).toBe(1);
    expect(stored.provider_last_observed).toEqual(match.provider_last_observed);
    expect(stored.last_polled_at).toEqual(NOW);
  });
});

describe("applyMatchPollSchedule 手动模式 P1-2 阶梯退避", () => {
  it("连续无变化退避到 20 分钟后，观测变化立即归零恢复 3 分钟", async () => {
    const repo = new InMemoryRepository();
    const match = manualMatch("00000000-0000-4000-8000-000000000511", {
      provider_last_observed: manualSnapshot(),
      manual_poll_unchanged_count: 5,
    });
    await seed(repo, match);

    const unchangedObservation = {
      provider: "bsd",
      status_code: "NS",
      match_status: "scheduled" as const,
      kickoff_at: MANUAL_SNAPSHOT_KICKOFF,
      live_phase: null,
      display_minute: null,
      regular_home_score: null,
      regular_away_score: null,
    };
    const result = await applyMatchPollSchedule(
      repo,
      match,
      unchangedObservation,
      NOW,
      noopFreeze,
    );

    const backedOff = (await repo.matches.findById(match.match_id))!;
    expect(result).toEqual({ next_poll_at: new Date(NOW.getTime() + 20 * 60_000) });
    expect(backedOff.manual_poll_unchanged_count).toBe(6);
    expect(backedOff.next_poll_at).toEqual(new Date(NOW.getTime() + 20 * 60_000));
    expect(backedOff.provider_last_observed).toEqual(match.provider_last_observed);
    // 仅推进调度字段，不覆写业务 updated_at。
    expect(backedOff.updated_at).toEqual(match.updated_at);

    const changedAt = new Date(NOW.getTime() + 20 * 60_000);
    await applyMatchPollSchedule(
      repo,
      backedOff,
      { ...unchangedObservation, status_code: "1H", match_status: "live", regular_home_score: 1 },
      changedAt,
      noopFreeze,
    );

    const recovered = (await repo.matches.findById(match.match_id))!;
    expect(recovered.manual_poll_unchanged_count).toBe(0);
    expect(recovered.next_poll_at).toEqual(new Date(changedAt.getTime() + 3 * 60_000));
    expect(recovered.provider_last_observed).toMatchObject({
      raw_status: "1H",
      regular_home_score: 1,
    });
  });

  it("连续相同的备源观测同样递增退避，出现变化后归零", async () => {
    const repo = new InMemoryRepository();
    const match = manualMatch("00000000-0000-4000-8000-000000000513", {
      provider_last_observed: manualSnapshot(),
      manual_poll_unchanged_count: 0,
    });
    await seed(repo, match);
    const identicalFallback = {
      provider: "bsd",
      status_code: "NS",
      match_status: "scheduled" as const,
      kickoff_at: MANUAL_SNAPSHOT_KICKOFF,
      live_phase: null,
      display_minute: null,
      regular_home_score: null,
      regular_away_score: null,
      fallback_source: true,
      primary_failure: null,
    };

    let current = match;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await applyMatchPollSchedule(repo, current, identicalFallback, NOW, noopFreeze);
      current = (await repo.matches.findById(match.match_id))!;
      expect(current.manual_poll_unchanged_count, `attempt ${attempt}`).toBe(attempt);
      expect(current.next_poll_at, `attempt ${attempt}`).toEqual(
        new Date(NOW.getTime() + 3 * 60_000),
      );
      expect(current.provider_last_observed).toEqual(match.provider_last_observed);
    }

    await applyMatchPollSchedule(repo, current, identicalFallback, NOW, noopFreeze);
    current = (await repo.matches.findById(match.match_id))!;
    expect(current.manual_poll_unchanged_count).toBe(4);
    expect(current.next_poll_at).toEqual(new Date(NOW.getTime() + 10 * 60_000));

    await applyMatchPollSchedule(
      repo,
      current,
      { ...identicalFallback, regular_home_score: 1, regular_away_score: 0 },
      NOW,
      noopFreeze,
    );
    current = (await repo.matches.findById(match.match_id))!;
    expect(current.manual_poll_unchanged_count).toBe(0);
    expect(current.next_poll_at).toEqual(new Date(NOW.getTime() + 3 * 60_000));
    expect(current.provider_last_observed).toMatchObject({
      regular_home_score: 1,
      regular_away_score: 0,
    });
  });

  it("未来新开球时间把 next_poll_at 钳制到 kickoff_at - 3 分钟", async () => {
    const repo = new InMemoryRepository();
    const futureKickoff = new Date(NOW.getTime() + 20 * 60_000);
    const match = manualMatch("00000000-0000-4000-8000-000000000512", {
      provider_last_observed: manualSnapshot({ kickoff_at: futureKickoff }),
      manual_poll_unchanged_count: 7,
    });
    await seed(repo, match);

    const result = await applyMatchPollSchedule(
      repo,
      match,
      {
        provider: "bsd",
        status_code: "NS",
        match_status: "scheduled",
        kickoff_at: futureKickoff,
        live_phase: null,
        display_minute: null,
        regular_home_score: null,
        regular_away_score: null,
      },
      NOW,
      noopFreeze,
    );

    expect(result).toEqual({ next_poll_at: new Date(futureKickoff.getTime() - 3 * 60_000) });
    expect((await repo.matches.findById(match.match_id))?.next_poll_at)
      .toEqual(new Date(futureKickoff.getTime() - 3 * 60_000));
  });
});

describe("applyMatchPollSchedule P0-2 推迟开球时间感知", () => {
  const OLD_KICKOFF = new Date("2026-12-01T15:00:00.000Z");
  const NEW_KICKOFF = new Date("2026-12-01T16:35:00.000Z");
  const DELAYED_NOW = new Date("2026-12-01T14:57:01.000Z");
  const DEADLINE = new Date("2026-12-01T14:50:00.000Z");

  function autoScheduledMatch(matchId: string): Match {
    return makeMatch(matchId, {
      kickoff_at: OLD_KICKOFF,
      kickoff_confirmed: true,
      match_status: "scheduled",
      settlement_status: "pending",
      prediction_deadline_at: DEADLINE,
      prediction_closed_at: null,
      period_anchor_at: null,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settled_result_version: 0,
      result_source: null,
      finish_detected_at: null,
      settled_at: null,
      next_poll_at: new Date("2026-12-01T14:57:01.000Z"),
    });
  }

  const delayedObservation = {
    provider: "bsd",
    status_code: "DELAYED",
    match_status: "scheduled" as const,
    kickoff_at: NEW_KICKOFF,
    live_phase: null,
    display_minute: null,
    regular_home_score: null,
    regular_away_score: null,
  };

  it("自动模式同步新开球时间并重算 next_poll_at，且不动预测截止", async () => {
    const repo = new InMemoryRepository();
    const match = autoScheduledMatch("00000000-0000-4000-8000-000000000521");
    await seed(repo, match);

    await applyMatchPollSchedule(repo, match, delayedObservation, DELAYED_NOW, noopFreeze);

    const stored = (await repo.matches.findById(match.match_id))!;
    expect(stored.kickoff_at).toEqual(NEW_KICKOFF);
    expect(stored.kickoff_confirmed).toBe(false);
    expect(stored.next_poll_at).toEqual(new Date("2026-12-01T16:32:00.000Z"));
    expect(stored.prediction_deadline_at).toEqual(DEADLINE);
    expect(stored.prediction_closed_at).toBeNull();
    expect(stored.provider_last_observed).toMatchObject({
      provider: "bsd",
      raw_status: "DELAYED",
      kickoff_at: NEW_KICKOFF,
    });
  });

  it("首次观测 DELAYED 打结构化日志，重复观测不重复刷", async () => {
    const repo = new InMemoryRepository();
    const match = autoScheduledMatch("00000000-0000-4000-8000-000000000522");
    await seed(repo, match);
    const log = vi.fn();

    await applyMatchPollSchedule(
      repo,
      match,
      delayedObservation,
      DELAYED_NOW,
      noopFreeze,
      log,
    );

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      event: "match_kickoff_delayed_observed",
      match_id: match.match_id,
      provider: "bsd",
      current_kickoff_at: OLD_KICKOFF.toISOString(),
      observed_kickoff_at: NEW_KICKOFF.toISOString(),
      observed_at: DELAYED_NOW.toISOString(),
    });

    const stored = (await repo.matches.findById(match.match_id))!;
    await applyMatchPollSchedule(
      repo,
      stored,
      delayedObservation,
      new Date(DELAYED_NOW.getTime() + 60_000),
      noopFreeze,
      log,
    );
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("DELAYED 但开球时间未变时也落库 raw_status，重复轮询不再刷日志", async () => {
    const repo = new InMemoryRepository();
    const match = autoScheduledMatch("00000000-0000-4000-8000-000000000524");
    await seed(repo, match);
    const log = vi.fn();
    const stillSameKickoff = { ...delayedObservation, kickoff_at: OLD_KICKOFF };

    await applyMatchPollSchedule(repo, match, stillSameKickoff, DELAYED_NOW, noopFreeze, log);

    const stored = (await repo.matches.findById(match.match_id))!;
    expect(stored.kickoff_at).toEqual(OLD_KICKOFF);
    expect(stored.kickoff_confirmed).toBe(false);
    expect(stored.provider_last_observed).toMatchObject({
      provider: "bsd",
      raw_status: "DELAYED",
      kickoff_at: OLD_KICKOFF,
    });
    expect(log).toHaveBeenCalledTimes(1);

    await applyMatchPollSchedule(
      repo,
      stored,
      stillSameKickoff,
      new Date(DELAYED_NOW.getTime() + 60_000),
      noopFreeze,
      log,
    );
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("手动模式主源失败无法写库时仍记录 DELAYED 日志", async () => {
    const repo = new InMemoryRepository();
    const match = manualMatch("00000000-0000-4000-8000-000000000523");
    await seed(repo, match);
    const log = vi.fn();

    const result = await applyMatchPollSchedule(
      repo,
      match,
      { ...delayedObservation, primary_failure: "not_found", fallback_source: false },
      DELAYED_NOW,
      noopFreeze,
      log,
    );

    expect(result).toEqual({ needs_bsd_fallback: "not_found" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toMatchObject({
      event: "match_kickoff_delayed_observed",
      match_id: match.match_id,
    });
  });
});
