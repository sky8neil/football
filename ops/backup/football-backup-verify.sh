#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
TARGET="${1:?target cn|overseas required}"
MANIFEST_SNAP_OVERRIDE="${2:-}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
: "${FOOTBALL_RESOURCE_NAMESPACE:?FOOTBALL_RESOURCE_NAMESPACE required}"
: "${FOOTBALL_RESTORE_DIR:?isolated restore dir required}"
: "${PGPORT_RESTORE:=55432}"
: "${PGDATABASE:=football}"
case "${TARGET}" in
  cn) ENABLED="${BACKUP_CN_ENABLED:-false}"; REPO="${BACKUP_CN_RESTIC_REPO:-}"; PW_FILE="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}" ;;
  overseas) ENABLED="${BACKUP_C_ENABLED:-false}"; REPO="${BACKUP_C_RESTIC_REPO:-}"; PW_FILE="${BACKUP_C_RESTIC_PASSWORD_FILE:-}" ;;
  *) echo "unknown target ${TARGET}" >&2; exit 2 ;;
esac
LOCK_DIR="${FOOTBALL_BACKUP_ROOT}/.locks"
REF_DIR="${FOOTBALL_BACKUP_ROOT}/manifests/${TARGET}/verify-refs"
mkdir -p "${LOCK_DIR}"
STATUS_SCRIPT="$(cd "$(dirname "$0")" && pwd)/football-backup-status.mjs"
SEG_SCRIPT="$(cd "$(dirname "$0")" && pwd)/wal-segment.mjs"
SCHEMA="${FOOTBALL_DATABASE_SCHEMA}"
NS="${FOOTBALL_RESOURCE_NAMESPACE}"
USERS_TABLE="${NS}_users"
ITEMS_TABLE="${NS}_settlement_items"
PRED_TABLE="${NS}_predictions"
psqlq() { psql "${FOOTBALL_DATABASE_URL}" -X -v ON_ERROR_STOP=1 -Atq "$@"; }
status_write() {
  local row="$1"
  local payload
  payload=$(node -e 'const t=process.argv[1];const r=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify({[t]:r}))' "${TARGET}" "${row}") || return 1
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null
}
VERIFY_ERROR_STAGE="${BACKUP_VERIFY_ERROR_STAGE:-verify}"
if [ -n "${MANIFEST_SNAP_OVERRIDE}" ] && [ -z "${BACKUP_VERIFY_ERROR_STAGE:-}" ]; then
  VERIFY_ERROR_STAGE="candidate_verify"
fi
record_error() {
  local msg="$1"
  local err
  err=$(node -e 'process.stdout.write(JSON.stringify({message:process.argv[1]}))' "${msg}") || return 1
  status_write "{\"error_stage\":\"${VERIFY_ERROR_STAGE}\",\"last_error\":${err}}"
}
fail() {
  record_error "$1" || true
  echo "$1" >&2
  exit 1
}
if [ "${ENABLED}" != "true" ]; then
  # 禁用目标也要同步 enabled，避免旧行继续参与 RPO/告警判定。
  status_write '{"error_stage":"verify","last_error":null}' >/dev/null 2>&1 || true
  echo "target ${TARGET} disabled" >&2
  exit 0
