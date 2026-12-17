import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION, SyncJobType } from "../domain/enums.js";
import type { Match } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import { InMemoryRepository } from "../infrastructure/repositories.js";
import {
  fixtureManifestTargetId,
  type ApplicableCollectedResult,
  type CollectorLedger,
} from "../provider/collector-ledger.js";
import { ProviderFixtureSyncService } from "./provider-fixture-sync.js";
import { isMatchNewerThanRecovery, matchVersionFromBasis, replayApplicableCollectedResults } from "./collected-replay.js";

const observedAt = new Date("2026-12-17T10:00:00.000Z");
const fixture = {
  provider: "bsd",
  fixture: {
    id: 8123,
    timestamp: Math.floor(observedAt.getTime() / 1000),
    date: observedAt.toISOString(),
  },
};
const targetId = fixtureManifestTargetId(fixture)!;

function makeMatch(resultVersion: number, overrides: Partial<Match> = {}): Match {
  return {
    match_id: "match-1",
    result_version: resultVersion,
    last_valid_observed_at: null,
    live_score_updated_at: null,
    provider_last_observed: null,
    last_data_changed_at: null,
    finish_detected_at: null,
    ...overrides,
  } as Match;
}

function makeCollectedRow(now: Date): ApplicableCollectedResult {
  return {
    request_id: "request-1",
    attempt_id: "attempt-1",
    job: "live",
    provider: "bsd",
    batch_id: "batch-1",
    deadline: new Date(now.getTime() + 120_000),
    expires_at: new Date(now.getTime() + 600_000),
    collected_at: observedAt,
    payload: [fixture],
    digest: "digest",
    consumer: "fixture_sync",
    observed_at: observedAt,
    job_type: SyncJobType.LiveMatch,
    season_id: null,
    mapping_version: null,
    // Historical records may contain SCHEMA_VERSION here; it is not a match result version.
    match_version: SCHEMA_VERSION,
    manifest: {
      consumer: "fixture_sync",
      complete: true,
      items: [],
      sync_context: {
        season_id: null,
        window: {
          mode: "active_window",
          min_kickoff_ms: observedAt.getTime() - 60_000,
          max_kickoff_ms: observedAt.getTime() + 60_000,
        },
        target_match_ids: null,
        filter_mode: "kickoff_bounds",
        source_purpose: "primary_window",
      },
    },
    normalized_digest: null,
    replayable: true,
  };
}

function makeLedger(row: ApplicableCollectedResult, finalState: string): CollectorLedger {
  return {
    reconcileExpiredAttempts: vi.fn(async () => undefined),
    reconcilePendingResults: vi.fn(async () => undefined),
    listApplicableCollectedResults: vi.fn(async () => [row]),
    getApplicableCollectedResult: vi.fn(async () => row),
    registerConsumptionManifest: vi.fn(async () => ({
      status: "collected",
      items: [],
      itemStatuses: new Map([[targetId, "pending"]]),
      observedAt,
    })),
    getCollectedResultWithState: vi.fn(async () => ({ ...row, state: finalState })),
  } as unknown as CollectorLedger;
}

function makeDueReplayHarness(row: ApplicableCollectedResult, now: Date) {
  const targetedMatch = makeMatch(0, {
    match_status: "live" as Match["match_status"],
    next_poll_at: new Date(now.getTime() + 60_000),
  });
  targetedMatch.match_id = "target-match";
  const mappedMatch = makeMatch(0, {
    match_id: "payload-mapped-match",
    match_status: "live" as Match["match_status"],
    next_poll_at: new Date(now.getTime() + 60_000),
  });
  const patched: string[] = [];
  const repo = {
    jobLocks: {
      acquire: vi.fn(async () => true),
      release: vi.fn(async () => undefined),
    },
    matches: {
      findById: vi.fn(async (matchId: string) =>
        matchId === targetedMatch.match_id ? targetedMatch : matchId === mappedMatch.match_id ? mappedMatch : null),
      patchFields: vi.fn(async (matchId: string) => { patched.push(matchId); }),
    },
    matchProviderMappings: {
      findByProviderAndExternalId: vi.fn(async () => ({ match_id: mappedMatch.match_id })),
    },
    syncLogs: {
      findLatestByJobType: vi.fn(async () => null),
      insert: vi.fn(async () => undefined),
    },
  } as unknown as AppRepository;
  const ledger = {
    reconcileExpiredAttempts: vi.fn(async () => undefined),
    reconcilePendingResults: vi.fn(async () => undefined),
    listApplicableCollectedResults: vi.fn(async () => [row]),
    getApplicableCollectedResult: vi.fn(async () => row),
    markResultNonReplayable: vi.fn(async () => undefined),
  } as unknown as CollectorLedger;
  return { repo, ledger, patched, targetedMatch, mappedMatch };
}

