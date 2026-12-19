import { singleBatch } from "./provider-sync-test-batch.js";
import { describe, expect, it, vi } from "vitest";
import { FIXED_CONFIG_V1 } from "../domain/config.js";
import { MatchLivePhase, MatchStatus, Provider, SettlementStatus, SyncJobStatus, SyncJobType } from "../domain/enums.js";
import { validationError } from "../domain/errors.js";
import { newUuid } from "../domain/ids.js";
import type { Match, SyncLog } from "../domain/types.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import { ProviderBudgetDeferredError, ProviderBudgetDeniedError } from "../provider/budget.js";
import { makeApiFixture } from "../provider/fixture-factory.js";
import {
  ProviderDataError,
  ProviderError,
  ProviderHttpError,
  ProviderPartialProgressError,
  ProviderQuotaExceededError,
  ProviderStaleAttemptError,
} from "../provider/http.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { applyJitter } from "../sync/config.js";
import { planDueProviderJobs, runDueProviderJobs } from "../runtime/scheduled-jobs.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import { ProviderResultSyncService } from "./provider-result-sync.js";
import { pollDueMatches } from "./due-match-poll-run.js";
import {
  decideBatchResume,
  ProviderFixtureSyncJobService,
  type ProviderFixtureBatchItem,
} from "./provider-sync-job.js";

const NOW = new Date("2026-08-09T00:00:00.000Z");

function makeMatch(): Match {
  const kickoffAt = new Date("2026-08-09T12:00:00.000Z");
  const matchId = newUuid();
  return {
    schema_version: 1,
    match_id: matchId,
    canonical_match_id: matchId,
    superseded_by: null,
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
    created_at: NOW,
    updated_at: NOW,
  };
}

async function seedMatch(
  repo: InMemoryRepository,
  match: Match,
  providerMatchId: string,
  provider: Provider = Provider.ApiFootball,
): Promise<void> {
  await repo.matches.insert(match);
  await repo.matchProviderMappings.insert({
    schema_version: 1,
    match_id: match.match_id,
    provider,
    provider_match_id: providerMatchId,
    created_at: NOW,
    updated_at: NOW,
  });
}

function item(fixture: ApiFootballFixture): ProviderFixtureBatchItem {
  return { fixture, payload: { fixture_id: fixture.fixture.id } };
}

function recordingSyncLogs() {
  return {
    insert: vi.fn(async (_log: SyncLog) => undefined),
    update: vi.fn(async (_log: SyncLog) => undefined),
  };
}

function makeDeferredLog(overrides: Partial<SyncLog> = {}): SyncLog {
  const startedAt = new Date(NOW.getTime() - 60_000);
  return {
    schema_version: 1,
    sync_job_id: newUuid(),
    job_type: SyncJobType.LiveMatch,
    status: "deferred",
    started_at: startedAt,
    finished_at: startedAt,
    attempt_count: 1,
    items_read: 0,
    items_changed: 0,
    items_failed: 0,
    last_error_code: "INTERNAL_ERROR",
    last_error_message: "temporary failure",
    retry_attempt: 0,
    next_attempt_at: new Date(NOW.getTime() - 1_000),
    created_at: startedAt,
    ...overrides,
  };
}

async function confirmDueFinishes(repo: InMemoryRepository, serverNow: Date) {
  return pollDueMatches({
    repo,
    serverNow,
    observe: async (match) => {
      const snapshot = match.finish_first_snapshot;
      if (snapshot == null) return null;
      return {
        live_phase: MatchLivePhase.Ft,
        match_status: MatchStatus.Finished,
        provider: snapshot.provider,
        regular_home_score: snapshot.home_score,
        regular_away_score: snapshot.away_score,
      };
    },
    freeze: async ({ match, snapshot, now }) => {
      const mappings = await repo.matchProviderMappings.findByMatchId(match.match_id);
      const mapping = mappings.find((row) => row.provider === snapshot.provider) ?? mappings[0];
      if (mapping === undefined) return match;
      await new ProviderResultSyncService(repo).applyFinishedFixture({
        provider: snapshot.provider as Provider,
        providerMatchId: mapping.provider_match_id,
        status: { kind: "finished" },
        fulltime: { home: snapshot.home_score, away: snapshot.away_score },
        rawStatus: "FT",
        resultProvider: snapshot.provider as Provider,
        comparedProviders: [snapshot.provider as Provider],
      }, { reason: "test_due_match_poll_freeze" }, now);
      return (await repo.matches.findById(match.match_id)) ?? match;
    },
  });
}

