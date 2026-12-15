#!/usr/bin/env bash
set -euo pipefail
TARGET="${1:?target cn|overseas required}"
: "${FOOTBALL_RESTORE_DIR:?isolated restore dir required}"
: "${PGPORT_RESTORE:=55432}"
case "${TARGET}" in
  cn) ENABLED="${BACKUP_CN_ENABLED:-false}"; REPO="${BACKUP_CN_RESTIC_REPO:-}" ;;
  overseas) ENABLED="${BACKUP_C_ENABLED:-false}"; REPO="${BACKUP_C_RESTIC_REPO:-}" ;;
  *) exit 2 ;;
esac
[ "${ENABLED}" = "true" ] || exit 0
: "${REPO:?}" "${RESTIC_PASSWORD_FILE:?}"
mkdir -p "${FOOTBALL_RESTORE_DIR}"
restic -r "${REPO}" restore latest --target "${FOOTBALL_RESTORE_DIR}"
# 恢复验证：隔离端口启动临时 PostgreSQL，设置 restore_command + recovery_target_time，
# 只连接到该临时实例，不连接生产库，不启动任何业务服务。
echo "restored target=${TARGET} dir=${FOOTBALL_RESTORE_DIR} port=${PGPORT_RESTORE}; run isolated pg_ctl recovery + checks per README"
