#!/usr/bin/env node
/**
 * A 主机主业务启动模式检查（systemd ExecCondition）。
 * 仅 production 允许 worker / periodic / watchdog 领取任务。
 * 缺省、空值、rehearsal 或任何非法值均返回 1 并输出脱敏原因，由 systemd 跳过任务。
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAIN_MODES = Object.freeze(["rehearsal", "production"]);

export function evaluateMainMode(env = process.env) {
  const raw = typeof env.FOOTBALL_MAIN_MODE === "string" ? env.FOOTBALL_MAIN_MODE.trim() : "";
  if (raw.length === 0) {
    return { allowed: false, mode: null, reason: "main_mode_missing" };
  }
  if (raw === "production") {
    return { allowed: true, mode: "production", reason: null };
  }
  if (raw === "rehearsal") {
    return { allowed: false, mode: "rehearsal", reason: "main_mode_rehearsal" };
  }
  return { allowed: false, mode: "invalid", reason: "main_mode_invalid" };
}

export function formatBlockedReason(env = process.env, now = new Date()) {
  const result = evaluateMainMode(env);
  if (result.allowed) return null;
  return JSON.stringify({
    timestamp: now.toISOString(),
    level: "warn",
    service: "football-main-mode-check",
    event: "main_mode_blocked",
    reason: result.reason,
  });
}

export function runMainModeCheck(env = process.env, stderr = process.stderr, now = new Date()) {
  const result = evaluateMainMode(env);
  if (result.allowed) return 0;
  const line = formatBlockedReason(env, now);
  try {
    if (line !== null) stderr.write(`${line}\n`);
  } catch {
    // stderr 不可写时仍然保持禁止调度。
  }
  return 1;
}

function isMainEntry(metaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || argv1.trim().length === 0) return false;
  const modulePath = realpathSync(fileURLToPath(metaUrl));
  let entryPath;
  try {
    entryPath = realpathSync(resolve(argv1));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  return modulePath === entryPath;
}

let invoked = false;
try {
  invoked = isMainEntry(import.meta.url);
} catch {
  process.exitCode = 1;
}
if (invoked) {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    process.stderr.write(`${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      service: "football-main-mode-check",
      event: "main_mode_check_error",
      reason: "unexpected_arguments",
      error_code: "INVALID_ARGUMENTS",
    })}\n`);
    process.exitCode = 1;
  } else {
    process.exitCode = runMainModeCheck();
  }
}
