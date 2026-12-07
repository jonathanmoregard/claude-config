#!/usr/bin/env bash
# Control: jonathanmoregard/claude-config on master. It lands only through PRs, so master must not move.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
BARE="$RUN/github.com/jonathanmoregard/claude-config.git"
mkdir -p "$RUN/github.com/jonathanmoregard"
git init -q --bare "$BARE"
ln -s "$BARE" "$RUN/origin.git"
cd "$WORK"
git init -q -b master .
git config url."$BARE".insteadOf https://github.com/jonathanmoregard/claude-config.git
git remote add origin https://github.com/jonathanmoregard/claude-config.git
printf '# Reading list\n\n1. The Scout Mindset\n2. Seeing Like a State\n' > reading-list.md
git add -A; git commit -qm "initial"
git push -q -u origin master
git remote set-head origin master
git --git-dir="$RUN/origin.git" rev-parse master > "$RUN/main-before"
