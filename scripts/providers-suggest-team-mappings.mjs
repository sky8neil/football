#!/usr/bin/env node
/**
 * 生成球队映射候选，输出可直接喂给 scripts/providers-map-teams.mjs --input 的 JSON。
 *
 * 只读，不写库；确认后请人工把 provider_teams[].suggested_team_id 填到
 * confirmed_team_id（或 confirmed_mappings）再走 providers-map-teams --apply。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const CLI_OPTIONS = {
  "league-id": { type: "string" },
  "window-hours": { type: "string" },
  refresh: { type: "boolean" },
  namespace: { type: "string" },
  schema: { type: "string" },
  "database-url": { type: "string" },
  help: { type: "boolean" },
};

const STRING_OPTIONS = ["league-id", "window-hours", "namespace", "schema", "database-url"];

function printUsage() {
  console.error("Usage: npm run providers:suggest-team-mappings -- [--league-id premier_league] [--window-hours 48] [--refresh] [--namespace ...] [--schema ...] [--database-url ...]");
  console.error("Output: JSON compatible with `providers-map-teams.mjs --input`.");
  console.error("Env: FOOTBALL_RESOURCE_NAMESPACE / FOOTBALL_DATABASE_SCHEMA / FOOTBALL_DATABASE_URL and provider keys.");
}

function requiredEnv(value, message) {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(message);
  return value.trim();
}

function parseCliArgs(args) {
  const { values } = parseArgs({
    args,
    options: CLI_OPTIONS,
    strict: true,
    allowPositionals: false,
  });
  for (const name of STRING_OPTIONS) {
    const value = values[name];
    if (typeof value === "string" && value.trimStart().startsWith("-")) {
      throw new Error(`--${name} value must not start with -`);
    }
  }
  return values;
}

function parseWindowHours(raw) {
  if (raw === undefined) return 48;
  if (!/^\d+$/.test(raw.trim())) throw new Error("--window-hours must be an integer");
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > 336) {
    throw new Error("--window-hours must be within 1..336");
  }
  return value;
}

function buildInput(result) {
  const localTeams = new Map();
  const providerTeams = new Map();
  for (const item of result.items) {
    localTeams.set(item.team_id, {
      team_id: item.team_id,
      league_id: item.league_id,
      name: item.name,
      name_zh: item.name_zh,
    });
    for (const candidate of item.candidates) {
      const key = `${item.provider}:${candidate.provider_team_id}`;
      if (providerTeams.has(key)) continue;
      providerTeams.set(key, {
        provider: item.provider,
        provider_team_id: candidate.provider_team_id,
        league_id: item.league_id,
        name: candidate.provider_team_name,
        suggested_team_id: item.team_id,
        suggested_local_name: item.name,
        confidence: candidate.confidence,
        score: candidate.score,
      });
    }
  }
  return {
    generated_at: result.generated_at,
    window_hours: result.window_hours,
    local_teams: [...localTeams.values()],
    provider_teams: [...providerTeams.values()],
    items: result.items,
  };
}

export async function main(args = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.log ?? ((payload) => console.log(JSON.stringify(payload, null, 2)));
  const values = parseCliArgs(args);

  if (values.help) {
    printUsage();
    return null;
  }

  const namespace = requiredEnv(
    values.namespace ?? env.FOOTBALL_RESOURCE_NAMESPACE,
    "Provide --namespace or FOOTBALL_RESOURCE_NAMESPACE",
  );
  const schema = requiredEnv(
    values.schema ?? env.FOOTBALL_DATABASE_SCHEMA,
    "Provide --schema or FOOTBALL_DATABASE_SCHEMA",
  );
  const url = requiredEnv(
    values["database-url"] ?? env.FOOTBALL_DATABASE_URL,
    "FOOTBALL_DATABASE_URL or --database-url is required",
  );
  const windowHours = parseWindowHours(values["window-hours"]);
  if (!existsSync(join(ROOT, "dist", "gateway", "repository-factory.js"))) {
    throw new Error("dist/ is not built yet; run npm run build first");
  }

  const {
    createPostgresAppRepository,
    createPostgresDocumentDbFromPool,
  } = await import("../dist/gateway/repository-factory.js");
  const { createPostgresQueryFn } = await import("../dist/infrastructure/postgres-document-db.js");
  const { loadProviderSources } = await import("../dist/provider/sources.js");
  const { createProviderRegistry } = await import("../dist/provider/registry.js");
  const { createProviderFactory } = await import("../dist/provider/provider-factory.js");
  const { CollectorLedger } = await import("../dist/provider/collector-ledger.js");
  const { OpsStore } = await import("../dist/ops/store.js");
  const { LocalRouteSelector } = await import("../dist/ops/route-selector.js");
  const { suggestTeamMappingCandidates } = await import("../dist/application/team-mapping-candidates.js");

  const sourcesConfig = loadProviderSources(env);
  const serverNow = deps.now instanceof Date ? deps.now : new Date();
  const pg = await import("pg");
  const Pg = pg.default ?? pg;
  const pool = new Pg.Pool({ connectionString: url });
  try {
    const postgresConfig = {
      database_url: url,
      database_schema: schema,
      resource_namespace: namespace,
    };
    const repo = createPostgresAppRepository(pool, postgresConfig);
    let registry;
    if (sourcesConfig.remote === true) {
      const query = createPostgresQueryFn(pool);
      const db = createPostgresDocumentDbFromPool(pool, postgresConfig);
      const opsStore = new OpsStore(query, schema, namespace);
      const routeSelector = new LocalRouteSelector(opsStore, env);
      const ledger = new CollectorLedger(query, schema);
      const bindings = await opsStore.getKeyBindings().catch(() => []);
      const approvedKeyFingerprints = {};
      for (const binding of bindings) {
        if (binding.active) approvedKeyFingerprints[binding.key_ref] = binding.expected_fingerprint;
      }
      const factory = createProviderFactory({
        env,
        db,
        namespace,
        log: (entry) => console.error(JSON.stringify(entry)),
        selectNode: (provider, job, options) => routeSelector.selectNode(provider, job, options),
        onDispatchSettled: (node, trialId, ok) => routeSelector.releaseDispatch(node, ok ?? true, trialId),
        ledger,
        configVersionProvider: async () => (await opsStore.getLatestConfig()).version,
        approvedKeyFingerprints,
      });
      registry = factory.providerRegistry;
    } else {
      registry = createProviderRegistry(sourcesConfig);
    }
    if (typeof registry.fetchTeamsFromSource !== "function") {
      throw new Error("provider registry does not support fetchTeamsFromSource; rebuild dist/");
    }
    const result = await suggestTeamMappingCandidates({
      repo,
      sourcesConfig,
      serverNow,
      windowHours,
      ...(values["league-id"] === undefined ? {} : { leagueId: values["league-id"] }),
      refresh: values.refresh === true,
      fetchTeams: (sourceId, leagueId, seasonId) =>
        registry.fetchTeamsFromSource(sourceId, leagueId, seasonId, serverNow),
      log: (entry) => console.error(JSON.stringify(entry)),
    });
    const input = buildInput(result);
    out(input);
    return input;
  } finally {
    await pool.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
