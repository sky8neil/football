#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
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
