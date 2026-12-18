import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";

const faultState = vi.hoisted(() => ({
  corruptOpenError: null as NodeJS.ErrnoException | null,
  corruptWriteMode: "normal" as "normal" | "partial_then_ok" | "zero_short_write" | "enospc",
  corruptSyncError: null as NodeJS.ErrnoException | null,
  corruptCloseError: null as NodeJS.ErrnoException | null,
  sourceSyncError: null as NodeJS.ErrnoException | null,
  swapBeforeUnlink: null as { path: string; replacementContent: string } | null,
  corruptWriteCalls: 0,
}));

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const targetPath = String(args[0]);
      const isCorrupt = targetPath.includes(".corrupt-");
      if (isCorrupt && faultState.corruptOpenError !== null) {
        throw faultState.corruptOpenError;
      }
      const handle = await actual.open(...args);
      if (isCorrupt) {
        const origWrite = handle.write.bind(handle);
        const origSync = handle.sync.bind(handle);
        const origClose = handle.close.bind(handle);
        return new Proxy(handle, {
          get(target, prop, receiver) {
            if (prop === "write") {
              return async (buf: Uint8Array, offset?: number, length?: number, position?: number | null) => {
                faultState.corruptWriteCalls += 1;
                if (faultState.corruptWriteMode === "enospc") {
                  throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
                }
                if (faultState.corruptWriteMode === "zero_short_write") {
                  return { bytesWritten: 0, buffer: buf };
                }
                if (faultState.corruptWriteMode === "partial_then_ok" && faultState.corruptWriteCalls === 1 && (length ?? buf.length) > 3) {
                  return origWrite(buf, offset ?? 0, 3, position ?? 0);
                }
                return origWrite(buf, offset ?? 0, length ?? buf.length, position ?? 0);
              };
            }
            if (prop === "sync") {
              return async () => {
                if (faultState.corruptSyncError !== null) throw faultState.corruptSyncError;
                return origSync();
              };
            }
            if (prop === "close") {
              return async () => {
                if (faultState.corruptCloseError !== null) {
                  await origClose().catch(() => undefined);
                  throw faultState.corruptCloseError;
                }
                return origClose();
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      }
      if (targetPath.endsWith(".log") && !targetPath.includes(".corrupt-")) {
        const origSync = handle.sync.bind(handle);
        return new Proxy(handle, {
          get(target, prop, receiver) {
            if (prop === "sync") {
              return async () => {
                if (faultState.sourceSyncError !== null) throw faultState.sourceSyncError;
                return origSync();
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      }
      return handle;
    },
    link: async (...args: Parameters<typeof actual.link>) => {
      await actual.link(...args);
      const destPath = String(args[1]);
      if (faultState.swapBeforeUnlink !== null && destPath.endsWith(".log.gz") && !destPath.includes(".conflict-")) {
        const swap = faultState.swapBeforeUnlink;
        faultState.swapBeforeUnlink = null;
        await actual.unlink(swap.path);
        await actual.writeFile(swap.path, swap.replacementContent, { mode: 0o640 });
      }
    },
    unlink: actual.unlink,
  };
});

import { compactLogTimestamp, createServiceLogger, type ServiceLogger } from "./service-logging.js";

const DIRS: string[] = [];
const LOGGERS: ServiceLogger[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-log-faults-"));
  DIRS.push(dir);
  return dir;
}

function resetFaults(): void {
  faultState.corruptOpenError = null;
  faultState.corruptWriteMode = "normal";
  faultState.corruptSyncError = null;
  faultState.corruptCloseError = null;
  faultState.sourceSyncError = null;
  faultState.swapBeforeUnlink = null;
  faultState.corruptWriteCalls = 0;
}

function readLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function activeFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => /^football-(?:collector|relay)_\d{8}T\d{9}Z_\d{6}\.log$/.test(name));
}

afterEach(async () => {
  resetFaults();
  for (const logger of LOGGERS.splice(0)) {
    await logger.close().catch(() => undefined);
  }
  for (const dir of DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("UL-08 residual isolation fault injection & UL-06 swap guard", () => {
  const fixedNow = new Date("2026-12-18T08:30:45.123Z");
  const created = compactLogTimestamp(fixedNow);
  const completeLine = JSON.stringify({
    timestamp: "2026-12-18T08:30:45.123Z",
    level: "info",
    service: "football-collector",
    node: "B",
    build: "b",
    event: "before_crash",
  });

  async function setupDamagedActive(): Promise<{ dir: string; activeName: string; originalContent: string }> {
    const dir = tempDir();
    const activeName = `football-collector_${created}_000001.log`;
    const originalContent = `${completeLine}\nfragment`;
    writeFileSync(join(dir, activeName), originalContent, { mode: 0o640 });
    return { dir, activeName, originalContent };
  }

  it("preserves original active file on disk-full (ENOSPC), zero-byte short write, sync failure, and close failure, then recovers cleanly", async () => {
    const scenarios = [
      ["ENOSPC on corrupt write", () => { faultState.corruptWriteMode = "enospc"; }],
      ["0-byte short write on corrupt write", () => { faultState.corruptWriteMode = "zero_short_write"; }],
      ["EIO on corrupt sync", () => { faultState.corruptSyncError = Object.assign(new Error("sync io error"), { code: "EIO" }); }],
      ["EIO on corrupt close", () => { faultState.corruptCloseError = Object.assign(new Error("close io error"), { code: "EIO" }); }],
    ] as const;

    for (const [label, inject] of scenarios) {
      resetFaults();
      const { dir, activeName, originalContent } = await setupDamagedActive();
      inject();
      const stderrChunks: string[] = [];
      const logger = await createServiceLogger({
        service: "collector",
        dir,
        node: "B",
        build: "b",
        now: () => fixedNow,
        stderr: { write: (chunk: string) => stderrChunks.push(chunk) },
      });
      LOGGERS.push(logger);
      logger.log({ event: "new_after_fault" });
      await logger.flush();

      // Original file bytes completely untouched; no leftover corrupt file; new record goes to new active file
      expect(readFileSync(join(dir, activeName), "utf8"), label).toBe(originalContent);
      expect(readdirSync(dir).filter((name) => name.includes(".corrupt-")), label).toEqual([]);
      const newActives = activeFiles(dir).filter((name) => name !== activeName);
      expect(newActives, label).toHaveLength(1);
      const newLines = readLines(join(dir, newActives[0]!));
      expect(newLines.some((line) => line.event === "log_residual_isolated"), label).toBe(false);
      expect(newLines.some((line) => line.event === "log_residual_isolate_failed"), label).toBe(true);
      expect(newLines.some((line) => line.event === "new_after_fault"), label).toBe(true);
      expect(stderrChunks.some((chunk) => chunk.includes("log_residual_isolate_failed")), label).toBe(true);
      await logger.close();

      // Recover after fault clears -> restarts and isolates fragment byte-for-byte
      resetFaults();
      const recovered = await createServiceLogger({
        service: "collector",
        dir,
        node: "B",
        build: "b",
        now: () => new Date("2026-12-18T08:31:00.000Z"),
      });
      LOGGERS.push(recovered);
      await recovered.flush();
      await recovered.close();
      const seq1Files = readdirSync(dir).filter(
        (name) => name.startsWith(`football-collector_${created}_000001`) && !name.includes(".corrupt-"),
      );
      expect(seq1Files, label).toHaveLength(1);
      const seq1Path = join(dir, seq1Files[0]!);
      const seq1Content = seq1Files[0]!.endsWith(".gz")
        ? gunzipSync(readFileSync(seq1Path)).toString("utf8")
        : readFileSync(seq1Path, "utf8");
      expect(seq1Content, label).toBe(`${completeLine}\n`);
      const corrupts = readdirSync(dir).filter((name) => name.includes(".corrupt-"));
      expect(corrupts, label).toHaveLength(1);
      expect(readFileSync(join(dir, corrupts[0]!), "utf8"), label).toBe("fragment");
    }
  });

  it("handles recoverable partial short writes when writing corrupt fragment", async () => {
    const { dir, activeName } = await setupDamagedActive();
    faultState.corruptWriteMode = "partial_then_ok";
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => fixedNow,
    });
    LOGGERS.push(logger);
    await logger.flush();

    expect(faultState.corruptWriteCalls).toBeGreaterThanOrEqual(2);
    const lines = readLines(join(dir, activeName));
    expect(lines[0]).toEqual(JSON.parse(completeLine));
    expect(lines[1]?.event).toBe("log_residual_isolated");
    const corrupts = readdirSync(dir).filter((name) => name.includes(".corrupt-"));
    expect(corrupts).toHaveLength(1);
    expect(readFileSync(join(dir, corrupts[0]!), "utf8")).toBe("fragment");
  });

  it("does not emit log_residual_isolated when source sync fails after truncation", async () => {
    const { dir, activeName } = await setupDamagedActive();
    faultState.sourceSyncError = Object.assign(new Error("source sync failed"), { code: "EIO" });
    const stderrChunks: string[] = [];
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => fixedNow,
      stderr: { write: (chunk: string) => stderrChunks.push(chunk) },
    });
    LOGGERS.push(logger);
    logger.log({ event: "after_source_sync_fail" });
    await logger.flush();

    const newActives = activeFiles(dir).filter((name) => name !== activeName);
    expect(newActives).toHaveLength(1);
    const newLines = readLines(join(dir, newActives[0]!));
    expect(newLines.some((line) => line.event === "log_residual_isolated")).toBe(false);
    expect(newLines.some((line) => line.event === "log_residual_isolate_failed")).toBe(true);
    expect(existsSync(join(dir, activeName))).toBe(true);
    void mkdirSync;
  });

  it("UL-06 refuses to unlink source if path inode changed after compression", async () => {
    const dir = tempDir();
    const pendingName = "football-collector_20261218T083045123Z_000001_end-20261218T090001456Z.log";
    const pendingPath = join(dir, pendingName);
    writeFileSync(pendingPath, '{"event":"original_source"}\n', { mode: 0o640 });
    faultState.swapBeforeUnlink = {
      path: pendingPath,
      replacementContent: '{"event":"replaced_file_keep_me"}\n',
    };

    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T09:10:00.000Z"),
      stderr: { write: () => undefined },
    });
    LOGGERS.push(logger);
    const start = Date.now();
    while (!existsSync(`${pendingPath}.gz`) && Date.now() - start < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    await logger.flush();

    expect(existsSync(`${pendingPath}.gz`)).toBe(true);
    expect(existsSync(pendingPath)).toBe(true);
    expect(readFileSync(pendingPath, "utf8")).toBe('{"event":"replaced_file_keep_me"}\n');
  });
});
