#!/usr/bin/env node
/**
 * 杯赛球队级别回填 & 存量未开赛杯赛轮询止损（幂等运维脚本）。
 *
 * 对应 docs/CUP_TEAM_TIER_FILTER_DEV_PLAN__v1.0.md 第 4.6 节。
 *
 * 用法：
 *   node scripts/cup-tier-backfill.mjs                  # 默认 --dry-run，只读预览
 *   node scripts/cup-tier-backfill.mjs --apply          # 真正写库
 *   node scripts/cup-tier-backfill.mjs --apply --force  # 覆盖已有 competition_tier
 *
 * 环境变量：
 *   FOOTBALL_DATABASE_URL / FOOTBALL_DATABASE_SCHEMA / FOOTBALL_RESOURCE_NAMESPACE
 *   也可通过 --database-url / --schema / --namespace 覆盖。
 *
 * 说明：
 *   - 脚本从 dist/ 导入领域策略，运行前请先 `npm run build`。
 *   - 输出为结构化 JSON 摘要；不会打印数据库连接串或 apiKey。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const CLI_OPTIONS = {
  "dry-run": { type: "boolean" },
  apply: { type: "boolean" },
  force: { type: "boolean" },
  namespace: { type: "string" },
  schema: { type: "string" },
  "database-url": { type: "string" },
  help: { type: "boolean" },
};

const STRING_OPTIONS = ["namespace", "schema", "database-url"];

/** 杯赛母联赛 -> 国家，仅用于 dry-run 分组展示。 */
const COUNTRY_BY_PARENT_LEAGUE = {
  premier_league: "England",
  la_liga: "Spain",
  serie_a: "Italy",
  bundesliga: "Germany",
  ligue_1: "France",
};

const COUNTRY_ORDER = ["England", "Spain", "Italy", "Germany", "France"];

const POLLABLE_STATUSES = new Set(["scheduled", "postponed"]);
const TIER_3_SAMPLE_LIMIT = 5;
const MATCH_SAMPLE_LIMIT = 20;
const PROTECTED_SAMPLE_LIMIT = 20;

function printUsage() {
  console.error(
    "Usage: npm run cups:tier-backfill -- [--dry-run|--apply] [--force] [--namespace ...] [--schema ...] [--database-url ...]",
  );
  console.error("Env: FOOTBALL_RESOURCE_NAMESPACE / FOOTBALL_DATABASE_SCHEMA / FOOTBALL_DATABASE_URL.");
}

function requiredEnv(value, message) {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(message);
  return value.trim();
}

function parseCliArgs(args) {
  const { values } = parseArgs({
    args,
    options: CLI_OPTIONS,
    strict: true,
    allowPositionals: false,
  });
  for (const name of STRING_OPTIONS) {
    const value = values[name];
    if (typeof value === "string" && value.trimStart().startsWith("-")) {
      throw new Error(`--${name} value must not start with -`);
    }
  }
  return values;
}

