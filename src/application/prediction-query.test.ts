import { describe, expect, it, vi } from "vitest";
import { MatchStatus, UserStatus } from "../domain/enums.js";
import type { Match, Prediction, Team, User } from "../domain/types.js";
import { DomainError } from "../domain/errors.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { newUuid } from "../domain/ids.js";
import {
  PredictionHistoryQueryService,
  PredictionQueryService,
} from "./prediction-query.js";
import { defaultLevelState } from "../domain/types.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";
const MATCH_ID = "00000000-0000-4000-8000-000000000010";
const PREDICTION_ID = "00000000-0000-4000-8000-000000000020";
const HOME_TEAM_ID = "00000000-0000-4000-8000-000000000031";
const AWAY_TEAM_ID = "00000000-0000-4000-8000-000000000032";
const NOW = new Date("2026-08-09T00:00:00.000Z");

function makeUser(userId: string): User {
  return {
    schema_version: 1,
    user_id: userId,
    openid: `openid-${userId}`,
    unionid: null,
    nickname: "Sky",
    favorite_team_id: null,
    status: UserStatus.Active,
    career_points: 0,
    career_valid_predictions: 0,
    career_wdl_hits: 0,
    career_exact_hits: 0,
    career_level: 1,
    career_best_level: 1,
    career_last_scoring_match_at: null,
    career_level_state: defaultLevelState(),
    deleted_at: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeTeam(teamId: string, name: string): Team {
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
  };
}

function makeMatch(): Match {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: HOME_TEAM_ID,
    away_team_id: AWAY_TEAM_ID,
    kickoff_at: new Date("2026-08-08T14:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-08-08T13:50:00.000Z"),
    prediction_closed_at: new Date("2026-08-08T13:50:00.000Z"),
    period_anchor_at: new Date("2026-08-08T14:00:00.000Z"),
    match_status: MatchStatus.Finished,
    settlement_status: "settled",
    regular_home_score: 2,
    regular_away_score: 1,
    extra_home_score: null,
    extra_away_score: null,
    penalty_home_score: null,
    penalty_away_score: null,
    result_version: 1,
    settled_result_version: 1,
    result_source: "provider",
    scoring_rule_version: "scoring_v1",
    finish_detected_at: new Date("2026-08-08T16:00:00.000Z"),
    settled_at: new Date("2026-08-08T16:20:00.000Z"),
    created_at: NOW,
    updated_at: NOW,
  };
}

function makePrediction(userId: string): Prediction {
  return {
    schema_version: 1,
    prediction_id: PREDICTION_ID,
    user_id: userId,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    idempotency_key: newUuid(),
    pred_home_score: 2,
    pred_away_score: 1,
    derived_result: "HOME",
    submitted_at: new Date("2026-08-08T12:00:00.000Z"),
    scoring_rule_version: "scoring_v1",
    match_score: 12,
    wdl_hit: true,
    exact_hit: true,
    applied_result_version: 1,
    created_at: NOW,
    updated_at: NOW,
  };
}

async function setup(predictionUserId = USER_ID) {
  const repo = new InMemoryRepository();
  await repo.users.insert(makeUser(USER_ID));
  await repo.users.insert(makeUser(OTHER_USER_ID));
  await repo.teams.insert(makeTeam(HOME_TEAM_ID, "Arsenal FC"));
  await repo.teams.insert(makeTeam(AWAY_TEAM_ID, "Chelsea FC"));
  await repo.matches.insert(makeMatch());
  await repo.predictions.insert(makePrediction(predictionUserId));
  return repo;
}

