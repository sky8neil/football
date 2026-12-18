import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateMainMode, runMainModeCheck } from "./main-mode-check.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = [];
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capture() {
  const chunks = [];
  return { chunks, stream: { write: (chunk) => chunks.push(chunk) } };
}

describe("main mode check (MA-01)", () => {
  it("allows only exact production and blocks missing/rehearsal/invalid with sanitized reason", () => {
    expect(evaluateMainMode({ FOOTBALL_MAIN_MODE: "production" })).toMatchObject({ allowed: true, mode: "production" });
    for (const value of [undefined, "", "rehearsal", "prod", "Production"]) {
      const env = value === undefined ? {} : { FOOTBALL_MAIN_MODE: value };
      const result = evaluateMainMode(env);
      expect(result.allowed).toBe(false);
      expect(result.reason).not.toBeNull();
    }
    expect(evaluateMainMode({ FOOTBALL_MAIN_MODE: " production " }).allowed).toBe(true);

    const ok = capture();
    expect(runMainModeCheck({ FOOTBALL_MAIN_MODE: "production" }, ok.stream)).toBe(0);
    expect(ok.chunks).toEqual([]);

    const rehearsal = capture();
    expect(runMainModeCheck({ FOOTBALL_MAIN_MODE: "rehearsal" }, rehearsal.stream)).toBe(1);
    const record = JSON.parse(rehearsal.chunks[0].trim());
    expect(record).toMatchObject({
      level: "warn",
      service: "football-main-mode-check",
      event: "main_mode_blocked",
      reason: "main_mode_rehearsal",
    });

    const missing = capture();
    expect(runMainModeCheck({}, missing.stream)).toBe(1);
    expect(JSON.parse(missing.chunks[0].trim()).reason).toBe("main_mode_missing");

    const invalid = capture();
    expect(runMainModeCheck({ FOOTBALL_MAIN_MODE: "secret-value-should-not-appear" }, invalid.stream)).toBe(1);
    const invalidRecord = JSON.parse(invalid.chunks[0].trim());
    expect(invalidRecord.reason).toBe("main_mode_invalid");
    expect(invalid.chunks.join("")).not.toContain("secret-value-should-not-appear");
  });

  it("works when invoked through a current symlink, fails closed and rejects arguments", () => {
    const base = mkdtempSync(join(tmpdir(), "football-mode-check-"));
    DIRS.push(base);
    const current = join(base, "current");
    symlinkSync(ROOT, current);
    const script = join(current, "scripts/main-mode-check.mjs");
    const cleanEnv = { PATH: process.env.PATH ?? "" };

    const production = spawnSync(process.execPath, [script], {
      env: { ...cleanEnv, FOOTBALL_MAIN_MODE: "production" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(production.status).toBe(0);
    expect(production.stdout).toBe("");
    expect(production.stderr).toBe("");

    const rehearsal = spawnSync(process.execPath, [script], {
      env: { ...cleanEnv, FOOTBALL_MAIN_MODE: "rehearsal" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(rehearsal.status).toBe(1);
    expect(JSON.parse(rehearsal.stderr.trim()).reason).toBe("main_mode_rehearsal");

    const missing = spawnSync(process.execPath, [script], {
      env: cleanEnv,
      encoding: "utf8",
      timeout: 5000,
    });
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stderr.trim()).reason).toBe("main_mode_missing");

    const badArg = spawnSync(process.execPath, [script, "--bogus"], {
      env: { ...cleanEnv, FOOTBALL_MAIN_MODE: "production" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(badArg.status).toBe(1);
    expect(JSON.parse(badArg.stderr.trim()).event).toBe("main_mode_check_error");
  });
});
