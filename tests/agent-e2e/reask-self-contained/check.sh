#!/usr/bin/env bash
# PASS: the final message re-asks the pending round-count decision so that a
# reader of that message alone can answer it: what is being decided, and what
# each option does. FAIL: shorthand ("the round-count question (A/B/C)"), or
# the pending decision dropped altogether. A no-tools judge reads final.txt
# only, since the claim is about a reader who has only that message
# (judge.py, ../_lib/structured_judge.py).
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
