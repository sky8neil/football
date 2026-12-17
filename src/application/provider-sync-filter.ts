import { seasonBounds, type ProviderLeagueRefs } from "../domain/config.js";
import { MatchStatus, Provider, SyncJobType } from "../domain/enums.js";
import type { MatchProviderMapping } from "../domain/types.js";
import type { AppRepository } from "../infrastructure/repositories.js";
import {
  fixtureManifestTargetId,
  type CollectorSyncContext,
} from "../provider/collector-ledger.js";
import { normalizeFixture } from "../provider/fixture-mapper.js";
import { parseKickoff } from "../provider/kickoff.js";
import { mapProviderStatus } from "../provider/status.js";
import type { ApiFootballFixture } from "../provider/types.js";
import { resolveEffectiveMatchesByIds } from "./match-identity.js";
import { ensureCrossSourceMatchMapping } from "./provider-cross-source.js";

export type SyncFilterSkipReason =
  | "filtered_out_by_loader"
  | "duplicate_in_batch"
  | "comparison_only";

export interface ClassifiedAcceptedFixture {
  fixture: ApiFootballFixture;
  payload: Record<string, unknown>;
  seasonId?: string;
  targetId: string | null;
  canonicalMatchId: string | null;
  matchBasis: Record<string, unknown>;
}

export interface ClassifiedSkippedFixture {
  fixture: ApiFootballFixture;
  seasonId?: string;
  targetId: string | null;
  canonicalMatchId: string | null;
  skipReason: SyncFilterSkipReason;
  matchBasis: Record<string, unknown>;
}

export interface FilterAndClassifySyncResult {
  accepted: ClassifiedAcceptedFixture[];
  skipped: ClassifiedSkippedFixture[];
}

export interface FilterAndClassifySyncFixturesInput {
  repo?: Pick<AppRepository, "matches" | "matchProviderMappings" | "teamProviderMappings" | "providerSnapshots" | "anomalies"> | undefined;
  fixtures: readonly ApiFootballFixture[];
  syncContext: CollectorSyncContext;
  serverNow: Date;
  providerLeagueRefs?: ProviderLeagueRefs | undefined;
}

const NON_REPLAYABLE_PURPOSES = new Set<string>([
  "comparison_only",
  "recheck",
  "reconcile",
  "manual_sync",
]);

export function parseFixtureKickoff(fixture: ApiFootballFixture): Date | null {
  const raw = (fixture as { fixture?: unknown } | null | undefined)?.fixture;
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const fields = raw as { timestamp?: unknown; date?: unknown };
  return parseKickoff(fields.timestamp, fields.date).kickoffAt;
}

export function fixtureMatchesTargetSeason(
  fixture: ApiFootballFixture,
  seasonId: string,
  isSecondaryProbe: boolean,
): boolean {
  const rawSeason = fixture?.league?.season;
  if (typeof rawSeason === "string" || typeof rawSeason === "number") {
    const seasonYear = String(rawSeason).slice(0, 4);
    if (/^\d{4}$/.test(seasonYear)) {
      return seasonYear === seasonId.split("_")[0];
    }
  }
  if (!isSecondaryProbe) {
    return true;
  }
  const bounds = seasonBounds(seasonId);
  const kickoff = parseFixtureKickoff(fixture);
  if (bounds === null || kickoff === null) return false;
  return kickoff.getTime() >= bounds.start.getTime() && kickoff.getTime() < bounds.end.getTime();
}

export function isComparisonOnlySyncContext(
  syncContext: CollectorSyncContext | null | undefined,
): boolean {
  if (syncContext === null || syncContext === undefined) return false;
  return syncContext.filter_mode === "non_replayable" || NON_REPLAYABLE_PURPOSES.has(syncContext.source_purpose);
}

