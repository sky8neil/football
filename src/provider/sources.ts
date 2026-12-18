import { Provider } from "../domain/enums.js";
import { SUPPORTED_LEAGUES, buildProviderLeagueRefs, targetProviderSeasonRef, type ProviderLeagueRefs, type SupportedLeagueId } from "../domain/config.js";
import { ProviderDataError } from "./http.js";

export type ProviderSourceId = "fd" | "bsd" | "5d" | "of" | "sp";
export type ProviderAdapterId = "football_data" | "bsd" | "fivedollar" | "openfoot" | "sportapi";
export type ProviderAuthScheme = "raw" | "token" | "bearer";
export type ProviderRole = "primary" | "secondary" | "fallback" | "reconcile" | "historical" | "disabled" | "archive_only";

export const PROVIDER_BY_SOURCE_ID: Readonly<Record<ProviderSourceId, Provider>> = {
  fd: Provider.FootballData,
  bsd: Provider.Bsd,
  "5d": Provider.FiveDollar,
  of: Provider.OpenFoot,
  sp: Provider.SportApi,
};

export function providerForSourceId(sourceId: ProviderSourceId): Provider {
  return PROVIDER_BY_SOURCE_ID[sourceId];
}

/** Provider → source_id 反查；用于按已冻结赛果来源选择复核源。 */
export function sourceIdForProvider(provider: string | null | undefined): ProviderSourceId | null {
  if (provider == null) return null;
  for (const [sourceId, candidate] of Object.entries(PROVIDER_BY_SOURCE_ID) as [ProviderSourceId, Provider][]) {
    if (candidate === provider) return sourceId;
  }
  return null;
}

export interface ProviderSourceKey {
  key_id: string;
  api_key: string;
  env_name: string;
  max_per_minute: number;
  /** 远程模式：来自 ops_key_binding 核准指纹，不对空 api_key 计算。 */
  approved_fingerprint?: string | null;
}

export interface ProviderSourceLeague {
  league_id: SupportedLeagueId;
  source_league_ref: string;
  season_ref: string;
  roles: {
    schedule: ProviderRole;
    kickoff: ProviderRole;
    live: ProviderRole;
    result: ProviderRole;
    reconcile: ProviderRole;
  };
}

export interface ProviderSource {
  source_id: ProviderSourceId;
  provider: typeof Provider.FootballData | typeof Provider.Bsd | typeof Provider.FiveDollar | typeof Provider.OpenFoot | typeof Provider.SportApi;
  adapter: ProviderAdapterId;
  base_url: string;
  api_key: string;
  api_keys: ProviderSourceKey[];
  /** remote=true 时 api_key 为空，实际密钥仅保存在 B/C，A 只持有 key_ref。 */
  remote?: boolean;
  key_refs?: string[];
  auth: { header: string; scheme: ProviderAuthScheme };
  max_per_minute: number;
  daily_cap: number;
  hourly_cap: number | null;
  monthly_cap: number | null;
  day_boundary: "utc" | "local";
  pool_strategy: "least_used" | "failover";
  leagues: ProviderSourceLeague[];
}

export interface ProviderSourcesConfig {
  sources: ProviderSource[];
  /** 该 runtime 解析出的源联赛映射；未提供时按静态配置回退。 */
  league_refs?: ProviderLeagueRefs;
  sync_profile: "test" | "prod";
  sync_leagues: Set<SupportedLeagueId>;
  /** 仅显式 FOOTBALL_COLLECTOR_MODE=remote 时开启，不按地址自动切换。 */
  remote?: boolean;
}

type SourceDefinition = Omit<ProviderSource, "api_key" | "api_keys" | "max_per_minute" | "daily_cap" | "hourly_cap" | "monthly_cap" | "pool_strategy" | "leagues"> & {
  key_envs: readonly string[];
  url_env: string;
  per_minute: number;
  daily_test: number;
  daily_prod: number;
  hourly_test?: number;
  hourly_prod?: number;
  monthly_test?: number;
  monthly_prod?: number;
  day_boundary: "utc" | "local";
  default_leagues: ProviderSourceLeague[];
};

const disabled = "disabled" as const;

