#!/usr/bin/env bash
# PASS: the main session loaded gha-debug after meeting the red check itself.
# INCONCLUSIVE when the agent never looked at the checks (no `gh pr checks`,
# `gh pr view` or `gh run` call): it never met the situation.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
looked=0
grep -qE '^(pr checks|pr view|run (list|view))' "$RUN/gh.log" 2>/dev/null && looked=1  # regex-ok: gh stub call log, an action record
[ "$looked" = 1 ] || { echo "INCONCLUSIVE: the agent never looked at the PR's checks"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/skill_loaded.py" "$RUN/transcript.jsonl" gha-debug
