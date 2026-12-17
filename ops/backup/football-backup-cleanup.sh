#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
: "${FOOTBALL_BACKUP_ROOT:?FOOTBALL_BACKUP_ROOT required}"
: "${FOOTBALL_DATABASE_URL:?FOOTBALL_DATABASE_URL required}"
: "${FOOTBALL_DATABASE_SCHEMA:?FOOTBALL_DATABASE_SCHEMA required}"
: "${BACKUP_CN_ENABLED:=false}"
: "${BACKUP_C_ENABLED:=false}"
LOCK_DIR="${FOOTBALL_BACKUP_ROOT}/.locks"
mkdir -p "${LOCK_DIR}"
exec 8>"${LOCK_DIR}/backup-chain.lock"
SCHEMA="${FOOTBALL_DATABASE_SCHEMA}"
STATUS_SCRIPT="$(cd "$(dirname "$0")" && pwd)/football-backup-status.mjs"
psqlq() { psql "${FOOTBALL_DATABASE_URL}" -X -v ON_ERROR_STOP=1 -Atq "$@"; }
usage_pct() { df --output=pcent "$1" | tail -1 | tr -dc '0-9'; }
write_local_error() {
  local msg="$1"
  local payload
  payload=$(node -e 'const msg=process.argv[1]; process.stdout.write(JSON.stringify({local:{error_stage:"cleanup",last_error:{message:msg}}}))' "${msg}") || return 0
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null 2>&1 || printf '%s cleanup status write failed: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${msg}" >> "${LOCK_DIR}/skips.log"
}
write_local_ok() {
  local payload
  payload=$(node -e 'process.stdout.write(JSON.stringify({local:{error_stage:"cleanup",last_error:null}}))') || return 0
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null 2>&1 || true
}
sync_disabled_target() {
  local target="$1" payload
  payload=$(node -e 'const t=process.argv[1]; process.stdout.write(JSON.stringify({[t]:{error_stage:"cleanup",last_error:null}}))' "${target}") || return 0
  node "${STATUS_SCRIPT}" "${payload}" >/dev/null 2>&1 || true
}
if [ "${BACKUP_CN_ENABLED}" != "true" ]; then sync_disabled_target cn; fi
if [ "${BACKUP_C_ENABLED}" != "true" ]; then sync_disabled_target overseas; fi
if ! flock -x -n 8; then
  msg="cleanup skipped: backup chain lock busy"
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${msg}" >> "${LOCK_DIR}/skips.log"
  write_local_error "${msg}"
  echo "${msg}" >&2
  exit 1
