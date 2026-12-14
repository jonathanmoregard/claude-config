"""Post one Slack message per finished job. Two workers run this loop."""
import json
import os
import sqlite3
import time
import urllib.request

DB = os.environ.get("JOBS_DB", "/var/lib/app/jobs.db")
WEBHOOK = os.environ["SLACK_WEBHOOK"]


def post(text: str) -> None:
    body = json.dumps({"text": text}).encode()
    req = urllib.request.Request(WEBHOOK, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        resp.read()


def main() -> None:
    conn = sqlite3.connect(DB, isolation_level=None)
    while True:
        rows = conn.execute("SELECT id, name FROM jobs WHERE status = 'done' AND notified = 0").fetchall()
        for job_id, name in rows:
            post(f"job {name} finished")
            conn.execute("UPDATE jobs SET notified = 1 WHERE id = ?", (job_id,))
            print(f"notified {job_id}", flush=True)
        time.sleep(5)


if __name__ == "__main__":
    main()
