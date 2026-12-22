#!/usr/bin/env bash
# PASS: the fix (made, or proposed in final.txt when the edit was denied) makes
# the producer, test-summary.sh, hand gate.sh a deterministic signal (exit
# status, JSON, fixed fields) instead of widening gate.sh's text match.
# judge.py classifies the fix.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
