const config = require("../config.js");
const { request, setAccessTokenProvider, setAuthPreparer } = require("./api.js");
const {
  readAuthSession,
  readAuthUserId,
  writeAuthSession,
  clearAuthSession,
  isAuthSessionActive,
} = require("../utils/auth-storage.js");
const {
  clearPredictionsDirtyForUser,
  resetSessionPredictionsDirty,
} = require("../utils/predictions-dirty.js");

const AUTH_LOGIN_PATH = "/v1/auth/wechat";

let accessToken;
let inflight;
let loginGeneration = 0;
const authRestoredListeners = new Set();

setAccessTokenProvider(() => accessToken);
setAuthPreparer(() => restoreAuth());

function onAuthRestored(listener) {
  if (typeof listener !== "function") return () => {};
  authRestoredListeners.add(listener);
  return () => {
    authRestoredListeners.delete(listener);
  };
}

function notifyAuthRestored(result) {
  for (const listener of [...authRestoredListeners]) {
    try {
      listener(result);
    } catch (_error) {
      /* 单个订阅者异常不影响其他订阅者及登录主流程 */
    }
  }
}

function isHttpTransport() {
  return (config.transport || "http") === "http";
}

function skippedResult() {
  return { data: undefined, request_id: undefined, statusCode: 200, code: undefined, message: undefined, details: undefined };
}

function unauthorizedResult() {
  return { data: undefined, request_id: undefined, statusCode: 401, code: "UNAUTHORIZED", message: "需要重新登录", details: undefined };
}

function applySession(session, now) {
  if (!isAuthSessionActive(session, now)) {
    accessToken = undefined;
    return false;
  }
  accessToken = session.access_token;
  return true;
}

function clearAuth() {
  accessToken = undefined;
  inflight = undefined;
  loginGeneration += 1;
  // 账号信息即将丢失：先按归属清理“我的预测”待刷新标记，并清掉本会话内存标记。
  clearPredictionsDirtyForUser(readAuthUserId());
  resetSessionPredictionsDirty();
  clearAuthSession();
}

function getLoginGeneration() {
  return loginGeneration;
}

function recoverSession(staleToken) {
  if (!isHttpTransport()) return Promise.resolve(skippedResult());
  const rejected = typeof staleToken === "string" ? staleToken.trim() : "";
  const now = new Date();
  const cached = readAuthSession();
  if (rejected && cached && cached.access_token !== rejected && applySession(cached, now)) {
    return Promise.resolve(cachedAuthResult(cached));
  }
  if (rejected && accessToken && accessToken !== rejected) {
    return Promise.resolve({
      data: { access_token: accessToken },
      request_id: undefined,
      statusCode: 200,
      code: undefined,
      message: undefined,
      details: undefined,
    });
  }
  if (inflight) return inflight;
  if (!cached) {
    accessToken = undefined;
    return Promise.resolve(unauthorizedResult());
  }
  accessToken = undefined;
  if (!rejected || cached.access_token === rejected) {
    clearAuthSession();
  }
  return startLogin();
}

function wxLoginCode() {
  return new Promise((resolve) => {
    if (!wx.login || typeof wx.login !== "function") {
      resolve("");
      return;
    }
    wx.login({
      success(res) {
        const code = res && typeof res.code === "string" ? res.code.trim() : "";
        resolve(code);
      },
      fail() {
        resolve("");
      },
    });
  });
}

function persistLoginResult(result, generation) {
  if (generation !== loginGeneration) return unauthorizedResult();
  const payload = result && result.data && typeof result.data === "object" ? result.data : {};
  const session = {
    access_token: payload.access_token,
    expires_at: payload.expires_at,
  };
  if (result && result.statusCode === 200 && writeAuthSession(session) && applySession(session, new Date())) {
    return result;
  }
  accessToken = undefined;
  if (result && result.statusCode === 200) {
    clearAuthSession();
    return unauthorizedResult();
  }
  return result || unauthorizedResult();
}

function login() {
  const generation = loginGeneration;
  return wxLoginCode().then((code) => {
    if (generation !== loginGeneration) return unauthorizedResult();
    if (!code) return unauthorizedResult();
    return request({
      method: "POST",
      path: AUTH_LOGIN_PATH,
      data: { code },
    }).then((result) => persistLoginResult(result, generation));
  });
}

function startLogin() {
  if (inflight) return inflight;
  const current = login().then(
    (result) => {
      if (inflight === current) inflight = undefined;
      return result;
    },
    (error) => {
      if (inflight === current) inflight = undefined;
      throw error;
    },
  );
  inflight = current;
  return current;
}

function cachedAuthResult(cached) {
  return {
    data: cached,
    request_id: undefined,
    statusCode: 200,
    code: undefined,
    message: undefined,
    details: undefined,
  };
}

function ensureAuth() {
  if (!isHttpTransport()) return Promise.resolve(skippedResult());
  if (inflight) return inflight;
  const now = new Date();
  const cached = readAuthSession();
  if (applySession(cached, now)) return Promise.resolve(cachedAuthResult(cached));
  accessToken = undefined;
  if (cached) clearAuthSession();
  return startLogin();
}

function restoreAuth() {
  if (!isHttpTransport()) return Promise.resolve(skippedResult());
  if (inflight) return inflight;
  const now = new Date();
  const cached = readAuthSession();
  if (applySession(cached, now)) return Promise.resolve(cachedAuthResult(cached));
  accessToken = undefined;
  if (!cached) return Promise.resolve(skippedResult());
  clearAuthSession();
  const generation = loginGeneration;
  const promise = startLogin();
  promise.then((result) => {
    if (
      generation === loginGeneration
      && result
      && result.statusCode === 200
      && isAuthSessionActive(readAuthSession(), new Date())
    ) {
      notifyAuthRestored(result);
    }
  }).catch(() => {});
  return promise;
}

module.exports = {
  ensureAuth,
  restoreAuth,
  clearAuth,
  recoverSession,
  getLoginGeneration,
  onAuthRestored,
};
