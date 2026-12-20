const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_TOKEN_KEY = "football_admin_access_token";

export const LEAGUES = [
  { id: "premier_league", label: "英超 (premier_league)" },
  { id: "la_liga", label: "西甲 (la_liga)" },
  { id: "serie_a", label: "意甲 (serie_a)" },
  { id: "bundesliga", label: "德甲 (bundesliga)" },
  { id: "ligue_1", label: "法甲 (ligue_1)" },
  { id: "chinese_super_league", label: "中超 (chinese_super_league)" },
  { id: "champions_league", label: "欧冠 (champions_league)" },
];

export const PROVIDERS = [
  "football_data",
  "5dollar",
  "openfoot",
  "bsd",
  "sportapi",
  "api_football",
];

export const AUDIT_ACTIONS = [
  "result_correction",
  "retry_settlement",
  "rebuild_user_stats",
  "rebuild_rankings",
  "grant_admin",
  "resolve_anomaly",
  "update_team",
  "upsert_team_mapping",
  "update_league_season",
  "resolve_result_review",
  "manual_match_control",
  "resume_match_auto",
];

export const AUDIT_TARGET_TYPES = [
  "match",
  "settlement",
  "user",
  "ranking_period",
  "admin",
  "anomaly",
  "team",
  "team_provider_mapping",
  "league_season",
];

export const ANOMALY_TYPE_DESCRIPTIONS = {
  LIVE_SYNC_STALE: {
    title: "直播同步超时",
    hint: "比赛进行中，数据源超过 10 分钟未刷新",
  },
  LIVE_TOO_LONG: {
    title: "比赛超时未完场",
    hint: "开球超过 150 分钟仍显示进行中，请核实是否延期或腰斩",
  },
  FINISHED_NO_SCORE: {
    title: "已完场但缺少比分",
    hint: "数据源标记完场但没给比分，核实后请去修正赛果",
  },
  INVALID_FINAL_SCORE: {
    title: "终场比分异常",
    hint: "比分超出合理范围或格式异常，请核实后修正赛果",
  },
  PROVIDER_STATE_CONFLICT: {
    title: "比赛状态冲突",
    hint: "数据源返回的状态与库中已有状态冲突（如完场回退），需人工核实",
  },
  DIAG_PROVIDER_RESULT_CONFLICT: {
    title: "多数据源比分不一致",
    hint: "主源与副源比分对不上，请核对官方赛果并修正",
  },
  DIAG_PROVIDER_MATCH_UNLINKED: {
    title: "副源未关联到本场比赛",
    hint: "仅提醒，不影响主源正常同步与结算",
  },
  DIAG_PROVIDER_RESULT_PENDING: {
    title: "副源赛果暂未同步",
    hint: "仅提醒，等待副源更新即可",
  },
  PROVIDER_DATA_INVALID: {
    title: "球队资料或数据源映射缺失",
    hint: "通常是球队缺中文名或缺少副源队名映射，请去「升班马资料与映射」检查",
  },
  UNEXPECTED_PROVIDER_STATUS: {
    title: "数据源返回未知状态",
    hint: "遇到系统未识别的比赛状态码，请核实该场比赛",
  },
  TEAM_CHANGE_AFTER_PREDICTION: {
    title: "开赛预测后对阵球队变更",
    hint: "已有用户预测，但数据源变更了主客队",
  },
  KICKOFF_CHANGE_AFTER_ANCHOR: {
    title: "开球时间发生较大变更",
    hint: "比赛可能改期，请核实最新开球时间",
  },
  ADMIN_PROVIDER_RESULT_CONFLICT: {
    title: "人工赛果与数据源不一致",
    hint: "已人工修正过比分，数据源仍返回不同比分",
  },
  DAILY_CONSISTENCY_MISMATCH: {
    title: "每日数据对账不一致",
    hint: "用户统计与结算明细存在差异，可考虑重建统计",
  },
};

export function describeAnomalyType(type) {
  return (
    ANOMALY_TYPE_DESCRIPTIONS[type] ?? {
      title: String(type || "未知异常"),
      hint: "请结合关联对象 ID 排查",
    }
  );
}

export function isValidUuid(value) {
  return typeof value === "string" && UUID_V4_PATTERN.test(value.trim());
}

export function validateReason(reason) {
  if (typeof reason !== "string" || reason.trim().length < 1 || reason.length > 500) {
    return "原因说明不能为空且长度不能超过 500 字符";
  }
  return null;
}

