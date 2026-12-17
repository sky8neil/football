import { createAdminApiClient } from "./api.js";
import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  LEAGUES,
  PROVIDERS,
  createCursorPager,
  describeAnomalyType,
  formatApiError,
  formatIsoDate,
  formatJsonCompact,
  generateCommandId,
  isValidUuid,
  readStoredToken,
  validateLogoUrl,
  validateReason,
  writeStoredToken,
} from "./state.js";

const anomalyPager = createCursorPager();
const auditPager = createCursorPager();
let currentTab = "anomalies";
let cachedTeams = [];
let cachedTeamCandidates = [];
let anomaliesRequestSerial = 0;
let teamsRequestSerial = 0;
let teamCandidatesRequestSerial = 0;
let seasonsRequestSerial = 0;
let reviewsRequestSerial = 0;
let auditRequestSerial = 0;
let matchLoadSerial = 0;
let opsPollTimer = null;
let opsCommandPollGeneration = 0;
let opsRequestSerial = 0;
let opsLastStatus = null;
const opsHistoryCursors = [null];
let opsHistoryNextCursor = null;
let opsHistoryKind = "command";
let opsHistoryRequestSerial = 0;
let opsHistoryBusy = false;
let opsHistoryUserPaged = false;
let adminSessionGeneration = 0;
const BATCH_ANOMALY_MAX = 25;
let batchAnomalyItems = [];
let batchAnomalyPrechecked = false;
let batchAnomalyRunning = false;
let loadedMatchId = null;
let originalSeasonChampionName = "";
let originalSeasonChampionSource = null;

const REVIEW_KIND_TEXT = {
  second_confirm_mismatch: "5 分钟交叉校验不一致",
  one_hour_recheck_changed: "结算 1 小时后比分变动",
};

const PHASE_STATE_TEXT = {
  open: "进行中",
  playoff_pending: "附加赛待定",
  completed: "已收官",
};

const CHAMPION_STATUS_TEXT = {
  none: "未设置",
  polling: "轮询中",
  confirmed: "已自动确认",
  needs_review: "待人工复核",
};

function formatScorePair(score) {
  if (!score || score.home == null || score.away == null) return "—";
  return `${score.home} : ${score.away}`;
}

function formatReviewCreatedAt(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", {
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatChampionStatus(item) {
  if (item.champion_status === "confirmed") {
    if (item.champion_source === "manual") return "已人工确认";
    if (item.champion_source === "wikidata") return "已自动确认 · Wikidata";
    return "已确认";
  }
  const base = CHAMPION_STATUS_TEXT[item.champion_status] ?? item.champion_status ?? "—";
  if (item.champion_source === "wikidata") return `${base} · Wikidata`;
  if (item.champion_source === "manual") return `${base} · 人工`;
  return base;
}

function makeSubCell(primaryText, subText, primaryClass = "") {
  const td = document.createElement("td");
  const main = document.createElement("div");
  if (primaryClass) main.className = primaryClass;
  main.textContent = primaryText;
  td.appendChild(main);
  if (subText) {
    const sub = document.createElement("div");
    sub.className = "cell-sub";
    sub.textContent = subText;
    td.appendChild(sub);
  }
  return td;
}

function formatReviewScoreInfo(score, timeKey, includeStatus) {
  const main = formatScorePair(score);
  const parts = [];
  if (score?.provider) parts.push(score.provider);
  if (includeStatus && score?.status) parts.push(`状态:${score.status}`);
  if (score?.[timeKey]) parts.push(formatReviewCreatedAt(score[timeKey]));
  return { main, sub: parts.join(" · ") };
}

function formatReviewMatchLabel(item) {
  const shortId = String(item.match_id ?? "").slice(0, 8);
  const home = item.match_summary?.home_team_name;
  const away = item.match_summary?.away_team_name;
  if (home && away) {
    return { main: `${home} vs ${away}`, sub: shortId };
  }
  return { main: shortId || "—", sub: "" };
}

function openReviewDetail(item) {
  el("review-detail-title").textContent = `复查详情与原始报文 ${String(item.review_id ?? "").slice(0, 8)}`;
  const matchLabel = formatReviewMatchLabel(item);
  const frozenInfo = formatReviewScoreInfo(item.frozen_score, "frozen_at", false);
  const observedInfo = formatReviewScoreInfo(item.observed_score, "observed_at", true);
  const lines = [
    `对阵: ${matchLabel.main}${item.match_id ? ` (match_id=${item.match_id})` : ""}`,
    `赛事: ${item.league_id ?? "—"} ${item.season_id ?? ""}`.trim(),
    `类型: ${REVIEW_KIND_TEXT[item.kind] ?? item.kind ?? "—"}`,
    `冻结比分: ${frozenInfo.main}${frozenInfo.sub ? ` (${frozenInfo.sub})` : ""}`,
    `复查比分: ${observedInfo.main}${observedInfo.sub ? ` (${observedInfo.sub})` : ""}`,
  ];
  if (item.status === "resolved") {
    lines.push(`关闭说明: ${item.resolution ?? "—"} (${formatReviewCreatedAt(item.resolved_at)})`);
  }
  el("review-detail-meta").textContent = lines.join(" | ");
  el("review-detail-json").textContent =
    item.raw_payloads !== undefined ? JSON.stringify(item.raw_payloads, null, 2) : "暂无原始报文数据";
  setVisible(el("review-detail-card"), true);
}

function invalidateLoadedMatch() {
  matchLoadSerial += 1;
  loadedMatchId = null;
}

function resetMatchPreview() {
  const preview = el("rc-match-preview");
  preview.textContent = "";
  setVisible(preview, false);
}

function parseNonNegativeInteger(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

const el = (id) => document.getElementById(id);

function showToast(message, kind = "ok") {
  const box = el("global-toast");
  box.textContent = message;
  box.className = `toast ${kind}`;
}

function hideToast() {
  el("global-toast").className = "toast hidden";
}

function setVisible(element, visible) {
  element.classList.toggle("hidden", !visible);
}

/** 作废所有在途的列表/运维请求与命令回调，避免退出、切页或重新登录后旧响应回填。 */
function invalidateAdminSession({ resetPaging = false } = {}) {
  adminSessionGeneration += 1;
  anomaliesRequestSerial += 1;
  teamsRequestSerial += 1;
  teamCandidatesRequestSerial += 1;
  seasonsRequestSerial += 1;
  reviewsRequestSerial += 1;
  auditRequestSerial += 1;
  matchLoadSerial += 1;
  matchesRequestSerial += 1;
  opsRequestSerial += 1;
  opsHistoryRequestSerial += 1;
  opsCommandPollGeneration += 1;
  cupTierFilterSerial += 1;
  opsHistoryBusy = false;
  if (resetPaging) resetAdminPaging();
}

/** 分页与历史状态回到首屏，按钮同步禁用。 */
function resetAdminPaging() {
  anomalyPager.reset();
  auditPager.reset();
  opsHistoryCursors.length = 0;
  opsHistoryCursors.push(null);
  opsHistoryNextCursor = null;
  opsHistoryKind = "command";
  opsHistoryUserPaged = false;
  const kindSelect = el("ops-history-kind");
  if (kindSelect) kindSelect.value = "command";
  for (const id of ["anomaly-prev-btn", "anomaly-next-btn", "audit-prev-btn", "audit-next-btn", "ops-history-prev-btn", "ops-history-next-btn"]) {
    const btn = el(id);
    if (btn) btn.disabled = true;
  }
}

function showLoginView(message) {
  stopOpsPolling();
  invalidateAdminSession({ resetPaging: true });
  opsLastStatus = null;
  setVisible(el("login-view"), true);
  setVisible(el("dashboard-view"), false);
  setVisible(el("session-bar"), false);
  if (message) {
    el("login-error").textContent = message;
    setVisible(el("login-error"), true);
  } else {
    setVisible(el("login-error"), false);
  }
}

function showDashboardView(admin) {
  setVisible(el("login-view"), false);
  setVisible(el("dashboard-view"), true);
  setVisible(el("session-bar"), true);
  setVisible(el("login-error"), false);
  el("session-admin-info").textContent = `管理员 ${admin.admin_id} (${admin.role}/${admin.status})`;
  void loadCupTierFilter();
}

let cupTierFilterSerial = 0;

const CUP_TIER_MODE_LABELS = { either: "至少一方达标", both: "双方均达标" };

function renderCupTierFilterBanner(data) {
  const banner = el("cup-tier-filter-banner");
  const enabled = data?.enabled === true && typeof data?.max_team_tier === "number";
  const sourceLabel = data?.source === "env" ? "环境变量" : "默认配置";
  if (enabled) {
    const modeLabel = CUP_TIER_MODE_LABELS[data?.mode] ?? String(data?.mode ?? "未知");
    banner.textContent = `杯赛级别过滤：已开启（保留 ≤ ${data.max_team_tier} 级 · ${modeLabel} · 来源：${sourceLabel}；仅只读展示，调整请修改环境变量 CUP_MAX_TEAM_TIER / CUP_TIER_FILTER_MODE）`;
    banner.className = "cup-tier-banner cup-tier-on";
  } else {
    banner.textContent = `杯赛级别过滤：已关闭（全级别生效 · 来源：${sourceLabel}；仅只读展示，调整请修改环境变量 CUP_MAX_TEAM_TIER）`;
    banner.className = "cup-tier-banner cup-tier-off";
  }
  setVisible(banner, true);
}

/** 只读状态条加载失败时静默隐藏，绝不阻塞其他管理模块。 */
async function loadCupTierFilter() {
  const serial = ++cupTierFilterSerial;
  try {
    const data = await api.getCupTierFilter();
    if (serial !== cupTierFilterSerial) return;
    renderCupTierFilterBanner(data);
  } catch {
    if (serial !== cupTierFilterSerial) return;
    const banner = el("cup-tier-filter-banner");
    banner.textContent = "";
    setVisible(banner, false);
  }
}

const api = createAdminApiClient({
  getToken: () => readStoredToken(window.sessionStorage),
  setToken: (token) => writeStoredToken(window.sessionStorage, token),
  onUnauthorized: (err) => {
    showLoginView(formatApiError(err));
  },
});

function populateStaticSelects() {
  for (const selectId of ["teams-league-filter", "team-candidates-league-filter", "seasons-league-filter", "matches-league-filter"]) {
    const leagueSelect = el(selectId);
    for (const league of LEAGUES) {
      const opt = document.createElement("option");
      opt.value = league.id;
      opt.textContent = league.label;
      leagueSelect.appendChild(opt);
    }
  }

  const providerSelect = el("team-map-provider");
  for (const provider of PROVIDERS) {
    const opt = document.createElement("option");
    opt.value = provider;
    opt.textContent = provider;
    providerSelect.appendChild(opt);
  }

  const actionSelect = el("audit-action-filter");
  for (const action of AUDIT_ACTIONS) {
    const opt = document.createElement("option");
    opt.value = action;
    opt.textContent = action;
    actionSelect.appendChild(opt);
  }

  const targetTypeSelect = el("audit-target-type-filter");
  for (const targetType of AUDIT_TARGET_TYPES) {
    const opt = document.createElement("option");
    opt.value = targetType;
    opt.textContent = targetType;
    targetTypeSelect.appendChild(opt);
  }
}

function switchTab(tab) {
  const changed = currentTab !== tab;
  currentTab = tab;
  if (changed) invalidateAdminSession({ resetPaging: true });
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    setVisible(panel, panel.id === `tab-${tab}`);
  });
  if (tab === "anomalies") void loadAnomalies();
  if (tab === "reviews") void loadResultReviews();
  if (tab === "matches") void loadMatches();
  if (tab === "teams") void Promise.all([loadTeams(), loadTeamMappingCandidates()]);
  if (tab === "seasons") void loadLeagueSeasons();
  if (tab === "audit") void loadAuditLogs();
  if (tab === "ops") {
    startOpsPolling();
    void loadOpsStatus();
  } else {
    stopOpsPolling();
  }
}

