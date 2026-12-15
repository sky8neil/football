#!/usr/bin/env bash
set -euo pipefail
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"

WAL_DIR="${FOOTBALL_BACKUP_ROOT}/wal_receive"
PUB_DIR="${FOOTBALL_BACKUP_ROOT}/wal_published"
MARKER_DIR="${FOOTBALL_BACKUP_ROOT}/markers"
mkdir -p "${WAL_DIR}" "${PUB_DIR}" "${MARKER_DIR}"

usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
if [ "$(usage_pct "${FOOTBALL_BACKUP_ROOT}")" -ge 95 ]; then
  echo "backup volume >=95%; stopping WAL receive and reporting protection interruption" >&2
  exit 75
fi

# 异步接收，不使用同步提交或永久复制槽；排除 .partial 后再发布已关闭连续段。
pg_receivewal -h "${PGHOST}" -p "${PGPORT}" -U "${PGUSER}" -D "${WAL_DIR}" --status-interval=10 &
RECV_PID=$!
cleanup() { kill "${RECV_PID}" 2>/dev/null || true; wait "${RECV_PID}" 2>/dev/null || true; }
trap cleanup EXIT TERM INT

publish_closed_segments() {
  local latest=""
  for f in "${WAL_DIR}"/*; do
    [ -f "$f" ] || continue
    case "$f" in *.partial) continue ;; esac
    local base; base="$(basename "$f")"
    if [ ! -f "${PUB_DIR}/${base}" ]; then
      cp --reflink=auto "$f" "${PUB_DIR}/.${base}.tmp"
      mv "${PUB_DIR}/.${base}.tmp" "${PUB_DIR}/${base}"
    fi
    latest="$base"
  done
  # 连续段检查：发现缺段立即报断链（退出码 76 供上层告警/重做基线）。
  local segs
  segs=$(ls -1 "${PUB_DIR}" | sort)
  local prev=""
  for seg in $segs; do
    if [ -n "$prev" ]; then
      local expected
      expected=$(printf '%s' "$prev" | awk '{print}' )
      # 24 hex 位段名递增 1（PostgreSQL WAL 段名 base36/hex 简化：比较后一个字符）
      local n_prev=$((16#${prev:8:16}))
      local n_cur=$((16#${seg:8:16}))
      if [ "$n_cur" -ne $((n_prev + 1)) ]; then
        echo "WAL gap detected: ${prev} -> ${seg}" >&2
        exit 76
      fi
    fi
    prev="$seg"
  done
}

while kill -0 "${RECV_PID}" 2>/dev/null; do
  # 每 3 分钟提交一条 UTC 恢复标记，记录提交后 LSN 并请求切段。
  LSN=$(psql "${FOOTBALL_DATABASE_URL}" -Atc "SELECT pg_current_wal_lsn()" 2>/dev/null || true)
  if [ -n "${LSN}" ]; then
    NOW_UTC=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
    psql "${FOOTBALL_DATABASE_URL}" -Atc "SELECT pg_switch_wal()" >/dev/null 2>&1 || true
    printf '{"committed_at":"%s","lsn":"%s"}\n' "${NOW_UTC}" "${LSN}" > "${MARKER_DIR}/.${NOW_UTC}.tmp"
    mv "${MARKER_DIR}/.${NOW_UTC}.tmp" "${MARKER_DIR}/${NOW_UTC}.json"
  fi
  sleep 180 &
  wait $! || true
  publish_closed_segments || exit $?
done
