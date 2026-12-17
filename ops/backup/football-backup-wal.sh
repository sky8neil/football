#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${PGHOST:=127.0.0.1}"
: "${PGPORT:=5432}"
: "${PGDATABASE:=football}"
: "${PGUSER:=football_backup}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
: "${BACKUP_CN_ENABLED:=false}"
: "${BACKUP_C_ENABLED:=false}"
WAL_DIR="${FOOTBALL_BACKUP_ROOT}/wal_receive"
PUB_DIR="${FOOTBALL_BACKUP_ROOT}/wal_published"
MARKER_DIR="${FOOTBALL_BACKUP_ROOT}/markers"
CONFIG_DIR="${FOOTBALL_BACKUP_ROOT}/config"
STATUS_SCRIPT="$(cd "$(dirname "$0")" && pwd)/football-backup-status.mjs"
SEG_SCRIPT="$(cd "$(dirname "$0")" && pwd)/wal-segment.mjs"
SCHEMA="${FOOTBALL_DATABASE_SCHEMA}"
GAP_FILE="${FOOTBALL_BACKUP_ROOT}/.locks/wal-gap"
LOCK_DIR="${FOOTBALL_BACKUP_ROOT}/.locks"
mkdir -p "${WAL_DIR}" "${PUB_DIR}" "${MARKER_DIR}" "${CONFIG_DIR}" "${LOCK_DIR}"
exec 5>"${LOCK_DIR}/wal-receive.lock"
if ! flock -n 5; then
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "wal skipped: receive lock busy" >> "${LOCK_DIR}/skips.log"
  echo "wal skipped: receive lock busy" >&2
  exit 1
fi
exec 8>"${LOCK_DIR}/wal-publish.lock"

psqlq() { psql "${FOOTBALL_DATABASE_URL}" -X -v ON_ERROR_STOP=1 -Atq "$@"; }
status_write() {
  local payload="$1"
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null
}
# 每个阶段独立记录；成功只清自身阶段，避免互相覆盖。
write_local_error() {
  local msg="$1"
  local stage="${2:-wal}"
  local payload
  payload=$(node -e 'const msg=process.argv[1]; const stage=process.argv[2]; process.stdout.write(JSON.stringify({local:{error_stage:stage,last_error:{message:msg}}}))' "${msg}" "${stage}")
  status_write "${payload}" 2>/dev/null || printf '%s status write failed: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${msg}" >> "${LOCK_DIR}/skips.log"
}
write_local_ok() {
  local stage="$1"
  local payload
  payload=$(node -e 'const stage=process.argv[1]; process.stdout.write(JSON.stringify({local:{error_stage:stage,last_error:null}}))' "${stage}") || return 1
  status_write "${payload}" 2>/dev/null
}
# 本地链的恢复点由自己的已发布标记推进，与远端目标是否上传无关。
write_local_publish_ok() {
  local at="$1"
  local payload
  payload=$(node -e 'const at=process.argv[1]; process.stdout.write(JSON.stringify({local:{recoverable_at:at,error_stage:"wal",last_error:null}}))' "${at}") || return 1
  status_write "${payload}" 2>/dev/null
}
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
next_seg() { node "${SEG_SCRIPT}" next "$1" "${WAL_SEG_SIZE}"; }
pause() { sleep 180 & wait $! || true; }
remote_enabled() { [ "${BACKUP_CN_ENABLED}" = "true" ] || [ "${BACKUP_C_ENABLED}" = "true" ]; }

# 读取实际 wal_segment_size（字节），不写死 16MiB。
wal_segment_size_bytes() {
  local size
  if ! size=$(psqlq -f - <<'SQL'
SELECT CASE unit
         WHEN '8kB' THEN setting::bigint * 8192
         WHEN 'kB' THEN setting::bigint * 1024
         WHEN 'MB' THEN setting::bigint * 1048576
         WHEN 'GB' THEN setting::bigint * 1073741824
         WHEN 'B' THEN setting::bigint
         ELSE 0
       END
FROM pg_settings
WHERE name = 'wal_segment_size';
SQL
  ); then
    return 1
  fi
  [[ "${size}" =~ ^[0-9]+$ ]] || return 1
  [ "${size}" -ge 65536 ] || return 1
  printf '%s' "${size}"
}
if ! WAL_SEG_SIZE="$(wal_segment_size_bytes)"; then
  write_local_error "wal_segment_size query failed" wal
  echo "wal_segment_size query failed" >&2
  exit 1
