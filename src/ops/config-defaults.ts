/**
 * 国内 A 运维配置：唯一默认值与边界校验。
 *
 * 需求第 8、11、12 节是唯一默认来源；后台 patch_config 只能修改这里声明的整数参数。
 */
export interface OpsConfig {
  connect_timeout_s: number;
  probe_timeout_s: number;
  probe_interval_s: number;
  upstream_timeout_s: number;
  attempt_timeout_s: number;
  task_timeout_s: number;
  wiki_attempt_timeout_s: number;
  wiki_task_timeout_s: number;
  stable_recovery_s: number;
  freshness_t1_s: number;
  freshness_t2_s: number;
  freshness_t3_s: number;
  probe_failures: number;
  concurrency: number;
}

export const OPS_CONFIG_DEFAULTS: Readonly<OpsConfig> = Object.freeze({
  connect_timeout_s: 3,
  probe_timeout_s: 3,
  probe_interval_s: 15,
  upstream_timeout_s: 8,
  attempt_timeout_s: 12,
  task_timeout_s: 25,
  wiki_attempt_timeout_s: 40,
  wiki_task_timeout_s: 45,
  stable_recovery_s: 300,
  freshness_t1_s: 90,
  freshness_t2_s: 180,
  freshness_t3_s: 300,
  probe_failures: 3,
  concurrency: 3,
});

export const OPS_CONFIG_BOUNDS: Readonly<Record<keyof OpsConfig, readonly [number, number]>> = Object.freeze({
  connect_timeout_s: [1, 5],
  probe_timeout_s: [1, 5],
  probe_interval_s: [10, 30],
  upstream_timeout_s: [3, 10],
  attempt_timeout_s: [8, 20],
  task_timeout_s: [17, 45],
  wiki_attempt_timeout_s: [15, 40],
  wiki_task_timeout_s: [20, 50],
  stable_recovery_s: [60, 1800],
  freshness_t1_s: [60, 1800],
  freshness_t2_s: [60, 1800],
  freshness_t3_s: [60, 1800],
  probe_failures: [2, 5],
  concurrency: [1, 3],
});

export const OPS_CONFIG_KEYS = Object.keys(OPS_CONFIG_DEFAULTS) as readonly (keyof OpsConfig)[];

export interface OpsConfigValidationResult {
  ok: boolean;
  errors: string[];
  value: OpsConfig;
}

export function validateOpsConfigPatch(patch: unknown, base: OpsConfig = { ...OPS_CONFIG_DEFAULTS }): OpsConfigValidationResult {
  const errors: string[] = [];
  const next: OpsConfig = { ...base };
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    return { ok: false, errors: ["config patch must be an object"], value: next };
  }
  for (const [key, raw] of Object.entries(patch as Record<string, unknown>)) {
    if (!(OPS_CONFIG_KEYS as readonly string[]).includes(key)) {
      errors.push(`unknown config key: ${key}`);
      continue;
    }
    const k = key as keyof OpsConfig;
    const bounds = OPS_CONFIG_BOUNDS[k];
    if (typeof raw !== "number" || !Number.isInteger(raw)) {
      errors.push(`${key} must be an integer`);
      continue;
    }
    if (raw < bounds[0] || raw > bounds[1]) {
      errors.push(`${key} must be between ${bounds[0]} and ${bounds[1]}`);
      continue;
    }
    next[k] = raw;
  }
  if (next.probe_timeout_s >= next.probe_interval_s) errors.push("probe_timeout must be less than probe_interval");
  if (next.connect_timeout_s >= next.attempt_timeout_s) errors.push("connect_timeout must be less than attempt_timeout");
  if (next.upstream_timeout_s >= next.attempt_timeout_s) errors.push("upstream_timeout must be less than attempt_timeout");
  if (next.task_timeout_s < 2 * next.attempt_timeout_s + 1) errors.push("task_timeout must be >= 2*attempt_timeout+1");
  if (next.wiki_task_timeout_s < next.wiki_attempt_timeout_s + next.connect_timeout_s) {
    errors.push("wiki_task_timeout must be >= wiki_attempt_timeout+connect_timeout");
  }
  if (!(next.freshness_t1_s < next.freshness_t2_s && next.freshness_t2_s < next.freshness_t3_s)) {
    errors.push("freshness thresholds must be strictly increasing");
  }
  return { ok: errors.length === 0, errors, value: next };
}

export function probeRecordExpiryMs(config: OpsConfig): number {
  return config.probe_interval_s * 3 * 1000;
}

export function probeRecordStaleMs(config: OpsConfig): number {
  return config.probe_interval_s * 3 * 1000;
}

export function opsConfigDigest(config: OpsConfig): string {
  return OPS_CONFIG_KEYS.map((key) => `${key}=${config[key]}`).join("|");
}
