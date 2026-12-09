import { describe, expect, it, vi } from "vitest";
import { Provider, ResultSource, SettlementStatus, MatchStatus, AnomalyStatus, AnomalyType } from "../domain/enums.js";
import type { Match, MatchProviderMapping, MatchResult } from "../domain/types.js";
import { newUuid } from "../domain/ids.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import type { AppRepository, UnitOfWork } from "../infrastructure/repositories.js";
import type { NormalizedFixture } from "../provider/fixture-mapper.js";
import { ProviderResultSyncService } from "./provider-result-sync.js";

const NOW = new Date("2026-08-09T00:00:00.000Z");
const MATCH_ID = "00000000-0000-4000-8000-000000000010";
const PROVIDER_MATCH_ID = "1100001";
const ADMIN_ID = "00000000-0000-4000-8000-000000000099";

function makeMatch(overrides: Partial<Match> = {}): Match {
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
    kickoff_at: new Date("2026-08-08T14:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-08-08T13:50:00.000Z"),
    prediction_closed_at: null,
    period_anchor_at: new Date("2026-08-08T14:00:00.000Z"),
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

function makeProviderMapping(): MatchProviderMapping {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    provider: Provider.ApiFootball,
    provider_match_id: PROVIDER_MATCH_ID,
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeFixture(overrides: Partial<NormalizedFixture> = {}): NormalizedFixture {
  return {
    providerMatchId: PROVIDER_MATCH_ID,
    leagueProviderId: "39",
    season: "2026",
    round: "Round 1",
    homeTeamProviderId: "40",
    awayTeamProviderId: "41",
    kickoffAt: new Date("2026-08-08T14:00:00.000Z"),
    kickoffConfirmed: true,
    kickoffDeltaMs: 0,
    status: { kind: "finished" },
    fulltime: { home: 2, away: 1 },
    rawStatus: "FT",
    ...overrides,
  };
}

function makeResult(overrides: Partial<MatchResult> = {}): MatchResult {
  return {
    schema_version: 1,
    match_id: MATCH_ID,
    result_version: 1,
    regular_home_score: 2,
    regular_away_score: 1,
    source: ResultSource.Provider,
    provider_status: "FT",
    admin_id: null,
    reason: null,
    created_at: NOW,
    ...overrides,
  };
}

async function setup(
  matchOverrides: Partial<Match> = {},
  result?: MatchResult,
): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  await repo.matches.insert(makeMatch(matchOverrides));
  await repo.matchProviderMappings.insert(makeProviderMapping());
  if (result !== undefined) {
    await repo.matchResults.insert(result);
  }
  return repo;
}

const SETTLEMENT_FIELDS = ["settlement_status", "settled_result_version", "settled_at"] as const;

function watchMatchPatch(repo: InMemoryRepository): {
  repo: AppRepository;
  calls: string[];
  patches: Array<Partial<Match>>;
} {
  const calls: string[] = [];
  const patches: Array<Partial<Match>> = [];
  const guardedRepo = Object.create(repo) as AppRepository;
  Object.defineProperty(guardedRepo, "withTransaction", {
    value: <T>(fn: (tx: UnitOfWork) => Promise<T>) =>
      repo.withTransaction((tx) => {
        const guardedTx = Object.create(tx) as UnitOfWork;
        Object.defineProperty(guardedTx, "matches", {
          value: {
            ...tx.matches,
            findById: async (matchId: string) => {
              calls.push("findById");
              return tx.matches.findById(matchId);
            },
            findByIdForUpdate: async (matchId: string) => {
              calls.push("findByIdForUpdate");
              return tx.matches.findByIdForUpdate!(matchId);
            },
            update: async () => {
              calls.push("update");
              throw new Error("matches.update full document overwrite");
            },
            patchFields: async (matchId: string, fields: Partial<Match>) => {
              calls.push("patchFields");
              for (const key of SETTLEMENT_FIELDS) {
                if (Object.prototype.hasOwnProperty.call(fields, key)) {
                  throw new Error(`patch overwrote ${key}`);
                }
              }
              patches.push(fields);
              return tx.matches.patchFields!(matchId, fields);
            },
            updateSettlementStatus: async (
              matchId: string,
              status: Match["settlement_status"],
              updatedAt: Date,
            ) => {
              calls.push("updateSettlementStatus");
              return tx.matches.updateSettlementStatus(matchId, status, updatedAt);
            },
          },
        });
        return fn(guardedTx);
      }),
  });
  return { repo: guardedRepo, calls, patches };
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

describe("ProviderResultSyncService", () => {
  it("旧来源 ID 的赛果观测落到有效记录", async () => {
    const repo = await setup();
    const original = (await repo.matches.findById(MATCH_ID))!;
    const effectiveId = newUuid();
    await repo.matches.insert({ ...original, match_id: effectiveId });
    await repo.matches.update({ ...original, superseded_by: effectiveId });
    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(makeFixture(), {}, NOW);
    expect(outcome).toMatchObject({ kind: "applied", match_id: effectiveId });
    expect(await repo.matchResults.findLatestByMatch(effectiveId)).toMatchObject({ match_id: effectiveId });
    expect(await repo.providerSnapshots.findByEntity("match", effectiveId)).toEqual([expect.objectContaining({ event_type: "result_observed" })]);
    expect(await repo.matches.findById(MATCH_ID)).toEqual({ ...original, superseded_by: effectiveId });
  });
  it("无效 server_now 在事务和 Provider 事实写入前 Fail Closed", async () => {
    const repo = await setup();
    const transactionSpy = vi.spyOn(repo, "withTransaction");

    await expect(
      new ProviderResultSyncService(repo).applyFinishedFixture(
        makeFixture(),
        {},
        new Date("invalid"),
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { field: "server_now" },
    });

    expect(transactionSpy).not.toHaveBeenCalled();
    await expect(repo.matches.findById(MATCH_ID)).resolves.toMatchObject({
      match_status: MatchStatus.Scheduled,
      result_version: 0,
      regular_home_score: null,
      regular_away_score: null,
    });
    await expect(repo.matchResults.findLatestByMatch(MATCH_ID)).resolves.toBeNull();
    await expect(repo.providerSnapshots.findByEntity("match", MATCH_ID)).resolves.toEqual([]);
  });

  it("合法 FT 首次写入 immutable v1，并将比赛置为 finished/waiting", async () => {
    const repo = await setup();
    const payload = { fixture: { id: Number(PROVIDER_MATCH_ID) }, score: { fulltime: { home: 2, away: 1 } } };

    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture(),
      payload,
      NOW,
    );

    expect(outcome).toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      result_version: 1,
      settlement_status: SettlementStatus.Waiting,
    });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 1,
      result_source: ResultSource.Provider,
      result_provider: null,
      result_provider_used: null,
      prediction_closed_at: NOW,
      finish_detected_at: NOW,
    });
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 1)).toMatchObject({
      source: ResultSource.Provider,
      regular_home_score: 2,
      regular_away_score: 1,
      provider_status: "FT",
    });
    expect(await repo.providerSnapshots.findByEntity("match", MATCH_ID)).toEqual([
      expect.objectContaining({
        provider_entity_id: PROVIDER_MATCH_ID,
        event_type: "result_observed",
        payload,
      }),
    ]);
  });

  it("首次 FT 的 settlement_status 变化必须经过既有 transition repository 入口", async () => {
    const repo = await setup();
    const writes: Array<{
      kind: "update" | "updateSettlementStatus";
      value: Partial<Match>;
    }> = [];

    const outcome = await new ProviderResultSyncService(
      withSettlementWriteGuard(repo, writes),
    ).applyFinishedFixture(makeFixture(), {}, NOW);

    expect(outcome).toMatchObject({ settlement_status: SettlementStatus.Waiting });
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "updateSettlementStatus",
          value: expect.objectContaining({
            settlement_status: SettlementStatus.Waiting,
          }),
        }),
      ]),
    );
  });

  it("合法 FT 观察到有效比分后 resolve 既有 INVALID_FINAL_SCORE anomaly", async () => {
    const repo = await setup();
    await repo.anomalies.insert({
      schema_version: 1,
      anomaly_id: newUuid(),
      anomaly_key: `${MATCH_ID}:${AnomalyType.InvalidFinalScore}`,
      match_id: MATCH_ID,
      type: AnomalyType.InvalidFinalScore,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: new Date(NOW.getTime() - 60_000),
      last_seen_at: new Date(NOW.getTime() - 60_000),
      occurrence_count: 1,
      details: { fulltimeHome: null, fulltimeAway: null },
      resolved_at: null,
      resolution: null,
    });

    await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture(),
      {},
      NOW,
    );

    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.InvalidFinalScore}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      blocking: true,
      resolved_at: NOW,
      resolution: "provider_valid_final_score",
    });
  });

  it("写入新账本后 resolve 遗留的 PROVIDER_RESULT_CONFLICT anomaly", async () => {
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Waiting,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        result_source: ResultSource.Provider,
        finish_detected_at: NOW,
      },
      makeResult(),
    );
    await repo.anomalies.insert({
      schema_version: 1,
      anomaly_id: newUuid(),
      anomaly_key: `${MATCH_ID}:${AnomalyType.ProviderResultConflict}`,
      match_id: MATCH_ID,
      type: AnomalyType.ProviderResultConflict,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: new Date(NOW.getTime() - 60_000),
      last_seen_at: new Date(NOW.getTime() - 60_000),
      occurrence_count: 1,
      details: {},
      resolved_at: null,
      resolution: null,
    });

    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture({ fulltime: { home: 3, away: 1 } }),
      {},
      NOW,
    );

    expect(outcome).toMatchObject({ kind: "applied", result_version: 2 });
    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderResultConflict}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      blocking: true,
      resolved_at: NOW,
      resolution: "provider_result_adopted",
    });
  });

  it("错过 live 轮询而直接发现 FT 时按 kickoff_at 初始化 period_anchor_at", async () => {
    const repo = await setup({ period_anchor_at: null });

    await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture(),
      {},
      NOW,
    );

    const match = await repo.matches.findById(MATCH_ID);
    expect(match?.period_anchor_at).toEqual(match?.kickoff_at);
  });

  it("重复相同 Provider 正式比分不创建新 result_version", async () => {
    const repo = await setup();
    const service = new ProviderResultSyncService(repo);

    await service.applyFinishedFixture(makeFixture(), {}, NOW);
    const outcome = await service.applyFinishedFixture(makeFixture(), {}, new Date(NOW.getTime() + 60_000));

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: MATCH_ID,
      result_version: 1,
    });
    expect(await repo.matchResults.findLatestByMatch(MATCH_ID)).toMatchObject({ result_version: 1 });
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 2)).toBeNull();
  });

  it("Provider 赛果变化在已结算比赛上追加下一版本并进入 correcting", async () => {
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settled,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        settled_result_version: 1,
        result_source: ResultSource.Provider,
        prediction_closed_at: NOW,
        finish_detected_at: NOW,
        settled_at: NOW,
      },
      makeResult(),
    );

    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture({ fulltime: { home: 1, away: 1 } }),
      { changed: true },
      new Date(NOW.getTime() + 60_000),
    );

    expect(outcome).toEqual({
      kind: "applied",
      match_id: MATCH_ID,
      result_version: 2,
      settlement_status: SettlementStatus.Correcting,
    });
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 1)).toEqual(makeResult());
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 2)).toMatchObject({
      regular_home_score: 1,
      regular_away_score: 1,
      source: ResultSource.Provider,
    });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      settlement_status: SettlementStatus.Correcting,
      result_version: 2,
      settled_result_version: 1,
      regular_home_score: 1,
      regular_away_score: 1,
    });
  });

  it("管理员正式结果优先：Provider 不覆盖，只记录 conflict snapshot/anomaly", async () => {
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settled,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        settled_result_version: 1,
        result_source: ResultSource.Admin,
        prediction_closed_at: NOW,
        finish_detected_at: NOW,
        settled_at: NOW,
      },
      makeResult({ source: ResultSource.Admin, admin_id: ADMIN_ID, reason: "manual correction" }),
    );

    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture({ fulltime: { home: 1, away: 1 } }),
      { changed: true },
      new Date(NOW.getTime() + 60_000),
    );

    expect(outcome).toMatchObject({ kind: "conflict", match_id: MATCH_ID, result_version: 1 });
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 2)).toBeNull();
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      result_version: 1,
      result_source: ResultSource.Admin,
      regular_home_score: 2,
      regular_away_score: 1,
      settlement_status: SettlementStatus.Settled,
    });
    expect(await repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.AdminProviderResultConflict}`)).toMatchObject({
      type: AnomalyType.AdminProviderResultConflict,
      status: AnomalyStatus.Open,
    });
    expect(await repo.providerSnapshots.findByEntity("match", MATCH_ID)).toEqual([
      expect.objectContaining({ event_type: "provider_conflict", payload: { changed: true } }),
    ]);
  });

  it("首次赛果先锁后读再局部写入，保留结算版本与职责外字段", async () => {
    const repo = await setup({ extra_home_score: 4, penalty_home_score: 1 });
    const watched = watchMatchPatch(repo);

    const outcome = await new ProviderResultSyncService(watched.repo).applyFinishedFixture(
      makeFixture(),
      {},
      NOW,
    );

    expect(outcome).toMatchObject({
      kind: "applied",
      result_version: 1,
      settlement_status: SettlementStatus.Waiting,
    });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Waiting,
      settled_result_version: 0,
      settled_at: null,
      extra_home_score: 4,
      penalty_home_score: 1,
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 1,
      prediction_closed_at: NOW,
      finish_detected_at: NOW,
    });
    const lockAt = watched.calls.indexOf("findByIdForUpdate");
    const readAt = watched.calls.indexOf("findById");
    const statusAt = watched.calls.indexOf("updateSettlementStatus");
    const patchAt = watched.calls.indexOf("patchFields");
    expect(lockAt).toBe(0);
    expect(readAt).toBeGreaterThan(lockAt);
    expect(statusAt).toBeGreaterThan(readAt);
    expect(patchAt).toBeGreaterThan(statusAt);
    expect(watched.calls).not.toContain("update");
    expect(Object.keys(watched.patches[0] ?? {}).sort()).toEqual([
      "compared_providers",
      "display_minute",
      "finish_detected_at",
      "live_away_score",
      "live_home_score",
      "live_phase",
      "live_score_updated_at",
      "match_status",
      "period_started_at",
      "prediction_closed_at",
      "regular_away_score",
      "regular_home_score",
      "result_provider",
      "result_provider_used",
      "result_source",
      "result_version",
      "stoppage_time",
      "updated_at",
    ]);
    expect(watched.patches[0]?.result_provider_used).toBeNull();
  });

  it("已结算赛果变化不覆写 settled_at 与 settled_result_version", async () => {
    const settledAt = new Date("2026-08-08T18:00:00.000Z");
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settled,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        settled_result_version: 1,
        result_source: ResultSource.Provider,
        prediction_closed_at: NOW,
        finish_detected_at: NOW,
        period_anchor_at: new Date("2026-08-08T14:00:00.000Z"),
        settled_at: settledAt,
        extra_away_score: 3,
      },
      makeResult(),
    );
    const watched = watchMatchPatch(repo);

    const outcome = await new ProviderResultSyncService(watched.repo).applyFinishedFixture(
      makeFixture({ fulltime: { home: 1, away: 1 } }),
      {},
      new Date(NOW.getTime() + 60_000),
    );

    expect(outcome).toMatchObject({
      kind: "applied",
      result_version: 2,
      settlement_status: SettlementStatus.Correcting,
    });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      settlement_status: SettlementStatus.Correcting,
      settled_result_version: 1,
      settled_at: settledAt,
      extra_away_score: 3,
      regular_home_score: 1,
      regular_away_score: 1,
      result_version: 2,
      prediction_closed_at: NOW,
      finish_detected_at: NOW,
    });
    expect(watched.calls[0]).toBe("findByIdForUpdate");
    expect(watched.calls.indexOf("patchFields")).toBeGreaterThan(watched.calls.indexOf("updateSettlementStatus"));
    expect(watched.calls).not.toContain("update");
    expect(watched.patches[0]).not.toHaveProperty("settlement_status");
    expect(watched.patches[0]).not.toHaveProperty("settled_result_version");
    expect(watched.patches[0]).not.toHaveProperty("settled_at");
    expect(watched.patches[0]).not.toHaveProperty("period_anchor_at");
    expect(watched.patches[0]).not.toHaveProperty("extra_away_score");
  });

  it("相同比分只局部更新 compared_providers，不回写结算状态", async () => {
    const settledAt = new Date("2026-08-08T18:00:00.000Z");
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settling,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        settled_result_version: 0,
        result_source: ResultSource.Provider,
        compared_providers: [Provider.ApiFootball],
        prediction_closed_at: NOW,
        finish_detected_at: NOW,
        settled_at: settledAt,
        extra_home_score: 5,
      },
      makeResult(),
    );
    const watched = watchMatchPatch(repo);
    const later = new Date(NOW.getTime() + 60_000);

    const outcome = await new ProviderResultSyncService(watched.repo).applyFinishedFixture(
      { ...makeFixture(), comparedProviders: [Provider.ApiFootball, Provider.FootballData] },
      {},
      later,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      result_version: 1,
      settlement_status: SettlementStatus.Settling,
    });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      settlement_status: SettlementStatus.Settling,
      settled_result_version: 0,
      settled_at: settledAt,
      extra_home_score: 5,
      result_version: 1,
      compared_providers: [Provider.ApiFootball, Provider.FootballData],
      updated_at: later,
    });
    expect(watched.calls).toEqual(["findByIdForUpdate", "patchFields"]);
    expect(Object.keys(watched.patches[0] ?? {}).sort()).toEqual([
      "compared_providers",
      "updated_at",
    ]);
  });

  it("同分 FT 清理残留 live_* 与 period_started_at", async () => {
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settling,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        result_source: ResultSource.Provider,
        finish_detected_at: NOW,
        live_home_score: 2,
        live_away_score: 1,
        live_score_updated_at: NOW,
        period_started_at: new Date(NOW.getTime() - 60 * 60_000),
      },
      makeResult(),
    );
    const watched = watchMatchPatch(repo);
    const later = new Date(NOW.getTime() + 60_000);

    await new ProviderResultSyncService(watched.repo).applyFinishedFixture(
      makeFixture(),
      {},
      later,
    );

    expect(watched.patches[0]).toMatchObject({
      live_home_score: null,
      live_away_score: null,
      live_score_updated_at: null,
      period_started_at: null,
      updated_at: later,
    });
  });

  it("同分 FT 在 finish_detected_at 缺失时补齐，且不改结果账本", async () => {
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Waiting,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        result_source: ResultSource.Provider,
        compared_providers: [Provider.ApiFootball],
        finish_detected_at: null,
      },
      makeResult(),
    );
    const later = new Date(NOW.getTime() + 60_000);

    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture(),
      {},
      later,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      result_version: 1,
      settlement_status: SettlementStatus.Waiting,
    });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      finish_detected_at: later,
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 1,
    });
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 1)).toMatchObject({
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 1,
    });
    expect(await repo.matchResults.findByMatchAndVersion(MATCH_ID, 2)).toBeNull();
    expect(await repo.matchResults.findLatestByMatch(MATCH_ID)).toMatchObject({
      result_version: 1,
    });
  });

  it("已存在 finish_detected_at 的同分 FT 不改动该字段", async () => {
    const finishAt = new Date("2026-08-08T16:00:00.000Z");
    const repo = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Waiting,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        result_source: ResultSource.Provider,
        compared_providers: [Provider.ApiFootball],
        finish_detected_at: finishAt,
      },
      makeResult(),
    );
    const watched = watchMatchPatch(repo);

    const outcome = await new ProviderResultSyncService(watched.repo).applyFinishedFixture(
      makeFixture(),
      {},
      new Date(NOW.getTime() + 60_000),
    );

    expect(outcome).toMatchObject({ kind: "unchanged", result_version: 1 });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      finish_detected_at: finishAt,
      result_version: 1,
    });
    expect(watched.patches.every((fields) => !("finish_detected_at" in fields))).toBe(true);
  });

  it("AET 写入加时净增与 live_phase，结算仍用 90 分钟比分", async () => {
    const repo = await setup();
    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture({
        rawStatus: "AET",
        fulltime: { home: 2, away: 2 },
        extraScore: { home: 1, away: 0 },
      }),
      {},
      NOW,
    );

    expect(outcome).toMatchObject({ kind: "applied" });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      regular_home_score: 2,
      regular_away_score: 2,
      extra_home_score: 1,
      extra_away_score: 0,
      live_phase: "aet",
    });
  });

  it("PEN 写入点球比分与 live_phase，常规比分保持 90 分钟", async () => {
    const repo = await setup();
    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(
      makeFixture({
        rawStatus: "PEN",
        fulltime: { home: 1, away: 1 },
        extraScore: { home: 0, away: 0 },
        penaltyScore: { home: 4, away: 3 },
      }),
      {},
      NOW,
    );

    expect(outcome).toMatchObject({ kind: "applied" });
    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      regular_home_score: 1,
      regular_away_score: 1,
      extra_home_score: 0,
      extra_away_score: 0,
      penalty_home_score: 4,
      penalty_away_score: 3,
      live_phase: "pen_ft",
    });
  });

  it("冻结 Finished 时同步解除 LIVE_TOO_LONG，避免阻塞结算", async () => {
    const repo = await setup({ match_status: MatchStatus.Live, settlement_status: SettlementStatus.Pending });
    await repo.anomalies.insert({
      schema_version: 1,
      anomaly_id: newUuid(),
      anomaly_key: `${MATCH_ID}:${AnomalyType.LiveTooLong}`,
      match_id: MATCH_ID,
      type: AnomalyType.LiveTooLong,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: NOW,
      last_seen_at: NOW,
      occurrence_count: 3,
      details: { minutes_live: 151 },
      resolved_at: null,
      resolution: null,
    });

    const outcome = await new ProviderResultSyncService(repo).applyFinishedFixture(makeFixture(), {}, NOW);

    expect(outcome.kind).toBe("applied");
    expect(await repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.LiveTooLong}`)).toMatchObject({
      status: AnomalyStatus.Resolved,
      resolution: "match_finished",
    });
  });

  it("applyFinishedFixture 同步将有效数据源写入 result_provider 与 result_provider_used (CR-V03-09)", async () => {
    const repo = await setup();
    await repo.matchProviderMappings.insert({
      ...makeProviderMapping(),
      provider: Provider.FiveDollar,
    });
    await new ProviderResultSyncService(repo).applyFinishedFixture(
      {
        ...makeFixture({ provider: Provider.FiveDollar }),
        resultProvider: Provider.Bsd,
        comparedProviders: [Provider.Bsd],
      },
      {},
      NOW,
    );

    expect(await repo.matches.findById(MATCH_ID)).toMatchObject({
      result_provider: Provider.Bsd,
      result_provider_used: Provider.Bsd,
      compared_providers: [Provider.Bsd],
    });

    const repo2 = await setup();
    await repo2.matchProviderMappings.insert({
      ...makeProviderMapping(),
      provider: Provider.FiveDollar,
    });
    await new ProviderResultSyncService(repo2).applyFinishedFixture(
      makeFixture({
        provider: Provider.FiveDollar,
      }),
      {},
      NOW,
    );
    expect(await repo2.matches.findById(MATCH_ID)).toMatchObject({
      result_provider: Provider.FiveDollar,
      result_provider_used: Provider.FiveDollar,
    });
  });

  it("[F2] applyFinishedFixture 写入或确认正式比分时自动 resolve 陈旧 NS/TBD 的 PROVIDER_STATE_CONFLICT，但保留 CANC 等真实冲突", async () => {
    const repo = await setup({ match_status: MatchStatus.Live });
    await repo.anomalies.insert({
      schema_version: 1,
      anomaly_id: newUuid(),
      anomaly_key: `${MATCH_ID}:${AnomalyType.ProviderStateConflict}`,
      match_id: MATCH_ID,
      type: AnomalyType.ProviderStateConflict,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: new Date(NOW.getTime() - 60_000),
      last_seen_at: new Date(NOW.getTime() - 60_000),
      occurrence_count: 2,
      details: {
        provider_match_id: PROVIDER_MATCH_ID,
        provider_status: "NS",
        current_match_status: MatchStatus.Live,
      },
      resolved_at: null,
      resolution: null,
    });

    await new ProviderResultSyncService(repo).applyFinishedFixture(makeFixture(), {}, NOW);
    await expect(
      repo.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      resolution: "auto_resolved_stale_ns_on_finished",
      resolved_at: NOW,
    });

    // 同分二次确认也应清理遗留的 TBD 冲突，而不影响 CANC 等非滞后 Scheduled 冲突
    const repo2 = await setup(
      {
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Waiting,
        regular_home_score: 2,
        regular_away_score: 1,
        result_version: 1,
        result_source: ResultSource.Provider,
        finish_detected_at: NOW,
      },
      makeResult(),
    );
    await repo2.anomalies.insert({
      schema_version: 1,
      anomaly_id: newUuid(),
      anomaly_key: `${MATCH_ID}:${AnomalyType.ProviderStateConflict}`,
      match_id: MATCH_ID,
      type: AnomalyType.ProviderStateConflict,
      blocking: true,
      status: AnomalyStatus.Open,
      first_seen_at: NOW,
      last_seen_at: NOW,
      occurrence_count: 1,
      details: { provider_status: "CANC", current_match_status: MatchStatus.Finished },
      resolved_at: null,
      resolution: null,
    });
    await new ProviderResultSyncService(repo2).applyFinishedFixture(makeFixture(), {}, NOW);
    await expect(
      repo2.anomalies.findByKey(`${MATCH_ID}:${AnomalyType.ProviderStateConflict}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: true,
    });
  });
});
