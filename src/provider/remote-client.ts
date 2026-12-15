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
  isPartialCollectorResult,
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
import type { CollectorLedger, CollectorTaskHandle } from "./collector-ledger.js";
import { canReassignUnknown } from "../ops/route.js";
import { createHash } from "node:crypto";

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
  ledger?: CollectorLedger;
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
  private readonly ledger: CollectorLedger | undefined;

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
    this.ledger = options.ledger;
  }

  static fromEnv(
    env: Record<string, string | undefined>,
    options: { fetchImpl?: typeof fetch; selectNode?: () => Promise<CollectorNode> | CollectorNode; now?: () => Date; ledger?: CollectorLedger } = {},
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
      ...(options.ledger ? { ledger: options.ledger } : {}),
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
    const isWiki = request.provider === "wikidata";
    const totalBudget = Math.min(request.budget_ms, isWiki ? 45_000 : 25_000);
    const attemptWindow = isWiki ? 40_000 : 12_000;
    const startedMs = this.now().getTime();
    const deadlineMs = startedMs + totalBudget;
    const nodeOrder: CollectorNode[] = [node];
    for (const candidate of this.nodes.keys()) if (candidate !== node) nodeOrder.push(candidate);

    let currentNode = node;
    let dispatchCount = 1;
    let segmentRequest: CollectorRequest = { ...request, node: currentNode };
    let pageNo = 1;
    let cursor: string | null = request.cursor;
    let accumulated: unknown[] | null = null;
    let totalCalls = 0;
    let ledgerHandle: CollectorTaskHandle | null = null;
    let ledgerBatchId: string | null = null;

    if (this.ledger !== undefined) {
      const queryHash = this.ledger.queryHash(segmentRequest);
      ledgerBatchId = this.ledger.batchIdFor(segmentRequest, new Date(startedMs));
      void queryHash;
      ledgerHandle = await this.ledger.recordStart(segmentRequest, {
        scheduled_at: new Date(Math.floor(startedMs / 60_000) * 60_000),
        start_page: request.cursor === null ? 1 : 2,
        config_version: 0,
        deadline: new Date(deadlineMs),
        reserved: 0,
      });
      pageNo = ledgerHandle.start_page;
    }

    const attachMeta = (error: unknown, execution: "none" | "started" | "complete" | "unknown", calls: number | null): never => {
      const target = error instanceof Error ? error : new Error(String(error));
      Object.assign(target, { collectorExecution: execution, collectorCalls: calls });
      throw target;
    };

    const finishLedger = async (calls: number | null, execution: "none" | "started" | "complete" | "unknown", ok: boolean, complete: boolean, data: unknown) => {
      if (this.ledger === undefined || ledgerHandle === null) return;
      const digest = createHash("sha256").update(JSON.stringify(data ?? null)).digest("hex");
      await this.ledger.recordFinish({
        handle: ledgerHandle,
        calls,
        execution,
        ok,
        complete,
        resultDigest: digest,
      });
    };

    for (let segmentIndex = 0; segmentIndex < 50; segmentIndex += 1) {
      let remainingMs = deadlineMs - this.now().getTime();
      if (remainingMs <= 0) {
        await finishLedger(totalCalls > 0 ? totalCalls : null, totalCalls > 0 ? "unknown" : "none", false, false, null);
        attachMeta(new ProviderHttpError(504, "collector task timeout"), totalCalls > 0 ? "unknown" : "none", totalCalls > 0 ? totalCalls : 0);
      }
      let result: RemotePostResult | null = null;
      let transportError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        remainingMs = deadlineMs - this.now().getTime();
        if (remainingMs <= 0) break;
        const attemptTimeout = Math.min(attemptWindow, remainingMs);
        segmentRequest = { ...segmentRequest, node: currentNode, budget_ms: attemptTimeout, max_calls: segmentRequest.max_calls };
        try {
          result = await this.post({
            node: currentNode,
            path,
            request: segmentRequest,
            timeoutMs: Math.min(timeoutMs ?? attemptTimeout, attemptTimeout),
          });
          transportError = null;
          break;
        } catch (error) {
          transportError = error;
          const notSent = error instanceof ProviderErrorFromTransport && !error.unknownSent;
          const execution: "none" | "unknown" = notSent ? "none" : "unknown";
          const canSwitch = nodeOrder.length > 1 && dispatchCount < 2
            && (notSent || canReassignUnknown("unknown", segmentRequest.job, remainingMs, attemptWindow));
          if (canSwitch) {
            currentNode = nodeOrder.find((item) => item !== currentNode) ?? currentNode;
            dispatchCount += 1;
            segmentRequest = { ...segmentRequest, attempt_id: newUuid(), node: currentNode };
            continue;
          }
          await finishLedger(null, execution, false, false, null);
          if (error instanceof ProviderErrorFromTransport) {
            attachMeta(new ProviderHttpError(notSent ? 503 : 504, `collector transport ${notSent ? "unavailable" : "unknown"}`), execution, null);
          }
          attachMeta(error, execution, null);
        }
      }
      if (result === null) {
        await finishLedger(null, transportError === null ? "none" : "unknown", false, false, null);
        attachMeta(new ProviderHttpError(504, "collector timeout"), "unknown", null);
      }
      const currentResult = result as RemotePostResult;
      const response = currentResult.response;
      if (response === null) {
        await finishLedger(null, "unknown", false, false, null);
        attachMeta(new ProviderDataError("collector invalid envelope"), "unknown", null);
      }
      const validResponse = response as CollectorResponse;
      const segmentCalls = validResponse.calls ?? segmentRequest.max_calls;
      totalCalls += segmentCalls;

      if (currentResult.status === 206 && isPartialCollectorResult(validResponse, {
        request_id: segmentRequest.request_id,
        attempt_id: segmentRequest.attempt_id,
        node: currentNode,
        provider: segmentRequest.provider,
      }, 206)) {
        const rows = Array.isArray(validResponse.data) ? validResponse.data : [];
        accumulated = [...(accumulated ?? []), ...rows];
        if (this.ledger !== undefined && ledgerHandle !== null && ledgerBatchId !== null && validResponse.next_cursor !== null) {
          const digest = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
          await this.ledger.recordPage({
            batch_id: ledgerBatchId,
            page_no: pageNo,
            request: segmentRequest,
            next_cursor: validResponse.next_cursor,
            verified_rows: rows,
            expires_at: new Date(this.now().getTime() + 10 * 60_000),
            digest,
          });
        }
        pageNo += 1;
        cursor = validResponse.next_cursor;
        segmentRequest = {
          ...segmentRequest,
          request_id: newUuid(),
          attempt_id: newUuid(),
          cursor,
        };
        if (this.now().getTime() >= deadlineMs) {
          await finishLedger(totalCalls, "started", false, false, accumulated);
          attachMeta(new ProviderHttpError(504, "collector partial task timeout"), "started", totalCalls);
        }
        continue;
      }

      if (isFinalCollectorResult(validResponse, {
        request_id: segmentRequest.request_id,
        attempt_id: segmentRequest.attempt_id,
        node: currentNode,
        provider: segmentRequest.provider,
      }, currentResult.status)) {
        const finalData = accumulated === null
          ? validResponse.data
          : Array.isArray(validResponse.data)
            ? [...accumulated, ...validResponse.data]
            : accumulated;
        const combined = { ...validResponse, data: finalData, calls: totalCalls } as CollectorResponse;
        await finishLedger(totalCalls, "complete", true, true, finalData);
        return combined;
      }

      const detail = validResponse.error;
      const execution = validResponse.execution;
      if (execution === "none" && (detail?.code === "COLLECTOR_BUSY" || detail?.code === "COLLECTOR_NOT_READY")
        && nodeOrder.length > 1 && dispatchCount < 2 && remainingMs >= attemptWindow) {
        currentNode = nodeOrder.find((item) => item !== currentNode) ?? currentNode;
        dispatchCount += 1;
        segmentRequest = { ...segmentRequest, attempt_id: newUuid(), node: currentNode };
        continue;
      }
      if (detail?.code === "P_RATE_LIMIT") {
        const error = new ProviderQuotaExceededError(
          detail.retry_after_ms === null ? null : new Date(this.now().getTime() + detail.retry_after_ms),
        );
        await finishLedger(validResponse.calls, execution, false, false, null);
        attachMeta(error, execution, validResponse.calls);
      }
      if (detail?.code === "P_TIMEOUT" || detail?.code === "COLLECTOR_TIMEOUT") {
        const error = new ProviderHttpError(504, "collector upstream timeout");
        await finishLedger(validResponse.calls, execution, false, false, null);
        attachMeta(error, execution, validResponse.calls);
      }
      if (detail?.code === "P_SERVER_ERROR") {
        const error = new ProviderHttpError(502, "collector upstream server error");
        await finishLedger(validResponse.calls, execution, false, false, null);
        attachMeta(error, execution, validResponse.calls);
      }
      if (detail?.code === "P_UNAUTHORIZED") {
        const error = new ProviderHttpError(401, "collector upstream unauthorized");
        await finishLedger(validResponse.calls, execution, false, false, null);
        attachMeta(error, execution, validResponse.calls);
      }
      if (detail?.code === "P_INVALID_DATA" || detail?.code === "COLLECTOR_PARSE_ERROR") {
        const error = new ProviderDataError(`collector upstream data error: ${detail.code}`);
        await finishLedger(validResponse.calls, execution, false, false, null);
        attachMeta(error, execution, validResponse.calls);
      }
      const error = detail?.code === "COLLECTOR_BUSY"
        ? new ProviderDataError("collector busy")
        : new ProviderHttpError(currentResult.status === 200 ? 502 : currentResult.status, `collector rejected: ${detail?.code ?? "N_INVALID_ENVELOPE"}`);
      await finishLedger(validResponse.calls, execution, false, false, null);
      attachMeta(error, execution, validResponse.calls);
    }
    await finishLedger(totalCalls > 0 ? totalCalls : null, "unknown", false, false, accumulated);
    throw new ProviderHttpError(504, "collector segment limit exceeded");
  }
}

