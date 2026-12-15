#!/usr/bin/env node
import { pathToFileURL } from "node:url";
export async function updateBackupStatus(env = process.env, now = new Date()) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if (!url || !schema) throw new Error("database env missing");
  const pg = (await import("pg")).default;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const [target, key] of [["cn", "BACKUP_CN_ENABLED"], ["overseas", "BACKUP_C_ENABLED"]]) {
      const enabled = env[key] === "true";
      const lastError = enabled && env[`BACKUP_${target.toUpperCase()}_LAST_ERROR`] ? { message: env[`BACKUP_${target.toUpperCase()}_LAST_ERROR`] } : null;
      await client.query(
        `INSERT INTO "${schema}"."backup_status" (target, enabled, last_error, updated_at) VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (target) DO UPDATE SET enabled=EXCLUDED.enabled, last_error=EXCLUDED.last_error, updated_at=EXCLUDED.updated_at`,
        [target, enabled, lastError === null ? null : JSON.stringify(lastError), now],
      );
    }
  } finally {
    await client.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  updateBackupStatus().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
