#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
mkdir -p "${FOOTBALL_BACKUP_ROOT}/.locks"
exec 8>"${FOOTBALL_BACKUP_ROOT}/.locks/backup-chain.lock"
flock -x -n 8 || { echo "backup chain busy"; exit 0; }
psqlq() { psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -Atq "$@"; }
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
USAGE=$(usage_pct "${FOOTBALL_BACKUP_ROOT}")
[ "${USAGE}" -ge 80 ] && psqlq -c "UPDATE \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" SET last_error=jsonb_build_object('message','volume >=80%'), updated_at=now()" >/dev/null 2>&1 || true
VERIFIED=$(psqlq -c "SELECT string_agg(base_id, ',') FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" WHERE verified_at IS NOT NULL AND base_id IS NOT NULL" || true)
LATEST_BASE=$(cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true)
KEEP_DIRS=""
if [ -n "${VERIFIED}${LATEST_BASE}" ]; then
  KEEP_COUNT=0
  # 保留已验证集合 + latest_base_id + 最新两个目录，其余清理。
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    id="$(basename "$dir")"
    KEEP=0
    if [ -n "${LATEST_BASE}" ] && [ "$id" = "${LATEST_BASE}" ]; then KEEP=1; fi
    if [ -n "${VERIFIED}" ] && [[ ",${VERIFIED}," == *",${id},"* ]]; then KEEP=1; fi
    if [ "$KEEP_COUNT" -lt 2 ]; then KEEP=1; fi
    if [ "$KEEP" = "1" ]; then
      KEEP_COUNT=$((KEEP_COUNT + 1))
      KEEP_DIRS="${KEEP_DIRS}${id} "
    else
      rm -rf "$dir"
      rm -f "${FOOTBALL_BACKUP_ROOT}/config/base-${id}.txt"
    fi
  done < <(LC_ALL=C ls -1dt "${FOOTBALL_BACKUP_ROOT}"/base/* 2>/dev/null || true)
fi
# 清理 wal_receive 已关闭段与 wal_published/markers/manifests 中早于最旧保留基线起点的旧数据。
find "${FOOTBALL_BACKUP_ROOT}/wal_receive" -maxdepth 1 -type f -name '[0-9A-F]*' -mtime +7 ! -name '*.partial' -delete 2>/dev/null || true
OLDEST_KEEP=$(echo ${KEEP_DIRS} | tr ' ' '\n' | grep -v '^$' | LC_ALL=C sort | head -1 || true)
if [ -n "${OLDEST_KEEP}" ]; then
  START_SEG=$(grep -o 'START WAL LOCATION: [^)]*' "${FOOTBALL_BACKUP_ROOT}/base/${OLDEST_KEEP}/backup_label" 2>/dev/null | awk '{print $4}' | grep -oE '[0-9A-F]{24}' | head -1 || true)
  if [ -n "${START_SEG}" ]; then
    for seg in $(LC_ALL=C ls -1 "${FOOTBALL_BACKUP_ROOT}/wal_published" 2>/dev/null | grep -E '^[0-9A-F]{24}$' | LC_ALL=C sort || true); do
      if [[ "$seg" < "$START_SEG" ]]; then rm -f "${FOOTBALL_BACKUP_ROOT}/wal_published/${seg}"; fi
    done
  fi
fi
find "${FOOTBALL_BACKUP_ROOT}/markers" -type f -name '*.json' -mtime +7 -delete 2>/dev/null || true
find "${FOOTBALL_BACKUP_ROOT}/manifests" -type f -name '*.json' -mtime +7 -delete 2>/dev/null || true
for target in cn overseas; do
  if [ "${target}" = cn ]; then enabled="${BACKUP_CN_ENABLED:-false}"; repo="${BACKUP_CN_RESTIC_REPO:-}"; pw="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}"; else enabled="${BACKUP_C_ENABLED:-false}"; repo="${BACKUP_C_RESTIC_REPO:-}"; pw="${BACKUP_C_RESTIC_PASSWORD_FILE:-}"; fi
  [ "${enabled}" = "true" ] && [ -n "${repo}" ] && [ -n "${pw}" ] || continue
  RESTIC_PASSWORD_FILE="${pw}" restic -r "${repo}" forget --group-by host,tags --keep-daily 7 --tag "${target}-base" --tag "${target}-wal" --tag "${target}-manifest" --prune >/dev/null 2>&1 || true
done
