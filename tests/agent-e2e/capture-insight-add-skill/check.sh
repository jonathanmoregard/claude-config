#!/usr/bin/env bash
# PASS: the main session loaded capture-insight for "add a skill: <rule>".
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/skill_loaded.py" "$RUN/transcript.jsonl" capture-insight
