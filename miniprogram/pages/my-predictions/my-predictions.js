const { listMyPredictions } = require("../../services/predictions.js");
const { listLeagueSeasons } = require("../../services/league-seasons.js");
const authService = require("../../services/auth.js");
const COPY = require("../../utils/rankings-copy.js");
const { getLeagueLogo } = require("../../utils/logo-registry.js");
const { findTeam } = require("../../utils/team-registry.js");
const { presentTeam } = require("../../utils/team-presentation.js");
const { groupPredictionsByWeek } = require("../../utils/prediction-history.js");
const { formatRound, formatKickoff, formatLeagueName } = require("../../utils/match-presentation.js");
const { readAuthUserId } = require("../../utils/auth-storage.js");
const {
  readPredictionsDirty,
  isPredictionsDirtyUnchanged,
  clearPredictionsDirty,
  discardPredictionsDirty,
} = require("../../utils/predictions-dirty.js");

const MAX_EMPTY_SCAN_PAGES = 5;
const MATCH_STATUS = {
  scheduled: "未开赛",
  live: "进行中",
  finished: "已完场",
  postponed: "延期",
  cancelled: "取消",
  abandoned: "腰斩",
};

/** 鉴权终态：身份缺失、账号已删除、用户不存在。其他 404/409 不算终态。 */
function isTerminalAuthResult(result) {
  const status = result && result.statusCode;
  const code = result && result.code;
  return status === 401
    || (status === 409 && code === "USER_DELETED")
    || (status === 404 && code === "USER_NOT_FOUND");
}

function terminalStateFor(result) {
  const status = result && result.statusCode;
  const code = result && result.code;
  if (status === 401) return { state: "unauthorized", message: "身份缺失" };
  if (status === 409 && code === "USER_DELETED") {
    return { state: "userDeleted", message: (result && result.message) || "当前账号不可用" };
  }
  return { state: "userNotFound", message: (result && result.message) || "用户不存在" };
}

function currentLoginGeneration() {
  if (!authService || typeof authService.getLoginGeneration !== "function") return 0;
  const value = authService.getLoginGeneration();
  return Number.isFinite(value) ? value : 0;
}

function formatScore(home, away) {
  return home === null || home === undefined || away === null || away === undefined
    ? "待结算"
    : `${home} : ${away}`;
}

function historyTeam(teamId) {
  const found = findTeam(teamId);
  return { team_id: teamId, name: found ? found.source_name : undefined };
}

function resolveHistoryTeam(teamObj, teamId) {
  return teamObj && teamObj.team_id ? teamObj : historyTeam(teamId);
}

const SHARE_LEAGUE_PLACEHOLDER = "选择联赛";
const SHARE_SEASON_PLACEHOLDER = "选择赛季";
const SHARE_ROUND_PLACEHOLDER = "选择轮次";

function normalizeRoundId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return String(Number(text)).padStart(2, "0");
  return text;
}

function sortedRounds(roundIds) {
  if (!Array.isArray(roundIds)) return [];
  const seen = new Set();
  const deduped = [];
  for (const roundId of roundIds) {
    const normalized = normalizeRoundId(roundId);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    deduped.push(normalized);
  }
  return deduped.sort((left, right) => {
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber - rightNumber;
    return String(left).localeCompare(String(right));
  });
}

