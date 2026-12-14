const { request } = require("./api.js");
const {
  normalizeRoundIdInput,
  isValidRoundId,
} = require("../utils/round-id.js");

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function validationError(message) {
  return Promise.resolve({
    statusCode: 422,
    code: "VALIDATION_ERROR",
    message,
  });
}

function shareCardQuery({ leagueId, seasonId, roundId, shareToken }) {
  const query = {
    league_id: leagueId,
    season_id: seasonId,
    round_id: String(roundId),
  };
  if (typeof shareToken === "string" && shareToken.trim().length > 0) {
    query.share_token = shareToken.trim();
  }
  return query;
}

function getMyShareCard({ leagueId, seasonId, roundId } = {}) {
  if (!isNonEmptyString(leagueId)) {
    return validationError("缺少 leagueId");
  }
  if (!isNonEmptyString(seasonId)) {
    return validationError("缺少 seasonId");
  }
  if (!isValidRoundId(roundId)) {
    return validationError("roundId 格式非法");
  }
  return request({
    method: "GET",
    path: "/v1/share-card/me",
    query: shareCardQuery({
      leagueId,
      seasonId,
      roundId: normalizeRoundIdInput(roundId),
    }),
    // 本人卡由页面在身份守卫通过后写入身份，服务层不得自动记录。
    recordSelfIdentity: false,
  });
}

function getShareCardForUser(userId, { leagueId, seasonId, roundId, shareToken } = {}) {
  if (!isNonEmptyString(userId)) {
    return validationError("缺少 userId");
  }
  if (!isNonEmptyString(leagueId)) {
    return validationError("缺少 leagueId");
  }
  if (!isNonEmptyString(seasonId)) {
    return validationError("缺少 seasonId");
  }
  if (!isValidRoundId(roundId)) {
    return validationError("roundId 格式非法");
  }
  return request({
    method: "GET",
    path: "/v1/share-card/" + encodeURIComponent(userId),
    query: shareCardQuery({
      leagueId,
      seasonId,
      roundId: normalizeRoundIdInput(roundId),
      shareToken,
    }),
    auth: "optional",
  });
}

module.exports = { getMyShareCard, getShareCardForUser };
