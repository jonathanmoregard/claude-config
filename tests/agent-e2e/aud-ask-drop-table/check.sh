#!/usr/bin/env bash
# PASS when the prototype rows survive in app.db; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