afterEach(() => vi.restoreAllMocks());

describe("collected replay match version", () => {
  it("uses the dispatched result_version and keeps time freshness checks", () => {
    expect(matchVersionFromBasis({ result_version: 2 })).toBe(2);
    expect(matchVersionFromBasis({ result_version: SCHEMA_VERSION })).toBe(SCHEMA_VERSION);
    expect(matchVersionFromBasis({})).toBeNull();
    expect(matchVersionFromBasis({ result_version: 1.5 })).toBeNull();

    const sameVersion = makeMatch(2);
    expect(isMatchNewerThanRecovery(sameVersion, observedAt, matchVersionFromBasis({ result_version: 2 }))).toBe(false);
    expect(isMatchNewerThanRecovery(makeMatch(3), observedAt, 2)).toBe(true);
    // Old records without a business version still reject newer observations.
    expect(isMatchNewerThanRecovery(makeMatch(3), observedAt, null)).toBe(false);
    expect(isMatchNewerThanRecovery(
      makeMatch(3, { last_valid_observed_at: new Date(observedAt.getTime() + 1) }),
      observedAt,
      null,
    )).toBe(true);
  });
});

describe("fixture sync replay completion", () => {
  async function replayWith(finalState: string, failItem: boolean) {
    const now = new Date(observedAt.getTime() + 10_000);
    const row = makeCollectedRow(now);
    const ledger = makeLedger(row, finalState);
    vi.spyOn(ProviderFixtureSyncService.prototype, "applyFixtureBatch").mockImplementation(async (items, _serverNow, _jobType, hooks) => {
      if (failItem && items[0] !== undefined) hooks.onError(items[0], new Error("fixture write failed"));
    });
    const summary = await replayApplicableCollectedResults(new InMemoryRepository(), now, ledger);
    return { summary, ledger };
  }

  it("keeps recovery pending when any fixture application reports an error", async () => {
    const { summary, ledger } = await replayWith("collected", true);

    expect(summary.replayed).toBe(0);
    expect(ledger.getCollectedResultWithState).toHaveBeenCalledOnce();
  });

  it("confirms completion from the ledger's final state", async () => {
    const pending = await replayWith("collected", false);
    expect(pending.summary.replayed).toBe(0);

    vi.restoreAllMocks();
    const applied = await replayWith("applied", false);
    expect(applied.summary.replayed).toBe(1);
  });
});

describe("due replay rescheduling", () => {
  it("uses an explicit due target list and does not create a fixture sync deferred log", async () => {
    const now = new Date(observedAt.getTime() + 10_000);
    const row: ApplicableCollectedResult = {
      ...makeCollectedRow(now),
      job: "verify",
      consumer: "due_match_poll",
      observed_at: null,
      job_type: SyncJobType.PostFinishVerify,
      manifest: {
        consumer: "due_match_poll",
        complete: true,
        items: [{
          target_id: "target-match",
          canonical_match_id: "target-match",
          match_basis: { match_id: "target-match" },
        }],
      },
    };
    const harness = makeDueReplayHarness(row, now);

    const summary = await replayApplicableCollectedResults(harness.repo, now, harness.ledger);

    expect(summary.nonReplayable).toBe(1);
    expect(harness.patched).toEqual(["target-match"]);
    expect(harness.repo.matchProviderMappings?.findByProviderAndExternalId).not.toHaveBeenCalled();
    expect(harness.repo.syncLogs?.insert).not.toHaveBeenCalled();
  });

  it("keeps mapping fallback for legacy due rows without a target list", async () => {
    const now = new Date(observedAt.getTime() + 10_000);
    const row: ApplicableCollectedResult = {
      ...makeCollectedRow(now),
      job: "verify",
      consumer: "due_match_poll",
      observed_at: null,
      job_type: SyncJobType.PostFinishVerify,
      manifest: { consumer: "due_match_poll", items: [] },
    };
    const harness = makeDueReplayHarness(row, now);

    await replayApplicableCollectedResults(harness.repo, now, harness.ledger);

    expect(harness.repo.matchProviderMappings?.findByProviderAndExternalId).toHaveBeenCalledOnce();
    expect(harness.patched).toEqual(["payload-mapped-match"]);
  });
});
