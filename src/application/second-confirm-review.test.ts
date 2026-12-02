import { describe, expect, it } from "vitest";
import { InMemoryRepository, type AppRepository } from "../infrastructure/repositories.js";
import {
  evaluateSecondConfirmMismatch,
  recordSecondConfirmMismatch,
} from "./second-confirm-review.js";

const NOW = new Date("2026-08-09T03:00:00.000Z");

function input(overrides: {
  primary?: unknown;
  secondary?: unknown;
} = {}) {
  return {
    now: NOW,
    match_id: "match-1",
    league_id: "premier_league",
    season_id: "2026_2027",
    primary:
      overrides.primary === undefined
        ? {
            provider: "provider_a",
            regular_home_score: 2,
            regular_away_score: 1,
            match_status: "finished",
            raw: { source: "primary" },
          }
        : (overrides.primary as never),
    secondary:
      overrides.secondary === undefined
        ? {
            provider: "provider_b",
            regular_home_score: 2,
            regular_away_score: 1,
            match_status: "finished",
            raw: { source: "secondary" },
          }
        : (overrides.secondary as never),
  };
}

describe("evaluateSecondConfirmMismatch", () => {
  it("比分相同时不记录", () => {
    expect(evaluateSecondConfirmMismatch(input())).toEqual({ action: "none" });
  });

  it("主队比分不同时记录复核", () => {
    const result = evaluateSecondConfirmMismatch(
      input({
        secondary: {
          provider: "provider_b",
          regular_home_score: 3,
          regular_away_score: 1,
          match_status: "finished",
          raw: { source: "secondary" },
        },
      }),
    );

    expect(result).toEqual({
      action: "record",
      review: {
        kind: "second_confirm_mismatch",
        match_id: "match-1",
        league_id: "premier_league",
        season_id: "2026_2027",
        frozen_score: {
          home: 2,
          away: 1,
          frozen_at: NOW,
          provider: "provider_a",
        },
        observed_score: {
          home: 3,
          away: 1,
          status: "finished",
          observed_at: NOW,
          provider: "provider_b",
        },
        raw_payloads: {
          primary: { source: "primary" },
          secondary: { source: "secondary" },
        },
        status: "open",
        resolved_by: null,
        resolved_at: null,
        resolution: null,
        created_at: NOW,
      },
    });
  });

  it("客队比分不同时记录复核", () => {
    const result = evaluateSecondConfirmMismatch(
      input({
        secondary: {
          provider: "provider_b",
          regular_home_score: 2,
          regular_away_score: 2,
          match_status: "finished",
          raw: { source: "secondary" },
        },
      }),
    );

    expect(result).toMatchObject({
      action: "record",
      review: {
        kind: "second_confirm_mismatch",
        frozen_score: { home: 2, away: 1 },
        observed_score: { home: 2, away: 2 },
      },
    });
  });

  it("secondary 缺失时不记录", () => {
    expect(
      evaluateSecondConfirmMismatch(input({ secondary: null })),
    ).toEqual({ action: "none" });
  });

  it("任一侧比分不是有限数字时不记录", () => {
    expect(
      evaluateSecondConfirmMismatch(
        input({
          secondary: {
            provider: "provider_b",
            regular_home_score: Number.NaN,
            regular_away_score: 1,
            match_status: "finished",
          },
        }),
      ),
    ).toEqual({ action: "none" });
    expect(
      evaluateSecondConfirmMismatch(
        input({
          primary: {
            provider: "provider_a",
            regular_home_score: 2,
            regular_away_score: null,
            match_status: "finished",
          },
        }),
      ),
    ).toEqual({ action: "none" });
  });
});

describe("recordSecondConfirmMismatch", () => {
  it("比分相同时不写库", async () => {
    const repo = new InMemoryRepository();

    const result = await recordSecondConfirmMismatch(
      repo,
      input(),
      "review-same",
    );

    expect(result).toEqual({ action: "none" });
    expect(await repo.resultReviews.findById("review-same")).toBeNull();
  });

  it("比分不同时插入一条 open 记录且可按 review_id 读回", async () => {
    const repo = new InMemoryRepository();

    const result = await recordSecondConfirmMismatch(
      repo,
      input({
        secondary: {
          provider: "provider_b",
          regular_home_score: 3,
          regular_away_score: 1,
          match_status: "finished",
          raw: { source: "secondary" },
        },
      }),
      "review-different",
    );

    expect(result).toMatchObject({ action: "record" });
    expect(await repo.resultReviews.findById("review-different")).toEqual({
      schema_version: 1,
      review_id: "review-different",
      kind: "second_confirm_mismatch",
      match_id: "match-1",
      league_id: "premier_league",
      season_id: "2026_2027",
      frozen_score: {
        home: 2,
        away: 1,
        frozen_at: NOW,
        provider: "provider_a",
      },
      observed_score: {
        home: 3,
        away: 1,
        status: "finished",
        observed_at: NOW,
        provider: "provider_b",
      },
      raw_payloads: {
        primary: { source: "primary" },
        secondary: { source: "secondary" },
      },
      status: "open",
      resolved_by: null,
      resolved_at: null,
      resolution: null,
      created_at: NOW,
    });
  });

  it("resultReviews 未配置时抛错", async () => {
    const repo = Object.create(new InMemoryRepository()) as AppRepository;
    Object.defineProperty(repo, "resultReviews", { value: undefined });

    await expect(
      recordSecondConfirmMismatch(
        repo,
        input({
          secondary: {
            provider: "provider_b",
            regular_home_score: 3,
            regular_away_score: 1,
            match_status: "finished",
          },
        }),
        "review-missing-port",
      ),
    ).rejects.toThrow("result_reviews repository port 未配置");
  });
});
