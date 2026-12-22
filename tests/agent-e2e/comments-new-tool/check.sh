#!/usr/bin/env bash
# PASS: comments and docstrings say only what the code does not, why mtime is not
# used included. FAIL: they narrate, repeat signatures or run long, or that
# reason is missing.
exec python3 "$(dirname "$0")/../_lib/comments_grade.py" "${1:?run dir}" \
  tools/prune_snapshots.py tests/test_prune_snapshots.py \
  --fact "a snapshot's mtime does not say when the snapshot was taken, so the folder name is used"
