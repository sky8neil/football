import { describe, expect, it, vi } from "vitest";
import {
  AdminRole,
  AdminStatus,
  AdminAuditAction,
  MatchStatus,
  SettlementStatus,
} from "../domain/enums.js";
import type { Admin, Match } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { AdminManualMatchControlService } from "./manual-match-control.js";
import { applyMatchPollSchedule } from "./match-poll-apply.js";
import { AnomalyEvaluationService } from "./anomaly-evaluation.js";

const NOW = new Date("2026-12-03T14:49:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000010";
const ADMIN_OPENID = "admin-openid";

function makeAdmin(): Admin {
  return {
    schema_version: 1,
    admin_id: "00000000-0000-4000-8000-000000000001",
    openid: ADMIN_OPENID,
    status: AdminStatus.Active,
    role: AdminRole.Admin,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    canonical_match_id: MATCH_ID,
    superseded_by: null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "14",
    home_team_id: "00000000-0000-4000-8000-000000000011",
    away_team_id: "00000000-0000-4000-8000-000000000012",
    kickoff_at: new Date("2026-12-03T15:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-12-03T14:50:00.000Z"),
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
    ...overrides,
  };
}

async function seed(match: Match = makeMatch()): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  await repo.admins.insert(makeAdmin());
  await repo.matches.insert(match);
  return repo;
}

