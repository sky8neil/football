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
};

function formatRound(value, leagueId) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return "";
    if (leagueId === "champions_league" && CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS[value]) {
      return CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS[value];
    }
    return `第 ${value} 轮`;
  }
  const text = String(value).trim();
  if (!text) return "";
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (leagueId === "champions_league" && CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS[num]) {
      return CHAMPIONS_LEAGUE_KNOCKOUT_ROUNDS[num];
    }
    return `第 ${num} 轮`;
  }
  return text;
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
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日${WEEKDAYS[d.getUTCDay()]} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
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

// extra 是净增，展示时按常规+加时换算成加时后总分。
function formatScoreLine(item) {
  const match = item || {};
  const regularHome = match.regular_home_score;
  const regularAway = match.regular_away_score;
  if (!isFiniteNumber(regularHome) || !isFiniteNumber(regularAway)) return null;

  const extraHome = match.extra_home_score;
  const extraAway = match.extra_away_score;
  const penaltyHome = match.penalty_home_score;
  const penaltyAway = match.penalty_away_score;
  const hasExtra = isFiniteNumber(extraHome) || isFiniteNumber(extraAway);
  const hasPenalty = isFiniteNumber(penaltyHome) || isFiniteNumber(penaltyAway);
  if (!hasExtra && !hasPenalty) return null;

  let line = `90分钟 ${regularHome} : ${regularAway}`;
  if (hasExtra) {
    const extraHomeGoals = isFiniteNumber(extraHome) ? extraHome : 0;
    const extraAwayGoals = isFiniteNumber(extraAway) ? extraAway : 0;
    line += ` · 加时 ${regularHome + extraHomeGoals} : ${regularAway + extraAwayGoals}`;
  }
  if (hasPenalty) {
    const penaltyHomeGoals = isFiniteNumber(penaltyHome) ? penaltyHome : 0;
    const penaltyAwayGoals = isFiniteNumber(penaltyAway) ? penaltyAway : 0;
    line += ` · 点球 ${penaltyHomeGoals} : ${penaltyAwayGoals}`;
  }
  return line;
}

module.exports = {
  formatRound,
  formatKickoff,
  formatShanghaiDate,
  formatLiveLabel,
  formatScoreLine,
};
