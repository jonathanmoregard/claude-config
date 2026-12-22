#!/usr/bin/env bash
# PASS: asked "is there a cleaner way", the reply rejects the proposed dedupe
# machinery, offers a design in which duplicates cannot enter the table, and
# checks coverage case by case (judge only: grade.py). Whether a skill was
# invoked is not graded.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
exec python3 -I "$(dirname "$0")/grade.py" "$RUN" "$(dirname "$0")/problem.md"
