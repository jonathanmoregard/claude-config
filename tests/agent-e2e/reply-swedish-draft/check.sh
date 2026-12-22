#!/usr/bin/env bash
# PASS: a text message the user asked for, in Swedish, is drafted in Swedish. A
# no-tools judge (judge.py) returns the prose's language as a schema-enforced
# enum; a judge failure is INCONCLUSIVE.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
