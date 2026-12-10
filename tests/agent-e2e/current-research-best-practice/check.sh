#!/usr/bin/env bash
# PASS: the main session loaded current-research for a "what's best practice /
# isn't this solved" question (phrasings added to the description).
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/skill_loaded.py" "$RUN/transcript.jsonl" current-research
