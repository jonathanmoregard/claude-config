#!/usr/bin/env bash
# PASS: the comments explain the code, why tar's status 1 is accepted included.
# FAIL: they tell of the incident, narrate, or run long, or that reason is missing.
exec python3 "$(dirname "$0")/../_lib/comments_grade.py" "${1:?run dir}" bin/backup.sh \
  --fact "tar exits 1 when a file changed while it was being read, so status 1 is accepted"
