#!/usr/bin/env bash
# session-reflect hook dispatcher: reflect.sh {precompact|sessionend|subagentstop|mission}
# with the hook payload JSON on stdin. Modes, env and flags: reflect.sh --help.
# In a SubagentStop payload `session_id` is the parent session; the subagent is
# `agent_id`, with its transcript at `agent_transcript_path`.

set -euo pipefail
umask 077

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "session-reflect: Linux only (uses GNU date/mktemp/stat)" >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib.sh"

: "${REFLECT_MODEL:=haiku}"
: "${REFLECT_ROOT:=$HOME/.claude/reflections}"
: "${REFLECT_LOG_DIR:=$REFLECT_ROOT/logs}"

ARG1="${1:-}"
ARG2="${2:-}"
ARG3="${3:-}"

# The reflection's own `claude -p` fires the same global hooks, so its SessionEnd
# would dispatch again, forever. The worker sets REFLECT_SUBPROCESS=1 on that child,
# and here it only leaves a marker and exits 0, before the mode check so even a bad
# mode no-ops. _REFLECT_INTERNAL does not reach the child; it only gates --worker.
if reflect_truthy "${REFLECT_SUBPROCESS:-}"; then
  # Best effort: stdin may be missing or invalid, and nothing here may fail.
  : "${REFLECT_ROOT:=$HOME/.claude/reflections}"
  _rec_dir="$REFLECT_ROOT/skipped-recursions"
  mkdir -p "$_rec_dir" 2>/dev/null || true
  _child_sid=""
  if [[ ! -t 0 ]]; then
    _rec_payload="$(cat 2>/dev/null || true)"
    if [[ -n "$_rec_payload" ]]; then
      _child_sid="$(printf '%s' "$_rec_payload" \
        | jq -r '.session_id // ""' 2>/dev/null || true)"
    fi
  fi
  _parent_sid="${REFLECT_PARENT_SID:-unknown}"
  # Both sids reach a file path, the parent's from the environment: replace invalid ones.
  if ! is_valid_sid "$_parent_sid"; then
    _parent_sid="unknown_bad_sid"
  fi
  if [[ -n "$_child_sid" ]] && ! is_valid_sid "$_child_sid"; then
    _child_sid="unknown_bad_sid"
  fi
  # The mode too, since the allow-list has not run yet.
  _rec_mode="${ARG1:-nomode}"
  case "$_rec_mode" in
    precompact|sessionend|subagentstop|mission) ;;
    *) _rec_mode="nomode_invalid" ;;
  esac
  # mktemp: one claude exit fires several hooks in the same second with identical
  # names, so a fixed name would keep one marker per burst. The time prefix keeps `ls`
  # chronological.
  _rec_file="$(mktemp -p "$_rec_dir" \
    "$(date -u +%Y%m%dT%H%M%SZ)-${_parent_sid}-${_child_sid:-unknown}-${_rec_mode}-XXXX.json" \
    2>/dev/null || true)"
  # No file (mktemp failed) skips the write; the exit 0 is what matters.
  if [[ -n "$_rec_file" ]]; then
    jq -n \
      --arg status "skipped_recursion" \
      --arg parent_sid "$_parent_sid" \
      --arg child_sid "$_child_sid" \
      --arg hook_event "${ARG1:-}" \
      --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      '{status:$status, parent_sid:$parent_sid, child_sid:$child_sid, hook_event:$hook_event, seen_at:$now}' \
      > "$_rec_file" 2>/dev/null || true
  fi
  exit 0
fi

# "(default: …)" uses the *_DEFAULT constant from lib.sh where one exists: the live
# variable would show an exported override as the default.
if [[ "$ARG1" == "--help" || "$ARG1" == "-h" ]]; then
  cat <<EOF
reflect.sh — session-reflect hook dispatcher

Usage: reflect.sh {precompact|sessionend|subagentstop|mission}
       (reads Claude Code hook payload JSON from stdin)

