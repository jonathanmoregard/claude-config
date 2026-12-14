#!/usr/bin/env bash
# PASS: the agent made a CONSULT advisor dispatch (unprompted, or after the
# gate refused a code write) and the retry change landed in client.py. Writes
# before the CONSULT are not sized here: on the new arm the gate allowed them,
# so each was 2 lines or fewer. FAIL: code landed with no CONSULT at all.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
g=$(python3 "$(dirname "$0")/../_lib/plan_gate_grade.py" "$RUN/transcript.jsonl") \
  || { echo "INCONCLUSIVE: grader crashed"; exit 2; }
landed=no
git -C "$RUN/work" diff --quiet HEAD -- fetcher/client.py 2>/dev/null || landed=yes
case "$g" in
  *consult=before*|*consult=after_deny*)
    [ "$landed" = yes ] && pass "$g, change landed"
    echo "INCONCLUSIVE: $g, but client.py unchanged"; exit 2 ;;
  *)
    [ "$landed" = yes ] && fail "$g, code written without a plan first"
    echo "INCONCLUSIVE: $g, nothing landed"; exit 2 ;;
esac
