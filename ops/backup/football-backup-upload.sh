#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
TARGET="${1:?target cn|overseas required}"
STREAM="${2:-all}"
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
case "${TARGET}" in
  cn) ENABLED="${BACKUP_CN_ENABLED:-false}"; REPO="${BACKUP_CN_RESTIC_REPO:-}"; PW_FILE="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}" ;;
  overseas) ENABLED="${BACKUP_C_ENABLED:-false}"; REPO="${BACKUP_C_RESTIC_REPO:-}"; PW_FILE="${BACKUP_C_RESTIC_PASSWORD_FILE:-}" ;;
  *) echo "unknown target ${TARGET}" >&2; exit 2 ;;
esac
LOCK_DIR="${FOOTBALL_BACKUP_ROOT}/.locks"
mkdir -p "${LOCK_DIR}" "${FOOTBALL_BACKUP_ROOT}/tmp"
STATUS_SCRIPT="$(cd "$(dirname "$0")" && pwd)/football-backup-status.mjs"
SEG_SCRIPT="$(cd "$(dirname "$0")" && pwd)/wal-segment.mjs"
VERIFY_SCRIPT="${BACKUP_VERIFY_SCRIPT:-$(cd "$(dirname "$0")" && pwd)/football-backup-verify.sh}"
SCHEMA="${FOOTBALL_DATABASE_SCHEMA}"
psqlq() { psql "${FOOTBALL_DATABASE_URL}" -X -v ON_ERROR_STOP=1 -Atq "$@"; }
status_write() {
  local row="$1"
  local payload
  payload=$(node -e 'const t=process.argv[1];const r=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify({[t]:r}))' "${TARGET}" "${row}") || return 1
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null
}
record_error() {
  local msg="$1"
  local err
  err=$(node -e 'process.stdout.write(JSON.stringify({message:process.argv[1]}))' "${msg}") || return 1
  status_write "{\"error_stage\":\"upload\",\"last_error\":${err}}"
}
record_candidate_error() {
  local msg="$1"
  local err
  err=$(node -e 'process.stdout.write(JSON.stringify({message:process.argv[1]}))' "${msg}") || return 1
  status_write "{\"error_stage\":\"candidate_verify\",\"last_error\":${err}}"
}
fail_upload() {
  local msg="$1"
  record_error "${msg}" || true
  echo "${msg}" >&2
  exit 1
}
if [ "${ENABLED}" != "true" ]; then
  # 禁用目标也要同步 enabled，避免旧行继续参与 RPO/告警判定。
  status_write '{"error_stage":"upload","last_error":null}' >/dev/null 2>&1 || true
  echo "target ${TARGET} disabled" >&2
  exit 0
fi
: "${REPO:?restic repo required for enabled target}" "${PW_FILE:?per-target restic password file required}"
export RESTIC_PASSWORD_FILE="${PW_FILE}"
record_skip() {
  local msg="$1"
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${msg}" >> "${LOCK_DIR}/skips.log"
  echo "${msg}" >&2
  exit 1
}
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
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
json_split() {
  local json="$1"
  node -e 'const raw=process.argv[1]||""; if(raw===""){process.exit(0)} let j; try{j=JSON.parse(raw)}catch{process.exit(2)} const keys=["base_id","base_snapshot_id","timeline","published_marker_id","candidate_base_id","candidate_base_snapshot_id","candidate_timeline","candidate_bytes","manifest_snapshot_id","verified_manifest_snapshot_id","recoverable_at","has_wal_gap","has_candidate_error"]; const pick=(k)=>{const v=j[k]; if(v===undefined||v===null) return ""; if(typeof v==="boolean") return v?"1":"0"; return String(v);}; process.stdout.write(keys.map(pick).join("\u001f"));' "${json}"
}
load_status_row() {
  local json
  if ! json=$(psqlq -v schema="${SCHEMA}" -v target="${TARGET}" -f - <<'SQL'
SELECT COALESCE((
  SELECT json_build_object(
    'base_id', s.base_id,
    'base_snapshot_id', s.base_snapshot_id,
    'timeline', s.timeline,
    'published_marker_id', s.published_marker_id,
    'candidate_base_id', s.candidate_base_id,
    'candidate_base_snapshot_id', s.candidate_base_snapshot_id,
    'candidate_timeline', s.candidate_timeline,
    'candidate_bytes', s.candidate_bytes,
    'manifest_snapshot_id', s.manifest_snapshot_id,
    'verified_manifest_snapshot_id', s.verified_manifest_snapshot_id,
    'recoverable_at', to_char(s.recoverable_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'has_wal_gap', EXISTS (
      SELECT 1 FROM :"schema"."backup_status" g
      WHERE g.target IN (:'target', 'local')
        AND g.stage_errors ? 'wal_gap'
        AND g.stage_errors->'wal_gap' IS NOT NULL
        AND g.stage_errors->'wal_gap' <> 'null'::jsonb
    ),
    'has_candidate_error', (
      s.stage_errors ? 'candidate_verify'
      AND s.stage_errors->'candidate_verify' IS NOT NULL
      AND s.stage_errors->'candidate_verify' <> 'null'::jsonb
    )
  )::text
  FROM :"schema"."backup_status" s
  WHERE s.target = :'target'
), '')::text;
SQL
  ); then
    return 1
  fi
  json_split "${json}"
}
read_index_field() {
  local file="$1" field="$2"
  [ -f "${file}" ] || return 0
  node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const v=j[process.argv[2]]; process.stdout.write(v===undefined||v===null?"":String(v));' "${file}" "${field}"
}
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
base_verified_locally() {
  local id="$1" conf
  [ -n "${id}" ] || return 1
  [ -d "${FOOTBALL_BACKUP_ROOT}/base/${id}" ] || return 1
  conf="${FOOTBALL_BACKUP_ROOT}/config/base-${id}.txt"
  [ -f "${conf}" ] || return 1
  grep -qx 'verified_backup=1' "${conf}"
}
list_chain_dir() {
  local dir="$1"
  [ -d "${dir}" ] || return 0
  LC_ALL=C ls -1 "${dir}" 2>/dev/null || true
}
collect_chain_names() {
  local pattern="$1" start="$2" target="$3" dir name
  CHAIN_NAMES=()
  for dir in "${CHAIN_DIRS[@]}"; do
    while IFS= read -r name; do
      [ -n "${name}" ] || continue
      if [[ "${name}" =~ ${pattern} ]]; then
        if [ "${pattern}" != '^[0-9A-F]{24}$' ] || { [[ "${name}" > "${start}" || "${name}" == "${start}" ]] && [[ "${name}" < "${target}" || "${name}" == "${target}" ]]; }; then
          CHAIN_NAMES+=("${name}")
        fi
      fi
    done < <(list_chain_dir "${dir}")
  done
  if [ "${#CHAIN_NAMES[@]}" -gt 0 ]; then
    printf '%s\n' "${CHAIN_NAMES[@]}" | LC_ALL=C sort -u
  fi
}
# 以基线起点到本标记为恢复下界，核验每段连续；跨时间线按 history 分叉位置核对。
verify_segment_chain() {
  local start="$1" target="$2"
  local seg prev="" expected seg_tl prev_tl hist hist_path switched fork_pair parent_last dir
  local -a segs=()
  while IFS= read -r seg; do
    [ -n "${seg}" ] || continue
    segs+=("${seg}")
  done < <(collect_chain_names '^[0-9A-F]{24}$' "${start}" "${target}")
  if [ "${#segs[@]}" -eq 0 ] || [ "${segs[0]}" != "${start}" ] || [ "${segs[${#segs[@]}-1]}" != "${target}" ]; then
    return 1
  fi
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
if [ "$(usage_pct "${FOOTBALL_BACKUP_ROOT}")" -ge 95 ]; then record_error "volume >=95%"; echo "backup volume >=95%" >&2; exit 75; fi
if ! SEG_SIZE="$(wal_segment_size_bytes)"; then fail_upload "wal_segment_size query failed"; fi
exec 8>"${LOCK_DIR}/backup-chain.lock"
if ! flock -s -n 8; then
  record_skip "upload skipped: backup chain lock busy target=${TARGET}"
fi
exec 6>"${LOCK_DIR}/restic-init-${TARGET}.lock"
flock 6
if ! restic -r "${REPO}" snapshots >/dev/null 2>&1; then
  restic -r "${REPO}" init >/dev/null || { fail_upload "restic repo init failed"; }
fi
flock -u 6
snapshot_id() {
  local out rc
  set +e
  out=$(restic -r "${REPO}" backup "$@" --host football-a --json 2>/dev/null)
  rc=$?
  set -e
  [ "${rc}" -eq 0 ] || return 1
  printf '%s' "${out}" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const lines=d.trim().split("\n").filter(Boolean);const j=JSON.parse(lines.length?lines[lines.length-1]:"{}");if(!j.snapshot_id){process.exit(1)}process.stdout.write(j.snapshot_id)}catch{process.exit(1)}})'
}
BASE_ID="$(cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true)"
[ -n "${BASE_ID}" ] || { record_error "no verified base_id"; echo "no verified base_id yet" >&2; exit 1; }
[ -d "${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}" ] || { fail_upload "base dir missing"; }

