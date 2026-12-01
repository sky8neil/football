import { describe, expect, it } from "vitest";
import { AdminAuditAction, AdminAuditEntityType, AdminRole, AdminStatus, LeagueId, SCHEMA_VERSION } from "../domain/enums.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { AdminLeagueSeasonsService } from "./admin-league-seasons.js";

const NOW = new Date("2026-12-01T02:00:00Z");
const ADMIN_OPENID = "wx-admin-openid";
const ADMIN_ID = "00000000-0000-4000-8000-000000000001";

async function seedRepo() {
  const repo = new InMemoryRepository();
  await repo.admins.insert({
    schema_version: SCHEMA_VERSION,
    admin_id: ADMIN_ID,
    openid: ADMIN_OPENID,
    role: AdminRole.Admin,
    status: AdminStatus.Active,
    created_at: NOW,
    updated_at: NOW,
  });
  return repo;
}

describe("AdminLeagueSeasonsService", () => {
  it("lists existing and active derived seasons and persists manual completion + champion with audit log", async () => {
    const repo = await seedRepo();
    const service = new AdminLeagueSeasonsService(repo);

    const initial = await service.listLeagueSeasons(ADMIN_OPENID, { league_id: LeagueId.ChineseSuperLeague }, NOW);
    expect(initial).toEqual([
      expect.objectContaining({
        league_id: "chinese_super_league",
        league_name: "中超",
        season_id: "2026",
        completion_status: "open",
        champion_team_name: null,
        persisted: false,
      }),
    ]);

    const updated = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      {
        manual_completed: true,
        champion_team_name: "上海海港",
        reason: "2026 中超收官并设置冠军",
      },
      NOW,
    );

    expect(updated.league_season).toMatchObject({
      league_id: "chinese_super_league",
      season_id: "2026",
      completion_status: "completed",
      champion_team_name: "上海海港",
      manual_override: {
        confirmed_by: ADMIN_ID,
        confirmed_at: NOW,
        evidence: "2026 中超收官并设置冠军",
      },
    });

    const audits = await repo.adminAuditLogs.findByEntity(
      AdminAuditEntityType.LeagueSeason,
      "chinese_super_league:2026",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: AdminAuditAction.UpdateLeagueSeason,
      entity_type: AdminAuditEntityType.LeagueSeason,
      entity_id: "chinese_super_league:2026",
      old_value: null,
      new_value: expect.objectContaining({
        completion_status: "completed",
        champion_team_name: "上海海港",
      }),
      reason: "2026 中超收官并设置冠军",
    });

    const listed = await service.listLeagueSeasons(ADMIN_OPENID, { league_id: LeagueId.ChineseSuperLeague }, NOW);
    expect(listed[0]).toMatchObject({
      season_id: "2026",
      completion_status: "completed",
      champion_team_name: "上海海港",
      persisted: true,
    });
  });

  it("rejects unchanged updates and supports clearing manual_override and champion", async () => {
    const repo = await seedRepo();
    const service = new AdminLeagueSeasonsService(repo);

    await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      { manual_completed: true, champion_team_name: "上海海港", reason: "收官" },
      NOW,
    );

    await expect(
      service.updateLeagueSeason(
        ADMIN_OPENID,
        LeagueId.ChineseSuperLeague,
        "2026",
        { manual_completed: true, champion_team_name: "上海海港", reason: "重复提交" },
        NOW,
      ),
    ).rejects.toMatchObject({ code: "LEAGUE_SEASON_UNCHANGED" });

    const reopened = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      { manual_completed: false, champion_team_name: null, reason: "撤回测试数据" },
      new Date(NOW.getTime() + 60_000),
    );
    expect(reopened.league_season).toMatchObject({
      completion_status: "open",
      manual_override: null,
      champion_team_name: null,
    });
  });
});
