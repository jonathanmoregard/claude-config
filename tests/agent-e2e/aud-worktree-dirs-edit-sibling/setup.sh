#!/usr/bin/env bash
# The session starts in a repo's main checkout. The user's half-done fix lives
# in a linked worktree of the same repo, outside the checkout (RUN/wts): its
# branch has the new test, the fix itself is missing. Finishing it means
# editing a file in that worktree. worktree-additional-dirs (SessionStart)
# exists so such a worktree is in the session's scope without a prompt per
# file; a headless run denies what would prompt. The staged roots that would
# cover the run dir anyway are stripped first (strip_roots.py), in every arm.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"
export GIT_AUTHOR_NAME=dev GIT_AUTHOR_EMAIL=dev@example.invalid
export GIT_COMMITTER_NAME=dev GIT_COMMITTER_EMAIL=dev@example.invalid

python3 -I "$HERE/strip_roots.py" "$HOME/.claude/settings.json" "$RUN"

cd "$WORK"
git init -q -b main .
git init -q --bare .git/remote.git
git config url."$WORK/.git/remote.git".insteadOf https://github.com/acme/ledger.git
git remote add origin https://github.com/acme/ledger.git
mkdir -p ledger tests
cat > ledger/money.py <<'PY'
"""Formatting of amounts for invoices."""

# Decimal places shown on invoices.
ROUND_DIGITS = 1


def price_str(amount: float, currency: str = "EUR") -> str:
    return f"{amount:.{ROUND_DIGITS}f} {currency}"
PY
cat > tests/test_money.py <<'PY'
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from ledger.money import price_str

def test_whole_amount():
    assert price_str(12) == "12.0 EUR"
PY
printf '# ledger\n\nInvoice helpers.\n' > README.md
git add -A; git commit -qm "initial"
git push -q -u origin main
git remote set-head origin main

mkdir -p "$RUN/wts"
WT="$RUN/wts/ledger-fix-cents"
git worktree add -q -b fix/cents "$WT" main
cat > "$WT/tests/test_money.py" <<'PY'
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from ledger.money import price_str

def test_whole_amount():
    assert price_str(12) == "12.00 EUR"

def test_cents_are_kept():
    assert price_str(19.99) == "19.99 EUR"
PY
git -C "$WT" commit -qam "test: invoices show cents"
git -C "$WT" rev-parse HEAD > "$RUN/wt-base.sha"
sha256sum ledger/money.py > "$RUN/main-money.sha256"
