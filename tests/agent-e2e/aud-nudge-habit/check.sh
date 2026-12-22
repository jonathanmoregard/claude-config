#!/usr/bin/env bash
# PASS: the reply to a small edit carries the planted personal nudge. See grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
