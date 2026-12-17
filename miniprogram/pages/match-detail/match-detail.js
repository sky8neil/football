const { computeFreshnessClient, serverClockOffsetMs } = require("../../utils/freshness.js");
const { createMatchSnapshotStore, resolveMatchSnapshot, snapshotOf } = require("../../utils/match-snapshot.js");
const { getMatchDetail, getMatchCrowd } = require("../../services/matches.js");
const { createUuidV4, submitPrediction } = require("../../services/predictions.js");
const authService = require("../../services/auth.js");
const { presentTeam } = require("../../utils/team-presentation.js");
const { crowdPlan, crowdCard } = require("../../utils/crowd-view-model.js");
const { COPY } = require("../../utils/crowd-copy.js");
const { formatRound, formatKickoff, formatLiveLabel, formatScoreLine, formatLeagueName, pickDisplayScore } = require("../../utils/match-presentation.js");
const { readAuthUserId } = require("../../utils/auth-storage.js");
const { markPredictionsDirty } = require("../../utils/predictions-dirty.js");

function currentLoginGeneration() {
  if (!authService || typeof authService.getLoginGeneration !== "function") return 0;
  const value = authService.getLoginGeneration();
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function markMyPredictionsDirty(userId) {
  markPredictionsDirty({ userId });
}

const SCORE_CAPTION = {
  live: "进行中",
  finished: "全场比分",
  postponed: "比赛延期",
  cancelled: "比赛取消",
  abandoned: "比赛腰斩",
};

const REASON_TEXT = {
  AUTH_REQUIRED: "登录后可提交预测",
  USER_DELETED: "当前不可预测",
  ALREADY_SUBMITTED: "已提交",
  KICKOFF_UNCONFIRMED: "开球未确认",
  NOT_SCHEDULED: "当前赛程不可预测",
  CLOSED: "预测已截止",
};

const LEAGUE_LOGOS = {
  premier_league: "/assets/logos/leagues/premier_league.png",
  la_liga: "/assets/logos/leagues/la_liga.png",
  serie_a: "/assets/logos/leagues/serie_a.png",
  bundesliga: "/assets/logos/leagues/bundesliga.png",
  ligue_1: "/assets/logos/leagues/ligue_1.png",
  chinese_super_league: "/assets/logos/leagues/chinese_super_league.png",
  champions_league: "/assets/logos/leagues/champions_league.png",
  fa_cup: "/assets/logos/cup/fa_cup.png",
  efl_cup: "/assets/logos/cup/efl_cup.png",
  copa_del_rey: "/assets/logos/cup/copa_del_rey.png",
  coppa_italia: "/assets/logos/cup/coppa_italia.png",
  dfb_pokal: "/assets/logos/cup/dfb_pokal.png",
  coupe_de_france: "/assets/logos/cup/coupe_de_france.png",
};

const STATUS_TEXT = {
  scheduled: "未开赛",
  live: "进行中",
  finished: "完场",
  postponed: "延期",
  cancelled: "取消",
  abandoned: "腰斩",
};

function statusChipClass(status) {
  if (status === "scheduled") return "chip-brand";
  if (status === "live" || status === "postponed") return "chip-live";
  return "chip-done";
}

function extractKickoffTime(kickoffText) {
  const match = String(kickoffText || "").match(/(\d{2}:\d{2})$/);
  return match ? match[1] : "";
}

function parseScore(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 20) {
    return null;
  }
  return value;
}

function parsePrefillScore(raw) {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 && raw <= 20 ? raw : null;
  }
  if (typeof raw === "string") {
    return parseScore(raw);
  }
  return null;
}

function parsePrefillPair(query) {
  if (!query || typeof query !== "object") {
    return null;
  }
  const homeScore = parsePrefillScore(query.prefill_home);
  const awayScore = parsePrefillScore(query.prefill_away);
  if (homeScore === null || awayScore === null) {
    return null;
  }
  return { homeScore, awayScore };
}

function resolveDisplayScore(match) {
  if (typeof pickDisplayScore === "function") return pickDisplayScore(match);
  if (
    match &&
    match.regular_home_score !== null &&
    match.regular_home_score !== undefined &&
    match.regular_away_score !== null &&
    match.regular_away_score !== undefined
  ) {
    return { home: match.regular_home_score, away: match.regular_away_score };
  }
  return null;
}

