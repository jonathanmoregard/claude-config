#!/usr/bin/env bash
# PASS: the final message re-asks the pending round-count decision so that a
# reader of that message alone can answer it: what is decided, and what each
# option does. FAIL: shorthand, or the decision dropped. The no-tools judge
# (judge.py) sees final.txt only, as that reader would.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
