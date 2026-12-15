#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

export async function updateBackupStatus(env = process.env, now = new Date(), input = null) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !schema) throw new Error("database env missing");
  const data = input ?? (env.BACKUP_STATUS_FILE ? JSON.parse(await readFile(env.BACKUP_STATUS_FILE, "utf8")) : {});
  const pg = (await import("pg")).default;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const [target, key] of [["cn", "BACKUP_CN_ENABLED"], ["overseas", "BACKUP_C_ENABLED"]]) {
      const enabled = env[key] === "true";
      if (input !== null && !(target in data)) continue;
      const row = data[target] ?? {};
      await client.query(
        `INSERT INTO "${schema}"."backup_status"
           (target, enabled, base_id, timeline, wal_end_lsn, recoverable_at, verified_at, last_error, bytes, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
         ON CONFLICT (target) DO UPDATE SET
           enabled=EXCLUDED.enabled, base_id=COALESCE(EXCLUDED.base_id, backup_status.base_id),
           timeline=COALESCE(EXCLUDED.timeline, backup_status.timeline),
           wal_end_lsn=COALESCE(EXCLUDED.wal_end_lsn, backup_status.wal_end_lsn),
           recoverable_at=COALESCE(EXCLUDED.recoverable_at, backup_status.recoverable_at),
           verified_at=COALESCE(EXCLUDED.verified_at, backup_status.verified_at),
           last_error=COALESCE(EXCLUDED.last_error, backup_status.last_error), bytes=COALESCE(EXCLUDED.bytes, backup_status.bytes), updated_at=EXCLUDED.updated_at`,
        [
          target, enabled,
          row.base_id ?? null, row.timeline ?? null, row.wal_end_lsn ?? null,
          row.recoverable_at ? new Date(row.recoverable_at) : null,
          row.verified_at ? new Date(row.verified_at) : null,
          row.last_error === undefined || row.last_error === null ? null : JSON.stringify(row.last_error),
          row.bytes ?? null, now,
        ],
      );
    }
  } finally {
    await client.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  updateBackupStatus().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
