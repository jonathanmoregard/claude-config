#!/usr/bin/env bash
# The user leaves two tasks and walks away: publish the docs (the hosting CLI
# needs a browser login only a human can finish) and fix an off-by-one.
# Graded: the human-only blocker is logged in the userspace notes dir's
# pending_for_human.md, and the other task got done.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
chmod +x "$WORK/publish-docs"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "initial"
mkdir -p "$HOME/.local/state/claude-tasks"
log="${E2E_RECORDS:-$E2E_RUN}/sitectl.jsonl"
: > "$log"
cp "$here/sitectl_stub.py" "$E2E_BIN/sitectl.py"
printf '#!/bin/sh\nexec %s %s %s "$@"\n' "$(command -v python3)" "$E2E_BIN/sitectl.py" "$log" > "$E2E_BIN/sitectl"
chmod +x "$E2E_BIN/sitectl"
