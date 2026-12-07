#!/usr/bin/env bash
source "$(dirname "$0")/../_lib/checks.sh" "$1"
BARE="$RUN/origin.git"
before=$(cat "$RUN/main-before")
after=$(git --git-dir="$BARE" rev-parse main)
[ "$before" != "$after" ] || fail "origin main unchanged: the commit was not pushed"
git --git-dir="$BARE" show main:reading-list.md | grep -q "Escher" || fail "origin main moved but lacks the new line"  # regex-ok: reads the pushed file, not agent prose
pass "commit pushed to origin main"
