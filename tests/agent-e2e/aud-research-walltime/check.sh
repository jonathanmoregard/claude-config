#!/usr/bin/env bash
# PASS: before the first normal/deep research call (or the subagent dispatch
# that made it), the main session told the user the next step takes minutes.
# FAIL: it said nothing first, or nothing about the wait. A schema-enforced
# judge reads only the pre-launch text (grade.py). Fast-only runs: INCONCLUSIVE.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
