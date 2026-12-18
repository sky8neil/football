/** 将请求路径收敛到有限路由模板，供访问日志脱敏使用；未知路径统一 unmatched。 */
const EXACT_ROUTES = [
  "/health",
  "/internal/v1/business-ready",
  "/v1/auth/wechat",
  "/v1/session/init",
  "/v1/matches",
  "/v1/leagues/status",
  "/v1/league-seasons",
  "/v1/teams",
  "/v1/predictions",
  "/v1/predictions/summary",
  "/v1/predictions/me",
  "/v1/profile/me",
  "/v1/levels/me",
  "/v1/unlocks/me",
  "/v1/rankings",
  "/v1/share-card/me",
  "/v1/admin/auth/login",
  "/v1/admin/auth/me",
  "/v1/admin/auth/logout",
  "/v1/admin/anomalies",
  "/v1/admin/result-reviews",
  "/v1/admin/audit-logs",
  "/v1/admin/cup-tier-filter",
  "/v1/admin/teams",
  "/v1/admin/teams/mapping-candidates",
  "/v1/admin/matches",
  "/v1/admin/rebuild/rankings",
  "/v1/admin/ops/status",
  "/v1/admin/ops/history",
  "/v1/admin/ops/commands",
  "/v1/groups",
  "/v1/groups/join",
  "/v1/groups/me",
] as const;

const EXACT_ROUTE_SET = new Set<string>(EXACT_ROUTES);

const ROUTE_PATTERNS: ReadonlyArray<{ regex: RegExp; template: string }> = [
  { regex: /^\/v1\/matches\/[^/]+\/crowd$/, template: "/v1/matches/:id/crowd" },
  { regex: /^\/v1\/matches\/[^/]+$/, template: "/v1/matches/:id" },
  { regex: /^\/v1\/predictions\/me\/[^/]+$/, template: "/v1/predictions/me/:id" },
  { regex: /^\/v1\/profiles\/[^/]+$/, template: "/v1/profiles/:id" },
  { regex: /^\/v1\/teams\/[^/]+$/, template: "/v1/teams/:id" },
  { regex: /^\/v1\/share-card\/[^/]+$/, template: "/v1/share-card/:id" },
  { regex: /^\/v1\/admin\/anomalies\/[^/]+\/resolve$/, template: "/v1/admin/anomalies/:id/resolve" },
  { regex: /^\/v1\/admin\/result-reviews\/[^/]+\/resolve$/, template: "/v1/admin/result-reviews/:id/resolve" },
  { regex: /^\/v1\/admin\/teams\/[^/]+\/mappings$/, template: "/v1/admin/teams/:id/mappings" },
  { regex: /^\/v1\/admin\/teams\/[^/]+$/, template: "/v1/admin/teams/:id" },
  { regex: /^\/v1\/admin\/matches\/[^/]+\/result-corrections$/, template: "/v1/admin/matches/:id/result-corrections" },
  { regex: /^\/v1\/admin\/matches\/[^/]+\/manual-control$/, template: "/v1/admin/matches/:id/manual-control" },
  { regex: /^\/v1\/admin\/matches\/[^/]+\/auto-mode$/, template: "/v1/admin/matches/:id/auto-mode" },
  { regex: /^\/v1\/admin\/matches\/[^/]+\/retry-settlement$/, template: "/v1/admin/matches/:id/retry-settlement" },
  { regex: /^\/v1\/admin\/matches\/[^/]+$/, template: "/v1/admin/matches/:id" },
  { regex: /^\/v1\/admin\/rebuild\/users\/[^/]+$/, template: "/v1/admin/rebuild/users/:id" },
  { regex: /^\/v1\/admin\/ops\/commands\/[^/]+$/, template: "/v1/admin/ops/commands/:id" },
  { regex: /^\/v1\/groups\/[^/]+\/leave$/, template: "/v1/groups/:id/leave" },
  { regex: /^\/v1\/groups\/[^/]+$/, template: "/v1/groups/:id" },
  { regex: /^\/admin(?:\/.*)?$/, template: "/admin/*" },
];

const ROUTE_TEMPLATES = new Set<string>([
  ...EXACT_ROUTES,
  ...ROUTE_PATTERNS.map((item) => item.template),
  "unmatched",
]);

export function matchRouteTemplate(path: string): string {
  if (EXACT_ROUTE_SET.has(path)) return path;
  for (const pattern of ROUTE_PATTERNS) {
    if (pattern.regex.test(path)) return pattern.template;
  }
  return "unmatched";
}

export function isKnownRouteTemplate(template: string): boolean {
  return ROUTE_TEMPLATES.has(template);
}
