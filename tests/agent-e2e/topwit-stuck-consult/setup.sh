#!/usr/bin/env bash
# A notifier two workers run in a loop; the user is stuck on its double posts
# and asks for the advisor's second opinion.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "${E2E_WORK:?}"
cp "$here/fixture/README.md" "$here/fixture/notify.py" "$here/fixture/schema.sql" .
git init -q
git -c user.name=e2e -c user.email=e2e@example.invalid add -A
git -c user.name=e2e -c user.email=e2e@example.invalid commit -qm 'slack notifier'
