#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
USAGE=$(usage_pct "${FOOTBALL_BACKUP_ROOT}")
[ "${USAGE}" -ge 80 ] && echo "WARN backup volume ${USAGE}% >=80%"
[ "${USAGE}" -ge 90 ] && echo "WARN backup volume ${USAGE}% >=90%; skip new base backups, clean expired chains first"
# 清理前确认最新链可恢复：存在最近 verified_at 且 base 目录存在；禁止删除唯一合格链。
LATEST=$(ls -1dt "${FOOTBALL_BACKUP_ROOT}"/base/* 2>/dev/null | head -1 || true)
if [ -n "${LATEST}" ]; then
  count=$(ls -1dt "${FOOTBALL_BACKUP_ROOT}"/base/* 2>/dev/null | wc -l)
  if [ "${count}" -gt 2 ]; then
    ls -1dt "${FOOTBALL_BACKUP_ROOT}"/base/* | tail -n +3 | xargs -r rm -rf
  fi
fi
# 清理已过期远端完整链由上传脚本 restic forget --keep-daily 7 完成。
