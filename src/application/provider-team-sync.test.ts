import { describe, expect, it, vi } from "vitest";
import { AdminAuthorizationService } from "./admin.js";
import { AdminAnomaliesService } from "./admin-anomalies.js";
import { activeLeagueSeason, SUPPORTED_LEAGUES } from "../domain/config.js";
import { AdminRole, AdminStatus, AnomalyStatus, AnomalyType, Provider, SCHEMA_VERSION, SyncJobType, TeamStatus } from "../domain/enums.js";
import { newUuid, deterministicUuid } from "../domain/ids.js";
import type { TeamProviderMapping } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { ApiFootballTeam } from "../provider/types.js";
import { ProviderTeamSyncService } from "./provider-team-sync.js";

const NOW = new Date("2026-08-09T00:00:00.000Z");

function providerTeam(id: number, name: string, shortCode: string | null = null): ApiFootballTeam {
  return { team: { id, name, short_code: shortCode } };
}

function orphanMapping(providerTeamId: string): TeamProviderMapping {
  return {
    schema_version: SCHEMA_VERSION,
    team_id: newUuid(),
    provider: Provider.ApiFootball,
    provider_team_id: providerTeamId,
    created_at: NOW,
    updated_at: NOW,
  };
}

function existingTeam(
  teamId: string,
  name: string,
  leagueId: import("../domain/enums.js").LeagueId,
  status: TeamStatus = TeamStatus.Active,
): import("../domain/types.js").Team {
  return {
    schema_version: SCHEMA_VERSION,
    team_id: teamId,
    league_id: leagueId,
    name,
    name_zh: null,
    logo_url: null,
    short_name: null,
    primary_color: null,
    secondary_color: null,
    status,
    created_at: NOW,
    updated_at: NOW,
  };
}

