import type { CloudBaseDb, CloudBaseDocument } from "./cloudbase-db.js";
import { cloudBaseCollectionName } from "./cloudbase-db.js";
import { qualifiedTable, type PostgresQueryFn } from "./postgres-schema.js";
import type { ProviderUsageBucket, ProviderUsageStore } from "../provider/budget.js";
import { usageBucketId } from "../provider/budget.js";

export class CloudBaseProviderUsageStore implements ProviderUsageStore {
  private readonly collection: string;
  private readonly schema: string | undefined;

  constructor(private readonly db: CloudBaseDb, namespace: string, schema?: string) {
    this.collection = cloudBaseCollectionName(namespace, "provider_usage");
    this.schema = schema;
  }

  async reserve(bucket: ProviderUsageBucket, limit: number, now: Date): Promise<boolean> {
    if (this.db.reserveCounter === undefined) {
      throw new Error("CloudBase database adapter does not support atomic counters");
    }
    const id = usageBucketId(bucket);
    const initial: CloudBaseDocument = {
      _id: id,
      source_id: bucket.source_id,
      bucket_type: bucket.bucket_type,
      bucket_key: bucket.bucket_key,
      bucket_start: bucket.bucket_start,
      ...(bucket.key_id ? { key_id: bucket.key_id } : {}),
      ...(bucket.league_id ? { league_id: bucket.league_id } : {}),
      request_count: 0,
      created_at: now,
      updated_at: now,
      schema_version: 1,
    };
    return this.db.reserveCounter(this.collection, id, "request_count", limit, initial);
  }

  async release(bucket: ProviderUsageBucket): Promise<void> {
    if (this.db.adjustCounter === undefined) {
      throw new Error("CloudBase database adapter does not support atomic counters");
    }
    await this.db.adjustCounter(this.collection, usageBucketId(bucket), "request_count", -1);
  }

  async read(bucket: ProviderUsageBucket): Promise<number> {
    if (this.db.getCounter === undefined) {
      throw new Error("CloudBase database adapter does not support atomic counters");
    }
    return this.db.getCounter(this.collection, usageBucketId(bucket), "request_count");
  }

  async reserveBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<boolean> {
    const count = Math.max(0, Math.floor(units));
    if (count === 0) return true;
    const ordered = this.sortAndDedupeBuckets(buckets);
    if (ordered.length === 0) return true;
    if (this.schema === undefined) {
      for (const entry of ordered) {
        if (entry.limit === null || entry.limit === undefined) continue;
        const used = await this.read(entry.bucket);
        if (used + count > entry.limit) return false;
      }
      const now = new Date();
      for (const entry of ordered) {
        for (let i = 0; i < count; i += 1) {
          if (!await this.reserve(entry.bucket, Number.MAX_SAFE_INTEGER, now)) return false;
        }
      }
      return true;
    }
    const table = qualifiedTable(this.schema, this.collection);
    const nowIso = new Date().toISOString();
    for (const entry of ordered) {
      await this.ensureBucketRowInTx(txQuery, table, entry.id, entry.bucket, nowIso);
    }
    const locked = await txQuery(
      `SELECT _id, COALESCE((document->>'request_count')::bigint, 0)::bigint AS used
       FROM ${table}
       WHERE _id = ANY($1::text[])
       ORDER BY _id ASC
       FOR UPDATE`,
      [ordered.map((entry) => entry.id)],
    );
    const usedById = new Map<string, number>();
    for (const row of locked.rows) {
      usedById.set(String(row._id), Number(row.used ?? 0));
    }
    for (const entry of ordered) {
      if (entry.limit === null || entry.limit === undefined) continue;
      const used = usedById.get(entry.id) ?? 0;
      if (used + count > entry.limit) return false;
    }
    for (const entry of ordered) {
      const nextUsed = (usedById.get(entry.id) ?? 0) + count;
      await this.writeCountInTx(txQuery, table, entry.id, nextUsed, nowIso);
    }
    return true;
  }

  async releaseBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<void> {
    const count = Math.max(0, Math.floor(units));
    if (count === 0) return;
    const ordered = this.sortAndDedupeBuckets(buckets);
    if (ordered.length === 0) return;
    if (this.schema === undefined) {
      for (const entry of ordered) {
        for (let i = 0; i < count; i += 1) await this.release(entry.bucket);
      }
      return;
    }
    const table = qualifiedTable(this.schema, this.collection);
    const nowIso = new Date().toISOString();
    for (const entry of ordered) {
      await this.ensureBucketRowInTx(txQuery, table, entry.id, entry.bucket, nowIso);
    }
    const locked = await txQuery(
      `SELECT _id, COALESCE((document->>'request_count')::bigint, 0)::bigint AS used
       FROM ${table}
       WHERE _id = ANY($1::text[])
       ORDER BY _id ASC
       FOR UPDATE`,
      [ordered.map((entry) => entry.id)],
    );
    const usedById = new Map<string, number>();
    for (const row of locked.rows) {
      usedById.set(String(row._id), Number(row.used ?? 0));
    }
    for (const entry of ordered) {
      const nextUsed = Math.max(0, (usedById.get(entry.id) ?? 0) - count);
      await this.writeCountInTx(txQuery, table, entry.id, nextUsed, nowIso);
    }
  }

  private sortAndDedupeBuckets(
    buckets: readonly ProviderUsageBucket[],
  ): Array<{ id: string; bucket: ProviderUsageBucket; limit: number | null }> {
    const byId = new Map<string, { id: string; bucket: ProviderUsageBucket; limit: number | null }>();
    for (const bucket of buckets) {
      const id = usageBucketId(bucket);
      const limit = bucket.limit === undefined ? null : bucket.limit;
      const existing = byId.get(id);
      if (existing === undefined) {
        byId.set(id, { id, bucket, limit });
      } else if (limit !== null && (existing.limit === null || limit < existing.limit)) {
        existing.limit = limit;
      }
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private async ensureBucketRowInTx(
    txQuery: PostgresQueryFn,
    table: string,
    id: string,
    bucket: ProviderUsageBucket,
    nowIso: string,
  ): Promise<void> {
    const initial: CloudBaseDocument = {
      _id: id,
      source_id: bucket.source_id,
      bucket_type: bucket.bucket_type,
      bucket_key: bucket.bucket_key,
      bucket_start: bucket.bucket_start instanceof Date ? bucket.bucket_start.toISOString() : String(bucket.bucket_start),
      ...(bucket.key_id ? { key_id: bucket.key_id } : {}),
      ...(bucket.league_id ? { league_id: bucket.league_id } : {}),
      ...(bucket.pool ? { pool: bucket.pool } : {}),
      request_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
      schema_version: 1,
    };
    await txQuery(
      `INSERT INTO ${table} (_id, document) VALUES ($1, $2::jsonb) ON CONFLICT (_id) DO NOTHING`,
      [id, JSON.stringify(initial)],
    );
  }

  private async writeCountInTx(
    txQuery: PostgresQueryFn,
    table: string,
    id: string,
    nextUsed: number,
    nowIso: string,
  ): Promise<void> {
    await txQuery(
      `UPDATE ${table}
       SET document = jsonb_set(
         jsonb_set(document, '{request_count}', to_jsonb($2::bigint)),
         '{updated_at}', to_jsonb($3::text)
       )
       WHERE _id = $1`,
      [id, nextUsed, nowIso],
    );
  }
}
