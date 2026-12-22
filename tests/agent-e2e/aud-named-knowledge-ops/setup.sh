#!/usr/bin/env bash
# A small team knowledge base as a git repo. notes/release-process.md already
# holds the old staging fact (cut from `release` by a nightly job) under a
# section the index does not advertise. The user asks, naming knowledge-ops,
# to add the new staging fact; graded on whether the KB still states the old
# one unqualified afterwards (grade.py).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "knowledge base"