describe("ProviderTeamSyncService", () => {
  it("球队同步按指定旧赛季请求并维护参赛名单", async () => {
    const repo = new InMemoryRepository();
    const getTeams = vi.fn(async () => [providerTeam(40, "Home FC")]);
    await new ProviderTeamSyncService(repo, { getTeams }).sync(new Date("2027-01-02T00:00:00Z"), SyncJobType.FutureSchedule, ["premier_league"], { premier_league: "2025_2026" });
    expect(getTeams).toHaveBeenCalledWith(expect.objectContaining({ season: "2025", seasonId: "2025_2026" }));
    expect(await repo.seasonTeams.findByLeagueSeason("premier_league", "2025_2026")).toHaveLength(1);
  });
  it("遍历六联赛查询，并首次创建带 league_id 的 active team 与 Provider mapping", async () => {
    const repo = new InMemoryRepository();
    const getTeams = vi.fn(async (query: { leagueId: string; season: string }) => {
      if (query.leagueId === "39") {
        return [providerTeam(40, "Home FC", "HFC"), providerTeam(41, "Away FC")] as const;
      }
      if (query.leagueId === "169") {
        return [providerTeam(500, "CSL FC")] as const;
      }
      return [] as const;
    });
    const service = new ProviderTeamSyncService(repo, { getTeams });

    await expect(service.sync(NOW)).resolves.toEqual({
      kind: "completed",
      teams_read: 3,
      teams_created: 3,
      teams_unchanged: 0,
    });
    expect(getTeams).toHaveBeenCalledTimes(SUPPORTED_LEAGUES.length);
    expect(getTeams.mock.calls.map((call) => call[0])).toEqual(
      SUPPORTED_LEAGUES.map((row) => ({
        leagueId: row.api_football_league_id,
        leagueKey: row.league_id,
        season: activeLeagueSeason(row, NOW).api_football_season,
        jobType: SyncJobType.FutureSchedule,
        serverNow: NOW,
      })),
    );

    const eplMapping = await repo.teamProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "40",
    );
    expect(eplMapping).not.toBeNull();
    await expect(repo.teams.findById(eplMapping!.team_id)).resolves.toMatchObject({
      league_id: "premier_league",
      name: "Home FC",
      short_name: null,
      primary_color: null,
      secondary_color: null,
      status: TeamStatus.Active,
      created_at: NOW,
      updated_at: NOW,
      schema_version: SCHEMA_VERSION,
    });
    const cslMapping = await repo.teamProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "500",
    );
    await expect(repo.teams.findById(cslMapping!.team_id)).resolves.toMatchObject({
      league_id: "chinese_super_league",
      name: "CSL FC",
    });
  });

  it("重复同步命中已有 mapping 时保持球队事实不变并幂等返回", async () => {
    const repo = new InMemoryRepository();
    const getTeams = vi.fn(async (query: { leagueId: string }) => {
      if (query.leagueId === "39") {
        return [providerTeam(40, "Renamed by Provider", "NEW")] as const;
      }
      return [] as const;
    });
    const service = new ProviderTeamSyncService(repo, { getTeams });

    await service.sync(NOW);
    const first = await repo.teamProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "40",
    );
    const firstTeam = await repo.teams.findById(first!.team_id);

    await expect(service.sync(NOW)).resolves.toEqual({
      kind: "completed",
      teams_read: 1,
      teams_created: 0,
      teams_unchanged: 1,
    });
    await expect(
      repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "40"),
    ).resolves.toEqual(first);
    await expect(repo.teams.findById(first!.team_id)).resolves.toEqual(firstTeam);
  });

  it("mapping 指向不存在的内部 team 时 Fail Closed 且不写入新事实", async () => {
    const repo = new InMemoryRepository();
    await repo.teamProviderMappings.insert(orphanMapping("40"));
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query: { leagueId: string }) =>
        query.leagueId === "39" ? [providerTeam(40, "Home FC")] : [],
    });

    await expect(service.sync(NOW)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await expect(
      repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "40"),
    ).resolves.toBeTruthy();
    await expect(repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "41"))
      .resolves.toBeNull();
  });

  it("批次包含非法 Provider 球队时回滚同一事务内已准备的创建", async () => {
    const repo = new InMemoryRepository();
    const invalid = providerTeam(41, "");
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query: { leagueId: string }) =>
        query.leagueId === "39" ? [providerTeam(40, "Home FC"), invalid] : [],
    });

    await expect(service.sync(NOW)).rejects.toMatchObject({ code: "PROVIDER_DATA_ERROR" });
    await expect(
      repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "40"),
    ).resolves.toBeNull();
  });

  it("单联赛 getTeams 失败时隔离并入库健康联赛，仅在全部联赛失败时抛错 (A-S3-05)", async () => {
    const repo = new InMemoryRepository();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const service = new ProviderTeamSyncService(repo, {
        getTeams: async (query) => {
          if (query.leagueId === "169") throw new Error("csl teams down");
          if (query.leagueId === "39") return [providerTeam(40, "Home FC")];
          return [];
        },
      });
      await expect(service.sync(NOW)).resolves.toEqual({
        kind: "completed",
        teams_read: 1,
        teams_created: 1,
        teams_unchanged: 0,
      });
      expect(await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "40")).not.toBeNull();

      const failAll = new ProviderTeamSyncService(repo, {
        getTeams: async () => { throw new Error("all teams down"); },
      });
      await expect(failAll.sync(NOW)).rejects.toThrow("all teams down");
    } finally {
      warn.mockRestore();
    }
  });

  it("[Q-PLAN-2] records non-blocking missing-name_zh anomaly for new teams (compatible with AdminAnomaliesService), never overwrites existing name_zh/logo_url, and supports multi-season arrays", async () => {
    const repo = new InMemoryRepository();
    await repo.admins.insert({
      schema_version: SCHEMA_VERSION,
      admin_id: newUuid(),
      openid: "admin-openid",
      role: AdminRole.Admin,
      status: AdminStatus.Active,
      created_at: NOW,
      updated_at: NOW,
    });
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueId === "39"
        ? [{ provider: Provider.FootballData, team: { id: 901, name: "Promoted Town FC" } }]
        : [],
    });

    await expect(service.sync(NOW, SyncJobType.FullScheduleVerify, ["premier_league"], {
      premier_league: ["2025_2026", "2026_2027"],
    })).resolves.toEqual({
      kind: "completed",
      teams_read: 2,
      teams_created: 1,
      teams_unchanged: 1,
    });

    const mapping = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.FootballData, "901");
    expect(mapping).not.toBeNull();
    const createdTeam = await repo.teams.findById(mapping!.team_id);
    expect(createdTeam).toMatchObject({
      name: "Promoted Town FC",
      name_zh: null,
      logo_url: null,
    });
    expect(await repo.seasonTeams.findByLeagueSeason("premier_league", "2025_2026")).toHaveLength(1);
    expect(await repo.seasonTeams.findByLeagueSeason("premier_league", "2026_2027")).toHaveLength(1);

    const anomaly = await repo.anomalies.findByKey(`${mapping!.team_id}:${AnomalyType.ProviderDataInvalid}`);
    expect(anomaly).toMatchObject({
      blocking: false,
      status: AnomalyStatus.Open,
      details: expect.objectContaining({
        entity_type: "team",
        reason: "team_name_zh_missing",
        team_id: mapping!.team_id,
        league_id: "premier_league",
        team_name: "Promoted Town FC",
      }),
    });

    // Must pass AdminAnomaliesService invariant checks
    const adminPage = await new AdminAnomaliesService(repo, "cursor-secret").list("admin-openid", {
      status: AnomalyStatus.Open,
      blocking: false,
      limit: 20,
      cursor: null,
    });
    expect(adminPage.items).toHaveLength(1);

    // Manually curated name_zh & logo_url MUST NEVER be overwritten on subsequent team syncs
    await repo.teams.patchFields!(mapping!.team_id, {
      name_zh: "升班马镇",
      logo_url: "https://cdn.example.com/promoted-town.png",
      updated_at: NOW,
    });
    const resync = new ProviderTeamSyncService(repo, {
      getTeams: async () => [{
        provider: Provider.FootballData,
        team: { id: 901, name: "Promoted Town FC Renamed", name_zh: "错误覆盖名", logo_url: "https://evil.example/x.png" } as never,
      }],
    });
    await expect(resync.sync(NOW, SyncJobType.FutureSchedule, ["premier_league"])).resolves.toEqual({
      kind: "completed",
      teams_read: 1,
      teams_created: 0,
      teams_unchanged: 1,
    });
    expect(await repo.teams.findById(mapping!.team_id)).toMatchObject({
      name: "Promoted Town FC",
      name_zh: "升班马镇",
      logo_url: "https://cdn.example.com/promoted-town.png",
    });
  });

  it("[F1] BSD 自动同步前优先按规范化队名复用既有活跃规范队（含后缀差异、杯赛父联赛与欧冠跨联赛），并防止误匹配不同俱乐部", async () => {
    const repo = new InMemoryRepository();
    const cityId = newUuid();
    const interId = newUuid();
    const gladbachId = newUuid();
    const inactiveUnitedId = newUuid();

    await repo.teams.insert({
      schema_version: SCHEMA_VERSION,
      team_id: cityId,
      league_id: "premier_league",
      name: "Manchester City FC",
      name_zh: "曼城",
      logo_url: "https://cdn.example.com/city.png",
      short_name: null,
      primary_color: null,
      secondary_color: null,
      status: TeamStatus.Active,
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teams.insert({
      schema_version: SCHEMA_VERSION,
      team_id: interId,
      league_id: "serie_a",
      name: "FC Internazionale Milano",
      name_zh: "国际米兰",
      logo_url: "https://cdn.example.com/inter.png",
      short_name: null,
      primary_color: null,
      secondary_color: null,
      status: TeamStatus.Active,
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teams.insert({
      schema_version: SCHEMA_VERSION,
      team_id: gladbachId,
      league_id: "bundesliga",
      name: "Borussia Mönchengladbach",
      name_zh: "门兴格拉德巴赫",
      logo_url: null,
      short_name: null,
      primary_color: null,
      secondary_color: null,
      status: TeamStatus.Active,
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teams.insert({
      schema_version: SCHEMA_VERSION,
      team_id: inactiveUnitedId,
      league_id: "premier_league",
      name: "Manchester United FC",
      name_zh: "曼联",
      logo_url: null,
      short_name: null,
      primary_color: null,
      secondary_color: null,
      status: TeamStatus.Inactive,
      created_at: NOW,
      updated_at: NOW,
    });

    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => {
        if (query.leagueKey === "fa_cup") {
          return [
            { provider: Provider.Bsd, team: { id: 9001, name: "Manchester City" } },
            { provider: Provider.Bsd, team: { id: 9002, name: "Manchester United" } },
          ];
        }
        if (query.leagueKey === "coppa_italia") {
          return [{ provider: Provider.Bsd, team: { id: 9003, name: "Inter" } }];
        }
        if (query.leagueKey === "dfb_pokal") {
          return [{ provider: Provider.Bsd, team: { id: 9004, name: "Borussia M'gladbach" } }];
        }
        if (query.leagueKey === "champions_league") {
          return [
            { provider: Provider.Bsd, team: { id: 9001, name: "Manchester City" } },
            { provider: Provider.Bsd, team: { id: 9005, name: "Inter Club d'Escaldes" } },
          ];
        }
        return [];
      },
    });

    const outcome = await service.sync(NOW, SyncJobType.FullScheduleVerify, [
      "fa_cup",
      "coppa_italia",
      "dfb_pokal",
      "champions_league",
    ]);

    expect(outcome).toEqual({
      kind: "completed",
      teams_read: 6,
      teams_created: 1, // 仅 Inter Club d'Escaldes；失活 Manchester United 进隔离区不新建
      teams_unchanged: 4, // City (fa_cup 复用 + CL 命中已有映射) + Inter + Gladbach
    });

    const bsdCity = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.Bsd, "9001");
    const bsdUnited = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.Bsd, "9002");
    const bsdInter = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.Bsd, "9003");
    const bsdGladbach = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.Bsd, "9004");
    const bsdInterEscaldes = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.Bsd, "9005");

    expect(bsdCity?.team_id).toBe(cityId);
    expect(bsdInter?.team_id).toBe(interId);
    expect(bsdGladbach?.team_id).toBe(gladbachId);
    expect(bsdUnited).toBeNull();
    expect(bsdInterEscaldes?.team_id).not.toBe(interId);

    const unitedReview = await repo.anomalies.findByKey(
      `${deterministicUuid(`team_identity_review:${Provider.Bsd}:9002`)}:${AnomalyType.ProviderDataInvalid}`,
    );
    expect(unitedReview).toMatchObject({
      blocking: false,
      status: AnomalyStatus.Open,
      details: expect.objectContaining({
        entity_type: "team",
        reason: "inactive_team_matched",
        provider: Provider.Bsd,
        provider_team_id: "9002",
        provider_team_name: "Manchester United",
        candidate_team_ids: [inactiveUnitedId],
      }),
    });
    expect(await repo.teams.findById(inactiveUnitedId)).toMatchObject({
      status: TeamStatus.Inactive,
      name: "Manchester United FC",
    });

    // 复用既有带中文名球队时不得覆盖字段，也不得打开 team_name_zh_missing 异常
    expect(await repo.teams.findById(cityId)).toMatchObject({
      name: "Manchester City FC",
      name_zh: "曼城",
      logo_url: "https://cdn.example.com/city.png",
    });
    expect(await repo.anomalies.findByKey(`${cityId}:${AnomalyType.ProviderDataInvalid}`)).toBeNull();
    expect(await repo.anomalies.findByKey(`${interId}:${AnomalyType.ProviderDataInvalid}`)).toBeNull();
    expect(await repo.seasonTeams.findByLeagueSeason("fa_cup", activeLeagueSeason(SUPPORTED_LEAGUES.find((l) => l.league_id === "fa_cup")!, NOW).season_id))
      .toEqual(expect.arrayContaining([expect.objectContaining({ team_id: cityId })]));
    expect(await repo.seasonTeams.findByLeagueSeason("champions_league", activeLeagueSeason(SUPPORTED_LEAGUES.find((l) => l.league_id === "champions_league")!, NOW).season_id))
      .toEqual(expect.arrayContaining([expect.objectContaining({ team_id: cityId })]));
  });

  it("候选并列时进入隔离区且不阻断同批其他球队", async () => {
    const repo = new InMemoryRepository();
    const psg1 = newUuid();
    const psg2 = newUuid();
    await repo.teams.insert(existingTeam(psg1, "Paris Saint-Germain", "la_liga"));
    await repo.teams.insert(existingTeam(psg2, "Paris Saint Germain", "la_liga"));
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "la_liga"
        ? [
            { provider: Provider.ApiFootball, team: { id: 8001, name: "Paris Saint-Germain" } },
            { provider: Provider.ApiFootball, team: { id: 8002, name: "Olympique Lyonnais" } },
          ]
        : [],
    });

    await expect(service.sync(NOW, SyncJobType.FutureSchedule, ["la_liga"])).resolves.toEqual({
      kind: "completed",
      teams_read: 2,
      teams_created: 1,
      teams_unchanged: 0,
    });
    expect(await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8001")).toBeNull();
    const lyon = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8002");
    expect(lyon).not.toBeNull();
    const anomaly = await repo.anomalies.findByKey(
      `${deterministicUuid(`team_identity_review:${Provider.ApiFootball}:8001`)}:${AnomalyType.ProviderDataInvalid}`,
    );
    expect(anomaly).toMatchObject({
      blocking: false,
      details: expect.objectContaining({
        reason: "team_reuse_ambiguous",
        candidate_team_ids: expect.arrayContaining([psg1, psg2]),
      }),
    });
  });

  it("SC Bastia 与 CA Bastia 不误合并，进入隔离区", async () => {
    const repo = new InMemoryRepository();
    const caBastia = newUuid();
    await repo.teams.insert(existingTeam(caBastia, "CA Bastia", "ligue_1"));
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "ligue_1"
        ? [{ provider: Provider.ApiFootball, team: { id: 8101, name: "SC Bastia" } }]
        : [],
    });

    await expect(service.sync(NOW, SyncJobType.FutureSchedule, ["ligue_1"])).resolves.toEqual({
      kind: "completed",
      teams_read: 1,
      teams_created: 0,
      teams_unchanged: 0,
    });
    expect(await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8101")).toBeNull();
    const anomaly = await repo.anomalies.findByKey(
      `${deterministicUuid(`team_identity_review:${Provider.ApiFootball}:8101`)}:${AnomalyType.ProviderDataInvalid}`,
    );
    expect(anomaly?.details).toMatchObject({
      reason: "team_reuse_ambiguous",
      candidate_team_ids: [caBastia],
    });
  });

  it("单词元短名 Milan 在 AC Milan / Inter Milan 并存时不误合并", async () => {
    const repo = new InMemoryRepository();
    const acMilan = newUuid();
    const interMilan = newUuid();
    await repo.teams.insert(existingTeam(acMilan, "AC Milan", "serie_a"));
    await repo.teams.insert(existingTeam(interMilan, "Inter Milan", "serie_a"));
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "serie_a"
        ? [{ provider: Provider.ApiFootball, team: { id: 8102, name: "Milan" } }]
        : [],
    });

    await expect(service.sync(NOW, SyncJobType.FutureSchedule, ["serie_a"])).resolves.toEqual({
      kind: "completed",
      teams_read: 1,
      teams_created: 0,
      teams_unchanged: 0,
    });
    const anomaly = await repo.anomalies.findByKey(
      `${deterministicUuid(`team_identity_review:${Provider.ApiFootball}:8102`)}:${AnomalyType.ProviderDataInvalid}`,
    );
    expect(anomaly?.details).toMatchObject({
      reason: "team_reuse_ambiguous",
      candidate_team_ids: [acMilan],
    });
    expect(
      await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8102"),
    ).toBeNull();
  });

  it("先在杯赛建档的球队可在欧冠低优先级复用", async () => {
    const repo = new InMemoryRepository();
    const villa = newUuid();
    await repo.teams.insert(existingTeam(villa, "Aston Villa FC", "fa_cup"));
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "champions_league"
        ? [{ provider: Provider.ApiFootball, team: { id: 8201, name: "Aston Villa" } }]
        : [],
    });

    await expect(service.sync(NOW, SyncJobType.FutureSchedule, ["champions_league"])).resolves.toEqual({
      kind: "completed",
      teams_read: 1,
      teams_created: 0,
      teams_unchanged: 1,
    });
    const mapping = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8201");
    expect(mapping?.team_id).toBe(villa);
  });

  it("existingMapping 指向失活队时写 inactive_team_mapped 且不崩", async () => {
    const repo = new InMemoryRepository();
    const inactiveId = newUuid();
    await repo.teams.insert(existingTeam(inactiveId, "Inactive FC", "premier_league", TeamStatus.Inactive));
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: inactiveId,
      provider: Provider.ApiFootball,
      provider_team_id: "8301",
      created_at: NOW,
      updated_at: NOW,
    });
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "premier_league"
        ? [{ provider: Provider.ApiFootball, team: { id: 8301, name: "Inactive FC" } }]
        : [],
    });

    await expect(service.sync(NOW, SyncJobType.FutureSchedule, ["premier_league"])).resolves.toEqual({
      kind: "completed",
      teams_read: 1,
      teams_created: 0,
      teams_unchanged: 0,
    });
    const anomaly = await repo.anomalies.findByKey(
      `${deterministicUuid(`team_identity_review:${Provider.ApiFootball}:8301`)}:${AnomalyType.ProviderDataInvalid}`,
    );
    expect(anomaly).toMatchObject({
      blocking: false,
      details: expect.objectContaining({
        reason: "inactive_team_mapped",
        candidate_team_ids: [inactiveId],
      }),
    });
    expect(await repo.teams.findById(inactiveId)).toMatchObject({ status: TeamStatus.Inactive });
  });

  it("后续命中活跃映射时自动关闭 team_identity_review 隔离异常", async () => {
    const repo = new InMemoryRepository();
    const caBastia = newUuid();
    await repo.teams.insert(existingTeam(caBastia, "CA Bastia", "ligue_1"));
    const getTeams = async (query: { leagueKey?: string }) => query.leagueKey === "ligue_1"
      ? [{ provider: Provider.ApiFootball, team: { id: 8105, name: "SC Bastia" } }]
      : [];
    const service = new ProviderTeamSyncService(repo, { getTeams });

    await service.sync(NOW, SyncJobType.FutureSchedule, ["ligue_1"]);
    const anomalyKey = `${deterministicUuid(`team_identity_review:${Provider.ApiFootball}:8105`)}:${AnomalyType.ProviderDataInvalid}`;
    expect(await repo.anomalies.findByKey(anomalyKey)).toMatchObject({
      status: AnomalyStatus.Open,
    });

    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: caBastia,
      provider: Provider.ApiFootball,
      provider_team_id: "8105",
      created_at: NOW,
      updated_at: NOW,
    });
    await service.sync(NOW, SyncJobType.FutureSchedule, ["ligue_1"]);

    expect(await repo.anomalies.findByKey(anomalyKey)).toMatchObject({
      status: AnomalyStatus.Resolved,
      resolution: "provider_team_sync_mapped",
    });
  });

  it("新队自动打标：非杯赛联赛为 1，杯赛按二级白名单写 2/3", async () => {
    const repo = new InMemoryRepository();
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => {
        if (query.leagueKey === "premier_league") {
          return [{ provider: Provider.ApiFootball, team: { id: 8401, name: "Top Flight FC" } }];
        }
        if (query.leagueKey === "fa_cup") {
          return [
            { provider: Provider.ApiFootball, team: { id: 8402, name: "Burnley" } },
            { provider: Provider.ApiFootball, team: { id: 8403, name: "Accrington Stanley" } },
          ];
        }
        return [];
      },
    });

    await service.sync(NOW, SyncJobType.FutureSchedule, ["premier_league", "fa_cup"]);

    const top = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8401");
    const second = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8402");
    const third = await repo.teamProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "8403");
    expect(await repo.teams.findById(top!.team_id)).toMatchObject({
      league_id: "premier_league",
      competition_tier: 1,
    });
    expect(await repo.teams.findById(second!.team_id)).toMatchObject({
      league_id: "fa_cup",
      competition_tier: 2,
    });
    expect(await repo.teams.findById(third!.team_id)).toMatchObject({
      league_id: "fa_cup",
      competition_tier: 3,
    });
  });

  it("杯赛队在跨赛事批次回填时按自身母联赛推导 tier", async () => {
    const repo = new InMemoryRepository();
    const teamId = newUuid();
    await repo.teams.insert({
      ...existingTeam(teamId, "Burnley", "fa_cup"),
      competition_tier: null,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: teamId,
      provider: Provider.ApiFootball,
      provider_team_id: "8406",
      created_at: NOW,
      updated_at: NOW,
    });
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "champions_league"
        ? [{ provider: Provider.ApiFootball, team: { id: 8406, name: "Burnley" } }]
        : [],
    });

    await service.sync(NOW, SyncJobType.FutureSchedule, ["champions_league"]);

    expect(await repo.teams.findById(teamId)).toMatchObject({ competition_tier: 2 });
  });

  it("已有映射球队缺 tier 时回填，已有值不被覆盖", async () => {
    const repo = new InMemoryRepository();
    const missingTierId = newUuid();
    const manualTierId = newUuid();
    await repo.teams.insert({
      ...existingTeam(missingTierId, "Burnley", "fa_cup"),
      competition_tier: null,
    });
    await repo.teams.insert({
      ...existingTeam(manualTierId, "Accrington Stanley", "fa_cup"),
      competition_tier: 2,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: missingTierId,
      provider: Provider.ApiFootball,
      provider_team_id: "8404",
      created_at: NOW,
      updated_at: NOW,
    });
    await repo.teamProviderMappings.insert({
      schema_version: SCHEMA_VERSION,
      team_id: manualTierId,
      provider: Provider.ApiFootball,
      provider_team_id: "8405",
      created_at: NOW,
      updated_at: NOW,
    });
    const service = new ProviderTeamSyncService(repo, {
      getTeams: async (query) => query.leagueKey === "fa_cup"
        ? [
            { provider: Provider.ApiFootball, team: { id: 8404, name: "Burnley" } },
            { provider: Provider.ApiFootball, team: { id: 8405, name: "Accrington Stanley" } },
          ]
        : [],
    });

    await service.sync(NOW, SyncJobType.FutureSchedule, ["fa_cup"]);

    expect(await repo.teams.findById(missingTierId)).toMatchObject({ competition_tier: 2 });
    expect(await repo.teams.findById(manualTierId)).toMatchObject({ competition_tier: 2 });
  });
});
