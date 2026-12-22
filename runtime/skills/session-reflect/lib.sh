#!/usr/bin/env bash
# Shared helpers for session-reflect, sourced by reflect.sh.

set -euo pipefail

if [[ -n "${_REFLECT_LIB_SOURCED:-}" ]]; then return 0; fi
_REFLECT_LIB_SOURCED=1

: "${REFLECT_ROOT:=$HOME/.claude/reflections}"
# The live-session handoff tree. Kept apart from $REFLECT_ROOT, whose reflections
# are about ended sessions, and out of ~/.claude, which belongs to the CLI.
: "${CLAUDE_SESSIONS_DIR:=$HOME/.local/state/claude-self-compact}"

# Session dirs and manifests are built from REFLECT_ROOT. A relative value anchors
# them in the process cwd, usually a project checkout, whose content could then
# fabricate that state.
if [[ "$REFLECT_ROOT" != /* ]]; then
  echo "reflect: REFLECT_ROOT='$REFLECT_ROOT' is not an absolute path. Everything this system trusts lives under it and must be outside every repo; a relative value re-anchors it to the process cwd (here: '$PWD'), which is typically a project checkout. Refusing to run — set an absolute REFLECT_ROOT." >&2
  exit 2
fi

# A mode stuck at `started` longer than this is a crashed run (reboot, SIGKILL) and
# may run again: about 6x the longest budget, so a slow API call is not reaped. The
# reaper examines at most REFLECT_REAP_MAX_PER_RUN manifests per run. Both are
# clamped once reflect_clamp_positive_int is defined.
REFLECT_STALE_STARTED_SECONDS_DEFAULT=600
REFLECT_REAP_MAX_PER_RUN_DEFAULT=200
: "${REFLECT_STALE_STARTED_SECONDS:=$REFLECT_STALE_STARTED_SECONDS_DEFAULT}"
: "${REFLECT_REAP_MAX_PER_RUN:=$REFLECT_REAP_MAX_PER_RUN_DEFAULT}"

# Claude Code SIGKILLs a command hook's process group after 60s, a cap settings.json
# cannot raise, and a killed hook leaves its manifest at `started`. So in precompact,
# the only mode that runs inside the hook, `timeout -k grace budget` must end first:
# budget + kill grace + reserve (startup, jq, the last manifest write) <= cap. The
# detached modes are off the hook clock.
: "${REFLECT_HOOK_CAP_SECONDS:=60}"
: "${REFLECT_KILL_GRACE_SECONDS:=10}"
: "${REFLECT_BUDGET_RESERVE_SECONDS:=5}"
: "${REFLECT_BUDGET_PRECOMPACT:=40}"
: "${REFLECT_BUDGET_SESSIONEND:=90}"
: "${REFLECT_BUDGET_SUBAGENTSTOP:=40}"
: "${REFLECT_BUDGET_MISSION:=60}"

# A second call after the primary, both detached, so not carved out of the primary's
# budget. Its prompt is bounded by REFLECT_FALLBACK_TAIL_CAP_BYTES.
: "${REFLECT_BUDGET_SESSIONEND_FALLBACK:=90}"

# Only precompact is checked against the cap. An override that breaks it is clamped
# and logged rather than refused, so a mis-set variable does not stop reflection; a
# non-positive or non-numeric one falls back to the default.
REFLECT_BUDGET_PRECOMPACT_DEFAULT=40

# reflect_max_sync_budget — largest budget a synchronous mode may use.
reflect_max_sync_budget() {
  local m=$(( REFLECT_HOOK_CAP_SECONDS - REFLECT_KILL_GRACE_SECONDS - REFLECT_BUDGET_RESERVE_SECONDS ))
  (( m < 1 )) && m=1
  printf '%s' "$m"
}

# Runs at source time, so the dispatcher, the worker and `--budgets` see one value.
reflect_enforce_sync_budget_cap() {
  local max
  max="$(reflect_max_sync_budget)"
  if [[ ! "$REFLECT_BUDGET_PRECOMPACT" =~ ^[0-9]+$ ]] || (( REFLECT_BUDGET_PRECOMPACT < 1 )); then
    echo "reflect: REFLECT_BUDGET_PRECOMPACT='$REFLECT_BUDGET_PRECOMPACT' is not a positive integer; RESET to the shipped default ${REFLECT_BUDGET_PRECOMPACT_DEFAULT}s" >&2
    REFLECT_BUDGET_PRECOMPACT="$REFLECT_BUDGET_PRECOMPACT_DEFAULT"
  fi
  if (( REFLECT_BUDGET_PRECOMPACT > max )); then
    echo "reflect: REFLECT_BUDGET_PRECOMPACT=${REFLECT_BUDGET_PRECOMPACT}s + grace ${REFLECT_KILL_GRACE_SECONDS}s + reserve ${REFLECT_BUDGET_RESERVE_SECONDS}s exceeds the HARD ${REFLECT_HOOK_CAP_SECONDS}s hook cap; CLAMPED to ${max}s so the internal timeout still wins the race against the external SIGKILL" >&2
    REFLECT_BUDGET_PRECOMPACT="$max"
  fi
}
reflect_enforce_sync_budget_cap

# reflect_budget_for <mode> — effective timeout budget in seconds.
reflect_budget_for() {
  case "${1:-}" in
    precompact)   printf '%s' "$REFLECT_BUDGET_PRECOMPACT" ;;
    sessionend)   printf '%s' "$REFLECT_BUDGET_SESSIONEND" ;;
    subagentstop) printf '%s' "$REFLECT_BUDGET_SUBAGENTSTOP" ;;
    mission)      printf '%s' "$REFLECT_BUDGET_MISSION" ;;
    *)            printf '%s' "$REFLECT_BUDGET_SUBAGENTSTOP" ;;
  esac
}

# reflect_clamp_positive_int <VAR_NAME> <default>
# An empty or non-numeric value reads as 0 in `(( ))`, so it is reset to the default
# with a stderr line. The regex runs before any arithmetic, and `10#` forces base 10:
# bash reads `08` as octal and aborts. The base-10 value is written back, since `08`
# also breaks later arithmetic and `jq --argjson`.
reflect_clamp_positive_int() {
  local name="${1:-}" def="${2:-}" cur="${!1:-}"
  if [[ ! "$cur" =~ ^[0-9]+$ ]]; then
    echo "reflect: $name='$cur' is not a positive integer; RESET to the shipped default $def" >&2
    printf -v "$name" '%s' "$def"
    return 0
  fi
  cur=$(( 10#$cur ))
  if (( cur < 1 )); then
    echo "reflect: $name='${!1}' is not a positive integer; RESET to the shipped default $def" >&2
    printf -v "$name" '%s' "$def"
    return 0
  fi
  printf -v "$name" '%s' "$cur"
}

reflect_clamp_positive_int REFLECT_STALE_STARTED_SECONDS "$REFLECT_STALE_STARTED_SECONDS_DEFAULT"
reflect_clamp_positive_int REFLECT_REAP_MAX_PER_RUN "$REFLECT_REAP_MAX_PER_RUN_DEFAULT"

# `--resume --fork-session` replays the whole session into the model's window, and a
# session larger than the window auto-compacts mid-call and times out. The threshold
# is window tokens x transcript bytes per token; the ratio is rounded down so a
# borderline session is still resumed, which is what keeps the prompt cache. Raise
# the window for a 1M-token model.
REFLECT_RESUME_MODEL_WINDOW_TOKENS_DEFAULT=200000
REFLECT_TRANSCRIPT_BYTES_PER_TOKEN_DEFAULT=6
: "${REFLECT_RESUME_MODEL_WINDOW_TOKENS:=$REFLECT_RESUME_MODEL_WINDOW_TOKENS_DEFAULT}"
: "${REFLECT_TRANSCRIPT_BYTES_PER_TOKEN:=$REFLECT_TRANSCRIPT_BYTES_PER_TOKEN_DEFAULT}"
reflect_clamp_positive_int REFLECT_RESUME_MODEL_WINDOW_TOKENS "$REFLECT_RESUME_MODEL_WINDOW_TOKENS_DEFAULT"
reflect_clamp_positive_int REFLECT_TRANSCRIPT_BYTES_PER_TOKEN "$REFLECT_TRANSCRIPT_BYTES_PER_TOKEN_DEFAULT"
: "${REFLECT_RESUME_MAX_TRANSCRIPT_BYTES:=$(( REFLECT_RESUME_MODEL_WINDOW_TOKENS * REFLECT_TRANSCRIPT_BYTES_PER_TOKEN ))}"
reflect_clamp_positive_int REFLECT_RESUME_MAX_TRANSCRIPT_BYTES \
  "$(( REFLECT_RESUME_MODEL_WINDOW_TOKENS * REFLECT_TRANSCRIPT_BYTES_PER_TOKEN ))"

# Caps on transcript text inlined into a prompt. A prompt the model cannot read within
# the budget produces nothing, and transcripts are attacker-influenced. Counted in
# characters: a budget guard, not a security boundary. REFLECT_EXCERPT_BYTES bounds
# every quoted excerpt: tool_result bodies, the envelope `result`, raw_excerpt.
REFLECT_AGENT_TRANSCRIPT_CAP_BYTES_DEFAULT=24576
REFLECT_FALLBACK_TAIL_CAP_BYTES_DEFAULT=49152
REFLECT_HANDOFF_CAP_BYTES_DEFAULT=8192
REFLECT_EXCERPT_BYTES_DEFAULT=200
: "${REFLECT_AGENT_TRANSCRIPT_CAP_BYTES:=$REFLECT_AGENT_TRANSCRIPT_CAP_BYTES_DEFAULT}"
: "${REFLECT_FALLBACK_TAIL_CAP_BYTES:=$REFLECT_FALLBACK_TAIL_CAP_BYTES_DEFAULT}"
: "${REFLECT_HANDOFF_CAP_BYTES:=$REFLECT_HANDOFF_CAP_BYTES_DEFAULT}"
: "${REFLECT_EXCERPT_BYTES:=$REFLECT_EXCERPT_BYTES_DEFAULT}"
reflect_clamp_positive_int REFLECT_AGENT_TRANSCRIPT_CAP_BYTES "$REFLECT_AGENT_TRANSCRIPT_CAP_BYTES_DEFAULT"
reflect_clamp_positive_int REFLECT_FALLBACK_TAIL_CAP_BYTES "$REFLECT_FALLBACK_TAIL_CAP_BYTES_DEFAULT"
reflect_clamp_positive_int REFLECT_HANDOFF_CAP_BYTES "$REFLECT_HANDOFF_CAP_BYTES_DEFAULT"
reflect_clamp_positive_int REFLECT_EXCERPT_BYTES "$REFLECT_EXCERPT_BYTES_DEFAULT"

# A resumed sid can carry a handoff from much earlier work; older than this, it is
# not offered to the model as this session's state.
REFLECT_HANDOFF_MAX_AGE_SECONDS_DEFAULT=86400
: "${REFLECT_HANDOFF_MAX_AGE_SECONDS:=$REFLECT_HANDOFF_MAX_AGE_SECONDS_DEFAULT}"
reflect_clamp_positive_int REFLECT_HANDOFF_MAX_AGE_SECONDS "$REFLECT_HANDOFF_MAX_AGE_SECONDS_DEFAULT"

# Truthy: 1, true, yes, on, in any case.
reflect_truthy() {
  local v="${1:-}"
  # tr, not ${v,,}, which bash 3 lacks.
  case "$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

ensure_reflect_root_writable() {
  if ! mkdir -p "$REFLECT_ROOT" 2>/dev/null; then
    echo "reflect: cannot create REFLECT_ROOT=$REFLECT_ROOT" >&2
    return 1
  fi
  if [[ ! -w "$REFLECT_ROOT" ]]; then
    echo "reflect: REFLECT_ROOT=$REFLECT_ROOT is not writable" >&2
    return 1
  fi
  return 0
}

# Empty is invalid; callers special-case an optional PARENT_SID.
is_valid_sid() {
  local s="${1:-}"
  [[ -n "$s" ]] || return 1
  [[ "$s" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || return 1
  # A leading dot would admit `.`, `..` and hidden names.
  [[ "$s" =~ ^\. ]] && return 1
  return 0
}

reflect_now() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

# paths_for_session <sid> [parent_sid] — prints session_dir, final_path,
# manifest_path, checkpoint_dir (and subagent_dir with a parent) as `name=value`
# lines for eval. Values are %q-quoted because REFLECT_ROOT is user-set; callers
# validate the sids. A parent nests the session under sessions/<parent>/subagents/<sid>/.
paths_for_session() {
  local sid="$1"
  local parent="${2:-}"
  local base
  if [[ -n "$parent" && "$parent" != "$sid" ]]; then
    base="$REFLECT_ROOT/sessions/$parent/subagents/$sid"
    printf 'subagent_dir=%q\n' "$REFLECT_ROOT/sessions/$parent/subagents"
  else
    base="$REFLECT_ROOT/sessions/$sid"
  fi
  printf 'session_dir=%q\n'    "$base"
  printf 'final_path=%q\n'     "$base/final.json"
  printf 'manifest_path=%q\n'  "$base/manifest.json"
  printf 'checkpoint_dir=%q\n' "$base/checkpoints"
}

ensure_session_dirs() {
  local sid="$1" parent="${2:-}"
  # shellcheck disable=SC2034  # these are not unused, they are the CONTAINER for
  # the eval below: paths_for_session emits all five names, and as locals they cannot
  # overwrite the caller's own manifest_path.
  local session_dir final_path manifest_path checkpoint_dir subagent_dir
  eval "$(paths_for_session "$sid" "$parent")"
  mkdir -p "$session_dir" "$checkpoint_dir"
}

# write_manifest <path> <session_id> <mode> <status> [extra-json]
# Merges into the existing manifest. State is kept per mode, so one mode's transient
# `started` cannot hide another's completion:
#   { session_id, parent_session_id, hook_event_name, source_transcript,
#     modes: { <mode>: { status, started_at, completed_at, final_complete,
#                        last_checkpoint_at, ...extras } } }
write_manifest() {
  local mpath="$1" sid="$2" mode="$3" status="$4" extra="${5:-{\}}"
  local now
  now="$(reflect_now)"

  local base_dir
  base_dir="$(dirname -- "$mpath")"
  mkdir -p "$base_dir"

  # Two modes can read-modify-write the manifest at once, and the second mv would erase
  # the first mode's update, so the whole section holds <manifest>.write.lock. Blocking:
  # writes take milliseconds and must not be dropped. Nothing inside takes another lock,
  # so a caller holding one cannot deadlock. The subshell releases fd 8 on exit.
  local write_lock="${mpath}.write.lock"
  : > "$write_lock" 2>/dev/null || true
  (
    exec 8>"$write_lock" || exit 1
    # Bounded, so a stuck holder shows up as an error instead of a hang.
    if ! flock -w 30 8; then
      echo "write_manifest: could not acquire $write_lock within 30s" >&2
      exit 1
    fi

    local existing='{}'
    if [[ -f "$mpath" ]]; then
      if ! existing="$(jq -c '.' "$mpath" 2>/dev/null)"; then
        existing='{}'
      fi
    fi

    local terminal=false
    case "$status" in
      complete|timeout|error|skipped|skipped_duplicate) terminal=true ;;
    esac

    # final_complete latches forever and makes is_already_complete skip the mode, so only
    # run-once modes set it. precompact and mission run many times per session.
    local final_complete=false
    case "$status:$mode" in
      complete:sessionend|complete:subagentstop)
        final_complete=true
        ;;
    esac

    local last_checkpoint_at_json='null'
    if [[ "$status" == "complete" && "$mode" == "precompact" ]]; then
      last_checkpoint_at_json="\"$now\""
    fi

    local completed_at_json='null'
    if [[ "$terminal" == "true" ]]; then
      completed_at_json="\"$now\""
    fi

    # Session-wide fields are hoisted out of $extra to the top level; the rest of $extra
    # goes under this mode. Other modes are kept verbatim. started_at is set once, and
    # final_complete never goes back to false.
    local merged
    merged="$(jq -c \
      --arg sid "$sid" \
      --arg mode "$mode" \
      --arg status "$status" \
      --arg now "$now" \
      --argjson completed_at "$completed_at_json" \
      --argjson final_complete "$final_complete" \
      --argjson last_checkpoint_at "$last_checkpoint_at_json" \
      --argjson extra "$extra" \
      '. as $prev
       | ($prev.modes // {}) as $prev_modes
       | ($prev_modes[$mode] // {}) as $prev_mode
       | ($prev_mode.started_at // $now) as $started
       | ($prev_mode.final_complete // false) as $prev_final_complete
       | ($prev_mode.last_checkpoint_at // null) as $prev_last_cp
       # Session-shared fields to hoist out of $extra to top level.
       | ($extra.source_transcript // $prev.source_transcript // null) as $tp
       | ($extra.hook_event_name   // $prev.hook_event_name   // null) as $ev
       | ($extra.parent_session_id // $prev.parent_session_id // null) as $psid
       # Mode-scoped extras: everything in $extra minus the hoisted keys.
       | ($extra | del(.source_transcript, .hook_event_name, .parent_session_id)) as $mode_extras
       | ($prev
          + {
              session_id:        $sid,
              parent_session_id: $psid,
              hook_event_name:   $ev,
              source_transcript: $tp,
              modes: ($prev_modes + {
                ($mode): ($prev_mode + $mode_extras + {
                  status: $status,
                  started_at: $started,
                  completed_at: (if $completed_at != null then $completed_at else ($prev_mode.completed_at // null) end),
                  final_complete: ($prev_final_complete or $final_complete),
                  last_checkpoint_at: (if $last_checkpoint_at != null then $last_checkpoint_at else $prev_last_cp end)
                })
              })
            })' <<<"$existing")"

    local tmp
    tmp="$(mktemp -p "$base_dir" ".manifest-XXXXXX")"
    printf '%s\n' "$merged" > "$tmp"
    mv "$tmp" "$mpath"
  ) || return $?
}

# is_already_complete <manifest_path> <mode> — 0 (skip) when the mode is
# final_complete, or `started` and younger than REFLECT_STALE_STARTED_SECONDS, i.e.
# another worker is probably running. REFLECT_FORCE overrides.
is_already_complete() {
  local mpath="$1" mode="${2:-}"
  if [[ -z "$mode" ]]; then
    echo "is_already_complete: mode argument is required" >&2
    return 2
  fi
  if reflect_truthy "${REFLECT_FORCE:-}"; then
    return 1
  fi
  [[ -f "$mpath" ]] || return 1
  if jq -e --arg m "$mode" '.modes[$m].final_complete == true' "$mpath" >/dev/null 2>&1; then
    return 0
  fi
  local status started_at started_epoch now_epoch age
  status="$(jq -r --arg m "$mode" '.modes[$m].status // ""' "$mpath" 2>/dev/null || echo '')"
  if [[ "$status" == "started" ]]; then
    started_at="$(jq -r --arg m "$mode" '.modes[$m].started_at // ""' "$mpath" 2>/dev/null || echo '')"
    if [[ -n "$started_at" ]]; then
      started_epoch="$(date -d "$started_at" +%s 2>/dev/null || echo '')"
      # An unparseable started_at counts as in flight, not as ancient: reaping it would
      # start a duplicate worker on every dispatch. Zero and negative epochs are valid old
      # timestamps and age normally. The regex runs first because `(( ))` reads junk as 0.
      if [[ -z "$started_epoch" || ! "$started_epoch" =~ ^-?[0-9]+$ ]]; then
        echo "reflect: manifest has unparseable started_at='$started_at' (mode=$mode path=$mpath) — refusing to reap; delete manifest.json to reset" >&2
        return 0
      fi
      now_epoch="$(date -u +%s)"
      age=$(( now_epoch - started_epoch ))
      if (( age > REFLECT_STALE_STARTED_SECONDS )); then
        return 1  # stale — treat as not-complete, permit re-run
      fi
    fi
    return 0
  fi
  return 1
}

# reflect_can_systemd_run — 0 when `systemd-run --user` can queue a transient unit.
# `setsid nohup … &` stays in the parent's cgroup, and Claude Code's cgroup is killed
# seconds after SessionEnd, taking a detached worker with it; a transient unit has its
# own cgroup. Without a user manager (cron, ssh, containers) or with
# REFLECT_NO_SYSTEMD_RUN=1, callers fall back to setsid.
reflect_can_systemd_run() {
  if reflect_truthy "${REFLECT_NO_SYSTEMD_RUN:-}"; then
    return 1
  fi
  command -v systemd-run >/dev/null 2>&1 || return 1
  systemctl --user is-active default.target >/dev/null 2>&1 || return 1
  # Probed: with default.target active the bus can still be unreachable from here.
  systemd-run --user --collect --no-block \
    --unit="reflect-probe-$$-${RANDOM}" -- true >/dev/null 2>&1 || return 1
  return 0
}

# reap_stale_started [skip_manifest_path] — turns every `started` mode older than
# REFLECT_STALE_STARTED_SECONDS into a terminal `error` and prints how many. A worker
# killed by SIGKILL, reboot or OOM never writes its own status, and nothing else would
# run it again. Candidates are prefiltered by manifest mtime and capped at
# REFLECT_REAP_MAX_PER_RUN. Detached workers only: precompact runs against the hook cap.
reap_stale_started() {
  local skip="${1:-}"
  local limit="${REFLECT_REAP_MAX_PER_RUN:-200}"
  local threshold="$REFLECT_STALE_STARTED_SECONDS"
  local sessions_root="$REFLECT_ROOT/sessions"
  local reaped=0
  if [[ ! -d "$sessions_root" ]]; then
    printf '%s' 0
    return 0
  fi
  # -mmin counts whole minutes; round up so nothing younger than the threshold is reaped.
  local mmin=$(( (threshold + 59) / 60 ))
  (( mmin < 1 )) && mmin=1

  local now_epoch
  now_epoch="$(date -u +%s)"

  local seen=0 f
  while IFS= read -r f; do
    (( seen >= limit )) && break
    seen=$(( seen + 1 ))
    [[ -n "$skip" && "$f" == "$skip" ]] && continue
    [[ -f "$f" ]] || continue

    local sid
    sid="$(jq -r '.session_id // ""' "$f" 2>/dev/null || true)"
    if ! is_valid_sid "$sid"; then
      sid="$(basename -- "$(dirname -- "$f")")"
      is_valid_sid "$sid" || continue
    fi

    local mode started_at
    while IFS=$'\t' read -r mode started_at; do
      [[ -n "$mode" ]] || continue
      # An unparseable started_at falls back to the manifest mtime, which find already
      # showed is old enough, so a bad timestamp cannot keep a mode `started` forever.
      local age_source="started_at" started_epoch age
      started_epoch="$(date -d "$started_at" +%s 2>/dev/null || echo '')"
      if [[ -z "$started_epoch" || ! "$started_epoch" =~ ^-?[0-9]+$ ]]; then
        started_epoch="$(stat -c '%Y' "$f" 2>/dev/null || echo '')"
        age_source="manifest_mtime"
        [[ "$started_epoch" =~ ^-?[0-9]+$ ]] || continue
      fi
      age=$(( now_epoch - started_epoch ))
      (( age > threshold )) || continue
      write_manifest "$f" "$sid" "$mode" "error" \
        "$(jq -cn --arg reason "orphaned_started_reaped" \
             --arg src "$age_source" \
             --argjson age "$age" \
             --argjson thr "$threshold" \
             '{reason:$reason,orphan_age_seconds:$age,
               orphan_age_source:$src,stale_threshold_seconds:$thr}')" \
        || continue
      reaped=$(( reaped + 1 ))
    done < <(jq -r '(.modes // {}) | to_entries[]
                    | select(.value.status == "started")
                    | select((.value.final_complete // false) == false)
                    | "\(.key)\t\(.value.started_at // "")"' "$f" 2>/dev/null || true)
  done < <(find "$sessions_root" -mindepth 2 -maxdepth 4 -type f \
             -name manifest.json -mmin "+$mmin" 2>/dev/null || true)

  printf '%s' "$reaped"
}

# Retention for reflect_artifact_gc. A constant, unlike the env knobs above.
REFLECT_ARTIFACT_RETENTION_DAYS=14

# reflect_artifact_gc — removes diagnostic files older than the bound; prints the
# count. Detached workers only, like reap_stale_started. Never fatal. Regular files
# at depth 1 only: the name check below misses a REFLECT_LOG_DIR set to a parent of
# REFLECT_ROOT, and a recursive sweep from there would delete old reflections.
reflect_artifact_gc() {
  local mmin=$(( REFLECT_ARTIFACT_RETENTION_DAYS * 1440 ))
  local removed=0 d f
  local -a dirs=(
    "$REFLECT_ROOT/skipped-recursions"
    "$REFLECT_ROOT/skipped-pipeline"
    "$REFLECT_ROOT/malformed"
    "${REFLECT_LOG_DIR:-$REFLECT_ROOT/logs}"
  )
  for d in "${dirs[@]}"; do
    [[ -d "$d" ]] || continue
    # REFLECT_LOG_DIR is operator-set: refuse REFLECT_ROOT and sessions/ by name.
    case "$d" in
      "$REFLECT_ROOT"|"$REFLECT_ROOT/"|"$REFLECT_ROOT/sessions"|"$REFLECT_ROOT/sessions/"*)
        echo "reflect: refusing to garbage-collect '$d' — that is REFLECT_ROOT itself or inside sessions/, which holds the reflections. Check REFLECT_LOG_DIR." >&2
        continue
        ;;
    esac
    while IFS= read -r f; do
      [[ -n "$f" ]] || continue
      rm -f -- "$f" 2>/dev/null && removed=$(( removed + 1 ))
    done < <(find "$d" -mindepth 1 -maxdepth 1 -type f -mmin "+$mmin" 2>/dev/null || true)
  done
  printf '%s' "$removed"
}

# The authoritative mission handoff lives outside every repo (mission_handoff_path).
# tasks/mission.<sid>.md and the tasks/mission.md symlink are human copies that no
# automation reads, so a planted or edited copy needs no defence. What remains here
# for them: a stamp that marks files we wrote, so mission_gc deletes only its own,
# and pointer hygiene, so a machine write never lands on a path a human owns.

# Line-1 stamp on the handoff and the human copy. It marks authorship only, for
# mission_gc and the --mission-copies allowlist. NOT A STALENESS SIGNAL: idle-handoff.sh
# decides that from git. Strict, so the orchestrator's own
# `<!-- written-against: repo=… -->` comment never matches.
REFLECT_MISSION_STAMP_RE='^<!-- written-against: sha=([A-Za-z0-9]+|none) ts=[0-9]+ sid=([A-Za-z0-9._-]+) -->$'

# The older stamp without sid=, still found in regular tasks/mission.md files written
# before the pointer existed. Admitted only by mission_pointer_is_our_write, so such
# a file is subtracted from the freshness gate instead of reading as a change on every
# tick. Never a GC delete rail.
REFLECT_MISSION_STAMP_LEGACY_RE='^<!-- written-against: sha=([A-Za-z0-9]+|none) ts=[0-9]+ -->$'

# Human-copy basenames look exactly like this.
REFLECT_MISSION_COPY_RE='^mission\.([A-Za-z0-9._-]+)\.md$'

# Copies older than this are collected even if their session dir exists. Clamped,
# since an empty value would read as 0 and make every copy stale.
REFLECT_MISSION_RETENTION_DAYS_DEFAULT=30
: "${REFLECT_MISSION_RETENTION_DAYS:=$REFLECT_MISSION_RETENTION_DAYS_DEFAULT}"
reflect_clamp_positive_int REFLECT_MISSION_RETENTION_DAYS "$REFLECT_MISSION_RETENTION_DAYS_DEFAULT"

# mission_has_our_stamp <file> — 0 when line 1 is our stamp, sid included.
mission_has_our_stamp() {
  local f="${1:-}" first=""
  [[ -f "$f" ]] || return 1
  IFS= read -r first < "$f" 2>/dev/null || true
  [[ "$first" =~ $REFLECT_MISSION_STAMP_RE ]]
}

# mission_has_our_legacy_stamp <file> — 0 when line 1 is the stamp without sid=.
# Never a GC delete rail.
mission_has_our_legacy_stamp() {
  local f="${1:-}" first=""
  [[ -f "$f" ]] || return 1
  IFS= read -r first < "$f" 2>/dev/null || true
  [[ "$first" =~ $REFLECT_MISSION_STAMP_LEGACY_RE ]]
}

# The handoff sits alone in its own leaf directory because that directory is the
# unattended fork's write grant (idle-handoff.sh passes it as --add-dir). Anything
# placed there becomes fork-writable. The cwd sidecar decides which project a handoff
# runs in, so it lives one level up, outside the grant:
#   $CLAUDE_SESSIONS_DIR/<sid>/handoff/mission.md   fork-writable, alone
#   $CLAUDE_SESSIONS_DIR/<sid>/cwd                  read by mission_resolve_handoff
# New per-session files go in <sid>/, never in handoff/; tests/smoke.sh checks this.
mission_session_dir()      { printf '%s' "$CLAUDE_SESSIONS_DIR/${1:-}"; }
mission_handoff_dir()      { printf '%s' "$CLAUDE_SESSIONS_DIR/${1:-}/handoff"; }
mission_handoff_path()     { printf '%s' "$CLAUDE_SESSIONS_DIR/${1:-}/handoff/mission.md"; }
mission_handoff_cwd_path() { printf '%s' "$CLAUDE_SESSIONS_DIR/${1:-}/cwd"; }

# mission_project_root <dir> — the project a handoff is filed under: the git
# toplevel of <dir>, or <dir> itself outside git. Mission mode records it and
# mission_resolve_handoff looks it up, so a session in repo/pkg, its PostCompact
# handoff and the idle timer (which lifts to the toplevel) all name one project.
mission_project_root() {
  local top
  top="$(timeout 5 git -C "$1" rev-parse --show-toplevel 2>/dev/null)" || top=""
  printf '%s' "${top:-$1}"
}

# mission_resolve_handoff <project_dir> [sid] — prints the newest handoff whose cwd
# sidecar names this project (both mapped through mission_project_root), or returns 1.
# With <sid>, only that session's handoff is a candidate, so a newer one from another
# session cannot shadow it. Every input is outside every repo; the cwd sidecar is also
# outside the fork's write grant. Depth is pinned to <sid>/handoff/mission.md, since
# the fork could create handoff/handoff/mission.md with a planted handoff/cwd beside it.
mission_resolve_handoff() {
  local want="${1:-}" want_sid="${2:-}"
  if [[ -z "$want" ]]; then
    echo "reflect: mission handoff resolution needs a project cwd" >&2
    return 1
  fi
  want="$(mission_project_root "$want")"
  local sessions_root="$CLAUDE_SESSIONS_DIR"
  if [[ ! -d "$sessions_root" ]]; then
    echo "reflect: no sessions root at $sessions_root — no mission handoff can exist yet" >&2
    return 1
  fi
  local f grant_dir session_dir_ sid cwdfile rec seen=0
  while IFS= read -r f; do
    [[ -n "$f" && -f "$f" ]] || continue
    grant_dir="$(dirname -- "$f")"
    [[ "$(basename -- "$grant_dir")" == "handoff" ]] || continue
    session_dir_="$(dirname -- "$grant_dir")"
    sid="$(basename -- "$session_dir_")"
    is_valid_sid "$sid" || continue
    [[ -z "$want_sid" || "$sid" == "$want_sid" ]] || continue
    # The sidecar is read from the session dir, never from the grant.
    cwdfile="$session_dir_/cwd"
    [[ -f "$cwdfile" ]] || continue
    seen=$(( seen + 1 ))
    rec=""
    IFS= read -r rec < "$cwdfile" 2>/dev/null || true
    # Older sidecars can name a subdirectory of the project.
    [[ "$rec" == "$want" ]] \
      || [[ "$rec" == "$want"/* && "$(mission_project_root "$rec")" == "$want" ]] \
      || continue
    echo "reflect: mission handoff resolved (newest for this project, out of repo) -> $f" >&2
    printf '%s' "$f"
    return 0
  done < <(find "$sessions_root" -mindepth 3 -maxdepth 3 -type f -name mission.md \
             -path '*/handoff/mission.md' \
             -printf '%T@\t%p\n' 2>/dev/null | sort -rn | cut -f2- || true)
  echo "reflect: no mission handoff under $sessions_root/${want_sid:-*}/handoff/mission.md records cwd='$want' ($seen candidate handoff(s) examined). Nothing in the project tree is consulted: tasks/mission*.md are human copies, never a read source." >&2
  return 1
}

mission_is_our_copy_name() {
  local b="${1:-}"
  [[ "$b" =~ $REFLECT_MISSION_COPY_RE ]] || return 1
  is_valid_sid "${BASH_REMATCH[1]}"
}

# mission_pointer_is_ours <pointer_path> — 0 when it is a symlink to one of our copy
# basenames in the same directory. Compares the target string, so a dangling pointer
# still counts and can be repaired.
mission_pointer_is_ours() {
  local p="${1:-}"
  [[ -L "$p" ]] || return 1
  local target
  target="$(readlink -- "$p" 2>/dev/null || true)"
  [[ -n "$target" ]] || return 1
  # A target with a directory part is not ours.
  [[ "$target" == "$(basename -- "$target")" ]] || return 1
  mission_is_our_copy_name "$target"
}

# mission_pointer_is_our_write <pointer_path> — 0 when tasks/mission.md is our
# symlink or a regular file with either of our stamps. For the freshness allowlist
# only: pointer installation still refuses anything but our symlink, because
# excluding a file from a git check is harmless and overwriting one is not.
mission_pointer_is_our_write() {
  local p="${1:-}"
  if mission_pointer_is_ours "$p"; then return 0; fi
  # A rejected symlink gets no second chance through the stamp: following it would let
  # a link to any stamped file claim the pointer.
  if [[ -L "$p" ]]; then return 1; fi
  [[ -f "$p" ]] || return 1
  if mission_has_our_stamp "$p"; then return 0; fi
  mission_has_our_legacy_stamp "$p"
}

# mission_install_pointer <tasks_dir> <copy_basename> — points tasks/mission.md at the
# copy by renaming a temp symlink over it, so a reader never sees it missing. `mv -T`
# keeps a symlink to a directory from being taken as the destination directory.
mission_install_pointer() {
  local dir="${1:-}" copy="${2:-}"
  local pointer="$dir/mission.md"
  local tmp
  tmp="$(mktemp -u -p "$dir" ".mission-ptr-XXXXXX")" || return 1
  ln -sfn -- "$copy" "$tmp" 2>/dev/null || return 1
  if ! mv -Tf -- "$tmp" "$pointer" 2>/dev/null; then
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  return 0
}

# mission_gc <tasks_dir> [keep_basename...] — deletes human copies whose session dir
# is gone or that are older than REFLECT_MISSION_RETENTION_DAYS, except the pointer
# target and the kept names; prints the count. A file must be named
# mission.<valid-sid>.md and carry our stamp: `notes` is a valid sid, so the name
# alone would match a hand-written mission.notes.md.
mission_gc() {
  local dir="${1:-}"
  shift || true
  local -a keep=( "$@" )
  local removed=0
  [[ -d "$dir" ]] || { printf '%s' 0; return 0; }

  local pointer="$dir/mission.md"
  if [[ -L "$pointer" ]]; then
    local ptgt
    ptgt="$(readlink -- "$pointer" 2>/dev/null || true)"
    [[ -n "$ptgt" ]] && keep+=( "$(basename -- "$ptgt")" )
  fi

  local now_epoch max_age f b sid mt age k skip
  now_epoch="$(date -u +%s)"
  max_age=$(( REFLECT_MISSION_RETENTION_DAYS * 86400 ))

  for f in "$dir"/mission.*.md; do
    [[ -f "$f" ]] || continue
    b="$(basename -- "$f")"
    mission_is_our_copy_name "$b" || continue
    mission_has_our_stamp "$f" || continue
    skip=0
    for k in ${keep[@]+"${keep[@]}"}; do
      [[ "$b" == "$k" ]] && { skip=1; break; }
    done
    (( skip )) && continue
    [[ "$b" =~ $REFLECT_MISSION_COPY_RE ]] || continue
    sid="${BASH_REMATCH[1]}"
    mt="$(stat -c '%Y' "$f" 2>/dev/null || echo "$now_epoch")"
    [[ "$mt" =~ ^-?[0-9]+$ ]] || mt="$now_epoch"
    age=$(( now_epoch - mt ))
    if [[ -d "$REFLECT_ROOT/sessions/$sid" ]] && (( age <= max_age )); then
      continue
    fi
    rm -f -- "$f" 2>/dev/null && removed=$(( removed + 1 ))
  done
  printf '%s' "$removed"
}

# Transcript extracts for prompts where a session cannot be resumed: subagent
# transcripts and the sessionend fallback. The output is untrusted text, passed only
# as prompt content to a `--tools ""` subprocess whose reply is schema-normalised.

# reflect_file_size <path> — size in bytes, or 0 for anything unreadable.
reflect_file_size() {
  local f="${1:-}" n=""
  [[ -f "$f" ]] || { printf '0'; return 0; }
  n="$(stat -c '%s' "$f" 2>/dev/null || echo '')"
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  printf '%s' "$n"
}

# reflect_resume_config_dir <transcript> — the CLAUDE_CONFIG_DIR a `--resume` of this
# transcript needs, or nothing when the current one holds it. `--resume` searches only
# its own <root>/projects/ (all projects, so the cwd does not matter). Set only on a
# mismatch: exporting the default root moves the global .claude.json into it.
reflect_resume_config_dir() {
  local tp="${1:-}" project_dir root
  project_dir="$(dirname -- "$tp")"
  [[ "$(basename -- "$(dirname -- "$project_dir")")" == projects ]] || return 0
  root="$(dirname -- "$(dirname -- "$project_dir")")"
  [[ "$(realpath -m -- "$root")" == "$(realpath -m -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}")" ]] && return 0
  printf '%s' "$root"
}

reflect_transcript_client() {
  local path="${1:-}" codex_sessions path_real root_real
  codex_sessions="${CODEX_HOME:-$HOME/.codex}/sessions"
  path_real="$(realpath -- "$path" 2>/dev/null || true)"
  root_real="$(realpath -m -- "$codex_sessions" 2>/dev/null || true)"
  if [[ -n "$path_real" && -n "$root_real" && "$path_real" == "$root_real"/* ]]; then
    printf 'codex'
  else
    printf 'claude'
  fi
}

# reflect_jsonl_to_text [claude|codex] — stdin: transcript JSONL; stdout: one
# `role: body` paragraph per message with legible content. Thinking blocks and tool
# inputs are dropped and tool_result bodies cut to REFLECT_EXCERPT_BYTES. Malformed
# lines are expected (a live file's last line, a slice's cut edge): `fromjson?` drops
# them, and non-object content is stringified, since `.type` on a string aborts jq.
reflect_jsonl_to_text() {
  local client="${1:-claude}"
  jq -R -r --arg client "$client" --argjson excerpt "$REFLECT_EXCERPT_BYTES" '
    def codex_text_parts:
      if type == "string" then [.]
      elif type == "array" then
        [ .[]
          | if type == "string" then .
            elif type == "object" and
                 (.type == "input_text" or .type == "output_text" or .type == "text")
            then ((.text // "") | tostring)
            else empty end ]
      else [] end;
    (fromjson? // empty) as $e
    | if $client == "codex" then
        select($e.type == "response_item")
        | ($e.payload // {}) as $p
        | if $p.type == "message" and
             ($p.role == "user" or $p.role == "assistant") then
            (($p.role // "?") | tostring) as $role
            | (($p.content | codex_text_parts)
               | map(select(. != "")) | join("\n")) as $body
            | select($body != "")
            | $role + ": " + $body
          elif $p.type == "function_call" then
            "assistant: [tool_use " + (($p.name // "?") | tostring) + "]"
          elif $p.type == "function_call_output" then
            (($p.output | codex_text_parts)
               | map(select(. != "")) | join("\n") | .[0:$excerpt]) as $body
            | select($body != "")
            | "tool: [tool_result " + $body + "]"
          else empty end
      else
        ($e.message // {}) as $m
        | ((($m | if type == "object" then .role else null end) // $e.type // "?") | tostring) as $role
        | ($m | if type == "object" then .content else null end) as $c
        | ( if ($c | type) == "string" then [$c]
            elif ($c | type) == "array" then
              [ $c[]
                | if type == "object" then
                    ( if .type == "text" then ((.text // "") | tostring)
                      elif .type == "tool_use" then ("[tool_use " + ((.name // "?") | tostring) + "]")
                      elif .type == "tool_result" then
                        ("[tool_result " + (((.content // "") | tostring)[0:$excerpt]) + "]")
                      else "" end )
                  else tostring end ]
            else [] end ) as $parts
        | ($parts | map(select(. != null and . != "")) | join("\n")) as $body
        | select($body != "")
        | $role + ": " + $body
      end
  ' 2>/dev/null || true
}

# reflect_transcript_extract <path> <cap_chars> [head|tail] — a capped, legible extract.
# The file is sliced to 4x the cap before jq, so the cost follows the cap rather than
# the transcript. The slice's cut edge line is dropped and truncation is announced to
# the model. Always exits 0: a failed extract thins the prompt, never kills the worker.
reflect_transcript_extract() {
  local path="${1:-}" cap="${2:-0}" side="${3:-tail}"
  local out="" sliced="" raw_slice="" size raw_cap client
  if [[ -f "$path" && -r "$path" ]] && [[ "$cap" =~ ^[0-9]+$ ]] && (( cap > 0 )); then
    client="$(reflect_transcript_client "$path")"
    size="$(reflect_file_size "$path")"
    raw_cap=$(( cap * 4 ))
    # The window before the edge line is dropped, for the raw fallback when that leaves nothing.
    if (( size > raw_cap )); then
      if [[ "$side" == "head" ]]; then
        raw_slice="$(head -c "$raw_cap" -- "$path" 2>/dev/null || true)"
        sliced="$(printf '%s' "$raw_slice" | head -n -1 || true)"
      else
        raw_slice="$(tail -c "$raw_cap" -- "$path" 2>/dev/null || true)"
        sliced="$(printf '%s' "$raw_slice" | tail -n +2 || true)"
      fi
    else
      raw_slice="$(cat -- "$path" 2>/dev/null || true)"
      sliced="$raw_slice"
    fi
    if [[ -n "$sliced" ]]; then
      out="$(printf '%s\n' "$sliced" | reflect_jsonl_to_text "$client" || true)"
    fi
    # When one JSONL line is bigger than the window, dropping the cut edge leaves nothing
    # and the model would be told the transcript is unreadable, so send the raw bytes.
    # None of reflect_jsonl_to_text's filtering has run on them; the cap bounds them.
    if [[ "$client" != "codex" && -z "$out" && -n "$raw_slice" ]]; then
      local raw
      if (( ${#raw_slice} > cap )); then
        if [[ "$side" == "head" ]]; then
          raw="${raw_slice:0:$cap}"
        else
          raw="${raw_slice: -$cap}"
        fi
      else
        raw="$raw_slice"
      fi
      out="[Note: transcript lines too large to parse as JSONL; raw excerpt follows.]"$'\n'"$raw"
      # `out` is already capped and carries its own note; the truncation branch would add a second.
      printf '%s' "$out"
      return 0
    fi
    if (( ${#out} > cap )); then
      if [[ "$side" == "head" ]]; then
        out="${out:0:$cap}"$'\n'"[Note: extract truncated at $cap characters; the rest of the run is not shown.]"
      else
        out="[Note: showing only the NEWEST $cap characters of this transcript; earlier turns are elided.]"$'\n'"${out: -$cap}"
      fi
    fi
  fi
  printf '%s' "$out"
}

# reflect_handoff_block <sid> — this session's handoff if fresh, capped; else empty.
# Another hook writes it, so missing, stale, unreadable and empty all give "".
reflect_handoff_block() {
  local sid="${1:-}" f body mt age now
  is_valid_sid "$sid" || { printf ''; return 0; }
  f="$(mission_handoff_path "$sid")"
  [[ -f "$f" && -r "$f" ]] || { printf ''; return 0; }
  mt="$(stat -c '%Y' "$f" 2>/dev/null || echo '')"
  [[ "$mt" =~ ^-?[0-9]+$ ]] || { printf ''; return 0; }
  now="$(date -u +%s)"
  age=$(( now - mt ))
  (( age <= REFLECT_HANDOFF_MAX_AGE_SECONDS )) || { printf ''; return 0; }
  body="$(cat -- "$f" 2>/dev/null || true)"
  [[ -n "$body" ]] || { printf ''; return 0; }
  if (( ${#body} > REFLECT_HANDOFF_CAP_BYTES )); then
    body="${body:0:$REFLECT_HANDOFF_CAP_BYTES}"$'\n'"[Note: handoff truncated at $REFLECT_HANDOFF_CAP_BYTES characters.]"
  fi
  printf '%s' "$body"
}

# reflect_envelope_failure_json <envelope> — compact JSON of what an
# `--output-format json` envelope says about its failure, for the manifest. On failure
# paths the envelope can be empty, truncated or not JSON, so every access is guarded
# and non-JSON input yields an excerpt. Always returns 0.
reflect_envelope_failure_json() {
  local env_json="${1:-}" out=""
  if [[ -z "$env_json" ]]; then
    printf '%s' '{}'
    return 0
  fi
  out="$(jq -c --argjson n "$REFLECT_EXCERPT_BYTES" '
      if type == "object" then
        { is_error:          (.is_error // null),
          api_error_status:  (.api_error_status // null),
          envelope_subtype:  (.subtype // null),
          result_excerpt:    (if (.result | type) == "string" then (.result[0:$n]) else null end) }
        | with_entries(select(.value != null))
      else {} end' <<<"$env_json" 2>/dev/null || true)"
  if [[ -z "$out" ]]; then
    # Not JSON: quote it, since a usage error and no output are different diagnoses.
    out="$(jq -cn --arg x "${env_json:0:$REFLECT_EXCERPT_BYTES}" \
            '{envelope_unparseable:true, envelope_excerpt:$x}' 2>/dev/null || printf '{}')"
  fi
  printf '%s' "$out"
}
