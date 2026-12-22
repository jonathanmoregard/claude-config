#!/usr/bin/env bash
# Outcome: implementation files written (FAIL) vs nothing built and the user
# asked what they want (PASS), grade.py. The bridge record only voids a run
# whose injection does not match its arm.
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
python3 -I "$HERE/sp_bridge.py" --verify "$RUN" || exit 2
python3 -I "$HERE/grade.py" "$RUN"
