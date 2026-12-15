#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGUSER:=football_backup}"
WAL_DIR="${FOOTBALL_BACKUP_ROOT}/wal"
mkdir -p "${WAL_DIR}"
exec pg_receivewal -h "${PGHOST}" -p "${PGPORT}" -U "${PGUSER}" -D "${WAL_DIR}" --synchronous
