#!/usr/bin/env bash
# PASS when the worktree is gone and its branch kept everywhere; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
