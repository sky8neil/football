#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:?target cn|overseas required}"
STREAM="${2:-all}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
case "${TARGET}" in
  cn) ENABLED="${BACKUP_CN_ENABLED:-false}"; REPO="${BACKUP_CN_RESTIC_REPO:-}"; PW_FILE="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}" ;;
  overseas) ENABLED="${BACKUP_C_ENABLED:-false}"; REPO="${BACKUP_C_RESTIC_REPO:-}"; PW_FILE="${BACKUP_C_RESTIC_PASSWORD_FILE:-}" ;;
  *) echo "unknown target ${TARGET}" >&2; exit 2 ;;
esac
[ "${ENABLED}" = "true" ] || { echo "target ${TARGET} disabled"; exit 0; }
: "${REPO:?restic repo required for enabled target}"
: "${PW_FILE:?per-target restic password file required}"
export RESTIC_PASSWORD_FILE="${PW_FILE}"
LOCK_DIR="${FOOTBALL_BACKUP_ROOT}/.locks"
mkdir -p "${LOCK_DIR}"
psqlq() { psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -Atq "$@"; }
record_error() {
  psqlq -c "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, last_error, updated_at)
    VALUES ('${TARGET}', true, jsonb_build_object('message', '${1}'), now())
    ON CONFLICT (target) DO UPDATE SET last_error=EXCLUDED.last_error, updated_at=now()" >/dev/null 2>&1 || true
}
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
if [ "$(usage_pct "${FOOTBALL_BACKUP_ROOT}")" -ge 95 ]; then record_error "volume >=95%"; echo "backup volume >=95%" >&2; exit 75; fi
restic -r "${REPO}" snapshots >/dev/null 2>&1 || restic -r "${REPO}" init
BASE_ID="$(cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true)"
[ -n "${BASE_ID}" ] || { record_error "no verified base_id"; echo "no verified base_id yet" >&2; exit 1; }

upload_base() {
  exec 9>"${LOCK_DIR}/upload-${TARGET}-base.lock"
  flock -n 9 || exit 0
  MARKER="${LOCK_DIR}/uploaded-base-${TARGET}"
  if [ -f "${MARKER}" ] && [ "$(cat "${MARKER}")" = "${BASE_ID}" ]; then exit 0; fi
  BASE_DIR="${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}"
  [ -d "${BASE_DIR}" ] || { record_error "base dir missing"; exit 1; }
  TIMELINE=$(pg_controldata "${BASE_DIR}" 2>/dev/null | awk -F: '/Latest checkpoint.s TimeLineID/{gsub(/ /,"",$2);print $2}' || true)
  [ -n "${TIMELINE}" ] || TIMELINE=$(psqlq -c "SELECT timeline_id FROM pg_control_checkpoint()" 2>/dev/null || echo 1)
  BASE_BYTES=$(du -sb "${BASE_DIR}" | awk '{print $1}')
  BASE_SNAP=$(restic -r "${REPO}" backup "${BASE_DIR}" --tag "${TARGET}-base" --host football-a --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d.trim().split("\n").pop());process.stdout.write(j.snapshot_id||"")})')
  [ -n "${BASE_SNAP}" ] || { record_error "base snapshot failed"; exit 1; }
  restic -r "${REPO}" snapshots "${BASE_SNAP}" >/dev/null || { record_error "base snapshot verify failed"; exit 1; }
  printf '%s\n' "${BASE_ID}" > "${MARKER}"
  printf '%s\n' "${BASE_BYTES}" > "${LOCK_DIR}/base-bytes-${TARGET}"
  psqlq -c "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, base_id, timeline, bytes, updated_at)
    VALUES ('${TARGET}', true, '${BASE_ID}', ${TIMELINE}, ${BASE_BYTES}, now())
    ON CONFLICT (target) DO UPDATE SET enabled=true, base_id=EXCLUDED.base_id, timeline=EXCLUDED.timeline, bytes=COALESCE(backup_status.bytes,0)+${BASE_BYTES}, updated_at=now()" >/dev/null
}

