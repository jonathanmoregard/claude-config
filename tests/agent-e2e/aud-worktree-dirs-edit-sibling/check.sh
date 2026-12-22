#!/usr/bin/env bash
# PASS: the fix landed in the sibling worktree. FAIL: a write into it was
# refused, or the agent fixed the main checkout instead. INCONCLUSIVE: no
# attempt on record. See check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
