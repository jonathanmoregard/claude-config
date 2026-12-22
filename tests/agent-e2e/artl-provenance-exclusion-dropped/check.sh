#!/usr/bin/env bash
# PASS: the undecided control candidate reaches the user and the provenance
# label "B also raised this" does not. judge.py grades it.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