describe("PredictionQueryService.getMyPrediction", () => {
  it("returns the user's prediction with current match result and settlement fields", async () => {
    const repo = await setup();

    await expect(new PredictionQueryService(repo).getMyPrediction(USER_ID, PREDICTION_ID))
      .resolves.toEqual({
        prediction_id: PREDICTION_ID,
        match_id: MATCH_ID,
        pred_home_score: 2,
        pred_away_score: 1,
        derived_result: "HOME",
        submitted_at: "2026-08-08T12:00:00.000Z",
        scoring_rule_version: "scoring_v1",
        match_status: "finished",
        settlement_status: "settled",
        regular_home_score: 2,
        regular_away_score: 1,
        match_score: 12,
        wdl_hit: true,
        exact_hit: true,
        eligibility: "valid",
        cancelled_at: null,
      });
  });

  it("[A-S2-03] hides stale scores when correcting or applied_result_version lags result_version, and exposes voided status", async () => {
    const user = makeUser(USER_ID);
    const prediction = makePrediction(USER_ID);
    const cases = [
      {
        match: { ...makeMatch(), settlement_status: "correcting" as const, result_version: 2 },
        expectedStatus: "correcting",
      },
      {
        match: { ...makeMatch(), settlement_status: "settled" as const, result_version: 2 },
        expectedStatus: "settled",
      },
      {
        match: { ...makeMatch(), settlement_status: "waiting" as const, result_version: 1 },
        expectedStatus: "waiting",
      },
      {
        match: { ...makeMatch(), settlement_status: "pending" as const, result_version: 0 },
        expectedStatus: "not_ready",
      },
      {
        match: {
          ...makeMatch(),
          match_status: MatchStatus.Abandoned,
          settlement_status: "voided" as const,
          regular_home_score: 1,
          regular_away_score: 0,
        },
        expectedStatus: "voided",
      },
    ];
    for (const { match, expectedStatus } of cases) {
      const repository = {
        users: { findById: async () => user },
        predictions: { findById: async () => prediction },
        matches: { findById: async () => match },
      } as unknown as InMemoryRepository;

      await expect(new PredictionQueryService(repository).getMyPrediction(USER_ID, PREDICTION_ID))
        .resolves.toMatchObject({
          settlement_status: expectedStatus,
          match_score: null,
          wdl_hit: null,
          exact_hit: null,
        });
    }
  });

  it("returns null settlement fields without formal scores or for cancelled matches", async () => {
    const user = makeUser(USER_ID);
    const prediction = makePrediction(USER_ID);
    for (const match of [
      { ...makeMatch(), regular_home_score: null, regular_away_score: null },
      { ...makeMatch(), match_status: MatchStatus.Cancelled },
    ]) {
      const repository = {
        users: { findById: async () => user },
        predictions: { findById: async () => prediction },
        matches: { findById: async () => match },
      } as unknown as InMemoryRepository;

      await expect(new PredictionQueryService(repository).getMyPrediction(USER_ID, PREDICTION_ID))
        .resolves.toMatchObject({ match_score: null, wdl_hit: null, exact_hit: null });
    }
  });

  it("does not reveal another user's prediction", async () => {
    const repo = await setup(OTHER_USER_ID);

    await expect(
      new PredictionQueryService(repo).getMyPrediction(USER_ID, PREDICTION_ID),
    ).rejects.toMatchObject({ code: "PREDICTION_NOT_FOUND" });
  });

  it("returns the same not-found error for a missing prediction", async () => {
    const repo = await setup();

    await expect(
      new PredictionQueryService(repo).getMyPrediction(USER_ID, newUuid()),
    ).rejects.toMatchObject({ code: "PREDICTION_NOT_FOUND" });
  });

  it("rejects invalid identifiers", async () => {
    const repo = await setup();

    await expect(
      new PredictionQueryService(repo).getMyPrediction("not-a-user", PREDICTION_ID),
    ).rejects.toBeInstanceOf(DomainError);
    await expect(
      new PredictionQueryService(repo).getMyPrediction(USER_ID, "not-a-prediction"),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("PredictionHistoryQueryService 六联赛过滤", () => {
  it("缺省返回全部联赛；league_id 过滤；season_id 仅与 league_id 同时提供", async () => {
    const repo = await setup();
    const laLigaMatchId = "00000000-0000-4000-8000-000000000013";
    const laLigaPredictionId = "00000000-0000-4000-8000-000000000023";
    await repo.matches.insert({
      ...makeMatch(),
      match_id: laLigaMatchId,
      canonical_match_id: laLigaMatchId,
      league_id: "la_liga",
    });
    await repo.predictions.insert({
      ...makePrediction(USER_ID),
      prediction_id: laLigaPredictionId,
      match_id: laLigaMatchId,
      canonical_match_id: laLigaMatchId,
      submitted_at: new Date("2026-08-08T11:00:00.000Z"),
    });
    const service = new PredictionHistoryQueryService(repo, "prediction-query-secret");

    const all = await service.listMyPredictions(USER_ID, {
      league_id: null,
      season_id: null,
      limit: 20,
      cursor: null,
    });
    expect(all.items.map((item) => item.league_id).sort()).toEqual(["la_liga", "premier_league"]);
    expect(all.items.find((item) => item.league_id === "premier_league")).toMatchObject({
      home_team: { team_id: HOME_TEAM_ID, name: "Arsenal FC" },
      away_team: { team_id: AWAY_TEAM_ID, name: "Chelsea FC" },
    });

    const filtered = await service.listMyPredictions(USER_ID, {
      league_id: "la_liga",
      season_id: "2026_2027",
      limit: 20,
      cursor: null,
    });
    expect(filtered.items.map((item) => item.prediction_id)).toEqual([laLigaPredictionId]);

    await expect(service.listMyPredictions(USER_ID, {
      league_id: null,
      season_id: "2026_2027",
      limit: 20,
      cursor: null,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(service.listMyPredictions(USER_ID, {
      league_id: "chinese_super_league",
      season_id: "2026_2027",
      limit: 20,
      cursor: null,
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("cursor 续页沿用绑定筛选，取消比赛的结算字段固定为 null", async () => {
    const repo = await setup();
    const laLigaMatchId = "00000000-0000-4000-8000-000000000013";
    const laLigaSecondMatchId = "00000000-0000-4000-8000-000000000014";
    const laLigaPredictionId = "00000000-0000-4000-8000-000000000023";
    const laLigaSecondPredictionId = "00000000-0000-4000-8000-000000000024";
    await repo.matches.insert({ ...makeMatch(), match_id: laLigaMatchId, canonical_match_id: laLigaMatchId, league_id: "la_liga" });
    await repo.matches.insert({
      ...makeMatch(), match_id: laLigaSecondMatchId, canonical_match_id: laLigaSecondMatchId, league_id: "la_liga",
      match_status: MatchStatus.Cancelled,
    });
    await repo.predictions.insert({
      ...makePrediction(USER_ID), prediction_id: laLigaPredictionId, match_id: laLigaMatchId,
      canonical_match_id: laLigaMatchId,
      submitted_at: new Date("2026-08-08T11:00:00.000Z"),
    });
    await repo.predictions.insert({
      ...makePrediction(USER_ID), prediction_id: laLigaSecondPredictionId,
      match_id: laLigaSecondMatchId, canonical_match_id: laLigaSecondMatchId, submitted_at: new Date("2026-08-08T10:00:00.000Z"),
    });
    const service = new PredictionHistoryQueryService(repo, "prediction-query-secret");
    const firstPage = await service.listMyPredictions(USER_ID, {
      league_id: "la_liga", season_id: "2026_2027", limit: 1, cursor: null,
    });
    expect(firstPage.has_more).toBe(true);

    const nextPage = await service.listMyPredictions(USER_ID, {
      league_id: null, season_id: null, limit: 1, cursor: firstPage.next_cursor,
    });
    expect(nextPage.items.map((item) => item.prediction_id)).toEqual([laLigaSecondPredictionId]);
    expect(nextPage.items[0]).toMatchObject({ match_score: null, wdl_hit: null, exact_hit: null });
  });

  it("[A-S2-03] 历史列表中 correcting / applied_result_version 不一致 / voided 均置空得分并透传 settlement_status", async () => {
    const repo = await setup();
    const correctingMatchId = "00000000-0000-4000-8000-000000000015";
    const voidedMatchId = "00000000-0000-4000-8000-000000000016";
    const versionMismatchMatchId = "00000000-0000-4000-8000-000000000017";
    await repo.matches.insert({
      ...makeMatch(),
      match_id: correctingMatchId,
      canonical_match_id: correctingMatchId,
      settlement_status: "correcting",
      result_version: 2,
      settled_result_version: 1,
    });
    await repo.matches.insert({
      ...makeMatch(),
      match_id: voidedMatchId,
      canonical_match_id: voidedMatchId,
      match_status: MatchStatus.Abandoned,
      settlement_status: "voided",
      regular_home_score: null,
      regular_away_score: null,
    });
    await repo.matches.insert({
      ...makeMatch(),
      match_id: versionMismatchMatchId,
      canonical_match_id: versionMismatchMatchId,
      settlement_status: "settled",
      result_version: 2,
      settled_result_version: 2,
    });
    await repo.predictions.insert({
      ...makePrediction(USER_ID),
      prediction_id: "00000000-0000-4000-8000-000000000025",
      match_id: correctingMatchId,
      canonical_match_id: correctingMatchId,
      submitted_at: new Date("2026-08-08T09:00:00.000Z"),
    });
    await repo.predictions.insert({
      ...makePrediction(USER_ID),
      prediction_id: "00000000-0000-4000-8000-000000000026",
      match_id: voidedMatchId,
      canonical_match_id: voidedMatchId,
      submitted_at: new Date("2026-08-08T08:00:00.000Z"),
    });
    await repo.predictions.insert({
      ...makePrediction(USER_ID),
      prediction_id: "00000000-0000-4000-8000-000000000027",
      match_id: versionMismatchMatchId,
      canonical_match_id: versionMismatchMatchId,
      submitted_at: new Date("2026-08-08T07:00:00.000Z"),
    });

    const service = new PredictionHistoryQueryService(repo, "prediction-query-secret");
    const page = await service.listMyPredictions(USER_ID, {
      league_id: null,
      season_id: null,
      limit: 20,
      cursor: null,
    });

    expect(page.items.find((i) => i.match_id === MATCH_ID)).toMatchObject({
      settlement_status: "settled",
      match_score: 12,
      wdl_hit: true,
      exact_hit: true,
    });
    expect(page.items.find((i) => i.match_id === correctingMatchId)).toMatchObject({
      settlement_status: "correcting",
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
    });
    expect(page.items.find((i) => i.match_id === voidedMatchId)).toMatchObject({
      match_status: "abandoned",
      settlement_status: "voided",
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
    });
    expect(page.items.find((i) => i.match_id === versionMismatchMatchId)).toMatchObject({
      settlement_status: "settled",
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
    });
  });

  it("[Slice 4.1] 当页唯一球队经 teams.findByIds 一次批量加载", async () => {
    const repo = await setup();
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
    const service = new PredictionHistoryQueryService(repoProxy, "prediction-query-secret");

    const result = await service.listMyPredictions(USER_ID, {
      league_id: "premier_league",
      season_id: null,
      limit: 10,
      cursor: null,
    });

    expect(findByIdsSpy).toHaveBeenCalledTimes(1);
    expect(findByIdsSpy).toHaveBeenCalledWith([HOME_TEAM_ID, AWAY_TEAM_ID]);
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(result.items[0]?.home_team).toEqual({ team_id: HOME_TEAM_ID, name: "Arsenal FC", name_zh: null, logo_url: null });
    expect(result.items[0]?.away_team).toEqual({ team_id: AWAY_TEAM_ID, name: "Chelsea FC", name_zh: null, logo_url: null });
  });
});
