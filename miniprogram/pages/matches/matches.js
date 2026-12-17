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
    scrollIntoView: "", resultsTransition: "results-enter",
  },
  drafts: {}, uiStates: {}, submittedMap: {}, idempotencyKeys: {}, lastPayloads: {}, leagueStatusCache: null, requestSerial: 0, statusSerial: 0, loginGeneration: undefined, reloadTimer: null, scrollTimer: null, snapshotStore: null, itemsQueryKey: null,

  onLoad() {
    // 兜底初始化：uiStates/drafts 等只依赖 Page 顶层字段，首次进入页面时
    // rememberLoginGeneration 走非重置分支不会初始化它们，部分基础库下会为 undefined
    this.uiStates = this.uiStates || {};
    this.drafts = this.drafts || {};
    this.submittedMap = this.submittedMap || {};
    this.idempotencyKeys = this.idempotencyKeys || {};
    this.lastPayloads = this.lastPayloads || {};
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
      this.leagueStatusCache = null;
      this.snapshotStore = null;
      this.itemsQueryKey = null;
      this.setData({
        items: [],
        submitErrors: {},
        loadingMore: false,
        hasMore: false,
        nextCursor: null,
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
    const replace = options.replace !== false;
    const previousItem = options.previousItem || null;
    const cached = rawItem && rawItem.match_id ? store.get(queryKey, rawItem.match_id) : null;
    const newerEntry = Boolean(cached && store.hasNewer(queryKey, rawItem.match_id, requestSerial));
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
    if (!newerEntry && rawItem && rawItem.match_id) {
      store.save(queryKey, rawItem.match_id, { snapshot: snapshotOf(item), serial: requestSerial, offset });
    }
    return { item, offset, regressed };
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
    this.clearFreshnessTimer();
    this.clearTimers();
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
    this.clearReloadTimer();
    this.requestSerial += 1;
    this.statusSerial += 1;
    this._explicitEmptyFilter = true;
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    this.setData(Object.assign({ selectedLeague: league, scrollIntoView: "", nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, openCount: 0, doneCount: 0, hintText: "", resultsTransition: "results-exit" }, keepList ? { refreshing: true } : { state: "loading", refreshing: false }));
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      this.loadFirstPage();
    }, 180);
  },

  onDateTap(event) {
    const date = event.currentTarget.dataset.key;
    if (!date || date === this.data.selectedDate) return;
    this.closeEditors();
    this.clearReloadTimer();
    this.requestSerial += 1;
    this.statusSerial += 1;
    this._explicitEmptyFilter = true;
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    this.setData(Object.assign({ selectedDate: date, dateScrollIntoView: "", nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, openCount: 0, doneCount: 0, hintText: "", scrollIntoView: "", resultsTransition: "results-exit" }, keepList ? { refreshing: true } : { state: "loading", refreshing: false }));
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
    this.clearReloadTimer();
    this.requestSerial += 1;
    this.statusSerial += 1;
    this._explicitEmptyFilter = true;
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    this.setData(Object.assign({ selectedDate: date, dateScrollIntoView: `date-${date}`, nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, openCount: 0, doneCount: 0, hintText: "", scrollIntoView: "", resultsTransition: "results-exit" }, keepList ? { refreshing: true } : { state: "loading", refreshing: false }));
    return this.loadFirstPage();
  },

  onRetry() { this.loadFirstPage(); },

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
    const keepList = Array.isArray(this.data.items) && this.data.items.length > 0;
    if (keepList) {
      this.setData({ refreshing: true, errorMessage: "", loadingMore: false, resultsTransition: "results-enter" });
    } else {
      this.setData({ state: "loading", items: [], refreshing: false, nextMatch: null, offseasonInfo: null, hasMore: false, nextCursor: null, errorMessage: "", loadingMore: false, openCount: 0, doneCount: 0, hintText: "", resultsTransition: "results-enter" });
    }

    const cachedStatuses = forceRefreshStatus ? null : this.getCachedLeagueStatus();
    const shouldChooseDefault = Boolean((chooseDefault || this.needsDefaultLeague) && !this.userChangedLeague);
    const isStale = (expectedLeague = leagueId) => (
      serial !== this.requestSerial ||
      statusSerial !== this.statusSerial ||
      expectedLeague !== this.data.selectedLeague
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
        if (isStale()) return;
        const staleAfterStatus = this.handleStaleLoginGeneration(loginGeneration);
        if (staleAfterStatus) return staleAfterStatus;
        ({ statusOk, statuses } = resolveStatusOutcome(statusResult));
      }
      if (statusOk) {
        const selection = resolveDefaultLeagueFromStatus(statuses);
        if (isStale()) return;
        const staleAfterSelect = this.handleStaleLoginGeneration(loginGeneration);
        if (staleAfterSelect) return staleAfterSelect;
        this.setData({ selectedLeague: selection.leagueId });
        this.needsDefaultLeague = false;
      } else {
        this.needsDefaultLeague = true;
      }
      const selectedLeague = this.data.selectedLeague;
      let result;
      try {
        result = await listMatches({ ...dayBounds(this.data.selectedDate), league_id: selectedLeague, limit: 100 });
      } catch (error) {
        if (serial !== this.requestSerial || selectedLeague !== this.data.selectedLeague) return;
        const staleAfterError = this.handleStaleLoginGeneration(loginGeneration);
        if (staleAfterError) return staleAfterError;
        this.setData({ state: "error", errorMessage: (error && error.message) || "加载失败，请重试", loadingMore: false, refreshing: false, nextMatch: null, offseasonInfo: null, openCount: 0, doneCount: 0, hintText: "" });
        return;
      }
      if (serial !== this.requestSerial || selectedLeague !== this.data.selectedLeague) return;
      const staleAfterList = this.handleStaleLoginGeneration(loginGeneration);
      if (staleAfterList) return staleAfterList;
      return this.applyListResult(result, true, loginGeneration, { queryKey: `${selectedLeague}:${this.data.selectedDate}`, serial });
    }

    const selectedDate = this.data.selectedDate;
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
    if (isStale(leagueId)) return;
    const staleAfterParallel = this.handleStaleLoginGeneration(loginGeneration);
    if (staleAfterParallel) return staleAfterParallel;

    if (!statusOutcome.cached) {
      resolveStatusOutcome(statusOutcome.value);
    }

    if (!listOutcome.ok) {
      const error = listOutcome.error;
      this.setData({ state: "error", errorMessage: (error && error.message) || "加载失败，请重试", loadingMore: false, refreshing: false, nextMatch: null, offseasonInfo: null, openCount: 0, doneCount: 0, hintText: "" });
      return;
    }
    return this.applyListResult(listOutcome.value, true, loginGeneration, { queryKey: `${leagueId}:${selectedDate}`, serial });
  },

  loadEmptyStateFollowup(_serial, loginGeneration) {
    if (loginGeneration !== undefined) {
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
    }
    const leagueId = this.data.selectedLeague;
    const now = new Date();
    const status = this.data.leagueStatusById[leagueId];
    if (!status || !["completed", "between_seasons"].includes(status.phase)) {
      this.setData({ state: "no-match", refreshing: false, nextMatch: status && status.next_matchday ? upcomingMatchInfo(status.next_matchday, now, this.data.dates) : null, emptyIsBreak: !!status && status.phase === "break", offseasonInfo: null });
      return;
    }
    const leagueName = (LEAGUES.find((league) => league.id === leagueId) || {}).name || "本联赛";
    const seasonLabel = formatSummarySeasonLabel(status.active_season_id);
    const championTeamName = typeof status.champion_team_name === "string" ? status.champion_team_name.trim() : "";
    this.setData({
      state: "offseason",
      refreshing: false,
      nextMatch: null,
      offseasonInfo: { leagueName, seasonLabel, championTeamName },
    });
  },

  applyListResult(result, replace, loginGeneration, request = null) {
    if (loginGeneration !== undefined) {
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
    }
    if (!result || typeof result !== "object" || result.statusCode !== 200) {
      const errMsg = result && (result.message || (result.code || result.statusCode ? String(result.code || result.statusCode) : "")) || "加载失败，请重试";
      if (replace === false && this.data.items.length > 0) {
        this.setData({ errorMessage: errMsg, loadingMore: false, refreshing: false });
        return;
      }
      this.setData({ state: "error", errorMessage: errMsg, loadingMore: false, refreshing: false, nextMatch: null, offseasonInfo: null, openCount: 0, doneCount: 0, hintText: "" });
      return;
    }
    const payload = result.data || {};
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const existingItems = Array.isArray(this.data.items) ? this.data.items : [];
    const explicitEmpty = Boolean(this._explicitEmptyFilter);
    this._explicitEmptyFilter = false;
    if (replace && rawItems.length === 0 && existingItems.length > 0 && !explicitEmpty) {
      this.setData({ loadingMore: false, refreshing: false });
      return;
    }
    const queryKey = request && request.queryKey ? request.queryKey : this.currentQueryKey();
    const requestSerial = request && Number.isFinite(request.serial) ? request.serial : this.requestSerial;
    // 筛选切换时屏幕上可能仍是上一筛选的数据，不能当作本筛选的快照基线
    const sameQuery = this.itemsQueryKey === queryKey;
    const existingById = {};
    existingItems.forEach((item) => { if (item && item.match_id) existingById[item.match_id] = item; });
    const normalizedRaw = rawItems.map((rawItem) => {
      if (!rawItem || typeof rawItem !== "object") return rawItem;
      const merged = this.mergeSnapshotItem(rawItem, {
        queryKey,
        requestSerial,
        previousItem: sameQuery ? existingById[rawItem.match_id] : null,
        replace,
      });
      return Object.assign({}, merged.item, { _serverOffset: merged.offset });
    });
    const page = payload.page || {};
    const hasMore = page.has_more === true;
    let baseItems;
    if (replace) {
      // 分页还没取完时，不能因为本页没返回就丢掉已经展示的有效比赛
      const incomingIds = new Set(normalizedRaw.map((item) => item && item.match_id).filter(Boolean));
      const preserved = hasMore && sameQuery
        ? existingItems.filter((item) => item && item.match_id && !incomingIds.has(item.match_id))
        : [];
      baseItems = normalizedRaw.concat(preserved);
    } else {
      baseItems = existingItems.concat(normalizedRaw);
    }
    const items = baseItems.map((item) => this.decorateItem(item));
    this.itemsQueryKey = queryKey;
    const { openCount, doneCount } = listCounts(items);
    const today = beijingParts();
    this.setData({
      state: items.length ? "list" : "empty",
      items,
      nextMatch: null,
      offseasonInfo: null,
      hasMore,
      nextCursor: page.next_cursor || null,
      errorMessage: "",
      loadingMore: false,
      refreshing: false,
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
    this.startFreshnessTimer();
    if (replace && items.length === 0) return this.loadEmptyStateFollowup(this.requestSerial, loginGeneration);
  },

  clearSubmitError(key) {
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
    if (!submitted && storedUi === "editing" && !cardState.showPredict) {
      this.uiStates[key] = "collapsed";
      delete this.drafts[key];
      this.clearSubmitError(key);
      storedUi = "collapsed";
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
      submitError: (this.data.submitErrors && this.data.submitErrors[key]) || "",
    });
  },

  refreshItems() {
    this.rememberLoginGeneration();
    const items = this.data.items.map((item) => this.decorateItem(item));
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
        hasMore: this.data.hasMore,
      }),
    });
  },
  closeEditors() {
    const uiStates = this.uiStates || (this.uiStates = {});
    const drafts = this.drafts || (this.drafts = {});
    Object.keys(uiStates).forEach((key) => {
      if (uiStates[key] !== "collapsed" && uiStates[key] !== "submitting") {
        uiStates[key] = "collapsed";
        delete drafts[key];
      }
    });
    this.setData({ submitErrors: {} });
    this.refreshItems();
  },

  onCardTap(event) { const id = event.currentTarget.dataset.matchId; if (id) wx.navigateTo({ url: `/pages/match-detail/match-detail?id=${id}` }); },
  stopCardTap() {},
  onFeedTap() {},

  onPredictTap(event) {
    const id = event.currentTarget.dataset.matchId;
    const key = scope(this.data.selectedLeague, this.data.selectedDate, id);
    this.closeEditors();
    this.uiStates[key] = "editing";
    if (!this.drafts[key]) this.drafts[key] = { home: 0, away: 0 };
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
    if (!id) return;
    const key = scope(this.data.selectedLeague, this.data.selectedDate, id);
    if (this.uiStates[key] === "submitting" || this.uiStates[key] === "submitted_locked") return;
    this.uiStates[key] = "collapsed";
    delete this.drafts[key];
    this.clearSubmitError(key);
    this.refreshItems();
  },

  onScoreTap(event) {
    const { matchId, side, delta } = event.currentTarget.dataset;
    const key = scope(this.data.selectedLeague, this.data.selectedDate, matchId);
    if (this.uiStates[key] === "submitting" || this.uiStates[key] === "submitted_locked") return;
    this.clearSubmitError(key);
    const current = this.drafts[key] || { home: 0, away: 0 };
    current[side] = Math.max(0, Math.min(20, current[side] + Number(delta)));
    this.drafts[key] = current;
    this.refreshItems();
  },

  onSubmitTap(event) {
    const matchId = event.currentTarget.dataset.matchId;
    const key = scope(this.data.selectedLeague, this.data.selectedDate, matchId);
    const item = this.data.items.find((entry) => entry.match_id === matchId);
    if (!item || this.uiStates[key] === "submitting" || this.uiStates[key] === "submitted_locked") return;
    this.clearSubmitError(key);
    const previousGeneration = this.loginGeneration;
    const draft = this.drafts[key] || { home: 0, away: 0 };
    const submittedScore = Object.freeze({ home: draft.home, away: draft.away });
    const previousPayload = this.lastPayloads[key];
    if (!previousPayload || previousPayload.home !== submittedScore.home || previousPayload.away !== submittedScore.away) {
      this.idempotencyKeys[key] = createUuidV4();
      this.lastPayloads[key] = { home: submittedScore.home, away: submittedScore.away };
    }
    this.uiStates[key] = "submitting";
    this.refreshItems();
    const loginGeneration = currentLoginGeneration();
    if (previousGeneration !== undefined && previousGeneration !== this.loginGeneration) {
      return this.loadFirstPage();
    }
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
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      if (!result || typeof result !== "object") {
        this.uiStates[key] = "editing";
        const errors = { ...(this.data.submitErrors || {}) };
        errors[key] = "提交失败，请重试";
        this.setData({ submitErrors: errors });
        this.refreshItems();
        return;
      }
      if (result.statusCode === 200 || result.statusCode === 201) {
        this.clearSubmitError(key);
        this.submittedMap[key] = { home: submittedScore.home, away: submittedScore.away, generation: loginGeneration };
        this.uiStates[key] = "submitted_locked";
        delete this.drafts[key];
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
        markMyPredictionsDirty();
        this.refreshItems();
        return this.silentRefreshAfterSubmit(loginGeneration);
      }
      if (result.statusCode === 409 && result.code === "PREDICTION_ALREADY_SUBMITTED") {
        this.clearSubmitError(key);
        this.submittedMap[key] = { pendingSync: true, loginGeneration };
        this.uiStates[key] = "submitted_locked";
        delete this.drafts[key];
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
        markMyPredictionsDirty();
        this.refreshItems();
        return this.silentRefreshAfterSubmit(loginGeneration);
      }
      if (result.statusCode === 409 && ["MATCH_NOT_PREDICTABLE", "PREDICTION_LOCKED"].includes(result.code)) {
        this.clearSubmitError(key);
        this.uiStates[key] = "collapsed";
        delete this.drafts[key];
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
        this.refreshItems();
        return this.silentRefreshAfterSubmit(loginGeneration);
      }
      if (result.statusCode === 409 && result.code === "IDEMPOTENCY_KEY_REUSED") {
        delete this.idempotencyKeys[key];
        delete this.lastPayloads[key];
      }
      this.uiStates[key] = "editing";
      const errors = { ...(this.data.submitErrors || {}) };
      errors[key] = result.message || String(result.code || result.statusCode);
      this.setData({ submitErrors: errors });
      this.refreshItems();
    }).catch((error) => {
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.uiStates[key] = "editing";
      const errors = { ...(this.data.submitErrors || {}) };
      errors[key] = (error && error.message) || "提交失败，请重试";
      this.setData({ submitErrors: errors });
      this.refreshItems();
    });
  },

  async silentRefreshAfterSubmit(loginGeneration) {
    const serial = this.requestSerial;
    const selectedLeague = this.data.selectedLeague;
    const selectedDate = this.data.selectedDate;
    let result;
    try {
      result = await listMatches({ ...dayBounds(selectedDate), league_id: selectedLeague, limit: 100 });
    } catch (_error) {
      return;
    }
    if (
      serial !== this.requestSerial ||
      selectedLeague !== this.data.selectedLeague ||
      selectedDate !== this.data.selectedDate
    ) return;
    if (loginGeneration !== undefined) {
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
    }
    if (!result || result.statusCode !== 200 || !result.data || !Array.isArray(result.data.items)) return;
    const freshById = new Map();
    result.data.items.forEach((entry) => {
      if (entry && entry.match_id) freshById.set(entry.match_id, entry);
    });
    const currentItems = Array.isArray(this.data.items) && this.data.items.length > 0
      ? this.data.items
      : result.data.items;
    const queryKey = `${selectedLeague}:${selectedDate}`;
    const nextItems = currentItems.map((entry) => {
      const fresh = entry && entry.match_id ? freshById.get(entry.match_id) : null;
      if (!fresh || !entry) return this.decorateItem(fresh || entry);
      const merged = this.mergeSnapshotItem(fresh, {
        queryKey,
        requestSerial: serial,
        previousItem: entry,
        replace: false,
      });
      return this.decorateItem(Object.assign({}, merged.item, { _serverOffset: merged.offset }));
    });
    const { openCount, doneCount } = listCounts(nextItems);
    const today = beijingParts();
    this.setData({
      items: nextItems,
      openCount,
      doneCount,
      hintText: buildHintText({
        selectedDate: this.data.selectedDate,
        todayKey: today ? today.key : "",
        openCount,
        doneCount,
        hasMore: this.data.hasMore,
      }),
    });
  },

  onMore() {
    if (this.data.loadingMore || !this.data.hasMore || !this.data.nextCursor) return;
    const previousGeneration = this.loginGeneration;
    const serial = this.requestSerial;
    const queryKey = this.currentQueryKey();
    const loginGeneration = this.rememberLoginGeneration();
    if (previousGeneration !== undefined && previousGeneration !== loginGeneration) {
      return this.loadFirstPage();
    }
    this.setData({ loadingMore: true, errorMessage: "" });
    let pending;
    try {
      pending = Promise.resolve(listMatches({
        ...dayBounds(this.data.selectedDate),
        league_id: this.data.selectedLeague,
        limit: 100,
        cursor: this.data.nextCursor,
      }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then((result) => {
      if (serial !== this.requestSerial) return;
      return this.applyListResult(result, false, loginGeneration, { queryKey, serial });
    }).catch((error) => {
      if (serial !== this.requestSerial) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.setData({ loadingMore: false, errorMessage: (error && error.message) || "加载更多失败，请重试" });
    });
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
