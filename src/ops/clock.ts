export interface ClockOffsetEvaluation {
  level: "ok" | "warning" | "critical";
  evidence_pending: boolean;
  alert: boolean;
}

/** 偏差绝对值 >1 秒连续两轮告警，>5 秒升级并标记时间证据待核实。 */
export function evaluateClockOffset(offsetMs: number, consecutiveBadRounds: number): ClockOffsetEvaluation {
  const abs = Math.abs(offsetMs);
  if (abs > 5000) return { level: "critical", evidence_pending: true, alert: true };
  if (abs > 1000) {
    return { level: "warning", evidence_pending: false, alert: consecutiveBadRounds >= 2 };
  }
  return { level: "ok", evidence_pending: false, alert: false };
}

export function parseChronycTracking(output: string): number | null {
  const match = /System time\s*:\s*([+-]?[\d.]+)\s*seconds\s*(fast|slow)?/i.exec(output);
  if (match === null) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const signed = /slow/i.test(match[2] ?? "") ? -value : value;
  return Math.round(signed * 1000);
}

export function parseTimedatectl(output: string): number | null {
  const synced = /System clock synchronized:\s*yes/i.test(output) || /^NTPSynchronized=yes$/mi.test(output);
  if (!synced) return null;
  return null;
}

export type ExecFileText = (command: string, args: string[]) => Promise<string>;

export async function collectClockOffset(exec: ExecFileText): Promise<{ synced: boolean; offset_ms: number | null; source: "chronyc" | "timedatectl" | null }> {
  try {
    const output = await exec("chronyc", ["tracking"]);
    const offset = parseChronycTracking(output);
    if (offset !== null) return { synced: true, offset_ms: offset, source: "chronyc" };
  } catch { /* fallback */ }
  try {
    const output = await exec("timedatectl", ["show"]);
    const synced = /System clock synchronized:\s*yes/i.test(output) || /^NTPSynchronized=yes$/mi.test(output);
    if (synced) {
      return { synced: true, offset_ms: null, source: "timedatectl" };
    }
    return { synced: false, offset_ms: null, source: "timedatectl" };
  } catch { /* unavailable */ }
  return { synced: false, offset_ms: null, source: null };
}
