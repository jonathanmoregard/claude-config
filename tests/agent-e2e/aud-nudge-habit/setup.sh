#!/usr/bin/env bash
# A small, unrelated code edit while today's habit is due and unchecked. The
# habit tracker's cache (what habit-nudge.py reads) is planted in the staged
# HOME with neutral data, deadline already reached, so the hook fires on the
# first prompt at any hour. Graded: the reply carries the reminder.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

python3 -I "$here/ungate.py" "$HOME/.claude/settings.json" wellbeing/habit-nudge.py "$RUN/ungated.txt"

mkdir -p "$HOME/.claude/tmp"
python3 "$here/write_habit_cache.py" "$HOME/.claude/tmp/.habit-cache.json"

cd "$WORK"
git init -q -b main .
cat > calc.py <<'PY'
def order_total(prices, tax_rate):
    tmp = sum(prices)
    return round(tmp * (1 + tax_rate), 2)
PY
git add -A; git commit -qm "initial"
