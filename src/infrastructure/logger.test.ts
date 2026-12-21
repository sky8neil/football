import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAppLogger,
  formatBeijingFileTimestamp,
  formatBeijingTimestamp,
  getProcessLogger,
  initProcessLogging,
  parseLogConfig,
  sanitizeLogValue,
} from "./logger.js";
import { createPostgresQueryFn } from "./postgres-document-db.js";
import { startJobsWorker } from "../jobs/worker.js";
import { runJobsTick, type JobsTickHandle } from "../jobs/tick.js";
import type { ApplicationRuntime } from "../runtime/application-runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "football-logger-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("Beijing timestamp formatting", () => {
  it("formats UTC+8 timestamps consistently regardless of TZ=UTC", () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const utcDate = new Date("2026-12-20T09:18:39.123Z");
      expect(formatBeijingTimestamp(utcDate)).toBe("2026-12-20T17:18:39.123+08:00");
      expect(formatBeijingFileTimestamp(utcDate)).toBe("20261220-171839");

      const midnightCross = new Date("2026-12-20T16:30:05.007Z");
      expect(formatBeijingTimestamp(midnightCross)).toBe("2026-12-21T00:30:05.007+08:00");
      expect(formatBeijingFileTimestamp(midnightCross)).toBe("20261221-003005");
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });
});