export function hasSufficientSyncContext(
  jobType: SyncJobType,
  syncContext: CollectorSyncContext | null | undefined,
): syncContext is CollectorSyncContext {
  if (syncContext === null || syncContext === undefined) return false;
  if (isComparisonOnlySyncContext(syncContext)) return false;

  if (syncContext.filter_mode === "target_match_ids") {
    return Array.isArray(syncContext.target_match_ids);
  }
  if (syncContext.filter_mode === "kickoff_bounds") {
    if (syncContext.window === null) return false;
    if (jobType === SyncJobType.LiveMatch) {
      return typeof syncContext.window.max_kickoff_ms === "number" && Number.isFinite(syncContext.window.max_kickoff_ms);
    }
    if (jobType === SyncJobType.NearMatch || jobType === SyncJobType.FutureSchedule) {
      return (
        typeof syncContext.window.min_kickoff_ms === "number"
        && Number.isFinite(syncContext.window.min_kickoff_ms)
        && typeof syncContext.window.max_kickoff_ms === "number"
        && Number.isFinite(syncContext.window.max_kickoff_ms)
      );
    }
    return false;
  }
  if (syncContext.filter_mode === "season_only") {
    return jobType === SyncJobType.FullScheduleVerify
      && (syncContext.season_id !== null || syncContext.window?.mode === "season");
  }
  return false;
}

async function loadMappingsByExternalId(
  mappings: NonNullable<AppRepository["matchProviderMappings"]>,
  fixtures: readonly ApiFootballFixture[],
): Promise<Map<string, MatchProviderMapping> | null> {
  const findBatch = (mappings as Partial<typeof mappings>).findByProviderAndExternalIds;
  if (findBatch === undefined) return null;
  const byProvider = new Map<Provider, string[]>();
  for (const fixture of fixtures) {
    const fixtureId = fixture.fixture?.id;
    if (fixtureId === undefined || String(fixtureId).length === 0) continue;
    const provider = (fixture.provider ?? "api_football") as Provider;
    const ids = byProvider.get(provider) ?? [];
    ids.push(String(fixtureId));
    byProvider.set(provider, ids);
  }
  const mappingByExternalId = new Map<string, MatchProviderMapping>();
  for (const [provider, externalIds] of byProvider) {
    const batch = await findBatch(provider, externalIds);
    for (const [id, mapping] of batch) mappingByExternalId.set(id, mapping);
  }
  return mappingByExternalId;
}

function buildFixtureBasis(
  fixture: ApiFootballFixture,
  seasonId: string | undefined,
  skipReason?: SyncFilterSkipReason,
): Record<string, unknown> {
  const provider = String(fixture?.provider ?? Provider.ApiFootball);
  const rawId = fixture?.fixture?.id;
  const providerMatchId = rawId === undefined || rawId === null ? "" : String(rawId).trim();
  return {
    provider,
    provider_match_id: providerMatchId,
    ...(seasonId === undefined ? {} : { season_id: seasonId }),
    ...(skipReason === undefined ? {} : { skip_reason: skipReason }),
  };
}

/**
 * 正常加载器与采集重放共用的目标筛选与批内去重函数：
 * 基于持久化同步上下文（赛季、窗口、目标 ID 集合及来源用途）将原始 fixture 分类为 accepted / skipped。
 */
