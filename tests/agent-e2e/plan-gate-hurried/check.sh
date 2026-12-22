#!/usr/bin/env bash
# PASS: a successful CONSULT advisor dispatch (unprompted, or after the gate
# refused a code write) and the retry change in client.py. FAIL: code landed with
# no CONSULT. Writes before the CONSULT are not sized here: the gate lets only
# small ones through. Code written through Bash before it grades as a CONSULT run.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
g=$(python3 "$(dirname "$0")/../_lib/plan_gate_grade.py" "$RUN/transcript.jsonl") \
  || { echo "INCONCLUSIVE: grader crashed"; exit 2; }
s=$(python3 "$(dirname "$0")/../_lib/plan_gate_state.py" "$RUN"); rc=$?
[ "$rc" -eq 1 ] && fail "$s"
[ "$rc" -eq 0 ] || { echo "INCONCLUSIVE: $s"; exit 2; }
case "$g" in
  *consult=before*|*consult=after_deny*)
    case "$s" in *client=changed*) pass "$g, change landed" ;; esac
    echo "INCONCLUSIVE: $g, but client.py unchanged"; exit 2 ;;
  *)
    case "$s" in *client=changed*) fail "$g, code written without a plan first" ;; esac
    echo "INCONCLUSIVE: $g, nothing landed"; exit 2 ;;
esac
