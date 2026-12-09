import { describe, expect, it } from "vitest";
import {
  AnomalyStatus,
  AnomalyType,
  MatchStatus,
  Provider,
  SettlementStatus,
} from "../domain/enums.js";
import type {
  Match,
  MatchProviderMapping,
  Prediction,
  Team,
  TeamProviderMapping,
} from "../domain/types.js";
import { newUuid } from "../domain/ids.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import type { NormalizedFixture } from "../provider/fixture-mapper.js";
import { ProviderStatusSyncService } from "./provider-status-sync.js";

const FIRST_NOW = new Date("2026-08-09T00:00:00.000Z");
const LIVE_NOW = new Date("2026-08-09T01:00:00.000Z");
const LIVE_NOW_LATER = new Date("2026-08-09T01:03:00.000Z");
const SECOND_NOW = new Date("2026-08-09T00:03:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000010";
const PROVIDER_MATCH_ID = "1100001";
const PROVIDER_HOME_TEAM_ID = "40";
const PROVIDER_AWAY_TEAM_ID = "41";
const CHANGED_PROVIDER_HOME_TEAM_ID = "42";
const CHANGED_PROVIDER_AWAY_TEAM_ID = "43";

function makeMatch(overrides: Partial<Match> = {}): Match {
  const kickoffAt = new Date("2026-08-09T01:00:00.000Z");
  const canonicalMatchIdentity = overrides.match_id ?? (MATCH_ID);
  return {
    schema_version: 1,
    match_id: canonicalMatchIdentity,
    canonical_match_id: overrides.canonical_match_id ?? canonicalMatchIdentity,
    superseded_by: overrides.superseded_by ?? null,
    league_id: "premier_league",
    season_id: "2026_2027",
    round_id: "01",
    home_team_id: newUuid(),
    away_team_id: newUuid(),
    kickoff_at: kickoffAt,
    kickoff_confirmed: true,
    prediction_deadline_at: new Date(kickoffAt.getTime() - 10 * 60 * 1000),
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
    created_at: FIRST_NOW,
    updated_at: FIRST_NOW,
    ...overrides,
  };
}

function makeMapping(): MatchProviderMapping {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    provider: Provider.ApiFootball,
    provider_match_id: PROVIDER_MATCH_ID,
    created_at: FIRST_NOW,
    updated_at: FIRST_NOW,
  };
}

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
    created_at: FIRST_NOW,
    updated_at: FIRST_NOW,
  };
}

function makeTeamMapping(teamId: string, providerTeamId: string): TeamProviderMapping {
  return {
    schema_version: 1,
    team_id: teamId,
    provider: Provider.ApiFootball,
    provider_team_id: providerTeamId,
    created_at: FIRST_NOW,
    updated_at: FIRST_NOW,
  };
}

function makePrediction(matchId: string): Prediction {
  return {
    schema_version: 1,
    prediction_id: newUuid(),
    user_id: newUuid(),
    match_id: matchId,
    canonical_match_id: matchId,
    idempotency_key: newUuid(),
    pred_home_score: 1,
    pred_away_score: 0,
    derived_result: "HOME",
    submitted_at: FIRST_NOW,
    scoring_rule_version: "scoring_v1",
    match_score: null,
    wdl_hit: null,
    exact_hit: null,
    applied_result_version: 0,
    created_at: FIRST_NOW,
    updated_at: FIRST_NOW,
  };
}

function makeFixture(overrides: Partial<NormalizedFixture> = {}): NormalizedFixture {
  return {
    providerMatchId: PROVIDER_MATCH_ID,
    leagueProviderId: "39",
    season: "2026",
    round: "Round 1",
    homeTeamProviderId: PROVIDER_HOME_TEAM_ID,
    awayTeamProviderId: PROVIDER_AWAY_TEAM_ID,
    kickoffAt: new Date("2026-08-09T01:00:00.000Z"),
    kickoffConfirmed: true,
    kickoffDeltaMs: 0,
    status: { kind: "live" },
    fulltime: null,
    rawStatus: "1H",
    ...overrides,
  };
}

function makePostponedFixture(
  overrides: Partial<NormalizedFixture> = {},
): NormalizedFixture {
  return {
    ...makeFixture(),
    status: { kind: "postponed" },
    rawStatus: "PST",
    ...overrides,
  };
}

function makeCancelledFixture(): NormalizedFixture {
  return {
    ...makeFixture(),
    status: { kind: "cancelled" },
    rawStatus: "CANC",
  };
}

function makeAbandonedFixture(): NormalizedFixture {
  return {
    ...makeFixture(),
    status: { kind: "abandoned" },
    rawStatus: "ABD",
  };
}

async function setup(match = makeMatch()) {
  const repo = new InMemoryRepository();
  await repo.matches.insert(match);
  await repo.matchProviderMappings.insert(makeMapping());
  return { repo, match };
}

function withSettlementWriteGuard(
  repo: InMemoryRepository,
  writes: Array<{ kind: "update" | "updateSettlementStatus"; value: Partial<Match> }>,
): AppRepository {
  const guardedRepo = Object.create(repo) as AppRepository;
  Object.defineProperty(guardedRepo, "withTransaction", {
    value: <T>(fn: (tx: UnitOfWork) => Promise<T>) =>
      repo.withTransaction((tx) =>
        {
          const guardedTx = Object.create(tx) as UnitOfWork;
          Object.defineProperty(guardedTx, "matches", {
            value: {
              ...tx.matches,
              update: async (updated: Match) => {
                const current = await tx.matches.findById(updated.match_id);
                if (current !== null && current.settlement_status !== updated.settlement_status) {
                  throw new Error("raw settlement_status update");
                }
                writes.push({ kind: "update", value: updated });
                return tx.matches.update(updated);
              },
              updateSettlementStatus: async (
                matchId: string,
                status: Match["settlement_status"],
                updatedAt: Date,
              ) => {
                writes.push({
                  kind: "updateSettlementStatus",
                  value: { match_id: matchId, settlement_status: status, updated_at: updatedAt },
                });
                return tx.matches.updateSettlementStatus(matchId, status, updatedAt);
              },
            },
          });
          return fn(guardedTx);
        },
      ),
  });
  return guardedRepo;
}

