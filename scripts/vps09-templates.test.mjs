import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("VPS09 templates match compiled entries", () => {
  const apiUnit = read("ops/vps/football-api.service");
  const jobsUnit = read("ops/vps/football-jobs.service");
  const jobsTimer = read("ops/vps/football-jobs.timer");
  const workerUnit = read("ops/vps/football-worker.service");
  const periodicUnit = read("ops/vps/football-periodic.service");
  const periodicTimer = read("ops/vps/football-periodic.timer");
  const targetUnit = read("ops/vps/football.target");
  const opsUnit = read("ops/vps/football-ops.service");
  const watchdogUnit = read("ops/vps/football-watchdog.service");
  const watchdogTimer = read("ops/vps/football-watchdog.timer");
  const cleanupService = read("ops/vps/football-log-cleanup.service");
  const cleanupTimer = read("ops/vps/football-log-cleanup.timer");
  const loggingEnv = read("ops/vps/logging.env.example");
  const mainChecklist = read("docs/DUAL_SERVER_CUTOVER_CHECKLIST__2026-12-18__v1.2.md");
  const logrotateConf = read("ops/vps/football.logrotate");
  const caddy = read("ops/vps/Caddyfile");
  const vpsReadme = read("ops/vps/README.md");
  const vpsEnv = read("ops/vps/football.env.example");
  const cloudEnv = read("ops/vps/cloudbase.env.example");
  const pkg = JSON.parse(read("package.json"));
  const httpSrc = read("src/gateway/http.ts");
  const tickSrc = read("src/jobs/tick.ts");
  const workerSrc = read("src/jobs/worker.ts");
  const cloudIndex = read("cloudfunctions/api/index.js");
  const cloudTimer = JSON.parse(read("cloudfunctions/api/config.json"));
  const tsconfigBuild = JSON.parse(read("tsconfig.build.json"));
  const tsconfigCloud = JSON.parse(read("tsconfig.cloudfunction.json"));

  it("API unit starts the build output of src/gateway/http.ts", () => {
    expect(tsconfigBuild.compilerOptions.outDir).toBe("dist");
    expect(tsconfigBuild.compilerOptions.rootDir).toBe("src");
    expect(tsconfigBuild.compilerOptions.declaration).toBe(false);
    expect(tsconfigBuild.compilerOptions.sourceMap).toBe(true);
    expect(pkg.scripts.build).toBe("tsc -p tsconfig.build.json");
    expect(httpSrc).toContain('export const GATEWAY_LISTEN_HOST = "127.0.0.1"');
    expect(httpSrc).toContain("export const GATEWAY_LISTEN_PORT = 8787");
    expect(httpSrc).toContain('deps.onceSignal("SIGTERM", onSignal)');
    expect(httpSrc).toContain("process.once(signal, listener)");
    expect(httpSrc).toContain("server.close((err) =>");
    expect(apiUnit).toContain("After=network-online.target postgresql.service");
    expect(apiUnit).toContain("Wants=network-online.target");
    expect(apiUnit).toContain("ExecStart=/usr/bin/node /home/neilxu/football/current/dist/gateway/http.js");
    expect(apiUnit).toContain("EnvironmentFile=/home/neilxu/football/shared/football.env");
    expect(apiUnit).toContain("Type=simple");
    expect(apiUnit).toContain("LimitNOFILE=65536");
    expect(apiUnit).toContain("MemoryMax=512M");
    expect(apiUnit).toContain("TimeoutStopSec=30");
    expect(apiUnit).toContain("FOOTBALL_PG_APPLICATION_NAME=football-gateway");
    expect(apiUnit).toContain("NoNewPrivileges=true");
    expect(apiUnit).toContain("PrivateTmp=true");
    expect(apiUnit).toContain("PartOf=football.target");
    expect(apiUnit).not.toContain("[Install]");
    expect(apiUnit).not.toContain("WantedBy=");
    expect(apiUnit).toContain("Environment=FOOTBALL_LOG_SERVICE=api");
    expect(apiUnit).toContain("EnvironmentFile=-/etc/football/logging.env");
    expect(apiUnit).toContain("LogsDirectory=football/api");
    expect(apiUnit).toContain("LogsDirectoryMode=0750");
    expect(apiUnit).toContain("UMask=0027");
    expect(apiUnit).not.toMatch(/\bPORT=/);
  });

  it("jobs unit and npm script start dist/jobs/tick.js", () => {
    expect(pkg.scripts["jobs:tick"]).toBe("npm run build && node dist/jobs/tick.js");
    expect(tickSrc).toContain("if (isDirectRun())");
    expect(tickSrc).toContain("runJobsTickEntrypoint(");
    expect(tickSrc).toContain("resolveConfiguredMainLogService(\"periodic\", env)");
    expect(jobsUnit).toContain("ExecStart=/usr/bin/node /home/neilxu/football/current/dist/jobs/tick.js --mode=realtime");
    expect(jobsUnit).toContain("Type=oneshot");
    expect(jobsUnit).toContain("Environment=FOOTBALL_PG_POOL_MAX=2");
    expect(jobsUnit).toContain("MemoryMax=256M");
    expect(jobsUnit).toContain("NoNewPrivileges=true");
    expect(jobsUnit).toContain("PrivateTmp=true");
    expect(jobsUnit).not.toContain("FOOTBALL_PG_POOL_MAX=5");
    expect(jobsUnit).toContain("TimeoutStartSec=150");
    expect(jobsTimer).toContain("OnCalendar=*-*-* *:*:00");
    expect(jobsTimer).toContain("Persistent=true");
    expect(jobsTimer).toContain("Unit=football-jobs.service");
    expect(jobsTimer).toContain("AccuracySec=5s");
    expect(periodicUnit).toContain("ExecStart=/usr/bin/node /home/neilxu/football/current/dist/jobs/tick.js --mode=periodic");
    expect(periodicUnit).toContain("Type=oneshot");
    expect(periodicUnit).toContain("Environment=FOOTBALL_PG_POOL_MAX=2");
    expect(periodicUnit).toContain("MemoryMax=256M");
    expect(periodicUnit).toContain("NoNewPrivileges=true");
    expect(periodicUnit).toContain("PrivateTmp=true");
    expect(periodicUnit).not.toContain("FOOTBALL_PG_POOL_MAX=5");
    expect(periodicUnit).toContain("TimeoutStartSec=600");
    expect(periodicUnit).toContain("TimeoutStopSec=120");
    expect(periodicUnit).toContain("StateDirectory=football-periodic");
    expect(periodicUnit).toContain("Environment=FOOTBALL_PERIODIC_STATE_FILE=/var/lib/football-periodic/last-success.json");
    expect(periodicUnit).toContain("Requisite=football.target");
    expect(periodicUnit).toContain("After=network-online.target football.target");
    expect(periodicUnit).not.toContain("PartOf=football.target");
    expect(periodicUnit).toContain("ExecCondition=/usr/bin/node /home/neilxu/football/current/scripts/main-mode-check.mjs");
    expect(periodicUnit).toContain("Environment=FOOTBALL_LOG_SERVICE=periodic");
    expect(periodicUnit).toContain("LogsDirectory=football/periodic");
    expect(periodicTimer).toContain("OnCalendar=*-*-* *:01/15:00");
    expect(periodicTimer).toContain("Persistent=true");
    expect(periodicTimer).toContain("Unit=football-periodic.service");
    expect(periodicTimer).toContain("AccuracySec=10s");
    expect(periodicTimer).toContain("PartOf=football.target");
    expect(periodicTimer).not.toContain("[Install]");
    expect(periodicTimer).not.toContain("WantedBy=timers.target");
  });

  it("worker unit starts the resident dist/jobs/worker.js entrypoint", () => {
    expect(workerSrc).toContain("if (isDirectRun())");
    expect(workerSrc).toContain("runJobsWorkerEntrypoint({");
    expect(workerSrc).toContain("JOBS_WORKER_TICK_TIMEOUT_MS");
    expect(workerSrc).toContain("jobs_worker_tick_timeout");
    expect(workerUnit).toContain("ExecStart=/usr/bin/node /home/neilxu/football/current/dist/jobs/worker.js");
    expect(workerUnit).toContain("Type=simple");
    expect(workerUnit).toContain("Environment=FOOTBALL_PG_POOL_MAX=2");
    expect(workerUnit).toContain("Environment=FOOTBALL_PG_APPLICATION_NAME=football-worker");
    expect(workerUnit).toContain("MemoryMax=256M");
    expect(workerUnit).toContain("NoNewPrivileges=true");
    expect(workerUnit).toContain("PrivateTmp=true");
    expect(workerUnit).toContain("Restart=on-failure");
    expect(workerUnit).toContain("RestartSec=5");
    expect(workerUnit).toContain("PartOf=football.target");
    expect(workerUnit).not.toContain("[Install]");
    expect(workerUnit).not.toContain("WantedBy=");
    expect(workerUnit).toContain("ExecCondition=/usr/bin/node /home/neilxu/football/current/scripts/main-mode-check.mjs");
    expect(workerUnit).toContain("Environment=FOOTBALL_LOG_SERVICE=worker");
    expect(workerUnit).toContain("LogsDirectory=football/worker");
    expect(workerUnit).toContain("LogsDirectoryMode=0750");
    expect(workerUnit).toContain("UMask=0027");
    expect(workerUnit).not.toContain("FOOTBALL_PG_POOL_MAX=5");
  });

  it("football.target, oneshot services, watchdog and cleanup templates match unified main design", () => {
    expect(targetUnit).toContain("Wants=football-api.service football-worker.service football-periodic.timer football-ops.service football-watchdog.timer");
    expect(targetUnit).toContain("PropagatesStopTo=football-periodic.service football-watchdog.service");
    expect(targetUnit).toContain("WantedBy=multi-user.target");
    expect(opsUnit).toContain("PartOf=football.target");
    expect(opsUnit).not.toContain("[Install]");
    expect(opsUnit).toContain("Environment=FOOTBALL_LOG_SERVICE=ops");
    expect(opsUnit).toContain("LogsDirectory=football/ops");
    expect(opsUnit).toContain("TimeoutStopSec=30");
    expect(watchdogUnit).toContain("Requisite=football.target");
    expect(watchdogUnit).toContain("After=network-online.target football.target");
    expect(watchdogUnit).not.toContain("PartOf=football.target");
    expect(watchdogUnit).not.toContain("[Install]");
    expect(watchdogUnit).toContain("ExecCondition=/usr/bin/node /home/neilxu/football/current/scripts/main-mode-check.mjs");
    expect(watchdogUnit).toContain("TimeoutStartSec=12");
    expect(watchdogUnit).toContain("TimeoutStopSec=10");
    expect(watchdogUnit).toContain("Environment=FOOTBALL_LOG_SERVICE=watchdog");
    expect(watchdogUnit).toContain("LogsDirectory=football/watchdog");
    expect(watchdogUnit).toContain("ProtectSystem=strict");
    expect(watchdogUnit).toContain("FOOTBALL_WATCHDOG_COLLECTOR_NODES=B");
    expect(watchdogTimer).toContain("PartOf=football.target");
    expect(watchdogTimer).not.toContain("[Install]");
    expect(cleanupService).toContain("ExecStart=/usr/bin/node /home/neilxu/football/current/dist/ops/log-cleanup.js --scope=main");
    expect(cleanupService).toContain("ProtectHome=read-only");
    expect(cleanupService).not.toContain("ProtectHome=true");
    expect(cleanupService).toContain("ProtectSystem=strict");
    expect(cleanupService).toContain("UMask=0027");
    for (const role of ["api", "worker", "ops", "periodic", "watchdog"]) {
      expect(cleanupService).toContain(`football/${role}`);
    }
    expect(cleanupService).toContain("LogsDirectoryMode=0750");
    expect(cleanupTimer).toContain("OnCalendar=hourly");
    expect(cleanupTimer).toContain("Persistent=true");
    expect(cleanupTimer).toContain("AccuracySec=1min");
    expect(cleanupTimer).toContain("WantedBy=timers.target");
    expect(loggingEnv).toContain("FOOTBALL_LOG_LEVEL=info");
    expect(loggingEnv).not.toMatch(/SECRET|TOKEN|PASSWORD|DATABASE_URL/i);
    expect(vpsEnv).toContain("FOOTBALL_MAIN_MODE=rehearsal");
    expect(vpsEnv).toContain("FOOTBALL_BUILD=");
    expect(vpsEnv).toContain("FOOTBALL_WATCHDOG_COLLECTOR_NODES=B");
    expect(vpsEnv).toContain("FOOTBALL_GATEWAY_HOST");
    expect(vpsEnv).toContain("FOOTBALL_TRUSTED_PROXIES");
    // 旧 logrotate 仅匹配顶层 *.log，不会接管新的分角色目录日志。
    expect(logrotateConf).toContain("/var/log/football/*.log");
    expect(logrotateConf).toContain("maxsize 20M");
    expect(logrotateConf).toContain("dateext");
    expect(logrotateConf).toContain("copytruncate");
    expect(vpsReadme).toContain("football.target");
    expect(vpsReadme).toContain("football.logrotate");
    expect(vpsReadme).toContain("FOOTBALL_GATEWAY_HOST");
    expect(vpsReadme).toContain("FOOTBALL_TRUSTED_PROXIES");
  });

  it("ops/vps/README.md documents periodic timer, chmod 600, /admin/ and --issue-login", () => {
    expect(vpsReadme).toContain("football-periodic.service");
    expect(vpsReadme).toContain("football-periodic.timer");
    expect(vpsReadme).toContain("football-worker.service");
    expect(vpsReadme).toContain("dist/jobs/worker.js");
    expect(vpsReadme).toContain("*:01/15:00");
    expect(vpsReadme).toContain("chmod 600");
    expect(vpsReadme).toContain("/admin/");
    expect(vpsReadme).toContain("--issue-login");
    expect(vpsReadme).toContain("FOOTBALL_PG_POOL_MAX=2");
    expect(vpsReadme).toContain("MemoryMax=256M");
    expect(vpsReadme).toContain("NoNewPrivileges=true");
    expect(vpsReadme).toContain("PrivateTmp=true");
    expect(vpsReadme).toContain("npm prune --omit=dev");
    expect(vpsReadme).toContain("npm ci --omit=dev");
    expect(vpsReadme).not.toContain("FOOTBALL_PG_POOL_MAX=5");
  });

  it("documents A pre-live, production, stop/restart, recovery, log level and rollback commands", () => {
    for (const fragment of [
      "systemctl enable --now football.target",
      "systemctl stop football.target",
      "systemctl restart football.target",
      "systemctl disable --now football-jobs.timer",
      "main-mode-check.mjs",
      "main-release-check.mjs",
      "--mode=rehearsal",
      "FOOTBALL_MAIN_MODE=rehearsal",
      "FOOTBALL_MAIN_MODE=production",
      "logging.env",
      "--scope=main",
      "football-log-cleanup.timer",
      "RESULT PASS",
    ]) {
      expect(vpsReadme).toContain(fragment);
    }
    for (const fragment of [
      "systemctl enable --now football.target",
      "systemctl stop football.target",
      "systemctl restart football.target",
      "systemctl disable --now football-jobs.timer",
      "main-release-check.mjs --mode=rehearsal",
      "main-release-check.mjs",
      "FOOTBALL_MAIN_MODE=rehearsal",
      "FOOTBALL_MAIN_MODE=production",
      "FOOTBALL_LOG_LEVEL=debug",
      "logging.env",
      "回退",
      "恢复旧发布包",
      "取消旧自启链接",
    ]) {
      expect(mainChecklist).toContain(fragment);
    }
  });

  it("Caddy fragment proxies the compiled listen address", () => {
    expect(caddy).toContain("reverse_proxy 127.0.0.1:8787");
    expect(caddy).toContain("api.example.com");
  });

  it("env examples list mode-specific required keys and no real secrets", () => {
    for (const key of [
      "FOOTBALL_ENVIRONMENT",
      "FOOTBALL_REPOSITORY_BACKEND=postgres",
      "FOOTBALL_DATABASE_URL",
      "FOOTBALL_DATABASE_SCHEMA",
      "FOOTBALL_RESOURCE_NAMESPACE",
      "FOOTBALL_MATCH_CURSOR_SECRET",
      "FOOTBALL_WECHAT_APP_ID",
      "FOOTBALL_WECHAT_APP_SECRET",
      "FOOTBALL_SESSION_TTL_SECONDS",
    ]) {
      expect(vpsEnv).toContain(key);
    }
    expect(vpsEnv).toContain("replace-me");
    expect(vpsEnv).not.toMatch(/\bAKID[0-9A-Za-z]+/);
    expect(vpsEnv).not.toMatch(/\bwx[a-f0-9]{16}\b/);
    expect(vpsEnv).not.toMatch(/postgres:\/\/[^:]+:(?!replace-me(?:@|$))[^@\s]{12,}@/);
    for (const key of [
      "FOOTBALL_ENVIRONMENT",
      "FOOTBALL_REPOSITORY_BACKEND=cloudbase",
      "FOOTBALL_CLOUD_ENVIRONMENT_ID",
      "FOOTBALL_RESOURCE_NAMESPACE",
      "FOOTBALL_MATCH_CURSOR_SECRET",
    ]) {
      expect(cloudEnv).toContain(key);
    }
    expect(cloudEnv).not.toContain("TENCENTCLOUD_SECRET_ID=");
    expect(cloudEnv).not.toContain("FOOTBALL_WECHAT_APP_SECRET=");
    expect(cloudEnv).not.toContain("FOOTBALL_DATABASE_URL=");
  });

  it("CloudBase package entry and timer match current runtime", () => {
    expect(tsconfigCloud.compilerOptions.outDir).toBe("cloudfunctions/api/dist");
    expect(cloudIndex).toContain('require("./dist/cloud-function/runtime.js")');
    expect(cloudTimer.triggers).toEqual([
      { name: "everyMinuteProviderSync", type: "timer", config: "0 */10 * * * * *" },
    ]);
    expect(pkg.scripts["cloudfunction:build"]).toContain("tsconfig.cloudfunction.json");
  });
});
