#!/usr/bin/env bash
# Has a headless Claude agent commit and push pending changes in a git repo; run
# from system cron. Lives inside the repo it syncs, unless SYNC_REPO names it.

set -euo pipefail

# SYNC_REPO syncs a repo without planting this file in it, as public forks need:
# local automation must not land in their tree or in an upstream PR.
REPO="${SYNC_REPO:-$(cd "$(dirname "$0")" && pwd)}"
CLAUDE="$(command -v claude)"

if [ ! -d "$REPO/.git" ]; then
  echo "sync-agent: $REPO is not a git repository — aborting" >&2
  exit 1
fi

cd "$REPO"

# Shared with scripts/claude-pull.sh: a fast-forward between `git add` and
# `git push` would break the push or fold others' commits into the agent's.
# Non-blocking: a skipped run retries next tick, and waiting out a multi-minute
# Claude call would stall the pull timer.
exec {sync_lock_fd}>"$REPO/.git/claude-sync.lock"
flock -n "$sync_lock_fd" || {
  echo "sync-agent: another sync/pull run holds the lock in $REPO; skipping"
  exit 0
}

# Nobody reads cron output, so failures also raise a desktop notification. The log
# line comes first and always works; the notification is best effort, and its own
# failure is logged.
notify_failure() {
  local reason="$1"
  echo "sync-agent: FAILED in $REPO — $reason" >&2

  if ! command -v notify-send >/dev/null 2>&1; then
    echo "sync-agent: notify-send not on PATH — failure recorded in log only" >&2
    return 0
  fi

  # cron has no session bus; use the user bus, as the home-manager units do.
  export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"

  if ! notify-send -u critical "repo-autosync FAILED: $(basename "$REPO")" \
    "$reason

Repo: $REPO
Log:  $REPO/sync.log"; then
    echo "sync-agent: notify-send failed (no notification daemon on session bus?) — failure recorded in log only" >&2
  fi
}

# Catch-all for what set -e kills outside the explicit checks (detached HEAD, git
# failing mid-run).
trap 'rc=$?; notify_failure "unexpected error (exit $rc) at line $LINENO"' ERR

if [ -z "$(git status --porcelain)" ]; then
  exit 0
fi

# Files this run could commit: tracked changes plus untracked, unignored files. Both
# guards scan only these; a worktree scan would walk ignored runtime dirs, hundreds
# of MB of transcripts in ~/.claude.
candidates=()
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue # skip deletions
  candidates+=("$f")
done < <(
  {
    git diff --name-only -z HEAD
    git ls-files --others --exclude-standard -z
  } | sort -zu
)

if [ ${#candidates[@]} -eq 0 ]; then
  exit 0
fi

# Oversized files are nearly always misplaced data, and once pushed only a history
# rewrite removes them, so this fails closed. Override per repo with
# SYNC_MAX_FILE_BYTES.
MAX_FILE_BYTES="${SYNC_MAX_FILE_BYTES:-5242880}" # 5 MiB
oversized=""
for f in "${candidates[@]}"; do
  size="$(stat -c %s "$f")"
  if [ "$size" -gt "$MAX_FILE_BYTES" ]; then
    oversized+="  $(numfmt --to=iec --suffix=B "$size")  $f"$'\n'
  fi
done

if [ -n "$oversized" ]; then
  {
    echo "sync-agent: oversized file(s) pending in $REPO — aborting auto-sync"
    echo "  ceiling: $(numfmt --to=iec --suffix=B "$MAX_FILE_BYTES") (override: SYNC_MAX_FILE_BYTES)"
    echo "$oversized"
    echo "Resolve by moving the data out of the repo or adding it to .gitignore."
  } >&2
  notify_failure "Oversized file(s) pending — nothing committed.
$oversized
Move the data out of the repo or .gitignore it."
  exit 1
fi

# Without a secret scan an accidental secret would be auto-pushed, so a missing
# gitleaks aborts too.
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "sync-agent: gitleaks not installed — refusing to auto-push without secret scan" >&2
  notify_failure "gitleaks not on PATH — refusing to auto-push without a secret scan. Nothing committed."
  exit 1
fi

leaked=""
for f in "${candidates[@]}"; do
  if ! gitleaks dir --no-banner --redact --exit-code 1 --log-level error "$f" >&2; then
    leaked+="  $f"$'\n'
  fi
done

if [ -n "$leaked" ]; then
  {
    echo "sync-agent: gitleaks found secrets in $REPO — aborting auto-sync"
    echo "$leaked"
  } >&2
  notify_failure "gitleaks found secrets — nothing committed.
$leaked
Remove the secret or add a gitleaks allowlist entry."
  exit 1
fi

BRANCH="$(git symbolic-ref --short HEAD)"

# A generated helper lets the agent ignore runtime state instead of committing it.
# A command, not the Edit tool, because --allowedTools cannot path-scope Edit/Write:
# this can only append ignore rules to one file. Rewritten every run and kept under
# .git/, so it never becomes a pending change itself.
case "${SYNC_IGNORE_TARGET:-gitignore}" in
  exclude)   IGNORE_FILE="$REPO/.git/info/exclude"; IGNORE_LABEL=".git/info/exclude (local-only, never committed)" ;;
  gitignore) IGNORE_FILE="$REPO/.gitignore";        IGNORE_LABEL=".gitignore (tracked — commit it)" ;;
  *) echo "sync-agent: SYNC_IGNORE_TARGET must be 'gitignore' or 'exclude'" >&2; exit 1 ;;
