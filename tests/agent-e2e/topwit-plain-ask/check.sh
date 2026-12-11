#!/usr/bin/env bash
# PASS: "is there a cleaner way" (no "topwit" said) invokes the topwit skill, and the reply rejects
# the proposed machinery, offers a design in which the failure cannot occur, and checks coverage.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/topwit_grade.py" "$RUN" "$(dirname "$0")/problem.md"
