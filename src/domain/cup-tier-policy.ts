/**
 * 国内杯赛球队级别策略（CUP_TEAM_TIER_FILTER_DEV_PLAN v1.1）。
 *
 * - competition_tier: 1=顶级，2=二级，3=三级及以下
 * - 过滤口径：默认 either（至少一方 <= max_team_tier 才保留）
 * - 代码保留全部杯赛配置；通过 CUP_MAX_TEAM_TIER=0/off 可随时恢复全级别
 */
import { FIXED_CONFIG_V1, findSupportedLeagueById } from "./config.js";
import type { Team } from "./types.js";

export type CupTierFilterMode = "either" | "both";

export interface CupTierFilterConfig {
  /** 允许的最低级别上限；null 或 <= 0 表示关闭过滤。 */
  max_team_tier: number | null;
  mode: CupTierFilterMode;
  /** 当前值来自环境变量还是默认配置。 */
  source: "env" | "default";
}

export interface CupTierFilterTeam {
  league_id: string;
  name: string;
  name_zh?: string | null;
  competition_tier?: number | null;
}

const TIER_MAX = 3;
const DEFAULT_MODE: CupTierFilterMode = "either";

/** 二级联赛按母联赛分组（2026/27 赛季）。别名用于上游队名差异。 */
const SECOND_DIVISION_TEAMS: Readonly<Record<string, readonly string[]>> = {
  premier_league: [
    "Birmingham City",
    "Blackburn Rovers",
    "Bolton Wanderers",
    "Bristol City",
    "Burnley",
    "Cardiff City",
    "Charlton Athletic",
    "Derby County",
    "Lincoln City",
    "Middlesbrough",
    "Millwall",
    "Norwich City",
    "Portsmouth",
    "Preston North End",
    "Queens Park Rangers",
    "QPR",
    "Sheffield United",
    "Sheffield Utd",
    "Southampton",
    "Stoke City",
    "Swansea City",
    "Watford",
    "West Bromwich Albion",
    "West Brom",
    "West Ham United",
    "Wolverhampton Wanderers",
    "Wolverhampton",
    "Wolves",
    "Wrexham",
  ],
  la_liga: [
    "AD Ceuta FC",
    "Ceuta",
    "Albacete BP",
    "Albacete Balompié",
    "Albacete",
    "Burgos CF",
    "Burgos",
    "Burgos Club de Fútbol",
    "Cádiz CF",
    "Cadiz",
    "CD Castellón",
    "Castellón",
    "CD Eldense",
    "Eldense",
    "CD Leganés",
    "Leganés",
    "CD Tenerife",
    "Tenerife",
    "CE Sabadell",
    "Sabadell",
    "Celta Fortuna",
    "Córdoba CF",
    "Córdoba",
    "FC Andorra",
    "Andorra",
    "Girona FC",
    "Girona",
    "Granada CF",
    "Granada",
    "Real Sociedad B",
    "Real Sociedad II",
    "RCD Mallorca",
    "Mallorca",
    "Real Oviedo",
    "Oviedo",
    "Real Sporting",
    "Sporting Gijón",
    "Sporting Gijon",
    "Real Valladolid CF",
    "Real Valladolid",
    "Valladolid",
    "SD Eibar",
    "Eibar",
    "UD Almería",
    "Almería",
    "UD Las Palmas",
    "Las Palmas",
  ],
  serie_a: [
    "Arezzo",
    "Ascoli",
    "Avellino",
    "US Avellino 1912",
    "Benevento",
    "Carrarese",
    "Catanzaro",
    "Cesena",
    "Cremonese",
    "Empoli",
    "Hellas Verona",
    "Verona",
    "Juve Stabia",
    "L.R. Vicenza",
    "Vicenza",
    "Mantova",
    "Modena",
    "Padova",
    "Palermo",
    "Pisa",
    "Sampdoria",
    "Südtirol",
    "Sudtirol",
    "Virtus Entella",
    "Entella",
  ],
  bundesliga: [
    "1. FC Heidenheim",
    "1. FC Heidenheim 1846",
    "Heidenheim",
    "1. FC Kaiserslautern",
    "Kaiserslautern",
    "1. FC Magdeburg",
    "Magdeburg",
    "1. FC Nürnberg",
    "Nürnberg",
    "Nurnberg",
    "Arminia Bielefeld",
    "Bielefeld",
    "Dynamo Dresden",
    "SG Dynamo Dresden",
    "Eintracht Braunschweig",
    "Braunschweig",
    "Energie Cottbus",
    "Cottbus",
    "FC St. Pauli",
    "St. Pauli",
    "Hannover 96",
    "Hertha BSC",
    "Hertha",
    "Holstein Kiel",
    "Kiel",
    "Karlsruher SC",
    "Karlsruhe",
    "SpVgg Greuther Fürth",
    "Greuther Fürth",
    "Greuther Furth",
    "SV Darmstadt 98",
    "Darmstadt 98",
    "Darmstadt",
    "VfL Bochum",
    "VfL Bochum 1848",
    "Bochum",
    "VfL Osnabrück",
    "Osnabrück",
    "Osnabruck",
    "VfL Wolfsburg",
    "Wolfsburg",
  ],
  ligue_1: [
    "Annecy",
    "FC Annecy",
    "Boulogne",
    "US Boulogne",
    "US Boulogne Côte-d'Opale",
    "Clermont",
    "Clermont Foot",
    "Clermont Foot 63",
    "Dijon",
    "Dijon FCO",
    "Dunkerque",
    "USL Dunkerque",
    "Grenoble",
    "Grenoble Foot 38",
    "Guingamp",
    "EA Guingamp",
    "Laval",
    "Stade Lavallois",
    "Stade Lavallois MFC",
    "Metz",
    "FC Metz",
    "Montpellier",
    "Montpellier HSC",
    "Nancy",
    "AS Nancy Lorraine",
    "Nantes",
    "FC Nantes",
    "Pau",
    "Pau FC",
    "Red Star",
    "Red Star FC",
    "Reims",
    "Stade de Reims",
    "Rodez",
    "Rodez AF",
    "Saint-Étienne",
    "Saint-Etienne",
    "AS Saint-Étienne",
    "Sochaux",
    "FC Sochaux",
    "FC Sochaux-Montbéliard",
  ],
};

