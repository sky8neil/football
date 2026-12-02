const { findTeam } = require("./team-registry.js");
const { getTeamLogo, PLACEHOLDER } = require("./logo-registry.js");

const MISSING_NAME = "球队资料待补全";
const DEFAULT_PLACEHOLDER = typeof PLACEHOLDER === "string" && PLACEHOLDER
  ? PLACEHOLDER
  : "../../assets/logos/placeholders/team-placeholder.png";

function cleanName(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== MISSING_NAME ? trimmed : "";
}

function isLocalLogoHit(logo) {
  if (typeof logo !== "string") return false;
  const trimmed = logo.trim();
  if (!trimmed) return false;
  if (trimmed === DEFAULT_PLACEHOLDER || trimmed === "placeholder.png") return false;
  if (trimmed.endsWith("/team-placeholder.png")) return false;
  return true;
}

function sanitizeLogoUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https:\/\/[^/\s]+/.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  return null;
}

const CLUB_PREFIX_OR_SUFFIX_TOKENS = new Set(["fc", "afc", "cf", "sc"]);

function extractTeamMonogram(nameZh, missing) {
  if (missing) return "?";
  const text = cleanName(nameZh);
  if (!text) return "?";

  const cjkChars = text.match(/[\u4e00-\u9fff]/g);
  if (cjkChars && cjkChars.length > 0) {
    return cjkChars.slice(0, 2).join("");
  }

  const asciiLike = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const rawTokens = asciiLike.match(/[A-Za-z0-9]+/g) || [];
  if (rawTokens.length === 0) {
    return Array.from(text)[0] || "?";
  }
  const withoutClubCode = rawTokens.filter((token) => !CLUB_PREFIX_OR_SUFFIX_TOKENS.has(token.toLowerCase()));
  const meaningful = withoutClubCode.length > 0 ? withoutClubCode : rawTokens;
  const alphaTokens = meaningful.filter((token) => /[A-Za-z]/.test(token));
  const tokens = alphaTokens.length > 0 ? alphaTokens : meaningful;
  if (tokens.length >= 2) {
    return (tokens[0][0] + tokens[1][0]).toUpperCase();
  }
  return tokens[0].slice(0, 2).toUpperCase();
}

function presentTeam(team, leagueId) {
  const teamId = team && team.team_id;
  const serverNameZh = cleanName(team && team.name_zh);
  const found = findTeam(teamId);
  const registryNameZh = cleanName(found && found.name_zh);
  const serverName = cleanName(team && team.name);
  const hasServerName = serverName.length > 0;
  const nameZh = serverNameZh || registryNameZh || (hasServerName ? serverName : MISSING_NAME);
  const missing = serverNameZh.length === 0 && registryNameZh.length === 0 && !hasServerName;
  const logoTeam = (hasServerName || !found)
    ? team
    : Object.assign({}, team, { name: found.source_name });
  const localLogo = getTeamLogo(leagueId, logoTeam);
  const serverLogo = sanitizeLogoUrl(team && team.logo_url);
  const logo = isLocalLogoHit(localLogo)
    ? localLogo
    : (serverLogo || localLogo || DEFAULT_PLACEHOLDER);
  const isPlaceholderLogo = !isLocalLogoHit(logo);
  const monogram = extractTeamMonogram(nameZh, missing);
  return { teamId, nameZh, logo, isPlaceholderLogo, monogram, missing };
}

module.exports = { presentTeam, sanitizeLogoUrl, extractTeamMonogram };
