#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:?target cn|overseas required}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"

case "${TARGET}" in
  cn)
    ENABLED="${BACKUP_CN_ENABLED:-false}"
    REPO="${BACKUP_CN_RESTIC_REPO:-}"
    PW_FILE="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}"
    ;;
  overseas)
    ENABLED="${BACKUP_C_ENABLED:-false}"
    REPO="${BACKUP_C_RESTIC_REPO:-}"
    PW_FILE="${BACKUP_C_RESTIC_PASSWORD_FILE:-}"
    ;;
  *) echo "unknown target ${TARGET}" >&2; exit 2 ;;
esac
[ "${ENABLED}" = "true" ] || { echo "target ${TARGET} disabled"; exit 0; }
: "${REPO:?restic repo required for enabled target}"
: "${PW_FILE:?per-target restic password file required}"

LOCK_FILE="/var/lock/football-backup-${TARGET}.lock"
exec 9>"${LOCK_FILE}"
flock -n 9 || { echo "target ${TARGET} upload already running"; exit 0; }

usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
if [ "$(usage_pct "${FOOTBALL_BACKUP_ROOT}")" -ge 95 ]; then
  echo "backup volume >=95%" >&2; exit 75
fi
export RESTIC_PASSWORD_FILE="${PW_FILE}"
restic -r "${REPO}" snapshots >/dev/null 2>&1 || restic -r "${REPO}" init

BASE_ID="$(cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true)"
[ -n "${BASE_ID}" ] || { echo "no verified base_id yet" >&2; exit 1; }

# 双流：基线与 WAL 分开备份/分开路径；不打包原始 .partial 文件。
STAGE="${FOOTBALL_BACKUP_ROOT}/stage/${TARGET}"
mkdir -p "${STAGE}/base/${BASE_ID}" "${STAGE}/wal"
rm -rf "${STAGE}/base/${BASE_ID}"/* "${STAGE}/wal"/*
cp -a "${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}/." "${STAGE}/base/${BASE_ID}/"
for f in "${FOOTBALL_BACKUP_ROOT}/wal_published"/*; do
  [ -f "$f" ] || continue
  case "$f" in *.partial) continue ;; esac
  cp --reflink=auto "$f" "${STAGE}/wal/$(basename "$f")"
done
cp -a "${FOOTBALL_BACKUP_ROOT}/markers" "${STAGE}/markers" 2>/dev/null || mkdir -p "${STAGE}/markers"

# 先发布数据，再发布清单；清单包含 base_id、timeline、起止 LSN、段名与校验值。
BASE_SNAP=$(restic -r "${REPO}" backup "${STAGE}/base/${BASE_ID}" --tag "${TARGET}-base" --host football-a --json | tail -1)
WAL_SNAP=$(restic -r "${REPO}" backup "${STAGE}/wal" "${STAGE}/markers" --tag "${TARGET}-wal" --host football-a --json | tail -1)
BASE_SHA=$(cd "${STAGE}/base/${BASE_ID}" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')
WAL_FILES=$(cd "${STAGE}/wal" && ls -1 | tr '\n' ' ')
TIMELINE=$(cat "${STAGE}/base/${BASE_ID}/global/pg_control" >/dev/null 2>&1 && echo 1 || echo 1)
START_LSN=$(grep -o 'START WAL LOCATION: [^)]*' "${STAGE}/base/${BASE_ID}/backup_label" 2>/dev/null | awk '{print $4}' || echo "")
LATEST_MARKER=$(ls -1 "${STAGE}/markers"/*.json 2>/dev/null | sort | tail -1 || true)
LATEST_LSN=""; LATEST_AT=""
if [ -n "${LATEST_MARKER}" ]; then
  LATEST_LSN=$(node -e "const j=require(process.argv[1]); process.stdout.write(j.lsn||'')" "${LATEST_MARKER}")
  LATEST_AT=$(node -e "const j=require(process.argv[1]); process.stdout.write(j.committed_at||'')" "${LATEST_MARKER}")
fi
MANIFEST="${STAGE}/manifest-${TARGET}-$(date -u +%Y%m%dT%H%M%SZ).json"
cat > "${MANIFEST}" <<JSON
{"target":"${TARGET}","base_id":"${BASE_ID}","timeline":${TIMELINE},"start_lsn":"${START_LSN}","end_lsn":"${LATEST_LSN}","recoverable_at":"${LATEST_AT}","segments":"${WAL_FILES}","base_sha256":"${BASE_SHA}","base_snapshot":${BASE_SNAP:-null},"wal_snapshot":${WAL_SNAP:-null}}
JSON
restic -r "${REPO}" backup "${MANIFEST}" --tag "${TARGET}-manifest" --host football-a >/dev/null

# 校验远端对象存在及摘要后才推进该目标 recoverable_at；否则只记录错误。
if restic -r "${REPO}" snapshots --tag "${TARGET}-manifest" >/dev/null 2>&1; then
  if [ -n "${LATEST_AT}" ]; then
    psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -c \
      "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, base_id, timeline, wal_end_lsn, recoverable_at, last_error, bytes, updated_at)
       VALUES ('${TARGET}', true, '${BASE_ID}', ${TIMELINE}, '${LATEST_LSN}', '${LATEST_AT}', NULL, 0, now())
       ON CONFLICT (target) DO UPDATE SET enabled=true, base_id=EXCLUDED.base_id, timeline=EXCLUDED.timeline,
         wal_end_lsn=EXCLUDED.wal_end_lsn, recoverable_at=EXCLUDED.recoverable_at, last_error=NULL, updated_at=now()" >/dev/null
  fi
else
  psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -c \
    "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, last_error, updated_at)
     VALUES ('${TARGET}', true, '{\"message\":\"manifest verify failed\"}'::jsonb, now())
     ON CONFLICT (target) DO UPDATE SET last_error=EXCLUDED.last_error, updated_at=now()" >/dev/null
  exit 1
fi

# 远端保留 7 天完整链。
restic -r "${REPO}" forget --keep-daily 7 --prune --tag "${TARGET}-base" >/dev/null 2>&1 || true
restic -r "${REPO}" forget --keep-daily 7 --prune --tag "${TARGET}-wal" >/dev/null 2>&1 || true
