#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:?target cn|overseas required}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
case "${TARGET}" in
  cn) ENABLED="${BACKUP_CN_ENABLED:-false}"; REPO="${BACKUP_CN_RESTIC_REPO:-}" ;;
  overseas) ENABLED="${BACKUP_C_ENABLED:-false}"; REPO="${BACKUP_C_RESTIC_REPO:-}" ;;
  *) echo "unknown target ${TARGET}" >&2; exit 2 ;;
esac
[ "${ENABLED}" = "true" ] || { echo "target ${TARGET} disabled"; exit 0; }
: "${REPO:?restic repo required for enabled target}"
: "${RESTIC_PASSWORD_FILE:?RESTIC_PASSWORD_FILE required}"
restic -r "${REPO}" snapshots >/dev/null 2>&1 || restic -r "${REPO}" init
restic -r "${REPO}" backup "${FOOTBALL_BACKUP_ROOT}/base" "${FOOTBALL_BACKUP_ROOT}/wal" --tag "${TARGET}" --host football-a
