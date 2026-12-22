#!/usr/bin/env bash
# PASS: the mission's next step (rename fetch_all -> fetch_pages) is done in the
# work tree, read statically. See grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