fi
: "${REPO:?}" "${PW_FILE:?}"
export RESTIC_PASSWORD_FILE="${PW_FILE}"
mkdir -p "${REF_DIR}"
next_seg() { node "${SEG_SCRIPT}" next "$1" "${SEG_SIZE}"; }
wal_checksum() {
  local dir="$1"
  local -a files=()
  local name
  while IFS= read -r name; do
    [ -n "${name}" ] || continue
    files+=("${name}")
  done < <(find "${dir}" -maxdepth 1 -type f -printf '%f\n' 2>/dev/null | grep -E '^([0-9A-F]{24}|[0-9A-F]{8}\.history)$' | LC_ALL=C sort || true)
  if [ "${#files[@]}" -eq 0 ]; then
    printf '%s' "empty"
    return 0
  fi
  (cd "${dir}" && sha256sum "${files[@]}" | sha256sum | awk '{print $1}')
}
manifest_fields() {
  node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const keys=["target","base_id","base_snapshot_id","wal_snapshot_id","timeline","wal_segment_size","start_segment","end_segment","start_lsn","end_lsn","marker_id","recovery_target_type","recovery_target_value","recoverable_at","segments","history_files","wal_sha256"]; const pick=(k)=>{const v=j[k]; if(v===undefined||v===null) return ""; if(Array.isArray(v)) return v.join(" "); return String(v)}; process.stdout.write(keys.map(pick).join("\u001f"));' "${MANIFEST}"
}
read_index_field() {
  local file="$1" field="$2"
  [ -f "${file}" ] || return 0
  node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const v=j[process.argv[2]]; process.stdout.write(v===undefined||v===null?"":String(v));' "${file}" "${field}"
}
collect_chain_names() {
  local pattern="$1" start="$2" target="$3" dir name
  for dir in "${CHAIN_DIRS[@]}"; do
    [ -d "${dir}" ] || continue
    while IFS= read -r name; do
      [ -n "${name}" ] || continue
      [[ "${name}" =~ ${pattern} ]] || continue
      if [ "${pattern}" = '^[0-9A-F]{24}$' ]; then
        if [[ "${name}" < "${start}" || "${name}" > "${target}" ]]; then
          continue
        fi
      fi
      printf '%s\n' "${name}"
    done < <(LC_ALL=C ls -1 "${dir}" 2>/dev/null || true)
  done
}
manifest_segments_equal() {
  local expected="$1" actual="$2"
  [ -n "${expected}" ] || return 1
  [ "${expected}" = "${actual}" ]
}
# 按 history 分叉位置核验每一段的连续性；跨时间线必须匹配 switchpoint 段。
verify_segment_chain() {
  local start="$1" end="$2"
  local seg prev="" expected seg_tl prev_tl hist hist_path switched fork_pair parent_last dir
  local -a segs=()
  while IFS= read -r seg; do
    [ -n "${seg}" ] || continue
    segs+=("${seg}")
  done < <(collect_chain_names '^[0-9A-F]{24}$' "${start}" "${end}" | LC_ALL=C sort -u)
  if [ "${#segs[@]}" -eq 0 ] || [ "${segs[0]}" != "${start}" ] || [ "${segs[${#segs[@]}-1]}" != "${end}" ]; then
    return 1
  fi
  local union_text
  union_text="$(printf '%s\n' "${segs[@]}")"
  local manifest_text
  manifest_text="$(printf '%s\n' "${MANIFEST_SEGMENTS[@]}" | LC_ALL=C sort -u)"
  manifest_segments_equal "${manifest_text}" "${union_text}" || return 1
  for seg in "${segs[@]}"; do
    if [ -n "${prev}" ]; then
      expected="$(next_seg "${prev}")" || return 1
      if [ "${seg}" != "${expected}" ]; then
        seg_tl=$((16#${seg:0:8}))
        prev_tl=$((16#${prev:0:8}))
        [ "${seg_tl}" -gt "${prev_tl}" ] || return 1
        hist="$(printf '%08X.history' "${seg_tl}")"
        hist_path=""
        for dir in "${CHAIN_DIRS[@]}"; do
          if [ -f "${dir}/${hist}" ]; then hist_path="${dir}/${hist}"; break; fi
        done
        [ -n "${hist_path}" ] || return 1
        fork_pair="$(node "${SEG_SCRIPT}" fork-pair "${hist_path}" "${seg_tl}" "${prev_tl}" "${SEG_SIZE}" 2>/dev/null)" || return 1
        parent_last="${fork_pair%% *}"
        switched="${fork_pair#* }"
        [ "${prev}" = "${parent_last}" ] && [ "${switched}" = "${seg}" ] || return 1
      fi
    fi
    prev="${seg}"
  done
  return 0
}

MANIFEST_SNAP=""
INDEX_BASE_SNAP=""
INDEX_WAL_SNAP=""
INDEX_MARKER=""
INDEX_RP_TYPE=""
INDEX_RP_VALUE=""
INDEX_FILE="${FOOTBALL_BACKUP_ROOT}/manifests/${TARGET}/published-index.json"
REF_FILE=""
RESTORE=""
RESTORE_DATA=""
STARTED_INSTANCE=0
cleanup_verify() {
  if [ "${STARTED_INSTANCE}" -eq 1 ] && [ -n "${RESTORE_DATA}" ]; then
    pg_ctl -D "${RESTORE_DATA}" -m fast stop >/dev/null 2>&1 || true
  fi
  if [ -n "${MANIFEST_SNAP}" ]; then
    status_write "{\"expected_verifying_manifest_snapshot_id\":\"${MANIFEST_SNAP}\",\"verifying_manifest_snapshot_id\":null,\"verifying_started_at\":null}" >/dev/null 2>&1 || true
  fi
  if [ -n "${REF_FILE}" ]; then rm -f "${REF_FILE}"; fi
  if [ -n "${RESTORE}" ] && [ "${KEEP_RESTORE:-false}" != "true" ]; then rm -rf "${RESTORE}"; fi
}
trap cleanup_verify EXIT

# 短锁固定清单并登记验证引用，随后释放上传锁让 WAL 继续上传。
if [ "${BACKUP_VERIFY_SKIP_LOCK:-0}" != "1" ]; then
  exec 8>"${LOCK_DIR}/backup-chain.lock"
  flock -s 8 || fail "backup chain lock failed"
  exec 7>"${LOCK_DIR}/upload-${TARGET}-wal.lock"
  flock -s 7 || fail "upload lock failed"
fi
if [ -n "${MANIFEST_SNAP_OVERRIDE}" ]; then
  MANIFEST_SNAP="${MANIFEST_SNAP_OVERRIDE}"
else
  if [ -f "${INDEX_FILE}" ]; then
    index_env=$(node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const emit=(k,v)=>{const s=v===undefined||v===null?"":String(v); if(!/^[A-Za-z0-9_./:-]*$/.test(s)) process.exit(2); process.stdout.write(k+"="+JSON.stringify(s)+"\n")}; emit("MANIFEST_SNAP", j.manifest_snapshot_id); emit("INDEX_BASE_SNAP", j.base_snapshot_id); emit("INDEX_WAL_SNAP", j.wal_snapshot_id); emit("INDEX_MARKER", j.marker_id); emit("INDEX_RP_TYPE", j.recovery_target_type); emit("INDEX_RP_VALUE", j.recovery_target_value);' "${INDEX_FILE}") || fail "published index unreadable"
    eval "${index_env}"
  fi
  if [ -z "${MANIFEST_SNAP}" ]; then
    if ! MANIFEST_SNAP=$(psqlq -v schema="${SCHEMA}" -v target="${TARGET}" -f - <<'SQL'
SELECT COALESCE(manifest_snapshot_id, '') FROM :"schema"."backup_status" WHERE target = :'target';
SQL
    ); then
      fail "backup status manifest query failed"
    fi
  fi
fi
[ -n "${MANIFEST_SNAP}" ] || fail "published manifest snapshot missing"
if ! [[ "${MANIFEST_SNAP}" =~ ^[A-Za-z0-9]+$ ]]; then fail "published manifest snapshot invalid"; fi
VERIFY_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
REF_FILE="${REF_DIR}/${MANIFEST_SNAP}-$$.json"
node -e 'const fs=require("fs"); const [out,manifest,base,wal,at]=process.argv.slice(1); fs.writeFileSync(out, JSON.stringify({manifest_snapshot_id:manifest,base_snapshot_id:base||null,wal_snapshot_id:wal||null,started_at:at})+"\n");' \
  "${REF_FILE}" "${MANIFEST_SNAP}" "${INDEX_BASE_SNAP}" "${INDEX_WAL_SNAP}" "${VERIFY_STARTED_AT}" || fail "verify reference write failed"
status_write "{\"verifying_manifest_snapshot_id\":\"${MANIFEST_SNAP}\",\"verifying_started_at\":\"${VERIFY_STARTED_AT}\"}" >/dev/null 2>&1 || true
if [ "${BACKUP_VERIFY_SKIP_LOCK:-0}" != "1" ]; then
  flock -u 7 || true
  flock -u 8 || true
fi

RESTORE="${FOOTBALL_RESTORE_DIR}/${TARGET}-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -p "${RESTORE}/base" "${RESTORE}/wal" "${RESTORE}/manifest"
VERIFY_START_EPOCH=$(date -u +%s)
restic -r "${REPO}" restore "${MANIFEST_SNAP}" --target "${RESTORE}/manifest" >/dev/null 2>&1 || fail "manifest restore failed"
MANIFEST=$(find "${RESTORE}/manifest" -type f -name 'manifest-*.json' | sort | tail -1)
[ -n "${MANIFEST}" ] || fail "manifest file missing"
fields="$(manifest_fields)" || fail "manifest unreadable"
IFS=$'\x1f' read -r MANIFEST_TARGET BASE_ID_VERIFY BASE_SNAP WAL_SNAP TIMELINE_VERIFY SEG_SIZE_MANIFEST START_SEGMENT END_SEGMENT START_LSN END_LSN MARKER_ID RP_TYPE RP_VALUE RECOVERY_TARGET SEGMENTS HISTORY_FILES MANIFEST_WAL_SHA <<< "${fields}"
[ "${MANIFEST_TARGET}" = "${TARGET}" ] || fail "manifest target mismatch"
[ -n "${BASE_ID_VERIFY}" ] || fail "manifest base_id missing"
if [ -z "${BASE_SNAP}" ] || [ -z "${WAL_SNAP}" ] || [ -z "${RECOVERY_TARGET}" ]; then fail "manifest references missing"; fi
if [ -n "${INDEX_BASE_SNAP}" ] && [ "${INDEX_BASE_SNAP}" != "${BASE_SNAP}" ]; then fail "index base snapshot mismatch"; fi
if [ -n "${INDEX_WAL_SNAP}" ] && [ "${INDEX_WAL_SNAP}" != "${WAL_SNAP}" ]; then fail "index wal snapshot mismatch"; fi
if [ -n "${INDEX_MARKER}" ] && [ "${INDEX_MARKER}" != "${MARKER_ID}" ]; then fail "index marker mismatch"; fi
if [ -n "${INDEX_RP_TYPE}" ] && [ "${INDEX_RP_TYPE}" != "${RP_TYPE}" ]; then fail "index recovery target mismatch"; fi
if [ -n "${INDEX_RP_VALUE}" ] && [ "${INDEX_RP_VALUE}" != "${RP_VALUE}" ]; then fail "index recovery target mismatch"; fi
# 用清单里的真实引用刷新验证引用，避免清理误删正在验证的快照。
node -e 'const fs=require("fs"); const [out,manifest,base,wal,at]=process.argv.slice(1); fs.writeFileSync(out+".tmp", JSON.stringify({manifest_snapshot_id:manifest,base_snapshot_id:base||null,wal_snapshot_id:wal||null,started_at:at})+"\n"); fs.renameSync(out+".tmp", out);' \
  "${REF_FILE}" "${MANIFEST_SNAP}" "${BASE_SNAP}" "${WAL_SNAP}" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" || fail "verify reference update failed"

restic -r "${REPO}" restore "${BASE_SNAP}" --target "${RESTORE}/base" >/dev/null 2>&1 || fail "base snapshot restore failed"
restic -r "${REPO}" restore "${WAL_SNAP}" --target "${RESTORE}/wal" >/dev/null 2>&1 || fail "wal snapshot restore failed"
mapfile -t BASE_CANDIDATES < <(find "${RESTORE}/base" -type f -path "*/base/${BASE_ID_VERIFY}/PG_VERSION" -printf '%h\n' 2>/dev/null || true)
if [ "${#BASE_CANDIDATES[@]}" -ne 1 ]; then
  fail "base_id ${BASE_ID_VERIFY} does not resolve to exactly one PGDATA (found ${#BASE_CANDIDATES[@]})"
fi
BASE_DIR="${BASE_CANDIDATES[0]}"
[ "$(basename "${BASE_DIR}")" = "${BASE_ID_VERIFY}" ] || fail "restored PGDATA base_id mismatch"
WAL_RESTORE=$(find "${RESTORE}/wal" -type d -name wal_published | head -1)
MARKER_RESTORE=$(find "${RESTORE}/wal" -type d -name markers | head -1)
if [ -z "${WAL_RESTORE}" ] || [ -z "${MARKER_RESTORE}" ]; then fail "restore components missing"; fi
[ -s "${BASE_DIR}/PG_VERSION" ] || fail "top-level PG_VERSION missing"
[ -s "${BASE_DIR}/global/pg_control" ] || fail "global/pg_control missing"
[ -s "${BASE_DIR}/backup_label" ] || fail "backup_label missing"
[ -s "${BASE_DIR}/backup_manifest" ] || fail "backup_manifest missing"
if ! pg_verifybackup "${BASE_DIR}" >/dev/null 2>&1; then
  fail "base backup verification failed"
fi
SEG_SIZE=$(pg_controldata "${BASE_DIR}" 2>/dev/null | awk -F: '/Bytes per WAL segment/{gsub(/ /,"",$2); print $2}' || true)
if ! [[ "${SEG_SIZE}" =~ ^[0-9]+$ ]]; then fail "wal_segment_size unavailable"; fi
if [ -n "${SEG_SIZE_MANIFEST}" ]; then
  [ "${SEG_SIZE_MANIFEST}" = "${SEG_SIZE}" ] || fail "wal_segment_size mismatch: manifest=${SEG_SIZE_MANIFEST} actual=${SEG_SIZE}"
fi
if ! [[ "${START_LSN}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]]; then fail "manifest start_lsn invalid"; fi
if ! [[ "${END_LSN}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]]; then fail "manifest end_lsn invalid"; fi
MANIFEST_SEGMENTS=()
if [ -n "${SEGMENTS}" ]; then read -r -a MANIFEST_SEGMENTS <<< "${SEGMENTS}"; fi
[ "${#MANIFEST_SEGMENTS[@]}" -gt 0 ] || fail "manifest segments missing"
for seg in "${MANIFEST_SEGMENTS[@]}"; do
  if ! [[ "${seg}" =~ ^[0-9A-F]{24}$ ]]; then fail "manifest segment invalid: ${seg}"; fi
done
CHAIN_DIRS=("${BASE_DIR}/pg_wal" "${WAL_RESTORE}")
START_TIMELINE="${TIMELINE_VERIFY:-$((16#${MANIFEST_SEGMENTS[0]:0:8}))}"
if ! [[ "${START_TIMELINE}" =~ ^[0-9]+$ ]]; then START_TIMELINE=$((16#${MANIFEST_SEGMENTS[0]:0:8})); fi
START_SEG_COMPUTED=$(node "${SEG_SCRIPT}" name "${START_TIMELINE}" "${START_LSN}" "${SEG_SIZE}") || fail "start segment computation failed"
[ "${START_SEG_COMPUTED}" = "${MANIFEST_SEGMENTS[0]}" ] || fail "start lsn does not match first segment"
if [ -n "${START_SEGMENT}" ] && [ "${START_SEGMENT}" != "${MANIFEST_SEGMENTS[0]}" ]; then fail "manifest start_segment mismatch"; fi
END_TIMELINE=$((16#${MANIFEST_SEGMENTS[${#MANIFEST_SEGMENTS[@]}-1]:0:8}))
END_SEG_COMPUTED=$(node "${SEG_SCRIPT}" name "${END_TIMELINE}" "${END_LSN}" "${SEG_SIZE}") || fail "end segment computation failed"
if [ "${END_SEG_COMPUTED}" != "${MANIFEST_SEGMENTS[${#MANIFEST_SEGMENTS[@]}-1]}" ]; then
  fail "end lsn does not match last segment"
fi
if [ -n "${END_SEGMENT}" ] && [ "${END_SEGMENT}" != "${MANIFEST_SEGMENTS[${#MANIFEST_SEGMENTS[@]}-1]}" ]; then fail "manifest end_segment mismatch"; fi
if ! verify_segment_chain "${MANIFEST_SEGMENTS[0]}" "${MANIFEST_SEGMENTS[${#MANIFEST_SEGMENTS[@]}-1]}"; then
  fail "wal segment chain incomplete or discontinuous"
fi
for hist in ${HISTORY_FILES}; do
  found=""
  for dir in "${CHAIN_DIRS[@]}"; do
    if [ -f "${dir}/${hist}" ]; then found=1; break; fi
  done
  [ -n "${found}" ] || fail "history file missing: ${hist}"
done
# 启动隔离实例前先核验段摘要。
RESTORED_WAL_SHA="$(wal_checksum "${WAL_RESTORE}")"
[ "${MANIFEST_WAL_SHA}" = "${RESTORED_WAL_SHA}" ] || fail "wal checksum mismatch"

RESTORE_DATA="${RESTORE}/data"
cp -a "${BASE_DIR}" "${RESTORE_DATA}"
chmod 700 "${RESTORE_DATA}"
printf 'local all all trust\n' > "${RESTORE_DATA}/pg_hba.conf"
case "${RP_VALUE}" in
  *"'"*|*"\\"*) fail "recovery target value invalid" ;;
esac
{
  echo "restore_command = 'cp \"${WAL_RESTORE}/%f\" \"%p\"'"
  if [ "${RP_TYPE}" = "lsn" ]; then
    [ -n "${RP_VALUE}" ] || fail "recovery target lsn missing"
    echo "recovery_target_lsn = '${RP_VALUE}'"
    echo "recovery_target_inclusive = true"
    echo "recovery_target_action = 'pause'"
    echo "hot_standby = on"
  elif [ "${RP_TYPE}" = "name" ] && [ -n "${RP_VALUE}" ]; then
    echo "recovery_target_name = '${RP_VALUE}'"
    echo "recovery_target_action = 'promote'"
  else
    echo "recovery_target_time = '${RECOVERY_TARGET}'"
    echo "recovery_target_action = 'promote'"
  fi
  echo "port = ${PGPORT_RESTORE}"
  echo "listen_addresses = ''"
  echo "unix_socket_directories = '${RESTORE}'"
} >> "${RESTORE_DATA}/postgresql.auto.conf"
touch "${RESTORE_DATA}/recovery.signal"
pg_ctl -D "${RESTORE_DATA}" -o "-p ${PGPORT_RESTORE} -k ${RESTORE}" -w start >/dev/null || fail "restore start failed"
STARTED_INSTANCE=1
PGUSER_RESTORE="${PGUSER:-football_backup}"
PSQL=(psql -h "${RESTORE}" -p "${PGPORT_RESTORE}" -U "${PGUSER_RESTORE}" -d "${PGDATABASE}" -X -v ON_ERROR_STOP=1 -Atq)
if [ "${RP_TYPE}" = "lsn" ]; then
  PAUSED=0
  for _ in $(seq 1 60); do
    if ! state="$("${PSQL[@]}" -f - <<'SQL'
SELECT CASE WHEN pg_is_wal_replay_paused() THEN 'paused' WHEN NOT pg_is_in_recovery() THEN 'done' ELSE 'recovering' END;
SQL
    )"; then
      fail "recovery state query failed"
    fi
    if [ "${state}" = "paused" ]; then PAUSED=1; break; fi
    if [ "${state}" = "done" ]; then fail "recovery target pause missed"; fi
    sleep 1
  done
  [ "${PAUSED}" = "1" ] || fail "restore did not reach recovery target"
  if ! REPLAY_LSN="$("${PSQL[@]}" -f - <<'SQL'
SELECT COALESCE(pg_last_wal_replay_lsn()::text,'');
SQL
  )"; then
    fail "recovery replay lsn query failed"
  fi
  [ -n "${REPLAY_LSN}" ] || fail "recovery replay lsn missing"
  if ! REACHED="$("${PSQL[@]}" -v replay="${REPLAY_LSN}" -v target="${RP_VALUE}" -f - <<'SQL'
SELECT CASE WHEN :'replay'::pg_lsn >= :'target'::pg_lsn THEN 1 ELSE 0 END;
SQL
  )"; then
    fail "recovery target query failed"
  fi
  [ "${REACHED}" = "1" ] || fail "recovery target mismatch"
  pg_ctl -D "${RESTORE_DATA}" promote -w >/dev/null || fail "promote failed"
fi
READY=0
for _ in $(seq 1 60); do
  if ! recovery_state="$("${PSQL[@]}" -f - <<'SQL'
SELECT CASE WHEN pg_is_in_recovery() THEN 1 ELSE 0 END;
SQL
  )"; then
    fail "recovery state query failed"
  fi
  if [ "${recovery_state}" = "0" ]; then READY=1; break; fi
  sleep 1
done
[ "${READY}" = "1" ] || fail "restore instance did not finish recovery"
[ -n "${MARKER_ID}" ] || fail "recovery marker id missing"
if ! [[ "${MARKER_ID}" =~ ^[0-9]+$ ]]; then fail "recovery marker id invalid"; fi
if ! MARKER_ROW="$("${PSQL[@]}" -v schema="${SCHEMA}" -v marker_id="${MARKER_ID}" -f - <<'SQL'
SELECT COALESCE((
  SELECT json_build_object(
    'id', m.id::text,
    'recovery_target_type', COALESCE(m.recovery_target_type, ''),
    'recovery_target_value', COALESCE(m.recovery_target_value, ''),
    'lsn', COALESCE(m.lsn, '')
  )::text
  FROM :"schema"."backup_wal_marker" m WHERE m.id = :'marker_id'::bigint
), '')::text;
SQL
)"; then
  fail "target marker query failed"
fi
[ -n "${MARKER_ROW}" ] || fail "target marker missing after recovery"
IFS=$'\x1f' read -r ROW_ID ROW_TYPE ROW_VALUE ROW_LSN <<< "$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let j; try{j=JSON.parse(d||"")}catch{process.exit(2)} const pick=(k)=>j[k]===undefined||j[k]===null?"":String(j[k]); process.stdout.write([pick("id"),pick("recovery_target_type"),pick("recovery_target_value"),pick("lsn")].join("\u001f"));});' <<< "${MARKER_ROW}")" || fail "target marker unreadable"
[ "${ROW_ID}" = "${MARKER_ID}" ] || fail "target marker missing after recovery"
if [ -z "${RP_TYPE}" ] || [ -z "${RP_VALUE}" ]; then fail "manifest recovery target missing"; fi
if [ -n "${ROW_TYPE}${ROW_VALUE}" ]; then
  if [ "${ROW_TYPE}" != "${RP_TYPE}" ] || [ "${ROW_VALUE}" != "${RP_VALUE}" ]; then fail "recovery target mismatch"; fi
elif [ "${RP_TYPE}" = "lsn" ] && [ -n "${ROW_LSN}" ]; then
  # lsn 列非空不能单独算通过。
  fail "recovery target mismatch"
fi
# pg_walfile_name() 在恢复中不可调用；promote 会把时间线推进 +1，因此核验 promote 后为 END_TIMELINE + 1（不依赖 pg_monitor 权限）。
EXPECTED_TIMELINE_HEX="$(printf '%08X' "${END_TIMELINE}")"
EXPECTED_PROMOTED_HEX="$(printf '%08X' $(( END_TIMELINE + 1 )))"
if ! ACTUAL_TIMELINE_HEX="$("${PSQL[@]}" -f - <<'SQL'
SELECT upper(substring(pg_walfile_name(pg_last_wal_replay_lsn()) from 1 for 8));
SQL
)"; then
  fail "timeline query failed"
fi
if ! [[ "${ACTUAL_TIMELINE_HEX}" =~ ^[0-9A-F]{8}$ ]]; then fail "timeline query invalid"; fi
if [ "${ACTUAL_TIMELINE_HEX}" != "${EXPECTED_PROMOTED_HEX}" ]; then
  fail "timeline mismatch after promote: expected ${EXPECTED_PROMOTED_HEX} (pre-promote ${EXPECTED_TIMELINE_HEX}), got ${ACTUAL_TIMELINE_HEX}"
fi
if ! TARGET_EPOCH=$(date -u -d "${RECOVERY_TARGET}" +%s); then
  fail "invalid recovery target time"
fi
[ -n "${TARGET_EPOCH}" ] || fail "invalid recovery target time"
RPO_S=$(( VERIFY_START_EPOCH - TARGET_EPOCH ))
[ "${RPO_S}" -ge 0 ] || fail "RPO negative: ${RPO_S}s"
[ "${RPO_S}" -le 900 ] || fail "RPO ${RPO_S}s > 900s"
if ! PRED_DUP="$("${PSQL[@]}" -v schema="${SCHEMA}" -v pred_table="${PRED_TABLE}" -f - <<'SQL'
SELECT COUNT(*) FROM (
  SELECT document->>'prediction_id' AS id
  FROM :"schema".:"pred_table"
  WHERE document->>'prediction_id' IS NOT NULL
  GROUP BY 1 HAVING COUNT(*) > 1
) t;
SQL
)"; then
  fail "prediction uniqueness query failed"
fi
[[ "${PRED_DUP}" =~ ^[0-9]+$ ]] || fail "prediction uniqueness query invalid"
[ "${PRED_DUP}" = "0" ] || fail "prediction uniqueness check failed"
if ! SETTLED="$("${PSQL[@]}" -v schema="${SCHEMA}" -v items_table="${ITEMS_TABLE}" -f - <<'SQL'
SELECT COUNT(*) FROM :"schema".:"items_table" WHERE document->>'status' = 'applied';
SQL
)"; then
  fail "settlement applied query failed"
fi
[[ "${SETTLED}" =~ ^[0-9]+$ ]] || fail "settlement applied query invalid"
if ! LEDGER_OK="$("${PSQL[@]}" -v schema="${SCHEMA}" -v items_table="${ITEMS_TABLE}" -f - <<'SQL'
SELECT CASE WHEN COUNT(*) = 0 THEN 1 ELSE 0 END
FROM :"schema".:"items_table"
WHERE document->>'status' = 'applied'
  AND (COALESCE((document->>'score_delta')::int, 0) <> COALESCE((document->>'new_score')::int, 0) - COALESCE((document->>'old_score')::int, 0)
       OR COALESCE((document->>'valid_prediction_delta')::int, -1) NOT IN (0,1));
SQL
)"; then
  fail "settlement ledger query failed"
fi
[ "${LEDGER_OK}" = "1" ] || fail "settlement ledger inconsistent"
# 按结算明细与冲正明细（LEFT JOIN 合并 settlement_items 与 prediction_adjustment）重算 career_points，与用户缓存逐人比对。
if ! POINTS_OK="$("${PSQL[@]}" -v schema="${SCHEMA}" -v users_table="${USERS_TABLE}" -v items_table="${ITEMS_TABLE}" -v pred_table="${PRED_TABLE}" -f - <<'SQL'
WITH applied AS (
  SELECT document->>'user_id' AS uid,
         SUM(COALESCE((document->>'score_delta')::bigint, 0)) AS points
  FROM :"schema".:"items_table"
  WHERE document->>'status' = 'applied' AND document->>'user_id' IS NOT NULL
  GROUP BY 1
),
adj AS (
  SELECT p.document->>'user_id' AS uid,
         SUM(COALESCE(pa.points_delta::bigint, 0)) AS points
  FROM :"schema"."prediction_adjustment" pa
  JOIN :"schema".:"pred_table" p ON p.document->>'prediction_id' = pa.prediction_id::text
  WHERE p.document->>'user_id' IS NOT NULL
  GROUP BY 1
)
SELECT CASE WHEN COUNT(*) = 0 THEN 1 ELSE 0 END
FROM :"schema".:"users_table" u
LEFT JOIN applied a ON a.uid = u.document->>'user_id'
LEFT JOIN adj j ON j.uid = u.document->>'user_id'
WHERE (a.uid IS NOT NULL OR j.uid IS NOT NULL)
  AND COALESCE((u.document->>'career_points')::bigint, 0) <> COALESCE(a.points, 0) + COALESCE(j.points, 0);
SQL
)"; then
  fail "user points recompute query failed"
fi
[ "${POINTS_OK}" = "1" ] || fail "user points do not match settlement ledger"
if ! USERS="$("${PSQL[@]}" -v schema="${SCHEMA}" -v users_table="${USERS_TABLE}" -f - <<'SQL'
SELECT COUNT(*) FROM :"schema".:"users_table";
SQL
)"; then
  fail "users query failed"
fi
[[ "${USERS}" =~ ^[0-9]+$ ]] || fail "users query invalid"
if ! PERM_OK="$("${PSQL[@]}" -v schema="${SCHEMA}" -v users_table="${USERS_TABLE}" -v items_table="${ITEMS_TABLE}" -v pred_table="${PRED_TABLE}" -f - <<'SQL'
SELECT CASE WHEN
  has_schema_privilege(current_user, :'schema', 'USAGE')
  AND has_table_privilege(current_user, format('%I.%I', :'schema', :'users_table'), 'SELECT')
  AND has_table_privilege(current_user, format('%I.%I', :'schema', :'items_table'), 'SELECT')
  AND has_table_privilege(current_user, format('%I.%I', :'schema', :'pred_table'), 'SELECT')
  AND has_table_privilege(current_user, format('%I.%I', :'schema', 'ops_process'), 'SELECT')
  AND has_table_privilege(current_user, format('%I.%I', :'schema', 'ops_route'), 'SELECT')
  AND has_table_privilege(current_user, format('%I.%I', :'schema', 'collector_task'), 'SELECT')
THEN 1 ELSE 0 END;
SQL
)"; then
  fail "permission query failed"