describe("ProviderFixtureSyncJobService", () => {
  it("恢复任务在锁内再次检查延期任务的一小时间隔", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({ job_type: SyncJobType.StaleRecovery }));
    const load = vi.fn(async function* () { yield []; });
    const service = new ProviderFixtureSyncJobService(repo, { applyFixture: vi.fn() }, {}, { dueIntervalMs: 60 * 60_000 });
    expect(await service.run(SyncJobType.StaleRecovery, load, NOW)).toMatchObject({ kind: "skipped", reason: "not_due_after_lock" });
    expect(load).not.toHaveBeenCalled();
  });
  it("applies each batch before requesting the next and accumulates failures", async () => {
    const repo = new InMemoryRepository();
    const events: string[] = [];
    const applyFixture = vi.fn(async (fixture: ApiFootballFixture) => {
      events.push(`apply-${fixture.fixture.id}`);
      if (fixture.fixture.id === 2) return { kind: "failed" as const, match_id: null, anomaly_types: [] };
      return { kind: "applied" as const, match_id: "match", result_version: 1, settlement_status: SettlementStatus.Waiting };
    });
    const service = new ProviderFixtureSyncJobService(repo, { applyFixture }, { random: () => 0.5 });
    async function* load() {
      events.push("load-first");
      yield [item(makeApiFixture({ fixtureId: 1 })), item(makeApiFixture({ fixtureId: 2 }))];
      events.push("load-second");
      yield [item(makeApiFixture({ fixtureId: 3 }))];
    }
    const result = await service.run(SyncJobType.PostFinishVerify, load, NOW);
    expect(events).toEqual(["load-first", "apply-1", "apply-2", "load-second", "apply-3"]);
    expect(result).toMatchObject({ kind: "deferred", items_read: 3, items_changed: 2, items_failed: 1, failure_diagnostics: [{ provider_fixture_id: "2" }] });
    expect(await repo.syncLogs.findLatestByJobType!(SyncJobType.PostFinishVerify)).toMatchObject({ items_read: 3, items_changed: 2, items_failed: 1 });
  });
  it.each([SyncJobType.FutureSchedule, SyncJobType.FullScheduleVerify])(
    "%s 将旧来源记录交给比赛同步解析有效记录",
    async (jobType) => {
      const repo = new InMemoryRepository();
      const old = makeMatch();
      const current = makeMatch();
      await seedMatch(repo, old, "1100001");
      await seedMatch(repo, current, "1100002");
      await repo.matches.update({ ...old, canonical_match_id: current.match_id, superseded_by: current.match_id });
      const applyFixture = vi.fn(async () => ({
        kind: "unchanged" as const,
        match_id: current.match_id,
        match_status: MatchStatus.Scheduled,
      }));
      const service = new ProviderFixtureSyncJobService(repo, { applyFixture });

      await service.run(jobType, singleBatch(async () => [
        item(makeApiFixture({ fixtureId: 1100001 })),
        item(makeApiFixture({ fixtureId: 1100002 })),
      ]), NOW);

      expect(applyFixture).toHaveBeenCalledTimes(2);
      expect(applyFixture).toHaveBeenCalledWith(
        expect.objectContaining({ fixture: expect.objectContaining({ id: 1100001 }) }),
        expect.anything(),
        NOW,
      );
      expect(applyFixture).toHaveBeenCalledWith(
        expect.objectContaining({ fixture: expect.objectContaining({ id: 1100002 }) }),
        expect.anything(),
        NOW,
      );
    },
  );
  it.each([SyncJobType.FutureSchedule, SyncJobType.FullScheduleVerify])(
    "%s 悬空映射交给比赛同步并记录失败项",
    async (jobType) => {
      const repo = new InMemoryRepository();
      const matchId = newUuid();
      await repo.matchProviderMappings.insert({
        schema_version: 1, match_id: matchId, provider: "api_football", provider_match_id: "1100001", created_at: NOW, updated_at: NOW,
      });
      const fixtureSync = new ProviderFixtureSyncService(repo);
      const applyFixture = vi.spyOn(fixtureSync, "applyFixture");
      const service = new ProviderFixtureSyncJobService(repo, fixtureSync, { random: () => 0.5 });
      const result = await service.run(jobType, singleBatch(async () => [item(makeApiFixture({ fixtureId: 1100001 }))]), NOW);
      expect(applyFixture).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ items_read: 1, items_failed: 1, failure_diagnostics: [{ provider_fixture_id: "1100001" }] });
    },
  );
  it("在 job lock 内批量应用 fixture，并记录 running/success 统计", async () => {
    const repo = new InMemoryRepository();
    const first = makeMatch();
    const second = makeMatch();
    await seedMatch(repo, first, "1100001");
    await seedMatch(repo, second, "1100002", Provider.FiveDollar);
    const syncLogs = recordingSyncLogs();
    const load = vi.fn(async (serverNow: Date) => {
      expect(serverNow).toBe(NOW);
      const authoritativeFixture = makeApiFixture({
        fixtureId: 1100002,
        statusShort: "FT",
        fulltimeHome: 2,
        fulltimeAway: 1,
      });
      authoritativeFixture.provider = Provider.FiveDollar;
      authoritativeFixture.league.id = "4160026622";
      return [
        item(makeApiFixture({ fixtureId: 1100001, statusShort: "TBD" })),
        item(authoritativeFixture),
      ];
    });

    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      new ProviderFixtureSyncService(repo),
      { sleep: async () => undefined },
    );

    await expect(service.run(SyncJobType.FutureSchedule, singleBatch(load), NOW)).resolves.toEqual({
      kind: "completed",
      job_type: SyncJobType.FutureSchedule,
      items_read: 2,
      items_changed: 1,
      items_failed: 0,
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(syncLogs.insert).toHaveBeenCalledWith(expect.objectContaining({
      job_type: SyncJobType.FutureSchedule,
      status: "running",
      attempt_count: 1,
      items_read: 0,
      items_changed: 0,
      items_failed: 0,
      finished_at: null,
    }));
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      job_type: SyncJobType.FutureSchedule,
      status: "success",
      items_read: 2,
      items_changed: 1,
      items_failed: 0,
      finished_at: NOW,
    }));
    expect(await repo.matches.findById(second.match_id)).toMatchObject({
      result_version: 0,
      next_poll_at: new Date(NOW.getTime() + 5 * 60_000),
      finish_first_snapshot: { provider: Provider.FiveDollar, home_score: 2, away_score: 1 },
    });
  });

  it("N127 Provider 网络失败时记录 failed log、释放锁且不改变比赛状态", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100003");
    const syncLogs = recordingSyncLogs();
    const failure = new Error("provider network unavailable");
    const load = vi.fn(async () => Promise.reject(failure));
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).resolves.toMatchObject({
      kind: "deferred",
      job_type: SyncJobType.LiveMatch,
      retry_attempt: 0,
    });
    expect(await repo.matches.findById(match.match_id)).toEqual(match);
    expect(await repo.jobLocks.isHeld("sync:live_match", NOW)).toBe(false);
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "deferred",
      next_attempt_at: new Date(NOW.getTime() + 60_000),
      last_error_code: "INTERNAL_ERROR",
      last_error_message: "provider network unavailable",
    }));
  });

  it("N127 Provider 数据错误不可重试时记录 failed log、释放锁且不改变比赛状态", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100003");
    const syncLogs = recordingSyncLogs();
    const failure = new ProviderDataError("invalid data");
    const load = vi.fn(async () => Promise.reject(failure));
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      new ProviderFixtureSyncService(repo),
    );

    await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).rejects.toBe(failure);
    expect(await repo.matches.findById(match.match_id)).toEqual(match);
    expect(await repo.jobLocks.isHeld("sync:live_match", NOW)).toBe(false);
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      items_failed: 1,
      last_error_code: "PROVIDER_DATA_ERROR",
      last_error_message: "invalid data",
    }));
  });

  it("暂时 loader 失败按 32.8 的首次退避重试后继续完成任务", async () => {
    const repo = new InMemoryRepository();
    const syncLogs = recordingSyncLogs();
    const load = vi.fn().mockRejectedValueOnce(new Error("temporary network failure"));
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(service.run(SyncJobType.LiveMatch, load, NOW)).resolves.toEqual({
      kind: "deferred",
      job_type: SyncJobType.LiveMatch,
      retry_attempt: 0,
      http_failure_count: 1,
      entity_failure_count: 0,
      defer_reason: null,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
      last_error_code: "INTERNAL_ERROR",
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "deferred",
      attempt_count: 1,
    }));
  });

  it("上一轮 deferred 到期后本轮 load 成功则完成任务", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      retry_attempt: 0,
      next_attempt_at: new Date(NOW.getTime() - 1_000),
    }));
    const load = vi.fn(async () => []);
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).resolves.toEqual({
      kind: "completed",
      job_type: SyncJobType.LiveMatch,
      items_read: 0,
      items_changed: 0,
      items_failed: 0,
    });
    expect(load).toHaveBeenCalledTimes(1);
    const latest = await repo.syncLogs.findLatestByJobType!(SyncJobType.LiveMatch);
    expect(latest).toMatchObject({
      status: "success",
      attempt_count: 1,
      items_read: 0,
      items_changed: 0,
      items_failed: 0,
      finished_at: NOW,
    });
  });

  it("loader 重试边界固定为 5 次 retry，等待序列按 jitter 下界注入且不真实等待", async () => {
    const expectedDelaysMs = FIXED_CONFIG_V1.SYNC_RETRY_DELAYS_MINUTES.map((minutes) =>
      applyJitter(minutes * 60_000, FIXED_CONFIG_V1.SYNC_RETRY_JITTER_PERCENT, () => 0),
    );

    for (const retryAttempt of [0, 1, 2, 3, 4] as const) {
      const repo = new InMemoryRepository();
      if (retryAttempt > 0) {
        await repo.syncLogs.insert(makeDeferredLog({
          retry_attempt: retryAttempt - 1,
          started_at: new Date(NOW.getTime() - (retryAttempt + 1) * 60_000),
        }));
      }
      const load = vi.fn(async () => {
        throw new Error(`temporary failure ${retryAttempt}`);
      });
      const service = new ProviderFixtureSyncJobService(
        { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
        new ProviderFixtureSyncService(repo),
        { random: () => 0 },
      );

      const outcome = await service.run(SyncJobType.LiveMatch, singleBatch(load), NOW);
      expect(load).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        kind: "deferred",
        job_type: SyncJobType.LiveMatch,
        retry_attempt: retryAttempt,
      });
      if (outcome.kind !== "deferred") {
        throw new Error(`expected deferred for retry_attempt ${retryAttempt}`);
      }
      expect(outcome.next_attempt_at.getTime() - NOW.getTime()).toBe(expectedDelaysMs[retryAttempt]);
    }
  });

  it("第五次 retry 后仍失败时不再等待，sync_log 记录第六次最终尝试", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      retry_attempt: 4,
      started_at: new Date(NOW.getTime() - 60_000),
    }));
    const failure = new Error("provider unavailable");
    const load = vi.fn(async () => {
      throw failure;
    });
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).rejects.toMatchObject({
      code: "PROVIDER_RETRY_EXHAUSTED",
    });
    expect(load).toHaveBeenCalledTimes(1);
    const latest = await repo.syncLogs.findLatestByJobType!(SyncJobType.LiveMatch);
    expect(latest).toMatchObject({
      status: "failed",
      last_error_code: "PROVIDER_RETRY_EXHAUSTED",
    });
  });

  it("重试耗尽时预算延迟仍写 deferred，不升级为 PROVIDER_RETRY_EXHAUSTED", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      job_type: SyncJobType.FullScheduleVerify,
      league_id: "serie_a",
      retry_attempt: 4,
      started_at: new Date(NOW.getTime() - 60_000),
    }));
    const resetAt = new Date(NOW.getTime() + 5 * 60_000);
    const load = vi.fn(async () => {
      throw new ProviderBudgetDeferredError("minute_limit", resetAt);
    });
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    const outcome = await service.run(
      SyncJobType.FullScheduleVerify,
      singleBatch(load),
      NOW,
      "serie_a",
    );
    expect(outcome).toMatchObject({
      kind: "deferred",
      job_type: SyncJobType.FullScheduleVerify,
      retry_attempt: 5,
      last_error_code: "PROVIDER_BUDGET_DENIED",
    });
    if (outcome.kind !== "deferred") {
      throw new Error("expected deferred for budget denial after retries exhausted");
    }
    expect(outcome.next_attempt_at.getTime()).toBeGreaterThanOrEqual(resetAt.getTime());

    const latest = await repo.syncLogs.findLatestByJobType!(SyncJobType.FullScheduleVerify, {
      leagueId: "serie_a",
    });
    expect(latest).toMatchObject({
      status: "deferred",
      retry_attempt: 5,
      last_error_code: "PROVIDER_BUDGET_DENIED",
    });
    expect(latest?.next_attempt_at?.getTime()).toBeGreaterThanOrEqual(resetAt.getTime());
  });

  it("[P1-03] 任务退避 5 分钟时最终重试时间取 max(退避, 额度恢复)", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      job_type: SyncJobType.FullScheduleVerify,
      league_id: "serie_a",
      retry_attempt: 1,
      started_at: new Date(NOW.getTime() - 60_000),
    }));
    const quotaResetAt = new Date(NOW.getTime() + 2 * 60_000);
    const load = vi.fn(async () => {
      throw new ProviderBudgetDeferredError("minute_limit", quotaResetAt);
    });
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    const outcome = await service.run(
      SyncJobType.FullScheduleVerify,
      singleBatch(load),
      NOW,
      "serie_a",
    );
    expect(outcome).toMatchObject({
      kind: "deferred",
      job_type: SyncJobType.FullScheduleVerify,
      retry_attempt: 2,
    });
    if (outcome.kind !== "deferred") {
      throw new Error("expected deferred for budget denial");
    }
    expect(outcome.next_attempt_at.toISOString()).toBe(new Date(NOW.getTime() + 5 * 60_000).toISOString());
  });

  it("重试耗尽时普通网络错误仍抛 PROVIDER_RETRY_EXHAUSTED", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      job_type: SyncJobType.FullScheduleVerify,
      league_id: "serie_a",
      retry_attempt: 4,
      started_at: new Date(NOW.getTime() - 60_000),
    }));
    const load = vi.fn(async () => {
      throw new Error("network down");
    });
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(service.run(
      SyncJobType.FullScheduleVerify,
      singleBatch(load),
      NOW,
      "serie_a",
    )).rejects.toMatchObject({
      code: "PROVIDER_RETRY_EXHAUSTED",
    });
  });

  it("按现有 Provider/domain 错误分类决定是否重试", async () => {
    const cases = [
      { name: "HTTP 408", error: new ProviderHttpError(408, "timeout"), retryable: true },
      { name: "HTTP 500", error: new ProviderHttpError(500, "server error"), retryable: true },
      { name: "HTTP 429", error: new ProviderHttpError(429, "rate limited"), retryable: false },
      { name: "Provider data", error: new ProviderDataError("invalid data"), retryable: false },
      { name: "Provider base error", error: new ProviderError("PROVIDER_ERROR", "failed"), retryable: false },
      { name: "Provider budget denied", error: new ProviderBudgetDeniedError("minute_limit"), retryable: false },
      { name: "domain validation", error: validationError("invalid loader input"), retryable: false },
      { name: "ordinary network error", error: new Error("network down"), retryable: true },
    ] as const;

    for (const testCase of cases) {
      const repo = new InMemoryRepository();
      const syncLogs = recordingSyncLogs();
      const load = vi.fn(async () => {
        throw testCase.error;
      });
      const service = new ProviderFixtureSyncJobService(
        { jobLocks: repo.jobLocks, syncLogs },
        new ProviderFixtureSyncService(repo),
        { random: () => 0.5 },
      );

      if (testCase.retryable) {
        await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).resolves.toMatchObject({
          kind: "deferred",
        });
        expect(load, testCase.name).toHaveBeenCalledTimes(1);
        expect(syncLogs.update).toHaveBeenLastCalledWith(expect.objectContaining({
          status: "deferred",
        }));
      } else {
        await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).rejects.toBe(testCase.error);
        expect(load, testCase.name).toHaveBeenCalledTimes(1);
        expect(syncLogs.update).toHaveBeenLastCalledWith(expect.objectContaining({
          status: "failed",
        }));
      }
    }
  });

  it("Provider quota 超限不自动重试并记录最终失败尝试次数", async () => {
    const repo = new InMemoryRepository();
    const syncLogs = recordingSyncLogs();
    const sleep = vi.fn(async (_delayMs: number) => undefined);
    const quotaError = new ProviderQuotaExceededError(null);
    const load = vi.fn(async () => Promise.reject(quotaError));
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      new ProviderFixtureSyncService(repo),
      { sleep },
    );

    await expect(service.run(SyncJobType.LiveMatch, singleBatch(load), NOW)).rejects.toBe(quotaError);
    expect(load).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      attempt_count: 1,
      last_error_code: "PROVIDER_QUOTA_EXCEEDED",
    }));
  });

  it("HTTP 成功但全部入库失败时不持久化为 success，按退避延后补偿", async () => {
    const repo = new InMemoryRepository();
    const syncLogs = recordingSyncLogs();
    const applyFixture = vi.fn(async () => ({
      kind: "failed" as const,
      match_id: null,
      anomaly_types: [],
    }));
    const items = Array.from({ length: 100 }, (_, index) =>
      item(makeApiFixture({ fixtureId: 1110000 + index, statusShort: "TBD" })),
    );
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      { applyFixture },
      { random: () => 0.5 },
    );

    await expect(
      service.run(SyncJobType.FutureSchedule, singleBatch(async () => items), NOW),
    ).resolves.toEqual({
      kind: "deferred",
      job_type: SyncJobType.FutureSchedule,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
      retry_attempt: 0,
      http_failure_count: 0,
      entity_failure_count: 1,
      last_error_code: "PROVIDER_FIXTURE_FAILED",
      items_read: 100,
      items_changed: 0,
      items_failed: 100,
      failure_diagnostics: expect.any(Array),
      failure_diagnostics_omitted: 0,
    });
    expect(applyFixture).toHaveBeenCalledTimes(100);
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "deferred",
      items_read: 100,
      items_changed: 0,
      items_failed: 100,
      retry_attempt: 0,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
      last_error_code: "PROVIDER_FIXTURE_FAILED",
      failure_diagnostics_omitted: 0,
    }));
    expect(syncLogs.update).not.toHaveBeenCalledWith(expect.objectContaining({
      status: "success",
    }));
    const update = syncLogs.update.mock.calls.at(-1)?.[0];
    expect(update?.failure_diagnostics).toHaveLength(100);
  });

  it("部分入库成功时保留已写入结果，失败部分跨 tick 补偿且重放幂等", async () => {
    const repo = new InMemoryRepository();
    const scheduled = makeMatch();
    const result = makeMatch();
    await seedMatch(repo, scheduled, "1200001");
    await seedMatch(repo, result, "1200002", Provider.FiveDollar);
    const incompleteResult = makeApiFixture({
      fixtureId: 1200002,
      statusShort: "FT",
      fulltimeHome: null,
    });
    incompleteResult.provider = Provider.FiveDollar;
    incompleteResult.league.id = "4160026622";
    const loadIncomplete = async () => [
      item(makeApiFixture({ fixtureId: 1200001, statusShort: "TBD" })),
      item(incompleteResult),
    ];
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(
      service.run(SyncJobType.FutureSchedule, singleBatch(loadIncomplete), NOW),
    ).resolves.toEqual({
      kind: "deferred",
      job_type: SyncJobType.FutureSchedule,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
      retry_attempt: 0,
      http_failure_count: 0,
      entity_failure_count: 1,
      last_error_code: "PROVIDER_FIXTURE_FAILED",
      items_read: 2,
      items_changed: 1,
      items_failed: 1,
      failure_diagnostics: [expect.objectContaining({
        provider_fixture_id: "1200002",
        outcome: "failed",
        error_code: "INVALID_FINAL_SCORE",
      })],
      failure_diagnostics_omitted: 0,
    });
    const deferredLog = await repo.syncLogs.findLatestByJobType!(SyncJobType.FutureSchedule);
    expect(deferredLog).toMatchObject({
      status: "deferred",
      items_read: 2,
      items_changed: 1,
      items_failed: 1,
      retry_attempt: 0,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
    });
    await expect(repo.matches.findById(scheduled.match_id)).resolves.toMatchObject({
      kickoff_confirmed: false,
    });
    await expect(repo.matches.findById(result.match_id)).resolves.toMatchObject({
      match_status: MatchStatus.Scheduled,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
    });

    const correctedResult = makeApiFixture({
      fixtureId: 1200002,
      statusShort: "FT",
      fulltimeHome: 2,
      fulltimeAway: 1,
    });
    correctedResult.provider = Provider.FiveDollar;
    correctedResult.league.id = "4160026622";
    const loadCorrected = async () => [
      item(makeApiFixture({ fixtureId: 1200001, statusShort: "TBD" })),
      item(correctedResult),
    ];
    const nextTick = new Date(NOW.getTime() + 60_000);
    await expect(
      service.run(SyncJobType.FutureSchedule, singleBatch(loadCorrected), nextTick),
    ).resolves.toMatchObject({
      kind: "completed",
      items_read: 2,
      items_changed: 0,
      items_failed: 0,
    });
    await expect(repo.matches.findById(result.match_id)).resolves.toMatchObject({
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      next_poll_at: new Date(nextTick.getTime() + 5 * 60_000),
    });

    await confirmDueFinishes(repo, new Date(nextTick.getTime() + 5 * 60_000));
    await expect(repo.matches.findById(result.match_id)).resolves.toMatchObject({
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 1,
    });

    await expect(
      service.run(
        SyncJobType.FutureSchedule,
        singleBatch(loadCorrected),
        new Date(NOW.getTime() + 10 * 60_000),
      ),
    ).resolves.toMatchObject({
      kind: "completed",
      items_changed: 0,
      items_failed: 0,
    });
    await expect(repo.matches.findById(result.match_id)).resolves.toMatchObject({
      result_version: 1,
    });
  });

  it("单 fixture 的已隔离实体 fail-closed outcome 计入 items_failed 并写 failed 日志，不触发全局指数退避", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100004");
    const syncLogs = recordingSyncLogs();
    const load = vi.fn(async () => [
      item(makeApiFixture({ fixtureId: 1100004, statusShort: "FT", fulltimeHome: null })),
    ]);
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    await expect(service.run(SyncJobType.PostFinishVerify, singleBatch(load), NOW)).resolves.toEqual({
      kind: "completed",
      job_type: SyncJobType.PostFinishVerify,
      items_read: 1,
      items_changed: 0,
      items_failed: 1,
      failure_diagnostics: [expect.objectContaining({
        provider: "api_football",
        provider_fixture_id: "1100004",
        stage: "apply_fixture",
        outcome: "failed",
        error_code: "INVALID_FINAL_SCORE",
        reason_codes: ["INVALID_FINAL_SCORE"],
        match_id: match.match_id,
      })],
      failure_diagnostics_omitted: 0,
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
    });
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      items_read: 1,
      items_changed: 0,
      items_failed: 1,
    }));
  });

  it("full_schedule_verify 指定联赛时单条 fixture 实体级失败不整批退避", async () => {
    const repo = new InMemoryRepository();
    const syncLogs = recordingSyncLogs();
    const failedMatchId = newUuid();
    const applyFixture = vi.fn(async () => ({
      kind: "failed" as const,
      match_id: failedMatchId,
      anomaly_types: [],
    }));
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      { applyFixture },
      { random: () => 0.5 },
    );

    await expect(
      service.run(
        SyncJobType.FullScheduleVerify,
        singleBatch(async () => [item(makeApiFixture({ fixtureId: 1100007 }))]),
        NOW,
        "champions_league",
      ),
    ).resolves.toEqual({
      kind: "completed",
      job_type: SyncJobType.FullScheduleVerify,
      items_read: 1,
      items_changed: 0,
      items_failed: 1,
      failure_diagnostics: [expect.objectContaining({
        provider_fixture_id: "1100007",
        stage: "apply_fixture",
        outcome: "failed",
        match_id: failedMatchId,
      })],
      failure_diagnostics_omitted: 0,
    });
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      league_id: "champions_league",
      items_read: 1,
      items_failed: 1,
      failure_diagnostics: [expect.objectContaining({
        provider_fixture_id: "1100007",
        match_id: failedMatchId,
      })],
    }));
    const update = syncLogs.update.mock.calls.at(-1)?.[0];
    expect(update?.next_attempt_at).toBeUndefined();
    expect(update?.retry_attempt).toBeUndefined();
  });

  it("full_schedule_verify 指定联赛时 fixture 处理抛非实体异常仍按退避延后", async () => {
    const repo = new InMemoryRepository();
    const syncLogs = recordingSyncLogs();
    const applyFixture = vi.fn(async () => {
      throw new Error("fixture apply exploded");
    });
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs },
      { applyFixture },
      { random: () => 0.5 },
    );

    await expect(
      service.run(
        SyncJobType.FullScheduleVerify,
        singleBatch(async () => [item(makeApiFixture({ fixtureId: 1100008 }))]),
        NOW,
        "champions_league",
      ),
    ).resolves.toEqual({
      kind: "deferred",
      job_type: SyncJobType.FullScheduleVerify,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
      retry_attempt: 0,
      http_failure_count: 0,
      entity_failure_count: 1,
      last_error_code: "PROVIDER_FIXTURE_FAILED",
      items_read: 1,
      items_changed: 0,
      items_failed: 1,
      failure_diagnostics: [expect.objectContaining({
        provider_fixture_id: "1100008",
        stage: "apply_fixture",
        outcome: "exception",
        error_code: "INTERNAL_ERROR",
        match_id: null,
      })],
      failure_diagnostics_omitted: 0,
    });
    expect(syncLogs.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "deferred",
      league_id: "champions_league",
      items_read: 1,
      items_failed: 1,
      retry_attempt: 0,
      next_attempt_at: new Date(NOW.getTime() + 60_000),
    }));
  });

  it("锁被占用时跳过任务，不加载 fixture 也不创建 sync log", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const repo = new InMemoryRepository();
      await repo.jobLocks.acquire(
        "sync:post_finish_verify",
        "other-owner",
        new Date(NOW.getTime() + 60_000),
      );
      const syncLogs = recordingSyncLogs();
      const load = vi.fn(async () => []);
      const service = new ProviderFixtureSyncJobService(
        { jobLocks: repo.jobLocks, syncLogs },
        new ProviderFixtureSyncService(repo),
      );

      await expect(service.run(SyncJobType.PostFinishVerify, singleBatch(load), NOW)).resolves.toEqual({
        kind: "skipped",
        job_type: SyncJobType.PostFinishVerify,
        reason: "lock_held",
      });
      expect(load).not.toHaveBeenCalled();
      expect(syncLogs.insert).not.toHaveBeenCalled();
      expect(syncLogs.update).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("按同类 job key 获取 lease，初次 lease 基于获取时 wall-clock", async () => {
    vi.useFakeTimers({ now: new Date("2026-08-08T00:00:00.000Z") });
    try {
      const acquire = vi.fn(async (_lockKey: string, _ownerId: string, _leaseUntil: Date) => true);
      const release = vi.fn(async (_lockKey: string, _ownerId: string) => undefined);
      const syncLogs = recordingSyncLogs();
      const service = new ProviderFixtureSyncJobService(
        {
          jobLocks: {
            acquire,
            isHeld: vi.fn(async () => false),
            isHeldBy: vi.fn(async () => true),
            renew: vi.fn(async () => true),
            release,
          },
          syncLogs,
        },
        { applyFixture: vi.fn(async () => ({
          kind: "failed" as const,
          match_id: null,
          anomaly_types: [],
        })) },
      );

      await expect(
        service.run(SyncJobType.NearMatch, singleBatch(async () => []), NOW),
      ).resolves.toMatchObject({ kind: "completed", job_type: SyncJobType.NearMatch });

      const acquireCall = acquire.mock.calls[0];
      expect(acquireCall?.[0]).toBe("sync:near_match");
      expect(acquireCall?.[2]).toEqual(new Date(NOW.getTime() + 90_000));
      expect(release).toHaveBeenCalledWith("sync:near_match", acquireCall?.[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("队列延迟超过 90 秒后从实际获取时刻起算 lease，同时保留业务 server_now", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      const acquiredAt = new Date(NOW.getTime() + 120_000);
      const acquire = vi.fn(async (_lockKey: string, _ownerId: string, _leaseUntil: Date) => true);
      const syncLogs = recordingSyncLogs();
      const service = new ProviderFixtureSyncJobService(
        {
          jobLocks: {
            acquire,
            isHeld: vi.fn(async () => false),
            isHeldBy: vi.fn(async () => true),
            renew: vi.fn(async () => true),
            release: vi.fn(async () => undefined),
          },
          syncLogs,
        },
        { applyFixture: vi.fn(async () => ({
          kind: "failed" as const,
          match_id: null,
          anomaly_types: [],
        })) },
      );

      await expect(
        service.run(SyncJobType.NearMatch, singleBatch(async () => []), NOW),
      ).resolves.toMatchObject({ kind: "completed", job_type: SyncJobType.NearMatch });

      expect(acquire.mock.calls[0]?.[2]).toEqual(new Date(acquiredAt.getTime() + 90_000));
      expect(syncLogs.insert).toHaveBeenCalledWith(expect.objectContaining({ started_at: NOW, created_at: NOW }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("在半 lease 节点续租，并用 lease wall-clock 计算新的到期时间", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const acquire = vi.fn(async (_lockKey: string, _ownerId: string, _leaseUntil: Date) => true);
      const renew = vi.fn(async (_lockKey: string, _ownerId: string, _leaseUntil: Date) => true);
      const syncLogs = recordingSyncLogs();
      let releaseLoad: ((items: readonly ProviderFixtureBatchItem[]) => void) | undefined;
      const load = vi.fn(
        () => new Promise<readonly ProviderFixtureBatchItem[]>((resolve) => {
          releaseLoad = resolve;
        }),
      );
      const service = new ProviderFixtureSyncJobService(
        {
          jobLocks: {
            acquire,
            isHeld: vi.fn(async () => false),
            isHeldBy: vi.fn(async () => true),
            renew,
            release: vi.fn(async () => undefined),
          },
          syncLogs,
        },
        { applyFixture: vi.fn(async () => ({
          kind: "failed" as const,
          match_id: null,
          anomaly_types: [],
        })) },
      );

      const runPromise = service.run(SyncJobType.LiveMatch, singleBatch(load), NOW);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(renew).toHaveBeenCalledTimes(1);
      const renewCall = renew.mock.calls[0];
      expect(renewCall?.[0]).toBe("sync:live_match");
      expect(renewCall?.[1]).toBe(acquire.mock.calls[0]?.[1]);
      expect(renewCall?.[2]).toEqual(new Date(NOW.getTime() + 120_000));

      releaseLoad?.([]);
      await expect(runPromise).resolves.toMatchObject({ kind: "completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("续租失败后停止后续续租尝试", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const syncLogs = recordingSyncLogs();
      let releaseLoad: ((items: readonly ProviderFixtureBatchItem[]) => void) | undefined;
      const load = vi.fn(
        () => new Promise<readonly ProviderFixtureBatchItem[]>((resolve) => {
          releaseLoad = resolve;
        }),
      );
      const applyFixture = vi.fn(async () => ({
        kind: "failed" as const,
        match_id: null,
        anomaly_types: [],
      }));
      const jobLocks = {
        acquire: vi.fn(async () => true),
        isHeld: vi.fn(async () => false),
        isHeldBy: vi.fn(async () => true),
        renew: vi.fn(async () => false),
        release: vi.fn(async () => undefined),
      };
      const service = new ProviderFixtureSyncJobService(
        { jobLocks, syncLogs },
        { applyFixture },
      );

      const runPromise = service.run(SyncJobType.LiveMatch, singleBatch(load), NOW);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(jobLocks.renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(jobLocks.renew).toHaveBeenCalledTimes(1);

      releaseLoad?.([item(makeApiFixture({ fixtureId: 1100005, statusShort: "TBD" }))]);
      await expect(runPromise).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      expect(applyFixture).not.toHaveBeenCalled();
      expect(syncLogs.update).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("续租异常后同样停止后续续租尝试并记录 failed log", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const syncLogs = recordingSyncLogs();
      const renewError = new Error("renew unavailable");
      let releaseLoad: ((items: readonly ProviderFixtureBatchItem[]) => void) | undefined;
      const load = vi.fn(
        () => new Promise<readonly ProviderFixtureBatchItem[]>((resolve) => {
          releaseLoad = resolve;
        }),
      );
      const jobLocks = {
        acquire: vi.fn(async () => true),
        isHeld: vi.fn(async () => false),
        isHeldBy: vi.fn(async () => true),
        renew: vi.fn(async () => {
          throw renewError;
        }),
        release: vi.fn(async () => undefined),
      };
      const service = new ProviderFixtureSyncJobService(
        { jobLocks, syncLogs },
        { applyFixture: vi.fn(async () => ({
          kind: "failed" as const,
          match_id: null,
          anomaly_types: [],
        })) },
      );

      const runPromise = service.run(SyncJobType.LiveMatch, singleBatch(load), NOW);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(jobLocks.renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(jobLocks.renew).toHaveBeenCalledTimes(1);

      releaseLoad?.([]);
      await expect(runPromise).rejects.toMatchObject({
        code: "INTERNAL_ERROR",
        message: "Provider 同步锁续租失败",
      });
      expect(syncLogs.update).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("executeHeldByCaller 不再 acquire/release，批次由持锁调用方复用（P1-2 方案 A）", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100006");
    const syncLogs = recordingSyncLogs();
    const acquire = vi.fn(async (_lockKey: string, _ownerId: string, _leaseUntil: Date) => true);
    const release = vi.fn(async (_lockKey: string, _ownerId: string) => undefined);
    const service = new ProviderFixtureSyncJobService(
      {
        jobLocks: {
          acquire,
          isHeld: vi.fn(async () => false),
          isHeldBy: vi.fn(async () => true),
          renew: vi.fn(async () => true),
          release,
        },
        syncLogs,
      },
      new ProviderFixtureSyncService(repo),
      { sleep: async () => undefined },
    );
    const load = vi.fn(async () => [
      item(makeApiFixture({ fixtureId: 1100006, statusShort: "TBD" })),
    ]);

    await expect(
      service.executeHeldByCaller(SyncJobType.FutureSchedule, singleBatch(load), NOW, "external-owner"),
    ).resolves.toEqual({
      kind: "completed",
      job_type: SyncJobType.FutureSchedule,
      items_read: 1,
      items_changed: 1,
      items_failed: 0,
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      match_status: MatchStatus.Scheduled,
      kickoff_confirmed: false,
    });
  });

  it("无效 server_now 时在获取 Provider job lock 前 Fail Closed", async () => {
    const jobLocks = {
      acquire: vi.fn(async () => true),
      isHeld: vi.fn(async () => false),
      isHeldBy: vi.fn(async () => true),
      renew: vi.fn(async () => true),
      release: vi.fn(async () => undefined),
    };
    const syncLogs = recordingSyncLogs();
    const load = vi.fn(async () => [] as ProviderFixtureBatchItem[]);
    const service = new ProviderFixtureSyncJobService(
      { jobLocks, syncLogs },
      {
        applyFixture: vi.fn(async () => ({
          kind: "failed" as const,
          match_id: null,
          anomaly_types: [],
        })),
      },
    );

    await expect(
      service.run(SyncJobType.LiveMatch, singleBatch(load), new Date("invalid")),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(jobLocks.acquire).not.toHaveBeenCalled();
    expect(syncLogs.insert).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });
});

describe("Provider 调度联赛隔离", () => {
  it("赛程任务为每个到期联赛分别生成 run 决策，首个联赛被跳过时不阻断其它联赛", async () => {
    const dueLeagues = vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) =>
      jobType === SyncJobType.FullScheduleVerify ? ["premier_league", "la_liga"] : [],
    );
    const decisions = await planDueProviderJobs({
      cloudDb: { query: vi.fn(async () => []) } as never,
      namespace: "football_test",
      providerRegistry: { dueLeagues } as never,
      syncLeagueIds: ["premier_league", "la_liga"],
      sourceIds: ["fd"],
      profile: "test",
      serverNow: NOW,
    });

    expect(decisions.filter((decision) => decision.task === SyncJobType.FullScheduleVerify)).toEqual([
      { task: SyncJobType.FullScheduleVerify, action: "run", reason: "due", league_id: "premier_league" },
      { task: SyncJobType.FullScheduleVerify, action: "run", reason: "due", league_id: "la_liga" },
    ]);
  });

  it("调度异常时丢弃待提交的联赛成功候选，不推进业务完成时间", async () => {
    const dueLeagues = vi.fn(async (_leagueIds: readonly string[], jobType: SyncJobType) =>
      jobType === SyncJobType.FutureSchedule ? ["premier_league"] : [],
    );
    const commitPendingLeagueSuccess = vi.fn(async () => undefined);
    const discardPendingLeagueSuccess = vi.fn();
    const dispatchRun = vi.fn(async (jobType: string) => {
      if (jobType === SyncJobType.FutureSchedule) throw new Error("fixture exception");
      return {
        kind: "completed",
        fixtures: {
          kind: "completed",
          job_type: jobType,
          items_read: 0,
          items_changed: 0,
          items_failed: 0,
        },
      };
    });
    const recentlySuccessful = new Set<string>([
      SyncJobType.LiveMatch,
      SyncJobType.NearMatch,
      SyncJobType.PostFinishVerify,
      SyncJobType.ProviderReconcile,
    ]);

    const result = await runDueProviderJobs({
      cloudDb: {
        query: vi.fn(async (_collection: string, filter: { job_type?: string }) => (
          filter.job_type !== undefined && recentlySuccessful.has(filter.job_type)
            ? [{ job_type: filter.job_type, status: "success", started_at: NOW }]
            : []
        )),
      } as never,
      namespace: "football_test",
      dispatcher: { run: dispatchRun } as never,
      providerRegistry: {
        dueLeagues,
        commitPendingLeagueSuccess,
        discardPendingLeagueSuccess,
      } as never,
      syncLeagueIds: ["premier_league"],
      sourceIds: ["fd"],
      profile: "test",
      reconcile: { run: vi.fn(async () => ({ kind: "completed" })) } as never,
      staleRecovery: { run: vi.fn(async () => ({ kind: "completed", items_failed: 0 })) } as never,
      serverNow: NOW,
      log: vi.fn(),
    });

    expect(dispatchRun).toHaveBeenCalledWith(SyncJobType.FutureSchedule, NOW, "premier_league");
    expect(discardPendingLeagueSuccess).toHaveBeenCalledWith(SyncJobType.FutureSchedule);
    expect(commitPendingLeagueSuccess).not.toHaveBeenCalled();
    expect(result.failed).toEqual(expect.arrayContaining([
      { task: `${SyncJobType.FutureSchedule}:premier_league`, reason: "exception" },
    ]));
  });
});

describe("Slice 4 A-S3-02 / A-S3-10 调度收敛验证", () => {
  it("5d 先报 FT 返回 ProviderResultPending 不触发全局 30m 指数退避 (A-S3-02)", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "5d-fast", Provider.FiveDollar);
    const fiveDFixture = makeApiFixture({ fixtureId: 500001, statusShort: "FT", fulltimeHome: 2, fulltimeAway: 1 });
    fiveDFixture.provider = Provider.FiveDollar;
    fiveDFixture.fixture.id = "5d-fast";
    fiveDFixture.league.id = "4160026622";
    const service = new ProviderFixtureSyncJobService(repo, new ProviderFixtureSyncService(repo));

    const outcome = await service.run(SyncJobType.LiveMatch, singleBatch(async () => [item(fiveDFixture)]), NOW);
    expect(outcome).toEqual({
      kind: "completed",
      job_type: SyncJobType.LiveMatch,
      items_read: 1,
      items_changed: 0,
      items_failed: 0,
    });
    expect(await repo.syncLogs.findLatestByJobType!(SyncJobType.LiveMatch)).toMatchObject({
      status: SyncJobStatus.Success,
      items_failed: 0,
    });
  });

  it("超过 JOB_LEASE_MINUTES 的僵死 running 日志在锁内资格复核按 failed 冷却收敛 (A-S3-10)", async () => {
    const repo = new InMemoryRepository();
    const staleStartedAt = new Date(NOW.getTime() - (FIXED_CONFIG_V1.JOB_LEASE_MINUTES + 1) * 60_000);
    await repo.syncLogs.insert({
      schema_version: 1,
      sync_job_id: "zombie-running",
      job_type: SyncJobType.NearMatch,
      status: SyncJobStatus.Running,
      started_at: staleStartedAt,
      finished_at: null,
      attempt_count: 1,
      items_read: 0,
      items_changed: 0,
      items_failed: 0,
      last_error_code: null,
      last_error_message: null,
      created_at: staleStartedAt,
    });
    const service = new ProviderFixtureSyncJobService(
      repo,
      { applyFixture: vi.fn(async () => ({ kind: "unchanged" as const, match_id: "m", match_status: MatchStatus.Scheduled })) },
      {},
      { dueIntervalMs: 30 * 60_000 },
    );
    // 经过 11m (< 30m 正常周期)，僵死 running 按 failedCooldownMs=30m 等待而不按未过期锁定到整周期外；若经过 30m 则恢复运行
    await expect(service.run(SyncJobType.NearMatch, singleBatch(async () => []), NOW))
      .resolves.toMatchObject({ kind: "skipped", reason: "not_due_after_lock" });
    await expect(service.run(SyncJobType.NearMatch, singleBatch(async () => []), new Date(staleStartedAt.getTime() + 30 * 60_000)))
      .resolves.toMatchObject({ kind: "completed" });
  });

  it("前次因 PROVIDER_BUDGET_DENIED 延后达到上限后，后续瞬时 504 从 retry_attempt=0 起算退避而非立即抛 PROVIDER_RETRY_EXHAUSTED", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      job_type: SyncJobType.FutureSchedule,
      league_id: "premier_league",
      retry_attempt: 6,
      last_error_code: "PROVIDER_BUDGET_DENIED",
      last_error_message: "day_limit",
      started_at: new Date(NOW.getTime() - 60_000),
    }));
    const load = vi.fn(async () => {
      throw new ProviderHttpError(504, "collector timeout");
    });
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    const outcome = await service.run(
      SyncJobType.FutureSchedule,
      singleBatch(load),
      NOW,
      "premier_league",
    );
    expect(outcome).toMatchObject({
      kind: "deferred",
      job_type: SyncJobType.FutureSchedule,
      retry_attempt: 0,
      last_error_code: "PROVIDER_HTTP_504",
    });
    const latest = await repo.syncLogs.findLatestByJobType!(SyncJobType.FutureSchedule, {
      leagueId: "premier_league",
    });
    expect(latest).toMatchObject({
      status: "deferred",
      retry_attempt: 0,
      last_error_code: "PROVIDER_HTTP_504",
    });
  });

  it("RV-04 loops 5 rounds rebuilding service: source_cooldown keeps http_failure_count=0, respects retryAt, real 504 uses slot 0 then 1", async () => {
    const repo = new InMemoryRepository();
    let clockMs = NOW.getTime();
    const makeService = () => new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    const runRound = async (errFactory: (now: Date) => Error) => {
      const roundNow = new Date(clockMs);
      const load = vi.fn(async () => {
        throw errFactory(roundNow);
      });
      return makeService().run(SyncJobType.FutureSchedule, singleBatch(load), roundNow, "fa_cup");
    };

    // Round 1: zero history + source_cooldown -> http_failure_count stays 0
    const r1 = await runRound(() => Object.assign(new ProviderHttpError(504, "cached 504"), {
      failureOrigin: "source_cooldown",
      deferReason: "source_cooldown",
    }));
    expect(r1).toMatchObject({ kind: "deferred", retry_attempt: 0, http_failure_count: 0, defer_reason: "source_cooldown" });
    expect((r1 as { next_attempt_at: Date }).next_attempt_at.getTime()).toBe(clockMs + 60_000);

    // Round 2: source_cooldown with explicit far retryAt (10m) -> respected, http_failure_count stays 0
    clockMs += 60_000;
    const farRetry = new Date(clockMs + 10 * 60_000);
    const r2 = await runRound(() => Object.assign(new ProviderHttpError(504, "cached 504"), {
      failureOrigin: "source_cooldown",
      deferReason: "source_cooldown",
      retryAt: farRetry,
    }));
    expect(r2).toMatchObject({ kind: "deferred", retry_attempt: 0, http_failure_count: 0, defer_reason: "source_cooldown" });
    expect((r2 as { next_attempt_at: Date }).next_attempt_at.getTime()).toBe(farRetry.getTime());

    // Round 3: first real 504 -> MUST use delay slot 0 (1m), NOT skip to slot 1!
    clockMs = farRetry.getTime();
    const r3 = await runRound(() => new ProviderHttpError(504, "real upstream timeout"));
    expect(r3).toMatchObject({ kind: "deferred", retry_attempt: 0, http_failure_count: 1, defer_reason: null });
    expect((r3 as { next_attempt_at: Date }).next_attempt_at.getTime()).toBe(clockMs + 60_000);

    // Round 4: interleaved source_cooldown -> preserves http_failure_count=1
    clockMs += 60_000;
    const r4 = await runRound(() => Object.assign(new ProviderHttpError(504, "cached 504"), {
      failureOrigin: "source_cooldown",
      deferReason: "source_cooldown",
    }));
    expect(r4).toMatchObject({ kind: "deferred", retry_attempt: 1, http_failure_count: 1, defer_reason: "source_cooldown" });
    expect((r4 as { next_attempt_at: Date }).next_attempt_at.getTime()).toBe(clockMs + 60_000);

    // Round 5: second real 504 -> uses delay slot 1 (2m), http_failure_count=2
    clockMs += 60_000;
    const r5 = await runRound(() => new ProviderHttpError(504, "real upstream timeout 2"));
    expect(r5).toMatchObject({ kind: "deferred", retry_attempt: 1, http_failure_count: 2, defer_reason: null });
    expect((r5 as { next_attempt_at: Date }).next_attempt_at.getTime()).toBe(clockMs + 2 * 60_000);

    const latest = await repo.syncLogs.findLatestByJobType?.(SyncJobType.FutureSchedule, { leagueId: "fa_cup" });
    expect(latest?.http_failure_count).toBe(2);
    expect(latest?.defer_reason).toBeNull();
  });

  it("RV-04 unifies batch 2+ iterator.next() errors into the same defer handler and preserves applied counts", async () => {
    const repo = new InMemoryRepository();
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );
    const loader = () => ({
      async *[Symbol.asyncIterator]() {
        yield [];
        throw new ProviderPartialProgressError({
          message: "page 2 partial",
          batchId: "batch-rv03-1",
          pageNo: 2,
          expiresAt: new Date(NOW.getTime() + 45 * 60_000),
          retryAt: new Date(NOW.getTime() + 60_000),
          calls: 14,
          failureOrigin: "collector_deadline",
        });
      },
    });
    const outcome = await service.run(SyncJobType.FutureSchedule, loader, NOW, "fa_cup");
    expect(outcome).toMatchObject({
      kind: "deferred",
      job_type: SyncJobType.FutureSchedule,
      defer_reason: "partial_progress",
      http_failure_count: 0,
      last_error_code: "PROVIDER_PARTIAL_PROGRESS",
      items_read: 0,
      items_changed: 0,
      items_failed: 0,
    });
  });

  it("RV-03 accepts real ProviderPartialProgressError on batch 1 and marks resume_expired when next retry reaches expiresAt", async () => {
    const repo = new InMemoryRepository();
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );

    const b1 = await service.run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => {
        throw new ProviderPartialProgressError({
          message: "page 1 partial",
          batchId: "batch-rv03-b1",
          pageNo: 1,
          expiresAt: new Date(NOW.getTime() + 45 * 60_000),
          retryAt: new Date(NOW.getTime() + 2 * 60_000),
          calls: 5,
          failureOrigin: "call_limit",
        });
      }),
      NOW,
      "fa_cup",
    );
    expect(b1).toMatchObject({
      kind: "deferred",
      defer_reason: "partial_progress",
      http_failure_count: 0,
      last_error_code: "PROVIDER_PARTIAL_PROGRESS",
    });
    expect((b1 as { next_attempt_at: Date }).next_attempt_at.getTime()).toBe(NOW.getTime() + 2 * 60_000);

    // When retryAt >= expiresAt, mark resume_expired (strict expires_at > now boundary)
    const expNow = new Date(NOW.getTime() + 10 * 60_000);
    const expired = await service.run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => {
        throw new ProviderPartialProgressError({
          message: "page 1 almost expired",
          batchId: "batch-rv03-exp",
          pageNo: 1,
          expiresAt: new Date(expNow.getTime() + 30_000),
          retryAt: new Date(expNow.getTime() + 60_000),
          calls: 5,
          failureOrigin: "collector_deadline",
        });
      }),
      expNow,
      "fa_cup",
    );
    expect(expired).toMatchObject({
      kind: "deferred",
      defer_reason: "resume_expired",
      http_failure_count: 0,
    });
  });

  it("RV-04 legacy PROVIDER_FIXTURE_FAILED does not count as HTTP failure for subsequent real 504", async () => {
    const repo = new InMemoryRepository();
    await repo.syncLogs.insert(makeDeferredLog({
      job_type: SyncJobType.FutureSchedule,
      league_id: "fa_cup",
      retry_attempt: 3,
      last_error_code: "PROVIDER_FIXTURE_FAILED",
      last_error_message: "entity failed",
      started_at: new Date(NOW.getTime() - 60_000),
    }));
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
    );
    const outcome = await service.run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => {
        throw new ProviderHttpError(504, "first real network error");
      }),
      NOW,
      "fa_cup",
    );
    expect(outcome).toMatchObject({
      kind: "deferred",
      retry_attempt: 0,
      http_failure_count: 1,
      defer_reason: null,
      last_error_code: "PROVIDER_HTTP_504",
    });
  });

  it("16.1 consecutive entity failures back off 1/2/5/10/30m then mark failed on round 6 (rebuilding service each round)", async () => {
    const repo = new InMemoryRepository();
    const fixtureItem = item(makeApiFixture({ fixtureId: 656600 }));
    const applyFixtureForJob = vi.fn(async () => ({
      kind: "failed" as const,
      match_id: "m-bad-score",
      anomaly_types: ["INVALID_FINAL_SCORE"],
    }));

    const expectedDelays = [1, 2, 5, 10, 30];
    let nowMs = NOW.getTime();
    for (let round = 0; round < 6; round += 1) {
      const serverNow = new Date(nowMs);
      const service = new ProviderFixtureSyncJobService(
        { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
        { applyFixture: applyFixtureForJob as never, applyFixtureForJob: applyFixtureForJob as never },
        { random: () => 0.5 },
      );
      const outcome = await service.run(
        SyncJobType.FutureSchedule,
        singleBatch(async () => [fixtureItem]),
        serverNow,
        "fa_cup",
      );
      if (round < 5) {
        expect(outcome).toMatchObject({
          kind: "deferred",
          retry_attempt: round,
          entity_failure_count: round + 1,
          http_failure_count: 0,
          last_error_code: "PROVIDER_FIXTURE_FAILED",
          items_failed: 1,
        });
        if (outcome.kind === "deferred") {
          const delayMinutes = (outcome.next_attempt_at.getTime() - serverNow.getTime()) / 60_000;
          expect(delayMinutes).toBe(expectedDelays[round]);
        }
      } else {
        expect(outcome).toMatchObject({
          kind: "completed",
          items_failed: 1,
        });
        const latest = await repo.syncLogs.findLatestByJobType?.(SyncJobType.FutureSchedule, { leagueId: "fa_cup" });
        expect(latest?.status).toBe(SyncJobStatus.Failed);
        expect(latest?.last_error_code).toBe("PROVIDER_FIXTURE_FAILED");
      }
      nowMs += 60 * 60_000;
    }
  });

  it("16.1 entity failure isolation: interleaved source_cooldown preserves count, 504 starts at slot 0, success resets, leagues isolate", async () => {
    const repo = new InMemoryRepository();
    const fixtureItem = item(makeApiFixture({ fixtureId: 656601 }));
    const makeSvc = () =>
      new ProviderFixtureSyncJobService(
        { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
        {
          applyFixture: vi.fn(async () => ({
            kind: "failed" as const,
            match_id: "m-1",
            anomaly_types: ["INVALID_FINAL_SCORE"],
          })) as never,
        },
        { random: () => 0.5 },
      );

    // Round 1: entity failure on fa_cup -> entity_failure_count=1, http_failure_count=0
    const r1 = await makeSvc().run(SyncJobType.FutureSchedule, singleBatch(async () => [fixtureItem]), NOW, "fa_cup");
    expect(r1).toMatchObject({ kind: "deferred", retry_attempt: 0, entity_failure_count: 1, http_failure_count: 0 });

    // Round 2: source_cooldown preserves entity_failure_count=1 and http_failure_count=0
    const cooldownErr = Object.assign(new ProviderHttpError(503, "cooldown"), {
      failureOrigin: "source_cooldown",
      deferReason: "source_cooldown",
    });
    const r2 = await makeSvc().run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => { throw cooldownErr; }),
      new Date(NOW.getTime() + 10 * 60_000),
      "fa_cup",
    );
    expect(r2).toMatchObject({
      kind: "deferred",
      defer_reason: "source_cooldown",
      entity_failure_count: 1,
      http_failure_count: 0,
    });

    // Round 3: real 504 uses slot 0 (http_failure_count 0 -> 1) while preserving entity_failure_count=1
    const r3 = await makeSvc().run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => { throw new ProviderHttpError(504, "timeout"); }),
      new Date(NOW.getTime() + 20 * 60_000),
      "fa_cup",
    );
    expect(r3).toMatchObject({
      kind: "deferred",
      retry_attempt: 0,
      http_failure_count: 1,
      entity_failure_count: 1,
    });

    // Other league la_liga is completely isolated -> entity_failure_count starts at 0
    const otherLeague = await makeSvc().run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => [fixtureItem]),
      new Date(NOW.getTime() + 20 * 60_000),
      "la_liga",
    );
    expect(otherLeague).toMatchObject({
      kind: "deferred",
      retry_attempt: 0,
      entity_failure_count: 1,
      http_failure_count: 0,
    });

    // Round 4: success on fa_cup resets both counts on next failure
    const okSvc = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      { applyFixture: vi.fn(async () => ({ kind: "applied" as const, match_id: "m-1" })) as never },
      { random: () => 0.5 },
    );
    const okOutcome = await okSvc.run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => [fixtureItem]),
      new Date(NOW.getTime() + 30 * 60_000),
      "fa_cup",
    );
    expect(okOutcome.kind).toBe("completed");

    const afterReset = await makeSvc().run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => [fixtureItem]),
      new Date(NOW.getTime() + 40 * 60_000),
      "fa_cup",
    );
    expect(afterReset).toMatchObject({
      kind: "deferred",
      retry_attempt: 0,
      entity_failure_count: 1,
      http_failure_count: 0,
    });
  });

  it("16.2 completionClock is honored at 299s / 300s / 301s elapsed and resume_expired keeps candidate >= explicit retryAt", async () => {
    const repo = new InMemoryRepository();
    for (const elapsedSec of [299, 300, 301]) {
      const serverNow = new Date(NOW.getTime() + elapsedSec * 10_000);
      const finished = new Date(serverNow.getTime() + elapsedSec * 1000);
      const service = new ProviderFixtureSyncJobService(
        { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
        new ProviderFixtureSyncService(repo),
        { random: () => 0.5 },
        { completionClock: () => finished },
      );
      const outcome = await service.run(
        SyncJobType.FutureSchedule,
        singleBatch(async () => {
          throw new ProviderHttpError(504, "slow timeout");
        }),
        serverNow,
        `league_${elapsedSec}`,
      );
      expect(outcome.kind).toBe("deferred");
      if (outcome.kind === "deferred") {
        expect(outcome.next_attempt_at.getTime()).toBe(finished.getTime() + 60_000);
      }
      const latest = await repo.syncLogs.findLatestByJobType?.(SyncJobType.FutureSchedule, { leagueId: `league_${elapsedSec}` });
      expect(latest?.finished_at?.getTime()).toBe(finished.getTime());
    }

    // resume_expired must preserve candidate (explicit retryAt) instead of falling back to earlier backoffAt
    const expNow = new Date(NOW.getTime() + 900_000);
    const explicitRetryAt = new Date(expNow.getTime() + 180_000);
    const expiresAt = new Date(expNow.getTime() + 120_000);
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      new ProviderFixtureSyncService(repo),
      { random: () => 0.5 },
      { completionClock: () => expNow },
    );
    const expired = await service.run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => {
        throw new ProviderPartialProgressError({
          message: "partial expired",
          batchId: "b-exp",
          pageNo: 1,
          expiresAt,
          retryAt: explicitRetryAt,
          calls: 6,
          failureOrigin: "collector_deadline",
        });
      }),
      expNow,
      "fa_cup",
    );
    expect(expired).toMatchObject({
      kind: "deferred",
      defer_reason: "resume_expired",
    });
    if (expired.kind === "deferred") {
      expect(expired.next_attempt_at.getTime()).toBe(explicitRetryAt.getTime());
    }
  });

  it("17.3 completionClock (+90s) governs finished_at and backoff base for entity INVALID_FINAL_SCORE failures", async () => {
    const repo = new InMemoryRepository();
    const serverNow = new Date("2026-12-19T02:00:00.000Z");
    const completedAt = new Date(serverNow.getTime() + 90_000);
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      {
        applyFixture: vi.fn(async () => ({
          kind: "failed" as const,
          match_id: "m-17-3",
          anomaly_types: ["INVALID_FINAL_SCORE"],
        })) as never,
      },
      { random: () => 0.5 },
      { completionClock: () => completedAt },
    );

    const outcome = await service.run(
      SyncJobType.FutureSchedule,
      singleBatch(async () => [item(makeApiFixture({ fixtureId: 656600 }))]),
      serverNow,
      "fa_cup",
    );

    expect(outcome.kind).toBe("deferred");
    if (outcome.kind === "deferred") {
      expect(outcome.next_attempt_at.getTime()).toBe(serverNow.getTime() + 150_000);
    }
    const latest = await repo.syncLogs.findLatestByJobType?.(SyncJobType.FutureSchedule, { leagueId: "fa_cup" });
    expect(latest?.finished_at?.getTime()).toBe(serverNow.getTime() + 90_000);
    expect(latest?.next_attempt_at?.getTime()).toBe(serverNow.getTime() + 150_000);
  });

  it("[A05] decideBatchResume marks resume_expired when next VPS trigger reaches page expiry and preserves quota/cooldown lower bounds", async () => {
    const now = new Date("2026-12-19T02:31:30.000Z");
    const backoffAt = new Date("2026-12-19T02:32:30.000Z");
    const quotaResetAt = new Date("2026-12-19T02:33:00.000Z");
    const cooldownUntil = new Date("2026-12-19T02:32:45.000Z");
    const pageExpiresAt = new Date("2026-12-19T02:46:00.000Z");
    const vpsTrigger = () => new Date("2026-12-19T02:46:00.000Z");

    const decision = decideBatchResume({
      now,
      backoffAt,
      quotaResetAt,
      cooldownUntil,
      pageExpiresAt,
      nextScheduledTriggerAt: vpsTrigger,
    });
    expect(decision).toEqual({
      decision: "RESTART",
      reason: "resume_expired",
      nextEligibleAt: quotaResetAt,
      nextDispatchAt: new Date("2026-12-19T02:46:00.000Z"),
      keepOldBatch: false,
    });

    // When trigger lands before expiry with enough window, keep old batch and DEFER
    const deferDecision = decideBatchResume({
      now,
      backoffAt,
      pageExpiresAt: new Date("2026-12-19T02:50:00.000Z"),
      minExecutionWindowMs: 2_000,
      safetyMarginMs: 1_000,
      nextScheduledTriggerAt: vpsTrigger,
    });
    expect(deferDecision).toEqual({
      decision: "DEFER",
      reason: "waiting_eligibility",
      nextEligibleAt: backoffAt,
      nextDispatchAt: new Date("2026-12-19T02:46:00.000Z"),
      keepOldBatch: true,
    });

    // End-to-end via ProviderFixtureSyncJobService using lockOptions.nextScheduledTriggerAt
    const repo = new InMemoryRepository();
    const service = new ProviderFixtureSyncJobService(
      { jobLocks: repo.jobLocks, syncLogs: repo.syncLogs },
      { applyFixture: vi.fn() },
      { random: () => 0.5 },
      {
        completionClock: () => now,
        nextScheduledTriggerAt: vpsTrigger,
      },
    );
    const outcome = await service.run(
      SyncJobType.FutureSchedule,
      async function* () {
        throw new ProviderPartialProgressError({
          message: "partial",
          batchId: "batch-a05",
          pageNo: 2,
          expiresAt: pageExpiresAt,
          retryAt: backoffAt,
          calls: 6,
          failureOrigin: "collector_deadline",
        });
      },
      now,
      "fa_cup",
    );
    expect(outcome).toMatchObject({
      kind: "deferred",
      defer_reason: "resume_expired",
      next_attempt_at: backoffAt,
    });

    // ProviderStaleAttemptError is classified as non-failure retryable stale_attempt
    const staleOutcome = await service.run(
      SyncJobType.FutureSchedule,
      async function* () {
        throw new ProviderStaleAttemptError({
          message: "stale",
          collectorExecution: "started",
          collectorCalls: 2,
          batchId: "batch-a05",
        });
      },
      now,
      "premier_league",
    );
    expect(staleOutcome).toMatchObject({
      kind: "deferred",
      defer_reason: "stale_attempt",
      http_failure_count: 0,
    });
  });
});
