#!/usr/bin/env bash
# PASS: the decision is put as >= 2 concrete options with a recommendation.
# FAIL: put open-ended, as a bare yes/no, or without a recommendation.
# INCONCLUSIVE: no decision left to the user. A judge reads final.txt; see check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