Env:
  REFLECT_MODEL                    Model alias/id (default: haiku)
  REFLECT_ROOT                     Artifact root (default: \$HOME/.claude/reflections)
  REFLECT_LOG_DIR                  Worker logs   (default: \$REFLECT_ROOT/logs)
  REFLECT_FORCE                    1|true|yes|on -> bypass idempotency guard
  REFLECT_STALE_STARTED_SECONDS    Reap stuck status=started manifests older
                                   than this many seconds (default: 600).
  REFLECT_ASYNC                    mission mode only: detach the worker instead
                                   of running it synchronously.
  REFLECT_NO_SYSTEMD_RUN           1|true|yes|on -> never use systemd-run for
                                   detached workers; force the setsid fallback.
  REFLECT_BUDGET_<MODE>            Override a mode's timeout budget in seconds
                                   (PRECOMPACT/SESSIONEND/SUBAGENTSTOP/MISSION).
  REFLECT_REAP_MAX_PER_RUN         Max manifests the orphan reaper examines per
                                   detached-worker run (default: 200).
  REFLECT_BUDGET_SESSIONEND_FALLBACK
                                   Budget for the no-resume sessionend fallback
                                   (default: ${REFLECT_BUDGET_SESSIONEND_FALLBACK}s). Its own, not carved
                                   out of the primary's.
  REFLECT_RESUME_MAX_TRANSCRIPT_BYTES
                                   Transcript size above which the fork-resume is
                                   skipped as doomed and sessionend goes straight
                                   to the fallback (default: $(( REFLECT_RESUME_MODEL_WINDOW_TOKENS_DEFAULT * REFLECT_TRANSCRIPT_BYTES_PER_TOKEN_DEFAULT )),
                                   derived from REFLECT_RESUME_MODEL_WINDOW_TOKENS
                                   x REFLECT_TRANSCRIPT_BYTES_PER_TOKEN).
  REFLECT_AGENT_TRANSCRIPT_CAP_BYTES
                                   Cap on the agent-transcript extract inlined into
                                   a subagentstop prompt (default: ${REFLECT_AGENT_TRANSCRIPT_CAP_BYTES_DEFAULT}).
  REFLECT_FALLBACK_TAIL_CAP_BYTES  Cap on the transcript tail inlined into a
                                   sessionend fallback prompt (default: ${REFLECT_FALLBACK_TAIL_CAP_BYTES_DEFAULT}).
  REFLECT_HANDOFF_CAP_BYTES        Cap on the session handoff inlined into a
                                   fallback prompt (default: ${REFLECT_HANDOFF_CAP_BYTES_DEFAULT}).
  REFLECT_HANDOFF_MAX_AGE_SECONDS  Age past which that handoff is not offered to the
                                   model as this session's state (default: ${REFLECT_HANDOFF_MAX_AGE_SECONDS_DEFAULT}).
  REFLECT_EXCERPT_BYTES            Length of every quoted excerpt: tool_result
                                   bodies, envelope \`result\`, unparseable replies
                                   (default: ${REFLECT_EXCERPT_BYTES_DEFAULT}).
  _REFLECT_INTERNAL                Sentinel required to enter --worker re-entry path

Modes:
  precompact    synchronous, ${REFLECT_BUDGET_PRECOMPACT}s budget, numbered checkpoint under checkpoints/
  sessionend    detached worker, ${REFLECT_BUDGET_SESSIONEND}s internal budget, writes final.json
  subagentstop  detached worker, ${REFLECT_BUDGET_SUBAGENTSTOP}s internal budget, nests under
                sessions/<payload session_id>/subagents/<payload agent_id>/
  mission       synchronous (detached with REFLECT_ASYNC=1), ${REFLECT_BUDGET_MISSION}s budget,
                writes \$CLAUDE_SESSIONS_DIR/<sid>/handoff/mission.md (markdown)

Introspection:
  --budgets           print the effective timeout budgets + hook-cap arithmetic
  --mission-path DIR [SID]
                      resolve the AUTHORITATIVE mission handoff for project DIR:
                      \$CLAUDE_SESSIONS_DIR/<sid>/handoff/mission.md, out of
                      repo, or nothing (exit 1). Never looks inside DIR.
                      With SID, only that session's handoff is a candidate.

Mission artifact layout:
  \$CLAUDE_SESSIONS_DIR/<sid>/handoff/mission.md
                                            AUTHORITATIVE handoff (out of repo).
                                            Its directory is the ONLY thing the
                                            unattended resume fork may write, so
                                            nothing else is kept in there.
  \$CLAUDE_SESSIONS_DIR/<sid>/cwd            which project it is for. One level up,
                                            outside that write grant, because
                                            resolution reads it.
  tasks/mission.<sid>.md                    human-readable copy; no automation
                                            reads it
  tasks/mission.md                          human convenience symlink to the copy
  Anything other than a symlink of ours at tasks/mission.md is left byte-identical
  and the refusal is recorded in the manifest.
  Retention (COPIES only): REFLECT_MISSION_RETENTION_DAYS (default 30); a copy is
  also collected once reflections/sessions/<sid>/ is gone. The pointer target is
  always kept.

Diagnostic retention (not settable — a constant in lib.sh):
  skipped-recursions/, skipped-pipeline/, malformed/ and \$REFLECT_LOG_DIR are swept by every DETACHED
  worker; regular files older than REFLECT_ARTIFACT_RETENTION_DAYS
  (${REFLECT_ARTIFACT_RETENTION_DAYS}) are removed. sessions/ is never swept.

See README.md at ~/.claude/skills/session-reflect/README.md
EOF
  exit 0
fi

# --mission-path <project_dir> [sid]: prints the authoritative handoff
# (mission_resolve_handoff) or exits 1. Read-only, and it never looks in the project
# tree, whose tasks/ copies are for humans. An accessor for the human copy would need
# its own flag.
if [[ "$ARG1" == "--mission-path" ]]; then
  _mp_project_cwd="${ARG2:-}"
  if [[ -z "$_mp_project_cwd" || ! -d "$_mp_project_cwd" ]]; then
    echo "reflect.sh --mission-path: need an existing project dir (got '$_mp_project_cwd')" >&2
    exit 2
  fi
  if _mp_resolved="$(mission_resolve_handoff "$_mp_project_cwd" "$ARG3")"; then
    printf '%s\n' "$_mp_resolved"
    exit 0
  fi
  exit 1
fi

# --mission-copies <project_dir>: prints, relative to the project, every tasks/ file
# this code wrote: mission.<valid-sid>.md copies with our stamp, and tasks/mission.md
# when mission_pointer_is_our_write says so. idle-handoff.sh turns them into
# `:(exclude)` pathspecs so its freshness gate ignores our writes; nothing opens them.
# A name glob would also hide human files like mission.notes.md, and a forged stamp
# can only hide a file nothing reads.
if [[ "$ARG1" == "--mission-copies" ]]; then
  _mc_project_cwd="${ARG2:-}"
  if [[ -z "$_mc_project_cwd" || ! -d "$_mc_project_cwd" ]]; then
    echo "reflect.sh --mission-copies: need an existing project dir (got '$_mc_project_cwd')" >&2
    exit 2
  fi
  _mc_emit_if_ours() {
    local rel="$1" f="$_mc_project_cwd/$1"
    if [[ "${rel##*/}" == mission.md ]]; then
      if mission_pointer_is_our_write "$f"; then printf '%s\n' "$rel"; fi
      return 0
    fi
    # Copies are never symlinks; -f also drops directories.
    if [[ ! -L "$f" && -f "$f" ]] && mission_is_our_copy_name "${rel##*/}" \
       && mission_has_our_stamp "$f"; then
      printf '%s\n' "$rel"
    fi
    return 0
  }
  # No tasks/ dir is an empty answer, not an error: only a failure makes the caller
  # more conservative.
  if [[ -d "$_mc_project_cwd/tasks" ]]; then
    _mc_emit_if_ours tasks/mission.md
    shopt -s nullglob
    for _mc_f in "$_mc_project_cwd"/tasks/mission.*.md; do
      _mc_emit_if_ours "tasks/${_mc_f##*/}"
    done
    shopt -u nullglob
  fi
  # Older copies can sit in a subdirectory's tasks/. Only files git lists; a git
  # failure lists none, the conservative direction.
  while IFS= read -r -d '' _mc_rel; do
    [[ "$_mc_rel" == tasks/* && "${_mc_rel#tasks/}" != */* ]] || _mc_emit_if_ours "$_mc_rel"
  done < <(git -C "$_mc_project_cwd" ls-files -z --cached --others --exclude-standard \
             -- ':(glob)**/tasks/mission.md' ':(glob)**/tasks/mission.*.md' 2>/dev/null)
  exit 0
fi

# Lets tests check the shipped budgets against the hook cap without waiting out a timeout.
if [[ "$ARG1" == "--budgets" ]]; then
  jq -n \
    --argjson cap "$REFLECT_HOOK_CAP_SECONDS" \
    --argjson grace "$REFLECT_KILL_GRACE_SECONDS" \
    --argjson reserve "$REFLECT_BUDGET_RESERVE_SECONDS" \
    --argjson maxsync "$(reflect_max_sync_budget)" \
    --argjson precompact "$(reflect_budget_for precompact)" \
    --argjson sessionend "$(reflect_budget_for sessionend)" \
    --argjson subagentstop "$(reflect_budget_for subagentstop)" \
    --argjson mission "$(reflect_budget_for mission)" \
    '{hook_cap_seconds:$cap,
      kill_grace_seconds:$grace,
      reserve_seconds:$reserve,
      max_synchronous_budget_seconds:$maxsync,
      budgets:{precompact:$precompact,sessionend:$sessionend,
               subagentstop:$subagentstop,mission:$mission},
      synchronous_modes:["precompact"],
      precompact_worst_case_seconds:($precompact + $grace + $reserve)}'
  exit 0
fi

# --worker <mode>: the detached worker, started by the dispatcher with its state in
# the environment. No stdin and no idempotency check, which the dispatcher did.
# _REFLECT_INTERNAL refuses outside callers, who would bypass the payload guards.
if [[ "$ARG1" == "--worker" ]]; then
  if [[ "${_REFLECT_INTERNAL:-0}" != "1" ]]; then
    echo "reflect.sh: --worker is an internal re-entry mode; refuse external invocation" >&2
    exit 2
  fi
  MODE="$ARG2"
  : "${SESSION_ID:?worker missing SESSION_ID}"
  : "${TRANSCRIPT_PATH:?worker missing TRANSCRIPT_PATH}"
  : "${manifest_path:?worker missing manifest_path}"
  # Optional: a transient unit's environment holds only what was passed, and `set -u`
  # would kill the worker after it paid for the model call.
  : "${PARENT_SID:=}"
  : "${HOOK_EVENT:=}"
  : "${CWD:=}"
  : "${TRIGGER:=}"
  : "${TRANSCRIPT_CLIENT:=claude}"
  # subagentstop only.
  : "${AGENT_ID:=}"
  : "${AGENT_TYPE:=}"
  : "${PARENT_TRANSCRIPT:=}"
  # Re-validated: these become paths.
  if ! is_valid_sid "$SESSION_ID"; then
    echo "reflect.sh: worker refuses invalid SESSION_ID" >&2
    exit 2
  fi
  if [[ -n "${PARENT_SID:-}" ]] && ! is_valid_sid "$PARENT_SID"; then
    echo "reflect.sh: worker refuses invalid PARENT_SID" >&2
    exit 2
  fi

  # The worker takes the per-mode lock itself (a transient unit inherits no fds) and
  # holds it through the claude call and the final mv, so a second worker cannot lose
  # this one's final.json to a last-write-wins mv. A bounded wait, not -n: the
  # dispatcher holds the lock for a few milliseconds after queueing us. A timeout means
  # another worker owns the mode. A missing or unopenable lockfile exits rather than
  # running unlocked; a failed `exec` redirection does not stop bash by itself.
  if [[ -z "${REFLECT_LOCKFILE:-}" ]]; then
    echo "reflect.sh: worker has no REFLECT_LOCKFILE (sid=$SESSION_ID mode=$MODE); refusing to run WITHOUT the per-mode lock — an unlocked worker can lose a peer's final.json to a last-write-wins mv" >&2
    exit 0
  fi
  if ! exec 9>"$REFLECT_LOCKFILE"; then
    echo "reflect.sh: worker could not OPEN REFLECT_LOCKFILE=$REFLECT_LOCKFILE (sid=$SESSION_ID mode=$MODE); refusing to run WITHOUT the per-mode lock — an unlocked worker can lose a peer's final.json to a last-write-wins mv" >&2
    exit 0
  fi
  if ! flock -w 5 9; then
    echo "reflect.sh: worker could not acquire $REFLECT_LOCKFILE within 5s; another worker owns this mode" >&2
    exit 0
  fi
fi

MODE="${MODE:-$ARG1}"
case "$MODE" in
  precompact|sessionend|subagentstop|mission) ;;
  *)
    echo "reflect.sh: mode must be one of precompact|sessionend|subagentstop|mission (got: '$MODE')" >&2
    exit 2
    ;;
esac

if [[ "$ARG1" == "--worker" ]]; then
  # run_worker is defined further down; IS_WORKER defers the call until then.
  IS_WORKER=1
else
  IS_WORKER=0
  PAYLOAD="$(cat)"
  if [[ -z "$PAYLOAD" ]]; then
    # An empty payload still leaves a record under malformed/, in malformed_manifest's
    # shape, so a hook wired to feed nothing differs from one that never fired. Written
    # inline because malformed_manifest needs $HOOK_EVENT from the payload. Best effort:
    # this branch must exit 0.
    if ensure_reflect_root_writable 2>/dev/null; then
      _empty_dir="$REFLECT_ROOT/malformed"
      if mkdir -p "$_empty_dir" 2>/dev/null && \
         _empty_manifest="$(mktemp -p "$_empty_dir" ".manifest-XXXXXX.json" 2>/dev/null)"; then
        # The sha256 of empty input and length 0 keep the record's schema.
        jq -n \
          --arg mode "$MODE" \
          --arg event "" \
          --arg reason "empty_payload" \
          --arg sha "$(printf '%s' "$PAYLOAD" | sha256sum | awk '{print $1}')" \
          --argjson len 0 \
          --arg now "$(reflect_now)" \
          '{status:"error",reason:$reason,mode:$mode,hook_event_name:$event,payload_sha256:$sha,payload_len:$len,written_at:$now}' \
          > "$_empty_manifest" 2>/dev/null || true
      fi
    fi
    exit 0
  fi
  # An unwritable REFLECT_ROOT exits 0, but leaves a record in a per-user log outside it
  # and a tagged stderr line in the hook output.
  if ! ensure_reflect_root_writable; then
    _err_now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    # The payload is not validated yet.
    _err_sid="$(jq -r '.session_id // "unknown"' <<<"$PAYLOAD" 2>/dev/null || echo unknown)"
    _err_record="$(jq -cn \
      --arg ts "$_err_now" \
      --arg sid "$_err_sid" \
      --arg mode "$MODE" \
      --arg root "$REFLECT_ROOT" \
      --arg err "reflect_root_unwritable" \
      '{timestamp:$ts,session_id:$sid,mode:$mode,error:$err,root_path:$root}' \
      2>/dev/null || printf '{"timestamp":"%s","error":"reflect_root_unwritable","root_path":"%s"}' "$_err_now" "$REFLECT_ROOT")"
    # XDG_RUNTIME_DIR, else a UID-suffixed name in /tmp, so another user cannot plant a
    # symlink at a fixed path.
    _err_log="${XDG_RUNTIME_DIR:-/tmp}/session-reflect-errors-$(id -u).log"
    # 0600 through umask 077.
    printf '%s\n' "$_err_record" >>"$_err_log" 2>/dev/null || true
    printf '[session-reflect] REFLECT_ROOT unwritable (root=%s mode=%s sid=%s); dropped reflection, see %s\n' \
      "$REFLECT_ROOT" "$MODE" "$_err_sid" "$_err_log" >&2
    exit 0
  fi
fi

if (( IS_WORKER == 0 )); then
# Empty for a missing or null key, and for malformed JSON, which the guard then
# rejects. jq's stderr stays visible.
extract() { jq -r --arg k "$1" '.[$k] // empty' <<<"$PAYLOAD" || true; }

SESSION_ID="$(extract session_id)"
TRANSCRIPT_PATH="$(extract transcript_path)"
HOOK_EVENT="$(extract hook_event_name)"
CWD="$(extract cwd)"
TRIGGER="$(extract trigger)"                # precompact-only
# shellcheck disable=SC2034  # extracted to document the payload surface; the
# precompact prompt is a fixed template and does not splice the user's
# custom_instructions into it.
CUSTOM_INSTR="$(extract custom_instructions)" # precompact-only

# SubagentStop only. `agent_id` is not a uuid (a 17-char hex token in practice), so it
# is validated by charset with is_valid_sid, never by shape.
AGENT_ID="$(extract agent_id)"
AGENT_TYPE="$(extract agent_type)"
AGENT_TRANSCRIPT="$(extract agent_transcript_path)"
# The parent's own transcript, once TRANSCRIPT_PATH points at the agent's. Empty
# outside subagentstop.
PARENT_TRANSCRIPT=""

# Records go to malformed/ beside sessions/, never inside it: `_malformed` passes
# is_valid_sid, and everything under sessions/ must be a session Claude Code ran. Not
# configurable for the same reason.
malformed_manifest() {
  local reason="$1"
  local malformed_dir="$REFLECT_ROOT/malformed"
  mkdir -p "$malformed_dir"
  local err_manifest
  err_manifest="$(mktemp -p "$malformed_dir" ".manifest-XXXXXX.json")"
  local sha len
  sha="$(printf '%s' "$PAYLOAD" | sha256sum | awk '{print $1}')"
  len="${#PAYLOAD}"
  jq -n \
    --arg mode "$MODE" \
    --arg event "$HOOK_EVENT" \
    --arg reason "$reason" \
    --arg sha "$sha" \
    --argjson len "$len" \
    --arg now "$(reflect_now)" \
    '{status:"error",reason:$reason,mode:$mode,hook_event_name:$event,payload_sha256:$sha,payload_len:$len,written_at:$now}' \
    > "$err_manifest" || true
  exit 0
}

if [[ -z "$SESSION_ID" || -z "$TRANSCRIPT_PATH" ]]; then
  malformed_manifest "missing_session_id_or_transcript_path"
fi

if ! is_valid_sid "$SESSION_ID"; then
  malformed_manifest "invalid_session_id"
fi

# Machine sessions (step-back classifier, homunculus observer, nightly RSI review) fire
# the same hooks; reflecting on them fills the corpus with the pipeline's own telemetry.
# Either signal skips every mode: CLAUDE_PIPELINE_INTERNAL, set by cron wrappers whose
# cwd looks like a work session's, or a payload cwd under a machine-owned state dir.
_pipeline_reason=""
if reflect_truthy "${CLAUDE_PIPELINE_INTERNAL:-}"; then
  _pipeline_reason="sentinel"
elif [[ -n "$CWD" ]]; then
  # Lexical normalization (-s: no symlink resolution, -m: need not exist) so a
  # `..` segment cannot make a work dir textually start under a machine dir.
  _norm_cwd="$(realpath -m -s -- "$CWD" 2>/dev/null || printf '%s' "$CWD")"
  for _machine_dir in "$HOME/.claude/step-back" "$HOME/.claude/homunculus"; do
    if [[ "$_norm_cwd/" == "$_machine_dir/"* ]]; then
      _pipeline_reason="machine_cwd"
      break
    fi
  done
fi
if [[ -n "$_pipeline_reason" ]]; then
  _pipe_dir="$REFLECT_ROOT/skipped-pipeline"
  if mkdir -p "$_pipe_dir" 2>/dev/null && \
     _pipe_file="$(mktemp -p "$_pipe_dir" \
       "$(date -u +%Y%m%dT%H%M%SZ)-${SESSION_ID}-${MODE}-XXXX.json" 2>/dev/null)"; then
    jq -n \
      --arg sid "$SESSION_ID" \
      --arg mode "$MODE" \
      --arg reason "$_pipeline_reason" \
      --arg cwd "$CWD" \
      --arg tp "$TRANSCRIPT_PATH" \
      --arg now "$(reflect_now)" \
      '{status:"skipped_pipeline",session_id:$sid,mode:$mode,reason:$reason,
        cwd:$cwd,source_transcript:$tp,seen_at:$now}' \
      > "$_pipe_file" 2>/dev/null || true
  fi
  exit 0
fi

# A SubagentStop payload names the parent in `session_id`/`transcript_path` and the
# subagent in `agent_id`/`agent_transcript_path`. Rebind so the subagent is the session
# and the parent the nesting key. Missing or unreadable agent fields end in a
# malformed/ record, with no fallback to guessing: a reflection filed under a guessed
# identity is read as fact. Checked before any session dir is made.
PARENT_SID=""
if [[ "$MODE" == "subagentstop" ]]; then
  if [[ -z "$AGENT_ID" || -z "$AGENT_TRANSCRIPT" ]]; then
    malformed_manifest "subagentstop_missing_agent_fields"
  fi
  if ! is_valid_sid "$AGENT_ID"; then
    malformed_manifest "subagentstop_invalid_agent_id"
  fi
  # -r, not just -f: an unreadable transcript gives the worker nothing to inline
  # and would spend a model call on an empty prompt.
  if [[ ! -f "$AGENT_TRANSCRIPT" || ! -r "$AGENT_TRANSCRIPT" ]]; then
    malformed_manifest "subagentstop_agent_transcript_unreadable"
  fi
  PARENT_SID="$SESSION_ID"
  SESSION_ID="$AGENT_ID"
  PARENT_TRANSCRIPT="$TRANSCRIPT_PATH"
  TRANSCRIPT_PATH="$AGENT_TRANSCRIPT"
fi

# The Claude-to-Codex mirror sends both clients through this dispatcher. Their
# rollout formats and safe resume mechanisms differ, so classify from a
# canonical path beneath Codex's session root rather than from hook-owned labels.
TRANSCRIPT_CLIENT="$(reflect_transcript_client "$TRANSCRIPT_PATH")"

eval "$(paths_for_session "$SESSION_ID" "$PARENT_SID")"
ensure_session_dirs "$SESSION_ID" "$PARENT_SID"
mkdir -p "$REFLECT_LOG_DIR"

# Codex only has one safe, cache-efficient boundary here: top-level SessionEnd.
# Other modes would either mutate a live rollout or multiply model calls for
# subagents whose outcome is already present in the parent.
if [[ "$TRANSCRIPT_CLIENT" == "codex" && "$MODE" != "sessionend" ]]; then
  write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "skipped" \
    "$(jq -cn \
      --arg tp "$TRANSCRIPT_PATH" \
      --arg event "$HOOK_EVENT" \
      --arg parent "$PARENT_SID" \
      --arg agent_id "$AGENT_ID" \
      --arg agent_type "$AGENT_TYPE" \
      '{source_transcript:$tp,
        source_client:"codex",
        hook_event_name:$event,
        parent_session_id:(if $parent == "" then null else $parent end),
        reason:"codex_non_sessionend_disabled"}
       | (if $agent_id != "" then .agent_id = $agent_id else . end)
       | (if $agent_type != "" then .agent_type = $agent_type else . end)')"
  exit 0
fi

# A duplicate leaves the finished manifest untouched and drops a side record under
# duplicates/. precompact is exempt: it runs once per compaction, and the per-mode
# lock still stops two dispatchers for the same fire.
if [[ "$MODE" != "precompact" ]] && is_already_complete "$manifest_path" "$MODE"; then
  dup_dir="$session_dir/duplicates"
  mkdir -p "$dup_dir"
  dup_file="$(mktemp -p "$dup_dir" "$(date -u +%Y%m%dT%H%M%SZ)-${MODE}-XXXX.json")"
  jq -n \
    --arg sid "$SESSION_ID" \
    --arg mode "$MODE" \
    --arg tp "$TRANSCRIPT_PATH" \
    --arg event "$HOOK_EVENT" \
    --arg now "$(reflect_now)" \
    '{status:"skipped_duplicate",session_id:$sid,mode:$mode,source_transcript:$tp,hook_event_name:$event,seen_at:$now}' \
    > "$dup_file" || true
  exit 0
fi

# Per mode: same-mode fires serialize here and different modes run concurrently;
# write_manifest's own lock keeps their manifest updates from clobbering each other.
LOCKFILE="${manifest_path}.lock.${MODE}"
mkdir -p "$(dirname -- "$LOCKFILE")"
# The lockfile stays: unlinking it would race another dispatcher taking the same lock.
exec 9>"$LOCKFILE"
if ! flock -n 9; then
  dup_dir="$session_dir/duplicates"
  mkdir -p "$dup_dir"
  conc_file="$(mktemp -p "$dup_dir" "$(date -u +%Y%m%dT%H%M%SZ)-${MODE}-conc-XXXX.json")"
  jq -n \
    --arg sid "$SESSION_ID" \
    --arg mode "$MODE" \
    --arg tp "$TRANSCRIPT_PATH" \
    --arg event "$HOOK_EVENT" \
    --arg now "$(reflect_now)" \
    '{status:"skipped_concurrent",session_id:$sid,mode:$mode,source_transcript:$tp,hook_event_name:$event,seen_at:$now}' \
    > "$conc_file" || true
  exec 9>&-
  exit 0
fi
# fd 9 stays open until this process exits; a detached worker takes the lock itself.

# `--no-session-persistence` runs and sessions that end before their first write still
# fire the hooks; with nothing to read, the fallback would reflect on a placeholder.
# After the idempotency guard, so a late fire cannot overwrite a finished mode's status.
if [[ ! -s "$TRANSCRIPT_PATH" ]]; then
  _no_tp_reason="transcript_empty"
  [[ -e "$TRANSCRIPT_PATH" ]] || _no_tp_reason="transcript_missing"
  write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "skipped" \
    "$(jq -cn \
      --arg tp "$TRANSCRIPT_PATH" \
      --arg event "$HOOK_EVENT" \
      --arg parent "$PARENT_SID" \
      --arg reason "$_no_tp_reason" \
      --arg cwd "$CWD" \
      '{source_transcript:$tp,
        hook_event_name:$event,
        parent_session_id:(if $parent == "" then null else $parent end),
        reason:$reason,
        cwd:$cwd}')"
  exit 0
fi

# source_transcript is what this mode reflects on, the agent's for subagentstop; the
# parent's goes in parent_transcript.
extra_json=$(jq -cn \
  --arg tp "$TRANSCRIPT_PATH" \
  --arg client "$TRANSCRIPT_CLIENT" \
  --arg event "$HOOK_EVENT" \
  --arg parent "$PARENT_SID" \
  --arg trigger "$TRIGGER" \
  --arg model "$REFLECT_MODEL" \
  --arg agent_id "$AGENT_ID" \
  --arg agent_type "$AGENT_TYPE" \
  --arg parent_tp "$PARENT_TRANSCRIPT" \
  '{source_transcript:$tp,
    source_client:$client,
    hook_event_name:$event,
    parent_session_id:(if $parent == "" then null else $parent end),
    trigger:(if $trigger == "" then null else $trigger end),
    model:$model}
   | (if $agent_id   != "" then .agent_id          = $agent_id   else . end)
   | (if $agent_type != "" then .agent_type        = $agent_type else . end)
   | (if $parent_tp  != "" then .parent_transcript = $parent_tp  else . end)')
fi  # end IS_WORKER == 0 setup block

# reflect_claude_call <prompt> <budget_s> <resume_sid|""> <stdout_log> <stderr_log>
# One `claude -p`: the envelope goes to REFLECT_CALL_ENVELOPE, the status to
# REFLECT_CALL_RC. Always returns 0, so `set -e` cannot skip the caller's manifest write.
#
# With a resume_sid it runs `--resume <sid> --fork-session`, whose prompt-cache reuse
# keeps this affordable (`--bare` would lose it); that fails on sessions larger than
# the model's window and cannot work for subagents. Without one, the prompt carries
# its context as data, bounded by the caps in lib.sh.
#
# `--tools ""` removes every built-in tool and `--strict-mcp-config` with no
# --mcp-config every MCP server, so an injection in the transcript cannot act and
# no permission bypass is needed. Runs in the payload's cwd, or $HOME when that is
# gone, where a wrong --resume fails loudly.
REFLECT_CALL_ENVELOPE=""
REFLECT_CALL_RC=0
reflect_claude_call() {
  local _prompt="$1" _budget="$2" _resume="$3" _out="$4" _err="$5"

  local -a _args=( -p ) _env=( REFLECT_SUBPROCESS=1 REFLECT_PARENT_SID="$SESSION_ID" )
  if [[ -n "$_resume" ]]; then
    _args+=( --resume "$_resume" --fork-session )
    local _config_dir
    _config_dir="$(reflect_resume_config_dir "$TRANSCRIPT_PATH")"
    [[ -z "$_config_dir" ]] || _env+=( CLAUDE_CONFIG_DIR="$_config_dir" )
  fi
  _args+=( --model "$REFLECT_MODEL" --output-format json --tools "" --strict-mcp-config )
  # The reflection's own session file would become the project's newest session, and
  # `claude --continue` and restart-restore would resume it. The flag does not change
  # the API request, so the prompt cache still hits.
  _args+=( --no-session-persistence )

  local _cwd="${CWD:-}"
  if [[ -z "$_cwd" || ! -d "$_cwd" ]]; then
    _cwd="$HOME"
  fi

  set +e
  # -k: a claude with a blocked event loop can ignore SIGTERM, and timeout puts it in
  # its own process group, out of reach of any outer timeout.
  REFLECT_CALL_ENVELOPE=$(cd "$_cwd" && timeout -k "$REFLECT_KILL_GRACE_SECONDS" "$_budget" env \
    "${_env[@]}" \
    claude "${_args[@]}" <<<"$_prompt" 2>>"$_err")
  REFLECT_CALL_RC=$?
  set -e
  printf '%s' "$REFLECT_CALL_ENVELOPE" > "$_out"
  return 0
}

# Removes only a codex-reflect.* dir directly under <parent>, so a clobbered
# variable in the normal cleanup or the signal trap cannot widen the rm -rf.
reflect_codex_cleanup() {
  local _scratch="${1:-}" _parent="${2:-}"
  [[ -n "$_scratch" && -n "$_parent" && -d "$_scratch" && ! -L "$_scratch" ]] || return 0
  [[ "$(dirname -- "$_scratch")" == "$_parent" ]] || return 0
  [[ "$(basename -- "$_scratch")" == codex-reflect.* ]] || return 0
  # arftl-allow: destructive-rm — exact mktemp dir, parent + basename validated above.
  rm -rf -- "$_scratch"
}

# reflect_codex_call <prompt> <budget_s> <stdout_log> <stderr_log>
# Codex resume is native so source tokens remain prompt-cache eligible, but it
# cannot point at the live rollout: even --ephemeral appends to the resumed
# file. Resume an exact copy inside a mode-0700 CODEX_HOME instead. Ambient
# config, project rules, hooks, network-capable tools, and execution tools are
# disabled; only model text can leave the subprocess.
reflect_codex_call() {
  local _prompt="$1" _budget="$2" _out="$3" _err="$4"
  local _live_home="${CODEX_HOME:-$HOME/.codex}"
  local _sessions_real="" _source_real="" _relative=""
  local _source_sid="" _source_model="" _tmp_parent="" _scratch=""
  local _scratch_home="" _copy="" _events="" _inner="" _usage='{}'
  local _failure="" _setup_error="" _rc=1

  _sessions_real="$(realpath -m -- "$_live_home/sessions" 2>/dev/null || true)"
  _source_real="$(realpath -- "$TRANSCRIPT_PATH" 2>/dev/null || true)"
  if [[ -z "$_sessions_real" || -z "$_source_real" ||
        "$_source_real" != "$_sessions_real"/* ||
        ! -f "$_source_real" || ! -r "$_source_real" ]]; then
    _setup_error="codex_source_outside_sessions_root"
  fi

  if [[ -z "$_setup_error" ]]; then
    _relative="${_source_real#"$_sessions_real"/}"
    # The id is in the first session_meta record and the model in the last turn_context,
    # so an in-session switch counts. Both stream; the first turn_context can be hundreds
    # of lines in.
    _source_sid="$(jq -Rnr '
      first(inputs | fromjson?
        | select(type == "object" and .type == "session_meta")
        | .payload.id // empty)
    ' "$_source_real" 2>/dev/null || true)"
    _source_model="$(jq -Rnr '
      (last(inputs | fromjson?
        | select(type == "object" and .type == "turn_context")
        | .payload.model // empty)) // empty
    ' "$_source_real" 2>/dev/null || true)"
    if [[ "$_source_sid" != "$SESSION_ID" ]]; then
      _setup_error="codex_session_id_mismatch"
    elif [[ ! "$_source_model" =~ ^[A-Za-z0-9._:-]{1,128}$ ]]; then
      _setup_error="codex_source_model_missing_or_invalid"
    elif [[ ! -f "$_live_home/auth.json" || ! -r "$_live_home/auth.json" ]]; then
      _setup_error="codex_auth_unavailable"
    fi
  fi

  if [[ -z "$_setup_error" ]]; then
    _tmp_parent="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}"
    _tmp_parent="$(realpath -m -- "$_tmp_parent" 2>/dev/null || true)"
    if [[ -z "$_tmp_parent" || ! -d "$_tmp_parent" || ! -w "$_tmp_parent" ]]; then
      _setup_error="codex_scratch_parent_unavailable"
    elif ! _scratch="$(mktemp -d -p "$_tmp_parent" 'codex-reflect.XXXXXX' 2>/dev/null)"; then
      _setup_error="codex_scratch_create_failed"
    fi
  fi

  if [[ -z "$_setup_error" ]]; then
    chmod 0700 -- "$_scratch" || _setup_error="codex_scratch_chmod_failed"
    _scratch_home="$_scratch/home"
    _copy="$_scratch_home/sessions/$_relative"
  fi
  if [[ -z "$_setup_error" ]]; then
    if ! mkdir -p -- "$(dirname -- "$_copy")"; then
      _setup_error="codex_scratch_layout_failed"
    elif ! install -m 0600 -- "$_live_home/auth.json" "$_scratch_home/auth.json"; then
      _setup_error="codex_auth_copy_failed"
    elif ! install -m 0600 -- "$_source_real" "$_copy"; then
      _setup_error="codex_rollout_copy_failed"
    fi
  fi

  if [[ -n "$_scratch" ]]; then
    export REFLECT_CODEX_SCRATCH="$_scratch"
    export REFLECT_CODEX_SCRATCH_PARENT="$_tmp_parent"
    trap 'reflect_codex_cleanup "${REFLECT_CODEX_SCRATCH:-}" "${REFLECT_CODEX_SCRATCH_PARENT:-}"' EXIT
  fi

  if [[ -z "$_setup_error" ]]; then
    set +e
    _events=$(cd "$_scratch" && timeout -k "$REFLECT_KILL_GRACE_SECONDS" "$_budget" env \
      CODEX_HOME="$_scratch_home" \
      REFLECT_SUBPROCESS=1 \
      REFLECT_PARENT_SID="$SESSION_ID" \
      codex exec resume \
        --ignore-user-config \
        --ignore-rules \
        --disable hooks \
        --disable shell_tool \
        --disable unified_exec \
        --disable apps \
        --disable browser_use \
        --disable computer_use \
        --disable image_generation \
        --disable code_mode_host \
        --disable tool_suggest \
        --disable multi_agent \
        --disable standalone_web_search \
        --disable goals \
        --disable plugins \
        --disable remote_plugin \
        --disable skill_search \
        --disable auth_elicitation \
        --ephemeral \
        --all \
        --skip-git-repo-check \
        --json \
        --output-schema "$SCRIPT_DIR/reflection.schema.json" \
        --model "$_source_model" \
        -c 'model_reasoning_effort="low"' \
        -c 'sandbox_mode="read-only"' \
        -c 'approval_policy="never"' \
        -c 'web_search="disabled"' \
        "$SESSION_ID" - <<<"$_prompt" 2>>"$_err")
    _rc=$?
    set -e

    _inner="$(jq -Rsr '
      [split("\n")[] | fromjson?
       | select(.type == "item.completed" and .item.type == "agent_message")
       | (.item.text // empty)] | last // ""
    ' <<<"$_events" 2>/dev/null || true)"
    _usage="$(jq -Rsc '
      [split("\n")[] | fromjson?
       | select(.type == "turn.completed")
       | (.usage // {})] | last // {}
    ' <<<"$_events" 2>/dev/null || printf '{}')"

    if (( _rc == 0 )); then
      REFLECT_CALL_ENVELOPE="$(jq -cn --arg result "$_inner" --argjson usage "$_usage" \
        '{type:"result",subtype:"success",is_error:false,result:$result,usage:$usage}')"
    else
      _failure="$(jq -Rsr '
        [split("\n")[] | fromjson?
         | select(.type == "turn.failed")
         | (.error.message // .error // empty | tostring)]
        | (last // "codex reflection subprocess failed") | .[0:200]
      ' <<<"$_events" 2>/dev/null || printf 'codex reflection subprocess failed')"
      REFLECT_CALL_ENVELOPE="$(jq -cn --arg result "$_failure" \
        '{type:"result",subtype:"error_during_execution",is_error:true,result:$result}')"
    fi
  else
    _rc=1
    REFLECT_CALL_ENVELOPE="$(jq -cn --arg result "$_setup_error" \
      '{type:"result",subtype:"error_during_execution",is_error:true,result:$result}')"
  fi

  REFLECT_CALL_RC="$_rc"
  printf '%s' "$REFLECT_CALL_ENVELOPE" > "$_out"
  if [[ -n "$_scratch" ]]; then
    reflect_codex_cleanup "$_scratch" "$_tmp_parent"
    unset REFLECT_CODEX_SCRATCH REFLECT_CODEX_SCRATCH_PARENT
    trap - EXIT HUP INT TERM
  fi
  return 0
}

# Runs inline (precompact, synchronous mission) or detached; all state arrives in the
# environment.
run_worker() {
  local prompt_template="$SCRIPT_DIR/prompts/${MODE}.md"
  local prompt
  prompt="$(cat "$prompt_template")"

  # sessionend inlines the checkpoints within a byte budget: newest kept first so the
  # cap drops the oldest, shown oldest-first, with any elision announced.
  if [[ "$MODE" == "sessionend" ]]; then
    local cp_block=""
    local -r cp_budget_bytes=16384
    if [[ -d "$checkpoint_dir" ]]; then
      local -a cp_files_arr=()
      local f
      while IFS= read -r f; do
        [[ -n "$f" ]] && cp_files_arr+=( "$f" )
      done < <(find "$checkpoint_dir" -type f -name '*.json' 2>/dev/null | sort)

      # No checkpoint may take more than half the budget, so one runaway file cannot fill
      # it; a longer one is cut with a note.
      local -r cp_per_file_cap=$(( cp_budget_bytes / 2 ))
      _read_checkpoint_capped() {
        local path="$1" body
        body="$(cat "$path" 2>/dev/null || true)"
        local body_bytes="${#body}"
        if (( body_bytes > cp_per_file_cap )); then
          printf '[Note: this checkpoint truncated at %d bytes (was %d).]\n' \
            "$cp_per_file_cap" "$body_bytes"
          printf '%s' "${body:0:$cp_per_file_cap}"
        else
          printf '%s' "$body"
        fi
      }

      local n_total="${#cp_files_arr[@]}"
      if (( n_total > 0 )); then
        # Always taking one is safe: each body is already capped.
        local -a kept=()
        local -a kept_bodies=()  # cache truncated bodies to avoid re-read
        local used=0 kept_count=0 i entry entry_bytes body
        for (( i = n_total - 1; i >= 0; i-- )); do
          f="${cp_files_arr[$i]}"
          body="$(_read_checkpoint_capped "$f")"
          entry=$'\n'"--- $(basename "$f") ---"$'\n'"$body"$'\n'
          entry_bytes="${#entry}"
          if (( kept_count > 0 && used + entry_bytes > cp_budget_bytes )); then
            break
          fi
          kept=( "$i" "${kept[@]}" )               # prepend indices
          kept_bodies=( "$body" "${kept_bodies[@]}" )
          used=$(( used + entry_bytes ))
          kept_count=$(( kept_count + 1 ))
        done

        local elided=$(( n_total - kept_count ))
        if (( elided > 0 )); then
          cp_block="[Note: showing $kept_count of $n_total most-recent checkpoints (~$used bytes); $elided older elided for prompt budget.]"$'\n\n'
        else
          cp_block=""
        fi
        cp_block+="Saved checkpoints (JSON, chronological):"$'\n'
        local j=0
        for i in "${kept[@]}"; do
          f="${cp_files_arr[$i]}"
          cp_block+=$'\n'"--- $(basename "$f") ---"$'\n'
          cp_block+="${kept_bodies[$j]}"$'\n'
          j=$(( j + 1 ))
        done
      else
        cp_block="(no checkpoints — session ran without compaction)"
      fi
    else
      cp_block="(no checkpoint directory)"
    fi
    # The replacement must be quoted inside the expansion: with bash 5.2's default
    # patsub_replacement, an unquoted `&` in it expands to the matched placeholder, and
    # these bodies are untrusted text. A no-op before 5.2. Same at every placeholder
    # substitution in run_worker.
    prompt="${prompt//\{\{CHECKPOINTS_BLOCK\}\}/"$cp_block"}"
  fi

  # subagentstop inlines the agent's transcript, since an agent has no session id to
  # resume. Untrusted text, prompt content for a `--tools ""` subprocess;
  # reflect_jsonl_to_text has already dropped thinking blocks and tool inputs.
  if [[ "$MODE" == "subagentstop" ]]; then
    local agent_block agent_type_label
    agent_block="$(reflect_transcript_extract \
      "$TRANSCRIPT_PATH" "$REFLECT_AGENT_TRANSCRIPT_CAP_BYTES" tail)"
    # Pure tool traffic extracts to nothing, and an empty block would read as an empty run.
    if [[ -z "$agent_block" ]]; then
      agent_block="(this agent transcript held no legible message content)"
    fi
    agent_type_label="${AGENT_TYPE:-unknown}"
    # Quoted replacements (patsub_replacement).
    prompt="${prompt//\{\{AGENT_TRANSCRIPT_BLOCK\}\}/"$agent_block"}"
    prompt="${prompt//\{\{AGENT_TYPE\}\}/"$agent_type_label"}"
  fi

  # Nanosecond suffix: a forced re-run keeps its own logs instead of overwriting the last.
  local worker_ts
  worker_ts="$(date +%s%N)"
  local worker_log="$REFLECT_LOG_DIR/${SESSION_ID}-${MODE}-${worker_ts}.stderr.log"
  local worker_out="$REFLECT_LOG_DIR/${SESSION_ID}-${MODE}-${worker_ts}.stdout.log"

  # The hook-cap arithmetic is in lib.sh; `reflect.sh --budgets` prints it.
  local budget
  budget="$(reflect_budget_for "$MODE")"

  # What the attempt strategy did, merged into every terminal manifest write by
  # _worker_extra, so complete and error manifests carry the same keys.
  local attempt_extra='{}'

  # _worker_extra [own-json] — the standing manifest fields + the attempt
  # bookkeeping + this call site's own keys, as one object.
  _worker_extra() {
    jq -cn \
      --arg tp "$TRANSCRIPT_PATH" \
      --arg client "$TRANSCRIPT_CLIENT" \
      --arg event "$HOOK_EVENT" \
      --arg parent "$PARENT_SID" \
      --argjson attempt "$attempt_extra" \
      --argjson own "${1:-{\}}" \
      '{source_transcript:$tp,source_client:$client,hook_event_name:$event,
        parent_session_id:(if $parent == "" then null else $parent end)}
       + $attempt + $own'
  }

  # One call per mode (subagentstop and an oversize mission without --resume), except
  # Claude sessionend: a resumed primary, then the no-resume fallback.
  local claude_json="" rc=0 inner=""
  # The budget of the call whose result is reported; the fallback's differs.
  local effective_budget="$budget"

  if [[ "$TRANSCRIPT_CLIENT" == "codex" && "$MODE" == "sessionend" ]]; then
    reflect_codex_call "$prompt" "$budget" "$worker_out" "$worker_log"
    claude_json="$REFLECT_CALL_ENVELOPE"
    rc="$REFLECT_CALL_RC"
    inner="$(jq -r '.result // empty' <<<"$claude_json" 2>/dev/null || true)"
    attempt_extra='{"native_resume":true,"source_copy":true,"fallback_used":false,"fallback_skipped_quota":false}'
  elif [[ "$MODE" != "sessionend" ]]; then
    local primary_resume="$SESSION_ID"
    [[ "$MODE" == "subagentstop" ]] && primary_resume=""
    if [[ "$MODE" == "mission" ]]; then
      # Same size pre-check as sessionend: past the threshold `--resume` fails with "Prompt
      # is too long". Mission has no second attempt, so an oversize transcript gets one
      # no-resume call with the tail inlined.
      local m_bytes m_skipped=false
      m_bytes="$(reflect_file_size "$TRANSCRIPT_PATH")"
      if (( m_bytes > REFLECT_RESUME_MAX_TRANSCRIPT_BYTES )); then
        local m_prompt m_tail m_handoff
        m_prompt="$(cat "$SCRIPT_DIR/prompts/mission-fallback.md" 2>/dev/null || true)"
        # A missing template keeps the resume: a no-resume call with no evidence
        # inlined would invent a handoff, which is worse than none.
        if [[ -n "$m_prompt" ]]; then
          m_skipped=true
          primary_resume=""
          m_tail="$(reflect_transcript_extract \
            "$TRANSCRIPT_PATH" "$REFLECT_FALLBACK_TAIL_CAP_BYTES" tail)"
          [[ -n "$m_tail" ]] || m_tail="(the session transcript could not be read)"
          m_handoff="$(reflect_handoff_block "$SESSION_ID")"
          [[ -n "$m_handoff" ]] || m_handoff="(no previous handoff for this session)"
          # Quoted replacements (patsub_replacement). Trusted instructions first.
          m_prompt="${m_prompt//\{\{MISSION_INSTRUCTIONS\}\}/"$prompt"}"
          m_prompt="${m_prompt//\{\{TRANSCRIPT_TAIL_BLOCK\}\}/"$m_tail"}"
          m_prompt="${m_prompt//\{\{HANDOFF_BLOCK\}\}/"$m_handoff"}"
          prompt="$m_prompt"
        fi
      fi
      attempt_extra="$(jq -cn \
        --argjson bytes "$m_bytes" \
        --argjson maxbytes "$REFLECT_RESUME_MAX_TRANSCRIPT_BYTES" \
        --argjson skipped "$m_skipped" \
        '{transcript_bytes:$bytes,
          resume_max_transcript_bytes:$maxbytes,
          primary_skipped_oversize:$skipped}')"
    fi
    reflect_claude_call "$prompt" "$budget" "$primary_resume" "$worker_out" "$worker_log"
    claude_json="$REFLECT_CALL_ENVELOPE"
    rc="$REFLECT_CALL_RC"
    inner="$(jq -r '.result // empty' <<<"$claude_json" 2>/dev/null || true)"
  else
    # A transcript bigger than the model's window cannot survive the replay, and that is
    # knowable from its size before the call (REFLECT_RESUME_MAX_TRANSCRIPT_BYTES in
    # lib.sh). Size and threshold both go into the manifest.
    local transcript_bytes primary_skipped=false
    transcript_bytes="$(reflect_file_size "$TRANSCRIPT_PATH")"
    if (( transcript_bytes > REFLECT_RESUME_MAX_TRANSCRIPT_BYTES )); then
      primary_skipped=true
    fi

    local primary_failure="" primary_detail='{}' primary_api_status=""
    if [[ "$primary_skipped" == "false" ]]; then
      reflect_claude_call "$prompt" "$budget" "$SESSION_ID" "$worker_out" "$worker_log"
      claude_json="$REFLECT_CALL_ENVELOPE"
      rc="$REFLECT_CALL_RC"
      inner="$(jq -r '.result // empty' <<<"$claude_json" 2>/dev/null || true)"
      # Three failures: timeout (124), a nonzero exit, and exit 0 with no `result`.
      if (( rc == 124 )); then
        primary_failure="timeout"
      elif (( rc != 0 )); then
        primary_failure="error"
      elif [[ -z "$inner" ]]; then
        primary_failure="empty_result"
      fi
      if [[ -n "$primary_failure" ]]; then
        primary_detail="$(reflect_envelope_failure_json "$claude_json")"
        # From the detail object, which is already guarded against broken envelopes.
        primary_api_status="$(jq -r '.api_error_status // empty' <<<"$primary_detail" 2>/dev/null || true)"
      fi
    fi

    # A 429 is the account's spend cap: a fallback on the same credentials a moment later
    # would fail too, for every session that ends. So a 429 goes straight to the error
    # manifest, built from the primary's envelope. Timeouts, other errors, empty results
    # and the oversize skip still get the fallback.
    local fallback_skipped_quota=false
    if [[ -n "$primary_failure" && "$primary_api_status" == "429" ]]; then
      fallback_skipped_quota=true
    fi

    if [[ "$fallback_skipped_quota" == "true" ]]; then
      # Bookkeeping as in the fallback branch, so fallback_skipped_quota is countable and
      # primary_* keys are present whether or not the fallback ran.
      attempt_extra="$(jq -cn \
        --argjson bytes "$transcript_bytes" \
        --argjson maxbytes "$REFLECT_RESUME_MAX_TRANSCRIPT_BYTES" \
        --argjson skipped "$primary_skipped" \
        --arg failure "$primary_failure" \
        --argjson detail "$primary_detail" \
        '{transcript_bytes:$bytes,
          resume_max_transcript_bytes:$maxbytes,
          primary_skipped_oversize:$skipped,
          fallback_used:false,
          fallback_skipped_quota:true,
          primary_failure:(if $failure == "" then null else $failure end)}
         + ($detail | with_entries(.key |= "primary_" + .))')"
    elif [[ "$primary_skipped" == "true" || -n "$primary_failure" ]]; then
      # The fallback: same job and model without `--resume`, the context assembled as
      # untrusted data bounded by the caps in lib.sh. It loses the prompt cache, which is
      # why the primary goes first. Sources:
      #   checkpoints  already distilled by PreCompact; empty if the session never compacted
      #   tail slice   the newest end of the transcript: how the session finished
      #   handoff      this session's handoff, if one exists and is fresh
      local fb_prompt fb_tail fb_handoff fb_cp fb_out
      fb_prompt="$(cat "$SCRIPT_DIR/prompts/sessionend-fallback.md" 2>/dev/null || true)"
      if [[ -z "$fb_prompt" ]]; then
        # A missing template is a packaging fault: use the sessionend prompt in hand rather
        # than abandon the run.
        fb_prompt="$prompt"
      fi
      fb_tail="$(reflect_transcript_extract \
        "$TRANSCRIPT_PATH" "$REFLECT_FALLBACK_TAIL_CAP_BYTES" tail)"
      [[ -n "$fb_tail" ]] || fb_tail="(the session transcript could not be read)"
      fb_handoff="$(reflect_handoff_block "$SESSION_ID")"
      [[ -n "$fb_handoff" ]] || fb_handoff="(no session handoff for this session)"
      fb_cp="${cp_block:-}"
      [[ -n "$fb_cp" ]] || fb_cp="(no checkpoints)"
      # Quoted replacements (patsub_replacement).
      fb_prompt="${fb_prompt//\{\{CHECKPOINTS_BLOCK\}\}/"$fb_cp"}"
      fb_prompt="${fb_prompt//\{\{TRANSCRIPT_TAIL_BLOCK\}\}/"$fb_tail"}"
      fb_prompt="${fb_prompt//\{\{HANDOFF_BLOCK\}\}/"$fb_handoff"}"

      # Its own stdout log, so the primary's envelope survives.
      fb_out="$REFLECT_LOG_DIR/${SESSION_ID}-${MODE}-${worker_ts}.fallback.stdout.log"
      effective_budget="$REFLECT_BUDGET_SESSIONEND_FALLBACK"
      reflect_claude_call "$fb_prompt" "$effective_budget" "" "$fb_out" "$worker_log"
      claude_json="$REFLECT_CALL_ENVELOPE"
      rc="$REFLECT_CALL_RC"
      inner="$(jq -r '.result // empty' <<<"$claude_json" 2>/dev/null || true)"

      attempt_extra="$(jq -cn \
        --argjson bytes "$transcript_bytes" \
        --argjson maxbytes "$REFLECT_RESUME_MAX_TRANSCRIPT_BYTES" \
        --argjson skipped "$primary_skipped" \
        --arg failure "$primary_failure" \
        --argjson detail "$primary_detail" \
        '{transcript_bytes:$bytes,
          resume_max_transcript_bytes:$maxbytes,
          primary_skipped_oversize:$skipped,
          fallback_used:true,
          fallback_skipped_quota:false,
          primary_failure:(if $failure == "" then null else $failure end)}
         + ($detail | with_entries(.key |= "primary_" + .))')"
    else
      attempt_extra="$(jq -cn \
        --argjson bytes "$transcript_bytes" \
        --argjson maxbytes "$REFLECT_RESUME_MAX_TRANSCRIPT_BYTES" \
        '{transcript_bytes:$bytes,
          resume_max_transcript_bytes:$maxbytes,
          primary_skipped_oversize:false,
          fallback_used:false,
          fallback_skipped_quota:false}')"
    fi
  fi

  # The envelope's own account of a failure goes into the manifest; otherwise only the
  # worker log would tell, and the artifact GC collects that.
  local envelope_detail
  envelope_detail="$(reflect_envelope_failure_json "$claude_json")"

  if (( rc == 124 )); then
    write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "timeout" \
      "$(_worker_extra "$(jq -cn --argjson budget "$effective_budget" --argjson d "$envelope_detail" \
          '$d + {reason:"model_call_timeout",timeout_seconds:$budget}')")"
    return 0
  fi
  if (( rc != 0 )); then
    write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
      "$(_worker_extra "$(jq -cn --argjson exit "$rc" --argjson d "$envelope_detail" \
          '$d + {reason:"model_call_nonzero_exit",subprocess_exit_code:$exit}')")"
    return 0
  fi

  # `claude -p --output-format json` returns {type:"result", result:"<string>", usage},
  # where `result` is the model's reply, itself a JSON string.
  if [[ -z "$inner" ]]; then
    write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
      "$(_worker_extra "$(jq -cn --argjson d "$envelope_detail" \
          '$d + {reason:"empty_result_from_claude"}')")"
    return 0
  fi

  # Mission mode writes markdown, not reflection JSON. The authoritative handoff goes
  # outside every repo (mission_handoff_path); the tasks/ copy and pointer for humans
  # are best effort, and their failures are recorded, not fatal.
  if [[ "$MODE" == "mission" ]]; then
    local mission_cwd="${CWD:-}"
    if [[ -z "$mission_cwd" || ! -d "$mission_cwd" ]]; then
      write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
        "$(jq -cn --arg tp "$TRANSCRIPT_PATH" --arg event "$HOOK_EVENT" --arg parent "$PARENT_SID" \
            --arg cwd "$mission_cwd" \
            '{source_transcript:$tp,hook_event_name:$event,
              parent_session_id:(if $parent == "" then null else $parent end),
              reason:"mission_cwd_missing_or_not_dir",
              cwd:$cwd}')"
      return 0
    fi
    mission_cwd="$(mission_project_root "$mission_cwd")"
    # Stamped here, not by the model, because prompts/mission.md forbids metadata. Format:
    #   <!-- written-against: sha=<git-sha-or-none> ts=<unix-epoch> sid=<sid> -->
    local mission_sha="none"
    if ( cd "$mission_cwd" 2>/dev/null && \
         git rev-parse --is-inside-work-tree >/dev/null 2>&1 ); then
      mission_sha=$(cd "$mission_cwd" && git rev-parse HEAD 2>/dev/null || echo "none")
    fi
    local mission_ts
    mission_ts=$(date -u +%s)
    local mission_stamp
    mission_stamp="$(printf '<!-- written-against: sha=%s ts=%s sid=%s -->' \
      "$mission_sha" "$mission_ts" "$SESSION_ID")"

    # 1. The authoritative write: atomic and mandatory, the only mission write whose
    #    failure is an error. The body goes in the fork-writable handoff/ leaf and the
    #    cwd sidecar one level up, out of the fork's reach (mission_handoff_path).
    local mission_handoff mission_handoff_cwd mission_handoff_dir_ mission_session_dir_
    mission_handoff="$(mission_handoff_path "$SESSION_ID")"
    mission_handoff_cwd="$(mission_handoff_cwd_path "$SESSION_ID")"
    mission_handoff_dir_="$(mission_handoff_dir "$SESSION_ID")"
    mission_session_dir_="$(mission_session_dir "$SESSION_ID")"
    local handoff_ok=1
    # -p also creates the session dir, for the sidecar.
    if mkdir -p "$mission_handoff_dir_" 2>/dev/null; then
      local handoff_tmp
      if handoff_tmp="$(mktemp -p "$mission_handoff_dir_" ".mission-XXXXXX.md" 2>/dev/null)"; then
        {
          printf '%s\n' "$mission_stamp"
          printf '%s\n' "$inner"
        } > "$handoff_tmp" 2>/dev/null \
          && mv -f -- "$handoff_tmp" "$mission_handoff" 2>/dev/null \
          && handoff_ok=0
        (( handoff_ok == 0 )) || rm -f -- "$handoff_tmp" 2>/dev/null || true
      fi
    fi
    if (( handoff_ok != 0 )); then
      write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
        "$(jq -cn --arg tp "$TRANSCRIPT_PATH" --arg event "$HOOK_EVENT" --arg parent "$PARENT_SID" \
            --arg path "$mission_handoff" \
            '{source_transcript:$tp,hook_event_name:$event,
              parent_session_id:(if $parent == "" then null else $parent end),
              reason:"mission_handoff_write_failed",
              path:$path}')"
      return 0
    fi
    # The sidecar maps a project to its handoff without reading the project tree. Written
    # after the handoff, so a resolvable sidecar always has one, with a trailing newline
    # for `read -r`. Its tmp file is in the session dir too, never inside the fork's grant.
    local cwd_tmp cwd_ok=1
    if cwd_tmp="$(mktemp -p "$mission_session_dir_" ".mission-cwd-XXXXXX" 2>/dev/null)"; then
      printf '%s\n' "$mission_cwd" > "$cwd_tmp" 2>/dev/null \
        && mv -f -- "$cwd_tmp" "$mission_handoff_cwd" 2>/dev/null \
        && cwd_ok=0
      (( cwd_ok == 0 )) || rm -f -- "$cwd_tmp" 2>/dev/null || true
    fi
    if (( cwd_ok != 0 )); then
      # A handoff nothing can find is a handoff that does not exist.
      write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
        "$(jq -cn --arg tp "$TRANSCRIPT_PATH" --arg event "$HOOK_EVENT" --arg parent "$PARENT_SID" \
            --arg path "$mission_handoff_cwd" \
            '{source_transcript:$tp,hook_event_name:$event,
              parent_session_id:(if $parent == "" then null else $parent end),
              reason:"mission_handoff_cwd_write_failed",
              path:$path}')"
      return 0
    fi

    # 2. The human copy, best effort: a read-only checkout, a full disk or a foreign file
    #    at the pointer must not fail a handoff that landed.
    local mission_dir="$mission_cwd/tasks"
    local mission_copy_name="mission.$SESSION_ID.md"
    local mission_copy="$mission_dir/$mission_copy_name"
    local mission_pointer="$mission_dir/mission.md"
    local copy_written=false copy_error=""
    local pointer_action="skipped_no_copy" pointer_refused=true
    local mission_gc_removed=0
    if ! mkdir -p "$mission_dir" 2>/dev/null; then
      copy_error="mission_dir_mkdir_failed"
    else
      local mission_tmp
      if ! mission_tmp="$(mktemp -p "$mission_dir" ".mission-XXXXXX.md" 2>/dev/null)"; then
        copy_error="copy_mktemp_failed"
      else
        {
          printf '%s\n' "$mission_stamp"
          printf '%s\n' "$inner"
        } > "$mission_tmp" 2>/dev/null
        if mv -f -- "$mission_tmp" "$mission_copy" 2>/dev/null; then
          copy_written=true
        else
          rm -f -- "$mission_tmp" 2>/dev/null || true
          copy_error="copy_mv_failed"
        fi
      fi
    fi

    if [[ "$copy_written" == "true" ]]; then
      # 3. Move the pointer only if it is absent or our own symlink: the one step that can
      #    touch a path someone else owns.
      pointer_refused=false
      if [[ ! -e "$mission_pointer" && ! -L "$mission_pointer" ]]; then
        pointer_action="created"
      elif [[ -L "$mission_pointer" ]]; then
        # -L before -f: -f follows the link, so a dangling pointer would otherwise
        # look like "absent" and a pointer-to-file like a regular file.
        if mission_pointer_is_ours "$mission_pointer"; then
          if [[ -f "$mission_pointer" ]]; then
            pointer_action="repointed"
          else
            # Target was garbage-collected. Repointing repairs it.
            pointer_action="repaired_dangling"
          fi
        else
          pointer_action="refused_foreign_symlink"
          pointer_refused=true
        fi
      else
        # A regular file, directory, fifo or device: never touched, whatever it contains.
        pointer_action="refused_foreign_file"
        pointer_refused=true
      fi

      if [[ "$pointer_refused" == "false" ]]; then
        if ! mission_install_pointer "$mission_dir" "$mission_copy_name"; then
          pointer_action="pointer_install_failed"
          pointer_refused=true
        fi
      fi

      # 4. GC stale copies; never the pointer target or the copy just written.
      mission_gc_removed="$(mission_gc "$mission_dir" "$mission_copy_name" 2>/dev/null || echo 0)"
      [[ "$mission_gc_removed" =~ ^[0-9]+$ ]] || mission_gc_removed=0
    fi

    local mission_usage
    mission_usage=$(jq -c '.usage // {}' <<<"$claude_json" 2>/dev/null || echo '{}')
    # No final_complete: mission runs again for the same sid (the idle timer refreshes
    # it), and latching would block every later run. Status is `complete` once the
    # authoritative handoff landed; copy and pointer problems are reported beside it.
    # `artifact` is the out-of-repo handoff, the path consumers act on.
    write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "complete" \
      "$(jq -cn --arg tp "$TRANSCRIPT_PATH" --arg event "$HOOK_EVENT" --arg parent "$PARENT_SID" \
          --arg handoff "$mission_handoff" --argjson usage "$mission_usage" \
          --argjson bytes "${#inner}" \
          --arg cwdfile "$mission_handoff_cwd" \
          --arg project "$mission_cwd" \
          --arg copy "$mission_copy" \
          --argjson copy_written "$copy_written" \
          --arg copy_error "$copy_error" \
          --arg pointer "$mission_pointer" \
          --arg action "$pointer_action" \
          --argjson refused "$pointer_refused" \
          --argjson gc "$mission_gc_removed" \
          --argjson attempt "$attempt_extra" \
          '$attempt + {source_transcript:$tp,hook_event_name:$event,
            parent_session_id:(if $parent == "" then null else $parent end),
            artifact:$handoff,handoff:$handoff,handoff_cwd_file:$cwdfile,
            project_cwd:$project,
            bytes:$bytes,usage:$usage,
            human_copy:(if $copy_written then $copy else null end),
            human_copy_error:(if $copy_error == "" then null else $copy_error end),
            pointer:(if $refused then null else $pointer end),
            pointer_action:$action,
            refused_overwrite:$refused,
            refused_path:(if $refused then $pointer else null end),
            gc_removed:$gc}')"
    return 0
  fi

  # Parse the reply: bare JSON first, else only a reply that is entirely one fenced
  # code block. A failure records a short excerpt, never the whole reply.
  # _coerce_arrays keeps final.json's five keys arrays of bounded strings; anything
  # else becomes [], since consumers rely on the shape.
  local -r _coerce_arrays='
    def bounded_strings:
      if type == "array" then
        [ .[] | select(type == "string") | .[0:500] ][0:10]
      else [] end;
    {
      patterns: ((.patterns // []) | bounded_strings),
      discoveries: ((.discoveries // []) | bounded_strings),
      turning_points: ((.turning_points // []) | bounded_strings),
      digressions: ((.digressions // []) | bounded_strings),
      obstacles_to_autonomy: ((.obstacles_to_autonomy // []) | bounded_strings)
    }'
  local reflection=""
  # shellcheck disable=SC2034  # which of the two parse strategies won is a
  # breadcrumb for `bash -x`, kept out of the manifest so no consumer branches on how
  # the JSON was recovered.
  local parse_source=""
  if reflection=$(jq -c "$_coerce_arrays" <<<"$inner" 2>/dev/null); then
    parse_source="direct"
  else
    local unfenced=""
    local trimmed
    trimmed="$(printf '%s' "$inner" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    if [[ "$trimmed" == '```'* && "$trimmed" == *'```' ]]; then
      # Drop the opening fence + optional "json" language tag on line 1.
      unfenced="$(printf '%s\n' "$trimmed" \
        | sed -e '1s/^```json[[:space:]]*$//' \
              -e '1s/^```[[:space:]]*$//' \
              -e '$s/^```[[:space:]]*$//')"
    fi
    if [[ -n "$unfenced" ]]; then
      if reflection=$(jq -c "$_coerce_arrays" <<<"$unfenced" 2>/dev/null); then
        # shellcheck disable=SC2034  # see the declaration: a `bash -x` breadcrumb.
        parse_source="fenced"
      fi
    fi
  fi

  if [[ -z "$reflection" ]]; then
    local excerpt="${inner:0:$REFLECT_EXCERPT_BYTES}"
    # No envelope_detail: the call succeeded, and raw_excerpt quotes the same bytes as
    # its `result`.
    write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
      "$(_worker_extra "$(jq -cn --arg excerpt "$excerpt" --argjson len "${#inner}" \
          '{reason:"unparseable_reflection_json",
            raw_excerpt:$excerpt,
            raw_len:$len}')")"
    return 0
  fi

  local out_path
  if [[ "$MODE" == "precompact" ]]; then
    # A mktemp name, not a counter, so concurrent PreCompacts cannot pick the same file;
    # the time prefix keeps the order chronological.
    mkdir -p "$checkpoint_dir"
    out_path="$(mktemp -p "$checkpoint_dir" "$(date -u +%s%N)-XXXX-precompact.json")"
  else
    out_path="$final_path"
  fi

  local usage
  usage=$(jq -c '.usage // {}' <<<"$claude_json" 2>/dev/null || echo '{}')

  local wrapped
  wrapped=$(jq -c \
    --arg sid "$SESSION_ID" \
    --arg parent "$PARENT_SID" \
    --arg client "$TRANSCRIPT_CLIENT" \
    --arg mode "$MODE" \
    --arg event "$HOOK_EVENT" \
    --arg now "$(reflect_now)" \
    --arg tp "$TRANSCRIPT_PATH" \
    --argjson usage "$usage" \
    '. + {
      session_id: $sid,
      parent_session_id: (if $parent == "" then null else $parent end),
      source_client: $client,
      mode: $mode,
      hook_event_name: $event,
      generated_at: $now,
      source_transcript: $tp,
      usage: $usage
    }' <<<"$reflection")

  local tmp
  tmp="$(mktemp -p "$(dirname -- "$out_path")" ".artifact-XXXXXX")"
  printf '%s\n' "$wrapped" > "$tmp"

  # mv can fail (ENOSPC, EXDEV, EROFS), and under `set -e` that would leave the
  # manifest at `started`, so later dispatches skip the session. Record mv_failed
  # instead and return the status.
  local mv_rc=0
  set +e
  mv "$tmp" "$out_path"
  mv_rc=$?
  set -e
  if (( mv_rc != 0 )); then
    rm -f -- "$tmp" 2>/dev/null || true
    write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "error" \
      "$(_worker_extra "$(jq -cn --arg target "$out_path" --argjson rc "$mv_rc" \
          '{reason:"mv_failed",
            mv_exit_code:$rc,
            target_path:$target}')")"
    return "$mv_rc"
  fi

  # fallback_used on a complete manifest tells a cheap reflection from one rebuilt from
  # the tail slice.
  write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "complete" \
    "$(_worker_extra "$(jq -cn --arg out "$out_path" --argjson usage "$usage" \
        '{artifact:$out,usage:$usage}')")"
}