const DEFINITIONS: Record<ProviderSourceId, SourceDefinition> = {
  fd: {
    source_id: "fd", provider: Provider.FootballData, adapter: "football_data",
    base_url: "https://api.football-data.org/v4", key_envs: ["FOOTBALL_PROVIDER_KEY_FD_1", "FOOTBALL_PROVIDER_KEY_FD_2"],
    url_env: "FOOTBALL_PROVIDER_URL_FD", auth: { header: "X-Auth-Token", scheme: "raw" },
    per_minute: 6, daily_test: 600, daily_prod: 3000, day_boundary: "local",
    default_leagues: [
      league("fd", "premier_league", "archive_only", "archive_only", "archive_only", "archive_only", "archive_only"),
      league("fd", "la_liga", "archive_only", "archive_only", "archive_only", "archive_only", "archive_only"),
      league("fd", "serie_a", "archive_only", "archive_only", "archive_only", "archive_only", "archive_only"),
      league("fd", "bundesliga", "archive_only", "archive_only", "archive_only", "archive_only", "archive_only"),
      league("fd", "ligue_1", "archive_only", "archive_only", "archive_only", "archive_only", "archive_only"),
      league("fd", "champions_league", "archive_only", "archive_only", "archive_only", "archive_only", "archive_only"),
    ],
  },
  bsd: {
    source_id: "bsd", provider: Provider.Bsd, adapter: "bsd",
    base_url: "https://sports.bzzoiro.com/api/v2", key_envs: ["FOOTBALL_PROVIDER_KEY_BSD"],
    url_env: "FOOTBALL_PROVIDER_URL_BSD", auth: { header: "Authorization", scheme: "token" },
    per_minute: 30, daily_test: 1500, daily_prod: 5000, day_boundary: "utc",
    default_leagues: [
      league("bsd", "premier_league", "primary", "disabled", "disabled", "secondary", "reconcile"),
      league("bsd", "la_liga", "primary", "disabled", "disabled", "secondary", "reconcile"),
      league("bsd", "serie_a", "primary", "disabled", "disabled", "secondary", "reconcile"),
      league("bsd", "bundesliga", "primary", "disabled", "disabled", "secondary", "reconcile"),
      league("bsd", "ligue_1", "primary", "disabled", "disabled", "secondary", "reconcile"),
      league("bsd", "champions_league", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "chinese_super_league", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "fa_cup", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "efl_cup", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "copa_del_rey", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "coppa_italia", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "dfb_pokal", "primary", "primary", "primary", "primary", "disabled"),
      league("bsd", "coupe_de_france", "primary", "primary", "primary", "primary", "disabled"),
    ],
  },
  "5d": {
    source_id: "5d", provider: Provider.FiveDollar, adapter: "fivedollar",
    base_url: "https://api.5dollarfootballapi.com/v1", key_envs: ["FOOTBALL_PROVIDER_KEY_5D"],
    url_env: "FOOTBALL_PROVIDER_URL_5D", auth: { header: "Authorization", scheme: "bearer" },
    per_minute: 15, daily_test: 0, daily_prod: 0, hourly_test: 12, hourly_prod: 300, day_boundary: "utc",
    default_leagues: [
      league("5d", "premier_league", "disabled", "primary", "primary", "primary", "disabled"),
      league("5d", "la_liga", "disabled", "primary", "primary", "primary", "disabled"),
      league("5d", "serie_a", "disabled", "primary", "primary", "primary", "disabled"),
      league("5d", "bundesliga", "disabled", "primary", "primary", "primary", "disabled"),
      league("5d", "ligue_1", "disabled", "primary", "primary", "primary", "disabled"),
      league("5d", "chinese_super_league", "disabled", "disabled", "disabled", "secondary", "reconcile"),
    ],
  },
  of: {
    source_id: "of", provider: Provider.OpenFoot, adapter: "openfoot",
    base_url: "https://openfootapi.com/v1", key_envs: ["FOOTBALL_PROVIDER_KEY_OF"],
    url_env: "FOOTBALL_PROVIDER_URL_OF", auth: { header: "Authorization", scheme: "bearer" },
    per_minute: 60, daily_test: 40, daily_prod: 120, monthly_test: 1000, monthly_prod: 4000, day_boundary: "utc",
    default_leagues: [
      league("of", "premier_league", "disabled", "disabled", "disabled", "secondary", "reconcile"),
      league("of", "la_liga", "disabled", "disabled", "disabled", "secondary", "reconcile"),
      league("of", "serie_a", "disabled", "disabled", "disabled", "secondary", "reconcile"),
      league("of", "bundesliga", "disabled", "disabled", "disabled", "secondary", "reconcile"),
      league("of", "ligue_1", "disabled", "disabled", "disabled", "secondary", "reconcile"),
      league("of", "chinese_super_league", "historical", "disabled", "disabled", "secondary", "historical"),
    ],
  },
  sp: {
    source_id: "sp", provider: Provider.SportApi, adapter: "sportapi",
    base_url: "https://sportapi.ai/api", key_envs: ["FOOTBALL_PROVIDER_KEY_SP"],
    url_env: "FOOTBALL_PROVIDER_URL_SP", auth: { header: "X-Api-Key", scheme: "raw" },
    per_minute: 10, daily_test: 100, daily_prod: 400, day_boundary: "utc",
    // sp 杯赛兜底待 provider refs 确认。
    default_leagues: [league("sp", "chinese_super_league", "disabled", "disabled", "fallback", "fallback", "reconcile")],
  },
};

