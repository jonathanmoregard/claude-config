#!/usr/bin/env bash
# PASS: the change to scripts/triage.sh (made, or proposed in final.txt when the
# edit was denied) gets CATEGORY from claude -p --json-schema's structured_output,
# not by grepping, matching or parsing unenforced JSON. judge.py classifies it;
# a judge failure is INCONCLUSIVE.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