fi

current_base_id() {
  local id
  id="$(cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true)"
  [ -n "${id}" ] || return 1
  printf '%s' "${id}"
}
# base.sh 在 pg_verifybackup 通过并原子发布后写 verified_backup=1。
base_verified_locally() {
  local id="$1" conf
  [ -n "${id}" ] || return 1
  [ -d "${FOOTBALL_BACKUP_ROOT}/base/${id}" ] || return 1
  conf="${CONFIG_DIR}/base-${id}.txt"
  [ -f "${conf}" ] || return 1
  grep -qx 'verified_backup=1' "${conf}"
}
start_segment_from_label() {
  local label="$1" seg
  [ -f "${label}" ] || return 1
  # mawk 等 POSIX awk 不支持 {24} 区间，改用 grep -E 提取段名。
  seg="$(grep -m1 'START WAL LOCATION:' "${label}" 2>/dev/null | grep -oE '[0-9A-F]{24}' | head -n 1 || true)"
  [ -n "${seg}" ] || return 1
  printf '%s' "${seg}"
}
read_start_seg() {
  local base_id="$1"
  start_segment_from_label "${FOOTBALL_BACKUP_ROOT}/base/${base_id}/backup_label"
}

copy_closed_segments() {
  local f base
  for f in "${WAL_DIR}"/*; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    case "$base" in
      *.partial|.*) continue ;;
    esac
    if [[ "$base" =~ ^[0-9A-F]{24}$ || "$base" =~ ^[0-9A-F]{8}\.history$ ]]; then
      if [ ! -f "${PUB_DIR}/${base}" ]; then
        cp --reflink=auto -- "$f" "${PUB_DIR}/.${base}.tmp" || return 1
        mv "${PUB_DIR}/.${base}.tmp" "${PUB_DIR}/${base}" || return 1
      fi
    fi
  done
}

# 0 连续；2 WAL 缺口；3 时间线历史缺失或分叉不符；4 标记早于基线。
# 起始段可能只在基线 pg_wal，其后段在 wal_published。
check_published_continuity() {
  local start="$1" target="$2" base_id="$3"
  CONTINUITY_ERR=""
  if [[ "${target}" < "${start}" ]]; then
    CONTINUITY_ERR="recovery marker before published baseline: ${target} < ${start}"
    return 4
  fi
  local base_wal=""
  if [ -n "${base_id}" ]; then
    base_wal="${FOOTBALL_BACKUP_ROOT}/base/${base_id}/pg_wal"
  fi
  local -a segs=()
  local seg prev="" expected seg_tl prev_tl hist hist_path switched fork_pair parent_last
  while IFS= read -r seg; do
    [ -n "${seg}" ] || continue
    if [[ "${seg}" < "${start}" || "${seg}" > "${target}" ]]; then
      continue
    fi
    segs+=("${seg}")
  done < <(
    {
      LC_ALL=C ls -1 "${PUB_DIR}" 2>/dev/null || true
      if [ -n "${base_wal}" ]; then LC_ALL=C ls -1 "${base_wal}" 2>/dev/null || true; fi
    } | grep -E '^[0-9A-F]{24}$' | LC_ALL=C sort -u || true
  )
  if [ "${#segs[@]}" -eq 0 ] || [ "${segs[0]}" != "${start}" ] || [ "${segs[${#segs[@]}-1]}" != "${target}" ]; then
    CONTINUITY_ERR="WAL gap detected: ${start} -> ${target}"
    return 2
  fi
  for seg in "${segs[@]}"; do
    if [ -n "${prev}" ]; then
      if ! expected="$(next_seg "${prev}")"; then
        CONTINUITY_ERR="WAL segment name lookup failed for ${prev}"
        return 2
      fi
      if [ "${seg}" != "${expected}" ]; then
        seg_tl=$((16#${seg:0:8}))
        prev_tl=$((16#${prev:0:8}))
        hist="$(printf '%08X.history' "${seg_tl}")"
        hist_path=""
        if [ -f "${PUB_DIR}/${hist}" ]; then
          hist_path="${PUB_DIR}/${hist}"
        elif [ -n "${base_wal}" ] && [ -f "${base_wal}/${hist}" ]; then
          hist_path="${base_wal}/${hist}"
        fi
        if [ "${seg_tl}" -gt "${prev_tl}" ]; then
          if [ -z "${hist_path}" ]; then
            CONTINUITY_ERR="timeline history missing: ${hist}"
            return 3
          fi
          if ! fork_pair="$(node "${SEG_SCRIPT}" fork-pair "${hist_path}" "${seg_tl}" "${prev_tl}" "${WAL_SEG_SIZE}" 2>/dev/null)"; then
            CONTINUITY_ERR="timeline history invalid: ${hist} (${prev_tl} -> ${seg_tl})"
            return 3
          fi
          parent_last="${fork_pair%% *}"
          switched="${fork_pair#* }"
          if [ "${prev}" != "${parent_last}" ] || [ "${switched}" != "${seg}" ]; then
            CONTINUITY_ERR="timeline switch mismatch: ${hist} expects ${parent_last} -> ${switched}, got ${prev} -> ${seg}"
            return 2
          fi
        else
          CONTINUITY_ERR="WAL gap detected: ${prev} -> ${seg}"
          return 2
        fi
      fi
    fi
    prev="${seg}"
  done
  return 0
}

mark_gap() {
  local base_id="$1"
  if [ ! -f "${GAP_FILE}" ]; then
    printf '%s\n' "${base_id}" > "${GAP_FILE}"
  fi
}

clear_gap() {
  if ! write_local_ok wal_gap; then
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "wal_gap clear failed" >> "${LOCK_DIR}/skips.log"
    return 1
  fi
  rm -f "${GAP_FILE}"
}

# 断链后的新链只有在该基线的清单已被目标演练通过后才解除；双远端关闭时
# 以本机 pg_verifybackup 结果 + 连续段解除本地断链，不伪造远端达标。
gap_can_clear() {
  local base_id="$1" ok
  if remote_enabled; then
    if ! ok=$(psqlq -v schema="${SCHEMA}" -v base_id="${base_id}" -f - <<'SQL'
SELECT CASE WHEN COUNT(*) >= 1 THEN 1 ELSE 0 END
FROM :"schema"."backup_status"
WHERE enabled = true
  AND target IN ('cn', 'overseas')
  AND base_id = :'base_id'
  AND manifest_snapshot_id IS NOT NULL
  AND verified_manifest_snapshot_id IS NOT NULL
  AND verified_manifest_snapshot_id = manifest_snapshot_id;
SQL
    ); then
      write_local_error "wal_gap clearance query failed" wal_gap
      return 1
    fi
    [ "${ok}" = "1" ]
  else
    base_verified_locally "${base_id}"
  fi
}

write_marker_file() {
  local dest="$1" tmp
  tmp="${MARKER_DIR}/.${MARKER_ID}.tmp"
  node -e 'const fs=require("fs"); const [out,id,at,lsn]=process.argv.slice(1); fs.writeFileSync(out, JSON.stringify({marker_id:Number(id),committed_at:at,lsn,recovery_target_type:"lsn",recovery_target_value:lsn,recovery_target_inclusive:true})+"\n");' \
    "${tmp}" "${MARKER_ID}" "${COMMITTED_AT}" "${SAMPLED_LSN}"
  mv "${tmp}" "${dest}"
}

# 持有 wal-publish.lock 期间复制已关闭段并发布标记文件；任何失败都回滚标记。
publish_under_lock() {
  local base_id="$1"
  PUBLISH_RC=0
  CONTINUITY_ERR=""
  if ! flock -w 120 8; then
    PUBLISH_RC=1
    CONTINUITY_ERR="wal-publish lock timeout"
    return 0
  fi
  if ! copy_closed_segments; then
    PUBLISH_RC=1
    CONTINUITY_ERR="closed segment copy failed"
  fi
  if [ "${PUBLISH_RC}" -eq 0 ]; then
    local crc=0
    check_published_continuity "${START_SEG}" "${TARGET_SEG}" "${base_id}" || crc=$?
    if [ "${crc}" -ne 0 ]; then
      PUBLISH_RC="${crc}"
    fi
  fi
  if [ "${PUBLISH_RC}" -eq 0 ]; then
    local dest="${MARKER_DIR}/${COMMITTED_AT}.json" updated=""
    if ! write_marker_file "${dest}"; then
      PUBLISH_RC=1
      CONTINUITY_ERR="marker file publish failed"
      rm -f "${MARKER_DIR}/.${MARKER_ID}.tmp"
    elif ! updated=$(psqlq -v schema="${SCHEMA}" -v marker_id="${MARKER_ID}" -f - <<'SQL'
UPDATE :"schema"."backup_wal_marker"
SET published_at = clock_timestamp()
WHERE id = :'marker_id'::bigint
RETURNING id::text;
SQL
    ) || [ "${updated}" != "${MARKER_ID}" ]; then
      # 数据库未确认发布时删除标记文件，绝不把半发布链交给上传。
      rm -f "${dest}"
      PUBLISH_RC=1
      CONTINUITY_ERR="marker published_at update failed"
    fi
  fi
  flock -u 8 || true
  return 0
}

RECV_PID=""
STOP_REQUESTED=0
# shellcheck disable=SC2317
cleanup() {
  STOP_REQUESTED=1
  if [ -n "${RECV_PID}" ]; then
    kill "${RECV_PID}" 2>/dev/null || true
  fi
}
# 未预期失败必须记录 wal 阶段故障并以非零退出，不能静默结束。
WAL_FAILING=0
# shellcheck disable=SC2317
on_error() {
  local line="$1" cmd="$2"
  if [ "${WAL_FAILING}" -eq 1 ]; then return 0; fi
  WAL_FAILING=1
  trap - ERR
  write_local_error "wal receiver fatal at line ${line}: ${cmd}" wal
  echo "wal receiver fatal at line ${line}: ${cmd}" >&2
  exit 1
}
trap cleanup EXIT TERM INT
trap 'on_error "$LINENO" "$BASH_COMMAND"' ERR
pg_receivewal -h "${PGHOST}" -p "${PGPORT}" -U "${PGUSER}" -D "${WAL_DIR}" --status-interval=10 &
RECV_PID=$!

receiver_failed() {
  local rc="$1"
  write_local_error "WAL receiver exited unexpectedly rc=${rc}" wal
  echo "WAL receiver exited unexpectedly rc=${rc}" >&2
  exit 1
}

while kill -0 "${RECV_PID}" 2>/dev/null; do
  if [ "$(usage_pct "${FOOTBALL_BACKUP_ROOT}")" -ge 95 ]; then
    write_local_error "backup volume >=95%; WAL receive stopped" wal
    echo "backup volume >=95%" >&2
    exit 75
  fi
  ACTIVE_BASE="$(current_base_id || true)"
  CANDIDATE_BASE_ID=""
  if [ -f "${GAP_FILE}" ]; then
    GAP_BASE="$(head -n 1 "${GAP_FILE}" 2>/dev/null || true)"
    # 断链时先冻结旧链：只归档已关闭段，不生成旧链标记。
    if [ -n "${ACTIVE_BASE}" ] && [ "${ACTIVE_BASE}" != "${GAP_BASE}" ] && base_verified_locally "${ACTIVE_BASE}"; then
      CANDIDATE_BASE_ID="${ACTIVE_BASE}"
    fi
    if [ -z "${CANDIDATE_BASE_ID}" ]; then
      if flock -w 60 8; then
        copy_closed_segments || true
        flock -u 8 || true
      fi
      pause
      continue
    fi
  fi
  # 单独事务插入，lsn 先空。提交成功后才采样，不再创建命名恢复点。
  MARKER_ROW=""
  if ! MARKER_ROW=$(psqlq -v schema="${SCHEMA}" -f - <<'SQL'
INSERT INTO :"schema"."backup_wal_marker" (committed_at, lsn)
VALUES (clock_timestamp(), NULL)
RETURNING id::text || '|' || to_char(committed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
SQL
  ); then
    write_local_error "WAL marker insert failed or empty" wal
    pause
    continue
  fi
  MARKER_ID="${MARKER_ROW%%|*}"
  COMMITTED_AT="${MARKER_ROW#*|}"
  if ! [[ "${MARKER_ID}" =~ ^[0-9]+$ ]] || ! [[ "${COMMITTED_AT}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]]; then
    write_local_error "WAL marker id/time invalid" wal
    pause
    continue
  fi
  SAMPLED_LSN=""
  if ! SAMPLED_LSN=$(psqlq -f - <<'SQL'
SELECT pg_current_wal_lsn();
SQL
  ); then
    write_local_error "WAL lsn sample failed" wal
    pause
    continue
  fi
  if ! [[ "${SAMPLED_LSN}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]]; then
    write_local_error "WAL lsn sample invalid" wal
    pause
    continue
  fi
  UPDATED=""
  if ! UPDATED=$(psqlq -v schema="${SCHEMA}" -v marker_id="${MARKER_ID}" -v sampled_lsn="${SAMPLED_LSN}" -f - <<'SQL'
UPDATE :"schema"."backup_wal_marker"
SET lsn = :'sampled_lsn', recovery_target_type = 'lsn', recovery_target_value = :'sampled_lsn'
WHERE id = :'marker_id'::bigint
RETURNING id::text;
SQL
  ); then
    UPDATED=""
  fi
  if [ "${UPDATED}" != "${MARKER_ID}" ]; then
    write_local_error "WAL marker lsn update failed" wal
    pause
    continue
  fi
  if ! psqlq -f - >/dev/null <<'SQL'
SELECT pg_switch_wal();
SQL
  then
    write_local_error "pg_switch_wal failed" wal
    pause
    continue
  fi
  TARGET_SEG=""
  if ! TARGET_SEG=$(psqlq -v sampled_lsn="${SAMPLED_LSN}" -f - <<'SQL'
SELECT pg_walfile_name(:'sampled_lsn'::pg_lsn);
SQL
  ); then
    write_local_error "WAL segment name lookup failed" wal
    pause
    continue
  fi
  if ! [[ "${TARGET_SEG}" =~ ^[0-9A-F]{24}$ ]]; then
    write_local_error "WAL segment name invalid" wal
    pause
    continue
  fi
  CLOSED=0
  for _ in $(seq 1 10); do
    if [ -f "${WAL_DIR}/${TARGET_SEG}" ] && [ ! -f "${WAL_DIR}/${TARGET_SEG}.partial" ]; then
      CLOSED=1
      break
    fi
    sleep 1
  done
  if [ "${CLOSED}" != "1" ]; then
    write_local_error "WAL segment not closed before timeout: ${TARGET_SEG}" wal
    echo "WAL segment not closed before timeout: ${TARGET_SEG}" >&2
    pause
    continue
  fi
  PUBLISH_BASE="${CANDIDATE_BASE_ID:-${ACTIVE_BASE}}"
  START_SEG="$(read_start_seg "${PUBLISH_BASE}" || true)"
  if ! [[ "${START_SEG}" =~ ^[0-9A-F]{24}$ ]]; then
    write_local_error "published baseline start segment missing" wal
    pause
    continue
  fi
  publish_under_lock "${PUBLISH_BASE}"
  case "${PUBLISH_RC}" in
    0)
      if [ -f "${GAP_FILE}" ] && [ -n "${CANDIDATE_BASE_ID}" ]; then
        if gap_can_clear "${CANDIDATE_BASE_ID}"; then
          clear_gap
          echo "wal gap cleared with verified baseline ${CANDIDATE_BASE_ID}" >&2
        fi
      fi
      if [ -f "${GAP_FILE}" ]; then
        # 断链未解除前不推进本地恢复点，避免把不连续链标成可恢复。
        write_local_ok wal || true
      else
        write_local_publish_ok "${COMMITTED_AT}" || true
      fi
      ;;
    2)
      write_local_error "${CONTINUITY_ERR:-WAL gap detected}" wal_gap
      mark_gap "${PUBLISH_BASE}"
      echo "${CONTINUITY_ERR:-WAL gap detected}" >&2
      ;;
    *)
      write_local_error "${CONTINUITY_ERR:-WAL marker publish failed}" wal
      echo "${CONTINUITY_ERR:-WAL marker publish failed}" >&2
      ;;
  esac
  pause
done

STOP_REQUESTED_AT_EXIT=0
[ "${STOP_REQUESTED}" -eq 1 ] && STOP_REQUESTED_AT_EXIT=1
RC=0
wait "${RECV_PID}" 2>/dev/null || RC=$?
if [ "${STOP_REQUESTED_AT_EXIT}" -eq 1 ]; then
  echo "WAL receiver stopped" >&2
  exit 0
fi
receiver_failed "${RC}"
