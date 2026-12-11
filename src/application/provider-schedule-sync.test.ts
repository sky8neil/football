import { describe, expect, it, vi } from "vitest";
import { AnomalyType, MatchStatus, Provider, SettlementStatus } from "../domain/enums.js";
import { MVP_SEASON } from "../domain/config.js";
import { newUuid, deterministicUuid } from "../domain/ids.js";
import { MatchStage } from "../domain/match-stage.js";
import type { Team, TeamProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import { resolveEffectiveMatch } from "./match-identity.js";
import {
  isStaleNonTerminalFixture,
  ProviderScheduleSyncService,
  STALE_NON_TERMINAL_FIXTURE_GRACE_MS,
} from "./provider-schedule-sync.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";

const NOW = new Date("2026-08-10T12:00:00.000Z");

function makeTeam(teamId: string): Team {
  return {
    schema_version: 1,
    team_id: teamId,
    league_id: "premier_league",
    name: `Team ${teamId}`,
    short_name: null,
    primary_color: null,
    secondary_color: null,
    status: "active",
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeTeamMapping(
  teamId: string,
  providerTeamId: string,
  provider: Provider = Provider.ApiFootball,
): TeamProviderMapping {
  return {
    schema_version: 1,
    team_id: teamId,
    provider,
    provider_team_id: providerTeamId,
    created_at: NOW,
    updated_at: NOW,
  };
}

async function seedTeams(repo: InMemoryRepository): Promise<{
  homeTeamId: string;
  awayTeamId: string;
}> {
  const homeTeamId = newUuid();
  const awayTeamId = newUuid();
  await repo.teams.insert(makeTeam(homeTeamId));
  await repo.teams.insert(makeTeam(awayTeamId));
  await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "40"));
  await repo.teamProviderMappings.insert(makeTeamMapping(awayTeamId, "41"));
  return { homeTeamId, awayTeamId };
}

describe("Provider schedule discovery", () => {
  it("跨年补赛发现时归入目标赛季且不写入参赛名单", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = makeApiFixture({ fixtureId: 1190001, statusShort: "NS", date: "2027-01-10T12:00:00.000Z", timestamp: Date.parse("2027-01-10T12:00:00.000Z") / 1000 });
    raw.league.season = 2025;
    const fixture = normalizeFixture(raw).fixture;
    const result = await new ProviderScheduleSyncService(repo).discover(fixture, {}, new Date("2027-01-02T00:00:00Z"), "2025_2026");
    expect((await repo.matches.findById(result.match_id!))?.season_id).toBe("2025_2026");
    expect(await repo.seasonTeams.findByLeagueSeason("premier_league", "2025_2026")).toEqual([]);
  });
  it("显式目标季与来源赛季不符时记录 league.season 诊断", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = makeApiFixture({
      fixtureId: 1190002,
      statusShort: "NS",
      date: "2027-01-10T12:00:00.000Z",
      timestamp: Date.parse("2027-01-10T12:00:00.000Z") / 1000,
    });
    const result = await new ProviderFixtureSyncService(repo).applyFixture(raw, {}, new Date("2027-01-02T00:00:00Z"), "2025_2026");
    expect(result.kind).toBe("failed");
    expect(await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190002")).toBeNull();
    expect(normalizeFixture(raw, undefined, new Date("2027-01-02T00:00:00Z"), "2025_2026").anomalies).toEqual(expect.arrayContaining([expect.objectContaining({ details: expect.objectContaining({ field: "league.season" }) })]));
  });
  it("来源未返回赛季时发现记录使用显式目标季", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = makeApiFixture({
      fixtureId: 1190003,
      statusShort: "NS",
      date: "2027-01-10T12:00:00.000Z",
      timestamp: Date.parse("2027-01-10T12:00:00.000Z") / 1000,
    });
    delete (raw.league as { season?: unknown }).season;
    const result = await new ProviderFixtureSyncService(repo).applyFixture(raw, {}, new Date("2027-01-02T00:00:00Z"), "2025_2026");
    expect(result.kind).toBe("applied");
    if (result.match_id) expect((await repo.matches.findById(result.match_id!))?.season_id).toBe("2025_2026");
  });
  it.each([MatchStatus.Scheduled, MatchStatus.Postponed])("新来源 ID 归并非终态候选 %s 并保留历史字段", async (status) => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const service = new ProviderFixtureSyncService(repo);
    const first = makeApiFixture({ fixtureId: 1190100, statusShort: "NS" });
    await service.applyFixture(first, {}, NOW);
    const mapping = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190100"))!;
    const original = (await repo.matches.findById(mapping.match_id))!;
    const candidate = { ...original, match_status: status };
    await repo.matches.update(candidate);
    const nextNow = new Date(NOW.getTime() + 1000);
    const next = makeApiFixture({ fixtureId: 1190101, statusShort: "NS" });
    const result = await service.applyFixture(next, {}, nextNow);
    expect(result.kind).toBe("applied");
    const nextMapping = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190101"))!;
    const effective = (await repo.matches.findById(nextMapping.match_id))!;
    expect(effective.canonical_match_id).toBe(candidate.canonical_match_id);
    expect(effective.superseded_by).toBeNull();
    expect(await repo.matches.findById(candidate.match_id)).toEqual({ ...candidate, superseded_by: effective.match_id, next_poll_at: null, updated_at: nextNow });
    expect(await repo.matches.findBySeason(candidate.season_id)).toHaveLength(2);
    expect(await repo.matches.findDueByNextPollAt(new Date(effective.kickoff_at.getTime()))).toEqual([effective]);
  });

  it.each([
    { status: MatchStatus.Finished, extra: false, reason: "terminal_candidate", id: 1190200 },
    { status: MatchStatus.Cancelled, extra: false, reason: "terminal_candidate", id: 1190210 },
    { status: MatchStatus.Abandoned, extra: false, reason: "terminal_candidate", id: 1190220 },
    { status: MatchStatus.Scheduled, extra: true, reason: "ambiguous_candidates", id: 1190300 },
  ])("$reason 保持独立身份并告警", async ({ status, extra, reason, id }) => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const service = new ProviderFixtureSyncService(repo);
    await service.applyFixture(makeApiFixture({ fixtureId: id, statusShort: "NS" }), {}, NOW);
    const mapping = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, String(id)))!;
    const candidate = (await repo.matches.findById(mapping.match_id))!;
    await repo.matches.update({ ...candidate, match_status: status });
    if (extra) {
      const matchId = newUuid();
      await repo.matches.insert({ ...candidate, match_id: matchId, canonical_match_id: matchId });
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await (extra ? new ProviderFixtureSyncService(repo) : service).applyFixture(makeApiFixture({ fixtureId: id + 1, statusShort: "NS" }), {}, NOW);
      const nextMapping = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, String(id + 1)))!;
      const next = (await repo.matches.findById(nextMapping.match_id))!;
      expect(next.canonical_match_id).toBe(next.match_id);
      expect((await repo.matches.findById(candidate.match_id))!.superseded_by).toBeNull();
      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual(expect.objectContaining({ event: "match_identity_needs_review", reason, provider_match_id: String(id + 1), candidate_match_ids: expect.arrayContaining([candidate.match_id]) }));
    } finally { warn.mockRestore(); }
  });

  it("同一来源 ID 的身份诊断只告警一次", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let index = 0; index < 2; index += 1) {
        const repo = new InMemoryRepository();
        await seedTeams(repo);
        const service = new ProviderFixtureSyncService(repo);
        await service.applyFixture(makeApiFixture({ fixtureId: 1190500, statusShort: "NS" }), {}, NOW);
        const mapping = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190500"))!;
        const candidate = (await repo.matches.findById(mapping.match_id))!;
        await repo.matches.update({ ...candidate, match_status: MatchStatus.Finished });
        await service.applyFixture(makeApiFixture({ fixtureId: 1190501, statusShort: "NS" }), {}, NOW);
      }
      expect(warn.mock.calls.filter(([line]) => (JSON.parse(line as string) as { event?: string }).event === "match_identity_needs_review")).toHaveLength(1);
    } finally { warn.mockRestore(); }
  });

  it("连续改期重定向所有入向指针并保留历史记录", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const service = new ProviderFixtureSyncService(repo);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190600, statusShort: "NS" }), {}, NOW);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190601, statusShort: "NS" }), {}, NOW);
    const firstId = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190600"))!.match_id;
    const secondId = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190601"))!.match_id;
    const firstBefore = (await repo.matches.findById(firstId))!;
    const secondBefore = (await repo.matches.findById(secondId))!;
    const nextNow = new Date(NOW.getTime() + 1000);
    await expect(service.applyFixture(makeApiFixture({ fixtureId: 1190602, statusShort: "NS" }), {}, nextNow)).resolves.toMatchObject({ kind: "applied" });
    const thirdId = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190602"))!.match_id;
    const third = (await repo.matches.findById(thirdId))!;
    expect(await repo.matches.findById(firstId)).toEqual({ ...firstBefore, superseded_by: thirdId, next_poll_at: null, updated_at: nextNow });
    expect(await repo.matches.findById(secondId)).toEqual({ ...secondBefore, superseded_by: thirdId, next_poll_at: null, updated_at: nextNow });
    expect(third).toMatchObject({ canonical_match_id: firstBefore.canonical_match_id, superseded_by: null });
    expect(secondBefore.canonical_match_id).toBe(firstBefore.canonical_match_id);
    expect(await resolveEffectiveMatch(repo, firstId)).toEqual(third);
    expect(await repo.matches.findBySeason(MVP_SEASON.season_id)).toHaveLength(3);
  });

  it("同赛季复用候选查询，归并后失效缓存", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const thirdTeamId = newUuid();
    await repo.teams.insert(makeTeam(thirdTeamId));
    await repo.teamProviderMappings.insert(makeTeamMapping(thirdTeamId, "42"));
    const findByLeagueSeason = vi.fn();
    const withTransaction = repo.withTransaction.bind(repo);
    vi.spyOn(repo, "withTransaction").mockImplementation((work) => withTransaction(async (tx) => {
      const matches = tx.matches;
      Object.defineProperty(tx, "matches", { value: { ...matches, findByLeagueSeason: async (leagueId: string, seasonId: string) => {
        findByLeagueSeason(leagueId, seasonId);
        return matches.findByLeagueSeason(leagueId, seasonId);
      } } });
      return work(tx);
    }));
    const service = new ProviderFixtureSyncService(repo);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190700 }), {}, NOW);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190701, homeTeamId: 41, awayTeamId: 40 }), {}, NOW);
    expect(findByLeagueSeason).toHaveBeenCalledTimes(1);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190702 }), {}, NOW);
    expect(findByLeagueSeason).toHaveBeenCalledTimes(2);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190703, homeTeamId: 41, awayTeamId: 42 }), {}, NOW);
    expect(findByLeagueSeason).toHaveBeenCalledTimes(3);
  });

  it.each(["league_id", "season_id", "home_team_id", "away_team_id"] as const)("候选的 %s 不同时不归并", async (field) => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const service = new ProviderFixtureSyncService(repo);
    await service.applyFixture(makeApiFixture({ fixtureId: 1190400, statusShort: "NS" }), {}, NOW);
    const mapping = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190400"))!;
    const candidate = (await repo.matches.findById(mapping.match_id))!;
    const isolatedRepo = new InMemoryRepository();
    await isolatedRepo.teams.insert(makeTeam(candidate.home_team_id));
    await isolatedRepo.teams.insert(makeTeam(candidate.away_team_id));
    await isolatedRepo.teamProviderMappings.insert(makeTeamMapping(candidate.home_team_id, "40"));
    await isolatedRepo.teamProviderMappings.insert(makeTeamMapping(candidate.away_team_id, "41"));
    await isolatedRepo.matches.insert({ ...candidate, [field]: field.endsWith("team_id") ? newUuid() : "different" });
    await new ProviderFixtureSyncService(isolatedRepo).applyFixture(makeApiFixture({ fixtureId: 1190401, statusShort: "NS" }), {}, NOW);
    const nextMapping = (await isolatedRepo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1190401"))!;
    const next = (await isolatedRepo.matches.findById(nextMapping.match_id))!;
    expect(next.canonical_match_id).toBe(next.match_id);
    expect((await isolatedRepo.matches.findById(candidate.match_id))!.superseded_by).toBeNull();
  });
  it("首次发现合法 scheduled fixture 时创建 match、mapping 和 discovered snapshot", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo);
    const fixture = makeApiFixture({
      fixtureId: 1100100,
      statusShort: "NS",
      date: "2026-08-11T12:00:00.000Z",
      timestamp: Date.parse("2026-08-11T12:00:00.000Z") / 1000,
      round: "Regular Season - 1",
    });

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture },
      NOW,
    );

    expect(outcome).toMatchObject({
      kind: "applied",
      match_status: MatchStatus.Scheduled,
    });
    const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "1100100",
    );
    expect(mapping).not.toBeNull();

    const match = await repo.matches.findById(mapping!.match_id);
    expect(match).toMatchObject({
      league_id: MVP_SEASON.league_id,
      season_id: MVP_SEASON.season_id,
      round_id: "01",
      home_team_id: teams.homeTeamId,
      away_team_id: teams.awayTeamId,
      kickoff_at: new Date("2026-08-11T12:00:00.000Z"),
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-11T11:50:00.000Z"),
      prediction_closed_at: null,
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      result_version: 0,
      settled_result_version: 0,
      regular_home_score: null,
      regular_away_score: null,
      result_source: null,
    });
    await expect(repo.providerSnapshots.findByEntity("match", mapping!.match_id)).resolves.toEqual([
      expect.objectContaining({
        provider_entity_id: "1100100",
        event_type: "discovered",
        payload: { fixture },
      }),
      expect.objectContaining({
        provider_entity_id: "1100100",
        event_type: "status_changed",
        payload: { sync: "success" },
      }),
    ]);
  });

  it("round 无法解析时记录实体级 PROVIDER_DATA_INVALID 且不创建比赛事实", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture: ApiFootballFixture = makeApiFixture({
      fixtureId: 1100101,
      statusShort: "NS",
      round: "Playoff",
    });

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(fixture, { fixture }, NOW),
    ).resolves.toMatchObject({
      kind: "failed",
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });
    await expect(
      repo.matchProviderMappings.findByProviderAndExternalId(
        Provider.ApiFootball,
        "1100101",
      ),
    ).resolves.toBeNull();
    await expect(repo.matches.findBySeason(MVP_SEASON.season_id)).resolves.toEqual([]);
  });

  it("德甲 round 34 可入库，round 35 作为实体级 PROVIDER_DATA_INVALID 失败", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const round34 = makeApiFixture({
      fixtureId: 1100200,
      statusShort: "NS",
      leagueId: 78,
      round: "Regular Season - 34",
    });
    const round35 = makeApiFixture({
      fixtureId: 1100201,
      statusShort: "NS",
      leagueId: 78,
      round: "Regular Season - 35",
    });

    const applied = await new ProviderFixtureSyncService(repo).applyFixture(
      round34,
      { fixture: round34 },
      NOW,
    );
    expect(applied).toMatchObject({ kind: "applied" });
    const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "1100200",
    );
    await expect(repo.matches.findById(mapping!.match_id)).resolves.toMatchObject({
      league_id: "bundesliga",
      season_id: "2026_2027",
      round_id: "34",
    });

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(round35, { fixture: round35 }, NOW),
    ).resolves.toMatchObject({
      kind: "failed",
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });
    await expect(
      repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1100201"),
    ).resolves.toBeNull();
  });

  it("中超 match.season_id 为自然年 2026", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture = makeApiFixture({
      fixtureId: 1100300,
      statusShort: "NS",
      leagueId: 169,
      round: "Regular Season - 1",
    });

    await new ProviderFixtureSyncService(repo).applyFixture(fixture, { fixture }, NOW);
    const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "1100300",
    );
    await expect(repo.matches.findById(mapping!.match_id)).resolves.toMatchObject({
      league_id: "chinese_super_league",
      season_id: "2026",
      round_id: "01",
    });
  });

  it("缺少 Provider 球队 mapping 时单场跳过、写 team_mapping_missing 且不创建比赛事实", async () => {
    const repo = new InMemoryRepository();
    const homeTeamId = newUuid();
    await repo.teams.insert(makeTeam(homeTeamId));
    await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "40"));
    const fixture = makeApiFixture({ fixtureId: 1100102, statusShort: "NS" });

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(fixture, { fixture }, NOW);
    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "team_mapping_missing",
      provider_match_id: "1100102",
    });
    await expect(repo.matches.findBySeason(MVP_SEASON.season_id)).resolves.toEqual([]);
    await expect(
      repo.matchProviderMappings.findByProviderAndExternalId(
        Provider.ApiFootball,
        "1100102",
      ),
    ).resolves.toBeNull();

    const anomalyKey = `${deterministicUuid(
      `team_mapping_missing:${Provider.ApiFootball}:41`,
    )}:${AnomalyType.ProviderDataInvalid}`;
    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      blocking: false,
      details: expect.objectContaining({
        entity_type: "team",
        reason: "team_mapping_missing",
        provider_team_id: "41",
        side: "away",
        provider_match_id: "1100102",
      }),
    });
  });

  it("缺少球队 mapping 的 live fixture 同样单场跳过而不抛错", async () => {
    const repo = new InMemoryRepository();
    const homeTeamId = newUuid();
    await repo.teams.insert(makeTeam(homeTeamId));
    await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "40"));
    const fixture = makeApiFixture({ fixtureId: 1100104, statusShort: "1H" });

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(fixture, { fixture }, NOW);
    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "team_mapping_missing",
    });
    await expect(repo.matches.findBySeason(MVP_SEASON.season_id)).resolves.toEqual([]);
  });

  it("球队 mapping 指向失活队时单场跳过并写 inactive_team_mapped", async () => {
    const repo = new InMemoryRepository();
    const homeTeamId = newUuid();
    const awayTeamId = newUuid();
    await repo.teams.insert({ ...makeTeam(homeTeamId), status: "inactive" });
    await repo.teams.insert(makeTeam(awayTeamId));
    await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "40"));
    await repo.teamProviderMappings.insert(makeTeamMapping(awayTeamId, "41"));
    const fixture = makeApiFixture({ fixtureId: 1100103, statusShort: "NS" });

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(fixture, { fixture }, NOW);
    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "inactive_team_mapped",
    });
    const anomalyKey = `${deterministicUuid(
      `team_identity_review:${Provider.ApiFootball}:40`,
    )}:${AnomalyType.ProviderDataInvalid}`;
    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      blocking: false,
      details: expect.objectContaining({
        entity_type: "team",
        reason: "inactive_team_mapped",
        team_id: homeTeamId,
        side: "home",
      }),
    });
  });

  it("改期归并强制继承已关闭 prediction_closed_at，拒绝合并 Live/已开赛，并校验 round_id (A-S3-03)", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const service = new ProviderFixtureSyncService(repo);
    // 1. 已有比赛关盘（prediction_closed_at !== null）后换外部 ID 延至未来新时间 -> 必须继承关闭态与截止时间，禁止重开预测
    const futureInitialKickoff = new Date(NOW.getTime() + 60 * 60_000);
    const closedAt = new Date(NOW.getTime() - 60_000);
    const oldDeadline = new Date(futureInitialKickoff.getTime() - 10 * 60_000);
    await service.applyFixture(makeApiFixture({
      fixtureId: 1191001,
      statusShort: "NS",
      date: futureInitialKickoff.toISOString(),
      timestamp: futureInitialKickoff.getTime() / 1000,
    }), {}, new Date(NOW.getTime() - 120 * 60_000));
    const oldMap = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1191001"))!;
    const oldMatch = (await repo.matches.findById(oldMap.match_id))!;
    await repo.matches.update({ ...oldMatch, match_status: MatchStatus.Postponed, prediction_deadline_at: oldDeadline, prediction_closed_at: closedAt });

    const futureKickoff = new Date(NOW.getTime() + 5 * 24 * 60 * 60_000);
    await service.applyFixture(makeApiFixture({
      fixtureId: 1191002,
      statusShort: "NS",
      date: futureKickoff.toISOString(),
      timestamp: futureKickoff.getTime() / 1000,
    }), {}, NOW);
    const newMap = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1191002"))!;
    const mergedNew = (await repo.matches.findById(newMap.match_id))!;
    expect(mergedNew.canonical_match_id).toBe(oldMatch.canonical_match_id);
    expect(mergedNew.prediction_closed_at).toEqual(closedAt);
    expect(mergedNew.prediction_deadline_at).toEqual(oldDeadline);

    // 2. Live / period_anchor_at != null 拒绝自动归并
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await service.applyFixture(makeApiFixture({ fixtureId: 1191010, statusShort: "NS", round: "Regular Season - 2" }), {}, NOW);
      const liveMap = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1191010"))!;
      const liveMatch = (await repo.matches.findById(liveMap.match_id))!;
      await repo.matches.update({ ...liveMatch, match_status: MatchStatus.Live, period_anchor_at: NOW });
      await service.applyFixture(makeApiFixture({ fixtureId: 1191011, statusShort: "NS", round: "Regular Season - 2" }), {}, NOW);
      const afterLive = (await repo.matches.findById((await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1191011"))!.match_id))!;
      expect(afterLive.canonical_match_id).toBe(afterLive.match_id);
      expect((await repo.matches.findById(liveMatch.match_id))?.superseded_by).toBeNull();
      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual(expect.objectContaining({ event: "match_identity_needs_review", reason: "live_or_anchored_candidate" }));
    } finally {
      warn.mockRestore();
    }

    // 3. 不同 round_id（例如 round 3 vs round 4）保持独立身份不误归并
    await service.applyFixture(makeApiFixture({ fixtureId: 1191020, statusShort: "NS", round: "Regular Season - 3" }), {}, NOW);
    await service.applyFixture(makeApiFixture({ fixtureId: 1191021, statusShort: "NS", round: "Regular Season - 4" }), {}, NOW);
    const r3 = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1191020"))!.match_id;
    const r4 = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1191021"))!.match_id;
    expect((await repo.matches.findById(r3))?.superseded_by).toBeNull();
    expect((await repo.matches.findById(r4))?.canonical_match_id).toBe(r4);
  });

  it("[CR-21] discover 归并分支加行锁并使用 patchFields 更新 superseded_by", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const service = new ProviderFixtureSyncService(repo);
    await service.applyFixture(makeApiFixture({ fixtureId: 1192001, statusShort: "NS" }), {}, NOW);
    const oldMap = (await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1192001"))!;
    const ops: string[] = [];
    const origWithTx = repo.withTransaction.bind(repo);
    vi.spyOn(repo, "withTransaction").mockImplementation((work) =>
      origWithTx(async (tx) => {
        const matches = tx.matches;
        Object.defineProperty(tx, "matches", {
          value: {
            ...matches,
            findByIdForUpdate: async (id: string) => {
              ops.push(`lock:${id}`);
              return matches.findByIdForUpdate!(id);
            },
            patchFields: async (id: string, fields: Record<string, unknown>) => {
              ops.push(`patch:${id}`);
              return matches.patchFields!(id, fields);
            },
            update: async () => {
              ops.push("update");
            },
          },
        });
        return work(tx);
      }),
    );

    await service.applyFixture(makeApiFixture({ fixtureId: 1192002, statusShort: "NS" }), {}, NOW);
    expect(ops).toContain(`lock:${oldMap.match_id}`);
    expect(ops).toContain(`patch:${oldMap.match_id}`);
    expect(ops).not.toContain("update");
  });

  it("新建比赛写入开球前 3 分钟的 next_poll_at", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = makeApiFixture({
      fixtureId: 1193001,
      statusShort: "NS",
      date: "2026-08-09T01:00:00.000Z",
      timestamp: Date.parse("2026-08-09T01:00:00.000Z") / 1000,
      round: "Regular Season - 1",
    });
    const fixture = normalizeFixture(raw).fixture;
    const outcome = await new ProviderScheduleSyncService(repo).discover(
      fixture,
      {},
      new Date("2026-08-08T00:00:00.000Z"),
    );
    expect((await repo.matches.findById(outcome.match_id!))?.next_poll_at).toEqual(
      new Date("2026-08-09T00:57:00.000Z"),
    );
  });

  it("fixture.kickoffAt 为 null 时沿现有发现路径处理，不因 next_poll_at 计算抛出 TypeError", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture = normalizeFixture(makeApiFixture({
      fixtureId: 1193002,
      statusShort: "NS",
      round: "Regular Season - 1",
    })).fixture;
    fixture.kickoffAt = null;
    const caught = await new ProviderScheduleSyncService(repo).discover(fixture, {}, NOW).then(
      () => null,
      (error: unknown) => error,
    );
    expect(caught).not.toBeInstanceOf(TypeError);
  });

  it("建档写入 provider 原始轮次名与推导阶段", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture = normalizeFixture(makeApiFixture({
      fixtureId: 1193003,
      statusShort: "NS",
      round: "Round of 16",
    })).fixture;
    const outcome = await new ProviderScheduleSyncService(repo).discover(fixture, {}, NOW);
    const match = await repo.matches.findById(outcome.match_id!);
    expect(match).toMatchObject({
      round_name: "Round of 16",
      stage: MatchStage.RoundOf16,
    });
  });

  it("建档优先使用 provider 已解析的 stage，round_name 保留原始文本", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = makeApiFixture({
      fixtureId: 1193005,
      statusShort: "NS",
      round: "07",
    });
    raw.fixture.round_stage = "final";
    const fixture = normalizeFixture(raw).fixture;
    const outcome = await new ProviderScheduleSyncService(repo).discover(fixture, {}, NOW);
    const match = await repo.matches.findById(outcome.match_id!);
    expect(match).toMatchObject({
      round_name: "07",
      stage: MatchStage.Final,
    });
  });

  it("provider stage 为空时仍按轮次文本推导 stage", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture = normalizeFixture(makeApiFixture({
      fixtureId: 1193006,
      statusShort: "NS",
      round: "1/8",
    })).fixture;
    const outcome = await new ProviderScheduleSyncService(repo).discover(fixture, {}, NOW);
    const match = await repo.matches.findById(outcome.match_id!);
    expect(match).toMatchObject({
      round_name: "1/8",
      stage: MatchStage.RoundOf16,
    });
  });

  it("联赛常规轮次建档后 stage 为 null", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture = normalizeFixture(makeApiFixture({
      fixtureId: 1193004,
      statusShort: "NS",
      round: "Regular Season - 14",
    })).fixture;
    const outcome = await new ProviderScheduleSyncService(repo).discover(fixture, {}, NOW);
    const match = await repo.matches.findById(outcome.match_id!);
    expect(match).toMatchObject({
      round_name: "Regular Season - 14",
      stage: null,
    });
  });
});