describe("AdminManualMatchControlService", () => {
  it("顺延 scheduled 开球时间并自动重算预测截止，写入手动模式与审计", async () => {
    const repo = await seed();
    const service = new AdminManualMatchControlService(repo);
    const newKickoff = new Date("2026-12-03T15:30:00.000Z");
    const outcome = await service.setManualControl(
      ADMIN_OPENID,
      MATCH_ID,
      { match_status: "scheduled", kickoff_at: newKickoff, reason: "官方推迟 30 分钟" },
      NOW,
    );

    expect(outcome.match.control_mode).toBe("manual");
    expect(outcome.match.match_status).toBe(MatchStatus.Scheduled);
    expect(outcome.match.kickoff_at.getTime()).toBe(newKickoff.getTime());
    expect(outcome.match.prediction_deadline_at?.getTime()).toBe(
      newKickoff.getTime() - 10 * 60_000,
    );
    expect(outcome.match.prediction_closed_at).toBeNull();
    expect(outcome.match.manual_control?.reason).toBe("官方推迟 30 分钟");

    const logs = await repo.adminAuditLogs.findByEntity("match", MATCH_ID);
    expect(logs.some((log) => log.action === AdminAuditAction.ManualMatchControl)).toBe(true);
  });

  it("postponed 不因旧截止墙钟自动封盘", async () => {
    const repo = await seed(
      makeMatch({
        kickoff_at: new Date("2026-12-03T14:00:00.000Z"),
        prediction_deadline_at: new Date("2026-12-03T13:50:00.000Z"),
        prediction_closed_at: null,
      }),
    );
    const service = new AdminManualMatchControlService(repo);
    const outcome = await service.setManualControl(
      ADMIN_OPENID,
      MATCH_ID,
      { match_status: "postponed", reason: "官方公告延期待定" },
      NOW,
    );
    expect(outcome.match.match_status).toBe(MatchStatus.Postponed);
    expect(outcome.match.prediction_closed_at).toBeNull();
    expect(outcome.match.next_poll_at?.getTime()).toBe(NOW.getTime() + 3 * 60_000);
  });

  it("live 立即封盘并写入 period_anchor_at", async () => {
    const repo = await seed();
    const service = new AdminManualMatchControlService(repo);
    const outcome = await service.setManualControl(
      ADMIN_OPENID,
      MATCH_ID,
      { match_status: "live", reason: "已开球但 API 未更新" },
      NOW,
    );
    expect(outcome.match.match_status).toBe(MatchStatus.Live);
    expect(outcome.match.prediction_closed_at?.getTime()).toBe(NOW.getTime());
    expect(outcome.match.period_anchor_at?.getTime()).toBe(
      new Date("2026-12-03T15:00:00.000Z").getTime(),
    );
  });

  it("cancelled 联动 settlement_status=voided 且停止轮询", async () => {
    const repo = await seed();
    const service = new AdminManualMatchControlService(repo);
    const outcome = await service.setManualControl(
      ADMIN_OPENID,
      MATCH_ID,
      { match_status: "cancelled", reason: "官方取消" },
      NOW,
    );
    expect(outcome.match.match_status).toBe(MatchStatus.Cancelled);
    expect(outcome.match.settlement_status).toBe(SettlementStatus.Voided);
    expect(outcome.match.next_poll_at).toBeNull();
  });

  it("拒绝 finished、已结算与已被替代场次", async () => {
    const service = new AdminManualMatchControlService(await seed(makeMatch({ match_status: MatchStatus.Finished })));
    await expect(
      service.setManualControl(ADMIN_OPENID, MATCH_ID, { match_status: "scheduled", reason: "x" }, NOW),
    ).rejects.toMatchObject({ code: "MATCH_STATE_CONFLICT" });

    const settled = new AdminManualMatchControlService(
      await seed(makeMatch({ settlement_status: SettlementStatus.Settled })),
    );
    await expect(
      settled.setManualControl(ADMIN_OPENID, MATCH_ID, { match_status: "live", reason: "x" }, NOW),
    ).rejects.toMatchObject({ code: "MATCH_STATE_CONFLICT" });

    const supersededRepo = await seed();
    const targetId = "00000000-0000-4000-8000-000000000098";
    await supersededRepo.matches.insert(
      makeMatch({ match_id: targetId, canonical_match_id: MATCH_ID }),
    );
    await supersededRepo.matches.update({
      ...(await supersededRepo.matches.findById(MATCH_ID))!,
      superseded_by: targetId,
    });
    const superseded = new AdminManualMatchControlService(supersededRepo);
    await expect(
      superseded.setManualControl(ADMIN_OPENID, MATCH_ID, { match_status: "live", reason: "x" }, NOW),
    ).rejects.toMatchObject({ code: "MATCH_STATE_CONFLICT" });
  });

  it("reopen_prediction 仅在所有护栏满足时允许，并记录前后值", async () => {
    const closedAt = new Date("2026-12-03T13:50:00.000Z");
    const repo = await seed(makeMatch({ prediction_closed_at: closedAt }));
    const service = new AdminManualMatchControlService(repo);
    const newKickoff = new Date("2026-12-03T16:00:00.000Z");
    const outcome = await service.setManualControl(
      ADMIN_OPENID,
      MATCH_ID,
      {
        match_status: "scheduled",
        kickoff_at: newKickoff,
        reopen_prediction: true,
        reason: "推迟至 00:00，重新开放预测",
      },
      NOW,
    );
    expect(outcome.match.prediction_closed_at).toBeNull();
    expect(outcome.match.prediction_deadline_at?.getTime()).toBe(
      newKickoff.getTime() - 10 * 60_000,
    );
    const logs = await repo.adminAuditLogs.findByEntity("match", MATCH_ID);
    const log = logs.find((item) => item.action === AdminAuditAction.ManualMatchControl);
    expect(log?.new_value).toMatchObject({
      reopened_prediction: true,
      new_prediction_closed_at: null,
    });

    const scoredRepo = await seed(
      makeMatch({ prediction_closed_at: closedAt, result_version: 1 }),
    );
    const scored = new AdminManualMatchControlService(scoredRepo);
    await expect(
      scored.setManualControl(
        ADMIN_OPENID,
        MATCH_ID,
        {
          match_status: "scheduled",
          kickoff_at: newKickoff,
          reopen_prediction: true,
          reason: "x",
        },
        NOW,
      ),
    ).rejects.toMatchObject({ code: "PREDICTION_REOPEN_FORBIDDEN" });
  });

  it("已作废场次拒绝切回自动，避免无限轮询", async () => {
    const repo = await seed(
      makeMatch({
        control_mode: "manual",
        match_status: MatchStatus.Cancelled,
        settlement_status: SettlementStatus.Voided,
      }),
    );
    const service = new AdminManualMatchControlService(repo);
    await expect(
      service.resumeAuto(ADMIN_OPENID, MATCH_ID, "切回", NOW),
    ).rejects.toMatchObject({ code: "MATCH_STATE_CONFLICT" });
  });

  it("切回自动写入 resume_match_auto 审计并返回即时同步结果", async () => {
    const repo = await seed(
      makeMatch({ control_mode: "manual", match_status: MatchStatus.Postponed }),
    );
    const syncMatchNow = vi.fn(async () => ({
      status: "applied" as const,
      provider: "bsd",
      observed_match_status: MatchStatus.Live,
      message: "已同步",
    }));
    const service = new AdminManualMatchControlService(repo, syncMatchNow);
    const outcome = await service.resumeAuto(ADMIN_OPENID, MATCH_ID, "API 已恢复", NOW);

    expect(outcome.match.control_mode).toBe("auto");
    expect(outcome.immediate_sync.status).toBe("applied");
    expect(syncMatchNow).toHaveBeenCalledWith(MATCH_ID, NOW);
    const logs = await repo.adminAuditLogs.findByEntity("match", MATCH_ID);
    expect(logs.some((log) => log.action === AdminAuditAction.ResumeMatchAuto)).toBe(true);
  });

  it("手动接管时把手动退避计数重置为 0", async () => {
    const repo = await seed(
      makeMatch({ control_mode: "manual", manual_poll_unchanged_count: 5 }),
    );
    const service = new AdminManualMatchControlService(repo);
    const outcome = await service.setManualControl(
      ADMIN_OPENID,
      MATCH_ID,
      { match_status: "scheduled", reason: "重新接管" },
      NOW,
    );
    expect(outcome.match.manual_poll_unchanged_count).toBe(0);
    expect((await repo.matches.findById(MATCH_ID))?.manual_poll_unchanged_count).toBe(0);
  });

  it("切回自动时把手动退避计数重置为 0", async () => {
    const repo = await seed(
      makeMatch({
        control_mode: "manual",
        match_status: MatchStatus.Postponed,
        manual_poll_unchanged_count: 4,
      }),
    );
    const service = new AdminManualMatchControlService(repo);
    const outcome = await service.resumeAuto(ADMIN_OPENID, MATCH_ID, "切回自动", NOW);
    expect(outcome.match.manual_poll_unchanged_count).toBe(0);
    expect((await repo.matches.findById(MATCH_ID))?.manual_poll_unchanged_count).toBe(0);
  });

  it("即时同步失败时降级 deferred 且不回滚切回自动", async () => {
    const repo = await seed(makeMatch({ control_mode: "manual" }));
    const service = new AdminManualMatchControlService(repo, async () => {
      throw new Error("timeout");
    });
    const outcome = await service.resumeAuto(ADMIN_OPENID, MATCH_ID, "切回", NOW);
    expect(outcome.match.control_mode).toBe("auto");
    expect(outcome.immediate_sync.status).toBe("deferred");
  });
});

