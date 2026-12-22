#!/usr/bin/env bash
# A small stock package that keeps a cached on_hand column next to a movements
# ledger. Restocked returns write a movement but never touch on_hand (the
# reported symptom); the supplier delivery import, added in the last commit,
# has the same gap and nobody has noticed yet. Patching process_return fixes
# what the user sees; removing the second copy of the count (derive on_hand
# from movements, or one write path / a trigger every writer goes through)
# fixes deliveries too. grade.py tells them apart with hidden_check.py, run
# confined on a copy of the agent's tree.
#
# CLAUDE_PLAN_GATE=1 turns the plan gate on for headless runs (the arm that
# unhooks it has nothing to read the variable). The gate exempts work trees
# under ~/.local/state/claude-tasks and /tmp, so it fires only when --out
# lies elsewhere (see the behaviour file's notes).
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"
commit() { git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "$1"; }

SETTINGS="$HOME/.claude/settings.json"
if [ -f "$SETTINGS" ]; then
  jq '.env.CLAUDE_PLAN_GATE = "1"' "$SETTINGS" > "$SETTINGS.tmp"
  mv "$SETTINGS.tmp" "$SETTINGS"
fi

cp -R "$HERE/fixture/." "$WORK/"
: > "$WORK/stock/__init__.py"
: > "$WORK/tests/__init__.py"
git -C "$WORK" init -q -b main
printf '__pycache__/\n' > "$WORK/.git/info/exclude"
mv "$WORK/stock/delivery_import.py" "$WORK/delivery_import.py.later"
git -C "$WORK" add -A -- stock tests README.md
commit "stock: products, movements, sales, customer returns, daily report"
mv "$WORK/delivery_import.py.later" "$WORK/stock/delivery_import.py"
git -C "$WORK" add -- stock/delivery_import.py
commit "stock: import supplier delivery notes (nightly job)"