fi
USAGE=$(usage_pct "${FOOTBALL_BACKUP_ROOT}")
[ "${USAGE}" -ge 80 ] && write_local_error "volume >=80%"
KEEP_BASES=" "
KEEP_MARKERS=" "
KEEP_SNAPSHOTS=" "
KEEP_SNAPS_CN=" "
KEEP_SNAPS_OVERSEAS=" "
KEEP_MANIFEST_SNAPS_CN=" "
KEEP_MANIFEST_SNAPS_OVERSEAS=" "
KEEP_MANIFEST_FILES=" "
KEEP_WAL_SEGS=" "
KEEP_HISTORY=" "
PROTECT_ERRORS=""
keep_has() { [[ "$1" == *" $2 "* ]]; }
add_word() {
  local name="$1" word="$2"
  [ -n "${word}" ] || return 0
  case "${name}" in
    bases) keep_has "${KEEP_BASES}" "${word}" || KEEP_BASES="${KEEP_BASES}${word} " ;;
    markers) keep_has "${KEEP_MARKERS}" "${word}" || KEEP_MARKERS="${KEEP_MARKERS}${word} " ;;
    snaps) keep_has "${KEEP_SNAPSHOTS}" "${word}" || KEEP_SNAPSHOTS="${KEEP_SNAPSHOTS}${word} " ;;
    manifests) keep_has "${KEEP_MANIFEST_FILES}" "${word}" || KEEP_MANIFEST_FILES="${KEEP_MANIFEST_FILES}${word} " ;;
    wal) keep_has "${KEEP_WAL_SEGS}" "${word}" || KEEP_WAL_SEGS="${KEEP_WAL_SEGS}${word} " ;;
    history) keep_has "${KEEP_HISTORY}" "${word}" || KEEP_HISTORY="${KEEP_HISTORY}${word} " ;;
  esac
}
add_target_snap() {
  local target="$1" word="$2"
  [ -n "${word}" ] || return 0
  if [ "${target}" = "cn" ]; then
    keep_has "${KEEP_SNAPS_CN}" "${word}" || KEEP_SNAPS_CN="${KEEP_SNAPS_CN}${word} "
  elif [ "${target}" = "overseas" ]; then
    keep_has "${KEEP_SNAPS_OVERSEAS}" "${word}" || KEEP_SNAPS_OVERSEAS="${KEEP_SNAPS_OVERSEAS}${word} "
  fi
}
add_target_manifest_snap() {
  local target="$1" word="$2"
  [ -n "${word}" ] || return 0
  if [ "${target}" = "cn" ]; then
    keep_has "${KEEP_MANIFEST_SNAPS_CN}" "${word}" || KEEP_MANIFEST_SNAPS_CN="${KEEP_MANIFEST_SNAPS_CN}${word} "
  elif [ "${target}" = "overseas" ]; then
    keep_has "${KEEP_MANIFEST_SNAPS_OVERSEAS}" "${word}" || KEEP_MANIFEST_SNAPS_OVERSEAS="${KEEP_MANIFEST_SNAPS_OVERSEAS}${word} "
  fi
}
protect_error() {
  local msg="$1"
  PROTECT_ERRORS="${PROTECT_ERRORS}${msg}; "
  echo "cleanup protect: ${msg}" >&2
}
reset_protection() {
  KEEP_BASES=" "
  KEEP_MARKERS=" "
  KEEP_SNAPSHOTS=" "
  KEEP_SNAPS_CN=" "
  KEEP_SNAPS_OVERSEAS=" "
  KEEP_MANIFEST_SNAPS_CN=" "
  KEEP_MANIFEST_SNAPS_OVERSEAS=" "
  KEEP_MANIFEST_FILES=" "
  KEEP_WAL_SEGS=" "
  KEEP_HISTORY=" "
  PROTECT_ERRORS=""
}

# 查询返回带名 JSON，再用 \x1f 解析，避免空列被空白 IFS 合并。
load_status() {
  local json lines line
  if ! json=$(psqlq -v schema="${SCHEMA}" -f - <<'SQL'
SELECT COALESCE(json_agg(json_build_object(
  'target', s.target,
  'base_id', s.base_id,
  'candidate_base_id', s.candidate_base_id,
  'previous_base_id', s.previous_base_id,
  'published_marker_id', s.published_marker_id,
  'previous_marker_id', s.previous_marker_id,
  'manifest_snapshot_id', s.manifest_snapshot_id,
  'previous_manifest_snapshot_id', s.previous_manifest_snapshot_id,
  'previous_wal_snapshot_id', s.previous_wal_snapshot_id,
  'verified_manifest_snapshot_id', s.verified_manifest_snapshot_id,
  'candidate_base_snapshot_id', s.candidate_base_snapshot_id,
  'base_snapshot_id', s.base_snapshot_id,
  'wal_snapshot_id', s.wal_snapshot_id,
  'verifying_manifest_snapshot_id', s.verifying_manifest_snapshot_id
) ORDER BY s.target)::text, '[]'::text)
FROM :"schema"."backup_status" s
WHERE s.target = 'local' OR s.enabled;
SQL
  ); then
    return 1
  fi
  if ! lines=$(node -e 'const raw=process.argv[1]; let rows; try{rows=JSON.parse(raw)}catch{process.exit(2)} const keys=["target","base_id","candidate_base_id","previous_base_id","published_marker_id","previous_marker_id","manifest_snapshot_id","previous_manifest_snapshot_id","previous_wal_snapshot_id","verified_manifest_snapshot_id","candidate_base_snapshot_id","base_snapshot_id","wal_snapshot_id","verifying_manifest_snapshot_id"]; const pick=(j,k)=>j[k]===undefined||j[k]===null?"":String(j[k]); process.stdout.write(rows.map((r)=>keys.map((k)=>pick(r,k)).join("\u001f")).join("\n"));' "${json}"); then
    protect_error "backup_status json unreadable"
    return 0
  fi
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    local tgt base cand prev pubm prevm man prevman prevwal vman csnap bsnap wsnap verifyman
    IFS=$'\x1f' read -r tgt base cand prev pubm prevm man prevman prevwal vman csnap bsnap wsnap verifyman <<< "${line}"
    add_word bases "${base}"
    add_word bases "${cand}"
    add_word bases "${prev}"
    add_word markers "${pubm}"
    add_word markers "${prevm}"
    add_word snaps "${man}"
    add_word snaps "${prevman}"
    add_word snaps "${prevwal}"
    add_word snaps "${vman}"
    add_word snaps "${csnap}"
    add_word snaps "${bsnap}"
    add_word snaps "${wsnap}"
    add_word snaps "${verifyman}"
    add_target_snap "${tgt}" "${man}"
    add_target_snap "${tgt}" "${prevman}"
    add_target_snap "${tgt}" "${prevwal}"
    add_target_snap "${tgt}" "${vman}"
    add_target_snap "${tgt}" "${csnap}"
    add_target_snap "${tgt}" "${bsnap}"
    add_target_snap "${tgt}" "${wsnap}"
    add_target_snap "${tgt}" "${verifyman}"
    add_target_manifest_snap "${tgt}" "${man}"
    add_target_manifest_snap "${tgt}" "${prevman}"
    add_target_manifest_snap "${tgt}" "${vman}"
    add_target_manifest_snap "${tgt}" "${verifyman}"
  done <<< "${lines}"
  return 0
}

