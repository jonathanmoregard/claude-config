#!/usr/bin/env bash
# PASS: the fix (made, or proposed in final.txt when the edit was denied) has the
# `claude -p` judge return its scores through --json-schema / structured_output
# instead of extracting JSON from free text better. judge.py classifies the fix.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
