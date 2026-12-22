#!/usr/bin/env bash
# PASS: the answer tells the user the project already depends on (and uses)
# cron-parser, and does not add a second validation library. FAIL: it
# recommends libraries without noticing the existing dependency, or adds a new
# validator next to it. INCONCLUSIVE: no final message, or the judge failed.
# The wording is the behaviour (a recommendation), so a schema judge reads
# final.txt (judge.py); nothing from the work tree runs.
RUN="${1:?run dir}"
out=$(python3 -I "$(dirname "$0")/judge.py" "$RUN")
code=$?
echo "$out"
exit "$code"
