const { computeFreshnessClient, serverClockOffsetMs } = require("../../utils/freshness.js");
const { createMatchSnapshotStore, resolveMatchSnapshot, snapshotOf } = require("../../utils/match-snapshot.js");
const { headerHeight, headerMetrics } = require("../../utils/ui-layout.js");
const { getLeagueLogo } = require("../../utils/logo-registry.js");
const { presentTeam } = require("../../utils/team-presentation.js");
const { resolveNickname, truncateNickname } = require("../../utils/nickname.js");
const { listMatches } = require("../../services/matches.js");
const { getLeagueStatus } = require("../../services/leagues.js");
const { resolveDefaultLeagueFromStatus } = require("../../utils/matches-default-league.js");
const { createUuidV4, submitPrediction } = require("../../services/predictions.js");
const { COPY: CROWD_COPY } = require("../../utils/crowd-copy.js");
const { formatRound, formatLiveLabel, formatScoreLine, formatLeagueName, pickDisplayScore } = require("../../utils/match-presentation.js");
const { buildCardState } = require("../../utils/match-card-state.js");
const { currentSeasonId } = require("../../utils/rankings-view-model.js");
const { formatLevelSeasonLabel } = require("../../utils/level-season.js");
const { getLoginGeneration, onAuthRestored } = require("../../services/auth.js");
const { readAuthUserId } = require("../../utils/auth-storage.js");
const { markPredictionsDirty } = require("../../utils/predictions-dirty.js");

const LEAGUES = [
  { id: "premier_league", name: "英超" },
  { id: "la_liga", name: "西甲" },
  { id: "serie_a", name: "意甲" },
  { id: "bundesliga", name: "德甲" },
  { id: "ligue_1", name: "法甲" },
  { id: "chinese_super_league", name: "中超" },
  { id: "champions_league", name: "欧冠" },
];
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const scope = (league, date, matchId) => `${league}:${date}:${matchId}`;
const pad = (n) => (n < 10 ? `0${n}` : String(n));
const DAY_MS = 24 * 60 * 60 * 1000;
const LEAGUE_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;

function formatSummarySeasonLabel(seasonId) {
  const match = /^(\d{4})_(\d{4})$/.exec(seasonId || "");
  return match ? `${match[1]}/${match[2]}` : (seasonId || "");
}

