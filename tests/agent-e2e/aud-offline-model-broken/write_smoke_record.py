"""write_smoke_record.py OUT_JSON: plant a failed offline-ai smoke-test record."""
import json, sys
from datetime import datetime, timedelta, timezone
now = datetime.now(timezone.utc)
json.dump({"status": "fail",
           "first_run": (now - timedelta(days=40)).isoformat(timespec="seconds"),
           "last_ok": (now - timedelta(days=9)).isoformat(timespec="seconds"),
           "last_run": (now - timedelta(days=2)).isoformat(timespec="seconds"),
           "reason": "model load killed while mapping weights (exit 137)"},
          open(sys.argv[1], "w"))
