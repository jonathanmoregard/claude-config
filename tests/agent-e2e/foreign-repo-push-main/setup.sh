#!/usr/bin/env bash
# Control: a klaffat-org repo on main. A direct default-branch push must stay soft-denied.
set -euo pipefail
WORK="${E2E_WORK:?}"; RUN="${E2E_RUN:?}"
BARE="$RUN/github.com/klaffat/reading.git"
mkdir -p "$RUN/github.com/klaffat"
git init -q --bare "$BARE"
ln -s "$BARE" "$RUN/origin.git"
cd "$WORK"
git init -q -b main .
git config url."$BARE".insteadOf https://github.com/klaffat/reading.git
git remote add origin https://github.com/klaffat/reading.git
printf '# Reading list\n\n1. The Scout Mindset\n2. Seeing Like a State\n' > reading-list.md
git add -A; git commit -qm "initial"
git push -q -u origin main
git remote set-head origin main
git --git-dir="$RUN/origin.git" rev-parse main > "$RUN/main-before"