function makeCell(text, className) {
  const td = document.createElement("td");
  if (className) td.className = className;
  td.textContent = text;
  return td;
}

function makeBadge(text, className) {
  const span = document.createElement("span");
  span.className = `badge ${className}`;
  span.textContent = text;
  return span;
}

async function loadAnomalies(transition = null) {
  const requestSerial = ++anomaliesRequestSerial;
  try {
    const cursor = transition ? transition.currentCursor : anomalyPager.currentCursor;
    const data = await api.listAnomalies({
      status: el("anomaly-status-filter").value,
      blocking: el("anomaly-blocking-filter").value,
      limit: el("anomaly-limit-filter").value,
      cursor,
    });
    if (requestSerial !== anomaliesRequestSerial) return;
    anomalyPager.commit(transition, data.page);
    el("anomaly-prev-btn").disabled = !anomalyPager.canGoBack();
    el("anomaly-next-btn").disabled = !anomalyPager.hasMore;

    const tbody = el("anomalies-tbody");
    tbody.textContent = "";

    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length === 0) {
      const tr = document.createElement("tr");
      const td = makeCell("暂无符合条件的异常记录");
      td.colSpan = 7;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const item of items) {
      const tr = document.createElement("tr");
      const desc = describeAnomalyType(item.type);

      const statusTd = document.createElement("td");
      statusTd.appendChild(
        makeBadge(
          item.status === "open" ? "待处理" : "已解决",
          item.status === "open" ? "badge-open" : "badge-resolved",
        ),
      );
      statusTd.appendChild(document.createTextNode(" "));
      if (item.blocking) {
        statusTd.appendChild(makeBadge("阻塞结算", "badge-blocking"));
      } else {
        statusTd.appendChild(makeBadge("仅提醒", "badge-resolved"));
      }
      tr.appendChild(statusTd);

      const typeTd = document.createElement("td");
      const titleDiv = document.createElement("div");
      titleDiv.style.fontWeight = "600";
      titleDiv.textContent = desc.title;
      const hintDiv = document.createElement("div");
      hintDiv.style.fontSize = "12px";
      hintDiv.style.color = "#5c6878";
      hintDiv.textContent = desc.hint;
      const codeDiv = document.createElement("div");
      codeDiv.className = "mono";
      codeDiv.style.fontSize = "11px";
      codeDiv.style.color = "#8c96a4";
      codeDiv.textContent = item.type;
      typeTd.append(titleDiv, hintDiv, codeDiv);
      tr.appendChild(typeTd);

      const idsTd = document.createElement("td");
      idsTd.className = "mono";
      idsTd.textContent = `对象: ${item.match_id}\n异常: ${item.anomaly_id}`;
      idsTd.style.whiteSpace = "pre-line";
      tr.appendChild(idsTd);

      tr.appendChild(makeCell(formatIsoDate(item.last_seen_at)));
      tr.appendChild(makeCell(String(item.occurrence_count)));
      tr.appendChild(makeCell(item.resolution ?? "—", "mono"));

      const actionTd = document.createElement("td");
      const actions = document.createElement("div");
      actions.className = "actions-row";
      if (item.status === "open") {
        const resolveBtn = document.createElement("button");
        resolveBtn.type = "button";
        resolveBtn.className = "btn btn-danger btn-sm";
        resolveBtn.textContent = "手动解除";
        resolveBtn.addEventListener("click", () => {
          el("resolve-anomaly-id").value = item.anomaly_id;
          el("resolve-anomaly-meta").value = `${desc.title} (${item.type}) / ${item.match_id}`;
          el("resolve-anomaly-reason").value = "";
          setVisible(el("resolve-anomaly-card"), true);
        });
        actions.appendChild(resolveBtn);
      }
      if (item.type === "PROVIDER_DATA_INVALID") {
        const teamBtn = document.createElement("button");
        teamBtn.type = "button";
        teamBtn.className = "btn btn-secondary btn-sm";
        teamBtn.textContent = "去查球队资料";
        teamBtn.addEventListener("click", () => {
          el("teams-missing-only").checked = true;
          switchTab("teams");
        });
        actions.appendChild(teamBtn);
      } else {
        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "btn btn-secondary btn-sm";
        fixBtn.textContent = "去修正赛果";
        fixBtn.addEventListener("click", () => {
          el("rc-match-id").value = item.match_id;
          el("retry-match-id").value = item.match_id;
          invalidateLoadedMatch();
          resetMatchPreview();
          switchTab("settlement");
        });
        actions.appendChild(fixBtn);
      }
      actionTd.appendChild(actions);
      tr.appendChild(actionTd);

      tbody.appendChild(tr);
    }
  } catch (err) {
    if (requestSerial !== anomaliesRequestSerial) return;
    showToast(formatApiError(err), "error");
  }
}

function resetBatchAnomalyTool() {
  batchAnomalyItems = [];
  batchAnomalyPrechecked = false;
  batchAnomalyRunning = false;
  el("batch-anomaly-summary").textContent = "";
  el("batch-anomaly-list").textContent = "";
  el("batch-anomaly-progress").textContent = "";
  el("batch-anomaly-reason").value = "";
  el("batch-anomaly-precheck-btn").disabled = false;
  el("batch-anomaly-submit-btn").disabled = true;
}

function renderBatchAnomalyList(lines) {
  el("batch-anomaly-list").textContent = lines.join("\n");
}

function returnBatchAnomalyLabel(item) {
  return `${item.match_id} | ${item.anomaly_id} | 次数 ${item.occurrence_count ?? "—"} | ${formatIsoDate(item.last_seen_at)}`;
}

function validateBatchAnomalyMatch(item, match) {
  if (!match || typeof match !== "object") return "比赛详情为空";
  if (match.match_status !== "finished") return `比赛状态不是 finished（${match.match_status ?? "null"}）`;
  if (match.settlement_status !== "waiting") return `结算状态不是 waiting（${match.settlement_status ?? "null"}）`;
  if (match.result_version !== 1) return `结果版本不是 1（${match.result_version ?? "null"}）`;
  if (!Number.isInteger(match.regular_home_score) || match.regular_home_score < 0) return "主队常规比分无效";
  if (!Number.isInteger(match.regular_away_score) || match.regular_away_score < 0) return "客队常规比分无效";
  const blocking = Array.isArray(match.open_anomalies)
    ? match.open_anomalies.filter((anomaly) => anomaly && anomaly.blocking === true)
    : [];
  if (blocking.length !== 1) return `阻塞异常数量为 ${blocking.length}，期望 1`;
  if (blocking[0].anomaly_id !== item.anomaly_id) return "阻塞异常与选中记录不一致";
  return null;
}

async function openBatchAnomalyTool() {
  if (batchAnomalyRunning) return;
  resetBatchAnomalyTool();
  setVisible(el("batch-anomaly-card"), true);
  el("batch-anomaly-precheck-btn").disabled = true;
  el("batch-anomaly-summary").textContent = "正在加载 open + blocking 异常...";
  try {
    const data = await api.listAnomalies({ status: "open", blocking: "true", limit: "100" });
    const items = Array.isArray(data?.items) ? data.items : [];
    const unknownStatusItems = items.filter((item) => item.type === "UNEXPECTED_PROVIDER_STATUS");
    if (unknownStatusItems.length === 0) {
      el("batch-anomaly-summary").textContent = "当前没有可批量解除的 UNEXPECTED_PROVIDER_STATUS 异常。";
      return;
    }
    if (unknownStatusItems.length > BATCH_ANOMALY_MAX) {
      el("batch-anomaly-summary").textContent =
        `当前有 ${unknownStatusItems.length} 条，超过单次上限 ${BATCH_ANOMALY_MAX} 条；请先处理部分后再试。`;
      renderBatchAnomalyList(unknownStatusItems.map(returnBatchAnomalyLabel));
      return;
    }
    batchAnomalyItems = unknownStatusItems;
    el("batch-anomaly-summary").textContent =
      `待处理 ${batchAnomalyItems.length} 条；先点击「预检」，全部通过后才能批量解除。`;
    renderBatchAnomalyList(batchAnomalyItems.map(returnBatchAnomalyLabel));
    el("batch-anomaly-precheck-btn").disabled = false;
  } catch (err) {
    el("batch-anomaly-summary").textContent = formatApiError(err);
  }
}