class ProviderErrorFromTransport extends Error {
  readonly unknownSent: boolean;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "collector transport error", { cause });
    this.name = "ProviderTransportError";
    const name = cause instanceof Error ? cause.name : "";
    const message = cause instanceof Error ? cause.message : String(cause);
    const causeCode = typeof cause === "object" && cause !== null && "cause" in cause
      ? String((cause as { cause?: { code?: unknown } }).cause?.code ?? "")
      : "";
    const code = typeof cause === "object" && cause !== null && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
    const notSentCodes = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET_CERT|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_|ERR_TLS_)/i;
    const aborted = name === "AbortError" || /abort|timeout/i.test(message);
    this.unknownSent = aborted || !(notSentCodes.test(code) || notSentCodes.test(causeCode));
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
    const selectedKey = await options?.beforeRequest?.();
    const keyRef = typeof selectedKey === "string" && selectedKey.length > 0 ? selectedKey : this.keyRef();
    try {
      const node = await this.client.resolveNode();
      const request = buildCollectorRequest({
        node,
        provider: this.source.source_id,
        keyRef,
        job,
        query,
        budgetMs: timeoutMs,
        maxCalls: job === "teams" ? 3 : 10,
      });
      const path = pathOverride ?? (job === "live" ? "/internal/v1/live"
        : job === "verify" || job === "fixtures" ? "/internal/v1/fixtures"
        : job === "teams" ? "/internal/v1/teams"
        : job === "champion" ? "/internal/v1/champion"
        : "/internal/v1/search");
      const response = await this.client.collect(node, path, request, timeoutMs);
      await options?.onRemoteResult?.(response.calls, response.execution);
      return response;
    } catch (error) {
      const execution = typeof error === "object" && error !== null && "collectorExecution" in error
        ? (error as { collectorExecution?: "none" | "started" | "complete" | "unknown" }).collectorExecution ?? "unknown"
        : "none";
      const calls = typeof error === "object" && error !== null && "collectorCalls" in error
        ? (error as { collectorCalls?: number | null }).collectorCalls ?? null
        : null;
      await options?.onRemoteResult?.(calls, execution);
      throw error;
    }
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
    const response = await this.send(job, this.leagueQuery(league, "season"), options, 12_000);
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
    const response = await this.send(job, this.leagueQuery(league, "range", dateFrom, dateTo), options, 12_000);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector fixtures data must be array");
    return response.data as ApiFootballFixture[];
  }

  async fetchTeams(league: ProviderAdapterLeague, options?: ProviderAdapterCallOptions): Promise<readonly ApiFootballTeam[]> {
    const response = await this.send("teams", this.leagueQuery(league, "season"), options, 12_000);
    if (!Array.isArray(response.data)) throw new ProviderDataError("collector teams data must be array");
    return response.data as ApiFootballTeam[];
  }

  async fetchFixtureById(
    eventId: string,
    league: ProviderAdapterLeague,
    options?: ProviderAdapterCallOptions,
  ): Promise<ApiFootballFixture | null> {
    const response = await this.send("verify", { league: { league_id: league.league_id, source_league_ref: league.source_league_ref, season_ref: league.season_ref }, event_id: eventId }, options, 12_000, "/internal/v1/match");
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
  const node = input.node ?? await client.resolveNode();
  const request = buildCollectorRequest({
    node,
    provider: "wikidata",
    keyRef: null,
    job: "champion",
    query: { league_id: input.league_id, season_id: input.season_id },
    budgetMs: input.timeoutMs ?? 45_000,
    maxCalls: 1,
  });
  const response = await client.collect(node, "/internal/v1/champion", request, input.timeoutMs ?? 40_000);
  if (response.data === null || typeof response.data !== "object" || Array.isArray(response.data)) {
    throw new ProviderDataError("collector champion data invalid");
  }
  return response.data as WikidataChampionResult;
}

export async function searchTeamViaCollector(
  client: RemoteCollectorClient,
  input: { node?: CollectorNode; league: ProviderAdapterLeague; name: string; timeoutMs?: number },
): Promise<readonly ApiFootballTeam[]> {
  const node = input.node ?? await client.resolveNode();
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
