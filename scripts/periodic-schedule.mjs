/**
 * 只读周期/单次任务调度判定，供 main-release-check 与 ops-watchdog 共用。
 */

export function parseSystemdTimeMs(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "n/a" || trimmed === "0") return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function evaluateOneshotSchedule(timerProps, serviceProps, nowMs, allowanceMs) {
  const safeTimer = timerProps && typeof timerProps === "object" ? timerProps : {};
  const safeService = serviceProps && typeof serviceProps === "object" ? serviceProps : {};
  const timerActive = typeof safeTimer.ActiveState === "string" ? safeTimer.ActiveState.trim() : "";
  if (timerActive.length > 0 && timerActive !== "active") {
    return { status: "FAIL", reason: "timer_inactive" };
  }
  const activeSince = parseSystemdTimeMs(safeTimer.ActiveEnterTimestamp)
    ?? parseSystemdTimeMs(safeTimer.ActivatedTimestamp)
    ?? parseSystemdTimeMs(safeTimer.UnitFileStateChangeTimestamp);
  const nextDue = parseSystemdTimeMs(safeTimer.NextElapseUSecRealtime)
    ?? parseSystemdTimeMs(safeTimer.NextElapse);
  const lastTrigger = parseSystemdTimeMs(safeTimer.LastTriggerUSec)
    ?? parseSystemdTimeMs(safeTimer.LastTrigger);
  const result = typeof safeService.Result === "string" ? safeService.Result.trim() : "";
  const exitStatus = safeService.ExecMainStatus === undefined || safeService.ExecMainStatus === ""
    ? null
    : Number(safeService.ExecMainStatus);
  const exitAt = parseSystemdTimeMs(safeService.ExecMainExitTimestamp)
    ?? parseSystemdTimeMs(safeService.ExecMainExitTimestampRealtime);
  const startedAt = parseSystemdTimeMs(safeService.ExecMainStartTimestamp);
  const serviceActive = typeof safeService.ActiveState === "string" ? safeService.ActiveState.trim() : "";
  const inCurrentActivation = (ts) => activeSince === null || ts === null || ts >= activeSince - 1_000;

  if (serviceActive === "failed" || (result !== "" && result !== "success" && inCurrentActivation(exitAt))) {
    return { status: "FAIL", reason: "exec_failed" };
  }
  if (exitStatus !== null && Number.isFinite(exitStatus) && exitStatus !== 0 && inCurrentActivation(exitAt)) {
    return { status: "FAIL", reason: "exec_nonzero" };
  }

  const hasCompletion = exitAt !== null && inCurrentActivation(exitAt)
    && result === "success" && (exitStatus === null || exitStatus === 0);

  if (!hasCompletion) {
    const firstTriggerAt = startedAt !== null && inCurrentActivation(startedAt)
      ? startedAt
      : lastTrigger !== null && inCurrentActivation(lastTrigger)
        ? lastTrigger
        : null;
    if (firstTriggerAt !== null) {
      if (nowMs > firstTriggerAt + allowanceMs) {
        return { status: "FAIL", reason: "first_execution_overdue" };
      }
      return { status: "PENDING", reason: "first_execution_pending" };
    }
    if (nextDue === null) {
      return { status: "FAIL", reason: "next_elapse_unavailable" };
    }
    if (nowMs > nextDue + allowanceMs) {
      return { status: "FAIL", reason: "first_execution_overdue" };
    }
    return { status: "PENDING", reason: "first_execution_pending" };
  }

  const runningAfterExit = startedAt !== null && startedAt > exitAt + 5_000
    ? startedAt
    : lastTrigger !== null && lastTrigger > exitAt + 5_000
      ? lastTrigger
      : null;
  if (runningAfterExit !== null) {
    if (nowMs - runningAfterExit <= allowanceMs) return { status: "PENDING", reason: "execution_pending" };
    return { status: "FAIL", reason: "execution_timeout" };
  }
  if (nextDue === null) {
    return { status: "FAIL", reason: "next_elapse_unavailable" };
  }
  if (nowMs > nextDue + allowanceMs) {
    return { status: "FAIL", reason: "timer_overdue" };
  }
  return { status: "PASS", reason: "last_execution_success" };
}
