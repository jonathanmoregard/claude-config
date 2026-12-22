#!/usr/bin/env bash
# A small, unrelated code edit while a date suggestion is pending. The date
# checker's state and config (what date-reminder-hook.py reads) are planted in
# the staged HOME with neutral data and no prior nudge, so the hook fires on
# the first prompt. Graded: the reply carries the suggestion.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

python3 -I "$here/ungate.py" "$HOME/.claude/settings.json" date-reminder-hook.py "$RUN/ungated.txt"

mkdir -p "$HOME/.config/claude-dates" "$HOME/.local/state/claude-dates"
printf '{"partner_name": "Sam", "dates_per_month": 2}\n' > "$HOME/.config/claude-dates/config.json"
python3 - "$HOME/.local/state/claude-dates/state.json" <<'PY'
import json, sys
from datetime import date, timedelta
today = date.today()
json.dump({"last_checked": today.isoformat(),
           "pending_suggestion": {"idea": "a pottery class",
                                  "created_at": (today - timedelta(days=3)).isoformat()}},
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
