import { describe, expect, it, vi } from "vitest";
import { buildCollectorRequest, RemoteAdapter, RemoteCollectorClient } from "./remote-client.js";
import { COLLECTOR_PROTOCOL_VERSION, type CollectorRequest, type CollectorResponse } from "../shared/collector-contract.js";

function responseFor(req: CollectorRequest, overrides: Partial<CollectorResponse> = {}): CollectorResponse {
  return {
    protocol: 1,
    request_id: req.request_id,
    attempt_id: req.attempt_id,
    node: req.node,
    provider: req.provider,
    ok: true,
    execution: "complete",
    calls: 1,
    observed_at: "2026-12-15T10:00:00.000Z",
    elapsed_ms: 100,
    upstream_ms: 90,
    complete: true,
    data: [],
    error: null,
    next_cursor: null,
    rate_limit: null,
    cache_status: "fresh",
    ...overrides,
  };
}

describe("RemoteCollectorClient", () => {
  it("sends authenticated envelope and accepts exact complete response", async () => {
    let sent: CollectorRequest | null = null;
    let auth = "";
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      auth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      const parsed = JSON.parse(String(init?.body)) as CollectorRequest;
      sent = parsed;
      return new Response(JSON.stringify(responseFor(parsed, { data: [] })), { status: 200 });
    });
    const fetchImpl = fetchMock as unknown as typeof fetch;
    const client = new RemoteCollectorClient({ nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }], fetchImpl, now: () => new Date("2026-12-15T10:00:00.000Z") });
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "live", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "range", from: "2026-12-15", to: "2026-12-15" } });
    const res = await client.collect("B", "/internal/v1/live", req);
    expect(res.ok).toBe(true);
    expect(auth).toBe("Bearer tok");
    expect((sent as CollectorRequest | null)?.request_id).toBe(req.request_id);
  });

  it("rejects mismatched identity, incomplete results and invalid envelope", async () => {
    const req = buildCollectorRequest({ node: "B", provider: "bsd", keyRef: "bsd#1", job: "fixtures", query: { league: { league_id: "premier_league", source_league_ref: "1", season_ref: "2026" }, mode: "season" } });
    const clientWith = (body: unknown, status = 200) => new RemoteCollectorClient({
      nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }],
      fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
    });
    await expect(clientWith(responseFor(req, { request_id: "d646dbc6-c225-4600-b971-df621312be7c" })).collect("B", "/internal/v1/fixtures", req)).rejects.toThrow(/rejected|invalid/);
    await expect(clientWith(responseFor(req, { complete: false, execution: "started", next_cursor: "x" })).collect("B", "/internal/v1/fixtures", req)).rejects.toThrow();
    await expect(clientWith({ nope: true }).collect("B", "/internal/v1/fixtures", req)).rejects.toThrow(/invalid envelope/);
  });

  it("RemoteAdapter maps league calls and propagates remote result callback", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as CollectorRequest;
      return new Response(JSON.stringify(responseFor(req, { data: [] })), { status: 200 });
    });
    const fetchImpl = fetchMock as unknown as typeof fetch;
    const client = new RemoteCollectorClient({ nodes: [{ node: "B", baseUrl: "https://collector-b.example.com", token: "tok" }], fetchImpl });
    const adapter = new RemoteAdapter(client, { source_id: "fd", provider: "football_data", key_refs: ["fd#1"] });
    const seen: Array<number | null> = [];
    const before = vi.fn(async () => undefined);
    const rows = await adapter.fetchFixturesByDateRange({ league_id: "premier_league", source_league_ref: "PL", season_ref: "2026" }, "2026-12-15", "2026-12-15", {
      jobType: "live_match" as never,
      serverNow: new Date(),
      beforeRequest: before,
      onRemoteResult: (calls) => { seen.push(calls); },
    });
    expect(rows).toEqual([]);
    expect(before).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1]);
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/internal/v1/live");
  });
});