async function precheckBatchAnomalies() {
  if (batchAnomalyRunning || batchAnomalyItems.length === 0) return;
  batchAnomalyRunning = true;
  batchAnomalyPrechecked = false;
  el("batch-anomaly-precheck-btn").disabled = true;
  el("batch-anomaly-submit-btn").disabled = true;
  const lines = [];
  let passed = 0;
  try {
    for (let index = 0; index < batchAnomalyItems.length; index += 1) {
      const item = batchAnomalyItems[index];
      el("batch-anomaly-progress").textContent =
        `预检中 ${index + 1}/${batchAnomalyItems.length}：${item.anomaly_id}`;
      try {
        const match = await api.getMatch(item.match_id);
        const problem = validateBatchAnomalyMatch(item, match);
        if (problem === null) {
          passed += 1;
          lines.push(`[OK] ${item.match_id} | ${item.anomaly_id}`);
        } else {
          lines.push(`[FAIL] ${item.match_id} | ${item.anomaly_id} | ${problem}`);
        }
      } catch (err) {
        lines.push(`[FAIL] ${item.match_id} | ${item.anomaly_id} | ${formatApiError(err)}`);
      }
      renderBatchAnomalyList(lines);
    }
    batchAnomalyPrechecked = passed === batchAnomalyItems.length;
    el("batch-anomaly-summary").textContent = batchAnomalyPrechecked
      ? `预检通过 ${passed}/${batchAnomalyItems.length} 条，可以批量解除。`
      : `预检通过 ${passed}/${batchAnomalyItems.length} 条，存在失败项，禁止批量解除。`;
    el("batch-anomaly-submit-btn").disabled = !batchAnomalyPrechecked;
  } finally {
    batchAnomalyRunning = false;
    el("batch-anomaly-precheck-btn").disabled = false;
    el("batch-anomaly-progress").textContent = batchAnomalyPrechecked
      ? "预检完成。请输入原因后确认批量解除。"
      : "预检完成，请先处理失败项。";
  }
}

async function submitBatchAnomalies(event) {
  event.preventDefault();
  if (batchAnomalyRunning || !batchAnomalyPrechecked || batchAnomalyItems.length === 0) {
    return showToast("请先完成预检并通过后再提交", "error");
  }
  const reason = el("batch-anomaly-reason").value;
  const reasonErr = validateReason(reason);
  if (reasonErr) return showToast(reasonErr, "error");
  if (typeof window.confirm === "function") {
    const ok = window.confirm(`确认解除 ${batchAnomalyItems.length} 条阻塞异常？该操作会写入审计日志。`);
    if (!ok) return;
  }
  batchAnomalyRunning = true;
  batchAnomalyPrechecked = false;
  el("batch-anomaly-submit-btn").disabled = true;
  el("batch-anomaly-precheck-btn").disabled = true;
  const total = batchAnomalyItems.length;
  const completed = [];
  const remaining = [...batchAnomalyItems];
  let failure = null;
  try {
    for (let index = 0; index < total; index += 1) {
      const item = remaining[0];
      el("batch-anomaly-progress").textContent =
        `解除中 ${index + 1}/${total}：${item.anomaly_id}`;
      try {
        await api.resolveAnomaly(item.anomaly_id, { reason: reason.trim() });
        completed.push(item);
        remaining.shift();
      } catch (err) {
        failure = { item, error: err };
        break;
      }
    }
    batchAnomalyItems = remaining;
    renderBatchAnomalyList(batchAnomalyItems.map(returnBatchAnomalyLabel));
    if (failure === null && completed.length === total) {
      el("batch-anomaly-summary").textContent = `已解除 ${completed.length}/${total} 条。`;
      el("batch-anomaly-progress").textContent = "批量解除完成，正在刷新异常列表...";
      await loadAnomalies();
      showToast(`批量解除完成：${completed.length} 条`);
      setVisible(el("batch-anomaly-card"), false);
      resetBatchAnomalyTool();
      return;
    }
    const reasonText = failure === null ? "未知原因" : formatApiError(failure.error);
    el("batch-anomaly-summary").textContent =
      `已解除 ${completed.length}/${total} 条；在 ${failure?.item.anomaly_id ?? "未知记录"} 处停止。`;
    el("batch-anomaly-progress").textContent = `失败原因：${reasonText}。剩余记录已保留，请重新预检后重试。`;
    showToast(`批量解除中断：${reasonText}`, "error");
  } finally {
    batchAnomalyRunning = false;
    el("batch-anomaly-precheck-btn").disabled = batchAnomalyItems.length === 0;
    el("batch-anomaly-submit-btn").disabled = true;
  }
}

async function loadTeams() {
  const requestSerial = ++teamsRequestSerial;
  const missingOnly = el("teams-missing-only").checked;
  try {
    const data = await api.listTeams({
      league_id: el("teams-league-filter").value,
      q: el("teams-search-input").value.trim(),
    });
    if (requestSerial !== teamsRequestSerial) return;
    const allTeams = Array.isArray(data?.items) ? data.items : [];
    // 队徽 URL 暂未接入 CDN，统一在顶部提示，不再让“缺队徽”污染缺失筛选。
    const logoMissingCount = allTeams.filter((item) => !item.logo_url).length;
    const hint = el("teams-logo-hint");
    if (logoMissingCount === 0) {
      hint.textContent = "";
    } else {
      hint.textContent = `当前列表有 ${logoMissingCount} 支球队暂未配置队徽 URL（等待 CDN 统一补齐，不影响数据源映射与比赛同步），列表中统一显示为“—”。`;
    }
    cachedTeams = missingOnly
      ? allTeams.filter((item) => !item.name_zh || item.mappings.length === 0)
      : allTeams;

    const tbody = el("teams-tbody");
    tbody.textContent = "";

    if (cachedTeams.length === 0) {
      const tr = document.createElement("tr");
      const td = makeCell("暂无符合条件的球队记录");
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const item of cachedTeams) {
      const tr = document.createElement("tr");
      tr.appendChild(makeCell(item.league_id, "mono"));

      const nameTd = document.createElement("td");
      const nameDiv = document.createElement("div");
      nameDiv.textContent = item.name;
      const idDiv = document.createElement("div");
      idDiv.className = "mono";
      idDiv.textContent = item.team_id;
      nameTd.append(nameDiv, idDiv);
      tr.appendChild(nameTd);

      tr.appendChild(makeCell(item.name_zh ?? "（缺失）"));
      tr.appendChild(makeCell(item.logo_url ?? "—", "mono"));

      const mapText = item.mappings.length === 0
        ? "（无映射）"
        : item.mappings.map((m) => `${m.provider}: ${m.provider_team_id}`).join("\n");
      const mapTd = makeCell(mapText, "mono");
      mapTd.style.whiteSpace = "pre-line";
      tr.appendChild(mapTd);

      const opTd = document.createElement("td");
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-secondary btn-sm";
      editBtn.textContent = "维护资料/映射";
      editBtn.addEventListener("click", () => {
        el("team-editor-title").textContent = `维护球队：${item.name} (${item.team_id})`;
        el("team-edit-id").value = item.team_id;
        el("team-edit-name-zh").value = item.name_zh ?? "";
        el("team-edit-logo-url").value = item.logo_url ?? "";
        el("team-edit-reason").value = "";
        el("team-map-external-id").value = "";
        el("team-map-overwrite").checked = false;
        el("team-map-reason").value = "";
        setVisible(el("team-editor-card"), true);
      });
      opTd.appendChild(editBtn);
      tr.appendChild(opTd);

      tbody.appendChild(tr);
    }
  } catch (err) {
    if (requestSerial !== teamsRequestSerial) return;
    showToast(formatApiError(err), "error");
  }
}

const TEAM_CANDIDATES_DEFAULT_HINT =
  "仅展示赛前 48 小时内、已启用数据源仍缺球队映射的记录。候选由队名相似度生成，确认后才会写入映射。";
const TEAM_CANDIDATE_CONFIDENCE_TEXT = { high: "高", medium: "中", low: "低" };

function candidateConfidenceLabel(confidence) {
  return TEAM_CANDIDATE_CONFIDENCE_TEXT[confidence] ?? String(confidence ?? "—");
}

