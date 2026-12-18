import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_LOG_CLEANUP_ROOTS, main, parseLogCleanupScope, runLogCleanup } from "./log-cleanup.js";
import { LOG_SERVICE_DIR } from "../shared/service-logging.js";

const DIRS: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-cleanup-"));
  DIRS.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("log cleanup CLI", () => {
  it("returns zero silently when no cleanup errors occur", async () => {
    const dir = tempDir();
    const chunks: string[] = [];
    const code = await main([], {
      roots: [{ service: "collector", dir }],
      now: new Date("2026-12-28T08:30:45.123Z"),
      stderr: { write: (chunk: string) => chunks.push(chunk) },
    });
    expect(code).toBe(0);
    expect(chunks).toEqual([]);
  });

  it("returns non-zero and identifies the service when a cleanup root is unreadable", async () => {
    const dir = tempDir();
    const badRoot = join(dir, "not-a-directory");
    writeFileSync(badRoot, "x");
    const chunks: string[] = [];
    const code = await main([], {
      roots: [{ service: "relay", dir: badRoot }],
      now: new Date("2026-12-28T08:30:45.123Z"),
      stderr: { write: (chunk: string) => chunks.push(chunk) },
    });
    expect(code).toBe(1);
    expect(chunks).toHaveLength(1);
    const record = JSON.parse(chunks[0]!.trim()) as Record<string, unknown>;
    expect(record).toMatchObject({
      timestamp: "2026-12-28T08:30:45.123Z",
      level: "error",
      service: "football-relay",
      event: "log_cleanup_error",
      dir: badRoot,
    });
  });

  it("summarizes multiple roots without stopping after one failure", async () => {
    const dir = tempDir();
    const badRoot = join(dir, "file");
    writeFileSync(badRoot, "x");
    const goodRoot = tempDir();
    const summary = await runLogCleanup({
      roots: [
        { service: "collector", dir: badRoot },
        { service: "relay", dir: goodRoot },
      ],
      now: new Date("2026-12-28T08:30:45.123Z"),
    });
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]?.service).toBe("collector");
    expect(summary.roots).toHaveLength(1);
    expect(summary.roots[0]?.service).toBe("relay");
  });

  it("rejects unexpected CLI arguments in unit mode without touching dist", async () => {
    const dir = tempDir();
    await expect(main(["--bogus"], { roots: [{ service: "collector", dir }] })).rejects.toThrow("unexpected arguments: --bogus");
  });

  it("supports explicit --scope=main for A five role directories and rejects unknown scopes", async () => {
    expect(parseLogCleanupScope([])).toBe("collector_relay");
    expect(parseLogCleanupScope(["--scope=main"])).toBe("main");
    expect(() => parseLogCleanupScope(["--scope=all"])).toThrow("unexpected arguments");
    expect(() => parseLogCleanupScope(["--scope=main", "extra"])).toThrow("unexpected arguments");
    expect(MAIN_LOG_CLEANUP_ROOTS).toEqual([
      { service: "api", dir: LOG_SERVICE_DIR.api },
      { service: "worker", dir: LOG_SERVICE_DIR.worker },
      { service: "ops", dir: LOG_SERVICE_DIR.ops },
      { service: "periodic", dir: LOG_SERVICE_DIR.periodic },
      { service: "watchdog", dir: LOG_SERVICE_DIR.watchdog },
    ]);
    const dir = tempDir();
    const chunks: string[] = [];
    const code = await main(["--scope=main"], {
      roots: [{ service: "api", dir }],
      now: new Date("2026-12-28T08:30:45.123Z"),
      stderr: { write: (chunk) => chunks.push(chunk) },
    });
    expect(code).toBe(0);
    expect(chunks).toEqual([]);
  });
});