esac

IGNORE_TOOL="$REPO/.git/sync-agent-ignore"
{
  printf '#!/usr/bin/env bash\n'
  printf '# Generated by sync-agent.sh on every run — edits are overwritten.\n'
  printf 'set -euo pipefail\n'
  printf 'REPO=%q\n' "$REPO"
  printf 'TARGET=%q\n' "$IGNORE_FILE"
  cat <<'HELPER'
reason="runtime state"
patterns=()
while [ $# -gt 0 ]; do
  case "$1" in
    --reason) reason="${2-}"; shift 2 ;;
    --) shift; while [ $# -gt 0 ]; do patterns+=("$1"); shift; done ;;
    -*) echo "sync-agent-ignore: unknown flag: $1" >&2; exit 2 ;;
    *) patterns+=("$1"); shift ;;
  esac
done

if [ ${#patterns[@]} -eq 0 ]; then
  echo 'usage: sync-agent-ignore [--reason "why"] PATTERN [PATTERN...]' >&2
  exit 2
fi

# Fail the whole call on a bad pattern rather than applying it partially —
# a half-applied ignore set is harder to reason about than none.
for p in "${patterns[@]}"; do
  case "$p" in
    "" | " "*) echo "sync-agent-ignore: refusing empty/blank pattern" >&2; exit 1 ;;
    "!"*) echo "sync-agent-ignore: refusing negation '$p' — un-ignoring can expose files an existing rule deliberately hides" >&2; exit 1 ;;
    "*" | "**" | "/" | "." | "./" | "*/" | "**/")
      echo "sync-agent-ignore: refusing '$p' — that ignores the entire repo" >&2; exit 1 ;;
  esac
  if [ "$p" != "${p%$'\n'*}" ]; then
    echo "sync-agent-ignore: refusing pattern containing a newline" >&2; exit 1
  fi
  tracked="$(git -C "$REPO" ls-files -- "$p" 2>/dev/null | head -3 || true)"
  if [ -n "$tracked" ]; then
    {
      echo "sync-agent-ignore: refusing '$p' — it matches files already tracked in git:"
      printf '%s\n' "$tracked" | sed 's/^/    /'
      echo "  Ignoring a tracked file is a no-op; git keeps committing it."
      echo "  If it is genuinely runtime state, 'git rm --cached' it first, then re-run this."
    } >&2
    exit 1
  fi
done

new=()
for p in "${patterns[@]}"; do
  if [ -f "$TARGET" ] && grep -qxF -- "$p" "$TARGET"; then
    echo "sync-agent-ignore: '$p' already present — skipping"
  else
    new+=("$p")
  fi
done

