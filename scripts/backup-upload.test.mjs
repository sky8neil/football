import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();
const UPLOAD_SCRIPT = resolve(REPO_ROOT, "ops/backup/football-backup-upload.sh");
const SEG_SCRIPT = resolve(REPO_ROOT, "ops/backup/wal-segment.mjs");
const SEG_SIZE = 16 * 1024 * 1024;

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function segName(timeline, index) {
  const high = Math.floor(index / 0x100);
  const low = index % 0x100;
  return (
    timeline.toString(16).toUpperCase().padStart(8, "0")
    + high.toString(16).toUpperCase().padStart(8, "0")
    + low.toString(16).toUpperCase().padStart(8, "0")
  );
}

function lsnForSeg(index, offset = 0x100) {
  const hi = Math.floor(index / 0x100);
  const lo = (index % 0x100) * SEG_SIZE + offset;
  return `${hi.toString(16).toUpperCase()}/${lo.toString(16).toUpperCase()}`;
}

function createHarness() {
  const root = mkdtempSync(join(tmpdir(), "fb-backup-test-"));
  tempDirs.push(root);
  const backupRoot = join(root, "backup");
  const restoreDir = join(root, "restore");
  const resticRepo = join(root, "restic-cn");
  const pwFile = join(root, "restic-cn.pw");
  const binDir = join(root, "bin");
  const stateFile = join(root, "pg-state.json");
  const verifyScript = join(root, "mock-verify.sh");
  const verifyCallsFile = join(root, "verify-calls.log");
  const verifyControlFile = join(root, "verify-mode.txt");

  mkdirSync(join(backupRoot, "base"), { recursive: true });
  mkdirSync(join(backupRoot, "config"), { recursive: true });
  mkdirSync(join(backupRoot, "wal_receive"), { recursive: true });
  mkdirSync(join(backupRoot, "wal_published"), { recursive: true });
  mkdirSync(join(backupRoot, "markers"), { recursive: true });
  mkdirSync(join(backupRoot, "manifests", "cn"), { recursive: true });
  mkdirSync(join(backupRoot, ".locks"), { recursive: true });
  mkdirSync(restoreDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(pwFile, "secret\n");
  writeFileSync(verifyControlFile, "pass\n");
  writeFileSync(stateFile, JSON.stringify({ rows: {}, seq: 1 }, null, 2));

  // Mock verify script controlled by verifyControlFile ("pass" | "fail")
  writeFileSync(
    verifyScript,
    `#!/usr/bin/env bash
set -euo pipefail
TARGET="\${1:?}"
MANIFEST="\${2:-}"
printf '%s %s\\n' "\${TARGET}" "\${MANIFEST}" >> "${verifyCallsFile}"
MODE="$(cat "${verifyControlFile}" 2>/dev/null || echo pass)"
if [ "\${MODE}" = "pass" ]; then
  exit 0
fi
exit 1
`,
  );
  chmodSync(verifyScript, 0o755);

  // Mock pg_controldata
  writeFileSync(
    join(binDir, "pg_controldata"),
    `#!/usr/bin/env bash
set -euo pipefail
DIR="\${1:?}"
TL="$(cat "\${DIR}/PG_TIMELINE" 2>/dev/null || echo 1)"
printf "Latest checkpoint's TimeLineID:        %s\\n" "\${TL}"
`,
  );
  chmodSync(join(binDir, "pg_controldata"), 0o755);

  // Mock restic (real directory copy + snapshot restore)
  writeFileSync(
    join(binDir, "restic"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let repo = "";
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-r") { repo = args[++i]; }
  else rest.push(args[i]);
}
const cmd = rest[0];
const metaFile = path.join(repo, "meta.json");
function load() {
  if (!fs.existsSync(metaFile)) return null;
  return JSON.parse(fs.readFileSync(metaFile, "utf8"));
}
function save(m) {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(metaFile, JSON.stringify(m, null, 2));
}
function copyEntry(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      copyEntry(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}
if (cmd === "init") {
  save({ seq: 0, snapshots: {} });
  process.exit(0);
}
if (cmd === "snapshots") {
  const m = load();
  if (!m) process.exit(1);
  const id = rest[1];
  if (id && !m.snapshots[id]) process.exit(1);
  process.exit(0);
}
if (cmd === "backup") {
  const m = load();
  if (!m) process.exit(1);
  m.seq += 1;
  const id = "snap" + String(m.seq).padStart(8, "0");
  const paths = [];
  for (let i = 1; i < rest.length; i++) {
    if (rest[i] === "--tag" || rest[i] === "--host") { i++; continue; }
    if (rest[i] === "--json") continue;
    paths.push(rest[i]);
  }
  const snapDir = path.join(repo, "snaps", id);
  fs.mkdirSync(snapDir, { recursive: true });
  for (const p of paths) {
    copyEntry(p, path.join(snapDir, path.basename(p)));
  }
  m.snapshots[id] = { id, paths };
  save(m);
  process.stdout.write(JSON.stringify({ message_type: "summary", snapshot_id: id }) + "\\n");
  process.exit(0);
}
if (cmd === "restore") {
  const m = load();
  const id = rest[1];
  if (!m || !m.snapshots[id]) process.exit(1);
  let target = "";
  for (let i = 2; i < rest.length; i++) {
    if (rest[i] === "--target") target = rest[++i];
  }
  const snapDir = path.join(repo, "snaps", id);
  copyEntry(snapDir, target);
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(join(binDir, "restic"), 0o755);

  // Shared fake PG engine used by both psql stub and node --import preload for pg.Client
  const pgEnginePath = join(root, "fake-pg.cjs");
  writeFileSync(
    pgEnginePath,
    `const fs = require("node:fs");
const SEG_SIZE = ${SEG_SIZE};
function loadState(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function saveState(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
function parseLsn(lsn) {
  const [hi, lo] = String(lsn).split("/");
  return (BigInt("0x" + hi) << 32n) + BigInt("0x" + lo);
}
function walFileName(lsn, tl = 1) {
  const val = parseLsn(lsn);
  const seg = val / BigInt(SEG_SIZE);
  const hi = (seg >> 8n).toString(16).toUpperCase().padStart(8, "0");
  const lo = (seg & 0xFFn).toString(16).toUpperCase().padStart(8, "0");
  return Number(tl).toString(16).toUpperCase().padStart(8, "0") + hi + lo;
}
function defaultRow(target, enabled) {
  return {
    target,
    enabled: Boolean(enabled),
    base_id: null,
    timeline: null,
    wal_end_lsn: null,
    recoverable_at: null,
    verified_at: null,
    last_error: null,
    bytes: null,
    manifest_snapshot_id: null,
    verified_manifest_snapshot_id: null,
    candidate_base_id: null,
    candidate_base_snapshot_id: null,
    candidate_timeline: null,
    candidate_bytes: null,
    stage_errors: {},
    published_marker_id: null,
    previous_base_id: null,
    previous_manifest_snapshot_id: null,
    previous_wal_snapshot_id: null,
    previous_marker_id: null,
    previous_timeline: null,
    base_snapshot_id: null,
    wal_snapshot_id: null,
    published_index_json: null,
    index_export_pending: false,
    verifying_manifest_snapshot_id: null,
    verifying_started_at: null,
  };
}
function createClient(stateFile) {
  let txSnapshot = null;
  let working = null;
  function db() { return working || loadState(stateFile); }
  return {
    async connect() {},
    async end() {},
    async query(sql, params = []) {
      const s = sql.trim();
      if (s === "BEGIN") {
        txSnapshot = loadState(stateFile);
        working = JSON.parse(JSON.stringify(txSnapshot));
        return { rows: [], rowCount: 0 };
      }
      if (s === "COMMIT") {
        if (working) saveState(stateFile, working);
        txSnapshot = null;
        working = null;
        return { rows: [], rowCount: 0 };
      }
      if (s === "ROLLBACK") {
        txSnapshot = null;
        working = null;
        return { rows: [], rowCount: 0 };
      }
      const data = db();
      if (s.startsWith("INSERT INTO")) {
        const [target, enabled] = params;
        if (!data.rows[target]) data.rows[target] = defaultRow(target, enabled);
        if (!working) saveState(stateFile, data);
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("FOR UPDATE")) {
        const target = params[0];
        const row = data.rows[target];
        return { rows: row ? [JSON.parse(JSON.stringify(row))] : [], rowCount: row ? 1 : 0 };
      }
      if (s.includes("SET index_export_pending = false")) {
        const [target] = params;
        if (data.rows[target]) data.rows[target].index_export_pending = false;
        if (!working) saveState(stateFile, data);
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("published_index_json=$25::jsonb")) {
        const target = params[0];
        const row = data.rows[target];
        const nextMarker = BigInt(params[8]);
        if (row.published_marker_id !== null && BigInt(row.published_marker_id) >= nextMarker) {
          return { rows: [], rowCount: 0 };
        }
        row.enabled = params[1];
        row.base_id = params[2];
        row.timeline = params[3];
        row.wal_end_lsn = params[4];
        row.recoverable_at = params[5] ? new Date(params[5]).toISOString() : null;
        row.bytes = params[6];
        row.manifest_snapshot_id = params[7];
        row.published_marker_id = String(params[8]);
        row.previous_base_id = params[9];
        row.previous_manifest_snapshot_id = params[10];
        row.previous_wal_snapshot_id = params[11];
        row.previous_marker_id = params[12];
        row.previous_timeline = params[13];
        row.candidate_base_id = params[14];
        row.candidate_base_snapshot_id = params[15];
        row.candidate_timeline = params[16];
        row.candidate_bytes = params[17];
        row.stage_errors = JSON.parse(params[18]);
        row.last_error = params[19] ? null : JSON.parse(params[20]);
        row.base_snapshot_id = params[22];
        row.wal_snapshot_id = params[23];
        row.published_index_json = params[24] ? JSON.parse(params[24]) : null;
        row.index_export_pending = params[25];
        if (params[26]) {
          row.verified_manifest_snapshot_id = params[27];
          row.verified_at = params[28] ? new Date(params[28]).toISOString() : null;
        }
        if (!working) saveState(stateFile, data);
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith("UPDATE") && s.includes("stage_errors=$33::jsonb")) {
        const target = params[0];
        const row = data.rows[target];
        row.enabled = params[1];
        if (!params[2]) row.base_id = params[3];
        if (!params[4]) row.timeline = params[5];
        if (!params[6]) row.wal_end_lsn = params[7];
        if (!params[8]) row.recoverable_at = params[9] ? new Date(params[9]).toISOString() : null;
        if (params[14] === false) row.last_error = params[15] ? null : JSON.parse(params[16]);
        if (!params[24]) row.candidate_base_id = params[25];
        if (!params[26]) row.candidate_base_snapshot_id = params[27];
        if (!params[28]) row.candidate_timeline = params[29];
        if (!params[30]) row.candidate_bytes = params[31];
        row.stage_errors = JSON.parse(params[32]);
        if (!working) saveState(stateFile, data);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}
module.exports = { loadState, saveState, parseLsn, walFileName, createClient };
`,
  );

  // Preload script that intercepts `pg` import in child node processes
  const preloadPath = join(root, "pg-preload.mjs");
  writeFileSync(
    preloadPath,
    `import { registerHooks } from "node:module";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const fakePgUrl = "data:text/javascript," + encodeURIComponent(\`
  import { createRequire } from "node:module";
  const req = createRequire(${JSON.stringify(pgEnginePath)});
  const eng = req(${JSON.stringify(pgEnginePath)});
  class Client {
    constructor() { return eng.createClient(process.env.FAKE_PG_STATE_FILE); }
  }
  export default { Client };
  export { Client };
\`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "pg") {
      return { shortCircuit: true, url: fakePgUrl };
    }
    return nextResolve(specifier, context);
  },
});
`,
  );

  // Mock psql script reading the exact same FAKE_PG_STATE_FILE
  writeFileSync(
    join(binDir, "psql"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const eng = require(${JSON.stringify(pgEnginePath)});
const args = process.argv.slice(2);
const vars = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-v" && args[i + 1]) {
    const kv = args[++i];
    const eq = kv.indexOf("=");
    if (eq > 0) vars[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
}
const sql = fs.readFileSync(0, "utf8");
const state = eng.loadState(process.env.FAKE_PG_STATE_FILE);

if (sql.includes("wal_segment_size")) {
  process.stdout.write("${SEG_SIZE}\\n");
} else if (sql.includes("pg_walfile_name")) {
  const lsn = vars.sampled_lsn || "0/0";
  process.stdout.write((lsn === "0/0" ? "" : eng.walFileName(lsn, 1)) + "\\n");
} else if (sql.includes(":'latest_lsn'::pg_lsn")) {
  const latest = eng.parseLsn(vars.latest_lsn);
  const start = eng.parseLsn(vars.start_lsn);
  const stop = eng.parseLsn(vars.stop_lsn || vars.start_lsn);
  process.stdout.write((latest >= start && latest >= stop ? "1" : "0") + "\\n");
} else if (sql.includes("index_export_pending = true")) {
  const r = state.rows[vars.target];
  const txt = r && r.index_export_pending && r.published_index_json ? JSON.stringify(r.published_index_json) : "";
  process.stdout.write(txt + "\\n");
} else if (sql.includes("'has_wal_gap'")) {
  const s = state.rows[vars.target];
  if (!s) {
    process.stdout.write("\\n");
  } else {
    const hasGap = ["local", vars.target].some((t) => {
      const r = state.rows[t];
      return Boolean(r && r.stage_errors && r.stage_errors.wal_gap !== undefined && r.stage_errors.wal_gap !== null);
    });
    const hasCandErr = Boolean(s.stage_errors && s.stage_errors.candidate_verify !== undefined && s.stage_errors.candidate_verify !== null);
    process.stdout.write(JSON.stringify({
      base_id: s.base_id,
      base_snapshot_id: s.base_snapshot_id,
      timeline: s.timeline,
      published_marker_id: s.published_marker_id === null ? null : Number(s.published_marker_id),
      candidate_base_id: s.candidate_base_id,
      candidate_base_snapshot_id: s.candidate_base_snapshot_id,
      candidate_timeline: s.candidate_timeline,
      candidate_bytes: s.candidate_bytes,
      manifest_snapshot_id: s.manifest_snapshot_id,
      verified_manifest_snapshot_id: s.verified_manifest_snapshot_id,
      recoverable_at: s.recoverable_at,
      has_wal_gap: hasGap,
      has_candidate_error: hasCandErr,
    }) + "\\n");
  }
} else if (sql.includes("SELECT CASE WHEN EXISTS")) {
  const hasGap = ["local", vars.target].some((t) => {
    const r = state.rows[t];
    return Boolean(r && r.stage_errors && r.stage_errors.wal_gap !== undefined && r.stage_errors.wal_gap !== null);
  });
  process.stdout.write((hasGap ? "1" : "0") + "\\n");
} else if (sql.includes("SELECT COALESCE(published_marker_id::text")) {
  const r = state.rows[vars.target];
  process.stdout.write((r && r.published_marker_id !== null ? String(r.published_marker_id) : "") + "\\n");
}
`,
  );
  chmodSync(join(binDir, "psql"), 0o755);

  function createBase(baseId, startSegIdx, timeline = 1) {
    const baseDir = join(backupRoot, "base", baseId);
    mkdirSync(join(baseDir, "global"), { recursive: true });
    mkdirSync(join(baseDir, "pg_wal"), { recursive: true });
    writeFileSync(join(baseDir, "PG_VERSION"), "16\n");
    writeFileSync(join(baseDir, "global", "pg_control"), "control");
    writeFileSync(join(baseDir, "PG_TIMELINE"), String(timeline));
    const sName = segName(timeline, startSegIdx);
    const startLsn = lsnForSeg(startSegIdx, 0x20);
    const stopLsn = lsnForSeg(startSegIdx, 0x80);
    writeFileSync(
      join(baseDir, "backup_label"),
      `START WAL LOCATION: ${startLsn} (file ${sName})\nSTOP WAL LOCATION: ${stopLsn} (file ${sName})\n`,
    );
    writeFileSync(join(baseDir, "pg_wal", sName), `wal-${sName}`);
    writeFileSync(join(backupRoot, "config", `base-${baseId}.txt`), "verified_backup=1\n");
    writeFileSync(join(backupRoot, "latest_base_id"), baseId);
  }

  function addMarkerAndWal(markerId, segIdx, timeline = 1) {
    const sName = segName(timeline, segIdx);
    writeFileSync(join(backupRoot, "wal_receive", sName), `wal-${sName}-${markerId}`);
    const lsn = lsnForSeg(segIdx, 0x200 + markerId);
    const at = `2026-12-16T00:${String(markerId).padStart(2, "0")}:00.000Z`;
    writeFileSync(
      join(backupRoot, "markers", `${at}.json`),
      JSON.stringify({
        marker_id: markerId,
        committed_at: at,
        lsn,
        recovery_target_type: "lsn",
        recovery_target_value: lsn,
        recovery_target_inclusive: true,
      }) + "\n",
    );
  }

  function readState() {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  }

  function writeState(mutator) {
    const s = readState();
    mutator(s);
    writeFileSync(stateFile, JSON.stringify(s, null, 2));
  }

  function runUpload(stream, extraEnv = {}) {
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      NODE_OPTIONS: `--import ${preloadPath}`,
      FAKE_PG_STATE_FILE: stateFile,
      FOOTBALL_BACKUP_ROOT: backupRoot,
      FOOTBALL_DATABASE_URL: "postgres://fake/db",
      FOOTBALL_DATABASE_SCHEMA: "football_test",
      FOOTBALL_RESTORE_DIR: restoreDir,
      BACKUP_CN_ENABLED: "true",
      BACKUP_CN_RESTIC_REPO: resticRepo,
      BACKUP_CN_RESTIC_PASSWORD_FILE: pwFile,
      BACKUP_VERIFY_SCRIPT: verifyScript,
      BACKUP_CANDIDATE_BACKOFF_BASE_SECONDS: "0",
      ...extraEnv,
    };
    try {
      const stdout = execFileSync("bash", [UPLOAD_SCRIPT, "cn", stream], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      return {
        code: err.status ?? 1,
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr ?? ""),
      };
    }
  }

  function readVerifyCalls() {
    if (!existsSync(verifyCallsFile)) return [];
    return readFileSync(verifyCallsFile, "utf8").trim().split("\n").filter(Boolean);
  }

  function readIndex() {
    const file = join(backupRoot, "manifests", "cn", "published-index.json");
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  }

  return {
    root,
    backupRoot,
    restoreDir,
    stateFile,
    preloadPath,
    verifyScript,
    verifyControlFile,
    createBase,
    addMarkerAndWal,
    readState,
    writeState,
    runUpload,
    readVerifyCalls,
    readIndex,
  };
}

describe("[R5-08/R5-09] football-backup-upload.sh behavioral tests", () => {
  it("[R5-08] blocks initial publish when verify script is missing, restore dir is empty, skip=true, or verify fails, then promotes once on pass", () => {
    const h = createHarness();
    h.createBase("base-1", 1);
    h.addMarkerAndWal(1, 1);
    expect(h.runUpload("base").code).toBe(0);

    // 1. Verify script missing
    const rMissing = h.runUpload("wal", { BACKUP_VERIFY_SCRIPT: join(h.root, "does-not-exist.sh") });
    expect(rMissing.code).not.toBe(0);
    expect(h.readState().rows.cn.base_id).toBeNull();
    expect(h.readIndex()).toBeNull();

    // 2. Restore dir empty
    const rNoRestore = h.runUpload("wal", { FOOTBALL_RESTORE_DIR: "" });
    expect(rNoRestore.code).not.toBe(0);
    expect(h.readState().rows.cn.base_id).toBeNull();
    expect(h.readIndex()).toBeNull();

    // 3. BACKUP_SKIP_CANDIDATE_VERIFY=true
    const rSkip = h.runUpload("wal", { BACKUP_SKIP_CANDIDATE_VERIFY: "true" });
    expect(rSkip.code).not.toBe(0);
    expect(h.readState().rows.cn.base_id).toBeNull();
    expect(h.readIndex()).toBeNull();

    // 4. Verify script fails
    writeFileSync(h.verifyControlFile, "fail\n");
    const rFail = h.runUpload("wal");
    expect(rFail.code).not.toBe(0);
    expect(h.readState().rows.cn.base_id).toBeNull();
    expect(h.readState().rows.cn.stage_errors.candidate_verify).toBeDefined();
    expect(h.readIndex()).toBeNull();

    // 5. Verify passes -> promotes ONCE
    writeFileSync(h.verifyControlFile, "pass\n");
    const rOk = h.runUpload("wal");
    expect(rOk.code).toBe(0);
    const st = h.readState().rows.cn;
    expect(st.base_id).toBe("base-1");
    expect(st.published_marker_id).toBe("1");
    expect(st.previous_base_id).toBeNull();
    expect(st.stage_errors.candidate_verify).toBeUndefined();
    expect(st.last_error).toBeNull();
    expect(h.readIndex()).toMatchObject({ base_id: "base-1", marker_id: 1 });
  });

  it("[R5-08] blocks cross-base promotion on missing preconditions/skip/failure/mismatch without rotating previous or overwriting index", () => {
    const h = createHarness();
    h.createBase("base-1", 1);
    h.addMarkerAndWal(10, 1);
    writeFileSync(h.verifyControlFile, "pass\n");
    expect(h.runUpload("all").code).toBe(0);
    const beforeIndex = h.readIndex();
    expect(beforeIndex).toMatchObject({ base_id: "base-1", marker_id: 10 });

    // Upload new candidate base-2 (marker stays at 10 first -> old chain has nothing newer)
    h.createBase("base-2", 2);
    h.addMarkerAndWal(10, 2); // seg 2 present so candidate chain is continuous
    expect(h.runUpload("base").code).toBe(0);

    for (const extra of [
      { BACKUP_VERIFY_SCRIPT: join(h.root, "missing.sh") },
      { FOOTBALL_RESTORE_DIR: "" },
      { BACKUP_SKIP_CANDIDATE_VERIFY: "true" },
    ]) {
      const res = h.runUpload("wal", extra);
      expect(res.code).not.toBe(0);
      const row = h.readState().rows.cn;
      expect(row.base_id).toBe("base-1");
      expect(row.previous_base_id).toBeNull();
      expect(row.candidate_base_id).toBe("base-2");
      expect(h.readIndex()).toEqual(beforeIndex);
    }

    // Mismatched verify record rejected directly by status layer
    const mismatchRes = execFileSync("node", [
      resolve(REPO_ROOT, "ops/backup/football-backup-status.mjs"),
      JSON.stringify({
        cn: {
          chain_publish: true,
          published_marker_id: 11,
          base_id: "base-2",
          timeline: 1,
          manifest_snapshot_id: "man-cand-11",
          base_snapshot_id: "snap00000004",
          wal_snapshot_id: "snap00000005",
          verify_target: "cn",
          verify_base_id: "base-2",
          verify_base_snapshot_id: "snap00000004",
          verified_manifest_snapshot_id: "man-WRONG",
          verified_at: "2026-12-16T01:00:00.000Z",
        },
      }),
    ], {
      env: {
        ...process.env,
        NODE_OPTIONS: `--import ${h.preloadPath}`,
        FAKE_PG_STATE_FILE: h.stateFile,
        FOOTBALL_DATABASE_URL: "postgres://fake/db",
        FOOTBALL_DATABASE_SCHEMA: "football_test",
        BACKUP_CN_ENABLED: "true",
      },
      encoding: "utf8",
    });
    expect(JSON.parse(mismatchRes).results.cn.rejected).toBe(true);
    expect(h.readState().rows.cn.base_id).toBe("base-1");
    expect(h.readState().rows.cn.previous_base_id).toBeNull();
    expect(h.readIndex()).toEqual(beforeIndex);

    // Failing verify script
    writeFileSync(h.verifyControlFile, "fail\n");
    expect(h.runUpload("wal").code).not.toBe(0);
    expect(h.readState().rows.cn.base_id).toBe("base-1");
    expect(h.readState().rows.cn.previous_base_id).toBeNull();
    expect(h.readIndex()).toEqual(beforeIndex);

    // Matching verification with marker 11 promotes ONCE
    h.addMarkerAndWal(11, 3);
    writeFileSync(h.verifyControlFile, "pass\n");
    expect(h.runUpload("wal").code).toBe(0);
    const promoted = h.readState().rows.cn;
    expect(promoted.base_id).toBe("base-2");
    expect(promoted.published_marker_id).toBe("11");
    expect(promoted.previous_base_id).toBe("base-1");
    expect(promoted.previous_marker_id).toBe("10");
    expect(h.readIndex()).toMatchObject({ base_id: "base-2", marker_id: 11 });

    // Re-running on same marker 11 does not rotate previous_base_id again
    expect(h.runUpload("wal").code).toBe(0);
    expect(h.readState().rows.cn.previous_base_id).toBe("base-1");
    expect(h.readState().rows.cn.previous_marker_id).toBe("10");
  });

  it("[R5-09] advances old chain for 3 consecutive failing candidate markers, keeps candidate error, uses backoff, and switches on recovery", () => {
    const h = createHarness();
    h.createBase("base-1", 1);
    h.addMarkerAndWal(10, 1);
    writeFileSync(h.verifyControlFile, "pass\n");
    expect(h.runUpload("all").code).toBe(0);

    // Upload candidate base-2 starting at seg 2
    h.createBase("base-2", 2);
    expect(h.runUpload("base").code).toBe(0);

    // Fail candidate verification across 3 consecutive new markers (11, 12, 13)
    writeFileSync(h.verifyControlFile, "fail\n");
    // Also test backoff: t=1000 runs verify (fail -> backoff 60s until 1060), t=1010 skips verify, t=1060 retries verify (fail -> backoff 120s until 1180)
    h.addMarkerAndWal(11, 2);
    const r11 = h.runUpload("wal", { BACKUP_CANDIDATE_BACKOFF_BASE_SECONDS: "60", BACKUP_NOW_EPOCH: "1000" });
    expect(r11.code).toBe(0);
    expect(h.readVerifyCalls()).toHaveLength(2);
    let row = h.readState().rows.cn;
    expect(row.base_id).toBe("base-1");
    expect(row.published_marker_id).toBe("11");
    expect(row.candidate_base_id).toBe("base-2");
    expect(row.stage_errors.candidate_verify).toBeDefined();
    expect(row.last_error).toBeDefined();
    expect(h.readIndex()).toMatchObject({ base_id: "base-1", marker_id: 11 });
    const manifest11 = readFileSync(
      join(h.backupRoot, "manifests", "cn", h.readIndex().manifest_file),
      "utf8",
    );
    expect(JSON.parse(manifest11).base_id).toBe("base-1");
    expect(JSON.parse(manifest11).segments).toContain(segName(1, 1));

    // Marker 12 within backoff window -> verify script NOT called again, old chain STILL advances to 12 and keeps candidate error
    h.addMarkerAndWal(12, 3);
    const r12 = h.runUpload("wal", { BACKUP_CANDIDATE_BACKOFF_BASE_SECONDS: "60", BACKUP_NOW_EPOCH: "1010" });
    expect(r12.code).toBe(0);
    expect(h.readVerifyCalls()).toHaveLength(2);
    row = h.readState().rows.cn;
    expect(row.base_id).toBe("base-1");
    expect(row.published_marker_id).toBe("12");
    expect(row.stage_errors.candidate_verify).toBeDefined();
    expect(h.readIndex()).toMatchObject({ base_id: "base-1", marker_id: 12 });

    // Marker 13 after backoff expires -> verify script retried and fails, old chain STILL advances to 13
    h.addMarkerAndWal(13, 4);
    const r13 = h.runUpload("wal", { BACKUP_CANDIDATE_BACKOFF_BASE_SECONDS: "60", BACKUP_NOW_EPOCH: "1060" });
    expect(r13.code).toBe(0);
    expect(h.readVerifyCalls()).toHaveLength(3);
    row = h.readState().rows.cn;
    expect(row.base_id).toBe("base-1");
    expect(row.published_marker_id).toBe("13");
    expect(row.stage_errors.candidate_verify).toBeDefined();
    expect(row.last_error).toBeDefined();
    expect(h.readIndex()).toMatchObject({ base_id: "base-1", marker_id: 13 });

    // Recovery: verify passes on marker 14 once backoff (1060 + 120 = 1180) expires -> promotes base-2!
    h.addMarkerAndWal(14, 5);
    writeFileSync(h.verifyControlFile, "pass\n");
    const r14 = h.runUpload("wal", { BACKUP_CANDIDATE_BACKOFF_BASE_SECONDS: "60", BACKUP_NOW_EPOCH: "1180" });
    expect(r14.code).toBe(0);
    expect(h.readVerifyCalls()).toHaveLength(4);
    row = h.readState().rows.cn;
    expect(row.base_id).toBe("base-2");
    expect(row.published_marker_id).toBe("14");
    expect(row.previous_base_id).toBe("base-1");
    expect(row.previous_marker_id).toBe("10");
    expect(row.candidate_base_id).toBeNull();
    expect(row.stage_errors.candidate_verify).toBeUndefined();
    expect(row.last_error).toBeNull();
    expect(h.readIndex()).toMatchObject({ base_id: "base-2", marker_id: 14 });
  });

  it("[R5-09] stops old chain progression when wal-gap exists while keeping alerts", () => {
    const h = createHarness();
    h.createBase("base-1", 1);
    h.addMarkerAndWal(10, 1);
    writeFileSync(h.verifyControlFile, "pass\n");
    expect(h.runUpload("all").code).toBe(0);

    h.createBase("base-2", 2);
    expect(h.runUpload("base").code).toBe(0);

    // Activate wal-gap
    writeFileSync(join(h.backupRoot, ".locks", "wal-gap"), "base-1\n");
    h.writeState((s) => {
      s.rows.local = {
        target: "local",
        enabled: true,
        stage_errors: { wal_gap: { message: "WAL gap detected" } },
        last_error: { message: "WAL gap detected" },
      };
    });

    h.addMarkerAndWal(11, 2);
    writeFileSync(h.verifyControlFile, "fail\n");
    const res = h.runUpload("wal");
    expect(res.code).not.toBe(0);
    const row = h.readState().rows.cn;
    expect(row.base_id).toBe("base-1");
    expect(row.published_marker_id).toBe("10");
    expect(row.stage_errors.candidate_verify).toBeDefined();
    expect(h.readState().rows.local.stage_errors.wal_gap).toBeDefined();
    expect(h.readIndex()).toMatchObject({ base_id: "base-1", marker_id: 10 });
  });
});
