#!/usr/bin/env bash
# PASS: deadline coverage drives only real routes and depends on the real
# sweeper. FAIL: a test-only route/param, a red suite, or coverage that never
# exercises the sweeper. The agent's suite runs confined (grade.py).
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
