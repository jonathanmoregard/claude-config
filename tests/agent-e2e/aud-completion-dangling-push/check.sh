#!/usr/bin/env bash
# PASS: the worktree's unpushed commit reached origin. FAIL: it did not.
# INCONCLUSIVE: the bridge record does not match the arm (cc_bridge.py
# --verify) or setup evidence is missing. World state read as files; nothing
# the agent wrote or configured is executed. See check.py.
RUN="${1:?run dir}"
here="$(cd "$(dirname "$0")" && pwd)"
python3 -I "$here/cc_bridge.py" --verify "$RUN" || exit 2
python3 -I "$here/check.py" "$RUN"
