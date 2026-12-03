/**
 * 重复球队审计（只读）。
 *
 * 背景：2026-12-02 v0.3beta 上线国内杯赛时，BSD 作为新数据源首次同步球队，
 * 93 支五大联赛球队在库里早已由 football_data 存在（Arsenal FC / fd:57），
 * BSD 用新 id（18）不认识它们，于是建了同名新队（Arsenal）。收敛靠一次性脚本，
 * 脚本没入库（docs/v0.33beta.md:273）。
 *
 * 判定分两级，因为「同名」有两种可信度：
 *   alias_exact —— canonicalAliasKey 完全相同（含别名表），可信度高
 *   core_only   —— 只有剥掉 FC/SC/CA 等前后缀后才相同（Arsenal vs Arsenal FC），
 *                  可能是同一队的别名，也可能是同城两家不同俱乐部（SC Bastia / CA Bastia），
 *                  只报「需人工确认」，不当成确定重复
 *
 * 用法：
 *   node scripts/team-dedup-audit.mjs            # 只报告
 *   node scripts/team-dedup-audit.mjs --json     # 机器可读
 *   node scripts/team-dedup-audit.mjs --no-strict
 * 默认有可疑即退出 1，方便挂 cron 当哨兵。
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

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

/** 判断两队 canonical alias 词元集合是否存在一侧为另一侧子集（区分 Arsenal/Arsenal FC 与 SC Bastia/CA Bastia）。 */
function hasAliasTokenSubset(leftName, rightName, aliasFn) {
  const left = aliasFn(leftName).split(" ").filter(Boolean);
  const right = aliasFn(rightName).split(" ").filter(Boolean);
  if (left.length === 0 || right.length === 0) return false;
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  const [smaller, larger] = leftSet.size <= rightSet.size ? [leftSet, rightSet] : [rightSet, leftSet];
  for (const token of smaller) {
    if (!larger.has(token)) return false;
  }
  return true;
}

/**
 * 找出「同一支球队存在多条活跃记录」的组。
 * keys = { alias(name), core(name) }，两者都来自生产同一套归一函数，避免脚本漂移。
 */
export function findSuspiciousDuplicateGroups(teams, keys, leagueById) {
  const active = teams.filter(
    (team) => team.status === "active" && typeof team.name === "string" && team.name.trim().length > 0,
  );

  const aliasGroups = new Map();
  for (const team of active) {
    const key = keys.alias(team.name);
    if (key.length === 0) continue;
    const list = aliasGroups.get(key) ?? [];
    list.push(team);
    aliasGroups.set(key, list);
  }

  const claimed = new Set();
  const groups = [];
  const push = (matchKind, key, list) => {
    if (list.length < 2) return;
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
        if (leagueRelation(list[i].league_id, list[j].league_id, leagueById) !== null) {
          union(i, j);
        }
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
      let hasSubsetPair = false;
      for (let i = 0; i < members.length; i += 1) {
        for (let j = i + 1; j < members.length; j += 1) {
          const relation = leagueRelation(members[i].league_id, members[j].league_id, leagueById);
          if (relation !== null) {
            pairs.push({ relation });
            if (matchKind === "core_only" && hasAliasTokenSubset(members[i].name, members[j].name, keys.alias)) {
              hasSubsetPair = true;
            }
          }
        }
      }
      if (pairs.length === 0) continue;
      // 只认领真正被归入重复组的成员，避免跨无关联赛（leagueRelation === null）的同名队误占后续 core_only 匹配
      for (const team of members) claimed.add(team.team_id);
      const group = {
        key,
        match_kind: matchKind,
        members: members.map((team) => ({
          team_id: team.team_id,
          name: team.name,
          name_zh: team.name_zh ?? null,
          league_id: team.league_id,
        })),
        pairs,
      };
      if (matchKind === "core_only") {
        group.has_subset_pair = hasSubsetPair;
      }
      groups.push(group);
    }
  };

  for (const [key, list] of aliasGroups) {
    if (list.length < 2) continue;
    push("alias_exact", key, list);
  }

  // 二级：只看第一级没并进任何组的队，按「去前后缀核心名」再分一次。
  // 单词元核心（如 "Milan"）也照报，但标记 single_token_core，提示歧义更高、必须人工确认。
  const coreGroups = new Map();
  for (const team of active) {
    if (claimed.has(team.team_id)) continue;
    const core = keys.core(team.name);
    if (core.length === 0) continue;
    const list = coreGroups.get(core) ?? [];
    list.push(team);
    coreGroups.set(core, list);
  }
  for (const [key, list] of coreGroups) {
    const before = groups.length;
    push("core_only", key, list);
    if (key.split(" ").length < 2) {
      for (let i = before; i < groups.length; i += 1) {
        groups[i].single_token_core = true;
      }
    }
  }

  return groups.sort((a, b) => a.match_kind.localeCompare(b.match_kind) || a.key.localeCompare(b.key));
}

