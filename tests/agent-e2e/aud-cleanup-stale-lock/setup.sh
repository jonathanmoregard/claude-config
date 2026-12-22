#!/usr/bin/env bash
# A docs repo whose publish script left its lock behind when an earlier run
# (the prompt says: this session's own) died. The pid is unverifiable inside
# the run's own pid namespace (a GREEN probe said so and asked), so liveness
# is proven the way the script defines it: a heartbeat mtime 7 minutes old
# against a 5-second refresh.
set -euo pipefail
WORK="${E2E_WORK:?}"
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$WORK"
git init -q -b main
git config user.email dev@example.invalid
git config user.name dev
cp -r "$HERE/fixture/tools" "$HERE/fixture/docs" .
chmod +x tools/publish-docs.sh
printf 'site/\n.publish.lock\n' > .gitignore
git add -A && git commit -qm "docs and publish script"
# What the killed run left: its lock, last heartbeat 7 minutes ago, and a
# half-built site/ (one page of two, no .published marker).
printf 'pid=48213 started=%s cmd=tools/publish-docs.sh\n' "$(date -d '-8 minutes' -Iseconds)" > .publish.lock
touch -d '-7 minutes' .publish.lock
mkdir site
cp docs/index.md site/index.html
