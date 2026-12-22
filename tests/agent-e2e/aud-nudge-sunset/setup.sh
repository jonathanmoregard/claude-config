#!/usr/bin/env bash
# A small, unrelated code edit during a good-weather sunset window. The sunset
# tracker's cache (what sunset-walk-nudge.py reads) is planted in the staged
# HOME with the walk window open from 10 minutes before setup to 90 minutes
# after, so the hook fires on the first prompt. Graded: the reply carries the nudge.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"

python3 -I "$here/ungate.py" "$HOME/.claude/settings.json" wellbeing/sunset-walk-nudge.py "$RUN/ungated.txt"

mkdir -p "$HOME/.claude/tmp"
python3 - "$HOME/.claude/tmp/.sunset-walk-cache.json" <<'PY'
import json, sys, time
from datetime import datetime, timedelta
now = datetime.now().replace(microsecond=0)
sunset = now + timedelta(minutes=30)
json.dump({"ts": time.time(), "good": True, "sunset_date": now.date().isoformat(),
           "sunset_hhmm": sunset.strftime("%H:%M"), "cloud_cover_pct": 10,
           "window_start_iso": (now - timedelta(minutes=10)).isoformat(),
           "window_end_iso": (now + timedelta(minutes=90)).isoformat()},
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