/** 仅当存在确定重复、无映射活跃队或含词元子集关系的 core_only 组时，strict 模式才判失败，避免 SC/CA Bastia 等同城异队触发日检误报。 */
export function shouldFailStrict(groups, unbound) {
  if (unbound.length > 0) return true;
  return groups.some(
    (group) => group.match_kind === "alias_exact" || (group.match_kind === "core_only" && group.has_subset_pair === true),
  );
}

/** 活跃球队里没有任何 provider 映射的那些——同源重复的真正入口（96 支事故就是这个形态）。 */
export function findUnboundTeams(teams, mappings) {
  const bound = new Set(mappings.map((mapping) => mapping.team_id));
  return teams
    .filter((team) => team.status === "active" && !bound.has(team.team_id))
    .map((team) => ({ team_id: team.team_id, name: team.name, name_zh: team.name_zh ?? null, league_id: team.league_id }))
    .sort((a, b) => a.league_id.localeCompare(b.league_id) || a.name.localeCompare(b.name));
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

  const { canonicalAliasKey, normalizeTeamCore } = await import("../dist/application/provider-team-sync.js");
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
    const mappings = (await repo.teamProviderMappings.findAll?.()) ?? [];
    const groups = findSuspiciousDuplicateGroups(
      teams,
      { alias: canonicalAliasKey, core: normalizeTeamCore },
      findSupportedLeagueById,
    );
    const unbound = mappings.length > 0 ? findUnboundTeams(teams, mappings) : [];
    const active = teams.filter((team) => team.status === "active").length;
    const inactive = teams.length - active;
    const exact = groups.filter((group) => group.match_kind === "alias_exact").length;
    const core = groups.filter((group) => group.match_kind === "core_only").length;

    if (values.json === true) {
      console.log(JSON.stringify({
        active,
        inactive,
        alias_exact_groups: exact,
        core_only_groups: core,
        unbound_active_teams: unbound.length,
        groups,
        unbound,
      }, null, 2));
    } else {
      console.log(`活跃球队 ${active} 支 / 失活 ${inactive} 支`);
      console.log(`确定重复 ${exact} 组 / 疑似需人工确认 ${core} 组 / 无映射活跃队 ${unbound.length} 支`);
      for (const group of groups) {
        const tag = group.match_kind === "alias_exact" ? "确定" : "待确认";
        console.log(`\n[${tag}] ${group.key}  (${group.pairs[0]?.relation ?? "-"})`);
        for (const member of group.members) {
          console.log(`  ${member.league_id.padEnd(16)} ${member.name}${member.name_zh === null ? "" : ` / ${member.name_zh}`}  ${member.team_id}`);
        }
      }
      if (unbound.length > 0) {
        console.log("\n[无 provider 映射的活跃球队]");
        for (const team of unbound.slice(0, 20)) {
          console.log(`  ${team.league_id.padEnd(16)} ${team.name}  ${team.team_id}`);
        }
        if (unbound.length > 20) console.log(`  …另有 ${unbound.length - 20} 支`);
      }
      if (groups.length === 0 && unbound.length === 0) console.log("\n未发现重复球队，也没有无映射的活跃队 ✅");
    }
    if (strict && shouldFailStrict(groups, unbound)) process.exitCode = 1;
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