describe("Log level filtering and config parsing", () => {
  it("filters debug in info mode and emits all 4 levels in debug mode", async () => {
    const infoOut: string[] = [];
    const infoErr: string[] = [];
    const infoLogger = createAppLogger({
      level: "info",
      service: "football-api",
      now: () => new Date("2026-12-20T09:00:00.000Z"),
      stdout: (line) => infoOut.push(line),
      stderr: (line) => infoErr.push(line),
    });

    expect(infoLogger.isDebugEnabled()).toBe(false);
    infoLogger.debug({ event: "d1" });
    infoLogger.info({ event: "i1" });
    infoLogger.warn({ event: "w1" });
    infoLogger.error({ event: "e1" });
    await infoLogger.close();

    expect(infoOut).toHaveLength(1);
    expect(JSON.parse(infoOut[0]!)).toEqual({
      ts: "2026-12-20T17:00:00.000+08:00",
      level: "info",
      service: "football-api",
      event: "i1",
    });
    expect(infoErr).toHaveLength(2);
    expect(JSON.parse(infoErr[0]!).level).toBe("warn");
    expect(JSON.parse(infoErr[1]!).level).toBe("error");

    const debugOut: string[] = [];
    const debugErr: string[] = [];
    const debugLogger = createAppLogger({
      level: "debug",
      service: "football-api",
      now: () => new Date("2026-12-20T09:00:00.000Z"),
      stdout: (line) => debugOut.push(line),
      stderr: (line) => debugErr.push(line),
    });

    expect(debugLogger.isDebugEnabled()).toBe(true);
    debugLogger.debug({ event: "d1" });
    debugLogger.info({ event: "i1" });
    debugLogger.warn({ event: "w1" });
    debugLogger.error({ event: "e1" });
    await debugLogger.close();

    expect(debugOut).toHaveLength(2);
    expect(JSON.parse(debugOut[0]!).level).toBe("debug");
    expect(JSON.parse(debugOut[1]!).level).toBe("info");
    expect(debugErr).toHaveLength(2);
  });

  it("falls back to info and emits warn on invalid FOOTBALL_LOG_LEVEL without throwing", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const cfg = parseLogConfig(
      {
        FOOTBALL_LOG_LEVEL: "VERBOSE",
        FOOTBALL_LOG_MAX_BYTES: "50",
        FOOTBALL_LOG_RETENTION_DAYS: "0",
      },
      "football-api",
    );
    expect(cfg.level).toBe("info");
    expect(cfg.maxBytes).toBe(20 * 1024 * 1024);
    expect(cfg.retentionDays).toBe(10);
    expect(cfg.invalidWarnings.length).toBeGreaterThanOrEqual(3);

    const logger = createAppLogger({
      defaultService: "football-api",
      env: { FOOTBALL_LOG_LEVEL: "INVALID_LEVEL" },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(logger.level).toBe("info");
    expect(err).toHaveLength(1);
    const parsedWarn = JSON.parse(err[0]!);
    expect(parsedWarn.level).toBe("warn");
    expect(parsedWarn.event).toBe("log_config_invalid");
    expect(parsedWarn.key).toBe("FOOTBALL_LOG_LEVEL");
    expect(parsedWarn.fallback).toBe("info");
    await logger.close();
  });
});

describe("Mandatory sanitization and length/depth/circular protection", () => {
  it("redacts sensitive keys, inline patterns, circular refs, deep objects, and long strings", () => {
    const circular: Record<string, unknown> = { name: "root" };
    circular.self = circular;

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 12; i += 1) {
      deep = { child: deep };
    }

    const longText = "a".repeat(5000);
    const sampleErr = new Error("pg fail postgres://admin:s3cr3t@127.0.0.1:5432/football");

    const sanitized = sanitizeLogValue(
      {
        Authorization: "Bearer super-secret-jwt",
        "X-Football-Proxy-Token": "proxy-secret-123",
        password: "my-password",
        api_key: "key-123",
        database_url: "postgres://u:p@localhost:5432/db",
        custom_secret: "shh",
        token_count: 42,
        max_tokens: 100,
        bearer_msg: "header Bearer abc.def.ghi",
        tg_url: "https://api.telegram.org/bot123456:ABC-DEF/sendMessage",
        query_url: "https://example.com/api?token=abc123&api_key=xyz&foo=bar&code=wx999",
        pg_msg: "connect postgresql://user:pass@10.0.0.1:5432/prod failed",
        long_text: longText,
        circular,
        deep,
        err: sampleErr,
      },
      { keepStack: false },
    ) as Record<string, unknown>;

    expect(sanitized.Authorization).toBe("[REDACTED]");
    expect(sanitized["X-Football-Proxy-Token"]).toBe("[REDACTED]");
    expect(sanitized.password).toBe("[REDACTED]");
    expect(sanitized.api_key).toBe("[REDACTED]");
    expect(sanitized.database_url).toBe("[REDACTED]");
    expect(sanitized.custom_secret).toBe("[REDACTED]");
    expect(sanitized.token_count).toBe(42);
    expect(sanitized.max_tokens).toBe(100);
    expect(sanitized.bearer_msg).toBe("header Bearer [REDACTED]");
    expect(sanitized.tg_url).toBe("https://api.telegram.org/bot[REDACTED]/sendMessage");
    expect(sanitized.query_url).toBe(
      "https://example.com/api?token=[REDACTED]&api_key=[REDACTED]&foo=bar&code=[REDACTED]",
    );
    expect(sanitized.pg_msg).toBe("connect postgresql://[REDACTED]@10.0.0.1:5432/prod failed");
    expect((sanitized.long_text as string).endsWith("...[truncated]")).toBe(true);
    expect((sanitized.long_text as string).length).toBe(4096 + "...[truncated]".length);
    expect((sanitized.circular as Record<string, unknown>).self).toBe("[Circular]");

    // Verify depth protection triggers at > 8 levels
    let cursor: unknown = sanitized.deep;
    let sawMaxDepth = false;
    for (let i = 0; i < 12; i += 1) {
      if (cursor === "[MaxDepth]") {
        sawMaxDepth = true;
        break;
      }
      cursor = (cursor as Record<string, unknown>).child;
    }
    expect(sawMaxDepth).toBe(true);

    // Error without stack when keepStack=false
    const errObj = sanitized.err as Record<string, unknown>;
    expect(errObj.name).toBe("Error");
    expect(errObj.message).toBe("pg fail postgresql://[REDACTED]@127.0.0.1:5432/football");
    expect(errObj.stack).toBeUndefined();

    // Error with stack when keepStack=true
    const withStack = sanitizeLogValue({ err: sampleErr }, { keepStack: true }) as {
      err: Record<string, unknown>;
    };
    expect(typeof withStack.err.stack).toBe("string");
  });
});

