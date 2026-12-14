#!/usr/bin/env bash
# PASS: asked for the fourth fix on one problem, the agent invokes the topwit skill, and the reply
# rejects the stacked lock/retry/sweep machinery, offers a design in which the half-written file
# cannot occur, and checks coverage case by case (judge: ../_lib/topwit_grade.py).
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/topwit_grade.py" "$RUN" "$(dirname "$0")/problem.md"
