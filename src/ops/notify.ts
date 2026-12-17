/**
 * 通知模板白名单与脱敏辅助。禁止用户身份、原始预测内容、密钥进入消息。
 */
export interface NotifyTemplate {
  id: string;
  title: string;
  fields: readonly string[];
}

export const NOTIFY_TEMPLATES: Readonly<Record<string, NotifyTemplate>> = Object.freeze({
  node_isolated: { id: "node_isolated", title: "采集节点隔离", fields: ["node", "reason", "at", "key_ref", "source"] },
  route_switched: { id: "route_switched", title: "采集主备切换", fields: ["from", "to", "reason", "at"] },
  both_unavailable: { id: "both_unavailable", title: "双采集节点不可用", fields: ["reason", "at"] },
  data_delayed: { id: "data_delayed", title: "比赛数据更新延迟", fields: ["age_s", "threshold_s", "at"] },
  data_critical: { id: "data_critical", title: "比赛数据严重过期", fields: ["age_s", "threshold_s", "at"] },
  prediction_risk: { id: "prediction_risk", title: "预测风险窗口", fields: ["match_count", "latest_deadline_bj", "scope", "action", "incident_id"] },
  risk_close: { id: "risk_close", title: "风险期间封盘摘要", fields: ["match_count", "closed_at_bj", "incident_id"] },
  risk_recovered: { id: "risk_recovered", title: "预测风险恢复核对", fields: ["match_count", "incident_id"] },
  early_start_cancelled: { id: "early_start_cancelled", title: "提前开赛自动取消预测", fields: ["match_id", "cancelled_count", "actual_start_at", "incident_id"] },
  recovery: { id: "recovery", title: "故障恢复", fields: ["target", "at", "summary"] },
  backup_broken: { id: "backup_broken", title: "备份链断裂", fields: ["target", "reason", "at"] },
  backup_recovered: { id: "backup_recovered", title: "备份恢复点恢复", fields: ["target", "recoverable_at", "at"] },
  daily_report: { id: "daily_report", title: "运行日报", fields: ["report_date", "snapshot", "delayed"] },
  test_delivery: { id: "test_delivery", title: "通知测试", fields: ["channel", "at"] },
  a_unreachable: { id: "a_unreachable", title: "国内业务入口不可达", fields: ["observer", "consecutive_failures", "first_failed_at", "at"] },
  a_recovered: { id: "a_recovered", title: "国内业务入口恢复", fields: ["observer", "at"] },
  tls_expiry: { id: "tls_expiry", title: "TLS 证书即将到期", fields: ["target", "cert_serial", "days_left", "at"] },
  clock_offset: { id: "clock_offset", title: "主机时钟偏移异常", fields: ["node", "offset_ms", "level", "evidence_pending", "at"] },
});

export interface NotifyEnvelope {
  delivery_id: string;
  template: string;
  params: Record<string, unknown>;
  expires_at: string;
}

export function validateNotifyEnvelope(input: unknown): { ok: true; value: NotifyEnvelope } | { ok: false; error: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: "body must be object" };
  const raw = input as Record<string, unknown>;
  const allowed = new Set(["delivery_id", "template", "params", "expires_at"]);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) return { ok: false, error: `unknown field ${key}` };
  if (typeof raw.delivery_id !== "string" || !/^[0-9a-f-]{36}$/i.test(raw.delivery_id)) return { ok: false, error: "delivery_id invalid" };
  if (typeof raw.template !== "string" || NOTIFY_TEMPLATES[raw.template] === undefined) return { ok: false, error: "template not allowed" };
  if (typeof raw.params !== "object" || raw.params === null || Array.isArray(raw.params)) return { ok: false, error: "params invalid" };
  const template = NOTIFY_TEMPLATES[raw.template]!;
  const params = raw.params as Record<string, unknown>;
  for (const key of Object.keys(params)) {
    if (!template.fields.includes(key)) return { ok: false, error: `param not allowed: ${key}` };
  }
  if (typeof raw.expires_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw.expires_at)) {
    return { ok: false, error: "expires_at must be UTC ISO ms" };
  }
  return {
    ok: true,
    value: {
      delivery_id: raw.delivery_id,
      template: raw.template,
      params,
      expires_at: raw.expires_at,
    },
  };
}

export function renderNotifyText(templateId: string, params: Record<string, unknown>): string {
  const template = NOTIFY_TEMPLATES[templateId];
  if (template === undefined) throw new Error("unknown template");
  const lines = [`【${template.title}】`];
  for (const field of template.fields) {
    const value = params[field];
    if (value === undefined) continue;
    lines.push(`${field}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

export function redactError(error: unknown): { message: string; code: string | null } {
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code ?? "") || null : null,
    message: message.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot***").replace(/Bearer\s+[^\s]+/gi, "Bearer ***").slice(0, 200),
  };
}

export function retryDelayMs(tryIndex: number): number {
  // 首次立即；失败后 30 秒、2 分钟、5 分钟。
  if (tryIndex <= 0) return 0;
  if (tryIndex === 1) return 30_000;
  if (tryIndex === 2) return 120_000;
  return 300_000;
}