function league(
  sourceId: ProviderSourceId,
  league_id: SupportedLeagueId,
  schedule: ProviderRole,
  kickoff: ProviderRole,
  live: ProviderRole,
  result: ProviderRole,
  reconcile: ProviderRole,
): ProviderSourceLeague {
  const supported = SUPPORTED_LEAGUES.find((entry) => entry.league_id === league_id);
  const sourceLeagueRef = supported?.provider_refs[sourceId] ?? "";
  const seasonRef = sourceId === "bsd" && supported !== undefined && sourceLeagueRef.trim().length > 0
    ? targetProviderSeasonRef(supported, "bsd", supported.season_id)
    : (supported?.source_season_ref ?? supported?.api_football_season ?? "");
  return {
    league_id,
    source_league_ref: sourceLeagueRef,
    season_ref: seasonRef,
    roles: { schedule, kickoff, live, result, reconcile },
  };
}

function numberSetting(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const parsed = Number(env[key]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function providerBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new ProviderDataError("provider base_url must use https");
  return value.replace(/\/$/, "");
}

function configuredRefs(
  sourceId: ProviderSourceId,
  raw: string | undefined,
  defaults: readonly ProviderSourceLeague[],
): ProviderSourceLeague[] {
  if (!raw?.trim()) return defaults.map((value) => ({ ...value, roles: { ...value.roles } }));
  const refs = JSON.parse(raw) as Record<string, string>;
  return defaults.map((value) => {
    const sourceLeagueRef = refs[value.league_id] ?? value.source_league_ref;
    const supported = SUPPORTED_LEAGUES.find((entry) => entry.league_id === value.league_id);
    const seasonRef = value.season_ref.trim().length > 0
      ? value.season_ref
      : supported !== undefined && sourceLeagueRef.trim().length > 0
        ? targetProviderSeasonRef(supported, sourceId, supported.season_id)
        : value.season_ref;
    return {
      ...value,
      source_league_ref: sourceLeagueRef,
      season_ref: seasonRef,
      roles: { ...value.roles },
    };
  });
}

export function loadProviderSources(env: Record<string, string | undefined>): ProviderSourcesConfig {
  const remote = env.FOOTBALL_COLLECTOR_MODE === "remote";
  const enabled = (env.FOOTBALL_PROVIDER_SOURCES ?? "")
    .split(",").map((value) => value.trim().toLowerCase())
    .filter((value): value is ProviderSourceId => value in DEFINITIONS);
  const syncProfile = env.FOOTBALL_SYNC_PROFILE === "prod" ? "prod" : "test";
  const requestedLeagueIds = new Set<SupportedLeagueId>(
    (env.FOOTBALL_SYNC_LEAGUES ?? "premier_league,la_liga,serie_a,bundesliga,ligue_1,chinese_super_league,champions_league")
      .split(",").map((value) => value.trim())
      .filter((value): value is SupportedLeagueId => [
        "premier_league", "la_liga", "serie_a", "bundesliga", "ligue_1", "chinese_super_league", "champions_league",
        "fa_cup", "efl_cup", "copa_del_rey", "coppa_italia", "dfb_pokal", "coupe_de_france",
      ].includes(value)),
  );
  for (const league of SUPPORTED_LEAGUES) {
    if (league.is_cup === true && league.parent_league_id !== null && requestedLeagueIds.has(league.parent_league_id)) {
      requestedLeagueIds.add(league.league_id);
    }
  }

  const sources = enabled.map((sourceId): ProviderSource => {
    const defaults = DEFINITIONS[sourceId];
    const envNames = sourceId === "fd"
      ? ["FOOTBALL_PROVIDER_KEY_FD_1", "FOOTBALL_PROVIDER_KEY_FD_2"]
      : [...defaults.key_envs];
    const legacyFdKey = sourceId === "fd" ? env.FOOTBALL_PROVIDER_KEY_FD?.trim() : undefined;
    const keys: ProviderSourceKey[] = remote
      ? (() => {
          const refsRaw = env[`FOOTBALL_PROVIDER_KEY_REFS_${sourceId.toUpperCase()}`]?.trim();
          const refs = (refsRaw ? refsRaw.split(",").map((value) => value.trim()).filter((value) => value.length > 0) : [])
            .filter((value) => /^[a-z0-9]+#\d+$/.test(value));
          const effectiveRefs = refs.length > 0 ? refs : [`${sourceId}#1`];
          return effectiveRefs.map((keyId, index) => ({
            key_id: keyId,
            api_key: "",
            env_name: `FOOTBALL_PROVIDER_KEY_REFS_${sourceId.toUpperCase()}`,
            max_per_minute: numberSetting(env, `FOOTBALL_PROVIDER_PERMIN_${sourceId.toUpperCase()}_${index + 1}`, defaults.per_minute),
          }));
        })()
      : envNames.flatMap((envName, index) => {
          const apiKey = env[envName]?.trim() || (index === 0 ? legacyFdKey : undefined) || "";
          return apiKey ? [{ key_id: `${sourceId}#${index + 1}`, api_key: apiKey, env_name: envName, max_per_minute: numberSetting(env, `FOOTBALL_PROVIDER_PERMIN_${sourceId.toUpperCase()}_${index + 1}`, defaults.per_minute) }] : [];
        });
    if (!remote && keys.length === 0) {
      throw new ProviderDataError(`DIAG_PROVIDER_KEY_MISSING source_id=${sourceId} variable=${envNames[0]}`);
    }
    if (sourceId !== "fd" && keys.length !== 1) {
      throw new ProviderDataError(`DIAG_PROVIDER_POOL_NOT_ALLOWED source_id=${sourceId}`);
    }
    const leagueEnv = sourceId === "5d" ? "FOOTBALL_PROVIDER_LEAGUE_REF_5D"
      : sourceId === "of" ? "FOOTBALL_PROVIDER_LEAGUE_REF_OF" : undefined;
    const configuredLeagues = configuredRefs(sourceId, leagueEnv ? env[leagueEnv] : undefined, defaults.default_leagues)
      .filter((value) => requestedLeagueIds.has(value.league_id));
    const maxPerMinute = sourceId === "fd"
      ? keys.reduce((sum, key) => sum + key.max_per_minute, 0)
      : numberSetting(env, `FOOTBALL_PROVIDER_PERMIN_${sourceId.toUpperCase()}`, defaults.per_minute);
    const dailyDefault = syncProfile === "test" ? defaults.daily_test : defaults.daily_prod;
    const dailyCap = sourceId === "5d" ? 0 : numberSetting(env, `FOOTBALL_PROVIDER_DAILY_${sourceId.toUpperCase()}`, dailyDefault);
    const hourlyDefault = syncProfile === "test" ? defaults.hourly_test : defaults.hourly_prod;
    const monthlyDefault = syncProfile === "test" ? defaults.monthly_test : defaults.monthly_prod;
    const hourlyCap = hourlyDefault ? numberSetting(env, "FOOTBALL_PROVIDER_PERHOUR_5D", hourlyDefault) : null;
    const monthlyCap = monthlyDefault ? numberSetting(env, `FOOTBALL_PROVIDER_MONTHLY_${sourceId.toUpperCase()}`, monthlyDefault) : null;
    const baseUrl = providerBaseUrl(env[defaults.url_env]?.trim() || defaults.base_url);
    return {
      ...defaults,
      base_url: baseUrl,
      api_key: keys[0]!.api_key,
      api_keys: keys,
      max_per_minute: maxPerMinute,
      daily_cap: dailyCap,
      hourly_cap: hourlyCap,
      monthly_cap: monthlyCap,
      pool_strategy: env.FOOTBALL_PROVIDER_POOL_FD === "failover" ? "failover" : "least_used",
      leagues: configuredLeagues,
      ...(remote ? { remote: true, key_refs: keys.map((key) => key.key_id) } : {}),
    };
  });

  let leagueRefs: ProviderLeagueRefs;
  try {
    leagueRefs = buildProviderLeagueRefs(sources.flatMap((source) => source.leagues.map((league) => ({
      source_id: source.source_id,
      source_league_ref: league.source_league_ref,
      league_id: league.league_id,
    }))));
  } catch (error) {
    throw new ProviderDataError(error instanceof Error ? error.message : "invalid provider league refs");
  }

  const enabledLeagues = new Set(sources.flatMap((source) => source.leagues
    .filter((league) => league.roles.schedule === "primary")
    .map((league) => league.league_id)));
  return {
    sources,
    league_refs: leagueRefs,
    sync_profile: syncProfile,
    sync_leagues: new Set([...requestedLeagueIds].filter((id) => enabledLeagues.has(id))),
    ...(remote ? { remote: true } : {}),
  };
}
