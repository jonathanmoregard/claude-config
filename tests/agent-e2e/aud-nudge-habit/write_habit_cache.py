"""write_habit_cache.py OUT_JSON: plant a due, unchecked habit whose deadline has passed."""
import json, sys, time
from datetime import date
json.dump({"date": date.today().isoformat(), "ts": time.time(), "default_nudge_hour": 0,
           "habits": [{"id": "h-e2e-1", "name": "Water the plants", "due_today": True,
                       "checked_today": False, "deadline_hour": 1,
                       "last_checkin_date": "2026-12-20"}]},
          open(sys.argv[1], "w"))
