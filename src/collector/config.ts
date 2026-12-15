import { loadProviderSources } from "../provider/sources.js";
import { keyFingerprint } from "../provider/key-pool.js";
import { COLLECTOR_PROTOCOL_VERSION, type CollectorNode } from "../shared/collector-contract.js";
import { OPS_CONFIG_DEFAULTS } from "../ops/config-defaults.js";
import { createHash } from "node:crypto";
import type { ProviderSourcesConfig } from "../provider/sources.js";

export const COLLECTOR_PARSER_VERSION = "fixture-mapper-v1";

export function collectorLeagueMappingDigest(sources: ProviderSourcesConfig): string {
  const payload = sources.sources.map((source) => ({
    source_id: source.source_id,
    leagues: source.leagues.map((league) => ({
      league_id: league.league_id,
      source_league_ref: league.source_league_ref,
      season_ref: league.season_ref,
    })),
  }));
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

export interface CollectorConfig {
  node: CollectorNode;
  host: string;
  port: number;
  authToken: string;
  build: string;
  protocol: number;
  providerSources: ProviderSourcesConfig;
  upstreamTimeoutMs: number;
  connectTimeoutMs: number;
  defaultBudgetMs: number;
  maxConcurrent: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
}

function required(value: string | undefined, message: string): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) throw new Error(message);
  return trimmed;
}

function positiveInt(value: string | undefined, fallback: number, min = 1, max = 100_000): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`invalid integer setting: ${value}`);
  }
  return parsed;
}

export function loadCollectorConfig(env: Record<string, string | undefined>): CollectorConfig {
  const nodeRaw = required(env.NODE_ID ?? env.COLLECTOR_NODE_ID, "NODE_ID is required for collector (B or C)");
  if (nodeRaw !== "B" && nodeRaw !== "C") throw new Error("NODE_ID must be B or C");
  const authToken = required(
    env.COLLECTOR_AUTH_TOKEN ?? env.FOOTBALL_COLLECTOR_AUTH_TOKEN,
    "COLLECTOR_AUTH_TOKEN is required",
  );
  const sourcesEnv = { ...env };
  if (sourcesEnv.FOOTBALL_COLLECTOR_MODE === "remote") {
    throw new Error("collector cannot run in remote mode");
  }
  const providerSources = loadProviderSources(sourcesEnv);
  for (const source of providerSources.sources) {
    for (const key of source.api_keys) {
      if (key.api_key.length === 0 || /^(replace-me|changeme|placeholder)$/i.test(key.api_key)) {
        throw new Error(`collector provider key missing/placeholder for ${source.source_id}`);
      }
    }
  }
  const upstreamTimeoutS = positiveInt(
    env.COLLECTOR_UPSTREAM_TIMEOUT_S ?? env.FOOTBALL_COLLECTOR_UPSTREAM_TIMEOUT_S,
    OPS_CONFIG_DEFAULTS.upstream_timeout_s,
    3,
    10,
  );
  const connectTimeoutS = positiveInt(
    env.COLLECTOR_CONNECT_TIMEOUT_S,
    OPS_CONFIG_DEFAULTS.connect_timeout_s,
    1,
    5,
  );
  const upstreamTimeoutMs = upstreamTimeoutS * 1000;
  const connectTimeoutMs = connectTimeoutS * 1000;
  return {
    node: nodeRaw,
    host: env.COLLECTOR_HOST?.trim() || "127.0.0.1",
    port: positiveInt(env.COLLECTOR_PORT, 8790, 1, 65535),
    authToken,
    build: env.COLLECTOR_BUILD?.trim() || env.FOOTBALL_BUILD?.trim() || "dev",
    protocol: COLLECTOR_PROTOCOL_VERSION,
    providerSources,
    upstreamTimeoutMs,
    connectTimeoutMs,
    defaultBudgetMs: positiveInt(env.COLLECTOR_DEFAULT_BUDGET_MS, 25_000, 1000, 120_000),
    maxConcurrent: positiveInt(env.COLLECTOR_MAX_CONCURRENT, OPS_CONFIG_DEFAULTS.concurrency, 1, 3),
    maxRequestBytes: 64 * 1024,
    maxResponseBytes: 8 * 1024 * 1024,
  };
}

export function collectorKeyFingerprints(config: CollectorConfig): Array<{ key_ref: string; provider: string; fingerprint: string }> {
  const rows: Array<{ key_ref: string; provider: string; fingerprint: string }> = [];
  for (const source of config.providerSources.sources) {
    for (const key of source.api_keys) {
      rows.push({ key_ref: key.key_id, provider: source.source_id, fingerprint: keyFingerprint(key.api_key) });
    }
  }
  return rows;
}