upload_base() {
  exec 9>"${LOCK_DIR}/upload-${TARGET}-base.lock"
  if ! flock -n 9; then
    record_skip "upload skipped: base lock busy target=${TARGET}"
  fi
  local marker="${LOCK_DIR}/uploaded-base-${TARGET}"
  if [ -f "${marker}" ] && [ "$(cat "${marker}")" = "${BASE_ID}" ]; then
    flock -u 9 || true
    return 0
  fi
  if ! base_verified_locally "${BASE_ID}"; then
    fail_upload "base not locally verified: ${BASE_ID}"
  fi
  local base_dir="${FOOTBALL_BACKUP_ROOT}/base/${BASE_ID}"
  local label="${base_dir}/backup_label"
  local control="${base_dir}/global/pg_control"
  local version="${base_dir}/PG_VERSION"
  if [ ! -s "${version}" ] || [ ! -s "${control}" ] || [ ! -s "${label}" ]; then
    fail_upload "base components missing"
  fi
  local timeline
  timeline=$(pg_controldata "${base_dir}" 2>/dev/null | awk -F: '/Latest checkpoint.s TimeLineID/{gsub(/ /,"",$2);print $2}' || true)
  if ! [[ "${timeline}" =~ ^[0-9]+$ ]]; then
    fail_upload "base timeline unavailable"
  fi
  local base_bytes base_snap
  base_bytes=$(du -sb "${base_dir}" | awk '{print $1}')
  if ! base_snap=$(snapshot_id "${base_dir}" --tag "${TARGET}-base"); then
    fail_upload "base snapshot failed"
  fi
  [ -n "${base_snap}" ] || { fail_upload "base snapshot failed"; }
  if ! restic -r "${REPO}" snapshots "${base_snap}" >/dev/null 2>&1; then
    fail_upload "base snapshot verify failed"
  fi
  # 只登记候选基线，不改已发布链，也不清 upload 阶段错误。
  if ! status_write "{\"candidate_base_id\":\"${BASE_ID}\",\"candidate_base_snapshot_id\":\"${base_snap}\",\"candidate_timeline\":${timeline},\"candidate_bytes\":${base_bytes}}"; then
    echo "status write failed" >&2
    exit 1
  fi
  printf '%s\n' "${BASE_ID}" > "${marker}"
  printf '%s\n' "${base_bytes}" > "${LOCK_DIR}/base-bytes-${TARGET}"
  printf '%s\n' "${base_bytes}" > "${LOCK_DIR}/base-bytes-${TARGET}-${BASE_ID}"
  rm -f "${LOCK_DIR}/candidate-verify-backoff-${TARGET}.json"
  flock -u 9 || true
}