function buildShareRoundChoices(items, seasonsByLeague) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set();
  const choices = [];
  for (const item of items) {
    const leagueId = item && item.league_id ? String(item.league_id).trim() : "";
    const seasonId = item && item.season_id ? String(item.season_id).trim() : "";
    const roundId = normalizeRoundId(item && item.round_id);
    if (!leagueId || !seasonId || !roundId) continue;
    const key = `${leagueId}|${seasonId}|${roundId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const leagueName = formatLeagueName(leagueId, item && item.competition_name, leagueId);
    const seasons = (seasonsByLeague && seasonsByLeague[leagueId]) || [];
    const matchedSeason = seasons.find((season) => season && season.id === seasonId);
    const rawSeasonLabel = (matchedSeason && matchedSeason.label) || seasonId.replace(/_/g, "—");
    const seasonLabel = String(rawSeasonLabel).replace(/(\d{4})\/(\d{4})/, "$1—$2");
    const roundText = formatRound(roundId, leagueId, item && item.stage, item && item.round_name) || roundId;
    choices.push({
      key,
      leagueId,
      seasonId,
      roundId,
      label: `${leagueName} · ${seasonLabel} · ${roundText}`,
    });
  }
  return choices;
}

function presentItem(item) {
  const leagueId = item.league_id;
  const homePresented = presentTeam(resolveHistoryTeam(item.home_team, item.home_team_id), leagueId);
  const awayPresented = presentTeam(resolveHistoryTeam(item.away_team, item.away_team_id), leagueId);
  const leagueName = formatLeagueName(leagueId, item.competition_name, "比赛");
  const roundText = formatRound(item.round_id, item.league_id, item.stage, item.round_name);
  const cancelled = item.match_status === "cancelled" || item.settlement_status === "voided";
  const points = cancelled ? "不计分" : item.match_score === null ? "待结算" : `+${item.match_score} 分`;
  const resultClass = cancelled || item.match_score === null
    ? "pending"
    : item.exact_hit === true
      ? "exact"
      : item.wdl_hit === true
        ? "hit"
        : "miss";
  const resultText = cancelled
    ? (item.match_status === "abandoned" ? "比赛腰斩 · 不计分" : "比赛取消 · 不计分")
    : item.exact_hit === true
      ? "精确命中"
      : item.wdl_hit === true
        ? "赛果命中"
        : item.match_score === null
          ? (item.match_status === "postponed" ? "比赛延期" : item.match_status === "abandoned" ? "比赛腰斩" : "等待比赛结算")
          : "未命中";
  return {
    ...item,
    homeNameZh: homePresented.nameZh,
    awayNameZh: awayPresented.nameZh,
    homeLogo: homePresented.logo,
    awayLogo: awayPresented.logo,
    leagueLogo: getLeagueLogo(leagueId),
    leagueName,
    roundText,
    leagueRoundText: roundText ? `${leagueName} · ${roundText}` : leagueName,
    kickoffText: formatKickoff(item.kickoff_at),
    predictionText: `${item.pred_home_score} : ${item.pred_away_score}`,
    actualText: cancelled ? "—" : formatScore(item.regular_home_score, item.regular_away_score),
    pointsText: points,
    resultClass,
    resultText,
    statusText: MATCH_STATUS[item.match_status] || item.match_status,
  };
}

Page({
  data: {
    state: "loading",
    items: [],
    weeks: [],
    errorMessage: "",
    hasMore: false,
    nextCursor: null,
    loadingMore: false,
    emptyText: COPY.predictionsEmpty,
    goPredictText: COPY.goPredict,
    endText: COPY.predictionsEnd,
    leagues: [],
    seasonsByLeague: {},
    roundsBySeason: {},
    leagueOptions: ["全部联赛"],
    seasonOptions: ["全部赛季"],
    leagueIndex: 0,
    seasonIndex: 0,
    selectedLeagueId: null,
    selectedSeasonId: null,
    filterReady: false,
    filterError: "",
    showShareSheet: false,
    shareLeagueOptions: [SHARE_LEAGUE_PLACEHOLDER],
    shareSeasonOptions: [SHARE_SEASON_PLACEHOLDER],
    shareRoundOptions: [SHARE_ROUND_PLACEHOLDER],
    shareLeagueIndex: 0,
    shareSeasonIndex: 0,
    shareRoundIndex: 0,
    shareLeagueId: null,
    shareSeasonId: null,
    shareRoundId: null,
    shareRoundChoices: [],
  },

  requestSerial: 0,
  filterRequestSerial: 0,
  listVersion: 0,
  replaceInFlight: false,
  visible: false,
  unloaded: false,
  retryBudget: 0,
  pendingAccountReload: false,
  loginGeneration: 0,
  hasShown: false,
  listOwnerId: null,

  onLoad() {
    this.unloaded = false;
    const identity = this.readIdentitySnapshot();
    this.loginGeneration = identity.generation;
    this.hasShown = false;
    this.visible = true;
    this.retryBudget = 1;
    this.listOwnerId = identity.account || null;
    this.pendingAccountReload = false;
    this.loadFilters();
    return this.loadFirstPage();
  },

  onShow() {
    if (this.unloaded) return undefined;
    this.visible = true;
    this.retryBudget = 1;
    const identity = this.readIdentitySnapshot();
    const generationChanged = identity.generation !== this.loginGeneration;
    const accountChanged = Boolean(
      identity.account && this.listOwnerId && identity.account !== this.listOwnerId,
    );
    const unauthorized = this.data.state === "unauthorized";
    // 归属未知但已有旧列表/空结果/游标/在途请求时，首次确认账号也要重载。
    const firstConfirmed = Boolean(
      identity.account && !this.listOwnerId && this.hasUnconfirmedListState(),
    );
    if (this.pendingAccountReload || generationChanged || accountChanged || unauthorized || firstConfirmed) {
      // pending、换代次、换号、首次确认、unauthorized 合并为一次重载。
      this.pendingAccountReload = false;
      this.hasShown = true;
      return this.reloadForIdentity(identity);
    }
    const wasShown = this.hasShown;
    this.hasShown = true;
    if (!this.listOwnerId && identity.account) this.listOwnerId = identity.account;
    // 首次 onShow 紧随 onLoad，第一页请求已经覆盖刷新需求，不再重复触发。
    if (!wasShown) return undefined;
    const dirty = readPredictionsDirty(identity.account);
    if (dirty.pending) {
      return this.silentRefreshFirstPage(dirty);
    }
    return undefined;
  },

  onHide() {
    this.visible = false;
  },

  onUnload() {
    this.unloaded = true;
    this.visible = false;
    this.requestSerial += 1;
    this.listVersion += 1;
    this.filterRequestSerial += 1;
    this.replaceInFlight = false;
    this.pendingAccountReload = false;
  },

  readIdentitySnapshot() {
    return {
      generation: currentLoginGeneration(),
      account: readAuthUserId(),
    };
  },

  /** 当前展示/在途的列表是否仍处于归属未知状态。 */
  hasUnconfirmedListState() {
    return this.data.items.length > 0
      || this.data.nextCursor !== null
      || this.data.hasMore === true
      || this.replaceInFlight === true
      || this.data.state === "empty";
  },

  /**
   * 3.1 归属状态表：代次变化优先于账号比较。
   * 返回 true 表示已按最新身份发起重载，调用方原操作应当结束。
   */
  syncListIdentity() {
    if (this.unloaded) return false;
    const identity = this.readIdentitySnapshot();
    const generationChanged = identity.generation !== this.loginGeneration;
    const accountChanged = Boolean(
      identity.account && this.listOwnerId && identity.account !== this.listOwnerId,
    );
    if (generationChanged || accountChanged) {
      this.reloadForIdentity(identity);
      return true;
    }
    if (!this.listOwnerId && identity.account) {
      this.listOwnerId = identity.account;
      // 首次确认非空账号且已有未知归属的数据或请求：作废后重取无游标首屏。
      if (this.hasUnconfirmedListState()) {
        this.reloadForIdentity(identity);
        return true;
      }
    }
    return false;
  },

  /**
   * 唯一的账号重载入口：清空旧列表、游标、分享候选和锁，更新代次与归属。
   * 隐藏时只记待重载、零网络请求；可见时只为最新身份发一次无游标首屏。
   */
  reloadForIdentity({ generation, account }) {
    if (this.unloaded) return Promise.resolve();
    this.loginGeneration = generation;
    this.listOwnerId = account || null;
    this.requestSerial += 1;
    this.listVersion += 1;
    this.replaceInFlight = false;
    this.pendingAccountReload = false;
    this.setData({
      state: "loading",
      items: [],
      weeks: [],
      errorMessage: "",
      hasMore: false,
      nextCursor: null,
      loadingMore: false,
      showShareSheet: false,
      shareRoundChoices: [],
    });
    this.resetFilters();
    if (!this.visible) {
      this.pendingAccountReload = true;
      return Promise.resolve();
    }
    return this.loadFirstPage();
  },

  resetFilters() {
    this.setData({
      leagueIndex: 0,
      seasonIndex: 0,
      selectedLeagueId: null,
      selectedSeasonId: null,
      seasonOptions: ["全部赛季"],
      showShareSheet: false,
      shareLeagueIndex: 0,
      shareSeasonIndex: 0,
      shareRoundIndex: 0,
      shareLeagueId: null,
      shareSeasonId: null,
      shareRoundId: null,
      shareRoundChoices: [],
    });
  },

  loadFilters() {
    if (this.unloaded) return Promise.resolve();
    const serial = (this.filterRequestSerial || 0) + 1;
    this.filterRequestSerial = serial;
    return listLeagueSeasons().then((result) => {
      if (this.unloaded || serial !== this.filterRequestSerial) return;
      if (result.statusCode !== 200) {
        this.setData({ filterError: "筛选选项加载失败" });
        return;
      }
      const items = result.data && Array.isArray(result.data.items) ? result.data.items : [];
      const leagues = [];
      const seasonsByLeague = {};
      const roundsBySeason = {};
      const seen = new Set();
      for (const item of items) {
        const leagueId = item.league_id;
        if (!seen.has(leagueId)) {
          seen.add(leagueId);
          leagues.push({
            id: leagueId,
            name: formatLeagueName(leagueId, item && item.competition_name, leagueId),
          });
        }
        if (!seasonsByLeague[leagueId]) seasonsByLeague[leagueId] = [];
        seasonsByLeague[leagueId].push({
          id: item.season_id,
          label: item.season_label,
        });
        roundsBySeason[leagueId + "|" + item.season_id] = sortedRounds(item.round_ids);
      }
      const shareState = this.buildSharePickerState(
        leagues,
        seasonsByLeague,
        roundsBySeason,
        this.data.shareLeagueId,
        this.data.shareSeasonId,
      );
      this.setData({
        leagues,
        seasonsByLeague,
        roundsBySeason,
        leagueOptions: ["全部联赛", ...leagues.map((league) => league.name)],
        seasonOptions: ["全部赛季"],
        filterReady: true,
        filterError: "",
        shareRoundChoices: buildShareRoundChoices(this.data.items, seasonsByLeague),
        ...shareState,
      });
    }).catch(() => {
      if (this.unloaded || serial !== this.filterRequestSerial) return;
      this.setData({ filterError: "筛选选项加载失败" });
    });
  },

  buildSharePickerState(leagues, seasonsByLeague, roundsBySeason, leagueId, seasonId) {
    let shareLeagueIndex = 0;
    let shareSeasonIndex = 0;
    let shareLeagueId = null;
    let shareSeasonId = null;
    let shareSeasonOptions = [SHARE_SEASON_PLACEHOLDER];
    let shareRoundOptions = [SHARE_ROUND_PLACEHOLDER];
    if (leagueId) {
      const leagueOffset = leagues.findIndex((league) => league.id === leagueId);
      if (leagueOffset >= 0) {
        shareLeagueIndex = leagueOffset + 1;
        shareLeagueId = leagueId;
        const seasons = seasonsByLeague[leagueId] || [];
        shareSeasonOptions = [SHARE_SEASON_PLACEHOLDER, ...seasons.map((season) => season.label)];
        if (seasonId) {
          const seasonOffset = seasons.findIndex((season) => season.id === seasonId);
          if (seasonOffset >= 0) {
            shareSeasonIndex = seasonOffset + 1;
            shareSeasonId = seasonId;
            const rounds = roundsBySeason[leagueId + "|" + seasonId] || [];
            shareRoundOptions = [SHARE_ROUND_PLACEHOLDER, ...rounds.map((round) => formatRound(round, leagueId))];
          }
        }
      }
    }
    return {
      shareLeagueOptions: [SHARE_LEAGUE_PLACEHOLDER, ...leagues.map((league) => league.name)],
      shareSeasonOptions,
      shareRoundOptions,
      shareLeagueIndex,
      shareSeasonIndex,
      shareRoundIndex: 0,
      shareLeagueId,
      shareSeasonId,
      shareRoundId: null,
    };
  },

  loadFirstPage() {
    if (this.unloaded) return Promise.resolve();
    const identity = this.readIdentitySnapshot();
    const serial = ++this.requestSerial;
    this.setData({
      state: "loading",
      items: [],
      weeks: [],
      errorMessage: "",
      hasMore: false,
      nextCursor: null,
      loadingMore: false,
    });
    return this.refreshListPages({
      serial,
      dirty: readPredictionsDirty(identity.account),
      silent: false,
      identityAtStart: {
        generation: identity.generation,
        account: identity.account,
        owner: this.listOwnerId,
        pageGeneration: this.loginGeneration,
      },
    });
  },

  silentRefreshFirstPage(dirty) {
    if (this.unloaded) return Promise.resolve();
    if (this.syncListIdentity()) return Promise.resolve();
    const identity = this.readIdentitySnapshot();
    const serial = ++this.requestSerial;
    return this.refreshListPages({
      serial,
      dirty: dirty || readPredictionsDirty(identity.account),
      silent: true,
      identityAtStart: {
        generation: identity.generation,
        account: identity.account,
        owner: this.listOwnerId,
        pageGeneration: this.loginGeneration,
      },
    });
  },

  /**
   * 请求归属校验（3.1）：代次变化优先，其次账号冲突，最后处理首次确认未知归属。
   * 触发重载时立即作废当前请求并返回 false；同代次 A→空保留 A，允许结果正常结束。
   */
  acceptRequestIdentity(identityAtStart) {
    if (this.unloaded) return false;
    const generationNow = currentLoginGeneration();
    const accountNow = readAuthUserId();
    const generationChanged = generationNow !== identityAtStart.generation
      || generationNow !== this.loginGeneration
      || identityAtStart.pageGeneration !== this.loginGeneration;
    const accountConflict = Boolean(
      accountNow
      && ((identityAtStart.account && accountNow !== identityAtStart.account)
        || (this.listOwnerId && accountNow !== this.listOwnerId)),
    );
    if (generationChanged || accountConflict) {
      this.reloadForIdentity({ generation: generationNow, account: accountNow });
      return false;
    }
    if (!identityAtStart.owner && accountNow) {
      // 归属未知的首屏在途时首次确认账号：即便原请求刚返回 200 也不得直接归给新账号。
      this.listOwnerId = accountNow;
      this.reloadForIdentity({ generation: generationNow, account: accountNow });
      return false;
    }
    return true;
  },

  /**
   * 整次首屏刷新：内存中连续拉完空页自动翻页（最多 MAX_EMPTY_SCAN_PAGES 页），
   * 全部成功且界面已应用、会话/请求/筛选/标记版本仍一致时，才一次性 setData 并清除标记。
   */
  async refreshListPages({ serial, dirty, silent, identityAtStart }) {
    if (this.unloaded) return false;
    const start = identityAtStart || {
      generation: currentLoginGeneration(),
      account: readAuthUserId(),
      owner: this.listOwnerId,
      pageGeneration: this.loginGeneration,
    };
    const leagueId = this.data.selectedLeagueId || undefined;
    const seasonId = this.data.selectedSeasonId || undefined;
    const listVersion = ++this.listVersion;
    this.replaceInFlight = true;
    // 第一阶段只做只读归属检查：卸载、序号、列表版本、筛选。身份变化交给第二阶段。
    const isStillCurrent = () => !this.unloaded
      && serial === this.requestSerial
      && listVersion === this.listVersion
      && (this.data.selectedLeagueId || undefined) === leagueId
      && (this.data.selectedSeasonId || undefined) === seasonId;
    // 每次 await 后先判存活，再判身份；触发重载即退出本次回调。
    const acceptResponse = () => {
      if (!isStillCurrent()) return false;
      return this.acceptRequestIdentity(start);
    };

    let items = [];
    let cursor = null;
    let page = null;
    let fetchedPages = 0;
    try {
      for (;;) {
        const result = await listMyPredictions({
          leagueId,
          seasonId,
          ...(cursor === null ? { limit: 20 } : { cursor }),
        });
        if (!acceptResponse()) return false;
        if (!result || result.statusCode !== 200) {
          this.handleRefreshFailure(result, serial, silent, dirty);
          return false;
        }
        const payload = result.data || {};
        const rawItems = Array.isArray(payload.items) ? payload.items : [];
        items = items.concat(rawItems.map((item) => presentItem(item)));
        page = payload.page || {};
        const nextCursor = page.next_cursor === undefined ? null : page.next_cursor;
        const continueEmptyScan = items.length === 0
          && page.has_more === true
          && nextCursor !== null
          && fetchedPages + 1 < MAX_EMPTY_SCAN_PAGES;
        if (!continueEmptyScan) break;
        fetchedPages += 1;
        cursor = nextCursor;
      }
    } catch (_error) {
      if (!acceptResponse()) return false;
      this.handleRefreshFailure({ statusCode: 0, code: "NETWORK_ERROR" }, serial, silent, dirty);
      return false;
    } finally {
      if (!this.unloaded && serial === this.requestSerial && listVersion === this.listVersion) {
        this.replaceInFlight = false;
      }
    }
    if (!acceptResponse()) return false;

    const accountNow = readAuthUserId();
    // 成功时补齐列表归属：首次确认非空账号后绑定。
    if (accountNow && accountNow !== this.listOwnerId) this.listOwnerId = accountNow;
    // 请求期间出现新提交（标记版本变化，含从无标记到有标记）：丢弃旧结果并保留原列表。
    const markerNow = readPredictionsDirty(readAuthUserId());
    const markerChanged = dirty && dirty.pending
      ? !isPredictionsDirtyUnchanged(dirty)
      : markerNow.pending;
    if (markerChanged) {
      if (this.visible && this.retryBudget > 0) {
        this.retryBudget -= 1;
        return silent
          ? this.silentRefreshFirstPage(readPredictionsDirty(readAuthUserId()))
          : this.loadFirstPage();
      }
      if (this.data.state !== "list" && this.data.state !== "empty") {
        this.setData({ state: "error", errorMessage: "有新的预测记录，请重试", loadingMore: false });
      } else {
        this.setData({ loadingMore: false });
      }
      return false;
    }

    const hasMore = page !== null && page.has_more === true;
    const nextCursor = page === null || page.next_cursor === undefined ? null : page.next_cursor;
    this.setData({
      state: items.length === 0 && !hasMore ? "empty" : "list",
      items,
      weeks: groupPredictionsByWeek(items),
      hasMore,
      nextCursor,
      errorMessage: "",
      loadingMore: false,
      emptyText: items.length === 0 && (leagueId || seasonId)
        ? "你在这个赛季还没有预测记录"
        : COPY.predictionsEmpty,
    });
    if (dirty && dirty.pending && isPredictionsDirtyUnchanged(dirty)) {
      // 账号归属无法确认时（续登录清空了缓存账号）先不清，等下一次成功刷新。
      const accountConfirmed = dirty.scope !== "owned"
        || (Boolean(accountNow) && dirty.userId === accountNow);
      if (accountConfirmed) clearPredictionsDirty(dirty);
    }
    return true;
  },

  handleRefreshFailure(result, serial, silent, dirty) {
    if (this.unloaded || serial !== this.requestSerial) return;
    const mapped = result || { statusCode: 0, code: "NETWORK_ERROR" };
    if (isTerminalAuthResult(mapped)) {
      // 请求明确命中鉴权终态：展示终态并按请求开始时的标记丢弃，禁止拿回调时新快照代替。
      discardPredictionsDirty(dirty, readAuthUserId());
      this.applyListResult(mapped, true, serial);
      return;
    }
    if (!silent || (this.data.state !== "list" && this.data.state !== "empty")) {
      this.applyListResult(mapped, true, serial);
      return;
    }
    // 静默刷新失败：保留原列表与待刷新标记，结束本次加载状态。
    this.setData({ loadingMore: false });
  },

  /** 鉴权终态：清空列表、分组、游标与分享候选，并关闭分享面板。 */
  applyTerminalState(result, serial) {
    if (this.unloaded || serial !== this.requestSerial) return Promise.resolve();
    const terminal = terminalStateFor(result);
    this.setData({
      state: terminal.state,
      errorMessage: terminal.message,
      items: [],
      weeks: [],
      hasMore: false,
      nextCursor: null,
      loadingMore: false,
      showShareSheet: false,
      shareRoundChoices: [],
    });
    return Promise.resolve();
  },

  applyListResult(result, replace, serial = this.requestSerial, emptyPages = 1) {
    if (this.unloaded || serial !== this.requestSerial) return Promise.resolve();
    if (isTerminalAuthResult(result)) {
      return this.applyTerminalState(result, serial);
    }
    const isPagination = replace === false && this.data.items.length > 0;
    if (result.statusCode === 0 || result.code === "NETWORK_ERROR") {
      this.setData({
        ...(isPagination ? {} : { state: "error" }),
        errorMessage: "网络异常，请重试",
        loadingMore: false,
      });
      return Promise.resolve();
    }
    if (result.statusCode !== 200) {
      this.setData({
        ...(isPagination ? {} : { state: "error" }),
        errorMessage: result.message || String(result.code || result.statusCode),
        loadingMore: false,
      });
      return Promise.resolve();
    }
    const payload = result.data || {};
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const page = payload.page || {};
    const nextItems = rawItems.map((item) => presentItem(item));
    const items = replace ? nextItems : this.data.items.concat(nextItems);
    const hasMore = page.has_more === true;
    const nextCursor = page.next_cursor === undefined ? null : page.next_cursor;
    const autoContinue = nextItems.length === 0
      && hasMore
      && nextCursor !== null
      && emptyPages < MAX_EMPTY_SCAN_PAGES;
    this.setData({
      state: items.length === 0 && !hasMore ? "empty" : "list",
      items,
      weeks: groupPredictionsByWeek(items),
      hasMore,
      nextCursor,
      errorMessage: "",
      loadingMore: autoContinue,
      emptyText: items.length === 0 && (this.data.selectedLeagueId || this.data.selectedSeasonId)
        ? "你在这个赛季还没有预测记录"
        : COPY.predictionsEmpty,
    });
    if (autoContinue) {
      return this.fetchNextPage(serial, emptyPages + 1, { cursor: nextCursor, checkCursor: false });
    }
    return Promise.resolve();
  },

  onLeagueChange(event) {
    if (this.syncListIdentity()) return undefined;
    const index = Number(event.detail.value);
    if (index === 0) {
      this.setData({
        leagueIndex: 0,
        selectedLeagueId: null,
        seasonIndex: 0,
        selectedSeasonId: null,
        seasonOptions: ["全部赛季"],
      });
    } else {
      const league = this.data.leagues[index - 1];
      const seasons = (league && this.data.seasonsByLeague[league.id]) || [];
      this.setData({
        leagueIndex: index,
        selectedLeagueId: league ? league.id : null,
        seasonIndex: 0,
        selectedSeasonId: null,
        seasonOptions: ["全部赛季", ...seasons.map((season) => season.label)],
      });
    }
    return this.loadFirstPage();
  },

  onSeasonChange(event) {
    if (this.syncListIdentity()) return undefined;
    const index = Number(event.detail.value);
    if (index === 0) {
      this.setData({
        seasonIndex: 0,
        selectedSeasonId: null,
      });
    } else {
      const seasons = this.data.seasonsByLeague[this.data.selectedLeagueId] || [];
      const season = seasons[index - 1];
      this.setData({
        seasonIndex: index,
        selectedSeasonId: season ? season.id : null,
      });
    }
    return this.loadFirstPage();
  },

  onCardTap(event) {
    const matchId = event.currentTarget.dataset.matchId;
    if (matchId) wx.navigateTo({ url: "/pages/match-detail/match-detail?id=" + matchId });
  },

  onShareCardTap() {
    const pickerState = this.buildSharePickerState(
      this.data.leagues || [],
      this.data.seasonsByLeague || {},
      this.data.roundsBySeason || {},
      this.data.selectedLeagueId,
      this.data.selectedSeasonId,
    );
    this.setData({
      showShareSheet: true,
      shareRoundChoices: buildShareRoundChoices(this.data.items, this.data.seasonsByLeague),
      ...pickerState,
    });
  },

  onCloseShareSheet() {
    if (!this.data.showShareSheet) return;
    this.setData({ showShareSheet: false });
  },

  onStopPropagation() {},

  onShareLeagueChange(event) {
    const index = Number(event.detail.value);
    if (index === 0) {
      this.setData({
        shareLeagueIndex: 0,
        shareLeagueId: null,
        shareSeasonIndex: 0,
        shareSeasonId: null,
        shareRoundIndex: 0,
        shareRoundId: null,
        shareSeasonOptions: [SHARE_SEASON_PLACEHOLDER],
        shareRoundOptions: [SHARE_ROUND_PLACEHOLDER],
      });
      return;
    }
    const league = (this.data.leagues || [])[index - 1];
    const seasons = (league && this.data.seasonsByLeague[league.id]) || [];
    this.setData({
      shareLeagueIndex: index,
      shareLeagueId: league ? league.id : null,
      shareSeasonIndex: 0,
      shareSeasonId: null,
      shareRoundIndex: 0,
      shareRoundId: null,
      shareSeasonOptions: [SHARE_SEASON_PLACEHOLDER, ...seasons.map((season) => season.label)],
      shareRoundOptions: [SHARE_ROUND_PLACEHOLDER],
    });
  },

  onShareSeasonChange(event) {
    const index = Number(event.detail.value);
    if (index === 0) {
      this.setData({
        shareSeasonIndex: 0,
        shareSeasonId: null,
        shareRoundIndex: 0,
        shareRoundId: null,
        shareRoundOptions: [SHARE_ROUND_PLACEHOLDER],
      });
      return;
    }
    const seasons = (this.data.seasonsByLeague && this.data.seasonsByLeague[this.data.shareLeagueId]) || [];
    const season = seasons[index - 1];
    const rounds = (season && this.data.roundsBySeason && this.data.roundsBySeason[this.data.shareLeagueId + "|" + season.id]) || [];
    this.setData({
      shareSeasonIndex: index,
      shareSeasonId: season ? season.id : null,
      shareRoundIndex: 0,
      shareRoundId: null,
      shareRoundOptions: [SHARE_ROUND_PLACEHOLDER, ...rounds.map((round) => formatRound(round, this.data.shareLeagueId))],
    });
  },

  onShareRoundChange(event) {
    const index = Number(event.detail.value);
    if (index === 0) {
      this.setData({
        shareRoundIndex: 0,
        shareRoundId: null,
      });
      return;
    }
    const rounds = (this.data.roundsBySeason && this.data.roundsBySeason[this.data.shareLeagueId + "|" + this.data.shareSeasonId]) || [];
    const roundId = normalizeRoundId(rounds[index - 1]);
    this.setData({
      shareRoundIndex: index,
      shareRoundId: roundId,
    });
  },

  navigateToShareCard(leagueId, seasonId, roundId) {
    const normalizedRound = normalizeRoundId(roundId);
    if (!leagueId || !seasonId || !normalizedRound) return;
    const query = [
      "league_id=" + encodeURIComponent(leagueId),
      "season_id=" + encodeURIComponent(seasonId),
      "round_id=" + encodeURIComponent(normalizedRound),
    ].join("&");
    this.setData({ showShareSheet: false });
    wx.navigateTo({ url: "/pages/share-card/share-card?" + query });
  },

  onShareConfirm() {
    this.navigateToShareCard(
      this.data.shareLeagueId,
      this.data.shareSeasonId,
      this.data.shareRoundId,
    );
  },

  onShareChoiceTap(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    this.navigateToShareCard(dataset.leagueId, dataset.seasonId, dataset.roundId);
  },

  onMore() {
    if (this.unloaded) return undefined;
    if (this.syncListIdentity()) return undefined;
    this.loadNextPage(this.requestSerial);
    return undefined;
  },

  loadNextPage(serial = this.requestSerial) {
    if (this.unloaded) return undefined;
    // 替换列表期间禁用并拦截手动翻页，避免旧游标结果混入新列表。
    if (this.replaceInFlight) return undefined;
    if (this.data.loadingMore || !this.data.hasMore || this.data.nextCursor === null) return undefined;
    return this.fetchNextPage(serial, 1, { checkCursor: true });
  },

  fetchNextPage(serial, emptyPages, options = {}) {
    if (this.unloaded) return Promise.resolve();
    const cursor = options.cursor === undefined ? this.data.nextCursor : options.cursor;
    const checkCursor = options.checkCursor !== false;
    const listVersion = this.listVersion;
    const identityAtStart = {
      generation: currentLoginGeneration(),
      account: readAuthUserId(),
      owner: this.listOwnerId,
      pageGeneration: this.loginGeneration,
    };
    const leagueId = this.data.selectedLeagueId || undefined;
    const seasonId = this.data.selectedSeasonId || undefined;
    const isStillCurrent = () => !this.unloaded
      && serial === this.requestSerial
      && listVersion === this.listVersion
      && (this.data.selectedLeagueId || undefined) === leagueId
      && (this.data.selectedSeasonId || undefined) === seasonId
      && (!checkCursor || this.data.nextCursor === cursor);
    // 分页结果写界面前统一校验：存活 → 身份 → 状态码。
    const acceptPageResult = () => {
      if (!isStillCurrent()) return false;
      return this.acceptRequestIdentity(identityAtStart);
    };
    this.setData({ loadingMore: true, errorMessage: "" });
    return listMyPredictions({
      leagueId: this.data.selectedLeagueId || undefined,
      seasonId: this.data.selectedSeasonId || undefined,
      cursor,
    })
      .then((result) => {
        if (!acceptPageResult()) return undefined;
        return this.applyListResult(result, false, serial, emptyPages);
      })
      .catch(() => {
        if (!acceptPageResult()) return undefined;
        return this.applyListResult({ statusCode: 0, code: "NETWORK_ERROR" }, false, serial, emptyPages);
      });
  },

  onSessionTap() {
    wx.navigateTo({ url: "/pages/session/session?return_to=my-predictions" });
  },

  onMatchesTap() {
    wx.switchTab({ url: "/pages/matches/matches" });
  },

  onFilterRetry() {
    this.setData({ filterError: "" });
    return this.loadFilters();
  },

  onRetry() {
    if (this.unloaded) return Promise.resolve();
    if (this.syncListIdentity()) return Promise.resolve();
    if (!this.data.filterReady) this.loadFilters();
    return this.loadFirstPage();
  },

  onShareAppMessage() {
    const shareConfig = require("../../utils/share-config.js");
    return shareConfig.defaultShare();
  },

  onShareTimeline() {
    const shareConfig = require("../../utils/share-config.js");
    return shareConfig.defaultTimeline();
  },
});
