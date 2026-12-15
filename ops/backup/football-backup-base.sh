#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
# 资源护栏：磁盘 90% 暂停新增大基线，内存 MemAvailable < 384 MiB 延后 5 分钟再检查（持续 30 分钟告警）。
USAGE=$(df --output=pcent "${FOOTBALL_BACKUP_ROOT}" | tail -1 | tr -dc '0-9')
[ "${USAGE}" -ge 90 ] && { echo "backup volume ${USAGE}% >=90%; skip new base" >&2; exit 0; }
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
mkdir -p "${FOOTBALL_BACKUP_ROOT}/base"
mv "${TMP_DIR}" "${OUT_DIR}"
printf '%s\n' "${BASE_ID}" > "${FOOTBALL_BACKUP_ROOT}/latest_base_id"
trap - EXIT
# 保留最近两个验证通过基线；其余由清理脚本按依赖确认后删除。
ls -1dt "${FOOTBALL_BACKUP_ROOT}"/base/* | tail -n +3 | xargs -r rm -rf