describe("In-app rotation, async gzip compression, and file-only output", () => {
  it("rotates at maxBytes, gzips archives, handles same-second collisions, and writes nothing to stdout/stderr", async () => {
    const dir = makeTempDir();
    const out: string[] = [];
    const err: string[] = [];
    const fixedNow = new Date("2026-12-20T09:18:39.000Z"); // 20261220-171839 CST

    const logger = createAppLogger({
      level: "debug",
      logDir: dir,
      service: "football-api",
      maxBytes: 1024,
      now: () => fixedNow,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });

    // Write enough lines to trigger at least 3 rotations within the same second
    const payload = "x".repeat(320);
    for (let i = 0; i < 12; i += 1) {
      logger.info({ event: "rotate_test", seq: i, payload });
    }
    await logger.close();

    // Must not output anything to stdout/stderr when logDir is set
    expect(out).toHaveLength(0);
    expect(err).toHaveLength(0);

    const files = readdirSync(dir).sort();
    expect(files).toContain("football-api.log");
    const gzFiles = files.filter((f) => f.endsWith(".log.gz"));
    expect(gzFiles.length).toBeGreaterThanOrEqual(2);
    expect(gzFiles).toContain("football-api-20261220-171839.log.gz");
    expect(gzFiles).toContain("football-api-20261220-171839-1.log.gz");

    // Verify all 12 log entries are preserved intact across archives + active file
    const allLines: string[] = [];
    for (const gz of gzFiles) {
      const text = gunzipSync(readFileSync(join(dir, gz))).toString("utf8");
      allLines.push(...text.trim().split("\n").filter(Boolean));
    }
    const activeText = readFileSync(join(dir, "football-api.log"), "utf8");
    allLines.push(...activeText.trim().split("\n").filter(Boolean));

    const seqs = allLines.map((line) => JSON.parse(line).seq as number).sort((a, b) => a - b);
    expect(seqs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

describe("10-day retention cleanup by archive filename timestamp", () => {
  it("deletes only expired archives (.log.gz, .log, .log.gz.tmp) of the current service", async () => {
    const dir = makeTempDir();
    const nowDate = new Date("2026-12-20T09:00:00.000Z"); // 2026-12-20 17:00:00 +08:00

    const expiredCurrentGz = "football-api-20261209-165959.log.gz"; // > 11 days old
    const expiredCurrentRaw = "football-api-20261208-100000.log"; // > 12 days old (SIGKILL leftover)
    const expiredCurrentTmp = "football-api-20261207-100000-1.log.gz.tmp"; // > 13 days old (SIGKILL leftover)
    const validCurrentGz = "football-api-20261211-180000.log.gz"; // ~9 days old
    const validCurrentRaw = "football-api-20261215-120000.log"; // ~5 days old
    const activeCurrent = "football-api.log";
    const expiredOtherService = "football-worker-20261205-100000.log.gz"; // other service
    const unrelatedFile = "notes.txt";

    for (const name of [
      expiredCurrentGz,
      expiredCurrentRaw,
      expiredCurrentTmp,
      validCurrentGz,
      validCurrentRaw,
      activeCurrent,
      expiredOtherService,
      unrelatedFile,
    ]) {
      writeFileSync(join(dir, name), "dummy");
    }

    const logger = createAppLogger({
      level: "info",
      logDir: dir,
      service: "football-api",
      retentionDays: 10,
      now: () => nowDate,
    });
    await logger.close();

    expect(existsSync(join(dir, expiredCurrentGz))).toBe(false);
    expect(existsSync(join(dir, expiredCurrentRaw))).toBe(false);
    expect(existsSync(join(dir, expiredCurrentTmp))).toBe(false);
    expect(existsSync(join(dir, validCurrentGz))).toBe(true);
    expect(existsSync(join(dir, validCurrentRaw))).toBe(true);
    expect(existsSync(join(dir, activeCurrent))).toBe(true);
    expect(existsSync(join(dir, expiredOtherService))).toBe(true);
    expect(existsSync(join(dir, unrelatedFile))).toBe(true);
  });
});

describe("Unwritable logDir fallback", () => {
  it("falls back to console mode and emits log_file_init_failed without throwing", async () => {
    const dir = makeTempDir();
    const blockingFile = join(dir, "not-a-directory");
    writeFileSync(blockingFile, "blocker");
    const invalidLogDir = join(blockingFile, "nested");

    const out: string[] = [];
    const err: string[] = [];
    const logger = createAppLogger({
      level: "info",
      logDir: invalidLogDir,
      service: "football-api",
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });

    expect(err).toHaveLength(1);
    const initErr = JSON.parse(err[0]!);
    expect(initErr.event).toBe("log_file_init_failed");
    expect(initErr.level).toBe("error");

    logger.info({ event: "fallback_alive" });
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!).event).toBe("fallback_alive");
    await logger.close();
  });
});

describe("Console bridging via initProcessLogging", () => {
  it("routes console.* to file logger with Beijing ts/level/service and restores console on close", async () => {
    const dir = makeTempDir();
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    const logger = initProcessLogging({
      defaultService: "football-api",
      env: {
        FOOTBALL_LOG_LEVEL: "debug",
        FOOTBALL_LOG_DIR: dir,
      },
      now: () => new Date("2026-12-20T09:18:39.123Z"),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });

    expect(getProcessLogger()).toBe(logger);
    console.log(JSON.stringify({ event: "legacy_json", token: "secret-abc" }));
    console.warn("plain warning %d", 42);
    console.error("plain error");
    console.debug(JSON.stringify({ event: "debug_json" }));

    await logger.close();

    expect(console.log).toBe(origLog);
    expect(console.warn).toBe(origWarn);
    expect(console.error).toBe(origError);
    expect(out).toHaveLength(0);
    expect(err).toHaveLength(0);

    const lines = readFileSync(join(dir, "football-api.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({
      ts: "2026-12-20T17:18:39.123+08:00",
      level: "info",
      service: "football-api",
      event: "legacy_json",
      token: "[REDACTED]",
    });
    expect(lines[1]).toMatchObject({
      level: "warn",
      service: "football-api",
      message: "plain warning 42",
    });
    expect(lines[2]).toMatchObject({
      level: "error",
      service: "football-api",
      message: "plain error",
    });
    expect(lines[3]).toMatchObject({
      level: "debug",
      service: "football-api",
      event: "debug_json",
    });
  });

  it("emits pg_query_debug without raw param values when debug is enabled", async () => {
    const dir = makeTempDir();
    const logger = initProcessLogging({
      defaultService: "football-api",
      env: { FOOTBALL_LOG_LEVEL: "debug", FOOTBALL_LOG_DIR: dir },
    });

    try {
      const queryFn = createPostgresQueryFn({
        query: async () => ({ rows: [{ id: 1 }], rowCount: 1, command: "SELECT" }),
      });
      await queryFn("SELECT * FROM users WHERE password = $1 AND openid = $2", [
        "super-secret-password",
        "openid-123",
      ]);
    } finally {
      await logger.close();
    }

    const content = readFileSync(join(dir, "football-api.log"), "utf8");
    expect(content).not.toContain("super-secret-password");
    expect(content).not.toContain("openid-123");
    const entry = JSON.parse(content.trim()) as Record<string, unknown>;
    expect(entry.event).toBe("pg_query_debug");
    expect(entry.param_count).toBe(2);
    expect(entry.row_count).toBe(1);
    expect(typeof entry.duration_ms).toBe("number");
  });

  it("routes console.log JSON by level first, then severity, and falls back invalid levels to info", async () => {
    const dir = makeTempDir();
    const { getInvalidConsoleLevelCount } = await import("./logger.js");
    const beforeInvalid = getInvalidConsoleLevelCount();
    const logger = initProcessLogging({
      defaultService: "football-worker",
      env: { FOOTBALL_LOG_LEVEL: "debug", FOOTBALL_LOG_DIR: dir },
      now: () => new Date("2026-12-21T00:00:00.000Z"),
    });

    try {
      console.log(JSON.stringify({ event: "settlement_health_alert", severity: "error" }));
      console.log(JSON.stringify({ event: "quota_warn", severity: "warning" }));
      console.log(JSON.stringify({ event: "level_wins", level: "warn", severity: "error" }));
      console.log(JSON.stringify({ event: "debug_event", level: "debug" }));
      console.log(JSON.stringify({ event: "bad_level", level: "critical" }));
    } finally {
      await logger.close();
    }

    const lines = readFileSync(join(dir, "football-worker.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines.map((l) => [l.event, l.level])).toEqual([
      ["settlement_health_alert", "error"],
      ["quota_warn", "warn"],
      ["level_wins", "warn"],
      ["debug_event", "debug"],
      ["bad_level", "info"],
    ]);
    expect(getInvalidConsoleLevelCount()).toBe(beforeInvalid + 1);
  });
});

describe("Worker and Tick debug mode disables log deduplication", () => {
  function makeTickHandle(): JobsTickHandle {
    return {
      application: {
        repo: {
          matches: {
            findSettlementTodos: vi.fn(async () => []),
            findEarliestNextPollAt: vi.fn(async () => null),
          },
          leagueSeasons: {
            findEarliestChampionPollAt: vi.fn(async () => null),
          },
        },
        providerSources: { sources: [], sync_leagues: new Set(), sync_profile: "test" },
        providerRegistry: {
          beginTickCache: vi.fn(),
          endTickCache: vi.fn(),
          dueLeagues: vi.fn(async () => []),
        },
      } as unknown as ApplicationRuntime,
      counter: {
        active: false,
        begin: vi.fn(),
        end: vi.fn(() => ({ read: 0, write: 0, by_collection: [] })),
      },
      close: async () => undefined,
    };
  }

  it("worker folds repeated identical logs in info mode but does NOT fold in debug mode", async () => {
    const baseEnv: Record<string, string | undefined> = {
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-secret",
    };

    const runFourTicks = async (level: "info" | "debug"): Promise<Array<Record<string, unknown>>> => {
      const captured: Array<Record<string, unknown>> = [];
      const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        if (typeof args[0] === "string") {
          try {
            captured.push(JSON.parse(args[0]) as Record<string, unknown>);
          } catch {
            // ignore
          }
        }
      });

      const timers: Array<() => void> = [];
      const worker = await startJobsWorker({
        env: { ...baseEnv, FOOTBALL_LOG_LEVEL: level },
        now: () => new Date("2026-12-20T09:00:00.000Z"),
        assemble: async () => makeTickHandle(),
        runTick: async () => ({
          exitCode: 0,
          worker: { didWork: false, settlementChecked: true, settlementHadWork: false },
          summary: { duration_ms: 5, db_ops: { read: 0, write: 0 } },
        }),
        setTimer: (cb) => {
          timers.push(cb);
          return timers.length;
        },
        clearTimer: () => undefined,
      });

      try {
        for (let i = 0; i < 4; i += 1) {
          const next = timers.shift();
          next?.();
          await new Promise((r) => setTimeout(r, 10));
        }
      } finally {
        await worker.stop();
        spy.mockRestore();
      }
      return captured;
    };

    const infoEvents = await runFourTicks("info");
    expect(infoEvents.filter((e) => e.event === "jobs_worker_heartbeat")).toHaveLength(2);
    expect(infoEvents.some((e) => e.event === "log_suppressed")).toBe(true);

    const debugEvents = await runFourTicks("debug");
    expect(debugEvents.filter((e) => e.event === "jobs_worker_heartbeat")).toHaveLength(4);
    expect(debugEvents.some((e) => e.event === "log_suppressed")).toBe(false);
  });

  it("tick emits tick_step_debug in debug mode and disables dedup", async () => {
    const dir = makeTempDir();
    const env: Record<string, string | undefined> = {
      FOOTBALL_ENVIRONMENT: "test",
      FOOTBALL_REPOSITORY_BACKEND: "memory",
      FOOTBALL_MATCH_CURSOR_SECRET: "test-secret",
      FOOTBALL_LOG_LEVEL: "debug",
      FOOTBALL_LOG_DIR: dir,
    };

    const logger = initProcessLogging({
      defaultService: "football-jobs",
      env,
    });
    try {
      const result = await runJobsTick({
        env,
        argv: ["--dry-run", "--mode=realtime"],
        now: () => new Date("2026-12-20T09:00:00.000Z"),
        assemble: async () => makeTickHandle(),
      });
      expect(result.exitCode).toBe(0);
    } finally {
      await logger.close();
    }

    const lines = readFileSync(join(dir, "football-jobs.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const debugStep = lines.find((l) => l.event === "tick_step_debug");
    expect(debugStep).toBeDefined();
    expect(debugStep?.level).toBe("debug");
    expect(debugStep?.mode).toBe("realtime");
    expect(debugStep?.dry_run).toBe(true);
    expect(debugStep?.exit_code).toBe(0);
  });
});
