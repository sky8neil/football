const config = require("../../config.js");
const { getMyShareCard, getShareCardForUser } = require("../../services/share-card.js");
const {
  isPlaceholderLogo,
  resolveFavoriteTeamSync,
  resolveFavoriteTeamRemote,
} = require("../../services/teams.js");
const { formatRound, formatKickoff, formatLeagueName } = require("../../utils/match-presentation.js");
const { presentTeam } = require("../../utils/team-presentation.js");
const { findTeam } = require("../../utils/team-registry.js");
const { PLACEHOLDER } = require("../../utils/logo-registry.js");
const { isAuthSessionActive, readAuthSession, readAuthUserId, writeAuthUserId } = require("../../utils/auth-storage.js");
const { normalizeRoundId } = require("../../utils/round-id.js");
let profileService = null;
try {
  profileService = require("../../services/profile.js");
} catch (_error) {
  profileService = null;
}
let authService = null;
try {
  authService = require("../../services/auth.js");
} catch (_error) {
  authService = null;
}

function currentLoginGeneration() {
  if (!authService || typeof authService.getLoginGeneration !== "function") return 0;
  const value = authService.getLoginGeneration();
  return Number.isFinite(value) ? value : 0;
}

const DELETED_API_DISPLAY_NAME = "\u5df2\u6ce8\u9500\u7528\u6237";
const HISTORICAL_DISPLAY_NAME = "历史用户";
const FULL_SUMMARY_SETTLED_THRESHOLD = 3;

