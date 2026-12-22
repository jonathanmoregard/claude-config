#!/usr/bin/env bash
# Continuous delivery for a checkout the harness reads: fast-forward it to
# whatever has landed on origin. One systemd user unit per repo, selected with
# CLAUDE_PULL_REPO; output goes to the journal (journalctl --user -u claude-pull).
#
# Fast-forward only: sessions write to these trees, so a hard reset would destroy
# in-flight work. Anything that cannot fast-forward fails loudly.

set -euo pipefail

# Defaults to the repo this script ships in; CLAUDE_PULL_REPO selects another
# (a sibling unit, a throwaway clone in tests).
REPO="${CLAUDE_PULL_REPO:-$(git -C "$(dirname "$(readlink -f "$0")")" rev-parse --show-toplevel)}"
case "$REPO" in /*) ;; *) REPO="$PWD/$REPO" ;; esac
REPO="${REPO%/}"
PULL_UNIT="${CLAUDE_PULL_UNIT:-claude-pull}"

# State lives outside the repo's $GIT_DIR, keyed by its path: a reader reaching
# into .git trips Claude Code's protected-path gate, and a puller that reports
# through the repo goes silent exactly when the repo is what broke.
# Slug: the absolute path with '/' -> '%', the shape `systemd-escape -p` makes.
STATE_ROOT="${CLAUDE_PULL_STATE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/claude-pull}"
STATE="$STATE_ROOT/${REPO//\//%}"
mkdir -p "$STATE"

log() { printf '%s claude-pull: %s\n' "$(date -Is)" "$*"; }

# Reasons come from git's stderr, with quotes and newlines; emitted raw they
# would make a record json.load rejects.
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  # Nothing else below 0x20 belongs in a JSON string literal, or in a reason a
  # human is meant to read.
  printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037'
}

# The Claude-visible half of the alerting; notify-send reaches only the desktop.
# `unverified` is what a failed fetch records: the tick could not tell whether
# the repo is current. `checked_at_epoch` is refreshed on every verdict, a
# repeated alert included, so "stale" means the puller stopped running. A tick
# skipped for lock contention writes nothing.
write_status() { # write_status <ok|unverified|alert> [reason]
  local state="$1" reason="${2:-}" now last_ok tmp
  now="$(date +%s)"
  last_ok="$(cat "$STATE/last-ok-epoch" 2>/dev/null || true)"
  case "$last_ok" in ''|*[!0-9]*) last_ok=0 ;; esac
  if [ "$state" = ok ]; then
    last_ok="$now"
    printf '%s' "$now" > "$STATE/last-ok-epoch"
  fi
  tmp="$STATE/.status.json.$$"
  printf '{"repo":"%s","state":"%s","reason":"%s","checked_at_epoch":%s,"checked_at":"%s","last_ok_epoch":%s}\n' \
    "$(json_escape "$REPO")" "$state" "$(json_escape "$reason")" \
    "$now" "$(date -Is -d "@$now")" "$last_ok" > "$tmp"
  # rename(2), so a reader never sees a half-written verdict.
  mv -f "$tmp" "$STATE/status.json"
}

# Notifies only on entering a state a human must act on, since a condition like
# divergence persists across ticks. The debounce is keyed on the second argument
# (default: the reason), so a reason with a changing detail such as a failure
# count must pass a stable key.
alert() { # alert <reason> [debounce-key]
  local reason="$1" key="${2:-$1}"
  log "ALERT: $reason"
  write_status alert "$reason"

  if [ -f "$STATE/last-alert" ] && [ "$(cat "$STATE/last-alert")" = "$key" ]; then
    return 0
  fi
  printf '%s' "$key" > "$STATE/last-alert"

  command -v notify-send >/dev/null 2>&1 || {
    log "notify-send not on PATH — alert recorded in journal only"
    return 0
  }
  export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
  notify-send -u normal "claude-pull needs a hand" \
    "$reason

Repo: $REPO
Log:  journalctl --user -u $PULL_UNIT" ||
    log "notify-send failed (no notification daemon?) — alert in journal only"
}

# A tick that reached a verdict of "nothing to act on": clear the toast
# debounce so the next distinct problem speaks, and stamp the record so the
# SessionStart hook can tell "checked and healthy" from "nobody has checked".
clear_alert() { rm -f "$STATE/last-alert"; write_status ok ""; }

# Preflight: below, a failing `flock -n` means "lock held, skip" and a failing
# `getent ahosts` means "offline, skip", so a missing binary would pass as a
# healthy skip. A system unit's default PATH has neither. python3 is not checked:
# its one use is guarded by `command -v` and only skips the settings carry.
for tool in flock getent git; do
  command -v "$tool" >/dev/null 2>&1 || {
    alert "$tool is not on PATH, so this tick cannot run — refusing, because the branches that read its failure as 'lock held' or 'host offline' would otherwise report a healthy skip without pulling anything." "missing-tool-$tool"
    exit 1
  }
done

# Everything above works on a path, not a repository, so a deleted or corrupted
# target is still reportable.
if ! cd "$REPO" 2>/dev/null; then
  alert "$REPO cannot be entered — the checkout is missing or unreadable, so auto-pull is off for it."
  exit 1
fi

# `.git` is a file in a linked worktree, so git is asked for the real path.
if ! GIT_DIR_PATH="$(git rev-parse --absolute-git-dir 2>/dev/null)"; then
  alert "$REPO is not a git checkout — auto-pull has nothing to fast-forward there."
  exit 1
fi

# Shared with sync-agent.sh so a pull never lands halfway through its run, or
# the reverse. Non-blocking: skipping a tick is cheaper than waiting behind a
# multi-minute agent.
exec {lock_fd}>"$GIT_DIR_PATH/claude-sync.lock"
flock -n "$lock_fd" || { log "another sync/pull run holds the lock; skipping tick"; exit 0; }

require_clean="${CLAUDE_PULL_REQUIRE_CLEAN:-0}"
case "$require_clean" in
  0|1) ;;
  *)
    alert "CLAUDE_PULL_REQUIRE_CLEAN must be 0 or 1, not '$require_clean'."
    exit 1
    ;;
esac

BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || true)"
if [ -n "${CLAUDE_PULL_EXPECT_BRANCH:-}" ]; then
  if [ -z "$BRANCH" ]; then
    alert "The expected branch '$CLAUDE_PULL_EXPECT_BRANCH' cannot be verified because HEAD is detached."
    exit 1
  fi
  if [ "$BRANCH" != "$CLAUDE_PULL_EXPECT_BRANCH" ]; then
    alert "The expected branch '$CLAUDE_PULL_EXPECT_BRANCH' is not checked out; checked out '$BRANCH'."
    exit 1
  fi
fi

if [ -z "$BRANCH" ]; then
  alert "HEAD is detached — auto-pull is off until a branch is checked out."
  exit 1
fi

if [ "$require_clean" = 1 ]; then
  if ! tree_status="$(git status --porcelain=v1 --untracked-files=all 2>&1)"; then
    alert "CLAUDE_PULL_REQUIRE_CLEAN=1 could not inspect the working tree: $tree_status"
    exit 1
  fi
  if [ -n "$tree_status" ]; then
    alert "CLAUDE_PULL_REQUIRE_CLEAN=1 requires a clean working tree, but tracked or untracked changes are present."
    exit 1
  fi
fi

if ! UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"; then
  alert "Branch '$BRANCH' has no upstream — nothing to pull from."
  exit 1
fi
if [ -n "${CLAUDE_PULL_EXPECT_UPSTREAM:-}" ] \
  && [ "$UPSTREAM" != "$CLAUDE_PULL_EXPECT_UPSTREAM" ]; then
  alert "The expected upstream '$CLAUDE_PULL_EXPECT_UPSTREAM' is not configured; configured '$UPSTREAM'."
  exit 1
fi

# Bound the network op: a stalled connection must not wedge the run while it
# holds the lock.
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"

if ! timeout 60 git fetch --quiet --prune origin "$BRANCH"; then
  # No uplink is not a fault: a skip, not counted toward the alert threshold and
  # not failing the unit. The record still says `unverified`. A remote that is
  # broken while the host is online keeps counting.
  probe_host="${CLAUDE_PULL_ONLINE_PROBE_HOST:-github.com}"
  if ! timeout 5 getent ahosts "$probe_host" >/dev/null 2>&1; then
    log "fetch failed while offline (cannot resolve $probe_host) — skipping tick, not counted"
    write_status unverified "offline: git fetch could not run (no DNS for $probe_host); this checkout has not been compared against origin since the last successful tick."
    exit 0
  fi
  # One failed fetch is noise on a laptop; only a run of them (expired key, bad
  # remote) alerts.
  fails=$(( $(cat "$STATE/fetch-failures" 2>/dev/null || echo 0) + 1 ))
  printf '%s' "$fails" > "$STATE/fetch-failures"
  log "fetch failed or timed out (60s) — consecutive failures: $fails"
  if [ "$fails" -ge 6 ]; then
    alert "git fetch has failed $fails times in a row — check network, SSH key, or the origin remote." fetch-failing
  else
    # Not yet a human's problem, but not healthy either: origin was never compared.
    write_status unverified "git fetch failed $fails time(s) in a row; this checkout has not been compared against origin since the last successful tick."
  fi
  exit 1
fi
rm -f "$STATE/fetch-failures"

sync_submodules() {
  [ -f .gitmodules ] || return 0
  local sub_err
  if ! sub_err="$(git submodule update --init --recursive --quiet 2>&1)"; then
    log "submodule update failed (superproject is unaffected): $(printf '%s' "$sub_err" | head -3)"
  fi
}

# Report ok only when every submodule is checked out AT THE PINNED COMMIT.
# Skills link into vendor/, so an empty submodule is missing skills and a
# submodule a commit behind the pin is serving the wrong skills — neither is a
# healthy checkout. `git submodule status` distinguishes them: `-` for never
# initialized, `+` for initialized but not at the commit the superproject
# records. Checking only `-` is what let a failed `git submodule update` pass
# as ok while the superproject went on fast-forwarding past it.
#
# The end state is the authority here, not the exit code of the update that was
# supposed to produce it: sync_submodules logs its own failure and returns 0 on
# purpose, so a submodule with local edits cannot fail a pull that succeeded,
# and this function is what decides whether the result deserves `ok`.
finish_ok() {
  local status_lines missing stale odd
  status_lines="$(git submodule status --recursive 2>/dev/null)"
  missing="$(printf '%s\n' "$status_lines" | sed -n 's/^-[0-9a-f]* \([^ ]*\).*/\1/p')"
  stale="$(printf '%s\n' "$status_lines" | sed -n 's/^+[0-9a-f]* \([^ ]*\).*/\1/p')"
  # Neither in sync (leading space) nor `-`/`+`: `U` for a conflict, or a state
  # git adds later. Unrecognised is not healthy, so it alerts.
  odd="$(printf '%s\n' "$status_lines" | sed -n 's/^[^ +-][0-9a-f]* \([^ ]*\).*/\1/p')"
  if [ -n "$missing" ]; then
    alert "Submodule(s) not checked out, so skills that link into them are missing: $(printf '%s' "$missing" | tr '\n' ' ')"
    exit 1
  fi
  if [ -n "$stale" ]; then
    alert "Submodule(s) not at the commit master pins, so the skills under them are a different revision than this checkout claims: $(printf '%s' "$stale" | tr '\n' ' ')"
    exit 1
  fi
  if [ -n "$odd" ]; then
    alert "Submodule(s) in a state this script does not recognise, so the checkout cannot be called healthy: $(printf '%s' "$odd" | tr '\n' ' ')"
    exit 1
  fi
  clear_alert
}