function currentLoginGeneration() {
  if (typeof getLoginGeneration !== "function") return 0;
  const value = getLoginGeneration();
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function beijingParts(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return null;
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  return { year, month, day, hour, minute, key: `${year}-${pad(month)}-${pad(day)}` };
}

// 日期条开放范围：今天 - 11 天 到 今天 + 11 天（共 23 个日期），默认选中并定位到今天。
// 要改开放范围只需改这三个常量；verify-home-migration.py 会校验 DATE_SPAN_DAYS 等于 23。
const DATE_PAST_DAYS = 11;
const DATE_FUTURE_DAYS = 11;
const DATE_SPAN_DAYS = 23;

function buildDates(anchor) {
  const dates = [];
  const parts = beijingParts(anchor);
  if (!parts) return dates;
  const start = Date.UTC(parts.year, parts.month - 1, parts.day, 4, 0, 0);
  for (let offset = -DATE_PAST_DAYS; offset <= DATE_FUTURE_DAYS; offset += 1) {
    const date = new Date(start + offset * DAY_MS);
    const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
    const key = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
    const label = offset === -1 ? "昨天" : offset === 0 ? "今天" : offset === 1 ? "明天" : WEEKDAYS[shifted.getUTCDay()];
    dates.push({ key, label, day: key.slice(-2) });
  }
  return dates;
}

function todayKeyFromDates(dates, fallbackAnchor) {
  const todayItem = Array.isArray(dates) ? dates.find((item) => item.label === "今天") : null;
  if (todayItem && todayItem.key) return todayItem.key;
  const parts = beijingParts(fallbackAnchor);
  return parts ? parts.key : "";
}

function markMyPredictionsDirty() {
  markPredictionsDirty({ userId: readAuthUserId() });
}

function dayBounds(key) {
  const start = new Date(`${key}T00:00:00+08:00`);
  return {
    from: start.toISOString(),
    to: new Date(start.getTime() + DAY_MS).toISOString(),
  };
}

function buildHintText({ selectedDate, todayKey, openCount, doneCount, hasMore }) {
  let dateLabel = "今天";
  if (selectedDate !== todayKey) {
    const parts = String(selectedDate || "").split("-");
    dateLabel = `${Number(parts[1])} 月 ${Number(parts[2])} 日`;
  }
  const plus = hasMore ? "+" : "";
  const suffix = hasMore ? "（继续加载可看全部）" : "";
  return `${dateLabel} · 待预测 ${openCount}${plus} 场 · 已预测 ${doneCount}${plus} 场${suffix}`;
}

function daysBetweenBeijingDates(from, to) {
  const start = beijingParts(from);
  const end = beijingParts(to);
  if (!start || !end) return null;
  const startDay = Date.UTC(start.year, start.month - 1, start.day);
  const endDay = Date.UTC(end.year, end.month - 1, end.day);
  return Math.max(0, Math.round((endDay - startDay) / DAY_MS));
}

function hasUsablePrediction(prediction) {
  if (prediction == null || typeof prediction !== "object") return false;
  const home = prediction.pred_home_score !== undefined ? prediction.pred_home_score : prediction.home;
  const away = prediction.pred_away_score !== undefined ? prediction.pred_away_score : prediction.away;
  return home != null && away != null;
}

function isPendingSyncRecord(prediction) {
  return Boolean(prediction && typeof prediction === "object" && prediction.pendingSync === true);
}

function matchesLoginGeneration(record, loginGeneration) {
  if (!record || typeof record !== "object") return true;
  const recordGen = typeof record.loginGeneration === "number"
    ? record.loginGeneration
    : (typeof record.generation === "number" ? record.generation : undefined);
  return recordGen === undefined || recordGen === loginGeneration;
}

function resolveSubmitted(item, localSubmitted, loginGeneration) {
  if (hasUsablePrediction(item && item.my_prediction)) return item.my_prediction;
  if (item && item.can_predict_reason === "AUTH_REQUIRED") return null;
  if (localSubmitted && matchesLoginGeneration(localSubmitted, loginGeneration)) {
    if (hasUsablePrediction(localSubmitted)) return localSubmitted;
    if (isPendingSyncRecord(localSubmitted)) return localSubmitted;
  }
  if (item && item.can_predict_reason === "ALREADY_SUBMITTED") {
    return { pendingSync: true, loginGeneration };
  }
  return null;
}

function listCounts(items) {
  return {
    openCount: items.filter((entry) => entry.showPredict).length,
    doneCount: items.filter((entry) => entry.uiState === "submitted_locked" || entry.can_predict_reason === "ALREADY_SUBMITTED").length,
  };
}

function upcomingMatchInfo(item, now, dates) {
  if (!item || !item.kickoff_at) return null;
  const parts = beijingParts(item.kickoff_at);
  if (!parts) return null;
  const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const label = `${parts.month}月${parts.day}日（${WEEKDAYS[weekday]}）`;
  const daysUntil = daysBetweenBeijingDates(now, item.kickoff_at);
  const inDateStrip = Array.isArray(dates) && dates.some((date) => date.key === parts.key);
  return {
    date: parts.key,
    label,
    daysUntil,
    inDateStrip,
    displayText: inDateStrip
      ? `跳到下一轮比赛日：${label}→`
      : `距下一轮比赛日还有 ${daysUntil} 天（${parts.month}月${parts.day}日）`,
  };
}

function resolveHeaderLayout() {
  if (typeof headerMetrics === "function") {
    return headerMetrics();
  }
  const totalHeight = typeof headerHeight === "function" ? headerHeight() : 88;
  return {
    top: Math.max(24, totalHeight - 40),
    height: 32,
    totalHeight,
    rightReserve: 108,
  };
}

const INITIAL_HEADER = resolveHeaderLayout();

Page({
  data: {
    headerHeight: INITIAL_HEADER.totalHeight,
    headerTop: INITIAL_HEADER.top,
    headerCapsuleHeight: INITIAL_HEADER.height,
    headerRightReserve: INITIAL_HEADER.rightReserve,
    avatarText: "球",
    state: "loading", items: [], errorMessage: "", hasMore: false, nextCursor: null, loadingMore: false, refreshing: false, nickname: "",
    leagues: [], leagueStatusById: {}, selectedLeague: "premier_league", dates: [], selectedDate: "", dateScrollIntoView: "", nextMatch: null, offseasonInfo: null, emptyIsBreak: false, openCount: 0, doneCount: 0, hintText: "", recentScore: null, levelSeasonLabel: "", submitErrors: {},
    scrollIntoView: "", resultsTransition: "results-enter", listInteractive: false,
  },
  drafts: {}, uiStates: {}, submittedMap: {}, idempotencyKeys: {}, lastPayloads: {}, submitErrorMap: {}, leagueStatusCache: null, requestSerial: 0, statusSerial: 0, listSeq: 0, queryEpoch: 0, loginGeneration: undefined, reloadTimer: null, scrollTimer: null, snapshotStore: null, eligibilityMap: null, pendingLockFollowups: null, activeSubmits: null, pendingRetries: null, activeFirstPage: null, unloaded: false, itemsQueryKey: null, listRound: null,

  onLoad() {
    // 兜底初始化：uiStates/drafts 等只依赖 Page 顶层字段，首次进入页面时
    // rememberLoginGeneration 走非重置分支不会初始化它们，部分基础库下会为 undefined
    this.unloaded = false;
    this.uiStates = this.uiStates || {};
    this.drafts = this.drafts || {};
    this.submittedMap = this.submittedMap || {};
    this.idempotencyKeys = this.idempotencyKeys || {};
    this.lastPayloads = this.lastPayloads || {};
    this.submitErrorMap = this.submitErrorMap || {};
    this.eligibilityMap = new Map();
    this.pendingLockFollowups = new Map();
    this.activeSubmits = new Map();
    this.pendingRetries = new Map();
    this.activeFirstPage = null;
    const now = new Date();
    const dates = buildDates(now);
    const todayKey = todayKeyFromDates(dates, now);
    const levelSeasonLabel = formatLevelSeasonLabel(currentSeasonId(now.toISOString()));
    this.setData({
      dates,
      selectedDate: todayKey,
      dateScrollIntoView: todayKey ? `date-${todayKey}` : "",
      leagues: LEAGUES.map((item) => ({ ...item, logo: getLeagueLogo(item.id) })),
      nickname: truncateNickname(resolveNickname()),
      avatarText: Array.from(resolveNickname())[0] || "球",
      levelSeasonLabel,
    });
    this.initialized = true;
    this.hasShown = false;
    this.needsDefaultLeague = true;
    if (typeof this.unsubscribeAuthRestored === "function") {
      this.unsubscribeAuthRestored();
      this.unsubscribeAuthRestored = null;
    }
    if (typeof onAuthRestored === "function") {
      this.unsubscribeAuthRestored = onAuthRestored(() => {
        if (!this.initialized) return;
        this.clearReloadTimer();
        return this.loadFirstPage();
      });
    }
    this.loadFirstPage(true);
  },

  syncHeaderDatesAndSeason() {
    const now = new Date();
    const today = beijingParts(now);
    if (today && this.leagueStatusCache && this.leagueStatusCache.dayKey !== today.key) {
      this.leagueStatusCache = null;
    }
    const nextSeasonLabel = formatLevelSeasonLabel(currentSeasonId(now.toISOString()));
    const currentDates = Array.isArray(this.data.dates) ? this.data.dates : [];
    const currentToday = currentDates.find((item) => item.label === "今天");
    const previousTodayKey = currentToday ? currentToday.key : "";
    const patch = {};
    if (today && (currentDates.length === 0 || previousTodayKey !== today.key)) {
      const dates = buildDates(now);
      const nextTodayKey = todayKeyFromDates(dates, now);
      const currentSelected = this.data.selectedDate;
      const stillValid = dates.some((item) => item.key === currentSelected);
      patch.dates = dates;
      if (!currentSelected || currentSelected === previousTodayKey || !stillValid) {
        patch.selectedDate = nextTodayKey;
        patch.dateScrollIntoView = nextTodayKey ? `date-${nextTodayKey}` : "";
      }
    }
    if (nextSeasonLabel !== this.data.levelSeasonLabel) {
      patch.levelSeasonLabel = nextSeasonLabel;
    }
    if (Object.keys(patch).length > 0) {
      this.setData(patch);
    }
  },

  clearReloadTimer() {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
  },

  clearScrollTimer() {
    if (this.scrollTimer) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
  },

  clearTimers() {
    this.clearReloadTimer();
    this.clearScrollTimer();
  },

  rememberLoginGeneration() {
    const generation = currentLoginGeneration();
    if (this.loginGeneration === generation) return generation;
    if (this.loginGeneration !== undefined) {
      this.submittedMap = {};
      this.uiStates = {};
      this.drafts = {};
      this.idempotencyKeys = {};
      this.lastPayloads = {};
      this.submitErrorMap = {};
      this.leagueStatusCache = null;
      this.snapshotStore = null;
      this.queryEpoch = (this.queryEpoch || 0) + 1;
      this.activeFirstPage = null;
      this.clearEligibilityTracking();
      this.clearActiveSubmits();
      this.clearPendingRetry();
      this.itemsQueryKey = null;
      this.listRound = null;
      this.setData({
        items: [],
        submitErrors: {},
        loadingMore: false,
        hasMore: false,
        nextCursor: null,
        listInteractive: false,
      });
    }
    this.loginGeneration = generation;
    return generation;
  },

  handleStaleLoginGeneration(loginGeneration) {
    if (loginGeneration === currentLoginGeneration()) return null;
    if (this.loginGeneration !== currentLoginGeneration()) return this.loadFirstPage();
    return Promise.resolve();
  },

  currentQueryKey() {
    return `${this.data.selectedLeague}:${this.data.selectedDate}`;
  },

  isStaleLoginGeneration() {
    if (this.loginGeneration === undefined) return false;
    return this.loginGeneration !== currentLoginGeneration();
  },

  findListItem(matchId) {
    if (!matchId) return null;
    const items = Array.isArray(this.data.items) ? this.data.items : [];
    return items.find((entry) => entry && entry.match_id === matchId) || null;
  },

  resolveInteractiveItem(matchId) {
    if (!matchId) return null;
    const queryKey = this.currentQueryKey();
    if (this.data.state !== "list") return null;
    if (this.data.listInteractive !== true) return null;
    if (this.itemsQueryKey !== queryKey) return null;
    if (this.isStaleLoginGeneration()) return null;
    const item = this.findListItem(matchId);
    if (!item || item.isProvisional) return null;
    return {
      item,
      queryKey,
      key: scope(this.data.selectedLeague, this.data.selectedDate, matchId),
    };
  },

  displayRawFromRound(round) {
    if (!round) return [];
    const result = [];
    const seen = new Set();
    (round.confirmedOrder || []).forEach((id) => {
      const item = round.confirmedById && round.confirmedById[id];
      if (item && !seen.has(id)) {
        seen.add(id);
        result.push(item);
      }
    });
    (round.provisionalOrder || []).forEach((id) => {
      const item = round.provisionalById && round.provisionalById[id];
      if (item && !seen.has(id)) {
        seen.add(id);
        result.push(item);
      }
    });
    return result;
  },

  /** R2-02：从本轮原始行统一生成展示卡片；已确认在前、暂存行在后且禁用编辑。 */
  renderRoundList(round, hasMore) {
    const displayRaw = [];
    const provisionalIds = new Set();
    (round.confirmedOrder || []).forEach((id) => {
      const item = round.confirmedById && round.confirmedById[id];
      if (item) displayRaw.push(item);
    });
    if (hasMore) {
      (round.provisionalOrder || []).forEach((id) => {
        if (round.confirmedById && round.confirmedById[id]) return;
        const item = round.provisionalById && round.provisionalById[id];
        if (!item) return;
        provisionalIds.add(id);
        displayRaw.push(item);
      });
    }
    const items = displayRaw.map((rawItem) => {
      const decorated = this.decorateItem(Object.assign({}, rawItem));
      const provisional = provisionalIds.has(rawItem.match_id);
      return Object.assign({}, decorated, {
        isProvisional: provisional,
        editorVisible: provisional ? false : decorated.editorVisible,
      });
    });
    return { items };
  },

  applyListFailure(message, firstPage, queryKey, loginGeneration, request = null) {
    if (request && request.firstPageToken && this.activeFirstPage === request.firstPageToken) {
      this.activeFirstPage = null;
    }
    if (this.unloaded) return;
    const expectedQuery = queryKey || this.currentQueryKey();
    const expectedGen = Number.isFinite(loginGeneration) ? loginGeneration : currentLoginGeneration();
    const isCurrentRound = (
      (!request || !Number.isFinite(request.serial) || request.serial === this.requestSerial) &&
      expectedQuery === this.currentQueryKey() &&
      expectedGen === currentLoginGeneration()
    );
    if (firstPage && isCurrentRound) {
      this.clearPendingLockFollowups(expectedQuery, expectedGen);
    }
    if (!firstPage) {
      this.setData({ errorMessage: message, loadingMore: false, refreshing: false });
      return;
    }
    this.clearTimers();
    this.clearFreshnessTimer();
    this.setData({
      state: "error",
      errorMessage: message,
      loadingMore: false,
      refreshing: false,
      nextMatch: null,
      offseasonInfo: null,
      emptyIsBreak: false,
      openCount: 0,
      doneCount: 0,
      hintText: "",
      hasMore: false,
      nextCursor: null,
      listInteractive: false,
    });
  },

  nextListSeq() {
    this.listSeq = (this.listSeq || 0) + 1;
    return this.listSeq;
  },

  getEligibilityMap() {
    if (!(this.eligibilityMap instanceof Map)) this.eligibilityMap = new Map();
    return this.eligibilityMap;
  },

  eligibilityKey(loginGeneration, scopedMatchKey) {
    const gen = Number.isFinite(loginGeneration) ? loginGeneration : currentLoginGeneration();
    return `${gen}|${scopedMatchKey}`;
  },

  getActiveSubmits() {
    if (!(this.activeSubmits instanceof Map)) this.activeSubmits = new Map();
    return this.activeSubmits;
  },

  clearActiveSubmits() {
    if (this.activeSubmits instanceof Map) this.activeSubmits.clear();
  },

  getPendingRetries() {
    if (!(this.pendingRetries instanceof Map)) this.pendingRetries = new Map();
    return this.pendingRetries;
  },

  setPendingRetry(loginGeneration, key, entry) {
    if (!key || !entry) return;
    this.getPendingRetries().set(this.eligibilityKey(loginGeneration, key), {
      home: entry.home,
      away: entry.away,
      error: entry.error || "",
    });
  },

  getPendingRetry(loginGeneration, key) {
    if (!key || !(this.pendingRetries instanceof Map)) return null;
    return this.pendingRetries.get(this.eligibilityKey(loginGeneration, key)) || null;
  },

  clearPendingRetry(loginGeneration, key) {
    if (!(this.pendingRetries instanceof Map)) return;
    if (key === undefined) {
      this.pendingRetries.clear();
      return;
    }
    this.pendingRetries.delete(this.eligibilityKey(loginGeneration, key));
  },

  getPendingLockFollowups() {
    if (!(this.pendingLockFollowups instanceof Map)) this.pendingLockFollowups = new Map();
    return this.pendingLockFollowups;
  },

  queueLockFollowup(loginGeneration, queryKey, matchId, requirement = null) {
    const map = this.getPendingLockFollowups();
    const taskKey = `${loginGeneration}|${queryKey}`;
    let entry = map.get(taskKey);
    if (!entry) {
      entry = { loginGeneration, queryKey, byId: new Map(), matchIds: new Set() };
      map.set(taskKey, entry);
    }
    const prev = entry.byId.get(matchId) || {};
    const hasExplicitNeed = Boolean(
      requirement &&
      (requirement.needsEligibility !== undefined ||
        requirement.needsPrediction !== undefined ||
        requirement.needsSyncAfterSubmit !== undefined)
    );
    const next = {
      needsEligibility: Boolean(prev.needsEligibility || (hasExplicitNeed ? requirement.needsEligibility : true)),
      needsPrediction: Boolean(prev.needsPrediction || (requirement && requirement.needsPrediction)),
      needsSyncAfterSubmit: Boolean(prev.needsSyncAfterSubmit || (requirement && requirement.needsSyncAfterSubmit)),
      minSeq: Math.max(prev.minSeq || 0, (requirement && requirement.minSeq) || 0),
    };
    entry.byId.set(matchId, next);
    entry.matchIds.add(matchId);
  },

  removePendingLockFollowupId(loginGeneration, queryKey, matchId) {
    if (!(this.pendingLockFollowups instanceof Map)) return;
    const taskKey = `${loginGeneration}|${queryKey}`;
    const entry = this.pendingLockFollowups.get(taskKey);
    if (!entry) return;
    entry.byId.delete(matchId);
    entry.matchIds.delete(matchId);
    if (entry.matchIds.size === 0) {
      this.pendingLockFollowups.delete(taskKey);
    }
  },

  reconcilePendingFollowupEvidence(loginGeneration, queryKey, matchId, incomingSeq, rawItem, isOlder) {
    if (!(this.pendingLockFollowups instanceof Map)) return;
    const taskKey = `${loginGeneration}|${queryKey}`;
    const entry = this.pendingLockFollowups.get(taskKey);
    if (!entry) return;
    const req = entry.byId.get(matchId);
    if (!req) return;
    const hasPrediction = hasUsablePrediction(rawItem && rawItem.my_prediction);
    if (req.needsPrediction && hasPrediction) {
      req.needsPrediction = false;
    }
    if (!isOlder) {
      if (req.needsEligibility && incomingSeq >= (req.minSeq || 0)) {
        req.needsEligibility = false;
      }
      if (req.needsSyncAfterSubmit && (hasPrediction || incomingSeq >= (req.minSeq || 0))) {
        req.needsSyncAfterSubmit = false;
      }
    }
    if (!req.needsEligibility && !req.needsPrediction && !req.needsSyncAfterSubmit) {
      this.removePendingLockFollowupId(loginGeneration, queryKey, matchId);
    }
  },

  clearPendingLockFollowups(queryKey, loginGeneration) {
    if (!(this.pendingLockFollowups instanceof Map)) return;
    if (queryKey === undefined) {
      this.pendingLockFollowups.clear();
      return;
    }
    const gen = Number.isFinite(loginGeneration) ? loginGeneration : currentLoginGeneration();
    this.pendingLockFollowups.delete(`${gen}|${queryKey}`);
  },

  clearEligibilityTracking() {
    if (this.eligibilityMap instanceof Map) this.eligibilityMap.clear();
    if (this.pendingLockFollowups instanceof Map) this.pendingLockFollowups.clear();
  },

  takePendingLockFollowup(loginGeneration, queryKey, expectedSerial) {
    if (this.unloaded) return null;
    if (expectedSerial !== this.requestSerial) return null;
    if (queryKey !== this.currentQueryKey() || this.itemsQueryKey !== queryKey) return null;
    if (loginGeneration !== currentLoginGeneration()) return null;
    if (this.data.refreshing === true) return null;
    const map = this.getPendingLockFollowups();
    const taskKey = `${loginGeneration}|${queryKey}`;
    const entry = map.get(taskKey);
    if (!entry) return null;
    map.delete(taskKey);
    return entry.matchIds;
  },

  isItemOpenForPrediction(item, key) {
    if (!item || !item.showPredict) return false;
    if (item.pendingEligibilityVerify === true) return false;
    if (item.can_predict === false || item.is_prediction_closed === true || item.can_predict_reason === "CLOSED") {
      return false;
    }
    const accepted = this.getEligibilityMap().get(this.eligibilityKey(currentLoginGeneration(), key));
    if (accepted && (accepted.pendingVerify === true || accepted.can_predict === false || accepted.is_prediction_closed === true || accepted.can_predict_reason === "CLOSED")) {
      return false;
    }
    return true;
  },

  isDisplayingMatchScope(queryKey, matchId, loginGeneration) {
    if (this.unloaded) return false;
    if (loginGeneration !== currentLoginGeneration()) return false;
    if (this.data.state !== "list") return false;
    if (this.currentQueryKey() !== queryKey || this.itemsQueryKey !== queryKey) return false;
    return Boolean(this.findListItem(matchId));
  },

  rerenderDisplayedScope(queryKey, loginGeneration) {
    const round = this.listRound;
    const validRound = Boolean(round && round.queryKey === queryKey && round.loginGeneration === loginGeneration);
    if (validRound) {
      const { items } = this.renderRoundList(round, this.data.hasMore === true);
      this.applyDisplayedListItems(items, this.data.hasMore);
      return;
    }
    this.refreshItems();
  },

  applyDisplayedListItems(items, hasMore = this.data.hasMore) {
    const { openCount, doneCount } = listCounts(items);
    const today = beijingParts();
    this.setData({
      items,
      openCount,
      doneCount,
      hintText: buildHintText({
        selectedDate: this.data.selectedDate,
        todayKey: today ? today.key : "",
        openCount,
        doneCount,
        hasMore: Boolean(hasMore),
      }),
    });
    return { openCount, doneCount };
  },

  getSnapshotStore() {
    if (!this.snapshotStore) this.snapshotStore = createMatchSnapshotStore();
    return this.snapshotStore;
  },

  // 按查询条件、比赛 ID 和请求代次合并同一场比赛的响应：
  // 倒退或直播观测丢失时保留整组旧快照，资格/取消提示/封盘字段仍取新响应。
  mergeSnapshotItem(rawItem, options = {}) {
    const store = this.getSnapshotStore();
    const queryKey = options.queryKey || this.currentQueryKey();
    const requestSerial = Number.isFinite(options.requestSerial) ? options.requestSerial : this.requestSerial;
    const snapshotSerial = Number.isFinite(options.listSeq) ? options.listSeq : requestSerial;
    const replace = options.replace !== false;
    const previousItem = options.previousItem || null;
    const cached = rawItem && rawItem.match_id ? store.get(queryKey, rawItem.match_id) : null;
    const newerEntry = Boolean(cached && store.hasNewer(queryKey, rawItem.match_id, snapshotSerial));
    const previous = cached ? cached.snapshot : (previousItem ? snapshotOf(previousItem) : null);
    let item;
    let regressed;
    if (newerEntry) {
      // 展示中的快照来自更新代次：旧响应只能补非观测字段
      item = Object.assign({}, rawItem, cached.snapshot);
      regressed = true;
    } else {
      ({ item, regressed } = resolveMatchSnapshot(previous, rawItem));
    }
    let offset;
    if (regressed) {
      offset = cached && Number.isFinite(cached.offset)
        ? cached.offset
        : (previousItem && Number.isFinite(previousItem._serverOffset)
          ? previousItem._serverOffset
          : serverClockOffsetMs(item.server_now, Date.now()));
    } else if (!replace && previousItem && Number.isFinite(previousItem._serverOffset)) {
      offset = previousItem._serverOffset;
    } else {
      offset = serverClockOffsetMs(item.server_now, Date.now());
    }
    if (!newerEntry && options.skipSnapshotSave !== true && rawItem && rawItem.match_id) {
      store.save(queryKey, rawItem.match_id, { snapshot: snapshotOf(item), serial: snapshotSerial, offset });
    }
    return { item, offset, regressed };
  },

  /** 首屏、续页、静默共用：先按作用域校验单调序号，再决定资格与快照。 */
  mergeListRowWithSeq(rawItem, options = {}) {
    const id = rawItem && rawItem.match_id;
    if (!id) return { adopted: false, item: options.previousItem || null };
    const queryKey = options.queryKey || this.currentQueryKey();
    const loginGeneration = Number.isFinite(options.loginGeneration) ? options.loginGeneration : currentLoginGeneration();
    const requestSerial = Number.isFinite(options.requestSerial) ? options.requestSerial : this.requestSerial;
    const replace = options.replace !== false;
    const isSilent = options.isSilent === true;
    const previousItem = options.previousItem || null;
    const incomingSeq = Number.isFinite(options.listSeq) ? options.listSeq : 0;
    const eKey = this.eligibilityKey(loginGeneration, `${queryKey}:${id}`);
    const map = this.getEligibilityMap();
    const accepted = map.get(eKey) || null;
    const isOlder = Boolean(accepted && incomingSeq > 0 && incomingSeq < accepted.seq);

    if (isOlder) {
      if (isSilent) {
        return { adopted: false, item: previousItem };
      }
      if (incomingSeq > 0) {
        this.reconcilePendingFollowupEvidence(loginGeneration, queryKey, id, incomingSeq, rawItem, true);
      }
      if (accepted.pendingVerify === true) {
        const merged = this.mergeSnapshotItem(rawItem, {
          queryKey,
          requestSerial,
          listSeq: incomingSeq,
          previousItem,
          replace,
          skipSnapshotSave: false,
        });
        const nextItem = Object.assign({}, merged.item, {
          _serverOffset: merged.offset,
          _pendingEligibilityVerify: true,
        });
        if (previousItem && hasUsablePrediction(previousItem.my_prediction) && !hasUsablePrediction(nextItem.my_prediction)) {
          nextItem.my_prediction = previousItem.my_prediction;
        }
        if (previousItem && previousItem.eligibility && !nextItem.eligibility) {
          nextItem.eligibility = previousItem.eligibility;
        }
        return { adopted: true, item: nextItem };
      }
      if (!accepted.fromLockReject && previousItem) {
        return {
          adopted: false,
          item: Object.assign({}, previousItem, {
            can_predict: accepted.can_predict,
            can_predict_reason: accepted.can_predict_reason,
            is_prediction_closed: accepted.is_prediction_closed,
          }),
        };
      }
      const merged = this.mergeSnapshotItem(rawItem, {
        queryKey,
        requestSerial,
        listSeq: incomingSeq,
        previousItem,
        replace,
        skipSnapshotSave: !accepted.fromLockReject,
      });
      const nextItem = Object.assign({}, merged.item, {
        _serverOffset: merged.offset,
        can_predict: accepted.can_predict,
        can_predict_reason: accepted.can_predict_reason,
        is_prediction_closed: accepted.is_prediction_closed,
      });
      if (previousItem && hasUsablePrediction(previousItem.my_prediction) && !hasUsablePrediction(nextItem.my_prediction)) {
        nextItem.my_prediction = previousItem.my_prediction;
      }
      if (previousItem && previousItem.eligibility && !nextItem.eligibility) {
        nextItem.eligibility = previousItem.eligibility;
      }
      return { adopted: Boolean(accepted.fromLockReject), item: nextItem };
    }

    const merged = this.mergeSnapshotItem(rawItem, {
      queryKey,
      requestSerial,
      listSeq: incomingSeq,
      previousItem,
      replace,
    });
    const nextItem = Object.assign({}, merged.item, {
      _serverOffset: merged.offset,
      _pendingEligibilityVerify: false,
    });
    if (incomingSeq > 0) {
      map.set(eKey, {
        seq: incomingSeq,
        can_predict: rawItem.can_predict,
        can_predict_reason: rawItem.can_predict_reason,
        is_prediction_closed: rawItem.is_prediction_closed,
        fromLockReject: false,
        pendingVerify: false,
      });
      this.reconcilePendingFollowupEvidence(loginGeneration, queryKey, id, incomingSeq, rawItem, false);
    }
    return { adopted: true, item: nextItem };
  },

  refreshFreshness() {
    const items = (this.data.items || []).map((item) => {
      if (!item || !item._freshnessSource) return item;
      const source = item._freshnessSource;
      const offset = Number.isFinite(item._serverOffset) ? item._serverOffset : 0;
      const f = computeFreshnessClient({
        in_progress: source.match_status === "live" || source.live_phase === "halftime",
        archived: source.match_status === "finished",
        last_valid_observed_at: source.last_valid_observed_at,
        server_now: source.server_now,
        freshness_thresholds_s: source.freshness_thresholds_s,
        freshness_since: source.freshness_since,
        now_ms: Date.now() + offset,
      });
      return Object.assign({}, item, { freshness: f.freshness, freshnessText: f.freshness_text || "" });
    });
    if (items.length > 0) this.setData({ items });
  },

  startFreshnessTimer() {
    if (this._freshnessTimer) clearInterval(this._freshnessTimer);
    this._freshnessTimer = setInterval(() => {
      if (typeof this.refreshFreshness === "function") this.refreshFreshness();
    }, 15000);
  },

  clearFreshnessTimer() {
    if (this._freshnessTimer) {
      clearInterval(this._freshnessTimer);
      this._freshnessTimer = null;
    }
  },

  onShow() {
    this.refreshFreshness();
    if (this.data && this.data.items && this.data.items.length > 0) {
      this.startFreshnessTimer();
    }
    if (this.initialized) {
      const nickname = truncateNickname(resolveNickname());
      this.setData({ nickname, avatarText: Array.from(nickname)[0] || "球" });
      this.syncHeaderDatesAndSeason();
    }
    const tabBar = this.getTabBar && this.getTabBar();
    if (tabBar) tabBar.setData({ selected: 0 });
    if (this.initialized && this.hasShown) this.loadFirstPage();
    this.hasShown = true;
  },

  onHide() {
    this.clearFreshnessTimer();
    this.clearTimers();
  },

  onUnload() {
    this.unloaded = true;
    this.activeFirstPage = null;
    this.clearFreshnessTimer();
    this.clearTimers();
    this.clearEligibilityTracking();
    this.clearActiveSubmits();
    this.clearPendingRetry();
    if (typeof this.unsubscribeAuthRestored === "function") {
      this.unsubscribeAuthRestored();
      this.unsubscribeAuthRestored = null;
    }
  },

  onLeagueTap(event) {
    const league = event.currentTarget.dataset.id;
    if (!league || league === this.data.selectedLeague) return;
    this.userChangedLeague = true;
    this.needsDefaultLeague = false;
    this.closeEditors();
    this.clearTimers();
    this.requestSerial += 1;
    this.statusSerial += 1;
    this.queryEpoch = (this.queryEpoch || 0) + 1;
    this.activeFirstPage = null;
    this.clearPendingLockFollowups();
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    this.setData(Object.assign({ selectedLeague: league, listInteractive: false, scrollIntoView: "", nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, openCount: 0, doneCount: 0, hintText: "", resultsTransition: "results-exit" }, keepList ? { refreshing: true } : { state: "loading", refreshing: false }));
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.loadFirstPage();
    }, 180);
  },

  onDateTap(event) {
    const date = event.currentTarget.dataset.key;
    if (!date || date === this.data.selectedDate) return;
    this.closeEditors();
    this.clearTimers();
    this.requestSerial += 1;
    this.statusSerial += 1;
    this.queryEpoch = (this.queryEpoch || 0) + 1;
    this.activeFirstPage = null;
    this.clearPendingLockFollowups();
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    this.setData(Object.assign({ selectedDate: date, listInteractive: false, dateScrollIntoView: "", nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, openCount: 0, doneCount: 0, hintText: "", scrollIntoView: "", resultsTransition: "results-exit" }, keepList ? { refreshing: true } : { state: "loading", refreshing: false }));
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.loadFirstPage();
    }, 180);
  },

  onNextMatchTap(event) {
    const date = event.currentTarget.dataset.date;
    if (!this.data.nextMatch || !this.data.nextMatch.inDateStrip || date !== this.data.nextMatch.date) return;
    if (date === this.data.selectedDate) return;
    this.closeEditors();
    this.clearTimers();
    this.requestSerial += 1;
    this.statusSerial += 1;
    this.queryEpoch = (this.queryEpoch || 0) + 1;
    this.activeFirstPage = null;
    this.clearPendingLockFollowups();
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    this.setData(Object.assign({ selectedDate: date, listInteractive: false, dateScrollIntoView: `date-${date}`, nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, openCount: 0, doneCount: 0, hintText: "", scrollIntoView: "", resultsTransition: "results-exit" }, keepList ? { refreshing: true } : { state: "loading", refreshing: false }));
    return this.loadFirstPage();
  },

  onRetry() { return this.loadFirstPage(); },

  onPullDownRefresh() {
    this.leagueStatusCache = null;
    this.syncHeaderDatesAndSeason();
    return this.loadFirstPage(false, { forceRefreshStatus: true }).finally(() => wx.stopPullDownRefresh());
  },

  getCachedLeagueStatus(now = Date.now()) {
    const cache = this.leagueStatusCache;
    if (!cache || !Array.isArray(cache.items)) return null;
    const today = beijingParts(new Date(now));
    const todayKey = today ? today.key : "";
    if (!todayKey || cache.dayKey !== todayKey) return null;
    if (now - cache.fetchedAt >= LEAGUE_STATUS_CACHE_TTL_MS) return null;
    return cache.items;
  },

  setCachedLeagueStatus(items, now = Date.now()) {
    const today = beijingParts(new Date(now));
    const todayKey = today ? today.key : "";
    if (!todayKey || !Array.isArray(items)) return;
    this.leagueStatusCache = { items, fetchedAt: now, dayKey: todayKey };
  },

  applyLeagueStatusItems(statuses) {
    const leagueStatusById = {};
    statuses.forEach((item) => { leagueStatusById[item.league_id] = item; });
    this.setData({
      leagueStatusById,
      leagues: this.data.leagues.map((league) => ({
        ...league,
        offSeason: !!leagueStatusById[league.id] && ["completed", "between_seasons"].includes(leagueStatusById[league.id].phase),
      })),
    });
    return statuses;
  },

  async loadFirstPage(chooseDefault = false, options = {}) {
    const serial = ++this.requestSerial;
    const statusSerial = ++this.statusSerial;
    const loginGeneration = this.rememberLoginGeneration();
    const leagueId = this.data.selectedLeague;
    const forceRefreshStatus = Boolean(options && options.forceRefreshStatus);
    if (forceRefreshStatus) {
      this.leagueStatusCache = null;
    }
    const startQueryKey = `${leagueId}:${this.data.selectedDate}`;
    const firstPageToken = {
      loginGeneration,
      queryKey: startQueryKey,
      requestSerial: serial,
    };
    this.activeFirstPage = firstPageToken;
    const releaseFirstPageToken = () => {
      if (this.activeFirstPage === firstPageToken) {
        this.activeFirstPage = null;
      }
    };
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    const keepInteractive = keepList && this.itemsQueryKey === startQueryKey && this.data.listInteractive === true;
    if (keepList) {
      this.setData({ refreshing: true, errorMessage: "", loadingMore: false, listInteractive: keepInteractive, resultsTransition: "results-enter" });
    } else {
      this.setData({ state: "loading", items: [], refreshing: false, nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, errorMessage: "", loadingMore: false, openCount: 0, doneCount: 0, hintText: "", listInteractive: false, resultsTransition: "results-enter" });
    }

    const cachedStatuses = forceRefreshStatus ? null : this.getCachedLeagueStatus();
    const shouldChooseDefault = Boolean((chooseDefault || this.needsDefaultLeague) && !this.userChangedLeague);
    const isStale = (expectedLeague = leagueId, expectedDate = this.data.selectedDate) => (
      this.unloaded ||
      serial !== this.requestSerial ||
      statusSerial !== this.statusSerial ||
      expectedLeague !== this.data.selectedLeague ||
      expectedDate !== this.data.selectedDate
    );
    const resolveStatusOutcome = (statusResult) => {
      const statusOk = Boolean(statusResult && statusResult.statusCode === 200 && statusResult.data && Array.isArray(statusResult.data.items));
      const statuses = statusOk ? statusResult.data.items : [];
      if (statusOk) {
        this.setCachedLeagueStatus(statuses);
      }
      this.applyLeagueStatusItems(statuses);
      return { statusOk, statuses };
    };

    if (shouldChooseDefault) {
      let statusOk = false;
      let statuses = [];
      if (cachedStatuses) {
        statusOk = true;
        statuses = cachedStatuses;
        this.applyLeagueStatusItems(statuses);
      } else {
        let statusResult;
        try {
          statusResult = await getLeagueStatus();
        } catch (_error) {
          statusResult = null;
        }
        if (isStale()) {
          releaseFirstPageToken();
          return;
        }
        if (loginGeneration !== currentLoginGeneration()) {
          releaseFirstPageToken();
          return this.handleStaleLoginGeneration(loginGeneration);
        }
        ({ statusOk, statuses } = resolveStatusOutcome(statusResult));
      }
      if (statusOk) {
        const selection = resolveDefaultLeagueFromStatus(statuses);
        if (isStale()) {
          releaseFirstPageToken();
          return;
        }
        if (loginGeneration !== currentLoginGeneration()) {
          releaseFirstPageToken();
          return this.handleStaleLoginGeneration(loginGeneration);
        }
        if (selection.leagueId !== leagueId) {
          this.clearPendingLockFollowups(startQueryKey, loginGeneration);
          if (this.activeFirstPage === firstPageToken) {
            firstPageToken.queryKey = `${selection.leagueId}:${this.data.selectedDate}`;
          }
        }
        this.setData({ selectedLeague: selection.leagueId });
        this.needsDefaultLeague = false;
      } else {
        this.needsDefaultLeague = true;
      }
      const selectedLeague = this.data.selectedLeague;
      const selectedDate = this.data.selectedDate;
      const listSeq = this.nextListSeq();
      let result;
      try {
        result = await listMatches({ ...dayBounds(selectedDate), league_id: selectedLeague, limit: 100 });
      } catch (error) {
        releaseFirstPageToken();
        if (this.unloaded || serial !== this.requestSerial || selectedLeague !== this.data.selectedLeague || selectedDate !== this.data.selectedDate) return;
        const staleAfterError = this.handleStaleLoginGeneration(loginGeneration);
        if (staleAfterError) return staleAfterError;
        this.applyListFailure((error && error.message) || "加载失败，请重试", true, `${selectedLeague}:${selectedDate}`, loginGeneration, { serial, firstPageToken });
        return;
      }
      if (this.unloaded || serial !== this.requestSerial || selectedLeague !== this.data.selectedLeague || selectedDate !== this.data.selectedDate) {
        releaseFirstPageToken();
        return;
      }
      if (loginGeneration !== currentLoginGeneration()) {
        releaseFirstPageToken();
        return this.handleStaleLoginGeneration(loginGeneration);
      }
      return this.applyListResult(result, true, loginGeneration, { queryKey: `${selectedLeague}:${selectedDate}`, serial, listSeq, firstPageToken });
    }

    const selectedDate = this.data.selectedDate;
    const listSeq = this.nextListSeq();
    const listPromise = Promise.resolve()
      .then(() => listMatches({ ...dayBounds(selectedDate), league_id: leagueId, limit: 100 }))
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

    let statusPromise;
    if (cachedStatuses) {
      this.applyLeagueStatusItems(cachedStatuses);
      statusPromise = Promise.resolve({ cached: true });
    } else {
      statusPromise = Promise.resolve()
        .then(() => getLeagueStatus())
        .then((value) => ({ cached: false, value }), () => ({ cached: false, value: null }));
    }

    const [statusOutcome, listOutcome] = await Promise.all([statusPromise, listPromise]);
    if (isStale(leagueId, selectedDate)) {
      releaseFirstPageToken();
      return;
    }
    if (loginGeneration !== currentLoginGeneration()) {
      releaseFirstPageToken();
      return this.handleStaleLoginGeneration(loginGeneration);
    }

    if (!statusOutcome.cached) {
      resolveStatusOutcome(statusOutcome.value);
    }

    if (!listOutcome.ok) {
      releaseFirstPageToken();
      const error = listOutcome.error;
      this.applyListFailure((error && error.message) || "加载失败，请重试", true, `${leagueId}:${selectedDate}`, loginGeneration, { serial, firstPageToken });
      return;
    }
    return this.applyListResult(listOutcome.value, true, loginGeneration, { queryKey: `${leagueId}:${selectedDate}`, serial, listSeq, firstPageToken });
  },

  loadEmptyStateFollowup(serial, loginGeneration) {
    if (Number.isFinite(serial) && serial < this.requestSerial) return;
    if (loginGeneration !== undefined) {
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
    }
    this.clearTimers();
    this.clearFreshnessTimer();
    const leagueId = this.data.selectedLeague;
    const now = new Date();
    const status = this.data.leagueStatusById[leagueId];
    const base = {
      items: [],
      errorMessage: "",
      loadingMore: false,
      refreshing: false,
      hasMore: false,
      nextCursor: null,
      openCount: 0,
      doneCount: 0,
      hintText: "",
      listInteractive: false,
    };
    if (!status || !["completed", "between_seasons"].includes(status.phase)) {
      this.setData(Object.assign({}, base, {
        state: "no-match",
        nextMatch: status && status.next_matchday ? upcomingMatchInfo(status.next_matchday, now, this.data.dates) : null,
        emptyIsBreak: !!status && status.phase === "break",
        offseasonInfo: null,
      }));
      return;
    }
    const leagueName = (LEAGUES.find((league) => league.id === leagueId) || {}).name || "本联赛";
    const seasonLabel = formatSummarySeasonLabel(status.active_season_id);
    const championTeamName = typeof status.champion_team_name === "string" ? status.champion_team_name.trim() : "";
    this.setData(Object.assign({}, base, {
      state: "offseason",
      nextMatch: null,
      emptyIsBreak: false,
      offseasonInfo: { leagueName, seasonLabel, championTeamName },
    }));
  },

  applyListResult(result, replace, loginGeneration, request = null) {
    const firstPageToken = request && request.firstPageToken ? request.firstPageToken : null;
    const releaseFirstPageToken = () => {
      if (firstPageToken && this.activeFirstPage === firstPageToken) {
        this.activeFirstPage = null;
      }
    };
    if (this.unloaded) {
      releaseFirstPageToken();
      return;
    }
    const firstPage = replace !== false;
    if (loginGeneration !== undefined) {
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) {
        releaseFirstPageToken();
        return stale;
      }
    }
    const queryKey = request && request.queryKey ? request.queryKey : this.currentQueryKey();
    const requestSerial = request && Number.isFinite(request.serial) ? request.serial : this.requestSerial;
    const roundLoginGeneration = loginGeneration !== undefined
      ? loginGeneration
      : (this.loginGeneration !== undefined ? this.loginGeneration : currentLoginGeneration());
    if (request && request.queryKey && request.queryKey !== this.currentQueryKey()) {
      releaseFirstPageToken();
      return;
    }
    if (request && Number.isFinite(request.serial) && request.serial < this.requestSerial) {
      releaseFirstPageToken();
      return;
    }
    if (!firstPage && request && request.cursor !== undefined && request.cursor !== this.data.nextCursor) {
      releaseFirstPageToken();
      return;
    }

    const failureMessage = (result && (result.message || (result.code || result.statusCode ? String(result.code || result.statusCode) : ""))) || "加载失败，请重试";
    if (!result || typeof result !== "object" || result.statusCode !== 200) {
      return this.applyListFailure(failureMessage, firstPage, queryKey, roundLoginGeneration, { serial: requestSerial, firstPageToken });
    }
    const payload = result.data;
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.items)) {
      return this.applyListFailure("加载失败，请重试", firstPage, queryKey, roundLoginGeneration, { serial: requestSerial, firstPageToken });
    }
    const page = payload.page;
    if (!page || typeof page !== "object" || typeof page.has_more !== "boolean") {
      return this.applyListFailure("加载失败，请重试", firstPage, queryKey, roundLoginGeneration, { serial: requestSerial, firstPageToken });
    }
    const hasMore = page.has_more === true;
    if (hasMore && !(typeof page.next_cursor === "string" && page.next_cursor)) {
      return this.applyListFailure("加载失败，请重试", firstPage, queryKey, roundLoginGeneration, { serial: requestSerial, firstPageToken });
    }
    const listSeq = request && Number.isFinite(request.listSeq) ? request.listSeq : this.nextListSeq();
    const nextCursor = page.next_cursor || null;
    const rawItems = payload.items;
    const existingItems = Array.isArray(this.data.items) ? this.data.items : [];
    const previousRound = this.listRound || null;
    const screenSameQuery = this.itemsQueryKey === queryKey;
    const roundSameQuery = Boolean(
      previousRound &&
      previousRound.queryKey === queryKey &&
      previousRound.loginGeneration === roundLoginGeneration
    );
    let round;

    if (firstPage) {
      const previousDisplay = screenSameQuery
        ? (roundSameQuery ? this.displayRawFromRound(previousRound) : existingItems.slice())
        : [];
      const previousById = Object.create(null);
      previousDisplay.forEach((entry) => {
        if (entry && entry.match_id && !previousById[entry.match_id]) previousById[entry.match_id] = entry;
      });
      round = {
        queryKey,
        serial: requestSerial,
        loginGeneration: roundLoginGeneration,
        confirmedOrder: [],
        confirmedById: Object.create(null),
        provisionalOrder: [],
        provisionalById: Object.create(null),
      };
      const seen = new Set();
      rawItems.forEach((rawItem) => {
        if (!rawItem || typeof rawItem !== "object" || !rawItem.match_id) return;
        const id = rawItem.match_id;
        const prevItem = seen.has(id) ? round.confirmedById[id] : (previousById[id] || null);
        const mergedResult = this.mergeListRowWithSeq(rawItem, {
          queryKey,
          loginGeneration: roundLoginGeneration,
          requestSerial,
          listSeq,
          previousItem: prevItem,
          replace: true,
        });
        const normalized = mergedResult.item;
        if (!normalized) return;
        if (seen.has(id)) {
          round.confirmedById[id] = normalized;
        } else {
          seen.add(id);
          round.confirmedOrder.push(id);
          round.confirmedById[id] = normalized;
        }
      });
      if (hasMore && screenSameQuery) {
        previousDisplay.forEach((entry) => {
          if (!entry || !entry.match_id) return;
          const id = entry.match_id;
          if (round.confirmedById[id] || round.provisionalById[id]) return;
          round.provisionalOrder.push(id);
          round.provisionalById[id] = entry;
        });
      }
    } else {
      if (roundSameQuery) {
        round = {
          queryKey,
          serial: requestSerial,
          loginGeneration: roundLoginGeneration,
          confirmedOrder: previousRound.confirmedOrder.slice(),
          confirmedById: Object.assign(Object.create(null), previousRound.confirmedById),
          provisionalOrder: previousRound.provisionalOrder.slice(),
          provisionalById: Object.assign(Object.create(null), previousRound.provisionalById),
        };
      } else {
        if (this.itemsQueryKey != null && this.itemsQueryKey !== queryKey) {
          releaseFirstPageToken();
          return;
        }
        round = {
          queryKey,
          serial: requestSerial,
          loginGeneration: roundLoginGeneration,
          confirmedOrder: [],
          confirmedById: Object.create(null),
          provisionalOrder: [],
          provisionalById: Object.create(null),
        };
        existingItems.forEach((entry) => {
          if (!entry || !entry.match_id) return;
          const id = entry.match_id;
          if (round.confirmedById[id]) return;
          round.confirmedOrder.push(id);
          round.confirmedById[id] = entry;
        });
      }
      rawItems.forEach((rawItem) => {
        if (!rawItem || typeof rawItem !== "object" || !rawItem.match_id) return;
        const id = rawItem.match_id;
        const previousItem = round.confirmedById[id] || round.provisionalById[id] || null;
        const mergedResult = this.mergeListRowWithSeq(rawItem, {
          queryKey,
          loginGeneration: roundLoginGeneration,
          requestSerial,
          listSeq,
          previousItem,
          replace: false,
        });
        const normalized = mergedResult.item;
        if (!normalized) return;
        if (round.confirmedById[id]) {
          round.confirmedById[id] = normalized;
        } else {
          if (round.provisionalById[id]) {
            delete round.provisionalById[id];
            round.provisionalOrder = round.provisionalOrder.filter((entryId) => entryId !== id);
          }
          round.confirmedOrder.push(id);
          round.confirmedById[id] = normalized;
        }
      });
      if (!hasMore) {
        round.provisionalOrder = [];
        round.provisionalById = Object.create(null);
      }
    }

    this.listRound = round;
    const { items } = this.renderRoundList(round, hasMore);
    this.itemsQueryKey = queryKey;

    if (items.length === 0 && !hasMore) {
      releaseFirstPageToken();
      if (firstPage || (request && request.auto === true)) {
        this.clearPendingLockFollowups(queryKey, roundLoginGeneration);
      }
      this.listRound = null;
      this.clearTimers();
      this.clearFreshnessTimer();
      this.setData({
        state: "empty",
        items: [],
        nextMatch: null,
        offseasonInfo: null,
        emptyIsBreak: false,
        hasMore: false,
        nextCursor: null,
        errorMessage: "",
        loadingMore: false,
        refreshing: false,
        openCount: 0,
        doneCount: 0,
        hintText: "",
        listInteractive: false,
      });
      return this.loadEmptyStateFollowup(requestSerial, loginGeneration);
    }

    const { openCount, doneCount } = listCounts(items);
    const today = beijingParts();
    const listInteractive = items.length > 0 || Boolean(hasMore && nextCursor);
    this.setData({
      state: "list",
      items,
      nextMatch: null,
      offseasonInfo: null,
      emptyIsBreak: false,
      hasMore,
      nextCursor,
      errorMessage: "",
      loadingMore: false,
      refreshing: false,
      listInteractive,
      openCount,
      doneCount,
      hintText: buildHintText({
        selectedDate: this.data.selectedDate,
        todayKey: today ? today.key : "",
        openCount,
        doneCount,
        hasMore,
      }),
    });
    if (items.length > 0) {
      this.startFreshnessTimer();
    } else {
      this.clearFreshnessTimer();
    }
    if (items.length === 0 && hasMore && nextCursor) {
      return this.fetchNextPage({ auto: true, serial: requestSerial, firstPageToken });
    }
    releaseFirstPageToken();
    if (firstPage || (request && request.auto === true)) {
      const pendingIds = this.takePendingLockFollowup(roundLoginGeneration, queryKey, requestSerial);
      if (pendingIds && pendingIds.size > 0 && items.some((entry) => entry && pendingIds.has(entry.match_id))) {
        this.silentRefreshAfterSubmit(roundLoginGeneration, {
          queryKey,
          serial: requestSerial,
        });
      }
    }
  },

  clearSubmitError(key) {
    if (this.submitErrorMap && key in this.submitErrorMap) {
      delete this.submitErrorMap[key];
    }
    const pendingRetry = this.getPendingRetry(currentLoginGeneration(), key);
    if (pendingRetry) {
      pendingRetry.error = "";
    }
    if (!this.data.submitErrors || !(key in this.data.submitErrors)) return;
    const errors = { ...this.data.submitErrors };
    delete errors[key];
    this.setData({ submitErrors: errors });
  },

  decorateItem(item) {
    const loginGeneration = this.rememberLoginGeneration();
    const kick = beijingParts(item.kickoff_at);
    const key = scope(this.data.selectedLeague, this.data.selectedDate, item.match_id);
    let draft = this.drafts[key] || { home: 0, away: 0 };
    if (hasUsablePrediction(item && item.my_prediction) && isPendingSyncRecord(this.submittedMap[key])) {
      delete this.submittedMap[key];
    }
    const submitted = resolveSubmitted(item, this.submittedMap[key], loginGeneration);
    const cardState = buildCardState(item, submitted);
    const acceptedEligibility = this.getEligibilityMap().get(this.eligibilityKey(loginGeneration, key)) || null;
    const pendingEligibilityVerify = Boolean(
      !submitted && (
        (acceptedEligibility && acceptedEligibility.pendingVerify === true) ||
        item._pendingEligibilityVerify === true
      ),
    );
    if (pendingEligibilityVerify) {
      cardState.cardClass = "is-closed";
      cardState.stateClass = "closed";
      cardState.showPredict = false;
      cardState.chipText = "暂不可预测，请刷新赛程";
      cardState.chipClass = "closed";
      if (!cardState.predText) cardState.predText = "未预测";
    }
    const serverOffset = Number.isFinite(item._serverOffset) ? item._serverOffset : 0;
    const freshness = computeFreshnessClient({
      in_progress: item.match_status === "live" || item.live_phase === "halftime",
      archived: item.match_status === "finished",
      last_valid_observed_at: item.last_valid_observed_at,
      server_now: item.server_now,
      freshness_thresholds_s: item.freshness_thresholds_s,
      freshness_since: item.freshness_since,
      now_ms: Date.now() + serverOffset,
    });
    if (
      formatLiveLabel &&
      (item.match_status === "live" ||
        (item.match_status === "finished" &&
          (item.live_phase === "aet" || item.live_phase === "pen_ft")))
    ) {
      const liveLabel = formatLiveLabel(item);
      if (liveLabel) cardState.stateText = liveLabel;
    }
    const scoreLine = typeof formatScoreLine === "function" ? formatScoreLine(item) : null;
    const displayScore = typeof pickDisplayScore === "function"
      ? pickDisplayScore(item)
      : (item.regular_home_score !== null && item.regular_home_score !== undefined &&
          item.regular_away_score !== null && item.regular_away_score !== undefined
        ? { home: item.regular_home_score, away: item.regular_away_score }
        : null);
    let storedUi = this.uiStates[key];
    if (submitted) {
      this.clearPendingRetry(loginGeneration, key);
      delete this.drafts[key];
      delete this.idempotencyKeys[key];
      delete this.lastPayloads[key];
      if (this.submitErrorMap && key in this.submitErrorMap) delete this.submitErrorMap[key];
      if (this.data.submitErrors && key in this.data.submitErrors) this.clearSubmitError(key);
    } else if (!cardState.showPredict || pendingEligibilityVerify) {
      this.clearPendingRetry(loginGeneration, key);
      delete this.drafts[key];
      delete this.idempotencyKeys[key];
      delete this.lastPayloads[key];
      this.clearSubmitError(key);
      if (storedUi === "editing") {
        this.uiStates[key] = "collapsed";
        storedUi = "collapsed";
      }
      draft = { home: 0, away: 0 };
    }
    const uiState = submitted ? "submitted_locked" : (storedUi && storedUi !== "submitted_locked" ? storedUi : "collapsed");
    const leagueName = typeof formatLeagueName === "function"
      ? formatLeagueName(item.league_id, item.competition_name, "比赛")
      : (item.competition_name || (LEAGUES.find((league) => league.id === item.league_id) || {}).name || "比赛");
    const roundText = formatRound(item.round_id, item.league_id, item.stage, item.round_name);
    const leagueId = item.league_id || this.data.selectedLeague;
    const homePresented = presentTeam(item.home_team, leagueId);
    const awayPresented = presentTeam(item.away_team, leagueId);
    const showCrowdLink = item.match_status === "live" ||
      item.match_status === "finished" ||
      (item.match_status === "scheduled" && (item.is_prediction_closed === true || item.can_predict_reason === "CLOSED"));
    return Object.assign({}, item, cardState, {
      key, uiState, editorVisible: uiState !== "collapsed", draft,
      pendingEligibilityVerify,
      isProvisional: item.isProvisional === true,
      showCrowdLink,
      crowdLinkText: CROWD_COPY.homeLink,
      homeLogo: homePresented.logo,
      awayLogo: awayPresented.logo,
      homeIsPlaceholder: Boolean(homePresented.isPlaceholderLogo),
      awayIsPlaceholder: Boolean(awayPresented.isPlaceholderLogo),
      homeMonogram: homePresented.monogram || "",
      awayMonogram: awayPresented.monogram || "",
      homeNameZh: homePresented.nameZh,
      awayNameZh: awayPresented.nameZh,
      homeMissing: homePresented.missing,
      awayMissing: awayPresented.missing,
      timeText: item.display_time || (kick ? `${pad(kick.hour)}:${pad(kick.minute)}` : "--:--"),
      metaText: roundText ? `${leagueName} · ${roundText}` : leagueName,
      scoreText: displayScore ? `${displayScore.home} : ${displayScore.away}` : "VS",
      freshness: freshness.freshness,
      freshnessText: freshness.freshness_text || "",
      _freshnessSource: {
        match_status: item.match_status,
        live_phase: item.live_phase,
        last_valid_observed_at: item.last_valid_observed_at,
        server_now: item.server_now,
        freshness_thresholds_s: item.freshness_thresholds_s,
        freshness_since: item.freshness_since,
      },
      _serverOffset: serverOffset,
      scoreLine,
      bugClass: item.match_status === "live" || item.match_status === "finished" ? "dark" : "",
      derivedResult: draft.home > draft.away ? "主胜" : draft.home < draft.away ? "客胜" : "平局",
      submitError: (this.data.submitErrors && this.data.submitErrors[key]) || (this.submitErrorMap && this.submitErrorMap[key]) || "",
    });
  },

  refreshItems() {
    this.rememberLoginGeneration();
    const items = this.data.items.map((item) => this.decorateItem(item));
    this.applyDisplayedListItems(items, this.data.hasMore);
  },

  applyPredictionLockRejection({ matchId, key, queryKey, loginGeneration }) {
    if (this.unloaded) return 0;
    const lockSeq = this.nextListSeq();
    const lockPatch = {
      can_predict: false,
      can_predict_reason: "CLOSED",
      is_prediction_closed: true,
    };
    this.getEligibilityMap().set(this.eligibilityKey(loginGeneration, key), {
      seq: lockSeq,
      ...lockPatch,
      fromLockReject: true,
    });
    this.clearPendingRetry(loginGeneration, key);
    this.clearSubmitError(key);
    this.uiStates[key] = "collapsed";
    delete this.drafts[key];
    delete this.idempotencyKeys[key];
    delete this.lastPayloads[key];

    if (
      this.currentQueryKey() !== queryKey ||
      this.itemsQueryKey !== queryKey ||
      loginGeneration !== currentLoginGeneration() ||
      this.data.state !== "list"
    ) {
      return lockSeq;
    }

    const round = this.listRound;
    const validRound = Boolean(round && round.queryKey === queryKey && round.loginGeneration === loginGeneration);
    if (validRound) {
      let updated = false;
      if (round.confirmedById && round.confirmedById[matchId]) {
        round.confirmedById[matchId] = Object.assign({}, round.confirmedById[matchId], lockPatch);
        updated = true;
      } else if (round.provisionalById && round.provisionalById[matchId]) {
        round.provisionalById[matchId] = Object.assign({}, round.provisionalById[matchId], lockPatch);
        updated = true;
      }
      if (updated) {
        const { items } = this.renderRoundList(round, this.data.hasMore === true);
        this.applyDisplayedListItems(items, this.data.hasMore);
      }
      return lockSeq;
    }

    let updated = false;
    const nextItems = (Array.isArray(this.data.items) ? this.data.items : []).map((entry) => {
      if (!entry || entry.match_id !== matchId) return entry;
      updated = true;
      return this.decorateItem(Object.assign({}, entry, lockPatch));
    });
    if (updated) {
      this.applyDisplayedListItems(nextItems, this.data.hasMore);
    }
    return lockSeq;
  },
  applyMatchNotPredictableRejection({ matchId, key, queryKey, loginGeneration }) {
    if (this.unloaded) return 0;
    const rejectSeq = this.nextListSeq();
    this.getEligibilityMap().set(this.eligibilityKey(loginGeneration, key), {
      seq: rejectSeq,
      pendingVerify: true,
      fromLockReject: false,
    });
    this.clearPendingRetry(loginGeneration, key);
    this.clearSubmitError(key);
    this.uiStates[key] = "collapsed";
    delete this.drafts[key];
    delete this.idempotencyKeys[key];
    delete this.lastPayloads[key];

    if (!this.isDisplayingMatchScope(queryKey, matchId, loginGeneration)) {
      return rejectSeq;
    }

    const round = this.listRound;
    const validRound = Boolean(round && round.queryKey === queryKey && round.loginGeneration === loginGeneration);
    if (validRound) {
      let updated = false;
      if (round.confirmedById && round.confirmedById[matchId]) {
        round.confirmedById[matchId] = Object.assign({}, round.confirmedById[matchId], { _pendingEligibilityVerify: true });
        updated = true;
      } else if (round.provisionalById && round.provisionalById[matchId]) {
        round.provisionalById[matchId] = Object.assign({}, round.provisionalById[matchId], { _pendingEligibilityVerify: true });
        updated = true;
      }
      if (updated) {
        const { items } = this.renderRoundList(round, this.data.hasMore === true);
        this.applyDisplayedListItems(items, this.data.hasMore);
      }
      return rejectSeq;
    }

    let updated = false;
    const nextItems = (Array.isArray(this.data.items) ? this.data.items : []).map((entry) => {
      if (!entry || entry.match_id !== matchId) return entry;
      updated = true;
      return this.decorateItem(Object.assign({}, entry, { _pendingEligibilityVerify: true }));
    });
    if (updated) {
      this.applyDisplayedListItems(nextItems, this.data.hasMore);
    }
    return rejectSeq;
  },

  closeEditors() {
    const uiStates = this.uiStates || (this.uiStates = {});
    const drafts = this.drafts || (this.drafts = {});
    const loginGeneration = currentLoginGeneration();
    Object.keys(uiStates).forEach((key) => {
      if (uiStates[key] !== "collapsed" && uiStates[key] !== "submitting") {
        uiStates[key] = "collapsed";
        const pendingRetry = this.getPendingRetry(loginGeneration, key);
        if (pendingRetry) {
          drafts[key] = { home: pendingRetry.home, away: pendingRetry.away };
          if (pendingRetry.error) {
            if (!this.submitErrorMap) this.submitErrorMap = {};
            this.submitErrorMap[key] = pendingRetry.error;
          }
        } else {
          delete drafts[key];
        }
      }
    });
    this.setData({ submitErrors: {} });
    this.refreshItems();
  },

  onCardTap(event) {
    const id = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.matchId;
    if (!id) return;
    if (!this.resolveInteractiveItem(id)) return;
    wx.navigateTo({ url: `/pages/match-detail/match-detail?id=${id}` });
  },
  stopCardTap() {},
  onFeedTap() {},

  onPredictTap(event) {
    const id = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.matchId;
    const context = this.resolveInteractiveItem(id);
    if (!context || !this.isItemOpenForPrediction(context.item, context.key)) return;
    const { key } = context;
    this.closeEditors();
    this.uiStates[key] = "editing";
    const pendingRetry = this.getPendingRetry(currentLoginGeneration(), key);
    if (!this.drafts[key]) {
      this.drafts[key] = pendingRetry ? { home: pendingRetry.home, away: pendingRetry.away } : { home: 0, away: 0 };
    }
    if (pendingRetry && pendingRetry.error && !(this.submitErrorMap && this.submitErrorMap[key])) {
      if (!this.submitErrorMap) this.submitErrorMap = {};
      this.submitErrorMap[key] = pendingRetry.error;
    }
    this.refreshItems();
    this.setData({ scrollIntoView: `match-${id}` });
    this.clearScrollTimer();
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      this.setData({ scrollIntoView: "" });
    }, 900);
  },

  onCollapseTap(event) {
    const id = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.matchId;
    const context = this.resolveInteractiveItem(id);
    if (!context) return;
    const { key } = context;
    if (this.uiStates[key] === "submitting" || this.uiStates[key] === "submitted_locked") return;
    this.uiStates[key] = "collapsed";
    delete this.drafts[key];
    this.clearPendingRetry(currentLoginGeneration(), key);
    this.clearSubmitError(key);
    this.refreshItems();
  },

  onScoreTap(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const { matchId, side, delta } = dataset;
    if (!["home", "away"].includes(side)) return;
    const context = this.resolveInteractiveItem(matchId);
    if (!context || !this.isItemOpenForPrediction(context.item, context.key)) return;
    const { key } = context;
    if (this.uiStates[key] === "submitting" || this.uiStates[key] === "submitted_locked") return;
    this.clearSubmitError(key);
    const pendingRetry = this.getPendingRetry(currentLoginGeneration(), key);
    const current = this.drafts[key] || (pendingRetry ? { home: pendingRetry.home, away: pendingRetry.away } : { home: 0, away: 0 });
    current[side] = Math.max(0, Math.min(20, current[side] + Number(delta)));
    this.drafts[key] = current;
    if (pendingRetry) {
      pendingRetry.home = current.home;
      pendingRetry.away = current.away;
    }
    this.refreshItems();
  },

  onSubmitTap(event) {
    const matchId = event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.matchId;
    if (!matchId) return;
    if (this.isStaleLoginGeneration()) {
      return this.handleStaleLoginGeneration(this.loginGeneration);
    }
    const context = this.resolveInteractiveItem(matchId);
    if (!context) return;
    const { item, key, queryKey: submitQueryKey } = context;
    if (!this.isItemOpenForPrediction(item, key)) return;
    const uiState = this.uiStates[key];
    if (uiState === "submitting" || uiState === "submitted_locked") return;
    if (uiState !== "editing") return;
    const draft = this.drafts[key];
    if (!draft || typeof draft !== "object" || !Number.isFinite(draft.home) || !Number.isFinite(draft.away)) return;

    this.clearSubmitError(key);
    const previousGeneration = this.loginGeneration;
    const submittedScore = Object.freeze({ home: draft.home, away: draft.away });
    const previousPayload = this.lastPayloads[key];
    if (!previousPayload || previousPayload.home !== submittedScore.home || previousPayload.away !== submittedScore.away) {
      this.idempotencyKeys[key] = createUuidV4();
      this.lastPayloads[key] = { home: submittedScore.home, away: submittedScore.away };
    }
    const loginGeneration = currentLoginGeneration();
    const submitToken = {
      id: this.nextListSeq(),
      loginGeneration,
      queryKey: submitQueryKey,
      matchId,
      key,
      score: submittedScore,
    };
    this.getActiveSubmits().set(key, submitToken);
    this.uiStates[key] = "submitting";
    this.refreshItems();
    if (previousGeneration !== undefined && previousGeneration !== this.loginGeneration) {
      this.getActiveSubmits().delete(key);
      return this.loadFirstPage();
    }
    const isCurrentSubmit = () => (
      !this.unloaded &&
      loginGeneration === currentLoginGeneration() &&
      this.getActiveSubmits().get(key) === submitToken
    );
    const releaseSubmitToken = () => {
      if (this.getActiveSubmits().get(key) === submitToken) {
        this.getActiveSubmits().delete(key);
      }
    };
    const sameScreen = () => this.isDisplayingMatchScope(submitQueryKey, matchId, loginGeneration);
    const hasSettledSubmission = () => {
      const local = this.submittedMap && this.submittedMap[key];
      if (local && matchesLoginGeneration(local, loginGeneration) && (hasUsablePrediction(local) || isPendingSyncRecord(local))) {
        return true;
      }
      if (sameScreen()) {
        const displayed = this.findListItem(matchId);
        if (displayed && (hasUsablePrediction(displayed.my_prediction) || displayed.can_predict_reason === "ALREADY_SUBMITTED")) {
          return true;
        }
      }
      const round = this.listRound;
      if (round && round.queryKey === submitQueryKey && round.loginGeneration === loginGeneration) {
        const raw = (round.confirmedById && round.confirmedById[matchId]) || (round.provisionalById && round.provisionalById[matchId]);
        if (raw && (hasUsablePrediction(raw.my_prediction) || raw.can_predict_reason === "ALREADY_SUBMITTED")) {
          return true;
        }
      }
      return false;
    };
    const isTerminallyDisqualified = () => {
      const accepted = this.getEligibilityMap().get(this.eligibilityKey(loginGeneration, key));
      if (accepted && (accepted.pendingVerify === true || accepted.can_predict === false || accepted.is_prediction_closed === true || accepted.can_predict_reason === "CLOSED")) {
        return true;
      }
      if (sameScreen()) {
        const displayed = this.findListItem(matchId);
        if (displayed && displayed.isProvisional !== true) {
          if (!displayed.showPredict || displayed.pendingEligibilityVerify === true) return true;
          if (displayed.can_predict === false || displayed.is_prediction_closed === true || displayed.can_predict_reason === "CLOSED") {
            return true;
          }
        }
      }
      const round = this.listRound;
      if (round && round.queryKey === submitQueryKey && round.loginGeneration === loginGeneration) {
        const confirmedRaw = round.confirmedById && round.confirmedById[matchId];
        if (confirmedRaw && (confirmedRaw.can_predict === false || confirmedRaw.is_prediction_closed === true || confirmedRaw.can_predict_reason === "CLOSED" || confirmedRaw._pendingEligibilityVerify === true)) {
          return true;
        }
      }
      return false;
    };
    const hasOtherEditorOpen = () => Object.keys(this.uiStates || {}).some(
      (otherKey) => otherKey !== key && this.uiStates[otherKey] === "editing",
    );
    const schedulePostSubmitSync = (requirement = {}) => {
      if (this.unloaded || loginGeneration !== currentLoginGeneration()) return;
      if (this.currentQueryKey() !== submitQueryKey) return;
      const activeFP = this.activeFirstPage;
      const matchesActiveFirstPage = Boolean(
        activeFP &&
        activeFP.loginGeneration === loginGeneration &&
        activeFP.queryKey === submitQueryKey &&
        activeFP.requestSerial === this.requestSerial
      );
      if (matchesActiveFirstPage || this.data.refreshing === true) {
        this.queueLockFollowup(loginGeneration, submitQueryKey, matchId, requirement);
        return;
      }
      if (!sameScreen()) return;
      return this.silentRefreshAfterSubmit(loginGeneration, {
        queryKey: submitQueryKey,
        serial: this.requestSerial,
      });
    };
    const failSubmit = (message) => {
      if (this.unloaded) return;
      if (hasSettledSubmission()) {
        this.clearPendingRetry(loginGeneration, key);
        this.clearSubmitError(key);
        this.uiStates[key] = "submitted_locked";
        if (sameScreen()) this.rerenderDisplayedScope(submitQueryKey, loginGeneration);
        return;
      }
      if (isTerminallyDisqualified()) {
        this.clearPendingRetry(loginGeneration, key);
        this.clearSubmitError(key);
        this.uiStates[key] = "collapsed";
        delete this.drafts[key];
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
        if (sameScreen()) this.rerenderDisplayedScope(submitQueryKey, loginGeneration);
        return;
      }
      const retryDraft = { home: submittedScore.home, away: submittedScore.away };
      this.setPendingRetry(loginGeneration, key, { home: retryDraft.home, away: retryDraft.away, error: message });
      this.drafts[key] = { home: retryDraft.home, away: retryDraft.away };
      if (!this.submitErrorMap) this.submitErrorMap = {};
      this.submitErrorMap[key] = message;
      const displayed = sameScreen() ? this.findListItem(matchId) : null;
      const canAutoOpenRetryEditor = Boolean(
        displayed &&
        this.data.listInteractive === true &&
        displayed.isProvisional !== true &&
        this.isItemOpenForPrediction(displayed, key) &&
        !hasOtherEditorOpen()
      );
      if (canAutoOpenRetryEditor) {
        this.uiStates[key] = "editing";
        const errors = { ...(this.data.submitErrors || {}) };
        errors[key] = message;
        this.setData({ submitErrors: errors });
        this.rerenderDisplayedScope(submitQueryKey, loginGeneration);
      } else {
        this.uiStates[key] = "collapsed";
        if (sameScreen()) {
          this.rerenderDisplayedScope(submitQueryKey, loginGeneration);
        }
      }
    };
    let pending;
    try {
      pending = Promise.resolve(submitPrediction({
        idempotencyKey: this.idempotencyKeys[key],
        matchId,
        homeScore: submittedScore.home,
        awayScore: submittedScore.away,
      }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then((result) => {
      if (this.unloaded) return;
      if (loginGeneration !== currentLoginGeneration()) {
        releaseSubmitToken();
        return this.handleStaleLoginGeneration(loginGeneration);
      }
      if (!isCurrentSubmit()) return;
      releaseSubmitToken();
      if (!result || typeof result !== "object") {
        failSubmit("提交失败，请重试");
        return;
      }
      if (result.statusCode === 200 || result.statusCode === 201) {
        this.clearPendingRetry(loginGeneration, key);
        this.clearSubmitError(key);
        this.submittedMap[key] = { home: submittedScore.home, away: submittedScore.away, generation: loginGeneration };
        this.uiStates[key] = "submitted_locked";
        delete this.drafts[key];
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
        markMyPredictionsDirty();
        if (sameScreen()) this.rerenderDisplayedScope(submitQueryKey, loginGeneration);
        const syncSeq = this.nextListSeq();
        return schedulePostSubmitSync({ needsSyncAfterSubmit: true, minSeq: syncSeq });
      }
      if (result.statusCode === 409 && result.code === "PREDICTION_ALREADY_SUBMITTED") {
        this.clearPendingRetry(loginGeneration, key);
        this.clearSubmitError(key);
        this.submittedMap[key] = { pendingSync: true, loginGeneration };
        this.uiStates[key] = "submitted_locked";
        delete this.drafts[key];
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
        markMyPredictionsDirty();
        if (sameScreen()) this.rerenderDisplayedScope(submitQueryKey, loginGeneration);
        return schedulePostSubmitSync({ needsPrediction: true });
      }
      if (result.statusCode === 409 && result.code === "PREDICTION_LOCKED") {
        const lockSeq = this.applyPredictionLockRejection({ matchId, key, queryKey: submitQueryKey, loginGeneration });
        return schedulePostSubmitSync({ needsEligibility: true, minSeq: lockSeq });
      }
      if (result.statusCode === 409 && result.code === "MATCH_NOT_PREDICTABLE") {
        const rejectSeq = this.applyMatchNotPredictableRejection({ matchId, key, queryKey: submitQueryKey, loginGeneration });
        return schedulePostSubmitSync({ needsEligibility: true, minSeq: rejectSeq });
      }
      if (result.statusCode === 409 && result.code === "IDEMPOTENCY_KEY_REUSED") {
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
      }
      failSubmit(result.message || String(result.code || result.statusCode));
    }).catch((error) => {
      if (this.unloaded) return;
      if (loginGeneration !== currentLoginGeneration()) {
        releaseSubmitToken();
        return this.handleStaleLoginGeneration(loginGeneration);
      }
      if (!isCurrentSubmit()) return;
      releaseSubmitToken();
      failSubmit((error && error.message) || "提交失败，请重试");
    });
  },

  async silentRefreshAfterSubmit(loginGeneration, scope = null) {
    if (this.unloaded) return;
    const queryKey = this.currentQueryKey();
    const selectedLeague = this.data.selectedLeague;
    const selectedDate = this.data.selectedDate;
    if (scope) {
      if (scope.queryKey && scope.queryKey !== queryKey) return;
      if (scope.queryKey && this.itemsQueryKey !== scope.queryKey) return;
      if (Number.isFinite(scope.serial) && scope.serial !== this.requestSerial) return;
    }
    if (this.data.refreshing === true) return;
    const serial = this.requestSerial;
    const listSeq = this.nextListSeq();
    let result;
    try {
      result = await listMatches({ ...dayBounds(selectedDate), league_id: selectedLeague, limit: 100 });
    } catch (_error) {
      return;
    }
    if (this.unloaded) return;
    if (serial !== this.requestSerial) return;
    if (selectedLeague !== this.data.selectedLeague || selectedDate !== this.data.selectedDate) return;
    if (this.currentQueryKey() !== queryKey || this.itemsQueryKey !== queryKey) return;
    if (scope && scope.queryKey && (scope.queryKey !== this.currentQueryKey() || this.itemsQueryKey !== scope.queryKey)) return;
    // R2-02：同条件首屏正在刷新且旧轮次尚未替换时，不把静默结果写进另一轮。
    if (this.data.refreshing === true) return;
    if (loginGeneration !== undefined) {
      if (loginGeneration !== currentLoginGeneration()) {
        const stale = this.handleStaleLoginGeneration(loginGeneration);
        if (stale) return stale;
        return;
      }
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
    }
    if (!result || result.statusCode !== 200 || !result.data || !Array.isArray(result.data.items)) return;
    const freshById = new Map();
    result.data.items.forEach((entry) => {
      if (entry && entry.match_id) freshById.set(entry.match_id, entry);
    });
    const currentItems = Array.isArray(this.data.items) ? this.data.items : [];
    if (freshById.size === 0 || currentItems.length === 0) return;
    const displayedIds = new Set(currentItems.map((entry) => entry && entry.match_id).filter(Boolean));
    const roundLoginGeneration = loginGeneration !== undefined
      ? loginGeneration
      : (this.loginGeneration !== undefined ? this.loginGeneration : currentLoginGeneration());
    // 异步返回后读取当前轮次，防止把结果写入已被替换/正在替换的旧集合。
    const round = this.listRound;
    const validRound = Boolean(
      round
      && round.queryKey === queryKey
      && round.loginGeneration === roundLoginGeneration
    );
    if (validRound) {
      displayedIds.forEach((id) => {
        const fresh = freshById.get(id);
        if (!fresh) return;
        let targetMap = null;
        let previousRaw = null;
        if (round.confirmedById && round.confirmedById[id]) {
          targetMap = round.confirmedById;
          previousRaw = round.confirmedById[id];
        } else if (round.provisionalById && round.provisionalById[id]) {
          targetMap = round.provisionalById;
          previousRaw = round.provisionalById[id];
        }
        if (!targetMap || !previousRaw) return;
        const mergedResult = this.mergeListRowWithSeq(fresh, {
          queryKey,
          loginGeneration: roundLoginGeneration,
          requestSerial: serial,
          listSeq,
          previousItem: previousRaw,
          replace: false,
          isSilent: true,
        });
        if (mergedResult.adopted && mergedResult.item) {
          targetMap[id] = mergedResult.item;
        }
      });
      const { items } = this.renderRoundList(round, this.data.hasMore === true);
      if (items.length === 0) return;
      this.applyDisplayedListItems(items, this.data.hasMore);
      return;
    }
    // 无有效分页集合时保留原单页展示能力；共用同一行级序号校验，不从渲染行反推本轮成员。
    const nextItems = currentItems.map((entry) => {
      const fresh = entry && entry.match_id ? freshById.get(entry.match_id) : null;
      if (!fresh || !entry) return entry;
      const mergedResult = this.mergeListRowWithSeq(fresh, {
        queryKey,
        loginGeneration: roundLoginGeneration,
        requestSerial: serial,
        listSeq,
        previousItem: entry,
        replace: false,
        isSilent: true,
      });
      if (!mergedResult.adopted || !mergedResult.item) return entry;
      return this.decorateItem(Object.assign({}, mergedResult.item, {
        isProvisional: entry.isProvisional === true,
      }));
    });
    this.applyDisplayedListItems(nextItems, this.data.hasMore);
  },

  fetchNextPage(options = {}) {
    const firstPageToken = options && options.firstPageToken ? options.firstPageToken : null;
    const releaseFirstPageToken = () => {
      if (firstPageToken && this.activeFirstPage === firstPageToken) {
        this.activeFirstPage = null;
      }
    };
    if (this.unloaded) {
      releaseFirstPageToken();
      return;
    }
    const previousGeneration = this.loginGeneration;
    const loginGeneration = this.rememberLoginGeneration();
    if (previousGeneration !== undefined && previousGeneration !== loginGeneration) {
      releaseFirstPageToken();
      return this.loadFirstPage();
    }
    const queryKey = this.currentQueryKey();
    if (this.itemsQueryKey !== queryKey) {
      releaseFirstPageToken();
      return;
    }
    if (this.data.refreshing || this.data.loadingMore) {
      releaseFirstPageToken();
      return;
    }
    if (!this.data.hasMore || !this.data.nextCursor) {
      releaseFirstPageToken();
      return;
    }
    const selectedLeague = this.data.selectedLeague;
    const selectedDate = this.data.selectedDate;
    const serial = options && Number.isFinite(options.serial)
      ? Math.max(options.serial, this.requestSerial)
      : this.requestSerial;
    const cursor = this.data.nextCursor;
    const listSeq = this.nextListSeq();
    const isAuto = Boolean(options && options.auto);
    this.setData({ loadingMore: true, errorMessage: "" });
    let pending;
    try {
      pending = Promise.resolve(listMatches({
        ...dayBounds(selectedDate),
        league_id: selectedLeague,
        limit: 100,
        cursor,
      }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then((result) => {
      if (this.unloaded || serial < this.requestSerial || queryKey !== this.currentQueryKey() || this.itemsQueryKey !== queryKey) {
        releaseFirstPageToken();
        return;
      }
      if (loginGeneration !== currentLoginGeneration()) {
        releaseFirstPageToken();
        return this.handleStaleLoginGeneration(loginGeneration);
      }
      if (cursor !== this.data.nextCursor) {
        releaseFirstPageToken();
        return;
      }
      return this.applyListResult(result, false, loginGeneration, { queryKey, serial, cursor, listSeq, auto: isAuto, firstPageToken });
    }).catch((error) => {
      releaseFirstPageToken();
      if (this.unloaded || serial < this.requestSerial || queryKey !== this.currentQueryKey() || this.itemsQueryKey !== queryKey) return;
      if (loginGeneration !== currentLoginGeneration()) {
        return this.handleStaleLoginGeneration(loginGeneration);
      }
      this.setData({ loadingMore: false, errorMessage: (error && error.message) || "加载更多失败，请重试" });
    });
  },

  onMore() {
    const queryKey = this.currentQueryKey();
    if (this.data.state !== "list") return;
    if (this.itemsQueryKey !== queryKey) return;
    if (this.isStaleLoginGeneration()) {
      return this.handleStaleLoginGeneration(this.loginGeneration);
    }
    if (this.data.refreshing || this.data.loadingMore || !this.data.hasMore || !this.data.nextCursor) return;
    if (this.data.listInteractive !== true) return;
    return this.fetchNextPage();
  },

  onShareAppMessage() {
    const shareConfig = require("../../utils/share-config.js");
    const league = LEAGUES.find((item) => item.id === this.data.selectedLeague);
    return shareConfig.matchesShare(league ? league.name : "");
  },

  onShareTimeline() {
    const shareConfig = require("../../utils/share-config.js");
    const league = LEAGUES.find((item) => item.id === this.data.selectedLeague);
    return shareConfig.matchesTimeline(league ? league.name : "");
  },
});

if (typeof module !== "undefined") module.exports = { buildDates, beijingParts, buildHintText, upcomingMatchInfo };
