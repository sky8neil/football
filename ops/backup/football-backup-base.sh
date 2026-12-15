#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
mkdir -p "${FOOTBALL_BACKUP_ROOT}/.locks"
exec 9>"${FOOTBALL_BACKUP_ROOT}/.locks/backup-base.lock"
flock -n 9 || { echo "base backup already running"; exit 0; }
USAGE=$(df --output=pcent "${FOOTBALL_BACKUP_ROOT}" | tail -1 | tr -dc '0-9')
if [ "${USAGE}" -ge 90 ]; then
  psql "${FOOTBALL_DATABASE_URL:-}" -v ON_ERROR_STOP=1 -c "UPDATE \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" SET last_error='{\"message\":\"volume >=90%; base backup skipped\"}'::jsonb, updated_at=now()" >/dev/null 2>&1 || true
  echo "backup volume ${USAGE}% >=90%; skip new base" >&2; exit 0
fi
[ "${USAGE}" -ge 80 ] && echo "WARN backup volume ${USAGE}% >=80%" >&2
DELAYED=0
while [ "$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)" -lt 384 ]; do
  DELAYED=$((DELAYED + 1))
  [ "${DELAYED}" -ge 6 ] && echo "ALERT MemAvailable <384MiB for >=30min" >&2
  sleep 300
done
BASE_ID="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_DIR="${FOOTBALL_BACKUP_ROOT}/tmp/base-${BASE_ID}"
OUT_DIR="${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}"
mkdir -p "${TMP_DIR}"
trap 'rm -rf "${TMP_DIR}"' EXIT
pg_basebackup -h "${PGHOST}" -p "${PGPORT}" -U "${PGUSER}" -D "${TMP_DIR}" -Fp -X stream -c fast
pg_verifybackup "${TMP_DIR}"
{
  echo "base_id=${BASE_ID}"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  echo "server_version=$(pg_controldata "${TMP_DIR}" 2>/dev/null | awk -F: '/Database cluster state/{print $2}' | tr -d ' ')"
  echo "tablespace_mapping=default"
  echo "env_keys_redacted=FOOTBALL_ENVIRONMENT,FOOTBALL_DATABASE_SCHEMA,FOOTBALL_RESOURCE_NAMESPACE"
} > "${TMP_DIR}/backup-config.txt"
mkdir -p "${FOOTBALL_BACKUP_ROOT}/base"
mv "${TMP_DIR}" "${OUT_DIR}"
printf '%s\n' "${BASE_ID}" > "${FOOTBALL_BACKUP_ROOT}/latest_base_id"
trap - EXIT
# 旧基线与 WAL 清理统一由 05:30 cleanup.sh 在查询 verified_at 与依赖清单后执行。