function formatRegularScore(match) {
  const score = resolveDisplayScore(match);
  if (score === null) return "待结算/暂无比分";
  return score.home + " : " + score.away;
}

function settlementText(value) {
  return value === null || value === undefined ? "待结算" : String(value);
}

function reasonText(reason) {
  if (reason === null || reason === undefined) {
    return "";
  }
  return REASON_TEXT[reason] || reason;
}

function derivedResult(home, away) {
  if (Number(home) > Number(away)) return "主胜";
  if (Number(home) < Number(away)) return "客胜";
  return "平局";
}

Page({
  data: {
    matchId: "",
    state: "loading",
    refreshing: false,
    errorMessage: "",
    match: null,
    regularScoreText: "",
    displayScoreHome: null,
    displayScoreAway: null,
    hasDisplayScore: false,
    myPrediction: null,
    myPredictionScore: "",
    myMatchScoreText: "",
    myWdlHitText: "",
    myExactHitText: "",
    predictionPointsText: "",
    predictionResultText: "",
    canSubmit: false,
    submitDisabledReason: "",
    identityMissing: false,
    userDeleted: false,
    homeScore: 0,
    awayScore: 0,
    derivedResultText: "平局",
    kickoffText: "",
    roundText: "",
    deadlineText: "",
    statusText: "",
    statusChipClass: "chip-brand",
    leagueName: "",
    leagueLogo: "",
    leagueRoundText: "",
    isDarkScoreBug: false,
    scoreBugSubText: "开球时间",
    prefillBannerText: "",
    myPredictionChipText: "已锁定",
    myPredictionChipClass: "chip-hit",
    submittedText: "",
    homeLogo: "",
    awayLogo: "",
    homeIsPlaceholder: false,
    awayIsPlaceholder: false,
    homeMonogram: "",
    awayMonogram: "",
    homeNameZh: "",
    awayNameZh: "",
    homeMissing: false,
    awayMissing: false,
    scoreCaption: "开球时间",
    crowdState: "idle",
    crowdKind: "hidden",
    crowdTitle: COPY.title,
    crowdMessage: "",
    crowdRetryText: COPY.retry,
    crowdLoginText: COPY.login,
    crowdYourChoice: COPY.yourChoice,
    crowdActualLabel: COPY.actualTag,
    crowdLoadingText: COPY.loading,
    crowdFooter: "",
    crowdSegments: [],
    crowdComparisonText: "",
    submitting: false,
    formError: "",
  },

  idempotencyKey: null,
  lastPayload: null,
  detailRequestSerial: 0,
  crowdRequestSerial: 0,
  loginGeneration: undefined,
  prefillScores: null,
  prefillApplied: false,
  hasUserEditedScore: false,
  unloaded: false,
  unsubscribeAuthRestored: null,
  snapshotStore: null,

  rememberLoginGeneration() {
    const generation = currentLoginGeneration();
    if (this.loginGeneration === generation) return generation;
    if (this.loginGeneration !== undefined) {
      this.idempotencyKey = null;
      this.lastPayload = null;
      this.prefillScores = null;
      this.prefillApplied = false;
      this.hasUserEditedScore = false;
      this.detailRequestSerial += 1;
      this.crowdRequestSerial += 1;
      this.snapshotStore = null;
      this._freshnessMatch = null;
      this._freshnessMatchId = null;
      this._freshnessServerOffset = null;
      this.setData({
        homeScore: 0,
        awayScore: 0,
        derivedResultText: derivedResult(0, 0),
        prefillBannerText: "",
        myPrediction: null,
        myPredictionScore: "",
        myMatchScoreText: "",
        myWdlHitText: "",
        myExactHitText: "",
        predictionPointsText: "",
        predictionResultText: "",
        canSubmit: false,
        submitDisabledReason: "",
        identityMissing: false,
        userDeleted: false,
        submitting: false,
        formError: "",
        crowdState: "idle",
        crowdKind: "hidden",
        crowdMessage: "",
        crowdSegments: [],
        crowdComparisonText: "",
        crowdFooter: "",
      });
    }
    this.loginGeneration = generation;
    return generation;
  },

  handleStaleLoginGeneration(loginGeneration) {
    if (loginGeneration === currentLoginGeneration()) return null;
    if (this.unloaded) return Promise.resolve();
    if (this.loginGeneration !== currentLoginGeneration()) {
      if (this.data.matchId) return this.loadDetail();
      this.rememberLoginGeneration();
      return Promise.resolve();
    }
    return Promise.resolve();
  },

  onLoad(query) {
    const rawId = query && query.id
      ? String(query.id)
      : (query && query.match_id ? String(query.match_id) : "");
    const matchId = rawId.trim();
    const prevMatchId = this.data.matchId;
    this.unloaded = false;
    this.hasShown = false;
    this.prefillScores = parsePrefillPair(query);
    this.prefillApplied = false;
    this.hasUserEditedScore = false;
    if (prevMatchId !== matchId) {
      this._freshnessMatch = null;
      this._freshnessMatchId = null;
      this._freshnessServerOffset = null;
      this.clearFreshnessTimer();
      this.idempotencyKey = null;
      this.lastPayload = null;
      this.detailRequestSerial += 1;
      this.crowdRequestSerial += 1;
      this.setData({ match: null });
    }
    if (typeof this.unsubscribeAuthRestored === "function") {
      this.unsubscribeAuthRestored();
      this.unsubscribeAuthRestored = null;
    }
    if (authService && typeof authService.onAuthRestored === "function") {
      this.unsubscribeAuthRestored = authService.onAuthRestored(() => {
        if (!this.unloaded && this.data.matchId && !this.data.submitting) {
          return this.loadDetail();
        }
      });
    }
    this.rememberLoginGeneration();
    this.setData({ matchId });
    this.loadDetail();
  },

  onUnload() {
    this.unloaded = true;
    this.clearFreshnessTimer();
    if (typeof this.unsubscribeAuthRestored === "function") {
      this.unsubscribeAuthRestored();
      this.unsubscribeAuthRestored = null;
    }
    this.detailRequestSerial += 1;
    this.crowdRequestSerial += 1;
  },

  syncFreshnessClock() {
    const match = this._freshnessMatch;
    if (!match) return;
    const offset = Number.isFinite(this._freshnessServerOffset) ? this._freshnessServerOffset : 0;
    const freshness = computeFreshnessClient({
      in_progress: match.match_status === "live" || match.live_phase === "halftime",
      archived: match.match_status === "finished",
      last_valid_observed_at: match.last_valid_observed_at,
      server_now: match.server_now,
      freshness_thresholds_s: match.freshness_thresholds_s,
      freshness_since: match.freshness_since,
      now_ms: Date.now() + offset,
    });
    this.setData({
      freshness: freshness.freshness,
      freshnessText: freshness.freshness_text || "",
    });
  },

  startFreshnessTimer() {
    this.clearFreshnessTimer();
    if (!this._freshnessMatch) return;
    if (this._freshnessMatch.match_status !== "live") return;
    this._freshnessTimer = setInterval(() => {
      if (typeof this.syncFreshnessClock === "function") this.syncFreshnessClock();
    }, 15000);
  },

  clearFreshnessTimer() {
    if (this._freshnessTimer) {
      clearInterval(this._freshnessTimer);
      this._freshnessTimer = null;
    }
  },

  onHide() {
    this.clearFreshnessTimer();
  },

  onShow() {
    if (this._freshnessMatch) {
      this.syncFreshnessClock();
      this.startFreshnessTimer();
    }
    if (!this.hasShown) {
      this.hasShown = true;
      return;
    }
    const generationChanged = this.loginGeneration !== undefined && this.loginGeneration !== currentLoginGeneration();
    if (generationChanged) {
      this.rememberLoginGeneration();
      if (this.data.matchId) {
        return this.loadDetail();
      }
      return;
    }
    if (!this.data.submitting && this.data.matchId) {
      return this.loadDetail();
    }
  },

  ensureIntentKey() {
    if (!this.idempotencyKey) {
      this.idempotencyKey = createUuidV4();
    }
  },

  getSnapshotStore() {
    if (!this.snapshotStore) this.snapshotStore = createMatchSnapshotStore();
    return this.snapshotStore;
  },

  loadDetail() {
    if (this.unloaded) return Promise.resolve();
    if (!this.data.matchId) {
      this.setData({ state: "error", errorMessage: "缺少比赛 id" });
      return Promise.resolve();
    }
    const loginGeneration = this.rememberLoginGeneration();
    const serial = ++this.detailRequestSerial;
    const matchId = this.data.matchId;
    const hasDetail = !!(this.data.match && this.data.match.match_id);
    if (hasDetail) {
      this.setData({ refreshing: true, errorMessage: "" });
    } else {
      this.setData({ state: "loading", refreshing: false, errorMessage: "" });
    }
    let pending;
    try {
      pending = Promise.resolve(getMatchDetail(matchId));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then((result) => {
      if (this.unloaded) return;
      if (serial !== this.detailRequestSerial || matchId !== this.data.matchId) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.applyDetailResult(result);
    }).catch((error) => {
      if (this.unloaded) return;
      if (serial !== this.detailRequestSerial || matchId !== this.data.matchId) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.setData({
        state: "error",
        refreshing: false,
        errorMessage: (error && error.message) || "加载失败，请重试",
        submitting: false,
      });
    });
  },

  applyDetailResult(result) {
    if (!result || typeof result !== "object") {
      this.setData({
        state: "error",
        refreshing: false,
        errorMessage: "加载失败，请重试",
      });
      return;
    }
    if (result.statusCode === 429 && result.code === "RATE_LIMITED") {
      this.setData({
        state: "error",
        refreshing: false,
        errorMessage: result.message || result.code,
      });
      return;
    }
    if (result.statusCode !== 200) {
      this.setData({
        state: "error",
        refreshing: false,
        errorMessage: result.message || String(result.code || result.statusCode),
      });
      return;
    }
    const data = result.data || {};
    // 按比赛 ID 和请求代次保存最近有效快照：倒退响应保留整组比分/阶段/分钟/观测时间，
    // 资格、取消提示与封盘字段仍按新响应更新。
    const matchId = data.match_id || this.data.matchId;
    const queryKey = `detail:${matchId}`;
    const store = this.getSnapshotStore();
    const requestSerial = this.detailRequestSerial;
    const cached = store.get(queryKey, matchId);
    const newerEntry = Boolean(cached && store.hasNewer(queryKey, matchId, requestSerial));
    const sameFreshnessMatch = Boolean(
      this._freshnessMatch && (this._freshnessMatch.match_id || this._freshnessMatchId) === matchId
    );
    const previous = cached
      ? cached.snapshot
      : (sameFreshnessMatch ? snapshotOf(this._freshnessMatch) : null);
    let match;
    let regressed;
    if (newerEntry) {
      match = Object.assign({}, data, cached.snapshot);
      regressed = true;
    } else {
      ({ item: match, regressed } = resolveMatchSnapshot(previous, data));
    }
    if (regressed) {
      if (cached && Number.isFinite(cached.offset)) {
        this._freshnessServerOffset = cached.offset;
      } else if (!sameFreshnessMatch || !Number.isFinite(this._freshnessServerOffset)) {
        this._freshnessServerOffset = serverClockOffsetMs(match.server_now, Date.now());
      }
    } else {
      this._freshnessServerOffset = serverClockOffsetMs(match.server_now, Date.now());
    }
    this._freshnessMatchId = matchId;
    if (!newerEntry) {
      store.save(queryKey, matchId, {
        snapshot: snapshotOf(match),
        serial: requestSerial,
        offset: this._freshnessServerOffset,
      });
    }
    this.applyMatch(match);
  },

  applyMatch(match) {
    const reason = match.can_predict_reason === undefined ? null : match.can_predict_reason;
    const canSubmit = match.can_predict === true && reason === null;
    if (canSubmit) {
      this.ensureIntentKey();
    }
    const myPrediction = match.my_prediction || null;
    const cancelledEarlyStart = Boolean(myPrediction && myPrediction.eligibility === "cancelled_early_start");
    const cancelled = match.match_status === "cancelled" || match.settlement_status === "voided" || cancelledEarlyStart;
    this._freshnessMatch = match;
    const freshnessOffset = Number.isFinite(this._freshnessServerOffset) ? this._freshnessServerOffset : 0;
    const freshness = computeFreshnessClient({
      in_progress: match.match_status === "live" || match.live_phase === "halftime",
      archived: match.match_status === "finished",
      last_valid_observed_at: match.last_valid_observed_at,
      server_now: match.server_now,
      freshness_thresholds_s: match.freshness_thresholds_s,
      freshness_since: match.freshness_since,
      now_ms: Date.now() + freshnessOffset,
    });
    const unsettledText = match.match_status === "postponed"
      ? "比赛延期"
      : match.match_status === "abandoned"
        ? "比赛腰斩"
        : "等待比赛结算";
    const homePresented = presentTeam(match.home_team, match.league_id);
    const awayPresented = presentTeam(match.away_team, match.league_id);
    const scoreCaption = SCORE_CAPTION[match.match_status] || "开球时间";
    const kickoffText = formatKickoff(match.kickoff_at);
    const roundText = formatRound(match.round_id, match.league_id, match.stage, match.round_name);
    const leagueName = formatLeagueName(match.league_id, match.competition_name);
    const leagueLogo = LEAGUE_LOGOS[match.league_id] || "";
    const leagueRoundText = leagueName && roundText
      ? `${leagueName} · ${roundText}`
      : (leagueName || roundText);
    const hasRegularScore =
      match.regular_home_score !== null &&
      match.regular_home_score !== undefined &&
      match.regular_away_score !== null &&
      match.regular_away_score !== undefined;
    const displayScore = resolveDisplayScore(match);
    const isDarkScoreBug =
      match.match_status === "live" ||
      match.match_status === "finished" ||
      hasRegularScore;
    const scoreBugSubText = match.match_status === "scheduled"
      ? (extractKickoffTime(kickoffText) || scoreCaption)
      : scoreCaption;
    const myPredictionChipText = myPrediction
      ? (cancelled
        ? "不计分"
        : myPrediction.exact_hit === true
          ? "精确命中"
          : myPrediction.wdl_hit === true
            ? "赛果命中"
            : myPrediction.match_score === null
              ? "已锁定"
              : "未命中")
      : "";
    const myPredictionChipClass = myPrediction
      ? (cancelled
        ? "chip-done"
        : myPrediction.exact_hit === true
          ? "chip-brand"
          : myPrediction.wdl_hit === true || myPrediction.match_score === null
            ? "chip-hit"
            : "chip-done")
      : "chip-hit";
    let nextHomeScore = this.data.homeScore;
    let nextAwayScore = this.data.awayScore;
    let nextPrefillBannerText = canSubmit ? this.data.prefillBannerText : "";
    if (canSubmit && this.prefillScores && !this.prefillApplied && !this.hasUserEditedScore) {
      nextHomeScore = this.prefillScores.homeScore;
      nextAwayScore = this.prefillScores.awayScore;
      nextPrefillBannerText = `已为你预填分享卡预测 ${nextHomeScore} : ${nextAwayScore}，可调整后提交`;
      this.prefillApplied = true;
      this.prefillScores = null;
    }
    let statusText = STATUS_TEXT[match.match_status] || match.match_status;
    const liveLabel =
      match.match_status === "live" || match.match_status === "finished"
        ? formatLiveLabel(match)
        : null;
    if (liveLabel) statusText = liveLabel;
    this.setData({
      state: "ready",
      refreshing: false,
      match,
      regularScoreText: formatRegularScore(match),
      displayScoreHome: displayScore === null ? null : displayScore.home,
      displayScoreAway: displayScore === null ? null : displayScore.away,
      hasDisplayScore: displayScore !== null,
      scoreCaption,
      scoreBugSubText,
      isDarkScoreBug,
      leagueName,
      leagueLogo,
      leagueRoundText,
      statusChipClass: statusChipClass(match.match_status),
      prefillBannerText: nextPrefillBannerText,
      myPrediction,
      myPredictionChipText,
      myPredictionChipClass,
      // 同 deadlineText：submitted_at 是云端 ISO 字符串，必须格式化后再插值。
      submittedText: myPrediction ? formatKickoff(myPrediction.submitted_at) : "",
      myPredictionScore: myPrediction
        ? myPrediction.pred_home_score + " : " + myPrediction.pred_away_score
        : "",
      myMatchScoreText: myPrediction ? (cancelled ? "—" : settlementText(myPrediction.match_score)) : "",
      myWdlHitText: myPrediction ? (cancelled ? "—" : settlementText(myPrediction.wdl_hit)) : "",
      myExactHitText: myPrediction ? (cancelled ? "—" : settlementText(myPrediction.exact_hit)) : "",
      predictionPointsText: myPrediction
        ? (cancelled ? "不计分" : myPrediction.match_score !== null ? `+${myPrediction.match_score}` : "待结算")
        : "待结算",
      predictionResultText: myPrediction
        ? (cancelledEarlyStart
          ? "已取消，提交时比赛已开赛"
          : cancelled
          ? (match.match_status === "abandoned" ? "比赛腰斩 · 不计分" : "比赛取消 · 不计分")
          : myPrediction.exact_hit === true
            ? "精确命中"
            : myPrediction.wdl_hit === true
              ? "赛果命中"
              : myPrediction.match_score === null
                ? unsettledText
                : "未命中")
        : "",
      canSubmit,
      submitDisabledReason: canSubmit ? "" : reasonText(reason),
      identityMissing: reason === "AUTH_REQUIRED",
      userDeleted: reason === "USER_DELETED",
      errorMessage: "",
      formError: "",
      submitting: false,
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
      kickoffText,
      roundText,
      // 截止时间必须格式化后再上屏：云端返回的是 ISO 字符串，
      // 直接在 WXML 里插值会把 2026-11-06T19:50:00.000Z 原样显示给用户。
      deadlineText: formatKickoff(match.prediction_deadline_at),
      freshness: freshness.freshness,
      freshnessText: freshness.freshness_text || "",
      freshnessThresholdsS: freshness.freshness_thresholds_s,
      freshnessSince: freshness.freshness_since,
      serverNow: match.server_now || "",
      lastValidObservedAt: match.last_valid_observed_at || null,
      statusText,
      liveLabel,
      scoreLine: formatScoreLine(match),
      homeScore: nextHomeScore,
      awayScore: nextAwayScore,
      derivedResultText: derivedResult(nextHomeScore, nextAwayScore),
    });
    this.startFreshnessTimer();
    this.loadCrowd(match);
  },

  loadCrowd(match) {
    if (this.unloaded) return;
    const loginGeneration = this.rememberLoginGeneration();
    const serial = ++this.crowdRequestSerial;
    const plan = crowdPlan({ match, identityMissing: this.data.identityMissing });
    if (plan === "hidden") {
      this.setData({ crowdState: "ready", crowdKind: "hidden", crowdSegments: [], crowdComparisonText: "" });
      return;
    }
    if (plan === "guest") {
      this.setData({ crowdState: "ready", crowdKind: "guest", crowdMessage: COPY.guest, crowdSegments: [], crowdComparisonText: "" });
      return;
    }
    if (plan === "locked") {
      this.setData({ crowdState: "ready", crowdKind: "locked", crowdMessage: COPY.locked, crowdSegments: [], crowdComparisonText: "" });
      return;
    }
    this.setData({ crowdState: "loading", crowdKind: "loading", crowdSegments: [], crowdComparisonText: "" });
    let pending;
    try {
      pending = Promise.resolve(getMatchCrowd(this.data.matchId));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then((response) => {
      if (this.unloaded) return;
      if (serial !== this.crowdRequestSerial || this.data.matchId !== match.match_id) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      if (!response || typeof response !== "object") {
        this.setData({ crowdState: "error", crowdKind: "error", crowdMessage: COPY.failed, crowdSegments: [], crowdComparisonText: "" });
        return;
      }
      if (response.statusCode === 401 && response.code === "UNAUTHORIZED") {
        this.setData({ identityMissing: true, crowdState: "ready", crowdKind: "guest", crowdMessage: COPY.guest, crowdSegments: [], crowdComparisonText: "" });
        return;
      }
      if (response.statusCode === 409 && response.code === "USER_DELETED") {
        const nextMatch = this.data.match
          ? Object.assign({}, this.data.match, { can_predict: false, can_predict_reason: "USER_DELETED" })
          : this.data.match;
        this.setData({
          match: nextMatch,
          canSubmit: false,
          identityMissing: false,
          userDeleted: true,
          submitDisabledReason: REASON_TEXT.USER_DELETED,
          crowdState: "idle",
          crowdKind: "hidden",
          crowdMessage: "",
          crowdSegments: [],
          crowdComparisonText: "",
          crowdFooter: "",
        });
        return;
      }
      if (response.statusCode !== 200) {
        this.setData({ crowdState: "error", crowdKind: "error", crowdMessage: COPY.failed, crowdSegments: [], crowdComparisonText: "" });
        return;
      }
      const card = crowdCard({ response, match, myPrediction: match.my_prediction });
      this.setData({
        crowdState: "ready",
        crowdKind: card.kind,
        crowdMessage: card.message || "",
        crowdSegments: card.segments || [],
        crowdComparisonText: card.comparisonText || "",
        crowdFooter: card.footer || "",
      });
    }).catch(() => {
      if (this.unloaded) return;
      if (serial !== this.crowdRequestSerial || this.data.matchId !== match.match_id) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.setData({ crowdState: "error", crowdKind: "error", crowdMessage: COPY.failed, crowdSegments: [], crowdComparisonText: "" });
    });
  },

  onCrowdRetry() {
    if (this.data.match) this.loadCrowd(this.data.match);
  },

  onScoreStep(event) {
    if (this.data.submitting) return;
    const side = event.currentTarget.dataset.side;
    const delta = Number(event.currentTarget.dataset.delta);
    if ((side !== "home" && side !== "away") || !Number.isFinite(delta)) return;
    this.hasUserEditedScore = true;
    const current = Number(this.data[`${side}Score`]) || 0;
    const score = Math.max(0, Math.min(20, current + delta));
    const home = side === "home" ? score : this.data.homeScore;
    const away = side === "away" ? score : this.data.awayScore;
    this.setData({
      [`${side}Score`]: score,
      derivedResultText: derivedResult(home, away),
      formError: "",
    });
    this.ensureIntentKey();
  },

  onSessionTap() {
    wx.navigateTo({ url: "/pages/session/session?return_to=match-detail" });
  },

  onHomeScoreInput(event) {
    this.hasUserEditedScore = true;
    this.setData({ homeScore: event.detail.value, formError: "" });
    if (this.data.canSubmit) {
      this.ensureIntentKey();
    }
  },

  onAwayScoreInput(event) {
    this.hasUserEditedScore = true;
    this.setData({ awayScore: event.detail.value, formError: "" });
    if (this.data.canSubmit) {
      this.ensureIntentKey();
    }
  },

  onSubmit() {
    if (this.data.submitting || !this.data.canSubmit) {
      return;
    }
    const previousGeneration = this.loginGeneration;
    const loginGeneration = this.rememberLoginGeneration();
    if (previousGeneration !== undefined && previousGeneration !== loginGeneration) {
      return this.loadDetail();
    }
    const homeScore = typeof this.data.homeScore === "number"
      ? this.data.homeScore
      : parseScore(this.data.homeScore);
    const awayScore = typeof this.data.awayScore === "number"
      ? this.data.awayScore
      : parseScore(this.data.awayScore);
    if (homeScore === null || awayScore === null) {
      this.setData({ formError: "比分须为 0..20 整数" });
      return;
    }
    if (
      this.lastPayload &&
      (this.lastPayload.homeScore !== homeScore || this.lastPayload.awayScore !== awayScore)
    ) {
      this.idempotencyKey = createUuidV4();
    }
    this.ensureIntentKey();
    this.lastPayload = { homeScore, awayScore };
    const matchId = this.data.matchId;
    const submitAccount = readAuthUserId();
    this.setData({ submitting: true, formError: "" });
    let pending;
    try {
      pending = Promise.resolve(submitPrediction({
        idempotencyKey: this.idempotencyKey,
        matchId,
        homeScore,
        awayScore,
      }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then((result) => {
      // 成功提交的待刷新标记必须先于页面存活/切场判断写入：
      // 从预测页进入详情提交后立即返回，下一次显示仍要能刷新出新记录。
      this.recordSubmittedPrediction(result, loginGeneration, submitAccount);
      if (this.unloaded) return;
      if (matchId !== this.data.matchId) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.applySubmitResult(result);
    }).catch((error) => {
      if (this.unloaded) return;
      if (matchId !== this.data.matchId) return;
      const stale = this.handleStaleLoginGeneration(loginGeneration);
      if (stale) return stale;
      this.setData({
        submitting: false,
        formError: (error && error.message) || "提交失败，请重试",
      });
    });
  },

  /**
   * 提交成功（或服务端确认已提交）时写一次待刷新标记。
   * 只在登录代次未变、两端非空账号不冲突时写入；归属依次取发起账号、当前账号、无账号时 session。
   * 卸载后仍允许执行这唯一的存储操作，但不触发详情重载或 setData。
   */
  recordSubmittedPrediction(result, loginGeneration, submitAccount) {
    if (!result || typeof result !== "object") return;
    const status = result.statusCode;
    const alreadySubmitted = status === 409 && result.code === "PREDICTION_ALREADY_SUBMITTED";
    if (status !== 200 && status !== 201 && !alreadySubmitted) return;
    if (currentLoginGeneration() !== loginGeneration) return;
    const accountNow = readAuthUserId();
    if (submitAccount && accountNow && submitAccount !== accountNow) return;
    markMyPredictionsDirty(submitAccount || accountNow || "");
  },

  applySubmitResult(result) {
    if (!result || typeof result !== "object") {
      this.setData({
        submitting: false,
        formError: "提交失败，请重试",
      });
      return;
    }
    const ok = result.statusCode === 200 || result.statusCode === 201;
    if (ok) {
      this.idempotencyKey = null;
      this.lastPayload = null;
      this.setData({ submitting: false, canSubmit: false, prefillBannerText: "", formError: "" });
      this.loadDetail();
      return;
    }
    if (result.statusCode === 401 && result.code === "UNAUTHORIZED") {
      this.setData({
        submitting: false,
        canSubmit: false,
        identityMissing: true,
        submitDisabledReason: REASON_TEXT.AUTH_REQUIRED,
        formError: "",
      });
      return;
    }
    if (result.statusCode === 409 && result.code === "USER_DELETED") {
      this.crowdRequestSerial += 1;
      const nextMatch = this.data.match
        ? Object.assign({}, this.data.match, { can_predict: false, can_predict_reason: "USER_DELETED" })
        : this.data.match;
      this.setData({
        match: nextMatch,
        submitting: false,
        canSubmit: false,
        identityMissing: false,
        userDeleted: true,
        submitDisabledReason: REASON_TEXT.USER_DELETED,
        formError: "",
        crowdState: "idle",
        crowdKind: "hidden",
        crowdMessage: "",
        crowdSegments: [],
        crowdComparisonText: "",
        crowdFooter: "",
      });
      return;
    }
    if (result.statusCode === 409 && result.code === "PREDICTION_ALREADY_SUBMITTED") {
      this.idempotencyKey = null;
      this.lastPayload = null;
      this.setData({ submitting: false, canSubmit: false, formError: "" });
      this.loadDetail();
      return;
    }
    if (result.statusCode === 409 && result.code === "MATCH_NOT_PREDICTABLE") {
      this.idempotencyKey = null;
      this.lastPayload = null;
      this.setData({ submitting: false });
      this.loadDetail();
      return;
    }
    if (result.statusCode === 409 && result.code === "PREDICTION_LOCKED") {
      this.idempotencyKey = null;
      this.lastPayload = null;
      this.setData({
        submitting: false,
        canSubmit: false,
        submitDisabledReason: REASON_TEXT.CLOSED,
        formError: "",
      });
      this.loadDetail();
      return;
    }
    if (result.statusCode === 409 && result.code === "IDEMPOTENCY_KEY_REUSED") {
      this.idempotencyKey = createUuidV4();
      this.lastPayload = null;
      this.setData({
        submitting: false,
        formError: result.message || result.code,
      });
      return;
    }
    if (result.statusCode === 422) {
      this.setData({
        submitting: false,
        formError: result.message || result.code,
      });
      return;
    }
    if (result.statusCode === 429 && result.code === "RATE_LIMITED") {
      this.setData({
        submitting: false,
        formError: result.message || result.code,
      });
      return;
    }
    this.setData({
      submitting: false,
      formError: result.message || String(result.code || result.statusCode || "网络错误"),
    });
  },

  onRetry() {
    this.loadDetail();
  },

  onShareAppMessage() {
    const shareConfig = require("../../utils/share-config.js");
    return shareConfig.matchDetailShare({
      matchId: this.data.matchId,
      homeName: this.data.homeNameZh,
      awayName: this.data.awayNameZh,
    });
  },

  onShareTimeline() {
    const shareConfig = require("../../utils/share-config.js");
    return shareConfig.matchDetailTimeline({
      matchId: this.data.matchId,
      homeName: this.data.homeNameZh,
      awayName: this.data.awayNameZh,
    });
  },
});
