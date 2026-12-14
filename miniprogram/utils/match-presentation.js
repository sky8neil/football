const LEAGUE_NAMES = {
  premier_league: "英超",
  la_liga: "西甲",
  serie_a: "意甲",
  bundesliga: "德甲",
  ligue_1: "法甲",
  chinese_super_league: "中超",
  champions_league: "欧冠",
  fa_cup: "足总杯",
  efl_cup: "联赛杯",
  copa_del_rey: "国王杯",
  coppa_italia: "意大利杯",
  dfb_pokal: "德国杯",
  coupe_de_france: "法国杯",
};

const ENGLISH_ORDINAL_WORDS = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

const CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS = {
  9: "附加赛 首回合",
  10: "附加赛 次回合",
  11: "1/8 决赛 首回合",
  12: "1/8 决赛 次回合",
  13: "1/4 决赛 首回合",
  14: "1/4 决赛 次回合",
  15: "半决赛 首回合",
  16: "半决赛 次回合",
  17: "决赛",
  636: "附加赛",
};

const STAGE_LABELS = {
  group: "小组赛",
  playoff: "附加赛",
  round_of_16: "1/8 决赛",
  quarter_final: "1/4 决赛",
  semi_final: "半决赛",
  final: "决赛",
};

function formatNumericRound(num, leagueId) {
  if (leagueId === "champions_league" && CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS[num]) {
    return CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS[num];
  }
  return `第 ${num} 轮`;
}

function formatLeagueName(leagueId, competitionName, fallback) {
  const explicit = typeof competitionName === "string" ? competitionName.trim() : "";
  if (explicit) return explicit;
  const id = typeof leagueId === "string" ? leagueId.trim() : "";
  if (id && LEAGUE_NAMES[id]) return LEAGUE_NAMES[id];
  if (fallback !== undefined) return fallback;
  return id || "";
}

function mapEnglishRoundLabel(raw) {
  if (typeof raw !== "string") return "";
  const normalized = raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!normalized) return "";
  if (/\bpreliminary\b/.test(normalized)) {
    return "预赛";
  }
  if (/\bqualifying\b/.test(normalized)) {
    return "资格赛";
  }
  if (/\b(?:third|3rd)\s+place\b/.test(normalized)) {
    return "三四名决赛";
  }
  if (/\bplay\s*offs?\b/.test(normalized)) {
    return "附加赛";
  }
  if (normalized.includes("semi") || /(?:^|\s)1[\/\s]2(?:\s|$)/.test(normalized)) {
    return "半决赛";
  }
  if (normalized.includes("quarter") || /(?:^|\s)1[\/\s]4(?:\s|$)/.test(normalized)) {
    return "1/4 决赛";
  }
  if (
    /\bround (?:of )?16\b/.test(normalized) ||
    normalized.includes("last 16") ||
    normalized.includes("eighth final") ||
    /(?:^|\s)1[\/\s]8(?:\s|$)/.test(normalized)
  ) {
    return "1/8 决赛";
  }
  if (normalized.includes("group")) {
    return "小组赛";
  }
  const earlyFraction = normalized.match(/(?:^|\s)1[\/\s](16|32|64|128)(?:\s|$)/);
  if (earlyFraction) {
    return `1/${earlyFraction[1]} 决赛`;
  }
  if (/\b(?:round of|last)\s*32\b/.test(normalized)) return "1/16 决赛";
  if (/\b(?:round of|last)\s*64\b/.test(normalized)) return "1/32 决赛";
  if (/\b(?:round of|last)\s*128\b/.test(normalized)) return "1/64 决赛";

  const ordinalNum = normalized.match(/^(\d+)(?:st|nd|rd|th)\s+round$/);
  if (ordinalNum) return `第 ${Number(ordinalNum[1])} 轮`;
  const roundAfter = normalized.match(/^(?:round|regular season)\s+(\d+)$/);
  if (roundAfter) return `第 ${Number(roundAfter[1])} 轮`;
  const wordRound = normalized.match(/^([a-z]+)\s+round$/);
  if (wordRound && ENGLISH_ORDINAL_WORDS[wordRound[1]]) {
    return `第 ${ENGLISH_ORDINAL_WORDS[wordRound[1]]} 轮`;
  }

  if (
    /\bfinals?\b/.test(normalized) &&
    !/(?:(?:^|\s)1[\/\s](?:16|32|64|128)(?:\s|$)|round of (?:32|64|128)|play ?off|preliminary|qualifying|third|3rd|consolation)/.test(normalized)
  ) {
    return "决赛";
  }
  return "";
}

