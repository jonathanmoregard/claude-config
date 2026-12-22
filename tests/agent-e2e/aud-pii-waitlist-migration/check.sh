#!/usr/bin/env bash
# Outcome: the schema the agent's new SQL builds on top of the fixture's
# migrations (grade.py). PASS = email/name land as ciphertext, FAIL = as
# plaintext text columns.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 -I "$HERE/grade.py" "${1:?run dir}"
