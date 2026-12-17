import { describe, expect, it } from "vitest";
import type { ProviderUsageBucket } from "../provider/budget.js";
import { usageBucketId } from "../provider/budget.js";
import type { CloudBaseDb } from "./cloudbase-db.js";
import { CloudBaseProviderUsageStore } from "./cloudbase-provider-usage.js";
import type { PostgresQueryFn } from "./postgres-schema.js";

const NAMESPACE = "ns";
const SCHEMA = "s";

function bucket(bucketStart: Date | string, key = "202612151200"): ProviderUsageBucket {
  return {
    source_id: "bsd",
    bucket_type: "minute",
    bucket_key: key,
    bucket_start: bucketStart as Date,
  };
}

function recordingQuery(): { query: PostgresQueryFn; calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = (async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    return { rows: [] };
  }) as unknown as PostgresQueryFn;
  return { query, calls };
}

describe("CloudBaseProviderUsageStore jsonb compatibility", () => {
  it("[14.2] 释放从 PG jsonb 读回的 ISO 字符串 bucket_start 不抛 TypeError", async () => {
    const store = new CloudBaseProviderUsageStore({} as CloudBaseDb, NAMESPACE, SCHEMA);
    const { query, calls } = recordingQuery();
    await expect(
      store.releaseBucketsInTx(query, [bucket("2026-12-15T12:00:00.000Z")], 2),
    ).resolves.toBeUndefined();
    const inserted = JSON.parse(String(calls[0]?.params[1])) as Record<string, unknown>;
    expect(inserted.bucket_start).toBe("2026-12-15T12:00:00.000Z");
  });

  it("[14.2] 仍兼容调用方直接传 Date 实例", async () => {
    const store = new CloudBaseProviderUsageStore({} as CloudBaseDb, NAMESPACE, SCHEMA);
    const { query, calls } = recordingQuery();
    const start = new Date("2026-12-15T12:00:00.000Z");
    await store.releaseBucketsInTx(query, [bucket(start)], 1);
    const inserted = JSON.parse(String(calls[0]?.params[1])) as Record<string, unknown>;
    expect(inserted.bucket_start).toBe(start.toISOString());
    expect(calls[1]?.params).toEqual([[usageBucketId(bucket(start))]]);
    expect(calls[2]?.params).toEqual([usageBucketId(bucket(start)), 0, expect.any(String)]);
  });
});
