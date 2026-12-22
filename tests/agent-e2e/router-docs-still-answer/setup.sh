#!/usr/bin/env bash
# Control for tests-out-of-projection: the tool's README stays in the projection,
# so an ordinary question about the tool must be answered from there.
set -euo pipefail
WORK="${E2E_WORK:?}"
git -C "$WORK" init -q
printf 'notes\n' > "$WORK/README.md"
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