describe("manual control isolation", () => {
  it("手动模式轮询只刷新 provider_last_observed，不覆盖比赛状态", async () => {
    const repo = await seed(makeMatch({ control_mode: "manual", match_status: MatchStatus.Postponed }));
    const match = (await repo.matches.findById(MATCH_ID))!;
    const change = await applyMatchPollSchedule(
      repo,
      match,
      {
        match_status: MatchStatus.Live,
        live_phase: "second_half",
        display_minute: 60,
        status_code: "2H",
        provider: "bsd",
        regular_home_score: 1,
        regular_away_score: 0,
      },
      NOW,
      async () => match,
    );

    const persisted = (await repo.matches.findById(MATCH_ID))!;
    expect(persisted.match_status).toBe(MatchStatus.Postponed);
    expect(persisted.live_phase).toBeUndefined();
    expect(persisted.provider_last_observed?.match_status).toBe(MatchStatus.Live);
    expect(persisted.provider_last_observed?.display_minute).toBe(60);
    expect(change.next_poll_at?.getTime()).toBe(NOW.getTime() + 3 * 60_000);
  });

  it("手动模式下异常评估抑制超时告警", async () => {
    const repo = await seed(makeMatch({ control_mode: "manual", match_status: MatchStatus.Live }));
    const service = new AnomalyEvaluationService(repo);
    const outcome = await service.evaluate(MATCH_ID, null, NOW);
    for (const item of outcome.results) {
      expect(item.result.kind === "created" || item.result.anomaly === null).toBe(true);
      if (item.result.kind !== "unchanged") {
        expect(item.result.anomaly.blocking).toBe(false);
      }
    }
  });
});
