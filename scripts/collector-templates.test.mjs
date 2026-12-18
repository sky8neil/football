import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOG_SERVICE_DIR } from "../src/shared/service-logging.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("collector unified control and logging templates", () => {
  const target = read("ops/collector/football.target");
  const collector = read("ops/collector/football-collector.service");
  const relay = read("ops/collector/football-relay.service");
  const cleanupService = read("ops/collector/football-log-cleanup.service");
  const cleanupTimer = read("ops/collector/football-log-cleanup.timer");
  const loggingEnv = read("ops/collector/logging.env.example");
  const collectorEnv = read("ops/collector/collector.env.example");
  const relayEnv = read("ops/collector/relay.env.example");
  const readme = read("ops/collector/README.md");
  const runbook = read("docs/DUAL_COLLECTOR_DEPLOY_RUNBOOK__v1.0.md");
  const deployPlan = read("docs/DUAL_SERVER_DEPLOY_AND_CUTOVER_PLAN__2026-12-18__v1.0.md");
  const checklist = read("docs/DUAL_SERVER_CUTOVER_CHECKLIST__2026-12-18__v1.2.md");

  it("keeps football.target as the only entry and makes children PartOf it without independent boot links", () => {
    expect(target).toContain("Wants=football-collector.service football-relay.service");
    expect(target).toContain("WantedBy=multi-user.target");
    for (const unit of [collector, relay]) {
      expect(unit).toContain("PartOf=football.target");
      expect(unit).not.toContain("WantedBy=multi-user.target");
      expect(unit).not.toContain("[Install]");
      expect(unit).toContain("Restart=on-failure");
      expect(unit).toContain("OnFailure=football-failure@%n.service");
      expect(unit).toContain("ProtectSystem=strict");
      expect(unit).toContain("NoNewPrivileges=true");
      expect(unit).toContain("PrivateTmp=true");
    }
    expect(collector).toContain("TimeoutStopSec=30");
    expect(relay).toContain("TimeoutStopSec=20");
    expect(collector).toContain("Wants=network-online.target");
    expect(relay).toContain("Wants=network-online.target");
  });

  it("wires shared logging.env, systemd log directories, permissions and legacy logrotate removal", () => {
    expect(loggingEnv).toContain("FOOTBALL_LOG_LEVEL=info");
    expect(loggingEnv).toContain("info | debug");
    expect(collectorEnv).not.toContain("FOOTBALL_LOG_LEVEL");
    expect(relayEnv).not.toContain("FOOTBALL_LOG_LEVEL");
    expect(relayEnv).toContain("COLLECTOR_BUILD=");
    expect(collector).toContain("EnvironmentFile=/etc/football/logging.env");
    expect(relay).toContain("EnvironmentFile=/etc/football/logging.env");
    expect(collector).toContain("EnvironmentFile=/etc/football/collector.env");
    expect(relay).toContain("EnvironmentFile=/etc/football/relay.env");
    expect(collector).toContain("LogsDirectory=football/collector");
    expect(relay).toContain("LogsDirectory=football/relay");
    const parseLogsDirs = (content) => {
      const line = content.split("\n").find((entry) => entry.startsWith("LogsDirectory="));
      return line ? line.slice("LogsDirectory=".length).trim().split(/\s+/).map((rel) => posix.join("/var/log", rel)) : [];
    };
    expect(parseLogsDirs(collector)).toEqual([LOG_SERVICE_DIR.collector]);
    expect(parseLogsDirs(relay)).toEqual([LOG_SERVICE_DIR.relay]);
    for (const unit of [collector, relay]) {
      expect(unit).toContain("LogsDirectoryMode=0750");
      expect(unit).toContain("UMask=0027");
      expect(unit).not.toContain("/var/log/football/collector.log");
      expect(unit).not.toContain("/var/log/football/relay.log");
    }
    expect(existsSync(join(ROOT, "ops/collector/football.logrotate"))).toBe(false);
  });

  it("adds hourly persistent archive cleanup service and timer for both services", () => {
    expect(cleanupService).toContain("Type=oneshot");
    expect(cleanupService).toContain("ExecStart=/usr/bin/node /opt/football/current/dist/ops/log-cleanup.js");
    expect(cleanupService).toContain("LogsDirectory=football/collector football/relay");
    const cleanupDirs = cleanupService
      .split("\n")
      .find((entry) => entry.startsWith("LogsDirectory="))
      ?.slice("LogsDirectory=".length)
      .trim()
      .split(/\s+/)
      .map((rel) => posix.join("/var/log", rel));
    expect(cleanupDirs).toEqual([LOG_SERVICE_DIR.collector, LOG_SERVICE_DIR.relay]);
    expect(cleanupService).toContain("LogsDirectoryMode=0750");
    expect(cleanupService).toContain("ProtectSystem=strict");
    expect(cleanupTimer).toContain("OnCalendar=hourly");
    expect(cleanupTimer).toContain("Persistent=true");
    expect(cleanupTimer).toContain("Unit=football-log-cleanup.service");
    expect(cleanupTimer).toContain("WantedBy=timers.target");
  });

  it("documents unified commands, log rules, release checks and updated deployment steps", () => {
    for (const fragment of [
      "systemctl enable --now football.target",
      "systemctl start football.target",
      "systemctl stop football.target",
      "systemctl restart football.target",
      "systemctl status football-collector.service football-relay.service",
      "collector-release-check.mjs",
      "RESULT PASS",
      "logging.env",
      "240",
      "10 MB",
      "0640",
      "0750",
      "football-log-cleanup.timer",
      "旧",
    ]) {
      expect(readme).toContain(fragment);
    }
    expect(runbook).toContain("football.target");
    expect(runbook).toContain("football-log-cleanup.timer");
    expect(runbook).toContain("collector-release-check.mjs");
    expect(runbook).toContain("npm test");
    expect(runbook).toContain("npm run test:integration");
    expect(runbook).not.toContain("systemctl restart caddy football-collector football-relay");
    expect(deployPlan).toContain("systemctl enable --now football.target");
    expect(deployPlan).toContain("logging.env");
    expect(deployPlan).toContain("football-log-cleanup.timer");
    expect(deployPlan).toContain("npm test");
    expect(deployPlan).toContain("npm run test:integration");
    expect(checklist).toContain("collector-release-check.mjs");
    expect(checklist).toContain("football-log-cleanup.timer");
    expect(checklist).toContain("npm test");
    expect(checklist).toContain("npm run test:integration");
    expect(checklist).not.toContain("先单独启动采集");
    expect(readme).toContain("npm test");
    expect(readme).toContain("npm run test:integration");
  });
});