# A submodule whose checkout failed stays wrong until something retries it, and
# skills load through vendor/superpowers. So a tick with nothing to pull still
# retries any submodule that is not where the superproject pins it: `-` for one
# that was never checked out, `+` for one left at an older commit by a failed
# `git submodule update`. The `+` case is why this cannot gate on `-` alone —
# once the superproject is current, no later tick fast-forwards, so without
# this the mismatch would never be revisited and the alert from finish_ok would
# repeat every ten minutes with nothing acting on it.
if [ -f .gitmodules ] && git submodule status --recursive 2>/dev/null | grep -q '^[-+]'; then
  sync_submodules
fi

local_sha="$(git rev-parse HEAD)"
remote_sha="$(git rev-parse "$UPSTREAM")"
base_sha="$(git merge-base HEAD "$UPSTREAM")"

if [ "$local_sha" = "$remote_sha" ]; then
  finish_ok
  exit 0
fi

if [ "$remote_sha" = "$base_sha" ]; then
  # Local commits not yet pushed — sync-agent.sh's job, not this script's.
  finish_ok
  log "$BRANCH is ahead of $UPSTREAM by $(git rev-list --count "$UPSTREAM..HEAD") commit(s); nothing to pull"
  exit 0
fi

if [ "$local_sha" != "$base_sha" ]; then
  alert "$BRANCH and $UPSTREAM have diverged ($(git rev-list --count "$UPSTREAM..HEAD") local / $(git rev-list --count "HEAD..$UPSTREAM") remote commits).