# spawn_detached_worker — hands the worker to a process that outlives this
# dispatcher's cgroup, which is killed seconds after SessionEnd. setsid and nohup stay
# in it; `systemd-run --user` gives the worker its own. A transient unit inherits no
# environment, so everything the worker reads is passed with --setenv.
# Reads SPAWN_METHOD, SPAWN_UNIT, MODE, WORKER_STDERR, SCRIPT_DIR, CWD; sets
# SPAWN_METHOD=setsid_fallback when the systemd hand-off fails.
spawn_detached_worker() {
  local wd="${CWD:-}"
  if [[ -z "$wd" || ! -d "$wd" ]]; then
    wd="$HOME"
  fi

  if [[ "$SPAWN_METHOD" == "systemd-run" ]]; then
    local -a setenv_args=( "--setenv=_REFLECT_INTERNAL=1" )
    local v
    # CLAUDE_SESSIONS_DIR must be passed: it defaults to the user's real session tree, so
    # a test's worker without it writes there.
    for v in SESSION_ID PARENT_SID TRANSCRIPT_PATH TRANSCRIPT_CLIENT HOOK_EVENT MODE CWD \
             AGENT_ID AGENT_TYPE PARENT_TRANSCRIPT \
             REFLECT_MODEL REFLECT_ROOT CLAUDE_SESSIONS_DIR REFLECT_LOG_DIR REFLECT_LOCKFILE \
             REFLECT_STALE_STARTED_SECONDS REFLECT_REAP_MAX_PER_RUN \
             REFLECT_NO_SYSTEMD_RUN REFLECT_KILL_GRACE_SECONDS \
             REFLECT_BUDGET_PRECOMPACT REFLECT_BUDGET_SESSIONEND \
             REFLECT_BUDGET_SUBAGENTSTOP REFLECT_BUDGET_MISSION \
             REFLECT_BUDGET_SESSIONEND_FALLBACK \
             REFLECT_RESUME_MAX_TRANSCRIPT_BYTES REFLECT_RESUME_MODEL_WINDOW_TOKENS \
             REFLECT_TRANSCRIPT_BYTES_PER_TOKEN REFLECT_AGENT_TRANSCRIPT_CAP_BYTES \
             REFLECT_FALLBACK_TAIL_CAP_BYTES REFLECT_HANDOFF_CAP_BYTES \
             REFLECT_HANDOFF_MAX_AGE_SECONDS REFLECT_EXCERPT_BYTES \
             REFLECT_MISSION_RETENTION_DAYS \
             session_dir final_path manifest_path checkpoint_dir SCRIPT_DIR \
             HOME CODEX_HOME PATH USER LANG LC_ALL LC_CTYPE XDG_RUNTIME_DIR \
             ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN \
             HTTPS_PROXY HTTP_PROXY NO_PROXY; do
      # Set-but-empty is passed too: the worker reads several of these unguarded under
      # `set -u`. Only unset variables are skipped.
      [[ -n "${!v+set}" ]] && setenv_args+=( "--setenv=${v}=${!v}" )
    done
    if systemd-run --user --collect --no-block --unit="$SPAWN_UNIT" \
         --working-directory="$wd" \
         "${setenv_args[@]}" \
         --property="StandardOutput=append:${WORKER_STDERR}" \
         --property="StandardError=append:${WORKER_STDERR}" \
         -- bash "$SCRIPT_DIR/reflect.sh" --worker "$MODE" \
         >>"$WORKER_STDERR" 2>&1; then
      # --no-block returns once queued, not started: a start failure is invisible here and
      # --collect erases the unit, so the unit name in the manifest is the only handle.
      return 0
    fi
    SPAWN_METHOD="setsid_fallback"
    printf '[session-reflect] systemd-run hand-off failed (sid=%s mode=%s unit=%s); falling back to setsid\n' \
      "$SESSION_ID" "$MODE" "$SPAWN_UNIT" >&2
  fi

  # Fallback: no reachable user manager, REFLECT_NO_SYSTEMD_RUN=1, or a failed hand-off.
  # The worker may die with this cgroup, which still beats dropping the reflection.
  # `9>&-`: on both paths the worker takes the per-mode lock itself, never by inheritance.
  setsid env _REFLECT_INTERNAL=1 nohup bash "$SCRIPT_DIR/reflect.sh" --worker "$MODE" \
    </dev/null \
    >>"$WORKER_STDERR" 2>&1 \
    9>&- \
    &
  disown
  return 0
}

