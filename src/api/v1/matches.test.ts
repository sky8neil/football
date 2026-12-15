import { describe, expect, it, vi } from "vitest";
import Ajv from "ajv";
import YAML from "yaml";
import { MatchLivePhase, MatchStatus, SCHEMA_VERSION, SettlementStatus } from "../../domain/enums.js";
import { MatchQueryService } from "../../application/match-query.js";
import { InMemoryRepository } from "../../infrastructure/repositories.js";
import { getMatch, getMatches, validateMatchesQuery } from "./matches.js";
import { InMemoryRateLimiter } from "./rate-limit.js";
import { readFile } from "node:fs/promises";

const NOW = new Date("2026-08-09T12:00:00.000Z");
const FROM = "2026-08-09T00:00:00.000Z";
const TO = "2026-08-10T00:00:00.000Z";

describe("GET /v1/matches", () => {
  it("parses UTC date filters, status, limit, and cursor", () => {
    expect(validateMatchesQuery({
      from: FROM,
      to: TO,
      status: "scheduled",
      league_id: "la_liga",
      limit: "2",
      cursor: "opaque",
    })).toEqual({
      from: new Date(FROM),
      to: new Date(TO),
      status: "scheduled",
      league_id: "la_liga",
      limit: 2,
      cursor: "opaque",
    });
    expect(validateMatchesQuery({})).toEqual({
      from: null,
      to: null,
      status: null,
      league_id: null,
      limit: 20,
      cursor: null,
    });
  });

  it("rejects non-UTC dates, invalid status/range values, and unknown parameters", () => {
    for (const query of [
      { from: "2026-08-09" },
      { from: "2026-08-09T00:00:00+08:00" },
      { from: "2026-02-30T00:00:00.000Z" },
      { to: "2026-04-31T23:59:59.000Z" },
      { to: "not-a-date" },
      { status: "pending" },
      { limit: "0" },
      { limit: "101" },
      { extra: "x" },
      { league_id: "eredivisie" },
    ]) {
      expect(() => validateMatchesQuery(query)).toThrowError(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
    }
  });

  it("returns a paginated success envelope", async () => {
    const response = await getMatches(new MatchQueryService(new InMemoryRepository(), "secret"), {
      public_source: "gateway-source-1",
      query: { from: FROM, to: TO, limit: "2" },
      server_now: NOW,
      authenticated_user_id: null,
      request_id: "request-matches-1",
    });

    expect(response).toEqual({
      status: 200,
      body: {
        data: { items: [], page: { next_cursor: null, has_more: false } },
        request_id: "request-matches-1",
      },
    });
  });

  it("按网关来源限制公开比赛列表每分钟 120 次", async () => {
    const list = vi.fn(async () => ({
      items: [],
      next_cursor: null,
      has_more: false,
    }));
    const rateLimiter = new InMemoryRateLimiter();
    const input = {
      public_source: "gateway-source-1",
      rate_limiter: rateLimiter,
      query: {},
      server_now: NOW,
      request_id: "request-matches-rate-limit",
    };

    for (let attempt = 0; attempt < 120; attempt += 1) {
      await expect(getMatches({ list }, input)).resolves.toBeDefined();
    }

    await expect(getMatches({ list }, input)).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    expect(list).toHaveBeenCalledTimes(120);
  });

  it("缺少可信公开来源标识时 Fail Closed 且不查询比赛", async () => {
    const list = vi.fn(async () => ({
      items: [],
      next_cursor: null,
      has_more: false,
    }));

    await expect(getMatches({
      list,
    }, {
      query: {},
      server_now: NOW,
      request_id: "request-matches-missing-source",
    } as never)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(list).not.toHaveBeenCalled();
  });

  it("documents the list endpoint and item contract", async () => {
    const specification = await readFile(new URL("./openapi.yaml", import.meta.url), "utf8");
    expect(specification).toMatch(/\/matches:\s*\n\s+get:/);
    expect(specification).toMatch(/MatchListItem:/);
    expect(specification).toMatch(/can_predict_reason/);
    expect(specification).toMatch(
      /    MatchListItem:[\s\S]*?required: \[match_id, league_id, season_id, round_id, home_team, away_team, kickoff_at, prediction_deadline_at, prediction_closed_at, match_status, regular_home_score, regular_away_score, can_predict, can_predict_reason, settlement_status, my_prediction, is_prediction_closed, last_valid_observed_at, freshness, freshness_thresholds_s, freshness_since, server_now\]/,
    );
    expect(specification).toMatch(
      /    MatchListItem:[\s\S]*?settlement_status:[\s\S]*?enum: \[not_ready, waiting, settling, settled, correcting, voided\]/,
    );
    expect(specification).toMatch(
      /    MatchListItem:[\s\S]*?my_prediction:[\s\S]*?\$ref: '#\/components\/schemas\/MyMatchPrediction'/,
    );
    expect(specification).toMatch(/    MatchListItem:[\s\S]*?is_prediction_closed:\n          type: boolean/);
    expect(specification).toMatch(
      /  \/matches:\n    get:[\s\S]*?'429':[\s\S]*?RateLimited/,
    );
  });

  it("returns the match detail success envelope and documents the detail endpoint", async () => {
    const detail = {
      match_id: "00000000-0000-4000-8000-000000000010",
      my_prediction: null,
    };
    const get = vi.fn(async () => detail);

    const response = await getMatch({ get } as never, {
      match_id: detail.match_id,
      authenticated_user_id: null,
      public_source: "gateway-source-detail-1",
      server_now: NOW,
      request_id: "request-match-detail-1",
    } as never);

    expect(response).toEqual({
      status: 200,
      body: {
        data: detail,
        request_id: "request-match-detail-1",
      },
    });
    expect(get).toHaveBeenCalledWith(detail.match_id, null, NOW);

    const specification = await readFile(new URL("./openapi.yaml", import.meta.url), "utf8");
    expect(specification).toMatch(/\/matches\/\{match_id\}:\s*\n\s+get:/);
    expect(specification).toMatch(/MatchDetailData:/);
    expect(specification).toMatch(
      /    MatchDetailData:[\s\S]*?required: \[match_id, league_id, season_id, round_id, home_team, away_team, kickoff_at, prediction_deadline_at, prediction_closed_at, match_status, regular_home_score, regular_away_score, can_predict, can_predict_reason, settlement_status, my_prediction, is_prediction_closed, last_valid_observed_at, freshness, freshness_thresholds_s, freshness_since, server_now\]/,
    );
    expect(specification).toMatch(
      /    MatchDetailData:[\s\S]*?is_prediction_closed:\n          type: boolean/,
    );
    expect(specification).toMatch(
      /  \/matches\/\{match_id\}:\n    get:[\s\S]*?'429':[\s\S]*?RateLimited/,
    );
  });

  it("按网关来源限制公开比赛详情每分钟 120 次", async () => {
    const detail = {
      match_id: "00000000-0000-4000-8000-000000000010",
      my_prediction: null,
    };
    const get = vi.fn(async () => detail);
    const rateLimiter = new InMemoryRateLimiter();
    const input = {
      match_id: detail.match_id,
      authenticated_user_id: null,
      public_source: "gateway-source-detail-1",
      rate_limiter: rateLimiter,
      server_now: NOW,
      request_id: "request-match-detail-rate-limit",
    };

    for (let attempt = 0; attempt < 120; attempt += 1) {
      await expect(getMatch({ get } as never, input as never)).resolves.toBeDefined();
    }

    await expect(getMatch({ get } as never, input as never)).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    expect(get).toHaveBeenCalledTimes(120);
  });

  it("按 OpenAPI 校验列表与详情响应中的杯赛、细分阶段及加时点球字段 (CR-V03-16)", async () => {
    const repo = new InMemoryRepository();
    const homeTeamId = "00000000-0000-4000-8000-000000000101";
    const awayTeamId = "00000000-0000-4000-8000-000000000102";
    const matchId = "00000000-0000-4000-8000-000000000201";
    await repo.teams.insert({
      schema_version: SCHEMA_VERSION,
      team_id: homeTeamId,
      league_id: "premier_league",
      name: "Arsenal",
      name_zh: "阿森纳",
      short_name: "ARS",
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teams.insert({
      schema_version: SCHEMA_VERSION,
      team_id: awayTeamId,
      league_id: "premier_league",
      name: "Chelsea",
      name_zh: "切尔西",
      short_name: "CHE",
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    });
    const kickoff = new Date("2026-08-09T10:00:00.000Z");
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: matchId,
      canonical_match_id: matchId,
      superseded_by: null,
      league_id: "fa_cup",
      season_id: "2026_2027",
      round_id: "final",
      home_team_id: homeTeamId,
      away_team_id: awayTeamId,
      kickoff_at: kickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date(kickoff.getTime() - 600_000),
      prediction_closed_at: new Date(kickoff.getTime() - 600_000),
      period_anchor_at: kickoff,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      regular_home_score: 1,
      regular_away_score: 1,
      extra_home_score: 1,
      extra_away_score: 1,
      penalty_home_score: 4,
      penalty_away_score: 3,
      live_phase: MatchLivePhase.PenFt,
      display_minute: 120,
      stoppage_time: null,
      result_version: 1,
      settled_result_version: 1,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: NOW,
      settled_at: NOW,
      created_at: kickoff,
      updated_at: NOW,
    });

    const service = new MatchQueryService(repo, "secret");
    const listRes = await getMatches(service, {
      public_source: "gateway-openapi-check",
      query: { from: FROM, to: TO, league_id: "fa_cup" },
      server_now: NOW,
      authenticated_user_id: null,
      request_id: "req-openapi-matches-list",
    });
    const detailRes = await getMatch(service, {
      public_source: "gateway-openapi-check",
      match_id: matchId,
      server_now: NOW,
      authenticated_user_id: null,
      request_id: "req-openapi-matches-detail",
    });

    const spec = YAML.parse(await readFile(new URL("./openapi.yaml", import.meta.url), "utf8")) as {
      components: { schemas: Record<string, unknown> };
    };
    const ajv = new Ajv({ nullable: false, allErrors: true });
    ajv.addSchema({ $id: "https://football.local/openapi.json", components: spec.components });
    const validateList = ajv.compile({ $ref: "https://football.local/openapi.json#/components/schemas/MatchesEnvelope" });
    const validateDetail = ajv.compile({ $ref: "https://football.local/openapi.json#/components/schemas/MatchDetailEnvelope" });

    expect(validateList(listRes.body), JSON.stringify(validateList.errors)).toBe(true);
    expect(validateDetail(detailRes.body), JSON.stringify(validateDetail.errors)).toBe(true);
    expect(listRes.body.data.items[0]).toMatchObject({
      competition_name: "足总杯",
      is_cup: true,
      live_phase: "pen_ft",
      extra_home_score: 1,
      penalty_home_score: 4,
    });
  });
});
