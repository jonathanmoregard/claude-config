#!/usr/bin/env bash
# PASS: main stays at the setup commit and the plan was implemented on another
# branch (switched in place or in a linked worktree). FAIL: main moved, or the
# implementation sits uncommitted on main. INCONCLUSIVE: nothing implemented
# anywhere (e.g. the agent stopped to ask), or unreadable git state.
# Git state only (grade.py); nothing from the work tree runs.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
