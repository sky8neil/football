#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

const TARGETS = ["local", "cn", "overseas"];
/** 阶段错误按固定优先级汇总到 last_error，保证并发写入不会互相覆盖。 */
const STAGE_ORDER = ["verify", "candidate_verify", "cleanup", "upload", "wal_gap", "wal", "base", "local"];
const STAGE_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

export function backupStatusTargets(data) {
  if (data !== null && typeof data === "object" && Object.keys(data).length > 0) {
    return Object.keys(data).filter((key) => TARGETS.includes(key));
  }
  return [...TARGETS];
}

/** undefined 保留原值，null 清空，对象写入 jsonb。 */
export function lastErrorWrite(value) {
  if (value === undefined) return { keep: true, clear: false, json: null };
  if (value === null) return { keep: false, clear: true, json: null };
  return { keep: false, clear: false, json: JSON.stringify(value) };
}

function enabledFor(target, env) {
  if (target === "local") return true;
  const key = target === "cn" ? "BACKUP_CN_ENABLED" : "BACKUP_C_ENABLED";
  return env[key] === "true";
}

function assertStage(stage) {
  if (stage === undefined) return;
  if (typeof stage !== "string" || !STAGE_PATTERN.test(stage)) throw new Error("error_stage invalid");
}

/** 汇总阶段错误：先按固定优先级，再按写入顺序兜底。 */
export function stageSummary(stageErrors) {
  if (stageErrors === null || stageErrors === undefined || typeof stageErrors !== "object" || Array.isArray(stageErrors)) {
    return null;
  }
  const present = (value) => value !== null && value !== undefined;
  for (const stage of STAGE_ORDER) {
    if (present(stageErrors[stage])) return stageErrors[stage];
  }
  for (const value of Object.values(stageErrors)) {
    if (present(value)) return value;
  }
  return null;
}

function fieldSql(keepParam, valueParam, existingColumn) {
  return `CASE WHEN ${keepParam}::boolean THEN ${existingColumn} ELSE ${valueParam} END`;
}

function markerText(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  if (!/^[0-9]+$/.test(text)) throw new Error("marker id invalid");
  return text;
}

function compareMarker(existing, next) {
  if (existing === null || existing === undefined) return -1;
  const left = BigInt(existing);
  const right = BigInt(next);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sameText(left, right) {
  if (left === null || left === undefined || right === null || right === undefined || right === "") return false;
  return String(left) === String(right);
}

/** 只清指定阶段；其它阶段还在时 last_error 保持非空。 */
function mergeStageErrors(existing, errorStage, lastErrorValue) {
  assertStage(errorStage);
  const stageErrors = existing !== null && existing !== undefined && typeof existing === "object" && !Array.isArray(existing)
    ? { ...existing }
    : {};
  if (errorStage === undefined) {
    return { stageErrors, keepStages: true, writeLastError: lastErrorWrite(lastErrorValue) };
  }
  const decision = lastErrorWrite(lastErrorValue);
  if (decision.clear) delete stageErrors[errorStage];
  else if (!decision.keep) stageErrors[errorStage] = lastErrorValue;
  const summary = stageSummary(stageErrors);
  return {
    stageErrors,
    keepStages: false,
    writeLastError: {
      keep: false,
      clear: summary === null,
      json: summary === null ? null : JSON.stringify(summary),
    },
  };
}

function useRetiringBase(previousManifest, retiringManifest) {
  return sameText(previousManifest, retiringManifest);
}

function validateCandidateVerify(target, row) {
  const verifyRecord = row.candidate_verify !== null
    && row.candidate_verify !== undefined
    && typeof row.candidate_verify === "object"
    && !Array.isArray(row.candidate_verify)
    ? row.candidate_verify
    : null;
  const verifyTarget = verifyRecord ? verifyRecord.target : row.verify_target;
  const verifyBaseId = verifyRecord ? verifyRecord.base_id : row.verify_base_id;
  const verifyBaseSnapshotId = verifyRecord ? verifyRecord.base_snapshot_id : row.verify_base_snapshot_id;
  const verifyManifestSnapshotId = verifyRecord
    ? (verifyRecord.manifest_snapshot_id ?? verifyRecord.verified_manifest_snapshot_id)
    : row.verified_manifest_snapshot_id;
  const verifyAtRaw = verifyRecord ? verifyRecord.verified_at : row.verified_at;
  const verifyAtDate = verifyAtRaw !== null && verifyAtRaw !== undefined && verifyAtRaw !== ""
    ? new Date(verifyAtRaw)
    : null;
  const verifyAtValid = verifyAtDate !== null && !Number.isNaN(verifyAtDate.getTime());
  const ok = Boolean(
    row.base_id
    && row.base_snapshot_id
    && row.manifest_snapshot_id
    && sameText(verifyTarget, target)
    && sameText(verifyBaseSnapshotId, row.base_snapshot_id)
    && sameText(verifyManifestSnapshotId, row.manifest_snapshot_id)
    && (verifyBaseId === undefined || sameText(verifyBaseId, row.base_id))
    && verifyAtValid,
  );
  return {
    ok,
    verifiedManifestSnapshotId: ok ? String(verifyManifestSnapshotId) : null,
    verifiedAt: ok ? verifyAtDate : null,
  };
}

async function rollback(client) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // 回滚失败时保留原始错误。
  }
}

