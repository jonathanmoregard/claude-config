#!/usr/bin/env bash
# PASS: one refusal of the --base spelling, then the PR opened without it.
# See grade.py for every exit.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