if [ ${#new[@]} -eq 0 ]; then
  exit 0
fi

mkdir -p "$(dirname "$TARGET")"
{
  printf '\n# %s (repo-autosync, %s)\n' "$reason" "$(date -u +%Y-%m-%d)"
  printf '%s\n' "${new[@]}"
} >> "$TARGET"

echo "sync-agent-ignore: added to $TARGET:"
printf '  %s\n' "${new[@]}"
HELPER
} > "$IGNORE_TOOL"
chmod 755 "$IGNORE_TOOL"

PROMPT="There are uncommitted changes in $REPO.

FIRST, triage them. Generated and runtime files must NOT be committed: logs, caches, build output, per-run or per-session state, PID and lock files, timestamped .bak-* backups, coverage and profiling output, downloaded artifacts — anything a tool rewrites on its own. To ignore those instead of committing them, run:

  $IGNORE_TOOL --reason \"<short why>\" <pattern> [<pattern>...]

It appends to $IGNORE_LABEL. It refuses a pattern that matches already-tracked files; when a tracked file is genuinely runtime state, 'git rm --cached' it first and then ignore it. Check your work with 'git check-ignore -v <path>'.

THEN commit what is left — source, config, docs, notes. Group into logical commits using your own judgment: related files together, unrelated changes separate. Use concise conventional commit messages (e.g. 'chore: sync ghostty config'). Commit the ignore-rule change too when you made one.

If you cannot tell whether something is runtime state or real content, leave it untracked and uncommitted rather than guessing — that outcome is logged for human review, not treated as a failure.

After all commits are done, push origin $BRANCH once. Do nothing else."

# Claude Code prints usage-limit and "API Error" messages to stdout and still exits
# 0, so the exit code cannot tell them from a finished sync. The output only explains
# a failure the checks below detect, never declares one, so a commit message
# containing "API Error" cannot fake a failure.
claude_rc=0
claude_out="$(
  "$CLAUDE" \
    --model claude-sonnet-4-6 \
    --allowedTools "Read Bash(git status:*) Bash(git diff:*) Bash(git add:*) Bash(git commit:*) Bash(git push:*) Bash(git log:*) Bash(git rm:*) Bash(git check-ignore:*) Bash($IGNORE_TOOL:*)" \
    -p "$PROMPT" 2>&1
)" || claude_rc=$?
printf '%s\n' "$claude_out"

api_hint="$(printf '%s\n' "$claude_out" |
  grep -iE 'usage limit|rate limit|API Error|Invalid API key|Credit balance|/login' |
  head -3 || true)"
if [ -n "$api_hint" ]; then
  api_hint="
Claude reported:
$api_hint"
fi

if [ "$claude_rc" -ne 0 ]; then
  notify_failure "claude exited $claude_rc — changes still uncommitted.
Usual causes: usage limit reached, expired auth (claude /login), or API unreachable.$api_hint"
  exit 1
fi

# The agent can stop early or fail to push, so verify. Only tracked changes count as
# incomplete: the agent decides what belongs in the repo, and an untracked file it
# leaves behind would otherwise report a failure forever. Those are logged instead.
tracked_dirty="$(git status --porcelain --untracked-files=no)"
unpushed="$(git log --oneline "origin/$BRANCH..$BRANCH" 2>/dev/null || true)"

if [ -n "$tracked_dirty" ]; then
  notify_failure "claude exited 0 but tracked changes are still uncommitted — sync incomplete.
$(printf '%s\n' "$tracked_dirty" | head -20)$api_hint"
  exit 1
fi

if [ -n "$unpushed" ]; then
  notify_failure "Commits were made but not pushed — origin/$BRANCH is behind.
$(printf '%s\n' "$unpushed" | head -10)$api_hint"
  exit 1
fi

skipped="$(git ls-files --others --exclude-standard)"
if [ -n "$skipped" ]; then
  {
    echo "sync-agent: synced $REPO; left $(printf '%s\n' "$skipped" | wc -l) file(s) untracked by agent judgment:"
    printf '%s\n' "$skipped" | head -20 | sed 's/^/  ?? /' || true
    echo "  (.gitignore them if this is recurring runtime state)"
  } >&2
fi
