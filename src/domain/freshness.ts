/**
 * 直播数据新鲜度统一判定（需求 11.4 / 开发文档第 5.2 节）。
 * 按顺序首次命中即返回；t1/t2/t3 使用当前生效配置。
 */
export type FreshnessState =
  | "not_applicable"
  | "no_observation"
  | "fresh"
  | "stale"
  | "delayed"
  | "critical";

export interface FreshnessThresholds {
  t1: number;
  t2: number;
  t3: number;
}

export const DEFAULT_FRESHNESS_THRESHOLDS: Readonly<FreshnessThresholds> = Object.freeze({
  t1: 90,
  t2: 180,
  t3: 300,
});

export interface FreshnessInput {
  in_progress: boolean;
  archived?: boolean;
  last_valid_observed_at: Date | string | null | undefined;
  server_now: Date | string;
  thresholds?: Partial<FreshnessThresholds>;
  freshness_since?: Date | string | null;
}

export interface FreshnessResult {
  freshness: FreshnessState;
  age_s: number | null;
  freshness_thresholds_s: [number, number, number];
  freshness_since: string | null;
  show_delayed_notice: boolean;
  upgrade_admin_alert: boolean;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function computeFreshness(input: FreshnessInput): FreshnessResult {
  const thresholds: FreshnessThresholds = {
    t1: input.thresholds?.t1 ?? DEFAULT_FRESHNESS_THRESHOLDS.t1,
    t2: input.thresholds?.t2 ?? DEFAULT_FRESHNESS_THRESHOLDS.t2,
    t3: input.thresholds?.t3 ?? DEFAULT_FRESHNESS_THRESHOLDS.t3,
  };
  if (!(Number.isInteger(thresholds.t1) && Number.isInteger(thresholds.t2) && Number.isInteger(thresholds.t3)
    && thresholds.t1 > 0 && thresholds.t1 < thresholds.t2 && thresholds.t2 < thresholds.t3)) {
    throw new Error("freshness thresholds must be strictly increasing positive integers");
  }
  const tuple: [number, number, number] = [thresholds.t1, thresholds.t2, thresholds.t3];
  const now = toDate(input.server_now);
  if (now === null) throw new Error("server_now is required");
  const observed = toDate(input.last_valid_observed_at);
  const since = toDate(input.freshness_since);
  const freshnessSince = since === null ? null : since.toISOString();
  const base = {
    freshness_thresholds_s: tuple,
    freshness_since: freshnessSince,
  };

  if (!input.in_progress || input.archived === true) {
    return { ...base, freshness: "not_applicable", age_s: null, show_delayed_notice: false, upgrade_admin_alert: false };
  }
  if (observed === null) {
    const start = since ?? now;
    const elapsed = Math.max(0, Math.floor((now.getTime() - start.getTime()) / 1000));
    return {
      ...base,
      freshness: "no_observation",
      age_s: null,
      show_delayed_notice: elapsed >= thresholds.t2,
      upgrade_admin_alert: elapsed >= thresholds.t3,
    };
  }
  const age = Math.max(0, Math.floor((now.getTime() - observed.getTime()) / 1000));
  if (age < thresholds.t1) {
    return { ...base, freshness: "fresh", age_s: age, show_delayed_notice: false, upgrade_admin_alert: false };
  }
  if (age < thresholds.t2) {
    return { ...base, freshness: "stale", age_s: age, show_delayed_notice: false, upgrade_admin_alert: false };
  }
  if (age < thresholds.t3) {
    return { ...base, freshness: "delayed", age_s: age, show_delayed_notice: true, upgrade_admin_alert: false };
  }
  return { ...base, freshness: "critical", age_s: age, show_delayed_notice: true, upgrade_admin_alert: true };
}

export function freshnessLabel(state: FreshnessState): string {
  switch (state) {
    case "not_applicable": return "";
    case "no_observation": return "暂未获取比分";
    case "fresh": return "正常展示";
    case "stale": return "显示最后更新时间";
    case "delayed": return "数据更新延迟";
    case "critical": return "数据更新延迟";
  }
}
