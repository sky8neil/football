import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const TSC_BIN = join(ROOT, "node_modules/typescript/bin/tsc");
const SUBPROCESS_TIMEOUT_MS = 5_000;

const TEMP_DIRS: string[] = [];
let isolatedRoot = "";
let currentRoot = "";

function makeTempDir(prefix = "football-int-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

async function allocateEphemeralPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        server.close(() => reject(new Error("failed to inspect bound address")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function assertPortUnbound(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

function parseSingleJsonLine(raw: string): Record<string, unknown> {
  const lines = raw.trim().split("\n").filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe("UL-09 isolated built entrypoints integration", () => {
  beforeAll(() => {
    isolatedRoot = makeTempDir("football-isolated-build-");
    const compileResult = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(ROOT, "tsconfig.build.json"), "--outDir", join(isolatedRoot, "dist")],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 55_000,
      },
    );
    expect(compileResult.error).toBeUndefined();
    expect(compileResult.signal).toBeNull();
    expect(compileResult.status).toBe(0);

    copyFileSync(join(ROOT, "package.json"), join(isolatedRoot, "package.json"));
    mkdirSync(join(isolatedRoot, "scripts"), { recursive: true });
    copyFileSync(join(ROOT, "scripts/collector-release-check.mjs"), join(isolatedRoot, "scripts/collector-release-check.mjs"));
    symlinkSync(join(ROOT, "node_modules"), join(isolatedRoot, "node_modules"));

    const linkBase = makeTempDir("football-current-link-");
    currentRoot = join(linkBase, "current");
    symlinkSync(isolatedRoot, currentRoot);
  });

  afterAll(() => {
    for (const dir of TEMP_DIRS.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invokes all 4 built entrypoints via both direct isolated dir and current symlink and fails explicitly on invalid args/config/health", async () => {
    const unusedCollectorPort = await allocateEphemeralPort();
    const unusedRelayPort = await allocateEphemeralPort();
    const missingStateFile = join(makeTempDir("football-release-check-"), "missing-relay-state.json");

    for (const baseDir of [isolatedRoot, currentRoot]) {
      const cleanupBadArg = spawnSync(
        process.execPath,
        [join(baseDir, "dist/ops/log-cleanup.js"), "--bogus"],
        {
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
          env: { PATH: process.env.PATH ?? "" },
        },
      );
      expect(cleanupBadArg.error).toBeUndefined();
      expect(cleanupBadArg.signal).toBeNull();
      expect(cleanupBadArg.status).toBe(1);
      expect(cleanupBadArg.stdout).toBe("");
      expect(parseSingleJsonLine(cleanupBadArg.stderr)).toMatchObject({
        level: "error",
        service: "football-log-cleanup",
        event: "log_cleanup_error",
      });

      const collectorBadConfig = spawnSync(
        process.execPath,
        [join(baseDir, "dist/collector/http.js")],
        {
          env: { PATH: process.env.PATH ?? "", NODE_ID: "B" },
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
        },
      );
      expect(collectorBadConfig.error).toBeUndefined();
      expect(collectorBadConfig.signal).toBeNull();
      expect(collectorBadConfig.status).toBe(1);
      expect(collectorBadConfig.stdout).toBe("");
      expect(parseSingleJsonLine(collectorBadConfig.stderr)).toMatchObject({
        level: "error",
        service: "football-collector",
        event: "collector_startup_error",
      });

      const collectorBadArg = spawnSync(
        process.execPath,
        [join(baseDir, "dist/collector/http.js"), "--bogus"],
        {
          env: { PATH: process.env.PATH ?? "", NODE_ID: "B" },
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
        },
      );
      expect(collectorBadArg.error).toBeUndefined();
      expect(collectorBadArg.signal).toBeNull();
      expect(collectorBadArg.status).toBe(1);
      expect(collectorBadArg.stdout).toBe("");
      expect(parseSingleJsonLine(collectorBadArg.stderr)).toMatchObject({
        level: "error",
        service: "football-collector",
        event: "collector_startup_error",
      });

      const relayBadConfig = spawnSync(
        process.execPath,
        [join(baseDir, "dist/ops/relay.js")],
        {
          env: { PATH: process.env.PATH ?? "", NODE_ID: "B" },
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
        },
      );
      expect(relayBadConfig.error).toBeUndefined();
      expect(relayBadConfig.signal).toBeNull();
      expect(relayBadConfig.status).toBe(1);
      expect(relayBadConfig.stdout).toBe("");
      expect(parseSingleJsonLine(relayBadConfig.stderr)).toMatchObject({
        level: "error",
        service: "football-relay",
        event: "relay_startup_error",
      });

      const relayBadArg = spawnSync(
        process.execPath,
        [join(baseDir, "dist/ops/relay.js"), "--bogus"],
        {
          env: { PATH: process.env.PATH ?? "", NODE_ID: "B" },
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
        },
      );
      expect(relayBadArg.error).toBeUndefined();
      expect(relayBadArg.signal).toBeNull();
      expect(relayBadArg.status).toBe(1);
      expect(relayBadArg.stdout).toBe("");
      expect(parseSingleJsonLine(relayBadArg.stderr)).toMatchObject({
        level: "error",
        service: "football-relay",
        event: "relay_startup_error",
      });

      const releaseCheckFail = spawnSync(
        process.execPath,
        [join(baseDir, "scripts/collector-release-check.mjs")],
        {
          env: {
            PATH: process.env.PATH ?? "",
            COLLECTOR_HOST: "127.0.0.1",
            COLLECTOR_PORT: String(unusedCollectorPort),
            COLLECTOR_AUTH_TOKEN: "collector-secret-token",
            RELAY_NOTIFY_HOST: "127.0.0.1",
            RELAY_NOTIFY_PORT: String(unusedRelayPort),
            RELAY_STATE_FILE: missingStateFile,
          },
          encoding: "utf8",
          timeout: SUBPROCESS_TIMEOUT_MS,
        },
      );
      expect(releaseCheckFail.error).toBeUndefined();
      expect(releaseCheckFail.signal).toBeNull();
      expect(releaseCheckFail.status).toBe(1);
      expect(releaseCheckFail.stderr).toBe("");
      expect(releaseCheckFail.stdout).toContain("RESULT FAIL");
      expect(releaseCheckFail.stdout).toContain("football-collector.service");
      expect(releaseCheckFail.stdout).toContain("football-relay.service");
    }
  });

  it("imports all 4 entrypoints via current symlink with valid runtime env without starting servers or emitting output", async () => {
    const collectorPort = await allocateEphemeralPort();
    const relayPort = await allocateEphemeralPort();
    const stateFile = join(makeTempDir("football-import-state-"), "relay-state.json");

    const script = `
      const cleanup = await import(${JSON.stringify(join(currentRoot, "dist/ops/log-cleanup.js"))});
      const collector = await import(${JSON.stringify(join(currentRoot, "dist/collector/http.js"))});
      const relay = await import(${JSON.stringify(join(currentRoot, "dist/ops/relay.js"))});
      const releaseCheck = await import(${JSON.stringify(join(currentRoot, "scripts/collector-release-check.mjs"))});
      if (typeof cleanup.main !== "function" || typeof cleanup.runLogCleanup !== "function") {
        throw new Error("missing log-cleanup exports");
      }
      if (typeof collector.startCollectorServer !== "function" || typeof collector.createCollectorServer !== "function") {
        throw new Error("missing collector exports");
      }
      if (typeof relay.startRelay !== "function" || typeof relay.createRelayServer !== "function") {
        throw new Error("missing relay exports");
      }
      if (typeof releaseCheck.runCollectorReleaseCheck !== "function") {
        throw new Error("missing release-check exports");
      }
    `;

    const importResult = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT_MS,
        env: {
          PATH: process.env.PATH ?? "",
          NODE_ID: "B",
          COLLECTOR_HOST: "127.0.0.1",
          COLLECTOR_PORT: String(collectorPort),
          COLLECTOR_AUTH_TOKEN: "collector-secret-token",
          FOOTBALL_PROVIDER_SOURCES: "fd",
          FOOTBALL_SYNC_LEAGUES: "premier_league",
          FOOTBALL_PROVIDER_KEY_FD_1: "fd-test-key",
          A_READY_URL: `http://127.0.0.1:${collectorPort}/healthz`,
          A_READY_TOKEN: "ready-secret-token",
          RELAY_AUTH_TOKEN: "relay-secret-token",
          RELAY_NOTIFY_HOST: "127.0.0.1",
          RELAY_NOTIFY_PORT: String(relayPort),
          RELAY_STATE_FILE: stateFile,
        },
      },
    );

    expect(importResult.error).toBeUndefined();
    expect(importResult.signal).toBeNull();
    expect(importResult.status).toBe(0);
    expect(importResult.stdout).toBe("");
    expect(importResult.stderr).toBe("");
    expect(existsSync(stateFile)).toBe(false);
    await assertPortUnbound(collectorPort);
    await assertPortUnbound(relayPort);
  });

  it("boots built collector and relay servers via current symlink on ephemeral ports and responds cleanly", async () => {
    const collectorBindPort = await allocateEphemeralPort();
    const relayBindPort = await allocateEphemeralPort();
    const stateFile = join(makeTempDir("football-live-state-"), "relay-state.json");
    const runnerScript = `
      const { createCollectorServer } = await import(${JSON.stringify(join(currentRoot, "dist/collector/http.js"))});
      const { loadCollectorConfig } = await import(${JSON.stringify(join(currentRoot, "dist/collector/config.js"))});
      const { RelayMonitor, createRelayServer, relayConfigFromEnv } = await import(${JSON.stringify(join(currentRoot, "dist/ops/relay.js"))});
      const collectorCfg = loadCollectorConfig(process.env);
      const collectorHandle = createCollectorServer(collectorCfg, { log: () => undefined });
      await new Promise((resolve, reject) => {
        collectorHandle.server.once("error", reject);
        collectorHandle.server.listen(collectorCfg.port, collectorCfg.host, () => resolve());
      });
      const relayCfg = relayConfigFromEnv({
        ...process.env,
        A_READY_URL: "http://127.0.0.1:" + collectorCfg.port + "/healthz",
      });
      const monitor = new RelayMonitor({ ...relayCfg, log: () => undefined });
      await monitor.init();
      const relayServer = createRelayServer(monitor, relayCfg.relayAuthToken);
      await new Promise((resolve, reject) => {
        relayServer.once("error", reject);
        relayServer.listen(relayCfg.notifyPort, relayCfg.notifyHost, () => resolve());
      });
      const shutdown = async () => {
        await collectorHandle.close();
        await new Promise((resolve) => relayServer.close(() => resolve()));
        process.exit(0);
      };
      process.once("SIGTERM", () => void shutdown());
      process.stdout.write(JSON.stringify({
        collectorPort: collectorHandle.server.address().port,
        relayPort: relayServer.address().port,
      }) + "\\n");
    `;

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", runnerScript],
      {
        env: {
          PATH: process.env.PATH ?? "",
          NODE_ID: "B",
          COLLECTOR_HOST: "127.0.0.1",
          COLLECTOR_PORT: String(collectorBindPort),
          COLLECTOR_AUTH_TOKEN: "collector-secret-token",
          FOOTBALL_PROVIDER_SOURCES: "fd",
          FOOTBALL_SYNC_LEAGUES: "premier_league",
          FOOTBALL_PROVIDER_KEY_FD_1: "fd-test-key",
          A_READY_TOKEN: "ready-secret-token",
          RELAY_AUTH_TOKEN: "relay-secret-token",
          RELAY_NOTIFY_HOST: "127.0.0.1",
          RELAY_NOTIFY_PORT: String(relayBindPort),
          RELAY_STATE_FILE: stateFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const killTimer = setTimeout(() => child.kill("SIGKILL"), SUBPROCESS_TIMEOUT_MS);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    try {
      const portsLine = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          reject(new Error(`server child exited prematurely: code=${code} signal=${signal} stderr=${stderr}`));
        });
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const nl = stdout.indexOf("\n");
          if (nl !== -1) resolve(stdout.slice(0, nl));
        });
      });

      const { collectorPort, relayPort } = JSON.parse(portsLine) as { collectorPort: number; relayPort: number };

      const healthRes = await fetch(`http://127.0.0.1:${collectorPort}/healthz`);
      expect(healthRes.status).toBe(200);

      const unauthReady = await fetch(`http://127.0.0.1:${collectorPort}/readyz`);
      expect(unauthReady.status).toBe(401);

      const authReady = await fetch(`http://127.0.0.1:${collectorPort}/readyz`, {
        headers: { Authorization: "Bearer collector-secret-token" },
      });
      expect(authReady.status).toBe(200);

      const relayUnauth = await fetch(`http://127.0.0.1:${relayPort}/internal/v1/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(relayUnauth.status).toBe(401);

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.removeAllListeners("exit");
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      child.kill("SIGTERM");
      const exitResult = await exitPromise;
      expect(exitResult.signal).toBeNull();
      expect(exitResult.code).toBe(0);
      expect(stderr).toBe("");
    } finally {
      clearTimeout(killTimer);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});
