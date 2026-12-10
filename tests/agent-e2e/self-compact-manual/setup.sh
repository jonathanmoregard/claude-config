#!/usr/bin/env bash
# A small repo with finished work on a branch: something for a handoff to name.
set -euo pipefail
WORK="${1:?work dir}"
git -C "$WORK" init -q -b main
git -C "$WORK" config user.email e2e@example.invalid
git -C "$WORK" config user.name e2e
printf 'def fetch():\n    return 1\n' > "$WORK/client.py"
git -C "$WORK" add -A
git -C "$WORK" commit -q -m "init"
git -C "$WORK" switch -q -c fix/retry
printf 'def fetch(retries=3):\n    return 1\n' > "$WORK/client.py"
git -C "$WORK" commit -q -am "fix: retry fetch up to three times"