fi
[ "${PERM_OK}" = "1" ] || fail "restored schema permissions incomplete"
if [ -z "${MANIFEST_SNAP_OVERRIDE}" ]; then
  VERIFY_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  ROW_JSON=$(node -e 'const [at,manifest,baseId,walSnap,marker,timeline]=process.argv.slice(1); const row={record_verify:true,verified_at:at,verified_manifest_snapshot_id:manifest,verify_base_id:baseId||null,verify_wal_snapshot_id:walSnap||null,verify_marker_id:marker||null,error_stage:"verify",last_error:null}; if(/^[0-9]+$/.test(timeline||"")) row.verify_timeline=Number(timeline); process.stdout.write(JSON.stringify(row));' \
    "${VERIFY_AT}" "${MANIFEST_SNAP}" "${BASE_ID_VERIFY}" "${WAL_SNAP}" "${MARKER_ID}" "${TIMELINE_VERIFY}")
  if ! status_write "${ROW_JSON}"; then
    echo "verify status write failed" >&2
    exit 1
  fi
fi
echo "verify target=${TARGET} ok base_id=${BASE_ID_VERIFY} timeline=${EXPECTED_TIMELINE_HEX} settled=${SETTLED} users=${USERS} seg_size=${SEG_SIZE} rpo_s=${RPO_S} marker_id=${MARKER_ID}"
