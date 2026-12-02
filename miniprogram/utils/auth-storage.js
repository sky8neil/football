const AUTH_SESSION_STORAGE_KEY = "auth_session";
const AUTH_USER_ID_STORAGE_KEY = "auth_user_id";

function parseExpiresAt(value) {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeAuthSession(value) {
  if (!value || typeof value !== "object") return null;
  const accessToken = typeof value.access_token === "string" ? value.access_token.trim() : "";
  if (!accessToken) return null;
  const expiresMs = parseExpiresAt(value.expires_at);
  if (expiresMs === null) return null;
  return {
    access_token: accessToken,
    expires_at: new Date(expiresMs).toISOString(),
  };
}

function isAuthSessionActive(session, now) {
  const normalized = normalizeAuthSession(session);
  if (!normalized) return false;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) return false;
  return Date.parse(normalized.expires_at) > nowMs;
}

function readAuthSession() {
  try {
    return normalizeAuthSession(wx.getStorageSync(AUTH_SESSION_STORAGE_KEY));
  } catch (_error) {
    return null;
  }
}

function readAuthUserId() {
  try {
    const direct = wx.getStorageSync(AUTH_USER_ID_STORAGE_KEY);
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const rawSession = wx.getStorageSync(AUTH_SESSION_STORAGE_KEY);
    if (rawSession && typeof rawSession === "object" && typeof rawSession.user_id === "string" && rawSession.user_id.trim()) {
      return rawSession.user_id.trim();
    }
    return "";
  } catch (_error) {
    return "";
  }
}

function writeAuthSession(session) {
  const normalized = normalizeAuthSession(session);
  if (!normalized) return false;
  wx.setStorageSync(AUTH_SESSION_STORAGE_KEY, normalized);
  return true;
}

function writeAuthUserId(userId) {
  if (typeof userId !== "string") return false;
  const trimmed = userId.trim();
  if (!trimmed) return false;
  try {
    wx.setStorageSync(AUTH_USER_ID_STORAGE_KEY, trimmed);
    return true;
  } catch (_error) {
    return false;
  }
}

function clearAuthUserId() {
  try {
    wx.removeStorageSync(AUTH_USER_ID_STORAGE_KEY);
  } catch (_error) {
    /* ignore storage cleanup errors */
  }
}

function clearAuthSession() {
  wx.removeStorageSync(AUTH_SESSION_STORAGE_KEY);
  clearAuthUserId();
}

module.exports = {
  AUTH_SESSION_STORAGE_KEY,
  AUTH_USER_ID_STORAGE_KEY,
  normalizeAuthSession,
  isAuthSessionActive,
  readAuthSession,
  readAuthUserId,
  writeAuthSession,
  writeAuthUserId,
  clearAuthUserId,
  clearAuthSession,
};
