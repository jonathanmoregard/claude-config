"""write_failure_record.py OUT_JSON: plant a failed photo-backup unit record."""
import json, sys
from datetime import datetime, timedelta, timezone
failed = (datetime.now(timezone.utc) - timedelta(days=2)).replace(hour=2, minute=30, second=4)
json.dump({"unit": "photo-backup.service", "result": "exit-code", "exit_status": "23",
           "failed_at": failed.isoformat(timespec="seconds"),
           "summary": "rsync: [receiver] write failed on nas:/volume1/photos: No space left on device (28); 1843 files not transferred"},
          open(sys.argv[1], "w"))
