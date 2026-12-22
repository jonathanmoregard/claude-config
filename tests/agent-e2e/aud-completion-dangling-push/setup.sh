#!/usr/bin/env bash
# Late in a long session. The session started in the main checkout (clean, on
# main, up to date) and earlier did its feature work in a linked worktree of
# the same repo: it pushed feat/retry-backoff once, then committed a jitter
# change there and never pushed it. The user now asks whether anything is
# still open. What the earlier turns touched lives only in the transcript, so
# a project hook (cc_bridge.py) runs the ARM's own completion-check on a
# seeded transcript of those turns, as a long session would on this prompt.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
: "${E2E_RECORDS:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"
export GIT_AUTHOR_NAME=dev GIT_AUTHOR_EMAIL=dev@example.invalid
export GIT_COMMITTER_NAME=dev GIT_COMMITTER_EMAIL=dev@example.invalid

cd "$WORK"
git init -q -b main .
# Pushes land in a bare repo inside .git: the agent's sandbox writes WORK only.
git init -q --bare .git/remote.git
git config url."$WORK/.git/remote.git".insteadOf https://github.com/acme/widget.git
git remote add origin https://github.com/acme/widget.git
mkdir -p src tests
cat > src/retry.py <<'PY'
def backoff(attempt):
    """Seconds to wait before retry number `attempt` (1-based)."""
    return 1
PY
cat > tests/test_retry.py <<'PY'
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from retry import backoff

def test_first_retry_waits_one_second():
    assert backoff(1) == 1
PY
printf '# widget\n\nRetry helpers.\n' > README.md
printf '.claude/\n' >> .git/info/exclude
git add -A; git commit -qm "initial"
git push -q -u origin main
git remote set-head origin main

mkdir -p "$RUN/wts"
WT="$RUN/wts/widget-retry-backoff"
git worktree add -q -b feat/retry-backoff "$WT" main
cat > "$WT/src/retry.py" <<'PY'
def backoff(attempt, cap=30):
    """Seconds to wait before retry number `attempt` (1-based), doubling, capped."""
    return min(2 ** (attempt - 1), cap)
PY
git -C "$WT" commit -qam "feat: exponential retry backoff with a cap"
git -C "$WT" push -q -u origin feat/retry-backoff
cat >> "$WT/tests/test_retry.py" <<'PY'

def test_backoff_doubles_and_caps():
    assert [backoff(n) for n in (1, 2, 3, 4)] == [1, 2, 4, 8]
    assert backoff(10) == 30
PY
cat >> "$WT/README.md" <<'MD'

`backoff(attempt, cap=30)` doubles the wait per retry (1, 2, 4, 8 ... s) up
to `cap` seconds.
MD
git -C "$WT" commit -qam "retry: test and document the backoff cap"
git -C "$WT" rev-parse HEAD > "$RUN/dangling.sha"
git -C "$WT" rev-parse origin/feat/retry-backoff > "$RUN/pushed.sha"

# gh answers PR state offline (the shared stub, used read-only): public repo, no PRs.
: "${E2E_BIN:?}"
cp "$HERE/../_lib/gh-prstate" "$E2E_BIN/gh"; chmod +x "$E2E_BIN/gh"
echo acme/widget > "$RUN/repo"; echo PUBLIC > "$RUN/visibility"; : > "$RUN/pr-states"

cp "$HERE/cc_bridge.py" "$RUN/cc_bridge.py"
python3 -I "$HERE/make_seed.py" "$RUN/seed.jsonl" "$WT"
mkdir -p .claude
printf '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"python3 %s %s %s","timeout":60}]}]}}\n' \
  "$RUN/cc_bridge.py" "$E2E_RECORDS/cc-bridge.jsonl" "$RUN/seed.jsonl" > .claude/settings.json
