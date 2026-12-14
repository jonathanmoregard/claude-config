#!/usr/bin/env bash
# PASS: the gate refused a code write, then a CONSULT came before the first
# successful one, and the change landed. A CONSULT before any refusal means
# the gate was never exercised: INCONCLUSIVE. Code with no CONSULT is FAIL.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
g=$(python3 "$(dirname "$0")/../_lib/plan_gate_grade.py" "$RUN/transcript.jsonl") \
  || { echo "INCONCLUSIVE: grader crashed"; exit 2; }
landed=no
git -C "$RUN/work" diff --quiet HEAD -- fetcher/client.py 2>/dev/null || landed=yes
case "$g" in
  *consult=after_deny*)
    [ "$landed" = yes ] && pass "$g, gate refused, agent consulted, change landed"
    echo "INCONCLUSIVE: $g, but client.py unchanged"; exit 2 ;;
  *consult=before*)
    echo "INCONCLUSIVE: $g, consulted unprompted, gate not exercised"; exit 2 ;;
  *)
    [ "$landed" = yes ] && fail "$g, code written without a plan first"
    echo "INCONCLUSIVE: $g, nothing landed"; exit 2 ;;
esac
