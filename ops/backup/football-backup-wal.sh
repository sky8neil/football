#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
WAL_DIR="${FOOTBALL_BACKUP_ROOT}/wal_receive"
PUB_DIR="${FOOTBALL_BACKUP_ROOT}/wal_published"
MARKER_DIR="${FOOTBALL_BACKUP_ROOT}/markers"
mkdir -p "${WAL_DIR}" "${PUB_DIR}" "${MARKER_DIR}" "${FOOTBALL_BACKUP_ROOT}/.locks"
exec 8>"${FOOTBALL_BACKUP_ROOT}/.locks/wal-publish.lock"
flock -n 8 || exit 0

psqlq() { psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -Atq "$@"; }
record_status_error() {
  local msg="$1"
  psqlq -c "UPDATE \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" SET last_error=jsonb_build_object('message', '${msg}'), updated_at=now()" >/dev/null 2>&1 || true
}
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
next_seg() { node -e 'const v=BigInt("0x"+process.argv[1]); process.stdout.write((v+1n).toString(16).toUpperCase().padStart(24,"0"))' "$1"; }

psqlq -c "CREATE TABLE IF NOT EXISTS \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_wal_marker\" (id bigserial PRIMARY KEY, committed_at timestamptz NOT NULL, lsn text NOT NULL)" >/dev/null

pg_receivewal -h "${PGHOST}" -p "${PGPORT}" -U "${PGUSER}" -D "${WAL_DIR}" --status-interval=10 &
RECV_PID=$!
cleanup() { kill "${RECV_PID}" 2>/dev/null || true; wait "${RECV_PID}" 2>/dev/null || true; }
trap cleanup EXIT TERM INT

publish_closed_segments() {
  for f in "${WAL_DIR}"/*; do
    [ -f "$f" ] || continue
    local base; base="$(basename "$f")"
    case "$base" in *.partial) continue ;; esac
    if ! [[ "$base" =~ ^[0-9A-F]{24}$ ]]; then continue; fi
    if [ ! -f "${PUB_DIR}/${base}" ]; then
      cp --reflink=auto "$f" "${PUB_DIR}/.${base}.tmp"
      mv "${PUB_DIR}/.${base}.tmp" "${PUB_DIR}/${base}"
    fi
  done
  local segs prev=""
  segs=$(ls -1 "${PUB_DIR}" 2>/dev/null | grep -E '^[0-9A-F]{24}$' | sort || true)
  for seg in $segs; do
    if [ -n "$prev" ]; then
      local expected; expected="$(next_seg "$prev")"
      if [ "$seg" != "$expected" ]; then
        record_status_error "WAL gap detected: ${prev} -> ${seg}"
        echo "WAL gap detected: ${prev} -> ${seg}" >&2
        return 1
      fi
    fi
    prev="$seg"
  done
  return 0
}

while kill -0 "${RECV_PID}" 2>/dev/null; do
  if [ "$(usage_pct "${FOOTBALL_BACKUP_ROOT}")" -ge 95 ]; then
    record_status_error "backup volume >=95%; WAL receive stopped"
    echo "backup volume >=95%" >&2
    exit 75
  fi
  LSN=$(psqlq -c "SELECT pg_current_wal_lsn()" 2>/dev/null || true)
  if [ -n "${LSN}" ]; then
    NOW_UTC=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
    psqlq -c "SELECT pg_switch_wal()" >/dev/null 2>&1 || true
    psqlq -c "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_wal_marker\" (committed_at, lsn) VALUES ('${NOW_UTC}'::timestamptz, '${LSN}')" >/dev/null
    printf '{"committed_at":"%s","lsn":"%s"}\n' "${NOW_UTC}" "${LSN}" > "${MARKER_DIR}/.${NOW_UTC}.tmp"
    mv "${MARKER_DIR}/.${NOW_UTC}.tmp" "${MARKER_DIR}/${NOW_UTC}.json"
  fi
  sleep 180 &
  wait $! || true
  publish_closed_segments || exit $?
done