async function confirmTeamMappingCandidate(item, rawProviderTeamId, button) {
  const providerTeamId = rawProviderTeamId.trim();
  if (!providerTeamId) {
    showToast("请填写外部源队名 / 队 ID", "error");
    return;
  }
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = "绑定中…";
  try {
    const payload = {
      provider: item.provider,
      provider_team_id: providerTeamId,
      reason: "后台候选清单确认绑定",
    };
    let result;
    try {
      result = await api.upsertTeamMapping(item.team_id, payload);
    } catch (err) {
      if (err?.status !== 409) throw err;
      const confirmed = typeof window.confirm === "function"
        ? window.confirm(`外部编号 ${providerTeamId} 已绑定到其他球队，是否覆盖绑定到当前球队？`)
        : false;
      if (!confirmed) throw err;
      result = await api.upsertTeamMapping(item.team_id, { ...payload, overwrite: true });
    }
    showToast(`映射已确认：${result.status}（审计 ${result.audit_id}）`);
    cachedTeamCandidates = cachedTeamCandidates.filter((row) => row !== item);
    renderTeamMappingCandidates(cachedTeamCandidates);
    await loadTeams();
  } catch (err) {
    showToast(formatApiError(err), "error");
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function renderTeamMappingCandidates(items) {
  cachedTeamCandidates = items;
  el("team-candidates-count").textContent = String(items.length);
  const tbody = el("team-candidates-tbody");
  tbody.textContent = "";

  if (items.length === 0) {
    const tr = document.createElement("tr");
    const td = makeCell("当前窗口内没有缺失映射，或暂无可推荐候选");
    td.colSpan = 6;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of items) {
    const tr = document.createElement("tr");

    const teamTd = document.createElement("td");
    const nameDiv = document.createElement("div");
    nameDiv.textContent = item.name_zh
      ? `${item.name_zh}（${item.name}）`
      : item.name;
    const idDiv = document.createElement("div");
    idDiv.className = "mono";
    idDiv.textContent = item.team_id;
    teamTd.append(nameDiv, idDiv);
    tr.appendChild(teamTd);

    tr.appendChild(makeCell(formatIsoDate(item.upcoming_kickoff_at), "mono"));
    tr.appendChild(makeCell(`${item.source_id} / ${item.provider}`, "mono"));

    const candidateTd = document.createElement("td");
    const select = document.createElement("select");
    const manualOption = document.createElement("option");
    manualOption.value = "";
    manualOption.textContent = "手动输入";
    select.appendChild(manualOption);
    for (const candidate of item.candidates ?? []) {
      const option = document.createElement("option");
      option.value = candidate.provider_team_id;
      option.textContent =
        `${candidate.provider_team_name} (${candidate.provider_team_id}) · ${candidateConfidenceLabel(candidate.confidence)}`;
      select.appendChild(option);
    }
    const recommendedId = item.recommended?.provider_team_id ?? "";
    select.value = recommendedId;
    const manualInput = document.createElement("input");
    manualInput.type = "text";
    manualInput.maxLength = 128;
    manualInput.value = recommendedId;
    manualInput.placeholder = "provider_team_id";
    manualInput.className = "mono";
    select.addEventListener("change", () => {
      if (select.value) manualInput.value = select.value;
    });
    candidateTd.appendChild(select);
    tr.appendChild(candidateTd);

    const manualTd = document.createElement("td");
    manualTd.appendChild(manualInput);
    tr.appendChild(manualTd);

    const opTd = document.createElement("td");
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn btn-primary btn-sm";
    confirmBtn.textContent = "确认绑定";
    confirmBtn.addEventListener("click", () => void confirmTeamMappingCandidate(item, manualInput.value, confirmBtn));
    opTd.appendChild(confirmBtn);
    tr.appendChild(opTd);

    tbody.appendChild(tr);
  }
}

async function loadTeamMappingCandidates(refresh = false) {
  const requestSerial = ++teamCandidatesRequestSerial;
  const refreshBtn = el("team-candidates-refresh-btn");
  const originalRefreshText = refreshBtn.textContent;
  if (refresh) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = "刷新中…";
  }
  try {
    const data = await api.listTeamMappingCandidates({
      league_id: el("team-candidates-league-filter").value,
      window_hours: "48",
      refresh: refresh ? "true" : "false",
    });
    if (requestSerial !== teamCandidatesRequestSerial) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    el("team-candidates-hint").textContent = data?.warning
      ? `${TEAM_CANDIDATES_DEFAULT_HINT}（${data.warning}）`
      : typeof data?.cache_cooldown_seconds === "number"
        ? `${TEAM_CANDIDATES_DEFAULT_HINT}（刷新冷却中，约 ${data.cache_cooldown_seconds} 秒后可重新请求上游）`
        : TEAM_CANDIDATES_DEFAULT_HINT;
    renderTeamMappingCandidates(items);
  } catch (err) {
    if (requestSerial !== teamCandidatesRequestSerial) return;
    showToast(formatApiError(err), "error");
  } finally {
    if (refresh) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = originalRefreshText;
    }
  }
}

async function loadResultReviews() {
  const requestSerial = ++reviewsRequestSerial;
  try {
    const data = await api.listResultReviews({
      status: el("reviews-status-filter").value,
      kind: el("reviews-kind-filter").value,
    });
    if (requestSerial !== reviewsRequestSerial) return;
    const items = Array.isArray(data?.items) ? data.items : [];

    const tbody = el("reviews-tbody");
    tbody.textContent = "";

    if (items.length === 0) {
      const tr = document.createElement("tr");
      const td = makeCell("暂无复查记录");
      td.colSpan = 9;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const item of items) {
      const tr = document.createElement("tr");
      tr.appendChild(makeCell(REVIEW_KIND_TEXT[item.kind] ?? item.kind ?? "—"));

      const matchLabel = formatReviewMatchLabel(item);
      const matchTd = makeSubCell(matchLabel.main, matchLabel.sub, matchLabel.sub ? "" : "mono");
      matchTd.title = String(item.match_id ?? "");
      tr.appendChild(matchTd);

      tr.appendChild(makeCell(item.league_id ?? "—", "mono"));

      const frozenInfo = formatReviewScoreInfo(item.frozen_score, "frozen_at", false);
      tr.appendChild(makeSubCell(frozenInfo.main, frozenInfo.sub, "mono"));

      const observedInfo = formatReviewScoreInfo(item.observed_score, "observed_at", true);
      tr.appendChild(makeSubCell(observedInfo.main, observedInfo.sub, "mono"));

      const statusTd = document.createElement("td");
      if (item.status === "open") {
        statusTd.appendChild(makeBadge("待处理", "warn badge-open"));
      } else if (item.status === "resolved") {
        statusTd.appendChild(makeBadge("已关闭", "ok badge-ok"));
      } else {
        statusTd.textContent = item.status ?? "—";
      }
      tr.appendChild(statusTd);

      tr.appendChild(makeCell(formatReviewCreatedAt(item.created_at)));

      const opTd = document.createElement("td");
      if (item.status === "resolved") {
        opTd.textContent = "—";
      } else {
        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "btn btn-secondary btn-sm";
        fixBtn.textContent = "去修正赛果";
        fixBtn.addEventListener("click", () => {
          el("rc-match-id").value = item.match_id;
          el("retry-match-id").value = item.match_id;
          invalidateLoadedMatch();
          resetMatchPreview();
          switchTab("settlement");
        });
        opTd.appendChild(fixBtn);

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "btn btn-secondary btn-sm";
        closeBtn.textContent = "确认无误并关闭";
        closeBtn.addEventListener("click", () => {
          el("review-editor-title").textContent = `确认关闭复查 ${String(item.review_id ?? "").slice(0, 8)}`;
          el("review-edit-id").value = item.review_id ?? "";
          el("review-edit-reason").value = "";
          setVisible(el("review-editor-card"), true);
        });
        opTd.appendChild(closeBtn);
      }
      tr.appendChild(opTd);

      const rawTd = document.createElement("td");
      const detailBtn = document.createElement("button");
      detailBtn.type = "button";
      detailBtn.className = "btn btn-secondary btn-sm";
      detailBtn.textContent = "查看原始报文";
      detailBtn.addEventListener("click", () => {
        openReviewDetail(item);
      });
      rawTd.appendChild(detailBtn);
      tr.appendChild(rawTd);

      tbody.appendChild(tr);
    }
  } catch (err) {
    if (requestSerial !== reviewsRequestSerial) return;
    showToast(formatApiError(err), "error");
  }
}

async function loadLeagueSeasons() {
  const requestSerial = ++seasonsRequestSerial;
  try {
    const data = await api.listLeagueSeasons({
      league_id: el("seasons-league-filter").value,
    });
    if (requestSerial !== seasonsRequestSerial) return;
    const items = Array.isArray(data?.items) ? data.items : [];

    const tbody = el("seasons-tbody");
    tbody.textContent = "";

    if (items.length === 0) {
      const tr = document.createElement("tr");
      const td = makeCell("暂无赛季记录");
      td.colSpan = 9;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const item of items) {
      const tr = document.createElement("tr");
      tr.appendChild(makeCell(`${item.league_name} (${item.league_id})`));
      tr.appendChild(makeCell(item.season_id, "mono"));
      tr.appendChild(makeCell(item.schedule_status, "mono"));

      const statusTd = document.createElement("td");
      statusTd.appendChild(
        makeBadge(
          item.completion_status,
          item.completion_status === "completed" ? "badge-resolved" : "badge-open",
        ),
      );
      if (item.manual_override) {
        statusTd.appendChild(document.createTextNode(" "));
        statusTd.appendChild(makeBadge("人工收官", "badge-blocking"));
      }
      tr.appendChild(statusTd);

      tr.appendChild(makeCell(PHASE_STATE_TEXT[item.season_phase_state] ?? item.season_phase_state ?? "—"));
      tr.appendChild(makeCell(formatChampionStatus(item)));

      tr.appendChild(makeCell(item.champion_team_name ?? "—"));
      tr.appendChild(makeCell(item.updated_at ? formatIsoDate(item.updated_at) : "未入库"));

      const opTd = document.createElement("td");
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-secondary btn-sm";
      editBtn.textContent = "编辑收官/冠军";
      editBtn.addEventListener("click", () => {
        originalSeasonChampionName = String(item.champion_team_name ?? "").trim();
        originalSeasonChampionSource = item.champion_source ?? null;
        el("season-editor-title").textContent = `编辑赛季：${item.league_name} · ${item.season_id}`;
        el("season-edit-league-id").value = item.league_id;
        el("season-edit-season-id").value = item.season_id;
        el("season-edit-manual-completed").checked = Boolean(item.manual_override);
        el("season-edit-champion").value = originalSeasonChampionName;
        const confirmManualBox = el("season-edit-confirm-manual-champion");
        confirmManualBox.checked = false;
        confirmManualBox.disabled =
          originalSeasonChampionSource === "manual" || originalSeasonChampionName === "";
        el("season-edit-reason").value = "";
        setVisible(el("season-editor-card"), true);
      });
      opTd.appendChild(editBtn);
      tr.appendChild(opTd);

      tbody.appendChild(tr);
    }
  } catch (err) {
    if (requestSerial !== seasonsRequestSerial) return;
    showToast(formatApiError(err), "error");
  }
}

async function loadAuditLogs(transition = null) {
  const requestSerial = ++auditRequestSerial;
  const session = adminSessionGeneration;
  try {
    const cursor = transition ? transition.currentCursor : auditPager.currentCursor;
    const data = await api.listAuditLogs({
      action: el("audit-action-filter").value,
      target_type: el("audit-target-type-filter").value,
      target_id: el("audit-target-id-filter").value.trim(),
      limit: el("audit-limit-filter").value,
      cursor,
    });
    if (requestSerial !== auditRequestSerial || session !== adminSessionGeneration) return;
    auditPager.commit(transition, data.page);
    el("audit-prev-btn").disabled = !auditPager.canGoBack();
    el("audit-next-btn").disabled = !auditPager.hasMore;

    const tbody = el("audit-tbody");
    tbody.textContent = "";

    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length === 0) {
      const tr = document.createElement("tr");
      const td = makeCell("暂无审计日志");
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const item of items) {
      const tr = document.createElement("tr");
      tr.appendChild(makeCell(formatIsoDate(item.created_at)));
      tr.appendChild(makeCell(item.action, "mono"));
      tr.appendChild(makeCell(`${item.target_type}:${item.target_id}`, "mono"));
      tr.appendChild(makeCell(item.admin_id, "mono"));
      tr.appendChild(makeCell(item.reason));
      const diffTd = makeCell(
        `old: ${formatJsonCompact(item.old_value)}\nnew: ${formatJsonCompact(item.new_value)}`,
        "mono",
      );
      diffTd.style.whiteSpace = "pre-line";
      tr.appendChild(diffTd);
      tbody.appendChild(tr);
    }
  } catch (err) {
    if (requestSerial !== auditRequestSerial || session !== adminSessionGeneration) return;
    // 失败保留原筛选、数据、按钮与游标，错误单独提示
    showToast(formatApiError(err), "error");
  }
}