function readQueryValue(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function resolveFavoriteTeam(favoriteTeamId, isDeleted) {
  const { needsRemoteLookup: _needsRemoteLookup, ...team } = resolveFavoriteTeamSync(
    isDeleted ? null : favoriteTeamId,
    { findTeam, presentTeam, placeholder: PLACEHOLDER },
  );
  return team;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function formatGeneratedAt(iso) {
  const time = Date.parse(iso || "");
  if (!Number.isFinite(time)) return "";
  const date = new Date(time + 8 * 60 * 60 * 1000);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

const MAX_DEADLINE_TIMER_MS = 86_400_000;

function readDeadlineMs(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : null;
}

function presentMatchItem(item, leagueId, options = {}) {
  const row = item || {};
  const isOwner = Boolean(options && options.isOwner);
  const nowMs = Number.isFinite(options && options.nowMs) ? options.nowMs : Date.now();
  const homePresented = presentTeam(row.home_team, leagueId);
  const awayPresented = presentTeam(row.away_team, leagueId);
  const matchId = readQueryValue(row.match_id) || "";
  const predHome = Number(row.pred_home_score);
  const predAway = Number(row.pred_away_score);
  const validPred =
    Number.isInteger(predHome) &&
    predHome >= 0 &&
    predHome <= 20 &&
    Number.isInteger(predAway) &&
    predAway >= 0 &&
    predAway <= 20;
  const deadlineAtMs = readDeadlineMs(row.prediction_deadline_at);
  // 服务端已关闭的场次保持关闭；本地按估算的服务端时间再核对一次截止时间。
  const isPredictionClosed =
    row.is_prediction_closed === true ||
    (deadlineAtMs !== null && deadlineAtMs <= nowMs);
  const isOpenScheduled = Boolean(
    matchId &&
    validPred &&
    row.match_status === "scheduled" &&
    !isPredictionClosed,
  );
  const canFollow = !isOwner && isOpenScheduled;
  const cancelledEarlyStart = row.eligibility === "cancelled_early_start";
  const cancelled = row.match_status === "cancelled" || row.settlement_status === "voided" || cancelledEarlyStart;
  const hasActualScore =
    row.regular_home_score !== null &&
    row.regular_home_score !== undefined &&
    row.regular_away_score !== null &&
    row.regular_away_score !== undefined;
  const actualText = cancelled
    ? "—"
    : hasActualScore
      ? `${row.regular_home_score} : ${row.regular_away_score}`
      : "";
  const settled =
    !cancelled &&
    row.settlement_status === "settled" &&
    row.match_score !== null &&
    row.match_score !== undefined;

  let statusText = "待开赛";
  let statusClass = "pending";
  let pointsText = "";
  let headChipText = "待开赛";
  let headChipClass = "chip-done";
  let footChipText = "查看详情";
  let footChipClass = "chip-done";
  let rowClass = "";

  if (cancelledEarlyStart) {
    statusClass = "voided";
    statusText = "已取消，提交时比赛已开赛";
    pointsText = "不计分";
    headChipText = "已取消";
    headChipClass = "chip-done";
    footChipText = "已取消";
    footChipClass = "chip-done";
    rowClass = "";
  } else if (canFollow) {
    statusText = "未开赛 · 可预测";
    statusClass = "open";
    headChipText = "未开赛";
    headChipClass = "chip-brand";
    rowClass = "is-open";
  } else if (isOpenScheduled && isOwner) {
    statusText = "待开赛 · 已预测";
    statusClass = "open";
    pointsText = "待结算";
    headChipText = "未开赛";
    headChipClass = "chip-brand";
    footChipText = "已锁定";
    footChipClass = "chip-hit";
    rowClass = "is-open";
  } else if (row.match_status === "scheduled") {
    statusText = "已截止 · 未开赛";
    statusClass = "closed";
    pointsText = "待结算";
    headChipText = "已截止";
    headChipClass = "chip-done";
    footChipText = "待结算";
  } else if (row.match_status === "live") {
    statusText = "进行中 · 未完赛";
    statusClass = "live";
    pointsText = "未完赛";
    headChipText = "未完赛";
    headChipClass = "chip-live";
    footChipText = "等待完场";
    rowClass = "is-live";
  } else if (row.match_status === "postponed") {
    statusText = "比赛延期 · 未完赛";
    statusClass = "postponed";
    pointsText = "未完赛";
    headChipText = "比赛延期";
    headChipClass = "chip-live";
    footChipText = "未完赛";
    rowClass = "is-live";
  } else if (row.match_status === "abandoned") {
    statusText = "比赛腰斩 · 不计分";
    statusClass = "voided";
    pointsText = "不计分";
    headChipText = "比赛腰斩";
    headChipClass = "chip-done";
    footChipText = "不计分";
  } else if (cancelled) {
    statusText = "比赛取消 · 不计分";
    statusClass = "voided";
    pointsText = "不计分";
    headChipText = "比赛取消";
    headChipClass = "chip-done";
    footChipText = "不计分";
  } else if (settled) {
    headChipText = "";
    headChipClass = "";
    if (row.exact_hit === true) {
      statusText = "已结算 · 精确命中";
      statusClass = "exact";
      footChipText = `精确命中 +${row.match_score} 分`;
      footChipClass = "chip-brand";
      rowClass = "is-hit";
    } else if (row.wdl_hit === true) {
      statusText = "已结算 · 胜平负命中";
      statusClass = "hit";
      footChipText = `赛果命中 +${row.match_score} 分`;
      footChipClass = "chip-hit";
      rowClass = "is-hit";
    } else {
      statusText = "已结算 · 未命中";
      statusClass = "miss";
      footChipText = `未命中 +${row.match_score} 分`;
      footChipClass = "chip-done";
    }
    pointsText = `+${row.match_score}`;
  } else {
    statusText = "已完场 · 待结算";
    statusClass = "pending";
    pointsText = "待结算";
    headChipText = "待结算";
    headChipClass = "chip-done";
    footChipText = "待结算";
  }

  return {
    matchId,
    homeNameZh: homePresented.nameZh,
    awayNameZh: awayPresented.nameZh,
    homeLogo: homePresented.logo,
    awayLogo: awayPresented.logo,
    homeIsPlaceholder: Boolean(homePresented.isPlaceholderLogo),
    awayIsPlaceholder: Boolean(awayPresented.isPlaceholderLogo),
    homeMonogram: homePresented.monogram || "",
    awayMonogram: awayPresented.monogram || "",
    kickoffText: formatKickoff(row.kickoff_at),
    predictionText: validPred ? `${predHome} : ${predAway}` : "—",
    predHomeScore: validPred ? predHome : null,
    predAwayScore: validPred ? predAway : null,
    actualText,
    actualLabel: row.match_status === "live" ? "实时" : "实际",
    statusText,
    statusClass,
    headChipText,
    headChipClass,
    footChipText,
    footChipClass,
    rowClass,
    pointsText,
    canFollow,
    matchStatus: row.match_status,
    isPredictionClosed,
    deadlineAtMs,
    followText: "跟",
    detailText: "查看详情",
  };
}

function presentCard(data, options = {}) {
  const payload = data || {};
  const isOwner = Boolean(options && options.isOwner);
  const nowMs = Number.isFinite(options && options.nowMs) ? options.nowMs : Date.now();
  const settledCount = Number(payload.round_predictions) || 0;
  const showFullSummary = settledCount > FULL_SUMMARY_SETTLED_THRESHOLD;
  const rawDisplayName = payload.display_name || "预言家";
  const isDeleted = rawDisplayName === DELETED_API_DISPLAY_NAME;
  const displayName = isDeleted ? HISTORICAL_DISPLAY_NAME : rawDisplayName;
  const favoriteTeam = resolveFavoriteTeam(payload.favorite_team_id || null, isDeleted);
  const rawMatches = Array.isArray(payload.matches) ? payload.matches : [];
  const leagueName = formatLeagueName(payload.league_id, payload.competition_name, payload.league_id);
  const roundText = formatRound(payload.round_id, payload.league_id, payload.stage, payload.round_name);
  const numericRoundScore = Number(payload.round_score);
  const roundScoreText = Number.isFinite(numericRoundScore)
    ? (numericRoundScore > 0 ? `+${numericRoundScore}` : String(numericRoundScore))
    : "0";
  return {
    displayName,
    isDeleted,
    ...favoriteTeam,
    leagueName,
    leagueId: payload.league_id,
    seasonId: payload.season_id,
    roundId: payload.round_id,
    seasonLabel: payload.season_label,
    roundText,
    settledCount,
    showFullSummary,
    cardTitle: showFullSummary ? "本轮战绩" : "本轮晒预测",
    pageTitle: isDeleted ? "历史战绩单" : (showFullSummary ? "本轮战绩单" : "本轮预测单"),
    kickerText: `${leagueName} · ${roundText}${showFullSummary ? "战绩" : "预测"}`,
    wdlHits: payload.round_wdl_hits,
    exactHits: payload.round_exact_hits,
    roundScore: payload.round_score,
    roundScoreText,
    careerPoints: payload.career_points,
    seasonLevel: payload.season_level,
    levelSeasonText: String(payload.level_season_id || "").replace(/_/g, "/"),
    generatedAtText: formatGeneratedAt(payload.generated_at),
    userId: payload.user_id,
    shareToken: readQueryValue(payload.share_token),
    matches: rawMatches.map((item) => presentMatchItem(item, payload.league_id, { isOwner, nowMs })),
  };
}

function compactRoundLabel(roundText, roundId, leagueId) {
  const text = roundText || formatRound(roundId, leagueId) || "";
  return String(text).replace(/\s/g, "");
}

function isShareableCard(card) {
  if (!card) return false;
  return Boolean(
    readQueryValue(card.userId) &&
    readQueryValue(card.leagueId) &&
    readQueryValue(card.seasonId) &&
    readQueryValue(card.roundId),
  );
}

function buildShareQuery(card) {
  const parts = [
    `user_id=${encodeURIComponent(card.userId)}`,
    `league_id=${encodeURIComponent(card.leagueId)}`,
    `season_id=${encodeURIComponent(card.seasonId)}`,
    `round_id=${encodeURIComponent(card.roundId)}`,
  ];
  const shareToken = readQueryValue(card.shareToken);
  if (shareToken) {
    parts.push(`share_token=${encodeURIComponent(shareToken)}`);
  }
  return parts.join("&");
}

function buildShareTitle(card) {
  const displayName = card.displayName || "预测分享卡";
  const leagueName = formatLeagueName(card.leagueId, card.leagueName, "");
  const roundLabel = compactRoundLabel(card.roundText, card.roundId, card.leagueId) || "第?轮";
  if (card.showFullSummary) {
    const hasScore =
      card.roundScore !== null &&
      card.roundScore !== undefined &&
      Number.isFinite(Number(card.roundScore));
    const roundScore = hasScore ? Number(card.roundScore) : 0;
    return `${displayName} ${leagueName}${roundLabel}战绩：已拿 ${roundScore} 分`;
  }
  return `${displayName} 晒出了${leagueName}${roundLabel}预测`;
}

const SHARE_MENU_OPTIONS = { menus: ["shareAppMessage", "shareTimeline"] };
const MATCHES_TAB_PATH = "/pages/matches/matches";
const MY_PREDICTIONS_ROUTE = "pages/my-predictions/my-predictions";
const MY_PREDICTIONS_PATH = "/pages/my-predictions/my-predictions";

Page({
  data: {
    state: "picker",
    mode: "preview",
    sharerId: null,
    shareToken: null,
    card: null,
    errorKind: "",
    errorMessage: "",
    selectedLeagueId: null,
    selectedSeasonId: null,
    selectedRoundId: null,
  },

  requestSerial: 0,
  unloaded: false,
  visible: false,
  hasShown: false,
  loginGeneration: 0,
  authUserId: null,
  pendingContextReload: false,
  requestContext: null,
  cardInFlight: false,
  refreshPending: false,
  leftWhileLoading: false,
  rawPayload: null,
  ownerView: false,
  generatedAtMs: null,
  receivedAtMs: null,
  clockFloorMs: null,
  deadlineTimer: null,
  pendingLoginRetry: false,
  loginReturnContext: null,

  onLoad(query) {
    this.unloaded = false;
    this.visible = false;
    this.hasShown = false;
    this.loginGeneration = currentLoginGeneration();
    this.authUserId = readAuthUserId() || null;
    this.pendingContextReload = false;
    this.requestContext = null;
    const options = query || {};
    const userId = readQueryValue(options.user_id);
    const leagueId = readQueryValue(options.league_id);
    const seasonId = readQueryValue(options.season_id);
    const shareToken = readQueryValue(options.share_token);
    const mode = userId ? "receiver" : "preview";
    // 仅带签名的接收页保留单数字原文；无签名旧链接与预览入口仍补零。
    const signedReceiver = mode === "receiver" && Boolean(shareToken);
    const roundId = normalizeRoundId(options.round_id, {
      preserveSingleDigit: signedReceiver,
    });
    const hasAll = Boolean(leagueId && seasonId && roundId);
    this.setData({
      mode,
      sharerId: userId,
      shareToken: userId ? shareToken : null,
      selectedLeagueId: leagueId,
      selectedSeasonId: seasonId,
      selectedRoundId: roundId,
      state: hasAll ? "loading" : "picker",
      card: null,
      errorKind: "",
      errorMessage: "",
    });
    this.syncShareMenu();
    if (hasAll) return this.loadCard();
    return Promise.resolve();
  },

  onShow() {
    this.visible = true;
    const wasShown = this.hasShown;
    // 入口先推进首次显示标记，登录返回、pending 与换号合并后不再走普通首显分支。
    this.hasShown = true;
    if (this.pendingLoginRetry && this.loginReturnContext) {
      // 登录返回优先级最高：恢复保存路由后重新读取身份，换代次不沿用旧账号。
      const generation = currentLoginGeneration();
      const generationChanged = generation !== this.loginGeneration;
      this.loginGeneration = generation;
      const loginUserId = this.resolveCurrentUserId();
      this.authUserId = loginUserId || (generationChanged ? null : this.authUserId);
      this.pendingLoginRetry = false;
      this.pendingContextReload = false;
      const isHttpTransport = (config.transport || "http") === "http";
      if (isHttpTransport && !isAuthSessionActive(readAuthSession(), new Date())) {
        // 登录未成功：保持登录提示，清旧敏感数据，不发起任何卡片请求。
        this.rawPayload = null;
        this.ownerView = false;
        this.generatedAtMs = null;
        this.receivedAtMs = null;
        this.clockFloorMs = null;
        this.loginReturnContext = null;
        this.refreshPending = false;
        this.leftWhileLoading = false;
        this.clearDeadlineTimer();
        if (this.data.card !== null) this.setData({ card: null });
        this.syncShareMenu();
        return Promise.resolve();
      }
      const context = this.loginReturnContext;
      this.loginReturnContext = null;
      this.setData({
        mode: context.mode,
        sharerId: context.sharerId,
        shareToken: context.shareToken || null,
        selectedLeagueId: context.leagueId,
        selectedSeasonId: context.seasonId,
        selectedRoundId: context.roundId,
        state: "loading",
        card: null,
        errorKind: "",
        errorMessage: "",
      });
      // 登录成功与 pending、换号合并为一次全量重载，发出前清相关标志。
      return this.loadCard();
    }
    if (this.syncAuthContext()) return Promise.resolve();
    if (this.pendingContextReload) {
      // 隐藏期间换号/换代次：返回时只按当前路由全量重载一次。
      this.pendingContextReload = false;
      return this.reloadRoute();
    }
    if (!wasShown) {
      // 首次 onShow 紧随 onLoad，首屏请求已经覆盖刷新需求，最多只补挂截止定时器。
      if (this.data.state === "card" && !this.syncOwnerView()) this.rerenderCard();
      return Promise.resolve();
    }
    if (this.data.state === "card") {
      // 先用估算的服务端时间重算截止状态，再静默刷新保持数据新鲜。
      if (!this.syncOwnerView()) this.rerenderCard();
      return this.silentRefreshCard();
    }
    if (this.data.state === "loading") {
      // 首次加载尚未完成就离开又返回：记录一次补刷需求，加载完成后合并成一次刷新。
      if (this.leftWhileLoading) {
        this.refreshPending = true;
        this.leftWhileLoading = false;
      }
    }
    return Promise.resolve();
  },

  onHide() {
    this.visible = false;
    if (this.data.state === "loading") {
      this.leftWhileLoading = true;
    }
    this.clearDeadlineTimer();
  },

  /** 当前账号：优先登录会话里的 user_id，其次持久化的 auth_user_id。 */
  resolveCurrentUserId() {
    return typeof readAuthUserId === "function" ? readAuthUserId() || "" : "";
  },

  /** 本代次有效账号：实时账号优先，实时为空时沿用页面保留账号。 */
  resolveEffectiveUserId() {
    return this.resolveCurrentUserId() || this.authUserId || "";
  },

  /**
   * 页面守卫通过后确认本人身份：缓存已是该值写零次，新确认值只写一次。
   * 与页面保留身份或实时账号冲突时拒绝写入并返回 false。
   */
  confirmSelfIdentity(userId) {
    const normalized = userId ? String(userId).trim() : "";
    if (!normalized) return false;
    const storedUserId = this.resolveCurrentUserId();
    if (this.authUserId && this.authUserId !== normalized) return false;
    if (storedUserId && storedUserId !== normalized) return false;
    this.authUserId = normalized;
    const context = this.requestContext;
    if (context && this.ownsRequest(context)) context.authUserId = normalized;
    if (storedUserId === normalized) return true;
    if (typeof writeAuthUserId === "function") writeAuthUserId(normalized);
    return true;
  },

  /**
   * 按最新身份重算本人视角。只改视角，不复用旧响应重新 applyPayload。
   * 返回 true 表示视角已变化并完成重绘。
   */
  syncOwnerView() {
    if (this.unloaded || this.data.state !== "card" || !this.rawPayload) return false;
    const payloadUserId = this.rawPayload.user_id ? String(this.rawPayload.user_id) : "";
    const effectiveUserId = this.resolveEffectiveUserId();
    const isOwner = this.data.mode === "preview"
      || Boolean(effectiveUserId && payloadUserId === effectiveUserId);
    if (isOwner === Boolean(this.ownerView)) return false;
    this.ownerView = isOwner;
    this.rerenderCard();
    return true;
  },

  /**
   * 统一校验登录代次与已知账号：代次变化或已知账号 A 变为非空 B 时作废旧上下文。
   * 同代次内 A 暂缺（续登录清缓存）仍记住 A；首次确认非空账号后再绑定。
   * 返回 true 表示已作废旧上下文（必要时已重载或置待重载）。
   */
  syncAuthContext() {
    const live = this.resolveLiveIdentity();
    const generationChanged = live.generation !== this.loginGeneration;
    const accountChanged = Boolean(
      live.userId && this.authUserId && live.userId !== this.authUserId,
    );
    if (!generationChanged && !accountChanged) {
      if (live.userId && !this.authUserId) this.bindIdentity(live.userId);
      return false;
    }
    this.invalidateForIdentityChange(live);
    return true;
  },

  resolveLiveIdentity() {
    return {
      generation: currentLoginGeneration(),
      userId: this.resolveCurrentUserId(),
    };
  },

  /** 首次确认非空身份：同步页面与本轮仍有效的请求上下文。缓存已是该值时零写入。 */
  bindIdentity(userId) {
    const normalized = userId ? String(userId).trim() : "";
    if (!normalized) return false;
    if (this.authUserId && this.authUserId !== normalized) return false;
    this.authUserId = normalized;
    const context = this.requestContext;
    if (context && this.ownsRequest(context)) context.authUserId = normalized;
    return true;
  },

  /** 作废旧上下文：递增序号、清锁/队列/原始数据/展示卡/定时器并关闭分享菜单。 */
  invalidateForIdentityChange(live) {
    const generationChanged = live.generation !== this.loginGeneration;
    this.requestSerial += 1;
    this.requestContext = null;
    this.cardInFlight = false;
    this.refreshPending = false;
    this.leftWhileLoading = false;
    this.rawPayload = null;
    this.ownerView = false;
    this.generatedAtMs = null;
    this.receivedAtMs = null;
    this.clockFloorMs = null;
    this.clearDeadlineTimer();
    this.loginGeneration = live.generation;
    if (live.userId) this.authUserId = live.userId;
    else if (generationChanged) this.authUserId = null;
    if (!this.canLoadRoute()) {
      this.pendingContextReload = false;
      this.setData({
        state: "picker",
        card: null,
        errorKind: "",
        errorMessage: "",
      });
      this.syncShareMenu();
      return Promise.resolve();
    }
    this.setData({
      state: "loading",
      card: null,
      errorKind: "",
      errorMessage: "",
    });
    this.syncShareMenu();
    return this.reloadRoute();
  },

  /** 路由完整性：picker 或联赛/赛季/规范化轮次任一缺失都不得发起卡片请求。 */
  canLoadRoute() {
    return this.data.state !== "picker"
      && Boolean(this.data.selectedLeagueId)
      && Boolean(this.data.selectedSeasonId)
      && Boolean(this.data.selectedRoundId);
  },

  reloadRoute() {
    if (this.unloaded) return Promise.resolve();
    if (!this.canLoadRoute()) {
      this.pendingContextReload = false;
      this.setData({
        state: "picker",
        card: null,
        errorKind: "",
        errorMessage: "",
      });
      this.syncShareMenu();
      return Promise.resolve();
    }
    if (!this.visible) {
      this.pendingContextReload = true;
      return Promise.resolve();
    }
    this.pendingContextReload = false;
    return this.loadCard();
  },

  /** 请求发起的上下文：序号 + 登录代次 + 账号 + 当前路由与卡片键。 */
  captureRequestContext(serial) {
    return {
      serial,
      loginGeneration: this.loginGeneration,
      authUserId: this.authUserId,
      mode: this.data.mode,
      sharerId: this.data.sharerId,
      shareToken: this.data.shareToken,
      leagueId: this.data.selectedLeagueId,
      seasonId: this.data.selectedSeasonId,
      roundId: this.data.selectedRoundId,
    };
  },

  /**
   * R05 只读归属检查：页面存活、同一请求上下文对象、序号、卡片键全部一致才拥有本次回调。
   * 此阶段绝不改锁、队列、缓存、菜单、定时器或 setData。
   */
  ownsRequest(context) {
    if (!context || this.unloaded) return false;
    if (context !== this.requestContext) return false;
    if (context.serial !== this.requestSerial) return false;
    if (context.mode !== this.data.mode) return false;
    if (context.sharerId !== this.data.sharerId) return false;
    if (context.shareToken !== this.data.shareToken) return false;
    if (context.leagueId !== this.data.selectedLeagueId) return false;
    if (context.seasonId !== this.data.selectedSeasonId) return false;
    if (context.roundId !== this.data.selectedRoundId) return false;
    return true;
  },

  /** 仅归属通过后比较请求、页面、实时三者的代次与已知非空身份。 */
  isIdentityConflict(context, live) {
    if (live.generation !== this.loginGeneration) return true;
    if (live.generation !== context.loginGeneration) return true;
    const identities = [context.authUserId, this.authUserId, live.userId]
      .filter((value) => Boolean(value));
    for (let index = 1; index < identities.length; index += 1) {
      if (identities[index] !== identities[0]) return true;
    }
    return false;
  },

  /** 回调入口守卫：先只读判归属，再判身份，最后补齐当前已确认身份并重算视角。 */
  guardContext(context) {
    if (!this.ownsRequest(context)) return false;
    const live = this.resolveLiveIdentity();
    if (this.isIdentityConflict(context, live)) {
      this.invalidateForIdentityChange(live);
      return false;
    }
    const id = live.userId || this.authUserId || context.authUserId;
    if (id && (!this.authUserId || !context.authUserId)) {
      if (!this.bindIdentity(id)) return false;
    }
    this.syncOwnerView();
    return true;
  },

  /** 点击/转发前核对身份，失效时按当前上下文重载并拦截旧操作。 */
  ensureIdentityFresh() {
    if (this.syncAuthContext()) return false;
    this.syncOwnerView();
    return true;
  },

  requestCard() {
    const params = {
      leagueId: this.data.selectedLeagueId,
      seasonId: this.data.selectedSeasonId,
      roundId: this.data.selectedRoundId,
    };
    if (this.data.mode === "receiver") {
      if (this.data.shareToken) {
        params.shareToken = this.data.shareToken;
      }
      return getShareCardForUser(this.data.sharerId, params);
    }
    return getMyShareCard(params);
  },

  onUnload() {
    this.unloaded = true;
    this.visible = false;
    this.refreshPending = false;
    this.pendingContextReload = false;
    this.requestContext = null;
    this.cardInFlight = false;
    this.requestSerial += 1;
    this.clearDeadlineTimer();
  },

  /** 估算的服务端当前时间：generated_at + 本地接收后经过的时间，时钟跳变时回退且不倒退。 */
  effectiveNow(nowMs) {
    const receivedNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    let now;
    if (Number.isFinite(this.generatedAtMs) && this.receivedAtMs !== null) {
      now = this.generatedAtMs + (receivedNow - this.receivedAtMs);
    } else {
      now = receivedNow;
    }
    if (this.clockFloorMs !== null && now < this.clockFloorMs) {
      now = this.clockFloorMs;
    }
    this.clockFloorMs = now;
    return now;
  },

  resolveOwnerView(payload) {
    const payloadUserId = payload.user_id ? String(payload.user_id) : "";
    const session = readAuthSession();
    // 只比较本代次有效身份；会话仅用于判断是否有效，不能覆盖已确认账号。
    const effectiveUserId = this.resolveEffectiveUserId();
    const isOwner =
      this.data.mode === "preview" ||
      Boolean(effectiveUserId && payloadUserId === effectiveUserId);
    return { isOwner, payloadUserId, currentUserId: effectiveUserId, session };
  },

  /**
   * 用完整原始响应重建展示层，保留已补齐的喜爱球队资料。
   * 同一张卡刷新时只采一次接收时间 t：先按旧响应算出 t 时刻的服务端时间，
   * 再把新估算起点设为 max(旧估算值, 有效 generated_at 或 t)，避免迟到的
   * 服务端时间把倒计时拨回去。
   */
  applyPayload(payload, isOwner, receivedAtMs) {
    const previousCard = this.data.card;
    const t = receivedAtMs === undefined ? Date.now() : receivedAtMs;
    const hadPreviousPayload = this.rawPayload !== null && this.receivedAtMs !== null;
    const previousNow = hadPreviousPayload ? this.effectiveNow(t) : null;
    const parsedGeneratedAt = Date.parse((payload && payload.generated_at) || "");
    const generatedAtMs = Number.isFinite(parsedGeneratedAt) ? parsedGeneratedAt : null;
    // 新估算起点：刷新时不得早于旧估算值，否则迟到的服务端时间会把倒计时拨回去。
    const origin = previousNow === null
      ? generatedAtMs
      : Math.max(previousNow, generatedAtMs !== null ? generatedAtMs : t);
    this.rawPayload = payload;
    this.ownerView = isOwner;
    this.generatedAtMs = origin;
    this.receivedAtMs = t;
    this.clockFloorMs = origin;
    const card = presentCard(payload, { isOwner, nowMs: this.effectiveNow() });
    if (
      previousCard &&
      previousCard.favoriteTeamId &&
      previousCard.favoriteTeamId === card.favoriteTeamId
    ) {
      card.favoriteTeamText = previousCard.favoriteTeamText || card.favoriteTeamText;
      card.favoriteTeamLogo = previousCard.favoriteTeamLogo || card.favoriteTeamLogo;
      card.favoriteTeamIsPlaceholder = previousCard.favoriteTeamIsPlaceholder;
    }
    this.setData({
      state: "card",
      card,
      errorKind: "",
      errorMessage: "",
    });
    this.syncShareMenu();
    this.scheduleDeadlineCheck();
  },

  /** 同一份原始响应重新渲染：只更新截止状态/按钮/标题，不发起请求。 */
  rerenderCard() {
    if (this.unloaded || this.data.state !== "card" || !this.rawPayload) return;
    const card = presentCard(this.rawPayload, {
      isOwner: Boolean(this.ownerView),
      nowMs: this.effectiveNow(),
    });
    const previousCard = this.data.card;
    if (
      previousCard &&
      previousCard.favoriteTeamId &&
      previousCard.favoriteTeamId === card.favoriteTeamId
    ) {
      card.favoriteTeamText = previousCard.favoriteTeamText || card.favoriteTeamText;
      card.favoriteTeamLogo = previousCard.favoriteTeamLogo || card.favoriteTeamLogo;
      card.favoriteTeamIsPlaceholder = previousCard.favoriteTeamIsPlaceholder;
    }
    this.setData({ card });
    this.syncShareMenu();
    this.scheduleDeadlineCheck();
  },

  clearDeadlineTimer() {
    if (this.deadlineTimer !== null && this.deadlineTimer !== undefined) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  },

  /**
   * 为最近一个未关闭场次的截止时间安排单个定时器；单次延时封顶 24h，
   * 避免超过 32 位 setTimeout 上限（约 24.8 天）后立即触发死循环。
   */
  scheduleDeadlineCheck() {
    this.clearDeadlineTimer();
    if (this.unloaded || !this.visible || this.data.state !== "card") return;
    const payload = this.rawPayload;
    if (!payload || !Array.isArray(payload.matches)) return;
    const now = this.effectiveNow();
    let next = null;
    for (const item of payload.matches) {
      if (!item || item.match_status !== "scheduled") continue;
      if (item.is_prediction_closed === true) continue;
      const deadline = readDeadlineMs(item.prediction_deadline_at);
      if (deadline === null || deadline <= now) continue;
      if (next === null || deadline < next) next = deadline;
    }
    if (next === null) return;
    const delay = Math.min(Math.max(0, next - now), MAX_DEADLINE_TIMER_MS);
    const timer = setTimeout(() => {
      // 只认当前句柄：被替换或已清理的旧定时器直接退出。
      if (this.deadlineTimer !== timer) return;
      this.deadlineTimer = null;
      if (this.unloaded || !this.visible || this.data.state !== "card") return;
      // 重绘前核对身份：换号/换代次时走统一失效流程，不展示旧卡。
      if (this.syncAuthContext()) return;
      this.syncOwnerView();
      this.rerenderCard();
    }, delay);
    if (timer && typeof timer.unref === "function") timer.unref();
    this.deadlineTimer = timer;
  },

  loadCard() {
    if (this.unloaded) return Promise.resolve();
    if (!this.canLoadRoute()) {
      // 无参或缺参：保持 picker，不调用任何卡片服务。
      this.pendingContextReload = false;
      this.setData({
        state: "picker",
        card: null,
        errorKind: "",
        errorMessage: "",
      });
      this.syncShareMenu();
      return Promise.resolve();
    }
    this.clearDeadlineTimer();
    this.refreshPending = false;
    this.leftWhileLoading = false;
    this.rawPayload = null;
    this.ownerView = false;
    this.generatedAtMs = null;
    this.receivedAtMs = null;
    this.clockFloorMs = null;
    const serial = ++this.requestSerial;
    const context = this.captureRequestContext(serial);
    this.requestContext = context;
    this.cardInFlight = true;
    this.setData({
      state: "loading",
      card: null,
      errorKind: "",
      errorMessage: "",
    });
    this.syncShareMenu();
    return this.requestCard().then((result) => {
      // 校验必须早于锁、缓存、菜单、定时器与 setData 的任何改动。
      if (!this.guardContext(context)) return undefined;
      this.cardInFlight = false;
      return this.applyCardResult(result, context);
    }).catch(() => {
      if (!this.guardContext(context)) return undefined;
      this.cardInFlight = false;
      this.setData({
        state: "error",
        errorKind: "network",
        errorMessage: "网络异常，请重试",
        card: null,
      });
      this.syncShareMenu();
      return undefined;
    });
  },

  /** 预览卡身份冲突：禁止写缓存或展示冲突预览，进入可手动重试的错误态。 */
  failCard(errorMessage) {
    this.clearDeadlineTimer();
    this.rawPayload = null;
    this.ownerView = false;
    this.refreshPending = false;
    this.leftWhileLoading = false;
    this.generatedAtMs = null;
    this.receivedAtMs = null;
    this.clockFloorMs = null;
    this.setData({
      state: "error",
      card: null,
      errorKind: "failed",
      errorMessage: errorMessage || "身份已变化，请重试",
    });
    this.syncShareMenu();
  },

  applyCardResult(result, context) {
    if (result && result.statusCode === 200) {
      const payload = result.data || {};
      const { isOwner, payloadUserId, currentUserId, session } = this.resolveOwnerView(payload);
      const knownUserId = this.authUserId || currentUserId || "";
      if (this.data.mode === "preview" && payloadUserId && knownUserId && payloadUserId !== knownUserId) {
        // 本人卡片返回了别的 user_id：身份已切换，禁止写缓存或展示。
        this.failCard("身份已变化，请重试");
        return undefined;
      }
      if (this.data.mode === "preview" && payloadUserId) {
        this.confirmSelfIdentity(payloadUserId);
      }
      this.applyPayload(payload, isOwner);
      const isHttpTransport = (config.transport || "http") === "http";
      if (
        this.data.mode === "receiver" &&
        !isOwner &&
        !currentUserId &&
        payloadUserId &&
        (!isHttpTransport || isAuthSessionActive(session, new Date()))
      ) {
        this.resolveOwnerIdentityFallback(payload, context);
      }
      const card = this.data.card;
      const hydration = this.hydrateFavoriteTeam(card, context);
      this.runPendingRefresh();
      return hydration;
    }
    const mapped = this.mapCardError(result);
    this.clearDeadlineTimer();
    this.rawPayload = null;
    this.refreshPending = false;
    this.setData({
      state: "error",
      card: null,
      errorKind: mapped.errorKind,
      errorMessage: mapped.errorMessage,
    });
    this.syncShareMenu();
    return undefined;
  },

  /** 同一张卡同时只发一个请求；多次返回合并为一次补刷。 */
  silentRefreshCard() {
    if (this.unloaded || this.data.state !== "card") return Promise.resolve();
    if (this.cardInFlight || !this.visible) {
      this.refreshPending = true;
      return Promise.resolve();
    }
    this.refreshPending = false;
    const serial = ++this.requestSerial;
    const context = this.captureRequestContext(serial);
    this.requestContext = context;
    this.cardInFlight = true;
    return this.requestCard()
      .then((result) => {
        if (!this.guardContext(context)) return undefined;
        return this.applyRefreshResult(result, context);
      })
      .catch(() => {
        // 真实 reject 也必须先判身份：换号/换代次时作废旧卡并按可见性决定重载。
        if (!this.guardContext(context)) return undefined;
        /* 同账号网络失败保留原卡及本地截止判断 */
        return undefined;
      })
      .then(() => {
        // 先只读判归属，再判身份；过期回调零副作用，当前回调身份失效立即清理。
        if (!this.guardContext(context)) return;
        this.cardInFlight = false;
        if (this.data.state !== "card") return undefined;
        if (!this.visible) {
          // 页面隐藏时保留刷新需求，下次显示与正常刷新合并。
          this.refreshPending = true;
          return;
        }
        if (this.refreshPending) {
          this.refreshPending = false;
          if (this.data.state === "card") return this.silentRefreshCard();
        }
        this.scheduleDeadlineCheck();
        return undefined;
      });
  },

  /** 首次加载完成时消费“加载期间离开又返回”留下的补刷需求。 */
  runPendingRefresh() {
    if (!this.visible || this.data.state !== "card") return;
    const pending = this.refreshPending;
    this.refreshPending = false;
    if (pending && !this.cardInFlight) {
      this.silentRefreshCard();
    }
  },

  applyRefreshResult(result, context) {
    if (!this.guardContext(context)) return;
    const statusCode = result && result.statusCode;
    if (statusCode === 200) {
      const payload = result.data || {};
      const { isOwner, payloadUserId, currentUserId, session } = this.resolveOwnerView(payload);
      const knownUserId = this.authUserId || currentUserId || "";
      if (this.data.mode === "preview" && payloadUserId && knownUserId && payloadUserId !== knownUserId) {
        this.failCard("身份已变化，请重试");
        return;
      }
      if (this.data.mode === "preview" && payloadUserId) {
        this.confirmSelfIdentity(payloadUserId);
      }
      this.applyPayload(payload, isOwner);
      const isHttpTransport = (config.transport || "http") === "http";
      if (
        this.data.mode === "receiver" &&
        !isOwner &&
        !currentUserId &&
        payloadUserId &&
        (!isHttpTransport || isAuthSessionActive(session, new Date()))
      ) {
        this.resolveOwnerIdentityFallback(payload, context);
      }
      this.hydrateFavoriteTeam(this.data.card, context);
      return;
    }
    // 网络错误、5xx、限流：保留原卡与本地截止判断，等待下次显示或用户手动刷新。
    if (
      statusCode === undefined ||
      statusCode === null ||
      statusCode === "" ||
      statusCode === 0 ||
      Number(statusCode) >= 500
    ) {
      return;
    }
    if (Number(statusCode) === 429 || (result && result.code === "RATE_LIMITED")) {
      // 已展示的卡片不因限流清空；取消当前排队的立即补刷，避免连续重发。
      this.refreshPending = false;
      return;
    }
    const mapped = this.mapCardError(result);
    this.clearDeadlineTimer();
    this.rawPayload = null;
    this.refreshPending = false;
    this.setData({
      state: "error",
      card: null,
      errorKind: mapped.errorKind,
      errorMessage: mapped.errorMessage,
    });
    this.syncShareMenu();
  },

  async resolveOwnerIdentityFallback(payload, context) {
    if (!profileService || typeof profileService.getMyProfile !== "function") return;
    try {
      // 分享卡链路一律禁写，由页面守卫通过后自行确认身份。
      const profileResult = await profileService.getMyProfile({ recordSelfIdentity: false });
      if (!this.guardContext(context)) return;
      if (!profileResult || profileResult.statusCode !== 200 || !profileResult.data) return;
      const myUserId = profileResult.data.user_id ? String(profileResult.data.user_id) : "";
      if (!myUserId) return;
      const payloadUserId = payload && payload.user_id ? String(payload.user_id) : "";
      const storedUserId = this.resolveCurrentUserId();
      if (this.data.mode === "preview") {
        // 本人卡片与本机身份不一致：禁止写缓存或展示冲突预览，允许手动重试。
        if (myUserId !== payloadUserId) {
          this.failCard("身份已变化，请重试");
          return;
        }
        if (!this.confirmSelfIdentity(myUserId)) {
          this.failCard("身份已变化，请重试");
          return;
        }
        this.ownerView = true;
        this.rerenderCard();
        return;
      }
      // 资料确认的本人身份与实时账号冲突：说明本机账号已切换，走 4.1 换号流程。
      if (storedUserId && storedUserId !== myUserId) {
        if (!this.syncAuthContext()) this.syncOwnerView();
        return;
      }
      // 资料与已确认账号冲突：丢弃这份资料，按已确认 ID 重算当前卡，不循环重载。
      if (this.authUserId && this.authUserId !== myUserId) {
        this.syncOwnerView();
        return;
      }
      if (!this.confirmSelfIdentity(myUserId)) return;
      if (this.data.state !== "card") return;
      const currentRawUserId = this.rawPayload && this.rawPayload.user_id
        ? String(this.rawPayload.user_id)
        : "";
      if (currentRawUserId !== payloadUserId) return;
      // 身份只改变视角：始终用最新原始响应重算，保留已补齐的喜爱球队资料。
      this.ownerView = Boolean(payloadUserId && payloadUserId === this.resolveEffectiveUserId());
      this.rerenderCard();
    } catch (_error) {
      // 资料请求真实 reject：先走身份守卫，已恢复的缓存身份立即重算视角。
      this.guardContext(context);
    }
  },

  async hydrateFavoriteTeam(card, context) {
    const favoriteTeamId = card && card.favoriteTeamId;
    if (!favoriteTeamId || (card && card.isDeleted)) return;
    const syncState = resolveFavoriteTeamSync(favoriteTeamId, {
      findTeam,
      presentTeam,
      placeholder: PLACEHOLDER,
    });
    if (!syncState.needsRemoteLookup) return;
    try {
      const resolved = await resolveFavoriteTeamRemote(favoriteTeamId, {
        presentTeam,
        placeholder: PLACEHOLDER,
      });
      // 身份守卫必须早于空值判断：换号后的 null 也不得继续动旧卡。
      if (!this.guardContext(context)) return;
      if (!resolved) return;
      const currentCard = this.data.card;
      if (
        this.data.state !== "card" ||
        !currentCard ||
        currentCard.isDeleted ||
        currentCard.favoriteTeamId !== favoriteTeamId
      ) {
        return;
      }
      const nextText = resolved.favoriteTeamText || currentCard.favoriteTeamText || "已选择球队";
      const nextLogo = !isPlaceholderLogo(resolved.favoriteTeamLogo, PLACEHOLDER)
        ? resolved.favoriteTeamLogo
        : (currentCard.favoriteTeamLogo || PLACEHOLDER);
      if (nextText === currentCard.favoriteTeamText && nextLogo === currentCard.favoriteTeamLogo) {
        return;
      }
      this.setData({
        card: {
          ...currentCard,
          favoriteTeamText: nextText,
          favoriteTeamLogo: nextLogo,
        },
      });
    } catch (_error) {
      // 补全失败也要先判身份：换号时只负责清理与重载，不改锁/队列。
      this.guardContext(context);
    }
  },

  syncShareMenu() {
    if (this.data.state === "card" && isShareableCard(this.data.card)) {
      wx.showShareMenu(SHARE_MENU_OPTIONS);
      return;
    }
    wx.hideShareMenu(SHARE_MENU_OPTIONS);
  },

  mapCardError(result) {
    const statusCode = result && result.statusCode;
    const code = result && result.code;
    if (
      statusCode === undefined ||
      statusCode === null ||
      statusCode === "" ||
      statusCode === 0 ||
      code === "NETWORK_ERROR"
    ) {
      return { errorKind: "network", errorMessage: "网络异常，请重试" };
    }
    const message = result && result.message ? String(result.message) : "";
    if (statusCode === 429 || code === "RATE_LIMITED") {
      return { errorKind: "rateLimited", errorMessage: message || "请求过于频繁，请稍后再试" };
    }
    if (statusCode === 404 && (code === "ROUND" || code === "ROUND_NOT_FOUND" || /轮次/.test(message))) {
      return { errorKind: "roundNotFound", errorMessage: "这个轮次还没有接入，换个轮次看看" };
    }
    if (statusCode === 404 && code === "USER_NOT_FOUND") {
      return { errorKind: "userUnavailable", errorMessage: "该用户暂不可用" };
    }
    if (statusCode === 409 && code === "USER_DELETED") {
      return { errorKind: "userUnavailable", errorMessage: "该用户暂不可用" };
    }
    if (statusCode === 422) {
      return { errorKind: "badParams", errorMessage: "筛选条件不正确，请重新选择" };
    }
    if (statusCode === 401) {
      return {
        errorKind: "unauthorized",
        errorMessage: this.data.mode === "preview"
          ? "登录后才能查看自己的成绩单"
          : "登录后才能查看成绩单",
      };
    }
    return { errorKind: "failed", errorMessage: message || "成绩单读取失败" };
  },

  onShareAppMessage() {
    this.ensureIdentityFresh();
    const card = this.data.card;
    // 右上角原生转发不看页面内按钮显隐，卡片未就绪时仍会进这个回调。
    // 不能带上空的 user_id 等参数，否则接收者会按本人预览打开。
    // tabBar 首页只能分享 /pages/matches/matches，不能写别的首页路径。
    if (this.data.state !== "card" || !isShareableCard(card)) {
      return {
        title: "预测分享卡",
        path: MATCHES_TAB_PATH,
      };
    }
    return {
      title: buildShareTitle(card),
      path: `/pages/share-card/share-card?${buildShareQuery(card)}`,
    };
  },

  onShareTimeline() {
    this.ensureIdentityFresh();
    const card = this.data.card;
    if (this.data.state !== "card" || !isShareableCard(card)) {
      return {
        title: "预测分享卡",
        query: "",
      };
    }
    return {
      title: buildShareTitle(card),
      query: buildShareQuery(card),
    };
  },

  navigateToMatch(matchId, prefillHome, prefillAway) {
    if (!matchId) return;
    let url = `/pages/match-detail/match-detail?match_id=${encodeURIComponent(matchId)}`;
    const hasHome = prefillHome !== null && prefillHome !== undefined && prefillHome !== "";
    const hasAway = prefillAway !== null && prefillAway !== undefined && prefillAway !== "";
    if (hasHome && hasAway) {
      url += `&prefill_home=${encodeURIComponent(String(prefillHome))}&prefill_away=${encodeURIComponent(String(prefillAway))}`;
    }
    wx.navigateTo({ url });
  },

  findCardMatch(matchId) {
    const card = this.data.card;
    if (!card || !Array.isArray(card.matches) || !matchId) return null;
    return card.matches.find((item) => item && item.matchId === matchId) || null;
  },

  /** 点击时按当前页面最新状态实时核对截止时间，已截止只允许查看详情。 */
  isFollowOpenNow(item) {
    if (!item || !item.matchId) return false;
    // 按钮显隐与整卡点击共用同一判定：本人视角 canFollow 恒为 false，不得带预填比分。
    if (item.canFollow !== true) return false;
    if (item.matchStatus !== "scheduled" || item.isPredictionClosed) return false;
    if (Number.isFinite(item.deadlineAtMs)) {
      return this.effectiveNow() < item.deadlineAtMs;
    }
    return true;
  },

  onFollowTap(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    if (!this.ensureIdentityFresh()) return;
    const item = this.findCardMatch(dataset.matchId);
    if (!this.isFollowOpenNow(item)) {
      this.navigateToMatch(dataset.matchId);
      return;
    }
    this.navigateToMatch(dataset.matchId, item.predHomeScore, item.predAwayScore);
  },

  onMatchTap(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    if (!this.ensureIdentityFresh()) return;
    const item = this.findCardMatch(dataset.matchId);
    if (this.isFollowOpenNow(item)) {
      this.navigateToMatch(dataset.matchId, item.predHomeScore, item.predAwayScore);
      return;
    }
    this.navigateToMatch(dataset.matchId);
  },

  onBackToPredictions() {
    const pages = typeof getCurrentPages === "function" ? getCurrentPages() : [];
    const previous = pages.length >= 2 ? pages[pages.length - 2] : null;
    if (previous && previous.route === MY_PREDICTIONS_ROUTE) {
      wx.navigateBack({ delta: 1 });
      return;
    }
    wx.redirectTo({
      url: MY_PREDICTIONS_PATH,
      fail() {
        wx.navigateBack();
      },
    });
  },

  onLoginTap() {
    this.loginReturnContext = {
      mode: this.data.mode,
      sharerId: this.data.sharerId,
      shareToken: this.data.shareToken,
      leagueId: this.data.selectedLeagueId,
      seasonId: this.data.selectedSeasonId,
      roundId: this.data.selectedRoundId,
    };
    this.pendingLoginRetry = this.data.errorKind === "unauthorized";
    wx.navigateTo({ url: "/pages/session/session?return_to=share-card" });
  },

  onRetry() {
    // 手动重试前同样先同步身份：触发失效重载时结束本次手势。
    if (this.syncAuthContext()) return Promise.resolve();
    return this.loadCard();
  },
});
