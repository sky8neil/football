import { describe, expect, it } from "vitest";
import { buildProviderLeagueRefs, findSupportedLeagueById, seasonStartYear } from "../domain/config.js";
import { AnomalyType } from "../domain/enums.js";
import { deriveMatchStage } from "../domain/match-stage.js";
import { makeApiFixture } from "./fixture-factory.js";
import { normalizeFixture } from "./fixture-mapper.js";
import type { ApiFootballFixture } from "./types.js";

describe("fixture normalize mapper（31.3/31.4/31.5）", () => {
  it("解析 YYYY/YY 赛季标识的起始年", () => {
    expect(seasonStartYear("2026/27")).toBe(2026);
  });

  it("关键 fixture 对象缺失时返回 fail-closed 结果而不是抛运行时错误", () => {
    const result = normalizeFixture({} as ApiFootballFixture);

    expect(result.entityFailed).toBe(true);
    expect(result.fixture.providerMatchId).toBe("");
    expect(result.fixture.status).toEqual({ kind: "missing" });
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: { field: "fixture" },
      }),
    );
  });

  it("NS fixture -> scheduled + kickoff_confirmed=true", () => {
    const result = normalizeFixture(makeApiFixture({ statusShort: "NS" }));
    expect(result.entityFailed).toBe(false);
    expect(result.anomalies).toEqual([]);
    expect(result.fixture.status).toEqual({ kind: "scheduled", kickoffConfirmed: true });
    expect(result.fixture.providerMatchId).toBe("1100001");
    expect(result.fixture.homeTeamProviderId).toBe("40");
    expect(result.fixture.awayTeamProviderId).toBe("41");
    expect(result.fixture.kickoffAt?.toISOString()).toBe("2026-08-08T14:00:00.000Z");
  });

  it("TBD -> scheduled + kickoff_confirmed=false", () => {
    const result = normalizeFixture(makeApiFixture({ statusShort: "TBD" }));
    expect(result.fixture.status).toEqual({ kind: "scheduled", kickoffConfirmed: false });
  });

  it("FT + 合法 fulltime -> finished + 正式比分抽取（31.4）", () => {
    const result = normalizeFixture(
      makeApiFixture({ statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 }),
    );
    expect(result.anomalies).toEqual([]);
    expect(result.fixture.status).toEqual({ kind: "finished" });
    expect(result.fixture.fulltime).toEqual({ home: 2, away: 1 });
  });

  it("FT + fulltime 为 null -> INVALID_FINAL_SCORE blocking，不产出比分", () => {
    const result = normalizeFixture(
      makeApiFixture({ statusShort: "FT", fulltimeHome: null, fulltimeAway: null }),
    );
    expect(result.fixture.fulltime).toBeNull();
    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.InvalidFinalScore,
        blocking: true,
      }),
    );
  });

  it("FT + fulltime 非整数 / <0 / >99 -> INVALID_FINAL_SCORE blocking", () => {
    for (const bad of [
      { fulltimeHome: "2" as unknown as number, fulltimeAway: 1 },
      { fulltimeHome: -1, fulltimeAway: 1 },
      { fulltimeHome: 100, fulltimeAway: 1 },
      { fulltimeHome: 2, fulltimeAway: 2.5 },
    ] as const) {
      const result = normalizeFixture(
        makeApiFixture({ statusShort: "FT", ...bad }),
      );
      expect(result.fixture.fulltime).toBeNull();
      expect(result.entityFailed).toBe(true);
      expect(result.anomalies).toContainEqual(
        expect.objectContaining({
          type: AnomalyType.InvalidFinalScore,
          blocking: true,
        }),
      );
    }
  });

  it("BT/未知状态 -> UNEXPECTED_PROVIDER_STATUS blocking；即使带 fulltime 也不抽取", () => {
    for (const raw of ["BT", "XYZ"]) {
      const result = normalizeFixture(
        makeApiFixture({ statusShort: raw, fulltimeHome: 3, fulltimeAway: 2 }),
      );
      expect(result.fixture.status).toEqual({ kind: "unexpected", raw });
      expect(result.fixture.fulltime).toBeNull();
      expect(result.entityFailed).toBe(true);
      expect(result.anomalies).toContainEqual(
        expect.objectContaining({
          type: AnomalyType.UnexpectedProviderStatus,
          blocking: true,
        }),
      );
    }
  });

  it("缺失 status -> PROVIDER_DATA_INVALID + entityFailed", () => {
    const result = normalizeFixture(makeApiFixture({ statusShort: "" }));
    expect(result.fixture.status).toEqual({ kind: "missing" });
    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({ type: AnomalyType.ProviderDataInvalid }),
    );
  });

  it("缺失 kickoff（date 与 timestamp 均缺）-> PROVIDER_DATA_INVALID + entityFailed，不清空已存值", () => {
    const result = normalizeFixture(
      makeApiFixture({ date: "garbage-date", timestamp: Number.NaN }),
    );
    expect(result.fixture.kickoffAt).toBeNull();
    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({ type: AnomalyType.ProviderDataInvalid }),
    );
  });

  it("timestamp 与 date 偏差 > 60s -> PROVIDER_DATA_INVALID + entityFailed，不产出 kickoff", () => {
    const result = normalizeFixture(
      makeApiFixture({
        timestamp: Date.parse("2026-08-08T14:00:00Z") / 1000,
        date: "2026-08-08T14:01:05Z",
      }),
    );
    expect(result.fixture.kickoffAt).toBeNull();
    expect(result.fixture.kickoffDeltaMs).toBe(65_000);
    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        blocking: false,
      }),
    );
  });

  it("缺失球队 -> PROVIDER_DATA_INVALID + entityFailed", () => {
    const fixture = makeApiFixture({});
    (fixture.teams.home as unknown) = { id: undefined };
    const result = normalizeFixture(fixture);
    expect(result.fixture.homeTeamProviderId).toBe("");
    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({ type: AnomalyType.ProviderDataInvalid }),
    );
  });

  it("缺失联赛 id -> PROVIDER_DATA_INVALID + entityFailed", () => {
    const fixture = makeApiFixture();
    delete (fixture.league as unknown as { id?: number }).id;

    const result = normalizeFixture(fixture);

    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: { field: "league.id" },
      }),
    );
  });

  it("未知联赛 -> PROVIDER_DATA_INVALID + entityFailed", () => {
    const result = normalizeFixture(makeApiFixture({ leagueId: 40 }));

    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: expect.objectContaining({
          field: "league.id",
          actual: "40",
        }),
      }),
    );
  });

  it("SUPPORTED_LEAGUES 中的西甲当前赛季可归一化", () => {
    const result = normalizeFixture(makeApiFixture({ leagueId: 140, season: "2026" }));

    expect(result.entityFailed).toBe(false);
    expect(result.fixture.leagueProviderId).toBe("140");
    expect(result.fixture.season).toBe("2026");
  });

  it("未传 now 时 season 与静态登记值不符仍 fail-closed", () => {
    const result = normalizeFixture(makeApiFixture({ leagueId: 78, season: "2025" }));

    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: expect.objectContaining({
          field: "league.season",
          expected: "2026",
          actual: "2025",
        }),
      }),
    );
  });

  it("显式目标赛季要求起始年及提供的结束年一致", () => {
    for (const [season, accepted] of [
      ["2025", true], ["2025/26", true], ["2025_2026", true],
      ["2025/27", false], ["2026", false], ["unknown", false],
    ] as const) {
      const result = normalizeFixture(makeApiFixture({ season }), undefined, undefined, "2025_2026");
      expect(result.anomalies.some((anomaly) => anomaly.details.field === "league.season"), season).toBe(!accepted);
    }
  });

  it("按传入 now 接受当前或相邻赛季，并拒绝更远赛季", () => {
    const now = new Date("2027-07-02T00:00:00.000Z");

    for (const season of ["2027", "2026"]) {
      const result = normalizeFixture(makeApiFixture({ season }), undefined, now);
      expect(result.entityFailed).toBe(false);
      expect(result.anomalies).toEqual([]);
    }

    const rejected = normalizeFixture(makeApiFixture({ season: "2020" }), undefined, now);
    expect(rejected.entityFailed).toBe(true);
    expect(rejected.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: { field: "league.season", expected: "2027", actual: "2020" },
      }),
    );
  });

  it("在 2026 赛季接受 2026 并拒绝 2030", () => {
    const now = new Date("2026-11-15T00:00:00.000Z");
    expect(normalizeFixture(makeApiFixture({ season: "2026" }), undefined, now).entityFailed).toBe(false);
    expect(normalizeFixture(makeApiFixture({ season: "2030" }), undefined, now).entityFailed).toBe(true);
  });

  it("空赛季或无法解析的赛季标识仍 fail-closed", () => {
    const empty = normalizeFixture(makeApiFixture({ season: "" }), undefined, new Date("2027-07-02T00:00:00.000Z"));
    expect(empty.entityFailed).toBe(true);
    expect(empty.anomalies).toContainEqual(
      expect.objectContaining({ details: { field: "league.season" } }),
    );

    const unparseable = normalizeFixture(makeApiFixture({ season: "unknown" }), undefined, new Date("2027-07-02T00:00:00.000Z"));
    expect(unparseable.entityFailed).toBe(true);
    expect(unparseable.anomalies).toContainEqual(
      expect.objectContaining({
        details: { field: "league.season", expected: "2027", actual: "unknown" },
      }),
    );
  });

  it("缺失 round -> PROVIDER_DATA_INVALID + entityFailed", () => {
    const fixture = makeApiFixture();
    delete (fixture.league as unknown as { round?: string }).round;

    const result = normalizeFixture(fixture);

    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: { field: "league.round" },
      }),
    );
  });

  it("round 超过联赛 round_max -> PROVIDER_DATA_INVALID + entityFailed", () => {
    const result = normalizeFixture(
      makeApiFixture({ leagueId: 78, round: "Regular Season - 35" }),
    );

    expect(result.fixture.roundId).toBeNull();
    expect(result.entityFailed).toBe(true);
    expect(result.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: {
          field: "league.round",
          actual: "Regular Season - 35",
          round_max: 34,
        },
      }),
    );
  });

  it("champions_league 淘汰赛 round 不再套用联赛 round_max", () => {
    const leagueId = Number(findSupportedLeagueById("champions_league")!.provider_refs.bsd);

    for (const round of ["636", "27", "28", "29"]) {
      const result = normalizeFixture(
        {
          ...makeApiFixture({ leagueId, season: "2026", round }),
          provider: "bsd" as const,
        },
        undefined,
        undefined,
        "2026_2027",
      );

      expect(result.entityFailed, round).toBe(false);
      expect(result.anomalies, round).toEqual([]);
      expect(result.fixture.roundId, round).toBe(round);
    }
  });

  it("联赛轮次仍在 round_max 内正常解析，超限仍 fail-closed", () => {
    const valid = normalizeFixture(makeApiFixture({ leagueId: 39, round: "38" }));
    expect(valid.entityFailed).toBe(false);
    expect(valid.fixture.roundId).toBe("38");

    const invalid = normalizeFixture(makeApiFixture({ leagueId: 39, round: "39" }));
    expect(invalid.fixture.roundId).toBeNull();
    expect(invalid.entityFailed).toBe(true);
    expect(invalid.anomalies).toContainEqual(
      expect.objectContaining({
        type: AnomalyType.ProviderDataInvalid,
        details: {
          field: "league.round",
          actual: "39",
          round_max: 38,
        },
      }),
    );
  });

  it("ET/P -> live，不抽取正式比分", () => {
    for (const raw of ["ET", "P"]) {
      const result = normalizeFixture(
        makeApiFixture({ statusShort: raw, fulltimeHome: 3, fulltimeAway: 2 }),
      );
      expect(result.fixture.status).toEqual({ kind: "live" });
      expect(result.fixture.fulltime).toBeNull();
      expect(result.entityFailed).toBe(false);
    }
  });

  it("AET 用 90 分钟 fulltime 出赛果，extratime 记加时净增", () => {
    const result = normalizeFixture(
      makeApiFixture({
        statusShort: "AET",
        fulltimeHome: 2,
        fulltimeAway: 2,
        extratimeHome: 1,
        extratimeAway: 0,
      }),
    );
    expect(result.fixture.fulltime).toEqual({ home: 2, away: 2 });
    expect(result.fixture.extraScore).toEqual({ home: 1, away: 0 });
    expect(result.entityFailed).toBe(false);
  });

  it("PEN 用 90 分钟 fulltime 出赛果，并记录点球大战比分", () => {
    const result = normalizeFixture(
      makeApiFixture({
        statusShort: "PEN",
        fulltimeHome: 1,
        fulltimeAway: 1,
        penaltyHome: 4,
        penaltyAway: 3,
      }),
    );
    expect(result.fixture.fulltime).toEqual({ home: 1, away: 1 });
    expect(result.fixture.penaltyScore).toEqual({ home: 4, away: 3 });
    expect(result.entityFailed).toBe(false);
  });

  it("1H -> live，不抽取正式比分但提取直播比分", () => {
    const result = normalizeFixture(
      makeApiFixture({ statusShort: "1H", fulltimeHome: 1, fulltimeAway: 0 }),
    );
    expect(result.fixture.status).toEqual({ kind: "live" });
    expect(result.fixture.fulltime).toBeNull();
    expect(result.fixture.liveScore).toEqual({ home: 1, away: 0 });

    const invalid = normalizeFixture(
      makeApiFixture({ statusShort: "2H", fulltimeHome: null, fulltimeAway: null }),
    );
    expect(invalid.fixture.liveScore).toBeNull();
  });

  it("round / league / season 透传；round 缺失时 null", () => {
    const result = normalizeFixture(
      makeApiFixture({ round: "Round 5", season: "2026", leagueId: 39 }),
    );
    expect(result.fixture.round).toBe("Round 5");
    expect(result.fixture.roundId).toBe("05");
    expect(result.fixture.season).toBe("2026");
    expect(result.fixture.leagueProviderId).toBe("39");
  });

  it("5dollar 12 月延期至次年 1 月的比赛在赛季窗口外 6 个月内正常入库", () => {
    const leagueRefs = buildProviderLeagueRefs([
      { source_id: "5d", source_league_ref: "9901", league_id: "chinese_super_league" },
    ]);
    const date = "2027-01-05T12:00:00.000Z";
    const fixture = {
      ...makeApiFixture({ leagueId: 9901, season: "2026", date, timestamp: Date.parse(date) / 1000 }),
      provider: "5dollar" as const,
    };
    const result = normalizeFixture(fixture, leagueRefs, new Date("2026-12-15T00:00:00.000Z"));

    expect(result.entityFailed).toBe(false);
    expect(result.fixture.season).toBe("2026");
    expect(result.fixture.kickoffAt?.toISOString()).toBe(date);
    expect(result.anomalies).toEqual([]);
  });

  it("六项杯赛按轮次文本生成稳定 round_id，不再受 round_max=0 限制", () => {
    const cups = [
      "fa_cup",
      "efl_cup",
      "copa_del_rey",
      "coppa_italia",
      "dfb_pokal",
      "coupe_de_france",
    ] as const;
    const rounds = [
      ["01", "01", null],
      ["Group Stage - 1", "group-stage-1", "group"],
      ["Final", "final", "final"],
    ] as const;

    for (const cupId of cups) {
      const leagueId = Number(findSupportedLeagueById(cupId)!.provider_refs.bsd);
      for (const [round, roundId, stage] of rounds) {
        const result = normalizeFixture(
          {
            ...makeApiFixture({ leagueId, season: "2026", round }),
            provider: "bsd" as const,
          },
          undefined,
          undefined,
          "2026_2027",
        );

        expect(result.entityFailed, `${cupId} ${round}`).toBe(false);
        expect(result.anomalies, `${cupId} ${round}`).toEqual([]);
        expect(result.fixture.round).toBe(round);
        expect(result.fixture.roundId).toBe(roundId);
        expect(deriveMatchStage(result.fixture.round)).toBe(stage);
      }
    }
  });

  it("bsd round_stage 优先于数字轮次推导 stage，round 保留原始文本", () => {
    const fixture = {
      ...makeApiFixture({
        leagueId: Number(findSupportedLeagueById("fa_cup")!.provider_refs.bsd),
        season: "2026",
        round: "07",
      }),
      provider: "bsd" as const,
    };
    fixture.fixture.round_stage = "final";

    const result = normalizeFixture(fixture, undefined, undefined, "2026_2027");

    expect(result.entityFailed).toBe(false);
    expect(result.fixture.round).toBe("07");
    expect(result.fixture.stage).toBe("final");
  });

  it("5dollar 开球时间超出赛季窗口 6 个月缓冲时只记录非阻塞诊断", () => {
    const fixture = {
      ...makeApiFixture({
        leagueId: 4160026622,
        season: "2026",
        date: "2025-10-12T12:00:00.000Z",
        timestamp: Date.parse("2025-10-12T12:00:00.000Z") / 1000,
      }),
      provider: "5dollar" as const,
    };
    const result = normalizeFixture(fixture);
    expect(result.entityFailed).toBe(false);
    expect(result.anomalies).toContainEqual(
      {
        type: AnomalyType.ProviderDataInvalid,
        blocking: false,
        details: {
          field: "league.season.out_of_buffer",
          expected: "2026",
          actual: "2026",
          kickoff_at: "2025-10-12T12:00:00.000Z",
        },
      },
    );
  });

  it("5dollar 从 status.short/elapsed 推导直播阶段与分钟", () => {
    function fiveDollar(status: { short: string; elapsed?: number }): ApiFootballFixture {
      const fixture = makeApiFixture({ leagueId: 4160026622, season: "2026" });
      return {
        ...fixture,
        provider: "5dollar",
        fixture: {
          ...fixture.fixture,
          status,
        },
      };
    }

    const firstHalf = normalizeFixture(fiveDollar({ short: "LIVE", elapsed: 38 }));
    expect(firstHalf.fixture.livePhase).toBe("first_half");
    expect(firstHalf.fixture.displayMinute).toBe(38);

    const halftime = normalizeFixture(fiveDollar({ short: "HT" }));
    expect(halftime.fixture.livePhase).toBe("halftime");
    expect(halftime.fixture.displayMinute).toBeNull();

    const secondHalf = normalizeFixture(fiveDollar({ short: "LIVE", elapsed: 72 }));
    expect(secondHalf.fixture.livePhase).toBe("second_half");
    expect(secondHalf.fixture.displayMinute).toBe(72);

    const stoppage = normalizeFixture(fiveDollar({ short: "LIVE", elapsed: 93 }));
    expect(stoppage.fixture.livePhase).toBe("second_half_stoppage");
    expect(stoppage.fixture.displayMinute).toBe(90);
    expect(stoppage.fixture.stoppageTime).toBe(3);

    const explicit = normalizeFixture({
      ...fiveDollar({ short: "LIVE", elapsed: 38 }),
      live_phase: "second_half",
      display_minute: 66,
    });
    expect(explicit.fixture.livePhase).toBe("second_half");
    expect(explicit.fixture.displayMinute).toBe(66);

    const finished = normalizeFixture(fiveDollar({ short: "FT" }));
    expect(finished.fixture.livePhase).toBeNull();
    expect(finished.fixture.displayMinute).toBeNull();
  });
});
