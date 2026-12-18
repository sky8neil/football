import {
  LOG_RETENTION_HOURS,
  LOG_SERVICE_DIR,
  LOG_SERVICE_PREFIX,
  cleanupArchiveLogs,
  formatLogTimestamp,
  isMainModule,
  type ArchiveCleanupResult,
  type LogServiceKey,
} from "../shared/service-logging.js";

export interface LogCleanupRoot {
  service: LogServiceKey;
  dir: string;
}

export interface LogCleanupSummary {
  roots: Array<{ service: LogServiceKey; dir: string; result: ArchiveCleanupResult }>;
  errors: Array<{ service: LogServiceKey; dir: string; file: string; error_code: string }>;
}

export const DEFAULT_LOG_CLEANUP_ROOTS: readonly LogCleanupRoot[] = [
  { service: "collector", dir: LOG_SERVICE_DIR.collector },
  { service: "relay", dir: LOG_SERVICE_DIR.relay },
];

export const MAIN_LOG_CLEANUP_ROOTS: readonly LogCleanupRoot[] = [
  { service: "api", dir: LOG_SERVICE_DIR.api },
  { service: "worker", dir: LOG_SERVICE_DIR.worker },
  { service: "ops", dir: LOG_SERVICE_DIR.ops },
  { service: "periodic", dir: LOG_SERVICE_DIR.periodic },
  { service: "watchdog", dir: LOG_SERVICE_DIR.watchdog },
];

export function parseLogCleanupScope(argv: readonly string[]): "collector_relay" | "main" {
  if (argv.length === 0) return "collector_relay";
  if (argv.length === 1 && argv[0] === "--scope=main") return "main";
  throw new Error(`unexpected arguments: ${argv.join(" ")}`);
}

export async function runLogCleanup(options: {
  roots?: readonly LogCleanupRoot[];
  now?: Date;
  retentionHours?: number;
} = {}): Promise<LogCleanupSummary> {
  const roots = options.roots ?? DEFAULT_LOG_CLEANUP_ROOTS;
  const summary: LogCleanupSummary = { roots: [], errors: [] };
  for (const root of roots) {
    try {
      const result = await cleanupArchiveLogs({
        dir: root.dir,
        service: root.service,
        retentionHours: options.retentionHours ?? LOG_RETENTION_HOURS,
        ...(options.now === undefined ? {} : { now: options.now }),
      });
      summary.roots.push({ service: root.service, dir: root.dir, result });
      for (const error of result.errors) {
        summary.errors.push({ service: root.service, dir: root.dir, file: error.file, error_code: error.error_code });
      }
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "UNKNOWN_ERROR";
      summary.errors.push({ service: root.service, dir: root.dir, file: "", error_code: code });
    }
  }
  return summary;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  options: { now?: Date; retentionHours?: number; stderr?: { write(chunk: string): unknown }; roots?: readonly LogCleanupRoot[] } = {},
): Promise<number> {
  const scope = parseLogCleanupScope(argv);
  const roots = options.roots ?? (scope === "main" ? MAIN_LOG_CLEANUP_ROOTS : DEFAULT_LOG_CLEANUP_ROOTS);
  const summary = await runLogCleanup({
    roots,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.retentionHours === undefined ? {} : { retentionHours: options.retentionHours }),
  });
  if (summary.errors.length === 0) return 0;
  const stderr = options.stderr ?? process.stderr;
  for (const error of summary.errors) {
    try {
      stderr.write(`${JSON.stringify({
        timestamp: formatLogTimestamp(options.now ?? new Date()),
        level: "error",
        service: LOG_SERVICE_PREFIX[error.service],
        event: "log_cleanup_error",
        error_code: error.error_code,
        dir: error.dir,
        file: error.file,
      })}\n`);
    } catch {
      // ignore stderr failures
    }
  }
  return 1;
}

let invoked = false;
try {
  invoked = isMainModule(import.meta.url);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    timestamp: formatLogTimestamp(new Date()),
    level: "error",
    service: "football-log-cleanup",
    event: "log_cleanup_error",
    error_code: "ENTRYPOINT_ERROR",
    message: error instanceof Error ? error.message : String(error),
  })}\n`);
  process.exitCode = 1;
}
if (invoked) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${JSON.stringify({
        timestamp: formatLogTimestamp(new Date()),
        level: "error",
        service: "football-log-cleanup",
        event: "log_cleanup_error",
        error_code: "UNKNOWN_ERROR",
        message: error instanceof Error ? error.message : String(error),
      })}\n`);
      process.exitCode = 1;
    });
}
