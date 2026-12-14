const { request } = require("./api.js");

const ROUND_ID_MAX_LENGTH = 64;
const ROUND_ID_PATTERN = /^(?:[0-9]{1,4}|[A-Za-z][A-Za-z0-9_-]{0,63}|[0-9]+[A-Za-z_-][A-Za-z0-9_-]*)$/;

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function normalizeRoundIdInput(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value).trim();
  return "";
}

function isValidRoundId(value) {
  const text = normalizeRoundIdInput(value);
  return text.length > 0
    && text.length <= ROUND_ID_MAX_LENGTH
    && ROUND_ID_PATTERN.test(text);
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
  const normalizedRoundId = normalizeRoundIdInput(roundId);
  return request({
    method: "GET",
    path: "/v1/share-card/me",
    query: shareCardQuery({ leagueId, seasonId, roundId: normalizedRoundId }),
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
  const normalizedRoundId = normalizeRoundIdInput(roundId);
  return request({
    method: "GET",
    path: "/v1/share-card/" + encodeURIComponent(userId),
    query: shareCardQuery({ leagueId, seasonId, roundId: normalizedRoundId, shareToken }),
    auth: "optional",
  });
}

module.exports = { getMyShareCard, getShareCardForUser };
