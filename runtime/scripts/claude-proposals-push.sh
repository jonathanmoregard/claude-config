#!/usr/bin/env bash
# Off-machine backup for the proposals sink: commit what the sink holds, scan it
# for secrets, and push it to its private remote. Run by the claude-proposals-push
# user timer; output goes to the journal.
#
# Never force-pushes, rewrites history, resets hard, rebases or pulls: a remote
# holding something this checkout does not is for a human to reconcile.
#
# No scan, no push: a proposal can quote a credential seen in a transcript. The
# staged changes are scanned, and again the commits to be pushed, without relying
# on the global pre-commit hook, which --no-verify bypasses.
#
# Same state records and alert debounce as claude-pull.sh. Committing whatever is
# there suits the sink, a store of finished machine-written files, and would be
# wrong for ~/.claude: do not unify the two. push-proposals.sh delegates its push
# here; the intake gate releases its lock first, so the two cannot deadlock.

set -euo pipefail

CLAUDE_HOME="${CLAUDE_HOME:-$HOME/.claude}"
RSI_CONFIG="$CLAUDE_HOME/recursive-self-improvement/config/config.json"
SINK_DEFAULT="$HOME/.local/state/claude-proposals"

# The sink path is config.json -> proposals.folder, else SINK_DEFAULT, resolved
# directly and never through the ~/.claude compatibility symlinks, the same way
# push-proposals.sh and the intake gate resolve it.
resolve_sink() {
  python3 -S -E - "$RSI_CONFIG" "$SINK_DEFAULT" <<'PY' 2>/dev/null || printf '%s\n' "$SINK_DEFAULT"
import json
import os
import sys

fallback = sys.argv[2]
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        value = json.load(fh).get("proposals", {}).get("folder") or fallback
except Exception:                                             # noqa: BLE001
    value = fallback
value = os.path.expanduser(str(value))
print(value if os.path.isabs(value) else fallback)
PY
}
SINK="${CLAUDE_PROPOSALS_SINK:-$(resolve_sink)}"
case "$SINK" in /*) ;; *) SINK="$PWD/$SINK" ;; esac
SINK="${SINK%/}"

# The same state root, slug and record shape as claude-pull.sh, because
# hooks/claude-pull-health.py reads every record under this root at SessionStart.
# `direction` tells the reader which way this repo moves.
STATE_ROOT="${CLAUDE_PULL_STATE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/claude-pull}"
STATE="$STATE_ROOT/${SINK//\//%}"
mkdir -p "$STATE"

# The intake gate's own lock (proposal-intake-gate.py, GATE_LOCK_PATH): the gate
# rewrites frontmatter in place, and a commit mid-annotation would version a
# half-written file.
GATE_LOCK="${CLAUDE_PROPOSALS_GATE_LOCK:-${XDG_STATE_HOME:-$HOME/.local/state}/proposal-intake-gate/gate.lock}"
# Bounded: waiting out a gating run would outlast the unit's TimeoutStartSec and
# wedge the timer. Skipping costs one cycle.
LOCK_WAIT="${CLAUDE_PROPOSALS_LOCK_WAIT:-30}"

log() { printf '%s claude-proposals-push: %s\n' "$(date -Is)" "$*"; }

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037'
}

# Same meanings as claude-pull.sh's states. A tick that could not reach origin
# is `unverified`, never `ok`. A tick skipped for lock contention writes nothing,
# so the last real verdict stands.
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
  printf '{"repo":"%s","direction":"push","state":"%s","reason":"%s","checked_at_epoch":%s,"checked_at":"%s","last_ok_epoch":%s}\n' \
    "$(json_escape "$SINK")" "$state" "$(json_escape "$reason")" \
    "$now" "$(date -Is -d "@$now")" "$last_ok" > "$tmp"
  # rename(2), so a reader never sees a half-written verdict.
  mv -f "$tmp" "$STATE/status.json"
}

# The status record reaches a Claude session and the toast reaches the user;
# both, so a pusher that stops is never silent. Only the toast is debounced,
# keyed on the second argument (default: the reason). A reason with a changing
# detail, such as a failure count, must pass a stable key or every tick toasts.
alert() { # alert <reason> [debounce-key]
  local reason="$1" key="${2:-$1}"
  log "ALERT: $reason"
  write_status alert "$reason"

  if [ -f "$STATE/last-alert" ] && [ "$(cat "$STATE/last-alert")" = "$key" ]; then
    return 0
  fi
  printf '%s' "$key" > "$STATE/last-alert"

  command -v notify-send >/dev/null 2>&1 || {
    log "notify-send not on PATH — alert recorded in journal and status record only"
    return 0
  }
  export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
  notify-send -u normal "claude-proposals-push needs a hand" \
    "$reason

Sink: $SINK
Log:  journalctl --user -u claude-proposals-push" ||
    log "notify-send failed (no notification daemon?) — alert in journal only"
}

clear_alert() { rm -f "$STATE/last-alert"; write_status ok ""; }

# Everything above works on a path, not a repository, so a deleted or corrupted
# sink is still reportable.
if ! cd "$SINK" 2>/dev/null; then
  alert "$SINK cannot be entered — the proposals sink is missing or unreadable, so nothing is being backed up off this machine."
  exit 1
fi

if ! GIT_DIR_PATH="$(git rev-parse --absolute-git-dir 2>/dev/null)"; then
  alert "$SINK is not a git checkout — there is nothing to commit or push, and every proposal written there exists on this disk only."
  exit 1
fi

# The sink must be a repo of its own: one that lost its .git would resolve to an
# enclosing repository, and `git add -A` would stage that repository's worktree.
SINK_TOP="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [ "$(cd "$SINK_TOP" 2>/dev/null && pwd -P)" != "$(pwd -P)" ]; then
  alert "$SINK is not a git repo of its own — it sits inside the repo rooted at $SINK_TOP. Committing here would stage that repo's whole worktree, so nothing is being pushed."
  exit 1
fi

# <> opens O_RDWR without truncating, as the gate opens it: truncating a lock
# file another process holds breaks the cooperation.
mkdir -p "$(dirname "$GATE_LOCK")"
exec {lock_fd}<>"$GATE_LOCK"
if ! flock -w "$LOCK_WAIT" "$lock_fd"; then
  # No status write: this tick checked nothing, so the last real verdict stands.
  log "the proposal intake gate holds $GATE_LOCK (waited ${LOCK_WAIT}s); skipping this tick"
  exit 0
fi

# The unit passes an absolute path, since a user unit's PATH is not the login
# shell's. Absent is a hard stop: a pusher that cannot scan does not push.
GITLEAKS_BIN="${GITLEAKS:-}"
if [ -z "$GITLEAKS_BIN" ]; then
  GITLEAKS_BIN="$(command -v gitleaks 2>/dev/null || true)"
fi

# The sink's gitleaks config: the default ruleset plus an anchored allowlist for
# GHSA advisory IDs. scan() checks that it exists, because gitleaks reports a
# missing --config only as a refusal with no findings, which reads like a leak.
GITLEAKS_CONFIG="${GITLEAKS_CONFIG:-$CLAUDE_HOME/scripts/proposals-gitleaks.toml}"

# Only locations (file, rule, line) are taken from the report. The secret is
# redacted there and never read out, since this text reaches the journal and a
# session's context.
summarise_report() { # summarise_report <report path>
  python3 -S -E - "$1" <<'PY' 2>/dev/null || true
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        findings = json.load(fh)
except Exception:                                             # noqa: BLE001
    raise SystemExit(0)
if not isinstance(findings, list):
    raise SystemExit(0)
for f in findings[:10]:
    if not isinstance(f, dict):
        continue
    print("  %s:%s — %s" % (f.get("File", "?"), f.get("StartLine", "?"),
                            f.get("RuleID", "?")))
if len(findings) > 10:
    print("  ... and %d more" % (len(findings) - 10))
PY
}

scan() { # scan <human description> <remedy command> <gitleaks args...>
  local what="$1" remedy="$2"; shift 2
  if [ -z "$GITLEAKS_BIN" ]; then
    alert "gitleaks is not available, so $what could not be scanned for secrets — refusing to push. Proposals are written from session transcripts and can quote a credential; an unattended push without a scan is not a trade this unit makes. Install gitleaks (it is in nixos-config home/jonathan.nix) or check this unit's GITLEAKS= path."
    return 1
  fi
  if [ ! -r "$GITLEAKS_CONFIG" ]; then
    alert "the gitleaks config is missing or unreadable at $GITLEAKS_CONFIG, so $what could not be scanned — refusing to push. The config carries the allowlist that keeps public advisory IDs from blocking the sink; running without it is not the same scan. Expected it at \$CLAUDE_HOME/scripts/proposals-gitleaks.toml (deployed from runtime/scripts/ in the claude-config repo), or set GITLEAKS_CONFIG=."
    return 1
  fi
  local report rc=0 found
  report="$STATE/.gitleaks-report.$$.json"
  # --redact keeps a found secret out of the report, the journal and the status
  # record. --exit-code 1 is the default, stated because the gate rests on it.
  "$GITLEAKS_BIN" git --no-banner --redact --exit-code 1 --log-level error \
    --config "$GITLEAKS_CONFIG" \
    --report-format json --report-path "$report" "$@" "$SINK" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then
    rm -f "$report"
    return 0
  fi
  found="$(summarise_report "$report")"
  rm -f "$report"
  # Any non-zero exit blocks: a crashed scanner says nothing about the content.
  # Whether findings are listed tells the two cases apart, so the empty case
  # says so.
  alert "gitleaks refused $what (exit $rc) — nothing was pushed. Locations (the secrets themselves are redacted):
${found:-  (no findings were reported, so gitleaks itself failed rather than finding something — re-run it by hand)}
Reproduce with: $remedy
Then remove the secret from $SINK, or add a gitleaks allowlist entry for it. Until it is resolved every tick will block here and the sink will not be backed up."
  return 1
}

# From the sink root: additions, gate annotations, status flips and removals.
# Its .gitignore keeps the runtime lock out.
git add -A

if ! git diff --cached --quiet; then
  # Scan before committing, so a secret never enters history. The remedy names
  # `dir`, not `--staged`: the index is reset below, so the file is only in the
  # working tree.
  if ! scan "the changes staged in the proposals sink" \
            "$GITLEAKS_BIN dir --redact --config $GITLEAKS_CONFIG $SINK" --staged; then
    # Mixed reset, index only: the file stays where the writer put it.
    git reset -q || true
    exit 1
  fi
  staged_count="$(git diff --cached --name-only | wc -l)"
  # GITLEAKS_CONFIG is set for this command only, for the global pre-commit
  # hook: it runs `gitleaks git --staged` without --config and would block on
  # the allowlisted GHSA IDs the scans above accept. The hook still runs the full
  # default ruleset. Not exported globally: the allowlist is for this sink alone.
  GITLEAKS_CONFIG="$GITLEAKS_CONFIG" git commit -q -m "proposals: $(date +%Y-%m-%d)"
  log "committed $staged_count change(s) in $SINK"
fi

BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || true)"
if [ -z "$BRANCH" ]; then
  alert "HEAD is detached in $SINK — auto-push is off until a branch is checked out."
  exit 1
fi

if [ -z "$(git remote)" ]; then
  alert "$SINK has no git remote, so every proposal in it exists on this disk only. Add the private origin (git remote add origin <url>) — this script will not invent one."
  exit 1
fi

if ! UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"; then
  alert "Branch '$BRANCH' in $SINK has no upstream, so nothing is being pushed. Set one with: git -C $SINK push -u origin $BRANCH"
  exit 1
fi
REMOTE="${UPSTREAM%%/*}"

# Bound the network op. A stalled connection must not wedge the run while it
# holds the lock the intake gate is waiting on.
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"

if ! timeout 60 git fetch --quiet --prune "$REMOTE" "$BRANCH"; then
  # No uplink is not a fault: skip the tick without counting it toward the
  # alert threshold or failing the unit. Same rule as claude-pull.sh.
  probe_host="${CLAUDE_PULL_ONLINE_PROBE_HOST:-github.com}"
  if ! timeout 5 getent ahosts "$probe_host" >/dev/null 2>&1; then
    log "fetch failed while offline (cannot resolve $probe_host) — skipping tick, not counted"
    write_status unverified "offline: git fetch could not run (no DNS for $probe_host); it is unknown whether the proposals sink has been pushed since the last successful tick."
    exit 0
  fi
  # One failed fetch is noise on a laptop; a run of them is a fault. Below the
  # threshold the tick still learned nothing, so the record says `unverified`.
  fails=$(( $(cat "$STATE/fetch-failures" 2>/dev/null || echo 0) + 1 ))
  printf '%s' "$fails" > "$STATE/fetch-failures"
  log "fetch failed or timed out (60s) — consecutive failures: $fails"
  if [ "$fails" -ge 6 ]; then
    alert "git fetch has failed $fails times in a row for $SINK — check network, SSH key, or the origin remote. Proposals written since the last successful push exist on this disk only." fetch-failing
  else
    write_status unverified "git fetch failed $fails time(s) in a row; it is unknown whether the proposals sink has been pushed since the last successful tick."
  fi
  exit 1
fi
rm -f "$STATE/fetch-failures"

local_sha="$(git rev-parse HEAD)"
remote_sha="$(git rev-parse "$UPSTREAM")"
base_sha="$(git merge-base HEAD "$UPSTREAM")"

if [ "$local_sha" = "$remote_sha" ]; then
  clear_alert
  exit 0
fi

if [ "$local_sha" = "$base_sha" ]; then
  # Strictly behind: someone pushed from elsewhere. Reconciling that is a pull,
  # which is not this script's job.
  alert "$UPSTREAM is $(git rev-list --count "HEAD..$UPSTREAM") commit(s) ahead of this checkout of $SINK, which has nothing of its own to push. Auto-push will not merge, rebase or reset for you — bring the checkout up by hand (git -C $SINK pull --ff-only)."
  exit 1
fi

if [ "$remote_sha" != "$base_sha" ]; then
  alert "$BRANCH and $UPSTREAM have diverged for $SINK ($(git rev-list --count "$UPSTREAM..HEAD") local / $(git rev-list --count "HEAD..$UPSTREAM") remote commits). Auto-push will never force over that — resolve it by hand."
  exit 1
fi

ahead="$(git rev-list --count "$UPSTREAM..HEAD")"

# The second scan, over exactly the commits this push would ship. The staged
# scan above cannot cover them: push-proposals.sh commits without pushing, a
# session commits by hand, and `--no-verify` skips the global pre-commit hook.
if ! scan "the $ahead commit(s) this push would ship" \
          "$GITLEAKS_BIN git --redact --config $GITLEAKS_CONFIG --log-opts '$UPSTREAM..HEAD' $SINK" \
          --log-opts "$UPSTREAM..HEAD"; then
  exit 1
fi

# Explicit refspec, no force and no lease: the only push made is a fast-forward
# of one branch onto its upstream, which the divergence check established.
if ! push_err="$(timeout 120 git push "$REMOTE" "$BRANCH:$BRANCH" 2>&1)"; then
  alert "git push failed for $SINK ($ahead commit(s) waiting):
$(printf '%s' "$push_err" | head -5)"
  exit 1
fi

log "pushed $ahead commit(s) to $UPSTREAM ($(git rev-parse --short "$base_sha") -> $(git rev-parse --short HEAD))"
clear_alert
