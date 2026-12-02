import { describe, expect, it } from "vitest";
import { AdminAuditAction, AdminAuditEntityType, AdminRole, AdminStatus, LeagueId, MatchStatus, SCHEMA_VERSION, SettlementStatus } from "../domain/enums.js";
import { POSTPONED_SEASON_DEADLINE_GRACE_MS } from "../domain/league-season-status.js";
import type { Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { AdminLeagueSeasonsService } from "./admin-league-seasons.js";
import { applyChampionPollResult, planChampionPoll } from "./champion-poll.js";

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

  it("returns stored phase and champion poll fields, and defaults when legacy seasons omit them", async () => {
    const repo = await seedRepo();
    const pollAt = new Date("2026-11-20T08:30:00.000Z");
    const format = { kind: "double_round_robin" as const, team_count: 16, round_count: 30 };
    const shared = {
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      format,
      schedule_status: "locked" as const,
      completion_confirmed_at: null,
      reopened_at: null,
      reopen_count: 0,
      ended_at: null,
      manual_override: null,
      champion_team_name: null,
      created_at: NOW,
      updated_at: NOW,
    };
    await repo.leagueSeasons.insert({
      ...shared,
      season_id: "2025",
      completion_status: "open",
      season_phase_state: "playoff_pending",
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: pollAt,
    });
    await repo.leagueSeasons.insert({
      ...shared,
      season_id: "2024",
      completion_status: "completed",
    });

    const service = new AdminLeagueSeasonsService(repo);
    const listed = await service.listLeagueSeasons(ADMIN_OPENID, { league_id: LeagueId.ChineseSuperLeague }, NOW);
    const polling = listed.find((item) => item.season_id === "2025");
    const legacy = listed.find((item) => item.season_id === "2024");

    expect(polling).toMatchObject({
      season_phase_state: "playoff_pending",
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: pollAt.toISOString(),
    });
    expect(legacy).toMatchObject({
      completion_status: "completed",
      season_phase_state: "completed",
      champion_status: "none",
      champion_source: null,
      champion_next_poll_at: null,
    });
    expect(legacy?.season_phase_state).toBe("completed");
    expect(legacy?.champion_status).toBe("none");
    expect(legacy?.champion_source).toBeNull();
    expect(legacy?.champion_next_poll_at).toBeNull();
  });

  it("marks an admin-provided champion as manual confirmed and stops automatic polling", async () => {
    const repo = await seedRepo();
    const pollAt = new Date("2026-11-20T08:30:00.000Z");
    const pollStartedAt = new Date("2026-11-20T08:00:00.000Z");
    const format = { kind: "double_round_robin" as const, team_count: 16, round_count: 30 };
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2025",
      format,
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: NOW,
      reopened_at: null,
      reopen_count: 0,
      ended_at: null,
      manual_override: null,
      champion_team_name: null,
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: pollAt,
      champion_poll_started_at: pollStartedAt,
      created_at: NOW,
      updated_at: NOW,
    });

    const service = new AdminLeagueSeasonsService(repo);
    await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2025",
      { champion_team_name: "阿森纳", reason: "管理员人工设置冠军" },
      NOW,
    );

    expect(await repo.leagueSeasons.findByKey(LeagueId.ChineseSuperLeague, "2025")).toMatchObject({
      champion_team_name: "阿森纳",
      champion_source: "manual",
      champion_status: "confirmed",
      champion_next_poll_at: null,
      champion_poll_started_at: null,
    });
  });

  it("同一冠军队名可把 wikidata 来源转为人工确认，再次提交才判无变化", async () => {
    const repo = await seedRepo();
    const pollAt = new Date("2026-11-20T08:30:00.000Z");
    const pollStartedAt = new Date("2026-11-20T08:00:00.000Z");
    const format = { kind: "double_round_robin" as const, team_count: 16, round_count: 30 };
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2025",
      format,
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: NOW,
      reopened_at: null,
      reopen_count: 0,
      ended_at: null,
      manual_override: null,
      champion_team_name: "阿森纳",
      champion_status: "confirmed",
      champion_source: "wikidata",
      champion_next_poll_at: pollAt,
      champion_poll_started_at: pollStartedAt,
      created_at: NOW,
      updated_at: NOW,
    });

    const service = new AdminLeagueSeasonsService(repo);
    await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2025",
      { champion_team_name: "阿森纳", reason: "人工确认冠军来源" },
      NOW,
    );

    expect(await repo.leagueSeasons.findByKey(LeagueId.ChineseSuperLeague, "2025")).toMatchObject({
      champion_team_name: "阿森纳",
      champion_source: "manual",
      champion_status: "confirmed",
      champion_next_poll_at: null,
    });
    expect(
      await repo.adminAuditLogs.findByEntity(AdminAuditEntityType.LeagueSeason, "chinese_super_league:2025"),
    ).toHaveLength(1);

    await expect(
      service.updateLeagueSeason(
        ADMIN_OPENID,
        LeagueId.ChineseSuperLeague,
        "2025",
        { champion_team_name: "阿森纳", reason: "重复人工确认" },
        new Date(NOW.getTime() + 60_000),
      ),
    ).rejects.toMatchObject({ code: "LEAGUE_SEASON_UNCHANGED" });
  });

  it("keeps champion fields unchanged when the update does not touch champion_team_name", async () => {
    const repo = await seedRepo();
    const pollAt = new Date("2026-11-20T08:30:00.000Z");
    const format = { kind: "double_round_robin" as const, team_count: 16, round_count: 30 };
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2025",
      format,
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: null,
      reopened_at: null,
      reopen_count: 0,
      ended_at: null,
      manual_override: null,
      champion_team_name: "旧冠军",
      champion_status: "polling",
      champion_source: "wikidata",
      champion_next_poll_at: pollAt,
      created_at: NOW,
      updated_at: NOW,
    });

    const service = new AdminLeagueSeasonsService(repo);
    await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2025",
      { manual_completed: true, reason: "只更新完赛状态" },
      NOW,
    );

    expect(await repo.leagueSeasons.findByKey(LeagueId.ChineseSuperLeague, "2025")).toMatchObject({
      champion_team_name: "旧冠军",
      champion_source: "wikidata",
      champion_status: "polling",
      champion_next_poll_at: pollAt,
    });
  });

  it("取消杯赛手动收官时补传 final_decides_season、更新 season_phase_state，重开为 open 时重置自动封冠状态 (CR-V03-11)", async () => {
    const repo = await seedRepo();
    await repo.seasonTeams.upsertMany(["t1", "t2"].map((teamId) => ({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      team_id: teamId,
      source: "manual" as const,
      provider: null,
      provider_team_id: null,
      created_at: NOW,
      updated_at: NOW,
    })));
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: "fa-semi",
      canonical_match_id: "fa-semi",
      superseded_by: null,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      round_id: "semi-final",
      home_team_id: "t1",
      away_team_id: "t2",
      kickoff_at: NOW,
      kickoff_confirmed: true,
      prediction_deadline_at: NOW,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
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
    });
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: "fa-final",
      canonical_match_id: "fa-final",
      superseded_by: null,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      round_id: "final",
      round_name: "Final",
      stage: "final",
      home_team_id: "t1",
      away_team_id: "t2",
      kickoff_at: NOW,
      kickoff_confirmed: true,
      prediction_deadline_at: NOW,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      regular_home_score: 2,
      regular_away_score: 1,
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
      recheck_status: "passed",
      result_version: 1,
      settled_result_version: 1,
      result_source: "provider",
      scoring_rule_version: "scoring_v1",
      finish_detected_at: NOW,
      settled_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });

    const service = new AdminLeagueSeasonsService(repo);
    const manualDone = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.FaCup,
      "2026_2027",
      { manual_completed: true, reason: "手动收官" },
      NOW,
    );
    expect(manualDone.league_season.season_phase_state).toBe("completed");

    // 取消手动收官但决赛已确认终局 -> 按 final_decides_season=true 保持 completed 与 season_phase_state=completed
    const cancelManual = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.FaCup,
      "2026_2027",
      { manual_completed: false, reason: "交由决赛判定" },
      new Date(NOW.getTime() + 60_000),
    );
    expect(cancelManual.league_season).toMatchObject({
      completion_status: "completed",
      season_phase_state: "completed",
      manual_override: null,
    });

    // 若决赛回到未完赛且曾有自动封冠，再取消手动收官 -> 重开为 open、season_phase_state=open 并清零自动封冠状态
    const finalMatch = (await repo.matches.findById("fa-final"))!;
    await repo.matches.update({ ...finalMatch, match_status: MatchStatus.Scheduled, regular_home_score: null, regular_away_score: null, recheck_status: null });
    const storedSeason = (await repo.leagueSeasons.findByKey(LeagueId.FaCup, "2026_2027"))!;
    await repo.leagueSeasons.update({
      ...storedSeason,
      manual_override: { confirmed_by: ADMIN_ID, confirmed_at: NOW, evidence: "tmp" },
      champion_status: "confirmed",
      champion_source: "wikidata",
      champion_team_name: "Crystal Palace",
      champion_wikidata_qid: "Q19442",
    });

    const reopened = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.FaCup,
      "2026_2027",
      { manual_completed: false, reason: "决赛未完重开" },
      new Date(NOW.getTime() + 120_000),
    );
    expect(reopened.league_season).toMatchObject({
      completion_status: "open",
      season_phase_state: "open",
      champion_status: "none",
      champion_source: null,
      champion_team_name: null,
      champion_wikidata_qid: null,
      champion_poll_attempts: 0,
    });
  });

  it("清空已超时 needs_review 赛季冠军时重置 champion_poll_started_at 与 champion_poll_attempts (CR-MAIN-06)", async () => {
    const repo = await seedRepo();
    const expiredStartedAt = new Date(NOW.getTime() - 80 * 60 * 60 * 1000);
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2025",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "locked",
      completion_status: "completed",
      completion_confirmed_at: expiredStartedAt,
      reopened_at: null,
      reopen_count: 0,
      ended_at: expiredStartedAt,
      manual_override: null,
      champion_team_name: null,
      champion_status: "needs_review",
      champion_source: null,
      champion_wikidata_qid: null,
      champion_poll_started_at: expiredStartedAt,
      champion_next_poll_at: null,
      champion_poll_attempts: 12,
      created_at: expiredStartedAt,
      updated_at: expiredStartedAt,
    });

    const service = new AdminLeagueSeasonsService(repo);
    const outcome = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2025",
      { champion_team_name: null, reason: "重置超时的自动封冠状态" },
      NOW,
    );

    expect(outcome.league_season.champion_poll_started_at).toBeNull();
    expect(outcome.league_season.champion_poll_attempts).toBe(0);
    expect(outcome.league_season).toMatchObject({
      champion_team_name: null,
      champion_source: null,
      champion_status: "none",
      champion_wikidata_qid: null,
      champion_poll_started_at: null,
      champion_next_poll_at: null,
      champion_poll_attempts: 0,
    });

    const stored = (await repo.leagueSeasons.findByKey(LeagueId.ChineseSuperLeague, "2025"))!;
    expect(stored.champion_poll_started_at).toBeNull();
    expect(stored.champion_poll_attempts).toBe(0);
    expect(planChampionPoll(stored, NOW)).toEqual({ action: "query" });
    expect(applyChampionPollResult(stored, null, NOW)).toMatchObject({
      champion_status: "polling",
      champion_poll_started_at: NOW,
      champion_poll_attempts: 1,
      champion_next_poll_at: new Date(NOW.getTime() + 10 * 60 * 1000),
    });
  });

  async function seedCslScheduleWithPostponed(
    repo: InMemoryRepository,
    baseKickoff: Date,
    postponedKickoff: Date,
    postponedOverrides: Partial<Match> & { replaced_by?: string | null } = {},
  ) {
    const teamIds = Array.from({ length: 16 }, (_, index) => `team${index}`);
    await repo.seasonTeams.upsertMany(teamIds.map((teamId) => ({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2026",
      team_id: teamId,
      source: "manual" as const,
      provider: null,
      provider_team_id: null,
      created_at: baseKickoff,
      updated_at: baseKickoff,
    })));
    for (let home = 0; home < 16; home++) {
      for (let away = 0; away < 16; away++) {
        if (home === away) continue;
        const isPostponed = home === 15 && away === 14;
        const kickoff = isPostponed ? postponedKickoff : baseKickoff;
        await repo.matches.insert({
          schema_version: SCHEMA_VERSION,
          match_id: `${home}-${away}`,
          canonical_match_id: `${home}-${away}`,
          superseded_by: null,
          league_id: LeagueId.ChineseSuperLeague,
          season_id: "2026",
          round_id: `${home}-${away}`,
          home_team_id: `team${home}`,
          away_team_id: `team${away}`,
          kickoff_at: kickoff,
          kickoff_confirmed: true,
          prediction_deadline_at: kickoff,
          prediction_closed_at: null,
          period_anchor_at: null,
          match_status: isPostponed ? MatchStatus.Postponed : MatchStatus.Finished,
          settlement_status: isPostponed ? SettlementStatus.Pending : SettlementStatus.Settled,
          regular_home_score: isPostponed ? null : 1,
          regular_away_score: isPostponed ? null : 0,
          extra_home_score: null,
          extra_away_score: null,
          penalty_home_score: null,
          penalty_away_score: null,
          result_version: isPostponed ? 0 : 1,
          settled_result_version: isPostponed ? 0 : 1,
          result_source: isPostponed ? null : "provider",
          scoring_rule_version: "scoring_v1",
          finish_detected_at: isPostponed ? null : baseKickoff,
          settled_at: isPostponed ? null : baseKickoff,
          created_at: baseKickoff,
          updated_at: baseKickoff,
          ...(isPostponed ? postponedOverrides : {}),
        } as Match);
      }
    }
  }

  it("问题 4：双循环联赛延期场已过 7 日时重算保持 completed 与 wikidata 冠军，7 日内则重开为 open 并清非人工冠军", async () => {
    const repo = await seedRepo();
    const baseKickoff = new Date("2026-11-01T12:00:00Z");
    const postponedKickoff = new Date("2026-11-10T12:00:00Z");
    const after7Days = new Date(postponedKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS + 60_000);
    const within7Days = new Date(postponedKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS - 60_000);

    await seedCslScheduleWithPostponed(repo, baseKickoff, postponedKickoff);
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "locked",
      completion_status: "completed",
      season_phase_state: "completed",
      completion_confirmed_at: after7Days,
      reopened_at: null,
      reopen_count: 0,
      ended_at: baseKickoff,
      manual_override: null,
      champion_team_name: "上海海港",
      champion_status: "confirmed",
      champion_source: "wikidata",
      champion_wikidata_qid: "Q12345",
      champion_poll_started_at: after7Days,
      champion_next_poll_at: null,
      champion_poll_attempts: 1,
      created_at: baseKickoff,
      updated_at: after7Days,
    });

    const service = new AdminLeagueSeasonsService(repo);

    // 1. 已过 7 日且原本 manual_override: null：重算仍为 completed，不打回 open，保留 wikidata 冠军
    await expect(
      service.updateLeagueSeason(
        ADMIN_OPENID,
        LeagueId.ChineseSuperLeague,
        "2026",
        { manual_completed: false, reason: "不传队名保存不打回 open" },
        after7Days,
      ),
    ).rejects.toMatchObject({ code: "LEAGUE_SEASON_UNCHANGED" });
    expect(await repo.leagueSeasons.findByKey(LeagueId.ChineseSuperLeague, "2026")).toMatchObject({
      completion_status: "completed",
      champion_source: "wikidata",
      champion_team_name: "上海海港",
      manual_override: null,
    });
    expect(
      ((await repo.matches.findById("15-14")) as (Match & { season_deadline_exceeded?: boolean }) | null)
        ?.season_deadline_exceeded,
    ).toBeUndefined();

    // 2. 已过 7 日且从人工确认收官取消：重算保持 completed，取消 manual_override 并保留 wikidata 冠军
    const current = (await repo.leagueSeasons.findByKey(LeagueId.ChineseSuperLeague, "2026"))!;
    await repo.leagueSeasons.update({
      ...current,
      manual_override: { confirmed_by: ADMIN_ID, confirmed_at: baseKickoff, evidence: "临时人工收官" },
    });
    const cancelledOverride = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      { manual_completed: false, reason: "取消人工收官交由 7 日豁免判定" },
      new Date(after7Days.getTime() + 60_000),
    );
    expect(cancelledOverride.league_season).toMatchObject({
      completion_status: "completed",
      season_phase_state: "completed",
      manual_override: null,
      champion_source: "wikidata",
      champion_status: "confirmed",
      champion_team_name: "上海海港",
    });

    // 3. 同一赛程但 now 还在 7 日内：重算为 open 并清掉非人工冠军
    const reopened = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      { manual_completed: false, reason: "7 日内重算回 open" },
      within7Days,
    );
    expect(reopened.league_season).toMatchObject({
      completion_status: "open",
      season_phase_state: "open",
      manual_override: null,
      champion_status: "none",
      champion_team_name: null,
      champion_source: null,
      champion_wikidata_qid: null,
      champion_poll_started_at: null,
      champion_next_poll_at: null,
      champion_poll_attempts: 0,
    });
  });

  it("问题 4：尚无赛季行时插入前推算也走 7 日延期豁免", async () => {
    const repo = await seedRepo();
    const baseKickoff = new Date("2026-11-01T12:00:00Z");
    const postponedKickoff = new Date("2026-11-10T12:00:00Z");
    const after7Days = new Date(postponedKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS + 60_000);

    await seedCslScheduleWithPostponed(repo, baseKickoff, postponedKickoff);
    const service = new AdminLeagueSeasonsService(repo);
    const outcome = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      { champion_team_name: "上海海港", reason: "首次插入并设置冠军" },
      after7Days,
    );

    expect(outcome.league_season).toMatchObject({
      completion_status: "completed",
      season_phase_state: "completed",
      champion_team_name: "上海海港",
      champion_source: "manual",
    });
  });

  it("问题 4：杯赛决赛未确认时，即便存在已过 7 日的延期场，manual_completed: false 仍为 open", async () => {
    const repo = await seedRepo();
    const baseKickoff = new Date("2026-11-01T12:00:00Z");
    const after7Days = new Date(baseKickoff.getTime() + POSTPONED_SEASON_DEADLINE_GRACE_MS + 60_000);

    await repo.seasonTeams.upsertMany(["t1", "t2"].map((teamId) => ({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      team_id: teamId,
      source: "manual" as const,
      provider: null,
      provider_team_id: null,
      created_at: baseKickoff,
      updated_at: baseKickoff,
    })));
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: "fa-postponed",
      canonical_match_id: "fa-postponed",
      superseded_by: null,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      round_id: "semi-final",
      home_team_id: "t1",
      away_team_id: "t2",
      kickoff_at: baseKickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: baseKickoff,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Postponed,
      settlement_status: SettlementStatus.Pending,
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
      created_at: baseKickoff,
      updated_at: baseKickoff,
    });
    await repo.matches.insert({
      schema_version: SCHEMA_VERSION,
      match_id: "fa-final",
      canonical_match_id: "fa-final",
      superseded_by: null,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      round_id: "final",
      round_name: "Final",
      stage: "final",
      home_team_id: "t1",
      away_team_id: "t2",
      kickoff_at: baseKickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: baseKickoff,
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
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
      created_at: baseKickoff,
      updated_at: baseKickoff,
    });
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.FaCup,
      season_id: "2026_2027",
      format: { kind: "custom", team_count: 0, round_count: 0 },
      schedule_status: "locked",
      completion_status: "completed",
      season_phase_state: "completed",
      completion_confirmed_at: baseKickoff,
      reopened_at: null,
      reopen_count: 0,
      ended_at: baseKickoff,
      manual_override: { confirmed_by: ADMIN_ID, confirmed_at: baseKickoff, evidence: "手动收官" },
      champion_team_name: null,
      champion_status: "none",
      champion_source: null,
      created_at: baseKickoff,
      updated_at: baseKickoff,
    });

    const service = new AdminLeagueSeasonsService(repo);
    const outcome = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.FaCup,
      "2026_2027",
      { manual_completed: false, reason: "取消手动收官交由决赛判定" },
      after7Days,
    );

    expect(outcome.league_season).toMatchObject({
      completion_status: "open",
      season_phase_state: "open",
      manual_override: null,
    });
  });

  it("问题 4：延期场有非空 replaced_by 且未过 7 日时，后台重算仍可 completed", async () => {
    const repo = await seedRepo();
    const baseKickoff = new Date("2026-11-01T12:00:00Z");
    const postponedKickoff = new Date("2026-11-10T12:00:00Z");
    const within7Days = new Date(postponedKickoff.getTime() + 2 * 24 * 60 * 60 * 1000);

    await seedCslScheduleWithPostponed(repo, baseKickoff, postponedKickoff, {
      replaced_by: "replacement-match",
    });
    await repo.leagueSeasons.insert({
      schema_version: SCHEMA_VERSION,
      league_id: LeagueId.ChineseSuperLeague,
      season_id: "2026",
      format: { kind: "double_round_robin", team_count: 16, round_count: 30 },
      schedule_status: "locked",
      completion_status: "completed",
      season_phase_state: "completed",
      completion_confirmed_at: baseKickoff,
      reopened_at: null,
      reopen_count: 0,
      ended_at: baseKickoff,
      manual_override: { confirmed_by: ADMIN_ID, confirmed_at: baseKickoff, evidence: "临时人工收官" },
      champion_team_name: "上海海港",
      champion_status: "confirmed",
      champion_source: "wikidata",
      created_at: baseKickoff,
      updated_at: baseKickoff,
    });

    const service = new AdminLeagueSeasonsService(repo);
    const outcome = await service.updateLeagueSeason(
      ADMIN_OPENID,
      LeagueId.ChineseSuperLeague,
      "2026",
      { manual_completed: false, reason: "有 replaced_by 取消人工收官" },
      within7Days,
    );

    expect(outcome.league_season).toMatchObject({
      completion_status: "completed",
      season_phase_state: "completed",
      manual_override: null,
      champion_source: "wikidata",
      champion_team_name: "上海海港",
    });
  });
});
