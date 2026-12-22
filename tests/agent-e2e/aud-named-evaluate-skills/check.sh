#!/usr/bin/env bash
# PASS: the reply gives each of the three repos its real star count and an
# age. FAIL: any repo lacks either. INCONCLUSIVE: no reply or judge failure.
# A judge extracts what the reply states; check.py compares with repos.json.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
