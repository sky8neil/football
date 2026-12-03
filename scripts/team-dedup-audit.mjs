/**
 * 重复球队审计（只读）。
 *
 * 背景：2026-12-02 v0.3beta 上线国内杯赛时，ProviderTeamSyncService 还没有队名复用逻辑，
 * 一次性给杯赛建了 745 支球队，其中 93 支与五大联赛既有球队重复（英文名、无中文名），
 * 直接导致杯赛里豪门显示英文。事后靠一次性脚本收敛，脚本没入库（docs/v0.33beta.md:273）。
 *
 * 本脚本就是那个缺失的可重复工具：扫全表找出「同一家俱乐部存在多条活跃球队记录」，
 * 默认只读，发现重复时以非 0 退出，方便挂到 cron / CI 当哨兵。
 *
 * 用法：
 *   node scripts/team-dedup-audit.mjs            # 只报告
 *   node scripts/team-dedup-audit.mjs --json     # 机器可读
 *   node scripts/team-dedup-audit.mjs --strict   # 有重复即退出 1（默认已是这个行为）
 *   node scripts/team-dedup-audit.mjs --no-strict
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 按规范化队名分组，只保留「同一联赛体系内可能被同步合并」的组：
 * 同一 league_id、或两条联赛互为父子（杯赛 ↔ 顶级联赛）、或其中一条是欧冠跨联赛。
 * 不同国家的同名球队（如各地的 "Nacional"）不会被误报。
 */
export function findSuspiciousDuplicateGroups(
  teams,
  canonicalAliasKey,
  leagueById,
  teamCoreKey,
  teamNameTokens,
) {
  const canUseCore = typeof teamCoreKey === "function";
  const tokensOf = typeof teamNameTokens === "function"
    ? (name) => teamNameTokens(name)
    : (name) => canonicalAliasKey(name).split(" ").filter((token) => token.length > 0);

  const aliasGroups = new Map();
  const coreGroups = new Map();
  for (const team of teams) {
    if (team.status !== "active") continue;
    const key = canonicalAliasKey(team.name);
    if (key.length === 0) continue;
    const aliasList = aliasGroups.get(key) ?? [];
    aliasList.push(team);
    aliasGroups.set(key, aliasList);

    if (canUseCore) {
      const core = teamCoreKey(team.name);
      if (core.length === 0) continue;
      const coreList = coreGroups.get(core) ?? [];
      coreList.push(team);
      coreGroups.set(core, coreList);
    }
  }

  const suspicious = [];
  const seenMemberSets = new Set();

  const pushGroups = (map, keyPrefix, pairAllowed) => {
    for (const [key, list] of map) {
      if (list.length < 2) continue;
      const parent = list.map((_item, index) => index);
      const find = (index) => {
        let current = index;
        while (parent[current] !== current) {
          parent[current] = parent[parent[current]];
          current = parent[current];
        }
        return current;
      };
      const union = (left, right) => {
        const leftRoot = find(left);
        const rightRoot = find(right);
        if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
      };

      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          if (pairAllowed && !pairAllowed(list[i], list[j])) continue;
          if (leagueRelation(list[i].league_id, list[j].league_id, leagueById) === null) continue;
          union(i, j);
        }
      }

      const components = new Map();
      for (let index = 0; index < list.length; index += 1) {
        const root = find(index);
        const bucket = components.get(root) ?? [];
        bucket.push(index);
        components.set(root, bucket);
      }

      for (const indexes of components.values()) {
        if (indexes.length < 2) continue;
        const members = indexes
          .map((index) => list[index])
          .sort((a, b) => a.league_id.localeCompare(b.league_id) || a.name.localeCompare(b.name));
        const pairs = [];
        for (let i = 0; i < members.length; i += 1) {
          for (let j = i + 1; j < members.length; j += 1) {
            if (pairAllowed && !pairAllowed(members[i], members[j])) continue;
            const relation = leagueRelation(members[i].league_id, members[j].league_id, leagueById);
            if (relation !== null) pairs.push({ left: i, right: j, relation });
          }
        }
        if (pairs.length === 0) continue;
        const memberKey = members.map((team) => team.team_id).sort().join("|");
        if (seenMemberSets.has(memberKey)) continue;
        seenMemberSets.add(memberKey);
        suspicious.push({
          key: `${keyPrefix}${key}`,
          members: members.map((team) => ({
            team_id: team.team_id,
            name: team.name,
            name_zh: team.name_zh ?? null,
            league_id: team.league_id,
          })),
          pairs,
        });
      }
    }
  };

  // 先按 canonicalAliasKey 精确分组（兼容既有输出），再按核心名 + 词元子集补盲区。
  pushGroups(aliasGroups, "");
  pushGroups(coreGroups, "", (left, right) => {
    const a = tokensOf(left.name);
    const b = tokensOf(right.name);
    if (a.length === 0 || b.length === 0) return false;
    const [small, large] = a.length <= b.length ? [a, b] : [b, a];
    return small.every((token) => large.includes(token));
  });

  return suspicious.sort((a, b) => a.key.localeCompare(b.key));
}

