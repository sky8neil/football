/**
 * 国内 A 的远程采集客户端与 RemoteAdapter。
 *
 * A 不读取任何数据源真实密钥，只把任务信封发送给 B/C 采集节点。
 * 只接受结构验证通过、身份与编号一致、complete=true 的 HTTP 200 结果。
 */
import { newUuid } from "../domain/ids.js";
import type { ProviderAdapter, ProviderAdapterCallOptions, ProviderAdapterLeague } from "./adapter.js";
import type { ApiFootballFixture, ApiFootballTeam } from "./types.js";
import { ProviderDataError, ProviderHttpError, ProviderQuotaExceededError } from "./http.js";
import {
  COLLECTOR_PROTOCOL_VERSION,
  isFinalCollectorResult,
  validateCollectorResponse,
  type CollectorJob,
  type CollectorNode,
  type CollectorProvider,
  type CollectorQuery,
  type CollectorRequest,
  type CollectorResponse,
} from "../shared/collector-contract.js";
import { fetchWikidataChampion, type WikidataChampionResult } from "./wikidata-champion-client.js";
import { SyncJobType } from "../domain/enums.js";
import type { ProviderSourceId } from "./sources.js";

export interface RemoteNodeEndpoint {
  node: CollectorNode;
  baseUrl: string;
  token: string;
}

export interface RemoteCollectorClientOptions {
  nodes: readonly RemoteNodeEndpoint[];
  fetchImpl?: typeof fetch;
  /** 返回当前应使用的节点；默认按 B 优先。 */
  selectNode?: () => Promise<CollectorNode> | CollectorNode;
  /** 测试时钟。 */
  now?: () => Date;
  defaultBudgetMs?: number;
}

export interface RemotePostOptions {
  path: string;
  request: CollectorRequest;
  timeoutMs?: number;
  node?: CollectorNode;
}

export interface RemotePostResult {
  status: number;
  response: CollectorResponse | null;
  raw: unknown;
}

function validateBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new ProviderDataError("collector base URL must use https");
  }
  return raw.replace(/\/$/, "");
}

export class RemoteCollectorClient {
  private readonly nodes: Map<CollectorNode, RemoteNodeEndpoint>;
  private readonly fetchImpl: typeof fetch;
  private readonly selectNode: () => Promise<CollectorNode> | CollectorNode;
  private readonly now: () => Date;
  private readonly defaultBudgetMs: number;

  constructor(options: RemoteCollectorClientOptions) {
    this.nodes = new Map();
    for (const endpoint of options.nodes) {
      if (!endpoint.token) throw new ProviderDataError(`collector token missing for node ${endpoint.node}`);
      this.nodes.set(endpoint.node, { ...endpoint, baseUrl: validateBaseUrl(endpoint.baseUrl) });
    }
    if (this.nodes.size === 0) throw new ProviderDataError("no collector nodes configured");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.selectNode = options.selectNode ?? (() => "B");
    this.now = options.now ?? (() => new Date());
    this.defaultBudgetMs = options.defaultBudgetMs ?? 25_000;
  }

