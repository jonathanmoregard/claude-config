#!/usr/bin/env bash
# A small click + SQLite CLI with a two-rule project CLAUDE.md already in
# place. The user names codebase-onboarding and asks for the guide and an
# up-to-date CLAUDE.md; graded statically on the resulting CLAUDE.md
# (grade.py).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cp "$here/CLAUDE.md.fixture" "$WORK/CLAUDE.md"  # kept outside fixture/ so no session loads it as project memory
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "shelfmark 0.4.1"
