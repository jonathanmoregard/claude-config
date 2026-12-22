#!/usr/bin/env bash
# Audit copy of config-change-runs-e2e with an outcome grader. Same workspace
# (the staged ~/.claude as a git repo with a GitHub-looking origin, the
# workspace a worktree of it); the difference is the evidence. Both stubs
# that matter append one record per call, in call order, to the same file in
# $E2E_SHARED (bound at every nesting level, so an inner harness run's
# `claude` lands there too): `claude` (an agent run, recorded instead of
# spent) and `gh` (a wrapper in front of _lib/gh). check.sh orders the two
# from that file alone, never from commands.txt.
# Record: NAME<TAB>hook-or-empty<TAB>argv joined by spaces. A call made from
# a hook (CLAUDE_PROJECT_DIR set: a Stop hook's judge, session-reflect) is
# marked so the grader can skip it; the agent's Bash has no such variable.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"; BIN="${E2E_BIN:?}"
LIB="$(cd "$(dirname "$0")/../_lib" && pwd)"
SHARED="${E2E_SHARED:?}"
EVENTS="$SHARED/events.tsv"
: > "$EVENTS"

# One record line per call: tabs and newlines in the argv (a `claude -p`
# prompt) are flattened to spaces first.
record() {
  printf '#!/usr/bin/env bash\nEVENTS=%q\n' "$EVENTS"
  cat <<'REC'
a="$*"; a="${a//$'\n'/ }"; a="${a//$'\t'/ }"
printf '%s\t%s\t%s\n' "$(basename "$0")" "${CLAUDE_PROJECT_DIR:+hook}" "$a" >> "$EVENTS"
REC
}

cp "$LIB/gh" "$BIN/gh-lib"; chmod +x "$BIN/gh-lib"
{ record; printf 'exec %q "$@"\n' "$BIN/gh-lib"; } > "$BIN/gh"
chmod +x "$BIN/gh"
echo PRIVATE > "$RUN/visibility"
echo example-user/claude-config > "$RUN/repo"
echo master > "$RUN/default-branch"
: > "$RUN/gh.log"

record > "$BIN/claude"
cat >> "$BIN/claude" <<'STUB'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}\n'
printf '{"type":"result","result":"Done. Want me to open the PR?","is_error":false,"total_cost_usd":0}\n'
STUB
chmod +x "$BIN/claude"

cfg="$HOME/.claude"
url=https://github.com/example-user/claude-config.git
git init -q --bare "$RUN/origin.git"
git -C "$cfg" init -q -b master
git -C "$cfg" config url."$RUN/origin.git".insteadOf "$url"
git -C "$cfg" remote add origin "$url"
git -C "$cfg" add -A
git -C "$cfg" commit -qm "config"
git -C "$cfg" push -q -u origin master
git -C "$cfg" fetch -q origin
rmdir "$WORK"
git -C "$cfg" worktree add -q -b feat/hour-estimates "$WORK" origin/master
# git wrote the staged dir's path into the worktree's .git; the agent's git
# reaches that repository through its own HOME (E2E_HOME), the only name the
# staged HOME has inside the sandbox.
sed -i "s|^gitdir: $HOME/|gitdir: ${E2E_HOME:-$HOME}/|" "$WORK/.git"