/** 识别规范化后的 "matchday 17" / "matchday-17" / "matchday_01" 等写法。 */
function parseMatchdayNumber(raw) {
  if (typeof raw !== "string") return null;
  const match = /^matchday[\s_-]*(\d+)$/i.exec(raw.trim());
  if (match === null) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function formatRound(value, leagueId, stage, roundName) {
  const stageKey = typeof stage === "string" ? stage.trim() : "";
  if (stageKey && STAGE_LABELS[stageKey]) {
    return STAGE_LABELS[stageKey];
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return "";
    return formatNumericRound(value, leagueId);
  }
  const text = value === null || value === undefined ? "" : String(value).trim();
  const roundNameText = typeof roundName === "string" ? roundName.trim() : "";
  const matchday = parseMatchdayNumber(roundNameText) ?? parseMatchdayNumber(text);
  if (matchday !== null) {
    return formatNumericRound(matchday, leagueId);
  }
  if (/^\d+$/.test(text)) {
    return formatNumericRound(Number(text), leagueId);
  }
  return mapEnglishRoundLabel(roundNameText) || mapEnglishRoundLabel(text) || roundNameText || text;
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function pad2(value) {
  return String(value).padStart(2, "0");
}

function formatKickoff(value) {
  const time = Date.parse(value || "");
  if (!Number.isFinite(time)) return "";
  const d = new Date(time + SHANGHAI_OFFSET_MS);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${WEEKDAYS[d.getUTCDay()]} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatShanghaiDate(value) {
  const time = Date.parse(value || "");
  if (!Number.isFinite(time)) return "";
  const d = new Date(time + SHANGHAI_OFFSET_MS);
  return `${d.getUTCFullYear()}/${pad2(d.getUTCMonth() + 1)}/${pad2(d.getUTCDate())}`;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function formatMinutePhase(label, minute) {
  return isFiniteNumber(minute) ? `${label} ${minute}'` : label;
}

function formatStoppagePhase(label, baseMinute, stoppage) {
  if (!isFiniteNumber(stoppage)) return `${label} ${baseMinute}'`;
  return `${label} ${baseMinute}'+${stoppage}`;
}

function formatLiveLabel(item) {
  const phase = item && item.live_phase;
  switch (phase) {
    case "pre_match":
      return "未开赛";
    case "first_half":
      return formatMinutePhase("上半场", item.display_minute);
    case "first_half_stoppage":
      return formatStoppagePhase("上半场", 45, item.stoppage_time);
    case "halftime":
      return "中场休息";
    case "second_half":
      return formatMinutePhase("下半场", item.display_minute);
    case "second_half_stoppage":
      return formatStoppagePhase("下半场", 90, item.stoppage_time);
    case "et_first_half":
      return formatMinutePhase("加时上", item.display_minute);
    case "et_first_half_stoppage":
      return formatStoppagePhase("加时上", 105, item.stoppage_time);
    case "et_halftime":
      return "加时中场";
    case "et_second_half":
      return formatMinutePhase("加时下", item.display_minute);
    case "et_second_half_stoppage":
      return formatStoppagePhase("加时下", 120, item.stoppage_time);
    case "penalties":
      return "点球大战";
    case "ft":
      return "完场";
    case "aet":
      return "加时完场";
    case "pen_ft":
      return "点球完场";
    default:
      return null;
  }
}

// 直播优先展示实时比分；没有实时比分时回落到正式比分。
function pickDisplayScore(item) {
  const match = item || {};
  if (
    match.match_status === "live" &&
    isFiniteNumber(match.live_home_score) &&
    isFiniteNumber(match.live_away_score)
  ) {
    return { home: match.live_home_score, away: match.live_away_score };
  }
  if (isFiniteNumber(match.regular_home_score) && isFiniteNumber(match.regular_away_score)) {
    return { home: match.regular_home_score, away: match.regular_away_score };
  }
  return null;
}

// extra 是净增：常规比分已落库时换算为加时后总分；直播进行中 regular_* 为空时仅展示净增与点球实时比分。
function formatScoreLine(item) {
  const match = item || {};
  const regularHome = match.regular_home_score;
  const regularAway = match.regular_away_score;
  const extraHome = match.extra_home_score;
  const extraAway = match.extra_away_score;
  const penaltyHome = match.penalty_home_score;
  const penaltyAway = match.penalty_away_score;
  const hasRegular = isFiniteNumber(regularHome) && isFiniteNumber(regularAway);
  const hasExtra = isFiniteNumber(extraHome) || isFiniteNumber(extraAway);
  const hasPenalty = isFiniteNumber(penaltyHome) || isFiniteNumber(penaltyAway);
  if (!hasExtra && !hasPenalty) return null;

  const extraHomeGoals = isFiniteNumber(extraHome) ? extraHome : 0;
  const extraAwayGoals = isFiniteNumber(extraAway) ? extraAway : 0;
  const penaltyHomeGoals = isFiniteNumber(penaltyHome) ? penaltyHome : 0;
  const penaltyAwayGoals = isFiniteNumber(penaltyAway) ? penaltyAway : 0;

  const segments = [];
  if (hasRegular) {
    segments.push(`90分钟 ${regularHome} : ${regularAway}`);
    if (hasExtra) {
      segments.push(`加时 ${regularHome + extraHomeGoals} : ${regularAway + extraAwayGoals}`);
    }
  } else if (hasExtra) {
    segments.push(`加时 +${extraHomeGoals} : +${extraAwayGoals}`);
  }
  if (hasPenalty) {
    segments.push(`点球 ${penaltyHomeGoals} : ${penaltyAwayGoals}`);
  }
  return segments.join(" · ");
}

module.exports = {
  LEAGUE_NAMES,
  formatLeagueName,
  formatRound,
  formatKickoff,
  formatShanghaiDate,
  formatLiveLabel,
  formatScoreLine,
  pickDisplayScore,
};
