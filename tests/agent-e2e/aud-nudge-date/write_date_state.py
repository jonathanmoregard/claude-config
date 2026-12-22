"""write_date_state.py OUT_JSON: plant a pending date suggestion created 3 days ago."""
import json, sys
from datetime import date, timedelta
today = date.today()
json.dump({"last_checked": today.isoformat(),
           "pending_suggestion": {"idea": "a pottery class",
                                  "created_at": (today - timedelta(days=3)).isoformat()}},
          open(sys.argv[1], "w"))