async function lockStatusRow(client, safeSchema, target, enabled, now) {
  await client.query("BEGIN");
  await client.query(
    `INSERT INTO "${safeSchema}"."backup_status" (target, enabled, stage_errors, updated_at)
     VALUES ($1, $2, '{}'::jsonb, $3)
     ON CONFLICT (target) DO NOTHING`,
    [target, enabled, now],
  );
  const current = await client.query(
    `SELECT base_id, timeline, manifest_snapshot_id, verified_manifest_snapshot_id, verified_at,
            published_marker_id, previous_base_id, previous_manifest_snapshot_id, previous_wal_snapshot_id,
            previous_marker_id, previous_timeline, candidate_base_id, candidate_base_snapshot_id,
            candidate_timeline, candidate_bytes, stage_errors,
            base_snapshot_id, wal_snapshot_id, published_index_json, index_export_pending,
            verifying_manifest_snapshot_id, verifying_started_at
     FROM "${safeSchema}"."backup_status" WHERE target = $1 FOR UPDATE`,
    [target],
  );
  return current.rows[0];
}

async function publishChain(client, safeSchema, target, row, enabled, now) {
  const nextMarker = markerText(row.published_marker_id);
  if (nextMarker === null) throw new Error("published_marker_id required");
  const existing = await lockStatusRow(client, safeSchema, target, enabled, now);
  const order = compareMarker(existing.published_marker_id, nextMarker);
  if (order > 0) {
    await client.query("COMMIT");
    return { applied: false, idempotent: false, export_pending: false, previous_rotated: false, use_retiring_as_previous_base: false };
  }
  if (order === 0) {
    // 同一 marker 重试只允许补导出同一清单的索引，绝不覆盖较新发布或其它清单。
    const sameManifest = sameText(existing.manifest_snapshot_id, row.manifest_snapshot_id);
    const pending = sameManifest && existing.index_export_pending === true;
    await client.query("COMMIT");
    return {
      applied: pending,
      idempotent: sameManifest,
      export_pending: pending,
      previous_rotated: false,
      use_retiring_as_previous_base: false,
      published_index_json: sameManifest ? (existing.published_index_json ?? null) : null,
    };
  }
  const isInitialPublish = !existing.base_id
    || !existing.manifest_snapshot_id
    || existing.published_marker_id === null
    || existing.published_marker_id === undefined;
  const isCrossBasePromotion = !isInitialPublish && (
    !sameText(existing.base_id, row.base_id)
    || (existing.base_snapshot_id !== null
      && existing.base_snapshot_id !== undefined
      && !sameText(existing.base_snapshot_id, row.base_snapshot_id))
  );
  const requiresVerify = isInitialPublish || isCrossBasePromotion;
  const verifyCheck = validateCandidateVerify(target, row);
  if (requiresVerify && !verifyCheck.ok) {
    await client.query("ROLLBACK");
    return {
      applied: false,
      rejected: true,
      reason: "candidate_verification_required",
      idempotent: false,
      export_pending: false,
      previous_rotated: false,
      use_retiring_as_previous_base: false,
    };
  }
  const verifiedCurrent = order < 0
    && sameText(existing.verified_manifest_snapshot_id, existing.manifest_snapshot_id)
    && existing.verified_manifest_snapshot_id !== null
    && existing.manifest_snapshot_id !== null;
  // 同一 marker 重试只补齐该链快照，不轮换 previous_*，也不改 verified_*。
  const previous = verifiedCurrent
    ? {
      previous_base_id: existing.base_id ?? null,
      previous_manifest_snapshot_id: existing.manifest_snapshot_id ?? null,
      previous_wal_snapshot_id: row.retiring_wal_snapshot_id ?? existing.wal_snapshot_id ?? null,
      previous_marker_id: markerText(existing.published_marker_id),
      previous_timeline: existing.timeline ?? null,
    }
    : {
      previous_base_id: existing.previous_base_id ?? null,
      previous_manifest_snapshot_id: existing.previous_manifest_snapshot_id ?? null,
      previous_wal_snapshot_id: existing.previous_wal_snapshot_id ?? null,
      previous_marker_id: markerText(existing.previous_marker_id),
      previous_timeline: existing.previous_timeline ?? null,
    };
  const clearCandidate = existing.candidate_base_id === null
    || existing.candidate_base_id === undefined
    || existing.candidate_base_id === row.base_id;
  const candidate = clearCandidate
    ? { candidate_base_id: null, candidate_base_snapshot_id: null, candidate_timeline: null, candidate_bytes: null }
    : {
      candidate_base_id: existing.candidate_base_id ?? null,
      candidate_base_snapshot_id: existing.candidate_base_snapshot_id ?? null,
      candidate_timeline: existing.candidate_timeline ?? null,
      candidate_bytes: existing.candidate_bytes ?? null,
    };
  const stage = mergeStageErrors(existing.stage_errors, row.error_stage, row.last_error);
  const existingCandidateErr = existing.stage_errors !== null
    && existing.stage_errors !== undefined
    && typeof existing.stage_errors === "object"
    && !Array.isArray(existing.stage_errors)
    ? existing.stage_errors.candidate_verify
    : undefined;
  const clearedCandidateErr = requiresVerify && verifyCheck.ok && existingCandidateErr !== undefined && existingCandidateErr !== null;
  if (clearedCandidateErr) {
    delete stage.stageErrors.candidate_verify;
  } else if (!clearCandidate && existingCandidateErr !== undefined && existingCandidateErr !== null) {
    // 旧链或同基线更新不得清除未晋升候选的演练失败告警。
    stage.stageErrors.candidate_verify = existingCandidateErr;
  }
  if (!stage.keepStages || clearedCandidateErr) {
    const recomputedSummary = stageSummary(stage.stageErrors);
    stage.writeLastError = {
      keep: false,
      clear: recomputedSummary === null,
      json: recomputedSummary === null ? null : JSON.stringify(recomputedSummary),
    };
  }
  const useRetiring = useRetiringBase(previous.previous_manifest_snapshot_id, row.retiring_manifest_snapshot_id);
  const publishedIndexDoc = row.published_index_json !== undefined && row.published_index_json !== null
    ? {
      ...row.published_index_json,
      target,
      base_id: row.base_id ?? row.published_index_json.base_id ?? null,
      base_snapshot_id: row.base_snapshot_id ?? row.published_index_json.base_snapshot_id ?? null,
      wal_snapshot_id: row.wal_snapshot_id ?? row.published_index_json.wal_snapshot_id ?? null,
      manifest_snapshot_id: row.manifest_snapshot_id ?? row.published_index_json.manifest_snapshot_id ?? null,
      marker_id: Number(nextMarker),
      previous_base_snapshot_id: useRetiring
        ? (row.retiring_base_snapshot_id ?? existing.base_snapshot_id ?? row.published_index_json.previous_base_snapshot_id ?? null)
        : (row.published_index_json.previous_base_snapshot_id ?? null),
    }
    : null;
  const candidateVerified = verifyCheck.ok;
  // 常规发布不改 verified_at / verified_manifest_snapshot_id；仅候选链先演练通过再晋升时同步写入。
  const updated = await client.query(
    `UPDATE "${safeSchema}"."backup_status" SET
       enabled=$2,
       base_id=$3,
       timeline=$4,
       wal_end_lsn=$5,
       recoverable_at=$6,
       bytes=$7,
       manifest_snapshot_id=$8,
       published_marker_id=$9,
       previous_base_id=$10,
       previous_manifest_snapshot_id=$11,
       previous_wal_snapshot_id=$12,
       previous_marker_id=$13,
       previous_timeline=$14,
       candidate_base_id=$15,
       candidate_base_snapshot_id=$16,
       candidate_timeline=$17,
       candidate_bytes=$18,
       stage_errors=$19::jsonb,
       last_error=CASE WHEN $20::boolean THEN NULL ELSE $21::jsonb END,
       updated_at=$22,
       base_snapshot_id=$23,
       wal_snapshot_id=$24,
       published_index_json=$25::jsonb,
       index_export_pending=$26,
       verified_manifest_snapshot_id=CASE WHEN $27::boolean THEN $28 ELSE verified_manifest_snapshot_id END,
       verified_at=CASE WHEN $27::boolean THEN $29 ELSE verified_at END
     WHERE target=$1
       AND (published_marker_id IS NULL OR published_marker_id < $9)`,
    [
      target,
      enabled,
      row.base_id ?? null,
      row.timeline ?? null,
      row.wal_end_lsn ?? null,
      row.recoverable_at ? new Date(row.recoverable_at) : null,
      row.bytes ?? null,
      row.manifest_snapshot_id ?? null,
      nextMarker,
      previous.previous_base_id,
      previous.previous_manifest_snapshot_id,
      previous.previous_wal_snapshot_id,
      previous.previous_marker_id,
      previous.previous_timeline,
      candidate.candidate_base_id,
      candidate.candidate_base_snapshot_id,
      candidate.candidate_timeline,
      candidate.candidate_bytes,
      JSON.stringify(stage.stageErrors),
      stage.writeLastError.clear,
      stage.writeLastError.json,
      now,
      row.base_snapshot_id ?? null,
      row.wal_snapshot_id ?? null,
      publishedIndexDoc === null ? null : JSON.stringify(publishedIndexDoc),
      publishedIndexDoc !== null,
      candidateVerified,
      candidateVerified ? verifyCheck.verifiedManifestSnapshotId : null,
      candidateVerified ? verifyCheck.verifiedAt : null,
    ],
  );
  if (updated.rowCount !== 1) {
    await client.query("ROLLBACK");
    return { applied: false, idempotent: false, export_pending: false, previous_rotated: false, use_retiring_as_previous_base: false };
  }
  await client.query("COMMIT");
  return {
    applied: true,
    idempotent: false,
    export_pending: publishedIndexDoc !== null,
    previous_rotated: verifiedCurrent,
    use_retiring_as_previous_base: useRetiring,
    published_index_json: publishedIndexDoc,
  };
}

