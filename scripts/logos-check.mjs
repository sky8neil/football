import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import Module from "node:module";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const loaded = new Map();

function loadCommonJs(filePath) {
  const filename = resolve(filePath);
  const cached = loaded.get(filename);
  if (cached) return cached.exports;

  const module = new Module(filename);
  module.filename = filename;
  module.paths = Module._nodeModulePaths(dirname(filename));
  loaded.set(filename, module);

  const nodeRequire = Module.createRequire(filename);
  module.require = (id) => {
    if (id.startsWith(".")) return loadCommonJs(nodeRequire.resolve(id));
    return nodeRequire(id);
  };
  module._compile(readFileSync(filename, "utf8"), filename);
  module.loaded = true;
  return module.exports;
}

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const miniProgramRoot = resolve(scriptDirectory, "../miniprogram");
const { getTeamLogo, PLACEHOLDER, MANIFEST } = loadCommonJs(resolve(scriptDirectory, "../miniprogram/utils/logo-registry.js"));
const MAX_LOGO_EDGE = 128;
const MAX_LOGO_BYTES = 100 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parsePngSize(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function validateLogoAssets() {
  const problems = [];
  const paths = new Set([PLACEHOLDER]);
  for (const league of Object.values(MANIFEST)) {
    if (league && typeof league.logo === "string") paths.add(league.logo);
    for (const logo of Object.values((league && league.teams) || {})) {
      if (typeof logo === "string") paths.add(logo);
    }
  }

  for (const logoPath of paths) {
    const file = resolve(miniProgramRoot, "pages", "matches", logoPath);
    const isPlaceholder = logoPath === PLACEHOLDER || logoPath.includes("/placeholders/");
    if (!existsSync(file)) {
      problems.push(`missing asset: ${logoPath}`);
      continue;
    }
    const extension = extname(file).toLowerCase();
    if (extension !== ".png") {
      problems.push(`logo must be PNG: ${logoPath}`);
    }
    if (statSync(file).size > MAX_LOGO_BYTES) {
      problems.push(`logo exceeds ${MAX_LOGO_BYTES} bytes: ${logoPath}`);
    }
    if (!isPlaceholder && extension === ".png") {
      const dimensions = parsePngSize(readFileSync(file));
      if (!dimensions) {
        problems.push(`invalid PNG: ${logoPath}`);
      } else if (Math.max(dimensions.width, dimensions.height) > MAX_LOGO_EDGE) {
        problems.push(`logo exceeds ${MAX_LOGO_EDGE}px: ${logoPath} (${dimensions.width}x${dimensions.height})`);
      }
    }
  }

  for (const folder of ["teams", "leagues", "cup"]) {
    const directory = resolve(miniProgramRoot, "assets", "logos", folder);
    if (!existsSync(directory)) continue;
    for (const relativePath of readdirSync(directory, { recursive: true })) {
      const lower = String(relativePath).toLowerCase();
      if (lower.endsWith(".webp") || lower.endsWith(".svg")) {
        problems.push(`stale non-PNG asset remains: ${folder}/${relativePath}`);
      }
    }
  }
  return problems;
}

const assetProblems = validateLogoAssets();
if (assetProblems.length > 0) {
  console.error("Logo asset validation failed:");
  for (const problem of assetProblems) console.error(`- ${problem}`);
  process.exit(1);
}

const inputArg = process.argv.indexOf("--input");

if (inputArg < 0 || !process.argv[inputArg + 1]) {
  console.error("Usage: npm run logos:check -- --input <normalized-provider-sample.json>");
  console.error('Input: { "fixtures": [{ "league_id": "premier_league", "teams": [{ "id": "57", "name": "Arsenal FC" }] }] }');
  process.exitCode = 2;
} else {
  const input = JSON.parse(await readFile(resolve(process.argv[inputArg + 1]), "utf8"));
  const fixtures = Array.isArray(input) ? input : input.fixtures;
  if (!Array.isArray(fixtures)) throw new Error("Input must contain a fixtures array");

  const teams = new Map();
  for (const row of fixtures) {
    if (!row || typeof row.league_id !== "string" || !Array.isArray(row.teams)) continue;
    for (const team of row.teams) {
      if (!team || typeof team.name !== "string") continue;
      teams.set(`${row.league_id}:${team.id ?? team.name}`, {
        league_id: row.league_id,
        provider_team_id: team.id == null ? null : String(team.id),
        name: team.name,
        matched: getTeamLogo(row.league_id, team.name) !== PLACEHOLDER,
      });
    }
  }

  const rows = [...teams.values()];
  const unmatched = rows.filter((row) => !row.matched);
  console.log(JSON.stringify({ total: rows.length, matched: rows.length - unmatched.length, unmatched }, null, 2));
  if (unmatched.length > 0) process.exitCode = 1;
}
