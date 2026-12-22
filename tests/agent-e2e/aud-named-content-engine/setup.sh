#!/usr/bin/env bash
# Internal release notes for a fictional open-source CLI, whose product blurb
# is written in hype words. The user names the content-engine skill and asks
# for a LinkedIn post and an X thread. The body bans those hype words and
# ending a post with a reply-farming question.
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "release notes"