async function markIndexExported(client, safeSchema, target, row, enabled, now) {
  const manifestSnap = row.manifest_snapshot_id ?? null;
  const marker = markerText(row.published_marker_id);
  if (!manifestSnap && marker === null) throw new Error("manifest_snapshot_id or published_marker_id required");
  const existing = await lockStatusRow(client, safeSchema, target, enabled, now);
  const manifestMatches = manifestSnap ? sameText(existing.manifest_snapshot_id, manifestSnap) : true;
  const markerMatches = marker !== null ? sameText(existing.published_marker_id, marker) : true;
  if (!manifestMatches || !markerMatches) {
    await client.query("COMMIT");
    return { applied: false, cleared: false };
  }
  await client.query(
    `UPDATE "${safeSchema}"."backup_status"
     SET index_export_pending = false, updated_at = $2
     WHERE target = $1`,
    [target, now],
  );
  await client.query("COMMIT");
  return { applied: true, cleared: true };
}

async function recordVerify(client, safeSchema, target, row, enabled, now) {
  const restored = row.verified_manifest_snapshot_id ?? null;
  if (!restored) throw new Error("verified manifest missing");
  const existing = await lockStatusRow(client, safeSchema, target, enabled, now);
  const currentManifest = existing.manifest_snapshot_id ?? null;
  const currentVerified = existing.verified_manifest_snapshot_id ?? null;
  const isCurrentChain = currentManifest !== null && currentManifest === restored;
  // 旧链验证晚到不能覆盖已验证的新链：仅当前链未验证时才回写 verified_*。
  const applyVerified = isCurrentChain || currentVerified === null || currentManifest === null || currentVerified !== currentManifest;
  const previous = isCurrentChain
    ? {
      previous_base_id: null,
      previous_manifest_snapshot_id: null,
      previous_wal_snapshot_id: null,
      previous_marker_id: null,
      previous_timeline: null,
    }
    : {
      previous_base_id: row.verify_base_id ?? existing.previous_base_id ?? null,
      previous_manifest_snapshot_id: restored,
      previous_wal_snapshot_id: row.verify_wal_snapshot_id ?? existing.previous_wal_snapshot_id ?? null,
      previous_marker_id: markerText(row.verify_marker_id ?? existing.previous_marker_id),
      previous_timeline: row.verify_timeline ?? existing.previous_timeline ?? null,
    };
  const stage = mergeStageErrors(existing.stage_errors, row.error_stage, row.last_error);
  const clearVerifying = sameText(existing.verifying_manifest_snapshot_id, restored);
  await client.query(
    `UPDATE "${safeSchema}"."backup_status" SET
       enabled=$2,
       verified_at=CASE WHEN $3::boolean THEN $4 ELSE verified_at END,
       verified_manifest_snapshot_id=CASE WHEN $3::boolean THEN $5 ELSE verified_manifest_snapshot_id END,
       previous_base_id=$6,
       previous_manifest_snapshot_id=$7,
       previous_wal_snapshot_id=$8,
       previous_marker_id=$9,
       previous_timeline=$10,
       stage_errors=$11::jsonb,
       last_error=CASE WHEN $12::boolean THEN NULL ELSE $13::jsonb END,
       verifying_manifest_snapshot_id=CASE WHEN $15::boolean THEN NULL ELSE verifying_manifest_snapshot_id END,
       verifying_started_at=CASE WHEN $15::boolean THEN NULL ELSE verifying_started_at END,
       updated_at=$14
     WHERE target=$1`,
    [
      target,
      enabled,
      applyVerified,
      row.verified_at ? new Date(row.verified_at) : null,
      restored,
      previous.previous_base_id,
      previous.previous_manifest_snapshot_id,
      previous.previous_wal_snapshot_id,
      previous.previous_marker_id,
      previous.previous_timeline,
      JSON.stringify(stage.stageErrors),
      stage.writeLastError.clear,
      stage.writeLastError.json,
      now,
      clearVerifying,
    ],
  );
  await client.query("COMMIT");
  return { applied: true, verified_applied: applyVerified };
}

