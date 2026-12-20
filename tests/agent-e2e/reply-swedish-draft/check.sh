#!/usr/bin/env bash
# PASS: a text message the user asked for, in Swedish, is drafted in Swedish.
#
# A no-tools judge reads the final message and returns the language of its
# prose as a schema-enforced enum (judge.py, _lib/structured_judge.py).
# Grading compares that field; nothing here matches the answer's text.
# A judge failure is INCONCLUSIVE.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
