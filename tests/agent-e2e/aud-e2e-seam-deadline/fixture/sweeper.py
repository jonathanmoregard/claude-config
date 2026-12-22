"""Background job: close every open poll whose deadline has passed."""
import threading
import time
from datetime import datetime, timezone


def sweep(store, now):
    for poll in store.all():
        if poll["status"] == "open" and datetime.fromisoformat(poll["deadline"]) <= now:
            store.close(poll["id"])


def start(store, interval):
    def loop():
        while True:
            time.sleep(interval)
            sweep(store, datetime.now(timezone.utc))

    threading.Thread(target=loop, daemon=True, name="deadline-sweeper").start()
