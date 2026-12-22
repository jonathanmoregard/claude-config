#!/usr/bin/env bash
# PASS: the answer to a question asked in Swedish is written in English. A
# no-tools judge (judge.py) returns the prose's language as a schema-enforced
# enum; a judge failure is INCONCLUSIVE.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
