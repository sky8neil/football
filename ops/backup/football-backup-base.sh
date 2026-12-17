#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
mkdir -p "${FOOTBALL_BACKUP_ROOT}/.locks" "${FOOTBALL_BACKUP_ROOT}/config"
exec 9>"${FOOTBALL_BACKUP_ROOT}/.locks/backup-base.lock"
STATUS_SCRIPT="$(cd "$(dirname "$0")" && pwd)/football-backup-status.mjs"
record_skip() {
  local msg="$1"
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${msg}" >> "${FOOTBALL_BACKUP_ROOT}/.locks/skips.log"
  echo "${msg}" >&2
  exit 1
}
# 阶段错误统一写 base，成功只清 base，不碰 wal/upload/verify 的错误。
record_alert() {
  local msg="$1"
  local payload
  payload=$(node -e 'const msg=process.argv[1]; process.stdout.write(JSON.stringify({local:{error_stage:"base",last_error:{message:msg}}}))' "${msg}") || return 0
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null 2>&1 || true
}
record_ok() {
  local payload
  payload=$(node -e 'process.stdout.write(JSON.stringify({local:{error_stage:"base",last_error:null}}))') || return 0
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null 2>&1 || true
}
on_error() {
  local line="$1" cmd="$2"
  record_alert "base backup failed at line ${line}: ${cmd}"
  echo "base backup failed at line ${line}: ${cmd}" >&2
  exit 1
}
trap 'on_error "$LINENO" "$BASH_COMMAND"' ERR
flock -n 9 || record_skip "base backup already running"
exec 8>"${FOOTBALL_BACKUP_ROOT}/.locks/backup-chain.lock"
flock -s -n 8 || record_skip "backup chain lock busy"
USAGE=$(df --output=pcent "${FOOTBALL_BACKUP_ROOT}" | tail -1 | tr -dc '0-9')
if [ "${USAGE}" -ge 90 ]; then
  record_alert "volume >=90%; base backup skipped"
  echo "backup volume ${USAGE}% >=90%; skip new base" >&2; exit 0
fi
if [ "${USAGE}" -ge 80 ]; then
  record_alert "volume >=80% warning"
  echo "WARN backup volume ${USAGE}% >=80%" >&2
fi
DELAYED=0
while [ "$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)" -lt 384 ]; do
  DELAYED=$((DELAYED + 1))
  if [ "${DELAYED}" -ge 6 ]; then
    record_alert "MemAvailable <384MiB for >=30min"
    echo "ALERT MemAvailable <384MiB for >=30min" >&2
  fi
  sleep 300
done
BASE_ID="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_DIR="${FOOTBALL_BACKUP_ROOT}/tmp/base-${BASE_ID}"
OUT_DIR="${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}"
mkdir -p "${TMP_DIR}"
trap 'rm -rf "${TMP_DIR}"' EXIT
pg_basebackup -h "${PGHOST}" -p "${PGPORT}" -U "${PGUSER}" -D "${TMP_DIR}" -Fp -X stream -c fast
if ! pg_verifybackup "${TMP_DIR}" >/dev/null; then
  record_alert "pg_verifybackup failed for ${BASE_ID}"
  echo "pg_verifybackup failed for ${BASE_ID}" >&2
  exit 1
fi
# 顶层组件必须齐全，避免把半成品登记成可验证基线。
for required in PG_VERSION backup_label global/pg_control; do
  if [ ! -s "${TMP_DIR}/${required}" ]; then
    record_alert "base component missing: ${required}"
    echo "base component missing: ${required}" >&2
    exit 1
  fi
done
SERVER_VERSION="$(cat "${TMP_DIR}/PG_VERSION" 2>/dev/null || true)"
[ -n "${SERVER_VERSION}" ] || { record_alert "base PG_VERSION unreadable"; exit 1; }
TIMELINE="$(pg_controldata "${TMP_DIR}" 2>/dev/null | awk -F: '/Latest checkpoint.s TimeLineID/{gsub(/ /,"",$2); print $2}' || true)"
WAL_SEG_SIZE="$(pg_controldata "${TMP_DIR}" 2>/dev/null | awk -F: '/Bytes per WAL segment/{gsub(/ /,"",$2); print $2}' || true)"
START_LSN="$(awk '/START WAL LOCATION:/ { print $4; exit }' "${TMP_DIR}/backup_label" 2>/dev/null || true)"
STOP_LSN="$(awk '/STOP WAL LOCATION:/ { print $4; exit }' "${TMP_DIR}/backup_label" 2>/dev/null || true)"
START_SEGMENT="$(grep -m1 'START WAL LOCATION:' "${TMP_DIR}/backup_label" 2>/dev/null | grep -oE '[0-9A-F]{24}' | head -n 1 || true)"
[[ "${TIMELINE}" =~ ^[0-9]+$ ]] || { record_alert "base timeline unavailable"; exit 1; }
[[ "${WAL_SEG_SIZE}" =~ ^[0-9]+$ ]] || { record_alert "base wal_segment_size unavailable"; exit 1; }
[[ "${START_LSN}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]] || { record_alert "base start lsn unavailable"; exit 1; }
[[ "${START_SEGMENT}" =~ ^[0-9A-F]{24}$ ]] || { record_alert "base start segment unavailable"; exit 1; }
mkdir -p "${FOOTBALL_BACKUP_ROOT}/base"
mv "${TMP_DIR}" "${OUT_DIR}"
{
  echo "base_id=${BASE_ID}"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  echo "server_version=${SERVER_VERSION}"
  echo "verified_backup=1"
  echo "timeline=${TIMELINE}"
  echo "wal_segment_size=${WAL_SEG_SIZE}"
  echo "start_lsn=${START_LSN}"
  echo "stop_lsn=${STOP_LSN}"
  echo "start_segment=${START_SEGMENT}"
  echo "tablespace_mapping=default"
  echo "env_keys_redacted=FOOTBALL_ENVIRONMENT,FOOTBALL_DATABASE_SCHEMA,FOOTBALL_RESOURCE_NAMESPACE"
} > "${FOOTBALL_BACKUP_ROOT}/config/.base-${BASE_ID}.txt.tmp"
mv "${FOOTBALL_BACKUP_ROOT}/config/.base-${BASE_ID}.txt.tmp" "${FOOTBALL_BACKUP_ROOT}/config/base-${BASE_ID}.txt"
printf '%s\n' "${BASE_ID}" > "${FOOTBALL_BACKUP_ROOT}/.latest_base_id.tmp"
mv "${FOOTBALL_BACKUP_ROOT}/.latest_base_id.tmp" "${FOOTBALL_BACKUP_ROOT}/latest_base_id"
trap - EXIT
record_ok
# 旧基线与 WAL 清理统一由 05:30 cleanup.sh 在查询 verified_at 与依赖清单后执行。