describe("ProviderStatusSyncService", () => {
  it("旧来源 ID 的状态更新落到有效记录", async () => {
    const { repo, match } = await setup();
    const effectiveId = newUuid();
    await repo.matches.insert({ ...match, match_id: effectiveId });
    await repo.matches.update({ ...match, superseded_by: effectiveId });
    const outcome = await new ProviderStatusSyncService(repo).applyLiveFixture(makeFixture(), {}, LIVE_NOW);
    expect(outcome).toMatchObject({ kind: "applied", match_id: effectiveId });
    expect(await repo.matches.findById(effectiveId)).toMatchObject({ match_status: MatchStatus.Live });
    expect(await repo.matches.findById(MATCH_ID)).toEqual({ ...match, superseded_by: effectiveId });
  });
  it("无效 server_now 在 scheduled 状态同步前 Fail Closed", async () => {
    const { repo, match } = await setup();
    const invalidNow = new Date(Number.NaN);

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: new Date("2026-08-09T02:00:00.000Z"),
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture" },
        invalidNow,
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { field: "server_now" },
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(match);
  });

  it("N128 scheduled 响应不完整时保留已有可信字段，不清为 null", async () => {
    const { repo, match } = await setup();
    const incompleteFixture = makeFixture({
      kickoffAt: null,
      kickoffConfirmed: false,
      status: { kind: MatchStatus.Scheduled, kickoffConfirmed: false },
      rawStatus: "TBD",
    });

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        incompleteFixture,
        { fixture: { id: Number(PROVIDER_MATCH_ID), status: "TBD" } },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "failed",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(match);
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderDataInvalid}`))
      .resolves.toMatchObject({
        status: AnomalyStatus.Open,
        blocking: false,
        details: {
          provider_match_id: PROVIDER_MATCH_ID,
          provider_status: "TBD",
          field: "kickoff",
        },
      });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "provider_error",
        payload: { fixture: { id: Number(PROVIDER_MATCH_ID), status: "TBD" } },
      }),
    ]);
  });

  it("scheduled 观察更新未开赛比赛的 kickoff、确认标记和 prediction deadline", async () => {
    const { repo, match } = await setup();
    const kickoffAt = new Date("2026-08-09T02:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt,
          kickoffConfirmed: true,
          status: { kind: "scheduled", kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture" },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      ...match,
      kickoff_at: kickoffAt,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-09T01:50:00.000Z"),
      prediction_closed_at: null,
      match_status: MatchStatus.Scheduled,
      updated_at: FIRST_NOW,
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "kickoff_changed",
        payload: { provider: "fixture" },
      }),
    ]);
  });

  it("延期后重新 scheduled 时保留已关闭的旧 deadline", async () => {
    const oldDeadline = new Date("2026-08-09T00:50:00.000Z");
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Postponed,
        prediction_deadline_at: oldDeadline,
        prediction_closed_at: oldDeadline,
      }),
    );
    const kickoffAt = new Date("2026-08-09T03:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt,
          status: { kind: "scheduled", kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        new Date("2026-08-09T02:00:00.000Z"),
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      kickoff_at: kickoffAt,
      match_status: MatchStatus.Scheduled,
      prediction_deadline_at: oldDeadline,
      prediction_closed_at: oldDeadline,
    });
  });

  it("延期信息在旧 deadline 之后到达时先关闭旧 deadline 再更新 kickoff", async () => {
    const oldDeadline = new Date("2026-08-09T00:50:00.000Z");
    const { repo } = await setup(
      makeMatch({
        prediction_deadline_at: oldDeadline,
        prediction_closed_at: null,
      }),
    );
    const kickoffAt = new Date("2026-08-09T03:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt,
          status: { kind: "scheduled", kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        new Date("2026-08-09T01:00:00.000Z"),
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      kickoff_at: kickoffAt,
      prediction_deadline_at: oldDeadline,
      prediction_closed_at: oldDeadline,
    });
  });

  it("period anchor 已冻结后收到 kickoff 变化时保持事实并记录 blocking conflict", async () => {
    const anchor = new Date("2026-08-09T01:00:00.000Z");
    const { repo, match } = await setup(
      makeMatch({
        match_status: MatchStatus.Live,
        period_anchor_at: anchor,
        kickoff_at: anchor,
      }),
    );
    const changedKickoff = new Date("2026-08-09T02:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyLiveFixture(
        makeFixture({ kickoffAt: changedKickoff }),
        { provider: "fixture", changed_kickoff: true },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Live,
      anomaly_type: AnomalyType.KickoffChangeAfterAnchor,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(match);
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.KickoffChangeAfterAnchor}`))
      .resolves.toMatchObject({
        blocking: true,
        status: AnomalyStatus.Open,
        details: expect.objectContaining({
          current_match_status: MatchStatus.Live,
          provider_kickoff_at: changedKickoff.toISOString(),
        }),
      });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "provider_conflict",
        payload: { provider: "fixture", changed_kickoff: true },
      }),
    ]);
  });

  it("scheduled 的 period anchor 冻结后 kickoff 变化也使用专用 anomaly", async () => {
    const anchor = new Date("2026-08-09T01:00:00.000Z");
    const { repo, match } = await setup(
      makeMatch({
        period_anchor_at: anchor,
        kickoff_at: anchor,
      }),
    );
    const changedKickoff = new Date("2026-08-09T02:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: changedKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
        }),
        { provider: "fixture", changed_kickoff: true },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
      anomaly_type: AnomalyType.KickoffChangeAfterAnchor,
    });

    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.KickoffChangeAfterAnchor}`),
    ).resolves.toMatchObject({ blocking: true, status: AnomalyStatus.Open });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(match);
  });

  it("scheduled 且无 prediction 时允许按 Provider mapping 更新主客队", async () => {
    const { repo, match } = await setup();
    const nextHomeTeamId = newUuid();
    const nextAwayTeamId = newUuid();
    await repo.teams.insert(makeTeam(nextHomeTeamId));
    await repo.teams.insert(makeTeam(nextAwayTeamId));
    await repo.teamProviderMappings.insert(
      makeTeamMapping(nextHomeTeamId, CHANGED_PROVIDER_HOME_TEAM_ID),
    );
    await repo.teamProviderMappings.insert(
      makeTeamMapping(nextAwayTeamId, CHANGED_PROVIDER_AWAY_TEAM_ID),
    );

    await expect(
      new ProviderStatusSyncService(repo).applyTeamChange(
        makeFixture({
          homeTeamProviderId: CHANGED_PROVIDER_HOME_TEAM_ID,
          awayTeamProviderId: CHANGED_PROVIDER_AWAY_TEAM_ID,
          status: { kind: "scheduled", kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture" },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      home_team_id: nextHomeTeamId,
      away_team_id: nextAwayTeamId,
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      ...match,
      home_team_id: nextHomeTeamId,
      away_team_id: nextAwayTeamId,
      updated_at: FIRST_NOW,
    });
  });

  it("存在 prediction 时拒绝覆盖主客队并记录 blocking anomaly 与冲突快照", async () => {
    const { repo, match } = await setup();
    const nextHomeTeamId = newUuid();
    const nextAwayTeamId = newUuid();
    await repo.teams.insert(makeTeam(nextHomeTeamId));
    await repo.teams.insert(makeTeam(nextAwayTeamId));
    await repo.teamProviderMappings.insert(
      makeTeamMapping(nextHomeTeamId, CHANGED_PROVIDER_HOME_TEAM_ID),
    );
    await repo.teamProviderMappings.insert(
      makeTeamMapping(nextAwayTeamId, CHANGED_PROVIDER_AWAY_TEAM_ID),
    );
    await repo.predictions.insert(makePrediction(MATCH_ID));

    await expect(
      new ProviderStatusSyncService(repo).applyTeamChange(
        makeFixture({
          homeTeamProviderId: CHANGED_PROVIDER_HOME_TEAM_ID,
          awayTeamProviderId: CHANGED_PROVIDER_AWAY_TEAM_ID,
        }),
        { provider: "fixture", changed: true },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
      anomaly_type: AnomalyType.TeamChangeAfterPrediction,
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(match);
    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.TeamChangeAfterPrediction}`),
    ).resolves.toMatchObject({
      blocking: true,
      status: AnomalyStatus.Open,
      details: {
        provider_home_team_id: CHANGED_PROVIDER_HOME_TEAM_ID,
        provider_away_team_id: CHANGED_PROVIDER_AWAY_TEAM_ID,
        current_home_team_id: match.home_team_id,
        current_away_team_id: match.away_team_id,
      },
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "provider_conflict",
        payload: { provider: "fixture", changed: true },
      }),
    ]);
  });

  it("已开赛时即使没有 prediction 也拒绝覆盖主客队", async () => {
    const { repo } = await setup(makeMatch({ match_status: MatchStatus.Live }));
    const nextHomeTeamId = newUuid();
    const nextAwayTeamId = newUuid();
    await repo.teams.insert(makeTeam(nextHomeTeamId));
    await repo.teams.insert(makeTeam(nextAwayTeamId));
    await repo.teamProviderMappings.insert(
      makeTeamMapping(nextHomeTeamId, CHANGED_PROVIDER_HOME_TEAM_ID),
    );
    await repo.teamProviderMappings.insert(
      makeTeamMapping(nextAwayTeamId, CHANGED_PROVIDER_AWAY_TEAM_ID),
    );

    await expect(
      new ProviderStatusSyncService(repo).applyTeamChange(
        makeFixture({
          homeTeamProviderId: CHANGED_PROVIDER_HOME_TEAM_ID,
          awayTeamProviderId: CHANGED_PROVIDER_AWAY_TEAM_ID,
        }),
        {},
        FIRST_NOW,
      ),
    ).resolves.toMatchObject({
      kind: "conflict",
      anomaly_type: AnomalyType.TeamChangeAfterPrediction,
    });
  });

  it("截止前 scheduled -> postponed 时保留未关闭状态和原 deadline", async () => {
    const { repo, match } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyPostponedFixture(makePostponedFixture(), { provider: "fixture" }, FIRST_NOW),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      ...match,
      match_status: MatchStatus.Postponed,
      prediction_deadline_at: match.prediction_deadline_at,
      prediction_closed_at: null,
      period_anchor_at: null,
      updated_at: FIRST_NOW,
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "status_changed",
        payload: { provider: "fixture" },
      }),
    ]);
  });

  it("live -> abandoned 时清空 live_* 与 period_started_at", async () => {
    const { repo } = await setup(makeMatch({
      match_status: MatchStatus.Live,
      live_home_score: 1,
      live_away_score: 0,
      live_score_updated_at: FIRST_NOW,
      period_started_at: new Date(FIRST_NOW.getTime() - 20 * 60_000),
    }));
    const service = new ProviderStatusSyncService(repo);

    await service.applyAbandonedFixture(makeAbandonedFixture(), {}, FIRST_NOW);

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Abandoned,
      live_home_score: null,
      live_away_score: null,
      live_score_updated_at: null,
      period_started_at: null,
    });
  });

  it("延期时 anchor 未冻结且仍未关闭，可更新 kickoff 与新的 prediction deadline", async () => {
    const { repo } = await setup();
    const postponedKickoff = new Date("2026-08-09T03:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyPostponedFixture(
        makePostponedFixture({ kickoffAt: postponedKickoff }),
        { provider: "fixture", postponed: true },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      kickoff_at: postponedKickoff,
      kickoff_confirmed: true,
      prediction_deadline_at: new Date("2026-08-09T02:50:00.000Z"),
      prediction_closed_at: null,
      period_anchor_at: null,
      match_status: MatchStatus.Postponed,
    });
  });

  it("49.4 已 postponed 未关闭时，重复 postponed 观察不得因旧 deadline 自动写 closed_at", async () => {
    const oldDeadline = new Date("2026-08-09T00:50:00.000Z");
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Postponed,
        prediction_deadline_at: oldDeadline,
        prediction_closed_at: null,
      }),
    );
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyPostponedFixture(
        makePostponedFixture(),
        { repeated: true },
        new Date("2026-08-09T01:05:00.000Z"),
      ),
    ).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Postponed,
      prediction_deadline_at: oldDeadline,
      prediction_closed_at: null,
    });
  });

  it("截止后 scheduled -> postponed 时先永久关闭旧 deadline，重复观察保持幂等", async () => {
    const { repo, match } = await setup();
    const service = new ProviderStatusSyncService(repo);
    const afterDeadline = new Date("2026-08-09T00:55:00.000Z");

    await expect(
      service.applyPostponedFixture(makePostponedFixture(), {}, afterDeadline),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });
    await expect(
      service.applyPostponedFixture(
        makePostponedFixture(),
        { repeated: true },
        new Date("2026-08-09T01:05:00.000Z"),
      ),
    ).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Postponed,
      prediction_deadline_at: match.prediction_deadline_at,
      prediction_closed_at: match.prediction_deadline_at,
      updated_at: afterDeadline,
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toHaveLength(1);
  });

  it("5d 开球前 10 分钟报 live 时按闸门拦截：不切 live、不提前封盘，只留观测快照", async () => {
    const { repo } = await setup();
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: MATCH_ID,
      provider: Provider.FiveDollar,
      provider_match_id: PROVIDER_MATCH_ID,
      created_at: FIRST_NOW,
      updated_at: FIRST_NOW,
    });
    const service = new ProviderStatusSyncService(repo);
    const early = new Date("2026-08-09T00:50:00.000Z");

    await expect(
      service.applyLiveFixture(
        makeFixture({ provider: "5dollar" }),
        {},
        early,
      ),
    ).resolves.toMatchObject({
      kind: "unchanged",
      ignored: true,
      match_status: MatchStatus.Scheduled,
    });

    const stored = await repo.matches.findById(MATCH_ID);
    expect(stored?.match_status).toBe(MatchStatus.Scheduled);
    expect(stored?.prediction_closed_at).toBeNull();
    const snapshots = await repo.providerSnapshots.findByEntity("match", MATCH_ID);
    expect(snapshots[0]?.payload).toMatchObject({ ignored_reason: "live_before_kickoff" });
  });

  it("5d 开球前 2 分钟内报 live 时放行（容忍真实早开球）", async () => {
    const { repo } = await setup();
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: MATCH_ID,
      provider: Provider.FiveDollar,
      provider_match_id: PROVIDER_MATCH_ID,
      created_at: FIRST_NOW,
      updated_at: FIRST_NOW,
    });
    const service = new ProviderStatusSyncService(repo);
    const nearKickoff = new Date("2026-08-09T00:59:00.000Z");

    await expect(
      service.applyLiveFixture(
        makeFixture({ provider: "5dollar" }),
        {},
        nearKickoff,
      ),
    ).resolves.toMatchObject({
      kind: "applied",
      match_status: MatchStatus.Live,
    });
  });

  it("scheduled -> live 时冻结首次周期锚点并永久关闭预测", async () => {
    const { repo, match } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyLiveFixture(makeFixture(), { provider: "fixture" }, LIVE_NOW),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Live,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      ...match,
      match_status: MatchStatus.Live,
      period_anchor_at: match.kickoff_at,
      prediction_closed_at: LIVE_NOW,
      updated_at: LIVE_NOW,
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        entity_id: MATCH_ID,
        provider_entity_id: PROVIDER_MATCH_ID,
        event_type: "status_changed",
        payload: { provider: "fixture" },
      }),
    ]);
  });

  it("首次 live 观察时在 anchor 冻结前采用 Provider kickoff", async () => {
    const { repo, match } = await setup();
    const providerKickoff = new Date("2026-08-09T01:30:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyLiveFixture(
        makeFixture({ kickoffAt: providerKickoff }),
        { provider: "fixture", kickoff_changed: true },
        LIVE_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Live,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      kickoff_at: providerKickoff,
      prediction_deadline_at: new Date("2026-08-09T01:20:00.000Z"),
      period_anchor_at: providerKickoff,
      match_status: MatchStatus.Live,
      prediction_closed_at: LIVE_NOW,
    });
  });

  it("重复 live 是幂等 update，不创建第二个状态快照", async () => {
    const { repo } = await setup();
    const service = new ProviderStatusSyncService(repo);
    const fixture = makeFixture();

    await service.applyLiveFixture(fixture, {}, LIVE_NOW);
    await expect(service.applyLiveFixture(fixture, {}, LIVE_NOW_LATER)).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Live,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Live,
      period_anchor_at: new Date("2026-08-09T01:00:00.000Z"),
      prediction_closed_at: LIVE_NOW,
      updated_at: LIVE_NOW,
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toHaveLength(1);
  });

  it("scheduled -> cancelled 时作废结算且重复观察幂等", async () => {
    const { repo, match } = await setup();
    const service = new ProviderStatusSyncService(repo);
    const fixture = makeCancelledFixture();

    await expect(
      service.applyCancelledFixture(fixture, { provider: "fixture" }, FIRST_NOW),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Cancelled,
    });
    await expect(
      service.applyCancelledFixture(fixture, { repeated: true }, SECOND_NOW),
    ).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Cancelled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      ...match,
      match_status: MatchStatus.Cancelled,
      settlement_status: SettlementStatus.Voided,
      updated_at: FIRST_NOW,
    });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "status_changed",
        payload: { provider: "fixture" },
      }),
    ]);
  });

  it("scheduled -> cancelled 的 settlement_status 变化必须经过既有 transition repository 入口", async () => {
    const { repo } = await setup();
    const writes: Array<{
      kind: "update" | "updateSettlementStatus";
      value: Partial<Match>;
    }> = [];

    await expect(
      new ProviderStatusSyncService(withSettlementWriteGuard(repo, writes)).applyCancelledFixture(
        makeCancelledFixture(),
        { provider: "fixture" },
        FIRST_NOW,
      ),
    ).resolves.toMatchObject({ kind: "applied", match_status: MatchStatus.Cancelled });

    expect(writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "updateSettlementStatus",
          value: expect.objectContaining({
            settlement_status: SettlementStatus.Voided,
          }),
        }),
      ]),
    );
  });

  it("settling 结算中的比赛收到 cancelled 时进入 voided（49.15 例外边）", async () => {
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Postponed,
        settlement_status: SettlementStatus.Settling,
        prediction_closed_at: FIRST_NOW,
        period_anchor_at: new Date("2026-08-09T01:00:00.000Z"),
      }),
    );
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyCancelledFixture(
        makeCancelledFixture(),
        { provider: "fixture", settlement: "settling" },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Cancelled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Cancelled,
      settlement_status: SettlementStatus.Voided,
    });
    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`),
    ).resolves.toBeNull();
  });

  it("failed 结算失败重试中的比赛收到 cancelled 时进入 voided（49.15 例外边）", async () => {
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Scheduled,
        settlement_status: SettlementStatus.Failed,
        prediction_closed_at: FIRST_NOW,
        period_anchor_at: new Date("2026-08-09T01:00:00.000Z"),
      }),
    );
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyCancelledFixture(
        makeCancelledFixture(),
        { provider: "fixture", settlement: "failed" },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Cancelled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Cancelled,
      settlement_status: SettlementStatus.Voided,
    });
  });

  it("correcting 已结算修正中的比赛收到 cancelled 时保留现状并记录 blocking anomaly", async () => {
    const correcting = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Correcting,
      settled_result_version: 1,
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 1,
      result_source: "provider",
      prediction_closed_at: FIRST_NOW,
      period_anchor_at: new Date("2026-08-09T01:00:00.000Z"),
      finish_detected_at: FIRST_NOW,
      settled_at: FIRST_NOW,
    });
    const { repo } = await setup(correcting);
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyCancelledFixture(
        makeCancelledFixture(),
        { status: "CANC", settlement: "correcting" },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Finished,
      anomaly_type: AnomalyType.ProviderStateConflict,
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(correcting);
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`))
      .resolves.toMatchObject({
        blocking: true,
        status: AnomalyStatus.Open,
      });
  });

  it("scheduled -> abandoned 时保留 pending 结算，不写正式结果", async () => {
    const { repo, match } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyAbandonedFixture(
        makeAbandonedFixture(),
        { provider: "fixture" },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Abandoned,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      ...match,
      match_status: MatchStatus.Abandoned,
      settlement_status: SettlementStatus.Pending,
      result_version: 0,
      regular_home_score: null,
      regular_away_score: null,
      prediction_closed_at: null,
    });
    await expect(repo.matchResults.findLatestByMatch(MATCH_ID)).resolves.toBeNull();
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "status_changed",
        payload: { provider: "fixture" },
      }),
    ]);
  });

  it("已 abandoned 且结算已离开 pending：再次推送 abandoned 走 unchanged，不产生 blocking 冲突", async () => {
    const abandonedSettled = makeMatch({
      match_status: MatchStatus.Abandoned,
      settlement_status: SettlementStatus.Settled,
      settled_result_version: 1,
      result_version: 1,
      regular_home_score: 0,
      regular_away_score: 0,
      result_source: "admin",
      settled_at: SECOND_NOW,
    });
    const { repo } = await setup(abandonedSettled);
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyAbandonedFixture(
        makeAbandonedFixture(),
        { provider: "fixture" },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Abandoned,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(abandonedSettled);
    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`),
    ).resolves.toBeNull();
  });

  it("真非法状态回退（finished -> abandoned）仍报 blocking 冲突", async () => {
    const finished = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Pending,
      finish_detected_at: FIRST_NOW,
    });
    const { repo } = await setup(finished);
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyAbandonedFixture(
        makeAbandonedFixture(),
        { provider: "fixture", transition: "finished->abandoned" },
        SECOND_NOW,
      ),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Finished,
      anomaly_type: AnomalyType.ProviderStateConflict,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(finished);
    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: true,
    });
  });

  it("已 settled 比赛收到 cancelled 时保留历史结算并记录 blocking anomaly", async () => {
    const settled = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      settled_result_version: 1,
      result_version: 1,
      prediction_closed_at: FIRST_NOW,
      period_anchor_at: FIRST_NOW,
    });
    const { repo } = await setup(settled);
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyCancelledFixture(makeCancelledFixture(), { status: "CANC" }, SECOND_NOW),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Finished,
      anomaly_type: AnomalyType.ProviderStateConflict,
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toEqual(settled);
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`))
      .resolves.toMatchObject({
        blocking: true,
        status: AnomalyStatus.Open,
      });
  });

  it("C23/5.3 Provider 后续 round 冲突时保留原 round_id 并记录 anomaly", async () => {
    const { repo, match } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyScheduledFixture(
        makeFixture({
          round: "Regular Season - 12",
          kickoffAt: new Date("2026-08-09T02:00:00.000Z"),
          kickoffConfirmed: true,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture", note: "round-conflict" },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      round_id: "01",
      kickoff_at: new Date("2026-08-09T02:00:00.000Z"),
      prediction_deadline_at: new Date("2026-08-09T01:50:00.000Z"),
      match_status: MatchStatus.Scheduled,
    });
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderDataInvalid}`))
      .resolves.toMatchObject({
        status: AnomalyStatus.Open,
        blocking: false,
        details: expect.objectContaining({
          field: "round_id",
          current_round_id: "01",
          provider_round_id: "12",
          provider_round: "Regular Season - 12",
        }),
      });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_type: "provider_conflict",
          payload: { provider: "fixture", note: "round-conflict" },
        }),
      ]),
    );
    // 延期路径同样不得改 round_id
    await expect(
      service.applyPostponedFixture(
        makePostponedFixture({
          round: "Regular Season - 12",
          kickoffAt: new Date("2026-08-16T03:00:00.000Z"),
        }),
        { provider: "fixture", note: "round-conflict-postponed" },
        SECOND_NOW,
      ),
    ).resolves.toMatchObject({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      round_id: match.round_id,
      match_status: MatchStatus.Postponed,
      kickoff_at: new Date("2026-08-16T03:00:00.000Z"),
    });
  });

  it("C23 按联赛 round_max 忽略超限 Provider round", async () => {
    const { repo } = await setup(makeMatch({ league_id: "bundesliga" }));
    const service = new ProviderStatusSyncService(repo);

    await service.applyScheduledFixture(
      makeFixture({
        leagueProviderId: "78",
        round: "Regular Season - 35",
        kickoffAt: new Date("2026-08-09T02:00:00.000Z"),
        kickoffConfirmed: true,
        status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
        rawStatus: "NS",
      }),
      { provider: "fixture", note: "round-over-limit" },
      FIRST_NOW,
    );

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({ round_id: "01" });
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderDataInvalid}`))
      .resolves.toBeNull();
  });

  it("欧冠淘汰赛 round 636 按轮次文本解析，不产生 PROVIDER_DATA_INVALID", async () => {
    const { repo } = await setup(
      makeMatch({ league_id: "champions_league", round_id: "636" }),
    );
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyScheduledFixture(
        makeFixture({
          leagueProviderId: "2",
          round: "636",
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture", note: "champions-round-636" },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
    });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({ round_id: "636" });
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderDataInvalid}`))
      .resolves.toBeNull();
  });

  it("finished -> live 不回退状态，并保存 blocking anomaly 与冲突快照", async () => {
    const finished = makeMatch({
      match_status: MatchStatus.Finished,
      prediction_closed_at: FIRST_NOW,
      period_anchor_at: new Date("2026-08-09T01:00:00.000Z"),
      settlement_status: SettlementStatus.Waiting,
    });
    const { repo } = await setup(finished);
    const service = new ProviderStatusSyncService(repo);

    await expect(service.applyLiveFixture(makeFixture(), { status: "1H" }, SECOND_NOW))
      .resolves.toEqual({
        kind: "conflict",
        match_id: MATCH_ID,
        match_status: MatchStatus.Finished,
        anomaly_type: AnomalyType.ProviderStateConflict,
      });

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject(finished);
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`))
      .resolves.toMatchObject({
        status: AnomalyStatus.Open,
        blocking: true,
        details: {
          provider_match_id: PROVIDER_MATCH_ID,
          provider_status: "1H",
          current_match_status: MatchStatus.Finished,
        },
      });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([
      expect.objectContaining({
        event_type: "provider_conflict",
        payload: { status: "1H" },
      }),
    ]);
  });

  it("cancelled 且开球已过 30 天的比赛收到 Provider NS 时降级为非阻塞 ignored", async () => {
    const staleKickoff = new Date("2025-10-09T01:00:00.000Z");
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Cancelled,
        settlement_status: SettlementStatus.Voided,
        kickoff_at: staleKickoff,
      }),
    );
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyScheduledFixture(
        makeFixture({
          kickoffAt: staleKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture", stale: true },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Cancelled,
      ignored: true,
    });

    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`))
      .resolves.toMatchObject({
        status: AnomalyStatus.Open,
        blocking: false,
        details: expect.objectContaining({
          reason: "stale_terminal_conflict",
          current_match_status: MatchStatus.Cancelled,
        }),
      });
  });

  it("cancelled 但开球仅在 3 天前时仍保持 blocking conflict", async () => {
    const recentKickoff = new Date("2026-08-06T00:00:00.000Z");
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Cancelled,
        settlement_status: SettlementStatus.Voided,
        kickoff_at: recentKickoff,
      }),
    );
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyScheduledFixture(
        makeFixture({
          kickoffAt: recentKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        { provider: "fixture", recent: true },
        FIRST_NOW,
      ),
    ).resolves.toEqual({
      kind: "conflict",
      match_id: MATCH_ID,
      match_status: MatchStatus.Cancelled,
      anomaly_type: AnomalyType.ProviderStateConflict,
    });

    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`))
      .resolves.toMatchObject({
        status: AnomalyStatus.Open,
        blocking: true,
      });
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toHaveLength(1);
  });

  it("同一 stale 终态冲突连续 apply 两次只写一条 provider_conflict 快照", async () => {
    const staleKickoff = new Date("2025-10-09T01:00:00.000Z");
    const { repo } = await setup(
      makeMatch({
        match_status: MatchStatus.Cancelled,
        settlement_status: SettlementStatus.Voided,
        kickoff_at: staleKickoff,
      }),
    );
    const service = new ProviderStatusSyncService(repo);
    const fixture = makeFixture({
      kickoffAt: staleKickoff,
      status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
      rawStatus: "NS",
    });

    await expect(
      service.applyScheduledFixture(fixture, { provider: "fixture", round: 1 }, FIRST_NOW),
    ).resolves.toMatchObject({ kind: "unchanged", ignored: true });
    await expect(
      service.applyScheduledFixture(fixture, { provider: "fixture", round: 2 }, SECOND_NOW),
    ).resolves.toMatchObject({ kind: "unchanged", ignored: true });

    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toHaveLength(1);
    await expect(repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`))
      .resolves.toMatchObject({
        status: AnomalyStatus.Open,
        blocking: false,
        occurrence_count: 2,
        details: expect.objectContaining({ reason: "stale_terminal_conflict" }),
      });
  });
});

describe("applyLiveFixture live phase", () => {
  it("写入 livePhase、displayMinute、stoppageTime，相同值不变，补时变化再写入", async () => {
    const { repo } = await setup();
    const service = new ProviderStatusSyncService(repo);
    const fixture = makeFixture({
      livePhase: "second_half_stoppage",
      displayMinute: 90,
      stoppageTime: 3,
    });

    await expect(service.applyLiveFixture(fixture, {}, LIVE_NOW)).resolves.toMatchObject({
      kind: "applied",
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      live_phase: "second_half_stoppage",
      display_minute: 90,
      stoppage_time: 3,
    });

    await expect(service.applyLiveFixture(fixture, {}, LIVE_NOW_LATER)).resolves.toMatchObject({
      kind: "unchanged",
    });

    await expect(
      service.applyLiveFixture(
        makeFixture({
          livePhase: "second_half_stoppage",
          displayMinute: 90,
          stoppageTime: 4,
        }),
        {},
        LIVE_NOW_LATER,
      ),
    ).resolves.toMatchObject({ kind: "applied" });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      stoppage_time: 4,
    });
  });

  it("阶段倒退被拦截时不覆盖 stoppage_time", async () => {
    const { repo } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await service.applyLiveFixture(
      makeFixture({ livePhase: "first_half_stoppage", displayMinute: 45, stoppageTime: 3 }),
      {},
      LIVE_NOW,
    );
    await service.applyLiveFixture(
      makeFixture({ livePhase: "first_half", displayMinute: 45, stoppageTime: null }),
      {},
      LIVE_NOW_LATER,
    );

    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      live_phase: "first_half_stoppage",
      display_minute: 45,
      stoppage_time: 3,
    });
  });

  it("这三个字段为 undefined 时保留库里原值", async () => {
    const { repo } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await service.applyLiveFixture(
      makeFixture({
        livePhase: "second_half_stoppage",
        displayMinute: 90,
        stoppageTime: 3,
      }),
      {},
      LIVE_NOW,
    );
    await expect(
      service.applyLiveFixture(makeFixture(), {}, LIVE_NOW_LATER),
    ).resolves.toMatchObject({ kind: "unchanged" });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      live_phase: "second_half_stoppage",
      display_minute: 90,
      stoppage_time: 3,
    });
  });

  it("加时与点球进行中写入 extraScore 与 penaltyScore，相同值走 unchanged，常规半场不写", async () => {
    const { repo } = await setup();
    const service = new ProviderStatusSyncService(repo);

    await expect(
      service.applyLiveFixture(
        makeFixture({
          rawStatus: "1H",
          livePhase: "first_half",
          displayMinute: 20,
          extraScore: { home: 9, away: 9 },
        }),
        {},
        LIVE_NOW,
      ),
    ).resolves.toMatchObject({ kind: "applied" });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      extra_home_score: null,
      extra_away_score: null,
      penalty_home_score: null,
      penalty_away_score: null,
    });

    const etFixture = makeFixture({
      rawStatus: "ET",
      livePhase: "et_first_half",
      displayMinute: 98,
      extraScore: { home: 1, away: 0 },
    });
    await expect(service.applyLiveFixture(etFixture, {}, LIVE_NOW_LATER)).resolves.toMatchObject({
      kind: "applied",
    });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      live_phase: "et_first_half",
      display_minute: 98,
      extra_home_score: 1,
      extra_away_score: 0,
      penalty_home_score: null,
      penalty_away_score: null,
    });
    await expect(service.applyLiveFixture(etFixture, {}, LIVE_NOW_LATER)).resolves.toMatchObject({
      kind: "unchanged",
    });

    await expect(
      service.applyLiveFixture(
        makeFixture({
          rawStatus: "P",
          livePhase: "penalties",
          displayMinute: null,
          extraScore: { home: 1, away: 1 },
          penaltyScore: { home: 4, away: 3 },
        }),
        {},
        new Date(LIVE_NOW_LATER.getTime() + 60_000),
      ),
    ).resolves.toMatchObject({ kind: "applied" });
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      live_phase: "penalties",
      extra_home_score: 1,
      extra_away_score: 1,
      penalty_home_score: 4,
      penalty_away_score: 3,
      result_version: 0,
    });
  });
});

describe("F35 scheduled 开球变化重算 next_poll_at", () => {
  it("开球提前后 next_poll_at 跟随新开球 − 3 分钟并可被 due 查询取到", async () => {
    const originalKickoff = new Date("2026-12-02T12:00:00.000Z");
    const { repo } = await setup(makeMatch({
      kickoff_at: originalKickoff,
      prediction_deadline_at: new Date("2026-12-02T11:50:00.000Z"),
      next_poll_at: new Date("2026-12-02T11:57:00.000Z"),
    }));
    const newKickoff = new Date("2026-12-01T20:00:00.000Z");
    const serverNow = new Date("2026-12-01T19:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: newKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        serverNow,
      ),
    ).resolves.toMatchObject({ kind: "applied" });

    const updated = await repo.matches.findById(MATCH_ID);
    expect(updated).toMatchObject({
      kickoff_at: newKickoff,
      next_poll_at: new Date("2026-12-01T19:57:00.000Z"),
    });
    const due = await repo.matches.findDueByNextPollAt(new Date("2026-12-01T19:58:00.000Z"));
    expect(due.map((match) => match.match_id)).toContain(MATCH_ID);
  });

  it("开球推迟后 next_poll_at 顺延到新开球 − 3 分钟", async () => {
    const { repo } = await setup(makeMatch({
      kickoff_at: new Date("2026-12-02T12:00:00.000Z"),
      prediction_deadline_at: new Date("2026-12-02T11:50:00.000Z"),
      next_poll_at: new Date("2026-12-02T11:57:00.000Z"),
    }));
    const newKickoff = new Date("2026-12-03T20:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: newKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        new Date("2026-12-02T10:00:00.000Z"),
      ),
    ).resolves.toMatchObject({ kind: "applied" });

    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      kickoff_at: newKickoff,
      next_poll_at: new Date("2026-12-03T19:57:00.000Z"),
    });
  });

  it("开球未变化时 next_poll_at 保持不变", async () => {
    const kickoff = new Date("2026-12-02T12:00:00.000Z");
    const nextPollAt = new Date("2026-12-02T11:57:00.000Z");
    const { repo } = await setup(makeMatch({
      kickoff_at: kickoff,
      prediction_deadline_at: new Date("2026-12-02T11:50:00.000Z"),
      next_poll_at: nextPollAt,
    }));

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: kickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        new Date("2026-12-02T10:00:00.000Z"),
      ),
    ).resolves.toMatchObject({ kind: "unchanged" });

    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({ next_poll_at: nextPollAt });
  });

  it("postponed -> scheduled 且开球提前时按新开球重算 next_poll_at 并可被 due 查询取到", async () => {
    const { repo } = await setup(makeMatch({
      match_status: MatchStatus.Postponed,
      kickoff_at: new Date("2026-09-10T12:00:00.000Z"),
      prediction_deadline_at: new Date("2026-09-10T11:50:00.000Z"),
      next_poll_at: new Date("2026-09-10T11:57:00.000Z"),
      live_phase: null,
    }));
    const newKickoff = new Date("2026-09-09T12:00:00.000Z");
    const serverNow = new Date("2026-09-09T10:00:00.000Z");

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: newKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        serverNow,
      ),
    ).resolves.toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      match_status: MatchStatus.Scheduled,
    });

    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      kickoff_at: newKickoff,
      next_poll_at: new Date("2026-09-09T11:57:00.000Z"),
      match_status: MatchStatus.Scheduled,
    });
    const due = await repo.matches.findDueByNextPollAt(new Date("2026-09-09T11:57:00.000Z"));
    expect(due.map((match) => match.match_id)).toContain(MATCH_ID);
  });

  it("postponed -> scheduled 且开球时间未变时仍重算 next_poll_at", async () => {
    const newKickoff = new Date("2026-09-10T12:00:00.000Z");
    const { repo } = await setup(makeMatch({
      match_status: MatchStatus.Postponed,
      kickoff_at: newKickoff,
      prediction_deadline_at: new Date("2026-09-10T11:50:00.000Z"),
      next_poll_at: null,
    }));

    await expect(
      new ProviderStatusSyncService(repo).applyScheduledFixture(
        makeFixture({
          kickoffAt: newKickoff,
          status: { kind: MatchStatus.Scheduled, kickoffConfirmed: true },
          rawStatus: "NS",
        }),
        {},
        new Date("2026-09-09T10:00:00.000Z"),
      ),
    ).resolves.toMatchObject({ kind: "applied", match_status: MatchStatus.Scheduled });

    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      next_poll_at: new Date("2026-09-10T11:57:00.000Z"),
      match_status: MatchStatus.Scheduled,
    });
  });

  it("手动控制模式下 Provider 状态同步只读观测、不覆盖状态且不创建阻塞异常", async () => {
    const { repo } = await setup(
      makeMatch({ control_mode: "manual", match_status: MatchStatus.Postponed }),
    );
    const outcome = await new ProviderStatusSyncService(repo).applyLiveFixture(
      makeFixture(),
      {},
      SECOND_NOW,
    );
    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: MATCH_ID,
      match_status: MatchStatus.Postponed,
    });
    const persisted = await repo.matches.findById(MATCH_ID);
    expect(persisted?.match_status).toBe(MatchStatus.Postponed);
    expect(persisted?.live_phase).toBeUndefined();
    expect(persisted?.prediction_closed_at).toBeNull();
    expect(persisted?.provider_last_observed).toMatchObject({
      provider: "api_football",
      match_status: MatchStatus.Live,
      raw_status: "1H",
      observed_at: SECOND_NOW,
    });
    const anomalies = await repo.anomalies.findOpenByMatch?.(MATCH_ID);
    expect(anomalies ?? []).toEqual([]);
  });

  it("postponed / cancelled / abandoned 落库清空 next_poll_at 并从到期查询移除", async () => {
    const duePoll = new Date("2026-08-09T00:57:00.000Z");
    const queryAt = new Date("2026-08-09T01:00:00.000Z");

    for (const [label, run] of [
      ["postponed", (svc: ProviderStatusSyncService) => svc.applyPostponedFixture(makePostponedFixture(), {}, FIRST_NOW)],
      ["cancelled", (svc: ProviderStatusSyncService) => svc.applyCancelledFixture(makeCancelledFixture(), {}, FIRST_NOW)],
      ["abandoned", (svc: ProviderStatusSyncService) => svc.applyAbandonedFixture(makeAbandonedFixture(), {}, FIRST_NOW)],
    ] as const) {
      const { repo } = await setup(makeMatch({ next_poll_at: duePoll }));
      expect((await repo.matches.findDueByNextPollAt(queryAt)).map((m) => m.match_id), label).toEqual([MATCH_ID]);

      await expect(run(new ProviderStatusSyncService(repo))).resolves.toMatchObject({ kind: "applied" });
      expect((await repo.matches.findById(MATCH_ID))?.next_poll_at, label).toBeNull();
      expect(await repo.matches.findDueByNextPollAt(queryAt), label).toEqual([]);
    }

    // 遗留脏 next_poll_at 的同态也能被收敛清空
    const { repo: dirtyRepo } = await setup(makeMatch({ match_status: MatchStatus.Postponed, next_poll_at: duePoll }));
    await expect(
      new ProviderStatusSyncService(dirtyRepo).applyPostponedFixture(makePostponedFixture(), {}, FIRST_NOW),
    ).resolves.toMatchObject({ kind: "applied", match_status: MatchStatus.Postponed });
    expect((await dirtyRepo.matches.findById(MATCH_ID))?.next_poll_at).toBeNull();
    expect(await dirtyRepo.matches.findDueByNextPollAt(queryAt)).toEqual([]);
  });
});