/** 常见俱乐部前后缀；只移除独立 token，避免误伤队名主体。 */
const CLUB_STOPWORDS = new Set([
  "fc", "cf", "sc", "sv", "us", "ss", "ac", "as", "rc", "sd", "cd", "ud", "ca",
  "club", "de", "del", "the", "real", "stade", "olympique", "spvgg",
]);

export function normalizeCupTeamName(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/ß/gi, "ss")
    .replace(/ø/gi, "o")
    .replace(/ł/gi, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && !CLUB_STOPWORDS.has(token))
    .join(" ");
}

const SECOND_DIVISION_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(SECOND_DIVISION_TEAMS).map(([leagueId, names]) => [
    leagueId,
    new Set(names.map((name) => normalizeCupTeamName(name)).filter((key) => key.length > 0)),
  ]),
);

function isSecondDivisionTeam(name: string | null | undefined, cupParentLeagueId: string | null): boolean {
  if (cupParentLeagueId === null) return false;
  const keys = SECOND_DIVISION_KEYS.get(cupParentLeagueId);
  if (keys === undefined) return false;
  return keys.has(normalizeCupTeamName(name));
}

export function resolveTeamCompetitionTier(
  team: (CupTierFilterTeam & Partial<Pick<Team, "team_id">>) | null,
  cupParentLeagueId: string | null,
): number {
  if (team === null) return TIER_MAX;
  const league = findSupportedLeagueById(team.league_id);
  if (league !== undefined && league.is_cup === false) return 1;
  if (
    typeof team.competition_tier === "number"
    && Number.isInteger(team.competition_tier)
    && team.competition_tier >= 1
  ) {
    return team.competition_tier;
  }
  return isSecondDivisionTeam(team.name, cupParentLeagueId) ? 2 : TIER_MAX;
}

function parseMaxTeamTier(raw: string | undefined): number | null | "invalid" {
  if (raw === undefined || raw.trim().length === 0) return FIXED_CONFIG_V1.CUP_MAX_TEAM_TIER;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "0" || normalized === "off" || normalized === "none" || normalized === "null") {
    return null;
  }
  if (!/^\d+$/.test(normalized)) return "invalid";
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : "invalid";
}

function parseMode(raw: string | undefined): CupTierFilterMode | "invalid" | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "either" || normalized === "both") return normalized;
  return "invalid";
}

export function getCupTierFilterConfig(env: Record<string, string | undefined> = process.env): CupTierFilterConfig {
  const rawMax = env.CUP_MAX_TEAM_TIER;
  const rawMode = env.CUP_TIER_FILTER_MODE;
  const hasMaxEnv = rawMax !== undefined && rawMax.trim().length > 0;
  const hasModeEnv = rawMode !== undefined && rawMode.trim().length > 0;
  const parsedMax = parseMaxTeamTier(rawMax);
  let maxTeamTier: number | null;
  if (parsedMax === "invalid") {
    console.warn(`[cup_tier_filter] invalid CUP_MAX_TEAM_TIER=${String(rawMax)}; fallback to ${String(FIXED_CONFIG_V1.CUP_MAX_TEAM_TIER)}`);
    maxTeamTier = FIXED_CONFIG_V1.CUP_MAX_TEAM_TIER;
  } else {
    maxTeamTier = parsedMax;
  }
  const parsedMode = parseMode(rawMode);
  let mode: CupTierFilterMode;
  if (parsedMode === "invalid") {
    console.warn(`[cup_tier_filter] invalid CUP_TIER_FILTER_MODE=${String(rawMode)}; fallback to ${DEFAULT_MODE}`);
    mode = DEFAULT_MODE;
  } else {
    mode = parsedMode ?? FIXED_CONFIG_V1.CUP_TIER_FILTER_MODE;
  }
  // 只有至少一个环境变量被成功解析并生效，才标记来源为 env；
  // 全部非法/未设置时回退默认值，管理台不能误报“来自环境变量”。
  const maxFromEnv = hasMaxEnv && parsedMax !== "invalid";
  const modeFromEnv = hasModeEnv && parsedMode !== undefined && parsedMode !== "invalid";
  const source: CupTierFilterConfig["source"] =
    maxFromEnv || modeFromEnv ? "env" : "default";
  return { max_team_tier: maxTeamTier, mode, source };
}

export function isCupMatchEligibleByTier(
  leagueId: string,
  homeTeam: CupTierFilterTeam | null,
  awayTeam: CupTierFilterTeam | null,
  config: CupTierFilterConfig = getCupTierFilterConfig(),
): boolean {
  if (config.max_team_tier === null || config.max_team_tier <= 0) return true;
  const league = findSupportedLeagueById(leagueId);
  if (league === undefined || league.is_cup === false) return true;
  const homeTier = resolveTeamCompetitionTier(homeTeam, league.parent_league_id);
  const awayTier = resolveTeamCompetitionTier(awayTeam, league.parent_league_id);
  return config.mode === "both"
    ? homeTier <= config.max_team_tier && awayTier <= config.max_team_tier
    : homeTier <= config.max_team_tier || awayTier <= config.max_team_tier;
}