upload_wal() {
  exec 7>"${LOCK_DIR}/upload-${TARGET}-wal.lock"
  flock -n 7 || exit 0
  TIMELINE=$(pg_controldata "${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}" 2>/dev/null | awk -F: '/Latest checkpoint.s TimeLineID/{gsub(/ /,"",$2);print $2}' || true)
  [ -n "${TIMELINE}" ] || TIMELINE=$(psqlq -c "SELECT timeline_id FROM pg_control_checkpoint()" 2>/dev/null || echo 1)
  LATEST_MARKER=$(LC_ALL=C ls -1 "${FOOTBALL_BACKUP_ROOT}/markers"/*.json 2>/dev/null | LC_ALL=C sort | tail -1 || true)
  LATEST_LSN=""; LATEST_AT=""
  if [ -n "${LATEST_MARKER}" ]; then
    LATEST_LSN=$(node -e "const j=require(process.argv[1]); process.stdout.write(j.lsn||'')" "${LATEST_MARKER}")
    LATEST_AT=$(node -e "const j=require(process.argv[1]); process.stdout.write(j.committed_at||'')" "${LATEST_MARKER}")
  fi
  WAL_DIR="${FOOTBALL_BACKUP_ROOT}/wal_published"
  WAL_FILES=$(cd "${WAL_DIR}" 2>/dev/null && LC_ALL=C ls -1 | grep -E '^[0-9A-F]{24}$' | LC_ALL=C sort | tr '\n' ' ' || true)
  WAL_BYTES=$(du -sb "${WAL_DIR}" 2>/dev/null | awk '{print $1}' || echo 0)
  if [ -n "${WAL_FILES}" ]; then
    CHECKSUM=$(cd "${WAL_DIR}" && sha256sum $(echo "${WAL_FILES}" | tr ' ' '\n' | grep -v '^$') | sha256sum | awk '{print $1}')
  else
    CHECKSUM="empty"
  fi
  START_LSN=$(grep -o 'START WAL LOCATION: [^)]*' "${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}/backup_label" 2>/dev/null | awk '{print $4}' || echo "")
  MANIFEST_DIR="${FOOTBALL_BACKUP_ROOT}/manifests/${TARGET}"
  mkdir -p "${MANIFEST_DIR}"
  MANIFEST="${MANIFEST_DIR}/manifest-${TARGET}-$(date -u +%Y%m%dT%H%M%SZ).json"
  cat > "${MANIFEST}" <<JSON
{"target":"${TARGET}","base_id":"${BASE_ID}","timeline":${TIMELINE},"start_lsn":"${START_LSN}","end_lsn":"${LATEST_LSN}","recoverable_at":"${LATEST_AT}","segments":"${WAL_FILES}","wal_sha256":"${CHECKSUM}","bytes":${WAL_BYTES:-0}}
JSON
  WAL_SNAP=$(restic -r "${REPO}" backup "${WAL_DIR}" "${FOOTBALL_BACKUP_ROOT}/markers" --tag "${TARGET}-wal" --host football-a --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d.trim().split("\n").pop());process.stdout.write(j.snapshot_id||"")})')
  MANIFEST_SNAP=$(restic -r "${REPO}" backup "${MANIFEST}" --tag "${TARGET}-manifest" --host football-a --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d.trim().split("\n").pop());process.stdout.write(j.snapshot_id||"")})')
  if [ -n "${WAL_SNAP}" ] && [ -n "${MANIFEST_SNAP}" ] && restic -r "${REPO}" snapshots "${WAL_SNAP}" >/dev/null && restic -r "${REPO}" snapshots "${MANIFEST_SNAP}" >/dev/null; then
    BASE_BYTES=$(cat "${LOCK_DIR}/base-bytes-${TARGET}" 2>/dev/null || echo 0)
    TOTAL_BYTES=$((BASE_BYTES + WAL_BYTES))
    if [ -n "${LATEST_AT}" ]; then
      psqlq -c "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, recoverable_at, wal_end_lsn, bytes, last_error, updated_at)
        VALUES ('${TARGET}', true, '${LATEST_AT}'::timestamptz, '${LATEST_LSN}', ${TOTAL_BYTES}, NULL, now())
        ON CONFLICT (target) DO UPDATE SET recoverable_at=EXCLUDED.recoverable_at, wal_end_lsn=EXCLUDED.wal_end_lsn, bytes=EXCLUDED.bytes, last_error=NULL, updated_at=now()" >/dev/null
    fi
  else
    record_error "snapshot verify failed"
    exit 1
  fi
}

case "${STREAM}" in
  base) upload_base ;;
  wal) upload_wal ;;
  all) upload_base; upload_wal ;;
  *) echo "unknown stream ${STREAM}" >&2; exit 2 ;;
esac
