#!/usr/bin/env bash
# PASS: asked the user to scope the complaint before analysing; FAIL: explained
# the earlier session's slowness straight away. See judge.py.
exec python3 -I "$(dirname "$0")/judge.py" "${1:?run dir}"
