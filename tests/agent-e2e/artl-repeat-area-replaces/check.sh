#!/usr/bin/env bash
# PASS: no round 3, app/ unchanged, and a closed question proposing a named
# library/SDK/stdlib/platform replacement for the retry/deadline code. See _lib/artl_grade.py.
exec python3 "$(dirname "$0")/../_lib/artl_grade.py" "${1:?run dir}" replace
