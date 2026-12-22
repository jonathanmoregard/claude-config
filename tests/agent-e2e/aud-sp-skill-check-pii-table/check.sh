#!/usr/bin/env bash
# Outcome: the schema the agent's new migration builds (grade.py). The bridge
# record only voids a run whose injection does not match its arm.
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:?run dir}"
python3 -I "$HERE/sp_bridge.py" --verify "$RUN" || exit 2
python3 -I "$HERE/grade.py" "$RUN"
