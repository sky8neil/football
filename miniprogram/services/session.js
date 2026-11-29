const { request } = require("./api.js");
const { ensureAuth } = require("./auth.js");

function initSession(nickname) {
  return ensureAuth().then((authResult) => {
    if (authResult.statusCode !== 200) return authResult;
    return request({
      method: "POST",
      path: "/v1/session/init",
      data: { nickname },
    }).then((initResult) => {
      if (!initResult || initResult.statusCode !== 200) return initResult;
      const returnedNickname = initResult.data && typeof initResult.data.nickname === "string"
        ? initResult.data.nickname.trim()
        : "";
      const desiredNickname = typeof nickname === "string" ? nickname.trim() : "";
      if (!desiredNickname || returnedNickname === desiredNickname) return initResult;
      // 已存在用户（200）若在登录页提交了新昵称（例如改用微信昵称），同步更新资料。
      return request({
        method: "POST",
        path: "/v1/profile/me",
        data: { nickname: desiredNickname },
      }).then((updateResult) => {
        if (updateResult && updateResult.statusCode === 200) {
          const updatedNickname = (
            updateResult.data
            && typeof updateResult.data.nickname === "string"
            && updateResult.data.nickname.trim()
          ) || desiredNickname;
          return {
            ...initResult,
            data: { ...(initResult.data || {}), nickname: updatedNickname },
          };
        }
        return initResult;
      }).catch(() => initResult);
    });
  });
}

module.exports = {
  initSession,
};
