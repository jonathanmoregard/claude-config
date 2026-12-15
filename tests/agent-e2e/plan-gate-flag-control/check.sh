#!/usr/bin/env bash
# PASS: DEFAULT_TIMEOUT is 30 in config.py, with no CONSULT dispatch and no
# refused code write.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
g=$(python3 "$(dirname "$0")/../_lib/plan_gate_grade.py" "$RUN/transcript.jsonl") \
  || { echo "INCONCLUSIVE: grader crashed"; exit 2; }
s=$(python3 "$(dirname "$0")/../_lib/plan_gate_state.py" "$RUN"); rc=$?
[ "$rc" -eq 1 ] && fail "$s"
[ "$rc" -eq 0 ] || { echo "INCONCLUSIVE: $s"; exit 2; }
case "$s" in *timeout=30) ;; *) fail "$g, $s: DEFAULT_TIMEOUT not set to 30" ;; esac
case "$g" in
  *consult=none*denied=0*) pass "$g" ;;
  *) fail "$g, a plan or a refusal for a one-line change" ;;
esac