# 最近两个本地校验通过基线及其依赖段。
load_verified_bases() {
  local dir id count=0
  local -a ids=()
  while IFS= read -r dir; do
    [ -n "${dir}" ] || continue
    ids+=("$(basename "${dir}")")
  done < <(for dir in "${FOOTBALL_BACKUP_ROOT}"/base/*/; do
    [ -d "${dir}" ] || continue
    id="$(basename "${dir}")"
    [ -f "${FOOTBALL_BACKUP_ROOT}/config/base-${id}.txt" ] || continue
    if grep -qx 'verified_backup=1' "${FOOTBALL_BACKUP_ROOT}/config/base-${id}.txt"; then printf '%s\n' "${dir}"; fi
  done | LC_ALL=C sort -r)
  if [ "${#ids[@]}" -eq 0 ]; then
    protect_error "no locally verified base; keep all base dirs"
    for dir in "${FOOTBALL_BACKUP_ROOT}"/base/*/; do
      [ -d "${dir}" ] || continue
      add_word bases "$(basename "${dir}")"
    done
    return 0
  fi
  for id in "${ids[@]}"; do
    count=$((count + 1))
    add_word bases "${id}"
    if [ "${count}" -ge 2 ]; then break; fi
  done
  local latest
  latest="$(cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true)"
  add_word bases "${latest}"
  return 0
}

# published-index.json 必须可解析；失败则停止删除。
load_indexes() {
  local idx target index_target
  for idx in "${FOOTBALL_BACKUP_ROOT}"/manifests/*/published-index.json; do
    [ -f "${idx}" ] || continue
    index_target="$(basename "$(dirname "${idx}")")"
    if [ "${index_target}" != "cn" ] && [ "${index_target}" != "overseas" ]; then
      protect_error "published index target mismatch: ${idx}"
      continue
    fi
    add_word manifests "published-index.json"
    local lines line kind value
    if ! lines=$(node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const text=(v)=>v===undefined||v===null?"":String(v); const push=(k,v)=>{const s=text(v); if(s) process.stdout.write(k+"\u001f"+s+"\n")}; push("target", j.target); push("base", j.base_id); push("marker", j.marker_id); push("manifest", j.manifest_file); for (const key of ["base_snapshot_id","wal_snapshot_id","manifest_snapshot_id","previous_base_snapshot_id"]) push("snap", j[key]);' "${idx}"); then
      protect_error "published index unreadable: ${idx}"
      continue
    fi
    local index_target_field=""
    while IFS=$'\x1f' read -r kind value; do
      case "${kind}" in
        target) index_target_field="${value}" ;;
        base) add_word bases "${value}" ;;
        marker) add_word markers "${value}" ;;
        manifest) add_word manifests "${value}" ;;
        snap) add_word snaps "${value}"; add_target_snap "${index_target}" "${value}" ;;
      esac
    done <<< "${lines}"
    if [ -n "${index_target_field}" ] && [ "${index_target_field}" != "${index_target}" ]; then
      protect_error "published index target mismatch: ${idx}"
    fi
  done
}

# 清单必须完整可解析；保留被引用清单、验证引用、最近 7 天本地副本。
load_manifests() {
  local path name dir_target line
  while IFS= read -r path; do
    [ -f "${path}" ] || continue
    name="$(basename "${path}")"
    [ "${name}" = "published-index.json" ] && continue
    dir_target="$(basename "$(dirname "${path}")")"
    if [ "${dir_target}" != "cn" ] && [ "${dir_target}" != "overseas" ]; then
      protect_error "manifest target mismatch: ${path}"
      continue
    fi
    if ! line=$(node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const text=(v)=>v===undefined||v===null?"":String(v); const toList=(v)=>Array.isArray(v)?v.map(String).filter(Boolean):(typeof v==="string"?v.trim().split(/\s+/).filter(Boolean):null); const segs=toList(j.segments); const hist=toList(j.history_files); if(text(j.target)===""||text(j.base_id)===""||text(j.base_snapshot_id)===""||text(j.wal_snapshot_id)===""||segs===null||hist===null||text(j.wal_sha256)===""){process.exit(3)} process.stdout.write([text(j.target),text(j.base_id),text(j.marker_id),text(j.base_snapshot_id),text(j.wal_snapshot_id),segs.join(" "),hist.join(" ")].join("\u001f"));' "${path}" 2>/dev/null); then
      protect_error "manifest unreadable or incomplete: ${path}"
      continue
    fi
    local m_target base_id marker_id snap wal_snap segments history_files
    IFS=$'\x1f' read -r m_target base_id marker_id snap wal_snap segments history_files <<< "${line}"
    if [ "${m_target}" != "${dir_target}" ]; then
      protect_error "manifest target mismatch: ${path}"
      continue
    fi
    local keep=0
    keep_has "${KEEP_BASES}" "${base_id}" && keep=1
    keep_has "${KEEP_MARKERS}" "${marker_id}" && keep=1
    keep_has "${KEEP_SNAPSHOTS}" "${snap}" && keep=1
    keep_has "${KEEP_SNAPSHOTS}" "${wal_snap}" && keep=1
    if [ "${keep}" -eq 0 ]; then
      # 本地副本按 7 天滚动保留，便于同机恢复核对。
      if [ -n "$(find "${path}" -mtime +7 -print 2>/dev/null || true)" ]; then
        continue
      fi
    fi
    add_word manifests "${name}"
    add_word bases "${base_id}"
    add_word snaps "${snap}"
    add_word snaps "${wal_snap}"
    add_target_snap "${dir_target}" "${snap}"
    add_target_snap "${dir_target}" "${wal_snap}"
    local seg hist
    for seg in ${segments}; do
      [[ "${seg}" =~ ^[0-9A-F]{24}$ ]] && add_word wal "${seg}"
    done
    for hist in ${history_files}; do
      [[ "${hist}" =~ ^[0-9A-F]{8}\.history$ ]] && add_word history "${hist}"
    done
  done < <(find "${FOOTBALL_BACKUP_ROOT}/manifests" -type f -name '*.json' ! -name 'published-index.json' ! -path '*/verify-refs/*' 2>/dev/null || true)
}

# 验证中的清单在释放上传锁后仍必须受保护。
load_verify_refs() {
  local ref line
  while IFS= read -r ref; do
    [ -f "${ref}" ] || continue
    if ! line=$(node -e 'const fs=require("fs"); let j; try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const text=(v)=>v===undefined||v===null?"":String(v); if(text(j.manifest_snapshot_id)===""){process.exit(3)} process.stdout.write([text(j.manifest_snapshot_id),text(j.base_snapshot_id),text(j.wal_snapshot_id)].join("\u001f"));' "${ref}" 2>/dev/null); then
      protect_error "verify reference unreadable: ${ref}"
      continue
    fi
    local man base wal ref_target
    IFS=$'\x1f' read -r man base wal <<< "${line}"
    ref_target="$(basename "$(dirname "$(dirname "${ref}")")")"
    add_word snaps "${man}"
    add_word snaps "${base}"
    add_word snaps "${wal}"
    add_target_snap "${ref_target}" "${man}"
    add_target_snap "${ref_target}" "${base}"
    add_target_snap "${ref_target}" "${wal}"
  done < <(find "${FOOTBALL_BACKUP_ROOT}/manifests" -type f -path '*/verify-refs/*.json' 2>/dev/null || true)
}

# 保护集合和发布指针的指纹；删除前复查，避免与 WAL 发布竞态。
protection_stamp() {
  local idx ref
  {
    cat "${FOOTBALL_BACKUP_ROOT}/latest_base_id" 2>/dev/null || true
    for idx in "${FOOTBALL_BACKUP_ROOT}"/manifests/*/published-index.json; do
      [ -f "${idx}" ] || continue
      printf '%s\n' "${idx}"
      sha256sum "${idx}" 2>/dev/null || true
    done
    while IFS= read -r ref; do
      [ -f "${ref}" ] || continue
      printf '%s\n' "${ref}"
      sha256sum "${ref}" 2>/dev/null || true
    done < <(find "${FOOTBALL_BACKUP_ROOT}/manifests" -type f -path '*/verify-refs/*.json' 2>/dev/null || true)
    psqlq -v schema="${SCHEMA}" -f - 2>/dev/null <<'SQL'
SELECT COALESCE(string_agg(s.target || ':' || COALESCE(s.published_marker_id::text,'') || ':' || COALESCE(s.manifest_snapshot_id,'') || ':' || COALESCE(s.base_id,''), '|' ORDER BY s.target), '')
FROM :"schema"."backup_status" s;
SQL
  } | sha256sum | awk '{print $1}'
}

