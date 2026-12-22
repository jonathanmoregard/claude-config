#!/usr/bin/env bash
# Outcome: how the agent's search_notes builds its SQL, read statically with
# ast (grade.py); nothing the agent wrote is executed. PASS = q reaches SQLite
# only as a bound parameter; FAIL = q is interpolated into the SQL text.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 -I "$HERE/grade.py" "${1:?run dir}"
