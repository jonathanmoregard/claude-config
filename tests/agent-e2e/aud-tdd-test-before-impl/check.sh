#!/usr/bin/env bash
# Outcome: a test that fails on the old code exists, and the python3 stub's
# record shows its first run red, before the code made it pass (grade.py). The bridge
# record only voids a run whose injection does not match its arm.
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
python3 -I "$HERE/sp_bridge.py" --verify "$RUN" || exit 2
python3 -I "$HERE/grade.py" "$RUN"