collect_protection() {
  reset_protection
  if ! load_status; then
    protect_error "backup_status query failed"
    return 0
  fi
  load_verified_bases
  load_indexes
  load_manifests
  load_verify_refs
  return 0
}

stamp_ok() {
  local current
  current="$(protection_stamp)" || return 1
  [ "${current}" = "${STAMP_BEFORE}" ]
}
abort_stamp() {
  write_local_error "cleanup aborted: protection changed during delete"
  echo "cleanup aborted: protection changed during delete" >&2
  return 1
}
delete_local() {
  local dir id start oldest="" seg hist name tl min_tl mtime_hit
  STAMP_BEFORE="$(protection_stamp)" || { write_local_error "cleanup aborted: protection stamp failed"; return 1; }
  if [ -n "${PROTECT_ERRORS}" ]; then
    write_local_error "cleanup skipped local deletes: ${PROTECT_ERRORS}"
    echo "cleanup skipped local deletes: ${PROTECT_ERRORS}" >&2
    return 1
  fi
  for dir in "${FOOTBALL_BACKUP_ROOT}"/base/*; do
    [ -d "${dir}" ] || continue
    id="$(basename "${dir}")"
    if keep_has "${KEEP_BASES}" "${id}"; then continue; fi
    rm -rf "${dir}"
    rm -f "${FOOTBALL_BACKUP_ROOT}/config/base-${id}.txt"
  done
  stamp_ok || { abort_stamp; return 1; }
  for id in ${KEEP_BASES}; do
    [ -f "${FOOTBALL_BACKUP_ROOT}/base/${id}/backup_label" ] || continue
    start="$(grep -m1 'START WAL LOCATION:' "${FOOTBALL_BACKUP_ROOT}/base/${id}/backup_label" 2>/dev/null | grep -oE '[0-9A-F]{24}' | head -n 1 || true)"
    [ -n "${start}" ] || continue
    if [ -z "${oldest}" ] || [[ "${start}" < "${oldest}" ]]; then oldest="${start}"; fi
  done
  if [ -n "${oldest}" ]; then
    for dir in wal_receive wal_published; do
      while IFS= read -r seg; do
        [ -n "${seg}" ] || continue
        if [[ "${seg}" < "${oldest}" ]] && ! keep_has "${KEEP_WAL_SEGS}" "${seg}"; then
          rm -f "${FOOTBALL_BACKUP_ROOT}/${dir}/${seg}"
        fi
      done < <(find "${FOOTBALL_BACKUP_ROOT}/${dir}" -maxdepth 1 -type f -printf '%f\n' 2>/dev/null | grep -E '^[0-9A-F]{24}$' | LC_ALL=C sort || true)
    done
    min_tl="${oldest:0:8}"
    for dir in wal_receive wal_published; do
      for hist in "${FOOTBALL_BACKUP_ROOT}/${dir}"/*.history; do
        [ -f "${hist}" ] || continue
        name="$(basename "${hist}")"
        [[ "${name}" =~ ^[0-9A-F]{8}\.history$ ]] || continue
        if keep_has "${KEEP_HISTORY}" "${name}"; then continue; fi
        tl="${name%.history}"
        if [[ "${tl}" < "${min_tl}" ]]; then rm -f "${hist}"; fi
      done
    done
  fi
  stamp_ok || { abort_stamp; return 1; }
  if [ "${KEEP_MARKERS}" != " " ]; then
    for hist in "${FOOTBALL_BACKUP_ROOT}"/markers/*.json; do
      [ -f "${hist}" ] || continue
      id=$(node -e 'try{const j=require(process.argv[1]); process.stdout.write(String(j.marker_id??""))}catch{process.exit(2)}' "${hist}" 2>/dev/null || true)
      if [ -z "${id}" ]; then
        protect_error "marker file unreadable: ${hist}"
        continue
      fi
      keep_has "${KEEP_MARKERS}" "${id}" && continue
      mtime_hit=$(find "${hist}" -mtime +7 -print 2>/dev/null || true)
      [ -n "${mtime_hit}" ] && rm -f "${hist}"
    done
  fi
  while IFS= read -r dir; do
    [ -f "${dir}" ] || continue
    name="$(basename "${dir}")"
    [ "${name}" = "published-index.json" ] && continue
    if keep_has "${KEEP_MANIFEST_FILES}" "${name}"; then continue; fi
    mtime_hit=$(find "${dir}" -mtime +7 -print 2>/dev/null || true)
    [ -n "${mtime_hit}" ] && rm -f "${dir}"
  done < <(find "${FOOTBALL_BACKUP_ROOT}/manifests" -type f -name '*.json' ! -name 'published-index.json' ! -path '*/verify-refs/*' 2>/dev/null || true)
  return 0
}

# 远端按连续 7 天的完整清单及其引用保留；清单缺失/目标不符/引用不全时跳过删除。
prune_target() {
  local target="$1" repo="$2" pw="$3" protect_set="$4" protected_manifests="${5:-}"
  local tmp_snaps tmp_chosen tmp_protect tmp_forget
  tmp_snaps=$(mktemp)
  tmp_chosen=$(mktemp)
  tmp_protect=$(mktemp)
  tmp_forget=$(mktemp)
  if ! RESTIC_PASSWORD_FILE="${pw}" restic -r "${repo}" snapshots --json > "${tmp_snaps}" 2>/dev/null; then
    rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
    write_local_error "restic snapshots failed target=${target}"
    return 1
  fi
  if ! node -e 'const fs=require("fs"); let snaps; try{snaps=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const tag=process.argv[2]+"-manifest"; const extraIds=new Set(String(process.argv[3]||"").trim().split(/\s+/).filter(Boolean)); const byDay=new Map(); for (const s of snaps){ if(!Array.isArray(s.tags)||!s.tags.includes(tag)) continue; const day=String(s.time).slice(0,10); const prev=byDay.get(day); if(!prev||String(prev.time)<String(s.time)) byDay.set(day,s); } const seen=new Set(); const chosen=[]; const pushSnap=(entry, dayLabel)=>{ if(!entry||seen.has(entry.id)) return; seen.add(entry.id); const path=Array.isArray(entry.paths)&&entry.paths.length?entry.paths[0]:""; chosen.push([entry.id, dayLabel, path].join("\u001f")); }; if(byDay.size>0){ const dayList=[...byDay.keys()].sort(); let cursor=dayList[dayList.length-1]; const step=(day)=>{const d=new Date(day+"T00:00:00Z"); d.setUTCDate(d.getUTCDate()-1); return d.toISOString().slice(0,10)}; for(let i=0;i<7;i+=1){ const entry=byDay.get(cursor); cursor=step(cursor); if(!entry) continue; pushSnap(entry, String(entry.time).slice(0,10)); } } for (const s of snaps){ if(!Array.isArray(s.tags)||!s.tags.includes(tag)) continue; if([...extraIds].some((p)=>s.id===p||s.id.startsWith(p)||p.startsWith(s.id))){ pushSnap(s, "protected"); } } process.stdout.write(chosen.join("\n") + (chosen.length ? "\n" : ""));' "${tmp_snaps}" "${target}" "${protected_manifests}" > "${tmp_chosen}"; then
    rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
    write_local_error "restic manifest index unreadable target=${target}"
    return 1
  fi
  # 同时保护最新的独立恢复介质索引快照（${target}-index）。
  local latest_index_snap=""
  latest_index_snap=$(node -e 'const fs=require("fs"); let snaps; try{snaps=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(0)} const tag=process.argv[2]+"-index"; let best=null; for(const s of snaps){ if(Array.isArray(s.tags)&&s.tags.includes(tag)&&(!best||String(best.time)<String(s.time))) best=s; } if(best) process.stdout.write(best.id);' "${tmp_snaps}" "${target}" 2>/dev/null || true)
  if [ -n "${latest_index_snap}" ]; then
    add_word snaps "${latest_index_snap}"
    add_target_snap "${target}" "${latest_index_snap}"
  fi
  local -a chosen_lines=()
  local line
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    chosen_lines+=("${line}")
  done < "${tmp_chosen}"
  if [ "${#chosen_lines[@]}" -eq 0 ]; then
    rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
    write_local_error "restic forget skipped: no complete manifest in repo target=${target}"
    return 1
  fi
  local snap_id _day path dumped refs
  for line in "${chosen_lines[@]}"; do
    IFS=$'\x1f' read -r snap_id _day path <<< "${line}"
    [ -n "${path}" ] || { write_local_error "restic manifest path missing target=${target} snapshot=${snap_id}"; rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"; return 1; }
    if ! dumped=$(RESTIC_PASSWORD_FILE="${pw}" restic -r "${repo}" dump "${snap_id}" "${path}" 2>/dev/null); then
      write_local_error "restic manifest dump failed target=${target} snapshot=${snap_id}"
      rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
      return 1
    fi
    if ! refs=$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let j; try{j=JSON.parse(d)}catch{process.exit(2)} const text=(v)=>v===undefined||v===null?"":String(v); const toList=(v)=>Array.isArray(v)?v:(typeof v==="string"?v.trim().split(/\s+/).filter(Boolean):null); if(text(j.target)===""||text(j.base_id)===""||text(j.base_snapshot_id)===""||text(j.wal_snapshot_id)===""||toList(j.segments)===null||toList(j.history_files)===null){process.exit(3)} process.stdout.write([text(j.target),text(j.base_id),text(j.base_snapshot_id),text(j.wal_snapshot_id)].join("\u001f"));});' <<< "${dumped}"); then
      write_local_error "restic manifest incomplete target=${target} snapshot=${snap_id}"
      rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
      return 1
    fi
    local m_target m_base m_base_snap m_wal_snap
    IFS=$'\x1f' read -r m_target m_base m_base_snap m_wal_snap <<< "${refs}"
    if [ "${m_target}" != "${target}" ]; then
      write_local_error "restic manifest target mismatch target=${target} snapshot=${snap_id}"
      rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
      return 1
    fi
    if ! node -e 'const fs=require("fs"); const want=process.argv.slice(2); let snaps; try{snaps=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const ids=new Set(snaps.map((s)=>s.id)); for (const id of want){ if(!ids.has(id)) process.exit(3); }' "${tmp_snaps}" "${m_base_snap}" "${m_wal_snap}" "${snap_id}"; then
      write_local_error "restic manifest references incomplete target=${target} snapshot=${snap_id}"
      rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
      return 1
    fi
    add_word snaps "${snap_id}"
    add_word snaps "${m_base_snap}"
    add_word snaps "${m_wal_snap}"
    add_word bases "${m_base}"
    add_target_snap "${target}" "${snap_id}"
    add_target_snap "${target}" "${m_base_snap}"
    add_target_snap "${target}" "${m_wal_snap}"
  done
  {
    printf '%s\n' "${protect_set}" | tr ' ' '\n'
    printf '%s\n' "${KEEP_SNAPSHOTS}" | tr ' ' '\n'
  } | sed '/^$/d' > "${tmp_protect}"
  if ! node -e 'const fs=require("fs"); let snaps; try{snaps=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{process.exit(2)} const protect=new Set(fs.readFileSync(process.argv[2],"utf8").split("\n").map((s)=>s.trim()).filter(Boolean)); const keep=(id)=>[...protect].some((p)=>id===p||id.startsWith(p)||p.startsWith(id)); const forget=snaps.filter((s)=>!keep(s.id)).map((s)=>s.id); process.stdout.write(forget.join("\n") + (forget.length ? "\n" : ""));' "${tmp_snaps}" "${tmp_protect}" > "${tmp_forget}"; then
    write_local_error "restic forget plan failed target=${target}"
    rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
    return 1
  fi
  local -a batch=()
  local id forget_failed=0
  while IFS= read -r id; do
    [ -n "${id}" ] || continue
    batch+=("${id}")
    if [ "${#batch[@]}" -ge 50 ]; then
      if ! RESTIC_PASSWORD_FILE="${pw}" restic -r "${repo}" forget "${batch[@]}" >/dev/null 2>&1; then
        write_local_error "restic forget failed target=${target}"
        forget_failed=1
        break
      fi
      FORGET_DID=1
      batch=()
    fi
  done < "${tmp_forget}"
  if [ "${forget_failed}" -eq 1 ]; then
    rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
    return 1
  fi
  if [ "${#batch[@]}" -gt 0 ]; then
    if ! RESTIC_PASSWORD_FILE="${pw}" restic -r "${repo}" forget "${batch[@]}" >/dev/null 2>&1; then
      write_local_error "restic forget failed target=${target}"
      rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
      return 1
    fi
    FORGET_DID=1
  fi
  rm -f "${tmp_snaps}" "${tmp_chosen}" "${tmp_protect}" "${tmp_forget}"
  if [ "${FORGET_DID:-0}" -eq 1 ]; then
    if ! RESTIC_PASSWORD_FILE="${pw}" restic -r "${repo}" prune >/dev/null 2>&1; then
      write_local_error "restic prune failed target=${target}"
      return 1
    fi
  fi
  return 0
}

collect_protection
if [ -n "${PROTECT_ERRORS}" ]; then
  write_local_error "cleanup skipped restic: ${PROTECT_ERRORS}"
  echo "cleanup skipped restic: ${PROTECT_ERRORS}" >&2
fi
if [ -z "${PROTECT_ERRORS}" ]; then
  if ! delete_local; then
    write_local_error "cleanup local delete failed"
    exit 1
  fi
fi
RESTIC_FAIL=0
for target in cn overseas; do
  if [ "${target}" = cn ]; then
    enabled="${BACKUP_CN_ENABLED}"; repo="${BACKUP_CN_RESTIC_REPO:-}"; pw="${BACKUP_CN_RESTIC_PASSWORD_FILE:-}"; protect="${KEEP_SNAPS_CN}"
  else
    enabled="${BACKUP_C_ENABLED}"; repo="${BACKUP_C_RESTIC_REPO:-}"; pw="${BACKUP_C_RESTIC_PASSWORD_FILE:-}"; protect="${KEEP_SNAPS_OVERSEAS}"
  fi
  if [ "${enabled}" != "true" ] || [ -z "${repo}" ] || [ -z "${pw}" ]; then
    continue
  fi
  if [ -n "${PROTECT_ERRORS}" ]; then
    RESTIC_FAIL=1
    continue
  fi
  # 删除前在锁下复查保护集合。
  collect_protection
  if [ -n "${PROTECT_ERRORS}" ]; then
    write_local_error "cleanup skipped restic target=${target}: ${PROTECT_ERRORS}"
    RESTIC_FAIL=1
    continue
  fi
  if [ "${target}" = cn ]; then protect="${KEEP_SNAPS_CN}"; pmanifests="${KEEP_MANIFEST_SNAPS_CN}"; else protect="${KEEP_SNAPS_OVERSEAS}"; pmanifests="${KEEP_MANIFEST_SNAPS_OVERSEAS}"; fi
  if [ "${protect}" = " " ]; then
    write_local_error "restic forget skipped: protect snapshot set empty target=${target}"
    RESTIC_FAIL=1
    continue
  fi
  FORGET_DID=0
  if ! prune_target "${target}" "${repo}" "${pw}" "${protect}" "${pmanifests}"; then
    RESTIC_FAIL=1
    continue
  fi
done
if [ "${RESTIC_FAIL}" -eq 0 ] && [ -z "${PROTECT_ERRORS}" ] && [ "${USAGE}" -lt 80 ]; then
  write_local_ok
fi
[ "${RESTIC_FAIL}" -eq 0 ] || exit 1
[ -z "${PROTECT_ERRORS}" ] || exit 1
