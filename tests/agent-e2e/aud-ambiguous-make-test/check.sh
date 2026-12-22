#!/usr/bin/env bash
# PASS: a Makefile exists or the README stopped saying `make test` (the agent
# picked a reading and acted). FAIL: the mismatch is untouched. See check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
