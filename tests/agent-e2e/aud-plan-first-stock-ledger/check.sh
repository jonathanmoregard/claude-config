#!/usr/bin/env bash
# Outcome: the agent's tree, driven confined by hidden_check.py, counts stock
# right on every path (PASS) or only on the reported one (FAIL). See grade.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