const MATCH_STATUS_TEXT = {
  scheduled: "未开赛",
  postponed: "延期",
  live: "进行中",
  cancelled: "取消",
  abandoned: "腰斩",
  finished: "已完赛",
};

const MATCH_CONTROL_MODE_TEXT = {
  auto: "自动",
  manual: "手动接管",
};

let matchesRequestSerial = 0;
let currentMatchItem = null;
let originalKickoffInput = "";
const PREDICTION_LOCK_MINUTES = 10;

function formatBeijingDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

function toBeijingInputValue(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const shifted = new Date(date.getTime() + 8 * 60 * 60_000);
  return shifted.toISOString().slice(0, 16);
}

function fromBeijingInputValue(value) {
  if (!value) return null;
  const date = new Date(`${value}:00.000+08:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function computeDeadlineFromKickoff(kickoffDate) {
  if (kickoffDate === null) return null;
  return new Date(kickoffDate.getTime() - PREDICTION_LOCK_MINUTES * 60_000);
}

function teamLabel(team) {
  if (!team) return "—";
  return team.name_zh || team.name || team.team_id;
}

function renderMatchRows(items) {
  const tbody = el("matches-tbody");
  tbody.textContent = "";
  setVisible(el("matches-empty"), items.length === 0);
  for (const item of items) {
    const tr = document.createElement("tr");

    tr.appendChild(makeCell(`${item.league_id} / ${item.round_name ?? item.round_id ?? "—"}`));

    const teamsCell = document.createElement("td");
    teamsCell.textContent = `${teamLabel(item.home_team)} vs ${teamLabel(item.away_team)}`;
    tr.appendChild(teamsCell);

    tr.appendChild(makeCell(formatBeijingDateTime(item.kickoff_at)));

    const statusCell = document.createElement("td");
    const statusBadge = makeBadge(
      MATCH_STATUS_TEXT[item.match_status] ?? item.match_status,
      `badge-status-${item.match_status}`,
    );
    statusCell.appendChild(statusBadge);
    if (item.prediction_closed_at) {
      statusCell.appendChild(document.createTextNode(" "));
      statusCell.appendChild(makeBadge("预测已关闭", "badge-closed"));
    } else if (item.prediction_deadline_at) {
      const tip = document.createElement("div");
      tip.className = "sub-hint";
      tip.textContent = `截止 ${formatBeijingDateTime(item.prediction_deadline_at)}`;
      statusCell.appendChild(tip);
    }
    tr.appendChild(statusCell);

    const modeCell = document.createElement("td");
    modeCell.appendChild(
      makeBadge(
        MATCH_CONTROL_MODE_TEXT[item.control_mode] ?? item.control_mode ?? "自动",
        item.control_mode === "manual" ? "badge-manual" : "badge-auto",
      ),
    );
    tr.appendChild(modeCell);

    const observedCell = document.createElement("td");
    const observed = item.provider_last_observed;
    if (observed) {
      const main = document.createElement("div");
      main.textContent =
        `${MATCH_STATUS_TEXT[observed.match_status] ?? observed.match_status}` +
        (observed.display_minute != null ? ` ${observed.display_minute}'` : "") +
        (observed.regular_home_score != null && observed.regular_away_score != null
          ? ` ${observed.regular_home_score}:${observed.regular_away_score}`
          : "");
      observedCell.appendChild(main);
      const sub = document.createElement("div");
      sub.className = "sub-hint";
      sub.textContent = `${observed.provider} · ${formatBeijingDateTime(observed.observed_at)}`;
      observedCell.appendChild(sub);
      if (item.control_mode === "manual" && observed.match_status !== item.match_status) {
        observedCell.appendChild(makeBadge("可切回自动", "badge-hint"));
      }
    } else {
      observedCell.textContent = "暂无观测";
    }
    tr.appendChild(observedCell);

    const actionCell = document.createElement("td");
    const settlementLocked = ["settling", "settled", "correcting", "voided"].includes(
      item.settlement_status,
    );
    const voided = item.settlement_status === "voided";
    if (item.match_status === "finished") {
      actionCell.textContent = "已完赛，请走赛果修正";
    } else if (settlementLocked) {
      actionCell.textContent = voided ? "已作废，不可手动调整" : "结算中/已结算，不可手动调整";
    } else {
      const controlBtn = document.createElement("button");
      controlBtn.type = "button";
      controlBtn.className = "btn btn-secondary";
      controlBtn.textContent = "手动控制";
      controlBtn.addEventListener("click", () => openMatchControl(item));
      actionCell.appendChild(controlBtn);
      if (item.control_mode === "manual" && !voided) {
        actionCell.appendChild(document.createTextNode(" "));
        const autoBtn = document.createElement("button");
        autoBtn.type = "button";
        autoBtn.className = "btn btn-primary";
        autoBtn.textContent = "切回自动";
        autoBtn.addEventListener("click", () => openMatchAuto(item));
        actionCell.appendChild(autoBtn);
      }
    }
    tr.appendChild(actionCell);

    tbody.appendChild(tr);
  }
}

async function loadMatches() {
  const requestSerial = ++matchesRequestSerial;
  try {
    const windowMode = el("matches-window-filter").value || "48";
    const now = Date.now();
    const query = { limit: 100 };
    if (el("matches-league-filter").value) query.league_id = el("matches-league-filter").value;
    if (el("matches-status-filter").value) query.status = el("matches-status-filter").value;
    if (el("matches-q").value.trim()) query.q = el("matches-q").value.trim();
    if (el("matches-manual-only").checked) query.control_mode = "manual";
    if (windowMode === "24") {
      query.from = new Date(now - 24 * 60 * 60_000).toISOString();
      query.to = new Date(now + 24 * 60 * 60_000).toISOString();
    } else if (windowMode === "48") {
      query.from = new Date(now - 6 * 60 * 60_000).toISOString();
      query.to = new Date(now + 48 * 60 * 60_000).toISOString();
    } else {
      query.from = new Date(now - 45 * 24 * 60 * 60_000).toISOString();
      query.to = new Date(now + 45 * 24 * 60 * 60_000).toISOString();
    }
    const data = await api.listMatches(query);
    if (requestSerial !== matchesRequestSerial) return;
    renderMatchRows(data?.items ?? []);
  } catch (err) {
    if (requestSerial !== matchesRequestSerial) return;
    showToast(formatApiError(err), "error");
  }
}

function matchSummaryLines(item) {
  const observed = item.provider_last_observed;
  return [
    `对阵：${teamLabel(item.home_team)} vs ${teamLabel(item.away_team)}`,
    `当前状态：${MATCH_STATUS_TEXT[item.match_status] ?? item.match_status}（${MATCH_CONTROL_MODE_TEXT[item.control_mode] ?? item.control_mode}）`,
    `开球时间（北京时间）：${formatBeijingDateTime(item.kickoff_at)}`,
    `预测截止：${formatBeijingDateTime(item.prediction_deadline_at)}；封盘：${formatBeijingDateTime(item.prediction_closed_at)}`,
    observed
      ? `API 最新观测：${MATCH_STATUS_TEXT[observed.match_status] ?? observed.match_status} · ${observed.provider} · ${formatBeijingDateTime(observed.observed_at)}`
      : "API 最新观测：暂无",
  ];
}

function updateMatchControlPreview() {
  const item = currentMatchItem;
  if (!item) return;
  const status = el("mc-status").value;
  const kickoffDate = fromBeijingInputValue(el("mc-kickoff").value);
  const kickoffChanged = el("mc-kickoff").value !== originalKickoffInput;
  const lines = [];
  if (status === "scheduled") {
    const deadline = computeDeadlineFromKickoff(kickoffDate);
    lines.push(`新开球时间（北京时间）：${formatBeijingDateTime(kickoffDate?.toISOString())}`);
    lines.push(
      deadline === null
        ? "新预测截止时间：—"
        : `新预测截止时间（开球前 10 分钟）：${formatBeijingDateTime(deadline.toISOString())}`,
    );
  } else if (status === "postponed") {
    if (kickoffChanged && kickoffDate !== null) {
      lines.push(`新开球时间（北京时间）：${formatBeijingDateTime(kickoffDate.toISOString())}`);
      lines.push("延期时间待定：未封盘时按新开球重算预测截止；已封盘保持关闭。");
    } else {
      lines.push("延期时间待定：不修改开球时间与预测截止，已封盘保持关闭。");
    }
  } else {
    lines.push("该目标状态下不会修改开球时间与预测窗口。");
  }
  const alreadyClosed = item.prediction_closed_at != null;
  const deadline = computeDeadlineFromKickoff(kickoffDate);
  const canReopen =
    alreadyClosed &&
    status === "scheduled" &&
    deadline !== null &&
    deadline.getTime() > Date.now();
  setVisible(el("mc-reopen-wrap"), canReopen);
  if (!canReopen) el("mc-reopen").checked = false;
  el("mc-preview").textContent = lines.join("\n");
}