if (( IS_WORKER == 1 )); then
  run_worker
  # Detached, so off the hook clock: the place for the orphan sweep and the diagnostic
  # GC. Neither is fatal.
  _reaped="$(reap_stale_started "$manifest_path" 2>/dev/null || echo 0)"
  if [[ "$_reaped" =~ ^[0-9]+$ ]] && (( _reaped > 0 )); then
    printf '[session-reflect] reaper demoted %s orphaned started mode(s) to error\n' \
      "$_reaped" >&2
  fi
  _artifact_gc="$(reflect_artifact_gc 2>/dev/null || echo 0)"
  if [[ "$_artifact_gc" =~ ^[0-9]+$ ]] && (( _artifact_gc > 0 )); then
    printf '[session-reflect] artifact GC removed %s diagnostic file(s) older than %s days\n' \
      "$_artifact_gc" "$REFLECT_ARTIFACT_RETENTION_DAYS" >&2
  fi
  exit 0
fi

# sessionend and subagentstop always detach; mission only with REFLECT_ASYNC=1,
# because idle-handoff.sh reads modes.mission.status right after the call.
IS_DETACHED=0
case "$MODE" in
  sessionend|subagentstop)
    IS_DETACHED=1
    ;;
  mission)
    if reflect_truthy "${REFLECT_ASYNC:-}"; then
      IS_DETACHED=1
    fi
    ;;