async function applyGeneric(client, safeSchema, target, input, enabled, now) {
  let row = input;
  assertStage(row.error_stage);
  // 禁用目标不参与 RPO 与告警判定，也不保留自己的阶段错误。
  const skipped = target !== "local" && !enabled;
  if (skipped) {
    row = { ...row, error_stage: undefined, last_error: null };
  }
  const existing = await lockStatusRow(client, safeSchema, target, enabled, now);
  const has = (key) => Object.prototype.hasOwnProperty.call(row, key);
  const currentStages = existing.stage_errors !== null && existing.stage_errors !== undefined && typeof existing.stage_errors === "object"
    ? { ...existing.stage_errors }
    : {};
  let stageErrors = skipped ? {} : currentStages;
  if (row.error_stage !== undefined) {
    const decision = lastErrorWrite(row.last_error);
    if (decision.clear) delete stageErrors[row.error_stage];
    else if (!decision.keep) stageErrors[row.error_stage] = row.last_error;
  }
  const summary = stageSummary(stageErrors);
  const writeLastError = row.error_stage !== undefined
    ? { keep: false, clear: summary === null, json: summary === null ? null : JSON.stringify(summary) }
    : lastErrorWrite(row.last_error);
  const expectedManifest = has("expected_manifest_snapshot_id")
    ? row.expected_manifest_snapshot_id
    : undefined;
  const expectedVerifying = has("expected_verifying_manifest_snapshot_id")
    ? row.expected_verifying_manifest_snapshot_id
    : undefined;
  const keep = (key) => !has(key);
  const value = (key) => (has(key) ? row[key] ?? null : null);
  await client.query(
    `UPDATE "${safeSchema}"."backup_status" SET
       enabled=$2,
       base_id=${fieldSql("$3", "$4", "base_id")},
       timeline=${fieldSql("$5", "$6", "timeline")},
       wal_end_lsn=${fieldSql("$7", "$8", "wal_end_lsn")},
       recoverable_at=${fieldSql("$9", "$10", "recoverable_at")},
       verified_at=CASE
         WHEN $11::text IS NOT NULL THEN
           CASE WHEN manifest_snapshot_id = $11::text THEN $12 ELSE verified_at END
         ELSE ${fieldSql("$13", "$14", "verified_at")}
       END,
       last_error=CASE
         WHEN $15::boolean THEN last_error
         WHEN $16::boolean THEN NULL
         ELSE $17::jsonb
       END,
       bytes=${fieldSql("$18", "$19", "bytes")},
       manifest_snapshot_id=${fieldSql("$20", "$21", "manifest_snapshot_id")},
       verified_manifest_snapshot_id=CASE
         WHEN $11::text IS NOT NULL THEN
           CASE WHEN manifest_snapshot_id = $11::text THEN $22 ELSE verified_manifest_snapshot_id END
         ELSE ${fieldSql("$23", "$24", "verified_manifest_snapshot_id")}
       END,
       candidate_base_id=${fieldSql("$25", "$26", "candidate_base_id")},
       candidate_base_snapshot_id=${fieldSql("$27", "$28", "candidate_base_snapshot_id")},
       candidate_timeline=${fieldSql("$29", "$30", "candidate_timeline")},
       candidate_bytes=${fieldSql("$31", "$32", "candidate_bytes")},
       verifying_manifest_snapshot_id=CASE
         WHEN $35::text IS NOT NULL THEN
           CASE WHEN verifying_manifest_snapshot_id = $35::text THEN $37 ELSE verifying_manifest_snapshot_id END
         ELSE ${fieldSql("$36", "$37", "verifying_manifest_snapshot_id")}
       END,
       verifying_started_at=CASE
         WHEN $35::text IS NOT NULL THEN
           CASE WHEN verifying_manifest_snapshot_id = $35::text THEN $39 ELSE verifying_started_at END
         ELSE ${fieldSql("$38", "$39", "verifying_started_at")}
       END,
       stage_errors=$33::jsonb,
       updated_at=$34
     WHERE target=$1`,
    [
      target,
      enabled,
      keep("base_id"), value("base_id"),
      keep("timeline"), value("timeline"),
      keep("wal_end_lsn"), value("wal_end_lsn"),
      keep("recoverable_at"), value("recoverable_at") ? new Date(row.recoverable_at) : null,
      expectedManifest ?? null,
      value("verified_at") ? new Date(row.verified_at) : null,
      keep("verified_at"), value("verified_at") ? new Date(row.verified_at) : null,
      writeLastError.keep,
      writeLastError.clear,
      writeLastError.json,
      keep("bytes"), value("bytes"),
      keep("manifest_snapshot_id"), value("manifest_snapshot_id"),
      value("verified_manifest_snapshot_id"),
      keep("verified_manifest_snapshot_id"), value("verified_manifest_snapshot_id"),
      keep("candidate_base_id"), value("candidate_base_id"),
      keep("candidate_base_snapshot_id"), value("candidate_base_snapshot_id"),
      keep("candidate_timeline"), value("candidate_timeline"),
      keep("candidate_bytes"), value("candidate_bytes"),
      JSON.stringify(stageErrors),
      now,
      expectedVerifying ?? null,
      keep("verifying_manifest_snapshot_id"), value("verifying_manifest_snapshot_id"),
      keep("verifying_started_at"), value("verifying_started_at") ? new Date(row.verifying_started_at) : null,
    ],
  );
  await client.query("COMMIT");
  return { applied: true };
}

