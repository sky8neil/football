/**
 * 客户端新鲜度推进：按服务端 server_now 校时，使用响应下发的 freshness_thresholds_s。
 * 六态顺序与后端 computeFreshness 保持一致。
 */
const DEFAULT_THRESHOLDS = [90, 180, 300];

function parseMs(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function computeFreshnessClient(input) {
  const thresholds = Array.isArray(input && input.freshness_thresholds_s) && input.freshness_thresholds_s.length === 3
    ? input.freshness_thresholds_s.map(Number)
    : DEFAULT_THRESHOLDS;
  const [t1, t2, t3] = thresholds;
  const serverNow = parseMs(input && input.server_now);
  const nowMs = input && Number.isFinite(input.now_ms) ? input.now_ms : (serverNow !== null ? serverNow : Date.now());
  const observed = parseMs(input && input.last_valid_observed_at);
  const since = parseMs(input && input.freshness_since);
  const base = { freshness_thresholds_s: thresholds, freshness_since: since === null ? null : new Date(since).toISOString() };
  if (!(input && input.in_progress) || (input && input.archived === true)) {
    return Object.assign(base, { freshness: "not_applicable", age_s: null, show_delayed_notice: false, freshness_text: "" });
  }
  if (observed === null) {
    const elapsed = Math.max(0, Math.floor((nowMs - (since !== null ? since : nowMs)) / 1000));
    return Object.assign(base, {
      freshness: "no_observation",
      age_s: null,
      show_delayed_notice: elapsed >= t2,
      freshness_text: elapsed >= t3 ? "暂未获取比分 · 数据更新延迟" : elapsed >= t2 ? "暂未获取比分 · 数据更新延迟" : "暂未获取比分",
    });
  }
  const age = Math.max(0, Math.floor((nowMs - observed) / 1000));
  if (age < t1) return Object.assign(base, { freshness: "fresh", age_s: age, show_delayed_notice: false, freshness_text: "" });
  if (age < t2) return Object.assign(base, { freshness: "stale", age_s: age, show_delayed_notice: false, freshness_text: `最后更新于 ${age} 秒前` });
  if (age < t3) return Object.assign(base, { freshness: "delayed", age_s: age, show_delayed_notice: true, freshness_text: "数据更新延迟" });
  return Object.assign(base, { freshness: "critical", age_s: age, show_delayed_notice: true, freshness_text: "数据更新延迟" });
}

function serverClockOffsetMs(serverNow, receivedAtMs) {
  const server = parseMs(serverNow);
  if (server === null) return 0;
  const received = Number.isFinite(receivedAtMs) ? receivedAtMs : Date.now();
  return server - received;
}

module.exports = { DEFAULT_THRESHOLDS, computeFreshnessClient, serverClockOffsetMs };