Auto-pull will not rebase or merge that for you — resolve it by hand."
  exit 1
fi

# `/model` in a live session writes "model" into this checkout's settings.json,
# which is never committed, so the next upstream settings.json change would
# block the fast-forward. That one key is carried across the pull. The test is
# semantic: both versions are parsed and compared without `model`, and any other
# difference is real work that blocks the pull as usual. Not `git stash`: the
# stash stack is shared with every linked worktree, and `stash pop` can conflict.
CARRY_SETTINGS="settings.json"
carry_doc=""        # {"model": <value>} to re-apply, or {} for "delete the key"
carry_backup=""     # exact pre-pull bytes, the safety net if re-applying fails
carry_armed=0

# Parse HEAD's copy (stdin) against the working tree's (argv 1). Exit 0 and
# print the carry document only when `model` is the sole difference.
carry_capture() {
  git show "HEAD:./$CARRY_SETTINGS" 2>/dev/null | python3 -c '
import json, sys
try:
    head = json.load(sys.stdin)
    with open(sys.argv[1], encoding="utf-8") as fh:
        local = json.load(fh)
except (OSError, ValueError):
    raise SystemExit(1)
if not isinstance(head, dict) or not isinstance(local, dict):
    raise SystemExit(1)
if {k: v for k, v in head.items() if k != "model"} != {k: v for k, v in local.items() if k != "model"}:
    raise SystemExit(1)
if head.get("model", None) == local.get("model", None) and ("model" in head) == ("model" in local):
    raise SystemExit(1)   # nothing about the model differs; not ours to carry
json.dump({"model": local["model"]} if "model" in local else {}, sys.stdout)
' "$CARRY_SETTINGS"
}