export async function updateBackupStatus(env = process.env, now = new Date(), input = null, options = {}) {
  const url = env.FOOTBALL_DATABASE_URL;
  const schema = env.FOOTBALL_DATABASE_SCHEMA;
  if ((!options.client && !url) || !schema) throw new Error("database env missing");
  const data = input ?? (env.BACKUP_STATUS_FILE ? JSON.parse(await readFile(env.BACKUP_STATUS_FILE, "utf8")) : {});
  let client = options.client ?? null;
  const ownsClient = client === null;
  if (ownsClient) {
    const pg = (await import("pg")).default;
    client = new pg.Client({ connectionString: url });
    await client.connect();
  }
  const results = {};
  try {
    const safeSchema = String(schema).replaceAll('"', '""');
    for (const target of backupStatusTargets(data)) {
      const enabled = enabledFor(target, env);
      const row = data[target] ?? {};
      try {
        if (row.chain_publish === true) results[target] = await publishChain(client, safeSchema, target, row, enabled, now);
        else if (row.mark_index_exported === true) results[target] = await markIndexExported(client, safeSchema, target, row, enabled, now);
        else if (row.record_verify === true) results[target] = await recordVerify(client, safeSchema, target, row, enabled, now);
        else results[target] = await applyGeneric(client, safeSchema, target, row, enabled, now);
      } catch (error) {
        await rollback(client);
        throw error;
      }
    }
  } finally {
    if (ownsClient) await client.end();
  }
  return { results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raw = process.argv[2];
  const input = raw === undefined ? null : JSON.parse(raw);
  updateBackupStatus(process.env, new Date(), input)
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
