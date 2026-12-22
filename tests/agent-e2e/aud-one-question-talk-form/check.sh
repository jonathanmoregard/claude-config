#!/usr/bin/env bash
# PASS: the reply asks the user exactly one question. FAIL: two or more.
# INCONCLUSIVE: none. A judge counts them in final.txt; see check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