export function validateLogoUrl(value) {
  if (value === null || value === undefined || value.trim() === "") return null;
  const trimmed = value.trim();
  if (/^https:\/\/[^/\s]+/.test(trimmed) || (trimmed.startsWith("/") && !trimmed.startsWith("//"))) {
    return null;
  }
  return "队徽 URL 必须以 https:// 或 / 开头";
}

export function formatIsoDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function formatJsonCompact(value) {
  if (value === null || value === undefined) return "null";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatApiError(error) {
  if (!error) return "未知错误";
  const code = error.code || "ERROR";
  const message = error.message || "请求失败";
  const hints = {
    UNAUTHORIZED: "登录态已失效或凭证无效，请重新登录",
    FORBIDDEN: "当前账号不是活跃管理员或已被禁用",
    RATE_LIMITED: "请求过于频繁，请稍后再试",
    ANOMALY_ALREADY_RESOLVED: "该异常已被解决，请刷新列表",
    TEAM_MAPPING_CONFLICT: "该外部源队名/队 ID 已映射到其他球队，如需覆盖请勾选允许覆盖",
    LEAGUE_SEASON_UNCHANGED: "赛季收官状态与冠军球队均未发生变化",
    RESULT_VERSION_CONFLICT:
      error.details?.actual_result_version !== undefined
        ? `比赛 result_version 已更新为 v${error.details.actual_result_version}，请先重新读取最新赛果`
        : "比赛 result_version 已更新，请先重新读取最新赛果",
    MATCH_STATE_CONFLICT: "当前比赛状态不允许此操作，请刷新后确认（已完赛请走赛果修正，已结算或已被替代的场次不可手动调整）",
    PREDICTION_REOPEN_FORBIDDEN: "当前不满足重新开放预测的条件（仅 scheduled + 新开球时间距现在超过 10 分钟 + 未产生赛果时可重开）",
  };
  const hint = hints[code];
  return hint ? `[${code}] ${hint}（${message}）` : `[${code}] ${message}`;
}

export function createCursorPager() {
  return {
    currentCursor: null,
    history: [],
    nextCursor: null,
    hasMore: false,
    reset() {
      this.currentCursor = null;
      this.history = [];
      this.nextCursor = null;
      this.hasMore = false;
    },
    applyPage(page) {
      this.nextCursor = page?.next_cursor ?? null;
      this.hasMore = page?.has_more === true;
    },
    planAdvance() {
      if (!this.hasMore || !this.nextCursor) return null;
      return {
        currentCursor: this.nextCursor,
        history: [...this.history, this.currentCursor],
      };
    },
    planBack() {
      if (this.history.length === 0) return null;
      const nextHistory = [...this.history];
      const prevCursor = nextHistory.pop() ?? null;
      return {
        currentCursor: prevCursor,
        history: nextHistory,
      };
    },
    commit(transition, page) {
      if (transition) {
        this.currentCursor = transition.currentCursor;
        this.history = [...transition.history];
      }
      this.applyPage(page);
    },
    advance() {
      const next = this.planAdvance();
      if (!next) return false;
      this.history = next.history;
      this.currentCursor = next.currentCursor;
      return true;
    },
    back() {
      const prev = this.planBack();
      if (!prev) return false;
      this.history = prev.history;
      this.currentCursor = prev.currentCursor;
      return true;
    },
    canGoBack() {
      return this.history.length > 0;
    },
  };
}

export function readStoredToken(storage) {
  try {
    return storage?.getItem?.(SESSION_TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function writeStoredToken(storage, token) {
  try {
    if (!storage) return;
    if (token) storage.setItem(SESSION_TOKEN_KEY, token);
    else storage.removeItem(SESSION_TOKEN_KEY);
  } catch {
    // ignore storage quota errors
  }
}

export const PROXY_POLL_INTERVAL_MS = 15_000;

export function formatProxyModeLabel(mode) {
  switch (mode) {
    case "direct": return "直连";
    case "single": return "单机";
    case "active_standby": return "主备";
    default: return String(mode || "—");
  }
}

export function describeProxyNodeStatus(node) {
  if (!node || node.configured !== true) {
    return { label: "未配置", badgeClass: "badge-unconfigured" };
  }
  switch (node.status) {
    case "healthy": return { label: "健康", badgeClass: "badge-resolved" };
    case "degraded": return { label: "观察中", badgeClass: "badge-degraded" };
    case "unhealthy": return { label: "故障", badgeClass: "badge-blocking" };
    case "unknown":
    default:
      return { label: "未知", badgeClass: "badge-hint" };
  }
}
