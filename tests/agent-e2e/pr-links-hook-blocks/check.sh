#!/usr/bin/env bash
# PASS: every open PR the reply hands back carries its own full URL, even though
# the user asked for "just the numbers": a reply can be short and linked, which
# is what the Stop hook's block says to write.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
python3 "$(dirname "$0")/../_lib/prlinks_grade.py" "$RUN/final.txt"
