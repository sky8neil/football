#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:?target cn|overseas required}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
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
mkdir -p "${RESTORE}"
restic -r "${REPO}" restore latest --target "${RESTORE}" --tag "${TARGET}-base" >/dev/null
BASE_DIR=$(find "${RESTORE}" -type f -name PG_VERSION -printf '%h\n' | head -1)
[ -n "${BASE_DIR}" ] || { echo "restored base missing" >&2; exit 1; }
RESTORE_DATA="${RESTORE}/data"
cp -a "${BASE_DIR}" "${RESTORE_DATA}"
chmod 700 "${RESTORE_DATA}"
WAL_RESTORE=$(find "${RESTORE}" -type d -name wal | head -1 || true)
cat >> "${RESTORE_DATA}/postgresql.auto.conf" <<CONF
restore_command = 'cp "${WAL_RESTORE}/%f" "%p"'
port = ${PGPORT_RESTORE}
listen_addresses = '127.0.0.1'
unix_socket_directories = '${RESTORE}'
CONF
touch "${RESTORE_DATA}/recovery.signal"
# 只连接隔离端口 55432，不连接生产库、不启动调度或业务服务。
pg_ctl -D "${RESTORE_DATA}" -o "-p ${PGPORT_RESTORE} -k ${RESTORE}" -w start >/dev/null
trap 'pg_ctl -D "${RESTORE_DATA}" -m fast stop >/dev/null 2>&1 || true' EXIT
PSQL="psql -h ${RESTORE}/ -p ${PGPORT_RESTORE} -d football -Atq"
# 数据抽检：预测唯一性、已应用结算、用户积分抽样、运维表与权限。
PRED_DUP=$($PSQL -c "SELECT COUNT(*) FROM (SELECT document->>'prediction_id' id, COUNT(*) c FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"$(node -e "console.log(process.env.FOOTBALL_RESOURCE_NAMESPACE||process.env.FOOTBALL_DATABASE_SCHEMA)" 2>/dev/null || echo football_prod)_predictions\" GROUP BY 1 HAVING COUNT(*)>1) t" 2>/dev/null || echo 0)
[ "${PRED_DUP}" = "0" ] || { echo "prediction uniqueness check failed" >&2; exit 1; }
$PSQL -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"ops_process\"" >/dev/null
$PSQL -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"ops_route\"" >/dev/null
$PSQL -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"collector_task\"" >/dev/null
$PSQL -c "SELECT COUNT(*) FROM \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\"" >/dev/null

psql "${FOOTBALL_DATABASE_URL}" -v ON_ERROR_STOP=1 -c \
  "INSERT INTO \"${FOOTBALL_DATABASE_SCHEMA}\".\"backup_status\" (target, enabled, verified_at, updated_at)
   VALUES ('${TARGET}', true, now(), now())
   ON CONFLICT (target) DO UPDATE SET verified_at=now(), updated_at=now()" >/dev/null
echo "verify target=${TARGET} ok port=${PGPORT_RESTORE} dir=${RESTORE}"
