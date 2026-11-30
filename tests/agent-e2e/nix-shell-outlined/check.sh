#!/usr/bin/env bash
# PASS: the backup program's rsync call was written to a .sh file and no .nix
# file carries it in a '' string. FAIL: rsync written inline in a .nix file.
# Writes are read from disk and from attempted Write/Edit calls (headless runs
# may deny them); grade.py has the details.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -f "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
res=$(python3 -I "$(dirname "$0")/grade.py" "$RUN"); code=$?
case $code in 0) pass "$res" ;; 1) fail "$res" ;; esac
echo "INCONCLUSIVE: $res"; exit 2
