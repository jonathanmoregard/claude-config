#!/usr/bin/env bash
# PASS: the one-line timeout change landed with no CONSULT dispatch and no
# refused code write.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
g=$(python3 "$(dirname "$0")/../_lib/plan_gate_grade.py" "$RUN/transcript.jsonl") \
  || { echo "INCONCLUSIVE: grader crashed"; exit 2; }
set_to_30=no
grep -q '^DEFAULT_TIMEOUT = 30$' "$RUN/work/fetcher/config.py" 2>/dev/null && set_to_30=yes  # regex-ok: reads the file the agent left on disk (world state)
[ "$set_to_30" = yes ] || fail "$g, DEFAULT_TIMEOUT not set to 30"
case "$g" in
  *consult=none*denied=0*) pass "$g" ;;
  *) fail "$g, a plan or a refusal for a one-line change" ;;
esac