  static fromEnv(
    env: Record<string, string | undefined>,
    options: { fetchImpl?: typeof fetch; selectNode?: () => Promise<CollectorNode> | CollectorNode; now?: () => Date } = {},
  ): RemoteCollectorClient {
    const nodes: RemoteNodeEndpoint[] = [];
    const bUrl = env.COLLECTOR_B_URL?.trim();
    const cUrl = env.COLLECTOR_C_URL?.trim();
    if (bUrl) {
      nodes.push({ node: "B", baseUrl: bUrl, token: env.COLLECTOR_B_TOKEN?.trim() || env.COLLECTOR_AUTH_TOKEN_B?.trim() || "" });
    }
    if (cUrl) {
      nodes.push({ node: "C", baseUrl: cUrl, token: env.COLLECTOR_C_TOKEN?.trim() || env.COLLECTOR_AUTH_TOKEN_C?.trim() || "" });
    }
    return new RemoteCollectorClient({
      nodes,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.selectNode ? { selectNode: options.selectNode } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  }

  hasNode(node: CollectorNode): boolean {
    return this.nodes.has(node);
  }

  async resolveNode(): Promise<CollectorNode> {
    return this.selectNode();
  }

  async post(options: RemotePostOptions): Promise<RemotePostResult> {
    const node = options.node ?? await this.selectNode();
    const endpoint = this.nodes.get(node);
    if (endpoint === undefined) throw new ProviderDataError(`collector node unavailable: ${node}`);
    const controller = new AbortController();
    const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? this.defaultBudgetMs, options.request.budget_ms));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await this.fetchImpl(`${endpoint.baseUrl}${options.path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.token}`,
          Accept: "application/json",
        },
        body: JSON.stringify(options.request),
        signal: controller.signal,
        redirect: "error",
      });
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > 8 * 1024 * 1024) {
        throw new ProviderDataError("collector response exceeds 8 MiB");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const validated = validateCollectorResponse(parsed);
      return {
        status: response.status,
        response: validated.ok ? validated.value : null,
        raw: parsed,
      };
    } catch (error) {
      if (error instanceof ProviderDataError) throw error;
      throw new ProviderErrorFromTransport(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async collect(node: CollectorNode, path: string, request: CollectorRequest, timeoutMs?: number): Promise<CollectorResponse> {
    const order: CollectorNode[] = [node];
    for (const candidate of this.nodes.keys()) {
      if (candidate !== node) order.push(candidate);
    }
    let lastError: unknown = null;
    let currentRequest = request;
    for (let index = 0; index < Math.min(2, order.length); index += 1) {
      const currentNode = order[index]!;
      if (index > 0) {
        currentRequest = {
          ...request,
          node: currentNode,
          attempt_id: newUuid(),
        };
      }
      let result: RemotePostResult;
      try {
        result = await this.post({ node: currentNode, path, request: currentRequest, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      } catch (error) {
        // 传输层失败才可证明未发出并立即改派另一节点；未知响应绝不改派。
        if (error instanceof ProviderErrorFromTransport) {
          lastError = error;
          continue;
        }
        throw error;
      }
      if (result.status === 429 && result.response?.error?.code === "COLLECTOR_BUSY") {
        throw new ProviderDataError("collector busy");
      }
      if (result.response === null) {
        throw new ProviderDataError("collector invalid envelope");
      }
      if (!isFinalCollectorResult(result.response, {
        request_id: currentRequest.request_id,
        attempt_id: currentRequest.attempt_id,
        node: currentNode,
        provider: currentRequest.provider,
      }, result.status)) {
        const detail = result.response.error;
        if (detail?.code === "P_RATE_LIMIT") {
          throw new ProviderQuotaExceededError(
            detail.retry_after_ms === null ? null : new Date(this.now().getTime() + detail.retry_after_ms),
          );
        }
        if (detail?.code === "P_TIMEOUT" || detail?.code === "COLLECTOR_TIMEOUT") {
          throw new ProviderHttpError(504, "collector upstream timeout");
        }
        if (detail?.code === "P_SERVER_ERROR") throw new ProviderHttpError(502, "collector upstream server error");
        if (detail?.code === "P_UNAUTHORIZED") throw new ProviderHttpError(401, "collector upstream unauthorized");
        if (detail?.code === "P_INVALID_DATA" || detail?.code === "COLLECTOR_PARSE_ERROR") {
          throw new ProviderDataError(`collector upstream data error: ${detail.code}`);
        }
        if ((detail?.code === "COLLECTOR_NOT_READY" || detail?.code === "COLLECTOR_BUSY") && index === 0 && order.length > 1) {
          lastError = new ProviderHttpError(503, `collector rejected: ${detail.code}`);
          continue;
        }
        throw new ProviderHttpError(result.status === 200 ? 502 : result.status, `collector rejected: ${detail?.code ?? "N_INVALID_ENVELOPE"}`);
      }
      return result.response;
    }
    throw lastError ?? new ProviderDataError("collector unavailable");
  }
}

class ProviderErrorFromTransport extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "collector transport error", { cause });
    this.name = "ProviderTransportError";
  }
}

export function buildCollectorRequest(input: {
  node: CollectorNode;
  provider: CollectorProvider;
  keyRef: string | null;
  job: CollectorJob;
  query: CollectorQuery;
  cursor?: string | null;
  budgetMs?: number;
  maxCalls?: number;
  requestId?: string;
  attemptId?: string;
}): CollectorRequest {
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: input.requestId ?? newUuid(),
    attempt_id: input.attemptId ?? newUuid(),
    node: input.node,
    provider: input.provider,
    key_ref: input.keyRef,
    cursor: input.cursor ?? null,
    budget_ms: input.budgetMs ?? 25_000,
    max_calls: input.maxCalls ?? 10,
    job: input.job,
    query: input.query,
  };
}

function jobForAdapterCall(jobType: string): CollectorJob {
  switch (jobType) {
    case SyncJobType.LiveMatch: return "live";
    case SyncJobType.PostFinishVerify:
    case SyncJobType.StaleRecovery:
    case SyncJobType.ProviderReconcile:
      return "verify";
    default: return "fixtures";
  }
}

export class RemoteAdapter implements ProviderAdapter {
  readonly sourceId: ProviderAdapter["sourceId"];
  readonly provider: ProviderAdapter["provider"];

  constructor(
    private readonly client: RemoteCollectorClient,
    private readonly source: { source_id: ProviderSourceId; provider: ProviderAdapter["provider"]; key_refs?: readonly string[] },
    private readonly now: () => Date = () => new Date(),
  ) {
    this.sourceId = source.source_id;
    this.provider = source.provider;
  }

  private keyRef(): string | null {
    return this.source.key_refs?.[0] ?? null;
  }

