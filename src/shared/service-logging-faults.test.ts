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
  linkError: null as { pattern: string; error: NodeJS.ErrnoException } | null,
  unlinkError: null as { pattern: string; error: NodeJS.ErrnoException } | null,
  renameCalls: 0,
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
      const srcPath = String(args[0]);
      const destPath = String(args[1]);
      if (faultState.linkError !== null && (srcPath.includes(faultState.linkError.pattern) || destPath.includes(faultState.linkError.pattern))) {
        throw faultState.linkError.error;
      }
      await actual.link(...args);
      if (faultState.swapBeforeUnlink !== null && destPath.endsWith(".log.gz") && !destPath.includes(".conflict-")) {
        const swap = faultState.swapBeforeUnlink;
        faultState.swapBeforeUnlink = null;
        await actual.unlink(swap.path);
        await actual.writeFile(swap.path, swap.replacementContent, { mode: 0o640 });
      }
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      faultState.renameCalls += 1;
      return actual.rename(...args);
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const targetPath = String(args[0]);
      if (faultState.unlinkError !== null && targetPath.includes(faultState.unlinkError.pattern)) {
        throw faultState.unlinkError.error;
      }
      return actual.unlink(...args);
    },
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
  faultState.linkError = null;
  faultState.unlinkError = null;
  faultState.renameCalls = 0;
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

  it("MA-R04 seals exclusively with link+unlink, bumps sequence preserving created/end on collision, never falls back to rename on EXDEV, and deduplicates shared-inode aliases", async () => {
    const { linkSync, symlinkSync } = await import("node:fs");
    const dir = tempDir();
    const t0 = new Date("2026-12-18T10:00:00.000Z");
    const createdStamp = compactLogTimestamp(t0);
    // 预先占用 seq=000001_end-<createdStamp>.log，强制碰撞递进 seq=000002 且保留相同 created & end 时间戳
    const collidingPending = `football-api_${createdStamp}_000001_end-${createdStamp}.log`;
    writeFileSync(join(dir, collidingPending), '{"event":"keep_existing_pending"}\n', { mode: 0o640 });
    const symlinkCollision = `football-api_${createdStamp}_000002_end-${createdStamp}.log`;
    symlinkSync(join(dir, "nonexistent-target"), join(dir, symlinkCollision));

    const logger = await createServiceLogger({
      service: "api",
      dir,
      node: "A",
      build: "b",
      maxBytes: 120,
      now: () => t0,
      stderr: { write: () => undefined },
    });
    LOGGERS.push(logger);
    const renameBefore = faultState.renameCalls;
    logger.log({ level: "info", event: "api_started", host: "127.0.0.1", port: 8080 });
    logger.log({ level: "info", event: "api_started", host: "127.0.0.1", port: 8081 });
    await logger.flush();
    await logger.close();

    // 原碰撞文件被正常归档（未被 active 内容覆盖），软链接碰撞未被覆写，新日志序号递增且保留创建/结束时间戳
    expect(gunzipSync(readFileSync(join(dir, `${collidingPending}.gz`))).toString("utf8")).toBe('{"event":"keep_existing_pending"}\n');
    expect(faultState.renameCalls).toBe(renameBefore);
    const archivesAndPending = readdirSync(dir).filter((name) => name.startsWith(`football-api_${createdStamp}_`));
    expect(archivesAndPending.some((name) => name.includes(`_000003_end-${createdStamp}.log`))).toBe(true);

    const dirSealCollision = tempDir();
    const tSeal = new Date("2026-12-18T10:30:00.000Z");
    const sealStamp = compactLogTimestamp(tSeal);
    const sealLogger = await createServiceLogger({
      service: "api",
      dir: dirSealCollision,
      node: "A",
      build: "b",
      maxBytes: 120,
      now: () => tSeal,
      stderr: { write: () => undefined },
    });
    LOGGERS.push(sealLogger);
    // 在 000001.log 打开后再落入同名目标与软链接碰撞，验证 sealActive 内部碰撞只递增序号且不覆盖
    const postOpenPending = `football-api_${sealStamp}_000001_end-${sealStamp}.log`;
    writeFileSync(join(dirSealCollision, postOpenPending), '{"event":"existing_after_open"}\n', { mode: 0o640 });
    symlinkSync(join(dirSealCollision, "nonexistent"), join(dirSealCollision, `football-api_${sealStamp}_000002_end-${sealStamp}.log`));
    sealLogger.log({ level: "info", event: "api_started", host: "127.0.0.1", port: 9001 });
    sealLogger.log({ level: "info", event: "api_started", host: "127.0.0.1", port: 9002 });
    await sealLogger.flush();
    await sealLogger.close();
    expect(readFileSync(join(dirSealCollision, postOpenPending), "utf8")).toBe('{"event":"existing_after_open"}\n');
    expect(faultState.renameCalls).toBe(renameBefore);
    expect(readdirSync(dirSealCollision).some((name) => name.includes(`_000003_end-${sealStamp}.log`))).toBe(true);

    // 验证 publishArchiveExclusively 在 EXDEV 下不回退 rename 且不覆盖现有 .log.gz
    const dirExdev = tempDir();
    const pendingExdev = `football-collector_${createdStamp}_000001_end-${createdStamp}.log`;
    const pendingExdevPath = join(dirExdev, pendingExdev);
    writeFileSync(pendingExdevPath, '{"event":"source_exdev"}\n', { mode: 0o640 });
    faultState.linkError = { pattern: ".log.gz", error: Object.assign(new Error("cross-device link"), { code: "EXDEV" }) };
    const exdevLogger = await createServiceLogger({
      service: "collector",
      dir: dirExdev,
      node: "B",
      build: "b",
      now: () => t0,
      stderr: { write: () => undefined },
    });
    LOGGERS.push(exdevLogger);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await exdevLogger.close({ timeoutMs: 200 });
    expect(faultState.renameCalls).toBe(renameBefore);
    expect(existsSync(`${pendingExdevPath}.gz`)).toBe(false);
    expect(existsSync(pendingExdevPath)).toBe(true);

    // 验证 link 与 unlink 之间崩溃（相同 (dev, ino)）以及不同 inode 两份文件在重启恢复时的区分处理
    const dirInode = tempDir();
    const stateFile = join(dirInode, ".football-log-state.json");
    const activeSameInode = `football-api_${createdStamp}_000001.log`;
    const pendingSameInode = `football-api_${createdStamp}_000001_end-${createdStamp}.log`;
    writeFileSync(join(dirInode, activeSameInode), '{"event":"api_started","port":1}\n', { mode: 0o640 });
    linkSync(join(dirInode, activeSameInode), join(dirInode, pendingSameInode));

    const activeDistinct = `football-api_${createdStamp}_000002.log`;
    writeFileSync(join(dirInode, activeDistinct), '{"event":"api_started","port":2}\n', { mode: 0o640 });
    writeFileSync(stateFile, JSON.stringify({ version: 1, status: "dirty", active: activeSameInode, pending: [], updated_at: t0.toISOString() }), { mode: 0o600 });

    const recovered = await createServiceLogger({
      service: "api",
      dir: dirInode,
      node: "A",
      build: "b",
      stateFile,
      now: () => t0,
      stderr: { write: () => undefined },
    });
    LOGGERS.push(recovered);
    await recovered.close();

    // 同 inode 的重复 active 别名已被清理，而 distinct active 文件内容保留且未被当成重复丢失
    expect(existsSync(join(dirInode, activeSameInode))).toBe(false);
    const gzFiles = readdirSync(dirInode).filter((name) => name.endsWith(".log.gz")).map((name) => gunzipSync(readFileSync(join(dirInode, name))).toString("utf8"));
    const allRecoveredText = gzFiles.join("\n") + readdirSync(dirInode).filter((name) => name.endsWith(".log")).map((name) => readFileSync(join(dirInode, name), "utf8")).join("\n");
    expect(allRecoveredText).toContain('"port":1');
    expect(allRecoveredText).toContain('"port":2');
  });
});
