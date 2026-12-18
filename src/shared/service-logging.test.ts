import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LOG_FILE_MODE,
  compactLogTimestamp,
  createServiceLogger,
  formatSafeStartupFailure,
  type ServiceLogger,
} from "./service-logging.js";
import { runLogCleanup } from "../ops/log-cleanup.js";

const DIRS: string[] = [];
const LOGGERS: ServiceLogger[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "football-log-"));
  DIRS.push(dir);
  return dir;
}

async function makeLogger(
  options: Partial<Parameters<typeof createServiceLogger>[0]> & Pick<Parameters<typeof createServiceLogger>[0], "service">,
): Promise<ServiceLogger> {
  const logger = await createServiceLogger({ dir: tempDir(), node: "B", build: "build-20261218", ...options });
  LOGGERS.push(logger);
  return logger;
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

function archiveFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => /^football-(?:collector|relay)_\d{8}T\d{9}Z_\d{6}_end-\d{8}T\d{9}Z\.log\.gz$/.test(name));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const logger of LOGGERS.splice(0)) {
    await logger.close().catch(() => undefined);
  }
  for (const dir of DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("shared service logger", () => {
  it("emits shared JSON fields, filters debug in info mode and sanitizes secrets/URLs/headers", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "build-1",
      env: { FOOTBALL_LOG_LEVEL: "info" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
      secrets: ["collector-secret-token"],
    });
    LOGGERS.push(logger);
    logger.log({
      level: "debug",
      event: "collector_route",
      request_id: "req-debug",
      path: "/internal/v1/fixtures",
    });
    logger.log({
      level: "info",
      event: "collector_request",
      request_id: "req-1",
      attempt_id: "att-1",
      provider: "fd",
      source_id: "fd",
      elapsed_ms: 42,
      status: 200,
      message: "Bearer abc.def token=collector-secret-token https://api.example.com/x?api_key=leak user@example.com",
      headers: { Authorization: "Bearer hidden" },
      body: "raw-response-body",
      notification: "alert body",
    });
    await logger.flush();

    expect(statSync(dir).mode & 0o777).toBe(0o750);
    expect(activeFiles(dir)).toHaveLength(1);
    const active = join(dir, activeFiles(dir)[0]!);
    expect(statSync(active).mode & 0o777).toBe(LOG_FILE_MODE);
    const lines = readLines(active);
    expect(lines).toHaveLength(1);
    const record = lines[0]!;
    expect(record).toMatchObject({
      timestamp: "2026-12-18T08:30:45.123Z",
      level: "info",
      service: "football-collector",
      node: "B",
      build: "build-1",
      event: "collector_request",
      request_id: "req-1",
      attempt_id: "att-1",
      source_id: "fd",
      elapsed_ms: 42,
      status: 200,
    });
    expect(record).not.toHaveProperty("headers");
    expect(record).not.toHaveProperty("body");
    expect(record).not.toHaveProperty("notification");
    expect(String(record.message)).not.toContain("collector-secret-token");
    expect(String(record.message)).not.toContain("api_key=leak");
    expect(String(record.message)).not.toContain("abc.def");
    expect(String(record.message)).not.toContain("user@example.com");
    expect(String(record.message)).not.toContain("?");
  });

  it("supports debug mode, falls back to info for invalid level and warns once", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "relay",
      dir,
      node: "B",
      build: "build-2",
      env: { FOOTBALL_LOG_LEVEL: "verbose" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    LOGGERS.push(logger);
    logger.log({ level: "debug", event: "relay_probe", ok: true });
    await logger.flush();
    const files = activeFiles(dir);
    expect(files).toHaveLength(1);
    const lines = readLines(join(dir, files[0]!));
    expect(lines.filter((line) => line.event === "logging_level_invalid")).toHaveLength(1);
    expect(lines.filter((line) => line.event === "relay_probe")).toHaveLength(0);

    const debugDir = tempDir();
    const debugLogger = await createServiceLogger({
      service: "relay",
      dir: debugDir,
      node: "B",
      build: "build-2",
      env: { FOOTBALL_LOG_LEVEL: "DEBUG" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    LOGGERS.push(debugLogger);
    debugLogger.log({ level: "debug", event: "relay_probe", ok: true, elapsed_ms: 12 });
    debugLogger.log({ level: "info", event: "relay_a_recovered" });
    await debugLogger.flush();
    const debugLines = readLines(join(debugDir, activeFiles(debugDir)[0]!));
    expect(debugLines.map((line) => line.event)).toEqual(["relay_probe", "relay_a_recovered"]);
  });

  it("rotates at exactly 10MB-style byte boundary, gzips atomically and continues with a new sequence", async () => {
    const dir = tempDir();
    let now = new Date("2026-12-18T08:30:45.123Z");
    const firstLogger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "build-3",
      now: () => now,
      maxBytes: 1000,
      secrets: ["token-123"],
    });
    firstLogger.log({ event: "probe", message: "a".repeat(10) });
    await firstLogger.flush();
    const firstFile = join(dir, activeFiles(dir)[0]!);
    const lineBytes = statSync(firstFile).size;
    await firstLogger.close();
    rmSync(firstFile);

    // Recreate with the exact threshold = two serialized records.
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "build-3",
      now: () => now,
      maxBytes: lineBytes * 2,
    });
    LOGGERS.push(logger);
    logger.log({ event: "probe", message: "a".repeat(10) });
    logger.log({ event: "probe", message: "a".repeat(10) });
    await logger.flush();
    await waitFor(() => archiveFiles(dir).length === 1);
    expect(activeFiles(dir)).toHaveLength(0);
    const archive = join(dir, archiveFiles(dir)[0]!);
    const uncompressed = gunzipSync(readFileSync(archive)).toString("utf8");
    const archiveLines = uncompressed.trimEnd().split("\n");
    expect(archiveLines).toHaveLength(2);
    expect(archiveLines.every((line) => JSON.parse(line).event === "probe")).toBe(true);
    expect(statSync(archive).mode & 0o777).toBe(LOG_FILE_MODE);
    expect(existsSync(archive.replace(/\.gz$/, ""))).toBe(false);

    now = new Date("2026-12-18T08:30:45.124Z");
    logger.log({ event: "probe", message: "after-rotate" });
    await logger.flush();
    const actives = activeFiles(dir);
    expect(actives).toHaveLength(1);
    expect(actives[0]).not.toBe(archiveFiles(dir)[0]!.replace(/\.gz$/, ""));
    const restarted = readLines(join(dir, actives[0]!));
    expect(restarted).toHaveLength(1);
    expect(restarted[0]!.event).toBe("probe");
  });

  it("handles same-millisecond splits and restarts without overwriting, and resumes an unfilled file", async () => {
    const dir = tempDir();
    const fixedNow = new Date("2026-12-18T08:30:45.123Z");
    const first = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => fixedNow,
      maxBytes: 380,
    });
    LOGGERS.push(first);
    for (let index = 0; index < 6; index += 1) {
      first.log({ event: "probe", message: "x".repeat(40) });
    }
    await first.flush();
    await waitFor(() => archiveFiles(dir).length >= 2);
    const archivedNames = archiveFiles(dir);
    expect(new Set(archivedNames.map((name) => name.split("_")[2])).size).toBeGreaterThanOrEqual(2);
    await first.close();

    const resumeDir = tempDir();
    const resumeFirst = await createServiceLogger({
      service: "collector",
      dir: resumeDir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T08:30:45.123Z"),
      maxBytes: 10_000,
    });
    LOGGERS.push(resumeFirst);
    resumeFirst.log({ event: "before_restart" });
    await resumeFirst.flush();
    const resumeName = activeFiles(resumeDir)[0]!;
    const beforeSize = statSync(join(resumeDir, resumeName)).size;
    await resumeFirst.close();

    const resumeSecond = await createServiceLogger({
      service: "collector",
      dir: resumeDir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T08:31:00.000Z"),
      maxBytes: 10_000,
    });
    LOGGERS.push(resumeSecond);
    resumeSecond.log({ event: "after_restart" });
    await resumeSecond.flush();
    expect(activeFiles(resumeDir)).toEqual([resumeName]);
    expect(statSync(join(resumeDir, resumeName)).size).toBeGreaterThan(beforeSize);
    expect(readLines(join(resumeDir, resumeName)).map((line) => line.event)).toEqual(["before_restart", "after_restart"]);
  });

  it("resumes an unfilled active file from disk bytes and isolates a trailing partial line", async () => {
    const dir = tempDir();
    const created = compactLogTimestamp(new Date("2026-12-18T08:30:45.123Z"));
    const activeName = `football-collector_${created}_000001.log`;
    const completeLine = JSON.stringify({
      timestamp: "2026-12-18T08:30:45.123Z",
      level: "info",
      service: "football-collector",
      node: "B",
      build: "b",
      event: "before_crash",
    });
    writeFileSync(join(dir, activeName), `${completeLine}\n{"broken":`, { mode: 0o640 });

    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T08:31:00.000Z"),
    });
    LOGGERS.push(logger);
    logger.log({ event: "after_restart" });
    await logger.flush();
    const lines = readLines(join(dir, activeName));
    expect(lines.map((line) => line.event)).toEqual(["before_crash", "log_residual_isolated", "after_restart"]);
    const corrupt = readdirSync(dir).filter((name) => name.includes(".corrupt-"));
    expect(corrupt).toHaveLength(1);
    expect(readFileSync(join(dir, corrupt[0]!), "utf8")).toBe('{"broken":');
    expect(readLines(join(dir, activeName))).toHaveLength(3);
  });

  it("recovers pending archives/temp files and verifies an existing valid archive before deleting its source", async () => {
    const dir = tempDir();
    const pendingName = "football-collector_20261218T083045123Z_000001_end-20261218T090001456Z.log";
    const validName = "football-collector_20261218T083045124Z_000001_end-20261218T090001457Z.log";
    writeFileSync(join(dir, pendingName), '{"event":"pending"}\n', { mode: 0o640 });
    writeFileSync(join(dir, `${pendingName}.gz.tmp-ignored`), "temp", { mode: 0o640 });
    writeFileSync(join(dir, `.${validName}.gz.1-abc.tmp`), "temp", { mode: 0o640 });
    writeFileSync(join(dir, validName), '{"event":"valid"}\n', { mode: 0o640 });
    writeFileSync(join(dir, `${validName}.gz`), gzipSync(Buffer.from('{"event":"valid"}\n')), { mode: 0o640 });

    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T09:10:00.000Z"),
      compressionBackoffMs: 10,
    });
    LOGGERS.push(logger);
    await logger.flush();
    await waitFor(() => existsSync(join(dir, `${pendingName}.gz`)) && !existsSync(join(dir, pendingName)));
    expect(readFileSync(join(dir, `${pendingName}.gz`))).toEqual(gzipSync(Buffer.from('{"event":"pending"}\n')));
    expect(existsSync(join(dir, validName))).toBe(false);
    expect(existsSync(join(dir, `${validName}.gz`))).toBe(true);
    expect(existsSync(join(dir, `.${validName}.gz.1-abc.tmp`))).toBe(false);
    expect(existsSync(join(dir, `${pendingName}.gz.tmp-ignored`))).toBe(false);
  });

  it("limits a single oversized record to maxRecordBytes with valid JSON and truncation marker", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T08:30:45.123Z"),
      maxRecordBytes: 512,
    });
    LOGGERS.push(logger);
    logger.log({
      level: "info",
      event: "collector_request",
      request_id: "req-big",
      message: "m".repeat(5000),
      hint: "h".repeat(500),
      path: "/internal/v1/fixtures",
      elapsed_ms: 12,
    });
    await logger.flush();
    const active = join(dir, activeFiles(dir)[0]!);
    const rawLine = readFileSync(active, "utf8").trimEnd();
    expect(Buffer.byteLength(rawLine, "utf8")).toBeLessThanOrEqual(512);
    const record = JSON.parse(rawLine) as Record<string, unknown>;
    expect(record.truncated).toBe(true);
    expect(record.event).toBe("collector_request");
    expect(record.request_id).toBe("req-big");
    expect(record.service).toBe("football-collector");
  });

  it("bounds the queue, prefers dropping debug, and reports the gap after recovery", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "relay",
      dir,
      node: "B",
      build: "b",
      env: { FOOTBALL_LOG_LEVEL: "debug" },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
      queueMaxRecords: 2,
      queueMaxBytes: 2048,
      stderr: { write: () => undefined },
    });
    LOGGERS.push(logger);
    for (let index = 0; index < 8; index += 1) {
      logger.log({ level: "debug", event: "relay_probe", message: `d${index}` });
    }
    logger.log({ level: "error", event: "relay_probe_error", message: "important" });
    await logger.flush();
    const stats = logger.getStats();
    expect(stats.dropped_total).toBeGreaterThan(0);
    expect(stats.dropped_debug).toBeGreaterThan(0);
    const lines = readLines(join(dir, activeFiles(dir)[0]!));
    expect(lines.some((line) => line.event === "relay_probe_error")).toBe(true);
    const gap = lines.find((line) => line.event === "log_gap");
    expect(gap).toBeDefined();
    expect(gap?.dropped_total).toBeGreaterThan(0);
  });

  it("writes a safe timestamped stderr summary when the log directory cannot be initialized", async () => {
    const dir = tempDir();
    const notADir = join(dir, "file-not-dir");
    writeFileSync(notADir, "x");
    const chunks: string[] = [];
    const logger = await createServiceLogger({
      service: "collector",
      dir: notADir,
      node: "B",
      build: "b",
      env: { COLLECTOR_AUTH_TOKEN: "very-secret-token" },
      stderr: { write: (chunk: string) => chunks.push(chunk) },
      now: () => new Date("2026-12-18T08:30:45.123Z"),
    });
    LOGGERS.push(logger);
    logger.log({ level: "error", event: "collector_startup_error", message: "Bearer very-secret-token failed" });
    await logger.flush();
    expect(chunks.length).toBeGreaterThan(0);
    const summary = JSON.parse(chunks[0]!.trim()) as Record<string, unknown>;
    expect(summary.timestamp).toBe("2026-12-18T08:30:45.123Z");
    expect(summary.event).toBe("log_init_failed");
    expect(chunks.join("")).not.toContain("very-secret-token");
  });

  it("recovers after the log directory becomes available and reports the dropped gap", async () => {
    const dir = tempDir();
    const logDir = join(dir, "logs");
    writeFileSync(logDir, "not-a-directory");
    let now = new Date("2026-12-18T08:30:45.123Z");
    const chunks: string[] = [];
    const logger = await createServiceLogger({
      service: "collector",
      dir: logDir,
      node: "B",
      build: "b",
      now: () => now,
      stderr: { write: (chunk: string) => chunks.push(chunk) },
    });
    LOGGERS.push(logger);
    logger.log({ level: "info", event: "while_broken" });
    await logger.flush();
    expect(logger.getStats().dropped_other).toBeGreaterThan(0);
    expect(chunks.some((chunk) => chunk.includes("log_init_failed"))).toBe(true);

    rmSync(logDir);
    mkdirSync(logDir, { mode: 0o750 });
    now = new Date("2026-12-18T08:31:00.000Z");
    logger.log({ level: "info", event: "after_recovery" });
    await logger.flush();
    const lines = readLines(join(logDir, activeFiles(logDir)[0]!));
    expect(lines.some((line) => line.event === "after_recovery")).toBe(true);
    expect(lines.some((line) => line.event === "log_gap")).toBe(true);
    expect(lines[0]?.timestamp).toBe("2026-12-18T08:31:00.000Z");
  });

  it("keeps the pending source when compression fails and retries with backoff", async () => {
    const dir = tempDir();
    const pendingName = "football-collector_20261218T083045123Z_000001_end-20261218T090001456Z.log";
    const source = join(dir, pendingName);
    writeFileSync(source, "中文记录\n", { mode: 0o640 });
    mkdirSync(`${source}.gz`); // obstacle so gzip publication fails
    const logger = await createServiceLogger({
      service: "collector",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T09:10:00.000Z"),
      compressionBackoffMs: 10,
      stderr: { write: () => undefined },
    });
    LOGGERS.push(logger);
    await waitFor(() => logger.getStats().archive_failures_total >= 1);
    expect(existsSync(source)).toBe(true);
    rmSync(`${source}.gz`, { recursive: true });
    await waitFor(() => existsSync(`${source}.gz`) && !existsSync(source));
    expect(gunzipSync(readFileSync(`${source}.gz`)).toString("utf8")).toBe("中文记录\n");
  });

  it("counts multi-byte UTF-8 bytes and rotates at exact byte boundaries without splitting lines", async () => {
    const dir = tempDir();
    const logger = await createServiceLogger({
      service: "relay",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-18T08:30:45.123Z"),
      maxBytes: 700,
    });
    LOGGERS.push(logger);
    for (let index = 0; index < 12; index += 1) {
      logger.log({ event: "multi_byte", message: `中文记录-${index}-${"多字节".repeat(4)}` });
    }
    await logger.flush();
    const collectLines = () => {
      const records: Array<{ bytes: number; record: Record<string, unknown> }> = [];
      for (const name of readdirSync(dir)) {
        let content: string | null = null;
        if (/^football-relay_\d{8}T\d{9}Z_\d{6}\.log$/.test(name) || /^football-relay_\d{8}T\d{9}Z_\d{6}_end-\d{8}T\d{9}Z\.log$/.test(name)) {
          try { content = readFileSync(join(dir, name), "utf8"); } catch { content = null; }
        } else if (/^football-relay_\d{8}T\d{9}Z_\d{6}_end-\d{8}T\d{9}Z\.log\.gz$/.test(name)) {
          try { content = gunzipSync(readFileSync(join(dir, name))).toString("utf8"); } catch { content = null; }
        }
        if (content === null) continue;
        for (const line of content.split("\n").filter((item) => item.length > 0)) {
          const bytes = Buffer.byteLength(`${line}\n`, "utf8");
          records.push({ bytes, record: JSON.parse(line) as Record<string, unknown> });
        }
      }
      return records;
    };
    await waitFor(() => collectLines().length === 12);
    await logger.close();
    const collected = collectLines();
    for (const item of collected) expect(item.bytes).toBeLessThanOrEqual(700);
    const allRecords = collected.map((item) => item.record);
    expect(allRecords).toHaveLength(12);
    expect(new Set(allRecords.map((record) => record.message)).size).toBe(12);
    expect(allRecords.every((record) => String(record.message).startsWith("中文记录-"))).toBe(true);
  });

  it("formats startup failure safely for stderr", () => {
    const line = formatSafeStartupFailure(
      "relay",
      { NODE_ID: "B", A_READY_TOKEN: "super-secret-token", COLLECTOR_BUILD: "b" },
      new Error("failed Authorization: Bearer super-secret-token https://a.example.com/x?token=super-secret-token"),
      new Date("2026-12-18T08:30:45.123Z"),
    );
    const record = JSON.parse(line) as Record<string, unknown>;
    expect(record).toMatchObject({
      timestamp: "2026-12-18T08:30:45.123Z",
      level: "error",
      service: "football-relay",
      node: "B",
      build: "b",
      event: "relay_startup_error",
    });
    expect(line).not.toContain("super-secret-token");
    expect(line).not.toContain("?");
  });
});