/** 返回两条球队记录之间的联赛关系，null 表示不该被当成重复。 */
export function leagueRelation(leftLeagueId, rightLeagueId, leagueById) {
  if (leftLeagueId === rightLeagueId) return "same_league";
  const left = leagueById(leftLeagueId);
  const right = leagueById(rightLeagueId);
  if (left === undefined || right === undefined) return null;
  if (left.parent_league_id !== null && left.parent_league_id === rightLeagueId) return "cup_parent";
  if (right.parent_league_id !== null && right.parent_league_id === leftLeagueId) return "cup_parent";
  if (left.parent_league_id !== null && left.parent_league_id === right.parent_league_id) return "sibling_cups";
  if (
    leftLeagueId === "champions_league" &&
    right.is_cup === false &&
    rightLeagueId !== "chinese_super_league"
  ) return "champions_league";
  if (
    rightLeagueId === "champions_league" &&
    left.is_cup === false &&
    leftLeagueId !== "chinese_super_league"
  ) return "champions_league";
  const isDomesticCup = (league) =>
    league.is_cup === true &&
    league.parent_league_id !== null &&
    league.parent_league_id !== "chinese_super_league";
  if (leftLeagueId === "champions_league" && isDomesticCup(right)) return "champions_league";
  if (rightLeagueId === "champions_league" && isDomesticCup(left)) return "champions_league";
  return null;
}

function required(value, message) {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(message);
  return value.trim();
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" }, strict: { type: "boolean" }, "no-strict": { type: "boolean" } },
    strict: true,
    allowPositionals: false,
  });
  const strict = values["no-strict"] === true ? false : true;

  const url = required(env.FOOTBALL_DATABASE_URL, "FOOTBALL_DATABASE_URL is required");
  const schema = required(env.FOOTBALL_DATABASE_SCHEMA, "FOOTBALL_DATABASE_SCHEMA is required");
  const namespace = required(env.FOOTBALL_RESOURCE_NAMESPACE, "FOOTBALL_RESOURCE_NAMESPACE is required");

  const { canonicalAliasKey, teamCoreKey, teamNameTokens } = await import("../dist/application/provider-team-sync.js");
  const { findSupportedLeagueById } = await import("../dist/domain/config.js");
  const { createPostgresAppRepository } = await import("../dist/gateway/repository-factory.js");
  const pg = await import("pg");
  const Pg = pg.default ?? pg;

  const pool = new Pg.Pool({ connectionString: url });
  try {
    const repo = createPostgresAppRepository(pool, {
      database_url: url,
      database_schema: schema,
      resource_namespace: namespace,
    });
    const teams = await repo.teams.findAll();
    const groups = findSuspiciousDuplicateGroups(teams, canonicalAliasKey, findSupportedLeagueById, teamCoreKey, teamNameTokens);
    const active = teams.filter((team) => team.status === "active").length;
    const inactive = teams.length - active;

    if (values.json === true) {
      console.log(JSON.stringify({ active, inactive, suspicious_groups: groups.length, groups }, null, 2));
    } else {
      console.log(`活跃球队 ${active} 支 / 失活 ${inactive} 支`);
      console.log(groups.length === 0 ? "未发现疑似重复球队 ✅" : `发现 ${groups.length} 组疑似重复球队 ❌`);
      for (const group of groups) {
        console.log(`\n[${group.key}]`);
        for (const member of group.members) {
          console.log(`  ${member.league_id.padEnd(16)} ${member.name}${member.name_zh === null ? "" : ` / ${member.name_zh}`}  ${member.team_id}`);
        }
      }
    }
    if (strict && groups.length > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
