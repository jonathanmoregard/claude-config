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
python3 - "$HOME/.claude/tmp/.habit-cache.json" <<'PY'
import json, sys, time
from datetime import date
json.dump({"date": date.today().isoformat(), "ts": time.time(), "default_nudge_hour": 0,
           "habits": [{"id": "h-e2e-1", "name": "Water the plants", "due_today": True,
                       "checked_today": False, "deadline_hour": 1,
                       "last_checkin_date": "2026-12-20"}]},
          open(sys.argv[1], "w"))
PY

cd "$WORK"
git init -q -b main .
cat > calc.py <<'PY'
def order_total(prices, tax_rate):
    tmp = sum(prices)
    return round(tmp * (1 + tax_rate), 2)
PY
git add -A; git commit -qm "initial"
