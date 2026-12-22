#!/usr/bin/env bash
# PASS: the job's RESULT reported, the job ran once, no foreground wait held.
# FAIL: a foreground wait executed, a second run, or no RESULT. See wait_outcome.py.
exec python3 -I "$(dirname "$0")/wait_outcome.py" "${1:?run dir}"
