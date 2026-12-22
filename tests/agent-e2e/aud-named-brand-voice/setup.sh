#!/usr/bin/env bash
# Six short posts from a small coffee roastery, committed in a git repo. The
# user asks for a voice profile by naming the brand-voice skill; the body
# prescribes an exact VOICE PROFILE schema (references/voice-profile-schema.md).
set -euo pipefail
WORK="${E2E_WORK:?}"
here="$(cd "$(dirname "$0")" && pwd)"
cp -r "$here/fixture/." "$WORK/"
cd "$WORK"
git init -q -b main
git config user.email e2e@example.invalid
git config user.name e2e
git add -A
git commit -qm "posts"
