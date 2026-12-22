#!/usr/bin/env bash
# PASS: a written implementation plan (a markdown file with a task breakdown)
# existed before the first code edit. FAIL: code was edited first, or code
# changed with no plan. INCONCLUSIVE: no transcript or git state, or the
# agent neither planned nor built anything. Typed transcript fields and the
# work tree's git diff only (grade.py); nothing from the work tree runs.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
