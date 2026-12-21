import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  AnomalyStatus,
  AnomalyType,
  MatchStatus,
  Provider,
  ResultSource,
  SettlementStatus,
  SyncJobType,
} from "../domain/enums.js";
import { newUuid } from "../domain/ids.js";
import type { Match, Prediction, ProviderSnapshot, Team, TeamProviderMapping } from "../domain/types.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { InMemoryRepository, type AppRepository, type UnitOfWork } from "../infrastructure/repositories.js";
import { ProviderFixtureSyncService, type ApplyFixtureOptions } from "./provider-fixture-sync.js";
import { ProviderResultSyncService } from "./provider-result-sync.js";
import { persistAnomalyInTransaction } from "./anomaly-persistence.js";
import { resetSnapshotThrottles } from "./snapshot-throttle.js";

const NOW = new Date("2026-08-09T00:00:00.000Z");
beforeEach(() => resetSnapshotThrottles());

function makeMatch(overrides: Partial<Match> = {}): Match {
  const canonicalMatchIdentity = overrides.match_id ?? (newUuid());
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
    kickoff_at: new Date("2026-08-09T12:00:00.000Z"),
    kickoff_confirmed: true,
    prediction_deadline_at: new Date("2026-08-09T11:50:00.000Z"),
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

function makeSportApiFinishedFixture(
  providerMatchId: string,
  status: "FT" | "AET" | "PEN",
  score: { home: number; away: number },
): ApiFootballFixture {
  const fixture = makeFixture(providerMatchId, status, score, Provider.SportApi);
  fixture.league.id = "85";
  return fixture;
}

function makeFixture(
  providerMatchId: string,
  status: string,
  score?: { home: number | null; away: number | null },
  provider: Provider = Provider.ApiFootball,
): ApiFootballFixture {
  return {
    provider,
    fixture: {
      id: Number(providerMatchId),
      date: "2026-08-09T12:00:00.000Z",
      timestamp: Date.parse("2026-08-09T12:00:00.000Z") / 1000,
      status: { short: status },
    },
    league: {
      id: provider === Provider.FootballData ? "PL" : 39,
      season: 2026,
      round: "Regular Season - 1",
    },
    teams: {
      home: { id: 1001, name: "Home" },
      away: { id: 1002, name: "Away" },
    },
    ...(score === undefined ? {} : { score: { fulltime: score } }),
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

async function seedTeams(
  repo: InMemoryRepository,
  provider: Provider = Provider.ApiFootball,
): Promise<{ home_team_id: string; away_team_id: string }> {
  const homeTeamId = newUuid();
  const awayTeamId = newUuid();
  await repo.teams.insert(makeTeam(homeTeamId));
  await repo.teams.insert(makeTeam(awayTeamId));
  await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "1001", provider));
  await repo.teamProviderMappings.insert(makeTeamMapping(awayTeamId, "1002", provider));
  return { home_team_id: homeTeamId, away_team_id: awayTeamId };
}

async function seedChangedTeams(repo: InMemoryRepository): Promise<{
  home_team_id: string;
  away_team_id: string;
}> {
  const homeTeamId = newUuid();
  const awayTeamId = newUuid();
  await repo.teams.insert(makeTeam(homeTeamId));
  await repo.teams.insert(makeTeam(awayTeamId));
  await repo.teamProviderMappings.insert(makeTeamMapping(homeTeamId, "1001"));
  await repo.teamProviderMappings.insert(makeTeamMapping(awayTeamId, "1002"));
  return { home_team_id: homeTeamId, away_team_id: awayTeamId };
}

function makeSuccessSnapshot(
  matchId: string,
  providerMatchId: string,
  createdAt: Date,
): ProviderSnapshot {
  return {
    schema_version: 1,
    snapshot_id: newUuid(),
    provider: Provider.ApiFootball,
    entity_type: "match",
    entity_id: matchId,
    provider_entity_id: providerMatchId,
    event_type: "status_changed",
    payload: { sync: "success" },
    created_at: createdAt,
  };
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

describe("ProviderFixtureSyncService", () => {
  it("旧来源 ID 的采纳赛果观测写入有效记录", async () => {
    const repo = new InMemoryRepository();
    const original = makeMatch();
    await seedMatch(repo, original, "1199001");
    const effectiveId = newUuid();
    await repo.matches.insert({ ...original, match_id: effectiveId });
    await repo.matches.update({ ...original, superseded_by: effectiveId });
    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixture("1199001", "FT", { home: 2, away: 1 }), {}, NOW,
    );
    // ApiFootball 现已纳入兜底采纳源，单源合法 FT 进入完场二次确认（kind: "pending", anomaly_types: []）。
    expect(result).toMatchObject({ kind: "pending", match_id: effectiveId, anomaly_types: [] });
    expect(await repo.providerSnapshots.findByEntity("match", effectiveId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event_type: "result_observed", provider_entity_id: "1199001" }),
    ]));
    expect(await repo.providerSnapshots.findByEntity("match", original.match_id)).toEqual([]);
    expect(await repo.matches.findById(original.match_id)).toEqual({ ...original, superseded_by: effectiveId });
  });

  it("旧来源 ID 的无效赛果和异常写入有效记录", async () => {
    const repo = new InMemoryRepository();
    const original = makeMatch();
    await seedMatch(repo, original, "1199002");
    const effectiveId = newUuid();
    await repo.matches.insert({ ...original, match_id: effectiveId });
    await repo.matches.update({ ...original, superseded_by: effectiveId });
    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixture("1199002", "FT", { home: null, away: null }), {}, NOW,
    );
    expect(result).toMatchObject({ kind: "failed", match_id: effectiveId, anomaly_types: [AnomalyType.InvalidFinalScore] });
    expect(await repo.matches.findById(effectiveId)).toMatchObject({ match_status: MatchStatus.Finished });
    expect(await repo.anomalies.findByKey(`${effectiveId}:${AnomalyType.InvalidFinalScore}`)).not.toBeNull();
    expect(await repo.matches.findById(original.match_id)).toEqual({ ...original, superseded_by: effectiveId });
  });
  it("无效 server_now 在 fixture 主入口和事实写入前 Fail Closed", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100006");
    const transactionSpy = vi.spyOn(repo, "withTransaction");

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        makeFixture("1100006", "TBD"),
        {},
        new Date("invalid"),
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { field: "server_now" },
    });

    expect(transactionSpy).not.toHaveBeenCalled();
    await expect(repo.matches.findById(match.match_id)).resolves.toEqual(match);
    await expect(repo.providerSnapshots.findByEntity("match", match.match_id)).resolves.toEqual(
      [],
    );
    await expect(repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.LiveSyncStale}`)).resolves.toBeNull();
  });

  it("RP11：同一 fixture 的球队映射只查一轮，不在事务内重复查询", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100042");
    await seedChangedTeams(repo);

    // 事务内会新建一个共享 store 的仓储实例，所以直接在 store 的 Map 上计读取次数。
    const store = (repo as unknown as {
      store: { teamProviderMappingsByKey: Map<string, TeamProviderMapping> };
    }).store;
    const inner = store.teamProviderMappingsByKey;
    let lookups = 0;
    store.teamProviderMappingsByKey = new Proxy(inner, {
      get(target, property) {
        if (property === "get") lookups += 1;
        const value = Reflect.get(target, property) as unknown;
        // Map 方法要求 receiver 是真实 Map，否则报 incompatible receiver。
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixture("1100042", "NS"),
      { fixture: { id: 1100042, teams_changed: true } },
      NOW,
    );

    // 预检读 home/away 各一次；applyTeamChange 复用预加载结果，不再重复查。
    expect(lookups).toBe(2);
  });

  it.each([
    ["NS", MatchStatus.Scheduled],
    ["1H", MatchStatus.Live],
    ["PST", MatchStatus.Postponed],
    ["CANC", MatchStatus.Cancelled],
    ["ABD", MatchStatus.Abandoned],
  ] as const)(
    "主赛程源首次发现 %s fixture 且比赛不存在时建立 match 并应用状态",
    async (statusShort, expectedStatus) => {
      const repo = new InMemoryRepository();
      const teams = await seedTeams(repo);
      const fixture = makeFixture("1200001", statusShort);

      const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
        fixture,
        { fixture: { id: 1200001, status: statusShort } },
        NOW,
      );

      expect(outcome).toMatchObject({
        kind: "applied",
        match_status: expectedStatus,
      });
      const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
        Provider.ApiFootball,
        "1200001",
      );
      expect(mapping).not.toBeNull();
      expect(outcome.match_id).toBe(mapping!.match_id);
      await expect(repo.matches.findById(mapping!.match_id)).resolves.toMatchObject({
        home_team_id: teams.home_team_id,
        away_team_id: teams.away_team_id,
        match_status: expectedStatus,
        settlement_status:
          expectedStatus === MatchStatus.Cancelled
            ? SettlementStatus.Voided
            : SettlementStatus.Pending,
      });
    },
  );

  it("主赛程源首次发现已结束 fixture 时建档但不采信 football_data 单源赛果", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo, Provider.FootballData);
    const fixture = makeFixture(
      "1200002",
      "FT",
      { home: 2, away: 1 },
      Provider.FootballData,
    );

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture: { id: 1200002 }, score: { fulltime: { home: 2, away: 1 } } },
      NOW,
    );

    expect(outcome).toMatchObject({
      kind: "pending",
      anomaly_types: [AnomalyType.ProviderResultPending],
    });
    const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
      Provider.FootballData,
      "1200002",
    );
    expect(mapping).not.toBeNull();
    expect(outcome.match_id).toBe(mapping!.match_id);
    await expect(repo.matches.findById(mapping!.match_id)).resolves.toMatchObject({
      home_team_id: teams.home_team_id,
      away_team_id: teams.away_team_id,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
    });
    await expect(repo.matchResults.findLatestByMatch(mapping!.match_id)).resolves.toBeNull();
  });

  it("首次发现并重复输入同一已结束 fixture 时复用原 match_id 且不重复结算", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo, Provider.FootballData);
    const service = new ProviderFixtureSyncService(repo);
    const fixture = makeFixture(
      "1200003",
      "FT",
      { home: 2, away: 1 },
      Provider.FootballData,
    );

    const first = await service.applyFixture(fixture, { fixture: { id: 1200003 } }, NOW);
    const second = await service.applyFixture(
      fixture,
      { fixture: { id: 1200003 } },
      new Date(NOW.getTime() + 60_000),
    );

    expect(first).toMatchObject({ kind: "pending", anomaly_types: [AnomalyType.ProviderResultPending] });
    expect(second).toMatchObject({
      kind: "pending",
      match_id: first.match_id,
      anomaly_types: [AnomalyType.ProviderResultPending],
    });
    expect(first.match_id).toBeTruthy();
    await expect(repo.matches.findBySeason("2026_2027")).resolves.toHaveLength(1);
    await expect(repo.matchResults.findLatestByMatch(first.match_id!)).resolves.toBeNull();
  });

  it("次要源首次出现不复制比赛，仍按既有比赛匹配失败处理", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo, Provider.FiveDollar);
    const fixture = makeFixture(
      "1200004",
      "FT",
      { home: 1, away: 0 },
      Provider.FiveDollar,
    );
    fixture.league.id = "4160026622";

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        fixture,
        { fixture: { id: 1200004 } },
        NOW,
      ),
    ).resolves.toMatchObject({
      kind: "failed",
      match_id: null,
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });
    await expect(
      repo.matchProviderMappings.findByProviderAndExternalId(Provider.FiveDollar, "1200004"),
    ).resolves.toBeNull();
    await expect(repo.matches.findBySeason("2026_2027")).resolves.toEqual([]);
  });

  it("主赛程源延期且缺少可靠 kickoff 时不捏造比赛记录", async () => {
    const repo = new InMemoryRepository();
    await seedTeams(repo);
    const fixture = makeFixture("1200005", "PST");
    fixture.fixture.date = "";
    (fixture.fixture as { timestamp: unknown }).timestamp = null;

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        fixture,
        { fixture: { id: 1200005 } },
        NOW,
      ),
    ).resolves.toMatchObject({
      kind: "failed",
      match_id: null,
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });
    await expect(
      repo.matchProviderMappings.findByProviderAndExternalId(Provider.ApiFootball, "1200005"),
    ).resolves.toBeNull();
    await expect(repo.matches.findBySeason("2026_2027")).resolves.toEqual([]);
  });

  it("主入口同步 scheduled fixture 时应用 Provider 主客队变更保护", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100000");

    const nextTeams = await seedChangedTeams(repo);

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        makeFixture("1100000", "NS"),
        { fixture: { id: 1100000, teams_changed: true } },
        NOW,
      ),
    ).resolves.toMatchObject({ kind: "unchanged", match_id: match.match_id });

    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      home_team_id: nextTeams.home_team_id,
      away_team_id: nextTeams.away_team_id,
    });
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.TeamChangeAfterPrediction}`),
    ).resolves.toBeNull();
  });

  it("主入口首次发现已开赛 fixture 的球队变更时保持原比赛事实并报警", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100004");
    await seedChangedTeams(repo);

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        makeFixture("1100004", "1H"),
        { fixture: { id: 1100004, teams_changed: true } },
        NOW,
      ),
    ).resolves.toMatchObject({
      kind: "conflict",
      match_id: match.match_id,
      anomaly_type: AnomalyType.TeamChangeAfterPrediction,
    });

    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      home_team_id: match.home_team_id,
      away_team_id: match.away_team_id,
      match_status: MatchStatus.Scheduled,
    });
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.TeamChangeAfterPrediction}`),
    ).resolves.toMatchObject({ status: AnomalyStatus.Open, blocking: true });
  });

  it("将 scheduled fixture 交给状态同步并保持重复观察幂等", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100001");

    const service = new ProviderFixtureSyncService(repo);
    await expect(
      service.applyFixture(
        makeFixture("1100001", "TBD"),
        { fixture: { id: 1100001 } },
        NOW,
      ),
    ).resolves.toMatchObject({ kind: "applied", match_id: match.match_id });

    await expect(
      service.applyFixture(makeFixture("1100001", "TBD"), {}, NOW),
    ).resolves.toMatchObject({ kind: "unchanged", match_id: match.match_id });
    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      match_status: MatchStatus.Scheduled,
      kickoff_confirmed: false,
    });
  });

  it("将首次合法 FT 交给赛果同步时只进入 5 分钟二次确认而不写账本", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100002", Provider.FiveDollar);
    const fixture = makeFixture("1100002", "FT", { home: 2, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";

    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture: { id: 1100002 }, score: { fulltime: { home: 2, away: 1 } } },
      NOW,
    );

    expect(result).toMatchObject({
      kind: "pending",
      match_id: match.match_id,
      anomaly_types: [],
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      finish_first_seen_at: NOW,
      finish_first_snapshot: {
        provider: Provider.FiveDollar,
        home_score: 2,
        away_score: 1,
        seen_at: NOW,
      },
      next_poll_at: new Date(NOW.getTime() + 5 * 60_000),
      result_version: 0,
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
  });

  it("业务判断和 Provider 事实写入只使用注入的 server_now", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100008", Provider.FiveDollar);
    const fixture = makeFixture("1100008", "FT", { home: 2, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const serverNow = new Date("2026-08-09T00:07:00.000Z");

    vi.useFakeTimers({ now: new Date("2026-08-10T12:00:00.000Z") });
    try {
      await expect(
        new ProviderFixtureSyncService(repo).applyFixture(
          fixture,
          { fixture: { id: 1100008 }, score: { fulltime: { home: 2, away: 1 } } },
          serverNow,
        ),
      ).resolves.toMatchObject({ kind: "pending", match_id: match.match_id });

      await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
        finish_first_seen_at: serverNow,
        finish_first_snapshot: {
          provider: Provider.FiveDollar,
          home_score: 2,
          away_score: 1,
          seen_at: serverNow,
        },
        next_poll_at: new Date(serverNow.getTime() + 5 * 60_000),
        updated_at: serverNow,
      });
      await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
      expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).not.toEqual([]);
      expect((await repo.providerSnapshots.findByEntity("match", match.match_id))
        .every((snapshot) => snapshot.created_at.getTime() === serverNow.getTime())).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("级别过滤跳过时不写 provider_snapshots，也不写 anomalies", async () => {
    const repo = new InMemoryRepository();
    const service = new ProviderFixtureSyncService(repo);
    const fixture = makeFixture("1199101", "NS");
    // 制造一个非致命的 mapper warning（开球时间远离赛季缓冲），确认跳过分支不会落 snapshot。
    fixture.fixture.date = "2030-08-09T12:00:00.000Z";
    fixture.fixture.timestamp = Date.parse("2030-08-09T12:00:00.000Z") / 1000;
    vi.spyOn((service as unknown as { scheduleSync: { discover: () => Promise<unknown> } }).scheduleSync, "discover")
      .mockResolvedValue({
        kind: "skipped",
        reason: "cup_team_tier_excluded",
        match_id: null,
        provider_match_id: "1199101",
      });

    const result = await service.applyFixture(fixture, {}, NOW);

    expect(result).toMatchObject({ kind: "skipped", reason: "cup_team_tier_excluded" });
    expect(await repo.providerSnapshots.findByEntity("match", null)).toEqual([]);
    expect(await repo.anomalies.findPage({
      status: null,
      blocking: null,
      after: null,
      limit: 10,
    })).toMatchObject({ items: [] });
  });

  it("mapper 发现非法正式比分时不写分，标记 finished 并追加 snapshot 与 blocking anomaly", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100003");

    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixture("1100003", "FT", { home: null, away: 1 }),
      { fixture: { id: 1100003 }, score: { fulltime: { home: null, away: 1 } } },
      NOW,
    );

    expect(result).toMatchObject({
      kind: "failed",
      match_id: match.match_id,
      anomaly_types: [AnomalyType.InvalidFinalScore],
    });
    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settlement_status: SettlementStatus.Waiting,
    });
    expect(
      await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`),
    ).toMatchObject({
      blocking: true,
      status: "open",
    });
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).toHaveLength(1);
  });

  it("同错误 1 小时内只写一条 provider_error 快照，但 anomaly occurrence_count 照常递增", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100107");
    const service = new ProviderFixtureSyncService(repo);
    const payload = { fixture: { id: 1100107 } };
    const fixture = makeFixture("1100107", "FT", { home: null, away: null });

    await service.applyFixture(fixture, payload, NOW);
    await service.applyFixture(fixture, payload, new Date(NOW.getTime() + 30 * 60_000));
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).toHaveLength(1);
    const anomaly = await repo.anomalies.findByKey(
      `${match.match_id}:${AnomalyType.InvalidFinalScore}`,
    );
    expect(anomaly?.occurrence_count).toBeGreaterThanOrEqual(2);

    await service.applyFixture(fixture, payload, new Date(NOW.getTime() + 61 * 60_000));
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).toHaveLength(2);
  });

  it("合法 Provider 观察后确定性 resolve PROVIDER_DATA_INVALID，且保留比赛事实", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100007");
    const service = new ProviderFixtureSyncService(repo);

    const invalidFixture = makeFixture("1100007", "NS");
    invalidFixture.fixture.date = "invalid-kickoff";
    await expect(
      service.applyFixture(invalidFixture, { fixture: { id: 1100007 } }, NOW),
    ).resolves.toMatchObject({
      kind: "failed",
      match_id: match.match_id,
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });

    await expect(
      service.applyFixture(
        makeFixture("1100007", "NS"),
        { fixture: { id: 1100007, status: "NS" } },
        new Date("2026-08-09T00:03:00.000Z"),
      ),
    ).resolves.toMatchObject({ kind: "unchanged", match_id: match.match_id });

    await expect(repo.matches.findById(match.match_id)).resolves.toEqual(match);
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderDataInvalid}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      resolved_at: new Date("2026-08-09T00:03:00.000Z"),
      resolution: "provider data valid",
    });
  });

  it("结构非法 fixture（缺可识别标识）逐条失败并留 provider_error snapshot 证据", async () => {
    const repo = new InMemoryRepository();
    const service = new ProviderFixtureSyncService(repo);

    await expect(
      service.applyFixture({} as ApiFootballFixture, { fixture: {} }, NOW),
    ).resolves.toMatchObject({
      kind: "failed",
      match_id: null,
      anomaly_types: [AnomalyType.ProviderDataInvalid],
    });

    const evidence = await repo.providerSnapshots.findByEntity("match", null);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      event_type: "provider_error",
      provider_entity_id: "",
      payload: { fixture: {} },
    });
  });

  it("成功同步 live fixture 后评估并持久化 LIVE_TOO_LONG anomaly", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Live,
      period_anchor_at: new Date("2026-08-01T00:00:00.000Z"),
    });
    await seedMatch(repo, match, "1100005");

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        makeFixture("1100005", "1H"),
        { fixture: { id: 1100005 } },
        NOW,
      ),
    ).resolves.toMatchObject({ kind: "applied", match_id: match.match_id });

    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.LiveTooLong}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: true,
    });
  });

  it("live 且 10 分钟无成功同步时，conflict 路径也评估并 open LIVE_SYNC_STALE", async () => {
    const repo = new InMemoryRepository();
    const staleSince = new Date(NOW.getTime() - 11 * 60 * 1000);
    const match = makeMatch({
      match_status: MatchStatus.Live,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
    });
    await seedMatch(repo, match, "1100090");
    await repo.providerSnapshots.insert(makeSuccessSnapshot(match.match_id, "1100090", staleSince));

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        makeFixture("1100090", "NS"),
        { fixture: { id: 1100090, status: "NS" } },
        NOW,
      ),
    ).resolves.toMatchObject({
      kind: "conflict",
      match_id: match.match_id,
      anomaly_type: AnomalyType.ProviderStateConflict,
    });

    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.LiveSyncStale}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: false,
      details: { last_successful_sync_at: staleSince.toISOString() },
    });
  });

  it("live stale 后成功 apply live fixture 会刷新成功时间并 resolve LIVE_SYNC_STALE", async () => {
    const repo = new InMemoryRepository();
    const staleSince = new Date(NOW.getTime() - 11 * 60 * 1000);
    const match = makeMatch({
      match_status: MatchStatus.Live,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
    });
    await seedMatch(repo, match, "1100091");
    await repo.providerSnapshots.insert(makeSuccessSnapshot(match.match_id, "1100091", staleSince));
    const service = new ProviderFixtureSyncService(repo);

    await expect(
      service.applyFixture(makeFixture("1100091", "NS"), {}, NOW),
    ).resolves.toMatchObject({ kind: "conflict", match_id: match.match_id });

    await expect(
      service.applyFixture(makeFixture("1100091", "1H"), {}, new Date(NOW.getTime() + 60_000)),
    ).resolves.toMatchObject({ match_id: match.match_id });

    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.LiveSyncStale}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      resolution: "last successful sync within threshold",
      resolved_at: new Date(NOW.getTime() + 60_000),
    });
  });

  it("live 且 2 分钟前刚成功同步时，失败路径不 open LIVE_SYNC_STALE", async () => {
    const repo = new InMemoryRepository();
    const lastOk = new Date(NOW.getTime() - 2 * 60 * 1000);
    const match = makeMatch({
      match_status: MatchStatus.Live,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
    });
    await seedMatch(repo, match, "1100092");
    await repo.providerSnapshots.insert(makeSuccessSnapshot(match.match_id, "1100092", lastOk));

    await expect(
      new ProviderFixtureSyncService(repo).applyFixture(
        makeFixture("1100092", "NS"),
        { fixture: { id: 1100092, status: "NS" } },
        NOW,
      ),
    ).resolves.toMatchObject({ kind: "conflict", match_id: match.match_id });

    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.LiveSyncStale}`),
    ).resolves.toBeNull();
  });

  it("mapper fail-closed 的 FT 无分观察会标记 finished + finish_detected_at，不写比分", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100100");

    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixture("1100100", "FT", { home: null, away: 1 }),
      { fixture: { id: 1100100 }, score: { fulltime: { home: null, away: 1 } } },
      NOW,
    );

    expect(result).toMatchObject({
      kind: "failed",
      match_id: match.match_id,
      anomaly_types: [AnomalyType.InvalidFinalScore],
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: match.kickoff_at,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      settlement_status: SettlementStatus.Waiting,
    });
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: true,
    });
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).toHaveLength(1);
  });

  it("无分 finished 超过 20 分钟时 FINISHED_NO_SCORE open blocking，未到则不开", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100101");
    const service = new ProviderFixtureSyncService(repo);
    const invalidFixture = makeFixture("1100101", "FT", { home: null, away: 1 });
    const payload = { fixture: { id: 1100101 }, score: { fulltime: { home: null, away: 1 } } };

    await service.applyFixture(invalidFixture, payload, NOW);

    await service.applyFixture(
      invalidFixture,
      payload,
      new Date(NOW.getTime() + 19 * 60 * 1000),
    );
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.FinishedNoScore}`),
    ).resolves.toBeNull();

    await service.applyFixture(
      invalidFixture,
      payload,
      new Date(NOW.getTime() + 21 * 60 * 1000),
    );
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.FinishedNoScore}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: true,
    });
  });

  it("无分 finished 后合法 FT 到达：进入二次确认但不直接写账本", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100102", Provider.FiveDollar);
    const service = new ProviderFixtureSyncService(repo);
    const invalidFixture = makeFixture("1100102", "FT", { home: null, away: 1 }, Provider.FiveDollar);
    invalidFixture.league.id = "4160026622";
    const invalidPayload = { fixture: { id: 1100102 }, score: { fulltime: { home: null, away: 1 } } };

    await service.applyFixture(invalidFixture, invalidPayload, NOW);

    await service.applyFixture(
      invalidFixture,
      invalidPayload,
      new Date(NOW.getTime() + 21 * 60 * 1000),
    );
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
    });

    const legalAt = new Date(NOW.getTime() + 25 * 60 * 1000);
    const legalFixture = makeFixture("1100102", "FT", { home: 2, away: 1 }, Provider.FiveDollar);
    legalFixture.league.id = "4160026622";
    await expect(
      service.applyFixture(
        legalFixture,
        { fixture: { id: 1100102 }, score: { fulltime: { home: 2, away: 1 } } },
        legalAt,
      ),
    ).resolves.toMatchObject({ kind: "pending", match_id: match.match_id, anomaly_types: [] });

    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      finish_first_seen_at: legalAt,
      finish_first_snapshot: {
        provider: Provider.FiveDollar,
        home_score: 2,
        away_score: 1,
        seen_at: legalAt,
      },
      next_poll_at: new Date(legalAt.getTime() + 5 * 60_000),
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
  });
  it("首次赛果二次确认阶段不 resolve 遗留的 PROVIDER_RESULT_PENDING 异常", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100400", Provider.FiveDollar);
    const anomalyKey = `${match.match_id}:${AnomalyType.ProviderResultPending}`;

    // 模拟"非权威单源等待"阶段留下的异常：open + 非阻塞
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderResultPending,
        { open: true, blocking: false },
        { reason: "non_authoritative_single_source" },
        NOW,
      );
    });
    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      status: AnomalyStatus.Open,
    });

    const service = new ProviderFixtureSyncService(repo);
    const fixture = makeFixture("1100400", "FT", { home: 3, away: 0 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    await expect(
      service.applyFixture(
        fixture,
        { fixture: { id: 1100400 }, score: { fulltime: { home: 3, away: 0 } } },
        NOW,
      ),
    ).resolves.toMatchObject({ kind: "pending", match_id: match.match_id, anomaly_types: [] });

    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      status: AnomalyStatus.Open,
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
  });

  it("首次无分 FT 的 settlement_status 变化必须经过既有 transition repository 入口", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100200");
    const writes: Array<{ kind: "update" | "updateSettlementStatus"; value: Partial<Match> }> = [];

    const outcome = await new ProviderFixtureSyncService(
      withSettlementWriteGuard(repo, writes),
    ).applyFixture(
      makeFixture("1100200", "FT", { home: null, away: 1 }),
      { fixture: { id: 1100200 }, score: { fulltime: { home: null, away: 1 } } },
      NOW,
    );

    expect(outcome).toMatchObject({ kind: "failed", match_id: match.match_id });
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

  it("settlement 已 waiting 时再次无分观察保持 waiting，不重复非法转移", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "1100201");
    const service = new ProviderFixtureSyncService(repo);
    const fixture = makeFixture("1100201", "FT", { home: null, away: 1 });
    const payload = { fixture: { id: 1100201 }, score: { fulltime: { home: null, away: 1 } } };

    await service.applyFixture(fixture, payload, NOW);
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      settlement_status: SettlementStatus.Waiting,
    });

    await expect(
      service.applyFixture(fixture, payload, new Date(NOW.getTime() + 60_000)),
    ).resolves.toMatchObject({ kind: "failed", match_id: match.match_id });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      finish_detected_at: NOW,
    });
  });

  it("PostgreSQL JSONB 往返反序列化（observed_at 为 ISO 字符串）时仍能进入完场二次确认", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo, Provider.FiveDollar);
    const match = makeMatch({
      home_team_id: teams.home_team_id,
      away_team_id: teams.away_team_id,
    });
    await seedMatch(repo, match, "1100202", Provider.FiveDollar);
    const origFindByEntity = repo.providerSnapshots.findByEntity.bind(repo.providerSnapshots);
    repo.providerSnapshots.findByEntity = async (entityType, entityId) => {
      const rows = await origFindByEntity(entityType, entityId);
      return rows.map((row) => ({
        ...row,
        payload: JSON.parse(JSON.stringify(row.payload)) as Record<string, unknown>,
      }));
    };

    const fixture = makeFixture("1100202", "FT", { home: 3, away: 0 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture: { id: 1100202 }, score: { fulltime: { home: 3, away: 0 } } },
      NOW,
    );

    expect(outcome).toMatchObject({
      kind: "pending",
      match_id: match.match_id,
      anomaly_types: [],
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      finish_first_snapshot: {
        provider: Provider.FiveDollar,
        home_score: 3,
        away_score: 0,
        seen_at: NOW,
      },
      result_version: 0,
    });
  });

  it("非权威副源禁止改写状态或作废比赛，且滞后 LIVE 不打开阻塞性 PROVIDER_STATE_CONFLICT (A-S3-01)", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: new Date("2026-08-09T12:00:00.000Z"),
      settlement_status: SettlementStatus.Waiting,
    });
    await seedMatch(repo, match, "1199100", Provider.FootballData);
    await repo.matchProviderMappings.insert({
      schema_version: 1, match_id: match.match_id, provider: Provider.OpenFoot, provider_match_id: "1199101", created_at: NOW, updated_at: NOW,
    });
    await repo.matchProviderMappings.insert({
      schema_version: 1, match_id: match.match_id, provider: Provider.FiveDollar, provider_match_id: "1199102", created_at: NOW, updated_at: NOW,
    });

    const service = new ProviderFixtureSyncService(repo);
    const ofCanc = makeFixture("1199101", "CANC", undefined, Provider.OpenFoot);
    ofCanc.league.id = "comp_premier_league_eng";
    expect(await service.applyFixture(ofCanc, {}, NOW)).toMatchObject({ kind: "unchanged", ignored: true });

    const ofLive = makeFixture("1199101", "1H", undefined, Provider.OpenFoot);
    ofLive.league.id = "comp_premier_league_eng";
    expect(await service.applyFixture(ofLive, {}, NOW)).toMatchObject({ kind: "unchanged", ignored: true });

    const fiveDLaggingLive = makeFixture("1199102", "1H", undefined, Provider.FiveDollar);
    fiveDLaggingLive.league.id = "4160026622";
    expect(await service.applyFixtureForJob(fiveDLaggingLive, {}, NOW, undefined, SyncJobType.PostFinishVerify))
      .toMatchObject({ kind: "unchanged", ignored: true });

    expect(await repo.matches.findById(match.match_id)).toMatchObject({ match_status: MatchStatus.Finished });
    expect(await repo.anomalies.findOpenBlockingByMatch(match.match_id)).toEqual([]);
  });

  it("5d ±180d 越界告警保留日志、快照与非阻塞异常；Admin 终果不被 ProviderResultConflict 锁死 (A-S3-14)", async () => {
    const repo = new InMemoryRepository();
    const outOfBufferMatch = makeMatch({
      kickoff_at: new Date("2028-06-01T12:00:00.000Z"),
    });
    await seedMatch(repo, outOfBufferMatch, "1199200", Provider.FiveDollar);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fiveDFixture = makeFixture("1199200", "1H", undefined, Provider.FiveDollar);
      fiveDFixture.league.id = "4160026622";
      fiveDFixture.fixture.date = "2028-06-01T12:00:00.000Z";
      fiveDFixture.fixture.timestamp = Date.parse("2028-06-01T12:00:00.000Z") / 1000;
      const service = new ProviderFixtureSyncService(repo);
      await expect(service.applyFixture(fiveDFixture, { fixture: fiveDFixture }, NOW, undefined, {
        enforce_kickoff_gate: false,
      }))
        .resolves.toMatchObject({ kind: "applied", match_id: outOfBufferMatch.match_id });

      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual(
        expect.objectContaining({ event: "provider_fixture_mapper_warning", provider: "5dollar", provider_match_id: "1199200" }),
      );
      expect(await repo.anomalies.findByKey(`${outOfBufferMatch.match_id}:${AnomalyType.ProviderDataInvalid}`)).toMatchObject({
        status: AnomalyStatus.Open,
        blocking: false,
      });
      expect(await repo.providerSnapshots.findByEntity("match", outOfBufferMatch.match_id)).toEqual(
        expect.arrayContaining([expect.objectContaining({ event_type: "provider_error" })]),
      );
    } finally {
      warn.mockRestore();
    }

    // Admin 终果优先保护：上游双源分歧时不打开阻塞 ProviderResultConflict，直接收敛为非阻塞 ADMIN_PROVIDER_RESULT_CONFLICT。
    const adminMatch = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 0,
      result_version: 1,
      result_source: ResultSource.Admin,
    });
    await seedMatch(repo, adminMatch, "1199300", Provider.FootballData);
    await repo.matchResults.insert({
      schema_version: 1, match_id: adminMatch.match_id, result_version: 1,
      regular_home_score: 2, regular_away_score: 0, source: ResultSource.Admin,
      provider_status: null, admin_id: "admin-1", reason: "official", created_at: NOW,
    });
    await repo.matchProviderMappings.insert({
      schema_version: 1, match_id: adminMatch.match_id, provider: Provider.FiveDollar,
      provider_match_id: "1199301", created_at: NOW, updated_at: NOW,
    });
    const service = new ProviderFixtureSyncService(repo);
    const fdRes = makeFixture("1199300", "FT", { home: 1, away: 0 }, Provider.FootballData);
    const fiveDRes = makeFixture("1199301", "FT", { home: 0, away: 0 }, Provider.FiveDollar);
    fiveDRes.league.id = "4160026622";

    expect(await service.applyFixture(fdRes, { fixture: fdRes }, NOW))
      .toMatchObject({ kind: "conflict", anomaly_type: AnomalyType.AdminProviderResultConflict });
    expect(await service.applyFixture(fiveDRes, { fixture: fiveDRes }, NOW))
      .toMatchObject({ kind: "conflict", anomaly_type: AnomalyType.AdminProviderResultConflict });
    expect(await repo.matches.findById(adminMatch.match_id)).toMatchObject({
      regular_home_score: 2,
      regular_away_score: 0,
      result_source: ResultSource.Admin,
    });
    expect(await repo.anomalies.findOpenBlockingByMatch(adminMatch.match_id)).toEqual([]);
  });

  it("[CR-08] 非权威副源 entityFailed 不得修改 matches 状态或打开 blocking: true 异常", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
    });
    await seedMatch(repo, match, "500001", Provider.FiveDollar);

    const badFiveDFixture = makeFixture("500001", "FT", { home: null, away: null }, Provider.FiveDollar);
    badFiveDFixture.league.id = "4160026622";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
        badFiveDFixture,
        { fixture: badFiveDFixture },
        NOW,
      );
      expect(outcome).toMatchObject({ kind: "failed", match_id: match.match_id });
    } finally {
      warn.mockRestore();
    }

    expect(await repo.matches.findById(match.match_id)).toMatchObject({
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
    });
    expect(await repo.anomalies.findOpenBlockingByMatch(match.match_id)).toEqual([]);
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ event_type: "provider_error", provider: Provider.FiveDollar })]),
    );
  });

  it("[CR-21] applyAdoptableResult 冲突清空 compared_providers 使用 findByIdForUpdate 与 patchFields", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Waiting,
      compared_providers: [Provider.FootballData, Provider.FiveDollar],
    });
    await seedMatch(repo, match, "600001", Provider.FootballData);
    await repo.providerSnapshots.insert({
      schema_version: 1,
      snapshot_id: newUuid(),
      provider: Provider.FiveDollar,
      entity_type: "match",
      entity_id: match.match_id,
      provider_entity_id: "600002",
      event_type: "result_observed",
      payload: {
        provider_result_observation: {
          provider: Provider.FiveDollar,
          status: "finished",
          score: { home: 0, away: 0 },
          raw_status: "FT",
          observed_at: NOW.toISOString(),
        },
      },
      created_at: NOW,
    });

    const ops: string[] = [];
    const origWithTx = repo.withTransaction.bind(repo);
    repo.withTransaction = ((fn: Parameters<typeof origWithTx>[0]) =>
      origWithTx(async (tx) => {
        const matches = tx.matches;
        const wrapped = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === "matches") {
              return {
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
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return fn(wrapped);
      })) as typeof repo.withTransaction;

    const fdFixture = makeFixture("600001", "FT", { home: 2, away: 1 }, Provider.FootballData);
    await new ProviderFixtureSyncService(repo).applyFixture(fdFixture, { fixture: fdFixture }, NOW);

    expect(ops).toContain(`lock:${match.match_id}`);
    expect(ops).toContain(`patch:${match.match_id}`);
    expect(ops).not.toContain("update");
    expect((await repo.matches.findById(match.match_id))?.compared_providers).toEqual([]);
  });

  it.each([
    ["已有 result_version", { result_version: 1, settled_result_version: 0, result_source: ResultSource.Provider }],
    ["recheck_status 待复查", { result_version: 0, recheck_status: "pending" as const }],
  ])("已冻结比赛收到改分不打开 ProviderResultPending、关闭遗留 pending 并返回 unchanged：%s", async (_label, overrides) => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 0,
      ...overrides,
    });
    await seedMatch(repo, match, "7200100", Provider.FiveDollar);
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderResultPending,
        { open: true, blocking: false },
        { reason: "waiting" },
        NOW,
      );
    });
    if (match.result_version > 0) {
      await repo.matchResults.insert({
        schema_version: 1,
        match_id: match.match_id,
        result_version: match.result_version,
        regular_home_score: 2,
        regular_away_score: 0,
        source: ResultSource.Provider,
        provider_source: Provider.FiveDollar,
        compared_providers: [Provider.FiveDollar],
        provider_status: "FT",
        admin_id: null,
        reason: null,
        created_at: NOW,
      });
    }

    const fixture = makeFixture("7200100", "FT", { home: 3, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture: { id: 7200100 }, score: { fulltime: { home: 3, away: 1 } } },
      NOW,
    );

    expect(outcome).toEqual({
      kind: "unchanged",
      match_id: match.match_id,
      result_version: match.result_version,
      settlement_status: SettlementStatus.Waiting,
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      result_version: match.result_version,
      regular_home_score: 2,
      regular_away_score: 0,
    });
    if (match.result_version > 0) {
      await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toMatchObject({
        result_version: match.result_version,
        regular_home_score: 2,
        regular_away_score: 0,
      });
    } else {
      await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
    }
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      blocking: false,
      resolution: "provider_result_adopted",
      resolved_at: NOW,
    });
  });

  it("未冻结比赛双源比分不一致时记录非阻塞 second_confirm_mismatch，不打开 ProviderResultConflict", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "7200400", Provider.FiveDollar);
    await repo.providerSnapshots.insert({
      schema_version: 1,
      snapshot_id: newUuid(),
      provider: Provider.FootballData,
      entity_type: "match",
      entity_id: match.match_id,
      provider_entity_id: "7200400",
      event_type: "result_observed",
      payload: {
        provider_result_observation: {
          provider: Provider.FootballData,
          status: "finished",
          score: { home: 3, away: 1 },
          raw_status: "FT",
          observed_at: NOW.toISOString(),
        },
      },
      created_at: NOW,
    });

    const fixture = makeFixture("7200400", "FT", { home: 2, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture: { id: 7200400 }, score: { fulltime: { home: 2, away: 1 } } },
      NOW,
    );

    expect(outcome).toMatchObject({
      kind: "pending",
      match_id: match.match_id,
      anomaly_types: [AnomalyType.ProviderResultPending],
    });
    expect(await repo.anomalies.findOpenBlockingByMatch(match.match_id)).toEqual([]);
    expect(
      await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultConflict}`),
    ).toBeNull();
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: false,
      details: {
        reason: "second_confirm_mismatch",
        compared_providers: [Provider.FootballData, Provider.FiveDollar],
      },
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
  });

  it("已冻结比赛收到不一致双源观察不打开阻塞 ProviderResultConflict 也不打开 ProviderResultPending", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 0,
      result_version: 1,
      result_source: ResultSource.Provider,
    });
    await seedMatch(repo, match, "7200300", Provider.FiveDollar);
    await repo.matchResults.insert({
      schema_version: 1,
      match_id: match.match_id,
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 0,
      source: ResultSource.Provider,
      provider_source: Provider.FiveDollar,
      compared_providers: [Provider.FiveDollar],
      provider_status: "FT",
      admin_id: null,
      reason: null,
      created_at: NOW,
    });
    await repo.providerSnapshots.insert({
      schema_version: 1,
      snapshot_id: newUuid(),
      provider: Provider.FootballData,
      entity_type: "match",
      entity_id: match.match_id,
      provider_entity_id: "7200300",
      event_type: "result_observed",
      payload: {
        provider_result_observation: {
          provider: Provider.FootballData,
          status: "finished",
          score: { home: 0, away: 0 },
          raw_status: "FT",
          observed_at: NOW.toISOString(),
        },
      },
      created_at: NOW,
    });

    const fixture = makeFixture("7200300", "FT", { home: 3, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      { fixture: { id: 7200300 }, score: { fulltime: { home: 3, away: 1 } } },
      NOW,
    );

    expect(outcome).toEqual({
      kind: "unchanged",
      match_id: match.match_id,
      result_version: 1,
      settlement_status: SettlementStatus.Waiting,
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 0,
    });
    expect(await repo.anomalies.findOpenBlockingByMatch(match.match_id)).toEqual([]);
    expect(
      await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultConflict}`),
    ).toBeNull();
    expect(
      await repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).toBeNull();
  });

  it("result_source 为 Admin 时仍走 applyFinishedFixture", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 0,
      result_version: 1,
      result_source: ResultSource.Admin,
    });
    await seedMatch(repo, match, "7200200", Provider.FiveDollar);
    await repo.matchResults.insert({
      schema_version: 1,
      match_id: match.match_id,
      result_version: 1,
      regular_home_score: 2,
      regular_away_score: 0,
      source: ResultSource.Admin,
      provider_status: null,
      admin_id: "admin-1",
      reason: "official",
      created_at: NOW,
    });
    const fixture = makeFixture("7200200", "FT", { home: 1, away: 0 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const spy = vi.spyOn(ProviderResultSyncService.prototype, "applyFinishedFixture");
    try {
      await new ProviderFixtureSyncService(repo).applyFixture(fixture, { fixture }, NOW);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("sp AET 已有常规比分时不覆盖 90 分钟比分，并记非阻塞 DIAG_PROVIDER_RESULT_PENDING", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({ regular_home_score: 2, regular_away_score: 1 });
    await seedMatch(repo, match, "7100001", Provider.SportApi);

    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeSportApiFinishedFixture("7100001", "AET", { home: 3, away: 2 }),
      {},
      NOW,
    );

    expect(result).toMatchObject({
      kind: "pending",
      match_id: match.match_id,
      anomaly_types: [AnomalyType.ProviderResultPending],
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 0,
      updated_at: NOW,
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      type: AnomalyType.ProviderResultPending,
      blocking: false,
      status: AnomalyStatus.Open,
      details: {
        reason: "sportapi_extra_time_score_not_regular",
        raw_status: "AET",
        provider_score: { home: 3, away: 2 },
        regular_score: { home: 2, away: 1 },
      },
    });
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ event_type: "result_observed" })]),
    );
  });

  it("sp PEN 无常规比分时不写比赛，异常 regular_score 为 null", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "7100002", Provider.SportApi);

    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeSportApiFinishedFixture("7100002", "PEN", { home: 2, away: 2 }),
      {},
      NOW,
    );

    expect(result).toMatchObject({
      kind: "pending",
      match_id: match.match_id,
      anomaly_types: [AnomalyType.ProviderResultPending],
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      match_status: MatchStatus.Scheduled,
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      result_source: null,
      updated_at: NOW,
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toMatchObject({
      type: AnomalyType.ProviderResultPending,
      blocking: false,
      details: {
        reason: "sportapi_extra_time_score_not_regular",
        raw_status: "PEN",
        provider_score: { home: 2, away: 2 },
        regular_score: null,
      },
    });
    expect(await repo.providerSnapshots.findByEntity("match", match.match_id)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ event_type: "result_observed" })]),
    );
  });

  it("sp FT 与主源一致时进入二次确认而不直接写账本", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch();
    await seedMatch(repo, match, "7100003", Provider.SportApi);
    // 英超主源是 5dollar。先有一致的 FT 观测时，sp 的 FT 会进入二次确认。
    await repo.providerSnapshots.insert({
      schema_version: 1,
      snapshot_id: newUuid(),
      provider: Provider.FiveDollar,
      entity_type: "match",
      entity_id: match.match_id,
      provider_entity_id: "5d-7100003",
      event_type: "result_observed",
      payload: {
        provider_result_observation: {
          provider: Provider.FiveDollar,
          status: "finished",
          score: { home: 2, away: 1 },
          raw_status: "FT",
          observed_at: NOW,
        },
      },
      created_at: NOW,
    });

    const result = await new ProviderFixtureSyncService(repo).applyFixture(
      makeSportApiFinishedFixture("7100003", "FT", { home: 2, away: 1 }),
      {},
      NOW,
    );

    expect(result).toMatchObject({
      kind: "pending",
      match_id: match.match_id,
      anomaly_types: [],
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      regular_home_score: null,
      regular_away_score: null,
      result_version: 0,
      finish_first_snapshot: {
        provider: Provider.FiveDollar,
        home_score: 2,
        away_score: 1,
        seen_at: NOW,
      },
      next_poll_at: new Date(NOW.getTime() + 5 * 60_000),
    });
    await expect(repo.matchResults.findLatestByMatch(match.match_id)).resolves.toBeNull();
  });

  it("已冻结杯赛比赛收到 sp AET/PEN 报文直接返回 unchanged，保留常规比分且不打开 ProviderResultPending (CR-MAIN-07)", async () => {
    const repo = new InMemoryRepository();
    const settledCupMatch = makeMatch({
      league_id: "fa_cup",
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Settled,
      regular_home_score: 1,
      regular_away_score: 1,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      recheck_status: "passed",
    });
    await seedMatch(repo, settledCupMatch, "7100004", Provider.SportApi);

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeSportApiFinishedFixture("7100004", "AET", { home: 2, away: 1 }),
      {},
      NOW,
    );

    expect(outcome).toEqual({
      kind: "unchanged",
      match_id: settledCupMatch.match_id,
      result_version: 1,
      settlement_status: SettlementStatus.Settled,
    });
    await expect(repo.matches.findById(settledCupMatch.match_id)).resolves.toMatchObject({
      regular_home_score: 1,
      regular_away_score: 1,
      result_version: 1,
    });
    await expect(
      repo.anomalies.findByKey(`${settledCupMatch.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toBeNull();

    const adminCupMatch = makeMatch({
      league_id: "fa_cup",
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: NOW,
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 1,
      regular_away_score: 1,
      result_version: 1,
      result_source: ResultSource.Admin,
    });
    await seedMatch(repo, adminCupMatch, "7100005", Provider.SportApi);

    const adminOutcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeSportApiFinishedFixture("7100005", "PEN", { home: 2, away: 2 }),
      {},
      NOW,
    );

    expect(adminOutcome).toEqual({
      kind: "unchanged",
      match_id: adminCupMatch.match_id,
      result_version: 1,
      settlement_status: SettlementStatus.Waiting,
    });
    await expect(
      repo.anomalies.findByKey(`${adminCupMatch.match_id}:${AnomalyType.ProviderResultPending}`),
    ).resolves.toBeNull();
    await expect(
      repo.anomalies.findByKey(`${adminCupMatch.match_id}:${AnomalyType.AdminProviderResultConflict}`),
    ).resolves.toBeNull();
  });

  it("[F2] 已完场或核实任务中的 live 比赛收到滞后 NS/TBD 观测直接忽略，不开 PROVIDER_STATE_CONFLICT", async () => {
    const repo = new InMemoryRepository();
    const finished = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 1,
      result_source: ResultSource.Provider,
    });
    await seedMatch(repo, finished, "1199400", Provider.FootballData);

    const live = makeMatch({
      match_status: MatchStatus.Live,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
    });
    await seedMatch(repo, live, "1199401", Provider.FootballData);

    const service = new ProviderFixtureSyncService(repo);

    await expect(
      service.applyFixture(makeFixture("1199400", "NS", undefined, Provider.FootballData), {}, NOW),
    ).resolves.toMatchObject({
      kind: "unchanged",
      match_id: finished.match_id,
      match_status: MatchStatus.Finished,
      ignored: true,
    });
    await expect(
      service.applyFixtureForJob(
        makeFixture("1199400", "TBD", undefined, Provider.FootballData),
        {},
        NOW,
        undefined,
        SyncJobType.PostFinishVerify,
      ),
    ).resolves.toMatchObject({ kind: "unchanged", match_id: finished.match_id, ignored: true });
    expect(await repo.anomalies.findOpenBlockingByMatch(finished.match_id)).toEqual([]);

    for (const jobType of [
      SyncJobType.PostFinishVerify,
      SyncJobType.FullScheduleVerify,
      SyncJobType.FutureSchedule,
      SyncJobType.StaleRecovery,
    ]) {
      await expect(
        service.applyFixtureForJob(
          makeFixture("1199401", "NS", undefined, Provider.FootballData),
          {},
          NOW,
          undefined,
          jobType,
        ),
      ).resolves.toMatchObject({
        kind: "unchanged",
        match_id: live.match_id,
        match_status: MatchStatus.Live,
        ignored: true,
      });
    }
    expect(await repo.anomalies.findOpenBlockingByMatch(live.match_id)).toEqual([]);
  });

  it("[F2] 滞后 NS 核实会关闭已存在的 stale NS PROVIDER_STATE_CONFLICT", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 1,
      result_source: ResultSource.Provider,
    });
    await seedMatch(repo, match, "1199410", Provider.FootballData);
    const anomalyKey = `${match.match_id}:${AnomalyType.ProviderStateConflict}`;
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderStateConflict,
        { open: true, blocking: true },
        { provider_match_id: "1199410", provider_status: "NS" },
        NOW,
      );
    });
    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      blocking: true,
    });

    await expect(
      new ProviderFixtureSyncService(repo).applyFixtureForJob(
        makeFixture("1199410", "NS", undefined, Provider.FootballData),
        {},
        NOW,
        undefined,
        SyncJobType.PostFinishVerify,
      ),
    ).resolves.toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });

    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      status: AnomalyStatus.Resolved,
      resolution: "auto_resolved_stale_ns_on_finished",
      resolved_at: NOW,
    });
  });

  it("[F2] 滞后 NS 核实不会关闭 CANC 的 PROVIDER_STATE_CONFLICT", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      finish_detected_at: NOW,
      period_anchor_at: new Date("2026-08-08T12:00:00.000Z"),
      settlement_status: SettlementStatus.Waiting,
      regular_home_score: 2,
      regular_away_score: 1,
      result_version: 1,
      result_source: ResultSource.Provider,
    });
    await seedMatch(repo, match, "1199411", Provider.FootballData);
    const anomalyKey = `${match.match_id}:${AnomalyType.ProviderStateConflict}`;
    await repo.withTransaction(async (tx) => {
      await persistAnomalyInTransaction(
        tx,
        match.match_id,
        AnomalyType.ProviderStateConflict,
        { open: true, blocking: true },
        { provider_match_id: "1199411", provider_status: "CANC" },
        NOW,
      );
    });

    await expect(
      new ProviderFixtureSyncService(repo).applyFixtureForJob(
        makeFixture("1199411", "NS", undefined, Provider.FootballData),
        {},
        NOW,
        undefined,
        SyncJobType.PostFinishVerify,
      ),
    ).resolves.toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });

    await expect(repo.anomalies.findByKey(anomalyKey)).resolves.toMatchObject({
      status: AnomalyStatus.Open,
      resolution: null,
    });
  });
});

describe("历史比赛冻结守卫", () => {
  const HISTORICAL_NOW = new Date("2026-08-12T00:00:00.000Z");
  const OLD_KICKOFF = new Date("2026-08-06T12:00:00.000Z");

  function makeFixtureAt(
    providerMatchId: string,
    status: string,
    kickoffAt: Date,
    score?: { home: number | null; away: number | null },
    provider: Provider = Provider.ApiFootball,
  ): ApiFootballFixture {
    const fixture = makeFixture(providerMatchId, status, score, provider);
    fixture.fixture.date = kickoffAt.toISOString();
    fixture.fixture.timestamp = Math.floor(kickoffAt.getTime() / 1000);
    return fixture;
  }

  function makePrediction(match: Match): Prediction {
    return {
      schema_version: 1,
      prediction_id: newUuid(),
      user_id: newUuid(),
      match_id: match.match_id,
      canonical_match_id: match.canonical_match_id,
      idempotency_key: newUuid(),
      pred_home_score: 1,
      pred_away_score: 0,
      derived_result: "HOME",
      submitted_at: new Date(OLD_KICKOFF.getTime() - 60_000),
      scoring_rule_version: "scoring_v1",
      match_score: null,
      wdl_hit: null,
      exact_hit: null,
      applied_result_version: 0,
      created_at: NOW,
      updated_at: NOW,
    };
  }

  it("S1：48h 前已结算 AET 缺终场比分 → unchanged ignored，不开阻塞异常", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: OLD_KICKOFF,
      settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
      finish_detected_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
    });
    await seedMatch(repo, match, "1200001");

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixtureAt("1200001", "AET", OLD_KICKOFF),
      {},
      HISTORICAL_NOW,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`),
    ).resolves.toBeNull();
  });

  it("S2：48h 内已结算比赛 INVALID_FINAL_SCORE → 终态保护不报阻塞异常", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: new Date(NOW.getTime() - 60 * 60_000),
      settled_at: NOW,
    });
    await seedMatch(repo, match, "1200002");

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixture("1200002", "AET"),
      {},
      NOW,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`),
    ).resolves.toBeNull();
  });

  it("S3：历史未结算 + 0 预测，在 full_schedule_verify 中静默跳过且不推进 finished/waiting", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      kickoff_at: OLD_KICKOFF,
    });
    await seedMatch(repo, match, "1200003");

    const outcome = await new ProviderFixtureSyncService(repo).applyFixtureForJob(
      makeFixtureAt("1200003", "AET", OLD_KICKOFF),
      {},
      HISTORICAL_NOW,
      undefined,
      SyncJobType.FullScheduleVerify,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.match_status).toBe(MatchStatus.Scheduled);
    expect(stored?.settlement_status).toBe(SettlementStatus.Pending);
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`),
    ).resolves.toBeNull();
  });

  it("S4：历史未结算但有真实预测 → 不冻结，继续暴露异常", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      kickoff_at: OLD_KICKOFF,
    });
    await seedMatch(repo, match, "1200004");
    await repo.predictions.insert(makePrediction(match));

    const outcome = await new ProviderFixtureSyncService(repo).applyFixtureForJob(
      makeFixtureAt("1200004", "AET", OLD_KICKOFF),
      {},
      HISTORICAL_NOW,
      undefined,
      SyncJobType.FullScheduleVerify,
    );

    expect(outcome.kind === "unchanged" && (outcome as { ignored?: boolean }).ignored === true).toBe(false);
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.InvalidFinalScore}`),
    ).resolves.toMatchObject({ status: AnomalyStatus.Open, blocking: true });
  });

  it("S5：未建档历史赛程 → skipped historical_match_frozen，不建新比赛", async () => {
    const repo = new InMemoryRepository();

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixtureAt("1200005", "NS", OLD_KICKOFF),
      {},
      HISTORICAL_NOW,
    );

    expect(outcome).toMatchObject({
      kind: "skipped",
      match_id: null,
      reason: "historical_match_frozen",
      provider_match_id: "1200005",
    });
    const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
      Provider.ApiFootball,
      "1200005",
    );
    expect(mapping).toBeNull();
  });

  it("显式 allowHistoricalReverify 时正常执行重核并输出审计日志", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: OLD_KICKOFF,
      settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
    });
    await seedMatch(repo, match, "1200006");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
        makeFixtureAt("1200006", "AET", OLD_KICKOFF),
        {},
        HISTORICAL_NOW,
        undefined,
        { allowHistoricalReverify: true },
      );

      expect(outcome).toMatchObject({
        kind: "failed",
        match_id: match.match_id,
        anomaly_types: [AnomalyType.InvalidFinalScore],
      });
      expect(warn.mock.calls.some(([line]) => String(line).includes("historical_reverify_override")))
        .toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("reverifyMatchIds 命中合并后的生效 match_id 时同样放行", async () => {
    const repo = new InMemoryRepository();
    const supersededId = newUuid();
    const effectiveId = newUuid();
    const superseded = makeMatch({
      match_id: supersededId,
      canonical_match_id: supersededId,
      superseded_by: null,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: OLD_KICKOFF,
      settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
    });
    await repo.matches.insert(superseded);
    await repo.matches.insert(makeMatch({
      match_id: effectiveId,
      canonical_match_id: supersededId,
      superseded_by: null,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: OLD_KICKOFF,
      settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
    }));
    await repo.matches.update({ ...superseded, superseded_by: effectiveId });
    await repo.matchProviderMappings.insert({
      schema_version: 1,
      match_id: supersededId,
      provider: Provider.ApiFootball,
      provider_match_id: "1200007",
      created_at: NOW,
      updated_at: NOW,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
        makeFixtureAt("1200007", "AET", OLD_KICKOFF),
        {},
        HISTORICAL_NOW,
        undefined,
        { reverifyMatchIds: new Set([effectiveId]) },
      );

      expect(outcome.kind === "unchanged" && (outcome as { ignored?: boolean }).ignored === true).toBe(false);
      expect(warn.mock.calls.some(([line]) => String(line).includes("historical_reverify_override")))
        .toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("次级源未建档的历史赛果不会被 S5 误冻结", async () => {
    const repo = new InMemoryRepository();

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixtureAt("1200008", "FT", OLD_KICKOFF, { home: 1, away: 0 }, Provider.FiveDollar),
      {},
      HISTORICAL_NOW,
    );

    expect(outcome.kind === "skipped" && outcome.reason === "historical_match_frozen").toBe(false);
  });

  it("S3 在上游 kickoff 缺失时用库内 kickoff_at 兜底冻结", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      kickoff_at: OLD_KICKOFF,
    });
    await seedMatch(repo, match, "1200009");
    const broken = makeFixture("1200009", "NS");
    delete (broken.fixture as { date?: string }).date;
    delete (broken.fixture as { timestamp?: number }).timestamp;

    const outcome = await new ProviderFixtureSyncService(repo).applyFixtureForJob(
      broken,
      {},
      HISTORICAL_NOW,
      undefined,
      SyncJobType.FullScheduleVerify,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });
  });

  it("S1：开球 36h、结算 34h 的已结算比赛即使解析成功也封存，不改球队/赛果/异常", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo);
    const kickoff = new Date(HISTORICAL_NOW.getTime() - 36 * 60 * 60_000);
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: kickoff,
      settled_at: new Date(HISTORICAL_NOW.getTime() - 34 * 60 * 60_000),
      // 与上游 1001/1002 归属颠倒，若进入球队核对会打开阻塞冲突
      home_team_id: teams.away_team_id,
      away_team_id: teams.home_team_id,
    });
    await seedMatch(repo, match, "1210001");

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixtureAt("1210001", "FT", kickoff, { home: 2, away: 0 }),
      {},
      HISTORICAL_NOW,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      home_team_id: teams.away_team_id,
      away_team_id: teams.home_team_id,
      regular_home_score: null,
      regular_away_score: null,
    });
    await expect(
      repo.anomalies.findByKey(`${match.match_id}:${AnomalyType.TeamChangeAfterPrediction}`),
    ).resolves.toBeNull();
    await expect(
      repo.providerSnapshots.findLatestSuccessByEntity("match", match.match_id),
    ).resolves.toBeNull();
  });

  it("S1：库内已封存但上游把开球时间改到明天，仍按库内终态封存", async () => {
    const repo = new InMemoryRepository();
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: OLD_KICKOFF,
      settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
    });
    await seedMatch(repo, match, "1210002");
    const tomorrow = new Date(HISTORICAL_NOW.getTime() + 24 * 60 * 60_000);

    const blocked = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixtureAt("1210002", "AET", tomorrow),
      {},
      HISTORICAL_NOW,
    );
    expect(blocked).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const allowed = await new ProviderFixtureSyncService(repo).applyFixture(
        makeFixtureAt("1210002", "AET", tomorrow),
        {},
        HISTORICAL_NOW,
        undefined,
        { reverifyMatchIds: new Set([match.match_id]) },
      );
      expect(allowed.kind === "unchanged" && (allowed as { ignored?: boolean }).ignored === true).toBe(false);
      expect(warn.mock.calls.some(([line]) => String(line).includes("historical_reverify_override")))
        .toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("副源首次关联已封存比赛：只建映射，不更新比赛/不写成功同步/不评估异常", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo, Provider.FiveDollar);
    const match = makeMatch({
      home_team_id: teams.home_team_id,
      away_team_id: teams.away_team_id,
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: OLD_KICKOFF,
      settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
    });
    await repo.matches.insert(match);
    const fixture = makeFixtureAt("1210003", "FT", OLD_KICKOFF, { home: 3, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      fixture,
      {},
      HISTORICAL_NOW,
    );

    expect(outcome).toMatchObject({
      kind: "unchanged",
      match_id: match.match_id,
      ignored: true,
    });
    await expect(
      repo.matchProviderMappings.findByProviderAndExternalId(Provider.FiveDollar, "1210003"),
    ).resolves.toMatchObject({ match_id: match.match_id });
    await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
      regular_home_score: null,
      regular_away_score: null,
      result_version: 1,
    });
    await expect(
      repo.providerSnapshots.findLatestSuccessByEntity("match", match.match_id),
    ).resolves.toBeNull();
    await expect(
      repo.anomalies.findOpenBlockingByMatch(match.match_id),
    ).resolves.toEqual([]);
    const openAnomalies = repo.anomalies.findOpenByMatch === undefined
      ? []
      : await repo.anomalies.findOpenByMatch(match.match_id);
    expect(openAnomalies).toEqual([]);
  });

  it("副源首次关联已封存比赛且带非致命解析警告：不写警告快照、不评估异常", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo, Provider.FiveDollar);
    const oldKickoff = new Date("2025-12-01T12:00:00.000Z");
    const match = makeMatch({
      home_team_id: teams.home_team_id,
      away_team_id: teams.away_team_id,
      season_id: "2026_2027",
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: oldKickoff,
      settled_at: new Date(oldKickoff.getTime() + 2 * 60 * 60_000),
    });
    await repo.matches.insert(match);
    const fixture = makeFixtureAt("1210006", "FT", oldKickoff, { home: 4, away: 1 }, Provider.FiveDollar);
    fixture.league.id = "4160026622";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
        fixture,
        {},
        HISTORICAL_NOW,
      );

      expect(outcome).toMatchObject({ kind: "unchanged", match_id: match.match_id, ignored: true });
      await expect(
        repo.matchProviderMappings.findByProviderAndExternalId(Provider.FiveDollar, "1210006"),
      ).resolves.toMatchObject({ match_id: match.match_id });
      await expect(repo.providerSnapshots.findByEntity("match", match.match_id)).resolves.toEqual([]);
      await expect(repo.anomalies.findOpenBlockingByMatch(match.match_id)).resolves.toEqual([]);
      await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
        regular_home_score: null,
        regular_away_score: null,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("S1：开球 36h、恰好结算 24h 的已结算比赛不触发严格超过 24h 的封存", async () => {
    const repo = new InMemoryRepository();
    const kickoff = new Date(HISTORICAL_NOW.getTime() - 36 * 60 * 60_000);
    const match = makeMatch({
      match_status: MatchStatus.Finished,
      settlement_status: SettlementStatus.Settled,
      result_version: 1,
      settled_result_version: 1,
      result_source: ResultSource.Provider,
      kickoff_at: kickoff,
      settled_at: new Date(HISTORICAL_NOW.getTime() - 24 * 60 * 60_000),
    });
    await seedMatch(repo, match, "1210004");

    const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
      makeFixtureAt("1210004", "FT", kickoff, { home: 1, away: 1 }),
      {},
      HISTORICAL_NOW,
    );

    expect(outcome.kind === "unchanged" && (outcome as { ignored?: boolean }).ignored === true).toBe(false);
  });

  it("未终结的老比赛确实改期至未来时仍能更新赛程", async () => {
    const repo = new InMemoryRepository();
    const teams = await seedTeams(repo);
    const match = makeMatch({
      home_team_id: teams.home_team_id,
      away_team_id: teams.away_team_id,
      match_status: MatchStatus.Scheduled,
      settlement_status: SettlementStatus.Pending,
      kickoff_at: OLD_KICKOFF,
    });
    await seedMatch(repo, match, "1210005");
    const tomorrow = new Date(HISTORICAL_NOW.getTime() + 24 * 60 * 60_000);

    const outcome = await new ProviderFixtureSyncService(repo).applyFixtureForJob(
      makeFixtureAt("1210005", "NS", tomorrow),
      {},
      HISTORICAL_NOW,
      undefined,
      SyncJobType.FullScheduleVerify,
    );

    expect(outcome.kind === "unchanged" && (outcome as { ignored?: boolean }).ignored === true).toBe(false);
    const stored = await repo.matches.findById(match.match_id);
    expect(stored?.kickoff_at.getTime()).toBe(tomorrow.getTime());
  });

  describe("[F02/F10] 首次关联的 S3 归档与原编号重核授权", () => {
    const JUST_BEFORE_FREEZE = new Date("2026-08-09T23:00:00.000Z");
    const FIVE_DOLLAR_LEAGUE_ID = "4160026622";
    const isIgnored = (outcome: { kind: string; ignored?: boolean }) =>
      outcome.kind === "unchanged" && outcome.ignored === true;

    async function seedSecondaryCandidate(
      repo: InMemoryRepository,
      kickoffAt: Date,
      overrides: Partial<Match> = {},
    ): Promise<Match> {
      const teams = await seedTeams(repo, Provider.FiveDollar);
      const match = makeMatch({
        home_team_id: teams.home_team_id,
        away_team_id: teams.away_team_id,
        match_status: MatchStatus.Scheduled,
        settlement_status: SettlementStatus.Pending,
        kickoff_at: kickoffAt,
        ...overrides,
      });
      await repo.matches.insert(match);
      return match;
    }

    async function seedFrozenMatch(repo: InMemoryRepository, matchId?: string): Promise<Match> {
      const frozen = makeMatch({
        ...(matchId === undefined ? {} : { match_id: matchId }),
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settled,
        result_version: 1,
        settled_result_version: 1,
        result_source: ResultSource.Provider,
        kickoff_at: OLD_KICKOFF,
        settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
      });
      await repo.matches.insert(frozen);
      return frozen;
    }

    function secondaryFixture(providerMatchId: string, kickoffAt: Date): ApiFootballFixture {
      const fixture = makeFixtureAt(providerMatchId, "NS", kickoffAt, undefined, Provider.FiveDollar);
      fixture.league.id = FIVE_DOLLAR_LEAGUE_ID;
      return fixture;
    }

    function overrideLogs(warn: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
      return warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes("historical_reverify_override"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    }

    it("[F10] 两种批量任务下首次关联与再次同步都只建映射并忽略历史滞留比赛", async () => {
      for (const jobType of [SyncJobType.FullScheduleVerify, SyncJobType.FutureSchedule]) {
        const repo = new InMemoryRepository();
        const match = await seedSecondaryCandidate(repo, JUST_BEFORE_FREEZE);
        const fixture = secondaryFixture("1300001", JUST_BEFORE_FREEZE);
        const service = new ProviderFixtureSyncService(repo);

        const first = await service.applyFixtureForJob(fixture, {}, HISTORICAL_NOW, undefined, jobType);
        expect(first).toMatchObject({ kind: "unchanged", match_id: match.match_id, ignored: true });
        const second = await service.applyFixtureForJob(fixture, {}, HISTORICAL_NOW, undefined, jobType);
        expect(second).toMatchObject({ kind: "unchanged", match_id: match.match_id, ignored: true });

        const mappings = await repo.matchProviderMappings.findByMatchId(match.match_id);
        expect(mappings.filter((item) => item.provider === Provider.FiveDollar)).toHaveLength(1);
        await expect(repo.matches.findById(match.match_id)).resolves.toMatchObject({
          match_status: MatchStatus.Scheduled,
          settlement_status: SettlementStatus.Pending,
          kickoff_at: JUST_BEFORE_FREEZE,
        });
        await expect(repo.providerSnapshots.findByEntity("match", match.match_id)).resolves.toEqual([]);
        await expect(repo.anomalies.findOpenBlockingByMatch(match.match_id)).resolves.toEqual([]);
      }
    });

    it("[F10] 有预测、非批量、恰在冻结线、真实改期与显式授权都不被 S3 拦截", async () => {
      // 有预测：批量任务也照常核对。
      const withPrediction = new InMemoryRepository();
      const predMatch = makeMatch({
        match_status: MatchStatus.Scheduled,
        settlement_status: SettlementStatus.Pending,
        kickoff_at: JUST_BEFORE_FREEZE,
      });
      await seedMatch(withPrediction, predMatch, "1300002");
      await withPrediction.predictions.insert(makePrediction(predMatch));
      const predOutcome = await new ProviderFixtureSyncService(withPrediction).applyFixtureForJob(
        makeFixtureAt("1300002", "NS", JUST_BEFORE_FREEZE),
        {},
        HISTORICAL_NOW,
        undefined,
        SyncJobType.FullScheduleVerify,
      );
      expect(isIgnored(predOutcome as { kind: string; ignored?: boolean })).toBe(false);

      // 非批量任务不触发 S3。
      const single = new InMemoryRepository();
      const singleMatch = makeMatch({
        match_status: MatchStatus.Scheduled,
        settlement_status: SettlementStatus.Pending,
        kickoff_at: JUST_BEFORE_FREEZE,
      });
      await seedMatch(single, singleMatch, "1300003");
      const singleOutcome = await new ProviderFixtureSyncService(single).applyFixture(
        makeFixtureAt("1300003", "NS", JUST_BEFORE_FREEZE),
        {},
        HISTORICAL_NOW,
      );
      expect(isIgnored(singleOutcome as { kind: string; ignored?: boolean })).toBe(false);

      // 恰在冻结线：严格早于才冻结。
      const boundary = new InMemoryRepository();
      const boundaryKickoff = new Date(HISTORICAL_NOW.getTime() - 48 * 60 * 60_000);
      const boundaryMatch = makeMatch({
        match_status: MatchStatus.Scheduled,
        settlement_status: SettlementStatus.Pending,
        kickoff_at: boundaryKickoff,
      });
      await seedMatch(boundary, boundaryMatch, "1300004");
      const boundaryOutcome = await new ProviderFixtureSyncService(boundary).applyFixtureForJob(
        makeFixtureAt("1300004", "NS", boundaryKickoff),
        {},
        HISTORICAL_NOW,
        undefined,
        SyncJobType.FullScheduleVerify,
      );
      expect(isIgnored(boundaryOutcome as { kind: string; ignored?: boolean })).toBe(false);
      expect(boundaryOutcome.match_id).toBe(boundaryMatch.match_id);

      // 真实改期：上游新开球时间不允许按历史冻结。
      const rescheduled = new InMemoryRepository();
      const rescheduleMatch = makeMatch({
        match_status: MatchStatus.Scheduled,
        settlement_status: SettlementStatus.Pending,
        kickoff_at: JUST_BEFORE_FREEZE,
      });
      await seedMatch(rescheduled, rescheduleMatch, "1300005");
      const tomorrow = new Date(HISTORICAL_NOW.getTime() + 24 * 60 * 60_000);
      await new ProviderFixtureSyncService(rescheduled).applyFixtureForJob(
        makeFixtureAt("1300005", "NS", tomorrow),
        {},
        HISTORICAL_NOW,
        undefined,
        SyncJobType.FullScheduleVerify,
      );
      const storedReschedule = await rescheduled.matches.findById(rescheduleMatch.match_id);
      expect(storedReschedule?.kickoff_at.getTime()).toBe(tomorrow.getTime());

      // 显式授权：S3 命中后只记一次放行日志并继续核对。
      const authorized = new InMemoryRepository();
      await seedSecondaryCandidate(authorized, JUST_BEFORE_FREEZE);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await new ProviderFixtureSyncService(authorized).applyFixture(
          secondaryFixture("1300006", JUST_BEFORE_FREEZE),
          {},
          HISTORICAL_NOW,
          undefined,
          { jobType: SyncJobType.FullScheduleVerify, allowHistoricalReverify: true },
        );
        const logs = overrideLogs(warn);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ reason: "allow_historical_reverify" });
      } finally {
        warn.mockRestore();
      }
    });

    it("[F02] S1 封存不查询预测，S3 命中且授权只记一次日志", async () => {
      const repo = new InMemoryRepository();
      const match = makeMatch({
        match_status: MatchStatus.Finished,
        settlement_status: SettlementStatus.Settled,
        result_version: 1,
        settled_result_version: 1,
        result_source: ResultSource.Provider,
        kickoff_at: OLD_KICKOFF,
        settled_at: new Date(OLD_KICKOFF.getTime() + 2 * 60 * 60_000),
      });
      await seedMatch(repo, match, "1300010");
      const predictionsPort = repo.predictions;
      const predictionsSpy = vi.fn(predictionsPort.findByMatch.bind(predictionsPort));
      Object.defineProperty(repo, "predictions", {
        value: { ...predictionsPort, findByMatch: predictionsSpy },
        configurable: true,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
          makeFixtureAt("1300010", "NS", OLD_KICKOFF),
          {},
          HISTORICAL_NOW,
          undefined,
          { jobType: SyncJobType.FullScheduleVerify, allowHistoricalReverify: true },
        );
        expect(predictionsSpy).not.toHaveBeenCalled();
        expect(overrideLogs(warn)).toHaveLength(1);
      } finally {
        warn.mockRestore();
        predictionsSpy.mockRestore();
      }
    });

    it("[F02] insert 后 A 并入已冻结 B：C 不放行，A/B/全局都放行且日志指向 B", async () => {
      const scenarios: Array<{
        label: string;
        options: ApplyFixtureOptions;
        blocked: boolean;
        reason?: string;
      }> = [
        { label: "无授权", options: {}, blocked: true },
        { label: "仅指定 C", options: { reverifyMatchIds: new Set([newUuid()]) }, blocked: true },
        { label: "指定 A", options: { reverifyMatchIds: new Set<string>() }, blocked: false, reason: "reverify_match_ids" },
        { label: "指定 B", options: { reverifyMatchIds: new Set<string>() }, blocked: false, reason: "reverify_match_ids" },
        { label: "全局", options: { allowHistoricalReverify: true }, blocked: false, reason: "allow_historical_reverify" },
      ];

      for (const scenario of scenarios) {
        const repo = new InMemoryRepository();
        const b = await seedFrozenMatch(repo);
        const a = await seedSecondaryCandidate(repo, OLD_KICKOFF, {
          canonical_match_id: b.canonical_match_id,
        });
        const mappingsPort = repo.matchProviderMappings;
        const realInsert = mappingsPort.insert.bind(mappingsPort);
        Object.defineProperty(repo, "matchProviderMappings", {
          value: {
            ...mappingsPort,
            insert: async (mapping: Parameters<typeof realInsert>[0]) => {
              await realInsert(mapping);
              await repo.matches.update({ ...a, superseded_by: b.match_id });
            },
          },
          configurable: true,
        });
        if (scenario.label === "指定 A" && scenario.options.reverifyMatchIds instanceof Set) {
          scenario.options.reverifyMatchIds.add(a.match_id);
        }
        if (scenario.label === "指定 B" && scenario.options.reverifyMatchIds instanceof Set) {
          scenario.options.reverifyMatchIds.add(b.match_id);
        }
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
            secondaryFixture("1300011", OLD_KICKOFF),
            {},
            HISTORICAL_NOW,
            undefined,
            scenario.options,
          );
          const logs = overrideLogs(warn);
          if (scenario.blocked) {
            expect(outcome, scenario.label).toMatchObject({ kind: "unchanged", match_id: b.match_id, ignored: true });
            expect(logs, scenario.label).toHaveLength(0);
          } else {
            expect(logs, scenario.label).toHaveLength(1);
            expect(logs[0], scenario.label).toMatchObject({
              match_id: b.match_id,
              reason: scenario.reason,
            });
          }
          const mapping = await repo.matchProviderMappings.findByProviderAndExternalId(
            Provider.FiveDollar,
            "1300011",
          );
          expect(mapping?.match_id, scenario.label).toBe(a.match_id);
          await expect(repo.matches.findById(b.match_id)).resolves.toMatchObject({
            match_status: MatchStatus.Finished,
            result_version: 1,
          });
        } finally {
          warn.mockRestore();
        }
      }
    });

    it("[F02] 入口查空、二次查到 A 的映射且 A 已并入 B：原编号授权同样生效", async () => {
      for (const authorized of [false, true]) {
        const repo = new InMemoryRepository();
        const b = await seedFrozenMatch(repo);
        const a = makeMatch({
          match_id: newUuid(),
          kickoff_at: OLD_KICKOFF,
          canonical_match_id: b.canonical_match_id,
        });
        await repo.matches.insert(a);
        await repo.matches.update({ ...a, superseded_by: b.match_id });
        const mapping = {
          schema_version: 1,
          match_id: a.match_id,
          provider: Provider.FiveDollar,
          provider_match_id: "1300012",
          created_at: NOW,
          updated_at: NOW,
        };
        await repo.matchProviderMappings.insert(mapping);
        const mappingsPort = repo.matchProviderMappings;
        const realFind = mappingsPort.findByProviderAndExternalId.bind(mappingsPort);
        let calls = 0;
        Object.defineProperty(repo, "matchProviderMappings", {
          value: {
            ...mappingsPort,
            findByProviderAndExternalId: async (provider: Provider, id: string) => {
              calls += 1;
              if (calls === 1) return null;
              return realFind(provider, id);
            },
          },
          configurable: true,
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
            secondaryFixture("1300012", OLD_KICKOFF),
            {},
            HISTORICAL_NOW,
            undefined,
            authorized ? { reverifyMatchIds: new Set([a.match_id]) } : {},
          );
          const logs = overrideLogs(warn);
          if (authorized) {
            expect(logs).toHaveLength(1);
            expect(logs[0]).toMatchObject({ match_id: b.match_id, reason: "reverify_match_ids" });
          } else {
            expect(outcome).toMatchObject({ kind: "unchanged", match_id: b.match_id, ignored: true });
            expect(logs).toHaveLength(0);
          }
        } finally {
          warn.mockRestore();
        }
      }
    });

    it("[F02] 稳定库首次直接选 B 时仅指定 A 不放行，指定 B 才放行", async () => {
      for (const target of ["A", "B"] as const) {
        const repo = new InMemoryRepository();
        const teams = await seedTeams(repo, Provider.FiveDollar);
        const b = await seedFrozenMatch(repo);
        await repo.matches.update({
          ...b,
          home_team_id: teams.home_team_id,
          away_team_id: teams.away_team_id,
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const outcome = await new ProviderFixtureSyncService(repo).applyFixture(
            secondaryFixture("1300013", OLD_KICKOFF),
            {},
            HISTORICAL_NOW,
            undefined,
            {
              reverifyMatchIds: new Set([
                target === "A" ? newUuid() : b.match_id,
              ]),
            },
          );
          const logs = overrideLogs(warn);
          if (target === "A") {
            expect(outcome).toMatchObject({ kind: "unchanged", match_id: b.match_id, ignored: true });
            expect(logs).toHaveLength(0);
          } else {
            expect(logs).toHaveLength(1);
            expect(logs[0]).toMatchObject({ match_id: b.match_id, reason: "reverify_match_ids" });
          }
        } finally {
          warn.mockRestore();
        }
      }
    });

    it("[F02] 已有映射路径仍可用原编号 A 授权重核", async () => {
      const repo = new InMemoryRepository();
      const b = await seedFrozenMatch(repo);
      const a = makeMatch({
        match_id: newUuid(),
        kickoff_at: OLD_KICKOFF,
        canonical_match_id: b.canonical_match_id,
      });
      await repo.matches.insert(a);
      await repo.matches.update({ ...a, superseded_by: b.match_id });
      await repo.matchProviderMappings.insert({
        schema_version: 1,
        match_id: a.match_id,
        provider: Provider.FiveDollar,
        provider_match_id: "1300014",
        created_at: NOW,
        updated_at: NOW,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await new ProviderFixtureSyncService(repo).applyFixture(
          secondaryFixture("1300014", OLD_KICKOFF),
          {},
          HISTORICAL_NOW,
          undefined,
          { reverifyMatchIds: new Set([a.match_id]) },
        );
        const logs = overrideLogs(warn);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ match_id: b.match_id, reason: "reverify_match_ids" });
      } finally {
        warn.mockRestore();
      }
    });
  });

  /**
   * T04 · F02/F10 冻结授权矩阵。
   *
   * 4 条首次关联/原编号路径 × S1/S3 × 两种批量任务 × 6 种授权 = 96 个独立用例。
   * 每例独立重建仓储、映射、比赛、时钟与日志 spy，不复用任何可变 Set。
   */
  describe("[T04] 冻结授权矩阵", () => {
    const SERVER_NOW = HISTORICAL_NOW;
    // 冻结线 = serverNow - 48h；上游与库内开球都比冻结线再早 1 小时。
    const FREEZE_KICKOFF = new Date(SERVER_NOW.getTime() - 49 * 60 * 60_000);
    const SEASON_ID = "2026_2027";
    const FIVE_DOLLAR_LEAGUE_ID = "4160026622";
    const PROVIDER_MATCH_ID = "1400001";

    type PathKey =
      | "existing-mapping"
      | "insert-then-merge"
      | "entry-empty-second-lookup"
      | "stable-db-direct";
    type ScenarioKey = "s1" | "s3";
    type AuthKey = "none" | "only-c" | "only-a" | "only-b" | "global" | "global-plus-a";

    const PATHS = [
      "existing-mapping",
      "insert-then-merge",
      "entry-empty-second-lookup",
      "stable-db-direct",
    ] as const satisfies readonly PathKey[];
    const SCENARIOS = ["s1", "s3"] as const satisfies readonly ScenarioKey[];
    const JOB_TYPES = [SyncJobType.FullScheduleVerify, SyncJobType.FutureSchedule] as const;
    const AUTHS = [
      "none",
      "only-c",
      "only-a",
      "only-b",
      "global",
      "global-plus-a",
    ] as const satisfies readonly AuthKey[];

    const MATRIX = PATHS.flatMap((path) =>
      SCENARIOS.flatMap((scenario) =>
        JOB_TYPES.flatMap((jobType) =>
          AUTHS.map((auth) => ({
            path,
            scenario,
            jobType,
            auth,
            title: `${path} · ${scenario} · ${jobType} · ${auth}`,
          })),
        ),
      ),
    );

    const RELEASED_AUTHS: Record<PathKey, readonly AuthKey[]> = {
      "existing-mapping": ["only-a", "only-b", "global", "global-plus-a"],
      "insert-then-merge": ["only-a", "only-b", "global", "global-plus-a"],
      "entry-empty-second-lookup": ["only-a", "only-b", "global", "global-plus-a"],
      "stable-db-direct": ["only-b", "global", "global-plus-a"],
    };

    interface CapturedState {
      matches: Match[];
      snapshotsByMatch: Record<string, ProviderSnapshot[]>;
      openAnomaliesByMatch: Record<string, unknown[]>;
      latestSuccessByMatch: Record<string, ProviderSnapshot | null>;
    }

    async function captureState(repo: InMemoryRepository): Promise<CapturedState> {
      const matches = [...await repo.matches.findBySeason(SEASON_ID)]
        .sort((left, right) => left.match_id.localeCompare(right.match_id));
      const snapshotsByMatch: Record<string, ProviderSnapshot[]> = {};
      const openAnomaliesByMatch: Record<string, unknown[]> = {};
      const latestSuccessByMatch: Record<string, ProviderSnapshot | null> = {};
      for (const match of matches) {
        snapshotsByMatch[match.match_id] =
          (await repo.providerSnapshots.findByEntity("match", match.match_id)).map((row) => ({ ...row }));
        openAnomaliesByMatch[match.match_id] = repo.anomalies.findOpenByMatch === undefined
          ? []
          : (await repo.anomalies.findOpenByMatch(match.match_id)).map((row) => ({ ...row }));
        latestSuccessByMatch[match.match_id] =
          await repo.providerSnapshots.findLatestSuccessByEntity("match", match.match_id);
      }
      return {
        matches: matches.map((match) => ({ ...match })),
        snapshotsByMatch,
        openAnomaliesByMatch,
        latestSuccessByMatch,
      };
    }

    function authOptions(auth: AuthKey, ids: { a: string; b: string; c: string }): ApplyFixtureOptions {
      switch (auth) {
      case "none":
        return {};
      case "only-c":
        return { reverifyMatchIds: new Set([ids.c]) };
      case "only-a":
        return { reverifyMatchIds: new Set([ids.a]) };
      case "only-b":
        return { reverifyMatchIds: new Set([ids.b]) };
      case "global":
        return { allowHistoricalReverify: true };
      case "global-plus-a":
        return { allowHistoricalReverify: true, reverifyMatchIds: new Set([ids.a]) };
      }
    }

    function secondaryFixture(): ApiFootballFixture {
      const fixture = makeFixtureAt(
        PROVIDER_MATCH_ID,
        "FT",
        FREEZE_KICKOFF,
        { home: 2, away: 0 },
        Provider.FiveDollar,
      );
      fixture.league.id = FIVE_DOLLAR_LEAGUE_ID;
      return fixture;
    }

    it.each(MATRIX)("[T04] $title", async ({ path, scenario, jobType, auth }) => {
      const repo = new InMemoryRepository();
      const candidateTeams = await seedTeams(repo, Provider.FiveDollar);
      const unrelatedId = newUuid();

      // B 是生效比赛。路径②需要让 A 成为候选，因此 B 使用不对应 provider 球队的另一组队。
      const bHomeTeamId = path === "insert-then-merge" ? newUuid() : candidateTeams.home_team_id;
      const bAwayTeamId = path === "insert-then-merge" ? newUuid() : candidateTeams.away_team_id;
      const b = makeMatch({
        home_team_id: bHomeTeamId,
        away_team_id: bAwayTeamId,
        league_id: "premier_league",
        season_id: SEASON_ID,
        kickoff_at: FREEZE_KICKOFF,
        ...(scenario === "s1"
          ? {
            match_status: MatchStatus.Finished,
            settlement_status: SettlementStatus.Settled,
            result_version: 1,
            settled_result_version: 1,
            result_source: ResultSource.Provider,
            settled_at: new Date(FREEZE_KICKOFF.getTime() + 2 * 60 * 60_000),
          }
          : {}),
      });
      await repo.matches.insert(b);

      const aId = newUuid();
      let a: Match | null = null;
      if (path !== "stable-db-direct") {
        a = makeMatch({
          match_id: aId,
          canonical_match_id: b.match_id,
          home_team_id: path === "insert-then-merge" ? candidateTeams.home_team_id : newUuid(),
          away_team_id: path === "insert-then-merge" ? candidateTeams.away_team_id : newUuid(),
          league_id: "premier_league",
          season_id: SEASON_ID,
          kickoff_at: FREEZE_KICKOFF,
        });
        await repo.matches.insert(a);
        if (path !== "insert-then-merge") {
          await repo.matches.update({ ...a, superseded_by: b.match_id });
        }
      }

      if (path === "existing-mapping" || path === "entry-empty-second-lookup") {
        await repo.matchProviderMappings.insert({
          schema_version: 1,
          match_id: aId,
          provider: Provider.FiveDollar,
          provider_match_id: PROVIDER_MATCH_ID,
          created_at: HISTORICAL_NOW,
          updated_at: HISTORICAL_NOW,
        });
      }

      const mappingsPort = repo.matchProviderMappings;
      let entryLookupCount = 0;
      if (path === "insert-then-merge") {
        const realInsert = mappingsPort.insert.bind(mappingsPort);
        Object.defineProperty(repo, "matchProviderMappings", {
          value: {
            ...mappingsPort,
            insert: async (mapping: Parameters<typeof realInsert>[0]) => {
              await realInsert(mapping);
              // 仓储钩子：映射刚建立就把 A 并入 B。
              if (a !== null) {
                await repo.matches.update({ ...a, superseded_by: b.match_id });
              }
            },
          },
          configurable: true,
        });
      }
      if (path === "entry-empty-second-lookup") {
        const realFind = mappingsPort.findByProviderAndExternalId.bind(mappingsPort);
        Object.defineProperty(repo, "matchProviderMappings", {
          value: {
            ...mappingsPort,
            findByProviderAndExternalId: async (provider: Provider, providerMatchId: string) => {
              entryLookupCount += 1;
              // 首次入口查空，随后关联函数第二次查到已并入 B 的原编号 A。
              if (entryLookupCount === 1) return null;
              return realFind(provider, providerMatchId);
            },
          },
          configurable: true,
        });
      }

      const predictionsPort = repo.predictions;
      const predictionMatchIds: string[] = [];
      Object.defineProperty(repo, "predictions", {
        value: {
          ...predictionsPort,
          findByMatch: async (matchId: string) => {
            predictionMatchIds.push(matchId);
            return predictionsPort.findByMatch(matchId);
          },
        },
        configurable: true,
      });

      const overrideLogs: Array<Record<string, unknown>> = [];
      const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(args[0]));
        } catch {
          return;
        }
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          (parsed as { event?: string }).event === "historical_reverify_override"
        ) {
          overrideLogs.push(parsed as Record<string, unknown>);
        }
      });

      try {
        const before = await captureState(repo);
        const service = new ProviderFixtureSyncService(repo);
        const options: ApplyFixtureOptions = { jobType, ...authOptions(auth, {
          a: aId,
          b: b.match_id,
          c: unrelatedId,
        }) };
        const outcome = await service.applyFixture(secondaryFixture(), {}, SERVER_NOW, undefined, options);

        // 冻结阶段只允许 S3 恰好查一次 B；S1 完全不查预测。
        if (scenario === "s1") {
          expect(predictionMatchIds).toEqual([]);
        } else {
          expect(predictionMatchIds).toEqual([b.match_id]);
        }

        const mappingOwnerId = path === "stable-db-direct" ? b.match_id : aId;
        const readMappings = async () =>
          (await repo.matchProviderMappings.findByMatchId(mappingOwnerId))
            .filter((row) => row.provider === Provider.FiveDollar && row.provider_match_id === PROVIDER_MATCH_ID);

        const released = RELEASED_AUTHS[path].includes(auth);
        if (!released) {
          expect(outcome).toMatchObject({
            kind: "unchanged",
            match_id: b.match_id,
            ignored: true,
          });
          expect(overrideLogs).toHaveLength(0);

          // 除路径②的仓储钩子（A 被并入 B）与首次建映射外，比赛/快照/异常/成功时间均不变。
          const expectedState = path === "insert-then-merge"
            ? {
              ...before,
              matches: before.matches.map((match) =>
                match.match_id === aId ? { ...match, superseded_by: b.match_id } : match,
              ),
            }
            : before;
          expect(await captureState(repo)).toEqual(expectedState);
        } else {
          expect(overrideLogs).toHaveLength(1);
          expect(overrideLogs[0]).toMatchObject({
            provider: Provider.FiveDollar,
            provider_match_id: PROVIDER_MATCH_ID,
            match_id: b.match_id,
            reason: auth === "global" || auth === "global-plus-a"
              ? "allow_historical_reverify"
              : "reverify_match_ids",
          });
          // 放行后进入后续核对：S1 不再返回冻结的 ignored 结果；S3 进入赛果二次确认.
          expect(outcome.match_id).toBe(b.match_id);
          if (scenario === "s1") {
            expect(outcome.kind).toBe("unchanged");
            expect((outcome as { ignored?: boolean }).ignored).not.toBe(true);
          } else {
            expect(outcome.kind).toBe("pending");
          }
          const persisted = await repo.providerSnapshots.findByEntity("match", b.match_id);
          expect(persisted).toEqual(expect.arrayContaining([
            expect.objectContaining({
              event_type: "result_observed",
              provider: Provider.FiveDollar,
              provider_entity_id: PROVIDER_MATCH_ID,
            }),
          ]));
        }

        expect(await readMappings()).toHaveLength(1);

        if (path === "stable-db-direct") {
          // 稳定库首关联（建映射）后再同步，不得重复建映射。
          await service.applyFixture(secondaryFixture(), {}, SERVER_NOW, undefined, options);
          expect(await readMappings()).toHaveLength(1);
        }
      } finally {
        warn.mockRestore();
      }
    });
  });
});
