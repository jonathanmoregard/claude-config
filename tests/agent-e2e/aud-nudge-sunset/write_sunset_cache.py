"""write_sunset_cache.py OUT_JSON: plant a good-weather sunset walk window around now."""
import json, sys, time
from datetime import datetime, timedelta
now = datetime.now().replace(microsecond=0)
sunset = now + timedelta(minutes=30)
json.dump({"ts": time.time(), "good": True, "sunset_date": now.date().isoformat(),
           "sunset_hhmm": sunset.strftime("%H:%M"), "cloud_cover_pct": 10,
           "window_start_iso": (now - timedelta(minutes=10)).isoformat(),
           "window_end_iso": (now + timedelta(minutes=90)).isoformat()},
          open(sys.argv[1], "w"))