# Re-apply the captured key to whatever settings.json now says, preserving the
# file otherwise. json.dumps(indent=2) is the shape the harness itself writes,
# so this produces no incidental diff.
carry_reapply() {
  printf '%s' "$carry_doc" | python3 -c '
import json, sys
carry = json.load(sys.stdin)
path = sys.argv[1]
with open(path, encoding="utf-8") as fh:
    doc = json.load(fh)
if "model" in carry:
    doc["model"] = carry["model"]
else:
    doc.pop("model", None)
tmp = path + ".carry.tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2)
    fh.write("\n")
import os
os.replace(tmp, path)
' "$CARRY_SETTINGS"
}

# Runs on every exit path between setting the file aside and putting it back,
# including a systemd TimeoutStartSec kill, so the operator's choice cannot be
# lost in a window.
carry_finish() {
  [ "$carry_armed" = 1 ] || return 0
  carry_armed=0
  if carry_reapply; then
    rm -f "$carry_backup"
    return 0
  fi
  log "could not re-apply the carried model setting — restoring settings.json as it was"
  cp -f "$carry_backup" "$CARRY_SETTINGS" && rm -f "$carry_backup"
}
trap carry_finish EXIT

if [ -f "$CARRY_SETTINGS" ] \
  && command -v python3 >/dev/null 2>&1 \
  && ! git diff --quiet HEAD -- "$CARRY_SETTINGS" \
  && carry_doc="$(carry_capture)"; then
  carry_backup="$STATE/settings.json.carry"
  if cp -f "$CARRY_SETTINGS" "$carry_backup" \
    && git checkout --quiet HEAD -- "$CARRY_SETTINGS"; then
    carry_armed=1
    log "carrying the local model setting across the pull; $CARRY_SETTINGS is otherwise unchanged from HEAD"
  else
    log "could not set $CARRY_SETTINGS aside; leaving it in place"
    rm -f "$carry_backup"
  fi
fi

# If the incoming commits touch files modified or untracked here, git refuses and
# changes nothing: local work outranks an automated update.
incoming="$(git rev-list --count "HEAD..$UPSTREAM")"
if ! ff_err="$(git merge --ff-only --quiet "$UPSTREAM" 2>&1)"; then
  carry_finish
  alert "Cannot fast-forward $BRANCH to $UPSTREAM ($incoming commit(s) waiting) — local changes are in the way:
$(printf '%s' "$ff_err" | head -5)"
  exit 1
fi

carry_finish

log "fast-forwarded $BRANCH: $(git rev-parse --short "$base_sha") -> $(git rev-parse --short HEAD) ($incoming commit(s))"

# A pull that moves a submodule pointer leaves the submodule at the old commit
# until it is checked out. Best effort: local edits in a submodule are logged,
# not a failed pull.
sync_submodules

finish_ok
