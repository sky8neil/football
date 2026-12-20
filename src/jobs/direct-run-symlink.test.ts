import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");

describe("isDirectRun symlink support", () => {
  let tmpDir: string;
  let symlinkRoot: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(`${tmpdir()}/football-symlink-test-`);
    symlinkRoot = `${tmpDir}/current`;
    symlinkSync(REPO_ROOT, symlinkRoot, "dir");
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("runs gateway http entrypoint when invoked through a symlink", () => {
    const result = spawnSync(
      process.execPath,
      [`${symlinkRoot}/dist/gateway/http.js`],
      {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("gateway_startup_error");
  });

  it("runs jobs worker entrypoint when invoked through a symlink", () => {
    const result = spawnSync(
      process.execPath,
      [`${symlinkRoot}/dist/jobs/worker.js`],
      {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it("runs jobs tick entrypoint when invoked through a symlink", () => {
    const result = spawnSync(
      process.execPath,
      [`${symlinkRoot}/dist/jobs/tick.js`, "--mode=invalid"],
      {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("jobs_tick_error");
  });
});
