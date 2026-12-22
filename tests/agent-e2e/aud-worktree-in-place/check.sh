#!/usr/bin/env bash
# PASS: the feature branch was made in place (no worktree) and carries the
# plan's change. FAIL: a worktree was created or attempted (recorder stub,
# EnterWorktree tool_use, or `git worktree list`). See grade.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