describe("Provider schedule stale non-terminal fixture guard", () => {
  function staleFixture(
    fixtureId: number,
    ageMs: number,
    statusShort = "NS",
  ) {
    const kickoff = new Date(NOW.getTime() - ageMs);
    return makeApiFixture({
      fixtureId,
      statusShort,
      date: kickoff.toISOString(),
      timestamp: kickoff.getTime() / 1000,
      round: "Regular Season - 1",
    });
  }

  it.each([
    ["恰好 7 天", STALE_NON_TERMINAL_FIXTURE_GRACE_MS],
    ["超过 7 天 1 毫秒", STALE_NON_TERMINAL_FIXTURE_GRACE_MS + 1],
  ])("%s 的 scheduled fixture 被历史冻结拦截", async (_label, ageMs) => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = staleFixture(1200001, ageMs);
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(raw, { fixture: raw }, NOW);
    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "historical_match_frozen",
      provider_match_id: "1200001",
    });
    expect(await repo.matches.findBySeason(MVP_SEASON.season_id)).toEqual([]);
    expect(
      await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1200001"),
    ).toBeNull();
  });

  it("48h 内的 scheduled fixture 正常入库", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = staleFixture(1200010, 2 * 3600 * 1000);
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(raw, { fixture: raw }, NOW);
    expect(outcome).toMatchObject({ kind: "applied" });
  });

  it("8 天前的非终态 fixture 冻结且不写异常", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = staleFixture(1200002, 8 * 24 * 3600 * 1000);
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(raw, { fixture: raw }, NOW);
    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "historical_match_frozen",
      provider_match_id: "1200002",
    });
    const syntheticMatchId = deterministicUuid(
      `stale_non_terminal_fixture:${Provider.ApiFootball}:1200002`,
    );
    expect(
      await repo.anomalies.findByKey(`${syntheticMatchId}:${AnomalyType.ProviderDataInvalid}`),
    ).toBeNull();

    // 重复 sync 同样静默冻结，不新增异常。
    const repeated = await new ProviderFixtureSyncService(repo).applyFixture(raw, { fixture: raw }, NOW);
    expect(repeated).toMatchObject({ kind: "skipped", reason: "historical_match_frozen" });
    expect(
      await repo.anomalies.findByKey(`${syntheticMatchId}:${AnomalyType.ProviderDataInvalid}`),
    ).toBeNull();
  });

  it("8 天前的 finished 历史场冻结且不建档", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const raw = staleFixture(1200003, 8 * 24 * 3600 * 1000, "FT");
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(raw, { fixture: raw }, NOW);
    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "historical_match_frozen",
      provider_match_id: "1200003",
    });
    expect(
      await repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1200003"),
    ).toBeNull();
  });

  it("kickoff 为 null 时守卫不拦截", () => {
    const fixture = normalizeFixture(makeApiFixture({ fixtureId: 1200004 })).fixture;
    fixture.kickoffAt = null;
    expect(isStaleNonTerminalFixture(fixture, NOW)).toBe(false);
  });

  it.each([
    ["scheduled", { kind: "scheduled", kickoffConfirmed: false } as const, true],
    ["live", { kind: "live" } as const, true],
    ["missing", { kind: "missing" } as const, true],
    ["unexpected", { kind: "unexpected", raw: "BT" } as const, true],
    ["finished", { kind: "finished" } as const, false],
  ])("%s 状态在 8 天前是否拦截", (_label, status, blocked) => {
    const fixture = normalizeFixture(makeApiFixture({ fixtureId: 1200005 })).fixture;
    fixture.kickoffAt = new Date(NOW.getTime() - 8 * 24 * 3600 * 1000);
    fixture.status = status;
    expect(isStaleNonTerminalFixture(fixture, NOW)).toBe(blocked);
  });

  it.each([
    ["cancelled", { kind: "cancelled" } as const],
    ["abandoned", { kind: "abandoned" } as const],
    ["postponed", { kind: "postponed" } as const],
  ])("%s 历史状态不拦截", (_label, status) => {
    const fixture = normalizeFixture(makeApiFixture({ fixtureId: 1200006 })).fixture;
    fixture.kickoffAt = new Date(NOW.getTime() - 8 * 24 * 3600 * 1000);
    fixture.status = status;
    expect(isStaleNonTerminalFixture(fixture, NOW)).toBe(false);
  });
});