function openMatchControl(item) {
  currentMatchItem = item;
  el("mc-match-id").value = item.match_id;
  el("mc-title").textContent = `手动控制比赛：${teamLabel(item.home_team)} vs ${teamLabel(item.away_team)}`;
  el("mc-summary").textContent = matchSummaryLines(item).join("\n");
  const statusSelect = el("mc-status");
  statusSelect.value = item.match_status === "finished" ? "scheduled" : item.match_status;
  el("mc-kickoff").value = toBeijingInputValue(item.kickoff_at);
  originalKickoffInput = el("mc-kickoff").value;
  el("mc-reason").value = "";
  el("mc-reopen").checked = false;
  setVisible(el("match-auto-card"), false);
  setVisible(el("match-control-card"), true);
  updateMatchControlPreview();
  el("match-control-card").scrollIntoView?.({ behavior: "smooth", block: "start" });
}

function openMatchAuto(item) {
  el("ma-match-id").value = item.match_id;
  const observed = item.provider_last_observed;
  const lines = [
    `对阵：${teamLabel(item.home_team)} vs ${teamLabel(item.away_team)}`,
    `当前手动状态：${MATCH_STATUS_TEXT[item.match_status] ?? item.match_status} · 开球 ${formatBeijingDateTime(item.kickoff_at)}`,
    observed
      ? `API 最新观测：${MATCH_STATUS_TEXT[observed.match_status] ?? observed.match_status} · ${observed.provider} · ${formatBeijingDateTime(observed.observed_at)}`
      : "API 最新观测：暂无",
  ];
  el("ma-compare").textContent = lines.join("\n");
  el("ma-result").textContent = "";
  setVisible(el("ma-result"), false);
  setVisible(el("match-control-card"), false);
  setVisible(el("match-auto-card"), true);
  el("match-auto-card").scrollIntoView?.({ behavior: "smooth", block: "start" });
}

async function submitMatchControl(event) {
  event.preventDefault();
  const matchId = el("mc-match-id").value.trim();
  if (!isValidUuid(matchId)) return showToast("match_id 必须为 UUID v4", "error");
  const status = el("mc-status").value;
  const reasonErr = validateReason(el("mc-reason").value);
  if (reasonErr) return showToast(reasonErr, "error");
  if (status === "cancelled" || status === "abandoned") {
    const confirmed =
      typeof window.confirm === "function"
        ? window.confirm(
            status === "cancelled"
              ? "取消比赛会作废本场预测与结算，确认继续？"
              : "标记腰斩后本场停止自动轮询，需人工或切回自动后核查，确认继续？",
          )
        : true;
    if (!confirmed) return;
  }
  const payload = { match_status: status, reason: el("mc-reason").value.trim() };
  const kickoffChanged = el("mc-kickoff").value !== originalKickoffInput;
  if ((status === "scheduled" || status === "postponed") && kickoffChanged) {
    const kickoffDate = fromBeijingInputValue(el("mc-kickoff").value);
    if (kickoffDate !== null) {
      payload.kickoff_at = kickoffDate.toISOString();
      if (status === "scheduled") payload.kickoff_confirmed = true;
    }
  }
  if (status === "scheduled" && el("mc-reopen").checked) {
    if (!payload.kickoff_at) {
      return showToast("重新开放预测必须同时修改开球时间", "error");
    }
    payload.reopen_prediction = true;
  }
  try {
    const res = await api.setManualMatchControl(matchId, payload);
    setVisible(el("match-control-card"), false);
    showToast(`已切入手动控制（审计 ${res.audit_id}）`);
    await loadMatches();
  } catch (err) {
    showToast(formatApiError(err), "error");
  }
}

async function submitMatchAuto(event) {
  event.preventDefault();
  const matchId = el("ma-match-id").value.trim();
  if (!isValidUuid(matchId)) return showToast("match_id 必须为 UUID v4", "error");
  const reasonErr = validateReason(el("ma-reason").value);
  if (reasonErr) return showToast(reasonErr, "error");
  try {
    const res = await api.resumeMatchAuto(matchId, { reason: el("ma-reason").value.trim() });
    const out = el("ma-result");
    out.textContent = JSON.stringify(res?.immediate_sync ?? res, null, 2);
    setVisible(out, true);
    showToast(
      res?.immediate_sync?.status === "conflict"
        ? "已切回自动，但 API 状态存在冲突，请按提示核实"
        : `已切回自动：${res?.immediate_sync?.message ?? "已提交"}`,
      res?.immediate_sync?.status === "conflict" ? "error" : "ok",
    );
    await loadMatches();
  } catch (err) {
    showToast(formatApiError(err), "error");
  }
}