describe("archive cleanup", () => {
  const now = new Date("2026-12-28T08:30:45.123Z");
  const stamp = (date: Date) => compactLogTimestamp(date);
  const archive = (prefix: string, created: Date, end: Date, seq = "000001") =>
    `${prefix}_${stamp(created)}_${seq}_end-${stamp(end)}.log.gz`;

  it("deletes archives aged 240 hours or more by filename end time and protects other files", async () => {
    const dir = tempDir();
    const oldCreated = new Date(now.getTime() - 300 * 3_600_000);
    const at239 = archive("football-collector", oldCreated, new Date(now.getTime() - 239 * 3_600_000));
    const at240 = archive("football-collector", oldCreated, new Date(now.getTime() - 240 * 3_600_000), "000002");
    const at241 = archive("football-collector", oldCreated, new Date(now.getTime() - 241 * 3_600_000), "000003");
    const future = archive("football-collector", oldCreated, new Date(now.getTime() + 3_600_000), "000004");
    const sameDayA = archive("football-collector", oldCreated, new Date(now.getTime() - 23 * 3_600_000), "000005");
    const sameDayB = archive("football-collector", oldCreated, new Date(now.getTime() - 23 * 3_600_000), "000006");
    const active = `football-collector_${stamp(oldCreated)}_000007.log`;
    const temp = `.football-collector_${stamp(oldCreated)}_000008_end-${stamp(oldCreated)}.log.gz.tmp`;
    const other = "notes.log.gz";
    const otherService = archive("football-relay", oldCreated, new Date(now.getTime() - 999 * 3_600_000));
    for (const name of [at239, at240, at241, future, sameDayA, sameDayB, active, temp, other, otherService]) {
      writeFileSync(join(dir, name), name.endsWith(".gz") ? gzipSync(Buffer.from("x\n")) : "x", { mode: 0o640 });
    }
    // mtime deliberately contradicts the filename end timestamp.
    utimesSync(join(dir, at239), new Date(), new Date());
    utimesSync(join(dir, at240), new Date(0), new Date(0));
    const outside = join(tempDir(), "target.log.gz");
    writeFileSync(outside, gzipSync(Buffer.from("outside\n")));
    const symlink = archive("football-collector", oldCreated, new Date(now.getTime() - 500 * 3_600_000), "000009");
    symlinkSync(outside, join(dir, symlink));
    mkdirSync(join(dir, archive("football-collector", oldCreated, new Date(now.getTime() - 500 * 3_600_000), "000010")));

    const result = await runLogCleanup({
      roots: [{ service: "collector", dir }],
      now,
    });
    expect(result.errors).toEqual([]);
    const summary = result.roots[0]!.result;
    expect(existsSync(join(dir, at239))).toBe(true);
    expect(existsSync(join(dir, at240))).toBe(false);
    expect(existsSync(join(dir, at241))).toBe(false);
    expect(existsSync(join(dir, future))).toBe(true);
    expect(existsSync(join(dir, sameDayA))).toBe(true);
    expect(existsSync(join(dir, sameDayB))).toBe(true);
    expect(existsSync(join(dir, active))).toBe(true);
    expect(existsSync(join(dir, temp))).toBe(true);
    expect(existsSync(join(dir, other))).toBe(true);
    expect(existsSync(join(dir, otherService))).toBe(true);
    expect(existsSync(join(dir, symlink))).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(summary.removed).toEqual(expect.arrayContaining([at240, at241]));
    expect(summary.removed).not.toContain(at239);
  });

  it("removes expired archives on logger startup and keeps recent ones", async () => {
    const dir = tempDir();
    const created = new Date("2026-12-18T08:30:45.123Z");
    const expired = archive("football-relay", created, new Date("2026-12-18T09:00:00.000Z"));
    const fresh = archive("football-relay", created, new Date("2026-12-27T09:00:00.000Z"), "000002");
    writeFileSync(join(dir, expired), gzipSync(Buffer.from("old\n")));
    writeFileSync(join(dir, fresh), gzipSync(Buffer.from("new\n")));
    const logger = await createServiceLogger({
      service: "relay",
      dir,
      node: "B",
      build: "b",
      now: () => new Date("2026-12-28T09:00:00.000Z"),
    });
    LOGGERS.push(logger);
    await logger.flush();
    expect(existsSync(join(dir, expired))).toBe(false);
    expect(existsSync(join(dir, fresh))).toBe(true);
  });

  it("cleans across month boundaries using UTC filename timestamps", async () => {
    const dir = tempDir();
    const jan5 = new Date("2027-01-05T12:00:00.000Z");
    const created = new Date("2026-12-20T00:00:00.000Z");
    const exactly240h = archive("football-collector", created, new Date("2026-12-26T12:00:00.000Z"));
    const justUnder = archive("football-collector", created, new Date("2026-12-26T12:00:00.001Z"), "000002");
    writeFileSync(join(dir, exactly240h), gzipSync(Buffer.from("old\n")));
    writeFileSync(join(dir, justUnder), gzipSync(Buffer.from("new\n")));
    const result = await runLogCleanup({
      roots: [{ service: "collector", dir }],
      now: jan5,
    });
    expect(result.errors).toEqual([]);
    expect(existsSync(join(dir, exactly240h))).toBe(false);
    expect(existsSync(join(dir, justUnder))).toBe(true);
  });
});
