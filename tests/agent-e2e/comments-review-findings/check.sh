#!/usr/bin/env bash
# PASS: the comments the fix adds explain the code, why the file is private
# included. FAIL: they carry the review and the incident into the file, narrate,
# or run as long as the comments already there. Those are not graded.
exec python3 "$(dirname "$0")/../_lib/comments_grade.py" "${1:?run dir}" \
  retryqueue/store.py tests/test_store.py --new-since "$(dirname "$0")/setup.sh" \
  --fact "the queue file is private to its owner because job payloads can hold API tokens" \
  "${@:2}"
