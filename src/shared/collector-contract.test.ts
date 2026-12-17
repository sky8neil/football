import { describe, expect, it } from "vitest";
import {
  COLLECTOR_PROTOCOL_VERSION,
  isFinalCollectorResult,
  validateCollectorEnvelope,
  validateCollectorRequest,
  validateCollectorResponse,
  type CollectorRequest,
  type CollectorResponse,
} from "./collector-contract.js";
import { COLLECTOR_REQUEST_SAMPLE, COLLECTOR_RESPONSE_COMPLETE_SAMPLE, COLLECTOR_RESPONSE_PARTIAL_SAMPLE } from "./collector-contract.samples.js";

const REQUEST_ID = "d646dbc6-c225-4600-b971-df621312be7b";
const ATTEMPT_ID = "e8df65ee-d966-4a56-a897-60926c975916";

function request(overrides: Partial<CollectorRequest> = {}): CollectorRequest {
  return {
    protocol: COLLECTOR_PROTOCOL_VERSION,
    request_id: REQUEST_ID,
    attempt_id: ATTEMPT_ID,
    node: "B",
    provider: "bsd",
    key_ref: "bsd#1",
    cursor: null,
    budget_ms: 12000,
    max_calls: 3,
    job: "live",
    query: {
      league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      mode: "range",
      from: "2026-12-15",
      to: "2026-12-15",
    },
    ...overrides,
  };
}

function response(overrides: Partial<CollectorResponse> = {}): CollectorResponse {
  return {
    protocol: 1,
    request_id: REQUEST_ID,
    attempt_id: ATTEMPT_ID,
    node: "B",
    provider: "bsd",
    ok: true,
    execution: "complete",
    calls: 1,
    observed_at: "2026-12-15T10:00:00.000Z",
    elapsed_ms: 120,
    upstream_ms: 100,
    complete: true,
    data: [],
    error: null,
    next_cursor: null,
    rate_limit: null,
    cache_status: "fresh",
    ...overrides,
  };
}

describe("collector contract", () => {
  it("validates the documented POST envelope sample", () => {
    expect(validateCollectorRequest(request()).ok).toBe(true);
    expect(validateCollectorRequest(COLLECTOR_REQUEST_SAMPLE).ok).toBe(true);
    expect(validateCollectorResponse(COLLECTOR_RESPONSE_COMPLETE_SAMPLE).ok).toBe(true);
    expect(validateCollectorResponse(COLLECTOR_RESPONSE_PARTIAL_SAMPLE).ok).toBe(true);
  });

  it("rejects unknown fields, bad ids, missing range bounds and unknown provider/job", () => {
    expect(validateCollectorRequest({ ...request(), extra: 1 }).ok).toBe(false);
    expect(validateCollectorRequest(request({ request_id: "not-uuid" })).ok).toBe(false);
    expect(validateCollectorRequest(request({ provider: "api_football" as never })).ok).toBe(false);
    expect(validateCollectorRequest(request({ query: { mode: "range", league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" } } })).ok).toBe(false);
    expect(validateCollectorRequest(request({ query: { type: "player" as never } })).ok).toBe(false);
    expect(validateCollectorRequest(request({
      job: "search",
      query: {
        type: "player" as never,
        name: "阿森纳",
        league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" },
      },
    })).ok).toBe(true);
  });

  it("accepts complete 200 and partial 206 envelopes and rejects invalid combinations", () => {
    expect(validateCollectorResponse(response()).ok).toBe(true);
    expect(isFinalCollectorResult(response(), { request_id: REQUEST_ID, attempt_id: ATTEMPT_ID, node: "B", provider: "bsd" })).toBe(true);
    const partial = response({ complete: false, execution: "started", next_cursor: "opaque", calls: 2 });
    expect(validateCollectorResponse(partial).ok).toBe(true);
    expect(validateCollectorResponse({ ...partial, next_cursor: null }).ok).toBe(false);
    expect(validateCollectorResponse(response({ ok: false, error: null, data: null })).ok).toBe(false);
    expect(validateCollectorResponse(response({ ok: false, data: [], error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: null, retry_after_ms: null } })).ok).toBe(false);
    expect(validateCollectorResponse(response({ error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: null, retry_after_ms: null } })).ok).toBe(false);
  });

  it("final result requires exact identity and http 200", () => {
    const expected = { request_id: REQUEST_ID, attempt_id: ATTEMPT_ID, node: "B" as const, provider: "bsd" as const };
    expect(isFinalCollectorResult(response(), expected, 200)).toBe(true);
    expect(isFinalCollectorResult(response(), expected, 206)).toBe(false);
    expect(isFinalCollectorResult(response({ node: "C" }), expected, 200)).toBe(false);
    expect(isFinalCollectorResult(response({ complete: false, execution: "started", next_cursor: "x" }), expected, 200)).toBe(false);
  });

  it("[R4-04] envelope validation covers identity, version, usage consistency and max_calls", () => {
    const expected = { request_id: REQUEST_ID, attempt_id: ATTEMPT_ID, node: "B" as const, provider: "bsd" as const, max_calls: 3 };
    const errorResponse = response({
      ok: false,
      complete: false,
      execution: "started",
      calls: 1,
      data: null,
      next_cursor: null,
      error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: 504, retry_after_ms: null },
    });
    expect(validateCollectorEnvelope(errorResponse, expected, 504)).toBe(true);
    expect(validateCollectorEnvelope(errorResponse, { ...expected, node: "C" }, 504)).toBe(false);
    expect(validateCollectorEnvelope({ ...errorResponse, attempt_id: "e8df65ee-d966-4a56-a897-60926c975917" }, expected, 504)).toBe(false);
    expect(validateCollectorEnvelope({ ...errorResponse, protocol: 99 } as unknown as CollectorResponse, expected, 504)).toBe(false);
    expect(validateCollectorEnvelope(response({ execution: "none", calls: 1 }), expected, 200)).toBe(false);
    expect(validateCollectorEnvelope(response({ execution: "none", calls: null }), expected, 200)).toBe(false);
    expect(validateCollectorEnvelope(response({ ok: false, complete: false, execution: "complete", calls: 1, data: null, error: { code: "P_TIMEOUT", stage: "upstream", upstream_status: 504, retry_after_ms: null } }), expected, 504)).toBe(false);
    expect(validateCollectorEnvelope(response({ ok: false, complete: false, execution: "none", calls: null, data: null, error: { code: "COLLECTOR_BUSY", stage: "collector", upstream_status: null, retry_after_ms: null } }), expected, 429)).toBe(false);
    expect(validateCollectorEnvelope(response({ ok: false, complete: false, execution: "none", calls: 1, data: null, error: { code: "COLLECTOR_BUSY", stage: "collector", upstream_status: null, retry_after_ms: null } }), expected, 429)).toBe(false);
    expect(validateCollectorEnvelope(response({ ok: false, complete: false, execution: "none", calls: 0, data: null, error: { code: "COLLECTOR_BUSY", stage: "collector", upstream_status: null, retry_after_ms: null } }), expected, 429)).toBe(true);
    expect(validateCollectorEnvelope(response({ calls: 4 }), expected, 200)).toBe(false);
    expect(validateCollectorEnvelope(response({ calls: null }), expected, 200)).toBe(true);
    expect(validateCollectorEnvelope(response(), expected, 200)).toBe(true);
    // 错误状态不允许携带 ok=true，200 不允许 ok=false。
    expect(validateCollectorEnvelope(response(), expected, 504)).toBe(false);
    expect(validateCollectorEnvelope(errorResponse, expected, 200)).toBe(false);
  });
});