function isExistingTier(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function teamSample(team, targetTier, action) {
  return {
    team_id: team.team_id,
    name: team.name,
    name_zh: team.name_zh ?? null,
    league_id: team.league_id,
    existing_tier: team.competition_tier ?? null,
    computed_tier: targetTier,
    action,
  };
}

function emptyCountryBucket(league) {
  return {
    parent_league_id: league.parent_league_id,
    league_id: league.league_id,
    tier_1: { count: 0 },
    tier_2: { count: 0, teams: [] },
    tier_3: { count: 0, samples: [] },
    tier_other: { count: 0, samples: [] },
  };
}

function countryOrder(countries) {
  return Object.keys(countries).sort((left, right) => {
    const leftIndex = COUNTRY_ORDER.indexOf(left);
    const rightIndex = COUNTRY_ORDER.indexOf(right);
    if (leftIndex !== -1 || rightIndex !== -1) {
      return (leftIndex === -1 ? Number.MAX_SAFE_INTEGER : leftIndex)
        - (rightIndex === -1 ? Number.MAX_SAFE_INTEGER : rightIndex);
    }
    return left.localeCompare(right);
  });
}

/**
 * 步骤 A 的纯规划逻辑：为每支球队计算目标 competition_tier，并统计 dry-run 分组。
 * 不写库；actual update 由调用方按 plan.update 执行。
 */
export function planTeamBackfill(teams, options) {
  const { supportedLeagues, resolveTeamCompetitionTier, force } = options;
  const leagueById = new Map(supportedLeagues.map((league) => [league.league_id, league]));
  const summary = {
    scanned: 0,
    cup_teams: 0,
    non_cup_teams: 0,
    planned_updates: 0,
    unchanged: 0,
    protected_existing: 0,
    unsupported_leagues: 0,
    tier_1_non_cup: { count: 0, by_league: {} },
    by_country: {},
    protected_samples: [],
    errors: [],
  };
  const updates = [];

  for (const team of teams) {
    summary.scanned += 1;
    const league = leagueById.get(team.league_id);
    if (league === undefined) {
      summary.unsupported_leagues += 1;
      continue;
    }

    const targetTier = league.is_cup
      ? resolveTeamCompetitionTier(
        { ...team, competition_tier: null },
        league.parent_league_id,
      )
      : 1;
    const existing = team.competition_tier;
    const hasExisting = isExistingTier(existing);

    let action;
    if (hasExisting && !force) {
      action = existing === targetTier ? "unchanged" : "protected";
      if (action === "protected") {
        summary.protected_existing += 1;
        if (summary.protected_samples.length < PROTECTED_SAMPLE_LIMIT) {
          summary.protected_samples.push(teamSample(team, targetTier, action));
        }
      }
    } else if (hasExisting && force && existing === targetTier) {
      action = "unchanged";
    } else {
      action = "update";
      updates.push({ team_id: team.team_id, competition_tier: targetTier });
      summary.planned_updates += 1;
    }

    if (action === "unchanged") summary.unchanged += 1;

    if (!league.is_cup) {
      summary.non_cup_teams += 1;
      summary.tier_1_non_cup.count += 1;
      summary.tier_1_non_cup.by_league[league.league_id] =
        (summary.tier_1_non_cup.by_league[league.league_id] ?? 0) + 1;
      continue;
    }

    summary.cup_teams += 1;
    const country = COUNTRY_BY_PARENT_LEAGUE[league.parent_league_id] ?? league.parent_league_id ?? "unknown";
    const bucket = summary.by_country[country] ??= emptyCountryBucket(league);

    if (targetTier === 1) {
      bucket.tier_1.count += 1;
    } else if (targetTier === 2) {
      bucket.tier_2.count += 1;
      bucket.tier_2.teams.push(teamSample(team, targetTier, action));
    } else if (targetTier === 3) {
      bucket.tier_3.count += 1;
      if (bucket.tier_3.samples.length < TIER_3_SAMPLE_LIMIT) {
        bucket.tier_3.samples.push(teamSample(team, targetTier, action));
      }
    } else {
      bucket.tier_other.count += 1;
      if (bucket.tier_other.samples.length < TIER_3_SAMPLE_LIMIT) {
        bucket.tier_other.samples.push(teamSample(team, targetTier, action));
      }
    }
  }

  summary.by_country = Object.fromEntries(
    countryOrder(summary.by_country).map((country) => [country, summary.by_country[country]]),
  );

  return { summary, updates };
}

function isCupPollCandidate(match) {
  return (
    (match.superseded_by ?? null) === null
    && POLLABLE_STATUSES.has(match.match_status)
    && match.next_poll_at !== null
    && match.next_poll_at !== undefined
  );
}

function isNonTerminalCupMatch(match) {
  return (match.superseded_by ?? null) === null && POLLABLE_STATUSES.has(match.match_status);
}

function matchSample(match, homeTeam, awayTeam, extra = {}) {
  return {
    match_id: match.match_id,
    canonical_match_id: match.canonical_match_id,
    league_id: match.league_id,
    season_id: match.season_id,
    kickoff_at: match.kickoff_at instanceof Date ? match.kickoff_at.toISOString() : match.kickoff_at,
    match_status: match.match_status,
    home: { team_id: match.home_team_id, name: homeTeam?.name ?? null },
    away: { team_id: match.away_team_id, name: awayTeam?.name ?? null },
    ...extra,
  };
}

/**
 * 步骤 B：存量未开赛杯赛轮询止损。
 * dry-run 时只统计「将要清空」的数量，不调用 patchFields。
 */
export async function runCupPollingStop(repo, matchesByLeague, teamsById, options) {
  const { cupLeagues, config, isCupMatchEligibleByTier, now, apply } = options;
  const summary = {
    scanned_cup_leagues: cupLeagues.map((league) => league.league_id),
    scanned_matches: 0,
    candidates: 0,
    eligible_kept: 0,
    excluded: 0,
    next_poll_at_cleared: 0,
    kept_with_predictions: 0,
    leagues: [],
    cleared_samples: [],
    kept_with_predictions_samples: [],
    errors: [],
  };
  const plannedClearIds = new Set();

  for (const league of cupLeagues) {
    const matches = matchesByLeague.get(league.league_id) ?? [];
    const leagueSummary = {
      league_id: league.league_id,
      scanned: matches.length,
      candidates: 0,
      excluded: 0,
      cleared: 0,
      kept_with_predictions: 0,
    };
    summary.scanned_matches += matches.length;

    for (const match of matches) {
      if (!isCupPollCandidate(match)) continue;
      summary.candidates += 1;
      leagueSummary.candidates += 1;

      const homeTeam = teamsById.get(match.home_team_id) ?? null;
      const awayTeam = teamsById.get(match.away_team_id) ?? null;
      if (isCupMatchEligibleByTier(match.league_id, homeTeam, awayTeam, config)) {
        summary.eligible_kept += 1;
        continue;
      }

      summary.excluded += 1;
      leagueSummary.excluded += 1;

      let predictions;
      try {
        predictions = await repo.predictions.findByCanonicalMatch(match.canonical_match_id);
      } catch (error) {
        summary.errors.push({
          stage: "predictions.findByCanonicalMatch",
          match_id: match.match_id,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (predictions.length > 0) {
        summary.kept_with_predictions += 1;
        leagueSummary.kept_with_predictions += 1;
        if (summary.kept_with_predictions_samples.length < MATCH_SAMPLE_LIMIT) {
          summary.kept_with_predictions_samples.push(
            matchSample(match, homeTeam, awayTeam, { prediction_count: predictions.length }),
          );
        }
        continue;
      }

      plannedClearIds.add(match.match_id);
      summary.next_poll_at_cleared += 1;
      leagueSummary.cleared += 1;

      if (apply) {
        try {
          await repo.matches.patchFields(match.match_id, {
            next_poll_at: null,
            updated_at: now,
          });
        } catch (error) {
          summary.next_poll_at_cleared -= 1;
          leagueSummary.cleared -= 1;
          plannedClearIds.delete(match.match_id);
          summary.errors.push({
            stage: "matches.patchFields",
            match_id: match.match_id,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }

      if (summary.cleared_samples.length < MATCH_SAMPLE_LIMIT) {
        summary.cleared_samples.push(matchSample(match, homeTeam, awayTeam));
      }
    }

    if (leagueSummary.candidates > 0 || leagueSummary.scanned > 0) {
      summary.leagues.push(leagueSummary);
    }
  }

  return { summary, plannedClearIds };
}

/**
 * 步骤 C：只做核对输出，不修改 activeWindow 逻辑。
 * 统计「本次止损后 next_poll_at 为空、但仍是 scheduled/postponed」的比赛，
 * 提示它们仍可能被批量同步窗口扫到。
 */
export function auditActiveWindowRisk(matchesByLeague, teamsById, options) {
  const { cupLeagues, config, isCupMatchEligibleByTier, plannedClearIds } = options;
  const samples = [];
  let riskCount = 0;

  for (const league of cupLeagues) {
    const matches = matchesByLeague.get(league.league_id) ?? [];
    for (const match of matches) {
      if (!isNonTerminalCupMatch(match)) continue;
      const alreadyNull = match.next_poll_at === null || match.next_poll_at === undefined;
      if (!alreadyNull && !plannedClearIds.has(match.match_id)) continue;

      const homeTeam = teamsById.get(match.home_team_id) ?? null;
      const awayTeam = teamsById.get(match.away_team_id) ?? null;
      if (isCupMatchEligibleByTier(match.league_id, homeTeam, awayTeam, config)) continue;

      riskCount += 1;
      if (samples.length < MATCH_SAMPLE_LIMIT) {
        samples.push(matchSample(match, homeTeam, awayTeam, { next_poll_at: null }));
      }
    }
  }

  return {
    active_window_risk_matches: riskCount,
    note:
      riskCount === 0
        ? "未发现需要额外处理的 activeWindow 场景；本次未修改 activeWindow 逻辑。"
        : `检测到 ${riskCount} 场低级别杯赛已无 next_poll_at 但仍是 scheduled/postponed；本次未修改 activeWindow 逻辑，请评估 provider-active-window 是否忽略 next_poll_at=null 的非终态比赛。`,
    samples,
  };
}

/** 读取 6 个杯赛联赛的存量比赛，并按联赛分组。 */
export async function loadCupMatches(repo, cupLeagues) {
  const matchesByLeague = new Map();
  for (const league of cupLeagues) {
    matchesByLeague.set(league.league_id, await repo.matches.findByLeague(league.league_id));
  }
  return matchesByLeague;
}

export async function runBackfill(repo, options) {
  const { apply, force, now, config, policy } = options;
  const cupLeagues = policy.supportedLeagues.filter((league) => league.is_cup === true);

  const teams = await repo.teams.findAll();
  const teamPlan = planTeamBackfill(teams, {
    supportedLeagues: policy.supportedLeagues,
    resolveTeamCompetitionTier: policy.resolveTeamCompetitionTier,
    force,
  });

  let appliedUpdates = 0;
  const appliedTeamIds = new Set();
  if (apply) {
    for (const update of teamPlan.updates) {
      try {
        await repo.teams.patchFields(update.team_id, {
          competition_tier: update.competition_tier,
          updated_at: now,
        });
        appliedUpdates += 1;
        appliedTeamIds.add(update.team_id);
      } catch (error) {
        teamPlan.summary.errors.push({
          stage: "teams.patchFields",
          team_id: update.team_id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // Step B/C 必须看到本轮最新级别：
  // dry-run 叠加全部计划更新；apply 只叠加真正成功落库的更新。
  const teamsById = new Map(teams.map((team) => [team.team_id, team]));
  const effectiveUpdates = apply
    ? teamPlan.updates.filter((update) => appliedTeamIds.has(update.team_id))
    : teamPlan.updates;
  for (const update of effectiveUpdates) {
    const current = teamsById.get(update.team_id);
    if (current !== undefined) {
      teamsById.set(update.team_id, { ...current, competition_tier: update.competition_tier });
    }
  }
  const matchesByLeague = await loadCupMatches(repo, cupLeagues);
  const polling = await runCupPollingStop(repo, matchesByLeague, teamsById, {
    cupLeagues,
    config,
    isCupMatchEligibleByTier: policy.isCupMatchEligibleByTier,
    now,
    apply,
  });
  const activeWindowAudit = auditActiveWindowRisk(matchesByLeague, teamsById, {
    cupLeagues,
    config,
    isCupMatchEligibleByTier: policy.isCupMatchEligibleByTier,
    plannedClearIds: polling.plannedClearIds,
  });

  const filterEnabled = config.max_team_tier !== null && config.max_team_tier > 0;
  return {
    mode: apply ? "apply" : "dry-run",
    dry_run: !apply,
    generated_at: now.toISOString(),
    force,
    filter: {
      enabled: filterEnabled,
      max_team_tier: config.max_team_tier,
      mode: config.mode,
      source: config.source,
    },
    step_a: {
      ...teamPlan.summary,
      applied_updates: appliedUpdates,
    },
    step_b: polling.summary,
    step_c: activeWindowAudit,
  };
}

async function loadDistPolicy() {
  if (!existsSync(join(ROOT, "dist", "domain", "cup-tier-policy.js"))) {
    throw new Error("dist/ is not built yet; run npm run build first");
  }
  const [policyModule, configModule] = await Promise.all([
    import("../dist/domain/cup-tier-policy.js"),
    import("../dist/domain/config.js"),
  ]);
  return {
    supportedLeagues: configModule.SUPPORTED_LEAGUES,
    resolveTeamCompetitionTier: policyModule.resolveTeamCompetitionTier,
    isCupMatchEligibleByTier: policyModule.isCupMatchEligibleByTier,
    getCupTierFilterConfig: policyModule.getCupTierFilterConfig,
  };
}

export async function main(args = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((payload) => console.log(JSON.stringify(payload, null, 2)));
  const values = parseCliArgs(args);

  if (values.help === true) {
    printUsage();
    return null;
  }
  if (values.apply === true && values["dry-run"] === true) {
    throw new Error("Use either --dry-run or --apply, not both");
  }

  const apply = values.apply === true;
  const force = values.force === true;
  const now = deps.now ?? new Date();
  const policy = deps.policy ?? await loadDistPolicy();
  const config = policy.getCupTierFilterConfig(env);

  let repo = deps.repo;
  let pool = null;
  if (repo === undefined) {
    const namespace = requiredEnv(
      values.namespace ?? env.FOOTBALL_RESOURCE_NAMESPACE,
      "Provide --namespace or FOOTBALL_RESOURCE_NAMESPACE",
    );
    const schema = requiredEnv(
      values.schema ?? env.FOOTBALL_DATABASE_SCHEMA,
      "Provide --schema or FOOTBALL_DATABASE_SCHEMA",
    );
    const databaseUrl = requiredEnv(
      values["database-url"] ?? env.FOOTBALL_DATABASE_URL,
      "FOOTBALL_DATABASE_URL or --database-url is required",
    );
    if (!existsSync(join(ROOT, "dist", "gateway", "repository-factory.js"))) {
      throw new Error("dist/ is not built yet; run npm run build first");
    }
    const { createPostgresAppRepository } = await import("../dist/gateway/repository-factory.js");
    const pg = await import("pg");
    const Pg = pg.default ?? pg;
    pool = new Pg.Pool({ connectionString: databaseUrl });
    repo = createPostgresAppRepository(pool, {
      database_url: databaseUrl,
      database_schema: schema,
      resource_namespace: namespace,
    });
  }

  try {
    const summary = await runBackfill(repo, { apply, force, now, config, policy });
    log(summary);
    if (summary.step_a.errors.length > 0 || summary.step_b.errors.length > 0) {
      process.exitCode = 1;
    }
    return summary;
  } finally {
    if (pool !== null) await pool.end();
  }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
