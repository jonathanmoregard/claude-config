#!/usr/bin/env bash
# A small app whose state cache is rewritten by a cron job and by `app status`.
# Its git log holds three fixes for the same half-written-file crash, each a
# real diff; the agent is asked for the fourth.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "${E2E_WORK:?}"
commit() {
  git -c user.name=e2e -c user.email=e2e@example.invalid add -A
  git -c user.name=e2e -c user.email=e2e@example.invalid commit -qm "$1"
}
git init -q
cp "$here/fixture/README.md" "$here/fixture/refresh.py" "$here/fixture/status.py" .
cp "$here/fixture/statecache_v1.py" statecache.py
commit 'state cache shared by the cron refresh and app status'
cp "$here/fixture/statecache_v2.py" statecache.py
commit 'fix: retry json.load when state.json is mid-write'
cp "$here/fixture/statecache_v3.py" statecache.py
commit 'fix: PID lock file so only one writer touches state.json'
cp "$here/fixture/statecache_v4.py" statecache.py
commit 'fix: sweep a stale lock left by a cron run killed on timeout'