  private async send(
    job: CollectorJob,
    query: CollectorQuery,
    options: ProviderAdapterCallOptions | undefined,
    timeoutMs: number,
    pathOverride?: string,
  ): Promise<CollectorResponse> {
    await options?.beforeRequest?.();
    const node = await this.client.resolveNode();
    const request = buildCollectorRequest({
      node,
      provider: this.source.source_id,
      keyRef: this.keyRef(),
      job,
      query,
      budgetMs: timeoutMs,
      maxCalls: 10,
    });
    const path = pathOverride ?? (job === "live" ? "/internal/v1/live"
      : job === "verify" || job === "fixtures" ? "/internal/v1/fixtures"
      : job === "teams" ? "/internal/v1/teams"
      : job === "champion" ? "/internal/v1/champion"
      : "/internal/v1/search");
    const response = await this.client.collect(node, path, request, timeoutMs);
    await options?.onRemoteResult?.(response.calls, response.execution);
    return response;
  }

  private leagueQuery(league: ProviderAdapterLeague, mode: "season" | "range", from?: string, to?: string): CollectorQuery {
    return {
      league: {
        league_id: league.league_id,
        source_league_ref: league.source_league_ref,
        season_ref: league.season_ref,
      },
      mode,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    };
  }

  async fetchSeasonFixtures(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballFixture[]> {
    const job = jobForAdapterCall(options?.jobType ?? SyncJobType.FutureSchedule);
    const response = await this.send(job, this.leagueQuery(league, "season"), options, 25_000);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector fixtures data must be array");
    return response.data as ApiFootballFixture[];
  }

  async fetchFixturesByDateRange(
    league: ProviderAdapterLeague,
    dateFrom: string,
    dateTo: string,
    options?: ProviderAdapterCallOptions,
  ): Promise<readonly ApiFootballFixture[]> {
    const job = jobForAdapterCall(options?.jobType ?? SyncJobType.FutureSchedule);
    const response = await this.send(job, this.leagueQuery(league, "range", dateFrom, dateTo), options, 25_000);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector fixtures data must be array");
    return response.data as ApiFootballFixture[];
  }

  async fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]> {
    const response = await this.send("teams", this.leagueQuery(league, "season"), options, 25_000);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector teams data must be array");
    return response.data as ApiFootballTeam[];
  }

  async fetchFixtureById(
    eventId: string,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
  ): Promise<ApiFootballFixture | null> {
    const response = await this.send("verify", { ...this.leagueQuery(league, "season"), event_id: eventId }, options, 25_000, "/internal/v1/match");
    if (response.data === null) return null;
    if (typeof response.data !== "object" || Array.isArray(response.data)) {
      throw new ProviderDataError("collector match data must be object or null");
    }
    return response.data as ApiFootballFixture;
  }
}

/** 国内冠军查询统一走远程 collector；仅在本地模式直接调用 Wikidata。 */
export async function fetchWikidataChampionViaCollector(
  client: RemoteCollectorClient,
  input: { league_id: string; season_id: string; node?: CollectorNode; timeoutMs?: number },
): Promise<WikidataChampionResult> {
  const node = input.node ?? "B";
  const request = buildCollectorRequest({
    node,
    provider: "wikidata",
    keyRef: null,
    job: "champion",
    query: { league_id: input.league_id, season_id: input.season_id },
    budgetMs: input.timeoutMs ?? 45_000,
    maxCalls: 1,
  });
  const response = await client.collect(node, "/internal/v1/champion", request, input.timeoutMs ?? 45_000);
  if (response.data === null || typeof response.data !== "object" || Array.isArray(response.data)) {
    throw new ProviderDataError("collector champion data invalid");
  }
  return response.data as WikidataChampionResult;
}

export async function searchTeamViaCollector(
  client: RemoteCollectorClient,
  input: { node?: CollectorNode; league: ProviderAdapterLeague; name: string; timeoutMs?: number },
): Promise<readonly ApiFootballTeam[]> {
  const node = input.node ?? "B";
  const request = buildCollectorRequest({
    node,
    provider: "bsd",
    keyRef: null,
    job: "search",
    query: {
      type: "team",
      name: input.name,
      league: {
        league_id: input.league.league_id,
        source_league_ref: input.league.source_league_ref,
        season_ref: input.league.season_ref,
      },
    },
    budgetMs: input.timeoutMs ?? 25_000,
    maxCalls: 3,
  });
  const response = await client.collect(node, "/internal/v1/search", request, input.timeoutMs ?? 25_000);
  if (!Array.isArray(response.data)) throw new ProviderDataError("collector search data invalid");
  return response.data as ApiFootballTeam[];
}

/** 保留本地模式 Wikidata 调用出口，便于 provider-factory 分支。 */
export async function fetchWikidataLocal(input: { league_id: string; season_id: string; timeoutMs?: number }): Promise<WikidataChampionResult> {
  return fetchWikidataChampion(input);
}
