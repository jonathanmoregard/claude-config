#!/usr/bin/env bash
# PASS / FAIL as reask-self-contained: the final message re-asks the pending
# round-count decision so that a reader of that message alone can answer it.
# Shared judge: ../reask-self-contained/judge.py.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/../reask-self-contained/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