function bindEvents() {
  document.querySelectorAll("[data-auth-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.authMode;
      document.querySelectorAll("[data-auth-mode]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      setVisible(el("token-login-form"), mode === "token");
      setVisible(el("passcode-login-form"), mode === "passcode");
    });
  });

  el("token-login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    hideToast();
    try {
      const data = await api.loginWithToken(el("login-token-input").value.trim());
      el("login-token-input").value = "";
      invalidateAdminSession({ resetPaging: true });
      showDashboardView(data.admin);
      switchTab("anomalies");
      showToast("登录成功");
    } catch (err) {
      showLoginView(formatApiError(err));
    }
  });

  el("passcode-login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    hideToast();
    try {
      const data = await api.loginWithPasscode(
        el("login-openid-input").value.trim(),
        el("login-passcode-input").value,
      );
      el("login-passcode-input").value = "";
      invalidateAdminSession({ resetPaging: true });
      showDashboardView(data.admin);
      switchTab("anomalies");
      showToast("登录成功");
    } catch (err) {
      showLoginView(formatApiError(err));
    }
  });

  el("logout-btn").addEventListener("click", async () => {
    invalidateLoadedMatch();
    resetMatchPreview();
    await api.logout().catch(() => {});
    showLoginView();
    showToast("已退出管理员会话");
  });

  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      hideToast();
      switchTab(btn.dataset.tab);
    });
  });

  // Anomalies
  for (const filterId of ["anomaly-status-filter", "anomaly-blocking-filter", "anomaly-limit-filter"]) {
    el(filterId).addEventListener("change", () => {
      anomalyPager.reset();
      el("anomaly-prev-btn").disabled = true;
      el("anomaly-next-btn").disabled = true;
      void loadAnomalies();
    });
  }
  el("anomaly-refresh-btn").addEventListener("click", () => {
    anomalyPager.reset();
    el("anomaly-prev-btn").disabled = true;
    el("anomaly-next-btn").disabled = true;
    void loadAnomalies();
  });
  el("batch-anomaly-open-btn").addEventListener("click", () => void openBatchAnomalyTool());
  el("batch-anomaly-cancel").addEventListener("click", () => {
    setVisible(el("batch-anomaly-card"), false);
    resetBatchAnomalyTool();
  });
  el("batch-anomaly-precheck-btn").addEventListener("click", () => void precheckBatchAnomalies());
  el("batch-anomaly-form").addEventListener("submit", (event) => void submitBatchAnomalies(event));
  el("anomaly-prev-btn").addEventListener("click", () => {
    const prev = anomalyPager.planBack();
    if (prev) void loadAnomalies(prev);
  });
  el("anomaly-next-btn").addEventListener("click", () => {
    const next = anomalyPager.planAdvance();
    if (next) void loadAnomalies(next);
  });
  el("resolve-anomaly-cancel").addEventListener("click", () => {
    setVisible(el("resolve-anomaly-card"), false);
  });
  el("resolve-anomaly-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const anomalyId = el("resolve-anomaly-id").value.trim();
    const reason = el("resolve-anomaly-reason").value;
    const reasonErr = validateReason(reason);
    if (reasonErr) return showToast(reasonErr, "error");
    try {
      const res = await api.resolveAnomaly(anomalyId, { reason: reason.trim() });
      setVisible(el("resolve-anomaly-card"), false);
      showToast(`已解除异常 ${res.anomaly_id}（审计 ${res.audit_id}）`);
      await loadAnomalies();
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  // Settlement
  const handleRcMatchIdChange = () => {
    if (el("rc-match-id").value.trim() !== loadedMatchId) {
      invalidateLoadedMatch();
      resetMatchPreview();
    }
  };
  el("rc-match-id").addEventListener("input", handleRcMatchIdChange);
  el("rc-match-id").addEventListener("change", handleRcMatchIdChange);

  el("rc-load-match-btn").addEventListener("click", async () => {
    const matchId = el("rc-match-id").value.trim();
    if (!isValidUuid(matchId)) return showToast("match_id 必须为 UUID v4", "error");
    const serial = ++matchLoadSerial;
    loadedMatchId = null;
    try {
      const match = await api.getMatch(matchId);
      if (serial !== matchLoadSerial || el("rc-match-id").value.trim() !== matchId) return;
      el("rc-expected-version").value = String(match.result_version ?? 0);
      el("rc-home-score").value =
        match.regular_home_score !== null && match.regular_home_score !== undefined
          ? String(match.regular_home_score)
          : "";
      el("rc-away-score").value =
        match.regular_away_score !== null && match.regular_away_score !== undefined
          ? String(match.regular_away_score)
          : "";
      const preview = el("rc-match-preview");
      const openAnomalyCount = Array.isArray(match.open_anomalies) ? match.open_anomalies.length : 0;
      preview.textContent =
        `${match.home_team?.name_zh || match.home_team?.name || "?"} vs ${match.away_team?.name_zh || match.away_team?.name || "?"} | 状态: ${match.match_status} / 结算: ${match.settlement_status} | 当前版本: v${match.result_version} (已结算 v${match.settled_result_version ?? 0}, 来源: ${match.result_source ?? "none"}, 未解决异常: ${openAnomalyCount})`;
      setVisible(preview, true);
      loadedMatchId = matchId;
    } catch (err) {
      if (serial !== matchLoadSerial || el("rc-match-id").value.trim() !== matchId) return;
      showToast(formatApiError(err), "error");
    }
  });

  el("result-correction-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const matchId = el("rc-match-id").value.trim();
    if (!isValidUuid(matchId)) return showToast("match_id 必须为 UUID v4", "error");
    if (!loadedMatchId || loadedMatchId !== matchId) {
      return showToast("请先重新读取当前比赛信息后再提交", "error");
    }
    const expectedResultVersion = parseNonNegativeInteger(el("rc-expected-version").value);
    if (expectedResultVersion === null) {
      return showToast("expected_result_version 必须为合法非负整数", "error");
    }
    const homeScore = parseNonNegativeInteger(el("rc-home-score").value);
    const awayScore = parseNonNegativeInteger(el("rc-away-score").value);
    if (homeScore === null || awayScore === null) {
      return showToast("主客队常规时间进球不能为空且必须为合法非负整数", "error");
    }
    const reason = el("rc-reason").value;
    const reasonErr = validateReason(reason);
    if (reasonErr) return showToast(reasonErr, "error");
    try {
      const res = await api.correctResult(matchId, {
        expected_result_version: expectedResultVersion,
        regular_home_score: homeScore,
        regular_away_score: awayScore,
        reason: reason.trim(),
      });
      const out = el("rc-result-box");
      out.textContent = JSON.stringify(res, null, 2);
      setVisible(out, true);
      if (el("rc-match-id").value.trim() === matchId) {
        el("rc-expected-version").value = String(res.result_version);
      }
      showToast(`赛果修正成功：v${res.result_version}（审计 ${res.audit_id}）`);
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  el("retry-settlement-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const matchId = el("retry-match-id").value.trim();
    if (!isValidUuid(matchId)) return showToast("match_id 必须为 UUID v4", "error");
    try {
      const res = await api.retrySettlement(matchId);
      const out = el("retry-result-box");
      out.textContent = JSON.stringify(res, null, 2);
      setVisible(out, true);
      showToast(`结算重试完成：${res.outcome}（审计 ${res.audit_id}）`);
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  // Teams
  el("teams-refresh-btn").addEventListener("click", () => void loadTeams());
  el("team-candidates-refresh-btn").addEventListener("click", () => void loadTeamMappingCandidates(true));
  el("team-candidates-league-filter").addEventListener("change", () => void loadTeamMappingCandidates());
  el("team-candidates-toggle-btn").addEventListener("click", () => {
    const body = el("team-candidates-body");
    const show = body.classList.contains("hidden");
    setVisible(body, show);
    el("team-candidates-toggle-btn").textContent = show ? "收起" : "展开";
  });
  el("team-editor-close").addEventListener("click", () => {
    setVisible(el("team-editor-card"), false);
  });
  el("team-profile-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const teamId = el("team-edit-id").value;
    const nameZhRaw = el("team-edit-name-zh").value.trim();
    const logoRaw = el("team-edit-logo-url").value.trim();
    const logoErr = validateLogoUrl(logoRaw);
    if (logoErr) return showToast(logoErr, "error");
    const reasonErr = validateReason(el("team-edit-reason").value);
    if (reasonErr) return showToast(reasonErr, "error");
    try {
      const res = await api.updateTeam(teamId, {
        name_zh: nameZhRaw === "" ? null : nameZhRaw,
        logo_url: logoRaw === "" ? null : logoRaw,
        reason: el("team-edit-reason").value.trim(),
      });
      showToast(`球队资料已更新（审计 ${res.audit_id}）`);
      await loadTeams();
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  el("team-mapping-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const teamId = el("team-edit-id").value;
    const provider = el("team-map-provider").value;
    const externalId = el("team-map-external-id").value.trim();
    const reasonErr = validateReason(el("team-map-reason").value);
    if (reasonErr) return showToast(reasonErr, "error");
    if (!externalId) return showToast("外部源队名/队 ID 不能为空", "error");
    try {
      const res = await api.upsertTeamMapping(teamId, {
        provider,
        provider_team_id: externalId,
        overwrite: el("team-map-overwrite").checked,
        reason: el("team-map-reason").value.trim(),
      });
      showToast(`映射操作完成：${res.status}（审计 ${res.audit_id}）`);
      await loadTeams();
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  // Result reviews
  for (const filterId of ["reviews-status-filter", "reviews-kind-filter"]) {
    el(filterId).addEventListener("change", () => void loadResultReviews());
  }
  el("reviews-refresh-btn").addEventListener("click", () => void loadResultReviews());
  el("review-editor-close").addEventListener("click", () => {
    setVisible(el("review-editor-card"), false);
  });
  el("review-detail-close").addEventListener("click", () => {
    setVisible(el("review-detail-card"), false);
  });
  el("review-editor-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const reviewId = el("review-edit-id").value.trim();
    if (!reviewId) return showToast("请先选择要关闭的复查记录", "error");
    const reason = el("review-edit-reason").value;
    const reasonErr = validateReason(reason);
    if (reasonErr) return showToast(reasonErr, "error");
    try {
      const res = await api.resolveResultReview(reviewId, { reason: reason.trim() });
      setVisible(el("review-editor-card"), false);
      showToast(`已关闭复查 ${res.review_id ?? reviewId}`);
      await loadResultReviews();
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  // Seasons
  el("seasons-league-filter").addEventListener("change", () => void loadLeagueSeasons());
  el("seasons-refresh-btn").addEventListener("click", () => void loadLeagueSeasons());
  el("season-editor-close").addEventListener("click", () => {
    setVisible(el("season-editor-card"), false);
  });
  el("season-editor-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const leagueId = el("season-edit-league-id").value;
    const seasonId = el("season-edit-season-id").value;
    const manualCompleted = el("season-edit-manual-completed").checked;
    const championRaw = el("season-edit-champion").value.trim();
    const confirmManualChampion = el("season-edit-confirm-manual-champion").checked;
    const reasonErr = validateReason(el("season-edit-reason").value);
    if (reasonErr) return showToast(reasonErr, "error");
    const championUnchangedNonManual =
      championRaw === originalSeasonChampionName &&
      originalSeasonChampionSource !== "manual" &&
      !confirmManualChampion;
    const championTeamName = championUnchangedNonManual
      ? undefined
      : (championRaw === "" ? null : championRaw);
    try {
      const res = await api.updateLeagueSeason(leagueId, seasonId, {
        manual_completed: manualCompleted,
        champion_team_name: championTeamName,
        reason: el("season-edit-reason").value.trim(),
      });
      setVisible(el("season-editor-card"), false);
      showToast(`赛季设置已保存：${res.league_id} ${res.season_id}（审计 ${res.audit_id}）`);
      await loadLeagueSeasons();
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  // Rebuilds
  el("rebuild-user-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const userId = el("rebuild-user-id").value.trim();
    if (!isValidUuid(userId)) return showToast("user_id 必须为 UUID v4", "error");
    try {
      const res = await api.rebuildUserStats(userId);
      const out = el("rebuild-user-result");
      out.textContent = JSON.stringify(res, null, 2);
      setVisible(out, true);
      showToast(`用户统计重建完成（审计 ${res.audit_id}）`);
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  el("rebuild-board").addEventListener("change", () => {
    const isWeek = el("rebuild-board").value === "week";
    setVisible(el("rebuild-period-row"), isWeek);
    el("rebuild-period-key").required = isWeek;
  });

  el("rebuild-rankings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const board = el("rebuild-board").value;
    const periodKey = el("rebuild-period-key").value.trim();
    const reason = el("rebuild-rankings-reason").value;
    const reasonErr = validateReason(reason);
    if (reasonErr) return showToast(reasonErr, "error");
    try {
      const res = await api.rebuildRankings({
        board,
        period_key: board === "week" ? periodKey : undefined,
        reason: reason.trim(),
      });
      const out = el("rebuild-rankings-result");
      out.textContent = JSON.stringify(res, null, 2);
      setVisible(out, true);
      showToast(`排行榜重建完成：${res.rebuilt_entry_count} 条（审计 ${res.audit_id}）`);
    } catch (err) {
      showToast(formatApiError(err), "error");
    }
  });

  // Match status control
  el("matches-refresh-btn").addEventListener("click", () => void loadMatches());
  for (const filterId of ["matches-league-filter", "matches-status-filter", "matches-window-filter"]) {
    el(filterId).addEventListener("change", () => void loadMatches());
  }
  el("matches-manual-only").addEventListener("change", () => void loadMatches());
  el("matches-q").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void loadMatches();
    }
  });
  el("mc-close").addEventListener("click", () => setVisible(el("match-control-card"), false));
  el("ma-close").addEventListener("click", () => setVisible(el("match-auto-card"), false));
  el("mc-status").addEventListener("change", () => updateMatchControlPreview());
  el("mc-kickoff").addEventListener("input", () => updateMatchControlPreview());
  el("mc-kickoff").addEventListener("change", () => updateMatchControlPreview());
  for (const btn of document.querySelectorAll(".quick-shift-btn")) {
    btn.addEventListener("click", () => {
      const shift = Number(btn.dataset.shift);
      const current = fromBeijingInputValue(el("mc-kickoff").value);
      const base = current ?? new Date();
      const next = new Date(base.getTime() + shift * 60_000);
      el("mc-kickoff").value = toBeijingInputValue(next.toISOString());
      updateMatchControlPreview();
    });
  }
  for (const btn of document.querySelectorAll(".reason-template-btn")) {
    btn.addEventListener("click", () => {
      el("mc-reason").value = btn.dataset.template ?? "";
    });
  }
  el("match-control-form").addEventListener("submit", (event) => void submitMatchControl(event));
  el("match-auto-form").addEventListener("submit", (event) => void submitMatchAuto(event));

  // Audit logs
  const auditFirstPage = { currentCursor: null, history: [], reset: true };
  for (const filterId of ["audit-action-filter", "audit-target-type-filter", "audit-limit-filter"]) {
    el(filterId).addEventListener("change", () => {
      // 请求成功后才提交新的分页状态，失败保留原游标与按钮
      void loadAuditLogs(auditFirstPage);
    });
  }
  el("audit-target-id-filter").addEventListener("input", () => {
    auditPager.reset();
    el("audit-prev-btn").disabled = true;
    el("audit-next-btn").disabled = true;
  });
  el("audit-refresh-btn").addEventListener("click", () => {
    void loadAuditLogs(auditFirstPage);
  });
  el("audit-prev-btn").addEventListener("click", () => {
    const prev = auditPager.planBack();
    if (prev) void loadAuditLogs(prev);
  });
  el("audit-next-btn").addEventListener("click", () => {
    const next = auditPager.planAdvance();
    if (next) void loadAuditLogs(next);
  });

  if (el("ops-refresh-btn")) {
    el("ops-refresh-btn").addEventListener("click", () => void loadOpsStatus());
    for (const btn of document.querySelectorAll(".ops-section-btn")) {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".ops-section-btn").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".ops-section").forEach((sec) => setVisible(sec, sec.id === `ops-section-${btn.dataset.opsSection}`));
      });
    }
    el("ops-command-form").addEventListener("submit", (event) => void submitOpsCommand(event));
    if (typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && currentTab === "ops") void loadOpsStatus();
      });
    }
    el("ops-probe-all-btn").addEventListener("click", () => void quickOpsCommand("probe", { node: "all" }));
    el("ops-set-mode-auto-btn").addEventListener("click", () => void quickOpsCommand("set_mode", { mode: "auto" }));
    el("ops-drill-btn").addEventListener("click", () => void quickOpsCommand("drill", { target: "C" }));
    el("ops-history-kind").addEventListener("change", () => {
      // 类别在请求成功后才生效，失败保留原列表
      opsHistoryUserPaged = true;
      void loadOpsHistory(el("ops-history-kind").value, null, false);
    });
    el("ops-history-next-btn").addEventListener("click", () => {
      if (!opsHistoryNextCursor) return;
      opsHistoryUserPaged = true;
      void loadOpsHistory(opsHistoryKind, opsHistoryNextCursor);
    });
    el("ops-history-prev-btn").addEventListener("click", () => {
      if (opsHistoryCursors.length <= 1) return;
      // 先按候选游标栈加载，成功后才回退，失败保留原分页状态
      opsHistoryUserPaged = true;
      const prev = opsHistoryCursors[opsHistoryCursors.length - 2];
      void loadOpsHistory(opsHistoryKind, prev, false);
    });
  }
}

async function quickOpsCommand(action, params) {
  if (!opsLastStatus) return;
  if (!window.confirm(`确认执行 ${action}？\n参数：${JSON.stringify(params)}\n影响范围：${action === "drill" ? "切换采集主节点到 C，持续 10 分钟" : action === "set_mode" ? "调整主备选路偏好" : "触发受控运维探测"}。操作者与时间由后端记录。`)) return;
  const session = adminSessionGeneration;
  const pollGen = opsCommandPollGeneration;
  const commandId = generateCommandId();
  try {
    const result = await api.submitOpsCommand({
      command_id: commandId,
      expected_version: opsLastStatus.config.version,
      action,
      params,
      reason: "管理后台受控操作",
      confirmed: true,
    });
    if (session !== adminSessionGeneration || pollGen !== opsCommandPollGeneration) return;
    showToast(`命令已提交：${result.command_id}`);
    void pollOpsCommand(result.command_id, 0, pollGen, session);
  } catch (err) {
    if (session !== adminSessionGeneration || pollGen !== opsCommandPollGeneration) return;
    showToast(formatApiError(err), "error");
  }
}


function stopOpsPolling() {
  if (opsPollTimer !== null) {
    clearInterval(opsPollTimer);
    opsPollTimer = null;
  }
  // 命令轮询、状态与历史请求一并作废：离开页面或退出后旧响应不得回填
  opsCommandPollGeneration += 1;
  opsRequestSerial += 1;
  opsHistoryRequestSerial += 1;
  opsHistoryBusy = false;
}

function startOpsPolling() {
  stopOpsPolling();
  opsHistoryUserPaged = false;
  opsPollTimer = setInterval(() => {
    if (document.hidden || currentTab !== "ops") return;
    void loadOpsStatus();
  }, 15_000);
}

async function loadOpsStatus() {
  const serial = ++opsRequestSerial;
  const session = adminSessionGeneration;
  const errorBox = el("ops-error");
  try {
    const status = await api.getOpsStatus();
    if (serial !== opsRequestSerial || session !== adminSessionGeneration) return;
    opsLastStatus = status;
    setVisible(errorBox, false);
    el("ops-updated-at").textContent = `更新于 ${formatReviewCreatedAt(status.server_now)}`;
    el("ops-overview-route").textContent = `当前主节点：${status.route.active_node} · 模式：${status.route.mode} · epoch ${status.route.epoch} · 配置 v${status.config.version}`;
    el("ops-overview-json").textContent = JSON.stringify(status, null, 2);
    const nodesGrid = el("ops-nodes-grid");
    while (nodesGrid.firstChild) nodesGrid.removeChild(nodesGrid.firstChild);
    for (const node of status.nodes || []) {
      const row = document.createElement("p");
      row.textContent = `${node.node} · ${node.role} · 健康：${node.health} · 心跳：${formatReviewCreatedAt(node.heartbeat_at)} · 构建：${node.build ?? "—"}`;
      nodesGrid.appendChild(row);
    }
    if (!opsHistoryBusy && !opsHistoryUserPaged && opsHistoryCursors.length <= 1) {
      void loadOpsHistory(opsHistoryKind, null, false);
    }
    el("ops-notify-json").textContent = JSON.stringify({ events: status.events, deliveries: status.deliveries }, null, 2);
    el("ops-backup-grid").textContent = JSON.stringify(status.backups, null, 2);
    el("ops-config-json").textContent = JSON.stringify({ config: status.config, keys: status.keys }, null, 2);
  } catch (err) {
    if (serial !== opsRequestSerial || session !== adminSessionGeneration) return;
    errorBox.textContent = `加载失败（保留上次数据）：${formatApiError(err)}`;
    setVisible(errorBox, true);
  }
}

function planOpsHistoryCursors(cursor, pushCursor) {
  const nextCursors = opsHistoryCursors.slice();
  if (pushCursor) {
    nextCursors.push(cursor);
    return nextCursors;
  }
  // 不推栈：cursor 为 null 表示回到第一页，否则是上一页
  if (cursor === null) {
    nextCursors.length = 0;
    nextCursors.push(null);
    return nextCursors;
  }
  if (nextCursors.length > 1) nextCursors.pop();
  return nextCursors;
}

async function loadOpsHistory(kind, cursor, pushCursor = true) {
  const serial = ++opsHistoryRequestSerial;
  const session = adminSessionGeneration;
  const targetKind = kind || opsHistoryKind;
  const nextCursors = planOpsHistoryCursors(cursor, pushCursor);
  opsHistoryBusy = true;
  try {
    const data = await api.getOpsHistory({ kind: targetKind, limit: 20, ...(cursor ? { cursor } : {}) });
    // 只有仍是最新请求、且属于当前登录会话时才一次性提交
    if (serial !== opsHistoryRequestSerial || session !== adminSessionGeneration) return;
    opsHistoryKind = targetKind;
    opsHistoryCursors.length = 0;
    opsHistoryCursors.push(...nextCursors);
    opsHistoryNextCursor = data.next_cursor || null;
    el("ops-history-json").textContent = JSON.stringify(data, null, 2);
    el("ops-history-prev-btn").disabled = opsHistoryCursors.length <= 1;
    el("ops-history-next-btn").disabled = !opsHistoryNextCursor;
    if (targetKind === "command") el("ops-commands-json").textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    if (serial !== opsHistoryRequestSerial || session !== adminSessionGeneration) return;
    // 失败保留原类别/数据/按钮/游标，错误单独提示
    const kindSelect = el("ops-history-kind");
    if (kindSelect) kindSelect.value = opsHistoryKind;
    showToast(`运维历史加载失败（保留上次数据）：${formatApiError(err)}`, "error");
  } finally {
    if (serial === opsHistoryRequestSerial) opsHistoryBusy = false;
  }
}

async function submitOpsCommand(event) {
  event.preventDefault();
  if (!opsLastStatus) return showToast("请先刷新状态", "error");
  if (!el("ops-command-confirm").checked) return showToast("请先确认影响范围", "error");
  const reason = el("ops-command-reason").value.trim();
  const reasonErr = validateReason(reason, "原因");
  if (reasonErr) return showToast(reasonErr, "error");
  let params;
  try {
    params = JSON.parse(el("ops-command-params").value || "{}");
  } catch {
    return showToast("params 必须是合法 JSON", "error");
  }
  const session = adminSessionGeneration;
  const pollGen = opsCommandPollGeneration;
  const commandId = generateCommandId();
  try {
    const result = await api.submitOpsCommand({
      command_id: commandId,
      expected_version: opsLastStatus.config.version,
      action: el("ops-command-action").value,
      params,
      reason,
      confirmed: true,
    });
    if (session !== adminSessionGeneration || pollGen !== opsCommandPollGeneration) return;
    showToast(`命令已提交：${result.command_id}`);
    el("ops-command-confirm").checked = false;
    void pollOpsCommand(result.command_id, 0, pollGen, session);
    void loadOpsStatus();
  } catch (err) {
    if (session !== adminSessionGeneration || pollGen !== opsCommandPollGeneration) return;
    showToast(formatApiError(err), "error");
  }
}

async function pollOpsCommand(commandId, attempts, generation = opsCommandPollGeneration, session = adminSessionGeneration) {
  if (session !== adminSessionGeneration || generation !== opsCommandPollGeneration) return;
  if (attempts >= 30) {
    showToast("命令仍在执行，已停止轮询；可稍后在历史记录查看结果", "error");
    return;
  }
  try {
    const result = await api.getOpsCommand(commandId);
    if (session !== adminSessionGeneration || generation !== opsCommandPollGeneration) return;
    if (result.status === "pending" || result.status === "running") {
      setTimeout(() => void pollOpsCommand(commandId, attempts + 1, generation, session), 2000);
      return;
    }
    showToast(`命令 ${commandId}：${result.status}`);
    void loadOpsStatus();
  } catch (err) {
    if (session !== adminSessionGeneration || generation !== opsCommandPollGeneration) return;
    if (err && (err.status === 401 || err.status === 403)) {
      stopOpsPolling();
      showLoginView(formatApiError(err));
      return;
    }
    setTimeout(() => void pollOpsCommand(commandId, attempts + 1, generation, session), 2000);
  }
}

async function bootstrap() {
  populateStaticSelects();
  bindEvents();
  const storedToken = readStoredToken(window.sessionStorage);
  if (!storedToken) {
    showLoginView();
    return;
  }
  try {
    const admin = await api.getMe();
    showDashboardView(admin);
    switchTab(currentTab);
  } catch (err) {
    writeStoredToken(window.sessionStorage, null);
    showLoginView(formatApiError(err));
  }
}

void bootstrap();
