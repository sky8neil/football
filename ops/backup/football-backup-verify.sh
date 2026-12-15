#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:?target cn|overseas required}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
: "${FOOTBALL_RESOURCE_NAMESPACE:?FOOTBALL_RESOURCE_NAMESPACE required}"
: "${FOOTBALL_RESTORE_DIR:?isolated restore dir required}"
: "${PGPORT_RESTORE:=55432}"
case "${TARGET}" in
  cn) ENABLED="${BACKUP_CN_ENABLED:-false}"; REPO="${BACKUP_CN_RESTIC_REPO:-}"; PW_FILE="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}" ;;
  overseas) ENABLED="${BACKUP_C_ENABLED:-false}"; REPO="${BACKUP_C_RESTIC_REPO:-}"; PW_FILE="${BACKUP_C_RESTIC_PASSWORD_FILE:-}" ;;
  *) exit 2 ;;
esac
[ "${ENABLED}" = "true" ] || exit 0
: "${REPO:?}" "${PW_FILE:?}"
export RESTIC_PASSWORD_FILE="${PW_FILE}"
RESTORE="${FOOTBALL_RESTORE_DIR}/${TARGET}-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "${RESTORE}/base" "${RESTORE}/wal" "${RESTORE}/manifest"
cleanup_restore() {
  if [ "${KEEP_RESTORE:-false}" != "true" ]; then rm -rf "${RESTORE}"; fi
}
trap cleanup_restore EXIT
restic -r "${REPO}" restore latest --tag "${TARGET}-base" --target "${RESTORE}/base" >/dev/null
restic -r "${REPO}" restore latest --tag "${TARGET}-wal" --target "${RESTORE}/wal" >/dev/null
restic -r "${REPO}" restore latest --tag "${TARGET}-manifest" --target "${RESTORE}/manifest" >/dev/null
BASE_DIR=$(find "${RESTORE}/base" -type f -name PG_VERSION -printf '%h\n' | head -1)
WAL_RESTORE=$(find "${RESTORE}/wal" -type d -name wal_published | head -1)
MARKER_RESTORE=$(find "${RESTORE}/wal" -type d -name markers | head -1)
MANIFEST=$(find "${RESTORE}/manifest" -type f -name 'manifest-*.json' | sort | tail -1)
[ -n "${BASE_DIR}" ] && [ -n "${WAL_RESTORE}" ] && [ -n "${MARKER_RESTORE}" ] && [ -n "${MANIFEST}" ] || { echo "restore components missing" >&2; exit 1; }
RECOVERY_TARGET=$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.recoverable_at||"")' "${MANIFEST}")
LAST_MARKER=$(ls -1 "${MARKER_RESTORE}"/*.json | sort | tail -1)
MARKER_TIME=$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.committed_at||"")' "${LAST_MARKER}")
[ "${RECOVERY_TARGET}" = "${MARKER_TIME}" ] || { echo "manifest recovery point mismatch" >&2; exit 1; }
RESTORE_DATA="${RESTORE}/data"
cp -a "${BASE_DIR}" "${RESTORE_DATA}"
chmod 700 "${RESTORE_DATA}"
cat >> "${RESTORE_DATA}/postgresql.auto.conf" <<CONF
restore_command = 'cp "${WAL_RESTORE}/%f" "%p"'
recovery_target_time = '${RECOVERY_TARGET}'
recovery_target_action = 'promote'
port = ${PGPORT_RESTORE}
listen_addresses = '127.0.0.1'
unix_socket_directories = '${RESTORE}'
CONF
touch "${RESTORE_DATA}/recovery.signal"
pg_ctl -D "${RESTORE_DATA}" -o "-p ${PGPORT_RESTORE} -k ${RESTORE}" -w start >/dev/null
trap 'pg_ctl -D "${RESTORE_DATA}" -m fast stop >/dev/null 2>&1 || true; cleanup_restore' EXIT
PSQL=(psql -h "${RESTORE}" -p "${PGPORT_RESTORE}" -d football -v ON_ERROR_STOP=1 -Atq)
PRED_DUP=$("${PSQL[@]}" -c "SELECT COUNT(*) FROM (SELECT document->>'prediction_id' id, COUNT(*) c FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"${FOOTBALL_RESOURCE_NAMESPACE}_predictions\" GROUP BY 1 HAVING COUNT(*)>1) t")
[ "${PRED_DUP}" = "0" ] || { echo "prediction uniqueness check failed" >&2; exit 1; }
SETTLED=$("${PSQL[@]}" -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"${FOOTBALL_RESOURCE_NAMESPACE}_settlement_items\" WHERE document->>'status'='applied'")
USER_POINTS=$("${PSQL[@]}" -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"${FOOTBALL_RESOURCE_NAMESPACE}_users\" WHERE (document->>'career_points')::int >= 0")
"${PSQL[@]}" -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"ops_process\"" >/dev/null
"${PSQL[@]}" -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"ops_route\"" >/dev/null
"${PSQL[@]}" -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"collector_task\"" >/dev/null
LAST_LSN=$("${PSQL[@]}" -c "SELECT lsn FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_wal_marker\" ORDER BY id DESC LIMIT 1")
[ -n "${LAST_LSN}" ] || { echo "last recovery marker missing" >&2; exit 1; }
RPO_S=$(( $(date -u +%s) - $(date -u -d "${RECOVERY_TARGET}" +%s) ))
[ "${RPO_S}" -le 900 ] || echo "WARN RPO ${RPO_S}s > 900s" >&2
psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -c \
  "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, verified_at, last_error, updated_at)
   VALUES ('${TARGET}', true, now(), NULL, now())
   ON CONFLICT (target) DO UPDATE SET verified_at=now(), last_error=NULL, updated_at=now()" >/dev/null
echo "verify target=${TARGET} ok settled=${SETTLED} users=${USER_POINTS} rpo_s=${RPO_S} marker=${MARKER_TIME}"
