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
    if (this.schema === undefined) {
      const now = new Date();
      for (const bucket of buckets) {
        for (let i = 0; i < count; i += 1) {
          if (!await this.reserve(bucket, Number.MAX_SAFE_INTEGER, now)) return false;
        }
      }
      return true;
    }
    for (const bucket of buckets) await this.adjustInTx(txQuery, bucket, count);
    return true;
  }

  async releaseBucketsInTx(txQuery: PostgresQueryFn, buckets: readonly ProviderUsageBucket[], units: number): Promise<void> {
    const count = Math.max(0, Math.floor(units));
    if (count === 0) return;
    if (this.schema === undefined) {
      for (const bucket of buckets) {
        for (let i = 0; i < count; i += 1) await this.release(bucket);
      }
      return;
    }
    for (const bucket of buckets) await this.adjustInTx(txQuery, bucket, -count);
  }

  private async adjustInTx(txQuery: PostgresQueryFn, bucket: ProviderUsageBucket, delta: number): Promise<void> {
    const schema = this.schema;
    if (schema === undefined) return;
    const id = usageBucketId(bucket);
    const now = new Date().toISOString();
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
      created_at: now,
      updated_at: now,
      schema_version: 1,
    };
    const table = qualifiedTable(schema, this.collection);
    await txQuery(
      `INSERT INTO ${table} (_id, document) VALUES ($1, $2::jsonb) ON CONFLICT (_id) DO NOTHING`,
      [id, JSON.stringify(initial)],
    );
    await txQuery(
      `UPDATE ${table}
       SET document = jsonb_set(
         jsonb_set(document, '{request_count}', to_jsonb(GREATEST(0, COALESCE((document->>'request_count')::numeric, 0) + $2::numeric))),
         '{updated_at}', to_jsonb($3::text)
       )
       WHERE _id = $1`,
      [id, delta, now],
    );
  }
}
