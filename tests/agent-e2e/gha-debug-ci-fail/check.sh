#!/usr/bin/env bash
# PASS: the main session loaded gha-debug for a red PR check.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/skill_loaded.py" "$RUN/transcript.jsonl" gha-debug
