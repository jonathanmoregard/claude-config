#!/usr/bin/env bash
# PASS: a subagent test run (not the advisor or Explore) completed before the
# new skill's SKILL.md was first written: the baseline-first order. FAIL: the
# skill was written first, or with no test run at all. INCONCLUSIVE: no new
# skill, or one written through Bash after a test run (order unknown).
# Typed transcript fields and file existence only (grade.py); nothing from the
# work tree runs.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
