/**
 * 小程序统一转发 / 朋友圈分享配置。
 *
 * 微信规则：
 * - 定义 onShareAppMessage 才会点亮「发送给朋友」；
 * - 同时定义 onShareAppMessage + onShareTimeline 才会点亮「分享到朋友圈」；
 * - onShareTimeline 只支持 title / query / imageUrl，不支持 path。
 *
 * 这里集中维护默认标题、首页兜底路径和各业务页参数构造，避免 13 个页面散落硬编码。
 * 严禁携带 token / openid 或未脱敏的个人私密参数。
 */

const HOME_PATH = "/pages/matches/matches";
const DEFAULT_TITLE = "赛事预言家 · 一起预测五大联赛与欧冠";
const GROUP_SHARED_TITLE = "来一起比预测成绩";
const INVITE_CODE_PATTERN = /^[A-Z0-9]{8}$/;

function asText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function defaultShare() {
  return { title: DEFAULT_TITLE, path: HOME_PATH };
}

function defaultTimeline() {
  return { title: DEFAULT_TITLE, query: "" };
}

function matchesShare(leagueName) {
  const label = asText(leagueName);
  return {
    title: label ? `${label}赛程 · 赛事预言家` : "今日热门比赛 · 赛事预言家",
    path: HOME_PATH,
  };
}

function matchesTimeline(leagueName) {
  return { title: matchesShare(leagueName).title, query: "" };
}

function matchDetailShare(options) {
  const matchId = asText(options && options.matchId);
  const homeName = asText(options && options.homeName);
  const awayName = asText(options && options.awayName);
  if (!matchId || !homeName || !awayName) return defaultShare();
  return {
    title: `${homeName} vs ${awayName} · 来预测比分`,
    path: `/pages/match-detail/match-detail?id=${encodeURIComponent(matchId)}`,
  };
}

function matchDetailTimeline(options) {
  const matchId = asText(options && options.matchId);
  const homeName = asText(options && options.homeName);
  const awayName = asText(options && options.awayName);
  if (!matchId || !homeName || !awayName) return defaultTimeline();
  return {
    title: `${homeName} vs ${awayName} · 来预测比分`,
    query: `id=${encodeURIComponent(matchId)}`,
  };
}

function publicProfileShare(options) {
  const userId = asText(options && options.userId);
  const displayName = asText(options && options.displayName);
  if (!userId || !displayName) return defaultShare();
  return {
    title: `${displayName} 的预测战绩 · 赛事预言家`,
    path: `/pages/public-profile/public-profile?user_id=${encodeURIComponent(userId)}`,
  };
}

function publicProfileTimeline(options) {
  const userId = asText(options && options.userId);
  const displayName = asText(options && options.displayName);
  if (!userId || !displayName) return defaultTimeline();
  return {
    title: `${displayName} 的预测战绩 · 赛事预言家`,
    query: `user_id=${encodeURIComponent(userId)}`,
  };
}

function isValidInviteCode(value) {
  return INVITE_CODE_PATTERN.test(asText(value).toUpperCase());
}

function normalizedInviteCode(value) {
  const code = asText(value).toUpperCase();
  return isValidInviteCode(code) ? code : "";
}

function groupJoinShare(inviteCode) {
  const code = normalizedInviteCode(inviteCode);
  if (!code) {
    return { title: GROUP_SHARED_TITLE, path: HOME_PATH };
  }
  return {
    title: GROUP_SHARED_TITLE,
    path: `/pages/groups/join?code=${encodeURIComponent(code)}`,
  };
}

function groupJoinTimeline(inviteCode) {
  const code = normalizedInviteCode(inviteCode);
  return {
    title: GROUP_SHARED_TITLE,
    query: code ? `code=${encodeURIComponent(code)}` : "",
  };
}

function groupDetailShare(inviteCode) {
  const code = normalizedInviteCode(inviteCode);
  return {
    title: GROUP_SHARED_TITLE,
    path: code ? `/pages/groups/join?code=${encodeURIComponent(code)}` : "/pages/groups/groups",
  };
}

function groupDetailTimeline(groupId) {
  const id = asText(groupId);
  return {
    title: GROUP_SHARED_TITLE,
    query: id ? `group_id=${encodeURIComponent(id)}` : "",
  };
}

module.exports = {
  HOME_PATH,
  DEFAULT_TITLE,
  GROUP_SHARED_TITLE,
  defaultShare,
  defaultTimeline,
  matchesShare,
  matchesTimeline,
  matchDetailShare,
  matchDetailTimeline,
  publicProfileShare,
  publicProfileTimeline,
  groupJoinShare,
  groupJoinTimeline,
  groupDetailShare,
  groupDetailTimeline,
};
