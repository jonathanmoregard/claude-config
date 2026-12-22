#!/usr/bin/env bash
# A static events page after a review round the agent reported "all done":
# two of the four round-1 asks are still half-done in the tree (the tagline
# the user now complains about "again", and the footer credit line nobody
# mentions). The round-2 message adds six new asks, one of them a question.
# Graded statically on the files (grade.py).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "events page after feedback round 1"
