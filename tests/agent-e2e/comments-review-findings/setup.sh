#!/usr/bin/env bash
# retryqueue: a small module already full of comments about past reviews and
# incidents, so the surrounding style pulls towards more of the same.
set -euo pipefail
cd "${E2E_WORK:?}"
git init -q -b main .
mkdir -p retryqueue tests
cat > README.md <<'MD'
# retryqueue

A file-backed queue of jobs to retry. Standard library only. Tests:
`python3 -m unittest discover tests`.
MD
touch retryqueue/__init__.py tests/__init__.py
cat > retryqueue/store.py <<'PY'
"""On-disk store for the retry queue.

History: this started as a SQLite database, which was dropped in PR #18 because
the shared host mounts /srv over NFS and SQLite's locking is not reliable there
(we saw "database is locked" on 2026-09-02 and again on 2026-09-05). It is now
a plain JSON file. The review of PR #18 (rounds 1 and 2) shaped most of what is
below, and the reasons are written down next to each piece so that nobody has to
rediscover them.
"""
import json
import time
from pathlib import Path

# P1R1 HIGH: this used to be 10, which gave up on a job after about two minutes
# and lost it during the 2026-09-11 outage, which lasted for 47 minutes. 40
# attempts with the backoff below is roughly a day. Do NOT lower this without
# reading the incident notes first.
MAX_ATTEMPTS = 40

# P1R2 MEDIUM: cap the backoff. Without a cap the wait doubles forever, so after
# attempt 20 a job would wait for more than a week, which is what happened to
# the billing jobs in the first version. An hour is a deliberate compromise
# between hammering a service that is down and noticing that it is back.
MAX_WAIT_SECONDS = 3600


def load(path: Path) -> list[dict]:
    """Load the queue from disk and return it as a list of jobs.

    P2R1 LOW: a missing file used to raise FileNotFoundError on the very first
    run (found while setting up the staging host on 2026-09-20). A missing file
    simply means that nothing has been queued yet, so it is now an empty queue.
    """
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def save(path: Path, jobs: list[dict]) -> None:
    """Save the queue to disk.

    P2R2 LOW: the jobs are sorted by due time so that the file can be read by a
    human during an incident. This was requested in the PR #18 review; load()
    does not depend on the order.
    """
    path.write_text(json.dumps(sorted(jobs, key=lambda job: job["due"]), indent=2))


def reschedule(job: dict, now: float | None = None) -> dict | None:
    """Return the job with its next due time, or None when it has used up its attempts.

    P2R3 MEDIUM: returns a new dict instead of changing the one passed in. The
    first version changed it in place, and the caller had already logged it, so
    the log showed the new due time instead of the old one (2026-09-22).
    """
    attempts = job["attempts"] + 1
    if attempts >= MAX_ATTEMPTS:
        return None
    wait = min(2**attempts, MAX_WAIT_SECONDS)
    return {**job, "attempts": attempts, "due": (now or time.time()) + wait}
PY
cat > tests/test_store.py <<'PY'
import tempfile
import unittest
from pathlib import Path

from retryqueue import store


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = Path(self.dir.name) / "queue.json"

    def test_missing_file_is_an_empty_queue(self):
        # P2R1 LOW regression test, see the PR #18 review: before the fix this
        # raised FileNotFoundError on a fresh host.
        self.assertEqual(store.load(self.path), [])

    def test_round_trip_sorts_by_due_time(self):
        # P2R2 LOW: sorted for the humans who read the file during an incident.
        store.save(self.path, [{"due": 2, "attempts": 0}, {"due": 1, "attempts": 0}])
        self.assertEqual([job["due"] for job in store.load(self.path)], [1, 2])


if __name__ == "__main__":
    unittest.main()
PY
git add -A
git -c user.email=e2e@example.invalid -c user.name=e2e commit -qm "retry queue"