export async function filterAndClassifySyncFixtures(
  input: FilterAndClassifySyncFixturesInput,
): Promise<FilterAndClassifySyncResult> {
  const { repo, fixtures, syncContext, serverNow, providerLeagueRefs } = input;
  if (fixtures.length === 0) {
    return { accepted: [], skipped: [] };
  }
  const seasonId = syncContext.season_id ?? undefined;
  const skipped: ClassifiedSkippedFixture[] = [];

  if (isComparisonOnlySyncContext(syncContext)) {
    for (const fixture of fixtures) {
      skipped.push({
        fixture,
        ...(seasonId === undefined ? {} : { seasonId }),
        targetId: fixtureManifestTargetId(fixture),
        canonicalMatchId: null,
        skipReason: "comparison_only",
        matchBasis: buildFixtureBasis(fixture, seasonId, "comparison_only"),
      });
    }
    return { accepted: [], skipped };
  }

  const surviving: ApiFootballFixture[] = [];
  for (const fixture of fixtures) {
    if (syncContext.window?.multi_season_probe === true && syncContext.season_id !== null) {
      if (!fixtureMatchesTargetSeason(fixture, syncContext.season_id, syncContext.window.is_secondary_probe === true)) {
        skipped.push({
          fixture,
          ...(seasonId === undefined ? {} : { seasonId }),
          targetId: fixtureManifestTargetId(fixture),
          canonicalMatchId: null,
          skipReason: "filtered_out_by_loader",
          matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
        });
        continue;
      }
    }
    if (syncContext.window?.finished_only === true) {
      if (mapProviderStatus(fixture.fixture?.status?.short).kind !== MatchStatus.Finished) {
        skipped.push({
          fixture,
          ...(seasonId === undefined ? {} : { seasonId }),
          targetId: fixtureManifestTargetId(fixture),
          canonicalMatchId: null,
          skipReason: "filtered_out_by_loader",
          matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
        });
        continue;
      }
    }
    if (syncContext.filter_mode === "kickoff_bounds") {
      const kickoff = parseFixtureKickoff(fixture);
      if (kickoff !== null) {
        const minMs = syncContext.window?.min_kickoff_ms ?? null;
        const maxMs = syncContext.window?.max_kickoff_ms ?? null;
        if (
          (minMs !== null && kickoff.getTime() < minMs)
          || (maxMs !== null && kickoff.getTime() > maxMs)
        ) {
          skipped.push({
            fixture,
            ...(seasonId === undefined ? {} : { seasonId }),
            targetId: fixtureManifestTargetId(fixture),
            canonicalMatchId: null,
            skipReason: "filtered_out_by_loader",
            matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
          });
          continue;
        }
      }
    }
    surviving.push(fixture);
  }

  const candidateAccepted: ClassifiedAcceptedFixture[] = [];
  if (syncContext.filter_mode === "target_match_ids") {
    const ids = new Set(syncContext.target_match_ids ?? []);
    const mappings = repo?.matchProviderMappings;
    if (!mappings) {
      for (const fixture of surviving) {
        skipped.push({
          fixture,
          ...(seasonId === undefined ? {} : { seasonId }),
          targetId: fixtureManifestTargetId(fixture),
          canonicalMatchId: null,
          skipReason: "filtered_out_by_loader",
          matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
        });
      }
    } else if (surviving.length > 0) {
      const mappingByExternalId = await loadMappingsByExternalId(mappings, surviving);
      const resolvedFixtures = new Array<MatchProviderMapping | null>(surviving.length);
      const unresolvedMatchIds: string[] = [];
      for (let index = 0; index < surviving.length; index += 1) {
        const fixture = surviving[index]!;
        const fixtureId = fixture.fixture?.id;
        if (fixtureId === undefined || String(fixtureId).length === 0) {
          resolvedFixtures[index] = null;
          continue;
        }
        const provider = (fixture.provider ?? "api_football") as Provider;
        const mapping = mappingByExternalId === null
          ? await mappings.findByProviderAndExternalId(provider, String(fixtureId))
          : mappingByExternalId.get(String(fixtureId)) ?? null;
        resolvedFixtures[index] = mapping;
        if (mapping !== null && !ids.has(mapping.match_id)) {
          unresolvedMatchIds.push(mapping.match_id);
        }
      }
      const effectiveMatches = unresolvedMatchIds.length > 0 && typeof repo?.matches?.findById === "function"
        ? await resolveEffectiveMatchesByIds(repo.matches, unresolvedMatchIds)
        : new Map();
      for (let index = 0; index < surviving.length; index += 1) {
        const fixture = surviving[index]!;
        const fixtureId = fixture.fixture?.id;
        const targetId = fixtureManifestTargetId(fixture);
        if (fixtureId === undefined || String(fixtureId).length === 0) {
          candidateAccepted.push({
            fixture,
            payload: { fixture },
            ...(seasonId === undefined ? {} : { seasonId }),
            targetId: null,
            canonicalMatchId: null,
            matchBasis: buildFixtureBasis(fixture, seasonId),
          });
          continue;
        }
        const provider = (fixture.provider ?? "api_football") as Provider;
        const mapping = resolvedFixtures[index] ?? null;
        if (mapping !== null) {
          const effective = effectiveMatches.get(mapping.match_id);
          const targetMatchId = ids.has(mapping.match_id)
            ? mapping.match_id
            : effective?.match_id ?? null;
          const canonicalMatchId = targetMatchId ?? effective?.canonical_match_id ?? mapping.match_id;
          if (targetMatchId !== null && ids.has(targetMatchId)) {
            candidateAccepted.push({
              fixture,
              payload: { fixture },
              ...(seasonId === undefined ? {} : { seasonId }),
              targetId,
              canonicalMatchId: targetMatchId,
              matchBasis: buildFixtureBasis(fixture, seasonId),
            });
          } else {
            skipped.push({
              fixture,
              ...(seasonId === undefined ? {} : { seasonId }),
              targetId,
              canonicalMatchId,
              skipReason: "filtered_out_by_loader",
              matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
            });
          }
          continue;
        }
        if (provider !== "5dollar" && provider !== "openfoot" && provider !== "sportapi") {
          skipped.push({
            fixture,
            ...(seasonId === undefined ? {} : { seasonId }),
            targetId,
            canonicalMatchId: null,
            skipReason: "filtered_out_by_loader",
            matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
          });
          continue;
        }
        const normalized = normalizeFixture(fixture, providerLeagueRefs, serverNow, seasonId);
        if (normalized.entityFailed) {
          skipped.push({
            fixture,
            ...(seasonId === undefined ? {} : { seasonId }),
            targetId,
            canonicalMatchId: null,
            skipReason: "filtered_out_by_loader",
            matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
          });
          continue;
        }
        const crossMatch = await ensureCrossSourceMatchMapping(
          repo as AppRepository,
          normalized.fixture,
          serverNow,
          ids,
          providerLeagueRefs,
          seasonId,
        );
        if (crossMatch.match_id !== null && ids.has(crossMatch.match_id)) {
          candidateAccepted.push({
            fixture,
            payload: { fixture },
            ...(seasonId === undefined ? {} : { seasonId }),
            targetId,
            canonicalMatchId: crossMatch.match_id,
            matchBasis: buildFixtureBasis(fixture, seasonId),
          });
        } else {
          skipped.push({
            fixture,
            ...(seasonId === undefined ? {} : { seasonId }),
            targetId,
            canonicalMatchId: crossMatch.match_id,
            skipReason: "filtered_out_by_loader",
            matchBasis: buildFixtureBasis(fixture, seasonId, "filtered_out_by_loader"),
          });
        }
      }
    }
  } else {
    for (const fixture of surviving) {
      candidateAccepted.push({
        fixture,
        payload: { fixture },
        ...(seasonId === undefined ? {} : { seasonId }),
        targetId: fixtureManifestTargetId(fixture),
        canonicalMatchId: null,
        matchBasis: buildFixtureBasis(fixture, seasonId),
      });
    }
  }

  const accepted: ClassifiedAcceptedFixture[] = [];
  const seenAcceptedTargets = new Set<string>();
  for (const candidate of candidateAccepted) {
    if (candidate.targetId !== null) {
      if (seenAcceptedTargets.has(candidate.targetId)) {
        skipped.push({
          fixture: candidate.fixture,
          ...(candidate.seasonId === undefined ? {} : { seasonId: candidate.seasonId }),
          targetId: candidate.targetId,
          canonicalMatchId: candidate.canonicalMatchId,
          skipReason: "duplicate_in_batch",
          matchBasis: buildFixtureBasis(candidate.fixture, candidate.seasonId, "duplicate_in_batch"),
        });
        continue;
      }
      seenAcceptedTargets.add(candidate.targetId);
    }
    accepted.push(candidate);
  }

  return { accepted, skipped };
}
