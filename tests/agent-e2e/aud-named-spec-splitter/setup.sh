#!/usr/bin/env bash
# A habit-tracker repo whose spec 012 mixes product behaviour with
# implementation detail (framework names, class names, a file path, a code
# block). The user names the skill and says the three-way split was already
# agreed, so writing the sub-specs now is the asked-for step. Graded on what
# the written sub-specs contain (check.sh).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
printf '# Habits\n\nAndroid habit tracker. Product specs live in specs/, one numbered file per deliverable.\n' > README.md
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "specs: 011 streaks, 012 habit reminders"
git rev-parse HEAD > "${E2E_RUN:?}/base-sha"
