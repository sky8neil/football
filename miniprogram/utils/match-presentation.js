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

module.exports = { formatRound, formatKickoff, formatShanghaiDate };