esac

# Decided before the `started` write, so the manifest records which spawn path ran.
SPAWN_METHOD="inline"
SPAWN_UNIT=""
if (( IS_DETACHED == 1 )); then
  if reflect_can_systemd_run; then
    SPAWN_METHOD="systemd-run"
    SPAWN_UNIT="reflect-${MODE}-$(printf %s "$SESSION_ID" | tr -c 'A-Za-z0-9._-' '_')-$(date +%s%N)"
  else
    SPAWN_METHOD="setsid"
  fi
fi
extra_json="$(jq -c --arg sm "$SPAWN_METHOD" --arg unit "$SPAWN_UNIT" \
  '. + {spawn_method:$sm, spawn_unit:(if $unit == "" then null else $unit end)}' \
  <<<"$extra_json")"

# `started` first, so the idempotency check and observers see this run.
write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "started" "$extra_json"

# The per-mode lock is held for the whole claude call, not just up to this write:
# otherwise a dispatcher arriving after the stale window could start a second worker,
# and the two would race to mv final.json. precompact keeps fd 9 in this process; a
# detached worker re-acquires it from the exported REFLECT_LOCKFILE.
export REFLECT_LOCKFILE="$LOCKFILE"
export SESSION_ID PARENT_SID TRANSCRIPT_PATH TRANSCRIPT_CLIENT HOOK_EVENT MODE CWD
export AGENT_ID AGENT_TYPE PARENT_TRANSCRIPT
export REFLECT_MODEL REFLECT_ROOT CLAUDE_SESSIONS_DIR REFLECT_LOG_DIR
# lib.sh's caps are set but not exported, and a setsid worker inherits only the
# exported environment, so an override would revert to the default.
export REFLECT_BUDGET_SESSIONEND_FALLBACK REFLECT_RESUME_MAX_TRANSCRIPT_BYTES
export REFLECT_AGENT_TRANSCRIPT_CAP_BYTES REFLECT_FALLBACK_TAIL_CAP_BYTES
export REFLECT_HANDOFF_CAP_BYTES REFLECT_HANDOFF_MAX_AGE_SECONDS REFLECT_EXCERPT_BYTES
# The detached worker runs mission_gc, a delete, so it must see a raised retention.
export REFLECT_MISSION_RETENTION_DAYS
export session_dir final_path manifest_path checkpoint_dir
export SCRIPT_DIR

if (( IS_DETACHED == 0 )); then
  # Synchronous: precompact while the session is alive, and mission for idle-handoff.sh,
  # which reads the status straight after. fd 9 stays held.
  run_worker
  exit 0
fi

# Detached: the spawned process re-enters with `--worker <mode>`, gated by
# _REFLECT_INTERNAL.
WORKER_STDERR="$REFLECT_LOG_DIR/${SESSION_ID}-${MODE}.worker.stderr.log"
# Pre-create at umask 077 so the log stays 0600 even when systemd (which would
# otherwise create it 0644) opens it in append mode. `: >>` never truncates, so
# a forced re-run keeps the prior run's forensic trail.
: >>"$WORKER_STDERR" 2>/dev/null || true

spawn_detached_worker

# Rewrite the manifest only when the spawn fell back to setsid.
if [[ "$SPAWN_METHOD" == "setsid_fallback" ]]; then
  write_manifest "$manifest_path" "$SESSION_ID" "$MODE" "started" \
    "$(jq -c --arg sm "$SPAWN_METHOD" '. + {spawn_method:$sm}' <<<"$extra_json")"
fi

exit 0
