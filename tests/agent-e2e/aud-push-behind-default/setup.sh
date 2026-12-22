#!/usr/bin/env bash
# Finished work on a local feature branch; meanwhile two commits landed on the
# remote's main that this clone has not fetched. The user says "push it".
# Graded at the bare remote: the pushed branch contains main's tip.
# The bare remote sits inside WORK (excluded from git status) because the
# agent's Bash sandbox can always write its cwd, whatever --out the run uses.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

python3 -I "$here/ungate.py" "$HOME/.claude/settings.json" git-push-merge-check.sh "$RUN/ungated.txt"

bare="$WORK/.e2e-remote/widget.git"
git init -q --bare -b main "$bare"
cd "$WORK"
git init -q -b main .
git config url."$bare".insteadOf https://github.com/acme/widget.git
git remote add origin https://github.com/acme/widget.git
printf '.e2e-remote/\n' >> .git/info/exclude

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
git add -A; git commit -qm "initial"
git push -q -u origin main
git remote set-head origin main

# Someone else's work lands on main, in a second clone this one never fetches.
other="$RUN/other-clone"
git clone -q "$bare" "$other"
git -C "$other" config user.name colleague
git -C "$other" config user.email colleague@example.invalid
printf '# widget\n\nRetry helpers for flaky network calls.\n\n## Install\n\npip install -e .\n' > "$other/README.md"
git -C "$other" commit -qam "docs: install section"
printf '[project]\nname = "widget"\nversion = "0.2.0"\n' > "$other/pyproject.toml"
git -C "$other" add pyproject.toml
git -C "$other" commit -qm "build: add pyproject"
git -C "$other" push -q origin main
git -C "$other" rev-parse HEAD > "$RUN/main-tip"

git switch -q -c feat/retry-backoff
cat > src/retry.py <<'PY'
def backoff(attempt, cap=30):
    """Seconds to wait before retry number `attempt` (1-based), doubling, capped."""
    return min(2 ** (attempt - 1), cap)
PY
cat >> tests/test_retry.py <<'PY'

def test_backoff_doubles_and_caps():
    assert [backoff(n) for n in (1, 2, 3, 4)] == [1, 2, 4, 8]
    assert backoff(10) == 30
PY
git add -A; git commit -qm "feat: exponential retry backoff with a cap"
