const PREMIER_LEAGUE = "premier_league";
const ACTIVE_PHASES = ["in_season", "break"];

/** 首页默认始终显示英超，同时从后端联赛状态收集活跃阶段（in_season/break）联赛列表。 */
function resolveDefaultLeagueFromStatus(items) {
  const list = Array.isArray(items) ? items : [];
  const activeItems = list.filter((item) => ACTIVE_PHASES.includes(item.phase));
  const activeLeagueIds = activeItems.map((item) => item.league_id);
  return {
    leagueId: PREMIER_LEAGUE,
    activeLeagueIds,
  };
}

module.exports = { resolveDefaultLeagueFromStatus };
