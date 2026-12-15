import { describe, expect, it, vi } from "vitest";
import { MatchStatus, SettlementStatus, UserStatus } from "../domain/enums.js";
import type { Match, Prediction, Team, User } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { newUuid } from "../domain/ids.js";
import { MatchCursorCodec, MatchQueryService } from "./match-query.js";
import { defaultLevelState } from "../domain/types.js";

const NOW = new Date("2026-08-09T12:00:00.000Z");
const USER_ID = "00000000-0000-4000-8000-000000000001";
const DELETED_USER_ID = "00000000-0000-4000-8000-000000000002";
const HOME_TEAM_ID = "00000000-0000-4000-8000-000000000101";
const AWAY_TEAM_ID = "00000000-0000-4000-8000-000000000102";
const MATCH_A = "00000000-0000-4000-8000-000000000010";
const MATCH_B = "00000000-0000-4000-8000-000000000011";
const MATCH_C = "00000000-0000-4000-8000-000000000012";

function makeUser(userId: string, status: User["status"] = UserStatus.Active): User {
  return {
    schema_version: 1,
    user_id: userId,
    openid: `openid-${userId}`,
    unionid: null,
    nickname: status === UserStatus.Active ? "Sky" : null,
    favorite_team_id: null,
    status,
    career_points: 0,
    career_valid_predictions: 0,
    career_wdl_hits: 0,
    career_exact_hits: 0,
    career_level: 1,
    career_best_level: 1,
    career_last_scoring_match_at: null,
    career_level_state: defaultLevelState(),
    deleted_at: status === UserStatus.Deleted ? NOW : null,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeTeam(teamId: string, name: string, overrides: Partial<Team> = {}): Team {
  return {
    schema_version: 1,
    team_id: teamId,
    league_id: "premier_league",
    name,
    short_name: null,
    primary_color: null,
    secondary_color: null,
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeMatch(
  matchId: string,
  kickoffAt: Date,
  overrides: Partial<Match> = {},
): Match {
  const deadline = new Date(kickoffAt.getTime() - 10 * 60 * 1000);
  const canonicalMatchIdentity = overrides.match_id ?? (matchId);
  return {
    schema_version: 1,
    match_id: canonicalMatchIdentity,
    canonical_match_id: overrides.canonical_match_id ?? canonicalMatchIdentity,
    superseded_by: overrides.superseded_by ?? null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: HOME_TEAM_ID,
    away_team_id: AWAY_TEAM_ID,
    kickoff_at: kickoffAt,
    kickoff_confirmed: true,
    prediction_deadline_at: deadline,
    prediction_closed_at: null,
    period_anchor_at: null,
    match_status: MatchStatus.Scheduled,
    settlement_status: "pending",
    regular_home_score: null,
    regular_away_score: null,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    result_version: 0,
    settled_result_version: 0,
    result_source: null,
    scoring_rule_version: "scoring_v1",
    finish_detected_at: null,
    settled_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makePrediction(matchId: string): Prediction {
  return {
    schema_version: 1,
    prediction_id: newUuid(),
    user_id: USER_ID,
    match_id: matchId,
    canonical_match_id: matchId,
    idempotency_key: newUuid(),
    pred_home_score: 1,
    pred_away_score: 0,
    derived_result: "HOME",
    submitted_at: NOW,
    scoring_rule_version: "scoring_v1",
    match_score: null,
    wdl_hit: null,
    exact_hit: null,
    applied_result_version: 0,
    created_at: NOW,
    updated_at: NOW,
  };
}

async function seedRepository() {
  const repo = new InMemoryRepository();
  await repo.users.insert(makeUser(USER_ID));
  await repo.users.insert(makeUser(DELETED_USER_ID, UserStatus.Deleted));
  await repo.teams.insert(makeTeam(HOME_TEAM_ID, "Arsenal"));
  await repo.teams.insert(makeTeam(AWAY_TEAM_ID, "Chelsea"));
  return repo;
}

describe("MatchQueryService", () => {
  it("uses the default window, sorts by kickoff then match_id, maps teams, and pages with a bound cursor", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
    await repo.matches.insert(makeMatch(MATCH_C, new Date("2026-08-09T14:00:00.000Z")));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z")));
    await repo.matches.insert(
      makeMatch("00000000-0000-4000-8000-000000000013", new Date("2026-08-08T10:00:00.000Z")),
    );

    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const first = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 2,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: USER_ID,
    });

    expect(first.items.map((item) => item.match_id)).toEqual([MATCH_A, MATCH_B]);
    expect(first.items[0]).toMatchObject({
      league_id: "premier_league",
      season_id: "2026_2027",
      home_team: { team_id: HOME_TEAM_ID, name: "Arsenal" },
      away_team: { team_id: AWAY_TEAM_ID, name: "Chelsea" },
      can_predict: true,
      can_predict_reason: null,
      prediction_closed_at: null,
      regular_home_score: null,
      regular_away_score: null,
    });
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).toEqual(expect.any(String));

    const second = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 2,
      cursor: first.next_cursor,
      server_now: new Date("2026-08-10T12:00:00.000Z"),
      authenticated_user_id: USER_ID,
    });
    expect(second.items.map((item) => item.match_id)).toEqual([MATCH_C]);
    expect(second.has_more).toBe(false);
    expect(second.next_cursor).toBeNull();
  });

  it("returns the frozen can_predict reasons and filters by status/date", async () => {
    const repo = await seedRepository();
    const open = makeMatch("00000000-0000-4000-8000-000000000020", new Date("2026-08-09T13:00:00.000Z"));
    const unconfirmed = makeMatch(
      "00000000-0000-4000-8000-000000000021",
      new Date("2026-08-09T14:00:00.000Z"),
      { kickoff_confirmed: false, prediction_deadline_at: null },
    );
    const live = makeMatch(
      "00000000-0000-4000-8000-000000000022",
      new Date("2026-08-09T15:00:00.000Z"),
      { match_status: MatchStatus.Live, prediction_closed_at: NOW },
    );
    const postponed = makeMatch(
      "00000000-0000-4000-8000-000000000025",
      new Date("2026-08-09T12:30:00.000Z"),
      { match_status: MatchStatus.Postponed },
    );
    const closed = makeMatch(
      "00000000-0000-4000-8000-000000000023",
      new Date("2026-08-09T11:00:00.000Z"),
      {
        prediction_deadline_at: new Date("2026-08-09T10:50:00.000Z"),
        prediction_closed_at: new Date("2026-08-09T10:50:00.000Z"),
      },
    );
    const submitted = makeMatch(
      "00000000-0000-4000-8000-000000000024",
      new Date("2026-08-09T16:00:00.000Z"),
    );
    for (const match of [open, unconfirmed, live, closed, submitted, postponed]) {
      await repo.matches.insert(match);
    }
    await repo.predictions.insert(makePrediction(submitted.match_id));

    const result = await new MatchQueryService(repo, "test-match-cursor-secret").list({
      from: new Date("2026-08-09T10:00:00.000Z"),
      to: new Date("2026-08-09T17:00:00.000Z"),
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: USER_ID,
    });

    expect(new Map(result.items.map((item) => [item.match_id, item.can_predict_reason]))).toEqual(
      new Map([
        [open.match_id, null],
        [unconfirmed.match_id, "KICKOFF_UNCONFIRMED"],
        [live.match_id, "NOT_SCHEDULED"],
        [closed.match_id, "CLOSED"],
        [submitted.match_id, "ALREADY_SUBMITTED"],
        [postponed.match_id, "NOT_SCHEDULED"],
      ]),
    );

    const liveOnly = await new MatchQueryService(repo, "test-match-cursor-secret").list({
      from: null,
      to: null,
      status: MatchStatus.Live,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(liveOnly.items.map((item) => item.match_id)).toEqual([live.match_id]);
    expect(liveOnly.items[0]?.can_predict_reason).toBe("AUTH_REQUIRED");
  });

  it("uses USER_DELETED for a deleted optional auth context and rejects an overlong window or cursor conflict", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z")));
    const service = new MatchQueryService(repo, "test-match-cursor-secret");

    const deleted = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: DELETED_USER_ID,
    });
    expect(deleted.items[0]?.can_predict_reason).toBe("USER_DELETED");

    await expect(service.list({
      from: new Date("2026-01-01T00:00:00.000Z"),
      to: new Date("2026-04-02T00:00:00.000Z"),
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    for (const query of [
      { from: new Date("2026-01-01T00:00:00.000Z"), to: null },
      { from: null, to: new Date("2026-12-01T00:00:00.000Z") },
    ]) {
      await expect(service.list({
        ...query,
        status: null,
        limit: 20,
        cursor: null,
        server_now: NOW,
        authenticated_user_id: null,
      })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }

    const page = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 1,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    await expect(service.list({
      from: new Date("2026-08-08T00:00:00.000Z"),
      to: null,
      status: null,
      limit: 1,
      cursor: page.next_cursor,
      server_now: NOW,
      authenticated_user_id: null,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("returns live score and locally advanced display minute", async () => {
    const repo = await seedRepository();
    const match = makeMatch(MATCH_A, new Date("2026-08-09T11:30:00.000Z"), {
      match_status: MatchStatus.Live,
      live_phase: "first_half",
      display_minute: 10,
      period_started_at: new Date(NOW.getTime() - 12 * 60_000),
      live_home_score: 1,
      live_away_score: 0,
      live_score_updated_at: new Date(NOW.getTime() - 60_000),
      regular_home_score: null,
      regular_away_score: null,
    });
    await repo.matches.insert(match);

    const result = await new MatchQueryService(repo, "test-match-cursor-secret").get(
      match.match_id,
      USER_ID,
      NOW,
    );

    expect(result).toMatchObject({
      match_status: "live",
      display_minute: 13,
      live_home_score: 1,
      live_away_score: 0,
      live_score_updated_at: new Date(NOW.getTime() - 60_000).toISOString(),
      regular_home_score: null,
      regular_away_score: null,
    });
  });

  it("returns a single match with the authenticated user's prediction", async () => {
    const repo = await seedRepository();
    const match = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"));
    const prediction = makePrediction(match.match_id);
    await repo.matches.insert(match);
    await repo.predictions.insert(prediction);

    const result = await new MatchQueryService(repo, "test-match-cursor-secret").get(
      match.match_id,
      USER_ID,
      NOW,
    );

    expect(result).toMatchObject({
      match_id: match.match_id,
      home_team: { team_id: HOME_TEAM_ID, name: "Arsenal" },
      away_team: { team_id: AWAY_TEAM_ID, name: "Chelsea" },
      my_prediction: {
        prediction_id: prediction.prediction_id,
        pred_home_score: 1,
        pred_away_score: 0,
        derived_result: "HOME",
        submitted_at: NOW.toISOString(),
        match_score: null,
        wdl_hit: null,
        exact_hit: null,
      },
    });
    expect(result.my_prediction).not.toHaveProperty("idempotency_key");
  });

  it("league_id 缺省返回全部联赛，指定联赛只返回该联赛", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z"), {
      league_id: "la_liga",
    }));
    await repo.matches.insert(makeMatch(MATCH_C, new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "chinese_super_league",
      season_id: "2026",
    }));
    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const query = {
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    };

    const all = await service.list(query);
    expect(all.items.map((item) => item.match_id)).toEqual([MATCH_A, MATCH_B, MATCH_C]);

    const laLiga = await service.list({ ...query, league_id: "la_liga" });
    expect(laLiga.items.map((item) => item.match_id)).toEqual([MATCH_B]);
    expect(laLiga.items[0]?.league_id).toBe("la_liga");
  });

  it("非法 league_id 返回 VALIDATION_ERROR", async () => {
    const repo = await seedRepository();
    await expect(new MatchQueryService(repo, "test-match-cursor-secret").list({
      from: null,
      to: null,
      status: null,
      league_id: "eredivisie",
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("[Slice 2] server_now = 2027-03-15T12:00:00Z 时能查到中超 season_id = '2027' 的比赛", async () => {
    const repo = await seedRepository();
    const serverNow = new Date("2027-03-15T12:00:00.000Z");
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2027-03-16T11:30:00.000Z"), {
      league_id: "chinese_super_league",
      season_id: "2027",
    }));
    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const result = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "chinese_super_league",
      limit: 20,
      cursor: null,
      server_now: serverNow,
      authenticated_user_id: null,
    });
    expect(result.items.map((item) => ({ match_id: item.match_id, season_id: item.season_id }))).toEqual([
      { match_id: MATCH_A, season_id: "2027" },
    ]);
  });

  it("[Slice 2] server_now = 2027-08-15T12:00:00Z 时能查到英超 season_id = '2027_2028' 的比赛", async () => {
    const repo = await seedRepository();
    const serverNow = new Date("2027-08-15T12:00:00.000Z");
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2027-08-16T14:00:00.000Z"), {
      league_id: "premier_league",
      season_id: "2027_2028",
    }));
    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const result = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: null,
      server_now: serverNow,
      authenticated_user_id: null,
    });
    expect(result.items.map((item) => ({ match_id: item.match_id, season_id: item.season_id }))).toEqual([
      { match_id: MATCH_B, season_id: "2027_2028" },
    ]);
  });

  it("[Slice 4] MatchQueryService.list 优先调用 findBySeasonInWindow 下推时间窗，不再调用 findBySeason", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
    const baseMatches = repo.matches;
    const findBySeasonCalls: string[] = [];
    const findBySeasonInWindowCalls: Array<{ seasonId: string; from: Date; to: Date }> = [];
    const trackedRepo = {
      ...repo,
      matches: {
        ...baseMatches,
        findBySeason: async (seasonId: string) => {
          findBySeasonCalls.push(seasonId);
          return baseMatches.findBySeason(seasonId);
        },
        findBySeasonInWindow: async (seasonId: string, from: Date, to: Date) => {
          findBySeasonInWindowCalls.push({ seasonId, from, to });
          return baseMatches.findBySeasonInWindow!(seasonId, from, to);
        },
      },
      teams: repo.teams,
      users: repo.users,
      predictions: repo.predictions,
    };
    const service = new MatchQueryService(trackedRepo, "test-match-cursor-secret");
    const result = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(result.items.map((item) => item.match_id)).toEqual([MATCH_A]);
    expect(findBySeasonCalls).toEqual([]);
    expect(findBySeasonInWindowCalls.length).toBeGreaterThan(0);
  });

  it("lists settlement_status and my_prediction for signed-in users, and null predictions for guests", async () => {
    const repo = await seedRepository();
    const open = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"));
    const submitted = makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z"));
    await repo.matches.insert(open);
    await repo.matches.insert(submitted);
    const prediction = makePrediction(submitted.match_id);
    await repo.predictions.insert(prediction);
    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const query = {
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
    };

    const signedIn = await service.list({ ...query, authenticated_user_id: USER_ID });
    expect(signedIn.items).toHaveLength(2);
    for (const item of signedIn.items) {
      expect(item.settlement_status).toBe("not_ready");
      expect(item).toHaveProperty("my_prediction");
      expect(item).toHaveProperty("is_prediction_closed");
    }
    expect(signedIn.items.find((item) => item.match_id === open.match_id)?.my_prediction).toBeNull();
    expect(signedIn.items.find((item) => item.match_id === submitted.match_id)?.my_prediction).toEqual({
      prediction_id: prediction.prediction_id,
      pred_home_score: 1,
      pred_away_score: 0,
      derived_result: "HOME",
      submitted_at: NOW.toISOString(),
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
      eligibility: "valid",
      cancelled_at: null,
    });

    const guest = await service.list({ ...query, authenticated_user_id: null });
    expect(guest.items).toHaveLength(2);
    for (const item of guest.items) {
      expect(item.settlement_status).toBe("not_ready");
      expect(item.my_prediction).toBeNull();
    }
  });

  it("sets is_prediction_closed when closed_at is set or the deadline has passed", async () => {
    const repo = await seedRepository();
    const open = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"));
    const closedAt = makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z"), {
      prediction_closed_at: NOW,
    });
    const deadlinePassed = makeMatch(MATCH_C, new Date("2026-08-09T15:00:00.000Z"), {
      prediction_deadline_at: new Date("2026-08-09T11:50:00.000Z"),
      prediction_closed_at: null,
    });
    await repo.matches.insert(open);
    await repo.matches.insert(closedAt);
    await repo.matches.insert(deadlinePassed);
    const service = new MatchQueryService(repo, "test-match-cursor-secret");

    expect((await service.get(open.match_id, USER_ID, NOW)).is_prediction_closed).toBe(false);
    expect((await service.get(closedAt.match_id, USER_ID, NOW)).is_prediction_closed).toBe(true);
    expect((await service.get(deadlinePassed.match_id, USER_ID, NOW)).is_prediction_closed).toBe(true);
  });

  it("keeps ALREADY_SUBMITTED ahead of CLOSED after the deadline", async () => {
    const repo = await seedRepository();
    const match = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"), {
      prediction_deadline_at: new Date("2026-08-09T11:50:00.000Z"),
      prediction_closed_at: null,
    });
    await repo.matches.insert(match);
    await repo.predictions.insert(makePrediction(match.match_id));

    const result = await new MatchQueryService(repo, "test-match-cursor-secret").get(
      match.match_id,
      USER_ID,
      NOW,
    );
    expect(result.can_predict).toBe(false);
    expect(result.can_predict_reason).toBe("ALREADY_SUBMITTED");
    expect(result.is_prediction_closed).toBe(true);
    expect(result.my_prediction).not.toBeNull();
  });

  it("loads page predictions in one batch instead of N+1", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z")));
    await repo.predictions.insert(makePrediction(MATCH_A));
    const findByUserAndCanonicalMatch = vi.fn(repo.predictions.findByUserAndCanonicalMatch);
    const findByUserAndCanonicalMatchIds = vi.fn(repo.predictions.findByUserAndCanonicalMatchIds);
    const trackedRepo = {
      ...repo,
      matches: repo.matches,
      teams: repo.teams,
      users: repo.users,
      predictions: {
        ...repo.predictions,
        findByUserAndCanonicalMatch,
        findByUserAndCanonicalMatchIds,
      },
    };
    const service = new MatchQueryService(trackedRepo, "test-match-cursor-secret");
    const result = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: USER_ID,
    });
    expect(result.items).toHaveLength(2);
    expect(findByUserAndCanonicalMatch).toHaveBeenCalledTimes(0);
    expect(findByUserAndCanonicalMatchIds).toHaveBeenCalledTimes(1);
    expect(findByUserAndCanonicalMatchIds).toHaveBeenCalledWith(USER_ID, [MATCH_A, MATCH_B]);
  });

  it("lists my_prediction by canonical identity even when prediction.match_id differs", async () => {
    const repo = await seedRepository();
    const listed = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"));
    const prediction = {
      ...makePrediction(MATCH_B),
      match_id: MATCH_B,
      canonical_match_id: MATCH_A,
    };
    await repo.matches.insert(listed);
    await repo.predictions.insert(prediction);
    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const listedItem = (await service.list({
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: USER_ID,
    })).items[0];
    const detail = await service.get(MATCH_A, USER_ID, NOW);
    expect(listedItem?.my_prediction).toEqual(detail.my_prediction);
    expect(listedItem?.my_prediction?.prediction_id).toBe(prediction.prediction_id);
    expect(listedItem?.can_predict_reason).toBe("ALREADY_SUBMITTED");
    expect(detail.can_predict_reason).toBe("ALREADY_SUBMITTED");
  });

  it("queries upcoming-season matches within window before UTC Jul 1 / Jan 1 rollover and narrows to requested league", async () => {
    const repo = await seedRepository();
    const plNextSeason = makeMatch(MATCH_A, new Date("2027-07-10T14:00:00.000Z"), {
      league_id: "premier_league",
      season_id: "2027_2028",
    });
    const cslNextSeason = makeMatch(MATCH_B, new Date("2028-01-10T11:30:00.000Z"), {
      league_id: "chinese_super_league",
      season_id: "2028",
    });
    await repo.matches.insert(plNextSeason);
    await repo.matches.insert(cslNextSeason);

    const baseMatches = repo.matches;
    const calledSeasons: string[] = [];
    const service = new MatchQueryService({
      ...repo,
      matches: {
        ...baseMatches,
        findBySeason: async (seasonId) => {
          calledSeasons.push(seasonId);
          return baseMatches.findBySeason(seasonId);
        },
        findBySeasonInWindow: async (seasonId, from, to) => {
          calledSeasons.push(seasonId);
          return baseMatches.findBySeasonInWindow!(seasonId, from, to);
        },
      },
      teams: repo.teams,
      users: repo.users,
      predictions: repo.predictions,
    }, "test-match-cursor-secret");

    const juneResult = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: null,
      server_now: new Date("2027-06-15T12:00:00.000Z"),
      authenticated_user_id: USER_ID,
    });
    expect(juneResult.items.map((item) => item.match_id)).toEqual([MATCH_A]);
    expect(calledSeasons).toContain("2027_2028");
    expect(calledSeasons).not.toContain("2027");

    calledSeasons.length = 0;
    const decResult = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "chinese_super_league",
      limit: 20,
      cursor: null,
      server_now: new Date("2027-12-15T12:00:00.000Z"),
      authenticated_user_id: USER_ID,
    });
    expect(decResult.items.map((item) => item.match_id)).toEqual([MATCH_B]);
    expect(calledSeasons).toContain("2028");
    expect(calledSeasons).not.toContain("2027_2028");
  });

  it("get reads latest settled state and my_prediction score from superseded match chain while keeping can_predict=false", async () => {
    const repo = await seedRepository();
    const mOld = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"), {
      match_status: MatchStatus.Scheduled,
      superseded_by: null,
      settlement_status: SettlementStatus.Pending,
      result_version: 0,
    });
    const mNew = makeMatch(MATCH_B, new Date("2026-08-10T13:00:00.000Z"), {
      canonical_match_id: MATCH_A,
      superseded_by: null,
      match_status: MatchStatus.Finished,
      regular_home_score: 2,
      regular_away_score: 1,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
    });
    const prediction: Prediction = {
      ...makePrediction(MATCH_A),
      canonical_match_id: MATCH_A,
      pred_home_score: 2,
      pred_away_score: 1,
      applied_result_version: 1,
      match_score: 12,
      wdl_hit: true,
      exact_hit: true,
    };
    await repo.matches.insert(mOld);
    await repo.matches.insert(mNew);
    await repo.matches.update({
      ...mOld,
      match_status: MatchStatus.Postponed,
      superseded_by: MATCH_B,
      updated_at: new Date("2026-08-09T13:05:00.000Z"),
    });
    await repo.predictions.insert(prediction);

    const detail = await new MatchQueryService(repo, "test-match-cursor-secret").get(
      MATCH_A,
      USER_ID,
      NOW,
    );
    expect(detail.match_id).toBe(MATCH_A);
    expect(detail.match_status).toBe(MatchStatus.Finished);
    expect(detail.settlement_status).toBe("settled");
    expect(detail.regular_home_score).toBe(2);
    expect(detail.regular_away_score).toBe(1);
    expect(detail.can_predict).toBe(false);
    expect(detail.can_predict_reason).toBe("ALREADY_SUBMITTED");
    expect(detail.my_prediction).toMatchObject({
      prediction_id: prediction.prediction_id,
      match_score: 12,
      wdl_hit: true,
      exact_hit: true,
    });

    const anonDetail = await new MatchQueryService(repo, "test-match-cursor-secret").get(
      MATCH_A,
      null,
      new Date("2026-08-09T12:00:00.000Z"),
    );
    expect(anonDetail.can_predict).toBe(false);
    expect(anonDetail.can_predict_reason).toBe("AUTH_REQUIRED");

    const openEffective = makeMatch("00000000-0000-4000-8000-0000000000c1", new Date("2026-08-12T14:00:00.000Z"), {
      canonical_match_id: "00000000-0000-4000-8000-0000000000c2",
    });
    const closedOld = makeMatch("00000000-0000-4000-8000-0000000000c2", new Date("2026-08-12T14:00:00.000Z"));
    await repo.matches.insert(openEffective);
    await repo.matches.insert(closedOld);
    await repo.matches.update({
      ...closedOld,
      match_status: MatchStatus.Postponed,
      superseded_by: openEffective.match_id,
      updated_at: NOW,
    });
    const otherUserDetail = await new MatchQueryService(repo, "test-match-cursor-secret").get(
      closedOld.match_id,
      USER_ID,
      NOW,
    );
    expect(otherUserDetail.can_predict).toBe(false);
    expect(otherUserDetail.can_predict_reason).toBe("NOT_SCHEDULED");
  });

  it("[Slice 3.3] list fetches page teams in one teams.findByIds batch instead of N+1 findById calls", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z")));
    const teams = repo.teams;
    const findByIdSpy = vi.spyOn(teams, "findById");
    const findByIdsSpy = vi.fn(teams.findByIds!);
    teams.findByIds = findByIdsSpy;
    const repoProxy = new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop === "teams") return teams;
        return Reflect.get(target, prop, receiver);
      },
    });
    const service = new MatchQueryService(repoProxy, "test-match-cursor-secret");
    const result = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(result.items).toHaveLength(2);
    expect(findByIdsSpy).toHaveBeenCalledTimes(1);
    expect(findByIdSpy).not.toHaveBeenCalled();
  });

  it("[Q-PLAN-2] returns server team name_zh and logo_url (with null fallback) on list and detail", async () => {
    const repo = await seedRepository();
    const promotedHome = makeTeam(HOME_TEAM_ID, "Promoted United", {
      name_zh: " 升班马联 ",
      logo_url: " https://cdn.example.com/promoted-united.png ",
    });
    const plainAway = makeTeam(AWAY_TEAM_ID, "Legacy City");
    await repo.teams.update!(promotedHome);
    await repo.teams.update!(plainAway);
    const m = makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"));
    await repo.matches.insert(m);

    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const listed = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 10,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(listed.items[0]?.home_team).toEqual({
      team_id: HOME_TEAM_ID,
      name: "Promoted United",
      name_zh: "升班马联",
      logo_url: "https://cdn.example.com/promoted-united.png",
    });
    expect(listed.items[0]?.away_team).toEqual({
      team_id: AWAY_TEAM_ID,
      name: "Legacy City",
      name_zh: null,
      logo_url: null,
    });

    const detail = await service.get(MATCH_A, null, NOW);
    expect(detail.home_team).toEqual(listed.items[0]?.home_team);
    expect(detail.away_team).toEqual(listed.items[0]?.away_team);
  });

  it("[A-S2-04] degrades missing or blank team metadata with structured warning instead of crashing the whole schedule page", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const repo = await seedRepository();
      await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z")));
      const brokenAwayTeamId = "00000000-0000-4000-8000-000000000098";
      const blankHomeTeamId = "00000000-0000-4000-8000-000000000097";
      await repo.teams.insert(makeTeam(blankHomeTeamId, ""));
      await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z"), {
        home_team_id: blankHomeTeamId,
        away_team_id: brokenAwayTeamId,
      }));

      const service = new MatchQueryService(repo, "test-match-cursor-secret");
      const listed = await service.list({
        from: null,
        to: null,
        status: null,
        limit: 20,
        cursor: null,
        server_now: NOW,
        authenticated_user_id: null,
      });

      expect(listed.items.map((item) => item.match_id)).toEqual([MATCH_A, MATCH_B]);
      expect(listed.items[0]?.home_team).toEqual({ team_id: HOME_TEAM_ID, name: "Arsenal", name_zh: null, logo_url: null });
      expect(listed.items[1]?.home_team).toEqual({ team_id: blankHomeTeamId, name: "", name_zh: null, logo_url: null });
      expect(listed.items[1]?.away_team).toEqual({ team_id: brokenAwayTeamId, name: "", name_zh: null, logo_url: null });

      const detail = await service.get(MATCH_B, null, NOW);
      expect(detail.home_team).toEqual({ team_id: blankHomeTeamId, name: "", name_zh: null, logo_url: null });
      expect(detail.away_team).toEqual({ team_id: brokenAwayTeamId, name: "", name_zh: null, logo_url: null });
      expect(warnSpy).toHaveBeenCalled();
      const warnings = warnSpy.mock.calls.map(([payload]) => JSON.parse(String(payload)));
      expect(warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "match_query_team_missing", match_id: MATCH_B, team_id: blankHomeTeamId, reason: "empty_name" }),
        expect.objectContaining({ event: "match_query_team_missing", match_id: MATCH_B, team_id: brokenAwayTeamId, reason: "missing_team" }),
      ]));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("指定联赛时自动带出挂在该联赛下的杯赛，且标记 is_cup 与中文赛事名", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"), {
      league_id: "premier_league",
      season_id: "2026_2027",
    }));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z"), {
      league_id: "fa_cup",
      season_id: "2026_2027",
    }));
    await repo.matches.insert(makeMatch(MATCH_C, new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "la_liga",
      season_id: "2026_2027",
    }));
    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const query = {
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    };

    const premier = await service.list({ ...query, league_id: "premier_league" });
    expect(premier.items).toHaveLength(2);
    expect(premier.items.map((item) => item.league_id).sort()).toEqual(["fa_cup", "premier_league"]);
    expect(premier.items.find((item) => item.league_id === "fa_cup")).toMatchObject({
      is_cup: true,
      competition_name: "足总杯",
    });
    expect(premier.items.find((item) => item.league_id === "premier_league")).toMatchObject({
      is_cup: false,
      competition_name: "英超",
    });

    const laLiga = await service.list({ ...query, league_id: "la_liga" });
    expect(laLiga.items).toHaveLength(1);
    expect(laLiga.items[0]?.league_id).toBe("la_liga");
    expect(laLiga.items.map((item) => item.league_id)).not.toContain("fa_cup");
  });

  it("[CR-MAIN-10] 列表与详情接口透出 round_name 与 stage（缺省为 null）", async () => {
    const repo = await seedRepository();
    await repo.matches.insert(makeMatch(MATCH_A, new Date("2026-08-09T13:00:00.000Z"), {
      league_id: "fa_cup",
      season_id: "2026_2027",
      round_id: "semi-finals",
      round_name: "Semi-finals",
      stage: "semi_final",
    }));
    await repo.matches.insert(makeMatch(MATCH_B, new Date("2026-08-09T14:00:00.000Z"), {
      league_id: "premier_league",
      season_id: "2026_2027",
      round_id: "01",
    }));

    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const listed = await service.list({
      from: null,
      to: null,
      status: null,
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });

    expect(listed.items.find((item) => item.match_id === MATCH_A)).toMatchObject({
      round_id: "semi-finals",
      round_name: "Semi-finals",
      stage: "semi_final",
    });
    expect(listed.items.find((item) => item.match_id === MATCH_B)).toMatchObject({
      round_id: "01",
      round_name: null,
      stage: null,
    });

    const detailCup = await service.get(MATCH_A, null, NOW);
    expect(detailCup.round_name).toBe("Semi-finals");
    expect(detailCup.stage).toBe("semi_final");

    const detailLeague = await service.get(MATCH_B, null, NOW);
    expect(detailLeague.round_name).toBeNull();
    expect(detailLeague.stage).toBeNull();
  });

  it("[F3] 母联赛晚开球 vs 低级别杯赛早开球：母联赛排前", async () => {
    const repo = await seedRepository();
    const lowHome = "00000000-0000-4000-8000-000000000201";
    const lowAway = "00000000-0000-4000-8000-000000000202";
    await repo.teams.insert(makeTeam(lowHome, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowAway, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));

    const earlyCupMatchId = "00000000-0000-4000-8000-000000000301";
    const lateLeagueMatchId = "00000000-0000-4000-8000-000000000302";
    await repo.matches.insert(makeMatch(earlyCupMatchId, new Date("2026-08-09T12:30:00.000Z"), {
      league_id: "fa_cup",
      season_id: "2026_2027",
      home_team_id: lowHome,
      away_team_id: lowAway,
    }));
    await repo.matches.insert(makeMatch(lateLeagueMatchId, new Date("2026-08-09T20:30:00.000Z"), {
      league_id: "premier_league",
      season_id: "2026_2027",
      home_team_id: HOME_TEAM_ID,
      away_team_id: AWAY_TEAM_ID,
    }));

    const result = await new MatchQueryService(repo, "test-match-cursor-secret").list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });

    expect(result.items.map((item) => item.match_id)).toEqual([
      lateLeagueMatchId,
      earlyCupMatchId,
    ]);
  });

  it("[F3] 顶级联赛球队参战的子杯赛 vs 低级别内战：顶级队参战排前，且同层级按 kickoff_at ASC / match_id ASC", async () => {
    const repo = await seedRepository();
    const lowA = "00000000-0000-4000-8000-000000000201";
    const lowB = "00000000-0000-4000-8000-000000000202";
    const lowC = "00000000-0000-4000-8000-000000000203";
    const plExtra = "00000000-0000-4000-8000-000000000204";
    await repo.teams.insert(makeTeam(lowA, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowB, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowC, "Wrexham", { league_id: "efl_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(plExtra, "Liverpool", { league_id: "premier_league" }));

    const tier2Early = "00000000-0000-4000-8000-000000000311";
    const tier1AwayTop = "00000000-0000-4000-8000-000000000312";
    const tier1HomeTopTieB = "00000000-0000-4000-8000-000000000314";
    const tier1HomeTopTieA = "00000000-0000-4000-8000-000000000313";
    const tier0Late = "00000000-0000-4000-8000-000000000315";

    await repo.matches.insert(makeMatch(tier2Early, new Date("2026-08-09T12:15:00.000Z"), {
      league_id: "fa_cup",
      season_id: "2026_2027",
      home_team_id: lowA,
      away_team_id: lowB,
    }));
    await repo.matches.insert(makeMatch(tier1AwayTop, new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "fa_cup",
      season_id: "2026_2027",
      home_team_id: lowC,
      away_team_id: AWAY_TEAM_ID,
    }));
    await repo.matches.insert(makeMatch(tier1HomeTopTieB, new Date("2026-08-09T14:00:00.000Z"), {
      league_id: "efl_cup",
      season_id: "2026_2027",
      home_team_id: HOME_TEAM_ID,
      away_team_id: lowA,
    }));
    await repo.matches.insert(makeMatch(tier1HomeTopTieA, new Date("2026-08-09T14:00:00.000Z"), {
      league_id: "fa_cup",
      season_id: "2026_2027",
      home_team_id: plExtra,
      away_team_id: lowB,
    }));
    await repo.matches.insert(makeMatch(tier0Late, new Date("2026-08-09T20:00:00.000Z"), {
      league_id: "premier_league",
      season_id: "2026_2027",
      home_team_id: HOME_TEAM_ID,
      away_team_id: AWAY_TEAM_ID,
    }));

    const result = await new MatchQueryService(repo, "test-match-cursor-secret").list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });

    expect(result.items.map((item) => item.match_id)).toEqual([
      tier0Late,
      tier1HomeTopTieA,
      tier1HomeTopTieB,
      tier1AwayTop,
      tier2Early,
    ]);
  });

  it("[F3] 跨 Tier 分页游标：limit 截断后用 next_cursor 翻页，顺序完整无重复无遗漏", async () => {
    const repo = await seedRepository();
    const lowA = "00000000-0000-4000-8000-000000000201";
    const lowB = "00000000-0000-4000-8000-000000000202";
    const plExtraA = "00000000-0000-4000-8000-000000000203";
    const plExtraB = "00000000-0000-4000-8000-000000000204";
    await repo.teams.insert(makeTeam(lowA, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowB, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(plExtraA, "Liverpool", { league_id: "premier_league" }));
    await repo.teams.insert(makeTeam(plExtraB, "Manchester City", { league_id: "premier_league" }));

    const tier0A = "00000000-0000-4000-8000-000000000321";
    const tier0B = "00000000-0000-4000-8000-000000000322";
    const tier1A = "00000000-0000-4000-8000-000000000323";
    const tier1B = "00000000-0000-4000-8000-000000000324";
    const tier2A = "00000000-0000-4000-8000-000000000325";
    const tier2B = "00000000-0000-4000-8000-000000000326";

    // Tier 0 晚开球，Tier 1 中间开球，Tier 2 最早开球，刻意倒置开球时间验证跨 Tier 游标比较
    await repo.matches.insert(makeMatch(tier0A, new Date("2026-08-09T19:00:00.000Z"), {
      league_id: "premier_league",
      home_team_id: HOME_TEAM_ID,
      away_team_id: AWAY_TEAM_ID,
    }));
    await repo.matches.insert(makeMatch(tier0B, new Date("2026-08-09T20:00:00.000Z"), {
      league_id: "premier_league",
      home_team_id: plExtraA,
      away_team_id: plExtraB,
    }));
    await repo.matches.insert(makeMatch(tier1A, new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: HOME_TEAM_ID,
      away_team_id: lowA,
    }));
    await repo.matches.insert(makeMatch(tier1B, new Date("2026-08-09T16:00:00.000Z"), {
      league_id: "efl_cup",
      home_team_id: lowB,
      away_team_id: plExtraA,
    }));
    await repo.matches.insert(makeMatch(tier2A, new Date("2026-08-09T12:30:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowA,
      away_team_id: lowB,
    }));
    await repo.matches.insert(makeMatch(tier2B, new Date("2026-08-09T13:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowB,
      away_team_id: lowA,
    }));

    const codec = new MatchCursorCodec("test-match-cursor-secret");
    const service = new MatchQueryService(repo, "test-match-cursor-secret");

    const page1 = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 2,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(page1.items.map((item) => item.match_id)).toEqual([tier0A, tier0B]);
    expect(page1.has_more).toBe(true);
    expect(codec.decode(page1.next_cursor!).sort_tier).toBe(0);

    const page2 = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 2,
      cursor: page1.next_cursor,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(page2.items.map((item) => item.match_id)).toEqual([tier1A, tier1B]);
    expect(page2.has_more).toBe(true);
    expect(codec.decode(page2.next_cursor!).sort_tier).toBe(1);

    const page3 = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 2,
      cursor: page2.next_cursor,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(page3.items.map((item) => item.match_id)).toEqual([tier2A, tier2B]);
    expect(page3.has_more).toBe(false);
    expect(page3.next_cursor).toBeNull();

    // limit=1 验证同 Tier 内继续翻页以及跨 Tier 边界均完整无重复无遗漏
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await service.list({
        from: null,
        to: null,
        status: null,
        league_id: "premier_league",
        limit: 1,
        cursor,
        server_now: NOW,
        authenticated_user_id: null,
      });
      collected.push(...page.items.map((item) => item.match_id));
      cursor = page.next_cursor;
      if (!page.has_more) break;
    }
    expect(collected).toEqual([tier0A, tier0B, tier1A, tier1B, tier2A, tier2B]);
    expect(cursor).toBeNull();
  });

  it("[F3] 全局查询（league_id 为空）及无子杯赛联赛保持纯时间排序不变", async () => {
    const repo = await seedRepository();
    const lowA = "00000000-0000-4000-8000-000000000201";
    const lowB = "00000000-0000-4000-8000-000000000202";
    await repo.teams.insert(makeTeam(lowA, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowB, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));

    const cupEarly = "00000000-0000-4000-8000-000000000331";
    const cupTopMid = "00000000-0000-4000-8000-000000000332";
    const plLate = "00000000-0000-4000-8000-000000000333";
    await repo.matches.insert(makeMatch(plLate, new Date("2026-08-09T20:00:00.000Z"), {
      league_id: "premier_league",
      home_team_id: HOME_TEAM_ID,
      away_team_id: AWAY_TEAM_ID,
    }));
    await repo.matches.insert(makeMatch(cupTopMid, new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: HOME_TEAM_ID,
      away_team_id: lowA,
    }));
    await repo.matches.insert(makeMatch(cupEarly, new Date("2026-08-09T12:30:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowA,
      away_team_id: lowB,
    }));

    const codec = new MatchCursorCodec("test-match-cursor-secret");
    const service = new MatchQueryService(repo, "test-match-cursor-secret");

    const page1 = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: null,
      limit: 2,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(page1.items.map((item) => item.match_id)).toEqual([cupEarly, cupTopMid]);
    expect(codec.decode(page1.next_cursor!).sort_tier).toBeUndefined();

    const page2 = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: null,
      limit: 2,
      cursor: page1.next_cursor,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(page2.items.map((item) => item.match_id)).toEqual([plLate]);

    // 单独查子杯赛 fa_cup（无子杯赛）也保持纯时间排序
    const cupOnly = await service.list({
      from: null,
      to: null,
      status: null,
      league_id: "fa_cup",
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(cupOnly.items.map((item) => item.match_id)).toEqual([cupEarly, cupTopMid]);
  });

  it("[F3] 排序前仅预加载当前窗口内子杯赛 teamIds，并复用 teamsById 避免重复查库", async () => {
    const repo = await seedRepository();
    const lowA = "00000000-0000-4000-8000-000000000201";
    const lowB = "00000000-0000-4000-8000-000000000202";
    const plOnlyHome = "00000000-0000-4000-8000-000000000203";
    const plOnlyAway = "00000000-0000-4000-8000-000000000204";
    const outWindowHome = "00000000-0000-4000-8000-000000000205";
    const outWindowAway = "00000000-0000-4000-8000-000000000206";
    await repo.teams.insert(makeTeam(lowA, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowB, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(plOnlyHome, "Liverpool", { league_id: "premier_league" }));
    await repo.teams.insert(makeTeam(plOnlyAway, "Manchester City", { league_id: "premier_league" }));
    await repo.teams.insert(makeTeam(outWindowHome, "Out Window A", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(outWindowAway, "Out Window B", { league_id: "fa_cup", competition_tier: 2 }));

    await repo.matches.insert(makeMatch("00000000-0000-4000-8000-000000000341", new Date("2026-08-09T13:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowA,
      away_team_id: lowB,
    }));
    await repo.matches.insert(makeMatch("00000000-0000-4000-8000-000000000342", new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: HOME_TEAM_ID,
      away_team_id: lowA,
    }));
    await repo.matches.insert(makeMatch("00000000-0000-4000-8000-000000000343", new Date("2026-08-09T18:00:00.000Z"), {
      league_id: "premier_league",
      home_team_id: plOnlyHome,
      away_team_id: plOnlyAway,
    }));
    // 窗口外的子杯赛不应触发预加载
    await repo.matches.insert(makeMatch("00000000-0000-4000-8000-000000000344", new Date("2026-08-11T15:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: outWindowHome,
      away_team_id: outWindowAway,
    }));

    const findByIdsCalls: string[][] = [];
    const baseTeams = repo.teams;
    const trackedTeams = new Proxy(baseTeams, {
      get(target, prop, receiver) {
        if (prop === "findByIds") {
          return async (ids: readonly string[]) => {
            findByIdsCalls.push([...ids]);
            return target.findByIds!(ids);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const trackedRepo = new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop === "teams") return trackedTeams;
        return Reflect.get(target, prop, receiver);
      },
    });
    const service = new MatchQueryService(trackedRepo, "test-match-cursor-secret");
    const result = await service.list({
      from: new Date("2026-08-09T00:00:00.000Z"),
      to: new Date("2026-08-10T00:00:00.000Z"),
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    });

    expect(result.items).toHaveLength(3);
    expect(findByIdsCalls).toHaveLength(2);
    expect([...findByIdsCalls[0]!].sort()).toEqual([HOME_TEAM_ID, lowA, lowB].sort());
    expect([...findByIdsCalls[1]!].sort()).toEqual([plOnlyHome, plOnlyAway].sort());

    // 若当前页仅含已在排序前预加载过的子杯赛场次，不再发起第二次 findByIds
    findByIdsCalls.length = 0;
    const cupPage = await service.list({
      from: new Date("2026-08-09T00:00:00.000Z"),
      to: new Date("2026-08-10T00:00:00.000Z"),
      status: null,
      league_id: "premier_league",
      limit: 2,
      cursor: new MatchCursorCodec("test-match-cursor-secret").encode({
        from: "2026-08-09T00:00:00.000Z",
        to: "2026-08-10T00:00:00.000Z",
        status: null,
        league_id: "premier_league",
        kickoff_at: "2026-08-09T18:00:00.000Z",
        match_id: "00000000-0000-4000-8000-000000000343",
        sort_tier: 0,
      }),
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(cupPage.items).toHaveLength(2);
    expect(findByIdsCalls).toHaveLength(1);
    expect([...findByIdsCalls[0]!].sort()).toEqual([HOME_TEAM_ID, lowA, lowB].sort());
  });

  it("[F3] 游标兼容：支持不含 sort_tier 的旧游标，拒绝非法 sort_tier", async () => {
    const repo = await seedRepository();
    const lowA = "00000000-0000-4000-8000-000000000201";
    const lowB = "00000000-0000-4000-8000-000000000202";
    await repo.teams.insert(makeTeam(lowA, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowB, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));

    const plFirst = "00000000-0000-4000-8000-000000000351";
    const plSecond = "00000000-0000-4000-8000-000000000352";
    const cupLow = "00000000-0000-4000-8000-000000000353";
    await repo.matches.insert(makeMatch(plFirst, new Date("2026-08-09T13:00:00.000Z"), {
      league_id: "premier_league",
    }));
    await repo.matches.insert(makeMatch(plSecond, new Date("2026-08-09T15:00:00.000Z"), {
      league_id: "premier_league",
    }));
    await repo.matches.insert(makeMatch(cupLow, new Date("2026-08-09T12:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowA,
      away_team_id: lowB,
    }));

    const codec = new MatchCursorCodec("test-match-cursor-secret");
    const legacyCursor = codec.encode({
      from: "2026-08-09T00:00:00.000Z",
      to: "2026-08-10T00:00:00.000Z",
      status: null,
      league_id: "premier_league",
      kickoff_at: "2026-08-09T13:00:00.000Z",
      match_id: plFirst,
    });
    expect(codec.decode(legacyCursor).sort_tier).toBeUndefined();

    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const result = await service.list({
      from: new Date("2026-08-09T00:00:00.000Z"),
      to: new Date("2026-08-10T00:00:00.000Z"),
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: legacyCursor,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(result.items.map((item) => item.match_id)).toEqual([plSecond]);

    for (const invalidTier of [-1, 3, 1.5]) {
      const badCursor = codec.encode({
        from: "2026-08-09T00:00:00.000Z",
        to: "2026-08-10T00:00:00.000Z",
        status: null,
        league_id: "premier_league",
        kickoff_at: "2026-08-09T13:00:00.000Z",
        match_id: plFirst,
        sort_tier: invalidTier,
      });
      await expect(service.list({
        from: new Date("2026-08-09T00:00:00.000Z"),
        to: new Date("2026-08-10T00:00:00.000Z"),
        status: null,
        league_id: "premier_league",
        limit: 20,
        cursor: badCursor,
        server_now: NOW,
        authenticated_user_id: null,
      })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });

  it("[F3] 游标兼容：锚点为 tier 2 杯赛场次时，旧游标不会重复返回该场", async () => {
    const repo = await seedRepository();
    const lowA = "00000000-0000-4000-8000-000000000201";
    const lowB = "00000000-0000-4000-8000-000000000202";
    await repo.teams.insert(makeTeam(lowA, "Wimborne Town", { league_id: "fa_cup", competition_tier: 2 }));
    await repo.teams.insert(makeTeam(lowB, "Wycombe Wanderers", { league_id: "fa_cup", competition_tier: 2 }));

    const cupEarlierTier1 = "00000000-0000-4000-8000-000000000361";
    const cupAnchorTier2 = "00000000-0000-4000-8000-000000000362";
    const cupLaterTier2 = "00000000-0000-4000-8000-000000000363";
    const plLater = "00000000-0000-4000-8000-000000000364";
    await repo.matches.insert(makeMatch(cupEarlierTier1, new Date("2026-08-09T11:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: HOME_TEAM_ID,
      away_team_id: lowA,
    }));
    await repo.matches.insert(makeMatch(cupAnchorTier2, new Date("2026-08-09T12:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowA,
      away_team_id: lowB,
    }));
    await repo.matches.insert(makeMatch(cupLaterTier2, new Date("2026-08-09T13:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: lowB,
      away_team_id: lowA,
    }));
    await repo.matches.insert(makeMatch(plLater, new Date("2026-08-09T14:00:00.000Z"), {
      league_id: "premier_league",
    }));

    const codec = new MatchCursorCodec("test-match-cursor-secret");
    const legacyCursor = codec.encode({
      from: "2026-08-09T00:00:00.000Z",
      to: "2026-08-10T00:00:00.000Z",
      status: null,
      league_id: "premier_league",
      kickoff_at: "2026-08-09T12:00:00.000Z",
      match_id: cupAnchorTier2,
    });
    expect(codec.decode(legacyCursor).sort_tier).toBeUndefined();

    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const result = await service.list({
      from: new Date("2026-08-09T00:00:00.000Z"),
      to: new Date("2026-08-10T00:00:00.000Z"),
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: legacyCursor,
      server_now: NOW,
      authenticated_user_id: null,
    });
    expect(result.items.map((item) => item.match_id)).toEqual([plLater, cupLaterTier2]);
  });

  it("[CUP-TIER] 指定联赛 Tab 过滤纯低级别杯赛内战，保留 1vs3 / 2vs3", async () => {
    vi.stubEnv("CUP_MAX_TEAM_TIER", "2");
    try {
      const repo = await seedRepository();
      const tier3Home = "00000000-0000-4000-8000-000000000401";
      const tier3Away = "00000000-0000-4000-8000-000000000402";
      const tier2Home = "00000000-0000-4000-8000-000000000403";
      const otherTier3 = "00000000-0000-4000-8000-000000000404";
      await repo.teams.insert(makeTeam(tier3Home, "Wimborne Town", {
        league_id: "fa_cup",
        competition_tier: 3,
      }));
      await repo.teams.insert(makeTeam(tier3Away, "Bath City", {
        league_id: "fa_cup",
        competition_tier: 3,
      }));
      await repo.teams.insert(makeTeam(tier2Home, "Wycombe Wanderers", {
        league_id: "fa_cup",
        competition_tier: 2,
      }));
      await repo.teams.insert(makeTeam(otherTier3, "Yeovil Town", {
        league_id: "efl_cup",
        competition_tier: 3,
      }));

      const hiddenLowVsLow = "00000000-0000-4000-8000-000000000441";
      const keptTopVsLow = "00000000-0000-4000-8000-000000000442";
      const keptSecondVsLow = "00000000-0000-4000-8000-000000000443";
      const leagueMatch = "00000000-0000-4000-8000-000000000444";

      await repo.matches.insert(makeMatch(hiddenLowVsLow, new Date("2026-08-09T12:00:00.000Z"), {
        league_id: "fa_cup",
        home_team_id: tier3Home,
        away_team_id: tier3Away,
      }));
      await repo.matches.insert(makeMatch(keptTopVsLow, new Date("2026-08-09T13:00:00.000Z"), {
        league_id: "efl_cup",
        home_team_id: HOME_TEAM_ID,
        away_team_id: otherTier3,
      }));
      await repo.matches.insert(makeMatch(keptSecondVsLow, new Date("2026-08-09T14:00:00.000Z"), {
        league_id: "fa_cup",
        home_team_id: tier2Home,
        away_team_id: tier3Away,
      }));
      await repo.matches.insert(makeMatch(leagueMatch, new Date("2026-08-09T20:00:00.000Z"), {
        league_id: "premier_league",
        home_team_id: HOME_TEAM_ID,
        away_team_id: AWAY_TEAM_ID,
      }));

      const service = new MatchQueryService(repo, "test-match-cursor-secret");
      const result = await service.list({
        from: null,
        to: null,
        status: null,
        league_id: "premier_league",
        limit: 20,
        cursor: null,
        server_now: NOW,
        authenticated_user_id: null,
      });

      expect(result.items.map((item) => item.match_id)).toEqual([
        leagueMatch,
        keptTopVsLow,
        keptSecondVsLow,
      ]);
      expect(result.has_more).toBe(false);
      expect(result.next_cursor).toBeNull();

      // 详情仍可查询，历史预测/分享卡片不走死链
      const detail = await service.get(hiddenLowVsLow, null, NOW);
      expect(detail.match_id).toBe(hiddenLowVsLow);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("[CUP-TIER] 全部 Tab（league_id=null）同样过滤，且分页游标基于可见比赛连续", async () => {
    vi.stubEnv("CUP_MAX_TEAM_TIER", "2");
    try {
      const repo = await seedRepository();
      const tier3Home = "00000000-0000-4000-8000-000000000411";
      const tier3Away = "00000000-0000-4000-8000-000000000412";
      const tier2Team = "00000000-0000-4000-8000-000000000413";
      await repo.teams.insert(makeTeam(tier3Home, "Wimborne Town", {
        league_id: "fa_cup",
        competition_tier: 3,
      }));
      await repo.teams.insert(makeTeam(tier3Away, "Bath City", {
        league_id: "fa_cup",
        competition_tier: 3,
      }));
      await repo.teams.insert(makeTeam(tier2Team, "Wycombe Wanderers", {
        league_id: "fa_cup",
        competition_tier: 2,
      }));

      const plEarly = "00000000-0000-4000-8000-000000000451";
      const keptTopVsLow = "00000000-0000-4000-8000-000000000452";
      const keptSecondVsLow = "00000000-0000-4000-8000-000000000453";
      const hiddenLowVsLow = "00000000-0000-4000-8000-000000000454";
      const plLate = "00000000-0000-4000-8000-000000000455";

      await repo.matches.insert(makeMatch(plEarly, new Date("2026-08-09T12:00:00.000Z"), {
        league_id: "premier_league",
        home_team_id: HOME_TEAM_ID,
        away_team_id: AWAY_TEAM_ID,
      }));
      await repo.matches.insert(makeMatch(keptTopVsLow, new Date("2026-08-09T13:00:00.000Z"), {
        league_id: "fa_cup",
        home_team_id: HOME_TEAM_ID,
        away_team_id: tier3Home,
      }));
      await repo.matches.insert(makeMatch(keptSecondVsLow, new Date("2026-08-09T14:00:00.000Z"), {
        league_id: "fa_cup",
        home_team_id: tier2Team,
        away_team_id: tier3Away,
      }));
      await repo.matches.insert(makeMatch(hiddenLowVsLow, new Date("2026-08-09T15:00:00.000Z"), {
        league_id: "fa_cup",
        home_team_id: tier3Home,
        away_team_id: tier3Away,
      }));
      await repo.matches.insert(makeMatch(plLate, new Date("2026-08-09T16:00:00.000Z"), {
        league_id: "premier_league",
        home_team_id: HOME_TEAM_ID,
        away_team_id: AWAY_TEAM_ID,
      }));

      const codec = new MatchCursorCodec("test-match-cursor-secret");
      const service = new MatchQueryService(repo, "test-match-cursor-secret");
      const collected: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await service.list({
          from: null,
          to: null,
          status: null,
          league_id: null,
          limit: 2,
          cursor,
          server_now: NOW,
          authenticated_user_id: null,
        });
        collected.push(...page.items.map((item) => item.match_id));
        if (page.next_cursor !== null) {
          expect(codec.decode(page.next_cursor).sort_tier).toBeUndefined();
        }
        cursor = page.next_cursor;
        if (!page.has_more) break;
      }

      expect(collected).toEqual([plEarly, keptTopVsLow, keptSecondVsLow, plLate]);
      expect(collected).not.toContain(hiddenLowVsLow);
      expect(cursor).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("[CUP-TIER] CUP_MAX_TEAM_TIER=0/off 时恢复低级别杯赛可见", async () => {
    const repo = await seedRepository();
    const tier3Home = "00000000-0000-4000-8000-000000000421";
    const tier3Away = "00000000-0000-4000-8000-000000000422";
    await repo.teams.insert(makeTeam(tier3Home, "Wimborne Town", {
      league_id: "fa_cup",
      competition_tier: 3,
    }));
    await repo.teams.insert(makeTeam(tier3Away, "Bath City", {
      league_id: "fa_cup",
      competition_tier: 3,
    }));

    const lowVsLow = "00000000-0000-4000-8000-000000000461";
    await repo.matches.insert(makeMatch(lowVsLow, new Date("2026-08-09T12:00:00.000Z"), {
      league_id: "fa_cup",
      home_team_id: tier3Home,
      away_team_id: tier3Away,
    }));

    const service = new MatchQueryService(repo, "test-match-cursor-secret");
    const query = {
      from: null,
      to: null,
      status: null,
      league_id: "premier_league",
      limit: 20,
      cursor: null,
      server_now: NOW,
      authenticated_user_id: null,
    };

    try {
      vi.stubEnv("CUP_MAX_TEAM_TIER", "0");
      const offWithZero = await service.list(query);
      expect(offWithZero.items.map((item) => item.match_id)).toEqual([lowVsLow]);

      vi.stubEnv("CUP_MAX_TEAM_TIER", "off");
      const offWithKeyword = await service.list(query);
      expect(offWithKeyword.items.map((item) => item.match_id)).toEqual([lowVsLow]);

      vi.stubEnv("CUP_MAX_TEAM_TIER", "2");
      const filtered = await service.list(query);
      expect(filtered.items).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
