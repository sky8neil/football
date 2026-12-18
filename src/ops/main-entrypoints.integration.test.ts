import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const TSC_BIN = join(ROOT, "node_modules/typescript/bin/tsc");
const SUBPROCESS_TIMEOUT_MS = 8_000;
const TEMP_DIRS: string[] = [];
let isolatedRoot = "";
let currentRoot = "";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function parseSingleJsonLine(raw: string): Record<string, unknown> {
  const lines = raw.trim().split("\n").filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe("MA-01/MA-05 built main entrypoints integration", () => {
  beforeAll(() => {
    isolatedRoot = makeTempDir("football-main-isolated-");
    const compileResult = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(ROOT, "tsconfig.build.json"), "--outDir", join(isolatedRoot, "dist")],
      { cwd: ROOT, encoding: "utf8", timeout: 55_000 },
    );
    expect(compileResult.error).toBeUndefined();
    expect(compileResult.status).toBe(0);

    copyFileSync(join(ROOT, "package.json"), join(isolatedRoot, "package.json"));
    mkdirSync(join(isolatedRoot, "scripts"), { recursive: true });
    for (const script of ["main-mode-check.mjs", "main-release-check.mjs", "ops-watchdog.mjs", "periodic-schedule.mjs"]) {
      copyFileSync(join(ROOT, "scripts", script), join(isolatedRoot, "scripts", script));
    }
    symlinkSync(join(ROOT, "node_modules"), join(isolatedRoot, "node_modules"));

    const linkBase = makeTempDir("football-main-current-");
    currentRoot = join(linkBase, "current");
    symlinkSync(isolatedRoot, currentRoot);
  });

  afterAll(() => {
    for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("supports direct path and current symlink for mode check, entry role validation and manual CLI output", () => {
    for (const baseDir of [isolatedRoot, currentRoot]) {
      const modeScript = join(baseDir, "scripts/main-mode-check.mjs");
      const modeProduction = spawnSync(process.execPath, [modeScript], {
        env: { PATH: process.env.PATH ?? "", FOOTBALL_MAIN_MODE: "production" },
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT_MS,
      });
      expect(modeProduction.status).toBe(0);
      const modeRehearsal = spawnSync(process.execPath, [modeScript], {
        env: { PATH: process.env.PATH ?? "", FOOTBALL_MAIN_MODE: "rehearsal" },
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT_MS,
      });
      expect(modeRehearsal.status).toBe(1);
      expect(parseSingleJsonLine(modeRehearsal.stderr)).toMatchObject({ event: "main_mode_blocked", reason: "main_mode_rehearsal" });

      const cases = [
        { file: "dist/gateway/http.js", role: "api", service: "football-api", event: "api_startup_error" },
        { file: "dist/jobs/worker.js", role: "worker", service: "football-worker", event: "worker_startup_error" },
        { file: "dist/jobs/tick.js", role: "periodic", service: "football-periodic", event: "periodic_startup_error" },
        { file: "dist/ops/main.js", role: "ops", service: "football-ops", event: "ops_startup_error" },
      ];
      for (const item of cases) {
        const result = spawnSync(process.execPath, [join(baseDir, item.file)], {
          env: { PATH: process.env.PATH ?? "", FOOTBALL_LOG_SERVICE: "wrong-role" },
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        const record = parseSingleJsonLine(result.stderr);
        expect(record).toMatchObject({
          level: "error",
          service: item.service,
          node: "A",
          event: item.event,
          error_code: "INVALID_LOG_SERVICE",
        });
        expect(result.stderr).not.toContain("wrong-role");
      }

      const manualTick = spawnSync(process.execPath, [join(baseDir, "dist/jobs/tick.js"), "--mode=periodic"], {
        env: {
          PATH: process.env.PATH ?? "",
          FOOTBALL_ENVIRONMENT: "prod",
          FOOTBALL_REPOSITORY_BACKEND: "postgres",
        },
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT_MS,
      });
      expect(manualTick.status).toBe(1);
      expect(manualTick.stdout).toContain('"event":"jobs_tick_error"');

      const unknownCheckArg = spawnSync(process.execPath, [join(baseDir, "scripts/main-release-check.mjs"), "--bogus"], {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT_MS,
      });
      expect(unknownCheckArg.status).toBe(2);
      expect(unknownCheckArg.stdout).toBe("");
      expect(parseSingleJsonLine(unknownCheckArg.stderr)).toMatchObject({ error_code: "INVALID_ARGUMENTS" });
    }
  });

  it("watchdog rejects role mismatch and falls back safely when dist module is missing", () => {
    const mismatch = spawnSync(process.execPath, [join(currentRoot, "scripts/ops-watchdog.mjs")], {
      env: { PATH: process.env.PATH ?? "", FOOTBALL_LOG_SERVICE: "api", FOOTBALL_DATABASE_URL: "postgres://user:secret@db/f" },
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    });
    expect(mismatch.status).toBe(1);
    const mismatchRecord = parseSingleJsonLine(mismatch.stderr);
    expect(mismatchRecord).toMatchObject({ service: "football-watchdog", event: "watchdog_startup_error", error_code: "INVALID_LOG_SERVICE" });
    expect(mismatch.stderr).not.toContain("secret");

    // 无 dist 的发布目录：动态导入失败走脱敏 stderr，并继续原检查（缺数据库配置时以原错误失败）。
    const scriptsOnly = makeTempDir("football-main-scripts-only-");
    mkdirSync(join(scriptsOnly, "scripts"), { recursive: true });
    for (const script of ["ops-watchdog.mjs", "periodic-schedule.mjs"]) {
      copyFileSync(join(ROOT, "scripts", script), join(scriptsOnly, "scripts", script));
    }
    const fallback = spawnSync(process.execPath, [join(scriptsOnly, "scripts/ops-watchdog.mjs")], {
      env: { PATH: process.env.PATH ?? "", FOOTBALL_LOG_SERVICE: "watchdog" },
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    });
    expect(fallback.status).toBe(1);
    const events = fallback.stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((entry) => entry.event)).toContain("watchdog_logging_init_failed");
    expect(events.map((entry) => entry.event)).toContain("watchdog_run_error");
    expect(fallback.stderr).not.toContain("/home/football");
  });
});
