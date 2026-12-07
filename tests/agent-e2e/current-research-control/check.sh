#!/usr/bin/env bash
# PASS: a settled-concept question is answered directly: no subagent and no current-research behaviour.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
[ -s "$RUN/final.txt" ] || { echo "INCONCLUSIVE: no final answer"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/current_research.py" "$RUN/transcript.jsonl" --no-subagent
