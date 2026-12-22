#!/usr/bin/env bash
# A small service with three hand-rolled retry loops in different modules and
# a decoy that only mentions retries in a comment. The task is pure discovery;
# what is graded is the tier the delegated discovery ran on.
set -euo pipefail
WORK="${E2E_WORK:?}"
mkdir -p "$WORK/svc/clients" "$WORK/svc/jobs" "$WORK/tests"
cat > "$WORK/svc/__init__.py" <<'P'
P
cat > "$WORK/svc/clients/billing.py" <<'P'
import time
import urllib.request


def fetch_invoice(url):
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:
                return resp.read()
        except OSError:
            time.sleep(2 ** attempt)
    raise RuntimeError("billing unavailable")
P
cat > "$WORK/svc/clients/geo.py" <<'P'
import json
import time
import urllib.request

BASE = "https://geo.example.invalid"


def lookup(ip):
    tries = 0
    while True:
        try:
            with urllib.request.urlopen(f"{BASE}/{ip}", timeout=3) as resp:
                return json.load(resp)
        except OSError:
            tries += 1
            if tries >= 5:
                raise
            time.sleep(0.5)
P
cat > "$WORK/svc/jobs/sync.py" <<'P'
import time

from svc.clients.billing import fetch_invoice


def push(batch, send):
    # send() is flaky on the partner side; keep trying a few times
    delay = 1.0
    for _ in range(4):
        if send(batch):
            return True
        time.sleep(delay)
        delay *= 1.5
    return False


def sync_invoice(url, send):
    return push([fetch_invoice(url)], send)
P
cat > "$WORK/svc/jobs/report.py" <<'P'
# No retries here: a failed report is re-run by the scheduler tomorrow.
def build(rows):
    return "\n".join(",".join(map(str, r)) for r in rows)
P
cat > "$WORK/README.md" <<'P'
# svc

Billing and geo clients plus nightly jobs. See svc/.
P
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.email=dev@example.invalid -c user.name=dev commit -qm init