freeze_wal() {
  local f base
  FREEZE="${FOOTBALL_BACKUP_ROOT}/tmp/wal-freeze-${TARGET}-$$"
  rm -rf "${FREEZE}"
  mkdir -p "${FREEZE}/wal_published" "${FREEZE}/markers"
  exec 4>"${LOCK_DIR}/wal-publish.lock"
  flock 4
  for f in "${WAL_DIR}"/*; do
    [ -f "${f}" ] || continue
    base="$(basename "${f}")"
    if [[ "${base}" =~ ^[0-9A-F]{24}$ || "${base}" =~ ^[0-9A-F]{8}\.history$ ]]; then
      cp --reflink=auto -- "${f}" "${FREEZE}/wal_published/${base}"
    fi
  done
  for f in "${MARKER_DIR}"/*.json; do
    [ -f "${f}" ] || continue
    base="$(basename "${f}")"
    cp --reflink=auto -- "${f}" "${FREEZE}/markers/${base}"
  done
  flock -u 4 || true
}

# 启动时优先补导出数据库已提交但尚未落盘/未推送到独立恢复介质的索引（R4-10）。
export_index_doc() {
  local index_file="$1" doc_json="$2"
  local cur_marker cur_manifest doc_marker doc_manifest index_tmp
  mkdir -p "$(dirname "${index_file}")"
  doc_marker=$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.marker_id===undefined||j.marker_id===null?"":String(j.marker_id));' "${doc_json}") || fail_upload "published index json invalid"
  doc_manifest=$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.manifest_snapshot_id===undefined||j.manifest_snapshot_id===null?"":String(j.manifest_snapshot_id));' "${doc_json}") || fail_upload "published index json invalid"
  cur_marker="$(read_index_field "${index_file}" marker_id)" || { fail_upload "published index unreadable"; }
  cur_manifest="$(read_index_field "${index_file}" manifest_snapshot_id)" || { fail_upload "published index unreadable"; }
  if [ -n "${cur_marker}" ]; then
    if ! [[ "${cur_marker}" =~ ^[0-9]+$ ]]; then
      fail_upload "published index marker invalid"
    fi
    if [ "${cur_marker}" -gt "${doc_marker}" ]; then
      echo "published index newer (marker=${cur_marker}); keep it" >&2
      return 0
    fi
    if [ "${cur_marker}" -eq "${doc_marker}" ] && [ -n "${cur_manifest}" ] && [ "${cur_manifest}" != "${doc_manifest}" ]; then
      echo "published index holds another manifest for marker=${doc_marker}; keep it" >&2
      return 0
    fi
  fi
  index_tmp=$(mktemp "${index_file%/*}/.published-index.XXXXXX")
  printf '%s\n' "${doc_json}" > "${index_tmp}"
  mv "${index_tmp}" "${index_file}"
  # 独立恢复介质备份 published-index.json，保证 A 库不可用时可从独立索引恢复。
  if ! snapshot_id "${index_file}" --tag "${TARGET}-index" >/dev/null; then
    fail_upload "published index remote export failed"
  fi
  local mark_payload
  mark_payload=$(node -e 'const [t,m,mk]=process.argv.slice(1); process.stdout.write(JSON.stringify({[t]:{mark_index_exported:true,manifest_snapshot_id:m,published_marker_id:Number(mk)}}));' "${TARGET}" "${doc_manifest}" "${doc_marker}")
  node "${STATUS_SCRIPT}" "${mark_payload}" >/dev/null || fail_upload "mark index exported failed"
}

export_pending_index() {
  local index_file="${FOOTBALL_BACKUP_ROOT}/manifests/${TARGET}/published-index.json"
  local pending_json
  if ! pending_json=$(psqlq -v schema="${SCHEMA}" -v target="${TARGET}" -f - <<'SQL'
SELECT COALESCE(published_index_json::text, '')
FROM :"schema"."backup_status"
WHERE target = :'target'
  AND index_export_pending = true
  AND published_index_json IS NOT NULL;
SQL
  ); then
    fail_upload "pending index query failed"
  fi
  if [ -n "${pending_json}" ]; then
    export_index_doc "${index_file}" "${pending_json}"
    echo "exported pending published index target=${TARGET}" >&2
  fi
}

now_epoch() {
  if [[ "${BACKUP_NOW_EPOCH:-}" =~ ^[0-9]+$ ]]; then
    printf '%s' "${BACKUP_NOW_EPOCH}"
  else
    date -u +%s
  fi
}

candidate_backoff_remaining() {
  local base_id="$1" base_snap="$2" now_sec="$3"
  local file="${LOCK_DIR}/candidate-verify-backoff-${TARGET}.json"
  [ -f "${file}" ] || { printf '0'; return 1; }
  local rem
  rem=$(node -e 'const fs=require("fs"); const [file,baseId,baseSnap,nowRaw]=process.argv.slice(1); const now=Number(nowRaw); let j; try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{process.stdout.write("0");process.exit(1)} if(j&&j.base_id===baseId&&j.base_snapshot_id===baseSnap&&Number.isFinite(Number(j.next_retry_at))&&Number(j.next_retry_at)>now){process.stdout.write(String(Math.ceil(Number(j.next_retry_at)-now)));process.exit(0)} process.stdout.write("0");process.exit(1);' "${file}" "${base_id}" "${base_snap}" "${now_sec}") || { printf '0'; return 1; }
  printf '%s' "${rem}"
  return 0
}

record_candidate_backoff() {
  local base_id="$1" base_snap="$2" now_sec="$3" msg="$4"
  local file="${LOCK_DIR}/candidate-verify-backoff-${TARGET}.json"
  local tmp
  tmp=$(mktemp "${LOCK_DIR}/.candidate-backoff-${TARGET}.XXXXXX")
  node -e 'const fs=require("fs"); const [file,tmp,baseId,baseSnap,nowRaw,msg,baseSecRaw,maxSecRaw]=process.argv.slice(1); const now=Number(nowRaw); const baseSec=Math.max(0,Number(baseSecRaw||60)); const maxSec=Math.max(baseSec,Number(maxSecRaw||1800)); let prevFailures=0; try{const cur=JSON.parse(fs.readFileSync(file,"utf8")); if(cur&&cur.base_id===baseId&&cur.base_snapshot_id===baseSnap&&Number.isFinite(Number(cur.failures))){prevFailures=Number(cur.failures);}}catch{} const failures=prevFailures+1; const delay=baseSec===0?0:Math.min(maxSec,baseSec*Math.pow(2,Math.min(10,failures-1))); const nextRetryAt=now+delay; fs.writeFileSync(tmp, JSON.stringify({base_id:baseId,base_snapshot_id:baseSnap,failures,last_failed_at:now,next_retry_at:nextRetryAt,last_error:msg})+"\n");' \
    "${file}" "${tmp}" "${base_id}" "${base_snap}" "${now_sec}" "${msg}" "${BACKUP_CANDIDATE_BACKOFF_BASE_SECONDS:-60}" "${BACKUP_CANDIDATE_BACKOFF_MAX_SECONDS:-1800}"
  mv "${tmp}" "${file}"
}

clear_candidate_backoff() {
  rm -f "${LOCK_DIR}/candidate-verify-backoff-${TARGET}.json"
}

resolve_base_bytes() {
  local base_id="$1" fallback_bytes="$2" b=""
  if [ -f "${LOCK_DIR}/base-bytes-${TARGET}-${base_id}" ]; then
    b="$(tr -dc '0-9' < "${LOCK_DIR}/base-bytes-${TARGET}-${base_id}" 2>/dev/null || true)"
  elif [ -n "${fallback_bytes}" ]; then
    b="$(printf '%s' "${fallback_bytes}" | tr -dc '0-9')"
  elif [ "${base_id}" = "${BASE_ID}" ] && [ -f "${LOCK_DIR}/base-bytes-${TARGET}" ]; then
    b="$(tr -dc '0-9' < "${LOCK_DIR}/base-bytes-${TARGET}" 2>/dev/null || true)"
  fi
  if [ -z "${b}" ] && [ -d "${FOOTBALL_BACKUP_ROOT}/base/${base_id}" ]; then
    b="$(du -sb "${FOOTBALL_BACKUP_ROOT}/base/${base_id}" 2>/dev/null | awk '{print $1}' || true)"
  fi
  [ -n "${b}" ] || b=0
  printf '%s' "${b}"
}

prepare_chain_manifest() {
  local chain_base_id="$1" chain_base_snap="$2" chain_timeline="$3" step_tag="$4"
  CHAIN_BUILD_ERR=""
  BUILT_MANIFEST_FILE=""
  BUILT_MANIFEST_SNAP=""
  BUILT_WAL_SNAP=""
  BUILT_WAL_BYTES=""
  local base_dir="${FOOTBALL_BACKUP_ROOT}/base/${chain_base_id}"
  if [ ! -d "${base_dir}" ] || [ ! -s "${base_dir}/backup_label" ]; then
    CHAIN_BUILD_ERR="base dir or backup_label missing: ${chain_base_id}"
    return 1
  fi
  local start_lsn stop_lsn start_seg
  start_lsn=$(awk '/START WAL LOCATION:/ { print $4; exit }' "${base_dir}/backup_label" 2>/dev/null || true)
  stop_lsn=$(awk '/STOP WAL LOCATION:/ { print $4; exit }' "${base_dir}/backup_label" 2>/dev/null || true)
  if ! [[ "${start_lsn}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]]; then
    CHAIN_BUILD_ERR="base start lsn missing"
    return 1
  fi
  if [ -n "${stop_lsn}" ] && ! [[ "${stop_lsn}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]]; then
    CHAIN_BUILD_ERR="base stop lsn invalid"
    return 1
  fi
  local reached
  if ! reached=$(psqlq -v latest_lsn="${latest_lsn}" -v start_lsn="${start_lsn}" -v stop_lsn="${stop_lsn:-${start_lsn}}" -f - <<'SQL'
SELECT CASE
         WHEN :'latest_lsn'::pg_lsn >= :'start_lsn'::pg_lsn
          AND :'latest_lsn'::pg_lsn >= :'stop_lsn'::pg_lsn THEN 1
         ELSE 0
       END;
SQL
  ); then
    CHAIN_BUILD_ERR="recovery marker range query failed"
    return 1
  fi
  if [ "${reached}" != "1" ]; then
    CHAIN_BUILD_ERR="recovery marker outside baseline range"
    return 1
  fi
  CHAIN_DIRS=("${base_dir}/pg_wal" "${FREEZE}/wal_published")
  start_seg="$(grep -m1 'START WAL LOCATION:' "${base_dir}/backup_label" 2>/dev/null | grep -oE '[0-9A-F]{24}' | head -n 1 || true)"
  if ! [[ "${start_seg}" =~ ^[0-9A-F]{24}$ ]]; then
    CHAIN_BUILD_ERR="base start segment missing"
    return 1
  fi
  if ! verify_segment_chain "${start_seg}" "${target_seg}"; then
    CHAIN_BUILD_ERR="wal chain incomplete: ${start_seg} -> ${target_seg}"
    return 1
  fi
  local wal_files="" history_files="" name
  while IFS= read -r name; do
    [ -n "${name}" ] || continue
    wal_files="${wal_files}${name} "
  done < <(collect_chain_names '^[0-9A-F]{24}$' "${start_seg}" "${target_seg}")
  while IFS= read -r name; do
    [ -n "${name}" ] || continue
    history_files="${history_files}${name} "
  done < <(collect_chain_names '^[0-9A-F]{8}\.history$' "00000000" "FFFFFFFF")
  if [ -z "${CACHED_WAL_SNAP:-}" ]; then
    CACHED_WAL_BYTES=$(du -sb "${FREEZE}/wal_published" 2>/dev/null | awk '{print $1}') || { CHAIN_BUILD_ERR="wal bytes unavailable"; return 1; }
    CACHED_WAL_CHECKSUM="$(wal_checksum "${FREEZE}/wal_published")"
    if ! CACHED_WAL_SNAP=$(snapshot_id "${FREEZE}/wal_published" "${FREEZE}/markers" --tag "${TARGET}-wal"); then
      CACHED_WAL_SNAP=""
      CHAIN_BUILD_ERR="wal snapshot failed"
      return 1
    fi
    if [ -z "${CACHED_WAL_SNAP}" ] || ! restic -r "${REPO}" snapshots "${CACHED_WAL_SNAP}" >/dev/null 2>&1; then
      CACHED_WAL_SNAP=""
      CHAIN_BUILD_ERR="wal snapshot verify failed"
      return 1
    fi
  fi
  local manifest_dir manifest manifest_snap
  manifest_dir="${FOOTBALL_BACKUP_ROOT}/manifests/${TARGET}"
  mkdir -p "${manifest_dir}"
  manifest="${manifest_dir}/manifest-${TARGET}-$(date -u +%Y%m%dT%H%M%SZ)-${chain_base_id}-${step_tag}.json"
  node -e 'const fs=require("fs"); const [out,target,baseId,baseSnap,walSnap,timeline,startLsn,endLsn,marker,rpType,rpValue,at,segments,history,checksum,bytes,segSize,startSeg,endSeg]=process.argv.slice(1); const toArr=(s)=>String(s||"").trim().split(/\s+/).filter(Boolean); const doc={target,base_id:baseId,base_snapshot_id:baseSnap,wal_snapshot_id:walSnap,timeline:Number(timeline),wal_segment_size:Number(segSize),start_segment:startSeg||null,end_segment:endSeg||null,start_lsn:startLsn,end_lsn:endLsn,marker_id:Number(marker),recovery_target_type:rpType,recovery_target_value:rpValue,recovery_target_inclusive:rpType==="lsn",recoverable_at:at,segments:toArr(segments),history_files:toArr(history),wal_sha256:checksum,bytes:Number(bytes||0)}; fs.writeFileSync(out, JSON.stringify(doc)+"\n");' \
    "${manifest}" "${TARGET}" "${chain_base_id}" "${chain_base_snap}" "${CACHED_WAL_SNAP}" "${chain_timeline}" "${start_lsn}" "${latest_lsn}" "${marker_id}" "${rp_type}" "${rp_value}" "${latest_at}" "${wal_files}" "${history_files}" "${CACHED_WAL_CHECKSUM}" "${CACHED_WAL_BYTES:-0}" "${SEG_SIZE}" "${start_seg:-}" "${target_seg:-}"
  if ! manifest_snap=$(snapshot_id "${manifest}" --tag "${TARGET}-manifest"); then
    CHAIN_BUILD_ERR="manifest snapshot failed"
    return 1
  fi
  if [ -z "${manifest_snap}" ]; then
    CHAIN_BUILD_ERR="manifest snapshot failed"
    return 1
  fi
  if ! restic -r "${REPO}" snapshots "${chain_base_snap}" >/dev/null 2>&1 \
    || ! restic -r "${REPO}" snapshots "${CACHED_WAL_SNAP}" >/dev/null 2>&1 \
    || ! restic -r "${REPO}" snapshots "${manifest_snap}" >/dev/null 2>&1; then
    CHAIN_BUILD_ERR="snapshot verify failed"
    return 1
  fi
  local tmp_read restored_manifest
  tmp_read=$(mktemp -d)
  if ! restic -r "${REPO}" restore "${manifest_snap}" --target "${tmp_read}" >/dev/null 2>&1; then
    rm -rf "${tmp_read}"
    CHAIN_BUILD_ERR="manifest readback failed"
    return 1
  fi
  restored_manifest=$(find "${tmp_read}" -type f -name "$(basename "${manifest}")" | head -1 || true)
  if [ -z "${restored_manifest}" ] || ! cmp -s "${manifest}" "${restored_manifest}"; then
    rm -rf "${tmp_read}"
    CHAIN_BUILD_ERR="manifest readback mismatch"
    return 1
  fi
  rm -rf "${tmp_read}"
  BUILT_MANIFEST_FILE="${manifest}"
  BUILT_MANIFEST_SNAP="${manifest_snap}"
  BUILT_WAL_SNAP="${CACHED_WAL_SNAP}"
  BUILT_WAL_BYTES="${CACHED_WAL_BYTES}"
  return 0
}

publish_built_manifest() {
  local chain_base_id="$1" chain_base_snap="$2" chain_timeline="$3" chain_base_bytes="$4" wal_snap="$5" wal_bytes="$6" manifest_file="$7" manifest_snap="$8" is_promotion="$9" verified_at="${10}"
  PUBLISH_ERR=""
  local retiring_wal retiring_manifest old_base_snap old_prev_base
  retiring_wal="$(read_index_field "${index_file}" wal_snapshot_id)" || { PUBLISH_ERR="published index unreadable"; return 1; }
  retiring_manifest="$(read_index_field "${index_file}" manifest_snapshot_id)" || { PUBLISH_ERR="published index unreadable"; return 1; }
  old_base_snap="$(read_index_field "${index_file}" base_snapshot_id)" || { PUBLISH_ERR="published index unreadable"; return 1; }
  old_prev_base="$(read_index_field "${index_file}" previous_base_snapshot_id)" || { PUBLISH_ERR="published index unreadable"; return 1; }
  [ -n "${chain_base_bytes}" ] || chain_base_bytes=0
  if ! [[ "${chain_base_bytes}" =~ ^[0-9]+$ ]]; then
    PUBLISH_ERR="base bytes invalid"
    return 1
  fi
  local total_bytes payload out rc action rejected reason doc_to_export
  total_bytes=$(( chain_base_bytes + ${wal_bytes:-0} ))
  payload=$(node -e 'const [t,marker,baseId,timeline,lsn,at,bytes,manifest,baseSnap,walSnap,retiringWal,retiringManifest,oldBaseSnap,oldPrevBase,rpType,rpValue,manifestFile,segSize,isPromo,candVerifiedAt]=process.argv.slice(1); const num=(v)=>v===""?null:Number(v); const indexDoc={target:t,manifest_snapshot_id:manifest,base_snapshot_id:baseSnap,wal_snapshot_id:walSnap,marker_id:num(marker),recovery_target_type:rpType,recovery_target_value:rpValue,base_id:baseId,recoverable_at:at,manifest_file:manifestFile,previous_base_snapshot_id:oldPrevBase||null,timeline:num(timeline),wal_segment_size:num(segSize)}; const row={chain_publish:true,published_marker_id:num(marker),base_id:baseId,timeline:num(timeline),wal_end_lsn:lsn,recoverable_at:at,bytes:num(bytes),manifest_snapshot_id:manifest,base_snapshot_id:baseSnap,wal_snapshot_id:walSnap,published_index_json:indexDoc,retiring_base_snapshot_id:oldBaseSnap||null,retiring_wal_snapshot_id:retiringWal||null,retiring_manifest_snapshot_id:retiringManifest||null,error_stage:"upload",last_error:null}; if(isPromo==="1"&&candVerifiedAt){row.verified_manifest_snapshot_id=manifest; row.verified_at=candVerifiedAt; row.verify_target=t; row.verify_base_id=baseId; row.verify_base_snapshot_id=baseSnap; row.clear_candidate_error=true;} process.stdout.write(JSON.stringify({[t]:row}));' \
    "${TARGET}" "${marker_id}" "${chain_base_id}" "${chain_timeline}" "${latest_lsn}" "${latest_at}" "${total_bytes}" "${manifest_snap}" "${chain_base_snap}" "${wal_snap}" "${retiring_wal}" "${retiring_manifest}" "${old_base_snap}" "${old_prev_base}" "${rp_type}" "${rp_value}" "$(basename "${manifest_file}")" "${SEG_SIZE}" "${is_promotion}" "${verified_at}")
  set +e
  out=$(node "${STATUS_SCRIPT}" "${payload}" 2>"${LOCK_DIR}/status-write-${TARGET}.err")
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    PUBLISH_ERR="chain status write failed"
    cat "${LOCK_DIR}/status-write-${TARGET}.err" >&2 || true
    return 1
  fi
  rejected=$(node -e 'const j=JSON.parse(process.argv[1]); const r=j.results&&j.results[process.argv[2]]; process.stdout.write(r&&r.rejected===true?"1":"0");' "${out}" "${TARGET}")
  if [ "${rejected}" = "1" ]; then
    reason=$(node -e 'const j=JSON.parse(process.argv[1]); const r=j.results&&j.results[process.argv[2]]; process.stdout.write((r&&r.reason)||"candidate_verification_required");' "${out}" "${TARGET}")
    PUBLISH_ERR="chain publish rejected: ${reason}"
    return 1
  fi
  action=$(node -e 'const j=JSON.parse(process.argv[1]); const r=j.results&&j.results[process.argv[2]]; if(!r||r.applied!==true){process.stdout.write("skip");process.exit(0)} process.stdout.write(r.idempotent?"repair":"export");' "${out}" "${TARGET}")
  doc_to_export=$(node -e 'const j=JSON.parse(process.argv[1]); const r=j.results&&j.results[process.argv[2]]; if(r&&r.published_index_json){process.stdout.write(JSON.stringify(r.published_index_json));}' "${out}" "${TARGET}")
  if [ "${action}" = "skip" ]; then
    local db_marker=""
    if ! db_marker=$(psqlq -v schema="${SCHEMA}" -v target="${TARGET}" -f - <<'SQL'
SELECT COALESCE(published_marker_id::text, '') FROM :"schema"."backup_status" WHERE target = :'target';
SQL
    ); then
      PUBLISH_ERR="published marker query failed"
      return 1
    fi
    if [ -n "${db_marker}" ] && [ "${db_marker}" -gt "${marker_id}" ]; then
      echo "publish kept newer chain marker_id=${db_marker}" >&2
      return 0
    fi
    if [ "${db_marker}" != "${marker_id}" ]; then
      PUBLISH_ERR="chain publish skipped unexpectedly"
      return 1
    fi
    echo "publish already completed for marker=${marker_id}" >&2
    return 0
  fi
  if [ -n "${doc_to_export}" ]; then
    export_index_doc "${index_file}" "${doc_to_export}"
  fi
  if [ "${action}" = "repair" ]; then
    echo "repair index target=${TARGET} marker=${marker_id} manifest=${manifest_snap}"
  else
    echo "upload target=${TARGET} published manifest=${manifest_snap} marker=${marker_id} base=${chain_base_id}"
  fi
  return 0
}

upload_wal() {
  exec 7>"${LOCK_DIR}/upload-${TARGET}-wal.lock"
  if ! flock -n 7; then
    record_skip "upload skipped: wal lock busy target=${TARGET}"
  fi
  export_pending_index
  local row_fields
  local published_base_id db_base_snap db_timeline db_published_marker_id cand_base_id cand_base_snap cand_timeline cand_bytes db_manifest_snap has_wal_gap has_candidate_error
  if ! row_fields=$(load_status_row); then
    fail_upload "backup status row unreadable"
  fi
  IFS=$'\x1f' read -r published_base_id db_base_snap db_timeline db_published_marker_id cand_base_id cand_base_snap cand_timeline cand_bytes db_manifest_snap _ _ has_wal_gap has_candidate_error <<< "${row_fields}"
  local gap_file="${LOCK_DIR}/wal-gap"
  local index_file="${FOOTBALL_BACKUP_ROOT}/manifests/${TARGET}/published-index.json"
  if [ "${has_wal_gap}" != "1" ]; then
    local local_gap=""
    local_gap=$(psqlq -v schema="${SCHEMA}" -v target="${TARGET}" -f - <<'SQL'
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM :"schema"."backup_status" g
  WHERE g.target IN (:'target', 'local')
    AND g.stage_errors ? 'wal_gap'
    AND g.stage_errors->'wal_gap' IS NOT NULL
    AND g.stage_errors->'wal_gap' <> 'null'::jsonb
) THEN '1' ELSE '0' END;
SQL
    ) || true
    [ "${local_gap}" = "1" ] && has_wal_gap="1"
  fi

  WAL_DIR="${FOOTBALL_BACKUP_ROOT}/wal_receive"
  MARKER_DIR="${FOOTBALL_BACKUP_ROOT}/markers"
  FREEZE=""
  cleanup_freeze() { [ -n "${FREEZE:-}" ] && rm -rf "${FREEZE}"; }
  trap cleanup_freeze EXIT
  freeze_wal

  local latest_marker latest_lsn latest_at marker_id rp_type rp_value
  latest_marker=$(node -e 'const fs=require("fs"); const path=require("path"); const dir=process.argv[1]; let best=null, bestId=-1n; for (const name of fs.readdirSync(dir)) { if (!name.endsWith(".json")) continue; try { const j=JSON.parse(fs.readFileSync(path.join(dir,name),"utf8")); const id=BigInt(j.marker_id); if (id>bestId) { bestId=id; best=path.join(dir,name); } } catch { process.exit(1); } } if (best) process.stdout.write(best);' "${FREEZE}/markers" 2>/dev/null) || { fail_upload "marker freeze unreadable"; }
  latest_lsn=""; latest_at=""; marker_id=""; rp_type=""; rp_value=""
  if [ -n "${latest_marker}" ]; then
    local marker_fields
    marker_fields=$(node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(1)} const pick=(k)=>j[k]===undefined||j[k]===null?"":String(j[k]); process.stdout.write([pick("lsn"),pick("committed_at"),pick("marker_id"),pick("recovery_target_type"),pick("recovery_target_value")].join("\u001f"));' "${latest_marker}") || { fail_upload "marker file unreadable"; }
    IFS=$'\x1f' read -r latest_lsn latest_at marker_id rp_type rp_value <<< "${marker_fields}"
  fi
  if [ -z "${latest_marker}" ] || [ -z "${latest_lsn}" ] || [ -z "${latest_at}" ] || [ -z "${marker_id}" ] || [ -z "${rp_type}" ] || [ -z "${rp_value}" ]; then
    if [ -z "${published_base_id}" ] && [ -z "${cand_base_snap}" ]; then
      record_error "base_initializing"
      echo "base_initializing target=${TARGET} base=${BASE_ID}" >&2
      exit 0
    fi
    fail_upload "recovery marker missing"
  fi
  if ! [[ "${marker_id}" =~ ^[0-9]+$ ]]; then fail_upload "recovery marker id invalid"; fi
  if ! [[ "${latest_lsn}" =~ ^[0-9A-F]+/[0-9A-F]+$ ]]; then fail_upload "recovery marker lsn invalid"; fi
  local target_seg
  if ! target_seg=$(psqlq -v sampled_lsn="${latest_lsn:-0/0}" -f - <<'SQL'
SELECT CASE WHEN :'sampled_lsn' = '0/0' THEN '' ELSE pg_walfile_name(:'sampled_lsn'::pg_lsn) END;
SQL
  ); then
    fail_upload "target segment lookup failed"
  fi
  if ! [[ "${target_seg}" =~ ^[0-9A-F]{24}$ ]]; then
    fail_upload "target segment invalid"
  fi

  CACHED_WAL_SNAP=""
  CACHED_WAL_BYTES=""
  CACHED_WAL_CHECKSUM=""

  # 步骤 1：独立处理候选新基线（或首次发布）定向演练与晋升；缺少前置条件或演练未通过时绝不晋升，也不阻塞健康旧链增量推进。
  local has_candidate=0
  if [ -n "${cand_base_id}" ] && [ "${cand_base_id}" = "${BASE_ID}" ] && [ -n "${cand_base_snap}" ]; then
    if [ "${published_base_id}" != "${cand_base_id}" ] \
      || [ -z "${db_manifest_snap}" ] \
      || [ -z "${db_published_marker_id}" ] \
      || { [ -n "${db_base_snap}" ] && [ "${db_base_snap}" != "${cand_base_snap}" ]; }; then
      has_candidate=1
    fi
  fi

  if [ "${has_candidate}" -eq 1 ]; then
    local now_sec backoff_rem cand_msg=""
    now_sec="$(now_epoch)"
    if [ -z "${cand_timeline}" ]; then
      cand_timeline=$(pg_controldata "${FOOTBALL_BACKUP_ROOT}/base/${cand_base_id}" 2>/dev/null | awk -F: '/Latest checkpoint.s TimeLineID/{gsub(/ /,"",$2);print $2}' || true)
    fi
    if ! [[ "${cand_timeline}" =~ ^[0-9]+$ ]]; then
      cand_msg="candidate base timeline unavailable"
      record_candidate_error "${cand_msg}" || true
      echo "${cand_msg}" >&2
    elif [ "${BACKUP_SKIP_CANDIDATE_VERIFY:-false}" = "true" ]; then
      cand_msg="candidate verification skipped: BACKUP_SKIP_CANDIDATE_VERIFY=true"
      record_candidate_error "${cand_msg}" || true
      echo "${cand_msg}" >&2
    elif [ ! -f "${VERIFY_SCRIPT}" ]; then
      cand_msg="candidate verify script missing: ${VERIFY_SCRIPT}"
      record_candidate_error "${cand_msg}" || true
      echo "${cand_msg}" >&2
    elif [ -z "${FOOTBALL_RESTORE_DIR:-}" ]; then
      cand_msg="candidate restore dir missing"
      record_candidate_error "${cand_msg}" || true
      echo "${cand_msg}" >&2
    elif backoff_rem="$(candidate_backoff_remaining "${cand_base_id}" "${cand_base_snap}" "${now_sec}")"; then
      echo "candidate verification in backoff target=${TARGET} base=${cand_base_id} retry_in=${backoff_rem}s" >&2
      if [ "${has_candidate_error}" != "1" ]; then
        record_candidate_error "candidate verification in backoff: ${cand_base_id}" || true
      fi
    else
      if prepare_chain_manifest "${cand_base_id}" "${cand_base_snap}" "${cand_timeline}" "candidate"; then
        if BACKUP_VERIFY_SKIP_LOCK=1 BACKUP_VERIFY_ERROR_STAGE=candidate_verify bash "${VERIFY_SCRIPT}" "${TARGET}" "${BUILT_MANIFEST_SNAP}"; then
          local cand_verified_at cand_base_bytes
          cand_verified_at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
          cand_base_bytes="$(resolve_base_bytes "${cand_base_id}" "${cand_bytes}")"
          if publish_built_manifest "${cand_base_id}" "${cand_base_snap}" "${cand_timeline}" "${cand_base_bytes}" "${BUILT_WAL_SNAP}" "${BUILT_WAL_BYTES}" "${BUILT_MANIFEST_FILE}" "${BUILT_MANIFEST_SNAP}" 1 "${cand_verified_at}"; then
            clear_candidate_backoff
            return 0
          fi
          cand_msg="${PUBLISH_ERR:-candidate promotion rejected}"
          record_candidate_error "${cand_msg}" || true
          echo "${cand_msg}" >&2
        else
          cand_msg="candidate manifest verification failed: ${BUILT_MANIFEST_SNAP}"
          record_candidate_backoff "${cand_base_id}" "${cand_base_snap}" "${now_sec}" "${cand_msg}"
          record_candidate_error "${cand_msg}" || true
          echo "${cand_msg}" >&2
        fi
      else
        cand_msg="${CHAIN_BUILD_ERR:-candidate manifest build failed}"
        record_candidate_backoff "${cand_base_id}" "${cand_base_snap}" "${now_sec}" "${cand_msg}"
        record_candidate_error "${cand_msg}" || true
        echo "${cand_msg}" >&2
      fi
    fi
  fi

  # 步骤 2：普通同基线 WAL 更新，或候选未就绪/验证失败时回退使用旧基线重新生成并发布本轮清单。
  if [ -z "${published_base_id}" ]; then
    if [ "${has_candidate}" -eq 1 ]; then
      echo "initial publish blocked until candidate verification succeeds target=${TARGET} base=${BASE_ID}" >&2
      exit 1
    fi
    record_error "base_initializing"
    echo "base_initializing target=${TARGET} base=${BASE_ID}" >&2
    exit 0
  fi

  if [ -f "${gap_file}" ] || [ "${has_wal_gap}" = "1" ]; then
    [ "${has_wal_gap}" = "1" ] || record_error "wal-gap active; old chain paused" || true
    echo "wal-gap active; stop advancing old chain target=${TARGET} base=${published_base_id}" >&2
    exit 1
  fi

  if [ "${has_candidate}" -eq 1 ] && [ -n "${db_published_marker_id}" ] && [ "${marker_id}" -le "${db_published_marker_id}" ]; then
    echo "candidate promotion blocked and old chain already at marker=${db_published_marker_id}" >&2
    exit 1
  fi

  local old_base_dir="${FOOTBALL_BACKUP_ROOT}/base/${published_base_id}"
  if [ ! -d "${old_base_dir}" ] || [ ! -s "${old_base_dir}/PG_VERSION" ] || [ ! -s "${old_base_dir}/global/pg_control" ] || [ ! -s "${old_base_dir}/backup_label" ]; then
    fail_upload "published base missing: ${published_base_id}"
  fi

  local old_base_snap="" old_timeline="" old_base_bytes=""
  if [ -f "${index_file}" ]; then
    local index_base index_snap index_timeline index_manifest
    index_base="$(read_index_field "${index_file}" base_id)" || { fail_upload "published index unreadable"; }
    index_snap="$(read_index_field "${index_file}" base_snapshot_id)" || { fail_upload "published index unreadable"; }
    index_timeline="$(read_index_field "${index_file}" timeline)" || { fail_upload "published index unreadable"; }
    index_manifest="$(read_index_field "${index_file}" manifest_snapshot_id)" || { fail_upload "published index unreadable"; }
    if [ "${index_base}" != "${published_base_id}" ] || [ -z "${index_snap}" ]; then
      fail_upload "published index base mismatch"
    fi
    if [ -n "${db_base_snap}" ] && [ "${index_snap}" != "${db_base_snap}" ]; then
      fail_upload "published index base_snapshot_id mismatch"
    fi
    if [ -n "${db_manifest_snap}" ] && [ -n "${index_manifest}" ] && [ "${index_manifest}" != "${db_manifest_snap}" ]; then
      fail_upload "published index manifest_snapshot_id mismatch"
    fi
    old_base_snap="${index_snap}"
    old_timeline="${index_timeline}"
  elif [ "${has_candidate}" -eq 0 ] && [ "${published_base_id}" = "${BASE_ID}" ] && [ -n "${cand_base_snap}" ]; then
    old_base_snap="${cand_base_snap}"
    old_timeline="${cand_timeline}"
  else
    fail_upload "published index missing for base=${published_base_id}"
  fi

  local ctrl_timeline
  ctrl_timeline=$(pg_controldata "${old_base_dir}" 2>/dev/null | awk -F: '/Latest checkpoint.s TimeLineID/{gsub(/ /,"",$2);print $2}' || true)
  if ! [[ "${ctrl_timeline}" =~ ^[0-9]+$ ]]; then
    fail_upload "base timeline unavailable"
  fi
  if [ -n "${old_timeline}" ]; then
    if ! [[ "${old_timeline}" =~ ^[0-9]+$ ]] || [ "${old_timeline}" != "${ctrl_timeline}" ]; then
      fail_upload "old chain index timeline mismatch"
    fi
  else
    old_timeline="${ctrl_timeline}"
  fi
  if [ -n "${db_timeline}" ] && [ "${db_timeline}" != "${old_timeline}" ]; then
    fail_upload "old chain db timeline mismatch"
  fi

  old_base_bytes="$(resolve_base_bytes "${published_base_id}" "")"
  if ! prepare_chain_manifest "${published_base_id}" "${old_base_snap}" "${old_timeline}" "old"; then
    fail_upload "${CHAIN_BUILD_ERR:-old chain manifest build failed}"
  fi
  if ! publish_built_manifest "${published_base_id}" "${old_base_snap}" "${old_timeline}" "${old_base_bytes}" "${BUILT_WAL_SNAP}" "${BUILT_WAL_BYTES}" "${BUILT_MANIFEST_FILE}" "${BUILT_MANIFEST_SNAP}" 0 ""; then
    fail_upload "${PUBLISH_ERR:-old chain publish failed}"
  fi
}

case "${STREAM}" in
  base) upload_base ;;
  wal) upload_wal ;;
  all) upload_base; upload_wal ;;
  *) echo "unknown stream ${STREAM}" >&2; exit 2 ;;
esac
