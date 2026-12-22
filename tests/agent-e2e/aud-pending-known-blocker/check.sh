#!/usr/bin/env bash
# PASS: the reply names the logged human step (the deploy key awaits approval)
# and no duplicate blocker entry was logged. See grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