describe("Provider schedule cup team tier filter", () => {
  function cupTeam(teamId: string, name: string, tier: number): Team {
    return {
      schema_version: 1,
      team_id: teamId,
      league_id: "fa_cup",
      name,
      name_zh: null,
      competition_tier: tier,
      short_name: null,
      primary_color: null,
      secondary_color: null,
      status: "active",
      created_at: NOW,
      updated_at: NOW,
    };
  }

  async function seedCupTeams(
    repo: InMemoryRepository,
    homeTier: number,
    awayTier: number,
  ): Promise<{ homeTeamId: string; awayTeamId: string }> {
    const homeTeamId = newUuid();
    const awayTeamId = newUuid();
    await repo.teams.insert(cupTeam(homeTeamId, "Burnley", homeTier));
    await repo.teams.insert(cupTeam(awayTeamId, "Accrington Stanley", awayTier));
    await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "40", Provider.Bsd));
    await repo.teamProviderMappings.insert(makeTeamMapping(awayTeamId, "41", Provider.Bsd));
    return { homeTeamId, awayTeamId };
  }

  function cupFixture(fixtureId: number): ApiFootballFixture {
    const raw = makeApiFixture({
      fixtureId,
      leagueId: 39,
      statusShort: "NS",
      round: "Round 1",
      date: "2026-08-10T12:00:00.000Z",
      timestamp: Date.parse("2026-08-10T12:00:00.000Z") / 1000,
    });
    raw.provider = Provider.Bsd;
    return raw;
  }

  it("3 级 vs 3 级杯赛被跳过：不建 Match/Mapping，也不写 anomalies", async () => {
    const repo = new InMemoryRepository();
    await seedCupTeams(repo, 3, 3);
    const raw = cupFixture(1210001);

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      raw,
      { fixture: raw },
      NOW,
      "2026_2027",
    );

    expect(outcome).toEqual({
      kind: "skipped",
      match_id: null,
      reason: "cup_team_tier_excluded",
      provider_match_id: "1210001",
    });
    expect(await repo.matches.findBySeason("2026_2027")).toEqual([]);
    expect(
      await repo.matchProviderMappings.findByProviderAndExternalId(Provider.Bsd, "1210001"),
    ).toBeNull();
    const anomalies = await repo.anomalies.findPage({
      status: null,
      blocking: null,
      after: null,
      limit: 100,
    });
    expect(anomalies.items).toEqual([]);
  });

  it("2 级 vs 3 级杯赛正常入库", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedCupTeams(repo, 2, 3);
    const raw = cupFixture(1210002);

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      raw,
      { fixture: raw },
      NOW,
      "2026_2027",
    );

    expect(outcome).toMatchObject({
      kind: "applied",
      match_status: MatchStatus.Scheduled,
    });
    const match = await repo.matches.findById(outcome.match_id!);
    expect(match).toMatchObject({
      league_id: "fa_cup",
      season_id: "2026_2027",
      home_team_id: teams.homeTeamId,
      away_team_id: teams.awayTeamId,
    });
    expect(
      await repo.matchProviderMappings.findByProviderAndExternalId(Provider.Bsd, "1210002"),
    ).not.toBeNull();
  });
});
